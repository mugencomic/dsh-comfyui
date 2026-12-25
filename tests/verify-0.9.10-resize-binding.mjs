#!/usr/bin/env node
/*
 * 0.9.10 需求① R1 — 缩放参数绑定（lib 侧）：tests/verify-0.9.10-resize-binding.mjs
 * ---------------------------------------------------------------------------
 * 钉死四件事：
 *   T1 R23 在 autoBind 里的位置与范围：七类缩放节点的 width/height/算法/模式/整除对齐都拿到 resize_* 槽位，
 *      image / edit / inpaint / outpaint / upscale / video 六个 kind 全都覆盖（R23 排在 R8/R9 之后、R10 之前）。
 *   T2 不许抢：缩放节点自己的 width/height 归 resize_*，R10 的兜底 width/height 只能捡【非缩放节点】；
 *      R8（EmptyLatentImage）与 R9（标题命中的 INT 常量）语义一位不改；video 的 R16 二采 upscale、
 *      outpaint 的内扩/画布几何链（#5 的中文输入、R12b 的 multiple/max_side）都不许被动。
 *   T3 applyBindings 的值归一化：INT 不许进 string、FLOAT 不许被取整、COMBO 枚举按【该节点自己】的取值表核对，
 *      中性模式名翻回字面值、越界与非法值一律 throw（ComfyUI 对类型错的 typed input 是静默丢图）。
 *   T4 认不出来 / 不可绑的节点不许误绑：未知同族只按同名输入开口，0.9.9 的 ResizeImageMaskNode 与
 *      SeedVR2VideoUpscaler 的 ph 集合保持逐字不变。
 * 图来源：内联 fixture（recon R1.b 的 /object_info 读数）+ 出厂夹具 store（只读）+ 随插件发的 workflows/*.json。
 */
import { readFileSync } from "node:fs";
import { autoBind, applyBindings, classifyResizeNodes, BIND_NUMERIC_PH, PARAM_OPTIONS, PH_VOCAB, withRequiredEditSizeBindings } from "../lib/workflows.js";
import { createWorkflowStore } from "../lib/workflows.js";
import { deriveSlots, slotNames, slotsLabel } from "../lib/slots.js";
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
const throwsWith = (label, fn, ...subs) => {
	try { fn(); fail += 1; console.log(`FAIL ${label}\n  期望 throw，实得没抛`); return null; }
	catch (e) {
		const msg = String(e?.message ?? e);
		const missing = subs.filter((s) => !msg.includes(s));
		if (missing.length === 0) { pass += 1; return msg; }
		fail += 1; console.log(`FAIL ${label}\n  throw 了但缺关键字 ${JSON.stringify(missing)}\n  实际: ${msg}`);
		return msg;
	}
};
const phs = (bindings) => bindings.map((b) => b.ph);
const rowsOf = (bindings) => bindings.map((b) => `${b.node}.${b.input}=>${b.ph}`);
const rowIn = (bindings, node, input, ph) => bindings.some((b) => b.node === node && b.input === input && b.ph === ph);
const idxOf = (bindings, node, input) => bindings.findIndex((b) => b.node === node && b.input === input);
const clone = (g) => JSON.parse(JSON.stringify(g));
const shipped = (p) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), "utf8"));

