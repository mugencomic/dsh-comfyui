import { join } from "node:path";
import { MAX_GRAPH_BODY_BYTES, ROUTE_BASE, guardedRegister, readJsonBody, sendError, sendJson } from "../http.js";
import {
	MAX_SKILL_BODY_BYTES,
	NAME_RE,
	ORDER_STEP,
	PARAM_OPTIONS,
	UPSCALE_MAX,
	UPSCALE_MIN,
	WORKFLOW_KINDS,
	WorkflowValidationError,
	autoBind,
	checkBindings,
	detectRewriteChain,
	extractPlaceholders,
	findCandidates,
	isApiGraph,
	mainImageSizeEntryFields,
	opaqueNodesOf,
	orderEntries,
	rewriteBypassEntryFields,
	rewriteSavePaths,
} from "../workflows.js";
import { detectTwoPass, twoPassBadges } from "../twopass.js";
import { detectFamily } from "../families.js";
import { deriveSlots } from "../slots.js";
/* SPEC per-workflow megapixel / 重抽数 (0.6.0 需求⑦): the validator and the resolver both come
   from lib/settings.js — the panel row, comfy_inspect, the catalogue and the run time therefore
   answer a settings question with ONE rule set. SettingsValidationError is a route-level 400, just
   like WorkflowValidationError (an out-of-range number is refused, never quietly clamped). */
import { SettingsValidationError, effectiveEntrySettings } from "../settings.js";

/* Workflow-tab routes: GET /comfyui/workflows, /analyze, /save, /delete, /graph,
   plus the tags/order/rename/skill routes of SPEC-workflow-tags.md (§2, §2a, §4). */

/**
 * SPEC-video-twopass.md §6: the panel badges an entry from its own graph — the same rule the
 * runtime applies (`detectTwoPass`), so a badge and the actual run can never disagree. Badges
 * come from t16's `twoPassBadges` (["二采"] / ["二采","latent保存"]). Defensive: an entry whose
 * graph cannot be read just reports the negative pair instead of breaking the list.
 */
export function twoPassEntryFields(graph) {
	try {
		const info = detectTwoPass(graph);
		return { twoPass: info.twoPass === true, latentReserve: info.latentReserve === true, badges: twoPassBadges(info) };
	} catch {
		return { twoPass: false, latentReserve: false, badges: [] };
	}
}

/**
 * F-04 (t10 repair): /workflows/save used to store `defaults` verbatim, so an out-of-range
 * `defaults.upscale` (the panel's own number input used to accept a hand-typed 99 or 0) landed in
 * the store and only blew up at run time — lib/workflows.js:618 throws
 * `upscale must be a number 1–4 (got …)` AFTER a generation was already wasted. Reject it at the
 * door with the same yardstick the run time uses (UPSCALE_MIN / UPSCALE_MAX from lib/workflows.js:88-89,
 * the same pair PARAM_OPTIONS.upscale publishes), naming the key and the range in the 400 body.
 * Number() coercion mirrors lib/workflows.js:617 so the door and the run time can never disagree
 * about what counts as a number.
 * Other defaults keys (steps / cfg / duration …) are deliberately NOT policed here: their legal
 * domain belongs to the specific node, and the plugin's opt-in step limits are a separate
 * tool-boundary concern (tests/verify-rebuilt-a-limits.mjs §10 pins that they do not touch defaults).
 */
const DEFAULTS_RANGE_KEYS = { upscale: [UPSCALE_MIN, UPSCALE_MAX] };

export function assertStorableDefaults(defaults) {
	if (defaults === undefined || defaults === null) return;
	if (typeof defaults !== "object" || Array.isArray(defaults)) throw new WorkflowValidationError('defaults must be a JSON object like {"steps": 25}');
	for (const [key, [min, max]] of Object.entries(DEFAULTS_RANGE_KEYS)) {
		const value = defaults[key];
		if (value === undefined) continue;
		const number = Number(value);
		if (!Number.isFinite(number) || number < min || number > max) {
			throw new WorkflowValidationError(`defaults.${key} must be a number ${min}–${max} (got ${JSON.stringify(value)})`);
		}
	}
}

