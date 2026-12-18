/* verify-temp-sink-rewrite.mjs — 0.8.5 BUG2（t6）：「ComfyUI 保存副本」保存语义开关。
 *
 * 现象（用户另一台电脑，插件 0.8.4）：产物落在 ComfyUI 自己的 output/dsh-comfyui/ 下长期堆积；
 * 插件只清自己 bundle 的 tmp，从不清 ComfyUI 侧那份。用户拍板路线 A：面板加「ComfyUI 保存副本」
 * 复选框（默认不勾选，真源只有 lib/settings.js 的 store 一处，不得做成 z Config 键）——
 *   不勾选（temp 模式）：图像交付 sink 改写成核心 PreviewImage、音频改写成核心 PreviewAudio
 *     （FLAC 128k 代价必须写进面板与文档）、VHS_VideoCombine 置 save_output=false ⇒ ComfyUI
 *     不再往 output 写中间物，工作副本落 temp/（0.46 起随启停清空，插件自己不删 ComfyUI 侧文件）；
 *   勾选（keep 模式）：保留作者原 sink 节点与原格式，只把 filename_prefix 改写成
 *     dsh-comfyui/<kind>/<stem>，并把 VHS 的 save_output 翻回 true（minimax-h3 作者设了 false，
 *     不翻勾了也没有副本）；TTS 仍走 SaveAudioAdvanced。
 * 两种模式下插件都经 /view 取回归档（type 按 history 报的值），交付与 Seeds 回执不退化；
 * latent（.latent/.audio.latent）不受开关影响，一律留在 output（二采 LoadLatent 要读）。
 * 禁止任何 ComfyUI 版本判断（无 /system_stats、无版本号分支）。
 *
 * 本套件 import 全部真实现（rewriteSinksForTempDelivery / forceVideoCombineSaveOutput /
 * isDeliverySinkNode / rewriteSavePaths / createSettingsStore / RUN_PREPARE_STEPS /
 * previewNodeIdsFromGraph / collectOutputs / dropUnneededOpaqueNodes / setSettingsStore），
 * 另配源码钉：真源唯一（settings store 一处可设，client 只有一个 POST 写点，cordis.patch.yml
 * 与 index.js 零 saveCopies）、三处既有判定联动（isDeliverySinkNode 的 dshTempSink 豁免、
 * previewNodeIdsFromGraph 区分作者预览与插件改写 sink、PROTECTED_CLASSES 兼容）、latent 不受
 * 开关影响（三处行为断言 + runtime 唯一门在 rewrite 步）、temp 说明不占 t10 的 previewNote
 * 通道（两条文案可同时成立的等价钉）、README/GUIDE 文档两处齐改。
 * 跑法：node tests/verify-temp-sink-rewrite.mjs
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createSettingsStore } from "../lib/settings.js";
import {
	TEMP_SINK_CLASSES,
	forceVideoCombineSaveOutput,
	isDeliverySinkNode,
	rewriteSavePaths,
	rewriteSinksForTempDelivery,
} from "../lib/workflows.js";
import {
	RUN_PREPARE_STEPS,
	collectOutputs,
	dropUnneededOpaqueNodes,
	previewNodeIdsFromGraph,
	previewDropNote,
	setSettingsStore,
} from "../lib/runtime.js";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const readSrc = (...parts) => readFileSync(join(ROOT, ...parts), "utf8");
const WORKFLOWS_SRC = readSrc("lib", "workflows.js");
const RUNTIME_SRC = readSrc("lib", "runtime.js");
const SETTINGS_SRC = readSrc("lib", "settings.js");
const STATUS_SRC = readSrc("lib", "routes", "status.js");
const CLIENT_SRC = readSrc("client", "index.js");
const INDEX_SRC = readSrc("index.js");
const CORDIS_SRC = readSrc("cordis.patch.yml");
const TWOPASS_SRC = readSrc("lib", "twopass.js");
const README_SRC = readSrc("README.md");
const GUIDE_SRC = readSrc("docs", "GUIDE.md");

let pass = 0;
const failures = [];
const ok = (msg, cond) => { if (cond === true) pass += 1; else failures.push(msg); };
const eq = (msg, a, b) => ok(`${msg}\n    期望 ${JSON.stringify(b)}\n    实得 ${JSON.stringify(a)}`, JSON.stringify(a) === JSON.stringify(b));
const has = (msg, needle, where) => ok(`${msg}\n    片段里找不到：${needle}`, where.includes(needle));
const notHas = (msg, needle, where) => ok(`${msg}\n    片段里不该有：${needle}`, !where.includes(needle));
const countOf = (src, needle) => (src.split(needle).length - 1);
const throws = (msg, fn) => { let threw = false; try { fn(); } catch { threw = true; } ok(msg, threw); };
const section = (title) => console.log(`\n--- ${title} ---`);

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ---- fixtures：store 八条目 sink 的真实形状（SaveImage / SaveImageAdvanced / easy imageSave /
   SaveAudioAdvanced / VHS_VideoCombine + 作者预览节点 + SaveLatent + 核心视频 saver） ---- */
