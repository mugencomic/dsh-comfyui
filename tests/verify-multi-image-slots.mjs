#!/usr/bin/env node
/* 0.8.6 R6 (t16 需求6) — 多图输入的识别 / 命名 / 运行时映射。
 *
 * Pure-function suite: fixtures are built inline (never the Desktop samples), so it runs on any
 * machine and pins the three family numbering bases:
 *   MiniMaxH3ImageConditioning / TextEncodeQwenImage21  base 1  (main image = image_1, NEVER image_0)
 *   TextEncodeMOSSImageEdit                            base 0
 *   generic edit shape                                  existing suffixes only, cap=maxIndex+1
 * plus the runtime writer (create / overwrite / trim / overflow) and the inspect slot ladder.
 */
import { applyMultiImageSlots, IMAGE_SLOT_PH, multiImageEntryFields, rebindMultiImageInputs } from "../lib/workflows.js";
import { appendImageSlotNames } from "../lib/slots.js";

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

const load = (id, image = "a.png", title = "加载图像") => [id, { class_type: "LoadImage", inputs: { image }, _meta: { title } }];
const resize = (id, up, multiple) => [id, { class_type: "ResizeImageMaskNode", inputs: { image: [`${up}`, 0], multiple: [`${multiple}`, 0] } }];

function minimaxMultislot() {
	return Object.fromEntries([
		load("45", "main.png"),
		resize("56", 45, 1),
		resize("48", 56, 32),
		load("63", "extra0.png"),
		load("64", "extra1.png"),
		load("65", "extra2.png"),
		load("66", "extra3.png"),
		load("67", "extra4.png"),
		["32", { class_type: "MiniMaxH3ImageConditioning", inputs: { prompt: "p", images: undefined, "images.image_0": ["63", 0], "images.image_1": ["48", 0], "images.image_2": ["64", 0], "images.image_3": ["65", 0], "images.image_4": ["66", 0], "images.image_5": ["67", 0] } }],
	]);
}

function minimaxSingle() {
	return Object.fromEntries([
		load("45", "main.png"),
		resize("56", 45, 1),
		resize("48", 56, 32),
		["32", { class_type: "MiniMaxH3ImageConditioning", inputs: { prompt: "p", "images.image_1": ["48", 0] } }],
	]);
}

function moss3() {
	return Object.fromEntries([
		load("8", "main.png"),
		["29", { class_type: "ImageScaleToTotalPixels", inputs: { image: ["8", 0], megapixels: 1 } }],
		load("41", "second.png"),
		load("42", "third.png"),
		["39", { class_type: "TextEncodeMOSSImageEdit", inputs: { prompt: "p", "images.image_0": ["29", 0], "images.image_1": ["41", 0], "images.image_2": ["42", 0] } }],
		["36", { class_type: "TextEncodeMOSSImageEdit", inputs: { prompt: "n", "images.image_0": ["29", 0] } }],
	]);
}

/* Positive 39 and negative 36 both carry one wired slot and share the same root chain. The tie
 * MUST resolve to the larger node id (39), otherwise the second picture is wired into the negative
 * encoder and the negative prompt loses its picture. 37 keeps the pair's links visible. */
function mossSingle() {
	return Object.fromEntries([
		load("8", "main.png"),
		["29", { class_type: "ImageScaleToTotalPixels", inputs: { image: ["8", 0], megapixels: 1 } }],
		["39", { class_type: "TextEncodeMOSSImageEdit", inputs: { prompt: "p", "images.image_0": ["29", 0] } }],
		["36", { class_type: "TextEncodeMOSSImageEdit", inputs: { prompt: "n", "images.image_0": ["29", 0] } }],
		["37", { class_type: "SomeDualEncoderGuider", inputs: { positive: ["39", 0], negative: ["36", 0] } }],
	]);
}

function qwen21() {
	return Object.fromEntries([
		load("470", "one.png"),
		load("475", "two.png"),
		["459:474", { class_type: "TextEncodeQwenImage21", inputs: { prompt: "p", "images.image_1": ["470", 0], "images.image_2": ["475", 0] } }],
	]);
}

function genericSparse() {
	return Object.fromEntries([
		load("70", "a.png"),
		load("71", "b.png"),
		["72", { class_type: "SomeVendorEditEncode", inputs: { prompt: "p", "images.image_0": ["70", 0], "images.image_2": ["71", 0] } }],
	]);
}

