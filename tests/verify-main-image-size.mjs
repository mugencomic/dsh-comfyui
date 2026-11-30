/* verify-main-image-size.mjs — T3 (0.6.0) 「基于主图尺寸」标记 + 选型纪律
 *
 * 需求（用户原话要点）：width/height 被输入图 / 缩放链约束的工作流（图像编辑类常见），要给模型一个
 * 「基于主图尺寸」的信号，并写进选型纪律：用户明确指定输出尺寸时不要选这种条目。本套件全程离线：
 * 只读 workflows/ 与 store/（跟 verify-slots 一样只读运行副本），写盘只进 os.tmpdir() 的 mkdtemp。
 *
 * 盯的五件事：
 *  §1 真实夹具判定：minimax-h3-edit 的 178.width/height ← 191 easy imageSize ← 146 ImageScaleToTotalPixels
 *     ← 40 LoadImage 必须命中，并把三级链路都留在 sources 里（hop 1/2/3）；krea2-t2i（字面宽高）、
 *     krea2-t2i-selector（ResolutionSelector）、minimax-h3-video（ResolutionSelector + custom_* 字面量）
 *     必须 false——反例不许误标。
 *  §2 纯函数边界：深度上限恰好 3（3 跳 true、4 跳 false）、自环/互环不崩、连线指向不存在的节点、
 *     脏图（null 节点 / inputs 是数组 / class_type 非字符串 / 非对象图）都不炸；宽高是 ph 或字面量 ⇒ false；
 *     只有图像连线、没有宽高连线 ⇒ false（判定前提就是宽高连线）。
 *  §3 输入名/类名口径：width/height 及带前缀的 target_width/IMAGE_HEIGHT/input.width 算尺寸输入，
 *     widths/targetwidth/width_pct 不算；类名走精确集合（LoadImageMask/DWPreprocessor）+ 兜底正则
 *     （ImageResizeKJv2/UpscaleModelLoader 命中 scale），CLIPTextEncode/KSampler/VAEEncode 不命中；
 *     标题（_meta.title）永不参与判定。
 *  §4 透出三处同源：storeRow（面板 GET /workflows 的行）、inspectWorkflows（comfy_inspect 的行）、
 *     系统提示目录段的 ` [基于主图尺寸]` 与 comfy_inspect 结果行；标记位置固定在 [stored]/[skill] 之后、
 *     ` slots: ` 之前；标记与说明文字都来自 lib/workflows.js 的同一份常量（不许第二套文案）。
 *  §5 缓存：目录段的 facts 缓存键含 updatedAt，图谱一改标记就跟着变；缓存命中时不再读图（graphOf 调用数
 *     不涨）；两处读数（slots 与标记）共用一次 graphOf，标记不额外付一次解析。
 *  §6 选型纪律文案：comfyui:parameters 段与 WORKFLOW_PARAM 都点名「带 [基于主图尺寸] 的条目不要选（当用户
 *     指定了输出尺寸）」，且真实 store 的目录标记数与该 store 里 mainImageSizeOf 为真的条目数一致（不钉死
 *     总数，避免重演 verify-slots 那种随 store 漂移的脆断言）。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MAIN_IMAGE_SIZE_MARK,
	MAIN_IMAGE_SIZE_NOTE,
	createWorkflowStore,
	mainImageSizeEntryFields,
	mainImageSizeOf,
} from "../lib/workflows.js";
import { storeRow } from "../lib/routes/workflows.js";
import { inspectWorkflows } from "../lib/inspect.js";
import { workflowsCatalogSection } from "../index.js";

let checks = 0;
let failed = 0;
const ok = (cond, what) => {
	checks += 1;
	if (cond !== true) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
/** 源码切片：起点锚 + 终点锚之间（比正则稳，转义不会咬人）。 */
const sliceInner = (src, start, end, what) => {
	const a = src.indexOf(start);
	if (a === -1) throw new Error(`切片失败：${what} 找不到起点锚 ${JSON.stringify(start)}`);
	const b = src.indexOf(end, a + start.length);
	if (b === -1) throw new Error(`切片失败：${what} 找不到终点锚 ${JSON.stringify(end)}`);
	return src.slice(a + start.length, b);
};
const scratch = [];
const freshDir = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratch.push(dir);
	return dir;
};
const quietLog = { warn() {}, log() {} };
const ROOT = join(import.meta.dirname, "..");
const readGraph = (rel) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
const node = (classType, inputs, title) => ({ class_type: classType, inputs, ...(title === undefined ? {} : { _meta: { title } }) });

