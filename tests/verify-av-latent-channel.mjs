/* verify-av-latent-channel.mjs —— 0.8.5 BUG1 升级（t12）：AV 形态切点由插件注入拆流节点，拿下二采 latent。
 *
 * t4/t10 的形态守卫（avShapeSuspect → mode "none" + shapeGuard）保住了不崩、不白烧，但代价是
 * minimax-h3 这类「切点上没有自带拆流节点」的图彻底放弃二采。用户真机取证（m01226，0.46.0）：
 * 采样器输出直接 SaveLatent 必崩，但经「分离AV潜空间」（LTXVSeparateAVLatent）拆成两路后，
 * 两路 .latent 可以分别保存 —— 拆流节点不必依赖作者图自带，插件可以自己注入。
 * 本卡的安全线 = 能力探测先行：
 *   1. 只有 /object_info 同时给出 LTXVSeparateAVLatent 与 LTXVConcatAVLatent（两个都是核心类，
 *      comfy_extras/nodes_lt.py，custom_nodes 不掺和）才允许注入；探测复用 voices 语种探测的写法
 *      （GET + 超时 + never-throws {ok:false}），不解析版本号、不碰 /system_stats；
 *   2. 探测失败（网络错/超时/非2xx/非JSON/类缺失）与「类不存在」同权：一律退回 t4/t10 的
 *      {mode:"none", shapeGuard:true}，reason 点名缺哪个类或失败原因；绝不未知形态裸挂 SaveLatent；
 *   3. 探测惰性 + 每进程 TTL 缓存：只有 avShapeSuspect 判可疑才打 /object_info；一采/二采不重复打；
 *   4. 一采：注入拆流 + 两路 SaveLatent（<stem>.latent / <stem>.audio.latent），seam 消费者改接
 *      video_latent（未剪枝图上）；交付链一字不动；二采：两路 LoadLatent → LTXVConcatAVLatent 装回
 *      同一槽，缺任一路按既有语义点名报错，绝不半接、绝不退回裸 LoadLatent 直连。
 * 全程离线（HTTP 走本地 http 桩），写盘只进 mkdtemp。运行: node tests/verify-av-latent-channel.mjs
 * → 末行 ALL PASS。
 */

import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	finalizeVideoRun,
	RUN_PREPARE_STEPS,
	planStageTwoRun,
	injectStage2Latent,
	fetchAvLatentCaps,
	probeAvLatentCapsInState,
	clearAvLatentCapsCache,
} from "../lib/runtime.js";
import {
	addStageOneLatentBranch,
	applyStageTwoLatentGraph,
	detectTwoPass,
	latentChannelPlan,
	twoPassBadges,
} from "../lib/twopass.js";

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
async function throwsWith(fn, needle, what) {
	let threw = null;
	try {
		await fn();
	} catch (error) {
		threw = error instanceof Error ? error.message : String(error);
	}
	ok(threw !== null, `${what}：应当抛错 —— 实得 ${JSON.stringify(threw)}`);
	ok(threw !== null && threw.includes(needle), `${what}：报错要点名「${needle}」—— 实得 ${JSON.stringify(threw)}`);
}

const tempDirs = [];
const mkTemp = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};
const quietCtx = { logger: { warn: () => {}, info: () => {}, error: () => {} } };
const exec = { agent: { session: { id: "verify-t12-av-channel" } } };

/* ---------- fixture：与 verify-latent-shape-guard 同一張崩图（取证复算用同一形态） ---------- */

const crashedAvGraph = () => ({
	"36": { class_type: "VAELoader", inputs: { vae_name: "v.safetensors" } },
	"37": { class_type: "VAELoader", inputs: { vae_name: "a.safetensors" } },
	"128": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "h3.safetensors" } },
	"265": { class_type: "MiniMaxH3ReferenceToVideo", inputs: { prompt: "一只跑动的狗", width: 512, height: 512, clip: ["128", 1], vae: ["36", 0], audio_vae: ["37", 0] } },
	"223": { class_type: "BasicGuider", inputs: { model: ["128", 0], conditioning: ["265", 0] } },
	"256": { class_type: "RandomNoise", inputs: { noise_seed: 4242 } },
	"255": { class_type: "KSamplerSelect", inputs: { sampler_name: "euler" } },
	"261": { class_type: "BasicScheduler", inputs: { model: ["128", 0], scheduler: "simple", steps: 8, denoise: 1 } },
	"289": { class_type: "SplitSigmas", inputs: { sigmas: ["261", 0] } },
	"283": { class_type: "easy float", inputs: { value: 2 } },
	"226": { class_type: "SamplerCustomAdvanced", inputs: { noise: ["256", 0], guider: ["223", 0], sampler: ["255", 0], sigmas: ["289", 0], latent_image: ["265", 1] } },
	"140": { class_type: "MinimaxH3LatentUpscaler3D", inputs: { "mode.scale": ["283", 0], latent: ["226", 1] } },
	"144": { class_type: "SamplerCustomAdvanced", inputs: { noise: ["256", 0], guider: ["223", 0], sampler: ["255", 0], sigmas: ["289", 1], latent_image: ["140", 0] } },
	"116": { class_type: "VAEDecode", inputs: { samples: ["144", 0], vae: ["36", 0] } },
	"115": { class_type: "VAEDecodeAudio", inputs: { samples: ["144", 1], vae: ["37", 0] } },
	"214": { class_type: "VHS_VideoCombine", inputs: { images: ["116", 0], audio: ["115", 0] } },
	"253": { class_type: "VAEDecode", inputs: { samples: ["226", 1], vae: ["36", 0] } },
	"254": { class_type: "VAEDecodeAudio", inputs: { samples: ["226", 1], vae: ["37", 0] } },
	"264": { class_type: "VHS_VideoCombine", inputs: { images: ["253", 0], audio: ["254", 0] } },
});

