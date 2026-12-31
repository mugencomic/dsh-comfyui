/* dsh-comfyui 1.0.2 R1/R2 — 两套 Qwen 局部重绘「蒙版处理链」（Goohai / Layerstyle）的检测、替换与自动绑定。
 *
 * 契约来自 docs/1.0.2-chain-replacement-design.md（T1 产物）。这里只放【纯函数】：不碰盘、不联网、
 * 不 import 路由层。路由该怎么问 /object_info、怎么落盘、怎么回答，在 lib/routes/workflows.js。
 *
 * 三条硬规矩（设计文档 §1.1 / §2.3 / §3.1）：
 *  · 链是 kit-atomic 的：放大链（LoadImage → latent 生成点）与回补链（VAEDecode → SaveImage）成对换，
 *    回补链读的是本套放大链的裁切元数据（GH_CropRestore.接缝 ← GH_MaskCropV2:0 /
 *    RestoreCropBox.crop_box ← CropByMask V2:2），半套换必然断线 ⇒ 没有「只换一半」这条路径。
 *  · 换链按 canonical 模板重建（模板节点 id 前缀 dshic_g_* / dshic_l_*），用户的稳定帧
 *    （LoadImage / SaveImage / 三个加载器 / 提示词文本源）原 id 原控件保留。
 *  · 归一化（N-1）只作用于【插件写盘的图】（模板 / store 条目 / dev 覆盖记录）：dev/ 里的样例字节谁都不许改，
 *    由本模块换出来的图里提示词永远是「一个 PrimitiveStringMultiline 直连编码器 prompt」⇒
 *    detectRewriteChain 认不出来 ⇒ rewriteBypass 归 absent，绑定落在那枚文本节点的 value（autoBind R18 溯源）。
 *
 * 与 0.9.6 的两条既有链（lib/outpaint.js 外补画板、lib/inpaint.js 蒙版入口）互不干涉：
 * 蒙版怎么进图仍然由 lib/inpaint.js 那套落点机制负责（本模块只保证新链留出可识别的蒙版落点）。
 */

import {
	INPAINT_CHAIN_NODE_PREFIX,
	INPAINT_CHAIN_TAGS,
	INPAINT_CHAIN_TEMPLATE_IDS,
	INPAINT_CHAIN_VARIANTS,
	NAME_RE,
	TAG_MAX_COUNT,
	autoBind,
	checkBindings,
	detectRewriteChain,
	inpaintChainMetaMatchesGraph,
	isApiGraph,
	normalizeTags,
	sanitizeInpaintChainMeta,
	sanitizeInpaintMaskMeta,
	validateInpaintChainMeta,
	validateTags,
	withRequiredEditSizeBindings,
} from "./workflows.js";
import { INPAINT_MASK_CHANNEL, INPAINT_MASK_CLASS, INPAINT_MASK_NODE_ID, INPAINT_MASK_PH, detectMaskLanding } from "./inpaint.js";

/* ------------------------------------------------------------------ ① 词表、标签、模板
 *
 * variant id / 链标签精确串 / 模板 id / 节点前缀这四个词表【定义在 lib/workflows.js】：那条键的契约属于
 * store（sanitize/validate/matchesGraph 都要认「标签与 variant 是不是同一套」），而本模块 import 那边、
 * 那边绝不 import 这边，否则成环。这里 re-export 一次，让面板与路由两处拿到的永远是同一串字面值。 */
export { INPAINT_CHAIN_NODE_PREFIX, INPAINT_CHAIN_TAGS, INPAINT_CHAIN_TEMPLATE_IDS, INPAINT_CHAIN_VARIANTS };

/** 插件放的提示词节点 id（O-6：换链时 defaults 里的提示词按它取字面值）。 */
export const INPAINT_CHAIN_PROMPT_NODE_IDS = Object.freeze({
	goohai: "dshic_g_prompt",
	layerstyle: "dshic_l_prompt",
});

/** 稳定帧（两套共用的骨架节点类）：这些【不是】本套链的器官，缺了也不能判成「这台机器没有这一套」。 */
export const INPAINT_CHAIN_SHARED_CLASSES = Object.freeze([
	"LoadImage",
	"LoadImageMask",
	"SaveImage",
	"UNETLoader",
	"CLIPLoader",
	"VAELoader",
	"VAEDecode",
	"PrimitiveStringMultiline",
]);

/** 两套链的【器官类】清单（样例图上真实出现过的类，逐字照抄 dev/workflows/inpaint/ 两份样例）。 */
export const INPAINT_CHAIN_KIT_CLASSES = Object.freeze({
	goohai: Object.freeze([
		"GH_MaskCropV2",
		"GulfSeaImageMergeMask",
		"图像缩放范围孤海",
		"图像缩放V2_孤海",
		"GH_CropRestore",
		"TextEncodeQwenImage21GH",
		"GetImageSize",
		"RandomNoise",
		"KSamplerSelect",
		"ManualSigmas",
		"BasicGuider",
		"SamplerCustomAdvanced",
		"GoohaiAnyExists",
		"GoohaiDisplayAny",
		"GoohaiUniversalSlider",
		"ComfySwitchNode",
		"QwenImagePromptOptimizer",
		"EmptyImage",
		"PreviewImage",
	]),
	layerstyle: Object.freeze([
		"GrowMaskWithBlur",
		"LayerUtility: CropByMask V2",
		"LayerUtility: ImageScaleByAspectRatio V2",
		"VAEEncode",
		"SetLatentNoiseMask",
		"TextEncodeQwenImage21",
		"KSampler",
		"ResizeImageMaskNode",
		"LayerUtility: RestoreCropBox",
		"PrimitiveInt",
	]),
});

/**
 * 归一化模板【不摆】的类：样例导出里真实出现过、但 N-1 归一化之后模板不再放它们（§1.5 处置 1/2 删掉的那批
 * 改写链零件与绿色标记支路）。这张表只干一件事：从 requiredForKit 的必需集里【排除】它们 —— 判「这台机器
 * 有没有这一套链」不能拿模板自己都不摆的类当门槛，否则正常的当前套会被误判成「不完整」，保存期就被自动换走
 * （t13 review OBS-1：GulfSeaImageMergeMask 就是这一类，样例里的 #204 属于被删的绿色标记支路）。
 * 它们仍然留在 INPAINT_CHAIN_KIT_CLASSES 里：换链时那批旧节点要靠器官类表才被扫掉（`oldKitNodeIds`），
 * 少扫一枚就会留下一条指着已删节点的断线。
 */
export const INPAINT_CHAIN_AWAY_CLASSES = Object.freeze([
	"GoohaiAnyExists",
	"GoohaiDisplayAny",
	"GoohaiUniversalSlider",
	"ComfySwitchNode",
	"QwenImagePromptOptimizer",
	"EmptyImage",
	// 样例 #204（绿色标记支路上的合成遮罩节点）：N-1 之后 goohai 模板不摆它（§1.5 处置 2），但它是样例上的器官类 ⇒ 留在 KIT_CLASSES 里扫旧节点。
	"GulfSeaImageMergeMask",
]);

/**
 * 检测「这张图用的是哪一套链」时的【最小必选核心件】（§2.2「必选类缺一不判」那一组，逐字照 §2.2 的清单）。
 * 为什么不能拿 requiredForKit 的全表来认链：那张表（§3.1，判【这台机器装没装这一套】用的）里有几枚是
 * 任何 Qwen 图都带的零件（VAEEncode / KSampler / GetImageSize…），普通编辑图凑齐它们并不代表接了蒙版处理链
 * —— §3.5 要的是那种图零行为。核心件是这两套各自不可替代的器官件，缺一就不判这一套。
 */
export const INPAINT_CHAIN_CORE_CLASSES = Object.freeze({
	goohai: Object.freeze(["GH_MaskCropV2", "GH_CropRestore", "TextEncodeQwenImage21GH"]),
	layerstyle: Object.freeze(["LayerUtility: CropByMask V2", "LayerUtility: RestoreCropBox", "SetLatentNoiseMask", "TextEncodeQwenImage21"]),
});

/**
 * requiredForKit(variant)：判「这台 ComfyUI 能不能跑这一套链」的类清单（§3.1）。
 * = 器官类 − 稳定帧类 − 归一化模板不再需要的类。少一个就拒绝换链，绝不注入本机没有的节点类
 * （0.9.4 起就有的纪律：不凭印象写节点）。
 */
export function requiredForKit(variant) {
	const kit = INPAINT_CHAIN_KIT_CLASSES[variant];
	if (!Array.isArray(kit)) return [];
	const shared = new Set(INPAINT_CHAIN_SHARED_CLASSES);
	const away = new Set(INPAINT_CHAIN_AWAY_CLASSES);
	// 预览 / 显示类（样例图里的 PreviewImage、GoohaiDisplayAny）不是链的器官：判「这台机器有没有这一套链」
	// 不能拿它们当门槛 —— §3.1 钉的清单里也没有它们。
	return kit.filter((classType) => !shared.has(classType) && !away.has(classType) && DISPLAY_ONLY_CLASS_RE.test(classType) !== true);
}

/** 图上这一套的核心件是否全在场（§2.2 的候选条件之一；缺任何一枚就不把这张图判给这一套）。 */
export function coreKitClassesInGraph(graph, variant) {
	const core = INPAINT_CHAIN_CORE_CLASSES[variant];
	if (!Array.isArray(core) || graph === null || typeof graph !== "object" || Array.isArray(graph)) return false;
	return core.every((classType) => Object.values(graph).some((node) => (typeof node?.class_type === "string" ? node.class_type : "") === classType));
}

/** 这一套缺哪些核心件（note 与测试要点名「为什么没判给这一套」）。 */
export function missingCoreKitClasses(graph, variant) {
	const core = INPAINT_CHAIN_CORE_CLASSES[variant];
	if (!Array.isArray(core) || graph === null || typeof graph !== "object" || Array.isArray(graph)) return Array.isArray(core) ? core.slice() : [];
	return core.filter((classType) => !Object.values(graph).some((node) => (typeof node?.class_type === "string" ? node.class_type : "") === classType));
}

/** 纯函数版可用性判定：`objectInfo` 是 GET /object_info 的整个 JSON（键 = 节点类名）。
 *  1.0.2 t1：节点类齐全 ≠ 能跑 —— 模板固定的枚举字面量（采样器/调度器/缩放模式等）也要对照
 *  远端 COMBO 列表；给了 options.graph 时连稳定帧加载器的模型文件字面量一起查。缺值折进
 *  kits[variant].missing（描述串，路由现有回执通道直接点名）+ missingValues（结构化），
 *  available 两者都零才为 true。输入定义缺失/非 COMBO 的项跳过（不拿读不到的规格当缺项）。 */
export function chainKitAvailability(objectInfo, options = {}) {
	const info = objectInfo !== null && typeof objectInfo === "object" && !Array.isArray(objectInfo) ? objectInfo : null;
	const graph = options.graph !== null && typeof options.graph === "object" && !Array.isArray(options.graph) ? options.graph : null;
	const frameGaps = info === null || graph === null ? [] : graphLiteralGaps(graph, info);
	const kits = {};
	for (const variant of INPAINT_CHAIN_VARIANTS) {
		const required = requiredForKit(variant);
		const missingClasses = info === null ? required.slice() : required.filter((classType) => !Object.prototype.hasOwnProperty.call(info, classType));
		const missingValues = info === null ? [] : [...templateLiteralGaps(variant, info), ...frameGaps];
		const missing = [...missingClasses, ...missingValues.map(literalGapSentence)];
		kits[variant] = { available: missing.length === 0, present: required.length - missingClasses.length, total: required.length, missing, missingValues };
	}
	return { ok: info !== null, definitive: info !== null, kits, errors: info === null ? ["没有 /object_info 读数"] : [] };
}

