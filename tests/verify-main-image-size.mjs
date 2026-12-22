/*
 * 0.9.8 需求① — 「基于主图尺寸」识别整条撤掉，宽高改由强制绑定接管。
 *
 * 这个套件沿用了旧名字（发版校验清单里它就是这一行），钉的却是相反的契约：旧套件读的是
 * mainImageSizeOf / MAIN_IMAGE_SIZE_MARK / mainImageSizeEntryFields 那三个符号，以及「目录行末尾那段
 *  [基于主图尺寸]」。0.9.8 之后那些东西都不存在了：识别本身被删，edit 条目改成一拿到 analyze/save 就
 * 强行注入 width/height 绑定（lib/workflows.js 的 requiredEditSizeBindings），尺寸由插件写进图里的字面量
 * 决定，而不是由一张「这条条目改不了尺寸」的标签决定。所以这里断言的是「标记与字段彻底不在」，外加
 * 「旧识别用到的那套词表在需要它的地方仍然生效」（强制绑定不许瞄向产出尺寸的节点）。
 *
 * 0.9.5 的教训照旧：不钉用户的条目名、也不钉 live store/ 里的数字，真数据一律读
 * tests/fixtures/0.9.5-bundled-data/store 那份冻结副本（tests/fixtures/0.9.5-bundled-data/bundled-fixture.mjs）。
 *
 * Run: node tests/verify-main-image-size.mjs
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FIXTURE_STORE_DIR } from "./fixtures/0.9.5-bundled-data/bundled-fixture.mjs";
import { autoBind, checkBindings, createWorkflowStore, forcedEditSizeBindingOk, requiredEditSizeBindings, withRequiredEditSizeBindings } from "../lib/workflows.js";
import { inspectWorkflows } from "../lib/inspect.js";
import { storeRow } from "../lib/routes/workflows.js";
import { workflowsCatalogSection } from "../index.js";

let checks = 0;
function eq(actual, expected, msg) {
	checks += 1;
	if (!Object.is(actual, expected)) throw new Error(`${msg}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`);
}
function eqJson(actual, expected, msg) {
	checks += 1;
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) throw new Error(`${msg}\n  expected: ${b}\n  actual:   ${a}`);
}
function ok(value, msg) {
	checks += 1;
	if (!value) throw new Error(msg);
}

const ROOT = join(import.meta.dirname, "..");
const quietLog = { warn: () => {}, info: () => {}, error: () => {} };
const graphOf = (file) => JSON.parse(readFileSync(join(ROOT, file), "utf8"));

/* ---------- §1 模块表面：旧的三个符号没了，新的三个到位 ---------- */
const wfModule = await import("../lib/workflows.js");
for (const gone of ["mainImageSizeOf", "MAIN_IMAGE_SIZE_MARK", "MAIN_IMAGE_SIZE_NOTE", "mainImageSizeEntryFields"]) {
	eq(gone in wfModule, false, `§1 lib/workflows.js 不再导出 ${gone}（识别整条撤销，不给后来留一个能误用的入口）`);
}
for (const here of ["forcedEditSizeBindingOk", "requiredEditSizeBindings", "withRequiredEditSizeBindings"]) {
	eq(typeof wfModule[here], "function", `§1 新的强制绑定入口 ${here} 存在`);
}

/* 两种真实形状：store 里那份 multislot（#32 宽高 ← #50 GetImageSize ← #48 ResizeImageMaskNode）和 bundled
   预设 minimax-h3-edit.json（#178 宽高 ← #191 easy imageSize）。冻结副本里的 image_minimax_h3_image_edit
   就是前者，条目自己那条 bindings 里没有任何 width/height 行。 */
const fixtureIndex = JSON.parse(readFileSync(join(FIXTURE_STORE_DIR, "index.json"), "utf8"));
const multislotName = Object.keys(fixtureIndex.entries).find((name) => fixtureIndex.entries[name].kind === "edit"
	&& !(fixtureIndex.entries[name].bindings ?? []).some((row) => row.ph === "width" || row.ph === "height"));
ok(typeof multislotName === "string", "§2 冻结副本里存在一条 edit 条目，其绑定不含 width/height（这份套件的真数据支点）");
const multislotGraph = JSON.parse(readFileSync(join(FIXTURE_STORE_DIR, "workflows", "edit", `${multislotName}.json`), "utf8"));
const multislotRows = requiredEditSizeBindings(multislotGraph, "edit", fixtureIndex.entries[multislotName].bindings ?? []).map((row) => `${row.node}.${row.input}->${row.ph}`);
eqJson(multislotRows, ["32.width->width", "32.height->height"], `§2 ${multislotName}：强制绑定落在消费宽高的 #32（class MiniMaxH3ImageConditioning），而不是落在 GetImageSize 上`);
eq(multislotGraph["32"].class_type, "MiniMaxH3ImageConditioning", "§2 被注入的那一格确实是条件节点自己");
eqJson(multislotGraph["32"].inputs.width, ["50", 0], "§2 它原本是被连线喂值的（这正是旧识别会打标签、新规则要截断的形态）");

