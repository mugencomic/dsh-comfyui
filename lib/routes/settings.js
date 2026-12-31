import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ROUTE_BASE, guardedRegister, readJsonBody, sendError, sendJson } from "../http.js";
import {
	SettingsValidationError,
	knownStoredSettingKeys,
	nonImportableSettingReason,
	normalizeEntrySettings,
} from "../settings.js";
/* 0.9.5 #19：工作流存储的目录现在由数据目录派生（lib/data-dir.js），不再假设它等于包目录里的 store/。 */
import { dataDirOfSettings, storeDirFor } from "../data-dir.js";
/* 0.9.0 需求③: the package became a real archive — the same settings envelope plus every stored
   workflow as its API-format json plus every skill file at its store-relative path. The zip format
   work lives in lib/export-package.js (pure Buffer math, no fs, no streams): this route reads the
   store into Buffers and hands them over, which is also what keeps `readFileSync` calls inside the
   try-wrapped store methods that verify-stream-safety audits. */
import {
	ExportPackageError,
	MAX_PACKAGE_BODY_BYTES,
	MAX_PACKAGE_ENTRIES,
	MAX_PACKAGE_ENTRY_BYTES,
	MAX_PACKAGE_MANIFEST_BYTES,
	MAX_PACKAGE_UNPACKED_TOTAL_BYTES,
	PACKAGE_MANIFEST_NAME,
	classifyPackageEntry,
	readImportBody,
	workflowEntryName,
	workflowNameOfEntry,
	zipRead,
	zipWrite,
} from "../export-package.js";
/* 0.8.6 需求③: the package carries skill FILES, so the workflow store is the second half of an
   export. Imported here rather than passed in from index.js because index.js is not a file this task
   may touch (see storeDirOf for why the directory is still provably the right one). The validators
   are imported for the same reason as the store: an import route that re-wrote its own path or text
   rules is a route that can drift from the one that reads those files back. */
import {
	MAX_SKILL_FILE_BYTES,
	NAME_RE,
	PH_VOCAB,
	TTS_PARAM_AUTOBIND,
	WORKFLOW_KINDS,
	WorkflowValidationError,
	checkBindings,
	createWorkflowStore,
	extractPlaceholders,
	isApiGraph,
	isUtf8PlainText,
	normalizeSkillText,
	sanitizeSkillPath,
	validateOrder,
	validateTags,
	withRequiredEditSizeBindings,
} from "../workflows.js";
/* 1.0.3 待①: 导入路径也认链 —— 离线纯识别（不发网络），认出是哪套蒙版处理链就先写身份 stamp + 补链标签，
   卡片才有链标签与换链入口。节点可用性不在导入时判定（点换链按钮那条路自己 probe）。纯函数，不成环。 */
import { identifyChainOffline } from "../inpaint-chain.js";

/* Settings routes: GET /comfyui/settings, POST /comfyui/settings — and since 0.8.6 需求③ the pair
   that makes a settings change survivable: GET /comfyui/settings/export (the whole plugin package,
   settings AND the skill files) plus POST /comfyui/settings/import (read that envelope back). */

/* One settings POST is capped at 4 KiB by MAX_BODY_BYTES (lib/settings.js) because the panel posts a
   patch, not a document. A package is a different animal: five skill files, each allowed up to
   MAX_SKILL_FILE_BYTES (256 KiB). So this route needs its own, larger cap — readJsonBody's second
   argument — while /settings keeps the 4 KiB one (an oversized settings patch is still a bug). */
export const MAX_IMPORT_BODY_BYTES = 6 * 1024 * 1024;
const MAX_SKILLS_TOTAL_BYTES = 4 * 1024 * 1024;
const PLUGIN_NAME = "dsh-comfyui";
const PACKAGE_SCHEMA = 1;

/* A hand-edited or hand-assembled package most often gets its FIELD names wrong, not its values, so
   a near-miss names the field it looks like instead of answering with a vague "no recognizable
   field". Each candidate family below is unique inside one field's list and the six field lists are
   pairwise disjoint, so one hint can never be ambiguous. */
const FIELD_HINTS = [
	["plugin", ["plugin", "plugins", "pluginName", "plugin_name"]],
	["schema", ["schema", "schemas", "schemaVersion", "schema_version"]],
	["settings", ["settings", "setting", "config", "configs", "preferences"]],
	["skills", ["skills", "skill", "skillFiles", "skill_files"]],
	["path", ["path", "paths", "filePath", "file"]],
	["text", ["text", "content", "contents", "body"]],
];

function fieldHint(keys) {
	for (const [field, candidates] of FIELD_HINTS) {
		for (const key of keys) {
			const name = String(key);
			if (candidates.includes(name)) continue;
			if (candidates.some((candidate) => (
				name.startsWith(candidate) || candidate.startsWith(name) || name.endsWith(candidate) || candidate.endsWith(name)
			))) {
				return `字段名疑似拼错：${JSON.stringify(name)} 看起来是 ${field}`;
			}
		}
	}
	return null;
}

/* The version lives in package.json, and nothing here may add a second place to bump it, so the
   package header reports what package.json says at request time. Route modules do no blocking
   filesystem work outside a try (lib rule; verify-stream-safety greps for exactly that), hence the
   try: a missing or unreadable package.json answers "unknown" instead of failing an export nobody
   asked to fail. Memoized after the first read — the plugin version cannot change while the host
   process runs. */
let versionCache = null;
function pluginVersion() {
	if (versionCache !== null) return versionCache;
	let out = "unknown";
	try {
		const parsed = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
		if (typeof parsed?.version === "string" && parsed.version !== "") out = parsed.version;
	} catch {
		// metadata: never worth failing an export over
	}
	versionCache = out;
	return out;
}

/* The settings store does not know the workflow store's address, and index.js — which does, and which
   this task may not touch — is the only caller. But the two paths are one line apart at that call
   site, and they stay one line apart after 0.9.5 #19: index.js's initDataStores() builds both from
   the SAME resolved data directory (lib/data-dir.js), so <dirname(settings.filePath)>/store IS still
   the store directory the skill files live in — it just no longer equals the package's own store/,
   because the package directory gets replaced wholesale on every host update.
   (旧注释引的 index.js:560/563 早就漂了；现势是 initDataStores 里那三行 create*。) */
let wfStoreCache = null;
let wfStoreDir = null;
function skillStoreOf(settings) {
	const dir = storeDirFor(dataDirOfSettings(settings) ?? dirname(settings.filePath));
	if (wfStoreCache !== null && wfStoreDir === dir) return wfStoreCache;
	wfStoreCache = createWorkflowStore(dir, { log: console });
	wfStoreDir = dir;
	return wfStoreCache;
}

/** A package field if present, else the closest typo of it (found key included, so the 400 can say
 *  which key it read). Absent stays absent: `settings` and `skills` are each optional on their own. */