/** §3.1 钉死话术的前半句（测试按它断言）：点名缺哪些类。 */
export function missingKitSentence(variant, missing = []) {
	const list = (Array.isArray(missing) ? missing : []).filter((text) => typeof text === "string" && text !== "").join("、");
	return `这台 ComfyUI 上没有 ${variant} 蒙版处理链需要的节点：${list}；不能换成 ${variant} 链。`;
}

/** §3.2 的探测话术（手动换链读不到 /object_info ⇒ 502 用这句）。 */
export function probeUnreachableSentence(reason) {
	return `换链要先读 ComfyUI 的 /object_info 确认节点在这台机器上存在，这次读不到：${reason}。`;
}

/** §3.5/§3.4 那一行「这条目上挂着外补画板链，换蒙版链会拆台」（保存期与手动路共用一句，测试钉前缀）。 */
export function outpaintClashSentence() {
	return "这条图已经增过外补画板链，换蒙版链会拔掉画板的上下游；请先撤销增链";
}

/** §3.5 notes 里「这套链在这台机器上缺哪些类」的一行（与 missingKitSentence 同一批类名）。 */
export function kitMissingText(kits, variant) {
	const missing = (kits?.[variant]?.missing ?? []).filter((text) => typeof text === "string" && text !== "");
	return `${INPAINT_CHAIN_TAGS[variant] ?? variant} 缺 ${missing.length > 0 ? missing.join("、") : "（读数没点名）"}`;
}

/** §3.4 钉话术：图里认不出放大链/回补链（换链会毁图）。保存期与手动路共用一句。 */
export function unrecognizedChainSentence() {
	const groups = INPAINT_CHAIN_VARIANTS.map((variant) => requiredForKit(variant).slice(0, 2).join(" + ")).join(" 或 ");
	return `这条图里没有可识别的放大链/回补链（找不到 ${groups} 任一组的连线关系），换链会毁掉它，已放弃。`;
}

/* ------------------------------------------------------------------ ③½ 远端字面量预检（1.0.2 t1）
 * 真机反馈：换链后 /prompt 400 的另一半来源是【模板/加载器写死的字面量】—— 远端缺那个模型文件、
 * 或那个枚举值不在远端版本的 COMBO 列表里。节点类探测（requiredForKit）看不见这一层。 */

/** 模型文件输入（缺值要说「模型文件缺失」而不是泛泛的枚举）。 */
const LOADER_MODEL_INPUTS = new Map([
	["UNETLoader", ["unet_name"]],
	["CLIPLoader", ["clip_name"]],
	["VAELoader", ["vae_name"]],
	["CheckpointLoaderSimple", ["ckpt_name"]],
	["LoraLoader", ["lora_name"]],
	["LoraLoaderModelOnly", ["lora_name"]],
]);

/** 运行时才上传的媒体文件输入：预检不查它们（{{占位符}} 或本轮上传名都不该被当缺项）。 */
const MEDIA_FILE_INPUTS = new Map([
	["LoadImage", ["image"]],
	["LoadImageMask", ["image"]],
	["LoadImageBatch", ["image"]],
]);

/** /object_info 里某个输入的 COMBO 可选列表（第一元素是数组才算；读不到规格返回 null ⇒ 跳过）。 */
function comboOptionsOf(info, classType, input) {
	const spec = info?.[classType]?.input;
	const row = spec?.required?.[input] ?? spec?.optional?.[input];
	return Array.isArray(row) && Array.isArray(row[0]) ? row[0] : null;
}

/** 一条缺项的中文句子：哪枚节点、哪个输入、哪个值（路由回执与 problems 都用它）。 */
export function literalGapSentence(gap) {
	const model = LOADER_MODEL_INPUTS.get(gap.classType)?.includes(gap.input) === true;
	return `#${gap.node} ${gap.classType}.${gap.input} 的${model ? "模型文件" : "取值"}「${gap.value}」不在这台 ComfyUI 的${model ? "模型" : "可选"}列表里`;
}

/**
 * 图上所有【写死字面量】对照远端 /object_info 的 COMBO 列表：返回 [{node, classType, input, value}]。
 * 跳过：连线、{{占位符}}、空串、非字符串/数字、读不到规格的输入、运行时上传的媒体文件输入。
 * 类不在远端的不重复报（那是 requiredForKit/节点探测那一层的事）。
 */
export function graphLiteralGaps(graph, objectInfo) {
	const info = objectInfo !== null && typeof objectInfo === "object" && !Array.isArray(objectInfo) ? objectInfo : null;
	if (info === null || graph === null || typeof graph !== "object" || Array.isArray(graph)) return [];
	const gaps = [];
	for (const [id, node] of Object.entries(graph)) {
		const classType = classOf(node);
		if (classType === "" || !Object.prototype.hasOwnProperty.call(info, classType)) continue;
		for (const [input, value] of Object.entries(node?.inputs ?? {})) {
			if (typeof value !== "string" && typeof value !== "number") continue;
			if (typeof value === "string" && (value.includes("{{") || value.trim() === "")) continue;
			if (MEDIA_FILE_INPUTS.get(classType)?.includes(input) === true) continue;
			if (classType.startsWith("VHS_") && (input === "video" || input === "audio")) continue;
			const options = comboOptionsOf(info, classType, input);
			if (options === null) continue;
			if (options.some((option) => option === value || String(option) === String(value))) continue;
			gaps.push({ node: String(id), classType, input, value });
		}
	}
	return gaps;
}

/** 模板固定枚举字面量对照远端（模板没有加载器/媒体输入，@接缝 token 不落字面量）。 */
function templateLiteralGaps(variant, info) {
	if (CHAIN_EDGES[variant] === undefined) return [];
	return graphLiteralGaps(templateGraph(variant, {}), info);
}

/**
 * §3.2：一发 /object_info 判两套链（绝不复用 0.9.6 的 chainBoardReadout / probeChainBoards /
 * outpaintKitSummary 语义 —— 那三条的中文话术被 tests/verify-0.9.6-outpaint-chain.mjs 钉着）。
 * 返回 {ok, definitive, kits, errors}；拿不到读数 ⇒ ok:false（保存期不换、手动换链 502）。
 */
export async function probeInpaintChainKits(baseUrl, options = {}) {
	const base = typeof baseUrl === "string" ? baseUrl.trim().replace(/\/+$/, "") : "";
	const errors = [];
	if (base === "") {
		return { ok: false, definitive: false, kits: chainKitAvailability(null).kits, errors: ["没有配置 ComfyUI 地址：插件不能凭印象注入节点类"], objectInfo: null };
	}
	const fetchImpl = typeof options.fetchImpl === "function" ? options.fetchImpl : globalThis.fetch;
	const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 8_000;
	if (typeof fetchImpl !== "function") {
		return { ok: false, definitive: false, kits: chainKitAvailability(null).kits, errors: ["这个运行时没有 fetch，读不到 /object_info"], objectInfo: null };
	}
	let objectInfo = null;
	try {
		const response = await fetchImpl(`${base}/object_info`, { signal: AbortSignal.timeout(timeoutMs) });
		if (response === null || typeof response !== "object") throw new Error("响应不是对象");
		if (response.ok !== true) throw new Error(`/object_info 返回 ${response.status ?? "?"}`);
		objectInfo = await response.json();
	} catch (error) {
		errors.push(error instanceof Error ? error.message : String(error));
	}
	if (objectInfo === null || typeof objectInfo !== "object" || Array.isArray(objectInfo)) {
		if (errors.length === 0) errors.push("/object_info 的响应不是对象表");
		return { ok: false, definitive: false, kits: chainKitAvailability(null).kits, errors, objectInfo: null };
	}
	const verdict = chainKitAvailability(objectInfo, { graph: options.graph });
	return { ok: true, definitive: verdict.definitive, kits: verdict.kits, errors, objectInfo };
}

/* ------------------------------------------------------------------ ② canonical 模板（N-1 归一化后的两套链）
 *   逐字取自 dev/workflows/inpaint/ 两份样例，按 §1.5 的归一化清单改线：
 *   · goohai：删 179/277/308/332（PE 改写链）与 311/204/330/329/260/348（绿色标记 + 预览分支）、
 *     315/341（GoohaiDisplayAny 展示）、331（LoRA 直通开关）；201:1 直接喂 207 与 250.图像；
 *     314.model 直连 8:0；288（万能滑杆）换成字面 2048；307 的 value 改成样例提示词（O-6）。
 *   · layerstyle：17.prompt 的字面值搬进一枚 PrimitiveStringMultiline。
 *   两套都不带 LoadImage / SaveImage / 三个加载器 —— 那是稳定帧，换链时接用户图上原有的。
 */

const GOOHAI_TEMPLATE = {
	dshic_g_crop: {
		class_type: "GH_MaskCropV2",
		_meta: { title: "[dsh] 孤海-遮罩裁剪V2", aux_id: "goohai/Goohaitools-comfyui" },
	},
	dshic_g_scalerange: {
		class_type: "图像缩放范围孤海",
		_meta: { title: "[dsh] 图像缩放（范围）孤海", aux_id: "goohai/Goohaitools-comfyui" },
	},
	dshic_g_size: { class_type: "GetImageSize", _meta: { title: "[dsh] 获取图像尺寸", cnr_id: "comfy-core" } },
	dshic_g_scale: {
		class_type: "图像缩放V2_孤海",
		_meta: { title: "[dsh] 图像缩放V2 孤海", aux_id: "goohai/Goohaitools-comfyui" },
	},
	dshic_g_prompt: { class_type: "PrimitiveStringMultiline", _meta: { title: "[dsh] 链默认提示词", cnr_id: "comfy-core" } },
	dshic_g_enc: { class_type: "TextEncodeQwenImage21GH", _meta: { title: "[dsh] Qwen Image 2.1 文本编码 GH", aux_id: "goohai/Goohaitools-comfyui" } },
	dshic_g_noise: { class_type: "RandomNoise", _meta: { title: "[dsh] 随机噪波", cnr_id: "comfy-core" } },
	dshic_g_sampler: { class_type: "KSamplerSelect", _meta: { title: "[dsh] K采样器选择", cnr_id: "comfy-core" } },
	dshic_g_sigmas: { class_type: "ManualSigmas", _meta: { title: "[dsh] 自定义Sigmas - 9步（官方为8步）", cnr_id: "comfy-core" } },
	dshic_g_guider: { class_type: "BasicGuider", _meta: { title: "[dsh] 基本引导器", cnr_id: "comfy-core" } },
	dshic_g_sam: { class_type: "SamplerCustomAdvanced", _meta: { title: "[dsh] 自定义采样器（高级）", cnr_id: "comfy-core" } },
	dshic_g_decode: { class_type: "VAEDecode", _meta: { title: "[dsh] VAE解码", cnr_id: "comfy-core" } },
	dshic_g_restore: { class_type: "GH_CropRestore", _meta: { title: "[dsh] 孤海-裁剪恢复", aux_id: "goohai/Goohaitools-comfyui" } },
};