function slotKeys(graph, id) {
	return Object.keys(graph[id].inputs).filter((key) => key.startsWith("images.")).sort();
}

/* ---- 1. family detection + numbering bases ------------------------------------------------ */
{
	const g = minimaxMultislot();
	const fields = multiImageEntryFields(g, "edit");
	eq(fields.multiImageInput, true, "minimax multislot is marked");
	eq(fields.imageSlotMax, 8, "class family advertises the full 8-slot ladder");
	eq(fields.multiImageGeneric, false, "class family is not the generic fallback");
	ok(IMAGE_SLOT_PH.length === 8 && IMAGE_SLOT_PH[7] === "image_name8", "IMAGE_SLOT_PH is the 8-name ladder");
}
{
	const g = moss3();
	const fields = multiImageEntryFields(g, "edit");
	eq(fields.multiImageInput, true, "moss is marked");
	ok(slotKeys(g, "39").includes("images.image_0"), "moss fixture starts at image_0");
}
{
	const g = qwen21();
	eq(multiImageEntryFields(g, "edit").multiImageInput, true, "qwen21 is marked");
	ok(!slotKeys(g, "459:474").includes("images.image_0"), "qwen fixture never writes image_0");
}
{
	// A known multi-image CLASS with zero wired slots is still a single/no-image graph; the marker is
	// derived from wiring (doc §4: class node 0 connections => not counted).
	const g = { "1": { class_type: "MiniMaxH3ImageConditioning", inputs: { prompt: "p" } } };
	eqJson(multiImageEntryFields(g, "edit"), {}, "class node with zero wired slots is not marked");
}
{
	// TextEncodeQwenImageEdit / …Plus use fixed widgets (`image` / `image1..3`); they are a different
	// mechanism and must not acquire the marker merely because the node class contains "QwenImage".
	const g = {
		"1": { class_type: "TextEncodeQwenImageEditPlus", inputs: { prompt: "p", image1: ["2", 0], image2: ["3", 0], image3: ["4", 0] } },
		...Object.fromEntries([load("2", "a.png"), load("3", "b.png"), load("4", "c.png")]),
	};
	eqJson(multiImageEntryFields(g, "edit"), {}, "QwenImageEditPlus is not multi-image");
}
{
	// A t2i batch input is not an edit multi-image slot, and `images.image1` (no underscore) is a
	// TextGenerateV2 reference — neither may be marked.
	const t2i = { "1": { class_type: "SomeT2I", inputs: { prompt: "p", "images.image_0": ["2", 0], "images.image_1": ["3", 0] } } };
	eqJson(multiImageEntryFields(t2i, "image"), {}, "kind=image is never multi-image");
	const noUnderscore = { "1": { class_type: "TextGenerateV2", inputs: { prompt: "p", "images.image1": ["2", 0] } } };
	eqJson(multiImageEntryFields(noUnderscore, "edit"), {}, "images.image1 without underscore is not a slot");
}
{
	// Generic fallback needs >=2 wired slots AND a prompt-ish input; cap = maxIndex + 1 (NEVER compressed).
	const g = genericSparse();
	const fields = multiImageEntryFields(g, "edit");
	eq(fields.multiImageInput, true, "generic sparse shape is marked");
	eq(fields.imageSlotMax, 3, "generic cap is maxIndex+1 (0,2 => 3)");
	eq(fields.multiImageGeneric, true, "generic fallback flag is set");
	const noPrompt = { "1": { class_type: "SomeVendorEditEncode", inputs: { foo: "p", "images.image_0": ["2", 0], "images.image_1": ["3", 0] } }, ...Object.fromEntries([load("2"), load("3")]) };
	eqJson(multiImageEntryFields(noPrompt, "edit"), {}, "generic shape without prompt/text is not marked");
}

