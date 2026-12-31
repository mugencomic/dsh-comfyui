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
/* 0.9.9 需求②: the upscale target window lives in lib/pixels.js next to the other pixel windows,
   so PARAM_OPTIONS below and lib/settings.js's UPSCALE_KEYS cannot drift apart. */
import { UPSCALE_DEFAULT_MP, UPSCALE_MAX_MP, UPSCALE_MIN_MP, UPSCALE_MULT_MAX, UPSCALE_MULT_MIN } from "./pixels.js";

/** Kinds a workflow entry can serve (one per comfy_* tool family). */
/* 0.9.6 需求②: `inpaint` (局部重绘) sits next to `edit` because that is how the panel tabs and the
   tool family read: an inpaint entry IS an image-editing graph, the only difference being that the
   plugin keeps a mask source wired into it (lib/inpaint.js). Every kind whitelist in the repo derives
   from this array (lib/inspect.js, lib/routes/settings.js, lib/workflow-migrate.js, the 400 texts in
   lib/routes/workflows.js, the index.js catalogue loop), so the new kind propagates to all of them by
   construction. Inserted after `edit` and before `outpaint` on purpose: the two pins that read the
   catalogue line order (tests/verify-rebuilt-taskc-index.mjs:217 / :278) keep their relative order. */
/* 0.9.9 需求②: `upscale` (高清修复) is APPENDED at the end on purpose — the pins read RELATIVE order
   (inpaint right after edit), so every existing catalogue / inspect line keeps its order and the new
   kind simply lands last. */
export const WORKFLOW_KINDS = ["image", "edit", "inpaint", "outpaint", "tts", "video", "upscale"]; // SPEC-video-twopass.md §1 · 0.9.6 需求② · 0.9.9 需求②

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
	/* v1.0.1 R2: the repaint MARK COLOUR of a local-repaint graph (the color widget of KJ's
	   DrawMaskOnImage). Named next to mask_name on purpose — both belong to the same mask chain, and the
	   ph writes a node input verbatim ("0, 0, 255" / "#FF0000"), so the resize_* block at the table tail
	   keeps its position semantics (nothing after mask_name moves but this new entry).
	   t5 F-05 顺手记一笔，免得后来人把两份表读成同一份：与服务端这份「同源」的是【名单】不是【位置】——
	   服务端这份把 mask_color 插在 mask_name 之后（保住表尾 slice(-RESIZE_PH) 那批位置语义），
	   客户端 client/index.js 那份 PH_VOCAB 是追加在表尾。两份都含 mask_color 就叫同源；顺序各自为自己保命，
	   谁也不用去对齐谁。 */
	"mask_color",
	// 0.9.9 需求② (comfy_upscale): the two TARGETS a high-res-repair entry can be pinned to.
	// `target_mp` is the target AREA in plugin megapixels (1e6 px) — what a ResizeImageMaskNode
	// `resize_type.megapixels` takes, and what the plugin converts into a per-edge multiplier for a
	// `scale by multiplier` graph. `target_short` is the target SHORT EDGE in px — what a
	// SeedVR2VideoUpscaler `resolution` widget takes. Neither is a 放大倍数 (that is `source_scale` / the
	// 二采 `upscale` above); the plugin computes both from the base picture's own pixel size.
	"target_mp",
	"target_short",
	// 0.9.9 需求②: the PER-EDGE multiplier a ResizeImageMaskNode `scale by multiplier` widget actually
	// takes. It is its own ph (not `target_mp`) because the units differ: the plugin computes
	// sqrt(targetArea / baseArea) and writes THAT into this input, while a graph authored on the same
	// node's `megapixels` widget takes the target AREA directly. Never a 二采 scale — that is `upscale`.
	"target_mult",
	/* 0.9.10 R1 (docs/0.9.10-recon.md R1.d): 像素域缩放档位。与上面 width/height 分开的理由是硬性的 ——
	   后者是 latent 画布的取位口径（R8 EmptyLatentImage / R9 标题常量 / R10 兜底），把缩放节点的
	   width 绑成 width 会让 comfy_generate 的尺寸参数去改画布而不是改图，还会把 R10 的取位抢走。
	   三枚 target_* 是复用不是新造：ImageScaleToTotalPixels.megapixels / ImageScaleBy.scale_by /
	   LayerUtility.scale_to_length 的语义与它们逐字对得上。 */
	"resize_algorithm",
	"resize_mode",
	"resize_width",
	"resize_height",
	"resize_scale_value",
	"resize_scale_side",
	"resize_multiple_of",
];

/* ------------------------------------------------------------------ */
/* v1.0.1 R2 — 局部重绘的画蒙版节点（DrawMaskOnImage）与其 color 输入    */
/* ------------------------------------------------------------------ */

/**
 * v1.0.1 R2 (docs/1.0.1-recon.md R2): a local-repaint graph paints its mask onto the picture with
 * comfyui-kjnodes' `DrawMaskOnImage` (custom_nodes/comfyui-kjnodes/nodes/mask_nodes.py:1514 — required
 * image / mask / color, where color is a STRING whose own default is "0, 0, 0"). Which colour that node
 * paints with is what the entry's own prompt text talks about (the H3 fixture's prompt literally says
 * 「移除蓝色区域」 while its graph carries color="0, 0, 255"), so the colour becomes a placeholder the
 * panel can rebind. Per the captain's ruling the value is whatever THIS graph says: nothing here ever
 * hardcodes a colour, and — since t5 F-03 — nothing hands over that node's own default string as a stand-in
 * either: a cell spelling no usable colour is reported as such (maskColor.source "cell-unusable" plus a
 * `detail`), because a stand-in number would read to the model as this entry's colour.
 *
 * Identification is class_type + input name ONLY. The human display name ("Draw Mask On Image") is
 * `_meta.title`, which is not part of the saved API graph, so it can never be matched. An uninstalled
 * custom node saves as class_type "" (see isOpaqueNode / the 0.8.3 t23 note) and is therefore not
 * bindable at all — an honest miss beats an invented binding.
 */
export const MASK_COLOR_PH = "mask_color";
export const MASK_COLOR_NODE_CLASS = "DrawMaskOnImage";
/** The exact widget name on that node — its INPUT_TYPES required block spells it `color` (STRING). */
export const MASK_COLOR_INPUT = "color";
/**
 * The node's OWN default colour literal (mask_nodes.py:1514) — DOCUMENTATION ONLY. It is quoted in prose
 * so a reader knows what that node does when nobody hands it a colour; it is deliberately NOT an answer the
 * plugin hands over. t5 F-03: dressing up an empty / unusable cell with this string would put OUR number in
 * the model's hands, which the captain's ruling forbids (the colour is the graph's own, nothing else).
 * No code path in this file returns MASK_COLOR_NODE_DEFAULT as a value any more.
 */
export const MASK_COLOR_NODE_DEFAULT = "0, 0, 0";
/**
 * The only `source` values maskColorAnswer ever spells (t5 F-03 killed the old "node-default" tier, which
 * reported a fallback colour for a cell that spells no colour at all). t10 F-4: there is exactly ONE list —
 * index.js IMPORTS this constant (it does not keep a copy of its own), and the slice test evaluates the
 * renderer standalone with THIS very array injected into it, so a hand-copied second list inside index.js
 * would fail that injection pin instead of drifting quietly.
 */
export const MASK_COLOR_SOURCES = ["entry-defaults", "graph-literal", "cell-unusable"];

/**
 * The bindable `color` rows of a graph's DrawMaskOnImage nodes, sorted the way R19 sorts its mask rows
 * (trailing title number, then node id) so several painted masks pick a stable first one.
 *
 * This is the ONE definition of "an identifiable DrawMaskOnImage color input" — autoBind rule R19b,
 * comfy_inspect's maskColor field and any later caller all read it, so the three can never disagree.
 * A node sitting inside a detected prompt-rewrite chain is excluded here on purpose (the same exclusion
 * autoBind applies to every other row: materializeRewriteBypass deletes those nodes before ComfyUI sees
 * them, so binding or reporting their colour would promise something the run path throws away).
 */
export function maskColorRows(graph = null) {
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return [];
	const cut = new Set(detectRewriteChain(graph).chain);
	const found = scanInputs(graph).filter((row) => row.class === MASK_COLOR_NODE_CLASS && row.input === MASK_COLOR_INPUT);
	const visible = cut.size === 0 ? found : found.filter((row) => !cut.has(row.node));
	return visible.sort((a, b) => trailingTitleNumber(a.title) - trailingTitleNumber(b.title) || compareNodeIds(a.node, b.node));
}

/**
 * The row that makes this entry's mark colour a bound input, or null. Same shape test and same reason as
 * lib/inpaint.js's inpaintDenoiseBindingOf — a ph match alone is not a writable row, it needs node+input.
 * Shared by maskColorAnswer, withMaskColorBinding and comfy_inspect so "is this entry bound?" is decided once.
 */
export function maskColorBindingOf(bindings = null) {
	for (const binding of Array.isArray(bindings) ? bindings : []) {
		if (binding !== null && typeof binding === "object"
			&& String(binding.ph ?? "") === MASK_COLOR_PH
			&& typeof binding.node === "string" && binding.node !== ""
			&& typeof binding.input === "string" && binding.input !== "") return binding;
	}
	return null;
}

/**
 * Does this string look like something the DrawMaskOnImage `color` STRING widget accepts? mask_nodes.py:1514
 * documents "r, g, b" and "#RRGGBB"; the shipped H3 fixture spells "0, 0, 255". Deliberately permissive on
 * spacing, int-vs-float, 3/4/6/8 hex digits and an optional 4th channel — the point is only to catch cells
 * that clearly spell NO colour ("" / "not a color" / a stray number), never to out-veto the node.
 * t5 F-03: a cell failing this is reported as unusable (with its own text) instead of being dressed up.
 * t10 F-1: that word "report" is load-bearing — this is a REPORTING approximation, never a run gate. The node
 * parses its colour by splitting on "," and handing each piece to float(), so ".5, .5, .5" and negative pieces
 * work on the ComfyUI side while the regex below (digits only) would call them illegal; wiring this predicate
 * into normalizeBindValue would therefore reject runs the node accepts (out-veto), contradicting this very
 * sentence. The run guard stays 「empty string / non-string only」.
 */
export function maskColorLiteralOk(value = null) {
	if (typeof value !== "string") return false;
	const text = value.trim();
	if (text === "") return false;
	if (/^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(text)) return true;
	return /^\d+(?:\.\d+)?\s*,\s*\d+(?:\.\d+)?\s*,\s*\d+(?:\.\d+)?(?:\s*,\s*\d+(?:\.\d+)?)?$/.test(text);
}

/** Why the bound cell hands over no usable colour (maskColor.source === "cell-unusable" ⇒ maskColor.detail). */
export const MASK_COLOR_CELL_STATES = [
	"placeholder", "blank", "non-string", "unparsable", "wired", "missing-node", "class-mismatch", "rewrite-cut", "no-input", "graph-unreadable", "opaque",
	// 面板「默认值」里钉着 mask_color，但那钉进去的东西本身不是颜色。这一态必须单独说（见下面 maskColorAnswer 的
	// pinned-* 分支），因为它绝不是【悄悄退回图里的字面值】—— 钉了值就轮不到那一格。t10 F-1：落点要按插件【实际
	// 做的事】说：normalizeBindValue 只挡「空串 / 非字符串」那种钉法；钉进去的是非空但不是颜色的字符串时，插件把它
	// 原样写进那一格，报错的是 DrawMaskOnImage 那个节点本身（ComfyUI 侧的 float() 解析），不是插件替它挡下。
	"pinned-unparsable",
];

/**
 * The colour a comfy_inspect caller should see for this entry, with its provenance.
 *
 * BINDING FIRST, always (t5 F-01 / F-02 / F-04):
 *  - No mask_color binding row ⇒ the answer is null. Nothing is asserted, no entry-defaults promise is
 *    made, and the panel-pinned default is not reported as if the run would honour it (it cannot: the run
 *    writes through the binding row, and without that row nothing writes anything).
 *  - A binding row EXISTS ⇒ the cell is located by that row's OWN node/input, never by "the first
 *    identifiable row": a graph with several painted masks bound to #9 reports #9's colour even when #3
 *    sorts first. Reporting another node's colour would be a second, contradicting口径.
 *  - The row may be one the plugin derived at read time (autoBind rule R19b writes it at SAVE/rebind only,
 *    so an entry stored before 1.0.1 has none — the same legacy problem lib/inpaint.js solved for denoise,
 *    and lib/inpaint.js's withMaskColorBinding backfills it on the run/inspect projection). That is reported
 *    honestly as `bindingSource: "backfilled"` so the note can say the panel will not show that row until the
 *    entry is rebound/saved once.
 *
 * Precedence once a binding exists — it mirrors what the RUN actually writes, not a wish list:
 * entry.defaults.mask_color when that pinned value itself spells a colour (it overwrites the cell, so a blank
 * cell underneath it is no problem) → a pinned value that spells no colour is reported as "pinned-unparsable":
 * the graph's own literal is NOT a fallback (with a pin present, nothing ever writes that literal), and WHERE
 * that run dies is stated honestly (t10 F-1) — an empty or non-string pin is rejected by normalizeBindValue,
 * a non-empty string that spells no colour is written verbatim and DrawMaskOnImage itself raises on the
 * ComfyUI side → with nothing pinned, the literal sitting in THAT cell → otherwise source "cell-unusable" with
 * a `detail` naming the true state (wired / placeholder / blank / non-string / unparsable / pinned-unparsable /
 * missing-node / class-mismatch / rewrite-cut / no-input / graph-unreadable / opaque) plus that cell's own text
 * when it has one. NO tier ever names the node's own default colour as this entry's value (t5 F-03, m00002).
 */