/* ---------- §1 真实夹具：正例链路 + 随包反例 ---------- */
const MINIMAX = readGraph(join("workflows", "minimax-h3-edit.json"));
const minimaxVerdict = mainImageSizeOf(MINIMAX);
ok(minimaxVerdict !== false, "minimax-h3-edit 判定为「基于主图尺寸」（178 的宽高来自输入图链）");
if (minimaxVerdict !== false) {
	eq(minimaxVerdict.mainImageSized, true, "true 分支带 mainImageSized:true");
	const chain = minimaxVerdict.sources.map((row) => `${row.fromNode}.${row.fromInput}<-${row.node}:${row.classType}:hop${row.hops}`);
	for (const expect of [
		"178.width<-191:easy imageSize:hop1",
		"178.width<-146:ImageScaleToTotalPixels:hop2",
		"178.width<-40:LoadImage:hop3",
		"178.height<-191:easy imageSize:hop1",
		"178.height<-146:ImageScaleToTotalPixels:hop2",
		"178.height<-40:LoadImage:hop3",
	]) {
		ok(chain.includes(expect), `sources 里留着链路证据 ${expect}（审查/面板要能读出是谁约束了宽高）`);
	}
	eqJson([...new Set(minimaxVerdict.sources.map((row) => Object.keys(row).sort().join(",")))], ["classType,fromInput,fromNode,hops,node"], "source 行字段固定为 fromNode/fromInput/classType/hops/node（多一个字都要同步测试）");
	eq(minimaxVerdict.sources.every((row) => row.hops >= 1 && row.hops <= 3), true, "hops 落在 1..3（含直接源，深度上限 3）");
	eq(minimaxVerdict.sources.every((row) => MINIMAX[row.node] !== undefined), true, "source.node 都是图里真实存在的节点 id");
}
for (const [rel, why] of [
	[join("workflows", "krea2-t2i.json"), "字面 width/height（1920×960）完全可控"],
	[join("workflows", "krea2-t2i-selector.json"), "宽高来自 ResolutionSelector（aspectRatio/megapixels 可控），不算输入图约束"],
	[join("workflows", "minimax-h3-video.json"), "265 的宽高同样来自 ResolutionSelector，VHS 的 custom_width/height 是字面量 0"],
	[join("workflows", "qwen2.1-t2i.json"), "宽高来自 INTConstant/ComfyMathExpression（常量算式），不是输入图"],
	[join("workflows", "qwen-image-edit-4slot.json"), "EmptyLatentImage 宽高是字面量 1024"],
	[join("workflows", "qwen-image-edit-multi.json"), "宽高是 {{width}}/{{height}} 占位符 ⇒ 用户可控"],
	[join("workflows", "f5-tts.json"), "TTS 图根本没有宽高输入"],
]) {
	eq(mainImageSizeOf(readGraph(rel)), false, `随包反例 ${rel} 不误标（${why}）`);
}