const link = (id) => [id, 0];
const mixedGraph = () => ({
	"1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "model.safetensors" } },
	"2": { class_type: "KSampler", inputs: { seed: 7, model: link(1) } },
	"3": { class_type: "VAEDecode", inputs: { samples: link(2) } },
	/* SaveImage（krea2-t2i / image_minimax_h3_image_edit 形状） */
	"9": { class_type: "SaveImage", inputs: { filename_prefix: "ComfyUI", images: link(3) } },
	/* SaveImageAdvanced（qwen2.1 形状：format 点菜单仍在） */
	"10": { class_type: "SaveImageAdvanced", inputs: { filename_prefix: "Qwen_image_2.1", format: "png", images: link(3) } },
	/* easy imageSave（qwen21-edit4slot 形状：靠 filename_prefix 第二判据命中） */
	"11": { class_type: "easy imageSave", inputs: { filename_prefix: "QWEN/edit", only_preview: false, images: link(3) } },
	/* SaveAudioAdvanced（index2.5-TTS 形状） */
	"12": { class_type: "SaveAudioAdvanced", inputs: { filename_prefix: "dsh-comfyui/tmp", format: "flac", audio: link(3) } },
	/* VHS_VideoCombine（minimax-h3 形状：作者已设 save_output:false） */
	"13": { class_type: "VHS_VideoCombine", inputs: { frame_rate: 24, filename_prefix: "dsh-comfyui/tmp", format: "video/h264-mp4", save_output: false, images: link(3) } },
	/* 作者自己的预览节点（无 marker，必须保持原样） */
	"14": { class_type: "PreviewImage", inputs: { images: link(3) } },
	"15": { class_type: "PreviewAudio", inputs: { audio: link(3) } },
	/* latent：两个模式都不许动 */
	"16": { class_type: "SaveLatent", inputs: { samples: link(2), filename_prefix: "dsh-comfyui/video/minimax-h3-video" } },
	"17": { class_type: "SaveAudio", inputs: { audio: link(3), filename_prefix: "audio/take" } },
	/* 核心视频 saver（temp 开关没有它的档位，保持原样） */
	"18": { class_type: "SaveVideo", inputs: { filename_prefix: "vid", video: link(3) } },
	"19": { class_type: "SaveAnimatedWEBP", inputs: { filename_prefix: "anim", images: link(3) } },
});

const emptyStore = () => createSettingsStore(mkdtempSync(join(tmpdir(), "dsh-temp-sink-")));

section("S1 temp 模式：rewriteSinksForTempDelivery（真实现，单元级）");
{
	const graph = mixedGraph();
	const { converted } = rewriteSinksForTempDelivery(graph);
	eq("converted 共 5 条（3 图像类 sink + 2 音频 sink 含核心 SaveAudio；VHS 只翻 save_output 不换类，另行钉）", converted.map((c) => c.node), ["9", "10", "11", "12", "17"]);
	eq("SaveImage → 核心类", graph["9"].class_type, "PreviewImage");
	eq("SaveImage 输入只剩 images（前缀/formats 一并丢弃，prefix 无处可写）", graph["9"].inputs, { images: link(3) });
	eq("SaveImage 带 marker", graph["9"].properties.dshTempSink, true);
	eq("SaveImageAdvanced → 核心类", graph["10"].class_type, "PreviewImage");
	eq("SaveImageAdvanced 的 format 点菜单被丢弃", graph["10"].inputs, { images: link(3) });
	eq("easy imageSave → 核心类（wiredImages 判据）", graph["11"].class_type, "PreviewImage");
	eq("easy imageSave 输入只剩 images", graph["11"].inputs, { images: link(3) });
	eq("SaveAudioAdvanced → 核心音频类", graph["12"].class_type, "PreviewAudio");
	eq("SaveAudioAdvanced 输入只剩 audio（格式代价=核心 PreviewAudio 的 FLAC 128k，写进面板/文档）", graph["12"].inputs, { audio: link(3) });
	eq("VHS 类不变", graph["13"].class_type, "VHS_VideoCombine");
	eq("VHS save_output 被翻成 false（temp 模式：output 不再留副本）", graph["13"].inputs.save_output, false);
	eq("VHS 的 filename_prefix 保留（落 temp 的路径仍是 dsh-comfyui/video/<stem>）", graph["13"].inputs.filename_prefix, "dsh-comfyui/tmp");
	eq("核心视频 saver SaveVideo 原样", graph["18"].class_type, "SaveVideo");
	eq("核心视频 saver SaveAnimatedWEBP 原样", graph["19"].class_type, "SaveAnimatedWEBP");
	eq("SaveLatent 原样（latent 不受开关影响）", graph["16"].class_type, "SaveLatent");
	eq("SaveLatent inputs 一字不动", graph["16"].inputs, { samples: link(2), filename_prefix: "dsh-comfyui/video/minimax-h3-video" });
	eq("核心 SaveAudio 也是音频 sink → 核心音频类（temp 模式：output 不留任何音频副本）", graph["17"].class_type, "PreviewAudio");
	eq("核心 SaveAudio 输入只剩 audio", graph["17"].inputs, { audio: link(3) });
	eq("作者预览节点 PreviewImage 原样（不加 marker——0.6.0 双计修复依赖预览类输出被丢弃）", graph["14"].inputs, { images: link(3) });
	eq("作者预览节点没有 marker", graph["14"].properties?.dshTempSink, undefined);
	eq("作者预览节点 PreviewAudio 原样", graph["15"].class_type, "PreviewAudio");

	/* 幂等：再跑一遍不再改动 */
	const snapshot = JSON.stringify(graph);
	const second = rewriteSinksForTempDelivery(graph);
	eq("第二遍 converted 为空（幂等）", second.converted, []);
	eq("第二遍图字节不变", JSON.stringify(graph), snapshot);

	/* 边界 */
	eq("空图不炸", rewriteSinksForTempDelivery({}).converted, []);
	const broken = { "5": { class_type: "SaveImage", inputs: { filename_prefix: "x" } } }; // images 链缺失
	rewriteSinksForTempDelivery(broken);
	eq("链路缺失的 sink 保持原状（不产出坏节点）", broken["5"].class_type, "SaveImage");
	const opaque = { "6": { class_type: 123, inputs: null } };
	eq("opaque 条目跳过", rewriteSinksForTempDelivery(opaque).converted, []);

	eq("TEMP_SINK_CLASSES.image === PreviewImage", TEMP_SINK_CLASSES.image, "PreviewImage");
	eq("TEMP_SINK_CLASSES.audio === PreviewAudio", TEMP_SINK_CLASSES.audio, "PreviewAudio");
}

