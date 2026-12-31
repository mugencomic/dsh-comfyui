/**
 * dsh-comfyui — host-side settings store (SPEC-host-settings.md).
 *
 * Persistent overrides for the plugin config, stored in `settings.json` inside
 * the bundle directory. Every field is optional:
 *
 *   {
 *     "baseUrl": string,
 *     "progressPosition": "below" | "above" | "sidebar",
 *     "galleryPosition": "strip" | "dialog",   // v1.0.1 需求⑤：仍收、仍存、仍导出，但答案【固定 dialog】（见 resolveGalleryPosition）
 *     "imageMp": number, "imageMultiple": integer,
 *     "editMp": number, "editMultiple": integer,
 *     "imageSizeMode": "auto" | "ask", "editSizeMode": "auto" | "ask",
 *     "imageCount": integer, "editCount": integer, "outpaintCount": integer, "ttsCount": integer,
 *     "videoDuration": number, "videoMp": number, "videoMultiple": integer,
 *     "upscaleMp": number
 *   }
 *
 * `baseUrl: ""` deletes the override so the value falls back to the profile
 * config. For the four megapixel-size keys and the two sizeMode keys
 * (SPEC-megapixel-defaults.md §5) the clear value is `null` (an empty string is
 * not a number), the size ranges come from `lib/pixels.js` (`imageMp`/`editMp`
 * 0.5–4, `*Multiple` integers 1–256) and sizeMode accepts only "auto" | "ask".
 * The four draw-count keys (SPEC-assets.md §2) clear the same way and accept
 * integers 1–8; an explicit `count` on a tool call still wins over all of them.
 * The three video keys (SPEC-video-twopass.md §1) clear with `null` too:
 * `videoDuration` is 5–15 seconds (NOT an integer — the client slider steps by
 * 0.5, so 7.5 is a legal stored value), `videoMp` reuses the 0.5–4 megapixel
 * window and `videoMultiple` the integer 1–256 window from `lib/pixels.js`.
 * The one upscale key (0.9.9 需求②, `upscaleMp`) clears with `null` as well but is bounded by its OWN
 * window from `lib/pixels.js` (`UPSCALE_MIN_MP` 2K = 3.6864 to `UPSCALE_MAX_MP` = 16.777, default
 * `UPSCALE_DEFAULT_MP` 4K = 8.2944): it states the TARGET AREA of the finished picture, never a
 * multiplier, and one comfy_upscale run always yields ONE picture (no count key for that kind).
 * The two hard-cap keys (`comfyMaxSteps`, `comfyMaxCfg`) work differently: they
 * are opt-in ceilings — an absent (or null) cap means "off" and no clamp runs,
 * so their effective value is the raw number or null, never a fallback. When a
 * cap is active, index.js rejects a tool call whose explicit `steps`/`cfg`
 * exceeds it; the workflow's own defaults and panel values are untouched. The
 * third cap (`comfyMaxDuration`) polices comfy_video's explicit `duration`, on
 * top of its fixed 5–15 window. All three share one LIMIT_KEYS table.
 * The five zh-passthrough keys (问题④) are plain booleans, default false: when
 * a kind's key is true, index.js's dynamic prompt section instructs the model
 * to pass the user's explicit Chinese prompt text verbatim as that tool's
 * `prompt` parameter (for tts: `text`) instead of translating it. False means
 * "no instruction added" — the model may translate as before. They clear with
 * `null` like every other override; a stored `true` is what turns them on.
 * The 「ComfyUI 保存副本」 key (`saveCopies`, 0.8.5 BUG2) is a plain boolean defaulting to
 * false, and unlike the zh flags an explicit false IS stored: it is the user's real choice,
 * not just an absent override. false (default) = temp mode — the runtime rewrites image sinks
 * into core `PreviewImage`, audio sinks into core `PreviewAudio` (documented cost: the author's
 * format becomes FLAC 128k there) and sets `save_output: false` on `VHS_VideoCombine`, so
 * ComfyUI writes its working copy into `temp/` instead of `output/` (0.46+ wipes temp on
 * restart; older builds leave it — README 已知限制, the exit is ticking this switch). true =
 * keep copies: the authored sinks keep their classes and formats and only `filename_prefix`
 * moves under `dsh-comfyui/<kind>/<stem>`. Latent savers are never touched either way
 * (`.latent` must stay in output for the second-pass `LoadLatent`). This key has NO profile
 * Config counterpart and deliberately NO ComfyUI version probing — the store is the single
 * source of truth.
 * A missing or corrupt settings.json is treated as an empty store
 * (console.warn, never a throw), so a bad hand-edit cannot break the plugin.
 *
 * Resolution is lazy: every call reads the file again, which is what lets a
 * POST from the client panel take effect on the next tool execution without a
 * plugin reload.
 *
 * @module dsh-comfyui/lib/settings
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
/* 0.9.9 需求②: the upscale target window comes from lib/pixels.js with the other pixel windows. */
import { MP_MAX, MP_MIN, MULT_MAX, MULT_MIN, NODE_MP_MAX, UPSCALE_DEFAULT_MP, UPSCALE_MAX_MP, UPSCALE_MIN_MP } from "./pixels.js";

/** Progress-bar slots the client decoration registers. */
export const POSITIONS = ["below", "above", "sidebar"];

/**
 * Where the live gallery (the thumbnail strip of what a run just produced) is
 * rendered. Two slots, and nothing in between:
 *   - "strip"  — glued to the progress bar, i.e. today's behaviour: the strip
 *     lives beside the progress decoration and updates as artifacts land;
 *   - "dialog" — appended to the conversation turn's tail, so the finished
 *     images sit in the dialogue itself instead of beside the bar.
 * Default "strip" keeps the current layout for existing installs: a stored
 * setting is the only way to move the gallery, exactly like progressPosition.
 * Independent of POSITIONS on purpose — the progress bar's slot and the
 * gallery's slot are separate choices (the sidebar bar with a dialogue gallery
 * is a normal combination).
 *
 * v1.0.1 需求⑤ (放进会话流): this list is NO LONGER the list of answers the plugin acts on — the answer
 * is fixed (GALLERY_POSITION_FIXED below). The list stays on purpose: it is still what parsePatch accepts
 * and what the rejection message spells out, so an older web bundle (or a hand-edited settings.json) that
 * writes "strip" still gets a 200 and keeps its data instead of a 400 that fails the whole save. Nothing
 * in the plugin behaves on that stored value any more.
 */
export const GALLERY_POSITIONS = ["strip", "dialog"];

/**
 * v1.0.1 需求⑤: the gallery lives in the conversation stream — at the head of the turn — and there is no
 * second position any more. Both the resolver and view().effective answer this one value regardless of
 * what settings.json still carries. Exported so the host contract test (and lib/routes/status.js through
 * the resolver) read the same single truth instead of a second copy of the literal.
 */
export const GALLERY_POSITION_FIXED = "dialog";

/**
 * The four megapixel-size overrides (SPEC-megapixel-defaults.md §1). Ranges and
 * defaults mirror the Config schema in index.js; `integer` keys are validated
 * with Number.isInteger because schemastery has no `.int()`.
 */
export const SIZE_KEYS = [
	{ key: "imageMp", min: MP_MIN, max: MP_MAX, integer: false, fallback: 1, label: "imageMp（生图默认百万像素数）" },
	{ key: "imageMultiple", min: MULT_MIN, max: MULT_MAX, integer: true, fallback: 32, label: "imageMultiple（生图宽高对齐倍数）" },
	{ key: "editMp", min: MP_MIN, max: MP_MAX, integer: false, fallback: 1, label: "editMp（图片编辑默认百万像素数）" },
	{ key: "editMultiple", min: MULT_MIN, max: MULT_MAX, integer: true, fallback: 32, label: "editMultiple（图片编辑宽高对齐倍数）" },
];

/** True when `value` is an acceptable stored/config value for this key. */
function validSize(spec, value) {
	if (typeof value !== "number" || !Number.isFinite(value)) return false;
	if (value < spec.min || value > spec.max) return false;
	return spec.integer ? Number.isInteger(value) : true;
}

/** Clamp a finite number into the key's range; non-numeric → the key's default. */
function clampSize(spec, value) {
	if (typeof value !== "number" || !Number.isFinite(value)) return spec.fallback;
	return Math.min(spec.max, Math.max(spec.min, value));
}

/**
 * The two resolution-gate mode keys (SPEC-megapixel-defaults.md §5). Same
 * override/clear semantics as the numeric size keys, but enum-valued, so the
 * table carries the accepted values instead of a range.
 */
export const MODE_KEYS = [
	{ key: "imageSizeMode", values: ["auto", "ask"], fallback: "auto", label: "imageSizeMode（生图分辨率闸门）" },
	{ key: "editSizeMode", values: ["auto", "ask"], fallback: "auto", label: "editSizeMode（图片编辑分辨率闸门）" },
];

/** True when `value` is one of this key's accepted strings. */
function validMode(spec, value) {
	return typeof value === "string" && spec.values.includes(value);
}

/** Accept only a listed value; anything else → the key's default. */
function clampMode(spec, value) {
	return spec.values.includes(value) ? value : spec.fallback;
}

/** Draw-count range (SPEC-assets.md §2): how many serial attempts one comfy_* call makes. */
export const COUNT_MIN = 1;
export const COUNT_MAX = 8;

/**
 * The four draw-count keys (SPEC-assets.md §2). Deliberately a separate table from
 * SIZE_KEYS: index.js binds the size resolvers by position, and this range belongs to
 * the asset SPEC rather than to lib/pixels.js. Validation reuses `validSize` because
 * the shape (numeric, ranged, integer) is identical.
 */
export const COUNT_KEYS = [
	{ key: "imageCount", min: COUNT_MIN, max: COUNT_MAX, integer: true, fallback: 1, label: "imageCount（生图抽卡数）" },
	{ key: "editCount", min: COUNT_MIN, max: COUNT_MAX, integer: true, fallback: 1, label: "editCount（图片编辑抽卡数）" },
	{ key: "outpaintCount", min: COUNT_MIN, max: COUNT_MAX, integer: true, fallback: 1, label: "outpaintCount（扩图抽卡数）" },
	{ key: "ttsCount", min: COUNT_MIN, max: COUNT_MAX, integer: true, fallback: 1, label: "ttsCount（语音合成抽卡数）" },
];

/**
 * Clamp a draw count into its range and force an integer. Distinct from `clampSize`
 * because a hand-written profile can hold `imageCount: 2.5`, and a fractional number
 * of attempts is not something the runtime should have to reason about.
 */
function clampCount(spec, value) {
	if (typeof value !== "number" || !Number.isFinite(value)) return spec.fallback;
	return Math.round(Math.min(spec.max, Math.max(spec.min, value)));
}

