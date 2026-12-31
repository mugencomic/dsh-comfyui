#!/usr/bin/env node
/* 1.0.2 R1/R2 —— 纯函数层：两套 Qwen 局部重绘链的检测、替换、绑定重映射、元数据与标签。
 *
 * 契约来源：docs/1.0.2-chain-replacement-design.md（T1 产物）。这一套件只钉【引擎】：
 *   ① 两套链的放大链/回补链签名检测（含混链与「只有零件没有连线」两种降级）；
 *   ② 必选节点类清单 = §3.1（稳定帧类与归一化模板不再需要的类都不算门槛，预览类也不算），
 *      并与两套模板自己对账：requiredForKit 里不能剩模板摆不出来的类（t13 review OBS-1）；
 *   ③ 可用性判定与 /object_info 探测（一发请求，假 fetchImpl，不连真机）；
 *   ④ 替换引擎：稳定帧（LoadImage / SaveImage / 三个加载器 / 文本源）一位不动，
 *      绑定按 ph 重映射、目标套没有的控件清除并 note 点名，写盘不留失效绑定；
 *   ⑤ 元数据 inpaintChain 的 sanitize / validate / matchesGraph 三件套 + save() 三态；
 *   ⑥ 链标签去旧加新（保留用户标签、8 格满拒换）；
 *   ⑦ 蒙版入口 stamp 的 landing 重写。
 * 路由层（保存期自动换链 / POST /workflows/inpaint-chain / dev 覆盖）在
 * tests/verify-1.0.2-inpaint-chain-route.mjs。
 *
 * 只读约定：仓库里的 dev/workflows/inpaint/ 两份样例与 dev/channel.json 只做【读取】当夹具，
 * 写盘只落在 os.tmpdir() 的 mkdtemp 目录；本套件不写仓库 store/、settings.json、dev/ 任何文件。
 * 跑法：node tests/verify-1.0.2-inpaint-chain.mjs → 末行 ALL PASS。全程离线，零网络。 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	INPAINT_CHAIN_AWAY_CLASSES,
	INPAINT_CHAIN_KIT_CLASSES,
	INPAINT_CHAIN_NODE_PREFIX,
	INPAINT_CHAIN_SHARED_CLASSES,
	INPAINT_CHAIN_TAGS,
	INPAINT_CHAIN_TEMPLATE_IDS,
	INPAINT_CHAIN_VARIANTS,
	applyChainTags,
	chainKitAvailability,
	chainMetaVariantMatchesGraph,
	chainPromptLiteral,
	chainStampFor,
	coreKitClassesInGraph,
	detectChainVariant,
	kitOfGraph,
	kitMissingText,
	missingCoreKitClasses,
	missingKitSentence,
	outpaintClashSentence,
	probeInpaintChainKits,
	probeUnreachableSentence,
	requiredForKit,
	swapInpaintChain,
	unrecognizedChainSentence,
} from "../lib/inpaint-chain.js";
import { INPAINT_MASK_NODE_ID, materializeInpaintMaskSource } from "../lib/inpaint.js";
import {
	TAG_MAX_COUNT,
	WorkflowValidationError,
	autoBind,
	checkBindings,
	createWorkflowStore,
	detectRewriteChain,
	INPAINT_CHAIN_NODE_PREFIX as PREFIX_FROM_STORE,
	inpaintChainMetaMatchesGraph,
	sanitizeInpaintChainMeta,
	validateInpaintChainMeta,
} from "../lib/workflows.js";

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
const has = (haystack, needle, what) => ok(String(haystack).includes(needle), `${what} —— 文案缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(haystack))}`);
const throwsWith = (fn, needles, what) => {
	assertions += 1;
	let error = null;
	try {
		fn();
	} catch (caught) {
		error = caught;
	}
	if (!(error instanceof WorkflowValidationError)) {
		failed += 1;
		console.error(`FAIL: ${what} —— 没抛 WorkflowValidationError（实得 ${String(error)}）`);
		return null;
	}
	for (const needle of needles) {
		assertions += 1;
		if (!String(error.message).includes(needle)) {
			failed += 1;
			console.error(`FAIL: ${what} —— 错误文案缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(error.message)}`);
		}
	}
	return error;
};

const ROOT = join(import.meta.dirname, "..");
const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
const clone = (value) => structuredClone(value);
const bytes = (value) => JSON.stringify(value);
const quietLog = { warn: () => {}, info: () => {}, error: () => {} };
const scratchDirs = [];
const mkTemp = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
};

/* ---------- 夹具：仓库里那两条开发通道样例（只读） -------------------------------- */

const GOOHAI = readJson("dev/workflows/inpaint/qwen21-inpaint-goohai.json");
const LAYERSTYLE = readJson("dev/workflows/inpaint/qwen21-inpaint-layerstyle.json");
const CHANNEL = readJson("dev/channel.json");
const channelEntry = (name) => CHANNEL.entries.find((row) => row.name === name) ?? null;
const GOOHAI_ENTRY = channelEntry("qwen21-inpaint-goohai");
const LAYER_ENTRY = channelEntry("qwen21-inpaint-layerstyle");
const classOf = (node) => (node && typeof node === "object" ? node.class_type : undefined);
const classesIn = (graph) => new Set(Object.values(graph).map((node) => classOf(node)));
const phOf = (bindings, ph) => bindings.filter((row) => row.ph === ph);
const STABLE_FRAME_CLASSES = ["LoadImage", "SaveImage", "CLIPLoader", "VAELoader", "UNETLoader", "PrimitiveStringMultiline"];

/** 稳定帧盘点：换链前后必须同一批 id、同一批 class、字面 widget 一个不动。 */
const stableFrames = (graph) => Object.fromEntries(Object.entries(graph).filter(([, node]) => STABLE_FRAME_CLASSES.includes(classOf(node))).map(([id, node]) => [id, { class_type: classOf(node), widgets: Object.fromEntries(Object.entries(node.inputs ?? {}).filter(([, value]) => !(Array.isArray(value) && value.length >= 2 && typeof value[1] === "number"))) }]));
/** 换链前那批稳定帧在换链后必须原样在（模板自带的 dshic_ 文本节点是新增，不算改动）。 */
const sameStableFrames = (before, after) => Object.keys(before).every((id) => after[id] !== undefined && after[id].class_type === before[id].class_type && JSON.stringify(after[id].widgets) === JSON.stringify(before[id].widgets));

console.log(`--- 0. 夹具来自 dev/channel.json（Goohai ${GOOHAI_ENTRY ? "在册" : "缺失"} / Layerstyle ${LAYER_ENTRY ? "在册" : "缺失"}）---`);
ok(GOOHAI_ENTRY !== null && LAYER_ENTRY !== null, "两条 inpaint 样例条目在开发通道里在册（T2 的交付）");
eq(GOOHAI_ENTRY?.kind, "inpaint", "goohai 样例的 kind 是 inpaint");
eqJson(GOOHAI_ENTRY?.tags, [INPAINT_CHAIN_TAGS.goohai], "通道里 goohai 条目的标签就是精确串「Goohai蒙版处理」");
eqJson(LAYER_ENTRY?.tags, [INPAINT_CHAIN_TAGS.layerstyle], "通道里 layerstyle 条目的标签就是精确串「Layerstyle蒙版处理」");

/* ---------- 1. 检测：两套链的放大链 + 回补链签名（§2.2） -------------------------- */