/* 0.9.7 反馈轮⑥（真机「原图不知怎么也进了托盘」的机制假设之一，队长裁定 0.9.7 T3）：
   0.9.6 的改写判据是「输入口字面叫 images/audio 且是个数组」——注意 Array.isArray 对**点菜单里的数组值**
   也成立，所以一个既不是保存节点、也没有 filename_prefix 的中间节点（比对 / 批次 / 画蒙版那一类），
   只要它的 images 口挂着两条链（典型：一条生成图 + 一条 LoadImage 的原图），就会被整段换成 PreviewImage，
   于是插件把【原图】当交付物取回来、落 tmp、进资产托盘。这一段钉的是「非交付出口绝不再被改写」。 */
section("S1b 0.9.7 反馈⑥：非交付出口不被改成 temp 投递出口（比对 / 批次 / 画蒙版那一类）");
{
	const graph = {
		"3": { class_type: "LoadImage", inputs: { image: "photo.png" } },
		"8": { class_type: "ResizeImageMaskNode", inputs: { input: link(3), width: 960, height: 2112 } },
		/* 真机那条 H3 局部重绘条目里的 #9：上口叫 image（不是 images），本来就不该被改 */
		"9": { class_type: "DrawMaskOnImage", inputs: { image: link(3), mask: link(8), color: "0, 0, 255" } },
		/* 作者预览节点：0.6.0 起就不加 marker */
		"13": { class_type: "PreviewImage", inputs: { images: link(9) } },
		"15": { class_type: "VAEDecode", inputs: { samples: link(14) } },
		/* 图上唯一的真出口 */
		"16": { class_type: "SaveImage", inputs: { images: link(15), filename_prefix: "ComfyUI" } },
		/* rgthree 比对节点：image_a=生成图、image_b=原图，另有一枚 baked 的 images 数组 widget */
		"17": {
			class_type: "Image Comparer (rgthree)",
			inputs: { image_a: link(15), image_b: link(3), rgthree_comparer: [{ url: "/view?filename=temp_a.png&type=temp" }, { url: "/view?filename=photo.png&type=input" }] },
		},
		/* 最危险的一种形状：非保存节点、无 filename_prefix，但 images 口挂着【两条】链（其中一条就是原图）
		   ⇒ 0.9.6 的 wiredImages 判据成立，会被换成 PreviewImage 并把原图交付回来。 */
		"20": { class_type: "MakeImageBatch", inputs: { images: [link(3), link(15)] } },
	};
	const { converted } = rewriteSinksForTempDelivery(graph);
	eq("只有真出口被改写（比对 / 批次 / 画蒙版 / 作者预览一个都不碰）", converted.map((c) => c.node), ["16"]);
	eq("SaveImage → PreviewImage", graph["16"].class_type, "PreviewImage");
	eq("SaveImage 带 marker", graph["16"].properties?.dshTempSink, true);
	eq("批次节点 class 不变（绝不被当成投递出口）", graph["20"].class_type, "MakeImageBatch");
	eq("批次节点 inputs 一字未改（两条链还在，包括原图那条）", graph["20"].inputs, { images: [link(3), link(15)] });
	eq("批次节点没有 marker", graph["20"].properties?.dshTempSink, undefined);
	eq("比对节点 class 不变", graph["17"].class_type, "Image Comparer (rgthree)");
	eq("比对节点 inputs 一字未改（image_a / image_b / baked widget 都还在）", graph["17"].inputs, {
		image_a: link(15),
		image_b: link(3),
		rgthree_comparer: [{ url: "/view?filename=temp_a.png&type=temp" }, { url: "/view?filename=photo.png&type=input" }],
	});
	eq("比对节点没有 marker", graph["17"].properties?.dshTempSink, undefined);
	eq("画蒙版节点 class 不变", graph["9"].class_type, "DrawMaskOnImage");
	eq("画蒙版节点 inputs 一字未改", graph["9"].inputs, { image: link(3), mask: link(8), color: "0, 0, 255" });
	eq("作者预览节点仍原样、无 marker", graph["13"].inputs, { images: link(9) });
	eq("LoadImage 原样（原图绝不进交付通道）", graph["3"].inputs, { image: "photo.png" });
	/* 源码钉：出口判定只有一把尺子（lib/workflows.js 的 isDeliverySinkNode），改写侧不得自己再写一份类名判据。
	   片段只截 rewriteSinksForTempDelivery 这一条函数体（到下一个 export 为止），免得把别处的判据算进来。 */
	const rwStart = WORKFLOWS_SRC.indexOf("export function rewriteSinksForTempDelivery(graph) {");
	ok("rewriteSinksForTempDelivery 仍可定位（源码钉的前提）", rwStart > -1);
	const rw = WORKFLOWS_SRC.slice(rwStart, WORKFLOWS_SRC.indexOf("export function forceVideoCombineSaveOutput"));
	has("改写循环显式过一遍 isDeliverySinkNode（出口判定只有一把尺子）", "if (!isDeliverySinkNode(entry)) continue;", rw);
	/* 那道闸必须在 wiredImages 判据【之前】：先过尺子，再谈「上口叫 images」——顺序反了就等于没加。 */
	ok(
		"isDeliverySinkNode 那道闸排在 wiredImages 判据之前",
		rw.indexOf("if (!isDeliverySinkNode(entry)) continue;") < rw.indexOf("const wiredImages ="),
	);
	eq("改写函数里 isDeliverySinkNode 只出现一次（闸只有一道）", countOf(rw, "isDeliverySinkNode(entry)"), 1);
	ok("片段确实覆盖了函数尾（不是空切片）", rw.includes("dshTempSink"));
}

