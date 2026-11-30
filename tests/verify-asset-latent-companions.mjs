/* verify-asset-latent-companions.mjs — 0.8.1 需求①（t10）：latent 伴生件的保存 / 列表 / 删除三条路。
 *
 * 症状（队长在卡片里写的）：保存只搬走 mp4 和它的归档 json，旁边的 .latent 留在临时目录被清扫掉 ⇒
 * 那一行「推进二采」只能退回种子复现，而且托盘上那行还挂着 0.8.0 的旧事实。所以这套件钉四件事：
 *   ① 保存：归档【声明】的每一路 latent 一起搬进会话（av 两份 / plain 一份），会话那份归档的
 *      latentFile / latentAudioFile 指针【重写】指向会话里的新名字，tmp 那侧的 latent 与旧归档删掉；
 *      写不进会话归档就整批回滚，一个文件都不留半份（否则就是永久孤儿）。
 *   ② 列表：改写成会话行之后，stage / latentAvailable / latentFile 必须按【会话侧那份归档】重算 ——
 *      钉法是造两份互相矛盾的归档（tmp 说 stage 1 + ghost.latent 不在盘，会话说 stage 2 + clip.latent
 *      在盘），行里必须读得到会话那侧的事实。这是本卡唯一能证明「重算真发生」的夹具形状。
 *   ③ 删除：连带删掉归档声明的两路 + stem 两个兜底名 + `<stem>.json`；伴生删不掉只留一行 warn，
 *      不把已经成功的删除翻成 500。
 *   ④ 从会话副本推进二采不回退种子（latent 还在盘 → 路由放行；latent 被清掉 → 422，不静默重跑一采）。
 * 字段名与数量只从真 sidecar 字段读（latentFile / latentAudioFile，lib/runtime.js 的 finalizeVideoRun
 * 就是这两个），所以本套件另有一组源码钉：全仓只有一处字段名表，路由与删除都复用它，不许手搓名字。
 *
 * 现场全部真文件：save/list 用 os.tmpdir() 下的桩根（tmpRoot / sessionsRoot 只喂 LIST+SAVE，
 * 这是 verify-asset-thumbnails 的既有做法）；delete 走【真 TMP_ROOT】下的 verify-* 会话目录，
 * 因为 delete 路由的门禁是 isManaged，没有桩位（verify-assets-save-semantics 钉着 isManaged 计数）。
 * 跑完删干净。跑法：node tests/verify-asset-latent-companions.mjs
 */

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { SESSIONS_ROOT, TMP_ROOT } from "../lib/assets.js";
import { ROUTE_BASE } from "../lib/http.js";
import { artifactSidecarPath, videoSidecarPath } from "../lib/runtime.js";
import {
	LATENT_SIDECAR_FIELDS,
	copyLatentCompanions,
	enrichVideoAssetRow,
	latentSidecarEntries,
	latentSidecarPaths,
	registerAssetRoutes,
	rewriteLatentPointers,
} from "../lib/routes/assets.js";
import { VIDEO_STAGE2_ROUTE_PATH, registerVideoRoutes, stage2LatentIssue } from "../lib/routes/video.js";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const readSrc = (...parts) => readFileSync(join(ROOT, ...parts), "utf8");
const ASSETS_SRC = readSrc("lib", "routes", "assets.js");
const VIDEO_SRC = readSrc("lib", "routes", "video.js");
const CLI_SRC = readSrc("client", "index.js");

const LIST_ROUTE_PATH = `${ROUTE_BASE}/assets`;
const SAVE_ROUTE_PATH = `${ROUTE_BASE}/assets/save`;
const DELETE_ROUTE_PATH = `${ROUTE_BASE}/assets/delete`;

let pass = 0;
const failures = [];
const ok = (msg, cond) => { if (cond === true) pass += 1; else failures.push(msg); };
const eq = (msg, a, b) => ok(`${msg}\n    期望 ${JSON.stringify(b)}\n    实得 ${JSON.stringify(a)}`, JSON.stringify(a) === JSON.stringify(b));
const has = (msg, needle, where) => ok(`${msg}\n    片段里找不到：${needle}`, where.includes(needle));
const notHas = (msg, needle, where) => ok(`${msg}\n    片段里不该有：${needle}`, !where.includes(needle));
const countOf = (src, needle) => (src.split(needle).length - 1);
const section = (title) => console.log(`\n--- ${title} ---`);

const scratchDirs = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), "dsh-latent-companions-")); scratchDirs.push(d); return d; };
const seed = (p, text = "BYTES") => { const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")); if (i > 0) mkdirSync(p.slice(0, i), { recursive: true }); writeFileSync(p, text); return p; };
/** 目录里【有哪些文件】（递归，相对路径排序）——「一个文件都不许多动」只能这样断。 */
const listing = (dir) => {
	const out = [];
	const walk = (d, prefix) => {
		for (const ent of readdirSync(d, { withFileTypes: true })) {
			const rel = prefix === "" ? ent.name : `${prefix}/${ent.name}`;
			if (ent.isDirectory()) walk(join(d, ent.name), rel);
			else out.push(rel);
		}
	};
	if (existsSync(dir)) walk(dir, "");
	return out.sort();
};
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
/** 只看【顶层目录名】：删除不该顺手扩大范围（会话目录与 image/video 子目录都得留着）。 */
const dirNames = (dir) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort() : []);
const stemOf = (p) => p.slice(0, p.length - (p.includes(".") ? p.length - p.lastIndexOf(".") : 0));

