/*
 * t12 / OBS-F — the TTS matrix row all the way into the graph ComfyUI would receive.
 *
 * verify-tts-form.mjs proves the ROUTE half (validation, matrix order, seeds handed to runRow) and
 * verify-tts-voice-autobind.mjs proves the PREPARE-STEP half in isolation. What neither pins is the
 * seam between them: the row the plugin submits must survive the real prepare steps (merge-params →
 * tts-voice-autobind → tts-seed-rotation) and the real binding writer, so that the speaker the user
 * ticked is the value sitting in UnifiedTTSTextNode.narrator_voice of the submitted prompt — and not
 * the workflow's own default, which was the whole t8 bug.
 *
 * This test drives the real POST /comfyui/tts/run handler (no HTTP server: the registered handler is
 * called directly) with a real store entry and a real settings store, and its runRow replays exactly
 * what index.js wires into the route: pickWorkflow → loadWorkflow → runSteps(prepare) → the attempt
 * loop's seed ladder → applyBindings. The ladder line is replicated, so it is pinned to the source
 * below; if the runtime changes that expression, this test fails and says so.
 *
 * No network (fetchTtsVoices is given the fetchImpl seam), no ComfyUI, nothing written outside
 * os.tmpdir, no settings.json of the plugin touched.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { applyBindings, createWorkflowStore } from "../lib/workflows.js";
import { loadWorkflow, pickWorkflow } from "../lib/pick.js";
import { createSettingsStore } from "../lib/settings.js";
import { RUN_PREPARE_STEPS, SEED_INT_MAX, leftoverPlaceholders, runSteps, shiftSeed } from "../lib/runtime.js";
import { TTS_RUN_ROUTE_PATH, registerTtsRoutes } from "../lib/routes/tts.js";
import { clearVoiceCache, ttsMatrix } from "../lib/voices.js";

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

/* ---------------------------------------------------------------- fixtures */

/* The user's own import, node for node (store/workflows/tts/index2.5-TTS.json): literal values, no
   {{placeholders}} — the panel stores the API JSON as uploaded and keeps the mapping in `bindings`. */
function ttsGraph() {
	return {
		1: { class_type: "IndexTTSEngineNode", _meta: { title: "IndexTTS Engine" }, inputs: { model_path: "IndexTTS-2.5", device: "cuda", language: "Chinese", temperature: 0.6, use_random: false } },
		2: { class_type: "IndexTTSEmotionOptionsNode", inputs: { emotion_list: "happy,sad" } },
		3: {
			class_type: "UnifiedTTSTextNode",
			_meta: { title: "🎤 TTS Text" },
			inputs: {
				text: "最近网上疯狂刷屏的无尽宝藏究竟是什么？",
				narrator_voice: "voices_examples/中-男性-嘎子哥-东北/high.wav",
				seed: 1175903842,
				enable_chunking: true,
				max_chars_per_chunk: 250,
				chunk_combination_method: "auto",
				batch_size: 0,
				TTS_engine: ["1", 0],
			},
		},
		13: { class_type: "SaveAudioAdvanced", _meta: { title: "保存音频（高级）" }, inputs: { filename_prefix: "audio/ComfyUI", format: "flac", audio: ["3", 0] } },
	};
}

const ROSTER_PATHS = [
	"none",
	"voices_examples/中-男性-嘎子哥-东北/high.wav",
	"voices_examples/英-女性-终末地-伊冯/13.wav",
	"female/female_01.wav",
	"male/male_01.wav",
];
const OBJECT_INFO = {
	UnifiedTTSTextNode: {
		input: {
			required: {
				text: ["STRING", { multiline: true }],
				narrator_voice: ["COMBO", { options: ROSTER_PATHS }],
				seed: ["INT", { default: 1, min: 0, max: SEED_INT_MAX }],
			},
		},
	},
};
const fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(OBJECT_INFO) });

/* the entry exactly as the panel stored it for that import (store/index.json): no voice binding */
const LEGACY_BINDINGS = [
	{ node: "3", input: "seed", ph: "seed" },
	{ node: "3", input: "text", ph: "text" },
];

