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
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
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

/** 取图路由的图片白名单（只放行能安全内联进 <img> 的位图）。
 *  0.9.2 ④（真机④）补 .bmp：Chromium 一直能直接内联 BMP（readImageSizeFromPath 也早就会量 BMP 文件头，
 *  见上面那条 note 的 PNG/JPEG/WEBP/GIF/BMP 列表）—— 旧注释「BMP 浏览器不认」站不住，
 *  于是出现「尺寸量得出来、URL 却铸不出来」的第二条 source.url=null 路径。白名单口径与量尺寸口径对齐。 */
export const OUTPAINT_SOURCE_MIME_BY_EXT = new Map([
	[".jpg", "image/jpeg"],
	[".jpeg", "image/jpeg"],
	[".png", "image/png"],
	[".webp", "image/webp"],
	[".gif", "image/gif"],
	[".bmp", "image/bmp"],
]);

/** 预览取图的大小上限：32 MiB 够 4K 位图；再大的整张送进浏览器只是把预览表卡住。 */
export const OUTPAINT_SOURCE_MAX_BYTES = 32 * 1024 * 1024;

/** 宿主附件目录（托盘/对话附件落盘处）：原图常常就在这一带。 */
export const OUTPAINT_ATTACHMENTS_ROOT = join(homedir(), ".dsh", "attachments");

/* ── 0.9.3 ①：类型判定 = 扩展名优先，无扩展名时按文件头魔数兜底（铸票与读回**共用**这一条谓辞）────
   真机翻车形状（t1 §①）：DSH 宿主的附件是**内容寻址、不带扩展名**的文件
   （`~\.dsh\attachments\v1\objects\<2 hex>\<sha256>`；探针 B1a 扫到 564 个，全都没有扩展名）。
   旧版铸票（outpaintSourceEligible）与读回（outpaintSourceGuard）各自只问扩展名 ⇒ 附件原图量得出尺寸、
   却铸不出一张票（source.url = null），手工拼一条又在读回侧 400「收到扩展名「无扩展名」」——
   两条路各自把用户挡在门外；而插件量尺寸那一侧走的是**魔数**（lib/pixels.js readImageDims），
   所以「尺寸读得出、图出不来」正是这副分裂的长相。

   为什么是「扩展名优先、只对无扩展名兜底」而不是「内容优先」：verify-outpaint-params §M 0.9.2 ④
   钉着装 PNG 字节的 `.bmp` 必须以 `image/bmp` 送出（扩展名是用户对这个文件的承诺，浏览器按响应类型渲染），
   也钉着装 PNG 字节的 `.tiff` **仍然不铸票**（伪装不放开）。内容优先会把这两条一起推平；
   扩展名优先 + 空扩展名兜底同时满足「附件能出图」和「伪装不放开」。
   这里**故意不复用** lib/runtime.js 的 sniffImageMediaType：那条嗅探不认 BMP，且它的产物口径不归这张卡动
   （t1 探针 :194 钉着它现状）。本表的 BMP 分支与 lib/pixels.js:94 量尺寸那条同口径 ——
   否则「能量出尺寸」与「能出图」又会分叉，那正是本条要修掉的东西。 */

/** 读文件头若干字节（只读头，绝不整读；读不到交 null，由调用方判类型不过）。 */
function readFileHeadOf(abs, bytes = 64) {
	let fd = null;
	try {
		fd = openSync(abs, "r");
		const buf = Buffer.alloc(bytes);
		const got = readSync(fd, buf, 0, bytes, null);
		return got <= 0 ? null : buf.subarray(0, got);
	} catch {
		return null;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {}
		}
	}
}

/**
 * 原图类型判定（0.9.3 ① 唯一谓辞；铸票与读回都必须走它，不能再长第二套）。
 * → 媒体类型字符串；null = 这个路径现在不该出图。
 * 规则只有两条：① 有扩展名 ⇒ 只认白名单（伪装成 `.tiff` 的 PNG 仍然不放开）；
 * ② 没扩展名 ⇒ 按文件头魔数认（png / jpeg / gif / webp / bmp，与 lib/pixels.js 量尺寸同族）。
 */
export function outpaintSourceMediaType(abs) {
	const ext = extname(String(abs ?? "")).toLowerCase();
	if (ext !== "") return OUTPAINT_SOURCE_MIME_BY_EXT.get(ext) ?? null;
	const head = readFileHeadOf(abs);
	if (head === null || head.length < 12) return null;
	if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return "image/png";
	if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
	if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x38 && (head[4] === 0x37 || head[4] === 0x39) && head[5] === 0x61) return "image/gif";
	if (head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") return "image/webp";
	if (head[0] === 0x42 && head[1] === 0x4d) return "image/bmp";
	return null;
}

