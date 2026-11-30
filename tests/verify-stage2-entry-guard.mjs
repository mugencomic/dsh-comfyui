/* verify-stage2-entry-guard.mjs — 0.8.1 需求①（t10）：禁止对二采结果再推进一次二采。
 *
 * 这条需求真正要防的是【两个入口各说各话】：画廊还挂着「二采」按钮，服务端却把这次推进拒了
 * （或者反过来：按钮摘了、路由还接活）。所以本套件的核心不是数几个按钮，而是
 *   ① 服务端与客户端用的是【同一把尺】判「这支已经是二采结果」—— 客户端那段纯判定被真的求值出来，
 *      跟服务端的 sidecarStageIsTwo 逐项对表，两边不一致就是红；
 *   ② 路由对 stage=2 的来源视频一律 409 中文，并且【在登记执行之前】就返回 —— 插件唯一的执行入口
 *      是 index.js 注入的 runStage2，它一次都没被调，就等于一个 /prompt 都没发（零提交）；
 *   ③ 一采（stage "1"/缺失/未知）照样能推进，别把闸门焊死在错误的一侧。
 * 跑法：node tests/verify-stage2-entry-guard.mjs（不连 ComfyUI，不跑真 GPU）。
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	VIDEO_STAGE2_ROUTE_PATH,
	readVideoStage2Sidecar,
	registerVideoRoutes,
	sidecarPromisesLatent,
	sidecarStageIsTwo,
	stage2LatentIssue,
	stage2SidecarIssue,
} from "../lib/routes/video.js";
import { enrichVideoAssetRow } from "../lib/routes/assets.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const clientSrc = await (await import("node:fs/promises")).readFile(join(here, "..", "client", "index.js"), "utf8");
const videoRouteSrc = await (await import("node:fs/promises")).readFile(join(here, "..", "lib", "routes", "video.js"), "utf8");

let pass = 0;
const failures = [];
/* ok 两种参数顺序都认（条件为字符串时永远是 bug，不会误判通过）。 */
const ok = (a, b) => {
	const swapped = typeof a === "string";
	const cond = swapped ? b : a;
	const msg = swapped ? a : String(b);
	if (cond === true) pass += 1;
	else failures.push(msg);
};
const eq = (msg, a, b) => ok(JSON.stringify(a) === JSON.stringify(b), `${msg}\n    期望 ${JSON.stringify(b)}\n    实得 ${JSON.stringify(a)}`);
const has = (msg, needle, where) => ok(where.includes(needle), `${msg}\n    片段里找不到：${needle}`);
const notHas = (msg, needle, where) => ok(!where.includes(needle), `${msg}\n    片段里不该有：${needle}`);
const section = (title) => console.log(`\n--- ${title} ---`);

const scratch = mkdtempSync(join(tmpdir(), "dsh-verify-stage2-guard-"));
const track = [];
const cleanup = [];
const seed = (p, text = "BYTES") => {
	mkdirSync(p.slice(0, p.lastIndexOf("/")), { recursive: true });
	writeFileSync(p, text);
	track.push(p);
	return p;
};
const dir = (p) => {
	mkdirSync(p, { recursive: true });
	cleanup.push(p);
	return p;
};

