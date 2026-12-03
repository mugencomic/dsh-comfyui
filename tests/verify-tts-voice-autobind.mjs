/*
 * t8 (+ t12/OBS-D) — the voice binding the old store never had, and the stale one it had instead.
 *
 * A kind=tts entry imported through the panel before the R11 name-shape fix carries bindings for
 * `text`/`seed` only: the old rule matched an input literally named `voice`, while IndexTTS keeps the
 * speaker on `narrator_voice`. applyBindings silently skips an unbound ph, so every row of a 音色矩阵
 * rendered the workflow's own default speaker. These checks pin the runtime repair: the run locates the
 * voice input on the GRAPH, appends an in-memory binding (store untouched, idempotent, never taking over
 * an entry that already names a voice), and the picked speaker really lands in the submitted graph.
 *
 * OBS-D (t9 review) tightens the early exit: merely MENTIONING a voice used to be enough to skip the
 * step, so an entry whose voice binding points at a renamed/deleted/wired-over input kept failing in
 * silence. `ttsVoiceBindingIsLive` now decides — a live user binding is left alone, a dead one is
 * dropped and replaced by the freshly resolved target, and the swap is reported on the run result.
 *
 * Pure unit test: no network, no ComfyUI, nothing written outside os.tmpdir (nothing written at all).
 */

import assert from "node:assert/strict";

import { findTtsSeedTarget, findTtsVoiceTarget, applyBindings } from "../lib/workflows.js";
import { RUN_PREPARE_STEPS, ttsVoiceBindingIsLive } from "../lib/runtime.js";

let checks = 0;
const ok = (cond, what) => {
	checks += 1;
	assert.ok(cond, what);
};
const eq = (actual, expected, what) => {
	checks += 1;
	assert.equal(actual, expected, what);
};
const eqJson = (actual, expected, what) => {
	checks += 1;
	assert.deepEqual(actual, expected, what);
};

/* C:\Users\Administrator\Desktop\index2.5-TTS.json, node for node (the graph the user imported). */
function ttsGraph() {
	return {
		1: {
			class_type: "IndexTTSEngineNode",
			_meta: { title: "IndexTTS Engine" },
			inputs: { model_path: "IndexTTS-2.5", device: "cuda", language: "Chinese", temperature: 0.6, use_random: false },
		},
		2: { class_type: "IndexTTSEmotionOptionsNode", inputs: { emotion_list: "happy,sad" } },
		3: {
			class_type: "UnifiedTTSTextNode",
			_meta: { title: "🎤 TTS Text" },
			inputs: {
				text: "原样带进来的那段话",
				narrator_voice: "voices_examples/中-男性-嘎子哥-东北/high.wav",
				seed: 1175903842,
				enable_chunking: true,
				max_chars_per_chunk: 250,
				TTS_engine: ["1", 0],
			},
		},
		13: { class_type: "SaveAudioAdvanced", _meta: { title: "保存音频（高级）" }, inputs: { filename_prefix: "audio/ComfyUI", format: "flac", audio: ["3", 0] } },
	};
}

/* Exactly what the panel stored for that import (t8's report): no voice binding anywhere. */
function legacyEntry() {
	return {
		name: "index2.5-TTS",
		kind: "tts",
		defaults: {},
		bindings: [
			{ node: "3", input: "seed", ph: "seed" },
			{ node: "3", input: "text", ph: "text" },
		],
	};
}

const voiceStep = RUN_PREPARE_STEPS.find((step) => step.id === "tts-voice-autobind");
const seedStep = RUN_PREPARE_STEPS.find((step) => step.id === "tts-seed-rotation");

