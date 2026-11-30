/* 0.5.0 TTS 表单流水线 (t2) — the speaker roster of the IndexTTS family.

   IndexTTS's speaker picker is not something the model can guess: `UnifiedTTSTextNode.narrator_voice`
   is a COMBO whose options are voice-file paths under ComfyUI's `voices/` directory
   (`voices_examples/中-男性-嘎子哥-东北/high.wav`, `female/female_01.wav`, `higgs_audio/*.wav` …), and
   that list is whatever the running ComfyUI happens to have on disk. So the plugin reads it live from
   `/object_info/UnifiedTTSTextNode`, splits each path into 语种 / 性别 / 名称 for the 勾选卡, and hands
   the raw path back to the run — the node only ever accepts the verbatim option string.

   Two rules this module keeps, because the naming convention is a convention and not a contract:
     • an unparseable path is kept with its original path as the label — never dropped, because
       ComfyUI's own option array IS the truth about what the node accepts;
     • a dead ComfyUI answers with `{ ok: false, error }`, never a throw — the tool card and the
       direct-run route both have to say out loud why the roster came back empty. */

/** The node that owns the speaker COMBO — the same node that holds `text` and `seed`. */
export const TTS_VOICE_NODE = "UnifiedTTSTextNode";
export const TTS_VOICE_INPUT = "narrator_voice";
/** The COMBO's no-voice entry: selecting it would make the node speak with no reference clip, which
 *  is never what a 音色 table is asking for. */
export const VOICE_NONE_OPTION = "none";
/** Roster cache: new voice files appear on the next form open, and a form re-opened inside one
 *  conversation must not hammer /object_info for the same list. */
export const VOICE_CACHE_TTL_MS = 30_000;
/** /object_info for one class is a small payload; a hung ComfyUI must not hang the form open. */
export const VOICE_FETCH_TIMEOUT_MS = 5_000;

/** The TTS form card offers 1–4 rerolls per voice (the 重抽矩阵); the tool's own `count` still allows
 *  the settings range, this cap belongs to the card and the direct-run route. */
export const TTS_FORM_COUNT_MIN = 1;
export const TTS_FORM_COUNT_MAX = 4;
/** A matrix row is one real GPU render queued behind the others: voices × count stays bounded so one
 *  勾选 cannot put 100 prompts in front of an in-flight image job. */
export const TTS_RUN_MAX_ROWS = 16;
/** readJsonBody's default cap is 4 KiB, which a 400-character script plus a roster selection can
 *  legitimately outgrow; the TTS route raises it to this. */
export const TTS_RUN_BODY_BYTES = 32 * 1024;
/** One spoken line, in characters. IndexTTS chunking handles long text, but a 200 kB script pasted
 *  into a form is a mistake worth refusing at the door. */
export const TTS_TEXT_MAX_CHARS = 4_000;

/* 语种 / 性别 vocabulary. `token` is what the card and the filter chips show (the short 中/英/男/女 the
   voice folders themselves use), `code` is the stable machine value an argument may be matched on,
   and every other spelling is an alias so `{language:"中文"}`, `{language:"zh"}` and
   `{language:"chinese"}` all filter the same rows. */