section("S2 keep 模式：forceVideoCombineSaveOutput（真实现，单元级）");
{
	const graph = mixedGraph();
	const { flipped } = forceVideoCombineSaveOutput(graph);
	eq("只翻 VHS 一处", flipped, [{ node: "13", from: "false" }]);
	eq("minimax-h3 的 save_output:false 被翻回 true（勾选副本承诺的就是这份 output 副本）", graph["13"].inputs.save_output, true);
	eq("VHS 类不变", graph["13"].class_type, "VHS_VideoCombine");
	eq("SaveImage 不被它碰（图像类 keep 模式本来就是 Save* 直写 output）", graph["9"].inputs.save_output, undefined);
	eq("SaveLatent 不被它碰", graph["16"].inputs.filename_prefix, "dsh-comfyui/video/minimax-h3-video");
	eq("缺 save_output 的 VHS 也翻（absent）", forceVideoCombineSaveOutput({ "7": { class_type: "VHS_VideoCombine", inputs: { images: link(1) } } }).flipped, [{ node: "7", from: "absent" }]);
	eq("已是 true 的 VHS 幂等", forceVideoCombineSaveOutput(graph).flipped, []);
	const absentGraph = { "7": { class_type: "VHS_VideoCombine", inputs: { images: link(1) } } };
	forceVideoCombineSaveOutput(absentGraph);
	eq("absent → true 落地", absentGraph["7"].inputs.save_output, true);
	eq("非 API 图不炸", forceVideoCombineSaveOutput(null).flipped, []);
}

section("S3 keep 模式前缀：rewriteSavePaths 仍以 dsh-comfyui/<kind>/<stem> 改写");
{
	const graph = mixedGraph();
	const prefix = "dsh-comfyui/video/minimax-h3-video";
	const { rewrites } = rewriteSavePaths(graph, prefix);
	eq("八条 filename_prefix sink 都被改写（含 easy imageSave 第二判据、核心 SaveAudio/SaveVideo/SaveAnimatedWEBP 与 VHS——keep 模式保类只改前缀）", rewrites.map((r) => r.node), ["9", "10", "11", "12", "13", "17", "18", "19"]);
	eq("SaveImage 前缀被改写", graph["9"].inputs.filename_prefix, prefix);
	eq("easy imageSave 前缀被改写", graph["11"].inputs.filename_prefix, prefix);
	eq("VHS 前缀被改写（配合 S2 的 save_output=true 落 output）", graph["13"].inputs.filename_prefix, prefix);
	eq("作者预览节点不是 sink，不被改写", graph["14"].inputs.filename_prefix, undefined);
}