/* ---------------------------------------------------------------- 1) findTtsVoiceTarget */
{
	eqJson(findTtsVoiceTarget(ttsGraph()), { node: "3", input: "narrator_voice" }, "findTtsVoiceTarget locates narrator_voice on the TTS text node");

	const preferred = ttsGraph();
	/* a differently-named voice input that comes FIRST in key order must not win: IndexTTS reads
	   narrator_voice, and binding the other one would be a silent no-op */
	preferred["3"].inputs.speaker_voice = "some/other.wav";
	eqJson(findTtsVoiceTarget(preferred), { node: "3", input: "narrator_voice" }, "narrator_voice is preferred over another voice-shaped input, whatever the key order");

	const onlyVoiceNamed = { 5: { class_type: "UnifiedTTSTextNode", inputs: { text: "x", voice: "voices/f.wav" } } };
	eqJson(findTtsVoiceTarget(onlyVoiceNamed), { node: "5", input: "voice" }, "a TTS node whose speaker input is plain `voice` still resolves (name-shape fallback)");

	eqJson(findTtsVoiceTarget({ 3: { class_type: "unifiedttstextnode", inputs: { narrator_voice: "a/b.wav" } } }), { node: "3", input: "narrator_voice" }, "class_type matched case-insensitively, same as findTtsSeedTarget");

	const wired = ttsGraph();
	wired["3"].inputs.narrator_voice = ["7", 0];
	eq(findTtsVoiceTarget(wired), null, "a voice WIRED to another node is the author's setup — no target, behavior stays as before");

	const wiredButAlternative = ttsGraph();
	wiredButAlternative["3"].inputs.narrator_voice = ["7", 0];
	wiredButAlternative["3"].inputs.backup_voice = "voices/backup.wav";
	eqJson(findTtsVoiceTarget(wiredButAlternative), { node: "3", input: "backup_voice" }, "…but an unwired voice-shaped sibling is still usable");

	eq(findTtsVoiceTarget({ 3: { class_type: "UnifiedTTSTextNode", inputs: { narrator_voice: "" } } }), null, "an empty-string speaker is nothing to bind onto");
	eq(findTtsVoiceTarget({ 3: { class_type: "UnifiedTTSTextNode", inputs: { narrator_voice: null, text: "x" } } }), null, "…same for a null one");
	eq(findTtsVoiceTarget({ 3: { class_type: "UnifiedTTSTextNode", inputs: { speaker_id: 7, text: "x" } } }), null, "a numeric id input is not a speaker path");
	eq(findTtsVoiceTarget({ 1: { class_type: "KSampler", inputs: { narrator_voice: "a/b.wav" } } }), null, "the class gate holds: a non-TTS node's narrator_voice is not a TTS voice target");
	eq(findTtsVoiceTarget({}), null, "empty graph → null");
	eq(findTtsVoiceTarget(null), null, "null graph → null (no throw)");
	eq(findTtsVoiceTarget({ 3: { class_type: "UnifiedTTSTextNode", inputs: null } }), null, "…nor a node with no inputs object");
	eq(findTtsVoiceTarget({ 3: { class_type: "UnifiedTTSTextNode", inputs: { text: "no speaker input" } } }), null, "a TTS node with no speaker input at all → null");
	eqJson(findTtsVoiceTarget({ 3: { class_type: "UnifiedTTSTextNode", inputs: { narrator_voice: "none" } } }), { node: "3", input: "narrator_voice" }, "a pack whose stored default is \"none\" is still the input we must be able to overwrite");
	eqJson(findTtsVoiceTarget(ttsGraph(), "unifiedTTStextNode"), { node: "3", input: "narrator_voice" }, "the nodeClass override is accepted, mirroring findTtsSeedTarget");
}