/* ---- 0. 客户端纯判定：把那段真代码求值出来，不许手抄副本 ---- */
section("0. 客户端那段纯判定（求值，不是抄一份）");
const PM_START = "/* ---- 0.3.0 live-draw helpers";
const PM_END = "/* ---- /live-draw helpers ---- */";
const pStart = clientSrc.indexOf(PM_START);
const pEnd = clientSrc.indexOf(PM_END, pStart + PM_START.length);
ok("客户端纯函数段的两个锚点都在（锚点漂了这条套件就白跑）", pStart > 0 && pEnd > pStart);
const pureCode = clientSrc.slice(pStart, pEnd).replace(/\/\*[\s\S]*?\*\//g, "");
const client = new Function(`${pureCode}
	return { stage2ButtonVisible, STAGE2_BUTTON_LABEL, STAGE2_BUTTON_TITLE, STAGE2_RUN_ROUTE, stage2RunBodyOf };`)();

/* ---- 1. 同一把尺：客户端隐藏 与 服务端拒绝 必须逐项一致 ---- */
section("1. 判据一致性（裁定 B：String(stage).trim() === \"2\"）");
// 真机归档里 stage 是【字符串】"1"/"2"（lib/runtime.js 的 finalizeVideoRun），画廊行透传出来可能是数字，
// 手工/旧归档可能带空格。两边都必须认这些形态。
const STAGE_CASES = [
	{ stage: "2", two: true, why: "runtime 真实落盘形态" },
	{ stage: 2, two: true, why: "画廊行透传的数字形态" },
	{ stage: " 2 ", two: true, why: "脏空格也要认，否则按钮与路由错位" },
	{ stage: "1", two: false, why: "一采（runtime 真实形态）" },
	{ stage: 1, two: false, why: "一采的数字形态" },
	{ stage: undefined, two: false, why: "临时条目 / 列表请求失败 ⇒ 未知，默认放行" },
	{ stage: null, two: false, why: "null 也算未知" },
	{ stage: "", two: false, why: "空串不是二采" },
	{ stage: "stage2", two: false, why: "名字里带 2 不算 stage 2" },
	{ stage: 2.5, two: false, why: "2.5 不是 2" },
];
for (const c of STAGE_CASES) {
	eq(`sidecarStageIsTwo(${JSON.stringify(c.stage)})（${c.why}）`, sidecarStageIsTwo({ stage: c.stage }), c.two);
	// 客户端那颗按钮的可见性必须是服务端判据的【反面】，这就是「同一把尺」的可执行定义。
	eq(`客户端 stage2ButtonVisible("video", ${JSON.stringify(c.stage)}) 与服务端相反（${c.why}）`, client.stage2ButtonVisible("video", c.stage), !c.two);
}
eq("非视频（图片/音频）永远不出二采按钮，跟 stage 无关", [client.stage2ButtonVisible("image", 1), client.stage2ButtonVisible("audio", "2")], [false, false]);
notHas("客户端不再用旧的严格等值判据（stage === 1 那把尺已废）", "(stage === undefined || stage === null || stage === 1)", clientSrc);
notHas("服务端不再用旧的严格等值判据（sidecar.stage === 2 那把尺已废）", "sidecar.stage === 2", videoRouteSrc);
has("服务端判据就是 String(stage).trim() === \"2\"", 'String(sidecar?.stage ?? "").trim() === "2"', videoRouteSrc);
has("客户端判据就是 String(stage).trim() !== \"2\"", 'String(stage ?? "").trim() !== "2"', clientSrc);
eq("画廊行（列表接口）的 stage 判据也是同一把尺：字符串 \"2\" 归一成数字 2", (() => {
	const p = seed(join(scratch, "rowstr", "clip.mp4"));
	seed(join(scratch, "rowstr", "clip.json"), JSON.stringify({ kind: "video", stage: "2", twoPass: true }));
	const row = { kind: "video", path: p };
	enrichVideoAssetRow(row);
	return row.stage;
})(), 2);
eq("画廊行对数字 2 同样归一（旧归档给数字时不会漏）", (() => {
	const p = seed(join(scratch, "rownum", "clip.mp4"));
	seed(join(scratch, "rownum", "clip.json"), JSON.stringify({ kind: "video", stage: 2 }));
	const row = { kind: "video", path: p };
	enrichVideoAssetRow(row);
	return row.stage;
})(), 2);
eq("画廊行对一采字符串 \"1\" 给 stage=1（按钮照常挂着）", (() => {
	const p = seed(join(scratch, "rowone", "clip.mp4"));
	seed(join(scratch, "rowone", "clip.json"), JSON.stringify({ kind: "video", stage: "1", twoPass: true }));
	const row = { kind: "video", path: p };
	enrichVideoAssetRow(row);
	return row.stage;
})(), 1);
eq("画廊行对没有归档的产物给 stage=1（未知不拦）", (() => {
	const p = seed(join(scratch, "rownone", "clip.mp4"));
	const row = { kind: "video", path: p };
	enrichVideoAssetRow(row);
	return row.stage;
})(), 1);

/* ---- 2. 路由：stage=2 一律 409 中文 + 零提交 ---- */
section("2. POST /comfyui/video/stage2 对二采结果：409 + 零提交");
const routes = /* @__PURE__ */ new Map();
let submissions = 0;
const runStage2 = async (args) => {
	submissions += 1;
	return { workflow: "minimax-h3-video", promptId: "p-1", promptIds: ["p-1"], files: ["x.mp4"], seeds: [1], latentReserve: true, latentMode: "av" };
};
const wfStore = { get: (name) => (name === "minimax-h3-video" ? { name, kind: "video" } : undefined) };
registerVideoRoutes({ effect: (fn) => { fn(); }, get: () => undefined }, { register: (r) => routes.set(`${r.kind} ${r.path}`, r) }, {
	log: { warn: () => {}, info: () => {}, error: () => {} },
	wfStore,
	runStage2,
});
const handler = routes.get(`exact ${VIDEO_STAGE2_ROUTE_PATH}`);
ok(`路由注册在 exact ${VIDEO_STAGE2_ROUTE_PATH} 上`, typeof handler?.handler === "function");

const postReq = (body) => ({
	method: "POST",
	url: VIDEO_STAGE2_ROUTE_PATH,
	headers: { "content-type": "application/json" },
	[Symbol.asyncIterator]: async function* () { yield Buffer.from(JSON.stringify(body)); },
});
const fakeRes = () => {
	const res = { statusCode: 0, headers: null, text: "", json: null, writeHead(code, headers) { res.statusCode = code; res.headers = headers; }, end(chunk) { res.text = String(chunk ?? ""); try { res.json = JSON.parse(res.text); } catch { res.json = null; } } };
	return res;
};
const post = async (body) => { const res = fakeRes(); await handler.handler(postReq(body), res); return res; };

/** 造一支视频 + 归档；归档里的 stage 由参数决定，latent 两路默认【真的写在盘上】。
 *  注意：这里用 null 表示「这个键根本不写」——写 undefined 会被解构默认值吃掉（踩过），
 *  那样夹具就成了「声明了 latentFile 且文件在盘」，422 那条永远不会触发。
 *  writeLatents=false 用来造「归档声明了、文件却被清了」这种承诺落空的形态。 */
const fixture = (name, { stage, latentReserve = true, latentFile = "clip.latent", latentAudioFile = "clip.audio.latent", writeLatents = true, extra = {} } = {}) => {
	const d = dir(join(scratch, name));
	const videoPath = join(d, "clip.mp4");
	seed(videoPath, "MP4-BYTES");
	const sidecar = { kind: "video", workflow: "minimax-h3-video", twoPass: true, ...extra };
	if (stage !== null) sidecar.stage = stage; // null = 这个键根本不写（0.7.x 旧归档就是这个形态）
	if (latentReserve !== null) sidecar.latentReserve = latentReserve;
	if (latentFile !== null) sidecar.latentFile = latentFile;
	if (latentAudioFile !== null) sidecar.latentAudioFile = latentAudioFile;
	seed(join(d, "clip.json"), JSON.stringify(sidecar));
	if (writeLatents && latentFile !== null) seed(join(d, latentFile), "LATENT-VIDEO");
	if (writeLatents && latentAudioFile !== null) seed(join(d, latentAudioFile), "LATENT-AUDIO");
	return { dir: d, videoPath };
};

// 目录名不能用 JSON.stringify(stage)——" 2 " 里带引号，Windows 建不出来（套件自己会炸，不是实现的错）。
const REJECT_STAGES = ["2", 2, " 2 "];
for (let i = 0; i < REJECT_STAGES.length; i += 1) {
	const stage = REJECT_STAGES[i];
	const f = fixture(`stage2-reject-${i}`, { stage });
	const res = await post({ sessionId: "s-1", cwd: f.dir, videoPath: f.videoPath });
	eq(`归档 stage=${JSON.stringify(stage)} → 409（冲突：再推一次没有意义，重试也不改变结果）`, res.statusCode, 409);
	has(`归档 stage=${JSON.stringify(stage)} 的中文点名「已是二采结果」`, "该视频已是二采结果", res.json?.error ?? "");
	ok(`归档 stage=${JSON.stringify(stage)} 的回执没冒充成功（不写 ok:true，也不塞 runId/promptId）`, res.json?.ok !== true);
	eq(`归档 stage=${JSON.stringify(stage)} → 执行入口一次都没调（零提交，等于没发 /prompt）`, submissions, 0);
	notHas(`归档 stage=${JSON.stringify(stage)} 的回执里不许塞 runId 之类的成功字段`, "promptId", res.text);
}

/* 409 之前也不许登记 inFlight —— 否则一支坏视频会把整个会话卡住。 */
const busyVideo = fixture("stage2-busy-check", { stage: "2" });
await post({ sessionId: "s-both", cwd: busyVideo.dir, videoPath: busyVideo.videoPath });
const after = await post({ sessionId: "s-both", cwd: busyVideo.dir, videoPath: fixture("stage2-after-busy", { stage: "1" }).videoPath });
eq("被拒的二采不会在会话里留下在跑登记（同一会话随后推别的一采照样受理）", after.statusCode, 200);
eq("这次确实提交了一次（闸门只拦该拦的）", submissions, 1);

/* ---- 3. 一采仍可推进（闸门没焊死在错误的一侧）---- */
section("3. 一采（stage \"1\" / 缺失 / 未知）仍可推进二采");
const onePass = fixture("stage1", { stage: "1" });
const r1 = await post({ sessionId: "s-2", cwd: onePass.dir, videoPath: onePass.videoPath });
eq("一采归档（stage \"1\"）→ 200", r1.statusCode, 200);
eq("回执带 stage（这次跑出来的是第几段：推进二采产出的就是二采）", r1.json?.stage, 2);
const legacy = fixture("stage-legacy", { stage: null, latentReserve: null, latentFile: null, latentAudioFile: null });
const r2 = await post({ sessionId: "s-3", cwd: legacy.dir, videoPath: legacy.videoPath });
eq("旧归档没写 stage → 不算二采，放行（0.7.x 落的东西不能被误判）", r2.statusCode, 200);
const numericOne = fixture("stage1-num", { stage: 1, latentAudioFile: null }); // plain 形态：只有一份 latent
const r3 = await post({ sessionId: "s-4", cwd: numericOne.dir, videoPath: numericOne.videoPath });
eq("plain 一采（只有一份 latent，数字 stage 1）→ 200", r3.statusCode, 200);

/* ---- 4. 422（裁定 A）：承诺过 latent 却不在盘上 → 路由自己拒，零提交 ---- */
section("4. 裁定 A：承诺过潜空间产物、文件却不在盘上 → 422 + 零提交");
const promised = fixture("promised-missing", { stage: "1", latentFile: "clip.latent", latentAudioFile: "clip.audio.latent" });
rmSync(join(promised.dir, "clip.audio.latent"), { force: true }); // 只留画半，av 的音半被谁清了
const before422a = submissions;
const r4 = await post({ sessionId: "s-5", cwd: promised.dir, videoPath: promised.videoPath });
eq("av 承诺两路、缺一半 → 422（请求本身合法，只是它声称能跳过一采已经不成立）", r4.statusCode, 422);
has("422 的中文点名缺哪一份", "clip.audio.latent", r4.json?.error ?? "");
has("422 的中文给出下一步（重新一采）", "请重新一采后再推进二采", r4.json?.error ?? "");
eq("422 也是零提交（判定发生在登记在跑之前）", submissions - before422a, 0);

const hollow = fixture("promised-hollow", { stage: "1", latentReserve: true, latentFile: null, latentAudioFile: null });
const before422b = submissions;
const r5 = await post({ sessionId: "s-6", cwd: hollow.dir, videoPath: hollow.videoPath });
eq("归档写 latentReserve:true 却没写 latentFile → 422", r5.statusCode, 422);
has("这条 422 点名 latentReserve/latentFile 的自相矛盾", "latentReserve", r5.json?.error ?? "");
eq("仍然零提交（latentReserve 空壳也算承诺）", submissions - before422b, 0);

// 没承诺过 = 合法降级：放行 200，由 runtime 走 path B 并给 latentWarn（验收③要求这条一直有人看守）。
const unpromised = fixture("unpromised", { stage: "1", latentReserve: false, latentFile: null, latentAudioFile: null });
const beforePathB = submissions;
const r6 = await post({ sessionId: "s-7", cwd: unpromised.dir, videoPath: unpromised.videoPath });
eq("归档没承诺 latent → 200 放行（按同一噪波重跑一采是合法降级，不是错误）", r6.statusCode, 200);
eq("没承诺的那条真走了一次提交（path B 不是无人看守的死角）", submissions - beforePathB, 1);

/* 纯函数层：三态各自明确，不猜。 */
eq("stage2LatentIssue：没承诺 → null", stage2LatentIssue({ stage: "1" }, scratch), null);
eq("sidecarPromisesLatent：latentReserve:true 算承诺", sidecarPromisesLatent({ latentReserve: true }), true);
eq("sidecarPromisesLatent：只写 latentFile 也算承诺（旧归档没 latentReserve 键）", sidecarPromisesLatent({ latentFile: "clip.latent" }), true);
eq("sidecarPromisesLatent：latentReserve:false + 没声明 → 不算承诺", sidecarPromisesLatent({ latentReserve: false }), false);
const probe = fixture("probe-dir", { stage: "1" });
eq("stage2LatentIssue：两份都在盘 → null", stage2LatentIssue({ latentReserve: true, latentFile: "clip.latent", latentAudioFile: "clip.audio.latent" }, probe.dir), null);
eq("stage2LatentIssue：路径按【归档自己所在目录】解析（不是当前工作目录）", stage2LatentIssue({ latentFile: "clip.latent" }, join(scratch, "definitely-not-here")), { status: 422, error: "该一采结果的潜空间产物（clip.latent）已不存在，无法跳过一采；请重新一采后再推进二采" });

/* 顺序钉：422/409 都发生在登记在跑之前 ⇒ 「零提交」是结构保证，不是巧合。 */
const setAt = videoRouteSrc.indexOf("inFlight.set(");
const issueAt = videoRouteSrc.indexOf("if (issue !== null)");
const latentIssueAt = videoRouteSrc.indexOf("if (latentIssue !== null)");
ok("handler 里 issue / latentIssue 两道判定都在 inFlight.set( 之前（拒绝时不登记、不执行）", issueAt > 0 && latentIssueAt > 0 && issueAt < setAt && latentIssueAt < setAt);
notHas("路由自己不碰 ComfyUI 的提交口（唯一的执行入口是注入的 runStage2）", "/prompt", videoRouteSrc);
notHas("路由里没有第二处 HTTP 客户端（不可能绕过 runStage2 提交任务）", "globalThis.fetch", videoRouteSrc);
notHas("路由里没有 markReplayExec（直跑不冒充重抽，进度才不会被面板过滤）", "markReplayExec(", videoRouteSrc);

/* ---- 5. 归档读取本身：没有归档就给可操作的中文（不是光秃秃 404）---- */
section("5. 归档缺失的中文必须能指路");
const orphan = dir(join(scratch, "orphan"));
const orphanVideo = seed(join(orphan, "clip.mp4"), "MP4-BYTES");
const read = await readVideoStage2Sidecar(orphanVideo);
ok("读不出归档时 error 非空", typeof read.error === "string" && read.error !== "");
has("点名「旁边没有一采归档」", "旁边没有一采归档", read.error);
has("指路：旧会话副本不带归档时该怎么办", "0.8.1 之前的旧会话副本不带归档", read.error);

/* ---- 6. 客户端挂载点：四处共用同一组件，隐藏只由那一处判定决定 ---- */
section("6. 客户端挂载点（四处同一组件，判定只有一份）");
eq("client/index.js 里二采组件挂载恰 4 处（托盘卡片 / 共享灯箱 / 内联画廊 / 回合尾画廊）", (clientSrc.match(/h\(AssetStage2Button,/g) ?? []).length, 4);
has("组件内部用同一把尺决定出不出按钮", "stage2ButtonVisible(item && item.kind, stage)", clientSrc);
eq("二采按钮文案只有一份（隐藏的只是可见性，不改口径）", [client.STAGE2_BUTTON_LABEL, client.STAGE2_BUTTON_TITLE], ["二采", "用这支一采视频推进二采"]);
eq("按钮点击打的就是那条直跑路由（不发消息、不猜别的口）", client.STAGE2_RUN_ROUTE, "/comfyui/video/stage2");
eq("请求体只带 sessionId 与这支视频自己的路径（服务端据此读它自己的归档）", client.stage2RunBodyOf({ path: "C:/out/clip.mp4" }, "s-1"), { sessionId: "s-1", videoPath: "C:/out/clip.mp4" });
eq("cwd 缺位时不硬造一个 cwd 键", "cwd" in client.stage2RunBodyOf({ path: "C:/out/clip.mp4" }, "s-1", ""), false);

for (const p of track) { try { rmSync(p, { force: true }); } catch { /* 收尾尽力 */ } }
for (const d of cleanup) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 收尾尽力 */ } }
try { rmSync(scratch, { recursive: true, force: true }); } catch { /* 收尾尽力 */ }

console.log(`\nverify-stage2-entry-guard: ${pass} assertions, ${failures.length} failed`);
if (failures.length > 0) {
	for (const f of failures) console.log(`  ✗ ${f}`);
	process.exitCode = 1;
}