/* the three prepare steps a tts run goes through before the graph faces ComfyUI, in the order the
   runtime stores them (filtered out of the exported array, never hand-ordered) */
const PREPARE_IDS = ["merge-params", "tts-voice-autobind", "tts-seed-rotation"];
const PREPARE = RUN_PREPARE_STEPS.filter((step) => PREPARE_IDS.includes(step.id));
const allIds = RUN_PREPARE_STEPS.map((step) => step.id);
eq(PREPARE.length, 3, "merge-params, tts-voice-autobind and tts-seed-rotation are all real prepare steps");
eqJson(PREPARE.map((step) => step.id), PREPARE_IDS, "…and they are replayed in the runtime's own order (voice before seed: the seed step copies state.entry)");
for (const id of PREPARE_IDS) ok(allIds.indexOf(id) < allIds.indexOf("aspect-ratio-slots"), `"${id}" sits in the prepare phase, before any ComfyUI-facing step`);

/* the attempt loop's ladder, replicated from lib/runtime.js — pinned against the source at the bottom
   of this file. The route submits ONE row per comfy_tts call with count:1, so attempt is always 1. */
const ATTEMPT = 1;
function ladderOf(state) {
	const baseParams = state.baseParams;
	const seedPinned = baseParams.seed !== undefined;
	return seedPinned
		? state.ttsSeedBase === undefined
			? baseParams
			: { ...baseParams, seed: shiftSeed(state.ttsSeedBase, ATTEMPT - 1) }
		: { ...baseParams, seed: 0 };
}

/* ---------------------------------------------------------------- harness: route → runRow → graph */

function postReq(body) {
	const buf = Buffer.from(JSON.stringify(body));
	return { method: "POST", url: TTS_RUN_ROUTE_PATH, headers: { "content-type": "application/json" }, [Symbol.asyncIterator]: async function* () { yield buf; } };
}
function fakeRes() {
	const res = { statusCode: 0, headers: null, text: "", json: null, writeHead(code, headers) { res.statusCode = code; res.headers = headers ?? null; }, end(chunk) { res.text = typeof chunk === "string" ? chunk : ""; try { res.json = JSON.parse(res.text); } catch { res.json = null; } } };
	return res;
}

/**
 * One matrix submission against a real store entry, with runRow replaying the real single-row chain.
 * Returns the HTTP response plus, per submitted row, the graph that the binding writer produced.
 */