export function maskColorAnswer(graph = null, info = {}) {
	const kind = String(info?.kind ?? "").toLowerCase();
	const bindings = Array.isArray(info?.bindings) ? info.bindings : [];
	let binding = maskColorBindingOf(bindings);
	// stored = the author's own row (also what the panel table shows); backfilled = derived at read time.
	let bindingSource = binding === null ? null : (maskColorBindingOf(info?.storedBindings) !== null ? "stored" : "backfilled");
	if (binding === null && kind === "inpaint") {
		/* Same derivation lib/inpaint.js's withMaskColorBinding appends, so a caller that forgot the
		   projection still answers from the ONE rule instead of going silent. Only for a parsed graph object:
		   a serialized-JSON graph (lib/pick.js hands that to the run path) is not something autoBind reads,
		   and a caller holding only the text has a stored binding or nothing to say. */
		const derived = graph !== null && typeof graph === "object" && !Array.isArray(graph)
			? autoBind(graph, "inpaint").find((item) => String(item?.ph ?? "") === MASK_COLOR_PH)
			: undefined;
		if (derived !== undefined && derived !== null) {
			binding = derived;
			bindingSource = "backfilled";
		}
	}
	if (binding === null) return null;
	const answer = (source, extra = {}) => ({
		value: null, source, node: binding.node, input: binding.input, bindingSource, ...extra,
	});
	const graphOk = graph !== null && typeof graph === "object" && !Array.isArray(graph);
	if (!graphOk) return answer("cell-unusable", { detail: "graph-unreadable" });
	/* F-04: the cell is the one THIS binding writes — located inside maskColorRows (which already applies the
	   class + rewrite-chain rules), never a different node that merely sorts first. */
	const located = maskColorRows(graph).find((row) => row.node === binding.node && row.input === binding.input) ?? null;
	if (located === null) {
		// The binding points somewhere that hands over no literal — name WHY instead of staying silent.
		const nodeRow = graph[binding.node];
		if (nodeRow === undefined || nodeRow === null || typeof nodeRow !== "object") return answer("cell-unusable", { detail: "missing-node" });
		if (String(nodeRow.class_type ?? "") !== MASK_COLOR_NODE_CLASS) return answer("cell-unusable", { detail: "class-mismatch" });
		if (detectRewriteChain(graph).chain.includes(binding.node)) return answer("cell-unusable", { detail: "rewrite-cut" });
		const wired = nodeRow?.inputs?.[binding.input];
		if (Array.isArray(wired)) return answer("cell-unusable", { detail: "wired" });
		if (wired === undefined) return answer("cell-unusable", { detail: "no-input" });
		return answer("cell-unusable", { detail: "opaque" });
	}
	/* What the RUN would write, in the order applyBindings really writes it (lib/runtime.js merges
	   entry.defaults under the call params, applyBindings then writes that onto THIS cell):
	     1. a panel-pinned mask_color that spells a colour → that IS the effective value, and it OVERWRITES
	        whatever sits in the cell — so a blank / placeholder cell is not a problem here (the old order
	        checked the cell first and would have cried "unusable" on an entry that runs fine);
	     2. a panel-pinned value that spells NO colour (blank / a number / "not a color") → report
	        "pinned-unparsable" with the pinned text. The graph's own literal is NOT a fallback (that fallback
	        would be a fiction: with a pin present nothing writes it). Where the run dies is the honest half
        (t10 F-1, and lib/inspect.js's note says the same): an EMPTY or NON-STRING pin is rejected by
	        normalizeBindValue before anything is written, while a NON-EMPTY string that spells no colour is
	        written verbatim onto the cell and the DrawMaskOnImage NODE raises on the ComfyUI side;
	     3. nothing pinned → the cell's own literal, or the cell's true unusable state (t5 F-03: state + the
	        cell's own text, never a stand-in colour). */
	const pinnedPresent = info?.defaults !== null && typeof info.defaults === "object"
		&& info.defaults[MASK_COLOR_PH] !== undefined && info.defaults[MASK_COLOR_PH] !== null;
	const pinnedRaw = pinnedPresent ? info.defaults[MASK_COLOR_PH] : undefined;
	if (pinnedPresent) {
		if (maskColorLiteralOk(pinnedRaw)) {
			return { value: String(pinnedRaw).trim(), source: "entry-defaults", node: binding.node, input: binding.input, bindingSource };
		}
		return answer("cell-unusable", { detail: "pinned-unparsable", cellText: typeof pinnedRaw === "string" ? pinnedRaw : JSON.stringify(pinnedRaw) });
	}
	const cellState = located.ph !== null
		? "placeholder"
		: typeof located.value !== "string"
			// t10 F-2: a number / boolean sitting in that cell is NOT "an empty cell" — it is its own state, and
			// the reading carries its own spelling (JSON, so 5 reads as "5"). Calling that blank would be a
			// second fiction on top of the missing colour.
			? "non-string"
			: located.value.trim() === ""
				? "blank"
				: maskColorLiteralOk(located.value) ? null : "unparsable";
	if (cellState !== null) {
		// t5 F-03: the true state, and the cell's own text when it has one — NO fallback colour named.
		// t10 F-2: every state with a cell value in hand carries it (a non-string one as JSON); only blank /
		// placeholder-less structural states have nothing to show.
		const cellText = cellState === "blank" ? null : cellState === "non-string" ? JSON.stringify(located.value) : located.value;
		return answer("cell-unusable", { detail: cellState, ...(cellText === null ? {} : { cellText }) });
	}
	return { value: located.value, source: "graph-literal", node: binding.node, input: binding.input, bindingSource };
}

/* ------------------------------------------------------------------ */
/* 0.9.10 R1 (docs/0.9.10-recon.md R1) — 缩放节点识别、参数表与 ph 面   */
/* ------------------------------------------------------------------ */

/**
 * R1.b 的七个目标 class（逐字，含 essentials 那个带空格的名字与 LayerUtility 的冒号写法）。
 * 识别只回答「这条工作流用哪个缩放档、它能收哪些参数」；绑不绑由 R23 自己判（见 autoBind）。
 */
export const RESIZE_TARGET_CLASSES = Object.freeze([
	"ImageResizeKJv2",
	"ImageResize+",
	"Image Resize",
	"ImageScale",
	"LayerUtility: ImageScaleByAspectRatio V2",
	"ImageScaleBy",
	"ImageScaleToTotalPixels",
]);

/**
 * 0.9.10 R1 (recon R1.d): the PIXEL-domain placeholders a scale node takes. They are deliberately NOT
 * the `width` / `height` ph of R8/R9/R10 — those are the LATENT canvas knobs (EmptyLatentImage and the
 * titled INT constants), and a pixel scale node must never become the latent carrier: binding
 * `ImageScale.width` to `width` would make comfy_generate's size parameter resize the canvas instead of
 * the picture. Every resize ph below therefore writes the pixel domain only.
 */
export const RESIZE_PH = Object.freeze(["resize_algorithm", "resize_mode", "resize_width", "resize_height", "resize_scale_value", "resize_scale_side", "resize_multiple_of"]);

/** The neutral mode names (recon R1.d). Each class spells its OWN literals — `modeMap` below translates
   both ways, so the caller says `keep_aspect` and KJv2 gets `resize` while `ImageResize+` gets
   `keep proportion`. Names beyond these stay legal verbatim (they are in the class's own enum). */
export const RESIZE_MODE_NAMES = Object.freeze(["stretch", "keep_aspect", "pad", "crop", "total_pixels", "letterbox", "fill"]);
/* recon R1.d 列了十个中性档名，其中 `factor` / `side_long` / `side_short` 三档【不进 resize_mode】：它们各自的
   结口是独立 ph（倍率 → resize_scale_value 与 target_mult；长边/短边 → resize_scale_side + scale_to_length）。
   把它们塞进模式枚举，等于让某个 class 收到它自己枚举里没有的字面值 —— 那正是静默丢图的那类错。 */

/** R1.d 复用（不新造 ph）：0.9.9 的三枚目标占位符，语义与这几个输入一一对应。
   只在 kind=upscale 上自动绑 —— 那是运行期唯一会自己算出目标面积的 kind（runtime 的 upscale-target 步），
   别的 kind 上绑了也没有参数会填它（comfy_generate / comfy_edit 没有 targetMp）。 */
const RESIZE_TARGET_PH = new Set(["target_mp", "target_mult", "target_short"]);

/** 像素域缩放档位在哪些 kind 上自动绑。tts 没有像素 ⇒ 不参与；video 的 R16（二采 latent 倍率）与
   outpaint 的几何链各自有主，两条护栏写在 R23 循环里，不在 kind 表里做手脚。 */
const RESIZE_R23_KINDS = new Set(["image", "edit", "inpaint", "outpaint", "upscale", "video"]);

/** 负向名单（recon R1.b 尾段：「不是像素缩放，绑了会静默错」）。R22 与 R16 已经各自负责
   `ResizeImageMaskNode` / `SeedVR2VideoUpscaler` / latent 上采样家族，R23 再把它们认成缩放节点就会
   在同一行上打架；补边类属 outpaint 域，也不是缩放。 */
const RESIZE_NEGATIVE_CLASS_RE = /(latentupscale|upscalelatent|latentupscaler|upswriter|upscalewithmodel|seedvr2videoupscaler|videoupscal|imagepad|padding|padimagenode|cropimagenbymask|rembg)/i;

/** 名字形状像缩放、但没有精确配方的 class ⇒ Tier B（只按【同名输入】开口，绝不猜语义）。 */
const RESIZE_FAMILY_NAME_RE = /(resize|rescale|scale|scaling)/i;

/** class_type 的匹配键：大小写无关 + 冒号与空白归一（`LayerUtility: ImageScaleByAspectRatio V2` 与
   `LayerUtility ImageScaleByAspectRatio V2` 两种写法都落到同一个键；带空格的 `Image Resize` 仍与
   rgthree 的 `ImageResize` 不同键）。 */
function resizeClassKey(classType) {
	if (typeof classType !== "string") return "";
	return classType.toLowerCase().replace(/\s*:\s*/g, " ").replace(/\s+/g, " ").trim();
}

/** 未知输入的通用角色表（recon R1.c 第 2 层）。只认【输入名本身】，不认 class ⇒ 同族新节点只要
   沿用同名输入就能自动获得槽位，名字不同就不会被硬套到旧角色上。 */
const RESIZE_NAME_ROLE = [
	[/^width$/i, "width"],
	[/^height$/i, "height"],
	[/^resize_width$/i, "width"],
	[/^resize_height$/i, "height"],
	[/^(upscale_method|interpolation|resampling|method)$/i, "algorithm"],
	[/^(scale_by|rescale_factor|multiplier|upscale_factor)$/i, "factor"],
	[/^megapixels$/i, "target"],
	[/^(multiple_of|divisible_by|round_to_multiple)$/i, "multiple"],
	[/^(keep_proportion|fit)$/i, "mode"],
	[/^scale_to_side$/i, "side"],
];

/**
 * Tier A 配方表（recon R1.b 的 /object_info 读数逐字搬过来：范围、默认、以及每个 class 【自己的】枚举）。
 * 为什么枚举必须按 class 存：同一语义在不同 class 拼法不同（core/KJv2 有 `nearest-exact`，`ImageResize+`
 * 只有 `nearest`；essentials 没有 `area`；LayerUtility 另有 `hamming`/`box`），一份全局表必然写进某个
 * 节点不接受的字符串 ⇒ ComfyUI 静默丢整条图（applyBindings 的原注释）。
 */
