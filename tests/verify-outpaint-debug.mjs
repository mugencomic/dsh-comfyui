#!/usr/bin/env node
/* verify-outpaint-debug.mjs — 0.9.1 t2（任务卡 t2 验收①②③④⑥）：comfy_outpaint 的 debug 步骤预览。
   设计口径来自 docs/0.9.1-outpaint-recon.md §6（注入点 + 采集 + 回执）与 §11 的两处偏离说明：
     · 探针的判定标记用 properties.dshDebugStep，**不复用** properties.dshTempSink（verify-temp-sink-rewrite.mjs 钉住的那条通道）；
     · 步骤图【进】files / artifacts（验收③「以产物交付（与普通产物同机制）」优先于 recon §6.3 的「不进 files」），
       但【不进】countOutputs / imageCount / previewDropped 那套计数 —— 否则 debug 会被当成抽数、
       还会把零交付分支从「抛错」翻成「全预览丢弃」那条 note。
   这里覆盖：① 参数归一 + debug 绝不进 run body；② 注入点（节点 id、标记、MaskToImage 链、缺件时跳过）
   + debug 关闭时与 0.9.0 逐节点等价；③ 采集隔离（计数不受影响）+ 落盘目录 + 文件名带步骤与抽数
   + 回执「步骤名 → 节点 id → 文件」；④ 与 R1 修复的衔接（②④ 两步同尺寸 ⇔ 裁剪框==画布）；
   ⑥ 描述同步、不新增依赖。纯 node:assert/strict，无新依赖、不联网、不碰真 ComfyUI。 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = {
	outpaint: readFileSync(join(HERE, "..", "lib", "outpaint.js"), "utf8"),
	runtime: readFileSync(join(HERE, "..", "lib", "runtime.js"), "utf8"),
	index: readFileSync(join(HERE, "..", "index.js"), "utf8"),
	routes: readFileSync(join(HERE, "..", "lib", "routes", "outpaint.js"), "utf8"),
	debugSuite: readFileSync(join(HERE, "verify-outpaint-debug.mjs"), "utf8"),
};
const fixtureGraph = () => JSON.parse(readFileSync(join(HERE, "fixtures", "outpaint-goohai-real.json"), "utf8"));

const op = await import("../lib/outpaint.js");
const rt = await import("../lib/runtime.js");

let pass = 0;
let fail = 0;
const failures = [];
function check(ok, name, detail) {
	if (ok) { pass += 1; return; }
	fail += 1;
	failures.push(`FAILED: ${name}${detail === undefined ? "" : ` | ${String(detail).slice(0, 300)}`}`);
}
function eq(actual, expected, name) {
	let okv = false;
	try { assert.deepStrictEqual(actual, expected); okv = true; } catch { /* below */ }
	check(okv, name, okv ? undefined : `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
}
function has(haystack, needle, name) {
	check(haystack.includes(needle), name, `未命中 ${JSON.stringify(needle).slice(0, 240)}`);
}
function countOf(haystack, needle, name, want) {
	let n = 0;
	let i = 0;
	while ((i = haystack.indexOf(needle, i)) !== -1) { n += 1; i += needle.length; }
	check(n === want, name, `实际 ${n} 次，期望 ${want} 次（${needle.slice(0, 90)}）`);
}

const PIN = 'oneOf: [{ type: "boolean" }, { type: "string", enum: OUTPAINT_FLAG_STRING_WORDS }]';

/* ── A. 参数声明 + 归一 + 绝不进 run body（验收①）──────────────────────── */
{
// 0.9.6 需求②：comfy_inpaint 的 preview / strict 两个开关也走同一形状（+2 = 6）。
// 这条闸钉的是「同一种旗标只写一种形状、enum 不各写一份」，新增工具复用它正是这条闸要的结果。
countOf(SRC.index, PIN, "comfy_outpaint 四个布尔开关（preview / translated / strict / debug）+ comfy_inpaint 两个（preview / strict）共用同一形状：恰一个 oneOf，不与 type 并存，enum 不并列", 6);
	has(SRC.index, 'const debugFlag = outpaintFlag(args.debug, "debug");', "index.js：debug 走 outpaintFlag 归一（与 preview 同族写法）");
	has(SRC.index, "const flagNotes = [previewFlag, trFlag, stFlag, debugFlag]", "index.js：debug 的拼写 note 与 preview 同一套上收（拼不出不猜、也不静默当 false）");
	has(SRC.index, "outpaintDebug: debugFlag.value === true,", "index.js：debug 以 runComfyUI 的【配置键】下去（不是 params 成员）");
	{
		const callStart = SRC.index.indexOf("const result = await runComfyUI(");
		const paramsBlock = SRC.index.slice(callStart, SRC.index.indexOf("outpaintEntryNames", callStart));
		check(callStart > 0 && !/\bdebug\b/.test(paramsBlock), "index.js 的 runComfyUI params 里没有 debug 键（每个 params 键都可能变成占位符）", paramsBlock.slice(-300));
	}
	check(!op.OUTPAINT_RUN_FIELDS.includes("debug") && !op.OUTPAINT_RUN_FIELDS.includes("preview"),
		"OUTPAINT_RUN_FIELDS 白名单不含 debug / preview（卡片直 POST 的字段口径不变）", op.OUTPAINT_RUN_FIELDS);
	eq(op.OUTPAINT_RUN_FIELDS.filter((k) => /debug/i.test(k)), [], "OUTPAINT_RUN_FIELDS 里没有任何 debug 变体");
	{
		const body = {
			sessionId: "sess-verify-debug", workflow: "goohai-qwen-image-edit-2512-outpaint",
			image: "a.png", mode: "pixels", padsPx: { left: 0, right: 0, top: 0, bottom: 160 },
			prompt: "p", debug: true,
		};
		const v = op.validateOutpaintRunBody(body);
		has(v?.error ?? "", "未知字段", "卡片直 POST 带 debug ⇒ 仍按未知字段拒（debug 不是执行参数）");
		has(v?.error ?? "", "debug", "那条 400 点名 debug");
	}
	{
		// 切到 payload 之前为止：payload 那一段本来就带 debug 字段（它是读侧，不是入口白名单）。
		// 注意 payload 未必带 export 前缀 —— 用函数名定位，别把 indexOf 的 -1 当成边界。
		const pStart = SRC.routes.search(/function\s+outpaintRunPayload\(/);
		check(pStart > 0, "能定位 lib/routes/outpaint.js 的 outpaintRunPayload（下面那条白名单断言的右边界）");
		const whitelist = SRC.routes.slice(SRC.routes.indexOf("export function outpaintRunParams("), pStart);
		check(whitelist.length > 200, "白名单那段切到了内容（不是空切片糊弄断言）");
		check(!/\bdebug\b/.test(whitelist), "lib/routes/outpaint.js 的 outpaintRunParams 白名单里没有 debug（卡片改 bodies 也带不进 debug）");
	}
	/* 归一表：与 preview 同族，逐字同一份词表 */
	const t = (v) => op.outpaintFlag(v, "debug");
	eq(t(undefined), { value: false, known: true, note: null }, "缺省 = false（known，无 note）");
	eq(t(false), { value: false, known: true, note: null }, "false");
	eq(t(true), { value: true, known: true, note: null }, "true");
	for (const w of op.OUTPAINT_FLAG_TRUE_WORDS) check(t(w).value === true, `拼写 "${w}" ⇒ true`);
	for (const w of op.OUTPAINT_FLAG_FALSE_WORDS) check(t(w).value === false && t(w).known === true, `拼写 "${w}" ⇒ false（known）`);
	{
		const bad = t("maybe");
		eq([bad.value, bad.known], [false, false], "拼不出（maybe）⇒ 按 false，但 known=false");
		has(bad.note ?? "", "debug", "note 点名字段 debug");
		has(bad.note ?? "", "只认 true/false", "note 说的是拼写问题（不是「我拒绝执行」）");
		has(bad.note ?? "", "没有替你猜", "note 明说这次按 false，不替用户猜一个");
		// 四个开关共用这一句 hint（句里不点名某个开关，所以只钉共用口径）
		check(op.OUTPAINT_FLAG_WORDS_HINT.includes("按 false 处理"), "hint 写了表外拼写按 false 处理（debug 走同一句）");
		check(SRC.index.includes('outpaintFlag(args.debug, "debug")') && SRC.index.includes("debugFlag"), "index.js 把 debug 也过同一个归一函数");
	}
	check(op.OUTPAINT_FLAG_STRING_WORDS.includes("Yes") && op.OUTPAINT_FLAG_STRING_WORDS.includes("off"), "拼写枚举与 preview 共用同一份（同族）");
	check(SRC.index.includes("flagNotes"), "flagNotes 那组仍是一处汇总（debug 加进去，不是另起一处）");
}

/* ── B. 注入点：节点 id、标记、MaskToImage 链、缺件跳过（验收②）────────── */
const singleGeo = op.resolveOutpaintGeometry({
	mode: "pixels", padsPx: { left: 0, right: 0, top: 0, bottom: 160 },
	sourceWidth: 2048, sourceHeight: 2048, scale: 0.5,
}).geometry;

function planned(geo = singleGeo, opts = {}) {
	const graph = fixtureGraph();
	const kit = op.detectOutpaintKit(graph);
	const plan = op.planOutpaintGraph(graph, kit, geo, {
		keepKit: opts.keepKit !== false,
		padColor: op.PAD_COLOR ?? "#808080",
		maskRef: opts.maskRef,
	});
	return { graph, kit, plan };
}

const PROBE_IDS = [
	"dsh_dbg_board", "dsh_dbg_crop", "dsh_dbg_dec",
	"dsh_dbg_mask_board", "dsh_dbg_mask_board_m2i",
	"dsh_dbg_mask_crop", "dsh_dbg_mask_crop_m2i",
	"dsh_dbg_out", "dsh_dbg_ref", "dsh_dbg_src",
].sort();
{
	const base = planned();
	check(Object.keys(base.graph).every((id) => !id.startsWith(op.OUTPAINT_DEBUG_ID_PREFIX)),
		"debug 关着（缺省路径）时图里没有任何 dsh_dbg_ 节点（计划层自己不插）");

	const a = planned();
	const debug = op.injectOutpaintDebugPreviews(a.graph, a.kit);
	eq(Object.keys(a.graph).filter((id) => id.startsWith(op.OUTPAINT_DEBUG_ID_PREFIX)).sort(), PROBE_IDS.slice(),
		"debug=true：探针 id 集合逐节点确定（8 步 + 两枚 MaskToImage，名字带步骤）");
	eq(debug.steps.map((s) => s.key), ["source", "board", "boardMask", "crop", "cropMask", "modelRef", "decoded", "restored"],
		"八步按 recon §6.2 的顺序齐全");
	eq(debug.skipped, [], "这份夹具八个角色都在 ⇒ 没有步骤被跳过");
	eq(debug.probes.map((p) => p.probe).sort(), ["board", "crop", "dec", "mask_board", "mask_crop", "out", "ref", "src"],
		"8 枚预览探针（probes 只列 PreviewImage，MaskToImage 是它们的上游）");
	eq(debug.injected.length, 10, "injected = 10 个新增节点（8 枚 PreviewImage + 2 枚 MaskToImage）");
	eq(debug.injected.slice().sort(), PROBE_IDS.slice().sort(), "injected 就是新增的探针 id 全集");
	/* properties.dshDebugStep 存的是【步骤 key】（不是 id 后缀）—— 落盘文件名、回执步骤名都从它反查 */
	const STEP_OF_PROBE_ID = {
		dsh_dbg_src: "source",
		dsh_dbg_board: "board",
		dsh_dbg_mask_board: "boardMask",
		dsh_dbg_mask_board_m2i: "boardMask",
		dsh_dbg_crop: "crop",
		dsh_dbg_mask_crop: "cropMask",
		dsh_dbg_mask_crop_m2i: "cropMask",
		dsh_dbg_ref: "modelRef",
		dsh_dbg_dec: "decoded",
		dsh_dbg_out: "restored",
	};
	for (const id of PROBE_IDS) {
		const n = a.graph[id];
		check(n !== undefined, `探针节点 ${id} 存在`);
		eq(n?.properties?.[op.OUTPAINT_DEBUG_STEP_PROPERTY], STEP_OF_PROBE_ID[id],
			`${id} 的 properties.${op.OUTPAINT_DEBUG_STEP_PROPERTY} 标着步骤 key（采集层只认这个标记）`);
		has(n?._meta?.title ?? "", op.OUTPAINT_DEBUG_TITLE_PREFIX, `${id} 的 _meta.title 带插件前缀（ComfyUI 里认得出是插件插的）`);
		has(n?._meta?.title ?? "", `${op.OUTPAINT_DEBUG_TITLE_STEP}${STEP_OF_PROBE_ID[id]}`, `${id} 的标题里也带 step:<key>（图里肉眼可辨）`);
		check(n?.properties?.dshTempSink === undefined, `${id} 没有 properties.dshTempSink（不复用 0.8.5 BUG2 那条豁免通道）`);
	}
	for (const id of ["dsh_dbg_src", "dsh_dbg_board", "dsh_dbg_crop", "dsh_dbg_mask_board", "dsh_dbg_mask_crop", "dsh_dbg_ref", "dsh_dbg_dec", "dsh_dbg_out"]) {
		eq(a.graph[id]?.class_type, op.OUTPAINT_DEBUG_PREVIEW_CLASS, `${id} 是 ${op.OUTPAINT_DEBUG_PREVIEW_CLASS}（走 ComfyUI temp 目录，不是 SaveImage 那种正式产物）`);
	}
	for (const id of ["dsh_dbg_mask_board_m2i", "dsh_dbg_mask_crop_m2i"]) {
		eq(a.graph[id]?.class_type, op.OUTPAINT_DEBUG_MASK_CLASS, `${id} 是 ${op.OUTPAINT_DEBUG_MASK_CLASS}（MASK→IMAGE，画板/裁剪遮罩才能出图）`);
	}
	eq(a.graph.dsh_dbg_mask_board.inputs.images, ["dsh_dbg_mask_board_m2i", 0], "画板遮罩那步：预览吃的是 MaskToImage 的输出");
	eq(a.graph.dsh_dbg_mask_board_m2i.inputs.mask, ["49", 1], "画板遮罩的源头 = 画板 49 的遮罩输出");
	eq(a.graph.dsh_dbg_mask_crop_m2i.inputs.mask, ["24", 2], "裁剪框遮罩的源头 = 裁剪节点 24 的输出 2（GH_MaskCropV2 RETURN_TYPES=(SEAM,IMAGE,MASK)）");
	eq(a.graph.dsh_dbg_src.inputs.images, ["5", 0], "① 原图输入：有插件改过的缩放节点时探它的输出（画板吃进去的就是这张）");
	eq(a.graph.dsh_dbg_board.inputs.images, ["49", 0], "② 画板输出：画板 49 的图像输出");
	eq(a.graph.dsh_dbg_crop.inputs.images, ["24", 1], "④ 裁剪框图像：裁剪节点 24 的 IMAGE 输出（模型真正看到的）");
	eq(a.graph.dsh_dbg_ref.inputs.images, ["5", 0], "⑥ 模型参考图：编码器 image_01 的上游（真机是 5[0]）");
	eq(a.graph.dsh_dbg_dec.inputs.images, ["21", 0], "⑦ VAE 解码：恢复节点「裁剪图像」的上游 producer（真机 21=VAEDecode）");
	eq(a.graph.dsh_dbg_out.inputs.images, ["25", 0], "⑧ 恢复后：恢复节点 25 的图像输出");
	has(debug.latentLine ?? "", "是连线", "⑨ latent 那行点明「widget 写不进去、尺寸由连线决定」（recon §4 R2）");
	has(debug.latentLine ?? "", "5", "⑨ latent 那行给出上游节点号");
	eq(debug.steps.every((s) => s.label && s.source), true, "每一步都带中文步骤名 + 来源描述（回执要按「步骤名 → 节点 id → 文件」列）");

	/* 幂等：跑两次不重复插、也不把标记丢掉（structuredClone 之前只插一次是运行时的约束，这里防注入层自己重复） */
	const again = op.injectOutpaintDebugPreviews(a.graph, a.kit);
	eq(Object.keys(a.graph).filter((id) => id.startsWith(op.OUTPAINT_DEBUG_ID_PREFIX)).sort(), PROBE_IDS.slice(),
		"再调一次不重复插探针（id 复用，不产生 -2/-3 变体）");
	eq(again.injected.slice().sort(), PROBE_IDS.slice().sort(), "第二次的 injected 仍是同一集合（标记刷新，不是新节点）");
}
{
	/* 缺件时按步骤跳过，而不是让整次扩图失败 */
	const g = fixtureGraph();
	g["24"].class_type = "SomeOtherCropNode"; // 角色还在（CROP_RE 认不出 ⇒ cropId=null）
	const kit = op.detectOutpaintKit(g);
	const debug = op.injectOutpaintDebugPreviews(g, kit);
	check(debug.steps.every((s) => s.key !== "crop" && s.key !== "cropMask"), "认不出的裁剪节点 ⇒ ④⑤ 两步不插（不给错名探针）");
	check(debug.skipped.some((s) => s.key === "crop"), "跳过的步骤带着 key（回执要写「跳过的步骤：…」）");
	check(Object.keys(g).every((id) => !id.startsWith(op.OUTPAINT_DEBUG_ID_PREFIX) || !id.includes("crop")), "④⑤ 没有留下半截探针节点");
}
{
	const kit = op.detectOutpaintKit({});
	const debug = op.injectOutpaintDebugPreviews({}, kit);
	eq(debug.steps, [], "空工作流：一枚探针都插不上（角色全无）");
	eq(debug.skipped.map((s) => s.key).sort(), ["board", "boardMask", "crop", "cropMask", "decoded", "modelRef", "restored", "source"].slice().sort(),
		"八个步骤全进 skipped（debug 失败只减不炸，422/500 语义不动）");
	check(debug.skipped.every((s) => typeof s.reason === "string" && s.reason !== ""), "每条跳过都有人话理由");
}
{
	/* 只有画板角色缺失（摘掉画板节点）⇒ ②③ 跳过，其余步骤照常插 */
	{
		const g = fixtureGraph();
		delete g["49"];
		const kit = op.detectOutpaintKit(g);
		eq(kit.boardId, null, "摘掉画板节点后 detectOutpaintKit 的 boardId = null");
		const debug = op.injectOutpaintDebugPreviews(g, kit);
		eq(debug.skipped.map((s) => s.key).sort(), ["board", "boardMask"], "画板缺失 ⇒ ②③ 跳过（理由各自写清）");
		check(Object.keys(g).includes("dsh_dbg_crop") && Object.keys(g).includes("dsh_dbg_src") && Object.keys(g).includes("dsh_dbg_out"),
			"①④⑧ 仍插上（一步缺件不牵连别的步骤 —— 探针按各自的上游连线独立取源）");
		check(debug.skipped.every((s) => typeof s.reason === "string" && s.reason !== ""), "每条跳过都有人话理由");
	}
	/* 画板在、只是插件没接客户端蒙版 ⇒ ③ 照插（画板自己的遮罩输出仍然值得看），不算跳过 */
	{
		const g = fixtureGraph();
		delete g["49"].inputs["遮罩"];
		const kit = op.detectOutpaintKit(g);
		const debug = op.injectOutpaintDebugPreviews(g, kit);
		check(debug.steps.some((s) => s.key === "boardMask"), "画板自带遮罩输出 ⇒ ③ 仍插（探针取的是画板输出 1，不依赖插件那枚 LoadImage）");
	}
}

/* ── C. debug 关闭 = 与 0.9.0 逐节点等价；debug=true 剥掉探针后也等价（验收②）── */
for (const shape of [
	{ name: "单边（R1 发病形态）", geo: singleGeo, opts: {} },
	{ name: "四边按比例（recon 对照组）", geo: op.resolveOutpaintGeometry({ mode: "ratio", ratio: "4:5", mp: 2, sourceWidth: 1000, sourceHeight: 800 }).geometry, opts: {} },
	{ name: "客户端蒙版（cover 模式）", geo: singleGeo, opts: { maskRef: "mask-upload.png" } },
	{ name: "keepKit=false（R6）", geo: singleGeo, opts: { keepKit: false } },
]) {
	const off = planned(shape.geo, shape.opts);
	const on = planned(shape.geo, shape.opts);
	const debug = op.injectOutpaintDebugPreviews(on.graph, on.kit);
	const stripped = Object.fromEntries(Object.entries(on.graph).filter(([id]) => !id.startsWith(op.OUTPAINT_DEBUG_ID_PREFIX)));
	eq(stripped, off.graph, `${shape.name}：debug=true 剥掉 dsh_dbg_ 探针后，与 debug=false 的提交图【逐节点逐字段】一致`);
	check(debug.injected.length > 0, `${shape.name}：debug=true 至少插上一枚探针`);
	/* 探针只读不改：被探的生产者节点一个字段都没被动 */
	for (const id of ["49", "24", "25", "5", "7", "21"]) {
		eq(on.graph[id], off.graph[id], `${shape.name}：被探节点 ${id} 本身没被 debug 改过任何字段`);
	}
}

/* ── D. 采集隔离 + 落盘（验收③④的运行时半边）────────────────────────── */
{
	const p = planned();
	op.injectOutpaintDebugPreviews(p.graph, p.kit);
	p.graph.dsh_dbg_author = { class_type: "PreviewImage", inputs: { images: ["5", 0] } }; // 作者自己的 PreviewImage：仍按 0.9.0 丢掉
	const img = (filename) => ({ filename, subfolder: "", type: "output" });
	const entry = {
		outputs: {
			"74": { images: [img("out_0001_.png")] },
			dsh_dbg_src: { images: [img("12_1_.png")] },
			dsh_dbg_crop: { images: [img("12_2_.png")] },
			dsh_dbg_mask_board: { images: [img("12_3_.png")] },
			dsh_dbg_author: { images: [img("author_preview_.png")] },
		},
	};
	const wanted = ["images", "audios"];
	const withDebug = rt.collectOutputs(entry, { want: wanted, graph: p.graph, debugNodeIds: rt.outpaintDebugNodeIdsFromGraph(p.graph) });
	eq(withDebug.images.map((i) => i.filename), ["out_0001_.png"], "正式产物通道里只有真产物：debug 步骤图不混进 images");
	eq(rt.countOutputs(withDebug), 1, "countOutputs 仍是 1 ⇒ debug 不会被当成抽数（3 抽仍报 3、零交付判定不被顶起来）");
	eq(rt.rawOutputsCountOf(withDebug), 2, "rawCount = 真产物 1 + 作者自己的 Preview 1：debug 探针不计入（它不是这次跑图的产出，也就不会给 all-preview 那条 note 添数字）");
	eq(rt.outpaintDebugImagesOf(withDebug).map((i) => [i.step ?? null, i.nodeId, i.filename]),
		[[null, "dsh_dbg_src", "12_1_.png"], [null, "dsh_dbg_crop", "12_2_.png"], [null, "dsh_dbg_mask_board", "12_3_.png"]],
		"debug 步骤图在单独通道里（带 nodeId，落盘时按 properties 反查步骤名）");
	eq(Object.keys(withDebug).sort(), ["audios", "images"], "found 上没有 debug 的具名通道（DEBUG_IMAGES 是 Symbol，Object.values/countOutputs 看不见它）");

	const withoutDebug = rt.collectOutputs(entry, { want: wanted, graph: p.graph });
	eq(withoutDebug.images.map((i) => i.filename), ["out_0001_.png"], "没传 debugNodeIds 时探针按普通 Preview 丢掉（绝不会误落盘）");
	eq(rt.rawOutputsCountOf(withoutDebug), 5, "那条路径下探针计入 previewDropped（1 真产物 + 1 作者 Preview + 3 枚探针预览），所以旧口径的 note 仍然说得出话");
	eq(rt.outpaintDebugImagesOf(withoutDebug), [], "没传 debugNodeIds ⇒ 单独通道是空数组（旧调用方的行为逐字不变）");

	const onlyProbes = rt.collectOutputs({ outputs: { dsh_dbg_src: { images: [img("x_.png")] }, dsh_dbg_crop: { images: [img("y_.png")] } } },
		{ want: wanted, graph: p.graph, debugNodeIds: rt.outpaintDebugNodeIdsFromGraph(p.graph) });
	eq([rt.countOutputs(onlyProbes), rt.rawOutputsCountOf(onlyProbes)], [0, 0],
		"只有 debug 步骤图时计数为 0 ⇒ 仍走「工作流零产出 ⇒ 抛错」那条分支，不会被 debug 伪装成交付（recon §6.3 第 2 条）");
	eq(rt.outpaintDebugImagesOf(onlyProbes).length, 2, "虽然计数为 0，步骤图本身还是收着（排查时正要看它）");
	eq(rt.previewNodeIdsFromGraph(p.graph).has("dsh_dbg_src"), true, "探针同时也在 preview 丢弃集里 ⇒ 任何一条调用路径都不会把它们当产物（双保险）");
	eq(rt.previewNodeIdsFromGraph(p.graph).has("74"), false, "非 Preview 节点不受影响（真产物照收）");
}
{
	has(SRC.runtime, "const debugImages = outpaintDebugImagesOf(found) ?? [];", "submitAndTrack：debug 步骤图单独取（不进 found 的具名通道）");
	has(SRC.runtime, "const debugDir = join(dirname(outDir), OUTPAINT_DEBUG_SUBDIR);", "落盘目录 = tmp/<sid>/outpaint-debug（与正式产物同级，在 isManaged 根内 ⇒ 卡片 /comfyui/assets/raw 读得到）");
	eq(rt.OUTPAINT_DEBUG_SUBDIR, "outpaint-debug", "debug 子目录名固定（画廊/卡片按它分组）");
	has(SRC.runtime, "const attemptTag = attempt !== null && attempt.total > 1 ? `-a${attempt.index}` : \"\";",
		"多张/两阶段时文件名带抽数序号（count>1 不互相覆盖）");
	has(SRC.runtime, "saveUnique(debugDir, `dshdbg-${stepKey}${attemptTag}-${stem}${ext}`, bytes)",
		"debug 文件名带步骤 key + 原文件名，再走 saveUnique 兜一层唯一性");
	has(SRC.runtime, "files.push(savedPath);", "debug 产物进 files（回执 Saved: 列得出来）");
	has(SRC.runtime, 'artifacts.push({ path: savedPath, kind: "image", nodeId: item.nodeId, debugStep: stepKey });',
		"debug 产物进 artifacts（画廊/托盘按普通产物机制交付，带 debugStep 标注）");
	/* 交付机制 = files + artifacts + writeArtifactSidecars + bus.finish 那次带完整 files 的发布（下面 :312 那处排序就是钉这个）。
	   刻意**不在**步骤图落地循环里再调一次 publishLandedFiles：那处调用点数是 F-33「四类产图每条落地循环即时发布」的纪律
	   （tests/verify-retry-route.mjs:460 钉成 4），步骤图来自 history（跑完才一次性到达），上面四条循环刚发过本抽产物，
	   紧接着 bus.finish 又带完整 files —— 中途多发一次没有增量，也不该把那条四类产图的钉改成五类。 */
	{
		const blk = SRC.runtime.slice(SRC.runtime.indexOf("const debugImages = outpaintDebugImagesOf(found)"), SRC.runtime.indexOf("bus.finish(busJob.id, { state: \"done\""));
		eq(blk.includes("publishLandedFiles("), false, "debug 落地循环不新增第五处 publishLandedFiles（四类产图的 F-33 计数钉保持原样）");
		check(blk.length > 400, "上面那段切分确实覆盖了整个 debug 落地循环（不是切出空串导致的假通过）");
	}
	has(SRC.runtime, "debugFiles.push({ step: stepKey, label, nodeId: item.nodeId, path: null,",
		"单张步骤图取回失败只记一行 note（探针是观测件，不让整次扩图失败）");
	has(SRC.runtime, "debugNodeIds: outpaintDebugNodeIdsFromGraph(graph)", "正式跑图那处调用把探针 id 集传进采集层");
	{
		const seg = SRC.runtime.slice(SRC.runtime.indexOf("async function submitAndTrack("), SRC.runtime.indexOf("async function saveUnique("));
		const di = seg.indexOf("const debugImages = outpaintDebugImagesOf(found)");
		const bf = seg.indexOf("bus.finish(busJob.id, { state: \"done\"");
		check(di > 0 && bf > di, "debug 落盘排在 bus.finish 之前（发布收到的是含 debug 的 files）");
		check(seg.indexOf("if (countOutputs(found) === 0) {") < di, "零交付判定排在 debug 之前（debug 救不了零产出，也不会提前返回）");
	}
	has(SRC.runtime, "const step = node?.properties?.[OUTPAINT_DEBUG_STEP_PROPERTY];", "探针判定读 properties.dshDebugStep（不是 dshTempSink）");
	has(SRC.runtime, "node?.class_type === OUTPAINT_DEBUG_PREVIEW_CLASS", "探针判定用注入器那枚精确类名，不借 /^Preview/i 族正则（口径更紧：作者图里任意 Preview* 就算带上这个 property 也不会被当步骤图投递）");
	eq((SRC.runtime.match(/PREVIEW_CLASS_RE/g) ?? []).length, 2, "lib/runtime.js 里那条族正则仍只有声明 + previewNodeIdsFromGraph 两处：t2 没有添第二套 Preview 判定（0.6.0 的双计纪律不回退）");
	eq(rt.outpaintDebugNodeIdsFromGraph({ "1": { class_type: "PreviewImage", inputs: {}, properties: { dshDebugStep: "crop" } }, "2": { class_type: "PreviewImage", inputs: {}, properties: { dshTempSink: true } }, "3": { class_type: "KSampler", inputs: {}, properties: { dshDebugStep: "crop" } }, "4": { class_type: "PreviewImage", inputs: {}, properties: { dshDebugStep: "" } }, "5": { class_type: "PreviewAnything", inputs: {}, properties: { dshDebugStep: "crop" } } }).size, 1,
		"id 集只认「带非空步骤标记 + 就是 PreviewImage」的节点：作者 Preview（哪怕带 dshTempSink）、非探针类、同名族里的别的 Preview* 类、空标记都不算");
	eq(rt.outpaintDebugNodeIdsFromGraph(null).size, 0, "没有图 ⇒ 空集合（不是 undefined）");
	countOf(SRC.runtime, "properties?.dshTempSink", "dshTempSink 在 lib/runtime.js 里仍只有 previewNodeIdsFromGraph 一处判定（两条通道互不串）", 1);
	/* 交付链路自查（t2 补）：探针必须**活着**过提交前的三道图处理，否则步骤图根本落不了盘。
	   · rewriteSavePaths 只改 Save 类节点与 filename_prefix ⇒ 探针（PreviewImage / MaskToImage）不在射程；
	   · rewriteSinksForTempDelivery（lib/workflows.js:2058）对 /^Preview/i 直接 continue ⇒ 探针不会被
	     0.8.5 那条 temp-sink 改写成带 dshTempSink 的投递汇点（那样会被 previewNodeIdsFromGraph 放行成
	     正式产物，跟 debug 通道重复计数）；
	   · dropUnneededOpaqueNodes 的候选只有「没有 class_type 的 opaque 节点」⇒ 带类名的探针不会被丢。 */
	{
		const wf = await import("../lib/workflows.js");
		const p2 = planned();
		const d2 = op.injectOutpaintDebugPreviews(p2.graph, p2.kit);
		check(d2.injected.length >= 10, "这一步先确认真的插上了探针（否则下面的存活断言是空过的）");
		wf.rewriteSavePaths(p2.graph);
		wf.rewriteSinksForTempDelivery(p2.graph);
		const kept = rt.dropUnneededOpaqueNodes(p2.graph);
		for (const id of d2.injected) {
			check(Object.hasOwn(p2.graph, id), `探针 ${id} 活过 rewriteSavePaths + temp-sink 改写 + opaque 清理`);
			eq(p2.graph[id]?.properties?.dshTempSink, undefined, `探针 ${id} 没有被 temp-sink 改写成投递汇点（不会与 debug 通道重复计数）`);
		}
		eq(kept.dropped.filter((id) => d2.injected.includes(id)), [], "opaque 清理没有丢掉任何一枚探针（它们带 class_type，不在 opaque 候选里）");
	}
}

/* ── E. 回执：步骤名 → 节点 id → 文件（验收③）──────────────────────── */
{
	const p = planned();
	const debug = op.injectOutpaintDebugPreviews(p.graph, p.kit);
	const files = debug.steps.map((s, i) => ({
		step: s.key,
		label: s.label,
		nodeId: debug.probes.find((pr) => pr.step === s.key && !String(pr.node).endsWith("_m2i"))?.node ?? null,
		path: `C:\\tmp\\sess\\outpaint-debug\\dshdbg-${s.key}-a1-${10 + i}_.png`,
		...(i === 0 ? { attempt: 1, attemptTotal: 3 } : {}),
	}));
	const note = rt.outpaintDebugReceiptNote(debug, files);
	check(note.split("\n").length === 1, "回执是一行（多行会被 index.js 的 prose 折叠，且客户端会把换行当结构）");
	check(!note.includes("/") && !note.includes("\\"), "回执正文不含路径分隔符（客户端 parseSavedPaths 会把 prose 里的路径当伪产物；精确路径走 files 的 Saved: 行）", note.slice(0, 200));
	has(note, "debug 8 张步骤图", "回执开头报步骤图张数");
	for (const s of debug.steps) {
		has(note, `${s.label} → 节点 ${files.find((f) => f.step === s.key)?.nodeId} → dshdbg-${s.key}`, `回执按「步骤名 → 节点 id → 文件」列（${s.key}）`);
	}
	has(note, "⑨ latent", "末尾带 latent 那行（第 9 步不是图，recon §6.2）");
	eq(note.split(" | ").length, 1 + 8 + 1, "开头张数 + 八步 + latent 那行 = 10 段，没有多余段");
	{
		const half = rt.outpaintDebugReceiptNote(
			{ ...debug, skipped: [{ key: "cropMask", label: "⑤ 裁剪框遮罩（重绘区）", reason: "这份工作流里没有裁剪节点" }] },
			files.filter((f) => f.step !== "cropMask").map((f) => ({ ...f, path: null, note: "这一步的中间图取回来失败：404" })),
		);
		has(half, "跳过 ⑤ 裁剪框遮罩（重绘区）（这份工作流里没有裁剪节点）", "跳过的步骤写进回执（为什么少一步要说清）");
		has(half, "取回来失败", "落盘失败的步骤也留在回执里（不静默）");
		has(half, "debug 7 张步骤图", "张数按实际落盘条目算");
		has(half, "无落盘", "步骤在表里没有对应落盘条目时明写「无落盘」，不静默");
		eq(half.split(" | ").length, 1 + 8 + 1 + 1, "开头 + 八步 + 跳过 + latent = 11 段");
	}
	eq(op.outpaintDebugLabelOf("crop"), "④ 裁剪框图像（模型真正看到的）", "步骤 key → 中文步骤名可由导出函数反查（文件名与回执同一份表）");
	eq(op.outpaintDebugLabelOf("nope"), null, "未知步骤 key ⇒ null（调用方自己兜着写 id）");
	eq(rt.outpaintDebugReceiptNote(null, []), "", "debug 没跑（零步骤零落盘）⇒ 空串，调用方按空串省掉这个字段");
	check(rt.outpaintDebugReceiptNote(null, files).includes("步骤 source → 节点 dsh_dbg_src → dshdbg-source"), "步骤表缺位但落盘条目在场 ⇒ 按落盘条目自己报出来（步骤表外也不静默）");
	eq(rt.outpaintDebugReceiptNote({ steps: [], skipped: [], latentLine: null }, []), "", "零步骤零落盘 ⇒ 空串（不给回执添一行废话）");
}

/* ── F. debug 与 R1 修复的衔接（②④ 同尺寸 ⇔ 裁剪框==画布）（验收④）────── */
{
	/* 这条把「debug 表怎么看」钉成一个可判定的事实：修好之后 ② 与 ④ 同尺寸；
	   按 0.9.0 的钉 1.0 跑，④ 只有 1024×160 那条灰带（放大 ~7.4 倍喂模型）——正是用户看到的拼合感。 */
	const p = planned();
	const debug = op.injectOutpaintDebugPreviews(p.graph, p.kit);
	eq(debug.skipped, [], "单边形态下八步齐全（排查不缺件）");
	const cf = p.plan.cropFactor;
	eq([cf.cropBox.width, cf.cropBox.height], [1024, 1184],
		"修好之后裁剪框 == 目标画布 ⇒ debug 表里 ② 与 ④ 同尺寸（读表规则的可断言形态）");
	eq([cf.cropBox.width, cf.cropBox.height], [singleGeo.canvas.width, singleGeo.canvas.height], "裁剪框与画布同尺寸（不是「按画布推算」的巧合，是两边对得上）");
	eq([cf.bboxWidth, cf.bboxHeight], [1024, 160], "遮罩 bbox 仍只有那条 160px 的带（R1 的发病条件本身没变，变的是系数）");
	const gh = (f) => Math.trunc(cf.shortSide * (f - 1));
	const legacyBox = {
		x: Math.max(0, cf.bbox.minX - gh(1)),
		y: Math.max(0, cf.bbox.minY - gh(1)),
		right: Math.min(1024 - 1, cf.bbox.maxX + gh(1)),
		bottom: Math.min(1184 - 1, cf.bbox.maxY + gh(1)),
	};
	eq([legacyBox.right - legacyBox.x + 1, legacyBox.bottom - legacyBox.y + 1], [1024, 160],
		"对照：0.9.0 那样把四边系数钉 1.0，裁剪框只有 1024×160 的灰带（④ 明显小于 ②，就是「原图参考很小 + 生成后拼合」的来源）");
	eq(op.outpaintDebugLabelOf("modelRef"), "⑥ 模型参考图 image_01", "⑥ 这一步的名字点明它是模型唯一看到的原图（recon §4 R1 的第 3 跳）");
	eq(op.outpaintDebugLabelOf("decoded"), "⑦ VAE 解码（模型原始输出）", "⑦/⑧ 两步对比 = 判断「恢复节点有没有做放大贴回」的直接证据（recon R1 第 4 跳）");
}

/* ── G. 描述同步 + 不新增依赖（验收⑥）──────────────────────────────── */
{
	const descLine = SRC.index.split("\n").find((l) => l.includes('"Outpaint (extend) a local image'));
	check(typeof descLine === "string", "能定位 comfy_outpaint 的描述行");
	if (typeof descLine !== "string") throw new Error("描述行定位失败，后面几条断言无从谈起");
	has(descLine, "Step-level debug (0.9.1 t2)", "描述里写了 debug（何时用）");
	has(descLine, "`debug: true`", "描述给了可照抄的写法");
	has(descLine, "when the symptom is that the ORIGINAL image barely reaches the model", "描述写了何时该用 debug（用户的症状话术）");
	has(descLine, "outpaint-debug subdirectory", "描述点名 debug 产物的落盘子目录");
	has(descLine, "delivered as artifacts exactly like normal outputs, so they show up in the gallery", "描述点名 debug 产物会出现在画廊（与普通产物同机制）");
	has(descLine, "NOT counted as draws", "描述点名步骤图不算抽数");
	has(descLine, "步骤名 → 节点 id → 文件", "描述写了回执格式（模型知道去哪读）");
	has(descLine, "result.outpaintDebugNote", "描述点名回执字段（模型不必猜字段名）");
	has(descLine, "② and ④ differing in size means the crop box shrank", "描述教了怎么读这张表（R1 的读法）");
	has(descLine, "OBSERVATION switch, not an execution parameter", "描述写了 debug 不是执行参数");
	has(descLine, "未知字段：debug", "描述写了卡片请求体带 debug 会 400（与 validateOutpaintRunBody 一致）");
	has(descLine, "node-for-node equivalent to 0.9.0", "描述写了不开 debug 时逐节点等价（验收②的口径）");
	has(descLine, "does not touch the `preview: true` early-exit path", "描述写了 debug 不影响 preview 早退（验收①）");
	countOf(SRC.index, "Step-level debug (0.9.1 t2)", "描述里 debug 那段只出现一次（同一句话不叠第二遍）", 1);
	has(SRC.routes, "debugFiles: Array.isArray(result?.outpaintDebugFiles) ? result.outpaintDebugFiles : [],", "卡片 payload 透出 debugFiles（回执 + 结构字段都齐）");
	has(SRC.routes, "cropFactor: result?.outpaintCropFactor ?? null,", "卡片 payload 透出裁剪框自证（R1/R2）");
	has(SRC.routes, "debugSteps: Array.isArray(result?.outpaintDebugSteps) ? result.outpaintDebugSteps : [],", "卡片 payload 透出步骤表");
	has(SRC.routes, "debugSkipped: Array.isArray(result?.outpaintDebugSkipped) ? result.outpaintDebugSkipped : [],", "卡片 payload 透出跳过的步骤");
	has(SRC.routes, "debugLatent: typeof result?.outpaintDebugLatent === \"string\" ? result.outpaintDebugLatent : null,", "卡片 payload 透出 latent 那行");
	has(SRC.index, "facts.push(flat(value.outpaintDebugNote));", "回执行进扩图那段 prose");
	has(SRC.index, "裁剪框 ${flat(cropFactor.mode)}", "prose 里带裁剪框自证（mode + 尺寸）");
	/* 不新增依赖：改动文件的 import 只允许 node: 内置、本地相对模块，以及 0.9.0 就声明在 package.json 里的
	   那两个插件自有包（@deepseek-ai/schemastery / @deepseek-ai/dsh-tools）——t2 没往任何文件里塞新包。 */
	const PREEXISTING = new Set(["@deepseek-ai/schemastery", "@deepseek-ai/dsh-tools"]);
	for (const [name, src] of [["lib/outpaint.js", SRC.outpaint], ["lib/runtime.js", SRC.runtime], ["index.js", SRC.index], ["lib/routes/outpaint.js", SRC.routes], ["tests/verify-outpaint-debug.mjs", SRC.debugSuite]]) {
		const thirdParty = (src.match(/^import\s[\s\S]*?from\s+"([^"]+)"/gm) ?? [])
			.map((line) => /from\s+"([^"]+)"/.exec(line)?.[1] ?? "")
			.filter((spec) => !spec.startsWith("node:") && !spec.startsWith("./") && !spec.startsWith("../"));
		const fresh = thirdParty.filter((spec) => !PREEXISTING.has(spec));
		eq(fresh, [], `${name} 没有新增第三方依赖（第三方只允许 0.9.0 已声明的那两个插件自有包）`);
		if (name.startsWith("lib/") || name.startsWith("tests/")) eq(thirdParty, [], `${name} 连插件自有包都不引用（只允许 node: 与相对模块）`);
	}
	{
		const callStart = SRC.index.indexOf("const result = await runComfyUI(");
		check(callStart > 0, "能定位 comfy_outpaint 的 runComfyUI 调用点（A 组那条 params 断言不是空跑）");
	}
}

const line = `verify-outpaint-debug: ${pass} checks passed, ${fail} FAILED`;
console.log(line);
if (failures.length > 0) {
	console.log(failures.join("\n"));
	process.exitCode = 1;
}
