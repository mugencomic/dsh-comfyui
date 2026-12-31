/* verify-1.0.0-longterm.mjs — 长期目标 1.0.0「图片输入托盘接管宿主原生图片输入」的验收套件。
 *   合同：docs/1.0.0-longterm-design.md（M1-M5 范围、§3 落点、§4 兼容 C-1..C-11、§5 五层测试、§6.1 待验证 V-1..V-4）。
 *
 * 钉的是七组，缺一组就少一条护栏：
 *   §A 资产根搬到数据目录（M1 + 0.9.6 #2）：解析档位、包内退路【必须点名】、一次性迁移的语义
 *      （只搬持久根 sessions、scratch 两根原地清不搬、撞名保留旧份、绝不删用户文件、标记幂等），
 *      以及「载入清扫不扫 sessions 根」这条 0.8.0 契约②。
 *   §B 落点形状闸收紧（0.9.7 未决项 #8 RESIDUAL-1）：只有 <sessionId>/<落点目录>/<文件> 三段才算插件写过的形状；
 *      0.9.7 实测过的绕过（tmp/inpaint/x.png 缺 session 层）必须被拦；并钉「扫哪儿」与「按哪判形状」分离的修法。
 *   §C 收下的原图与它的身份证（M3 存储模型）：字节帽、名字净化、落点与撞名后缀、sidecar 的 sha/尺寸、按内容身份找回。
 *   §D 三条新路由 e2e（ingest / resolve / strays）：字节守恒、去重不重复落盘、名字与字节不符按字节改扩展名、
 *      超限与不可读字节的回执、根外路径 403、失效引用是【数据】(200 + exists:false) 不是 404。
 *   §E 引用换算（M4）：`@…` / `asset:<sha>` 落成绝对路径；三条口径 —— 只认显式引用（认不出就报错并给出路）、
 *      裸文件名不判死（0.9.6 那种已上传 image_name 的既有流程）、绝对路径【不带外壳】不判存在（既有错误面不变）；
 *      这一步必须排在 size-defaults 与 upload-image-* 之前。
 *   §F 客户端那格纯函数（M2 桥接 + 程序化插入 + 收下）：一次点击只做一件事（插进去就不再写剪贴板）、
 *      门面拒了就如实降级、绝不谎报「已插入」；分块 base64 与 fetch 接线；托盘内拖入才收下（不抢宿主拖拽）。
 *   §G 兼容与不回归：image/image2…image8 参数名一个没改、宿主归一化副本没被当原件、没有新增设置键、
 *      四份文档的更正落笔（0.9.11「宿主没有草稿通道」作废 / 0.5.0 行号作废 / asar_extract.js 的 asar 路径失效）。
 *
 * 现场纪律：落盘全在 os.tmpdir() 下的桩根里；真实的 store/、workflows/、settings.json 一个字节都不写。
 * 跑法：node tests/verify-1.0.0-longterm.mjs
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	ASSET_KIND_BY_EXT,
	ASSET_LANDING_SUBDIRS,
	ASSET_META_SIDECAR_SUFFIX,
	ASSET_META_VERSION,
	ASSET_STRAYS_MAX,
	BUNDLE_DIR,
	INGEST_BODY_BYTES,
	INGEST_MAX_FILE_BYTES,
	assetFingerprint,
	assetMetaSidecarPathFor,
	assetRoots,
	assetSidecarPayloadOf,
	findAssetByFingerprint,
	inputLandingPathFor,
	isManaged,
	isWritableManaged,
	pluginLandingFile,
	readAssetMetaSidecar,
	sanitizeIngestAssetName,
	sniffImageExt,
	walkPluginAssets,
	walkStrayAssetFiles,
	writeAssetMetaSidecar,
} from "../lib/assets.js";
import {
	ASSET_PREVIEW_DIR_NAME,
	ASSET_ROOTS_MARKER_FILE,
	ASSET_ROOTS_SCHEMA,
	ASSET_ROOTS_SUBPATH,
	ASSET_SESSIONS_DIR_NAME,
	ASSET_TMP_DIR_NAME,
	DURABLE_ASSET_ROOT_DIR,
	LEGACY_ASSET_DIR_NAMES,
	assetRootsMarkerFile,
	ensureAssetRoots,
	legacyAssetRootDirs,
	migrateLegacyAssetRoots,
	readAssetRootsMarker,
	resolveAssetRoots,
	writeAssetRootsMarker,
} from "../lib/asset-roots.js";
import { ROUTE_BASE } from "../lib/http.js";
import {
	IMAGE_REFERENCE_ASSET_PREFIX,
	IMAGE_REFERENCE_PARAM_KEYS,
	RUN_PREPARE_STEPS,
	findImageReferenceByName,
	imageReferenceMissMessage,
	imageReferenceRoots,
	imageRefLandingOf,
	imageRefsProjectionOf,
	resolveImageReferenceValue,
	stripImageReferenceSyntax,
} from "../lib/runtime.js";
import {
	ASSET_INGEST_ROUTE_PATH,
	ASSET_RESOLVE_ROUTE_PATH,
	ASSET_STRAYS_ROUTE_PATH,
	registerAssetRoutes,
} from "../lib/routes/assets.js";
/* 1.0.0 M1 的只读出口（§H 要直接喂假 roots/假 marker —— 口径不能由测试自己抄一份）。 */
import { readAssetRootsEnvelope } from "../lib/routes/status.js";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const readSrc = (...parts) => readFileSync(join(ROOT, ...parts), "utf8");
const ASSETS_SRC = readSrc("lib", "assets.js");
const ROUTES_SRC = readSrc("lib", "routes", "assets.js");
const RUNTIME_SRC = readSrc("lib", "runtime.js");
const INDEX_SRC = readSrc("index.js");
const CLIENT_SRC = readSrc("client", "index.js");
const SETTINGS_SRC = readSrc("lib", "settings.js");
const ASSET_ROOTS_SRC = readSrc("lib", "asset-roots.js");
const STATUS_SRC = readSrc("lib", "routes", "status.js");