const RESIZE_CLASS_SPECS = new Map([
	[
		resizeClassKey("ImageResizeKJv2"),
		{
			family: "kj",
			algorithms: ["nearest-exact", "bilinear", "area", "bicubic", "lanczos", "nvidia_rtx_vsr"],
			inputs: {
				width: { role: "width", type: "INT", min: 0, max: 16384, default: 512 },
				height: { role: "height", type: "INT", min: 0, max: 16384, default: 512 },
				upscale_method: { role: "algorithm", type: "COMBO", options: ["nearest-exact", "bilinear", "area", "bicubic", "lanczos", "nvidia_rtx_vsr"] },
				keep_proportion: {
					role: "mode",
					type: "COMBO",
					options: ["stretch", "resize", "pad", "pad_edge", "pad_edge_pixel", "crop", "pillarbox_blur", "total_pixels"],
					neutralToLiteral: { stretch: "stretch", keep_aspect: "resize", pad: "pad", crop: "crop", total_pixels: "total_pixels", letterbox: "pillarbox_blur" },
					literalToNeutral: { stretch: "stretch", resize: "keep_aspect", pad: "pad", pad_edge: "pad", pad_edge_pixel: "pad", crop: "crop", pillarbox_blur: "letterbox", total_pixels: "total_pixels" },
				},
				pad_color: { type: "STRING", default: "0, 0, 0" },
				crop_position: { type: "COMBO", options: ["center", "top", "bottom", "left", "right"] },
				divisible_by: { role: "multiple", type: "INT", min: 0, max: 512, default: 2 },
				device: { type: "COMBO", options: ["cpu", "gpu"] },
			},
		},
	],
	[
		resizeClassKey("ImageResize+"),
		{
			family: "was",
			algorithms: ["nearest", "bilinear", "bicubic", "area", "nearest-exact", "lanczos"],
			inputs: {
				width: { role: "width", type: "INT", min: 0, max: 16384, default: 512 },
				height: { role: "height", type: "INT", min: 0, max: 16384, default: 512 },
				interpolation: { role: "algorithm", type: "COMBO", options: ["nearest", "bilinear", "bicubic", "area", "nearest-exact", "lanczos"] },
				method: {
					role: "mode",
					type: "COMBO",
					options: ["stretch", "keep proportion", "fill / crop", "pad"],
					neutralToLiteral: { stretch: "stretch", keep_aspect: "keep proportion", crop: "fill / crop", pad: "pad" },
					literalToNeutral: { stretch: "stretch", "keep proportion": "keep_aspect", "fill / crop": "crop", pad: "pad" },
				},
				condition: { type: "COMBO", options: ["always", "downscale if bigger", "upscale if smaller", "if bigger area", "if smaller area"] },
				multiple_of: { role: "multiple", type: "INT", min: 0, max: 512, default: 0 },
			},
		},
	],
	[
		resizeClassKey("Image Resize"),
		{
			family: "essentials",
			algorithms: ["lanczos", "nearest", "bilinear", "bicubic"],
			inputs: {
				mode: { type: "COMBO", options: ["rescale", "resize"], note: "选的是「按系数还是按绝对尺寸」，不是 keep_aspect 那种缩放模式 ⇒ 不绑，只报" },
				supersample: { type: "COMBO", options: ["true", "false"] },
				resampling: { role: "algorithm", type: "COMBO", options: ["lanczos", "nearest", "bilinear", "bicubic"] },
				rescale_factor: { role: "factor", type: "FLOAT", min: 0.01, max: 16.0, default: 2 },
				resize_width: { role: "width", type: "INT", min: 1, max: 48000, default: 1024 },
				resize_height: { role: "height", type: "INT", min: 1, max: 48000, default: 1536 },
			},
		},
	],
	[
		resizeClassKey("ImageScale"),
		{
			family: "comfy-core",
			algorithms: ["nearest-exact", "bilinear", "area", "bicubic", "lanczos"],
			inputs: {
				upscale_method: { role: "algorithm", type: "COMBO", options: ["nearest-exact", "bilinear", "area", "bicubic", "lanczos"] },
				width: { role: "width", type: "INT", min: 0, max: 16384, default: 512 },
				height: { role: "height", type: "INT", min: 0, max: 16384, default: 512 },
				crop: {
					role: "mode",
					type: "COMBO",
					options: ["disabled", "center"],
					// core 的 crop 只有两档：disabled = 拉成 width×height（就是 stretch），center = 等比后中心裁。
					neutralToLiteral: { stretch: "disabled", crop: "center" },
					literalToNeutral: { disabled: "stretch", center: "crop" },
				},
			},
		},
	],
	[
		resizeClassKey("LayerUtility: ImageScaleByAspectRatio V2"),
		{
			family: "layerutility",
			algorithms: ["lanczos", "bicubic", "hamming", "bilinear", "box", "nearest"],
			inputs: {
				// `aspect_ratio` 与 comfy 的 aspect_ratio ph 撞名但枚举完全不同（这里没有 "(Widescreen)" 后缀），
				// 绑过去等于写一个该节点不接受的字符串 ⇒ 只报不绑。
				aspect_ratio: { type: "COMBO", options: ["original", "custom", "1:1", "3:2", "4:3", "16:9", "2:3", "3:4", "9:16"], note: "与 aspect_ratio ph 的 ResolutionSelector 枚举不同源 ⇒ 不绑" },
				proportional_width: { type: "INT", min: 1, max: 100000000, default: 1 },
				proportional_height: { type: "INT", min: 1, max: 100000000, default: 1 },
				fit: {
					role: "mode",
					type: "COMBO",
					options: ["letterbox", "crop", "fill"],
					neutralToLiteral: { letterbox: "letterbox", keep_aspect: "letterbox", crop: "crop", fill: "fill", pad: "letterbox" },
					literalToNeutral: { letterbox: "letterbox", crop: "crop", fill: "fill" },
				},
				method: { role: "algorithm", type: "COMBO", options: ["lanczos", "bicubic", "hamming", "bilinear", "box", "nearest"] },
				// COMBO 而不是 INT：写 32 会被拒，必须落到 "32" 这个字面值（applyBindings 会就近吸附）
				round_to_multiple: { role: "multiple", type: "COMBO", options: ["8", "16", "32", "64", "128", "256", "512", "None"], comboNumeric: true },
				scale_to_side: {
					role: "side",
					type: "COMBO",
					options: ["None", "longest", "shortest", "width", "height", "total_pixel(kilo pixel)"],
					neutralToLiteral: { longest: "longest", shortest: "shortest", width: "width", height: "height", none: "None", total_pixels: "total_pixel(kilo pixel)" },
					literalToNeutral: { None: "none", longest: "longest", shortest: "shortest", width: "width", height: "height", "total_pixel(kilo pixel)": "total_pixels" },
				},
				scale_to_length: { role: "length", type: "INT", min: 4, max: 100000000, default: 1024 },
				background_color: { type: "STRING", default: "#000000" },
			},
		},
	],
	[
		resizeClassKey("ImageScaleBy"),
		{
			family: "comfy-core",
			algorithms: ["nearest-exact", "bilinear", "area", "bicubic", "lanczos"],
			inputs: {
				upscale_method: { role: "algorithm", type: "COMBO", options: ["nearest-exact", "bilinear", "area", "bicubic", "lanczos"] },
				scale_by: { role: "factor", type: "FLOAT", min: 0.01, max: 8.0, step: 0.01, default: 1.0, targetPh: "target_mult" },
			},
		},
	],
	[
		resizeClassKey("ImageScaleToTotalPixels"),
		{
			family: "comfy-core",
			algorithms: ["nearest-exact", "bilinear", "area", "bicubic", "lanczos"],
			inputs: {
				upscale_method: { role: "algorithm", type: "COMBO", options: ["nearest-exact", "bilinear", "area", "bicubic", "lanczos"] },
				megapixels: { role: "target", type: "FLOAT", min: 0.01, max: 16.0, default: 1.0, targetPh: "target_mp" },
				resolution_steps: { type: "INT", min: 1, max: 256, default: 1 },
			},
		},
	],
	[
		// 0.9.9 需求② 的高清修复档（nodes_post_processing.py）。它确实是像素缩放节点，但它的【目标尺寸】
		// 已经由 R22 用 target_mp / target_mult 三枚 ph 逐字接管（tests/verify-0.9.9-upscale-server.mjs:124
		// 钉死了这一 kind 的 ph 集合），R23 再叠 resize_* 就会把那条钉死的绑定表改长。所以认它、报它，
		// 但不加新 ph；它的输入名是带命名空间的 `resize_type.*`，本来也不与任何同名角色相撞。
		resizeClassKey("ResizeImageMaskNode"),
		{
			family: "seedvr2-post",
			bindable: false,
			bindNote: "这一档的目标尺寸由 0.9.9 的 target_mp / target_mult / target_short 驱动（autoBind R22 按 class 命中），R23 不再给它叠新 ph",
			// 没有离线可读的 /object_info 读数 ⇒ 不写 inputs：params 由图里真实的输入名与值给出（类型按值推），
			// 编造枚举就是把一个读不到的表当成事实。它的输入名带命名空间（`resize_type.*`），
			// 与同名角色表天然不相撞 ⇒ 即使有人把 bindable 翻成 true 也不会误绑。
		},
	],
	[
		// 0.9.9 的孤海外补几何链【运行期】自己写这一档（lib/outpaint.js:932 SCALE_CLASS、:954 /^将边缩/、
		// :2762 的 整除数 直插），而且它的枚举没有可核对的离线读数 ⇒ 认它、报它，但不自动绑（bindable:false）。
		// 这条条目今天真正的缩放绑定是 R12b 的 整除数⇒multiple 与 最大输出长边⇒max_side，0.9.10 一位不动。
		resizeClassKey("图像缩放V2_孤海"),
		{
			family: "goohai",
			bindable: false,
			bindNote: "这条工作流的缩放档由插件的外补几何链在运行期直接写（将边缩…/整除数），R23 不抢它的输入；缩放参数请用 pad_* / max_side / multiple 这几枚已有 ph",
			inputs: {
				宽度: { role: "width", type: "INT" },
				高度: { role: "height", type: "INT" },
				整除数: { role: "multiple", type: "INT" },
				缩放插值: { role: "algorithm", type: "COMBO" },
				缩放模式: { role: "mode", type: "COMBO" },
				缩放方法: { role: "side", type: "COMBO" },
			},
		},
	],
]);

/**
 * classifyResizeNode(node, {kind}) -> 该节点的缩放档位元数据，不是缩放节点 ⇒ null。
 *
 * 三层识别（recon R1.c）：①精确 class 配方（RESIZE_CLASS_SPECS）；②名字像缩放且确有同名尺寸输入的
 * 「同族」兜底（只按同名输入开口，绝不猜语义）；③都不满足 ⇒ null，`scanInputs` 照旧把它列成候选、
 * 谁也不绑。识别失败永远是「不绑」，不是 throw —— 这条与 tests/verify-unknown-node-tolerance.mjs 的
 * 现有口径一致，不能反过来。
 *
 * 输出的每一条都只描述【图里真的存在、而且没被连线占走】的输入：连了线的 widget 插件写不进去，
 * 报成槽位就是骗人。`supported` 是「这一 kind 下 R23 真的会绑出来的 ph」，与 autoBind 用同一份角色表，
 * 所以 comfy_inspect 与面板的自动绑不可能各说一套。
 *
 * @param {object} node API-format 节点
 * @param {{kind?: string, objectInfo?: Record<string, any>|null}} [options]
 */
