#!/usr/bin/env node
/*
 * 0.9.10 需求① R1 — 缩放节点识别（lib 侧）：tests/verify-0.9.10-resize-inspect.mjs
 * ---------------------------------------------------------------------------
 * 钉死三件事（docs/0.9.10-recon.md R1.b / R1.c / R1.d）：
 *   T1 七个目标 class 逐个认得出，且每类【自己】的算法序列、模式序列、范围与默认都按 /object_info 读数逐字暴露；
 *   T2 「额外模式」看得见：按长边/短边、按总像素、保持宽高比、整除对齐，四型能力面各自落到明确的 role/ph；
 *   T3 识别失败必须降级：负向名单（latent / 视频超分 / 补边）不认，同族节点只按同名输入开口、不猜枚举，
 *      已连线的 widget 不报成槽位；识别不到 = 不绑，绝不 throw。
 *   T4 这些元数据真的能到模型眼前：comfy_inspect 的行带 resizeNodes（additive，没有缩放节点的条目一位不动）。
 * 内联 fixture：tests/fixtures 里【没有】这 7 个 class 的现成工作流（recon R1.b 明说 live store 也一个都没有），
 * 所以输入名、类型、范围、默认逐字照 recon 的 /object_info 读数写，不用我自己编的形状。
 */
import { classifyResizeNode, classifyResizeNodes, RESIZE_MODE_NAMES, RESIZE_PH, RESIZE_TARGET_CLASSES } from "../lib/workflows.js";
import { inspectWorkflows } from "../lib/inspect.js";
import { createWorkflowStore } from "../lib/workflows.js";
import { FIXTURE_STORE_DIR } from "./fixtures/0.9.5-bundled-data/bundled-fixture.mjs";

const VERBOSE = process.env.DSH_TEST_VERBOSE === "1";
let pass = 0;
let fail = 0;
const say = (...a) => { if (VERBOSE) console.log(...a); };
const ok = (cond, label) => { if (cond === true) { pass += 1; return true; } fail += 1; console.log(`FAIL ${label}\n  期望: true\n  实得: ${JSON.stringify(cond)}`); return false; };
const eq = (label, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) { pass += 1; return true; } fail += 1; console.log(`FAIL ${label}\n  期望: ${JSON.stringify(want)}\n  实得: ${JSON.stringify(got)}`); return false; };
const has = (label, hay, needle) => ok(String(hay).includes(needle), `${label}（要含 ${JSON.stringify(needle)}）`);
const lacks = (label, hay, needle) => ok(!String(hay).includes(needle), `${label}（不许含 ${JSON.stringify(needle)}）`);
const json = (v) => JSON.stringify(v);

/* ---------------------------------------------------------------------------
 * 内联 fixture —— 逐字照 recon R1.b 的 /object_info 读数（名字 / 类型 / 范围 / 默认）
 * ------------------------------------------------------------------------ */
