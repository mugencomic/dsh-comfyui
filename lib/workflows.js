/**
 * dsh-comfyui — workflow store + candidate detection / auto-binding (SPEC-workflow-tabs.md).
 *
 * The client Tab panel uploads ComfyUI API-format graphs into a store that lives in the
 * plugin's DATA directory — 0.9.5 #19：不再是包目录里那一格（升级会把包目录整个换掉，放里面会丢）：
 *
 *   <数据目录>/store/index.json                    entry catalogue (lazy-read on every call)
 *   <数据目录>/store/workflows/<kind>/<name>.json  the graph object, pretty-printed
 *
 * 数据目录的真源是 lib/data-dir.js（resolveDataDir 的优先级：env DSH_COMFYUI_DATA_DIR →
 * 逃生口 DSH_COMFYUI_BUNDLE_DIR → 宿主 shellEnv 服务档 → env DSH_HOME → ~/.dsh，落点
 * <DSH_HOME>/plugin-data/@mugencomic/dsh-comfyui；建不起来才退到 <包>/data），store 根由 storeDirFor(dataDir)
 * 拼出。这个措辞跟 lib/routes/settings.js 的 store 归属口径一致（路由侧从 settings.filePath 反推同一个目录）。
 *
 * A stored entry shadows a profile-config (`yaml`) entry with the same name, which is
 * what lets the GUI edit a workflow without touching the user's yaml.
 *
 * A missing or corrupt index.json is treated as an empty store (console.warn, never a
 * throw), mirroring lib/settings.js: a bad hand-edit must not break the plugin.
 *
 * The candidate / auto-binding helpers are pure (no fs), so they can be unit-tested
 * against the bundled graphs without any store on disk.
 *
 * @module dsh-comfyui/lib/workflows
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
/* The TTS node class is one fact with one owner (lib/voices.js reads that same node's voice COMBO):
   R11's voice rule and findTtsSeedTarget below must be looking at the same node class the roster comes
   from, or a rename in one place would silently unbind the speaker picker. */
import { TTS_VOICE_INPUT, TTS_VOICE_NODE } from "./voices.js";
/* The per-entry megapixel / draw-count override (0.6.0 需求⑦) is validated in ONE place —
   lib/settings.js, right beside the global keys it overrides — so the store's write paths and
   the HTTP routes cannot drift into two different rule sets. lib/settings.js imports only
   node:fs, node:path and ./pixels.js, so this import cannot create an import cycle. */
import { normalizeEntrySettings, sanitizeEntrySettings } from "./settings.js";

/** Kinds a workflow entry can serve (one per comfy_* tool family). */
export const WORKFLOW_KINDS = ["image", "edit", "outpaint", "tts", "video"]; // SPEC-video-twopass.md §1

/** Entry name whitelist — also keeps the graph file path inside the store directory. */
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Placeholder (binding ph) names: the client offers a vocab plus free-form custom names. */
export const PH_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** ph names fed to the store by the tools (used for docs/validation only). */
export const PH_VOCAB = [
	"prompt",
	"negative",
	"seed",
	"width",
	"height",
	"steps",
	"cfg",
	"denoise",
	"left",
	"right",
	"top",
	"bottom",
	"text",
	"voice",
	"image_name",
	"image_name2",
	"image_name3",
	"image_name4",
	// 0.8.6 R6 (t16): a multi-image edit workflow can take up to 8 pictures; the last four
	// placeholders ride on the same ladder so the panel offers them instead of "custom".
	"image_name5",
	"image_name6",
	"image_name7",
	"image_name8",
	"image_subfolder",
	"megapixel",
	"multiple",
	// SPEC-video-twopass.md §1: comfy_video's duration slider and its reference uploads
	"duration",
	"video_name",
	"video_name2",
	"audio_name",
	"audio_name2",
	// 0.2.1: ResolutionSelector.aspect_ratio, the 二采 latent upscaler's scale multiplier,
	// and the first-pass step count (SplitSigmas.step).
	"aspect_ratio",
	"upscale",
	"stage1_steps",
	// 0.9.0 需求②（docs/0.9.0-recon.md C2）：全参数扩图落在外补画板/编码节点上的那批名字。
	// 孤海画板的输入名是中文（左/右/上/下、单位、最大输出长边），占位符必须还是拉丁名，
	// 所以这批 ph 靠 autoBind 的 outpaint 分支（R12b）按中文输入名绑上去，运行期再由
	// lib/outpaint.js 的 widget 直插兜住（两条路都指向同一个输入，不另开注入通道）。
	"pad_left",
	"pad_right",
	"pad_top",
	"pad_bottom",
	"pad_unit",
	"max_side",
	"canvas_width",
	"canvas_height",
	"latent_width",
	"latent_height",
	"source_scale",
	"mask_name",
];

/**
 * 0.2.1: the exact `aspect_ratio` COMBO values ComfyUI's ResolutionSelector ships with
 * (read back from /object_info). The enum strings include the human suffix, so they are
 * the only values safe to write into the node — `normalizeAspectRatio` accepts either
 * the full string or just the ratio token ("16:9") and returns one of these.
 */
export const ASPECT_RATIOS = [
	"1:1 (Square)",
	"2:3 (Portrait Photo)",
	"3:2 (Photo)",
	"3:4 (Portrait Standard)",
	"4:3 (Standard)",
	"9:16 (Portrait Widescreen)",
	"16:9 (Widescreen)",
	"21:9 (Ultrawide)",
];

/** 0.2.1: the 二采 multiplier node's own input range (MinimaxH3LatentUpscaler3D scale). */
export const UPSCALE_MIN = 1;
export const UPSCALE_MAX = 4;

/** Editor presets the /analyze route hands the panel (ph → widget description). */
export const PARAM_OPTIONS = {
	aspect_ratio: { options: ASPECT_RATIOS },
	upscale: { min: UPSCALE_MIN, max: UPSCALE_MAX, step: 0.05, presets: [1.25, 1.5, 1.75, 2] },
	stage1_steps: { min: 0, max: 10000, step: 1, integer: true },
};

/** `16:9` / `16:9 (Widescreen)` / `16:9 (widescreen)` → the canonical enum string; else null. */
export function normalizeAspectRatio(value) {
	if (typeof value !== "string") return null;
	const text = value.trim();
	if (text === "") return null;
	for (const option of ASPECT_RATIOS) if (option.toLowerCase() === text.toLowerCase()) return option;
	const token = /^\d+:\d+/.exec(text);
	if (token === null) return null;
	for (const option of ASPECT_RATIOS) if (option.toLowerCase().startsWith(`${token[0].toLowerCase()} `)) return option;
	return null;
}

/** Body cap for the workflow routes (a graph is a few hundred KB of JSON). */
export const MAX_GRAPH_BODY_BYTES = 1024 * 1024;

/** SPEC-workflow-tags.md §4: a skill md may be far bigger than a settings payload, so the
 *  skill routes carry their own JSON body cap (escaping leaves headroom over the md cap). */
export const MAX_SKILL_BODY_BYTES = 512 * 1024;

/** SPEC-workflow-tags.md §4: hard size limit of one skill file, in bytes. */
export const MAX_SKILL_FILE_BYTES = 262_144;

/** SPEC-workflow-tags.md §1: tag limits (each tag is trimmed before it is measured). */
export const TAG_MAX_COUNT = 8;
export const TAG_MIN_LEN = 1;
export const TAG_MAX_LEN = 32;

/** SPEC-workflow-tags.md §2: an entry the panel never moved sorts as `1000 + 插入序`, which is
 *  also the implicit order of a yaml entry (`1000 + 它在 workflows: 里的下标`). */
export const DEFAULT_ORDER_BASE = 1000;

/** SPEC-workflow-tags.md §2: the order route writes `(index + 1) * ORDER_STEP`. */
export const ORDER_STEP = 10;

/** Which tool a kind serves — the skill reminders name it so the model connects the two.
 *  These values are printed STRAIGHT to the model in three sections (workflowSkillsSection's
 *  `- <tool>（kind=…）` line, the catalogue's `- <tool> (kind=…):` header, and the zh section's
 *  `PASSTHROUGH(entry "…" via <tool>)` line), so every value must be a tool that actually exists
 *  in the host's list. tts used to read `comfy_tts`, a tool deleted in 0.5.0 (m02190) in favour of
 *  the read-only `comfy_tts_form` — the model was told to call a name that no longer resolves,
 *  while comfy_inspect's visibility clause promises the tts kind unlocks `comfy_tts_form`
 *  (0.9.0 tool-description review, defect 7). Pinned by tests/verify-rebuilt-taskc-index.mjs. */
export const KIND_TOOL_NAME = { image: "comfy_generate", edit: "comfy_edit", outpaint: "comfy_outpaint", tts: "comfy_tts_form", video: "comfy_video" };

/** Request/graph rejected — the route layer turns this into a 400 JSON error. */
export class WorkflowValidationError extends Error {}

/* ------------------------------------------------------------------ */
/* graph shape helpers (pure)                                          */
/* ------------------------------------------------------------------ */

/**
 * ComfyUI "Save (API format)" shape: `{ "<node id>": { class_type, inputs } , ... }`.
 *
 * t29 (0.6.2): `class_type` is OPTIONAL at this gate. When the exporting ComfyUI is missing a
 * custom-node package it still exports those nodes — as `{ inputs, _meta: { title: "" } }` with NO
 * `class_type` at all — and a strict check here refused the WHOLE graph: the user could not import,
 * store, or even open the file in the editor to delete the offending node. A node now counts as
 * well-formed when it is a plain object carrying a plain-object `inputs`. What still fails: a node
 * that is null / an array / has no `inputs` object, and an empty graph (`{}` is not a workflow, it
 * is a file with nothing to run — the panel used to accept it and then show a blank entry).
 *
 * This relaxes SHAPE only. `class_type` is what identifies a node to ComfyUI, so every consumer
 * that needs that identity goes through `opaqueNodesOf` / `isOpaqueNode` below, and the runtime
 * refuses to submit a graph that still contains one.
 */
export function isApiGraph(obj) {
	if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return false;
	const nodes = Object.values(obj);
	if (nodes.length === 0) return false;
	for (const value of nodes) {
		if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
		const inputs = value.inputs;
		if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) return false;
	}
	return true;
}

/**
 * A node that exists but carries no usable `class_type` — the exported form of a node whose
 * custom-node package is NOT installed on this ComfyUI (ComfyUI drops the class and leaves an empty
 * title). It cannot be instantiated, so nothing may bind to it, list it, size-plan through it, or
 * send it to the server. A malformed node (null / array) answers true on purpose: it is equally
 * unsendable, and the callers below then refuse it loudly instead of shipping garbage.
 */
export function isOpaqueNode(node) {
	if (node === null || typeof node !== "object" || Array.isArray(node)) return true;
	return typeof node.class_type !== "string" || node.class_type === "";
}

/** The ids of every opaque node in `graph`, in panel order (numeric ids numerically). Empty = clean. */
export function opaqueNodesOf(graph) {
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return [];
	const ids = [];
	for (const [id, node] of Object.entries(graph)) {
		if (isOpaqueNode(node)) ids.push(id);
	}
	return ids.sort(compareNodeIds);
}

/**
 * The per-member view `extractPlaceholders` needs: a graph's node members, or `null` when `obj` is
 * not shaped like an API graph (a bare JSON string, a pick-file body, any other JSON document) and
 * the whole-document walk has to stay. Requires EVERY member to be an object with an object
 * `inputs`, so a mixed object never takes the graph branch.
 */
function apiGraphMembers(obj) {
	if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return null;
	const members = Object.entries(obj);
	for (const [, node] of members) {
		if (node === null || typeof node !== "object" || Array.isArray(node)) return null;
		const inputs = node.inputs;
		if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) return null;
	}
	return members;
}

/**
 * Every `{{name}}` string in the object graph, deduped, in discovery order.
 * t29: when the value IS an API graph, an opaque node's own values are skipped — a placeholder an
 * author typed into a node that cannot run is inert, and listing it would promise a slot that does
 * nothing (and the runtime drops that node before submission anyway). A non-graph value keeps the
 * old whole-document walk byte for byte.
 */
export function extractPlaceholders(obj) {
	const found = /* @__PURE__ */ new Set();
	const walk = (node) => {
		if (Array.isArray(node)) {
			for (const item of node) walk(item);
			return;
		}
		if (node !== null && typeof node === "object") {
			for (const value of Object.values(node)) walk(value);
			return;
		}
		if (typeof node === "string") {
			for (const match of node.matchAll(/\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g)) found.add(match[1]);
		}
	};
	const members = apiGraphMembers(obj);
	if (members === null) {
		walk(obj);
		return [...found];
	}
	for (const [, node] of members) {
		if (isOpaqueNode(node)) continue;
		walk(node);
	}
	return [...found];
}

/** `node._meta?.title ?? node.title ?? ""` — the label ComfyUI shows on the canvas. */
function titleOf(node) {
	const meta = node?._meta;
	const raw = (meta !== null && typeof meta === "object" ? meta.title : undefined) ?? node?.title;
	return typeof raw === "string" ? raw : "";
}

/** An input holding `[nodeId, outputIndex]` is wired to another node: never touch it. */
function isLink(value) {
	return Array.isArray(value);
}

/** A candidate input must be an unwired scalar. */
function isScalar(value) {
	const t = typeof value;
	return t === "string" || t === "number" || t === "boolean";
}

/** Whole-field `"{{ph}}"` string → that placeholder name, else null. */
function wholeFieldPlaceholder(value) {
	if (typeof value !== "string") return null;
	const match = value.match(/^\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}$/);
	return match === null ? null : match[1];
}

/** `#459:458`-style ids sort naturally: (459, 458) < (460, 1). */
function nodeIdSortKey(id) {
	const parts = String(id)
		.split(/\D+/)
		.filter((part) => part !== "")
		.map((part) => Number(part));
	return parts.length === 0 ? [Number.MAX_SAFE_INTEGER] : parts;
}

function compareNodeIds(a, b) {
	const ka = nodeIdSortKey(a);
	const kb = nodeIdSortKey(b);
	for (let i = 0; i < Math.max(ka.length, kb.length); i += 1) {
		const va = ka[i] ?? -1;
		const vb = kb[i] ?? -1;
		if (va !== vb) return va - vb;
	}
	return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

/** Trailing digits of a title ("Image 3" → 3); absent → 0 so id ordering decides. */
function trailingTitleNumber(title) {
	const match = String(title).match(/(\d+)\s*$/);
	return match === null ? 0 : Number(match[1]);
}

/* ------------------------------------------------------------------ */
/* prompt rewrite-chain bypass (0.6.2 需求⑧ / t30)                     */
/* ------------------------------------------------------------------ */

/**
 * The site's own MiniMax-H3 / MOSS exports do not send the user's text to the model: they send
 * the output of a rewriting pipeline (PrimitiveStringMultiline or a StringReplace template →
 * optionally a ComfySwitchNode → a QwenVL-backed TextGenerateV2 → JsonExtractString → PreviewAny
 * → the conditioning node's `prompt`). The user's text reaches the model only after a vision
 * language model rewrote it, and the export ships no off-switch. The ruling for 0.6.2 is 总是旁路:
 * the plugin does not evaluate ComfySwitchNode / PrimitiveBoolean and does not bet on which branch
 * is live — it hangs its OWN PrimitiveStringMultiline holding `{{prompt}}` on the model's prompt
 * input and cuts everything the old wire carried.
 *
 * What is NOT bypassed, on purpose: a chain that already contains a whole-field `{{…}}` string.
 * workflows/qwen2.1-t2i.json and workflows/qwen-image-edit-multi.json feed the caller's prompt
 * INTO that pipeline deliberately (auto-bind R2 exists for exactly that shape), so cutting it
 * would delete the feature those two examples exist to offer. That one test is also what keeps the
 * six shipped graphs detected=false.
 */
export const REWRITE_BYPASS_INJECT_ID = "dsh_prompt";
export const REWRITE_BYPASS_INJECT_CLASS = "PrimitiveStringMultiline";
/** What the injected node holds — the ph the run fills with the caller's prompt. */
export const REWRITE_BYPASS_INJECT_VALUE = "{{prompt}}";
/** Its `_meta.title`, shown verbatim in the editor row so the fake id is never a mystery. */
export const REWRITE_BYPASS_INJECT_TITLE = "dsh-comfyui 提示词（运行时旁路）";
export const REWRITE_BYPASS_MARK = " [含改写链，运行时旁路]";
export const REWRITE_BYPASS_NOTE =
	"含改写链，运行时旁路：这个工作流先把提示词交给一个改写管线（TextGenerate / StringReplace / ComfySwitchNode 之类），插件在运行时把那条链剪掉，把你的提示词直接写进生成节点。";
/* Class-anchored on purpose: these input names (`text`, `string`, `on_true`) belong to half of
 * ComfyUI, and moss t2i's #18:24 ComfySwitchNode switches between two UNETLoaders — an input-name
 * test would read that as a prompt chain and cut the model selection. */
const REWRITE_CLASS_RE = /^(TextGenerate|ComfySwitchNode|StringReplace|JsonExtractString|PreviewAny)/i;
/* Which model inputs count as 「要旁路的提示词输入」. Never `negative`: moss edit #36 encodes the
 * negative literally and that is not what the user is complaining about. */
const BYPASS_TARGET_NAME_RE = /^(prompt|positive|text|string)$/i;
/* MOSS-style encoders keep the authored prompt inside the node itself: same fix (the caller's text
 * replaces it), but there is no upstream chain to cut. `TextEncodeQwenImage21` in
 * workflows/qwen-image-edit-4slot.json is such a node — and its prompt is a LINK from an
 * `easy positive` string node, so the link test below already leaves that example alone. */
const SELF_ENCODE_CLASS_RE = /^TextEncode/i;
const IMAGEISH_INPUT_RE = /^(?:images?|image\d+|images[._][a-z0-9_]+)$/i;
const POSITIVE_FEED_RE = /^(positive|positive_cond|cond_positive)$/i;
/* A preview that only ever displayed a chain value dies with the chain; a real consumer keeps it. */
const DISPLAY_ONLY_CLASS_RE = /^Preview/i;
const CUT_GUARD_MAX_ROUNDS = 50;

function objectInputs(node) {
	const inputs = node?.inputs;
	if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) return null;
	return inputs;
}

