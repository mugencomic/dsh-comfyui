/* verify-latent-shape-guard.mjs —— 0.8.5 BUG1（t4）：二采 latent 落盘不再崩 NestedTensor。离线套件。
 *
 * 现场（本机 ComfyUI 0.46.0 实测，/system_stats: comfyui_version "0.46.0", pytorch 2.11.0+cu130）：
 *   一采末端崩 `AttributeError: 'NestedTensor' object has no attribute 'contiguous'`，
 *   栈顶 nodes.py:558 `output["latent_tensor"] = samples["samples"].contiguous()` —— GPU 时间已烧、
 *   产物没落盘。崩溃图的形态：一采切点（SamplerCustomAdvanced 的 LATENT 输出）下游没有
 *   LTXVSeparateAVLatent 拆流节点，直接进 MinimaxH3LatentUpscaler3D 放大链，旁边一路 VAEDecodeAudio
 *   还在吃同一个输出 —— 即 plan 判成 "plain" 但产物其实是音画一体 NestedTensor。
 * 本卡口径（保守降级）：
 *   1. 形态不能确认能被核心 SaveLatent 接受 → 不注入 latent 分支（latentChannelPlan 降级成
 *      mode "none" + shapeGuard: true），回执明确写原因与后果（本轮二采不可用），
 *      绝不让一采因末端节点异常而整体失败（一采的图、交付链一字不动）；
 *   2. 能靠核心节点拆成 plain latent（图里本来就有 LTXVSeparateAVLatent，即 av 档）→ 拆开分别存，
 *      命名契约不变（<stem>.latent / <stem>.audio.latent）；
 *   3. 注入支路只「尽力」追加在 prompt 图尾（图序靠后；不承诺先落——0.46.0 运行时
 *      ux_friendly_pick_node 优先调度 OUTPUT_NODE 类，SaveLatent 本身 OUTPUT_NODE=True，
 *      可能先于交付链执行；白烧防护由口径 1 的形态守卫保证：形态不确定绝不注入）。
 * 取证依据（fixture 复算，不许口头断言）：crashedAvGraph() 复刻涉事条目的 API 图形态 ——
 *   一采切点上游 MiniMaxH3ReferenceToVideo(#265) → 一采 SamplerCustomAdvanced(#226, LATENT slot 1)
 *   → 下游直接 MinimaxH3LatentUpscaler3D(#140)（无拆流节点）+ VAEDecode(#253)/VAEDecodeAudio(#254)
 *   同吃 #226 slot 1 → 二采 SamplerCustomAdvanced(#144)。
 * 运行: node tests/verify-latent-shape-guard.mjs → 末行 ALL PASS。全程离线，写盘只进 mkdtemp。
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	finalizeVideoRun,
	RUN_PREPARE_STEPS,
	twoPassStageOneHint,
} from "../lib/runtime.js";
import {
	addStageOneLatentBranch,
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

const tempDirs = [];
const mkTemp = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};
const quietCtx = { logger: { warn: () => {}, info: () => {}, error: () => {} } };
const exec = { agent: { session: { id: "verify-t4-shape-guard" } } };

/* ---------- 取证 fixture：崩的那类图（一采切点下游没有拆流节点） ---------- */

/* 涉事条目的 API 图形态（类名来自该图一采切点上下游）：
   #265 MiniMaxH3ReferenceToVideo → #226 SamplerCustomAdvanced（一采，LATENT 出口 slot 1）
   → #140 MinimaxH3LatentUpscaler3D 直进二采链（没有 LTXVSeparateAVLatent！）
   → #144 SamplerCustomAdvanced（二采）；#253 VAEDecode / #254 VAEDecodeAudio 同吃 #226 slot 1
   → #264 VHS_VideoCombine 一采交付。 */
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

/* 健康的 av 图（作者自己接了拆流节点，插件挂在同一切点上）：证明守卫不误伤 av 档。 */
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

/* 健康的纯 latent 手搓二采（KSampler → LatentUpscale → KSampler）：证明守卫不误伤 plain 档。 */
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