/**
 * 铸票侧的失败码（0.9.3 ①）：旧版 outpaintSourceUrl 判不过就交一个裸 null，卡片只能对着「URL 为空」
 * 猜三种原因（client/index.js 那张预览卡的三因文案就是这份信息丢失的产物）。这里把同一批判定改成
 * 带码返回，board 载荷把码原样交给卡片（source.urlReason + source.urlReasonText）。
 * 固定码表：ok / empty / not-absolute / not-on-disk / ext / not-image / not-file / too-large。
 */
const OUTPAINT_SOURCE_REASON_TEXT = {
	ok: "已铸出取图票",
	empty: "没有原图路径（卡片没把 image 交给 board）",
	"not-absolute": "原图路径不是绝对路径：插件不去猜它相对谁",
	"not-on-disk": "原图不在盘上（文件被移动或改名过），请在文件选择框里重新选一张",
	ext: "带扩展名的原图只放行 png/jpg/jpeg/webp/gif/bmp；伪装成别的扩展名的图不放开",
	"not-image": "这张原图没有扩展名，内容也不是可预览的位图（png/jpg/jpeg/webp/gif/bmp 的文件头都不匹配）",
	"not-file": "image 指向的不是普通文件（目录或特殊文件）",
	"too-large": `原图超过预览取图上限 ${OUTPAINT_SOURCE_MAX_BYTES / (1024 * 1024)} MiB：预览表只要看清构图，请另存一张小一点的副本拿来预览`,
};

/**
 * 中文理由文案（卡面直接显示；未知码回落到通用文案，不出现空白）。
 * 0.9.4 I-b F-5：多一个**可选**的 `detail`，目前只有 `ext` 这一条码用得上（值是收到的扩展名原文）。
 * 铸侧这句话过去只报「只放行 png/jpg/…」，用户看不出自己那张到底是 `.tiff` 还是 `.heic`；
 * 读回侧那条 400（outpaintSourceGuard 里 `收到扩展名「${ext}」` 那句）早就点名了 ⇒ 同一件事两侧口径不齐。
 * 现在铸侧把原文带出来（detail 由 outpaintSourceEligible 交出来、经 outpaintSourceTicket 透到 board 载荷）。
 * 单参调用一字不变：verify-0.9.3-server §T 那三条钉（cjk / 含「放行」/ 未知码兜底逐字相等）全打在单参形态上。
 */
export function outpaintSourceReasonText(code, detail = null) {
	const text = OUTPAINT_SOURCE_REASON_TEXT[typeof code === "string" ? code : ""] ?? "原图取不出（未归类的原因）";
	if (code === "ext" && typeof detail === "string" && detail !== "") {
		return `${text}（收到的扩展名是「${detail}」：另存成上面那几种之一就能预览）`;
	}
	return text;
}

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
	if (image !== "" && !isAbsolute(image)) {
		/* 0.9.3 ①（真机①：工作区里的相对名）：这条闸原来一律 400「必须是绝对路径」，于是下面
		   boardCwd 那次 resolve 永远走不到相对名这一支 —— 卡片按自己会话工作区给相对名（用户在文件框里
		   选的是工作区里的文件，卡片只带得出名字）就只能吃 400。现在带**绝对 cwd** 的相对名放行：
		   落点就是卡片承诺的那个会话工作区（handler 里 resolve(boardCwd, imagePath)），
		   之后照样过 outpaintSourceTicket 那套资格闸与 outpaintSourceGuard 的取图闸。
		   放宽的只是「相对谁」，不是「能读哪张图」：绝对路径本来就能指任意盘符，签名票那侧的根判定一字未动。
		   没带可解析的绝对 cwd 时照旧 400，文案仍然点名「绝对路径」（verify-outpaint-params §G 钉着这条）。 */
		const cwd = String(searchParams.get("cwd") ?? "").trim();
		if (cwd === "" || !isAbsolute(cwd)) {
			return `image 是相对名「${image}」，但这次没带可解析的绝对 cwd：插件不去猜它相对谁 —— 要么给绝对路径，要么在 query 里带上会话工作区（cwd=绝对路径），插件按那个目录落这个相对名`;
		}
	}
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
	return outpaintSourceTicket({ image, sessionId, cwd }).url;
}