function classTypeOf(graph, id) {
	const klass = graph?.[id]?.class_type;
	return typeof klass === "string" ? klass : "";
}

function readsFromId(inputs, id) {
	for (const value of Object.values(inputs)) {
		if (Array.isArray(value) && value.length >= 1 && String(value[0]) === String(id)) return true;
	}
	return false;
}

/** Same, for a SET of ids (a Preview consumer of anything already cut). */
function readsFromAnyId(inputs, ids) {
	for (const value of Object.values(inputs)) {
		if (Array.isArray(value) && value.length >= 1 && ids.has(String(value[0]))) return true;
	}
	return false;
}

/**
 * Node ids a deliverable sink needs (producer closure over input links). `exceptLinks`
 * pretends the named `node.input` wires are already gone — that is how the bypass asks
 * 「剪掉这条链之后，哪些节点还有用」 before it has actually cut anything.
 * Shared with lib/runtime.js's opaque-node pass so both agree on 「交付所需」.
 */
export function deliveryRequiredNodeIds(graph, exceptLinks = []) {
	const needed = /* @__PURE__ */ new Set();
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return needed;
	/* Compared as pairs rather than joined keys: node ids may contain anything ComfyUI writes
	   ("23:5"), and no separator is safe to assume — these lists are one or two entries long. */
	const excepted = (nodeId, input) => (exceptLinks ?? []).some((link) => String(link?.node) === String(nodeId) && String(link?.input) === String(input));
	const queue = [];
	for (const [id, node] of Object.entries(graph)) {
		if (!isDeliverySinkNode(node)) continue;
		needed.add(id);
		queue.push(id);
	}
	while (queue.length > 0) {
		const id = queue.shift();
		const inputs = objectInputs(graph[id]);
		if (inputs === null) continue;
		for (const [input, value] of Object.entries(inputs)) {
			if (!Array.isArray(value) || value.length < 1) continue;
			if (excepted(id, input)) continue; // the wire the bypass is about to re-hang
			const producer = String(value[0]);
			if (needed.has(producer) || !Object.hasOwn(graph, producer)) continue; // dangling author link
			needed.add(producer);
			queue.push(producer);
		}
	}
	return needed;
}

/** Upstream closure of one node over input links (cycle-guarded).
 *  0.9.0：export —— lib/outpaint.js 的剪链要用同一个闭包+guard 口径（recon B4/B5），
 *  两条剪链路径（改写链 / 外补链）对「哪些节点还有用」的判断必须一字不差。 */
export function upstreamClosure(graph, startId) {
	const seen = /* @__PURE__ */ new Set([String(startId)]);
	const queue = [String(startId)];
	while (queue.length > 0) {
		const inputs = objectInputs(graph[queue.shift()]);
		if (inputs === null) continue;
		for (const value of Object.values(inputs)) {
			if (!Array.isArray(value) || value.length < 1) continue;
			const producer = String(value[0]);
			if (seen.has(producer) || !Object.hasOwn(graph, producer)) continue;
			seen.add(producer);
			queue.push(producer);
		}
	}
	return seen;
}

/** Already user-driven? A chain holding a whole-field `{{ph}}` is the plugin's own PE shape. */
function closureCarriesPlaceholder(graph, closure) {
	for (const id of closure) {
		const inputs = objectInputs(graph[id]);
		if (inputs === null) continue;
		for (const value of Object.values(inputs)) {
			if (typeof value === "string" && wholeFieldPlaceholder(value) !== null) return true;
		}
	}
	return false;
}

/** The node's output lands in somebody's `positive` input (the moss edit self-encode test). */
function feedsPositiveInput(graph, id) {
	for (const node of Object.values(graph)) {
		const inputs = objectInputs(node);
		if (inputs === null) continue;
		for (const [input, value] of Object.entries(inputs)) {
			if (!POSITIVE_FEED_RE.test(input)) continue;
			if (Array.isArray(value) && String(value[0]) === String(id)) return true;
		}
	}
	return false;
}

/**
 * Which members of an upstream closure actually get cut. Two guards, applied to a fixpoint:
 *  - a sink is never cut, and neither is a node a NON-preview consumer outside the cut reads
 *    (moss t2i's shared CLIPLoader, minimax edit's ResizeImageMaskNode chain feeding the
 *    conditioning's image slots — the picture plumbing stays, only the text pipeline dies);
 *  - a Preview* node whose only source is inside the cut dies with it (超屌's #226 was showing
 *    the rewritten text: leaving it would leave a wire pointing at a deleted node).
 *  0.9.0：export —— 外补链的剪链（lib/outpaint.js）复用这同一套 guard，两条路径不得各判各的。
 */
export function cutSetFromClosure(graph, closure, exceptLinks) {
	const required = deliveryRequiredNodeIds(graph, exceptLinks);
	/* The wire being re-hung must not protect its own producer: the target conditioning node is
	   precisely the non-preview consumer of the chain head (#32.prompt ← #37 PreviewAny), and
	   counting it would keep the whole chain alive. */
	const excepted = (nodeId, input) => (exceptLinks ?? []).some((link) => String(link?.node) === String(nodeId) && String(link?.input) === String(input));
	const cut = new Set();
	for (const id of closure) {
		if (required.has(id) || !Object.hasOwn(graph, id)) continue;
		cut.add(id);
	}
	for (let round = 0; round < CUT_GUARD_MAX_ROUNDS; round += 1) {
		let changed = false;
		for (const id of [...cut]) {
			if (isDeliverySinkNode(graph[id])) {
				cut.delete(id);
				changed = true;
				continue;
			}
			let protectedBy = null;
			for (const [consumerId, consumer] of Object.entries(graph)) {
				if (consumerId === id || cut.has(consumerId)) continue;
				if (DISPLAY_ONLY_CLASS_RE.test(classTypeOf(graph, consumerId))) continue;
				const inputs = objectInputs(consumer);
				if (inputs === null) continue;
				for (const [key, value] of Object.entries(inputs)) {
					if (!Array.isArray(value) || value.length < 1 || String(value[0]) !== String(id)) continue;
					if (excepted(consumerId, key)) continue;
					protectedBy = consumerId;
					break;
				}
				if (protectedBy !== null) break;
			}
			if (protectedBy !== null) {
				cut.delete(id); // a real consumer outside the cut keeps its producer alive
				changed = true;
			}
		}
		for (const [consumerId, consumer] of Object.entries(graph)) {
			if (cut.has(consumerId) || !DISPLAY_ONLY_CLASS_RE.test(classTypeOf(graph, consumerId))) continue;
			if (isDeliverySinkNode(consumer)) continue;
			const inputs = objectInputs(consumer);
			if (inputs === null || !readsFromAnyId(inputs, cut)) continue;
			cut.add(consumerId);
			changed = true;
		}
		if (!changed) break;
	}
	return cut;
}

/** The id the injected node will take: ours if it is already there, otherwise a free id. */
export function rewriteInjectionId(graph) {
	if (isRewriteInjectionNode(graph?.[REWRITE_BYPASS_INJECT_ID])) return REWRITE_BYPASS_INJECT_ID;
	if (!Object.hasOwn(graph ?? {}, REWRITE_BYPASS_INJECT_ID)) return REWRITE_BYPASS_INJECT_ID;
	for (let n = 2; n < 100; n += 1) {
		const id = `${REWRITE_BYPASS_INJECT_ID}-${n}`;
		if (isRewriteInjectionNode(graph?.[id])) return id;
		if (!Object.hasOwn(graph, id)) return id;
	}
	return REWRITE_BYPASS_INJECT_ID;
}

/** Our own injected node (recognized so a re-save never stacks a second one). */
export function isRewriteInjectionNode(node) {
	const inputs = objectInputs(node);
	if (inputs === null || node?.class_type !== REWRITE_BYPASS_INJECT_CLASS) return false;
	return inputs.value === REWRITE_BYPASS_INJECT_VALUE || String(node?._meta?.title ?? "").startsWith("dsh-comfyui 提示词");
}

/**
 * The contract's detector: does this graph rewrite the prompt behind the user's back, and where
 * would the plugin inject the caller's text instead?
 * `targets[].chain` is the set of node ids the bypass WILL delete (empty for the self-encode
 * shape: nothing upstream to cut), so the editor can hide exactly what disappears at run time.
 */
export function detectRewriteChain(graph) {
	const none = { detected: false, reason: "", targets: [], chain: [], injected: [] };
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return none;
	const found = [];
	for (const [id, node] of Object.entries(graph)) {
		if (isOpaqueNode(node) || isRewriteInjectionNode(node)) continue;
		const inputs = objectInputs(node);
		if (inputs === null) continue;
		const klass = typeof node.class_type === "string" ? node.class_type : "";
		for (const [input, value] of Object.entries(inputs)) {
			if (!BYPASS_TARGET_NAME_RE.test(input)) continue;
			if (isLink(value)) {
				const headId = String(value[0]);
				if (headId === String(id)) continue;
				const head = graph[headId];
				if (head === undefined) continue; // dangling author wire: nothing to bypass
				/* The chain starts at a rewriting node — or at an opaque one, which is the same
				 * disease in a graph whose PE node is not installed here (超屌's #239 QwenVL). */
				if (!(isOpaqueNode(head) || REWRITE_CLASS_RE.test(classTypeOf(graph, headId)))) continue;
				const closure = upstreamClosure(graph, headId);
				let rewriteish = false;
				for (const member of closure) {
					if (isOpaqueNode(graph[member]) || REWRITE_CLASS_RE.test(classTypeOf(graph, member))) rewriteish = true;
				}
				if (!rewriteish) continue; // e.g. R18's direct PrimitiveStringMultiline wire: the value IS the prompt
				if (closureCarriesPlaceholder(graph, closure)) continue; // already user-driven (our own examples)
				found.push({ node: id, input, closure, except: [{ node: id, input }], reason: "rewrite-chain", size: closure.size });
			} else if (typeof value === "string" && value.trim() !== "" && wholeFieldPlaceholder(value) === null && SELF_ENCODE_CLASS_RE.test(klass)) {
				/* The encoder IS the prompt holder (MOSS's TextEncodeMOSSImageEdit). It only counts
				 * when the node also takes images and feeds a positive conditioning — i.e. it is the
				 * edit/positive prompt, not a spare encoder or a negative one. */
				/* Not every `image_*` key names an image: MOSS's `image_strength` is a float knob,
				 * so the shape test is exact-name / indexed / `images.<slot>` only. */
				if (!Object.keys(inputs).some((key) => IMAGEISH_INPUT_RE.test(key))) continue;
				if (!feedsPositiveInput(graph, id)) continue;
				found.push({ node: id, input, closure: new Set(), except: [], reason: "self-encode", size: 0 });
			}
		}
	}
	if (found.length === 0) return none;
	/* Biggest chain first: minimax edit's #34 TextGenerateV2 has its own `prompt` wired from the
	   same chain — it is inside the outer cut and must not become a second injection point. */
	found.sort((a, b) => b.size - a.size || compareNodeIds(a.node, b.node));
	const targets = [];
	const union = /* @__PURE__ */ new Set();
	for (const candidate of found) {
		if (targets.some((kept) => kept.chain.includes(candidate.node))) continue;
		const cut = cutSetFromClosure(graph, candidate.closure, candidate.except);
		const target = { node: candidate.node, input: candidate.input, reason: candidate.reason, injected: rewriteInjectionId(graph), chain: [...cut].sort(compareNodeIds) };
		targets.push(target);
		for (const id of cut) union.add(id);
	}
	return {
		detected: true,
		reason: targets[0].reason,
		targets,
		chain: [...union].sort(compareNodeIds),
		injected: [...new Set(targets.map((target) => target.injected))],
	};
}

/**
 * The bypass itself, applied to the graph the run is about to submit: inject the plugin's own
 * prompt node, re-point the model's prompt input at it, delete the cut set and every wire that
 * pointed into it. Idempotent — after one pass the target's producer is our injected node, which
 * `detectRewriteChain` does not recognize as a chain, so a second call changes nothing.
 */
export function materializeRewriteBypass(graph) {
	const result = { graph, injected: [], pruned: [] };
	const info = detectRewriteChain(graph);
	if (!info.detected) return result;
	for (const target of info.targets) {
		const holder = graph?.[target.node];
		const inputs = objectInputs(holder);
		if (inputs === null) continue;
		const id = target.injected;
		if (!isRewriteInjectionNode(graph[id])) {
			graph[id] = {
				class_type: REWRITE_BYPASS_INJECT_CLASS,
				inputs: { value: REWRITE_BYPASS_INJECT_VALUE },
				_meta: { title: "dsh-comfyui 提示词（运行时旁路）" },
			};
			result.injected.push(id);
		}
		inputs[target.input] = [id, 0];
	}
	const cut = new Set(info.chain);
	for (const id of cut) {
		if (!Object.hasOwn(graph, id)) continue;
		delete graph[id];
		result.pruned.push(id);
	}
	if (cut.size > 0) {
		for (const node of Object.values(graph)) {
			const inputs = objectInputs(node);
			if (inputs === null) continue;
			for (const [key, value] of Object.entries(inputs)) {
				if (Array.isArray(value) && value.length >= 1 && cut.has(String(value[0]))) delete inputs[key];
			}
		}
	}
	result.injected.sort(compareNodeIds);
	result.pruned.sort(compareNodeIds);
	return result;
}

/** Entry-level catalogue/inspect fields (same pattern as mainImageSizeEntryFields). */
export function rewriteBypassEntryFields(graph) {
	const info = detectRewriteChain(graph);
	if (!info.detected) return { rewriteBypass: null };
	return { rewriteBypass: info };
}

/**
 * Read-side guard for the stored `rewriteBypass` record key. The field is DERIVED at save time from
 * the graph, so the only way it can be malformed is a hand-edited index.json — and `list()`/`get()`
 * must survive that (an old entry, or one edited between a panel read and a run, must not take the
 * whole panel down). Anything that is not a well-formed detection answer reads back as null, meaning
 * "no chain info", exactly like an entry saved before 0.6.2.
 */
export function sanitizeBypassMeta(value) {
	if (value === null || typeof value !== "object" || Array.isArray(value) || value.detected !== true) return null;
	const strings = (list) => (Array.isArray(list) ? list.filter((s) => typeof s === "string" && s !== "") : []);
	const targets = (Array.isArray(value.targets) ? value.targets : [])
		.filter((t) => t !== null && typeof t === "object" && typeof t.node === "string" && t.node !== "" && typeof t.input === "string" && t.input !== "")
		.map((t) => ({
			node: t.node,
			input: t.input,
			reason: t.reason === "self-encode" ? "self-encode" : "rewrite-chain",
			injected: typeof t.injected === "string" ? t.injected : "",
			chain: strings(t.chain),
		}));
	if (targets.length === 0) return null;
	return {
		detected: true,
		reason: value.reason === "self-encode" ? "self-encode" : "rewrite-chain",
		targets,
		chain: strings(value.chain),
		injected: strings(value.injected),
	};
}

/**
 * Never auto-bound (still offered as candidates for manual binding): system prompt
 * inputs/nodes by name, or a string value too long to be a user prompt.
 */
function autoBindExcluded(nodeTitle, inputName, value) {
	if (/system/i.test(inputName) || /system/i.test(nodeTitle)) return true;
	if (typeof value === "string" && value.length > LONG_STRING_CHARS) return true;
	return false;
}

/**
 * Flat list of every unwired scalar input — the pool every rule below draws from.
 * `kind` is part of the public signature (the client panel passes it) but candidate
 * discovery itself is kind-independent: out-of-kind rules still list their inputs.
 */
function scanInputs(graph) {
	const rows = [];
	for (const [id, node] of Object.entries(graph ?? {})) {
		/* t29: an uninstalled custom node's inputs are NOT bindable. Without this skip the editor
		   listed them as `class: ""` rows (ComfyUI gives them no class to name), auto-bind happily
		   wired a `{{prompt}}` into a node that can never run, and the run then died far away from
		   the real cause. Skipping here cleans findCandidates AND autoBind — they read one pool. */
		if (isOpaqueNode(node)) continue;
		const title = titleOf(node);
		const klass = typeof node?.class_type === "string" ? node.class_type : "";
		for (const [input, value] of Object.entries(node?.inputs ?? {})) {
			if (isLink(value) || !isScalar(value)) continue;
			rows.push({
				node: id,
				title,
				class: klass,
				input,
				value,
				ph: wholeFieldPlaceholder(value),
				excluded: autoBindExcluded(title, input, value),
			});
		}
	}
	return rows;
}