/* ---- 2. rebind: canonical numbering, idempotency, sparse generic --------------------------- */
{
	const g = minimaxMultislot();
	const result = rebindMultiImageInputs(g, "edit");
	eq(result.changed, true, "minimax rebind changes the keys");
	eq(result.truncated, 0, "minimax rebind truncates nothing");
	eqJson(slotKeys(g, "32"), ["images.image_1", "images.image_2", "images.image_3", "images.image_4", "images.image_5", "images.image_6"], "minimax slots become image_1..image_6");
	// The main picture is LoadImage 45 behind two resizes; the extra LoadImage 63 was image_0.
	eq(g["32"].inputs["images.image_1"][0], "48", "rank 0 stays wired to the resize chain");
	eq(g["32"].inputs["images.image_2"][0], "63", "image_0 wire is promoted to image_2");
	const second = rebindMultiImageInputs(g, "edit");
	eq(second.changed, false, "minimax rebind is idempotent");
}
{
	const g = minimaxSingle();
	const before = JSON.stringify(g);
	const result = rebindMultiImageInputs(g, "edit");
	eq(result.changed, false, "single-image minimax rebind is a no-op");
	eq(JSON.stringify(g), before, "single-image minimax graph bytes unchanged");
	eqJson(slotKeys(g, "32"), ["images.image_1"], "single-image minimax keeps only image_1");
}
{
	const g = moss3();
	rebindMultiImageInputs(g, "edit");
	eqJson(slotKeys(g, "39"), ["images.image_0", "images.image_1", "images.image_2"], "moss keeps base-0 numbering");
	eq(g["39"].inputs["images.image_0"][0], "29", "moss rank 0 stays on the scale chain");
}
{
	const g = qwen21();
	rebindMultiImageInputs(g, "edit");
	eqJson(slotKeys(g, "459:474"), ["images.image_1", "images.image_2"], "qwen keeps base-1 numbering");
}
{
	const g = genericSparse();
	const result = rebindMultiImageInputs(g, "edit");
	eqJson(slotKeys(g, "72"), ["images.image_0", "images.image_2"], "generic sparse suffix SET is preserved, never compressed");
	eq(result.truncated, 0, "generic sparse rebind truncates nothing");
}
{
	// A class node that illegally carries image_0 (or a gap) is normalized to image_1..k.
	const g = { "1": { class_type: "MiniMaxH3ImageConditioning", inputs: { prompt: "p", "images.image_0": ["2", 0], "images.image_2": ["3", 0] } }, ...Object.fromEntries([load("2", "a.png"), load("3", "b.png")]) };
	rebindMultiImageInputs(g, "edit");
	eqJson(slotKeys(g, "1"), ["images.image_1", "images.image_2"], "miniMax image_0/gap is renumbered to image_1/image_2");
}