const imgOut = { 0: { type: "IMAGE", name: "IMAGE" } };
const GRAPH = {
	1: { class_type: "LoadImage", _meta: { title: "原图" }, inputs: { image: "in.png", upload: "image" }, outputs: { 0: { type: "IMAGE", name: "IMAGE" }, 1: { type: "MASK", name: "MASK" } } },
	// recon 行 2
	2: { class_type: "ImageResizeKJv2", _meta: { title: "KJv2 缩放" }, inputs: { image: ["1", 0], width: 512, height: 512, upscale_method: "lanczos", keep_proportion: "stretch", pad_color: "0, 0, 0", crop_position: "center", divisible_by: 2, device: "cpu" }, outputs: imgOut },
	// recon 行 4
	3: { class_type: "ImageResize+", _meta: { title: "WAS 缩放" }, inputs: { image: ["1", 0], width: 512, height: 512, interpolation: "bicubic", method: "stretch", condition: "always", multiple_of: 0 }, outputs: imgOut },
	// recon 行 7（comfyui_essentials，class 名里带空格）
	4: { class_type: "Image Resize", _meta: { title: "essentials 缩放" }, inputs: { image: ["1", 0], mode: "rescale", supersample: "true", resampling: "lanczos", rescale_factor: 2, resize_width: 1024, resize_height: 1536 }, outputs: imgOut },
	// recon 行 9（core）
	5: { class_type: "ImageScale", _meta: { title: "core 绝对尺寸" }, inputs: { image: ["1", 0], upscale_method: "nearest-exact", width: 512, height: 512, crop: "disabled" }, outputs: imgOut },
	// recon 行 13（LayerUtility V2，class 名带冒号）
	6: { class_type: "LayerUtility: ImageScaleByAspectRatio V2", _meta: { title: "按比例缩放" }, inputs: { image: ["1", 0], mask: null, aspect_ratio: "original", proportional_width: 1, proportional_height: 1, fit: "letterbox", method: "bicubic", round_to_multiple: "8", scale_to_side: "None", scale_to_length: 1024, background_color: "#000000" }, outputs: imgOut },
	// recon 行 15（core 倍率）
	7: { class_type: "ImageScaleBy", _meta: { title: "core 倍率" }, inputs: { image: ["1", 0], upscale_method: "lanczos", scale_by: 1.0 }, outputs: imgOut },
	// recon 行 17（core 总像素）
	8: { class_type: "ImageScaleToTotalPixels", _meta: { title: "core 总像素" }, inputs: { image: ["1", 0], upscale_method: "bicubic", megapixels: 1.0, resolution_steps: 1 }, outputs: imgOut },
};
const cls = (id, kind = "image") => classifyResizeNode(GRAPH[id], { kind });
const paramOf = (info, name) => info.params.find((p) => p.name === name) ?? null;

/* ---------- T0 ph 面本身 ---------- */
eq("T0 RESIZE_TARGET_CLASSES 七个 class 逐字（含带空格的 `Image Resize` 与带冒号的 LayerUtility）", [...RESIZE_TARGET_CLASSES], [
	"ImageResizeKJv2", "ImageResize+", "Image Resize", "ImageScale", "LayerUtility: ImageScaleByAspectRatio V2", "ImageScaleBy", "ImageScaleToTotalPixels",
]);
eq("T0 新增 ph 是七枚 resize_*（target_* 三枚是复用，不在这里造新的）", [...RESIZE_PH], ["resize_algorithm", "resize_mode", "resize_width", "resize_height", "resize_scale_value", "resize_scale_side", "resize_multiple_of"]);
eq("T0 中性模式名（recon R1.d 十档里走 resize_mode 的七档；factor/side_long/side_short 各自有独立 ph）", [...RESIZE_MODE_NAMES], ["stretch", "keep_aspect", "pad", "crop", "total_pixels", "letterbox", "fill"]);

