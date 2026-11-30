import { readFileSync } from "node:fs";
import { ORDER_STEP, WORKFLOW_KINDS, autoBind } from "./workflows.js";
import { resolveWorkflowFile } from "./pick.js";

/* 2026-11-18 user decision: the profile `workflows:` list in cordis.patch.yml was a dev-era
   escape hatch and normal plugin use must never require touching that file — the GUI store
   (store/index.json) is the single registry from now on. Every listed entry the store does not
   already hold is imported HERE, once, at plugin startup; the Config key itself then goes inert
   (kept in the schema only so an old profile still parses). Idempotent: migrated names are
   skipped on every later start, so the user can delete the YAML section whenever they like.
   Migrated entries inherit panel-top priority in YAML order ((kind-relative position + 1) *
   ORDER_STEP) so selection behavior does not change across the migration, and they get exactly
   the bindings the panel's 分析 button would have offered (same autoBind rules). */

/**
 * @param store a createWorkflowStore() instance
 * @param yamlEntries the (deprecated) Config.workflows list
 * @param cwd base dir for relative entry.file paths (resolveWorkflowFile semantics)
 * @returns one result row per list entry: { name, kind, status: migrated|exists|skipped|failed, ... }
 */
export function migrateYamlWorkflows(store, yamlEntries, cwd = process.cwd()) {
	const results = [];
	if (!Array.isArray(yamlEntries)) return results;
	const rank = new Map();
	for (const entry of yamlEntries) {
		const name = typeof entry?.name === "string" ? entry.name.trim() : "";
		if (name === "") {
			results.push({ name: "", kind: "", status: "skipped", reason: "nameless workflows[] entry" });
			continue;
		}
		if (store.get(name) !== null) {
			results.push({ name, kind: String(entry?.kind ?? "image"), status: "exists" });
			continue;
		}
		const kind = WORKFLOW_KINDS.includes(entry?.kind) ? entry.kind : "image";
		const position = rank.get(kind) ?? 0;
		rank.set(kind, position + 1);
		try {
			const source = typeof entry.json === "string" && entry.json !== "" ? entry.json : readFileSync(resolveWorkflowFile(entry.file ?? "", cwd), "utf8");
			const graph = JSON.parse(source);
			const bindings = autoBind(graph, kind);
			const saved = store.save({ name, kind, graph, bindings, defaults: entry.defaults ?? {}, order: (position + 1) * ORDER_STEP });
			results.push({ name, kind, status: "migrated", order: saved.order, bindings: bindings.length });
		} catch (error) {
			results.push({ name, kind, status: "failed", reason: error instanceof Error ? error.message : String(error) });
		}
	}
	return results;
}

/**
 * One-time conversion of the legacy kind-level zh switches (imagePassthroughZh … booleans in
 * settings.json) into entry-map rows, so the retired panel checkboxes keep working after the
 * entry-level redesign. Only fires while the entry map is still EMPTY and at least one legacy
 * flag is ON; seeds every store entry whose kind flag was on. Returns the seed map it wrote,
 * or null when nothing applied. Never throws — a failure only warns (panel entry checkboxes
 * remain the manual path).
 */
export function seedZhMapFromLegacy(settingsStore, storeEntries, log = console) {
	try {
		if (Object.keys(settingsStore.resolvePassthroughZhMap()).length > 0) return null;
		const legacy = settingsStore.resolvePassthroughZh();
		if (!Object.values(legacy).some((on) => on === true)) return null;
		const seed = {};
		for (const entry of storeEntries) {
			if (legacy[`${entry.kind}PassthroughZh`] === true) seed[entry.name] = true;
		}
		if (Object.keys(seed).length === 0) return null;
		settingsStore.applyPatch({ passthroughZh: seed });
		return seed;
	} catch (error) {
		log.warn(`dsh-comfyui: 中文透传旧开关换算失败（面板里逐条目勾选即可）: ${error instanceof Error ? error.message : error}`);
		return null;
	}
}