/* ---------- 内联 fixture（逐字照 recon R1.b 的输入名 / 类型 / 默认） ---------- */
const IMG_OUT = { 0: { type: "IMAGE", name: "IMAGE" } };
const KJV2 = (id, over = {}) => ({ [id]: { class_type: "ImageResizeKJv2", _meta: { title: "KJv2 缩放" }, inputs: { image: ["1", 0], width: 512, height: 512, upscale_method: "lanczos", keep_proportion: "stretch", pad_color: "0, 0, 0", crop_position: "center", divisible_by: 2, device: "cpu", ...over }, outputs: IMG_OUT } });
const G_KJ = {
	1: { class_type: "LoadImage", _meta: { title: "原图" }, inputs: { image: "in.png", upload: "image" }, outputs: { 0: { type: "IMAGE", name: "IMAGE" }, 1: { type: "MASK", name: "MASK" } } },
	...KJV2(2),
	3: { class_type: "EmptyLatentImage", _meta: { title: "空潜图" }, inputs: { width: 1024, height: 1024, batch_size: 1 }, outputs: { 0: { type: "LATENT", name: "LATENT" } } },
	4: { class_type: "CLIPTextEncode", _meta: { title: "正向" }, inputs: { clip: ["5", 0], text: "a cat" }, outputs: { 0: { type: "CONDITIONING", name: "CONDITIONING" } } },
	7: { class_type: "CLIPTextEncode", _meta: { title: "负向" }, inputs: { clip: ["5", 0], text: "blurry" }, outputs: { 0: { type: "CONDITIONING", name: "CONDITIONING" } } },
	5: { class_type: "CLIPLoader", _meta: { title: "CLIP" }, inputs: { clip_name: "clip.safetensors", type: "image" }, outputs: { 0: { type: "CLIP", name: "CLIP" } } },
	6: { class_type: "KSampler", _meta: { title: "采样" }, inputs: { model: ["8", 0], positive: ["4", 0], negative: ["7", 0], latent_image: ["3", 0], seed: 123, steps: 30, cfg: 6, sampler_name: "euler", scheduler: "normal", denoise: 1 }, outputs: { 0: { type: "LATENT", name: "LATENT" } } },
	8: { class_type: "CheckpointLoaderSimple", _meta: { title: "模型" }, inputs: { ckpt_name: "sd.safetensors" }, outputs: { 0: { type: "MODEL", name: "MODEL" }, 1: { type: "CLIP", name: "CLIP" }, 2: { type: "VAE", name: "VAE" } } },
	9: { class_type: "VAEDecode", _meta: { title: "解码" }, inputs: { samples: ["6", 0], vae: ["8", 2] }, outputs: { 0: { type: "IMAGE", name: "IMAGE" } } },
	10: { class_type: "SaveImage", _meta: { title: "保存" }, inputs: { images: ["9", 0], filename_prefix: "dsh" } },
};
const GRAPH = {
	1: { class_type: "LoadImage", _meta: { title: "原图" }, inputs: { image: "in.png", upload: "image" }, outputs: { 0: { type: "IMAGE", name: "IMAGE" }, 1: { type: "MASK", name: "MASK" } } },
	2: { class_type: "ImageScale", _meta: { title: "core 绝对尺寸" }, inputs: { image: ["1", 0], upscale_method: "nearest-exact", width: 512, height: 512, crop: "disabled" }, outputs: IMG_OUT },
	10: { class_type: "SaveImage", _meta: { title: "保存" }, inputs: { images: ["2", 0], filename_prefix: "dsh" } },
};
const G_WAS = { ...GRAPH, 2: { class_type: "ImageResize+", _meta: { title: "WAS 缩放" }, inputs: { image: ["1", 0], width: 512, height: 512, interpolation: "bicubic", method: "stretch", condition: "always", multiple_of: 0 }, outputs: IMG_OUT } };
const G_LU = { ...GRAPH, 2: { class_type: "LayerUtility: ImageScaleByAspectRatio V2", _meta: { title: "按比例缩放" }, inputs: { image: ["1", 0], mask: null, aspect_ratio: "original", proportional_width: 1, proportional_height: 1, fit: "letterbox", method: "bicubic", round_to_multiple: "8", scale_to_side: "None", scale_to_length: 1024, background_color: "#000000" }, outputs: IMG_OUT } };
const G_ES = { ...GRAPH, 2: { class_type: "Image Resize", _meta: { title: "essentials 缩放" }, inputs: { image: ["1", 0], mode: "rescale", supersample: "true", resampling: "lanczos", rescale_factor: 2, resize_width: 1024, resize_height: 1536 }, outputs: IMG_OUT } };
const G_BY = { ...GRAPH, 2: { class_type: "ImageScaleBy", _meta: { title: "core 倍率" }, inputs: { image: ["1", 0], upscale_method: "lanczos", scale_by: 1.0 }, outputs: IMG_OUT } };
const G_PX = { ...GRAPH, 2: { class_type: "ImageScaleToTotalPixels", _meta: { title: "core 总像素" }, inputs: { image: ["1", 0], upscale_method: "bicubic", megapixels: 1.0, resolution_steps: 1 }, outputs: IMG_OUT } };
const G_VENDOR = { ...GRAPH, 2: { class_type: "VendorMysteryResizer", _meta: { title: "外厂缩放" }, inputs: { image: ["1", 0], width: 800, height: 600, method: "magic", pad_mode: "edge" }, outputs: IMG_OUT } };

/* ---------- T0 ph 与窗口本身（面板/工具读的就是这张表） ---------- */
for (const ph of ["resize_algorithm", "resize_mode", "resize_width", "resize_height", "resize_scale_value", "resize_scale_side", "resize_multiple_of"]) {
	ok(PH_VOCAB.includes(ph), `T0 PH_VOCAB 收了 ${ph}`);
	ok(ph in PARAM_OPTIONS, `T0 PARAM_OPTIONS 有 ${ph}（面板才会显示它的窗口/枚举来源）`);
}
eq("T0 resize_width/resize_height 窗（取七族里最宽的那一档，写值时按节点自己的窗校验）", [PARAM_OPTIONS.resize_width.min, PARAM_OPTIONS.resize_width.max, PARAM_OPTIONS.resize_width.integer, PARAM_OPTIONS.resize_height.max], [0, 48000, true, 48000]);
eq("T0 resize_scale_value 窗（FLOAT 档取最宽的那族：essentials 0.01-16）", [PARAM_OPTIONS.resize_scale_value.min, PARAM_OPTIONS.resize_scale_value.max, PARAM_OPTIONS.resize_scale_value.integer], [0.01, 16.0, undefined]);
eq("T0 resize_multiple_of 窗", [PARAM_OPTIONS.resize_multiple_of.min, PARAM_OPTIONS.resize_multiple_of.max, PARAM_OPTIONS.resize_multiple_of.integer], [0, 512, true]);
eq("T0 枚举不写死全局表：算法与模式按节点自己", [PARAM_OPTIONS.resize_algorithm.perClassEnum, PARAM_OPTIONS.resize_mode.perClassEnum, PARAM_OPTIONS.resize_mode.presets], [true, true, ["stretch", "keep_aspect", "pad", "crop", "total_pixels", "letterbox", "fill"]]);
eq("T0 resize_scale_side 有固定四值（长边/短边/宽/高）", PARAM_OPTIONS.resize_scale_side.options, ["longest", "shortest", "width", "height"]);
eq("T0 归一化表覆盖七枚 resize ph + 三枚 target ph", Object.keys(BIND_NUMERIC_PH).sort(), ["resize_height", "resize_multiple_of", "resize_scale_value", "resize_width", "target_mp", "target_mult", "target_short"].sort());