/** Clip-length window (SPEC-video-twopass.md §1), in seconds. */
export const DURATION_MIN = 5;
export const DURATION_MAX = 15;

/**
 * The three video defaults (SPEC-video-twopass.md §1). They deliberately reuse the
 * size machinery (`validSize` / `clampSize` / `sizeResolver`): the shape is the same
 * (numeric, ranged, optionally integer), only the windows differ — `videoMp` and
 * `videoMultiple` borrow the very same 0.5–4 / integer 1–256 bounds from
 * `lib/pixels.js`. `videoDuration` is intentionally NOT an integer: the client slider
 * steps by 0.5, so a stored 7.5 is a legal override.
 */
export const VIDEO_KEYS = [
	{ key: "videoDuration", min: DURATION_MIN, max: DURATION_MAX, integer: false, fallback: 5, label: "videoDuration（生视频时长秒）" },
	{ key: "videoMp", min: MP_MIN, max: MP_MAX, integer: false, fallback: 0.5, label: "videoMp（生视频默认百万像素数）" },
	{ key: "videoMultiple", min: MULT_MIN, max: MULT_MAX, integer: true, fallback: 32, label: "videoMultiple（生视频宽高对齐倍数）" },
];

/**
 * 0.9.9 需求② — the ONE upscale target key (kind=upscale, comfy_upscale). It reuses the same size
 * machinery as the keys above (validSize / clampSize / sizeResolver), but NOT their window: this one
 * measures the TARGET AREA of the finished picture, so it starts where a 高清修复 stops being
 * pointless (2K QHD 2560×1440 = 3.6864 MP) and stops at the hardest ceiling any of the two node
 * families states (16.0 node-MP at 1024² = 16.777 MP plugin, i.e. 4096×4096). The default is 4K UHD
 * 3840×2160 = 8.2944 MP — what the user asked for as the standing default.
 *
 * It deliberately does NOT borrow imageMp/videoMp (0.5–4): that band would clamp 4K back to 4 MP and
 * the whole feature would silently under-deliver. `upscaleMp` is a target, not a 放大倍数 — the
 * multiplier / short edge the nodes want is DERIVED from it per call (lib/pixels.js
 * upscaleMultiplier / upscaleShortEdge), because it depends on the base picture's own pixel size.
 */
export const UPSCALE_KEYS = [
	{ key: "upscaleMp", min: UPSCALE_MIN_MP, max: UPSCALE_MAX_MP, integer: false, fallback: UPSCALE_DEFAULT_MP, label: "upscaleMp（高清放大目标百万像素数，2K=3.6864 / 4K=8.2944）" },
];

/**
 * 1.0.3 需求② — the ONE inpaint sampling-budget key (kind=inpaint, comfy_inpaint). It reuses the same
 * size machinery as the keys above (validSize / clampSize / sizeResolver) and the SAME 0.5–4 window as
 * imageMp/videoMp (MP_MIN..MP_MAX, fallback 1): the budget is the SAMPLING AREA of the masked repaint,
 * not a finished-picture target like upscaleMp, so it shares the ordinary megapixel band.
 *
 * It is deliberately a SEPARATE table from SIZE_KEYS: index.js and globalMpSpec bind those four keys by
 * POSITION ([0]imageMp/[1]imageMultiple/[2]editMp/[3]editMultiple), so inserting a fifth row there would
 * shift every resolver. A new table keeps those positions byte-identical.
 *
 * The number only has a landing on entries that carry the plugin's mask-processing chain tag
 * (Goohai蒙版处理 / Layerstyle蒙版处理): lib/runtime.js's inpaint-chain-scale step converts it into the
 * chain's own scaler input (Goohai 图像缩放范围孤海.最大尺寸 long edge, or LayerStyle
 * ImageScaleByAspectRatio V2.scale_to_length in kilo-pixels). An inpaint entry without that chain has no
 * scaler to write, so the step says so honestly and leaves the graph untouched.
 */
export const INPAINT_KEYS = [
	{ key: "inpaintMp", min: MP_MIN, max: MP_MAX, integer: false, fallback: 1, label: "inpaintMp（局部重绘采样百万像素数，只对带蒙版处理链标签的条目生效）" },
];

/** POST /comfyui/settings body cap, in bytes. */
export const MAX_BODY_BYTES = 4096;

/**
 * Hard-cap keys (constraint model): ceilings on the explicit `steps`/`cfg` tool
 * arguments. They deliberately do NOT reuse the size machinery: a cap is opt-in,
 * so there is no range and no fallback — an absent key or a `null` patch value
 * means "off" (effective null), and index.js only clamps when the effective cap
 * is a positive number. Stored values must be positive finite numbers
 * (`comfyMaxSteps`/`comfyMaxDuration` additionally integer, like the count keys;
 * duration caps are compared against the 5–15 tool window enforced upstream).
 */
export const LIMIT_KEYS = [
	{ key: "comfyMaxSteps", integer: true, label: "comfyMaxSteps（steps 参数硬上限）" },
	{ key: "comfyMaxCfg", integer: false, label: "comfyMaxCfg（cfg 参数硬上限）" },
	{ key: "comfyMaxDuration", integer: true, label: "comfyMaxDuration（duration 参数硬上限，秒）" },
];

/** True when `value` is an acceptable stored cap for this key (positive number). */
function validLimit(spec, value) {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return false;
	return spec.integer ? Number.isInteger(value) : true;
}

/**
 * 0.9.5 #20：两档【作业等待时间窗】，存的是【分钟】（用户拍板：面板上看得懂的单位）。
 * 它替代的是过去 Config.timeoutMs 那个毫秒默认：老参数还在（cordis.patch.yml 里显式设了就一律覆盖
 * 两档，见 index.js Config.timeoutMs 的 LEGACY 说明），但它不再是默认值的来源。
 * 口径：
 *  - imageTimeoutMin 覆盖 image / edit / outpaint / tts（语音是秒级作业，同档只是不给它单独的口子）；
 *  - videoTimeoutMin 覆盖 video，且【两段式两段各吃一次这一档】（一采一窗、二采一窗，不是整次调用共用预算）；
 *  - 一发一次计时不变：多抽是 count 次顺序提交、每发各一窗（跟 lib/runtime.js 那条口径同源）；
 *  - 换算成毫秒由 runtime 那一侧做一次（分钟 × MINUTE_MS），这里只管存与校验；
 *  - 上限刻意给得宽（图片 240 分钟 / 视频 600 分钟）：这是「愿意等多久」的旋钮，不是性能参数，
 *    给死了反而把长作业的用户逼去手改 profile。上限之上照样 400 并点名字段。
 * 校验复用 LIMIT/size 那套表驱动机械：越界与非整数在门口 400，不进盘。
 */
export const IMAGE_TIMEOUT_KEY = "imageTimeoutMin";
export const VIDEO_TIMEOUT_KEY = "videoTimeoutMin";
/** 两档共用的下界（1 分钟起，给测试与「快速失败」留路）。 */
export const TIMEOUT_MIN_MIN = 1;
export const IMAGE_TIMEOUT_MAX = 240;
export const VIDEO_TIMEOUT_MAX = 600;
/** 默认档：图片 15 分钟 / 视频 45 分钟（backlog §0.9.5 第 20 条，用户拍板）。
 *  15 分钟 == lib/runtime.js 的 DEFAULT_COMFY_JOB_TIMEOUT_MS（900_000 ms）——那枚常量仍是
 *  「档位缺失时」的毫秒兜底，也是 tests/gallery_fixture_test.cjs 与 tests/verify-gallery-round-scope.mjs
 *  现读推导 RUN_BAND 的那个基数；两处的等式由 tests/verify-0.9.5-timeout-window.mjs 钉住。 */
export const DEFAULT_IMAGE_TIMEOUT_MIN = 15;
export const DEFAULT_VIDEO_TIMEOUT_MIN = 45;
/** 一分钟的毫秒数（唯一的换算点）。 */
export const MINUTE_MS = 60_000;
export const TIMEOUT_KEYS = [
	{ key: IMAGE_TIMEOUT_KEY, min: TIMEOUT_MIN_MIN, max: IMAGE_TIMEOUT_MAX, integer: true, fallback: DEFAULT_IMAGE_TIMEOUT_MIN, label: "imageTimeoutMin（图片类每发作业等待上限，分钟）" },
	{ key: VIDEO_TIMEOUT_KEY, min: TIMEOUT_MIN_MIN, max: VIDEO_TIMEOUT_MAX, integer: true, fallback: DEFAULT_VIDEO_TIMEOUT_MIN, label: "videoTimeoutMin（生视频每发作业等待上限，分钟）" },
];

/** 哪些 kind 算「生视频」：只有 video 一个，语音/扩图/编辑/生图都归图片档（backlog 第 20 条①）。 */
export const VIDEO_BAND_KIND = "video";

/* 0.9.5 #20：老的 timeoutMs 从「只能手改 profile」升成「也能从设置 API 写」——它仍是 LEGACY 的
   显式覆盖，正整数毫秒；不存 = 未设置，两档说话。为什么不并进 TIMEOUT_KEYS：那一族是【分钟】
   表驱动机械（min/max/fallback + 「之间的整数（单位是分钟）」文案），毫秒覆盖混进去会让文案与
   tests/verify-rebuilt-taskc-settings.mjs 的切片判据串味，所以它单独一段。
   上限给到 24 小时（36_000_000 ms）：够用且挡手滑；想设更长的多半是搞错了单位，让他 400。 */
export const TIMEOUT_OVERRIDE_KEY = "timeoutMs";
export const TIMEOUT_OVERRIDE_MIN = 1;
export const TIMEOUT_OVERRIDE_MAX = 36_000_000;

/** True when `value` is an acceptable stored millisecond override (integer inside the window). */
function validTimeoutOverride(value) {
	return typeof value === "number" && Number.isInteger(value) && value >= TIMEOUT_OVERRIDE_MIN && value <= TIMEOUT_OVERRIDE_MAX;
}

/** True when `value` is an acceptable stored minute value for this key (integer inside the window). */
function validTimeout(spec, value) {
	return typeof value === "number" && Number.isInteger(value) && value >= spec.min && value <= spec.max;
}

/** 这一 kind 吃哪一档。非 video（含未知 kind）一律图片档 —— 不给未知 kind 造第二条路。 */
export function timeoutSpecForKind(kind) {
	return kind === VIDEO_BAND_KIND ? TIMEOUT_KEYS[1] : TIMEOUT_KEYS[0];
}

/** 档位的现值（分钟）：存了且可信就用它，否则用该档默认（15 / 45）。脏值等同于没存。 */
function effectiveTimeoutMin(stored, spec) {
	return validTimeout(spec, stored[spec.key]) ? stored[spec.key] : spec.fallback;
}