const fakeRes = () => {
	const res = { statusCode: 0, headers: null, text: "", json: null, writeHead(code, headers) { res.statusCode = code; res.headers = headers; }, end(chunk) { res.text = String(chunk ?? ""); try { res.json = JSON.parse(res.text); } catch { res.json = null; } } };
	return res;
};
const postReq = (body, path) => ({
	method: "POST",
	url: path,
	headers: { "content-type": "application/json" },
	[Symbol.asyncIterator]: async function* () { yield Buffer.from(typeof body === "string" ? body : JSON.stringify(body)); },
});
const getReq = (url) => ({ method: "GET", url, headers: {}, [Symbol.asyncIterator]: async function* () {} });

const assetRoutes = (options = {}) => {
	const routes = new Map();
	registerAssetRoutes({ effect: (fn) => { fn(); }, get: () => undefined }, { register: (r) => routes.set(`${r.kind} ${r.path}`, r) }, options);
	return routes;
};
const call = async (routes, key, req) => { const res = fakeRes(); await routes.get(key).handler(req, res); return res; };

/* ---- 0. 字段名表只有一份，三条路都复用它（验收⑦：不许手搓字段名）---- */
section("0. 纪律：latent 字段名表只有一处，三条路共用");
eq("字段名表就是 runtime 落盘那两个键", [...LATENT_SIDECAR_FIELDS], ["latentFile", "latentAudioFile"]);
eq("assets.js 里带引号的 latentFile 只出现在字段名表里（别处都是属性访问或复用）", countOf(ASSETS_SRC, '"latentFile"'), 1);
eq("assets.js 里带引号的 latentAudioFile 同样只有一处", countOf(ASSETS_SRC, '"latentAudioFile"'), 1);
ok("字段表被 latentSidecarEntries 用掉（LATENT_SIDECAR_FIELDS 出现 ≥2 次：定义 + 遍历）", countOf(ASSETS_SRC, "LATENT_SIDECAR_FIELDS") >= 2);
ok("保存、删除、列表三条路都走同一个解析器（latentSidecarEntries 在 assets.js 里 ≥4 处引用）", countOf(ASSETS_SRC, "latentSidecarEntries") >= 4);
eq("二采路由不自己拼字段名，也不自己拼 .latent 名字", [countOf(VIDEO_SRC, '"latentFile"'), countOf(VIDEO_SRC, '"latentAudioFile"'), countOf(VIDEO_SRC, '".latent"')], [0, 0, 0]);
ok("二采路由复用 assets.js 的解析器（latentSidecarEntries 在 video.js 里 ≥2 处）", countOf(VIDEO_SRC, "latentSidecarEntries") >= 2);
notHas("无环：assets.js 不 import 二采路由（只允许注释里提到它）", `from "./video.js"`, ASSETS_SRC);
notHas("无环：assets.js 也不 import 二采路由的别的写法", `require("./video.js")`, ASSETS_SRC);
notHas("runtime 的落盘字段名没被改（改了这条整套归档就对不上）", "latentImageFile", readSrc("lib", "runtime.js"));
has("托盘的「保存到会话」仍按 !item.saved 摘掉（不会重复保存出两份伴生件）", "!item.saved", CLI_SRC);
/* 顺序钉：伴生搬运发生在缩略图复制之后、回执之前；列表重算发生在 path 改写之后。 */
const saveAt = (needle) => ASSETS_SRC.indexOf(needle, ASSETS_SRC.indexOf('path: `${ROUTE_BASE}/assets/save`'));
ok("copyLatentCompanions 在 save 路由里、且在 copyThumbForSave 之后（两份件一起走，回执才有 displayPath）", (() => {
	const thumbAt = saveAt("copyThumbForSave(abs, dest)");
	const latentAt = saveAt("copyLatentCompanions(abs, dest");
	const jsonAt = saveAt("sendJson(res, 200");
	return thumbAt > 0 && latentAt > thumbAt && jsonAt > latentAt;
})(), true);
ok("列表的会话侧重算排在 savedSessionSibling 改写【之后】（否则读的还是 tmp 那侧的事实）", (() => {
	const rewriteAt = ASSETS_SRC.indexOf("row.savedFrom = abs;");
	const recomputeAt = ASSETS_SRC.indexOf("enrichVideoAssetRow(row);", rewriteAt);
	return rewriteAt > 0 && recomputeAt > rewriteAt;
})(), true);