/* ---------- T1 六个 kind 全覆盖 ---------- */
const KINDS = ["image", "edit", "inpaint", "outpaint", "upscale", "video"];
const RESIZE_PH_KIND = ["resize_width", "resize_height", "resize_algorithm", "resize_mode", "resize_multiple_of"];
for (const kind of KINDS) {
	const b = autoBind(G_KJ, kind);
	const got = RESIZE_PH_KIND.filter((ph) => phs(b).includes(ph));
	eq(`T1 R23 在 kind=${kind} 上把 KJv2 的五枚槽位都开出来（缩放档在像素域，与 kind 无关）`, got, RESIZE_PH_KIND);
	ok(rowIn(b, "2", "upscale_method", "resize_algorithm") && rowIn(b, "2", "keep_proportion", "resize_mode") && rowIn(b, "2", "divisible_by", "resize_multiple_of"), `T1 kind=${kind}：算法/模式/整除对齐各自落到自己那枚 ph`);
}
for (const [name, g] of [["ImageScale", GRAPH], ["ImageResize+", G_WAS], ["LayerUtility", G_LU], ["essentials", G_ES], ["ImageScaleBy", G_BY], ["ImageScaleToTotalPixels", G_PX]]) {
	const b = autoBind(g, "image");
	ok(phs(b).some((ph) => ph.startsWith("resize_")), `T1 ${name} 在 kind=image 上至少一枚 resize ph（实得 ${rowsOf(b).join(" | ")}）`);
}
eq("T1 倍率档在 kind=image 上是 resize_scale_value（不是 target_mult）", rowsOf(autoBind(G_BY, "image")).filter((r) => r.startsWith("2.scale_by")), ["2.scale_by=>resize_scale_value"]);
eq("T1 倍率档在 kind=upscale 上复用 target_mult（recon R1.d 最小闭环）", rowsOf(autoBind(G_BY, "upscale")).filter((r) => r.startsWith("2.scale_by")), ["2.scale_by=>target_mult"]);
eq("T1 总像素档在 kind=upscale 上复用 target_mp", rowsOf(autoBind(G_PX, "upscale")).filter((r) => r.startsWith("2.megapixels")), ["2.megapixels=>target_mp"]);
eq("T1 总像素档在 kind=image 上不引入 target_mp（那条 ph 只有 upscale 运行期会算）", rowsOf(autoBind(G_PX, "image")).filter((r) => r.includes("megapixels")), []);
const luShort = { ...G_LU, 2: { ...G_LU[2], inputs: { ...G_LU[2].inputs, scale_to_side: "shortest" } } };
eq("T1 按短边：scale_to_side=shortest 时 scale_to_length 就是 target_short（kind=upscale）", rowsOf(autoBind(luShort, "upscale")).filter((r) => r.startsWith("2.scale_to_length")), ["2.scale_to_length=>target_short"]);
eq("T1 按短边：kind=image 时同一枚输入不绑（不许出现 target_short）", rowsOf(autoBind(luShort, "image")).filter((r) => r.startsWith("2.scale_to_length")), []);
eq("T1 按长边：scale_to_side=longest 时 scale_to_length 不误绑 target_short", rowsOf(autoBind(G_LU, "upscale")).filter((r) => r.startsWith("2.scale_to_length")), []);
eq("T1 按长边：scale_to_side 自己拿到 resize_scale_side", rowsOf(autoBind(G_LU, "image")).filter((r) => r.startsWith("2.scale_to_side")), ["2.scale_to_side=>resize_scale_side"]);
eq("T1 整除对齐：LayerUtility 的 round_to_multiple（COMBO）也开 resize_multiple_of", rowsOf(autoBind(G_LU, "image")).filter((r) => r.startsWith("2.round_to_multiple")), ["2.round_to_multiple=>resize_multiple_of"]);
eq("T1 essentials 的绝对档结口名 resize_width/resize_height 正好对上同名 ph", rowsOf(autoBind(G_ES, "image")).filter((r) => r.startsWith("2.resize_")), ["2.resize_width=>resize_width", "2.resize_height=>resize_height"]);
eq("T1 essentials 的 mode（按系数/按绝对尺寸开关）不绑", rowsOf(autoBind(G_ES, "image")).filter((r) => r.startsWith("2.mode")), []);
eq("T1 LayerUtility 的 aspect_ratio 不硬塞进 aspect_ratio ph（枚举不同源）", rowsOf(autoBind(G_LU, "image")).filter((r) => r.startsWith("2.aspect_ratio")), []);