const healthyAvGraph = () => {
	const g = crashedAvGraph();
	delete g["283"];
	g["139"] = { class_type: "LTXVSeparateAVLatent", inputs: { av_latent: ["226", 1] } };
	g["283"] = { class_type: "easy float", inputs: { value: 2 } };
	g["140"].inputs.latent = ["139", 0];
	g["142"] = { class_type: "LTXVConcatAVLatent", inputs: { video_latent: ["140", 0], audio_latent: ["139", 1] } };
	g["144"].inputs.latent_image = ["142", 0];
	return g;
};

const plainGraph = () => ({
	"9": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "s.safetensors" } },
	"10": { class_type: "CLIPTextEncode", inputs: { text: "a", clip: ["9", 1] } },
	"11": { class_type: "CLIPTextEncode", inputs: { text: "b", clip: ["9", 2] } },
	"1": { class_type: "EmptySD3LatentImage", inputs: { width: 64, height: 64, batch_size: 1 } },
	"2": { class_type: "KSampler", inputs: { model: ["9", 0], positive: ["10", 0], negative: ["11", 0], seed: 7, steps: 4, cfg: 1, sampler_name: "euler", scheduler: "simple", denoise: 1, latent_image: ["1", 0] } },
	"3": { class_type: "LatentUpscale", inputs: { samples: ["2", 0], upscale_method: "bislerp", width: 128, height: 128, crop: "center" } },
	"6": { class_type: "KSampler", inputs: { model: ["9", 0], positive: ["10", 0], negative: ["11", 0], seed: 7, steps: 4, cfg: 1, sampler_name: "euler", scheduler: "simple", denoise: 0.6, latent_image: ["3", 0] } },
	"7": { class_type: "VAEDecode", inputs: { samples: ["6", 0], vae: ["9", 2] } },
	"8": { class_type: "VHS_VideoCombine", inputs: { images: ["7", 0] } },
	"4": { class_type: "VAEDecode", inputs: { samples: ["2", 0], vae: ["9", 2] } },
	"5": { class_type: "VHS_VideoCombine", inputs: { images: ["4", 0] } },
});

const authoredGraph = () => ({
	"9": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "s.safetensors" } },
	"1": { class_type: "EmptySD3LatentImage", inputs: { width: 64, height: 64, batch_size: 1 } },
	"2": { class_type: "KSampler", inputs: { model: ["9", 0], seed: 7, steps: 4, cfg: 1, sampler_name: "euler", scheduler: "simple", denoise: 1, latent_image: ["1", 0] } },
	"30": { class_type: "SaveLatent", inputs: { samples: ["2", 0], filename_prefix: "latents/mine" } },
	"20": { class_type: "LoadLatent", inputs: { latent: "stale.name.latent" } },
	"3": { class_type: "LatentUpscale", inputs: { samples: ["20", 0], upscale_method: "bislerp", width: 128, height: 128, crop: "center" } },
	"6": { class_type: "KSampler", inputs: { model: ["9", 0], seed: 7, steps: 4, cfg: 1, sampler_name: "euler", scheduler: "simple", denoise: 0.6, latent_image: ["3", 0] } },
	"7": { class_type: "VAEDecode", inputs: { samples: ["6", 0], vae: ["9", 2] } },
	"8": { class_type: "VHS_VideoCombine", inputs: { images: ["7", 0] } },
	"4": { class_type: "VAEDecode", inputs: { samples: ["2", 0], vae: ["9", 2] } },
	"5": { class_type: "VHS_VideoCombine", inputs: { images: ["4", 0] } },
});