/* ---------- §2 纯函数：深度边界 / 环 / 脏输入 ---------- */
/* 深度恰好 3：4.width ← 3(BarOp) ← 2(FooOp) ← 1(LoadImage) ⇒ LoadImage 在第 3 跳 ⇒ true */
const H3 = {
	"1": node("LoadImage", { image: "a.png" }),
	"2": node("FooOp", { image: ["1", 0] }),
	"3": node("BarOp", { image: ["2", 0] }),
	"4": node("Sampler", { width: ["3", 0] }),
};
const h3 = mainImageSizeOf(H3);
ok(h3 !== false, "3 跳链（含直接源数到第 3 跳）判定为 true —— 上限是含边的");
if (h3 !== false) {
	eqJson(h3.sources, [{ fromNode: "4", fromInput: "width", classType: "LoadImage", hops: 3, node: "1" }], "3 跳时只有一条 source，hops=3");
}
/* 再拉长一跳：5(Sampler).width ← 4 ← 3 ← 2，图像族落在第 4 跳 ⇒ false（边界不外溢；注意这里只有
   最远那个节点带宽高输入，否则近端会先命中，测的就不是 4 跳了）。 */
const H4 = {
	"1": node("LoadImage", { image: "a.png" }),
	"2": node("FooOp", { image: ["1", 0] }),
	"3": node("BarOp", { image: ["2", 0] }),
	"4": node("BazOp", { image: ["3", 0] }),
	"5": node("Sampler2", { width: ["4", 0] }),
};
eq(mainImageSizeOf(H4), false, "4 跳链不算（深度上限 3 是硬边，不外溢到大图）");

/* 自环 / 互环：必须在 hop 上限内停下，不崩、不误报 */
eq(mainImageSizeOf({ "9": node("FooOp", { width: ["9", 0] }) }), false, "自环（width 连回自己）不崩也不误报");
eq(mainImageSizeOf({
	"7": node("FooOp", { image: ["8", 0] }),
	"8": node("BarOp", { image: ["7", 0] }),
	"10": node("Sampler", { width: ["7", 0] }),
}), false, "互环（7↔8）走查会终止，且环里没有图像族 ⇒ false");
eq(mainImageSizeOf({ "11": node("Sampler", { width: ["999", 0] }) }), false, "连线指向不存在的节点：不崩、false");
const LOOP_MARKED = mainImageSizeOf({
	"1": node("LoadImage", { image: "a.png" }),
	"2": node("FooOp", { image: ["1", 0], side: ["3", 0] }),
	"3": node("BarOp", { image: ["2", 0] }),
	"4": node("Sampler", { height: ["2", 0] }),
});
ok(LOOP_MARKED !== false && LOOP_MARKED.sources.some((row) => row.node === "1" && row.hops === 2), "环里也能命中（2 跳到 LoadImage），visited 只挡重复访问不挡真链路");

/* 脏输入：一律 false，不抛 */
eq(mainImageSizeOf(null), false, "null 图 ⇒ false");
eq(mainImageSizeOf(undefined), false, "undefined 图 ⇒ false");
eq(mainImageSizeOf([]), false, "数组图 ⇒ false");
eq(mainImageSizeOf({}), false, "空图 ⇒ false");
eq(mainImageSizeOf({ "1": null, "2": node("Sampler", { width: ["1", 0] }) }), false, "null 节点 ⇒ false（不抛）");
eq(mainImageSizeOf({ "1": { inputs: ["not", "a", "node"] }, "2": node("Sampler", { width: ["1", 0] }) }), false, "inputs 是数组 ⇒ false");
eq(mainImageSizeOf({ "1": { class_type: 42, inputs: {} }, "2": node("Sampler", { width: ["1", 0] }) }), false, "class_type 非字符串 ⇒ false");
eq(mainImageSizeOf({ "1": { class_type: "FooOp" }, "2": node("Sampler", { width: ["1", 0] }) }), false, "节点没有 inputs：不抛，按非图像族 ⇒ false");
eq(mainImageSizeOf({ "1": { class_type: "LoadImage" }, "2": node("Sampler", { width: ["1", 0] }) }) !== false, true, "图像族节点缺 inputs：hop1 就按类名命中，缺 inputs 只影响继续走查（不抛）");
eq(mainImageSizeOf({ "1": node("LoadImage", { image: "a.png" }), "2": { class_type: "Sampler", inputs: { width: [null, 0] } } }), false, "连线缺源 id ⇒ false（不崩）");