export function classifyResizeNode(node, { kind = null, objectInfo = null } = {}) {
	if (node === null || typeof node !== "object" || Array.isArray(node)) return null;
	const classType = typeof node.class_type === "string" ? node.class_type : "";
	if (classType === "" || isOpaqueNode(node)) return null;
	if (RESIZE_NEGATIVE_CLASS_RE.test(classType)) return null;
	const inputs = inputsOfNode(node);
	if (inputs === null) return null;
	const spec = RESIZE_CLASS_SPECS.get(resizeClassKey(classType)) ?? null;
	/* R13 的地盘：同时挂着 megapixels + multiple 两个未连线标量的节点是「分辨率选择器」，它自己算宽高
	   （R13 已经把它绑成 megapixel / multiple）。缩放规则插手就会把这一对拆走 ⇒ 整节点不认。 */
	if (spec === null && !isLink(inputs.megapixels) && !isLink(inputs.multiple) && isScalar(inputs.megapixels) && isScalar(inputs.multiple)) return null;
	const liveInfo = objectInfo !== null && typeof objectInfo === "object" ? objectInfo[classType] : null;
	const tier = spec !== null ? "known" : RESIZE_FAMILY_NAME_RE.test(classType) ? "family" : null;
	if (tier === null) return null;
	/* 同族兜底再要一个像素进出证据：名字里有 scale 但根本没有图像口的节点（文本/latent 工具）不配当缩放档。 */
	const ports = [...Object.keys(inputs), ...Object.keys(node?.outputs ?? {})];
	const imagePort = Object.values(node?.outputs ?? []).some((o) => typeof o?.type === "string" && /IMAGE/i.test(o.type)) || ports.some((name) => /image|img|图像|picture/i.test(name));
	if (spec === null && !imagePort) return null;
	const params = [];
	for (const [name, value] of Object.entries(inputs)) {
		const wired = isLink(value);
		const declared = spec?.inputs?.[name] ?? null;
		const role = declared?.role ?? RESIZE_NAME_ROLE.find(([re]) => re.test(name))?.[1] ?? null;
		const liveShape = liveShapeOf(liveInfo, name);
		const options = declared?.options ?? liveShape?.options ?? null;
		const type = declared?.type ?? liveShape?.type ?? (typeof value === "number" ? (Number.isInteger(value) ? "INT" : "FLOAT") : typeof value === "boolean" ? "BOOLEAN" : wired ? null : "STRING");
		const row = {
			name,
			role,
			type,
			wired,
			value: wired ? null : value,
			...(declared?.min !== undefined || liveShape?.min !== undefined ? { min: declared?.min ?? liveShape?.min } : {}),
			...(declared?.max !== undefined || liveShape?.max !== undefined ? { max: declared?.max ?? liveShape?.max } : {}),
			...(declared?.step !== undefined || liveShape?.step !== undefined ? { step: declared?.step ?? liveShape?.step } : {}),
			...(declared?.default !== undefined ? { default: declared.default } : {}),
			...(options !== null && options !== undefined ? { options } : {}),
			...(declared?.comboNumeric === true ? { comboNumeric: true } : {}),
			/* 枚举档的翻译表要一路带到写值现场（applyBindings）：模型交的是中性名 `keep_aspect`，
			   节点要的分别是 `resize` / `keep proportion` / `fit`，没有这张表就只能猜着写字符串。 */
			...(declared?.neutralToLiteral !== undefined ? { neutralToLiteral: declared.neutralToLiteral } : {}),
			...(declared?.literalToNeutral !== undefined ? { literalToNeutral: declared.literalToNeutral } : {}),
			...(declared?.targetPh !== undefined ? { targetPh: declared.targetPh } : {}),
			...(declared?.note !== undefined ? { note: declared.note } : {}),
		};
		params.push(row);
	}
	const upscaleKind = kind === "upscale";
	const bindable = spec?.bindable !== false;
	const supported = [];
	for (const p of params) {
		/* `autoPh` 是这一行【真的会被 R23 绑出来】的 ph：inspect 的 supported 与 autoBind 的 R23 读
		   同一个字段，所以「面板/查询说能填」与「提交时真的写」永远是同一份判据，不会各说一套。 */
		p.autoPh = null;
		const ph = resizePhForRole(p, upscaleKind);
		if (ph === null) continue;
		if (!bindable || p.wired) continue; // 连了线的 widget 插件写不进去，报成槽位就是骗人
		if (RESIZE_TARGET_PH.has(ph) && !upscaleKind) continue; // target_* 只有 kind=upscale 的运行期会自己算目标值
		if (p.value === null || p.value === undefined) continue;
		/* 枚举档只在【能核对枚举】时自动绑（配方式读不到取值表就退回「只报不绑」）：把一个该节点不接受
		   的字符串写进 COMBO = ComfyUI 静默丢整条图，比看不见这个槽位严重得多。 */
		if ((p.role === "algorithm" || p.role === "mode" || p.role === "side") && (p.options === undefined || p.options === null)) continue;
		// LayerUtility 的 scale_to_length 只有在 scale_to_side 已经是 shortest 时才是「目标短边」
		if (p.role === "length" && inputs.scale_to_side !== "shortest") continue;
		/* 数值角色要有个能算的当前值（连了线/留空的行 scanInputs 本来就不会给）。例外：COMBO 装数字的档位
		   （round_to_multiple 的 "8"）读回来是【字符串】，它同样是可用值 —— 写值时由 snapComboNumber 落到
		   该节点自己的列表上。 */
		const usableNumber = Number.isFinite(p.value) || (p.comboNumeric === true && Number.isFinite(Number(p.value)));
		if ((p.role === "width" || p.role === "height" || p.role === "factor" || p.role === "target" || p.role === "multiple" || p.role === "length") && !usableNumber) continue;
		p.autoPh = ph;
		if (!supported.includes(ph)) supported.push(ph);
	}
	const modeParam = params.find((p) => p.role === "mode");
	const sideParam = params.find((p) => p.role === "side");
	const modeNames = modeParam?.neutralToLiteral !== undefined ? Object.keys(modeParam.neutralToLiteral) : modeParam?.options ?? null;
	return {
		node: null, // caller fills: classify 是纯函数，node id 由外层遍历给出
		title: titleOf(node),
		class: classType,
		family: spec?.family ?? "unknown",
		tier,
		bindable,
		...(spec?.bindNote ? { bindNote: spec.bindNote } : {}),
		algorithms: spec?.algorithms ?? params.find((p) => p.role === "algorithm")?.options ?? null,
		...(modeParam?.options ? { modeOptions: modeParam.options } : {}),
		...(modeNames !== null ? { modeNames } : {}),
		...(sideParam?.options ? { sideOptions: sideParam.options } : {}),
		capabilities: [...new Set(params.map((p) => p.role).filter((role) => role !== null))],
		params,
		supported,
	};
}

/** 角色 → ph。`length` 只在 side=shortest 时按目标短边复用 target_short（recon R1.d 的最小闭环那一刀）。 */
function resizePhForRole(param, upscaleKind) {
	switch (param?.role) {
		case "width":
			return "resize_width";
		case "height":
			return "resize_height";
		case "algorithm":
			return "resize_algorithm";
		case "mode":
			return "resize_mode";
		case "side":
			return "resize_scale_side";
		case "factor":
			return upscaleKind ? (param.targetPh ?? "target_mult") : "resize_scale_value";
		case "target":
			return upscaleKind ? (param.targetPh ?? "target_mp") : null;
		case "length":
			return upscaleKind ? "target_short" : null;
		case "multiple":
			return "resize_multiple_of";
		default:
			return null;
	}
}

/** /object_info 的一条输入声明 → {type, options, min, max, step}；兼容 [枚举数组] 与 {combo:[...]} 两种形状。 */
function liveShapeOf(objectEntry, inputName) {
	const entry = objectEntry?.input?.required?.[inputName] ?? objectEntry?.input?.optional?.[inputName] ?? objectEntry?.required?.[inputName] ?? objectEntry?.optional?.[inputName] ?? null;
	if (entry === null || entry === undefined) return null;
	const first = Array.isArray(entry) ? entry[0] : undefined;
	if (Array.isArray(first)) return { type: "COMBO", options: first };
	if (typeof first === "string") {
		const rest = Array.isArray(entry) && entry.length > 1 && entry[1] !== null && typeof entry[1] === "object" ? entry[1] : {};
		return { type: first, options: Array.isArray(rest.values) ? rest.values : Array.isArray(rest.options) ? rest.options : undefined, min: rest.min, max: rest.max, step: rest.step };
	}
	return null;
}

/**
 * classifyResizeNodes(graph, {kind}) -> 图里每一个缩放档位，按 node id 自然序。
 * inspect（comfy_inspect 的 resizeNodes 字段）与 autoBind 的 R23 共用这一个入口。
 */
export function classifyResizeNodes(graph, { kind = null, objectInfo = null } = {}) {
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return [];
	const out = [];
	for (const [id, node] of Object.entries(graph)) {
		const info = classifyResizeNode(node, { kind, objectInfo });
		if (info === null) continue;
		info.node = id;
		out.push(info);
	}
	return out.sort((a, b) => compareNodeIds(a.node, b.node));
}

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
	/* 0.9.9 需求②: the upscale target knobs. The window is the UPSCALE one (2K floor → 16.777 MP ceiling),
	   NOT the 0.5–4 imageMp band and not the 二采 multiplier band above: offering 0.5 MP here would offer a
	   target this plugin refuses to run (below 2K). */
	target_mp: { min: UPSCALE_MIN_MP, max: UPSCALE_MAX_MP, step: 0.1, presets: [UPSCALE_MIN_MP, UPSCALE_DEFAULT_MP, 12, UPSCALE_MAX_MP] },
	target_short: { min: 1440, max: 8192, step: 1, integer: true },
	/* ResizeImageMaskNode's own `scale by multiplier` FLOAT window (0.01–8.0, PER EDGE). */
	target_mult: { min: UPSCALE_MULT_MIN, max: UPSCALE_MULT_MAX, step: 0.01 },
	/* 0.9.10 R1: 缩放节点的像素窗。这一窗取七个 class 里【最宽】的那一档（essentials 的 resize_width/
	   height 到 48000，core/KJv2 只到 16384）—— 面板给宽窗、写值时按该节点自己的窗校验（applyBindings
	   读 RESIZE_CLASS_SPECS 的 min/max），这样既不会在面板上给出节点拒绝的值，也不会把窄档偷偷放宽。 */
	resize_width: { min: 0, max: 48000, step: 1, integer: true },
	resize_height: { min: 0, max: 48000, step: 1, integer: true },
	/* essentials 的 rescale_factor 到 16.0，ImageScaleBy 的 scale_by 只到 8.0 ⇒ 同样按 class 校验。 */
	resize_scale_value: { min: 0.01, max: 16.0, step: 0.01 },
	resize_multiple_of: { min: 0, max: 512, step: 1, integer: true },
	/* COMBO 类 ph 故意【不给全局枚举】：recon R1.b「同一语义值在不同 class 的合法枚举不同 ⇒ 枚举必须按
	   class 存」。面板/模型要读条目行上的 resizeNodes 元数据（lib/inspect.js）才知道这一条能填哪几个；
	   这里给一份全局表就是下一个「写进节点被静默丢图」的源头。 */
	resize_algorithm: { perClassEnum: true },
	resize_mode: { perClassEnum: true, presets: [...RESIZE_MODE_NAMES] },
	resize_scale_side: { options: ["longest", "shortest", "width", "height"] },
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
/* 0.9.6 需求②: `inpaint` → `comfy_inpaint`. This map is the ONLY kind→tool table (index.js derives
   TOOL_BY_KIND from it — that const lives in lib/runtime.js; cite it BY NAME (the numeric line drifted once already), and tests/verify-seed-sidecar.mjs pins that the
   sidecar field follows it), so adding the row here is what makes the tool name real everywhere. */
export const KIND_TOOL_NAME = { image: "comfy_generate", edit: "comfy_edit", inpaint: "comfy_inpaint", outpaint: "comfy_outpaint", tts: "comfy_tts_form", video: "comfy_video", upscale: "comfy_upscale" };
/* 0.9.9 需求②: the row above is the ONLY kind→tool table (index.js derives TOOL_BY_KIND from it via
   lib/runtime.js, and tests/verify-seed-sidecar.mjs pins that the sidecar field follows it), so
   `upscale: "comfy_upscale"` is what makes the new tool name real in every printed surface. */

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

/** Entry-level catalogue/inspect fields (same pattern as twoPassEntryFields / rewriteBypassEntryFields). */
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

/* ------------------------------------------------------------------ 0.9.6 需求①：增链元数据
   `outpaintChain` 是「这张扩图条目的外补画板是插件注入的」那份凭据：撤销要靠它，目录行的 [已增链为扩图]
   标记也靠它。它跟 rewriteBypass 一样是**保存期由图推导**的键，所以读侧宽松、写侧严格：
   手改过的 index.json 不能让面板崩掉（读回 null = 没有链），而每一次写盘都必须形状完整，
   否则撤销会在缺边的情况下删错节点。
   注意：这里只做**形状**核对。「这条链在这张图里还在不在」要么由保存路由用 lib/outpaint.js 的
   chainStampShape/chainStampCoherent 严格核对，要么走下面 chainMetaMatchesGraph 的轻量版（编辑器
   存图那条路）。lib/workflows.js 不能 import lib/outpaint.js —— outpaint.js 已经 import 本模块。 */
const CHAIN_CARRIER_VALUES = ["linked", "GetImageSize", "none"];
const CHAIN_LEVEL_VALUES = ["goohai-board", "core-pad"];

function chainMetaEdges(list) {
	const edges = [];
	for (const edge of Array.isArray(list) ? list : []) {
		if (edge === null || typeof edge !== "object" || Array.isArray(edge)) continue;
		if (typeof edge.node !== "string" || edge.node === "") continue;
		if (typeof edge.input !== "string" || edge.input === "") continue;
		if (edge.literal === true) {
			// 情形 (b)：这条边原本是字面 widget（EmptyLatentImage / 条件节点的宽高），撤销要原样写回。
			const literal = edge.wasLiteral;
			const ok = (typeof literal === "number" && Number.isFinite(literal)) || (typeof literal === "string" && literal !== "");
			if (ok) edges.push({ node: edge.node, input: edge.input, literal: true, wasLiteral: literal });
			continue;
		}
		if (!Array.isArray(edge.was) || edge.was.length < 2) continue;
		if (typeof edge.was[0] !== "string" && typeof edge.was[0] !== "number") continue;
		if (typeof edge.was[1] !== "number" || !Number.isFinite(edge.was[1])) continue;
		// was[0] 保持原样（字符串或数字）：撤销接回去的那条边要跟增链前逐字节相同。
		edges.push({ node: edge.node, input: edge.input, was: [edge.was[0], edge.was[1]] });
	}
	return edges;
}

/** 宽松读（index.json 可能被手改）：认不出的形状读回 null，等于「这不是插件增的链」。 */
export function sanitizeChainMeta(value) {
	if (value === null || value === undefined || typeof value !== "object" || Array.isArray(value)) return null;
	if (value.pluginMade !== true) return null;
	const text = (v) => (typeof v === "string" && v !== "" ? v : null);
	const boardClass = text(value.boardClass);
	const boardId = text(value.boardId);
	const sourceKind = text(value.sourceKind);
	const level = text(value.level);
	if (boardClass === null || boardId === null || sourceKind === null) return null;
	if (level === null || !CHAIN_LEVEL_VALUES.includes(level)) return null;
	const inserted = Array.isArray(value.inserted) ? value.inserted.filter((id) => typeof id === "string" && id !== "") : [];
	const edges = chainMetaEdges(value.edges);
	if (inserted.length === 0 || edges.length === 0) return null;
	return {
		addedAt: typeof value.addedAt === "string" ? value.addedAt : "",
		boardClass,
		boardId,
		level,
		inserted,
		carrier: CHAIN_CARRIER_VALUES.includes(value.carrier) ? value.carrier : "none",
		edges,
		sourceKind,
		pluginMade: true,
	};
}

