#!/usr/bin/env node
/* 0.5.0 TTS 表单流水线 (t2) — pure unit checks. NO network, NO settings.json / store write.
   Covers: the 音色 roster parsed out of a /object_info fixture, the IndexTTS (UnifiedTTSTextNode)
   placeholder bindings + the per-reroll seed target, the 音色 × 重抽 matrix, the POST
   /comfyui/tts/run body validation and its route handlers (fake webServer + fake runRow), and the
   index.js registration slices (comfy_tts_form must be read-only, the route must reuse runComfyUI). */

import assert from "node:assert";
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	clearLanguageCache,
	clearVoiceCache,
	fetchTtsVoices,
	findLanguageTarget,
	languageOfText,
	normalizeVoiceRows,
	parseLanguageOptions,
	parseVoiceOptions,
	parseVoicePath,
	suggestVoices,
	ttsMatrix,
	validateTtsRunBody,
	voiceRow,
	TTS_FORM_COUNT_MAX,
	TTS_FORM_COUNT_MIN,
	TTS_RUN_MAX_ROWS,
	VOICE_NONE_OPTION,
} from "../lib/voices.js";
import { applyBindings, autoBind, findTtsSeedTarget, createWorkflowStore } from "../lib/workflows.js";
import { RUN_PREPARE_STEPS, SEED_INT_MAX, shiftSeed } from "../lib/runtime.js";
import { friendlyAudioFile, registerTtsRoutes, resolveTtsEntryForLanguage, scriptMismatchNote, ttsFormPayloadOf, TTS_RUN_ROUTE_PATH, TTS_SAMPLE_ROUTE_PATH, TTS_VOICES_ROUTE_PATH, pickTtsWorkflowEntry } from "../lib/routes/tts.js";
import { createSettingsStore } from "../lib/settings.js";
import { attachTtsLanguages, inspectWorkflows } from "../lib/inspect.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const readSrc = (...parts) => readFileSync(join(HERE, "..", ...parts), "utf8");
const quietLog = { warn: () => {}, log: () => {} };