/* 宽高是 ph 或字面量 ⇒ 可控 ⇒ false；只有图像连线、没有宽高连线 ⇒ false（判定前提） */
eq(mainImageSizeOf({ "1": node("LoadImage", { image: "a.png" }), "2": node("Sampler", { width: "{{width}}", height: "{{height}}" }) }), false, "宽高是 {{ph}} 占位符 ⇒ 用户可控 ⇒ false");
eq(mainImageSizeOf({ "1": node("LoadImage", { image: "a.png" }), "2": node("Sampler", { width: 1024, height: 512 }) }), false, "宽高是字面量 ⇒ false");
eq(mainImageSizeOf({ "1": node("LoadImage", { image: "a.png" }), "2": node("Sampler", { image: ["1", 0] }) }), false, "只有图像连线、没有宽高连线 ⇒ false（契约前提：宽高必须是连线）");

/* 不改动入参：同一份图反复判定，结果与图本体都不变 */
const before = JSON.stringify(MINIMAX);
const again = JSON.stringify(mainImageSizeOf(MINIMAX));
eq(JSON.stringify(MINIMAX), before, "mainImageSizeOf 不改动传入的 graph（面板/运行共享同一份对象）");
eq(JSON.stringify(mainImageSizeOf(MINIMAX)), again, "同一张图重复判定结果一致（纯函数，没有隐藏状态）");

/* ---------- §3 输入名与类名口径 ---------- */
for (const name of ["width", "height", "target_width", "IMAGE_HEIGHT", "input.width", "latent_height"]) {
	eq(mainImageSizeOf({ "1": node("LoadImage", { image: "a.png" }), "2": node("Sampler", { [name]: ["1", 0] }) }) !== false, true, `输入名 ${name} 算尺寸输入`);
}
for (const name of ["widths", "targetwidth", "width_pct", "dw", "max_height_ratio", "widthscale"]) {
	eq(mainImageSizeOf({ "1": node("LoadImage", { image: "a.png" }), "2": node("Sampler", { [name]: ["1", 0] }) }), false, `输入名 ${name} 不算宽高输入（不因此打标记）`);
}
for (const klass of ["LoadImage", "LoadImageMask", "LoadImageBatch", "GetImage", "ImageSize", "easy imageSize", "DWPreprocessor", "DWPose_Preprocessor", "ImageScale", "ImageScaleToTotalPixels", "ImageResize", "ResizeImage", "GetImageSize", "ImageResizeKJv2", "ImageScaleByAspectRatio"]) {
	eq(mainImageSizeOf({ "1": node(klass, { image: "a.png" }), "2": node("Sampler", { width: ["1", 0] }) }) !== false, true, `类名 ${klass} 命中图像族（精确集合或兜底正则）`);
}
/* 兜底正则的字面后果，如实钉住：契约写的就是 /image.*size|resize|scale/i，Upscale* 家族因此算。 */
ok(mainImageSizeOf({ "1": node("UpscaleModelLoader", { model_name: "x" }), "2": node("Sampler", { width: ["1", 0] }) }) !== false, "UpscaleModelLoader 也命中（契约兜底正则含 scale，宽松是设计选择，不是 bug）");
for (const klass of ["CLIPTextEncode", "KSampler", "VAEEncode", "EmptyLatentImage", "CheckpointLoaderSimple", "ResolutionSelector", "ComfyMathExpression", "INTConstant", "PreprocessImage"]) {
	eq(mainImageSizeOf({ "1": node(klass, { anything: "x" }), "2": node("Sampler", { width: ["1", 0] }) }), false, `类名 ${klass} 不属于图像族 ⇒ 不误标`);
}
eq(mainImageSizeOf({ "1": node("FooOp", { value: "x" }, "LoadImage 伪装标题"), "2": node("Sampler", { width: ["1", 0] }) }), false, "标题写着 LoadImage 也不相干：判定只看 class_type");