/** 严格写：形状不完整就抛，整条保存不写盘（路由据此回 400，并说明缺哪一项）。 */
export function validateChainMeta(value, label = "outpaintChain") {
	if (value === null || value === undefined) return null;
	if (value === false) return null;
	const clean = sanitizeChainMeta(value);
	if (clean === null) {
		throw new WorkflowValidationError(`${label} 增链元数据不完整：需要 {pluginMade:true, addedAt, boardClass, boardId, level(goohai-board|core-pad), inserted:[节点id…], carrier(linked|GetImageSize|none), edges:[{node,input,was:[生产者id,槽位]} 或 {node,input,literal:true,wasLiteral:原字面值}], sourceKind}`);
	}
	if (typeof value.addedAt !== "string" || value.addedAt === "") {
		throw new WorkflowValidationError(`${label} 增链元数据缺 addedAt（增链时间戳）`);
	}
	if (!Array.isArray(value.edges) || value.edges.length !== clean.edges.length) {
		throw new WorkflowValidationError(`${label} 增链元数据的 edges 里有认不出的条目（撤销会因此删错节点，插件拒绝写入）`);
	}
	if (!Array.isArray(value.inserted) || value.inserted.length !== clean.inserted.length) {
		throw new WorkflowValidationError(`${label} 增链元数据的 inserted 里有认不出的条目`);
	}
	return clean;
}

/**
 * 轻量一致性核对（store 内部用，不 import outpaint.js）：元数据点名的节点还在不在图里、
 * 画板类还是不是当初那个。编辑器存图（不重算链）时靠它把过期元数据摘掉，
 * 免得目录挂着 [已增链为扩图] 而图里早就没有画板。
 */
export function chainMetaMatchesGraph(graph, chain) {
	const clean = sanitizeChainMeta(chain);
	if (clean === null) return { ok: false, reason: "增链元数据形状不完整" };
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return { ok: false, reason: "图不是一个 API 图对象" };
	for (const id of clean.inserted) {
		if (!Object.hasOwn(graph, id)) return { ok: false, reason: `注入的节点 #${id} 不在图里` };
	}
	const board = graph[clean.boardId];
	if (board === undefined || board === null) return { ok: false, reason: `增链画板 #${clean.boardId} 不在图里` };
	if (board.class_type !== clean.boardClass) {
		return { ok: false, reason: `画板 #${clean.boardId} 的类是 ${String(board.class_type)}，元数据写的是 ${clean.boardClass}` };
	}
	for (const edge of clean.edges) {
		if (!Object.hasOwn(graph, edge.node)) return { ok: false, reason: `被改写过的那条边的宿主节点 #${edge.node} 不在图里` };
	}
	return { ok: true, reason: null };
}

/* ---------------------------------------------------------------------------
   0.9.6 需求②：局部重绘的「增蒙版入口」元数据（store/index.json 的 inpaintMask 键）。
   与上面那套增链元数据同一份纪律：宽松读（index.json 可能被手改 ⇒ 认不出就当没有）、
   严格写（形状不完整就抛，整条保存不写盘）、以及一次轻量图上核对（元数据点名的节点还在不在）。
   为什么插件注入的蒙版节点需要元数据：撤销要按【当初那条边】接回去（inpaintMask.was），
   而不是猜；目录挂 [蒙版入口: #2.masks] 这个标记也必须只认真正注入过的那一条边。
   ------------------------------------------------------------------------- */

/** 宽松读：认不出的形状读回 null（= 这条条目没有插件注入的蒙版入口）。 */
export function sanitizeInpaintMaskMeta(value) {
	if (value === null || value === undefined || typeof value !== "object" || Array.isArray(value)) return null;
	if (value.pluginMade !== true) return null;
	const text = (v) => (typeof v === "string" && v !== "" ? v : null);
	const maskNodeId = text(value.maskNodeId);
	const maskClass = text(value.maskClass);
	const channel = text(value.channel);
	const landingNode = text(value.landing?.node);
	const landingInput = text(value.landing?.input);
	if (maskNodeId === null || maskClass === null || channel === null || landingNode === null || landingInput === null) return null;
	/* was 是撤销要接回去的那条边：只有【连线】形态（[生产者id, 槽位]）认得下；
	   字面值那种本卡不产生（识别规则只认被蒙版生产者喂着的连线输入），所以认不出就整条读回 null，
	   免得挂着元数据却撤销不回原边 —— 那是「删了作者的节点却接不回去」级别的破坏。 */
	const was = Array.isArray(value.was) && value.was.length === 2 && (typeof value.was[0] === "string" || typeof value.was[0] === "number") && Number.isFinite(Number(value.was[1]))
		? [value.was[0], Number(value.was[1])]
		: null;
	if (was === null) return null;
	const binding =
		value.binding !== null && typeof value.binding === "object" && text(value.binding.node) !== null && text(value.binding.input) !== null && text(value.binding.ph) !== null
			? { node: text(value.binding.node), input: text(value.binding.input), ph: text(value.binding.ph) }
			: null;
	return {
		addedAt: typeof value.addedAt === "string" ? value.addedAt : "",
		maskNodeId,
		maskClass,
		channel,
		landing: { node: landingNode, input: landingInput },
		was,
		...(binding === null ? {} : { binding }),
		pluginMade: true,
	};
}

/** 严格写：形状不完整就抛（路由据此回 400，并说明缺哪一项）。`null`/`undefined` 是「没有/删键」三态，不抛。 */
export function validateInpaintMaskMeta(value, label = "inpaintMask") {
	if (value === null || value === undefined || value === false) return null;
	const clean = sanitizeInpaintMaskMeta(value);
	if (clean === null) {
		throw new WorkflowValidationError(
			`${label} 增蒙版入口元数据不完整：需要 {pluginMade:true, addedAt, maskNodeId, maskClass, channel, landing:{node,input}, was:[原生产者id,槽位], binding:{node,input,ph:"mask_name"}}（was 必须是连线形态，插件不撤销自己接不回去的边）`,
		);
	}
	if (typeof value.addedAt !== "string" || value.addedAt === "") {
		throw new WorkflowValidationError(`${label} 增蒙版入口元数据缺 addedAt（注入时间戳）`);
	}
	return clean;
}

/** 轻量一致性核对（编辑器存图不重算落点时用）：注入的节点还在不在、被改的那条边的宿主节点还在不在。 */
export function inpaintMaskMetaMatchesGraph(graph, meta) {
	const clean = sanitizeInpaintMaskMeta(meta);
	if (clean === null) return { ok: false, reason: "增蒙版入口元数据形状不完整" };
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return { ok: false, reason: "图不是一个 API 图对象" };
	if (!Object.hasOwn(graph, clean.maskNodeId)) return { ok: false, reason: `注入的蒙版节点 #${clean.maskNodeId} 不在图里` };
	if (graph[clean.maskNodeId]?.class_type !== clean.maskClass) {
		return { ok: false, reason: `蒙版节点 #${clean.maskNodeId} 的类是 ${String(graph[clean.maskNodeId]?.class_type)}，元数据写的是 ${clean.maskClass}` };
	}
	if (!Object.hasOwn(graph, clean.landing.node)) return { ok: false, reason: `被改写过的那条边的宿主节点 #${clean.landing.node} 不在图里` };
	return { ok: true, reason: null };
}

/* ---------------------------------------------------------------------------
   1.0.2 R1（docs/1.0.2-chain-replacement-design.md §2.5）：局部重绘「蒙版处理链」的换链元数据
   （store/index.json 的 inpaintChain 键）。与上面两条同一套纪律：宽松读 / 严格写 / 一次轻量图上核对。
   词表（variant id、链标签精确串、模板 id、节点前缀）放在这里而不是 lib/inpaint-chain.js，
   因为这条键的【契约】属于 store：workflows.js 不 import inpaint-chain.js（那边 import 这边），
   形状校验要认「标签与 variant 是不是同一套」，词表就必须在这边。inpaint-chain.js 再 re-export 一次，
   面板与路由两处 import 出来的字符串永远是同一份。
   为什么要这条元数据：R2 的抽屉要知道「这条目现在挂的是哪一套链、能不能换」，撤销/再换要按插件放过的
   那批节点动手（nodes 清单），而不是靠再去认一遍图 —— 认图会误伤用户自己接的自定义分支。
   ------------------------------------------------------------------------- */

/** 两套链的 variant id（换链路由的 target、元数据的 variant/fromVariant 都用这两个词）。 */
export const INPAINT_CHAIN_VARIANTS = Object.freeze(["goohai", "layerstyle"]);

/** 链标签的精确串（§2.1：一字不可改，R2 的面板与目录都按它显示与换链）。 */
export const INPAINT_CHAIN_TAGS = Object.freeze({
	goohai: "Goohai蒙版处理",
	layerstyle: "Layerstyle蒙版处理",
});

/** 换链用的模板 id（日后模板改版，靠它判断这条目是旧版模板换出来的）。 */
export const INPAINT_CHAIN_TEMPLATE_IDS = Object.freeze({
	goohai: "dshic_g_v1",
	layerstyle: "dshic_l_v1",
});

/** 插件放下的链节点统一前缀：nodes 清单、幂等重插、「这一枚是不是插件放的」都靠它判断。 */
export const INPAINT_CHAIN_NODE_PREFIX = "dshic_";

/** 宽松读（index.json 可能被手改）：认不出的形状读回 null，等于「这条目没有插件换过的蒙版处理链」。 */
export function sanitizeInpaintChainMeta(value) {
	if (value === null || value === undefined || typeof value !== "object" || Array.isArray(value)) return null;
	if (value.pluginMade !== true) return null;
	if (!INPAINT_CHAIN_VARIANTS.includes(value.variant)) return null;
	const text = (v) => (typeof v === "string" && v !== "" ? v : null);
	const templateId = text(value.templateId);
	const tag = text(value.tag);
	if (templateId === null || tag === null) return null;
	if (templateId !== INPAINT_CHAIN_TEMPLATE_IDS[value.variant]) return null;
	// 标签与 variant 必须同一套：脏数据（标签写着 Goohai、variant 写 layerstyle）读回 null，
	// 免得面板按一个假的 variant 去画换链按钮。
	if (tag !== INPAINT_CHAIN_TAGS[value.variant]) return null;
	const nodes = Array.isArray(value.nodes) ? value.nodes.filter((id) => typeof id === "string" && id.startsWith(INPAINT_CHAIN_NODE_PREFIX)) : [];
	if (nodes.length === 0) return null;
	const fromVariant = INPAINT_CHAIN_VARIANTS.includes(value.fromVariant) ? value.fromVariant : null;
	return {
		addedAt: typeof value.addedAt === "string" ? value.addedAt : "",
		variant: value.variant,
		fromVariant,
		templateId,
		nodes,
		tag,
		switchedBy: value.switchedBy === "manual" ? "manual" : "auto",
		pluginMade: true,
		/* 1.0.3 待①: 「识别」与「可用」拆开之后，保存/导入路径会在【节点可用性还没判定】时就先写下链身份
		   （identified:true, applied:false）—— 图一个字节没改，只是认出了这是哪一套链、补上链标签，让卡片
		   立刻有换链入口。这两个键只在显式标了 applied:false 时读回（旧 stamp 没有这一键 ⇒ 逐字节不变），
		   客户端 chainTagOf 仍按 variant/tag 认链，多出来的两键是 additive，不破坏既有读法。 */
		...(value.applied === false ? { identified: true, applied: false } : {}),
	};
}

/** 严格写：形状不完整就抛（路由据此回 400/500，并说明缺哪一项）。`null`/`undefined` 是「没有/删键」那一态，不抛。 */
export function validateInpaintChainMeta(value, label = "inpaintChain") {
	if (value === null || value === undefined || value === false) return null;
	const clean = sanitizeInpaintChainMeta(value);
	if (clean === null) {
		throw new WorkflowValidationError(
			`${label} 换链元数据不完整：需要 {pluginMade:true, addedAt, variant(goohai|layerstyle), fromVariant:variant|null, templateId(dshic_g_v1|dshic_l_v1), nodes:[以 ${INPAINT_CHAIN_NODE_PREFIX} 开头的节点id…], tag(与 variant 同一套的链标签), switchedBy(auto|manual)}`,
		);
	}
	if (typeof value.addedAt !== "string" || value.addedAt === "") {
		throw new WorkflowValidationError(`${label} 换链元数据缺 addedAt（换链时间戳）`);
	}
	if (!Array.isArray(value.nodes) || value.nodes.length !== clean.nodes.length) {
		throw new WorkflowValidationError(`${label} 换链元数据的 nodes 里有认不出的条目（id 必须以 ${INPAINT_CHAIN_NODE_PREFIX} 开头）：插件拒绝写入，否则日后换链会漏摘节点`);
	}
	if (value.switchedBy !== undefined && value.switchedBy !== "auto" && value.switchedBy !== "manual") {
		throw new WorkflowValidationError(`${label} 换链元数据的 switchedBy 只能是 "auto" 或 "manual"`);
	}
	return { ...clean, switchedBy: value.switchedBy === "manual" ? "manual" : "auto" };
}