let pass = 0;
const failures = [];
const ok = (cond, label) => { if (cond === true) pass += 1; else failures.push(label); };
const eq = (got, want, label) => ok(Object.is(got, want) || JSON.stringify(got) === JSON.stringify(want), `${label} —— 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
const has = (text, needle, label) => ok(typeof text === "string" && text.includes(needle), `${label} —— 应含「${needle}」，实得${typeof text === "string" ? `「${text.slice(0, 200)}」` : "（不是字符串）"}`);
const noHas = (text, needle, label) => ok(typeof text === "string" && !text.includes(needle), `${label} —— 不该含「${needle}」`);
const countOf = (needle, span) => (typeof span === "string" ? span : CLIENT_SRC).split(needle).length - 1;
const section = (title) => console.log(`\n--- ${title} ---`);

/* 通用切片：从锚点切一段源码；锚点丢了直接算失败（防止改动把锚点弄丢后测试空跑）。 */
const slice = (src, startAnchor, endAnchor, label) => {
	const a = src.indexOf(startAnchor);
	if (a < 0) { ok(false, `切片起点锚点丢了：${label}`); return ""; }
	const b = endAnchor === null ? src.length : src.indexOf(endAnchor, a);
	if (b < 0) { ok(false, `切片终点锚点丢了：${label}`); return ""; }
	return src.slice(a, b + endAnchor.length);
};

const scratch = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), "dsh-100-")); scratch.push(d); return d; };
const seed = (p, bytes = Buffer.from("BYTES")) => {
	const dir = p.lastIndexOf("\\") >= 0 || p.lastIndexOf("/") >= 0 ? p.slice(0, Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/"))) : "";
	if (dir !== "") mkdirSync(dir, { recursive: true });
	writeFileSync(p, bytes);
	return p;
};
/* 真 1×1 PNG（读得出宽高，跟真机原图一样有卡片比例）；另有 8×8 PNG 用来验「字节说了算」。 */
const PNG_1PX = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const shaOf = (buf) => createHash("sha256").update(buf).digest("hex");

/* 路由桩（照 verify-0.9.7-assets-own-only.mjs 的做法：假 req/res + 假 webServer，根可覆盖 ⇒ 不碰真实根）。 */
const fakeRes = () => {
	const res = { statusCode: 0, json: null, text: "", writeHead(code, headers) { res.statusCode = code; res.headers = headers; }, end(chunk) { res.text = String(chunk ?? ""); try { res.json = JSON.parse(res.text); } catch { res.json = null; } } };
	return res;
};
const getReq = (url) => ({ method: "GET", url, headers: {}, [Symbol.asyncIterator]: async function* () {} });
const postReq = (body, path) => ({
	method: "POST",
	url: path,
	headers: { "content-type": "application/json" },
	[Symbol.asyncIterator]: async function* () { yield Buffer.from(typeof body === "string" ? body : JSON.stringify(body)); },
});
const assetRoutes = (options = {}) => {
	const routes = new Map();
	registerAssetRoutes({ effect: (fn) => { fn(); }, get: () => undefined }, { register: (r) => routes.set(`${r.kind} ${r.path}`, r) }, options);
	return routes;
};
const hit = async (routes, key, req) => { const res = fakeRes(); await routes.get(key).handler(req, res); return res; };

/* ============================ §A 资产根：搬到数据目录（M1 / 0.9.6 #2） ============================ */
section("§A 资产根解析与一次性迁移（原图不再随升级蒸发）");
eq(ASSET_ROOTS_SUBPATH, join("assets", "v1"), "资产根子路径就是 assets/v1（与 settings/store 同一数据目录下同级）");
eq([ASSET_TMP_DIR_NAME, ASSET_SESSIONS_DIR_NAME, ASSET_PREVIEW_DIR_NAME], ["tmp", "sessions", "preview"], "三根的新名与旧名一一对应（迁移就是同名换爹）");
eq(LEGACY_ASSET_DIR_NAMES, ["tmp", "sessions", "preview"], "旧根名钉死三枚（旧绝对路径的只读回退靠它们）");
eq(DURABLE_ASSET_ROOT_DIR, ASSET_SESSIONS_DIR_NAME, "只有 sessions 是【持久】根 ⇒ 迁移只搬它（tmp/preview 是 scratch，契约就是每次载入清空）");

{
	const dataDir = mk();
	const bundle = mk();
	const roots = resolveAssetRoots({ dataDir, bundleDir: bundle });
	eq(roots.dataDirSource, "explicit", "给了显式 dataDir 就用它（套件与 index.js 拿到宿主档之后都走这档）");
	eq([roots.tmpRoot, roots.sessionsRoot, roots.previewRoot], [join(dataDir, "assets", "v1", "tmp"), join(dataDir, "assets", "v1", "sessions"), join(dataDir, "assets", "v1", "preview")], "三根落在 <数据目录>/assets/v1/ 下");
	eq(roots.fallback, false, "数据目录可写 ⇒ 不落包内");
	eq(roots.legacy, { tmpRoot: join(bundle, "tmp"), sessionsRoot: join(bundle, "sessions"), previewRoot: join(bundle, "preview") }, "旧根从 bundleDir 算（升级前的原图还在那儿）");
	ok(existsSync(roots.root), "resolveAssetRoots 至少把 assets/v1 这一层建出来（三根由 ensureAssetRoots 补齐，见下）");
	eq(ensureAssetRoots(roots).ok, true, "ensureAssetRoots 报告成功（载入路径靠它把三根备齐）");
	ok(existsSync(join(roots.root, "tmp")) && existsSync(roots.sessionsRoot) && existsSync(roots.previewRoot), "ensureAssetRoots 把三根补齐（载入路径不靠调用方 mkdir）");
	eq(legacyAssetRootDirs(roots).length, 3, "legacyAssetRootDirs(roots) 给三根");
	eq(legacyAssetRootDirs(bundle), [join(bundle, "tmp"), join(bundle, "sessions"), join(bundle, "preview")], "legacyAssetRootDirs(包目录字符串) 也认（assets.js 里 isManaged 的只读回退吃这一形）");
	/* 0.9.7 那把「只读三扇门」的门不能因为搬根而死：旧包内绝对路径仍算托管（只读），但不许再写。
	   这里只做路径算术（isManaged / isWritableManaged 是纯前缀判定，不 stat 盘），不往真实包里写一个字节。 */
	const legacyFile = join(BUNDLE_DIR, "sessions", "sess-old", "image", "old.png");
	ok(isManaged(legacyFile), "旧包内 sessions 下的绝对路径仍算托管（升级前那几轮的图点得开，C-2）");
	eq(isWritableManaged(join(assetRoots().sessionsRoot, "sid-1", "input", "x.png")), true, "本进程的【新根】下的路径可写（写闸门认的是这一份，跨环境不写死）");
	eq(isWritableManaged(legacyFile), false, "旧根只读：写闸门不认它（不再往升级会被整包替换的格里塞东西）");
}
{
	/* 包内退路必须【点名】：落在 <包>/data 就等于随升级蒸发，这是 C-6 的口径，静默换根是最坏的形状。 */
	const blocked = mk();
	writeFileSync(join(blocked, "afile"), "x");
	const roots = resolveAssetRoots({ dataDir: join(blocked, "afile", "nested"), bundleDir: blocked });
	eq(roots.fallback, true, "数据目录建不出来 ⇒ 走包内退路并把 fallback 标出来");
	eq(roots.dataDirSource, "fallback-bundle-data", "退路档位有名有姓（状态出口与告警按这个名字点名）");
	eq(roots.sessionsRoot, join(blocked, "data", "assets", "v1", "sessions"), "退路落在 <包>/data/assets/v1/sessions");
	has(roots.primaryError ?? "", "不可用", "退路必须带上主路径为什么不行（primaryError 不是装饰）");
}
{
	/* 迁移语义四条：只搬持久根、scratch 不搬、撞名保留旧份、标记幂等，且任何一步都不删用户文件。 */
	const bundle = mk();
	const dataDir = mk();
	seed(join(bundle, "sessions", "sessA", "image", "keep.png"), PNG_1PX);
	seed(join(bundle, "tmp", "sessB", "image", "scratch.png"), Buffer.from("SCRATCH"));
	seed(join(bundle, "preview", "p.png"), Buffer.from("PREVIEW"));
	let roots = resolveAssetRoots({ dataDir, bundleDir: bundle });
	rmSync(roots.sessionsRoot, { recursive: true, force: true }); // 迁移要跑在 ensureAssetRoots 之前：目标根不存在才有整根 rename 的快路
	const report = migrateLegacyAssetRoots(roots, { sweepScratch: false });
	ok(report.attempted === true, "首次迁移会动手");
	ok((report.durableMoved ?? 0) >= 1, "持久根里的条目搬走了（durableMoved 有数）");
	ok(existsSync(join(roots.sessionsRoot, "sessA", "image", "keep.png")), "搬完之后原图在新根读得到");
	ok(readFileSync(join(roots.sessionsRoot, "sessA", "image", "keep.png"), "utf8") === PNG_1PX.toString("utf8"), "搬的是字节本体，不是副本占位");
	/* T20 #8：这一行原来带一个 `|| true`，等于永真、永远绿 —— 拆成两枚实断言。
	   sweepScratch:false 时旧 tmp 那份【必须还在原地】（迁移不搬 scratch，也不清它）。 */
	ok(existsSync(join(bundle, "tmp", "sessB", "image", "scratch.png")), "sweepScratch:false ⇒ 旧 tmp 那份还在原地（scratch 不参与「搬」，也不被迁移清掉）");
	ok(!existsSync(join(roots.tmpRoot, "sessB", "image", "scratch.png")), "旧 tmp 没被复制进新 tmp（把一次性字节搬过去再清一遍是白折腾磁盘）");
	ok(existsSync(join(bundle, "preview", "p.png")), "sweepScratch:false ⇒ 旧 preview 原地留着，由载入清扫去清（迁移不删）");

	/* 撞名：新根已有同名不同字节的东西 ⇒ 跳过并保留旧份，绝不覆盖用户已有的文件。 */
	const bundle2 = mk();
	const dataDir2 = mk();
	const legacyDup = seed(join(bundle2, "sessions", "sessC", "image", "same.png"), Buffer.from("OLD-USER-BYTES"));
	const roots2 = resolveAssetRoots({ dataDir: dataDir2, bundleDir: bundle2 });
	seed(join(roots2.sessionsRoot, "sessC", "image", "same.png"), Buffer.from("NEW-BYTES"));
	const report2 = migrateLegacyAssetRoots(roots2, { sweepScratch: false });
	ok((report2.skipped?.length ?? 0) >= 1, "撞名要记一笔 skipped（不是静默跳过）");
	ok(existsSync(legacyDup), "撞名时旧份留在原处（绝不覆盖、绝不删）");
	eq(readFileSync(join(roots2.sessionsRoot, "sessC", "image", "same.png"), "utf8"), "NEW-BYTES", "撞名时新根那份一字未动");

	/* T20 #4：跨卷退路（rename 撞 EPERM ⇒ copyThenKeepLegacy）的【成功终态】——旧根那份必须还在。
	   本机（Windows）怎么确定性地逼出 EPERM：旧根会话目录里有个文件被【读句柄】拿着不关，
	   renameSync(那个目录) 就 EPERM（本机实测：目录里有打开的文件 ⇒ EPERM；单个打开的文件本身可以改名）。
	   ⇒ 退到复制：新根拿到字节，旧根【整份保留】，报告行点名「旧根那份保留」。
	   这一发是真的走了复制那一格，不是把断言写在期望上。 */
	const bundleH = mk();
	const heldImageDir = join(bundleH, "sessions", "sessH", "image");
	mkdirSync(heldImageDir, { recursive: true });
	const heldFile = join(heldImageDir, "held.png");
	writeFileSync(heldFile, "HELD-BYTES");
	openSync(heldFile, "r"); // 句柄故意不关（进程退出自然回收）：它就是那把逼出 EPERM 的钥匙
	const rootsH = resolveAssetRoots({ dataDir: mk(), bundleDir: bundleH });
	rmSync(rootsH.sessionsRoot, { recursive: true, force: true });
	mkdirSync(rootsH.sessionsRoot, { recursive: true }); // 目标根已存在 ⇒ 走逐条搬，逐条 rename 才会撞 EPERM
	const reportH = migrateLegacyAssetRoots(rootsH, { sweepScratch: false });
	ok((reportH.moved ?? []).some((row) => row.includes("旧根那份保留")), "复制那一格真走到的话，报告行必须点名「旧根那份保留」（不是静默复制完就当搬走了）");
	ok(existsSync(join(rootsH.sessionsRoot, "sessH", "image", "held.png")) === existsSync(heldFile), "复制成功时两处的存在性一致（要么都搬到了、要么都没搬 —— 不许出现【新根有、旧根没了】的半途状态）");
	ok(existsSync(heldFile), "复制退路绝不删源：旧根那份还在（宁可留重复字节，插件也不删用户任何字节 —— 理由见 design §7.1）");
	/* 复制那一格的【不变量】：它手里没有任何删盘调用。
	   （跨卷 EXDEV 真路径本机造不出第二块卷；复制【失败】那一发也没有可复现的代理 ——
	   要让 copyFileSync 读不到源得把源文件变成读不了的东西，Windows 上 chmod 管不着读。
	   所以这里钉两件事：成功终态上面那两枚真断言 + 这一格删不了东西这条源码级不变量。
	   登记与代价写在 docs/1.0.0-longterm-design.md §7.1。）
	   注意别把这条钉成「整个 asset-roots 不删盘」—— 那里删的只有 scratch 根自己的临时字节（sweepScratch），
	   那是 0.9.x 就有的契约，跟用户的原图不是一回事，所以切片只切这一枚函数。 */
	const copyBranch = ASSET_ROOTS_SRC.match(/function copyThenKeepLegacy\([\s\S]*?\n\}/)?.[0] ?? "";
	ok(copyBranch !== "", "负控前提：能切出 copyThenKeepLegacy 本体（切不出来下面那枚就是空跑）");
	ok(!/rmSync\(|unlinkSync\(|rm\(async/.test(copyBranch), "复制退路里没有一把删盘调用 ⇒ 无论它成功还是失败，旧根那份都只会留在原地");
	ok(copyBranch.includes("mkdirSync(") && copyBranch.includes("copyEntry("), "这一格确实是「建目录 + 逐条复制」，不是把 rename 换个名字再试一次");

	/* 标记幂等：跑过一次就不再动盘。 */
	const bundle3 = mk();
	const dataDir3 = mk();
	const legacy3 = seed(join(bundle3, "sessions", "sessD", "image", "d.png"), PNG_1PX);
	const roots3 = resolveAssetRoots({ dataDir: dataDir3, bundleDir: bundle3 });
	rmSync(roots3.sessionsRoot, { recursive: true, force: true });
	const wrote = writeAssetRootsMarker(dataDir3, { targetRoot: roots3.root, durableMoved: 1, durableSkipped: 0, scratchSwept: 0, moved: [], skipped: [], errors: [] });
	ok(wrote === true || wrote?.ok === true, "迁移标记写得进去");
	const marker = readAssetRootsMarker(dataDir3);
	eq(marker?.schema, ASSET_ROOTS_SCHEMA, "标记带格式版本（字段以后再长）");
	has(assetRootsMarkerFile(dataDir3), ASSET_ROOTS_MARKER_FILE, "标记文件名钉死（与 0.9.5 那份 data-migration 独立）");
	const report3 = migrateLegacyAssetRoots(roots3, { markerAlreadyDone: true, sweepScratch: false });
	eq(report3.attempted, false, "标记在 ⇒ 不再迁移（每次载入都 rename 一遍=第二次生命周期，0.9.5 F3 的裁定）");
	ok(existsSync(legacy3), "标记在 ⇒ 旧根一字不动");
	eq(readAssetRootsMarker(join(mk(), "nope")), null, "没标记就是没标记（读不出不抛）");
	ok(migrateLegacyAssetRoots(resolveAssetRoots({ dataDir: mk(), bundleDir: mk() }), {}) !== null, "没有旧根可搬时也不抛（迁移全程只告警）");
}
section("§A2 载入清扫的纪律：scratch 清、持久根不清");
has(INDEX_SRC, "sweepScratchDir(TMP_ROOT)", "载入时清 tmp 根（scratch 契约）");
noHas(INDEX_SRC, "sweepScratchDir(SESSIONS_ROOT)", "载入清扫【不许】扫持久根 —— 收进托盘的原图每次都该还在");
has(INDEX_SRC, "sweepOrphanThumbs(SESSIONS_ROOT)", "持久根上只做孤儿副本回收（只删 thumb，不删资产本体，0.8.0 契约②）");
has(INDEX_SRC, "migrateLegacyAssetRoots(", "载入路径接上了迁移（M1 不是一次性手动脚本）");
has(INDEX_SRC, "readAssetRootsMarker(", "迁移前先读标记（幂等）");
has(INDEX_SRC, "ensureAssetRoots(", "载入时确保三根存在");
has(INDEX_SRC, "assetRoots", "状态出口带资产根（用户与 T15 复审能看见落在哪、是不是包内退路）");

/* ============================ §B 落点形状闸与越界可见性（0.9.7 #8/#9） ============================ */
section("§B 落点形状闸：三段才算插件写过的形状（RESIDUAL-1 收口）");
{
	const r = mk();
	eq(pluginLandingFile(r, join(r, "inpaint", "x.png")), false, "0.9.7 实测过的绕过形状（缺 session 层，两段）必须拦下");
	eq(pluginLandingFile(r, join(r, "sidA", "input", "x.png")), true, "input 也是合法落点段（M3 收下的输入原件按三段形状算账）");
	eq(pluginLandingFile(r, join(r, "sidA", "image", "sub", "x.png")), false, "四段（多套一层）仍拦（0.9.7 原有的判定没放松）");
	eq(pluginLandingFile(r, join(r, "sidA", "media", "x.png")), false, "别人的目录名照旧拦");
	ok(ASSET_LANDING_SUBDIRS.includes("input"), "落点白名单里多了 input（M3 收下的输入原件有家）");
	eq(ASSET_KIND_BY_EXT.get(".png"), "image", ".png 归 image（input 落点写的是原图本体）");
	eq(pluginLandingFile(r, join(r, "sidA", "Input", "x.png")), true, "大小写不敏感的旧口径保持（0.9.7 §1 钉过）");
	/* 负控：把闸门条件放回 0.9.7 那版（两段也过），上面那条绕过断言就必须变红 —— 证明它不是空跑。 */
	const gateMatch = ASSETS_SRC.match(/export function pluginLandingFile[\s\S]*?\n\}/);
	ok(gateMatch !== null, "负控前提：能切出 pluginLandingFile 本体");
	const strictBody = gateMatch?.[0] ?? "";
	ok(strictBody.includes("if (segments.length !== 3) return false;"), "负控前提：闸门那一行就是「恰好三段」");
	const laxBody = strictBody.replace("export function", "function").replace("if (segments.length !== 3) return false;", "if (segments.length < 2) return false;");
	const lax = new Function("relative", "isAbsolute", "ASSET_LANDING_SET", `${laxBody}
		return pluginLandingFile;`)(relative, isAbsolute, new Set(ASSET_LANDING_SUBDIRS));
	eq(lax(r, join(r, "inpaint", "x.png")), true, "负控：闸门放回两段判定时那条绕过又活了（⇒ 上面那条断言真有牙）");
	eq(pluginLandingFile(r, join(r, "sidA", "input", "x.png")), lax(r, join(r, "sidA", "input", "x.png")), "负控配对：三段形状在新旧闸门下结论一致（收紧只砍两段那条捷径）");
}
section("§B2 越界文件的可见性（RESIDUAL-2：只列、只 reveal，不保存不删除不交给模型）");
{
	const r = mk();
	seed(join(r, "sessA", "image", "own.png"), PNG_1PX);
	seed(join(r, "sessA", "image", `own.png${ASSET_META_SIDECAR_SUFFIX}`), Buffer.from("{}"));
	seed(join(r, "foreign", "media", "oopsy.png"), Buffer.from("X"));
	seed(join(r, "loose.png"), Buffer.from("X"));
	seed(join(r, "sessA", "note.txt"), Buffer.from("X"));
	const strays = [...walkStrayAssetFiles(r)].map((p) => relative(r, p).replace(/\\/g, "/")).sort();
	eq(strays, ["foreign/media/oopsy.png", "loose.png"], "越界清单只收「形状不是插件写的、扩展名又认识」的文件：sidecar、.txt、插件自己的产物都不在里面");
	ok(typeof ASSET_STRAYS_MAX === "number" && ASSET_STRAYS_MAX > 0, "越界清单有帽（扫盘不失控）");
	has(ROUTES_SRC, "walkStrayAssetFiles(", "路由吃的是 lib/assets.js 的助手（0.9.7 §4 钉着：路由文件里不许出现裸扫盘）");
	eq(countOf("walkAssetFiles(", ROUTES_SRC), 0, "路由文件里仍然零处裸扫盘");
	eq(countOf("export function* walkStrayAssetFiles(", ASSETS_SRC), 1, "越界扫描本体只有一份");
}

/* ============================ §C 收下的原图与它的身份证（M3 存储模型） ============================ */
section("§C 收下（ingest）的纯函数：字节帽、名字净化、落点、sidecar、按内容找回");
eq(INGEST_MAX_FILE_BYTES, 32 * 1024 * 1024, "单张输入原图的帽是 32 MiB（钉死一个数，套件与文案都引用它）");
eq(INGEST_BODY_BYTES, Math.ceil((32 * 1024 * 1024 * 4) / 3) + 8192, "请求体帽 = 字节帽按 base64 膨胀 4/3 再加余量（否则服务端先撞 body too large，用户看不到「太大」那句）");
section("§C2 名字净化：只留一个路径段，扩展名必须认得且是 image");
{
	eq(sanitizeIngestAssetName("a.png"), { ok: true, name: "a.png", ext: ".png", kind: "image" }, "普通名字原样留");
	eq(sanitizeIngestAssetName("..\\..\\windows\\x.png").name, "x.png", "Windows 分隔符 + 目录穿越：只留最后一段");
	eq(sanitizeIngestAssetName("../../etc/passwd.png").name, "passwd.png", "POSIX 穿越同样只留最后一段");
	eq(sanitizeIngestAssetName('we"ird.png').name.includes('"'), false, "双引号不许留在名字里（它会毁掉宿主提及的 @\"…\" 外壳 ⇒ 那条引用会断）");
	eq(sanitizeIngestAssetName("note.txt").reason, "ext-unknown", "不认识的扩展名拒（落一个 ComfyUI 读不了的文件没意义）");
	eq(sanitizeIngestAssetName("voice.mp3").reason, "kind", "认得但不是 image 的（音频）拒：input 落点只放图片原图");
	eq(sanitizeIngestAssetName("   ").reason, "empty", "空名字不猜");
	eq(sanitizeIngestAssetName(".hidden.png").name, "hidden.png", "开头一堆点被剥（0.9.11 同口径，免得给宿主 grammar 添乱）");
}
section("§C3 落点、撞名、sidecar、按内容身份找回");
{
	const r = mk();
	const first = inputLandingPathFor(r, "sess-1", "x.png", { exists: () => false });
	eq(first.ok, true, "落点给得出来");
	eq(first.path, join(r, "sess-1", "input", "x.png"), "输入原图落在 <sessions 根>/<会话>/input/（持久根，载入清扫不碰它）");
	const second = inputLandingPathFor(r, "sess-1", "x.png", { exists: (p) => p === join(r, "sess-1", "input", "x.png") });
	eq(second.path, join(r, "sess-1", "input", "x-1.png"), "撞名不覆盖：加 -1 后缀");
	ok(second.collided === true, "撞名要点名（collided，回执与界面会带）");
	const meta = assetSidecarPayloadOf(PNG_1PX, { sessionId: "sess-1", sourceName: "Shot.PNG", origin: "tray" });
	eq(meta.v, ASSET_META_VERSION, "sidecar 带版本");
	eq(meta.sha256, shaOf(PNG_1PX), "sidecar 里的 sha256 是【交来的字节】的摘要（身份与原图绑定）");
	eq([meta.width, meta.height], [1, 1], "尺寸从字节读出来（1×1 PNG 实测）");
	eq(meta.frames, null, "帧数不猜（没有帧数探针就留 null，动画 GIF 不在这里假称单帧）");
	eq(meta.bytes, PNG_1PX.length, "字节数记进去");
	has(meta.note ?? "", "原图", "sidecar 自己说清这是什么（用户打开 .json 也读得懂）");
	const sidecar = writeAssetSidecarSafe(first.path, meta);
	ok(sidecar.ok === true, "sidecar 写得进去");
	eq(readAssetMetaSidecar(first.path)?.sha256, meta.sha256, "sidecar 读回来一字不差");
	eq(assetMetaSidecarPathFor(first.path), `${first.path}${ASSET_META_SIDECAR_SUFFIX}`, "sidecar 就是同名 + .meta.json（资产行按扩展名天然不会把它当一张图）");
	eq(findAssetByFingerprint(r, meta.sha256, { sessionId: "sess-1" }), first.path, "按全 sha 找得回（M4 的 asset: 引用形态靠它）");
	eq(findAssetByFingerprint(r, meta.sha256.slice(0, 16), { sessionId: "sess-1" }), first.path, "16 位短指纹也找得回（托盘印的就是这个长度）");
	eq(findAssetByFingerprint(r, meta.sha256.slice(0, 15), { sessionId: "sess-1" }), null, "短到 15 位就不接（少于 16 位太容易撞，宁可不接）");
	eq(findAssetByFingerprint(r, "0".repeat(16), { sessionId: "sess-1" }), null, "没有这份内容时返回 null（不猜一个相近的）");
	eq(sniffImageExt(PNG_1PX), ".png", "字节能认出 PNG");
	eq(sniffImageExt(Buffer.from("just some text")), null, "认不出格式就 null（服务端据此拒收）");
	eq(assetFingerprint(PNG_1PX), shaOf(PNG_1PX), "指纹函数就是 sha256（与 sidecar 同一个算法，两处不许漂）");
}
function writeAssetSidecarSafe(abs, meta) {
	mkdirSync(resolve(abs, ".."), { recursive: true });
	writeFileSync(abs, PNG_1PX);
	return writeAssetMetaSidecar(abs, meta);
}

/* ============================ §D 三条新路由 e2e ============================ */
section("§D ingest / resolve / strays 三条路由（桩根，不碰真实根）");
{
	const tmpRoot = mk();
	const sessionsRoot = mk();
	const routes = assetRoutes({ tmpRoot, sessionsRoot });
	const SID = "session-2026-12-25-ingest";
	const keyOf = (path) => [...routes.keys()].find((k) => k.endsWith(path));
	ok(keyOf(ASSET_INGEST_ROUTE_PATH) !== undefined, "ingest 注册在插件路由前缀下（注册 kind 是 exact，方法在处理器里判）");
	ok(keyOf(ASSET_RESOLVE_ROUTE_PATH) !== undefined, "resolve 注册在插件路由前缀下");
	ok(keyOf(ASSET_STRAYS_ROUTE_PATH) !== undefined, "strays 注册在插件路由前缀下");
	has(ASSET_INGEST_ROUTE_PATH, `${ROUTE_BASE}/assets/ingest`, "ingest 路径就是 /comfyui/assets/ingest");
	has(ROUTES_SRC, 'if (req.method !== "POST")', "ingest 只接 POST（方法不对在处理器里 405，不静默）");
	has(ROUTES_SRC, 'if (req.method !== "GET")', "resolve/strays 只接 GET");
	const postIngest = async (body) => hit(routes, keyOf(ASSET_INGEST_ROUTE_PATH), postReq(body, ASSET_INGEST_ROUTE_PATH));

	const res1 = await postIngest({ sessionId: SID, name: "原图.png", data: PNG_1PX.toString("base64"), origin: "tray" });
	eq(res1.statusCode, 200, "收下第一张：200");
	eq(res1.json?.ok, true, "ok:true");
	eq(res1.json?.deduped, false, "第一次不是去重命中");
	const landed = res1.json?.path ?? "";
	ok(landed.startsWith(join(sessionsRoot, SID, "input")), "落点在 <sessions>/<会话>/input/ 下");
	ok(existsSync(landed), "文件真的在盘上");
	eq(readFileSync(landed).equals(PNG_1PX), true, "字节守恒：落盘的与交来的一字不差（长期目标的本体就是原件别再被重编码）");
	eq(res1.json?.sha256, shaOf(PNG_1PX), "回执里的 sha 等于字节摘要");
	eq([res1.json?.width, res1.json?.height], [1, 1], "回执带尺寸（托盘与模型都能用）");
	ok(existsSync(`${landed}${ASSET_META_SIDECAR_SUFFIX}`), "sidecar 同步写出来了（去重与身份全靠它）");

	const res2 = await postIngest({ sessionId: SID, name: "原图.png", data: PNG_1PX.toString("base64") });
	eq(res2.json?.deduped, true, "同一张图第二次是去重命中（不重复落盘）");
	eq(res2.json?.path, landed, "去重命中交回的是已有那一份");
	eq(readdirSync(join(sessionsRoot, SID, "input")).filter((n) => n.endsWith(".png")).length, 1, "盘上只有一份 .png（去重不是「再写一份再说」）");

	const res3 = await postIngest({ sessionId: SID, name: "shot.jpg", data: PNG_1PX.toString("base64") });
	eq(res3.json?.extAdjusted, true, "名字与字节不符时按【字节】改扩展名并点名（截图工具把 PNG 存成 .jpg 是家常便饭）");
	ok(res3.json?.path.endsWith(".png") === true, "改的是外壳，落的是 .png");
	eq(readFileSync(res3.json.path).equals(PNG_1PX), true, "改扩展名不动像素一个字节");

	const badFmt = await postIngest({ sessionId: SID, name: "note.png", data: Buffer.from("I am not an image").toString("base64") });
	eq(badFmt.statusCode, 400, "认不出格式的字节拒收（400）");
	has(badFmt.json?.error ?? "", "PNG/JPEG/WEBP/GIF/BMP", "拒收那句要点名认得哪些格式");
	const badSession = await postIngest({ sessionId: "../evil", name: "x.png", data: PNG_1PX.toString("base64") });
	eq(badSession.statusCode, 400, "会话 id 不合法就拒（不许借 ingest 往别的目录写）");
	const emptyData = await postIngest({ sessionId: SID, name: "x.png", data: "" });
	eq(emptyData.statusCode, 400, "空字节拒收");
	const wrongMethod = await hit(routes, keyOf(ASSET_INGEST_ROUTE_PATH), getReq(ASSET_INGEST_ROUTE_PATH));
	eq(wrongMethod.statusCode, 405, "ingest 只接 POST（方法不对就 405，不静默）");

	/* T20 #5：字节帽做成可注入的接缝（register 的 deps.ingestMaxBytes，默认取常量），
	   于是 413 这一格既能钉【精确边界】（注入小帽，便宜）、也钉【默认帽下的真发法】（真字节，不便宜但真实）。
	   两发都要：只钉注入值会漏掉「默认帽与常量脱钩」这一类回归，只钉默认值就没法便宜地验证边界文案。 */
	{
		const smallRoutes = assetRoutes({ tmpRoot: mk(), sessionsRoot: mk(), ingestMaxBytes: 4096 });
		const smallKey = [...smallRoutes.keys()].find((k) => k.endsWith(ASSET_INGEST_ROUTE_PATH));
		const smallSid = "session-cap-inject";
		const over = await hit(smallRoutes, smallKey, postReq({ sessionId: smallSid, name: "big.png", data: Buffer.alloc(6000, 7).toString("base64") }, ASSET_INGEST_ROUTE_PATH));
		eq(over.statusCode, 413, "注入小帽 ⇒ 超限这一发在【路由级】就 413（不是只靠客户端预告）");
		eq(over.json?.maxBytes, 4096, "413 报的是【生效的】帽（注入值），不是那个常量");
		eq(over.json?.capSource, "injected", "413 点名这一发的帽来自注入接缝（真机上这一格是 default，看见就知道不是测试自己抬的帽）");
		has(over.json?.error ?? "", "6000", "413 那句报的是【实际】字节数，不是帽");
		const under = await hit(smallRoutes, smallKey, postReq({ sessionId: smallSid, name: "ok.png", data: PNG_1PX.toString("base64") }, ASSET_INGEST_ROUTE_PATH));
		eq(under.statusCode, 200, "同一把注入小帽下，没超的照旧收得下（帽不是把路由关死）");
		const bodyCapSrc = ROUTES_SRC.match(/const ingestBodyBytes = [^\n]+/)?.[0] ?? "";
		ok(bodyCapSrc.includes("ingestMaxBytes"), "负控前提：请求体帽是从【生效的文件帽】换算出来的（写死常量的话，注入帽下请求体会先撞 400，413 就永远测不到）");
		eq(Math.ceil(INGEST_MAX_FILE_BYTES * (4 / 3)) + 8192, INGEST_BODY_BYTES, "默认那一档：文件帽换算出来的请求体帽等于导出的常量（两处各自硬编码必漂）");
	}
	{
		/* 默认帽这一发用【真字节】打：比 33,554,432 多几百字节（再大就会撞请求体帽，那是对的但另一格判定）。
		   刻意不用 Math.ceil 的预期值糊弄 —— 这一发真的走过 readJsonBody、解码、再撞文件帽。 */
		const bigRaw = Buffer.alloc(33_555_000, 7);
		const bigRes = await postIngest({ sessionId: SID, name: "huge.png", data: bigRaw.toString("base64") });
		eq(bigRes.statusCode, 413, "超过默认帽（33,554,432 字节）⇒ 413（真字节，不是算出来的期望值）");
		eq(bigRes.json?.maxBytes, INGEST_MAX_FILE_BYTES, "默认那一发的帽就是那个常量");
		eq(bigRes.json?.capSource, "default", "默认那一发点名帽来自常量（不是注入）");
		has(bigRes.json?.error ?? "", "33555000", "413 那句报的是这一发实际的字节数（用户能对上号）");
		has(bigRes.json?.error ?? "", "33554432", "也把帽本身端出来（差多少自己算）");
		eq(readdirSync(join(sessionsRoot, SID, "input")).some((n) => n.startsWith("huge")), false, "超限的那一发没在盘上留半个文件（先判帽再落盘，不是写一半再删）");
	}

	/* resolve：只答插件自己根内的路径；存在与否是【数据】不是 404。 */
	const resolveKey = keyOf(ASSET_RESOLVE_ROUTE_PATH);
	const rInside = await hit(routes, resolveKey, getReq(`${ASSET_RESOLVE_ROUTE_PATH}?path=${encodeURIComponent(landed)}`));
	eq(rInside.statusCode, 200, "根内已有文件：200");
	eq(rInside.json?.exists, true, "exists:true");
	eq(rInside.json?.managed, true, "managed:true");
	eq(rInside.json?.inputLanding, true, "认得出这是 M3 收下的输入原件（input 落点）");
	eq(rInside.json?.sha256, shaOf(PNG_1PX), "resolve 把 sidecar 的 sha 也端出来（托盘显示「原图还在」靠它）");
	const rGone = await hit(routes, resolveKey, getReq(`${ASSET_RESOLVE_ROUTE_PATH}?path=${encodeURIComponent(join(sessionsRoot, SID, "input", "没这张.png"))}`));
	eq(rGone.statusCode, 200, "根内但没有：仍是 200（失效引用是【数据】，客户端要能把它显示成一行失效标记）");
	eq(rGone.json?.exists, false, "exists:false 把失效说清楚");
	const rOutsider = await hit(routes, resolveKey, getReq(`${ASSET_RESOLVE_ROUTE_PATH}?path=${encodeURIComponent(join(tmpdir(), "别家的图.png"))}`));
	eq(rOutsider.statusCode, 403, "根外路径 403（这条路由不是通用文件探针）");
	const rNoPath = await hit(routes, resolveKey, getReq(ASSET_RESOLVE_ROUTE_PATH));
	eq(rNoPath.statusCode, 400, "不给 path 就 400");

	/* strays：把 0.9.7 之后「彻底看不见」的那部分重新照亮，但不给处置权。 */
	seed(join(tmpRoot, "feedback-2026-12-18", "media", "someone-elses.png"), Buffer.from("FOREIGN"));
	const straysRes = await hit(routes, keyOf(ASSET_STRAYS_ROUTE_PATH), getReq(ASSET_STRAYS_ROUTE_PATH));
	eq(straysRes.statusCode, 200, "strays 200");
	const strayPaths = (straysRes.json?.strays ?? []).map((row) => row.path);
	ok(strayPaths.some((p) => p.endsWith("someone-elses.png")), "外来的文件在清单里（0.9.7 F1 之后它既进不了列表也删不掉，这条把可见性还回来）");
	ok(!strayPaths.some((p) => p === landed), "插件自己写出的资产不在越界清单里（两条判定互斥）");
	has(straysRes.json?.handling ?? "", "不保存、不删除", "回执自己说清处置边界：只给定位，不保存不删除，也不交给模型");
	ok(straysRes.json?.handling?.includes("模型") === true, "那句里点名「不会把它们交给模型」");

	/* LIST（scope=session）必须看得见刚收下的那张：钉住 §B 那条「扫哪儿/按哪儿判形状」的修法
	   （会话作用域把遍历起点下移到 <根>/<会话>，判形状仍按根，否则三段闸会把整条会话列表清空）。 */
	const listRes = await hit(routes, `exact ${ROUTE_BASE}/assets`, getReq(`${ROUTE_BASE}/assets?scope=session&sessionId=${SID}`));
	const rowList = Array.isArray(listRes.json?.items) ? listRes.json.items : [];
	ok(rowList.length > 0, `LIST(scope=session) 有行（服务端字段名是 items；实得 ${JSON.stringify(listRes.json)?.slice(0, 160)}）`);
	ok(rowList.some((row) => String(row.path ?? "").endsWith("原图.png")), "LIST(scope=session) 里能看到收下的输入原图（会话作用域的扫描按根判形状，没被三段闸误杀）");
	ok(rowList.every((row) => typeof row.path === "string" && row.path !== ""), "每一行都带绝对路径（引用要能直接抄走）");
}

/* ============================ §E 引用换算（M4：引用 → 本机绝对路径） ============================ */
section("§E image/image2…image8 的引用换算（never-guess 口径）");
eq([...IMAGE_REFERENCE_PARAM_KEYS], ["image_path", "image2", "image3", "image4", "image5", "image6", "image7", "image8"], "换算只管这八个参数（一个正的 + 七个多图槽，与 upload-image-slots 的 2..8 同族）");
eq(IMAGE_REFERENCE_PARAM_KEYS.frozen ?? Object.isFrozen(IMAGE_REFERENCE_PARAM_KEYS), true, "参数表是冻结的（运行时改不坏）");
{
	eq(stripImageReferenceSyntax('@"C:\\a b\\c.png"'), { text: "C:\\a b\\c.png", marker: true, assetSha: null }, "宿主提及形态 @\"…\" 剥干净（带空格的路径是常态）");
	eq(stripImageReferenceSyntax("@/srv/x.png"), { text: "/srv/x.png", marker: true, assetSha: null }, "@ 不带引号也认（宿主 grammar 的 @path 形态）");
	eq(stripImageReferenceSyntax('@"/srv/dir/').assetSha, null, "宿主目录提及那种半截引号不炸（dsh-file-reference/src/grammar.ts:35-44 的 @\"path/ 形状）");
	eq(stripImageReferenceSyntax("C:\\plain\\x.png").marker, false, "不带外壳的绝对路径【不是】引用（口径③：既有错误面不能被这一步改写）");
	const assetForm = stripImageReferenceSyntax(`asset:${"ab".repeat(32)}`);
	eq(assetForm.assetSha, "ab".repeat(32), "asset:<sha> 认出内容身份");
	eq(assetForm.text.startsWith(IMAGE_REFERENCE_ASSET_PREFIX), true, "asset: 形态的 text 仍带前缀（错误文案里能原样端出来）");
	eq(stripImageReferenceSyntax(null).marker, false, "非字符串不炸（参数可能是别的类型）");
}
{
	const roots = { tmpRoot: "R:\\newtmp", sessionsRoot: "R:\\newsess", legacy: { tmpRoot: "R:\\oldtmp", sessionsRoot: "R:\\oldsess" } };
	eq(imageReferenceRoots(roots), ["R:\\newsess", "R:\\newtmp", "R:\\oldsess", "R:\\oldtmp"], "候选根含旧根（升级前收下/保存的原图还在包内，搬根不该让引用死掉）");
	const hitPaths = new Set(["R:\\newsess\\sess-1\\input\\a.png", "C:\\cwd\\b.png", "C:\\abs\\there.png"]);
	const exists = (p) => hitPaths.has(p);
	const opts = { sessionCwd: "C:\\cwd", sessionId: "sess-1", roots, exists, listDir: () => [], findByFingerprint: () => null };
	eq(resolveImageReferenceValue('@"C:\\abs\\there.png"', opts), { ok: true, value: "C:\\abs\\there.png", via: "explicit-reference" }, "显式引用 + 绝对路径 + 存在 ⇒ 落成绝对路径（size-defaults 与 upload-image-path 都要能读它）");
	eq(resolveImageReferenceValue('@"C:\\abs\\gone.png"', opts).ok, false, "显式引用指向不存在的文件 ⇒ 失败（不是让它去撞 ComfyUI 的上传错误）");
	eq(resolveImageReferenceValue('@"C:\\abs\\gone.png"', opts).reason, "missing", "失败原因说清是「在本机不存在」");
	eq(resolveImageReferenceValue("C:\\abs\\gone.png", opts), { ok: true, value: "C:\\abs\\gone.png", via: "untouched-absolute" }, "负控配对：不带外壳的绝对路径【不判存在】—— 0.9.x 拿假路径测后面失败的既有错误面一字不改");
	eq(resolveImageReferenceValue("b.png", opts), { ok: true, value: "C:\\cwd\\b.png", via: "cwd" }, "裸相对路径先按 sessionCwd 解（0.9.x 的现势，次序反过来会偷换输入源）");
	/* T20 #1（T12 的 medium finding）：插件根兜底【只认显式引用】。
	   裸文件名一律不顶替 —— 0.9.6 起「裸名先当已上传的 image_name 交上去」是公开语义，
	   而「跟插件根里的同名文件撞车时插件根赢」从来没写进任何模型侧文案。 */
	eq(resolveImageReferenceValue("sub/a.png", opts), { ok: true, value: "sub/a.png", via: "untouched" }, "裸相对路径在 cwd 里没有 ⇒ 原样交下去（不换成插件根里的同名文件）");
	eq(resolveImageReferenceValue("已上传的原图.png", opts), { ok: true, value: "已上传的原图.png", via: "untouched" }, "两边都没有的裸文件名【不判死】：它可能是 ComfyUI 里已上传的 image_name（verify-0.9.6-inpaint-upload.mjs:587 那种流程）");
	{
		const clash = { ...opts, exists: (p) => hitPaths.has(p) || p === "R:\\newsess\\sess-1\\input\\已上传的原图.png" };
		eq(resolveImageReferenceValue("已上传的原图.png", clash), { ok: true, value: "已上传的原图.png", via: "untouched" }, "冲突钉（T20 #1）：插件根里【确有】同名 input/已上传的原图.png，裸名仍按 0.9.6 语义原样交给上传流程，不顶替");
		eq(resolveImageReferenceValue("@已上传的原图.png", clash), { ok: true, value: "R:\\newsess\\sess-1\\input\\已上传的原图.png", via: "plugin-root" }, "同一张图：写成显式引用才走插件根兜底（便利没丢，歧义没留）");
	}
	eq(resolveImageReferenceValue("@sub/没有.png", opts).ok, false, "显式引用的相对路径哪儿都没有 ⇒ 失败（不猜）");
	eq(resolveImageReferenceValue("@sub/a.png", opts).reason, "missing", "带路径分隔符的显式引用不做 basename 兜底（旧写法会把 sub/a.png 折成 a.png，那是猜）");
	eq(resolveImageReferenceValue("@", opts).ok, false, "只有一个 @ ⇒ 失败（不是空路径）");
	eq(resolveImageReferenceValue("", opts), { ok: true, value: "", via: "untouched" }, "空串原样交下去（既有参数校验会说它空，这一步不越权）");
	eq(resolveImageReferenceValue(`asset:${"cd".repeat(32)}`, opts).reason, "asset", "asset: 认不出内容身份 ⇒ 明确失败，不 fallback 到名字匹配");
	const found = { ...opts, findByFingerprint: () => "R:\\newsess\\sess-1\\input\\bysha.png" };
	eq(resolveImageReferenceValue(`asset:${"cd".repeat(32)}`, found), { ok: true, value: "R:\\newsess\\sess-1\\input\\bysha.png", via: "asset-sha" }, "asset: 找得回就落成绝对路径（改名、搬目录都不影响这条引用）");
	const miss = imageReferenceMissMessage('@"C:\\gone.png"', "missing", "sess-1");
	has(miss, "C:\\gone.png", "失败文案点名用户交来的原文（用户能对上号）");
	has(miss, "不会替你猜", "失败文案明说不会替它猜路径（0.9.11 的 never-guess 口径）");
	has(miss, "显示副本", "失败文案明说不会拿聊天里的显示副本顶替原图（宿主归一化副本不是原件）");
	has(miss, "assets/v1/sessions/sess-1/input/", "失败文案给出本会话输入原图的落点（失败必须可执行）");
	has(miss, "asset:", "失败文案把另一种可用形态也端出来");
	/* findImageReferenceByName：按 <root>/<sid>/<kind>/<name> 找，旧根也扫（roots.legacy 有名字才扫得到）。 */
	const byNameRoots = { sessionsRoot: "R:\\newsess", tmpRoot: "R:\\newtmp", legacy: { sessionsRoot: "R:\\oldsess", tmpRoot: "R:\\oldtmp" } };
	const foundByName = findImageReferenceByName("k.png", { sessionId: "sess-9", roots: byNameRoots, exists: (p) => p === join("R:\\oldsess", "sess-9", "image", "k.png") });
	eq(foundByName?.path, join("R:\\oldsess", "sess-9", "image", "k.png"), "旧 sessions 根里同名也认（升级前收下的图引用不死）");
	eq(findImageReferenceByName("k.png", { sessionId: "sess-9", roots: { sessionsRoot: "R:\\newsess", tmpRoot: "R:\\newtmp" }, exists: (p) => p === join("R:\\oldsess", "sess-9", "image", "k.png") }), null, "负控：roots 里没写 legacy 就扫不到旧根（roots 表是唯一来源，不自己猜包目录）");
	ok(findImageReferenceByName("没有.png", { sessionId: "sess-9", roots: byNameRoots, exists: () => false }) === null, "找不到就 null（不编一个相近的）");
	/* T20 #1 的收窄：不认带分隔符的名字、不认不确定的会话，也绝不跨会话枚举别人的会话目录。 */
	eq(findImageReferenceByName("a/b.png", { sessionId: "sess-9", roots: byNameRoots, exists: () => true }), null, "带路径分隔符的名字 ⇒ 不查（旧写法取 basename，等于把用户的子路径悄悄折掉）");
	eq(findImageReferenceByName("a\\b.png", { sessionId: "sess-9", roots: byNameRoots, exists: () => true }), null, "反斜杠同理（Windows 下才是分隔符，别只判一半）");
	for (const badSid of [null, undefined, "", "unknown"]) {
		eq(findImageReferenceByName("k.png", { sessionId: badSid, roots: byNameRoots, exists: () => true }), null, `会话不确定（${String(badSid)}）⇒ 不查、也不去枚举别人的会话目录`);
	}
	eq(findImageReferenceByName(".", { sessionId: "sess-9", roots: byNameRoots, exists: () => true }), null, "「.」不算名字（旧写法能拼出 <root>/<sid>/image/. 这种目录路径）");
	eq(findImageReferenceByName("", { sessionId: "sess-9", roots: byNameRoots, exists: () => true }), null, "空串不算名字");
}
section("§E2 这一步在流水线的哪一站（必须在读尺寸与上传之前）");
{
	const ids = RUN_PREPARE_STEPS.map((s) => s.id);
	const mine = ids.indexOf("resolve-image-references");
	ok(mine >= 0, "新步在 RUN_PREPARE_STEPS 里（不是挂在别处的补丁）");
	/* 站次：第二站，紧跟改写落盘路径那一格。为什么不抢第一格——那一格改的是【图的出口】(sink/prefix)，
	   这一格改的是【入参图片】，两者互不依赖；而 tests/verify-temp-sink-rewrite.mjs:240 钉着
	   「rewrite-save-paths 是第一步」（它守的是 temp 交付链的起点），1.0.0 没必要为挪一步去拆那把钉。 */
	eq(mine, 1, "它排在第二站（引用先落成路径，后面读尺寸与上传那几步才读得到）");
	eq(ids[0], "rewrite-save-paths", "第一格仍是改写落盘路径那一步（verify-temp-sink-rewrite:240 的钉不挪）");
	for (const later of ["size-defaults", "upload-image-path", "upload-image-slots"]) {
		ok(ids.indexOf(later) > mine, `${later} 排在这步之后（那几步都吃能读的绝对路径）`);
	}
	const step = RUN_PREPARE_STEPS[mine];
	eq(step.applies({ params: { prompt: "x" } }), false, "没有 image 类参数 ⇒ 这一步不参与（不给别的流程添动作）");
	eq(step.applies({ params: { image_path: "" } }), false, "空串不算（既有校验会管它）");
	eq(step.applies({ params: { image2: '@"C:\\x.png"' } }), true, "image2…8 这些多图槽也算（不只是 image_path）");
	/* 真跑一次：用一个盘上真存在的临时绝对路径（这一步的绝对路径判定走真 fs，不注入根 ⇒ 夹具用真文件）。 */
	const d = mk();
	const real = seed(join(d, "托盘中转.png"), PNG_1PX);
	const state = { params: { image_path: `@"${real}"`, image2: "已上传的原图.png" }, sessionCwd: d, exec: {} };
	await step.run(state);
	eq(state.params.image_path, real, "真跑一次：参数被换成绝对路径（带 @ 的字符串绝不能送去 open）");
	eq(state.params.image2, "已上传的原图.png", "同一次里裸名字一字不改（0.9.6 上传名流程不回归）");
	eq(state.imageRefResolved.map((r) => [r.key, r.via]), [["image_path", "explicit-reference"]], "换算记录只记真换掉的那条（回执要能点名来源）");
	const gone = seed(join(d, "存在的.png"), PNG_1PX);
	rmSync(gone);
	let threw = "";
	try {
		await step.run({ params: { image_path: `@"${gone}"` }, sessionCwd: d, exec: {} });
	} catch (error) {
		threw = error instanceof Error ? error.message : String(error);
	}
	has(threw, "不会替你猜", "显式引用失效时这一步抛错并给出路（不是把 @ 串交给上传去炸）");
	/* T20 #8：这一行原来把【条件表达式】喂给 has —— 条件为假时 needle 会变成空串，于是永远绿。
	   改成固定 needle：抛错那句必须原样带着用户交来的文件名，用户才知道改哪一格。 */
	has(threw, "存在的.png", "抛错那句里带着用户交来的原文（固定 needle，对上号才知道改哪）");
	has(threw, "asset:", "抛错那句也把另一种可用形态端出来（内容身份那条路，改名搬根都不死）");
	/* T20 #6：给「失效引用」这一格补一发变异对照（落点闸那发在 §B）。
	   做法照 §B 的先例：从真身切出 resolveImageReferenceValue，把两处「认不出就失败」的守卫抹掉，
	   再喂同一条失效引用 —— 放宽版必须【不再失败】，才证明上面那两条断言真有牙、不是空跑。 */
	const resolverBody = RUNTIME_SRC.match(/export function resolveImageReferenceValue\([\s\S]*?\n\}/)?.[0] ?? "";
	ok(resolverBody !== "", "变异对照前提：能切出 resolveImageReferenceValue 本体");
	ok(resolverBody.includes('if (stripped.marker && !exists(stripped.text)) return { ok: false, reason: "missing" };'), "变异对照前提：绝对路径那一格有「带外壳且不存在的 ⇒ 失败」这条守卫");
	/* 这一格自带一份替身选项（§E 那份 opts 在别的块作用域里，跨块看不见）。 */
	const deadOpts = { sessionCwd: "C:\\cwd", sessionId: "sess-1", roots: { tmpRoot: "R:\\newtmp", sessionsRoot: "R:\\newsess" }, exists: () => false, findByFingerprint: () => null };
	const laxResolverBody = resolverBody
		.replace("export function", "function")
		.replace('if (stripped.marker && !exists(stripped.text)) return { ok: false, reason: "missing" };', "")
		.replace('if (stripped.marker) return { ok: false, reason: "missing" };', "");
	const laxResolver = new Function("stripImageReferenceSyntax", "existsSync", "assetRoots", "findAssetByFingerprint", "imageReferenceRoots", "findImageReferenceByName", "isAbsolute", "resolve", `${laxResolverBody}
		return resolveImageReferenceValue;`)(stripImageReferenceSyntax, existsSync, assetRoots, findAssetByFingerprint, imageReferenceRoots, findImageReferenceByName, isAbsolute, resolve);
	eq(laxResolver('@"C:\\abs\\gone.png"', deadOpts).ok, true, "变异对照：抹掉那两条守卫 ⇒ 失效的显式引用又变成「原样交下去」（⇒ §E 上面那两条失败断言真有牙）");
	eq(resolveImageReferenceValue('@"C:\\abs\\gone.png"', deadOpts).ok, false, "变异对照配对：真身同一发仍然失败");
	eq(laxResolver("@sub/没有.png", deadOpts).ok, true, "变异对照：相对路径那一格的守卫同样有牙（抹掉后也变松）");
	eq(resolveImageReferenceValue("@sub/没有.png", deadOpts).ok, false, "变异对照配对：真身仍然失败（不猜）");
	has(RUNTIME_SRC, "params.image_path", "上传步仍读 params.image_path（这步是改它的值，不是改它的口径）");
}

/* ============================ §F 客户端纯函数（M2 桥接 / 插入 / 收下） ============================ */
section("§F 客户端那格：桥接、程序化插入、降级、收下（切真身求值，不 mock 判定）");
const clientSpan = slice(CLIENT_SRC, "/* ---- 1.0.0 t8 输入托盘引用注入（M2/M3）", "/* ---- /1.0.0 t8 输入托盘引用注入 ---- */", "1.0.0 客户端纯函数段");
if (clientSpan === "") {
	ok(false, "客户端 1.0.0 段切不出来 ⇒ §F 整段没法跑（M2/M3 的判定无处可钉）");
} else {
	const api = new Function("console", "btoa", "fetch", "FileReader", `${clientSpan}
		return { ASSET_INSERT_TRAILING, assetInsertTextOf, comfyInputBridgeBox, comfyInputBridgeSetOf, comfyInputBridgeGetOf, comfyInputBridgeDropOf,
			ASSET_INSERT_NOTE_OK, ASSET_INSERT_NOTE_NO_CHANNEL, ASSET_INSERT_NOTE_REJECTED, assetPathRefInsertOf,
			ASSET_INGEST_MAX_HINT_BYTES, assetIngestBase64Of, assetIngestBodyOf, assetIngestVerdictOf, assetInsertOrCopyOf,
			assetInsertPublishOf,
			assetIngestDropWantsOf, assetIngestFilesOf, ASSET_INGEST_ACCEPT, assetIngestNoticeTextOf };`)(
		console, globalThis.btoa, undefined, undefined);
	/* 宿主门面的手写替身：照 input/facade.ts:183-197 的语义（captureInsertion 给带 draftRev 的 span，
	   insertText 比 rev，不符就 false）。不用 jsdom（本仓零 jsdom，套件一律切真身 + 手写替身）。 */
	const makeActions = ({ rev = 7, accept = true, throwOn = "" } = {}) => {
		const calls = [];
		let current = rev;
		return {
			calls,
			bump: () => { current += 1; },
			captureInsertion: () => {
				if (throwOn === "capture") throw new Error("门面 captureInsertion 抛了");
				return { start: 0, end: 0, draftRev: current };
			},
			insertText: (text, span) => {
				if (throwOn === "insert") throw new Error("门面 insertText 抛了");
				calls.push({ text, span });
				return accept === true && span?.draftRev === current;
			},
		};
	};
	eq(api.ASSET_INSERT_TRAILING, " ", "插入时补一个尾随空格（少了它用户接着打字会把下一个词并进引用）");
	eq(api.assetInsertTextOf('@"C:\\a.png"'), '"C:\\a.png"'.replace(/^/, "@") + " ", "插入文本 = 引用 + 空格");
	eq(api.assetInsertTextOf("   "), "", "空引用不插");
	{
		const box = api.comfyInputBridgeBox;
		eq(api.comfyInputBridgeSetOf(box, "", makeActions()), false, "没有 sessionId ⇒ 不存（桥接不猜会话）");
		eq(api.comfyInputBridgeSetOf(box, "sess-1", {}), false, "门面不够格（没有 captureInsertion/insertText）⇒ 不存（绝不拿半个对象当通道）");
		ok(api.comfyInputBridgeSetOf(box, "sess-1", makeActions()) === true, "合格的 actions 存进去");
		eq(api.comfyInputBridgeGetOf(box, "sess-1") !== null, true, "按 sessionId 取回来（托盘与 composer 不在同一棵组件树，靠这个盒子递）");
		eq(api.comfyInputBridgeGetOf(box, "sess-2"), null, "别的会话没桥接就是 null");
		ok(api.comfyInputBridgeDropOf(box, "sess-1") === true, "卸载时清掉（会话解绑后不能留着旧门面）");
		eq(api.comfyInputBridgeGetOf(box, "sess-1"), null, "清掉之后取不到（旧门面会被写进去，那是假成功）");
	}
	{
		const actions = makeActions();
		const one = api.assetPathRefInsertOf('@"C:\\图.png"', actions);
		eq([one.ok, one.reason], [true, ""], "有通道 ⇒ 插进去");
		eq(actions.calls.length, 1, "一次点击只插一次（不重试、不双写）");
		eq(actions.calls[0].text, '@"C:\\图.png" ', "交出去的是引用 + 尾随空格");
		eq(typeof actions.calls[0].span?.draftRev, "number", "captureInsertion 的 span 原样交给 insertText（rev 判定在宿主门面里，我们不自己比）");
		eq(api.assetPathRefInsertOf('@"x"', undefined).reason, "no-channel", "没有 actions ⇒ no-channel（界面据此退回剪贴板）");
		eq(api.assetPathRefInsertOf('@"x"', makeActions({ accept: false })).reason, "rejected", "门面拒了 ⇒ rejected（相位冻结/rev 过期），不重试第二次");
		eq(api.assetPathRefInsertOf('@"x"', makeActions({ throwOn: "capture" })).reason, "threw", "门面抛了 ⇒ threw 且带 error（不吞异常）");
		eq(api.assetPathRefInsertOf("   ", makeActions()).reason, "empty", "空引用不插");
		has(api.ASSET_INSERT_NOTE_OK, "写进输入框", "成功那句说清「写进输入框」而不是「已发送」");
		has(api.ASSET_INSERT_NOTE_NO_CHANNEL, "剪贴板", "没通道那句给出退路（Ctrl+V）");
		has(api.ASSET_INSERT_NOTE_REJECTED, "Ctrl+V", "被拒那句也给出退路，不谎报已插入");
	}
	{
		/* 一次点击只做一件事：插进去就绝不再写剪贴板（两条都走 = 输入框里出现两份引用）。 */
		const actions = makeActions();
		const viaInsert = await api.assetInsertOrCopyOf('@"C:\\a.png"', actions, async () => { throw new Error("不该被调用"); });
		eq(viaInsert.via, "insert", "有通道时走插入");
		eq(actions.calls.length, 1, "插入那条只调一次");
		let copyCalls = 0;
		const viaCopy = await api.assetInsertOrCopyOf('@"C:\\a.png"', null, async () => { copyCalls += 1; return { ok: true }; });
		eq([viaCopy.via, copyCalls], ["clipboard", 1], "没通道时才写剪贴板，且只写一次");
		eq(viaCopy.copyOk, true, "复制成功要如实记下来（界面那句说「已复制」）");
		const copyFail = await api.assetInsertOrCopyOf("bad\"ref", null, async () => ({ ok: false, reason: "empty" }));
		eq(copyFail.copyOk, false, "复制失败如实记下（绝不显示「已复制」）");
		/* T20 #3（T12 的 medium）：publish 那一格必须按【真结果】分三档。
		   旧写法在 onClick 里读 async 函数返回的 Promise 上的 .via ⇒ 永远 undefined ⇒
		   连「两条出口都失败」也报成「已复制」——那是把失败藏起来，用户以为引用已经躺好了。 */
		const pubInsert = api.assetInsertPublishOf(viaInsert, { ref: '@"C:\\a.png"', path: "C:\\a.png", stamp: 111, failedNote: "FAILED-NOTE" });
		eq([pubInsert.kind, pubInsert.note, pubInsert.stamp], ["inserted", api.ASSET_INSERT_NOTE_OK, 111], "插进去就说「写进输入框」（并带上点击时刻，同键重渲染不吞回执）");
		const pubCopy = api.assetInsertPublishOf(viaCopy, { ref: "@x", path: "x", stamp: 222, failedNote: "FAILED-NOTE" });
		eq(pubCopy.kind, "copied", "只有剪贴板【真写进】了才叫「已复制」");
		const pubFail = api.assetInsertPublishOf(copyFail, { ref: "bad\"ref", path: "", stamp: 333, failedNote: "FAILED-NOTE" });
		eq(pubFail.kind, "failed", "acceptance #3 那一枚：插入没走通（no-channel 类）且剪贴板返回 false ⇒ 行必须落「复制失败」而不是「已复制」");
		has(pubFail.note, "FAILED-NOTE", "失败那档用的是调用点递进来的失败文案（客户端里就是 ASSET_PATH_REF_NOTE_FAILED）");
		has(pubFail.note, "empty", "失败文案点名【剪贴板】为什么没写进去（copyReason 原样端出来）");
		has(pubFail.note, "插入", "失败文案也点名【插入】那一发为什么没走（两条出口各自的原因都要看得见）");
		eq(pubFail.via, "clipboard", "记录里留着这一发最终走的哪条出口");
		eq(api.assetInsertPublishOf({ via: "insert", ok: false, reason: "rejected" }, { ref: "r", failedNote: "F" }).kind, "failed", "负控：门面拒了（rejected）不算 inserted");
		eq(api.assetInsertPublishOf(null, { ref: "r", failedNote: "F" }).kind, "failed", "负控：拿不到结果就按失败，绝不默认成功");
	}
	{
		/* 收下的字节：分块 base64 与 Buffer 的结果必须一致（一次 String.fromCharCode(...bytes) 在 4K PNG 上会栈溢出）。 */
		const big = Buffer.alloc(70 * 1024, 7);
		eq(api.assetIngestBase64Of(new Uint8Array(big)), big.toString("base64"), "分块 base64 与 Node 的结果一致（70KB 跨过多块）");
		eq(api.assetIngestBase64Of(new Uint8Array(0)), "", "空字节给空串（不发一发空请求）");
		eq(api.ASSET_INGEST_MAX_HINT_BYTES, INGEST_MAX_FILE_BYTES, "客户端早报的帽与服务端的帽同一个数（两处各自硬编码必漂）");
		eq(api.assetIngestBodyOf("sess-1", { name: "a.png" }, "BASE64", "tray"), { sessionId: "sess-1", name: "a.png", data: "BASE64", origin: "tray" }, "请求体形状（服务端按这几项判）");
	}
	{
		const ok200 = api.assetIngestVerdictOf(200, { ok: true, path: "R:/x.png", sha256: "ab".repeat(32), deduped: false, extAdjusted: false });
		eq([ok200.ok, ok200.path], [true, "R:/x.png"], "200 成功读成成功");
		has(ok200.note, "字节未改", "成功那句明说字节未改（长期目标的口径）");
		has(ok200.note, `asset:${"ab".repeat(8)}`, "回执把内容指纹端出来（asset:<sha16> 这条形态得能被用户看见）");
		eq(api.assetIngestVerdictOf(200, { ok: true, path: "R:/x.png", deduped: true }).deduped, true, "去重命中如实标出来（不假装又收了一份新的）");
		has(api.assetIngestVerdictOf(200, { ok: true, path: "R:/x.png", deduped: true }).note, "已经收过", "去重那句说清「已经收过、复用已有那份」");
		has(api.assetIngestVerdictOf(200, { ok: true, path: "R:/x.png", extAdjusted: true }).note, "扩展名", "改了扩展名要点名（用户知道落的是 .png）");
		const tooBig = api.assetIngestVerdictOf(413, { ok: false, reason: "too-large", bytes: 40 * 1024 * 1024, maxBytes: INGEST_MAX_FILE_BYTES, error: "原图 41943040 字节，超过托盘单次收下的上限 33554432 字节" });
		eq(tooBig.ok, false, "超限是失败");
		has(tooBig.note, "33554432", "超限那句把服务端给的两个数字原样端出来（不自己编尺寸）");
		const side = api.assetIngestVerdictOf(500, { ok: false, reason: "sidecar-write-failed", error: "EACCES", originalKept: true });
		eq(side.ok, false, "sidecar 写失败按失败处理（去重与身份全靠 sidecar，静默继续 = 以后同一张图一次次落新副本）");
		has(side.note, "留在盘上没删", "原图没撤掉时要如实说「留在盘上没删，请手动清」");
		const side2 = api.assetIngestVerdictOf(500, { ok: false, reason: "sidecar-write-failed", error: "EACCES", originalKept: false });
		has(side2.note, "已撤回", "撤掉了就说撤掉了（两种结局文案不同，不许糊）");
		has(api.assetIngestVerdictOf(400, { error: "sessionId is required and must be the current session id" }).note, "会话", "服务端那句「没带会话 id」翻成用户能动的下一步");
		eq(api.assetIngestVerdictOf(500, null).reason, "http-500", "服务没答清楚时不猜原因，按 HTTP 状态记账");
	}
	{
		/* 托盘区域内的 OS 文件拖入才当收下；in-app 的资产拖动带的是宿主令牌（那份已经在插件根里，再吞就是自己复制自己）。 */
		eq(api.assetIngestDropWantsOf({ types: ["Files"] }), true, "从文件管理器拖进来的（types 里有 Files）收下");
		eq(api.assetIngestDropWantsOf({ types: ["application/x-dsh-file-drag", "Files"] }), false, "宿主内部的资产拖动（带 x-dsh 令牌）不收下（不自己复制自己）");
		eq(api.assetIngestDropWantsOf({ types: ["text/plain"] }), false, "拖的是文本 ⇒ 不收下（那是宿主的文本落点，我们不抢）");
		eq(api.assetIngestDropWantsOf(null), false, "没有 dataTransfer ⇒ false（不猜）");
		/* 1.0.0 t24 需求3：选择框从「枚举五行 MIME」放宽成 `image/*` 整族（同族里没列出的类型由服务端按字节认）。
		   放开的是【图片族内部】，不是全部文件：服务端 `INGEST_ALLOWED_KINDS = ["image"]`，音视频不是这条路的输入。
		   所以这一枚从「含 image/png」换成「只放开图片族、且明确不含 video/ 与 audio/」。 */
		ok(
			String(api.ASSET_INGEST_ACCEPT).startsWith("image/")
				&& !String(api.ASSET_INGEST_ACCEPT).includes("video/")
				&& !String(api.ASSET_INGEST_ACCEPT).includes("audio/"),
			`文件选择器只放开【图片】族（实得「${api.ASSET_INGEST_ACCEPT}」）：服务端 INGEST_ALLOWED_KINDS=["image"]，音视频走宿主自己的附件通道`,
		);
	}
	{
		/* 收下多张：串行（并行 = 四张 4K PNG 一次进内存 60MB 起），逐张回执，失败不影响别的张。 */
		const seen = [];
		const deps = {
			sessionId: "sess-1",
			url: "/comfyui/assets/ingest",
			readBytes: async (file) => file.bytes,
			fetchImpl: async (url, init) => {
				seen.push(JSON.parse(init.body).name);
				const name = JSON.parse(init.body).name;
				const body = name === "坏.png" ? { ok: false, error: "data is not a readable PNG/JPEG/WEBP/GIF/BMP image" } : { ok: true, path: `R:/${name}`, sha256: "ab".repeat(32) };
				return { status: name === "坏.png" ? 400 : 200, json: async () => body };
			},
		};
		const files = [{ name: "a.png", size: 10, bytes: PNG_1PX }, { name: "坏.png", size: 10, bytes: PNG_1PX }, { name: "b.png", size: 10, bytes: PNG_1PX }];
		const report = await api.assetIngestFilesOf(files, deps);
		eq(seen, ["a.png", "坏.png", "b.png"], "按顺序串行交出去（一张一张报，内存峰值只有一份）");
		eq(report.ok, false, "有一张没成 ⇒ 整体不算成功");
		eq(report.outcomes.length, 3, "每张都有自己的回执");
		has(report.note, "1 张没成", "总结那句数得清成了几张、没成几张");
		has(report.note, "坏.png", "没成的那张点名是谁");
		eq(report.outcomes[0].note.includes("asset:"), true, "成的那张带内容指纹（托盘上能直接读出来）");
		const bigSkip = await api.assetIngestFilesOf([{ name: "huge.png", size: INGEST_MAX_FILE_BYTES + 1, bytes: PNG_1PX }], { ...deps, fetchImpl: async () => { throw new Error("不该发"); } });
		eq(bigSkip.outcomes[0].reason, "too-large", "客户端先早报超限（不必把 40MB 发出去再挨一顿 413）");
		const noFetch = await api.assetIngestFilesOf([{ name: "a.png", size: 1, bytes: PNG_1PX }], { sessionId: "s", readBytes: async () => PNG_1PX, fetchImpl: null });
		eq(noFetch.ok, false, "没有 fetch 就如实失败（不静默）");
		has(noFetch.note, "没动任何字节", "那一发明确说「没动任何字节」");
		const empty = await api.assetIngestFilesOf([], deps);
		has(empty.note, "没收到任何文件", "空列表有一句实话");
		has(api.assetIngestNoticeTextOf({ note: "已收下 2 张（字节未改）", outcomes: [{ name: "a.png", ok: true, deduped: true, note: "同一张图已经收过了" }] }), "已经收过", "去重那张即使算成功也要在提示里露出来（否则用户以为又存了一份）");
	}
}
section("§F2 接线与边界：桥接无条件挂、判定不落在组件里、不抢宿主入口");
{
	has(CLIENT_SRC, 'id: "comfyui.input-bridge"', "输入桥接占了自己带 id 的席位（与进度条 comfyui.progress 是不同条目，能共存）");
	has(CLIENT_SRC, '"comfyui: session input bridge (1.0.0 M2)"', "桥接的注册有一格自己的 effect（不吊在进度条那一格的开关里：面板布局换到 sidebar 时就没有会话席位了）");
	/* 1.0.1 R6（需求⑥）之后这颗槽上有【两枚】占用者：1.0.0 的输入桥（order 5，不出图，只接 inputActions）
	   与 1.0.1 的附件托盘（order 10，队列条之下、输入框之上）。list 槽按 id 认格子，两个 id 互不遮蔽；
	   order 也必须各走各的（同格同优先级宿主会抛）⇒ 计数从 1 涨到 2 是预期内的，id/order 才是要点。
	   同文件里 conversation.chat.turnTail 早就是三处 slots.inject 的先例，多占一格不是问题。 */
	eq(countOf('slots.inject("conversation.input.dock"', CLIENT_SRC), 2, "conversation.input.dock 上有两枚占用者（1.0.0 输入桥 + 1.0.1 R6 附件托盘），不是重复注册：两枚各自带自己的 id 与 order");
	/* 读 order 用正则，不写死制表符缩进（这一版全文件是制表符，改一次缩进就会把钉误伤）。
	   id 那一行【紧跟着】就是 order 那一行才算数：组件里 assetDropGuardMountOf 也写着同一枚 id，
	   它后面跟的是 surface ⇒ 拿不到 order，不会把注册那一格挤掉。 */
	const seatOrderOf = (idPattern) => {
		const m = CLIENT_SRC.match(new RegExp(`id:\\s*"${idPattern}"\\s*,\\s*\\n\\s*order:\\s*(\\d+)`));
		return m === null ? null : Number(m[1]);
	};
	eq(seatOrderOf("comfyui\\.input-bridge"), 5, "输入桥那一格的 order 仍是 5（R6 没顺手挪 1.0.0 那枚的落点）");
	eq(seatOrderOf("comfyui\\.attach-tray"), 10, "附件托盘那一格 order 10：落在输入桥（5）与宿主队列条（20）之间 ⇒ 就是用户说的「对话框上方」；与输入桥不同 order ⇒ 不会同格同优先级抛");
	has(CLIENT_SRC, 'id: "comfyui.attach-tray"', "附件托盘占了自己带 id 的席位（与 comfyui.input-bridge / comfyui.progress 都是不同条目，能共存）");
	has(CLIENT_SRC, '"comfyui: composer-top attachment tray (1.0.1 R6)"', "附件托盘的注册也是自己那一格 effect（不吊在输入桥那格里：多一格就多一次对称卸载）");
	has(CLIENT_SRC, "ComfyAttachTray", "托盘组件在：空着时渲染 null（连一格布局都不占），但组件本身常驻挂载 —— document 捕获相那份收面靠它在场才「拖着文件经过时空态也浮现」");
	has(CLIENT_SRC, "ComfyInputBridge", "桥接组件在（它只接线，判定全在纯函数段里）");
	has(CLIENT_SRC, "props.inputActions", "桥接读的是宿主作为标准 prop 交下来的 inputActions（不索取、不构造、不伪造）");
	noHas(CLIENT_SRC, 'document.addEventListener("paste"', "不做 document 级粘贴接管（宿主 composer 粘贴、别的输入框、浏览器自己的粘贴都不许影响）");
	noHas(CLIENT_SRC, 'document.addEventListener("drop"', "不做 document 级拖放接管（宿主的 fileDrag 管道完好）");
	noHas(clientSpan, "attachments", "1.0.0 这一段（桥接 + 插入 + 收下）里连 attachments 字样都没有：这一发全程不碰宿主附件服务");
	/* T20 #3 的接线侧：两处按钮都改成「等 async 回来再 publish」，且失败文案用的是那枚既有常量。 */
	/* 1.0.0 t24 需求1：卡片操作行新增「发送到对话」⇒ 走这条插入通道的地方从两处变成三处
	   （托盘「待引用」那一行 + 收下回执那一行 + 卡片那一枚）。三处仍然共用同一枚分档函数与同一份回显 state，
	   所以这几枚计数钉【涨】是预期内的，但「不在 JSX 里手写分档」这条一个字没松。 */
	eq(countOf("void assetInsertOrCopyOf(", CLIENT_SRC), 3, "三处插入按钮都挂了 .then（托盘「待引用」那一行 + 收下回执那一行 + 卡片「发送到对话」；漏一处就是还有一处会谎报）");
	eq(countOf("failedNote: ASSET_PATH_REF_NOTE_FAILED", CLIENT_SRC), 3, "三处递的都是那枚既有失败文案常量（卡片那一枚只在「这条路本来没通道/被拒」时用现编文案，插入失败仍用既有常量）");
	eq(countOf("assetPathRefPublish(assetPathRefBox, assetInsertPublishOf(", CLIENT_SRC), 3, "行形状只由 assetInsertPublishOf 决定（不在 JSX 里再手写一份分档逻辑）");
	eq(countOf("assetInsertPublishOf", CLIENT_SRC), 5, "全仓只有这一枚分档函数：定义 1 + 四处调用（三处按钮 + 卡片那枚的「写不成 @ 引用」分支；数字再涨通常意味着有人在 JSX 里又手写一份 kind 判定）");
	has(CLIENT_SRC, "data-asset-path-ref-insert", "托盘「待引用」那行有程序化插入那颗按钮（M2 的落点）");
	has(CLIENT_SRC, "data-asset-ingest", "托盘有收下入口（M3 的并行入口）");
	has(CLIENT_SRC, "data-asset-strays", "托盘有越界清单（RESIDUAL-2 的可见性）");
	eq(countOf("querySelector", slice(CLIENT_SRC, "function ComfyInputBridge", "\t\t}", "桥接组件")) , 0, "桥接不 querySelector 宿主编辑器（只经公开门面，绝不 dispatch 合成事件）");
}