const LAYERSTYLE_TEMPLATE = {
	dshic_l_int: { class_type: "PrimitiveInt", _meta: { title: "[dsh] 裁切预留像素", cnr_id: "comfy-core" } },
	dshic_l_grow: { class_type: "GrowMaskWithBlur", _meta: { title: "[dsh] Grow Mask With Blur" } },
	dshic_l_crop: { class_type: "LayerUtility: CropByMask V2", _meta: { title: "[dsh] LayerUtility: CropByMask V2" } },
	dshic_l_scale: { class_type: "LayerUtility: ImageScaleByAspectRatio V2", _meta: { title: "[dsh] LayerUtility: ImageScaleByAspectRatio V2" } },
	dshic_l_prompt: { class_type: "PrimitiveStringMultiline", _meta: { title: "[dsh] 链默认提示词", cnr_id: "comfy-core" } },
	dshic_l_enc: { class_type: "TextEncodeQwenImage21", _meta: { title: "[dsh] 文本编码 Qwen Image 2.1" } },
	dshic_l_encode: { class_type: "VAEEncode", _meta: { title: "[dsh] VAE编码", cnr_id: "comfy-core" } },
	dshic_l_noise: { class_type: "SetLatentNoiseMask", _meta: { title: "[dsh] 设置Latent噪波遮罩", cnr_id: "comfy-core" } },
	dshic_l_ks: { class_type: "KSampler", _meta: { title: "[dsh] K采样器", cnr_id: "comfy-core" } },
	dshic_l_decode: { class_type: "VAEDecode", _meta: { title: "[dsh] VAE解码", cnr_id: "comfy-core" } },
	dshic_l_resize: { class_type: "ResizeImageMaskNode", _meta: { title: "[dsh] 调整图像/掩码大小" } },
	dshic_l_restore: { class_type: "LayerUtility: RestoreCropBox", _meta: { title: "[dsh] LayerUtility: RestoreCropBox" } },
};

/** 提示词字面默认值（也是 O-6 换 defaults.prompt 时读的那一份）。 */
const CHAIN_PROMPT_LITERALS = Object.freeze({
	goohai: "移除图像中的绿色区域",
	layerstyle: "3D模型，UE5渲染风格，女性精致的脸，去除脸前的白色的环状物体",
});

/** 链的接缝表：占位 token 换真节点 id 之后，整套链的连线与字面 widget 就照这张表落。 */
const CHAIN_EDGES = Object.freeze({
	goohai: Object.freeze({
		dshic_g_crop: {
			class_type: "GH_MaskCropV2",
			widgets: { 遮罩填充: true, 扩展系数上: 1.320001220703125, 扩展系数下: 1.379998779296875, 扩展系数左: 1.4000000000000004, 扩展系数右: 1.4000000000000004, 输出尺寸: "原像素", 自定义宽: 1024, 自定义高: 1024, 倍数取整: 0 },
			inputs: { 图像: "@imageSrc", 遮罩: "@maskSrc" },
		},
		dshic_g_scalerange: {
			class_type: "图像缩放范围孤海",
			widgets: { 限制模式: "长边", 最小尺寸: 768, 最大尺寸: 2048, 整除数: 32 },
			inputs: { 图像: ["dshic_g_crop", 1] },
		},
		dshic_g_size: { class_type: "GetImageSize", widgets: {}, inputs: { image: ["dshic_g_scalerange", 0] } },
		dshic_g_scale: {
			class_type: "图像缩放V2_孤海",
			widgets: { 缩放方法: "自定义宽高", 将边缩放到: 1024, 缩放插值: "Lanczos", 缩放模式: "拉伸", 固定方向: "居中", 执行条件: "总是", 填充颜色: "#364254", 整除数: 0 },
			inputs: { 宽度: ["dshic_g_size", 0], 高度: ["dshic_g_size", 1], 图像: ["dshic_g_scalerange", 0], 遮罩: ["dshic_g_crop", 2] },
		},
		dshic_g_prompt: { class_type: "PrimitiveStringMultiline", widgets: { value: CHAIN_PROMPT_LITERALS.goohai }, inputs: {} },
		dshic_g_enc: {
			class_type: "TextEncodeQwenImage21GH",
			widgets: { negative_prompt: "", mode: "填充", ref_image_size: "自动" },
			inputs: { prompt: ["dshic_g_prompt", 0], latent_width: ["dshic_g_scale", 1], latent_height: ["dshic_g_scale", 2], clip: "@clipSrc", vae: "@vaeSrc", image_01: ["dshic_g_scale", 0] },
		},
		dshic_g_noise: { class_type: "RandomNoise", widgets: { noise_seed: 529607729291999 }, inputs: {} },
		dshic_g_sampler: { class_type: "KSamplerSelect", widgets: { sampler_name: "euler_ancestral" }, inputs: {} },
		dshic_g_sigmas: {
			class_type: "ManualSigmas",
			widgets: { sigmas: "1.0, 0.978453, 0.954180, 0.926626, 0.895080, 0.845148, 0.704534, 0.414568, 0.150000,0" },
			inputs: {},
		},
		dshic_g_guider: { class_type: "BasicGuider", widgets: {}, inputs: { model: "@unetSrc", conditioning: ["dshic_g_enc", 0] } },
		dshic_g_sam: {
			class_type: "SamplerCustomAdvanced",
			widgets: {},
			inputs: { noise: ["dshic_g_noise", 0], guider: ["dshic_g_guider", 0], sampler: ["dshic_g_sampler", 0], sigmas: ["dshic_g_sigmas", 0], latent_image: ["dshic_g_enc", 2] },
		},
		dshic_g_decode: { class_type: "VAEDecode", widgets: {}, inputs: { samples: ["dshic_g_sam", 0], vae: "@vaeSrc" } },
		dshic_g_restore: {
			class_type: "GH_CropRestore",
			widgets: { 遮罩扩展百分比: 4, 遮罩羽化百分比: 5, 颜色还原强度: 1 },
			inputs: { 接缝: ["dshic_g_crop", 0], 裁剪图像: ["dshic_g_decode", 0] },
		},
	}),
	layerstyle: Object.freeze({
		dshic_l_int: { class_type: "PrimitiveInt", widgets: { value: 40 }, inputs: {} },
		dshic_l_grow: {
			class_type: "GrowMaskWithBlur",
			widgets: { expand: 5, incremental_expandrate: 0.1, tapered_corners: false, flip_input: false, blur_radius: 5, lerp_alpha: 1, decay_factor: 1, fill_holes: false },
			inputs: { mask: "@maskSrc" },
		},
		dshic_l_crop: {
			class_type: "LayerUtility: CropByMask V2",
			widgets: { invert_mask: false, detect: "mask_area", round_to_multiple: "8" },
			inputs: { top_reserve: ["dshic_l_int", 0], bottom_reserve: ["dshic_l_int", 0], left_reserve: ["dshic_l_int", 0], right_reserve: ["dshic_l_int", 0], image: "@imageSrc", mask: ["dshic_l_grow", 0] },
		},
		dshic_l_scale: {
			class_type: "LayerUtility: ImageScaleByAspectRatio V2",
			widgets: { aspect_ratio: "original", proportional_width: 1, proportional_height: 1, fit: "letterbox", method: "lanczos", round_to_multiple: "32", scale_to_side: "total_pixel(kilo pixel)", scale_to_length: 1500, background_color: "#000000" },
			inputs: { image: ["dshic_l_crop", 0], mask: ["dshic_l_crop", 1] },
		},
		dshic_l_prompt: { class_type: "PrimitiveStringMultiline", widgets: { value: CHAIN_PROMPT_LITERALS.layerstyle }, inputs: {} },
		dshic_l_enc: {
			class_type: "TextEncodeQwenImage21",
			widgets: { negative_prompt: "", resolution: 1024 },
			inputs: { prompt: ["dshic_l_prompt", 0], clip: "@clipSrc", "images.image_1": ["dshic_l_scale", 0], vae: "@vaeSrc" },
		},
		dshic_l_encode: { class_type: "VAEEncode", widgets: {}, inputs: { pixels: ["dshic_l_scale", 0], vae: "@vaeSrc" } },
		dshic_l_noise: { class_type: "SetLatentNoiseMask", widgets: {}, inputs: { samples: ["dshic_l_encode", 0], mask: ["dshic_l_scale", 1] } },
		dshic_l_ks: {
			class_type: "KSampler",
			widgets: { seed: 62307680563757, steps: 8, cfg: 1, sampler_name: "euler", scheduler: "simple", denoise: 1 },
			inputs: { model: "@unetSrc", positive: ["dshic_l_enc", 0], negative: ["dshic_l_enc", 1], latent_image: ["dshic_l_noise", 0] },
		},
		dshic_l_decode: { class_type: "VAEDecode", widgets: {}, inputs: { samples: ["dshic_l_ks", 0], vae: "@vaeSrc" } },
		dshic_l_resize: {
			class_type: "ResizeImageMaskNode",
			widgets: { resize_type: "match size", "resize_type.crop": "center", scale_method: "area" },
			inputs: { input: ["dshic_l_decode", 0], "resize_type.match": ["dshic_l_crop", 0] },
		},
		dshic_l_restore: {
			class_type: "LayerUtility: RestoreCropBox",
			widgets: { invert_mask: false },
			inputs: { background_image: "@restoreBg", croped_image: ["dshic_l_resize", 0], crop_box: ["dshic_l_crop", 2] },
		},
	}),
});

/** 稳定帧落点（§2.3 槽位表）：换链后这些输入接回用户图上保留的节点。 */
export const INPAINT_CHAIN_SLOTS = Object.freeze({
	goohai: Object.freeze({
		imageSrc: { node: "dshic_g_crop", input: "图像" },
		maskSrc: { node: "dshic_g_crop", input: "遮罩" },
		promptSrc: { node: "dshic_g_enc", input: "prompt" },
		clipSrc: { node: "dshic_g_enc", input: "clip" },
		vaeSrc: { node: "dshic_g_enc", input: "vae" },
		unetSrc: { node: "dshic_g_guider", input: "model" },
		vaeEncode: null,
		vaeDecode: { node: "dshic_g_decode", input: "vae" },
		saveSink: { node: "dshic_g_restore", slot: 0 },
	}),
	layerstyle: Object.freeze({
		imageSrc: { node: "dshic_l_crop", input: "image" },
		maskSrc: { node: "dshic_l_grow", input: "mask" },
		restoreBg: { node: "dshic_l_restore", input: "background_image" },
		promptSrc: { node: "dshic_l_enc", input: "prompt" },
		clipSrc: { node: "dshic_l_enc", input: "clip" },
		vaeSrc: { node: "dshic_l_enc", input: "vae" },
		unetSrc: { node: "dshic_l_ks", input: "model" },
		vaeEncode: { node: "dshic_l_encode", input: "vae" },
		vaeDecode: { node: "dshic_l_decode", input: "vae" },
		saveSink: { node: "dshic_l_restore", slot: 0 },
	}),
});

/** 采样链的入口（CONDITIONING 输入）：图上除模板之外还有别的消费者 ⇒ 无法安全交接 ⇒ 放弃换链。 */
const CHAIN_CONDITIONING_CONSUMERS = Object.freeze({
	goohai: Object.freeze([{ node: "dshic_g_guider", input: "conditioning" }]),
	layerstyle: Object.freeze([{ node: "dshic_l_ks", input: "positive" }, { node: "dshic_l_ks", input: "negative" }]),
});

/** 换链要摘掉的旧链器官 id 表（按 variant 拼出来，不靠「认链」去猜图上哪些节点属于链）。 */
const CHAIN_KIT_NODE_IDS = Object.freeze({
	goohai: Object.freeze([
		"dshic_g_crop", "dshic_g_scalerange", "dshic_g_size", "dshic_g_scale", "dshic_g_prompt", "dshic_g_enc", "dshic_g_noise", "dshic_g_sampler", "dshic_g_sigmas", "dshic_g_guider", "dshic_g_sam", "dshic_g_decode", "dshic_g_restore",
		// 样例原图（未经归一化、例如刚从 dev 通道导入的条目）里那套链的真实 id。
		"201", "207", "250", "255", "267", "268", "271", "274", "314", "312", "252", "256",
		// N-1 归一化清单里「删掉」的那些：换链时一并摘走（换出来的图里没有它们）。
		"179", "277", "308", "332", "204", "330", "329", "260", "331", "311", "348", "315", "341",
	]),
	layerstyle: Object.freeze([
		"dshic_l_int", "dshic_l_grow", "dshic_l_crop", "dshic_l_scale", "dshic_l_prompt", "dshic_l_enc", "dshic_l_encode", "dshic_l_noise", "dshic_l_ks", "dshic_l_decode", "dshic_l_resize", "dshic_l_restore",
		"1", "8", "11", "17", "20", "24", "25", "31", "35", "37", "40",
	]),
});

