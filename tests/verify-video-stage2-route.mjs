/*
 * t4 / 0.8.1 需求1c — 视频「二采」的插件直跑路由（POST /comfyui/video/stage2）。
 *
 * 0.7.x 的推进二采是客户端拼一句中文丢回对话，让模型再调一次 comfy_video(fromVideo, stage2:true)；那条路
 * 有三处不稳定：模型可能挑错工作流、可能自己去改一采参数、点击会不会真推进完全看不出来。0.8.1 起客户端
 * 只 POST 这一个路由，本套件钉的就是它的契约：
 *   ① body 只有 {sessionId, cwd?, videoPath}，校验形状（缺字段 / 错类型 / 相对路径 / 超 body 上限都有中文话）；
 *   ② 路由只调度：交给 index.js 注入的 runStage2 的那份参数里没有一份一采参数，工作流名取自那支视频自己的
 *      归档（不是 store 里 ★ 那条），所以回溯任意旧一采都不会被 planStageTwoRun 按「工作流不匹配」拒掉；
 *   ③ 错误码位与中文文案（400 body / 404 视频或归档 / 409 已是二采·已在跑·已取消 / 502 执行失败·零产出），
 *      runtime 抛出的中文原样透传，不套「服务器内部错误」；
 *   ④ 客户端半边：源码里不再有 stage2MessageOf、不再有 sendUser 参与二采点击（静态证明零对话回合）。
 *
 * 不跑真机 ComfyUI，也不碰 lib/runtime.js 的行为：runStage2 由本套件按 index.js 里那段 runner 的写法复现
 * （下面 §3 的 runComfyUICall），并把 index.js 真源码里那段注册块逐条钉住（§7），两边不可能长出不一致。
 * 落盘只进 os.tmpdir() 的 mkdtemp，跑完删掉。
 */

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	VIDEO_STAGE2_BODY_BYTES,
	VIDEO_STAGE2_ROUTE_PATH,
	registerVideoRoutes,
	readVideoStage2Sidecar,
	sidecarStageIsTwo,
	sidecarPromisesLatent,
	stage2BodyError,
	stage2LatentIssue,
	stage2RunNote,
	stage2SidecarIssue,
} from "../lib/routes/video.js";
import { videoSidecarPath } from "../lib/runtime.js";

let checks = 0;
const ok = (cond, what) => {
	checks += 1;
	assert.ok(cond, what);
};
const eq = (actual, expected, what) => {
	checks += 1;
	assert.equal(actual, expected, what);
};
const eqJson = (actual, expected, what) => {
	checks += 1;
	assert.deepEqual(actual, expected, what);
};
const has = (haystack, needle, what) => {
	checks += 1;
	assert.ok(String(haystack).includes(needle), `${what}（要含「${needle}」）`);
};
const notHas = (haystack, needle, what) => {
	checks += 1;
	assert.ok(!String(haystack).includes(needle), `${what}（不该含「${needle}」）`);
};

/* ------------------------------------------------------------------ harness */

const ROUTE = "/comfyui/video/stage2";

function postReq(rawBody) {
	const buf = Buffer.from(typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody));
	return { method: "POST", url: ROUTE, headers: { "content-type": "application/json" }, [Symbol.asyncIterator]: async function* () { yield buf; } };
}
function fakeRes() {
	const res = {
		statusCode: 0,
		headers: null,
		text: "",
		json: null,
		writeHead(code, headers) {
			res.statusCode = code;
			res.headers = headers ?? null;
		},
		end(chunk) {
			res.text = typeof chunk === "string" ? chunk : "";
			try {
				res.json = JSON.parse(res.text);
			} catch {
				res.json = null;
			}
		},
	};
	return res;
}

/** 装好路由并返回 driver：driver(body|raw) → {status, json}，另外把 runner 收到的调用记下来。 */
function harness({ entries = { "minimax-h3-video": "video" }, runStage2, logLines = [] } = {}) {
	const routes = /* @__PURE__ */ new Map();
	const webServer = { register: (route) => routes.set(`${route.kind} ${route.path}`, route) };
	const ctx = { effect: (fn) => fn(), get: () => undefined };
	const wfStore = { get: (name) => (entries[name] ? { name, kind: entries[name] } : null) };
	const calls = [];
	const runner = runStage2 ?? (async (args) => {
		calls.push(args);
		return { workflow: args.workflowName, kind: "video", promptId: "prompt-1", promptIds: ["prompt-1"], files: [args.videoPath.replace(/\.mp4$/, "-stage2.mp4")], seeds: [4242], latentReserve: true, latentMode: "av", stage: 2, sourceVideo: args.videoPath };
	});
	registerVideoRoutes(ctx, webServer, { config: {}, wfStore, runStage2: runner, log: { warn: (m) => logLines.push(String(m)), log: () => {}, error: () => {} } });
	const route = routes.get(`exact ${ROUTE}`);
	const driver = async (body) => {
		const res = fakeRes();
		await route.handler(postReq(body), res);
		return { status: res.statusCode, json: res.json, text: res.text };
	};
	return { routes, route, driver, calls, logLines };
}

/* 归档声明的伴生 latent 文件名（av 两路 / plain 一路）。夹具铺文件、断言数文件都用这一份读法，
 * 免得两边各写一套名字，改名时就对不上。 */