let checks = 0;
function ok(cond, what) {
	checks += 1;
	assert.ok(cond, what);
}
function eq(actual, expected, what) {
	checks += 1;
	assert.strictEqual(actual, expected, `${what} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
}
function deepEq(actual, expected, what) {
	checks += 1;
	assert.deepStrictEqual(actual, expected, what);
}
function match(text, re, what) {
	checks += 1;
	assert.ok(re.test(text), `${what}: ${JSON.stringify(text)} does not match ${re}`);
}

/* -------------------------------------------------------------------------- */
/* fixtures: the real 真机 shapes (index2.5-TTS.json API graph + its COMBO)    */
/* -------------------------------------------------------------------------- */

const VOICE_PATHS = [
	VOICE_NONE_OPTION,
	"voices_examples/中-男性-嘎子哥-东北/high.wav",
	"voices_examples/英-女性-终末地-伊冯/13.wav",
	"voices_examples/泰-男性-口播/1.wav",
	"voices_examples/日-女性-测试/1.wav",
	"voices_examples/韩-男性-测试/1.wav",
	"female/female_01.wav",
	"male/male_01.wav",
	"higgs_audio/mystery.wav",
	"custom/weird-name/x.wav",
];

/** What GET /object_info/UnifiedTTSTextNode answers (COMBO = [kind, {options}]). */
const OBJECT_INFO = {
	UnifiedTTSTextNode: {
		input: {
			required: {
				TTS_engine: [["INDEXTTSENGINE"]],
				text: ["STRING", { multiline: true, default: "" }],
				narrator_voice: ["COMBO", { options: VOICE_PATHS, tooltip: "参考音频" }],
				seed: ["INT", { default: 1, min: 0, max: 2 ** 31 - 1 }],
				max_chars_per_chunk: ["INT", { default: 250 }],
			},
			optional: {
				chunk_combination_method: [["auto", "sequential", "sentence"]],
				enable_audio_cache: ["BOOLEAN", { default: true }],
			},
		},
	},
};

/** The example workflow as stored (API form): node 3 is the TTS text node, 13 saves the audio. */
function ttsGraph() {
	return {
		1: { class_type: "IndexTTSEngineNode", _meta: { title: "IndexTTS Engine" }, inputs: { model_path: "IndexTTS-2.5", device: "cuda", language: "Chinese", use_random: false, temperature: 0.6 } },
		2: { class_type: "IndexTTSEmotionOptionsNode", _meta: { title: "Emotion" }, inputs: {} },
		3: {
			class_type: "UnifiedTTSTextNode",
			_meta: { title: "🎤 TTS Text" },
			inputs: {
				text: "大家好，这是一段用于测试的中文文本。",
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

/* -------------------------------------------------------------------------- */
/* 1) 音色解析                                                                 */
/* -------------------------------------------------------------------------- */

const paths = parseVoiceOptions(OBJECT_INFO);
eq(paths.length, VOICE_PATHS.length - 1, "the COMBO roster drops \"none\"");
ok(!paths.includes(VOICE_NONE_OPTION), "\"none\" is filtered out of the roster");
eq(paths[0], "voices_examples/中-男性-嘎子哥-东北/high.wav", "ComfyUI's own option order is kept");

/* 真机 2026-11-20：ComfyUI 实际回的是经典形状 `[[options…], {…}]`（roster 就是 entry[0]），
   不是 `["COMBO", { options }]`；只认后者会让真机读到 0 个音色。 */
const CLASSIC_INFO = {
	UnifiedTTSTextNode: { input: { required: { narrator_voice: [VOICE_PATHS, { tooltip: "参考音频" }] } } },
};
const classicPaths = parseVoiceOptions(CLASSIC_INFO);
deepEq(classicPaths, paths, "the classic [[options], {…}] COMBO spelling parses to the identical roster");

const gazi = parseVoicePath("voices_examples/中-男性-嘎子哥-东北/high.wav");
eq(gazi.lang, "中", "中 prefix → lang token");
eq(gazi.gender, "男", "男性 → gender token");
eq(gazi.langCode, "zh", "langCode for filtering");
eq(gazi.genderCode, "male", "genderCode for filtering");
eq(gazi.name, "嘎子哥-东北", "the speaker name keeps its own dashes");
eq(gazi.label, "嘎子哥-东北·high", "label = 名称·文件名");
eq(gazi.family, "voices_examples", "the pack directory is recognised, not treated as a 语种");
eq(gazi.path, "voices_examples/中-男性-嘎子哥-东北/high.wav", "path stays verbatim (the node only takes that string)");

const yvonne = parseVoicePath("voices_examples/英-女性-终末地-伊冯/13.wav");
eq(yvonne.lang, "英", "英文 prefix");
eq(yvonne.gender, "女", "女性 prefix");
eq(yvonne.label, "终末地-伊冯·13", "label of an English 语种 row");

const thai = parseVoicePath("voices_examples/泰-男性-口播/1.wav");
eq(thai.lang, "泰", "泰 prefix maps to a 语种, not to 未分类");

const female = parseVoicePath("female/female_01.wav");
eq(female.gender, "女", "a female/ pack directory names the 性别");
eq(female.lang, null, "…but no 语种 is invented");
eq(female.label, "female_01", "label falls back to the file stem");

const higgs = parseVoicePath("higgs_audio/mystery.wav");
eq(higgs.lang, null, "higgs_audio names nothing about 语种");
eq(higgs.gender, null, "…nor about 性别");
eq(higgs.label, "mystery", "label = file stem for an unknown pack");

const weird = parseVoicePath("custom/weird-name/x.wav");
eq(weird.label, "custom/weird-name/x.wav", "an unparseable path keeps its ORIGINAL path as the label");
eq(weird.lang, null, "no 语种 guessed for an unknown prefix");
deepEq([weird.gender, weird.name], [null, null], "no 性别 / 名称 guessed either");

deepEq(Object.keys(voiceRow(gazi)), ["path", "label", "lang", "gender"], "the roster row shape is exactly the 4 keys the card reads");
const roster = normalizeVoiceRows([...paths, paths[0], ""]);
eq(roster.length, paths.length, "roster de-duplicates and drops empty entries");

eq(languageOfText("你好，世界").token, "中", "CJK text → 中文");
eq(languageOfText("你好，世界").code, "zh", "…with the machine code alongside");
eq(languageOfText("hello there").token, "英", "latin text → 英文");
eq(languageOfText("こんにちは").token, "日", "kana → 日文");
eq(languageOfText("สวัสดี").token, "泰", "thai script → 泰文");
eq(languageOfText("12345"), null, "text with no letters guesses nothing");

const suggestedZhMale = suggestVoices(roster, { language: "中文", gender: "male" });
deepEq(suggestedZhMale, ["voices_examples/中-男性-嘎子哥-东北/high.wav"], "language+gender filter (aliases 中文 / male)");
deepEq(suggestVoices(roster, { gender: "女" }), [
	"voices_examples/英-女性-终末地-伊冯/13.wav",
	"voices_examples/日-女性-测试/1.wav",
	"female/female_01.wav",
], "gender-only suggestion");
deepEq(suggestVoices(roster, { text: "สวัสดีครับ" }), ["voices_examples/泰-男性-口播/1.wav"], "no explicit filter → the text's own script decides");
eq(suggestVoices(roster, { language: "fr" }).length, 8, "a 语种 nobody has degrades to the head of the list (capped) instead of offering nothing");

/* -------------------------------------------------------------------------- */
/* 2) fetchTtsVoices: cache, stale hit, dead ComfyUI — never a throw           */
/* -------------------------------------------------------------------------- */

const scratch = mkdtempSync(join(tmpdir(), "dsh-tts-form-"));
try {
	clearVoiceCache();
	let fetches = 0;
	const jsonFetch = async () => {
		fetches += 1;
		return { ok: true, status: 200, async text() { return JSON.stringify(OBJECT_INFO); } };
	};
	const base = "http://127.0.0.1:8188";
	const first = await fetchTtsVoices(base, { fetchImpl: jsonFetch });
	eq(first.ok, true, "a reachable ComfyUI answers ok");
	eq(first.voices.length, paths.length, "…with the parsed roster");
	eq(first.fromCache, false, "the first read is a real request");
	const second = await fetchTtsVoices(base, { fetchImpl: jsonFetch });
	eq(second.fromCache, true, "the second read inside the TTL is served from the cache");
	eq(fetches, 1, "…and costs no request (short-TTL cache, as the contract asks)");
	const expired = await fetchTtsVoices(base, { fetchImpl: jsonFetch, ttlMs: 0 });
	eq(expired.fromCache, false, "ttlMs 0 forces a refresh (the panel's 重新读取 path)");
	eq(fetches, 2, "…with one more request");

	const dead = await fetchTtsVoices("http://127.0.0.1:8199", { fetchImpl: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:8199"); } });
	eq(dead.ok, false, "an unreachable ComfyUI with nothing cached → ok:false");
	match(dead.error, /object_info\/UnifiedTTSTextNode/, "…and the error names the endpoint it tried");
	match(dead.error, /ECONNREFUSED/, "…and carries the real cause");

	// ttlMs 0 forces the request past the fresh-cache short-circuit, so this exercises the failure path
	const stale = await fetchTtsVoices(base, { fetchImpl: async () => { throw new Error("socket hang up"); }, ttlMs: 0 });
	eq(stale.ok, true, "a ComfyUI that died mid-session keeps the last roster instead of emptying the card");
	eq(stale.stale, true, "…and says so");
	eq(stale.voices.length, paths.length, "…with the same rows");

	const wrongNode = await fetchTtsVoices("http://127.0.0.1:8187", { fetchImpl: async () => ({ ok: true, status: 200, async text() { return JSON.stringify({ SomeOtherNode: {} }); } }) });
	eq(wrongNode.ok, false, "a payload without the TTS text node is a readable error");
	match(wrongNode.error, /没有 \/object_info\/UnifiedTTSTextNode/, "…that explains the node class");

	const badBase = await fetchTtsVoices("", { fetchImpl: jsonFetch });
	eq(badBase.ok, false, "a blank baseUrl is refused before any request");
	match(badBase.error, /ComfyUI 地址无效/, "…with its own message");

	const notJson = await fetchTtsVoices("http://127.0.0.1:8186", { fetchImpl: async () => ({ ok: true, status: 200, async text() { return "<html>502 bad gateway</html>"; } }) });
	eq(notJson.ok, false, "an HTML answer from a proxy is a readable error, not a crash");

	/* ---------------------------------------------------------------------- */
	/* 3) IndexTTS bindings: text / narrator_voice(COMBO) / seed               */
	/* ---------------------------------------------------------------------- */

	const graph = ttsGraph();
	const bindings = autoBind(graph, "tts");
	const find = (ph) => bindings.find((binding) => binding.ph === ph);
	deepEq(find("text"), { node: "3", input: "text", ph: "text" }, "R11 binds text → UnifiedTTSTextNode.inputs.text");
	deepEq(find("voice"), { node: "3", input: "narrator_voice", ph: "voice" }, "R11 binds voice → the COMBO narrator_voice (name-shaped match, not a scalar-type guess)");
	deepEq(find("seed"), { node: "3", input: "seed", ph: "seed" }, "R5 already claims the unwired seed on the same node");
	ok(find("negative") === undefined && find("steps") === undefined, "the tts kind does not grow image-only slots");

	deepEq(findTtsSeedTarget(graph), { node: "3", input: "seed" }, "findTtsSeedTarget locates the seed input on the TTS text node");
	const wiredSeed = ttsGraph();
	wiredSeed["3"].inputs.seed = ["9", 0];
	eq(findTtsSeedTarget(wiredSeed), null, "a seed wired to a control node is left exactly as authored");
	eq(findTtsSeedTarget({ 1: { class_type: "KSampler", inputs: { seed: 5 } } }), null, "…and a KSampler-only graph has no TTS seed target");

	const injected = structuredClone(graph);
	applyBindings(injected, bindings, { text: "第二遍的台词", voice: "female/female_01.wav", seed: 424242 });
	eq(injected["3"].inputs.text, "第二遍的台词", "applyBindings writes the line into node 3");
	eq(injected["3"].inputs.narrator_voice, "female/female_01.wav", "applyBindings writes the 音色 path verbatim into the COMBO");
	eq(injected["3"].inputs.seed, 424242, "applyBindings writes that reroll's seed");
	eq(injected["1"].inputs.language, "Chinese", "IndexTTSEngineNode.language keeps the API default (nothing else is touched)");
	eq(injected["1"].inputs.temperature, 0.6, "…nor any other engine parameter");
	eq(injected["13"].inputs.format, "flac", "…nor the save node");

	// the other kinds must be untouched by R11's widening
	const imageBindings = autoBind(ttsGraph(), "image");
	ok(!imageBindings.some((binding) => binding.ph === "voice"), "kind=image never binds a voice slot (R11 stays tts-only)");
	ok(!imageBindings.some((binding) => binding.input === "narrator_voice"), "kind=image never binds narrator_voice at all");
	ok(!autoBind(ttsGraph(), "video").some((binding) => binding.ph === "voice"), "kind=video likewise");

	// the reroll ladder: every attempt of one row, and every row of one batch, differ
	const seeds = [];
	for (let i = 0; i < 6; i += 1) seeds.push(shiftSeed(1175903842, i));
	eq(seeds[0], 1175903842, "shiftSeed(base, 0) is the base itself");
	eq(new Set(seeds).size, 6, "六次重抽六个不同 seed");
	eq(shiftSeed(1175903842, -1), 1175903841, "a negative offset steps back");
	eq(shiftSeed(SEED_INT_MAX - 1, 3), 2, "the ladder wraps inside the INT range instead of overflowing");
	ok(seeds.every((seed) => seed >= 0 && seed <= SEED_INT_MAX), "every ladder value stays a legal INT");

	// the runtime's own tts prepare step, driven directly (no network, no fake ComfyUI needed)
	const seedStep = RUN_PREPARE_STEPS.find((step) => step.id === "tts-seed-rotation");
	ok(seedStep !== undefined, "RUN_PREPARE_STEPS carries the tts-seed-rotation step");
	eq(seedStep.applies({ kind: "image" }), false, "…tts only");
	eq(seedStep.applies({ kind: "tts" }), true, "…and it applies to a tts run");
	{
		const state = { kind: "tts", graph: ttsGraph(), entry: { name: "index2.5-TTS", kind: "tts", bindings: [] }, baseParams: {}, params: {} };
		await seedStep.run(state);
		deepEq(state.entry.bindings, [{ node: "3", input: "seed", ph: "seed" }], "a stored entry that never bound the seed still gets the in-memory binding the attempt half needs");
		ok(Number.isInteger(state.baseParams.seed) && state.baseParams.seed >= 0 && state.baseParams.seed < 2 ** 31, "…and a base seed is pinned so attempt i runs base+i instead of repeating one clip");
		eq(state.ttsSeedBase, state.baseParams.seed, "…recorded for the ladder");
		eq(state.entry.bindings.length, 1, "…appended to a copy, not to the shared entry object");
		const already = { kind: "tts", graph: ttsGraph(), entry: { name: "x", kind: "tts", bindings: autoBind(ttsGraph(), "tts") }, baseParams: { seed: 7 }, params: {} };
		const beforeCount = already.entry.bindings.length;
		await seedStep.run(already);
		eq(already.entry.bindings.length, beforeCount, "an entry whose analyze already bound the seed gets no duplicate");
		eq(already.baseParams.seed, 7, "a caller that named a seed keeps it (the matrix row's own seed)");
		eq(already.ttsSeedBase, 7, "…and it becomes the ladder base");
		const wired = ttsGraph();
		wired["3"].inputs.seed = ["9", 0];
		const wiredState = { kind: "tts", graph: wired, entry: { name: "x", kind: "tts", bindings: [] }, baseParams: {}, params: {} };
		await seedStep.run(wiredState);
		eq(wiredState.baseParams.seed, undefined, "a graph whose seed is wired to a control node is left exactly as authored");
		eq(wiredState.entry.bindings.length, 0, "…no binding appended, no seed pinned");
		eq(wiredState.ttsSeedBase, undefined, "…and the attempt loop keeps its per-attempt random draw for that case");
		const ladder = [];
		for (let attempt = 1; attempt <= 4; attempt += 1) ladder.push(shiftSeed(already.ttsSeedBase, attempt - 1));
		eq(ladder[0], 7, "attempt 1 runs the pinned seed itself");
		eq(new Set(ladder).size, 4, "四次重抽四个 seed，同一次调用里也不会重复");
	}

	/* ---------------------------------------------------------------------- */
	/* 4) matrix + body validation                                            */
	/* ---------------------------------------------------------------------- */

	deepEq(ttsMatrix(["a", "b"], 2), [
		{ voice: "a", round: 1, seedOffset: 0 },
		{ voice: "b", round: 1, seedOffset: 1 },
		{ voice: "a", round: 2, seedOffset: 2 },
		{ voice: "b", round: 2, seedOffset: 3 },
	], "matrix is round-robin, so the first renders already cover every 音色");
	eq(ttsMatrix(["a"], 4).length, 4, "count 4 = 4 rerolls of the one speaker");
	eq(ttsMatrix(["a"], TTS_FORM_COUNT_MAX + 1).length, 1, "an out-of-range count falls back to the card minimum");
	eq(new Set(ttsMatrix(["a", "b", "c"], 3).map((row) => row.seedOffset)).size, 9, "every row of the matrix gets its own seed offset");

	const rosterSet = new Set(paths);
	const valid = validateTtsRunBody({ sessionId: "sess-1", text: "你好", voices: ["female/female_01.wav", "male/male_01.wav"], count: 2 }, rosterSet);
	eq(valid.ok, true, "a legal body validates");
	eq(valid.rows.length, 4, "2 音色 × 2 = 4 rows");
	eq(validateTtsRunBody({ sessionId: "s", text: "x", voices: paths.slice(0, 1) }, rosterSet).count, 1, "an omitted count defaults to 1 (TTS_FORM_COUNT_MIN)");
	eq(validateTtsRunBody({ sessionId: "s", text: "x", voices: paths.slice(0, 1), count: "3" }, rosterSet).ok, true, "a JSON string \"3\" is accepted as 3");
	for (const bad of [
		{ body: null, re: /body must be a JSON object/ },
		{ body: { text: "x", voices: ["male/male_01.wav"] }, re: /sessionId is required/ },
		{ body: { sessionId: "s", voices: ["male/male_01.wav"] }, re: /text is required/ },
		{ body: { sessionId: "s", text: "x", voices: [] }, re: /non-empty array/ },
		{ body: { sessionId: "s", text: "x", voices: ["   "] }, re: /empty entry/ },
		{ body: { sessionId: "s", text: "x", voices: [VOICE_NONE_OPTION] }, re: /must not contain "none"/ },
		{ body: { sessionId: "s", text: "x", voices: ["voices_examples/中-男性-嘎子哥-东北/NOPE.wav"] }, re: /voice not in the ComfyUI roster/ },
		{ body: { sessionId: "s", text: "x", voices: ["male/male_01.wav"], count: 0 }, re: /count must be an integer 1–4/ },
		{ body: { sessionId: "s", text: "x", voices: ["male/male_01.wav"], count: 5 }, re: /count must be an integer 1–4/ },
		{ body: { sessionId: "s", text: "x", voices: ["male/male_01.wav"], count: 1.5 }, re: /count must be an integer 1–4/ },
		{ body: { sessionId: "s", text: "x".repeat(4001), voices: ["male/male_01.wav"] }, re: /text is too long/ },
		{ body: { sessionId: "s", text: "x", voices: paths.slice(0, TTS_RUN_MAX_ROWS), count: TTS_FORM_COUNT_MAX }, re: /矩阵太大/ },
	]) {
		const result = validateTtsRunBody(bad.body, rosterSet);
		eq(result.ok, false, `rejected: ${bad.re}`);
		eq(result.status, 400, "…with 400");
		match(result.error, bad.re, "…and a specific reason");
	}
	eq(validateTtsRunBody({ sessionId: "s", text: "x", voices: ["male/male_01.wav", "male/male_01.wav"] }, rosterSet).voices.length, 1, "a voice ticked twice is submitted once");

	/* ---------------------------------------------------------------------- */
	/* 5) the routes: GET /comfyui/tts/voices + POST /comfyui/tts/run          */
	/* ---------------------------------------------------------------------- */

	const ctx = { effect: (fn) => fn() };
	const routes = new Map();
	const webServer = { register: (route) => routes.set(`${route.kind} ${route.path}`, () => {}) };
	const settingsStore = createSettingsStore(scratch);
	registerTtsRoutes(ctx, webServer, { config: { baseUrl: base }, settings: settingsStore, wfStore: createWorkflowStore(join(scratch, "empty-store")), log: quietLog, fetchImpl: jsonFetch, runRow: async () => { throw new Error("unused in this case"); } });
	ok(routes.has(`exact ${TTS_VOICES_ROUTE_PATH}`), "GET /comfyui/tts/voices is registered");
	ok(routes.has(`exact ${TTS_RUN_ROUTE_PATH}`), "POST /comfyui/tts/run is registered");

	function fakeRes() {
		const res = { statusCode: 0, headers: null, text: "", writeHead(code, headers) { res.statusCode = code; res.headers = headers; }, end(body) { res.text = typeof body === "string" ? body : String(body ?? ""); } };
		return res;
	}
	function postReq(body) {
		const buffer = Buffer.from(JSON.stringify(body));
		return { method: "POST", url: TTS_RUN_ROUTE_PATH, headers: { "content-type": "application/json", "content-length": String(buffer.length) }, [Symbol.asyncIterator]: async function* () { yield buffer; } };
	}
	function getReq(path, query = "") {
		return { method: "GET", url: `${path}${query}`, headers: {} };
	}
	async function post(body) {
		clearVoiceCache();
		const res = fakeRes();
		await callRunHandler(postReq(body), res);
		return { status: res.statusCode, json: res.text === "" ? null : JSON.parse(res.text) };
	}

	// a route handler is fetched through the module's own registration, so capture it directly
	let callRunHandler = null;
	let callGetHandler = null;
	{
		const captureServer = {
			register: (route) => {
				if (route.path === TTS_RUN_ROUTE_PATH) callRunHandler = route.handler;
				if (route.path === TTS_VOICES_ROUTE_PATH) callGetHandler = route.handler;
			},
		};
		registerTtsRoutes(ctx, captureServer, { config: { baseUrl: base }, settings: settingsStore, wfStore: createWorkflowStore(join(scratch, "empty-store2")), log: quietLog, fetchImpl: jsonFetch, runRow: async () => ({ promptId: "", files: [] }) });
	}
	ok(callRunHandler !== null && callGetHandler !== null, "both handlers were captured");
	{
		// an incomplete dependency set must not half-register the routes (the run route would 500 on every row)
		const warned = [];
		const emptyServer = { register: (route) => warned.push(route.path) };
		registerTtsRoutes(ctx, emptyServer, { config: { baseUrl: base }, settings: settingsStore, wfStore: createWorkflowStore(join(scratch, "empty-store3")), log: { warn: (m) => warned.push(m), log: () => {} }, fetchImpl: jsonFetch });
		eq(warned.length, 1, "without runRow nothing is registered");
		match(warned[0], /TTS 表单路由未注册/, "…and the reason is logged once");
	}

	const voicesRes = fakeRes();
	await callGetHandler(getReq(TTS_VOICES_ROUTE_PATH, "?text=%E4%BD%A0%E5%A5%BD"), voicesRes);
	eq(voicesRes.statusCode, 200, "GET voices → 200 for a reachable ComfyUI");
	const form = JSON.parse(voicesRes.text);
	eq(form.voices.length, paths.length, "the card gets the whole roster");
	eq(form.defaults.count, 1, "defaults.count comes from settings (ttsCount fallback 1)");
	eq(form.defaults.text, "你好", "and defaults.text is what was asked for");
	deepEq(form.suggested, ["voices_examples/中-男性-嘎子哥-东北/high.wav"], "a Chinese line pre-ticks the Chinese speaker");
	eq(form.workflow, null, "an empty store has no kind=tts entry");
	match(form.workflowError, /kind=tts/, "…and the payload says so in the card's words");
	match(form.note, /音色 × 重抽 1–4/, "the note explains the matrix the 确认 button will fire");

	// a store WITH a tts entry: the workflow field, and comfy_inspect kind=tts listing it
	const filledStore = createWorkflowStore(join(scratch, "store"));
	filledStore.save({ name: "index2.5-TTS", kind: "tts", graph: ttsGraph(), bindings: autoBind(ttsGraph(), "tts"), defaults: {}, tags: ["TTS", "IndexTTS"], order: 10 });
	eq(pickTtsWorkflowEntry(filledStore, "念一段台词").name, "index2.5-TTS", "the card names the tts entry a run would take");
	const inspected = inspectWorkflows(filledStore, {}, { kind: "tts" });
	eq(inspected.count, 1, "comfy_inspect kind=tts lists the stored TTS workflow");
	eq(inspected.entries[0].name, "index2.5-TTS", "…by name");
	match(inspected.entries[0].slots, /text/, "…and advertises its text slot");
	match(inspected.entries[0].slots, /voice/, "…plus the voice slot R11 now binds");
	eq(inspected.autoDefaults.tts, "index2.5-TTS", "…and its ★ auto default");
	const withWorkflow = ttsFormPayloadOf({ roster: { ok: true, voices: normalizeVoiceRows(paths) }, wfStore: filledStore, text: "hello", count: 3 });
	eq(withWorkflow.workflow.name, "index2.5-TTS", "ttsFormPayloadOf carries the workflow name/kind");
	eq(withWorkflow.workflow.kind, "tts", "…and the kind");
	eq(withWorkflow.defaults.count, 3, "count passes through when it is inside 1–4");
	eq(ttsFormPayloadOf({ roster: { ok: true, voices: [] }, wfStore: filledStore, text: "x", count: 9 }).defaults.count, TTS_FORM_COUNT_MIN, "a count outside the card range falls back to the minimum");
	eq(withWorkflow.suggested[0], "voices_examples/英-女性-终末地-伊冯/13.wav", "an English line pre-ticks an English speaker");
	const deadForm = ttsFormPayloadOf({ roster: { ok: false, voices: [], error: "读不到 ComfyUI 的音色清单" }, wfStore: filledStore, text: "x", count: 1 });
	match(deadForm.error, /读不到/, "a dead ComfyUI reaches the card as a readable error field");
	eq(deadForm.voices.length, 0, "…with an empty table instead of a throw");

	// POST validation at the HTTP layer (the roster whitelist is fetched live)
	const bad1 = await post({ text: "你好", voices: ["female/female_01.wav"], count: 2 });
	eq(bad1.status, 400, "POST without sessionId → 400");
	match(bad1.json.error, /sessionId is required/, "…with the reason");
	const bad2 = await post({ sessionId: "s", text: "你好", voices: [], count: 2 });
	eq(bad2.status, 400, "POST with no 音色 ticked → 400");
	match(bad2.json.error, /non-empty array/, "…with the reason");
	const bad3 = await post({ sessionId: "s", text: "你好", voices: ["female/female_01.wav"], count: 7 });
	eq(bad3.status, 400, "POST count 7 → 400");
	match(bad3.json.error, /count must be an integer 1–4/, "…naming the 1–4 range");
	const bad4 = await post({ sessionId: "s", text: "你好", voices: ["nope/ghost.wav"], count: 1 });
	eq(bad4.status, 400, "POST with a voice off the roster → 400");
	match(bad4.json.error, /voice not in the ComfyUI roster/, "…pointing at the stale 勾选");

	// the happy path: 2 音色 × 2 = 4 rows, one runComfyUI-shaped call per row
	const runCalls = [];
	clearVoiceCache();
	const runServer = { register: (route) => { if (route.path === TTS_RUN_ROUTE_PATH) callRunHandler = route.handler; } };
	registerTtsRoutes(ctx, runServer, {
		config: { baseUrl: base },
		settings: settingsStore,
		wfStore: filledStore,
		log: quietLog,
		fetchImpl: jsonFetch,
		runRow: async (call) => {
			runCalls.push(call);
			return { promptId: `p-${runCalls.length}`, files: [`tmp/sess-live/tts/clip-${runCalls.length}.flac`], attempts: 1 };
		},
	});
	const okRes = fakeRes();
	await callRunHandler(postReq({ sessionId: "sess-live", text: "你好", voices: ["female/female_01.wav", "voices_examples/中-男性-嘎子哥-东北/high.wav"], count: 2, cwd: scratch }), okRes);
	eq(okRes.statusCode, 200, "a legal matrix runs");
	const ran = JSON.parse(okRes.text);
	eq(ran.ok, true, "ok:true");
	eq(runCalls.length, 4, "voices × count = 4 submissions, no model tool call involved");
	deepEq(runCalls.map((call) => call.voice), ["female/female_01.wav", "voices_examples/中-男性-嘎子哥-东北/high.wav", "female/female_01.wav", "voices_examples/中-男性-嘎子哥-东北/high.wav"], "round-robin so each 音色 answers early");
	eq(new Set(runCalls.map((call) => call.seed)).size, 4, "every reroll carries a different seed");
	deepEq(runCalls.map((call) => call.round), [1, 1, 2, 2], "the round number rides along for the label");
	ok(runCalls.every((call) => call.sessionId === "sess-live"), "every row is bound to the requesting session (that is what routes the artifact)");
	ok(runCalls.every((call) => typeof call.label === "string" && call.label.includes("第")), "each progress job gets a per-row label");
	ok(runCalls.every((call) => call.text === "你好"), "the line is passed through unchanged");
	eq(ran.promptIds.length, 4, "the response hands back the prompt ids");
	eq(ran.files.length, 4, "…and the landed audio (the same paths the session's asset list shows)");
	eq(ran.matrix.rows, 4, "…and the matrix it ran");
	eq(new Set(ran.rows.map((row) => row.seed)).size, 4, "the receipt echoes a distinct seed per row");
	match(ran.rows[0].label, /female_01 · 第 1\/2 次/, "the row label reads like the card's own row");
	ok(typeof ran.runId === "string" && ran.runId.length > 8, "runId is the app-side correlation key for the card");

	// per-row failure: the batch continues, and a total failure is a 502 with the reason
	clearVoiceCache();
	const partCalls = [];
	const partServer = { register: (route) => { if (route.path === TTS_RUN_ROUTE_PATH) callRunHandler = route.handler; } };
	registerTtsRoutes(ctx, partServer, {
		config: { baseUrl: base },
		settings: settingsStore,
		wfStore: filledStore,
		log: quietLog,
		fetchImpl: jsonFetch,
		runRow: async (call) => {
			partCalls.push(call);
			if (partCalls.length === 1) throw new Error("ComfyUI finished prompt 7 with no image or audio outputs (check the workflow's save node)");
			return { promptId: "p-2", files: ["tmp/s/tts/b.flac"] };
		},
	});
	const partRes = fakeRes();
	await callRunHandler(postReq({ sessionId: "sess-part", text: "你好", voices: ["female/female_01.wav"], count: 2 }), partRes);
	eq(partRes.statusCode, 200, "one failed row does not fail the batch");
	const part = JSON.parse(partRes.text);
	eq(part.rows.length, 2, "both rows are reported");
	match(part.rows[0].error, /no image or audio outputs/, "…the failed one with its error");
	eq(part.files.length, 1, "…and the good one's artifact still reaches the session");

	clearVoiceCache();
	const allFailServer = { register: (route) => { if (route.path === TTS_RUN_ROUTE_PATH) callRunHandler = route.handler; } };
	registerTtsRoutes(ctx, allFailServer, {
		config: { baseUrl: base },
		settings: settingsStore,
		wfStore: filledStore,
		log: quietLog,
		fetchImpl: jsonFetch,
		runRow: async () => { throw new Error("Connection refused"); },
	});
	const failRes = fakeRes();
	await callRunHandler(postReq({ sessionId: "sess-fail", text: "你好", voices: ["female/female_01.wav"], count: 1 }), failRes);
	eq(failRes.statusCode, 502, "every row failing → 502");
	match(JSON.parse(failRes.text).error, /Connection refused/, "…carrying the ComfyUI reason");
	clearVoiceCache();
	const afterFailRes = fakeRes();
	await callRunHandler(postReq({ sessionId: "sess-fail", text: "你好", voices: ["female/female_01.wav"], count: 1 }), afterFailRes);
	eq(afterFailRes.statusCode, 502, "the in-flight guard was released after the failed batch (not stuck at 409)");

	clearVoiceCache();
	const deadServer = { register: (route) => { if (route.path === TTS_RUN_ROUTE_PATH) callRunHandler = route.handler; } };
	registerTtsRoutes(ctx, deadServer, {
		config: { baseUrl: base },
		settings: settingsStore,
		wfStore: filledStore,
		log: quietLog,
		fetchImpl: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:8188"); },
		runRow: async () => { throw new Error("must not be reached"); },
	});
	const deadRes = fakeRes();
	await callRunHandler(postReq({ sessionId: "sess-dead", text: "你好", voices: ["female/female_01.wav"], count: 1 }), deadRes);
	eq(deadRes.statusCode, 502, "an unreachable ComfyUI at run time → 502, not a crash");
	match(JSON.parse(deadRes.text).error, /object_info\/UnifiedTTSTextNode/, "…and it says what could not be read");

	const wrongMethod = fakeRes();
	await callRunHandler({ method: "GET", url: TTS_RUN_ROUTE_PATH, headers: {} }, wrongMethod);
	eq(wrongMethod.statusCode, 405, "GET on the run route → 405");

	/* ---------------------------------------------------------------------- */
	/* 6) index.js wiring (source slices — the tool must stay read-only)        */
	/* ---------------------------------------------------------------------- */

	const idx = readSrc("index.js");
	ok(idx.includes("name: \"comfy_tts_form\""), "comfy_tts_form is registered as a tool named comfy_tts_form");
	const formSlice = idx.slice(0, idx.indexOf("name: \"comfy_tts_form\""));
	ok(formSlice.lastIndexOf("ctx.tools.register(") > formSlice.lastIndexOf("registerComfyTool("), "…registered WITHOUT registerComfyTool, so it never becomes the 重抽 snapshot");
	ok(idx.includes("const baseUrl = settings.resolveBaseUrl(config.baseUrl)") && idx.includes("fetchTtsVoices(baseUrl)"), "the tool reads the roster through the cached fetch");
	ok(idx.includes("count: settings.resolveTtsCount(config.ttsCount)"), "…and its defaults.count is the settings ttsCount");
	ok(idx.includes("registerTtsRoutes(ctx, webServer, {"), "the TTS routes are registered in the webServer injection");
	ok(idx.includes("params: { text, voice, count: 1, seed }"), "a matrix row runs comfy_tts exactly once with its own seed");
	ok(idx.includes("exec: formExec(sessionId, cwd)"), "…on a session-scoped stand-in exec, so the audio lands in tmp/<sessionId>/tts");
	const formExecSlice = idx.slice(idx.indexOf("function formExec(sessionId, cwd) {"));
	ok(formExecSlice.slice(0, formExecSlice.indexOf("\n}")).includes("id: sessionId"), "formExec carries the session id");
	ok(!formExecSlice.slice(0, formExecSlice.indexOf("\n}")).includes("markReplayExec"), "…and is NOT marked as a replay, so its artifacts are not hidden from the live strip");
	ok(!idx.includes("name: \"comfy_tts\""), "the comfy_tts tool is gone (m02190: 表单直跑取代工具，留着重抽按钮与误判)");
	ok(idx.includes("name: \"comfy_inspect\""), "comfy_inspect is still registered (kind=tts lists workflows)");
	const routeSrc = readSrc("lib", "routes", "tts.js");
	ok(routeSrc.includes("import { shiftSeed, validateTtsParams } from \"../runtime.js\""), "the direct-run matrix uses the runtime's own seed ladder, not a second one — and since 0.6.3 T13 the same import carries the params whitelist gate, so the card path and the tool path cannot drift apart");
	ok(routeSrc.includes("validateTtsRunBody(body, voicePaths)"), "…and the shared validator, so the route and the unit test check the same rules");

	/* ---------------------------------------------------------------------- */
	/* 7) 0.5.0 真机第 49 轮：按模型参数筛表 / 样本试听路由 / 可读音频文件名      */
	/* ---------------------------------------------------------------------- */

	const filtered = ttsFormPayloadOf({ roster: { ok: true, voices: normalizeVoiceRows(paths) }, wfStore: filledStore, text: "我要擦皮鞋", language: "中", gender: "男", count: 2 });
	eq(filtered.voices.length > 0, true, "中文男声：筛完仍有可选音色（不是空表）");
	eq(filtered.voices.every((row) => row.lang === "中" && row.gender === "男"), true, "表格只留「语种=中 且 性别=男」的行 —— 模型给的中/男被别名表归一后才筛");
	eq(filtered.allVoices.length, paths.length, "allVoices 保留筛掉的那些，供「显示全部」切换");
	eq(filtered.filter.matched, filtered.voices.length, "filter.matched 与表里的行数一致");
	eq(filtered.filter.total, paths.length, "filter.total 是整份清单");
	ok(filtered.filter.language && filtered.filter.language.label !== "", "filter.language 带可读标签（中/中文/Chinese 都归一到这里）");
	const unfiltered = ttsFormPayloadOf({ roster: { ok: true, voices: normalizeVoiceRows(paths) }, wfStore: filledStore, text: "x", count: 1 });
	eq(unfiltered.allVoices, undefined, "没筛掉任何东西时不带 allVoices（卡片不用出「显示全部」）");
	eq(unfiltered.filter, null, "…filter 也是 null");

	/* 0.9.1 t5（backlog F-R3-4 / OBS-1）：零命中回退全量时，回执不许把退回的全量说成命中。
	   0.9.0 的现场是 language:"日"（清单里没有一行日语）⇒ filter.matched 报 35/35，模型照实告诉
	   用户「找到 35 个日语音色」。backlog 的最小修法：matched 取真实命中数 + filter 里标 fallback +
	   warn 说破。needle 用的是实现里那两句原文，将来谁把「不是命中」润色没了，这里当场红。 */
	eq(filtered.filter.fallback, undefined, "命中不为零时不带 fallback 标记（这个键只描述回退这件事）");
	// 前提：这份 fixture 清单里必须真有一行「法」都没有 —— 否则零命中无从发生，断言会假绿。
	eq(normalizeVoiceRows(paths).some((row) => row.lang === "法"), false, "fixture 清单里没有法语音色（零命中场景的前提）");
	const zeroHit = ttsFormPayloadOf({ roster: { ok: true, voices: normalizeVoiceRows(paths) }, wfStore: filledStore, text: "bonjour", language: "法", count: 1 });
	eq(zeroHit.filter.matched, 0, "零命中：filter.matched 是真实命中数 0，不是退回全量后的行数");
	eq(zeroHit.filter.total, paths.length, "filter.total 仍是整份清单（模型能算出「0/35」这个比例）");
	eq(zeroHit.filter.fallback, "zero-hit", "filter.fallback 明说这张表是回退来的");
	eq(zeroHit.voices.length, paths.length, "voices 仍然回退全量（可用音色不该消失，这一点 0.5.0 起就有）");
	eq(zeroHit.allVoices, undefined, "回退等于没收窄 ⇒ 不出 allVoices（否则客户端会多一个假的「显示全部」）");
	match(zeroHit.warn, /没有音色满足/, "warn 当场说破「零命中」这件事");
	match(zeroHit.warn, /不是命中/, "warn 明说这张全量表不是命中（模型唯一的误读来源就在这里）");
	match(zeroHit.warn, /filter\.matched=0/, "warn 把 matched=0 写进句子，回执与结构化字段不会各说一套");
	eq(zeroHit.errorKind, undefined, "零命中不是拒绝：音色还能挑，只是语种没筛到");
	eq(zeroHit.supported, undefined, "…也不许顺手改成 supported:false（那是另一条 OBS-2 的判点）");

	eq(friendlyAudioFile("voices_examples/中-男性-嘎子哥-东北/high.wav", 2, 123, "/tmp/a/clip.flac"), "中-男性-嘎子哥-东北-high-r2-123.flac", "音频文件名体现克隆源的语种/角色/样本分支 + 第几抽 + seed");
	eq(friendlyAudioFile("female/female_01.wav", 1, 7, "/tmp/a/x.wav"), "female-female_01-r1-7.wav", "非 voices_examples 前缀也拼得出可读名");
	ok(routeSrc.includes("TTS_SAMPLE_ROUTE_PATH"), "样本试听路由已定义");
	ok(routeSrc.includes("type=input"), "…代理 ComfyUI /view 的 input 目录（voices_examples 就在那里）");
	ok(routeSrc.includes("音色不在清单里"), "…且只放行清单内的音色路径（不做任意读文件）");
	ok(routeSrc.includes("renameAudioForVoice("), "矩阵行落盘后按「音色×第N抽」改名");

	/* ---------------------------------------------------------------------- */
	/* 8) 0.5.0 真机 m02125：TTS 语种能力（inspect 报语言 / 表单拒绝不支持的语种） */
	/* ---------------------------------------------------------------------- */

	clearLanguageCache();
	const LANG_INFO = {
		IndexTTSEngineNode: {
			input: {
				required: { model_path: [["IndexTTS-2.5"], { tooltip: "" }] },
				optional: { language: [["English", "Chinese", "Japanese", "Spanish", "Arabic"], { default: "English", tooltip: "IndexTTS-2.5 generation language." }] },
			},
		},
	};
	const langRows = parseLanguageOptions(LANG_INFO, "IndexTTSEngineNode");
	eq(langRows.length, 5, "the engine's language enum parses to 5 rows");
	deepEq(langRows.map((row) => row.code), ["en", "zh", "ja", "es", "ar"], "each enum label normalizes to a stable code (Chinese → zh)");
	eq(langRows[1].label.length > 0, true, "…and keeps a readable label");
	eq(parseLanguageOptions(LANG_INFO, "MissingNode"), null, "an unknown node class → null (not an empty support list)");
	eq(parseLanguageOptions({ IndexTTSEngineNode: { input: { required: {} } } }, "IndexTTSEngineNode").length, 0, "a node without the input → [] (unknown support, not a refusal)");

	const langTarget = findLanguageTarget(ttsGraph());
	eq(langTarget !== null, true, "the graph's engine node exposes a language input");
	eq(langTarget.input, "language", "…found by input name");
	eq(langTarget.classType, "IndexTTSEngineNode", "…and the class is what /object_info is asked for");
	eq(findLanguageTarget({ 3: { class_type: "UnifiedTTSTextNode", inputs: { text: "x" } } }), null, "no language input → null");

	const langFetch = async (url) => {
		if (String(url).includes("/object_info/")) return { ok: true, status: 200, async text() { return JSON.stringify(LANG_INFO); } };
		return { ok: false, status: 404, async text() { return "{}"; } };
	};
	const zhEntry = await resolveTtsEntryForLanguage(filledStore, base, "中", { fetchImpl: langFetch, text: "我要擦皮鞋" });
	eq(zhEntry.supported, true, "Chinese is supported by the stored TTS workflow");
	eq(zhEntry.entry !== null && zhEntry.entry.name, "index2.5-TTS", "…and the matching entry is the one the form would use");
	eq(zhEntry.all.includes("中文"), true, "the payload's supportedLanguages carries a readable label");
	const thEntry = await resolveTtsEntryForLanguage(filledStore, base, "泰语", { fetchImpl: langFetch, text: "x" });
	eq(thEntry.supported, false, "Thai is NOT supported → supported:false (the form must refuse)");
	eq(thEntry.entry, null, "…and names no entry");
	eq(thEntry.all.length > 0, true, "…while still listing what IS supported");

	const refused = ttsFormPayloadOf({
		roster: { ok: true, voices: normalizeVoiceRows(paths) },
		wfStore: filledStore,
		text: "สวัสดี",
		language: "泰语",
		count: 1,
		entry: null,
		supportedLanguages: thEntry.all,
		languageUnsupported: true,
	});
	eq(refused.errorKind, "language-unsupported", "the refused payload is machine-readable");
	deepEq(refused.voices, [], "…carries no voices (nothing may be picked)");
	eq(refused.suggested.length, 0, "…and no suggestions");
	match(refused.error, /没有支持/, "…and a sentence the card/model can relay");
	eq(refused.workflowError, undefined, "a language refusal is not reported as a missing workflow");
	eq(refused.supportedLanguages.length > 0, true, "…while the supported languages stay in the payload");
	eq(refused.language, "泰文", "…names the refused language in the payload so the model can quote it");
	/* 宿主对工具输出做 lossless-JSON 校验（m02644②）：带 undefined 值的键序列化后会消失，
	   回来就对不上 ⇒ INVALID_TOOL_OUTPUT，模型读不到拒绝原因。payload 必须能原样往返。 */
	deepEq(JSON.parse(JSON.stringify(refused)), refused, "the refused payload survives a JSON round-trip (no undefined-valued keys)");
	const okForm = ttsFormPayloadOf({ roster: { ok: true, voices: normalizeVoiceRows(paths) }, wfStore: filledStore, text: "你好", language: "中", count: 1, supportedLanguages: ["中文", "英文"], languageUnsupported: false });
	eq(okForm.errorKind, undefined, "a supported language keeps the normal form payload");
	eq(okForm.supportedLanguages.includes("中文"), true, "…with the capability list attached");
	deepEq(JSON.parse(JSON.stringify(okForm)), okForm, "the normal payload survives a JSON round-trip too (lossless-JSON discipline)");
	eq(okForm.allVoices.length > 0, true, "…and allVoices carries the full roster once a language filter narrowed it");
	const plainForm = ttsFormPayloadOf({ roster: { ok: true, voices: normalizeVoiceRows(paths) }, wfStore: filledStore, text: "你好", count: 1 });
	eq(Object.prototype.hasOwnProperty.call(plainForm, "allVoices"), false, "allVoices is added only when it actually differs (never as undefined)");

	/* 0.9.1 t5（backlog OBS-2）：别名表**认不出**的语言串（Klingonesian 之类）以前按「没筛选」放行 ——
	   filter=null、voices=全量、回执一句都不说，模型于是把一张全量表读成「这个语种可用」。
	   最小修法不动 resolve 的 supported（未知语种不拒绝条目选择是 0.5.0 的降级路径，
	   tests/verify-f5-tts.mjs:249-253 钉着），而是新增 languageUnrecognized，让表单这一侧拒绝。 */
	const kling = await resolveTtsEntryForLanguage(filledStore, base, "Klingonesian", { fetchImpl: langFetch, text: "x" });
	eq(kling.languageUnrecognized, true, "别名表认不出的拼写 ⇒ resolve 给出 languageUnrecognized:true");
	eq(kling.supported, true, "…但 supported 保持 true：未知语种不拒绝条目选择（0.5.0 降级路径），两件事必须分开判");
	eq(zhEntry.languageUnrecognized, undefined, "认得出的语言（中）不带这个键（additive：调用方一律按 === true 判）");
	eq(thEntry.languageUnrecognized, undefined, "认得出但条目不说（泰语）走的是 languageUnsupported 那条路，不是 unrecognized");
	eq(typeof kling.all === "string" || Array.isArray(kling.all), true, "认不出时也把「可写的语种」带回来（错误要能给清单）");
	const klingForm = ttsFormPayloadOf({
		roster: { ok: true, voices: normalizeVoiceRows(paths) },
		wfStore: filledStore,
		text: "x",
		language: "Klingonesian",
		count: 1,
		supportedLanguages: kling.all,
		languageUnrecognized: kling.languageUnrecognized,
	});
	deepEq(klingForm.voices, [], "认不出的语言 ⇒ 不出音色表（0.9.0 这里给的是全量，模型读成命中）");
	eq(klingForm.allVoices, undefined, "…也不给 allVoices（否则客户端还能翻出全量表当候选）");
	eq(klingForm.supported, false, "表单这一侧明确 supported:false");
	eq(klingForm.languageUnrecognized, true, "payload 单独说清是「拼写认不出」（与「条目不说这门语言」是两件事）");
	eq(klingForm.errorKind, "language-unsupported", "errorKind 复用同一个值：客户端只认这一个（新增第二种取值会让卡片渲染空表且不显示拒绝原因）");
	eq(klingForm.filter, null, "认不出的语言不产生 filter（不能给模型一个 matched=0 的假筛表）");
	eq(klingForm.suggested.length, 0, "…也不预勾任何音色");
	match(klingForm.error, /不在插件认得的语言别名表里/, "错误句子点名「别名表认不出」，而不是误报「没有工作流支持」");
	match(klingForm.error, /不要再用同一个拼写重试/, "…并给出下一步（换写法，或直接问用户要哪个音色）");
	eq(klingForm.workflowError, undefined, "语言认不出不报成「缺 kind=tts 条目」");
	deepEq(JSON.parse(JSON.stringify(klingForm)), klingForm, "拒绝载荷也过 lossless-JSON 往返（宿主校验，m02644② 同族）");

	/* 0.9.1 t21（审查 t9 的 B-1）：上面那组只给 language、不给 gender ⇒ wantedLang 与 wantedGender
	双双为 null，filter 天生就是 null，恰好测不出这个病例。发病的是「拼写认不出 + 合法性别」：
	wantedGender 归一化成功 ⇒ filter 活着并带 matched=N，与同一载荷里的 supported:false / voices:[] 并存。
	受害面按 0.9.1 t22 复审 C-1 的实测口径说准：这条分支上客户端**整卡不渲染**（client/index.js 的
	`languageRefused` 支 `return null`），那枚「已按 性别 女 筛选：匹配 N / M 个音色」徽标排在它后面、走不到；
	假 matched 是**直穿给模型**的那份 JSON 里的数 —— 模型会照它说「有 N 个女声可用」，而表里一行音色都没有。 */
	const genderedRefused = ttsFormPayloadOf({
		roster: { ok: true, voices: normalizeVoiceRows(paths) },
		wfStore: filledStore,
		text: "x",
		language: "Klingonesian",
		gender: "女",
		count: 1,
		supportedLanguages: kling.all,
		languageUnrecognized: kling.languageUnrecognized,
	});
	const genderOnly = ttsFormPayloadOf({ roster: { ok: true, voices: normalizeVoiceRows(paths) }, wfStore: filledStore, text: "你好", gender: "女", count: 1 });
	ok(genderOnly.filter !== null && genderOnly.filter.matched > 0, "非空转对照：只给合法性别（不给语种）时 filter 正常在场且 matched>0 ⇒ 下面那个 null 是被清掉的，不是天生为空");
	deepEq(genderedRefused.filter, null, "B-1：拼写认不出 + 合法性别 ⇒ filter 一并置空（不能留一份 matched=N 的假筛表跟 supported:false / voices:[] 并存）");
	deepEq(genderedRefused.voices, [], "…音色表仍然是空的");
	eq(genderedRefused.allVoices, undefined, "…也不留 allVoices 这个后门");
	eq(genderedRefused.supported, false, "…supported:false 与 filter 的口径此刻一致");
	eq(genderedRefused.languageUnrecognized, true, "…拒绝类型不变（与「条目不说这门语言」仍是两件事）");
	eq(genderedRefused.suggested.length, 0, "…不预勾任何音色");
	match(genderedRefused.error, /filter 已置空/, "错误句子直接堵住 matched 这个出口（模型侧要知道别按命中数说话）");
	deepEq(JSON.parse(JSON.stringify(genderedRefused)), genderedRefused, "带性别的拒绝载荷也过 lossless-JSON 往返（清 filter / 删 warn 不能留下 undefined 值的键，m02644② 同族）");
	/* 同族第二处：zero-hit 那句「voices 已退回全量音色表…请从这张表里挑一个」的前提在两个拒绝分支里
	   都不成立 —— 分支刚把 voices 清空。用「只留男声行的 roster + gender 女」造 matches.length===0
	   （全量 fixture 里女声有行，不收窄 roster 就测不到零命中）。 */
	const maleOnlyRoster = { ok: true, voices: normalizeVoiceRows(paths).filter((row) => row.gender === "男") };
	ok(maleOnlyRoster.voices.length > 0, "对照前提：fixture 里确实有男声行（下面靠它组成「女声零命中」的 roster）");
	const zeroHitRefused = ttsFormPayloadOf({ roster: maleOnlyRoster, wfStore: filledStore, text: "x", language: "Klingonesian", gender: "女", count: 1, supportedLanguages: kling.all, languageUnrecognized: true });
	deepEq(zeroHitRefused.filter, null, "语种认不出这侧连 filter.fallback 标记一起消失（这次根本没筛过）");
	eq(zeroHitRefused.warn, undefined, "…warn 里那句「已退回全量音色表」必须消失（voices 是空的，那句话会把模型支使去一张不存在的表里挑音色）");
	const zeroHitPlain = ttsFormPayloadOf({ roster: maleOnlyRoster, wfStore: filledStore, text: "你好", gender: "女", count: 1 });
	match(zeroHitPlain.warn, /已退回全量音色表/, "非空转对照：没有被拒绝时，零命中回退那句仍然要说破（0.9.1 P1-1 / OBS-1 的口径没被改坏）");
	match(zeroHitPlain.warn, /不是命中/, "…并且仍然明说退回的全量不是命中");
	const refusedZeroHit = ttsFormPayloadOf({ roster: maleOnlyRoster, wfStore: filledStore, text: "你好", language: "泰语", gender: "女", count: 1, entry: null, supportedLanguages: thEntry.all, languageUnsupported: true });
	ok(refusedZeroHit.filter !== null && refusedZeroHit.filter.matched === 0, "languageUnsupported 一侧【保留】filter：语种认得出、matched=0 是真话（清掉反而丢掉「为什么没有候选」）");
	ok(!(typeof refusedZeroHit.warn === "string" && /已退回全量音色表/.test(refusedZeroHit.warn)), "…但同一载荷里的「退回全量音色表」那句同样必须消失（voices 已清空）");
	eq(refusedZeroHit.warn, undefined, "…泰语这条 warn 整键消失（不是留一个空串）：本例文本只有两个字，脚本提示本来就不出，零命中那句又被摘掉 ⇒ 无话可说就该没有 warn");
	deepEq(JSON.parse(JSON.stringify(refusedZeroHit)), refusedZeroHit, "languageUnsupported 载荷删掉 warn 后仍过 lossless-JSON 往返");
	/* 反过来：脚本提示仍然成立的那半句必须留着（不然这条改动就把 0.9.0 m02851③ 的提示顺手弄丢了）。
	   英文 code=en，文本给中文 ⇒ 脚本提示必出（tests/verify-tts-form.mjs 末尾那组 scriptMismatchNote
	   钉里 en+中文 就是出提示的组合；文本必须够长 —— 「你好」两个字按「too short to judge」返回空串，
	   见同组里 scriptMismatchNote("ok","en") === "" 那枚钉）；roster 只留男声 + gender 女 ⇒ 零命中提示也出；
	   两句同时在场时被删掉的只能是零命中那句。 */
	const refusedScriptKept = ttsFormPayloadOf({ roster: maleOnlyRoster, wfStore: filledStore, text: "你就像一朵白莲花", language: "英文", gender: "女", count: 1, entry: null, supportedLanguages: thEntry.all, languageUnsupported: true });
	match(refusedScriptKept.warn, /文本看起来是中文/, "…仍然成立的脚本提示必须留下（不能整条 warn 一起删）");
	ok(!/已退回全量音色表/.test(String(refusedScriptKept.warn)), "…同一条 warn 里那句假话被摘掉（两句话并存时只删不成立的那半句）");
	deepEq(JSON.parse(JSON.stringify(refusedScriptKept)), refusedScriptKept, "…删半句后的载荷仍过 lossless-JSON 往返");

	const idxLang = readSrc("index.js");
	ok(idxLang.includes("attachTtsLanguages("), "comfy_inspect attaches the TTS language capability (m02125)");
	ok(idxLang.includes("resolveTtsEntryForLanguage("), "comfy_tts_form resolves the entry by language before building the payload");
	ok(idxLang.includes("languageUnsupported: resolved.supported === false"), "…and reports the refusal instead of a hollow form");
	match(idxLang, /没有支持.*TTS 工作流/s, "…and the tool text tells the model what to say");
	/* 0.9.1 t5（backlog OBS-2）：拒绝必须从 resolve 一路穿到载荷 —— 工具路与 GET /comfyui/tts/voices 两条路
	   都要转发这个标记，缺一条就会有一条路继续把全量表说成命中。 */
	ok(idxLang.includes("languageUnrecognized: resolved.languageUnrecognized === true"), "comfy_tts_form 把 languageUnrecognized 转发进载荷（工具路）");
	ok(routeSrc.includes("languageUnrecognized: resolved.languageUnrecognized === true"), "…GET /comfyui/tts/voices 同样转发（卡片路）");
	ok(idxLang.includes("zero hits falls back to the FULL roster"), "comfy_tts_form 描述交代了零命中回退（backlog OBS-3：模型必须知道退回的全量不是命中）");
	ok(idxLang.includes("the fallback roster is NOT a match"), "…并明说退回的全量不是命中（与 warn 同口径）");

	clearLanguageCache();
	const attached = await attachTtsLanguages(inspectWorkflows(filledStore, {}, { kind: "tts" }), {
		wfStore: filledStore,
		baseUrl: base,
		opts: { fetchImpl: langFetch },
	});
	eq(attached.entries.length, 1, "the TTS entry is listed");
	deepEq(attached.entries[0].languages, ["英文", "中文", "日文", "西班牙文", "阿拉伯文"], "comfy_inspect kind=tts carries the languages the engine can speak (会话语种的本地化标签)");
	deepEq(attached.entries[0].languageCodes.slice(0, 2), ["en", "zh"], "…and the stable codes next to the labels");
	const noLangStore = createWorkflowStore(join(scratch, "no-lang-store"));
	noLangStore.save({ name: "legacy-tts", kind: "tts", graph: { 3: { class_type: "UnifiedTTSTextNode", inputs: { text: "x", narrator_voice: "male/male_01.wav" } }, 13: { class_type: "SaveAudioAdvanced", inputs: { audio: ["3", 0], format: "flac" } } }, bindings: [], defaults: {}, tags: [], order: 20 });
	const legacy = await attachTtsLanguages(inspectWorkflows(noLangStore, {}, { kind: "tts" }), { wfStore: noLangStore, baseUrl: base, opts: { fetchImpl: langFetch } });
	deepEq(legacy.entries[0].languages, [], "a workflow without a language input reports [] (unknown, not a refusal)");
	match(legacy.entries[0].languagesNote, /没有暴露 language 输入/, "…and says why");
	const legacyResolve = await resolveTtsEntryForLanguage(noLangStore, base, "中", { fetchImpl: langFetch });
	eq(legacyResolve.supported, true, "an old IndexTTS-2 workflow (ignores language) is not refused");
	eq(legacyResolve.unknown, true, "…it is flagged unknown instead");

	/* 真机 m02851③：无思考的模型把中文原文配给 language="英文"。插件不翻译，但要用一句可读的
	   warn 点出来，模型下一轮才会自己翻好；匹配时绝不写 undefined 值（lossless JSON）。 */
	eq(scriptMismatchNote("你就像一朵白莲花", "en").includes("翻译"), true, "Chinese text asked as English → warn with a translate instruction");
	eq(scriptMismatchNote("你就像一朵白莲花", "zh"), "", "Chinese text asked as Chinese → no warn");
	eq(scriptMismatchNote("hello world, this is english text", "en"), "", "English text asked as English → no warn");
	eq(scriptMismatchNote("hello world", "zh").includes("拉丁字母"), true, "latin text asked as Chinese → warn");
	eq(scriptMismatchNote("ありがとうございます", "ja"), "", "kana text asked as Japanese → no warn");
	eq(scriptMismatchNote("漢字だけの文", "ja"), "", "kanji-only text is legitimate Japanese");
	eq(scriptMismatchNote("ok", "en"), "", "too short to judge → no warn");
	eq(scriptMismatchNote("", "en"), "", "empty text → no warn");
	eq(scriptMismatchNote("สวัสดีครับ", "en").includes("泰文"), true, "Thai script asked as English → warn");
	const warned = ttsFormPayloadOf({ roster: { ok: true, voices: normalizeVoiceRows(paths) }, wfStore: filledStore, text: "你就像一朵白莲花", language: "英文", count: 1 });
	eq(typeof warned.warn === "string" && warned.warn.includes("language=en"), true, "payload carries warn when the script does not match");
	const notWarned = ttsFormPayloadOf({ roster: { ok: true, voices: normalizeVoiceRows(paths) }, wfStore: filledStore, text: "你就像一朵白莲花", language: "中文", count: 1 });
	eq(Object.prototype.hasOwnProperty.call(notWarned, "warn"), false, "no warn key at all when the script matches (never assign undefined)");

	/* ---- 0.7.0 需求②：勾选卡的「保存」要有保存态（client/index.js 那侧） ----
	   原来只有一行 saveNote 文案：点完看不出存没存上，回头又点一遍，会话资产里就多一份同名副本。
	   现在按【文件路径】记账：存过 ⇒ 按钮 disabled + 文案「已保存」；存失败 ⇒ 不进账，还能再点。 */
	{
		const client = readSrc("client", "index.js");
		const cardStart = client.indexOf("function ComfyTtsFormCard(props) {");
		const cardEnd = client.indexOf("function ComfySettings(", cardStart);
		ok(cardStart > 0 && cardEnd > cardStart, "ComfyTtsFormCard 组件体能单独切出来（保存态断言只在这段里找）");
		const card = client.slice(cardStart, cardEnd);
		ok(card.includes("const [savedFiles, setSavedFiles] = useState(() => new Set());"), "saved-state lives in the card's own useState (survives re-render, keyed by file path)");
		match(card, /const isSaved = \(file\) => savedFiles\.has\(file\);/, "one shared reader (isSaved) for both the render branch and the guard");
		const guard = card.indexOf("if (savedFiles.has(file)) return;");
		const fetchAt = card.indexOf('window.fetch("/comfyui/assets/save"');
		ok(guard > 0, "saveResultToSession opens with the already-saved guard (repeat clicks never reach the network)");
		ok(guard < fetchAt, "…and it sits BEFORE the fetch, not after the response");
		/* 0.7.1 需求⑥（裁决＝方案 A）改了这条的落账形状：服务端 200 的响应体里带着【会话里的 dest】，
		   按钮态以 dest 为准、旧 tmp 键同时保留（这些按钮递进来的仍然是回执里的 tmp 路径，只记 dest
		   会让按钮在资产列表刷新之前再点一次、多复制一份 `-<i>`）。这条断言原先钉的是整行
		   `if (response.ok) setSavedFiles(…)`；现在钉的是同一意图的三件事：只有 2xx 记账、dest 只在
		   2xx 分支里从响应体读、记账时 dest 与旧 tmp 键都在。失败仍不进账由下面那段真跑一遍的行为断言钉。 */
		match(card, /if \(response\.ok\) \{\s*setSavedFiles\(\(current\) => \{[\s\S]{0,400}?next\.add\(file\);[\s\S]{0,120}?if \(dest !== ""\) next\.add\(dest\);/, "only a 2xx response marks the file as saved (a failure stays retryable) — 0.7.1 起 dest 与旧 tmp 键一起进账");
		ok(card.includes('let dest = "";') && /if \(response\.ok\) \{\s*try \{\s*const body = await response\.json\(\);/.test(card), "dest 只在 2xx 分支里读响应体（失败路径既不记账也不猜目标路径）");
		ok(/catch \{\s*\/\* 响应体读不动也不回滚/.test(card), "响应体读不动就退回「只记旧键」：服务端已经落盘，不该因为读 body 失败把保存说成失败");
		const savedAt = card.indexOf('"已保存"');
		ok(savedAt > 0, 'the saved branch renders the 「已保存」 label');
		const savedBranch = card.slice(card.lastIndexOf("isSaved(file)", savedAt), savedAt);
		ok(savedBranch.includes("disabled: true") && savedBranch.includes('"aria-disabled": true'), "saved button is really disabled (disabled + aria-disabled), not merely recoloured");
		ok(savedBranch.includes("`已保存到会话：${file}`"), "its title/aria says where it went, with the file name");
		ok(savedBranch.includes("cursor: \"default\""), "…and the cursor stops inviting another click");
		eq(card.includes("key: `s:${file}`"), true, "both branches share the same key (the button tracks the file, not the branch)");
		const plainAt = card.indexOf('"保存"');
		ok(plainAt > 0 && card.lastIndexOf("isSaved(file)", plainAt) > 0, "the not-yet-saved branch is still 「保存」 and still calls saveResultToSession");
		ok(card.includes("key: `d:${file}`"), "「另存为」 keeps its own key — the save-state change did not touch it");
		/* 真的把 saveResultToSession 跑一遍：同一个文件点两次只发一次请求，失败的文件不进账。
		   savedFiles 用活视图（模拟 React 下一次渲染看到新 state），setSavedFiles 走真 updater。 */
		const fnStart = client.indexOf("\t\t\tconst saveResultToSession = async (file) => {");
		const fnEnd = client.indexOf("\n\t\t\t};", fnStart);
		ok(fnStart > 0 && fnEnd > fnStart, "saveResultToSession body can be sliced out and evaluated");
		const makeSave = new Function("window", "sessionId", "savedFiles", "setSavedFiles", "setSaveNote", `${client.slice(fnStart, fnEnd + "\n\t\t\t};".length)}\nreturn saveResultToSession;`);
		let savedSet = new Set();
		const notes = [];
		const calls = [];
		const fakeWindow = {
			fetch: (url, init) => {
				calls.push({ url, body: init && typeof init.body === "string" ? init.body : "" });
				return Promise.resolve(url.includes("/comfyui/assets/save") && init && String(init.body).includes("bad.wav") ? { ok: false, status: 500 } : { ok: true, status: 200 });
			},
		};
		const save = makeSave(fakeWindow, "sess-1", { has: (file) => savedSet.has(file) }, (update) => { savedSet = update(savedSet); }, (note) => notes.push(note));
		await save("C:/out/good.wav");
		await save("C:/out/good.wav");
		eq(calls.length, 1, "same file, two clicks → exactly one POST (the guard swallowed the second)");
		ok(calls[0].url === "/comfyui/assets/save" && calls[0].body.includes("sess-1") && calls[0].body.includes("good.wav"), "那一次 POST 仍然是「路径 + 会话」的旧形状（保存态没有改请求）");
		deepEq([...savedSet], ["C:/out/good.wav"], "the successful file is on the books");
		ok(notes.some((note) => note.includes("已保存到会话：good.wav")), "the success note is still there (the copy was not rewritten by this change)");
		await save("C:/out/bad.wav");
		await save("C:/out/bad.wav");
		eq(calls.length, 3, "a failed file never enters the saved set: clicking again really retries");
		ok(notes[notes.length - 1].includes("保存失败（HTTP 500）"), "…and the failure line carries the HTTP status");
		ok(client.includes("h(ComfyTtsCardBoundary, null, h(ComfyTtsFormCard, props))"), "the card still renders through its error boundary (this change did not bypass the guard)");
	}

	console.log(`verify-tts-form: ${checks} checks passed`);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