function packageField(pkg, field) {
	if (Object.prototype.hasOwnProperty.call(pkg, field)) return { key: field, value: pkg[field] };
	for (const [name, candidates] of FIELD_HINTS) {
		if (name !== field) continue;
		for (const candidate of candidates) {
			if (candidate === field) continue;
			if (Object.prototype.hasOwnProperty.call(pkg, candidate)) return { key: candidate, value: pkg[candidate], typo: true };
		}
	}
	return null;
}

/* ---- 0.9.0 需求③: the export package ------------------------------------------------
 * The 0.8.6 export was one json document: settings + every skill's text. It could not carry a
 * workflow, because a workflow IS a graph file and the json envelope would have had to inline it.
 * The archive is the shape that fixes that, and it is deliberately boring:
 *
 *   dsh-comfyui-export.json          the 0.8.6 envelope, byte for byte, plus a `workflows` index
 *   workflows/<名字>.json            one ComfyUI API-format graph per stored workflow
 *   skills/<kind>/<名字>.md          every skill file at its store-relative path
 *
 * The manifest's `workflows` rows are METADATA (name/kind/tags/order/settings/bindings/defaults/skill).
 * The graph lives in its own entry because that is the file a user wants to drop into ComfyUI by hand,
 * and because an entry name equals `sanitizeSkillPath`'s path for skills — so re-import is a straight
 * pass-through through the validators the store already owns, never a second set of rules written here.
 *
 * IMPORT / OVERWRITE SEMANTICS (0.9.0, fixed in the t18 repair round — the client relies on these):
 *  · `rejected` rows (any half: settings, skills, workflows) ⇒ the WHOLE package is refused with 400
 *    and NOTHING is written. There is no "partially succeeded 200".
 *  · `skipped` rows never block: an unknown settings key, a null settings half, a workflow the package
 *    only carries metadata for, and an archive entry the unpacker could not place (`workflows/sub/
 *    deep.json`) are all reported and counted in `package.skipped`, and the rest of the package lands.
 *  · `ignored` rows are the non-importable settings keys (`nonImportableSettingReason`) — local by design.
 *  · A workflow NAME is the identity (index.json is a name→record map, so a name exists once): an
 *    imported name the store already has is REBUILT from the package. Inside that rebuild, a field the
 *    package does NOT carry keeps the LOCAL value — `bindings` / `defaults` / `skill` included — so an
 *    import can never blank them; `tags` / `order` / `settings` already kept-local by store.save's own
 *    rule. `rewriteBypass` / `multiImageInput` / `imageSlotMax` are re-derived from the graph by
 *    store.save and are therefore never consumed from the manifest (they are informational).
 *  · Export skips are NAMED: a workflow whose graph file cannot be read keeps its metadata row, adds an
 *    `exportSkipped` entry to the manifest, and sets `x-dsh-export-skipped` on the response.
 *
 * PH USABILITY AND THE ENTRY CAP (t21, the two repairs after the 0.9.0 review):
 *  · A binding's `ph` is accepted when it is in the import vocabulary (PH_VOCAB ∪ TTS_PARAM_AUTOBIND ∪
 *    {narrator_voice} — the last one because the panel's own TTS dropdown offers it) OR when it appears
 *    as `{{ph}}` in the imported graph. Neither criterion alone is evidence of usability (a vocab name
 *    can be bound to a static string; the shipped store binds steps/cfg/negative/TTS knobs that never
 *    appear as a placeholder). A well-formed ph that meets NEITHER is a `skipped` row for that binding
 *    only — the workflow still lands with its other bindings, because one unrunnable placeholder must
 *    not make a backup unrestorable. Structural damage (bad node / input / wiring / PH_RE) still gives
 *    `rejected` ⇒ whole package 400 with zero writes; that is the boundary the refusal protects.
 *  · MAX_PACKAGE_ENTRIES is the IMPORT policy cap, and the exporter now runs the same policy: a store
 *    with more entries than that cannot be packaged back, so the export is refused (400, message names
 *    the counts and the fix) instead of producing a "successful" backup its own plugin cannot read.
 *    A successful zip response carries `x-dsh-export-entries: <count>/<cap>`. */