/* ---- 3. runtime writer: order, creation, trim, overflow ----------------------------------- */
{
	const g = minimaxMultislot();
	const result = applyMultiImageSlots(g, { image_name: "main.png", image_name2: "b.png", image_name3: "c.png" }, []);
	eq(result.applied, true, "apply reports applied");
	eq(result.count, 3, "apply counts three supplied images");
	eqJson(slotKeys(g, "32"), ["images.image_1", "images.image_2", "images.image_3"], "apply trims unwired extra slots");
	eq(g["45"].inputs.image, "main.png", "main image lands on the root LoadImage behind the resize chain");
	eq(g["63"].inputs.image, "b.png", "image_name2 lands on the second slot's root");
	eq(g["64"].inputs.image, "c.png", "image_name3 lands on the third slot's root");
	eq(g["65"], undefined, "unused extra loader is removed");
}
{
	const g = minimaxSingle();
	const result = applyMultiImageSlots(g, { image_name: "main.png", image_name2: "second.png" }, []);
	eq(result.count, 2, "single-slot import accepts a second image");
	eq(result.nodes.length, 1, "single-slot import creates one loader");
	const created = g[result.nodes[0]];
	ok(created !== undefined && created.class_type === "LoadImage", "created node is a LoadImage");
	eq(g["32"].inputs["images.image_2"][0], result.nodes[0], "created loader is wired to image_2");
	eq(created.inputs.image, "second.png", "created loader gets the second file");
}
{
	const g = moss3();
	applyMultiImageSlots(g, { image_name: "main.png", image_name2: "second.png" }, []);
	eq(g["8"].inputs.image, "main.png", "moss main image lands on image_0's scale chain root");
	eq(g["41"].inputs.image, "second.png", "moss second image lands on image_1's root");
	eq(g["39"].inputs["images.image_2"], undefined, "moss unused third slot is trimmed");
	eq(g["42"], undefined, "moss unused third loader is deleted");
}
{
	const g = genericSparse();
	const beforeKeys = slotKeys(g, "72");
	const beforeRoot0 = g["70"].inputs.image;
	const beforeRoot2 = g["71"].inputs.image;
	const result = applyMultiImageSlots(g, { image_name: "a.png", image_name2: "b.png" }, []);
	eq(result.cap, 2, "generic runtime cap is the number of wired slots, not the display maxIndex+1");
	eqJson(slotKeys(g, "72"), beforeKeys, "generic runtime never adds a suffix ({0,2} stays {0,2})");
	eq(g["70"].inputs.image, "a.png", "generic slot 0 gets the main picture");
	eq(g["71"].inputs.image, "b.png", "generic slot 2 gets the second picture");
	eq(g["70"].inputs.image, beforeRoot0, "generic slot 0 root mapping is unchanged");
	eq(g["71"].inputs.image, beforeRoot2, "generic slot 2 root mapping is unchanged");
	eqJson(result.nodes, [], "generic runtime creates no node");
}
{
	const g = genericSparse();
	let threw = null;
	try {
		applyMultiImageSlots(g, { image_name: "a.png", image_name2: "b.png", image_name3: "c.png" }, []);
	} catch (error) {
		threw = error;
	}
	ok(threw instanceof Error && threw.code === "MULTI_IMAGE_OVERFLOW", "generic {0,2} with 3 images throws MULTI_IMAGE_OVERFLOW");
	ok(threw !== null && /已连槽位 image_0 \/ image_2，共 2 张/.test(threw.message), "generic overflow lists the real wired slots and count");
}
{
	const g = genericSparse();
	let threw = null;
	try {
		applyMultiImageSlots(g, { image_name: "a.png", image_name2: "b.png", image_name3: "c.png", image_name4: "d.png" }, []);
	} catch (error) {
		threw = error;
	}
	ok(threw instanceof Error && threw.code === "MULTI_IMAGE_OVERFLOW", "generic overflow throws MULTI_IMAGE_OVERFLOW");
	ok(threw !== null && /共 2 张/.test(threw.message), "overflow error names the wired count in Chinese");
}
{
	// Tie between the two MOSS encoders (39 positive / 36 negative, same one wired slot): the
	// larger node id wins, so image_name2 grows the positive encoder while 36 keeps only image_0.
	const g = mossSingle();
	const result = applyMultiImageSlots(g, { image_name: "a.png", image_name2: "b.png" }, []);
	eq(result.count, 2, "moss single fixture accepts a second image");
	const created = g[result.nodes[0]];
	ok(created !== undefined && created.class_type === "LoadImage", "tie-break creates one LoadImage for the second picture");
	eq(created.inputs.image, "b.png", "created loader gets the second file");
	eq(g["39"].inputs["images.image_1"]?.[0], result.nodes[0], "39.images.image_1 points at the created LoadImage");
	eq(g["39"].inputs["images.image_0"]?.[0], "29", "39 keeps image_0 on the shared scale chain");
	eqJson(slotKeys(g, "36"), ["images.image_0"], "36 still carries only image_0");
	eq(g["36"].inputs["images.image_0"]?.[0], "29", "36 image_0 still points at the shared root");
	eq(g["37"].inputs.positive?.[0], "39", "37.positive still maps to 39");
	eq(g["37"].inputs.negative?.[0], "36", "37.negative still maps to 36");
}
{
	const g = minimaxSingle();
	const result = applyMultiImageSlots(g, {}, []);
	eq(result.applied, false, "no supplied image is a no-op");
}

/* ---- 4. inspect slot ladder ---------------------------------------------------------------- */
{
	const slots = [{ ph: "prompt", node: "1", input: "prompt" }, { ph: "image_name", node: "45", input: "image" }];
	const names = appendImageSlotNames(slots, 8).map((slot) => slot.ph);
	eqJson(names, ["prompt", "image_name", "image_name2", "image_name3", "image_name4", "image_name5", "image_name6", "image_name7", "image_name8"], "inspect appends image_name2..name8 after the existing order");
	eq(slots.length, 2, "appendImageSlotNames does not mutate its input");
	const capped = appendImageSlotNames([{ ph: "image_name" }], 3).map((slot) => slot.ph);
	eqJson(capped, ["image_name", "image_name2", "image_name3"], "cap 3 appends only up to image_name3");
}

console.log(`verify-multi-image-slots: ${assertions} assertions, ${failed} failed`);
if (failed > 0) process.exit(1);