/* ---------- T2 不许抢：R8 / R9 / R10 / R16 / outpaint 几何链 ---------- */
const gNoLatent = { 1: GRAPH[1], 2: GRAPH[2], 10: GRAPH[10] };
const bNoLatent = autoBind(gNoLatent, "image");
eq("T2 没有 latent 节点时，缩放节点的 width/height 归 resize_*（R10 抢不走）", rowsOf(bNoLatent).filter((r) => r.startsWith("2.width") || r.startsWith("2.height")), ["2.width=>resize_width", "2.height=>resize_height"]);
eq("T2 …并且全表里不存在 ph=width / ph=height（R10 没去捡缩放节点的输入）", phs(bNoLatent).filter((ph) => ph === "width" || ph === "height"), []);

const bCo = autoBind(G_KJ, "image");
eq("T2 R8 的 latent width/height 一位不改（还是 ph=width/height）", rowsOf(bCo).filter((r) => r.startsWith("3.")), ["3.width=>width", "3.height=>height"]);
ok(rowIn(bCo, "2", "width", "resize_width") && rowIn(bCo, "2", "height", "resize_height"), "T2 缩放节点自己的 width/height 同时也在（latent 域与像素域并存，互不覆盖）");
ok(idxOf(bCo, "3", "width") < idxOf(bCo, "2", "width"), "T2 R8 在 R23 之前：R8/R9 的先占语义不变（缩放档只会捡剩下的）");
const gStray = {
	1: GRAPH[1], 2: GRAPH[2],
	20: { class_type: "SomeGenerator", _meta: { title: "生成器" }, inputs: { width: 768, height: 512, prompt: "hi", seed: 1 }, outputs: { 0: { type: "IMAGE", name: "IMAGE" } } },
	10: { class_type: "SaveImage", _meta: { title: "保存" }, inputs: { images: ["20", 0], filename_prefix: "dsh" } },
};
const bStray = autoBind(gStray, "image");
eq("T2 R10 兜底仍然生效：【非缩放节点】的 width/height 照旧被捡走（不是把 R10 整条掐掉）", rowsOf(bStray).filter((r) => r.startsWith("20.width") || r.startsWith("20.height")), ["20.width=>width", "20.height=>height"]);
ok(idxOf(bStray, "2", "width") < idxOf(bStray, "20", "width"), "T2 R23 排在 R10 之前（先给缩放节点开口，兜底才捡别人）");
const gTitle = { ...gStray, 21: { class_type: "PrimitiveInt", _meta: { title: "宽" }, inputs: { value: 960 }, outputs: { 0: { type: "INT", name: "value" } } }, 22: { class_type: "PrimitiveInt", _meta: { title: "高" }, inputs: { value: 540 }, outputs: { 0: { type: "INT", name: "value" } } } };
const bTitle = autoBind(gTitle, "image");
ok(rowIn(bTitle, "21", "value", "width") && rowIn(bTitle, "22", "value", "height"), "T2 R9（标题命中的 INT 常量）语义不变：宽/高 仍绑 ph=width/height");
ok(idxOf(bTitle, "21", "value") < idxOf(bTitle, "2", "width"), "T2 R9 也在 R23 之前");

const bVideo = autoBind(shipped("workflows/minimax-h3-video.json"), "video");
ok(phs(bVideo).includes("upscale"), `T2 video 的 R16 二采档照旧绑 ph=upscale（缩放规则没有抢 latent 放大器）：${rowsOf(bVideo).filter((r) => r.endsWith("=>upscale")).join(" | ")}`);
eq("T2 video 的 R16 那一行不被 resize ph 改写", rowsOf(bVideo).filter((r) => r.endsWith("=>upscale") || r.endsWith("=>resize_scale_value")), rowsOf(bVideo).filter((r) => r.endsWith("=>upscale")));
eq("T2 出厂 minimax-h3 视频图：R23 一格都不加（它的 latent 放大器在负向名单里，图里没有像素缩放档）", phs(bVideo).filter((ph) => ph.startsWith("resize_")), []);
eq("T2 MinimaxH3LatentUpscaler3D 不被认成像素缩放节点（负向名单）", classifyResizeNodes(shipped("workflows/minimax-h3-video.json"), { kind: "video" }).map((i) => i.class), []);
const gVideoInline = {
	1: { class_type: "LoadImage", _meta: { title: "首帧" }, inputs: { image: "a.png", upload: "image" }, outputs: { 0: { type: "IMAGE", name: "IMAGE" }, 1: { type: "MASK", name: "MASK" } } },
	2: { class_type: "ImageScale", _meta: { title: "core 缩放" }, inputs: { image: ["1", 0], upscale_method: "lanczos", width: 1024, height: 576, crop: "disabled" }, outputs: IMG_OUT },
	3: { class_type: "MinimaxH3LatentUpscaler3D", _meta: { title: "二采放大" }, inputs: { image: ["2", 0], value: 1.5 }, outputs: { 0: { type: "IMAGE", name: "IMAGE" } } },
	4: { class_type: "MinimaxH3VideoGenerate", _meta: { title: "生视频" }, inputs: { image: ["3", 0], prompt: "motion", seed: 7, duration: 6, steps: 30 }, outputs: { 0: { type: "VIDEO", name: "VIDEO" } } },
	5: { class_type: "SaveVideo", _meta: { title: "存视频" }, inputs: { video: ["4", 0], filename_prefix: "dsh" } },
};
const bVideoInline = autoBind(gVideoInline, "video");
eq("T2 内联 video 图里只有那张 ImageScale 是像素缩放档", classifyResizeNodes(gVideoInline, { kind: "video" }).map((i) => `${i.node}:${i.class}`), ["2:ImageScale"]);
ok(rowIn(bVideoInline, "2", "width", "resize_width") && rowIn(bVideoInline, "2", "upscale_method", "resize_algorithm"), "T2 video kind 的像素缩放档也拿到 resize_*（video 同样覆盖）");
eq("T2 …latent 放大器那一行没有被改成 resize_scale_value（R16 的地盘）", rowsOf(bVideoInline).filter((r) => r.startsWith("3.")), []);