console.log("--- 1. detectChainVariant：签名、混链、只有零件 ---");
{
	eq(INPAINT_CHAIN_VARIANTS.length, 2, "variant 词表就是两套：goohai / layerstyle");
	eq(INPAINT_CHAIN_VARIANTS[0], "goohai", "variant id 的第一个是 goohai");
	eq(INPAINT_CHAIN_VARIANTS[1], "layerstyle", "variant id 的第二个是 layerstyle");
	eq(INPAINT_CHAIN_TAGS.goohai, "Goohai蒙版处理", "链标签精确串（goohai）与设计文档一致");
	eq(INPAINT_CHAIN_TAGS.layerstyle, "Layerstyle蒙版处理", "链标签精确串（layerstyle）与设计文档一致");
	eq(INPAINT_CHAIN_TEMPLATE_IDS.goohai, "dshic_g_v1", "模板 id（goohai）与设计文档一致");
	eq(INPAINT_CHAIN_TEMPLATE_IDS.layerstyle, "dshic_l_v1", "模板 id（layerstyle）与设计文档一致");
	eq(PREFIX_FROM_STORE, INPAINT_CHAIN_NODE_PREFIX, "模板节点前缀在 lib/workflows.js 与 lib/inpaint-chain.js 里是同一枚（单一来源）");
	eq(kitOfGraph, detectChainVariant, "kitOfGraph 是 detectChainVariant 的别名（§2.2 的两个名字都能用）");

	const g = detectChainVariant(GOOHAI);
	eq(g.variant, "goohai", "goohai 样例认出 goohai 链");
	eq(g.mixed, false, "goohai 样例不是混链");
	eq(g.anchors.length >= 1, true, "goohai 的签名有结构锚点（回补链的连线，不只是零件表）");
	ok(g.anchors.some((anchor) => anchor.kind === "edge" && anchor.where.includes("GH_CropRestore.接缝 ← GH_MaskCropV2:0") && anchor.where.includes("#252.接缝 ← #201")), "goohai 锚点之一是 GH_CropRestore.接缝 ← GH_MaskCropV2:0 那条边（按类判，落点的具体号也写进 where）");
	ok(g.anchors.some((anchor) => anchor.kind === "closure"), "goohai 另一条锚点是 GH_CropRestore 的闭包（样例导出改过 id 也认得出来）");
	eqJson(g.classes.goohai.missing, [], "goohai 样例的必选类一个不缺");
	eq(detectChainVariant(LAYERSTYLE).variant, "layerstyle", "layerstyle 样例认出 layerstyle 链");
	eq(detectChainVariant(LAYERSTYLE).mixed, false, "layerstyle 样例不是混链");
	ok(detectChainVariant(LAYERSTYLE).anchors.some((anchor) => anchor.where.includes("crop_box")), "layerstyle 锚点之一是 RestoreCropBox.crop_box ← CropByMask V2:2");
	ok(detectChainVariant(LAYERSTYLE).anchors.some((anchor) => anchor.where.includes("SetLatentNoiseMask")), "layerstyle 另一条锚点是 SetLatentNoiseMask 的上下游闭合");
	eqJson(detectChainVariant(LAYERSTYLE).classes.layerstyle.missing, [], "layerstyle 样例的必选类一个不缺");

	const plain = { "1": { class_type: "LoadImage", inputs: {} }, "2": { class_type: "VAEEncode", inputs: { pixels: ["1", 0] } }, "3": { class_type: "KSampler", inputs: { samples: ["2", 0] } }, "4": { class_type: "VAEDecode", inputs: { samples: ["3", 0] } }, "5": { class_type: "SaveImage", inputs: { images: ["4", 0] } } };
	const plainVerdict = detectChainVariant(plain);
	eq(plainVerdict.variant, null, "负控：普通「LoadImage→VAEEncode→KSampler→VAEDecode→SaveImage」不认成任何一套链");
	eq(plainVerdict.mixed, false, "负控也不是混链");

	const parts = { "1": { class_type: "GH_MaskCropV2", inputs: {} }, "2": { class_type: "GH_CropRestore", inputs: {} }, "3": { class_type: "KSampler", inputs: {} }, "4": { class_type: "SaveImage", inputs: {} } };
	const partsVerdict = detectChainVariant(parts);
	eq(partsVerdict.variant, null, "只有零星零件、没有任何连线签名 ⇒ 不认成套链（§3.5：认不出的编辑图要零行为）");
	eq(partsVerdict.anchors.length, 0, "这一支没有结构锚点");
	eq(partsVerdict.classes.goohai.found.length, 2, "零件表照样报上来（调用方能看见「有哪几枚」，只是不足以认链）");
	const halfChain = clone(GOOHAI);
	for (const id of ["268", "271", "288", "315", "348", "341"]) delete halfChain[id];
	const halfVerdict = detectChainVariant(halfChain);
	eq(halfVerdict.variant, "goohai", "用户删过几枚零件、连线签名还在 ⇒ 仍认这一套（换链按模板把缺的补回来）");
	ok(halfVerdict.classes.goohai.missing.length > 0 && halfVerdict.notes.some((note) => note.includes("原链不完整")), "这一支的 note 明说原链不完整、换链会按模板重建");
	/* §2.2 末条的另一半：用户把【连线】拆断了、但那一套的核心件还在 ⇒ 照样认这一套。
	   这一支以前要「命中过半必选类」才认，重删过的链被判成认不出 ⇒ §1.6 处置2 的归一化出口（换一次链把图
	   整理成插件模板）对这种条目是关着的。核心件清单是 §2.2 钉的三条（goohai）/ 四条（layerstyle），
	   不是 §3.1 那张判机器装没装用的全表 —— 否则 H3 那类普通编辑图会被误认成套链（§3.5 要它零行为）。 */
	const trimmedChain = {
		"8": { class_type: "UNETLoader", inputs: { unet_name: "qwen-image.safetensors" } },
		"9": { class_type: "CLIPLoader", inputs: { clip_name: "qwen-image.safetensors" } },
		"10": { class_type: "VAELoader", inputs: { vae_name: "qwen-image.safetensors" } },
		"201": { class_type: "GH_MaskCropV2", inputs: { 原像素: ["310", 0], 遮罩: ["310", 1] } },
		"252": { class_type: "GH_CropRestore", inputs: { 接缝: "0,0,0,0", 裁剪图像: ["310", 0], 还原图像: ["310", 0], 遮罩: ["310", 1] } },
		"255": { class_type: "TextEncodeQwenImage21GH", inputs: { clip: ["9", 0], prompt: "去掉它", 正面提示词: "去掉它" } },
		"310": { class_type: "LoadImage", inputs: { image: "a.png" } },
		"347": { class_type: "SaveImage", inputs: { images: ["252", 0] } },
	};
	eq(coreKitClassesInGraph(trimmedChain, "goohai"), true, "核心件判定：goohai 那三枚（裁切 / 回补 / 编码器）全在场");
	eq(coreKitClassesInGraph(trimmedChain, "layerstyle"), false, "核心件判定：layerstyle 那四枚缺一大块 ⇒ 不判给那一套");
	const trimmedVerdict = detectChainVariant(trimmedChain);
	eq(trimmedVerdict.anchors.length, 0, "这一支两条结构锚点都不成立（自证：认出来靠的是核心件，不是连线）");
	eq(trimmedVerdict.variant, "goohai", "连线拆断、核心件齐 ⇒ 仍认这一套（§2.2 末条：归一化出口开着）");
	ok(trimmedVerdict.notes.some((note) => note.includes("原链不完整")), "note 说清这条链不完整、换链会按模板重建");
	const trimmedSwap = swapInpaintChain(trimmedChain, { to: "layerstyle", kind: "inpaint", bindings: [], meta: { tags: [INPAINT_CHAIN_TAGS.goohai] }, switchedBy: "manual", fromVariant: "goohai" });
	eq(trimmedSwap.applied, true, "这种删残的链换得动（problems 空）：归一化出口是真的能用，不只是认得出来");
	eqJson(trimmedSwap.problems, [], "重删过的链换链没有 problems（旧零件成对摘掉、模板补回缺的那几枚）");
	eq(detectChainVariant(trimmedSwap.graph).variant, "layerstyle", "换完再认一次就是 layerstyle（归一化落地了）");
	eqJson(checkBindings(trimmedSwap.graph, trimmedSwap.bindings, "inpaint"), [], "归一化之后的绑定照样自洽");

	/* §2.2 裁决句：两套签名【都成立】时不是直接放弃，而是取 score 高的那一套（score = 命中类数×2 + 命中锚点数×3）；
	   只有分数并列才判混链不换。这一支故意把 layerstyle 的零件接到 goohai 样例上：goohai 那边整条链都在场
	   （命中分数明显高），所以认 goohai，note 要说清是按分数取舍的（换链会把两套零件一起摘掉）。 */
	const mergedGraph = clone(GOOHAI);
	for (const [id, node] of Object.entries({
		"9001": { class_type: "LayerUtility: CropByMask V2", inputs: { image: ["310", 0], mask: ["310", 1] } },
		"9002": { class_type: "LayerUtility: RestoreCropBox", inputs: { crop_image: ["9001", 0], mask: ["9001", 1], image: ["310", 0], crop_box: ["9001", 2] } },
		"9003": { class_type: "VAEEncode", inputs: { pixels: ["310", 0], vae: ["9004", 0] } },
		"9004": { class_type: "VAELoader", inputs: { vae_name: "x.safetensors" } },
		"9005": { class_type: "SetLatentNoiseMask", inputs: { samples: ["9003", 0], mask: ["9001", 1] } },
		"9006": { class_type: "KSampler", inputs: { samples: ["9005", 0] } },
	})) mergedGraph[id] = node;
	const mergedVerdict = detectChainVariant(mergedGraph);
	eq(mergedVerdict.variant, "goohai", "两套零件都在、goohai 命中分数更高 ⇒ 按 §2.2 取 goohai（不是直接放弃）");
	eq(mergedVerdict.mixed, false, "分数不并列就不算 mixed");
	ok(mergedVerdict.score > 0, "认出来的那一套要把 score 报上来（调用方要能复算为什么这么取）");
	ok(mergedVerdict.notes.some((note) => note.includes("命中分数") && note.includes("vs")), "note 说清是按命中分数取的、并端出两边各多少分");
	/* 真正的混链：两套的签名与命中分数【并列】—— 谁也不比谁多，插件不替你拆。
	   这张手工图刻意做成对称（各 5 枚命中类 + 各 2 条锚点 = 16 分，下面先自证夹具对称）。 */
	const tieGraph = {
		"201": { class_type: "GH_MaskCropV2", inputs: {} },
		"252": { class_type: "GH_CropRestore", inputs: { 接缝: ["201", 0] } },
		"900": { class_type: "GetImageSize", inputs: {} },
		"901": { class_type: "RandomNoise", inputs: {} },
		"902": { class_type: "PrimitiveInt", inputs: { value: 8 } },
		"1": { class_type: "LayerUtility: CropByMask V2", inputs: {} },
		"35": { class_type: "LayerUtility: RestoreCropBox", inputs: { crop_box: ["1", 2] } },
		"23": { class_type: "VAEEncode", inputs: {} },
		"24": { class_type: "SetLatentNoiseMask", inputs: { samples: ["23", 0] } },
		"40": { class_type: "SamplerCustomAdvanced", inputs: { latent_image: ["24", 0] } },
	};
	const tieVerdict = detectChainVariant(tieGraph);
	/* 两边各 5 枚命中类（goohai：裁切/回补/GetImageSize/RandomNoise + 那枚 SamplerCustomAdvanced 属 goohai 一套；
	   layerstyle：裁切/回补/VAEEncode/SetLatentNoiseMask/PrimitiveInt）+ 各 2 条锚点 ⇒ 16 分对 16 分。 */
	eq(tieVerdict.classes.goohai.found.length, tieVerdict.classes.layerstyle.found.length, "并列夹具：两套的命中类数一样（先自证夹具是对称的）");
	eq(tieVerdict.anchors.length, 4, "并列夹具：两套各命中两条结构锚点（自证）");
	eq(tieVerdict.mixed, true, "两套签名同时成立且分数并列 ⇒ mixed:true（混链，谁也不能换）");
	eq(tieVerdict.variant, null, "混链的 variant 是 null（调用方只能放弃）");
	ok(tieVerdict.notes.some((note) => note.includes("混在一起")), "混链的 note 说清为什么不敢动");
	eq(detectChainVariant(null).variant, null, "非图输入（null）不炸，按认不出处理");
}

