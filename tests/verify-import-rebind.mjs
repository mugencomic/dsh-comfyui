#!/usr/bin/env node
/* 0.8.6 R6 (t16 需求6) — 导入期的「序号重绑」与标记落盘。
 *
 * End-to-end through the real store + inspect path in a throwaway store dir:
 *   - a multi-image import is renumbered on save and the graph on disk matches index.json;
 *   - a second save is byte-idempotent (no churn, no extra nodes);
 *   - a single-image import gains no marker, no slots beyond its own, no extra node;
 *   - a generic sparse graph keeps its suffix SET and stores cap=maxIndex+1;
 *   - an unmarked entry's inspect output is unchanged (no image_name5..8, no new fields).
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { inspectWorkflows } from "../lib/inspect.js";
import { storeRow } from "../lib/routes/workflows.js";
import { autoBind, createWorkflowStore } from "../lib/workflows.js";
/* 0.9.5 t21：§5 要一份真机旧条目，原来直接读【工作区活 store/】（还顺带依赖启动目录 = process.cwd()）。
   store/ 是运行副本，用户在面板改一次条目名这里就 ENOENT ⇒ 改读 tests/fixtures/0.9.5-bundled-data 的冻结夹具。 */
import { FIXTURE_STORE_DIR, fixtureSelfCheck } from "./fixtures/0.9.5-bundled-data/bundled-fixture.mjs";

