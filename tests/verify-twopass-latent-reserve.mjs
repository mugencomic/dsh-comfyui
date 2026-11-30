/* verify-twopass-latent-reserve.mjs —— 0.8.1 需求1（视频二采 latent 通道）离线套件。
 *
 * 契约（0.8.1 需求 1a/1b + 队长的 av 拆流口径）：
 *  1a 一采：二采工作流的图里没有 SaveLatent 时，插件在提交前自己挂一条「存潜空间」支路，挂在
 *      「一采 sampler 喂最终输出/放大链的那个 LATENT 输出」上；最终输出链一字不动；支路不进二采图。
 *      音画（NestedTensor）潜空间核心 SaveLatent 存不下（ComfyUI nodes.py:558 调 .contiguous()），
 *      所以 av 模式先 LTXVSeparateAVLatent 拆成两路普通 latent 各存一个文件；产物落盘后按
 *      `<stem>.latent` / `<stem>.audio.latent` 改名，sidecar 记 latentMode/latentFile/latentAudioFile/
 *      latentNodeId(s)/latentFiles/latentReserve。
 *  1b 二采：归档 latent 在盘上 → 二采图必须 (i) 一采采样器连同其独有下游整体消失（绝不重跑一采），
 *      (ii) 有 LoadLatent 载入那两个文件（av 再经 LTXVConcatAVLatent 装回），输出接回一采原来交接的
 *      那个输入槽，(iii) 连线唯一、无环、不残留指向已删节点的输入。结构改不动（切点不唯一 / 消费端不是
 *      可拆流节点 / 没有二采结构）时中文点名报错，不静默退回 seed 复现。
 *  回溯：sidecar 有可用 .latent → 一律走 latent，不看当次 seed、不依赖当次会话；没有 latentFile
 *      （旧数据）→ 保持 path B 同噪波复现，不报错。
 * 运行: node tests/verify-twopass-latent-reserve.mjs → 末行 ALL PASS。
 * 全程离线：图手术是纯函数；上传走本地一次性 http 桩；写盘全在 mkdtemp，不碰仓库 store/、tmp/、sessions/。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	finalizeVideoRun,
	injectStage2Latent,
	planStageTwoRun,
	RUN_PREPARE_STEPS,
	twoPassStageOneHint,
} from "../lib/runtime.js";
import {
	addStageOneLatentBranch,
	applyStageTwoLatentGraph,
	detectTwoPass,
	latentChannelPlan,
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
const throwsWith = async (fn, needle, what) => {
	assertions += 1;
	try {
		await fn();
		failed += 1;
		console.error(`FAIL: ${what} —— 本该抛错却没有`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (!message.includes(needle)) {
			failed += 1;
			console.error(`FAIL: ${what} —— 期望文案含 ${JSON.stringify(needle)}，实得 ${JSON.stringify(message)}`);
		}
	}
};

const tempDirs = [];
const mkTemp = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};
const exec = { agent: { session: { id: "verify-t2-latent-reserve" } } };
const quietCtx = { logger: { warn: () => {}, info: () => {}, error: () => {} } };

/* ---------- graph fixtures (API format, the shape prepareGraph hands ComfyUI) ---------- */

/* The minimax-h3-video skeleton: one pass-1 SamplerCustomAdvanced whose LATENT slot 1 feeds
   LTXVSeparateAVLatent(#139) → upscaler(#140) → LTXVConcatAVLatent(#142) → pass-2 sampler(#144);
   the pass-1 preview is decoded separately (#253/#254 → #264). */
const avGraph = () => ({
	"36": { class_type: "VAELoader", inputs: { vae_name: "v.safetensors" } },
	"37": { class_type: "VAELoader", inputs: { vae_name: "a.safetensors" } },
	"128": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "h3.safetensors" } },
	"265": { class_type: "MiniMaxH3ReferenceToVideo", inputs: { prompt: "一只跑动的狗", width: 512, height: 512, clip: ["128", 1], vae: ["36", 0], audio_vae: ["37", 0] } },
	"223": { class_type: "BasicGuider", inputs: { model: ["128", 0], conditioning: ["265", 0] } },
	"256": { class_type: "RandomNoise", inputs: { noise_seed: 4242 } },
	"255": { class_type: "KSamplerSelect", inputs: { sampler_name: "euler" } },
	"261": { class_type: "BasicScheduler", inputs: { model: ["128", 0], scheduler: "simple", steps: 8, denoise: 1 } },
	"289": { class_type: "SplitSigmas", inputs: { sigmas: ["261", 0] } },
	"226": { class_type: "SamplerCustomAdvanced", inputs: { noise: ["256", 0], guider: ["223", 0], sampler: ["255", 0], sigmas: ["289", 0], latent_image: ["265", 1] } },
	"139": { class_type: "LTXVSeparateAVLatent", inputs: { av_latent: ["226", 1] } },
	"283": { class_type: "easy float", inputs: { value: 2 } },
	"140": { class_type: "MinimaxH3LatentUpscaler3D", inputs: { "mode.scale": ["283", 0], latent: ["139", 0] } },
	"142": { class_type: "LTXVConcatAVLatent", inputs: { video_latent: ["140", 0], audio_latent: ["139", 1] } },
	"144": { class_type: "SamplerCustomAdvanced", inputs: { noise: ["256", 0], guider: ["223", 0], sampler: ["255", 0], sigmas: ["289", 1], latent_image: ["142", 0] } },
	"116": { class_type: "VAEDecode", inputs: { samples: ["144", 0], vae: ["36", 0] } },
	"115": { class_type: "VAEDecodeAudio", inputs: { samples: ["144", 1], vae: ["37", 0] } },
	"214": { class_type: "VHS_VideoCombine", inputs: { images: ["116", 0], audio: ["115", 0] } },
	"253": { class_type: "VAEDecode", inputs: { samples: ["226", 1], vae: ["36", 0] } },
	"254": { class_type: "VAEDecodeAudio", inputs: { samples: ["226", 1], vae: ["37", 0] } },
	"264": { class_type: "VHS_VideoCombine", inputs: { images: ["253", 0], audio: ["254", 0] } },
});