/* ---------- T1 逐 class：算法序列 + 参数面 ---------- */
const kj = cls(2);
eq("T1 KJv2 tier/family", [kj.tier, kj.family, kj.bindable], ["known", "kj", true]);
eq("T1 KJv2 算法序列（core 五值 + 它独有的 nvidia_rtx_vsr）", kj.algorithms, ["nearest-exact", "bilinear", "area", "bicubic", "lanczos", "nvidia_rtx_vsr"]);
eq("T1 KJv2 width 参数面（INT 0-16384 默认 512）", [paramOf(kj, "width").type, paramOf(kj, "width").min, paramOf(kj, "width").max, paramOf(kj, "width").default, paramOf(kj, "width").role], ["INT", 0, 16384, 512, "width"]);
eq("T1 KJv2 divisible_by 是整除对齐（INT 0-512 默认 2 → resize_multiple_of）", [paramOf(kj, "divisible_by").role, paramOf(kj, "divisible_by").min, paramOf(kj, "divisible_by").max, paramOf(kj, "divisible_by").default, paramOf(kj, "divisible_by").autoPh], ["multiple", 0, 512, 2, "resize_multiple_of"]);
eq("T1 KJv2 keep_proportion 八档枚举逐字", paramOf(kj, "keep_proportion").options, ["stretch", "resize", "pad", "pad_edge", "pad_edge_pixel", "crop", "pillarbox_blur", "total_pixels"]);
eq("T1 KJv2 「保持宽高比」在它自己那儿的字面值是 `resize`", paramOf(kj, "keep_proportion").neutralToLiteral.keep_aspect, "resize");
eq("T1 KJv2 反查：pad_edge / pad_edge_pixel 都归中性 pad，pillarbox_blur 归 letterbox", [paramOf(kj, "keep_proportion").literalToNeutral.pad_edge, paramOf(kj, "keep_proportion").literalToNeutral.pad_edge_pixel, paramOf(kj, "keep_proportion").literalToNeutral.pillarbox_blur], ["pad", "pad", "letterbox"]);
eq("T1 KJv2 image 是连线口 ⇒ 不当参数（wired=true，无 value）", [paramOf(kj, "image").wired, paramOf(kj, "image").value, paramOf(kj, "image").autoPh], [true, null, null]);
eq("T1 KJv2 支持面（kind=image）", kj.supported, ["resize_width", "resize_height", "resize_algorithm", "resize_mode", "resize_multiple_of"]);
eq("T1 KJv2 kind=upscale 也不引入 target_*（它没有倍率/pixel-budget 结口）", cls(2, "upscale").supported, kj.supported);

const was = cls(3);
eq("T1 ImageResize+ 算法序列（它用 `nearest`，不是 `nearest-exact`，但也收 nearest-exact）", was.algorithms, ["nearest", "bilinear", "bicubic", "area", "nearest-exact", "lanczos"]);
eq("T1 ImageResize+ 模式四档逐字", paramOf(was, "method").options, ["stretch", "keep proportion", "fill / crop", "pad"]);
eq("T1 ImageResize+ 中性名反查（keep_aspect→`keep proportion`，crop→`fill / crop`）", [paramOf(was, "method").neutralToLiteral.keep_aspect, paramOf(was, "method").neutralToLiteral.crop], ["keep proportion", "fill / crop"]);
eq("T1 ImageResize+ multiple_of 进 resize_multiple_of（INT 0-512 默认 0）", [paramOf(was, "multiple_of").role, paramOf(was, "multiple_of").max, paramOf(was, "multiple_of").autoPh], ["multiple", 512, "resize_multiple_of"]);
eq("T1 ImageResize+ 的「条件触发」语义照样报出来（不误当缩放模式）", [paramOf(was, "condition").role, paramOf(was, "condition").options.length], [null, 5]);
eq("T1 ImageResize+ 支持面", was.supported, ["resize_width", "resize_height", "resize_algorithm", "resize_mode", "resize_multiple_of"]);

const ess = cls(4);
eq("T1 essentials 只有 4 个算法（没有 `area`）", ess.algorithms, ["lanczos", "nearest", "bilinear", "bicubic"]);
eq("T1 essentials 的绝对档结口名就叫 resize_width/resize_height（INT 1-48000）", [paramOf(ess, "resize_width").role, paramOf(ess, "resize_width").min, paramOf(ess, "resize_width").max, paramOf(ess, "resize_width").default, paramOf(ess, "resize_height").default], ["width", 1, 48000, 1024, 1536]);
eq("T1 essentials 的系数档 rescale_factor 是 factor（FLOAT 0.01-16.0 默认 2）", [paramOf(ess, "rescale_factor").role, paramOf(ess, "rescale_factor").min, paramOf(ess, "rescale_factor").max, paramOf(ess, "rescale_factor").default], ["factor", 0.01, 16.0, 2]);
eq("T1 essentials 的 mode 是「按系数还是按绝对尺寸」，不是缩放模式 ⇒ 只报不绑", [paramOf(ess, "mode").role, paramOf(ess, "mode").autoPh, paramOf(ess, "mode").options, typeof paramOf(ess, "mode").note], [null, null, ["rescale", "resize"], "string"]);
eq("T1 essentials 的 supersample 是 COMBO 布尔形状", paramOf(ess, "supersample").options, ["true", "false"]);
eq("T1 essentials kind=image 支持面（factor 走 resize_scale_value，一枚 target_* 都不出现）", ess.supported, ["resize_algorithm", "resize_scale_value", "resize_width", "resize_height"]);