/**
 * Candidates for the editor table: `{ node, title, class, input, valuePreview, ph }`.
 * Linked inputs are excluded (replacing a link would cut the wire); `ph` marks an
 * input that is already a whole-field `{{placeholder}}`.
 */
export function findCandidates(graph, kind) {
	void kind;
	/* t30: a rewrite chain the runtime is going to cut must not be offered as binding material —
	   every knob on those widgets disappears with the node, and the user would be wiring a value
	   ComfyUI never sees. The surviving knob is synthesized for the injected node instead. */
	const bypass = detectRewriteChain(graph);
	const cut = new Set(bypass.chain);
	const listed = (cut.size === 0 ? scanInputs(graph) : scanInputs(graph).filter((row) => !cut.has(row.node))).map((row) => ({
		node: row.node,
		title: row.title,
		class: row.class,
		input: row.input,
		valuePreview: String(row.value).slice(0, 80),
		ph: row.ph,
	}));
	if (bypass.detected) {
		/* The graph on disk has no such node id — that is what the bypass means — so the row cannot
		   come from scanInputs. Without it the editor would show a `prompt` binding with nothing to
		   re-point it at. */
		listed.unshift({
			node: bypass.targets[0].injected,
			title: REWRITE_BYPASS_INJECT_TITLE,
			class: REWRITE_BYPASS_INJECT_CLASS,
			input: "value",
			valuePreview: REWRITE_BYPASS_INJECT_VALUE,
			ph: "prompt",
		});
	}
	return listed;
}

/* ------------------------------------------------------------------ */
/* auto-binding rules (SPEC table R1..R12, order = priority)           */
/* ------------------------------------------------------------------ */

const LOAD_IMAGE_PH = ["image_name", "image_name2", "image_name3", "image_name4"];
/* 0.8.6 R6 (t16 需求6): the multi-image ladder. `comfy_edit` exposes image..image8 and the
 * upload loop fills image_name..image_name8, so R1 ranks the first eight LoadImage nodes on an
 * EDIT import. video keeps its own four-slot ladder (LOAD_IMAGE_PH) untouched. */
export const MULTI_IMAGE_MAX = 8;
export const IMAGE_SLOT_PH = Object.freeze([
	"image_name",
	"image_name2",
	"image_name3",
	"image_name4",
	"image_name5",
	"image_name6",
	"image_name7",
	"image_name8",
]);
/* The three families whose conditioning node declares an unlimited `images` autogrow input.
 * The NUMBERING is not shared: MiniMax/Qwen start at image_1 (image_0 is not a legal name —
 * comfy_extras/nodes_minimax_h3.py:758-759, nodes_qwen.py:125-131), MOSS starts at image_0
 * (nodes_moss_image.py:115 via _io.py:1137). The value is the base suffix, not a cap.
 * Deliberately NOT listed: TextEncodeQwenImageEdit / …Plus (fixed `image` / `image1..3` widgets,
 * a different mechanism) and PH3ImageConditioning (semantically the same, but not shipped here). */
const MULTI_IMAGE_CLASS_BASE = new Map([
	["MiniMaxH3ImageConditioning", 1],
	["TextEncodeMOSSImageEdit", 0],
	["TextEncodeQwenImage21", 1],
]);
const MULTI_IMAGE_SLOT_RE = /^images\.image_(\d+)$/;
const MULTI_IMAGE_PROMPT_KEYS = ["prompt", "text", "positive", "negative_prompt"];
export const MULTI_IMAGE_MARK = " [多图输入]";
export const MULTI_IMAGE_NOTE =
	"多图输入：可传 image_name 加 image_name2…image_name8（最多 8 张），插件按参数顺序接到 images.image_1/image_2…（MOSS 从 image_0 起）；未传的槽会被摘除。";
export const GENERIC_IMAGE_NOTE =
	"多图输入：按已连槽位识别（最多 8 张），不会新增槽位后缀；未传的槽会被摘除。";
const SEED_NAME_RE = /(^|[_.\.])seed$/;
const INT_CONSTANT_CLASSES = new Set(["intconstant", "primitiveint", "integer"]);
const ORPHAN_SLOT_PH = ["image_name2", "image_name3", "image_name4"];
/* 0.8.3（真机：远端 ComfyUI + 4 张预设参考图）—— 工作流里写死的 input/ 文件名。
 * 这些值是作者机器上 `ComfyUI/input/` 的文件名，插件不会（也无从）上传它们；换一台 ComfyUI
 * 就会 %prompt 校验失败（`Invalid image file: …`）。这里只做「能点名」的只读侦查，不改图：
 * runtime 在 ComfyUI 报图像类校验错时用它把这些节点/文件名翻译成人能读的提示。 */
const PRESET_IMAGE_CLASSES = new Set(["loadimage", "loadimagemask", "loadimagebatch"]);
const PRESET_VIDEO_CLASSES = new Set(["vhs_loadvideo", "loadvideo", "vhs_loadvideopath"]);
const PLACEHOLDER_RE = /\{\{\s*[a-z0-9_]+\s*\}\}/i;
/* SPEC-video-twopass.md §1 — the video rules' vocabularies. Class names are compared
 * lower-cased, so `IntConstant` and `INTConstant` (the two spellings in the wild) match. */
const LOAD_VIDEO_PH = ["video_name", "video_name2"];
const LOAD_AUDIO_PH = ["audio_name", "audio_name2"];
const DURATION_CLASSES = new Set(["primitivefloat", "intconstant", "primitiveint", "integer", "easy float", "easy int"]);
const DURATION_TITLE_RE = /时长|duration|seconds/i;
const DURATION_NAME_RE = /^(duration|seconds)$/i;
const MULTIPLIER_CLASSES = new Set(["easy float", "primitivefloat"]);
const MULTIPLIER_TITLE_RE = /倍率|放大|multiplier|scale/i;
const PROMPT_TEXT_TITLE_RE = /文本|提示词|prompt/i;
/* R18 (0.6.0) — the traced-wire prompt rule. Which model inputs count as "the prompt" (never the TTS
 * `text`: that ph belongs to R11 and comfy_tts_form), and which input keys of the wired SOURCE node can
 * hold the string. Both ends are matched by NAME, never by class: the next reference-to-video graph
 * resolves the same way without another rule. */
const PROMPT_TARGET_NAME_RE = /^(prompt|positive|positive_prompt)$/i;
const PROMPT_SOURCE_KEYS = ["value", "text", "string", "prompt"];
/* R11 (0.5.0 TTS 表单): the speaker picker of the IndexTTS family is `narrator_voice`, a COMBO whose
 * options are voice-file paths — the old exact-name test (`row.input === "voice"`) never matched it, so
 * the tool's `voice` parameter had nothing to write into. A voice input is therefore matched by NAME
 * shape (`voice`, `*_voice`, `voice_*`) instead of by a value-type guess: `scanInputs` already dropped
 * every wired and non-scalar input, and a COMBO constant is a plain string. This stays inside the
 * tts-only rule, so image/edit/outpaint/video binding behaviour is untouched. */
const VOICE_INPUT_NAME_RE = /^(voice|[a-z0-9_]*_voice|voice_[a-z0-9_]+)$/i;
/* R19 (0.6.5 T14) — the 0.6.3 TTS parameter vocabulary, auto-bound at import. Every entry is a
 * ComfyUI input name VERBATIM (case included: `top_p`, `Happy`), because that same spelling is what
 * `lib/runtime.js`'s TTS_PARAM_SPECS whitelist accepts, what comfy_tts_form's `params` carries, and
 * what the panel offers (client `PH_VOCAB_TTS`) — one spelling serves three consumers, no translation
 * layer, and tests/verify-tts-autobind.mjs pins that the three lists agree. Without this rule the
 * user had to hand-wire thirteen rows in the editor for every re-import to keep those knobs. */
export const TTS_PARAM_AUTOBIND = Object.freeze(["max_chars_per_chunk", "max_text_tokens_per_segment", "temperature", "top_p", "top_k", "Happy", "Angry", "Sad", "Surprised", "Afraid", "Disgusted", "Calm", "Melancholic"]);
/** A string this long is authored boilerplate, not something the user types. */
const LONG_STRING_CHARS = 400;

/* ------------------------------------------------------------------ */
/* 0.8.6 R6 (t16 需求6) — 多图输入（multi-image edit workflows）        */
/* ------------------------------------------------------------------ */

/** Every `images.image_N` wire on one node, ascending by N. Only wired slots count: an unwired
 * autogrow key is just leftover JSON, not a slot the user can upload into. */
function multiImageSlotsOf(node) {
	const slots = [];
	for (const [key, value] of Object.entries(node?.inputs ?? {})) {
		const match = MULTI_IMAGE_SLOT_RE.exec(key);
		if (!match || !isLink(value)) continue;
		slots.push({ key, index: Number(match[1]), link: value });
	}
	return slots.sort((a, b) => a.index - b.index || a.key.localeCompare(b.key));
}

/** Follow `image`/`images` links upstream to the LoadImage that actually owns the file. A
 * multi-image workflow usually puts a resize chain between LoadImage and the conditioning node
 * (MiniMax: 45 → Resize 56 → Resize 48 → images.image_1); rebinding must move the FILE, which
 * lives on the root node, never the link. */
function imageLoaderRoot(graph, link, seen = new Set()) {
	if (!isLink(link) || link.length === 0) return null;
	const id = String(link[0]);
	if (seen.has(id)) return null;
	seen.add(id);
	const node = graph?.[id];
	if (!node) return null;
	const klass = typeof node.class_type === "string" ? node.class_type : "";
	if (/^LoadImage(Mask|Batch)?$/.test(klass)) return { id, node };
	for (const value of Object.values(node.inputs ?? {})) {
		if (!isLink(value)) continue;
		const root = imageLoaderRoot(graph, value, seen);
		if (root) return root;
	}
	return null;
}

/** R1's LoadImage ranking, reused: trailing title number first, then natural node-id order.
 * Returns node-id → rank so a rebind only has to compare numbers. */
function loadImageRanking(graph) {
	const ids = [];
	for (const [id, node] of Object.entries(graph ?? {})) {
		if (node?.class_type !== "LoadImage") continue;
		if (typeof node.inputs?.image !== "string") continue;
		ids.push(id);
	}
	ids.sort((a, b) => trailingTitleNumber(titleOf(graph[a])) - trailingTitleNumber(titleOf(graph[b])) || compareNodeIds(a, b));
	return new Map(ids.map((id, index) => [id, index]));
}

/** Which conditioning node carries the multi-image input, and how its suffix is numbered.
 * Class families are authoritative (MiniMax/Qwen base 1, MOSS base 0) and advertise the full
 * MAX ladder; a generic editor node is only a fallback: kind=edit, >=2 wired slots and a prompt-ish
 * input. Its `cap` is the DISPLAY ceiling maxIndex+1 (so `{0,2}` keeps its suffix SET instead of
 * being compressed); the runtime may only fill slots the author actually wired (info.slots.length),
 * because the fallback must never invent a wire the graph does not understand.
 * TextEncodeQwenImageEdit/Plus are deliberately absent: their `image`/`image1..3` are fixed widgets. */
function multiImageNodeInfo(graph, kind) {
	if (kind !== "edit") return null;
	let classBest = null;
	let genericBest = null;
	for (const [id, node] of Object.entries(graph ?? {})) {
		if (isOpaqueNode(node)) continue;
		const klass = typeof node.class_type === "string" ? node.class_type : "";
		const slots = multiImageSlotsOf(node);
		if (MULTI_IMAGE_CLASS_BASE.has(klass)) {
			// A class node with nothing wired is not a multi-image graph yet; the marker is derived
			// from the wiring, not from the class name alone (a bare template tier would otherwise
			// advertise image slots the graph cannot receive).
			if (slots.length === 0) continue;
			const base = MULTI_IMAGE_CLASS_BASE.get(klass);
			if (classBest === null || slots.length > classBest.slots.length
				|| (slots.length === classBest.slots.length && compareNodeIds(id, classBest.id) > 0)) {
				classBest = { id, node, slots, base, generic: false, cap: MULTI_IMAGE_MAX };
			}
			continue;
		}
		if (slots.length < 2) continue;
		const hasPrompt = MULTI_IMAGE_PROMPT_KEYS.some((key) => Object.prototype.hasOwnProperty.call(node?.inputs ?? {}, key));
		if (!hasPrompt) continue;
		const maxIndex = Math.max(...slots.map((slot) => slot.index));
		const cap = Math.min(MULTI_IMAGE_MAX, maxIndex + 1);
		if (genericBest === null || slots.length > genericBest.slots.length
			|| (slots.length === genericBest.slots.length && compareNodeIds(id, genericBest.id) > 0)) {
			genericBest = { id, node, slots, base: null, generic: true, cap };
		}
	}
	return classBest ?? genericBest;
}

/** The two index.json keys a marked entry carries. `multiImageGeneric` is a transient hint inspect
 * re-derives from the graph to word its note; storeRow strips it from every public row and it is
 * never persisted. */
export function multiImageEntryFields(graph, kind = "image") {
	const info = multiImageNodeInfo(graph, kind);
	if (info === null) return {};
	return { multiImageInput: true, imageSlotMax: info.cap, multiImageGeneric: info.generic };
}

/**
 * Renumber every wired `images.image_N` of the multi-image node so uploads cannot land on the wrong
 * slot:
 *  - MiniMax / Qwen: rank the slots by their root LoadImage (R1 order) and write them back as
 *    `image_1..image_k` (NEVER image_0 — the node's autogrow template starts at 1, an image_0 key
 *    would be silently dropped by ComfyUI: _io.py / nodes_qwen.py:125-131).
 *  - MOSS: same ranking, base 0 (`image_0..image_(k-1)`).
 *  - Generic fallback: only permute the EXISTING suffix set ({0,2} stays {0,2}) and cap at 8.
 * Deletes keys instead of renumbering past the cap, and is idempotent: a second pass sees the same
 * key→wire map and changes nothing.
 */
export function rebindMultiImageInputs(graph, kind = "edit") {
	const info = multiImageNodeInfo(graph, kind);
	if (info === null) return { changed: false, truncated: 0, info: null };
	const ranking = loadImageRanking(graph);
	const ranked = info.slots
		.map((slot, position) => {
			const root = imageLoaderRoot(graph, slot.link);
			return { ...slot, rootId: root?.id ?? null, rank: root !== null && ranking.has(root.id) ? ranking.get(root.id) : Number.POSITIVE_INFINITY, position };
		})
		.sort((a, b) => a.rank - b.rank || a.index - b.index || a.position - b.position);
	const targetIndexes = info.generic
		? [...new Set(info.slots.map((slot) => slot.index))].sort((a, b) => a - b).slice(0, MULTI_IMAGE_MAX)
		: Array.from({ length: Math.min(ranked.length, info.cap) }, (_, offset) => info.base + offset);
	const before = info.slots.map((slot) => `${slot.key}=${slot.link.join(",")}`).sort().join("|");
	const kept = ranked.slice(0, targetIndexes.length);
	for (const slot of info.slots) delete info.node.inputs[slot.key];
	kept.forEach((slot, offset) => {
		info.node.inputs[`images.image_${targetIndexes[offset]}`] = slot.link;
	});
	const after = kept.map((slot, offset) => `images.image_${targetIndexes[offset]}=${slot.link.join(",")}`).sort().join("|");
	return { changed: before !== after, truncated: Math.max(0, ranked.length - targetIndexes.length), info };
}

/** True when any node's inputs carry a link to `id` (used before deleting a loader we orphaned). */
function hasIncomingLink(graph, id) {
	for (const node of Object.values(graph ?? {})) {
		for (const value of Object.values(node?.inputs ?? {})) {
			if (isLink(value) && String(value[0]) === String(id)) return true;
		}
	}
	return false;
}

/** Create a fresh LoadImage for a slot the imported graph never wired. The id is namespaced
 * (`dsh_image_slot_N`) so it cannot collide with an author node, and the title is Chinese for the
 * run's error messages. */
function addMultiImageLoader(graph, index, value) {
	let id = `dsh_image_slot_${index + 1}`;
	let suffix = 1;
	while (graph[id]) id = `dsh_image_slot_${index + 1}_${suffix++}`;
	graph[id] = { class_type: "LoadImage", inputs: { image: value }, _meta: { title: `DSH 多图输入 ${index + 1}` } };
	return id;
}

/**
 * Runtime step: bind the images the user actually passed to the multi-image node, in parameter
 * order, and remove slots they did not pass. The first image (`image_name`, the main picture) always
 * stays on the family's main slot (MiniMax/Qwen image_1, MOSS image_0); image_name2..8 fill the
 * following slots, creating LoadImage nodes when the imported graph only wired one. Extra images
 * (a `subfolder/name` ref produced by the upload step) are written to their own loader; the main
 * image keeps its bare name + `image_subfolder` pair untouched.
 *
 * NOTE for future maintainers: a Qwen PE workflow whose extra picture lives in BatchImagesNode
 * `images.image0/image1` cannot receive a newly added slot — rebinding only touches the conditioning
 * node's `images.image_N` keys, and the batch node is a different input shape. That limitation is
 * intentional (see docs/0.8.6-multi-image-input.md §6/§7): such graphs still count as multi-image but
 * a newly-added picture has no wire to reach the encoder.
 */
