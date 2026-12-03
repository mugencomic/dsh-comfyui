import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ROUTE_BASE, guardedRegister, readJsonBody, sendError, sendJson } from "../http.js";
import { SettingsValidationError, knownStoredSettingKeys, nonImportableSettingReason } from "../settings.js";
/* 0.8.6 需求③: the package carries skill FILES, so the workflow store is the second half of an
   export. Imported here rather than passed in from index.js because index.js is not a file this task
   may touch (see storeDirOf for why the directory is still provably the right one). The validators
   are imported for the same reason as the store: an import route that re-wrote its own path or text
   rules is a route that can drift from the one that reads those files back. */
import {
	MAX_SKILL_FILE_BYTES,
	createWorkflowStore,
	isUtf8PlainText,
	normalizeSkillText,
	sanitizeSkillPath,
} from "../workflows.js";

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
   site: index.js:560 runs createSettingsStore(BUNDLE_DIR) and index.js:563 runs
   createWorkflowStore(join(BUNDLE_DIR, "store")), and neither path takes an environment override.
   So <dirname(settings.filePath)>/store IS the store directory the skill files live in. */
let wfStoreCache = null;
let wfStoreDir = null;
function skillStoreOf(settings) {
	const dir = join(dirname(settings.filePath), "store");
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

export function registerSettingsRoutes(ctx, webServer, config, settings) {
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
				const store = skillStoreOf(settings);
				const skills = [];
				for (const row of store.listSkillFiles()) {
					const file = store.readSkillFile(row.path);
					if (file === null) continue;
					skills.push({ path: file.path, text: file.text });
				}
				sendJson(res, 200, {
					plugin: PLUGIN_NAME,
					schema: PACKAGE_SCHEMA,
					version: pluginVersion(),
					exportedAt: new Date().toISOString(),
					settings: settings.readStored(),
					skills,
				});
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
				const report = { settings: [], skills: [] };
				const pkg = await readJsonBody(req, res, MAX_IMPORT_BODY_BYTES);
				if (pkg === null || pkg === undefined) {
					// a broken or oversized body was answered by readJsonBody; a bare `null` body was not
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
				if (settingsField === null && skillsField === null) {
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
				if (skillsField !== null) {
					if (skillsField.value === null || !Array.isArray(skillsField.value)) {
						sendJson(res, 400, { error: `skills 字段必须是一个数组（[{path,text}]，${skillsField.key}）`, report });
						return;
					}
					const seen = new Set();
					let totalBytes = 0;
					for (let index = 0; index < skillsField.value.length; index += 1) {
						const row = skillsField.value[index];
						if (row === null || typeof row !== "object" || Array.isArray(row)) {
							report.skills.push({ path: null, action: "rejected", reason: `${skillsField.key}[${index}] 必须是一个 {path,text} 对象` });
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

				const refused = report.settings.filter((row) => row.action === "rejected")
					.concat(report.skills.filter((row) => row.action === "rejected"));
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
					res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
					res.end(JSON.stringify(settings.view(config)));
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