/** GET-row shape for a stored entry (also the save / meta reply). */
export function storeRow(wfStore, meta, config, settingsStore = null) {
	// `config` feeds settingsEffective below (the global half of the answer); the yaml tier is gone.
	const graph = wfStore.graphOf(meta.name);
	// t1 (requirement 12 root cause): the panel used to guess what an entry can
	// take from `placeholders` alone, which is empty for every store graph that
	// binds widgets directly (krea2-t2i, minimax-h3-video, qwen21-edit4slot) —
	// so the aspectRatio control stayed enabled and the value vanished. `slots`
	// is the union of both surfaces in authoring order and `family` picks the
	// glass card; both are computed here so no consumer re-derives them.
	const slots = deriveSlots(graph, meta.bindings);
	/* SPEC 0.6.2 (t30) 改写链旁路: `rewriteBypass` is the metadata the editor needs (null = this entry
	   has no rewrite chain, i.e. 0.6.1 behaviour byte-for-byte). The row answers from the GRAPH — the
	   same input the run time decides from — so the panel can never be shown a chain the run will not
	   cut: an entry stored before 0.6.2 carries no stamped record, and its row would otherwise keep
	   offering a dead knob until the user re-saved it. The bindings are filtered here because a prompt
	   binding written under the 0.6.1 rules points at the chain's ROOT string (R18's back-trace
	   binding): that node is deleted when the run submits, so leaving the knob lit would promise the
	   user a control that silently stops existing at run time. The run time re-hangs `prompt` on the
	   plugin's own injected node, whose id is not in the stored graph. */
	const bypass = rewriteBypassEntryFields(graph).rewriteBypass;
	const bypassCut = new Set(bypass?.chain ?? []);
	return {
		name: meta.name,
		kind: meta.kind,
		source: "store",
		family: detectFamily({ name: meta.name, kind: meta.kind, graph }),
		slots,
		defaults: meta.defaults,
		bindings: bypassCut.size === 0 ? meta.bindings : meta.bindings.filter((binding) => !bypassCut.has(String(binding?.node ?? ""))),
		rewriteBypass: bypass,
		placeholders: graph === null ? [] : extractPlaceholders(graph),
		updatedAt: meta.updatedAt,
		// SPEC-workflow-tags.md §1: the panel edits these three in place
		tags: meta.tags,
		order: meta.order,
		skill: meta.skill,
		/* SPEC per-workflow megapixel / 重抽数 (0.6.0 需求⑦) — the two answers C3 renders side by side:
		   `settingsRaw` is verbatimly what the entry stores (null = the key is absent = follow the
		   global settings, which is how every 0.5.0 entry behaves), and `settingsEffective` is the
		   resolved {mp, count, source} for THIS entry's kind — the very precedence the run time applies
		   (tool arg > entry > global, video count pinned at 1), so the panel can never show a number
		   the generation will not use. `defaults` keeps its 0.5.0 meaning (per-entry NODE defaults);
		   these two are a different thing and the names say so. `settingsStore` is optional so the
		   existing three-argument callers and tests keep working and simply get the global half from
		   the raw config values.
		   R2 C3-B (t16): a kind with no megapixel figure answers `mp: null` (lib/settings.js
		   kindTakesEntryMp — outpaint sizes off the base image, tts has no pixels), and it does so even
		   when that entry stores an mp: `settingsRaw` stays a faithful read-back of the stored key while
		   `settingsEffective.mp` says "not applicable". That null IS the field the edit page hides its mp
		   control behind; the panel must not re-derive applicability from the kind on its own. */
		settingsRaw: meta.settings ?? null,
		settingsEffective: effectiveEntrySettings(settingsStore, config ?? {}, meta),
		...twoPassEntryFields(graph),
		/* T3 (0.6.0): 「基于主图尺寸」 rides the same graph read — the panel row, comfy_inspect and the
		   model catalogue all answer from mainImageSizeOf, so a size-controllable entry can never be
		   marked in one surface and not another. `mainImageSized` is always present (a consumer branches
		   on a boolean, never on prose); the Chinese note only when true. */
		...mainImageSizeEntryFields(graph),
	};
}


/**
 * Register the five /comfyui/workflows* routes. Each register() call is wrapped in a
 * thunk inside ctx.effect — register() returns a disposer, so handing it over bare
 * would revoke the route immediately (see the note in the progress-routes block).
 *
 * `settings` (0.6.0 需求⑦) is the settings store, so every row this API answers can carry the
 * entry's effective megapixel / 重抽数 next to its raw override. It is optional only so a bare
 * store (tests, partial wiring) still serves rows — the global half then comes from `config`.
 */