/**
 * The five zh-passthrough keys (问题④): per-kind booleans gating the "中文透传"
 * prompt instruction. Deliberately a separate table: the existing machinery is
 * numeric/enum-shaped, and a flag has no range to police — only `true`/`false`
 * are acceptable stored values (default false → absent from the store).
 */
export const PASSTHROUGH_KEYS = [
	{ key: "imagePassthroughZh", fallback: false, label: "imagePassthroughZh（生图中文透传）" },
	{ key: "editPassthroughZh", fallback: false, label: "editPassthroughZh（图片编辑中文透传）" },
	{ key: "outpaintPassthroughZh", fallback: false, label: "outpaintPassthroughZh（扩图中文透传）" },
	{ key: "ttsPassthroughZh", fallback: false, label: "ttsPassthroughZh（语音合成中文透传）" },
	{ key: "videoPassthroughZh", fallback: false, label: "videoPassthroughZh（生视频中文透传）" },
];

/** True when `value` is an acceptable stored flag for this key. */
function validPassthrough(spec, value) {
	return typeof value === "boolean";
}

/**
 * 0.8.6 需求④: where PRESET prompt-skill files come from. One optional string key so the
 * source can be repointed (a fork, a mirror, a fake server in tests) without touching code:
 * stored override → env `DSH_COMFYUI_PRESET_BASE` → the public default. Deliberately its own
 * little validator instead of the numeric/enum tables — a URL has a shape, not a range.
 */
export const PRESET_BASE_KEY = "presetSkillBaseUrl";

/** Environment override of the same base (tests and offline installs inject it there). */
export const PRESET_BASE_ENV = "DSH_COMFYUI_PRESET_BASE";

/** The public mirror: github-export/presets/ ships inside the mugencomic/dsh-comfyui repo. */
export const DEFAULT_PRESET_BASE = "https://raw.githubusercontent.com/mugencomic/dsh-comfyui/main/";

/** Anything longer than this is a mistyped paste, not a base URL. */
export const MAX_PRESET_BASE_CHARS = 2048;

/**
 * Normalize a preset base: absolute http(s) URL with a host, no whitespace/quotes/backslashes,
 * always ending in "/" so callers can append a relative path. null for anything else —
 * it never returns a partial normalization, so an import cannot smuggle a non-http "base".
 */