/* A hand-built upscale two-pass (no audio stream): core KSampler → core LatentUpscale → KSampler. */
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

/* The 0.2.1 authored pair: the author already saves the pass-1 latent and already feeds their own
   LoadLatent into the upscale chain — the plugin adds nothing and only re-points that widget. */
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

/* Same authored pair, plus a second LoadLatent the author uses for something that has nothing to do
   with the amplification chain (another take, decoded and saved on its own). t7 F1: the plugin used to
   re-point EVERY LoadLatent at the filed pass-1 latent, which silently handed that unrelated branch
   the wrong latent. */
const twoLoadGraph = () => {
	const g = authoredGraph();
	g["21"] = { class_type: "LoadLatent", inputs: { latent: "other-take.latent" } };
	g["31"] = { class_type: "VAEDecode", inputs: { samples: ["21", 0], vae: ["9", 2] } };
	g["32"] = { class_type: "SaveImage", inputs: { images: ["31", 0] } };
	return g;
};

/* Two amplification entries, each reading a different pass-1 socket: no single seam to splice. */
const twoSeamGraph = () => {
	const g = plainGraph();
	g["12"] = { class_type: "LatentUpscale", inputs: { samples: ["2", 0], upscale_method: "nearest-exact", width: 256, height: 256, crop: "center" } };
	g["13"] = { class_type: "KSampler", inputs: { model: ["9", 0], seed: 7, steps: 2, cfg: 1, sampler_name: "euler", scheduler: "simple", denoise: 0.4, latent_image: ["12", 0] } };
	g["14"] = { class_type: "VAEDecode", inputs: { samples: ["13", 0], vae: ["9", 2] } };
	g["15"] = { class_type: "VHS_VideoCombine", inputs: { images: ["14", 0] } };
	return g;
};

/* A pathological amplification entry: it reads the pass-1 latent THROUGH an audio+video packer whose
   other half comes from a fresh stream, so there is no single pass-1 latent the plugin could hand it. */
const packerGraph = () => ({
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
	"90": { class_type: "EmptyLTXVLatentVideo", inputs: { width: 512, height: 512, length: 97, batch_size: 1 } },
	"142": { class_type: "LTXVConcatAVLatent", inputs: { video_latent: ["226", 1], audio_latent: ["90", 0] } },
	"150": { class_type: "MinimaxH3LatentUpscaler3D", inputs: { "mode.scale": ["283", 0], latent: ["142", 0] } },
	"144": { class_type: "SamplerCustomAdvanced", inputs: { noise: ["256", 0], guider: ["223", 0], sampler: ["255", 0], sigmas: ["289", 1], latent_image: ["150", 0] } },
	"116": { class_type: "VAEDecode", inputs: { samples: ["144", 0], vae: ["36", 0] } },
	"115": { class_type: "VAEDecodeAudio", inputs: { samples: ["144", 1], vae: ["37", 0] } },
	"214": { class_type: "VHS_VideoCombine", inputs: { images: ["116", 0], audio: ["115", 0] } },
	"253": { class_type: "VAEDecode", inputs: { samples: ["226", 1], vae: ["36", 0] } },
	"254": { class_type: "VAEDecodeAudio", inputs: { samples: ["226", 1], vae: ["37", 0] } },
	"264": { class_type: "VHS_VideoCombine", inputs: { images: ["253", 0], audio: ["254", 0] } },
});

/* ---------- small graph inspectors ---------- */
const classEntries = (graph, re) => Object.entries(graph).filter(([, node]) => re.test(node?.class_type ?? ""));
const linkOf = (node, key) => (Array.isArray(node?.inputs?.[key]) ? [String(node.inputs[key][0]), Number(node.inputs[key][1])] : null);
const ids = (entries) => entries.map(([id]) => id).sort((a, b) => Number(a) - Number(b));
const danglingOf = (graph) => {
	const bad = [];
	for (const [id, node] of Object.entries(graph)) {
		for (const [key, value] of Object.entries(node?.inputs ?? {})) {
			if (Array.isArray(value) && (typeof value[0] === "string" || typeof value[0] === "number") && graph[String(value[0])] === undefined) {
				bad.push(`#${id}.${key} ← #${value[0]}`);
			}
		}
	}
	return bad;
};
const samplerIds = (graph) => ids(classEntries(graph, /^(KSampler|KSamplerAdvanced|SamplerCustom|SamplerCustomAdvanced|H3TiledSampler)/)).filter((id) => !/Select/.test(graph[id].class_type));
const stepOf = (id) => RUN_PREPARE_STEPS.find((step) => step.id === id);

const stage1State = (graph, entryName = "minimax-h3-video") => ({
	kind: "video",
	entry: { name: entryName },
	graph,
	params: { duration: 6 },
	ctx: quietCtx,
});

async function runStageOnePrepare(graph, entryName) {
	const state = stage1State(graph, entryName);
	await stepOf("two-pass-detect").run(state);
	await stepOf("two-pass-latent-reserve").run(state);
	return state;
}