export function applyMultiImageSlots(graph, params, bindings = []) {
	void bindings;
	if (!graph || typeof graph !== "object") return { applied: false, count: 0, cap: 0, nodes: [] };
	rebindMultiImageInputs(graph, "edit");
	const info = multiImageNodeInfo(graph, "edit");
	if (info === null) return { applied: false, count: 0, cap: 0, nodes: [] };
	const supplied = [];
	for (const name of IMAGE_SLOT_PH) {
		const value = params?.[name];
		if (typeof value === "string" && value.trim() !== "") supplied.push({ name, value });
	}
	/* For the generic fallback `imageSlotMax` is only the INSPECT display ceiling (maxIndex+1,
	 * never compressed). At run time the only writable slots are the wires the author drew: the
	 * fallback must not invent a key or a LoadImage the graph was never built to feed. */
	const effectiveCap = info.generic ? info.slots.length : info.cap;
	if (supplied.length === 0) return { applied: false, count: 0, cap: effectiveCap, nodes: [] };
	if (supplied.length > effectiveCap) {
		const slotLabels = info.slots.map((slot) => slot.key.replace(/^images\./, "")).join(" / ");
		const message = info.generic
			? `多图输入超出上限：本次传入了 ${supplied.length} 张图片，这个工作流按已连槽位识别，已连槽位 ${slotLabels}，共 ${effectiveCap} 张。请移除多余的图片后重试。`
			: `多图输入超出上限：本次传入了 ${supplied.length} 张图片，这个工作流最多支持 ${effectiveCap} 张（参数 ${IMAGE_SLOT_PH.slice(0, effectiveCap).join(" / ")}）。请移除多余的图片后重试。`;
		const error = new Error(message);
		error.code = "MULTI_IMAGE_OVERFLOW";
		throw error;
	}
	const targetIndexes = info.generic
		? [...new Set(info.slots.map((slot) => slot.index))].sort((a, b) => a - b)
		: Array.from({ length: supplied.length }, (_, offset) => info.base + offset);
	const slotsByIndex = new Map(info.slots.map((slot) => [slot.index, slot]));
	const usedRoots = new Set();
	const created = [];
	supplied.forEach((entry, offset) => {
		const index = targetIndexes[offset];
		const key = `images.image_${index}`;
		const slot = slotsByIndex.get(index);
		const root = slot ? imageLoaderRoot(graph, slot.link) : null;
		if (info.generic) {
			if (root === null || usedRoots.has(root.id)) {
				const label = slot?.key.replace(/^images\./, "") ?? `image_${index}`;
				const error = new Error(`多图输入无法映射：已连槽位 ${label} 没有独立的 LoadImage 可写入，通用工作流不会新建节点。请在工作流里把这个槽接到 LoadImage 后再试。`);
				error.code = "MULTI_IMAGE_SLOT_UNSUPPORTED";
				throw error;
			}
			root.node.inputs.image = entry.value;
			usedRoots.add(root.id);
			return;
		}
		if (root !== null && !usedRoots.has(root.id)) {
			root.node.inputs.image = entry.value;
			usedRoots.add(root.id);
			return;
		}
		const id = addMultiImageLoader(graph, offset, entry.value);
		created.push(id);
		info.node.inputs[key] = [id, 0];
	});
	/* The user passed fewer images than the imported graph wired: drop the rest, otherwise ComfyUI
	 * still sees the author's preset LoadImage and dies with `Invalid image file: …`. */
	const included = new Set(targetIndexes.slice(0, supplied.length));
	for (const slot of info.slots) {
		if (included.has(slot.index)) continue;
		delete info.node.inputs[slot.key];
		const root = imageLoaderRoot(graph, slot.link);
		if (root !== null && !hasIncomingLink(graph, root.id)) delete graph[root.id];
	}
	return { applied: true, count: supplied.length, cap: effectiveCap, nodes: created };
}

/**
 * Suggested bindings for a graph + kind: `[{ node, input, ph }]`.
 * One input gets at most one ph (first matching rule wins); one ph may bind
 * several inputs. Excluded inputs (system prompts / >400 char strings) are skipped.
 */
export function autoBind(graph, kind) {
	/* t30 — a detected rewrite chain decides who owns `prompt`: the caller's text lands on the node
	   the runtime injects, and nothing on the doomed chain gets bound (those widgets are deleted
	   before ComfyUI sees them). Every graph the detector does NOT flag runs the rules below
	   untouched — the six shipped examples still bind byte-for-byte as in 0.6.1. */
	const bypass = detectRewriteChain(graph);
	const cut = new Set(bypass.chain);
	const everyRow = scanInputs(graph);
	const rows = cut.size === 0 ? everyRow : everyRow.filter((row) => !cut.has(row.node));
	const bindings = [];
	const taken = /* @__PURE__ */ new Set();
	const keyOf = (row) => `${row.node}\u0000${row.input}`;
	const systemish = (row) => /system/i.test(row.input) || /system/i.test(row.title);

	/* `allowLongText` lets one rule — R3c — claim a long authored prompt block. Every other
	 * rule keeps the autoBindExcluded contract (system-ish names never, >400 chars never),
	 * which the split below reproduces exactly. */
	const add = (row, ph, allowLongText = false) => {
		if (systemish(row)) return false;
		if (!allowLongText && typeof row.value === "string" && row.value.length > LONG_STRING_CHARS) return false;
		const key = keyOf(row);
		if (taken.has(key)) return false;
		taken.add(key);
		bindings.push({ node: row.node, input: row.input, ph });
		return true;
	};
	/* R18's traced prompt source: the system-ish and long-string exclusions are deliberately NOT
	 * applied here — the graph the user handed us has a 1.5K-char node titled 「Text (System Prompt)」
	 * and that IS the prompt. Every other input still goes through `add`, so the contract stands.
	 * The taken-set guard is kept: an input another rule already claimed is never double-bound. */
	const addTracedPrompt = (row) => {
		const traceKey = keyOf(row);
		if (taken.has(traceKey)) return false;
		taken.add(traceKey);
		bindings.push({ node: row.node, input: row.input, ph: "prompt" });
		return true;
	};
	const scalar = (row, name) => row.input === name;
	const firstOf = (list) => list.find((row) => !row.excluded && !taken.has(keyOf(row)));

	/* R1 — LoadImage.image slots, ranked so the Nth image slot gets image_name{N}. */
	const loadImages = rows
		.filter((row) => row.class === "LoadImage" && row.input === "image" && typeof row.value === "string")
		.sort((a, b) => trailingTitleNumber(a.title) - trailingTitleNumber(b.title) || compareNodeIds(a.node, b.node));
	// A marked edit graph fills the 8-name ladder; every other edit graph keeps the historical 4-name
	// word list so an unmarked import stays byte-identical (t16 hard requirement).
	const imageSlots = kind === "edit" && multiImageEntryFields(graph, kind).multiImageInput ? IMAGE_SLOT_PH : LOAD_IMAGE_PH;
	loadImages.forEach((row, index) => {
		if (index >= imageSlots.length) return; // a 9th LoadImage is candidate-only
		// kinds with several image parameters (edit: image..image8; video: image..image4 too,
		// SPEC-video-twopass.md §1) fill the slot ladder, the rest upload one image only
		if (kind !== "edit" && kind !== "video" && index >= 1) return;
		add(row, imageSlots[index]);
	});

	/* R2 — the user-facing prompt entry points of the PE chains (switch fallback / TextGenerate). */
	let r2Hits = 0;
	for (const row of rows) {
		if (typeof row.value !== "string") continue;
		if (!((row.class === "ComfySwitchNode" && row.input === "on_false") || (row.class === "TextGenerate" && row.input === "prompt"))) continue;
		if (add(row, "prompt")) r2Hits += 1;
	}

	/* R3 — plain TextEncode* prompt, only when no R2 prompt exists to fill. */
	let r3Hits = 0;
	if (r2Hits === 0) {
		for (const row of rows) {
			if (!row.class.startsWith("TextEncode") || !scalar(row, "prompt") || typeof row.value !== "string") continue;
			if (add(row, "prompt")) r3Hits += 1;
		}
	}

	/* R3b — an easy-positive node (or any `positive` string) as the last prompt resort. */
	if (r2Hits === 0 && r3Hits === 0) {
		const pool = rows.filter((row) => typeof row.value === "string" && (row.class === "easy positive" || row.input === "positive"));
		const row = firstOf(pool);
		if (row !== undefined) add(row, "prompt");
	}

	/* R3c — a bare `Text` node whose title says 文本/提示词/prompt (SPEC-video-twopass.md §1,
	 * minimax-h3-video #263 「𝙆 文本」): R2/R3/R3b only know switch/TextEncode/easy-positive
	 * shapes, and the graph wires that node straight into the video conditioning. Its value is
	 * 2607 chars of authored subject definitions, so this is the one rule allowed past the
	 * long-string guard — the alternative is a video tool whose `prompt` parameter has nothing
	 * to write into. A system-ish title stays excluded, and the rule still runs last among the
	 * prompt rules (nothing fires if R2/R3/R3b already claimed `prompt`). */
	if (!bindings.some((binding) => binding.ph === "prompt")) {
		const pool = rows
			.filter((row) => row.class === "Text" && typeof row.value === "string" && PROMPT_TEXT_TITLE_RE.test(row.title))
			.sort((a, b) => trailingTitleNumber(a.title) - trailingTitleNumber(b.title) || compareNodeIds(a.node, b.node));
		for (const row of pool) {
			if (add(row, "prompt", true)) break;
		}
	}

	/* R18 — a prompt that only exists behind a wire (0.6.0 真机 minimax-h3-edit): the author wired
	 * MiniMaxH3ReferenceToVideo.prompt ← a PrimitiveStringMultiline node titled 「Text (System
	 * Prompt)」 holding 1.5K chars of authored instructions. R2/R3/R3b/R3c all need an UNWIRED prompt
	 * string and `scanInputs` collects unwired scalars only, so this graph offered no prompt
	 * candidate at all — the edit tool's `prompt` parameter had nothing to write into (the user's
	 * complaint). The rule traces the link one hop and binds the SOURCE node's own scalar string
	 * (`value` → `text` → `string` → `prompt` by key priority): a placeholder written there is exactly
	 * what the wire carries into the model, and it is the value the user retypes. Traced sources skip
	 * the system-ish / long-string exclusions (addTracedPrompt); everything else keeps the contract.
	 * It runs LAST among the prompt rules, so an existing `prompt` ph is never duplicated — the six
	 * shipped graphs each already have one, which is why their bindings stay byte-for-byte.
	 * Class-agnostic at both ends, so the next reference-to-video graph needs no new rule. */
	if (!bindings.some((binding) => binding.ph === "prompt")) {
		for (const [id, node] of Object.entries(graph ?? {})) {
			if (bindings.some((binding) => binding.ph === "prompt")) break;
			/* t29: an opaque target can never run, so a ph written into the source behind its wire
			   would be a knob the run cannot honour — that node is dropped (or refused) at submit. */
			if (isOpaqueNode(node)) continue;
			const targetInputs = node?.inputs;
			if (targetInputs === null || typeof targetInputs !== "object" || Array.isArray(targetInputs)) continue;
			for (const [input, value] of Object.entries(targetInputs)) {
				if (!PROMPT_TARGET_NAME_RE.test(input) || !isLink(value)) continue;
				const sourceId = String(value[0]);
				if (sourceId === String(id)) continue;
				const sourceInputs = graph?.[sourceId]?.inputs;
				if (sourceInputs === null || typeof sourceInputs !== "object" || Array.isArray(sourceInputs)) continue;
				/* one source key by priority — if that very input is already claimed, do NOT reach for a
				 * sibling key of the same node: binding a different input under `prompt` would write into
				 * something the wire does not read (a silent no-op worse than no binding at all). */
				for (const key of PROMPT_SOURCE_KEYS) {
					const raw = sourceInputs[key];
					if (isLink(raw) || typeof raw !== "string" || raw.trim() === "") continue;
					const sourceRow = rows.find((candidate) => candidate.node === sourceId && candidate.input === key);
					if (sourceRow !== undefined) {
						addTracedPrompt(sourceRow);
						break;
					}
				}
				if (bindings.some((binding) => binding.ph === "prompt")) break;
			}
		}
	}

	/* R4 — negative prompt: first one only (graphs chain several encoders). */
	const negativeRow = firstOf(rows.filter((row) => typeof row.value === "string" && (row.input === "negative_prompt" || row.input === "negative")));
	if (negativeRow !== undefined) add(negativeRow, "negative");

	/* R5 — every seed-ish input, so KSampler.seed / SamplerCustom.noise_seed /
	PE sampling_mode.seed all move together. */
	for (const row of rows) {
		if (!SEED_NAME_RE.test(row.input)) continue;
		add(row, "seed");
	}

	/* R6 — steps by input name. */
	const stepsRow = firstOf(rows.filter((row) => scalar(row, "steps")));
	if (stepsRow !== undefined) add(stepsRow, "steps");

	/* R7 — cfg (any kind) and denoise (edit only: only an edit has a strength to trade). */
	const cfgRow = firstOf(rows.filter((row) => scalar(row, "cfg")));
	if (cfgRow !== undefined) add(cfgRow, "cfg");
	if (kind === "edit") {
		const denoiseRow = firstOf(rows.filter((row) => scalar(row, "denoise")));
		if (denoiseRow !== undefined) add(denoiseRow, "denoise");
	}

	/* R17 — 一采步数 (0.2.1): the first pass is cut out of the total sigmas schedule by a
	 * `SplitSigmas` node, so its `step` input is the number the user means by 「一采步数」
	 * while the scheduler's `steps` stays the total. Runs before R9 because a workflow
	 * often factors the split point out into an INT variable node titled 「步数」 — that
	 * node would otherwise be claimed by R9's `steps` rule. The split input may be a
	 * literal or a one-hop link to that INT variable; both are traced. Video only: only
	 * comfy_video exposes the parameter. */
	if (kind === "video") {
		for (const [id, node] of Object.entries(graph ?? {})) {
			const klass = typeof node?.class_type === "string" ? node.class_type : "";
			if (!/^SplitSigmas(Denoise)?$/i.test(klass)) continue;
			const inputs = node?.inputs;
			if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) continue;
			let row = rows.find((candidate) => candidate.node === id && candidate.input === "step");
			if (row === undefined && isLink(inputs.step)) {
				const sourceId = String(inputs.step[0]);
				const sourceInputs = graph?.[sourceId]?.inputs;
				if (sourceInputs !== null && typeof sourceInputs === "object" && !Array.isArray(sourceInputs)) {
					for (const [sourceInput, sourceValue] of Object.entries(sourceInputs)) {
						if (isLink(sourceValue) || !isScalar(sourceValue)) continue;
						const linked = rows.find((candidate) => candidate.node === sourceId && candidate.input === sourceInput);
						if (linked !== undefined) {
							row = linked;
							break;
						}
					}
				}
			}
			if (row !== undefined) add(row, "stage1_steps");
		}
	}

	/* R8 / R9 — the canonical size/steps carriers; any hit disables R10 entirely. */
	let carrierHit = false;
	for (const row of rows) {
		if (row.class !== "EmptyLatentImage") continue;
		if (row.input !== "width" && row.input !== "height") continue;
		if (add(row, row.input)) carrierHit = true;
	}
	for (const row of rows) {
		if (!INT_CONSTANT_CLASSES.has(row.class.toLowerCase()) || !scalar(row, "value")) continue;
		const ph = /宽|width/i.test(row.title) ? "width" : /高|height/i.test(row.title) ? "height" : /步数|steps/i.test(row.title) ? "steps" : undefined;
		if (ph === undefined) continue;
		if (add(row, ph)) carrierHit = true;
	}

	/* R10 — fallback width/height anywhere, only when R8 and R9 both missed. */
	if (!carrierHit) {
		for (const ph of ["width", "height"]) {
			const row = firstOf(rows.filter((r) => scalar(r, ph)));
			if (row !== undefined) add(row, ph);
		}
	}

	/* R11 — tts text/voice (other kinds list them as candidates only).
	 * 0.5.0: `voice` now also matches the IndexTTS speaker COMBO (`narrator_voice`) — see
	 * VOICE_INPUT_NAME_RE above for why the match is on the input NAME, not on a scalar() value test. */
	if (kind === "tts") {
		const textRow = firstOf(rows.filter((r) => scalar(r, "text")));
		if (textRow !== undefined) add(textRow, "text");
		const voiceRow = firstOf(rows.filter((r) => VOICE_INPUT_NAME_RE.test(r.input) && typeof r.value === "string"));
		if (voiceRow !== undefined) add(voiceRow, "voice");
		/* R19 (0.6.5 T14) — the voice knobs bind themselves. Only an unwired NUMBER counts:
		 * `scanInputs` already dropped every wired input, and a boolean (`enable_chunking`) or a
		 * string (`chunk_combination_method`) is not a number the model may rescale. The ph name IS
		 * the input name, so a binding needs no mapping table anywhere downstream. One name on
		 * several nodes resolves to the lowest node id (natural sort, so `#2` wins over `#10` where a
		 * plain string compare would pick `#10`) — the result never depends on ComfyUI's key order. `add` keeps the
		 * taken-set guard, so a knob another rule already claimed (R5's `seed`) is never doubled.
		 * Inside the tts-only branch ⇒ image/edit/outpaint/video stay byte-for-byte. */
		for (const ph of TTS_PARAM_AUTOBIND) {
			const pool = rows
				.filter((row) => row.input === ph && typeof row.value === "number" && Number.isFinite(row.value))
				.sort((a, b) => compareNodeIds(a.node, b.node));
			const row = firstOf(pool);
			if (row !== undefined) add(row, ph);
		}
	}

	/* R12 — outpaint margins. */
	if (kind === "outpaint") {
		for (const ph of ["left", "right", "top", "bottom"]) {
			const row = firstOf(rows.filter((r) => scalar(r, ph)));
			if (row !== undefined) add(row, ph);
		}
		/* R12b — 0.9.0 需求②：孤海外补画板（`外补画板（可视化）.py:76`、`外补画板（3合一）.py:50/222/390`）
		 * 的输入名是中文，R12 那四个拉丁名一条都命中不了（docs/0.9.0-recon.md B1/C2）。这里只按
		 * 「输入名」绑，不按 class 名绑：绑错顶多写不进（运行期 lib/outpaint.js 的 widget 直插会补），
		 * 但绑对了就不需要用户去面板手接。同名多节点取最小 node id（同 R19 的口径）。
		 * 只活在 kind==="outpaint" 分支里 —— 别的 kind 看见「左/右」也不会是外补边距。 */
		const OUTPAINT_CN_INPUT_PH = [
			["左", "pad_left"],
			["右", "pad_right"],
			["上", "pad_top"],
			["下", "pad_bottom"],
			["单位", "pad_unit"],
			["最大输出长边", "max_side"],
			/* t7 F1：真机导出（tests/fixtures/outpaint-goohai-real.json）里 `图像缩放V2_孤海` 的目标长边
			 * 输入名是「将边缩放到」（U+5230 结尾），recon B1 抄成了「将边缩缩放」。两条都留着：正确的
			 * 名字负责真图，旧名字兼容按 recon 那份文本接的条目；lib/outpaint.js 的运行期直插按
			 * /^将边缩/ 认，绑错顶多写不进（那边会留一行 skipped + note）。 */
			["将边缩放到", "max_side"],
			["将边缩缩放", "max_side"],
			["整除数", "multiple"],
			["目标宽度", "canvas_width"],
			["目标高度", "canvas_height"],
			["latent_width", "latent_width"],
			["latent_height", "latent_height"],
		];
		for (const [input, ph] of OUTPAINT_CN_INPUT_PH) {
			// firstOf 已经跳过 row.excluded 和 taken；这里只排序（最小 node id 优先，同 R19）
			const pool = rows.filter((r) => r.input === input).sort((a, b) => compareNodeIds(a.node, b.node));
			const row = firstOf(pool);
			if (row !== undefined) add(row, ph);
		}
	}

	/* R13 — ResolutionSelector-style nodes (SPEC-megapixel-defaults.md §6): the node
	 * decides width/height itself, so its `megapixels` / `multiple` inputs become the
	 * ph `megapixel` / `multiple` and the panel sliders drive it. `aspect_ratio` is bound
	 * to the ph `aspect_ratio` (0.2.1): the COMBO enum strings carry description suffixes
	 * ("16:9 (Widescreen)"), so the panel offers the eight values as a select and
	 * `normalizeAspectRatio` accepts the bare token ("16:9") too — a guess is never
	 * written to the node verbatim. */
	const selectorIds = /* @__PURE__ */ new Set();
	const selectorInputs = /* @__PURE__ */ new Map();
	for (const row of rows) {
		if (row.class.toLowerCase() === "resolutionselector") selectorIds.add(row.node);
		if (row.input !== "megapixels" && row.input !== "multiple") continue;
		const seen = selectorInputs.get(row.node) ?? /* @__PURE__ */ new Set();
		seen.add(row.input);
		selectorInputs.set(row.node, seen);
	}
	// any class exposing both megapixels and multiple inputs counts as selector-like
	for (const [id, seen] of selectorInputs) {
		if (seen.has("megapixels") && seen.has("multiple")) selectorIds.add(id);
	}
	if (selectorIds.size > 0) {
		for (const [input, ph] of [["megapixels", "megapixel"], ["multiple", "multiple"], ["aspect_ratio", "aspect_ratio"]]) {
			for (const row of rows) {
				if (!selectorIds.has(row.node) || row.input !== input) continue;
				add(row, ph);
			}
		}
	}

	/* R14 — video duration (SPEC-video-twopass.md §1). A numeric constant whose title names the
	 * duration (minimax-h3-video #259 「视频时长（秒）」 PrimitiveFloat) wins; failing that, an
	 * input actually called `duration` / `seconds`; failing that, the one and only unclaimed
	 * numeric-constant node — and only when the graph has exactly one, so a guess never binds
	 * the wrong knob. Video only: `duration` is a comfy_video parameter, and no other tool can
	 * fill it. */
	if (kind === "video") {
		const numeric = (row) => DURATION_CLASSES.has(row.class.toLowerCase());
		let durationRow = firstOf(rows.filter((row) => numeric(row) && DURATION_TITLE_RE.test(row.title)));
		if (durationRow === undefined) durationRow = firstOf(rows.filter((row) => DURATION_NAME_RE.test(row.input)));
		if (durationRow === undefined) {
			const unclaimed = /* @__PURE__ */ new Set();
			for (const row of rows) {
				if (numeric(row) && !taken.has(keyOf(row))) unclaimed.add(row.node);
			}
			if (unclaimed.size === 1) {
				const [only] = [...unclaimed];
				durationRow = firstOf(rows.filter((row) => row.node === only));
			}
		}
		if (durationRow !== undefined) add(durationRow, "duration");
	}

	/* R15 — reference uploads (SPEC-video-twopass.md §1): `video1`/`video2` fill the VHS_LoadVideo
	 * slots and `audio1`/`audio2` the LoadAudio ones, in the same ranked way R1 orders image
	 * slots (trailing title number, then node id). minimax-h3-video has three of each, so the
	 * third stays a candidate for a manual bind — exactly like a 5th LoadImage. `MiniMaxH3ReferenceToVideo`'s
	 * ref_images/ref_videos/ref_audios are all wired, so the pool never reaches them. */
	if (kind === "video") {
		const rankSlots = (list, phList) => {
			list
				.filter((row) => typeof row.value === "string")
				.sort((a, b) => trailingTitleNumber(a.title) - trailingTitleNumber(b.title) || compareNodeIds(a.node, b.node))
				.forEach((row, index) => {
					if (index >= phList.length) return;
					add(row, phList[index]);
				});
		};
		rankSlots(rows.filter((row) => row.class === "VHS_LoadVideo" && row.input === "video"), LOAD_VIDEO_PH);
		rankSlots(rows.filter((row) => /(^|\b)LoadAudio$/i.test(row.class) && row.input === "audio"), LOAD_AUDIO_PH);
	}

	/* R16 — 二采放大倍率 (0.2.1): the latent upscaler's own `scale` multiplier. The
	 * reference graph wires it from a `float` variable (#283, titled 「浮点数」, value 1.5),
	 * so a title test alone cannot find it — the rule traces the upscaler's `scale` /
	 * `mode.scale` input: a literal binds directly, a link binds the source variable's
	 * scalar input (one hop). A node titled 「倍率」/「放大」 stays a fallback for hand-made
	 * graphs. The old behaviour (feed the ResolutionSelector's `megapixel`) is gone: the
	 * slider must not change the second-pass resolution behind the user's back. */
	if (kind === "video") {
		const isLatentUpscaler = (klass) => /(LatentUpscaler|LatentUpscale|UpscaleLatent)/.test(klass);
		const scaleRow = firstOf(rows.filter((row) => isLatentUpscaler(row.class) && /(^|\.)scale$/i.test(row.input)));
		if (scaleRow !== undefined) add(scaleRow, "upscale");
		if (scaleRow === undefined) {
			for (const [id, node] of Object.entries(graph ?? {})) {
				const klass = typeof node?.class_type === "string" ? node.class_type : "";
				if (!isLatentUpscaler(klass)) continue;
				const inputs = node?.inputs;
				if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) continue;
				for (const [input, value] of Object.entries(inputs)) {
					if (!/(^|\.)scale$/i.test(input) || !isLink(value)) continue;
					const sourceId = String(value[0]);
					const sourceInputs = graph?.[sourceId]?.inputs;
					if (sourceInputs === null || typeof sourceInputs !== "object" || Array.isArray(sourceInputs)) continue;
					const sourceRow = firstOf(
						rows.filter((candidate) => {
							if (candidate.node !== sourceId) return false;
							const raw = sourceInputs[candidate.input];
							return raw !== undefined && !isLink(raw) && isScalar(raw);
						}),
					);
					if (sourceRow !== undefined) {
						add(sourceRow, "upscale");
						break;
					}
				}
			}
		}
		if (!bindings.some((binding) => binding.ph === "upscale")) {
			const multiplierRow = firstOf(rows.filter((row) => MULTIPLIER_CLASSES.has(row.class.toLowerCase()) && MULTIPLIER_TITLE_RE.test(row.title)));
			if (multiplierRow !== undefined) add(multiplierRow, "upscale");
		}
	}

	/* t30 — on a detected graph the bypass owns `prompt`. The rules above may still have claimed a
	   prompt widget that is NOT part of the cut set (moss edit's three TextEncodeMOSSImageEdit
	   encoders, whose authored prompt lives inside the node): keeping those bindings would write the
	   caller's text into a spare encoder while the conditioning gets the injected node. One binding
	   survives, first in slot order; every other ph the rules earned stays exactly where it was. */
	if (bypass.detected) {
		const others = bindings.filter((binding) => binding.ph !== "prompt");
		bindings.length = 0;
		bindings.push({ node: bypass.targets[0].injected, input: "value", ph: "prompt" }, ...others);
	}
	return bindings;
}