const fixtureStore = createWorkflowStore(FIXTURE_STORE_DIR, { log: () => {} });
const qwenGraph = fixtureStore.graphOf("Qwen-2.1") ?? {};
const bQwen = autoBind(qwenGraph, "outpaint");
eq("T2 出厂 Qwen-2.1 外补图：R23 一张 resize_* 都不加（缩放档由 lib/outpaint.js 的几何链在运行期写）", phs(bQwen).filter((ph) => ph.startsWith("resize_")), []);
eq("T2 出厂 Qwen-2.1 外补图：R12b 的 整除数⇒multiple 与 最大输出长边⇒max_side 一位不动", rowsOf(bQwen).filter((r) => r.endsWith("=>multiple") || r.endsWith("=>max_side")).sort(), ["49.最大输出长边=>max_side", "5.整除数=>multiple"].sort());
ok(rowIn(bQwen, "57", "image", "image_name") && rowIn(bQwen, "18", "noise_seed", "seed"), "T2 出厂 Qwen-2.1 外补图：image_name / seed 槽位不变（内扩/画布语义没被动）");
/* 验收口径「store 里已有的条目能出现 resize 绑定」：出厂夹具 store 的 qwen2.1 条目（#490 ImageResizeKJv2）
   在它自己的 kind 上净新增三行，而它存好的九条绑定一条都没挪位置、也没换 ph。 */
const kjEntry = fixtureStore.get("qwen2.1");
const kjAuto = autoBind(fixtureStore.graphOf("qwen2.1") ?? {}, kjEntry.kind);
eq(`T2 出厂 store 条目 qwen2.1（kind=${kjEntry.kind}）：#490 的缩放档在条目自己的 kind 上出现`, rowsOf(kjAuto).filter((r) => r.startsWith("490.")), ["490.upscale_method=>resize_algorithm", "490.keep_proportion=>resize_mode", "490.divisible_by=>resize_multiple_of"]);
eq("T2 …它存好的绑定逐条仍指向同一个 ph（R23 只追加，不重排不改写旧行）", kjEntry.bindings.map((row) => { const hit = kjAuto.find((b) => b.node === row.node && b.input === row.input); return `${row.node}.${row.input}->${hit ? hit.ph : "MISSING"}`; }), kjEntry.bindings.map((row) => `${row.node}.${row.input}->${row.ph}`));
/* minimax-h3 编辑条目里的两张 ResizeImageMaskNode 不在七 class 名单内：edit kind 上 R23 一个字都不加，
   upscale kind 上 0.9.9 的 R22（56.resize_type.megapixels ⇒ target_mp）照旧 —— 这就是「旧语义不回归」。 */
const editStoreGraph = fixtureStore.graphOf("image_minimax_h3_image_edit") ?? {};
eq("T2 出厂 minimax-h3 编辑条目：edit kind 上零枚 resize_*（ResizeImageMaskNode 归 R22，不归 R23）", phs(autoBind(editStoreGraph, "edit")).filter((ph) => ph.startsWith("resize_")), []);
eq("T2 …upscale kind 上 R22 的 target_mp 绑定原样还在", rowsOf(autoBind(editStoreGraph, "upscale")).filter((r) => r.startsWith("48.") || r.startsWith("56.")), ["56.resize_type.megapixels=>target_mp"]);

/* ---------- T3 applyBindings 的值归一化 ---------- */
const bind = (g, kind = "image") => autoBind(g, kind);
const val = (g, node, input) => g[node].inputs[input];