/* ------------------------------------------------- 1b) OBS-D: is a stored voice binding still live? */
{
	const graph = ttsGraph();
	eq(ttsVoiceBindingIsLive(graph, { node: "3", input: "narrator_voice", ph: "voice" }), true, "live: the node and the input exist and hold a non-empty string");
	eq(ttsVoiceBindingIsLive(graph, { node: 3, input: "narrator_voice", ph: "voice" }), true, "a hand-written numeric node key still resolves (graph keys are strings)");
	eq(ttsVoiceBindingIsLive(graph, { node: "7", input: "voice", ph: "voice" }), false, "dead: the node is gone from this graph (panel renamed/deleted it)");
	eq(ttsVoiceBindingIsLive(graph, { node: "3", input: "speaker_voice", ph: "voice" }), false, "dead: the input name no longer exists on that node (renamed input)");
	eq(ttsVoiceBindingIsLive(graph, { node: "1", input: "temperature", ph: "voice" }), false, "dead: a numeric value there is not a writable speaker…");
	eq(ttsVoiceBindingIsLive(graph, { node: "1", input: "use_random", ph: "voice" }), false, "…same for a boolean one…");
	eq(ttsVoiceBindingIsLive(graph, { node: "1", input: "language", ph: "voice" }), true, "…but a foreign input that DOES hold a string is LIVE by the contract's definition (node+input exist, value non-empty): a user binding is honoured, never second-guessed — the panel, not the runtime, is where a mis-picked target gets fixed");
	eq(ttsVoiceBindingIsLive({ 3: { class_type: "UnifiedTTSTextNode", inputs: { narrator_voice: "  " } } }, { node: "3", input: "narrator_voice", ph: "voice" }), false, "…and neither is a blank one");
	eq(ttsVoiceBindingIsLive({ 3: { class_type: "UnifiedTTSTextNode", inputs: { narrator_voice: "" } } }, { node: "3", input: "narrator_voice", ph: "voice" }), false, "…nor an empty string");
	const wiredOver = ttsGraph();
	wiredOver["3"].inputs.narrator_voice = ["9", 0];
	eq(ttsVoiceBindingIsLive(wiredOver, { node: "3", input: "narrator_voice", ph: "voice" }), false, "dead: something was wired over that input, and writing a string would cut the wire");
	eq(ttsVoiceBindingIsLive(graph, { node: "3", input: "seed", ph: "voice" }), false, "dead: a numeric input is not a writable speaker");
	eq(ttsVoiceBindingIsLive(graph, { ph: "voice" }), false, "dead: a binding naming no node/input");
	eq(ttsVoiceBindingIsLive(graph, null), false, "dead: null binding (no throw)");
	eq(ttsVoiceBindingIsLive(null, { node: "3", input: "narrator_voice", ph: "voice" }), false, "dead: no graph to check against");
	eq(ttsVoiceBindingIsLive({ 3: { class_type: "UnifiedTTSTextNode", inputs: null } }, { node: "3", input: "narrator_voice", ph: "voice" }), false, "…nor a node whose inputs object is gone");
	eq(ttsVoiceBindingIsLive({ 3: { class_type: "UnifiedTTSTextNode", inputs: ["not", "an", "object"] } }, { node: "3", input: "narrator_voice", ph: "voice" }), false, "…nor an inputs array (that shape is not an API graph)");
	ok(findTtsVoiceTarget(graph) !== null && ttsVoiceBindingIsLive(graph, { node: "3", input: "narrator_voice", ph: "voice" }), "a binding built from findTtsVoiceTarget is live BY CONSTRUCTION — that is what makes the step idempotent");
}