const declaredLatents = (sidecar) => [sidecar?.latentFile, sidecar?.latentAudioFile].filter((n) => typeof n === "string" && n !== "");

/* 一支真在盘上的一采视频 + 它旁边那份归档（路由只读，不写）。sidecar 内容可覆盖。
 * 0.8.1（t10 裁定 A）：归档【声明】的伴生 latent 默认也真在盘上 —— 路由现在按盘上事实判 422，
 * 夹具不留真文件的话所有「正常推进二采」的用例都会掉进 422，反而看不出差别。
 * 要测「承诺了但产物已被清掉」就传 __noLatentFiles；要测「压根没预留」把 latentFile 传 null。
 * __* 这些开关键不再混进归档内容（以前会顺着 ...overrides 写进 sidecar，等于夹具自己造假字段）。 */
function videoFixture(overrides = {}, fileName = "clip.mp4") {
	const { __noSidecar, __badJson, __noLatentFiles, ...rest } = overrides ?? {};
	const dir = mkdtempSync(join(tmpdir(), "stage2-route-"));
	dirs.push(dir); // 每个夹具自己上账，收尾统一删（见文件末尾）
	const videoPath = join(dir, fileName);
	writeFileSync(videoPath, "fake-movie-bytes");
	const sidecar = {
		promptId: "p-1",
		workflow: "minimax-h3-video",
		kind: "video",
		prompt: "一个人走过雨夜的街",
		seed: 4242,
		duration: 6,
		width: 1280,
		height: 720,
		params: { prompt: "一个人走过雨夜的街", steps: 30, cfg: 3.5, seed: 4242, duration: 6 },
		stage: "1",
		twoPass: true,
		latentReserve: true,
		latentMode: "av",
		latentFile: "clip.latent",
		latentAudioFile: "clip.audio.latent",
		videoFile: fileName,
		writtenAt: "2026-11-27T06:00:00.000Z",
		...rest,
	};
	if (!__noSidecar) writeFileSync(videoSidecarPath(videoPath), `${JSON.stringify(sidecar, null, 2)}\n`);
	if (__badJson) writeFileSync(videoSidecarPath(videoPath), "{ not json");
	if (!__noSidecar && !__badJson && !__noLatentFiles) {
		for (const name of [sidecar.latentFile, sidecar.latentAudioFile]) {
			if (typeof name === "string" && name !== "") writeFileSync(join(dir, name), "fake-latent-bytes");
		}
	}
	return { dir, videoPath, sidecarPath: videoSidecarPath(videoPath), sidecar };
}

/* 裁定 A 里「承诺过潜空间、产物却不在盘」那一侧的夹具：一个什么都不放的归档目录。
 * 纯函数 stage2LatentIssue 要一个【目录】去查盘，给字符串路径不够真。 */
function mkPromiseMissingDir() {
	const dir = mkdtempSync(join(tmpdir(), "stage2-empty-"));
	dirs.push(dir);
	return dir;
}

const dirs = [];
const track = (what) => {
	// 允许直接传目录，也允许传 videoFixture 那种 {dir,…} 形状，收尾清理不会因为形状写错而漏删。
	dirs.push(typeof what === "string" ? what : what && what.dir);
	return what;
};

/* ------------------------------------------------------------------ 0. 路径常量与注册闸门 */

eq(VIDEO_STAGE2_ROUTE_PATH, ROUTE, "路由路径常量走 lib/http.js 的 ROUTE_BASE");
eq(VIDEO_STAGE2_BODY_BYTES, 64 * 1024, "二采 body 上限 64 KB（三个字段用不满，上限是给 readJsonBody 的门）");
{
	const missing = [];
	const routes = /* @__PURE__ */ new Map();
	registerVideoRoutes({ effect: (fn) => fn(), get: () => undefined }, { register: (r) => routes.set(`${r.kind} ${r.path}`, r) }, { config: {}, wfStore: { get: () => null }, log: { warn: (m) => missing.push(String(m)) } });
	eq(routes.size, 0, "缺 runStage2 就不注册（index.js 没接执行入口时不给路由留个会 500 的空壳）");
	eqJson(missing, ["dsh-comfyui: 视频二采路由未注册（缺 wfStore / runStage2）"], "未注册要留一条中文 warn");
	const noStore = /* @__PURE__ */ new Map();
	registerVideoRoutes({ effect: (fn) => fn(), get: () => undefined }, { register: (r) => noStore.set(`${r.kind} ${r.path}`, r) }, { config: {}, runStage2: async () => ({ files: [] }), log: { warn: () => {} } });
	eq(noStore.size, 0, "缺 wfStore 也不注册（工作流名要先查有这条目才敢跑）");
}

/* ------------------------------------------------------------------ 1. 纯校验函数 */