/** 只读地取一份模板（深拷贝 + 占位 token 换成真落点）。 */
function templateGraph(variant, sources) {
	const seams = CHAIN_EDGES[variant];
	const out = {};
	for (const [id, seam] of Object.entries(seams)) {
		const inputs = {};
		for (const [input, value] of Object.entries(seam.inputs)) {
			if (typeof value === "string" && value.startsWith("@")) {
				const src = sources?.[value.slice(1)];
				if (Array.isArray(src)) inputs[input] = [String(src[0]), Number(src[1]) || 0];
				continue;
			}
			inputs[input] = Array.isArray(value) ? [String(value[0]), Number(value[1]) || 0] : value;
		}
		const node = { inputs: { ...structuredClone(seam.widgets), ...inputs }, class_type: seam.class_type };
		const meta = variant === "goohai" ? GOOHAI_TEMPLATE[id] : LAYERSTYLE_TEMPLATE[id];
		if (meta?._meta) node._meta = { ...meta._meta };
		out[id] = node;
	}
	return out;
}

/** 模板里「按链默认提示词字面值」那一份（O-6 换 defaults.prompt 用）。 */
export function chainPromptLiteral(variant) {
	return CHAIN_PROMPT_LITERALS[variant] ?? "";
}

/* ------------------------------------------------------------------ ③ 检测（§2.2） */

function classOf(node) {
	return typeof node?.class_type === "string" ? node.class_type : "";
}

function isLinkValue(value) {
	return Array.isArray(value) && value.length >= 2 && typeof value[0] === "string";
}

function hasClass(graph, classType) {
	return Object.values(graph).some((node) => classOf(node) === classType);
}

/** 采样节点两枚（§2.2 layerstyle 闭包锚点的下游落点：latent 最终喂进它们才算接上了采样）。 */
const SAMPLER_CLASSES = ["KSampler", "SamplerCustomAdvanced"];

/** 某个输入当前连自哪一枚节点（不是连线就返回 null）。 */
function linkSourceId(graph, id, input) {
	const value = graph?.[id]?.inputs?.[input];
	return isLinkValue(value) ? String(value[0]) : null;
}

/** 沿连线向上走（防环），看闭包里有没有某个类 —— 「这两枚节点是不是真的串成一条链」的证据。 */
function closureHasClass(graph, startIds, wanted, limit = 200) {
	const seen = new Set();
	const queue = [...startIds];
	let steps = 0;
	while (queue.length > 0 && steps++ < limit) {
		const id = queue.shift();
		if (seen.has(id)) continue;
		seen.add(id);
		const node = graph[id];
		if (node === undefined) continue;
		if (wanted.some((classType) => classOf(node) === classType)) return true;
		for (const value of Object.values(node.inputs ?? {})) {
			if (isLinkValue(value)) queue.push(String(value[0]));
		}
	}
	return false;
}

/** 沿连线向下走（防环），看这套链的 latent 出口最终是不是喂进了采样/消费节点。 */
function closureReachesClass(graph, startIds, wanted, limit = 200) {
	const edges = new Map();
	for (const [id, node] of Object.entries(graph)) {
		for (const value of Object.values(node?.inputs ?? {})) {
			if (!isLinkValue(value)) continue;
			const list = edges.get(String(value[0])) ?? [];
			list.push(id);
			edges.set(String(value[0]), list);
		}
	}
	const seen = new Set();
	const queue = [...startIds];
	let steps = 0;
	while (queue.length > 0 && steps++ < limit) {
		const id = queue.shift();
		if (seen.has(id)) continue;
		seen.add(id);
		const node = graph[id];
		if (node === undefined) continue;
		if (wanted.some((classType) => classOf(node) === classType)) return true;
		for (const next of edges.get(id) ?? []) queue.push(next);
	}
	return false;
}

/**
 * kitOfGraph / detectChainVariant —— 「这张图现在用的是哪一套蒙版处理链」（§2.2）。
 * 返回 {variant, score, anchors, classes, notes, mixed}：
 *   · 候选 = 该套有结构锚点（连线签名），或该套【最小必选核心件】(KIT_CORE_CLASSES) 全在场；
 *   · 只有一个候选 ⇒ 就是它；只有零件、没有连线（用户删过节点）也照样认这一套，
 *     note 明说「原链不完整，换链会按模板重建」（§2.2 末条，归一化出口）；
 *   · 两个候选 ⇒ 取 score 高的那一套（score = 命中类数×2 + 命中锚点数×3，§2.2 裁决句）；
 *   · 两个候选且 score 并列（用户混拼）⇒ {variant:null, mixed:true}，不换；
 *   · 零候选 ⇒ variant:null（保存期不换；手动换链按 §3.4 拒）。
 */
export function detectChainVariant(graph) {
	const notes = [];
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) {
		return { variant: null, score: 0, anchors: [], classes: {}, notes: ["没有工作流图，谈不上蒙版处理链。"], mixed: false };
	}
	const classes = {};
	const scores = {};
	const anchorList = [];
	for (const variant of INPAINT_CHAIN_VARIANTS) {
		const required = requiredForKit(variant);
		const found = required.filter((classType) => hasClass(graph, classType));
		const missing = required.filter((classType) => !found.includes(classType));
		classes[variant] = { found, missing };
		scores[variant] = found.length * 2;
	}
	/* 结构锚点：必选类只能证明「这台机器/这张图上有这些零件」，连线关系才证明它们真串成了那条回补链
	   （0.9.6 需求①的「链签名要带连线」教训）。锚点按【类 + 连线】判，不写死样例导出的节点号：
	   用户自己接的链、以及换过一次链之后的 dshic_* 模板（号完全不同）都要认得出来。
	   每套最多记两条（一条边 + 一条闭包），两套的锚点数因此对称，score 不会被单侧重复命中抬高。 */
	const cropRestores = Object.keys(graph).filter((id) => classOf(graph[id]) === "GH_CropRestore");
	for (const id of cropRestores) {
		const link = graph[id]?.inputs?.["接缝"];
		if (isLinkValue(link) && classOf(graph[String(link[0])]) === "GH_MaskCropV2") {
			anchorList.push({ variant: "goohai", kind: "edge", where: `GH_CropRestore.接缝 ← GH_MaskCropV2:0（#${id}.接缝 ← #${String(link[0])}:0）` });
			break;
		}
	}
	if (cropRestores.length > 0) {
		/* §2.2 写的闭包式是「GH_CropRestore.裁剪图像 闭包里有 VAEDecode」；这里另收一条更严的等价式
		   （上游闭包里直接有 GH_MaskCropV2 本体，样例导出里就是这一条：接缝那条连线本身就是裁切元数据）。
		   两种命中一种即算，并且只计一次分。 */
		if (closureHasClass(graph, cropRestores, ["GH_MaskCropV2"])) {
			anchorList.push({ variant: "goohai", kind: "closure", where: "GH_CropRestore.接缝/裁剪图像 闭包里有 GH_MaskCropV2" });
		} else {
			const cropSources = cropRestores.map((id) => linkSourceId(graph, id, "裁剪图像")).filter((id) => id !== null);
			if (cropSources.length > 0 && closureHasClass(graph, cropSources, ["VAEDecode"])) {
				anchorList.push({ variant: "goohai", kind: "closure", where: "GH_CropRestore.裁剪图像 闭包里有 VAEDecode" });
			}
		}
	}
	const restoreBoxes = Object.keys(graph).filter((id) => classOf(graph[id]) === "LayerUtility: RestoreCropBox");
	for (const id of restoreBoxes) {
		const link = graph[id]?.inputs?.crop_box;
		if (isLinkValue(link) && classOf(graph[String(link[0])]) === "LayerUtility: CropByMask V2") {
			anchorList.push({ variant: "layerstyle", kind: "edge", where: `RestoreCropBox.crop_box ← CropByMask V2:2（#${id}.crop_box ← #${String(link[0])}）` });
			break;
		}
	}
	if (hasClass(graph, "SetLatentNoiseMask")) {
		const setIds = Object.keys(graph).filter((id) => classOf(graph[id]) === "SetLatentNoiseMask");
		if (closureHasClass(graph, setIds, ["VAEEncode"]) && closureReachesClass(graph, setIds, SAMPLER_CLASSES)) {
			anchorList.push({ variant: "layerstyle", kind: "closure", where: "SetLatentNoiseMask 上游有 VAEEncode、下游接到采样器" });
		}
	}
	for (const anchor of anchorList) scores[anchor.variant] += 3;
	const goohaiAnchors = anchorList.filter((anchor) => anchor.variant === "goohai");
	const layerAnchors = anchorList.filter((anchor) => anchor.variant === "layerstyle");
	/* §2.2 的裁决：候选 = 有连线锚点，或该套最小必选核心件全在场（缺一不判那一套）。
	   注意不能用【必选类全表】做这一步：那张表里混着任何 Qwen 图都有的零件（VAEEncode / KSampler /
	   GetImageSize…），H3 那类普通编辑图因此会被误认成套链，而 §3.5 要的是那种图零行为。 */
	const candidates = INPAINT_CHAIN_VARIANTS.filter((variant) => anchorList.some((anchor) => anchor.variant === variant) || coreKitClassesInGraph(graph, variant));
	let variant = null;
	if (candidates.length === 1) {
		variant = candidates[0];
	} else if (candidates.length === 2) {
		if (scores.goohai === scores.layerstyle) {
			notes.push("这条图里两套蒙版处理链的节点混在一起（两套链的签名同时成立、命中分数又并列），插件不敢替你去拆，换链已放弃。");
			return { variant: null, score: 0, anchors: anchorList, classes, notes, mixed: true };
		}
		variant = scores.goohai > scores.layerstyle ? "goohai" : "layerstyle";
		const loser = variant === "goohai" ? "layerstyle" : "goohai";
		notes.push(`这条图里两套蒙版处理链都有零件（用户混拼）：按 §2.2 的命中分数取 ${INPAINT_CHAIN_TAGS[variant]}（${scores[variant]} 分 vs ${scores[loser]} 分），换链会把两套零件一起摘掉、按这一套的模板重建。`);
	}
	if (variant === null) {
		const why = INPAINT_CHAIN_VARIANTS.map((variantName) => `${INPAINT_CHAIN_TAGS[variantName]} 缺 ${missingCoreKitClasses(graph, variantName).join("、")}`).join("；");
		return { variant: null, score: 0, anchors: anchorList, classes, notes: [`这条图里没有可识别的放大链/回补链签名（${why}：两套的核心件各缺一块，又没有任一组的连线锚点）。`], mixed: false };
	}
	if (classes[variant].missing.length > 0) {
		notes.push(`原链不完整（缺 ${classes[variant].missing.join("、")}）：换链会按模板重建整条链。`);
	} else if (classes[variant].missing.length === 0 && anchorList.every((anchor) => anchor.variant !== variant)) {
		notes.push("认到的是零件、不是完整连线签名：换链会按模板重建整条链。");
	}
	return { variant, score: scores[variant], anchors: anchorList.filter((anchor) => anchor.variant === variant), classes, notes, mixed: false };
}

/** 设计文档里用的名字（§2.2 kitOfGraph）：与 detectChainVariant 同一个函数，两个名字都留着便于对读。 */
export const kitOfGraph = detectChainVariant;

/* ------------------------------------------------------------------ ④ 链标签（§2.6） */

/**
 * 链标签的去旧加新：删掉【两套】旧链标签、把新标签加到数组末尾、用户别的标签与顺序一位不动。
 * 8 格已满且换不了（没有旧链标签可腾）⇒ problems（调用方必须整笔放弃，一处不落）。
 * 两套标签都在（脏数据）⇒ 两个都删、只加新的，并 note 说明。
 */