/* ---- 1. 纯函数：三形态 + 收口 ---- */
section("1. 纯函数：entries / paths / rewrite");
const AV = { kind: "video", stage: "1", workflow: "minimax-h3-video", latentMode: "av", latentFile: "clip.latent", latentAudioFile: "clip.audio.latent", latentFiles: ["clip.latent", "clip.audio.latent"] };
const PLAIN = { kind: "video", stage: "1", workflow: "fx", latentMode: "plain", latentFile: "clip.latent" };
eq("av 归档声明两路，顺序 latentFile → latentAudioFile", latentSidecarEntries(AV).map((e) => e.field), ["latentFile", "latentAudioFile"]);
eq("plain 归档只声明一路（av/plain 由归档自己说，这里不猜）", latentSidecarEntries(PLAIN).map((e) => e.name), ["clip.latent"]);
eq("没声明 latent 的归档 → 空清单（普通视频/图片/音频就是这一路）", latentSidecarEntries({ kind: "video", stage: "1" }), []);
eq("空串与非字符串的声明一律不认", latentSidecarEntries({ latentFile: "", latentAudioFile: 42 }), []);
eq("声明里带路径也只收成 basename（会话与 tmp 各自按自己那侧解析）", latentSidecarEntries({ latentFile: "some/dir/x.latent" }), [{ field: "latentFile", name: "x.latent" }]);
eq("两路声明成同一个名字（大小写不同也算）→ 去重成一路", latentSidecarEntries({ latentFile: "a.latent", latentAudioFile: "A.LATENT" }).length, 1);
eq("非对象一律空清单", [latentSidecarEntries(null), latentSidecarEntries(["clip.latent"])], [[], []]);
eq("latentSidecarPaths 按【产物所在目录】解析，绝不跨目录指", (() => { const e = latentSidecarPaths(PLAIN, "C:/store/tmp/s-1/video/clip.mp4")[0]; return [e.field, e.name, String(e.path).replace(/\\/g, "/")]; })(), ["latentFile", "clip.latent", "C:/store/tmp/s-1/video/clip.latent"]);
eq("rewriteLatentPointers 只改声明过的字段：av 两路都改到新名字", (() => {
	const next = rewriteLatentPointers(AV, { latentFile: "clip-2.latent", latentAudioFile: "clip-2.audio.latent" });
	return [next.latentFile, next.latentAudioFile, next.latentFiles];
})(), ["clip-2.latent", "clip-2.audio.latent", ["clip-2.latent", "clip-2.audio.latent"]]);
eq("rewriteLatentPointers 其余字段一字不动（seed/stage/prompt/workflow 都是原值）", (() => {
	const next = rewriteLatentPointers({ ...AV, seed: 1234, prompt: "跑一次", steps: 30 }, { latentFile: "clip-2.latent", latentAudioFile: "clip-2.audio.latent" });
	return [next.seed, next.prompt, next.steps, next.stage, next.workflow, next.latentMode];
})(), [1234, "跑一次", 30, "1", "minimax-h3-video", "av"]);
eq("plain 只有 latentFile 时不动 latentAudioFile 这个键（不凭空多一个键）", "latentAudioFile" in rewriteLatentPointers(PLAIN, { latentFile: "clip-2.latent", latentAudioFile: "clip-2.audio.latent" }), false);
eq("归档没有 latentFiles 清单键时不凭空造（0.2.1 之前的旧归档保持原样）", "latentFiles" in rewriteLatentPointers(PLAIN, { latentFile: "clip-2.latent" }), false);

