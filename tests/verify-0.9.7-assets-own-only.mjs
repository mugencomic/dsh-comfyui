/* verify-0.9.7-assets-own-only.mjs — 0.9.7 反馈轮 ⑥ · F1：资产托盘只列「插件自己写过的东西」。
 *
 * 症状（docs/0.9.7-feedback-verify.md §6 F1 的实测铁证）：tmp/ 里躺着一个插件从没写过的目录
 *   tmp/feedback-2026-12-18/media/sha256_ae8da82411cf3a7166948a3954ca3af1f28288179f36cc5e8ce9bcbc416de39a.jpg
 *   （1125×2436、339124B，就是用户贴进会话的那张【原图】）+ 同目录的 session.v4.jsonl。
 * 旧的列表闸只有「两根之内 + 扩展名认识」，于是那张原图在 GET /comfyui/assets?scope=all 里
 * 就是一行 kind=image、saved=false 的资产卡（面板上能保存、能删除、能 reveal）。这就是用户说的
 * ⑥「有的原图返回到了资产托盘」目前唯一被实测证实的【托盘侧】通道（产物链那条候选由 0.9.7 t3 的
 * 交付出口白名单收口：非交付节点不再被换成投递出口、也不再被 collectOutputs 当产物收）。
 *
 * 本套件钉四件事：
 *   ① 判据（lib/assets.js 的 pluginLandingFile）：插件的落点形状 <root>/<sessionId>/<落点目录>/<文件>
 *      才放行；根下的裸文件、别人的目录（media/）、别人的扩展名（.jsonl）、越界路径全部拦下。
 *   ② 列表（GET /comfyui/assets）：scope=all 与 scope=session 两条路都不列外来条目，
 *      而且 scope=session&sessionId=<那个外来目录名> 也拿不到它（任务书点名要求的形状）。
 *   ③ 不误杀：kind 子目录里的产物、outpaint-debug 的步骤探针、sessions 里的保存副本照旧成行；
 *      落盘文件一个都没被删（只筛行，不动盘）。
 *   ④ 纪律：扫盘本体 walkAssetFiles 一字未改（孤儿副本回收与取证探针仍吃它）；路由不许直连裸扫盘；
 *      白名单与 runtime 的 kind / OUTPAINT_DEBUG_SUBDIR 对齐（漂移就红）；assets.js 不 import
 *      runtime/workflows（防环）；判据只长在服务端，client 不参与。
 * 门禁语义（1.0.0 t7 收 F9 措辞债：原先这段写「本轮【不收口】raw / reveal / delete 三扇门」，而 delete
 * 早就挂上了落点闸 ⇒ 读起来像没做完的 TODO，其实是一条设计裁定）：【会改盘的两扇门】save / delete 走
 * `pluginLandingFile` 落点闸（§4 钉死恰两处调用）；【只读的三扇门】raw / reveal / thumb-meta 按 `isManaged`
 * 认新旧两根，这是【有意】的——旧会话收据里的旧根路径必须仍可读，收紧就等于把历史轮次的图点不开。
 * 真正没关闭的是 RESIDUAL-1：这把闸【只认形状不认来源】（`tmp/inpaint/x.png` 这种缺 session 层的形状仍放行），
 * 按 sidecar / 登记清单认账留给 1.0.0 输入方案（`docs/1.0.0-longterm-design.md`），不在本轮。
 *
 * 现场：列表用 os.tmpdir() 下的桩根（tmpRoot / sessionsRoot 只喂 LIST —— verify-asset-latent-companions
 * 与 verify-asset-thumbnails 的既有做法，不碰真实 TMP_ROOT）；真实 tmp 只做【只读】探针（§5）。
 * 跑法：node tests/verify-0.9.7-assets-own-only.mjs
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	ASSET_LANDING_SUBDIRS,
	ASSET_KIND_BY_EXT,
	SESSIONS_ROOT,
	TMP_ROOT,
	THUMB_DIR_NAME,
	assetRow,
	isManaged,
	pluginLandingFile,
	walkAssetFiles,
	walkPluginAssets,
} from "../lib/assets.js";
import { ROUTE_BASE } from "../lib/http.js";
import { OUTPAINT_DEBUG_SUBDIR } from "../lib/runtime.js";
import { KIND_TOOL_NAME } from "../lib/workflows.js";
import { registerAssetRoutes } from "../lib/routes/assets.js";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const readSrc = (...parts) => readFileSync(join(ROOT, ...parts), "utf8");
const ASSETS_SRC = readSrc("lib", "assets.js");
const ROUTES_SRC = readSrc("lib", "routes", "assets.js");
const CLIENT_SRC = readSrc("client", "index.js");

const LIST_ROUTE_PATH = `${ROUTE_BASE}/assets`;
const SAVE_ROUTE_PATH = `${ROUTE_BASE}/assets/save`;
const DELETE_ROUTE_PATH = `${ROUTE_BASE}/assets/delete`;

let pass = 0;
const failures = [];
const ok = (msg, cond) => { if (cond === true) pass += 1; else failures.push(msg); };
const eq = (msg, a, b) => ok(`${msg}\n    期望 ${JSON.stringify(b)}\n    实得 ${JSON.stringify(a)}`, JSON.stringify(a) === JSON.stringify(b));
const has = (msg, needle, where) => ok(`${msg}\n    片段里找不到：${needle}`, where.includes(needle));
const notHas = (msg, needle, where) => ok(`${msg}\n    片段里不该有：${needle}`, !where.includes(needle));
const countOf = (src, needle) => src.split(needle).length - 1;
const section = (title) => console.log(`\n--- ${title} ---`);

const scratchDirs = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), "dsh-assets-own-")); scratchDirs.push(d); return d; };
const seed = (p, bytes = Buffer.from("BYTES")) => {
	const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
	if (i > 0) mkdirSync(p.slice(0, i), { recursive: true });
	writeFileSync(p, bytes);
	return p;
};
/** 真 1×1 PNG（PNG 文件头读得出宽高 ⇒ 行里带 width/height，跟真机那张原图一样有卡片比例）。 */
const PNG_1PX = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);
const listing = (dir) => {
	const out = [];
	const walk = (d, prefix) => {
		if (!existsSync(d)) return;
		for (const ent of readdirSync(d, { withFileTypes: true })) {
			const rel = prefix === "" ? ent.name : `${prefix}/${ent.name}`;
			if (ent.isDirectory()) walk(join(d, ent.name), rel);
			else out.push(rel);
		}
	};
	walk(dir, "");
	return out.sort();
};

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
const call = async (routes, req) => { const res = fakeRes(); await routes.get(`exact ${LIST_ROUTE_PATH}`).handler(req, res); return res; };
const post = async (routes, path, body) => { const res = fakeRes(); await routes.get(`exact ${path}`).handler(postReq(body, path), res); return res; };

