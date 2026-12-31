import { randomInt, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
/* 1.0.0 T20 #2：引用落点分类要 relative（单独一条 —— 上面那行 node:path 有按字面钉的先例）。 */
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ASSET_KIND_BY_EXT, ASSET_MIME_BY_EXT, PREVIEW_ROOT, PREVIEW_SUBDIR, TMP_ROOT, previewPathFor, sessionIdOf, thumbForOrigin, thumbMetaPayload, thumbPathFor, thumbSidecarFor } from "./assets.js";
/* 1.0.0 长期目标 M4（docs/1.0.0-longterm-design.md §3.4）：把「插件托盘给的引用」换算成本机绝对路径。
   单独一条 import —— 上面那行有 tests 的字面钉（verify-preview-pipeline 一类按字面文本钉 import 行）。 */
import { ASSET_LANDING_SUBDIRS, assetRoots, findAssetByFingerprint, insideRoot } from "./assets.js";
import { loadWorkflow, pickWorkflow } from "./pick.js";
import { clampNodeMp, clampNodeMultiple, defaultWH, readImageDimsHead, resolveSizeDefaults, RATIO_FIT_TOLERANCE, AREA_FIT_BAND, UPSCALE_MAX_MP, UPSCALE_MIN_MP, UPSCALE_MULT_MAX, UPSCALE_MULT_MIN, upscaleFallbackShortEdge, upscaleMultiplier, upscaleShortEdge } from "./pixels.js";
import { COUNT_MAX, COUNT_MIN, VIDEO_DRAW_COUNT, createSettingsStore, effectiveEntrySettings, kindTakesEntryCount } from "./settings.js";
/* 0.9.5 #19：兜底 settings 实例的落点也搬出包目录（正主由 index.js apply() 注入；
   测试临时目录用 DSH_COMFYUI_DATA_DIR 指进来）。单独一条 import：上面 lib/settings.js 那行有字面钉。 */
import { resolveDataDir } from "./data-dir.js";
/* 0.9.5 #20：视频档默认要从分钟档现推（见下面 DEFAULT_COMFY_VIDEO_TIMEOUT_MS），所以再单独 import 一次
   lib/settings.js 的那两枚名字——上面那行 import 有字面钉，不动它。 */
import { DEFAULT_VIDEO_TIMEOUT_MIN, MINUTE_MS } from "./settings.js";
import { addStageOneLatentBranch, applyStageTwoLatentGraph, detectTwoPass, latentChannelPlan, pruneForStage1 } from "./twopass.js";
import { applyBindings, applyMultiImageSlots, bypassResolutionSelector, classifyResizeNodes, findTtsSeedTarget, findTtsVoiceTarget, forceVideoCombineSaveOutput, isDeliverySinkNode, KIND_TOOL_NAME, materializeRewriteBypass, opaqueNodesOf, presetImageInputs, RESIZE_PH, rewriteSavePaths, rewriteSinksForTempDelivery, unlinkUnsuppliedMediaSlots, withRequiredEditSizeBindings } from "./workflows.js";
/* 0.9.0 需求②/⑤：扩图的参数换算 + 外补链识别/剪链全在 lib/outpaint.js（纯函数），
   这里只负责把它挂进 RUN_PREPARE_STEPS 那条既有流水线，并把事实挂到 result 上。 */
import { GRAY_CLAUSE, GH_MASK_WHITE_FLOOR, PAD_COLOR, appendGrayClause, detectOutpaintKit, grayClauseAppendNote, grayClauseSkipNote, imageFullyTransparentPixels, imageHasAlpha, injectOutpaintDebugPreviews, kitMissingError, makeJsonSafe, OUTPAINT_LIMITS, OUTPAINT_DEBUG_PREVIEW_CLASS, OUTPAINT_DEBUG_STEP_PROPERTY, outpaintDebugLabelOf, outpaintHasInnerCrop, outpaintMaskAlphaDecisionOf, outpaintMaskAlphaProbeTarget, planOutpaintGraph, precropNodesAvailable, probeChainBoards, readImageSizeFromPath, resolveOutpaintGeometry, resolveOutpaintGeometryLenient, variantNeedsPreCrop } from "./outpaint.js";
/* 0.9.6 需求②（t7）: the local-repaint mask channel. The kind gate lives here, the *graph* work
   lives at save time (lib/inpaint.js), so this import stays tiny on purpose: §3.8 of the recon
   forbids a runtime "detect the mask node and cut the chain" step, and it does — the step below
   only uploads the mask file, fills `{{mask_name}}`, and reports the physics of what it did. */
import { INPAINT_MASK_CHANNEL, INPAINT_MASK_CLASS, INPAINT_MASK_META_KEY, INPAINT_MASK_NODE_ID, INPAINT_MASK_PH, InpaintParamError, detectMaskLanding, inpaintGraphPromptLiteral, inpaintMissingPromptRejection, inpaintPromptSubmitted, inpaintStrictSizeRejection, maskSizeAudit } from "./inpaint.js";
/* 1.0.3 需求②: 局部重绘链的运行期缩放换算要先认链（detectChainVariant）。单独一条 import —— 上面那行
   inpaint.js 有字面钉；inpaint-chain.js 只 import workflows/inpaint，不 import 本模块，无环。 */
import { detectChainVariant } from "./inpaint-chain.js";
/* 1.0.3 需求②: 显式 mp 入参的窗口校验用全局采样尺（0.5–4，与 inpaintMp 同尺）。单独一条 —— pixels.js 那行有字面钉。 */
import { MP_MIN, MP_MAX } from "./pixels.js";
import { deriveSlots, slotNames, slotsLabel } from "./slots.js";

/* The shared run pipeline: placeholder injection, uploads, submit, progress tracking,
   output collection and landing in the asset store. Every tool kind goes through here. */

const BUNDLE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
let settingsOverride = null;
/** apply() injects the shell's settings instance; a direct caller gets an equivalent one. */
export function setSettingsStore(store) {
	settingsOverride = store ?? null;
}
let settingsCache = null;
function settingsOf() {
	/* 0.9.5 #19：这枚兜底实例过去建在包目录根上 —— 包目录会被宿主更新整目录替换，
	   所以它现在指数据目录（解析序见 lib/data-dir.js）。apply() 注入的那枚仍然是正主。
	   （注释里不复述过去那行调用原文：verify-0.9.5-datadir.mjs §I 用「源码里 grep 不到旧写法」当判据。） */
	return settingsOverride ?? (settingsCache ??= createSettingsStore(resolveDataDir({ bundleDir: BUNDLE_DIR }).dir));
}

/**
 * 0.8.5 BUG2 「ComfyUI 保存副本」 read side: true only when the user ticked the panel
 * switch. The defensive typeof keeps a shell-injected settings instance from before this
 * key existed from crashing the run (it just means "no copies"); the store itself
 * (lib/settings.js resolveSaveCopies) is the single source of truth — no z-Config mirror
 * and no ComfyUI version probing anywhere (old builds that leave temp behind are a
 * documented limitation, not a version branch).
 */
function saveCopiesEnabled() {
	const store = settingsOf();
	return typeof store.resolveSaveCopies === "function" ? store.resolveSaveCopies() === true : false;
}

export const PLACEHOLDER_RE = /\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/;

/* asset store roots (SPEC-assets.md §1): every generation lands under the tmp root and
   stays there until the user saves it from the 资产 panel, which moves it into the
   sessions root. tmp is scratch — apply() wipes it when the plugin loads. */

/**
 * Replace `{{key}}` in every string position of the graph. An exact-match
 * placeholder adopts the parameter's JSON type ({{seed}} -> number); an
 * embedded placeholder stringifies. Unknown placeholders are left alone
 * and reported by `leftoverPlaceholders`.
 */
export function injectPlaceholders(node, params, seen) {
	if (Array.isArray(node)) return node.map((item) => injectPlaceholders(item, params, seen));
	if (node === null || typeof node !== "object") {
		if (typeof node !== "string") return node;
		const exact = node.match(/^\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}$/);
		if (exact !== null) {
			const key = exact[1];
			if (Object.prototype.hasOwnProperty.call(params, key)) {
				seen.add(key);
				return params[key];
			}
			return node;
		}
		return node.replace(/\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/g, (whole, key) => {
			if (Object.prototype.hasOwnProperty.call(params, key)) {
				seen.add(key);
				return String(params[key]);
			}
			return whole;
		});
	}
	const out = {};
	for (const [key, value] of Object.entries(node)) out[key] = injectPlaceholders(value, params, seen);
	return out;
}


export function leftoverPlaceholders(graph) {
	const found = /* @__PURE__ */ new Set();
	const walk = (node) => {
		if (Array.isArray(node)) return node.forEach(walk);
		if (node !== null && typeof node === "object") return Object.values(node).forEach(walk);
		if (typeof node === "string") {
			for (const match of node.matchAll(/\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/g)) found.add(match[1]);
		}
	};
	walk(graph);
	return [...found];
}


export const PLACEHOLDER_HINTS = {
	prompt: "pass `prompt`",
	negative: "pass `negative`",
	seed: "auto-filled",
	width: 'pass `size` like "1024x768"',
	height: 'pass `size` like "1024x768"',
	steps: "pass `steps`",
	cfg: "pass `cfg`",
	denoise: "pass `denoise`",
	text: "pass `text`",
	voice: "pass `voice`",
	image_name: "pass `image` (a local image file path; it is uploaded to ComfyUI)",
	image_subfolder: "auto-filled after upload",
	left: "pass `left` (outpaint margin in px)",
	right: "pass `right` (outpaint margin in px)",
	top: "pass `top` (outpaint margin in px)",
	bottom: "pass `bottom` (outpaint margin in px)",
	// 0.9.0 需求②：全参数扩图落在外补画板/编码节点上的那批 ph（autoBind R12b 按中文输入名绑）。
	// 正常路径下 outpaint-params 这一步会把它们全算出来，所以这几条只在「工作流把 ph 接到了
	// 插件算不到的地方」时才出现——它们必须说清是谁、在哪一步算的。
	pad_left: "auto-filled by the outpaint step from `margins`/`left`",
	pad_right: "auto-filled by the outpaint step from `margins`/`right`",
	pad_top: "auto-filled by the outpaint step from `margins`/`top`",
	pad_bottom: "auto-filled by the outpaint step from `margins`/`bottom`",
	pad_unit: 'auto-filled by the outpaint step (always "像素" — the plugin converts to px)',
	max_side: "auto-filled by the outpaint step from the computed canvas long side",
	canvas_width: "auto-filled by the outpaint step (target canvas width)",
	canvas_height: "auto-filled by the outpaint step (target canvas height)",
	latent_width: "auto-filled by the outpaint step (latent width, 32-rounded)",
	latent_height: "auto-filled by the outpaint step (latent height, 32-rounded)",
	source_scale: "pass `scale` (0.2–3 source-image scale)",
	mask_name: "pass `mask` (a local mask file path; it is uploaded to ComfyUI)",
	/* 0.9.9 需求②（高清放大）：三个目标 ph 由 upscale-target 这一步一次算全（谁被绑就用哪个），所以这三条
	   只在「工作流把 ph 接到了插件算不到的地方」时才露面 —— 它们必须说清是谁、在哪一步算的。 */
	target_mp: "auto-filled by the upscale step from the target megapixels (2K 3.6864 / 4K 8.2944)",
	target_mult: "auto-filled by the upscale step from target area ÷ source area (per-edge multiplier)",
	target_short: "auto-filled by the upscale step (target short edge in px, derived from the target area)",
	/* 0.9.10 需求①（R1.e）：七枚缩放 ph 的值由调用方或条目 defaults 给（插件不替你测算），而【合法取值】
	   永远按那个节点自己那份（RESIZE_CLASS_SPECS 或实时 /object_info）—— 所以这几条 hint 里【不写】全局
	   枚举，只说清是谁、在哪一步核对：resize-bindings 那一步在提交前就把坏值拦下，取值表在同一发回执的
	   result.resizeNodes / comfy_inspect 的 resizeNodes 里可读。 */
	resize_width: "pass `resize_width` (target width in px on a resize node; the range is that node's own)",
	resize_height: "pass `resize_height` (target height in px on a resize node; the range is that node's own)",
	resize_scale_value: "pass `resize_scale_value` (per-edge / rescale factor the bound resize node itself accepts)",
	resize_multiple_of: "pass `resize_multiple_of` (alignment; a COMBO-style 对齐 input is snapped to the node's own steps)",
	resize_algorithm: "pass `resize_algorithm` (the node's OWN sampling list — read it from resizeNodes before binding)",
	resize_mode: "pass `resize_mode` (neutral name stretch/keep_aspect/pad/crop/total_pixels/letterbox/fill, mapped per node)",
	resize_scale_side: "pass `resize_scale_side` (longest / shortest / width / height, when that node has such an input)",
};


export function parseSize(size) {
	if (size === undefined) return undefined;
	const match = String(size).trim().toLowerCase().match(/^(\d{1,5})\s*[x*×]\s*(\d{1,5})$/);
	if (match === null) throw new Error(`size must look like "1024x768", got "${size}"`);
	return { width: Number(match[1]), height: Number(match[2]) };
}

/* ------------------------------------------------------------------ */
/* ComfyUI HTTP + WS                                                   */
/* ------------------------------------------------------------------ */


export function trimBase(baseUrl) {
	return String(baseUrl).replace(/\/+$/, "");
}


/* 0.8.5 t12: capability probe for the two CORE AV latent classes. The plugin may inject its own
   LTXVSeparateAVLatent at a suspect seam only when this ComfyUI actually ships both core classes
   (comfy_extras/nodes_lt.py registers them with the LTXV support; custom_nodes adds nothing) — a
   missing class turns the whole prompt into an execution.py error and burns the pass-1 GPU. Same
   shape as the voices language probe (lib/voices.js): never throws, {ok:false, reason} on any
   failure, tiny TTL cache keyed by baseUrl so a back-to-back stage 2 answers from cache instead of
   asking the network again. Only a SUCCESS is cached — a failure must stay retryable. */

const AV_LATENT_CAPS_TTL_MS = 60_000;
const AV_LATENT_CAPS_CLASSES = ["LTXVSeparateAVLatent", "LTXVConcatAVLatent"];
const avLatentCapsCache = new Map(); // baseUrl -> { at, classes } (successes only)

export const clearAvLatentCapsCache = () => avLatentCapsCache.clear();

async function fetchAvObjectInfo(baseUrl, classType, opts = {}) {
	const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 5_000;
	const fetchImpl = typeof opts.fetchImpl === "function" ? opts.fetchImpl : globalThis.fetch;
	const what = `/object_info/${classType}`;
	try {
		const response = await fetchImpl(`${trimBase(baseUrl)}/object_info/${encodeURIComponent(classType)}`, {
			method: "GET",
			signal: AbortSignal.timeout(timeoutMs),
			headers: { accept: "application/json" },
		});
		if (!response.ok) return { ok: false, reason: `ComfyUI ${what} 返回 ${response.status}` };
		const text = await response.text();
		let parsed = null;
		try {
			parsed = text ? JSON.parse(text) : null;
		} catch {
			return { ok: false, reason: `ComfyUI ${what} 返回的不是 JSON` };
		}
		if (!parsed || typeof parsed !== "object" || !parsed[classType]) {
			return { ok: false, reason: `这台 ComfyUI 没有 ${classType} 这个节点类（/object_info 里没有）` };
		}
		return { ok: true };
	} catch (error) {
		return { ok: false, reason: `读不到 ComfyUI 的节点清单（${what}）: ${error?.message ?? String(error)}` };
	}
}

export async function fetchAvLatentCaps(baseUrl, opts = {}) {
	const key = trimBase(baseUrl ?? "");
	const cached = avLatentCapsCache.get(key);
	if (cached && Date.now() - cached.at < AV_LATENT_CAPS_TTL_MS) {
		return { ok: true, fromCache: true, classes: [...cached.classes] };
	}
	const checked = [];
	for (const classType of AV_LATENT_CAPS_CLASSES) {
		checked.push([classType, await fetchAvObjectInfo(key, classType, opts)]);
	}
	const missing = checked.filter(([, verdict]) => verdict.ok !== true);
	if (missing.length === 0) {
		avLatentCapsCache.set(key, { at: Date.now(), classes: AV_LATENT_CAPS_CLASSES });
		return { ok: true, classes: [...AV_LATENT_CAPS_CLASSES] };
	}
	return {
		ok: false,
		missingClasses: missing.map(([classType]) => classType),
		reason: missing.map(([, verdict]) => verdict.reason).join("；"),
	};
}

export async function probeAvLatentCapsInState(state, opts = {}) {
	const baseUrl = state?.baseUrl;
	if (!baseUrl) return { ok: false, missingClasses: [...AV_LATENT_CAPS_CLASSES], reason: "没有可用的 ComfyUI 服务地址，探测不了拆流节点能力" };
	return fetchAvLatentCaps(baseUrl, opts);
}


export async function apiJson(baseUrl, path, init) {
	const response = await fetch(`${trimBase(baseUrl)}${path}`, init);
	const text = await response.text();
	let body;
	try {
		body = text === "" ? {} : JSON.parse(text);
	} catch {
		body = { raw: text.slice(0, 400) };
	}
	return { ok: response.ok, status: response.status, body };
}


/** `what` names the file in the failure text: the image slots say `image file "…"`, comfy_video's
 *  reference slots say `video file "…"` / `audio file "…"`, so an upload failure points at the input
 *  the caller actually passed (SPEC-video-twopass.md §1). The endpoint is ComfyUI's generic input
 *  upload — it files pictures, clips and audio alike under `input/`. */
export async function uploadImage(baseUrl, filePath, signal, what = "image") {
	let data;
	try {
		data = await readFile(filePath);
	} catch (cause) {
		throw new Error(`cannot read ${what} file "${filePath}": ${cause instanceof Error ? cause.message : cause}`);
	}
	if (data.byteLength > 32 * 1024 * 1024) throw new Error(`${what} file "${filePath}" exceeds the 32 MiB upload cap`);
	/* 1.0.2 t1（真机：DSH 附件对象 attachments\v1\objects\ab\ab1101… 没有扩展名）：ComfyUI 的
	   LoadImage 按内容类型枚举 input/，无扩展名文件上传成功却进不了枚举 ⇒ /prompt 报
	   value_not_in_list。无扩展名时按文件头嗅探补上真实扩展名（上传名与绑定名一致 —— 都取
	   服务端回执的 name）；有扩展名保持原名，非图像魔数（视频/音频/未知）不动。 */
	let uploadName = basename(filePath);
	let uploadMime = mimeForExtension(extname(filePath));
	if (extname(filePath) === "") {
		const sniffed = sniffImageMediaType(data);
		if (sniffed !== undefined) {
			uploadName += sniffed === "image/jpeg" ? ".jpg" : sniffed === "image/png" ? ".png" : sniffed === "image/webp" ? ".webp" : ".gif";
			uploadMime = sniffed;
		}
	}
	const form = new FormData();
	form.append("image", new Blob([data], { type: uploadMime }), uploadName);
	form.append("overwrite", "true");
	form.append("type", "input");
	const result = await apiJson(baseUrl, "/upload/image", { method: "POST", body: form, signal });
	if (!result.ok) {
		throw new Error(`ComfyUI /upload/image failed (${result.status}): ${JSON.stringify(result.body).slice(0, 400)}`);
	}
	const name = result.body?.name;
	if (typeof name !== "string" || name === "") {
		throw new Error(`ComfyUI /upload/image returned no ${what} name: ${JSON.stringify(result.body).slice(0, 400)}`);
	}
	return { name, subfolder: String(result.body.subfolder ?? ""), type: String(result.body.type ?? "input") };
}


/* SPEC-video-twopass.md §1 — comfy_video's reference-file slots: the tool layer passes plain
   filesystem paths (exactly like `image`/`image2`..`image4`), and the prepare phase below uploads
   each one that the call actually supplied and writes the returned name into the bound placeholder.
   ComfyUI has no separate clip/audio endpoint, so every slot rides the same /upload/image call. */
const REF_MEDIA_SLOTS = [
	["video1", "video_name", "video"],
	["video2", "video_name2", "video"],
	["audio1", "audio_name", "audio"],
	["audio2", "audio_name2", "audio"],
];

/* Test seam, same shape as `setSettingsStore` above: the reference-media step resolves the uploader
   through this binding, so the unit test can record the path→placeholder mapping without a live
   ComfyUI host. Only comfy_video's slots use the seam — the image slots keep calling `uploadImage`
   directly, so the shipped image path is untouched. */
let uploadRefMedia = uploadImage;
export function setUploadRefMediaHook(hook) {
	uploadRefMedia = typeof hook === "function" ? hook : uploadImage;
}


/** Uploads use the shared extension→mime table (lib/assets.js ASSET_MIME_BY_EXT) so a reference
 *  clip or audio file never ships as application/octet-stream; an unknown extension still falls
 *  back to the binary default. */
export function mimeForExtension(ext) {
	return ASSET_MIME_BY_EXT.get(String(ext).toLowerCase()) ?? "application/octet-stream";
}


export function sniffImageMediaType(bytes) {
	const data = new Uint8Array(bytes);
	if (data.length >= 4 && data[0] === 137 && data[1] === 80 && data[2] === 78 && data[3] === 71) return "image/png";
	if (data.length >= 3 && data[0] === 255 && data[1] === 216 && data[2] === 255) return "image/jpeg";
	if (data.length >= 12 && data[0] === 82 && data[1] === 73 && data[2] === 70 && data[3] === 70 && data[8] === 87 && data[9] === 69 && data[10] === 66 && data[11] === 80) return "image/webp";
	if (data.length >= 6 && data[0] === 71 && data[1] === 73 && data[2] === 70 && data[3] === 56) return "image/gif";
	return undefined;
}


export async function submitPrompt(baseUrl, graph, clientId, signal, uploadedNames = []) {
	/* t29 (0.6.2): last line of defence. The `opaque-nodes` prepare step already drops the
	   opaque nodes nothing delivers, but the two-pass stage-2 replay and the retry route hand
	   this function a graph it cannot assume was cleaned. A node without `class_type` is an
	   uninstalled custom node: ComfyUI cannot run it, so it must never reach /prompt. */
	const opaqueLeft = opaqueNodesOf(graph ?? {});
	if (opaqueLeft.length > 0) throw new Error(opaqueBlockedMessage(opaqueLeft, []));
	let response;
	try {
		response = await fetch(`${trimBase(baseUrl)}/prompt`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ prompt: graph, client_id: clientId }),
			signal,
		});
	} catch (cause) {
		throw new Error(
			`cannot reach ComfyUI at ${trimBase(baseUrl)} (${cause instanceof Error ? cause.message : cause}). ` +
				"Check the plugin setting `baseUrl` (Settings → Plugins → ComfyUI 工作流).",
		);
	}
	const text = await response.text();
	let body;
	try {
		body = text === "" ? {} : JSON.parse(text);
	} catch {
		body = { raw: text.slice(0, 500) };
	}
	if (!response.ok) {
		const detail = body?.error?.message ?? body?.error ?? body?.node_errors ?? body;
		/* 1.0.2 t1：400 的真实原因几乎都在 body.node_errors 里（节点 id/class_type、input_name、
		   received_value、errors[].message/type）。只取 error.message 会把「远端缺模型/枚举值」
		   说成一句空话，再被旧 hint 误报成固定图片文件名。这里把结构化原因拼进错误消息。 */
		const nodeErrors = body?.node_errors !== null && typeof body?.node_errors === "object" && !Array.isArray(body?.node_errors) ? body.node_errors : null;
		const structured = nodeErrors !== null && Object.keys(nodeErrors).length > 0 ? ` ${describeNodeErrors(nodeErrors)}` : "";
		throw new Error(
			`ComfyUI /prompt rejected (${response.status}): ${JSON.stringify(detail).slice(0, 600)}${structured}${enumGapNote(nodeErrors ?? {}, graph)}${presetInputHint(graph, body ?? {}, uploadedNames)}`,
		);
	}
	const promptId = body?.prompt_id;
	if (typeof promptId !== "string" || promptId === "") {
		throw new Error(`ComfyUI /prompt returned no prompt_id: ${JSON.stringify(body).slice(0, 400)}`);
	}
	/* ComfyUI 0.40 answers HTTP 200 + a prompt_id even when part of the graph fails validation: it
	   queues the run, silently prunes the offending nodes together with their `dependent_outputs`, and
	   reports execution_success. Measured on this host: node 140 of the two-pass video graph carries
	   `device: false`, which is not in `['cuda','rocm','cpu']`, and the whole second pass (upscaler →
	   tiled sampler → decode → 二采 combine) was dropped — the "stage 2" run finished in 53 ms with
	   only the stage-1 preview as output. A silently truncated graph is worse than an error, so treat
	   non-empty `node_errors` as a failure. */
	const nodeErrors = body?.node_errors;
	if (nodeErrors && typeof nodeErrors === "object" && Object.keys(nodeErrors).length > 0) {
		throw new Error(
			`ComfyUI queued the prompt but rejected part of the graph: ${describeNodeErrors(nodeErrors)}${enumGapNote(nodeErrors, graph)}${presetInputHint(graph, nodeErrors, uploadedNames)}`,
		);
	}
	return promptId;
}


/* 1.0.2 t1：图像输入节点/输入的判据（与 workflows.js 的 PRESET_IMAGE_CLASSES 同一口径，
   这里按 node_errors 的 class_type / extra_info.input_name 判，不靠错误文本撞正则）。 */
const IMAGE_INPUT_CLASSES = new Set(["loadimage", "loadimagemask", "loadimagebatch"]);
const IMAGE_FILE_ERROR_RE = /Invalid image file|No such file or directory|IMAGE_TOO_LARGE|Failed to load image|not in list|value_not_in_list/i;

/** payload 里的 node_errors 表：400 分支传整个 body（取 body.node_errors），200 分支直接传表。 */
function nodeErrorsMapOf(payload) {
	if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
	const inner = payload.node_errors;
	if (inner !== null && typeof inner === "object" && !Array.isArray(inner) && Object.keys(inner).length > 0) return inner;
	const values = Object.values(payload);
	if (values.length > 0 && values.every((v) => v !== null && typeof v === "object" && !Array.isArray(v) && (Array.isArray(v.errors) || typeof v.class_type === "string"))) return payload;
	return null;
}

/** 这条 node_errors 条目是不是「图像输入节点/输入」的错（class 或 extra_info.input_name 判）。 */
function imageErrorEntry(entry, graph, nodeId) {
	const cls = String(entry?.class_type ?? graph?.[nodeId]?.class_type ?? "").toLowerCase();
	const errors = Array.isArray(entry?.errors) ? entry.errors : [];
	const imageInput = errors.some((err) => {
		const name = err?.extra_info?.input_name;
		return typeof name === "string" && (name === "image" || name === "video" || /^image/.test(name));
	});
	return IMAGE_INPUT_CLASSES.has(cls) || imageInput;
}

/**
 * 0.8.3（真机：远端 ComfyUI 的 4 张预设参考图）：把 ComfyUI 的「图片文件不存在／不合法」类校验错
 * 翻译成可执行的建议。1.0.2 t1 收窄：有 node_errors 时按【结构】判 —— 只有图像输入节点/输入真的
 * 报了文件/枚举类错才提示，且只点名出错节点上写死的文件名；本轮上传的 image_name/mask_name
 * （uploadedNames，含 image2… 系列）绝不列为 baked 固定文件名。旧正则的 `not in list.*(image|input)`
 * 分支会被 node_errors JSON 里的 input_name/input_config 键误命中（模型/枚举缺失被说成图片问题），
 * 已去掉；没有 node_errors 时才退回窄正则。返回带前导空格的句子，便于直接拼在原文后面。
 */
function presetInputHint(graph, payload, uploadedNames = []) {
	const uploaded = new Set();
	for (const name of Array.isArray(uploadedNames) ? uploadedNames : []) {
		if (typeof name !== "string" || name === "") continue;
		uploaded.add(name);
		const bare = name.split("/").pop();
		if (bare !== "") uploaded.add(bare);
	}
	const nodeErrors = nodeErrorsMapOf(payload);
	let presets = presetImageInputs(graph).filter((item) => !uploaded.has(item.value));
	if (nodeErrors !== null) {
		const imageNodes = new Set();
		for (const [nodeId, entry] of Object.entries(nodeErrors)) {
			if (!imageErrorEntry(entry, graph, nodeId)) continue;
			const errors = Array.isArray(entry?.errors) ? entry.errors : [];
			const fileish = errors.some((err) => IMAGE_FILE_ERROR_RE.test(`${err?.type ?? ""} ${err?.message ?? ""} ${err?.details ?? ""}`));
			if (fileish) imageNodes.add(String(nodeId));
		}
		if (imageNodes.size === 0) return "";
		presets = presets.filter((item) => imageNodes.has(String(item.node)));
	} else {
		const text = typeof payload === "string" ? payload : JSON.stringify(payload ?? {});
		if (!/Invalid image file|No such file or directory|IMAGE_TOO_LARGE|Failed to load image|\bimage:\s*'[^']*'\s*not in/i.test(text)) return "";
	}
	if (presets.length === 0) return "";
	const named = presets.slice(0, 4).map((item) => `#${item.node} ${item.class}.${item.input} = ${item.value}`);
	const more = presets.length > 4 ? `（另有 ${presets.length - 4} 个）` : "";
	return (
		` These are fixed input/ filenames baked into the workflow (${named.join("; ")}${more}), ` +
		"not images this run uploaded — the target ComfyUI's input/ folder does not have them. " +
		"Pass the reference images through the tool (image / image2…image4; the plugin uploads them), " +
		"or rebind those nodes to {{image_name}} placeholders in the panel and re-import the workflow; " +
		"copying the files into that machine's ComfyUI/input/ also works but breaks again on the next machine."
	);
}


/** 1.0.2 t1：非图像输入的 value_not_in_list（模型文件名、采样器/调度器枚举等）给明确中文描述：
 *  哪枚节点哪个输入收到什么值、远端可选列表是什么。这不是图片上传问题，别让旧 hint 冒名顶替。 */
function enumGapNote(nodeErrors, graph) {
	const parts = [];
	for (const [nodeId, entry] of Object.entries(nodeErrors ?? {})) {
		if (imageErrorEntry(entry, graph, nodeId)) continue;
		const cls = String(entry?.class_type ?? graph?.[nodeId]?.class_type ?? "");
		const errors = Array.isArray(entry?.errors) ? entry.errors : [];
		for (const err of errors) {
			const notInList = err?.type === "value_not_in_list" || /not in list/i.test(`${err?.message ?? ""} ${err?.details ?? ""}`);
			if (!notInList) continue;
			const info = err?.extra_info !== null && typeof err?.extra_info === "object" ? err.extra_info : {};
			const inputName = typeof info.input_name === "string" ? info.input_name : "";
			const where = [cls, inputName].filter((text) => text !== "").join(".");
			const received = info.received_value !== undefined ? JSON.stringify(info.received_value) : JSON.stringify(err?.details ?? "");
			const allowed = Array.isArray(info.input_config?.[0]) ? info.input_config[0] : null;
			const allowedText = allowed === null ? "" : `（远端可选：${allowed.slice(0, 6).map((v) => JSON.stringify(v)).join(", ")}${allowed.length > 6 ? ", …" : ""}）`;
			parts.push(`#${nodeId}${where === "" ? "" : ` ${where}`} 收到 ${received} 不在这台 ComfyUI 的可选列表里${allowedText}`);
		}
	}
	if (parts.length === 0) return "";
	return ` 远端缺模型/枚举值：${parts.join("；").slice(0, 700)}。这不是本轮上传图片的问题：请在面板把该输入指到远端实际存在的模型文件/枚举值，或先在远端补装对应模型与节点。`;
}


/** Render a ComfyUI `node_errors` map into one line, e.g. `#140 Value not in list: device: False not in […] (dropped downstream: 214)`.
 *  1.0.2 t1：带上 class_type、extra_info.input_name 与 received_value —— 模型/枚举缺失时用户要能
 *  直接看出「哪枚节点哪个输入收到了什么值」，而不是只有一句 Value not in list。 */
function describeNodeErrors(nodeErrors) {
	const parts = [];
	for (const [nodeId, entry] of Object.entries(nodeErrors)) {
		const errors = Array.isArray(entry?.errors) ? entry.errors : [];
		const cls = typeof entry?.class_type === "string" ? entry.class_type : "";
		const head = errors.length
			? errors.map((err) => {
				const info = err?.extra_info !== null && typeof err?.extra_info === "object" ? err.extra_info : {};
				const inputName = typeof info.input_name === "string" ? info.input_name : "";
				const where = [cls, inputName].filter((text) => text !== "").join(".");
				const received = info.received_value !== undefined ? `（收到 ${JSON.stringify(info.received_value)}）` : "";
				return `${where === "" ? "" : `${where} `}${err?.message ?? err?.type ?? "error"}: ${err?.details ?? ""}${received}`.trim();
			}).join("; ")
			: `${cls === "" ? "" : `${cls} `}${String(entry?.message ?? entry?.details ?? JSON.stringify(entry))}`;
		const dropped = Array.isArray(entry?.dependent_outputs) && entry.dependent_outputs.length
			? ` (dropped downstream: ${entry.dependent_outputs.join(",")})`
			: "";
		parts.push(`#${nodeId} ${head}${dropped}`);
	}
	return parts.join(" | ").slice(0, 1200);
}


/**
 * Track one prompt to completion. WS /ws progress events drive the bus;
 * GET /history/{id} polling is the fallback (also used after execution
 * success to fetch outputs). Resolves with the history entry.
 */
/** 0.9.2 ⑪b：trackPrompt 等待上限的缺省。
 *  过去 timeoutMs 没给 ⇒ `Date.now() + undefined = NaN` ⇒ `while (Date.now() < NaN)` 一进门就是 false
 *  ⇒ 任何一次不带 timeoutMs 的 trackPrompt 都在第一 tick 抛「job did not finish within undefined ms」
 *  （tests/verify-stream-safety.mjs §9(b) 当年正是把这句钉成期望行为的，所以这条一直没暴露）。
 *  0.9.2 起：没给 = 120s（视频 / 大图这类长 job 的 ws 与 history 都在 1 分钟量级以上，30s 只是本地
 *  小图的量级）；显式给 0 仍然照 0 走 —— 那是「一次都不等」的显式口径，夹具那条 within 0 ms 不动。
 *  负数 / NaN / null 这类读不出来的值也一律走缺省，deadline 永远是个真数（不会再出现 NaN）。 */
export const DEFAULT_PROMPT_TIMEOUT_MS = 120_000;
/* 0.9.4 I-a → 0.9.5 #20：工具路（comfy_* 每一次作业）等待上限的【毫秒兜底】，0.9.4 起 5 分钟 → 15 分钟。
 * 全仓只许出现这一处 900_000 字面量：tests/gallery_fixture_test.cjs 与 tests/verify-gallery-round-scope.mjs
 * 都从本文件【现读】这枚常量去推导客户端展示窗 RUN_BAND = COUNT_MAX(8) × 900_000 + 120_000，
 * 所以它的赋值形态（export const 名字 赋那枚数字的一行）是钉着的，不能被换成从分钟档换算出来的表达式。
 * 0.9.5 起它不再是「配置默认」：默认改由两档时间窗决定（见下面 resolveJobTimeoutMs），
 * 这枚常量退居两职 —— ① 图片档默认值的毫秒写法（15 分钟正好就是这枚常量的毫秒数，等式由
 * tests/verify-0.9.5-timeout-window.mjs 钉住）；② 档位读不出来时（settings 存储不可用）的兜底。
 * 计时的口径 = 一发一次：一次 submitAndTrack = 提交一次工作流 + 等它跑完（队列等待 + 生成合计），
 * 超时按这一发算，不按整次调用算。推论三条（0.9.5 起把 15 换成「该 kind 的那一档」）：
 *   · 两段式视频（SPEC-video-twopass）两段各走一次 submitAndTrack ⇒ 两段各吃一次【视频档】，最坏 2× 视频档；
 *   · 面板/工具把 count 抽成多发时是 count 次【顺序】提交（runComfyUI 的 attempt 循环），各算各的 ⇒ 最坏 count× 档；
 *   · 一次提交里图自己批量产的多张（count>1 由同一次 /prompt 产出）共用这一发计时。
 * 与上面那条 DEFAULT_PROMPT_TIMEOUT_MS 是两层语义，不要合流、也不要为「统一」去改它：那条 120s 是
 * trackPrompt 自己的失控保护（调用方什么都没传 / 传了读不出来的值才生效，tests/verify-stream-safety.mjs §9 钉着），
 * 这条 900s 是「档位也读不出来时，产品允许用户为一发作业等多久」。工具路每次都显式带一个算好的 timeoutMs，
 * 所以放宽走的是档那条，不经过这条。
 * 0.9.2 那句「不做 per-kind 映射（所有 kind 一起放宽）」已被 0.9.5 #20 取代：现在按 kind 取两档
 * （image/edit/outpaint/tts 归 imageTimeoutMin，video 归 videoTimeoutMin，两段式两段各一次）。
 * 【已知失真，0.9.6 处理】客户端展示窗不吃这两档：RUN_BAND 仍按 900_000 推成 7_320_000（≈122 分钟），
 * 而 8 抽 × 45 分钟 = 360 分钟、两段式最坏 2×45 = 90 分钟单发 ⇒ 视频档调高之后展示窗可能提前把产物剪出窗口。
 * 队长裁定（docs/0.9.5-window-family.md）：本版不动那五枚客户端窗字面量，per-kind 窗族归 0.9.6。 */
export const DEFAULT_COMFY_JOB_TIMEOUT_MS = 900_000;
/* 0.9.5 #20：视频档的毫秒默认（45 分钟）。它【从 lib/settings.js 的分钟档现推】，不在这里再写一遍
   45 或 2700000 —— 单一来源仍是「分钟数」，这枚名字只是给调用方与回执一个可读的把手。
   tests/verify-0.9.5-timeout-window.mjs §L 钉住这条等式（两边任一改动都会红）。 */
export const DEFAULT_COMFY_VIDEO_TIMEOUT_MS = DEFAULT_VIDEO_TIMEOUT_MIN * MINUTE_MS;
export function trackPromptTimeoutMs(timeoutMs) {
	/* null / undefined / "" 是「没给」，不是「给了一个 0」—— Number(null) 恰好是 0，
	   所以先按缺席处理，否则 `{ timeoutMs: cfg.timeoutMs }` 这种透传会把「没配」变成「一次都不等」。
	   数字字符串仍然认（配置里读出来的常常是 "30000"）。 */
	if (timeoutMs === null || timeoutMs === undefined || timeoutMs === "") return DEFAULT_PROMPT_TIMEOUT_MS;
	const n = Number(timeoutMs);
	return Number.isFinite(n) && n >= 0 ? n : DEFAULT_PROMPT_TIMEOUT_MS;
}

/**
 * 0.9.5 #20：这一发作业该等多久（毫秒）。两档时间窗在这里落地，分钟→毫秒的换算只有两处：
 * 一处是 resolveTimeoutMsForKind（档位），一处是下面 DEFAULT_COMFY_VIDEO_TIMEOUT_MS 的默认推导。
 * 取档顺序（写死，别在别处再算一套）：
 *   ① LEGACY 显式覆盖：settings.js 的 resolveTimeoutMsOverride 一次裁决 —— 存储里显式设的
 *      `timeoutMs`（面板 / POST /comfyui/settings 写的，0.9.5 起存盘）优先于 profile 里 Config.timeoutMs
 *      （老配置只能手改，0 = 未设置）；两者都没有 ⇒ 返回 null，走档位。
 *      显式值一律覆盖两档（所有 kind 同一个值），这是 0.9.4 及之前的行为，留着是为了不让谁的 profile 突然变味；
 *   ② 否则按 kind 取档：video → `videoTimeoutMin`（默认 45 分钟），其余（image / edit / outpaint / tts）
 *      → `imageTimeoutMin`（默认 15 分钟）。两段式视频两段各调一次本函数 ⇒ 两段各吃一次视频档，
 *      不是整次调用共用一份预算（跟上面「一发一次计时」那条口径同一条根）。
 *   ③ 档位读不出来（settings 存储不可用）时由 resolveTimeoutMsForKind 的 fallback 兜住，
 *      其值 == DEFAULT_COMFY_JOB_TIMEOUT_MS（15 分钟），所以这一路不会造出第三个数字。
 * 每次现读 ⇒ 面板 POST 之后下一发作业就生效，不需要重载插件。
 */
export function resolveJobTimeoutMs(config, kind) {
	const legacy = settingsOf().resolveTimeoutMsOverride(config);
	if (legacy !== null) return legacy;
	return settingsOf().resolveTimeoutMsForKind(kind);
}

/** 回执要说清「这一档现在是几分钟」（#10 那张卡的把手文案要用），换算不在那边再做一遍。 */
export function resolveJobTimeoutMinutes(kind) {
	return settingsOf().resolveTimeoutMinForKind(kind);
}

/* ---------- 0.9.5 #9 / #10：观察尾窗（主窗口到点之后接着看的那一段）与它的回执 ----------
 * 为什么要有这一段（docs/0.9.5-analysis-video-and-interrupt.md §D-4 的真机观测）：同一发视频，
 * 一采 858,136 ms 成功、二采跑到 914,810 ms 还没完 —— 它只是【差一点】，不是挂了。老写法在这个时刻
 * throw，插件从此不再看这一发，而 ComfyUI 那边还在跑、还会把产物落进服务端目录（§D-1 / §D-2）：
 * 用户等到最后只拿到一句裸超时，既没有把手（promptId / 目录 / baseUrl），也已经把本来能收到的产物丢了。
 * 0.9.5 把「一发一次计时」改成「主窗口 + 观察尾窗」：到点之后按【同一枚 promptId】继续轮询 /history
 * （一次 /prompt 都不再发），尾窗里到了终态就走既有收产物链（collectOutputs → 落盘 → 逐张发布 → 交付，
 * 一个字不改）；尾窗也耗尽才抛 #10 那张回执。
 * 尾窗 = max(JOB_TAIL_WINDOW_FLOOR_MS, 档位 / 3)，两条默认档算出来是：
 *   · 图片档 15 分钟 ⇒ 尾窗 5 分钟 ⇒ 这一发总等待 20 分钟；
 *   · 视频档 45 分钟 ⇒ 尾窗 15 分钟 ⇒ 总等待 60 分钟（一采 858s、二采 915s 都落在 900s + 900s 之内）；
 *   · 地板 JOB_TAIL_WINDOW_FLOOR_MS（5 分钟）：LEGACY 显式覆盖把档位压得很短时（例如 timeoutMs 45000），
 *     档位/3 只剩 15s，那点观察价值等于零，所以不低于地板值。
 * 为什么只加「档位的一小段」而不是再加一整档：尾窗要罩的就是「差一点」那一截，再加一整档会把用户
 * 白等的时间翻倍（两档本来就是为了让等待跟 kind 匹配才分开的）。 */
export const JOB_TAIL_WINDOW_FLOOR_MS = 300_000;

/** 观察尾窗（毫秒），推导见上面那段。档位读不出来（0 / 负数 / 非有限）时也照给地板值：
    没有尾窗的前提是「调用方不想要」（trackPrompt 的 resume 缺席），不是「档位算不出来」。 */
export function jobTailWindowMs(bandMs) {
	const n = Number(bandMs);
	if (!Number.isFinite(n) || n <= 0) return JOB_TAIL_WINDOW_FLOOR_MS;
	return Math.max(JOB_TAIL_WINDOW_FLOOR_MS, Math.floor(n / 3));
}

/** 这一发用的是哪一档。两档只有两档（#20），标签按【档】写、不按 kind 写 —— 给 tts / edit / outpaint
    印「语音档 / 编辑档」会凭空造出第三档：它们在 resolveJobTimeoutMs 里吃的就是图片档。 */
function timeoutBandLabel(kind) {
	return kind === "video" ? "视频档" : "图片档";
}

/** 观察尾窗期间写进 bus 作业 stage 的那句话。作业总线没有「超时」这个 state，客户端也只认
    queued / running / done / error / canceled 那五种（tests/verify-retry-route.mjs 钉着快照键集），
    所以这里不造新 state、也不加新键名，只把既有的 stage 改写成一句能看出来「进尾窗了」的话。 */
export const JOB_TAIL_STAGE_TEXT = "主窗口已到，仍在按 promptId 观察（没有重投、也没有打断）";

/**
 * 0.9.5 #10：尾窗耗尽之后抛出的那张「回执」。把手一件都不能少（契约写在 docs/0.9.5-analysis-video-and-interrupt.md §E）：
 * promptId、baseUrl、服务端目录、已等待时长 + 档位，以及一句「ComfyUI 仍在渲染，别重抽」。
 * 首行逐字保留 0.9.4 及之前那句 `ComfyUI job did not finish within <ms> ms`：既有日志与断言靠它 grep，
 * 后面的中文才是 0.9.5 新给的把手，整段读下来仍然是一句人话。
 * 文案纪律（#10 契约硬要求）：不许出现任何诱导重抽的说法 —— 这一发【还在】ComfyUI 里跑，再抽一次只是
 * 把同一份工作重交一遍（§D-5 那几次长作业会话里 0 次交付，用户当时的动作恰恰就是重抽）。
 * tests/verify-0.9.5-receipt-resume.mjs 按「重新生成 / 请重新 / 再试一次 / 重试 / 重新提交 / 再来一次」
 * 这些 needle 断文字，改文案前先想清楚它们为什么在那儿。
 * 服务端目录 temp / output 两条都给：落哪一条由面板「ComfyUI 保存副本」决定（README / GUIDE 都写着），
 * 而取回一律走 baseUrl 的 /view ⇒ 不依赖那台机器的目录可见性（#18 的远程场景同理）。
 */
export function jobTimeoutReceiptText({ waitMs, tailMs, promptId, baseUrl, kind, timeoutMin, serverDir }) {
	const waitedMs = Number(waitMs) + Number(tailMs);
	const bandMin = Number(timeoutMin);
	const tailMin = Math.round(Number(tailMs) / MINUTE_MS);
	/* 档位那一行说的是「产品这一档现在是多少」；LEGACY 显式覆盖在吃的时候实际窗口并不是那一档，
	   所以那种情况要如实点名，不能让用户以为 45000 ms 是图片档。 */
	const appliedNote = Number.isFinite(bandMin) && Math.abs(Number(waitMs) / MINUTE_MS - bandMin) > 1e-9
		? `（这一发实际按显式覆盖的 ${waitMs} ms 计时，不是上面那一档）`
		: "";
	return [
		`ComfyUI job did not finish within ${waitMs} ms（观察尾窗 ${tailMs} ms 也已用尽：这一发总共等待 ${waitedMs} ms）`,
		`promptId=${promptId}`,
		`baseUrl=${trimBase(baseUrl)}`,
		`服务端目录=${serverDir}（默认落在 ComfyUI 的 temp 下，面板勾了「ComfyUI 保存副本」才落在 output 下；取回一律走上面那个 baseUrl 的 /view，不需要那台机器的目录可见性）`,
		`档位：${timeoutBandLabel(kind)} ${Number.isFinite(bandMin) ? bandMin : "?"} 分钟 + 观察尾窗 ${tailMin} 分钟${appliedNote}`,
		"ComfyUI 仍在渲染，别重抽：这一发没有被取消，也没有第二次提交（/prompt 只发过一次）。拿上面那个 promptId 在 ComfyUI 的 History 面板能看到它跑到哪一步；跑完之后产物照旧落进上面那个服务端目录。",
	].join("\n");
}

/**
 * 0.9.5 #9：第八参数 `resume` = 工具路递给这里的「把手包」（`{ kind, timeoutMin, serverDir }`）。
 * 给了它：主窗口耗尽就不再 throw，而是按同一枚 promptId 继续轮询 jobTailWindowMs(waitMs) 那么久，
 * 尾窗里到终态 ⇒ 把 history entry 交回去，收产物链照旧；尾窗也耗尽 ⇒ throw #10 那张回执。
 * 不给它（窄调用方：测试、任何不经 exec 的调用；tests/verify-stream-safety.mjs §9 钉的就是这条路）：
 * 尾窗为 0，超时行为逐字照旧（那条 throw 的原文还在）。
 * 档位不在这里重算：waitMs 就是调用点算好的那一档（含 LEGACY 覆盖），尾窗按它推 ⇒ 取档口径只有一处。
 */
export async function trackPrompt(baseUrl, promptId, clientId, graph, bus, jobId, { signal, timeoutMs, onAbort } = {}, resume = null) {
	const classOf = new Map(Object.entries(graph).map(([id, node]) => [id, node?.class_type ?? ""]));
	const waitMs = trackPromptTimeoutMs(timeoutMs);
	const deadline = Date.now() + waitMs;
	/* 0.9.5 #9：观察尾窗（推导见 jobTailWindowMs 上面那段注释）。工具路给 resume 把手包才有尾窗；
	   窄调用方不给 ⇒ 0 ⇒ 到点就按老文案 throw，本卡不顺手改变那条路的语义。 */
	const tailWindowMs = resume === null ? 0 : jobTailWindowMs(waitMs);
	let ws;
	let settled = false;
	let lastError = null;
	let successSeen = false;

	const finishWs = () => {
		try {
			ws?.close();
		} catch {
			/* already gone */
		}
	};

	const wsUrl = `${trimBase(baseUrl).replace(/^http/, "ws")}/ws?clientId=${encodeURIComponent(clientId)}`;
	try {
		ws = new WebSocket(wsUrl);
	} catch (cause) {
		ws = undefined;
		lastError = cause;
	}
	if (ws !== undefined) {
		ws.addEventListener("message", (event) => {
			let message;
			try {
				message = JSON.parse(String(event.data));
			} catch {
				return;
			}
			const data = message?.data ?? {};
			if (typeof data.prompt_id === "string" && data.prompt_id !== promptId && message?.type !== "execution_success" && message?.type !== "execution_error") return;
			switch (message?.type) {
				case "progress": {
					bus.update(jobId, {
						state: "running",
						value: Number(data.value) || 0,
						max: Number(data.max) || 0,
						stage: classOf.get(String(data.node)) || String(data.node ?? ""),
					});
					break;
				}
				case "executing": {
					if (data.node === null) successSeen = true;
					else bus.update(jobId, { state: "running", stage: classOf.get(String(data.node)) || String(data.node) });
					break;
				}
				case "execution_success":
					successSeen = true;
					break;
				case "execution_error":
					lastError = new Error(
						`ComfyUI execution error in ${classOf.get(String(data.node_id)) || data.node_id}: ${String(data.exception_message ?? "").split("\n")[0].slice(0, 300)}`,
					);
					break;
			}
		});
		ws.addEventListener("error", () => {
			/* fall back to polling; do not fail the job here */
		});
	}

	/* 0.9.2 T2（⑪ / HANDOFF「已知 low」）：`signal` 是可选项。工具路永远带 exec.signal，真机走不到这条；
	   但直接调用 trackPrompt 的窄路径（测试、任何不经 exec 的调用方）可以不带它，而这里原来无条件读
	   `signal.aborted` ⇒ `TypeError: Cannot read properties of undefined (reading 'aborted')`，在 WS 已经
	   建好之后立刻炸。缺省语义 = 没有取消源：不装监听、这条 Promise 永不 reject（Promise.race 少一条腿，
	   其余判法逐字不变），所以只有真的传了 signal 才走原来的取消判定。 */
	const abortSignal = signal ?? null;
	const abortPromise = new Promise((_, reject) => {
		if (abortSignal === null) return;
		if (abortSignal.aborted) return reject(new Error("aborted"));
		abortSignal.addEventListener("abort", () => {
			onAbort?.();
			reject(new Error("aborted"));
		}, { once: true });
	});

	/* 0.9.5 #9：把「读一次 /history/<promptId>」抽成一个函数，主窗口与观察尾窗共用同一条轮询。
	   两段判据必须一模一样（尾窗忘了看 status_str:"error" 就会把失败的作业当成功收），
	   抄两遍迟早分叉 ⇒ 抽函数，判据一个字不改。 */
	const pollOnce = async () => {
		/* 0.9.5 #11 附带（同一枚 abort 把手）：取消之后这条【落败的】轮询链没有继续戳服务器的理由。
		   Promise.race 不取消落败的一方 ⇒ 0.9.4 起 abort 之后主窗口的 while 还会一路空转到 deadline
		   （视频档就是白轮询 45 分钟，#9 之后还会再多 15 分钟）。race 早在 abort 那一拍由 abortPromise
		   落定了 ⇒ 这里抛出去的异常只是把循环停下，调用方看到的仍然是 abortPromise 那句 "aborted"。 */
		if (abortSignal !== null && abortSignal.aborted) throw new Error("aborted");
		if (lastError !== null) throw lastError;
		const history = await apiJson(baseUrl, `/history/${encodeURIComponent(promptId)}`, { signal: undefined });
		const entry = history.body?.[promptId];
		if (entry !== undefined) {
			const status = entry?.status;
			if (status?.status_str === "error") {
				const messages = Array.isArray(status.messages)
					? status.messages.map((m) => (Array.isArray(m) ? JSON.stringify(m).slice(0, 300) : String(m))).join("; ")
					: "execution failed";
				/* 0.9.5 #11 附注（docs/0.9.5-analysis-video-and-interrupt.md §E.4 判据 5）：这里【故意】不分
				   「自己打断的」还是「别人打断的」两种说法。自己发起的停止走的是下面 abortPromise 那条腿
				   （"aborted" ⇒ runAttempt 收尾成 canceled / 「ComfyUI job canceled」），race 在 abort 当场就落定，
				   这条 history 分支读不到它；真读到这里，说明插件没有发起过停止 ⇒ 报 execution failed 是对的。
				   在这里加一条「已按你的请求停止」的分支【不加】——但理由不是「永远走不到」这种过强的断言（1.0.0 t7 按 `docs/0.9.x-backlog.md` §0.9.6 #11 收这句措辞）：正常时序下它走不到（abort 那一拍由 abortPromise 先把 race 落定，取消随后由 runAttempt 收尾成「ComfyUI job canceled」、bus 写 state:"canceled"，根本不经过这条 history 分支），可 abort 与 /history 抢拍的窄窗里理论上能落到这里，而那种停止同样【不是插件发起的】⇒ 报 execution failed 仍然是对的。留一句过强的「死代码」，下一位读者会拿它当推理前提。 */
				throw new Error(`ComfyUI execution failed: ${messages.slice(0, 500)}`);
			}
			if (status?.completed === true || (successSeen && entry?.outputs !== undefined)) return entry;
		}
		return null;
	};
	const pollGap = () => new Promise((r) => setTimeout(r, 1500));

	try {
		const result = await Promise.race([
			(async () => {
				while (Date.now() < deadline) {
					const entry = await pollOnce();
					if (entry !== null) return entry;
					await pollGap();
				}
				if (tailWindowMs > 0) {
					/* 0.9.5 #9：到点了，但这一发【没有】被我们取消（/interrupt 只在用户取消时发，见
					   submitAndTrack 的 onAbort），ComfyUI 那边大概率还在跑。于是按同一枚 promptId 接着看：
					   不重新提交、不换 promptId，只是把 /history 的轮询再延续 tailWindowMs。
					   尾窗里到了终态 ⇒ 交回 entry ⇒ submitAndTrack 下面那条收产物 / 落盘 / 交付链照旧走完，
					   用户拿到的是产物而不是一句超时。 */
					bus.update(jobId, { state: "running", stage: JOB_TAIL_STAGE_TEXT });
					const tailDeadline = Date.now() + tailWindowMs;
					while (Date.now() < tailDeadline) {
						const entry = await pollOnce();
						if (entry !== null) return entry;
						await pollGap();
					}
					throw new Error(jobTimeoutReceiptText({
						waitMs,
						tailMs: tailWindowMs,
						promptId,
						baseUrl,
						kind: resume.kind ?? "image",
						timeoutMin: resume.timeoutMin ?? Math.round(waitMs / MINUTE_MS),
						serverDir: resume.serverDir ?? `${SAVE_PREFIX_ROOT}/<kind>/`,
					}));
				}
				throw new Error(`ComfyUI job did not finish within ${waitMs} ms`);
			})(),
			abortPromise,
		]);
		return result;
	} finally {
		settled = true;
		finishWs();
		void settled;
	}
}


/* ComfyUI spells these output fields differently in a history entry: the plugin's logical key → the
   field name to read. Verified against a live 0.40.0 history — SaveLatent reports under `latents`,
   SaveAudio under `audio` (singular), and VideoHelperSuite's VHS_VideoCombine (the save node of the
   shipped minimax-h3-video graph) files its movie under `gifs`, NOT `images`:
   `{"gifs":[{"filename":"tmp_00001-audio.mp4","subfolder":"dsh-comfyui","type":"temp",
   "format":"video/h264-mp4","frame_rate":24,"metadata":{"kind":"video","width":960,"height":544,
   "duration":5.166666666666667,"fps":24,"frame_count":124}}]}`. `SaveVideo` uses `images`, so both
   keys are collected for a video run. */
const OUTPUT_FIELD_BY_KEY = { images: "images", videos: "gifs", audios: "audio", latents: "latents" };

/* T2 (0.6.0): a ComfyUI preview node — `PreviewImage`, and the rest of the family (PreviewAudio /
   PreviewVideo / PreviewAny / Preview3D …) — writes its artifact to `temp/` only so the ComfyUI canvas
   can show it. It is NOT a deliverable: the plugin's save nodes (SaveImage / SaveVideo / SaveAudio /
   SaveLatent / VHS_VideoCombine) are, and those are the outputs the user asked for. Counting the
   preview copy as well is exactly what made a 3-draw round of the shipped minimax-h3-edit graph read
   4/3 in the landing strip, the asset tray and the gallery: the preview file landed next to the real
   one and got tallied as if a fourth picture had been requested. The class name is the only reliable
   signal (node titles are whatever the graph author typed) and the whole family shares the `Preview`
   prefix, so one anchored regex covers future members without another patch — matched
   case-insensitively, because ComfyUI spells these PascalCase but a community node registered as
   `previewImage` is the same node. The node itself stays in the imported workflow (user ruling
   2026-11-23: 只修显示层，导入工作流里的 PreviewImage 节点保留) — only its output stops being
   collected. This is the opposite question from lib/twopass.js's PROTECTED_CLASSES and
   pruneStageOneOutputs' SAVE-vs-Preview regex, which ask "is this node's file safe to delete between
   the two passes of a video graph"; there a preview file is a working file to KEEP, here it is never a
   deliverable. Those two stay untouched on purpose. */
const PREVIEW_CLASS_RE = /^Preview/i;
/* A graph-less caller gets this frozen Set instead of a fresh empty one, so the unfiltered pre-0.6.0
   path allocates nothing and cannot be mutated into silently filtering someone else's run. */
const EMPTY_PREVIEW_IDS = new Set();

/**
 * 这一枚出口是不是【插件在不保留副本时换出来的】temp 投递出口 —— 标记 `properties.dshTempSink` 由
 * lib/workflows.js 的 rewriteSinksForTempDelivery 写（只有它会写）。判定在 lib/runtime.js 里【只此一处】：
 * previewNodeIdsFromGraph（别把插件换的出口当作者预览丢掉）与落盘改名（0.9.10 需求7）都读这个函数，
 * 谁也不许再写第二份 —— tests/verify-outpaint-debug.mjs:331 把这枚标记在 lib/runtime.js 里的判定计数钉成 1，
 * 顺钉「debug 步骤探针那条通道用的是 dshDebugStep，不是这枚标记」（两条通道互不串）。
 */
export function isPluginTempSinkNode(node) {
	return node?.properties?.dshTempSink === true;
}

/**
 * Which graph nodes are preview-only output nodes, as a Set of node-id strings — the ids a history
 * entry's `outputs` keys get compared against. Empty for a missing/partial graph, i.e. a caller that
 * has no graph in hand keeps the pre-0.6.0 unfiltered behaviour (see collectOutputs).
 */
export function previewNodeIdsFromGraph(graph) {
	const ids = new Set();
	for (const [nodeId, node] of Object.entries(graph ?? {})) {
		const classType = node?.class_type;
		/* 0.8.5 BUG2: a node the PLUGIN converted into a preview class for temp-mode delivery
		   (properties.dshTempSink, see rewriteSinksForTempDelivery in lib/workflows.js) IS the
		   delivery itself — dropping it here would hand the user zero files. Authored preview
		   nodes (no marker) still drop, exactly as the 0.6.0 "3 draws shown as 4/3" fix wants. */
		if (typeof classType === "string" && PREVIEW_CLASS_RE.test(classType) && !isPluginTempSinkNode(node)) ids.add(String(nodeId));
	}
	return ids;
}

/* 0.9.7 反馈⑥（真机 2026-12-18：「有的图是原图返回到了资产托盘」）。交付出口的口径【只有一把尺子】：
   lib/workflows.js 的 isDeliverySinkNode —— 保存类节点 / 带 filename_prefix 的节点（第三方保存节点、
   两段式的 SaveLatent、VHS_VideoCombine 都靠这条认住）/ 插件自己改写出的 properties.dshTempSink 出口。
   这里刻意不再写一份类别名单：出口判定在 lib 里只有一份实现（tests/verify-unknown-node-tolerance.mjs:214-215
   钉的就是这件事），连注释里都不引用那条正则的形状，免得注释变成第二份实现。
   反过来，图上比图 / 画蒙版 / 解码那类中间节点（rgthree 的 Image Comparer、DrawMaskOnImage、VaeDecode…）
   既不是保存节点也没有 filename_prefix ⇒ 不进这个集合 ⇒ 它们的 history 输出不再被当产物交付。 */

/**
 * Which graph nodes are DELIVERY exits, as a Set of node-id strings — the counterpart of
 * previewNodeIdsFromGraph. Empty means "the plugin cannot name a single delivery exit in this graph",
 * and collectOutputs then keeps the old preview-only filtering instead of dropping everything
 * (a third-party saver we do not recognise must never cost the user every picture they drew).
 */
export function deliverySinkNodeIdsFromGraph(graph) {
	const ids = new Set();
	for (const [nodeId, node] of Object.entries(graph ?? {})) {
		if (node === null || typeof node !== "object") continue;
		if (isDeliverySinkNode(node)) ids.add(String(nodeId));
	}
	return ids;
}

/* 0.9.1 t2 —— 扩图 debug 步骤探针的回收口径。
   `previewNodeIdsFromGraph` 把作者图里的 Preview 一律不算产物（0.6.0 起），但插件为 debug 自己插的
   那批 PreviewImage 是要算步骤文件的：它们带 properties.dshDebugStep（lib/outpaint.js 注入时打上），
   所以单独成一个 id 集合，走 collectOutputs 的 DEBUG_IMAGES 通道。刻意不复用 dshTempSink ——
   那个标记的语义是「这个 preview 就是交付本身」，debug 探针不是交付。 */

/** Which graph nodes are plugin outpaint step probes, as a Set of node-id strings (empty = no debug run). */
export function outpaintDebugNodeIdsFromGraph(graph) {
	const ids = new Set();
	for (const [nodeId, node] of Object.entries(graph ?? {})) {
		const step = node?.properties?.[OUTPAINT_DEBUG_STEP_PROPERTY];
		/* 类别判定用注入器自己那枚常量（精确相等），不借用 previewNodeIdsFromGraph 的 /^Preview/i 族正则：
		   那条族正则是 0.6.0「作者图里的 Preview 一律不算产物」那条纪律的载体（tests/verify-temp-sink-rewrite.mjs
		   把它的引用数钉在 2 处），debug 通道要的是「只有插件自己插的那一枚 PreviewImage 才算步骤图」，
		   口径更紧；借族正则会让作者图里任意 Preview* 只要带上这个 property 就被当成步骤文件投递。 */
		if (typeof step === "string" && step !== "" && node?.class_type === OUTPAINT_DEBUG_PREVIEW_CLASS) {
			ids.add(String(nodeId));
		}
	}
	return ids;
}

/* debug 步骤文件的落盘子目录名（相对 tmp/<sessionId>/，与产物目录 tmp/<sessionId>/outpaint/ 同级）。
   管理根之内 ⇒ `lib/assets.js` 导出的 `isManaged()` 认得它（**按符号名找，别按行号跳**），卡片的
   /comfyui/assets/raw?path= 与 GET /comfyui/assets?scope=session（walkAssetFiles 会递归子目录）都读得到它。 */
export const OUTPAINT_DEBUG_SUBDIR = "outpaint-debug";

/* Same non-enumerable-Symbol trick as RAW_OUTPUT_COUNT below: invisible to Object.keys/values/entries,
   JSON.stringify and structuredClone, so no existing consumer of `found` can mistake the debug channel
   for a fifth output channel — and draw-count maths stays exactly where 0.6.0 left it. */
const DEBUG_IMAGES = Symbol("outpaintDebugImages");

/**
 * The step-probe images collectOutputs set aside, or `null` for a `found` it did not build.
 * Deliberately NOT part of countOutputs / rawCount: a debug probe is not a draw.
 */
export function outpaintDebugImagesOf(found) {
	return found?.[DEBUG_IMAGES] ?? null;
}

/**
 * 0.9.1 t5（backlog P3 · F2）：padsPx 算不出来（读不出原图尺寸）时，插件既不覆盖也不夹取条目默认值 /
 * 用户自己接进画板节点的那几个 pad_* 字面值 —— 整条画板写入只在 pads 已知时跑。那批值于是原样进图，由
 * 节点按自己的口径过一道，而回执说「四边由节点自己算」：两边口径不同，用户看不到谁最终生效。
 * 这里只在**超出插件自己的四边窗口**时把它们夹回（边界复用 OUTPAINT_LIMITS.marginAbs，与 lib/outpaint.js
 * 画板写入那一步同一对数），返回被改动的行给调用方写 note。窗口内的值、非数值、缺失的键一律不动 ⇒
 * 不新建第二套校验，也不改节点语义。导出的唯一原因就是把这条判定单测掉（跑图那条路径要整条链才能跑）。
 */
export function clampUnknownOutpaintPads(target) {
	const rows = [];
	for (const key of ["pad_left", "pad_right", "pad_top", "pad_bottom"]) {
		const raw = target?.[key];
		if (raw === undefined || raw === null || raw === "") continue;
		const value = Number(raw);
		if (!Number.isFinite(value)) continue;
		const clamped = Math.min(Math.max(Math.trunc(value), -OUTPAINT_LIMITS.marginAbs), OUTPAINT_LIMITS.marginAbs);
		if (clamped === value) continue;
		target[key] = clamped;
		rows.push({ key, from: value, to: clamped });
	}
	return rows;
}

/**
 * 0.9.1 t2（验收③）：debug 步骤探针的中间图落到会话资产目录 —— tmp/<sessionId>/outpaint-debug/，与正式
 * 产物目录 tmp/<sessionId>/outpaint/ 同级，仍在 isManaged 的管理根里（lib/assets.js 的 isManaged：TMP_ROOT / SESSIONS_ROOT 之内）⇒ 卡片与画廊用
 * /comfyui/assets/raw?path= 读得到。三条纪律原样保留：
 *   1) 不进 imageCount / previewDropped 那套计数（debug 不是抽数，3 抽仍报 3）；
 *   2) 文件名带步骤名 + 抽数序号 ⇒ count>1 或两阶段各跑一次时不会互相覆盖（saveUnique 再兜一层）；
 *   3) 单张 debug 图下载失败只记一行 note，绝不让整次扩图失败（探针是观测件，不是产出）。
 * 0.9.1 t5（t8 复核 F-1）：这段原来是 submitAndTrack 里内联的一坨，排在「零真产物」那条 throw **之后** ⇒
 * 预览图自己就失败的那种跑图（正是 debug 要诊断的现场）一张探针都留不下来。提成函数就是为了两处都能调：
 * 正常路径传 onLanded（把文件挂进 files / artifacts，走普通产物那套交付），零产物那条调用**不传** ⇒
 * 探针只落盘，那条路径的回执文案与返回形状一个字都不动（throw 照旧）。
 * 0.9.10 t23（t12 复核 F-R7-1，需求⑦ 的漏网一行）：`stem` 不再直接抄 ComfyUI 交回的名字。探针无论哪种输出
 * 模式都写进 temp 目录（PreviewImage / MaskToImage 没有 filename_prefix 这条通道），名字一律是
 * `ComfyUI_temp_<5 随机>_<counter>_.png`（现网八行取证：docs/0.9.1-verify.md:59-66），于是面板里每一行步骤图
 * 都挂着这串谁也不认得的噪声 —— 正是需求⑦ 要消掉的那个东西。`dshdbg-<step>` 前缀与 saveUnique 那行【一字未改】
 * （它是排查坐标，tests/verify-outpaint-debug.mjs 按整行钉着），只换 stem 那截的算法，见 debugProbeStem。
 */
export async function landOutpaintDebugProbes({ images = [], baseUrl, signal, outDir, graph, busJob, entryName = null, onLanded = null } = {}) {
	const debugFiles = [];
	if (images.length === 0) return debugFiles;
	const debugDir = join(dirname(outDir), OUTPAINT_DEBUG_SUBDIR);
	await mkdir(debugDir, { recursive: true });
	const attempt = busJob?.attempt ?? null;
	const attemptTag = attempt !== null && attempt.total > 1 ? `-a${attempt.index}` : "";
	for (const item of images) {
		const stepKey = String(graph?.[item.nodeId]?.properties?.[OUTPAINT_DEBUG_STEP_PROPERTY] ?? item.nodeId);
		const label = outpaintDebugLabelOf(stepKey) ?? stepKey;
		let bytes = null;
		try {
			bytes = await downloadView(baseUrl, item, signal);
		} catch (error) {
			debugFiles.push({ step: stepKey, label, nodeId: item.nodeId, path: null, note: `这一步的中间图取回来失败：${error instanceof Error ? error.message : String(error)}` });
			continue;
		}
		const ext = extname(item.filename);
		const stem = debugProbeStem({ filename: item.filename, entryName });
		const savedPath = await saveUnique(debugDir, `dshdbg-${stepKey}${attemptTag}-${stem}${ext}`, bytes);
		const row = {
			step: stepKey,
			label,
			nodeId: item.nodeId,
			path: savedPath,
			...(attempt !== null ? { attempt: attempt.index, attemptTotal: attempt.total } : {}),
		};
		debugFiles.push(row);
		if (onLanded !== null) onLanded(row);
	}
	return debugFiles;
}

/**
 * How many artifacts a collected result holds across every wanted channel: the number the landing
 * strip (`publishLandedFiles`), the asset-tray record and the gallery's `files`/`total` all agree on,
 * and the number a redraw round is judged by — 3 draws of a SaveImage graph must say 3, never 4.
 */
export function countOutputs(found) {
	let total = 0;
	for (const items of Object.values(found ?? {})) if (Array.isArray(items)) total += items.length;
	return total;
}

/**
 * The same count BEFORE any preview filtering — the unfiltered collection of the same history entry
 * under the same wanted channels. A filtered result of zero plus a raw count above zero is the
 * preview-only case (every output the prompt wrote came from a Preview* node, so the run legitimately
 * has nothing to hand over), while a raw count of zero is the graph-with-no-save-node case that still
 * has to raise the 0.4.x "check the workflow's save node" error. Kept as an exported pure helper so a
 * test can pin that branch decision without a live ComfyUI.
 *
 * T2-B (R1 low, t14): this is now the FALLBACK ruler, not the hot path. collectOutputs tallies the raw
 * count in the same pass that builds the filtered lists, so submitAndTrack reads that tally off the
 * result it already holds (rawOutputsCountOf) instead of collecting the same history twice — a finished
 * prompt's history can carry dozens of output entries, and a second full walk of it purely to count is
 * work the first walk already did. This helper stays exported and unchanged in behaviour for tests and
 * for any caller that only has a history entry in hand.
 */
export function countRawOutputs(historyEntry, wanted) {
	return countOutputs(collectOutputs(historyEntry, { want: wanted }));
}

/* T2-B: the raw tally rides on the collection result under a Symbol, never a string key. A Symbol is
   invisible to Object.keys / Object.entries / Object.values / JSON.stringify, so no existing consumer of
   `found` (landing, sidecars, inline attachments, the four publishLandedFiles call sites) can mistake it
   for a fifth output channel, and structuredClone/JSON of a result simply drops it. Non-enumerable on top,
   so deepEqual comparisons of two collections ignore it as well. */
const RAW_OUTPUT_COUNT = Symbol("rawOutputCount");

/**
 * The unfiltered artifact count collectOutputs saw before it skipped preview nodes, or `null` when `found`
 * was not produced by collectOutputs (a hand-built object in a test or an older caller) — `null` is what
 * tells submitAndTrack to fall back to countRawOutputs. Never counts a preview artifact as delivered:
 * this number only ever explains WHY there is nothing to deliver.
 */
export function rawOutputsCountOf(found) {
	const raw = found?.[RAW_OUTPUT_COUNT];
	return Number.isInteger(raw) ? raw : null;
}

/**
 * T2-A (R1 finding, task t14): the ONE wording for "this workflow's outputs were all preview nodes, and
 * N preview artifacts were dropped". Until 0.6.0-rc this sentence existed only inside the single-attempt
 * result of submitAndTrack, which nothing renders — runComfyUIInner aggregates files/artifacts/notes and
 * index.js's drawSummary only ever prints pickNote / aspectRatioNote / the tally / the zh note. The user
 * therefore saw an empty `Saved:` with zero explanation, i.e. the artifacts vanished silently — the exact
 * bug class this plugin keeps hitting (a parameter or a file disappearing without a word). Same discipline
 * as aspectRatioNote: prose line in the receipt, NEVER the `Saved:` line (parseSavedPaths anchors that
 * line), and the field is omitted unless a drop actually happened, so every 0.5.x receipt byte of a normal
 * round stays identical. Exported so the wording has exactly one home: submitAndTrack (job-visible) and
 * the aggregation (receipt-visible) both call this.
 */
export function previewDropNote(dropped, attempts = 1, nonSinkDropped = 0) {
	const round = attempts > 1 ? `（本次 ${attempts} 次抽卡累计）` : "";
	/* 0.9.7 反馈⑥：0.9.6 之后「零交付」还有一种成因 —— 写得出东西的节点里没有一个是交付出口（比对节点、
	   画蒙版的中间节点、解码节点）。那种情形下「输出节点全是 Preview*」是假陈述，所以换一句把两类分开点名。
	   nonSinkDropped 为 0（= 0.9.6 及以前的全部情形、以及所有既有断言）时走下面那条原句，一字未改。 */
	if (Number(nonSinkDropped) > 0) {
		return `这次没有任何交付出口写出可交付的文件：已丢弃 ${dropped} 个产物${round}，其中 ${nonSinkDropped} 个来自图上【不是交付出口】的节点（预览节点、Image Comparer 这类比对节点、画蒙版/解码那类中间节点）。插件只把保存节点（SaveImage / SaveAudio / SaveVideo / SaveLatent）或插件为临时投递改写出的出口当交付物。导入的工作流不必改结构，加一个保存节点，或换成带保存节点的条目即可。`;
	}
	return `此工作流的输出节点全是 Preview*，已丢弃 ${dropped} 个预览产物${round}：插件只把保存节点的输出当交付物，所以本次没有可交付文件。导入的工作流不必改结构，加一个 SaveImage / SaveAudio 之类的保存节点，或换成带保存节点的条目即可。`;
}

/**
 * Multi-draw aggregation of the preview-drop facts (T2-A): a round of 3 draws where each draw produced
 * one preview artifact sums to 3 — NOT 0 (only the last attempt was read) and NOT 12 (the raw per-draw
 * history count times channels). It deliberately does not touch files / artifacts / produced: dropping a
 * preview artifact never makes it count as a deliverable again. Returns null when nothing was dropped,
 * which is what keeps the result shape byte-identical for every normal run (image, edit, outpaint, tts,
 * video), and exported pure so a test can pin the sum without a live ComfyUI.
 */
export function aggregatePreviewDrops(outcomes) {
	let dropped = 0;
	/* 0.9.7 反馈⑥：非交付出口的丢弃同样要累计 —— 否则「其中 N 个来自比对节点」这半句在多抽的
	   聚合回执里会整段丢掉，用户看到的还是那句「输出节点全是 Preview*」的假陈述。 */
	let nonSink = 0;
	for (const outcome of outcomes ?? []) {
		const one = outcome?.previewDropped;
		if (Number.isInteger(one) && one > 0) dropped += one;
		const sinkless = outcome?.nonSinkDropped;
		if (Number.isInteger(sinkless) && sinkless > 0) nonSink += sinkless;
	}
	if (dropped === 0) return null;
	return {
		previewDropped: dropped,
		nonSinkDropped: nonSink,
		previewNote: previewDropNote(dropped, (outcomes ?? []).length, nonSink),
	};
}

/**
 * 0.9.1 t2（验收③）：debug 步骤预览的回执散文 —— 「步骤名 → 节点 id → 文件」逐条，步骤顺序固定
 * （① 原图输入 → ⑧ 恢复后），跳过按 recon §6.3 硬规必须点名为什么跳。
 * 刻意**只写文件名不写目录**：index.js 的 outpaintFactNote 把散文里的 `/` 与 `\` 折成空格（客户端
 * parseSavedPaths 会把散文里的路径读成伪产物），真实路径在 result.outpaintDebugFiles / files 里给。
 * 返回空串 = 这次没什么可报（调用方就不出现这个字段）。
 */
export function outpaintDebugReceiptNote(debug, files) {
	const steps = Array.isArray(debug?.steps) ? debug.steps : [];
	const landed = Array.isArray(files) ? files : [];
	if (steps.length === 0 && landed.length === 0) return "";
	const byStep = new Map();
	for (const item of landed) {
		const key = String(item?.step ?? "?");
		if (!byStep.has(key)) byStep.set(key, []);
		byStep.get(key).push(item);
	}
	const parts = [`debug ${landed.length} 张步骤图`];
	for (const step of steps) {
		const hits = byStep.get(step.key) ?? [];
		if (hits.length === 0) {
			parts.push(`${step.label} → 无落盘`);
			continue;
		}
		const nodeIds = [...new Set(hits.map((item) => String(item.nodeId)))];
		const names = hits.map((item) => (typeof item.path === "string" ? basename(item.path) : String(item.note ?? "取回失败")));
		parts.push(`${step.label} → 节点 ${nodeIds.join("/")} → ${names.join("、")}`);
	}
	// 没有对应步骤条目的落盘项（步骤表外，理论上不该发生）也要报出来，别静默。
	for (const [key, hits] of byStep) {
		if (steps.some((step) => step.key === key)) continue;
		parts.push(`步骤 ${key} → 节点 ${[...new Set(hits.map((item) => String(item.nodeId)))].join("/")} → ${hits.map((item) => (typeof item.path === "string" ? basename(item.path) : "取回失败")).join("、")}`);
	}
	const skipped = Array.isArray(debug?.skipped) ? debug.skipped : [];
	if (skipped.length > 0) parts.push(`跳过 ${skipped.map((step) => `${step.label}（${step.reason}）`).join("；")}`);
	if (typeof debug?.latentLine === "string" && debug.latentLine !== "") parts.push(debug.latentLine);
	return parts.join(" | ");
}

/**
 * Which artifacts a finished prompt produced, keyed by the plugin's logical names: `images`
 * (a SaveImage / SaveVideo picture), `videos` (the mp4 a VHS_VideoCombine files under `gifs`),
 * `audios`, and `latents` (the `.latent` a SaveLatent node writes — SPEC-video-twopass.md §3).
 * `opts.want` picks the keys, so a picture run keeps the historical two-key collection; every item
 * carries the `nodeId` of the node that wrote it — which is what the video sidecar attribution
 * needs — plus the node's own `metadata` when it reports it (VHS hands over the real
 * width/height/duration/fps of the movie, which the sidecar then records instead of guessing).
 * `opts.graph` — or a pre-computed `opts.previewNodeIds` — drops every output written by a preview
 * node (T2 above), on all four channels, so a preview image can neither land on disk nor reach the
 * tray, the strip, the gallery or the video sidecar. With neither option the collection stays
 * unfiltered, which is the pre-0.6.0 behaviour for callers holding no graph.
 */
export function collectOutputs(historyEntry, opts = {}) {
	const outputs = historyEntry?.outputs ?? {};
	const wanted = Array.isArray(opts.want) && opts.want.length ? opts.want : ["images", "audios"];
	const previewNodeIds = opts.previewNodeIds instanceof Set
		? opts.previewNodeIds
		: opts.graph ? previewNodeIdsFromGraph(opts.graph) : EMPTY_PREVIEW_IDS;
	/* 0.9.7 反馈⑥：除 Preview* 之外还要认得【交付出口】。0.9.6 只挡预览，于是图上任何非预览节点写进
	   history 的东西都算产物 —— 用户那条 H3 局部重绘条目里 rgthree 的 Image Comparer（#17：image_a=生成图、
	   image_b=原图）与 DrawMaskOnImage（#9）正是这一类，「原图回到资产托盘」就是这么来的。
	   opts.sinkNodeIds 让单测能把这份名单交进来（与 previewNodeIds 同一形）。
	   两条护栏，都是【宁多收不误杀】：
	     · 空集合 = 图里认不出任何交付出口 ⇒ 不设闸（保持 0.6.0 的只挡预览口径）；
	     · history 里的节点号在这份图上根本不存在 ⇒ 也不丢（判不出类别的东西不冒充判得出，
	       扩图 debug 那套夹具就是这么喂的：产物 74 不在提交图上，插件自己造的探针 id 才在）。 */
	const sinkNodeIds = opts.sinkNodeIds instanceof Set
		? opts.sinkNodeIds
		: opts.graph ? deliverySinkNodeIdsFromGraph(opts.graph) : EMPTY_PREVIEW_IDS;
	const sinkGate = sinkNodeIds.size > 0;
	const graphHas = (id) => (opts.graph ? Object.hasOwn(opts.graph, id) : true);
	/* 0.9.1 t2: 扩图 debug 探针。这批节点也是 Preview* 类，但它们不是「作者留下的、不该当产物收的 Preview」，
	   而是插件为了「原图以多大进到模型里」主动插的步骤探针 —— 必须收，但**不能混进正常产图通道**：
	   混进去会让 draw-count（3 张就是 3 张）、零产出判定（:4007 那条 all-preview 解释）和 seed sidecar
	   归属全部错位。所以走单独的通道：只进 DEBUG_IMAGES 这个非枚举 Symbol，不进 found[key] 那些数组。 */
	const debugNodeIds = opts.debugNodeIds instanceof Set ? opts.debugNodeIds : EMPTY_PREVIEW_IDS;
	const debugImages = [];
	const found = {};
	for (const key of wanted) found[key] = [];
	/* T2-B (R1 low): the UNFILTERED tally is counted in this same walk, using the exact same validity rule
	   (a channel item must carry a string filename to count at all), so the "how many artifacts did this
	   prompt actually write" number cannot drift from the list the plugin would have delivered — and the
	   zero-delivery branch below never has to collect the history a second time just to count it. */
	let rawCount = 0;
	/* 0.9.7 反馈⑥：被丢掉的两类分开记数，只为把回执那句话说准（「全是 Preview*」在只丢中间节点时是假陈述）。
	   两个计数都不进 found[key] 那些数组、不动 rawCount，所以 draw-count 与零产出判定一条没变。 */
	let previewDrops = 0;
	let nonSinkDrops = 0;
	for (const [nodeId, nodeOutput] of Object.entries(outputs)) {
		const id = String(nodeId);
		if (debugNodeIds.has(id)) {
			// 步骤探针：单独收，不计入 rawCount（它不是这次跑图的产出，debug 关掉就不存在这些文件）。
			for (const item of nodeOutput?.[OUTPUT_FIELD_BY_KEY.images] ?? []) {
				if (typeof item?.filename !== "string") continue;
				debugImages.push({
					filename: item.filename,
					subfolder: String(item.subfolder ?? ""),
					type: String(item.type ?? "output"),
					nodeId: id,
					...(item.metadata && typeof item.metadata === "object" ? { metadata: item.metadata } : {}),
				});
			}
			continue;
		}
		/* T2: a preview node's file is not an artifact — skip the whole node, every wanted channel at
		   once, so it can neither land on disk nor reach the strip / tray / gallery / sidecar. The skip
		   still counts the item into rawCount: knowing that 3 of 6 artifacts were previews is what makes
		   the "we dropped them" explanation in the receipt possible (T2-A). */
		const droppedPreview = previewNodeIds.has(id);
		const droppedNonSink = !droppedPreview && sinkGate && !sinkNodeIds.has(id) && graphHas(id);
		const droppedNode = droppedPreview || droppedNonSink;
		for (const key of wanted) {
			for (const item of nodeOutput?.[OUTPUT_FIELD_BY_KEY[key] ?? key] ?? []) {
				if (typeof item?.filename !== "string") continue;
				rawCount += 1;
				if (droppedPreview) previewDrops += 1;
				else if (droppedNonSink) nonSinkDrops += 1;
				if (droppedNode) continue;
				found[key].push({
					filename: item.filename,
					subfolder: String(item.subfolder ?? ""),
					type: String(item.type ?? "output"),
					nodeId: id,
					...(item.metadata && typeof item.metadata === "object" ? { metadata: item.metadata } : {}),
				});
			}
		}
	}
	Object.defineProperty(found, RAW_OUTPUT_COUNT, { value: rawCount, enumerable: false });
	Object.defineProperty(found, DEBUG_IMAGES, { value: debugImages, enumerable: false });
	/* 同一枚 non-enumerable Symbol 纪律：Object.keys / JSON.stringify / structuredClone 都看不见它，
	   现有 found 的消费者不会多出一个通道，deepEqual 也不受影响。 */
	Object.defineProperty(found, PREVIEW_DROP_COUNT, { value: previewDrops, enumerable: false });
	Object.defineProperty(found, NON_SINK_DROP_COUNT, { value: nonSinkDrops, enumerable: false });
	return found;
}

/* 0.9.7 反馈⑥：两类丢弃的计数把手（理由见 collectOutputs 里那两条计数）。 */
const PREVIEW_DROP_COUNT = Symbol("previewDropCount");
const NON_SINK_DROP_COUNT = Symbol("nonSinkDropCount");

/** How many artifacts were dropped because the node is an authored preview, or null when `found`
    was not built by collectOutputs. */
export function previewDropsOf(found) {
	const n = found?.[PREVIEW_DROP_COUNT];
	return Number.isInteger(n) ? n : null;
}

/** How many artifacts were dropped because the node is not a delivery exit (0.9.7 ⑥), or null when
    `found` was not built by collectOutputs. */
export function nonSinkDropsOf(found) {
	const n = found?.[NON_SINK_DROP_COUNT];
	return Number.isInteger(n) ? n : null;
}


export async function downloadView(baseUrl, item, signal) {
	const path = `/view?filename=${encodeURIComponent(item.filename)}&subfolder=${encodeURIComponent(item.subfolder)}&type=${encodeURIComponent(item.type)}`;
	const response = await fetch(`${trimBase(baseUrl)}${path}`, { signal });
	if (!response.ok) throw new Error(`ComfyUI /view failed (${response.status}) for ${item.filename}`);
	return new Uint8Array(await response.arrayBuffer());
}

/**
 * 0.9.10 t25（F-R8-5）：外补链「上游遮罩那张原图到底有没有透明像素」的取证口。
 * 为什么只能在运行侧做：判据看的是**像素**，plan 阶段只有图上的字面名，而这次运行很可能把那张图换成刚上传的另一张
 * （出厂条目把 57 的 image 绑成 `image_name` ⇒ 图上存的文件名只是上一次留下的，拿它去 /view = 取错对象）。
 * 靶子由 outpaintMaskAlphaProbeTarget 给：只有「认到 GH 裁剪节点 + 按边距算不出向外的那条带 + 画板「遮罩」接的是
 * 作者图上的 `LoadImage` MASK 出参（slot 1）」三条同时成立才非 null ⇒ 正常外补一个字节都不多读。
 * 取字节的顺序：这次那张图绑给了 image_name 且本地原图读得到 → 直接读本地（零往返，且它就是这次送进 ComfyUI 的那张）；
 * 否则走 /view（type=input，LoadImage 读的就是 input 目录）。任何一步取不到 → {pixels:null, reason}，
 * 1b) 护栏按「没有证据」处理（保守：不假放行）。返回 null = 这条链压根不需要取证。
 */
export async function outpaintMaskAlphaEvidence({ graph, kit, geometry, options = {}, baseUrl = null, signal, bindings = [], runImageName = null, localImagePath = null, cwd = process.cwd() } = {}) {
	const target = outpaintMaskAlphaProbeTarget(graph, kit, geometry, options);
	if (target === null) return null;
	const boundToThisRun = (Array.isArray(bindings) ? bindings : []).some((row) => String(row?.node ?? "") === String(target.node) && String(row?.ph ?? "") === "image_name" && String(row?.input ?? "") === target.imageInput);
	const wanted = boundToThisRun && typeof runImageName === "string" && runImageName.trim() !== "" ? runImageName.trim() : target.filename;
	const localPath = typeof localImagePath === "string" ? localImagePath.trim() : "";
	if (boundToThisRun && localPath !== "") {
		const abs = isAbsolute(localPath) ? localPath : resolve(cwd, localPath);
		if (existsSync(abs)) {
			try {
				return { pixels: imageFullyTransparentPixels(readFileSync(abs)), filename: wanted, source: "本地原图", reason: null };
			} catch (error) {
				return { pixels: null, filename: wanted, source: "本地原图", reason: `本地那张原图读不出来：${error instanceof Error ? error.message : String(error)}` };
			}
		}
	}
	if (typeof baseUrl !== "string" || baseUrl === "") return { pixels: null, filename: wanted, source: "未取字节", reason: "没有 ComfyUI 地址，取不到那张图的字节" };
	const slash = Math.max(wanted.lastIndexOf("/"), wanted.lastIndexOf("\\"));
	const viewName = slash >= 0 ? wanted.slice(slash + 1) : wanted;
	const subfolder = slash >= 0 ? wanted.slice(0, slash).replace(/\\/g, "/") : "";
	try {
		const bytes = await downloadView(baseUrl, { filename: viewName, subfolder, type: "input" }, signal);
		return { pixels: imageFullyTransparentPixels(bytes), filename: wanted, source: "ComfyUI /view", reason: null };
	} catch (error) {
		return { pixels: null, filename: wanted, source: "ComfyUI /view", reason: error instanceof Error ? error.message : String(error) };
	}
}

/* ------------------------------------------------------------------ */
/* attachments (best-effort inline image, mirrors dsh read_image gate) */
/* ------------------------------------------------------------------ */


export async function isImageCapableRoute(ctx, exec) {
	const llm = ctx.get("llm");
	const requestHeader = () => exec.agent?.session?.requestHeader?.()?.config;
	const provider = requestHeader()?.provider ?? exec.agent?.options?.provider;
	const model = requestHeader()?.model ?? exec.agent?.options?.model;
	if (llm === undefined || provider === undefined || model === undefined) return false;
	try {
		return (await llm.resolveModelInfo(provider, model, exec.signal)).inputModalities?.includes("image") ?? false;
	} catch {
		return false;
	}
}


export async function trySaveImageAttachment(ctx, exec, data, name, capableHint) {
	const attachments = ctx.get("attachments");
	if (attachments === undefined) return undefined;
	const mediaType = sniffImageMediaType(data);
	if (mediaType === undefined) return undefined;
	try {
		if (Array.isArray(attachments.imageLimits?.mediaTypes) && !attachments.imageLimits.mediaTypes.includes(mediaType)) return undefined;
		const cap = Math.min(attachments.imageLimits?.maxImageBytes ?? Infinity, attachments.imageLimits?.maxMessageImageBytes ?? Infinity);
		if (data.byteLength > cap) return undefined;
	} catch {
		return undefined;
	}
	// §2: a multi-draw run probes the model route once per call and passes the answer down,
	// instead of asking `llm.resolveModelInfo` once per image.
	if (!(capableHint ?? (await isImageCapableRoute(ctx, exec)))) return undefined;
	try {
		return await attachments.saveImage({ data, mediaType, name });
	} catch {
		return undefined;
	}
}

/* ------------------------------------------------------------------ */
/* 0.7.1 需求⑤：超上限图像的只读预览（docs/0.7.1-design.md §3.3(a)/§3.4）  */
/* ------------------------------------------------------------------ */
/* 宿主的 read_image 在 fs 读字节那一层就按 min(maxImageBytes, maxMessageImageBytes) 封顶
   （dsh-tool-fs: `const byteCap = Math.min(...); readBytes(target, signal, byteCap)`），
   解码后的自动缩图发生在这道闸门【之后】——所以一张 21 MB 的产物模型根本读不到，
   只会自己缩一张塞进工作区（用户看到的「缩图产物落进右侧托盘」）。插件因此在产物落盘后
   主动用 ComfyUI 自己缩一张写进 PREVIEW_ROOT（tmp/sessions 的兄弟目录，不进托盘），
   把路径写进回执。任一环节失败都保留原图路径 + 一行明确提示，绝不假装预览存在。 */

/** 预览的目标像素预算（≈2000×1000）：宿主把解码后的图归一到 4MP，2MP 足够看清内容，
    字节又稳稳落在上限下。 */
export const PREVIEW_MAX_PIXELS = 2_000_000;

/** 预览整条链路（上传→排队→缩图→取字节→写盘）的等待上限。 */
export const PREVIEW_TIMEOUT_MS = 15_000;
export const PREVIEW_POLL_INTERVAL_MS = 400;

/** 只有图像类产物在 read_image 的射程里；video / tts 不做预览。 */
export const PREVIEW_IMAGE_KINDS = new Set(["image", "edit", "outpaint"]);

/** ImageScale 的 width/height 是 INT，节点自己标到 16384；越界的请求会被 ComfyUI 拒掉。 */
export const PREVIEW_MAX_SIDE = 16_384;

/** 宿主给 read_image 的真实字节上限；拿不到服务/字段就当无限（= 不触发预览）。
    刻意不在这里写死任何具体字节数：那两个值是宿主可配的，只有宿主 attachment 包的 zod 默认里才有数字。 */
export function imagePreviewCap(attachments) {
	const limits = attachments?.imageLimits;
	if (limits === undefined || limits === null) return Number.POSITIVE_INFINITY;
	const finite = (value) => {
		const n = Number(value);
		return Number.isFinite(n) && n > 0 ? n : Number.POSITIVE_INFINITY;
	};
	return Math.min(finite(limits.maxImageBytes), finite(limits.maxMessageImageBytes));
}

/** 要不要为这张产物做预览：图像类 kind + 真的拿得到上限 + 字节确实超上限。
    注意「不超限就不触发」是需求⑤的第一条：正常尺寸的产物一个字节都不该多走。 */
export function shouldBuildImagePreview({ kind, byteLength, cap } = {}) {
	if (!PREVIEW_IMAGE_KINDS.has(kind)) return false;
	if (!Number.isFinite(cap)) return false;
	const size = Number(byteLength);
	return Number.isFinite(size) && size > cap;
}

/** 等比缩到 maxPixels 以内，且两边都不超节点上限；宽高拿不到时退成正方图（不猜比例）。 */
export function previewTargetSize(width, height, maxPixels = PREVIEW_MAX_PIXELS, maxSide = PREVIEW_MAX_SIDE) {
	const w = Number(width);
	const h = Number(height);
	if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
		const side = Math.max(1, Math.min(maxSide, Math.round(Math.sqrt(maxPixels))));
		return { width: side, height: side, scaled: false };
	}
	const scale = Math.min(1, Math.sqrt(maxPixels / (w * h)), maxSide / w, maxSide / h);
	return {
		width: Math.max(1, Math.min(maxSide, Math.round(w * scale))),
		height: Math.max(1, Math.min(maxSide, Math.round(h * scale))),
		scaled: scale < 1,
	};
}

/** 三节点缩图图。探针结论（ComfyUI 0.40，t6 任务 output 有完整 /object_info 回读）：
    core SaveImage 没有 `subfolder` 入参，但 filename_prefix 里的【斜杠】就会把文件落进
    output/<子目录>/，history 与 /view 也照那个 subfolder 报；ImageScale 的入参名是
    image / upscale_method / width / height / crop。所以不需要 ImageScaleBy 之类的退路。 */
export function previewGraph({ imageName, width, height, prefix } = {}) {
	return {
		"1": { class_type: "LoadImage", inputs: { image: String(imageName ?? "") } },
		"2": {
			class_type: "ImageScale",
			inputs: {
				image: ["1", 0],
				upscale_method: "lanczos",
				width: Math.max(1, Math.round(Number(width) || 1)),
				height: Math.max(1, Math.round(Number(height) || 1)),
				crop: "disabled",
			},
		},
		"3": { class_type: "SaveImage", inputs: { images: ["2", 0], filename_prefix: String(prefix ?? "") } },
	};
}

/** 回执里的 MB 文本：一位小数够读，不装精。 */
export function previewMbText(byteLength) {
	const n = Number(byteLength);
	return Number.isFinite(n) ? (n / (1024 * 1024)).toFixed(1) : "?";
}

/** 成功行：原图超限的事实 + 预览图绝对路径（模型下一步 read_image 只看这一行就够）。 */
export function imagePreviewOkNote({ savedPath, previewPath, bytes, cap, previewBytes, width, height } = {}) {
	return `原图 ${previewMbText(bytes)} MB 超过宿主 read_image 上限（maxImageBytes=${Math.round(Number(cap))} 字节）：`
		+ `插件已用 ComfyUI 缩出一张只读预览 ${previewPath}（${Math.round(Number(width))}×${Math.round(Number(height))}，${previewMbText(previewBytes)} MB），`
		+ `要看图就 read_image 这个预览路径；原图仍在 ${savedPath}，产物与交付不受影响（预览图不进托盘，插件载入时会清）。`;
}

/** 失败行：仍要把原图路径、上限和一个可行动作写清楚，不能只留一句「预览失败」。 */
export function imagePreviewFailNote({ savedPath, bytes, cap, reason } = {}) {
	return `原图 ${previewMbText(bytes)} MB 超过宿主 read_image 上限（maxImageBytes=${Math.round(Number(cap))} 字节），`
		+ `但预览图没生成（${reason}）。原图仍在 ${savedPath}，这张读不了：要看内容请把副本缩到上限以下再 read_image，`
		+ `并且别把副本写进会话目录或资产托盘。`;
}

/**
 * 预览链路的等待窗：一个自己的 AbortController，超时和上层取消都转成 abort，
 * 这样任何一个环节卡住都会在 PREVIEW_TIMEOUT_MS 内变成一行降级提示，而不是吊住整次生成。
 */
function startPreviewWindow(parentSignal, timeoutMs) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new Error(`预览窗口 ${timeoutMs}ms 到点`)), Math.max(1, Math.round(Number(timeoutMs) || 1)));
	const onParentAbort = () => controller.abort(parentSignal?.reason ?? new Error("aborted"));
	if (parentSignal && typeof parentSignal.addEventListener === "function") {
		if (parentSignal.aborted === true) controller.abort(parentSignal.reason);
		else parentSignal.addEventListener("abort", onParentAbort, { once: true });
	}
	return {
		signal: controller.signal,
		timedOut: () => controller.signal.aborted === true && parentSignal?.aborted !== true,
		close: () => {
			clearTimeout(timer);
			if (parentSignal && typeof parentSignal.removeEventListener === "function") parentSignal.removeEventListener("abort", onParentAbort);
		},
	};
}

/**
 * 轻量轮询 /history/<id>：预览只有一张三节点的图，不值得把 trackPrompt 那套 WS + bus 进度链拉起来
 * （那条链要 jobId 与 panel 订阅）。拿到 history 条目就算完；到点没有就抛「窗口到点」。
 * sleep / now / fetchImpl 可注入，测试能在毫秒级把超时分支跑出来。
 */
export async function pollPreviewHistory(baseUrl, promptId, options = {}) {
	const { signal, timeoutMs = PREVIEW_TIMEOUT_MS, intervalMs = PREVIEW_POLL_INTERVAL_MS } = options;
	const sleep = options.sleep ?? ((ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)));
	const now = options.now ?? (() => Date.now());
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	const deadline = now() + Math.max(1, Math.round(Number(timeoutMs) || 1));
	for (;;) {
		if (signal?.aborted === true) throw new Error(signal.reason instanceof Error ? signal.reason.message : "aborted");
		let response;
		try {
			response = await fetchImpl(`${trimBase(baseUrl)}/history/${encodeURIComponent(promptId)}`, { signal });
		} catch (cause) {
			throw new Error(`ComfyUI /history 读取失败（${cause instanceof Error ? cause.message : cause}）`);
		}
		if (response?.ok === true) {
			let body = null;
			try {
				body = await response.json();
			} catch {
				body = null;
			}
			const entry = body?.[promptId];
			if (entry && typeof entry === "object") {
				if (String(entry?.status?.status_str ?? "").toLowerCase() === "error") {
					throw new Error("ComfyUI 执行预览图时失败（见 ComfyUI 日志）");
				}
				if (entry.outputs && typeof entry.outputs === "object") return entry;
			}
		} else if (response && response.status >= 400 && response.status < 500) {
			throw new Error(`ComfyUI /history 拒绝（${response.status}）`);
		}
		if (now() >= deadline) throw new Error(`预览窗口 ${Math.max(1, Math.round(Number(timeoutMs) || 1))}ms 到点（ComfyUI 没在期内出图）`);
		await sleep(Math.max(1, Math.round(Number(intervalMs) || 1)));
	}
}

/**
 * 一张超限产物换一张只读预览。返回值只描述成败，绝不抛：调用点在产物已经落盘之后，
 * 这里任何异常都不该让一次成功的生成变成失败。
 * @returns {{ ok: true, previewPath: string, previewBytes: number, width: number, height: number }
 *          | { ok: false, reason: string }}
 */
export async function makeImagePreview(options = {}) {
	const { baseUrl, clientId, exec, savedPath, kind } = options;
	const cap = Number(options.cap);
	const sourceBytes = Number(options.bytes);
	const previewRoot = options.previewRoot ?? PREVIEW_ROOT;
	const timeoutMs = options.timeoutMs ?? PREVIEW_TIMEOUT_MS;
	const dest = previewPathFor(sessionIdOf(exec), basename(String(savedPath ?? "")), previewRoot);
	const dims = readImageDimsHead(String(savedPath ?? ""));
	const target = previewTargetSize(dims?.width, dims?.height);
	const window = startPreviewWindow(options.signal, timeoutMs);
	/* 每一步之前先问一句「窗口还活着吗」。这不只是礼貌：Node 24 的 fetch 拿到一个【已经 abort】的
	   signal 时，multipart 上传（有请求体）会先照常发出去，等响应回来才发现流已经关掉，于是
	   在 fetch 的 reject 之外再抛一次 `ERR_INVALID_STATE: ReadableStream is already closed`——
	   那一发是不经 await 的，谁都接不住，整个宿主进程跟着崩。用户取消或窗口到点之后，
	   一个请求都不该再发出去。 */
	const stopped = () => {
		if (window.signal.aborted !== true) return null;
		const reason = window.signal.reason;
		return reason instanceof Error && reason.message !== "" ? reason.message : "预览窗口已停止";
	};
	try {
		const stem = basename(String(savedPath ?? ""), extname(String(savedPath ?? "")));
		let stop = stopped();
		if (stop !== null) throw new Error(stop);
		const uploaded = await uploadImage(baseUrl, String(savedPath ?? ""), window.signal, "preview source");
		stop = stopped();
		if (stop !== null) throw new Error(stop);
		const promptId = await submitPrompt(
			baseUrl,
			previewGraph({ imageName: uploaded.name, width: target.width, height: target.height, prefix: `${PREVIEW_SUBDIR}/${stem}-preview` }),
			clientId,
			window.signal,
			[uploaded.name],
		);
		stop = stopped();
		if (stop !== null) throw new Error(stop);
		const history = await pollPreviewHistory(baseUrl, promptId, {
			signal: window.signal,
			timeoutMs,
			intervalMs: options.intervalMs ?? PREVIEW_POLL_INTERVAL_MS,
			...(options.sleep === undefined ? {} : { sleep: options.sleep }),
			...(options.now === undefined ? {} : { now: options.now }),
			...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
		});
		const outputs = collectOutputs(history, { want: ["images"] });
		const item = outputs.images[0];
		if (item === undefined) throw new Error(kind === undefined ? "预览图没有产出" : "预览图没有产出（ComfyUI history 里没有 images 通道）");
		stop = stopped();
		if (stop !== null) throw new Error(stop);
		const data = await downloadView(baseUrl, item, window.signal);
		stop = stopped();
		if (stop !== null) throw new Error(stop);
		await mkdir(dirname(dest), { recursive: true });
		await writeFile(dest, data);
		return { ok: true, previewPath: dest, previewBytes: data.byteLength, width: target.width, height: target.height };
	} catch (cause) {
		const reason = window.timedOut()
			? `预览窗口 ${Math.max(1, Math.round(Number(timeoutMs) || 1))}ms 到点`
			: cause instanceof Error ? cause.message : String(cause);
		return { ok: false, reason };
	} finally {
		window.close();
	}
}

/* ------------------------------------------------------------------ */
/* 0.8.0 需求①：超大图像产物的「可拖显示副本」（docs/0.8.0-thumb-design.md §4） */
/* ------------------------------------------------------------------ */
/* 证据链（docs/0.7.8-todo-synthetic-file-drop.md + HANDOFF 0.7.2/0.7.3 段）：Chromium 原生拖动带进
   DataTransfer 的正是 <img> 的 src 指向的那份字节；宿主 composer 只按三道闸门收图 ——
   maxImageBytes（字节）/ maxImagePixels（解码后像素）/ maxImageDimension（单边像素）。
   0.7.2「一次拖动进来两个文件、其中一个是 21 MB 原图」就是这条机制的直接实证：当时 src 就是原图。
   0.8.0 因此让托盘 / 画廊 / 灯箱的 src 指向一份【同时过三道闸门】的 PNG 副本：原图一字节不动，
   副本住在原图所在目录的兄弟 thumb/ 里（不进托盘、随 tmp 清扫走）。任一环节失败都只是
   「没有徽标 + src 回退原图」，绝不把一次成功的生成变成失败。 */

/** 副本的长边目标（契约①）：2048 长边够用户在托盘里看清内容，也远在宿主归一化之前。 */
export const THUMB_MAX_SIDE = 2_048;

/** 副本的像素预算：与只读预览同一档（2MP），离 64e6 的像素闸门有两个数量级的余量。 */
export const THUMB_MAX_PIXELS = 2_000_000;

/** 副本自己也得被宿主收下：达到这个字节数就降一档重缩。贴着 20 MiB 赌是 0.7.2 的翻车姿势。 */
export const THUMB_RETRY_BYTES = 15 * 1024 * 1024;

/** 降档阶梯（契约①）：第一档几乎总是唯一一档，一次 mini-run ≈3.75 s。 */
export const THUMB_SIDE_LADDER = Object.freeze([2_048, 1_600, 1_280]);

/** ComfyUI output/ 下给副本用的前缀目录；那份远端副本【不清理】（t1 doc §5 R11），与 preview 同一事实。 */
export const THUMB_SUBDIR = "dsh-comfyui-thumb";

/** 一档 mini-run 的等待窗口。阶梯上每档各开一个窗，所以最坏是三窗，而不是一窗卡到底。 */
export const THUMB_TIMEOUT_MS = 15_000;

/**
 * 宿主三闸门的读数（与 imagePreviewCap 同源：ctx.get("attachments").imageLimits）。
 * 拿不到的字段一律 null —— 调用方由此知道「这道闸门判不了」，而不是当成 0 或当成通过。
 */
export function imageGateLimits(attachments) {
	const limits = attachments?.imageLimits;
	const positive = (value) => {
		const n = Number(value);
		return Number.isFinite(n) && n > 0 ? n : null;
	};
	const mediaTypes = Array.isArray(limits?.mediaTypes) ? limits.mediaTypes.filter((item) => typeof item === "string") : [];
	return {
		maxImageBytes: positive(limits?.maxImageBytes),
		maxImagePixels: positive(limits?.maxImagePixels),
		maxImageDimension: positive(limits?.maxImageDimension),
		mediaTypes,
	};
}

/** 副本钉死是 PNG，所以 PNG 必须在宿主的收图类型表里；表拿不到（空）就当允许，与 trySaveImageAttachment 的宽容侧一致。 */
export function thumbPngAllowed(attachments) {
	const types = imageGateLimits(attachments).mediaTypes;
	if (types.length === 0) return true;
	return types.includes("image/png");
}

/**
 * 要不要为这张产物生成副本 —— 契约⑥（队长裁决 J2）：只有【超过宿主任一闸门】才生成，
 * 6 MP / 4 MB 这种「拖原图本来就能过闸门」的产物一个字节都不许多走。
 * 三闸门读数全拿不到 ⇒ 不生成（J4 的退路：这时四处 src 回退原图、不显徽标，客户端的 canvas 预缩兜底）。
 * 宽高读不到时只用字节闸门判（像素 / 单边两道判不了，不猜）。
 */
export function shouldBuildImageThumb({ filePath, kind, byteLength, width, height, limits, pngAllowed = true } = {}) {
	if (!PREVIEW_IMAGE_KINDS.has(kind)) return false;
	if (extname(String(filePath ?? "")).toLowerCase() === ".gif") return false;
	if (pngAllowed === false) return false;
	if (limits === null || limits === undefined) return false;
	const size = Number(byteLength);
	if (limits.maxImageBytes !== null && Number.isFinite(size) && size > limits.maxImageBytes) return true;
	const w = Number(width);
	const h = Number(height);
	if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
		if (limits.maxImagePixels !== null && w * h > limits.maxImagePixels) return true;
		if (limits.maxImageDimension !== null && Math.max(w, h) > limits.maxImageDimension) return true;
	}
	return false;
}

/** 失败行：原图路径 + 为什么没副本 + 用户能做什么。成功不需要说话（徽标和列表行自己会讲）。 */
export function imageThumbFailNote({ savedPath, reason, tries } = {}) {
	const tried = Number(tries);
	return `原图 ${savedPath} 超过宿主收图闸门，但可拖副本没生成（${reason}${Number.isFinite(tried) && tried > 0 ? `，已试 ${tried} 档` : ""}）：`
		+ "托盘与画廊这张仍显示原图，拖进输入框会被宿主拒收；请在资产行里让插件补一份副本，或用「复制缩略图」。";
}

/**
 * 一张超限产物换一份可拖显示副本。返回值只描述成败，绝不抛 —— 调用点在产物已经落盘之后。
 * 阶梯：按 2048→1600→1280 逐档，副本字节达到 THUMB_RETRY_BYTES 就降下一档重缩；
 * 已经落过一份副本时即使降档失败也回 ok:true（那份仍在，只是没缩到理想大小）。
 * 落盘顺序钉死：临时名写字节 → 写 sidecar → rename。这样 final 名一出现，归属记录必然已经在，
 * 中途被 sweep 打断也只会留下一个 `.tmp`（孤儿回收会删它）。
 * @returns {{ ok: true, thumbPath: string, thumbBytes: number, width: number, height: number, side: number,
 *            tries: number, overRetryLine?: boolean, reason?: string }
 *          | { ok: false, reason: string, tries: number }}
 */
export async function makeImageThumb(options = {}) {
	const { baseUrl, clientId, savedPath } = options;
	const filePath = String(savedPath ?? "");
	const timeoutMs = options.timeoutMs ?? THUMB_TIMEOUT_MS;
	const sides = Array.isArray(options.sides) && options.sides.length > 0
		? options.sides.map((side) => Math.max(1, Math.round(Number(side) || 0))).filter((side) => side > 0)
		: [...THUMB_SIDE_LADDER];
	const dest = options.thumbPath ?? thumbPathFor(filePath);
	const stem = basename(filePath, extname(filePath));
	const dims = readImageDimsHead(filePath);
	const attempts = [];
	let lastReason = "没有可用的降档档位";
	let written = null;
	for (const side of sides) {
		const target = previewTargetSize(dims?.width, dims?.height, THUMB_MAX_PIXELS, side);
		const window = startPreviewWindow(options.signal, timeoutMs);
		/* 同 makeImagePreview：Node 24 的 fetch 拿到【已经 abort】的 signal 时，带请求体的 multipart
		   会先发出去再发现流已关，于是抛出没人接得住的 ERR_INVALID_STATE。窗口到点或上层取消之后，
		   一个请求都不该再发出去，所以每一步之前先问一次。 */
		const stopped = () => {
			if (window.signal.aborted !== true) return null;
			const reason = window.signal.reason;
			return reason instanceof Error && reason.message !== "" ? reason.message : "副本窗口已停止";
		};
		try {
			let stop = stopped();
			if (stop !== null) throw new Error(stop);
			const uploaded = await uploadImage(baseUrl, filePath, window.signal, "thumb source");
			stop = stopped();
			if (stop !== null) throw new Error(stop);
			const promptId = await submitPrompt(
				baseUrl,
				previewGraph({ imageName: uploaded.name, width: target.width, height: target.height, prefix: `${THUMB_SUBDIR}/${stem}-thumb` }),
				clientId,
				window.signal,
				[uploaded.name],
			);
			stop = stopped();
			if (stop !== null) throw new Error(stop);
			const history = await pollPreviewHistory(baseUrl, promptId, {
				signal: window.signal,
				timeoutMs,
				intervalMs: options.intervalMs ?? PREVIEW_POLL_INTERVAL_MS,
				...(options.sleep === undefined ? {} : { sleep: options.sleep }),
				...(options.now === undefined ? {} : { now: options.now }),
				...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
			});
			const outputs = collectOutputs(history, { want: ["images"] });
			const item = outputs.images[0];
			if (item === undefined) throw new Error("副本图没有产出（ComfyUI history 里没有 images 通道）");
			stop = stopped();
			if (stop !== null) throw new Error(stop);
			const data = await downloadView(baseUrl, item, window.signal);
			stop = stopped();
			if (stop !== null) throw new Error(stop);
			await mkdir(dirname(dest), { recursive: true });
			const temp = `${dest}.tmp`;
			await writeFile(temp, data);
			await writeFile(
				thumbSidecarFor(dest),
				`${JSON.stringify(thumbMetaPayload({ filePath, thumbPath: dest, bytes: data.byteLength, width: target.width, height: target.height, side }), null, 2)}\n`,
			);
			await rename(temp, dest);
			attempts.push({ side, bytes: data.byteLength });
			written = { thumbPath: dest, thumbBytes: data.byteLength, width: target.width, height: target.height, side };
			if (data.byteLength < THUMB_RETRY_BYTES) return { ok: true, ...written, tries: attempts.length };
			lastReason = `副本 ${previewMbText(data.byteLength)} MB 达到降档线`;
		} catch (cause) {
			lastReason = window.timedOut()
				? `副本窗口 ${Math.max(1, Math.round(Number(timeoutMs) || 1))}ms 到点`
				: cause instanceof Error ? cause.message : String(cause);
			attempts.push({ side, error: lastReason });
			if (options.signal?.aborted === true) break;
		} finally {
			window.close();
		}
	}
	if (written !== null) return { ok: true, ...written, tries: attempts.length, overRetryLine: true, reason: lastReason };
	return { ok: false, reason: lastReason, tries: attempts.length };
}

/**
 * 懒生成入口（契约⑤的 POST /comfyui/assets/thumb-build 走这里）：给一张【已存在】的原图，按需补副本。
 * 幂等：已有可用副本就直接回它，不重跑 mini-run；未超限不生成（reason:"within-limits"），
 * 因为契约⑥/J2 只要求「超闸门的那些」有副本，其余原图本来就能拖。
 */
export async function buildImageThumbForFile(options = {}) {
	const filePath = String(options.filePath ?? "");
	const attachments = options.attachments ?? options.ctx?.get?.("attachments");
	const limits = options.limits ?? imageGateLimits(attachments);
	if (filePath === "" || !existsSync(filePath)) return { ok: false, reason: "原图不存在" };
	const existing = thumbForOrigin(filePath);
	if (existing !== null) {
		return { ok: true, displayPath: existing.path, reused: true, displayBytes: existing.bytes, width: existing.meta?.width ?? null, height: existing.meta?.height ?? null };
	}
	let byteLength = Number.NaN;
	try {
		byteLength = (await stat(filePath)).size;
	} catch {
		return { ok: false, reason: "原图读不到" };
	}
	const kind = ASSET_KIND_BY_EXT.get(extname(filePath).toLowerCase()) ?? "image";
	const dims = readImageDimsHead(filePath);
	if (!shouldBuildImageThumb({
		filePath,
		kind,
		byteLength,
		width: dims?.width,
		height: dims?.height,
		limits,
		pngAllowed: options.pngAllowed ?? thumbPngAllowed(attachments),
	})) return { ok: false, reason: "within-limits" };
	const built = await makeImageThumb({
		baseUrl: options.baseUrl,
		clientId: options.clientId ?? randomUUID(),
		savedPath: filePath,
		signal: options.signal,
		...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
		...(options.sides === undefined ? {} : { sides: options.sides }),
		...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
		...(options.sleep === undefined ? {} : { sleep: options.sleep }),
		...(options.now === undefined ? {} : { now: options.now }),
		...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
	});
	if (built.ok !== true) return { ok: false, reason: built.reason, tries: built.tries };
	return { ok: true, displayPath: built.thumbPath, displayBytes: built.thumbBytes, width: built.width, height: built.height, side: built.side, tries: built.tries, ...(built.overRetryLine === true ? { overRetryLine: true, note: built.reason } : {}) };
}

/* ------------------------------------------------------------------ */
/* the shared run pipeline                                             */
/* ------------------------------------------------------------------ */


/**
 * index.js 的 seam 工厂（契约⑤的 POST /comfyui/assets/thumb-build 的实底）：把「给一张已存在的
 * 原图补副本」接成资产路由能调的 `(originAbs) => Promise<verdict>`。
 * 连接在这里按【真实生成同一套规则】解析（settings.json 覆盖优先、profile config 兜底，就是
 * runComfyUI 那句 resolveBaseUrl），所以懒生成和真实生成指的是同一个 ComfyUI —— 不存在第二份
 * 配置读取逻辑可以漂移。clientId 每条一个随机，跟每次 run 一样：mini-run 的 ws 只跟一条 prompt。
 */
export function createThumbBuilder({ ctx, config, logger } = {}) {
	return async (filePath, overrides = {}) => {
		const built = await buildImageThumbForFile({
			filePath,
			ctx,
			baseUrl: settingsOf().resolveBaseUrl(config?.baseUrl),
			clientId: randomUUID(),
			...overrides,
		});
		if (built.ok !== true && logger && typeof logger.warn === "function") {
			logger.warn(`dsh-comfyui: 懒生成可拖副本失败 ${filePath}: ${built.reason ?? "unknown"}`);
		}
		return built;
	};
}

export function sessionCwdOf(exec) {
	return exec.agent?.session?.header?.cwd ?? process.cwd();
}


/** §2: an explicit `count` argument wins; then the entry's own override (0.6.0 需求⑦: only when the
 *   entry opted in with `settings.perWorkflow` AND its kind can take a draw count — video never does);
 *   then settings override → profile config. Precedence lives in effectiveEntrySettings, the same
 *   resolver storeRow / comfy_inspect / the catalogue read, so the number the panel shows and the
 *   number the run takes are computed by one rule set.
 *
 * @param {object} config
 * @param {string} kind
 * @param {unknown} explicit the tool's own `count` argument
 * @param {{settings?: object|null, kind?: string}|null} [entry] the resolved store entry
 */
export function resolveDrawCount(config, kind, explicit, entry = null) {
	/* 0.9.9 需求②：高清放大这一类【根本没有抽数这个旋钮】，所以这一条要挡在最前面 —— 上面那条 explicit
	   分支对 inpaint 是留着的口子（卡片 body 的 count，队长裁定 m00442），但 comfy_upscale 没有 count 参数、
	   面板没有那一格、条目级 count 在 lib/settings.js 就被拒， upscale 的 explicit 只可能来自伪造的卡片 body
	   或重放数据 ⇒ 认它就等于凭空多出一个旋钮。放在 explicit 之前是刻意的，别当 bug 挪下去。 */
	if (kind === "upscale") return UPSCALE_DRAW_COUNT;
	if (explicit !== undefined) {
		const value = Number(explicit);
		if (!Number.isInteger(value) || value < COUNT_MIN || value > COUNT_MAX) {
			throw new Error(`count must be an integer ${COUNT_MIN}–${COUNT_MAX} (got ${JSON.stringify(explicit)})`);
		}
		return value;
	}
	/* comfy_video never draws multiple takes: one render is minutes of GPU, and the two-pass
	   flow (SPEC §3–§5) keys its hand-off metadata off a single one-pass video per call. That rule
	   outranks a per-entry count: an entry cannot opt into re-drawing a video, and the panel's own
	   checkbox is disabled for the kind for exactly this reason. */
	if (kind === "video") return VIDEO_DRAW_COUNT;
	const entryCount = entry !== null && kindTakesEntryCount(kind)
		? effectiveEntrySettings(settingsOf(), config, entry).count
		: null;
	switch (kind) {
		case "image":
			return entryCount ?? settingsOf().resolveImageCount(config.imageCount);
		case "edit":
			return entryCount ?? settingsOf().resolveEditCount(config.editCount);
		case "outpaint":
			return entryCount ?? settingsOf().resolveOutpaintCount(config.outpaintCount);
		/* 0.9.7 反馈⑤：局部重绘**不再吃面板的 edit 重抽梯子**。0.9.6 需求② 把它接在 edit 那一格，
		   于是用户按下一次「局部重绘」，ComfyUI 控制台收到的却是 editCount 发 /prompt（现网 settings.json
		   editCount=2 ⇒ 同一份源图、两个 seed、两张产物：tmp/session-5bcbbebf…/inpaint/ 下两个
		   ComfyUI_temp_*_00001_.png），用户读成「插件自己多调了一次」。局部重绘的作业形状是
		   「这一张图的这一块区域」，一次提交就该出一张：面板没有 inpaint 专属张数、条目级 count 也不放行
		   （lib/settings.js 的 kindTakesEntryCount 不含 inpaint，captain 裁定 2），所以缺省恒为
		   INPAINT_DRAW_COUNT。上面那条 explicit 分支仍然优先 —— 卡片 body 的 count
		   （lib/routes/inpaint.js:123，形状校在 lib/inpaint.js 的 validateInpaintRunBody 1~4）与
		   comfy_inpaint 的 count 参数都是「用户明说才生效」的口子，本轮不拆（队长裁定 m00442）。
		   entryCount 这一格对 inpaint 本来就恒为 null，现在连读都不读了。 */
		case "inpaint":
			return INPAINT_DRAW_COUNT;
		/* 0.9.9 需求②：高清放大这一类【不设抽数】。一张图的高清修复没有「多抽几张挑一张」的产品语义
		   （需求原话：该分类不设抽数选项），comfy_upscale 也没有 count 参数、面板那一格不渲染张数控件、
		   lib/settings.js 的 kindTakesEntryCount 不含 upscale ⇒ 条目级也拦在门外。跟 inpaint 同一处理：
		   缺省恒为 UPSCALE_DRAW_COUNT，连 entryCount 都不读。 */
		case "upscale":
			return UPSCALE_DRAW_COUNT;
		/* tts keeps its own path: a tts entry can never carry a settings override (lib/settings.js
		   refuses one at the door), and its clips come from the panel's 重抽 matrix, not this resolver. */
		default:
			return settingsOf().resolveTtsCount(config.ttsCount);
	}
}

/** 0.9.7 反馈⑤（真机 2026-12-18）：局部重绘一次提交的缺省张数。命名成常量而不是就地写 1，是为了让
    index.js 的参数描述与 tests/verify-0.9.6-inpaint-server.mjs 指向同一处口径（测试直接断这个值）。
    显式 count 压过它（resolveDrawCount 的 explicit 分支），面板的 editCount 与条目级 count 都压不动它。 */
export const INPAINT_DRAW_COUNT = 1;

/** 0.9.9 需求②：高清放大一次提交的缺省张数，同样命名成常量而不是就地写 1（同一处口径：参数文案 + 测试）。
    与 inpaint 不同的是这一类连显式 count 的口子都不开 —— comfy_upscale 没有 count 参数，面板没有那一格，
    条目级 settings.count 在 lib/settings.js 就被拒 ⇒ 这一类恒出一张。 */
export const UPSCALE_DRAW_COUNT = 1;

/** ComfyUI's INT inputs top out at 2³¹−1, so a seed ladder wraps inside that range instead of
    overflowing into a value the node clamps on its own. */
export const SEED_INT_MAX = 2_147_483_647;

/** The seed of one attempt when a run pins a base: base + offset, wrapped to the INT range. Exported
    for the unit test — the whole point of the ladder is that two rerolls of the same TTS text never
    land on the same seed. */
export function shiftSeed(seed, offset) {
	const base = Math.trunc(Number(seed));
	const delta = Math.trunc(Number(offset));
	if (!Number.isFinite(base) || !Number.isFinite(delta)) return seed;
	return (((base + delta) % SEED_INT_MAX) + SEED_INT_MAX) % SEED_INT_MAX;
}

/* ------------------------------------------------------------------ */
/* SPEC-video-twopass.md §3–§5: two-pass video plumbing                */
/* ------------------------------------------------------------------ */

/* Which node output each artifact kind is downloaded from, when the run records an
   artifact into the sidecar (SPEC §3: `<stem>.latent` / `<stem>.mp4`). `videos` is the
   VHS_VideoCombine channel (history key `gifs`), `images` the SaveVideo channel. */
const ARTIFACT_KIND_BY_ITEM_KIND = { latents: "latent", images: "video", videos: "video", audios: "audio" };

/**
 * The one sidecar naming rule for every artifact kind: `<stem>.json` in the artifact's own
 * directory, whatever the artifact's extension is (SPEC §3 names it after the video stem; t1
 * seed 留档 extends the same rule to images and audio, so `<stem>.png` and `<stem>.json` pair up).
 */
export function artifactSidecarPath(artifactPath) {
	const trimmed = String(artifactPath ?? "").trim();
	if (!trimmed) return "";
	return `${trimmed.slice(0, trimmed.length - (extname(trimmed).length || 0))}.json`;
}

/** SPEC §3: the per-run metadata sidecar that turns a preview into a resumable job. */
export function videoSidecarPath(videoPath) {
	return artifactSidecarPath(videoPath);
}

/**
 * SPEC §4: where the one-pass sidecar of `fromVideo` lives.
 *   an absolute path or a session-relative `tmp/<sid>/video/<x>` → that file's neighbourhood;
 *   a bare stem / bare name → the session's own `tmp/<sessionId>/video/`.
 * No hit is not an error here — the caller raises the SPEC's missing-metadata text.
 */
export async function locateVideoSidecar(fromVideo, exec) {
	const raw = String(fromVideo ?? "").trim();
	if (!raw) return "";
	const sessionRoot = join(TMP_ROOT, sessionIdOf(exec));
	const candidates = [];
	if (isAbsolute(raw) || raw.startsWith(".") || raw.includes("/") || raw.includes("\\")) {
		const abs = resolve(raw);
		candidates.push(videoSidecarPath(abs));
		// §8a naming (`dsh-comfyui/video/<stem>.mp4`) keeps only the basename on the ComfyUI
		// side, so the same stem filed under this session's video dir is the same artifact.
		candidates.push(join(sessionRoot, "video", basename(abs)));
	}
	candidates.push(join(sessionRoot, "video", raw));
	for (const candidate of candidates) {
		for (const probe of [candidate, `${candidate}.json`]) {
			if (!existsSync(probe)) continue;
			// a stray .json next to a video is not a sidecar: only a parseable one counts
			let parseable = true;
			try {
				JSON.parse(await readFile(probe, "utf8"));
			} catch {
				parseable = false;
			}
			if (parseable) return probe;
		}
	}
	return "";
}

/** SPEC §4: `stage2: true` with no `fromVideo` = the most recent stage-1 video of this session. */
async function mostRecentStage1Sidecar(exec, excludePaths = []) {
	const dir = join(TMP_ROOT, sessionIdOf(exec), "video");
	let entries = [];
	try {
		entries = await readdir(dir);
	} catch {
		return "";
	}
	const skip = new Set(excludePaths.map((p) => resolve(String(p))));
	const found = [];
	for (const name of entries) {
		if (!name.endsWith(".json")) continue;
		const abs = join(dir, name);
		let sidecar;
		try {
			sidecar = JSON.parse(await readFile(abs, "utf8"));
		} catch {
			continue;
		}
		if (String(sidecar?.stage ?? "1") !== "1") continue;
		if (skip.has(resolve(String(sidecar?.videoFile ?? "")))) continue;
		let mtime = 0;
		try {
			mtime = (await stat(abs)).mtimeMs;
		} catch {
			/* keep 0: still a valid candidate, just ordered last */
		}
		found.push({ abs, mtime });
	}
	/* 1.0.0 t15：同一 mtime tick 的两份候选（两份一采产物挨着生成）以前退化成 readdir 的名字序，
	   「挑新的那份」就有平台相关的运气。相等按路径升序，语义不变。 */
	found.sort((a, b) => b.mtime - a.mtime || (a.abs < b.abs ? -1 : a.abs > b.abs ? 1 : 0));
	return found.length ? found[0].abs : "";
}

/**
 * SPEC §4 stage-2 plan. Resolves the one-pass metadata for `fromVideo` and merges the one-pass
 * parameters into the caller's: this is what makes the second pass see the *same* noise seed
 * (`params.seed` → the seed binding → #256 `RandomNoise.noise_seed`) and the same duration, so
 * everything the second pass shares with stage 1 is bit-identical.
 * Every error message below is SPEC §4 verbatim.
 */
export async function planStageTwoRun(state, fromVideo, exec) {
	const { entry, kind } = state;
	/* SPEC §4 lets `stage2:true` fall back to the session's newest one-pass video; if the session has
	   none, the SPEC §4 "missing metadata" text would read `找不到一采元数据（.json）…`. Not the case the
	   spec was written for, so it gets its own message (deviation, reported): naming the session is what
	   actually helps the caller — usually they meant a different session id, or never ran stage 1. */
	if (!String(fromVideo ?? "").trim()) {
		throw new Error(`会话 ${sessionIdOf(exec)} 里还没有一采元数据，无法推进二采；请先用 comfy_video 生成一采预览，或给 fromVideo 指到那一支视频`);
	}
	const sidecarPath = await locateVideoSidecar(fromVideo, exec);
	if (!sidecarPath) {
		// SPEC §3: the sidecar is named after the video stem, so the message drops any
		// extension the caller passed (a .mp4 path must read as "<stem>.json", not "<stem>.mp4.json").
		const stem = basename(String(fromVideo || "").trim()).replace(/\.[^./\\]+$/, "");
		throw new Error(`找不到一采元数据（${stem}.json），无法复现一采噪波；请重新生成`);
	}
	const sidecar = JSON.parse(await readFile(sidecarPath, "utf8"));
	if (String(sidecar?.stage ?? "1") === "2") {
		throw new Error("该视频已是二采结果");
	}
	if (sidecar.workflow && sidecar.workflow !== entry.name) {
		throw new Error(
			`该视频的一采元数据属于工作流「${sidecar.workflow}」，与当前选用的「${entry.name}」不同；请对同一工作流推进二采`,
		);
	}
	/* the sidecar keeps stem-relative names (they survive the tmp → sessions promotion), but the
	   caller of stage 2 gets a path it can hand straight back to `fromVideo` */
	const sourceVideoFile = String(sidecar.videoFile ?? "").trim();
	const info = state.twoPassInfo ?? detectTwoPass(state.graph);
	state.twoPassInfo = info;
	/* 0.8.5 t12: a state that arrives without a probe-informed plan (tests, or a stage-2 run whose
	   two-pass-detect step predates the probe) re-plans suspect seams with the same per-process cache
	   — the stage-1 half of this very run already paid for the probe, so this answers from cache. */
	const fallbackPlan = latentChannelPlan(state.graph, info);
	const plan = state.latentPlan ?? (fallbackPlan.shapeGuard === true && state.baseUrl
		? latentChannelPlan(state.graph, info, { probe: await probeAvLatentCapsInState(state) })
		: fallbackPlan);
	state.latentPlan = plan;
	/* 0.8.1 需求1 回溯口径: an archive that names a readable pass-1 latent ALWAYS resumes from it. That
	   channel consults neither this call's seed nor which session made the preview — which is exactly
	   what 多次抽卡之后回溯任意一支旧一采 needs. Only a missing latent (an archive from before this
	   feature, or a pass-1 run that never reserved a channel) falls back to SPEC §4 path B (same noise,
	   whole graph), and the reason rides in the receipt instead of being left to infer. A latent that IS
	   on disk, filed under a channel the archive promised, but that this graph can no longer splice in,
	   is an error rather than a quiet downgrade: silently re-rendering pass 1 would charge the caller for
	   the very pass they were told they could skip. */
	const latentFiles = sidecarLatentFiles(sidecar);
	const latentReadable = (name) => name !== "" && existsSync(join(dirname(sidecarPath), basename(name)));
	const promised = sidecar.latentReserve === true;
	let channelMode = null;
	let latentFallback = null;
	if (latentFiles.video === "") {
		// No latent to load at all: an archive from before 0.8.1, or a pass-1 run that never reserved a
		// channel. Same-noise replay is the honest path, and 回溯 stays available.
		latentFallback = "该一采归档没有潜空间产物（latentFile 为空），本次按同一噪波重跑一采";
	} else if (!latentReadable(latentFiles.video) || (plan.mode === "av" && !latentReadable(latentFiles.audio))) {
		const gone = latentReadable(latentFiles.video) ? latentFiles.audio : latentFiles.video;
		latentFallback = `一采潜空间产物（${gone}）不在归档目录里，本次按同一噪波重跑一采`;
	} else if (plan.mode === "none") {
		if (promised) {
			/* The archive PROMISED a latent channel (latentReserve:true) and its `.latent` is still on disk,
			   yet this graph no longer has a seam the plugin can splice — typically the workflow was edited
			   after the preview was made. Advancing would then quietly re-render pass 1, which is exactly the
			   pass the caller asked to skip: name the reason and stop (acceptance 1b, no silent fallback). An
			   older archive that never promised a channel is no contradiction — it replays on the same noise. */
			throw new Error(`无法从潜空间推进二采：${plan.reason ?? "这个图没有可改接的潜空间切点"}；一采潜空间产物还留在归档目录，要从不重跑一采的角度推进，得先让工作流的潜空间切点能被插件改接`);
		}
		latentFallback = `该一采归档没有可改接的潜空间切点（${plan.reason ?? "这个图没有二采结构"}），本次按同一噪波重跑一采`;
	} else {
		// an authored SaveLatent/LoadLatent pair keeps 0.2.1's single-file semantics → the "plain" mode
		// label the sidecar contract promises the asset route, whatever graph produced it.
		channelMode = plan.mode === "authored" ? "plain" : plan.mode;
	}
	const seed = Number(sidecar?.seed);
	if (channelMode === null && !Number.isFinite(seed)) {
		// path B is the same-noise replay: without the seed there is nothing to replay.
		throw new Error(`找不到一采元数据（${basename(sidecarPath)}），无法复现一采噪波；请重新生成`);
	}
	state.stage2 = {
		sidecarPath,
		sidecar,
		seed: Number.isFinite(seed) ? seed : null,
		latentReserve: channelMode !== null,
		latentMode: channelMode,
		latentChannel: plan.mode,
		latentFallback,
		latentFiles,
		sourceVideoPath: sourceVideoFile ? join(dirname(sidecarPath), basename(sourceVideoFile)) : null,
	};

	const merged = { ...(sidecar.params && typeof sidecar.params === "object" ? sidecar.params : {}) };
	if (paramsAreUsable(state.params)) Object.assign(merged, state.params);
	/* the pass-2 chain still shares the noise / guider nodes with pass 1 (#256 RandomNoise feeds the
	   stage-2 sampler in minimax-h3-video), so the archived seed keeps binding even on the latent
	   channel; an archive without one simply leaves the caller's seed in place. */
	if (state.stage2.seed !== null) merged.seed = state.stage2.seed;
	state.params = merged;
	return state.stage2;
}

/** The pass-1 latent names an archive carries (0.8.1: an "av" archive names a second, audio half). */
function sidecarLatentFiles(sidecar) {
	return {
		video: String(sidecar?.latentFile ?? "").trim(),
		audio: String(sidecar?.latentAudioFile ?? "").trim(),
	};
}

/** True when a tool parameter map is usable for the binding pass (SPEC §4's leftover guard). */
function paramsAreUsable(params) {
	return !!params && typeof params === "object" && !Array.isArray(params);
}

/** 0.8.1 需求1b path A: file the pass-1 latent(s) as inputs and splice them into the seam the plan
 *  found, so pass 2 starts at the LoadLatent and the pass-1 sampler chain leaves the graph entirely
 *  (acceptance 1b-i: a mixed graph that both re-samples pass 1 and reads a latent is refused).
 *  The surgery itself is the pure half, in twopass.js; this half owns the uploads and the exact
 *  combo-value spelling ComfyUI expects. Throwing is deliberate here: arriving means the caller asked
 *  to advance FROM the latent, so a structure the plugin cannot splice must be named, never quietly
 *  turned into a second pass-1 render the user is charged for. */
export async function injectStage2Latent(state, baseUrl, exec, signal) {
	const stage2 = state.stage2 ?? {};
	const dir = dirname(stage2.sidecarPath);
	const files = stage2.latentFiles ?? sidecarLatentFiles(stage2.sidecar);
	const mode = stage2.latentMode ?? "plain";
	const upload = async (name) => {
		const latentPath = name ? join(dir, basename(name)) : "";
		if (!latentPath || !existsSync(latentPath)) {
			throw new Error(
				`一采潜空间产物（${name || "未记名"}）在推进二采时已不在归档目录里，无法从潜空间起跑；请重新生成一采预览（0.8.1 起插件会自动留下潜空间），或让它按同一噪波重跑一采`,
			);
		}
		const uploaded = await uploadImage(baseUrl, latentPath, signal, "latent");
		// LoadLatent's widget is a combo of INPUT names, spelled "name (subfolder)" when filed subfoldered.
		return `${uploaded.name}${uploaded.subfolder ? ` (${uploaded.subfolder})` : ""}`;
	};
	const videoLatent = await upload(files.video);
	const audioLatent = mode === "av" ? await upload(files.audio) : null;
	const built = applyStageTwoLatentGraph(state.graph, state.twoPassInfo, state.latentPlan, { videoLatent, audioLatent });
	state.graph = built.graph;
	state.stage2.injectedLoadLatentNodes = built.branch.loadNodes;
	state.stage2.latentWiredTo = built.branch.wiredTo;
	state.stage2.latentPruned = built.pruned;
	return built.branch.loadNodes;
}

/** §5's note appended to a stage-1 result: the preview is resumable, and re-drawing is not.
 *  0.8.1: the wording follows what the run ACTUALLY reserved — the plugin now files the pass-1 latent
 *  itself, so it says so (and never tells anyone to "re-run pass 1 first" for a channel that works). */
export function twoPassStageOneHint(info, videoFile, { workflow, duration, width, height, latentReserve, latentMode, latentReason }) {
	const size = width && height ? `${width}×${height}` : "尺寸见产物";
	const dur = Number.isFinite(Number(duration)) ? `${duration}s` : "时长见产物";
	const saved = latentReserve === undefined ? info?.latentReserve === true : latentReserve === true;
	const channel = saved
		? `插件已存下一采潜空间${latentMode === "av" ? "（音、画两路 .latent）" : ""}：推进二采直接从 latent 起跑，不会重跑一采。`
		: `这次没能预留潜空间（${latentReason ?? "该图没有二采结构"}）：推进二采会按同一噪波重跑一采。`;
	return [
		`该工作流为二采（两段式）。一采预览：${videoFile}（时长 ${dur}，${size}）。`,
		`如要推进二采：调用 comfy_video（workflow="${workflow}", fromVideo="${videoFile}"）。`,
		`注意：重新一采会生成新噪波，届时无法再对当前这支视频推进二采。${channel}`,
	].join("\n");
}

/** SPEC §4: stage 2 only counts the movie the stage-2 sampler chain actually produced. */
function stageTwoSinkNodes(graph, info) {
	const sinks = new Set();
	for (const samplerId of info.stage2Samplers ?? (info.stage2Sampler ? [info.stage2Sampler] : [])) {
		for (const [nodeId, node] of Object.entries(graph ?? {})) {
			for (const value of Object.values(node?.inputs ?? {})) {
				if (Array.isArray(value) && String(value[0]) === String(samplerId)) sinks.add(String(nodeId));
			}
		}
	}
	return sinks;
}

/** The two nodes a ComfyUI artifact link is built from (SPEC §4: the link needs both). */
function producerChain(graph, nodeId) {
	const chain = [];
	let current = String(nodeId);
	for (let hop = 0; hop < 40; hop += 1) {
		const inputs = graph?.[current]?.inputs;
		if (!inputs) break;
		const producer = Object.values(inputs).find((value) => Array.isArray(value));
		if (!producer) break;
		current = String(producer[0]);
		chain.push(current);
	}
	return chain;
}

/**
 * Does a landed artifact belong to the pass this run was asked to produce?
 *   stage 1: the graph was pruned down to the one-pass chain, so whatever it produced is stage 1;
 *   stage 2: the graph ran whole (SPEC §4 — both paths re-run the first pass as well), so only an
 *            artifact whose producer chain passes through a stage-2 sink node is the second-pass
 *            movie. The stage-1 preview and latent that come back along the way get no sidecar:
 *            SPEC §5 promises the second-pass artifact, and labelling those re-produced copies
 *            would advertise a 推进二采 of a preview that is not the one just made.
 */
function artifactBelongsToPass(graph, info, stage2Run, nodeId) {
	if (!info?.twoPass || !stage2Run) return true;
	const sinks = stageTwoSinkNodes(graph, info);
	if (sinks.has(String(nodeId))) return true;
	return producerChain(graph, nodeId).some((id) => sinks.has(id));
}

/** SPEC §3 width/height: the graph's own ResolutionSelector scalars (no such node → null). */
function selectorDimensions(graph) {
	for (const node of Object.values(graph ?? {})) {
		if (node?.class_type !== "ResolutionSelector") continue;
		const inputs = node.inputs ?? {};
		const aspect = aspectRatio(inputs.aspect_ratio);
		const mp = Number(inputs.megapixels);
		const multiple = Number(inputs.multiple);
		if (aspect === null || !Number.isFinite(mp) || !Number.isFinite(multiple)) return { width: null, height: null };
		const dims = defaultWH(mp * 1e6, aspect, multiple);
		return dims ? { width: dims.width, height: dims.height } : { width: null, height: null };
	}
	return { width: null, height: null };
}

/**
 * The node spells its ratio as a label ("16:9 (Widescreen)"), while pixels.js `defaultWH`
 * takes the numeric w/h ratio — so the label has to be parsed, not passed through
 * (a string would silently fall back to 1:1 inside defaultWH).
 */
function aspectRatio(label) {
	const token = String(label ?? "").trim().split(/\s+/)[0] ?? "";
	const match = /^(\d+(?:\.\d+)?)\s*[:xX]\s*(\d+(?:\.\d+)?)$/.exec(token);
	if (!match) return null;
	const w = Number(match[1]);
	const h = Number(match[2]);
	return h > 0 && w > 0 ? w / h : null;
}

/** The tool's own numbers, falling back to the graph when the binding left them out. */
function sidecarSize(baseParams, graph) {
	const fromParams = { width: Number(baseParams?.width), height: Number(baseParams?.height) };
	if (Number.isFinite(fromParams.width) && Number.isFinite(fromParams.height)) {
		return { width: fromParams.width, height: fromParams.height };
	}
	return selectorDimensions(graph);
}

function sidecarParams(params) {
	const out = {};
	for (const [key, value] of Object.entries(params ?? {})) {
		if (value === undefined || value === null) continue;
		if (typeof value === "object") continue; // uploaded slots are graph injections, not metadata
		out[key] = value;
	}
	return out;
}

/* ------------------------------------------------------------------ */
/* seed 留档 (t1): the per-artifact seed sidecar for every kind        */
/* ------------------------------------------------------------------ */

/* Which tool drives each kind — a restored archive says which call produced the file, not just
   which workflow ran (the sidecar is the only record once the conversation scroll is gone).
   0.9.1 t5（backlog P3「第二张 kind→工具表」）：这张表与 lib/workflows.js 的 KIND_TOOL_NAME 同义但
   不同值 —— tts 这一格是 0.8 拆出 comfy_tts_form 之前的历史拼写 `comfy_tts`。以前这里是手抄的第二份，
   于是 KIND_TOOL_NAME 改了名它不会跟着改（就是 backlog 记的那次漂移）。现在改成从 KIND_TOOL_NAME 派生
   + 一张 legacy 覆盖表：只有 tts 保留落盘口径，其余四格跟着现名走 ⇒ 两张表不可能再各写各的。
   为什么不干脆把 tts 那格也改成现名：这个值是**归档数据格式**的一部分（buildArtifactSidecar 上面那段
   注释写死了「字段集是客户端 relay 消费的固定契约」，tests/verify-seed-sidecar.mjs 钉着十键与顺序），
   现网 store 里已有旧文件，改值＝要迁移。backlog 给的另一条最小修法「新增字段而非改旧字段」我实测走过
   一次：加 `toolCanonical` 当场被那条十键针打回（`实得 [... ,"tool","toolCanonical"]`）—— 那条针是对的，
   字段集就是契约，所以本次**不改字段集**，也不留一个没人调用的归一函数（服务端这边没有任何读者：
   lib/runtime.js 与 lib/routes/assets.js 读的都是 video 那条归档，不读 `tool`；真正的读者在客户端
   归档 UI，不在本轮范围）。要做读侧兼容请在客户端把 legacy 值映射到现名，映射表就是下面这张
   LEGACY_SIDECAR_TOOL；本模块刻意不导出兼容助手，免得它变成下一个「死名」待办。 */
const LEGACY_SIDECAR_TOOL = { tts: "comfy_tts" };
const TOOL_BY_KIND = Object.fromEntries(Object.entries(KIND_TOOL_NAME).map(([kind, name]) => [kind, LEGACY_SIDECAR_TOOL[kind] ?? name]));

/** Kinds whose sidecars `writeArtifactSidecars` owns; video keeps SPEC §3's own writer.
 *  0.9.7 反馈⑥：补上 inpaint —— 那十条 sidecar 就是「这一张是谁、哪个 seed、第几抽」的取证链。真机那条
 *  反馈（tmp/session-5bcbbebf…/inpaint/ 只有两张 PNG、一张 sidecar 都没有）正是因为 inpaint 不在这个集合里，
 *  事后无从核对两张图各自的 seed 与抽号。写侧只多写一个 <stem>.json（writeArtifactSidecars 只处理
 *  item.kind 为 image/audio 的产物，与 kind 无关的读侧不动），不动任何既有字段。 */
const SEED_SIDECAR_KINDS = new Set(["image", "edit", "outpaint", "tts", "inpaint", "upscale"]);

/** A JSON-safe number, or null — never a NaN that would land as `null` in the file anyway. */
function numberOrNull(value) {
	const num = Number(value);
	return Number.isFinite(num) ? num : null;
}

/**
 * The text this run archived: the image kinds' `prompt`, or the tts `text` — its analogue, since a
 * TTS archive without the spoken line is useless for 找回旧结果. Everything else is null.
 */
function promptOf(params) {
	const prompt = typeof params?.prompt === "string" ? params.prompt.trim() : "";
	if (prompt !== "") return params.prompt;
	const text = typeof params?.text === "string" ? params.text.trim() : "";
	return text === "" ? null : params.text;
}

/** A sidecar write must never cost the user an artifact they already have, so it only warns. */
function warnSidecarFailure(state, message) {
	const logger = state?.ctx?.logger;
	if (logger !== null && logger !== undefined && typeof logger.warn === "function") {
		try {
			logger.warn(message);
			return;
		} catch {
			/* the logger itself failed; fall through to the console */
		}
	}
	try {
		console.warn(message);
	} catch {
		/* nothing left to do about a failed warning */
	}
}

/**
 * t1 contract: the metadata object written next to an image / audio artifact. The field set is the
 * fixed archive schema the client relay consumes — every key is always present, null when unknown.
 * `seed` is the value this attempt actually ran with (`outcome.seed`: the caller's when a seed was
 * pinned, the re-drawn one otherwise), which is the whole point of the archive.
 */
export function buildArtifactSidecar(state, outcome, attempt, fullParams) {
	const dims = sidecarSize(fullParams ?? state.params, state.graph);
	return {
		kind: state.kind,
		workflow: state.entry?.name ?? null,
		seed: numberOrNull(outcome?.seed ?? fullParams?.seed),
		prompt: promptOf(fullParams),
		size: Number.isFinite(dims.width) && Number.isFinite(dims.height) ? { width: dims.width, height: dims.height } : null,
		steps: numberOrNull(fullParams?.steps),
		cfg: numberOrNull(fullParams?.cfg),
		attempt: numberOrNull(attempt),
		createdAt: new Date().toISOString(),
		tool: TOOL_BY_KIND[state.kind] ?? null,
	};
}

/**
 * Write one `<stem>.json` seed archive per artifact this attempt landed (image / edit / outpaint /
 * tts / inpaint — a video keeps SPEC §3's `finalizeVideoRun` sidecar, which carries the same facts
 * plus the two-pass channel, so writing a second one would only fight it).
 * inpaint joined the list in the 0.9.7 feedback round (⑥ 取证链): the real-machine inpaint run left
 * two PNGs under tmp/<session>/inpaint/ and NO sidecar at all, so a later reading of that directory
 * could not tell which seed / which attempt / whose prompt produced them — the exact facts a "这张图
 * 到底是谁" question needs. Called from the attempt loop, so
 * the write sits at the same layer as the artifact landing: no detached async tail that could outlive
 * the tool result, and no new failure path — a sidecar that cannot be written is a warning only.
 */
export async function writeArtifactSidecars(state, outcome, attempt, fullParams) {
	if (!SEED_SIDECAR_KINDS.has(state?.kind)) return [];
	const artifacts = outcome?.artifacts ?? [];
	if (artifacts.length === 0) return [];
	const payload = buildArtifactSidecar(state, outcome, attempt, fullParams);
	const written = [];
	for (const item of artifacts) {
		const artifactPath = typeof item?.path === "string" ? item.path.trim() : "";
		if (!artifactPath) continue;
		// only the real picture / audio outputs of this run (a video-run preview never gets here)
		if (item.kind !== "image" && item.kind !== "audio") continue;
		const sidecarPath = artifactSidecarPath(artifactPath);
		// an artifact already named `.json` would collide with its own sidecar name
		if (!sidecarPath || sidecarPath === artifactPath) continue;
		try {
			await mkdir(dirname(artifactPath), { recursive: true });
			await writeFile(sidecarPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
			written.push(sidecarPath);
		} catch (error) {
			warnSidecarFailure(state, `dsh-comfyui: seed 留档写入失败（${sidecarPath}）: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return written;
}

/**
 * SPEC §3: after the attempt landed its files, rename every artifact to the `<stem>` of the video
 * this run produced (so `<stem>.latent` sits next to `<stem>.mp4` and the SPEC's own naming rule
 * holds), then write one sidecar per video that this run is responsible for.
 */
export async function finalizeVideoRun(state, outcome, exec, stage2Run) {
	const { kind, entry, twoPassInfo } = state;
	if (kind !== "video" || !twoPassInfo) return outcome;
	const artifacts = outcome.artifacts ?? [];
	if (artifacts.length === 0) return outcome;
	const videos = artifacts.filter((item) => item.kind === "video");
	if (videos.length === 0) return outcome;

	const owns = (item) => artifactBelongsToPass(state.graph, twoPassInfo, stage2Run, item.nodeId);
	const ownedVideos = videos.filter(owns);
	if (ownedVideos.length === 0) return outcome;

	/* group every artifact this pass produced under the video of the same chain: one pass has one
	   sink node, so with a single video (the normal case) its latent and audio simply join it */
	const chainOf = (nodeId) => new Set([String(nodeId), ...producerChain(state.graph, nodeId)]);
	const sameChain = (a, b) => {
		const setB = chainOf(b);
		for (const id of chainOf(a)) if (setB.has(id)) return true;
		return false;
	};
	const byVideo = new Map(ownedVideos.map((video) => [video.path, [video]]));
	for (const item of artifacts) {
		if (item.kind === "video" || !owns(item)) continue;
		const owner = ownedVideos.length === 1 ? ownedVideos[0] : ownedVideos.find((video) => sameChain(video.nodeId, item.nodeId)) ?? null;
		if (owner === null) continue;
		byVideo.get(owner.path).push(item);
	}

	const seed = Number(outcome.seed ?? state.params?.seed);
	const size = sidecarSize(state.params, state.graph);
	const duration = Number.isFinite(Number(state.params?.duration))
		? Number(state.params.duration)
		: Number.isFinite(Number(state.stage2?.sidecar?.duration))
			? Number(state.stage2.sidecar.duration)
			: null;

	/* 0.8.1: did this pass actually leave a readable-back latent channel, and if not, why (the reason
	   goes to latentWarn verbatim — three named causes, never a bare "不支持"). */
	let reservedLatent = false;
	let warnReason = null;
	let firstLatentMode = null;
	/* The run's own verdict, decided on the AUTHORED graph before any pruning; the fallback is only for
	   a hand-built state (tests) that never went through the two-pass-detect step. */
	const channelPlan = state.latentPlan ?? latentChannelPlan(state.graph, twoPassInfo);

	for (const [videoPath, items] of byVideo) {
		const stem = videoPath.slice(0, videoPath.length - (extname(videoPath).length || 0));
		/* the number the save node itself reported beats the requested parameter and the size-node
		   estimate: VHS hands over the real duration / width / height of the movie it just encoded */
		const reported = items[0]?.meta ?? {};
		const reportedNumber = (value) => (Number.isFinite(Number(value)) ? Number(value) : null);
		const runDuration = reportedNumber(reported.duration) ?? duration;
		const runWidth = reportedNumber(reported.width) ?? size.width;
		const runHeight = reportedNumber(reported.height) ?? size.height;
		/* 0.8.1: which half of the channel each filed latent is. The auto branch tagged its own save
		   nodes, so the audio half lands in the `<stem>.audio.latent` slot instead of stealing the video
		   half's `<stem>.latent`; a latent filed by an authored SaveLatent keeps the plain name, which is
		   exactly the 0.2.1 layout, so an old archive needs no migration. */
		const roleOf = (nodeId) => state.latentBranch?.saveNodes?.find((saved) => String(saved.id) === String(nodeId))?.role ?? "video";
		for (const item of items) {
			if (item.kind === "latent" && !item.path.startsWith(`${stem}.`)) {
				// §3/§4: the latent sidecar names are stem-based, and SPEC §8a wants the same stem.
				const target = roleOf(item.nodeId) === "audio" ? `${stem}.audio.latent` : `${stem}.latent`;
				try {
					await rename(item.path, target);
					item.path = target;
				} catch {
					/* leave the ComfyUI name in place; the sidecar below still points at it */
				}
			}
		}
		const latentOf = items.filter((item) => item.kind === "latent");
		const latent = latentOf.find((item) => roleOf(item.nodeId) !== "audio") ?? latentOf[0] ?? null;
		const latentAudio = latentOf.find((item) => item !== latent && roleOf(item.nodeId) === "audio") ?? null;
		const audios = items.filter((item) => item.kind === "audio");
		/* How the latents were filed: our branch knows its own mode; a lone latent from an authored node
		   is the 0.2.1 single-file shape ("plain"). An "av" channel only counts as reserved when BOTH
		   halves actually landed — promising pass 2 on half a channel is how 0.2.1 lost a run. */
		const latentMode = state.latentBranch?.mode ?? (latent ? "plain" : null);
		const reserved = latent !== null && channelPlan.mode !== "none" && (latentMode === "av" ? latentAudio !== null : true);
		if (!reserved && !warnReason) {
			/* name the actual cause — three of them read very differently to the user */
			warnReason = channelPlan.mode === "none"
				? channelPlan.reason ?? "该图没有二采结构"
				: latent === null
					? "一采没有回传潜空间产物"
					: latentMode === "av"
						? "一采没有把音、画两路潜空间都存下来"
						: "一采没有回传潜空间产物";
		}
		reservedLatent = reservedLatent || reserved;
		if (!firstLatentMode && latentMode) firstLatentMode = latentMode;
		/* the plan step already parsed this sidecar before the run started; re-reading the file here
		   would race against anything that moves or deletes it while a 15-minute pass 2 is running
		   (observed live: the stage-1 sidecar was swept out of tmp/<session>/video/ mid-run and a
		   re-read turned a successful advance into an ENOENT crash after the artifacts were paid for). */
		const previous = stage2Run ? state.stage2?.sidecar ?? null : null;
		const sidecar = {
			promptId: outcome.promptId,
			workflow: entry.name,
			kind,
			/* seed 留档 (t1): a video archive also keeps its prompt text. Purely additive — the 二采
			   chain (SPEC §4) reads stage / workflow / seed / params / latentReserve / videoFile only,
			   and none of those change here. */
			prompt: promptOf(state.baseParams ?? state.params),
			seed: Number.isFinite(seed) ? seed : null,
			duration: runDuration,
			width: runWidth,
			height: runHeight,
			params: sidecarParams(state.params),
			stage: stage2Run ? "2" : "1",
			twoPass: true,
			/* latentReserve now answers 「这支归档的潜空间能不能被二采读回去」 (0.8.1 需求1): true when this
			   pass filed a latent that is complete for its latentMode. The graph-level property
			   twoPassInfo.latentReserve (a SaveLatent+LoadLatent pair exists in the authored graph) no
			   longer decides it, because the plugin now files the latent itself. latentMode / latentFile /
			   latentAudioFile are the exact names the asset route (t4) and the gallery delete (t10) read —
			   semantics documented at the top of lib/twopass.js. */
			latentReserve: reserved,
			...(latentMode ? { latentMode } : {}),
			...(latent ? { latentFile: basename(latent.path), latentNodeId: latent.nodeId } : {}),
			...(latentAudio ? { latentAudioFile: basename(latentAudio.path), latentAudioNodeId: latentAudio.nodeId } : {}),
			...(latentOf.length > 1 ? { latentNodeIds: latentOf.map((item) => String(item.nodeId)), latentFiles: latentOf.map((item) => basename(item.path)) } : {}),
			...(audios.length ? { audioFiles: audios.map((item) => basename(item.path)) } : {}),
			videoFile: basename(videoPath),
			...(previous
				? {
					/* point at the video this pass was actually advanced from rather than at whatever its
					   sidecar happens to name: a stage-2 whole-graph run re-produces the pass-1 preview
					   under the same host-side file name, so the sidecar's own videoFile can be ambiguous. */
					sourceVideo: state.stage2?.sourceVideoPath ? basename(state.stage2.sourceVideoPath) : previous.videoFile ?? null,
					sourcePromptId: previous.promptId ?? null,
				}
				: {}),
			...(stage2Run && state.stage2?.injectedLoadLatentNodes?.length ? { loadLatentNodes: state.stage2.injectedLoadLatentNodes } : {}),
			/* the audit trail of a latent-channel pass 2: which socket the loaded latent was pushed into
			   and which pass-1 nodes left the graph (0.8.1 需求1b — proof it never re-ran pass 1). */
			...(stage2Run && state.stage2?.latentWiredTo
				? { latentWiredTo: state.stage2.latentWiredTo, latentChannelMode: state.stage2.latentMode ?? null, latentChannelPruned: state.stage2.latentPruned ?? [] }
				: {}),
			...(state.stage1Bypassed?.length ? { bypassedNodes: state.stage1Bypassed } : {}),
			writtenAt: new Date().toISOString(),
		};
		await mkdir(dirname(videoPath), { recursive: true });
		await writeFile(videoSidecarPath(videoPath), `${JSON.stringify(sidecar, null, 2)}\n`, "utf8");
	}
	outcome.sidecars = [...byVideo.keys()].map(videoSidecarPath);
	outcome.latentReserved = reservedLatent;
	outcome.latentMode = firstLatentMode;
	/* BUG1 (0.8.5 t4): the shape guard vetoed the auto branch (latentChannelPlan returned mode "none"
	   with shapeGuard: true). The run itself succeeded — this pass DELIBERATELY reserved nothing so
	   the pass-1 tail cannot die on a NestedTensor, and the receipt must carry that distinction
	   instead of a generic 「没有预留」. */
	if (!stage2Run && channelPlan?.shapeGuard === true) outcome.latentShapeGuard = true;
	/* 0.8.1: this warning is no longer about whether the AUTHORED graph shipped a Save/Load pair — the
	   plugin files the pass-1 latent itself now. It fires only when this pass could not hand pass 2 a
	   latent to resume from, and it names the cause (切点不唯一 / 消费端不是可拆流节点 / 该图没有二采结构 /
	   产物没回传): the user still got their movie, they only need to know pass 2 will re-run pass 1. */
	if (!stage2Run && twoPassInfo.twoPass && warnReason) {
		outcome.latentWarn = `这次一采没有预留潜空间：${warnReason}；推进二采会按同一噪波重跑一采。`;
	}
	if (stage2Run && state.stage2?.latentFallback) {
		// 回溯降级的原因要说出来：这支二采是重跑了一采的，不是从 latent 起跑的。
		outcome.latentWarn = state.stage2.latentFallback;
	}
	if (stage2Run) {
		outcome.stage = 2;
		outcome.sourceVideo = state.stage2?.sidecar?.videoFile ?? null;
	}
	return outcome;
}

/** SPEC §5: the line appended to the tool result of a stage-1 two-pass run. */
function stageOneResultNote(state, outcome) {
	const info = state.twoPassInfo;
	const videos = (outcome.artifacts ?? []).filter((item) => item.kind === "video");
	if (!videos.length) return undefined;
	const primary = videos[0];
	const sidecarFile = videoSidecarPath(primary.path);
	// the save node's own report beats the requested parameter here too (SPEC §5 shows real numbers)
	const reported = primary.meta ?? {};
	let duration = Number(reported.duration ?? state.params?.duration);
	let width = Number(reported.width ?? state.params?.width);
	let height = Number(reported.height ?? state.params?.height);
	let sidecarLatentReserve = null;
	let sidecarLatentMode = null;
	try {
		const raw = JSON.parse(readFileSync(sidecarFile, "utf8"));
		if (!Number.isFinite(duration)) duration = Number(raw.duration);
		if (!Number.isFinite(width)) width = Number(raw.width);
		if (!Number.isFinite(height)) height = Number(raw.height);
		sidecarLatentReserve = raw.latentReserve === true;
		sidecarLatentMode = typeof raw.latentMode === "string" ? raw.latentMode : null;
	} catch {
		/* the sidecar is written a moment before this; the fallbacks below cover a miss */
	}
	return twoPassStageOneHint(info, primary.path, {
		workflow: state.entry.name,
		duration,
		width,
		height,
		/* the hint must describe what THIS run filed, not what the authored graph happens to contain:
		   0.8.1 added the save branch itself, so 「带/不带潜空间预留」 off the graph is simply stale. */
		latentReserve: sidecarLatentReserve ?? info.latentReserve === true,
		latentMode: sidecarLatentMode,
		latentReason: state.latentPlan?.reason ?? null,
	});
}


/* 插件回执 (t22): the retry route has to answer 409 while a session is busy, and the job
   bus cannot tell it — a bus job carries id / promptId / workflow / kind but no session
   field, so there is no way to ask "is this session already running?". The run itself is
   the only reliable signal, so it is counted here. Keyed by sessionIdOf(exec): the very
   same folded id that names tmp/<sessionId> and store/retry/<sessionId>.json. */
const activeRuns = new Map();

/** How many comfy runs are in flight for one ALREADY-FOLDED session key. */
export function activeRunCount(key) {
	return activeRuns.get(key) ?? 0;
}

/**
 * F-37 (真机 F-9d, t9 复核 observation ①): the tag fallback is deliberate design — a prompt that
 * happens to contain a tagged word ("…neon UI design" while the panel's ★ entry is krea2-t2i) really
 * does route to the tagged entry — but the user watching the turn has no idea the plugin chose for
 * them, so the outcome reads as "the wrong workflow appeared". The selection rule itself is NOT
 * touched here; the decision is made VISIBLE. lib/pick.js marks the branch that fired
 * (pickVia / pickTag, at the decision point itself) and this function turns the ONE branch that
 * needs an explanation — `"tag"` — into a receipt line. "requested" / "name" / "default" get nothing:
 * an explicit name is the model's own choice, a name hit is the user naming it in their prompt, and
 * the ★ default is the order the user arranged in the panel, so all three are already explained by
 * the call itself.
 *
 * The wording carries no "fallback": in a Chinese-language UI that word reads as 降级/出错, and
 * nothing here degraded. It ends with the caller's action item — naming the entry wins.
 * Single line, no path separators and no comma-separated files: the receipt's `finished. Saved:` line
 * is what client/index.js parseSavedPaths anchors to end-of-line (GALLERY CONTRACT), so this text
 * must never be able to look like a path list even if the prose line is ever re-joined.
 */
export function pickTagNote(entry) {
	/* a marker that lost its tag (hand-built entry object, or a future branch) still gets the note —
	   visibility is the point, and a missing tag name degrades the sentence, not the signal */
	if (!entry || entry.pickVia !== "tag") return null;
	const tag = typeof entry.pickTag === "string" && entry.pickTag !== "" ? entry.pickTag : null;
	const by = tag === null ? "by one of its tags" : `by tag "${tag}"`;
	return `note: workflow "${entry.name}" was picked ${by} — pass \`workflow\` explicitly to override.`;
}

export async function runComfyUI(ctx, config, opts) {
	const key = sessionIdOf(opts?.exec);
	activeRuns.set(key, activeRuns.get(key) === undefined ? 1 : activeRuns.get(key) + 1);
	try {
		return await runComfyUIInner(ctx, config, opts);
	} finally {
		const left = (activeRuns.get(key) ?? 1) - 1;
		if (left > 0) activeRuns.set(key, left);
		else activeRuns.delete(key);
	}
}

async function runComfyUIInner(ctx, config, { kind, workflowName, params, ttsParams, sessionCwd, exec, bus, label, fromVideo, stage2, outpaintEntryNames, outpaintDebug, cardRun }) {
	/* SPEC-video-twopass.md §4: `fromVideo` / `stage2` steer the run, they are not placeholders —
	   they are taken from the options (and from `params`, for callers that only forward params)
	   and then stripped from the parameter map, so the binding pass and the leftover guard of the
	   attempt half never see them. */
	/* 0.6.3 T13 (t38): a batch form (POST /comfyui/tts/run) has ONE text and N voices, so its
	   voice-knob `params` are per-submission rather than per-row and cannot ride in the row's own
	   `params` map without colliding with text/voice/seed. They come in as a sibling option and land
	   UNDERNEATH the row parameters, so a row-level value always wins. Non-tts kinds ignore the
	   option entirely — their parameter merge is byte-for-byte the 0.6.1 path. The whitelist is
	   re-checked here (sanitize, not validate) because this runner can be called directly: an
	   off-list or out-of-range key is dropped instead of trusted. */
	const formTtsParams = kind === "tts" ? sanitizeTtsParams(ttsParams) : {};
	const runParams = params && typeof params === "object" && !Array.isArray(params)
		? { ...formTtsParams, ...params }
		: Object.keys(formTtsParams).length > 0 ? { ...formTtsParams } : params;
	const stage2Requested = stage2 === true || runParams?.stage2 === true;
	const fromVideoOpt = fromVideo ?? runParams?.fromVideo;
	if (runParams && typeof runParams === "object") {
		delete runParams.stage2;
		delete runParams.fromVideo;
	}
	// §4: `stage2: true` with no `fromVideo` = the most recent first-pass video of this session.
	const fromVideoSource = stage2Requested && !String(fromVideoOpt ?? "").trim() ? await mostRecentStage1Sidecar(exec) : fromVideoOpt;

	// SPEC-workflow-tags.md §3: the tool's own text (tts: `text`, the image kinds: `prompt`) is what
	// tag/name matching runs against — an omitted `workflow` name no longer just means "newest entry".
	const promptText = typeof runParams?.text === "string" ? runParams.text : typeof runParams?.prompt === "string" ? runParams.prompt : "";
	const entry = pickWorkflow(config, kind, workflowName, promptText);
	const graph = await loadWorkflow(entry, sessionCwd);
	/* F-37: how the entry was chosen (pickVia / pickTag come from lib/pick.js's decision points).
	   Only the tag branch produces a note; the note rides the result into drawSummary's prose line so
	   the turn says out loud which entry the plugin picked and why. */
	const pickNote = pickTagNote(entry);

	/* lazy: settings.json override first, profile config as the fallback */
	const baseUrl = settingsOf().resolveBaseUrl(config.baseUrl);
	const clientId = randomUUID();

	const state = {
		ctx,
		config,
		kind,
		entry,
		graph,
		params: runParams,
		sessionCwd,
		exec,
		baseUrl,
		clientId,
		stage2Requested,
		fromVideo: fromVideoSource,
		/* 0.9.0 需求⑤：认不出外补链时的可执行错误要点名「当前有哪些扩图条目可用」。
		   这份名单只有拿着 wfStore 的那一层（index.js / 路由）知道，所以往下递一次。 */
		outpaintEntryNames: Array.isArray(outpaintEntryNames) ? outpaintEntryNames : [],
		/* 0.9.1 t2：debug 是**预览/观测**开关，不是执行参数 —— 它刻意不走 params（那里每个键都可能变成
		   baseParams 的占位符、进而进 /comfyui/outpaint/run 的请求体），只走这一层配置往下递。
		   归一在 index.js（outpaintFlag 同族词表）：到这里只剩 true/false。 */
		outpaintDebug: outpaintDebug === true,
	};
	await runSteps(RUN_PREPARE_STEPS, state);
	const { baseParams, count, seedPinned, outDir, inlineCapable, explicitSize } = state;
	const outcomes = [];
	const failures = [];
	let lastError = undefined;
	for (let attempt = 1; attempt <= count; attempt += 1) {
		/* A pinned seed stays pinned for every attempt (that is what `seedPinned` means), EXCEPT for a
		   tts run whose seed the prepare step located on the TTS text node: there the base is shifted by
		   the attempt index, so a 重抽 of the same line draws a different take instead of replaying the
		   identical clip. Everything else — image/edit/outpaint — keeps the old behaviour byte for byte. */
		const fullParams = seedPinned
			? (state.ttsSeedBase === undefined ? baseParams : { ...baseParams, seed: shiftSeed(state.ttsSeedBase, attempt - 1) })
			: { ...baseParams, seed: randomInt(0, 2 ** 31) };
		try {
			const outcome = await runAttempt(ctx, config, {
				/* `state.entry` and not the picked local: tts-seed-rotation may have appended the in-memory
				   seed binding this run needs, and the attempt half reads bindings off the entry. */
				entry: state.entry,
				graph: state.graph,
				kind,
				baseUrl,
				clientId,
				fullParams,
				exec,
				bus,
				label,
				outDir,
				inlineCapable,
				explicitSize,
				/* 0.4.x round 4 (F-35): which draw of this call the job is, out of how many. One job
				   per attempt (SPEC-assets §11.2) is correct for the run log but left the client unable
				   to lay out its 生成中 grid: it saw 3 jobs appear one by one with no way to know the
				   round is 3 wide. `attempt` here is the same 1-based index the seed sidecar stamps
				   (writeArtifactSidecars → sidecar 第 N 张), so a client's Nth skeleton cell and the Nth
				   artifact's archive agree. */
				attemptIndex: attempt,
				attemptTotal: count,
				/* 0.9.3 ⑦：卡片那次提交的归属键，一路带到 bus 作业上（只在非空时出现，见 runAttempt）。
				   工具路没有这个键，抽数再大也不会有任何作业形状变化。 */
				cardRun: typeof cardRun === "string" ? cardRun.trim() : "",
			});
			/* the seed this attempt actually ran with is what the sidecar has to record (§3) */
			outcome.seed = fullParams.seed;
			/* 0.9.3 ⑦：把「这是第几抽」盖在 outcome 自己身上。**为什么必须单独盖章**：失败的抽不进
			   outcomes（下面 catch 只往 failures 里记一条），所以 outcomes 的数组下标不等于抽号 ——
			   一次 count=3 的提交里第 2 抽失败，outcomes 就是 [第1抽, 第3抽]，按位置发槽位会把第 3 抽
			   的图填进第 2 格。抽号只能靠这个章，不能靠位置（⑦的槽位口径由此而来）。 */
			outcome.attemptIndex = attempt;
			/* seed 留档 (t1): the image / edit / outpaint / tts artifacts of this attempt get their
			   `<stem>.json` archive right here — same layer as the landing, awaited, no detached tail. */
			outcome.seedSidecars = await writeArtifactSidecars(state, outcome, attempt, fullParams);
			outcomes.push(await finalizeVideoRun(state, outcome, exec, stage2Requested === true));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (message === "aborted") throw new Error("ComfyUI job canceled");
			failures.push({ attempt, message });
			lastError = error instanceof Error ? error : new Error(message);
		}
	}
	if (outcomes.length === 0) throw lastError;

	const files = [];
	const attachments = [];
	const artifacts = [];
	/* seed 留档 (t1): parallel to `files` — the seed of the attempt that landed each saved file, so a
	   receipt can print one seed per Saved: entry. An attempt landing several files repeats its seed,
	   which is what keeps the two lists 1:1 no matter how many outputs one prompt produced. */
	const fileSeeds = [];
	let produced = 0;
	/* 0.9.1 t2（验收③）：debug 步骤文件跨抽数的汇总。files 里已经有它们（同机制交付），
	   这份结构化清单是为了回执能按「步骤名 → 节点 id → 文件」逐行报，以及卡片把它渲染成画廊行。 */
	const debugFiles = [];
	for (const outcome of outcomes) {
		files.push(...outcome.files);
		for (let index = 0; index < outcome.files.length; index += 1) fileSeeds.push(outcome.seed ?? null);
		attachments.push(...outcome.attachments);
		/* SPEC §3: what each artifact IS (video / latent / audio / picture) plus the node that wrote
		   it — the tool layer and the video sidecar pass both read this, and it is purely additive for
		   the picture kinds (their `files` / `attachments` shape is untouched). */
		artifacts.push(...(outcome.artifacts ?? []));
		debugFiles.push(...(outcome.debugFiles ?? []));
		produced += outcome.imageCount;
	}
	/* 0.9.3 ⑦（真机：抽数 >1 时卡片要先摆 N 格占位、再逐格填图）：
	   逐张发布本身**早就有** —— submitAndTrack 每 saveUnique 一张就紧跟一次 publishLandedFiles，
	   bus 作业也带着 attempt:{index,total}（F-35 那轮加的），所以「每抽落地即可见」不用改。
	   这条扩图专属的 outpaintSlots 补的是**回执侧的槽位账**：一次提交跑完，卡片要能对着自己那 N 格
	   逐格落实「第几抽 → 哪几个文件 → 哪个在飞作业 → 成没成」，而不是靠把 files 按位置猜一遍。
	   口径（与 t3 的契约，一字一句写在这里，两边不各定一套）：
	     · slot 从 1 起，等于这一抽的 attemptIndex，也等于那次 bus 作业里的 attempt.index —— 三个号同源；
	     · files 是这一抽落地的文件（含 debug 探针文件，按落盘顺序），顶层 files 仍是全部抽数按抽号串起来；
	     · 失败的抽也占一行（ok:false + 中文 error），那一格不该永远转圈；
	     · 只有 kind === "outpaint" 才出现这个键，其它 kind 的 result 形状一字未改。 */
	const outpaintSlots = kind === "outpaint" ? buildOutpaintSlots(outcomes, failures) : null;
	/* t30：这份从 const 改成 let，只为了下面那条出口兜底网能把净化后的副本**赋回同一变量**，再由函数
	   末尾那条原样的 return 交给宿主（tests/verify-preview-output.mjs:403-405 用 indexOf 找那条语句，
	   所以这两处注释里一律不写它的字面量，免得注释自己变成第一个命中点）。 */
	let result = {
		workflow: entry.name,
		kind,
		promptId: outcomes[0].promptId,
		promptIds: outcomes.map((outcome) => outcome.promptId),
		attempts: outcomes.length,
		draws: count,
		failures,
		files,
		/* seed 留档 (t1): purely additive — `fileSeeds[i]` is the seed of the attempt that landed
		   `files[i]`, which is what the receipt's `Seeds:` line is built from. */
		fileSeeds,
		attachments,
		artifacts,
		inlineOnly: attachments.length < produced,
		/* 0.9.3 ⑦：见上面 outpaintSlots 的口径注释。加法键，扩图之外不出现（不是 null 占位，
		   免得任何按 keys 断言旧形状的套件被一条空数组绊倒）。 */
		...(outpaintSlots === null ? {} : { outpaintSlots }),
	};
	/* F-36: a parameter the plugin dropped on the caller's behalf must be visible in the
	   transcript, so the fold note rides the result into drawSummary (prose line, never the
	   `finished. Saved:` line — see the GALLERY CONTRACT note there). Field is omitted unless
	   a fold actually happened, so every existing result shape and receipt byte is unchanged. */
	if (typeof state.aspectRatioNote === "string" && state.aspectRatioNote !== "") {
		result.aspectRatioNote = state.aspectRatioNote;
	}
	/* OBS-D (t9): the same discipline for the TTS speaker rebinding — a stale `voice` binding replaced at
	   prepare time is a change the caller has to be able to see, otherwise a 音色 matrix that landed on a
	   different input looks identical to one that worked. Omitted unless a swap actually happened, so
	   every existing tts result byte stays unchanged. */
	if (typeof state.ttsVoiceNote === "string" && state.ttsVoiceNote !== "") {
		result.ttsVoiceNote = state.ttsVoiceNote;
	}
	/* T17 (0.6.6): when a knob the caller named had no binding row for it, the value reached the graph by
	   input NAME — the transcript has to say WHICH input that touched, or a value that landed is
	   indistinguishable from one that was ignored. And when the graph carries no such input at all, the
	   caller must not be allowed to believe the knob took effect. Both fields are omitted unless
	   something actually happened, so every existing tts result and receipt byte stays unchanged. */
	if (Array.isArray(state.ttsParamDirectives) && state.ttsParamDirectives.length > 0) {
		result.ttsParamDirect = state.ttsParamDirectives;
	}
	if (Array.isArray(state.ttsParamDirectSkipped) && state.ttsParamDirectSkipped.length > 0) {
		result.ttsParamDirectSkipped = state.ttsParamDirectSkipped;
	}
	/* the one-sentence version of those two facts, for the receipt's prose line (index.js drawSummary) */
	const ttsParamNote = ttsParamDirectNote(state.ttsParamDirectives ?? [], state.ttsParamDirectSkipped ?? []);
	if (ttsParamNote !== "") {
		result.ttsParamNote = ttsParamNote;
	}
	/* 0.9.0 需求②/⑤（实现要点 5）：扩图的最终参数快照 + 剪链/直插事实。字段只在
	   kind==="outpaint" 且那两个步骤真的跑过时出现，其它 kind 的 result 与回执字节不变。
	   `outpaintLanding` 就是「新参数 → 节点 id.输入名」那张表（验收④要求逐条列出的东西，
	   回执里也看得见，跑一次就能核对参数到底落在哪个输入上）。 */
	if (kind === "outpaint" && state.outpaint !== undefined && state.outpaint !== null) {
		const outpaint = state.outpaint;
		result.outpaintParams = outpaint.geometry.snapshot;
		result.outpaintGeometry = outpaint.geometry;
		if (outpaint.kit !== null && outpaint.kit !== undefined) {
			result.outpaintKit = {
				detected: outpaint.kit.detected,
				level: outpaint.kit.level,
				boardNode: outpaint.kit.boardId,
				cropNode: outpaint.kit.cropId,
				restoreNode: outpaint.kit.restoreId,
				encoderNode: outpaint.kit.encoderId,
				scaleNode: outpaint.kit.scaleId,
				classes: outpaint.kit.boards.map((board) => ({ node: board.id, class: board.class, variant: board.variant })),
				fidelity: outpaint.kit.keepRestoreForFidelity,
			};
		}
		if (outpaint.plan !== null && outpaint.plan !== undefined) {
			result.outpaintLanding = outpaint.plan.written;
			result.outpaintPruned = outpaint.plan.pruned;
			result.outpaintInjected = outpaint.plan.injected;
			result.outpaintPromptInjected = outpaint.plan.promptInjected === true;
			/* 0.9.1 t2（R1/R2 的取证事实）：裁剪框系数是插件自算的（单边扩图不再是恒等 1.0），
			   回执要能说清「这次按哪种口径给」以及「自算之后裁剪框到底多大」，否则 R1 修没修看不出来。 */
			if (outpaint.plan.cropFactor !== null && outpaint.plan.cropFactor !== undefined && outpaint.plan.cropFactor.mode !== null) {
				const cf = outpaint.plan.cropFactor;
				result.outpaintCropFactor = {
					mode: cf.mode,
					factors: cf.factors ?? null,
					bbox: cf.bbox ?? null,
					shortSide: cf.shortSide ?? null,
					cropBox: cf.cropBox ?? null,
					nodes: cf.nodes ?? [],
				};
			}
		}
		/* 0.9.1 t2（验收②③）：debug 步骤预览的事实。整块只在 debug=true 时出现 ⇒ 不开 debug 的回执字节不变。
		   `outpaintDebugFiles` 是结构化清单（带绝对路径，卡片与画廊读它）；`outpaintDebugNote` 是回执散文，
		   按「步骤名 → 节点 id → 文件名」逐条 —— 只带文件名不带目录：index.js 的 outpaintFactNote 会把散文里的
		   / 和 \ 折成空格，把路径写进散文等于给客户端 parseSavedPaths 喂「伪产物」。 */
		if (state.outpaintDebug === true) {
			const debug = outpaint.debug ?? null;
			result.outpaintDebug = true;
			result.outpaintDebugSteps = debug?.steps ?? [];
			result.outpaintDebugSkipped = debug?.skipped ?? [];
			if (typeof debug?.latentLine === "string" && debug.latentLine !== "") result.outpaintDebugLatent = debug.latentLine;
			if (debugFiles.length > 0) result.outpaintDebugFiles = debugFiles;
			const debugNote = outpaintDebugReceiptNote(debug, debugFiles);
			if (debugNote !== "") result.outpaintDebugNote = debugNote;
		}
		/* 0.9.1 t2（R5）：原图 PNG 带 alpha 这一事实要能被模型侧判读（只报不修，见 outpaint-params 那段）。 */
		if (outpaint.sourceHasAlpha === true) result.outpaintSourceHasAlpha = true;
		/* F-A4（1.0.0 t6）：alpha 取证的【结构化出口】。取证（outpaintMaskAlphaEvidence）与载荷里的
		   band.refused / band.alphaProbe 都是 0.9.10 就有的，缺的是把它们端给模型与卡片的那一步 ——
		   以前 index.js 与 client/index.js 对这些键零读取，结论只活在一段中文 note 里（审计 §3 F-A4）。
		   这一枚字段只是【搬运】：pixels/filename/source/reason 原样来自 evidence，refused/alphaProbe 原样
		   来自 plan 的 band，结论句由 lib/outpaint.js 的 outpaintMaskAlphaDecisionOf 一处生成（卡片要展示
		   请读同一枚 decision，别再自己推一遍）。只在真取过证、或这条链确实需要取证时写字段：
		   其它 kind、以及没接 LoadImage 遮罩的条目，回执字节一字不变。 */
		const maskAlphaEvidence = outpaint.maskAlpha ?? null;
		const maskAlphaBand = outpaint.plan?.geometry?.band ?? null;
		const maskAlphaDecision = outpaintMaskAlphaDecisionOf(maskAlphaEvidence, maskAlphaBand);
		if (maskAlphaEvidence !== null || maskAlphaBand?.alphaProbe != null) {
			result.outpaintMaskAlpha = {
				pixels: maskAlphaEvidence?.pixels ?? null,
				filename: maskAlphaEvidence?.filename ?? null,
				source: maskAlphaEvidence?.source ?? null,
				reason: maskAlphaEvidence?.reason ?? null,
				alphaProbe: maskAlphaBand?.alphaProbe ?? null,
				refused: maskAlphaBand && "refused" in maskAlphaBand ? maskAlphaBand.refused ?? null : null,
				whiteFloor: GH_MASK_WHITE_FLOOR,
				decision: maskAlphaDecision,
			};
		}
		/* 0.9.0 根因 C（T2 暴露、T5 消费）：画板等级 / 剪链注入 / 减灰句三件事要能进模型可见文本。
		前两个字段本来就有（`result.outpaintKit.level`、`result.outpaintPromptInjected`，都在本函数里，按字段名 grep）；
		只有减灰句过去**只有中文 note** —— 就是 `outpaint-canvas` 那一步里对 `grayClauseSkipNote()` 与
		`grayClauseAppendNote()`（两个函数都在 lib/outpaint.js）各一次的 push。而回执散文里没有任何段读 outpaint
		的 notes（index.js 里那条 `const extras = [...]` 段清单，按符号名 grep）—— 于是补这个字段：
		`{added, alreadyPresent, skippedReason, clause}`，`skippedReason:"no-board-kit"` = 认不出外补画板那次的
		「没追加」，`null` = 认到画板并按 appendGrayClause 的判据走完。句本文本 `clause` 直接带出去，
		组文案时不必再另外 import。字段只在 outpaint-canvas 这一步真跑过时出现，其它 kind 字节不变。
		（0.9.1 t11：这段原先写的是跨文件的**数字**行号，t5/t9 两轮复审实测已经漂过 ⇒ 注释一律只给符号名。） */
		if (outpaint.grayClause !== undefined && outpaint.grayClause !== null) {
			result.outpaintGrayClause = { ...outpaint.grayClause, clause: GRAY_CLAUSE };
		}
		if (Array.isArray(outpaint.dropped) && outpaint.dropped.length > 0) {
			/* 工具路的坏参数纪律（recon C4：工具路丢坏键、路由路 400 点名键名）：被丢的键单独给一个字段，
			   完整文案仍然在 outpaintNotes 里 —— 模型不用在长 note 里找自己的坏参数。 */
			result.outpaintDropped = outpaint.dropped.map((dropped) => dropped.field);
		}
		if (outpaint.notes.length > 0) {
			result.outpaintNotes = outpaint.notes;
			result.outpaintNote = outpaint.notes.join("；");
		}
	}
	/* 0.9.6 需求②（t7）：这次局部重绘的蒙版事实 —— 蒙版落到哪个节点的哪个输入、插件有没有注入那枚
	   LoadImageMask、蒙版自己的尺寸/极性，以及这一步自己产生的中文 note。只有 inpaint-mask 那一步会写
	   state.inpaint，而那一步只对 kind==="inpaint" 生效 ⇒ 其它 kind 的 result 与回执字节一字不变。
	   这里刻意**没有** outpaint 那套 written[]/pruned[]/geometry：docs/0.9.6-recon.md §3.8 把「识别蒙版
	   节点并剪链」划成越界，契约里出现那种字段评审就该打回。 */
	if (kind === "inpaint" && state.inpaint !== undefined && state.inpaint !== null) {
		const inpaint = state.inpaint;
		result.inpaintMask = inpaint.mask ?? null;
		result.inpaintLanding = inpaint.landing ?? null;
		if (Array.isArray(inpaint.notes) && inpaint.notes.length > 0) {
			result.inpaintNotes = inpaint.notes;
			result.inpaintNote = inpaint.notes.join("；");
		}
	}
	/* 1.0.3 需求②：这一发局部重绘按什么采样面积跑的事实 —— 认出的链、换算用的 mp、写进了哪些节点输入
	   （written[]）、以及没有落点时的诚实原因。只有 inpaint-chain-scale 那一步会写 state.inpaintChainScale，
	   而那一步只对 kind==="inpaint" 生效 ⇒ 其它 kind 的 result 与回执字节一字不变（同上面 inpaint/upscale 两段）。
	   渲染成回执散文归 index.js 那侧（inpaintChainScaleFactNote），这里只挂结构化字段。 */
	if (kind === "inpaint" && state.inpaintChainScale !== undefined && state.inpaintChainScale !== null) {
		const scale = state.inpaintChainScale;
		result.inpaintChainScale = {
			mp: scale.mp ?? null,
			variant: scale.variant ?? null,
			written: Array.isArray(scale.written) ? scale.written : [],
			skippedReason: scale.skippedReason ?? null,
			sourceWidth: scale.sourceWidth ?? null,
			sourceHeight: scale.sourceHeight ?? null,
		};
		if (Array.isArray(scale.notes) && scale.notes.length > 0) {
			result.inpaintChainScaleNotes = scale.notes;
			result.inpaintChainScaleNote = scale.notes.join("；");
		}
	}
	/* 0.9.9 需求②（高清放大）：这一发按什么目标跑的事实要能进模型可见文本 —— 绑的是哪个 ph（target_mp /
	   target_mult / target_short）、换算出来的倍率与短边、原图尺寸、以及短边走了 16:9 兜底这件事。只有
	   upscale-target 那一步会写 state.upscale，而那一步只对 kind==="upscale" 生效 ⇒ 其它 kind 的 result
	   与回执字节一字不变（同 inpaint 那一段的纪律）。 */
	if (kind === "upscale" && state.upscale !== undefined && state.upscale !== null) {
		const upscale = state.upscale;
		result.upscaleTarget = {
			targetMp: upscale.targetMp ?? null,
			boundPhs: upscale.boundPhs ?? [],
			sourceWidth: upscale.sourceWidth ?? null,
			sourceHeight: upscale.sourceHeight ?? null,
			multiplier: upscale.multiplier ?? null,
			shortEdge: upscale.shortEdge ?? null,
			shortEdgeFallback: upscale.shortEdgeFallback === true,
		};
		if (Array.isArray(upscale.notes) && upscale.notes.length > 0) {
			result.upscaleNotes = upscale.notes;
			result.upscaleNote = upscale.notes.join("；");
		}
	}
	/* 0.9.10 需求①（R1.e）：这一发经手的缩放节点与它的支持面要能进模型可见事实 —— R23 之后「先查后绑」
	   才是正路（七个 class 的算法与模式枚举各不相同）。resize-bindings 那一步只在图里真有缩放节点 / resize
	   绑定时才写 state.resize ⇒ 与缩放无关的条目，result 与回执字节一字不变（同上面 upscale / inpaint 两段）。
	   合法取值按节点自己那份给（modeOptions/algorithms/params[].options），不给模型一份全局枚举。 */
	if (state.resize !== undefined && state.resize !== null) {
		const resize = state.resize;
		if (Array.isArray(resize.nodes) && resize.nodes.length > 0) {
			result.resizeNodes = resize.nodes;
		}
		if (Array.isArray(resize.bound) && resize.bound.length > 0) {
			result.resizeBindings = resize.bound;
		}
		if (Array.isArray(resize.stale) && resize.stale.length > 0) {
			/* F-M1（t10 审查）：过期 / 拼错的绑定行单独端出来 —— bound 里只剩真落得下的行，否则模型只看到
			   「这条 ph 没写值」，看不到到底是哪条行、为什么落不进这张图、该怎么修。 */
			result.resizeStaleBindings = resize.stale;
		}
		if (Array.isArray(resize.notes) && resize.notes.length > 0) {
			result.resizeNotes = resize.notes;
			result.resizeNote = resize.notes.join("；");
		}
	}
	/* F-37: same discipline for the selection note — the field appears ONLY when the tag branch fired,
	   so a ★-default or explicitly-named run keeps byte-identical result and receipt bytes. */
	if (pickNote !== null) {
		result.pickNote = pickNote;
	}
	/* ---- 1.0.0 长期目标 M4（T20 #2）：这一步真换算过什么，得让调用方看见 --------------------------------
	   照上面 upscale / resize 那几段的先例：runtime 只挂【结构化字段】，渲染成回执散文归 index.js 那侧。
	   state.imageRefResolved 只有 resolve-image-references 那一步【真改了值】才存在 ⇒ 没有引用参与的一发，
	   result 与回执字节一字不变（五份 extras 段序钉与逐字节快照钉因此都不受影响）。
	   ⚠ 位置刻意排在 F-37 那段【之后】：0.9.10 的缩放投影块被 `verify-0.9.10-resize-runtime.mjs:396` 按
	   「注释到 F-37 为止」精确切块并钉了字符上限（那把上限防的就是顺手往那块里塞无关字段）。这一格是独立
	   一段投影，不往那块里塞 —— 挪进那块等于替别人拆守卫，下一轮要合并两段投影请连那枚切块钉一起改。 */
	if (Array.isArray(state.imageRefResolved) && state.imageRefResolved.length > 0) {
		result.imageRefs = imageRefsProjectionOf(state.imageRefResolved);
	}
	/* T2-A (t14): the preview-drop facts have to survive the aggregation or the whole T2 fix reads as a
	   silent disappearance: a workflow that ends on PreviewImage finishes "successfully" with an empty
	   Saved: line and no word about why. Summed across draws (3 draws × 1 preview artifact = 3), attached
	   ONLY when something was dropped, and consumed by index.js's drawSummary prose line — the delivery
	   counters above (files / artifacts / produced / inlineOnly) are untouched, so a dropped preview never
	   re-enters the totals the gallery prints (3/3 stays 3/3). */
	/* 0.7.1 需求⑤：跨抽汇总预览事实（3 张里 2 张超限就是两行）。字段只在非空时出现，
	   所以正常尺寸的一次生成，result 与回执的字节都跟 0.7.0 一样。 */
	const imagePreviewNotes = outcomes.flatMap((outcome) => outcome.imagePreviewNotes ?? []);
	const imagePreviews = outcomes.flatMap((outcome) => outcome.imagePreviews ?? []);
	if (imagePreviewNotes.length > 0) {
		result.imagePreviewNote = imagePreviewNotes.join("\n");
		result.imagePreviewNotes = imagePreviewNotes;
		result.imagePreviews = imagePreviews;
	}
	/* 0.8.0 需求①：跨抽汇总「大图可拖副本」的事实。同样只在非空时挂字段：
	   正常尺寸的一次生成，result 与回执的字节跟 0.7.8 一样。降级行才进 note，成功不需要说话
	   （徽标和资产行的 displayPath 自己会讲）。 */
	const imageThumbNotes = outcomes.flatMap((outcome) => outcome.imageThumbNotes ?? []);
	const imageThumbs = outcomes.flatMap((outcome) => outcome.imageThumbs ?? []);
	if (imageThumbNotes.length > 0) {
		result.imageThumbNote = imageThumbNotes.join("\n");
		result.imageThumbNotes = imageThumbNotes;
	}
	if (imageThumbs.length > 0) result.imageThumbs = imageThumbs;
	const previewDrop = aggregatePreviewDrops(outcomes);
	if (previewDrop !== null) {
		result.previewDropped = previewDrop.previewDropped;
		result.previewNote = previewDrop.previewNote;
		/* 0.9.7 反馈⑥：同一条 F-36 纪律 —— 只有这一轮真丢过「不是交付出口」的产物才多这一把键，
		   image/edit/outpaint/tts/video 那些正常轮次的 result 字节一个不变。 */
		if (previewDrop.nonSinkDropped > 0) result.nonSinkDropped = previewDrop.nonSinkDropped;
	}
	/* SPEC §3: the tool result carries the two-pass facts (panel + next-step call both read these) */
	if (kind === "video" && state.twoPassInfo) {
		result.twoPass = state.twoPassInfo.twoPass === true;
		/* 0.8.1 需求1: latentReserve is a fact about THIS run — did it leave a latent pass 2 can start
		   from — not about whether the authored graph happens to contain a Save+Load pair (the plugin
		   files the latent itself now). The panel and the 二采 entry read this, so a stage-1 run that
		   reserved has to report true; `latentMode` ("av" = two files, "plain" = one) tells the gallery
		   how many companions belong to this video. */
		result.latentReserve = stage2Requested
			? state.stage2?.latentReserve === true
			: outcomes.some((outcome) => outcome.latentReserved === true);
		const latentModeOfRun = stage2Requested ? state.stage2?.latentMode : outcomes.find((outcome) => outcome.latentMode)?.latentMode;
		if (latentModeOfRun) result.latentMode = latentModeOfRun;
		result.sidecars = outcomes.flatMap((outcome) => outcome.sidecars ?? []);
		/* SPEC §3/§4: the noise seed is the two-pass contract (stage 2 must replay it), so the tool
		   result states it next to `stage` instead of leaving the caller to dig through sidecars. */
		result.seeds = outcomes.map((outcome) => outcome.seed ?? null);
		result.seed = result.seeds[0];
		const warn = outcomes.find((outcome) => outcome.latentWarn)?.latentWarn;
		if (warn) result.latentWarn = warn;
		/* BUG1 (0.8.5 t4): 「本轮二采不可用」必须进回执正文，不能只躺在 latentWarn 字段里 —— 形态守卫
		   拦下的是「这轮根本没存潜空间，二采无从推进」，与普通降级读感不同。借用 previewNote 槽位
		   （drawSummary 把它排在 Saved: 之后的散文区；正常一轮没有 previewNote，result 字节不变；
		   video 一轮的 previewDrop 通常为空，真都命中时 previewDrop 优先，这里让位不覆盖）。 */
		if (!stage2Requested && outcomes.some((outcome) => outcome.latentShapeGuard === true) && typeof result.previewNote !== "string") {
			result.previewNote = "这轮一采没有预留潜空间：切点 latent 形态疑似音画一体（NestedTensor），这个切点上没有拆流节点可证已拆流（图上的拆流节点不在这条边上），核心 SaveLatent 接不住（会崩 'NestedTensor' object has no attribute 'contiguous'，ComfyUI nodes.py:558），为保住已出的视频没有自动挂预留支路；本轮二采不可用，如要二采请按同一噪波重跑一采后再推进。";
		}
		/* 0.8.5 t12: the injected-split success says so, and the prose coexists: the t4 guard note only
		   fires when the guard actually demoted (mutually exclusive with this branch by construction —
		   injectedSplit means the probe PASSED), the previewDrop note keeps priority (让位不覆盖), and
		   any other previewNote writer keeps its slot. Phrase it so the user knows stage 2 is now
		   AVAILABLE, not reserved-and-lost. */
		if (!stage2Requested && outcomes.some((outcome) => outcome.latentReserved === true) && state.latentPlan?.injectedSplit === true && typeof result.previewNote !== "string") {
			result.previewNote = "这个工作流的一采切点没有自带拆流节点，插件已在切点注入核心拆流节点（能力探测确认本机可用），音、画两路潜空间已分别落盘（视频半 .latent、音频半 .audio.latent，按 stem 命名）：本轮二采可用，推进时从这两路 latent 起跑，不会重跑一采。";
		}
		if (stage2Requested) {
			result.stage = 2;
			result.sourceVideo = state.stage2?.sourceVideoPath ?? null;
		} else if (state.twoPassInfo.twoPass) {
			result.stage = 1;
			if (state.stage1Bypassed?.length) result.bypassedNodes = state.stage1Bypassed;
			const note = stageOneResultNote(state, outcomes[0]);
			if (note) result.stage2Hint = note;
		}
	}
	/* t30 验收④ 根因 1 的最后一道网（源头已经在 lib/outpaint.js 的 resolveOutpaintGeometry 收尾处修掉了 —— geometry 不再塞
	   undefined 的 count）。工具返回值要过宿主的**无损 JSON** 校验：结构里剩一个 JSON 表示不出来的洞
	   （undefined 键 / NaN / ±Infinity / 循环引用）就整次调用判 ToolOutputError INVALID_TOOL_OUTPUT /
	   "value is not lossless JSON"，用户侧看到的就是「扩图一点」那次报错。makeJsonSafe 是
	   copy-on-write：干净的结果原样返回同一个引用（产物带里已发布的 files/artifacts/attachments 记录
	   不会被换掉），真有洞才产副本 ⇒ 现有一切干净路径的字节与引用同一性都不变。只作用在交给宿主的
	   result 上，不动内部图结构（state.graph / outcomes 那份不经过这里）。
	   写成「赋回 result 再由下一行交给宿主」（而不是把函数调用直接塞进 return）是为了让
	   tests/verify-preview-output.mjs 那条「聚合层的说明挂在末尾那条 return 之前」的字面量契约继续成立。 */
	result = makeJsonSafe(result);
	return result;
}

/* One attempt = one private copy of the graph (injection writes into it), one ComfyUI
   prompt, one progress job (fresh id every round, per SPEC-assets.md §11.2: the job bus
   keys its Map by it), one landing directory. */

/* ---------------------------------------------------------------------------
 * The per-call half of the pipeline: what the loaded graph and the tool parameters are
 * turned into before anything is submitted — save-path rewrite, parameter merge, size
 * resolution with the §5 stop gate and the §6 selector hand-off, uploads, draw count,
 * landing directory, capability probe. Runs once per tool call, not once per draw.
 * The statements were moved verbatim: reads are destructured from `state`, only the
 * tracked locals are written back, and every step keeps the guard the original code
 * had — so the order, the behaviour and each error message are unchanged.
 * @hook:run-step — a new feature appends one { id, applies?, run(state) } entry here.
 */
/* exported for the tests: the prepare-phase order is part of the contract (SPEC §1 + §2), and a
   step list is cheaper to assert than a behaviour matrix. */
/* SPEC-workflow-tags §8a: the ComfyUI-side prefix carries the kind and the entry name, so the
   landed file is `<name>_00001_.png` (the plugin's own tmp store path is independent of this;
   the prefix only makes the files identifiable in ComfyUI's history and in the host tmp dir). */
const SAVE_PREFIX_ROOT = "dsh-comfyui";

/** `<root>/<kind>/<stem>` — the stem is the entry name, sanitised to the same ASCII alphabet. */
function savePrefixOf(state) {
	return `${SAVE_PREFIX_ROOT}/${state?.kind ?? "image"}/${saveStemOf(state?.entry?.name)}`;
}

/** 那段 stem 的【唯一】清洗规则（0.9.10 需求7：temp 落盘改名要逐字节复刻 rewriteSavePaths 写进图里的
   那一段，所以两侧读同一个函数，不各写一份正则）。 */
export function saveStemOf(entryName) {
	return String(entryName ?? "upload").replace(/[^A-Za-z0-9._-]/g, "_") || "upload";
}

/* ── 0.9.10 需求7（R7）：不保留副本时的落盘改名 ──────────────────────────────────────────
   为什么不保留副本时名字「没生效」：rewriteSinksForTempDelivery（lib/workflows.js）把出口节点
   整包换成核心 PreviewImage / PreviewAudio，而这两个类【没有 filename_prefix 输入】—— ComfyUI 侧
   nodes.py 里 `class PreviewImage(SaveImage)` 把 output_dir 钉成 get_temp_directory()，并给名字追加
   `_temp_<5 个随机字母>`，于是交回的名字是 `ComfyUI_temp_oimpn_00001_.png`。插件过去把这枚名字原样
   落盘（saveUnique 只加 `-dshN` 碰撞后缀，从不改名）⇒ 前缀机制被整体绕过，用户看到的就是「重命名没生效」。
   修法只落在落盘那一步：按输出副本模式本来会写的名字（`<条目 stem>_<counter>_.<ext>`，也就是
   folder_paths.get_save_image_path 自己的形状）重建本地名，ComfyUI 的 counter 数字与扩展名原样保留，
   碰撞仍交给 saveUnique。谁该改名不靠猜名字，靠插件自己写的两条事实：
     ① 产图节点带 properties.dshTempSink —— 只有 rewriteSinksForTempDelivery 会写这枚标记，所以
        VHS_VideoCombine（保 class、prefix 本来就生效）、作者自写的 SaveLatent、核心视频出口全都不在
        射程内；保留副本模式下这枚标记根本不存在 ⇒ 那条分支一字节都不动。
     ② 名字尾部仍是 ComfyUI 的 `_<数字>_` counter 段 —— 形状不合预期就原样留着，不把它改成谁也认不出的名字。
   sidecar（artifactSidecarPath）、缩略图副本（thumbPathFor / thumbForOrigin）、TTS 友好名
   （renameAudioForVoice 连 `<stem>.json` 一起搬）都由最终落地名派生 ⇒ 一起跟着走，不必各改一处。 */
/* ComfyUI 的名字口径：folder_paths.get_save_image_path 交出 basename(prefix) 作为 `filename`，节点再拼
   `f"{filename}_{counter:05}_.png"`（nodes.py:1719，图像/预览图像带尾下的 `_`），音频走
   AudioSaveHelper 拼 `f"{filename}_{counter:05}.{format}"`（comfy_api/latest/_ui.py:288，【没有】尾下划线）。
   所以这里只替换「counter 段之前」那一截，counter 与它的分隔形状原样保留 ⇒ temp 模式下的落盘名与保留副本
   模式下 ComfyUI 自己写出的那个 basename 同形（图像逐字节一致）。位数下限取 4 而不是 1：ComfyUI 的 counter 是
   `%05d`（够不到 5 位也补到 5），VHS 一类是 4 位；把下限压到 1 会把 `photo_2026_01_02.png` 这种【没有 counter】
   的用户名误判成 counter 尾巴（标记闸门本来也只放行插件自己换出来的出口，这里是第二道形状闸）。 */
const TEMP_LANDED_COUNTER_RE = /_\d{4,10}_?$/;

/* temp 交付名里那段 ComfyUI 自己的噪声（`ComfyUI_temp_<5 随机>_`）。0.9.9 靠 filename_prefix 把这一整段
   从源头消掉，temp 模式改出口后它又回来了（0.9.10 需求⑦）。产物出口走 tempSinkLandedName 的整名替换，
   debug 探针只需要认出它（见 debugProbeStem），两处共用同一枚字面量，别再各写一份。 */
const TEMP_LANDED_NOISE_PREFIX = "ComfyUI_temp_";

/* F-R7-2（1.0.0 t6，登记 `docs/0.9.x-backlog.md`，出处 `docs/0.9.10-review-r8-followup.md` §F-R7-2）：
   计数器尾段认不出来时，以前【原样留着】—— 于是 `ComfyUI_temp_<5 随机>_…` 那串噪声会直接落进产物目录与回执
   `Saved:`（正是 0.9.10 需求⑦ 要消掉的东西），debug 步骤图也是同一形状；而 debug 那一路里同一拍、同步名同抽数的
   两颗探针会撞成同一个名字，只能靠 `saveUnique` 的 `-dshN` 区分（排查时看不出那两行是谁的）。
   兜底口径：给【带 `ComfyUI_temp_` 噪声前缀】的名字补一段原名的短哈希（FNV-1a 32 位转 base36，稳定可复现，
   同一次运行里同名 → 同哈希），换 stem 但不把辨识段删空。
   ⚠ 闸门仍是【前缀】而不是「任何名字」：没有这串前缀的名字（作者自己接的出口、VHS 的 `tmp_00001-audio.mp4`、
   用户文件名 `photo_2026_01_02.png`、测试喂的 `out_00001.png`）一律照旧原样 —— 猜不出就不改，
   tests/verify-0.9.10-temp-rename.mjs §2 那三条形状钉（无扩展名 / VHS / 日期尾巴）靠的就是这条边界。 */
const TEMP_LANDED_FALLBACK_HASH_LEN = 6;

/** 原名尾段的稳定短哈希（不引 node:crypto：这只是命名用的辨识段，不是安全散列）。 */
function tempLandedFallbackTail(stem) {
	let h = 0x811c9dc5;
	for (let i = 0; i < stem.length; i += 1) {
		h ^= stem.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return `_${h.toString(36).padStart(TEMP_LANDED_FALLBACK_HASH_LEN, "0").slice(0, TEMP_LANDED_FALLBACK_HASH_LEN)}`;
}

/** 该产物在 temp 模式下的落盘名；null = 原样用 ComfyUI 交回的名字（保留副本 / VHS / latent / 形状不合）。 */
export function tempSinkLandedName({ graph, nodeId, filename, entryName }) {
	if (!isPluginTempSinkNode(graph?.[String(nodeId ?? "")])) return null;
	const name = String(filename ?? "");
	const ext = extname(name);
	if (ext === "") return null;
	const base = basename(name, ext);
	const tail = TEMP_LANDED_COUNTER_RE.exec(base);
	if (tail === null) {
		// F-R7-2：认不出计数器只在这名字确实是插件 temp 出口那一族时兜底，否则照旧原样。
		if (!base.startsWith(TEMP_LANDED_NOISE_PREFIX)) return null;
		return `${saveStemOf(entryName)}${tempLandedFallbackTail(base)}${ext}`;
	}
	return `${saveStemOf(entryName)}${tail[0]}${ext}`;
}

/**
 * 落盘前就地改掉 item.filename —— 交回的名字就是它落盘的名字（saveUnique 只补碰撞后缀），所以下面
 * files / artifacts / seed sidecar / 缩略图 / 回执 Saved: 会自动用上插件名，不需要各改一处。
 * 只在 downloadView 已经取完字节之后调用：/view 仍然按 ComfyUI 自己的文件名取图。
 * 命中时返回新名（测试与调用方可观察），否则返回 null。改名不写回执：`Saved:` 里出现的就是新名，
 * 这就是用户要的那一条（0.9.9 之前那里出现的是 `ComfyUI_temp_xxxxx_00001_.png`）。
 */
function applyTempSinkLandedName(graph, entryName, item) {
	const landed = tempSinkLandedName({ graph, nodeId: item.nodeId, filename: item.filename, entryName });
	if (landed === null || landed === item.filename) return null;
	item.filename = landed;
	return landed;
}

/** 0.9.10 t23（t12 复核 F-R7-1）：debug 步骤探针的 stem。
 *  探针走的是 PreviewImage / MaskToImage，这两类出口【无论】用户选哪种输出模式都写进 ComfyUI 的 temp 目录
 *  （它们根本没有 filename_prefix 这条通道）⇒ 交回的名字永远是 `ComfyUI_temp_<5 随机>_<counter>_.png`。
 *  这里把 counter 段之前那一截换成【与最终资产同一个口径】的 stem（saveStemOf，跟 tempSinkLandedName 共用清洗
 *  与 counter 正则），counter 与尾下划线原样保留 ⇒ 步骤图与那一抽的正式产物只差 `dshdbg-<step>` 前缀，
 *  同一抽的产物与它的步骤图在面板里排在一起、一眼对得上。
 *  这里刻意【不】走 applyTempSinkLandedName：那条闸门的判据是「出口是插件换出来的交付出口」（dshTempSink），
 *  探针不是交付出口（它不进抽数计数，也不该被当成产物），而 tests/verify-0.9.10-temp-rename.mjs §5 就把
 *  「debug 落盘那段不许调它」钉成断言（步骤名是排查坐标）。
 *  名字不是 temp 形状（作者自己接的 PreviewImage、测试里喂的 out_00001.png）⇒ 原样返回：猜不出名字就不改名字。
 *  条目名取不到时兜底词用 probe（不是 saveStemOf 自己的 upload —— 那会把步骤图冒充成「用户上传」）。 */
/* 导出只为离线套件可测（tests/verify-0.9.10-temp-rename.mjs §2b 直接喂畸形 temp 名验兜底）；
   它不进工具清单、不是路由，运行时调用点仍只有下面那一处。 */
export function debugProbeStem({ filename, entryName }) {
	const name = String(filename ?? "");
	const ext = extname(name);
	const stem = basename(name, ext);
	if (!stem.startsWith(TEMP_LANDED_NOISE_PREFIX)) return stem;
	const entryStem = typeof entryName === "string" && entryName !== "" ? saveStemOf(entryName) : "probe";
	const tail = TEMP_LANDED_COUNTER_RE.exec(stem);
	// F-R7-2：畸形 temp 名（没有 4–10 位计数器）以前会把整段噪声原样带出去 ⇒ 换成条目 stem + 原名短哈希，
	// 同一步同一抽的两颗探针不再只能靠 saveUnique 的 -dshN 区分。
	if (tail === null) return `${entryStem}${tempLandedFallbackTail(stem)}`;
	return `${entryStem}${tail[0]}`;
}

/** Per-kind megapixel/multiple, resolved the same way for image, edit and video.
 *
 * T4 (0.6.0 需求⑦): the megapixel half may now be pinned by the entry itself (`settings.perWorkflow`),
 * and it is resolved by ONE helper — effectiveEntrySettings from lib/settings.js — which is also what
 * the panel row (storeRow), comfy_inspect and the catalogue's ` [mp= count=]` fragment read. A number
 * shown anywhere in the product therefore IS the number the graph gets. `multiple` (the alignment
 * step) deliberately stays global: an entry override carries megapixels and draw count only, and the
 * step is a property of the checkpoint's latent tiling, not of the workflow.
 *
 * @param {object} config
 * @param {string} kind
 * @param {{settings?: object|null, kind?: string}|null} [entry] the resolved store entry
 */
function sizeDefaultsOf(config, kind, entry = null) {
	const settings = settingsOf();
	const effective = entry ? effectiveEntrySettings(settings, config, entry) : null;
	if (kind === "video") {
		return { mp: effective?.mp ?? settings.resolveVideoMp(config.videoMp), multiple: settings.resolveVideoMultiple(config.videoMultiple) };
	}
	if (kind === "edit") {
		return { mp: effective?.mp ?? settings.resolveEditMp(config.editMp), multiple: settings.resolveEditMultiple(config.editMultiple) };
	}
	if (kind === "upscale") {
		/* 0.9.9 需求②: 这一类的 mp 是【放大完成后的目标面积】，走 UPSCALE_KEYS 那把独立的尺子（2K–16.777），
		   不是 imageMp 那族（0.5–4 会把 4K 夹回 4 MP）。落到这一支不是为了给 selector-inject / size-defaults
		   用（两步都对 upscale 关着门），而是为了【任何后来者问到这一类的 mp 时，答案只能是同一把尺子】。
		   multiple 在这一类没有落点（SeedVR2 两条链都不做宽高对齐），所以给 null，不给 imageMultiple —
		   别让人以为有个可用的对齐步。 */
		return { mp: effective?.mp ?? settings.resolveUpscaleMp(config.upscaleMp), multiple: null };
	}
	return { mp: effective?.mp ?? settings.resolveImageMp(config.imageMp), multiple: settings.resolveImageMultiple(config.imageMultiple) };
}

/* Loader classes whose media input the reference slots drive, and the parameter that fills each
   binding's placeholder (SPEC-video-twopass.md §1: image_path/image2..4, video1/2, audio1/2). */
const REF_MEDIA_LOADERS = new Map([
	["LoadImage", "image"],
	["VHS_LoadVideo", "video"],
	["LoadAudio", "audio"],
]);
const PH_TO_PARAM = new Map([
	["image_name", "image_path"],
	["image_name2", "image2"],
	["image_name3", "image3"],
	["image_name4", "image4"],
	["video_name", "video1"],
	["video_name2", "video2"],
	["audio_name", "audio1"],
	["audio_name2", "audio2"],
]);

/** A loader's media value counts as empty: blank, or ComfyUI's "None" placeholder. */
function isEmptyMedia(value) {
	if (typeof value !== "string") return value === undefined || value === null;
	const text = value.trim();
	return text === "" || /^none$/i.test(text);
}

/**
 * SPEC-video-twopass.md §1: a reference slot the caller did not fill must not reach ComfyUI.
 * `LoadImage.image`, `VHS_LoadVideo.video` and `LoadAudio.audio` are combo inputs whose value is
 * validated before the graph runs — an author's "None"/"" placeholder (or a binding whose
 * parameter was never supplied) makes the whole run fail with a node_errors rejection, even
 * though the slot is optional. So: drop every empty loader the caller did not supply, remove the
 * links that pointed at it, and compact the remaining `ref_*_N` keys so ComfyUI sees a dense
 * slot list (a hole in the numbering is rejected as an unknown input name in some builds).
 */
export function dropEmptyReferenceMedia(graph, entry, params) {
	if (!isApiGraphLike(graph)) return [];
	const bindings = Array.isArray(entry?.bindings) ? entry.bindings : [];
	const supplied = new Set();
	for (const [placeholder, param] of PH_TO_PARAM) {
		if (params?.[param] !== undefined) supplied.add(placeholder);
	}
	const phBySlot = new Map();
	for (const binding of bindings) {
		if (typeof binding?.node === "string" && typeof binding?.input === "string") phBySlot.set(`${binding.node}|${binding.input}`, binding.ph);
	}
	const dropped = [];
	for (const [nodeId, node] of Object.entries(graph ?? {})) {
		const input = REF_MEDIA_LOADERS.get(String(node?.class_type ?? ""));
		if (!input) continue;
		if (!isEmptyMedia(node?.inputs?.[input])) continue;
		const placeholder = phBySlot.get(`${nodeId}|${input}`);
		if (placeholder && supplied.has(placeholder)) continue; // the binding fills it after injection
		dropped.push(nodeId);
	}
	if (dropped.length === 0) return [];
	const dead = new Set(dropped);
	for (const node of Object.values(graph ?? {})) {
		const inputs = node?.inputs;
		if (!inputs || typeof inputs !== "object") continue;
		for (const [key, value] of Object.entries(inputs)) {
			if (Array.isArray(value) && dead.has(String(value[0]))) delete inputs[key];
		}
	}
	for (const nodeId of dead) delete graph[nodeId];
	compactRefKeys(graph);
	return dropped;
}

/**
 * t29 (0.6.2): ComfyUI exports a custom node this install does not have as a node with
 * `inputs` (and usually an empty `_meta.title`) but NO `class_type` — the plugin now stores,
 * lists and edits such a graph instead of refusing the import, but it must never run one of
 * those nodes. This is the materialization-time half of that promise, and it mirrors how
 * `dropEmptyReferenceMedia` above works (mutates `graph` in place, returns what it removed):
 *   1. seed a closure from every node `isDeliverySinkNode` accepts and walk it backwards
 *      through links — that is exactly the set of nodes a delivery actually needs;
 *   2. an opaque node OUTSIDE that set is dead weight (an uninstalled preview node, a
 *      half-pasted chain): delete it together with every link that pointed at it → `dropped`;
 *   3. if a node that SURVIVES still reads an input from any opaque node — one that was
 *      needed, or one dropped because its only consumer was itself droppable — the run would
 *      silently deliver a value ComfyUI never produced, so the caller must not submit:
 *      `blockers` names each site as {node, input, opaque}.
 * A graph with no deliverable sink at all needs nothing, so every opaque node in it is
 * dropped and the run ends in the §t4 "no outputs" answer rather than an unknown-node error.
 */
export function dropUnneededOpaqueNodes(graph) {
	const dropped = [];
	const blockers = [];
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return { graph, dropped, blockers };
	const opaque = new Set(opaqueNodesOf(graph));
	if (opaque.size === 0) return { graph, dropped, blockers };
	/* 1. producer closure of the deliverable sinks (class-agnostic on the way: an intermediate
	   node with a class_type is needed even when the plugin has no idea what it does). */
	const needed = new Set();
	const queue = [];
	for (const [id, node] of Object.entries(graph)) {
		if (!isDeliverySinkNode(node)) continue;
		needed.add(id);
		queue.push(id);
	}
	while (queue.length > 0) {
		const inputs = graph[queue.shift()]?.inputs;
		if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) continue;
		for (const value of Object.values(inputs)) {
			if (!Array.isArray(value) || value.length < 1) continue;
			const producer = String(value[0]);
			if (needed.has(producer) || !Object.hasOwn(graph, producer)) continue; // dangling author link: nothing to need
			needed.add(producer);
			queue.push(producer);
		}
	}
	/* 2. drop the opaque nodes no delivery depends on. */
	const removed = new Set();
	for (const id of opaque) {
		if (needed.has(id)) continue;
		removed.add(id);
		dropped.push(id);
	}
	if (removed.size > 0) {
		for (const node of Object.values(graph)) {
			const inputs = node?.inputs;
			if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) continue;
			for (const [key, value] of Object.entries(inputs)) {
				if (Array.isArray(value) && removed.has(String(value[0]))) delete inputs[key];
			}
		}
		for (const id of removed) delete graph[id];
	}
	/* 3. one rule covers both readings of 「保留节点仍依赖被剔除节点的输入」: a surviving wire
	   into an opaque id (kept because it was needed, or already removed) is a blocked run. */
	for (const [nodeId, node] of Object.entries(graph)) {
		const inputs = node?.inputs;
		if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) continue;
		for (const [key, value] of Object.entries(inputs)) {
			if (!Array.isArray(value) || value.length < 1) continue;
			if (opaque.has(String(value[0]))) blockers.push({ node: nodeId, input: key, opaque: String(value[0]) });
		}
	}
	return { graph, dropped, blockers };
}

/** The one wording for 「这张图里还有跑不了的节点」 — shared by the prepare step and submitPrompt. */
function opaqueBlockedMessage(ids, blockers) {
	const listed = ids.map((id) => `#${id}`).join("、");
	const tail = "插件不会把缺 class_type 的节点发给 ComfyUI：它会被 /prompt 判成未知节点类型，整次运行一起失败。请装好对应的自定义节点后重新导出工作流，或在面板里打开这个条目，删掉这些节点／连线后保存。";
	if (blockers.length === 0) {
		return `工作流里仍有 ${ids.length} 个节点缺 class_type（这台 ComfyUI 没有安装对应的自定义节点）：${listed}。${tail}`;
	}
	const sites = blockers.slice(0, 4).map((b) => `#${b.opaque} → #${b.node}.${b.input}`).join("；");
	const more = blockers.length > 4 ? `；另有 ${blockers.length - 4} 处未列出` : "";
	return `工作流里有 ${ids.length} 个节点缺 class_type（这台 ComfyUI 没有安装对应的自定义节点），而交付结果依赖它们的输出：${sites}${more}。${tail}`;
}

/** Re-number `ref_images.ref_image_N` / `ref_videos…` / `ref_audios…` to 0..n-1 after a drop. */
function compactRefKeys(graph) {
	for (const node of Object.values(graph ?? {})) {
		const inputs = node?.inputs;
		if (!inputs || typeof inputs !== "object") continue;
		const rows = [];
		for (const key of Object.keys(inputs)) {
			const match = /^(ref_[a-z]+)\.(ref_[a-z]+)_(\d+)$/.exec(key);
			if (!match) continue;
			rows.push({ key, group: match[1], base: match[2], index: Number(match[3]), value: inputs[key] });
		}
		if (rows.length === 0) continue;
		const groups = new Map();
		for (const row of rows) {
			delete inputs[row.key];
			if (!groups.has(row.group)) groups.set(row.group, []);
			groups.get(row.group).push(row);
		}
		for (const [group, list] of groups) {
			list.sort((a, b) => a.index - b.index).forEach((row, position) => {
				inputs[`${group}.${row.base}_${position}`] = row.value;
			});
		}
	}
}

/** Minimal graph guard for the pure helpers above (workflows.js `isApiGraph` needs a non-empty). */
function isApiGraphLike(graph) {
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return false;
	return Object.values(graph).some((node) => node !== null && typeof node === "object" && typeof node.class_type === "string");
}

/**
 * SPEC-video-twopass.md §4: a stage-2 run replays the whole graph, so the one-pass movie comes
 * back along with the second-pass one and would show up as a second (uncaptioned) asset. Cut the
 * one-pass sinks out of the graph before the attempt: everything that is not downstream of the
 * stage-2 sampler chain is a first-pass artifact for this run.
 */
function pruneStageOneOutputs(graph, info) {
	if (!info?.twoPass) return [];
	const sinks = stageTwoSinkNodes(graph, info);
	const removed = [];
	for (const [nodeId, node] of Object.entries(graph ?? {})) {
		const classType = String(node?.class_type ?? "");
		if (!/^(VHS_VideoCombine|SaveAnimatedWEBP|SaveImage|PreviewImage)$/.test(classType)) continue;
		if (sinks.has(String(nodeId)) || producerChain(graph, nodeId).some((id) => sinks.has(id))) continue;
		delete graph[nodeId];
		removed.push(nodeId);
	}
	return removed;
}

/* F-36 (real device, session-4697769b — captain's forensics): a refusal that demands what the
   call ALREADY contains is a dead end. Three consecutive comfy_generate calls:
     1) {aspectRatio:"4:3"}                                  → refused (correct: no size to size with)
     2) {workflow:"qwen2.1", size:"1152x864", aspectRatio:"4:3"} → refused, still telling the caller
        `… — use size "1152x864" instead (4:3 at 1.5 MP, aligned to 32)` — i.e. quoting the size it
        had just been given, which is exactly what F-35's advice had made it send
     3) {workflow:"qwen2.1", size:"1152x864"}                → succeeded
   The model burned another round to comply with advice it had already complied with. So when an
   entry has NO `aspect_ratio` slot and the call supplies BOTH an explicit size and an
   aspectRatio, the redundancy is now RESOLVED rather than rejected: within
   ASPECT_RATIO_SIZE_TOLERANCE the explicit size is what lands, `aspect_ratio` is dropped, and the
   drop is reported in the receipt (foldRedundantAspectRatio returns the note — a parameter
   silently disappearing is the bug class this whole pre-flight was written against, so it must
   never be silent). A real disagreement is still refused, now with a message that names BOTH
   numbers and the size the asked ratio actually needs. Only harness-supplied params are examined
   — same rule as assertAspectRatioSlot: entry defaults are the author's business. */
/* 2% is wide enough to absorb alignment rounding (a pair snapped to `multiple` drifts a little)
   and tight enough that every genuine composition change still gets a refusal. Across the
   ASPECT_RATIOS tokens the only pair closer than this is 21:9 (2.333) vs 2.35:1 (2.35) — 0.7%,
   two pixel rows at 1 MP, so folding those is the right call; the next-closest gap is 4:3 vs 3:2
   at 12.5%. Written as a constant (no new settings key): this is a parser tolerance, not a knob
   the user tunes.
   F-14a: this is now the SAME constant `defaultWH` fits its suggestion to
   (`RATIO_FIT_TOLERANCE` in lib/pixels.js), re-exported rather than restated. Restating it was
   how the plugin ended up refusing the very size its own conflict message recommended: the
   message trusted a number computed under a different (looser) rule than the fold applies. */
export const ASPECT_RATIO_SIZE_TOLERANCE = RATIO_FIT_TOLERANCE;

function gcd2(a, b) {
	let x = Math.abs(Math.trunc(a));
	let y = Math.abs(Math.trunc(b));
	while (y !== 0) {
		const next = x % y;
		x = y;
		y = next;
	}
	return x === 0 ? 1 : x;
}

/** The size's OWN ratio as the caller would have typed it: "1024x1024" → "1:1",
    "1152x864" → "4:3". gcd reduction keeps it readable; a decimal tail handles odd
    pairs (1632x928 → 51:29 still beats "1.759:1", and past 64 per side the decimal
    form is the honest one). */
function sizeRatioLabel(w, h) {
	if (Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0) {
		const g = gcd2(w, h);
		const rw = w / g;
		const rh = h / g;
		if (rw <= 64 && rh <= 64) return `${rw}:${rh}`;
	}
	return `${Number((w / h).toFixed(3))}:1`;
}

/** Percent with a sensible number of digits: 0.71%, 1.6%, 12.5%. Used only in messages. */
function ratioPct(x) {
	const pct = Math.abs(x) * 100;
	return `${pct < 1 ? pct.toFixed(2) : pct.toFixed(1)}%`;
}

/**
 * F-14a: the ONE sizing helper behind every `size` the plugin tells the caller to type — the
 * conflict message in foldRedundantAspectRatio and the F-35 advice in aspectRatioSizeAdvice.
 * It runs the panel's own arithmetic (defaultWH against the kind's resolved mp/multiple) and
 * then CHECKS its own answer against ASPECT_RATIO_SIZE_TOLERANCE, because a suggestion this
 * plugin would itself refuse is worse than no suggestion at all. That loop was real: the
 * conflict message recommended 1344x736 for 16:9 at 1 MP (2.72% off, both edges snapped
 * independently), the caller typed exactly that, and the fold rejected it — then suggested
 * the same number again. `withinTolerance: false` therefore means "say so, do not sell it".
 *
 * @returns {{ width: number, height: number, mp: number, multiple: number, ratioError: number,
 *            withinTolerance: boolean, sizeLabel: string, ratioLabel: string }}
 */
function sizeForRatio(kind, config, asked, entry = null) {
	// T4 (0.6.0 需求⑦): the entry is threaded so the suggested size is computed at the megapixel the
	// run WOULD use for this entry (its own override when it opted in), not at the global number —
	// the advice a model gets from a per-workflow entry has to be the size that entry can actually
	// take. `entry === null` keeps 0.5.0's global-only arithmetic byte-identical.
	const { mp, multiple } = sizeDefaultsOf(config ?? {}, kind, entry);
	const fit = defaultWH(mp * 1e6, asked, multiple, ASPECT_RATIO_SIZE_TOLERANCE);
	const ratioError = typeof fit.ratioError === "number"
		? fit.ratioError
		: Math.abs(fit.width / fit.height - asked) / asked;
	return {
		width: fit.width,
		height: fit.height,
		mp,
		multiple,
		ratioError,
		withinTolerance: ratioError <= ASPECT_RATIO_SIZE_TOLERANCE,
		sizeLabel: `${fit.width}x${fit.height}`,
		ratioLabel: sizeRatioLabel(fit.width, fit.height),
	};
}

/** Shown when the alignment step is coarser than the ratio budget can absorb (e.g. multiple 256
    at 0.5 MP): the honest version of "here is the size you wanted". */
function coarseAlignmentNote(askedLabel, fix) {
	return `no size aligned to ${fix.multiple} keeps ${askedLabel} within ${ratioPct(ASPECT_RATIO_SIZE_TOLERANCE)} at ${fix.mp} MP — the closest this alignment step allows is "${fix.sizeLabel}" (${ratioPct(fix.ratioError)} off). Lower the alignment step (imageMultiple / editMultiple / videoMultiple in the panel) or pass a size you can live with`;
}

/**
 * The F-36 fold. Returns the receipt note when `aspect_ratio` was redundant and has been
 * DELETED from `params` (the caller's own object, so the merge, the injection and the seed
 * sidecar all stop carrying it — a stage-2 video replay therefore does not re-hit this
 * refusal), or null when this call is not the fold case (and the caller must then run
 * assertAspectRatioSlot, whose behaviour is untouched).
 *
 * Deliberately a separate function, and called BEFORE assertAspectRatioSlot in the
 * "aspect-ratio-slots" step: the fold is the acceptance path and the assertion is the
 * refusal path. Keeping them in one function would let a future edit "simplify" the
 * acceptance back into the dead end this task exists to close — tests/verify-slots.mjs
 * pins the source order for exactly that reason.
 */
export function foldRedundantAspectRatio(entry, params, config) {
	if (params?.aspect_ratio === undefined) return null;
	const kind = entry?.kind;
	/* outpaint/tts have no pixel-size semantics, so there is nothing to match the ratio against */
	if (kind !== "image" && kind !== "edit" && kind !== "video") return null;
	const names = slotNames(deriveSlots(entry?.json ?? null, entry?.bindings));
	/* the entry has a real aspect_ratio slot: both parameters are meaningful, nothing to fold */
	if (names.includes("aspect_ratio")) return null;
	const width = Number(params.width);
	const height = Number(params.height);
	/* no explicit size on this call → the F-35 arithmetic advice path is the right one */
	if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
	/* the size has no slot to land on either: the existing refusal says so, in those words */
	if (!names.includes("width") || !names.includes("height")) return null;
	const ratio = parseAspectToken(params.aspect_ratio);
	if (ratio === null) return null; // unparsable token → keep the wording that names the entry's slots
	const asked = ratio.w / ratio.h;
	const askedLabel = `${ratio.w}:${ratio.h}`;
	const sizeLabel = `${width}x${height}`;
	const givenLabel = sizeRatioLabel(width, height);
	if (Math.abs(width / height - asked) / asked <= ASPECT_RATIO_SIZE_TOLERANCE) {
		delete params.aspect_ratio;
		return `note: aspectRatio "${askedLabel}" was ignored — the entry has no aspect_ratio slot; explicit size "${sizeLabel}" (${givenLabel}) matches it and was used.`;
	}
	/* Genuine conflict: name both numbers, and hand over the size the ASKED ratio needs —
	   computed by sizeForRatio, i.e. the same arithmetic the panel runs AND the same tolerance
	   this fold applies, so the suggested size cannot be a size we would refuse (F-14a). When
	   the alignment step makes an in-tolerance size impossible, the message says that instead
	   of quoting a number the caller would have to fight about. */
	const fix = sizeForRatio(kind, config, asked, entry);
	const actionable = fix.withinTolerance
		? `pass "size" alone with "${fix.sizeLabel}" for ${askedLabel}`
		: coarseAlignmentNote(askedLabel, fix);
	throw new Error(
		`aspectRatio "${askedLabel}" conflicts with size "${sizeLabel}" (${givenLabel}) and workflow "${entry?.name}" (${kind}) has no aspect_ratio slot: ${actionable}, or drop aspectRatio to keep ${sizeLabel}`,
	);
}

/**
 * Requirement 12's pre-flight: a tool-supplied `aspectRatio` is only real when the
 * resolved entry actually carries an `aspect_ratio` slot. Entry defaults are NOT
 * policed — a pinned `defaults.aspect_ratio` is the entry author's choice and is
 * enforced by the constraint block in the tool schemas — so this checks the value
 * the harness passed (state.params), never the merged/defaults-supplied one.
 *
 * Exported (not inlined in the step) so tests/verify-slots.mjs can pin the exact
 * wording: the sentence is a fix instruction, not a failure report, and the user
 * has to be able to act on it without re-reading the catalogue.
 *
 * F-35 (real device, two failures in a row): the sentence used to stop at "compute
 * width/height from the ratio and the configured megapixels instead", and the model
 * did the arithmetic wrong — first a call with `aspectRatio` only, then one with a
 * hand-picked `size` that was not even aligned. So the refusal now does the
 * arithmetic itself: `aspectRatioSizeAdvice` runs the SAME conversion the panel runs
 * for an omitted `size` (defaultWH in lib/pixels.js against the kind's resolved
 * mp/multiple), which means the suggested size is by construction one the downstream
 * accepts. `config` is optional — without it the settings defaults apply, exactly as
 * a call that passes no config would.
 *
 * F-14a: that arithmetic goes through `sizeForRatio`, which re-checks the pair against
 * ASPECT_RATIO_SIZE_TOLERANCE before it is printed. Both advice sites (here and the conflict
 * message in foldRedundantAspectRatio) call that one helper — two independent roundings is how
 * the plugin came to recommend a size it then refused.
 */
export function assertAspectRatioSlot(entry, params, config) {
	if (params?.aspect_ratio === undefined) return;
	const slots = deriveSlots(entry?.json ?? null, entry?.bindings);
	if (slotNames(slots).includes("aspect_ratio")) return;
	throw new Error(
		`aspectRatio cannot be applied to workflow "${entry?.name}" (${entry?.kind}): its slots are ${slotsLabel(slots, 20)}; compute width/height from the ratio and the configured megapixels${aspectRatioSizeAdvice(slots, entry?.kind, params?.aspect_ratio, config, entry)}`,
	);
}

/** "16:9" / "16:9 (Widescreen)" / "2.35:1" -> { w, h }, or null when unparsable. */
export function parseAspectToken(value) {
	const match = String(value ?? "").trim().match(/^(\d+(?:\.\d+)?)\s*[:x×*]\s*(\d+(?:\.\d+)?)/);
	if (match === null) return null;
	const w = Number(match[1]);
	const h = Number(match[2]);
	if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
	return { w, h };
}

/**
 * The actionable tail of the aspectRatio refusal. Two cases, and the difference is the whole
 * point: an entry that binds width/height CAN take the replacement the caller needs, so name
 * the exact pixel pair; an entry that binds neither cannot take a `size` at all (a value with
 * no slot to land on is dropped in total silence — the bug lib/slots.js was written for), so
 * the advice there is the opposite: pass no size, or pick an entry that binds them.
 */
export function aspectRatioSizeAdvice(slots, kind, aspectRatioValue, config, entry = null) {
	const names = slotNames(slots);
	const ratio = parseAspectToken(aspectRatioValue);
	const sizeable = names.includes("width") && names.includes("height") && (kind === "image" || kind === "edit" || kind === "video");
	if (!sizeable || ratio === null) {
		return "; this entry does not bind BOTH width and height, so a `size` would be dropped just as silently — omit both `aspectRatio` and `size` (the graph's own pixel size wins), or pick an entry whose slots list width and height";
	}
	const fix = sizeForRatio(kind, config, ratio.w / ratio.h, entry);
	/* The suggestion has to survive the plugin's own tolerance check — otherwise this is the
	   F-14a loop again (advice → caller obeys → refusal → same advice). Out-of-tolerance numbers
	   are reported as what they are: the closest the alignment step allows, not the ratio asked. */
	if (!fix.withinTolerance) {
		return ` — ${coarseAlignmentNote(`${ratio.w}:${ratio.h}`, fix)}`;
	}
	return ` — use size "${fix.sizeLabel}" instead (${ratio.w}:${ratio.h} at ${fix.mp} MP, aligned to ${fix.multiple})`;
}

/** OBS-D (t9 review of t8): is a stored `voice` binding still pointing at something this graph can
    take? A binding counts as live when its node exists, that node carries the named input, the input
    is NOT wired to another node, and the graph holds a non-empty string there. Anything else is a
    stale binding — a panel edit renamed or deleted the input, or something wired over it — and
    applyBindings skips those in silence, which is exactly how a 音色 matrix ends up handing every
    row the workflow's own default speaker. Exported so a test can pin the truth table without
    running a batch. */
export function ttsVoiceBindingIsLive(graph, binding) {
	if (binding === null || typeof binding !== "object") return false;
	if (typeof binding.input !== "string" || binding.input === "") return false;
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return false;
	const node = graph[String(binding.node)];
	if (node === null || typeof node !== "object") return false;
	const inputs = node.inputs;
	if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) return false;
	if (!(binding.input in inputs)) return false;
	const value = inputs[binding.input];
	// an API-graph link is an array; writing a literal over it would silently cut the wiring
	return !Array.isArray(value) && typeof value === "string" && value.trim() !== "";
}


/**
 * 0.6.3 T13（t38）：TTS 新增可绑定参数的唯一一份定义。
 *
 * 键名不是我们编的：store/workflows/tts/index2.5-TTS.json（用户自己的条目，只读）里
 *   UnifiedTTSTextNode  → max_chars_per_chunk（图里写死 250）
 *   IndexTTSEngineNode  → max_text_tokens_per_segment 120 / temperature 0.6 / top_p 0.8 / top_k 30
 *   IndexTTSEmotionOptionsNode → Happy / Angry / Sad / Surprised / Afraid / Disgusted / Calm /
 *                                Melancholic，八项全是 0（大小写必须与 ComfyUI 那个节点的 inputs
 *                                完全一致，写错一个字母就是静默失效：applyBindings 找不到输入就跳过）
 * 默认值表照那份图抄，所以「填默认值」对用户的条目等于「什么都没改」，只有作者写了别的值、或用户
 * 在参数里给了值时才有差别。范围（TTS_PARAM_SPECS）是 HTTP 侧的闸门：越界或未知键直接 400 并点名
 * 键名，绝不静默丢弃，也绝不把 image 侧的 width/height/negative/margins/cfg/denoise 放进 TTS。
 * 这里刻意不放 text/voice/seed/count——那一行的身份参数由 tts/run 自己算，白名单里没有它们，
 * 优先级就不可能被搞混。
 */
export const TTS_EMOTION_KEYS = Object.freeze(["Happy", "Angry", "Sad", "Surprised", "Afraid", "Disgusted", "Calm", "Melancholic"]);

export const TTS_PARAM_SPECS = Object.freeze({
	max_chars_per_chunk: Object.freeze({ min: 50, max: 2000, integer: true }),
	max_text_tokens_per_segment: Object.freeze({ min: 20, max: 1000, integer: true }),
	temperature: Object.freeze({ min: 0, max: 2, integer: false }),
	top_p: Object.freeze({ min: 0, max: 1, integer: false }),
	top_k: Object.freeze({ min: 0, max: 200, integer: true }),
	...Object.fromEntries(TTS_EMOTION_KEYS.map((key) => [key, Object.freeze({ min: 0, max: 1, integer: false })])),
});

export const TTS_PARAM_DEFAULTS = Object.freeze({
	max_chars_per_chunk: 250,
	max_text_tokens_per_segment: 120,
	temperature: 0.6,
	top_p: 0.8,
	top_k: 30,
	...Object.fromEntries(TTS_EMOTION_KEYS.map((key) => [key, 0])),
});

/* T17（0.6.6）：「调用方显式提交的参数要能落到图上」用的一张直注表 —— 白名单 13 个键，每个键对应的
   ComfyUI 节点输入名就是键名本身（UnifiedTTSTextNode 的 max_chars_per_chunk、IndexTTSEngineNode 的
   temperature/top_p/top_k/max_text_tokens_per_segment、IndexTTSEmotionOptionsNode 的八枚情绪权重都是
   这么拼的），所以这张表刻意只有一行：表就是白名单本身，不另写第二份映射（另写一份 = 改名只改一处的
   漂移）。用户点名要的键名跟 ComfyUI 不一致时（例如把情绪权重叫成 `happy_level`），正确做法是在面板
   编辑页里把那个真实输入绑上（走 applyBindings），不是往这张表里塞别名。 */
export const TTS_PARAM_DIRECTIVES = Object.freeze([...Object.keys(TTS_PARAM_SPECS)]);
/* 写过的输入打这个标，值就是写进去的那个数字（不是 true）：回执要如实交代这一跑改了哪几个输入，
   排错时在提交给 ComfyUI 的图里也能一眼看出哪些值是插件写的。 */
export const TTS_PARAM_DIRECTIVE_MARK = "dsh_tts_param_written";

/** 单个键的问题文案（null = 这个键没问题）。文案点名键名并回显收到的值——与 t7 的
    settings 校验同一个口径：只说「不合法」不够，得让人看见自己传了什么。 */
function ttsParamIssue(key, value, spec = TTS_PARAM_SPECS[key]) {
	if (spec === undefined) return null;
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return `params.${key} 必须是 ${spec.min}–${spec.max} 之间的数（收到 ${JSON.stringify(value) ?? String(value)}）`;
	}
	if (spec.integer && !Number.isInteger(value)) {
		return `params.${key} 必须是 ${spec.min}–${spec.max} 之间的整数（收到 ${value}）`;
	}
	if (value < spec.min || value > spec.max) {
		return `params.${key} 必须在 ${spec.min}–${spec.max} 之间（收到 ${value}）`;
	}
	return null;
}

/**
 * POST /comfyui/tts/run 的 `params` 闸门（lib/routes/tts.js 调它）。
 * 缺省或 null ⇒ 空对象（不传就是全用默认值，这是本轮的产品决定：插件不做自动测算）。
 * 非对象、未知键、越界 ⇒ {ok:false,error}，路由据此 400。
 */
export function validateTtsParams(raw) {
	if (raw === undefined || raw === null) return { ok: true, params: {} };
	if (typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, error: `params 必须是对象（收到 ${Array.isArray(raw) ? "数组" : JSON.stringify(raw) ?? String(raw)}）` };
	}
	const params = {};
	for (const [key, value] of Object.entries(raw)) {
		const spec = TTS_PARAM_SPECS[key];
		if (spec === undefined) {
			return { ok: false, error: `params 不接受 "${key}"；可用的键只有 ${Object.keys(TTS_PARAM_SPECS).join("、")}` };
		}
		const issue = ttsParamIssue(key, value, spec);
		if (issue !== null) return { ok: false, error: issue };
		params[key] = value;
	}
	return { ok: true, params };
}

/** 防御性收口（runComfyUI 合并表单级 params 时用）：只留白名单内且范围合法的键，其它一律丢掉。
    路由已经 validate 过一遍，这里是第二道，防的是绕过路由直接调运行器的调用方。 */
export function sanitizeTtsParams(raw) {
	const checked = validateTtsParams(raw);
	return checked.ok === true ? checked.params : Object.fromEntries(
		Object.entries(raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {})
			.filter(([key, value]) => TTS_PARAM_SPECS[key] !== undefined && ttsParamIssue(key, value) === null)
			.map(([key, value]) => [key, value]),
	);
}

/**
 * 该填哪些值：三档优先级 —— 调用方与 entry.defaults 给的（已在 baseParams 里）> 图里作者写的字面值 >
 * 默认表。绑定闸门不变：这个占位符本条目**确实绑了**（entry.bindings 里有同名 ph）才考虑，没绑的条目
 * （example 工作流、只绑 text/voice/seed 的旧条目）一个键都不注入。
 * 中间那档是 0.6.5 T14 加的：R19 现在会在导入时把这些输入自动绑上，如果这一步仍然直接落默认表，
 * 「自动绑定」就把作者的设定改掉了（workflows/f5-tts.json 的 max_chars_per_chunk 400、
 * 用户条目的 120 / 0.6 / 0.8 / 30），而那恰恰是自动绑定最不该做的事。所以先看绑定目标在图里的当前值。
 * `given` 传 state.baseParams——merge-params 已经把 entry.defaults 与显式 params 合过，
 * 所以「显式优先、defaults 其次、图内字面值再次、默认表最后」这条优先级由构造保证，不需要额外比较。
 */
export function ttsParamDefaultsFor(bindings, given = {}, graph = null) {
	const wanted = new Map();
	for (const binding of Array.isArray(bindings) ? bindings : []) {
		if (binding === null || typeof binding !== "object" || typeof binding.ph !== "string") continue;
		if (!wanted.has(binding.ph)) wanted.set(binding.ph, binding);
	}
	const filled = {};
	for (const [ph, fallback] of Object.entries(TTS_PARAM_DEFAULTS)) {
		const binding = wanted.get(ph);
		if (binding === undefined) continue;
		if (given !== null && typeof given === "object" && given[ph] !== undefined) continue;
		const at = bindingInputValue(graph, binding);
		if (at.wired === true) continue;
		filled[ph] = at.literal === undefined ? fallback : at.literal;
	}
	return filled;
}

/**
 * 绑定目标在图里的当前状态（中间那档要用，四种情形处理不同，所以分开返回）：
 *  - `wired`：那个输入被连线了（值是 `["8",0]` 这种数组）。**这一档直接跳过注入** —— 值是别的节点算出来的，
 *    插件拿默认值去盖一条线就是改图。R19 只绑未连线的输入，但用户在面板里手接过线的条目会走到这里。
 *  - `literal`：未连线且是有限 number —— 作者 widget 里的字面值，直接用它。作者填的越界值照用不夹：
 *    范围闸门只管调用方从 `params` 递进来的东西（`validateTtsParams`），夹掉作者值属于擅自改图。
 *  - `blank`：输入存在但是字符串/布尔（典型是 `{{temperature}}` 这种整字段占位符）—— 没有字面值就落默认表，
 *    这正是 0.6.3 T13 要修的那个「绑了名却没人给值」的情形。
 *  - `unknown`：没有图，或节点/输入在图里不存在（绑定悬空、节点被 opaque 剔除）—— 落默认表；
 *    applyBindings 写不到一个不存在的节点，所以注入它不会凭空往图里加键。
 */
function bindingInputValue(graph, binding) {
	if (graph === null || typeof graph !== "object") return { unknown: true };
	const inputs = graph[binding?.node]?.inputs;
	if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) return { unknown: true };
	if (!Object.hasOwn(inputs, binding?.input)) return { unknown: true };
	const value = inputs[binding.input];
	if (Array.isArray(value)) return { wired: true };
	if (typeof value === "number" && Number.isFinite(value)) return { literal: value };
	return { blank: true };
}

/** T17 0.6.6：把「调用方这批语音显式提交的参数」映射成可直接写进图的指令，一条规则都不留第二处：
  *   · 只吃白名单 13 键 —— 上游 validate/sanitize 已经收过一遍，这里再收一次，防的是绕过路由
  *     直接调运行器的调用方：越界值与未知键绝不写进图，也绝不会被静默丢掉（同一条值走 baseParams
  *     那条老路，语义跟 0.6.3/0.6.5 完全一样）；
  *   · 只吃**调用方显式提交**的值（`explicit` = 行 params 合表单 params）：entry.defaults 与默认表
  *     都排除在外 —— 把 API 存的默认设置当成「用户这批的要求」写回图，就等于偷偷改人家的东西；
  *   · 条目 bindings 已经覆盖的 ph 整条跳过（那条由 applyBindings 负责写它的绑定目标）：同一次运行
  *     里一个旋钮只能有一个落点，绑过的与没绑的走两条路，因此不存在「先写图再被绑定覆盖成别的值」。
  * explicit 传脏形状（字符串 / 数组 / null）都不抛异常：脏调用方不该把一次语音任务炸成 500。 */
export function directTtsParams(explicit, bindings) {
	const given = explicit !== null && typeof explicit === "object" && !Array.isArray(explicit) ? explicit : {};
	const bound = new Set();
	for (const binding of Array.isArray(bindings) ? bindings : []) {
		if (binding !== null && typeof binding === "object" && typeof binding.ph === "string") bound.add(binding.ph);
	}
	const out = {};
	for (const key of TTS_PARAM_DIRECTIVES) {
		if (bound.has(key)) continue;
		const value = given[key];
		if (typeof value !== "number" || !Number.isFinite(value)) continue;
		out[key] = value;
	}
	return out;
}

/** 把上面那些指令写进**运行时那份图副本**：只认「输入名逐字等于这个键、当前值是有限数字」的节点输入
  * （ComfyUI 未安装的节点/输入被面板清成 null 或空串 ⇒ 不动；输入已经接了线（值是 ["42",0] 那种数组）
  * ⇒ 值归上游节点管，插件也不动 —— 这正是 bindingInputValue 里 wired 那一档的同一个理由）。
  * 写一次、不幂等重跑：step 在一次准备链里只跑一次，且永远跑在 applyBindings 之前。
  * 返回写了几处、写了哪些键（回执要如实交代，一句都不吹）。 */
export function applyTtsParamDirectives(graph, directives) {
	const written = [];
	const keys = Object.keys(directives ?? {});
	if (graph === null || typeof graph !== "object" || Array.isArray(graph) || keys.length === 0) return { count: 0, keys: [] };
	for (const nodeId of Object.keys(graph)) {
		const inputs = graph[nodeId]?.inputs;
		if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) continue;
		for (const key of keys) {
			if (!Object.hasOwn(inputs, key)) continue;
			const current = inputs[key];
			if (typeof current !== "number" || !Number.isFinite(current)) continue;
			inputs[key] = directives[key];
			inputs[`${TTS_PARAM_DIRECTIVE_MARK}:${key}`] = directives[key];
			written.push({ node: nodeId, key, value: directives[key] });
		}
	}
	return { count: written.length, keys, written };
}

/**
 * T17 (0.6.6): one wording, one home (the discipline R1 asked for on t14's preview note). A parameter the
 * caller named and the plugin wrote into the graph, and a parameter it could NOT write, both have to be
 * spelled out in the transcript — a value that landed must not look the same as one that was ignored.
 * `written` cells are the `#node.key=value` strings the prepare step builds; `skipped` is the list of keys
 * this graph offers no writable input for. Returns "" when there is nothing to say, and the caller
 * attaches the field only when it is non-empty, so every 0.6.5 receipt stays byte for byte.
 */
export function ttsParamDirectNote(written = [], skipped = []) {
	const parts = [];
	if (written.length > 0) parts.push(`本次按参数名直接写进工作流：${written.join("、")}（只作用于这一批语音，条目与全局设置都没被改动）`);
	if (skipped.length > 0) parts.push(`你提交的参数在这份工作流里找不到可写的同名输入：${skipped.join("、")} —— 要在面板里把该参数绑定到对应节点输入才会起作用`);
	return parts.join("；");
}

/* ---------------------------------------------------------------------------
 * 0.9.0 需求②/⑤：扩图两步（outpaint-params / outpaint-canvas）的共用小工具。
 * 换算与剪链本体都在 lib/outpaint.js（纯函数）；这里只回答「这份工作流能不能吃下这批参数」
 * 和「事实往哪儿打印」这两个运行时问题。
 * ------------------------------------------------------------------------- */

/** 卡片回传的原图宽高：只接受正整数，其它（缺省、NaN、字符串垃圾）一律当「没给」。 */
function intParam(value) {
	const number = Number(value);
	return Number.isInteger(number) && number > 0 ? number : null;
}

/** 扩图事实的日志口（实现要点 5）。ctx.logger 在有的宿主里没有 info，退回 warn/console。 */
function logOutpaint(state, message) {
	const logger = state?.ctx?.logger;
	const line = `dsh-comfyui: ${message}`;
	for (const level of ["info", "warn"]) {
		if (logger !== null && logger !== undefined && typeof logger[level] === "function") {
			try {
				logger[level](line);
				return;
			} catch {
				/* 日志器自己坏了，往下退 */
			}
		}
	}
	try {
		console.warn(line);
	} catch {
		/* 没有别的办法了 */
	}
}

/**
 * 认不出外补链时，0.8.x 的老路还能不能吃下这批参数：条目绑定里有没有 left/right/top/bottom
 * 这四个 0.8.x 边距 ph（有 = 作者自己接了线，边距仍然会落到某个输入上）。
 * 返回 true / false；条目没有 bindings 时算 false（参数会静默落空）。
 */
function legacyMarginBindings(state) {
	const bindings = state?.entry?.bindings;
	if (!Array.isArray(bindings) || bindings.length === 0) return false;
	const phs = new Set(bindings.map((binding) => binding?.ph));
	return ["left", "right", "top", "bottom"].some((ph) => phs.has(ph));
}

/**
 * 这批参数里有没有「没有外补画板就必然落空」的：目标比例 / 目标分辨率 / 原图缩放 / 吸附 /
 * 拖原图 / 四边扩大比例 / 卡片 geometry 的 padsPx。命中任何一个，认不出画板就必须报错，
 * 因为参数会被静默忽略 —— 那比报错更坏。纯 0.8.x 的 left/right/top/bottom 不在这里。
 */
function outpaintNeedsKit(geometry, params) {
	if (geometry?.mode !== undefined && geometry.mode !== "pixels") return true;
	if (geometry?.applied?.ratioExpand === true) return true;
	if (geometry?.scale !== undefined && geometry.scale !== 1) return true;
	if (geometry?.snap !== undefined && geometry.snap > 0) return true;
	if (geometry?.translated === true) return true;
	const raw = params ?? {};
	for (const key of ["ratios", "padsPx", "ratio", "mp", "scale", "snap", "translated", "keepKit", "mode"]) {
		if (raw[key] !== undefined && raw[key] !== null) return true;
	}
	return false;
}

/**
 * 0.9.10 需求①（R1.e）：把一个缩放节点【自己】的取值表压成一行可读文案。拒绝文案与 note 共用这一份，
 * 目的是让模型/用户看得见「这个节点只吃这些值」——插件绝不在此处编一个全局枚举（七个 class 的算法序列
 * 各不相同：ImageResize+ 用 nearest、essentials 没有 area、LayerUtility 多 hamming/box，见 recon R1.b）。
 */
function resizeSupportLine(info) {
	const phs = Array.isArray(info?.supported) && info.supported.length > 0 ? info.supported.join(" / ") : "无（这条图里它的缩放输入不由面板 ph 绑）";
	const bits = [];
	if (Array.isArray(info?.algorithms) && info.algorithms.length > 0) bits.push(`算法 ${info.algorithms.join("/")}`);
	if (Array.isArray(info?.modeOptions) && info.modeOptions.length > 0) {
		bits.push(`模式 ${info.modeOptions.join("/")}${Array.isArray(info.modeNames) && info.modeNames.length > 0 ? `（中性名可用 ${info.modeNames.join("/")}）` : ""}`);
	}
	if (Array.isArray(info?.sideOptions) && info.sideOptions.length > 0) bits.push(`边 ${info.sideOptions.join("/")}`);
	const range = [];
	for (const param of Array.isArray(info?.params) ? info.params : []) {
		if (param?.min === undefined && param?.max === undefined) continue;
		range.push(`${param.name} ${param.min ?? "-∞"}…${param.max ?? "+∞"}`);
	}
	if (range.length > 0) bits.push(`范围 ${range.join("、")}`);
	const gate = info?.bindable === false && typeof info?.bindNote === "string" && info.bindNote !== "" ? `（${info.bindNote}）` : "";
	return `#${info?.node} ${info?.class ?? "?"} → 可绑 ph ${phs}${bits.length > 0 ? `：${bits.join("；")}` : ""}${gate}`;
}

/**
 * 调用方给了某个 resize 值、条目却没把它绑到任何输入上时的说法（同 0.9.9「target 没绑」那条 note 的口径）：
 * 把【能吃它的输入】连它的取值表一起端出来，让用户在面板里补绑，而不是把这一发静默跑成「参数被忽略」。
 */
function resizeUnboundNote(ph, value, nodes) {
	const candidates = (Array.isArray(nodes) ? nodes : []).filter((info) => Array.isArray(info?.supported) && info.supported.includes(ph));
	if (candidates.length === 0) {
		return `这次的 {{${ph}}}（${JSON.stringify(value)}）没有写进工作流：这条图里没有能吃它的缩放输入（要么作者已把它连线，要么那个节点的缩放档由插件在运行期自己写）。`;
	}
	return `这次的 {{${ph}}}（${JSON.stringify(value)}）没有写进工作流：条目没把任何输入绑到 {{${ph}}}。能吃它的是 ${candidates.map(resizeSupportLine).join("；")} —— 请在面板里把对应输入绑成 {{${ph}}}，插件不替你猜落点。`;
}

/**
 * F-M1（t10 审查）：条目里一条缩放绑定行【落不落得进这张图】的判据，逐条对上 applyBindings 自己那两条
 * continue（lib/workflows.js:2617-2618：节点不在图里 / inputs 不是对象 / input 名不在 inputs 里 ⇒ 静默跳过，
 * 一个字节都不写）。判据必须同一份，否则「会不会写值」与「实际写没写」就是两套话：以前 willWrite 只看有没有
 * 给值，于是一条过期绑定行会让回执念出「这次写进图 #7.foo ← {{resize_width}}=1024」而实际上什么都没写。
 * 返回 "" 表示落得下；否则给出短码，供 note 与 result.resizeStaleBindings 用。
 */
function resizeStaleWhy(binding, graph) {
	const node = typeof binding?.node === "string" ? binding.node : null;
	const target = node === null ? undefined : graph?.[node];
	if (target === null || target === undefined || typeof target !== "object") return "node-missing";
	const inputs = target.inputs;
	if (inputs === null || inputs === undefined || typeof inputs !== "object") return "inputs-missing";
	if (typeof binding?.input !== "string" || binding.input === "") return "input-name";
	return binding.input in inputs ? "" : "input-missing";
}

/**
 * 点名那条过期绑定行：说清拦在哪一格，并把【该节点自己的输入名 / 可绑的 ph】原样端出来当修正方式
 * （读的是 classifyResizeNodes 那份真实投影，不是插件替用户猜的枚举）。措辞刻意不写「这次写进图」那几个字，
 * 免得这条说明本身被回执的「会写值」段读出一句假话。
 */
function resizeStaleNote(binding, why, value, info, nodes, landed) {
	const cell = `#${binding?.node}.${binding?.input} ← {{${binding?.ph}}}`;
	const where = why === "node-missing"
		? `这张图里没有 #${binding.node} 这个节点（条目被重排、改名或另存过）`
		: why === "inputs-missing"
			? `#${binding.node} 没有可读的 inputs 对象`
			: why === "input-name"
				? "这条绑定行没有 input 名"
				: `#${binding.node} 的输入里没有「${binding.input}」这个名字（拼写与大小写要对上该节点自己的输入名）`;
	const own = Array.isArray(info?.params) && info.params.length > 0
		? `它自己的输入名：${info.params.map((param) => param?.name).filter(Boolean).join("、")}；它能吃的 resize ph：${Array.isArray(info?.supported) && info.supported.length > 0 ? info.supported.join("、") : "无"}。`
		: "";
	// 死行落在【已识别的缩放节点】上 → 报它自己的输入名；落在不存在 / 未收录的节点上 → 端出这条图里真正有的
	// 缩放节点（含各自能吃的 ph），否则那句「绑到上面列出的真实输入名」就没有上文，用户无从下手。
	const here = Array.isArray(nodes) && nodes.length > 0
		? `这条图里的缩放节点：${nodes.map(resizeSupportLine).join("；")}。`
		: "这条图里没有已识别的缩放节点（要么作者已把缩放输入连线，要么这条图根本没有缩放节点）。";
	const fix = own !== "" ? own : here;
	const valueBit = value === undefined
		? "这一行这次没有值要写，所以跑图结果不受它影响，但它已经是死行。"
		: landed === true
			? `同一个 ph 这次有别的绑定行接住了，${JSON.stringify(value)} 仍然会写进那条落得下的行。`
			: `这次给的 ${JSON.stringify(value)} 因此没有落到这张图的任何输入上。`;
	return `条目里有一条缩放绑定行落不进这张图（过期绑定行）：${cell} —— 拦在${why}：${where}。${fix}${valueBit}要它生效：在面板里把 {{${binding.ph}}} 重新绑到上面列出的真实输入名（或先读 result.resizeNodes 里各节点 supported 的名单），或删掉这条过期绑定；插件不替你猜落点，也不改你的条目。`;
}

/**
 * 1.0.0 t6 F-T21-1（`docs/0.9.x-backlog.md:27` → `docs/0.9.10-review-fm1.md` §4）：把 stale 判据【回灌】到
 * prepare 后半段改过的那份图上。resize-bindings 那一步只能对着【它当时那份】图判落点，而 prepare 后面还会改图：
 * `drop-empty-ref-media`（kind=video 删掉这次没填的参考媒体 loader）、`two-pass-latent-inject`（二采重接图，
 * 一采整段连采样器一起摘掉）。落在这些节点上的活行于是带着 `willWrite:true` 一路念到回执，真写图时节点早不在图上了
 * —— 那是一句假话（F-M1 修的是「有没有值」这一半，这一半是「图后来变了」）。
 * 这一格不新增第二份判据：判据仍然只有 `resizeStaleWhy`（与 `applyBindings` 的 continue 同源），措辞仍然只有
 * `resizeStaleNote`；它只做三件事 —— 把现在落不下的行从 bound 挪进 stale（`willWrite` 一律 false）、按最终图
 * 重算 nodes 投影、给【原本落得下、后来才落不下】的那些行补一条点名说明。判据没变死的条目，一个字段都不动。
 * @param {object} state prepare 态（要 state.graph / state.kind / state.entry / state.resize）
 * @returns {object[]} 被挪走的行（没挪就是 []），便于离线套件直接断言
 */
export function refreshResizeStaleness(state) {
	const resize = state?.resize;
	if (resize === null || resize === undefined) return [];
	const graph = state.graph;
	const bound = Array.isArray(resize.bound) ? resize.bound : [];
	const infos = classifyResizeNodes(graph, { kind: state.kind });
	const known = new Map(infos.map((info) => [String(info.node), info]));
	const kept = [];
	const moved = [];
	for (const row of bound) {
		const why = resizeStaleWhy(row, graph);
		if (why === "") {
			kept.push(row);
			continue;
		}
		// 落不下的行永远不声称写值（与上面那一步同一条口径），并把判据短码带上，方便面板/离线套件对身份。
		moved.push({ ...row, willWrite: false, why });
	}
	// 支持面也按【最终这份图】重算：二采接进来 / 参考媒体被删掉之后，回执与 comfy_inspect 念的应当是同一批节点。
	resize.nodes = infos.map(resizeNodeFact);
	if (moved.length === 0) return [];
	resize.bound = kept;
	resize.stale = [...(Array.isArray(resize.stale) ? resize.stale : []), ...moved];
	const landedPhs = new Set(kept.map((row) => row?.ph));
	for (const row of moved) {
		if (!Array.isArray(resize.notes)) resize.notes = [];
		resize.notes.push(resizeStaleNote(row, row.why, row.value ?? undefined, known.get(String(row.node)), infos, landedPhs.has(row.ph) && row.value !== null && row.value !== undefined));
		resize.notes.push("（这一行在缩放门那一发还是落得下的：prepare 后半段改过这张图 —— kind=video 的 drop-empty-ref-media 会删掉这次没填的参考媒体 loader，two-pass-latent-inject 会把一采整段摘掉重接二采。要它生效：把该 ph 绑到最终那张图上还在的缩放输入，或按回执里的 resizeNodes 重绑。）");
	}
	return moved;
}

/** 进 result 的那份投影：只放模型/卡片真要用得着的字段，params 折成紧凑行（含作者写死的当前取值）。 */
function resizeNodeFact(info) {
	return {
		node: info.node,
		title: info.title ?? null,
		class: info.class ?? null,
		family: info.family ?? null,
		tier: info.tier ?? null,
		bindable: info.bindable === true,
		...(typeof info.bindNote === "string" && info.bindNote !== "" ? { bindNote: info.bindNote } : {}),
		supported: Array.isArray(info.supported) ? info.supported : [],
		algorithms: info.algorithms ?? null,
		modeNames: info.modeNames ?? null,
		modeOptions: info.modeOptions ?? null,
		sideOptions: info.sideOptions ?? null,
		capabilities: Array.isArray(info.capabilities) ? info.capabilities : [],
		params: (Array.isArray(info.params) ? info.params : []).map((param) => ({
			name: param.name,
			role: param.role ?? null,
			type: param.type ?? null,
			wired: param.wired === true,
			...(param.value !== undefined ? { authored: param.value } : {}),
			...(param.min !== undefined ? { min: param.min } : {}),
			...(param.max !== undefined ? { max: param.max } : {}),
			...(param.default !== undefined ? { default: param.default } : {}),
			...(param.options !== undefined ? { options: param.options } : {}),
			...(param.comboNumeric === true ? { comboNumeric: true } : {}),
			...(param.autoPh !== undefined && param.autoPh !== null ? { autoPh: param.autoPh } : {}),
			...(param.targetPh !== undefined && param.targetPh !== null ? { targetPh: param.targetPh } : {}),
			...(typeof param.note === "string" && param.note !== "" ? { note: param.note } : {}),
		})),
	};
}

/* ---- 1.0.0 长期目标 M4：插件托盘引用 → 本机绝对路径（纯函数，套件直接 import 真身）--------
   引用文本是 M2 从托盘插进宿主输入框的那段字（`@"<abs>"`，复用 0.9.11 的 assetPathReferenceOf 形态），
   模型看到的就是这段字面量，它把它原样交给 image / image2…image8。这一步负责把它落回盘上的真身。
   刻意不复用宿主的 @mention 解析（那是宿主 composer 的事，工具参数里到手的已经是纯文本），
   也刻意不读宿主聊天附件的归一化副本（dsh-attachment-local 的 objects/ 是【显示副本】，
   把它当输入原件 = 悄悄把用户的手艺降级，docs/1.0.0-input-chain-recon.md §4 明令禁止）。 */

/** 带路径的图片参数名：一个正的 + 七个多图槽（与 upload-image-slots 的 2..8 同一族）。 */
export const IMAGE_REFERENCE_PARAM_KEYS = Object.freeze(["image_path", "image2", "image3", "image4", "image5", "image6", "image7", "image8"]);

/** 按内容身份引用（M4-lite）：`asset:<sha256>`（可给前 16 位起的短指纹）。 */
export const IMAGE_REFERENCE_ASSET_PREFIX = "asset:";

/** 剥引用外壳：`@` 前缀、成对/半截的双引号（宿主 grammar 目录提及会把收尾引号丢掉，见
    dsh-file-reference/src/grammar.ts:35-44 的 `@"path/` 形态，所以尾部也要容忍）。
    marker=true 意味着【这是插件给的引用】⇒ 认不出来就该报错，而不是让它去撞后面的上传错误。 */
export function stripImageReferenceSyntax(raw) {
	if (typeof raw !== "string") return { text: raw, marker: false, assetSha: null };
	let text = raw.trim();
	let marker = false;
	let assetSha = null;
	if (text.startsWith("@")) {
		marker = true;
		text = text.slice(1).trim();
	}
	if (text.startsWith('"')) {
		marker = true;
		text = text.slice(1);
		if (text.endsWith('"')) text = text.slice(0, -1);
	}
	if (text.toLowerCase().startsWith(IMAGE_REFERENCE_ASSET_PREFIX)) {
		marker = true;
		assetSha = text.slice(IMAGE_REFERENCE_ASSET_PREFIX.length).trim();
		text = `${IMAGE_REFERENCE_ASSET_PREFIX}${assetSha}`;
	}
	return { text: text.trim(), marker, assetSha };
}

/** 失败文案：点名原文、点名能用的两种形态，并说清【没有】替它猜路径（失败必须可执行）。 */
export function imageReferenceMissMessage(raw, reason, sessionId) {
	const why = reason === "asset" ? "没有这份内容身份的资产" : "在本机不存在";
	return `image 引用「${String(raw).trim()}」${why}。可用的形态：插件「ComfyUI 资产」托盘里的原图引用（@\"<绝对路径>\"），托盘收下回执里印的内容身份（${IMAGE_REFERENCE_ASSET_PREFIX}<指纹前 16 位>，改名搬根都不影响它），或直接把绝对路径交给 image 参数${sessionId && sessionId !== "unknown" ? `（本会话的资产目录：<数据目录>/assets/v1/sessions/${sessionId}/input/）` : ""}。插件不会替你猜路径，也不会拿聊天里的显示副本顶替原图。`;
}

/** 显式引用交来的【纯文件名】在插件根里的落点候选：`<root>/<sessionId>/<kind>/<name>`。
    T20 #1（T12 的 medium finding）把两处越界收窄掉：
      ① 会话未知时旧写法会去扫根下最多 50 个会话目录 —— 那是在【跨会话】找同名文件，
         可能把别的会话的原图塞进这一发（错源，还把别人的资产名端给用户看）。现在不扫：
         认不出来就走点名失败那一条，不猜。
      ② 只认纯文件名：交来 `sub/photo.png` 时旧写法的 basename() 会吞掉子目录，
         等于替用户猜了一次路径。现在带路径分隔符的一律不查。
    旧根（<包>/sessions、<包>/tmp）仍在候选里：升级前收下/保存过的原图还在那里，
    引用不该因为搬根而死掉（设计 §4 C-2）。 */
export function imageReferenceRoots(roots) {
	const legacy = roots?.legacy ?? {};
	return [roots?.sessionsRoot, roots?.tmpRoot, legacy.sessionsRoot, legacy.tmpRoot].filter((dir) => typeof dir === "string" && dir !== "");
}

export function findImageReferenceByName(name, options = {}) {
	if (typeof name !== "string" || name === "" || name === "." || name === "..") return null;
	// ② 带路径分隔符的不查：那已经是用户自己给的路径，不是托盘给的裸名，替它拼就是猜。
	if (name.includes("/") || name.includes("\\")) return null;
	const exists = typeof options.exists === "function" ? options.exists : existsSync;
	const sessionId = typeof options.sessionId === "string" && options.sessionId !== "" && options.sessionId !== "unknown" ? options.sessionId : null;
	// ① 会话未知 ⇒ 不做跨会话兜底（旧写法：扫根下最多 50 个会话目录；T20 #1 判它越界）。
	if (sessionId === null) return null;
	const roots = imageReferenceRoots(options.roots ?? assetRoots());
	for (const root of roots) {
		for (const kind of ASSET_LANDING_SUBDIRS) {
			const candidate = join(root, sessionId, kind, name);
			if (exists(candidate)) return { path: candidate, root, sessionId, kind };
		}
	}
	return null;
}

/** 一条 image 参数的换算。返回 {ok:true, value, via} 或 {ok:false, reason}。
    via 只用于回执点名是从哪一路认出来的（explicit-reference / cwd / plugin-root / asset-sha / untouched）。 */
export function resolveImageReferenceValue(raw, options = {}) {
	const stripped = stripImageReferenceSyntax(raw);
	const exists = typeof options.exists === "function" ? options.exists : existsSync;
	const sessionCwd = options.sessionCwd ?? process.cwd();
	const roots = options.roots ?? assetRoots();
	if (typeof stripped.text !== "string" || stripped.text === "") {
		return stripped.marker ? { ok: false, reason: "empty" } : { ok: true, value: raw, via: "untouched" };
	}
	if (stripped.assetSha !== null) {
		const found = (options.findByFingerprint ?? findAssetByFingerprint)(roots.sessionsRoot, stripped.assetSha, { sessionId: options.sessionId });
		if (found !== null) return { ok: true, value: found, via: "asset-sha" };
		for (const root of imageReferenceRoots(roots)) {
			const viaRoot = (options.findByFingerprint ?? findAssetByFingerprint)(root, stripped.assetSha, { sessionId: options.sessionId });
			if (viaRoot !== null) return { ok: true, value: viaRoot, via: "asset-sha" };
		}
		return { ok: false, reason: "asset" };
	}
	if (isAbsolute(stripped.text)) {
		/* 绝对路径【不带引用外壳】时：只剥外壳、不判存在（口径③：0.9.x 的既有错误面不能被这一步改写，
		   既有套件会拿假绝对路径去测后面的上传失败）。
		   但【带引用外壳】(`@…` / `@"…"`) 就是插件托盘给的引用 ⇒ 认不出来必须说清楚：
		   拿一个带 @ 的字符串去 open，用户看到的是 ComfyUI 的上传错误，而不是「这条引用在本机不存在」。 */
		if (stripped.marker && !exists(stripped.text)) return { ok: false, reason: "missing" };
		return { ok: true, value: stripped.text, via: stripped.marker ? "explicit-reference" : "untouched-absolute" };
	}
	const inCwd = resolve(sessionCwd, stripped.text);
	if (exists(inCwd)) return { ok: true, value: inCwd, via: "cwd" };
	// cwd 先、插件根后：这个次序是 0.9.x 的现势（相对路径一直按 sessionCwd 解），
	// 反过来会让「cwd 里恰好有个同名文件」的旧行为变成插件根那份 —— 同一条命令换了输入源，不可接受。
	/* 插件根兜底【只对显式引用开】（T20 #1 在 (a) 收窄扫描 与 (b) 要求引用标记 之间选 (b)）：
	   - 显式 `@photo.png`：托盘「写进输入框」给的裸名引用 ⇒ 到本会话的插件根里认（旧根也算）。
	   - 裸文件名（不带 @ 也不带 asset:）：那是 0.9.x 起就直进上传流程的 ComfyUI image_name
	     （tests/verify-0.9.6-inpaint-upload.mjs:587 那种 `image_path:"已上传的原图.png"`）。
	     插件根里恰好有同名 basename 时替它换成根内路径 = 偷换这一发的输入源 ⇒ 不查、不顶替，
	     原样交下去让上传流程按既有语义处理（冲突场景由 tests/verify-1.0.0-longterm.mjs §E 钉住）。 */
	if (stripped.marker) {
		const byName = findImageReferenceByName(stripped.text, { sessionId: options.sessionId, roots, exists });
		if (byName !== null) return { ok: true, value: byName.path, via: "plugin-root" };
	}
	if (stripped.marker) return { ok: false, reason: "missing" };
	return { ok: true, value: stripped.text, via: "untouched" };
}

/** 换算结果的【落点类别】——只描述事实，不做任何猜测（T20 #2：回执要能点名是从哪儿认出来的）。
    `input`＝托盘收下的原图（sessions/<sid>/input/）、`asset`＝插件其它资产落点（image/edit/…）、
    `legacy`＝搬根前留在包内那份、`plugin`＝在插件根内但落点形状认不出、`outside`＝插件根外（用户自己的目录）。 */
export function imageRefLandingOf(abs, roots) {
	if (typeof abs !== "string" || abs === "") return "outside";
	const table = roots ?? assetRoots();
	const legacy = table?.legacy ?? {};
	const classify = (root) => {
		const rel = relative(root, abs).split(/[\\/]+/).filter((seg) => seg !== "");
		const kind = rel.length >= 3 ? String(rel[rel.length - 2]).toLowerCase() : "";
		return ASSET_LANDING_SUBDIRS.includes(kind) ? kind : "";
	};
	for (const root of [table?.sessionsRoot, table?.tmpRoot]) {
		if (typeof root === "string" && root !== "" && insideRoot(root, abs)) {
			const kind = classify(root);
			return kind === "input" ? "input" : kind !== "" ? "asset" : "plugin";
		}
	}
	for (const root of [legacy.sessionsRoot, legacy.tmpRoot]) {
		if (typeof root === "string" && root !== "" && insideRoot(root, abs)) return "legacy";
	}
	return "outside";
}

/** `state.imageRefResolved` → 挂进 result 的那一份结构化字段（T20 #2）。
    照 0.9.9 / 0.9.10 的先例：runtime 只挂结构化字段，渲染成散文归 index.js 那侧的 fact note。 */
export function imageRefsProjectionOf(rows, roots) {
	if (!Array.isArray(rows)) return [];
	return rows.map((row) => ({
		key: String(row?.key ?? ""),
		from: String(row?.from ?? ""),
		to: String(row?.to ?? ""),
		via: String(row?.via ?? ""),
		landing: imageRefLandingOf(String(row?.to ?? ""), roots),
	}));
}

export const RUN_PREPARE_STEPS = [
	{
		id: "rewrite-save-paths",
		async run(state) {
			const { config, graph } = state;
			/* §3 (SPEC-assets.md): make every save node hand its artifact back through ComfyUI's
			   /view route so the plugin can file it into the asset store. Applied to the loaded
			   graph, before placeholders are injected; `rewriteSavePath: false` keeps the graph
			   exactly as authored. §8a of SPEC-workflow-tags names the artifact after the entry. */
			if (config.rewriteSavePath !== false) {
				rewriteSavePaths(graph, savePrefixOf(state));
				/* 0.8.5 BUG2 「ComfyUI 保存副本」 (default OFF = temp mode): ComfyUI itself must
				   stop filing its working copies into its own output/ directory. The plugin never
				   sweeps anything ComfyUI-side (立身之本), so the reduction happens by not writing:
				   image sinks become core PreviewImage, audio sinks become core PreviewAudio
				   (documented FLAC 128k cost), VHS_VideoCombine gets save_output=false; latent
				   savers are never touched (the second pass reads them back from output/, in BOTH
				   modes). Ticked = keep copies: the authored sinks keep their classes/formats, only
				   the prefix above moves them under dsh-comfyui/<kind>/<stem>, and VHS_VideoCombine
				   is forced back to save_output=true (authors tick it off for preview graphs —
				   minimax-h3 ships save_output:false — and that output copy is what the tick
				   promises). There is deliberately no ComfyUI version check here — the visible
				   switch is the exit, not a version gate. */
				if (saveCopiesEnabled()) forceVideoCombineSaveOutput(graph);
				else rewriteSinksForTempDelivery(graph);
			}
		},
	},
	/* ---- 1.0.0 长期目标 M4：引用换算（第二站，紧跟 rewrite-save-paths；必须在 size-defaults 之前）-----------
	   为什么必须在 size-defaults 之前：那一步（下面 id:"size-defaults"）会按 params.image_path 读原图
	   宽高来推默认尺寸（`basePath = isAbsolute(...) ? ... : resolve(sessionCwd, ...)`），上传步
	   （id:"upload-image-path" / id:"upload-image-slots"）直接把 params.image_path 交给 uploadImage。
	   两条都吃【能读的绝对路径】⇒ 托盘给的 `@"C:\…\input\照片.png"` 必须先落成绝对路径，
	   否则 edit 的默认尺寸推不出来、上传也会拿着一个带 @ 的字符串去 open。
	   口径（三条，T12 按这三条核；与 docs/1.0.0-longterm-design.md §3.4 一致）：
	     ① 只认【显式引用】：以 `@` 开头（宿主提及形态，含 `@"…"`）或 `asset:<sha>` 前缀；
	        这种形态换算不出本机存在的文件 ⇒ 【抛错并给出路】，绝不猜（0.9.11 的 never-guess 口径）。
	     ② 裸文件名（不带 @ 也不带 asset:）【不判死】：它可能是 ComfyUI 里已上传的 image_name
	        （verify-0.9.6-inpaint-upload.mjs:587 那种 `image_path:"已上传的原图.png"`），
	        也可能是 cwd 下的相对路径 ⇒ 只按 sessionCwd 解（0.9.x 现势），【不去插件根兜底、不顶替】；
	        插件根兜底只认显式引用（T20 #1：裸名顶替等于偷换输入源，跨会话扫描等于越界）。
	     ③ 绝对路径不做存在性判定（同②的理由：既有套件会拿假路径去测后面的失败），只剥引用外壳。 */
	{
		id: "resolve-image-references",
		applies: (state) => IMAGE_REFERENCE_PARAM_KEYS.some((key) => typeof state.params?.[key] === "string" && state.params[key] !== ""),
		async run(state) {
			const resolved = [];
			const sessionId = sessionIdOf(state.exec);
			for (const key of IMAGE_REFERENCE_PARAM_KEYS) {
				const raw = state.params?.[key];
				if (typeof raw !== "string" || raw === "") continue;
				const out = resolveImageReferenceValue(raw, { sessionCwd: state.sessionCwd, sessionId, roots: assetRoots() });
				if (out.ok === false) throw new Error(imageReferenceMissMessage(raw, out.reason, sessionId));
				if (out.value !== raw) {
					state.params[key] = out.value;
					resolved.push({ key, from: raw, to: out.value, via: out.via });
				}
			}
			if (resolved.length > 0) state.imageRefResolved = resolved;
		},
	},
	{
		/* SPEC-video-twopass.md §2/§4: a two-pass workflow run without `stage2` is a first pass,
		   so the amplification chain is pruned out of the graph before anything is injected or
		   bound (SPEC §2: stage 1 = 一采采样器 + VAEDecode + 一采 Save/VideoCombine). The graph
		   copy stays in `state.graph` — the attempt half runs on that, per attempt, untouched. */
		id: "two-pass-detect",
		applies: (state) => state.kind === "video",
		async run(state) {
			const info = detectTwoPass(state.graph);
			state.twoPassInfo = info;
			/* 0.8.1 需求1: the latent-channel seam is a property of the AUTHORED graph — the upscaler
			   chain it walks up from is exactly what stage-1 pruning below removes. Decide it here,
			   once, and both halves of the run read the same verdict (pass 1 files the latents, pass 2
			   reads them back); `reason` is what a stage-1 run reports through latentWarn instead. */
			state.latentPlan = latentChannelPlan(state.graph, info);
			/* 0.8.5 t12: a suspect seam demoted by the shape guard gets ONE lazy capability probe per
			   run (this step runs once per run — stage 1 and stage 2 each ask at most once, and the
			   per-process TTL cache in fetchAvLatentCaps means a back-to-back 二采 answers from cache).
			   Probe ok → the plan re-computes as "av" + injectedSplit and the reserve/inject halves take
			   the injected-split path; probe failure (network, non-2xx, non-JSON, missing class) keeps
			   the t4 demotion with the failure reason appended — never a blind injection. */
			if (state.latentPlan.shapeGuard === true && state.baseUrl) {
				state.avLatentCaps = await probeAvLatentCapsInState(state);
				state.latentPlan = latentChannelPlan(state.graph, info, { probe: state.avLatentCaps });
			}
			if (!info.twoPass || state.stage2Requested === true) return;
			const { graph: prunedGraph, pruned } = pruneForStage1(state.graph, info.bypassNodes);
			state.graph = prunedGraph;
			state.stage1Bypassed = pruned;
		},
	},
	{
		/* 0.8.1 需求1a: a two-pass workflow that does not ship its own SaveLatent gets one from the
		   plugin, hung off the first sampler's latent hand-off (the very output that feeds its
		   VAEDecode / VHS_VideoCombine), so the pass-1 delivery chain is untouched and the pass-1
		   latent lands next to the movie. For an audio+video (NestedTensor) latent the stream is split
		   first — core SaveLatent cannot hold a NestedTensor (ComfyUI nodes.py:558 calls .contiguous()),
		   which is why the av channel files two `.latent` and pass 2 repacks them. A stage-1 run must
		   not die over bookkeeping it cannot wire: an unresolvable seam downgrades to latentReserve=false
		   + latentWarn and the movie is still paid for (SPEC §5 keeps the same-noise replay path). */
		id: "two-pass-latent-reserve",
		applies: (state) => state.kind === "video" && state.stage2Requested !== true && state.twoPassInfo?.twoPass === true,
		async run(state) {
			const plan = state.latentPlan ?? { mode: "none", reason: "该图没有二采结构", cut: null, slot: null };
			if (plan.mode !== "av" && plan.mode !== "plain") return;
			try {
				const built = addStageOneLatentBranch(state.graph, plan, { prefix: savePrefixOf(state) });
				if (built.branch) {
					state.graph = built.graph;
					state.latentBranch = built.branch;
				} else if (built.alreadySaved) {
					// the author files exactly that latent themselves: the channel works, our nodes are not needed
					state.latentAlreadySaved = built.skipped;
				} else {
					state.latentSkipped = built.skipped ?? "未添加潜空间预留";
					state.latentPlan = { ...plan, mode: "none", reason: state.latentSkipped };
				}
			} catch (error) {
				state.latentSkipped = `自动预留失败：${error?.message ?? String(error)}`;
				state.latentPlan = { ...plan, mode: "none", reason: state.latentSkipped };
			}
		},
	},
	{
		/* SPEC 0.6.2 需求②（t30）: minimax / MOSS authors wire a prompt-REWRITE pipeline between the
		   caller's text and the conditioning node (TextGenerate / StringReplace / a ComfySwitchNode /
		   even a custom node this install does not have), and ComfyUI always runs it — so the model
		   would never see the user's words unchanged, no matter how the panel binds them. The plugin
		   therefore always bypasses it: it hangs its own PrimitiveStringMultiline holding `{{prompt}}`
		   on the conditioning node's prompt input and deletes the chain. This runs BEFORE opaque-nodes
		   on purpose: on the 超屌 export the rewrite chain IS the cluster of uninstalled custom nodes,
		   so cutting it first is what lets the run proceed instead of tripping the unknown-node gate.
		   The `{{prompt}}` text is filled by the same per-attempt placeholder / bindings pass everything
		   else uses, so 二采 and retry reuse this one cut rather than a second implementation. */
		id: "rewrite-bypass",
		async run(state) {
			const given = state.params?.prompt ?? state.entry?.defaults?.prompt;
			if (typeof given !== "string" || given === "") {
				// Nothing to protect: with no caller prompt the author's own chain is exactly what this
				// workflow was built to run, so leave the graph untouched (0.6.1 behaviour) instead of
				// handing the model a literal `{{prompt}}`.
				state.rewriteSkipped = "no-prompt-value";
				return;
			}
			const bypassed = materializeRewriteBypass(state.graph);
			if (bypassed.injected.length > 0) state.rewriteInjected = bypassed.injected;
			if (bypassed.pruned.length > 0) state.rewritePruned = bypassed.pruned;
		},
	},
	{
		/* t29 (0.6.2): nodes with no `class_type` are custom nodes this ComfyUI does not have, so
		   they cannot run. Runs AFTER two-pass-detect on purpose: stage-1 pruning may already have
		   removed the node, and the pruning above is what makes `state.graph` the copy everything
		   downstream (bindings, injection, submit) uses. Drops what no delivery needs; refuses to
		   run at all when something that survives still reads from one. */
		id: "opaque-nodes",
		async run(state) {
			const { dropped, blockers } = dropUnneededOpaqueNodes(state.graph);
			if (dropped.length > 0) state.opaqueDropped = dropped;
			const leftover = opaqueNodesOf(state.graph);
			if (leftover.length === 0 && blockers.length === 0) return;
			throw new Error(opaqueBlockedMessage(leftover, blockers));
		},
	},
	{
		id: "merge-params",
		async run(state) {
			const { entry, params } = state;
			const baseParams = { ...(entry.defaults ?? {}), ...stripUndefined(params) };
			state.baseParams = baseParams;
		},
	},
	{
		/* 0.9.7 ⑬（docs/0.9.7-prompt-guard-recon.md §3.1，主修）：局部重绘的 prompt 必填门。
		   一条门挡三条入口 —— 模型工具路（index.js execute）、卡片 HTTP 路（POST /comfyui/inpaint/run）、
		   重抽重放（lib/routes/retry.js → index.js dispatch，不经过宿主 schema）—— 都汇到这条流水线。
		   排在这里是硬要求：下面的 inpaint-mask 步会把蒙版字节经 /upload/image 交给 ComfyUI，
		   门排在它后面就变成「东西都交出去了才说不」。
		   判据读【state.params】= 调用方原样交的那一份，不读 merge-params 合出来的 baseParams：
		   后者已经把 entry.defaults 混进来，拿它判等于把用户明令禁止的「静默回落到条目默认提示词」当合法。
		   真 store 上 H3-image 的 defaults 是空的、图里 #10.prompt 挂着一句字面词 ⇒ 旧行为是省略 prompt
		   也照跑那句字面词（D1/D3），空串与空白串照喂模型（D2/D4），null 也被写进绑定（D5）。
		   顺带关掉同症状的第二处：promptText（:2429）把 runParams.prompt 当条目选型文本喂 pickWorkflow，
		   省略 prompt 会默默挑到另一条同名 inpaint 条目（★H3-image vs H3-image---home，后者是远程专用）。 */
		id: "inpaint-prompt-required",
		applies: (state) => state.kind === "inpaint",
		async run(state) {
			if (inpaintPromptSubmitted(state.params?.prompt)) return;
			const entryName = state.entry?.name ?? null;
			const bindings = Array.isArray(state.entry?.bindings) ? state.entry.bindings : [];
			/* 抛 InpaintParamError（不是裸 Error）：卡片那一路经 lib/routes/inpaint.js 的 catch 白拿 400，
			   裸 Error 会变成 500 + 「局部重绘提交失败：」前缀。文案唯一来源在 lib/inpaint.js。 */
			throw new InpaintParamError(
				inpaintMissingPromptRejection({
					entryName,
					graphLiteral: inpaintGraphPromptLiteral(state.graph, bindings),
					where: `comfy_inpaint 与卡片提交共用的运行前检查（条目「${entryName ?? "未点名"}」的 inpaint-prompt 步骤：两条路都要过这一关，蒙版一次都没上传）`,
				}),
				"prompt",
			);
		},
	},
	{
		/* 0.5.0 TTS 表单 (t8, tightened by the t9 review / OBS-D): the speaker input lives on
		   `narrator_voice`, but a kind=tts entry saved by the panel BEFORE the R11 name-shape fix
		   carries no `voice` binding (the old rule only matched an input literally named `voice`),
		   and applyBindings silently skips an unbound ph — so a direct POST /comfyui/tts/run handed
		   every matrix row the workflow's own default voice and the 勾选表 changed nothing. Locate the
		   input on the graph and add the same kind of in-memory binding the seed step below adds: the
		   stored entry is copied, never rewritten, so nothing lands on disk and an entry the user
		   re-saves later stays exactly theirs.
		   OBS-D: an entry that merely MENTIONS a voice used to be enough to skip this step, but the
		   panel can rename or delete that input (or something can wire over it) while the stale binding
		   stays in the table — then the step skipped, applyBindings skipped it too, and the batch fell
		   back to the graph's default speaker with nothing said about it. So the early exit now
		   requires the binding to be LIVE (ttsVoiceBindingIsLive): a still-valid user binding is left
		   exactly as theirs, while a dead one is dropped and replaced by the freshly resolved target —
		   again only on the in-memory copy — with the swap reported on the run result. A graph without
		   a usable voice input stays untouched. */
		id: "tts-voice-autobind",
		applies: (state) => state.kind === "tts",
		async run(state) {
			const target = findTtsVoiceTarget(state.graph);
			if (target === null) return;
			const bindings = Array.isArray(state.entry.bindings) ? state.entry.bindings : [];
			const voiceBindings = bindings.filter((binding) => binding?.ph === "voice");
			// one live user binding is enough to honour them: never take the ph over twice
			if (voiceBindings.some((binding) => ttsVoiceBindingIsLive(state.graph, binding))) return;
			const binding = { node: target.node, input: target.input, ph: "voice" };
			if (voiceBindings.length === 0) {
				state.entry = { ...state.entry, bindings: [...bindings, binding] };
				return;
			}
			/* every voice binding the entry carries is dead: replace them with the real target instead of
			   letting the whole matrix quietly speak in the workflow's own default voice. */
			const stale = voiceBindings.map((row) => `node ${row?.node ?? "?"}.${row?.input ?? "?"}`).join("、");
			state.ttsVoiceNote = `工作流 "${state.entry.name ?? state.kind}" 存的 voice 绑定（${stale}）在这个图里已经不存在或为空，已改绑到 node ${target.node}.${target.input}（只影响本次运行，不写回 store）。`;
			state.entry = {
				...state.entry,
				bindings: [...bindings.filter((row) => row?.ph !== "voice"), binding],
			};
		},
	},
	{
		/* 0.5.0 TTS 表单 (t2): a 重抽 of the same line must not hand back the identical clip. The TTS
		   text node keeps its own `seed` (IndexTTS: node 3 of the example graph), and the attempt loop
		   only re-draws a seed when NOTHING pinned one — so a direct tts/run call that names a seed per
		   matrix row, or an entry whose defaults pin one, would repeat that value for every attempt of
		   the round. This step locates the seed input on the graph itself (the stored binding table only
		   sees it when it was an unwired constant at analyze time), adds the in-memory binding the
		   attempt half needs, and pins a base seed so attempt i runs with base+i — a ladder the sidecar
		   and the receipt then report per artifact. A graph whose seed is wired to a control node is
		   left exactly as authored: nothing is pinned, nothing is bound. */
		id: "tts-seed-rotation",
		applies: (state) => state.kind === "tts",
		async run(state) {
			const target = findTtsSeedTarget(state.graph);
			if (target === null) return;
			const bindings = Array.isArray(state.entry.bindings) ? state.entry.bindings : [];
			if (!bindings.some((binding) => binding?.ph === "seed" && String(binding?.node) === target.node && binding?.input === target.input)) {
				state.entry = { ...state.entry, bindings: [...bindings, { node: target.node, input: target.input, ph: "seed" }] };
			}
			if (state.baseParams.seed === undefined) state.baseParams.seed = randomInt(0, 2 ** 31 - 1_000);
			state.ttsSeedBase = state.baseParams.seed;
		},
	},
	{
		/* 0.6.3 T13 (t38) + 0.6.5 T14 (t46): a TTS entry may bind the voice knobs the panel now offers
		   (max_chars_per_chunk / max_text_tokens_per_segment / temperature / top_p / top_k / the
		   eight IndexTTS emotion weights). A bound knob the caller AND entry.defaults both left unset
		   used to fall straight to the table — fine while binding one was a deliberate hand-wiring
		   act, wrong once R19 binds all thirteen at import: the table would then overwrite whatever
		   the author typed (the F5 example's 400, the user's own 120 / 0.6 / 0.8 / 30) on every run.
		   So the fill order is now 显式 params > entry.defaults > 图内字面值 > 默认表, and `state.graph`
		   here is the copy the earlier steps already cleaned (rewrite-bypass cut its chain,
		   opaque-nodes dropped the uninstalled ones) — the same graph the prompt is posted from, which
		   is exactly why writing its own literal back is a no-op instead of a change. An entry binding
		   none of these names still gets nothing injected: example workflows and the old
		   text/voice/seed-only entries stay byte-identical. The plugin never estimates a value on its
		   own — that is the caller's job, per the user's decision. */
		id: "tts-param-defaults",
		applies: (state) => state.kind === "tts",
		async run(state) {
			const filled = ttsParamDefaultsFor(state.entry?.bindings, state.baseParams, state.graph);
			if (Object.keys(filled).length === 0) return;
			Object.assign(state.baseParams, filled);
			state.ttsParamFilled = Object.keys(filled);
		},
	},
	{
		/* T17 (0.6.6): a knob the caller named explicitly must reach the graph even when the entry never
		   bound it. Until now the ONLY way a param reached the posted prompt was a binding row
		   (applyBindings) — an entry carrying text/voice/seed rows alone silently dropped every
		   temperature / top_p / emotion value the caller submitted, and that is the user's 「并不能传递
		   参数」. Direct injection is deliberately NARROWER than the binding path, four limits:
		     · only the whitelist 13 keys — validate/sanitize still 400 an unknown or out-of-range key
		       upstream of this step, so injection never gets a chance to bypass that gate;
		     · only keys this entry did NOT bind (a bound ph belongs to applyBindings: one knob, one
		       landing spot per run, so it can never be written twice with two different values);
		     · only a node input whose NAME is this key verbatim AND whose current value is a finite
		       number — an input already wired to another node (["42",0]) belongs to that node, and a
		       null/"" input the panel cleared stays cleared (the plugin does not invent inputs);
		     · only on state.graph — the copy this run posts from. Nothing here is ever written back to
		       the store, to entry.defaults, or to a record, which is what 「不会改写 API 的默认设置」 means.
		   The source is `state.params`: explicitly submitted params ONLY. entry.defaults and the
		   fallback table are excluded on purpose — the API's stored defaults are not an instruction for
		   this batch, and writing them into the graph would rewrite the user's own entry at run time.
		   Placement: after merge-params (it reads state.params) and before the graph is handed to the
		   attempt loop / applyBindings, so the value it writes is the one ComfyUI actually sees. */
		id: "tts-param-direct",
		applies: (state) => state.kind === "tts",
		async run(state) {
			const directives = directTtsParams(state.params, state.entry?.bindings);
			if (Object.keys(directives).length === 0) return;
			const applied = applyTtsParamDirectives(state.graph, directives);
			const landed = new Set(applied.written.map((row) => row.key));
			if (applied.count > 0) {
				state.ttsParamDirectives = applied.written.map((row) => `#${row.node}.${row.key}=${row.value}`);
			}
			const skipped = Object.keys(directives).filter((key) => !landed.has(key));
			if (skipped.length > 0) {
				/* Nothing in this graph carries that input — say so in the receipt instead of letting
				   the caller believe the knob took effect. Honest silence is worse than a loud no. The
				   partial case matters just as much: when one key landed and another did not, the receipt
				   has to name the one that did not. */
				state.ttsParamDirectSkipped = skipped;
			}
		},
	},
	{
		/* Requirement 12: nothing used to stop a call that asked for an aspectRatio on an entry
		   with no `aspect_ratio` slot — applyBindings silently skipped the unbound ph, the
		   leftover check only reports the opposite direction, and the pinned width/height landed,
		   so the user got a square image out of "16:9" with no warning. Fails HERE, before the
		   prompt is posted; the wording carries the entry's own slot list so the caller can fix
		   the call from the message alone. */
		id: "aspect-ratio-slots",
		applies: (state) => state.params?.aspect_ratio !== undefined,
		async run(state) {
			/* F-36 FIRST, and it must stay first: when the call already carries an explicit size
			   that matches the asked ratio, the aspectRatio is redundant — accept it, drop the
			   parameter, and carry the reason into the result (state.aspectRatioNote →
			   result.aspectRatioNote → drawSummary's prose line). Only when this is NOT the fold
			   case does the F-35 refusal run, unchanged. */
			const note = foldRedundantAspectRatio(state.entry, state.params, state.config);
			if (note !== null) {
				state.aspectRatioNote = note;
				/* merge-params already merged the (now dropped) parameter into baseParams; delete it
				   there too so nothing injects it and the sidecar records what actually ran */
				if (state.baseParams !== null && typeof state.baseParams === "object") delete state.baseParams.aspect_ratio;
				return;
			}
			// `config` rides along so the size the error suggests is computed against the same
			// megapixel / alignment settings this very call would have used (F-35).
			assertAspectRatioSlot(state.entry, state.params, state.config);
		},
	},
	{
		/* SPEC-video-twopass.md §4: the second pass re-runs the *whole* graph on the noise the
		   first pass used. The one-pass sidecar is what makes that reproducible: its params are
		   merged back (duration/aspect/steps the caller did not repeat) and its seed wins, so
		   `params.seed` → the entry's seed binding lands the identical value on the noise node
		   (#256 RandomNoise.noise_seed in minimax-h3-video). */
		id: "two-pass-stage2-source",
		applies: (state) => state.kind === "video" && state.stage2Requested === true,
		async run(state) {
			await planStageTwoRun(state, state.fromVideo, state.exec);
			const { entry } = state;
			state.baseParams = { ...(entry.defaults ?? {}), ...stripUndefined(state.params) };
			/* path B (same-noise replay) re-runs the whole graph, so the one-pass movie would be produced
			   a second time: drop its sinks first — only the second-pass film belongs to this run. On the
			   latent channel (0.8.1 需求1b) the pass-1 chain leaves the graph two steps later, wholesale,
			   but pruning its delivery sinks here is still what keeps a stray pass-1 output node out. */
			state.twoPassInfo = state.twoPassInfo ?? detectTwoPass(state.graph);
			state.stage2Pruned = pruneStageOneOutputs(state.graph, state.twoPassInfo);
		},
	},
	{
		/* 0.2.1 global constraint: CFG ≤ 1 makes the unconditional branch cancel out, so a
		   negative prompt has no effect and only costs an extra text encode. Clear the param
		   rather than delete it — an empty string still satisfies a `{{negative}}` placeholder
		   in a yaml graph (no leftover error) while the graph's authored negative is muted. */
		id: "cfg-negative-guard",
		async run(state) {
			const { baseParams } = state;
			if (baseParams === null || typeof baseParams !== "object") return;
			const cfg = Number(baseParams.cfg);
			if (!Number.isFinite(cfg) || cfg > 1) return;
			if (typeof baseParams.negative !== "string" || baseParams.negative === "") return;
			baseParams.negative = "";
		},
	},
	{
		id: "size-context",
		applies: (state) => state.kind === "image" || state.kind === "edit" || state.kind === "video",
		async run(state) {
			const { config, entry, kind, params } = state;
			const sizeProvided = params.width !== undefined || params.height !== undefined;
			const entryHasWH = entry.defaults?.width !== undefined || entry.defaults?.height !== undefined;
			// §6: an entry whose bindings reach a selector node (ph megapixel) sizes itself
			const entryHasSelector = (entry.bindings ?? []).some((binding) => binding?.ph === "megapixel");
			/* the §5 stop gate is an image/edit rule; a video entry always carries its own
			   selector or its own dims, so it keeps the auto path and is never refused */
			const sizeMode =
				kind === "video" ? "auto" : kind === "image" ? settingsOf().resolveImageMode(config.imageSizeMode) : settingsOf().resolveEditMode(config.editSizeMode);
			state.entryHasSelector = entryHasSelector;
			state.entryHasWH = entryHasWH;
			state.sizeMode = sizeMode;
			state.sizeProvided = sizeProvided;
		},
	},
	{
		id: "stop-gate",
		applies: (state) => (state.kind === "image" || state.kind === "edit"),
		async run(state) {
			const { entryHasSelector, entryHasWH, sizeMode, sizeProvided } = state;
			// §5 stop gate: "ask" + nothing to size the run with → refuse, do not queue
			if (sizeMode === "ask" && !sizeProvided && !entryHasWH && !entryHasSelector) {
				throw new Error(
					"未指定分辨率（sizeMode=ask）。请先用 ask_user_question 向用户询问宽高比（可给 1:1 / 4:3 / 3:4 / 16:9 / 9:16 选项），拿到答复后带 size 参数重试。",
				);
			}
		},
	},
	{
		id: "selector-inject",
		applies: (state) => (state.kind === "image" || state.kind === "edit" || state.kind === "video") && state.entryHasSelector,
		async run(state) {
			const { baseParams, config, entry, kind } = state;
			/* §6: the node turns these two inputs into width/height (output slots 0/1), so the
			   plugin derives nothing. The panel value for this kind drives the node — clamped
			   into the node's own input range (its `multiple` tops out at 128 while the config
			   allows 256) — and an entry that pins `megapixel` in its defaults keeps its pin.
			   video reuses the same node: its panel row is videoMp/videoMultiple.
			   T4 (0.6.0 需求⑦): the entry rides into sizeDefaultsOf so an entry that opted into its
			   own megapixel injects THAT number (mp=2 on the entry → 2 MP here), while its alignment
			   step still comes from the global setting. An entry with no settings gets the identical
			   global resolution 0.5.0 used. */
			const { mp, multiple } = sizeDefaultsOf(config, kind, entry);
			if (baseParams.megapixel === undefined) baseParams.megapixel = clampNodeMp(mp);
			if (baseParams.multiple === undefined) baseParams.multiple = clampNodeMultiple(multiple);
		},
	},
	{
		id: "size-defaults",
		applies: (state) => (state.kind === "image" || state.kind === "edit") && !state.entryHasSelector,
		async run(state) {
			const { baseParams, config, entry, entryHasWH, kind, params, sessionCwd, sizeProvided } = state;
			const basePath =
				kind === "edit" && typeof params.image_path === "string"
					? isAbsolute(params.image_path)
						? params.image_path
						: resolve(sessionCwd ?? process.cwd(), params.image_path)
					: undefined;
			/* T4 (0.6.0 需求⑦): mp/multiple come from sizeDefaultsOf, i.e. the entry's own megapixel
			   override applies here too (the width/height this derives is the size the entry asked for)
			   while the alignment step stays global. Same resolver as the selector-inject step above and
			   as the panel/comfy_inspect/catalogue read, so no surface can show a different number.
			   An entry with no settings resolves through the identical chain 0.5.0 used. */
			const { mp, multiple } = sizeDefaultsOf(config, kind, entry);
			const auto = resolveSizeDefaults({
				kind,
				mp,
				multiple,
				sizeProvided,
				entryHasWH,
				basePath,
			});
			if (auto !== null) {
				if (baseParams.width === undefined) baseParams.width = auto.width;
				if (baseParams.height === undefined) baseParams.height = auto.height;
			}
		},
	},
	{
		/* 1.0.3 需求②（comfy_inpaint / kind=inpaint）：局部重绘的采样百万像素回归。面板的全局 inpaintMp、
		   条目级 settings.mp、工具入参 mp 说的是同一个意思 —— 【蒙版那块重绘的采样面积】（1 MP = 1e6 px，
		   窗口 0.5–4，缺省 1）。这一步把它换算成链里缩放节点自己的输入，直接写进 state.graph（attempt 期
		   inject-placeholders 才 structuredClone），不需要 LLM 介入、也不经过提示词改写那条链：
		     · Goohai 链：图像缩放范围孤海.最大尺寸 = 采样【长边】= clamp(round_整除数(sqrt(mp*1e6*(W/H))),
		       最小尺寸, 4096)，W/H 用本次主图宽高比（近似：用整张主图的比例而非蒙版 bbox，注释定案见 recon §2）。
		       若该输入是 LINK 指向 GoohaiUniversalSlider ⇒ 改写滑杆的 值 与 ghs_dom（同步成同一数字字符串）。
		     · Layerstyle 链：LayerUtility: ImageScaleByAspectRatio V2.scale_to_length = round(mp*1000)（kilo-pixel），
		       并同时写 scale_to_side="total_pixel(kilo pixel)"，round_to_multiple 保持原值。
		   四条窄限定（照 tts-param-direct / upscale-target 的先例）：只写白名单节点/输入；只写未被条目绑定占用的；
		   只写当前值是有限数的输入（LINK 走滑杆那一支）；只写 state.graph。没有落点 ⇒ 不写、回执诚实点名。
		   取值四级照 upscale-target：显式 params.mp（越窗 THROW，不夹）→ 条目 settings.mp → 全局 inpaintMp → 缺省。 */
		id: "inpaint-chain-scale",
		applies: (state) => state.kind === "inpaint",
		async run(state) {
			const { config, entry, params, sessionCwd } = state;
			const graph = state.graph;
			const notes = [];
			const detected = detectChainVariant(graph);
			if (detected.mixed === true || detected.variant === null) {
				state.inpaintChainScale = {
					mp: null,
					variant: detected.variant ?? null,
					written: [],
					notes: [],
					skippedReason: detected.mixed === true ? "mixed-chains" : "no-chain",
					sourceWidth: null,
					sourceHeight: null,
				};
				return;
			}
			const variant = detected.variant;
			const explicit = params.mp;
			let mp;
			if (explicit !== undefined && explicit !== null) {
				const parsed = Number(explicit);
				if (!Number.isFinite(parsed) || parsed < MP_MIN || parsed > MP_MAX) {
					throw new Error(`mp 必须是 ${MP_MIN}–${MP_MAX} 之间的数值（局部重绘的采样面积，只对带蒙版处理链标签的条目生效；收到 ${JSON.stringify(explicit)}）`);
				}
				mp = parsed;
			} else {
				mp = effectiveEntrySettings(settingsOf(), config, entry)?.mp ?? settingsOf().resolveInpaintMp(config.inpaintMp);
			}
			const sourceRaw = typeof params.image_path === "string" ? params.image_path.trim() : "";
			const sourceAbs = sourceRaw === "" ? null : isAbsolute(sourceRaw) ? sourceRaw : resolve(sessionCwd ?? process.cwd(), sourceRaw);
			const dims = sourceAbs === null ? null : readImageDimsHead(sourceAbs);
			/* 条目绑定占用的输入不写（与 apply-bindings 同一份 boundKeys 口径）：用户真把某枚 ph 绑到这个输入时，
			   那条通道才是真值，这一步不跟它抢。 */
			const boundKeys = new Set((entry?.bindings ?? []).filter((b) => typeof b?.node === "string" && typeof b?.input === "string").map((b) => `${b.node}::${b.input}`));
			const isBound = (node, input) => boundKeys.has(`${node}::${input}`);
			const findNode = (canonicalId, className) => {
				if (graph[canonicalId]?.class_type === className) return canonicalId;
				for (const [id, node] of Object.entries(graph)) {
					if (node?.class_type === className) return id;
				}
				return null;
			};
			const written = [];
			let skippedReason = null;
			if (variant === "goohai") {
				const scalerId = findNode("dshic_g_scalerange", "图像缩放范围孤海");
				if (scalerId === null) {
					skippedReason = "no-scaler-node";
					notes.push(`这条 Goohai 链里找不到「图像缩放范围孤海」节点，插件没有落点写采样尺寸（mp=${mp}），图一个字节没改。`);
				} else if (isBound(scalerId, "最大尺寸")) {
					skippedReason = "bound-input";
					notes.push(`图像缩放范围孤海 #${scalerId}.最大尺寸 已被条目绑定占用，采样尺寸由那条绑定供值，这一步不写（mp=${mp}）。`);
				} else if (dims === null) {
					skippedReason = "no-source-dims";
					notes.push(`读不到主图像素尺寸，无法按宽高比折算采样长边（mp=${mp}）：Goohai 链的采样尺寸这次没写进工作流。请带 image 参数（本地图片绝对路径）再跑。`);
				} else {
					const scalerInputs = graph[scalerId].inputs ?? (graph[scalerId].inputs = {});
					const divisor = Number(scalerInputs.整除数);
					const div = Number.isFinite(divisor) && divisor > 0 ? divisor : 32;
					const minSize = Number.isFinite(Number(scalerInputs.最小尺寸)) ? Number(scalerInputs.最小尺寸) : 768;
					/* 长边折算用整张主图的宽高比（近似，非蒙版 bbox）：定案见 recon §2，改 bbox 只需改这一行与测试期望。 */
					const rawLong = Math.sqrt(mp * 1e6 * (dims.width / dims.height));
					const long = Math.min(4096, Math.max(minSize, Math.round(rawLong / div) * div));
					const current = scalerInputs.最大尺寸;
					if (Array.isArray(current)) {
						const sliderId = String(current[0]);
						const slider = graph[sliderId];
						if (slider?.class_type === "GoohaiUniversalSlider" && !isBound(sliderId, "值")) {
							const fromVal = slider.inputs?.值;
							slider.inputs ??= {};
							slider.inputs.值 = long;
							slider.inputs.ghs_dom = String(long);
							written.push({ node: sliderId, input: "值", from: typeof fromVal === "number" ? fromVal : null, to: long });
							written.push({ node: sliderId, input: "ghs_dom", from: null, to: String(long) });
							notes.push(`mp=${mp} → 采样长边 ${long}（按 ${dims.width}:${dims.height} 主图折算，整除 ${div}）：写进 GoohaiUniversalSlider #${sliderId} 的 值 与 ghs_dom（图像缩放范围孤海 #${scalerId}.最大尺寸 由这枚滑杆供值）。`);
						} else {
							skippedReason = "link-not-slider";
							notes.push(`这条链的最大采样尺寸由工作流自己的节点供值（图像缩放范围孤海 #${scalerId}.最大尺寸 连到 #${sliderId}，不是可写的 GoohaiUniversalSlider），插件没有落点，mp=${mp} 没写进去。`);
						}
					} else if (typeof current === "number" && Number.isFinite(current)) {
						scalerInputs.最大尺寸 = long;
						written.push({ node: scalerId, input: "最大尺寸", from: current, to: long });
						notes.push(`mp=${mp} → 采样长边 ${long}（按 ${dims.width}:${dims.height} 主图折算，整除 ${div}）：写进图像缩放范围孤海 #${scalerId}.最大尺寸。`);
					} else {
						skippedReason = "no-landing";
						notes.push(`这条链的最大采样尺寸由工作流自己的节点供值，插件没有落点，mp=${mp} 没写进去。`);
					}
				}
			}
			else {
				const scaleId = findNode("dshic_l_scale", "LayerUtility: ImageScaleByAspectRatio V2");
				if (scaleId === null) {
					skippedReason = "no-scaler-node";
					notes.push(`这条 Layerstyle 链里找不到「LayerUtility: ImageScaleByAspectRatio V2」节点，插件没有落点写采样尺寸（mp=${mp}），图一个字节没改。`);
				} else if (isBound(scaleId, "scale_to_length") || isBound(scaleId, "scale_to_side")) {
					skippedReason = "bound-input";
					notes.push(`LayerUtility: ImageScaleByAspectRatio V2 #${scaleId} 的 scale_to_length/scale_to_side 已被条目绑定占用，采样尺寸由那条绑定供值，这一步不写（mp=${mp}）。`);
				} else {
					const inputs = graph[scaleId].inputs ?? (graph[scaleId].inputs = {});
					if (typeof inputs.scale_to_length === "number" && Number.isFinite(inputs.scale_to_length)) {
						const kilo = Math.round(mp * 1000);
						const fromLen = inputs.scale_to_length;
						const fromSide = typeof inputs.scale_to_side === "string" ? inputs.scale_to_side : null;
						inputs.scale_to_length = kilo;
						inputs.scale_to_side = "total_pixel(kilo pixel)";
						written.push({ node: scaleId, input: "scale_to_length", from: fromLen, to: kilo });
						written.push({ node: scaleId, input: "scale_to_side", from: fromSide, to: "total_pixel(kilo pixel)" });
						notes.push(`mp=${mp} → scale_to_length=${kilo}（total_pixel(kilo pixel)，即 ${mp} MP 采样面积）：写进 LayerUtility: ImageScaleByAspectRatio V2 #${scaleId}，round_to_multiple 保持原值。`);
					} else {
						skippedReason = "no-landing";
						notes.push(`这条链的 scale_to_length 由工作流自己的节点供值（不是有限数字面量），插件没有落点，mp=${mp} 没写进去。`);
					}
				}
			}
			state.inpaintChainScale = { mp, variant, written, notes, skippedReason: written.length === 0 ? (skippedReason ?? "no-landing") : null, sourceWidth: dims?.width ?? null, sourceHeight: dims?.height ?? null };
		},
	},
	{
		id: "upload-image-path",
		async run(state) {
			const { baseParams, baseUrl, exec, params } = state;
			if (params.image_path !== undefined) {
				const uploaded = await uploadImage(baseUrl, params.image_path, exec.signal);
				baseParams.image_name = uploaded.name;
				baseParams.image_subfolder = uploaded.subfolder;
				baseParams.image_type = uploaded.type;
			}
			// multi-slot edit workflows: every extra image goes through the same upload path
			// and lands in its own {{image_nameN}} slot (subfolder folded into the name, because
			// a bound LoadImage node only ever reads a single `image` input)
		},
	},
	{
		id: "upload-image-slots",
		async run(state) {
			const { baseParams, baseUrl, exec, params } = state;
			/* 0.8.6 R6 (t16 需求6): edit workflows can take up to eight pictures. The first four slots
		   existed before this change; slots 5..8 ride the same ladder so a marked multi-image entry
		   can receive image_name5..image_name8 without a second upload path. */
		for (let slot = 2; slot <= 8; slot += 1) {
				const filePath = params[`image${slot}`];
				if (filePath === undefined) continue;
				const uploaded = await uploadImage(baseUrl, filePath, exec.signal);
				baseParams[`image_name${slot}`] = uploaded.subfolder ? `${uploaded.subfolder}/${uploaded.name}` : uploaded.name;
			}

		},
	},
	{
		/* 0.9.9 需求②（comfy_upscale / kind=upscale）：高清放大的「目标」半。面板与工具说的是同一个意思 ——
		   【放大完成后的目标面积】（upscaleMp：缺省 4K = 8.2944 MP，下限 2K = 3.6864 MP）；那两份范例要的却是
		   两种不同的东西，所以这一步把三个候选值一次算全写进 baseParams，由 applyBindings 只写条目真正绑上的
		   那一个（三个 ph 各自与它所落的节点输入【同单位】⇒ applyBindings 不按 ph 换算也不会写错单位）：
		     · A（comfyui 原生 SeedVR2 模板）绑 ResizeImageMaskNode 的 resize_type.multiplier —— 那是
		       「输出 = 输入 × multiplier」的【每边】倍率，所以 multiplier = sqrt(目标面积 ÷ 原图像素面积)，
		       必须读得到原图尺寸才换算得出来；
		     · B（SeedVR2VideoUpscaler）绑 resolution —— 节点自己保比例，resolution 是【目标短边像素】
		       （上游 README：Target resolution for shortest edge），所以 short = round(sqrt(目标面积 × min(r,1/r)))；
		     · 作者把 A 条目改存 resize_type="scale total pixels" 时绑 resize_type.megapixels —— 那一路节点
		       自己按面积算宽高，但它读的是 1024² 单位的 MP（不是插件的 1e6）⇒ 写进 target_mp 的仍是
		       插件口径（1 MP = 1e6 px），落点会比目标面积小 4.9%（4K 的 8.2944 插件口径 = 7.9102 节点口径）；
		       这一步不按 ph 偷偷换算（同一个 ph 落到别的节点时口径可能相反），差异由下面那条 note 明说，
		       并记在 docs/0.9.9-upscale-explore.md §3；随包的两份范例都不走这一路：A 绑 target_mult、B 绑 target_short。
		   参数落点仍然只有 apply-bindings 这一条通道，插件没有第二条私有注入路。 */
		id: "upscale-target",
		applies: (state) => state.kind === "upscale",
		async run(state) {
			const { baseParams, config, entry, params, sessionCwd } = state;
			const notes = [];
			/* 目标面积的四級：显式 targetMp（工具参数，用户明说才传）→ 条目级 settings.mp → 全局 upscaleMp
			   → 4K 缺省。后三級由 effectiveEntrySettings 合成一个数（lib/settings.js 的 UPSCALE_KEYS 那把尺子，
			   与面板 / comfy_inspect / 目录行同源），这里只多问一级显式值。显式值越界一律【拒绝】不夹紧：
			   面板与工具边界同理（这里【只有一份】窗口校验：工具参数与面板补丁都落到这一步，
			   index.js 不再重复判窗口，免得两份数字会漂），别让一个被悄悄夹过的数冒充用户要的目标。 */
			const explicit = params.targetMp;
			let targetMp;
			if (explicit !== undefined && explicit !== null) {
				const parsed = Number(explicit);
				if (!Number.isFinite(parsed) || parsed < UPSCALE_MIN_MP || parsed > UPSCALE_MAX_MP) {
					throw new Error(`targetMp 必须是 ${UPSCALE_MIN_MP}–${UPSCALE_MAX_MP} 之间的数值（高清放大的目标是【放大完成后的面积】：2K=3.6864 是下限、4K=8.2944 是缺省、16.777 约等于 4096×4096 是上限；收到 ${JSON.stringify(explicit)}）`);
				}
				targetMp = parsed;
			} else {
				targetMp = effectiveEntrySettings(settingsOf(), config, entry)?.mp ?? settingsOf().resolveUpscaleMp(config.upscaleMp);
			}
			/* 原图像素：只认这次经手的本地文件（params.image_path —— 工具参数 image 与面板卡片都落这一条）。
			   EXIF orientation 在这不影响结果：换只用得上面积与短边，两者对 W/H 互换都不变量（lib/pixels.js
			   readImageDims 会按 EXIF 交换宽高，照用即可）。 */
			const sourceRaw = typeof params.image_path === "string" ? params.image_path.trim() : "";
			const sourceAbs = sourceRaw === "" ? null : isAbsolute(sourceRaw) ? sourceRaw : resolve(sessionCwd ?? process.cwd(), sourceRaw);
			const dims = sourceAbs === null ? null : readImageDimsHead(sourceAbs);
			const multiplier = dims === null ? null : upscaleMultiplier(targetMp, dims.width, dims.height);
			const shortEdge = dims === null ? upscaleFallbackShortEdge(targetMp) : upscaleShortEdge(targetMp, dims.width, dims.height);
			const boundPhs = [...new Set((entry?.bindings ?? []).map((binding) => binding?.ph).filter((ph) => ph === "target_mp" || ph === "target_mult" || ph === "target_short"))];
			/* 一条都没绑：目标写死在工作流里。这不是错（作者要的就是那个固定目标），但这次面板/comfy_upscale
			   说的目标确实【没写进去】—— 按 0.9.7 那一族「没写进去要明说」的纪律，把它讲清楚。 */
			if (boundPhs.length === 0) {
				notes.push(`这次说的目标（${targetMp} MP）【没有写进工作流】：条目「${entry?.name ?? "?"}」没把任何目标输入绑到 {{target_mp}}/{{target_mult}}/{{target_short}}，放大目标用的是工作流里写死的值。要让面板/comfy_upscale 说的目标生效，请在面板里把 ResizeImageMaskNode 的 resize_type.multiplier（或 resize_type.megapixels）/ SeedVR2VideoUpscaler 的 resolution 绑上对应 ph。`);
			}
			/* A 那一路（每边倍率）换算不出来就是硬失败：倍率猜不得 —— 猜错不会报错，只会交出一张尺寸不对的图。 */
			if (boundPhs.includes("target_mult") && multiplier === null) {
				throw new Error(`高清放大换算不出每边倍率：条目「${entry?.name ?? "?"}」绑的是 {{target_mult}}（ResizeImageMaskNode 的每边倍率），而这次读不到原图像素尺寸${sourceAbs === null ? "（没带 image 参数，图名写死在工作流里）" : `（${sourceAbs} 的文件头读不出宽高）`}。请带 image 参数（本地图片绝对路径）再跑一次；或在面板里把这条工作流的 ResizeImageMaskNode 换成 resize_type=scale total pixels 并把 resize_type.megapixels 绑到 {{target_mp}} —— 那一路节点自己按面积算，不需要插件读原图。`);
			}
			baseParams.target_mp = targetMp;
			if (multiplier !== null) {
				/* 节点窗口是硬的：ResizeImageMaskNode 的 scale by multiplier 只接受 0.01–8.0（每边线性倍率）。
				   超界就是这一发跑不成，必须【报错】而不是夹一个能跑的值 —— 夹了等于悄悄改掉用户要的目标。
				   文案点名的门槛按【本次的 targetMp】现算（0.9.9 t9 F3：写死 4K/129600 会让 2K 档的用户
				   以为 2K 也要那么大原图，门槛数与这次真正要达到的面积无关就没有意义）。倍率本身不舍入
				   （提前舍到两位小数会让出图尺寸差几像素，队长裁决 2026-12-22）。 */
				if (boundPhs.includes("target_mult") && (multiplier > UPSCALE_MULT_MAX || multiplier < UPSCALE_MULT_MIN)) {
					const area = dims.width * dims.height;
					/* 门槛 = 目标面积 ÷（节点最大倍率）²：面积按倍率的平方长，所以每边 8× 对应面积 64×。
					   这条只用来给文案一个可比的数，窗口判定本身仍是上面那一个 if（全仓唯一出口）。 */
					const minArea = Math.round((targetMp * 1e6) / (UPSCALE_MULT_MAX * UPSCALE_MULT_MAX));
					const minSide = Math.round(Math.sqrt(minArea));
					throw new Error(`高清放大的倍率超出节点窗口：原图 ${dims.width}×${dims.height}（面积 ${area} px）放大到 ${targetMp} MP 需要每边 ×${multiplier.toFixed(3)}，而 ResizeImageMaskNode 的「scale by multiplier」只接受 ${UPSCALE_MULT_MIN}–${UPSCALE_MULT_MAX}。${multiplier > UPSCALE_MULT_MAX ? `按 ${UPSCALE_MULT_MAX}× 上限算，${targetMp} MP 目标要求原图面积 ≥ ${minArea} px（约 ${minSide}×${minSide} 以上）：请换一张更大的原图，或把 targetMp 调低（这一类下限是 ${UPSCALE_MIN_MP} MP = 2K）。` : `原图面积已经比目标还大，这一发不需要放大：要么换更小的目标（上限 ${UPSCALE_MAX_MP} MP），要么直接原样交付。`}`);
				}
				baseParams.target_mult = multiplier;
			}
			baseParams.target_short = shortEdge;
			/* 回执要能说清「这一发到底按什么目标跑的」：绑的是哪个 ph、换算出来是多少、预计出图多大。 */
			if (boundPhs.includes("target_mult") && multiplier !== null && dims !== null) {
				// 倍率超窗在上面那一步已经抛错了：同一条窗口规则只留一处出口，免得两份文案会漂。
				notes.push(`高清放大目标 ${targetMp} MP：原图 ${dims.width}×${dims.height} ⇒ ResizeImageMaskNode 每边倍率 ${multiplier.toFixed(3)}，预计出图约 ${Math.round(dims.width * multiplier)}×${Math.round(dims.height * multiplier)}`);
			} else if (boundPhs.includes("target_short")) {
				notes.push(`高清放大目标 ${targetMp} MP：SeedVR2VideoUpscaler 按目标短边 ${shortEdge}px 跑${dims === null ? `（这次读不到原图尺寸，短边按 16:9 兜底口径算出；节点会按它实际看到的画面保比例，出图仍与原图同比例）` : `（原图 ${dims.width}×${dims.height}）`}`);
			} else if (boundPhs.includes("target_mp")) {
				notes.push(`高清放大目标 ${targetMp} MP：按目标面积写进工作流（${dims === null ? "本次未读原图尺寸" : `原图 ${dims.width}×${dims.height}`}）。注意 ResizeImageMaskNode 的 megapixels 输入读的是 1024² 单位的 MP，与插件口径差 4.9%：这一路建议只在作者已在图里换算时使用。`);
			}
			state.upscale = {
				targetMp,
				sourceWidth: dims?.width ?? null,
				sourceHeight: dims?.height ?? null,
				multiplier,
				shortEdge,
				shortEdgeFallback: dims === null,
				boundPhs,
				notes,
			};
		},
	},
	{
		/* 0.9.10 需求①（R1.e）：缩放节点的运行期半 —— 一条步骤把四件事办完：
		   ① 透传支持面：这条图里被识别出的缩放节点，连同它【自己】的算法序列 / 模式取值 / 数值边界 /
		      能吃的 resize ph（与 comfy_inspect 同一份 classifyResizeNodes，规则不在这里重述），挂到
		      result.resizeNodes / resizeBindings ⇒ 模型可以「先查后绑」，而不是照印象猜枚举；
		   ② 提交前预检：把这一发真正会写进缩放节点的 resize 值，先在一份克隆图上跑一遍【唯一的】归一化
		      实现（applyBindings → normalizeBindValue）。RUN_PREPARE_STEPS 整体早于 RUN_ATTEMPT_STEPS ⇒
		      坏值到不了 submitPrompt，ComfyUI 一次都不会收到这张图，也就不会出现「INT 里塞了字符串 ⇒
		      整条 prompt 被静默丢掉」那条 0.9.9 之前就在防的事；重抽走 routes/retry.js → 同一个 dispatch
		      → 同一条流水线，所以这道门同样管重抽那条路（无需第二条实现）。
		   ③ 只在这条图真有缩放节点 / resize 绑定时才挂字段：其余条目的 result 与回执字节一字不变
		      （同 0.9.6 inpaint、0.9.9 upscale 那两段的纪律）。
		   窗口校验这里只对 resize_* 判，且用的是节点自己的 min/max（RESIZE_CLASS_SPECS 或实时 /object_info）；
		   target_* 三枚的窗口出口在 upscale-target（0.9.9 t9 F3「同一条窗口规则只留一处出口」），这里对
		   它们只做类型核对，不再判窗。写图仍然只有 apply-bindings 一条通道，这一步不改任何一张真图。
		   ④ F-M1（t10 审查）：「这条绑定行这次会不会写值」用的是与 applyBindings 同源的落点判据（节点在这张已验证
		      的图里，且绑定行的 input 在该节点 inputs 里）。落不下的过期行不进 bound（bound 里的行会被 index.js 的
		      resizeFactNote 念成「写进图」或「没给值」，两种念法对死行都是假话），它们进 result.resizeStaleBindings
		      + 一条点名 note；门本身不为死行抛错，因为 applyBindings 对同样的行本来就只是 continue。 */
		id: "resize-bindings",
		run(state) {
			const graph = state.graph;
			const kind = state.kind;
			// merge-params 一定跑在这之前（它合出来的那份 baseParams 就是条目 defaults + 这一次 params）：
			// 这里只原地补别名，不给 state.baseParams 整体赋值（那种写法被 tests/verify-tts-params.mjs:242 钉数）。
			const baseParams = state.baseParams ?? {};
			const params = state.params ?? {};
			const nodes = classifyResizeNodes(graph, { kind });
			const known = new Map(nodes.map((info) => [String(info.node), info]));
			/* 这一发真正经手缩放节点的绑定行：七枚 resize ph，外加落在【已识别】缩放节点上的 target_*
			   （落在未收录节点上的那三枚由 upscale-target 自己算，不在这里过一遍，免得与它的窗口打架）。 */
			const relevant = [];
			for (const binding of Array.isArray(state.entry?.bindings) ? state.entry.bindings : []) {
				const ph = binding?.ph;
				if (typeof ph !== "string") continue;
				const target = ph === "target_mp" || ph === "target_mult" || ph === "target_short";
				if (RESIZE_PH.includes(ph) || (target && known.has(String(binding?.node)))) relevant.push(binding);
			}
			if (nodes.length === 0 && relevant.length === 0) return;
			/* F-M1（t10 审查）：先把 relevant 拆成「落得下」与「落不下」两堆，判据就是 resizeStaleWhy 那份
			   （与 applyBindings 的 continue 同源）。落不下的行不进 bound（index.js:2106 会把 bound 里 willWrite
			   不为真的行念成「绑了但这次没给值」，对「给了值但这一行落不进」又是另一句假话），它们进 stale +
			   一条点名 note。预演仍然照原样把 relevant 整批交给 applyBindings：那才是真写图那条路的语义
			   （落不下的行它自己 continue，门不会为一条死行抛错）。 */
			const staleWhy = new Map();
			for (const binding of relevant) {
				const why = resizeStaleWhy(binding, graph);
				if (why !== "") staleWhy.set(binding, why);
			}
			const landable = relevant.filter((binding) => !staleWhy.has(binding));
			const landedPhs = new Set(landable.map((binding) => binding?.ph));
			/* 大小写两种写法都接：将来某个 comfy_* 工具若把参数写成 resizeAlgorithm，这里就地折成 ph 名，
			   免得一个没人接的名字静默空转（值最终仍由 apply-bindings 那一步写进图）。 */
			const notes = [];
			for (const ph of RESIZE_PH) {
				if (baseParams[ph] !== undefined) continue;
				const alias = ph.replace(/_([a-z])/g, (_all, letter) => letter.toUpperCase());
				if (alias === ph || params[alias] === undefined) continue;
				baseParams[ph] = params[alias];
				notes.push(`这次的 ${alias} 已按 ph {{${ph}}} 处理`);
			}
			const supplied = {};
			let suppliedCount = 0;
			for (const binding of relevant) {
				if (baseParams[binding.ph] !== undefined && supplied[binding.ph] === undefined) {
					supplied[binding.ph] = baseParams[binding.ph];
					suppliedCount += 1;
				}
			}
			if (suppliedCount > 0) {
				try {
					applyBindings(structuredClone(graph), relevant, supplied);
				} catch (error) {
					const support = nodes.length > 0 ? ` 这条图里的缩放节点：${nodes.map(resizeSupportLine).join("；")}。` : "";
					throw new Error(`缩放参数被拒绝（提交前就拦下，没有向 ComfyUI 交任何东西）：${error?.message ?? String(error)}${support}`);
				}
			}
			const boundPhs = new Set(relevant.map((binding) => binding.ph));
			for (const binding of relevant) {
				const why = staleWhy.get(binding);
				if (why === undefined) continue;
				notes.push(resizeStaleNote(binding, why, baseParams[binding.ph], known.get(String(binding?.node)), nodes, landedPhs.has(binding.ph) && baseParams[binding.ph] !== undefined));
			}
			for (const ph of RESIZE_PH) {
				if (baseParams[ph] === undefined || boundPhs.has(ph)) continue;
				notes.push(resizeUnboundNote(ph, baseParams[ph], nodes));
			}
			state.resize = {
				nodes: nodes.map(resizeNodeFact),
				bound: landable.map((binding) => ({
					node: binding.node,
					input: binding.input,
					ph: binding.ph,
					class: graph?.[binding.node]?.class_type ?? known.get(String(binding.node))?.class ?? null,
					value: baseParams[binding.ph] ?? null,
					willWrite: baseParams[binding.ph] !== undefined,
					recognized: known.has(String(binding.node)),
				})),
				stale: relevant
					.filter((binding) => staleWhy.has(binding))
					.map((binding) => ({
						node: binding.node,
						input: binding.input,
						ph: binding.ph,
						class: graph?.[binding.node]?.class_type ?? known.get(String(binding.node))?.class ?? null,
						value: baseParams[binding.ph] ?? null,
						// 落不下的行永远不声称写值：判据与 applyBindings 的 continue 同源（见 resizeStaleWhy）。
						willWrite: false,
						why: staleWhy.get(binding),
						recognized: known.has(String(binding.node)),
					})),
				notes,
			};
		},
	},
	{
		/* 0.9.0 需求②：全参数扩图的「换算」半。mode / margins(padsPx) / ratios / ratio+mp /
		   width+height / scale / snap / translated（外加 0.8.x 的 left/right/top/bottom 像素写法）
		   在这里算成一份 geometry，再摊成 PH_VOCAB 里那批 ph 的值 —— 参数落点因此仍然只有
		   apply-bindings 这一条通道（验收④），插件没有第二条私有注入路。
		   两条入口（comfy_outpaint 工具直传、POST /comfyui/outpaint/run 卡片提交）共用这一步，
		   于是中文换算与校验只有一份。减灰句（需求⑤）不在这一步挂：它要等 outpaint-canvas 认到
		   外补画板（画布上真有一块 #808080 灰底）之后才追加，否则那句话会对一张没有灰底的图说假话。 */
		id: "outpaint-params",
		applies: (state) => state.kind === "outpaint",
		run(state) {
			// merge-params 一定跑在这之前（它合出来的那份 baseParams 就是我们要原地改的对象）：
			// 这里只原地改写，不给 state.baseParams 整体赋值 —— 那种写法被 tests/verify-tts-params.mjs:242
			// 钉成恰两处（merge-params + 二采），别撞那条审计线。
			const baseParams = state.baseParams;
			if (baseParams === undefined || baseParams === null) return;
			const params = state.params ?? {};
			/* 卡片那条路的 image 有两种形态：盘上的绝对路径（走下面的 upload-image-path），或面板
			   已经上传过的 image_name（本地没有这份文件）。后者直接落到 {{image_name}}，不让
			   upload-image-path 去读一个不存在的文件——它只会把整次跑打成 500。 */
			const rawImage = typeof params.image_path === "string" ? params.image_path.trim() : "";
			if (rawImage !== "" && !existsSync(isAbsolute(rawImage) ? rawImage : resolve(state.sessionCwd ?? process.cwd(), rawImage)) && !/[\\/]/.test(rawImage)) {
				baseParams.image_name = rawImage;
				baseParams.image_type = "input";
				delete params.image_path;
				delete baseParams.image_path;
			}
			// 原图尺寸：卡片在 GET /comfyui/outpaint/board 里已经量过并回传；直传参数时插件自己读文件头。
			const declaredWidth = intParam(params.sourceWidth ?? baseParams.sourceWidth);
			const declaredHeight = intParam(params.sourceHeight ?? baseParams.sourceHeight);
			const header = declaredWidth !== null && declaredHeight !== null ? null : readImageSizeFromPath(typeof params.image_path === "string" ? params.image_path : "");
			const sourceWidth = declaredWidth ?? header?.width ?? null;
			const sourceHeight = declaredHeight ?? header?.height ?? null;
			/* 两条入口的坏参数纪律不一样（recon C4：工具路丢坏键、路由路 400 并点名键名）：工具那条路由
			   index.js 写死 paramPolicy="lenient"，摘掉的键逐条进 notes（模型在回执里看得见自己哪个参数
			   没生效）；卡片那条路在 lib/routes/outpaint.js 里已经先 strict 地跑过一遍同一份内核，坏值在
			   占用会话槽之前就 400 了，走不到这里。校验与换算本身仍然只有一份。 */
			/* 先认外补链，再把「画板变体 + 编码器 class」喂给换算内核：四边的合法窗口和 画布↔latent
			   的容差都是**节点自己的属性**（t7 F5/F6）—— 按方向只接受 ≥0、可视化的向内裁有 10% 保底、
			   GH 编码器的 cover-crop 只有 64px 容差。不在参数层按节点口径过一遍，插件就会写一个节点
			   会静默改掉的值，回执里的四边就成了虚构。detectOutpaintKit 只读不改图，outpaint-canvas
			   直接复用这份结果，不重复扫一遍。 */
			const kit = detectOutpaintKit(state.graph);
			const raw = {
				...baseParams,
				sourceWidth,
				sourceHeight,
				board: kit.boards.find((board) => board.id === kit.boardId) ?? null,
				encoderClass: kit.encoderClass ?? null,
			};
			/* 0.9.10 T7（OBS-7 的最小一刀，只动工具路这一侧）：卡片 preview 路在「一个可用几何参数都没落下来」时
			   会把**会被读到的几何键词表**写进 note（lib/outpaint.js 的 vocabSuffix，0.9.1 P1-4 / backlog OBS-7 那一刀），
			   工具路以前只说「丢了哪个键」，模型看得到丢键、看不到该改成哪个名字/哪个窗口 —— 同一条拼错的参数，
			   两条路给的解释不对称。这里不推翻「工具路丢坏键 + 留 note」这条 0.9.0 recon C4 定下的口径
			   （三条既有测试钉着它：tests/verify-outpaint-params.mjs §H :545-558、:953-955 与
			   tests/verify-0.9.10-outpaint-inner.mjs :314-316，卡片 run 路对同样的值仍是在占用会话槽之前 400 点名），
			   只把同一份词表补进工具路的丢键回执，让「按缺省继续」这一步也能被解释、被改正。
			   词表与 lib/outpaint.js 那份由 tests/verify-0.9.10-outpaint-pad-policy.mjs 逐键对照钉住，不许漂。
			   边界要说清：几何键名在工具路是 index.js 逐条列举的（left/right/top/bottom/margins/ratios/ratio/mp/
			   width+height/scale/snap，index.js:2848-2877），模型写错的键名（例如 pad_left）连 params 都进不来、
			   只会被静默忽略；pad_* 是【条目 defaults / 模板】那一层的占位符键，运行期由这一步写回 baseParams。
			   所以这一条补的是「值坏被丢」那一类的可解释性，不是新造第二条校验。 */
			const OUTPAINT_READABLE_GEOMETRY_KEYS = "left、right、top、bottom、margins、padsPx、ratios、ratio、mp、width+height（必须成对）、scale、snap";
			const resolved = state.params?.paramPolicy === "lenient" ? resolveOutpaintGeometryLenient(raw) : resolveOutpaintGeometry(raw);
			const { geometry, notes } = resolved;
			if (Array.isArray(resolved.dropped) && resolved.dropped.length > 0) {
				notes.push(`工具路对值坏的几何键是按缺省继续（卡片 run 路对同样的值是在占用会话槽之前直接 400 点名，两边取值域同一份）；这次被读到的键名窗口只有 ${OUTPAINT_READABLE_GEOMETRY_KEYS}，写成别的名字等于没给 —— 要改请在 comfy_outpaint 的参数里换成上面这些名字与窗口`);
			}
			const cfgGiven = Number(params.cfg ?? baseParams.cfg ?? NaN);
			if (Number.isFinite(cfgGiven) && cfgGiven > 1) notes.push(`cfg=${cfgGiven} 大于 1：这条扩图链的 TextEncodeQwenImage21GH 的 negative 就是 positive（recon B3），调高 cfg 起不到负向引导，建议 ≤1`);
			if (geometry.padsPx !== null) {
				baseParams.pad_left = geometry.padsPx.left;
				baseParams.pad_right = geometry.padsPx.right;
				baseParams.pad_top = geometry.padsPx.top;
				baseParams.pad_bottom = geometry.padsPx.bottom;
			} else {
				/* 0.9.1 t5（backlog P3 · F2）：读不出原图尺寸（ratios / resolution 那两条分支）时插件算不出四边
				   像素，于是**不覆盖**条目或用户自己接上的 pad_* —— 但那一趟夹取也管不到这些值（画板写入只在
				   pads 已知时跑），结果是回执说「四边由节点自己算」，节点却按它自己的口径过了一遍，两边对不上。
				   这里按画板写入那**同一对边界**把带过来的字面夹回插件本来就承认的窗口，并写一行 note 点破这次
				   四边不是插件算的。刻意不新建第二套校验：只夹越界值、不动窗口内的值、不改节点语义。 */
				const padWindow = clampUnknownOutpaintPads(baseParams);
				if (padWindow.length > 0) {
					notes.push(`这次读不出原图尺寸，四边边距沿用工作流里已有的值；其中超出插件四边窗口 ±${OUTPAINT_LIMITS.marginAbs}px 的，已按画板写入的同一口径夹回：${padWindow.map((row) => `${row.key} ${row.from} → ${row.to}`).join("；")}`);
				}
			}
			baseParams.pad_unit = "像素";
			if (geometry.canvas !== null) {
				baseParams.canvas_width = geometry.canvas.width;
				baseParams.canvas_height = geometry.canvas.height;
				// 最大输出长边是画板节点的「档位」，不是目标尺寸：只有画布长边已经是 32 的倍数时
				// 才把它写成这个值，否则宁可保留作者接的值（见 outpaint-canvas 里的「只抬高不压低」）。
				const longSide = Math.max(geometry.canvas.width, geometry.canvas.height);
				if (longSide % 32 === 0) baseParams.max_side = longSide;
			}
			if (geometry.latent !== null) {
				baseParams.latent_width = geometry.latent.width;
				baseParams.latent_height = geometry.latent.height;
			}
			if (geometry.scale !== 1) baseParams.source_scale = geometry.scale;
			state.outpaint = { geometry, notes, kit, plan: null, sourceFromHeader: header !== null, dropped: Array.isArray(resolved.dropped) ? resolved.dropped : [] };
			if (sourceWidth === null) notes.push("读不出原图尺寸（没传 sourceWidth/sourceHeight，image_path 的文件头也读不了）：四边边距只能交给工作流里的画板节点自己算，插件只写目标尺寸与比例");
			/* 0.9.1 t2（R5）：带 alpha 的 PNG 是「原图参考丢了/像拼合」的一类**输入侧**嫌疑 —— LoadImage 走 PIL
			   解码（ComfyUI nodes.py:1796-1799），外补画板把不透明像素当原图区、透明区按外补颜色填（画板 :159-168），
			   于是用户看到的是「我没让它补的地方也变灰」。这一条**只报不修**：改 alpha 语义会动到产图像素，
			   超出 debug 轮的范围。已经上传进 ComfyUI input 目录的原图（没有路径分隔符）这里读不到 ⇒ 不谎报。 */
			const alphaPath = typeof params.image_path === "string" ? params.image_path.trim() : "";
			if (alphaPath !== "") {
				const alpha = imageHasAlpha(isAbsolute(alphaPath) ? alphaPath : resolve(state.sessionCwd ?? process.cwd(), alphaPath));
				state.outpaint.sourceHasAlpha = alpha;
				if (alpha === true) {
					notes.push("原图 PNG 带透明通道（t2 R5）：外补画板按不透明像素认原图区，透明区会被外补颜色填掉并计入遮罩范围 —— 成品里出现你没要求补的灰色区域时，先检查原图的 alpha 通道");
				}
			}
			// 实现要点 5：日志里先打一份最终参数快照（剪链命中的节点在 outpaint-canvas 之后补齐）
			logOutpaint(state, `扩图参数快照 ${geometry.snapshot}（工作流「${state.entry?.name ?? "?"}」）`);
		},
	},
	{
		/* 0.9.0 需求⑤：按 recon B4 的三层特征（class 名 / 输入签名 / 输出签名）认出外补画板，
		   然后把原图与参数**直接写进画板与编码节点的 widget**，并摘掉作者手接的提示词链
		   （示例工作流：2 DF_Text_Box + 33 easy string → 60 easy promptConcat → 7.prompt），
		   换成插件注入的 `PrimitiveStringMultiline`（value = `{{prompt}}`，走既有占位符注入）。
		   认不出来就一个节点都不改（不猜、不动别的节点），按 0.8.x 的老路继续跑并留一条响亮的 note；
		   只有当这次调用用了「没有画板就必然落空」的新参数，或卡片勾了 strict，才抛可执行错误
		   （点名需要哪类节点 + 当前有哪些 kind=outpaint 的条目）。 */
		id: "outpaint-canvas",
		applies: (state) => state.kind === "outpaint",
		async run(state) {
			const outpaint = state.outpaint;
			if (outpaint === undefined) return;
			/* 客户端画的外补蒙版（验收⑤「含客户端生成的画板图/蒙版上传」）走和原图同一个 /upload/image
			   通道；文件名进 baseParams.mask_name（{{mask_name}} 已进 PH_VOCAB），再把 LoadImage 接进
			   画板的「遮罩」。模型直传那条路没有 mask_path，整段自动跳过。 */
			let maskRef = null;
			const maskPath = typeof state.params?.mask_path === "string" ? state.params.mask_path.trim() : "";
			if (maskPath !== "") {
				const looksUploaded = !existsSync(isAbsolute(maskPath) ? maskPath : resolve(state.sessionCwd ?? process.cwd(), maskPath)) && !/[\\/]/.test(maskPath);
				if (looksUploaded) {
					// 面板/上传口已经把它送进 ComfyUI 的 input 目录了，这里只复用文件名，不再上传第二次。
					maskRef = maskPath;
					state.baseParams.mask_name = maskPath;
				} else {
					try {
						const uploaded = await uploadImage(state.baseUrl, isAbsolute(maskPath) ? maskPath : resolve(state.sessionCwd ?? process.cwd(), maskPath), state.exec?.signal, "mask");
						maskRef = uploaded.name;
						state.baseParams.mask_name = uploaded.name;
						outpaint.notes.push(`外补蒙版已上传为「${uploaded.name}」（1=外补区、0=原图区，与画板节点口径一致）`);
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						outpaint.notes.push(`外补蒙版上传失败（${message}）：这次按画板自己生成的遮罩跑`);
						logOutpaint(state, `外补蒙版上传失败：${message}`);
					}
				}
			}
			const kit = outpaint.kit ?? detectOutpaintKit(state.graph);
			outpaint.kit = kit;
			for (const note of kit.notes) outpaint.notes.push(note);
			if (kit.detected === false) {
				const legacyBindable = legacyMarginBindings(state);
				const needsKit = outpaintNeedsKit(outpaint.geometry, state.params);
				if (state.params?.strict === true || needsKit || legacyBindable === false) {
					throw kitMissingError(state.entry?.name ?? "(未命名)", Array.isArray(state.outpaintEntryNames) ? state.outpaintEntryNames : []);
				}
				outpaint.notes.push("这条工作流里没有可识别的外补画板节点（孤海外补画板 / ImagePadForOutpaint 一类），插件没有改动任何节点：四边像素边距按 0.8.x 的老路走作者自己的连线/绑定；要用满全参数请导入带外补画板的工作流");
				outpaint.notes.push(grayClauseSkipNote());
				/* 0.9.0 根因 C：这句「没追加」以前只有中文 note，模型侧要判读只能去字符串里找。
				   补一个状态字段（与上面那条 note 同一判据，不另起第二套判断），给 index.js 组可见文本用。 */
				outpaint.grayClause = { added: false, alreadyPresent: false, skippedReason: "no-board-kit" };
				logOutpaint(state, "外补链识别：未命中（level=none），按原图工作流执行，未改任何节点");
				return;
			}
			/* 0.9.9 需求① a′：core-pad 一档（含 0.9.6 补到 edit 工作流上的 ImagePadKJ 档）的画板节点四边只吃 ≥0，
			   向内扩要在画板上游插核心 `ImageCrop` 才裁得动原图。先按这台 ComfyUI 的 /object_info 确认它在
			   （跟 0.9.6 增链档位共用同一份 60s 缓存的读数），确定缺就让 planOutpaintGraph 在**提交前**点名拒绝 ——
			   绝不把负边距夹成 0 蒙混（那是缺陷 D7 的成因）。只有这次真会出现预裁（这一档 + 四边含负数）才联网，
			   其余路径逐字不变、不多一次往返。`undefined` = 这一趟读数没拿到，plan 会照常注入并留一条不谎报的 note。 */
			let cropNodeReady;
			const boardVariant = kit.boards.find((b) => b.id === kit.boardId)?.variant ?? null;
			/* 0.9.11 R2（A1）：探针条件从「这一档需要上游预裁」放宽成「这次有向内裁」——
			   四边全负那一发现在由插件自己插核心 `ImageCrop` 做「只裁不采样」（lib/outpaint.js 的
			   applyInnerCropOnlyDelivery），visual / extend-canvas 这两档虽然自己会裁，这一发压根不经过它们，
			   不先探就会在提交期撞 node_errors。代价：这两档的向内一发多一次 /object_info
			   （与其它探针同一份 60s 缓存，不新增网络往返种类）。 */
			if (outpaintHasInnerCrop(outpaint.geometry)) {
				const probe = await probeChainBoards(state.baseUrl);
				cropNodeReady = precropNodesAvailable(probe.options);
				for (const error of probe.errors) outpaint.notes.push(`预裁节点的 /object_info 读数没拿到：${error}`);
				outpaint.cropProbe = { variant: boardVariant, ready: cropNodeReady, needsPreCrop: variantNeedsPreCrop(boardVariant), baseUrl: state.baseUrl };
			}
			/* 0.9.10 t25（F-R8-5）：出厂那颗 Qwen-2.1 的画板「遮罩」接的就是 #57 LoadImage 的 MASK 出参，而 LoadImage 对
			   没有透明像素的原图给的是**整幅全黑**（无 alpha 时甚至只有 64×64，ComfyUI nodes.py:1771）⇒ 画板出来的遮罩也全黑
			   ⇒ GH 遮罩裁剪把空遮罩换成全白（遮罩裁剪V2.py:211-213）⇒ 裁剪框 = 整块画布、成图一个原图像素不留（0.9.10 需求⑧ 的现场）。
			   白区在不在只能按像素取证：这里按**这次运行**那张图取字节（绑了 image_name 就用这次上传的那张），取到取不到都
			   原样交给 planOutpaintGraph 的 1b) 空带护栏判，插件不替它猜、也不拿「图上存的文件名」冒充这次那张。 */
			const maskAlpha = await outpaintMaskAlphaEvidence({
				graph: state.graph,
				kit,
				geometry: outpaint.geometry,
				options: { maskRef },
				baseUrl: state.baseUrl,
				signal: state.exec?.signal,
				bindings: state.entry?.bindings,
				runImageName: state.baseParams?.image_name ?? null,
				localImagePath: state.params?.image_path ?? null,
				cwd: state.sessionCwd ?? process.cwd(),
			});
			if (maskAlpha !== null) outpaint.maskAlpha = maskAlpha;
			const planned = planOutpaintGraph(state.graph, kit, outpaint.geometry, {
				keepKit: state.params?.keepKit !== false,
				padColor: PAD_COLOR,
				maskRef,
				cropNodeReady,
				maskAlphaEvidence: maskAlpha,
			});
			outpaint.plan = planned;
			for (const note of planned.notes) outpaint.notes.push(note);
			/* 0.9.11 R2：这一发是不是「只裁不采样」（向内扩守恒）。下面三处都用它，判据只写一份。 */
			const innerOnly = planned.innerCropOnly !== null && planned.innerCropOnly !== undefined;
			/* 结构化字段，不让下游去 notes 里找。
			   外扩路径永远没有这个字段 ⇒ 回执与卡片逐字不变（只在内向空带那一发多这一条）。 */
			if (innerOnly === true) {
				outpaint.innerCropOnly = {
					box: planned.innerCropOnly.box,
					base: planned.innerCropOnly.base,
					cropNode: planned.innerCropOnly.cropId,
					scale: planned.innerCropOnly.scale,
					sinks: planned.innerCropOnly.sinks ?? [],
				};
			}
			/* 0.9.1 t2（验收②）：debug=true 就在这张**已经改完**的图上插步骤探针。必须在 planOutpaintGraph
			   之后插一次 —— 探针要量的是插件替换完的那条链（裁剪框、编码器 image_01、VAE 解码、恢复贴回），
			   插在前面只会量到作者原来的接线。探针只读不写（PreviewImage 是终端节点，写 ComfyUI 的 temp 目录），
			   所以 debug=true 与 debug=false 提交的图**逐节点等价**，只差这几枚探针（对比断言在
			   tests/verify-outpaint-debug.mjs）。RUN_ATTEMPT_STEPS 的 inject-placeholders 每个 attempt 都
			   structuredClone 一次这张图 ⇒ 这里插一次，抽 N 次都带同一批探针。 */
			if (state.outpaintDebug === true) {
				const debug = injectOutpaintDebugPreviews(state.graph, kit);
				outpaint.debug = debug;
				if (debug.injected.length === 0) {
					outpaint.notes.push("debug=true 但一枚步骤探针都没插上：这条工作流里没有可插的扩图套件节点（画板/裁剪/编码/恢复都没认出来）");
				} else {
					outpaint.notes.push(`debug=true：已插 ${debug.steps.length} 个步骤探针（${debug.steps.map((step) => step.label).join("、")}），中间图会落到 ${OUTPAINT_DEBUG_SUBDIR} 子目录并进画廊${debug.skipped.length > 0 ? `；跳过的步骤：${debug.skipped.map((step) => `${step.label}（${step.reason}）`).join("、")}` : ""}`);
				}
				logOutpaint(state, `debug 步骤探针：${debug.injected.join(" / ") || "（无）"}`);
			}
			/* 验收⑤：减灰句只在认到外补画板之后追加 —— 这时画布上确实有一块 #808080 的灰底，
			   「移除图像中的灰色区域」才有意义。追加去重、空提示词只发这一句，都在 appendGrayClause 里，
			   两条入口共用同一份实现；回执明确说清这次到底加没加。 */
			const promptBefore = typeof state.baseParams?.prompt === "string" ? state.baseParams.prompt : "";
			if (innerOnly === true) {
				/* 0.9.11 R2：这一发不按采样链跑（见上面那条向内扩的守恒 note）⇒ 画布上没有插件补出来的灰底，
				   提示词也根本不参与 ⇒ 减灰句【不追加】：追加了只会污染用户那句 prompt，
				   下一次同提示词的正常跑图跟着背上无关的一句。 */
				outpaint.notes.push("这一发不按采样链跑（向内扩按「只裁不采样」守恒，见上面那条 note），减灰句【不追加】：画布上没有插件补出来的灰底，提示词也不参与这一发。");
				outpaint.grayClause = { added: false, alreadyPresent: false, skippedReason: "inner-crop-only" };
			} else {
				if (state.baseParams !== undefined && state.baseParams !== null) state.baseParams.prompt = appendGrayClause(promptBefore);
				outpaint.notes.push(grayClauseAppendNote(state.baseParams?.prompt === promptBefore));
				/* 0.9.0 根因 C（T2 交给 T5 的可判读事实）：上面那条 note 是模型看不到的（回执散文里没有读 notes 的段），
				   灰句这次到底加没加，得有一个字段而不是让下游去字符串里找。判据与那条 note 同源（prompt 变没变），
				   不另起第二套判断；`skippedReason: null` = 这一步走到了（认到了外补画板）。 */
				const promptAfter = typeof state.baseParams?.prompt === "string" ? state.baseParams.prompt : promptBefore;
				outpaint.grayClause = { added: promptAfter !== promptBefore, alreadyPresent: promptAfter === promptBefore, skippedReason: null };
			}
			/* 这条链的编码器把 negative 直接写成 positive（`TextEncodeQwenImage21GH.py:305-318`，recon B3），
			   所以用户传的 negative 在这条路上根本不参与采样 —— 与其让它默默无效，不如点名说明。 */
			const negativeGiven = typeof state.baseParams?.negative === "string" ? state.baseParams.negative.trim() : "";
			/* 0.9.11 R2：向内扩走「只裁不采样」那一发时编码器压根不参与，这句就不必再说一遍
			   （再说会变成「向内扩也跑了模型」的误导）。 */
			if (negativeGiven !== "" && innerOnly === false
				&& state.graph?.[kit.encoderId]?.class_type === "TextEncodeQwenImage21GH") {
				outpaint.notes.push(`这次带的 negative（「${negativeGiven.slice(0, 40)}」）在节点 #${kit.encoderId} 上不会生效：TextEncodeQwenImage21GH 把 negative 直接写成 positive（recon B3:305-318，CFG=1 设计），要负向约束请改写 prompt 本身，并把 cfg 保持 ≤1`);
			}
			// 实现要点 5：命中/剪链/直插的节点 id 全部进日志，真机取证就靠这一行
			/* 0.9.1 t5（t8 复核 F-3）：这里以前报 planned.written.length，把表里的**追踪行**（latent 是连线、
			   image_01 保持连线这两种，以及写不进去的 skipped 行）一起算进「直插了几个输入」⇒ 真机上一边说
			   直插 12 个、一边数得出 10 个改写。落点表的既有口径就是「带 skipped 的不是改写」，日志按它计数；
			   没有这种行时尾巴不出现 ⇒ 正常跑的日志字节不变。 */
			const landingWrites = planned.written.filter((row) => row.skipped === undefined).length;
			const landingReports = planned.written.length - landingWrites;
			logOutpaint(
				state,
				`外补链识别：命中 level=${kit.level} 画板=#${kit.boardId}(${kit.boards[0]?.class ?? "?"}) 裁剪=#${kit.cropId ?? "-"} 还原=#${kit.restoreId ?? "-"} 编码=#${kit.encoderId ?? "-"}；剪掉 [${planned.pruned.join(",")}] 注入 [${planned.injected.join(",")}] 直插 ${landingWrites} 个输入${landingReports > 0 ? `（另有 ${landingReports} 行不落点，只交代连线归属/写不进去的原因，见落点表的 skipped）` : ""}`,
			);
		},
	},
	{
		/* SPEC-video-twopass.md §1 / t11 hand-off: comfy_video's reference slots. A reference clip or
		   track rides the same /upload/image call as an edit image (ComfyUI has no other upload
		   endpoint) and the returned name lands in the bound {{video_name}}/{{video_name2}}/
		   {{audio_name}}/{{audio_name2}} slot — without this step those placeholders stay unfilled and
		   the leftover check kills the run. Routed through the `setUploadRefMediaHook` seam so the unit
		   test can watch the mapping without a live host. */
		/* 0.9.6 需求②（t7 · Captain 裁定 #1 + recon §3.4/§3.8）：局部重绘的蒙版通道。
		   **运行期不改图** —— §3.8 明确把「识别蒙版节点并剪链」划成越界，蒙版落点是**保存期**由
		   lib/inpaint.js 固化进条目图的（注入一枚 LoadImageMask + 只改一条边）。这一步只做三件事：
		   把本地蒙版走 /upload/image 上传（与外补蒙版同一个通道、同一套「本地不存在且不含路径分隔符
		   ⇒ 视为已上传文件名」的复用判据）、把返回的文件名挂进 baseParams.mask_name（每抽一次由
		   RUN_ATTEMPT_STEPS 的 inject-placeholders 重新填一次 {{mask_name}}），以及把这次蒙版的物理
		   事实（落点 / 尺寸 / 极性 / alpha）报进 result.inpaintMask 供回执核对。
		   蒙版**必填**：缺蒙版直接硬错，绝不回落到条目原来那条 alpha 链 —— ComfyUI 的 LoadImage 把
		   MASK 定义成 1-alpha（D:\ComfyUI_windows_portable\ComfyUI\nodes.py:1772），没有 alpha 通道时
		   退成 torch.zeros((64,64))（nodes.py:1795-1799）：拿一张不透明的手绘黑白蒙版走那条链，得到的是
		   一张 64×64 的全 0 蒙版，图照跑、结果照交付，谁都不知道重绘区其实是空的。 */
		id: "inpaint-mask",
		applies: (state) => state.kind === "inpaint",
		async run(state) {
			const entryName = state.entry?.name ?? "(未命名)";
			const bindings = Array.isArray(state.entry?.bindings) ? state.entry.bindings : [];
			const landing = detectMaskLanding(state.graph, bindings);
			// 落点有两种口径，两个都给，别逼卡片去猜：规则 1 报的是蒙版**自己**落在哪个节点（绑定的口径 ——
			// 注入条目就是 #dsh_inpaint_mask.image），而插件当初**改写的是哪条边**记在条目元数据里（H3 样例是
			// #2.masks）。只给前者的话，回执上会读出一句「蒙版落到 #dsh_inpaint_mask.image」，用户看不懂。
			/* 这一读的【来源】要记清楚（T9 V1 就是栽在这里）：state.entry 就是 lib/pick.js 的 storedEntry 投影
			   （lib/runtime.js:2430 选型 → :2445 直接进 state），投影当年不带 inpaintMask 键 ⇒ 生产里 hostLanding
			   恒 null，只有桩自己造字段时才显得绿。所以这条读【读不到就是 null，不猜落点】，而投影必须把 store
			   那份原样交出去。回归钉：tests/verify-0.9.6-inpaint-upload.mjs §11（真 store + 真 pickWorkflow + 本步），
			   负控是把投影退回旧形状 ⇒ 这里必 null。 */
			const hostLanding = state.entry?.[INPAINT_MASK_META_KEY]?.landing ?? null;
			const notes = [];
			const injectedNode = state.graph?.[INPAINT_MASK_NODE_ID];
			const injectedHere = injectedNode !== undefined && injectedNode !== null;
			const injectedClass = injectedHere && typeof injectedNode.class_type === "string" ? injectedNode.class_type : "";
			if (injectedHere && injectedClass !== "" && injectedClass !== INPAINT_MASK_CLASS) {
				throw new Error(`局部重绘落点被占了：条目「${entryName}」的图里 #${INPAINT_MASK_NODE_ID} 是 ${injectedClass}，不是插件要用的 ${INPAINT_MASK_CLASS}。插件不改别人的节点，请把这条链里的 #${INPAINT_MASK_NODE_ID} 改名，或重新导入这条工作流让插件注入蒙版节点。`);
			}
			if (injectedHere === false && landing.detected !== true) {
				throw new Error(`局部重绘没有蒙版落点：条目「${entryName}」的图里既没有插件注入的 ${INPAINT_MASK_CLASS}（#${INPAINT_MASK_NODE_ID}），也没有 ph=${INPAINT_MASK_PH} 的绑定、没有任何由 LoadImage 的 MASK 出口或 LoadImageMask 的原图出口喂着的蒙版输入。请先在设置页把这条工作流增链为局部重绘（或自己接一枚 ${INPAINT_MASK_CLASS} 并把它的 image 绑到 ${INPAINT_MASK_PH}）再跑图：蒙版没有落点时插件不会把图提交上去，因为那等于悄悄跑一张没蒙版的编辑。`);
			}
			const maskRaw = typeof state.params?.mask_path === "string" ? state.params.mask_path.trim() : "";
			if (maskRaw === "") {
				throw new Error(`局部重绘缺少 mask：条目「${entryName}」这次没有带蒙版。蒙版是必填参数（本地黑白 PNG 的绝对路径，或面板已上传的蒙版文件名）—— 缺了它，这条链读的是原图自己那条 alpha 通道，没有 alpha 就是一张 64×64 的全 0 蒙版，重绘区是空的，插件不会替你猜。`);
			}
			const maskAbs = isAbsolute(maskRaw) ? maskRaw : resolve(state.sessionCwd ?? process.cwd(), maskRaw);
			/* 尺寸核对【必须在上传之前】（T8 F1）：strict:true 下这条链要硬拒，而 vet-review 钉的是
			   「拒的时候 ComfyUI 连 /upload/image 都不能收到」。所以先把盘量清楚，再决定要不要上传：
			   两边都量得出来且不相等 ⇒ 抛错（这次提交不进 ComfyUI）；相等、或有一边量不出来 ⇒ 不拒，
			   只把 note 留给交付前讲清楚（量不出来不能当成不一致，那会新增误拒）。 */
			const maskDims = readImageSizeFromPath(maskAbs);
			const sourceRaw = typeof state.params?.image_path === "string" ? state.params.image_path.trim() : "";
			const sourceDims = sourceRaw === "" ? null : readImageSizeFromPath(isAbsolute(sourceRaw) ? sourceRaw : resolve(state.sessionCwd ?? process.cwd(), sourceRaw));
			const maskSizeForAudit = { width: maskDims?.width ?? null, height: maskDims?.height ?? null };
			const sourceSizeForAudit = { width: sourceDims?.width ?? null, height: sourceDims?.height ?? null };
			const sizeAudit = maskSizeAudit({ mask: maskSizeForAudit, source: sourceSizeForAudit });
			if (state.params?.strict === true && sizeAudit.sizeMatch === null) {
				/* T8 F1：用户提了 strict，就得看到这一关这次到底跑没跑 —— 与回执里 mp/width/height
				   「没有写进去」同族。「量不出来」不能当成不一致（那会误拒），但也不能默默放过。 */
				notes.push("这次带 strict:true，但尺寸这一关【没有核对成】：蒙版或原图的尺寸量不出来。strict 只在两边都量得出来且不相等时才拦提交，插件不把「量不出来」当成「不一致」；这次已经按你给的参数提交，落点那一关仍然是硬的。");
			}
			if (state.params?.strict === true && sizeAudit.sizeMatch === false) {
				throw new Error(inpaintStrictSizeRejection({ mask: maskSizeForAudit, source: sourceSizeForAudit, where: `提交前的蒙版核对（条目「${entryName}」的 inpaint-mask 步骤：卡片与 comfy_inpaint 工具两条路都要过这一关）` }));
			}
			let maskRef = null;
			let maskUpload = { reused: false };
			if (!existsSync(maskAbs) && !/[\\/]/.test(maskRaw)) {
				// 面板/上传口已经把它送进 ComfyUI 的 input 目录了：只复用文件名，不再上传第二次（与外补蒙版同一条判据）。
				maskRef = maskRaw;
				state.baseParams.mask_name = maskRaw;
				maskUpload = { reused: true, name: maskRaw };
				notes.push(`蒙版按已上传的文件名复用（本地找不到、也不含路径分隔符）：「${maskRaw}」`);
			} else {
				const uploaded = await uploadImage(state.baseUrl, maskAbs, state.exec?.signal, "mask");
				maskRef = uploaded.name;
				state.baseParams.mask_name = uploaded.name;
				maskUpload = { reused: false, name: uploaded.name, subfolder: uploaded.subfolder ?? null, type: uploaded.type ?? null };
			}
			/* 蒙版的物理口径（本卡最高风险点）：这条链用 LoadImageMask + channel:"red" 读蒙版，
			   **白=255=要重绘**。尺寸不一致只在交付前讲清楚（口径与 lib/inpaint.js 的 maskSizeAudit 同一句，
			   上面 strict 拦下时用的是它的完成时版本），带 alpha 也只做提示不改图：red 通道读到的可能是 0。 */
			if (sizeAudit.note !== "") notes.push(sizeAudit.note);
			if (maskDims !== null && imageHasAlpha(maskAbs) === true) {
				notes.push("这张蒙版 PNG 带 alpha 通道：这条链按 channel:\"red\" 读它，透明区的红值通常是 0 ⇒ 那些地方不会被重绘。要重绘请画成白（255），背景画黑（0），别用透明。");
			}
			if (maskDims === null) {
				notes.push(`蒙版尺寸没读出来（${maskAbs} 不是插件能读头的 PNG，或已经不在盘上了）：这次只能按你给的文件名提交，尺寸对不对请在面板里看一眼。`);
			}
			state.inpaint = {
				mask: { path: maskAbs, name: maskRef, ...maskUpload, width: maskDims?.width ?? null, height: maskDims?.height ?? null, channel: INPAINT_MASK_CHANNEL },
				landing: { detected: landing.detected, node: landing.node, input: landing.input, source: landing.source, channel: landing.channel, injected: injectedHere, hostLanding: hostLanding && typeof hostLanding.node === "string" ? { node: hostLanding.node, input: hostLanding.input } : null },
				notes,
			};
			for (const note of landing.notes) notes.push(note);
		},
	},
	{
		/* SPEC-video-twopass.md §1 / t11 hand-off: comfy_video's reference slots. A reference clip or
		   track rides the same /upload/image call as an edit image (ComfyUI has no other upload
		   endpoint) and the returned name lands in the bound {{video_name}}/{{video_name2}}/
		   {{audio_name}}/{{audio_name2}} slot — without this step those placeholders stay unfilled and
		   the leftover check kills the run. Routed through the `setUploadRefMediaHook` seam so the unit
		   test can watch the mapping without a live host. */
		id: "upload-ref-media",
		applies: (state) => state.kind === "video",
		async run(state) {
			const { baseParams, baseUrl, exec, params } = state;
			for (const [slot, placeholder, what] of REF_MEDIA_SLOTS) {
				const filePath = params[slot];
				if (filePath === undefined) continue;
				const uploaded = await uploadRefMedia(baseUrl, filePath, exec.signal, what);
				baseParams[placeholder] = uploaded.subfolder ? `${uploaded.subfolder}/${uploaded.name}` : uploaded.name;
			}
		},
	},
	{
		/* SPEC-video-twopass.md §1: the caller only supplies the reference slots they actually
		   want; the rest must not reach ComfyUI as an empty combo value (a node_errors rejection
		   would kill the run). Runs after the uploads so "supplied" reflects this call. */
		id: "drop-empty-ref-media",
		applies: (state) => state.kind === "video",
		async run(state) {
			state.droppedRefMedia = dropEmptyReferenceMedia(state.graph, state.entry, state.params);
		},
	},
	{
		/* 0.8.1 需求1b (was SPEC-video-twopass.md §4 path A): the filed pass-1 `.latent` files go back in as
		   ComfyUI inputs, and the graph is re-spliced so the amplification chain STARTS there: a "plain"
		   seam gets one LoadLatent, an "av" seam gets two LoadLatent repacked by LTXVConcatAVLatent, and the
		   whole first pass — sampler included — leaves the graph, so pass 2 never re-renders pass 1. An
		   authored LoadLatent keeps its wiring and only has its widget re-pointed. path B (no usable latent)
		   needs nothing here: same seed, same params, whole graph. */
		id: "two-pass-latent-inject",
		applies: (state) => state.kind === "video" && state.stage2Requested === true && state.stage2?.latentReserve === true,
		async run(state) {
			await injectStage2Latent(state, state.baseUrl, state.exec, state.exec.signal);
		},
	},
	{
		id: "draw-count-and-landing",
		async run(state) {
			const { baseParams, config, ctx, entry, exec, kind, params } = state;
			/* §2 (SPEC-assets.md): N serial attempts of the same prepared graph. Each round
			   re-draws the seed unless the caller or the entry pins one, and each round reports
			   its own job. A round that fails does not discard the rounds that already produced
			   artifacts; only an all-fail run rethrows the last ComfyUI error.
			   T4 (0.6.0 需求⑦): the resolved entry is the third tier of the count ladder — tool
			   argument > the entry's own settings.count (only when it opted in and the kind can take
			   a draw count) > the global panel value. video still resolves to 1 no matter which tier
			   speaks: one render is minutes of GPU and two-pass hands off a single one-pass clip. */
			const count = resolveDrawCount(config, kind, params.count, entry);
			const seedPinned = baseParams.seed !== undefined;
			// §6 only unwires a selector when the *caller* named a size, never for a size that
			// came from entry.defaults — that distinction is decided once, not per attempt.
			const explicitSize = params.width !== undefined && params.height !== undefined;
			const outDir = join(TMP_ROOT, sessionIdOf(exec), kind);
			// the model-route capability probe is per call, not per image
			const inlineCapable = await isImageCapableRoute(ctx, exec);
			state.count = count;
			state.explicitSize = explicitSize;
			state.inlineCapable = inlineCapable;
			state.outDir = outDir;
			state.seedPinned = seedPinned;
		},
	},
	{
		/* 1.0.0 t6 F-T21-1：缩放 stale 的【回灌】半 —— 必须摆在 prepare 的【末尾】，也就是 `drop-empty-ref-media`
		   与 `two-pass-latent-inject` 之后，否则它看不到那两处改图的结果（`docs/0.9.10-review-fm1.md` §4 的
		   备选方案 2 写的是「draw-count-and-landing 之前」；那一格不改图，放最末只会更保守：将来任何改图的步骤
		   都自动被覆盖。行号一律不写死，按 id grep）。
		   只对已经挂过缩放事实的条目生效（`state.resize` 由 resize-bindings 那一步按条件写）⇒ 与缩放无关的
		   条目，result 与回执字节一字不变（同 upscale / inpaint 那两段的纪律）。这一步不写任何一张真图，
		   也不为死行抛错（F-M1 的口径：死行只点名，不拦跑图）。 */
		id: "resize-stale-refresh",
		applies: (state) => state.resize !== undefined && state.resize !== null,
		run(state) {
			refreshResizeStaleness(state);
		},
	},
];

/* ---------------------------------------------------------------------------
 * The per-attempt half: prepare this attempt's private copy of the graph (inject the
 * placeholders, hand an explicit size past the §6 selector, bind, drop orphan image
 * slots, refuse a half-filled graph). Only the seed differs between attempts.
 * The statements were moved verbatim: reads are destructured from `state`, only the
 * tracked locals are written back, and every step keeps the guard the original code
 * had — so the order, the behaviour and each error message are unchanged.
 * @hook:run-step — a new feature appends one { id, applies?, run(state) } entry here.
 */
/* 0.9.8 t10 (t4 review): exported for the offline suites, exactly like RUN_PREPARE_STEPS above —
   tests/verify-edit-size-bindings.mjs §11 has to run the graph half (inject → §6 bypass → bind) without a
   ComfyUI connection, because that is where the forced edit width/height binding is read back. */
export const RUN_ATTEMPT_STEPS = [
	{
		id: "inject-placeholders",
		async run(state) {
			const { fullParams, graph } = state;
			const seen = /* @__PURE__ */ new Set();
			const injected = injectPlaceholders(structuredClone(graph), fullParams, seen);
			state.injected = injected;
			state.seen = seen;
		},
	},
	{
		id: "bypass-selector",
		async run(state) {
			const { entry, explicitSize, fullParams, injected } = state;
			// §6: an explicit size on a ResolutionSelector-driven graph overrides the node — cut the
			// wires leaving its width/height output slots and write the requested size into the
			// inputs that lost them. Runs before applyBindings (so a width/height binding, when a
			// graph exposes one, lands on an already-unwired input); a no-op for every other graph.
			if (explicitSize) {
				bypassResolutionSelector(injected, entry.bindings ?? [], fullParams);
			}
		},
	},
	{
		id: "apply-bindings",
		async run(state) {
			const { entry, fullParams, injected, kind } = state;
			// stored entries bind by node/input instead of {{placeholder}}: apply the stored
			// bindings here (lenient — a ph with no parameter keeps the graph's own value),
			// then run the strict leftover check over the bound graph
			/* 0.9.8 需求① + t4 review 读链路: the forced edit size rows are re-derived HERE as well.
			   A store entry saved before this rule (or one whose panel row was never re-saved) carries no
			   width/height row — and then params.width / params.height were silently dropped: the preset's
			   own size chain kept driving the graph and the user's size did nothing. This is the SAME
			   derivation analyze and save use (lib/workflows.js requiredEditSizeBindings — there is no
			   second rule), and withRequiredEditSizeBindings hands back the very same array when there is
			   nothing to add, so an entry that already owns its size knob is touched exactly zero times.
			   Nothing else changes: with no size parameter applyBindings skips the row, so the wire stays
			   in place and a ResolutionSelector / megapixel entry is unharmed; an explicit size has already
			   been pushed past the §6 selector by the step above, which writes those same two numbers, so
			   writing them again here is a no-op. The stored entry.bindings is never mutated. */
			applyBindings(injected, withRequiredEditSizeBindings(injected, kind, entry.bindings ?? []), fullParams);
		},
	},
	{
		id: "unlink-image-slots",
		async run(state) {
			const { entry, fullParams, injected } = state;
			// 0.8.4：没传参数的媒体输入（image/audio/video）连节点一起摘 —— 只断线不够，
			// ComfyUI 会校验整张图里的每个节点，留在 prompt 里的 LoadImage 仍会报 Invalid image file。
			unlinkUnsuppliedMediaSlots(injected, entry.bindings ?? [], fullParams);
		},
	},
	{
		/* 0.8.6 R6 (t16 需求6): after the unlink pass removed the loaders whose image_nameN the user
		   did not supply, put the pictures the user DID pass onto the conditioning node's
		   `images.image_N` slots in parameter order — creating LoadImage nodes for slots the imported
		   graph never wired. Runs after unlink (otherwise it would resurrect a node that pass just
		   deleted) and before leftover-check (which must see every slot already wired). */
		id: "multi-image-slots",
		/* 0.9.6 需求② (Captain ruling #3, t7): an inpaint entry reserves its reference slots exactly like a
		   plain image-edit workflow does ("像常规图像编辑工作流那样预留多图插槽") — the main `image` still
		   pairs with the mask, `image2..image8` are reference slots. The gate is the ONLY change here: the
		   save-time renumbering (lib/workflows.js) and this runtime fill already agree on `images.image_N`
		   + {{image_nameN}}, and H3's `ref_images.ref_image_N` stays out of it on purpose
		   (MULTI_IMAGE_SLOT_RE does not match that shape — recon §3.7, Captain ruling #3's boundary). */
		applies: (state) => state.kind === "edit" || state.kind === "inpaint",
		async run(state) {
			const { entry, fullParams, injected } = state;
			state.multiImageSlots = applyMultiImageSlots(injected, fullParams, entry.bindings ?? []);
		},
	},
	{
		id: "leftover-check",
		async run(state) {
			const { entry, injected } = state;
			const leftovers = leftoverPlaceholders(injected).filter((key) => key !== "seed");
			if (leftovers.length > 0) {
				const hints = leftovers.map((key) => `{{${key}}}: ${PLACEHOLDER_HINTS[key] ?? "unsupported placeholder — remove it or add a matching defaults entry"}`);
				throw new Error(`workflow "${entry.name}" still has unfilled placeholders — ${hints.join("; ")}`);
			}
		},
	},
];

/** runSteps: run the given steps in order, honouring each step's `applies` guard. */
export async function runSteps(steps, state) {
	for (const step of steps) {
		if (step.applies !== undefined && !step.applies(state)) continue;
		await step.run(state);
	}
}


/* F-34 (0.4.x round 4): the job bus is one global table, so every SSE client sees every job.
   The record used to carry no owner at all — no session, no turn, no path — which is the root
   cause of the cross-conversation bleed on real devices: session A's in-flight picture rendered
   inside session B's strip, and a 重抽's output was filed under whatever turn happened to be
   open. `sessionId` is the SAME folded key the asset store directories use (sessionIdOf in
   lib/assets.js), so a client can match a job to the tmp/<sessionId> it already lists.
   `turnId` is "" unless something named the turn: a plain tool exec gets no turn id from the
   host, while the 重抽 route knows exactly which turn pressed the button (lib/routes/retry.js)
   and threads it onto the replay exec through markReplayExec. `origin` names the path that
   fired the run — "tool" (the model called a comfy_* tool) or "retry" (a replay) — so the
   client can attribute a replay's pictures to the turn that asked for them instead of the turn
   whose strip they were bleeding into. */
export const REPLAY_MARKER = "comfyReplay";

/** Tag the replay's stand-in exec (index.js `retryExec`) so the job it produces reports
    `origin: "retry"` plus the turn that pressed 重抽. Nothing else reads the marker, and a
    tool-path exec never carries one — that absence IS the "tool" case. */
export function markReplayExec(exec, turnId, retryBatch) {
	if (exec !== null && typeof exec === "object") {
		exec[REPLAY_MARKER] = {
			turnId: typeof turnId === "string" ? turnId : "",
			/* 0.5.0 真机 m03265②：一次重抽（count=N）在 runtime 里是 N 个独立的 attempt job，
			   两抽就是两条 job、两条实时组 —— 客户端只能看到「刚生成（1）」和「正在生成（0/2）」
			   两层。带上这张回执的 id，同一批 attempt 就能在客户端合并成一行。 */
			retryBatch: typeof retryBatch === "string" ? retryBatch : "",
		};
	}
	return exec;
}

/** The three ownership fields of a bus job, read off the exec that fired the run. Exported so
    tests can pin the mapping without standing up a ComfyUI. */
export function busJobAttribution(exec) {
	const replay = exec !== null && typeof exec === "object" ? exec[REPLAY_MARKER] : undefined;
	/* 0.5.0 (t4, docs/0.5.0-host-contract.md §3.4): two more keys on the same fold — the IDENTITY of
	   the tool call that fired the run. A plain tool exec carries no turn id: the host's exec contract
	   (node_modules/@deepseek-ai/dsh-tools/lib/types/index.d.ts:216-242) names callId / rootCallId /
	   name / agent / signal and nothing turn-shaped. So a client can only bind such a job to a turn by
	   way of the callId it already saw in the chat stream (the conversation's tool-call event carries
	   the same callId alongside the turn) — that is what the inline chat gallery keys its rounds by.
	   `callId` prefers the exec's own callId and falls back to rootCallId, so a nested run still lands
	   under the root tool card the user is looking at. The 重抽 route's stand-in exec (index.js
	   `retryExec`) has NEITHER field, which is exactly why `origin` + `turnId` stay load-bearing for the
	   replay path: the two key families cover the two run paths and never pretend to cover each other's. */
	const rawCallId = exec !== null && typeof exec === "object" ? (exec.callId ?? exec.rootCallId) : undefined;
	return {
		sessionId: sessionIdOf(exec),
		turnId: typeof replay?.turnId === "string" ? replay.turnId : "",
		origin: replay === undefined ? "tool" : "retry",
		callId: rawCallId === undefined || rawCallId === null ? "" : String(rawCallId),
		toolName: exec !== null && typeof exec === "object" && typeof exec.name === "string" ? exec.name : "",
		/* 同一张重抽回执（一次点击）产生的所有 attempt job 共用一个 batch id；工具路径没有。 */
		retryBatch: typeof replay?.retryBatch === "string" ? replay.retryBatch : "",
	};
}

/** F-33 (the server half of "生成中看不到图"): the job used to publish `files` only at
    `bus.finish`, so a long draw — or a multi-file collection — stayed empty on screen until the
    whole attempt landed. Every artifact is now pushed onto the job the moment it is written, so
    the panel can render a picture that already exists on disk. A fresh array copy per publish:
    the bus hands the same object to every listener, so mutating in place would let a client that
    only diffs identity miss the growth. Exported for tests. */
export function publishLandedFiles(bus, jobId, files) {
	if (typeof bus?.update !== "function") return;
	bus.update(jobId, { files: files.slice() });
}

/**
 * 0.9.3 ⑦（真机：抽数 >1 时卡片要先摆 N 格占位、再逐格填图）：回执侧的**槽位账**。
 * 逐张发布本身早就有（submitAndTrack 每 saveUnique 一张就紧跟一次 publishLandedFiles；bus 作业也带
 * attempt:{index,total}），所以「每抽落地即可见」不用改；缺的是跑完之后「第几抽 → 哪几个文件 →
 * 哪个在飞作业 → 成没成」这份对账，卡片过去只能把顶层 files 按位置猜一遍。
 * 口径（与卡片 t3 的契约，写在这里两边不各定一套）：
 *   · `slot` 从 1 起，等于这一抽的 `attemptIndex`，也等于那次 bus 作业里的 `attempt.index` —— 三个号同源；
 *     （为什么不能拿 outcomes 的下标当抽号：失败的抽不进 outcomes，数组位置会整体错位。）
 *   · `files` 是这一抽落地的文件（按落盘顺序，含 debug 探针文件）；顶层 `files` 仍是全部抽数按抽号串起来；
 *   · 失败的抽也占一行（`ok:false` + 中文 `error`），那一格不该永远转圈；
 *   · 行按 slot 升序返回；只有 kind === "outpaint" 才会用到它，其它 kind 的 result 形状一字未改。
 * 单独成函数是为了让这份映射可被离线套件直接打分（tests/verify-0.9.3-server.mjs §S）。
 */
export function buildOutpaintSlots(outcomes, failures) {
	const slots = [];
	for (const outcome of Array.isArray(outcomes) ? outcomes : []) {
		slots.push({
			slot: outcome?.attemptIndex ?? null,
			attemptIndex: outcome?.attemptIndex ?? null,
			promptId: outcome?.promptId ?? null,
			jobId: outcome?.jobId ?? null,
			files: Array.isArray(outcome?.files) ? outcome.files.slice() : [],
			seed: typeof outcome?.seed === "number" ? outcome.seed : null,
			ok: true,
		});
	}
	for (const failure of Array.isArray(failures) ? failures : []) {
		slots.push({
			slot: failure?.attempt ?? null,
			attemptIndex: failure?.attempt ?? null,
			promptId: null,
			jobId: null,
			files: [],
			seed: null,
			ok: false,
			error: failure?.message ?? "",
		});
	}
	slots.sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0));
	return slots;
}

export async function runAttempt(ctx, config, { entry, graph, kind, baseUrl, clientId, fullParams, exec, bus, label, outDir, inlineCapable, explicitSize, attemptIndex = 1, attemptTotal = 1, cardRun = "" }) {
	/* the graph half of an attempt is the same step list every time: inject → §6 bypass →
	   bind → drop orphan image slots → refuse a half-filled graph */
	const attemptState = { ctx, config, kind, entry, graph, fullParams, explicitSize };
	await runSteps(RUN_ATTEMPT_STEPS, attemptState);
	const { injected, seen } = attemptState;

	// class_type map for progress stage labels
	const busJob = {
		// SPEC-assets.md §11.2: the job bus keys its Map by this id, so every attempt of a
		// multi-draw run needs its own — reusing the ComfyUI clientId would collide.
		id: randomUUID(),
		promptId: "",
		workflow: entry.name,
		kind,
		label,
		/* F-35 (0.4.x round 4): where this job sits in the draw round the call asked for. One job per
		   attempt is right for the run log (SPEC-assets.md §11.2) but the client had no way to know the
		   round is 3 wide, so its 生成中 strip could only grow a cell each time an attempt was submitted
		   — 3 identical images arriving one after another read as a redraw. index is 1-based and is the
		   same number the seed sidecar stamps for this attempt (writeArtifactSidecars → sidecar 第 N 张),
		   total is the count of the call. Attempts are submitted sequentially, so only the current one
		   has a live job — that is exactly why `total` is here: as soon as the first job of the round
		   shows up the client can draw all `total` cells (and name the round) instead of discovering the
		   round's width one job at a time. The job bus patches whole job objects, so this reaches
		   /comfyui/jobs and the progress stream with no route change. */
		attempt: { index: attemptIndex, total: attemptTotal },
		/* F-34: who owns this job (session / turn / path) — see busJobAttribution above. The
		   /comfyui/jobs and /comfyui/progress payloads are raw snapshots, so the three fields
		   reach every client without a route change. */
		...busJobAttribution(exec),
		/* 0.9.3 ⑦（真机：扩图抽数 >1 时内联画廊认领不到轮次 / 多卡串图）：
		   卡片走的是表单直跑口（index.js 的 formExec），那条 exec 不带 callId/turnId —— 上面那份归属里
		   callId、toolName 全是空串，于是这次提交的 N 个在飞作业在浏览器侧只剩 sessionId + 抽号可认。
		   同会话里两张扩图卡、或一张卡连点两次（重抽），作业就会串到别人的画廊里。
		   `cardRun` 就是补这个缺口的：卡片每次提交自己生成、经 POST /comfyui/outpaint/run 进来、
		   由路由校过形状，这里原样挂到那次提交的每个作业上（start 与后续 bus.update 都带着它，
		   /comfyui/jobs 与 /comfyui/progress 是原始快照，所以不改任何路由就能到浏览器）。
		   **为什么写成条件展开**：没有 cardRun 的路（模型工具、重放、TTS、视频二采）作业对象必须
		   和 0.9.2 一模一样 —— tests/verify-retry-route.mjs:510 是对一份真实作业快照做键名全等的。 */
		...(cardRun === "" ? {} : { cardRun }),
		state: "queued",
		value: 0,
		max: 0,
		stage: "",
		startedAt: Date.now(),
		endedAt: 0,
		files: [],
		error: "",
	};
	bus.start(busJob);

	/* 1.0.2 t1：本轮上传的文件名（image_name / image_name2…8 / mask_name / 参考视频音频）——
	   /prompt 校验失败时 presetInputHint 靠它把「本轮上传的图」与「写死的 input/ 文件名」分开，
	   不再把上传值误报成 baked 固定文件名。subfolder 折进 name 的（image2… slots）两种形态都收。 */
	const uploadedNames = [];
	for (const key of ["image_name", "image_name2", "image_name3", "image_name4", "image_name5", "image_name6", "image_name7", "image_name8", "mask_name", "video_name", "video_name2", "audio_name", "audio_name2"]) {
		const value = fullParams?.[key];
		if (typeof value !== "string" || value === "") continue;
		uploadedNames.push(value);
		const bare = value.split("/").pop();
		if (bare !== value && bare !== "") uploadedNames.push(bare);
	}
	try {
		return await submitAndTrack(ctx, config, entry, injected, kind, baseUrl, clientId, busJob, exec, bus, outDir, inlineCapable, uploadedNames);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		bus.finish(busJob.id, { state: message === "aborted" ? "canceled" : "error", error: message === "aborted" ? "canceled by user" : message });
		// rethrown as-is: the caller of this attempt turns "aborted" into the cancel
		// message and stops the whole multi-draw run, everything else is one round's
		// failure and must not erase the rounds that already produced artifacts
		throw error;
	}
}


export async function submitAndTrack(ctx, config, entry, graph, kind, baseUrl, clientId, busJob, exec, bus, outDir, inlineCapable, uploadedNames = []) {
	const promptId = await submitPrompt(baseUrl, graph, clientId, exec.signal, uploadedNames);
	bus.update(busJob.id, { promptId });

	const historyEntry = await trackPrompt(baseUrl, promptId, clientId, graph, bus, busJob.id, {
		signal: exec.signal,
		/* 0.9.5 #20：这里不再只读 config.timeoutMs 一个键 —— 取档口径（LEGACY 毫秒覆盖 → 按 kind 两档）
		   全在 resolveJobTimeoutMs，别在调用点再拼一套 ?? 链，否则「谁赢」会散成两处。 */
		timeoutMs: resolveJobTimeoutMs(config, kind),
		/* 0.9.5 #11 L1（定向打断）：/interrupt 带上这一发的 prompt_id。本机一手源码已核实
		   （D:\ComfyUI_windows_portable\ComfyUI = 0.46.0，git describe v0.46.0-46-gda8bd08e4）：
		   server.py:1262-1292 收到 {"prompt_id": "..."} 时只在「这发正在跑」才打断，不给 id 就是无条件全局打断。
		   两条分支调的是同一个进程级标志 nodes.interrupt_processing()（model_management.py:2227-2251），
		   execution.py:1406-1423 那个原子版本另有人在写、这个标志本身【非原子】⇒「定向」只是服务器替你查了一眼
		   running 集合：查完到置位之间队列可以换人，别人的作业仍可能被停下；200 也不等于它真停了。
		   更强的把手是 POST /api/jobs/<job_id>/cancel（0.46.0 server.py:1063，_cancel_job_by_id:1036-1061 走
		   interrupt_if_running，原子且能把还没开跑的作业出队），但那是 v0.26.0+ 才有的端点，队长裁定本版
		   只记账不实现（L2 归属闸同样不做）。正因为给不出「停下的只是这一发」的保证，
		   取消与超时的文案都不写「已经替你把它停了」这种话。 */
		onAbort: () => {
			void apiJson(baseUrl, "/interrupt", {
				method: "POST",
				body: JSON.stringify({ prompt_id: promptId }),
				headers: { "content-type": "application/json" },
			}).catch(() => {});
		},
	}, {
		/* 0.9.5 #9 / #10：只有工具路给这份把手包 ⇒ 只有工具路有观察尾窗。这里交的是「万一尾窗也耗尽，
		   回执上要念的三样东西」（档位标签、这一档的分钟数、服务端目录）；窗口本身不在这里重算，
		   上面那一行仍是全仓唯一取档点（#20 的钉）。 */
		kind,
		timeoutMin: resolveJobTimeoutMinutes(kind),
		serverDir: `temp|output/${SAVE_PREFIX_ROOT}/${kind}/`,
	});

	/* SPEC-video-twopass.md §3: a video run also collects the `latents` a SaveLatent node writes —
	   that `.latent` is the latent-reserve artifact the second pass resumes from (SPEC §4 path A) —
	   and the `gifs` channel a VHS_VideoCombine node files its movie under. The wanted-key list is
	   explicit so a picture/audio run keeps exactly the historical `images` + `audios` collection. */
	const wanted = kind === "video" ? ["images", "videos", "audios", "latents"] : ["images", "audios"];
	/* T2 (0.6.0): the graph is what separates a save node from a PreviewImage, and this is collectOutputs'
	   ONLY call site — filtering here is what keeps the preview file out of the download loop below, out
	   of publishLandedFiles, out of the asset-tray record and out of the gallery's files/total, so a
	   3-draw round of the shipped minimax-h3-edit (SaveImage #230 + PreviewImage #197) reports 3/3
	   instead of 4/3. Filtering anywhere downstream would leave the preview bytes on disk. */
	const found = collectOutputs(historyEntry, { want: wanted, graph, debugNodeIds: outpaintDebugNodeIdsFromGraph(graph) });
	if (countOutputs(found) === 0) {
		/* 0.9.1 t5（t8 复核 F-1）：零真产物也要把 debug 步骤探针落到会话资产目录。「预览图自己就失败」正是
		   debug 要诊断的那种情形，0.9.1 把落盘排在下面这条 throw 之后 ⇒ 这种跑图一张探针都留不下。这里只挪
		   落盘时机，别的什么都不动：不传 onLanded ⇒ 探针只落在 tmp/<sid>/outpaint-debug/（在管理根内，
		   「ComfyUI 资产」托盘扫得到，文件名本身就带步骤名），下面那条 throw 的文案、previewDropped 早退的
		   payload 形状、files / artifacts 的空数组，全都是一个字没改。 */
		await landOutpaintDebugProbes({ images: outpaintDebugImagesOf(found) ?? [], baseUrl, signal: exec.signal, outDir, graph, busJob, entryName: entry?.name ?? null });
		/* A graph whose output nodes are ALL preview nodes did finish its run — ComfyUI only produced
		   preview copies, which 0.6.0 drops by design. That is a zero-delivery finish, not a failed
		   draw: the job closes `done` with no files and the attempt loop's aggregation (files /
		   artifacts / produced) adds nothing, so a redraw round of such a graph cannot crash and the
		   round never reports a phantom 4th artifact. The throw below stays for the genuine
		   misconfiguration: a graph that produced no output at all, preview or otherwise, still has to
		   tell the user to check their save node (0.4.x behaviour, byte-identical message). */
		/* T2-B (R1 low): the tally rides on the collection this attempt already did — rawCount is the
		   unfiltered artifact count (see collectOutputs), so the all-preview case below needs no second
		   walk of the history to explain itself. The ?? fallback keeps the branch working for any caller
		   whose `found` came from somewhere that never tallied. */
		const previewDropped = rawOutputsCountOf(found) ?? countRawOutputs(historyEntry, wanted);
		const nonSinkDropped = nonSinkDropsOf(found) ?? 0;
		if (previewDropped > 0) {
			bus.finish(busJob.id, {
				state: "done",
				value: Math.max(busJob.value, busJob.max),
				max: Math.max(busJob.max, busJob.value),
				files: [],
			});
			return {
				workflow: entry.name,
				kind,
				promptId,
				jobId: busJob.id,
				files: [],
				attachments: [],
				artifacts: [],
				imageCount: 0,
				inlineOnly: false,
				/* F-36 discipline: these fields appear ONLY when the drop actually happened, so every
				   existing receipt byte of a normal run stays untouched. */
				previewDropped,
				/* 0.9.7 反馈⑥：F-36 纪律同上 —— 只有这一发真丢过非出口产物才多这一把键。 */
				...(nonSinkDropped > 0 ? { nonSinkDropped } : {}),
				/* T2-A (t14): one wording, one home — previewDropNote is what the aggregation also prints into
				   the receipt, so the job view and the transcript can never drift apart. */
				note: previewDropNote(previewDropped, 1, nonSinkDropped),
			};
		}
		throw new Error(`ComfyUI finished prompt ${promptId} with no image or audio outputs (check the workflow's save node)`);
	}

	// SPEC-assets.md §1: the landing directory is decided by the caller — the plugin's own
	// tmp/<sessionId>/<kind>/ store, never a session-relative outputDir any more.
	await mkdir(outDir, { recursive: true });

	const files = [];
	const attachments = [];
	/* SPEC-video-twopass.md §3: every landed file keeps the node that wrote it, which is how the
	   sidecar below knows which artifact belongs to which pass of a two-pass graph. */
	const artifacts = [];
	const artifactKindOf = (itemKind) => (kind === "video" ? ARTIFACT_KIND_BY_ITEM_KIND[itemKind] ?? itemKind : itemKind === "images" ? "image" : "audio");
	/* 0.7.1 需求⑤：先读一次宿主上限（一次调用一次读，别每张图问一次 cordis），
	   超过它的图像产物在落盘之后、送 attachment 之前换一张只读预览。上限拿不到就是 Infinity
	   ⇒ 整条预览链路直接不触发，正常产物一字节都不多走。 */
	const previewCap = imagePreviewCap(ctx.get("attachments"));
	const imagePreviewNotes = [];
	const imagePreviews = [];
	/* 0.8.0 需求①：宿主收图三闸门的读数（同一次 cordis 读，别每张图问一次）。契约⑥/裁决 J2：
	   只有【超过任一道闸门】的图像产物才生成可拖副本；PNG 不在宿主的全局收图类型表里就整条不生成
	   （裁决 J4 的退路：四处 src 自动回退原图、不显徽标，只 warn 一次）。 */
	const attachmentService = ctx.get("attachments");
	const thumbLimits = imageGateLimits(attachmentService);
	const thumbPngOk = thumbPngAllowed(attachmentService);
	const imageThumbNotes = [];
	const imageThumbs = [];
	let thumbPngWarned = false;
	for (const item of found.images) {
		const bytes = await downloadView(baseUrl, item, exec.signal);
		/* 0.9.10 需求7：不保留副本时出口被换成核心 PreviewImage（没有 filename_prefix 输入），交回的名字是
		   ComfyUI 自己的 temp 名 ⇒ 前缀重命名在这一支被整体绕过。这里在落盘前把名字换成输出副本模式本来会写
		   的名字（同一个条目 stem + ComfyUI 的 counter 数字），下游一字不改就跟着走。tests/verify-preview-pipeline.mjs
		   §4 把下面 saveUnique / files.push / makeImagePreview 几行钉成字面量 ⇒ 改名只能落在 item 上，不能改这几行。 */
		applyTempSinkLandedName(graph, entry?.name, item);
		const savedPath = await saveUnique(outDir, item.filename, bytes);
		files.push(savedPath);
		artifacts.push({ path: savedPath, kind: artifactKindOf("images"), nodeId: item.nodeId });
		/* 0.9.3 ⑦（tests/verify-0.9.3-server.mjs §L/§N2）：这一行是「先摆 N 格、再逐格填图」在服务端的那一半——
		   卡片按 bus 作业上的 attempt:{index,total} 铺占位、按这里逐次增长的 files 填格。负控⑦：把这一行注释掉，
		   §L 三抽会各红一条「第一次带 files 的发布就是 finish 本身 ⇒ 跑完一锅端」；跑完按原文还原。 */
		publishLandedFiles(bus, busJob.id, files); // F-33: the picture is on disk now — show it, do not wait for finish
		if (shouldBuildImagePreview({ kind, byteLength: bytes.byteLength, cap: previewCap })) {
			/* 预览件只进 PREVIEW_ROOT（tmp/sessions 的兄弟目录）：它不进 files/artifacts，
			   所以实时带、托盘、回合尾画廊、seed sidecar 全都看不见它（需求⑤的「别污染托盘」）。 */
			const preview = await makeImagePreview({
				baseUrl,
				clientId,
				exec,
				kind,
				savedPath,
				bytes: bytes.byteLength,
				cap: previewCap,
				signal: exec.signal,
			});
			if (preview.ok === true) {
				imagePreviews.push({ source: savedPath, previewPath: preview.previewPath, previewBytes: preview.previewBytes, width: preview.width, height: preview.height });
				imagePreviewNotes.push(imagePreviewOkNote({ savedPath, previewPath: preview.previewPath, bytes: bytes.byteLength, cap: previewCap, previewBytes: preview.previewBytes, width: preview.width, height: preview.height }));
			} else {
				/* 降级也要留话：模型看见原图路径 + 上限 + 能行动作，才不会又自己去工作区里缩一张。 */
				imagePreviewNotes.push(imagePreviewFailNote({ savedPath, bytes: bytes.byteLength, cap: previewCap, reason: preview.reason }));
			}
		}
		/* 0.8.0 需求①：可拖显示副本。Chromium 原生拖动带进 DataTransfer 的就是 <img> src 那两份字节，
		   所以托盘/画廊/灯箱的 src 必须换成同时过 maxImageBytes / maxImagePixels / maxImageDimension 的副本；
		   原图一字节不动（files / Saved: / artifacts / attachments 全是原图）。这一步在 publishLandedFiles
		   之后：副本生成失败绝不回滚已经落盘的产物（t1 doc §5 R10），只留一行降级提示。 */
		const thumbDims = readImageDimsHead(savedPath);
		if (shouldBuildImageThumb({ filePath: savedPath, kind, byteLength: bytes.byteLength, width: thumbDims?.width, height: thumbDims?.height, limits: thumbLimits, pngAllowed: true })) {
			if (thumbPngOk === false) {
				/* 裁决 J4：PNG 进不了宿主的收图类型表 ⇒ 副本本身也拖不进去，生成了只是白做。warn 一次就够。 */
				if (thumbPngWarned !== true) {
					thumbPngWarned = true;
					console.warn("comfyui: 宿主收图类型表（imageLimits.mediaTypes）里没有 image/png，本次跳过大图的可拖副本：托盘与画廊仍显示原图，拖拽会走客户端的 canvas 预缩兜底");
				}
			} else {
				const thumb = await makeImageThumb({ baseUrl, clientId, exec, savedPath, signal: exec.signal });
				if (thumb.ok === true) {
					imageThumbs.push({ source: savedPath, thumbPath: thumb.thumbPath, thumbBytes: thumb.thumbBytes, width: thumb.width, height: thumb.height, side: thumb.side });
					if (thumb.overRetryLine === true) {
						imageThumbNotes.push(imageThumbFailNote({ savedPath, reason: `${thumb.reason}，保留的副本是 ${previewMbText(thumb.thumbBytes)} MB`, tries: thumb.tries }));
					}
				} else {
					imageThumbNotes.push(imageThumbFailNote({ savedPath, reason: thumb.reason, tries: thumb.tries }));
				}
			}
		}
		const ref = await trySaveImageAttachment(ctx, exec, bytes, item.filename, inlineCapable);
		if (ref !== undefined) {
			attachments.push({
				attachmentId: String(ref.attachmentId),
				mediaType: ref.mediaType ?? sniffImageMediaType(bytes) ?? "image/png",
				bytes: ref.bytes ?? bytes.byteLength,
				width: ref.width ?? 0,
				height: ref.height ?? 0,
				...(ref.name !== undefined ? { name: ref.name } : {}),
			});
		}
	}
	/* VHS_VideoCombine — the save node of the shipped minimax-h3-video graph — files its movie under
	   the `gifs` history key, so a video run downloads that channel too. Its `metadata` (real
	   width/height/duration/fps/frame_count) rides into the artifact record, which is where the
	   sidecar gets the numbers SPEC §3 asks for instead of an estimate from the size node. */
	for (const item of found.videos ?? []) {
		const bytes = await downloadView(baseUrl, item, exec.signal);
		// 0.9.10 需求7：同图像循环。视频类目前不会被换成 temp 出口（VHS 保 class、核心视频出口保原样），
		// 所以这条命中不了 —— 放在一起是为了口径只有一处，将来谁给视频加 temp 出口就自动跟着走。
		applyTempSinkLandedName(graph, entry?.name, item);
		const savedPath = await saveUnique(outDir, item.filename, bytes);
		files.push(savedPath);
		artifacts.push({
			path: savedPath,
			kind: artifactKindOf("videos"),
			nodeId: item.nodeId,
			...(item.metadata ? { meta: item.metadata } : {}),
		});
		publishLandedFiles(bus, busJob.id, files);
	}
	for (const item of found.audios) {
		const bytes = await downloadView(baseUrl, item, exec.signal);
		/* 0.9.10 需求7：音频出口在 temp 模式下同样被换成核心 PreviewAudio（无 filename_prefix）⇒ 同一套改名。
		   TTS 自己的友好名（renameAudioForVoice）在这之后按【最终路径】改名，连 `<stem>.json` sidecar 一起搬，
		   对 stem 不敏感 ⇒ 两条改名不冲突，谁在前都不影响对方。 */
		applyTempSinkLandedName(graph, entry?.name, item);
		const savedPath = await saveUnique(outDir, item.filename, bytes);
		files.push(savedPath);
		artifacts.push({ path: savedPath, kind: artifactKindOf("audios"), nodeId: item.nodeId });
		publishLandedFiles(bus, busJob.id, files);
	}
	/* a picture run never asks for the `latents` key, so the loop is guarded, not assumed */
	for (const item of found.latents ?? []) {
		const bytes = await downloadView(baseUrl, item, exec.signal);
		/* 0.9.10 需求7：latent 出口作者自己写的 SaveLatent 一类从不被改写（rewriteSinksForTempDelivery 不碰它们），
		   所以这里同样命中不了；但两采 latent 的 `${video stem}.latent` 改名在下面按视频路径派生，
		   与这条互不干扰 —— 视频名改了，latent 名就跟着同一个 stem 走（正是用户要的「一一对应」）。 */
		applyTempSinkLandedName(graph, entry?.name, item);
		const savedPath = await saveUnique(outDir, item.filename, bytes);
		files.push(savedPath);
		artifacts.push({ path: savedPath, kind: artifactKindOf("latents"), nodeId: item.nodeId });
		publishLandedFiles(bus, busJob.id, files);
	}

	/* 0.9.1 t2（验收③）：debug 步骤探针的中间图**也要落到会话资产目录、也要按普通产物交付**。
	   落地本体在 landOutpaintDebugProbes（三条纪律写在那里）；0.9.1 t5（t8 F-1）把它提出来，
	   是为了让下面「零真产物」那条 throw 之前也能落一次盘 —— throw 本身一字未改。 */
	const debugImages = outpaintDebugImagesOf(found) ?? [];
	const debugFiles = await landOutpaintDebugProbes({ images: debugImages, baseUrl, signal: exec.signal, outDir, graph, busJob, entryName: entry?.name ?? null });
	/* 与普通产物同机制交付：进 files（回执 Saved:）+ artifacts（画廊/托盘/seed sidecar）。
	   这里刻意不再调一次 publishLandedFiles：F-33 那次「生成中就能看到图」的实时发布是为**慢产图**服务的，
	   四类产图落地循环各发一次（tests/verify-retry-route.mjs:460 把这个调用点数钉成四类产图的纪律）。
	   步骤图来自 history —— history 只在提示词跑完后一次性到达，此刻上面那四条循环已经把本抽的产物发过一轮，
	   紧接着的 bus.finish 又带完整 files，所以步骤图随收尾那次发布一起进 strip，中途再发一次没有增量。 */
	for (const item of debugFiles) {
		if (item.path === null) continue;
		const savedPath = item.path;
		const stepKey = item.step;
		files.push(savedPath);
		artifacts.push({ path: savedPath, kind: "image", nodeId: item.nodeId, debugStep: stepKey });
	}

	bus.finish(busJob.id, { state: "done", value: Math.max(busJob.value, busJob.max), max: Math.max(busJob.max, busJob.value), files });
	return {
		workflow: entry.name,
		kind,
		promptId,
		/* The bus job id, so a caller that renames the landed files (TTS 矩阵的友好文件名) can
		   republish the job with the new paths instead of leaving it pointing at names that no
		   longer exist (OBS-1). */
		jobId: busJob.id,
		files,
		attachments,
		artifacts,
		imageCount: found.images.length,
		inlineOnly: attachments.length < found.images.length,
		/* 0.7.1 需求⑤：超限图像产物的只读预览事实。两个字段都是纯增量，空数组就不出现与否由
		   runComfyUIInner 决定（那里只在不空时把 notes 汇成 result.imagePreviewNote），
		   所以正常尺寸的回执字节一个都没动。 */
		imagePreviewNotes,
		imagePreviews,
		/* 0.8.0 需求①：大图的可拖显示副本事实（纯增量；files / attachments / artifacts 仍是原图）。
		   thumbPath 不进 files，所以实时带、回执 Saved:、二采 sidecar 全都只认原图，只有资产列表的
		   displayPath 与灯箱/托盘的 src 会读它。 */
		imageThumbNotes,
		imageThumbs,
		/* 0.9.1 t2（验收③）：debug 步骤文件的结构化清单（步骤 key / 中文步骤名 / 探针节点 id / 落盘路径 /
		   抽数序号）。回执按「步骤名 → 节点 id → 文件」逐行列它，卡片（lib/routes/outpaint.js）也带出去。
		   空数组时上层不出现这个字段 ⇒ 不开 debug 的 result 字节不变。 */
		...(debugFiles.length > 0 ? { debugFiles } : {}),
	};
}


export async function saveUnique(dir, filename, bytes) {
	const ext = extname(filename);
	const stem = basename(filename, ext);
	let candidate = join(dir, filename);
	for (let i = 1; existsSync(candidate); i += 1) candidate = join(dir, `${stem}-dsh${i}${ext}`);
	await writeFile(candidate, bytes);
	return candidate;
}


export function stripUndefined(record) {
	const out = {};
	for (const [key, value] of Object.entries(record)) if (value !== undefined) out[key] = value;
	return out;
}

/* ------------------------------------------------------------------ */
/* tool parameter blocks (shared shapes)                               */
/* ------------------------------------------------------------------ */