let assertions = 0;
let failed = 0;
function ok(condition, what) {
	assertions += 1;
	if (condition) return;
	failed += 1;
	console.error(`FAIL ${what}`);
}
function eq(actual, expected, what) {
	ok(actual === expected, `${what} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
}
function eqJson(actual, expected, what) {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	ok(a === b, `${what} (expected ${b}, got ${a})`);
}
function hashFile(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

const dir = mkdtempSync(join(tmpdir(), "dsh-multi-image-"));
const log = { warn() {} };
const config = {};

const load = (id, image = "a.png") => [id, { class_type: "LoadImage", inputs: { image } }];

function minimaxMultislot() {
	return Object.fromEntries([
		...["45", "63", "64", "65", "66", "67"].map((id, index) => load(id, `pic${index}.png`)),
		["56", { class_type: "ResizeImageMaskNode", inputs: { image: ["45", 0], multiple: 1 } }],
		["48", { class_type: "ResizeImageMaskNode", inputs: { image: ["56", 0], multiple: 32 } }],
		["32", { class_type: "MiniMaxH3ImageConditioning", inputs: { prompt: "p", "images.image_0": ["63", 0], "images.image_1": ["48", 0], "images.image_2": ["64", 0], "images.image_3": ["65", 0], "images.image_4": ["66", 0], "images.image_5": ["67", 0] } }],
	]);
}

function minimaxSingle() {
	return Object.fromEntries([
		load("45", "main.png"),
		["56", { class_type: "ResizeImageMaskNode", inputs: { image: ["45", 0], multiple: 1 } }],
		["48", { class_type: "ResizeImageMaskNode", inputs: { image: ["56", 0], multiple: 32 } }],
		["32", { class_type: "MiniMaxH3ImageConditioning", inputs: { prompt: "p", "images.image_1": ["48", 0] } }],
	]);
}

function genericSparse() {
	return Object.fromEntries([
		load("70", "a.png"),
		load("71", "b.png"),
		["72", { class_type: "SomeVendorEditEncode", inputs: { prompt: "p", "images.image_0": ["70", 0], "images.image_2": ["71", 0] } }],
	]);
}

function t2i() {
	return Object.fromEntries([
		load("1", "a.png"),
		load("2", "b.png"),
		["3", { class_type: "SomeT2I", inputs: { prompt: "p", "images.image_0": ["1", 0], "images.image_1": ["2", 0] } }],
	]);
}

try {
	/* ---- 1. minimax multislot: save rebinds, marker lands, second save is a byte no-op -------- */
	const store = createWorkflowStore(dir, { log });
	const multislot = minimaxMultislot();
	const bindings = autoBind(multislot, "edit");
	store.save({ name: "mini-multi", kind: "edit", graph: multislot, bindings });
	const graphPath = join(dir, "workflows", "edit", "mini-multi.json");
	eqJson(Object.keys(JSON.parse(readFileSync(graphPath, "utf8"))["32"].inputs).filter((key) => key.startsWith("images.")).sort(), ["images.image_1", "images.image_2", "images.image_3", "images.image_4", "images.image_5", "images.image_6"], "saved graph carries image_1..image_6 (no image_0)");
	const indexAfterFirst = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
	eq(indexAfterFirst.entries["mini-multi"].multiImageInput, true, "index records multiImageInput:true");
	eq(indexAfterFirst.entries["mini-multi"].imageSlotMax, 8, "index records imageSlotMax:8");
	const graphHash = hashFile(graphPath);
	store.save({ name: "mini-multi", kind: "edit", graph: JSON.parse(readFileSync(graphPath, "utf8")), bindings });
	eq(hashFile(graphPath), graphHash, "second save leaves the graph file byte-identical");

	const inspected = inspectWorkflows(store, config, { kind: "edit", workflow: "mini-multi", settingsStore: null });
	const row = inspected.entries[0];
	eq(row.multiImageInput, true, "inspect marks the entry");
	eq(row.imageSlotMax, 8, "inspect exposes imageSlotMax");
	ok(typeof row.multiImageNote === "string" && row.multiImageNote.includes("image_name8"), "inspect note names the ladder");
	ok(row.slotNames.includes("image_name5") && row.slotNames.includes("image_name8"), "inspect slotNames includes image_name5..8");
	ok(row.slots.includes("image_name5"), "inspect slots label includes the appended name");
	/* multiImageGeneric is inspect-internal only: the public store row (panel/list/meta response)
	 * must never expose it. */
	const publicRow = storeRow(store, store.get("mini-multi"), config, null);
	ok(!Object.prototype.hasOwnProperty.call(publicRow, "multiImageGeneric"), "storeRow does not leak multiImageGeneric");
	eq(publicRow.multiImageInput, true, "storeRow still exposes multiImageInput");
	eq(publicRow.imageSlotMax, 8, "storeRow still exposes imageSlotMax");

	/* ---- 2. single-image import: no marker, no extra slot, graph untouched -------------------- */
	const single = minimaxSingle();
	store.save({ name: "mini-single", kind: "edit", graph: single, bindings: autoBind(single, "edit") });
	const singleIndex = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
	eq(singleIndex.entries["mini-single"].multiImageInput, true, "single-image class entry is still marked (it can grow)");
	eq(singleIndex.entries["mini-single"].imageSlotMax, 8, "single-image class entry advertises the class ceiling");
	const singleGraph = JSON.parse(readFileSync(join(dir, "workflows", "edit", "mini-single.json"), "utf8"));
	eqJson(Object.keys(singleGraph["32"].inputs).filter((key) => key.startsWith("images.")), ["images.image_1"], "single-image graph keeps only image_1");
	ok(!Object.keys(singleGraph).some((id) => id.startsWith("dsh_image_slot_")), "single-image import creates no loader");
	const singleRow = inspectWorkflows(store, config, { kind: "edit", workflow: "mini-single", settingsStore: null }).entries[0];
	ok(singleRow.slotNames.includes("image_name2") && singleRow.slotNames.includes("image_name8"), "single-image entry advertises growable names");

	/* ---- 3. generic sparse graph: suffix set preserved, cap=maxIndex+1 ----------------------- */
	const generic = genericSparse();
	store.save({ name: "vendor-edit", kind: "edit", graph: generic, bindings: autoBind(generic, "edit") });
	const genericIndex = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
	eq(genericIndex.entries["vendor-edit"].imageSlotMax, 3, "generic entry stores cap maxIndex+1");
	const genericGraph = JSON.parse(readFileSync(join(dir, "workflows", "edit", "vendor-edit.json"), "utf8"));
	eqJson(Object.keys(genericGraph["72"].inputs).filter((key) => key.startsWith("images.")).sort(), ["images.image_0", "images.image_2"], "generic suffix SET is not compressed by save");
	const genericRow = inspectWorkflows(store, config, { kind: "edit", workflow: "vendor-edit", settingsStore: null }).entries[0];
	ok(typeof genericRow.multiImageNote === "string" && genericRow.multiImageNote.includes("按已连槽位识别"), "generic note says it only sees wired slots");
	ok(!genericRow.slotNames.includes("image_name5"), "generic cap 3 does not advertise image_name5");

	/* ---- 4. unmarked / non-edit entry: inspect output unchanged -------------------------------- */
	const image = t2i();
	store.save({ name: "plain-t2i", kind: "image", graph: image, bindings: autoBind(image, "image") });
	const imageIndex = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
	eq(imageIndex.entries["plain-t2i"].multiImageInput, undefined, "kind=image writes no marker key");
	const imageRow = inspectWorkflows(store, config, { kind: "image", workflow: "plain-t2i", settingsStore: null }).entries[0];
	eq(imageRow.multiImageInput, undefined, "kind=image inspect has no multiImageInput field");
	eq(imageRow.imageSlotMax, undefined, "kind=image inspect has no imageSlotMax field");
	ok(!imageRow.slotNames.includes("image_name5"), "kind=image slotNames gains no 5..8 names");

	/* ---- 5. legacy qwen21-edit4slot: image_1..4 kept, marker added, no renumber ---------------- */
	/* 夹具自检：这一节要的是「出厂那份旧条目」，所以先把夹具本身钉住（缺文件/字节变了都要点名）。 */
	const fxCheck = fixtureSelfCheck();
	ok(fxCheck.ok, `夹具自检：tests/fixtures/0.9.5-bundled-data 的 ${fxCheck.files} 枚逐字节对得上清单（${fxCheck.problems.slice(0, 3).join("；") || "无异常"}）`);
	const legacy = JSON.parse(readFileSync(join(FIXTURE_STORE_DIR, "workflows", "edit", "qwen21-edit4slot.json"), "utf8"));
	store.save({ name: "legacy-4slot", kind: "edit", graph: legacy, bindings: autoBind(legacy, "edit") });
	const legacyGraph = JSON.parse(readFileSync(join(dir, "workflows", "edit", "legacy-4slot.json"), "utf8"));
	const legacyNode = Object.values(legacyGraph).find((node) => node.class_type === "TextEncodeQwenImage21");
	eqJson(Object.keys(legacyNode.inputs).filter((key) => key.startsWith("images.")).sort(), ["images.image_1", "images.image_2", "images.image_3", "images.image_4"], "legacy qwen21-edit4slot keeps image_1..4");
} finally {
	rmSync(dir, { recursive: true, force: true });
}

console.log(`verify-import-rebind: ${assertions} assertions, ${failed} failed`);
if (failed > 0) process.exit(1);