export function sanitizePresetBase(value) {
	if (typeof value !== "string") return null;
	const raw = value.trim();
	if (raw === "" || raw.length > MAX_PRESET_BASE_CHARS) return null;
	if (/[\s"'\\]/.test(raw)) return null;
	let url;
	try {
		url = new URL(raw);
	} catch {
		return null;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	if (url.hostname === "") return null;
	return raw.endsWith("/") ? raw : `${raw}/`;
}

/**
 * R3-F1 (0.8.6 security review t12, fix t13): keys that MAY be stored and exported but may NOT
 * arrive through an import package. `presetSkillBaseUrl` decides where the plugin goes on the
 * network — an export file is data a user downloads or receives, so a package that repoints this
 * would silently move every later preset fetch to someone else's server, and the panel never
 * showed that key (so the tampering was invisible). The key STAYS in FLAT_STORE_KEYS on purpose:
 * the panel still edits it through parsePatch, the export still carries the machine's own value
 * (so the refusal below has something to name instead of a key that seems to have vanished), and
 * a package carrying it imports everything else normally with this one row reported as `ignored`.
 *
 * The list lives HERE, next to the key it names, because the route module is forbidden from
 * hand-copying setting-key names (tests/verify-settings-export-import.mjs §0 pins that) — the
 * route asks "may this key be imported?" and this file answers.
 */
export const NON_IMPORTABLE_SETTING_KEYS = Object.freeze([PRESET_BASE_KEY]);

/** A Chinese refusal reason when the import route meets one of those keys, else null. */
export function nonImportableSettingReason(key) {
	if (typeof key !== "string") return null;
	if (!NON_IMPORTABLE_SETTING_KEYS.includes(key)) return null;
	return `这个键决定插件往哪里联网（预设技能源），导出包不能替它做主：请在面板里设置，或用环境变量 ${PRESET_BASE_ENV}`;
}

/**
 * Every top-level stored settings key the store understands, in one place (需求③: the export
 * and the import package both read THIS list, so a new key added to a table above is carried
 * by the export/import mechanism the moment it lands — nothing hand-copies a whitelist).
 * The entry-level zh map is nested and handled apart by applyPatch, so it is not in this list.
 */
const FLAT_STORE_KEYS = [
	"baseUrl",
	"progressPosition",
	"galleryPosition",
	PRESET_BASE_KEY,
	"saveCopies",
	// 1.0.3 需求⑥: 「允许大模型读取生成图片」也是普通布尔存值 ⇒ 导出/导入自动带上
	"allowReadImages",
	...SIZE_KEYS.map((spec) => spec.key),
	...MODE_KEYS.map((spec) => spec.key),
	...COUNT_KEYS.map((spec) => spec.key),
	...VIDEO_KEYS.map((spec) => spec.key),
	// 0.9.9 需求②: upscaleMp 也是普通存值 ⇒ 导出/导入包自动带上，不另写白名单
	...UPSCALE_KEYS.map((spec) => spec.key),
	// 1.0.3 需求②: inpaintMp 同样是普通存值 ⇒ 导出/导入自动带上，不另写白名单
	...INPAINT_KEYS.map((spec) => spec.key),
	...LIMIT_KEYS.map((spec) => spec.key),
	// 0.9.5 #20: 两档时间窗（分钟）也是普通存值 ⇒ 导出/导入自动跟着带上，不另写白名单
	...TIMEOUT_KEYS.map((spec) => spec.key),
	// 0.9.5 #20：老的毫秒覆盖现在也存盘（面板/API 写的路），跟着同一套导出/导入走
	TIMEOUT_OVERRIDE_KEY,
	...PASSTHROUGH_KEYS.map((spec) => spec.key),
];

/** The stored-key whitelist: flat keys plus the nested zh map (used by the import route). */
export function knownStoredSettingKeys() {
	return [...FLAT_STORE_KEYS, ZH_MAP_KEY];
}

/**
 * 条目级透传 (user decision 2026-11-18: pure entry-level granularity): one map key holding
 * `{ "<workflow entry name>": true|false }`. 0.8.1 需求 2.2 之后这张表是【权威层】：整表存在时，
 * 没有行就是关，不再回退 kind 布尔。旧的 per-kind 布尔只在整表缺失/形状不可信时兜底
 * （lib/workflow-migrate.js 会把老文件的布尔换算成条目行写回，见 entryPassthroughFlag 的说明），
 * 所以没有任何条目级表的老 settings.json 不需要一次写入也保持原行为。
 */
export const ZH_MAP_KEY = "passthroughZh";

/** Accept only a plain object of non-empty-name → boolean; everything else → null (invalid). */
export function sanitizeZhMap(value) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
	const out = {};
	for (const [name, flag] of Object.entries(value)) {
		if (name === "" || typeof flag !== "boolean") return null;
		out[name] = flag;
	}
	return out;
}

/**
 * Effective zh-passthrough flag for one workflow entry. 0.8.1 需求 2.2 改的就是这里的口径：
 *
 *   passthroughZh 整表存在（且形状可信）⇒ 这张表就是权威，条目没有布尔行就是 OFF。
 *   整表缺失 / 形状不可信（sanitizeZhMap 判 null）⇒ 才回退 legacy 的 <kind>PassthroughZh 布尔。
 *
 * 旧口径是「条目行 → 缺行就回退 kind 布尔」，于是真机 settings.json 里那两枚
 * imagePassthroughZh:true / editPassthroughZh:true 会把【没有行】的条目一并抬成 on：面板里
 * image_minimax_h3_image_t2i、image_minimax_h3_image_edit 从没被勾过（passthroughZh 只有
 * krea2-t2i / qwen2.1 / qwen2.1-edit / qwen21-edit4slot 四行 true），模型端却收到 6 行
 * PASSTHROUGH，把用户中文原样透传。面板（client/index.js 读 effective.passthroughZh 整表，没有行＝
 * 未勾选）与后端的这条口径不一致就是那个 bug 的根因，现在两侧同一个判据。
 *
 * 为什么缺行不再回退是安全的：lib/workflow-migrate.js 的 seedZhMapFromLegacy 在整表为空时把 legacy
 * 布尔换算成条目行写回（只跑一次），老文件因此在启动时就变成「有表、行齐」；剩下真正没有表的文件
 * （用户手写的、迁移失败告警的）继续走 kind 布尔，行为逐字节不变。整表存在但为空 {} 也算有表：
 * 那是面板清空后的形状，面板此时把所有条目渲染成未勾选，后端必须同样关，否则又是一个两侧不一致。
 *
 * 纯函数，跑在 readStored() 的产物上，routes / prompt 段 / 回执三处解析结果一致。
 * （tests/verify-rebuilt-taskc-index.mjs 钉着最后一行的 `[${kind}PassthroughZh`] === true` 源码形状，
 * 回退层的表达式不要改名或改写。）
 */
export function entryPassthroughFlag(stored, name, kind) {
	const map = sanitizeZhMap(stored?.[ZH_MAP_KEY]);
	if (map !== null) return map[name] === true;
	return stored?.[`${kind}PassthroughZh`] === true;
}

/** Accept only a real boolean; anything else → the key's default. */
function clampPassthrough(spec, value) {
	return typeof value === "boolean" ? value : spec.fallback;
}

/** Rejected request body — the route turns this into a 400 JSON error. */
export class SettingsValidationError extends Error {}

/* ------------------------------------------------------------------ */
/* 条目级 尺寸/抽卡 override（T4，0.6.0 需求⑦）                          */
/* ------------------------------------------------------------------ */

/**
 * 需求⑦: beside the global per-kind megapixel / draw-count keys above, one store entry
 * (one API) may carry its OWN pair, stored on the entry record under `settings` as
 * { perWorkflow: true, mp?: number, count?: number }.
 *
 * Absent (or null) means "follow the global keys" — the state every entry is created in
 * and the state a 0.5.0 store keeps untouched, so an entry without the key behaves
 * byte-for-byte as before. The panel checkbox 「为该工作流单独设置」 is what flips
 * perWorkflow to true; the mp / count controls only activate behind it.
 *
 * There are TWO mp windows on purpose, and each one is still a single source of truth
 * (0.7.1 需求④, docs/0.7.1-decisions.md D1). The global keys use MP_MIN / MP_MAX = 0.5–4:
 * that number is what EVERY call of the kind defaults to when nothing names a size, so a
 * huge value there costs GPU on every run and stays deliberately modest. A per-entry mp
 * is a named, per-workflow decision — the thing it can drive is a ResolutionSelector node,
 * and that node's own hard ceiling is NODE_MP_MAX = 16 (lib/pixels.js), so the entry
 * window is [MP_MIN, NODE_MP_MAX] = [0.5, 16]: no wider than the node it feeds, no lower
 * than the global floor. count keeps its one shared window (COUNT_MIN / COUNT_MAX) — it
 * was never a megapixel figure. `multiple` is NOT per-entry — the alignment step
 * stays a global choice, exactly as in 0.5.0.
 *
 * Kind rules are per FIELD, and each field has exactly one kind gate next to its validator:
 *   - tts has no pixel size and its own draw path (the 勾选卡 matrix plus ttsCount), so
 *     ANY settings object on a tts entry is refused, { perWorkflow: false } included.
 *   - video takes mp (its global counterpart is videoMp) and may store count, but the
 *     runtime always renders one take, so an entry count on a video entry is stored and
 *     then ignored — never silently rewritten by the store.
 *   - image / edit take both.
 *   - outpaint takes count but NOT mp (kindTakesEntryMp): its output size comes from the base image
 *     plus the expansion the graph itself performs, so there is no megapixel figure for that kind —
 *     not at entry level and not globally either (the panel has no outpaint mp slider).
 *
 * What happens to an mp that an outpaint entry already stores (0.6.0 shipped the control before this
 * gate existed, so real index.json rows carry one): the store keeps it VERBATIM — normalizeEntrySettings
 * neither rejects nor strips it, so settingsRaw stays a faithful read-back and an existing entry never
 * starts answering 400 on a later re-save — while every reader that answers "what will this run act on"
 * reports it as not applicable: effectiveEntrySettings returns mp = null and neither the model catalogue
 * nor comfy_inspect prints `mp=` for that entry. Chosen deliberately over a 400 refusal: the panel
 * today still sends the key for outpaint, refusing it would break saves that work right now, and
 * silently deleting a number the user typed is exactly what this file's no-clamping rule refuses to do.
 *
 * Invalid values are refused with the offending value named, never clamped: the global
 * keys clamp because they arrive from a profile file nobody validates, while entry
 * settings arrive from the panel form — silently turning 3 into 2 would hide a number
 * the user typed and can then not find again.
 */

/** The entry-record key holding the per-entry overrides. */
export const ENTRY_SETTINGS_KEY = "settings";

/** One video take is minutes of GPU: the draw count of that kind is pinned at 1. */
export const VIDEO_DRAW_COUNT = 1;

/** True when this kind can carry per-entry overrides at all (tts cannot). */
export function kindAcceptsEntrySettings(kind) {
	/* 0.9.9 需求②: upscale entries DO carry a per-entry override — one workflow may be pinned to 4K
	   while another is pinned to 2K on purpose — but only the mp half of it (kindTakesEntryCount below). */
	/* 1.0.3 需求②: inpaint entries carry a per-entry mp too (the sampling budget of the masked repaint),
	   but only the mp half — like upscale/video there is no draw count to pin (kindTakesEntryCount). */
	return kind === "image" || kind === "edit" || kind === "outpaint" || kind === "video" || kind === "upscale" || kind === "inpaint";
}

/** True when this kind's per-entry count has any runtime meaning (video renders one take). */
export function kindTakesEntryCount(kind) {
	return kind === "image" || kind === "edit" || kind === "outpaint";
	/* 0.9.9 需求②: `upscale` is deliberately NOT added. 高清修复 has no draw-count concept at all in the
	   product (0.9.9 需求②: 「该分类不设抽数选项」): comfy_upscale exposes no `count`, the panel tab renders
	   no count row, and a run is always ONE picture (lib/runtime.js UPSCALE_DRAW_COUNT). Leaving the kind
	   out of this gate is what makes effectiveEntrySettings answer count=null for it, which in turn is what
	   keeps the catalogue line free of a ` [count=…]` fragment. normalizeEntrySettings refuses a stored
	   `count` on such an entry outright. */
}

/**
 * True when this kind's per-entry megapixels have any runtime meaning.
 *
 * R2 C3-B (t16): outpaint is NOT in that set. lib/pixels.js resolveSizeDefaults returns null for
 * outpaint (its output size comes from the base image plus the expansion the graph does, never from
 * a megapixel figure), and the two places that consume an effective mp — RUN_PREPARE_STEPS'
 * selector-inject and size-defaults (lib/runtime.js) — both exclude the outpaint kind, so an
 * outpaint entry's stored mp was a dead number that the panel still rendered and the catalogue still
 * advertised as ` [mp=…]`. That is the drift this gate closes: the server now says "not applicable"
 * as a first-class fact (effective mp = null, no `mp=` fragment) and the client hides the control.
 *
 * video STAYS in the set even when a particular graph has no ResolutionSelector: the kind can carry
 * one, and its global counterpart (videoMp) is a real control, so "this graph happens to lack a
 * selector" must not turn the kind's mp off globally.
 *
 * This predicate is the ONE kind gate for mp applicability — the entry tier (entrySizeCountOverride)
 * and the global tier (effectiveEntrySettings' spec lookup) both ask it, and the model-facing
 * fragment in index.js asks it, so no surface can re-advertise a number the run ignores.
 */
export function kindTakesEntryMp(kind) {
	/* 0.9.9 需求②: upscale's mp is a real figure with a real effect — it IS the target the picture is
	   rebuilt at — so both tiers (global upscaleMp and a per-entry override) answer it. Note it is a
	   DIFFERENT window from the three kinds above (UPSCALE_KEYS, 3.6864–16.777): the kind gate says
	   "this kind has an mp", the spec table says which ruler that mp is measured on. */
	/* 1.0.3 需求② 反转（0.9.6 R2 C3-B 曾把 inpaint 排除在外）: inpaint 的 mp 现在有真实落点 ——
	   lib/runtime.js 的 inpaint-chain-scale 步把它换算成链里缩放节点的输入（Goohai 最大采样长边 /
	   LayerStyle scale_to_length）。落点只在【带插件蒙版处理链标签】的条目上：没有那条链的图没有缩放节点
	   可写，那一步会诚实说明并不动图。kind 门说「这一类有 mp」，链标签决定这一发到底写不写得进去。 */
	return kind === "image" || kind === "edit" || kind === "video" || kind === "upscale" || kind === "inpaint";
}

/** The global mp key of this kind, or null when the kind has no pixel size. */
function globalMpSpec(kind) {
	if (kind === "video") return VIDEO_KEYS[1]; // videoMp
	if (kind === "edit") return SIZE_KEYS[2]; // editMp
	if (kind === "image" || kind === "outpaint") return SIZE_KEYS[0]; // imageMp
	if (kind === "upscale") return UPSCALE_KEYS[0]; // 0.9.9 需求②: upscaleMp — its own window, never imageMp
	if (kind === "inpaint") return INPAINT_KEYS[0]; // 1.0.3 需求②: inpaintMp — 0.5–4 band, its own key, never imageMp
	return null;
}

/** The global draw-count key of this kind, or null when the kind is not count-driven. */
function globalCountSpec(kind) {
	if (kind === "image") return COUNT_KEYS[0];
	if (kind === "edit") return COUNT_KEYS[1];
	if (kind === "outpaint") return COUNT_KEYS[2];
	if (kind === "tts") return COUNT_KEYS[3];
	return null;
}

/**
 * Strict validation of one entry `settings` value: null / undefined → null (follow the
 * global keys), otherwise a normalized { perWorkflow, mp?, count? }. Every rejection
 * names the field and echoes the received value, so a 400 is actionable.
 */
export function normalizeEntrySettings(settings, kind) {
	if (settings === undefined || settings === null) return null;
	if (typeof settings !== "object" || Array.isArray(settings)) {
		throw new SettingsValidationError(`${ENTRY_SETTINGS_KEY} 必须是形如 {"perWorkflow":true,"mp":2,"count":3} 的对象，传 null 可清除（跟随全局设置）`);
	}
	if (kind === "tts") {
		throw new SettingsValidationError(`tts 条目不支持条目级百万像素/重抽数设置（语音合成没有像素尺寸，抽卡数走 ttsCount 与勾选卡），请把该条目的 settings 去掉（传 null）`);
	}
	if (!kindAcceptsEntrySettings(kind)) {
		throw new SettingsValidationError(`kind ${JSON.stringify(kind)} 不支持条目级设置（可用 kind：image / edit / outpaint / video / upscale / inpaint）`);
	}
	/* 0.9.9 需求②: the accepts-gate above now also lets `upscale` through, and this is where that kind's
	   other half is refused — a 高清修复 entry may pin its TARGET (mp) but has no draw count to pin. The
	   rejection is explicit instead of silently dropping the key, so a hand-written export/package that
	   carries a count on an upscale entry says why it was not honoured. */
	if (kind === "upscale" && settings.count !== undefined && settings.count !== null) {
		throw new SettingsValidationError(`kind "upscale"（高清放大）不设抽数：该分类没有 count 这一项（一次运行恒出 1 张），请去掉 ${ENTRY_SETTINGS_KEY}.count，只保留 ${ENTRY_SETTINGS_KEY}.mp（目标分辨率面积）`);
	}
	/* 1.0.3 需求②: inpaint 与 upscale 同一形状 —— 可以钉自己的采样百万像素（mp），但没有抽数可钉
	   （局部重绘一次提交恒出 1 张，lib/runtime.js INPAINT_DRAW_COUNT）。显式拒绝而不是静默丢键，
	   手写的导出/包带 count 时能看清为什么没被采纳。 */
	if (kind === "inpaint" && settings.count !== undefined && settings.count !== null) {
		throw new SettingsValidationError(`kind "inpaint"（局部重绘）不设抽数：该分类没有 count 这一项（一次运行恒出 1 张），请去掉 ${ENTRY_SETTINGS_KEY}.count，只保留 ${ENTRY_SETTINGS_KEY}.mp（采样百万像素，只对带蒙版处理链标签的条目生效）`);
	}
	if (!Object.hasOwn(settings, "perWorkflow") || typeof settings.perWorkflow !== "boolean") {
		throw new SettingsValidationError(`${ENTRY_SETTINGS_KEY}.perWorkflow 必须是 true 或 false（true = 为该工作流单独设置）`);
	}
	const out = { perWorkflow: settings.perWorkflow };
	for (const key of ["mp", "count"]) {
		const value = settings[key];
		if (value === undefined || value === null) continue;
		if (out.perWorkflow !== true) {
			throw new SettingsValidationError(`${ENTRY_SETTINGS_KEY}.${key} 只有在 perWorkflow:true 时才能携带（没有勾选「为该工作流单独设置」就跟随全局设置）`);
		}
		if (typeof value !== "number" || !Number.isFinite(value)) {
			throw new SettingsValidationError(`${ENTRY_SETTINGS_KEY}.${key} 必须是数值（收到 ${JSON.stringify(value)}）`);
		}
		if (key === "mp") {
			/* Two rulers, on purpose (see the note above the kind gates): the entry tier is bounded by
			   the ResolutionSelector node it can drive (NODE_MP_MAX = 16), not by the global default
			   window (MP_MAX = 4). The floor is shared, so an entry can never go below the global min. */
			/* 0.9.9 需求② adds a THIRD ruler for one kind, still inside this one place: an upscale entry's
			   mp is the finished picture's TARGET AREA, so its floor is 2K (3.6864) — below that the entry
			   would ask for a picture smaller than the feature's own premise — and its ceiling is the node
			   family's own hard top (16.777 MP plugin = 16.0 node-MP at 1024²). */
			const floor = kind === "upscale" ? UPSCALE_MIN_MP : MP_MIN;
			const ceiling = kind === "upscale" ? UPSCALE_MAX_MP : NODE_MP_MAX;
			if (value < floor || value > ceiling) {
				throw new SettingsValidationError(
					kind === "upscale"
						? `${ENTRY_SETTINGS_KEY}.mp 对高清放大这一类是【放大完成后的目标面积】，必须是 ${UPSCALE_MIN_MP}–${UPSCALE_MAX_MP} 之间的数值（2K=3.6864 是下限、4K=8.2944 是默认、上限 16.777 相当于 4096×4096；收到 ${value}）`
						: `${ENTRY_SETTINGS_KEY}.mp 必须是 ${floor}–${ceiling} 之间的数值（收到 ${value}）`,
				);
			}
			out.mp = value;
			continue;
		}
		if (!Number.isInteger(value)) {
			throw new SettingsValidationError(`${ENTRY_SETTINGS_KEY}.count 必须是整数（收到 ${value}）`);
		}
		if (value < COUNT_MIN || value > COUNT_MAX) {
			throw new SettingsValidationError(`${ENTRY_SETTINGS_KEY}.count 必须是 ${COUNT_MIN}–${COUNT_MAX} 之间的整数（收到 ${value}）`);
		}
		out.count = value;
	}
	return out;
}

/**
 * Lenient read used by the store's list()/get() path: a hand-edited or legacy-invalid
 * value is dropped (and warned) rather than thrown, because one bad entry row must not
 * take the whole catalogue down the way settings.json's own loader already refuses to.
 */
export function sanitizeEntrySettings(settings, kind, log = null) {
	let value;
	try {
		value = normalizeEntrySettings(settings, kind);
	} catch (error) {
		if (settings !== undefined && settings !== null && typeof log?.warn === "function") {
			log.warn(`[comfyui] entry settings for kind ${JSON.stringify(kind)} ignored: ${error instanceof Error ? error.message : error}`);
		}
		return null;
	}
	return value;
}

/** True when this entry's own overrides are in play for this kind (the checkbox state). */
export function entrySettingsActive(settings, kind) {
	if (!kindAcceptsEntrySettings(kind)) return false;
	return settings !== null && typeof settings === "object" && !Array.isArray(settings) && settings.perWorkflow === true;
}

/**
 * The entry tier's own numbers for this kind; null where the entry pins nothing. Each field asks its
 * OWN kind gate — an outpaint entry that stored only an mp pins nothing, because that kind has no
 * megapixel figure to honour (kindTakesEntryMp), exactly like an entry that opted in without typing
 * any number: the global tier answers it and `source` stays "global".
 */
export function entrySizeCountOverride(settings, kind) {
	if (!entrySettingsActive(settings, kind)) return { mp: null, count: null };
	return {
		mp: kindTakesEntryMp(kind) && typeof settings.mp === "number" && Number.isFinite(settings.mp) ? settings.mp : null,
		count: kindTakesEntryCount(kind) && typeof settings.count === "number" && Number.isFinite(settings.count) ? settings.count : null,
	};
}

/**
 * The ONE resolver of an entry's effective mp / draw count — the panel row, comfy_inspect,
 * the model catalogue and the run pipeline all answer from here, so the four surfaces can
 * never disagree about what a "2 MP, 3 draws" entry means.
 *
 * Precedence per field: entry override (only when perWorkflow is on and the kind takes
 * that field) → settings.json override → profile config value → documented key fallback.
 * video's count is always VIDEO_DRAW_COUNT (one take), and tts has no mp at all. outpaint has no mp
 * either (kindTakesEntryMp) — its size comes from the base image plus the graph's own expansion — so
 * its effective mp is null even though the entry may store one: that null is the answer a client hides
 * its control behind, while settingsRaw still reports whatever the entry carries, per-field, verbatim.
 *
 * `settingsStore` may be null for a caller that has no settings.json in reach (a bare
 * storeRow in a test, a store-only inspect): then the global tier is decided from
 * `config` and the key fallback, which is what the plugin already does for a run with no
 * stored override. `source` says which tier won: "entry" when the entry actually pins at
 * least one applicable field, "global" otherwise — the raw entry value rides next to it as
 * `settingsRaw`, so a consumer that needs the per-field state has it without re-deriving.
 */
export function effectiveEntrySettings(settingsStore, config, entry) {
	const kind = typeof entry?.kind === "string" ? entry.kind : "";
	const cfg = config ?? {};
	const override = entrySizeCountOverride(entry?.settings ?? null, kind);
	/* the global mp tier is behind the SAME kind gate as the entry tier: a kind with no megapixel
	   figure has no global mp to fall back to either, so its answer is null instead of some other
	   kind's key (globalMpSpec still maps outpaint → imageMp, but nothing asks it for that kind). */
	const mpSpec = kindTakesEntryMp(kind) ? globalMpSpec(kind) : null;
	const countSpec = globalCountSpec(kind);
	let mp = null;
	if (mpSpec !== null) {
		mp = settingsStore
			? settingsStore[`resolve${mpSpec.key.charAt(0).toUpperCase()}${mpSpec.key.slice(1)}`](cfg[mpSpec.key])
			: clampSize(mpSpec, cfg[mpSpec.key]);
	}
	if (override.mp !== null) mp = override.mp;
	let count;
	if (kind === "video") {
		// one render is minutes of GPU and the two-pass hand-off keys off a single clip
		count = VIDEO_DRAW_COUNT;
	} else if (countSpec !== null) {
		count = settingsStore
			? settingsStore[`resolve${countSpec.key.charAt(0).toUpperCase()}${countSpec.key.slice(1)}`](cfg[countSpec.key])
			: clampCount(countSpec, cfg[countSpec.key]);
	} else {
		count = null;
	}
	if (override.count !== null) count = override.count;
	const pinned = override.mp !== null || override.count !== null;
	return { mp, count, source: pinned ? "entry" : "global" };
}

/**
 * @param {string} bundleDir absolute directory holding settings.json
 * @param {{ log?: { warn: (...args: any[]) => void } }} [options]
 * @returns {{
 *   filePath: string,
 *   readStored: () => Record<string, any>,
 *   applyPatch: (patch: Record<string, any>) => Record<string, any>,
 *   parsePatch: (raw: string) => Record<string, any>,
 *   view: (config: any) => { stored: Record<string, any>, effective: { baseUrl: string, progressPosition: string, galleryPosition: string, imageMp: number, imageMultiple: number, editMp: number, editMultiple: number, imageSizeMode: string, editSizeMode: string, imageCount: number, editCount: number, outpaintCount: number, ttsCount: number, videoDuration: number, videoMp: number, videoMultiple: number, upscaleMp: number, comfyMaxSteps: number | null, comfyMaxCfg: number | null, comfyMaxDuration: number | null, imagePassthroughZh: boolean, editPassthroughZh: boolean, outpaintPassthroughZh: boolean, ttsPassthroughZh: boolean, videoPassthroughZh: boolean }, source: string },
 *   resolveBaseUrl: (configBaseUrl?: string) => string,
 *   resolveProgressPosition: (configPosition?: string) => string,
 *   resolveGalleryPosition: () => string,
 *   resolveImageMp: (configMp?: number) => number,
 *   resolveImageMultiple: (configMultiple?: number) => number,
 *   resolveEditMp: (configMp?: number) => number,
 *   resolveEditMultiple: (configMultiple?: number) => number,
 *   resolveImageMode: (configMode?: string) => string,
 *   resolveEditMode: (configMode?: string) => string,
 *   resolveImageCount: (configCount?: number) => number,
 *   resolveEditCount: (configCount?: number) => number,
 *   resolveOutpaintCount: (configCount?: number) => number,
 *   resolveTtsCount: (configCount?: number) => number,
 *   resolveVideoDuration: (configDuration?: number) => number,
 *   resolveVideoMp: (configMp?: number) => number,
 *   resolveVideoMultiple: (configMultiple?: number) => number,
 *   resolveUpscaleMp: (configMp?: number) => number,
 *   resolveComfyMaxSteps: (configValue?: number) => number | null,
 *   resolveComfyMaxCfg: (configValue?: number) => number | null,
 *   resolveComfyMaxDuration: (configValue?: number) => number | null,
 *   resolvePassthroughZh: () => Record<string, boolean>,
 * }}
 */
export function createSettingsStore(bundleDir, options = {}) {
	const log = options.log ?? console;
	const filePath = join(bundleDir, "settings.json");

	/** Stored overrides, always a plain object; unreadable file → {}. */
	function readStored() {
		if (!existsSync(filePath)) return {};
		let raw;
		try {
			raw = readFileSync(filePath, "utf8");
		} catch (error) {
			log.warn(`[comfyui] cannot read ${filePath}: ${error instanceof Error ? error.message : error}`);
			return {};
		}
		if (raw.trim() === "") return {};
		let parsed;
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			log.warn(`[comfyui] settings.json is not valid JSON, treating it as empty: ${error instanceof Error ? error.message : error}`);
			return {};
		}
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			log.warn(`[comfyui] settings.json must hold a JSON object, treating it as empty`);
			return {};
		}
		const stored = {};
		if (typeof parsed.baseUrl === "string" && parsed.baseUrl !== "") stored.baseUrl = parsed.baseUrl;
		if (POSITIONS.includes(parsed.progressPosition)) stored.progressPosition = parsed.progressPosition;
		/* v1.0.1 需求⑤: 这把键【仍照原样读进来】—— 老 settings.json 里那个 "strip" 是用户数据，插件不删、
		   不改写、导出导入也照样带着；它只是不再参与任何答案（resolveGalleryPosition 固定回 dialog）。
		   非法值仍旧照旧丢弃，这一点没变。 */
		if (GALLERY_POSITIONS.includes(parsed.galleryPosition)) stored.galleryPosition = parsed.galleryPosition;
		for (const spec of SIZE_KEYS) {
			if (validSize(spec, parsed[spec.key])) stored[spec.key] = parsed[spec.key];
		}
		for (const spec of MODE_KEYS) {
			if (validMode(spec, parsed[spec.key])) stored[spec.key] = parsed[spec.key];
		}
		for (const spec of COUNT_KEYS) {
			if (validSize(spec, parsed[spec.key])) stored[spec.key] = parsed[spec.key];
		}
		for (const spec of VIDEO_KEYS) {
			if (validSize(spec, parsed[spec.key])) stored[spec.key] = parsed[spec.key];
		}
		/* 0.9.9 需求②: same lenient read path — a hand-edited upscaleMp outside the 2K–16.777 window is
		   dropped, never clamped, so a stored junk value cannot silently decide a 高清修复 target. */
		for (const spec of UPSCALE_KEYS) {
			if (validSize(spec, parsed[spec.key])) stored[spec.key] = parsed[spec.key];
		}
		/* 1.0.3 需求②: same lenient read path — a hand-edited inpaintMp outside the 0.5–4 window is
		   dropped, never clamped, so a stored junk value cannot silently decide a 局部重绘 sampling budget. */
		for (const spec of INPAINT_KEYS) {
			if (validSize(spec, parsed[spec.key])) stored[spec.key] = parsed[spec.key];
		}
		for (const spec of LIMIT_KEYS) {
			if (validLimit(spec, parsed[spec.key])) stored[spec.key] = parsed[spec.key];
		}
		for (const spec of TIMEOUT_KEYS) {
			// 0.9.5 #20: 脏值（非整数/越界）跟其它数值键一样丢掉，不带着坏值往下走
			if (validTimeout(spec, parsed[spec.key])) stored[spec.key] = parsed[spec.key];
		}
		/* 0.9.5 #20：老的毫秒覆盖照同一口径收（脏值丢掉）。存进来才算「用户显式要过老参数」，
		   盘上没有这一键时，profile 里的 Config.timeoutMs 才轮得到（见 resolveTimeoutMsOverride）。 */
		if (validTimeoutOverride(parsed[TIMEOUT_OVERRIDE_KEY])) stored[TIMEOUT_OVERRIDE_KEY] = parsed[TIMEOUT_OVERRIDE_KEY];
		for (const spec of PASSTHROUGH_KEYS) {
			// only `true` is worth storing; false is the default and stays absent
			if (parsed[spec.key] === true) stored[spec.key] = true;
		}
		// 0.8.5 BUG2 「ComfyUI 保存副本」: an explicit false IS stored — unlike the zh flags
		// the default state is a real user choice (temp mode), not the absence of one.
		if (parsed.saveCopies === true || parsed.saveCopies === false) stored.saveCopies = parsed.saveCopies;
		// 1.0.3 需求⑥ 「允许大模型读取生成图片」: 显式 false 也存 —— 默认 true，关闭是用户的真实选择。
		if (parsed.allowReadImages === true || parsed.allowReadImages === false) stored.allowReadImages = parsed.allowReadImages;
		// 0.8.6 需求③/④: the preset-skill base override, kept only when it normalizes — a dirty
		// value is dropped like every other dirty stored value instead of reaching the fetcher.
		if (parsed[PRESET_BASE_KEY] !== undefined) {
			const base = sanitizePresetBase(parsed[PRESET_BASE_KEY]);
			if (base !== null) stored[PRESET_BASE_KEY] = base;
		}
		// entry-level zh map: kept verbatim once sanitized (false rows ARE meaningful — they pin
		// an entry OFF while its legacy kind flag is still on)
		const zhMap = sanitizeZhMap(parsed[ZH_MAP_KEY]);
		if (zhMap !== null) stored[ZH_MAP_KEY] = zhMap;
		return stored;
	}

	function writeStored(stored) {
		try {
			writeFileSync(filePath, `${JSON.stringify(stored, null, 2)}\n`, "utf8");
		} catch (error) {
			throw new Error(`cannot write ${filePath}: ${error instanceof Error ? error.message : error}`);
		}
	}

	/** Validate a decoded JSON body into a patch; throws SettingsValidationError. */
	function parsePatch(body) {
		if (body === null || typeof body !== "object" || Array.isArray(body)) {
			throw new SettingsValidationError("body must be a JSON object like {\"progressPosition\":\"sidebar\"}");
		}
		const patch = {};
		if (body.baseUrl !== undefined) {
			if (typeof body.baseUrl !== "string") throw new SettingsValidationError("baseUrl must be a string (\"\" clears the override)");
			patch.baseUrl = body.baseUrl;
		}
		if (body.progressPosition !== undefined) {
			if (!POSITIONS.includes(body.progressPosition)) {
				throw new SettingsValidationError(`progressPosition must be one of ${POSITIONS.join(" | ")}`);
			}
			patch.progressPosition = body.progressPosition;
		}
		if (body.galleryPosition !== undefined) {
			// v1.0.1 需求⑤: 这条校验与收值【原样保留】。1.0.1 的面板已经不再发这个键，但旧宿主/旧 web bundle
			// 还会 POST 它 —— 在这里回 400 会让对方那一整次保存失败（parsePatch 一次校验全部键），那是把用户的
			// 其它设置一起弄坏。所以：照旧收、照旧落盘（null 仍清键、非法值仍 400），只是这个值不再参与答案，
			// effective 与 resolveGalleryPosition 恒回 GALLERY_POSITION_FIXED。
			if (body.galleryPosition === null) {
				patch.galleryPosition = null;
			} else if (!GALLERY_POSITIONS.includes(body.galleryPosition)) {
				throw new SettingsValidationError(`galleryPosition must be one of ${GALLERY_POSITIONS.join(" | ")}`);
			} else {
				patch.galleryPosition = body.galleryPosition;
			}
		}
		for (const spec of SIZE_KEYS) {
			const value = body[spec.key];
			if (value === undefined) continue;
			// numeric keys clear with null (baseUrl keeps its "" semantics)
			if (value === null) {
				patch[spec.key] = null;
				continue;
			}
			if (!validSize(spec, value)) {
				throw new SettingsValidationError(
					spec.integer
						? `${spec.label}必须是 ${spec.min}–${spec.max} 之间的整数，传 null 可清除覆盖`
						: `${spec.label}必须是 ${spec.min}–${spec.max} 之间的数值，传 null 可清除覆盖`,
				);
			}
			patch[spec.key] = value;
		}
		for (const spec of MODE_KEYS) {
			const value = body[spec.key];
			if (value === undefined) continue;
			// same null-clears-the-override semantics as the numeric size keys
			if (value === null) {
				patch[spec.key] = null;
				continue;
			}
			if (!validMode(spec, value)) {
				throw new SettingsValidationError(`${spec.label}只能是 ${spec.values.join(" 或 ")}，传 null 可清除覆盖`);
			}
			patch[spec.key] = value;
		}
		for (const spec of COUNT_KEYS) {
			const value = body[spec.key];
			if (value === undefined) continue;
			// draw counts clear with null, like every other numeric override
			if (value === null) {
				patch[spec.key] = null;
				continue;
			}
			if (!validSize(spec, value)) {
				throw new SettingsValidationError(`${spec.label}必须是 ${spec.min}–${spec.max} 之间的整数，传 null 可清除覆盖`);
			}
			patch[spec.key] = value;
		}
		for (const spec of VIDEO_KEYS) {
			const value = body[spec.key];
			if (value === undefined) continue;
			// video defaults clear with null, like the size and count keys
			if (value === null) {
				patch[spec.key] = null;
				continue;
			}
			if (!validSize(spec, value)) {
				throw new SettingsValidationError(
					spec.integer
						? `${spec.label}必须是 ${spec.min}–${spec.max} 之间的整数，传 null 可清除覆盖`
						: `${spec.label}必须是 ${spec.min}–${spec.max} 之间的数值，传 null 可清除覆盖`,
				);
			}
			patch[spec.key] = value;
		}
		/* 0.9.9 需求②: upscaleMp rides the same patch semantics (null clears the override → back to the 4K
		   default), but its rejection has to say what the number MEANS: an out-of-window upscaleMp is the
		   one settings field where the user is thinking in resolution names, not in MP. */
		for (const spec of UPSCALE_KEYS) {
			const value = body[spec.key];
			if (value === undefined) continue;
			if (value === null) {
				patch[spec.key] = null;
				continue;
			}
			if (!validSize(spec, value)) {
				throw new SettingsValidationError(`${spec.label}必须是 ${spec.min}–${spec.max} 之间的数值（这是放大完成后的目标面积：2K=3.6864 是下限、4K=8.2944 是缺省、16.777 约等于 4096×4096 是上限），传 null 可清除覆盖回到缺省 4K`);
			}
			patch[spec.key] = value;
		}
		/* 1.0.3 需求②: inpaintMp rides the same patch semantics (null clears the override → back to the
		   1 MP default). Its window is the ordinary 0.5–4 megapixel band (the sampling area of the masked
		   repaint), and it only lands on entries carrying the plugin's mask-processing chain tag. */
		for (const spec of INPAINT_KEYS) {
			const value = body[spec.key];
			if (value === undefined) continue;
			if (value === null) {
				patch[spec.key] = null;
				continue;
			}
			if (!validSize(spec, value)) {
				throw new SettingsValidationError(`${spec.label}必须是 ${spec.min}–${spec.max} 之间的数值（这是局部重绘的采样面积，只对带蒙版处理链标签的条目生效），传 null 可清除覆盖回到缺省 1`);
			}
			patch[spec.key] = value;
		}
		for (const spec of LIMIT_KEYS) {
			const value = body[spec.key];
			if (value === undefined) continue;
			// a cap clears with null — clearing means the ceiling is off again
			if (value === null) {
				patch[spec.key] = null;
				continue;
			}
			if (!validLimit(spec, value)) {
				throw new SettingsValidationError(
					spec.integer
						? `${spec.label}必须是正整数（上限本身），传 null 关闭上限`
						: `${spec.label}必须是正数值（上限本身），传 null 关闭上限`,
				);
			}
			patch[spec.key] = value;
		}
		for (const spec of TIMEOUT_KEYS) {
			const value = body[spec.key];
			if (value === undefined) continue;
			// null 清除覆盖 ⇒ 回到该档的默认分钟数（15 / 45），跟其它数值键同一条语义
			if (value === null) {
				patch[spec.key] = null;
				continue;
			}
			if (!validTimeout(spec, value)) {
				throw new SettingsValidationError(`${spec.label}必须是 ${spec.min}–${spec.max} 之间的整数（单位是分钟），传 null 恢复默认`);
			}
			patch[spec.key] = value;
		}
		for (const spec of PASSTHROUGH_KEYS) {
			const value = body[spec.key];
			if (value === undefined) continue;
			// null clears the override (back to the false default), like every other key
			if (value === null) {
				patch[spec.key] = null;
				continue;
			}
			if (!validPassthrough(spec, value)) {
				throw new SettingsValidationError(`${spec.label}只能是 true 或 false，传 null 恢复默认（false）`);
			}
			patch[spec.key] = value;
		}
		if (body.saveCopies !== undefined) {
			// null clears the override (back to the false default — temp mode)
			if (body.saveCopies === null) {
				patch.saveCopies = null;
			} else if (typeof body.saveCopies !== "boolean") {
				throw new SettingsValidationError("saveCopies（ComfyUI 保存副本）只能是 true 或 false，传 null 恢复默认（false）");
			} else {
				patch.saveCopies = body.saveCopies;
			}
		}
		if (body.allowReadImages !== undefined) {
			// null clears the override (back to the true default — 允许读取)
			if (body.allowReadImages === null) {
				patch.allowReadImages = null;
			} else if (typeof body.allowReadImages !== "boolean") {
				throw new SettingsValidationError("allowReadImages（允许大模型读取生成图片）只能是 true 或 false，传 null 恢复默认（true）");
			} else {
				patch.allowReadImages = body.allowReadImages;
			}
		}
		if (body[PRESET_BASE_KEY] !== undefined) {
			// null clears the override → the public default source again (like every other key)
			if (body[PRESET_BASE_KEY] === null) {
				patch[PRESET_BASE_KEY] = null;
			} else {
				const base = sanitizePresetBase(body[PRESET_BASE_KEY]);
				if (base === null) {
					throw new SettingsValidationError(`${PRESET_BASE_KEY} 必须是一条 http(s) URL 前缀（默认 ${DEFAULT_PRESET_BASE}），传 null 恢复默认源`);
				}
				patch[PRESET_BASE_KEY] = base;
			}
		}
		if (body[ZH_MAP_KEY] !== undefined) {
			if (body[ZH_MAP_KEY] === null) {
				patch[ZH_MAP_KEY] = null;
			} else {
				const map = sanitizeZhMap(body[ZH_MAP_KEY]);
				if (map === null) {
					throw new SettingsValidationError(`${ZH_MAP_KEY} 必须是工作流名→true/false 的对象（如 {"qwen2.1":true}），传 null 清空整表`);
				}
				// wholesale replacement: the panel always posts the complete current map
				patch[ZH_MAP_KEY] = map;
			}
		}
		/* 0.9.5 #20：LEGACY 毫秒覆盖（合同④：POST 也收老 timeoutMs 作为显式覆盖）。
		   它放在 zh map 之后、return 之前是有意的：tests/verify-rebuilt-taskc-settings.mjs 按源码里的
		   循环边界切 parsePatch 的段落做文案对账，它的 PASS_LOOP 结束锚点就是 zh map 那一行 ——
		   这段是【毫秒】口径的另一套文案，塞进那些切片会让文案计数虚高。放在所有切片之外，
		   判据各管各的段。校验顺序无所谓：任何一条 throw 都会让整次 POST 什么都不写。 */
		if (body[TIMEOUT_OVERRIDE_KEY] !== undefined) {
			// null = 清除覆盖（回到「两档说话」），跟其它键的 null 语义一致
			if (body[TIMEOUT_OVERRIDE_KEY] === null) {
				patch[TIMEOUT_OVERRIDE_KEY] = null;
			} else if (!validTimeoutOverride(body[TIMEOUT_OVERRIDE_KEY])) {
				throw new SettingsValidationError(`${TIMEOUT_OVERRIDE_KEY}（老参数：显式毫秒覆盖，正整数）必须是 ${TIMEOUT_OVERRIDE_MIN}–${TIMEOUT_OVERRIDE_MAX} 之间的整数（单位是毫秒；要按分钟设请用 imageTimeoutMin / videoTimeoutMin），传 null 清除覆盖`);
			} else {
				patch[TIMEOUT_OVERRIDE_KEY] = body[TIMEOUT_OVERRIDE_KEY];
			}
		}
		return patch;
	}

	/** Merge a validated patch into the store (not a wholesale replace). */
	function applyPatch(patch) {
		const stored = readStored();
		// FLAT_STORE_KEYS is the single whitelist (the zh map is nested, handled below)
		for (const key of FLAT_STORE_KEYS) {
			if (!(key in patch)) continue;
			// "" clears baseUrl; null clears a numeric override
			if (patch[key] === "" || patch[key] === null) delete stored[key];
			else stored[key] = patch[key];
		}
		// the zh map is a nested value: null clears the whole map, an object replaces it wholesale
		if (ZH_MAP_KEY in patch) {
			if (patch[ZH_MAP_KEY] === null) delete stored[ZH_MAP_KEY];
			else stored[ZH_MAP_KEY] = patch[ZH_MAP_KEY];
		}
		writeStored(stored);
		return stored;
	}

	/** stored override → profile config value → key default, clamped to range. */
	function effectiveSize(stored, configValue, spec) {
		return clampSize(spec, stored[spec.key] !== undefined ? stored[spec.key] : configValue);
	}

	/** stored override → profile config value → key default, checked against the value list. */
	function effectiveMode(stored, configValue, spec) {
		return clampMode(spec, stored[spec.key] !== undefined ? stored[spec.key] : configValue);
	}

	function sizeResolver(spec) {
		return (configValue) => effectiveSize(readStored(), configValue, spec);
	}

	function modeResolver(spec) {
		return (configValue) => effectiveMode(readStored(), configValue, spec);
	}

	/** stored override → profile config value → key default, clamped into 1–8 and rounded. */
	function effectiveCount(stored, configValue, spec) {
		return clampCount(spec, stored[spec.key] !== undefined ? stored[spec.key] : configValue);
	}

	function countResolver(spec) {
		return (configValue) => effectiveCount(readStored(), configValue, spec);
	}

	/** stored override → profile config value; a positive number wins, anything else → null (off). */
	function effectiveLimit(stored, configValue, spec) {
		const value = stored[spec.key] !== undefined ? stored[spec.key] : configValue;
		return validLimit(spec, value) ? value : null;
	}

	function limitResolver(spec) {
		return (configValue) => effectiveLimit(readStored(), configValue, spec);
	}

	/** stored override → key default (false). There is no profile-Config value for these flags. */
	function effectivePassthrough(stored, spec) {
		return clampPassthrough(spec, stored[spec.key]);
	}

	/** Every kind's effective zh-passthrough flag in one read of the store. */
	function passthroughFlags() {
		const stored = readStored();
		const flags = {};
		for (const spec of PASSTHROUGH_KEYS) flags[spec.key] = effectivePassthrough(stored, spec);
		return flags;
	}

	function resolveBaseUrl(configBaseUrl) {
		const stored = readStored();
		return stored.baseUrl || configBaseUrl || "";
	}

	function resolveProgressPosition(configPosition) {
		const stored = readStored();
		return stored.progressPosition || configPosition || "below";
	}

	/**
	 * v1.0.1 需求⑤ 「画廊位置固定＝放进会话流」: the answer is FIXED to GALLERY_POSITION_FIXED ("dialog"),
	 * whatever settings.json still carries. The stored key is still read, kept, exported and importable —
	 * deleting a user's stored value would be the destructive way to ship a display change, and an old web
	 * bundle can still POST "strip" and get a 200 (see parsePatch). It simply stops having an effect: there
	 * is only one gallery placement now, at the head of the conversation turn.
	 *
	 * There is no profile-Config counterpart (this was always a pure client-display choice) and it stays
	 * independent of progressPosition — the two keys never read each other.
	 */
	function resolveGalleryPosition() {
		return GALLERY_POSITION_FIXED;
	}

	/**
	 * 0.8.5 BUG2 「ComfyUI 保存副本」: the one read for the runtime's save-semantics branch
	 * (lib/runtime.js rewrite-save-paths step). No profile-Config counterpart and no
	 * ComfyUI version probing — the store is the single source of truth; an absent or
	 * non-boolean stored value means false (temp mode), matching effective.saveCopies.
	 */
	function resolveSaveCopies() {
		const stored = readStored();
		return stored.saveCopies === true;
	}

	/**
	 * 1.0.3 需求⑥ 「允许大模型读取生成图片」: 默认【开】—— 与 saveCopies 相反，这里要反着写：
	 * 只有显式存了 false 才算关。关闭时四项生成工具（image/edit/outpaint/inpaint）的回执末尾
	 * 追加一句「不要再 read_image」的提醒（index.js drawSummary）；开启时零附加。
	 * 没有 profile-Config  counterpart 的读取优先级问题：store 是唯一真相，脏值按缺省（true）。
	 */
	function resolveAllowReadImages() {
		const stored = readStored();
		return stored.allowReadImages !== false;
	}

	/**
	 * 0.8.6 需求④: the preset-skill base, read lazily (a panel POST or an injected env var lands
	 * without reloading the plugin). stored override → env DSH_COMFYUI_PRESET_BASE → public default.
	 * The env tier exists for offline/CI installs and for the test suites, which point it at a
	 * local http server instead of reaching github.
	 */
	function resolvePresetBaseUrl() {
		const stored = readStored();
		if (stored[PRESET_BASE_KEY] !== undefined) return stored[PRESET_BASE_KEY];
		return sanitizePresetBase(process.env[PRESET_BASE_ENV] ?? "") ?? DEFAULT_PRESET_BASE;
	}

	/**
	 * 0.9.5 #20：LEGACY 显式毫秒覆盖的【唯一裁决处】。返回 number（有覆盖）或 null（没有覆盖，
	 * 两档说话）。顺序：存储里显式设的（面板 / POST /comfyui/settings 写的）> profile 里 Config.timeoutMs
	 * （老配置只能手改，0 = 未设置）> null。runtime 只问这一处，不在别处再排一次优先级。
	 */
	function resolveTimeoutMsOverride(config) {
		const stored = readStored();
		if (validTimeoutOverride(stored[TIMEOUT_OVERRIDE_KEY])) return stored[TIMEOUT_OVERRIDE_KEY];
		const legacy = Number(config?.timeoutMs);
		return Number.isFinite(legacy) && legacy > 0 ? Math.round(legacy) : null;
	}

	/** The GET/POST response envelope shared by /comfyui/settings. */
	function view(config) {
		const stored = readStored();
		const c = config ?? {};
		const presetBase = stored[PRESET_BASE_KEY]
			?? sanitizePresetBase(process.env[PRESET_BASE_ENV] ?? "")
			?? DEFAULT_PRESET_BASE;
		const effective = {
			baseUrl: stored.baseUrl || c.baseUrl || "",
			progressPosition: stored.progressPosition || c.progressPosition || "below",
			/* v1.0.1 需求⑤: 同一枚固定答案（与 resolveGalleryPosition 一处真相）。stored 里那个旧值照原样回显在
			   stored 表里 —— 面板或导出包要读「存过什么」仍然读得到，只是 effective 不再跟着它走。 */
			galleryPosition: GALLERY_POSITION_FIXED,
			/* 0.8.5 BUG2 「ComfyUI 保存副本」: always a real boolean (default false), so the
			   panel checkbox never sees undefined. No Config counterpart — see the header. */
			saveCopies: stored.saveCopies === true,
			/* 1.0.3 需求⑥: 默认 true 的真布尔（与 resolveAllowReadImages 一处真相），面板 checkbox 不见 undefined。 */
			allowReadImages: stored.allowReadImages !== false,
			/* 0.8.6 需求④: the preset-skill source the preset routes will actually fetch from
			   (stored override → env → public default). Echoed so a panel can show it. */
			[PRESET_BASE_KEY]: presetBase,
		};
		for (const spec of SIZE_KEYS) effective[spec.key] = effectiveSize(stored, c[spec.key], spec);
		for (const spec of MODE_KEYS) effective[spec.key] = effectiveMode(stored, c[spec.key], spec);
		for (const spec of COUNT_KEYS) effective[spec.key] = effectiveCount(stored, c[spec.key], spec);
		for (const spec of VIDEO_KEYS) effective[spec.key] = effectiveSize(stored, c[spec.key], spec);
		// 0.9.9 需求②: upscaleMp rides the same effective-size machinery (its own window comes from the table)
		for (const spec of UPSCALE_KEYS) effective[spec.key] = effectiveSize(stored, c[spec.key], spec);
		// 1.0.3 需求②: inpaintMp rides the same effective-size machinery (0.5–4 band from the table)
		for (const spec of INPAINT_KEYS) effective[spec.key] = effectiveSize(stored, c[spec.key], spec);
		/* the caps are opt-in: null means "no ceiling", so unlike every other numeric key
		   this is the raw effective value, never clamped to a fallback */
		for (const spec of LIMIT_KEYS) effective[spec.key] = effectiveLimit(stored, c[spec.key], spec);
		/* 0.9.5 #20: 两档时间窗以【分钟】回显（面板显示分钟，毫秒换算只在 runtime 做一次）。
		   这一族没有 Config counterpart：老的 Config.timeoutMs 是毫秒级 LEGACY 覆盖，它不进这张表，
		   谁赢由 runtime 的 submitAndTrack 那一行裁决（显式 config.timeoutMs 优先于两档）。 */
		for (const spec of TIMEOUT_KEYS) effective[spec.key] = effectiveTimeoutMin(stored, spec);
		/* LEGACY 毫秒覆盖的回显：null = 当前没有任何覆盖在压档位（两档就是答案）。
		   优先级在这一处说清：存储里显式设的 timeoutMs（面板/API 写的）> profile 里 Config.timeoutMs > 无覆盖。 */
		effective[TIMEOUT_OVERRIDE_KEY] = resolveTimeoutMsOverride(c);
		/* zh-passthrough flags: always a real boolean in the envelope (default false),
		   so the panel checkbox never sees undefined. No Config counterpart exists. */
		for (const spec of PASSTHROUGH_KEYS) effective[spec.key] = effectivePassthrough(stored, spec);
		/* entry-level tier of the same switch: the raw stored map (already sanitized by readStored),
		   always an object so the panel can render per-entry checkboxes. 0.8.1 需求 2.2: this map is
		   the authoritative tier — 面板的「没有行＝未勾选」与 entryPassthroughFlag 的「没有行＝off」是同一句
		   话；上面的 legacy kind 旗标只在整表缺失时兜底。 */
		effective[ZH_MAP_KEY] = stored[ZH_MAP_KEY] ?? {};
		return {
			stored,
			effective,
			/* v1.0.1 需求⑤: galleryPosition 从这个 provenance 式里【摘掉了】—— 它是一条不参与答案的死值。
			   留着会让只有旧 galleryPosition 存值的会话在面板上显示「已覆盖」，而那个覆盖什么也没改变；
			   键本身仍在 stored 里（上面那行照旧回显），所以导出/导入与用户数据都不受影响。 */
			source:
				stored.baseUrl !== undefined ||
				stored.progressPosition !== undefined ||
				stored.saveCopies !== undefined ||
				stored.allowReadImages !== undefined ||
			stored[PRESET_BASE_KEY] !== undefined ||
				SIZE_KEYS.some((spec) => stored[spec.key] !== undefined) ||
				MODE_KEYS.some((spec) => stored[spec.key] !== undefined) ||
				COUNT_KEYS.some((spec) => stored[spec.key] !== undefined) ||
				VIDEO_KEYS.some((spec) => stored[spec.key] !== undefined) ||
				UPSCALE_KEYS.some((spec) => stored[spec.key] !== undefined) ||
				INPAINT_KEYS.some((spec) => stored[spec.key] !== undefined) ||
				LIMIT_KEYS.some((spec) => stored[spec.key] !== undefined) ||
				TIMEOUT_KEYS.some((spec) => stored[spec.key] !== undefined) ||
				stored[TIMEOUT_OVERRIDE_KEY] !== undefined ||
				PASSTHROUGH_KEYS.some((spec) => stored[spec.key] !== undefined) ||
				/* FINDING-2 fix (captain): an entry-level map that actually carries rows is stored
				   state too — without this the provenance read said config when the ONLY stored
				   thing was a zh map (the values themselves were always correct). */
				(stored[ZH_MAP_KEY] !== undefined && Object.keys(stored[ZH_MAP_KEY]).length > 0)
					? "storage"
					: "config",
		};
	}

	return {
		filePath,
		readStored,
		applyPatch,
		parsePatch,
		view,
		resolveBaseUrl,
		resolveProgressPosition,
		resolveGalleryPosition,
		/* 0.8.5 BUG2: 「ComfyUI 保存副本」 — the save-semantics switch (default false =
		   temp mode). Consumed by lib/runtime.js's rewrite-save-paths step; echoed back
		   through lib/routes/status.js's client-config. */
		resolveSaveCopies,
		/* 1.0.3 需求⑥: 「允许大模型读取生成图片」（默认 true）。index.js drawSummary 在四项生成
		   工具回执末尾按它决定要不要追加「不要再 read_image」那句提醒。 */
		resolveAllowReadImages,
		/* 0.8.6 需求④: the preset-skill base (stored → env → public default), read lazily by
		   the preset probe/import routes so a POST lands without a plugin reload. */
		resolvePresetBaseUrl,
		resolveImageMp: sizeResolver(SIZE_KEYS[0]),
		resolveImageMultiple: sizeResolver(SIZE_KEYS[1]),
		resolveEditMp: sizeResolver(SIZE_KEYS[2]),
		resolveEditMultiple: sizeResolver(SIZE_KEYS[3]),
		resolveImageMode: modeResolver(MODE_KEYS[0]),
		resolveEditMode: modeResolver(MODE_KEYS[1]),
		resolveImageCount: countResolver(COUNT_KEYS[0]),
		resolveEditCount: countResolver(COUNT_KEYS[1]),
		resolveOutpaintCount: countResolver(COUNT_KEYS[2]),
		resolveTtsCount: countResolver(COUNT_KEYS[3]),
		// video keys reuse the size resolver: same numeric-window semantics
		resolveVideoDuration: sizeResolver(VIDEO_KEYS[0]),
		resolveVideoMp: sizeResolver(VIDEO_KEYS[1]),
		resolveVideoMultiple: sizeResolver(VIDEO_KEYS[2]),
		/* 0.9.9 需求②: 高清放大的目标面积（存值 → profile Config.upscaleMp → 4K 缺省）。每次现读，
		   面板 POST 之后下一发 comfy_upscale 就用新档，不需要重载插件。 */
		resolveUpscaleMp: sizeResolver(UPSCALE_KEYS[0]),
		/* 1.0.3 需求②: 局部重绘的采样百万像素（存值 → profile Config.inpaintMp → 1 缺省）。每次现读，
		   面板 POST 之后下一发 comfy_inpaint 就用新档，不需要重载插件。只对带蒙版处理链标签的条目有落点。 */
		resolveInpaintMp: sizeResolver(INPAINT_KEYS[0]),
		/* hard caps: null = off. index.js checkStepLimit reads these per call, so a
		   POST from the panel takes effect on the next tool execution without a reload. */
		resolveComfyMaxSteps: limitResolver(LIMIT_KEYS[0]),
		resolveComfyMaxCfg: limitResolver(LIMIT_KEYS[1]),
		resolveComfyMaxDuration: limitResolver(LIMIT_KEYS[2]),
		/* 0.9.5 #20: 两档时间窗。分钟档给面板与测试用，毫秒那一档是 runtime 提交时要的：
		   resolveTimeoutMsForKind(kind) 一次搞定「查档 + 换算」，所以全仓只有这一处把分钟换成毫秒。
		   每次现读（跟其它 resolver 一样），面板 POST 之后下一发作业就生效，不需要重载插件。 */
		resolveImageTimeoutMin: () => effectiveTimeoutMin(readStored(), TIMEOUT_KEYS[0]),
		resolveVideoTimeoutMin: () => effectiveTimeoutMin(readStored(), TIMEOUT_KEYS[1]),
		resolveTimeoutMinForKind: (kind) => effectiveTimeoutMin(readStored(), timeoutSpecForKind(kind)),
		resolveTimeoutMsForKind: (kind) => effectiveTimeoutMin(readStored(), timeoutSpecForKind(kind)) * MINUTE_MS,
		// 0.9.5 #20：LEGACY 毫秒覆盖（显式 timeoutMs）的裁决口，runtime 只问这一处
		resolveTimeoutMsOverride: (config) => resolveTimeoutMsOverride(config),
		/* zh-passthrough: one lazy read returning every kind's flag, so the dynamic
		   prompt section and the tool-receipt note see fresh values without a reload. */
		resolvePassthroughZh: passthroughFlags,
		/* entry-level tier: the raw map ({} when absent) and a one-shot per-entry resolver
		   (整表存在 → 没有行就是 false；整表缺失 → legacy kind 旗标), both lazy so a panel POST lands immediately. */
		resolvePassthroughZhMap: () => readStored()[ZH_MAP_KEY] ?? {},
		resolvePassthroughEntryFlag: (name, kind) => entryPassthroughFlag(readStored(), name, kind),
	};
}