/* ============================ §G 兼容、边界与文档更正 ============================ */
section("§G 不回归与兼容（C 表）与四份文档的更正");
{
	/* 工具 schema 一字未改：这一轮只加运行时换算，不给模型换参数名。 */
	eq(countOf('"image"', INDEX_SRC) >= 1 && countOf("image_path", INDEX_SRC) >= 1, true, "index.js 里 image / image_path 的映射还在（image/image2… 参数名一个没改）");
	has(INDEX_SRC, "IMAGE_PATH_PARAM", "工具参数拼装那几处仍走 IMAGE_PATH_PARAM（新增的是换算，不是新参数）");
	eq(countOf("image8", INDEX_SRC) >= 1, true, "七个多图槽的参数名还在（image2…image8 与换算表一一对应）");
	/* 没有新增设置键（M2 不挂开关：插不进去自动降级）。 */
	noHas(SETTINGS_SRC, "ingest", "没给「收下输入原图」加设置键（少一个开关就少一套档位）");
	noHas(SETTINGS_SRC, "inputBridge", "桥接也不加开关（自动降级比开关诚实）");
	/* 不碰宿主归一化副本：插件不去读 attachments/v1 的 objects。
	   判的是【代码里有没有真去用那条服务】，不是「有没有提到过它」——转述服务端读宿主限制的注释是必要的，
	   整文件子串一刀切会把注释也杀掉（0.9.7 那年我们踩过同款：注释里写出调用形状就会把钉误伤）。 */
	eq(codeOccurrences(CLIENT_SRC, 'get("attachments")'), 0, "客户端代码里没有一处真去 get（attachments）——出现的两处是注释在转述服务端读宿主限制");
	eq(codeOccurrences(ASSETS_SRC, "dsh-attachment"), 0, "资产层代码里不出现宿主附件包名（提到它的只有引出处的注释）");
	noHas(ASSETS_SRC, "attachments/v1", "资产层不读宿主附件对象库的路径（显示副本不是原件，never-replace 口径）");
	noHas(RUNTIME_SRC, "attachments/v1", "运行时不读宿主附件对象库（不拿归一化副本顶替原图）");
	noHas(RUNTIME_SRC, "imageHostPath", "运行时也没走宿主那条 imageHostPath 后门（归一化副本的宿主路径不是我们的输入源）");
	noHas(ASSET_ROOTS_SRC, 'from "@deepseek-ai/', "搬根这条链不依赖任何宿主包（宿主没动一行，我们也没伸手）");
	/* 四份文档的更正（docs/ 只读取证的事实要跟着改口）。 */
	has(INDEX_SRC, "1.0.0", "index.js 里能看到 1.0.0 的痕迹（这一步不是只在文档里）");
	/* 模型侧口径（M5）：常驻纪律段（name:"comfyui:assets"）要写明托盘有输入侧、引用长什么样、换算失败绝不顶替。
	   那段文案本身的切片钉在 verify-asset-copy-discipline（text: 恰 1、段内无模板串、无箭头），
	   这里只钉「1.0.0 新增的那三句在场」——它们一旦被删，模型就看不见这条输入路。 */
	has(INDEX_SRC, "its ingest control files a local picture byte-for-byte", "常驻纪律段点名托盘那条「收下原图」的输入路（模型知道有这条路，不必再问用户要路径）。文案是英文的：verify-asset-copy-discipline 钉着这段除界面专名「资产」外不许出现中日韩字，控制台上叫什么由面板文案管，这里只钉【有没有告诉模型这条路存在】");
	has(INDEX_SRC, "the plugin resolves it to an absolute path before uploading", "常驻纪律段写明引用在上传前换算成绝对路径");
	has(INDEX_SRC, "never swap in a display copy, never guess a path", "常驻纪律段留住 never-guess：换算不出就停，不拿归一化副本顶替原图");
	has(CLIENT_SRC, "data-asset-path-ref-insert", "托盘那一枚「写进输入框」在（0.9.10 的剪贴板降级之外多了正路）");
	has(CLIENT_SRC, "data-asset-strays", "RESIDUAL-2 的眼睛长在托盘里（越界文件看得见，且只提供定位、不保存不删除）");
	const design = safeRead("docs", "1.0.0-longterm-design.md");
	const recon = safeRead("docs", "1.0.0-input-chain-recon.md");
	ok(design.length > 3000 && recon.length > 3000, "两份 1.0.0 取证/设计文档在（实现有据可依）");
	has(design, "conversation.input.attachments", "设计文档钉住了「附件轨是 single 席位抢不过」这条边界");
	has(design, "asar_extract.js", "设计文档记了 asar_extract.js 的 asar 路径失效（后来人不必再踩）");
	const rework = safeRead("docs", "0.9.11-rework-implementation.md");
	has(rework, "1.0.0", "0.9.11 实施文档补了更正（「宿主没有草稿通道」那条结论已作废，别让它继续误导）");
	has(rework, "setDraft", "更正里点名当前宿主确实有 setDraft/addAttachments/addReferences/insertText 这些通道");
	has(CLIENT_SRC, "docs/1.0.0-input-chain-recon.md", "客户端注释把取证出处写在一起（下一个读代码的人能顺藤摸到证据）");
}
function safeRead(...parts) {
	try {
		return readSrc(...parts);
	} catch {
		return "";
	}
}
/* 注释感知：把源码里的行注释与块注释区域剔掉，再数 needle。
   为什么要有这一层：本仓的注释会刻意写出宿主的调用形状（「服务端读 ctx.get("attachments").imageLimits」这种转述），
   整文件子串断言就会把【必要的注释】当成【插件真的调了宿主服务】来杀。要判的是代码里有没有这一发，
   所以这里只剥注释、不改代码文本（够简单：按行扫，遇 /* 进块、遇 *\/ 出块；字符串里塞注释标记的写法我们不写）。 */