const LANG_TABLE = [
	{ code: "zh", token: "中", label: "中文", aliases: ["中", "中文", "汉语", "普通话", "chinese", "mandarin", "zh", "cn", "zh-cn", "zh-tw"] },
	{ code: "en", token: "英", label: "英文", aliases: ["英", "英文", "英语", "english", "en", "en-us", "en-gb"] },
	{ code: "ja", token: "日", label: "日文", aliases: ["日", "日文", "日语", "japanese", "ja"] },
	{ code: "ko", token: "韩", label: "韩文", aliases: ["韩", "韩文", "韩语", "朝鲜语", "korean", "ko"] },
	{ code: "th", token: "泰", label: "泰文", aliases: ["泰", "泰文", "泰语", "thai", "th"] },
	{ code: "fr", token: "法", label: "法文", aliases: ["法", "法文", "法语", "french", "fr"] },
	{ code: "de", token: "德", label: "德文", aliases: ["德", "德文", "德语", "german", "de"] },
	{ code: "es", token: "西", label: "西班牙文", aliases: ["西", "西语", "西班牙", "西班牙文", "spanish", "es"] },
	{ code: "ru", token: "俄", label: "俄文", aliases: ["俄", "俄文", "俄语", "russian", "ru"] },
	{ code: "it", token: "意", label: "意大利文", aliases: ["意", "意语", "意大利", "意大利文", "italian", "it"] },
	{ code: "pt", token: "葡", label: "葡萄牙文", aliases: ["葡", "葡语", "葡萄牙", "葡萄牙文", "portuguese", "pt"] },
	{ code: "id", token: "印尼", label: "印尼文", aliases: ["印尼", "印尼文", "印尼语", "indonesian", "id"] },
	{ code: "vi", token: "越", label: "越南文", aliases: ["越", "越文", "越南", "越南文", "vietnamese", "vi"] },
	{ code: "ar", token: "阿", label: "阿拉伯文", aliases: ["阿", "阿语", "阿拉伯", "阿拉伯文", "arabic", "ar"] },
	/* 0.6.0 F5-TTS: F5-Polish / F5-Hindi-Small name 语种 the table had no row for, so the token would
	   have fallen through to a garbage code. 波兰/印地 are distinct from 印尼 (id) on purpose. */
	{ code: "pl", token: "波", label: "波兰文", aliases: ["波", "波兰", "波兰文", "波兰语", "polish", "pl"] },
	{ code: "hi", token: "印地", label: "印地文", aliases: ["印地", "印地文", "印地语", "印地斯坦", "hindi", "hi"] },
];
const GENDER_TABLE = [
	{ code: "male", token: "男", label: "男性", aliases: ["男", "男性", "男声", "male", "man", "boy"] },
	{ code: "female", token: "女", label: "女性", aliases: ["女", "女性", "女声", "female", "woman", "girl"] },
];
const LANG_BY_ALIAS = /* @__PURE__ */ new Map();
for (const lang of LANG_TABLE) for (const alias of lang.aliases) LANG_BY_ALIAS.set(alias.toLowerCase(), lang);
const GENDER_BY_ALIAS = /* @__PURE__ */ new Map();
for (const gender of GENDER_TABLE) for (const alias of gender.aliases) GENDER_BY_ALIAS.set(alias.toLowerCase(), gender);
/** Directories that name a voice pack rather than a 语种/性别 pair. `voices_examples` is the bundled
 *  example pack; `female` / `male` say the gender outright; `higgs_audio` says nothing at all. */
const VOICE_FAMILY_DIRS = /* @__PURE__ */ new Set(["voices_examples", "voices", "voice", "female", "male", "higgs_audio", "higgs"]);
const GENDER_BY_FAMILY = /* @__PURE__ */ new Map([["female", GENDER_BY_ALIAS.get("female")], ["male", GENDER_BY_ALIAS.get("male")]]);
/** A file extension is stripped from the label; a path segment is not a file when it has none. */
const EXT_RE = /\.[A-Za-z0-9]{1,5}$/;

function normToken(value) {
	return String(value ?? "").trim().toLowerCase();
}

/** `{language: "中" | "中文" | "zh" | "Chinese"}` → the table row, or null when it names nothing.
 *  0.6.0 F5-TTS: a ComfyUI-exported engine value carries a `local:` prefix (`local:F5-TH`) and the F5
 *  `language` COMBO names model checkpoints rather than 语种 spellings (F5-Polish, F5-Hindi-Small,
 *  F5TTS_Base…), so both are resolved here — the SAME `language:"th"` argument has to reach an
 *  IndexTTS entry and an F5 entry. Registered in their OWN map instead of LANG_TABLE on purpose:
 *  LANG_BY_ALIAS also feeds voice-folder parsing (`parseVoiceDir` splits a folder on `-`), and
 *  "F5-TH" is not a 语种-性别 folder. Left to the alias table alone these enum strings would fall
 *  through to garbage codes ("f5-th", "f5tts_base") that comfy_inspect would advertise but no
 *  `language` argument could ever match. Unknown tokens keep the existing lower-cased fallback in
 *  `parseLanguageOptions`. */