/* 源码切片钉死：判定层不读标题 */
const WF_SRC = readFileSync(join(ROOT, "lib", "workflows.js"), "utf8");
const MISO_FN = sliceInner(WF_SRC, "export function mainImageSizeOf(graph)", "\n}", "mainImageSizeOf 函数体");
ok(!MISO_FN.includes("title"), "mainImageSizeOf 里没有 title 字样（用户自取标题永不参与判定）");
ok(MISO_FN.includes("hop <= MAIN_IMAGE_SIZE_HOPS"), "深度上限写成常量（改上限只改一处）");
eq(sliceInner(WF_SRC, "const MAIN_IMAGE_SIZE_HOPS = ", ";\n"), "3", "跳数上限就是 3（契约边界）");
ok(MISO_FN.includes("seen.add(nodeId)") && MISO_FN.includes("seen.has(child)"), "走查带 visited：环与重复扇入都会终止");
ok(MISO_FN.includes("starts.length === 0"), "没有宽高连线时早退（常见条目不付走查代价）");

/* ---------- §4 面板行 + comfy_inspect 行：三处同源之二 ---------- */
const store = createWorkflowStore(join(freshDir("dsh-main-image-size-"), "store"), { log: quietLog });
const MARK_GRAPH = {
	"1": node("LoadImage", { image: "ref.png" }),
	"2": node("easy imageSize", { image: ["1", 0] }),
	"3": node("MyEditNode", { image: ["2", 0], width: ["2", 1], height: ["2", 2] }),
};
const PLAIN_GRAPH = {
	"1": node("EmptyLatentImage", { width: 1024, height: 768, batch_size: 1 }),
	"2": node("MyGenNode", { width: ["1", 0], height: ["1", 1], prompt: "a cat" }),
};
/* bindings 只挂未接线的标量输入（save 会校验绑定指向真实输入），目的是让目录段出现 ` slots: ` 片段，
   好把「标记在 slots 之前」这个位置钉死。宽高是连线还是字面量由 graph 本体决定，与 bindings 无关。 */
store.save({ name: "marked-entry", kind: "edit", graph: MARK_GRAPH, bindings: [{ node: "1", input: "image", ph: "image_name" }], defaults: {}, tags: [], order: 1 });
store.save({ name: "plain-entry", kind: "edit", graph: PLAIN_GRAPH, bindings: [{ node: "2", input: "prompt", ph: "prompt" }], defaults: {}, tags: [], order: 2 });
const metaOf = (name) => store.list().find((row) => row.name === name);
const rowMarked = storeRow(store, metaOf("marked-entry"), {});
const rowPlain = storeRow(store, metaOf("plain-entry"), {});
eq(rowMarked.mainImageSized, true, "storeRow：受输入图约束的条目 mainImageSized:true");
eq(rowMarked.mainImageSizeNote, MAIN_IMAGE_SIZE_NOTE, "storeRow：说明文字与 lib 的常量逐字一致（面板不再自带一套文案）");
eq(rowPlain.mainImageSized, false, "storeRow：宽高可控的条目 mainImageSized:false（布尔恒在，消费端不用猜）");
ok(!("mainImageSizeNote" in rowPlain), "storeRow：false 的行不带空话（F-36 字段纪律，跟 twoPass 同一套）");
for (const key of ["name", "kind", "source", "family", "slots", "defaults", "bindings", "placeholders", "updatedAt", "tags", "order", "skill", "twoPass"]) {
	ok(key in rowPlain, `storeRow 既有字段 ${key} 没被本次改动碰掉（面板 GET /workflows 的契约行）`);
}
const inspected = inspectWorkflows(store, {}, { kind: "edit" });
const insMarked = inspected.entries.find((row) => row.name === "marked-entry");
const insPlain = inspected.entries.find((row) => row.name === "plain-entry");
eq(insMarked.mainImageSized, true, "comfy_inspect：标记与目录段同一个判定");
eq(insMarked.mainImageSizeNote, MAIN_IMAGE_SIZE_NOTE, "comfy_inspect：mainImageSizeNote 透出同一句话");
eq(insPlain.mainImageSized, false, "comfy_inspect：未标记条目也有布尔（0.5.0 的行形状只会多不会少）");
ok(!("mainImageSizeNote" in insPlain), "comfy_inspect：false 的行不带 mainImageSizeNote 键");
for (const key of ["name", "kind", "family", "slots", "slotNames", "defaults", "order", "tags", "twoPass", "skill", "skillPath"]) {
	ok(key in insPlain, `comfy_inspect 既有字段 ${key} 保留（0.5.0 的 comfy_inspect 契约不缩水）`);
}