/** `<yyyyMMdd-HHmm>` — the timestamp the export filename carries. */
function stampOf(date) {
	const pad = (value) => String(value).padStart(2, "0");
	return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

/** One manifest row for a stored workflow: its metadata, plus the entry name its graph rides under. */
function workflowManifestRow(meta, entryName) {
	const row = {
		name: meta.name,
		kind: meta.kind,
		path: entryName,
		updatedAt: meta.updatedAt,
		tags: meta.tags,
		order: meta.order,
		bindings: meta.bindings,
		defaults: meta.defaults,
	};
	if (meta.skill !== null && meta.skill !== undefined) row.skill = meta.skill;
	if (meta.settings !== null && meta.settings !== undefined) row.settings = meta.settings;
	if (meta.rewriteBypass !== null && meta.rewriteBypass !== undefined) row.rewriteBypass = meta.rewriteBypass;
	if (meta.multiImageInput === true) row.multiImageInput = true;
	if (Number.isFinite(meta.imageSlotMax)) row.imageSlotMax = meta.imageSlotMax;
	return row;
}

/** The 0.8.6 json envelope — unchanged, because the panel's existing 导出 button calls .json() on it. */
function settingsEnvelopeOf(settings, store) {
	const skills = [];
	for (const row of store.listSkillFiles()) {
		const file = store.readSkillFile(row.path);
		if (file === null) continue; // unreadable file: skip it, an export must not die over one
		skills.push({ path: file.path, text: file.text });
	}
	return {
		plugin: PLUGIN_NAME,
		schema: PACKAGE_SCHEMA,
		version: pluginVersion(),
		exportedAt: new Date().toISOString(),
		settings: settings.readStored(),
		skills,
	};
}

/**
 * The ph vocabulary an imported binding may name: PH_VOCAB (the graph-level placeholders the panel
 * offers), TTS_PARAM_AUTOBIND (the 13 TTS knobs, which live in their own table because they are bound
 * on the TTS form, not on the graph), plus `narrator_voice` — the one name the panel's own TTS dropdown
 * offers (`PH_VOCAB_TTS` in client/index.js) that neither server table carries. It is added here
 * because an import gate that refuses a name the panel itself can write would refuse the plugin's own
 * exports; the client's table is the authority for "what the panel offers" and this set is kept a
 * superset of it (asserted in tests/verify-export-package.mjs, §Vocab).
 *
 * The vocabulary is NOT the only criterion — a ph that appears in the graph as `{{ph}}` is accepted
 * too (see parseImportBindings): the graph's own placeholders are the functional evidence that a name
 * is usable, while table membership only says the panel would offer it.
 */
const IMPORT_PH_VOCAB = new Set([...PH_VOCAB, ...TTS_PARAM_AUTOBIND, "narrator_voice"]);

/**
 * Validate one manifest row's `bindings` (R5-F1) and return `{bindings, dropped}` for `store.save`.
 *
 * Structural problems — not an array, a node that is not in the graph, an input that is not an input
 * of that node, an input wired to another node, a ph that fails PH_RE — mean the package was mangled
 * or hand-edited into something no run path can honour, so they still throw (⇒ the whole package is
 * refused with 400 and nothing is written; that zero-write promise is the point of the refusal).
 *
 * Whether a *well-formed* ph is USABLE is a different question, and the answer is a union (t21):
 *   · ph ∈ IMPORT_PH_VOCAB (the names the panel offers, plus the TTS narrator voice), OR
 *   · `{{ph}}` literally appears in the graph being imported.
 * Table membership alone is not evidence of usability — a vocabulary name can be bound to an input
 * whose value is a static string — and graph membership alone is not evidence either, because the
 * shipped store binds plenty of names (steps / cfg / negative / the TTS knobs) that never appear as
 * `{{…}}` in a graph (applyBindings writes a param into an input when the input exists; the `{{ph}}`
 * literal is only the slots/documentation convention). Requiring the literal would have dropped 7 of
 * the 8 shipped entries' bindings. So a binding that satisfies neither criterion is DROPPED as one
 * `skipped` report row and the rest of the workflow still lands — one unrunnable binding must not
 * make a backup unrestorable (R5-F2's skipped semantics).
 */
function parseImportBindings(workflowName, graph, value, kind) {
	if (!Array.isArray(value)) {
		throw new WorkflowValidationError(`工作流 ${workflowName} 的 bindings 必须是数组（[{node,input,ph}]），不是 ${JSON.stringify(value)}`);
	}
	/* 0.9.8 需求①: kind rides to checkBindings so an edit entry exported AFTER the forced width/height
	   binding was introduced re-imports cleanly — that binding legitimately sits on an input the graph
	   still has wired (the size chain upstream stays in place; the binding truncates it at submit).
	   Every other wired binding is still a violation, for every kind. */
	const violations = checkBindings(graph, value, kind);
	if (violations.length > 0) {
		throw new WorkflowValidationError(
			`工作流 ${workflowName} 的 bindings 有一条用不了：${violations[0]}（共 ${violations.length} 条不合格）`,
		);
	}
	const placeholders = new Set(extractPlaceholders(graph));
	const bindings = [];
	const dropped = [];
	for (let index = 0; index < value.length; index += 1) {
		const row = value[index];
		const ph = row.ph;
		if (!IMPORT_PH_VOCAB.has(ph) && !placeholders.has(ph)) {
			dropped.push({ index, node: row.node, input: row.input, ph });
			continue;
		}
		bindings.push({ node: row.node, input: row.input, ph });
	}
	return { bindings, dropped };
}

/**
 * Validate one manifest row's `defaults` (R5-F1) and return the object to hand to `store.save`.
 * A default is a scalar the run path substitutes into a node input, so a nested object or an array
 * is refused here instead of being written and then failing at run time. Ranges are NOT this
 * file's business: `store.save` already runs the same validator the panel save path runs.
 */
function parseImportDefaults(workflowName, value) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new WorkflowValidationError(`工作流 ${workflowName} 的 defaults 必须是对象（如 {"steps": 25}），不是 ${JSON.stringify(value)}`);
	}
	const defaults = {};
	for (const [key, item] of Object.entries(value)) {
		if (item !== null && typeof item === "object") {
			throw new WorkflowValidationError(
				`工作流 ${workflowName} 的 defaults.${key} 不是标量（默认值要直接填进节点输入，不能是对象/数组）`,
			);
		}
		defaults[key] = item;
	}
	return defaults;
}

/** The archive: the envelope as manifest + one API graph per workflow + one file per skill. */
function exportArchiveOf(envelope, store, now = new Date()) {
	const rows = [];
	const graphEntries = [];
	/* R5-F3: an entry whose graph file is gone still keeps its metadata row, and the skip is NAMED —
	   in the manifest (`exportSkipped`) and in an `x-dsh-export-skipped` response header. Before
	   this the only trace was a console.warn, so a 200 could ship fewer workflows than the user has
	   and nothing in the package or the reply said which one went missing. The row stays because the
	   import side already knows how to report "metadata without a graph file" — the two halves then
	   agree instead of one hiding the other. */
	const exportSkipped = [];
	for (const meta of store.list()) {
		const entryName = workflowEntryName(meta.name);
		const graph = store.graphOf(meta.name);
		rows.push(workflowManifestRow(meta, entryName));
		if (graph === null) {
			exportSkipped.push({
				name: meta.name,
				kind: meta.kind,
				reason: `图文件读不出（workflows/${meta.kind}/${meta.name}.json）`,
			});
			continue;
		}
		graphEntries.push({ name: entryName, data: Buffer.from(`${JSON.stringify(graph, null, 2)}\n`, "utf8") });
	}
	const manifestDocument = { ...envelope, workflows: rows };
	if (exportSkipped.length > 0) manifestDocument.exportSkipped = exportSkipped;
	const manifest = Buffer.from(`${JSON.stringify(manifestDocument, null, 2)}\n`, "utf8");
	if (manifest.length > MAX_PACKAGE_MANIFEST_BYTES) {
		throw new ExportPackageError(
			`主清单 ${manifest.length} bytes，超过上限 ${MAX_PACKAGE_MANIFEST_BYTES} bytes`,
			"manifest-too-large",
		);
	}
	const entries = [{ name: PACKAGE_MANIFEST_NAME, data: manifest }];
	for (const entry of graphEntries) entries.push(entry);
	for (const row of envelope.skills) entries.push({ name: row.path, data: Buffer.from(row.text, "utf8") });
	/* T19-F2: the importer caps a package at MAX_PACKAGE_ENTRIES (a policy cap, well under zip's own
	   65535), so a store with a few thousand skills used to EXPORT fine and then be impossible to
	   import back — a "successful" backup its own plugin refuses. The two sides now run the same
	   policy: an archive that could not be read back is not produced, and the message names the
	   counts and the one action that fixes it. */
	if (entries.length > MAX_PACKAGE_ENTRIES) {
		throw new ExportPackageError(
			`导出包条目 ${entries.length} 超过导入上限 ${MAX_PACKAGE_ENTRIES}（工作流 ${graphEntries.length} 个 + 技能 ${envelope.skills.length} 个 + 主清单 1 个）：这样的包自己导不回来，所以没有生成——请在设置页删掉不再需要的技能或工作流后再导出`,
			"package-over-import-policy",
		);
	}
	const buffer = zipWrite(entries, { date: now });
	return {
		fileName: `dsh-comfyui-export-${stampOf(now)}.zip`,
		buffer,
		entryCount: entries.length,
		entryLimit: MAX_PACKAGE_ENTRIES,
		workflowCount: graphEntries.length,
		skillCount: envelope.skills.length,
		exportSkippedCount: exportSkipped.length,
	};
}