const LOCAL_PREFIX_RE = /^local:/i;
const MULTI_LANG = { code: "multi", token: "多语种", label: "多语种", aliases: [] };
const PT_BR_LANG = { ...LANG_BY_ALIAS.get("pt"), label: "葡萄牙语（巴西）" };
const ENGINE_LANG_BY_TOKEN = /* @__PURE__ */ new Map([
	["f5-de", LANG_BY_ALIAS.get("de")],
	["f5-es", LANG_BY_ALIAS.get("es")],
	["f5-fr", LANG_BY_ALIAS.get("fr")],
	["f5-jp", LANG_BY_ALIAS.get("ja")],
	["f5-it", LANG_BY_ALIAS.get("it")],
	["f5-th", LANG_BY_ALIAS.get("th")],
	["f5-pt-br", PT_BR_LANG],
	["f5-polish", LANG_BY_ALIAS.get("pl")],
	["f5-hindi-small", LANG_BY_ALIAS.get("hi")],
	/* the three base checkpoints speak every 语种: one `multi` capability rather than a fake language */
	["f5tts_base", MULTI_LANG],
	["f5tts_v1_base", MULTI_LANG],
	["e2tts_base", MULTI_LANG],
	["multi", MULTI_LANG],
	["多语种", MULTI_LANG],
	["multilingual", MULTI_LANG],
]);

export function normalizeLanguageToken(value) {
	if (value === undefined || value === null) return null;
	const token = normToken(value).replace(LOCAL_PREFIX_RE, "").trim();
	if (token === "") return null;
	return LANG_BY_ALIAS.get(token) ?? ENGINE_LANG_BY_TOKEN.get(token) ?? null;
}

/** `{gender: "男" | "男性" | "male"}` → the table row, or null. */
export function normalizeGenderToken(value) {
	if (value === undefined || value === null) return null;
	return GENDER_BY_ALIAS.get(normToken(value)) ?? null;
}

/** `voices_examples/中-男性-嘎子哥-东北` → {lang, gender, name}; anything whose first segment is not a
 *  语种 is not a 语种/性别 folder pair at all (the pack directories, a plain speaker folder). */
function parseVoiceDir(dir) {
	const parts = dir.includes("-") ? dir.split("-") : dir.split("_");
	if (parts.length < 2) return null;
	const lang = LANG_BY_ALIAS.get(normToken(parts[0]));
	if (lang === undefined) return null;
	const gender = GENDER_BY_ALIAS.get(normToken(parts[1]));
	const name = parts.slice(2).join("-").trim();
	return { lang, gender: gender ?? null, name: name === "" ? null : name };
}

/**
 * One COMBO option → a table row.
 * `path` is always the untouched option string (the node only accepts that), and `label` is the human
 * part of it: the speaker name when the folder pair says `语种-性别-名称`, the file stem for a pack like
 * `female/female_01.wav`, and the whole path when nothing could be read out of it.
 */