/**
 * The seed input of the TTS text node itself — IndexTTS puts `seed` on `UnifiedTTSTextNode` (node 3 of
 * the shipped example, an INT that defaults to 1) right beside `text` and `narrator_voice`. A 重抽 has
 * to move it, or the reroll returns the identical clip; a stored entry's binding table may or may not
 * name it (R5 only sees it when it is an unwired constant at analyze time), so the run locates it from
 * the graph instead of trusting the entry. A seed that is WIRED to another node is left alone: that wire
 * is the author's choice, and overriding it would break their seed-control setup.
 */
export function findTtsSeedTarget(graph, nodeClass = TTS_VOICE_NODE) {
	for (const [id, node] of Object.entries(graph ?? {})) {
		const klass = typeof node?.class_type === "string" ? node.class_type : "";
		if (klass.toLowerCase() !== String(nodeClass).toLowerCase()) continue;
		const inputs = node.inputs;
		if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) continue;
		for (const [input, value] of Object.entries(inputs)) {
			if (isLink(value)) continue;
			if (!SEED_NAME_RE.test(input)) continue;
			if (value !== undefined && typeof value !== "number" && typeof value !== "string") continue;
			return { node: id, input };
		}
	}
	return null;
}

/**
 * The speaker input of the TTS text node. IndexTTS keeps it on `narrator_voice` (a COMBO of wav paths),
 * never on an input literally named `voice` — so a kind=tts entry imported before the R11 name-shape fix
 * has no `voice` binding in its stored table at all, and an unbound ph is silently skipped by
 * applyBindings: every row of a 音色矩阵 would then render the graph's own default speaker and the
 * 勾选表 would do nothing. Like findTtsSeedTarget, the run locates the input on the graph instead of
 * trusting the entry: an UNWIRED, non-empty string input, preferring `narrator_voice` and otherwise
 * accepting any input whose name matches VOICE_INPUT_NAME_RE (a pack whose default is "none" still counts
 * — the point is to be able to overwrite it). A voice WIRED to another node is the author's setup and is
 * left alone; returning null keeps the pre-fix behavior byte-for-byte.
 */
export function findTtsVoiceTarget(graph, nodeClass = TTS_VOICE_NODE) {
	const usable = (input, value) => !isLink(value) && typeof value === "string" && value.trim() !== "" && (input === TTS_VOICE_INPUT || VOICE_INPUT_NAME_RE.test(input));
	for (const [id, node] of Object.entries(graph ?? {})) {
		const klass = typeof node?.class_type === "string" ? node.class_type : "";
		if (klass.toLowerCase() !== String(nodeClass).toLowerCase()) continue;
		const inputs = node.inputs;
		if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) continue;
		/* narrator_voice first even if a differently-named voice input comes earlier in the node: that is
		   the one IndexTTS actually reads, and binding the wrong one would be a silent no-op. */
		if (usable(TTS_VOICE_INPUT, inputs[TTS_VOICE_INPUT])) return { node: id, input: TTS_VOICE_INPUT };
		for (const [input, value] of Object.entries(inputs)) {
			if (input === TTS_VOICE_INPUT) continue;
			if (usable(input, value)) return { node: id, input };
		}
	}
	return null;
}

/**
 * T3 (0.6.0) — 「基于主图尺寸」 detection. An entry whose `width`/`height` inputs are WIRED rather than
 * literals/placeholders cannot honour "give me 1024×768": its output size is decided by the picture it
 * edits (LoadImage → ImageScale / easy imageSize → the sampler node), which is exactly what the shipped
 * minimax-h3-edit example does (#178.width/height ← #191 easy imageSize ← #146 ImageScaleToTotalPixels ←
 * #40 LoadImage). Nothing in the plugin can fix that — but it CAN say so, so the model picks a
 * size-controllable entry the moment the user states a size. This is a MARKER only: no runtime sizing
 * changes here (that would collide with T4).
 *
 * The rule is graph-only and deliberately cheap: a size input that is an unwired literal or a `{{ph}}`
 * placeholder is size-controllable by definition, so the answer is decided by looking for a size input
 * whose wire leads, within MAIN_IMAGE_SIZE_HOPS, to an image-loading / resizing / image-size class node.
 * Class names come from an exact set plus the loose fallback the contract names; node titles are user
 * text and are never consulted.
 */
const MAIN_IMAGE_SIZE_HOPS = 3;
/** `width` / `height`, optionally with a leading qualifier (`target_width`, `IMAGE_HEIGHT`, `input.width`). */
const SIZE_INPUT_RE = /^(?:[a-z][a-z0-9]*[._])?(?:width|height)$/i;
/** Class names the loose regex below cannot catch (a loader is not named size / scale / resize). */
const IMAGE_SOURCE_CLASSES = new Set([
	"LoadImage",
	"LoadImageMask",
	"LoadImageBatch",
	"GetImage",
	"ImageSize",
	"easy imageSize",
	"DWPreprocessor",
	"DWPose_Preprocessor",
]);
/** The contract's fallback: ImageScale* / ImageResize / ResizeImage / ImageSize / GetImageSize / … */
const IMAGE_SOURCE_CLASS_RE = /image.*size|resize|scale/i;

const isImageSizeSourceClass = (classType) =>
	typeof classType === "string" && (IMAGE_SOURCE_CLASSES.has(classType) || IMAGE_SOURCE_CLASS_RE.test(classType));

/** The `inputs` object of a node, or null when the node / its inputs are unusable (dirty store graph). */
function inputsOfNode(node) {
	const inputs = node?.inputs;
	return inputs !== null && typeof inputs === "object" && !Array.isArray(inputs) ? inputs : null;
}

/**
 * mainImageSizeOf(graph) -> { mainImageSized: true, sources: [{fromNode, fromInput, classType, hops, node}] } | false
 *
 * `sources` carries EVERY matching ancestor within the hop limit — one row per (size input, hit node) —
 * because the chain itself is the evidence a human or the panel wants to read (#191 easy imageSize and
 * #40 LoadImage are both worth naming, not just the first hit). `hops` is 1 for the direct wire source.
 * Returns the literal `false` (not an empty object) when no size input traces to the image family, which
 * keeps every call site's fast path honest: krea2-t2i's literal width/height, a ResolutionSelector entry,
 * a `{{width}}` placeholder, an empty graph and a graph with no size input all answer `false`.
 * Cycles are safe: each size input walks with its own visited set, so a self-loop or an A→B→A pair
 * terminates; a malformed node (no inputs, non-string class_type, link to a missing id) is skipped,
 * and t29 stops the walk at an opaque node (no class_type at all — an uninstalled custom node)
 * rather than inferring a size chain through a node that cannot run.
 */
export function mainImageSizeOf(graph) {
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return false;
	/* Cheap pre-filter: without a single wired size input there is nothing to trace, and the common
	   (literal-size) entry never allocates a frontier. */
	const starts = [];
	for (const [id, node] of Object.entries(graph)) {
		/* t29: an uninstalled node's width/height are not ours to control — it is dropped or refused
		   before the run, so it cannot be evidence that this entry sizes off the input image. */
		if (isOpaqueNode(node)) continue;
		const inputs = inputsOfNode(node);
		if (inputs === null) continue;
		for (const [input, value] of Object.entries(inputs)) {
			if (!isLink(value) || !SIZE_INPUT_RE.test(input)) continue;
			const sourceId = String(value[0] ?? "");
			if (sourceId === "" || sourceId === String(id)) continue; // self-loop: not an image source
			starts.push({ fromNode: String(id), fromInput: input, sourceId });
		}
	}
	if (starts.length === 0) return false;
	const sources = [];
	for (const start of starts) {
		const seen = new Set([start.fromNode]);
		let frontier = [start.sourceId];
		for (let hop = 1; hop <= MAIN_IMAGE_SIZE_HOPS && frontier.length > 0; hop += 1) {
			const next = [];
			for (const nodeId of frontier) {
				if (seen.has(nodeId)) continue;
				seen.add(nodeId);
				const node = Object.hasOwn(graph, nodeId) ? graph[nodeId] : undefined;
				/* t29: stop AT an opaque node — its own class is unknown, and walking through it would
				   infer a size chain we cannot verify (the conservative answer is "not marked"). */
				if (isOpaqueNode(node)) continue;
				const classType = typeof node?.class_type === "string" ? node.class_type : "";
				if (isImageSizeSourceClass(classType)) {
					sources.push({ fromNode: start.fromNode, fromInput: start.fromInput, classType, hops: hop, node: nodeId });
				}
				const inputs = inputsOfNode(node);
				if (inputs === null) continue;
				for (const value of Object.values(inputs)) {
					if (!isLink(value)) continue;
					const child = String(value[0] ?? "");
					if (child === "" || child === nodeId || seen.has(child)) continue;
					next.push(child);
				}
			}
			frontier = next;
		}
	}
	return sources.length === 0 ? false : { mainImageSized: true, sources };
}