/* ---- 0.9.0 需求③: reading a package back -----------------------------------------------
 * Everything here is memory-only: the archive is unpacked into Buffers and handed to the SAME
 * validators the json path uses. Nothing in this function touches the filesystem, so a hostile
 * or broken archive can only ever produce a 400 — there is no path on which an entry name is
 * resolved against the workspace. `zipRead` already refused unsafe names (`..`, absolute paths,
 * a drive letter, a backslash) before a single byte was inflated.
 *
 * Returns `{ok:true, manifest, graphs: Map<name, graph>, skills: Map<path, text>, entryCount, skipped}`
 * or `{ok:false, message}` with a Chinese, user-readable reason. */
function unpackImportArchive(buffer) {
	let unpacked;
	try {
		unpacked = zipRead(buffer, {
			maxEntries: MAX_PACKAGE_ENTRIES,
			// the manifest is a package-level document, not a single skill file, so the per-entry
			// ceiling must clear it even when MAX_PACKAGE_MANIFEST_BYTES is the larger of the two
			maxEntryBytes: Math.max(MAX_PACKAGE_ENTRY_BYTES, MAX_PACKAGE_MANIFEST_BYTES),
			maxUnpackedTotalBytes: MAX_PACKAGE_UNPACKED_TOTAL_BYTES,
		});
	} catch (error) {
		if (error instanceof ExportPackageError) return { ok: false, message: `导入包解不开：${error.message}` };
		throw error;
	}
	const manifests = [];
	const graphs = new Map();
	const skills = new Map();
	const skipped = [];
	for (const entry of unpacked.entries) {
		const role = classifyPackageEntry(entry.name);
		if (role === "manifest") {
			manifests.push(entry);
			continue;
		}
		if (role === "workflow") {
			const name = workflowNameOfEntry(entry.name);
			if (name === null || !NAME_RE.test(name)) {
				skipped.push({ entry: entry.name, reason: "工作流条目名不合规（应为 workflows/<名字>.json，名字只允许字母数字开头的 1-64 位）" });
				continue;
			}
			let graph;
			try {
				graph = JSON.parse(entry.data.toString("utf8"));
			} catch (error) {
				return { ok: false, message: `条目 ${entry.name} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}` };
			}
			graphs.set(name, graph);
			continue;
		}
		if (role === "skill") {
			/* A skill file must be real UTF-8: decoding a binary entry with .toString("utf8") would
			   silently turn bad bytes into U+FFFD and then "restore" a corrupted file. Round-tripping
			   the bytes is the exact test, and it costs one buffer compare. */
			const text = entry.data.toString("utf8");
			if (!Buffer.from(text, "utf8").equals(entry.data)) {
				return { ok: false, message: `技能文件 ${entry.name} 不是合法 UTF-8 文本（导入会把它写坏，整包拒绝）` };
			}
			skills.set(entry.name, text);
			continue;
		}
		/* 需求③ acceptance: an entry this plugin does not recognise is refused, not ignored. A
		   package that quietly drops what it cannot place is a package whose user cannot tell
		   whether their configuration came back. */
		return {
			ok: false,
			message: `压缩包里有本插件不认识的条目：${entry.name}（只接受 ${PACKAGE_MANIFEST_NAME} / workflows/<名字>.json / skills/<kind>/<名字>.md）`,
		};
	}
	if (manifests.length === 0) return { ok: false, message: `压缩包里缺少主清单 ${PACKAGE_MANIFEST_NAME}` };
	if (manifests.length > 1) return { ok: false, message: `压缩包里有多份 ${PACKAGE_MANIFEST_NAME}，不知道以哪一份为准` };
	const manifestEntry = manifests[0];
	if (manifestEntry.bytes > MAX_PACKAGE_MANIFEST_BYTES) {
		return { ok: false, message: `主清单 ${manifestEntry.bytes} bytes，超过上限 ${MAX_PACKAGE_MANIFEST_BYTES} bytes` };
	}
	let manifest;
	try {
		manifest = JSON.parse(manifestEntry.data.toString("utf8"));
	} catch (error) {
		return { ok: false, message: `主清单 ${PACKAGE_MANIFEST_NAME} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}` };
	}
	if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
		return { ok: false, message: "主清单必须是一个导出包对象（含 settings / skills 字段）" };
	}
	return {
		ok: true,
		manifest,
		graphs,
		skills,
		entryCount: unpacked.entryCount,
		skipped,
	};
}