export function parseVoicePath(path) {
	const raw = typeof path === "string" ? path : String(path ?? "");
	const clean = raw.trim();
	const segments = clean.split("/").filter((segment) => segment !== "");
	const file = segments.length > 0 ? segments[segments.length - 1] : "";
	const fileStem = file.replace(EXT_RE, "");
	let lang = null;
	let gender = null;
	let name = null;
	let family = null;
	for (const dir of segments.slice(0, -1)) {
		const lower = normToken(dir);
		if (VOICE_FAMILY_DIRS.has(lower)) {
			family = lower;
			const fromFamily = GENDER_BY_FAMILY.get(lower);
			if (gender === null && fromFamily !== undefined) gender = fromFamily;
			continue;
		}
		const pair = parseVoiceDir(dir);
		if (pair === null) continue;
		lang = pair.lang;
		if (pair.gender !== null) gender = pair.gender;
		if (pair.name !== null) name = pair.name;
	}
	/* Unknown 语种 and unknown 性别 both stay null: the card groups those rows under 未分类 rather than
	   inventing a language for a path that does not name one. A recognised pack directory (higgs_audio,
	   voices, …) still counts as "we read something out of this path", so its label is the file stem;
	   a path we could read NOTHING out of keeps its original path as the label — never dropped, and
	   never renamed into something the user cannot find in ComfyUI's own list. */
	const parsed = lang !== null || gender !== null || name !== null || family !== null;
	const label = !parsed
		? clean
		: name !== null
			? `${name}·${fileStem === "" ? name : fileStem}`
			: fileStem !== ""
				? fileStem
				: clean;
	return {
		path: raw,
		label,
		lang: lang?.token ?? null,
		gender: gender?.token ?? null,
		langCode: lang?.code ?? null,
		genderCode: gender?.code ?? null,
		langLabel: lang?.label ?? null,
		genderLabel: gender?.label ?? null,
		name,
		family,
		file: fileStem,
	};
}

/** The 4-key shape every consumer of the roster reads (the tool result and the card share it, and a
 *  whole 100-voice roster goes through the model's context once, so it stays lean). */
export function voiceRow(parsed) {
	const row = parsed !== null && typeof parsed === "object" ? parsed : parseVoicePath(parsed);
	return { path: row.path, label: row.label, lang: row.lang, gender: row.gender };
}

/**
 * The option array out of an /object_info payload for the TTS text node. ComfyUI has spelled a COMBO
 * two ways over the years, and a real host still answers the older one:
 *  - classic: `[[ "none", "voices_examples/…", … ], { tooltip }]` — the roster IS entry[0];
 *  - current: `["COMBO", { options | values }]` — the roster hangs off entry[1].
 * Anything else is a different node shape and gets a readable error instead of an empty roster.
 */
function comboOptions(entry) {
	if (!Array.isArray(entry)) return null;
	const classic = Array.isArray(entry[0]) ? entry[0] : null;
	const spec = entry[1];
	return (
		classic ??
		(Array.isArray(spec) ? spec : Array.isArray(spec?.options) ? spec.options : Array.isArray(spec?.values) ? spec.values : null)
	);
}

export function parseVoiceOptions(payload, nodeClass = TTS_VOICE_NODE, inputName = TTS_VOICE_INPUT) {
	const node = payload?.[nodeClass];
	if (node === null || typeof node !== "object") {
		throw new Error(`ComfyUI 没有 /object_info/${nodeClass} 这个节点类（工作流可能不是 IndexTTS 家族）`);
	}
	const inputs = node.input;
	const entry = inputs?.required?.[inputName] ?? inputs?.optional?.[inputName];
	if (entry === undefined) {
		throw new Error(`${nodeClass} 上没有 ${inputName} 这个输入，读不到音色清单`);
	}
	if (!Array.isArray(entry)) throw new Error(`${nodeClass}.${inputName} 不是 COMBO 描述: ${JSON.stringify(entry).slice(0, 120)}`);
	const kind = String(entry[0] ?? "").toUpperCase();
	const options = comboOptions(entry);
	if (options === null) {
		throw new Error(`${nodeClass}.${inputName} 的输入描述读不到音色选项数组（期望 COMBO 选项列表，实得 ${kind === "COMBO" ? "COMBO 无 options" : "普通输入"}）`);
	}
	void kind;
	return options.filter((option) => typeof option === "string" && option.trim() !== "" && normToken(option) !== VOICE_NONE_OPTION);
}