const k1 = clone(GRAPH); applyBindings(k1, bind(GRAPH), { resize_width: "1024", resize_height: "576" });
eq("T3 INT 输入收到 string：写成 number（ComfyUI 对 typed INT 塞 string 会静默丢图）", [val(k1, "2", "width"), val(k1, "2", "height")], [1024, 576]);
const k2 = clone(GRAPH); applyBindings(k2, bind(GRAPH), { resize_width: 1024.7 });
eq("T3 INT 输入收到小数：按该节点取整", val(k2, "2", "width"), 1025);
throwsWith("T3 INT 输入收到非数字：throw，不写进去", () => applyBindings(clone(GRAPH), bind(GRAPH), { resize_width: "abc" }), "resize_width");
throwsWith("T3 布尔不许直塞 INT 输入（true 不是一个数）", () => applyBindings(clone(GRAPH), bind(GRAPH), { resize_width: true }), "resize_width", "boolean");
throwsWith("T3 布尔进 COMBO：先字符串化再按该节点自己的枚举核对（绝不把布尔原样写进 widget）", () => applyBindings(clone(G_ES), bind(G_ES), { resize_algorithm: true }), "resize_algorithm", "lanczos");
throwsWith("T3 越界按【该节点自己的】范围拦（ImageScale 的 width 上限 16384）", () => applyBindings(clone(GRAPH), bind(GRAPH), { resize_width: 20000 }), "16384");
const k3 = clone(G_ES); applyBindings(k3, bind(G_ES), { resize_width: 20000 });
eq("T3 同一个数值在另一族里合法就放行（essentials 的 resize_width 上限是 48000）", val(k3, "2", "resize_width"), 20000);
const k4 = clone(G_BY); applyBindings(k4, bind(G_BY), { resize_scale_value: "1.5" });
eq("T3 FLOAT 输入收到 string：转 number 且不取整", val(k4, "2", "scale_by"), 1.5);
throwsWith("T3 FLOAT 越界拦（ImageScaleBy.scale_by 上限 8）", () => applyBindings(clone(G_BY), bind(G_BY), { resize_scale_value: 12 }), "8");
const k5 = clone(G_ES); applyBindings(k5, bind(G_ES), { resize_scale_value: 12 });
eq("T3 同一个系数在 essentials 里合法（0.01-16）", val(k5, "2", "rescale_factor"), 12);
const k6 = clone(KJV2(2)); applyBindings({ ...GRAPH, ...k6 }, bind({ ...GRAPH, ...KJV2(2) }), { resize_multiple_of: "32" });
eq("T3 真 INT 的整除对齐：string 归成 number", val(k6, "2", "divisible_by"), 32);
throwsWith("T3 整除对齐越界拦（KJv2 divisible_by 上限 512）", () => applyBindings({ ...GRAPH, ...KJV2(2) }, bind({ ...GRAPH, ...KJV2(2) }), { resize_multiple_of: 1024 }), "512");

/* ---------- T17 收尾：报错文案自己也要点名（lib/workflows.js 数值分支里那处 `?? input` 的 nit） ----------
   未收录的 class 上 resizeParamOfBinding 返回 null ⇒ 那一行拿到的 param 是 null。原先写的是
   `${param?.name ?? input}`，而 `input` 在那层作用域里根本不存在 ⇒ 布尔打到那种绑定行时抛的是
   ReferenceError（"input is not defined"），把「这条绑定的值类型不对」说成插件自己炸了；
   lib/runtime.js 的提交前预演会把这句话原样端给用户，所以文案必须把 #节点.输入 说全 ——
   节点输入名就在 binding 自己身上（binding.input）。 */
const WF_SRC = readFileSync(new URL("../lib/workflows.js", import.meta.url), "utf8");
has("T17 那行不再引用作用域外的 input（改用 binding?.input）", WF_SRC, '${param?.name ?? binding?.input ?? "?"}');
lacks("T17 全文件没有第二处 `${param?.name ?? input}`（同一个坑不会换个地方再犯）", WF_SRC, "${param?.name ?? input}");
const G_UNK = { "2": { class_type: "MysteryUpscaler", inputs: { width: 8, method: "auto" } } };
const bU = [{ node: "2", input: "width", ph: "resize_width" }, { node: "2", input: "method", ph: "resize_algorithm" }];
const unkBool = throwsWith("T17 未收录 class + 布尔：抛的是【类型说明】，不是 ReferenceError", () => applyBindings(clone(G_UNK), bU, { resize_width: true }), "resize_width", "not the boolean", "#2.width");
lacks("T17 …文案里没有 \"is not defined\"（那等于谎报插件崩溃）", unkBool ?? "", "is not defined");
lacks("T17 …文案里也不带 undefined 字面量（输入名取自 binding）", unkBool ?? "", "undefined");
const unkEnum = throwsWith("T17 未收录 class 的 COMBO 绑定：读不到取值表就只收非空字符串（不替用户编枚举）", () => applyBindings(clone(G_UNK), bU, { resize_algorithm: "" }), "resize_algorithm", "non-empty string");
lacks("T17 …这条同样不许是 ReferenceError", unkEnum ?? "", "is not defined");
const unkOk = clone(G_UNK);
applyBindings(unkOk, bU, { resize_width: 12.4, resize_algorithm: "auto" });
eq("T17 未收录 class 的 INT 仍按 int 取整、COMBO 原样写（降级不误伤合法值）", [unkOk["2"].inputs.width, unkOk["2"].inputs.method], [12, "auto"]);

const k7 = clone(G_LU); applyBindings(k7, bind(G_LU), { resize_multiple_of: 7 });
eq("T3 COMBO 形状的整除对齐（LayerUtility round_to_multiple）：贴到该节点合法枚举上，不直塞原始 int", val(k7, "2", "round_to_multiple"), "8");
const k8 = clone(G_LU); applyBindings(k8, bind(G_LU), { resize_multiple_of: 32 });
eq("T3 …合法档直接命中（字符串形状保留）", val(k8, "2", "round_to_multiple"), "32");
const k9 = clone(G_LU); applyBindings(k9, bind(G_LU), { resize_multiple_of: 0 });
eq("T3 0 = 不对齐 ⇒ 翻成该节点自己的 None", val(k9, "2", "round_to_multiple"), "None");