/* ---------- 2. 必选节点类清单 = §3.1 + 可用性判定 -------------------------------- */

console.log("--- 2. requiredForKit / chainKitAvailability（稳定帧与预览类都不算门槛）---");
{
	/* t13 review OBS-1：这条清单【不含】GulfSeaImageMergeMask —— 样例上有（#204，绿色标记支路上的合成遮罩节点），
	   但 N-1 归一化之后 goohai 模板自己不摆它（§1.5 处置 2）。拿它当「这台机器有没有 goohai 套」的门槛，
	   就会把装了 GH_* 三件套的正常机器误判成不完整、另一套齐全时保存期把正常 goohai 图自动换成 layerstyle。
	   它还留在 INPAINT_CHAIN_KIT_CLASSES 里：换链时要靠器官类表把样例上那枚旧节点扫掉。 */
	const GOOHAI_REQUIRED = ["GH_MaskCropV2", "图像缩放范围孤海", "图像缩放V2_孤海", "GH_CropRestore", "TextEncodeQwenImage21GH", "GetImageSize", "RandomNoise", "KSamplerSelect", "ManualSigmas", "BasicGuider", "SamplerCustomAdvanced"];
	const LAYER_REQUIRED = ["GrowMaskWithBlur", "LayerUtility: CropByMask V2", "LayerUtility: ImageScaleByAspectRatio V2", "VAEEncode", "SetLatentNoiseMask", "TextEncodeQwenImage21", "KSampler", "ResizeImageMaskNode", "LayerUtility: RestoreCropBox", "PrimitiveInt"];
	eqJson(requiredForKit("goohai"), GOOHAI_REQUIRED, "goohai 的必选类清单与设计文档 §3.1 逐字一致");
	eqJson(requiredForKit("layerstyle"), LAYER_REQUIRED, "layerstyle 的必选类清单与设计文档 §3.1 逐字一致");
	eqJson(requiredForKit("nope"), [], "不认识的 variant ⇒ 必选类空表（不猜）");
	eq(GOOHAI_REQUIRED.length, 11, "goohai 的门槛类是 11 枚（样例上出现过 12 枚器官类，归一化删掉的那枚不进门槛）");
	ok(INPAINT_CHAIN_AWAY_CLASSES.includes("GulfSeaImageMergeMask"), "归一化排除表点名 GulfSeaImageMergeMask（为什么它不算门槛，代码里要有出处）");
	ok(INPAINT_CHAIN_KIT_CLASSES.goohai.includes("GulfSeaImageMergeMask"), "但它仍在器官类表里：换链要把样例上那枚 #204 扫掉，少扫就留断线");
	for (const shared of ["LoadImage", "SaveImage", "UNETLoader", "CLIPLoader", "VAELoader", "VAEDecode", "PrimitiveStringMultiline"]) {
		ok(!GOOHAI_REQUIRED.includes(shared) && !LAYER_REQUIRED.includes(shared), `稳定帧类 ${shared} 不进必选清单（换链不能拿它当门槛）`);
	}
	for (const away of ["ComfySwitchNode", "QwenImagePromptOptimizer", "GoohaiAnyExists", "GoohaiDisplayAny", "GoohaiUniversalSlider", "EmptyImage", "PreviewImage", "GulfSeaImageMergeMask"]) {
		ok(!GOOHAI_REQUIRED.includes(away) && !LAYER_REQUIRED.includes(away), `归一化后不再需要的类 ${away} 不进必选清单（样例里有、模板里没有）`);
	}
	for (const variant of INPAINT_CHAIN_VARIANTS) {
		const templateClasses = new Set(Object.values(INPAINT_CHAIN_KIT_CLASSES[variant]));
		for (const classType of requiredForKit(variant)) ok(templateClasses.has(classType), `（对照）${variant} 的必选类 ${classType} 在器官类表里`);
	}

	const full = {};
	for (const variant of INPAINT_CHAIN_VARIANTS) for (const classType of requiredForKit(variant)) full[classType] = { input: { required: {} } };
	const all = chainKitAvailability(full);
	eq(all.ok, true, "整套节点都在 ⇒ 探测确定");
	eq(all.kits.goohai.available, true, "goohai 套在这台机器上可用");
	eq(all.kits.layerstyle.available, true, "layerstyle 套在这台机器上可用");
	eqJson(all.kits.goohai.missing, [], "goohai 没有缺类");
	eqJson(all.kits.layerstyle.missing, [], "layerstyle 没有缺类");
	eq(all.kits.goohai.total, GOOHAI_REQUIRED.length, "goohai 的判定范围就是那 11 枚（不是整张样例类表）");
	eq(all.kits.layerstyle.total, LAYER_REQUIRED.length, "layerstyle 的判定范围就是那 10 枚");

	/* 对账（t13 OBS-1 的正钉）：requiredForKit 的每一项，模板自己必须摆得出来。
	   走的是真的替换路径（不是抄一遍常量表）：两套各换一次，再看【模板节点】(dshic_* ) 的类集合。 */
	const reconcileG = swapInpaintChain(clone(GOOHAI), { to: "layerstyle", kind: "inpaint", bindings: [], meta: { tags: [INPAINT_CHAIN_TAGS.goohai] }, switchedBy: "manual", fromVariant: "goohai" });
	const reconcileL = swapInpaintChain(clone(LAYERSTYLE), { to: "goohai", kind: "inpaint", bindings: [], meta: { tags: [INPAINT_CHAIN_TAGS.layerstyle] }, switchedBy: "manual", fromVariant: "layerstyle" });
	eq(reconcileG.applied, true, "对账夹具：goohai→layerstyle 换得动（problems: " + JSON.stringify(reconcileG.problems) + "）");
	eq(reconcileL.applied, true, "对账夹具：layerstyle→goohai 换得动（problems: " + JSON.stringify(reconcileL.problems) + "）");
	for (const [variant, swapped] of [["layerstyle", reconcileG], ["goohai", reconcileL]]) {
		const templateClasses = new Set(Object.entries(swapped.graph).filter(([id]) => id.startsWith(INPAINT_CHAIN_NODE_PREFIX)).map(([, node]) => classOf(node)));
		ok(templateClasses.size > 0, `${variant} 的模板节点盘点不为空（换出来的图里确实有 ${INPAINT_CHAIN_NODE_PREFIX}* 节点）`);
		const absent = requiredForKit(variant).filter((classType) => templateClasses.has(classType) !== true);
		eqJson(absent, [], `${variant}：requiredForKit 与模板类集合对账（模板摆不出来的类不能当可用性门槛）`);
	}
	/* 归一化后的 goohai 模板图上本来就没有那枚孤海合成类 ⇒ 检测与可用性都不能因为它判这条链不完整。 */
	ok(classesIn(reconcileL.graph).has("GulfSeaImageMergeMask") !== true, "换出来的 goohai 模板图上没有 GulfSeaImageMergeMask（模板不摆它）");
	eq(detectChainVariant(reconcileL.graph).variant, "goohai", "模板图上缺那枚合成类也照样认得出 goohai 链（检测不拿它当核心件）");
	ok(missingCoreKitClasses(reconcileL.graph, "goohai").length === 0, "模板图对 goohai 的核心件判定没有缺口");
	/* 误伤场景（reviewer 那一发探针的口径）：这台机器装了样例上整套孤海/Qwen 零件，唯独没装 GulfSeaImageMergeMask。 */
	const ghMachineNoGulfSea = {};
	for (const classType of INPAINT_CHAIN_KIT_CLASSES.goohai) ghMachineNoGulfSea[classType] = { input: { required: {} } };
	for (const classType of INPAINT_CHAIN_SHARED_CLASSES) ghMachineNoGulfSea[classType] = { input: { required: {} } };
	delete ghMachineNoGulfSea.GulfSeaImageMergeMask;
	for (const classType of LAYER_REQUIRED) ghMachineNoGulfSea[classType] = { input: { required: {} } };
	const ghOnlyMachine = chainKitAvailability(ghMachineNoGulfSea);
	eqJson(ghOnlyMachine.kits.goohai.missing, [], "只缺 GulfSeaImageMergeMask 的机器：goohai 没有『缺类』可点名（这一发就是 OBS-1 的误伤）");
	eq(ghOnlyMachine.kits.goohai.available, true, "只缺 GulfSeaImageMergeMask 的机器仍然算装了 goohai 套");
	eq(ghOnlyMachine.kits.layerstyle.available, true, "同一台机器上 layerstyle 也可用 ⇒ 但当前套可用，保存期就没有换套的理由（走的是写元数据那支）");
	ok(ghOnlyMachine.kits.goohai.total === GOOHAI_REQUIRED.length, "这一发的判定范围仍是那 11 枚（没把合成类偷偷加回门槛）");

	const half = clone(full);
	delete half.GH_CropRestore;
	delete half.PrimitiveInt;
	const partial = chainKitAvailability(half);
	eq(partial.kits.goohai.available, false, "缺 GH_CropRestore ⇒ goohai 套不可用（放大链与回补链必须成对，缺一不换）");
	eqJson(partial.kits.goohai.missing, ["GH_CropRestore"], "缺哪一枚要点名（中文回执要写给用户看）");
	eq(partial.kits.layerstyle.available, false, "缺 PrimitiveInt ⇒ layerstyle 套也不可用");
	eqJson(partial.kits.layerstyle.missing, ["PrimitiveInt"], "layerstyle 的缺类也点名");
	const noInfo = chainKitAvailability(null);
	eq(noInfo.ok, false, "没有 /object_info 读数 ⇒ 不确定（保存期不换、手动换链 502）");
	eqJson(noInfo.kits.goohai.missing, GOOHAI_REQUIRED, "没读数时「全部算缺」，但不等于「确定缺」——ok:false 才是调用方看的");
	eq(chainKitAvailability([1, 2]).ok, false, "数组形的读数不是对象表 ⇒ 不确定");
	has(kitMissingText(partial.kits, "goohai"), "Goohai蒙版处理 缺 GH_CropRestore", "notes 里点名用链标签而不是 variant id（用户看得懂）");
}

