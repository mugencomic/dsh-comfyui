#!/usr/bin/env node
/*
 * 0.6.0 t2 — R18: a prompt that only exists behind a wire.
 *
 * The user's minimax-h3-edit graph (真机 export, workflows/minimax-h3-edit.json) wires
 * MiniMaxH3ReferenceToVideo.prompt (#178) to a PrimitiveStringMultiline node (#279) they renamed
 * 「Text (System Prompt)」 and filled with 10 308 chars of authored rewriting instructions. Every
 * prompt rule before R18 needs an UNWIRED prompt string — `scanInputs` only collects unwired
 * scalars — and both the system-ish title test and LONG_STRING_CHARS=400 would have excluded that
 * value anyway. So autoBind offered no `prompt` at all: comfy_edit's `prompt` parameter had nothing
 * to write into, which is exactly what the user reported.
 *
 * R18 traces the link one hop and binds the SOURCE node's own scalar string, because that is where a
 * placeholder has to be written for the wire to carry it. These checks pin both halves: the traced
 * binding on the real graph, and the fact that R2/R3/R3b/R3c still win whenever they have something
 * to bind (the six shipped graphs each keep their bindings byte-for-byte).
 *
 * Pure unit test: no network, no ComfyUI, nothing written anywhere.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { applyBindings, autoBind, createWorkflowStore } from "../lib/workflows.js";
import { deriveSlots, slotNames } from "../lib/slots.js";

let checks = 0;
const ok = (cond, what) => {
	checks += 1;
	assert.ok(cond, what);
};
const eq = (actual, expected, what) => {
	checks += 1;
	assert.equal(actual, expected, `${what} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
};
const eqJson = (actual, expected, what) => {
	checks += 1;
	assert.deepEqual(actual, expected, `${what} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
};

const read = (...parts) => readFileSync(new URL(`../${parts.join("/")}`, import.meta.url), "utf8");
const phs = (list) => list.map((row) => `${row.node}.${row.input}->${row.ph}`);
const promptRows = (list) => list.filter((row) => row.ph === "prompt");
const graphOf = (...parts) => JSON.parse(read(...parts));

/* ---------------------------------------------------------------- 1) the real graph, as exported */
{
	const graph = graphOf("workflows", "minimax-h3-edit.json");
	eq(graph["178"].class_type, "MiniMaxH3ReferenceToVideo", "178 is the minimax H3 conditioning node");
	eqJson(graph["178"].inputs.prompt, ["279", 0], "…and its prompt is WIRED to #279 slot 0");
	eq(graph["279"].class_type, "PrimitiveStringMultiline", "279 is a multiline string node, not a Text node (R3c's class test misses it)");
	eq(graph["279"]._meta.title, "Text (System Prompt)", "…whose title names a system prompt (autoBindExcluded would drop it by name)");
	eq(graph["279"].inputs.value.length, 10308, "…carrying 10 308 chars (LONG_STRING_CHARS=400 would drop it by length)");
	ok(graph["279"].inputs.value.length > 400, "…and the acceptance wording: a >400-char system prompt is still recognised");

	const bound = autoBind(graph, "edit");
	eq(promptRows(bound).length, 1, "exactly one prompt binding — R18 never double-claims the ph");
	eqJson(promptRows(bound)[0], { node: "279", input: "value", ph: "prompt" }, "R18: #178.prompt ← #279.value");
	/* 0.9.8 需求① flipped this one: the wired target used to be untouchable (binding it would cut a wire the
	   plugin needed). For kind=edit the width/height wires are exactly what must be cut, so R21 binds them and
	   leaves every other input of #178 alone. */
	eqJson(bound.filter((row) => row.node === "178").map((row) => `${row.node}.${row.input}->${row.ph}`), ["178.width->width", "178.height->height"], "0.9.8 需求①: #178 IS bound now — width/height only, which is the wire that gets cut");
	eqJson(
		phs(bound),
		["40.image->image_name", "41.image->image_name2", "280.image->image_name3", "281.image->image_name4", "279.value->prompt", "12.noise_seed->seed", "14.steps->steps", "14.denoise->denoise", "146.upscale_method->resize_algorithm", "178.width->width", "178.height->height"],
		"R1's image ladder + R5/R6/R7 still fire next to R18 — and the forced size rows land last. 0.9.10 R1/R23 adds exactly one row here (#146 ImageScaleToTotalPixels.upscale_method → resize_algorithm, sitting after R9 and before the forced size rows); nothing else was invented",
	);
	eqJson(bound.filter((row) => row.ph === "width" || row.ph === "height").map((row) => `${row.node}.${row.input}->${row.ph}`), ["178.width->width", "178.height->height"], "R8/R9/R10 still guess nothing on this graph (no scalar size carrier) — the only size rows are the forced ones, which is what replaced t6's 「基于主图尺寸」 marker");
	eqJson(
		phs(autoBind(graph, "video")),
		["40.image->image_name", "41.image->image_name2", "280.image->image_name3", "281.image->image_name4", "279.value->prompt", "12.noise_seed->seed", "14.steps->steps", "146.upscale_method->resize_algorithm"],
		"kind=video traces the same wire (denoise and the forced size rows are the edit-only rules here; video gets no size row, and 0.9.10's only addition is the #146 resize_algorithm row)",
	);
	ok(promptRows(autoBind(graph, "image")).length === 1 && promptRows(autoBind(graph, "tts")).length === 1, "the traced prompt is offered for every kind, not just edit/video");

	/* what a saved store row would carry: the ph must show up in the slot list the panel/comfy_inspect read */
	const scratch = mkdtempSync(join(tmpdir(), "dsh-minimax-prompt-"));
	try {
		const store = createWorkflowStore(join(scratch, "store"), { log: { warn: () => {}, log: () => {} } });
		store.save({ name: "minimax-h3-edit", kind: "edit", graph, bindings: bound, defaults: {}, tags: [], order: 10 });
		eqJson(
			slotNames(deriveSlots(store.graphOf("minimax-h3-edit"), store.get("minimax-h3-edit").bindings)),
			["image_name", "image_name2", "image_name3", "image_name4", "prompt", "seed", "steps", "denoise", "resize_algorithm", "width", "height"],
			/* 0.9.8 需求①：edit 条目强制注入的 width/height 也是正式绑定，所以它们跟着变成正式槽位 ——
			   面板与 comfy_inspect 从此看得见这个条目的宽高旋钮（旧契约里这两个槽位根本不存在，因为宽高只能来自图）。
			   0.9.10 R1/R23：#146 [ImageScaleToTotalPixels] 的 upscale_method 也是正式绑定 ⇒ resize_algorithm 同样
			   升为正式槽位（它排在 R21 强制宽高之前，因为 R23 在 R9 之后、R10 之前出手）。 */
			"deriveSlots 把回溯来的 prompt 当成正式槽位上报（面板/comfy_inspect 同一个口径）；forced width/height 同样升为槽位；0.9.10 起 #146 的 resize_algorithm 也在其中",
		);
		eqJson(store.get("minimax-h3-edit").bindings.find((row) => row.ph === "prompt"), { node: "279", input: "value", ph: "prompt" }, "存盘的绑定行就是回溯来的那一条（重启后仍然指向 #279.value）");
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/* ----------------------------------------------- 2) the placeholder lands where the wire reads from */
{
	const graph = graphOf("workflows", "minimax-h3-edit.json");
	const bound = autoBind(graph, "edit");
	const run = structuredClone(graph);
	applyBindings(run, bound, { prompt: "把参考图里的猫换成同一姿势的狗", image_name: "user-photo.png", seed: 7, steps: 6, denoise: 0.8 });
	eq(run["279"].inputs.value, "把参考图里的猫换成同一姿势的狗", "a prompt param writes into #279.value — the input the wire feeds into #178.prompt");
	eqJson(run["178"].inputs.prompt, ["279", 0], "…and the wire itself is untouched (the graph still runs)");
	eq(run["40"].inputs.image, "user-photo.png", "image_name lands on the first LoadImage (R1 unchanged)");
	eq(run["12"].inputs.noise_seed, 7, "…with the seed still moving the RandomNoise node");
	eq(run["14"].inputs.steps, 6, "…and BasicScheduler.steps");
	eq(run["14"].inputs.denoise, 0.8, "…and the edit-only denoise knob");
	eq(run["178"].inputs.length, 22, "an unbound param leaves the author's value alone (#178.length stays 22)");

	const reroll = structuredClone(graph);
	applyBindings(reroll, bound, { seed: 3 });
	eq(reroll["279"].inputs.value.length, 10308, "no prompt param → the 10 308-char system prompt survives verbatim");
	ok(reroll["279"].inputs.value.startsWith("# Image Prompt Rewriting Expert"), "…starting with the author's own heading (the example ships intact)");
	ok(reroll["279"].inputs.value.includes("## Step 8 — Close with the whole frame"), "…including the later sections, i.e. the copy is not truncated");
	eq(run["197"].class_type, "PreviewImage", "the graph keeps its PreviewImage node (output filtering is t5's job, not this rule's)");
}

/* ------------------------- 3) synthetic graphs: the older prompt rules keep priority over R18 */
{
	/* R3c: a bare Text node titled 文本 still wins, long value and all. */
	const r3c = {
		1: { class_type: "Text", _meta: { title: "文本" }, inputs: { text: "A".repeat(900) } },
		2: { class_type: "FutureRefToVideo", inputs: { prompt: ["9", 0] } },
		9: { class_type: "PrimitiveStringMultiline", _meta: { title: "Text (System Prompt)" }, inputs: { value: "B".repeat(900) } },
	};
	const r3cBound = autoBind(r3c, "video");
	eqJson(promptRows(r3cBound), [{ node: "1", input: "text", ph: "prompt" }], "R3c still claims `prompt` before R18 — the wired source is left alone");

	/* R2: the PE chain's switch fallback still wins. */
	const r2 = {
		1: { class_type: "ComfySwitchNode", inputs: { on_false: "user prompt", on_true: "other branch", switch: ["5", 0] } },
		2: { class_type: "FutureRefToVideo", inputs: { prompt: ["9", 0] } },
		9: { class_type: "PrimitiveStringMultiline", _meta: { title: "Text (System Prompt)" }, inputs: { value: "C".repeat(900) } },
	};
	eqJson(promptRows(autoBind(r2, "video")), [{ node: "1", input: "on_false", ph: "prompt" }], "R2 wins whenever the switch node has a string to bind");

	/* R3: a TextEncode* prompt still wins. */
	const r3 = {
		1: { class_type: "TextEncodeClip", inputs: { prompt: "unwired encoder prompt", text: "clip side" } },
		2: { class_type: "FutureRefToVideo", inputs: { prompt: ["9", 0] } },
		9: { class_type: "StringBox", inputs: { value: "traced but unused" } },
	};
	eqJson(promptRows(autoBind(r3, "video")), [{ node: "1", input: "prompt", ph: "prompt" }], "R3 wins over the traced wire when an unwired TextEncode prompt exists");

	/* R3b: an easy-positive / `positive` string still wins. */
	const r3b = {
		1: { class_type: "easyPositive", inputs: { positive: "a cat at the window" } },
		2: { class_type: "FutureRefToVideo", inputs: { prompt: ["9", 0] } },
		9: { class_type: "StringBox", inputs: { value: "traced but unused" } },
	};
	eqJson(promptRows(autoBind(r3b, "video")), [{ node: "1", input: "positive", ph: "prompt" }], "R3b still fires first — and an unwired `positive` is not stolen by R18");

	/* R4..R17 unchanged on a graph that also carries a traced wire: the negative ph is still R4's. */
	const r4 = {
		1: { class_type: "TextEncodeClip", inputs: { prompt: "p", negative: "bad hands" } },
		2: { class_type: "FutureRefToVideo", inputs: { prompt: ["9", 0] } },
		9: { class_type: "StringBox", inputs: { value: "sys" } },
	};
	const r4Bound = autoBind(r4, "video");
	eqJson(promptRows(r4Bound), [{ node: "1", input: "prompt", ph: "prompt" }], "R3 takes the unwired prompt…");
	eqJson(r4Bound.filter((row) => row.ph === "negative"), [{ node: "1", input: "negative", ph: "negative" }], "…and R4 keeps the negative slot untouched by R18");
}

/* --------------------------------------------------- 4) the traced rule itself: keys, gates, misses */
{
	const traced = (sourceInputs, targetInput = "prompt") => ({
		2: { class_type: "SomeFutureConditioner", inputs: { [targetInput]: ["9", 0] } },
		9: { class_type: "StringBoxOfAnyKind", _meta: { title: "提示词" }, inputs: sourceInputs },
	});
	eqJson(promptRows(autoBind(traced({ value: "V", text: "T", string: "S", prompt: "P" }), "video")), [{ node: "9", input: "value", ph: "prompt" }], "key priority: value wins over text/string/prompt");
	eqJson(promptRows(autoBind(traced({ text: "T", string: "S" }), "video")), [{ node: "9", input: "text", ph: "prompt" }], "…then text");
	eqJson(promptRows(autoBind(traced({ string: "S", prompt: "P" }), "video")), [{ node: "9", input: "string", ph: "prompt" }], "…then string");
	eqJson(promptRows(autoBind(traced({ prompt: "P" }), "video")), [{ node: "9", input: "prompt", ph: "prompt" }], "…then prompt");
	eqJson(promptRows(autoBind(traced({ value: "one hop is enough — no class test anywhere" }), "positive_prompt")), [{ node: "9", input: "value", ph: "prompt" }], "positive_prompt is a prompt target too (class-agnostic at both ends)");
	eqJson(promptRows(autoBind(traced({ value: "S".repeat(5000) }), "video")), [{ node: "9", input: "value", ph: "prompt" }], "a 5000-char traced source is still bound — R18 is not length-gated");
	eq(promptRows(autoBind({ 9: { class_type: "StringBox", _meta: { title: "Text (System Prompt)" }, inputs: { value: "sys" } }, 2: { class_type: "X", inputs: { prompt: ["9", 0] } } }, "video")).length, 1, "…and a system-titled source is allowed when it is the traced one (the exclusion is per input, not per rule)");

	ok(promptRows(autoBind(traced({ value: 42 }), "video")).length === 0, "a numeric scalar is not a prompt (no placeholder written into an INT)");
	ok(promptRows(autoBind(traced({ value: "   " }), "video")).length === 0, "a blank string is not a prompt either");
	ok(promptRows(autoBind(traced({ other: "no candidate key" }), "video")).length === 0, "a source without a value/text/string/prompt input stays unbound");
	ok(promptRows(autoBind({ 2: { class_type: "UnifiedTTSTextNode", inputs: { text: ["9", 0] } }, 9: { class_type: "StringBox", inputs: { value: "not a prompt" } } }, "tts")).length === 0, "a wired TTS `text` is NOT swept into the prompt rule (target names only prompt/positive/positive_prompt)");
	ok(promptRows(autoBind({ 2: { class_type: "X", inputs: { sfx_prompt: ["9", 0] } }, 9: { class_type: "StringBox", inputs: { value: "no" } } }, "video")).length === 0, "a suffixed input name (sfx_prompt) is not a prompt target");
	ok(promptRows(autoBind({ 2: { class_type: "X", inputs: { prompt: ["2", 0] } } }, "video")).length === 0, "a self-link is not traced (no infinite hop, no garbage binding)");
	ok(promptRows(autoBind({ 2: { class_type: "X", inputs: { prompt: ["9", 0] } }, 9: { class_type: "StringBox", inputs: { value: ["8", 0] } }, 8: { class_type: "StringBox", inputs: { value: "two hops away" } } }, "video")).length === 0, "the trace is ONE hop: a source whose own value is wired stays candidate-only");

	/* two wires → one ph: the first target in graph order claims it, the other stays a candidate */
	const twoWires = {
		2: { class_type: "FirstConditioner", inputs: { prompt: ["9", 0] } },
		3: { class_type: "SecondConditioner", inputs: { prompt: ["10", 0] } },
		9: { class_type: "StringBox", inputs: { value: "first" } },
		10: { class_type: "StringBox", inputs: { value: "second" } },
	};
	const twoBound = autoBind(twoWires, "video");
	eq(promptRows(twoBound).length, 1, "two wired prompt inputs still get exactly one prompt ph");
	eqJson(promptRows(twoBound)[0], { node: "9", input: "value", ph: "prompt" }, "…and it is the first wire in graph order (never a second claimant)");

	/* one source behind TWO wires: only the priority key gets the ph, never a sibling key */
	const sharedSource = {
		2: { class_type: "FirstConditioner", inputs: { prompt: ["9", 0] } },
		3: { class_type: "SecondConditioner", inputs: { prompt: ["9", 0] } },
		9: { class_type: "StringBox", inputs: { value: "the wire reads this one", text: "sneaky sibling" } },
	};
	const sharedBound = autoBind(sharedSource, "video");
	eq(promptRows(sharedBound).length, 1, "同一个源节点接两条连线，仍然只有一个 prompt ph");
	eqJson(promptRows(sharedBound)[0], { node: "9", input: "value", ph: "prompt" }, "…绑的是连线真正读取的 value");
	ok(!sharedBound.some((row) => row.node === "9" && row.input === "text"), "…不会退到同节点的兄弟键：绑到连线读不到的输入 = 静默失效，不如不绑");

	/* a wired INT constant is a wiring mistake, not a prompt: writing a string there breaks the run */
	ok(promptRows(autoBind({ 2: { class_type: "X", inputs: { prompt: ["9", 0] } }, 9: { class_type: "PrimitiveInt", _meta: { title: "步数" }, inputs: { value: 7 } } }, "video")).length === 0, "连线来的 INT 常量不会被当 prompt（非字符串候选直接跳过）");

	/* kind coverage: an unwired prompt-free graph gets the ph for every kind that has a prompt param */
	for (const kind of ["image", "edit", "outpaint", "video"]) {
		eq(promptRows(autoBind(traced({ value: "any kind with a prompt parameter" }), kind)).length, 1, `kind=${kind} still gets the traced prompt`);
	}
}

/* ------------------------------------------------------ 5) source self-proof (no second implementation) */
{
	const src = read("lib", "workflows.js");
	ok(/const PROMPT_TARGET_NAME_RE = \/\^\(prompt\|positive\|positive_prompt\)\$\/i;/.test(src), "the prompt target names are a pinned regex — `text` is deliberately absent");
	ok(/const PROMPT_SOURCE_KEYS = \["value", "text", "string", "prompt"\];/.test(src), "the source key priority is an ordered list, not an if-chain");
	eq(src.split("const addTracedPrompt = ").length - 1, 1, "one traced-add helper only (no second binding path)");
	ok(src.includes("const addTracedPrompt = (row) => {") && src.includes("taken.add(traceKey);"), "…it still goes through the taken set");
	ok(src.includes("if (systemish(row)) return false;") && src.includes("if (!allowLongText && typeof row.value === \"string\""), "…while `add` keeps the system-ish + long-string exclusions for every other rule");
	const r3cIndex = src.indexOf("/* R3c —");
	const r18Index = src.indexOf("/* R18 —");
	const r4Index = src.indexOf("/* R4 — negative prompt");
	ok(r18Index > r3cIndex && r18Index < r4Index, "R18 sits after R3c and before R4 — the prompt-rule chain keeps its order");
	ok(src.includes('if (!bindings.some((binding) => binding.ph === "prompt")) {\n\t\tfor (const [id, node] of Object.entries(graph ?? {}))'), "R18 fires only when no prompt ph exists yet (same guard style as R3c)");
	ok(!/R18[\s\S]{0,400}class_type === "PrimitiveStringMultiline"/.test(src), "R18 hard-codes no class name (the rule generalises to the next reference-to-video graph)");
}

/* -------------------- 5) the shipped corpus: every older rule keeps exactly what it used to bind */
{
	/* FROZEN SNAPSHOT. The ph CSV of each pre-existing example graph, per kind, measured against the
	   t1 baseline (the 22-green run registered before R18 landed) and re-measured after it: byte-identical.
	   R18 may only ever ADD a prompt where none existed, so any drift in these rows is a rule regression,
	   not an example update. The prompt CSV is identical under all five kinds for every graph, which is
	   what the guard buys: a graph that already has a prompt never grows a second claimant.
	   0.9.8 需求① changed exactly one thing here: the kind=edit rows grow `,width,height` at the END when the
	   graph had no size claimant of its own (R21's forced binding). Everything else is byte-identical — the
	   four non-edit kinds never inject, and an edit graph whose size already has an owner (krea2-t2i, qwen2.1,
	   both qwen edit graphs) gains nothing, because R21 never re-binds a ph someone already holds. */
	const phCsv = (list) => list.map((row) => row.ph).join(",");
	const promptCsv = (list) => promptRows(list).map((row) => `${row.node}.${row.input}`).join("|");
	const shipped = {
		"krea2-t2i.json": {
			prompt: "8.positive",
			kinds: {
				image: "prompt,seed,steps,cfg,width,height",
				edit: "prompt,seed,steps,cfg,width,height",
				outpaint: "prompt,seed,steps,cfg,width,height",
				video: "prompt,seed,steps,cfg,width,height",
				tts: "prompt,seed,steps,cfg,width,height",
			},
		},
		"krea2-t2i-selector.json": {
			prompt: "8.positive",
			kinds: {
				image: "prompt,seed,steps,cfg,megapixel,multiple,aspect_ratio",
				edit: "prompt,seed,steps,cfg,megapixel,multiple,aspect_ratio,width,height",
				outpaint: "prompt,seed,steps,cfg,megapixel,multiple,aspect_ratio",
				video: "prompt,seed,steps,cfg,megapixel,multiple,aspect_ratio",
				tts: "prompt,seed,steps,cfg,megapixel,multiple,aspect_ratio",
			},
		},
		"qwen2.1-t2i.json": {
			/* the PE chain legitimately carries TWO prompt bindings — 「one prompt ph per graph」 is
			   NOT a global invariant, which is why the guard checks for existence, not for a count. */
			prompt: "459:471.prompt|459:474.on_false",
			/* 0.9.10 R1/R23：#490 [ImageResizeKJv2] 的 width/height 是连线（R9 的标题常量供给画布宽高，那两行仍在），
			   所以这张图只净新增它自己的三枚档：upscale_method→resize_algorithm、keep_proportion→resize_mode、
			   divisible_by→resize_multiple_of。tts 不在 RESIZE_R23_KINDS 里 ⇒ 那一行逐字不变。 */
			kinds: {
				image: "prompt,prompt,negative,seed,seed,steps,cfg,width,height,resize_algorithm,resize_mode,resize_multiple_of",
				edit: "prompt,prompt,negative,seed,seed,steps,cfg,denoise,width,height,resize_algorithm,resize_mode,resize_multiple_of",
				outpaint: "prompt,prompt,negative,seed,seed,steps,cfg,width,height,resize_algorithm,resize_mode,resize_multiple_of",
				video: "prompt,prompt,negative,seed,seed,steps,cfg,width,height,resize_algorithm,resize_mode,resize_multiple_of",
				tts: "prompt,prompt,negative,seed,seed,steps,cfg,width,height",
			},
		},
		"qwen-image-edit-4slot.json": {
			prompt: "23.positive",
			kinds: {
				image: "image_name,prompt,negative,seed,cfg,width,height,steps",
				edit: "image_name,image_name2,image_name3,image_name4,prompt,negative,seed,cfg,denoise,width,height,steps",
				outpaint: "image_name,prompt,negative,seed,cfg,width,height,steps",
				video: "image_name,image_name2,image_name3,image_name4,prompt,negative,seed,cfg,width,height,steps",
				tts: "image_name,prompt,negative,seed,cfg,width,height,steps",
			},
		},
		"qwen-image-edit-multi.json": {
			/* only LoadImage #470 is an unwired scalar here — the other three are fed by links, so R1's
			   four-slot ladder has exactly one rung on this graph (never assume 4 image_name per edit). */
			prompt: "459:484.on_false|459:500.prompt",
			kinds: {
				image: "image_name,prompt,prompt,negative,seed,seed,steps,cfg,width,height",
				edit: "image_name,prompt,prompt,negative,seed,seed,steps,cfg,denoise,width,height",
				outpaint: "image_name,prompt,prompt,negative,seed,seed,steps,cfg,width,height",
				video: "image_name,prompt,prompt,negative,seed,seed,steps,cfg,width,height",
				tts: "image_name,prompt,prompt,negative,seed,seed,steps,cfg,width,height",
			},
		},
		"minimax-h3-video.json": {
			prompt: "263.text",
			kinds: {
				image: "image_name,prompt,seed,steps,megapixel,multiple,aspect_ratio",
				edit: "image_name,image_name2,image_name3,image_name4,prompt,seed,steps,denoise,megapixel,multiple,aspect_ratio,width,height",
				outpaint: "image_name,prompt,seed,steps,megapixel,multiple,aspect_ratio",
				video: "image_name,image_name2,image_name3,image_name4,prompt,seed,steps,stage1_steps,megapixel,multiple,aspect_ratio,duration,video_name,video_name2,audio_name,audio_name2,upscale",
				tts: "image_name,prompt,seed,steps,megapixel,multiple,aspect_ratio",
			},
		},
	};
	for (const [file, want] of Object.entries(shipped)) {
		const graph = graphOf("workflows", file);
		for (const [kind, wantPh] of Object.entries(want.kinds)) {
			const bound = autoBind(graph, kind);
			eq(phCsv(bound), wantPh, `${file}: ph 序列（kind=${kind}）与 t1 基线逐字相同`);
			eq(promptCsv(bound), want.prompt, `${file}: prompt 绑定在 kind=${kind} 下不变（R18 只在没有 prompt 时才出手）`);
			eq(phCsv(autoBind(graph, kind)), wantPh, `${file}: kind=${kind} 重复调用不累积绑定（autoBind 无状态）`);
		}
	}
	/* the two NEW graphs: pinned the same way, and the reason they exist */
	const fresh = {
		"f5-tts.json": {
			prompt: "",
			kinds: { image: "seed", edit: "seed", outpaint: "seed", video: "seed", tts: "seed,text,voice,max_chars_per_chunk,temperature" },
		},
		"minimax-h3-edit.json": {
			prompt: "279.value",
			kinds: {
				/* 0.9.10 R1/R23: #146 [ImageScaleToTotalPixels] offers its own upscale_method (resize_algorithm)
				   on every non-tts kind — the resize ph is the node's OWN enum, so the row is added, never
				   substituted. tts is not in RESIZE_R23_KINDS ⇒ that kind stays byte-identical. */
				image: "image_name,prompt,seed,steps,resize_algorithm",
				edit: "image_name,image_name2,image_name3,image_name4,prompt,seed,steps,denoise,resize_algorithm,width,height",
				outpaint: "image_name,prompt,seed,steps,resize_algorithm",
				video: "image_name,image_name2,image_name3,image_name4,prompt,seed,steps,resize_algorithm",
				tts: "image_name,prompt,seed,steps",
			},
		},
	};
	for (const [file, want] of Object.entries(fresh)) {
		const graph = graphOf("workflows", file);
		for (const [kind, wantPh] of Object.entries(want.kinds)) {
			const bound = autoBind(graph, kind);
			eq(phCsv(bound), wantPh, `${file}: 示例图的 ph 序列（kind=${kind}）`);
			eq(promptCsv(bound), want.prompt, `${file}: prompt CSV（kind=${kind}）`);
		}
	}
	eq(promptRows(autoBind(graphOf("workflows", "f5-tts.json"), "tts")).length, 0, "F5 图不新增 prompt ph：它的 text 归 R11/comfy_tts 所有");
	eq(promptRows(autoBind(graphOf("workflows", "minimax-h3-edit.json"), "edit")).length, 1, "只有新的 minimax 图拿到了回溯 prompt，而且只有一个源");
}

/* ---------------------- 6) the two example files are real ComfyUI API graphs, and portable */
{
	for (const file of ["minimax-h3-edit.json", "f5-tts.json"]) {
		const graph = graphOf("workflows", file);
		const ids = Object.keys(graph);
		ok(ids.length >= 3, `${file}: ${ids.length} 个节点（不是空图，测试可直接加载）`);
		for (const [id, node] of Object.entries(graph)) {
			ok(typeof node?.class_type === "string" && node.class_type !== "", `${file}#${id}: API 格式要求 class_type`);
			ok(node.inputs !== null && typeof node.inputs === "object" && !Array.isArray(node.inputs), `${file}#${id}: API 格式要求 inputs 对象`);
			ok(!("outputs" in node) && !("widgets_values" in node) && !("node_id" in node), `${file}#${id}: 没有 LiteGraph 导出键（outputs/widgets_values/node_id）`);
			if ("_meta" in node) ok(typeof node._meta.title === "string", `${file}#${id}._meta.title 是字符串（面板标题来源）`);
			for (const [name, value] of Object.entries(node.inputs ?? {})) {
				ok(!name.startsWith("_"), `${file}#${id}.${name}: 输入名不以 _ 开头（_config 一类的键不留在 API 图里）`);
				if (!Array.isArray(value)) continue;
				eq(value.length, 2, `${file}#${id}.${name}: 连线是 [源节点, 槽位] 两元组`);
				ok(String(value[0]).length > 0 && String(value[0]) !== id, `${file}#${id}.${name}: 连线源存在且不是自己`);
				ok(Number.isInteger(value[1]) && value[1] >= 0, `${file}#${id}.${name}: 槽位是非负整数`);
				ok(String(value[0]) in graph, `${file}#${id}.${name}: 连线源节点 ${value[0]} 存在于同一张图`);
			}
		}
		const raw = read("workflows", file);
		ok(!/[A-Za-z]:[\\/]{1,2}(Users|Program Files)/.test(raw) && !raw.includes("Administrator"), `${file}: 不含本机绝对路径（示例随包分发要可移植）`);
		ok(raw.includes("\n") && !raw.includes("\r\n"), `${file}: LF 行尾（与既有示例一致）`);
	}
	const edit = graphOf("workflows", "minimax-h3-edit.json");
	const loadImages = Object.entries(edit).filter(([, node]) => node.class_type === "LoadImage");
	eq(loadImages.length, 4, "minimax-h3-edit: 四个 LoadImage（R1 的四图阶梯才有东西可绑）");
	for (const [id, node] of loadImages) eq(node.inputs.image, "example-ref.png", `minimax-h3-edit#${id}.image 换成可移植文件名（唯一被改动的值）`);
	ok(!("image_path" in (loadImages[0][1].inputs ?? {})), "LoadImage 只留 image 键（导出里的 image_path 是 ComfyUI 的附加字段，不留在示例里）");
	eq(edit["197"].class_type, "PreviewImage", "示例保留 PreviewImage（t5 的输出过滤是另一件事，这里不预改）");
	eq(edit["230"].class_type, "SaveImage", "示例保留 SaveImage 作为正式产物节点");
	eq(edit["230"].inputs.filename_prefix, "ComfyUI", "filename_prefix 未被 rewriteSavePaths 改写（契约要求原样）");

	const f5 = graphOf("workflows", "f5-tts.json");
	eq(f5["2"].class_type, "UnifiedTTSTextNode", "f5-tts#2 是 UnifiedTTSTextNode（与 IndexTTS 同一个文本节点 ⇒ 既有 TTS 规则直接可用）");
	eq(f5["8"].class_type, "F5TTSEngineNode", "f5-tts#8 是 F5TTSEngineNode（语言解析要认它）");
	eq(f5["8"].inputs.language, "local:F5-TH", "language 保留导出里的 local: 前缀原值（覆盖带前缀解析）");
	eq(f5["2"].inputs.TTS_engine[0], "8", "文本节点的 TTS_engine 连线指向 #8（换引擎不换文本节点）");
	ok(f5["2"].inputs.narrator_voice.startsWith("voices_examples/"), "音色路径原样保留（示例包内的相对路径）");
	ok(/[\u4e00-\u9fa5]/.test(f5["2"].inputs.narrator_voice), "音色目录名保持中文原样（不做 ASCII 化）");
	eq(f5["10"].class_type, "SaveAudioAdvanced", "音频产物节点原样保留");
	eq(f5["2"].inputs.seed, 1696832829, "示例里的 seed 原值保留（可复现，且不因为 autoBind 而改写文件）");
}

console.log(`verify-minimax-prompt-bind: ${checks} checks passed`);
