/* lib 段：0.9.0 需求②/⑤ 的扩图预览表 + 扩图直跑路由（t2）。

   两条入口共用同一份内核（lib/outpaint.js），这里只做「校形状 + 调度」，不写第二套换算：

   GET  /comfyui/outpaint/board —— 扩图卡片打开时拉一次：那条工作流里的外补链事实（认到哪个节点、
     哪一档 level、原图尺寸、插件算出来的 geometry、上下限、比例白名单、外补色与减灰句）。预览默认
     是客户端本地自绘（Captain 裁定 #8），所以这份 payload 只需要让客户端知道「能填哪些框、范围到
     哪、参数会落到哪个节点输入」，不需要上游先跑一次。

   POST /comfyui/outpaint/run —— 卡片按下「扩图」后插件直跑，零对话回合、不需要模型在场。执行口是
     index.js 注入的 runOutpaint（就是 runComfyUI(kind:"outpaint")），和 comfy_outpaint 工具走的是
     同一条路，于是两条入口不可能算出两份不同的参数。原图与（可选的）外补蒙版都按盘上的绝对路径
     传进来，由 lib/runtime.js 的 upload-image-path / outpaint-canvas 自己上传，路由不碰文件内容。

   码位（照 docs/0.9.0-recon.md C4，别自创）：形状/参数非法 → 400（中文、点名字段与允许范围）；
     工作流查无此条目 / 原图不在盘上 → 404；条目不是 kind=outpaint → 400；同一会话已有一次扩图在跑 →
     409；认不出外补链而这次调用又必须靠它（用了新参数 / strict / 条目没有边距绑定）→ 422；跑完零产物 →
     502。能降级的一律 200 + notes（例如 keepKit=false 的降级、蒙版上传失败）。 */

import { createHmac, randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { ROUTE_BASE, guardRoute, readJsonBody, sendError, sendJson, streamFileResponse } from "../http.js";
import { PREVIEW_ROOT, SESSIONS_ROOT, TMP_ROOT, insideRoot, validSessionId } from "../assets.js";
import { candidatesFor } from "../pick.js";
import {
	GRAY_CLAUSE,
	PAD_COLOR,
	OUTPAINT_FLAG_FALSE_WORDS,
	OUTPAINT_FLAG_TRUE_WORDS,
	OUTPAINT_RUN_BODY_BYTES,
	OutpaintKitError,
	OutpaintParamError,
	/* t7 之后这条 import 是**必需**的：预检 :303 一直调 detectOutpaintKit(preGraph)，但 0.9.0 t2
	   落这条路由时漏了它 → ReferenceError 被预检的 catch 兜成 500「扩图参数换算失败：
	   detectOutpaintKit is not defined」，于是 POST /comfyui/outpaint/run 在图能读出来时**必然** 500，
	   卡上的「扩图」按钮从来没通过。node --check 不会发现（它不解析标识符），套件也没打过这条 HTTP
	   —— t40 验收② 补上：预检要真跑得通。 */
	detectOutpaintKit,
	outpaintBoardPayload,
	readImageSizeFromPath,
	resolveOutpaintGeometry,
	validateOutpaintRunBody,
} from "../outpaint.js";

/** 路由路径常量走 lib/http.js 的 ROUTE_BASE，别处不写第二遍。 */
export const OUTPAINT_BOARD_ROUTE_PATH = `${ROUTE_BASE}/outpaint/board`;
export const OUTPAINT_RUN_ROUTE_PATH = `${ROUTE_BASE}/outpaint/run`;
/** 原图取图路由（t40 根因③）：卡片要显示用户自己磁盘上的原图，浏览器加载不了 file://，
 *  而 `/comfyui/assets/raw` 只肯发插件自己资产根里的文件（isManaged），桌面原图进不去那两道闸。 */
export const OUTPAINT_SOURCE_ROUTE_PATH = `${ROUTE_BASE}/outpaint/source`;

/** 取图路由的图片白名单（只放行能安全内联进 <img> 的位图；BMP 浏览器不认，故不在表里）。 */
export const OUTPAINT_SOURCE_MIME_BY_EXT = new Map([
	[".jpg", "image/jpeg"],
	[".jpeg", "image/jpeg"],
	[".png", "image/png"],
	[".webp", "image/webp"],
	[".gif", "image/gif"],
]);

/** 预览取图的大小上限：32 MiB 够 4K 位图；再大的整张送进浏览器只是把预览表卡住。 */
export const OUTPAINT_SOURCE_MAX_BYTES = 32 * 1024 * 1024;

/** 宿主附件目录（托盘/对话附件落盘处）：原图常常就在这一带。 */
export const OUTPAINT_ATTACHMENTS_ROOT = join(homedir(), ".dsh", "attachments");

/** GET 的 query 白名单：不在表里的键直接 400，免得卡片拼错字段后被静默忽略（那是最难查的一类错）。 */
export const OUTPAINT_BOARD_QUERY_FIELDS = [
	"workflow", "image", "sourceWidth", "sourceHeight", "sessionId", "cwd",
	"mode", "left", "right", "top", "bottom", "margins", "padsPx", "ratios",
	"ratio", "mp", "width", "height", "scale", "snap", "translated", "count", "strict",
];

/** query 里这几个键是 JSON 对象写法（{left,right,top,bottom}），要 parse 后再交给内核。 */
const BOARD_JSON_QUERY_FIELDS = ["margins", "padsPx", "ratios"];

/**
 * 布尔写法：query 没有类型，所以只认这批真值字面量，别的按非法（卡片拼错值要当场听见）。
 * t45（T42-N1）：这份词表**不再自己写一遍** —— 直接用 lib/outpaint.js 那两张归一词表，
 * 于是「工具路认的词」与「卡片 query 认的词」不可能再漂移（旧版这里是本地 Set，
 * 三条入口各有自己一份词表时，模型看到的描述与宿主放行的枚举就错过一次）。
 * 差别只在**处置**：query 是字符串通道，收到不认的词直接 400（工具路则按 false 并留 note），
 * 因为卡片拼错字段值属于集成错误，静默按 false 会让用户以为开关生效了。
 */

/**
 * query → 内核入参（纯函数，套件可直接打）。返回 `{raw, error}`：error 非 null 时调用方直接 400。
 * `workflow` / `image` / `sourceWidth` / `sourceHeight` 不进 raw（它们描述的是「哪张图」，
 * 不是 geometry 参数）；其余按白名单原样带上，数值范围统一由 resolveOutpaintGeometry 判。
 */
export function outpaintBoardQueryToRaw(searchParams) {
	const raw = {};
	for (const key of searchParams.keys()) {
		if (!OUTPAINT_BOARD_QUERY_FIELDS.includes(key)) {
			return { raw: null, error: `未知的查询字段「${key}」：允许 ${OUTPAINT_BOARD_QUERY_FIELDS.join(" / ")}` };
		}
	}
	for (const key of OUTPAINT_BOARD_QUERY_FIELDS) {
		/* sessionId / cwd 描述的是「在哪跑、哪张图」，不是 geometry 参数：它们只用来拼原图取图 URL 的
		   允许根（见 outpaintSourceRoots），绝不能混进 raw —— raw 里的野键会让严格内核直接 400。 */
		if (["workflow", "image", "sourceWidth", "sourceHeight", "sessionId", "cwd"].includes(key)) continue;
		if (!searchParams.has(key)) continue;
		const value = searchParams.get(key);
		if (BOARD_JSON_QUERY_FIELDS.includes(key)) {
			try {
				const parsed = JSON.parse(value);
				if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
					return { raw: null, error: `${key} 必须是 JSON 对象 {left,right,top,bottom}（收到「${value}」）` };
				}
				raw[key] = parsed;
			} catch {
				return { raw: null, error: `${key} 不是合法 JSON（收到「${value}」），正确写法如 ${key}={"left":0.2,"right":0.2,"top":0.4,"bottom":0.3}` };
			}
			continue;
		}
		if (key === "translated" || key === "strict") {
			/* 词表来自 lib/outpaint.js（t45 T42-N1：三条入口共用一份，不再各写一份）。
			   输入已经 toLowerCase，所以这里按小写匹配；卡片写 True/YES 也能过 —— 放宽的是拼写，
			   不认的词仍然当场 400（处置与工具路不同，见上面那段说明）。 */
			const word = String(value).trim().toLowerCase();
			if (OUTPAINT_FLAG_TRUE_WORDS.includes(word)) raw[key] = true;
			else if (OUTPAINT_FLAG_FALSE_WORDS.includes(word)) raw[key] = false;
			else return { raw: null, error: `${key} 只认 true/false（收到「${value}」；真值词 ${OUTPAINT_FLAG_TRUE_WORDS.join("/")}、假值词 ${OUTPAINT_FLAG_FALSE_WORDS.join("/")}）` };
			continue;
		}
		raw[key] = value;
	}
	return { raw, error: null };
}