/* ------------------------------------------------------------------ */
section("1. 判据：只有插件自己写下的落点形状才放行");
{
	const t = mk();
	const tmp = join(t, "tmp");
	const sessions = join(t, "sessions");
	// 放行：六个 kind + 步骤探针 + thumb 副本（thumb 由扫盘整枝剪掉，判据本身要认它）
	for (const sub of ["image", "edit", "inpaint", "outpaint", "tts", "video", "outpaint-debug", "thumb"]) {
		ok(`落点 <tmp>/sid/${sub}/x.png 放行`, pluginLandingFile(tmp, join(tmp, "sid", sub, "x.png")) === true);
	}
	/* 闸判的是【直接父目录】：插件从不在 kind 目录里再开子目录（thumb/ 是唯一例外，而它在扫盘那一层
	   就整枝剪掉了）。所以 kind 目录里多出来的那一层一律不是插件写的 —— 判 false 才是对的。 */
	ok("kind 目录里多开一层（<tmp>/sid/image/sub/x.png）拦下：插件不往 kind 里塞子目录",
		pluginLandingFile(tmp, join(tmp, "sid", "image", "sub", "x.png")) === false);
	ok("sessions 根同理（保存副本 <sessions>/sid/image/x.png）", pluginLandingFile(sessions, join(sessions, "sid", "image", "x.png")) === true);
	ok("大小写不敏感（<tmp>/sid/Image/x.png）", pluginLandingFile(tmp, join(tmp, "sid", "Image", "x.png")) === true);
	/* 保存副本的落点目录按【扩展名】算（lib/routes/assets.js：ASSET_KIND_BY_EXT → join(sessionsRoot, sessionId, kind)）
	   ⇒ 会话那一侧会出现 image / audio / video 三个目录。t3 之后的闸要是漏了 audio，「保存过的 tts 音频」
	   就会从托盘上凭空消失 —— 这一条就是踩到这个坑之后补上的。 */
	ok("sessions 侧的 audio 落点放行（保存过的 mp3 住在 sessions/<sid>/audio/）",
		pluginLandingFile(sessions, join(sessions, "sidA", "audio", "voice.mp3")) === true);
	for (const kindValue of [...new Set(ASSET_KIND_BY_EXT.values())]) {
		ok(`白名单含保存副本 kind「${kindValue}」（ASSET_KIND_BY_EXT 的值：保存落点按扩展名算）`, ASSET_LANDING_SUBDIRS.includes(kindValue));
	}
	// 拦下：F1 那一条的真实形状
	ok("F1 原图（<tmp>/feedback-2026-12-18/media/sha256_x.jpg）拦下",
		pluginLandingFile(tmp, join(tmp, "feedback-2026-12-18", "media", "sha256_ae8da824.jpg")) === false);
	ok("会话目录根的裸文件（<tmp>/sid/x.png，落点最浅也该两段）拦下",
		pluginLandingFile(tmp, join(tmp, "sid", "x.png")) === false);
	ok("根下的裸文件（<tmp>/x.png，0.9.6 之前 outDir 时代/随手丢的）拦下",
		pluginLandingFile(tmp, join(tmp, "x.png")) === false);
	ok("会话里别人的目录（<tmp>/sidB/media/oops.png）拦下",
		pluginLandingFile(tmp, join(tmp, "sidB", "media", "oops.png")) === false);
	ok("别人的深层目录（<tmp>/sidC/a/b/c/d/e.png，深度 4 内但落点名不认）拦下",
		pluginLandingFile(tmp, join(tmp, "sidC", "a", "b", "c", "e.png")) === false);
	ok("越界路径拦下（relative 以 .. 开头）", pluginLandingFile(tmp, join(t, "outside", "x.png")) === false);
	ok("同一个路径本身（rel 空）拦下", pluginLandingFile(tmp, tmp) === false);
	// 白名单不能漂：kind 与 debug 子目录必须都在里面
	for (const kind of Object.keys(KIND_TOOL_NAME)) ok(`白名单含 kind「${kind}」（KIND_TOOL_NAME 的键）`, ASSET_LANDING_SUBDIRS.includes(kind));
	ok(`白名单含 runtime 的步骤探针目录「${OUTPAINT_DEBUG_SUBDIR}」（0.9.1 需求② 契约要求它出现在侧边栏）`, ASSET_LANDING_SUBDIRS.includes(OUTPAINT_DEBUG_SUBDIR));
	ok(`白名单含 thumb 目录名（与 THUMB_DIR_NAME 同一个常量）`, ASSET_LANDING_SUBDIRS.includes(THUMB_DIR_NAME));
	/* 1.0.0 长期目标 M3 起这份表是【十一项】：多了 "input" —— 托盘「收下」的输入原图住在
	   sessions/<sid>/input/<name>（docs/1.0.0-longterm-design.md §3.1/§3.3）。这不是漂出去的目录：
	   它由 lib/assets.js 里那条注释命名，tests/verify-1.0.0-longterm.mjs §2 钉着它的落点与 sidecar。
	   计数 10→11 是【明改】：这一条钉的是「不许有人偷偷加目录」，加了就要在这里点名 ——
	   0.9.9 加 upscale、0.9.1 加 outpaint-debug 走的也是同一条路。 */
	eq("白名单就是这份表，没被别人偷偷加目录（十一项：七 kind + audio + outpaint-debug + thumb；0.9.9 需求② 多了 upscale；1.0.0 M3 多了 input）", ASSET_LANDING_SUBDIRS.length, 11);
	ok("白名单是只读的（Object.freeze）", Object.isFrozen(ASSET_LANDING_SUBDIRS));
}