section("S4 运行时步接线：RUN_PREPARE_STEPS 真跑（store 真注入，两模式对比）");
{
	const step = RUN_PREPARE_STEPS.find((s) => s.id === "rewrite-save-paths");
	ok("rewrite-save-paths 步存在且是第一步", step !== undefined && RUN_PREPARE_STEPS[0] === step);

	/* 不勾选（默认）：sink 换核心 Preview*、VHS save_output=false、latent 原样 */
	const storeTemp = emptyStore();
	setSettingsStore(storeTemp);
	try {
		const state = { config: {}, kind: "video", entry: { name: "minimax-h3-video" }, graph: mixedGraph() };
		await step.run(state);
		const g = state.graph;
		eq("temp：SaveImage 换成 PreviewImage", g["9"].class_type, "PreviewImage");
		eq("temp：SaveAudioAdvanced 换成 PreviewAudio", g["12"].class_type, "PreviewAudio");
		eq("temp：VHS save_output=false", g["13"].inputs.save_output, false);
		eq("temp：VHS 前缀保留 savePrefixOf 的值", g["13"].inputs.filename_prefix, "dsh-comfyui/video/minimax-h3-video");
		eq("temp：SaveLatent 原样", g["16"].inputs, { samples: link(2), filename_prefix: "dsh-comfyui/video/minimax-h3-video" });
		eq("temp：作者预览节点仍无 marker", g["14"].properties?.dshTempSink, undefined);
		eq("temp：改写后的 sink 仍被 isDeliverySinkNode 认出（seed 回溯锚点不失效）", isDeliverySinkNode(g["9"]), true);
	} finally {
		setSettingsStore(null);
	}

	/* 勾选：保留 sink 类与前缀改写 + VHS save_output 翻 true */
	const storeKeep = emptyStore();
	storeKeep.applyPatch({ saveCopies: true });
	setSettingsStore(storeKeep);
	try {
		const state = { config: {}, kind: "video", entry: { name: "minimax-h3-video" }, graph: mixedGraph() };
		await step.run(state);
		const g = state.graph;
		eq("keep：SaveImage 类保留", g["9"].class_type, "SaveImage");
		eq("keep：SaveAudioAdvanced 类保留（TTS 条目仍走 SaveAudioAdvanced）", g["12"].class_type, "SaveAudioAdvanced");
		eq("keep：前缀改写成 dsh-comfyui/video/minimax-h3-video", g["9"].inputs.filename_prefix, "dsh-comfyui/video/minimax-h3-video");
		eq("keep：VHS save_output 翻回 true", g["13"].inputs.save_output, true);
		eq("keep：SaveLatent 原样（latent 不受开关影响）", g["16"].inputs, { samples: link(2), filename_prefix: "dsh-comfyui/video/minimax-h3-video" });
		eq("keep：easy imageSave 保留", g["11"].class_type, "easy imageSave");
	} finally {
		setSettingsStore(null);
	}

	/* profile 硬关（rewriteSavePath === false）：整个步不动图——既有语义保持 */
	const stateOff = { config: { rewriteSavePath: false }, kind: "video", entry: { name: "minimax-h3-video" }, graph: mixedGraph() };
	await step.run(stateOff);
	eq("硬关：图完全保持作者原样", stateOff.graph["9"].class_type, "SaveImage");
}

section("S5 真源唯一：settings store 一处可设，其它地方零写入点");
{
	const store = emptyStore();
	eq("默认 effective.saveCopies === false", store.view({}).effective.saveCopies, false);
	eq("默认 source 是 config", store.view({}).source, "config");
	store.applyPatch({ saveCopies: true });
	eq("勾选后 effective.saveCopies === true", store.view({}).effective.saveCopies, true);
	eq("勾选后 source 是 storage", store.view({}).source, "storage");
	eq("resolveSaveCopies 直读", store.resolveSaveCopies(), true);
	store.applyPatch({ saveCopies: false });
	eq("显式 false 也生效（false 是真实选择，不是缺省）", store.resolveSaveCopies(), false);
	eq("显式 false 落盘（settings.json 里存 false）", JSON.parse(readFileSync(store.filePath, "utf8")).saveCopies, false);
	throws("字符串值被拒", () => store.parsePatch({ saveCopies: "yes" }));
	throws("数字值被拒", () => store.parsePatch({ saveCopies: 1 }));
	store.applyPatch({ saveCopies: null });
	eq("null 清除恢复默认", store.resolveSaveCopies(), false);
	eq("清除后 source 回到 config", store.view({}).source, "config");
	store.applyPatch({ saveCopies: null }); // 幂等清除
	eq("幂等清除不炸", store.resolveSaveCopies(), false);

	eq("settings.js 里 resolveSaveCopies 只定义一次", countOf(SETTINGS_SRC, "function resolveSaveCopies"), 1);
	eq("settings.js 返回对象只挂一次", countOf(SETTINGS_SRC, "resolveSaveCopies,"), 1);
	eq("runtime 的开关门只出现两处（定义 + 唯一调用点）", countOf(RUNTIME_SRC, "saveCopiesEnabled"), 2);
	eq("status 回显走 resolveSaveCopies（只此一处）", countOf(STATUS_SRC, "resolveSaveCopies"), 1);
	eq("client 只有唯一 POST 写点", countOf(CLIENT_SRC, "save({ saveCopies:"), 1);
	eq("client 的 handler 只定义一次", countOf(CLIENT_SRC, "const changeSaveCopies = (next)"), 1);
	eq("client 的 useState 只定义一次", countOf(CLIENT_SRC, "const [saveCopies, setSaveCopies] = useState(false)"), 1);
	eq("cordis.patch.yml 没有 saveCopies（不得做成 z Config 键）", countOf(CORDIS_SRC, "saveCopies"), 0);
	eq("index.js 没有 saveCopies（不另设第二写入面）", countOf(INDEX_SRC, "saveCopies"), 0);
}