async function submit({ entryName = "index2.5-TTS", bindings = LEGACY_BINDINGS, graph = ttsGraph(), voices, count, text = "矩阵要念的这句话", workflow = entryName, scenarioNote = "" }) {
	const dirs = [];
	const storeDir = mkdtempSync(join(tmpdir(), "ttsrun-store-"));
	dirs.push(storeDir);
	const wfStore = createWorkflowStore(storeDir, { log: { warn() {}, log() {}, error() {} } });
	const saved = wfStore.save({ name: entryName, kind: "tts", graph, bindings, defaults: {}, tags: [], order: 1005 });
	ok(saved === true || saved === undefined || typeof saved === "object", `the ${entryName} tts entry saved in the temp store ${scenarioNote}`);

	const rows = [];
	const config = { baseUrl: `http://127.0.0.1:818${rows.length}` }; // unique per harness: the voice cache must not leak between scenarios
	const settings = createSettingsStore(join(storeDir, "settings"), { log: { warn() {}, log() {}, error() {} } });

	const runRow = async ({ sessionId, cwd, text: rowText, voice, seed, label, workflowName, round, totalRounds }) => {
		/* exactly what index.js's runRow dep does, minus the network half of runComfyUI */
		const entry = pickWorkflow({}, "tts", workflowName, rowText, wfStore);
		const graphCopy = await loadWorkflow(entry, cwd || process.cwd());
		const state = {
			kind: "tts",
			config,
			entry,
			graph: graphCopy,
			params: { text: rowText, voice, count: 1, seed },
			sessionCwd: cwd || process.cwd(),
			exec: { signal: new AbortController().signal, agent: { session: { id: sessionId, header: { cwd: cwd || process.cwd() } }, options: {} } },
		};
		await runSteps(PREPARE, state);
		const fullParams = ladderOf(state);
		const injected = structuredClone(graphCopy);
		applyBindings(injected, state.entry.bindings ?? [], fullParams);
		rows.push({
			voice,
			seed,
			round,
			label,
			totalRounds,
			narratorVoice: injected["3"].inputs.narrator_voice,
			altVoice: injected["3"].inputs.alt_voice,
			nodeSeed: injected["3"].inputs.seed,
			nodeText: injected["3"].inputs.text,
			language: injected["1"].inputs.language,
			temperature: injected["1"].inputs.temperature,
			maxChars: injected["3"].inputs.max_chars_per_chunk,
			format: injected["13"].inputs.format,
			leftovers: leftoverPlaceholders(injected),
			bindings: state.entry.bindings,
			seedNote: state.ttsVoiceNote,
			seedBase: state.ttsSeedBase,
		});
		return { promptId: `pid-${rows.length}`, files: [{ path: `tmp/${sessionId}/tts/clip-${rows.length}.flac`, kind: "audio" }], failures: [] };
	};

	const routes = new Map();
	const webServer = { register: (route) => routes.set(`${route.kind} ${route.path}`, route) };
	const warns = [];
	registerTtsRoutes({ effect: (fn) => { fn(); }, get: () => undefined }, webServer, { config, settings, wfStore, runRow, fetchImpl, log: { warn: (m) => warns.push(String(m)), log() {}, error() {} } });
	ok(routes.has(`exact ${TTS_RUN_ROUTE_PATH}`), "the direct-run route is registered by registerTtsRoutes");

	clearVoiceCache();
	const res = fakeRes();
	await routes.get(`exact ${TTS_RUN_ROUTE_PATH}`).handler(postReq({ sessionId: `sess-${rows.length || "s"}`, text, voices, count, workflow, cwd: storeDir }), res);
	const storeBindings = wfStore.get(entryName)?.bindings ?? null;
	return { res, json: res.json, rows, storeBindings, warns, cleanup: () => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } };
}

const VOICES_A_B = ["voices_examples/中-男性-嘎子哥-东北/high.wav", "voices_examples/英-女性-终末地-伊冯/13.wav"];