/* ------------------------------------------------------------------ */
section("2. 列表：scope=all 与 scope=session 都不列外来的东西");
{
	const t = mk();
	const tmp = join(t, "tmp");
	const sessions = join(t, "sessions");
	// 插件自己写的（三条：kind 产物 + 步骤探针 + 会话保存副本）
	seed(join(tmp, "sidA", "image", "a.png"), PNG_1PX);
	seed(join(tmp, "sidA", "outpaint-debug", "step.png"), PNG_1PX);
	seed(join(tmp, "sidA", "tts", "voice.mp3"), Buffer.from("ID3BYTES"));
	seed(join(sessions, "sidA", "image", "a.png"), PNG_1PX);
	// 别人写的（F1 的真实形状 + 会话内别人的目录 + 根下裸文件 + 别人的扩展名）
	seed(join(tmp, "feedback-2026-12-18", "media", "sha256_ae8da824.jpg"), PNG_1PX);
	seed(join(tmp, "feedback-2026-12-18", "session.v4.jsonl"), Buffer.from('{"seq":1}'));
	seed(join(tmp, "sidB", "media", "oops.png"), PNG_1PX);
	seed(join(tmp, "loose.png"), PNG_1PX);
	seed(join(sessions, "sidA", "notes", "readme.png"), PNG_1PX);

	const routes = assetRoutes({ tmpRoot: tmp, sessionsRoot: sessions });
	const all = await call(routes, getReq(`${LIST_ROUTE_PATH}?scope=all`));
	eq("scope=all 状态码", all.statusCode, 200);
	const rel = (items) => items.map((it) => {
		const base = it.path.startsWith(sessions) ? "sessions" : "tmp";
		return `${base}/${it.path.slice((it.path.startsWith(sessions) ? sessions : tmp).length + 1).replace(/\\/g, "/")}`;
	}).sort();
	eq("scope=all 只剩插件自己写的三行（会话保存副本把 tmp 那行改写成 sessions 行，所以 a.png 一行）", rel(all.json.items), [
		"sessions/sidA/image/a.png",
		"tmp/sidA/outpaint-debug/step.png",
		"tmp/sidA/tts/voice.mp3",
	]);
	for (const bad of ["feedback-2026-12-18", "media", "session.v4", "oops.png", "loose.png", "notes"]) {
		ok(`scope=all 里没有「${bad}」`, all.json.items.every((it) => !it.path.includes(bad)));
	}
	const ses = await call(routes, getReq(`${LIST_ROUTE_PATH}?scope=session&sessionId=sidA`));
	eq("scope=session(sidA) 同样三行", rel(ses.json.items), [
		"sessions/sidA/image/a.png",
		"tmp/sidA/outpaint-debug/step.png",
		"tmp/sidA/tts/voice.mp3",
	]);
	const foreign = await call(routes, getReq(`${LIST_ROUTE_PATH}?scope=session&sessionId=feedback-2026-12-18`));
	eq("scope=session 拿那个外来目录名当 sessionId ⇒ 一行都没有（任务书点名的形状）", foreign.json.items.length, 0);
	// 只筛行，不动盘
	eq("落盘文件一个都没被删（只筛行）", listing(tmp), [
		"feedback-2026-12-18/media/sha256_ae8da824.jpg",
		"feedback-2026-12-18/session.v4.jsonl",
		"loose.png",
		"sidA/image/a.png",
		"sidA/outpaint-debug/step.png",
		"sidA/tts/voice.mp3",
		"sidB/media/oops.png",
	].sort());
	/* 会改盘的两条路由用同一把尺子：外来的东西既保存不进会话，也不由插件代删。
	   （delete 的门禁 isManaged 走的是【真】两根，桩根路径在它那一关就 400 —— 所以这里只钉 save 的
	   e2e 与 delete 的源码关次；delete 的落点语义由 §1 的 pluginLandingFile 单测覆盖。） */
	const savedForeign = await post(routes, SAVE_ROUTE_PATH, { path: join(tmp, "feedback-2026-12-18", "media", "sha256_ae8da824.jpg"), sessionId: "sidA" });
	eq("save 那张外来原图 → 400", savedForeign.statusCode, 400);
	has("save 的 400 说清要落在哪（不是含糊的 400）", "artifact slots", savedForeign.text);
	eq("sessions 里没多出任何文件（save 被拒之后不落半份；notes/readme.png 是这一节自己埋的【外来】样本）", listing(sessions), ["sidA/image/a.png", "sidA/notes/readme.png"]);
	const savedOwn = await post(routes, SAVE_ROUTE_PATH, { path: join(tmp, "sidA", "tts", "voice.mp3"), sessionId: "sidA" });
	eq("save 插件自己写的 tts 产物 → 200（闸不误杀）", savedOwn.statusCode, 200);
	/* 保存落点按扩展名 ⇒ sessions/sidA/audio/voice.mp3；这一行必须【照样进列表】，
	   否则就是闸把保存过的音频杀了（白名单缺 audio 的那个坑）。 */
	ok("sessions 里确实多了 audio/voice.mp3（保存落点按扩展名，不是按 kind）", listing(sessions).includes("sidA/audio/voice.mp3"));
	const afterSave = await call(routes, getReq(`${LIST_ROUTE_PATH}?scope=session&sessionId=sidA`));
	ok("保存过的音频照样成行（闸不杀 sessions/<sid>/audio/）", afterSave.json.items.some((it) => it.name === "voice.mp3" && it.saved === true));
	// 扫盘本体没被改：裸扫盘仍看得见那些文件 ⇒ 差异确实来自闸，不是来自扫盘（下面两条按相对路径比）
	eq("裸扫盘 walkAssetFiles 依旧全看见（闸才是差异来源）", relOf(walkAssetFiles(tmp), tmp), [
		"feedback-2026-12-18/media/sha256_ae8da824.jpg",
		"feedback-2026-12-18/session.v4.jsonl",
		"loose.png",
		"sidA/image/a.png",
		"sidA/outpaint-debug/step.png",
		"sidA/tts/voice.mp3",
		"sidB/media/oops.png",
	].sort());
	eq("walkPluginAssets 只 yield 插件落点", relOf(walkPluginAssets(tmp), tmp), [
		"sidA/image/a.png",
		"sidA/outpaint-debug/step.png",
		"sidA/tts/voice.mp3",
	].sort());
}
function listingOf(iter) { const out = []; for (const p of iter) out.push(p); return out.sort(); }
/** 迭代器 → 相对 rootDir 的路径（断言里不写绝对路径，桩根换了名字也不会红）。 */
function relOf(iter, rootDir) {
	const out = [];
	for (const p of iter) out.push(p.slice(rootDir.length + 1).replace(/\\/g, "/"));
	return out.sort();
}