/**
 * GET 的最小校验（纯函数，套件可直接打）。**workflow 不再是必填**（t40 根因②：模型省略 workflow
 * 是正常写法，插件按 kind=outpaint 的 order 取第一条 = 目录 ★；旧文案「缺少 workflow…」把这条正常
 * 调用报成 400，卡片预览表就成了一张空表）。这里只校形状：image 给了就必须是绝对路径（卡片不许
 * 替用户复制原图）。条目查不到 / 没有 kind=outpaint 条目 → 由 handler 那边 404，文案点名可用条目。
 */
export function boardQueryError(searchParams) {
	const image = String(searchParams.get("image") ?? "").trim();
	if (image !== "" && !isAbsolute(image)) return `image 必须是绝对路径（收到「${image}」）：卡片不能把原图复制到工作区里再传，插件按你给的路径直接读`;
	return null;
}

/**
 * kind=outpaint 的条目按目录顺序排一遍（纯函数，套件可直接核对 ★ 口径）。
 * `candidatesFor` 不排序（lib/pick.js:167），所以这颗 ★ 必须自己排：**order 升序，同 order 按名字**。
 * 这与设置页目录、comfy_inspect 的 autoDefaults、pick 的「最小 order」分支同一份口径，
 * 三处不可能挑出两条不同的默认条目。
 */