/* ---------------------------------------------------------------- 1) 2 音色 × 2 重抽, old entry (no voice binding) */
{
	const run = await submit({ voices: VOICES_A_B, count: 2, scenarioNote: "(legacy entry)" });
	try {
		eq(run.res.statusCode, 200, `the matrix submitted (2 音色 × 2 次): ${run.res.text.slice(0, 300)}`);
		eq(run.json.ok, true, "…and the response says ok");
		eq(run.rows.length, 4, "four single-row comfy_tts calls for a 2×2 matrix");
		eqJson(run.json.matrix, { voices: 2, count: 2, rows: 4 }, "…the response reports the same matrix it ran");

		/* matrix order = the route's own expansion, which this test re-derives from lib/voices.js */
		const expected = ttsMatrix(VOICES_A_B, 2);
		eqJson(run.rows.map((r) => ({ voice: r.voice, round: r.round })), expected.map((r) => ({ voice: r.voice, round: r.round })), "row order is round-major (A 1, B 1, A 2, B 2), so the first two clips already cover every speaker");

		/* THE OBS-F ASSERTION: the ticked speaker lands in the graph the prompt would carry */
		run.rows.forEach((row, i) => {
			eq(row.narratorVoice, expected[i].voice, `row ${i + 1}: the checked voice is what sits in UnifiedTTSTextNode.narrator_voice (not the workflow's default 中-男性-嘎子哥)`);
			eq(row.nodeSeed, row.seed, `row ${i + 1}: the seed the route handed the row is the seed in the graph`);
			eq(row.nodeText, "矩阵要念的这句话", `row ${i + 1}: text landed on the same node`);
			eq(row.leftovers.length, 0, `row ${i + 1}: nothing left unfilled in the graph`);
			eq(row.language, "Chinese", `row ${i + 1}: IndexTTSEngineNode.language keeps its API default`);
			eq(row.temperature, 0.6, `row ${i + 1}: …temperature likewise`);
			eq(row.maxChars, 250, `row ${i + 1}: …and the text node's other settings`);
			eq(row.format, "flac", `row ${i + 1}: …and the save node's format`);
			eq(row.totalRounds, 2, `row ${i + 1}: the row knows the round total (labels read 第 n/2 次)`);
			ok(String(row.label).includes("·"), `row ${i + 1}: the bus label carries the speaker name plus the round`);
		});

		/* seeds: every row different, ascending by exactly one, inside INT range, never the stored default */
		const seeds = run.rows.map((r) => r.nodeSeed);
		eq(new Set(seeds).size, 4, "four rows → four different seeds (a 重抽 of the same line must not return the identical clip)");
		for (let i = 1; i < seeds.length; i += 1) eq(seeds[i], seeds[i - 1] + 1, `row ${i + 1}'s seed is the previous one +1 (the ladder the receipt reports per artifact)`);
		for (const seed of seeds) ok(Number.isInteger(seed) && seed >= 0 && seed <= SEED_INT_MAX, `seed ${seed} is a plain non-negative INT inside the ComfyUI range`);
		ok(!seeds.includes(1175903842), "the seed authored in the imported graph is never reused as a matrix value");
		ok(!run.rows.some((r) => r.seedNote !== undefined), "a fresh autobind of a legacy entry is not reported as a swap (no note)");

		/* the response echoes the seeds it ran, so a user can reproduce a clip from the receipt alone */
		eqJson(run.json.rows.map((r) => r.seed), run.rows.map((r) => r.seed), "the response rows carry the seed that actually ran");
		eqJson(run.json.promptIds, ["pid-1", "pid-2", "pid-3", "pid-4"], "…and the prompt ids of every row");

		/* nothing was written back: the run's entry copy is not the store's table */
		eqJson(run.storeBindings, LEGACY_BINDINGS, "the store's binding table is untouched after four rows (no voice binding written back, nothing to re-import)");
		ok(run.rows[0].bindings.some((b) => b.ph === "voice"), "…while the copy this run used does carry the runtime's voice binding");
		eq(run.warns.length, 0, "no warnings for a healthy matrix run");
	} finally {
		run.cleanup();
	}
}

/* ---------------------------------------------------------------- 2) a LIVE user voice binding is not taken over */
{
	const graph = ttsGraph();
	graph["3"].inputs.alt_voice = "voices/my-choice.wav"; // the user rebound the ph to their own input in the panel
	const run = await submit({ bindings: [...LEGACY_BINDINGS, { node: "3", input: "alt_voice", ph: "voice" }], graph, voices: VOICES_A_B, count: 2, scenarioNote: "(live user binding)" });
	try {
		eq(run.res.statusCode, 200, "the matrix still submits when the entry carries its own voice binding");
		eq(run.rows.length, 4, "…four rows");
		run.rows.forEach((row, i) => {
			eq(row.altVoice, VOICES_A_B[i % 2], `row ${i + 1}: the user's own voice input is what receives the ticked speaker`);
			eq(row.narratorVoice, "voices_examples/中-男性-嘎子哥-东北/high.wav", `row ${i + 1}: narrator_voice is NOT hijacked out from under their binding`);
			eq(row.seedNote, undefined, `row ${i + 1}: nothing is reported, because nothing was changed`);
		});
		ok(run.rows[0].bindings.some((b) => b.ph === "voice" && b.input === "alt_voice"), "…and the binding kept is exactly theirs");
		eqJson(run.storeBindings, [...LEGACY_BINDINGS, { node: "3", input: "alt_voice", ph: "voice" }], "…the store still holds only their binding");
	} finally {
		run.cleanup();
	}
}