export function registerWorkflowRoutes(ctx, webServer, config, wfStore, settings = null) {
	const kindOrError = (value) => (WORKFLOW_KINDS.includes(value) ? value : null);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows`,
			handler: async (req, res) => {
				if (req.method !== "GET") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const entries = [];
				for (const meta of wfStore.list()) {
					entries.push(storeRow(wfStore, meta, config, settings));
				}
				sendJson(res, 200, { entries: orderEntries(entries) });
			},
		}),
	);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/analyze`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res, MAX_GRAPH_BODY_BYTES);
				if (parsed === null) return;
				const kind = kindOrError(parsed?.kind);
				if (kind === null) {
					sendError(res, 400, `kind must be one of ${WORKFLOW_KINDS.join(" | ")}`);
					return;
				}
				let graph = parsed.graph;
				if (typeof graph === "string") {
					try {
						graph = JSON.parse(graph);
					} catch (error) {
						sendError(res, 400, `graph is not valid JSON: ${error instanceof Error ? error.message : error}`);
						return;
					}
				}
				if (!isApiGraph(graph)) {
					sendError(res, 400, "graph must be a ComfyUI API-format object — export it with ComfyUI's \"Save (API format)\", and give every node an inputs object. A node may omit class_type: that is how ComfyUI exports a custom node this install does not have, and the plugin keeps it and refuses to run it. An empty graph ({}) is not a workflow.");
					return;
				}
				// §3 (SPEC-assets.md): report what loading this graph through the plugin would
				// rewrite, so the panel can show it before the user commits to storing it.
				const rewrites = config.rewriteSavePath === false ? [] : rewriteSavePaths(structuredClone(graph)).rewrites;
				// t29: the ids of the nodes ComfyUI exported without class_type (custom nodes this
				// install is missing). Importing is allowed on purpose — the user can open the entry and
				// delete or fix them — but the answer says out loud which nodes will never run, so a
				// future panel pass can flag them instead of leaving it to devtools.
				const opaqueNodes = opaqueNodesOf(graph);
				// SPEC 0.6.2 (t30): the analysis route also answers the bypass question for a graph that
				// is still being edited (not yet stored), so the panel can say 「这条改写链会在运行时被
				// 旁路」 before the user commits. findCandidates / autoBind above already act on the same
				// detection, so the candidate list and this field can never disagree about who owns
				// `prompt`. null = no chain, i.e. 0.6.1 behaviour byte-for-byte.
				const bypassInfo = detectRewriteChain(graph);
				// 0.2.1: the panel's preset controls (aspect ratio select, multiplier/step
				// number inputs) need the node's own value ranges — ship them with the analysis.
				sendJson(res, 200, { candidates: findCandidates(graph, kind), bindings: autoBind(graph, kind), rewrites, opaqueNodes, rewriteBypass: bypassInfo.detected ? bypassInfo : null, options: PARAM_OPTIONS });
			},
		}),
	);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/save`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res, MAX_GRAPH_BODY_BYTES);
				if (parsed === null) return;
				try {
					if (!isApiGraph(parsed.graph)) {
						throw new WorkflowValidationError("graph must be a ComfyUI API-format object — export it with ComfyUI's \"Save (API format)\", and give every node an inputs object. A node may omit class_type: that is how ComfyUI exports a custom node this install does not have, and the plugin keeps it and refuses to run it. An empty graph ({}) is not a workflow.");
					}
					// §3 (SPEC-assets.md): store the graph the plugin will actually run, i.e. with
					// its save prefix already redirected into the asset store (opt-out: profile
					// rewriteSavePath=false). The client's copy is left untouched.
					const graph = config.rewriteSavePath === false ? parsed.graph : rewriteSavePaths(structuredClone(parsed.graph)).graph;
					const violations = checkBindings(graph, parsed.bindings);
					if (violations.length > 0) throw new WorkflowValidationError(`bindings are not applicable to this graph: ${violations.join("; ")}`);
					assertStorableDefaults(parsed.defaults);
					// SPEC per-workflow megapixel / 重抽数 (0.6.0 需求⑦): an OMITTED `settings` keeps
					// whatever the entry already stores — re-saving a graph (the panel's save button)
					// must not silently reset an override the user set in the workflow editor. A
					// supplied value is validated by lib/settings.js and an invalid one answers 400
					// rather than being clamped; the store runs that check before it touches any file,
					// so a rejected save leaves the entry exactly as it was.
					const saved = wfStore.save({ name: parsed.name, kind: parsed.kind, graph, bindings: parsed.bindings ?? [], defaults: parsed.defaults ?? {}, settings: parsed.settings });
					sendJson(res, 200, storeRow(wfStore, saved, config, settings));
				} catch (error) {
					// both validators are client-correctable: a bad binding, a bad defaults range or an
					// out-of-window megapixel / 重抽数 all answer 400 with the offending value named.
					if (error instanceof WorkflowValidationError || error instanceof SettingsValidationError) sendError(res, 400, error.message);
					else sendError(res, 500, error instanceof Error ? error.message : String(error));
				}
			},
		}),
	);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/delete`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res);
				if (parsed === null) return;
				const name = parsed?.name;
				if (typeof name !== "string" || name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				if (!wfStore.remove(name)) {
					sendError(res, 404, `no stored workflow '${name}'`);
					return;
				}
				sendJson(res, 200, { deleted: name });
			},
		}),
	);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/graph`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res);
				if (parsed === null) return;
				const name = parsed?.name;
				if (typeof name !== "string" || name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				const stored = wfStore.get(name);
				if (stored !== null) {
					const graph = wfStore.graphOf(name);
					if (graph === null) {
						sendError(res, 404, `stored workflow '${name}' has no readable graph file (expected ${join(wfStore.dir, stored.file)})`);
						return;
					}
					// The panel opens this route when it edits one entry, so it gets the
					// same family/slots the list route publishes — one derivation, no
					// second place that can disagree about what an entry can take.
					sendJson(res, 200, {
						name: stored.name,
						kind: stored.kind,
						source: "store",
						family: detectFamily({ name: stored.name, kind: stored.kind, graph }),
						slots: deriveSlots(graph, stored.bindings),
						// SPEC per-workflow megapixel / 重抽数 (0.6.0 需求⑦): the editor opens THIS route
						// for one entry, so it gets the same two settings answers the list route publishes
						// (raw override + effective {mp,count,source}) instead of re-deriving them — the
						// checkbox can then show the stored state and the current number in one fetch.
						settingsRaw: stored.settings ?? null,
						settingsEffective: effectiveEntrySettings(settings, config ?? {}, stored),
						// SPEC 0.6.2 (t30): the editor route carries the same bypass answer the list route
						// publishes — derived from this graph, so the panel can grey out the chain's knobs
						// while the user is looking at this one entry (null = no rewrite chain).
						rewriteBypass: rewriteBypassEntryFields(graph).rewriteBypass,
						graph,
					});
					return;
				}
				sendError(res, 404, `no stored workflow named '${name}'`);
			},
		}),
	);

	/* ---- SPEC-workflow-tags.md §2: drag/reorder writes order = (index + 1) * 10 ---------- */
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/order`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res);
				if (parsed === null) return;
				const kind = kindOrError(parsed?.kind);
				if (kind === null) {
					sendError(res, 400, `kind must be one of ${WORKFLOW_KINDS.join(" | ")}`);
					return;
				}
				if (!Array.isArray(parsed?.names)) {
					sendError(res, 400, "names must be an array of workflow names");
					return;
				}
				const updated = [];
				const ignored = [];
				parsed.names.forEach((name, index) => {
					const meta = typeof name === "string" ? wfStore.get(name) : null;
					if (meta !== null && meta.kind === kind) {
						const next = wfStore.updateMeta(name, { order: (index + 1) * ORDER_STEP });
						if (next === null) ignored.push(name);
						else updated.push({ name, order: next.order });
						return;
					}
					if (typeof name !== "string" || meta === null || meta.kind !== kind) {
						// unknown name, or a stored entry of ANOTHER kind — never drag it into this kind page
						ignored.push(typeof name === "string" ? name : String(name));
						return;
					}
				});
				sendJson(res, 200, { kind, updated, ignored });
			},
		}),
	);

	/* ---- SPEC-workflow-tags.md §2a: rename (graph + skill follow) ----------------------- */
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/rename`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res); // §2a: the payload is tiny → MAX_BODY_BYTES
				if (parsed === null) return;
				const from = parsed?.from;
				const to = parsed?.to;
				if (typeof from !== "string" || from === "" || typeof to !== "string" || to === "") {
					sendError(res, 400, "from and to are required");
					return;
				}
				if (!NAME_RE.test(to)) {
					sendError(res, 400, `to must match ${NAME_RE} (letters/digits start, then letters/digits/._-, max 64)`);
					return;
				}
				try {
					const renamed = wfStore.renameEntry(from, to);
					if (renamed === null) {
						if (wfStore.get(to) !== null) sendError(res, 409, `workflow '${to}' already exists`);
						else sendError(res, 404, `no stored workflow '${from}'`);
						return;
					}
					sendJson(res, 200, renamed);
				} catch (error) {
					sendError(res, 500, error instanceof Error ? error.message : String(error));
				}
			},
		}),
	);

	/* ---- SPEC-workflow-tags.md §2a: tags / order without touching the graph ------------- */
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/meta`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res);
				if (parsed === null) return;
				const name = parsed?.name;
				if (typeof name !== "string" || name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				try {
					// SPEC per-workflow megapixel / 重抽数 (0.6.0 需求⑦): `settings` is the third
					// partial-patch field of this route — the body may carry tags / order / settings and
					// any field it omits keeps its stored value. `settings: null` clears the override
					// (the entry goes back to following the global settings); an out-of-window or
					// malformed one is refused by lib/settings.js and answers 400 naming the value, and
					// a `tts` entry can never acquire an override here at all.
					const meta = wfStore.updateMeta(name, { tags: parsed?.tags, order: parsed?.order, settings: parsed?.settings });
					if (meta === null) {
						sendError(res, 404, `no stored workflow '${name}'`);
						return;
					}
					sendJson(res, 200, storeRow(wfStore, meta, config, settings));
				} catch (error) {
					if (error instanceof WorkflowValidationError || error instanceof SettingsValidationError) sendError(res, 400, error.message);
					else sendError(res, 500, error instanceof Error ? error.message : String(error));
				}
			},
		}),
	);

	/* ---- SPEC-workflow-tags.md §4: prompt-skill file (GET / POST / POST delete) --------- */
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/skill`,
			handler: async (req, res) => {
				if (req.method === "GET") {
					const query = new URL(req.url ?? "", "http://localhost");
					const name = query.searchParams.get("name") ?? "";
					if (name === "") {
						sendError(res, 400, "name is required");
						return;
					}
					const skill = wfStore.getSkill(name);
					if (skill === null) {
						sendError(res, 404, `no skill for workflow '${name}'`);
						return;
					}
					// `content` is the assignment's field name, `text` the SPEC's — answer both
					sendJson(res, 200, { name: skill.name, kind: skill.kind, path: skill.path, text: skill.text, content: skill.text });
					return;
				}
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				// §4: a skill body can outgrow the graph cap, so it gets its own one
				const parsed = await readJsonBody(req, res, MAX_SKILL_BODY_BYTES);
				if (parsed === null) return;
				const name = parsed?.name;
				if (typeof name !== "string" || name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				const kind = parsed?.kind === undefined ? null : kindOrError(parsed.kind);
				if (parsed?.kind !== undefined && kind === null) {
					sendError(res, 400, `kind must be one of ${WORKFLOW_KINDS.join(" | ")}`);
					return;
				}
				const text = parsed?.text ?? parsed?.content;
				if (typeof text !== "string") {
					sendError(res, 400, "text must be a string");
					return;
				}
				try {
					const meta = wfStore.get(name);
					if (meta === null) {
						sendError(res, 404, `no stored workflow '${name}'`);
						return;
					}
					if (kind !== null && kind !== meta.kind) {
						sendError(res, 400, `工作流 "${name}" 是 kind=${meta.kind}，请求要 kind=${kind}`);
						return;
					}
					const written = wfStore.putSkill(name, text);
					if (written === null) {
						sendError(res, 404, `no stored workflow '${name}'`);
						return;
					}
					sendJson(res, 200, { name: written.name, kind: written.kind, path: written.path, bytes: written.bytes });
				} catch (error) {
					if (error instanceof WorkflowValidationError) sendError(res, 400, error.message);
					else sendError(res, 500, error instanceof Error ? error.message : String(error));
				}
			},
		}),
	);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/skill/delete`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res);
				if (parsed === null) return;
				const name = parsed?.name;
				if (typeof name !== "string" || name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				const { found, deleted } = wfStore.delSkill(name);
				if (!found) {
					sendError(res, 404, `no skill for workflow '${name}'`);
					return;
				}
				// §4 + the t6 contract: deleting twice is not an error, it just reports nothing left
				sendJson(res, 200, { deleted: name, removed: deleted });
			},
		}),
	);
}

/* ------------------------------------------------------------------ */
/* asset store routes (SPEC-assets.md §5)                              */
/* ------------------------------------------------------------------ */