/* ---------- §5 目录段标记：文本、位置、缓存失效 ---------- */
const INDEX_SRC = readFileSync(join(ROOT, "index.js"), "utf8");
const calls = { graphOf: 0, list: 0 };
const spyStore = {
	list: (...args) => {
		calls.list += 1;
		return store.list(...args);
	},
	graphOf: (name) => {
		calls.graphOf += 1;
		return store.graphOf(name);
	},
};
const entryFragment = (catalog, name) => {
	const row = catalog.split("\n").find((line) => line.includes(`"${name}"`));
	if (row === undefined) throw new Error(`目录段里找不到条目 "${name}"：${catalog}`);
	const at = row.indexOf(`"${name}"`);
	const tail = row.slice(at);
	const next = tail.indexOf(" · ");
	return next === -1 ? tail : tail.slice(0, next);
};
const cat1 = workflowsCatalogSection(spyStore, {});
const fragMarked = entryFragment(cat1, "marked-entry");
const fragPlain = entryFragment(cat1, "plain-entry");
ok(fragMarked.includes(`"marked-entry" [stored]${MAIN_IMAGE_SIZE_MARK} slots:`), `标记紧跟 [stored]、在 slots 之前：${fragMarked}`);
ok(!fragPlain.includes("基于主图尺寸"), `未标记条目逐字保持 0.5.0 形状（含 " [stored] slots:" 的连贯性，verify-slots 也钉这条）：${fragPlain}`);
eq(fragMarked.indexOf(" [stored]") < fragMarked.indexOf(MAIN_IMAGE_SIZE_MARK), true, "标记在 [stored] 之后");
eq(fragMarked.indexOf(MAIN_IMAGE_SIZE_MARK) < fragMarked.indexOf(" slots:"), true, "标记在 slots 之前（顺序钉死，面板图例与提示词不会漂）");
const graphCallsAfterFirst = calls.graphOf;
ok(graphCallsAfterFirst > 0, `首次装配目录段确实读了图（${graphCallsAfterFirst} 次 graphOf）`);
const cat2 = workflowsCatalogSection(spyStore, {});
eq(calls.graphOf, graphCallsAfterFirst, "同一份 store 再装配一次不再读图（facts 缓存命中：标记没有多付一次 JSON.parse）");
eq(cat2, cat1, "缓存命中的第二次装配文本一致");
/* 改图 ⇒ updatedAt 变 ⇒ 缓存必须失效；updatedAt 只到毫秒，先让时钟走一格再保存，别把时钟精度问题当成缓存 bug。 */
const markedUpdatedAt = metaOf("marked-entry").updatedAt;
while (Date.now() === Date.parse(markedUpdatedAt)) { /* 自旋到下一毫秒：ISO 毫秒精度，同毫秒保存会让缓存键相同 */ }
store.save({ name: "marked-entry", kind: "edit", graph: PLAIN_GRAPH, bindings: [], defaults: {}, tags: [], order: 1 });
const cat3 = workflowsCatalogSection(spyStore, {});
ok(metaOf("marked-entry").updatedAt !== markedUpdatedAt, "保存会重新盖 updatedAt（缓存键的前提，lib/workflows.js save() 的既有行为）");
ok(!entryFragment(cat3, "marked-entry").includes("基于主图尺寸"), "把宽高改成可控的（重新保存同一 entry）⇒ 标记当场消失，没有陈旧缓存");
eq(mainImageSizeOf(store.graphOf("marked-entry")), false, "缓存失效的根因是新图真的不再受输入图约束（不是缓存自己算错）");
store.save({ name: "marked-entry", kind: "edit", graph: MARK_GRAPH, bindings: [], defaults: {}, tags: [], order: 1 });
ok(entryFragment(workflowsCatalogSection(spyStore, {}), "marked-entry").includes(MAIN_IMAGE_SIZE_MARK), "再改回连线图 ⇒ 标记回来（两个方向都跟着图走）");
/* 标记字符串只有一处定义，index.js 只引用常量。 */
eq(readFileSync(join(ROOT, "lib", "workflows.js"), "utf8").includes('export const MAIN_IMAGE_SIZE_MARK = " [基于主图尺寸]";'), true, "标记片段在 lib/workflows.js 定义为带前导空格的一片（读起来跟 [stored]/[skill] 一样）");
ok(INDEX_SRC.includes("return catalogFacts(store, meta).mainImageSized ? MAIN_IMAGE_SIZE_MARK : \"\";"), "index.js 的目录标记引用常量，不自己拼字符串");
ok(INDEX_SRC.includes("const graph = store.graphOf(meta.name);") && INDEX_SRC.includes("mainImageSized: mainImageSizeOf(graph) !== false"), "slots 与标记共用同一次 graphOf（标记不多付一次解析）");