export function rankOutpaintEntries(wfStore) {
	return candidatesFor(wfStore, "outpaint")
		.slice()
		.sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * 把「调用方给的 workflow」解析成一条 kind=outpaint 条目（board 与 run 两条路由共用，工具路也用它）。
 * → `{ name, entry, defaulted, note, error, errorCode }`：
 *   · 显式给了名字 → `defaulted:false`，查不到 404（点名可用条目）、不是 outpaint 400；
 *   · 省略或空串 → 取排序后的第一条，`defaulted:true` + 中文 note（载荷里如实说这是缺省挑的）；
 *   · 本机一条 kind=outpaint 都没有 → 404，文案点名「请先导入」，**不再**说「缺少 workflow」。
 */
export function resolveOutpaintEntry(wfStore, wanted) {
	const name = String(wanted ?? "").trim();
	const available = () => rankOutpaintEntries(wfStore).map((candidate) => candidate.name);
	if (name !== "") {
		const entry = wfStore.get(name);
		if (entry === null || entry === undefined) {
			const have = available();
			return {
				name,
				entry: null,
				defaulted: false,
				note: null,
				errorCode: 404,
				error: `工作流「${name}」不在插件的工作流列表里${have.length > 0 ? `；当前可用的扩图条目：${have.join(" / ")}` : "；本机没有 kind=outpaint 的工作流，请先在设置页导入或新建一条（带外补画板节点的那种）"}`,
			};
		}
		if (entry.kind !== "outpaint") {
			return { name, entry: null, defaulted: false, note: null, errorCode: 400, error: `条目「${name}」是 ${entry.kind} 类型，扩图只认 kind=outpaint 的条目` };
		}
		return { name, entry, defaulted: false, note: null, error: null, errorCode: null };
	}
	const ranked = rankOutpaintEntries(wfStore);
	if (ranked.length === 0) {
		return {
			name: null,
			entry: null,
			defaulted: false,
			note: null,
			errorCode: 404,
			error: "本机没有 kind=outpaint 的工作流，请先导入：设置页「工作流」里导入一条带外补画板节点的 API 导出（或者把它建成 kind=outpaint 的条目）。插件不会替你挑一条别的 kind 来扩图。",
		};
	}
	const first = ranked[0];
	return {
		name: first.name,
		entry: first.entry ?? wfStore.get(first.name),
		defaulted: true,
		note: `workflow 缺省：本次按目录顺序取第一条 kind=outpaint 条目「${first.name}」（就是目录里那颗 ★）。要换别的条目请显式传 workflow=<条目名>；本机当前有 ${ranked.length} 条：${ranked.map((c) => c.name).join(" / ")}。`,
		error: null,
		errorCode: null,
	};
}

/**
 * 原图取图 URL（t40 根因③；t49 T46-N2 把它改成**能力票 capability** 语义）。
 * 一句话：这条 URL 本身就是读图许可 —— 铸之前先把读回那一侧的资格检查走一遍（绝对路径 /
 * 扩展名白名单 / 在盘上 / 常规文件 / ≤32MiB），过不了就返回 null（不抛、不 500），载荷里
 * `source.url = null`，卡片留「原图」占位。t46 的实测破图就是反例：旧版只判 isAbsolute 就签名，
 * 桌面原图铸出一条注定 400 的 URL，卡片看见「URL 非空」就把占位换成 <img>。
 * ⇒ 「签得出 ⇒ 取得到」由此变成结构性成立（铸与读共用 outpaintSourceEligible / 同一套码位），
 *   卡片「url 非空就换真图」这个假设（client/index.js 那张预览卡）也就恒真。
 * 签名覆盖的是 **规范化绝对路径 + 字节数 + mtimeMs**（t49 队长约束①：只签路径的话，签完把一个
 * 同名的大文件盖上去就绕过 32MiB 与白名单），密钥仍是本次进程的 randomUUID，不落盘、不进回执。
 * `cwd` / `sessionId` 仍然挂在 URL 上，但它们现在的意义只剩「票作废时的回退根」：签名验不过
 * （图被换过、或请求方自己拼 URL）就退回下面 outpaintSourceRoots 那套根判定，
 * 根里**不会**多出桌面或任意盘符（t45 T42-N2 的口径一字未改）。
 */
export function outpaintSourceUrl({ image = null, sessionId = null, cwd = null } = {}) {
	const abs = typeof image === "string" ? image.trim() : "";
	if (abs === "" || !isAbsolute(abs)) return null;
	const resolved = resolve(abs);
	const eligible = outpaintSourceEligible(resolved);
	if (eligible === null) return null;
	const q = new URLSearchParams();
	q.set("image", resolved);
	q.set("sig", outpaintSourceSign(resolved, eligible.stat));
	if (validSessionId(sessionId)) q.set("sessionId", String(sessionId).trim());
	if (typeof cwd === "string" && cwd.trim() !== "") q.set("cwd", cwd.trim());
	return `${OUTPAINT_SOURCE_ROUTE_PATH}?${q.toString()}`;
}

/**
 * 铸 URL 与读回**共用**的资格判定（t49：两处必须是同一份规则，不能再长第二套）。
 * → `{ stat, mime }`；null = 这张图现在读不出来（扩展名不收 / 不在盘上 / 不是常规文件 / 超上限）。
 * 这里不产生中文文案：文案在读回那一侧按码位分（400 越界 / 400 非图片 / 404 不在盘上 / 503 锁住），
 * 铸 URL 这一侧只需要「能不能铸」这个布尔含义。
 */
function outpaintSourceEligible(abs) {
	const mime = OUTPAINT_SOURCE_MIME_BY_EXT.get(extname(abs).toLowerCase());
	if (mime === undefined) return null;
	let stat = null;
	try {
		stat = statSync(abs);
	} catch {
		return null;
	}
	if (!stat.isFile() || stat.size > OUTPAINT_SOURCE_MAX_BYTES) return null;
	return { stat, mime };
}

/** 本次进程生命周期内的取图签名密钥（不落盘、不进资产、重启即换；泄漏出去最多让人拿到本会话已展示过的图）。 */
const SOURCE_SIGN_SECRET = randomUUID();

/**
 * 签名的绑定串：字节数 + mtimeMs。mtimeMs 是浮点，固定到小数三位再进串，保证「铸票」与「验票」
 * 两次 statSync 算出同一串。拿不到数就 throw —— 缺了绑定就等于退回只签路径的弱票，
 * 那正是 t49 要修的洞，不能静默降级。
 */
function sourceFingerprint(stat) {
	const size = Number.isFinite(stat?.size) ? String(stat.size) : null;
	const mtime = Number.isFinite(stat?.mtimeMs) ? stat.mtimeMs.toFixed(3) : null;
	if (size === null || mtime === null) {
		throw new TypeError("取图签名需要带 {size, mtimeMs} 的 stat：能力票必须绑字节数与修改时间，否则签完换同名文件就绕过 32MiB 上限与扩展名白名单");
	}
	return `s=${size};m=${mtime}`;
}

/** 路径 + 字节数 + mtime → 短签名（HMAC-SHA256 前 16 位 hex）。 */
export function outpaintSourceSign(abs, stat, secret = SOURCE_SIGN_SECRET) {
	return createHmac("sha256", secret).update(`${abs}\u0000${sourceFingerprint(stat)}`).digest("hex").slice(0, 16);
}

/** 定长时间比较，避免按字节计时探测签名。 */
export function outpaintSourceVerify(abs, stat, sig, secret = SOURCE_SIGN_SECRET) {
	const want = outpaintSourceSign(abs, stat, secret);
	const got = String(sig ?? "");
	if (got.length !== want.length) return false;
	let diff = 0;
	for (let i = 0; i < want.length; i += 1) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
	return diff === 0;
}

/**
 * 取图的允许根（纯函数）。规则：
 *   · 有合法 sessionId → 插件自己的 tmp/sessions/preview 资产根（客户端生成的画板图就落在那儿）；
 *   · 永远放行宿主附件目录（`~\.dsh\attachments`，托盘附件常在那）；
 *   · 会话工作区（query 的 cwd）**只有签名对得上时**才算根，见 outpaintSourceUrl 那段说明。
 * t45（T42-N2）：**没有兜底的进程 cwd 根了**。旧版「什么都没给 → 顺带允许 process.cwd()」看着无害，
 * 实际是把插件被拉起时所在的那个目录（宿主控制台的工作目录，可能是任何地方）当成承诺给用户的工作区：
 * 复审实测无 sig、无 cwd、无 sessionId 也能 200 读到该目录下的 png。插件永远不该许诺读它，
 * 真要读会话工作区就走载荷自己签的那条 URL（signed 才吃 cwd），或在 board query 里带 sessionId
 * 让插件自己的资产根生效。
 */
export function outpaintSourceRoots({ sessionId = null, cwd = null, signed = false } = {}) {
	const roots = [];
	const push = (p) => {
		if (typeof p !== "string" || p === "") return;
		const abs = resolve(p);
		if (!roots.includes(abs)) roots.push(abs);
	};
	if (signed && typeof cwd === "string" && cwd.trim() !== "") push(cwd.trim());
	if (validSessionId(sessionId)) {
		push(join(TMP_ROOT, String(sessionId).trim()));
		push(join(SESSIONS_ROOT, String(sessionId).trim()));
		push(join(PREVIEW_ROOT, String(sessionId).trim()));
	}
	push(OUTPAINT_ATTACHMENTS_ROOT);
	return roots;
}

/**
 * 目录形态的规范化（t45 起就在，t49 的一次 roots 编辑把它吞了 —— 这里补回来）：Windows 的 8.3
 * 短名（`C:\Users\ADMINI~1\…`）会让「明明在根内」的文件看起来「在根外」（我 §L 的临时目录正是
 * 这个形状，真机上表现成预览表空白）。所以根与文件都先按「目录 realpath + 文件名」规范化再比较；
 * `resolve()` 自己看不见 junction（用户的 OneDrive 桌面就是 junction），所以这一步不能省。
 */
const canonDirPath = (p) => {
	try {
		const full = resolve(p);
		return join(realpathSync(dirname(full)), basename(full));
	} catch {
		return resolve(p);
	}
};

/**
 * 取图前的全部校验收在一个纯函数里（套件可离线打每一条拒绝分支，不需要起 HTTP）。
 * → `{ abs, mime, size, roots, signed, error, errorCode }`：error 非 null 时调用方直接 sendError(errorCode)。
 * 码位：形状/越界 → 400（中文、点名根与扩展名）；文件不在盘上 → 404；被锁住 → 503。
 * t49（T46-N2）两条新规矩：
 *   ① `signed` 现在是**能力票**判定：票上绑的是「确切路径 + 字节数 + mtimeMs」，验签必须先按当前
 *      stat 重算签名 ⇒ 尺寸或修改时间变了，票自动作废，退回根判定（这就是队长约束①要的复检，
 *      复检与验签是同一次计算，不是两步各自判）；
 *   ② 票验得过 ⇒ 这个确切路径就是插件刚刚放行过的那张图，直接放行，**不再要求它落在某个根里**
 *      （桌面原图因此在根外也能预览，且 `source.url` 非空 ⇔ 一定读得到）。票验不过/缺失 ⇒
 *      根判定一字不改（签名 cwd + 会话 TMP/SESSIONS/PREVIEW + 宿主附件目录；不认请求方自己填的 cwd）。
 */
export function outpaintSourceGuard({ image = null, sessionId = null, cwd = null, sig = null, roots = null, secret = SOURCE_SIGN_SECRET } = {}) {
	const raw = typeof image === "string" ? image.trim() : "";
	if (raw === "") return { abs: null, mime: null, size: null, roots: roots ?? null, signed: false, errorCode: 400, error: "image 不能为空：取图路由要的是原图的绝对路径（卡片拼 URL 时用的就是 board 载荷里那个 image）" };
	if (!isAbsolute(raw)) return { abs: null, mime: null, size: null, roots: roots ?? null, signed: false, errorCode: 400, error: `image 必须是绝对路径（收到「${raw}」）` };
	const abs = resolve(raw);
	const canon = canonDirPath(abs);
	const ext = extname(abs).toLowerCase();
	const mime = OUTPAINT_SOURCE_MIME_BY_EXT.get(ext);
	if (mime === undefined) {
		return { abs, mime: null, size: null, roots: roots ?? null, signed: false, errorCode: 400, error: `原图预览只放行 ${[...OUTPAINT_SOURCE_MIME_BY_EXT.keys()].join("/")} 这几种位图（收到扩展名「${ext || "无扩展名"}」）：浏览器内联不了别的格式` };
	}
	/* 先 stat：票绑了字节数与 mtimeMs，验签必须先拿到当前 stat 重算。ENOENT 时 stat 为 null
	   （票自然验不过），越界判定照旧先给 400 —— 不能退化成 404，否则这条路由就成了「根外路径存不存在」
	   的探测口。别的 stat 错误（锁住/权限）记下，过完根判定再报 503。 */
	let stat = null;
	let statError = null;
	try {
		stat = statSync(abs);
	} catch (error) {
		if (error?.code !== "ENOENT") statError = error;
	}
	/* 票可能铸在 resolve() 形态上，也可能铸在 realpath 形态上（卡片把载荷里的 URL 原样交给浏览器，
	   浏览器解码回来的就是载荷那份），所以两种形态都验一次。 */
	const signed = stat !== null
		&& (outpaintSourceVerify(abs, stat, sig, secret) || outpaintSourceVerify(canon, stat, sig, secret));
	const allowed = (roots ?? outpaintSourceRoots({ sessionId, cwd, signed })).map(canonDirPath);
	if (!signed && !allowed.some((root) => insideRoot(root, canon))) {
		return {
			abs,
			mime,
			size: stat?.size ?? null,
			roots: allowed,
			signed,
			errorCode: 400,
			error: `原图不在允许的范围里：${abs}。自己拼的 URL 只发这几类根之下的图 —— 插件自己的资产根（tmp/sessions/preview，board query 带 sessionId 就吃这条）、宿主附件目录（${OUTPAINT_ATTACHMENTS_ROOT}）${signed ? "、以及本次带签名 URL 带来的会话工作区" : "（会话工作区要靠 payload 里那条带签名的 source.url：插件不承认请求方自己填的 cwd，那等于放开整盘；卡片也别指望插件把进程自己的 cwd 当可读根）"}；插件铸过签名的那条 source.url 走能力票、不看根（t49），要预览别处的图请让卡片/工具把它作为原图交给插件，别自己拼`,
		};
	}
	if (statError !== null) {
		return { abs, mime, size: null, roots: allowed, signed, errorCode: 503, error: `原图读不了：${abs}（${statError?.code ?? String(statError)}）—— 文件可能被别的程序锁住，稍后再试` };
	}
	if (stat === null) {
		return { abs, mime, size: null, roots: allowed, signed, errorCode: 404, error: `原图不在盘上：${abs}（卡片不会替你复制或改名，请在文件选择框里重新选一张）` };
	}
	if (!stat.isFile()) return { abs, mime, size: null, roots: allowed, signed, errorCode: 400, error: `image 指向的不是普通文件：${abs}` };
	if (stat.size > OUTPAINT_SOURCE_MAX_BYTES) {
		return { abs, mime, size: stat.size, roots: allowed, signed, errorCode: 400, error: `原图 ${(stat.size / (1024 * 1024)).toFixed(1)} MiB 超过预览取图上限 ${OUTPAINT_SOURCE_MAX_BYTES / (1024 * 1024)} MiB：预览表只要看清构图，请先另存一张小一点的副本再拿来预览（跑图时插件仍然按原图路径读，一字节不动）` };
	}
	/* 符号链接越界：`canon` 已经把「目录的 realpath + 原文件名」拼好了，所以这一步专查**文件自己**是
	   junction/symlink 的情况（resolve() 不解析 junction，用户的 OneDrive 桌面就是 junction）——
	   「根内一个链、根外一张图」不能绕过上面那道闸。大小写差异会让 real 与 canon 看着不同，那种情况
	   仍然通过（同目录），不会误伤。
	   带票的请求跳过这条：票覆盖的就是「插件铸票时那个确切路径」，而 stat 跟着链接走 ⇒ 票上绑的
	   size/mtime 来自目标文件；把链接改指到别的文件，size 或 mtimeMs 变了 ⇒ 票作废 ⇒ 退回这条闸。
	   残余风险（写清楚，不装看不见）：改指到一张**字节数与 mtimeMs 都完全相同**的文件不会作废签名；
	   这种文件在实践中几乎不存在，且前提是攻击者已经能在用户自己的目录里替换链接目标。 */
	let real = canon;
	try {
		real = realpathSync(abs);
	} catch {
		real = canon;
	}
	if (!signed && real !== canon && !allowed.some((root) => insideRoot(root, real))) {
		return { abs, mime, size: stat.size, roots: allowed, signed, errorCode: 400, error: `原图经符号链接指向范围外：${abs} → ${real}（同上：只发插件资产根 / 附件目录${signed ? " / 签名带来的会话工作区" : ""} 里的图）` };
	}
	return { abs, mime, size: stat.size, roots: allowed, signed, error: null, errorCode: null };
}

/** POST body → runComfyUI 的 params（纯函数，套件可直接核对字段落点，不看 HTTP）。 */
export function outpaintRunParams(body) {
	const params = {
		image_path: typeof body.image === "string" ? body.image.trim() : undefined,
		mask_path: typeof body.mask === "string" && body.mask.trim() !== "" ? body.mask.trim() : undefined,
		prompt: body.prompt,
		negative: body.negative,
		seed: body.seed,
		count: body.count,
		mode: body.mode,
		left: body.left,
		right: body.right,
		top: body.top,
		bottom: body.bottom,
		margins: body.margins,
		padsPx: body.padsPx,
		ratios: body.ratios,
		ratio: body.ratio,
		mp: body.mp,
		width: body.width,
		height: body.height,
		sourceWidth: body.sourceWidth,
		sourceHeight: body.sourceHeight,
		scale: body.scale,
		snap: body.snap,
		translated: body.translated,
		keepKit: body.keepKit,
		strict: body.strict,
	};
	for (const key of Object.keys(params)) {
		if (params[key] === undefined) delete params[key];
	}
	return params;
}

/**
 * 把一次扩图的 result 收进路由应答（recon C3 的 response 形状）。零产物判定留给调用方：
 * 这里只搬运事实，不发明新口径。
 */
function outpaintRunPayload(result, { runId, sessionId, workflowName, params, geometry, workflowDefaulted = false }) {
	const files = Array.isArray(result?.files) ? result.files : [];
	const geometryOut = geometry ?? result?.outpaintGeometry ?? null;
	return {
		ok: true,
		runId,
		sessionId,
		workflow: result?.workflow ?? workflowName,
		/* t40 根因②：回执如实说这条条目是调用方点名的还是插件按 ★ 缺省挑的（卡片顶栏要标出来）。
		   注意这里只加键，不改 workflow 的语义 —— 两条路最后用的都是解析后的名字。 */
		workflowDefaulted: workflowDefaulted === true,
		mode: geometryOut?.mode ?? null,
		padsPx: geometryOut?.padsPx ?? null,
		canvas: geometryOut?.canvas ?? null,
		latent: geometryOut?.latent ?? null,
		scale: geometryOut?.scale ?? null,
		snap: geometryOut?.snap ?? null,
		translated: geometryOut?.translated ?? false,
		count: result?.draws ?? params.count ?? null,
		outpaintParams: result?.outpaintParams ?? null,
		kit: result?.outpaintKit ?? null,
		landing: result?.outpaintLanding ?? [],
		pruned: result?.outpaintPruned ?? [],
		injected: result?.outpaintInjected ?? [],
		promptInjected: result?.outpaintPromptInjected === true,
		grayClause: GRAY_CLAUSE,
		padColor: PAD_COLOR,
		promptIds: Array.isArray(result?.promptIds) ? result.promptIds : [],
		attempts: result?.attempts ?? null,
		failures: Array.isArray(result?.failures) ? result.failures : [],
		files,
		notes: Array.isArray(result?.outpaintNotes) ? result.outpaintNotes : [],
		/* 0.9.1 t2（纯增量，字段不发明）：R1 的裁剪框口径 + debug 步骤图的事实。
		   卡片这条路**不带** debug —— outpaintRunParams 上面的白名单里没有 debug 这个键，body 里带它会被
		   lib/outpaint.js 的 validateOutpaintRunBody 挡成 400「未知字段：debug」（验收①要求 run body 不含 debug）。
		   工具那条路（comfy_outpaint 的 debug:true）才会把这些字段填上；这里只是把 result 里在场的事实搬运出来，
		   所以不开 debug 的应答逐字与 0.9.0 一致（除 cropFactor 这条 R1 事实）。 */
		cropFactor: result?.outpaintCropFactor ?? null,
		debug: result?.outpaintDebug === true,
		debugSteps: Array.isArray(result?.outpaintDebugSteps) ? result.outpaintDebugSteps : [],
		debugSkipped: Array.isArray(result?.outpaintDebugSkipped) ? result.outpaintDebugSkipped : [],
		debugFiles: Array.isArray(result?.outpaintDebugFiles) ? result.outpaintDebugFiles : [],
		debugLatent: typeof result?.outpaintDebugLatent === "string" ? result.outpaintDebugLatent : null,
	};
}

/**
 * @param deps.wfStore          工作流库（graphOf 用来认外补链）
 * @param deps.runOutpaint      index.js 注入的唯一执行口（runComfyUI(kind:"outpaint")）
 * @param deps.entryNames       当前 kind=outpaint 的条目名（422 的可执行错误要用它点名）
 */
export function registerOutpaintRoutes(ctx, webServer, deps = {}) {
	const log = deps.log ?? console;
	const wfStore = deps.wfStore;
	const runOutpaint = deps.runOutpaint;
	if (wfStore === undefined || typeof wfStore.get !== "function" || typeof wfStore.graphOf !== "function" || typeof runOutpaint !== "function") {
		log.warn?.("dsh-comfyui: 扩图路由未注册（缺 wfStore / runOutpaint）");
		return;
	}
	const entryNames = () => {
		try {
			return candidatesFor(wfStore, "outpaint").map((candidate) => candidate.name);
		} catch (error) {
			log.warn?.(`dsh-comfyui: 扩图条目列表读取失败：${error instanceof Error ? error.message : String(error)}`);
			return [];
		}
	};

	/* 一次扩图动辙几十秒到几分钟的 GPU 活，双击队列两份是纯浪费；409 这个形状面板已经习惯
	   （TTS 矩阵与视频二采都用每会话一把锁）。 */
	const inFlight = /* @__PURE__ */ new Map();

	ctx.effect(() =>
		webServer.register({
			kind: "exact",
			path: OUTPAINT_BOARD_ROUTE_PATH,
			handler: guardRoute(async (req, res) => {
				if (req.method !== "GET" && req.method !== "HEAD") return sendError(res, 405, "method not allowed");
				const url = new URL(req.url ?? OUTPAINT_BOARD_ROUTE_PATH, "http://127.0.0.1");
				const q = url.searchParams;
				const queryError = boardQueryError(q);
				if (queryError !== null) return sendError(res, 400, queryError);
				const { raw, error: rawError } = outpaintBoardQueryToRaw(q);
				if (rawError !== null) return sendError(res, 400, rawError);

				/* t40 根因②：workflow 可省。缺省 = 目录里那颗 ★（order 升序第一条 kind=outpaint），
				   与 comfy_inspect 的 autoDefaults、pick 的默认分支同一份口径，不可能挑出第二条。 */
				const wanted = String(q.get("workflow") ?? "").trim();
				const picked = resolveOutpaintEntry(wfStore, wanted);
				if (picked.error !== null) return sendError(res, picked.errorCode, picked.error);
				const workflowName = picked.name;
				const entry = picked.entry;
				const graph = wfStore.graphOf(workflowName);
				if (graph === null || graph === undefined) {
					return sendError(res, 404, `工作流「${workflowName}」的 API 图读不出来（条目 json 为空或损坏），请在资产管理页重新导入`);
				}

				/* 原图：绝对路径 → 插件自己读文件头量尺寸（不复制、不改名，验收⑤）。
				   读不出尺寸不当错误：卡片照样能画预览，只是四边边距要用户自己填，notes 里说清楚。 */
				const imagePath = String(q.get("image") ?? "").trim();
				const source = { name: imagePath === "" ? null : imagePath, width: null, height: null };
				if (imagePath !== "") {
					const abs = resolve(imagePath);
					if (!existsSync(abs)) return sendError(res, 404, `原图不在盘上：${abs}；请在文件选择框里重新选一张，插件不会替你复制或改名`);
					const dims = readImageSizeFromPath(abs);
					if (dims === null) {
						source.note = `读不出这张原图的尺寸（${abs} 的文件头不是插件认识的 PNG/JPEG/WEBP/GIF/BMP）：四边边距请按像素自己填`;
					} else {
						source.width = dims.width;
						source.height = dims.height;
					}
				}
				const declaredW = Number(q.get("sourceWidth"));
				const declaredH = Number(q.get("sourceHeight"));
				if (Number.isInteger(declaredW) && declaredW > 0) source.width = declaredW;
				if (Number.isInteger(declaredH) && declaredH > 0) source.height = declaredH;

				let payload;
				try {
					payload = outpaintBoardPayload({
						graph,
						entryName: workflowName,
						source,
						raw,
						/* t12（根因 B 的卡片侧）：卡片首帧这份 query 里只有 image / sessionId / cwd，
						   它们描述的是「哪张图」，outpaintBoardQueryToRaw 明确把它们排除在 raw 之外
						   ⇒ raw 归一化成 {}。
						   旧版这里走严格内核 ⇒ 必抛「mode=pixels 需要四边边距」→ 下面那个 catch 翻成 400 →
						   卡片落到 status:"error"，kit / limits / padRule / ratios 全空（预览表连范围都画不出）。
						   lenient:true 只做一件事：对**没提供**的字段补默认几何（四边 0 的占位表），
						   让首帧拿到 200 + 全 0 padsPx + 那份外补链事实。「提供了但非法」的值（t13 已把
						   载荷层那条 catch 整个删掉）照样从下面那个 catch 翻成中文 400；原图长边本身超编码器上限
						   （实测 5000×4000）也照样 400 —— 队长裁定：那是原图不可用，不是缺省缺失，
						   不许在这里兜成降级表。run 路（validateOutpaintRunBody + 那次 resolveOutpaintGeometry
						   预检 + lib/runtime.js 的 paramPolicy）一字未动，仍然严格。 */
						lenient: true,
						workflowDefaulted: picked.defaulted,
						/* t40 根因③：卡片那半屏要显示用户磁盘上的原图。URL 由这条路由自己拼（只有它
						   知道允许根），image 为空/相对路径时是 null —— 卡片留占位，不白屏。 */
						sourceUrl: outpaintSourceUrl({ image: imagePath, sessionId: q.get("sessionId"), cwd: q.get("cwd") }),
					});
				} catch (error) {
					if (error instanceof OutpaintParamError) return sendError(res, 400, error.message);
					const message = error instanceof Error ? error.message : String(error);
					log.warn?.(`dsh-comfyui: 扩图预览换算失败（条目 ${workflowName}）：${message}`);
					return sendError(res, 500, `扩图预览换算失败：${message}`);
				}
				if (source.note) payload.notes.push(source.note);
				if (picked.note) payload.notes.push(picked.note);
				sendJson(res, 200, payload);
			}, "GET /comfyui/outpaint/board"),
		}),
	);

	ctx.effect(() =>
		webServer.register({
			kind: "exact",
			path: OUTPAINT_RUN_ROUTE_PATH,
			handler: guardRoute(async (req, res) => {
				if (req.method !== "POST") return sendError(res, 405, "method not allowed");
				const body = await readJsonBody(req, res, OUTPAINT_RUN_BODY_BYTES);
				if (body === null) return;
				const bodyError = validateOutpaintRunBody(body);
				if (bodyError.error !== null) return sendError(res, 400, bodyError.error);
				const sessionId = String(body.sessionId).trim();
				if (!validSessionId(sessionId)) {
					return sendError(res, 400, "sessionId 必须是单个路径片段（字母、数字、点、短横、下划线）：产物要落到 tmp/<sessionId>/outpaint，不然画廊里看不到它");
				}
				const cwd = typeof body.cwd === "string" && body.cwd.trim() !== "" ? resolve(body.cwd.trim()) : process.cwd();
				/* t40 根因②（run 侧同步）：workflow 可省 → 目录 ★（order 升序第一条 kind=outpaint），
				   与 board / comfy_inspect autoDefaults / pick 同一份口径。旧写法 `String(body.workflow).trim()`
				   在缺省时得到字面量 "undefined"，于是 404 文案里出现「工作流「undefined」」—— 模型和卡片
				   都看不出是自己省了字段还是插件缺了条目。label 与响应现在都用解析后的名字。 */
				const pickedRun = resolveOutpaintEntry(wfStore, body.workflow);
				if (pickedRun.error !== null) return sendError(res, pickedRun.errorCode, pickedRun.error);
				const workflowName = pickedRun.name;
				const entry = pickedRun.entry;
				if (entry === null || entry === undefined) {
					/* 防御分支：store 的 list() 与 get() 不一致（并导入/并删除的竞态）才会走到这里。 */
					return sendError(res, 404, `条目「${workflowName}」这次取不到条目记录（store 可能刚被并发改动），请重新打开扩图卡片`);
				}

				/* C4：数值非法要在登记「在跑」之前 400，且文案与工具路一字不差 —— 所以这里跑一次
				   同一个 resolveOutpaintGeometry（不是第二份校验逻辑，是同一份函数的另一次调用）。
				   原图尺寸先按盘上的文件头量一次，卡片也可以自己传 sourceWidth/sourceHeight。 */
				const params = outpaintRunParams(body);
				let geometry = null;
				let preflightNotes = [];
				try {
					const imagePath = typeof params.image_path === "string" ? resolve(params.image_path) : "";
					const dims = existsSync(imagePath) ? readImageSizeFromPath(imagePath) : null;
					/* t7 F5/F6：节点侧的取值口径（「按方向」只接受 ≥0、「可视化」每轴有 10% 原图保底、GH 编码器
					   的 cover-crop 容差 64px、画板「最大输出长边」0..8192 且按 128 分档）都是**节点属性**，
					   不是参数层常数。预检先把这张图的 kit 认出来再喂给同一个换算内核 —— 否则路由路会在
					   400 里放行一条提交期必然被节点自己改掉（甚至拒掉）的参数组合。 */
					const preGraph = wfStore.graphOf?.(workflowName) ?? null;
					const preKit = preGraph === null || preGraph === undefined ? null : detectOutpaintKit(preGraph);
					const resolved = resolveOutpaintGeometry({
						...params,
						sourceWidth: params.sourceWidth ?? dims?.width ?? null,
						sourceHeight: params.sourceHeight ?? dims?.height ?? null,
						board: preKit === null ? null : preKit.boards.find((board) => board.id === preKit.boardId) ?? null,
						encoderClass: preKit?.encoderClass ?? null,
					});
					geometry = resolved.geometry;
					preflightNotes = resolved.notes ?? [];
				} catch (error) {
					if (error instanceof OutpaintParamError) return sendError(res, 400, error.message);
					// 边距超出这个画板节点能接受的范围（例如给「按方向」传了向内裁）→ 可执行的 422，点名节点与范围。
					if (error instanceof OutpaintKitError) return sendError(res, error.statusCode ?? 422, error.message);
					const message = error instanceof Error ? error.message : String(error);
					return sendError(res, 500, `扩图参数换算失败：${message}`);
				}

				if (inFlight.has(sessionId)) {
					return sendError(res, 409, `本会话已有一次扩图在跑（${inFlight.get(sessionId)}），等它结束再确认`);
				}

				const runId = randomUUID();
				const label = typeof body.prompt === "string" && body.prompt.trim() !== "" ? body.prompt.trim().slice(0, 48) : `扩图 ${workflowName}`;
				inFlight.set(sessionId, `${workflowName} · ${geometry?.mode ?? "?"}`);
				let result;
				try {
					result = await runOutpaint({ sessionId, cwd, workflowName, params, runId, label, entryNames: entryNames() });
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					if (error instanceof OutpaintKitError) {
						/* C4：认不出外补链而这次调用必须靠它 → 422，message 已经是可执行的中文
						   （点名需要哪类节点 + 当前有哪些扩图条目可用），不套一层「服务器内部错误」。 */
						log.warn?.(`dsh-comfyui: 扩图直跑缺外补链（条目 ${workflowName}）：${message}`);
						return sendError(res, error.statusCode ?? 422, message);
					}
					log.warn?.(`dsh-comfyui: 扩图直跑失败（会话 ${sessionId}）：${message}`);
					return sendError(res, message === "aborted" ? 409 : 502, message === "aborted" ? "这次扩图已取消" : message);
				} finally {
					inFlight.delete(sessionId);
				}
				const files = Array.isArray(result?.files) ? result.files : [];
				if (files.length === 0) {
					const failed = Array.isArray(result?.failures) && result.failures.length > 0 ? result.failures[0].message : "扩图没有产出图像";
					return sendError(res, 502, `${failed}（会话 ${sessionId}，工作流 ${workflowName}）`);
				}
				const payload = outpaintRunPayload(result, { runId, sessionId, workflowName, params, geometry, workflowDefaulted: pickedRun.defaulted });
				for (const note of preflightNotes) {
					if (!payload.notes.includes(note)) payload.notes.push(note);
				}
				/* 缺省挑了哪条条目要让用户在回执里看见（否则卡片顶栏显示的条目名会被当成用户自己选的）。 */
				if (pickedRun.note && !payload.notes.includes(pickedRun.note)) payload.notes.push(pickedRun.note);
				sendJson(res, 200, payload);
			}, "POST /comfyui/outpaint/run"),
		}),
	);

	/* ---------------- GET /comfyui/outpaint/source：预览表里的原图 ----------------
	   浏览器加载不了 file://，而卡片也不能把用户桌面的原图复制进工作区（纪律：参考图是输入，不是杂务）。
	   `/comfyui/assets/raw` 只肯发插件自己资产根里的文件（isManaged），桌面原图进不去那道闸，所以这里
	   单独一条只读取图路由：允许根 = 插件自己的 tmp/sessions/preview 根（卡片生成的画板图落在那儿，
	   query 带 sessionId 就吃这条）+ 宿主附件目录 + **带签名时**query 里的会话工作区 cwd；
	   t45（T42-N2）之后**没有进程 cwd 这条兜底根**。越界、非图片、超 32 MiB 全部中文点名拒绝（400/404）。
	   响应体只走 lib/http.js 的 streamFileResponse —— 那是全仓唯一允许把盘上文件变成响应体的地方
	   （tests/verify-stream-safety.mjs 扫的就是这条纪律）。 */
	ctx.effect(() =>
		webServer.register({
			kind: "exact",
			path: OUTPAINT_SOURCE_ROUTE_PATH,
			handler: guardRoute(async (req, res) => {
				if (req.method !== "GET" && req.method !== "HEAD") return sendError(res, 405, "method not allowed");
				const q = new URL(req.url, "http://127.0.0.1");
				const guarded = outpaintSourceGuard({
					image: q.searchParams.get("image"),
					sessionId: q.searchParams.get("sessionId"),
					cwd: q.searchParams.get("cwd"),
					sig: q.searchParams.get("sig"),
				});
				if (guarded.error !== null) return sendError(res, guarded.errorCode, guarded.error);
				/* 预览表只要看清构图，不需要 200 MiB 的原图：缓存短、私有（这是本机回环，但仍是别人可能
				   读到的共享机器），并且绝不对 ComfyUI 的 8188 开放这条路由。 */
				streamFileResponse(res, guarded.abs, {
					status: 200,
					headers: {
						"content-type": guarded.mime,
						"cache-control": "private, max-age=60",
						"x-content-type-options": "nosniff",
						/* t45（T42-N2）：这张图只许同一来源的页面嵌。卡片是宿主 webview 里的同一个
						   origin，所以 same-origin 够用；加上它就堵掉「别的端口的页面 cross-origin
						   <img> 借这条路由读本地原图」这条路（光靠 nosniff 挡不住嵌图）。 */
						"cross-origin-resource-policy": "same-origin",
					},
				});
			}, "GET /comfyui/outpaint/source"),
		}),
	);

	/* 手画蒙版没有单独的 base64 上传口（Captain 裁定 #7 把 POST /comfyui/outpaint/mask 标成「可选」）：
	   卡片的蒙版走 body.mask 这一个字段就够 —— 盘上的绝对路径由 outpaint-canvas 上传，面板已上传的
	   image_name 直接复用，两种写法都支持，因此不必再开一条会多出一份副本的路由。 */
}