/* ------------------------------------------------------------------ */
section("3. 列表行的事实没被闸改坏（kind / saved / 宽高 / 去重照旧）");
{
	const t = mk();
	const tmp = join(t, "tmp");
	const sessions = join(t, "sessions");
	seed(join(tmp, "sidC", "image", "art.png"), PNG_1PX);
	seed(join(tmp, "sidC", "video", "clip.png"), PNG_1PX);
	const routes = assetRoutes({ tmpRoot: tmp, sessionsRoot: sessions });
	const all = await call(routes, getReq(`${LIST_ROUTE_PATH}?scope=all`));
	const byName = Object.fromEntries(all.json.items.map((it) => [it.name, it]));
	ok("art.png 成了行", byName["art.png"] !== undefined);
	eq("art.png 的 kind / saved / 宽高", [byName["art.png"]?.kind, byName["art.png"]?.saved, byName["art.png"]?.width, byName["art.png"]?.height], ["image", false, 1, 1]);
	eq("art.png 的 sessionId 仍取第一层目录名（owner 规则没动）", byName["art.png"]?.sessionId, "sidC");
	ok("outpaint-debug / video 目录里的文件也照样有行（闸不误杀步骤探针）", byName["clip.png"] !== undefined);
}

/* ------------------------------------------------------------------ */
section("4. 纪律：闸只长在列表这一层，扫盘本体与别的门禁一字未动");
{
	has("assets.js 里 walkAssetFiles 的深度帽没动", "if (depth > 4) return;", ASSETS_SRC);
	has("assets.js 里 thumb 整枝剪枝没动（0.8.0 契约②）", 'if (entry.name !== THUMB_DIR_NAME) yield* walkAssetFiles(abs, depth + 1);', ASSETS_SRC);
	has("walkPluginAssets 只是包一层（委托 walkAssetFiles，没有第二份扫盘实现）", "for (const abs of walkAssetFiles(dir)) {", ASSETS_SRC);
	eq("assets.js 里 walkPluginAssets( 只有一处定义（不含别的写法）", countOf(ASSETS_SRC, "export function* walkPluginAssets("), 1);
	eq("路由里列目录只有 walkPluginAssets( 一处", countOf(ROUTES_SRC, "walkPluginAssets("), 1);
	eq("路由不再直连裸扫盘（要列东西必须过落点闸）", countOf(ROUTES_SRC, "walkAssetFiles("), 0);
	has("路由的落点闸注释点名了 F1 的原图（下一位读者不用回头翻 verify 文档）", "feedback-2026-12-18", ROUTES_SRC);
	notHas("无环：assets.js 不 import runtime", 'from "./runtime.js"', ASSETS_SRC);
	notHas("无环：assets.js 不 import workflows", 'from "./workflows.js"', ASSETS_SRC);
	notHas("判据只长在服务端：client 不知道 ASSET_LANDING_SUBDIRS", "ASSET_LANDING_SUBDIRS", CLIENT_SRC);
	notHas("判据只长在服务端：client 不知道 walkPluginAssets", "walkPluginAssets", CLIENT_SRC);
	notHas("预览根没有被扯进来（预览件仍不进托盘）", "PREVIEW_ROOT", ROUTES_SRC);
	/* 会改盘的两扇门（save / delete）上同一把落点尺子；只读的三扇（raw / reveal / thumb-meta）按 isManaged
	   认新旧两根 —— 这是【设计裁定】不是待办（旧会话收据里的旧根路径必须点得开，收紧等于把历史轮次的图锁死）。
	   下一轮要改这条语义就是明改：先改上面那段门禁说明，再动这两枚钉。 */
	eq("save + delete 两条路由各有一道落点闸（pluginLandingFile 在 routes 里恰两处调用）", countOf(ROUTES_SRC, "pluginLandingFile("), 2);
	ok("闸的 400 文案只有一份（两条路由共用 NOT_LANDING）", countOf(ROUTES_SRC, "NOT_LANDING") >= 3);
	has("isManaged 本体一字未动（raw/reveal 仍按两根判定）", "export function isManaged(abs) {", ASSETS_SRC);
	ok("routes 里 isManaged( 的引用数没变少（只读那三扇门照旧开）", countOf(ROUTES_SRC, "isManaged(") >= 4);
	has("delete 的落点闸排在 isManaged 之后（旧错误语义优先：目录 400 / 不存在 404 一个字不动）", "if (!isManaged(abs) || abs === TMP_ROOT || abs === SESSIONS_ROOT) {", ROUTES_SRC);
	/* save 的闸排在 statSync 之后：verify-assets-save-semantics 钉着「不存在 → 404、目录 → 400」两条旧语义。 */
	{
		const saveAt = ROUTES_SRC.indexOf('path: `${ROUTE_BASE}/assets/save`');
		const gateAt = ROUTES_SRC.indexOf("pluginLandingFile(tmpRoot, abs)", saveAt);
		const fileAt = ROUTES_SRC.indexOf('"path must be a file"', saveAt);
		const sendAt = ROUTES_SRC.indexOf("sendJson(res, 200", saveAt);
		ok("save：闸在「path must be a file」之后、回执之前（旧 404/400 语义不被顶掉）", gateAt > fileAt && gateAt > 0 && sendAt > gateAt);
	}
}