eq(stage2BodyError(null), "请求体不是一段 JSON 对象", "body 为 null");
eq(stage2BodyError("x"), "请求体不是一段 JSON 对象", "body 不是对象");
eq(stage2BodyError([]), "请求体不是一段 JSON 对象", "body 是数组");
has(stage2BodyError({ cwd: "/tmp/a", videoPath: "/a/b.mp4" }), "缺少 sessionId", "缺 sessionId → 点名它决定资产落哪儿");
has(stage2BodyError({ sessionId: "", videoPath: "/a/b.mp4" }), "缺少 sessionId", "空 sessionId 同缺");
has(stage2BodyError({ sessionId: 42, videoPath: "/a/b.mp4" }), "缺少 sessionId", "sessionId 不是字符串");
has(stage2BodyError({ sessionId: "../evil", videoPath: "/a/b.mp4" }), "单个路径片段", "sessionId 带路径分隔 → 拒（它会被拼进 tmp/<sessionId>/video）");
has(stage2BodyError({ sessionId: "a/b", videoPath: "/a/b.mp4" }), "单个路径片段", "sessionId 带斜杠 → 拒");
has(stage2BodyError({ sessionId: "s-1", cwd: 7, videoPath: "/a/b.mp4" }), "cwd 必须是一段工作目录路径字符串", "cwd 错类型");
has(stage2BodyError({ sessionId: "s-1", cwd: "", videoPath: "/a/b.mp4" }), "cwd 必须是一段工作目录路径字符串", "cwd 空串不算工作目录");
has(stage2BodyError({ sessionId: "s-1" }), "缺少 videoPath", "缺 videoPath → 说明要那支视频的绝对路径");
has(stage2BodyError({ sessionId: "s-1", videoPath: 9 }), "videoPath 必须是字符串", "videoPath 错类型");
has(stage2BodyError({ sessionId: "s-1", videoPath: "clip.mp4" }), "绝对路径", "相对 videoPath → 点名它必须是绝对路径");
eq(stage2BodyError({ sessionId: "s-1", videoPath: "C:\\a\\b.mp4" }), null, "绝对 videoPath（Windows 写法）通过");
eq(stage2BodyError({ sessionId: "s-1", videoPath: "/a/b.mp4" }), null, "绝对 videoPath（POSIX 写法）通过");
eq(stage2BodyError({ sessionId: "s-1", cwd: "D:\\work", videoPath: "/a/b.mp4" }), null, "带 cwd 通过");
eq(stage2BodyError({ sessionId: "s-1", videoPath: "/a/b.mp4", params: { seed: 1 } }), null, "body 里多余的键不拦（路由根本不读它们）");

eqJson(stage2SidecarIssue(null), { status: 400, error: "一采归档读不出可用内容（）" }, "归档读不出内容 → 400");
/* 0.8.1（t10 裁定 B）：「已是二采」的判据从「只有数字 2」改成 String(stage).trim() === "2"。
 * 原值→新值登记：原断言是 eq(stage2SidecarIssue({ stage: "2", workflow: "x" }), null, "…口径差交给 runtime 判…")，
 * 那是 t4 交卡时点名的口径差（runtime 落盘是字符串 "1"/"2"，路由只认数字 → 二采产物还能再推一次）。
 * 队长 0.8.1 裁定统一成一把尺，所以这里必须翻成 409。不是削测试：下面三种形态各钉一次，覆盖面比原来大。 */