/* ---------- 小工具 ---------- */
const classEntries = (graph, re) => Object.entries(graph).filter(([, node]) => re.test(node?.class_type ?? ""));
const linkOf = (node, key) => (Array.isArray(node?.inputs?.[key]) ? [String(node.inputs[key][0]), Number(node.inputs[key][1])] : null);
const stepOf = (id) => RUN_PREPARE_STEPS.find((step) => step.id === id);
const samplerIds = (graph) => classEntries(graph, /^(KSampler|KSamplerAdvanced|SamplerCustom|SamplerCustomAdvanced)$/).map(([id]) => id);
function danglingOf(graph) {
	const bad = [];
	for (const [id, node] of Object.entries(graph)) {
		for (const [key, value] of Object.entries(node?.inputs ?? {})) {
			if (Array.isArray(value) && value.length >= 2 && !(String(value[0]) in graph)) bad.push(`#${id}.${key}->#${value[0]}`);
		}
	}
	return bad;
}
const stage1State = (graph, entryName = "minimax-h3-video", extra = {}) => ({
	kind: "video",
	entry: { name: entryName },
	graph,
	params: { duration: 6 },
	ctx: quietCtx,
	...extra,
});
async function runSteps(state, ...stepIds) {
	for (const id of stepIds) await stepOf(id).run(state);
	return state;
}

/* ---------- /object_info 本地桩：探测五态 + 二采上传 ---------- */
let probeMode = "ok"; // ok | no-split | no-join | notjson | status500 | reset
let probeGets = 0;
let uploads = 0;
const server = createServer((req, res) => {
	const url = String(req.url ?? "");
	if (req.method === "GET" && url.startsWith("/object_info/")) {
		probeGets += 1;
		if (probeMode === "reset") {
			req.destroy();
			return;
		}
		const cls = decodeURIComponent(url.slice("/object_info/".length).split("?")[0]);
		if (probeMode === "notjson") {
			res.writeHead(200, { "content-type": "text/html" });
			res.end("<html>not json</html>");
			return;
		}
		if (probeMode === "status500") {
			res.writeHead(500, { "content-type": "text/plain" });
			res.end("boom");
			return;
		}
		const absent = (probeMode === "no-split" && cls === "LTXVSeparateAVLatent") || (probeMode === "no-join" && cls === "LTXVConcatAVLatent");
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(absent ? {} : { [cls]: { input: { required: {} }, input_order: {}, output: ["LATENT", "LATENT"], output_name: ["video_latent", "audio_latent"], name: cls } }));
		return;
	}
	let body = "";
	req.on("data", (chunk) => {
		body += chunk;
	});
	req.on("end", () => {
		uploads += 1;
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ name: `up-${uploads - 1}.latent`, subfolder: "dsh-in", type: "input" }));
	});
});