const core = cls(5);
eq("T1 core ImageScale 算法五值", core.algorithms, ["nearest-exact", "bilinear", "area", "bicubic", "lanczos"]);
eq("T1 core ImageScale 的 crop 只有两档，中性名映射到它自己的字面值", [paramOf(core, "crop").options, paramOf(core, "crop").neutralToLiteral], [["disabled", "center"], { stretch: "disabled", crop: "center" }]);
eq("T1 core ImageScale modeOptions/modeNames 随行带出", [core.modeOptions, core.modeNames], [["disabled", "center"], ["stretch", "crop"]]);
eq("T1 core ImageScale 支持面", core.supported, ["resize_algorithm", "resize_width", "resize_height", "resize_mode"]);

const lu = cls(6);
eq("T1 LayerUtility 算法序列另有 hamming / box", lu.algorithms, ["lanczos", "bicubic", "hamming", "bilinear", "box", "nearest"]);
eq("T1 LayerUtility fit 三档（letterbox/crop/fill）", [paramOf(lu, "fit").role, paramOf(lu, "fit").options], ["mode", ["letterbox", "crop", "fill"]]);
eq("T1 LayerUtility round_to_multiple 是 COMBO 不是 INT（comboNumeric + 列表逐字）", [paramOf(lu, "round_to_multiple").role, paramOf(lu, "round_to_multiple").comboNumeric, paramOf(lu, "round_to_multiple").options, paramOf(lu, "round_to_multiple").autoPh], ["multiple", true, ["8", "16", "32", "64", "128", "256", "512", "None"], "resize_multiple_of"]);
eq("T1 LayerUtility scale_to_side 是「按长边/短边」的唯一原生档（六值逐字）", [paramOf(lu, "scale_to_side").role, paramOf(lu, "scale_to_side").options], ["side", ["None", "longest", "shortest", "width", "height", "total_pixel(kilo pixel)"]]);
eq("T1 LayerUtility sideOptions 随行为可视", lu.sideOptions, ["None", "longest", "shortest", "width", "height", "total_pixel(kilo pixel)"]);
eq("T1 LayerUtility scale_to_length 是 length 档（INT 4-1e8 默认 1024）", [paramOf(lu, "scale_to_length").role, paramOf(lu, "scale_to_length").min, paramOf(lu, "scale_to_length").max, paramOf(lu, "scale_to_length").default], ["length", 4, 100000000, 1024]);
eq("T1 LayerUtility 的 aspect_ratio 与 aspect_ratio ph 枚举不同源 ⇒ 只报不绑（带 note）", [paramOf(lu, "aspect_ratio").role, paramOf(lu, "aspect_ratio").autoPh, typeof paramOf(lu, "aspect_ratio").note, paramOf(lu, "aspect_ratio").options.includes("(Widescreen)")], [null, null, "string", false]);
eq("T1 LayerUtility kind=image 支持面（不含任何 target_*）", lu.supported, ["resize_mode", "resize_algorithm", "resize_multiple_of", "resize_scale_side"]);
eq("T1 LayerUtility kind=upscale 也不自动引入 target_short（scale_to_side 当前是 None）", cls(6, "upscale").supported, lu.supported);

const by = cls(7);
eq("T1 ImageScaleBy.scale_by 是倍率（FLOAT 0.01-8.0 step .01 默认 1.0）", [paramOf(by, "scale_by").role, paramOf(by, "scale_by").min, paramOf(by, "scale_by").max, paramOf(by, "scale_by").step, paramOf(by, "scale_by").default], ["factor", 0.01, 8.0, 0.01, 1.0]);
eq("T1 ImageScaleBy kind=image 走 resize_scale_value", by.supported, ["resize_algorithm", "resize_scale_value"]);
eq("T1 ImageScaleBy kind=upscale 复用 target_mult（recon R1.d 的最小闭环）", cls(7, "upscale").supported, ["resize_algorithm", "target_mult"]);