for (const [shape, label] of [[2, "数字 2"], ["2", '字符串 "2"（runtime 的落盘形状）'], [" 2 ", '带空白的 " 2 "']]) {
	eqJson(stage2SidecarIssue({ stage: shape, workflow: "x" }), { status: 409, error: "该视频已是二采结果，不能再推进一次二采；要换一个倍率或步数，请对原来那支一采视频推进" }, `已是二采（${label}）→ 409（码位由队长在 t4 钉死，t10 按同一码位写验收）`);
}
eq(stage2SidecarIssue({ stage: "1", workflow: "x" }, { workflowKnown: true, workflowKind: "video" }), null, 'stage="1" 是一采，正常放行');
eq(stage2SidecarIssue({ stage: 1, workflow: "x" }, { workflowKnown: true, workflowKind: "video" }), null, "stage=1（数字）同样放行");
/* 裁定 A 的另一半：归档没预留 latent 是【合法降级】，路由不拦；承诺过却缺文件才拦（422，见 §4b）。 */
eq(stage2LatentIssue({ latentReserve: false }, "/tmp/x"), null, "归档没预留潜空间 → 不拦（path B 复现是同噪波，不是 bug）");
eq(stage2LatentIssue({}, "/tmp/x"), null, "旧归档压根没这些字段 → 不拦");
eqJson(stage2LatentIssue({ latentReserve: true, latentFile: "clip.latent" }, mkPromiseMissingDir()), { status: 422, error: "该一采结果的潜空间产物（clip.latent）已不存在，无法跳过一采；请重新一采后再推进二采" }, "承诺了 latent 但产物不在盘 → 422 的文案与码位");
eqJson(stage2LatentIssue({ latentReserve: true }, mkPromiseMissingDir()), { status: 422, error: "该一采归档说它预留了潜空间（latentReserve:true），却没写 latentFile：潜空间产物已不存在，无法跳过一采；请重新一采后再推进二采" }, "latentReserve:true 却没写文件名 → 同样是 422，文案点名它自相矛盾");
eqJson(stage2LatentIssue({ latentFile: "clip.latent", latentAudioFile: "clip.audio.latent" }, mkPromiseMissingDir()), { status: 422, error: "该一采结果的潜空间产物（clip.latent、clip.audio.latent）已不存在，无法跳过一采；请重新一采后再推进二采" }, "av 两路都缺 → 文案按声明顺序点名两份都缺（用户能去查是不是被清扫了）");
/* 两条判定本身（客户端隐藏按钮与路由拦话共用同一把尺，另一张套件 verify-stage2-entry-guard 钉跨侧对齐）*/
for (const shape of [2, "2", " 2 ", "2 "] ) eq(sidecarStageIsTwo({ stage: shape }), true, `sidecarStageIsTwo 认下 ${JSON.stringify(shape)}`);
for (const shape of [1, "1", "0", "", undefined, null]) eq(sidecarStageIsTwo({ stage: shape }), false, `sidecarStageIsTwo 不放行 ${JSON.stringify(shape)}`);
eq(sidecarStageIsTwo(null), false, "没有归档不算二采（缺归档由 readVideoStage2Sidecar 那一路回 404）");
eq(sidecarPromisesLatent({ latentReserve: true }), true, "latentReserve:true 就是承诺过潜空间");
eq(sidecarPromisesLatent({ latentFile: "clip.latent" }), true, "只写了 latentFile 也算承诺过（0.8.0 的归档形状）");
eq(sidecarPromisesLatent({ latentReserve: false, latentFile: null }), false, "没预留也没写文件名 → 没承诺");
eq(sidecarPromisesLatent({}), false, "旧归档压根没这些字段 → 没承诺");
eqJson(stage2SidecarIssue({ kind: "image", workflow: "x" }), { status: 400, error: "这支归档的产物类型是「image」，二采只认视频" }, "kind 不是 video → 400");
eqJson(stage2SidecarIssue({ kind: "video" }), { status: 400, error: "一采归档里没写工作流名，插件不知道该用哪条工作流推进二采" }, "归档没写工作流名 → 400");
has(JSON.stringify(stage2SidecarIssue({ workflow: "gone-entry" }, { workflowKnown: false })), "gone-entry", "工作流已不在列表 → 错误文案点名是哪条");
eq(stage2SidecarIssue({ workflow: "gone-entry" }, { workflowKnown: false }).status, 404, "工作流查无此条目 → 404");
eq(stage2SidecarIssue({ workflow: "fx-img" }, { workflowKnown: true, workflowKind: "image" }).status, 400, "归档里的工作流是 image 类型 → 400");
eq(stage2SidecarIssue({ workflow: "minimax-h3-video" }, { workflowKnown: true, workflowKind: "video" }), null, "正常归档放行");
eq(stage2SidecarIssue({ workflow: "minimax-h3-video", seed: 1 }, { workflowKnown: true, workflowKind: "video" }), null, "0.7.x 老归档（没有 stage / latentFile）不在这里挡，交给 runtime 走 path B");
eq(stage2RunNote({ latentReserve: true }), "这次二采是从一采的潜空间起跑的，没有重跑一采。", "回执一行：走了 latent 通道");
eq(stage2RunNote({ latentReserve: false }), "这次二采按归档里的同一噪波重跑了一采。", "回执一行：path B");
eq(stage2RunNote({ latentReserve: true, latentWarn: "一采潜空间产物（clip.latent）不在归档目录里，本次按同一噪波重跑一采" }), "一采潜空间产物（clip.latent）不在归档目录里，本次按同一噪波重跑一采", "runtime 给了 latentWarn 就照它说，不自己编");

/* ------------------------------------------------------------------ 2. 方法与 body 闸门 */

{
	const h = harness();
	const res = fakeRes();
	await h.route.handler({ method: "GET", url: ROUTE, [Symbol.asyncIterator]: async function* () {} }, res);
	eq(res.statusCode, 405, "GET → 405");
	eq(res.json.error, "method not allowed", "405 的文案");
	eq((await h.driver(Buffer.from("{").toString())).status, 400, "不是合法 JSON → 400");
	has((await h.driver(Buffer.from("{").toString())).json.error, "not valid JSON", "坏 JSON 说明是 body 的问题");
	const big = JSON.stringify({ sessionId: "s-1", videoPath: `C:\\a\\${"x".repeat(VIDEO_STAGE2_BODY_BYTES)}.mp4` });
	const bigRes = await h.driver(big);
	eq(bigRes.status, 400, "body 超上限 → 400（readJsonBody 的门，进不到校验）");
	has(bigRes.json.error, "body too large", "超上限点名上限");
	eq(h.calls.length, 0, "以上三种都不得碰到执行入口");
}

/* ------------------------------------------------------------------ 3. 正常路径：路由只调度，参数全在归档里 */