/* ---- 2. copyLatentCompanions：av / plain / 撞名 / 落空 / 回滚 ---- */
section("2. copyLatentCompanions：搬哪些、改哪些、删哪些");
const scene = ({ sidecar, latents, noArchive = false } = {}) => {
	const root = mk();
	const tmpDir = join(root, "tmp", "s-1", "video");
	const sesDir = join(root, "sessions", "s-1", "video");
	mkdirSync(tmpDir, { recursive: true });
	mkdirSync(sesDir, { recursive: true });
	const sourceVideo = join(tmpDir, "clip.mp4");
	seed(sourceVideo, "MP4-BYTES");
	if (!noArchive) seed(artifactSidecarPath(sourceVideo), JSON.stringify(sidecar));
	for (const name of latents ?? []) seed(join(tmpDir, name), `LATENT:${name}`);
	return { root, tmpDir, sesDir, sourceVideo };
};
{
	const s = scene({ sidecar: AV, latents: ["clip.latent", "clip.audio.latent"] });
	const dest = join(s.sesDir, "clip.mp4");
	copyFileSync(s.sourceVideo, dest);
	const r = copyLatentCompanions(s.sourceVideo, dest, { log: { warn: () => {} } });
	eq("av：两路都搬走（返回的就是会话里的新名字）", r.copied, ["clip.latent", "clip.audio.latent"]);
	eq("av：没有缺件", r.missing, []);
	ok("av：skipped=null", r.skipped === null);
	eq("会话目录里的文件（视频 + 两份 latent + 会话自己那份归档）", listing(s.sesDir), ["clip.audio.latent", "clip.json", "clip.latent", "clip.mp4"]);
	eq("tmp 那侧只剩视频原件：latent 原件与旧归档都搬走（列表因此只能读会话那侧）", listing(s.tmpDir), ["clip.mp4"]);
	eq("会话那份归档的指针重写指向会话里的名字", (() => { const j = readJson(join(s.sesDir, "clip.json")); return [j.latentFile, j.latentAudioFile, j.latentFiles]; })(), ["clip.latent", "clip.audio.latent", ["clip.latent", "clip.audio.latent"]]);
	eq("会话那份归档仍然是【同一支视频】的归档（stem 与 kind/stage/workflow 都对得上）", (() => { const j = readJson(join(s.sesDir, "clip.json")); return [j.kind, j.stage, j.workflow, j.latentMode]; })(), ["video", "1", "minimax-h3-video", "av"]);
	ok("会话归档就写在 videoSidecarPath(会话副本) 上（二采路由按这一行自己的路径读得到）", existsSync(videoSidecarPath(dest)));
}
{
	const s = scene({ sidecar: PLAIN, latents: ["clip.latent"] });
	const dest = join(s.sesDir, "clip-2.mp4"); // 会话里撞名 → 落点 -2，latent 跟着新 stem 走
	copyFileSync(s.sourceVideo, dest);
	const r = copyLatentCompanions(s.sourceVideo, dest, { log: { warn: () => {} } });
	eq("plain + 撞名：只搬一路，名字跟着会话的 -2 走（两份不抢同一个名字）", r.copied, ["clip-2.latent"]);
	eq("plain + 撞名：会话目录里的东西", listing(s.sesDir), ["clip-2.json", "clip-2.latent", "clip-2.mp4"]);
	eq("plain + 撞名：归档里的 latentFile 指向 clip-2.latent", readJson(join(s.sesDir, "clip-2.json")).latentFile, "clip-2.latent");
	eq("plain：没有 latentAudioFile 键（av 的第二路只在归档声明时才有）", "latentAudioFile" in readJson(join(s.sesDir, "clip-2.json")), false);
}
{
	const s = scene({ sidecar: { kind: "video", stage: "1", workflow: "fx" }, latents: [] });
	const dest = join(s.sesDir, "clip.mp4");
	copyFileSync(s.sourceVideo, dest);
	const before = listing(s.tmpDir);
	const r = copyLatentCompanions(s.sourceVideo, dest, { log: { warn: () => {} } });
	eq("归档没声明 latent → skipped 点名原因", r.skipped, "归档没写 latentFile / latentAudioFile：这次一采没留潜空间，没有伴生件可搬");
	eq("没声明 → 一个 latent 都不搬", [r.copied, r.missing], [[], []]);
	eq("验收⑥：无 latent 的普通视频，tmp 那侧的文件与保存前逐字一致（归档都留在原地）", listing(s.tmpDir), before);
	eq("会话那侧只有视频自己（不多造归档）", listing(s.sesDir), ["clip.mp4"]);
}
{
	const s = scene({ noArchive: true, latents: [] });
	const dest = join(s.sesDir, "clip.mp4");
	copyFileSync(s.sourceVideo, dest);
	const r = copyLatentCompanions(s.sourceVideo, dest, { log: { warn: () => {} } });
	ok("旁边没有归档 → skipped 点名（旧会话副本/旧产物的形态）", typeof r.skipped === "string" && r.skipped.includes("没有归档"));
	eq("没有归档 → 不造任何文件", [r.copied, listing(s.sesDir)], [[], ["clip.mp4"]]);
}
{
	const s = scene({ sidecar: AV, latents: ["clip.latent"] }); // 归档声明两路，盘上只有画半
	const dest = join(s.sesDir, "clip.mp4");
	copyFileSync(s.sourceVideo, dest);
	const r = copyLatentCompanions(s.sourceVideo, dest, { log: { warn: () => {} } });
	eq("声明了但盘上没有 → 记进 missing，不搬不造空文件", [r.copied, r.missing], [["clip.latent"], ["clip.audio.latent"]]);
	eq("缺件不算失败（视频本身已复制成功）：会话侧只有画半 + 归档", listing(s.sesDir), ["clip.json", "clip.latent", "clip.mp4"]);
	const j = readJson(join(s.sesDir, "clip.json"));
	eq("会话归档仍按声明写全（那份缺的指针留在归档里）→ 二采路由据此回 422，不假装能跳过一采", [stage2LatentIssue(j, s.sesDir)?.status, j.latentAudioFile], [422, "clip.audio.latent"]);
}
{
	const s = scene({ sidecar: AV, latents: ["clip.latent", "clip.audio.latent"] });
	const dest = join(s.sesDir, "clip.mp4");
	copyFileSync(s.sourceVideo, dest);
	// 会话侧归档位置被一个【同名目录】占住 → writeFileSync 必失败，正好测回滚。
	mkdirSync(artifactSidecarPath(dest), { recursive: true });
	const beforeTmp = listing(s.tmpDir);
	const r = copyLatentCompanions(s.sourceVideo, dest, { log: { warn: () => {} } });
	ok("会话侧归档写不出去 → skipped 点名「不造半份副本」", typeof r.skipped === "string" && r.skipped.includes("不造半份副本"));
	eq("回滚：会话里一份 latent 都不留（没有指向它们的归档，留下就是永久孤儿）", listing(s.sesDir), ["clip.mp4"]);
	eq("回滚：tmp 那侧的 latent 与旧归档原样不动（重试一次保存就能补全）", listing(s.tmpDir), beforeTmp);
	ok("tmp 的 latent 原件还在（两份都在，才算「没动」）", existsSync(join(s.tmpDir, "clip.latent")) && existsSync(join(s.tmpDir, "clip.audio.latent")));
}