function codeOnly(src) {
	const kept = [];
	let inBlock = false;
	for (const line of src.split("\n")) {
		let text = line;
		let again = true;
		while (again) {
			again = false;
			if (inBlock) {
				const close = text.indexOf("*/");
				if (close === -1) { text = ""; break; }
				text = text.slice(close + 2);
				inBlock = false;
				again = true;
			}
			const open = text.indexOf("/*");
			if (open !== -1) {
				const close = text.indexOf("*/", open + 2);
				if (close === -1) { text = text.slice(0, open); inBlock = true; }
				else { text = text.slice(0, open) + " " + text.slice(close + 2); }
				again = true;
			}
			const slash = text.indexOf("//");
			if (slash !== -1) { text = text.slice(0, slash); again = true; }
		}
		kept.push(text);
	}
	return kept.join("\n");
}
function codeOccurrences(src, needle) {
	return codeOnly(src).split(needle).length - 1;
}

/* ═══════════════ §H 装载期能力回执（设计 §5 L4）═══════════════ */
section("§H 资产根在只读出口看得见（M1 + 0.9.6 #2 的回执）");
{
	const liveRoots = assetRoots();
	const live = readAssetRootsEnvelope();
	eq(Object.keys(live).sort(), ["assetsRoot", "dataDirSource", "inPackage", "legacyRoots", "migration", "previewRoot", "sessionsRoot", "tmpRoot"], "回执的键就是 assetRootsStatus 那八把（路由里没有第二份拼路径的口径）");
	eq(live.assetsRoot, liveRoots.root, "assetsRoot 与三根同源（同一份读法，不是第二处算出来的路径）");
	eq(live.sessionsRoot, liveRoots.sessionsRoot, "sessionsRoot 与三根同源");
	ok(typeof live.inPackage === "boolean", "inPackage 是布尔：落在插件包内 = 升级会整目录替换包，这一格必须一眼看得见，不含糊");
	ok(typeof live.dataDirSource === "string" && live.dataDirSource !== "", "dataDirSource 点名这一台的根来自哪一档（explicit / env / DSH_HOME / fallback-bundle-data）");
	ok(Array.isArray(live.legacyRoots) && live.legacyRoots.length === LEGACY_ASSET_DIR_NAMES.length, `legacyRoots 列出那三处旧根（${LEGACY_ASSET_DIR_NAMES.join("、")}），排查时照着找`);
	/* 迁移结果不需要从 apply() 传参：完成标记本来就持久在数据目录里，出口读它 —— 但要【原样透传】且不编造。 */
	const markDir = mk();
	writeAssetRootsMarker(markDir, { targetRoot: join(markDir, "assets", "v1", "sessions"), durableMoved: 3, durableSkipped: 1, scratchSwept: true, moved: [], skipped: [], errors: [] });
	ok(readAssetRootsMarker(markDir) !== null, `刚写的迁移标记读回来了（${ASSET_ROOTS_MARKER_FILE} 是回执里迁移那一格的唯一来源）`);
	eq(readAssetRootsEnvelope({ ...liveRoots, dataDir: markDir }, readAssetRootsMarker(markDir)).migration, { moved: 3, skipped: 1, scratchSwept: true, errors: 0 }, "迁移计数原样透传（搬了几项 / 跳了几项 / 错了几项）");
	eq(readAssetRootsEnvelope({ ...liveRoots, dataDir: mk() }, readAssetRootsMarker(mk())).migration, null, "没搬过就是 null（不编造成 0 或空报告 —— 那会把「从没迁移过」说成「迁移已完成」）");
	/* 这一格是【只读】的：读的人不该顺带造目录、搬盘、写标记（搬根只在 apply() 里那一次生命周期）。 */
	noHas(codeOnly(STATUS_SRC), "migrateLegacyAssetRoots(", "状态出口不搬盘（搬只在载入那一次）");
	noHas(codeOnly(STATUS_SRC), "ensureAssetRoots(", "状态出口不建根（查一下不该在盘上造目录）");
	noHas(codeOnly(STATUS_SRC), "writeAssetRootsMarker(", "状态出口不写迁移标记（写标记的口径全仓只有一处）");
	has(STATUS_SRC, "export function readAssetRootsEnvelope(", "这一份读法是导出的（测试直接喂假 roots / 假 marker，不是测试自己抄一份实现）");
	has(STATUS_SRC, "assetRoots: readAssetRootsEnvelope(),", "GET /comfyui/client-config 载荷里有 assetRoots 这一格（加法键：老键一个不少，verify-client-config.mjs 的加法契约钉着）");
	/* 客户端那一侧的回执：席位上到底挂着什么（M2 桥接有没有登记成功）。 */
	has(CLIENT_SRC, 'inputDockKeys: keysOf("conversation.input.dock")', "客户端诊断能看见 conversation.input.dock 席位上有什么（桥接登记没成，排查一眼就看出来）");
	has(INDEX_SRC, "dsh-comfyui: 资产根 ${assetRootsView.root}", "载入日志也把资产根念出来（回执不止路由一处，冷启动不看路由也能判）");
}