{
	const fx = track(videoFixture());
	const h = harness({ entries: { "minimax-h3-video": "video", "fx-old-video": "video" } });
	const got = await h.driver({ sessionId: "session-abc", cwd: "D:\\work\\here", videoPath: fx.videoPath });
	eq(got.status, 200, "合法请求 → 200");
	eq(got.json.ok, true, "200 的 ok");
	ok(typeof got.json.runId === "string" && got.json.runId.length >= 8, "200 带 runId（客户端和日志都靠它对上这次作业）");
	eq(got.json.sessionId, "session-abc", "回执带会话 id");
	eq(got.json.stage, 2, "回执说这是二采结果");
	eq(got.json.sourceVideo, fx.videoPath, "回执带来源那一采视频");
	eqJson(got.json.files, [fx.videoPath.replace(/\.mp4$/, "-stage2.mp4")], "回执带新产出的视频路径");
	eqJson(got.json.seeds, [4242], "回执带这次用的噪波");
	eq(got.json.latentReserve, true, "回执带 latent 通道走没走");
	eq(got.json.latentMode, "av", "回执带 latentMode（t2 的字段，t4 只是透传）");
	eq(got.json.note, "这次二采是从一采的潜空间起跑的，没有重跑一采。", "回执一行中文说明");
	eq(h.calls.length, 1, "只调一次执行入口");
	const call = h.calls[0];
	eq(call.workflowName, "minimax-h3-video", "工作流名取自归档，不是当前选中条目（store 里另有一条视频条目也没被挑走）");
	eq(call.sessionId, "session-abc", "sessionId 交给 runner（它去建 formExec）");
	eq(call.cwd, "D:\\work\\here", "cwd 交给 runner");
	eq(call.videoPath, fx.videoPath, "videoPath 是解析后的绝对路径");
	ok(typeof call.label === "string" && call.label.includes("（二采）"), "进度条 label 带「（二采）」，用户看得出这次是二采");
	has(call.label, "一个人走过雨夜的街", "label 用归档里的 prompt");
	eq("params" in call, false, "路由不传 params（一采参数只有一份：归档）");
	eq("seed" in call, false, "路由不传 seed（噪波也从归档读回来）");
	eqJson(Object.keys(call).sort(), ["cwd", "label", "runId", "sessionId", "videoPath", "workflowName"], "runner 收到的就是这六个键，没有第二条参数通道");
	/* 路由不写盘：目录里正好是【夹具自己铺的那几件】——视频、归档、归档声明的两路 latent，一样不许多。
	 * 原值→新值登记（裁定 A 的夹具改动）：原来这条写死 eqJson(readdirSync(fx.dir).sort(), ["clip.json","clip.mp4"])，
	 * 因为那时夹具只铺两个文件；现在归档声明的 .latent 也真在盘上（不然每个正常用例都会掉进 422，反而看不出
	 * 差别），名单改成从夹具自己的声明算出来 —— 断言的还是同一件事：路由不往盘上多写一个文件、也不改写归档。 */
	const expectedFiles = ["clip.mp4", "clip.json", ...declaredLatents(fx.sidecar)].sort();
	eqJson(expectedFiles, ["clip.audio.latent", "clip.json", "clip.latent", "clip.mp4"], "夹具确实按声明铺了两路 latent（av 两路都在盘上）");
	eqJson(readdirSync(fx.dir).sort(), expectedFiles, "路由本身不写任何文件（归档也不被改写）");
	rmSync(fx.dir, { recursive: true, force: true });
}

/* 回溯任意旧一采：归档没有 seed、工作流不是 ★ 那条，也照样按归档走 latent 通道 */
{
	const fx = track(videoFixture({ seed: undefined, workflow: "fx-old-video", latentReserve: true, params: { prompt: "旧的那支", steps: 20 } }));
	const h = harness({ entries: { "minimax-h3-video": "video", "fx-old-video": "video" } });
	const got = await h.driver({ sessionId: "session-old", videoPath: fx.videoPath });
	eq(got.status, 200, "旧归档没有 seed 也能推进（latent 通道不依赖当次种子）");
	eq(h.calls[0].workflowName, "fx-old-video", "回溯用的是这支视频归档时那条工作流，不是面板当前那条");
	eq("cwd" in h.calls[0], true, "cwd 缺位时路由也给 runner 一个值（index.js 再兜 process.cwd()）");
	eq(h.calls[0].cwd, process.cwd(), "cwd 缺位 → 当前工作目录");
	rmSync(fx.dir, { recursive: true, force: true });
}

/* ------------------------------------------------------------------ 4. 错误分支：码位 + 中文 */