async function main() {
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const baseUrl = `http://127.0.0.1:${server.address().port}`;
	const t10Reason = "一采切点的 latent 形态疑似音画一体（NestedTensor），这个切点上没有拆流节点可证已拆流（图上的拆流节点不在这条边上）：核心 SaveLatent 接不住（会崩 'NestedTensor' object has no attribute 'contiguous'，ComfyUI nodes.py:558），这轮不自动预留潜空间，本轮二采不可用，一采照常出片";

	/* ============ 0. 能力探测五态（fetchAvLatentCaps 直测）：ok/类缺失/非JSON/非2xx/网络错 ============ */
	clearAvLatentCapsCache();
	probeMode = "ok";
	const capsOk = await fetchAvLatentCaps(baseUrl);
	eq(capsOk.ok, true, "两个核心类都在 → 探测通过");
	eqJson(capsOk.classes, ["LTXVSeparateAVLatent", "LTXVConcatAVLatent"], "探测报出它确认的两个类");
	eq(capsOk.missingClasses, undefined, "通过时没有 missingClasses");
	const capsCached = await fetchAvLatentCaps(baseUrl);
	eq(capsCached.ok, true, "TTL 缓存内第二次探测仍 ok");
	eq(capsCached.fromCache, true, "第二次探测来自缓存（一采/二采不重复打网络）");

	/* 失败不缓存：同 baseUrl 上先失败、后成功，两次都真打网络 */
	clearAvLatentCapsCache();
	probeMode = "no-split";
	const capsNoSplit = await fetchAvLatentCaps(baseUrl);
	eq(capsNoSplit.ok, false, "拆流类缺席 → 探测失败");
	eqJson(capsNoSplit.missingClasses, ["LTXVSeparateAVLatent"], "点名缺的是 LTXVSeparateAVLatent");
	ok(String(capsNoSplit.reason).includes("没有 LTXVSeparateAVLatent 这个节点类"), "失败 reason 点名类名（/object_info 空清单）");
	probeMode = "no-join";
	const capsNoJoin = await fetchAvLatentCaps(baseUrl);
	eq(capsNoJoin.ok, false, "装回类缺席 → 同样失败");
	eqJson(capsNoJoin.missingClasses, ["LTXVConcatAVLatent"], "点名缺的是 LTXVConcatAVLatent");
	probeMode = "ok";
	const capsRecovered = await fetchAvLatentCaps(baseUrl);
	eq(capsRecovered.ok, true, "失败不进缓存：同一 baseUrl 类恢复后立即探测通过（不许把失败钉死 60 秒）");
	eq(capsRecovered.fromCache, undefined, "恢复这次是真打网络，不是缓存");

	clearAvLatentCapsCache();
	probeMode = "notjson";
	const capsNotJson = await fetchAvLatentCaps(baseUrl);
	eq(capsNotJson.ok, false, "非 JSON 响应 → 探测失败");
	ok(String(capsNotJson.reason).includes("返回的不是 JSON"), "非 JSON 有自己的说法");
	probeMode = "status500";
	const caps500 = await fetchAvLatentCaps(baseUrl);
	eq(caps500.ok, false, "非 2xx → 探测失败");
	ok(String(caps500.reason).includes("返回 500"), "非 2xx 的 reason 点名状态码");
	probeMode = "reset";
	const capsReset = await fetchAvLatentCaps(baseUrl);
	eq(capsReset.ok, false, "连接被掐断 → 探测失败");
	ok(String(capsReset.reason).includes("读不到 ComfyUI 的节点清单"), "网络错有 never-throws 的兜底说法");
	eq(typeof probeAvLatentCapsInState, "function", "probeAvLatentCapsInState 导出可用");
	const capsNoBase = await probeAvLatentCapsInState({});
	eq(capsNoBase.ok, false, "state 没有 baseUrl → 不打网络直接失败");
	ok(String(capsNoBase.reason).includes("没有可用的 ComfyUI 服务地址"), "没地址的失败说法可读");

	/* ============ 1. plan 复算：探测通过 → 注入档 av；失败/无探测 → t4 降级逐字节保持 ============ */
	clearAvLatentCapsCache();
	probeMode = "ok";
	const suspect = crashedAvGraph();
	const suspectInfo = detectTwoPass(suspect);
	const injPlan = latentChannelPlan(suspect, suspectInfo, { probe: { ok: true } });
	eq(injPlan.mode, "av", "可疑切点 + 探测通过 → av 档（不再降级）");
	eq(injPlan.injectedSplit, true, "注入档带 injectedSplit 标记（区别于作者自带拆流）");
	eqJson(injPlan.cut, { producer: "226", slot: 1, consumer: "140", key: "latent" }, "切点就是崩图那个切点（#140.latent ← #226 slot 1）");
	ok(String(injPlan.reason).includes("拆流节点由插件注入"), "reason 说明拆流节点由插件注入");
	ok(String(injPlan.reason).includes("能力探测确认"), "reason 写明这是能力探测放行的");

	const demotedProbed = latentChannelPlan(suspect, suspectInfo, { probe: { ok: false, reason: "这台 ComfyUI 没有 LTXVSeparateAVLatent 这个节点类（/object_info 里没有）" } });
	eq(demotedProbed.mode, "none", "探测失败 → 仍是 t4 的 none（宁可放弃二采不白烧）");
	eq(demotedProbed.shapeGuard, true, "降级仍带 shapeGuard 标记");
	eq(demotedProbed.cut, null, "降级不给切点");
	ok(String(demotedProbed.reason).includes("能力探测也没过关"), "reason 点名探测也没过关");
	ok(String(demotedProbed.reason).includes("没有 LTXVSeparateAVLatent 这个节点类"), "reason 透传探测失败的具体原因（缺哪个类）");
	ok(String(demotedProbed.reason).includes("本轮二采不可用") && String(demotedProbed.reason).includes("一采照常出片"), "后果与边界说法保持 t4 口径");

	const demotedSilent = latentChannelPlan(suspect, suspectInfo);
	eq(demotedSilent.mode, "none", "不传 probe（离线单元流）→ 保持 t4/t10 降级");
	eq(demotedSilent.reason, t10Reason, "无 probe 时 reason 与 t10 逐字节一致（四既有套件的行为零漂移）");
	const demotedNoReason = latentChannelPlan(suspect, suspectInfo, { probe: { ok: false } });
	eq(demotedNoReason.reason, t10Reason, "probe 失败但没带 reason → 文案也不添乱（逐字节 t10）");

	/* 探测通道不越权：作者自带拆流（av）/ 纯 latent（plain）/ authored 一律无视 probe */
	const healthyInfo = detectTwoPass(healthyAvGraph());
	const hPlanProbed = latentChannelPlan(healthyAvGraph(), healthyInfo, { probe: { ok: true } });
	eq(hPlanProbed.mode, "av", "作者自带拆流的图仍是 av");
	eq(hPlanProbed.injectedSplit, undefined, "作者自带的拆流不算插件注入（没有 injectedSplit 标记）");
	const plainInfo = detectTwoPass(plainGraph());
	const pPlanProbed = latentChannelPlan(plainGraph(), plainInfo, { probe: { ok: true } });
	eq(pPlanProbed.mode, "plain", "纯 latent 图仍是 plain（守卫与探测都不碰它）");
	eq(pPlanProbed.injectedSplit, undefined, "plain 没有 injectedSplit");
	eqJson(pPlanProbed.cut, { producer: "2", slot: 0, consumer: "3", key: "samples" }, "plain 切点逐字节不变");
	eq(latentChannelPlan(authoredGraph(), detectTwoPass(authoredGraph()), { probe: { ok: true } }).mode, "authored", "authored 档不受探测影响");
	ok(!twoPassBadges(suspectInfo).includes("latent保存"), "静态徽标保持诚实：可疑图上不报「latent保存」（徽标来自静态 detect，不联网，动态事实走回执）");

	/* ============ 2. 一采 e2e（步级）：探测惰性 + 注入支路 + 交付链一字不动 ============ */
	const getsBefore = probeGets;
	const plainState = stage1State(plainGraph(), "minimax-h3-video", { baseUrl });
	await runSteps(plainState, "two-pass-detect");
	eq(plainState.latentPlan.mode, "plain", "plain 图带 baseUrl 也不触发探测（惰性：只探可疑切点）");
	eq(probeGets, getsBefore, "可疑才打 /object_info：plain 图零 HTTP");
	const healthyState = stage1State(healthyAvGraph(), "minimax-h3-video", { baseUrl });
	await runSteps(healthyState, "two-pass-detect");
	eq(healthyState.latentPlan.mode, "av", "作者自带拆流的图照旧 av");
	eq(probeGets, getsBefore, "av 图同样零 HTTP（作者已拆流，无需探测）");

	const s1 = stage1State(crashedAvGraph(), "minimax-h3-video", { baseUrl });
	await runSteps(s1, "two-pass-detect", "two-pass-latent-reserve");
	eq(s1.avLatentCaps?.ok, true, "一采半的探测结果留在 state.avLatentCaps");
	eq(s1.latentPlan.mode, "av", "一采步级：可疑切点经探测升为注入档");
	eq(s1.latentPlan.injectedSplit, true, "一采步级 plan 带 injectedSplit");
	const branch = s1.latentBranch;
	ok(branch && branch.mode === "av", "two-pass-latent-reserve 挂上了注入支路");
	eq(branch.injectedSplit, true, "支路回带 injectedSplit（回执可追溯是插件注入）");
	eq(probeGets, getsBefore + 2, "一采半整轮只打了 2 个 /object_info（两个类各一次，之后靠缓存）");
	const splitNodes = classEntries(s1.graph, /^LTXVSeparateAVLatent$/);
	eq(splitNodes.length, 1, "注入恰一个拆流节点");
	const splitId = splitNodes[0][0];
	eqJson(linkOf(s1.graph[splitId], "av_latent"), ["226", 1], "拆流节点吃的正是一采切点本身（#226 slot 1）");
	const saved = classEntries(s1.graph, /SaveLatent/i);
	eq(saved.length, 2, "两路 SaveLatent（音、画各一路）");
	const samplesLinks = saved.map(([, node]) => linkOf(node, "samples")).sort((a, b) => a[1] - b[1]);
	eqJson(samplesLinks, [[splitId, 0], [splitId, 1]], "两个 SaveLatent 分别接拆流节点 0（画）/ 1（音）");
	eqJson(branch.saveNodes.map((entry) => entry.role), ["video", "audio"], "role 契约不变（改名按 role 落位）");
	ok(saved.every(([, node]) => String(node.inputs.filename_prefix).startsWith("dsh-comfyui/video/minimax-h3-video")), "文件名前缀仍走插件归档前缀");
	/* 一采交付链一字不动（0.8.5 全程红线） */
	eqJson(linkOf(s1.graph["253"], "samples"), ["226", 1], "一采预览仍从 #226 解码");
	eqJson(linkOf(s1.graph["254"], "samples"), ["226", 1], "音频解码链同样未动");
	eqJson(linkOf(s1.graph["264"], "images"), ["253", 0], "一采交付节点 #264 仍在原位");
	eq("140" in s1.graph, false, "二采链已被一采剪除（#140 不在一采图里 → 消费者改接自然没有目标，交付半由二采重建）");
	eqJson(danglingOf(s1.graph), [], "一采图没有悬空连线");
	const again = addStageOneLatentBranch(s1.graph, s1.latentPlan, { prefix: "dsh-comfyui/video/minimax-h3-video" });
	eq(again.branch, null, "同一张图再跑一次不重复挂支路");
	eq(again.alreadySaved, true, "重复判据认出插件自己那对（split + SaveLatent）");

	/* 未剪枝图上的消费者改接（addStageOneLatentBranch 直调）：seam 消费者改吃 video_latent */
	const injBuilt = addStageOneLatentBranch(crashedAvGraph(), injPlan, { prefix: "dsh-comfyui/video/minimax-h3-video" });
	const injSplitId = injBuilt.branch.splitNode;
	eqJson(linkOf(injBuilt.graph["140"], "latent"), [injSplitId, 0], "未剪枝图：seam 消费者 #140 的 latent 槽改接注入节点的 video_latent（输出 0）");
	ok(JSON.stringify(linkOf(injBuilt.graph["140"], "latent")) !== JSON.stringify(["226", 1]), "#140 不再直吃 #226 的裸输出（NestedTensor 不再进二采链）");
	eqJson(linkOf(injBuilt.graph[injSplitId], "av_latent"), ["226", 1], "拆流源仍是切点本身");
	ok(Number(injSplitId) > Math.max(...Object.keys(crashedAvGraph()).map(Number)), "注入节点 id 大于所有作者节点（只追加、不重排）");
	eq("144" in injBuilt.graph, true, "二采采样器保留（它吃的是拆流后的画半，拓扑经由 #140 不变）");
	eqJson(linkOf(injBuilt.graph["144"], "latent_image"), ["140", 0], "二采采样器仍从 #140 起跑（交付链拓扑不变）");

	/* ============ 3. 一采落盘：sidecar 两路齐全（0.8.1 命名契约） ============ */
	const dir1 = mkTemp("dsh-av-channel-");
	const videoPath = join(dir1, "clip.mp4");
	writeFileSync(videoPath, "mp4");
	const videoSave = branch.saveNodes.find((entry) => entry.role === "video").id;
	const audioSave = branch.saveNodes.find((entry) => entry.role === "audio").id;
	const vidLatent = join(dir1, "minimax-h3-video-latent-video_00001_.latent");
	const audLatent = join(dir1, "minimax-h3-video-latent-audio_00001_.latent");
	writeFileSync(vidLatent, "lat-v");
	writeFileSync(audLatent, "lat-a");
	const out1 = await finalizeVideoRun(s1, {
		promptId: "p-t12",
		seed: 4242,
		artifacts: [
			{ kind: "video", path: videoPath, nodeId: "264", meta: { duration: 6.2, width: 512, height: 512 } },
			{ kind: "latent", path: vidLatent, nodeId: videoSave },
			{ kind: "latent", path: audLatent, nodeId: audioSave },
		],
	}, exec, false);
	const sc1 = JSON.parse(readFileSync(join(dir1, "clip.json"), "utf8"));
	eq(out1.latentReserved, true, "回执：注入档真的预留了");
	eq(out1.latentMode, "av", "回执：av 两路");
	eq(out1.latentWarn, undefined, "预留成功就没有警告");
	eq(out1.latentShapeGuard, undefined, "注入档不带守卫标记（守卫是降级专属）");
	eq(sc1.latentReserve, true, "sidecar：这份归档承诺 latent 通道");
	eq(sc1.latentMode, "av", "sidecar：latentMode=av");
	eq(sc1.latentFile, "clip.latent", "sidecar：画半按 stem 命名（0.8.1 契约）");
	eq(sc1.latentAudioFile, "clip.audio.latent", "sidecar：音半另占 stem 名（0.8.1 契约）");
	eqJson(sc1.latentFiles, ["clip.latent", "clip.audio.latent"], "sidecar：latentFiles 列全两路");
	eq(sc1.workflow, "minimax-h3-video", "sidecar：工作流名可回溯");

	/* ============ 4. 二采 e2e：两路 LoadLatent → LTXVConcatAVLatent 装回同一槽 ============ */
	/* 用同一 baseUrl：二采半的探测应命中缓存（一采/二采不重复打网络） */
	const getsBeforeStage2 = probeGets;
	const s2 = stage1State(crashedAvGraph(), "minimax-h3-video", { baseUrl, stage2Requested: true, params: {} });
	await runSteps(s2, "two-pass-detect");
	eq(s2.latentPlan.mode, "av", "二采步级：同一可疑切点也判注入档");
	eq(s2.latentPlan.injectedSplit, true, "二采步级 plan 带 injectedSplit");
	eq(s2.avLatentCaps?.fromCache, true, "二采半的探测来自缓存（不重复打）");
	eq(probeGets, getsBeforeStage2, "二采半零新增 GET（缓存命中）");
	const planned = await planStageTwoRun(s2, videoPath, exec);
	eq(planned.latentReserve, true, "归档两路齐全 → 二采走 latent 通道");
	eq(planned.latentMode, "av", "注入档 → 二采按 av 接线");
	eq(planned.seed, 4242, "归档 seed 照常回溯");
	eq(s2.params.seed, 4242, "seed 回填进参数");

	const uploadsBefore = uploads;
	const loadNodes = await injectStage2Latent(s2, baseUrl, exec, null);
	eq(uploads - uploadsBefore, 2, "两个 latent 文件都当输入文件交了上去（av 两路）");
	eqJson(loadNodes.map(String).sort((a, b) => Number(a) - Number(b)), classEntries(s2.graph, /^LoadLatent$/).map(([id]) => id).sort((a, b) => Number(a) - Number(b)), "回填节点就是图里新增的 LoadLatent");
	const g2 = s2.graph;
	eqJson(samplerIds(g2), ["144"], "二采图里只剩二采采样器 #144");
	eq("226" in g2, false, "一采采样器整节点离开二采图（绝不重跑一采）");
	for (const gone of ["253", "254", "264"]) eq(gone in g2, false, `一采独有下游 #${gone} 一并剪除`);
	const loads = classEntries(g2, /^LoadLatent$/).sort((a, b) => Number(a[0]) - Number(b[0]));
	eq(loads.length, 2, "av 二采恰两个 LoadLatent");
	eq(loads[0][1].inputs.latent, "up-0.latent (dsh-in)", "画半 combo 按「name (subfolder)」拼法");
	eq(loads[1][1].inputs.latent, "up-1.latent (dsh-in)", "音半 combo 同上");
	const joins = classEntries(g2, /^LTXVConcatAVLatent$/);
	eq(joins.length, 1, "恰一个装回节点（核心 LTXVConcatAVLatent）");
	const joinId = joins[0][0];
	eqJson(linkOf(g2[joinId], "video_latent"), [loads[0][0], 0], "装回的画半来自第一个 LoadLatent");
	eqJson(linkOf(g2[joinId], "audio_latent"), [loads[1][0], 0], "装回的音半来自第二个 LoadLatent");
	eqJson(linkOf(g2["140"], "latent"), [joinId, 0], "seam 消费者 #140 的原槽改接装回的 latent（注入档的 wiredTo）");
	eqJson(s2.stage2.latentWiredTo, { node: "140", key: "latent" }, "回执点名接回了哪个槽");
	ok(s2.stage2.latentPruned.includes("226"), "pruned 清单含一采采样器");
	eq(classEntries(g2, /SaveLatent/i).length, 0, "二采图里一个 SaveLatent 都不留");
	eq(classEntries(g2, /^LTXVSeparateAVLatent$/).length, 0, "二采图里没有拆流节点（拆流只发生在落盘半）");
	eqJson(danglingOf(g2), [], "二采图没有悬空连线");
	for (const keep of ["223", "256", "255", "289", "261", "265", "128", "36", "37", "283", "214", "116", "115"]) {
		eq(keep in g2, true, `共享上游 #${keep} 保留（guider/噪波/条件/参考编码/二采解码链）`);
	}

	/* 缺音频侧车（队长加钉②）：归档只承诺没给齐 → 按既有语义点名报错，绝不半接 */
	const dir2 = mkTemp("dsh-av-channel-missing-audio-");
	const videoPath2 = join(dir2, "clip.mp4");
	writeFileSync(videoPath2, "mp4");
	writeFileSync(join(dir2, "clip.latent"), "lat-v-only");
	writeFileSync(join(dir2, "clip.json"), JSON.stringify({
		kind: "video", workflow: "minimax-h3-video", stage: "1", seed: 4242, videoFile: "clip.mp4",
		latentReserve: true, latentMode: "av", latentFile: "clip.latent",
	}));
	const s2b = stage1State(crashedAvGraph(), "minimax-h3-video", { baseUrl, stage2Requested: true, params: {} });
	await runSteps(s2b, "two-pass-detect");
	const plannedMissing = await planStageTwoRun(s2b, videoPath2, exec);
	eq(plannedMissing.latentReserve, false, "缺音频半 → 不承诺 latent 通道");
	ok(String(plannedMissing.latentFallback ?? "").includes("不在归档目录里"), "点名「不在归档目录里」（既有语义）");
	await throwsWith(() => applyStageTwoLatentGraph(crashedAvGraph(), s2b.twoPassInfo, s2b.latentPlan, { videoLatent: "v.latent", audioLatent: null }), "av 通道缺一路音频潜空间文件", "二采改接的兜底检查也点名缺哪一路（绝不半接、绝不裸连）");

	/* ============ 5. 探测失败的一采 e2e：整轮退回 t4 降级，交付链照常 ============ */
	const getsBeforeFail = probeGets;
	probeMode = "no-split";
	clearAvLatentCapsCache();
	const s1f = stage1State(crashedAvGraph(), "minimax-h3-video", { baseUrl });
	await runSteps(s1f, "two-pass-detect", "two-pass-latent-reserve");
	eq(s1f.avLatentCaps?.ok, false, "探测失败结果进 state（可追溯）");
	eqJson(s1f.avLatentCaps?.missingClasses, ["LTXVSeparateAVLatent"], "state 里点名缺哪个类");
	eq(s1f.latentPlan.mode, "none", "失败 → 整轮退回 t4 降级");
	eq(s1f.latentPlan.shapeGuard, true, "降级带守卫标记");
	ok(String(s1f.latentPlan.reason).includes("能力探测也没过关") && String(s1f.latentPlan.reason).includes("没有 LTXVSeparateAVLatent 这个节点类"), "一采 plan 的 reason 透传失败原因");
	eq(s1f.latentBranch, undefined, "失败 → 不注入任何支路");
	eq(classEntries(s1f.graph, /SaveLatent/i).length, 0, "失败 → 0 个 SaveLatent（绝不裸挂）");
	eqJson(linkOf(s1f.graph["253"], "samples"), ["226", 1], "交付链未动（一采照常出片）");
	const out1f = await finalizeVideoRun(s1f, {
		promptId: "p-t12-f",
		seed: 4242,
		artifacts: [{ kind: "video", path: videoPath, nodeId: "264", meta: { duration: 6, width: 512, height: 512 } }],
	}, exec, false);
	eq(out1f.latentReserved, false, "失败回执：没预留");
	eq(out1f.latentShapeGuard, true, "失败回执：守卫标记在（与普通降级可区分）");
	ok(String(out1f.latentWarn ?? "").includes("能力探测也没过关"), "latentWarn 也透传失败原因");
	eq(probeGets, getsBeforeFail + 2, "失败探测也只打一轮（失败不缓存，但本轮不再重复打）");
	probeMode = "ok";
	clearAvLatentCapsCache();

	/* ============ 6. 回执散文共存（源码钉 + 真值断言）：注入成功说明与守卫提示互斥、让位 previewDrop ============ */
	const runtimeSrc = readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8");
	ok(runtimeSrc.includes('state.latentPlan?.injectedSplit === true && typeof result.previewNote !== "string"'), "注入成功说明与守卫提示同一让位条件（previewDrop 优先，互不覆盖）");
	ok(runtimeSrc.includes("outcomes.some((outcome) => outcome.latentReserved === true) && state.latentPlan?.injectedSplit === true"), "注入说明的触发条件 = 真预留 + 注入档（与守卫分支互斥：守卫只在 shapeGuard 且没预留时说话）");
	ok(runtimeSrc.includes("本轮二采可用，推进时从这两路 latent 起跑，不会重跑一采"), "注入说明写明：本轮二采可用、不重跑一采");
	ok(runtimeSrc.includes("outcomes.some((outcome) => outcome.latentShapeGuard === true) && typeof result.previewNote !== \"string\""), "守卫提示的既有槽位原样保留（66 断言套件的源码钉不受影响）");
	ok(runtimeSrc.includes("if (state.latentPlan.shapeGuard === true && state.baseUrl)"), "探测在 two-pass-detect 里惰性触发（只有守卫命中且有服务地址才打）");
	ok(runtimeSrc.includes("probe: await probeAvLatentCapsInState(state)"), "探测结果喂回 latentChannelPlan（plan 保持纯函数）");
	eq(out1.latentReserved && out1.latentMode === "av" && !out1.latentShapeGuard, true, "§3 的真值：注入轮 = 预留 + av + 非守卫（说明分支的运行时前提成立）");
	eq(out1f.latentReserved === false && out1f.latentShapeGuard === true, true, "§5 的真值：失败轮 = 没预留 + 守卫（两分支互斥的运行时前提成立）");

	console.log(failed === 0 ? `ALL PASS (${assertions} assertions)` : `${failed}/${assertions} FAILED`);
	server.close();
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	process.exitCode = failed === 0 ? 0 : 1;
}

await main();