const shipped = graphOf("workflows/minimax-h3-edit.json");
eqJson(requiredEditSizeBindings(shipped, "edit", []).map((row) => `${row.node}.${row.input}->${row.ph}`), ["178.width->width", "178.height->height"], "§2 bundled 预设：#178 的宽高 ← #191 easy imageSize，同样被强行接上参数");
eq(shipped["191"].class_type, "easy imageSize", "§2 那个上游就是旧识别追的缩放/尺寸链（现在它只是变成惰性节点）");

/* analyze 的产物 = autoBind(graph, kind)：两条 forced 行必须已经在里面，且 edit 下校验过、其他 kind 下被拒。 */
const autoEdit = autoBind(multislotGraph, "edit");
eqJson(autoEdit.filter((row) => row.ph === "width" || row.ph === "height").map((row) => `${row.node}.${row.input}->${row.ph}`), ["32.width->width", "32.height->height"], "§2 analyze 直接给出强制宽高行（客户端不传 bindings 也有）");
eq(checkBindings(multislotGraph, autoEdit, "edit").length, 0, "§2 同一份绑定在 edit 口径下零违规");
eq(checkBindings(multislotGraph, autoEdit).length, 2, "§2 不带 kind 的老口径仍然拒这两行（放宽只发生在 edit 分类）");

/* ---------- §3 面板行 / comfy_inspect 行 / 目录段：标记与字段彻底不在 ---------- */
const dir = mkdtempSync(join(tmpdir(), "dsh-098-nosize-"));
try {
	const store = createWorkflowStore(join(dir, "store"), { log: quietLog });
	/* 一条会命中旧识别链、同时带改写链与条目设置的条目：旧套件在这里钉两段标记相邻，新契约钉「尺寸段整段消失、
	   其余段一字不动」。 */
	store.save({ name: "shape-edit", kind: "edit", graph: structuredClone(multislotGraph), bindings: structuredClone(fixtureIndex.entries[multislotName].bindings ?? []), defaults: {}, tags: [], order: 1, settings: { perWorkflow: true, mp: 1.2 } });
	store.save({ name: "shape-image", kind: "image", graph: structuredClone(multislotGraph), bindings: [], defaults: {}, tags: [], order: 2 });
	const metaEdit = store.list().find((row) => row.name === "shape-edit");

	const panel = storeRow(store, metaEdit, {});
	eq("mainImageSized" in panel, false, "§3 面板行不带 mainImageSized 字段");
	eq("mainImageSizeNote" in panel, false, "§3 面板行不带 mainImageSizeNote 字段");
	ok(!JSON.stringify(panel).includes("基于主图尺寸"), "§3 面板行整行 JSON 里连这四个字都没有");

	const inspected = inspectWorkflows(store, {}, { kind: "edit" }).entries.find((row) => row.name === "shape-edit");
	eq("mainImageSized" in inspected, false, "§3 comfy_inspect 行不带 mainImageSized 字段（模型不会再读到它）");
	eq("mainImageSizeNote" in inspected, false, "§3 comfy_inspect 行不带 mainImageSizeNote 字段");
	/* 只撤尺寸段：改写链与条目设置两段必须还在，证明移除是外科手术而不是把标记机制一起砸了。 */
	ok(inspected.rewriteBypass !== undefined, "§3 同一行的 rewriteBypass 字段照旧（该图有改写链，0.9.8 没动 t30）");
	eqJson(inspected.settingsRaw, { perWorkflow: true, mp: 1.2 }, "§3 同一行的 settingsRaw 照旧（t7 的每条目设置不受影响）");

	const catalog = workflowsCatalogSection(store, {});
	eq(catalog.split("基于主图尺寸").length - 1, 0, "§3 目录段一处标记都不出现（旧套件钉的是标记数 == 判真条目数，现在是 0 == 0）");
	const line = (name) => catalog.split("\n").find((l) => l.includes(`"${name}"`)) ?? "";
	ok(line("shape-edit").includes(" [含改写链，运行时旁路]"), "§3 该条目仍带改写链标记（只撤尺寸段）");
	ok(line("shape-edit").includes(" [mp=1.2]"), "§3 该条目仍带条目设置片段");
	eq(workflowsCatalogSection(store, {}), catalog, "§3 两次渲染逐字节一致（识别那次图链遍历没了，缓存命中与未命中不会给出两种文本）");

	/* 注入发生在 route 层（analyze / save），store 自己不替客户端补行：这里钉的是「旧绑定重读后仍然算得出
	   该补的两行」，route 真的补进去并由 route 校验那一环钉在 verify-edit-size-bindings.mjs §7。 */
	const stored = store.get("shape-edit").bindings ?? [];
	eq(stored.filter((row) => row.ph === "width" || row.ph === "height").length, 0, "§3 直接 store.save 不越权补行（补行是 analyze/save 的职责，不在存储层再藏一份）");
	eqJson(requiredEditSizeBindings(store.graphOf("shape-edit"), "edit", stored).map((row) => `${row.node}.${row.input}->${row.ph}`), ["32.width->width", "32.height->height"], "§3 0.9.8 之前存下的旧绑定重读后仍然算得出该补的两行（老条目升级不丢尺寸）");
	const filled = withRequiredEditSizeBindings(store.graphOf("shape-edit"), "edit", stored);
	eq(filled.length, stored.length + 2, "§3 withRequired 只加两行、不动原有行（补行不是重写）");
	eq(requiredEditSizeBindings(store.graphOf("shape-edit"), "edit", filled).length, 0, "§3 补齐之后再算为空（不重复注入，也不会每存一次多一行）");
} finally {
	rmSync(dir, { recursive: true, force: true });
}