{
	const fx = track(videoFixture({ stage: 2 }));
	const h = harness();
	const got = await h.driver({ sessionId: "s-1", videoPath: fx.videoPath });
	eq(got.status, 409, "归档说这是二采结果 → 409");
	has(got.json.error, "已是二采结果", "409 文案点名原因");
	rmSync(fx.dir, { recursive: true, force: true });
}
{
	const missing = track(videoFixture({}, "gone.mp4"));
	rmSync(join(missing.dir, "gone.mp4"));
	const h = harness();
	const got = await h.driver({ sessionId: "s-1", videoPath: join(missing.dir, "gone.mp4") });
	eq(got.status, 404, "视频不在盘上 → 404");
	has(got.json.error, "不在盘上", "404 文案说清是视频没了");
	has(got.json.error, join(missing.dir, "gone.mp4"), "404 带上那个路径，用户不用猜");
	rmSync(missing.dir, { recursive: true, force: true });
}
{
	const fx = track(videoFixture({ __noSidecar: true }));
	const h = harness();
	const got = await h.driver({ sessionId: "s-1", videoPath: fx.videoPath });
	eq(got.status, 404, "旁边没有归档 → 404");
	has(got.json.error, "没有一采归档", "404 文案点名缺的是归档");
	/* 原值→新值登记：needle 原来写「重新生成一采预览」。t10 把这条 404 的话补全了（旧会话副本不带归档
	 * 是这一分支的真实来源之一），句子改成先讲旧副本、再给下一步「重新生成一采后再保存」，
	 * 「预览」那两个字没了 → needle 收成「重新生成一采」：断的还是同一件事（404 给得出下一步），
	 * 并且新的文案还多要求一条：要点名 0.8.1 起保存会连归档一起搬进会话（见下一行）。 */
	has(got.json.error, "重新生成一采", "给下一步：重新生成一采");
	has(got.json.error, "旧会话副本不带归档", "文案点名这一分支的真实来源：0.8.1 之前保存的会话副本没有归档");
	rmSync(fx.dir, { recursive: true, force: true });
}
{
	const fx = track(videoFixture({ __badJson: true }));
	const h = harness();
	const got = await h.driver({ sessionId: "s-1", videoPath: fx.videoPath });
	eq(got.status, 404, "归档不是合法 JSON → 404（不是 500）");
	has(got.json.error, "不是合法 JSON", "坏归档说明是它自己坏了");
	rmSync(fx.dir, { recursive: true, force: true });
}
{
	const fx = track(videoFixture({ kind: "image" }));
	const h = harness();
	eq((await h.driver({ sessionId: "s-1", videoPath: fx.videoPath })).status, 400, "归档 kind=image → 400");
	rmSync(fx.dir, { recursive: true, force: true });
}

/* ---- 4a. 裁定 A 的两条必须【成对】：承诺了却没文件 → 422 零提交；压根没承诺 → 200 走 path B。
 *      只钉一半，path B 就成了无人看守的死角（要么把合法降级当错误拦掉，要么让「归档说预留了 latent
 *      却没文件」悄悄退回重跑一采 —— 那正是 0.8.1 需求①要消灭的行为）。---- */
{
	const fx = track(videoFixture({ __noLatentFiles: true })); // 归档照写 latentReserve/latentFile，盘上没有那两份
	const h = harness();
	const got = await h.driver({ sessionId: "s-1", videoPath: fx.videoPath });
	eq(got.status, 422, "归档承诺过潜空间、产物却被清掉 → 422（不静默退回种子复现）");
	has(got.json.error, "clip.latent", "422 点名缺的是哪一份产物");
	has(got.json.error, "无法跳过一采", "422 说清后果：这一行没法从不重跑一采的角度推进");
	has(got.json.error, "请重新一采后再推进二采", "422 给下一步：重新一采");
	eq(h.calls.length, 0, "422 是零提交（执行入口一次都没被调用）");
	rmSync(fx.dir, { recursive: true, force: true });
}
{
	const fx = track(videoFixture({ latentReserve: false, latentFile: null, latentAudioFile: null, latentMode: null }));
	// 自带一份 runner 时 harness 不替我记账（它只记默认那份），所以这里自己上一份账。
	const seen = [];
	const h = harness({ runStage2: async (args) => { seen.push(args); return { workflow: args.workflowName, promptId: "p-2", files: ["x.mp4"], latentReserve: false, latentWarn: "这条工作流的图结构改不出潜空间通道，本次按同一噪波重跑一采" }; } });
	const got = await h.driver({ sessionId: "s-1", videoPath: fx.videoPath });
	eq(got.status, 200, "归档压根没预留潜空间（旧一采 / 图改不动）→ 200，这是合法降级，不是错误");
	eq(seen.length, 1, "path B 正常提交一次作业");
	eq("params" in seen[0], false, "path B 也不塞一采参数：噪波只有一份，就是归档里那个");
	eq(got.json.note, "这条工作流的图结构改不出潜空间通道，本次按同一噪波重跑一采", "runtime 的 latentWarn 原样进回执，不自己编一套说法");
	eq(got.json.latentReserve, false, "回执如实说这次没走 latent 通道");
	rmSync(fx.dir, { recursive: true, force: true });
}
{
	// av 只缺一半（音半被清掉）：照样 422，且点名的就是缺的那一半。
	const fx = track(videoFixture());
	rmSync(join(fx.dir, "clip.audio.latent"));
	const h = harness();
	const got = await h.driver({ sessionId: "s-1", videoPath: fx.videoPath });
	eq(got.status, 422, "av 两路只缺一半 → 422（装不回去就是装不回去，不半程起跑）");
	has(got.json.error, "clip.audio.latent", "422 点名缺的是音半那一份");
	notHas("422 里不点名还在盘上的那一半（用户不用去删它）", "（clip.latent、clip.audio.latent）", got.json.error);
	eq(h.calls.length, 0, "只缺一半也是零提交");
	rmSync(fx.dir, { recursive: true, force: true });
}
{
	const fx = track(videoFixture({ workflow: "deleted-entry" }));
	const h = harness();
	const got = await h.driver({ sessionId: "s-1", videoPath: fx.videoPath });
	eq(got.status, 404, "归档里的条目已不在插件里 → 404");
	has(got.json.error, "deleted-entry", "文案点名是哪条工作流");
	has(got.json.error, "重新导入", "给下一步：把那条工作流导回来");
	eq(h.calls.length, 0, "工作流查无此条目时不提交任何作业");
	rmSync(fx.dir, { recursive: true, force: true });
}
{
	/* runtime 的中文失败原样透出来（t2 的「改接受不了」就是这一类），不套一层「服务器内部错误」 */
	const fx = track(videoFixture());
	const h = harness({
		runStage2: async () => {
			throw new Error("无法从潜空间推进二采：该图没有二采结构（切点不唯一）");
		},
	});
	const got = await h.driver({ sessionId: "s-1", videoPath: fx.videoPath });
	eq(got.status, 502, "执行失败 → 502（队长钉死的码位）");
	eq(got.json.error, "无法从潜空间推进二采：该图没有二采结构（切点不唯一）", "runtime 那句中文原样透传");
	has(h.logLines.join("\n"), "二采直跑失败（会话 s-1）", "服务端留一条 warn 日志");
	rmSync(fx.dir, { recursive: true, force: true });
}
{
	const fx = track(videoFixture());
	const h = harness({ runStage2: async () => { throw new Error("aborted"); } });
	const got = await h.driver({ sessionId: "s-1", videoPath: fx.videoPath });
	eq(got.status, 409, "作业被取消 → 409");
	eq(got.json.error, "这次二采已取消", "取消的文案");
	rmSync(fx.dir, { recursive: true, force: true });
}
{
	const fx = track(videoFixture());
	const h = harness({ runStage2: async () => ({ files: [], failures: [{ attempt: 1, message: "ComfyUI 说这个图跑不了" }], promptId: "p-9" }) });
	const got = await h.driver({ sessionId: "s-1", videoPath: fx.videoPath });
	eq(got.status, 502, "跑完了但零产出 → 502");
	has(got.json.error, "ComfyUI 说这个图跑不了", "零产出把 runtime 的失败原因带出来");
	rmSync(fx.dir, { recursive: true, force: true });
}
{
	const fx = track(videoFixture());
	const h = harness({ runStage2: async () => ({ files: ["x.mp4"] }) });
	const got = await h.driver({ sessionId: "s-1", videoPath: fx.videoPath });
	eq(got.status, 200, "结果缺 latentReserve 字段也照常 200（回执只是少一句说明）");
	eq(got.json.latentReserve, false, "缺字段 → latentReserve 记 false，不猜");
	eq(got.json.note, "这次二采按归档里的同一噪波重跑了一采。", "缺字段时的默认说法是 path B，绝不写「已从潜空间起跑」");
	rmSync(fx.dir, { recursive: true, force: true });
}