const k10 = clone(KJV2(2)); applyBindings({ ...GRAPH, ...k10 }, bind({ ...GRAPH, ...KJV2(2) }), { resize_mode: "keep_aspect" });
eq("T3 中性模式名按节点表翻回字面值：KJv2 的保持宽高比是 `resize`", val(k10, "2", "keep_proportion"), "resize");
const k11 = clone(G_WAS); applyBindings(k11, bind(G_WAS), { resize_mode: "keep_aspect" });
eq("T3 …ImageResize+ 是 `keep proportion`（跨 class 不照抄拼法）", val(k11, "2", "method"), "keep proportion");
const k12 = clone(GRAPH); applyBindings(k12, bind(GRAPH), { resize_mode: "crop" });
eq("T3 core 的 crop 档只有两值 ⇒ 中性 crop 落到 center", val(k12, "2", "crop"), "center");
throwsWith("T3 该 class 没有这一档 ⇒ throw 并把合法取值端出来（不许猜近义）", () => applyBindings(clone(GRAPH), bind(GRAPH), { resize_mode: "keep_aspect" }), "disabled", "center");
const k13 = clone(G_LU); applyBindings(k13, bind(G_LU), { resize_mode: "keep_aspect" });
eq("T3 LayerUtility 的 fit 没有 keep_aspect ⇒ 用 letterbox 这一档（中性名里没有的走原名）", val(k13, "2", "fit"), "letterbox");
const k14 = clone(KJV2(2)); applyBindings({ ...GRAPH, ...k14 }, bind({ ...GRAPH, ...KJV2(2) }), { resize_algorithm: "LANCZOS" });
eq("T3 算法名大小写不敏感，写回节点自己的拼法", val(k14, "2", "upscale_method"), "lanczos");
throwsWith("T3 算法在该 class 不存在（essentials 没有 area）⇒ throw", () => applyBindings(clone(G_ES), bind(G_ES), { resize_algorithm: "area" }), "lanczos", "bicubic");
eq("T3 别的 class 独有的算法在它这里非法 ⇒ 也拦（KJv2 才有 nvidia_rtx_vsr）", (() => { try { applyBindings(clone(GRAPH), bind(GRAPH), { resize_algorithm: "nvidia_rtx_vsr" }); return "no-throw"; } catch { return "throw"; } })(), "throw");
const k16 = clone(G_LU); applyBindings(k16, bind(G_LU), { resize_scale_side: "shortest" });
eq("T3 resize_scale_side 写进 scale_to_side", val(k16, "2", "scale_to_side"), "shortest");
throwsWith("T3 四值之外的档位拦（不许写进 COMBO）", () => applyBindings(clone(G_LU), bind(G_LU), { resize_scale_side: "diagonal" }), "longest");

const gRim = {
	1: { class_type: "LoadImage", _meta: { title: "原图" }, inputs: { image: "in.png", upload: "image" }, outputs: { 0: { type: "IMAGE", name: "IMAGE" } } },
	2: { class_type: "ResizeImageMaskNode", _meta: { title: "调整大小" }, inputs: { input: ["1", 0], resize_type: "scale by multiplier", "resize_type.multiplier": 4, scale_method: "area" }, outputs: { 0: { type: "IMAGE", name: "IMAGE" } } },
	3: { class_type: "SaveImage", _meta: { title: "保存" }, inputs: { images: ["2", 0], filename_prefix: "dsh" } },
};
const bRim = autoBind(gRim, "upscale");
eq("T4 ResizeImageMaskNode 不在七 class 名单里：只走 0.9.9 的 R22，不叠 resize_*", phs(bRim).filter((ph) => ph.startsWith("resize_")), []);
eq("T4 …它的 ph 集合仍是 image_name/target_mult（R22 语义不变）", phs(bRim).sort(), ["image_name", "target_mult"].sort());
const k17 = clone(gRim); applyBindings(k17, bRim, { target_mult: "3.14159", seed: 7 });
eq("T4 target_mult 归一化后仍是数字（0.9.9 T4 的口径不回归）", typeof val(k17, "2", "resize_type.multiplier"), "number");
eq("T4 …且值按传入生效", val(k17, "2", "resize_type.multiplier"), 3.14159);
const gSeed = {
	1: { class_type: "LoadImage", _meta: { title: "原图" }, inputs: { image: "in.png", upload: "image" }, outputs: { 0: { type: "IMAGE", name: "IMAGE" } } },
	3: { class_type: "SeedVR2VideoUpscaler", _meta: { title: "超分" }, inputs: { image: ["1", 0], resolution: 2160, max_resolution: 0, batch_size: 1 }, outputs: { 0: { type: "IMAGE", name: "IMAGE" } } },
	4: { class_type: "SaveImage", _meta: { title: "保存" }, inputs: { images: ["3", 0], filename_prefix: "dsh" } },
};
const bSeed = autoBind(gSeed, "upscale");
eq("T4 SeedVR2 家族不在缩放名单里：ph 集合仍是 image_name/target_short", phs(bSeed).sort(), ["image_name", "target_short"].sort());
const k18 = clone(gSeed); applyBindings(k18, bSeed, { target_short: "2160" });
eq("T4 target_short 归一化成 int（string 不直塞 INT 输入）", val(k18, "3", "resolution"), 2160);
/* 真夹具：0.9.9 那两条 upscale 钉的就是这一张图（verify-0.9.9-upscale-server.mjs），这里逐字复现它。 */
const gUpReal = shipped("dev/workflows/upscale/utility_seedvr2_7b_int8_upscale_image_home.json");
const bUpReal = autoBind(gUpReal, "upscale");
eq("T4 真 upscale 夹具（dev SeedVR2）：0.9.9 钉死的 ph 集合逐字不变", phs(bUpReal).sort(), ["image_name", "seed", "target_mult"].sort());
eq("T4 …R23 在这张真图上净新增零枚 resize 槽位", phs(bUpReal).filter((ph) => ph.startsWith("resize_")), []);