/** 0.5.0 真机 m02125: TTS 语种能力。The language a TTS workflow can speak is an enum on the engine
 *  node (`IndexTTSEngineNode.language` is a classic COMBO of "English"/"Chinese"/…), so the model can
 *  be told the truth before it picks a kind=tts entry — and a language no stored workflow supports is
 *  refused up front instead of rendering an empty form. */
export const LANGUAGE_INPUT_NAME_RE = /^language$/i;

/** The first node input named `language` with a literal string value. Returns null when the graph
 *  exposes none (or only a linked one) — then its language support is simply unknown. */
export function findLanguageTarget(graph) {
	for (const [node, spec] of Object.entries(graph ?? {})) {
		const inputs = spec?.inputs ?? {};
		for (const [input, value] of Object.entries(inputs)) {
			if (!LANGUAGE_INPUT_NAME_RE.test(input)) continue;
			if (typeof value !== "string" || value.trim() === "") continue;
			return { node, input, classType: String(spec?.class_type ?? ""), value };
		}
	}
	return null;
}

/** A language COMBO → `[{value,code,label,token}]`. `value` is the node's verbatim enum string; `code`
 *  is the stable machine value (`zh`, `en`, …) the alias table normalizes to, falling back to the
 *  lower-cased value for a language the table does not know yet. */
export function parseLanguageOptions(payload, nodeClass, inputName = "language") {
	const node = payload?.[nodeClass];
	if (node === null || typeof node !== "object") return null;
	const inputs = node.input;
	const entry = inputs?.required?.[inputName] ?? inputs?.optional?.[inputName];
	if (entry === undefined) return [];
	const options = comboOptions(entry);
	if (options === null) return [];
	const rows = [];
	const seen = /* @__PURE__ */ new Set();
	for (const option of options) {
		if (typeof option !== "string" || option.trim() === "") continue;
		const normalized = normalizeLanguageToken(option);
		const code = normalized?.code ?? option.trim().toLowerCase();
		if (seen.has(code)) continue;
		seen.add(code);
		rows.push({ value: option, code, label: normalized?.label ?? option, token: normalized?.token ?? option });
	}
	return rows;
}

const languageCache = /* @__PURE__ */ new Map();
export function clearLanguageCache() {
	languageCache.clear();
}