/* ------------------------------------------------------------------ 5. 防双击：会话与这支视频各只允许一次 */

{
	const a = track(videoFixture({}, "a.mp4"));
	const b = track(videoFixture({}, "b.mp4"));
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const h = harness({
		runStage2: async ({ videoPath }) => {
			await gate;
			return { files: [`${videoPath}.out`], latentReserve: true };
		},
	});
	const first = h.driver({ sessionId: "s-dup", videoPath: a.videoPath });
	await new Promise((r) => setTimeout(r, 0));
	const againSameSession = await h.driver({ sessionId: "s-dup", videoPath: b.videoPath });
	eq(againSameSession.status, 409, "同一会话已有一次二采在跑 → 409（双击不给两次 GPU 活）");
	has(againSameSession.json.error, "已经有一次二采在跑", "409 文案说明为什么拒绝");
	const againSameVideo = await h.driver({ sessionId: "s-other", videoPath: a.videoPath });
	eq(againSameVideo.status, 409, "同一支视频被另一个会话同时推也拒");
	release();
	const firstRes = await first;
	eq(firstRes.status, 200, "第一次正常跑完");
	const after = await h.driver({ sessionId: "s-dup", videoPath: b.videoPath });
	eq(after.status, 200, "跑完之后同一会话可以再推下一次（去重不是永久封账号）");
	rmSync(a.dir, { recursive: true, force: true });
	rmSync(b.dir, { recursive: true, force: true });
}

/* ------------------------------------------------------------------ 6. 归档读取函数单独可测（画廊那侧也要用它） */

{
	const fx = track(videoFixture());
	const hit = await readVideoStage2Sidecar(fx.videoPath);
	eq(hit.error, null, "归档读得到时 error 为 null");
	eq(hit.sidecarPath, join(fx.dir, "clip.json"), "归档路径就是 <stem>.json");
	eq(hit.sidecar.workflow, "minimax-h3-video", "读回来的就是那份归档");
	const gone = await readVideoStage2Sidecar(join(fx.dir, "nope.mp4"));
	ok(gone.error && gone.error.includes("没有一采归档"), "读不到时给中文 error，不抛");
	rmSync(fx.dir, { recursive: true, force: true });
}

/* ------------------------------------------------------------------ 7. index.js 的接线（注册块 + 那条 runner） */