section("S6 三处判定联动之一：isDeliverySinkNode 的 marker 豁免");
{
	const converted = { class_type: "PreviewImage", inputs: { images: link(3) }, properties: { dshTempSink: true } };
	eq("改写后的 sink（核心类 + marker）仍被认出", isDeliverySinkNode(converted), true);
	const authorPreview = { class_type: "PreviewImage", inputs: { images: link(3) } };
	eq("作者预览节点（核心类无 marker）不是 sink", isDeliverySinkNode(authorPreview), false);
	const vhs = { class_type: "VHS_VideoCombine", inputs: { filename_prefix: "p", save_output: false, images: link(1) } };
	eq("VHS 两种模式都被认出（prefix 第二判据不变）", isDeliverySinkNode(vhs), true);
	eq("workflows.js 里 marker 写点只有一处", countOf(WORKFLOWS_SRC, "dshTempSink: true"), 1);
}

section("S7 三处判定联动之二：previewNodeIdsFromGraph 区分作者预览与插件 sink");
{
	const graph = {
		"14": { class_type: "PreviewImage", inputs: { images: link(3) } }, // 作者预览：要被丢
		"9": { class_type: "PreviewImage", inputs: { images: link(3) }, properties: { dshTempSink: true } }, // 插件 sink：不能被丢
	};
	eq("作者预览节点在剔除集里", previewNodeIdsFromGraph(graph).has("14"), true);
	eq("插件改写出来的 sink 不在剔除集里", previewNodeIdsFromGraph(graph).has("9"), false);

	/* collectOutputs 端到端：marker 决定改写 sink 的产物算不算交付（返回按 want 键组织的对象） */
	const history = { outputs: { "9": { images: [{ filename: "x.png", subfolder: "video/stem", type: "temp" }] } } };
	const withMarker = collectOutputs(history, { want: ["images"], graph });
	eq("带 marker：产物取回（count=1）", withMarker.images.length, 1);
	eq("带 marker：filename/subfolder/type 按 history 报的值（temp 也经 /view 取回）", withMarker.images[0], { filename: "x.png", subfolder: "video/stem", type: "temp", nodeId: "9" });
	const withoutMarker = collectOutputs(history, { want: ["images"], graph: { "9": { class_type: "PreviewImage", inputs: { images: link(3) } } } });
	eq("无 marker（作者预览）：仍被剔除（0.6.0 双计修复不回退）", withoutMarker.images.length, 0);
}

section("S8 三处判定联动之三：dropUnneededOpaqueNodes 的锚点不因改写失效");
{
	/* opaque 节点 = class_type 丢失的自定义节点（结构上不可发）；它在 sink 的生产者闭包里时
	   必须被保下来并报 blockers（作者要修），而不是被当死重剪掉把图剪残。 */
	const chain = () => ({
		"0": { class_type: "", inputs: {} }, // 缺失自定义节点（opaque）
		"1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "m.safetensors" } },
		"2": { class_type: "VAEDecode", inputs: { samples: link(1), aux: link(0) } },
		"9": { class_type: "PreviewImage", inputs: { images: link(2) }, properties: { dshTempSink: true } },
	});
	const kept = dropUnneededOpaqueNodes(chain());
	eq("改写 sink 带 marker：opaque 在闭包里被保住", kept.dropped, []);
	eq("改写 sink 带 marker：闭包链上的 opaque 产出 blockers（大声报错，不静默）", kept.blockers.length, 1);
	const noMarker = dropUnneededOpaqueNodes({ ...chain(), "9": { class_type: "PreviewImage", inputs: { images: link(2) } } });
	eq("无 marker：核心类无 filename_prefix，sink 认不出，opaque 被当死重剪掉（证明 marker 是必要的）", noMarker.dropped, ["0"]);
}

section("S9 PROTECTED_CLASSES / twopass 兼容（源码钉）");
{
	eq("PROTECTED_CLASSES 含 PreviewImage（temp 模式的图像 sink 类在保护集里）", TWOPASS_SRC.includes('"PreviewImage"'), true);
	eq("PROTECTED_CLASSES 含 VHS_VideoCombine（视频 sink 两模式都原类）", TWOPASS_SRC.includes('"VHS_VideoCombine"'), true);
	eq("PROTECTED_CLASSES 含 SaveLatent/LoadLatent（latent 永不被清理）", TWOPASS_SRC.includes('"SaveLatent"') && TWOPASS_SRC.includes('"LoadLatent"'), true);
	eq("twopass 步仍在 prepare 序列（two-pass-detect / two-pass-latent-reserve）", countOf(RUNTIME_SRC, '"two-pass-detect"') >= 1 && countOf(RUNTIME_SRC, '"two-pass-latent-reserve"') >= 1, true);
	eq("feedsOutput 正则仍覆盖 PreviewImage（stage1 判定不被改写破坏）", TWOPASS_SRC.includes("SaveImage|PreviewImage"), true);
}