/* ---------- 3. 话术钉子（§3.1 / §3.2 / §3.4 / §3.5） ----------------------------- */

console.log("--- 3. 中文话术与设计文档逐字对齐 ---");
{
	has(missingKitSentence("layerstyle", ["GrowMaskWithBlur", "KSampler"]), "这台 ComfyUI 上没有 layerstyle 蒙版处理链需要的节点：GrowMaskWithBlur、KSampler；不能换成 layerstyle 链。", "拒绝换链那句按 §3.1 钉死的句式");
	has(missingKitSentence("layerstyle", []), "这台 ComfyUI 上没有 layerstyle 蒙版处理链需要的节点：；不能换成 layerstyle 链。", "缺类为空时的句式照旧（调用方不该走到这一支，钉住形状）");
	has(probeUnreachableSentence("fetch failed"), "换链要先读 ComfyUI 的 /object_info 确认节点在这台机器上存在，这次读不到：fetch failed。", "502 那句按 §3.2 钉死");
	has(outpaintClashSentence(), "这条图已经增过外补画板链，换蒙版链会拔掉画板的上下游；请先撤销增链", "0.9.6 增链条目上的拒绝句按 §3.5 钉死");
	has(unrecognizedChainSentence(), "这条图里没有可识别的放大链/回补链（找不到", "认不出链那句按 §3.4 钉死");
	has(unrecognizedChainSentence(), "任一组的连线关系），换链会毁掉它，已放弃。", "认不出链那句的收尾（说明它点名的是连线签名）");
	has(chainPromptLiteral("goohai"), "移除图像中的绿色区域", "goohai 模板的提示词字面（样例里的动作语义，写进 defaults 用）");
}

/* ---------- 4. /object_info 探测：一发请求判两套（§3.2） ------------------------- */