/* ---------------------------------------------------------------- 2) the prepare step itself */
{
	ok(voiceStep !== undefined, 'RUN_PREPARE_STEPS carries id="tts-voice-autobind"');
	eq(voiceStep.applies({ kind: "image" }), false, "…tts only (image)");
	eq(voiceStep.applies({ kind: "video" }), false, "…tts only (video)");
	eq(voiceStep.applies({ kind: "tts" }), true, "…and it applies to a tts run");
	eq(RUN_PREPARE_STEPS.findIndex((s) => s.id === "tts-voice-autobind") < RUN_PREPARE_STEPS.findIndex((s) => s.id === "aspect-ratio-slots"), true, "it sits in the prepare phase, before the ComfyUI-facing steps");

	const state = { kind: "tts", graph: ttsGraph(), entry: legacyEntry(), params: { text: "换个人读", voice: "voices_examples/英-女性-终末地-伊冯/13.wav" } };
	const storedBindings = state.entry.bindings;
	await voiceStep.run(state);
	eqJson(state.entry.bindings, [...legacyEntry().bindings, { node: "3", input: "narrator_voice", ph: "voice" }], "the old entry gains the voice binding the 勾选矩阵 needs");
	ok(state.entry.bindings !== storedBindings, "…on a COPY of the entry: the array object the store holds is not the one that gained the element");
	eq(storedBindings.length, 2, "…and the stored array itself still has exactly its original two bindings (nothing written back to the store, nothing to re-import)");
	eq(state.ttsVoiceNote, undefined, "no note for the ordinary append — a fresh autobind is not a warning");

	await voiceStep.run(state);
	await voiceStep.run(state);
	eq(state.entry.bindings.filter((b) => b.ph === "voice").length, 1, "idempotent: three runs still add exactly one voice binding");

	/* ---- a LIVE user binding: left exactly theirs, no takeover, no note ---- */
	const theirInput = ttsGraph();
	theirInput["3"].inputs.alt_voice = "voices/my-choice.wav";
	const liveTheirs = { kind: "tts", graph: theirInput, entry: { name: "mine", kind: "tts", bindings: [{ node: "3", input: "alt_voice", ph: "voice" }] }, params: {} };
	const liveBindings = liveTheirs.entry.bindings;
	await voiceStep.run(liveTheirs);
	eq(liveTheirs.entry.bindings, liveBindings, "a live user binding on a voice-shaped sibling is NOT taken over, even though narrator_voice is the preferred target");
	eqJson(liveTheirs.entry.bindings, [{ node: "3", input: "alt_voice", ph: "voice" }], "…same single binding, same node/input");
	eq(liveTheirs.ttsVoiceNote, undefined, "…and nothing is reported, because nothing was changed");

	const liveSameTarget = { kind: "tts", graph: ttsGraph(), entry: { name: "mine", kind: "tts", bindings: [{ node: "3", input: "narrator_voice", ph: "voice" }] }, params: {} };
	await voiceStep.run(liveSameTarget);
	eqJson(liveSameTarget.entry.bindings, [{ node: "3", input: "narrator_voice", ph: "voice" }], "an entry already bound to exactly the resolved target keeps its own row");

	/* ---- OBS-D: a DEAD binding is replaced, loudly, on the in-memory copy ---- */
	const dead = { kind: "tts", graph: ttsGraph(), entry: { name: "index2.5-TTS", kind: "tts", bindings: [{ node: "3", input: "seed", ph: "seed" }, { node: "7", input: "voice", ph: "voice" }] }, params: {} };
	const deadStored = dead.entry.bindings;
	await voiceStep.run(dead);
	eqJson(dead.entry.bindings, [{ node: "3", input: "seed", ph: "seed" }, { node: "3", input: "narrator_voice", ph: "voice" }], "OBS-D: a voice binding pointing at a node the graph no longer has is REPLACED by the real target (its seed/text bindings stay)");
	eq(dead.entry.bindings.filter((b) => b.ph === "voice").length, 1, "…and it is replaced, not merely appended to (one voice binding)");
	ok(dead.entry.bindings !== deadStored, "…again on a copy only");
	eq(deadStored.length, 2, "…the stored array is untouched");
	ok(typeof dead.ttsVoiceNote === "string" && dead.ttsVoiceNote.includes("node 7.voice") && dead.ttsVoiceNote.includes("node 3.narrator_voice") && dead.ttsVoiceNote.includes("index2.5-TTS"), `OBS-D: the swap is reported on the run result instead of failing in silence — got: ${dead.ttsVoiceNote}`);
	/* the graph's own default speaker must not survive the batch: that was the whole bug */
	const deadInjected = structuredClone(ttsGraph());
	applyBindings(deadInjected, dead.entry.bindings, { voice: "voices_examples/英-女性-终末地-伊冯/13.wav" });
	eq(deadInjected["3"].inputs.narrator_voice, "voices_examples/英-女性-终末地-伊冯/13.wav", "…and after the replacement the checked speaker actually lands in the graph (before OBS-D it fell back to the workflow default)");

	await voiceStep.run(dead);
	eq(dead.entry.bindings.filter((b) => b.ph === "voice").length, 1, "idempotent after a replacement: re-running finds the new binding live and adds nothing");

	const renamedAway = { kind: "tts", graph: ttsGraph(), entry: { name: "e", kind: "tts", bindings: [{ node: "3", input: "speaker_voice", ph: "voice" }] }, params: {} };
	await voiceStep.run(renamedAway);
	eqJson(renamedAway.entry.bindings, [{ node: "3", input: "narrator_voice", ph: "voice" }], "OBS-D: a binding whose INPUT was renamed is replaced the same way");

	const wiredOverEntry = { kind: "tts", graph: (() => { const g = ttsGraph(); g["3"].inputs.narrator_voice = ["9", 0]; g["3"].inputs.backup_voice = "voices/backup.wav"; return g; })(), entry: { name: "e", kind: "tts", bindings: [{ node: "3", input: "narrator_voice", ph: "voice" }] }, params: {} };
	await voiceStep.run(wiredOverEntry);
	eqJson(wiredOverEntry.entry.bindings, [{ node: "3", input: "backup_voice", ph: "voice" }], "OBS-D: a binding that got wired over is replaced by the sibling that is still writable");
	ok(String(wiredOverEntry.ttsVoiceNote).includes("node 3.narrator_voice"), "…and the note names the dead target the user's panel still shows");

	const mixed = { kind: "tts", graph: theirInput, entry: { name: "e", kind: "tts", bindings: [{ node: "3", input: "alt_voice", ph: "voice" }, { node: "9", input: "voice", ph: "voice" }] }, params: {} };
	await voiceStep.run(mixed);
	eqJson(mixed.entry.bindings, [{ node: "3", input: "alt_voice", ph: "voice" }, { node: "9", input: "voice", ph: "voice" }], "one live + one dead voice binding: the working one is honoured, and nothing the user wrote gets quietly rewritten behind it");

	/* ---- still no target at all: exactly the old, unchanged behaviour ---- */
	const noVoice = { kind: "tts", graph: { 3: { class_type: "UnifiedTTSTextNode", inputs: { text: "只有文本" } }, 13: { class_type: "SaveAudioAdvanced", inputs: { audio: ["3", 0] } } }, entry: legacyEntry(), params: {} };
	const noVoiceBindings = noVoice.entry.bindings;
	await voiceStep.run(noVoice);
	eq(noVoice.entry.bindings, noVoiceBindings, "a graph without a usable speaker input: entry untouched, no throw, behavior identical to before the fix");
	eqJson(noVoice.entry.bindings, legacyEntry().bindings, "…and its bindings are exactly what they were");
	eq(noVoice.ttsVoiceNote, undefined, "…nothing reported");

	const wiredState = { kind: "tts", graph: (() => { const g = ttsGraph(); g["3"].inputs.narrator_voice = ["9", 0]; return g; })(), entry: legacyEntry(), params: {} };
	await voiceStep.run(wiredState);
	eqJson(wiredState.entry.bindings, legacyEntry().bindings, "a wired speaker input is left exactly as authored — no binding, no override of the author's wire");

	const noBindingsEntry = { kind: "tts", graph: ttsGraph(), entry: { name: "bare", kind: "tts" }, params: {} };
	await voiceStep.run(noBindingsEntry);
	eqJson(noBindingsEntry.entry.bindings, [{ node: "3", input: "narrator_voice", ph: "voice" }], "an entry with no bindings array at all still gains the voice binding (no crash on undefined)");

	/* a graph whose speaker value went blank offers nothing to bind onto: even a dead binding stays put
	   (there is no better target to point at, and inventing one would be worse than the status quo) */
	const blankSpeaker = { kind: "tts", graph: { 3: { class_type: "UnifiedTTSTextNode", inputs: { text: "x", narrator_voice: "" } } }, entry: { name: "e", kind: "tts", bindings: [{ node: "3", input: "gone_voice", ph: "voice" }] }, params: {} };
	await voiceStep.run(blankSpeaker);
	eqJson(blankSpeaker.entry.bindings, [{ node: "3", input: "gone_voice", ph: "voice" }], "no writable speaker input anywhere → no target, so nothing is rebound (and nothing is claimed)");
	eq(blankSpeaker.ttsVoiceNote, undefined, "…and no note is produced for a swap that did not happen");
}