/** The one Chinese sentence every surface (panel row, comfy_inspect, model catalogue) reuses verbatim. */
export const MAIN_IMAGE_SIZE_NOTE = "基于主图尺寸：宽高由输入图/缩放链决定，输出尺寸不可自由指定";

/** The catalogue marker fragment (leading space so it reads like `[stored]` / `[skill]`); single-sourced
    here because the panel legend and tests must spell the token exactly like the prompt does. */
export const MAIN_IMAGE_SIZE_MARK = " [基于主图尺寸]";

/**
 * The GET-row fields for storeRow / inspectWorkflows: the boolean always rides along (a consumer can
 * branch on it without guessing), the note only when it is true (F-36 field discipline — a false row
 * carries no empty prose). Defensive like twoPassEntryFields: an unreadable graph reports the negative
 * instead of breaking the whole workflow list.
 */
export function mainImageSizeEntryFields(graph) {
	try {
		const info = mainImageSizeOf(graph);
		if (info === false) return { mainImageSized: false };
		return { mainImageSized: true, mainImageSizeNote: MAIN_IMAGE_SIZE_NOTE };
	} catch {
		return { mainImageSized: false };
	}
}

/**
 * Apply stored bindings to a graph (in place; the graph is already the tool's own
 * copy). Bindings are lenient: a missing ph keeps the graph's original value, and a
 * binding pointing at a node/input that is gone is skipped rather than fatal — unlike
 * the strict leftover-placeholder check used for yaml entries.
 */
export function applyBindings(graph, bindings, params) {
	if (graph === null || typeof graph !== "object" || !Array.isArray(bindings)) return graph;
	for (const binding of bindings) {
		const ph = binding?.ph;
		const input = binding?.input;
		const node = binding?.node;
		if (typeof ph !== "string" || typeof input !== "string" || typeof node !== "string") continue;
		if (params === null || typeof params !== "object" || params[ph] === undefined) continue;
		const target = graph?.[node];
		if (target === null || typeof target !== "object" || target.inputs === null || typeof target.inputs !== "object") continue;
		if (!(input in target.inputs)) continue;
		/* 0.2.1: these three params are typed even though every other ph is passed through
		 * as-is. aspect_ratio must be one of the node's COMBO enum strings (a bare token is
		 * accepted and expanded), and a multiplier/step count must be a number — ComfyUI
		 * silently drops a graph whose typed input holds a string. */
		let value = params[ph];
		if (ph === "aspect_ratio") {
			const ratio = normalizeAspectRatio(value);
			if (ratio === null) throw new Error(`aspect_ratio must be one of: ${ASPECT_RATIOS.join(" / ")} (got ${JSON.stringify(value)})`);
			value = ratio;
		} else if (ph === "upscale") {
			const number = Number(value);
			if (!Number.isFinite(number) || number < UPSCALE_MIN || number > UPSCALE_MAX) throw new Error(`upscale must be a number ${UPSCALE_MIN}–${UPSCALE_MAX} (got ${JSON.stringify(value)})`);
			value = number;
		} else if (ph === "stage1_steps") {
			const number = Number(value);
			if (!Number.isInteger(number) || number < 0) throw new Error(`stage1_steps must be a non-negative integer (got ${JSON.stringify(value)})`);
			value = number;
		}
		target.inputs[input] = value;
	}
	return graph;
}

/**
 * 0.8.3：列出「工作流里写死的 input/ 文件名」——LoadImage/LoadImageMask/LoadImageBatch 的 `image`
 * 与 VHS_LoadVideo 系节点的 `video`，值是非空、非 None、也不是 `{{…}}` 占位符的字符串。
 *
 * 为什么要它：这些文件名属于**作者机器**的 `ComfyUI/input/`。插件只上传参数里给的参考图，
 * 不会也不该去上传这些预设值；换一台 ComfyUI（或作者清过 input/）就会在 /prompt 校验里报
 * `Invalid image file: …`。这个函数只读、不改图，供 runtime 把校验错误翻译成可执行的提示。
 */
export function presetImageInputs(graph) {
	const out = [];
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return out;
	for (const [nodeId, node] of Object.entries(graph)) {
		const cls = typeof node?.class_type === "string" ? node.class_type.toLowerCase() : "";
		if (!PRESET_IMAGE_CLASSES.has(cls) && !PRESET_VIDEO_CLASSES.has(cls)) continue;
		const inputs = node?.inputs;
		if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) continue;
		for (const key of ["image", "video"]) {
			const value = inputs[key];
			if (typeof value !== "string") continue;
			const trimmed = value.trim();
			if (trimmed === "" || trimmed === "None" || PLACEHOLDER_RE.test(trimmed)) continue;
			out.push({ node: String(nodeId), class: String(node.class_type), input: key, value: trimmed });
		}
	}
	return out;
}

const MEDIA_LOADER_CLASSES = new Set([
	"loadimage",
	"loadimagemask",
	"loadimagebatch",
	"loadaudio",
	"loadaudiofile",
	"vhs_loadvideo",
	"vhs_loadvideopath",
	"loadvideo",
]);
const MEDIA_LOADER_INPUTS = ["image", "audio", "video"];

/**
 * 0.8.4（真机：远端 ComfyUI + 4 张预设参考图）：**没传参数的媒体输入，连节点一起摘掉**。
 *
 * 规则（用户 2026-11-30 定）：「当工作流有 image/audio/video 输入，但模型没有传递参数时，
 * 不管工作流默认是否带文件名，插件都应该把这些输入槽摘掉」。
 *
 * 为什么不能只断下游连线：ComfyUI 的 /prompt 会**校验整张图里的每个节点**（不是只校验输出可达的
 * 节点），所以只要 LoadImage 还留在 prompt 里，它那个指向作者机器 `input/` 的文件名就照样报
 * `Invalid image file` —— 这正是 0.8.2/0.8.3 里「断线不删点」留下的洞。这里的做法是：
 *   1) 找出所有媒体加载节点（LoadImage/LoadImageMask/LoadImageBatch/LoadAudio/VHS_LoadVideo…）；
 *   2) 看它的媒体输入有没有绑定占位符、且这次真的给了参数；给了就保留；
 *   3) 没给的：先删掉所有指向它的连线，再把节点本身从图里删掉（它已经没人读，删点不会影响产物；
 *      若下游因此缺必填输入，ComfyUI 会给出比 `Invalid image file` 清楚得多的报错）。
 *
 * `bindings` 是自动绑定表（`{node, input, ph}`），字面文件名同样会有绑定（R1 规则只看值是不是
 * 字符串），所以「工作流里写着旧文件名」与「写着 {{占位符}}」在这里走同一条路。
 * 返回 `{links, nodes}`：删掉的连线数与节点数（0 表示这张图不需要动）。
 */
export function unlinkUnsuppliedMediaSlots(graph, bindings, params) {
	const result = { links: 0, nodes: 0 };
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return result;
	const hasParam = (ph) => {
		if (params === null || typeof params !== "object") return false;
		const value = params[ph];
		if (value === undefined || value === null) return false;
		return typeof value !== "string" || value.trim() !== "";
	};
	const bound = new Map();
	for (const binding of Array.isArray(bindings) ? bindings : []) {
		if (!binding || typeof binding.node !== "string" || typeof binding.input !== "string") continue;
		bound.set(`${binding.node}\u0000${binding.input}`, String(binding.ph));
	}

	const doomed = [];
	for (const [nodeId, node] of Object.entries(graph)) {
		const cls = typeof node?.class_type === "string" ? node.class_type.toLowerCase() : "";
		if (!MEDIA_LOADER_CLASSES.has(cls)) continue;
		const inputs = node?.inputs;
		if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) continue;
		const mediaInputs = MEDIA_LOADER_INPUTS.filter((key) => Object.hasOwn(inputs, key));
		if (mediaInputs.length === 0) continue;
		/* 一个加载节点只要有任何一个媒体输入被本次参数满足，就当成「在用」，整点保留：
		 * 同一个节点同时吃 image 与 audio 的形态极少，且保留只会多一个可用输入。 */
		const used = mediaInputs.some((key) => {
			const ph = bound.get(`${nodeId}\u0000${key}`);
			return ph !== undefined && hasParam(ph);
		});
		if (!used) doomed.push(String(nodeId));
	}
	if (doomed.length === 0) return result;

	const dying = new Set(doomed);
	for (const node of Object.values(graph)) {
		const inputs = node?.inputs;
		if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) continue;
		for (const [key, value] of Object.entries(inputs)) {
			if (!Array.isArray(value) || value.length === 0) continue;
			if (!dying.has(String(value[0]))) continue;
			delete inputs[key];
			result.links += 1;
		}
	}
	for (const nodeId of doomed) {
		if (Object.hasOwn(graph, nodeId)) {
			delete graph[nodeId];
			result.nodes += 1;
		}
	}
	return result;
}

/**
 * SPEC-megapixel-defaults.md §6: an explicit `size` on a run whose entry binds the ph
 * `megapixel` (a ResolutionSelector-style node) overrides that node instead of letting
 * it decide the resolution. For every node bound to ph `megapixel`, delete each input
 * link whose source is `[node, 0]` (the selector's width) or `[node, 1]` (its height),
 * and write the requested width/height straight into the input that lost its wire —
 * the consumer's own width/height input, because slot 0 IS a width and slot 1 a height.
 * The selector node itself stays in the graph: nothing reads its outputs any more, so
 * it is inert. Runs after width/height land in `params` and before `applyBindings`, so
 * a stored width/height binding (when a graph happens to expose one) lands on an
 * already-unwired input. Returns the number of links touched.
 */
export function bypassResolutionSelector(graph, bindings, params) {
	if (graph === null || typeof graph !== "object" || !Array.isArray(bindings)) return 0;
	const sources = /* @__PURE__ */ new Set();
	for (const binding of bindings) {
		if (binding?.ph !== "megapixel" || typeof binding.node !== "string") continue;
		sources.add(binding.node);
	}
	if (sources.size === 0) return 0;
	const width = params?.width;
	const height = params?.height;
	let touched = 0;
	for (const node of Object.values(graph)) {
		const inputs = node?.inputs;
		if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) continue;
		for (const [key, value] of Object.entries(inputs)) {
			if (!Array.isArray(value) || value.length < 2) continue;
			if (!sources.has(String(value[0]))) continue;
			const slot = Number(value[1]);
			if (slot !== 0 && slot !== 1) continue;
			delete inputs[key];
			touched += 1;
			if (Number.isFinite(width) && slot === 0) inputs[key] = width;
			else if (Number.isFinite(height) && slot === 1) inputs[key] = height;
		}
	}
	return touched;
}

/**
 * Route-layer pre-check for a save payload: every binding must point at an unwired
 * input that exists in the graph, and ph must be a legal placeholder name.
 * Returns human-readable violation strings (empty = acceptable).
 */
/**
 * Is this binding the rewrite-chain bypass's own prompt knob? The id it names exists only in the
 * graph the runtime submits, so `checkBindings` cannot judge it by the stored graph alone.
 */
function injectionBindingOk(graph, node, input) {
	if (typeof input !== "string" || input !== "value") return false;
	const info = detectRewriteChain(graph);
	return info.detected && info.injected.includes(String(node));
}

/**
 * Route-layer pre-check for a save payload: every binding must point at an unwired
 * input that exists in the graph, and ph must be a legal placeholder name.
 * Returns human-readable violation strings (empty = acceptable).
 */
export function checkBindings(graph, bindings) {
	const violations = [];
	if (bindings === undefined) return violations;
	if (!Array.isArray(bindings)) {
		violations.push("bindings must be an array of {node, input, ph}");
		return violations;
	}
	for (const [i, binding] of bindings.entries()) {
		const where = `bindings[${i}]`;
		if (binding === null || typeof binding !== "object") {
			violations.push(`${where} must be an object {node, input, ph}`);
			continue;
		}
		const { node, input, ph } = binding;
		if (typeof node !== "string" || node === "" || typeof input !== "string" || input === "") {
			violations.push(`${where} needs string node and input`);
			continue;
		}
		if (graph?.[node] === undefined) {
			/* t30 — a `prompt` binding at the bypass's injected id is legitimate even though the
			   stored graph has no such node: `materializeRewriteBypass` hangs it on right before
			   submit, which is the whole point of the bypass. Refusing it here would make the one
			   knob that survives an entry un-saveable. */
			if (injectionBindingOk(graph, node, input)) continue;
			violations.push(`${where} node "${node}" is not in the graph`);
			continue;
		}
		const inputs = graph[node]?.inputs;
		if (inputs === null || typeof inputs !== "object" || !(input in inputs)) {
			violations.push(`${where} input "${input}" is not an input of node "${node}"`);
			continue;
		}
		if (Array.isArray(inputs[input])) violations.push(`${where} input "${input}" of node "${node}" is wired to another node`);
		if (typeof ph !== "string" || !PH_RE.test(ph)) violations.push(`${where} ph ${JSON.stringify(ph)} must match ${PH_RE}`);
	}
	return violations;
}

/** Where a rewritten save node puts its artifact: ComfyUI's output dir, under this prefix,
 *  which the plugin then pulls back through /view into its own tmp store. */
export const ASSET_SAVE_PREFIX = "dsh-comfyui/tmp";

/**
 * The plugin's ONE definition of "this node delivers a file". rewriteSavePaths rewrites
 * exactly these, and the runtime's opaque-node pass (§ t29) seeds its reachability closure
 * from the same test, so the two can never drift apart: a node the plugin considers a
 * deliverable sink must not be dropped, and a node it does not consider one is fair game.
 * The `filename_prefix` branch is what catches third-party sinks such as `easy imageSave`
 * or `VHS_VideoCombine`, whose class name says nothing about saving.
 */
export function isDeliverySinkNode(node) {
	if (node === null || typeof node !== "object" || Array.isArray(node)) return false;
	const inputs = node.inputs;
	if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) return false;
	const classType = typeof node.class_type === "string" ? node.class_type : "";
	/* 0.8.5 BUG2: the temp-mode sink rewrite below (rewriteSinksForTempDelivery) converts an
	   image/audio sink into a core preview class — the core class alone would drop out of this
	   test and the plugin would go blind on its own delivery (the t29 opaque pass here seeds its
	   reachability closure from exactly this test). The `dshTempSink` marker is written by the
	   plugin itself when it rewrites a sink, never by an authored workflow, so a marker hit is
	   the plugin's own delivery and nothing else. */
	if (node.properties?.dshTempSink === true) return true;
	return /^SaveImage|SaveVideo|SaveAudio/i.test(classType) || typeof inputs.filename_prefix === "string";
}

/**
 * Redirect every save node into the plugin's asset store (SPEC-assets.md §3). A node counts
 * as a save node when its class matches `/^SaveImage|SaveVideo|SaveAudio/i` or when it has a
 * string `filename_prefix` — the second branch is what catches third-party sinks such as
 * `easy imageSave`, and it also rewrites a prefix the author wrote as `{{...}}` (a string
 * too), which is fine: ComfyUI takes a literal prefix either way. Other inputs are untouched.
 *
 * The graph is modified in place (like `applyBindings`); `rewrites` records every node that
 * changed together with its previous prefix (`from: undefined` when it had none). A node
 * already pointing at the target prefix is left out, so running this twice stays stable.
 */
export function rewriteSavePaths(graph, prefix = ASSET_SAVE_PREFIX) {
	const rewrites = [];
	if (!isApiGraph(graph)) return { graph, rewrites };
	for (const [node, entry] of Object.entries(graph)) {
		/* t29: an opaque node (no class_type — an uninstalled custom node) never runs, so rewriting a
		   `filename_prefix` on it would claim a save-path rewrite that can never produce an artifact. */
		if (isOpaqueNode(entry)) continue;
		if (!isDeliverySinkNode(entry)) continue;
		const inputs = entry.inputs;
		const hadPrefix = typeof inputs.filename_prefix === "string";
		if (hadPrefix && inputs.filename_prefix === prefix) continue;
		rewrites.push({ node, from: hadPrefix ? inputs.filename_prefix : undefined });
		inputs.filename_prefix = prefix;
	}
	return { graph, rewrites };
}

/* 0.8.5 BUG2: the core preview classes a delivery sink becomes when 「ComfyUI 保存副本」 is
   unchecked. They are real core nodes: PreviewImage writes PNG (with the PNG metadata block)
   into ComfyUI's temp dir and reports type "temp", PreviewAudio likewise — which is also why
   audio pays the documented FLAC 128k cost there. */
export const TEMP_SINK_CLASSES = { image: "PreviewImage", audio: "PreviewAudio" };