section("S10 latent 不受开关影响（行为 + 源码钉）");
{
	const graph = { "16": { class_type: "SaveLatent", inputs: { samples: link(2), filename_prefix: "dsh-comfyui/video/x" } } };
	const snapshot = JSON.stringify(graph);
	rewriteSinksForTempDelivery(graph);
	forceVideoCombineSaveOutput(graph);
	eq("temp/keep 两个转换函数都不碰 SaveLatent", JSON.stringify(graph), snapshot);
	const store = emptyStore();
	setSettingsStore(store);
	try {
		const state = { config: {}, kind: "video", entry: { name: "x" }, graph };
		await RUN_PREPARE_STEPS.find((s) => s.id === "rewrite-save-paths").run(state);
		eq("步级：SaveLatent 两种模式原样", state.graph["16"].inputs.filename_prefix, "dsh-comfyui/video/x");
	} finally {
		setSettingsStore(null);
	}
	eq("latent 注入支路仍用 savePrefixOf（prefix 落 output，不随开关变 temp）", countOf(RUNTIME_SRC, "addStageOneLatentBranch(state.graph, plan, { prefix: savePrefixOf(state) })"), 1);
	eq("saveCopiesEnabled 的唯一调用点在 rewrite 步（latent 分支无门）", countOf(RUNTIME_SRC, "if (saveCopiesEnabled())"), 1);
	eq("rewriteSinksForTempDelivery 里 SaveLatent 跳过判据只有一处", countOf(WORKFLOWS_SRC, "/SaveLatent/i.test"), 1);
}

section("S11 面板与回显：文案 + 单向绑定");
{
	eq("面板说明句在", CLIENT_SRC.includes("默认不勾选：中间物只进 ComfyUI 的 temp 目录（随启停清理）。音频在 temp 里一律是 FLAC 128k。latent 不受影响，仍留在 output。"), true);
	eq("复选框标题在", CLIENT_SRC.includes("让 ComfyUI 在自己的 output 目录留一份副本"), true);
	eq("checkbox 绑 changeSaveCopies", CLIENT_SRC.includes("onChange: (event) => changeSaveCopies(event.target.checked)"), true);
	eq("status 回显当前生效值", STATUS_SRC.includes("saveCopies: settings.resolveSaveCopies(),"), true);
}

section("S12 无版本判断 + 文档两处齐改");
{
	for (const [name, src] of [["lib/runtime.js", RUNTIME_SRC], ["lib/workflows.js", WORKFLOWS_SRC], ["lib/routes/status.js", STATUS_SRC], ["lib/settings.js", SETTINGS_SRC], ["client/index.js", CLIENT_SRC], ["index.js", INDEX_SRC]]) {
		notHas(`${name} 不探测 /system_stats`, "/system_stats", src);
	}
	has("README §2 按新语义重写（标题换了）", "### 2. 产物按会话归档，ComfyUI 侧不再堆中间文件", README_SRC);
	notHas("README 旧 §2 标题已移除（不能只在文末追加）", "产物按会话归档，临时文件自动清理", README_SRC);
	has("README 讲默认 temp 落点", "中间物走 ComfyUI 的 `temp/` 目录", README_SRC);
	has("README 讲 0.46 起随启停清空", "0.46 起随启停自动清空", README_SRC);
	has("README 讲插件不删 ComfyUI 侧文件", "插件自己不删 ComfyUI 侧的任何文件", README_SRC);
	has("README 讲勾选后的 output 副本", "勾选后 ComfyUI 才在 `output/dsh-comfyui/<类型>/` 留一份副本", README_SRC);
	has("README 讲归档恒在插件 bundle（用户拿到的产物位置不变）", "**归档恒在插件 bundle 自己的 `sessions/<会话>/<类型>`**", README_SRC);
	has("README 讲 latent 非对称", "视频的中间 latent 不受开关影响，一律留在 `output/`", README_SRC);
	/* 用户 m01072 点名：已知限制整节取消，旧版不清 temp 压成 §2 一句；GUIDE 保留技术细节。
	   首次配置表改成「通用选项 / 每个工作流分页」小节（删 timeoutMs / rewriteSavePath 行）；
	   工作流小节改名「导出 / 增加工作流」并补 tag / skill 两段；新增「待办」小节。 */
	has("README §2 折进旧版不清 temp 一句", "旧版 ComfyUI（0.46 之前）不会自动清 temp，需要自己清理或勾选「ComfyUI 保存副本」", README_SRC);
	notHas("README 已知限制整节已取消", "## 已知限制", README_SRC);
	has("README 通用选项小节（面板分页实际字样）", "#### 通用选项（面板「通用」页）", README_SRC);
	has("README 每个工作流分页小节", "#### 每个工作流分页", README_SRC);
	has("README 保存副本按面板字样呈现", "**ComfyUI 保存副本**：默认不勾选（temp 模式", README_SRC);
	has("README 保存副本括注 saveCopies", "留一份作者原格式副本（`saveCopies`）", README_SRC);
	has("README 讲哪页英文哪页中文", "插件在 profile 侧声明的**英文**", README_SRC);
	notHas("README 用户配置表无 timeoutMs 行", "| `timeoutMs` |", README_SRC);
	notHas("README 用户配置表无 rewriteSavePath 行", "| `rewriteSavePath` |", README_SRC);
	has("README 小节改名导出/增加工作流", "## 导出 / 增加工作流", README_SRC);
	notHas("README 旧小节名已移除", "## 接入你自己的 / 别人的工作流", README_SRC);
	has("README 自动绑定改写（占位符不再是主流程）", "你只需保证图是 API 格式，不需要先写占位符", README_SRC);
	has("README 占位符压缩成附注", "高级用户可在 JSON 里用 `{{...}}` 占位符手工指定绑定", README_SRC);
	has("README tag 段（模型读元数据显式点名）", "模型按任务语义判断后**显式点名**条目，不做字符串自动匹配", README_SRC);
	has("README tag 段透明通道例子", "给 qwen2.1 打上「透明通道」", README_SRC);
	has("README skill 段透明通道开场句（逐字）", "这是一张带透明通道的图片，扁平矢量风格的圆角方形应用图标", README_SRC);
	has("README skill 段英文等价开场句", "This is a transparent-background image with an alpha channel", README_SRC);
	has("README 待办小节", "## 待办", README_SRC);
	notHas("README 待办已移除已实现的扩图适配（0.9.6 起扩图已落地）", "扩图（outpaint）工作流适配", README_SRC);
	has("README 待办姿势库", "资产托盘姿势库", README_SRC);
	has("README 讲 FLAC 128k 代价", "FLAC 128k", README_SRC);
	has("GUIDE 两种模式落点表", "### 产物落点与「ComfyUI 保存副本」", GUIDE_SRC);
	has("GUIDE temp 模式落点", "`ComfyUI/temp/dsh-comfyui/<类型>/…`", GUIDE_SRC);
	has("GUIDE keep 模式落点", "`ComfyUI/output/dsh-comfyui/<类型>/<文件名>`", GUIDE_SRC);
	has("GUIDE FLAC 128k 代价", "音频走 temp 时一律是 FLAC 128k", GUIDE_SRC);
	has("GUIDE latent 非对称", "latent（`.latent` / `.audio.latent`）不受开关影响，一律留在 `output/`", GUIDE_SRC);
	has("GUIDE 已知限制补旧版不清 temp", "旧版 ComfyUI（0.46 之前）不会自动清理 `temp/`", GUIDE_SRC);
	has("GUIDE 配置表加 saveCopies 行", "`saveCopies`（面板「ComfyUI 保存副本」）", GUIDE_SRC);
}