const px = cls(8);
eq("T1 ImageScaleToTotalPixels.megapixels 是 pixel-budget（FLOAT 0.01-16.0 默认 1.0）", [paramOf(px, "megapixels").role, paramOf(px, "megapixels").min, paramOf(px, "megapixels").max, paramOf(px, "megapixels").default], ["target", 0.01, 16.0, 1.0]);
eq("T1 ImageScaleToTotalPixels kind=image 不引入 target_mp（只有 upscale 运行期会算它）", px.supported, ["resize_algorithm"]);
eq("T1 ImageScaleToTotalPixels kind=upscale 复用 target_mp", cls(8, "upscale").supported, ["resize_algorithm", "target_mp"]);
eq("T1 ImageScaleToTotalPixels 的 advanced 参数 resolution_steps 也报出来", [paramOf(px, "resolution_steps").role, paramOf(px, "resolution_steps").max], [null, 256]);

/* ---------- T2 能力面与「额外模式」 ---------- */
for (const info of classifyResizeNodes(GRAPH, { kind: "image" })) {
	for (const p of info.params) {
		if (!Array.isArray(p.options)) continue;
		if (p.neutralToLiteral !== undefined) ok(Object.values(p.neutralToLiteral).every((v) => p.options.includes(v)), `T1 ${info.class}.${p.name}：中性模式名翻出来的字面值必须全在该节点自己的枚举里（实得 ${json(Object.values(p.neutralToLiteral))} vs ${json(p.options)}）`);
		if (p.literalToNeutral !== undefined) eq(`T1 ${info.class}.${p.name}：字面值反查表覆盖该节点全部枚举（每个字面值都能回到中性名）`, Object.keys(p.literalToNeutral).sort(), [...p.options].sort());
	}
}
eq("T2 四型能力面都看得见（absolute / factor / pixel-budget / aspect-fit）", [kj.capabilities, by.capabilities, px.capabilities, lu.capabilities], [
	["width", "height", "algorithm", "mode", "multiple"], ["algorithm", "factor"], ["algorithm", "target"], ["mode", "algorithm", "multiple", "side", "length"],
]);
const shortLu = { ...GRAPH[6], inputs: { ...GRAPH[6].inputs, scale_to_side: "shortest" } };
eq("T2 scale_to_side=shortest + kind=upscale ⇒ scale_to_length 就是 target_short（recon R1.d 逐字对应）", classifyResizeNode(shortLu, { kind: "upscale" }).supported.includes("target_short"), true);
eq("T2 …但 scale_to_side=shortest 在 kind=image 上不许引入 target_short", classifyResizeNode(shortLu, { kind: "image" }).supported.includes("target_short"), false);
const longLu = { ...GRAPH[6], inputs: { ...GRAPH[6].inputs, scale_to_side: "longest" } };
eq("T2 scale_to_side=longest 时 scale_to_length 不是短边 ⇒ 不许误绑 target_short", classifyResizeNode(longLu, { kind: "upscale" }).supported.includes("target_short"), false);