/* ---------- §6 选型纪律文案 + 真实 store 一致性 ---------- */
const PARAM_SECTION = sliceInner(INDEX_SRC, 'name: "comfyui:parameters"', "parameters prompt section not registered", "comfyui:parameters 段");
for (const needle of ["[基于主图尺寸]", "不要选它", "尺寸可控", "用户没提尺寸时可以选"]) {
	ok(PARAM_SECTION.includes(needle), `comfyui:parameters 选型纪律里有「${needle}」（用户指定输出尺寸时模型要避开这种条目）`);
}
const WORKFLOW_PARAM_SRC = sliceInner(INDEX_SRC, "const WORKFLOW_PARAM = ", "\n");
ok(WORKFLOW_PARAM_SRC.includes("基于主图尺寸") && WORKFLOW_PARAM_SRC.includes("size-controllable"), "每个 comfy_* 工具的 workflow 参数说明也带上这条纪律（选型就发生在传参那一刻）");
ok(INDEX_SRC.includes("${row.mainImageSized ? MAIN_IMAGE_SIZE_MARK : \"\"}"), "comfy_inspect 的条目行也用同一枚标记（三处同源其三）");
/* 真实随包 store：不钉死标记总数（避免重演 verify-slots 的 store 漂移脆断言），只钉自洽与两个已知条目。 */
const realStore = createWorkflowStore(join(ROOT, "store"), { log: quietLog });
const realCatalog = workflowsCatalogSection(realStore, {});
const markedReal = realStore.list().filter((meta) => mainImageSizeOf(realStore.graphOf(meta.name)) !== false).map((meta) => meta.name);
eq(realCatalog.split(MAIN_IMAGE_SIZE_MARK).length - 1, markedReal.length, `目录段标记数（${realCatalog.split(MAIN_IMAGE_SIZE_MARK).length - 1}）与该 store 里判定为真的条目数（${markedReal.length}）一致：三处不会一处标一处不标`);
if (realStore.list().some((meta) => meta.name === "Minimax-H3--API")) {
	ok(entryFragment(realCatalog, "Minimax-H3--API").includes(MAIN_IMAGE_SIZE_MARK), "真机 store 里的 Minimax-H3--API（同一条 178←191←146←40 链）确实带上标记");
}
if (realStore.list().some((meta) => meta.name === "krea2-t2i")) {
	ok(!entryFragment(realCatalog, "krea2-t2i").includes("基于主图尺寸"), "真机 store 里的 krea2-t2i（字面宽高）不带标记");
}

for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
if (failed > 0) {
	console.error(`verify-main-image-size: ${failed}/${checks} 条断言失败`);
	process.exit(1);
}
console.log(`verify-main-image-size: ${checks} checks passed`);