{
	const src = readFileSync(new URL("../index.js", import.meta.url), "utf8");
	has(src, 'import { registerVideoRoutes } from "./lib/routes/video.js";', "index.js 引入了新路由");
	const at = src.indexOf("registerVideoRoutes(ctx, webServer, {");
	ok(at > 0, "activate 里那段 webServer 注入中有注册");
	const block = src.slice(at, src.indexOf("});\n}", at));
	has(block, "runStage2: async ({ sessionId, cwd, videoPath, workflowName, label }) =>", "runner 的入参形状（路由给的就是这六个键里的四个）");
	has(block, 'kind: "video"', "runner 走 kind:\"video\" —— 与 comfy_video 同一个 runComfyUI，不会长出第二条执行路径");
	has(block, "runComfyUI(ctx, config, {", "runner 调的就是 runComfyUI");
	has(block, "workflowName,", "工作流名用归档带来的那个，不是当前选中条目");
	has(block, "params: { stage2: true, fromVideo: videoPath }", "两段开关照 SPEC-video-twopass §4 走 params，且不带第二份一采参数");
	has(block, "exec: formExec(sessionId, cwd)", "exec 由 index.js 建（路由不建 exec），带 sessionId → 进度与资产落点都认这个会话");
	has(block, "sessionCwd: typeof cwd === \"string\" && cwd !== \"\" ? cwd : process.cwd()", "sessionCwd 有兜底");
	has(block, "bus,", "带上 bus，二采的进度条走既有那条通道");
	eq((src.match(/registerVideoRoutes\(/g) ?? []).length, 1, "注册点只有一处（import 那行不带括号，所以这里数的就是 activate 里那次调用）——不会长出第二条二采入口");
	/* 那条 exec 故意不是 markReplayExec：与 TTS 表单同一个理由（进度条不能被客户端当重抽过滤掉） */
	ok(!/markReplayExec\(formExec/.test(src), "formExec 不被标成重抽，客户端才会把它显示成一次新作业");
}

/* ------------------------------------------------------------------ 8. 客户端：二采点击不再走对话 */

{
	const src = readFileSync(new URL("../client/index.js", import.meta.url), "utf8");
	/* 注释里提一嘴旧名字是允许的（那是沿革），禁的是它还在代码里活着：既没有定义，也没有调用。 */
	eq(/const stage2MessageOf\s*=|stage2MessageOf\(/.test(src), false, "客户端不再有那句拼给模型的中文（0.8.1 需求1c：零对话回合）——定义与调用都绝迹");
	eq(/sendUser\(\s*stage2/.test(src), false, "没有任何 sendUser 调用参与二采");
	eq(/assetStage2Button\(/.test(src), false, "旧的纯 builder 已删（它要 busy 状态，组件才装得下）");
	has(src, 'const STAGE2_RUN_ROUTE = "/comfyui/video/stage2";', "客户端路由常量与服务端常量同一条路径");
	has(src, "window.fetch(STAGE2_RUN_ROUTE", "点击走 fetch 到那条路由");
	has(src, "const stage2RunBodyOf = (item, sessionId, cwd) =>", "body 只带 sessionId + 那支视频的 path（+ 可选 cwd）");
	has(src, "videoPath: item && typeof item.path === \"string\" ? item.path : \"\"", "videoPath 取自资产行的 path（画廊里那支一采）");
	eq((src.match(/h\(AssetStage2Button,/g) ?? []).length, 4, "四处调用点（托盘卡片 / 共享灯箱 / 内联画廊 / 回合尾画廊）共用同一个组件");
	has(src, "function AssetStage2Button({ item, stage, sessionId, styleOverride })", "组件只认 item/stage/sessionId，不再认 sendUser");
	has(src, "disabled: busy", "请求中按钮禁用（防重复点击）");
	has(src, "busy ? STAGE2_RUN_BUSY_LABEL : STAGE2_BUTTON_LABEL", "请求中有加载态文案");
	has(src, "stage2RunFailureNote(response.status, await stage2ErrorText(response))", "失败显示在按钮旁边：HTTP 状态 + 服务端那句中文");
	has(src, "stage2ButtonVisible(item && item.kind, stage)", "可见性判定仍只在纯函数段那一份（stage 2 → 不出现）");
	eq(src.includes("sendUser(stage2MessageOf"), false, "旧调用形态彻底没有残留");
	has(src, "assetLightbox(open, () => setOpen(null), { sessionId, stage: stageOf(open.path)", "灯箱那侧把 sessionId 交给 actions（二采要落到那一采所在的会话）");
}

/* ------------------------------------------------------------------ 9. 路由源码自己的纪律 */

{
	const src = readFileSync(new URL("../lib/routes/video.js", import.meta.url), "utf8");
	eq(src.includes("sendUser"), false, "路由里没有任何对话通道（零模型回合）");
	eq(src.includes("stage2MessageOf"), false, "路由里不复活那句拼给模型的中文");
	eq(/pickWorkflow|pickTag/.test(src), false, "路由不按提示词选工作流：工作流名只来自归档");
	has(src, "VIDEO_STAGE2_ROUTE_PATH", "路径常量在路由模块里导出（客户端/测试都从这里取，别处不写第二遍）");
	has(src, "inFlight.delete(sessionId)", "跑完必撤账（finally），否则一次失败就永久 409");
}

for (const dir of dirs) if (typeof dir === "string") rmSync(dir, { recursive: true, force: true });
console.log(`verify-video-stage2-route: ${checks} assertions, 0 failed`);