/* ---------- §4 冻结副本整体扫一遍：没有任何一行带字段或标记 ---------- */
{
	const store = createWorkflowStore(FIXTURE_STORE_DIR, { log: quietLog });
	const metas = store.list();
	ok(metas.length >= 4, `§4 冻结副本里有 ${metas.length} 条条目可扫（真数据面足够宽）`);
	for (const meta of metas) {
		const panel = storeRow(store, meta, {});
		eq("mainImageSized" in panel, false, `§4 ${meta.kind}|${meta.name} 面板行不带该字段`);
		eq("mainImageSizeNote" in panel, false, `§4 ${meta.kind}|${meta.name} 面板行不带 note`);
		const forced = requiredEditSizeBindings(store.graphOf(meta.name), meta.kind, meta.bindings ?? []);
		ok(meta.kind === "edit" || forced.length === 0, `§4 ${meta.kind}|${meta.name} 非 edit 一律不注入（当前 ${forced.length} 行）`);
		for (const row of forced) {
			ok(store.graphOf(meta.name)[row.node]?.class_type !== "GetImageSize", `§4 ${meta.name} 的注入行不落向 GetImageSize`);
		}
	}
	const allRows = [];
	for (const kind of ["edit", "image", "video", "outpaint", "tts"]) {
		allRows.push(...inspectWorkflows(store, {}, { kind }).entries);
	}
	eq(allRows.filter((row) => "mainImageSized" in row).length, 0, "§4 comfy_inspect 的每一行都不带该字段");
	eq(workflowsCatalogSection(store, {}).split("基于主图尺寸").length - 1, 0, "§4 目录段对整份冻结副本零标记");
	eq(withRequiredEditSizeBindings(store.graphOf(multislotName), "image", []).length, 0, "§4 同一张图按 image 分类时 withRequired 原样返回空（inject 只在 edit 发生）");
}

/* ---------- §5 旧词表仍在需要它的地方生效：强制绑定不瞄向尺寸产出节点 ---------- */
{
	/* 旧识别靠「输入名 + 类名词表」认尺寸链。识别撤了，词表留着的理由就一个：新的强制绑定必须避开那些
	   节点——它们自己不消费宽高，往它们身上插 width/height 参数等于把一条图片连线当成宽高改。 */
	const producerTargets = [
		{ node: "50", input: "image", why: "GetImageSize 的图输入" },
		{ node: "48", input: "input", why: "ResizeImageMaskNode 的图输入" },
		{ node: "191", input: "image", why: "easy imageSize 的图输入" },
	];
	for (const target of producerTargets) {
		const graph = { ...structuredClone(multislotGraph), "191": { class_type: "easy imageSize", inputs: { image: ["50", 0] } } };
		const binding = { node: target.node, input: target.input, ph: "width" };
		eq(forcedEditSizeBindingOk(graph, binding, "edit"), false, `§5 强制绑定不接受${target.why}（#${target.node}）—— 它是产出尺寸的一方，不是消费宽高的一方`);
	}
	const consumer = { node: "32", input: "width", ph: "width" };
	eq(forcedEditSizeBindingOk(structuredClone(multislotGraph), consumer, "edit"), true, "§5 同一个 ph 落在消费宽高的 #32 上就被接受（词表只排除产出方）");
	const typed = { node: "32", input: "target_width", ph: "width" };
	eq(forcedEditSizeBindingOk({ "32": { class_type: "SomeConditioning", inputs: { target_width: ["50", 0] } } }, typed, "edit"), true, "§5 带限定名的输入 target_width 也算宽高输入（沿用旧识别的输入名口径）");
}

console.log(`verify-main-image-size: all assertions passed (${checks} 项)`);