/** /object_info/<class> → the language enum of that class. Never throws: `{ ok, languages, error }`. */
export async function fetchLanguageOptions(baseUrl, target, opts = {}) {
	const classType = typeof target?.classType === "string" ? target.classType : "";
	if (classType === "") return { ok: false, languages: [], error: "language 输入所属的节点没有 class_type" };
	const ttlMs = Number.isFinite(opts.ttlMs) ? Math.max(0, opts.ttlMs) : 60_000;
	const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : VOICE_FETCH_TIMEOUT_MS;
	const now = typeof opts.now === "function" ? opts.now : () => Date.now();
	const fetchImpl = typeof opts.fetchImpl === "function" ? opts.fetchImpl : globalThis.fetch;
	let key;
	try {
		key = `${trimmedBase(baseUrl)}\u0000${classType}\u0000${target.input}`;
	} catch (error) {
		return { ok: false, languages: [], error: error instanceof Error ? error.message : String(error) };
	}
	const hit = languageCache.get(key);
	if (hit !== undefined && now() - hit.at < ttlMs) return { ok: true, languages: hit.languages, fromCache: true };
	let response;
	try {
		response = await fetchImpl(`${trimmedBase(baseUrl)}/object_info/${encodeURIComponent(classType)}`, {
			method: "GET",
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (error) {
		return { ok: false, languages: [], error: `读不到 ComfyUI 的语种清单（/object_info/${classType}）: ${error instanceof Error ? error.message : String(error)}` };
	}
	const text = await response.text().catch(() => "");
	if (!response.ok) return { ok: false, languages: [], error: `ComfyUI /object_info/${classType} 返回 ${response.status}` };
	let payload;
	try {
		payload = JSON.parse(text);
	} catch {
		return { ok: false, languages: [], error: `ComfyUI /object_info/${classType} 返回的不是 JSON` };
	}
	const languages = parseLanguageOptions(payload, classType, target.input);
	if (languages === null) return { ok: false, languages: [], error: `ComfyUI 没有 /object_info/${classType} 这个节点类` };
	languageCache.set(key, { at: now(), languages });
	return { ok: true, languages };
}

/** Which languages one stored tts entry can speak. `wfStore.graphOf(name)` is the panel's own graph
 *  read; an entry whose graph exposes no `language` input answers `{ ok:false, unknown:true }`. */
export async function languagesOfEntry(wfStore, entry, baseUrl, opts = {}) {
	if (entry === null || entry === undefined || typeof wfStore?.graphOf !== "function") {
		return { ok: false, languages: [], unknown: true, error: "没有可读的工作流图" };
	}
	let graph;
	try {
		graph = wfStore.graphOf(entry.name);
	} catch (error) {
		return { ok: false, languages: [], unknown: true, error: error instanceof Error ? error.message : String(error) };
	}
	const target = findLanguageTarget(graph);
	if (target === null) return { ok: false, languages: [], unknown: true, error: "工作流没有暴露 language 输入" };
	return fetchLanguageOptions(baseUrl, target, opts);
}

/** Options → roster rows, in ComfyUI's own order, de-duplicated on the path. */
export function normalizeVoiceRows(paths) {
	const seen = /* @__PURE__ */ new Set();
	const rows = [];
	for (const path of Array.isArray(paths) ? paths : []) {
		const parsed = parseVoicePath(path);
		if (parsed.path === "" || seen.has(parsed.path)) continue;
		seen.add(parsed.path);
		rows.push(voiceRow(parsed));
	}
	return rows;
}

/* baseUrl → { at, iso, voices } — one entry per ComfyUI host. `clearVoiceCache` is the test seam and
   also what a panel "重新读取" button would call. */
const voiceCache = /* @__PURE__ */ new Map();

export function clearVoiceCache() {
	voiceCache.clear();
}

function trimmedBase(baseUrl) {
	const base = String(baseUrl ?? "").trim().replace(/\/+$/, "");
	if (!/^https?:\/\//i.test(base)) throw new Error(`ComfyUI 地址无效: ${JSON.stringify(baseUrl)}`);
	return base;
}

/**
 * The live roster. Never throws: `{ ok, voices, fetchedAt, fromCache, stale, error }`.
 *  - fresh cache hit inside `ttlMs` → the cached rows, no request;
 *  - a failed fetch with an older successful read → those rows plus `stale: true` and the fresh
 *    error, so a ComfyUI restart in the middle of a session does not empty the card;
 *  - a failed fetch with nothing cached → `ok: false` and the reason in `error`.
 * `fetchImpl` is the unit-test seam (no network in tests, ever).
 */
export async function fetchTtsVoices(baseUrl, opts = {}) {
	const nodeClass = typeof opts.nodeClass === "string" && opts.nodeClass !== "" ? opts.nodeClass : TTS_VOICE_NODE;
	const ttlMs = Number.isFinite(opts.ttlMs) ? Math.max(0, opts.ttlMs) : VOICE_CACHE_TTL_MS;
	const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : VOICE_FETCH_TIMEOUT_MS;
	const now = typeof opts.now === "function" ? opts.now : () => Date.now();
	const fetchImpl = typeof opts.fetchImpl === "function" ? opts.fetchImpl : globalThis.fetch;
	let key;
	try {
		key = `${trimmedBase(baseUrl)}\u0000${nodeClass}`;
	} catch (error) {
		return { ok: false, voices: [], fetchedAt: null, fromCache: false, stale: false, error: error instanceof Error ? error.message : String(error) };
	}
	const hit = voiceCache.get(key);
	if (hit !== undefined && now() - hit.at < ttlMs) {
		return { ok: true, voices: hit.voices, fetchedAt: hit.iso, fromCache: true, stale: false };
	}
	const failure = (message) => {
		if (hit === undefined) return { ok: false, voices: [], fetchedAt: null, fromCache: false, stale: false, error: message };
		return { ok: true, voices: hit.voices, fetchedAt: hit.iso, fromCache: true, stale: true, error: message };
	};
	let response;
	try {
		response = await fetchImpl(`${trimmedBase(baseUrl)}/object_info/${encodeURIComponent(nodeClass)}`, {
			method: "GET",
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (error) {
		return failure(`读不到 ComfyUI 的音色清单（/object_info/${nodeClass}）: ${error instanceof Error ? error.message : String(error)}`);
	}
	const text = await response.text().catch(() => "");
	if (!response.ok) return failure(`ComfyUI /object_info/${nodeClass} 返回 ${response.status}${text === "" ? "" : `: ${text.slice(0, 200)}`}`);
	let payload;
	try {
		payload = JSON.parse(text);
	} catch {
		return failure(`ComfyUI /object_info/${nodeClass} 返回的不是 JSON: ${text.slice(0, 200)}`);
	}
	let paths;
	try {
		paths = parseVoiceOptions(payload, nodeClass, opts.inputName);
	} catch (error) {
		return failure(error instanceof Error ? error.message : String(error));
	}
	const voices = normalizeVoiceRows(paths);
	const iso = new Date().toISOString();
	voiceCache.set(key, { at: now(), iso, voices });
	return { ok: true, voices, fetchedAt: iso, fromCache: false, stale: false };
}

/** The 语种 the spoken text is most likely in — the script ranges are unambiguous, so the card can
 *  pre-tick a speaker without the user saying which language they want. */
export function languageOfText(text) {
	const value = String(text ?? "");
	if (/[\u3040-\u30ff]/.test(value)) return LANG_BY_ALIAS.get("ja");
	if (/[\uac00-\ud7af]/.test(value)) return LANG_BY_ALIAS.get("ko");
	if (/[\u0e00-\u0e7f]/.test(value)) return LANG_BY_ALIAS.get("th");
	if (/[\u4e00-\u9fff]/.test(value)) return LANG_BY_ALIAS.get("zh");
	if (/[A-Za-z]/.test(value)) return LANG_BY_ALIAS.get("en");
	return null;
}

/**
 * Which rows to pre-tick. An explicit `language` / `gender` argument wins; with neither, the text's
 * own script decides the 语种. When the filter leaves nothing (the roster has no 泰 speaker, say), it
 * degrades one step — 性别 only, then the head of the list — so the card always offers something.
 */
export function suggestVoices(voices, { language, gender, text } = {}, limit = 8) {
	const rows = Array.isArray(voices) ? voices : [];
	const wantedGender = normalizeGenderToken(gender);
	const wantedLang = normalizeLanguageToken(language) ?? (language === undefined && gender === undefined ? languageOfText(text) : null);
	const cap = Number.isInteger(limit) && limit > 0 ? limit : 8;
	const pathsOf = (list) => list.slice(0, cap).map((row) => row.path);
	if (rows.length === 0) return [];
	if (wantedLang !== null || wantedGender !== null) {
		const exact = rows.filter((row) => {
			if (wantedGender !== null && row.gender !== wantedGender.token) return false;
			if (wantedLang !== null && row.lang !== wantedLang.token) return false;
			return true;
		});
		if (exact.length > 0) return pathsOf(exact);
		if (wantedGender !== null) {
			const genderOnly = rows.filter((row) => row.gender === wantedGender.token);
			if (genderOnly.length > 0) return pathsOf(genderOnly);
		}
		if (wantedLang !== null) {
			const langOnly = rows.filter((row) => row.lang === wantedLang.token);
			if (langOnly.length > 0) return pathsOf(langOnly);
		}
	}
	return pathsOf(rows);
}

/**
 * The 音色 × 重抽 matrix, in the order the runs are fired: round-robin, so after the first
 * `voices.length` renders the user already has one clip per speaker instead of four takes of the
 * first one. Each row is one draw of one voice with its own seed (`baseSeed + row.index` — the
 * attempt loop must not replay identical audio for a reroll).
 */
export function ttsMatrix(voices, count) {
	const list = Array.isArray(voices) ? voices : [];
	const times = Number.isInteger(count) && count >= TTS_FORM_COUNT_MIN && count <= TTS_FORM_COUNT_MAX ? count : TTS_FORM_COUNT_MIN;
	const rows = [];
	for (let round = 0; round < times; round += 1) {
		for (const voice of list) {
			rows.push({ voice, round: round + 1, seedOffset: rows.length });
		}
	}
	return rows;
}

/**
 * Body validation for POST /comfyui/tts/run, kept apart from the route so the unit test can drive it
 * without an HTTP server. `voicePaths` is the live roster set: a voice the node never offered would be
 * rejected by ComfyUI per prompt, which is a slow and unhelpful way to tell the user their 勾选 was
 * stale. Returns `{ ok: true, sessionId, text, voices, count, rows }` or `{ ok: false, status, error }`.
 */
export function validateTtsRunBody(body, voicePaths) {
	if (body === null || typeof body !== "object" || Array.isArray(body)) {
		return { ok: false, status: 400, error: "body must be a JSON object" };
	}
	const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
	if (sessionId.trim() === "") return { ok: false, status: 400, error: "sessionId is required" };
	const text = typeof body.text === "string" ? body.text.trim() : "";
	if (text === "") return { ok: false, status: 400, error: "text is required (the line to speak)" };
	if (text.length > TTS_TEXT_MAX_CHARS) return { ok: false, status: 400, error: `text is too long (${text.length} chars, max ${TTS_TEXT_MAX_CHARS})` };
	if (!Array.isArray(body.voices) || body.voices.length === 0) {
		return { ok: false, status: 400, error: "voices must be a non-empty array of voice paths from the roster" };
	}
	const voices = [];
	const seen = /* @__PURE__ */ new Set();
	for (const value of body.voices) {
		const voice = typeof value === "string" ? value.trim() : "";
		if (voice === "") return { ok: false, status: 400, error: "voices contains an empty entry" };
		if (normToken(voice) === VOICE_NONE_OPTION) return { ok: false, status: 400, error: 'voices must not contain "none"' };
		if (seen.has(voice)) continue;
		if (voicePaths !== null && voicePaths !== undefined && !voicePaths.has(voice)) {
			return { ok: false, status: 400, error: `voice not in the ComfyUI roster: ${JSON.stringify(voice)}（音色清单已刷新，请重新勾选）` };
		}
		seen.add(voice);
		voices.push(voice);
	}
	const count = body.count === undefined ? TTS_FORM_COUNT_MIN : Number(body.count);
	if (!Number.isInteger(count) || count < TTS_FORM_COUNT_MIN || count > TTS_FORM_COUNT_MAX) {
		return { ok: false, status: 400, error: `count must be an integer ${TTS_FORM_COUNT_MIN}–${TTS_FORM_COUNT_MAX} (got ${JSON.stringify(body.count)})` };
	}
	const rows = ttsMatrix(voices, count);
	if (rows.length > TTS_RUN_MAX_ROWS) {
		return {
			ok: false,
			status: 400,
			error: `矩阵太大: ${voices.length} 个音色 × ${count} 次 = ${rows.length} 次渲染，最多 ${TTS_RUN_MAX_ROWS} 次（减少音色或重抽次数）`,
		};
	}
	return { ok: true, sessionId, text, voices, count, rows };
}