export function applyChainTags(tags, variant) {
	const notes = [];
	const problems = [];
	const old = normalizeTags(tags);
	if (INPAINT_CHAIN_VARIANTS.includes(variant) === false) {
		return { tags: old, changed: false, notes, problems: [`不认识这套链：${JSON.stringify(variant)}（只能换 goohai / layerstyle）`] };
	}
	const others = old.filter((tag) => tag !== INPAINT_CHAIN_TAGS.goohai && tag !== INPAINT_CHAIN_TAGS.layerstyle);
	const present = old.filter((tag) => tag === INPAINT_CHAIN_TAGS.goohai || tag === INPAINT_CHAIN_TAGS.layerstyle);
	if (present.length > 1) notes.push("条目上同时挂着两套链标签（旧数据或手工加过）：插件把两套都摘掉，只留换链后的那一套。");
	const wanted = [...others, INPAINT_CHAIN_TAGS[variant]];
	if (wanted.length > TAG_MAX_COUNT) {
		problems.push(`标签已满（${TAG_MAX_COUNT} 条上限），换链需要腾一格`);
		return { tags: old, changed: false, notes, problems };
	}
	try {
		return { tags: validateTags(wanted), changed: JSON.stringify(wanted) !== JSON.stringify(old), notes, problems };
	} catch (error) {
		return { tags: old, changed: false, notes, problems: [error instanceof Error ? error.message : String(error)] };
	}
}

/* ------------------------------------------------------------------ ⑤ 替换引擎（§2.3 + §2.4） */

const DISPLAY_ONLY_CLASS_RE = /^Preview/i;

/** 稳定帧：加载器按图上 id 升序各取第一枚（§1.4：两套样例都只有一个 UNETLoader，别带第二个）。 */
function firstNodeByClass(graph, classTypes, { titleHint = null } = {}) {
	const wanted = Array.isArray(classTypes) ? classTypes : [classTypes];
	const ids = Object.keys(graph).filter((id) => wanted.includes(classOf(graph[id])));
	if (ids.length === 0) return null;
	ids.sort((a, b) => {
		const na = Number(a);
		const nb = Number(b);
		if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
		return String(a).localeCompare(String(b));
	});
	if (titleHint !== null) {
		const hinted = ids.find((id) => titleHint.test(String(graph[id]?._meta?.title ?? "")));
		if (hinted !== undefined) return hinted;
	}
	return ids[0];
}

/** 主图 = 链实际读的那枚 LoadImage（先从链的图像入口回走一步），走不通才按 id 升序猜第一枚。 */
function pickMainLoadImage(graph, previousLanding) {
	const fromChain = [];
	for (const slot of ["imageSrc", "restoreBg"]) {
		const landing = INPAINT_CHAIN_SLOTS[previousLanding ?? ""]?.[slot];
		if (!landing) continue;
		const value = graph[landing.node]?.inputs?.[landing.input];
		if (isLinkValue(value) && classOf(graph[String(value[0])]) === "LoadImage") fromChain.push(String(value[0]));
	}
	if (fromChain.length > 0) return fromChain[0];
	const ids = Object.keys(graph).filter((id) => classOf(graph[id]) === "LoadImage");
	if (ids.length === 0) return null;
	ids.sort((a, b) => {
		const na = Number(a);
		const nb = Number(b);
		if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
		return String(a).localeCompare(String(b));
	});
	return ids[0];
}

/** 提示词文本源：用户图上喂进编码器 prompt 的那枚文本节点（N-1 之后它就是绑定的落点）。 */
function pickPromptSource(graph, promptInput) {
	const value = graph[promptInput.node]?.inputs?.[promptInput.input];
	if (!isLinkValue(value)) return null;
	const sourceId = String(value[0]);
	const source = graph[sourceId];
	if (source === undefined) return null;
	const inputs = source.inputs ?? {};
	for (const key of ["value", "text", "string", "prompt"]) {
		const raw = inputs[key];
		if (typeof raw === "string" && !Array.isArray(raw)) return { node: sourceId, input: key, value: raw };
	}
	return null;
}

/** 那一套链在【这张图上】的器官节点：按器官类表认（样例导出后 id 会变，按 id 认不长久），
 *  外加所有 dshic_* 前缀（插件自己放的，必然属于链）。稳定帧类不在器官类表里 ⇒ 一条都不会误删。 */
export function oldKitNodeIds(graph, variant) {
	const kit = new Set(INPAINT_CHAIN_KIT_CLASSES[variant] ?? []);
	const ids = [];
	for (const [id, node] of Object.entries(graph)) {
		if (String(id).startsWith(INPAINT_CHAIN_NODE_PREFIX)) {
			ids.push(id);
			continue;
		}
		if (kit.has(classOf(node))) ids.push(id);
	}
	return ids;
}

/** 通往出图的节点集合（从 SaveImage 沿连线向上回溯）：这些节点不能当垃圾删。 */
function liveNodeIds(graph) {
	const live = new Set();
	const queue = Object.keys(graph).filter((id) => classOf(graph[id]) === "SaveImage");
	let steps = 0;
	while (queue.length > 0 && steps++ < 600) {
		const id = queue.shift();
		if (live.has(id)) continue;
		live.add(id);
		for (const value of Object.values(graph[id]?.inputs ?? {})) {
			if (isLinkValue(value)) queue.push(String(value[0]));
		}
	}
	return live;
}

/**
 * 删完旧链之后修断线（逐轮，直到没有指着已删节点的输入）：
 *  · 这个消费者自己已经不在通往出图的路上（旧链的中间节点，比如 goohai 那枚 VAEDecode / GetImageSize）
 *    或它是预览（DISPLAY_ONLY_CLASS_RE，O-8）⇒ 随旧链一起删，note 点名；
 *  · 它还在通往出图的路上 ⇒ 说明用户接的活分支吃着旧链输出 ⇒ problems 放弃换链，绝不留下一条断线的图。
 */