console.log("--- 4. probeInpaintChainKits：一次 /object_info、假 fetchImpl、不连真机 ---");
{
	const full = {};
	for (const variant of INPAINT_CHAIN_VARIANTS) for (const classType of requiredForKit(variant)) full[classType] = { input: { required: {} } };
	const calls = [];
	const fetchStub = async (url) => {
		calls.push(String(url));
		return { ok: true, status: 200, json: async () => full };
	};
	const probed = await probeInpaintChainKits("http://127.0.0.1:9", { fetchImpl: fetchStub });
	eq(calls.length, 1, "两套链的可用性只用【一发】/object_info（不发 22 次逐类请求）");
	has(calls[0], "/object_info", "那一发就是 GET /object_info");
	ok(!calls[0].includes("/object_info/"), "不带类名后缀（整表一次拿完）");
	eq(probed.ok, true, "读到表 ⇒ 确定");
	eq(probed.kits.goohai.available, true, "goohai 判定来自这张表");
	eq(probed.kits.layerstyle.available, true, "layerstyle 判定来自同一张表");

	const badCalls = [];
	const badStub = async (url) => {
		badCalls.push(String(url));
		return { ok: false, status: 500, json: async () => ({}) };
	};
	const badProbe = await probeInpaintChainKits("http://127.0.0.1:9/api/", { fetchImpl: badStub });
	eq(badProbe.ok, false, "/object_info 回 500 ⇒ ok:false（保存期不换、手动换链 502）");
	ok(badProbe.errors.length > 0, "读不到也要留下原因字符串");
	has(badCalls[0], "http://127.0.0.1:9/api/object_info", "base 只去尾斜杠，不擅自改路径（与 0.9.6 的 chainBaseUrl 同一口径）");

	const throwProbe = await probeInpaintChainKits("http://127.0.0.1:9", { fetchImpl: async () => { throw new Error("connect ECONNREFUSED"); } });
	eq(throwProbe.ok, false, "fetch 抛（连不上 ComfyUI）⇒ ok:false，不抛到调用方");
	has(throwProbe.errors.join(""), "ECONNREFUSED", "连不上的原因原样带出来（回执里写给用户看）");

	const noBase = await probeInpaintChainKits("", { fetchImpl: async () => { throw new Error("不该被调用"); } });
	eq(noBase.ok, false, "没配 baseUrl ⇒ 不猜地址");
	has(noBase.errors.join(""), "没有配置 ComfyUI 地址", "没地址的话术沿用 0.9.6 的口径（不凭印象注入节点类）");

	const arrayStub = await probeInpaintChainKits("http://127.0.0.1:9", { fetchImpl: async () => ({ ok: true, status: 200, json: async () => [1, 2] }) });
	eq(arrayStub.ok, false, "响应不是对象表 ⇒ 不确定，不猜可用性");
}

/* ---------- 5. 替换引擎 goohai → layerstyle ------------------------------------- */

console.log("--- 5. swapInpaintChain(goohai→layerstyle)：稳定帧保留 + 绑定重映射 + 元数据自洽 ---");
let swappedToLayer = null;
{
	const before = stableFrames(GOOHAI);
	const bindings = clone(GOOHAI_ENTRY.bindings);
	/* 通道现势已经不含 #311.width / #311.height 那两行（1.0.2 评审 t11 从 dev/channel.json 删掉了）。
	   这一支要钉的是【换链遇到这种旧绑定必须清除 + 写明原因】这个行为，不是通道那一格的内容，
	   所以夹具自己把那两枚有害的 EmptyImage 尺寸绑定加回来：通道以后再怎么改，这条都不会假绿，
	   也不会反过来把通道现势钉死在这里。 */
	eqJson(GOOHAI_ENTRY.bindings.filter((row) => row.ph === "width" || row.ph === "height"), [], "先自证：通道现势里已经没有那两行了（所以下面要自建）");
	for (const row of [{ node: "311", input: "width", ph: "width" }, { node: "311", input: "height", ph: "height" }]) {
		if (!bindings.some((had) => had.node === row.node && had.input === row.input)) bindings.push({ ...row });
	}
	eq(bindings.length, GOOHAI_ENTRY.bindings.length + 2, "夹具自建的两行确实挂上去了");
	const swapped = swapInpaintChain(GOOHAI, { to: "layerstyle", kind: "inpaint", bindings, meta: { tags: GOOHAI_ENTRY.tags }, switchedBy: "manual", fromVariant: "goohai" });
	swappedToLayer = swapped;
	eq(swapped.applied, true, "goohai 样例换成 layerstyle 链成功（假机读数之外，图本身够换）");
	eqJson(swapped.problems, [], "成功这支没有 problems");
	const after = stableFrames(swapped.graph);
	eqJson(Object.keys(after).filter((id) => !id.startsWith(INPAINT_CHAIN_NODE_PREFIX)), Object.keys(before), "稳定帧节点（LoadImage / SaveImage / 三个加载器 / 文本源）id 一位没动，也没少一枚");
	ok(sameStableFrames(before, after), "换链前的每枚稳定帧：class 与字面 widget 一个没动（用户的参数是他的，不是插件的）");
	ok(classesIn(swapped.graph).has("LayerUtility: CropByMask V2"), "新链的器官节点进图了（CropByMask V2）");
	ok(classesIn(swapped.graph).has("GrowMaskWithBlur"), "新链接了蒙版扩张（GrowMaskWithBlur）");
	ok(classesIn(swapped.graph).has("SetLatentNoiseMask"), "新链的 latent 生成点在（SetLatentNoiseMask）");
	for (const classType of INPAINT_CHAIN_KIT_CLASSES.goohai) {
		if (INPAINT_CHAIN_SHARED_CLASSES.includes(classType)) continue;
		ok(!classesIn(swapped.graph).has(classType), `旧链器官 ${classType} 被摘干净（放大链与回补链成对换）`);
	}
	for (const away of INPAINT_CHAIN_AWAY_CLASSES) ok(!classesIn(swapped.graph).has(away), `归一化后不该存在的 ${away} 不在换链后的图里（N-1）`);
	eq(classesIn(swapped.graph).has("EmptyImage"), false, "goohai 那枚绿色标记用的 EmptyImage 不残留（§1.6 处置1 的有害误绑源头被拔掉）");
	eq(detectChainVariant(swapped.graph).variant, "layerstyle", "换链后的图再认一次就是 layerstyle（替换是自洽的）");
	eqJson(checkBindings(swapped.graph, swapped.bindings, "inpaint"), [], "换链后的绑定过得了 checkBindings（一条失效绑定都不留）");
	eq(swapped.chain.variant, "layerstyle", "写盘的链元数据是目标那一套");
	eq(swapped.chain.fromVariant, "goohai", "元数据记住来路（卡片要说「从 Goohai 换过来的」）");
	eq(swapped.chain.templateId, INPAINT_CHAIN_TEMPLATE_IDS.layerstyle, "元数据钉的是模板 id（不是节点 id 表，导出改 id 也不失效）");
	eq(swapped.chain.tag, INPAINT_CHAIN_TAGS.layerstyle, "元数据里的链标签精确串");
	eq(swapped.chain.switchedBy, "manual", "手动换链记 switchedBy:manual（保存期那支写 auto）");
	ok(swapped.chain.nodes.length > 0 && swapped.chain.nodes.every((id) => String(id).startsWith(INPAINT_CHAIN_NODE_PREFIX)), "元数据点名的节点全是 dshic_ 前缀（插件放的东西一律带前缀，幂等才做得到）");
	eq(inpaintChainMetaMatchesGraph(swapped.graph, swapped.chain).ok, true, "元数据与换链后的图互相核对通过");
	eqJson(swapped.tags, [INPAINT_CHAIN_TAGS.layerstyle], "标签去旧加新（这条样例原本只有链标签）");
	ok(swapped.notes.some((note) => note.includes("SaveImage")), "note 点名了出图节点的交接（用户能核对插件动了哪条边）");
	ok(swapped.notes.some((note) => note.includes("width") || note.includes("height")), "目标套没有的控件（夹具自建的那两枚有害 EmptyImage 尺寸绑定）被清除并写明原因");
	eq(phOf(swapped.bindings, "width").length, 0, "换链后不再有条目把 width 绑到 EmptyImage（§1.6 处置1）");
	eq(phOf(swapped.bindings, "height").length, 0, "换链后不再有条目把 height 绑到 EmptyImage");
	eq(phOf(swapped.bindings, "image_name").length, 1, "image_name 留在用户的 LoadImage 上（稳定帧不动）");
	eq(phOf(swapped.bindings, "image_name")[0]?.node, GOOHAI_ENTRY.bindings.find((row) => row.ph === "image_name").node, "image_name 的落点就是原来那枚 LoadImage（不搬家）");
	eq(phOf(swapped.bindings, "seed")[0]?.node, "dshic_l_ks", "seed 重映射到新链的采样器");
	eq(phOf(swapped.bindings, "seed")[0]?.input, "seed", "seed 落在采样器的 seed 输入");
	eq(phOf(swapped.bindings, "negative")[0]?.node, "dshic_l_enc", "negative 重映射到新链的编码器");
	eq(phOf(swapped.bindings, "prompt").length, 1, "prompt 只有一行（改写链旁路那行不会与新绑定打架）");
	const promptRow = phOf(swapped.bindings, "prompt")[0];
	eq(classOf(swapped.graph[promptRow.node]), "PrimitiveStringMultiline", "prompt 落在一个文本节点的 value 上（N-1：绑定落到真正的提示词源）");
	eq(promptRow.input, "value", "prompt 绑定的是文本节点的 value");
	eq(detectRewriteChain(swapped.graph).detected, false, "换链后的图里没有改写链 ⇒ 条目上的 rewriteBypass 该清掉（回执会带这个结论）");
	eq(swapped.rewriteBypassOnSwap, null, "rewriteBypassOnSwap:null 把这个结论交给调用方落盘");
	eqJson(swapped.droppedBindings.map((row) => row.ph).sort(), ["height", "width"], "被清除的绑定点名（夹具自建的那两枚 EmptyImage 尺寸，ph 就是 ph，不靠节点号巧合）");
	eq(swapped.kept.mainImage, GOOHAI_ENTRY.bindings.find((row) => row.ph === "image_name").node, "kept 里报告了主图节点（面板要把「哪张图」写给用户）");
	eqJson(swapped.maskLanding, { node: "dshic_l_grow", input: "mask", injected: false }, "蒙版落点报告成新链的蒙版扩张输入（injected:false = 图上没有插件注入的 LoadImageMask）");
}