/* ---- 3. POST /comfyui/assets/save：真路由，桩根 ---- */
section("3. save 路由：伴生件跟着视频走，payload 只多一个 additive 键");
{
	const root = mk();
	const tmpRoot = join(root, "tmp");
	const sessionsRoot = join(root, "sessions");
	const routes = assetRoutes({ tmpRoot, sessionsRoot });
	const sid = "s-1";
	const tmpVideo = seed(join(tmpRoot, sid, "video", "clip.mp4"), "MP4-BYTES");
	seed(join(tmpRoot, sid, "video", "clip.json"), JSON.stringify({ ...AV, seed: 7, prompt: "跑一次" }));
	seed(join(tmpRoot, sid, "video", "clip.latent"), "LATENT-VIDEO");
	seed(join(tmpRoot, sid, "video", "clip.audio.latent"), "LATENT-AUDIO");
	const res = await call(routes, `exact ${SAVE_ROUTE_PATH}`, postReq({ path: tmpVideo, sessionId: sid }, SAVE_ROUTE_PATH));
	eq("av 一采保存 → 200", res.statusCode, 200);
	const sesVideo = join(sessionsRoot, sid, "video", "clip.mp4");
	eq("payload.path 就是会话副本（0.7.1 的语义没动）", resolve(res.json?.path ?? ""), resolve(sesVideo));
	eq("payload 多出来的只有 additive 键 latents（不许再塞别的键）", Object.keys(res.json ?? {}).sort(), ["latents", "path"]);
	eq("latents 就是会话里那两份的绝对路径", (res.json?.latents ?? []).map((p) => resolve(p)), [join(sesVideo.slice(0, -4) + ".latent"), join(sesVideo.slice(0, -4) + ".audio.latent")].map((p) => resolve(p)));
	eq("会话目录里的东西（视频 + 两路 latent + 会话自己那份归档）", listing(join(sessionsRoot, sid)), ["video/clip.audio.latent", "video/clip.json", "video/clip.latent", "video/clip.mp4"]);
	eq("tmp 那侧只剩视频原件（latent 与旧归档都搬走 ⇒ 列表那一行只能读会话侧，正是需求①要的状态）", listing(join(tmpRoot, sid)), ["video/clip.mp4"]);
	eq("会话归档的 latent 指针指向会话里的名字", (() => { const j = readJson(join(sessionsRoot, sid, "video", "clip.json")); return [j.latentFile, j.latentAudioFile]; })(), ["clip.latent", "clip.audio.latent"]);
	eq("会话归档的 meta 事实没丢（seed/prompt/stage 还在，卡片与回溯都靠它）", (() => { const j = readJson(join(sessionsRoot, sid, "video", "clip.json")); return [j.seed, j.prompt, j.stage]; })(), [7, "跑一次", "1"]);
	// 再保存一次（会话里已有一份同名）→ 撞名 -2，伴生件跟着 -2 走，不会互相覆盖。
	// 再保存一次同名产物（模拟「多次抽卡后同一名字的第二支」）：落点 -2，伴生件跟着 -2 的 stem 走。
	// 注意必须先重新造一份【带归档与 latent】的 tmp 视频 —— 上一次保存已经把 tmp 那侧的归档与
	// latent 搬走了，拿同一支再保存只会得到 skipped，测不到撞名。
	const tmpVideo2 = seed(join(tmpRoot, sid, "video", "clip.mp4"), "MP4-BYTES-2");
	seed(join(tmpRoot, sid, "video", "clip.json"), JSON.stringify({ ...AV, prompt: "第二次" }));
	seed(join(tmpRoot, sid, "video", "clip.latent"), "LATENT-VIDEO-2");
	seed(join(tmpRoot, sid, "video", "clip.audio.latent"), "LATENT-AUDIO-2");
	const again = await call(routes, `exact ${SAVE_ROUTE_PATH}`, postReq({ path: tmpVideo2, sessionId: sid }, SAVE_ROUTE_PATH));
	eq("重复保存（会话里已有同名）→ 200，落点走撞名规则（不覆盖已有副本）", resolve(again.json?.path ?? ""), resolve(join(sessionsRoot, sid, "video", "clip-1.mp4")));
	eq("重复保存的 latents 跟着撞名后的 stem 走（两份不抢同一个名字）", (again.json?.latents ?? []).map((p) => p.split(/[\\/]/).pop()).sort(), ["clip-1.audio.latent", "clip-1.latent"]);
	eq("会话目录里两批互不覆盖", listing(join(sessionsRoot, sid)), [
		"video/clip-1.audio.latent",
		"video/clip-1.json",
		"video/clip-1.latent",
		"video/clip-1.mp4",
		"video/clip.audio.latent",
		"video/clip.json",
		"video/clip.latent",
		"video/clip.mp4",
	]);
	eq("第一次保存的会话副本内容没被第二次覆盖（字节还是第一份）", readFileSync(join(sessionsRoot, sid, "video", "clip.mp4"), "utf8"), "MP4-BYTES");
	// 归档与 latent 都不在 tmp 那侧时（刚保存完的状态）再点一次：payload 只多 path，不造空副本。
	rmSync(join(tmpRoot, sid, "video", "clip.latent"), { force: true });
	const third = await call(routes, `exact ${SAVE_ROUTE_PATH}`, postReq({ path: join(tmpRoot, sid, "video", "clip.mp4"), sessionId: sid }, SAVE_ROUTE_PATH));
	eq("tmp 那侧已经没有归档 → 保存仍成功，payload 与 0.8.0 一致（没有 latents 键）", [third.statusCode, Object.keys(third.json ?? {})], [200, ["path"]]);
}
{
	// 验收⑥：没有 latent 的普通视频 / 图片 / 音频，保存与 0.8.0 逐字一致。
	const root = mk();
	const tmpRoot = join(root, "tmp");
	const sessionsRoot = join(root, "sessions");
	const routes = assetRoutes({ tmpRoot, sessionsRoot });
	const sid = "s-2";
	const plainVideo = seed(join(tmpRoot, sid, "video", "plain.mp4"), "MP4-BYTES");
	seed(join(tmpRoot, sid, "video", "plain.json"), JSON.stringify({ kind: "video", stage: "1", workflow: "fx", seed: 3 }));
	const png = seed(join(tmpRoot, sid, "image", "shot.png"), "PNG-BYTES");
	seed(join(tmpRoot, sid, "image", "shot.json"), JSON.stringify({ kind: "image", seed: 9 }));
	const beforeVideo = listing(join(tmpRoot, sid, "video"));
	const beforeImage = listing(join(tmpRoot, sid, "image"));
	const r1 = await call(routes, `exact ${SAVE_ROUTE_PATH}`, postReq({ path: plainVideo, sessionId: sid }, SAVE_ROUTE_PATH));
	eq("普通视频（归档没写 latent）保存 → 200", r1.statusCode, 200);
	eq("payload 与 0.8.0 逐字一致：只有 path，没有 latents 键", Object.keys(r1.json ?? {}), ["path"]);
	eq("普通视频的 tmp 侧文件一个都不许多动（归档也不搬）", listing(join(tmpRoot, sid, "video")), beforeVideo);
	eq("普通视频的会话侧只有视频自己（不造归档）", listing(join(sessionsRoot, sid, "video")), ["plain.mp4"]);
	const r2 = await call(routes, `exact ${SAVE_ROUTE_PATH}`, postReq({ path: png, sessionId: sid }, SAVE_ROUTE_PATH));
	eq("图片保存 → 200 且 payload 只有 path（latent 这条代码路径完全不进）", [r2.statusCode, Object.keys(r2.json ?? {})], [200, ["path"]]);
	eq("图片的 tmp 侧一行未动", listing(join(tmpRoot, sid, "image")), beforeImage);
}