/**
 * 0.9.3 ①：铸票 + **带码诊断**。旧版判不过只交一个裸 null，卡片只能对着「URL 为空」猜三种原因
 * （client/index.js 那张预览卡的三因文案就是这份信息丢失的产物）。这里把同一条判定改成带码返回，
 * board 载荷把码原样交给卡片（source.urlReason + source.urlReasonText），卡面就能直接说为什么。
 * → `{ url, code, abs, detail }`：url 为 null 时 code 一定不是 "ok"，文案由 outpaintSourceReasonText(code, detail) 出。
 *   `detail`（0.9.4 F-5）只有 `ext` 那一条非空 = 收到的扩展名原文，其它码位是 null，调用方不必区分。
 * 固定码表：ok / empty / not-absolute / not-on-disk / ext / not-image / not-file / too-large。
 * `base`：相对名的落点（会话工作区）。铸票器自己**不**替用户 resolve 相对名（§L 钉着这条口径），
 * 是 board 路由先把 image 落成绝对路径再交进来 —— 这里带上 base 只为了把「为什么不是绝对路径」
 * 说清楚（点名它本来要相对谁），不改变「相对名不铸 URL」这件事。
 */
export function outpaintSourceTicket({ image = null, sessionId = null, cwd = null, base = null } = {}) {
	const raw = typeof image === "string" ? image.trim() : "";
	if (raw === "") return { url: null, code: "empty", abs: "", detail: null };
	if (!isAbsolute(raw)) {
		const where = typeof base === "string" && base.trim() !== "" ? `（会话工作区是 ${resolve(base.trim())}）` : "（这次连会话工作区都没带）";
		return { url: null, code: "not-absolute", abs: "", note: where, detail: null };
	}
	const resolved = resolve(raw);
	const eligible = outpaintSourceEligible(resolved);
	if (eligible.ok !== true) return { url: null, code: eligible.code, abs: resolved, detail: eligible.detail ?? null };
	const q = new URLSearchParams();
	q.set("image", resolved);
	q.set("sig", outpaintSourceSign(resolved, eligible.stat));
	if (validSessionId(sessionId)) q.set("sessionId", String(sessionId).trim());
	if (typeof cwd === "string" && cwd.trim() !== "") q.set("cwd", cwd.trim());
	return { url: `${OUTPAINT_SOURCE_ROUTE_PATH}?${q.toString()}`, code: "ok", abs: resolved };
}

/**
 * 铸 URL 与读回**共用**的资格判定（t49：两处必须是同一份规则，不能再长第二套）。
 * → `{ ok:true, stat, mime }` 或 `{ ok:false, code, detail? }`（0.9.3 ①：判不过要带码，board 载荷要说得出人话；
 *   0.9.4 F-5：`detail` 只在 `code === "ext"` 时非空 = 收到的扩展名原文，为的是让铸侧那句中文也能点名是哪一种扩展名）。
 * 这里不产生中文文案：文案由 outpaintSourceReasonText 按码出（铸侧）/ 读回那一侧按 errorCode 分档
 * （400 越界 / 400 非图片 / 404 不在盘上 / 503 锁住）。
 * 判定顺序 = 类型 → 在盘 → 常规文件 → 上限；类型这一步用 outpaintSourceMediaType
 * （有扩展名只认白名单，无扩展名按文件头），与读回侧 outpaintSourceGuard 完全同一套。
 */
function outpaintSourceEligible(abs) {
	const ext = extname(abs).toLowerCase();
	if (ext !== "" && !OUTPAINT_SOURCE_MIME_BY_EXT.has(ext)) return { ok: false, code: "ext", detail: ext };
	let stat = null;
	try {
		stat = statSync(abs);
	} catch {
		return { ok: false, code: "not-on-disk" };
	}
	if (!stat.isFile()) return { ok: false, code: "not-file" };
	/* 有扩展名的已经在表里了；无扩展名的读文件头（只读 64 字节，且此时路径已在盘上、是常规文件） */
	const mime = outpaintSourceMediaType(abs);
	/* 0.9.4 F-5/I-b 可达性口径：有扩展名的在 outpaintSourceEligible 开头那一步（ext 非空且不在
	   OUTPAINT_SOURCE_MIME_BY_EXT 里）就被拦成 ext 了，所以 mime===null 只可能来自「无扩展名 + 文件头
	   不匹配」这条腿 ⇒ 下面 `ext !== ""` 那一档【当前不可达】，它是上一版就写在那里的旧分支（本卡只把
	   detail 补上、保持两档对称；真要放开「伪装扩展名的图」得改开头那条谓辞，那是另一件事，不在本卡）。 */
	if (mime === null) return ext === "" ? { ok: false, code: "not-image" } : { ok: false, code: "ext", detail: ext };
	if (stat.size > OUTPAINT_SOURCE_MAX_BYTES) return { ok: false, code: "too-large" };
	return { ok: true, stat, mime };
}