/* ---------- 6. 替换引擎 layerstyle → goohai ------------------------------------- */

console.log("--- 6. swapInpaintChain(layerstyle→goohai)：goohai 没有 steps/cfg/denoise/resize 控件 ---");
{
	const before = stableFrames(LAYERSTYLE);
	const swapped = swapInpaintChain(LAYERSTYLE, { to: "goohai", kind: "inpaint", bindings: clone(LAYER_ENTRY.bindings), meta: { tags: LAYER_ENTRY.tags }, switchedBy: "manual", fromVariant: "layerstyle" });
	eq(swapped.applied, true, "layerstyle 样例换成 goohai 链成功");
	const after = stableFrames(swapped.graph);
	eqJson(Object.keys(after).filter((id) => !id.startsWith(INPAINT_CHAIN_NODE_PREFIX)), Object.keys(before), "反方向的稳定帧同样一位不动");
	ok(sameStableFrames(before, after), "反方向每枚稳定帧的字面 widget 一个没动");
	eqJson(checkBindings(swapped.graph, swapped.bindings, "inpaint"), [], "反方向也不留失效绑定");
	eq(classesIn(swapped.graph).has("GH_MaskCropV2"), true, "goohai 的裁切节点进图");
	eq(classesIn(swapped.graph).has("GH_CropRestore"), true, "goohai 的回补节点进图（成对换）");
	eq(classesIn(swapped.graph).has("BasicGuider"), true, "goohai 的采样段（BasicGuider + SamplerCustomAdvanced）由模板自带");
	for (const classType of ["GrowMaskWithBlur", "LayerUtility: CropByMask V2", "LayerUtility: RestoreCropBox", "ResizeImageMaskNode", "PrimitiveInt"]) ok(!classesIn(swapped.graph).has(classType), `layerstyle 的器官 ${classType} 被摘干净`);
	eq(detectChainVariant(swapped.graph).variant, "goohai", "反方向换完再认一次就是 goohai");
	eqJson(swapped.tags, [INPAINT_CHAIN_TAGS.goohai], "反方向标签也去旧加新");
	for (const ph of ["steps", "cfg", "denoise", "resize_mode", "resize_algorithm", "resize_multiple_of", "resize_scale_side"]) {
		eq(phOf(swapped.bindings, ph).length, 0, `${ph} 在 goohai 套里没有对应控件 ⇒ 绑定被清除`);
	}
	ok(swapped.notes.some((note) => note.includes("steps") && note.includes("ManualSigmas")), "note 解释 steps 为什么没有（goohai 的步数写死在 ManualSigmas 里）");
	ok(swapped.notes.some((note) => note.includes("cfg")), "note 也点名 cfg 为什么没有");
	eq(phOf(swapped.bindings, "seed").length, 1, "seed 在 goohai 套里仍可用（RandomNoise.noise_seed）");
	eq(phOf(swapped.bindings, "seed")[0]?.node, "dshic_g_noise", "seed 落到 goohai 的随机噪声节点");
	eq(phOf(swapped.bindings, "negative")[0]?.node, "dshic_g_enc", "negative 落到 goohai 的编码器");
	eq(classOf(swapped.graph[phOf(swapped.bindings, "prompt")[0].node]), "PrimitiveStringMultiline", "反方向的 prompt 也在文本节点上");
	eq(inpaintChainMetaMatchesGraph(swapped.graph, swapped.chain).ok, true, "反方向的元数据自洽");
}

/* ---------- 7. 往返归一化 + 绑定 autoBind 口径对照（§1.5 / §1.6 处置2） ---------- */

console.log("--- 7. goohai→layerstyle→goohai 往返：dev 样例归一化的正当出口 ---");
{
	const once = swappedToLayer.graph;
	const back = swapInpaintChain(once, { to: "goohai", kind: "inpaint", bindings: swappedToLayer.bindings, meta: { tags: swappedToLayer.tags }, switchedBy: "manual", fromVariant: "layerstyle" });
	eq(back.applied, true, "换过去还能换回来（往返是 dev 样例归一化的唯一出口，不做手工编辑）");
	eq(back.chain.templateId, INPAINT_CHAIN_TEMPLATE_IDS.goohai, "往返后的元数据是 goohai 模板");
	eq(detectChainVariant(back.graph).variant, "goohai", "往返后认回 goohai");
	eq(detectRewriteChain(back.graph).detected, false, "往返后没有改写链（PE 链随旧链摘掉，{{prompt}} 直连编码器）");
	eqJson(checkBindings(back.graph, back.bindings, "inpaint"), [], "往返后的绑定仍然全部有效");
	for (const away of INPAINT_CHAIN_AWAY_CLASSES) ok(!classesIn(back.graph).has(away), `往返后 ${away} 不在图里（第二次换链不会把旧零件请回来）`);
	const templateNodes = Object.keys(back.graph).filter((id) => String(id).startsWith(INPAINT_CHAIN_NODE_PREFIX));
	eq(templateNodes.length, back.chain.nodes.length, "图上的 dshic_ 节点数 == 元数据点名的节点数（幂等：换两次不会叠两套零件）");
	eqJson(templateNodes.slice().sort(), back.chain.nodes.slice().sort(), "元数据点名的就是图上那批 dshic_ 节点");
	const auto = autoBind(back.graph, "inpaint");
	const autoPh = new Set(auto.map((row) => row.ph));
	for (const ph of ["image_name", "prompt", "negative", "seed"]) ok(autoPh.has(ph), `autoBind 在换链后的图上也能认出 ${ph}（替换的绑定与 autoBind 口径同源）`);
}

/* ---------- 8. 放弃分支：绝不留下断线的图 --------------------------------------- */