/* ---- 4. GET /comfyui/assets：会话侧归档重算（队长点名要在交卡里说明的夹具钉法）---- */
section("4. list：改写成会话行之后按【会话侧归档】重算 stage / latentAvailable");
{
	const root = mk();
	const tmpRoot = join(root, "tmp");
	const sessionsRoot = join(root, "sessions");
	const routes = assetRoutes({ tmpRoot, sessionsRoot });
	const sid = "s-3";
	/* 探针：两侧归档【故意互相矛盾】。tmp 那侧说 stage 1 + workflow tmp-wf + ghost.latent（盘上没有
	   这份），会话那侧说 stage 2 + workflow session-wf + clip.latent（盘上真有）。行里读得到哪个，
	   就说明按哪侧重算。没有 0.8.1 这段重算，行会是 {stage:1, latentAvailable:false, meta.workflow:
	   "tmp-wf"}（按 tmp 读的事实），而这一行的 path 指向会话副本 —— 卡片与二采路由就会各说各话。 */
	const tmpVideo = seed(join(tmpRoot, sid, "video", "clip.mp4"), "MP4-BYTES");
	seed(join(tmpRoot, sid, "video", "clip.json"), JSON.stringify({ kind: "video", stage: "1", twoPass: true, workflow: "tmp-wf", seed: 111, latentFile: "ghost.latent" }));
	const sesVideo = seed(join(sessionsRoot, sid, "video", "clip.mp4"), "MP4-BYTES");
	seed(join(sessionsRoot, sid, "video", "clip.json"), JSON.stringify({ kind: "video", stage: "2", twoPass: true, workflow: "session-wf", seed: 222, latentFile: "clip.latent" }));
	seed(join(sessionsRoot, sid, "video", "clip.latent"), "LATENT-BYTES");
	const list = await call(routes, `exact ${LIST_ROUTE_PATH}`, getReq(`${LIST_ROUTE_PATH}?scope=session&sessionId=${sid}`));
	eq("列表 → 200", list.statusCode, 200);
	const rows = (list.json?.items ?? []).filter((row) => row.kind === "video");
	eq("tmp 原件与会话副本合成【一行】（0.7.1 需求⑥ 的行为没被这次改动破坏）", rows.length, 1);
	const row = rows[0] ?? {};
	eq("那一行的 path 指向会话副本", resolve(String(row.path ?? "")), resolve(sesVideo));
	eq("那一行是已保存", row.saved, true);
	eq("stage 按【会话侧归档】给 2（按 tmp 那侧读会得到 1 —— 这条就是「重算真发生」的证据）", row.stage, 2);
	eq("latentFile 按会话侧归档给 clip.latent（不是 tmp 那侧的 ghost.latent）", row.latentFile, "clip.latent");
	eq("latentAvailable 按会话那侧的盘上事实给 true", row.latentAvailable, true);
	eq("meta 也按会话侧归档重算（meta.workflow/seed 是会话那侧的值；artifactSidecarMeta 只透出 workflow/seed 这类relay 字段）", [row.meta?.workflow, row.meta?.seed], ["session-wf", 222]);
	ok("size / mtime 仍取 tmp 原件（0.7.1 的 mtime 语义没动：保存不把卡片顶到最前）", typeof row.size === "number" && typeof row.mtime === "number");
	// 会话那侧的 latent 被清掉 → 同一行必须诚实说 false（这就是「保存后被清扫」的真实形态）。
	rmSync(join(sessionsRoot, sid, "video", "clip.latent"), { force: true });
	const list2 = await call(routes, `exact ${LIST_ROUTE_PATH}`, getReq(`${LIST_ROUTE_PATH}?scope=session&sessionId=${sid}`));
	eq("会话侧 latent 没了 → latentAvailable 立刻变 false（不是缓存的旧事实）", (list2.json?.items ?? []).find((r) => r.kind === "video")?.latentAvailable, false);
	// 旧会话副本【没有】归档（0.8.1 之前保存的东西）→ 不重算，但 latentAvailable 按这一行自己收口。
	const legacyTmp = seed(join(tmpRoot, sid, "video", "old.mp4"), "MP4-BYTES");
	seed(join(tmpRoot, sid, "video", "old.json"), JSON.stringify({ kind: "video", stage: "1", twoPass: true, latentFile: "old.latent" }));
	seed(join(tmpRoot, sid, "video", "old.latent"), "LATENT-BYTES");
	seed(join(sessionsRoot, sid, "video", "old.mp4"), "MP4-BYTES"); // 会话那份：没归档、也没 latent
	const list3 = await call(routes, `exact ${LIST_ROUTE_PATH}`, getReq(`${LIST_ROUTE_PATH}?scope=session&sessionId=${sid}`));
	const legacyRow = (list3.json?.items ?? []).find((r) => r.kind === "video" && String(r.path).endsWith("old.mp4")) ?? {};
	eq("旧会话副本没归档 → 这一行的 latentAvailable 收成 false（tmp 那侧的事实不许冒充这一行能跳过一采）", legacyRow.latentAvailable, false);
	eq("同一行仍保留归档声明的 latentFile 名字（名字是已知的，只是这一行旁边没有那份产物）", legacyRow.latentFile, "old.latent");
	// 0.8.0 那批：会话副本旁边有 <stem>.latent 但没归档 → stem 兜底要认。
	seed(join(sessionsRoot, sid, "video", "old2.mp4"), "MP4-BYTES");
	seed(join(sessionsRoot, sid, "video", "old2.latent"), "LATENT-BYTES");
	const list4 = await call(routes, `exact ${LIST_ROUTE_PATH}`, getReq(`${LIST_ROUTE_PATH}?scope=session&sessionId=${sid}`));
	eq("会话副本有 <stem>.latent 但没归档 → stem 兜底给 true（0.8.0 的兜底口径保持）", (list4.json?.items ?? []).find((r) => String(r.path).endsWith("old2.mp4"))?.latentAvailable, true);
}