function repairDanglingConsumers(graph, notes, problems, removed) {
	const swept = [];
	for (let guard = 0; guard < 400; guard += 1) {
		const dangling = [];
		for (const [id, node] of Object.entries(graph)) {
			for (const [input, value] of Object.entries(node?.inputs ?? {})) {
				if (!isLinkValue(value)) continue;
				const src = String(value[0]);
				if (graph[src] !== undefined) continue;
				dangling.push({ id, input, src });
			}
		}
		if (dangling.length === 0) break;
		const live = liveNodeIds(graph);
		let progressed = false;
		for (const { id, input, src } of dangling) {
			if (graph[id] === undefined) continue;
			if (!live.has(id) || DISPLAY_ONLY_CLASS_RE.test(classOf(graph[id]))) {
				delete graph[id];
				swept.push(id);
				removed.push(id);
				progressed = true;
				continue;
			}
			problems.push(`#${id}.${input} 原来吃着旧链的输出 #${src}，而且它还在通往出图的路上：换链会把这条边断掉，插件不替你拆自己接的分支，换链已放弃（请先在编辑器里断开这条边）。`);
			return;
		}
		if (!progressed) break;
	}
	if (swept.length > 0) {
		notes.push(`旧链删掉后跟着断线的中间节点 ${[...new Set(swept)].sort((a, b) => (Number(a) - Number(b) || String(a).localeCompare(String(b)))).map((id) => `#${id}`).join(" / ")} 也一起摘了（它们不在通往出图的路上，留着只是报错；预览节点按既有护栏同样摘走）。`);
	}
}

/**
 * swapInpaintChain(graph, options) —— 把一张编辑图里的蒙版处理链整条换成另一套（kit-atomic）。
 *
 * options = {
 *   to: "goohai"|"layerstyle"（必填）, kind: 条目分类, bindings?: 条目现有绑定,
 *   meta?: 条目现有元数据（读 inpaintChain / inpaintMask）, switchedBy?: "auto"|"manual",
 *   fromVariant?: 覆盖检测结论（保存期自动换链传检测到的那一套）,
 *   objectInfo?: GET /object_info 的整个 JSON —— 给了就做换链后预检（目标套节点类齐全 +
 *     换后图上的固定字面量在远端 COMBO 列表里），缺项 ⇒ problems 拒绝，绝不把「类齐全」当「能跑」
 * }
 * 返回 { applied, graph, chain, bindings, tags, notes, problems, removed, kept, droppedBindings, defaultsPrompt }
 *   · applied:false ⇒ 图与绑定一个字节不改，problems[] 是中文原因（调用方：保存期不换、手动换链 400）。
 *   · chain = 要落盘的 inpaintChain 元数据（validateInpaintChainMeta 能过的形状）。
 *   · bindings = 换链后要落盘的绑定（旧绑定按 ph 重映射 + autoBind 补齐，映射不到的清除并写进 notes）。
 */
export function swapInpaintChain(graph, options = {}) {
	const notes = [];
	const problems = [];
	const to = options.to;
	const kind = typeof options.kind === "string" ? options.kind : "inpaint";
	const inBindings = Array.isArray(options.bindings) ? options.bindings.filter((row) => row !== null && typeof row === "object") : [];
	const meta = options.meta !== null && typeof options.meta === "object" ? options.meta : {};
	if (INPAINT_CHAIN_VARIANTS.includes(to) === false) {
		return { applied: false, graph, bindings: inBindings, notes, problems: [`换链目标只能是 goohai 或 layerstyle（收到 ${JSON.stringify(to)}）。`], removed: [], kept: [], droppedBindings: [] };
	}
	if (graph === null || typeof graph !== "object" || Array.isArray(graph) || isApiGraph(graph) === false) {
		return { applied: false, graph, bindings: inBindings, notes, problems: ["换链需要一张 API 格式的图（节点表），收到的不是。"], removed: [], kept: [], droppedBindings: [] };
	}
	const detected = detectChainVariant(graph);
	if (detected.mixed === true) {
		return { applied: false, graph, bindings: inBindings, notes, problems: [...detected.notes], removed: [], kept: [], droppedBindings: [] };
	}
	const from = typeof options.fromVariant === "string" && INPAINT_CHAIN_VARIANTS.includes(options.fromVariant) ? options.fromVariant : detected.variant;
	if (from === null) {
		return { applied: false, graph, bindings: inBindings, notes, problems: [unrecognizedChainSentence()], removed: [], kept: [], droppedBindings: [] };
	}
	const slots = INPAINT_CHAIN_SLOTS[to];
	const out = structuredClone(graph);

/* ---- 1. 先摘旧链（幂等的根：换两次不会叠两套零件）。
   摘的是「那一套链的器官」：按【器官类表】认（样例导出时 id 会被改，按 id 认不长久），加上所有 dshic_* 前缀
   （插件自己放的，必然属于链）。稳定帧类（LoadImage / SaveImage / 三个加载器 / VAEDecode / PrimitiveStringMultiline）
   不在器官类里 ⇒ 一条不删。删完还要修一遍断线：下游消费者要么一起随链走（死掉的中间节点），
   要么这张图根本不能换（用户接的活分支吃着旧链输出 ⇒ problems 放弃，绝不留下断线）。 */
	const oldKit = oldKitNodeIds(out, from);
	const removed = [...oldKit].filter((id) => out[id] !== undefined);
	for (const id of removed) delete out[id];
	if (problems.length > 0) return { applied: false, graph, bindings: inBindings, notes, problems, removed: [], kept: [], droppedBindings: [] };

	/* ---- 2. 稳定帧盘点（§1.4） */
	const mainImage = pickMainLoadImage(graph, from);
	if (mainImage === null) problems.push("这张图里没有 LoadImage 节点：放大链不知道读哪张图，换链已放弃。");
	const loaders = {
		clip: firstNodeByClass(out, "CLIPLoader"),
		vae: firstNodeByClass(out, "VAELoader"),
		unet: firstNodeByClass(out, ["UNETLoader", "CheckpointLoaderSimple"]),
	};
	for (const [role, id] of Object.entries(loaders)) {
		if (id === null) problems.push(`这张图里没有 ${role === "clip" ? "CLIPLoader" : role === "vae" ? "VAELoader" : "UNETLoader"}：换链不能替你造加载器，请先在编辑器里接一个。`);
	}
	const saveImages = Object.keys(out).filter((id) => classOf(out[id]) === "SaveImage");
	if (saveImages.length === 0) problems.push("这张图里没有 SaveImage：插件不替你决定出图节点，换链已放弃。");
	if (problems.length > 0) return { applied: false, graph, bindings: inBindings, notes, problems, removed: [], kept: [], droppedBindings: [] };

	/* ---- 3. 蒙版落点（§2.3 第 9 步）：插件注入过的 LoadImageMask 优先，其次用户图上那条「LoadImage 的 MASK 出口」边。 */
	const maskInjected = out[INPAINT_MASK_NODE_ID] !== undefined && classOf(out[INPAINT_MASK_NODE_ID]) === INPAINT_MASK_CLASS;
	const maskSrc = maskInjected ? [INPAINT_MASK_NODE_ID, 0] : [mainImage, 1];
	const prevMaskStamp = sanitizeInpaintMaskMeta(meta.inpaintMask ?? null);
	// 注入过的蒙版节点保留，但 stamp 的 landing 指的是【旧链】那一枚节点（已经被摘）：按新链重写 landing，
	// was 记新链的自然蒙版边（撤销才接得回去，而不是接回一张没有那枚节点的图）。
	let maskStamp = null;
	if (!maskInjected) {
		const landing = detectMaskLanding(graph, inBindings);
		notes.push(
			landing.detected === true
				? `蒙版这条边插件照原样交接：#${mainImage} 的 MASK 出口 → 新链的蒙版口 #${slots.maskSrc.node}.${slots.maskSrc.input}。图上没有插件注入的 #${INPAINT_MASK_NODE_ID}，所以卡片上没有「蒙版」这枚旋钮；要那枚旋钮请在卡片上生成一次蒙版入口（换链不会替你注入）。`
				: `这张图里没有插件注入的蒙版入口（#${INPAINT_MASK_NODE_ID}）：新链的蒙版口先接回 #${mainImage} 的 MASK 出口，卡片上再点一次蒙版入口才会注入 LoadImageMask。`,
		);
	} else {
		notes.push(`插件注入的蒙版节点 #${INPAINT_MASK_NODE_ID} 保留，并改接进新链的蒙版口 #${slots.maskSrc.node}.${slots.maskSrc.input}。`);
		maskStamp = {
			addedAt: prevMaskStamp?.addedAt ?? new Date().toISOString(),
			maskNodeId: INPAINT_MASK_NODE_ID,
			maskClass: INPAINT_MASK_CLASS,
			channel: prevMaskStamp?.channel ?? INPAINT_MASK_CHANNEL,
			landing: { node: slots.maskSrc.node, input: slots.maskSrc.input },
			was: [mainImage, 1],
			binding: { node: INPAINT_MASK_NODE_ID, input: "image", ph: INPAINT_MASK_PH },
			pluginMade: true,
		};
		if (prevMaskStamp === null) notes.push(`条目上没有蒙版入口的元数据，可图上已经有 #${INPAINT_MASK_NODE_ID}：换链顺手按新链补了一份 stamp，撤销蒙版入口才接得回去。`);
		else notes.push(`蒙版入口元数据的 landing 已按新链改写（#${prevMaskStamp.landing?.node ?? "?"}.${prevMaskStamp.landing?.input ?? "?"} → #${maskStamp.landing.node}.${maskStamp.landing.input}），was 记成 #${mainImage}.1。`);
	}

	/* ---- 4. 插模板（占位 token 换成保留节点） */
	const sources = {
		imageSrc: [mainImage, 0],
		maskSrc,
		clipSrc: [loaders.clip, 0],
		vaeSrc: [loaders.vae, 0],
		unetSrc: [loaders.unet, 0],
		restoreBg: to === "layerstyle" ? [mainImage, 0] : undefined,
	};
	const template = templateGraph(to, sources);
	const templateIds = Object.keys(template);
	for (const [id, node] of Object.entries(template)) {
		if (out[id] !== undefined && !removed.includes(id)) {
			problems.push(`节点 id ${id} 已被别的节点占着（class_type=${classOf(out[id])}）：插件不覆盖别人的节点，换链已放弃。`);
		}
	}
	if (problems.length > 0) return { applied: false, graph, bindings: inBindings, notes, problems, removed: [], kept: [], droppedBindings: [] };
	Object.assign(out, template);

	/* ---- 5. 出图交接（§2.3 saveSink）：把【原来吃着旧链输出】的那些 SaveImage 改接新回补链的输出，一份不复制。
	   用户自己接在别处的出图（比如另一路自己解码的分支）不是链的出图口 ⇒ 一律不动：它要么原样留着，
	   要么在第 6 步的断线检查里挡住换链（插件不替你拆自己接的分支）。 */
	const kitIds = new Set(removed);
	const chainSinks = saveImages.filter((id) => {
		const fedBy = out[id]?.inputs?.images;
		return isLinkValue(fedBy) && kitIds.has(String(fedBy[0]));
	});
	const sinks = chainSinks.length > 0 ? chainSinks : saveImages;
	if (chainSinks.length === 0) {
		notes.push(`这张图里没有 SaveImage 直接吃着旧链的输出：新回补链的出图改接到 ${saveImages.map((id) => `#${id}`).join(" / ")}（不然新链没有出图口），你接在别处的分支一个字节没动。`);
	}
	for (const id of sinks) {
		const was = out[id].inputs?.images;
		out[id].inputs.images = [slots.saveSink.node, slots.saveSink.slot ?? 0];
		notes.push(`#${id}（SaveImage）的输入从 ${isLinkValue(was) ? `#${was[0]}.${was[1]}` : "字面值"} 改接到 ${slots.saveSink.node}:${slots.saveSink.slot ?? 0}。`);
	}
	/* ---- 6. 断线修补 + 条件链消费者护栏（§2.3 latentSink）。
	   挂在旧链输出上的预览节点到这一步已经是断线的非活节点，由 repairDanglingConsumers 一并摘走并在 note 里点名
	   （预览不参与出图，删了不心疼）—— 同一件事只留一处判据，所以这里不再单列预览特例。 */
	repairDanglingConsumers(out, notes, problems, removed);
	// 第 5 步插件自己接的那几条出图边（SaveImage ← 新回补链）不算「未知消费者」，否则护栏会自己咬自己。
	const handoffEdges = new Set(sinks.map((id) => `${id}.images`));
	for (const [id, node] of Object.entries(out)) {
		if (templateIds.includes(id)) continue;
		for (const [input, value] of Object.entries(node.inputs ?? {})) {
			if (!isLinkValue(value)) continue;
			const src = String(value[0]);
			if (!templateIds.includes(src)) continue;
			if (handoffEdges.has(`${id}.${input}`)) continue;
			const wanted = CHAIN_CONDITIONING_CONSUMERS[to] ?? [];
			if (wanted.some((edge) => edge.node === id && edge.input === input)) continue;
			problems.push(`#${id}.${input} 吃着${to} 链放出来的条件（来自 #${src}）：这条边不是你图上原有的，插件不知道该怎么交接，换链已放弃（请先在编辑器里断开这条边）。`);
		}
	}
	if (problems.length > 0) return { applied: false, graph, bindings: inBindings, notes, problems, removed: [], kept: [], droppedBindings: [] };

	/* ---- 6b. 双向残留清扫（1.0.2 t1 真机：换到 layerstyle 的图上还留着 Goohai 专属节点，远端缺那些
	   节点 ⇒ /prompt 400）。第 1 步只摘 from 那一套的器官；这里把【两套】器官类里剩下的残留一并扫掉：
	   不在通往出图路上的（死支路/预览）直接摘；还活着的 ⇒ 那是用户自己接的分支，problems 放弃，
	   插件不替你拆。稳定帧类不在两套器官表里，#310/#dsh_inpaint_mask 与绑定目标一枚不动。 */
	const foreignKitClasses = new Set([...INPAINT_CHAIN_KIT_CLASSES.goohai, ...INPAINT_CHAIN_KIT_CLASSES.layerstyle]);
	const leftoverSwept = [];
	for (let guard = 0; guard < 60; guard += 1) {
		const live = liveNodeIds(out);
		const leftovers = Object.keys(out).filter((id) => !templateIds.includes(id) && (foreignKitClasses.has(classOf(out[id])) || String(id).startsWith(INPAINT_CHAIN_NODE_PREFIX)));
		if (leftovers.length === 0) break;
		const dead = leftovers.filter((id) => !live.has(id));
		if (dead.length === 0) {
			for (const id of leftovers) {
				problems.push(`#${id}（${classOf(out[id])}）是旧蒙版链的残留节点，而且还接在通往出图的路上：插件不替你拆自己接的分支，换链已放弃（请先在编辑器里断开它）。`);
			}
			break;
		}
		for (const id of dead) {
			delete out[id];
			removed.push(id);
			leftoverSwept.push(id);
		}
		repairDanglingConsumers(out, notes, problems, removed);
		if (problems.length > 0) break;
	}
	if (problems.length > 0) return { applied: false, graph, bindings: inBindings, notes, problems, removed: [], kept: [], droppedBindings: [] };
	if (leftoverSwept.length > 0) {
		notes.push(`双向清扫：换链后的图上不保留任何一套旧链的器官，残留的 ${leftoverSwept.map((id) => `#${id}`).join(" / ")} 也一并摘掉了（它们不在通往出图的路上）。`);
	}

	/* ---- 6c. 远端字面量预检（可选，1.0.2 t1）：给了 objectInfo 才做。节点类齐全 ≠ 能跑 ——
	   模板固定枚举与加载器模型文件都要在远端列表里；缺哪项就点名哪项（节点 id/输入/值），整笔拒绝。 */
	const objectInfo = options.objectInfo !== null && typeof options.objectInfo === "object" && !Array.isArray(options.objectInfo) ? options.objectInfo : null;
	if (objectInfo !== null) {
		const missingClasses = requiredForKit(to).filter((classType) => !Object.prototype.hasOwnProperty.call(objectInfo, classType));
		if (missingClasses.length > 0) problems.push(missingKitSentence(to, missingClasses));
		const gaps = graphLiteralGaps(out, objectInfo);
		if (gaps.length > 0) {
			problems.push(`换链后的图在这台 ComfyUI 上过不了 /prompt 校验（节点类齐全不等于能跑）：${gaps.map(literalGapSentence).join("；")}。请先在远端补装模型/节点，或在面板把加载器与相应控件指到远端实际存在的值。`);
		}
		if (problems.length > 0) return { applied: false, graph, bindings: inBindings, notes, problems, removed: [], kept: [], droppedBindings: [], missingLiterals: gaps };
	}

	/* ---- 7. 提示词文本源：优先保留用户那枚（他的提示词与绑定不动），没有才用模板自带的样例。 */
	const templatePrompt = templateIds.includes(INPAINT_CHAIN_PROMPT_NODE_IDS[to]) ? INPAINT_CHAIN_PROMPT_NODE_IDS[to] : null;
	const userPrompt = pickPromptSource(out, slots.promptSrc);
	if (userPrompt !== null && userPrompt.node !== templatePrompt) {
		out[slots.promptSrc.node].inputs[slots.promptSrc.input] = [userPrompt.node, 0];
		notes.push(`提示词仍走你图上那枚文本节点 #${userPrompt.node}.${userPrompt.input}（换链没动它，绑定照旧落在它身上）。`);
	}

	/* ---- 8. 绑定重映射（§2.4）：旧绑定按 ph 落到新链的对应控件；目标套没有这个旋钮就清除并说清。 */
	const remap = remapBindings({ graph: out, to, kind, from, bindings: inBindings, notes, templateIds, promptSource: userPrompt, mainImage, maskInjected, templatePrompt });
	if (remap.problems.length > 0) return { applied: false, graph, bindings: inBindings, notes, problems: remap.problems, removed: [], kept: [], droppedBindings: [] };

	/* ---- 9. 元数据自洽校验：写盘前先确认这份 stamp 与要存的图对得上。 */
	const chain = {
		pluginMade: true,
		addedAt: new Date().toISOString(),
		variant: to,
		fromVariant: from === to ? null : from,
		templateId: INPAINT_CHAIN_TEMPLATE_IDS[to],
		nodes: templateIds.slice().sort(),
		tag: INPAINT_CHAIN_TAGS[to],
		switchedBy: options.switchedBy === "auto" ? "auto" : "manual",
	};
	if (chainShapeOk(chain) === false) {
		return { applied: false, graph, bindings: inBindings, notes, problems: ["换链算出来的链元数据不自洽：图照原样存，插件不写这份元数据。"], removed: [], kept: [], droppedBindings: remap.dropped };
	}
	if (inpaintChainMetaMatchesGraph(out, chain).ok !== true) {
		return { applied: false, graph, bindings: inBindings, notes, problems: ["换链算出来的链元数据与图对不上（模板节点在图上找不到）：换链已放弃。"], removed: [], kept: [], droppedBindings: remap.dropped };
	}

	/* ---- 10. 标签（§2.6）+ 绑定终检（checkBindings 必须零违规，否则整笔放弃）。 */
	const tagResult = applyChainTags(meta.tags, to);
	notes.push(...tagResult.notes);
	if (tagResult.problems.length > 0) return { applied: false, graph, bindings: inBindings, notes, problems: tagResult.problems, removed: [], kept: [], droppedBindings: remap.dropped };
	const finalBindings = withRequiredEditSizeBindings(out, kind, remap.bindings);
	const violations = checkBindings(out, finalBindings, { kind });
	if (violations.length > 0) {
		return { applied: false, graph, bindings: inBindings, notes: [...notes, `换链后的绑定过不了检查（${violations.join("；")}）：图与条目一个字节不改。`], problems: ["换链后的绑定有失效项，已放弃换链。"], removed: [], kept: [], droppedBindings: remap.dropped };
	}
	// N-1 之后这条目不再有改写链：调用方按 rewriteBypassOnSwap 决定怎么落 rewriteBypass 键。
	const bypassAfter = detectRewriteChain(out);
	if (bypassAfter.detected !== true) notes.push("换链后的图里没有改写链（提示词是插件放的文本节点直连编码器）：条目上的 rewriteBypass 键会一并清掉，提示词旋钮落回那枚文本节点。");
	else notes.push("你自己接的提示词改写链还在图上：换链没有动它，rewriteBypass 与那条绑定都保留。");

	return {
		applied: true,
		graph: out,
		chain,
		bindings: finalBindings,
		tags: tagResult.tags,
		tagsChanged: tagResult.changed,
		notes,
		problems: [],
		removed: removed.sort((a, b) => (Number(a) - Number(b) || String(a).localeCompare(String(b)))),
		kept: { mainImage, loaders, saveImages, promptSource: userPrompt },
		droppedBindings: remap.dropped,
		// 要落盘的 inpaintMask 三态：null ⇒ 调用方把这条键删掉（图上没有注入节点，旧 stamp 必然指向已摘的节点）。
		maskStamp,
		defaultsPrompt: chainPromptLiteral(to),
		rewriteBypassOnSwap: bypassAfter.detected === true ? bypassAfter : null,
		maskLanding: maskInjected ? { node: slots.maskSrc.node, input: slots.maskSrc.input, injected: true } : { node: slots.maskSrc.node, input: slots.maskSrc.input, injected: false },
		fromVariant: from,
		missingLiterals: [],
	};
}

/** §2.4 的绑定落点表：目标套没有的旋钮 ⇒ 清除 + note（绝不留失效绑定，也绝不重绑 EmptyImage 那种有害落点）。 */
const BINDING_LANDINGS = Object.freeze({
	goohai: Object.freeze({
		prompt: { node: "dshic_g_prompt", input: "value" },
		negative: { node: "dshic_g_enc", input: "negative_prompt" },
		seed: { node: "dshic_g_noise", input: "noise_seed" },
	}),
	layerstyle: Object.freeze({
		prompt: { node: "dshic_l_prompt", input: "value" },
		negative: { node: "dshic_l_enc", input: "negative_prompt" },
		seed: { node: "dshic_l_ks", input: "seed" },
		steps: { node: "dshic_l_ks", input: "steps" },
		cfg: { node: "dshic_l_ks", input: "cfg" },
		denoise: { node: "dshic_l_ks", input: "denoise" },
		resize_mode: { node: "dshic_l_scale", input: "fit" },
		resize_algorithm: { node: "dshic_l_scale", input: "method" },
		resize_multiple_of: { node: "dshic_l_scale", input: "round_to_multiple" },
		resize_scale_side: { node: "dshic_l_scale", input: "scale_to_side" },
		resize_scale_value: { node: "dshic_l_scale", input: "scale_to_length" },
	}),
});

/** 目标套【没有】对应控件的 ph：点名它为什么摘掉（不静默）。 */
const UNSUPPORTED_NOTE = Object.freeze({
	goohai: {
		steps: "goohai 链没有 steps 控件（步数写死在 ManualSigmas 的 sigmas 串里），换到这一套就没有 steps 旋钮",
		cfg: "goohai 链没有 cfg 控件（BasicGuider 不吃 cfg），换到这一套就没有 cfg 旋钮",
		denoise: "goohai 链没有 denoise 控件（重绘强度由孤海裁切与采样调度决定），换到这一套就没有 denoise 旋钮",
	},
	layerstyle: {},
});

/**
 * ph 的别名归一（§2.4）：面板与旧条目里常见把负面提示词写成 negative_prompt，而工具与 autoBind 认的是
 * PH_VOCAB 里那一枚 negative（lib/workflows.js:62）。重映射时归一过去，否则换链后这行占位符没人替换，
 * 等于留了一条失效绑定。
 */
const PH_ALIASES = Object.freeze({
	negative_prompt: "negative",
});

function remapBindings({ graph, to, kind, from, bindings, notes, templateIds, promptSource, mainImage, maskInjected, templatePrompt, problems = [] }) {
	const landings = BINDING_LANDINGS[to];
	const kept = [];
	const dropped = [];
	const seen = new Set();
	const add = (node, input, ph, whence) => {
		const key = `${node}\u0000${input}`;
		if (seen.has(key)) return false;
		if (graph[node] === undefined || !(input in (graph[node].inputs ?? {}))) return false;
		seen.add(key);
		kept.push({ node, input, ph });
		if (whence !== null) notes.push(`绑定 ${ph} → #${node}.${input}${whence === "remap" ? "（按旧绑定重映射）" : "（autoBind 补齐）"}。`);
		return true;
	};
	/* 1. 旧绑定按 ph 重映射。落点不存在（目标套没这个旋钮）⇒ 清除 + note；
	   width/height 一律不重映射：§1.5 在 dev 通道那份 goohai 条目上钉着一对有害的 #311.width/#311.height
	   （绑在绿色标记分支的 EmptyImage 上，1.0.1 的 0 参规则从不读它），换链正是清掉它的时机。 */
	for (const row of bindings) {
		const ph = typeof row.ph === "string" ? row.ph : "";
		if (ph === "") continue;
		const fromNode = String(row.node ?? "");
		const fromInput = String(row.input ?? "");
		if (ph === "image_name" || ph === "image2" || ph === "image3" || ph === "image4") {
			const stillThere = graph[fromNode] !== undefined && classOf(graph[fromNode]) === "LoadImage";
			if (stillThere) add(fromNode, fromInput, ph, "remap");
			else {
				dropped.push(row);
				notes.push(`绑定 ${ph} → #${fromNode}.${fromInput} 指向的加载图像节点已随旧链摘掉：换链后主图是 #${mainImage}，这条绑定已清除。`);
			}
			continue;
		}
		if (ph === "mask_name") {
			if (maskInjected) add(INPAINT_MASK_NODE_ID, "image", ph, "remap");
			else {
				dropped.push(row);
				notes.push(`绑定 ${ph} → #${fromNode}.${fromInput} 的蒙版入口随旧链一起没了：新链的蒙版口是 #${INPAINT_CHAIN_SLOTS[to].maskSrc.node}.${INPAINT_CHAIN_SLOTS[to].maskSrc.input}（连线的蒙版口写不进占位符），要在卡片上重新生成蒙版入口才有这枚旋钮。`);
			}
			continue;
		}
		if (ph === "mask_color") {
			dropped.push(row);
			notes.push(`绑定 ${ph} → #${fromNode}.${fromInput} 已清除：${to} 链里没有 DrawMaskOnImage 那种标记色控件。`);
			continue;
		}
		if (ph === "width" || ph === "height") {
			dropped.push(row);
			notes.push(`绑定 ${ph} → #${fromNode}.${fromInput} 已清除：${to} 链的画布尺寸由裁切与图本身决定，没有可绑的 width/height 控件（旧落点常是空图像那种辅助节点，绑了也不生效）。`);
			continue;
		}
		if (ph === "megapixel" || ph === "max_side" || ph === "upscale" || ph === "target_mp" || ph === "target_mult" || ph === "target_short") {
			dropped.push(row);
			/* 1.0.3 需求②: 这条绑定行仍然丢弃（两套链都没有可绑的 mp 输入 —— Goohai 的最大采样尺寸由
			   图像缩放范围孤海/万能滑杆供值，LayerStyle 的 scale_to_length 由插件按 mp 写），但 note 不再说
			   「链不吃这个旋钮」：局部重绘的采样尺寸现在由插件按 mp 设置（全局 inpaintMp / 条目 mp / 工具入参）
			   在运行期 inpaint-chain-scale 步换算后写进链里的缩放节点，不需要用户绑一枚 mp 占位符。 */
			notes.push(`绑定 ${ph} → #${fromNode}.${fromInput} 已清除：局部重绘的采样尺寸由插件按 mp 设置写入链里的缩放节点（见 1.0.3 需求②），这条绑定行已丢弃。`);
			continue;
		}
		const canonical = PH_ALIASES[ph] ?? ph;
		const landing = landings[canonical];
		if (landing === undefined) {
			dropped.push(row);
			const why = UNSUPPORTED_NOTE[to]?.[canonical];
			notes.push(`绑定 ${ph} → #${fromNode}.${fromInput} 已清除：${why ?? `${to} 链里没有能接 ${ph} 的控件`}。`);
			continue;
		}
		if (add(landing.node, landing.input, canonical, "remap") && canonical !== ph) {
			notes.push(`绑定里的 ${ph} 已归一为 ${canonical}（插件与工具认的是 PH_VOCAB 里那一枚），落点是 #${landing.node}.${landing.input}。`);
		}
	}
	/* 2. autoBind 补齐（新链上的可见旋钮）：与重映射同一 node+input 时重映射优先（add 的 seen 把关）。 */
	let auto = [];
	try {
		auto = autoBind(graph, kind);
	} catch (error) {
		problems.push(`换链后自动绑定失败：${error instanceof Error ? error.message : String(error)}`);
		return { bindings: kept, dropped, problems };
	}
	for (const row of auto) {
		const ph = row.ph;
		if (ph === "width" || ph === "height") continue; // §2.4：两套链都不绑画布宽高。
		add(row.node, row.input, ph, "auto");
	}
	/* 3. 提示词落点（N-1）：优先用户那枚文本节点，其次模板自带的那枚；
	   插件注入的 dsh_prompt 那一行（改写链旁路留下的）在换链后一律作废 —— 图里已经没有改写链。 */
	if (kept.some((row) => row.ph === "prompt") === false) {
		const target = promptSource !== null && graph[promptSource.node] !== undefined && promptSource.node !== templatePrompt ? { node: promptSource.node, input: promptSource.input } : landings.prompt;
		if (target && graph[target.node] !== undefined && target.input in (graph[target.node].inputs ?? {})) {
			seen.add(`${target.node}\u0000${target.input}`);
			kept.push({ node: target.node, input: target.input, ph: "prompt" });
		}
	}
	return { bindings: kept, dropped, problems };
}

/** 严格形状校验（lib/workflows.js 那份是「坏形状就抛」，与 store 写盘同一口径）：这里要的是布尔。 */
function chainShapeOk(value) {
	try {
		validateInpaintChainMeta(value);
		return true;
	} catch {
		return false;
	}
}

/** 只写元数据、不动图：保存期「当前套完整」那一支（裁定 N-2）用这份 stamp 给条目补链身份 + 补标签。 */
export function chainStampFor(variant, options = {}) {
	const seams = CHAIN_EDGES[variant];
	if (seams === undefined) return null;
	const chain = {
		pluginMade: true,
		addedAt: new Date().toISOString(),
		variant,
		fromVariant: null,
		templateId: INPAINT_CHAIN_TEMPLATE_IDS[variant],
		nodes: Object.keys(seams).slice().sort(),
		tag: INPAINT_CHAIN_TAGS[variant],
		switchedBy: options.switchedBy === "manual" ? "manual" : "auto",
	};
	/* 1.0.3 待①: 「识别」与「可用」拆开 —— 保存/导入路径在节点可用性还没判定时就先认链写身份。
	   options.applied===false 标的是「图一个字节没改、只认出了这是哪一套链」：identified:true, applied:false。
	   这两个键只在显式标记时出现（既有 stamp 不带 ⇒ 逐字节不变），sanitizeInpaintChainMeta 会原样读回。
	   nodes 仍是模板 id 清单（与「当前 kit 齐 ⇒ 只写身份 stamp」那一支同形），变体级幂等判据照旧认它。 */
	if (options.applied === false) {
		chain.identified = true;
		chain.applied = false;
	}
	return chainShapeOk(chain) ? chain : null;
}

/** 「这条目上那份链元数据说的那套，与图上真正在跑的那套是不是同一个」—— 保存期幂等支与路由都用它。 */
export function chainMetaVariantMatchesGraph(meta, graph) {
	const chain = sanitizeInpaintChainMeta(meta);
	if (chain === null) return { ok: false, reason: "条目里没有可用的链元数据" };
	// 元数据点名的模板节点在不在图上，是【次要】证据：链元数据记的是「这一套」（§3.3 裁定 N-2 那种保存只写身份 stamp，
	// 图是用户自己接的，压根没有 dshic_* 节点）。所以先比签名，节点在不在只决定要不要补一句 note。
	const nodesPresent = inpaintChainMetaMatchesGraph(graph, chain).ok === true;
	const detected = detectChainVariant(graph);
	if (detected.variant !== null && detected.variant !== chain.variant) {
		const why = `条目元数据写的是 ${INPAINT_CHAIN_TAGS[chain.variant]}链，可图上现在跑的是 ${INPAINT_CHAIN_TAGS[detected.variant]}链`;
		return {
			ok: false,
			variant: chain.variant,
			graphVariant: detected.variant,
			reason: nodesPresent ? why : `${why}（元数据点名的模板节点在图上找不到）`,
		};
	}
	if (detected.variant === chain.variant) {
		return nodesPresent
			? { ok: true, variant: chain.variant }
			: { ok: true, variant: chain.variant, note: "元数据点名的模板节点在图上找不到（链是用户自己接的）：按图上的签名认这一套。" };
	}
	// 图上认不出完整签名（用户删过几个节点、或这是半张图）：元数据的模板节点都在才算数。
	if (nodesPresent) return { ok: true, variant: chain.variant };
	return { ok: false, variant: chain.variant, reason: "元数据点名的模板节点在图上找不到，图里也认不出这套链的签名" };
}

/* =========================================================================
 * 1.0.3 需求③ — 节点可用性检测的项目归类表（纯数据，不联网）。
 * 三套第三方仓库各提供一组链需要的节点类；comfy-core 自带类单列（缺失提示升级 ComfyUI，不算第三方）。
 * 路由 POST /comfyui/workflows/node-check 拿 /object_info 读数后按这张表算 missing/installed，
 * 并把当前 ComfyUI 地址 + 三个仓库地址拼成可复制的安装指令。ComfySwitchNode 归 comfy-core（dev 导出 cnr_id=comfy-core）。
 * ========================================================================= */
export const NODE_KIT_PROJECTS = Object.freeze([
	Object.freeze({
		key: "goohai",
		label: "Goohai 蒙版处理链",
		repoUrl: "https://github.com/goohai/Goohaitools-comfyui",
		requiredClasses: Object.freeze(["GH_MaskCropV2", "GH_CropRestore", "TextEncodeQwenImage21GH", "图像缩放范围孤海", "图像缩放V2_孤海"]),
		auxiliaryClasses: Object.freeze(["GoohaiAnyExists", "GoohaiDisplayAny", "GoohaiUniversalSlider", "QwenImagePromptOptimizer", "GulfSeaImageMergeMask"]),
	}),
	Object.freeze({
		key: "layerstyle",
		label: "LayerStyle 蒙版处理链",
		repoUrl: "https://github.com/chflame163/ComfyUI_LayerStyle",
		requiredClasses: Object.freeze(["GrowMaskWithBlur", "LayerUtility: CropByMask V2", "LayerUtility: ImageScaleByAspectRatio V2", "LayerUtility: RestoreCropBox"]),
		auxiliaryClasses: Object.freeze([]),
	}),
	Object.freeze({
		key: "kjnodes",
		label: "KJNodes（LayerStyle 链需要 ResizeImageMaskNode）",
		repoUrl: "https://github.com/kijai/ComfyUI-KJNodes",
		requiredClasses: Object.freeze(["ResizeImageMaskNode"]),
		auxiliaryClasses: Object.freeze([]),
	}),
]);

/** comfy-core 自带类（两套链的稳定帧 + 采样器官）：缺失提示升级 ComfyUI，不归第三方仓库。 */
export const NODE_KIT_CORE_CLASSES = Object.freeze([
	"UNETLoader", "CLIPLoader", "VAELoader", "VAEDecode", "VAEEncode",
	"RandomNoise", "KSamplerSelect", "ManualSigmas", "SamplerCustomAdvanced", "BasicGuider", "KSampler",
	"GetImageSize", "LoadImage", "LoadImageMask", "SaveImage", "PrimitiveStringMultiline", "PrimitiveInt",
	"EmptyImage", "PreviewImage", "SetLatentNoiseMask", "ComfySwitchNode", "TextEncodeQwenImage21",
]);

/**
 * 纯函数：把 /object_info 读数（或 null）算成「三项目缺哪些类 + comfy-core 缺哪些类」。
 * objectInfo 为 null/非对象 ⇒ definitive:false，missing 一律空（绝不判缺 —— 读不到不等于没装），
 * installed:false 只表示「未确认」，由路由的 ok:false + note 说明这次没判定。
 */
export function nodeKitProjectReport(objectInfo) {
	const definitive = objectInfo !== null && typeof objectInfo === "object" && !Array.isArray(objectInfo);
	const present = (cls) => definitive && Object.hasOwn(objectInfo, cls);
	const projects = NODE_KIT_PROJECTS.map((project) => {
		const missing = definitive ? project.requiredClasses.filter((cls) => !present(cls)) : [];
		return {
			key: project.key,
			label: project.label,
			repoUrl: project.repoUrl,
			requiredClasses: [...project.requiredClasses],
			missing,
			installed: definitive ? missing.length === 0 : false,
		};
	});
	/* coreMissing 覆盖两套链真正用到的 comfy-core 类（kit 类 ∪ 稳定帧共享类，再与 core 表取交集）——
	   含 VAEDecode/UNETLoader 这类共享器官（requiredForKit 把它们当稳定帧排除，但节点检测仍要告诉用户
	   这台机器缺了它们），也含 ComfySwitchNode/EmptyImage/PreviewImage 这些归 core 的链上类。 */
	const neededCore = [...new Set([...INPAINT_CHAIN_KIT_CLASSES.goohai, ...INPAINT_CHAIN_KIT_CLASSES.layerstyle, ...INPAINT_CHAIN_SHARED_CLASSES])]
		.filter((cls) => NODE_KIT_CORE_CLASSES.includes(cls));
	const coreMissing = definitive ? neededCore.filter((cls) => !present(cls)) : [];
	return { definitive, projects, coreMissing };
}

/** 这个 ComfyUI 地址是不是本机（127.0.0.1 / localhost / ::1）：非本机 ⇒ 安装指令附「服务不在本地」提示。 */
export function isLocalComfyHost(baseUrl) {
	try {
		const host = new URL(String(baseUrl)).hostname;
		return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
	} catch {
		return false;
	}
}

/** 服务端拼好的可复制安装指令整段：含当前 baseUrl 原样、三仓库逐行、装在 ComfyUI 那台机器上；非本机附远程提示。 */
export function nodeCheckInstructionText(baseUrl) {
	const lines = [
		`目标 ComfyUI：${baseUrl}`,
		"需要安装（三选一按链，缺哪个装哪个）：",
		"Goohai 蒙版处理链：https://github.com/goohai/Goohaitools-comfyui",
		"LayerStyle 蒙版处理链：https://github.com/chflame163/ComfyUI_LayerStyle",
		"KJNodes（LayerStyle 链需要 ResizeImageMaskNode）：https://github.com/kijai/ComfyUI-KJNodes",
		"这些节点装在 ComfyUI 那台机器上：装完重启 ComfyUI，再点一次「检测局部重绘所需节点」。",
	];
	if (!isLocalComfyHost(baseUrl)) {
		lines.push("这个地址不是本机：插件没法替你在这台机器上安装，请到运行该 ComfyUI 的设备上装（服务不在本地）。");
	}
	return lines.join("\n");
}

/**
 * 1.0.3 待① — 离线纯识别（不发网络）：认出图是哪一套蒙版处理链，写身份 stamp（identified:true, applied:false）
 * 并补链标签，与节点可用性无关。保存路径的 probe-unreachable / both-kits-incomplete 两支与导入路径都用它。
 * detectChainVariant 已含核心类判据（候选 = 有锚点或核心类全在场），所以认不出完整签名 ⇒ identified:false。
 * previous 是条目已存的链元数据：变体级吻合就沿用（不刷新 addedAt），否则新写一份 applied:false 的身份 stamp。
 */
export function identifyChainOffline(graph, options = {}) {
	const baseTags = Array.isArray(options.tags) ? options.tags : [];
	const detected = detectChainVariant(graph);
	if (detected.mixed === true) {
		return { identified: false, variant: null, reason: "mixed-chains", chain: null, tags: baseTags, tagsChanged: false, problems: [], notes: [] };
	}
	if (detected.variant === null) {
		return { identified: false, variant: null, reason: null, chain: null, tags: baseTags, tagsChanged: false, problems: [], notes: [] };
	}
	const variant = detected.variant;
	const previous = sanitizeInpaintChainMeta(options.previous);
	const same = previous !== null && chainMetaVariantMatchesGraph(previous, graph).ok === true;
	const chain = same ? previous : chainStampFor(variant, { switchedBy: "auto", applied: false });
	const tagRow = applyChainTags(baseTags, variant);
	return {
		identified: true,
		variant,
		reason: null,
		chain,
		tags: tagRow.tags,
		tagsChanged: tagRow.changed,
		problems: tagRow.problems,
		notes: tagRow.notes,
	};
}

/* 让 NAME_RE 在本模块可用（路由侧话术要用它判断条目名）：re-export 一次，免得调用方两处 import。 */
export { NAME_RE };