/**
 * 0.8.5 BUG2 — the temp-mode half of the save-semantics switch. When the user has NOT ticked
 * 「ComfyUI 保存副本」 (settings `saveCopies`, default false), ComfyUI itself must stop filing
 * copies into its own `output/` directory. The plugin never deletes anything ComfyUI-side
 * (立身之本), so the reduction happens by not writing, not by sweeping:
 *   - image sinks   → core `PreviewImage` (same PNG bytes + metadata, no output/ file),
 *   - audio sinks   → core `PreviewAudio` (documented cost: the author's original format is
 *     replaced by the preview's FLAC 128k — stated in the panel note and in README/GUIDE),
 *   - `VHS_VideoCombine` keeps its class and gets `save_output: false` — the same lever the
 *     minimax-h3 author pulls by hand (with the prefix already rewritten by rewriteSavePaths,
 *     the movie lands in `temp/dsh-comfyui/<kind>/<stem>/`),
 *   - latent savers are NEVER touched: `.latent` / `.audio.latent` must stay in `output/`
 *     because the second pass's `LoadLatent` reads them back through ComfyUI itself, and
 *   - core video savers (SaveVideo / SaveWEBM / SaveAnimatedWEBP / SaveAnimatedPNG) take an
 *     `images` input like SaveImage does, but converting them would deliver stills instead of
 *     a movie — they keep the authored output copy (prefix already rewritten).
 * There is deliberately NO ComfyUI version probing here: an unchecked box on an old ComfyUI
 * leaves temp files behind (README/GUIDE 已知限制) — the exit is the visible switch, not a
 * version gate.
 *
 * Every converted node is marked `properties.dshTempSink = true`: that marker is what keeps
 * `isDeliverySinkNode` recognising the delivery (see the marker branch above) and what keeps
 * `previewNodeIdsFromGraph` (lib/runtime.js) from treating the plugin's own temp sink as an
 * author preview node to be dropped — the 0.6.0 "3 draws shown as 4/3" fix must not swallow
 * the delivery it was not pointed at. Conversion runs AFTER rewriteSavePaths and replaces the
 * node's inputs wholesale with the single wired input the core class takes (the core class
 * has no `filename_prefix` input; the prefix was only ever there for the output-copy mode).
 * The graph is modified in place; `converted` records `{ node, from }` per changed node and
 * stays empty on a second pass (stable).
 */
export function rewriteSinksForTempDelivery(graph) {
	const converted = [];
	if (!isApiGraph(graph)) return { graph, converted };
	for (const [node, entry] of Object.entries(graph)) {
		if (isOpaqueNode(entry)) continue;
		const inputs = entry.inputs;
		if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) continue;
		const classType = typeof entry.class_type === "string" ? entry.class_type : "";
		/* latent stays in output/ by design — the second pass reads it back (LoadLatent). */
		if (/SaveLatent/i.test(classType)) continue;
		if (/VHS_VideoCombine/i.test(classType)) {
			if (inputs.save_output !== false) {
				converted.push({ node, from: classType });
				inputs.save_output = false;
			}
			continue;
		}
		/* core video savers have no temp lever (see the block comment). */
		if (/^(SaveVideo|SaveWEBM|SaveAnimatedWEBP|SaveAnimatedPNG)/i.test(classType)) continue;
		/* already a core preview class: an AUTHOR's own preview node must stay exactly as
		   authored — 0.6.0's "3 draws shown as 4/3" fix relies on preview-class outputs being
		   dropped by collectOutputs, and a marker added here would turn the author's preview
		   into a counted delivery again. An already-converted node is also stable here (it
		   carries the marker and is a preview class), so re-runs never rewrite it. */
		if (entry.properties?.dshTempSink === true) continue;
		if (/^Preview/i.test(classType)) continue;
		const wiredImages = Array.isArray(inputs.images) && inputs.images.length >= 2;
		const wiredAudio = Array.isArray(inputs.audio) && inputs.audio.length >= 2;
		let nextClass = "";
		if (/^SaveAudio/i.test(classType) || (!/^SaveImage/i.test(classType) && wiredAudio && !wiredImages)) nextClass = TEMP_SINK_CLASSES.audio;
		else if (/^SaveImage/i.test(classType) || wiredImages) nextClass = TEMP_SINK_CLASSES.image;
		if (nextClass === "") continue;
		const payloadKey = nextClass === TEMP_SINK_CLASSES.image ? "images" : "audio";
		/* the link must exist before we swap the class — a broken sink keeps its authored shape */
		if (!Array.isArray(inputs[payloadKey])) continue;
		entry.class_type = nextClass;
		entry.inputs = { [payloadKey]: inputs[payloadKey] };
		entry.properties = { ...(typeof entry.properties === "object" && entry.properties !== null ? entry.properties : {}), dshTempSink: true };
		converted.push({ node, from: classType });
	}
	return { graph, converted };
}

/**
 * 0.8.5 BUG2 — the keep-copies half of the save-semantics switch for video. `VHS_VideoCombine`
 * only writes its movie into ComfyUI's own `output/` when `save_output` is true, and authors
 * tick it OFF for preview graphs (the shipped minimax-h3 sets `save_output: false`) — which is
 * exactly why that workflow leaves no copy in output today. So when 「ComfyUI 保存副本」 IS
 * ticked, the plugin forces `save_output: true` on every VHS sink; the filename_prefix was
 * already moved under `dsh-comfyui/<kind>/<stem>` by rewriteSavePaths in the same step. There
 * is no ComfyUI version probing and nothing is deleted; latent savers are not touched —
 * `.latent` stays in `output/` in BOTH modes (the second pass's LoadLatent reads it).
 */
export function forceVideoCombineSaveOutput(graph) {
	const flipped = [];
	if (!isApiGraph(graph)) return { graph, flipped };
	for (const [node, entry] of Object.entries(graph)) {
		if (isOpaqueNode(entry)) continue;
		const inputs = entry.inputs;
		if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) continue;
		const classType = typeof entry.class_type === "string" ? entry.class_type : "";
		if (!/VHS_VideoCombine/i.test(classType)) continue;
		if (inputs.save_output !== true) {
			flipped.push({ node, from: inputs.save_output === false ? "false" : "absent" });
			inputs.save_output = true;
		}
	}
	return { graph, flipped };
}

/* ------------------------------------------------------------------ */
/* entry metadata: tags / order / skill (SPEC-workflow-tags.md §1-§2)  */
/* ------------------------------------------------------------------ */

/**
 * Lenient normalisation for values that are already on disk (a hand-edited index.json must
 * never break the plugin): trim, drop blanks/over-long items, dedupe case-insensitively,
 * cap at TAG_MAX_COUNT. Input validation uses `validateTags` instead — it refuses loudly.
 */
export function normalizeTags(value) {
	if (!Array.isArray(value)) return [];
	const seen = /* @__PURE__ */ new Set();
	const out = [];
	for (const raw of value) {
		if (typeof raw !== "string") continue;
		const tag = raw.trim();
		if (tag === "" || tag.length > TAG_MAX_LEN) continue;
		const key = tag.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(tag);
		if (out.length >= TAG_MAX_COUNT) break;
	}
	return out;
}

/** Strict check for a save/meta payload (§1). Every message names `tags` (the client shows it verbatim). */
export function validateTags(value) {
	if (!Array.isArray(value)) throw new WorkflowValidationError("tags must be an array of up to 8 strings");
	if (value.length > TAG_MAX_COUNT) throw new WorkflowValidationError(`tags must be an array of up to ${TAG_MAX_COUNT} strings (got ${value.length})`);
	const seen = /* @__PURE__ */ new Set();
	const out = [];
	for (const [i, raw] of value.entries()) {
		if (typeof raw !== "string") throw new WorkflowValidationError(`tags[${i}] must be a string`);
		const tag = raw.trim();
		if (tag.length < TAG_MIN_LEN) throw new WorkflowValidationError(`tags[${i}] must not be empty (${TAG_MIN_LEN}..${TAG_MAX_LEN} characters after trimming)`);
		if (tag.length > TAG_MAX_LEN) throw new WorkflowValidationError(`tags[${i}] must be at most ${TAG_MAX_LEN} characters after trimming (got ${tag.length})`);
		const key = tag.toLowerCase();
		if (seen.has(key)) continue; // §1: duplicates are dropped, case-insensitively
		seen.add(key);
		out.push(tag);
	}
	return out;
}

/** §1: `order` is any finite number (negatives allowed, so a favourite can sit above the panel's output). */
export function validateOrder(value) {
	if (typeof value !== "number" || !Number.isFinite(value)) throw new WorkflowValidationError("order must be a finite number");
	return value;
}

/** §1: the skill file lives at `<store>/skills/<kind>/<name>.md`; the index stores this POSIX path. */
export function skillFileOf(kind, name) {
	return ["skills", kind, `${name}.md`].join("/");
}

/** Only ever accept a skill path this module wrote: anything else (traversal, absolute, weird
 *  extension) is dropped rather than resolved, so a hand-edited index cannot point at a file outside the store. */
export function sanitizeSkillPath(value) {
	if (typeof value !== "string") return null;
	if (value.includes("..") || value.includes("\\")) return null;
	return /^skills\/[a-z]+\/[A-Za-z0-9._-]+\.md$/.test(value) ? value : null;
}

/**
 * §2: the one ordering list/pick share — `order` ascending, then name (so a re-save or a
 * hand-edited index stays stable). Entries without a numeric order take the implicit slot
 * `DEFAULT_ORDER_BASE + 传入位置`, which is the yaml rule when callers pass the profile list.
 */
export function orderEntries(entries) {
	const rows = [];
	for (const [index, entry] of entries.entries()) {
		rows.push({
			entry,
			order: Number.isFinite(entry?.order) ? entry.order : DEFAULT_ORDER_BASE + index,
			name: String(entry?.name ?? ""),
		});
	}
	rows.sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	return rows.map((row) => row.entry);
}

/**
 * §4: the ONE text normalization a skill file goes through on the way in and on the way out —
 * strip a leading BOM, fold CRLF/CR to LF. putSkill writes with it, getSkill reads with it, and
 * the settings export reads with it, so an exported `text` is byte-for-byte what getSkill would
 * hand the model. Extracted on 0.8.6 需求③ for exactly that reason.
 */