/* ---------- T4 未知 / 不可绑的节点不误绑 ---------- */
const bVendor = autoBind(G_VENDOR, "image");
eq("T4 外厂同族只按同名输入开口：width/height 有，algorithm/mode/side 一律不开", rowsOf(bVendor).filter((r) => r.startsWith("2.")), ["2.width=>resize_width", "2.height=>resize_height"]);
const k19 = clone(G_VENDOR);
applyBindings(k19, bVendor, { resize_algorithm: "magic", resize_mode: "keep_aspect", width: 999 });
eq("T4 没有绑定的 ph 一个字都不写（applyBindings 不会凭参数名去猜输入）", json(k19[2].inputs), json(G_VENDOR[2].inputs));
const bNeg = autoBind({ ...GRAPH, 2: { class_type: "ImageUpscaleWithModel", _meta: { title: "模型放大" }, inputs: { upscale_model: ["9", 0], image: ["1", 0] }, outputs: IMG_OUT } }, "image");
eq("T4 latent/模型/补边家族一个 resize ph 都不产生", phs(bNeg).filter((ph) => ph.startsWith("resize_")), []);

/* ---------- T5 随插件发的工作流：真图上的净新增 ---------- */
const gEditShipped = shipped("workflows/minimax-h3-edit.json");
for (const kind of ["image", "edit", "inpaint", "outpaint", "video"]) {
	const b = autoBind(gEditShipped, kind);
	ok(rowIn(b, "146", "upscale_method", "resize_algorithm"), `T5 minimax-h3 编辑图（#146 ImageScaleToTotalPixels）在 kind=${kind} 上出现 resize_algorithm 绑定`);
	eq(`T5 …且 #146 的 megapixels 在非 upscale kind 上不被抢（target_mp 只归 upscale 运行期）`, rowsOf(b).filter((r) => r.startsWith("146.megapixels")), []);
}
eq("T5 minimax-h3 编辑图在 kind=upscale 上把 #146.megapixels 复用成 target_mp", rowsOf(autoBind(gEditShipped, "upscale")).filter((r) => r.startsWith("146.")), ["146.upscale_method=>resize_algorithm", "146.megapixels=>target_mp"]);
const gT2iShipped = shipped("workflows/qwen2.1-t2i.json");
const bT2i = autoBind(gT2iShipped, "image");
eq("T5 qwen2.1 文生组图（#490 ImageResizeKJv2）净新增三枚槽位", rowsOf(bT2i).filter((r) => r.startsWith("490.")), ["490.upscale_method=>resize_algorithm", "490.keep_proportion=>resize_mode", "490.divisible_by=>resize_multiple_of"]);
eq("T5 …它的 width/height 已经连了线 ⇒ 不绑，也不许被 R10 捡去当画布尺寸", rowsOf(bT2i).filter((r) => r.startsWith("490.width") || r.startsWith("490.height")), []);
ok(rowIn(bT2i, "486", "value", "width") || rowIn(bT2i, "488", "value", "height"), "T5 …R9 的标题常量仍然供给画布 width/height（没有因为 R23 而消失）");

/* ---------- T6 与 R21 / slots 的相处 ---------- */
const bEdit = withRequiredEditSizeBindings(G_KJ, "edit", autoBind(G_KJ, "edit"));
eq("T6 R21 强制尺寸绑定不会指到缩放节点上（缩放 class 是 image-size-source）", bEdit.filter((b) => b.node === "2" && (b.ph === "width" || b.ph === "height")), []);
ok(rowIn(bEdit, "2", "width", "resize_width"), "T6 缩放节点上仍只有 resize_*（R21 不叠第二枚 width）");
eq("T6 resize_width 不会被当成画布 width 的重复绑定", phs(bEdit).filter((ph) => ph === "width").length, 1);
for (const kind of KINDS) {
	const names = slotNames(deriveSlots(G_KJ, autoBind(G_KJ, kind)));
	ok(RESIZE_PH_KIND.every((ph) => names.includes(ph)), `T6 kind=${kind}：deriveSlots/slotNames 把 resize 槽位交给面板与工具（实得 ${names.join(",")}）`);
	ok(names.filter((ph) => ph === "width").length === 1 && names.filter((ph) => ph === "height").length === 1, `T6 kind=${kind}：画布 width/height 仍各只有一枚槽，没被 resize 槽挤成两枚`);
}
has("T6 slotsLabel 把新增槽位算进「可传参数」摘要", slotsLabel(deriveSlots(G_KJ, autoBind(G_KJ, "image")), 20), "resize_mode");

console.log(`\nverify-0.9.10-resize-binding: ${pass} pass, ${fail} fail`);
if (fail > 0) process.exitCode = 1;