/* ---------- T3 降级与不误绑 ---------- */
const NEGATIVE = {
	LatentUpscale: { class_type: "LatentUpscale", inputs: { samples: ["1", 0], upscale_method: "bislerp", width: 1024, height: 1024 } },
	LatentUpscaleBy: { class_type: "LatentUpscaleBy", inputs: { samples: ["1", 0], upscale_method: "bislerp", scale_by: 1.5 } },
	ImageUpscaleWithModel: { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["9", 0], image: ["1", 0] } },
	SeedVR2VideoUpscaler: { class_type: "SeedVR2VideoUpscaler", inputs: { video: ["1", 0], resolution: 2160, max_resolution: 0, batch_size: 1 } },
	VideoUpscaler: { class_type: "VideoUpscaler", inputs: { video: ["1", 0], upscale_factor: 2 } },
	ImagePadKJ: { class_type: "ImagePadKJ", inputs: { image: ["1", 0], top: 10, bottom: 10 } },
	ImagePadding: { class_type: "Image Padding", inputs: { image: ["1", 0], left: 10 } },
	PadImageNode: { class_type: "PadImageNode", inputs: { image: ["1", 0], width: 100 } },
	MinimaxH3LatentUpscaler3D: { class_type: "MinimaxH3LatentUpscaler3D", inputs: { latent: ["1", 0], value: 1.5 } },
};
for (const [name, node] of Object.entries(NEGATIVE)) eq(`T3 负向名单不认成缩放节点：${name}`, classifyResizeNode(node, { kind: "image" }), null);
eq("T3 名字里没有缩放形状的非缩放 class ⇒ null（TextScaleTool 只有一个 text 口）", classifyResizeNode({ class_type: "TextScaleTool", inputs: { text: "abc", scale: 2 } }, { kind: "image" }), null);
eq("T3 缺 class_type / 非对象 ⇒ null（不 throw）", [classifyResizeNode(null, { kind: "image" }), classifyResizeNode({ inputs: { width: 1 } }, { kind: "image" })], [null, null]);

const vendor = { class_type: "VendorMysteryResizer", inputs: { image: ["1", 0], width: 800, height: 600, method: "magic", pad_mode: "edge" }, outputs: imgOut };
const vendored = classifyResizeNode(vendor, { kind: "image" });
eq("T3 同族兜底：认得出是缩放档但标成 tier=family / family=unknown", [vendored.tier, vendored.family, vendored.bindable], ["family", "unknown", true]);
eq("T3 同族只按【同名输入】开口：width/height 有槽，算法序列未知 ⇒ null（不猜）", [vendored.supported, vendored.algorithms], [["resize_width", "resize_height"], null]);
eq("T3 同族的 `method` 没有可核对的取值表 ⇒ resize_algorithm 只报不绑", [paramOf(vendored, "method").role, paramOf(vendored, "method").autoPh], ["algorithm", null]);
eq("T3 同族的 pad_mode 不硬套到 mode 角色上（名字不同就不猜）", [paramOf(vendored, "pad_mode").role, paramOf(vendored, "pad_mode").autoPh], [null, null]);
eq("T3 同族但没有图像口（名字里有 scale 的文本工具）⇒ null", classifyResizeNode({ class_type: "PromptScaler", inputs: { text: "t", scale: 2 } }, { kind: "image" }), null);
eq("T3 R13 的分辨率选择器（同时挂着 megapixels + multiple）不许被缩放规则拆走", classifyResizeNode({ class_type: "SomeRescaler", inputs: { image: ["1", 0], megapixels: 1.5, multiple: 8 }, outputs: imgOut }, { kind: "upscale" }), null);
const wired = { ...GRAPH[2], inputs: { ...GRAPH[2].inputs, width: ["9", 0], divisible_by: null } };
const wiredInfo = classifyResizeNode(wired, { kind: "image" });
eq("T3 连了线的 widget 与空值都不报成槽位", [wiredInfo.supported, paramOf(wiredInfo, "width").autoPh, paramOf(wiredInfo, "divisible_by").autoPh], [["resize_height", "resize_algorithm", "resize_mode"], null, null]);

const rim = classifyResizeNode({ class_type: "ResizeImageMaskNode", inputs: { image: ["1", 0], resize_type: "scale by multiplier", "resize_type.multiplier": 4, scale_method: "area" }, outputs: imgOut }, { kind: "upscale" });
eq("T3 0.9.9 的 ResizeImageMaskNode：报出来但 bindable=false（R22 owns 它的 target_*）", [rim === null ? null : rim.tier, rim === null ? null : rim.bindable], ["known", false]);
has("T3 ResizeImageMaskNode 的 bindNote 点名 R22/target_", rim === null ? "" : rim.bindNote, "R22");
eq("T3 ResizeImageMaskNode 一个 autoPh 都不给（0.9.9 钉死的 ph 集合不改长）", rim === null ? null : rim.params.filter((p) => p.autoPh !== null).length, 0);