export function normalizeSkillText(text) {
	return String(text).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * A skill must survive a UTF-8 write round-trip: NUL and unpaired surrogates would silently
 * turn into U+FFFD on disk, so they are refused (§4 "非 UTF-8 文本拒绝"). Paired surrogates
 * (astral text, emoji) are fine.
 */
export function isUtf8PlainText(text) {
	if (typeof text !== "string") return false;
	if (text.includes("\u0000")) return false;
	return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
}

/* ------------------------------------------------------------------ */
/* the store                                                           */
/* ------------------------------------------------------------------ */

/**
 * @param {string} storeDir absolute directory — the plugin DATA dir's store root
 *   (`<数据目录>/store`, resolved by lib/data-dir.js: resolveDataDir / storeDirFor; NOT the package dir,
 *   which npm/pnpm replaces on every plugin update — see #19)
 * @param {{ log?: { warn: (...args: any[]) => void } }} [options]
 * @returns {{
 *   dir: string,
 *   indexPath: string,
 *   list: () => Array<{name:string,kind:string,file:string,defaults:Record<string,any>,bindings:any[],updatedAt:string,tags:string[],order:number,skill:string|null}>,
 *   get: (name: string) => ({name:string,kind:string,file:string,defaults:Record<string,any>,bindings:any[],updatedAt:string,tags:string[],order:number,skill:string|null} | null),
 *   save: (entry: {name:string,kind:string,graph:any,bindings?:any[],defaults?:Record<string,any>,tags?:string[],order?:number}) => {name:string,kind:string,file:string,defaults:Record<string,any>,bindings:any[],updatedAt:string,tags:string[],order:number,skill:string|null},
 *   remove: (name: string) => boolean,
 *   graphOf: (name: string) => any,
 *   updateMeta: (name: string, patch: {tags?:string[],order?:number,skill?:string|null}) => any,
 *   renameEntry: (from: string, to: string) => ({name:string,kind:string,file:string,skill:string|null} | null),
 *   getSkill: (name: string) => ({name:string,kind:string,path:string,absPath:string,text:string} | null),
 *   putSkill: (name: string, text: string) => ({name:string,kind:string,path:string,absPath:string,bytes:number} | null),
 *   delSkill: (name: string) => ({found:boolean,deleted:boolean}),
 *   listSkillFiles: () => Array<{path:string,absPath:string,bytes:number}>,
 *   readSkillFile: (path: string) => ({path:string,absPath:string,text:string} | null),
 *   putSkillFile: (path: string, text: string) => ({path:string,absPath:string,bytes:number}),
 *   absOf: (file: string) => string,
 * }}
 */
export function createWorkflowStore(storeDir, options = {}) {
	const log = options.log ?? console;
	const indexPath = join(storeDir, "index.json");

	/** Catalogue as a plain object map; missing/corrupt → empty store (warn only). */
	function readIndex() {
		if (!existsSync(indexPath)) return {};
		let raw;
		try {
			raw = readFileSync(indexPath, "utf8");
		} catch (error) {
			log.warn(`[comfyui] cannot read ${indexPath}: ${error instanceof Error ? error.message : error}`);
			return {};
		}
		if (raw.trim() === "") return {};
		let parsed;
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			log.warn(`[comfyui] store/index.json is not valid JSON, treating the store as empty: ${error instanceof Error ? error.message : error}`);
			return {};
		}
		const entries = parsed !== null && typeof parsed === "object" ? parsed.entries : undefined;
		if (entries === null || typeof entries !== "object" || Array.isArray(entries)) {
			log.warn(`[comfyui] store/index.json must hold {"entries": {name: {...}}}, treating the store as empty`);
			return {};
		}
		return entries;
	}

	/* writeIndex is the only index writer. The profileOrder tier that once made yaml entries
	   ↑/↓-orderable was removed on 2026-11-18 together with the yaml mechanism (store-only);
	   a leftover "profileOrder" key in an old index.json is dropped by the next rewrite. */
	function writeIndex(entries) {
		try {
			mkdirSync(storeDir, { recursive: true });
			writeFileSync(indexPath, `${JSON.stringify({ entries }, null, 2)}\n`, "utf8");
		} catch (error) {
			throw new Error(`cannot write ${indexPath}: ${error instanceof Error ? error.message : error}`);
		}
	}

	/** Always POSIX-style relative to storeDir, so index.json stays portable. */
	function graphFile(kind, name) {
		return ["workflows", kind, `${name}.json`].join("/");
	}

	function absoluteOf(file) {
		return join(storeDir, ...String(file).split("/"));
	}

	function toMeta(name, entry, position = 0) {
		if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
		if (!WORKFLOW_KINDS.includes(entry.kind)) {
			log.warn(`[comfyui] stored workflow "${name}" has an unknown kind ${JSON.stringify(entry.kind)} — ignored`);
			return null;
		}
		const skill = sanitizeSkillPath(entry.skill);
		return {
			name,
			kind: entry.kind,
			file: typeof entry.file === "string" && entry.file !== "" ? entry.file : graphFile(entry.kind, name),
			defaults: entry.defaults !== null && typeof entry.defaults === "object" && !Array.isArray(entry.defaults) ? entry.defaults : {},
			bindings: Array.isArray(entry.bindings) ? entry.bindings : [],
			updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : "",
			// SPEC-workflow-tags.md §1: an entry written before tags/order/skill existed reads back
			// with the defaults the save path would have given it, so old stores behave normally.
			tags: normalizeTags(entry.tags),
			order: Number.isFinite(entry.order) ? entry.order : DEFAULT_ORDER_BASE + position,
			skill,
			// SPEC per-workflow megapixel / draw count (0.6.0 需求⑦): the per-entry override
			// rides next to skill. An entry written before the key existed — every 0.5.0 store
			// — reads back as null, meaning "follow the global settings", i.e. exactly how it
			// behaved then. Read LENIENTLY here (list()/get() must not die on one hand-edited
			// row); the strict validator runs on every write path instead.
			settings: sanitizeEntrySettings(entry.settings, entry.kind, log),
			// SPEC 0.6.2 需求②（t30）: the rewrite-chain bypass metadata, stored at save time. Read
			// LENIENTLY here like `settings` — an entry saved before 0.6.2, or a hand-edited row, reads
			// back as null (= no chain info), and every consumer treats null as 0.6.1 behaviour.
			rewriteBypass: sanitizeBypassMeta(entry.rewriteBypass),
			// 0.8.6 R6: a graph-derived marker. It is never inferred here (toMeta has no graph);
			// the strict writer derives it from the saved graph, and a hand-edited row that says
			// `true` without a sensible cap reads back with the family ceiling instead of dying.
			...(entry.multiImageInput === true
				? {
					multiImageInput: true,
					imageSlotMax: Number.isInteger(entry.imageSlotMax) && entry.imageSlotMax >= 1 && entry.imageSlotMax <= MULTI_IMAGE_MAX ? entry.imageSlotMax : MULTI_IMAGE_MAX,
				}
				: {}),
		};
	}

	/** Catalogue in panel order (§2): order ascending, then name. */
	function list() {
		const out = [];
		let position = 0;
		for (const [name, entry] of Object.entries(readIndex())) {
			const meta = toMeta(name, entry, position);
			position += 1;
			if (meta !== null) out.push(meta);
		}
		return orderEntries(out);
	}

	function get(name) {
		if (typeof name !== "string") return null;
		const entries = readIndex();
		if (!Object.hasOwn(entries, name)) return null;
		return toMeta(name, entries[name], Object.keys(entries).indexOf(name));
	}

	function graphOf(name) {
		const meta = get(name);
		if (meta === null) return null;
		const path = absoluteOf(meta.file);
		let raw;
		try {
			raw = readFileSync(path, "utf8");
		} catch (error) {
			log.warn(`[comfyui] cannot read stored graph ${path}: ${error instanceof Error ? error.message : error}`);
			return null;
		}
		try {
			const graph = JSON.parse(raw);
			if (graph === null || typeof graph !== "object" || Array.isArray(graph)) throw new Error("not an object");
			return graph;
		} catch (error) {
			log.warn(`[comfyui] stored graph ${path} is not valid JSON: ${error instanceof Error ? error.message : error}`);
			return null;
		}
	}

	function save({ name, kind, graph, bindings = [], defaults = {}, tags, order, settings }) {
		if (typeof name !== "string" || !NAME_RE.test(name)) {
			throw new WorkflowValidationError(`name must match ${NAME_RE} (letters/digits start, then letters/digits/._-, max 64)`);
		}
		if (!WORKFLOW_KINDS.includes(kind)) throw new WorkflowValidationError(`kind must be one of ${WORKFLOW_KINDS.join(" | ")}`);
		if (!isApiGraph(graph)) {
			/* t29: the copy names what actually fails now, and what to do about a node ComfyUI exported
			   without class_type (an uninstalled custom node): keep it — the plugin stores it and skips
			   it at run time — or add the class in a text editor / delete the node in the panel. */
			throw new WorkflowValidationError("graph must be a ComfyUI API-format object ({\"470\": {class_type, inputs}, …}) — export it with ComfyUI's \"Save (API format)\", and give every node an inputs object. A node may omit class_type: that is how ComfyUI exports a custom node this install does not have, and the plugin keeps it and refuses to run it. An empty graph ({}) is not a workflow.");
		}
		if (!Array.isArray(bindings)) throw new WorkflowValidationError("bindings must be an array of {node, input, ph}");
		if (defaults === null || typeof defaults !== "object" || Array.isArray(defaults)) throw new WorkflowValidationError("defaults must be a JSON object like {\"steps\": 25}");
		// §1: tags/order ride along with a save, and an omitted one keeps whatever is stored —
		// re-saving a graph must not silently wipe the tags the panel set through /workflows/meta.
		const nextTags = tags === undefined ? undefined : validateTags(tags);
		if (order !== undefined) validateOrder(order);
		// SPEC per-workflow megapixel / draw count (0.6.0 需求⑦): `settings` rides along with a
		// save exactly like tags/order do — an omitted one keeps whatever is already stored, so
		// re-saving a graph (which rewrites the whole index record below) cannot silently drop
		// the entry's own megapixel / 重抽数. A supplied value goes through the strict validator
		// in lib/settings.js and a bad one throws out of the save — the route answers 400, and
		// nothing is written: an out-of-range number is never quietly clamped into range, and
		// the check runs BEFORE the graph file is touched so a rejected save leaves no trace.
		if (settings !== undefined) normalizeEntrySettings(settings, kind);

		const file = graphFile(kind, name);
		const target = absoluteOf(file);
		/* 0.8.6 R6 (t16 需求6): imported edit graphs are normalized BEFORE the graph is written, so
		 * the file on disk and index.json agree. Only a graph with a valid owner is touched; the
		 * function is idempotent (a second save is a byte no-op). */
		const multiImageRebind = kind === "edit" ? rebindMultiImageInputs(graph, kind) : { changed: false, truncated: 0, info: null };
		void multiImageRebind;
		const multiImage = multiImageEntryFields(graph, kind);
		try {
			mkdirSync(join(target, ".."), { recursive: true });
			writeFileSync(target, `${JSON.stringify(graph, null, 2)}\n`, "utf8");
		} catch (error) {
			throw new Error(`cannot write ${target}: ${error instanceof Error ? error.message : error}`);
		}
		const entries = readIndex();
		const previous = entries[name];
		const previousSkill = sanitizeSkillPath(previous?.skill);
		const savedTags = nextTags ?? normalizeTags(previous?.tags);
		const savedOrder = order !== undefined
			? validateOrder(order)
			: Number.isFinite(previous?.order)
				? previous.order
				: DEFAULT_ORDER_BASE + Object.keys(entries).length;
		// settings follows the same "omitted keeps the stored value" rule as tags/order, so the
		// wholesale index-record rebuild below cannot drop an entry's own megapixel / 重抽数.
		// A re-save that ALSO changes kind re-checks the kept override: an entry moved to `tts`
		// (no pixel size, and its own draw path) drops it rather than carrying a meaningless
		// mp/count into a kind that cannot use them.
		const savedSettings = settings === undefined
			? sanitizeEntrySettings(previous?.settings, kind, log)
			: normalizeEntrySettings(settings, kind);
		const updatedAt = new Date().toISOString();
		const record = { kind, file, defaults, bindings, updatedAt, tags: savedTags, order: savedOrder };
		if (previousSkill !== null) record.skill = previousSkill; // §4: a re-save keeps the skill and its file
		// No override ⇒ write NO key at all. Absent is exactly the state every 0.5.0 entry is in,
		// so index.json stays byte-identical for entries nobody opted in on (acceptance ⑤).
		if (savedSettings !== null) record.settings = savedSettings;
		// SPEC 0.6.2 需求②（t30）: the bypass metadata is derived from THIS save's graph, never taken
		// from the caller — a user cannot claim a bypass the graph does not have, and a graph that
		// changes shape gets fresh metadata on the next save. No chain ⇒ NO key at all, so index.json
		// stays byte-identical for every entry without a rewrite chain (and for every 0.6.1 entry).
		const bypass = rewriteBypassEntryFields(graph).rewriteBypass;
		if (bypass !== null) record.rewriteBypass = bypass;
		/* 0.8.6 R6: same "absent unless real" contract as settings/rewriteBypass — an unmarked
		 * entry writes no key, so index.json stays byte-identical for every old workflow. */
		if (multiImage.multiImageInput === true) {
			record.multiImageInput = true;
			record.imageSlotMax = multiImage.imageSlotMax;
		}
		entries[name] = record;
		writeIndex(entries);
		// a re-save under a different kind leaves the old graph file behind: drop it
		if (previous !== undefined && typeof previous?.file === "string" && previous.file !== file) {
			try {
				rmSync(absoluteOf(previous.file), { force: true });
			} catch (error) {
				log.warn(`[comfyui] cannot delete superseded graph ${absoluteOf(previous.file)}: ${error instanceof Error ? error.message : error}`);
			}
		}
		return { name, kind, file, defaults, bindings, updatedAt, tags: savedTags, order: savedOrder, skill: previousSkill, settings: savedSettings, rewriteBypass: bypass };
	}

	/** §2a: metadata-only write (tags / order / skill / settings) — the graph file is never touched. */
	function updateMeta(name, { tags, order, skill, settings } = {}) {
		if (typeof name !== "string") return null;
		const entries = readIndex();
		if (!Object.hasOwn(entries, name)) return null;
		const position = Object.keys(entries).indexOf(name);
		const meta = toMeta(name, entries[name], position);
		if (meta === null) return null;
		const record = { ...entries[name] };
		record.tags = tags === undefined ? meta.tags : validateTags(tags);
		record.order = order === undefined ? meta.order : validateOrder(order);
		if (skill === null) delete record.skill;
		else if (skill === undefined) {
			if (meta.skill === null) delete record.skill;
			else record.skill = meta.skill;
		} else {
			const clean = sanitizeSkillPath(skill);
			if (clean === null) throw new WorkflowValidationError(`skill must be a store-relative path like ${skillFileOf(meta.kind, meta.name)}`);
			record.skill = clean;
		}
		// SPEC per-workflow megapixel / 重抽数 (0.6.0 需求⑦): the metadata route's partial-patch
		// semantics apply verbatim — `undefined` keeps the stored override (a tag edit must not
		// wipe it), `null` deletes the key so the entry goes back to following the global
		// settings, and any other value must pass the strict validator, checked against the
		// entry's OWN kind (which is how a tts entry can never acquire one).
		if (settings !== undefined) {
			const clean = normalizeEntrySettings(settings, record.kind);
			if (clean === null) delete record.settings;
			else record.settings = clean;
		} else if (Object.hasOwn(record, "settings")) {
			const kept = sanitizeEntrySettings(record.settings, record.kind, log);
			if (kept === null) delete record.settings;
			else record.settings = kept;
		}
		entries[name] = record;
		writeIndex(entries);
		return toMeta(name, record, position);
	}

	/** Move one stored file (graph or skill) to a new store-relative path; throws on a real failure. */
	function moveStoredFile(fromRel, toRel, tolerateMissing) {
		if (fromRel === toRel) return true;
		const src = absoluteOf(fromRel);
		const dst = absoluteOf(toRel);
		try {
			mkdirSync(join(dst, ".."), { recursive: true });
			renameSync(src, dst);
			return true;
		} catch (error) {
			if (tolerateMissing && error?.code === "ENOENT") {
				log.warn(`[comfyui] cannot rename ${src} -> ${dst}: source missing`);
				return false;
			}
			throw new Error(`cannot rename ${src} -> ${dst}: ${error instanceof Error ? error.message : error}`);
		}
	}

	/**
	 * §2a: rename a stored entry — index key, graph file and skill file all follow, and
	 * tags/order/defaults/bindings/updatedAt travel untouched. Returns null when `from` is not
	 * a stored entry or `to` is taken (the route turns those into 404 / 409 with their own wording).
	 */
	function renameEntry(from, to) {
		if (typeof from !== "string" || typeof to !== "string" || !NAME_RE.test(to)) return null;
		const entries = readIndex();
		if (!Object.hasOwn(entries, from) || Object.hasOwn(entries, to)) return null;
		const position = Object.keys(entries).indexOf(from);
		const meta = toMeta(from, entries[from], position);
		if (meta === null) return null;
		const file = graphFile(meta.kind, to);
		moveStoredFile(meta.file, file, false);
		let skill = meta.skill;
		if (skill !== null) {
			const nextSkill = skillFileOf(meta.kind, to);
			moveStoredFile(skill, nextSkill, true);
			skill = nextSkill;
		}
		const record = { ...entries[from], file };
		if (skill === null) delete record.skill;
		else record.skill = skill;
		delete entries[from];
		entries[to] = record;
		writeIndex(entries);
		return { name: to, kind: meta.kind, file, skill };
	}

	/** §4: read a stored skill, or null when the entry has none (a missing file warns). The text is
	 *  the on-disk bytes read the way every skill reader wants them: BOM stripped, CRLF folded to LF. */
	function getSkill(name) {
		const meta = get(name);
		if (meta === null || meta.skill === null) return null;
		const absPath = absoluteOf(meta.skill);
		let text;
		try {
			text = normalizeSkillText(readFileSync(absPath, "utf8"));
		} catch (error) {
			log.warn(`[comfyui] cannot read skill ${absPath}: ${error instanceof Error ? error.message : error}`);
			return null;
		}
		return { name: meta.name, kind: meta.kind, path: meta.skill, absPath, text };
	}

	/**
	 * §4: write `<store>/skills/<kind>/<name>.md` (BOM stripped, CRLF folded to LF) and point the
	 * entry's `skill` field at it. Size and encoding are refused with WorkflowValidationError (400).
	 */
	function putSkill(name, text) {
		const meta = get(name);
		if (meta === null) return null;
		if (!isUtf8PlainText(text)) {
			throw new WorkflowValidationError("skill text must be UTF-8 text (no NUL bytes and no unpaired surrogates)");
		}
		const normalized = normalizeSkillText(text);
		const bytes = Buffer.byteLength(normalized, "utf8");
		if (bytes > MAX_SKILL_FILE_BYTES) {
			throw new WorkflowValidationError(`skill file too large (max ${MAX_SKILL_FILE_BYTES} bytes)`);
		}
		const path = meta.skill ?? skillFileOf(meta.kind, meta.name);
		const absPath = absoluteOf(path);
		try {
			mkdirSync(join(absPath, ".."), { recursive: true });
			writeFileSync(absPath, normalized, "utf8");
		} catch (error) {
			throw new Error(`cannot write ${absPath}: ${error instanceof Error ? error.message : error}`);
		}
		if (meta.skill !== path) updateMeta(meta.name, { skill: path });
		return { name: meta.name, kind: meta.kind, path, absPath, bytes };
	}

	/**
	 * 0.8.6 需求③: the skills half of the settings export. Every `.md` under `<store>/skills`,
	 * enumerated from the FILE TREE rather than from index.json, because an importable package has
	 * to carry what is actually on disk — including a file an entry stopped pointing at. Paths come
	 * back store-relative and POSIX (`skills/<kind>/<name>.md`), and only paths sanitizeSkillPath
	 * accepts are listed: a stray file deeper in the tree is skipped instead of exported as a path
	 * the import would refuse. Unreadable directories simply yield nothing.
	 */
	function listSkillFiles() {
		const found = [];
		const walk = (dir, prefix) => {
			let rows;
			try {
				rows = readdirSync(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const row of rows) {
				const absPath = join(dir, row.name);
				const rel = prefix === "" ? row.name : `${prefix}/${row.name}`;
				if (row.isDirectory()) {
					walk(absPath, rel);
					continue;
				}
				if (!row.isFile() || !row.name.endsWith(".md") || sanitizeSkillPath(rel) === null) continue;
				let bytes = 0;
				try {
					bytes = statSync(absPath).size;
				} catch {
					// a file that vanished between listing and stat: bytes:0, and the reader reports it
				}
				found.push({ path: rel, absPath, bytes });
			}
		};
		walk(absoluteOf("skills"), "skills");
		found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
		return found;
	}

	/**
	 * 0.8.6 需求③: read one skill file BY PATH (not by entry name) with exactly getSkill's
	 * normalization, so an exported text and an imported text round-trip byte-identically.
	 * Refuses a path outside the skills/<kind>/<name>.md shape (null), warns on a read error (null).
	 */
	function readSkillFile(path) {
		const safe = sanitizeSkillPath(path);
		if (safe === null) return null;
		const absPath = absoluteOf(safe);
		let text;
		try {
			text = normalizeSkillText(readFileSync(absPath, "utf8"));
		} catch (error) {
			log.warn(`[comfyui] cannot read skill ${absPath}: ${error instanceof Error ? error.message : error}`);
			return null;
		}
		return { path: safe, absPath, text };
	}

	/**
	 * 0.8.6 需求③: write one skill file BY PATH — the import half of the settings package. Same
	 * three refusals as putSkill (path shape, UTF-8 text, size cap) with the same
	 * WorkflowValidationError messages, and the same normalization on the way to disk. Deliberately
	 * does NOT touch index.json: an imported file whose entry has not arrived yet stays orphaned on
	 * disk, and re-attaching it to an entry stays the user's explicit act (the preset route, or the
	 * client's upload).
	 */
	function putSkillFile(path, text) {
		const safe = sanitizeSkillPath(path);
		if (safe === null) {
			throw new WorkflowValidationError(`skill path must be store-relative like skills/<kind>/<name>.md (got ${JSON.stringify(String(path ?? ""))})`);
		}
		if (!isUtf8PlainText(text)) {
			throw new WorkflowValidationError("skill text must be UTF-8 text (no NUL bytes and no unpaired surrogates)");
		}
		const normalized = normalizeSkillText(text);
		const bytes = Buffer.byteLength(normalized, "utf8");
		if (bytes > MAX_SKILL_FILE_BYTES) {
			throw new WorkflowValidationError(`skill file too large (max ${MAX_SKILL_FILE_BYTES} bytes)`);
		}
		const absPath = absoluteOf(safe);
		try {
			mkdirSync(join(absPath, ".."), { recursive: true });
			writeFileSync(absPath, normalized, "utf8");
		} catch (error) {
			throw new Error(`cannot write ${absPath}: ${error instanceof Error ? error.message : error}`);
		}
		return { path: safe, absPath, bytes };
	}

	/** §4: delete the skill file and clear the field. Idempotent — a second call reports deleted:false. */
	function delSkill(name) {
		const meta = get(name);
		if (meta === null) return { found: false, deleted: false };
		if (meta.skill === null) return { found: true, deleted: false };
		try {
			rmSync(absoluteOf(meta.skill), { force: true });
		} catch (error) {
			log.warn(`[comfyui] cannot delete skill ${absoluteOf(meta.skill)}: ${error instanceof Error ? error.message : error}`);
		}
		updateMeta(meta.name, { skill: null });
		return { found: true, deleted: true };
	}

	function remove(name) {
		if (typeof name !== "string") return false;
		const entries = readIndex();
		const meta = toMeta(name, entries[name], Object.keys(entries).indexOf(name));
		if (meta === null) return false;
		delete entries[name];
		writeIndex(entries);
		try {
			rmSync(absoluteOf(meta.file), { force: true });
		} catch (error) {
			log.warn(`[comfyui] cannot delete stored graph for "${name}": ${error instanceof Error ? error.message : error}`);
		}
		// the skill md belongs to this entry: leaving it behind would strand a file nothing lists
		if (meta.skill !== null) {
			try {
				rmSync(absoluteOf(meta.skill), { force: true });
			} catch (error) {
				log.warn(`[comfyui] cannot delete skill for "${name}": ${error instanceof Error ? error.message : error}`);
			}
		}
		return true;
	}

	return { dir: storeDir, indexPath, list, get, save, remove, graphOf, updateMeta, renameEntry, getSkill, putSkill, delSkill, listSkillFiles, readSkillFile, putSkillFile, absOf: absoluteOf };
}