/** 轻量一致性核对（编辑器存图不重算链时用）：元数据点名的那批模板节点还在不在图里。 */
export function inpaintChainMetaMatchesGraph(graph, meta) {
	const clean = sanitizeInpaintChainMeta(meta);
	if (clean === null) return { ok: false, reason: "换链元数据形状不完整" };
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return { ok: false, reason: "图不是一个 API 图对象" };
	for (const id of clean.nodes) {
		if (!Object.hasOwn(graph, id)) return { ok: false, reason: `换链放下的节点 #${id} 不在图里` };
		if (typeof graph[id]?.class_type !== "string" || graph[id].class_type === "") return { ok: false, reason: `节点 #${id} 没有 class_type（被改过或导出时丢了）` };
	}
	return { ok: true, reason: null };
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
/* 0.9.6 需求①: 增链标记（目录行 / comfy_inspect 行都用它）。只有 index.json 里带 outpaintChain 元数据的
   条目才挂这个标记 —— 用户自带外补画板的扩图条目**不挂**（那不是插件注入的，挂上会让人误以为能撤销）。 */
export const OUTPAINT_CHAIN_MARK = " [已增链为扩图";
export function outpaintChainMark(chain) {
	const clean = sanitizeChainMeta(chain);
	if (clean === null) return "";
	return `${OUTPAINT_CHAIN_MARK}（插件注入 ${clean.boardClass} #${clean.boardId}）]`;
}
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
/* 0.9.6 R20（docs/0.9.6-recon.md §4.3，captain 裁定 1）：条件节点**自带** prompt widget 的那一类。
   MiniMaxH3ImageConditioning 的类名里有 Conditioning，靠正则就够；MiniMaxH3ReferenceToVideo 没有
   （H3 的参考图→视频条件节点），所以补进白名单。进白名单的判据只有一条：这个类的 `prompt` 输入
   就是喂给模型的文本（真机 /object_info 里它是 STRING），绑上去等于「用户改提示词」。 */
const R20_CONDITIONING_CLASSES = new Set(["MiniMaxH3ImageConditioning", "MiniMaxH3ReferenceToVideo"]);
const R20_CONDITIONING_CLASS_RE = /Conditioning/i;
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
	/* 0.9.6 需求② (Captain ruling #3, t7): `inpaint` gets the same multi-slot derivation as `edit`.
	   A repaint entry is an image-edit graph with a mask wired in, and the user asked for the slots to be
	   reserved "像常规图像编辑工作流那样" — so the class table (MULTI_IMAGE_CLASS_BASE), the generic
	   ≥2-slot fallback and the cap all apply unchanged. Nothing else in this function is kind-aware. */
	if (kind !== "edit" && kind !== "inpaint") return null;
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
	/* 0.9.6 需求② (Captain ruling #3): `inpaint` reads the multi-slot ladder exactly like `edit` — a repaint
	   entry is an image-edit graph plus a mask, and the user asked for its reference slots to be reserved the
	   same way ("像常规图像编辑工作流那样预留多图插槽"). Unmarked repaint graphs still get the historical
	   4-name list, so an import nobody marked keeps the old shape. */
	const imageSlots = (kind === "edit" || kind === "inpaint") && multiImageEntryFields(graph, kind).multiImageInput ? IMAGE_SLOT_PH : LOAD_IMAGE_PH;
	loadImages.forEach((row, index) => {
		if (index >= imageSlots.length) return; // a 9th LoadImage is candidate-only
		// kinds with several image parameters (edit: image..image8; video: image..image4 too,
		// SPEC-video-twopass.md §1) fill the slot ladder, the rest upload one image only
		if (kind !== "edit" && kind !== "video" && kind !== "inpaint" && index >= 1) return;
		add(row, imageSlots[index]);
	});

	/* R19 — the mask slot of a local-repaint graph (0.9.6 需求②). Only `LoadImageMask.image` is offered, and
	   only for kind==="inpaint": that node is what reads a black-and-white PNG honestly (channel:"red",
	   白=255=要重绘), while a plain `LoadImage` on this kind is the main picture or a reference — never the
	   mask. A graph the plugin already chained carries the binding in its own stamp (lib/inpaint.js), so this
	   rule is what lets a hand-wired mask chain show up in analyze / the panel instead of staying invisible.
	   Nothing else in autoBind is mask-aware, and no other kind can reach this rule. */
	if (kind === "inpaint") {
		const maskRows = rows
			.filter((row) => row.class === "LoadImageMask" && row.input === "image")
			.sort((a, b) => trailingTitleNumber(a.title) - trailingTitleNumber(b.title) || compareNodeIds(a.node, b.node));
		const maskRow = maskRows.find((row) => !taken.has(keyOf(row)));
		if (maskRow !== undefined) add(maskRow, "mask_name", true);
	}

	/* R19b (v1.0.1 R2) — the MARK COLOUR of that same local-repaint chain. Same gating discipline as R19:
	   kind==="inpaint" only, so an edit / image / upscale graph that happens to paint a mask never gets a
	   ph no parameter would ever fill; the class+input test is the node's own spelling, never its display
	   title; and only the FIRST sorted DrawMaskOnImage row is bound, so a graph painting several masks
	   keeps one honest knob instead of several that all answer the same name. `taken` already stops a row
	   autoBind bound twice; the ph-level guard below stops it when the caller (or the read-side backfill)
	   arrives with an existing mask_color binding, so re-saving never doubles the binding. */
	if (kind === "inpaint" && !bindings.some((b) => String(b?.ph ?? "") === MASK_COLOR_PH)) {
		const colorRow = maskColorRows(graph).find((row) => !taken.has(keyOf(row)));
		if (colorRow !== undefined) add(colorRow, MASK_COLOR_PH);
	}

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

	/* R20 (0.9.6 需求② 的顺带项，recon §4.3；captain 裁定「R20 只在 T3 做，T5 继承」) —
	   条件节点自己带一个 prompt widget 的图（H3 局部重绘样本：#10 MiniMaxH3ImageConditioning.inputs.prompt
	   是作者写的字面中文「移除蓝色区域，该蓝色区域为红色西服」）。这种图没有任何提示词文本节点：
	   R2 只认 ComfySwitchNode/TextGenerate，R3 只认 TextEncode*，R3b 只认 easy positive/positive，
	   R3c 只认标题带「文本/提示词」的 Text 节点，R18 只顺连线找源头 ⇒ 五条规则全空枪，
	   表单里的 prompt 无处可写，用户看到的就是「这条扩图条目的提示词不生效」（本地实测）。
	   限定条件类是硬护栏：绑错的 prompt widget（某个 TTS / 文本工具节点的 prompt）就是 0.8.3 R3 那类误绑。
	   排在 R18 之前是有意的：字面 widget 是作者留的唯一入口，语义比「顺线找源头」更直接；
	   R18 自己带 `!bindings.some(ph==="prompt")` 护栏，所以这里绑上之后 R18 自动让位
	   ⇒ minimax-h3-edit（#178.prompt 是**连线** ← #279，不是字面值）不会在这里被抢走，R18 照旧。
	   只认 UNWIRED 的字面字符串（scanInputs 对连线输入给的不是 string），并且磁盘勘探过
	   workflows/ + store/workflows/ + preview/ 共 17 张图：满足这条的行数为 0 ⇒ 已发布条目零改动面。 */
	if (!bindings.some((binding) => binding.ph === "prompt")) {
		const pool = rows
			.filter((row) => row.input === "prompt")
			.filter((row) => typeof row.value === "string" && row.value !== "")
			.filter((row) => R20_CONDITIONING_CLASS_RE.test(row.class) || R20_CONDITIONING_CLASSES.has(row.class))
			.sort((a, b) => compareNodeIds(a.node, b.node));
		for (const row of pool) {
			// allowLongText：作者写在 widget 里的那段就是这条工作流的提示词本体，长度不是排除理由（同 R3c）。
			// system-ish 的护栏保留：输入名或节点标题里带 system 的一律不抢。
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
	/* 0.9.9 需求②: kind=upscale exposes NO steps knob, so binding one would strand {{steps}} in the graph
	   on every call that omits it — lib/runtime.js's leftover-check throws on exactly that. A SeedVR2
	   template's KSampler runs one step at cfg=1 BY DESIGN: that is part of the flow, not a user knob. */
	if (kind !== "upscale" && stepsRow !== undefined) add(stepsRow, "steps");

	/* R7 — cfg (any kind) and denoise (edit + inpaint: only an edit-family graph has a strength to trade).
	   0.9.11 复测（局部重绘二，docs/0.9.x-backlog.md:51-52）：门从「edit only」放开到 `edit || inpaint`。
	   理由是一条 inpaint 条目【本来就是】一张 image-edit 图加一份蒙版（R1 的多图槽阶梯早就按同一口径把
	   inpaint 当 edit 看，见上面 :1831 那段 0.9.6 需求② 的队长裁定 #3），它身上的 denoise（重绘强度）
	   正是用户在卡片上要调的那一枚旋钮。upscale 仍然不绑（0.9.9 需求②：comfy_upscale 没有 denoise 旋钮，
	   绑上就是每次省略时把 {{denoise}} 留在图里 ⇒ leftover-check 直接 kill 这一发，同 R6/R7 的 cfg 那一支）。
	   image / video / outpaint / tts 一律不放开：它们没有 denoise 这个可给的参数，放开同样会撞 leftover-check。
	   【已知边界】autoBind 只在条目【保存/重绑】那一次跑：已经存在的 inpaint 条目不会自动多出新绑定，
	   要在面板里重新绑定/重存一次，卡片上的降噪滑杆才会出现（未重绑 ⇒ 载荷 denoise.bound:false，
	   卡片按「没有绑定」那一态说明并把这一键不发）。 */
	const cfgRow = firstOf(rows.filter((row) => scalar(row, "cfg")));
	/* 0.9.9 需求②: same reason as R6 — comfy_upscale has no cfg parameter, so the authored cfg stays. */
	if (kind !== "upscale" && cfgRow !== undefined) add(cfgRow, "cfg");
	if (kind === "edit" || kind === "inpaint") {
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

	/* R23 (0.9.10 R1) — 像素域缩放档位（docs/0.9.10-recon.md R1.d/R1.e）。位置是硬要求：R8/R9 之后、
	   R10 之前，也就是「先专用、后通用」。护栏逐条来自 recon：
	     · 只走 classifyResizeNode 认出来的档位（精确配方式 7 个 class + 同名兜底），ph 由那张表的
	       `autoPh` 给出 ⇒ comfy_inspect 的 `supported` 与这里绑出来的东西是同一份判据。
	     · 取位靠 taken-set：缩放节点自己的 width/height 先被 resize_* 占走，R10 的
	       `firstOf(rows.filter(scalar(r, "width"|"height")))` 会跳过已占的行 ⇒ 它再也抢不到缩放节点的
	       宽高（这正是 recon 点的 :1597 风险）。故意【不】加「有缩放节点就整条关掉 R10」的粗闸：
	       inpaint/video 图里的 latent 节点未必叫 EmptyLatentImage，那种一刀切会把这些条目已有的
	       width/height 槽位没收掉，是回归而不是修复。
	     · target_* 三枚只在 kind=upscale 复用（R22 的既有地盘，运行期只有那一档会自己算目标面积）；
	       R22 在下面看的是 taken 行，所以同一个 widget 不会被绑两次。
	     · 孤海那条缩放节点（bindable:false）与 R13 的 megapixels+multiple 选择器都【不进来】：
	       0.9.9 的外补几何链在运行期自己写 将边缩…/整除数，Qwen-2.1 现有绑定一位不动。
	     · video 只碰像素档，R16 的二采 latent 倍率（upscale ph）不在这张表里 ⇒ 两段式规则不受影响。 */
	if (RESIZE_R23_KINDS.has(kind)) {
		for (const info of classifyResizeNodes(graph, { kind })) {
			if (info.bindable !== true) continue;
			for (const param of info.params) {
				if (typeof param.autoPh !== "string") continue;
				const row = rows.find((candidate) => candidate.node === info.node && candidate.input === param.name);
				if (row === undefined || row.excluded || taken.has(keyOf(row))) continue;
				add(row, param.autoPh);
			}
		}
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

	/* R21 (0.9.8 需求①) — an edit entry ALWAYS owns its output size. Every rule above has had its
	   shot at width/height (R8's EmptyLatentImage carrier, R9's titled constants, R10's fallback);
	   whatever they left unclaimed, `requiredEditSizeBindings` claims now — including inputs that still
	   arrive wired from a size chain (#32.width ← #50 GetImageSize, #178.width ← #191 easy imageSize).
	   At submit `applyBindings` writes the resolved numbers straight into those inputs, which truncates
	   the wire and leaves the upstream size node inert: the same move `bypassResolutionSelector` makes
	   for a ResolutionSelector graph. Only kind=edit gets this treatment. */
	if (kind === "edit") {
		for (const row of requiredEditSizeBindings(graph, kind, bindings)) {
			const sizeKey = `${row.node}\u0000${row.input}`;
			if (taken.has(sizeKey)) continue;
			taken.add(sizeKey);
			bindings.push(row);
		}
	}

	/* R22 (0.9.9 需求②) — a high-res-repair entry owns its TARGET, and the two SeedVR2 families state
	   that target in different units, so the ph carries the unit of the input it lands on:
	     · ResizeImageMaskNode `resize_type.megapixels` (its "scale total pixels" option) is an AREA in
	       megapixels → ph `target_mp`, written as-is; the node keeps the aspect ratio itself
	       (nodes_post_processing.py:356 scale_total_pixels).
	     · ResizeImageMaskNode `resize_type.multiplier` (the shipped template's "scale by multiplier") is
	       PER EDGE (scale_by: width = round(in_w * multiplier)) → ph `target_mult`. The run computes
	       sqrt(targetArea / baseArea) per call, so an authored 4 never silently means 4× on some other
	       picture — and lib/runtime.js checks the node's own 0.01–8.0 window before submitting.
	     · SeedVR2VideoUpscaler `resolution` is the target SHORT EDGE in px (upstream README: "Target
	       resolution for shortest edge") → ph `target_short`, computed from the base aspect ratio.
	   All three are numeric widgets, and applyBindings writes exactly what the run computed — the values
	   must arrive as numbers, because a string in a FLOAT/INT input makes ComfyUI drop the whole graph.
	   Matched by node class on purpose: a bare `resolution` / `size` int on some other node is not a
	   target this plugin knows how to drive. Nothing else in autoBind is target-aware. */
	if (kind === "upscale") {
		for (const row of rows) {
			if (row.excluded || taken.has(keyOf(row))) continue;
			if (typeof row.value !== "number" || !Number.isFinite(row.value)) continue;
			if (row.class === "ResizeImageMaskNode") {
				if (row.input === "resize_type.megapixels") add(row, "target_mp");
				else if (row.input === "resize_type.multiplier") add(row, "target_mult");
				continue;
			}
			if (row.class === "SeedVR2VideoUpscaler" && row.input === "resolution") add(row, "target_short");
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
 * 0.9.8 需求① — the size knob every image-edit entry must have.
 *
 * The 0.6.0 「基于主图尺寸」 recognition is GONE. Reporting that an edit graph takes its size off the
 * input picture only ever told the caller to go and pick another entry, so the plugin now fixes it: an
 * edit entry gets a forced `width`/`height` binding on the node that CONSUMES the size, even when that
 * input still arrives by a wire (GetImageSize / easy imageSize / ResizeImageMaskNode → the conditioning
 * node). `requiredEditSizeBindings` below is that rule, `forcedEditSizeBindingOk` is the matching
 * exception in `checkBindings`, and `applyBindings` performs the truncation at submit — params.width /
 * params.height land as number literals and the upstream size node simply stops mattering.
 */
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

/** Which edge of the frame an input name names (`width` / `height`), or null when it is not a size input. */
function sizePhOfInput(input) {
	if (typeof input !== "string" || !SIZE_INPUT_RE.test(input)) return null;
	const segments = input.split(/[._]/);
	const last = String(segments[segments.length - 1]).toLowerCase();
	return last === "width" || last === "height" ? last : null;
}

/** The two placeholders every edit entry must be able to size with. */
const EDIT_SIZE_PH = ["width", "height"];

/**
 * forcedEditSizeBindingOk(graph, binding, kind) — the ONE case in which a saved binding may legally sit
 * on a WIRED input (0.9.8 需求①). Deliberately narrow: only an edit entry, only the `width` / `height`
 * placeholders, only on a node that exists, can be inspected (not opaque — an uninstalled custom node is
 * not ours to resize) and is NOT itself an image-size producer (binding `GetImageSize` would bind the
 * wrong end of the chain and change nothing). Every other wired binding stays a violation.
 */
export function forcedEditSizeBindingOk(graph, binding, kind) {
	if (kind !== "edit") return false;
	const ph = binding?.ph;
	if (ph !== "width" && ph !== "height") return false;
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return false;
	const id = typeof binding?.node === "string" ? binding.node : "";
	if (id === "" || !Object.hasOwn(graph, id)) return false;
	const node = graph[id];
	if (node === undefined || isOpaqueNode(node)) return false;
	if (isImageSizeSourceClass(node.class_type)) return false;
	return sizePhOfInput(binding?.input) === ph;
}

/**
 * requiredEditSizeBindings(graph, kind, bindings) -> [{ node, input, ph }]
 *
 * The `width` / `height` rows an edit entry is MISSING — at most one per placeholder, and never a second
 * row while that placeholder is already bound somewhere (a scalar width claimed by R8/R9/R10 stays bound
 * exactly once). Call it with the bindings that already exist — autoBind's own, or the ones a save payload
 * carries — and it fills only the gap. Selection discipline:
 *  - only kind=edit ever gets a row: image / inpaint / outpaint / video / tts keep the old autoBind;
 *  - an input already bound under ANY ph is skipped, so nothing is ever bound twice;
 *  - an image-size producer (LoadImage / GetImageSize / ResizeImageMaskNode / easy imageSize /
 *    ImageScale*) is never the target: the knob belongs on the node that CONSUMES the size (#32
 *    MiniMaxH3ImageConditioning, #178 MiniMaxH3ReferenceToVideo), not on the chain that used to feed it;
 *  - ids the rewrite-chain pass cuts are skipped (they never reach ComfyUI), as are opaque nodes;
 *  - preference order: the node already carrying the SIBLING edge's binding, then a node carrying both
 *    edges, then natural node-id order — deterministic, so analyze / save / migrate derive the same rows.
 * A graph with no usable size input reports no rows: nothing is invented, and that entry keeps whatever
 * sizing it has (the runtime then sizes off the input picture — the 空参 rule in lib/pixels.js).
 */
export function requiredEditSizeBindings(graph, kind, bindings) {
	if (kind !== "edit") return [];
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return [];
	const boundKeys = new Set();
	const boundByPh = new Map();
	for (const binding of bindings ?? []) {
		if (typeof binding?.node !== "string" || typeof binding?.input !== "string") continue;
		boundKeys.add(`${binding.node}\u0000${binding.input}`);
		if (binding.ph !== "width" && binding.ph !== "height") continue;
		const owners = boundByPh.get(binding.ph) ?? new Set();
		owners.add(binding.node);
		boundByPh.set(binding.ph, owners);
	}
	const missing = EDIT_SIZE_PH.filter((ph) => (boundByPh.get(ph)?.size ?? 0) === 0);
	if (missing.length === 0) return [];
	/* The same ids autoBind refuses to touch: a node the rewrite-chain pass deletes has no input left. */
	let cut = new Set();
	try {
		const bypass = detectRewriteChain(graph);
		if (bypass.detected) cut = new Set(bypass.chain);
	} catch {
		cut = new Set();
	}
	const rows = [];
	const claimed = new Set();
	for (const ph of missing) {
		const sibling = EDIT_SIZE_PH.find((other) => other !== ph);
		const candidates = [];
		for (const [id, node] of Object.entries(graph)) {
			if (cut.has(id) || isOpaqueNode(node) || isImageSizeSourceClass(node.class_type)) continue;
			const inputs = inputsOfNode(node);
			if (inputs === null) continue;
			let bothEdges = false;
			for (const name of Object.keys(inputs)) if (sizePhOfInput(name) === sibling) bothEdges = true;
			for (const input of Object.keys(inputs)) {
				if (sizePhOfInput(input) !== ph) continue;
				const key = `${id}\u0000${input}`;
				if (boundKeys.has(key) || claimed.has(key)) continue;
				candidates.push({ node: id, input, ph, hasSibling: boundByPh.get(sibling)?.has(id) === true, bothEdges });
			}
		}
		if (candidates.length === 0) continue;
		candidates.sort(
			(a, b) =>
				Number(b.hasSibling) - Number(a.hasSibling) ||
				Number(b.bothEdges) - Number(a.bothEdges) ||
				compareNodeIds(a.node, b.node) ||
				(a.input < b.input ? -1 : a.input > b.input ? 1 : 0),
		);
		const pick = candidates[0];
		claimed.add(`${pick.node}\u0000${pick.input}`);
		rows.push({ node: pick.node, input: pick.input, ph });
	}
	return rows;
}

/**
 * withRequiredEditSizeBindings(graph, kind, bindings) -> the same list plus the missing forced rows.
 *
 * The one place that decides how a persisted binding list is completed, so the panel's save route, the
 * settings import path and every test agree on the rule. A non-edit kind — or an edit entry that already
 * carries both edges — comes back as the SAME array object it was given: callers compare identity to
 * decide whether anything was added, and no save path pays for a copy it does not need.
 */
export function withRequiredEditSizeBindings(graph, kind, bindings) {
	const list = Array.isArray(bindings) ? bindings : [];
	const extra = requiredEditSizeBindings(graph, kind, list);
	return extra.length === 0 ? list : [...list, ...extra];
}

/**
 * Apply stored bindings to a graph (in place; the graph is already the tool's own
 * copy). Bindings are lenient: a missing ph keeps the graph's original value, and a
 * binding pointing at a node/input that is gone is skipped rather than fatal — unlike
 * the strict leftover-placeholder check used for yaml entries.
 */
/**
 * 0.9.10 R1 (recon R1.e): the ph whose value MUST arrive typed. ComfyUI drops the whole prompt
 * silently when an INT/FLOAT widget holds a string (the reason `upscale` / `stage1_steps` were
 * already normalized here), so a resize ph coming from JSON — a panel field, an LLM that wrote
 * `"1024"`, an entry `defaults` blob — is coerced the same way: `int` rounds, `number` only requires
 * a finite number, and the class's OWN min/max (RESIZE_CLASS_SPECS / a live /object_info shape) is
 * enforced, never a global window. The three 0.9.9 target phs are coerced but NOT range-checked:
 * lib/runtime.js's upscale-target step owns that window and already throws on an out-of-band target.
 */
export const BIND_NUMERIC_PH = Object.freeze({ target_mp: "number", target_mult: "number", target_short: "int", resize_width: "int", resize_height: "int", resize_scale_value: "number", resize_multiple_of: "int" });
/** COMBO ph: the legal spelling is the NODE's own enum, never a global list (recon R1.b). */
const BIND_ENUM_PH = new Set(["resize_algorithm", "resize_mode", "resize_scale_side"]);

/** The classify row for one binding's input, or null when the node is not a recognized resize node. */
function resizeParamOfBinding(graph, binding) {
	const info = classifyResizeNode(graph?.[binding?.node], { kind: null });
	if (info === null) return null;
	return info.params.find((param) => param.name === binding?.input) ?? null;
}

/** Snap a requested 对齐值 onto the node's own COMBO list (`round_to_multiple: "8" … "None"`). */
function snapComboNumber(value, options) {
	const numbers = options.map((one) => ({ one: String(one), n: Number(one) })).filter((row) => Number.isFinite(row.n));
	if (numbers.length === 0) return null;
	const wanted = Number(value);
	if (!Number.isFinite(wanted)) return null;
	if (wanted <= 0) {
		/* 「不对齐」那一档在 COMBO 里是字面 "None"：Number("None")=NaN，所以上面的 numbers 里找不到它。 */
		const off = options.find((one) => ["none", "off", "", "0"].includes(String(one).trim().toLowerCase()));
		if (off !== undefined) return String(off);
	}
	return numbers.reduce((best, row) => (Math.abs(row.n - wanted) < Math.abs(best.n - wanted) ? row : best), numbers[0]).one;
}

/**
 * normalizeBindValue(ph, value, graph, binding) -> the value to write, or a throw naming the node.
 * A legal-but-different spelling is TRANSLATED (`keep_aspect` → `resize` / `keep proportion` / `fit`),
 * an illegal one is refused here instead of reaching ComfyUI and losing the whole graph.
 */
function normalizeBindValue(ph, value, graph, binding) {
	const numeric = BIND_NUMERIC_PH[ph];
	const param = BIND_ENUM_PH.has(ph) || numeric !== undefined ? resizeParamOfBinding(graph, binding) : null;
	if (numeric !== undefined) {
		/* 形状是 COMBO 的「整除对齐」（LayerUtility 的 round_to_multiple 就是 ["8"…"None"]）：
		   这一路不能按 INT 直塞，否则写进一个节点没有的档位同样会被静默丢图 ⇒ 贴到它自己的列表上。 */
		if (param?.comboNumeric === true) {
			const snapped = snapComboNumber(value, param.options ?? []);
			if (snapped === null) throw new Error(`${ph} must snap onto #${binding.node}.${param.name}'s list ${JSON.stringify(param.options ?? [])} (got ${JSON.stringify(value)})`);
			return snapped;
		}
		const number = Number(value);
		/* 这一路 param 可以是 null（绑定打在一个没被认出来的节点上）：原先写 `?? input` 是一个
		   作用域里根本不存在的名字 ⇒ 布尔打到那种行时抛的是 ReferenceError，把「这条绑定值类型不对」
		   说成插件炸了。节点输入名就在 binding 自己身上。 */
		if (typeof value === "boolean") throw new Error(`${ph} must be a number, not the boolean ${JSON.stringify(value)} (#${binding.node}.${param?.name ?? binding?.input ?? "?"})`);
		if (!Number.isFinite(number)) throw new Error(`${ph} must be a number (got ${JSON.stringify(value)})`);
		if (String(ph).startsWith("resize_")) {
			if (param?.min !== undefined && number < Number(param.min)) throw new Error(`${ph} is below #${binding.node}.${param.name}'s own minimum ${param.min} (got ${number})`);
			if (param?.max !== undefined && number > Number(param.max)) throw new Error(`${ph} exceeds #${binding.node}.${param.name}'s own maximum ${param.max} (got ${number})`);
		}
		return numeric === "int" ? Math.round(number) : number;
	}
	/* v1.0.1 R2: mask_color is a free-form STRING — KJ 的 apply() 自己解析 "r, g, b" 和 # 开头的 hex
	   （mask_nodes.py:1557 要求以 # 起头：#RGB / #RGBA / #RRGGBB / #RRGGBBAA，【裸 hex 不认】），所以插件把调用方
	   给的字符串原样写下去（同一条通道，不开私路）。只挡一种钉法：空串会让那一格拿到一个解析不了的值，而面板的
	   「（不绑定）」/ 清空走的是【没有绑定】（applyBindings 跳过 undefined 参数），永远不会写一个空颜色进去。
	   t10 F-1：这里【故意不】拿 maskColorLiteralOk 把关。那个谓词是「明显不是颜色」的报告用近似，而 KJ 是把逗号
	   分段丢给 float()：".5, .5, .5"、负数这类拼法节点自己吃得下，谓词（只认 \\d+）会把它们判成非法 —— 拿它拦运行
	   就是把节点能跑的东西挡掉（out-veto），恰好违背那个谓词自己写的口径。于是运行期只挡空串/非字符串，其余原样
	   写下去；真写错了，是 DrawMaskOnImage 那个节点在 ComfyUI 上报错 —— 这个落点必须由 inspect 的文案如实端出来，
	   不能含混成「插件会拒」。 */
	if (ph === MASK_COLOR_PH) {
		if (typeof value !== "string" || value.trim() === "") {
			throw new Error(`${ph} must be a non-empty color string like "0, 0, 255" or "#FF0000" (got ${JSON.stringify(value)})`);
		}
		return value;
	}
	if (!BIND_ENUM_PH.has(ph)) return value;
	const options = param?.options ?? null;
	if (options === null || options === undefined) {
		// 核对不了取值表（未收录的 class、没有实时 /object_info）：只收非空字符串，原样写 ——
		// 用户在面板手接的行离线也要能跑，插件不替一个读不到的枚举编造值。
		if (typeof value !== "string" || value === "") throw new Error(`${ph} must be a non-empty string the node accepts (got ${JSON.stringify(value)})`);
		return value;
	}
	if (param?.comboNumeric === true) {
		const snapped = snapComboNumber(value, options);
		if (snapped === null) throw new Error(`${ph} must snap onto #${binding.node}.${param.name}'s list ${JSON.stringify(options)} (got ${JSON.stringify(value)})`);
		return snapped;
	}
	const text = typeof value === "string" ? value : String(value);
	const mapped = param?.neutralToLiteral?.[text];
	const exact = options.find((one) => one === text) ?? options.find((one) => typeof one === "string" && one.toLowerCase() === text.toLowerCase());
	const want = mapped ?? exact;
	if (want === undefined || want === null) throw new Error(`${ph} must be one of ${JSON.stringify(options)} for #${binding.node} (${graph?.[binding?.node]?.class_type ?? "?"})${param?.neutralToLiteral ? ` or one of ${JSON.stringify(Object.keys(param.neutralToLiteral))}` : ""} (got ${JSON.stringify(value)})`);
	/* 翻译表本身写错也不能放过：翻出来的值必须在节点自己的枚举里（否则「映射成功」反而把一个非法
	   字符串写进 COMBO —— 那正是这条归一化要防的静默丢图）。 */
	if (want !== exact && !options.some((one) => one === want || (typeof one === "string" && typeof want === "string" && one.toLowerCase() === String(want).toLowerCase()))) {
		throw new Error(`${ph} maps ${JSON.stringify(value)} to ${JSON.stringify(want)}, which #${binding.node} (${graph?.[binding?.node]?.class_type ?? "?"}) does not accept: ${JSON.stringify(options)} (or the neutral names ${JSON.stringify(Object.keys(param?.neutralToLiteral ?? {}))})`);
	}
	return want;
}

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
		/* 0.9.10 R1: 缩放 ph 同理 —— 未归一的 "1024" 进 INT 输入，ComfyUI 会静默丢掉整条 prompt。 */
		value = normalizeBindValue(ph, value, graph, binding);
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
 *
 * 0.9.8 需求①: pass `{ kind }` (a bare kind string works too) and an edit entry additionally tolerates
 * exactly ONE wired case — the forced `width` / `height` binding `requiredEditSizeBindings` puts on a
 * node whose size input still arrives from a size chain. `forcedEditSizeBindingOk` is what decides that
 * case, so a wired binding for any other ph, any other node class, or any other kind stays a violation;
 * a caller that passes no kind gets the pre-0.9.8 behaviour unchanged.
 */
export function checkBindings(graph, bindings, options) {
	const kind = typeof options === "string" ? options : options?.kind;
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
		if (Array.isArray(inputs[input]) && !forcedEditSizeBindingOk(graph, binding, kind)) {
			violations.push(`${where} input "${input}" of node "${node}" is wired to another node`);
		}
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
		/* 0.9.7 反馈⑥（真机 2026-12-18「有的图是原图返回到了资产托盘」）：只有【真交付出口】才被改写成临时出口。
		   之前这条判定只看接线 —— 任何 `images` 上挂着 ≥2 条链接的节点都被换成 PreviewImage + dshTempSink，
		   于是图上负责"比图"的节点（用户那条 H3 局部重绘条目里的 rgthree Image Comparer #17：
		   image_a=生成图、image_b=原图）也被提成交付出口，它旁边挂着的那张【原图】就此进了插件的投递通道。
		   现在先过 isDeliverySinkNode（保存节点 / 带 filename_prefix / 已标记的临时出口，见上面那条定义），
		   非出口的节点保持作者写的形状；它的 history 输出也不再被收走 —— 那半边在 lib/runtime.js 的
		   deliverySinkNodeIdsFromGraph，两处是同一族口径，必须配套改。
		   确实是保存类但 isDeliverySinkNode 认不出的那几族（SaveLatent / VHS_VideoCombine /
		   SaveWEBM / SaveAnimated*）在上面几条 continue 里各自有分支，不经这道闸。 */
		if (!isDeliverySinkNode(entry)) continue;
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
		/* 0.9.6 需求①: 增链元数据读 LENIENTLY（跟 settings / rewriteBypass 同一个契约）：
		 * 这条键不存在 = 用户自带外补链的扩图条目，或 0.9.5 及以前的任何条目 ⇒ index.json 逐字节不变。 */
		const chain = sanitizeChainMeta(entry.outpaintChain);
		/* 0.9.6 需求②: 局部重绘的蒙版落点元数据，同一套读法（LENIENTLY）。键不存在 = 作者自己接好蒙版链的
		 * inpaint 条目（插件不冒充它），或任何 0.9.5 及以前的条目 ⇒ 那条键一个都不写。 */
		const inpaintMask = sanitizeInpaintMaskMeta(entry.inpaintMask);
		/* 1.0.2 R1: 换链元数据（inpaintChain）同一读法。键不存在 = 这条目的链不是插件换的（作者自带、
		 * 或 1.0.1 及以前的任何条目）⇒ 一个键都不写，行与旧 store 逐字节一致。 */
		const inpaintChain = sanitizeInpaintChainMeta(entry.inpaintChain);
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
			...(chain === null ? {} : { outpaintChain: chain }),
			...(inpaintMask === null ? {} : { inpaintMask }),
			...(inpaintChain === null ? {} : { inpaintChain }),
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

	function save({ name, kind, graph, bindings = [], defaults = {}, tags, order, settings, outpaintChain, inpaintMask, inpaintChain }) {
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
		/* 0.9.6 需求② (Captain ruling #3): inpaint reuses the plain image-edit multi-slot normalization —
		   an imported repaint graph reserves `images.image_N` slots exactly like an edit graph does, so the
		   same idempotent renumbering runs for it (and an unmarked repaint graph is a byte no-op). */
		const multiImageRebind = kind === "edit" || kind === "inpaint" ? rebindMultiImageInputs(graph, kind) : { changed: false, truncated: 0, info: null };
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
		/* 0.9.6 需求①: 增链元数据的三种交法（跟 tags / settings 一样「省略即保留」）：
		 *   undefined → 沿用已存的那份（面板改 tags / 编辑器存图都不该把链凭据擦掉），但要先跟眼前的
		 *               这张图对一次账：用户在编辑器里删掉画板节点，旧的链元数据就成了假话 —— 摘掉它。
		 *   null      → 明确清掉这条键（撤销增链、或用户自带外补链的图重新保存）。
		 *   对象      → 保存路由核对过图之后交进来的新链，严格形状校验，坏形状整条保存不写盘。
		 * 为什么不在这里从图推导：推导需要 detectOutpaintKit + /object_info（都在 lib/outpaint.js，
		 * 而它 import 本模块，反着 import 会成环），所以由路由算、store 只校验与保留。 */
		let chainStamp = null;
		if (outpaintChain === undefined) {
			const kept = sanitizeChainMeta(previous?.outpaintChain);
			if (kept !== null) {
				const agrees = chainMetaMatchesGraph(graph, kept);
				if (agrees.ok === true) chainStamp = kept;
				else log.warn(`[comfyui] stored outpaint-chain metadata for "${name}" no longer matches the graph (${agrees.reason}) — the key is dropped on this save`);
			}
		} else if (outpaintChain !== null) {
			chainStamp = validateChainMeta(outpaintChain);
		}
		/* 0.9.6 需求②: the inpaint mask-source stamp follows the same three-way rule as the chain stamp
		   (omitted keeps the stored one, but only while it still agrees with the graph; null deletes; an
		   object is the route's freshly verified stamp and is validated strictly before anything is
		   written). Same reason as above: deriving it here would mean importing lib/inpaint.js into the
		   module it already imports — a cycle — so the route computes and the store validates. */
		let maskStamp = null;
		if (inpaintMask === undefined) {
			const kept = sanitizeInpaintMaskMeta(previous?.inpaintMask);
			if (kept !== null) {
				const agrees = inpaintMaskMetaMatchesGraph(graph, kept);
				if (agrees.ok === true) maskStamp = kept;
				else log.warn(`[comfyui] stored inpaint mask metadata for "${name}" no longer matches the graph (${agrees.reason}) — the key is dropped on this save`);
			}
		} else if (inpaintMask !== null) {
			maskStamp = validateInpaintMaskMeta(inpaintMask);
		}
		/* 1.0.2 R1（§2.5）: 换链元数据走与上面两条【完全相同】的三态：
		   undefined = 沿用已存的那份，但先跟眼前这张图对一次账（用户在编辑器里把链节点删了，
		   旧的链元数据就成了假话 ⇒ 摘掉 + log.warn，绝不抛）；null = 明确删键；对象 = 路由核对过图之后
		   交进来的新 stamp，严格校验，坏形状整条保存不写盘。同样不在这里从图推导（推导要 lib/inpaint-chain.js，
		   而它 import 本模块，反着 import 成环）⇒ 由路由算、store 只校验与保留。 */
		let inpaintChainStamp = null;
		if (inpaintChain === undefined) {
			const kept = sanitizeInpaintChainMeta(previous?.inpaintChain);
			if (kept !== null) {
				const agrees = inpaintChainMetaMatchesGraph(graph, kept);
				if (agrees.ok === true) inpaintChainStamp = kept;
				else log.warn(`[comfyui] stored inpaint-chain metadata for "${name}" no longer matches the graph (${agrees.reason}) — the key is dropped on this save`);
			}
		} else if (inpaintChain !== null) {
			inpaintChainStamp = validateInpaintChainMeta(inpaintChain);
		}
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
		if (chainStamp !== null) record.outpaintChain = chainStamp;
		if (maskStamp !== null) record.inpaintMask = maskStamp;
		if (inpaintChainStamp !== null) record.inpaintChain = inpaintChainStamp;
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
		// Same "absent unless real" rule as the index record: a chain-less save returns NO
		// outpaintChain key, so the caller can spread this into a response without inventing one.
		return { name, kind, file, defaults, bindings, updatedAt, tags: savedTags, order: savedOrder, skill: previousSkill, settings: savedSettings, rewriteBypass: bypass, ...(chainStamp === null ? {} : { outpaintChain: chainStamp }), ...(maskStamp === null ? {} : { inpaintMask: maskStamp }), ...(inpaintChainStamp === null ? {} : { inpaintChain: inpaintChainStamp }) };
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