/* ---------------------------------------------------------------- 3) OBS-D: a DEAD binding is replaced, and reported */
{
	const run = await submit({ bindings: [{ node: "3", input: "seed", ph: "seed" }, { node: "7", input: "voice", ph: "voice" }], voices: ["female/female_01.wav", "male/male_01.wav"], count: 2, scenarioNote: "(dead binding)" });
	try {
		eq(run.res.statusCode, 200, "the matrix submits even though the entry's voice binding points at a node this graph does not have");
		eq(run.rows.length, 4, "…four rows");
		run.rows.forEach((row, i) => {
			eq(row.narratorVoice, ["female/female_01.wav", "male/male_01.wav"][i % 2], `row ${i + 1}: the dead binding did NOT leave the batch on the workflow's default speaker`);
			ok(typeof row.seedNote === "string" && row.seedNote.includes("node 7.voice"), `row ${i + 1}: the swap is reported to the run result (${row.seedNote})`);
		});
		run.rows.forEach((row, i) => eq(row.bindings.filter((b) => b.ph === "voice").length, 1, `row ${i + 1}: the dead row was replaced, not accumulated (one voice binding)`));
		eqJson(run.storeBindings.map((b) => b.ph), ["seed", "voice"], "the store's stale row is left alone on disk (the fix is per-run, panel truth untouched)…");
		ok(run.storeBindings.some((b) => b.ph === "voice" && b.node === "7"), "…including the fact that it still names the deleted node 7");
	} finally {
		run.cleanup();
	}
}

/* ---------------------------------------------------------------- 4) one 音色 × 4 重抽 */
{
	const run = await submit({ voices: ["voices_examples/英-女性-终末地-伊冯/13.wav"], count: 4, scenarioNote: "(1×4)" });
	try {
		eq(run.res.statusCode, 200, "a single-speaker batch of four 重抽 submits");
		eq(run.rows.length, 4, "…four rows");
		const seeds = run.rows.map((r) => r.nodeSeed);
		eq(new Set(seeds).size, 4, "four 重抽 of the SAME line get four different seeds");
		for (let i = 1; i < seeds.length; i += 1) eq(seeds[i], seeds[i - 1] + 1, `…as a ladder (+1 each), which is what the sidecar records per artifact`);
		run.rows.forEach((row, i) => {
			eq(row.narratorVoice, "voices_examples/英-女性-终末地-伊冯/13.wav", `row ${i + 1}: same speaker on every 重抽`);
			eq(row.round, i + 1, `row ${i + 1}: round climbs 1..4`);
		});
	} finally {
		run.cleanup();
	}
}

/* ---------------------------------------------------------------- 5) an unnamed workflow still picks the tts entry */
{
	const run = await submit({ voices: ["female/female_01.wav"], count: 1, workflow: "", scenarioNote: "(no workflow name)" });
	try {
		eq(run.res.statusCode, 200, `the route may leave \`workflow\` empty: ${run.res.text.slice(0, 200)}`);
		eq(run.rows.length, 1, "…one row ran");
		eq(run.rows[0].narratorVoice, "female/female_01.wav", "…the single stored tts entry was picked and the speaker landed in narrator_voice");
	} finally {
		run.cleanup();
	}
}

/* ---------------------------------------------------------------- 6) the seam cannot drift silently */
{
	const read = (...parts) => readFileSync(new URL(`../${parts.join("/")}`, import.meta.url), "utf8");
	const rtSrc = read("lib", "runtime.js");
	ok(rtSrc.includes("seed: shiftSeed(state.ttsSeedBase, attempt - 1)"), "the attempt loop still builds its seed as base+attempt-1 — the ladder this test replicates");
	ok(rtSrc.includes("const seedPinned = baseParams.seed !== undefined;"), "…and a named seed still pins the ladder (so the route's per-row seed is honoured, not re-drawn)");
	ok(/attemptTotal = count,/.test(rtSrc) || rtSrc.includes("attemptTotal: count,"), "…the multi-draw loop keeps its own attempt index (the ladder is per attempt, not per batch)");
	const ttsSrc = read("lib", "routes", "tts.js");
	ok(ttsSrc.includes("seed: rowSeed"), "the route still hands runRow the ladder seed it computed for the row");
	ok(ttsSrc.includes("count: 1"), "…in one comfy_tts-shaped call per row (so a row = one attempt = one artifact)");
	const idxSrc = read("index.js");
	ok(idxSrc.includes("params: { text, voice, count: 1, seed }"), "index.js's runRow still forwards text/voice/seed into kind=tts");
}

console.log(`verify-tts-run-binding: ${checks} checks passed`);