/* 作者自带 SaveLatent+LoadLatent 对（authored 档）：守卫根本不该被问到。 */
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
	/* ============ 1. 取证复算：崩图上 latentChannelPlan 判出 none + shapeGuard ============ */
	const crashed = crashedAvGraph();
	const crashedInfo = detectTwoPass(crashed);
	eq(crashedInfo.twoPass, true, "崩图认出二采结构（两段采样链都在）");
	eqJson(crashedInfo.stage1Samplers, ["226"], "一采采样器 = #226");
	eqJson(crashedInfo.stage2Samplers, ["144"], "二采采样器 = #144");
	eqJson(crashedInfo.upscalerNodes, ["140"], "潜空间放大节点 = #140（一采切点的直接下游）");

	const cPlan = latentChannelPlan(crashed, crashedInfo);
	eq(cPlan.mode, "none", "崩图：切点判成 plain 后被形态守卫降级成 none（不注入）");
	eq(cPlan.shapeGuard, true, "降级带 shapeGuard 标记（与普通「没有二采结构」可区分）");
	eq(cPlan.cut, null, "守卫降级不给切点（没有任何可拼接的 SaveLatent 方案）");
	ok(String(cPlan.reason).includes("NestedTensor"), "原因点名 NestedTensor");
	ok(String(cPlan.reason).includes("nodes.py:558"), "原因点名核心崩溃行 nodes.py:558");
	ok(String(cPlan.reason).includes("本轮二采不可用"), "原因写明后果：本轮二采不可用");
	ok(String(cPlan.reason).includes("不自动预留潜空间"), "原因写明决策：不自动预留潜空间");
	eq(crashedInfo.latentChannel.mode, "none", "detectTwoPass 内嵌的 latentChannel 同步降级");
	eq(crashedInfo.latentChannel.shapeGuard, true, "内嵌判定同样带 shapeGuard 标记");
	ok(!twoPassBadges(crashedInfo).includes("latent保存"), "崩图不再报「latent保存」徽标（旧实现会虚报）");
	ok(twoPassBadges(crashedInfo).includes("二采"), "「二采」徽标不受影响（结构仍是二采）");

	/* 证据隔一跳的负例（t10 F2）：切点直接下游没有一眼 AV 的证据 —— 放大节点换成通用 LatentUpscale，
	   唯一的音频证据也不直吃切点，而是隔一跳：切点 → #241（通用 LatentFromBatch 中转）→ VAEDecodeAudio。
	   t4 的直连扫描在这里一无所见（会漏判 → 崩 + 白烧）；t10 的有界可达扫描跨过中间通用节点必须扫到
	   这条证据 → 判 none。宁可误判（本轮二采不可用）不可漏判。注意证据链不走放大节点本身：
	   放大节点是切点（扫描在它为止，免得把二采链的音频解码误当一采证据），证据走旁边的中转。 */
	const oneHop = crashedAvGraph();
	oneHop["140"] = { class_type: "LatentUpscale", inputs: { samples: ["226", 1], upscale_method: "bislerp", width: 512, height: 512, crop: "center" } };
	oneHop["241"] = { class_type: "LatentFromBatch", inputs: { samples: ["226", 1] } };
	oneHop["254"] = { class_type: "VAEDecodeAudio", inputs: { samples: ["241", 0], vae: ["37", 0] } };
	const oneHopInfo = detectTwoPass(oneHop);
	eq(oneHopInfo.twoPass, true, "隔一跳 fixture 仍是二采结构（LatentUpscale 也是放大链）");
	const ohPlan = latentChannelPlan(oneHop, oneHopInfo);
	eq(ohPlan.mode, "none", "隔一跳：证据在下游第二跳（切点→通用中转→VAEDecodeAudio）也必须降级（F2）");
	eq(ohPlan.shapeGuard, true, "隔一跳降级同样带 shapeGuard 标记");
	ok(String(ohPlan.reason).includes("这个切点上没有拆流节点"), "隔一跳 reason 用收窄口径（F3）");

	/* 信号负例：同一切点，但没有 VAEDecodeAudio、放大链也不是 AV 族 → 守卫不拦 */
	const plainInfo = detectTwoPass(plainGraph());
	const pPlan = latentChannelPlan(plainGraph(), plainInfo);
	eq(pPlan.mode, "plain", "手搓纯 latent 二采仍是 plain（守卫不误伤）");
	eq(pPlan.shapeGuard, undefined, "plain 判定不带守卫标记");
	eqJson(pPlan.cut, { producer: "2", slot: 0, consumer: "3", key: "samples" }, "plain 切点不变");
	ok(twoPassBadges(plainInfo).includes("latent保存"), "plain 图仍报「latent保存」徽标");

	/* av 档：作者自己接了拆流节点 —— 切点消费端就是 LTXVSeparateAVLatent，守卫不参与 */
	const healthyInfo = detectTwoPass(healthyAvGraph());
	const hPlan = latentChannelPlan(healthyAvGraph(), healthyInfo);
	eq(hPlan.mode, "av", "有拆流节点的图仍是 av（拆流可用 → 拆开分别存）");
	eq(hPlan.shapeGuard, undefined, "av 判定不带守卫标记");
	ok(twoPassBadges(healthyInfo).includes("latent保存"), "av 图仍报「latent保存」徽标");

	/* authored 档：切点上游是 LoadLatent（读的是普通 .latent 文件），守卫不参与 */
	const aPlan = latentChannelPlan(authoredGraph(), detectTwoPass(authoredGraph()));
	eq(aPlan.mode, "authored", "authored 档不受守卫影响");

	/* ============ 2. 一采不受牵连：不注入、不失败、交付链一字不动 ============ */
	const s1 = await runStageOnePrepare(crashedAvGraph());
	eq(s1.latentBranch, undefined, "一采没有挂任何 latent 支路（不注入）");
	eq(s1.latentSkipped, undefined, "也不误报「跳过」（reserve 步对 none 直接不动作）");
	eq(classEntries(s1.graph, /SaveLatent/i).length, 0, "一采图里 0 个 SaveLatent（不再让核心 SaveLatent 去接 NestedTensor）");
	eq(classEntries(s1.graph, /LTXVSeparateAVLatent/i).length, 0, "一采图里 0 个拆流节点（没有可拆流证据就不补）");
	eq(s1.latentPlan?.mode, "none", "state.latentPlan 保持守卫判定");
	eq(s1.latentPlan?.shapeGuard, true, "state.latentPlan 带守卫标记");
	eqJson(linkOf(s1.graph["253"], "samples"), ["226", 1], "一采交付链未动：#253 仍从 #226 解码");
	eqJson(linkOf(s1.graph["254"], "samples"), ["226", 1], "音频解码链未动：#254 仍从 #226 解码");
	eqJson(linkOf(s1.graph["264"], "images"), ["253", 0], "一采交付节点 #264 仍在原位（一采照常出片）");
	ok(s1.graph["226"] !== undefined, "一采采样器仍在图里（绝不让一采整体失败）");
	eq(Object.keys(s1.graph).length, Object.keys(crashedAvGraph()).length - s1.stage1Bypassed.length, "一采图只做剪枝、不新增节点");

	/* ============ 3. 回执三通道点名原因与后果 ============ */
	const dir1 = mkTemp("dsh-shape-guard-");
	const videoPath = join(dir1, "clip.mp4");
	writeFileSync(videoPath, "mp4");
	const out1 = await finalizeVideoRun(s1, {
		promptId: "p-guard",
		seed: 4242,
		artifacts: [{ kind: "video", path: videoPath, nodeId: "264", meta: { duration: 6, width: 512, height: 512 } }],
	}, exec, false);
	eq(out1.latentReserved, false, "回执：这轮没预留潜空间");
	eq(out1.latentShapeGuard, true, "回执：带形态守卫标记（与普通降级可区分）");
	ok(String(out1.latentWarn ?? "").includes("这次一采没有预留潜空间"), "latentWarn 开头是既有口径");
	ok(String(out1.latentWarn ?? "").includes("NestedTensor"), "latentWarn 点名 NestedTensor 原因");
	ok(String(out1.latentWarn ?? "").includes("本轮二采不可用"), "latentWarn 写明后果：本轮二采不可用");
	ok(String(out1.latentWarn ?? "").includes("按同一噪波重跑一采"), "latentWarn 保留既有后果描述");
	const sidecar1 = JSON.parse(readFileSync(join(dir1, "clip.json"), "utf8"));
	eq(sidecar1.latentReserve, false, "sidecar: latentReserve=false（二采侧按同噪波回溯，不会扑空在半份通道上）");
	eq(sidecar1.latentFile, undefined, "sidecar: 不写 latentFile（没有任何 latent 产物）");
	ok(out1.stage === undefined || out1.stage !== 2, "这仍是一采结果，不冒充二采");

	/* stage2Hint 通道：一采结果的 hint 也带上同一原因 */
	const hint = twoPassStageOneHint(s1.twoPassInfo, videoPath, {
		workflow: "minimax-h3-video",
		duration: 6,
		width: 512,
		height: 512,
		latentReserve: sidecar1.latentReserve,
		latentMode: sidecar1.latentMode ?? null,
		latentReason: s1.latentPlan?.reason ?? null,
	});
	ok(hint.includes("这次没能预留潜空间"), "stage2Hint: 保留「这次没能预留潜空间」句式");
	ok(hint.includes("NestedTensor") && hint.includes("nodes.py:558"), "stage2Hint: 原因整句透传");
	ok(hint.includes("按同一噪波重跑一采"), "stage2Hint: 后果（同噪波重跑）仍在");

	/* 回执正文槽位（runtime source pin）：previewNote 只在守卫命中时出现，且不覆盖 previewDrop */
	const runtimeSrc = readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8");
	ok(runtimeSrc.includes("outcome.latentShapeGuard = true"), "runtime: finalizeVideoRun 把守卫事实带进 outcome");
	ok(runtimeSrc.includes('outcomes.some((outcome) => outcome.latentShapeGuard === true)'), "runtime: 回执正文只认守卫标记");
	ok(runtimeSrc.indexOf("if (warn) result.latentWarn = warn;") < runtimeSrc.indexOf("latentShapeGuard === true"), "previewNote 槽位接在 latentWarn 之后（video 分支内）");
	ok(runtimeSrc.includes('typeof result.previewNote !== "string"'), "previewNote 槽位有让位条件（不覆盖 previewDrop 已写的散文）");
	ok(runtimeSrc.includes("本轮二采不可用，如要二采请按同一噪波重跑一采后再推进"), "previewNote 正文写明原因与后果");
	const twopassSrc = readFileSync(new URL("../lib/twopass.js", import.meta.url), "utf8");
	ok(twopassSrc.includes("if (mode === \"plain\" && avShapeSuspect(g, cut))"), "twopass: 守卫只拦 plain 判定（av/authored 不经过）");
	ok(twopassSrc.includes("shapeGuard: true"), "twopass: 降级对象带 shapeGuard 标记");

	/* ============ 4. 支路只「尽力」追加图尾（0.8.5 t10 修订：不再声称调度序） ============ */
	/* 0.46.0 运行时事实（t5 复核，写入套件）：execution.py:780 只决定 pending 序；
	   comfy_execution/graph.py:325-346 的 ux_friendly_pick_node 在就绪节点里优先 OUTPUT_NODE 类，
	   而 SaveLatent（nodes.py:510）本身 OUTPUT_NODE=True——追加的支路可能先于 VAEDecode/VHS 交付链
	   执行，且核心 SaveLatent 加不出跨类依赖边，「交付先落」不可行。所以这里只钉图序
	   （支路整体排在所有作者节点之后），白烧防护由 §1 的形态守卫保证：形态不确定绝不注入。 */
	const avBuilt = addStageOneLatentBranch(healthyAvGraph(), hPlan, { prefix: "dsh-comfyui/video/minimax-h3-video" });
	ok(avBuilt.branch && avBuilt.branch.mode === "av", "av 支路照常挂上");
	const avKeys = Object.keys(avBuilt.graph);
	const branchIds = [avBuilt.branch.splitNode, ...avBuilt.branch.saveNodes.map((entry) => entry.id)].map(String);
	const firstBranchIdx = avKeys.findIndex((id) => branchIds.includes(id));
	const lastAuthoredIdx = avKeys.length - branchIds.length - 1;
	eq(firstBranchIdx, lastAuthoredIdx + 1, "注入节点整体排在所有作者节点之后（尽力图尾：prompt JSON 里支路靠后，不承诺调度先后）");
	ok(Number(avBuilt.branch.splitNode) > Math.max(...avKeys.filter((id) => !branchIds.includes(id)).map(Number)), "注入节点 id 也大于所有作者节点 id（不会插队重排）");
	const splitLink = linkOf(avBuilt.graph[avBuilt.branch.splitNode], "av_latent");
	eqJson(splitLink, ["226", 1], "拆流节点吃的仍是一采切点本身（与作者那条拆流同源）");
	eqJson(avBuilt.branch.saveNodes.map((entry) => entry.role), ["video", "audio"], "两路文件命名契约不变（<stem>.latent / <stem>.audio.latent 靠 role 落位）");

	const plainBuilt = addStageOneLatentBranch(plainGraph(), pPlan, { prefix: "dsh-comfyui/video/plain" });
	ok(plainBuilt.branch && plainBuilt.branch.mode === "plain", "plain 支路照常挂上（守卫不误伤）");
	const plainKeys = Object.keys(plainBuilt.graph);
	eq(plainKeys[plainKeys.length - 1], String(plainBuilt.branch.saveNodes[0].id), "plain 支路的 SaveLatent 也追加在图尾（尽力图尾，交付先后不作承诺——见 §4 头注释）");

	/* ============ 5. 崩图推进二采不炸一采语义：plan 已降级，无 latent 可读 ============ */
	/* 崩图的归档 latentReserve=false → 二采侧走既有 path B（同噪波重跑），不触碰注入；这里只钉
	   applyStageTwoLatentGraph 对守卫 plan 的拒绝文案走的是既有「无法从潜空间推进二采」通道。 */
	const { applyStageTwoLatentGraph } = await import("../lib/twopass.js");
	let threw = null;
	try {
		applyStageTwoLatentGraph(healthyAvGraph(), healthyInfo, cPlan, { videoLatent: "x.latent" });
	} catch (error) {
		threw = error instanceof Error ? error.message : String(error);
	}
	ok(threw !== null && threw.includes("无法从潜空间推进二采"), "守卫 plan 进二采改接会被既有中文口径点名拒绝");
	ok(threw !== null && threw.includes("NestedTensor"), "拒绝文案也点名形态原因");

	console.log(failed === 0 ? `ALL PASS (${assertions} assertions)` : `${failed}/${assertions} FAILED`);
	if (tempDirs.length) rmSync(tempDirs[0], { recursive: true, force: true });
	process.exitCode = failed === 0 ? 0 : 1;
}

await main();