/* ---------------------------------------------------------------- 3) the picked voice lands in the graph */
{
	const graph = ttsGraph();
	/* baseParams is what merge-params would have produced; the seed step pins its ladder into it */
	const state = { kind: "tts", graph, entry: legacyEntry(), baseParams: {}, params: { text: "换个人读这句话", voice: "voices_examples/英-女性-终末地-伊冯/13.wav" } };
	/* the two tts prepare steps in their stored order, so the seed step's own entry copy cannot drop the
	   binding the voice step just appended (that copy bug is exactly what these two lines pin) */
	const order = ["tts-voice-autobind", "tts-seed-rotation"].map((id) => RUN_PREPARE_STEPS.findIndex((s) => s.id === id));
	order.sort((a, b) => a - b);
	const phaseIds = RUN_PREPARE_STEPS.map((s) => s.id);
	eq(phaseIds.indexOf("tts-voice-autobind") < phaseIds.indexOf("tts-seed-rotation"), true, "voice step runs before the seed step, so watch the entry copy chain");
	for (const idx of order) await RUN_PREPARE_STEPS[idx].run(state);
	eqJson(state.entry.bindings.filter((b) => b.ph === "voice"), [{ node: "3", input: "narrator_voice", ph: "voice" }], "the voice binding survives the seed step's entry copy");
	eqJson(state.entry.bindings.filter((b) => b.ph === "seed"), [{ node: "3", input: "seed", ph: "seed" }], "…and the seed step added exactly one of its own");

	const injected = structuredClone(graph);
	applyBindings(injected, state.entry.bindings, { text: state.params.text, voice: state.params.voice, seed: state.baseParams?.seed ?? state.ttsSeedBase ?? 1234 });
	eq(injected["3"].inputs.narrator_voice, "voices_examples/英-女性-终末地-伊冯/13.wav", "applyBindings writes the CHECKED voice into narrator_voice (before the fix the graph kept the workflow's default speaker)");
	eq(injected["3"].inputs.text, "换个人读这句话", "…text still lands on the same node");
	ok(injected["3"].inputs.seed !== 1175903842, "…and the authored seed was replaced by the run's own ladder value");
	eq(injected["1"].inputs.language, "Chinese", "IndexTTSEngineNode.language stays at the API default (we bind nothing else)");
	eq(injected["1"].inputs.temperature, 0.6, "…temperature likewise");
	eq(injected["3"].inputs.max_chars_per_chunk, 250, "…and the text node's other settings are untouched");
	eq(injected["13"].inputs.format, "flac", "…the save node likewise");

	/* a row whose params carry no voice at all must NOT have the graph's speaker rewritten */
	const untouched = structuredClone(graph);
	applyBindings(untouched, state.entry.bindings, { text: "只有文本", seed: 42 });
	eq(untouched["3"].inputs.narrator_voice, "voices_examples/中-男性-嘎子哥-东北/high.wav", "no voice param → the graph's own speaker is kept even though the binding exists");
}