/* 取图票的签名密钥。0.9.7 二轮 ②-A 之前的口径是「只在进程活着的这段时间里存在」：
   宿主或插件一重启，卡片里那些取图 URL（原图预览、蒙版格）就全部验不过 ⇒ 用户看到的是
   「恢复之后蒙版格仍裂」，而且这一条在真机上没法靠重跑渲染修，只能重开那一发。
   1.0.0 t7 把它落到 <数据目录>/.dsh-comfyui-source-sign-secret（0.9.5 #19 之后数据目录不再随升级蒸发）：
   重启之后旧票仍然验得过。安全面没变薄 —— 票照样绑着 size+mtime（见 sourceFingerprint），
   同名换一张文件照样废；泄漏出去的仍是「本机已展示过的图」这一档，且那份文件住在用户数据目录里，
   不进资产根、不进托盘、不进包目录（升级不会被替换掉）。 */
export const SOURCE_SIGN_SECRET_FILE = ".dsh-comfyui-source-sign-secret";
let SOURCE_SIGN_SECRET = randomUUID();

/**
 * 读那份密钥；没有就读不到 ⇒ 生成一份并落盘（离线/没给数据目录 ⇒ 回一份临时的，不抛）。
 * 坏文件（不是 hex）不静默复用：重新生成并 warn 一句「旧票会失效」。写不进去也 warn，
 * 但本轮仍然用这一份新密钥（保持同一进程内自洽），只是下一次重启会换。
 */