/* ---- 5. 从会话副本推进二采：不回退种子；latent 被清掉就 422 ---- */
section("5. 保存过的会话副本：二采仍走 latent 通道（不回退种子）");
{
	const root = mk();
	const tmpRoot = join(root, "tmp");
	const sessionsRoot = join(root, "sessions");
	const assetRt = assetRoutes({ tmpRoot, sessionsRoot });
	const sid = "s-4";
	const tmpVideo = seed(join(tmpRoot, sid, "video", "clip.mp4"), "MP4-BYTES");
	seed(join(tmpRoot, sid, "video", "clip.json"), JSON.stringify({ ...AV, prompt: "跑一次" }));
	seed(join(tmpRoot, sid, "video", "clip.latent"), "LATENT-VIDEO");
	seed(join(tmpRoot, sid, "video", "clip.audio.latent"), "LATENT-AUDIO");
	const saved = await call(assetRt, `exact ${SAVE_ROUTE_PATH}`, postReq({ path: tmpVideo, sessionId: sid }, SAVE_ROUTE_PATH));
	const sesVideo = resolve(saved.json.path);
	const stageRoutes = new Map();
	const seen = [];
	registerVideoRoutes({ effect: (fn) => { fn(); }, get: () => undefined }, { register: (r) => stageRoutes.set(`${r.kind} ${r.path}`, r) }, {
		log: { warn: () => {} },
		wfStore: { get: (name) => (name === "minimax-h3-video" ? { name, kind: "video" } : undefined) },
		runStage2: async (args) => { seen.push(args); return { workflow: "minimax-h3-video", stage: 2, files: ["x.mp4"], latentReserve: true, latentMode: "av" }; },
	});
	const stageCall = async (body) => { const res = fakeRes(); await stageRoutes.get(`exact ${VIDEO_STAGE2_ROUTE_PATH}`).handler(postReq(body, VIDEO_STAGE2_ROUTE_PATH), res); return res; };
	const r1 = await stageCall({ sessionId: sid, cwd: root, videoPath: sesVideo });
	eq("保存过的会话副本 → 推进二采 200（latent 伴生件在会话里，所以没退回种子复现）", r1.statusCode, 200);
	eq("执行口拿到的就是【会话副本】那支（不是 tmp 原件）", seen[0]?.videoPath, sesVideo);
	eq("工作流名取自会话那份归档（回溯旧结果靠它，不取当前选中条目）", seen[0]?.workflowName, "minimax-h3-video");
	eq("回执说这次走的是潜空间通道", r1.json?.note, "这次二采是从一采的潜空间起跑的，没有重跑一采。");
	eq("回执里 latentReserve 为 true（客户端不用猜）", r1.json?.latentReserve, true);
	rmSync(join(sessionsRoot, sid, "video", "clip.latent"), { force: true });
	const r2 = await stageCall({ sessionId: sid, cwd: root, videoPath: sesVideo });
	eq("会话侧 latent 被清掉 → 422，不静默退回种子复现", r2.statusCode, 422);
	has("422 点名的正是那份缺的伴生件", "clip.latent", r2.json?.error ?? "");
	eq("422 之后没有第二次提交（提交口只被调过一次）", seen.length, 1);
}