/* ---------------------------------------------------------------- 4) source self-proof */
{
	const fs = await import("node:fs");
	const url = await import("node:url");
	const read = (...parts) => fs.readFileSync(url.fileURLToPath(new URL(`../${parts.join("/")}`, import.meta.url)), "utf8");
	const wfSrc = read("lib", "workflows.js");
	const rtSrc = read("lib", "runtime.js");
	ok(/export function findTtsVoiceTarget\(graph, nodeClass = TTS_VOICE_NODE\)/.test(wfSrc), "findTtsVoiceTarget is exported with the findTtsSeedTarget-shaped signature");
	ok(wfSrc.indexOf("export function findTtsVoiceTarget") < wfSrc.indexOf("export function applyBindings"), "…declared before applyBindings, next to its seed sibling");
	/* 0.8.6 t16（多图输入）在 lib/runtime.js 的这条 import 里按字母序插进了 applyMultiImageSlots，
	   与语音无关；旧断言把整串字面量钉死，于是被「同一份导入表加了个名字」误伤。
	   这里不再钉整串：先正则取出 ./workflows.js 那条 import 的花括号内容，再【按名字】逐个断言 ——
	   比整串字面量更抗无关插入，也比 rtSrc.includes("findTtsVoiceTarget") 更强（后者连注释/字符串里
	   提一句都能过，names 只认真正进导入表的标识符）。 */
	const wfImportMatch = /import \{([^}]*)\} from "\.\/workflows\.js";/.exec(rtSrc);
	const wfImportedNames = new Set(
		(wfImportMatch === null ? "" : wfImportMatch[1]).split(",").map((name) => name.trim()).filter((name) => name !== ""),
	);
	ok(wfImportMatch !== null, "runtime has a named import from ./workflows.js (the binding helpers travel through it)");
	for (const importedName of ["applyBindings", "bypassResolutionSelector", "findTtsSeedTarget", "findTtsVoiceTarget"]) {
		ok(wfImportedNames.has(importedName), `runtime's ./workflows.js import list carries ${importedName}`);
	}
	ok(/export function ttsVoiceBindingIsLive\(graph, binding\)/.test(rtSrc), "OBS-D: the liveness check is exported next to the prepare steps");
	ok(/id: "tts-voice-autobind",\s*\n\s*applies: \(state\) => state\.kind === "tts",/.test(rtSrc), "the step is gated to kind=tts");
	ok(rtSrc.includes('if (voiceBindings.some((binding) => ttsVoiceBindingIsLive(state.graph, binding))) return;'), "OBS-D: the early exit requires a LIVE voice binding, not merely one that is named");
	ok(rtSrc.includes("state.entry = { ...state.entry, bindings: [...bindings, binding] };"), "…the no-binding case appends to a copy, so the store is never rewritten");
	ok(rtSrc.includes('bindings: [...bindings.filter((row) => row?.ph !== "voice"), binding]'), "OBS-D: the dead-binding case replaces in place on the copy (never on the stored array)");
	ok(rtSrc.includes("state.ttsVoiceNote = ") && rtSrc.includes("result.ttsVoiceNote = state.ttsVoiceNote;"), "OBS-D: the swap is carried onto the run result, like aspectRatioNote before it");
}

console.log(`verify-tts-voice-autobind: ${checks} checks passed`);