console.log("--- 8. 换不动的情况：中文 problems + 图一个字节不改 ---");
{
	const extraSave = clone(GOOHAI);
	extraSave["999"] = { class_type: "SaveImage", inputs: { images: ["201", 0], filename_prefix: "用户自己接的一路" } };
	const saveSwap = swapInpaintChain(extraSave, { to: "layerstyle", kind: "inpaint", bindings: clone(GOOHAI_ENTRY.bindings), meta: {}, switchedBy: "manual", fromVariant: "goohai" });
	eq(saveSwap.applied, true, "多一枚用户自己的 SaveImage 不会挡住换链（§2.3 saveSink：全部接上，绝不复制）");
	eqJson(saveSwap.graph["999"].inputs.images, ["dshic_l_restore", 0], "那枚多出来的 SaveImage 也接到新链的出图上");
	eq(Object.keys(saveSwap.graph).filter((id) => classOf(saveSwap.graph[id]) === "SaveImage").length, 2, "SaveImage 没被复制成两枚");

	const dirty = clone(GOOHAI);
	dirty["998"] = { class_type: "VAEDecode", inputs: { samples: ["274", 0], vae: ["10", 0] } };
	dirty["999"] = { class_type: "SaveImage", inputs: { images: ["998", 0], filename_prefix: "用户自己接的一路" } };
	const refused = swapInpaintChain(dirty, { to: "layerstyle", kind: "inpaint", bindings: clone(GOOHAI_ENTRY.bindings), meta: {}, switchedBy: "manual", fromVariant: "goohai" });
	eq(refused.applied, false, "用户的活分支（自己加的解码支路）吃着旧链输出 ⇒ 放弃换链");
	ok(refused.problems.some((problem) => problem.includes("#998")), "problems 点名是哪枚节点挡住了（用户能自己去断开）");
	eq(bytes(refused.graph), bytes(dirty), "放弃这支返回的是原图（不留下断线的半成品）");
	eqJson(refused.bindings, clone(GOOHAI_ENTRY.bindings), "放弃这支的绑定也是原样（调用方不会写盘）");

	const noSave = clone(GOOHAI);
	for (const [id, node] of Object.entries(noSave)) if (classOf(node) === "SaveImage") delete noSave[id];
	const noSaveVerdict = swapInpaintChain(noSave, { to: "layerstyle", kind: "inpaint", bindings: [], meta: {}, switchedBy: "manual", fromVariant: "goohai" });
	eq(noSaveVerdict.applied, false, "没有 SaveImage ⇒ 放弃（插件不替你决定出图节点）");
	ok(noSaveVerdict.problems.some((problem) => problem.includes("SaveImage")), "这一支的话术点名 SaveImage");

	const noLoad = clone(GOOHAI);
	for (const [id, node] of Object.entries(noLoad)) if (classOf(node) === "LoadImage") delete noLoad[id];
	const noLoadVerdict = swapInpaintChain(noLoad, { to: "layerstyle", kind: "inpaint", bindings: [], meta: {}, switchedBy: "manual", fromVariant: "goohai" });
	eq(noLoadVerdict.applied, false, "没有 LoadImage ⇒ 放弃（放大链不知道读哪张图）");

	const plainGraph = { "1": { class_type: "LoadImage", inputs: {} }, "2": { class_type: "VAEEncode", inputs: { pixels: ["1", 0] } }, "3": { class_type: "KSampler", inputs: { samples: ["2", 0] } }, "4": { class_type: "VAEDecode", inputs: { samples: ["3", 0] } }, "5": { class_type: "SaveImage", inputs: { images: ["4", 0] } }, "6": { class_type: "CLIPLoader", inputs: {} }, "7": { class_type: "VAELoader", inputs: {} }, "8": { class_type: "UNETLoader", inputs: {} } };
	const plainSwap = swapInpaintChain(plainGraph, { to: "layerstyle", kind: "edit", bindings: [], meta: {}, switchedBy: "manual" });
	eq(plainSwap.applied, false, "认不出链的编辑图（H3 那类）不换链");
	eqJson(plainSwap.problems, [unrecognizedChainSentence()], "这一支透出的就是 §3.4 钉死那句（路由直接 join，不再另造话术）");
	const sameSwap = swapInpaintChain(GOOHAI, { to: "goohai", kind: "inpaint", bindings: clone(GOOHAI_ENTRY.bindings), meta: {}, switchedBy: "manual" });
	eq(sameSwap.applied, true, "to===from 也算一次替换（N-1 归一化的出口：同套按模板重建）");
	eq(sameSwap.chain.fromVariant, null, "同套重建的元数据不记来路");
	eq(detectRewriteChain(sameSwap.graph).detected, false, "同套重建也做归一化（PE 改写链摘掉）");
	eq(classesIn(sameSwap.graph).has("GH_MaskCropV2"), true, "同套重建后 goohai 的零件还在");
	const badTarget = swapInpaintChain(GOOHAI, { to: "nope", kind: "inpaint", bindings: [], meta: {}, switchedBy: "manual" });
	eq(badTarget.applied, false, "不认识的 target ⇒ 不换（词表只两套）");
	ok(badTarget.problems.some((problem) => problem.includes("换链目标只能是 goohai 或 layerstyle")), "这一支的话术把可用词表告诉调用方");
}

/* ---------- 9. 元数据三件套 + store 三态（§2.5） -------------------------------- */

console.log("--- 9. sanitize / validate / matchesGraph + save() 的三态 ---");
{
	const chain = swappedToLayer.chain;
	eq(sanitizeInpaintChainMeta(chain)?.variant, "layerstyle", "宽松读认得出插件自己写的形状");
	eq(sanitizeInpaintChainMeta(null), null, "没有这条键读回 null");
	eq(sanitizeInpaintChainMeta({ variant: "nope" }), null, "variant 不在词表 ⇒ 读回 null（等于「没有链」）");
	eq(sanitizeInpaintChainMeta({ ...chain, nodes: [] }), null, "nodes 空表 ⇒ 读回 null（空的链身份没意义）");
	eq(sanitizeInpaintChainMeta({ ...chain, tag: "胡说标签" }), null, "tag 与 variant 不一致 ⇒ 读回 null（标签是元数据的一部分，不是装饰）");
	eq(sanitizeInpaintChainMeta({ ...chain, templateId: "hahaha" }), null, "templateId 不在词表 ⇒ 读回 null");
	const lenient = sanitizeInpaintChainMeta({ ...chain, nonsense: 1, nodes: [INPAINT_CHAIN_NODE_PREFIX + "x", 1] });
	eq(lenient.nonsense, undefined, "宽松读剔掉未知键（手改过的 index.json 带不进响应）");
	eqJson(lenient.nodes, [INPAINT_CHAIN_NODE_PREFIX + "x"], "宽松读剔掉非字符串的节点项");
	throwsWith(() => validateInpaintChainMeta({ ...chain, variant: "nope" }), ["goohai"], "严格写：variant 不在词表被拒");
	throwsWith(() => validateInpaintChainMeta({ ...chain, nodes: [] }), ["nodes"], "严格写：nodes 空被拒");
	throwsWith(() => validateInpaintChainMeta({ ...chain, nodes: ["1", "2"] }), ["dshic_"], "严格写：节点不带 dshic_ 前缀被拒（不是插件放的东西别冒名）");
	throwsWith(() => validateInpaintChainMeta({ ...chain, pluginMade: false }), ["pluginMade"], "严格写：pluginMade 不是 true 被拒");
	throwsWith(() => validateInpaintChainMeta({ ...chain, tag: INPAINT_CHAIN_TAGS.goohai }), ["标签"], "严格写：tag 与 variant 不符被拒");
	ok(validateInpaintChainMeta(chain) !== null, "严格写认得出引擎自己算出来的那份");
	eq(inpaintChainMetaMatchesGraph(swappedToLayer.graph, chain).ok, true, "元数据与图核对通过（正向）");
	eq(inpaintChainMetaMatchesGraph(GOOHAI, chain).ok, false, "拿旧图核对新元数据 ⇒ 对不上（撤销前必须核对）");
	const otherStamp = chainStampFor("goohai", { switchedBy: "auto" });
	eq(inpaintChainMetaMatchesGraph(swappedToLayer.graph, otherStamp).ok, false, "另一套的 stamp 与这张图对不上");
	eq(chainMetaVariantMatchesGraph(chain, swappedToLayer.graph).ok, true, "「条目元数据那套 == 图上那套」核对通过");
	eq(chainMetaVariantMatchesGraph(null, swappedToLayer.graph).ok, false, "条目上没有元数据 ⇒ 对不上（要写一份）");
	ok(chainMetaVariantMatchesGraph(otherStamp, swappedToLayer.graph).reason.includes("模板节点在图上找不到"), "对不上要说清为什么（另一套的 stamp 点名的节点不在这张图上）");

	const storeDir = mkTemp("dsh-102-chain-store-");
	const store = createWorkflowStore(storeDir, { log: quietLog });
	const savedInpaint = store.save({ name: "chain-entry", kind: "inpaint", graph: clone(swappedToLayer.graph), bindings: clone(swappedToLayer.bindings), defaults: {}, tags: swappedToLayer.tags, inpaintChain: chain });
	eq(savedInpaint.inpaintChain?.templateId, INPAINT_CHAIN_TEMPLATE_IDS.layerstyle, "save 的回执带回链元数据（面板当场能显示是哪套链）");
	eq(store.get("chain-entry").inpaintChain.variant, "layerstyle", "index.json 读回同一份元数据");
	eq(store.get("chain-entry").tags.includes(INPAINT_CHAIN_TAGS.layerstyle), true, "链标签也落进 index.json");
	store.updateMeta("chain-entry", { tags: ["我的标签", INPAINT_CHAIN_TAGS.layerstyle] });
	eq(store.get("chain-entry").inpaintChain.templateId, INPAINT_CHAIN_TEMPLATE_IDS.layerstyle, "只改 tags 的那次不会把链元数据弄丢（沿用旧记录）");
	store.save({ name: "chain-entry", kind: "inpaint", graph: clone(swappedToLayer.graph), bindings: clone(swappedToLayer.bindings), defaults: {} });
	eq(store.get("chain-entry").inpaintChain.templateId, INPAINT_CHAIN_TEMPLATE_IDS.layerstyle, "不带 inpaintChain 参数、图没变 ⇒ 保留原元数据（三态的 undefined）");
	const mutated = clone(swappedToLayer.graph);
	delete mutated.dshic_l_restore;
	const warnLines = [];
	const store2 = createWorkflowStore(storeDir, { log: { warn: (m) => warnLines.push(String(m)), info: () => {}, error: () => {} } });
	store2.save({ name: "chain-entry", kind: "inpaint", graph: mutated, bindings: clone(swappedToLayer.bindings), defaults: {} });
	eq("inpaintChain" in store2.get("chain-entry"), false, "不带参数、但图被改过（模板节点被删）⇒ 旧元数据丢弃而不是留着骗人");
	ok(warnLines.some((line) => line.includes("inpaint-chain") && line.includes("chain-entry")), "丢弃这件事写了日志（不静默）");
	store2.save({ name: "chain-entry", kind: "inpaint", graph: clone(swappedToLayer.graph), bindings: clone(swappedToLayer.bindings), defaults: {}, inpaintChain: null });
	eq("inpaintChain" in store2.get("chain-entry"), false, "显式 inpaintChain:null ⇒ 删键（撤销 / 换链失败收尾用这一支）");
	throwsWith(() => store2.save({ name: "chain-entry", kind: "inpaint", graph: clone(swappedToLayer.graph), bindings: [], defaults: {}, inpaintChain: { variant: "nope" } }), ["variant"], "严格写过的元数据才进得了盘（坏形状在 save 里被拒）");
	const plainEntry = store2.save({ name: "plain-entry", kind: "inpaint", graph: clone(LAYERSTYLE), bindings: [], defaults: {} });
	eq("inpaintChain" in plainEntry, false, "没换链的条目不写 inpaintChain 键（旧条目的 index.json 形状不变）");
}