eq("T3 classifyResizeNodes 按节点序遍历整图（7 个 class 全收，LoadImage 不算）", classifyResizeNodes(GRAPH, { kind: "image" }).map((i) => `${i.node}:${i.class}`), ["2:ImageResizeKJv2", "3:ImageResize+", "4:Image Resize", "5:ImageScale", "6:LayerUtility: ImageScaleByAspectRatio V2", "7:ImageScaleBy", "8:ImageScaleToTotalPixels"]);
const unionUp = [...new Set(classifyResizeNodes(GRAPH, { kind: "upscale" }).flatMap((i) => i.supported))];
ok(RESIZE_PH.filter((ph) => ph !== "resize_scale_value").every((ph) => unionUp.includes(ph)) && unionUp.includes("target_mp") && unionUp.includes("target_mult"), `T3 kind=upscale：除 resize_scale_value 之外的六枚 ph 齐全（那一枚在 upscale 折叠进 target_mult），target_mp/target_mult 各有一个 class 支持（实得 ${unionUp.join(",")}）`);
ok(!unionUp.includes("resize_scale_value"), "T3 kind=upscale 时倍率档统一走 target_mult，不出现第二枚语义重叠的 ph");
const unionImg = [...new Set(classifyResizeNodes(GRAPH, { kind: "image" }).flatMap((i) => i.supported))];
ok(RESIZE_PH.every((ph) => unionImg.includes(ph)) && !unionImg.includes("target_mp") && !unionImg.includes("target_mult") && !unionImg.includes("target_short"), `T3 kind=image：七枚 ph 齐全，且一枚 target_* 都不许出现（实得 ${unionImg.join(",")}）`);
eq("T3 kind=upscale 时 essentials 的 factor 复用 target_mult（语义匹配就不新造 ph）", cls(4, "upscale").supported.includes("target_mult") && !cls(4, "upscale").supported.includes("resize_scale_value"), true);

/* ---------- T4 comfy_inspect 的行带 resizeNodes（出厂夹具 store，只读） ---------- */
const store = createWorkflowStore(FIXTURE_STORE_DIR, { log: () => {} });
const allRows = inspectWorkflows(store, {}, {}).entries;
const rowOf = (name) => allRows.find((r) => r.name === name);

const qwenOut = rowOf("Qwen-2.1");
ok(qwenOut !== undefined, "出厂夹具里有 Qwen-2.1（kind=outpaint）");
ok(Array.isArray(qwenOut.resizeNodes) && qwenOut.resizeNodes.length === 1, "Qwen-2.1 的 inspect 行带 resizeNodes（外补链里那张 图像缩放V2_孤海 认得出来）");
eq("Qwen-2.1 的缩放档报为 known + 不自动绑（0.9.9 运行期几何链自己写它）", qwenOut.resizeNodes.map((i) => [i.node, i.class, i.tier, i.family, i.bindable]), [["5", "图像缩放V2_孤海", "known", "goohai", false]]);
has("Qwen-2.1 缩放档的 bindNote 点名 R23 不抢它的输入", qwenOut.resizeNodes[0].bindNote, "R23 不抢");
has("Qwen-2.1 缩放档的 bindNote 把该用的已有 ph 端给模型（外补几何链那几枚）", qwenOut.resizeNodes[0].bindNote, "max_side");
eq("Qwen-2.1 缩放档的参数面按图里的真实【中文】输入名报出", ["宽度", "高度", "缩放方法", "缩放插值", "缩放模式", "整除数", "图像"].every((n) => qwenOut.resizeNodes[0].params.some((p) => p.name === n)), true);
eq("Qwen-2.1 中文输入的角色也认得出来（宽度=width、缩放插值=algorithm、整除数=multiple）", ["宽度", "缩放插值", "整除数"].map((n) => qwenOut.resizeNodes[0].params.find((p) => p.name === n)?.role), ["width", "algorithm", "multiple"]);
ok(qwenOut.resizeNodes[0].params.some((p) => p.name === "整除数" && p.role === "multiple"), "Qwen-2.1 的 整除数 认成整除对齐角色");
eq("Qwen-2.1 不因为认得缩放节点就叠新 ph（supported 全空）", qwenOut.resizeNodes[0].supported, []);
const qwenStored = (store.get("Qwen-2.1")?.bindings ?? []).filter((b) => b.node === "5").map((b) => `${b.node}.${b.input}=>${b.ph}`);
eq("Qwen-2.1 条目里今天那条缩放绑定（外补链 #5 的 整除数⇒multiple）一位不动（R23 不抢中文输入，R12b 的口径不变）", qwenStored, ["5.整除数=>multiple"]);
eq("Qwen-2.1 的缩放档 supported 全空 ⇒ autoBind 不会在这张外补图上多出 resize_*（几何链归 lib/outpaint.js）", qwenOut.resizeNodes[0].supported, []);