async function main() {
	/* ============ 1. 一采 1a：自动挂 SaveLatent 支路（av 合成图） ============ */
	const info = detectTwoPass(avGraph());
	eq(info.twoPass, true, "av 合成图认出二采");
	eqJson(info.stage1Samplers, ["226"], "一采采样器 = #226");
	eqJson(info.stage2Samplers, ["144"], "二采采样器 = #144（放大链下游）");
	eqJson(info.upscalerNodes, ["140"], "潜空间放大节点 = #140");
	ok(info.bypassNodes.includes("139"), "二采链把 #139 拆流节点算作 bypass（切点靠它才认得出）");

	const plan = latentChannelPlan(avGraph(), info);
	eq(plan.mode, "av", "切点落在 LTXVSeparateAVLatent → av 模式（核心 SaveLatent 存不下 NestedTensor）");
	eqJson(plan.cut, { producer: "226", slot: 1, consumer: "139", key: "av_latent" }, "切点 = 一采 sampler 喂二采链的那个 LATENT 输出与其接入槽");

	const authoredCopy = structuredClone(avGraph());
	const s1 = await runStageOnePrepare(avGraph());
	ok(JSON.stringify(s1.entry) === JSON.stringify({ name: "minimax-h3-video" }), "state.entry 未被改写");
	eqJson(latentChannelPlan(authoredCopy, s1.twoPassInfo).mode, "av", "切点在剪枝前的原图上判定（剪过就不认了）");
	ok(s1.stage1Bypassed.includes("140") && s1.stage1Bypassed.includes("144"), "一采先把二采链剪掉（SPEC §2）");

	const branch = s1.latentBranch;
	ok(branch && branch.mode === "av", "two-pass-latent-reserve 挂上了 av 支路");
	const saved = classEntries(s1.graph, /SaveLatent/i);
	eq(saved.length, 2, "av 支路新增 2 个 SaveLatent（音、画各一路）");
	const splitNodes = classEntries(s1.graph, /^LTXVSeparateAVLatent$/);
	eq(splitNodes.length, 1, "支路自己新增 1 个拆流节点（作者的 #139 已被一采剪掉）");
	const splitId = splitNodes[0][0];
	eqJson(linkOf(s1.graph[splitId], "av_latent"), ["226", 1], "拆流节点吃的正是一采 sampler 喂最终输出的那个 LATENT 输出（#226 slot 1）");
	const samplesLinks = saved.map(([, node]) => linkOf(node, "samples")).sort((a, b) => a[1] - b[1]);
	eqJson(samplesLinks, [[splitId, 0], [splitId, 1]], "两个 SaveLatent 分别接拆流节点的 0（画）/ 1（音）");
	eqJson(branch.saveNodes.map((entry) => entry.role), ["video", "audio"], "支路给两路文件标了 role，改名时不会串位");
	ok(saved.every(([, node]) => String(node.inputs.filename_prefix).startsWith("dsh-comfyui/video/minimax-h3-video")), "filename_prefix 走插件的归档前缀（rewrite-save-paths 之后加的节点自己补上）");
	eqJson(linkOf(s1.graph["253"], "samples"), ["226", 1], "最终输出链一字未动：一采预览仍从 #226 解码");
	eqJson(linkOf(s1.graph["254"], "samples"), ["226", 1], "音频解码链同样未动");
	eqJson(linkOf(s1.graph["264"], "images"), ["253", 0], "一采交付节点（VHS_VideoCombine）仍接原处");
	eq(Object.keys(s1.graph).length, Object.keys(avGraph()).length - s1.stage1Bypassed.length + 3, "一采图只多了拆流 + 2 个 SaveLatent");

	const again = addStageOneLatentBranch(s1.graph, plan, { prefix: "dsh-comfyui/video/minimax-h3-video" });
	eq(again.branch, null, "同一张图再跑一次不会重复挂支路");
	eq(again.alreadySaved, true, "重复添加的判据认出「已有 SaveLatent 接在切点上（含插件自己那对）」");
	ok(String(again.skipped).includes("不重复添加"), "不重复添加有明确说法");

	/* ============ 2. 一采落盘：改名 + sidecar 字段（av） ============ */
	const dir1 = mkTemp("dsh-latent-stage1-");
	const videoPath = join(dir1, "clip.mp4");
	writeFileSync(videoPath, "mp4");
	const videoSave = branch.saveNodes.find((entry) => entry.role === "video").id;
	const audioSave = branch.saveNodes.find((entry) => entry.role === "audio").id;
	const vidLatent = join(dir1, "minimax-h3-video-latent-video_00001_.latent");
	const audLatent = join(dir1, "minimax-h3-video-latent-audio_00001_.latent");
	writeFileSync(vidLatent, "lat-v");
	writeFileSync(audLatent, "lat-a");
	const out1 = await finalizeVideoRun(s1, {
		promptId: "p-1",
		seed: 4242,
		artifacts: [
			{ kind: "video", path: videoPath, nodeId: "264", meta: { duration: 6.2, width: 512, height: 512 } },
			{ kind: "latent", path: vidLatent, nodeId: videoSave },
			{ kind: "latent", path: audLatent, nodeId: audioSave },
		],
	}, exec, false);
	const sc1 = JSON.parse(readFileSync(join(dir1, "clip.json"), "utf8"));
	eq(sc1.latentMode, "av", "sidecar 记 latentMode=av（t4 删伴生文件按它）");
	eq(sc1.latentFile, "clip.latent", "画半按 stem 改名");
	eq(sc1.latentAudioFile, "clip.audio.latent", "音半另占一个 stem 名，不抢画半的名字");
	eq(sc1.latentNodeId, videoSave, "latentNodeId 指画半那路（0.2.1 的字段语义不变）");
	eq(sc1.latentAudioNodeId, audioSave, "latentAudioNodeId 指音半那路");
	eqJson(sc1.latentNodeIds, [videoSave, audioSave].sort((a, b) => Number(a) - Number(b)), "latentNodeIds 列全部存盘节点");
	eqJson(sc1.latentFiles, ["clip.latent", "clip.audio.latent"], "latentFiles 列全部 latent 文件（删除/画廊隐藏跟它）");
	eq(sc1.latentReserve, true, "两路都落盘 → 这份归档承诺 latent 通道");
	eq(out1.latentReserved, true, "回执说这次真预留了");
	eq(out1.latentWarn, undefined, "预留成功就不该出现警告文案");
	eq(existsSync(join(dir1, "clip.latent")), true, "画半 latent 与 sidecar 同目录");
	eq(existsSync(join(dir1, "clip.audio.latent")), true, "音半 latent 与 sidecar 同目录");
	eq(existsSync(vidLatent), false, "ComfyUI 原名的 latent 已被改名（不留重复文件）");
	eq(s1.graph[videoSave].class_type, "SaveLatent", "存盘节点就是核心 SaveLatent（不引新依赖）");

	/* ============ 3. 二采 1b：从 LoadLatent 起跑 + 剪掉整个一采（av，走真链路） ============ */
	const s2 = stage1State(avGraph());
	s2.stage2Requested = true;
	await stepOf("two-pass-detect").run(s2);
	const planned = await planStageTwoRun(s2, videoPath, exec);
	eq(planned.latentReserve, true, "归档带可用 latent → 二采走 latent 通道");
	eq(planned.latentMode, "av", "av 归档 → 二采按 av 接线");
	eq(planned.seed, 4242, "归档里的 seed 照样带着：二采那一步的噪波仍可复现（latent 通道不靠它起跑，见下一节无 seed 归档）");
	eq(s2.params.seed, 4242, "seed 回填进参数：图里共享的 RandomNoise 与一采那次同源");

	const uploads = [];
	const server = createServer((req, res) => {
		req.on("data", () => {});
		req.on("end", () => {
			const name = `up-${uploads.length}.latent`;
			uploads.push(name);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ name, subfolder: "dsh-in", type: "input" }));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const baseUrl = `http://127.0.0.1:${server.address().port}`;
	try {
		const loadNodes = await injectStage2Latent(s2, baseUrl, exec, null);
		eq(uploads.length, 2, "两个 latent 文件都当输入文件交了上去（av 两路）");
		eqJson(loadNodes.map(String).sort((a, b) => Number(a) - Number(b)), ids(classEntries(s2.graph, /^LoadLatent$/)), "injectStage2Latent 报的回填节点就是图里新增的 LoadLatent");
		eqJson(s2.stage2.injectedLoadLatentNodes.map(String).sort((a, b) => Number(a) - Number(b)), ids(classEntries(s2.graph, /^LoadLatent$/)), "二采归档能追溯是哪几个 LoadLatent 吃了这份 latent");
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
	const g2 = s2.graph;
	eq(samplerIds(g2).length, 1, "二采图里只剩一个采样器");
	eq(samplerIds(g2)[0], "144", "剩下的那一个是二采采样器 #144");
	eq("226" in g2, false, "一采采样器 #226 整节点离开二采图（绝不重跑一采）");
	for (const gone of ["253", "254", "264"]) {
		eq(gone in g2, false, `一采独有下游 #${gone} 一并剪除（一采预览不该为二采再花一次 GPU）`);
	}
	const loads = classEntries(g2, /^LoadLatent$/).sort((a, b) => Number(a[0]) - Number(b[0]));
	eq(loads.length, 2, "av 二采新增 2 个 LoadLatent");
	eq(loads[0][1].inputs.latent, "up-0.latent (dsh-in)", "LoadLatent 的 combo 值按 ComfyUI 的「name (subfolder)」拼法");
	eq(loads[1][1].inputs.latent, "up-1.latent (dsh-in)", "第二路是音频 latent");
	const joins = classEntries(g2, /^LTXVConcatAVLatent$/);
	eq(joins.length, 2, "插件新增一路 LTXVConcatAVLatent（作者的 #142 仍在原处）");
	const joinEntry = joins.find(([id]) => id !== "142");
	eqJson(linkOf(g2[joinEntry[0]], "video_latent"), [loads[0][0], 0], "装回的画半来自第一个 LoadLatent");
	eqJson(linkOf(g2[joinEntry[0]], "audio_latent"), [loads[1][0], 0], "装回的音半来自第二个 LoadLatent");
	eqJson(linkOf(g2["139"], "av_latent"), [joinEntry[0], 0], "二采链原本接一采 latent 的那个槽（#139.av_latent）改接装回的 latent");
	ok(JSON.stringify(linkOf(g2["139"], "av_latent")) !== JSON.stringify(["226", 1]), "#139 不再从一采采样器取 latent");
	eqJson(linkOf(g2["140"], "latent"), ["139", 0], "放大链下游一字不动：#140 仍取 #139 的画半");
	eqJson(linkOf(g2["142"], "audio_latent"), ["139", 1], "#142 的音半仍取 #139");
	eqJson(linkOf(g2["144"], "latent_image"), ["142", 0], "二采采样器仍从 #142 起跑");
	for (const keep of ["223", "256", "255", "289", "261", "265", "128", "36", "37", "283", "214"]) {
		eq(keep in g2, true, `共享上游 #${keep} 保留（guider/噪波/条件/参考编码仍喂二采链）`);
	}
	eq(classEntries(g2, /SaveLatent/i).length, 0, "二采图里一个 SaveLatent 都不留（0.2.1 的一采产物不重复落盘）");
	eqJson(danglingOf(g2), [], "没有指向已删节点的输入残留");
	eqJson(s2.stage2.latentWiredTo, { node: "139", key: "av_latent" }, "回执点名接回了哪个槽");
	ok(s2.stage2.latentPruned.includes("226"), "pruned 清单含一采采样器（回执可点名剪了什么）");
	eq(s2.stage2.injectedLoadLatentNodes.length, 2, "sidecar 之后能追溯这两个 LoadLatent");

	/* 支路节点即使误带进二采图也会被剪除（一采支路绝不影响二采） */
	const authoredWithBranch = addStageOneLatentBranch(avGraph(), plan, { prefix: "p" });
	const defensive = applyStageTwoLatentGraph(authoredWithBranch.graph, info, plan, { videoLatent: "v.latent", audioLatent: "a.latent" });
	eq(classEntries(defensive.graph, /SaveLatent/i).length, 0, "带着支路的图进二采 → 支路的 SaveLatent 也被剪干净");
	eq(classEntries(defensive.graph, /^LTXVSeparateAVLatent$/).length, 1, "只留作者自己的拆流节点（插件那对拆流+存盘一起走）");
	eqJson(danglingOf(defensive.graph), [], "剪掉支路后不留悬空连线");
	eq(samplerIds(defensive.graph).length, 1, "防御路径同样只剩二采采样器");

	/* ============ 4. plain 模式（单路 latent，核心 LatentUpscale 图） ============ */
	const pInfo = detectTwoPass(plainGraph());
	const pPlan = latentChannelPlan(plainGraph(), pInfo);
	eq(pPlan.mode, "plain", "放大链收普通 LATENT → plain 模式");
	eqJson(pPlan.cut, { producer: "2", slot: 0, consumer: "3", key: "samples" }, "切点认核心 LatentUpscale 的 samples 槽（不是只有 av 图能用）");
	const pState = await runStageOnePrepare(plainGraph(), "upscale-2pass");
	eq(classEntries(pState.graph, /SaveLatent/i).length, 1, "plain 支路只新增 1 个 SaveLatent");
	eqJson(linkOf(classEntries(pState.graph, /SaveLatent/i)[0][1], "samples"), ["2", 0], "samples 接一采 sampler 喂最终输出/放大链的那个 LATENT 输出");
	eqJson(linkOf(pState.graph["4"], "samples"), ["2", 0], "plain：一采解码链未动");
	eqJson(linkOf(pState.graph["5"], "images"), ["4", 0], "plain：一采交付节点未动");
	const pState2 = stage1State(plainGraph(), "upscale-2pass");
	pState2.stage2Requested = true;
	await stepOf("two-pass-detect").run(pState2);
	pState2.latentPlan = latentChannelPlan(plainGraph(), pState2.twoPassInfo);
	const pBuilt = applyStageTwoLatentGraph(pState2.graph, pState2.twoPassInfo, pState2.latentPlan, { videoLatent: "clip.latent" });
	const pLoads = classEntries(pBuilt.graph, /^LoadLatent$/);
	eq(pLoads.length, 1, "plain 二采新增 1 个 LoadLatent");
	eq(pLoads[0][1].inputs.latent, "clip.latent", "plain 的 LoadLatent 直接吃归档文件名");
	eqJson(linkOf(pBuilt.graph["3"], "samples"), [pLoads[0][0], 0], "LoadLatent 的 LATENT 输出接进二采链原来的切入槽（#3.samples）");
	eq("2" in pBuilt.graph, false, "plain：一采采样器被剪除");
	for (const gone of ["4", "5", "1"]) {
		eq(gone in pBuilt.graph, false, `plain：一采独有下游 #${gone}（含只为它存在的空 latent 源）一并剪除`);
	}
	for (const keep of ["9", "10", "11", "3", "6", "7", "8"]) {
		eq(keep in pBuilt.graph, true, `plain：二采链与共享条件链 #${keep} 保留`);
	}
	eq(classEntries(pBuilt.graph, /SaveLatent/i).length, 0, "plain：二采图里没有 SaveLatent");
	eqJson(danglingOf(pBuilt.graph), [], "plain：没有悬空连线");
	eqJson(pBuilt.branch.wiredTo, { node: "3", key: "samples" }, "plain 回执点名切入槽");

	/* ============ 5. 作者自带 Save/Load（0.2.1 path A）：复用不新增 ============ */
	const aInfo = detectTwoPass(authoredGraph());
	const aPlan = latentChannelPlan(authoredGraph(), aInfo);
	eq(aPlan.mode, "authored", "切点的上游本就是作者自己的 LoadLatent → authored 模式（复用现成节点）");
	const aState = await runStageOnePrepare(authoredGraph(), "upscale-2pass");
	eq(aState.latentBranch, undefined, "authored：插件不加第二个 SaveLatent（作者那路已经存了）");
	eq(classEntries(aState.graph, /SaveLatent/i).length, 1, "authored：一采图里仍只有作者那一个 SaveLatent");
	const aBuilt = applyStageTwoLatentGraph(authoredGraph(), aInfo, aPlan, { videoLatent: "clip.latent" });
	eq(classEntries(aBuilt.graph, /LoadLatent/i).length, 1, "authored：不新增 LoadLatent");
	eq(aBuilt.graph["20"].inputs.latent, "clip.latent", "authored：把归档文件名写进作者 LoadLatent 的 widget");
	eqJson(linkOf(aBuilt.graph["3"], "samples"), ["20", 0], "authored：作者的接线原样保留（只换文件名）");
	eq("2" in aBuilt.graph, false, "authored：一采采样器照样剪除");
	eq("30" in aBuilt.graph, false, "authored：一采的 SaveLatent 不进二采图");
	eqJson(danglingOf(aBuilt.graph), [], "authored：没有悬空连线");

	/* ====== 5b. 作者的图里有两路 LoadLatent（t7 F1 的回归面）：只改切点那一路 ====== */
	const dInfo = detectTwoPass(twoLoadGraph());
	const dPlan = latentChannelPlan(twoLoadGraph(), dInfo);
	eq(dPlan.mode, "authored", "两路 LoadLatent 也照样认 authored（切点上游仍是作者那一路）");
	eq(dPlan.cut?.producer, "20", "authored 档下 plan.cut.producer 就是切点那个 LoadLatent 的 id");
	const dSource = twoLoadGraph();
	const dBuilt = applyStageTwoLatentGraph(dSource, dInfo, dPlan, { videoLatent: "clip.latent" });
	eq(dBuilt.graph["20"].inputs.latent, "clip.latent", "5b：切点那一路 #20 换成归档文件");
	eq(dBuilt.graph["21"].inputs.latent, "other-take.latent", "5b：无关那一路 #21 的 widget 一字未改（旧实现把它也换成 clip.latent ⇒ 二采拿错潜空间）");
	eqJson(dBuilt.branch.loadNodes, ["20"], "5b：回执只报被改写的那一个加载节点");
	eq(classEntries(dBuilt.graph, /LoadLatent/i).filter(([, node]) => node?.inputs?.latent === "clip.latent").length, 1, "5b：吃了归档文件的 LoadLatent 有且只有一个");
	eqJson(linkOf(dBuilt.graph["3"], "samples"), ["20", 0], "5b：切点接线原样保留");
	eqJson(linkOf(dBuilt.graph["31"], "samples"), ["21", 0], "5b：无关那一路的接线也没被动过");
	eq(dSource["20"].inputs.latent, "stale.name.latent", "5b：传进来的图不被就地改（twopass 只写副本）");
	eqJson(danglingOf(dBuilt.graph), [], "5b：改完没有悬空连线");
	/* 切点定位不到图里的 LoadLatent：不许静默挑一个 LoadLatent，点名报错（runtime 那侧刻意让错误浮面，
	   不会悄悄退成第二次一采渲染）。 */
	const offPlan = { ...dPlan, cut: { ...dPlan.cut, producer: "99" } };
	await throwsWith(
		() => applyStageTwoLatentGraph(twoLoadGraph(), dInfo, offPlan, { videoLatent: "clip.latent" }),
		"插件不猜该改哪一路",
		"5b：切点指向图里不存在的节点 → 点名报错，不择一路改写",
	);
	const noLoadGraph = twoLoadGraph();
	for (const gone of ["20", "21", "31", "32", "3"]) delete noLoadGraph[gone];
	await throwsWith(
		() => applyStageTwoLatentGraph(noLoadGraph, dInfo, { mode: "authored", cut: { producer: "20", slot: 0, consumer: "3", key: "samples" }, reason: null }, { videoLatent: "clip.latent" }),
		"图里没有 LoadLatent 节点可以吃下一采潜空间文件",
		"5b：authored 档但图里一个 LoadLatent 都没有 → 保持原来那条点名文案",
	);

	/* ============ 6. 改不动的结构：点名原因，不静默退回 ============ */
	const tInfo = detectTwoPass(twoSeamGraph());
	const tPlan = latentChannelPlan(twoSeamGraph(), tInfo);
	eq(tPlan.mode, "none", "两处放大入口 → 不猜切点");
	ok(String(tPlan.reason).startsWith("切点不唯一"), `切点不唯一点名原因（实得 ${JSON.stringify(tPlan.reason)}）`);
	ok(String(tPlan.reason).includes("#3.samples") && String(tPlan.reason).includes("#12.samples"), "原因里列出两处入口，用户能自己去图里看");

	const kInfo = detectTwoPass(packerGraph());
	const kPlan = latentChannelPlan(packerGraph(), kInfo);
	eq(kPlan.mode, "none", "放大链读的是音画打包节点 → 一路对不上，不猜");
	ok(String(kPlan.reason).includes("该图没有二采结构"), `没有唯一切点的口径（实得 ${JSON.stringify(kPlan.reason)}）`);
	ok(String(kPlan.reason).includes("LTXVConcatAVLatent"), "原因点名是哪个节点把音、画两路并起来的，用户能自己去图里看");

	// 一采侧改不动：出图不受影响，latentReserve=false，警告点名原因（队长口径 5）
	const kState = await runStageOnePrepare(packerGraph());
	eq(kState.latentBranch, undefined, "一采：改不动时不半接（不新增节点）");
	eq(classEntries(kState.graph, /SaveLatent/i).length, 0, "一采：改不动就不加节点，也不留半条支路");
	eq(kState.latentPlan.mode, "none", "一采：plan 降级为 none，二采与回执都看得见原因");
	const dirK = mkTemp("dsh-latent-noseam-");
	const kVideo = join(dirK, "pack.mp4");
	writeFileSync(kVideo, "mp4");
	const outK = await finalizeVideoRun(kState, {
		promptId: "p-k",
		seed: 99,
		artifacts: [{ kind: "video", path: kVideo, nodeId: "264", meta: { duration: 6, width: 512, height: 512 } }],
	}, exec, false);
	ok(String(outK.latentWarn).includes("这次一采没有预留潜空间"), `改不动 → 警告说明这次没预留（实得 ${JSON.stringify(outK.latentWarn)}）`);
	ok(String(outK.latentWarn).includes("消费端不是可拆流节点"), "警告里点名是哪一类结构问题");
	ok(String(outK.latentWarn).includes("按同一噪波重跑一采"), "警告说清代价：二采会重跑一采（不承诺没有的能力）");
	eq(outK.latentReserved, false, "回执不谎报预留");
	const scK = JSON.parse(readFileSync(join(dirK, "pack.json"), "utf8"));
	eq(scK.latentReserve, false, "sidecar 不承诺 latent 通道");
	eq(scK.stage, "1", "归档仍是 stage 1（t4/面板按它渲染二采按钮）");

	// 二采侧：归档承诺过通道、文件还在盘上，但这张图改不动 → 明确报错
	const dirP = mkTemp("dsh-latent-promised-");
	const pVideo = join(dirP, "splice.mp4");
	writeFileSync(pVideo, "mp4");
	writeFileSync(join(dirP, "splice.json"), JSON.stringify({
		stage: "1", workflow: "minimax-h3-video", seed: 5150, latentReserve: true,
		latentFile: "splice.latent", latentAudioFile: "splice.audio.latent", videoFile: "splice.mp4", params: { duration: 6 },
	}));
	writeFileSync(join(dirP, "splice.latent"), "v");
	writeFileSync(join(dirP, "splice.audio.latent"), "a");
	await throwsWith(
		async () => {
			const st = stage1State(packerGraph());
			st.stage2Requested = true;
			await stepOf("two-pass-detect").run(st);
			await planStageTwoRun(st, pVideo, exec);
		},
		"无法从潜空间推进二采",
		"latent 在盘上、归档也承诺过 → 改不动就报错，不静默重跑一采",
	);
	// 同一张归档换成认得出切点的图 → 正常走 latent（证明报错针对的是结构，不是文件）
	const stOk = stage1State(avGraph());
	stOk.stage2Requested = true;
	await stepOf("two-pass-detect").run(stOk);
	const planOk = await planStageTwoRun(stOk, pVideo, exec);
	eq(planOk.latentReserve, true, "同样的归档，认得出切点的图就走 latent 通道");
	eq(planOk.latentMode, "av", "av 归档在两处都用同一路径");

	/* ============ 7. 回溯与降级 ============ */
	// (a) 另一支旧一采（不是当次会话、seed 也不同）→ 只要归档带 latent，就跳过一采
	const dirOld = mkTemp("dsh-latent-old-");
	const oldVideo = join(dirOld, "old-draw.mp4");
	writeFileSync(oldVideo, "mp4");
	writeFileSync(join(dirOld, "old-draw.json"), JSON.stringify({
		stage: "1", workflow: "minimax-h3-video", latentReserve: true, latentMode: "av",
		latentFile: "old-draw.latent", latentAudioFile: "old-draw.audio.latent", videoFile: "old-draw.mp4",
	}));
	writeFileSync(join(dirOld, "old-draw.latent"), "v");
	writeFileSync(join(dirOld, "old-draw.audio.latent"), "a");
	const stOld = stage1State(avGraph());
	stOld.stage2Requested = true;
	await stepOf("two-pass-detect").run(stOld);
	const planOld = await planStageTwoRun(stOld, oldVideo, exec);
	eq(planOld.latentReserve, true, "多次抽卡后回溯任意旧一采：归档带 latent 就跳过一采");
	eq(planOld.seed, null, "回溯不看旧归档的 seed（也不看当次的）");
	eq(planOld.latentFallback, null, "走 latent 时不该有降级原因");

	// (b) latent 文件被删 / 旧数据没有 latentFile → path B 同噪波复现，不报错
	const dirB = mkTemp("dsh-latent-pathb-");
	const bVideo = join(dirB, "gone.mp4");
	writeFileSync(bVideo, "mp4");
	writeFileSync(join(dirB, "gone.json"), JSON.stringify({
		stage: "1", workflow: "minimax-h3-video", seed: 4242, latentReserve: true,
		latentFile: "gone.latent", videoFile: "gone.mp4", params: { duration: 6, prompt: "跑" },
	}));
	const stB = stage1State(avGraph());
	stB.stage2Requested = true;
	stB.params = { duration: 8 };
	await stepOf("two-pass-detect").run(stB);
	const planB = await planStageTwoRun(stB, bVideo, exec);
	eq(planB.latentReserve, false, "latent 文件不在盘上 → 不走 latent");
	eq(planB.seed, 4242, "退回 path B：复现一采 seed");
	ok(String(planB.latentFallback).includes("不在归档目录里"), `降级原因点名缺的是哪个文件（实得 ${JSON.stringify(planB.latentFallback)}）`);
	eq(stB.params.seed, 4242, "path B 把 seed 绑回参数");
	eq(stB.params.duration, 8, "调用方其余参数保留");
	// path B 的图形态：一采采样器留下（整图复现），只剪一采的交付节点——0.2.1 的语义不能被我把关改坏
	const stB2 = stage1State(avGraph());
	stB2.stage2Requested = true;
	stB2.fromVideo = bVideo;
	stB2.exec = exec;
	await stepOf("two-pass-detect").run(stB2);
	await stepOf("two-pass-stage2-source").run(stB2);
	ok("226" in stB2.graph, "path B：一采采样器 #226 仍在图里，一采照常重跑（这就是复现路径）");
	eq("264" in stB2.graph, false, "path B：一采的交付节点仍被剪掉，二采不再产一采预览");
	ok("214" in stB2.graph, "path B：二采的交付节点保留");

	const dirC = mkTemp("dsh-latent-legacy-");
	const cVideo = join(dirC, "legacy.mp4");
	writeFileSync(cVideo, "mp4");
	writeFileSync(join(dirC, "legacy.json"), JSON.stringify({ stage: "1", workflow: "minimax-h3-video", seed: 777, videoFile: "legacy.mp4" }));
	const stC = stage1State(avGraph());
	stC.stage2Requested = true;
	await stepOf("two-pass-detect").run(stC);
	const planC = await planStageTwoRun(stC, cVideo, exec);
	eq(planC.latentReserve, false, "旧归档（没有 latentFile）→ path B 照常推进，不报错");
	eq(planC.seed, 777, "旧归档的 seed 照样复现");
	ok(String(planC.latentFallback).includes("latentFile 为空"), "旧归档的降级原因说清是没留 latent，不是坏了");

	// (c) 二采回执把降级原因带出来
	const outB = await finalizeVideoRun(stB, {
		promptId: "p-b",
		seed: 4242,
		artifacts: [{ kind: "video", path: join(dirB, "gone-stage2.mp4"), nodeId: "214", meta: {} }],
	}, exec, true);
	ok(String(outB.latentWarn).includes("不在归档目录里"), "二采产物回执也说清这次为什么重跑了一采");
	eq(outB.stage, 2, "二采归档标 stage 2");

	/* ============ 8. 真图 workflows/minimax-h3-video.json（只读静态断言） ============ */
	const realGraph = JSON.parse(readFileSync(join(import.meta.dirname, "..", "workflows", "minimax-h3-video.json"), "utf8"));
	const rInfo = detectTwoPass(realGraph);
	eq(rInfo.twoPass, true, "真图认出二采");
	eqJson(rInfo.stage1Samplers, ["226"], "真图一采采样器 = #226");
	ok(rInfo.stage2Samplers.includes("144") && rInfo.stage2Samplers.includes("326"), "真图二采采样器 = #144 与 #326（H3TiledSampler 那一路）");
	const rPlan = latentChannelPlan(realGraph, rInfo);
	eq(rPlan.mode, "av", "真图走 av 通道（#139 拆流节点收 #226 的 slot 1）");
	eqJson(rPlan.cut, { producer: "226", slot: 1, consumer: "139", key: "av_latent" }, "真图唯一切入点 = #139.av_latent ← #226:1");
	const rBuilt = addStageOneLatentBranch(realGraph, rPlan, { prefix: "dsh-comfyui/video/minimax-h3-video" });
	ok(rBuilt.branch !== null, "真图挂得上支路");
	eq(Object.keys(rBuilt.graph).length, Object.keys(realGraph).length + 3, "真图只多 3 个节点（拆流 + 2 个 SaveLatent）");
	eqJson(linkOf(rBuilt.graph["139"], "av_latent"), ["226", 1], "真图的 #139 仍接原处（支路另起一路，不抢作者的线）");
	eqJson(linkOf(rBuilt.graph["264"], "images"), ["253", 0], "真图一采交付链未动");
	eqJson(linkOf(rBuilt.graph["253"], "samples"), ["226", 1], "真图一采解码链未动");
	eqJson(linkOf(rBuilt.graph["264"], "audio"), ["254", 0], "真图一采音频链未动");
	eqJson(danglingOf(rBuilt.graph), [], "真图加支路后没有悬空连线");
	const r2 = applyStageTwoLatentGraph(realGraph, rInfo, rPlan, { videoLatent: "clip.latent", audioLatent: "clip.audio.latent" });
	eq("226" in r2.graph, false, "真图二采：#226 不在图里");
	eqJson(linkOf(r2.graph["139"], "av_latent"), [r2.branch.joinNode, 0], "真图 #139.av_latent 改接插件装回的 latent（来源不再是 #226）");
	eqJson(linkOf(r2.graph["140"], "latent"), ["139", 0], "真图放大节点 #140 接线不动");
	eqJson(linkOf(r2.graph["142"], "audio_latent"), ["139", 1], "真图 #142 音半不动");
	eqJson(linkOf(r2.graph["144"], "latent_image"), ["142", 0], "真图二采采样器 #144 仍从 #142 起跑");
	eqJson(linkOf(r2.graph["326"], "latent_image"), ["142", 0], "真图另一路 H3TiledSampler #326 同样从 #142 起跑");
	eq("265" in r2.graph, true, "真图的参考图/条件源 #265 保留（guider 还要它）");
	eq("223" in r2.graph, true, "真图 BasicGuider #223 保留");
	eq("256" in r2.graph, true, "真图 RandomNoise #256 保留（二采采样器还要噪波）");
	for (const gone of ["253", "254", "264"]) {
		eq(gone in r2.graph, false, `真图一采解码/交付节点 #${gone} 剪除`);
	}
	eq(samplerIds(r2.graph).join(","), "144,326", "真图二采只剩二采采样器");
	eq(classEntries(r2.graph, /SaveLatent/i).length, 0, "真图二采没有 SaveLatent");
	eqJson(danglingOf(r2.graph), [], "真图改接后没有悬空连线");
	eqJson(r2.branch.wiredTo, { node: "139", key: "av_latent" }, "真图回执点名接入槽");
	ok(r2.pruned.includes("226") && r2.pruned.includes("264"), "真图剪除清单点名一采采样器与一采交付节点");

	/* ============ 9. 文案与步序 ============ */
	const ids2 = RUN_PREPARE_STEPS.map((step) => step.id);
	ok(ids2.indexOf("two-pass-detect") < ids2.indexOf("two-pass-latent-reserve"), "预留步在判二采之后");
	ok(ids2.indexOf("two-pass-latent-reserve") < ids2.indexOf("rewrite-bypass"), "预留步在剪枝链之前（切点判定用原图）");
	ok(ids2.indexOf("two-pass-detect") < ids2.indexOf("opaque-nodes"), "opaque-nodes 仍在判二采之后（既有约束不被我挪走）");
	const reserve = stepOf("two-pass-latent-reserve");
	eq(reserve.applies({ kind: "video", twoPassInfo: { twoPass: true } }), true, "二采工作流的一采才挂支路");
	eq(reserve.applies({ kind: "video", stage2Requested: true, twoPassInfo: { twoPass: true } }), false, "二采不挂 SaveLatent（一采产物不重复落盘）");
	eq(reserve.applies({ kind: "image", twoPassInfo: { twoPass: true } }), false, "非视频不挂支路");
	eq(reserve.applies({ kind: "video", twoPassInfo: { twoPass: false } }), false, "不是二采工作流就不动图");

	const hintSaved = twoPassStageOneHint(info, "clip.mp4", { workflow: "minimax-h3-video", duration: 6.2, width: 512, height: 512, latentReserve: true, latentMode: "av" });
	ok(hintSaved.includes("插件已存下一采潜空间"), "预留成功就把话说明白（回执与能力一致）");
	ok(hintSaved.includes("不会重跑一采"), "告诉用户推进二采不会再花一次一采");
	ok(!hintSaved.includes("不带潜空间预留"), "不再说「本工作流不带潜空间预留」（0.8.1 之后这句是错的）");
	ok(!hintSaved.includes("重跑一采后直接推进"), "不再要求用户先重跑一采才能用 latent 通道");
	const hintMiss = twoPassStageOneHint(info, "clip.mp4", { workflow: "minimax-h3-video", duration: 6, width: 512, height: 512, latentReserve: false, latentReason: "切点不唯一（二采链在两处接一采 latent）" });
	ok(hintMiss.includes("这次没能预留潜空间") && hintMiss.includes("切点不唯一"), "没预留就点名原因");
	ok(hintMiss.includes("按同一噪波重跑一采"), "没预留就说清代价（不承诺 latent 通道）");
	ok(!hintMiss.includes("插件已存下"), "没预留不谎称存过");

	/* 一采失败降级不吞产物：改不动的图照样出图（上一节已证），这里再钉一次纯函数拒绝语义 */
	await throwsWith(() => applyStageTwoLatentGraph(twoSeamGraph(), tInfo, tPlan, { videoLatent: "x.latent" }), "无法从潜空间推进二采：切点不唯一", "纯函数层同样拒绝，不给半接的图");
	await throwsWith(() => applyStageTwoLatentGraph(avGraph(), info, plan, { videoLatent: "", audioLatent: "a" }), "没有拿到一采视频潜空间文件名", "缺画半文件名不半接");
	await throwsWith(() => applyStageTwoLatentGraph(avGraph(), info, plan, { videoLatent: "v", audioLatent: "" }), "av 通道缺一路音频潜空间文件", "av 缺音半不半接（一半通道等于没有通道）");

	console.log(`verify-twopass-latent-reserve: ${assertions} assertions, ${failed} failed`);
	if (failed > 0) process.exit(1);
	console.log("ALL PASS — 一采自动 SaveLatent 支路 / 二采从 LoadLatent 起跑 / 回溯与降级 / 改不动点名报错");
}

main()
	.catch((error) => {
		console.error(`FAIL(uncaught): ${error instanceof Error ? error.stack : String(error)}`);
		process.exitCode = 1;
	})
	.finally(() => {
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	});