/* ---------- 10. 链标签的去旧加新（§2.6） ---------------------------------------- */

console.log("--- 10. applyChainTags：保留用户标签、8 格满拒换、脏数据两套都摘 ---");
{
	const a = applyChainTags(["局部重绘", "Goohai蒙版处理", "自用"], "layerstyle");
	eqJson(a.tags, ["局部重绘", "自用", "Layerstyle蒙版处理"], "旧链标签摘掉、新标签加到数组末尾、用户别的标签与顺序一位不动");
	eq(a.changed, true, "标签确实变了");
	eqJson(a.problems, [], "这一支没有 problems");
	const same = applyChainTags(["Layerstyle蒙版处理"], "layerstyle");
	eq(same.changed, false, "已经是那一套 ⇒ changed:false（不重复写一遍）");
	eqJson(same.tags, ["Layerstyle蒙版处理"], "同套不加第二个标签");
	const dirty = applyChainTags(["Goohai蒙版处理", "Layerstyle蒙版处理", "我的"], "goohai");
	eqJson(dirty.tags, ["我的", "Goohai蒙版处理"], "两套标签都在（脏数据）⇒ 都摘掉，只留换链后那一套");
	ok(dirty.notes.some((note) => note.includes("两套链标签")), "脏数据这一支有 note 说明");
	const fullTags = ["一", "二", "三", "四", "五", "六", "七", "Goohai蒙版处理"];
	const full = applyChainTags(fullTags, "layerstyle");
	eqJson(full.tags, ["一", "二", "三", "四", "五", "六", "七", "Layerstyle蒙版处理"], "8 格里有一格是旧链标签 ⇒ 腾得出，换得动");
	eq(full.changed, true, "腾格成功这一支标签变了");
	const full8 = ["一", "二", "三", "四", "五", "六", "七", "八"];
	const refused = applyChainTags(full8, "layerstyle");
	eq(refused.changed, false, "8 格满且没有旧链标签可腾 ⇒ 不换标签");
	ok(refused.problems.some((problem) => problem.includes(`标签已满（${TAG_MAX_COUNT} 条上限）`)), "标签满的 problems 按 §2.6 钉死");
	const badVariant = applyChainTags(["x"], "nope");
	eq(badVariant.changed, false, "不认识的 variant ⇒ 不动标签");
	ok(badVariant.problems.length > 0, "不认识的 variant 也有 problems");
	eqJson(applyChainTags(undefined, "goohai").tags, [INPAINT_CHAIN_TAGS.goohai], "没有标签的条目也能补链标签");
}

/* ---------- 11. 蒙版入口的 landing 重写（§2.3 第 9 步） -------------------------- */

console.log("--- 11. 插件注入过蒙版入口的条目：换链保住节点、重写 landing ---");
{
	const masked = materializeInpaintMaskSource(clone(GOOHAI), { bindings: clone(GOOHAI_ENTRY.bindings) });
	eq(masked.changed, true, "夹具上能注入蒙版入口（走的是既有 0.9.6 蒙版机器，不是换链自己造的）");
	eqJson(masked.stamp.landing, { node: "201", input: "遮罩" }, "注入前 landing 指的是旧链的蒙版口（GH_MaskCropV2 的遮罩输入）");
	const swapped = swapInpaintChain(masked.graph, { to: "layerstyle", kind: "inpaint", bindings: masked.binding ? [...clone(GOOHAI_ENTRY.bindings), masked.binding] : clone(GOOHAI_ENTRY.bindings), meta: { inpaintMask: masked.stamp, tags: GOOHAI_ENTRY.tags }, switchedBy: "manual", fromVariant: "goohai" });
	eq(swapped.applied, true, "有蒙版入口的条目也能换链");
	eq(classOf(swapped.graph[INPAINT_MASK_NODE_ID]), "LoadImageMask", "插件注入的 LoadImageMask 节点保留（用户画好的蒙版入口不被换链拔掉）");
	ok(swapped.maskStamp !== null && typeof swapped.maskStamp === "object", "换链带回一份新的蒙版 stamp（landing 要指着新链）");
	eq(swapped.maskStamp.landing.node, "dshic_l_grow", "stamp 的 landing 改指新链的蒙版口");
	eq(swapped.maskStamp.landing.input, "mask", "landing 的输入名是新链那一枚");
	eqJson(swapped.maskStamp.was, [GOOHAI_ENTRY.bindings.find((row) => row.ph === "image_name").node, 1], "was 记的是新链的自然蒙版边（撤销蒙版入口接得回这张图，而不是接回一张没有那枚节点的图）");
	eqJson(swapped.maskStamp.binding, { node: INPAINT_MASK_NODE_ID, input: "image", ph: "mask_name" }, "stamp 里的蒙版绑定照旧是 mask_name（不是换成一个 MASK 类型的占位符）");
	eq(phOf(swapped.bindings, "mask_name").length, 1, "绑定表里 mask_name 只有一行");
	ok(swapped.notes.some((note) => note.includes("landing")), "note 点名了 landing 被改写");
	eqJson(checkBindings(swapped.graph, swapped.bindings, "inpaint"), [], "带蒙版入口的换链结果仍然没有失效绑定");
	const noStamp = swapInpaintChain(GOOHAI, { to: "layerstyle", kind: "inpaint", bindings: clone(GOOHAI_ENTRY.bindings), meta: {}, switchedBy: "manual", fromVariant: "goohai" });
	eq(noStamp.maskStamp, null, "图上没有注入的蒙版节点 ⇒ maskStamp:null（调用方删键，而不是留一份指着空气的 stamp）");
}

/* ---------- 收尾 --------------------------------------------------------------- */

for (const dir of scratchDirs) {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch { /* 临时目录随 OS 回收，删不掉不算失败 */ }
}
console.log(`${assertions - failed}/${assertions} 条断言通过`);
if (failed > 0) {
	console.error(`FAILED: ${failed} 条断言`);
	process.exitCode = 1;
} else {
	console.log("ALL PASS");
}