const h3edit = rowOf("image_minimax_h3_image_edit");
eq("minimax-h3 edit 条目里两张 ResizeImageMaskNode 都报出来（48/56）", (h3edit.resizeNodes ?? []).map((i) => [i.node, i.class, i.bindable]), [["48", "ResizeImageMaskNode", false], ["56", "ResizeImageMaskNode", false]]);
has("minimax-h3 edit 的缩放档 bindNote 指向 0.9.9 的 target_* 口径", (h3edit.resizeNodes ?? [])[0]?.bindNote ?? "", "target_");

const qwenImage = rowOf("qwen2.1");
eq("qwen2.1（kind=image）里那张 ImageResizeKJv2 认成 known 且可绑", (qwenImage.resizeNodes ?? []).map((i) => [i.node, i.class, i.tier, i.bindable]), [["490", "ImageResizeKJv2", "known", true]]);
has("qwen2.1 的 KJv2 supported 里出现 resize_algorithm（width/height 已连线 ⇒ 不报）", json(qwenImage.resizeNodes[0].supported), "resize_algorithm");
eq("qwen2.1 的 KJv2 width/height 因为是连线口，不进 supported", qwenImage.resizeNodes[0].supported.filter((ph) => ph === "resize_width" || ph === "resize_height"), []);
eq("qwen2.1 的 KJv2 算法序列在 inspect 行里逐字可见", qwenImage.resizeNodes[0].algorithms, ["nearest-exact", "bilinear", "area", "bicubic", "lanczos", "nvidia_rtx_vsr"]);
has("resizeNote 把中性模式名端给模型", qwenImage.resizeNote ?? "", "keep_aspect");
has("resizeNote 点名七枚 resize ph", qwenImage.resizeNote ?? "", "resize_multiple_of");
has("resizeNote 点名七个 class", qwenImage.resizeNote ?? "", "ImageScaleToTotalPixels");

for (const name of ["krea2-t2i", "index2.5-TTS", "minimax-h3-video", "qwen2.1-edit", "qwen21-edit4slot"]) eq(`没有缩放节点的条目不带 resizeNodes 键（additive，与 0.9.9 逐字节一致）：${name}`, "resizeNodes" in rowOf(name), false);
eq("顶层字段仍是那五个（0.9.9 的口径不变）", Object.keys(inspectWorkflows(store, {}, {})).sort(), ["autoDefaults", "count", "entries", "kind", "workflow"]);
lacks("minimax-h3-video 的 R16 二采档不被认成像素缩放（latent 家族在负向名单里）", json(rowOf("minimax-h3-video")), "MinimaxH3LatentUpscaler3D");

console.log(`\nverify-0.9.10-resize-inspect: ${pass} pass, ${fail} fail`);
if (fail > 0) process.exitCode = 1;