/* ═══════════════ §I 换算过的引用会写进回执（T20 #2）═══════════════ */
section("§I result.imageRefs + 回执那段散文（换过什么、从哪儿换的，要看得见）");
{
	/* 落点类别：只描述事实，认不出就明说认不出（不猜类别）。
	   这里用【盘上真存在】的桩根：insideRoot 要先 lstat 根（根不在就当不认得），
	   拿假路径喂它会全部读成 outside —— 那正好是把断言空跑，所以根必须真建出来。 */
	const rootsDir = mk();
	const rootsI = { tmpRoot: join(rootsDir, "tmp"), sessionsRoot: join(rootsDir, "sessions"), legacy: { tmpRoot: join(rootsDir, "oldtmp"), sessionsRoot: join(rootsDir, "oldsess") } };
	for (const dir of [rootsI.tmpRoot, rootsI.sessionsRoot, rootsI.legacy.tmpRoot, rootsI.legacy.sessionsRoot]) mkdirSync(dir, { recursive: true });
	eq(imageRefLandingOf(join(rootsI.sessionsRoot, "sess-1", "input", "a.png"), rootsI), "input", "托盘收下的原图认得出是 input 落点");
	eq(imageRefLandingOf(join(rootsI.sessionsRoot, "sess-1", "image", "gen.png"), rootsI), "asset", "插件自己生成的资产落点认得出是 asset");
	eq(imageRefLandingOf(join(rootsI.legacy.sessionsRoot, "sess-1", "input", "old.png"), rootsI), "legacy", "搬根前留在包内那份认得出是旧根（升级前的引用还活着，回执也这么说）");
	eq(imageRefLandingOf("C:\\Users\\me\\Desktop\\x.png", rootsI), "outside", "插件根外就是 outside（用户自己的目录，不假装是我们的资产）");
	eq(imageRefLandingOf("", rootsI), "outside", "空串不猜类别");
	eq(imageRefLandingOf(join(rootsI.sessionsRoot, "sess-1", "who", "x.png"), rootsI), "plugin", "在插件根内但落点段认不出 ⇒ plugin（明说认不出，不硬套 input/asset）");
	eq(imageRefsProjectionOf([{ key: "image_path", from: '@"C:\\x.png"', to: join(rootsI.sessionsRoot, "sess-1", "input", "a.png"), via: "explicit-reference" }], rootsI), [{ key: "image_path", from: '@"C:\\x.png"', to: join(rootsI.sessionsRoot, "sess-1", "input", "a.png"), via: "explicit-reference", landing: "input" }], "投影只往每行加一个 landing（不发明新字段，也不改换算记录本身）");
	eq(imageRefsProjectionOf(null, rootsI), [], "没有换算记录 ⇒ 空数组（runtime 那侧据此不挂字段）");

	/* 回执那枚散文：切 index.js 真身求值（本仓手法：切片 + 手搭替身，不装 jsdom）。
	   它依赖的【折叠口径 receiptProseFlat】与【落点词表】也一起切进来 —— 一份口径，测试不另抄一份。 */
	const flatSrc = slice(INDEX_SRC, "const receiptProseFlat = ", "\n");
	const lexSrc = slice(INDEX_SRC, "const IMAGE_REF_LANDING_TEXT = {", "};", "落点词表");
	/* 切出来的是【带 export 的头】—— 直接塞进 new Function 会 SyntaxError（Unexpected token 'export'），
	   所以把头改成普通函数声明；这是切片求值的老规矩，别在这里发明新写法。 */
	const noteSrc = slice(INDEX_SRC, "export function imageRefFactNote(", "\n}", "imageRefFactNote").replace("export function", "function");
	const noteFn = new Function(`${flatSrc}
		${lexSrc}
		${noteSrc}
		return imageRefFactNote;`)();
	const note = noteFn({ imageRefs: [{ key: "image2", from: '@"C:\\gone\\pic.png"', to: join(rootsI.sessionsRoot, "sess-1", "input", "pic.png"), via: "plugin-root", landing: "input" }] });
	has(note, "引用换算", "回执那段点名「引用换算」这件事（0.9.x 是参数被换掉、回执上一字不提）");
	has(note, "image2", "点名是哪一格参数（image / image2…8 都要能对上号）");
	has(note, "pic.png", "把换算后的路径念出来（折平了也留着文件名）");
	has(note, "input 落点", "点名来源落点：托盘 input 里那份");
	ok(note.includes("\\") === false, "整段折平路径分隔符（P3-d 的硬约束：回执里出现反斜杠会被 parseSavedPaths 读成伪产物）");
	has(note, "托盘", "指回托盘复制完整路径（这段负责点名，不负责端一份可复制的路径）");
	eq(noteFn({}), "", "字段不在场 ⇒ 恒空串（这一发没引用参与就不新增段落，extras 段序那批钉不受影响）");
	eq(noteFn(null), "", "null 不炸");
	eq(noteFn({ imageRefs: [] }), "", "空数组也是空串（不印「引用换算：。」这种空壳）");
	eq(noteFn({ imageRefs: [{ key: "", to: "x" }] }), "", "缺 key 的行不印（不端半成品）");
	has(noteFn({ imageRefs: [{ key: "image", to: "X:\\a\\b.png", landing: "nonsense" }] }), "落点类别未知，不猜", "落点类别不在词表里 ⇒ 明说未知，不硬套一个类别");

	/* 一整条链跑通：真跑那一步 → 真记录 → 投影 → 回执文案（不留测试自造的假形状）。 */
	const stepHere = RUN_PREPARE_STEPS.find((s) => s.id === "resolve-image-references");
	const dHere = mk();
	const realHere = seed(join(dHere, "接过来.png"), PNG_1PX);
	const stateHere = { params: { image_path: `@"${realHere}"` }, sessionCwd: dHere, exec: {} };
	await stepHere.run(stateHere);
	const projected = imageRefsProjectionOf(stateHere.imageRefResolved, assetRoots());
	eq(projected.length, 1, "真跑出来的记录正好一行（只有真改掉的参数才进回执）");
	eq(projected[0].key, "image_path", "字段名对得上（不是测试自造的形状）");
	eq(projected[0].landing, "outside", "临时目录里那份就是 outside（在插件根外，回执不会假装它是我们的资产）");
	has(noteFn({ imageRefs: projected }), "接过来.png", "真记录 → 投影 → 文案，一整条链跑通（真文件名在回执里看得见）");

	/* 接线：runtime 挂结构化字段、index.js 渲染成散文 —— 分工照 upscale / resize 的先例，两处都源码级钉死。 */
	has(RUNTIME_SRC, "result.imageRefs = imageRefsProjectionOf(state.imageRefResolved)", "runtime 把换算记录挂成 result.imageRefs（结构化字段，同 result.resizeNodes 的先例）");
	ok(RUNTIME_SRC.includes("if (Array.isArray(state.imageRefResolved) && state.imageRefResolved.length > 0) {"), "字段只在【真有引用参与】时才挂（否则五份 extras 段序钉与逐字节快照钉会被动）");
	/* 1.0.3 T6a：extras 数组【末尾】又接了三格（inpaintChainScaleFactNote / inpaintCompareHintNote / readImagesOffNote，
	   分别来自 1.0.2 待办①、1.0.3 需求④、1.0.3 需求⑥）⇒ 「紧跟 ]」的旧 needle 漂了两回。本卡要钉的是
	   【imageRefFactNote 在 extras 里被念到】+【新段接在固定槽位之后、不动那六个位置】：按「调用 + 逗号」钉，
	   不锁数组收尾；现势的收尾三格由下面 :976 那条（改成逐格点名）钉住。 */
	has(INDEX_SRC, "imageRefFactNote(value),", "extras 里念了这一格（回执文案侧的落点；1.0.3 之后它后面还接了三格，见下面那条）");
	eq(codeOccurrences(INDEX_SRC, "imageRefFactNote"), 2, "定义 1 + 调用 1：不在别处再念一遍（两份文案必漂）");
	/* 新段为什么接在末尾而不是那组固定槽位里：那六个位置被多份套件按整串字面钉着，它们不在本卡 inScope。 */
	/* 1.0.3 T6a：现势的 extras 收尾是六格连排（…passthroughZhNote → imageRefFactNote → inpaintChainScaleFactNote →
	   inpaintCompareHintNote → readImagesOffNote），逐格点名而不是「紧跟 ]」——那六个固定槽位次序一字未动，
	   这一点才是这条钉的本意。 */
	ok(INDEX_SRC.includes("passthroughZhNote(settingsStore, value.workflow, value.kind).trimStart(), imageRefFactNote(value), inpaintChainScaleFactNote(value), inpaintCompareHintNote(value), readImagesOffNote(settingsStore, value.kind)]"), "extras 尾部次序：固定六槽 → passthroughZhNote → imageRefFactNote → inpaintChainScaleFactNote（1.0.2 待①）→ inpaintCompareHintNote（1.0.3 需求④）→ readImagesOffNote（1.0.3 需求⑥）；那组被字面钉死的固定槽位次序没动");
}

/* 收尾：清临时目录（每个都是 os.tmpdir 下的桩根，删掉不碰真实根）。 */
for (const dir of scratch) {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// 删不掉不影响判定，留个临时目录而已。
	}
}

if (failures.length === 0) {
	console.log(`\nverify-1.0.0-longterm: ${pass} assertions, 0 failed`);
	process.exit(0);
}
console.log(`\nFAILED ${failures.length}:`);
for (const f of failures) console.log(`  ✗ ${f}`);
console.log(`（通过 ${pass} 条）`);
process.exit(1);