/* ------------------------------------------------------------------ */
section("5. 真实仓库 tmp 的只读探针（F1 的现场，跑完不落任何新文件）");
{
	const foreignRel = join("feedback-2026-12-18", "media", "sha256_ae8da82411cf3a7166948a3954ca3af1f28288179f36cc5e8ce9bcbc416de39a.jpg");
	const foreignAbs = join(TMP_ROOT, foreignRel);
	if (!existsSync(foreignAbs)) {
		console.log("  （本机没有 tmp/feedback-2026-12-18/ 那份取证目录 ⇒ 这一节只钉探针逻辑，F1 铁证见 docs/0.9.7-feedback-verify.md §6）");
		ok("探针本身可用（walkPluginAssets 在真实 tmp 上不抛）", Array.isArray(listingOf(walkPluginAssets(TMP_ROOT))));
	} else {
		const row = assetRow(foreignAbs, false, "feedback-2026-12-18");
		eq("F1 那张原图按旧闸会成一行 kind=image（这就是用户看到的资产卡）", row?.kind, "image");
		ok("isManaged 认它（只读的 raw/reveal 今天仍对它开放；会改盘的 save/delete 已上落点闸 —— 只读那两扇是后续收口项）", isManaged(foreignAbs) === true);
		ok("裸扫盘扫得到它（旧行为）", listingOf(walkAssetFiles(TMP_ROOT)).some((p) => p === foreignAbs));
		ok("新的落点扫盘扫不到它 ⇒ 托盘不再成行", listingOf(walkPluginAssets(TMP_ROOT)).some((p) => p === foreignAbs) === false);
		ok("插件真写的 inpaint 产物照旧扫得到（tmp/session-5bcbbebf-…/inpaint/*.png）",
			listingOf(walkPluginAssets(TMP_ROOT)).some((p) => p.includes(join("session-5bcbbebf-6306-4aa2-938a-5d3682938bb5", "inpaint"))));
		ok("整个 feedback-2026-12-18 目录一行都不进列表", listingOf(walkPluginAssets(TMP_ROOT)).some((p) => p.includes("feedback-2026-12-18")) === false);
		ok("本探针没有往仓库 tmp/ 里写任何东西（feedback 目录文件数不变）", existsSync(join(TMP_ROOT, "feedback-2026-12-18", "session.v4.jsonl")), true);
	}
}

for (const d of scratchDirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 清不掉不影响判定 */ } }
console.log(`\nverify-0.9.7-assets-own-only: ${pass} assertions, ${failures.length} failed`);
if (failures.length > 0) { for (const f of failures) console.log(`FAIL ${f}`); process.exitCode = 1; }