export function readOrCreateSourceSignSecret(dataDir, { log = console } = {}) {
	if (typeof dataDir !== "string" || dataDir.trim() === "") return randomUUID();
	const file = join(dataDir, SOURCE_SIGN_SECRET_FILE);
	let missing = false;
	try {
		const here = readFileSync(file, "utf8").trim();
		if (/^[0-9a-f]{32,256}$/i.test(here)) return here;
		log?.warn?.(`dsh-comfyui: 取图票密钥文件 ${file} 的内容不像密钥（不是 hex），这一轮重新生成一份：卡片里旧的取图 URL 会失效，那是重新铸票，不是渲染坏了`);
	} catch (error) {
		if (error?.code === "ENOENT") missing = true;
		else log?.warn?.(`dsh-comfyui: 读不到取图票密钥（${error instanceof Error ? error.message : String(error)}）：这一轮先用进程级临时密钥`);
	}
	const fresh = `${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}`;
	if (!missing) return fresh; // 上面已经 warn 过（坏文件）⇒ 别再落盘盖掉那份，人可能要对着它查
	try {
		mkdirSync(dataDir, { recursive: true });
		// 1.0.0 t15（t11 复核 T11-4）：`mode` 落在 `mkdirSync` 上而不是 `writeFileSync` 上是故意的 ——
		// 文件已存在时 `writeFileSync` 的 `mode` **不会**改既有权限，写进去也没用；建目录那一步才是真闸。
		// 0600：这把密钥泄露等于任何人都能伪造「这张图是这个文件的原样副本」那张凭证（0.9.7 二轮 ②-A 的
		// 那整块机制就是靠它签名的）。Windows 侧 NTFS ACL 不理这个位（本机看不出差别），NAS/Linux/SMB 上
		// 它是有意义的 —— 写不生效也绝不因此报错：权限不是这一发的成败条件。
		writeFileSync(file, fresh, { encoding: "utf8", mode: 0o600 });
		return fresh;
	} catch (error) {
		log?.warn?.(`dsh-comfyui: 取图票密钥写不进 ${file}（${error instanceof Error ? error.message : String(error)}）⇒ 本轮退回进程级：宿主或插件重启后卡片里旧的取图 URL 会失效（0.9.7 二轮 ②-A 那条现象仍在），不是渲染坏了`);
		return fresh;
	}
}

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
	/* 0.9.3 ①：带扩展名的走白名单（伪装成 `.tiff` 的 PNG 仍然当场挡掉，那是 t49 钉着的口径）；
	   **没有**扩展名的（DSH 宿主附件对象正是这个形状：内容寻址、无扩展名）不在这里下结论，
	   推迟到根判定之后按文件头认（见下面 outpaintSourceMediaType 那一步）。
	   顺序不能反：根约束之前去读任意路径的字节，等于把这条路由变成「任意文件是什么类型」的嗅探口。 */
	let mime = null;
	if (ext !== "") {
		const byExt = OUTPAINT_SOURCE_MIME_BY_EXT.get(ext);
		if (byExt === undefined) {
			return { abs, mime: null, size: null, code: "ext", roots: roots ?? null, signed: false, errorCode: 400, error: `原图预览只放行 ${[...OUTPAINT_SOURCE_MIME_BY_EXT.keys()].join("/")} 这几种位图（收到扩展名「${ext}」）：浏览器内联不了别的格式` };
		}
		mime = byExt;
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
	/* 0.9.4 I-b F-6：把「越界」与「票作废」分开说 —— 旧写法只有下面那一条「原图不在允许的范围里」，
	   它讲的是规则不是原因：票明明带着（sig 非空）、文件也明明在盘上，签名却验不过。这几乎总是
	   「原图在铸票之后被改过」——票绑的是字节数 + mtimeMs（sourceFingerprint），改一笔就对不上，
	   用户完全不知道回卡上重取一次就能修；少数情况是这条 sig 来自别的图（verify-outpaint-params §N
	   成对断言③那种「A 图的票套到 B 图」的借票），两种码位本来就无法区分（sig 是个单向摘要），
	   所以文案把两个原因并列、只给同一条指引：回扩图卡按「重试」重新向 board 取一次。
	   码位与闸门一字不改：仍是 code:"out-of-roots" + errorCode 400（verify-0.9.3-server §D4a/§D4b、
	   verify-outpaint-params §L/§N 钉着这条中文里的「原图不在允许的范围里」「宿主附件目录」
	   「插件不承认请求方自己填的 cwd」三个片段）⇒ 过期那一档把原来那句根判定【原样】附在后面，
	   只是把它降成第二句；没带 sig（§N 摘签名那条腿）走的仍是下面那条一字未变的文案。 */
	const sigPresent = typeof sig === "string" && sig.trim() !== "";
	const ticketStale = sigPresent && stat !== null && !signed;
	const outOfRootsText = `原图不在允许的范围里：${abs}。自己拼的 URL 只发这几类根之下的图 —— 插件自己的资产根（tmp/sessions/preview，board query 带 sessionId 就吃这条）、宿主附件目录（${OUTPAINT_ATTACHMENTS_ROOT}）${signed ? "、以及本次带签名 URL 带来的会话工作区" : "（会话工作区要靠 payload 里那条带签名的 source.url：插件不承认请求方自己填的 cwd，那等于放开整盘；卡片也别指望插件把进程自己的 cwd 当可读根）"}；插件铸过签名的那条 source.url 走能力票、不看根（t49），要预览别处的图请让卡片/工具把它作为原图交给插件，别自己拼`;
	if (!signed && !allowed.some((root) => insideRoot(root, canon))) {
		return {
			abs,
			mime,
			size: stat?.size ?? null,
			code: "out-of-roots",
			roots: allowed,
			signed,
			errorCode: 400,
			error: ticketStale
				? `这条取图 URL 已经作废：它带的签名与当前这份原图对不上号（票是按「确切路径 + 字节数 + 修改时间」签的，原图被改过就作废；这条签名来自别的图也一样对不上）。请在扩图卡上按「重试」重新向 board 取一次 —— 插件会按改过之后的原图重签一张，代价只是原图预览重取。同时按根判定它也不合格：${outOfRootsText}`
				: outOfRootsText,
		};
	}
	if (statError !== null) {
		return { abs, mime, size: null, code: "stat-error", roots: allowed, signed, errorCode: 503, error: `原图读不了：${abs}（${statError?.code ?? String(statError)}）—— 文件可能被别的程序锁住，稍后再试` };
	}
	if (stat === null) {
		return { abs, mime, size: null, code: "not-on-disk", roots: allowed, signed, errorCode: 404, error: `原图不在盘上：${abs}（卡片不会替你复制或改名，请在文件选择框里重新选一张）` };
	}
	if (!stat.isFile()) return { abs, mime, size: null, code: "not-file", roots: allowed, signed, errorCode: 400, error: `image 指向的不是普通文件：${abs}` };
	if (stat.size > OUTPAINT_SOURCE_MAX_BYTES) {
		return { abs, mime, size: stat.size, code: "too-large", roots: allowed, signed, errorCode: 400, error: `原图 ${(stat.size / (1024 * 1024)).toFixed(1)} MiB 超过预览取图上限 ${OUTPAINT_SOURCE_MAX_BYTES / (1024 * 1024)} MiB：预览表只要看清构图，请先另存一张小一点的副本再拿来预览（跑图时插件仍然按原图路径读，一字节不动）` };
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
		return { abs, mime, size: stat.size, code: "symlink-escape", roots: allowed, signed, errorCode: 400, error: `原图经符号链接指向范围外：${abs} → ${real}（同上：只发插件资产根 / 附件目录${signed ? " / 签名带来的会话工作区" : ""} 里的图）` };
	}
	/* 0.9.3 ① 的最后一步（根判定/复检都过了才读文件头）：无扩展名的原图按内容认类型，
	   与铸票侧共用 outpaintSourceMediaType 这一条谓辞 —— 铸与读必须同进同退，否则
	   「铸得出票却读不回」/「读得回却铸不出票」这两种分叉又会各自出现（真机① 就是它们叠出来的长相）。
	   认不出类型就给一条能说清的 400：这条以前是「收到扩展名「无扩展名」」那种把用户问懵的文案。 */
	if (mime === null) {
		const sniffed = outpaintSourceMediaType(abs);
		if (sniffed === null) {
			return { abs, mime: null, size: stat.size, code: "not-image", roots: allowed, signed, errorCode: 400, error: `原图没有扩展名，文件头也不是 ${[...OUTPAINT_SOURCE_MIME_BY_EXT.values()].map((m) => m.replace("image/", "")).join("/")} 里的任何一种位图：${abs}（宿主附件里那种内容寻址文件我们认，前提是它真是一张位图）` };
		}
		mime = sniffed;
	}
	return { abs, mime, size: stat.size, code: "ok", roots: allowed, signed, error: null, errorCode: null };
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
function outpaintRunPayload(result, { runId, sessionId, workflowName, params, geometry, workflowDefaulted = false, cardRun = "" }) {
	const files = Array.isArray(result?.files) ? result.files : [];
	const geometryOut = geometry ?? result?.outpaintGeometry ?? null;
	return {
		ok: true,
		runId,
		sessionId,
		/* 0.9.3 ⑦：把卡片那次提交的归属键原样回显，并把**每次抽张**的槽位事实搬出来
		   （runtime 在跑完每一抽时挂的 result.outpaintSlots：`{ slot, attemptIndex, promptId, jobId, files, seed, ok }`，
		   slot 从 1 起、就是 attempt.index，也就是这张图在 N 格画廊里的第几格）。
		   `slots: null` 只有一种含义：这次执行没交这份事实（例如注入的假执行口 / 老版 runtime），
		   卡片就退回它原有的「按 job.attempt.total 铺占位」口径 —— 这里不替 runtime 编一份映射。
		   回执里 files / debugFiles / failures / promptIds 的语义一字未改（0.9.2 兼容），新增的都是加法键。 */
		cardRun: typeof cardRun === "string" && cardRun !== "" ? cardRun : null,
		slots: Array.isArray(result?.outpaintSlots) ? result.outpaintSlots : null,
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
	/* 1.0.0 t7 ②-A：把密钥换成数据目录里那份（每次注册都重读一次，同一份文件 ⇒ 同一把密钥）。
	   deps.dataDirOf 没给（离线套件的假 deps）⇒ 静默保持进程级那份：那是测试形状，不是生产缺图，
	   不值得在别人的 warn 计数上刷一句。 */
	const signDataDir = typeof deps.dataDirOf === "function" ? deps.dataDirOf() : null;
	if (typeof signDataDir === "string" && signDataDir.trim() !== "") SOURCE_SIGN_SECRET = readOrCreateSourceSignSecret(signDataDir, { log });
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
				/* 0.9.2 ④（真机④ · 服务端半边）：下面量尺寸走的是 resolve()（相对名按进程 cwd 收），
				   而下面铸原图 URL 那一行过去把【原样的】imagePath 交给 outpaintSourceUrl —— 那个口径只认
				   绝对路径（0.9.4 I-b F-4 更正 cite：这条绝对路径闸现势住在 outpaintSourceTicket 开头的
				   `if (!isAbsolute(raw))` 那一条，交的是 `{url:null, code:"not-absolute", note:…}`；旧注释写的
				   「:224 `abs === "" || !isAbsolute(abs)` 直接 return null」在 0.9.3 ① 带码改造之后已不存在），
				   于是文件选择框带回来的
				   相对名一律 source.url = null ⇒ 卡片尺寸正常、原图却画不出来，只剩一块写死的「原图」占位。
				   现在 resolve 的结果提出一份（sourceAbs），量尺寸与铸 URL 吃同一个绝对路径：
				   相对名照样能出图，source.name 仍是用户给的那一份（卡片上要显示用户输入的原图名）。
				   0.9.3 ①：落点从【进程 cwd】换成【query 带来的会话 cwd】。旧写法的 resolve(imagePath) 拿的是
				   插件被拉起时那个目录（宿主控制台所在处），而卡片在 query 里带的正是它自己的 sessionCwd：
				   同一个相对名在两个目录下指向两个地方 ⇒ 真机上「工作区里的相对名」时好时坏（量尺寸 404、
				   或量到了另一张图）。给 resolve 传第二参不放宽任何闸：绝对路径时 path.resolve 忽略第二参，
				   闸仍然是「铸票器不替用户 resolve 相对名」（§L 钉着），只是把落点换成卡片承诺的那个目录。
				   0.9.4 I-b F-3：这一行【不再】写「缺 cwd 就退回进程自己的目录」。旧注释那两句都不对：
				   ① 「与 run 路 :747 那条同口径」——run 路那条兜底住在 run handler 里（只有 `body.cwd` 缺省时
				   才 resolve 进程 cwd，就在该 handler 里 workflowDefaulted 之后那一步），旧 cite 指的 :747 其实
				   是 workflowDefaulted 那行，从一开始就错位；
				   ② 「不因此新增拒绝分支」——事实恰恰相反：boardQueryError（本文件开头那条 GET 形状校验，
				   handler 在上面就先 400 掉了）对「相对名 + 没有可解析的绝对 cwd」是直接拒绝的，于是那条
				   兜底从来没有可观测效果 —— 能走到这里的只剩两种情形：image 本来就是绝对路径（path.resolve
				   忽略第二参，兜底填什么都不改变结果），或者 query 带了可解析的绝对 cwd。它是死分支。
				   现在缺 cwd 就交空串：resolve("", 绝对路径) 与 resolve(进程 cwd, 绝对路径) 逐字节相同，
				   而「相对名 + 空 boardCwd」这个组合被上面那条 400 挡在外面 ⇒ 这一行读起来就是它自身的
				   可达性：boardCwd 只有「校验过的绝对会话目录」与「空（没有相对名要落点）」两种形态。
				   run 路那条 body.cwd 兜底一字未动（那是另一件事：run 的 cwd 是产物落点的根，不是读原图的闸；
				   §M 那枚「可读根清单里不许出现进程工作目录」的钉针对的是 outpaintSourceRoots，不是它）。 */
				const boardCwdArg = typeof q.get("cwd") === "string" ? q.get("cwd").trim() : "";
				const boardCwd = isAbsolute(boardCwdArg) ? resolve(boardCwdArg) : "";
				const sourceAbs = imagePath === "" ? "" : resolve(boardCwd, imagePath);
				if (sourceAbs !== "") {
					if (!existsSync(sourceAbs)) return sendError(res, 404, `原图不在盘上：${sourceAbs}；请在文件选择框里重新选一张，插件不会替你复制或改名`);
					const dims = readImageSizeFromPath(sourceAbs);
					if (dims === null) {
						source.note = `读不出这张原图的尺寸（${sourceAbs} 的文件头不是插件认识的 PNG/JPEG/WEBP/GIF/BMP）：四边边距请按像素自己填`;
					} else {
						source.width = dims.width;
						source.height = dims.height;
					}
				}
				const declaredW = Number(q.get("sourceWidth"));
				const declaredH = Number(q.get("sourceHeight"));
				if (Number.isInteger(declaredW) && declaredW > 0) source.width = declaredW;
				if (Number.isInteger(declaredH) && declaredH > 0) source.height = declaredH;
				/* 0.9.3 ①：为什么这张原图出不了图 —— 铸票失败不再只交一个裸 null。
				   outpaintSourceTicket 与铸 URL 用的是**同一条**资格谓辞（outpaintSourceEligible），
				   所以「url 为空」与「reason 说的原因」不可能各说一套；代价是这条谓辞走两遍
				   （两次 stat + 无扩展名时两次 64B 头读），换掉的是卡片那三因猜测（t3 直接显示 reasonText）。
				   铸不出票的每一种原因都有中文文案：见 outpaintSourceReasonText 那张码表。
				   0.9.4 I-b F-4（可达集合口径；F-8 那条客户端注释要复制同一份，两处别再打架）：那张码表的
				   【八个码位是完整集】，board 路可达的只有其中六个 —— ok / empty / ext / not-file / not-image /
				   too-large。另外两条在这条路上不可观测，证据就在本块上面几行：
				   · not-absolute 不可达：铸票之前已经先把 imagePath 按会话工作区 resolve 成绝对路径（sourceAbs
				     那一步），交进票器的要么是绝对路径、要么是空串（空串先走 empty），永远进不了 isAbsolute
				     那条拒绝分支 —— 这条闸是给「直接把用户原文塞进票器」的调用方（工具路 / 纯函数直调）准备的；
				   · not-on-disk 不可达：同一块里对 sourceAbs 的 existsSync 检查先 404 掉了（文案「原图不在盘上：…
				     请在文件选择框里重新选一张」），票器里 statSync 吃到 ENOENT 只剩 existsSync 之后被改名/删除
				     这种竞态形态；真到那一步也只是把同一条「不在盘上」从 404 换成载荷里的 reason，不会多一种码。
				   ⇒ 卡片不必为 not-absolute / not-on-disk 写 board 路文案（它们只在纯函数直调与工具路里出现）。
				   0.9.4 I-b F-5：ext 那一条现在把【收到的扩展名原文】一起交出来（outpaintSourceEligible 的
				   detail → 这里的 sourceTicket.detail → reasonText 的第二参），于是卡面那句中文能说清是
				   `.tiff` 还是 `.heic`，与读回侧 400 里「收到扩展名「.tiff」」那句对齐。 */
				const sourceTicket = outpaintSourceTicket({ image: sourceAbs, sessionId: q.get("sessionId"), cwd: q.get("cwd"), base: boardCwd });
				const sourceUrlReason = imagePath === "" ? "empty" : sourceTicket.code;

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
						   知道允许根），image 为空时是 null —— 卡片留占位，不白屏。
						   0.9.2 ④：交出去的是上面 resolve 过的 sourceAbs（与量尺寸同一份），不再是用户输入的
						   原始名 —— outpaintSourceUrl 只认绝对路径，相对名过去永远铸不出 URL（真机④）。 */
						sourceUrl: outpaintSourceUrl({ image: sourceAbs, sessionId: q.get("sessionId"), cwd: q.get("cwd") }),
						/* 0.9.3 ①：失败码 + 中文文案（t3 只需显示 source.urlReasonText，不再自己猜三因）。
						   字面量那行 `sourceUrl: outpaintSourceUrl({ image: sourceAbs, sessionId:` 故意保留
						   （verify-outpaint-params §L 钉着「铸票交的就是 resolve 过的那一个」），
						   所以这里走第二遍同一谓辞去取码 —— 两份判定同源，不会各说一套。
						   负控①（tests/verify-0.9.3-server.mjs §H + §N1）：把本块上面那行 sourceUrl: outpaintSourceUrl(...) 临时换成 null，
						   那条端到端回归会红 9 条（四条 §H 各两条 + 套件汇总）—— 复核时照这一步验一次鉴别力，
						   跑完按原文还原（还原后那行里不该留下任何临时标记，字面量也不该变）。 */
						sourceUrlReason,
						sourceUrlReasonText: outpaintSourceReasonText(sourceUrlReason, sourceTicket.detail),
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
				/* 0.9.3 ⑦：卡片每次提交自带一个 cardRun（`^[A-Za-z0-9_-]{8,64}$`，已在
				   validateOutpaintRunBody 里校过形状）。它是「这一次提交」的归属键：N 抽的 N 个 bus 作业
				   都带同一个 cardRun，卡片据此把自己那次的在飞作业认领回来（多卡、重抽、跨回合都不串），
				   并且它【不进模型参数】（outpaintRunParams 里没有它，工具描述也没有它），
				   所以模型永远不能替用户指定，也就不会被写进任何一份模型可见文本。 */
				const cardRun = typeof body.cardRun === "string" ? body.cardRun.trim() : "";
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
					result = await runOutpaint({ sessionId, cwd, workflowName, params, runId, label, cardRun, entryNames: entryNames() });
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
				const payload = outpaintRunPayload(result, { runId, sessionId, workflowName, params, geometry, workflowDefaulted: pickedRun.defaulted, cardRun });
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