/* ---- 6. POST /comfyui/assets/delete：连带清理（真 TMP_ROOT 下的 verify 会话）---- */
section("6. delete：按声明删两路 + stem 兜底 + 归档；删不掉只 warn");
{
	const session = "verify-asset-latent-companions";
	const scratch = join(TMP_ROOT, session);
	const videoDir = join(scratch, "video");
	const imageDir = join(scratch, "image");
	const reset = () => { rmSync(scratch, { recursive: true, force: true }); mkdirSync(videoDir, { recursive: true }); mkdirSync(imageDir, { recursive: true }); };
	try {
		// 6a. 归档声明两路（av）→ 视频 + 两路 latent + 归档全没。
		reset();
		const mp4 = seed(join(videoDir, "clip.mp4"), "MP4-BYTES");
		seed(join(videoDir, "clip.json"), JSON.stringify(AV));
		seed(join(videoDir, "clip.latent"), "LATENT-VIDEO");
		seed(join(videoDir, "clip.audio.latent"), "LATENT-AUDIO");
		seed(join(videoDir, "clip.png"), "UNRELATED-KEEP"); // 不是伴生件，谁都不该动它
		const routes = assetRoutes();
		const r = await call(routes, `exact ${DELETE_ROUTE_PATH}`, postReq({ path: mp4 }, DELETE_ROUTE_PATH));
		eq("av 视频删除 → 200", r.statusCode, 200);
		eq("会话目录里剩下什么（视频、两路 latent、归档都没了，无关文件留着）", listing(scratch), ["video/clip.png"]);
		ok("视频本体真没了", !existsSync(mp4));
		ok("归档真没了", !existsSync(join(videoDir, "clip.json")));

		// 6b. 归档【没写】latentFile（0.8.0 及更早）→ stem 两个兜底名也要删掉。
		reset();
		const legacy = seed(join(videoDir, "old.mp4"), "MP4-BYTES");
		seed(join(videoDir, "old.json"), JSON.stringify({ kind: "video", stage: "1", twoPass: true }));
		seed(join(videoDir, "old.latent"), "LATENT-BYTES");
		seed(join(videoDir, "old.audio.latent"), "LATENT-AUDIO-BYTES");
		const r2 = await call(routes, `exact ${DELETE_ROUTE_PATH}`, postReq({ path: legacy }, DELETE_ROUTE_PATH));
		eq("旧归档（没写 latentFile）删除 → 200", r2.statusCode, 200);
		eq("stem 兜底把两路都清了（verify-delete-lock 钉的就是这条兜底不能退化）", listing(scratch), []);
		eq("空目录不会被顺手删掉（删除的范围只有那一行声明的东西）", dirNames(scratch), ["image", "video"]);

		// 6c. 归档声明的名字与 stem 不同 → 按声明删（不靠 stem 猜）。
		reset();
		const named = seed(join(videoDir, "keep.mp4"), "MP4-BYTES");
		seed(join(videoDir, "keep.json"), JSON.stringify({ kind: "video", stage: "1", latentFile: "custom-name.latent" }));
		seed(join(videoDir, "custom-name.latent"), "LATENT-BYTES");
		const r3 = await call(routes, `exact ${DELETE_ROUTE_PATH}`, postReq({ path: named }, DELETE_ROUTE_PATH));
		eq("按声明的名字删 → 200", r3.statusCode, 200);
		eq("声明的 custom-name.latent 被删掉（stem 猜不出来，必须读归档）", listing(scratch), []);

		// 6d. 伴生件删不掉（同名目录占位 → rmSync 必失败）→ 200，不 500，留一行 warn。
		reset();
		const locked = seed(join(videoDir, "busy.mp4"), "MP4-BYTES");
		seed(join(videoDir, "busy.json"), JSON.stringify({ kind: "video", stage: "1", latentFile: "busy.latent" }));
		mkdirSync(join(videoDir, "busy.latent"), { recursive: true }); // 目录占住文件名：删它必抛
		const warns = [];
		const realWarn = console.warn;
		console.warn = (...args) => { warns.push(args.join(" ")); };
		let r4;
		try {
			r4 = await call(routes, `exact ${DELETE_ROUTE_PATH}`, postReq({ path: locked }, DELETE_ROUTE_PATH));
		} finally {
			console.warn = realWarn;
		}
		eq("伴生件删不掉 → 仍是 200（不能把已经成功的删除翻成 500）", r4.statusCode, 200);
		ok("视频本体已删（清理失败不影响主文件）", !existsSync(locked));
		ok("伴生件删不掉留下一行 warn，并点名是哪个文件", warns.some((line) => line.includes("busy.latent")), true);
		ok("占位的目录不会被偷偷删掉（rmSync 不带 recursive：不扩大删除范围）", existsSync(join(videoDir, "busy.latent")));

		// 6e. 图片/音频删除不受影响（只连带归档）。
		reset();
		const png = seed(join(imageDir, "shot.png"), "PNG-BYTES");
		seed(join(imageDir, "shot.json"), JSON.stringify({ kind: "image", seed: 9 }));
		const r5 = await call(routes, `exact ${DELETE_ROUTE_PATH}`, postReq({ path: png }, DELETE_ROUTE_PATH));
		eq("图片删除 → 200", r5.statusCode, 200);
		eq("图片只连带自己的归档（latent 那条路根本不进）", listing(scratch), []);
		eq("图片删除也不动空目录（范围只有那一行加它的归档）", dirNames(scratch), ["image", "video"]);
		rmSync(scratch, { recursive: true, force: true });
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/* ---- 7. 富化函数本身：av / plain / 无归档 / 坏归档 ---- */
section("7. enrichVideoAssetRow：三形态 + 坏归档降级");
{
	const root = mk();
	const avVideo = seed(join(root, "av", "clip.mp4"), "MP4-BYTES");
	seed(join(root, "av", "clip.json"), JSON.stringify(AV));
	seed(join(root, "av", "clip.latent"), "LATENT-VIDEO");
	seed(join(root, "av", "clip.audio.latent"), "LATENT-AUDIO");
	const avRow = enrichVideoAssetRow({ kind: "video", path: avVideo });
	eq("av：latentAvailable 只看归档声明的那一路在不在（画半在就是 true）", [avRow.latentAvailable, avRow.latentFile, avRow.stage], [true, "clip.latent", 1]);
	const plainVideo = seed(join(root, "plain", "clip.mp4"), "MP4-BYTES");
	seed(join(root, "plain", "clip.json"), JSON.stringify(PLAIN));
	eq("plain：latent 不在盘 → false（诚实反映盘上事实，不是猜）", enrichVideoAssetRow({ kind: "video", path: plainVideo }).latentAvailable, false);
	const brokenVideo = seed(join(root, "broken", "clip.mp4"), "MP4-BYTES");
	seed(join(root, "broken", "clip.json"), "{ 这不是 JSON");
	const brokenRow = enrichVideoAssetRow({ kind: "video", path: join(root, "broken", "clip.mp4") });
	eq("归档读不动 → 降级成无归档形态（stage 1 / twoPass false），不抛异常", [brokenRow.stage, brokenRow.twoPass], [1, false]);
	eq("没有归档的产物也总有 stage / latentAvailable 两个键（面板不必分支）", (() => { const p = seed(join(root, "none", "clip.mp4")); const r = enrichVideoAssetRow({ kind: "video", path: p }); return [r.stage, typeof r.latentAvailable]; })(), [1, "boolean"]);
}

for (const d of scratchDirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 收尾尽力 */ } }

console.log(`\nverify-asset-latent-companions: ${pass} assertions, ${failures.length} failed`);
if (failures.length > 0) {
	for (const f of failures) console.log(`  ✗ ${f}`);
	process.exitCode = 1;
}