export function registerSettingsRoutes(ctx, webServer, config, settings, deps = {}) {
	/* ---- 0.8.6 需求③ GET /comfyui/settings/export — the whole package ------------------------
	 * Two anti-copying rules carry this route:
	 *  · the settings half ships exactly what the settings store holds — readStored() already
	 *    whitelists the keys lib/settings.js knows and drops the malformed ones, so a key added in a
	 *    later version is exported here without this file knowing its name (user 要点①);
	 *  · the skills half walks store/skills/ from the FILE TREE, not from index.json, so the package
	 *    carries what is really on disk — including a file some entry stopped pointing at — and each
	 *    text goes through the same normalizeSkillText getSkill reads with (要点④: BOM stripped,
	 *    CRLF folded to LF), which is what makes an exported package byte-identical on re-import. */
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/settings/export`,
			handler: async (req, res) => {
				if (req.method !== "GET" && req.method !== "HEAD") {
					sendError(res, 405, "method not allowed");
					return;
				}
				/* 0.9.0 需求③: the SAME route answers two shapes. `?format=zip` (or an
				   `Accept: application/zip` with no explicit format) is the new archive; anything else —
				   a bare GET, `?format=json` — is the 0.8.6 json envelope, byte for byte, because the
				   panel's existing 「导出」 button fetches this URL and calls .json() on it. Adding a
				   format that changes the default would break every caller that already works. */
				const query = new URL(String(req.url ?? ""), "http://dsh.local").searchParams;
				const asked = (query.get("format") ?? "").toLowerCase();
				const accept = String(req.headers?.accept ?? "");
				const wantsZip = asked === "zip" || (asked === "" && /application\/zip/u.test(accept));
				const isHead = req.method === "HEAD";
				/* R5-F7: HEAD asks for the METADATA of this resource, not for the bytes. Building a whole
				   archive (deflating every graph and skill) to throw the body away is work the caller
				   cannot use — and on a big store it is the most expensive thing this route can do. So
				   HEAD answers with exactly the headers a GET would carry, minus content-length (which
				   is only knowable after building it), and ends without a body. */
				if (isHead) {
					const headers = wantsZip
						? {
							"content-type": "application/zip",
							"content-disposition": `attachment; filename="dsh-comfyui-export-${stampOf(new Date())}.zip"`,
							"cache-control": "no-store",
						}
						: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
					res.writeHead(200, headers);
					res.end();
					return;
				}
				const store = skillStoreOf(settings);
				const envelope = settingsEnvelopeOf(settings, store);
				if (!wantsZip) {
					sendJson(res, 200, envelope);
					return;
				}
				try {
					const archive = exportArchiveOf(envelope, store);
					const headers = {
						"content-type": "application/zip",
						"content-disposition": `attachment; filename="${archive.fileName}"`,
						"content-length": String(archive.buffer.length),
						"cache-control": "no-store",
					};
					/* R5-F3: the same signal the manifest carries, on the response, so a client that
					   only looks at headers still learns the package is missing something. */
					if (archive.exportSkippedCount > 0) headers["x-dsh-export-skipped"] = String(archive.exportSkippedCount);
					/* T19-F2: name the entry count and the cap on every archive, so a user who is close to
					   the limit sees it before the export starts failing. */
					headers["x-dsh-export-entries"] = `${archive.entryCount}/${archive.entryLimit}`;
					res.writeHead(200, headers);
					res.end(archive.buffer);
				} catch (error) {
					// zipWrite only fails on a package that cannot be represented (zip64 / bad name);
					// the json shape has no such limit, so answer with the readable reason, not a crash.
					// T19-F2: a package the importer would refuse is a client-side fixable state, so it is
					// a 400 carrying the actionable Chinese sentence, not a 500.
					const status = error instanceof ExportPackageError && error.code === "package-over-import-policy" ? 400 : 500;
					sendJson(res, status, {
						error: `导出压缩包失败：${error instanceof Error ? error.message : String(error)}`,
					});
				}
			},
		}),
	);

	/* ---- 0.8.6 需求③ POST /comfyui/settings/import — read that envelope back ------------------
	 * All-or-nothing, which is what 要点② asks in practice: every settings key and every skill entry
	 * is validated FIRST, and the refusing branch writes nothing at all — no half-restored settings,
	 * no half-written skill tree. The two writes that DO run are each one atomic operation
	 * (applyPatch is a single writeStored; every skill file lands through putSkillFile, already
	 * validated). An error mid-write is reported honestly as 500 with the itemized report — that
	 * branch is an OS refusal (EPERM on one file), not a skipped validation. */
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/settings/import`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				/* `report` is the contract's 逐项 report: one line per settings key and per skill entry,
				   each saying what happened and why. It rides on EVERY reply, refusals included, so the
				   client can point at the exact entry to fix. */
				const report = { settings: [], skills: [], workflows: [] };
				/* 0.9.0 需求③: the body is either the 0.8.6 json envelope or the zip archive. The
				   discriminator is the BODY ITSELF (the 4-byte zip magic), never the content-type: the
				   panel's fetch() and a browser form post disagree about that header, and an import
				   endpoint that answers "not valid JSON" to its own archive is an endpoint that cannot
				   import what it exported. */
				const body = await readImportBody(req, {
					jsonMaxBytes: MAX_IMPORT_BODY_BYTES,
					zipMaxBytes: MAX_PACKAGE_BODY_BYTES,
				});
				if (body.ok !== true) {
					/* R5-F6: the ASCII wording `body too large (max N bytes)` is what older callers and the
					   panel's error path already match on, so it stays — as the detail tail of a Chinese
					   sentence that says what to do. */
					sendError(res, 400, `包体过大（body too large (max ${body.maxBytes} bytes)）：请在设置页导出后原样上传，别把无关文件塞进来`);
					return;
				}
				let pkg = null;
				let archiveEntryCount = null;
				const graphsByName = new Map();
				/** archive skill file entries, keyed by their store-relative path */
				const archiveSkills = new Map();
				/** package entries the unpacker could not place (R5-F2) — they ride to the report */
				let archiveSkipped = [];
				if (body.isZip) {
					const unpacked = unpackImportArchive(body.buffer);
					if (unpacked.ok !== true) {
						sendJson(res, 400, { error: unpacked.message, report });
						return;
					}
					pkg = unpacked.manifest;
					archiveEntryCount = unpacked.entryCount;
					archiveSkipped = unpacked.skipped;
					for (const [name, graph] of unpacked.graphs) graphsByName.set(name, graph);
					for (const [path, text] of unpacked.skills) archiveSkills.set(path, text);
				} else {
					try {
						pkg = JSON.parse(body.buffer.toString("utf8"));
					} catch (error) {
						/* R5-F6: same rule as the oversize branch — Chinese sentence first, the ASCII
						   wording (`body is not valid JSON: …`) kept as the detail tail because the panel
						   and older tests match on it. The sentence also names the most likely cause: the
						   body's first 4 bytes were not the zip magic, so it was treated as JSON. */
						sendError(
							res,
							400,
							`包体不是合法 JSON（body is not valid JSON: ${error instanceof Error ? error.message : error}）；包体前 4 字节不是 PK，按 JSON 也解不开——请在设置页导出后原样上传那个 zip，或上传 0.8.6 的 json 包`,
						);
						return;
					}
				}
				if (pkg === null || pkg === undefined) {
					if (res.headersSent !== true) sendError(res, 400, "请求体必须是一个导出包对象");
					return;
				}
				if (typeof pkg !== "object" || Array.isArray(pkg)) {
					sendJson(res, 400, { error: "请求体必须是一个导出包对象（含 settings / skills 字段）", report });
					return;
				}
				const keys = Object.keys(pkg);
				if (keys.length === 0) {
					sendJson(res, 400, { error: "空的导出包", report });
					return;
				}
				const pluginField = packageField(pkg, "plugin");
				if (pluginField !== null && pluginField.value !== PLUGIN_NAME) {
					sendJson(res, 400, {
						error: `这不是 ${PLUGIN_NAME} 插件的导出包（${pluginField.key}=${JSON.stringify(pluginField.value)}）`,
						report,
					});
					return;
				}
				const schemaField = packageField(pkg, "schema");
				if (schemaField !== null && schemaField.value !== PACKAGE_SCHEMA) {
					sendJson(res, 400, {
						error: `导出包 schema=${JSON.stringify(schemaField.value)}，本插件认的是 ${PACKAGE_SCHEMA}`,
						report,
					});
					return;
				}
				const settingsField = packageField(pkg, "settings");
				const skillsField = packageField(pkg, "skills");
				/* 0.9.0: `workflows` is a third optional half. A 0.8.6 package has none, so every
				   earlier package keeps the exact behaviour it had. */
				const workflowsField = packageField(pkg, "workflows");
				if (settingsField === null && skillsField === null && workflowsField === null) {
					const hint = fieldHint(keys);
					sendJson(res, 400, {
						error: hint
							? `${hint}；导出包需要 settings 与 skills 两个字段`
							: "导出包至少要带 settings 或 skills 其中一个字段",
						report,
					});
					return;
				}

				/* -- settings: every key through parsePatch, the validator the panel itself posts
				   through (要点①: no hand-copied key whitelist here). One key at a time, so a single
				   illegal value cannot veto the package's valid keys; an UNKNOWN key is skipped AND
				   named, because a silent drop would tell the user their configuration came back when
				   it demonstrably did not. -- */
				let pkgSettings = null;
				if (settingsField !== null && settingsField.value !== undefined) {
					if (typeof settingsField.value !== "object" || Array.isArray(settingsField.value)) {
						sendJson(res, 400, {
							error: `settings 字段必须是一个对象，不是${Array.isArray(settingsField.value) ? "数组" : ` ${JSON.stringify(settingsField.value)}`}（${settingsField.key}）`,
							report,
						});
						return;
					}
					pkgSettings = settingsField.value;
					if (pkgSettings === null) {
						// an explicit null means "this half is empty", never "wipe my settings"
						report.settings.push({ key: settingsField.key, action: "skipped", reason: "settings 传的是 null：本机设置保持不动" });
					}
				}
				const accepted = new Map();
				if (pkgSettings !== null) {
					const known = new Set(knownStoredSettingKeys());
					for (const [key, value] of Object.entries(pkgSettings)) {
						/* R3-F1: a key can be storable-and-exportable and still NOT importable — the ones
						   that steer the plugin onto the network are the case (lib/settings.js owns that
						   list, this file never hand-copies a key name). The row says `ignored`, which is
						   neither a rejection (the rest of the package still lands) nor a silent drop:
						   the user reading the report sees exactly which setting did not come back and
						   where they have to set it by hand. */
						const blocked = nonImportableSettingReason(key);
						if (blocked !== null) {
							report.settings.push({ key, action: "ignored", reason: blocked });
							continue;
						}
						if (!known.has(key)) {
							report.settings.push({ key, action: "skipped", reason: "未知设置键（不写入，也不影响本机现有配置）" });
							continue;
						}
						try {
							const patch = settings.parsePatch({ [key]: value });
							if (!(key in patch)) {
								report.settings.push({ key, action: "skipped", reason: "这个值等价于清除覆盖，无需单独落盘" });
								continue;
							}
							accepted.set(key, patch[key]);
							report.settings.push({ key, action: "staged", value: patch[key] });
						} catch (error) {
							if (!(error instanceof SettingsValidationError)) throw error;
							report.settings.push({ key, action: "rejected", reason: error.message });
						}
					}
				}

				/* -- skills: path shape → text shape → per-file size → package total. Nothing written.
				   The path yardstick is sanitizeSkillPath itself, so traversal, absolute paths, a
				   backslash or a deeper nesting are refused by the same rule that reads the file back. -- */
				const pending = [];
				/* 0.9.0 需求③: inside an archive the skill FILES are the ground truth and the manifest's
				   `skills` rows are only a convenience copy of them. So a zip takes its rows from the
				   entries (`skills/<kind>/<name>.md` → that exact path), and falls back to the manifest
				   rows only when the archive carries no skill file at all; a json envelope has no files,
				   so it keeps using the rows it shipped. Either way the SAME validators run below. */
				let skillRows = null;
				let rowsKey = "skills";
				if (skillsField !== null) {
					if (skillsField.value === null || !Array.isArray(skillsField.value)) {
						sendJson(res, 400, { error: `skills 字段必须是一个数组（[{path,text}]，${skillsField.key}）`, report });
						return;
					}
					skillRows = skillsField.value;
					rowsKey = skillsField.key;
				}
				if (body.isZip && archiveSkills.size > 0) {
					skillRows = [...archiveSkills].map(([path, text]) => ({ path, text }));
					rowsKey = "skills";
				}
				if (skillRows !== null) {
					const seen = new Set();
					let totalBytes = 0;
					for (let index = 0; index < skillRows.length; index += 1) {
						const row = skillRows[index];
						if (row === null || typeof row !== "object" || Array.isArray(row)) {
							report.skills.push({ path: null, action: "rejected", reason: `${rowsKey}[${index}] 必须是一个 {path,text} 对象` });
							continue;
						}
						const shown = typeof row.path === "string" ? row.path : String(row.path ?? "");
						const safe = sanitizeSkillPath(row.path);
						if (safe === null) {
							report.skills.push({
								path: shown,
								action: "rejected",
								reason: "path 必须是 store 相对 POSIX 路径 skills/<kind>/<name>.md（绝对路径、.. 、反斜杠、更深层级都拒绝）",
							});
							continue;
						}
						if (typeof row.text !== "string") {
							report.skills.push({ path: safe, action: "rejected", reason: "text 必须是字符串" });
							continue;
						}
						if (!isUtf8PlainText(row.text)) {
							report.skills.push({ path: safe, action: "rejected", reason: "text 不是合法 UTF-8 文本（含 NUL 字节或落单的代理对）" });
							continue;
						}
						const bytes = Buffer.byteLength(normalizeSkillText(row.text), "utf8");
						if (bytes > MAX_SKILL_FILE_BYTES) {
							report.skills.push({ path: safe, action: "rejected", reason: `skill file too large (max ${MAX_SKILL_FILE_BYTES} bytes)` });
							continue;
						}
						if (seen.has(safe)) {
							report.skills.push({ path: safe, action: "rejected", reason: "同一个 path 在包里出现两次（不知道以哪一份为准）" });
							continue;
						}
						if (totalBytes + bytes > MAX_SKILLS_TOTAL_BYTES) {
							report.skills.push({ path: safe, action: "rejected", reason: `技能正文合计超过 ${MAX_SKILLS_TOTAL_BYTES} bytes` });
							continue;
						}
						seen.add(safe);
						totalBytes += bytes;
						pending.push({ path: safe, text: row.text });
						report.skills.push({ path: safe, action: "staged", bytes });
					}
				}

				/* -- workflows (0.9.0 需求③): only an archive can carry them, because a workflow IS a graph file.
				   The manifest row supplies the metadata (kind/tags/order/settings) and the entry named by
				   that row supplies the graph; both go through the store's own validators here, BEFORE
				   anything is written, so a bad graph cannot leave half a package restored. The merge
				   policy is stated once and unwritten-down nowhere else: an entry with a name the store
				   already has is REBUILT from the package (name is the identity — index.json is a
				   name→record map, so a workflow cannot exist twice); a name the store does not have is
				   created. The cost is that a package can overwrite a same-named local workflow, which is
				   exactly what "import my configuration onto this machine" means. */
				const pendingWorkflows = [];
				const manifestRows = new Map();
				if (workflowsField !== null && workflowsField.value !== null) {
					if (!Array.isArray(workflowsField.value)) {
						sendJson(res, 400, { error: `workflows 字段必须是一个数组（[{name,kind,path}]，${workflowsField.key}）`, report });
						return;
					}
					for (const row of workflowsField.value) {
						if (row === null || typeof row !== "object" || Array.isArray(row)) continue;
						if (typeof row.name === "string") manifestRows.set(row.name, row);
					}
				}
				if (graphsByName.size > 0 || manifestRows.size > 0) {
					for (const [name, graph] of graphsByName) {
						const row = manifestRows.get(name) ?? {};
						const kind = row.kind;
						if (typeof kind !== "string" || !WORKFLOW_KINDS.includes(kind)) {
							report.workflows.push({ name, action: "rejected", reason: `工作流 ${JSON.stringify(name)} 的 kind 缺失或不合法（应为 ${WORKFLOW_KINDS.join(" / ")}）` });
							continue;
						}
						if (!NAME_RE.test(name)) {
							report.workflows.push({ name, action: "rejected", reason: `工作流名 ${JSON.stringify(name)} 不合规（字母数字开头，1–64 位字母数字/._-）` });
							continue;
						}
						if (!isApiGraph(graph)) {
							report.workflows.push({ name, action: "rejected", reason: `工作流 ${name} 的图不是 ComfyUI API 格式（需要 {\"节点id\": {class_type, inputs}}）` });
							continue;
						}
						try {
							const tags = row.tags === undefined ? undefined : validateTags(row.tags);
							const order = row.order === undefined ? undefined : validateOrder(row.order);
							const entrySettings = row.settings === undefined ? undefined : normalizeEntrySettings(row.settings, kind);
							/* R5-F1: bindings / defaults are NOT free-form metadata — they are what makes the
							   workflow usable after import. Before this they were exported in the manifest and
							   then never read, so every imported entry came back with bindings:[] defaults:{}
							   (and a same-name import BLANKED the local ones, because store.save's defaults for
							   those two keys are [], {}). They are validated here, BEFORE anything is written,
							   with the same helpers the panel's own save path uses:
							   · bindings → checkBindings() (shape, node exists, input exists, input not wired,
							     ph matches PH_RE) — its violations are English, so the row leads with Chinese and
							     keeps the validator's wording as the detail tail (R5-F6 wording rule);
							   · ph usability → `PH_VOCAB ∪ TTS_PARAM_AUTOBIND ∪ {narrator_voice}` OR the ph appearing
							     as `{{ph}}` in the graph being imported. Neither criterion alone proves a name is
							     usable (a table name can be bound to a static input; a graph placeholder needs no
							     table), so the union is the criterion. A well-formed ph that meets neither is DROPPED as its
							     own `skipped` row rather than failing the package: one unbound placeholder must not make
							     a whole backup unrestorable. Structural damage (bad node / input / wiring / PH_RE) still refuses.
							   · defaults → a flat scalar map ({steps: 25}); a nested object/array is a value the
							     panel's run path cannot use. `order` stays per validateOrder's contract (any finite
							     number, negatives included) — this file adds no range rule of its own. */
							const parsed = row.bindings === undefined ? undefined : parseImportBindings(name, graph, row.bindings, kind);
							const bindings = parsed === undefined ? undefined : parsed.bindings;
							const droppedBindings = parsed === undefined ? [] : parsed.dropped;
							const defaults = row.defaults === undefined ? undefined : parseImportDefaults(name, row.defaults);
							/* R5-F1 (overwrite policy, stated once): an entry with a name this store already
							   has is rebuilt from the package, but a field the package does NOT carry keeps the
							   local value instead of being reset. Before this, store.save's own defaults
							   (bindings=[], defaults={}) blanked a same-named entry's bindings/defaults on every
							   import. The report row names which side each key came from, so a user comparing
							   package and machine can see it without diffing index.json. */
							const local = skillStoreOf(settings).get(name);
							const localBindings = Array.isArray(local?.bindings) ? local.bindings : [];
							const localDefaults = local?.defaults !== null && typeof local?.defaults === "object" && !Array.isArray(local?.defaults)
								? local.defaults
								: {};
							/* 0.9.8 需求①: an edit entry gets its forced width/height rows on the way in too,
							   whichever side the rest of the list came from — a pre-0.9.8 backup restores an edit
							   entry that still has no size knob, and the package / local list keeps everything it
							   already had (withRequiredEditSizeBindings only appends what is missing). */
							const effectiveBindings = withRequiredEditSizeBindings(graph, kind, bindings === undefined ? localBindings : bindings);
							const effectiveDefaults = defaults === undefined ? localDefaults : defaults;
							/* R5-F1c: a skill binding is re-established only when the package really carries a
							   file at that path (or this machine already has one) — a row pointing at a file
							   nobody ships would otherwise re-bind the entry to a nonexistent skill. */
							let skill = null;
							if (row.skill !== undefined && row.skill !== null) {
								const safeSkill = sanitizeSkillPath(row.skill);
								if (safeSkill === null) {
									throw new WorkflowValidationError(
										`工作流 ${name} 的 skill 必须是 store 相对路径 skills/<kind>/<名字>.md（绝对路径、.. 、反斜杠都拒绝）：${JSON.stringify(row.skill)}`,
									);
								}
								const carried = archiveSkills.has(safeSkill)
									|| (skillStoreOf(settings).readSkillFile(safeSkill) !== null);
								if (!carried) {
									throw new WorkflowValidationError(
										`工作流 ${name} 绑定的技能文件 ${safeSkill} 既不在包里、也不在本机（先把那个技能文件一起打包，或在面板里重新绑定）`,
									);
								}
								skill = safeSkill;
							}
							pendingWorkflows.push({
								name,
								kind,
								graph,
								tags,
								order,
								settings: entrySettings,
								bindings: effectiveBindings,
								defaults: effectiveDefaults,
								skill,
								bindingsFrom: bindings === undefined ? "local" : "package",
								defaultsFrom: defaults === undefined ? "local" : "package",
							});
							const stagedRow = {
								name,
								kind,
								action: "staged",
								bindings: effectiveBindings.length,
								bindingsFrom: bindings === undefined ? "local" : "package",
								defaults: Object.keys(effectiveDefaults).length,
								defaultsFrom: defaults === undefined ? "local" : "package",
							};
							if (skill !== null) stagedRow.skill = skill;
							report.workflows.push(stagedRow);
							/* R5-F2 semantics for a partially usable workflow: the entry is written with the
							   bindings that CAN be honoured, and every dropped binding gets its own skipped row
							   so the receipt says exactly which placeholder went missing and why. */
							for (const item of droppedBindings) {
								report.workflows.push({
									name,
									kind,
									action: "skipped",
									entry: `bindings[${item.index}]`,
									reason: `工作流 ${name} 的 bindings[${item.index}] 占位符 ${JSON.stringify(item.ph)} 既不在占位符词表里（面板下拉里能选的那些，TTS 另有 narrator_voice），也没有以 {{${item.ph}}} 出现在导入的图里，所以这条绑定没有写入（该工作流其余绑定照常生效）`,
								});
							}
						} catch (error) {
							if (!(error instanceof WorkflowValidationError) && !(error instanceof SettingsValidationError)) throw error;
							report.workflows.push({ name, action: "rejected", reason: error.message });
						}
					}
					for (const name of manifestRows.keys()) {
						if (graphsByName.has(name)) continue;
						report.workflows.push({
							name,
							action: "skipped",
							reason: "这个包里只有该工作流的元数据、没有 workflows/<名字>.json 图文件（旧 json 包带不动工作流，请导出 zip）",
						});
					}
				}
				/* R5-F2: entries the unpacker could not place (a workflow entry whose name is not a legal
				   workflow name, e.g. `workflows/sub/deep.json`) used to be dropped between the unpacker
				   and this report — a 200 that silently ignored part of the package. They are now rows
				   with action `skipped`, so `package.skipped` and the receipt both count them. */
				for (const item of archiveSkipped) {
					report.workflows.push({ name: null, entry: item.entry, action: "skipped", reason: item.reason });
				}

				const refused = report.settings.filter((row) => row.action === "rejected")
					.concat(report.skills.filter((row) => row.action === "rejected"))
					.concat(report.workflows.filter((row) => row.action === "rejected"));
				if (refused.length > 0) {
					// 有致命项 ⇒ 整包不落盘。这条分支必须在任何写动作之前，也不会部分落盘。
					sendJson(res, 400, {
						error: `导入被拒绝：${refused.length} 项不合格，未写入任何内容（逐项见 report）`,
						report,
					});
					return;
				}

				/* -- everything valid ⇒ write. -- */
				try {
					if (accepted.size > 0) {
						const patch = {};
						for (const [key, value] of accepted) patch[key] = value;
						settings.applyPatch(patch);
						for (const row of report.settings) if (row.action === "staged") row.action = "written";
					}
					const store = skillStoreOf(settings);
					for (const row of pending) {
						const written = store.putSkillFile(row.path, row.text);
						const staged = report.skills.find((item) => item.path === row.path && item.action === "staged");
						if (staged !== undefined) {
							staged.action = "written";
							staged.bytes = written.bytes;
						}
					}
					for (const row of pendingWorkflows) {
						/* store.save is the single writer for graphs: it re-validates, derives
						   rewriteBypass / multiImageInput from the graph itself, and moves the entry
						   cleanly when the kind changed — no second graph-writing path lives here.
						   R5-F1: bindings/defaults are passed explicitly (validated above), so a same-named
						   import writes the package's values instead of store.save defaulting them to []/{}. */
						/* 1.0.3 待①: 导入是离线动作 —— 这里只【认链】不【换链】：identifyChainOffline 纯函数认出图是
						   哪一套蒙版处理链，写身份 stamp（identified:true, applied:false）+ 补链标签，与节点可用性无关
						   （不发网络、不判缺）。只有 edit/inpaint/outpaint 这三类能换链（与保存路径同口径）。节点可用性
						   留给点换链按钮那条路（POST /workflows/inpaint-chain）自己 probe，缺则中文拒绝。 */
						const local = store.get(row.name);
						const ident = ["edit", "inpaint", "outpaint"].includes(row.kind)
							? identifyChainOffline(row.graph, { previous: local?.inpaintChain, tags: row.tags ?? local?.tags ?? [] })
							: null;
						const chainIdentified = ident !== null && ident.identified === true;
						const saved = store.save({
							name: row.name,
							kind: row.kind,
							graph: row.graph,
							bindings: row.bindings,
							defaults: row.defaults,
							tags: chainIdentified && ident.problems.length === 0 ? ident.tags : row.tags,
							order: row.order,
							settings: row.settings,
							...(chainIdentified && ident.chain !== null ? { inpaintChain: ident.chain } : {}),
						});
						/* R5-F1c: the skill binding is a metadata-only write (the file itself landed in the
						   skill loop above), and updateMeta is the store's documented owner for it. */
						if (row.skill !== null) store.updateMeta(row.name, { skill: row.skill });
						const staged = report.workflows.find((item) => item.name === row.name && item.action === "staged");
						if (staged !== undefined) {
							staged.action = "written";
							staged.file = saved.file;
							/* 回执逐条点名认出的链与「未判定节点可用性」：导入只 stamp 不换，applied 恒 false。 */
							if (chainIdentified) {
								staged.chain = ident.variant;
								staged.identified = true;
								staged.applied = false;
								staged.note = "未判定节点可用性";
							}
						}
					}
				} catch (error) {
					sendJson(res, 500, {
						error: `导入写入失败：${error instanceof Error ? error.message : String(error)}`,
						report,
					});
					return;
				}
				sendJson(res, 200, {
					ok: true,
					written: {
						settings: report.settings.filter((row) => row.action === "written").length,
						skills: report.skills.filter((row) => row.action === "written").length,
						workflows: report.workflows.filter((row) => row.action === "written").length,
					},
					package: {
						format: body.isZip ? "zip" : "json",
						entries: body.isZip ? archiveEntryCount : null,
						workflows: report.workflows.filter((row) => row.action === "written").length,
						skipped: report.workflows.filter((row) => row.action === "skipped").length,
					},
					report,
				});
			},
		}),
	);

	/* 0.8.0 behaviour, kept exactly as it was (0.8.1 only moved the registration into
	   guardedRegister). The registration ORDER inside this function matters to an existing test:
	   verify-rebuilt-taskc-settings.mjs:341 captures the ONE route this function registers and then
	   drives it — so `${ROUTE_BASE}/settings` stays the LAST registration here, and the two new
	   package routes go above it. */
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/settings`,
			handler: async (req, res) => {
				const method = req.method;
				if (method === "GET") {
					/* 1.0.0 清理轮（收 0.9.6 #7 的面板那一半）：数据面（住在哪个目录、退路里有没有没收编的残留、
					   迁移标记是不是旧格式、主目录是不是建不起来）此前只在激活日志里念一次，面板读不到 ⇒ 用户与
					   排查的人都看不见。判据与摊平都在 lib/data-dir.js 的 dataDirStatus（经 index.js 的 dataDirSurface
					   注入进来），路由这一侧只搬运不重拼。没给依赖注入 ⇒ 【不挂这一枚】，既有载荷一字不变
					   （离线套件与老调用方的形状钉因此不受影响）。 */
					const envelope = settings.view(config);
					const dataPlane = typeof deps.dataDirSurfaceOf === "function" ? deps.dataDirSurfaceOf() : null;
					res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
					res.end(JSON.stringify(dataPlane ? { ...envelope, dataDir: dataPlane } : envelope));
					return;
				}
				if (method !== "POST") {
					res.writeHead(405, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "method not allowed" }));
					return;
				}
				const parsed = await readJsonBody(req, res);
				if (parsed === null) return;
				try {
					settings.applyPatch(settings.parsePatch(parsed));
				} catch (error) {
					if (error instanceof SettingsValidationError) sendError(res, 400, error.message);
					else sendError(res, 500, error instanceof Error ? error.message : String(error));
					return;
				}
				sendJson(res, 200, settings.view(config));
			},
		}),
	);
}