section("S13 既有锚点不退化 + 与 t10 previewNote 通道互不占用");
{
	eq("PREVIEW_CLASS_RE 声明仍只有一处", countOf(RUNTIME_SRC, "const PREVIEW_CLASS_RE = /^Preview/i;"), 1);
	eq("PREVIEW_CLASS_RE 引用仍共两处（0.6.0 双计套件的钉不回退）", countOf(RUNTIME_SRC, "PREVIEW_CLASS_RE"), 2);
	eq("previewNodeIdsFromGraph 仍只有一处定义", countOf(RUNTIME_SRC, "function previewNodeIdsFromGraph"), 1);
	eq("isDeliverySinkNode 的 filename_prefix 第二判据仍两处（判定+改写）", countOf(WORKFLOWS_SRC, 'typeof inputs.filename_prefix === "string"'), 2);
	eq("rewrite-save-paths 步 id 仍只有一处（步序钉依赖）", countOf(RUNTIME_SRC, '"rewrite-save-paths"'), 1);
	eq("rewriteSinksForTempDelivery 只定义一次", countOf(WORKFLOWS_SRC, "function rewriteSinksForTempDelivery"), 1);
	eq("forceVideoCombineSaveOutput 只定义一次", countOf(WORKFLOWS_SRC, "function forceVideoCombineSaveOutput"), 1);
	eq("previewDropNote 仍只定义一次（t10 的槽位没被动）", countOf(RUNTIME_SRC, "function previewDropNote"), 1);
	/* t10 把 result.previewNote 槽位占给了 latent 守卫；本卡的 temp 说明走面板+文档。
	   等价钉：previewDropNote 的函数体不含本卡任何文案 —— 两条通道独立，同时成立互不覆盖。 */
	const noteStart = RUNTIME_SRC.indexOf("function previewDropNote");
	const noteEnd = RUNTIME_SRC.indexOf("\n}", noteStart);
	const noteSrc = RUNTIME_SRC.slice(noteStart, noteEnd);
	notHas("previewNote 通道不含本卡 FLAC 文案", "FLAC", noteSrc);
	notHas("previewNote 通道不含本卡开关文案", "保存副本", noteSrc);
	eq("previewDropNote 仍可调用（真实现 import 生效）", typeof previewDropNote("x"), "string");
}

/* 收尾 */
if (existsSync(join(tmpdir(), "dsh-temp-sink-"))) rmSync(join(tmpdir(), "dsh-temp-sink-"), { recursive: true, force: true });
setSettingsStore(null);

console.log(`\n=== verify-temp-sink-rewrite: ${pass} passed, ${failures.length} failed ===`);
if (failures.length > 0) {
	for (const f of failures) console.error(`\nFAIL ${f}`);
	process.exit(1);
}
