/*
 * lib/outpaint.js — 0.9.0 需求②/⑤ 的服务端内核：扩图参数换算 + 外补工作流识别与剪链直插。
 *
 * 两半都是纯函数（无宿主、无网络；只有 `readImageSize` 读本地文件的头几字节）：
 *   1) `resolveOutpaintGeometry()` —— 把 comfy_outpaint 的全参数（像素边距 / 四边扩大比例 /
 *      目标比例+百万像素 / 目标分辨率 / 原图缩放 / 吸附 / 拖原图）算成一份 geometry：
 *      padsPx + canvas + latent + scale/snap/translated。参数非法一律抛 `OutpaintParamError`，
 *      文案中文、点名字段名与允许范围（docs/0.9.0-recon.md C4）。工具路把错误原样抛给模型，
 *      表单路（lib/routes/outpaint.js）把它翻译成 400。
 *   2) `detectOutpaintKit()` + `planOutpaintGraph()` —— 按 docs/0.9.0-recon.md B4 的三层特征
 *      （class 名 / 输入签名 / 输出签名）认出外补画板（孤海外补画板可视化、3合一、核心 pad），
 *      然后把原图参数**直接写进画板与编码节点的 widget**，并摘掉作者手接的提示词链
 *      （DF_Text_Box + easy string + easy promptConcat 那类），换成插件注入的
 *      `PrimitiveStringMultiline` 节点（value = `{{prompt}}`，走既有占位符注入）。认不出来就
 *      不猜、不动别的节点：返回可执行错误并点名缺什么、有哪些扩图工作流可用。
 *
 * 减灰句（需求⑤）在这里定义，客户端预览与文案复用同一个常量：`GRAY_CLAUSE`。
 * 节点语义证据（哪个输入叫什么、取值范围、为什么这样写）全在 docs/0.9.0-recon.md B1/B2/B5，
 * 本文件只写「写哪个输入」，不重复论证。
 */

import { closeSync, openSync, readSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { readImageDims, readImageDimsHead } from "./pixels.js";
import {
	REWRITE_BYPASS_INJECT_CLASS,
	REWRITE_BYPASS_INJECT_VALUE,
	cutSetFromClosure,
	isRewriteInjectionNode,
	isDeliverySinkNode,
	rewriteInjectionId,
	upstreamClosure,
} from "./workflows.js";

/* ------------------------------------------------------------------ 常量与词表 */

/** 需求⑤ 自动追加的减灰句。客户端预览/文案请复用这个常量，不要在别处再抄一遍。 */
export const GRAY_CLAUSE = "移除图像中的灰色区域，无缝自然延展为完整图像。";

/** 去重用的句干（末标点不参与判定，用户少写一个句号也不算「没写过」）。 */
const GRAY_CLAUSE_STEM = "移除图像中的灰色区域，无缝自然延展为完整图像";
/** 去重比的是「只含汉字的主干」：用户把逗号写成空格、句号换成感叹号，仍然是同一句要求。 */
const NON_HAN_RE = /[^\p{Script=Han}]+/gu;
const GRAY_CLAUSE_KEY = GRAY_CLAUSE_STEM.replace(NON_HAN_RE, "");

/* 0.9.1 P3-2（backlog C2）：减灰句的三态文案此前在 index.js（回执）与 lib/runtime.js（note）各抄一遍，
   只靠 tests 钉字符串对齐，没有单一来源。现在标签与两条 note 句子都只写在这里，两侧 import。
   注意：两条 note 的措辞被 tests/verify-outpaint-params.mjs:453/503/684 钉着，搬动时必须逐字保持；
   三态标签本身被 tests/verify-preview-output.mjs:498/503 与 tests/verify-description-regression-pins.mjs
   的 C2-灰句针钉着，同样不许漂移。 */
export const GRAY_CLAUSE_STATE = {
	added: "已追加",
	alreadyPresent: "已存在未重复",
	notAdded: "未追加",
};

/** 回执里的三态标签：`已追加` / `已存在未重复` / `未追加（原因）` / `未追加`。 */
export function grayClauseStateText(gray) {
	if (gray === null || typeof gray !== "object") return "";
	if (gray.added === true) return GRAY_CLAUSE_STATE.added;
	if (gray.alreadyPresent === true) return GRAY_CLAUSE_STATE.alreadyPresent;
	if (typeof gray.skippedReason === "string" && gray.skippedReason !== "") return `${GRAY_CLAUSE_STATE.notAdded}（${gray.skippedReason}）`;
	return GRAY_CLAUSE_STATE.notAdded;
}

/** 认不出外补画板那次的降级 note（与 outpaint.grayClause.skippedReason 同一判据）。 */
export function grayClauseSkipNote() {
	return "减灰句这次没有追加：认不出外补画板就没有保证存在的 #808080 灰底，那句「移除图像中的灰色区域…」会对这张图说假话";
}

/** 追加/去重那两条 note：`alreadyPresent` = 提示词里本来就有这句，所以这次没有再加。 */
export function grayClauseAppendNote(alreadyPresent) {
	return alreadyPresent === true
		? `已自动追加减灰句：这次没有再加（提示词里已经有那句「${GRAY_CLAUSE}」，全跑只出现一次）`
		: `已自动追加减灰句：「${GRAY_CLAUSE}」（用户自己写过就不会再加，全跑只出现一次）`;
}

/** Captain 裁定 #2：0.9.0 不开放外补颜色，固定 #808080（编码器与画板节点都是这个灰）。 */
export const PAD_COLOR = "#808080";

export const OUTPAINT_MODES = ["pixels", "ratio", "resolution"];

/** 卡片上那排比例按钮的白名单（docs/0.9.0-recon.md C1）。反向按钮由客户端翻成另一个 token。 */
export const OUTPAINT_RATIO_TOKENS = ["9:16", "16:9", "2:3", "3:2", "4:5", "5:4", "1:1"];

/**
 * 布尔写法容错（t40 根因①：模型把 `preview:"True"` 当字符串传，宿主在工具执行**之前**按声明
 * schema 严格验参，直接 `INVALID_ARGS "preview" must be a boolean`）。修法分两层，缺一不可：
 *   · 参数表把两种写法都声明进去（`oneOf:[{type:"boolean"},{type:"string",enum:[…]}]`，见 index.js；
 *     dsh-tools 只支持 exact-one oneOf，且 `type` 与 `oneOf` 不能同写）；
 *   · 语义归一放这里，两条入口（工具 / 卡片路由）共用一份，不各写一套。
 * 归一规则：布尔原样；字符串 trim+lower 后 `true/1/yes/on` 为真、`false/0/no/off` 为假；
 * 空串/缺席按未提供（false，不留 note）；其余**按假**并留中文 note —— 宁可少做一件事，
 * 也不要把用户没说的开关打开。
 */
export const OUTPAINT_FLAG_TRUE_WORDS = Object.freeze(["true", "1", "yes", "on"]);
export const OUTPAINT_FLAG_FALSE_WORDS = Object.freeze(["false", "0", "no", "off"]);

/**
 * 参数表 `oneOf` 字符串分支的 enum（宿主只放行这些写法；布尔分支永远放行）。
 * t45（T42-N1）：**这份 enum 由上面两张归一词表派生，不再手写第二份清单**。旧版这里是手写的
 * 八个写法，只有 true/True/TRUE/1/false/False/FALSE/0，而同一时期的参数描述却对模型承诺
 * 「字符串只有 true/1/yes/on 会被认成真」—— 模型照描述写 `preview:"yes"` 会死在宿主的
 * INVALID_ARGS（在工具执行**之前**），用户看到的就是「插件不收我照插件自己描述写的参数」，
 * 正是 t40 那条 preview:"True" 的同一家族。派生规则：纯字母词给三种拼写（小写 / 首字母大写 /
 * 全大写），数字词原样。三处口径（归一词表 / enum / 模型可见文案）从这一行钉在一起，
 * tests/verify-outpaint-params.mjs §M 有反向断言：任何一边偷偷加词或删词都会红。
 */
const flagSpellings = (words) => words.flatMap((word) => (/^[a-z]+$/.test(word) ? [word, `${word[0].toUpperCase()}${word.slice(1)}`, word.toUpperCase()] : [word]));
export const OUTPAINT_FLAG_STRING_WORDS = Object.freeze([...flagSpellings(OUTPAINT_FLAG_TRUE_WORDS), ...flagSpellings(OUTPAINT_FLAG_FALSE_WORDS)]);

/**
 * 模型可见的写法说明（工具描述里三个开关共用这一句，同一份口径只写一遍）。
 * 这份文案里的两处枚举都是**从常量拼出来的**，不是手敲的：拼写清单 = `OUTPAINT_FLAG_STRING_WORDS`，
 * 归一清单 = `OUTPAINT_FLAG_TRUE_WORDS` / `OUTPAINT_FLAG_FALSE_WORDS`。套件会把这两处枚举反解出来
 * 跟常量做集合相等比对，所以「描述承诺了 enum 里没有的词」这类漂移（t42-N1）改一边就红另一边。
 * t49（T46-N1）措辞纠正：旧版写成「…精确拼写：…（大小写不敏感归一：…）」，一句话里两层混在一起，
 * 模型很容易读成「任何大小写都能送」—— 而 `YES`/`yes` 能过 enum 只是因为派生时把三种拼写都列进去了，
 * 表外的拼写（例如 `yEs`）在**宿主验参**那一步就 INVALID_ARGS，插件根本没机会归一。现在按层分成两句：
 * 前一句只讲 enum（精确拼写、大小写敏感），后一句才讲内核归一（大小写不敏感），顺序不许颠倒。
 */
export const OUTPAINT_FLAG_WORDS_HINT = `字符串写法只放行下列精确拼写（拼写本身大小写敏感，表外的拼写一律不收）：${OUTPAINT_FLAG_STRING_WORDS.join(" / ")}。内核归一时才大小写不敏感：真值词 ${OUTPAINT_FLAG_TRUE_WORDS.join("/")}、假值词 ${OUTPAINT_FLAG_FALSE_WORDS.join("/")}，两个表之外的拼写一律按 false 处理并在 notes 里点名字段。更稳的写法是直接给布尔 true/false`;

/** → `{value, known, note}`：`known:false` = 收到的是插件不认的写法（已按 false 处理）。 */
export function outpaintFlag(value, field = "preview") {
	if (typeof value === "boolean") return { value, known: true, note: null };
	if (value === undefined || value === null) return { value: false, known: true, note: null };
	const raw = String(value);
	const word = raw.trim().toLowerCase();
	if (word === "") return { value: false, known: true, note: null };
	if (OUTPAINT_FLAG_TRUE_WORDS.includes(word)) {
		return { value: true, known: true, note: `${field} 收到字符串「${raw}」，已按 true 处理（工具参数表请写布尔 true）` };
	}
	if (OUTPAINT_FLAG_FALSE_WORDS.includes(word)) {
		return { value: false, known: true, note: `${field} 收到字符串「${raw}」，已按 false 处理` };
	}
	return { value: false, known: false, note: `${field} 只认 true/false（收到「${raw}」）：本次按 false 处理，没有替你猜` };
}

/** 白名单 token → 数值比，用来判断「用户按的是数值写法，落不落在卡片那排按钮上」（t7 F8）。 */
const RATIO_TOKEN_VALUE = new Map(OUTPAINT_RATIO_TOKENS.map((token) => {
	const [w, h] = token.split(":").map(Number);
	return [Math.round((w / h) * 1e6) / 1e6, token];
}));
const ratioListed = (value) => RATIO_TOKEN_VALUE.has(Math.round(Number(value) * 1e6) / 1e6);

/** 数值窗口（C1/C4）。`countMax` 是扩图这张卡的入参窗口，照 comfy_video 的 5–15 先例：
 *  只窗口化「入参」，抽数口径本身仍是既有的 outpaintCount / 每条目 count（不另起一套）。 */
export const OUTPAINT_LIMITS = Object.freeze({
	maxSide: 4096, // TextEncodeQwenImage21GH 的 MAX_RESOLUTION（recon B2）
	resMin: 64,
	roundTo: 32, // 同上 ROUND_TO；latent 必须 32 的倍数
	marginAbs: 3000, // 画板节点 左/右/上/下 的 INT 范围
	ratioMin: 0,
	ratioMax: 3,
	scaleMin: 0.2,
	scaleMax: 3,
	/* 0.9.3 t18：这扇窗的上限与卡片滑条同源（t17 把卡片抬到 0–48、默认 16，见 client 里
	 * OUTPAINT_FORM_SNAP_MIN / _MAX / _DEFAULT 那三个常量）。旧上限把真机 21–48 这一带判成越界：
	 * 卡片提交前只按【自己那扇窗】夹取（client/index.js:9823），不会替用户降回旧上限 ⇒ 滑过 20 必 400。
	 * 再往上不继续抬的理由：超过 48 就只剩「把画布吸到粗格点」这一层作用 —— 画板节点的整除数只认
	 * 0/8/16/32/64（写入条件见本文件「整除数」那处 writeWidget），48 已经够把 4096 的长边切成 85 档。 */
	snapMin: 0,
	snapMax: 48,
	countMin: 1,
	countMax: 4,
	mpMin: 1,
	mpMax: 4,
	ratioPairMax: 100,
	// TextEncodeQwenImage21GH 的 cover-crop 容差（MAX_SINGLE_SIDE_CROP）：画布与 latent 单边差超过它，
	// 节点就不走「补灰边」那条路，而是整图缩放（recon B3:240-252 + t16 真机 object_info 回读）。
	maxSingleSideCrop: 64,
});

/** 画板节点认得的比例集（recon B1：4:5 / 5:4 不在里面 → 插件自算 pads + 自由比例）。 */
export const GOOHAI_RATIO_TOKENS = ["1:1", "2:3", "3:2", "3:4", "4:3", "5:7", "9:16", "16:9", "21:9", "1:2", "2:1"];

/** 表单路 POST /comfyui/outpaint/run 的请求体上限（画板只传参数，不传像素）。 */
export const OUTPAINT_RUN_BODY_BYTES = 32 * 1024;

/** 可选的 POST /comfyui/outpaint/mask：客户端手涂蒙版（base64）上限（Captain 裁定 #7）。 */
export const OUTPAINT_MASK_BODY_BYTES = 16 * 1024 * 1024;

/** 读原图尺寸时最多读多少字节（JPEG 的 SOF 可能在 EXIF 之后）。 */
const IMAGE_HEADER_BYTES = 256 * 1024;

/* ------------------------------------------------------------------ 错误类型 */

/** 参数非法 / 能力缺失。工具路直接抛给模型，路由路 sendError(400|422) 同一句话。 */
export class OutpaintParamError extends Error {
	constructor(message, field = null) {
		super(message);
		this.name = "OutpaintParamError";
		this.field = field;
		this.statusCode = 400;
	}
}

/** 外补能力缺失（这条工作流没有可用的外补链）。路由回 422，工具路抛出同一句话。 */
export class OutpaintKitError extends Error {
	constructor(message, detail = null) {
		super(message);
		this.name = "OutpaintKitError";
		this.detail = detail;
		this.statusCode = 422;
	}
}

const shown = (value) => {
	if (typeof value === "string") return `"${value}"`;
	if (value === undefined) return "未提供";
	if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
};

const badNumber = (field, value, range) => new OutpaintParamError(`${field} 非法（收到 ${shown(value)}）：允许 ${range}`, field);

/* ------------------------------------------------------------------ 小工具 */

const classOf = (node) => (node && typeof node.class_type === "string" ? node.class_type : "");
const isLink = (value) => Array.isArray(value) && value.length >= 2 && (typeof value[0] === "string" || typeof value[0] === "number");
const isDotted = (key) => key.includes(".");

/** API 图里的 inputs：点号键折成 `{ 节点输入名: 值 }`（同 workflows.js 的读法）。 */
function objectInputs(node) {
	const out = {};
	if (!node || !node.inputs || typeof node.inputs !== "object") return out;
	for (const [key, value] of Object.entries(node.inputs)) {
		if (isDotted(key)) continue;
		out[key] = value;
	}
	return out;
}

function hasInput(node, name) {
	return Boolean(node && node.inputs && typeof node.inputs === "object" && Object.prototype.hasOwnProperty.call(node.inputs, name));
}

/** 有输入但它是连线（来自别的节点）时不能写 widget。 */
function writableInput(node, name) {
	return hasInput(node, name) && !isLink(node.inputs[name]);
}

/** 写 widget 时保持原值的类型：combo 输入在 API 里通常是字符串（"32"），写成数字会被节点拒。 */
function sameShapeAs(current, value) {
	if (typeof current === "string" && typeof value === "number") return String(value);
	if (typeof current === "number" && typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
	return value;
}

const intOf = (value) => (Number.isInteger(Number(value)) ? Number(value) : Number.NaN);
const roundTo = (value, multiple) => (multiple > 0 ? Math.round(value / multiple) * multiple : Math.round(value));
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/* ------------------------------------------------------------------ 减灰句 */

/**
 * 需求⑤：用户文本 + 自动追加减灰句，**恰好一次**。
 * 空提示词 → 只发这一句；用户已经写了这句（忽略空白、末标点）→ 原样返回。
 */
export function appendGrayClause(prompt) {
	const text = typeof prompt === "string" ? prompt.trim() : "";
	if (text === "") return GRAY_CLAUSE;
	// 去重按「句子主干」比：用户可能把逗号写成空格、句号换成感叹号，那还是同一句要求。
	if (text.replace(NON_HAN_RE, "").includes(GRAY_CLAUSE_KEY)) return text;
	const sep = /[,，.;。;:：!！?？]$/.test(text) ? "" : "，";
	return `${text}${sep}${GRAY_CLAUSE}`;
}

/* ------------------------------------------------------------------ 比例解析 */

/** "9:16" / "9/16" / "0.5625" → {w,h,token,flipped}；解析不出来返回 null。 */
export function parseOutpaintRatio(value) {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		const token = value.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
		// t7 F8：这里原本写成 includes("1:1")，恒为 true。做实 = 判「这个数值比等不等于卡片白名单里的某个 token」。
		return { w: value, h: 1, token: `${token}:1`, flipped: false, listed: ratioListed(value) };
	}
	if (typeof value !== "string") return null;
	const raw = value.trim();
	if (raw === "") return null;
	const pair = raw.match(/^(\d{1,3})\s*[:xX/]\s*(\d{1,3})$/);
	if (pair !== null) {
		const w = Number(pair[1]);
		const h = Number(pair[2]);
		if (w < 1 || h < 1 || w > OUTPAINT_LIMITS.ratioPairMax || h > OUTPAINT_LIMITS.ratioPairMax) return null;
		const token = `${w}:${h}`;
		return { w, h, token, flipped: w < h, listed: OUTPAINT_RATIO_TOKENS.includes(token) };
	}
	const single = Number(raw);
	if (Number.isFinite(single) && single > 0) return { w: single, h: 1, token: `${raw}(数值比)`, flipped: single < 1, listed: false };
	return null;
}

/* ------------------------------------------------------------------ 像素 ↔ 百分比 */

/** 孤海 49 节点的「单位=百分比」口径：左/右按源宽、上/下按源高（recon B1:108-110）。 */
export function pixelsToPercent(sourceSide, pixels) {
	const side = Number(sourceSide);
	if (!Number.isFinite(side) || side <= 0) return null;
	return Math.round((Number(pixels) * 100) / side);
}

export function percentToPixels(sourceSide, percent) {
	const side = Number(sourceSide);
	if (!Number.isFinite(side) || side <= 0) return null;
	return Math.trunc((side * Number(percent)) / 100);
}

/** 比例扩大 0–3（1 = 扩一倍）→ 像素。 */
export function ratioExpandToPixels(sourceSide, ratio) {
	const side = Number(sourceSide);
	if (!Number.isFinite(side) || side <= 0) return null;
	return Math.trunc(side * Number(ratio));
}

/** 卡片内的 mp → 画布宽高（Captain 裁定 #1：只换算，不动条目级 mp 口径）。 */
export function ratioCanvas(ratio, mp, limits = OUTPAINT_LIMITS) {
	const w = Number(ratio && ratio.w);
	const h = Number(ratio && ratio.h);
	if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
	const area = clamp(Number(mp), limits.mpMin, limits.mpMax) * 1_000_000;
	const longSide = Math.sqrt(area * (Math.max(w, h) / Math.min(w, h)));
	const longRounded = clamp(roundTo(longSide, limits.roundTo), limits.resMin, limits.maxSide);
	const shortRounded = clamp(roundTo(longRounded * (Math.min(w, h) / Math.max(w, h)), limits.roundTo), limits.resMin, limits.maxSide);
	const width = w >= h ? longRounded : shortRounded;
	const height = w >= h ? shortRounded : longRounded;
	return { width, height, longSide: longRounded, clamped: longSide > limits.maxSide || longSide < limits.resMin };
}

/* ------------------------------------------------------------------ 原图尺寸 */

/**
 * 读一张图文件的宽高。**解析器不在这里重复造**：`lib/pixels.js` 的 `readImageDims` 已经是插件里
 * 唯一的一份 PNG/JPEG/WEBP/GIF/BMP 头解析（t5 的 mp 口径也用它），扩图再写一份就会有两套格式口径。
 * 这里只是给同一个解析器套上扩图语境的名字。
 * 返回 `{width,height}` 或 null（读不出来 → 调用方把「算不出四边边距」讲清楚）。
 */
export function readImageSize(buffer) {
	return readImageDims(buffer);
}

/** 读本地文件的头并解析宽高；任何 IO 失败都返回 null（调用方给可执行文案）。 */
export function readImageSizeFromPath(filePath) {
	if (typeof filePath !== "string" || filePath.trim() === "") return null;
	return readImageDimsHead(filePath, IMAGE_HEADER_BYTES);
}

const ALPHA_PNG_COLOR_TYPES = new Set([4, 6]);

/**
 * 只读文件头判断原图是否带透明通道（t2 R5）。
 * 为什么扩图要在意这个：画板节点把原图和它的遮罩一起喂给下游，带 alpha 的 PNG 在送进
 * `Image.to模式("RGB")` 时被丢掉 alpha（ComfyUI `nodes.py:1796-1799` 的 LoadImage 走 PIL 解码，
 * 外补画板再按「外补颜色」填边，recon §4 R5）—— 用户看到的「我没让它补的地方也变灰」很可能
 * 就是上传图本身带透明区。这里**只报不修**：改 alpha 语义会牵动产图像素，超出本轮范围。
 * 返回 true / false / null（非 PNG 或读不到 → null，不谎报）。
 */
export function imageHasAlpha(filePath) {
	if (typeof filePath !== "string" || filePath.trim() === "") return null;
	let fd = null;
	try {
		const buf = Buffer.alloc(512);
		fd = openSync(filePath, "r");
		const got = readSync(fd, buf, 0, buf.length, 0);
		if (got < 26) return null;
		if (buf.readUInt32BE(0) !== 0x89504e47) return null; // 只认 PNG：JPEG/WEBP/GIF 的透明口径不同
		if (buf.toString("latin1", 12, 16) !== "IHDR") return null;
		const colorType = buf[25];
		if (ALPHA_PNG_COLOR_TYPES.has(colorType)) return true;
		if (colorType === 3 && buf.subarray(0, got).includes(Buffer.from("tRNS", "latin1"))) return true;
		return false;
	} catch {
		return null;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// 关掉失败不影响结论
			}
		}
	}
}

/* ------------------------------------------------------------------ 参数校验 + geometry */

const PAD_KEYS = ["left", "right", "top", "bottom"];

function readMarginMap(params, field, limits, notes) {
	const out = {};
	const raw = params[field];
	if (raw === undefined || raw === null) return out;
	if (typeof raw !== "object" || Array.isArray(raw)) throw badNumber(field, raw, `对象 {left,right,top,bottom}（像素，向外为正、向内裁为负，±${limits.marginAbs}）`);
	for (const key of PAD_KEYS) {
		if (!Object.prototype.hasOwnProperty.call(raw, key) || raw[key] === undefined || raw[key] === null) continue;
		const value = intOf(raw[key]);
		if (!Number.isInteger(value) || Math.abs(value) > limits.marginAbs) {
			notes.push(`${field}.${key} 收到 ${shown(raw[key])}，已夹到 ±${limits.marginAbs}`);
			out[key] = clamp(Number.isFinite(value) ? value : 0, -limits.marginAbs, limits.marginAbs);
			continue;
		}
		out[key] = value;
	}
	for (const key of Object.keys(raw)) {
		if (!PAD_KEYS.includes(key)) throw new OutpaintParamError(`${field}.${key} 不是扩图边距字段：允许 ${PAD_KEYS.join(" / ")}`, `${field}.${key}`);
	}
	return out;
}

function readRatioMap(params, limits) {
	const out = {};
	const raw = params.ratios;
	if (raw === undefined || raw === null) return out;
	if (typeof raw !== "object" || Array.isArray(raw)) throw badNumber("ratios", raw, `对象 {left,right,top,bottom}，每边 0–${limits.ratioMax} 的扩大比例（0 = 不扩，1 = 扩一倍）`);
	for (const key of PAD_KEYS) {
		if (!Object.prototype.hasOwnProperty.call(raw, key) || raw[key] === undefined || raw[key] === null) continue;
		const value = Number(raw[key]);
		if (!Number.isFinite(value) || value < limits.ratioMin || value > limits.ratioMax) {
			throw badNumber(`ratios.${key}`, raw[key], `0–${limits.ratioMax} 的扩大比例（0 = 不扩，1 = 扩一倍）`);
		}
		out[key] = value;
	}
	for (const key of Object.keys(raw)) {
		if (!PAD_KEYS.includes(key)) throw new OutpaintParamError(`ratios.${key} 不是扩图边距字段：允许 ${PAD_KEYS.join(" / ")}`, `ratios.${key}`);
	}
	return out;
}

function readNumber(params, key, limits, { integer = false, min, max, unit = "" } = {}) {
	const raw = params[key];
	if (raw === undefined || raw === null) return undefined;
	const value = Number(raw);
	const ok = integer ? Number.isInteger(value) && Number.isFinite(Number(raw)) : Number.isFinite(value);
	if (!ok || value < min || value > max) throw badNumber(key, raw, integer ? `整数 ${min}–${max}${unit}` : `数字 ${min}–${max}${unit}`);
	return value;
}

/** 宽松档（preview）缺 ratio 时的默认比例：按原图宽高比在卡片白名单里就近取一个，读不出原图就 1:1。
 *  只有 preview 用得到；严格档照旧抛「mode=ratio 需要 ratio」，插件不替 run 猜比例。 */
function nearestRatioToken(source) {
	if (source === null) return "1:1";
	const want = source.width / source.height;
	let best = "1:1";
	let bestDiff = Number.POSITIVE_INFINITY;
	for (const token of OUTPAINT_RATIO_TOKENS) {
		const [w, h] = token.split(":").map(Number);
		const diff = Math.abs(w / h - want);
		if (diff < bestDiff) {
			bestDiff = diff;
			best = token;
		}
	}
	return best;
}

/**
 * 全参数 → geometry。工具路与表单路共用这一份（两条入口不得各算各的）。
 *
 * 入参（都可选）：
 *   mode: "pixels" | "ratio" | "resolution"（省略时按给了哪些参数推断）
 *   left / right / top / bottom —— 0.8.x 的像素边距，原样保留（向后兼容）
 *   margins / padsPx: {left,right,top,bottom} —— 同上，对象写法；padsPx 是卡片 geometry 的名字
 *   ratios: {left,right,top,bottom} —— 四边各 0–3 的扩大比例
 *   ratio + mp —— 目标比例 + 卡片内换算的百万像素
 *   width / height —— 目标分辨率
 *   scale 0.2–3、snap 0–48（与卡片滑条同一扇窗，t18）、translated、sourceWidth/sourceHeight
 * @returns {{geometry: object, applied: object, notes: string[]}}
 */
export function resolveOutpaintGeometry(input = {}) {
	// limits 可注入：口径只有这一处，测试要用小 limits 演「长边超过上限」这类边界，不能靠改全局常量。
	const limits = input.limits && typeof input.limits === "object" ? { ...OUTPAINT_LIMITS, ...input.limits } : OUTPAINT_LIMITS;
	const params = input.params ?? input;
	const notes = [];
	if (params === null || typeof params !== "object" || Array.isArray(params)) throw new OutpaintParamError("扩图参数必须是对象", "params");

	const srcW = intOf(input.sourceWidth ?? params.sourceWidth);
	const srcH = intOf(input.sourceHeight ?? params.sourceHeight);
	const source = Number.isInteger(srcW) && Number.isInteger(srcH) && srcW > 0 && srcH > 0 ? { width: srcW, height: srcH } : null;

	// 1) mode：显式优先，否则按给了哪些参数推断。
	const legacy = {};
	for (const key of PAD_KEYS) {
		if (params[key] !== undefined && params[key] !== null) {
			const value = intOf(params[key]);
			if (!Number.isInteger(value) || Math.abs(value) > limits.marginAbs) throw badNumber(key, params[key], `整数像素边距 ±${limits.marginAbs}（向外为正、向内裁为负）`);
			legacy[key] = value;
		}
	}
	const margins = { ...readMarginMap(params, "margins", limits, notes), ...readMarginMap(params, "padsPx", limits, notes) };
	const explicitPads = { ...legacy, ...margins };
	const hasPads = PAD_KEYS.some((key) => Number.isInteger(explicitPads[key]));
	const ratios = readRatioMap(params, limits);
	const hasRatios = PAD_KEYS.some((key) => Number.isFinite(ratios[key]));
	const ratioToken = params.ratio;
	const ratio = ratioToken === undefined || ratioToken === null ? undefined : parseOutpaintRatio(ratioToken);
	if (ratioToken !== undefined && ratioToken !== null && ratio === null) {
		throw new OutpaintParamError(`ratio 非法（收到 ${shown(ratioToken)}）：允许 W:H 两个 1–${limits.ratioPairMax} 的整数（卡片上的白名单：${OUTPAINT_RATIO_TOKENS.join(" / ")}）`, "ratio");
	}
	const hasRatio = ratio !== undefined;
	const hasResolution = params.width !== undefined || params.height !== undefined;

	let mode = params.mode;
	if (mode === undefined || mode === null || mode === "") {
		mode = hasPads || hasRatios ? "pixels" : hasRatio ? "ratio" : hasResolution ? "resolution" : "pixels";
	}
	if (typeof mode !== "string" || !OUTPAINT_MODES.includes(mode)) {
		throw new OutpaintParamError(`mode 非法（收到 ${shown(params.mode)}）：允许 ${OUTPAINT_MODES.join(" / ")}（pixels = 四边像素或四边扩大比例；ratio = 目标比例 + mp 换算；resolution = 目标分辨率）`, "mode");
	}

	const mp = mode === "ratio" ? readNumber(params, "mp", limits, { min: limits.mpMin, max: limits.mpMax, unit: "（单位：百万像素）" }) ?? 1 : readNumber(params, "mp", limits, { min: limits.mpMin, max: limits.mpMax, unit: "（单位：百万像素）" });
	if (mode === "ratio" && params.mp === undefined) notes.push("mp 未指定：目标比例按 1 MP 换算画布尺寸");

	const scale = readNumber(params, "scale", limits, { min: limits.scaleMin, max: limits.scaleMax, unit: "（原图缩放倍数）" }) ?? 1;
	const snap = readNumber(params, "snap", limits, { integer: true, min: limits.snapMin, max: limits.snapMax, unit: "（像素吸附：几像素一档，0 = 不吸附）" }) ?? 0;
	const translated = params.translated === true;
	const targetWidth = readNumber(params, "width", limits, { integer: true, min: limits.resMin, max: limits.maxSide, unit: "（目标宽）" });
	const targetHeight = readNumber(params, "height", limits, { integer: true, min: limits.resMin, max: limits.maxSide, unit: "（目标高）" });
	if (hasResolution && !(Number.isInteger(targetWidth) && Number.isInteger(targetHeight))) {
		throw new OutpaintParamError(`width 与 height 必须同时给出（收到 width=${shown(params.width)} height=${shown(params.height)}）：各为 ${limits.resMin}–${limits.maxSide} 的整数`, Number.isInteger(targetWidth) ? "height" : "width");
	}
	const count = readNumber(params, "count", limits, { integer: true, min: limits.countMin, max: limits.countMax, unit: "（扩图抽数）" });

	const applied = { mode, scale: scale !== 1, snap: snap > 0, translated, hasRatio, hasResolution, padsFromClient: hasPads };
	// ratioListed（t7 F8 做实）：用户给的数值比例落在不在卡片九个白名单 token 上。Goohai 画板节点的
	// ratio 集合不含 4:5/5:4（recon B1），所以不在名单时插件一律自己算四边 + 写 自由比例，UI 也照这个显示。
	const out = { mode, ratio: ratio ? ratio.token : null, ratioListed: ratio ? ratio.listed !== false : null, mp: mp === undefined ? null : mp, scale, snap, translated, notes, applied, source, sourceReadable: source !== null };

	/* 原图缩放（卡片上的「原图大小 0.2–3」/ 拖角等比缩放）。画板节点没有源缩放输入，所以
	   插件把缩放做成 pads 计算基准 + 运行期插一个核心 ImageScale（见 planOutpaintGraph）。 */
	let base = source;
	if (source !== null && scale !== 1) {
		base = { width: Math.max(1, Math.round(source.width * scale)), height: Math.max(1, Math.round(source.height * scale)) };
	}

	// 2) 四边 pads。
	let pads = null;
	if (mode === "pixels") {
		pads = {};
		for (const key of PAD_KEYS) {
			let px = explicitPads[key];
			if (!Number.isInteger(px) && Number.isFinite(ratios[key])) {
				const side = key === "left" || key === "right" ? (base ?? {}).width : (base ?? {}).height;
				px = ratioExpandToPixels(side, ratios[key]);
				applied.ratioExpand = true;
				if (px === null) notes.push(`ratios.${key} 需要先知道原图尺寸才能换成像素：这条工作流/工具调用没给可读的原图`);
			}
			pads[key] = Number.isInteger(px) ? px : 0;
		}
		if (!hasPads && !hasRatios) {
			// 0.8.x 的「什么都不传」= 四边 0，等于不扩；那是参数缺失，不是意图。
			throw new OutpaintParamError(`mode=pixels 需要四边边距：left/right/top/bottom 或 margins{left,right,top,bottom}（像素，±${limits.marginAbs}），或 ratios{left,right,top,bottom}（0–${limits.ratioMax} 的扩大比例）`, "margins");
		}
	} else if (mode === "ratio") {
		if (!hasRatio) throw new OutpaintParamError(`mode=ratio 需要 ratio：W:H 两个 1–${limits.ratioPairMax} 的整数（卡片白名单：${OUTPAINT_RATIO_TOKENS.join(" / ")}）`, "ratio");
		const canvasBox = ratioCanvas(ratio, mp ?? 1, limits);
		if (canvasBox.clamped) notes.push(`目标比例按 ${mp ?? 1} MP 算出的画布超过 ${limits.maxSide} 长边，已夹到 ${limits.maxSide}（允许 mp ${limits.mpMin}–${limits.mpMax}）`);
		// targetCanvas 记的是**插件最终要画板产出的画布**（含 snap 吸附），不是用户按下的原始值：
		// 后面 latent、将边缩缩放、最大输出长边都从它推，原始值留在下面那条吸附说明里。
		const snapped = snapCanvas(canvasBox.width, canvasBox.height, snap, limits, { round: "ceil" });
		if (snapped.snapped) {
			notes.push(`目标画布已按 snap=${snap} 向上吸附：${canvasBox.width}×${canvasBox.height} → ${snapped.width}×${snapped.height}（只向上取整，绝不把目标框压到原图以下）`);
		}
		out.targetCanvas = { width: snapped.width, height: snapped.height };
		// 比例对（宽/高）两条路都要带出去：「按比例」画板节点要直接吃这两个数（不靠 pads），
		// 原图读得出来时也一样 —— 否则那条画板拿不到比例，只写了 pads 就等于把节点自己的比例语义丢了。
		out.ratioPair = { w: ratio.w, h: ratio.h };
		if (ratio.listed === false) {
			notes.push(`ratio=${ratio.token} 不在卡片的九个白名单比例里：按自定义 宽:高 处理，画板节点写 自由比例（Goohai 的 ratio 集合不含 4:5 / 5:4，Captain 裁定 #3）`);
		}
		if (source === null) {
			// 没有原图尺寸：pads 算不出来。有 按比例 画板时插件会把 ratio 直插节点，由其自算。
			pads = null;
			notes.push("读不出原图尺寸：目标比例无法自算四边像素边距，只有工作流里存在「按比例」画板时才能按比例执行");
		} else {
			pads = distributePads(snapped, base, notes, limits);
		}
	} else {
		const snapped = snapCanvas(targetWidth, targetHeight, snap, limits, { round: "ceil" });
		if (snapped.snapped) {
			notes.push(`目标分辨率已按 snap=${snap} 向上吸附：${targetWidth}×${targetHeight} → ${snapped.width}×${snapped.height}（只向上取整，绝不把目标框压到原图以下）`);
		}
		out.targetCanvas = { width: snapped.width, height: snapped.height };
		if (source === null) {
			pads = null;
			notes.push("读不出原图尺寸：目标分辨率无法自算四边像素边距，只能把目标宽高直插画板/编码节点");
		} else {
			pads = distributePads(snapped, base, notes, limits);
		}
	}

	// 3) 四边按**识别到的画板变体**自己的口径过一遍（t7 F6）。±3000 是一把粗尺：按方向只接受 ≥0、
	//    可视化的向内裁受「每轴保底 10% 原图」限制（0.9.9 需求① D1：这条按**每轴合计**判，不是每边）、
	//    core-pad 一档的向内裁由插件在画板上游注入核心 ImageCrop 预裁（节点自己只吃 ≥0，上限是每轴留 1px）、
	//    ExtendCanvasV2 自己就能向内裁（0.9.9 需求① D5，独立档 extend-canvas）。
	//    写进去被节点静默夹掉，就等于回执里的四边和实际跑的四边不是一个数。
	let canvas = out.targetCanvas ?? null;
	if (pads !== null) {
		const rule = variantPadRule(input.board?.variant);
		if (rule !== null) {
			const fitted = fitPadsToVariantRule(pads, rule, input.board, base, notes);
			if (fitted !== pads) {
				pads = fitted;
				if (canvas !== null && base !== null) {
					// 四边被改过 → 目标画框保不住，必须按新四边重算，否则快照与画板实际产出的画布对不上。
					const rebuilt = canvasFromPads(base, pads);
					if (rebuilt.width !== canvas.width || rebuilt.height !== canvas.height) {
						notes.push(`四边被按画板节点的取值范围改过 → 目标画框 ${canvas.width}×${canvas.height} 改成 ${rebuilt.width}×${rebuilt.height}`);
						canvas = rebuilt;
						out.targetCanvas = rebuilt;
					}
				}
			}
		}
	}

	// 4) 画布。pixels 模式 = 原图(含 scale) + 四边，**精确相加，不吸附也不居中重分配**
	//    （t7 F3 / X1-T2NOTE 选第一条修法：只有调用方明确要求的模式才允许吸画布）。
	//    画板节点是按「原图 + 四边」拼画布的（`外补画板（可视化）.py:_output_geometry`，recon B1:150），
	//    插件擅自取整就会破坏 `原图 + 四边 == 画布` 这条逐像素守恒（nearest 还会吸得比原图+四边更小
	//    → 四边重算出负数 = 凭空向内裁原图）。pixels 模式的 snap 走节点「整除数」和 latent 取整两条路。
	if (pads !== null && canvas === null && base !== null) {
		canvas = canvasFromPads(base, pads);
		if (Number.isInteger(snap) && snap > 0) {
			notes.push(`snap=${snap} 在 pixels 模式下既不改四边也不吸画布（守恒：原图 + 四边 == 画布 == ${canvas.width}×${canvas.height}）；它只在 ∈{8,16,32,64} 时经画板节点的「整除数」生效，latent 另按 ${limits.roundTo} 取整`);
		}
	}

	// 5) 长边超过编码器上限：先把差量按这一轴**向外补边**的相对比例吸掉（四边重算并进 note），
	//    吸不动才报错给可执行范围（t7 F5：不能只留一条 note 让 latent 和画布裂开）。
	//    0.9.9 需求① D13：向内裁的负边距在这一轴上是缩画布的，不参与吸收。
	if (canvas !== null && base !== null && pads !== null) {
		const longSide = Math.max(canvas.width, canvas.height);
		if (longSide > limits.maxSide) {
			const shrunk = shrinkPadsToMaxSide(pads, canvas, base, limits, notes);
			if (shrunk === null) {
				const horizontal = canvas.width >= canvas.height;
				const axis = horizontal ? "左右" : "上下";
				const [ka, kb] = horizontal ? ["left", "right"] : ["top", "bottom"];
				const grow = Math.max(0, pads[ka]) + Math.max(0, pads[kb]);
				const delta = longSide - limits.maxSide;
				const axisBase = horizontal ? base.width : base.height;
				const crops = Math.min(0, pads[ka]) < 0 || Math.min(0, pads[kb]) < 0 ? `（向内裁的 ${Math.min(0, pads[ka])}/${Math.min(0, pads[kb])} 不参与吸收，会原样保留）` : "";
				throw new OutpaintParamError(`画布 ${canvas.width}×${canvas.height} 的长边超过这条扩图链的编码器上限 ${limits.maxSide}（TextEncodeQwenImage21GH.MAX_RESOLUTION），而 ${axis} 这一轴的向外补边只有 ${grow}px，吸不下 ${delta}px 的差量${crops}（这一轴缩放后的原图就有 ${axisBase}px，原图本身比上限长时就只能缩原图）：把 scale 降到 ≤ ${(limits.maxSide / Math.max(base.width, base.height)).toFixed(3)}（原图长边缩到 ${limits.maxSide} 以内），或把 ${axis} 向外的补边之和降到 ≤ ${Math.max(0, grow - delta)}px`, "margins");
			}
			pads = shrunk.pads;
			canvas = shrunk.canvas;
			out.targetCanvas = canvas;
		}
	}

	// 6) latent：按 32 取整。差超过节点的 cover-crop 容差（MAX_SINGLE_SIDE_CROP=64）时节点会**放弃**
	//    灰区补白改走填充路径（recon B3:240-252）→ 这是硬冲突，报错而不是只留 note（t7 F5）。
	const latent = canvas === null ? null : {
		width: clamp(roundTo(canvas.width, limits.roundTo), limits.roundTo, limits.maxSide),
		height: clamp(roundTo(canvas.height, limits.roundTo), limits.roundTo, limits.maxSide),
	};
	if (canvas !== null && latent !== null && (latent.width !== canvas.width || latent.height !== canvas.height)) {
		const cropTol = limits.maxSingleSideCrop;
		const over = Math.max(Math.abs(latent.width - canvas.width), Math.abs(latent.height - canvas.height));
		if (encoderStrictCrop(input.encoderClass) && over > cropTol) {
			throw new OutpaintParamError(`画布 ${canvas.width}×${canvas.height} 与 latent ${latent.width}×${latent.height} 的差 ${over}px 超过编码器的 cover-crop 容差 ${cropTol}px（超过就不再补灰边、改走整图缩放）：把四边或目标尺寸调到 ${limits.roundTo} 附近（snap 用 8/16/32/64 让画板按整除数自己对齐），或换一条 ${limits.roundTo} 口径的工作流`, "snap");
		}
		notes.push(`latent 尺寸按 ${limits.roundTo} 取整：${canvas.width}×${canvas.height} → ${latent.width}×${latent.height}（画板产出的画布就是这个尺寸，节点按 ≤${cropTol}px 的 cover-crop 对齐）`);
	}

	out.padsPx = pads;
	out.canvas = canvas;
	out.latent = latent;
	out.scaledSource = base;
	/* t30 验收④ 根因 1（源头修，不在出口打补丁）：这里的 `count` 是**输入窗口值**（1–4，
	   :377 readNumber 缺席就是 undefined），不是实际生效抽数 —— 实际抽几张走
	   lib/runtime.js resolveDrawCount 的阶梯（显式 params.count → 条目 settings.count → 全局
	   outpaintCount，:1236-1264），两者语义不同，不能互相顶替。而这个对象会被
	   lib/runtime.js 里把 geometry 原样塞进 result.outpaintGeometry 的那一步（outpaint 结果字段块）交给宿主，宿主对工具返回值做**无损 JSON**
	   校验：`{count: undefined}` 就是那次「把这张图往下扩一点」报的
	   ToolOutputError INVALID_TOOL_OUTPUT / "value is not lossless JSON"。
	   所以缺席就**不塞这个键**（而不是塞 null，那会和既有 geometry 形状断言打架）：
	   读到 `count` = 用户按下的窗口值；读不到 = 走条目/全局那条阶梯，插件不猜。 */
	if (count !== undefined) out.count = count;
	out.snapshot = outpaintParamSnapshot(out);
	return { geometry: out, applied, notes };
}

/**
 * 工具路（comfy_outpaint）的坏键处理，recon C4 表「工具路丢坏键、路由路 400 并点名键名」那一条，
 * 与 TTS 参数同一纪律（lib/runtime.js 的 tts-param-direct：落不了地的键跳过 + 回执点名，不炸整跑）。
 * 内核 resolveOutpaintGeometry 照旧抛（路由那条路要用它做 400 预检）；这里把出错的那个键从入参里摘掉
 * 再试，每轮至少摘一个、最多 6 轮，摘到最后仍非法就把最后一次错误原样抛出（不静默兜成别的语义）。
 * 摘掉的键全部进 notes，回执与日志里都看得见 —— 模型能立刻知道自己哪个参数没生效。
 */
export function resolveOutpaintGeometryLenient(input = {}) {
	const dropped = [];
	const raw = { ...input };
	let lastError = null;
	for (let round = 0; round < 6; round += 1) {
		try {
			const resolved = resolveOutpaintGeometry(raw);
			const dropNotes = dropped.map((d) => `工具路已丢弃非法参数（按缺省继续）：${d.message}`);
			return { ...resolved, notes: [...dropNotes, ...resolved.notes], dropped };
		} catch (error) {
			if (!(error instanceof OutpaintParamError) || typeof error.field !== "string" || error.field === "") throw error;
			lastError = error;
			const parts = error.field.split(".");
			const head = parts[0];
			if (parts.length === 1) {
				if (!(head in raw)) throw error; // 不是「某个键的值坏」（例如 pixels 模式没给四边），丢不动
				delete raw[head];
			} else {
				const bag = raw[head];
				if (bag === null || typeof bag !== "object" || !(parts[1] in bag)) throw error;
				raw[head] = { ...bag };
				delete raw[head][parts[1]];
			}
			dropped.push({ field: error.field, message: error.message });
		}
	}
	throw lastError;
}

/**
 * 吸附到 snap 的倍数。`allowCanvasSnap === false` 时**完全不动画布**（t7 F3 / X1-T2NOTE 选的修法 (1)：
 * 兑现那条注释承诺）。pixels 模式走这条：写进画板的像素就是用户要的像素，而画板节点按「原图 + 四边」
 * 拼画布（`外补画板（可视化）.py:_output_geometry`，recon B1:150），插件擅自取整就会破坏
 * `原图 + 四边 == 画布` 这条逐像素守恒；nearest 更会把画布吸得比 原图+四边 还小 → 四边重算出负数 =
 * 向内裁原图（实测 100/100/0/0 + snap=7 → 1197×798 < 原图高 800 → 上/下 = −1）。
 * pixels 模式的 snap 只走两条不破坏守恒的路：节点自己的「整除数」（combo 0/8/16/32/64，见
 * planOutpaintGraph）和 latent 的 32 取整。ratio / resolution 模式下画布是插件选的，允许吸，但只
 * **向上取整**（ceil）—— 向下取整同样会把目标画布压到原图以下，凭空多一次向内裁。
 * 旧的 `onlyWhenAsked` 形参（声明了、也传了、函数体从不读，t7 F8）随这条删除。
 */
function snapCanvas(width, height, snap, limits, { allowCanvasSnap = true, round = "ceil" } = {}) {
	const w = Math.round(width);
	const h = Math.round(height);
	if (!Number.isInteger(snap) || snap < 1) return { width: w, height: h, snapped: false };
	if (allowCanvasSnap === false) return { width: w, height: h, snapped: false };
	const stepOne = (value) => clamp(Math.max(snap, (round === "nearest" ? Math.round(value / snap) : Math.ceil(value / snap)) * snap), 1, limits.maxSide);
	const next = { width: stepOne(w), height: stepOne(h) };
	return { ...next, snapped: next.width !== w || next.height !== h };
}

/** 目标画布 − 源（已缩放）→ 四边 pads（居中分配，奇数余数给右/下）。 */
function distributePads(canvas, base, notes, limits) {
	if (base === null) return null;
	const dw = canvas.width - base.width;
	const dh = canvas.height - base.height;
	const pads = {
		left: Math.trunc(dw / 2),
		right: dw - Math.trunc(dw / 2),
		top: Math.trunc(dh / 2),
		bottom: dh - Math.trunc(dh / 2),
	};
	for (const key of PAD_KEYS) {
		if (Math.abs(pads[key]) > limits.marginAbs) {
			notes.push(`${key} 边距 ${pads[key]}px 超出画板节点 ±${limits.marginAbs} 的范围，已夹取（允许的原图缩放/目标尺寸请缩小画布）`);
			pads[key] = clamp(pads[key], -limits.marginAbs, limits.marginAbs);
		}
	}
	if (PAD_KEYS.some((key) => pads[key] < 0)) notes.push(`目标画布小于原图（缩放后 ${base.width}×${base.height}），四边边距含负值 = 向内裁（孤海外补画板：每轴合计最多裁 90%，保底 10% 原图；core-pad：由插件在画板上游插核心 ImageCrop 预裁，每轴能留到 1px；ExtendCanvasV2：节点自己向内裁）`);
	return pads;
}

/** 守恒式：画布 = 原图（含 scale）+ 四边（负 = 向内裁）。pixels 模式只走这一条，不做取整。 */
function canvasFromPads(base, pads) {
	return {
		width: Math.max(1, base.width + pads.left + pads.right),
		height: Math.max(1, base.height + pads.top + pads.bottom),
	};
}

/**
 * 各画板变体自己的边距口径（t16 用真机 /object_info 回读，不用 recon 的粗尺）。
 * `cropFloorRatio`：`孤海外补画板可视化._limit_crops` 每轴保底 10% 原图（外补画板（可视化）.py:14-25）
 *   → 一条**轴**上两条边的向内裁**合计**最多 90%，并按节点那套比例分摊。0.9.9 需求① D1：老代码按
 *   「每边」判 90%，与节点的「每轴合计」口径不一致 ⇒ 插件预测的画布比节点实际产出小（1000×1000、
 *   四边 -900 → 插件算 100×1000，节点跑 100×100）。
 * `cropKeepMin`：向内裁之后这一轴至少留几像素 —— 预裁档（core-pad：插件在画板上游插核心 `ImageCrop`，
 *   它的 width/height 最小 1）与原生向内裁档（`LayerUtility: ExtendCanvasV2` 四边 -99999..99999）都留 1px。
 * `preCrop:true`：这个画板节点本身只接受 ≥0 的边距，向内扩由**插件在画板上游注入核心 `ImageCrop`** 实现
 *   （0.9.9 需求① 路线 a′）。这台 ComfyUI 缺 `ImageCrop` 时在提交前明确拒绝，绝不把负边距夹成 0（缺陷 D7）。
 * `nativeCrop:true`：节点自己就会向内裁（画布 = 原图 + 四边，与守恒式一致），不需要预裁节点。
 * `forbidCrop:true` 的节点（按方向 左/右/上/下 min 0）不接受向内裁，传负数会被节点自己夹成 0 ——
 *   那等于插件写的和节点跑的不一致，所以直接报错点名（t7 F6）。
 * `forbidCrop:"resize"`（按目标宽高）：目标小于原图时该节点**先等比缩小原图**再按负边距裁（recon B1），
 *   逐像素守恒失效 → 夹成 0 并明确说明。
 */
const VARIANT_PAD_RULES = {
	visual: { min: -OUTPAINT_LIMITS.marginAbs, max: OUTPAINT_LIMITS.marginAbs, cropFloorRatio: 0.9 },
	direction: { min: 0, max: 3000, forbidCrop: true },
	// 0.9.9 需求① D5/D7：这一档以前是 `{ min: 0, max: 16384, forbidCrop: true }` —— core-pad 条目
	// （含 0.9.6 补到 edit 工作流上的 ImagePadKJ 档）打负边距只能吃一句「不接受向内裁」，而绕过闸门的
	// 那条路（参数层 pads / rule 取不到）又被画板写入的 `Math.max(0,…)` 静默丢裁。现在负边距是合法输入：
	// 裁由插件注入的预裁节点完成，写进画板的边距永远 ≥0，守恒式 canvas = 原图(含 scale) + 四边 照旧成立。
	"core-pad": { min: -OUTPAINT_LIMITS.marginAbs, max: 16384, cropKeepMin: 1, preCrop: true },
	// 0.9.9 需求① D5：ExtendCanvasV2 真机口径是四边 -99999..99999 且 canvas = 原图 + 四边（extend_canvas_v2.py），
	// 老代码把它并进 core-pad 的 0..16384 + forbidCrop ⇒ 它本来做得到的向内裁被误判成「不支持」。
	// 节点自己到 ±99999，但插件的边距窗口统一 ±marginAbs（参数层 readMarginMap 就夹），这里写用户打得出的数。
	"extend-canvas": { min: -OUTPAINT_LIMITS.marginAbs, max: OUTPAINT_LIMITS.marginAbs, cropKeepMin: 1, nativeCrop: true },
	"target-wh": { min: 0, max: OUTPAINT_LIMITS.marginAbs, forbidCrop: "resize" },
	"ratio-dir": { min: 0, max: OUTPAINT_LIMITS.marginAbs, forbidCrop: true },
};
const CN_PAD_NAME = { left: "左", right: "右", top: "上", bottom: "下" };
/** 四边怎么配成轴（与节点 `_limit_crops` 的 (左,右,width)/(上,下,height) 配对一致）。客户端镜像同一份。 */
const PAD_AXES = [["left", "right", "width"], ["top", "bottom", "height"]];

/** 认不出变体（0.8.x 老路 / 没有画板）时返回 null：那条路插件不写像素边距，没有口径可校。 */
function variantPadRule(variant) {
	return VARIANT_PAD_RULES[variant] ?? null;
}

/**
 * 这一轴「向内裁」最多能裁掉多少像素。`visual` 照节点的每轴保底（budget = size - ceil(size*0.1)，
 * 外补画板（可视化）.py:18）；`cropKeepMin` 档（预裁 / 原生裁）保底 1px。读不出原图尺寸 → null（不猜）。
 */
function axisCropBudget(rule, side) {
	if (!Number.isFinite(side) || side <= 0) return null;
	if (Number.isFinite(rule.cropFloorRatio)) return side - Math.ceil(side * (1 - rule.cropFloorRatio));
	if (Number.isFinite(rule.cropKeepMin)) return side - rule.cropKeepMin;
	return null;
}

/**
 * 把四边按该画板节点的口径校正，被改的每一条都进 note（点名校正前后的数值）。
 * @param {{id?:string, class?:string, variant?:string}} [board] detectOutpaintKit 给的画板信息
 * @returns {object} 新的 pads（没改就返回原对象）
 */
function fitPadsToVariantRule(pads, rule, board, base, notes) {
	if (rule === null || pads === null) return pads;
	const who = `节点 ${board?.id ?? "?"}（${board?.class ?? "?"}）`;
	let next = pads;
	const label = () => `四边现在 = left ${next.left} / right ${next.right} / top ${next.top} / bottom ${next.bottom}`;
	const replace = () => {
		if (next === pads) next = { ...pads };
	};
	// 1) 单边窗口：向外的上限照旧；向内裁的点名拒绝只留给真不支持的档（按方向 / 按比例 / 按目标宽高）。
	for (const key of PAD_KEYS) {
		const value = next[key];
		if (value < rule.min) {
			if (rule.forbidCrop === true) {
				throw new OutpaintKitError(`${who} 的 ${CN_PAD_NAME[key]} 只接受 ${rule.min}..${rule.max}（这个节点不接受向内裁）：你传了 ${value}px。要么把这一边的边距改成 ≥${rule.min}，要么换一条用「${BOARD_VISUAL}」的工作流（它自己就能向内裁；core-pad 与 ExtendCanvasV2 这两档现在也能向内扩 —— 前者由插件在画板上游预裁原图，后者节点自己吃负数）`, { node: board?.id ?? null, class: board?.class ?? null, input: CN_PAD_NAME[key], got: value, allowed: [rule.min, rule.max] });
			}
			replace();
			next[key] = rule.min;
			notes.push(rule.forbidCrop === "resize"
				? `${who} 的 ${CN_PAD_NAME[key]} 不接受负数（它是「扩比例」口径，目标小于原图时该节点会先等比缩小原图再按负边距裁，原图区逐像素守恒不成立）：${value} → ${rule.min}；${label()}`
				: `${who} 的 ${CN_PAD_NAME[key]} 超出该画板允许的 ${rule.min}..${rule.max}：${value} → ${rule.min}；${label()}`);
			continue;
		}
		if (value > rule.max) {
			replace();
			next[key] = rule.max;
			notes.push(`${who} 的 ${CN_PAD_NAME[key]} 上限是 ${rule.max}px：${value} → ${rule.max}；${label()}`);
		}
	}
	// 2) 每轴的向内裁**合计**：0.9.9 需求① D1 —— 孤海节点 `_limit_crops` 限的是每轴合计（不是每边），
	//    预裁档的上限是「这一轴至少留 cropKeepMin px」（核心 ImageCrop 的 width/height 最小 1）。
	//    分摊也照节点的写法（外补画板（可视化）.py:19-24：floor(budget*a/(a+b)+0.5)，另一条吃余数），
	//    否则回执里的四边和画板实际跑的四边又是两个数。
	for (const [ka, kb, sideKey] of PAD_AXES) {
		const budget = axisCropBudget(rule, base?.[sideKey]);
		if (budget === null) continue;
		const a = Math.min(0, next[ka]);
		const b = Math.min(0, next[kb]);
		if (a + b >= -budget) continue;
		const aAbs = -a;
		const bAbs = -b;
		const first = Math.floor((budget * aAbs) / (aAbs + bAbs) + 0.5);
		replace();
		if (aAbs > 0) next[ka] = -first;
		if (bAbs > 0) next[kb] = -(budget - first);
		notes.push(`${who} 的 ${CN_PAD_NAME[ka]}/${CN_PAD_NAME[kb]}（${ka}/${kb}）向内裁合计 ${a + b}px，超过这一轴原图 ${base[sideKey]}px 能裁的上限 -${budget}px（${Number.isFinite(rule.cropFloorRatio) ? "节点 _limit_crops：每轴保底 10% 原图" : `向内裁后这一轴至少留 ${rule.cropKeepMin}px`}）：已按原比例分摊 → ${next[ka]}/${next[kb]}；${label()}`);
		// 0.9.11 复测② D2（队长 2026-12-24）：夹小不能只留一个数 —— 三个数并排写清（请求 / 生效 / 被夹掉），
		// 预览框和回执都按【生效值】画，用户不至于按请求值白等一次跑图。
		notes.push(`${who} 的 ${CN_PAD_NAME[ka]}/${CN_PAD_NAME[kb]}（${ka}/${kb}）向内裁：请求 ${a + b}px / 生效 ${next[ka] + next[kb]}px / 被夹掉 ${-a - b + next[ka] + next[kb]}px（这一轴原图 ${base[sideKey]}px、能裁的上限 -${budget}px）：卡片与预览上显示的是生效值，不是请求值`);
	}
	return next;
}

/**
 * 长边超编码器上限时，按这一轴**向外补边**的**相对比例**把差量分摊掉（t7 F5：钳制落在参数层，
 * 不动原图、不让 latent 和画布裂开），分摊后守恒式仍然成立（画布 = 原图 + 新四边）。
 * 0.9.9 需求① D13：向内裁（负边距）在这一轴上是**缩**画布的，老代码一见负数就 `return null`
 * ⇒ 「内扩 + 长边超上限」直接 400。现在只吸这一轴的向外补边，负边距原样保留（用户要裁多少裁多少），
 * 补边不够吸才返回 null。
 * @returns {{pads:object, canvas:Object}|null} 吸不动（这一轴本来就比上限还长，或向外补边不够吸）时返回 null
 */
function shrinkPadsToMaxSide(pads, canvas, base, limits, notes) {
	const horizontal = canvas.width >= canvas.height;
	const [ka, kb] = horizontal ? ["left", "right"] : ["top", "bottom"];
	const axisSide = horizontal ? base.width : base.height;
	const longSide = horizontal ? canvas.width : canvas.height;
	const delta = longSide - limits.maxSide;
	if (axisSide > limits.maxSide) return null; // 原图本身比上限还长，不是边距能救的
	const grow = Math.max(0, pads[ka]) + Math.max(0, pads[kb]);
	if (grow < delta) return null; // 向外补边不够吸：再缩就要动原图，那不是这一层该做的事
	const keep = grow - delta;
	const next = { ...pads };
	// 向内裁（负边距）**不参与吸附**：它在这一轴上是缩画布的，动它等于改用户要裁的量（0.9.9 需求① D13）。
	// 只有向外补边按原比例分摊；某一边本来就是负/零时，差量全落在另一边的正补边上，守恒照旧成立。
	const posA = Math.max(0, pads[ka]);
	const posB = Math.max(0, pads[kb]);
	const newA = posA === 0 ? 0 : Math.floor((keep * posA) / grow);
	next[ka] = pads[ka] < 0 ? pads[ka] : newA;
	next[kb] = pads[kb] < 0 ? pads[kb] : keep - newA;
	const shrunk = canvasFromPads(base, next);
	const crops = Math.min(0, pads[ka]) === 0 && Math.min(0, pads[kb]) === 0 ? "" : `（向内裁的 ${Math.min(0, pads[ka])}/${Math.min(0, pads[kb])} 原样保留）`;
	notes.push(`画布长边 ${longSide} 超过编码器上限 ${limits.maxSide}：已把 ${CN_PAD_NAME[ka]}/${CN_PAD_NAME[kb]}（${ka}/${kb}）的向外补边按原比例分摊缩掉 ${delta}px → ${next[ka]}/${next[kb]}px${crops}；${`四边现在 = left ${next.left} / right ${next.right} / top ${next.top} / bottom ${next.bottom}`}，画布 = ${shrunk.width}×${shrunk.height}`);
	return { pads: next, canvas: shrunk };
}

/** 回执/日志里那份「最终参数快照」（实现要点 5）。 */
export function outpaintParamSnapshot(geometry) {
	const g = geometry ?? {};
	const pads = g.padsPx === null || g.padsPx === undefined ? "自算/节点自算" : `L${g.padsPx.left} R${g.padsPx.right} T${g.padsPx.top} B${g.padsPx.bottom}`;
	const canvas = g.canvas === null || g.canvas === undefined ? "节点自算" : `${g.canvas.width}×${g.canvas.height}`;
	const latent = g.latent === null || g.latent === undefined ? "节点自算" : `${g.latent.width}×${g.latent.height}`;
	const source = g.source === null || g.source === undefined ? "未知" : g.scale !== 1 ? `${g.source.width}×${g.source.height} → ×${g.scale} = ${g.scaledSource.width}×${g.scaledSource.height}` : `${g.source.width}×${g.source.height}`;
	return `mode=${g.mode} padsPx=${pads} ratio=${g.ratio ?? "-"} mp=${g.mp ?? "-"} 目标=${canvas} latent=${latent} 原图=${source} snap=${g.snap} translated=${g.translated === true ? "是" : "否"}`;
}

/* ------------------------------------------------------------------ 外补链识别（recon B4） */

const BOARD_VISUAL = "孤海外补画板可视化";
const BOARD_TARGET_WH = "孤海外补画板按目标宽高";
const BOARD_RATIO = "孤海外补画板按比例";
const BOARD_DIRECTION = "孤海外补画板按方向";
const BOARD_CLASSES = new Set([BOARD_VISUAL, BOARD_TARGET_WH, BOARD_RATIO, BOARD_DIRECTION]);
/** 核心补边节点（本机 ComfyUI 0.46 有：recon B4 兜底档）。 */
const CORE_PAD_CLASSES = new Set(["ImagePadForOutpaint", "ImagePadForOutpaintTargetSize", "ImagePadKJ", "LayerUtility: ExtendCanvasV2"]);
const CROP_RE = /(GH_MaskCropV2|MaskCrop)/;
const RESTORE_RE = /(GH_CropRestore|CropRestore)/;
const ENCODER_RE = /^TextEncode/;
const SCALE_CLASS = "图像缩放V2_孤海";
const LOAD_IMAGE_RE = /^LoadImage/;

/** 插件注入的核心缩放节点（t7 F2：必须按 ComfyUI 实测的 ImageScale 契约构造）。 */
export const OUTPAINT_SCALE_INJECT_ID = "dsh_outpaint_scale";
/* 0.9.9 需求① 路线 a′（向内扩 / 负边距）：core-pad 一档的画板节点四边只吃 ≥0，负边距由插件在**画板上游**
   插核心 `ImageCrop` 真裁掉（蒙版按同一个 box 走核心 `CropMask`，nodes_mask.py:225-249）。这两枚都是核心节点，
   但插件不假设它们存在：提交前按 /object_info 读数确认，缺了就点名拒绝（绝不静默把负边距丢成 0）。 */
export const OUTPAINT_PRECROP_INJECT_ID = "dsh_outpaint_crop";
export const OUTPAINT_PRECROP_MASK_INJECT_ID = "dsh_outpaint_crop_mask";
export const OUTPAINT_PRECROP_CLASSES = Object.freeze(["ImageCrop", "CropMask"]);
/* 0.9.11 R2（用户 2026-12-24 验收② + 队长采纳方案 A1）：四边全是负边距（纯「向内扩」）时不再让模型重绘整张，
   而是把【交付口】改接成「原图按裁框裁出来的那块」—— 只裁不采样。它与上面 2c) 的预裁不是一回事：
   2c) 把裁掉的量转进画板边距、采样链照跑；这一枚让整条采样链不参与，交付的就是原图本身的像素。 */
export const OUTPAINT_INNER_CROP_INJECT_ID = "dsh_outpaint_inner_crop";
/** 交付口吃图的输入名（SaveImage 系叫 images、核心/自定义叫 image、GH 那套叫 图像）。
    runtime.js:3261 的可达闭包与 lib/workflows.js:2873 的交付口清单都按同一口径认这些节点。 */
export const OUTPAINT_DELIVERY_IMAGE_INPUTS = Object.freeze(["images", "image", "图像"]);
const UPSCALE_METHOD = "bicubic";
/** 真机 /object_info 实测（t16）：core ImageScale 的 required = image / upscale_method / width / height / crop，没有 method。 */
const CORE_IMAGE_SCALE_REQUIRED = ["image", "upscale_method", "width", "height", "crop"];
/** 「最大输出长边」这个 widget 自己的口径：INT 0..8192 step 128（真机 /object_info）。 */
const BOARD_MAX_SIDE_MAX = 8192;
const BOARD_MAX_SIDE_STEP = 128;
/**
 * 真名是 `将边缩放到`（t7 F1a：recon 文档写成 `将边缩缩放`，写错名会被静默跳过、
 * 于是 27 滑杆(2560) + 28 数学 那条链活着，请求的长边被滑杆悄悄夹掉）。两种拼写都认，优先精确名，
 * 都不在时退到 `/^将边缩/` 扫到的第一个（防版本改名）。
 */
const SCALE_TARGET_RE = /^将边缩/;
function scaleTargetInputOf(node) {
	const inputs = objectInputs(node);
	for (const exact of ["将边缩放到", "将边缩缩放"]) {
		if (Object.prototype.hasOwnProperty.call(inputs, exact)) return exact;
	}
	for (const name of Object.keys(inputs)) {
		if (SCALE_TARGET_RE.test(name)) return name;
	}
	return null;
}
/** 只有 GH 编码器（这条扩图链的 32 取整 + cover-crop 语义的来源）才把 画布↔latent 的差当硬约束。 */
const GH_ENCODER_RE = /^TextEncode.*GH/;
const encoderStrictCrop = (cls) => typeof cls === "string" && GH_ENCODER_RE.test(cls);

const VARIANT_OF_CLASS = new Map([
	[BOARD_VISUAL, "visual"],
	[BOARD_TARGET_WH, "target-wh"],
	[BOARD_RATIO, "ratio-dir"],
	[BOARD_DIRECTION, "direction"],
	// 0.9.9 需求① D5：`LayerUtility: ExtendCanvasV2` 四边真机口径 -99999..99999，且画布 = 原图 + 四边
	// （extend_canvas_v2.py：`width = image.width + left + right`、`_canvas.paste(image, box=(left, top))`）
	// ⇒ 它**自己就能向内裁**，以前被并进 core-pad 的 0..16384 + forbidCrop，向内裁被误判成「不支持」。
	// 现在独立一档 `extend-canvas`（kit.level 仍是 core-pad：它没有孤海那套比例/目标宽高模式，
	// 增链档位表也不收它）。它的输入名是英文 image/mask/top/bottom/left/right/color，不是孤海中文名。
	["LayerUtility: ExtendCanvasV2", "extend-canvas"],
]);

/** 第 2 层：输入签名（外补颜色 + 左/右/上/下 或 目标宽度/目标高度 或 比例宽/比例高）。 */
function boardVariantByInputs(node) {
	const inputs = objectInputs(node);
	const color = Object.prototype.hasOwnProperty.call(inputs, "外补颜色");
	if (!color) return null;
	if (inputs.gh_visual_ratio !== undefined || inputs.gh_visual_layout !== undefined) return "visual";
	if (Object.prototype.hasOwnProperty.call(inputs, "左") && Object.prototype.hasOwnProperty.call(inputs, "右") && Object.prototype.hasOwnProperty.call(inputs, "上") && Object.prototype.hasOwnProperty.call(inputs, "下")) {
		return Object.prototype.hasOwnProperty.call(inputs, "gh_visual_layout") || Object.prototype.hasOwnProperty.call(inputs, "最大输出长边") ? "visual" : "direction";
	}
	if (Object.prototype.hasOwnProperty.call(inputs, "目标宽度") && Object.prototype.hasOwnProperty.call(inputs, "目标高度")) return "target-wh";
	if (Object.prototype.hasOwnProperty.call(inputs, "比例宽") && Object.prototype.hasOwnProperty.call(inputs, "比例高")) return "ratio-dir";
	return "unknown";
}

/** 第 3 层：输出签名 (IMAGE,MASK,BOOLEAN) = (图像,遮罩,外补是否存在)。 */
function boardByOutputs(node) {
	const outputs = node && Array.isArray(node.outputs) ? node.outputs : [];
	const types = new Set(outputs.map((o) => (o && typeof o.type === "string" ? o.type : "")));
	const names = new Set(outputs.map((o) => (o && typeof o.name === "string" ? o.name : "")));
	if (types.has("IMAGE") && types.has("MASK") && (types.has("BOOLEAN") || names.has("外补是否存在"))) return true;
	return names.has("图像") && names.has("遮罩") && names.has("外补是否存在");
}

/**
 * 认出这条 API 图里的外补链。三层特征任一命中即算（recon B4），一个都没命中返回
 * `level:"none"` —— 调用方据此给可执行错误，绝不猜别的节点。
 * @param {Record<string, {class_type: string, inputs?: object, outputs?: unknown[]}>} graph
 */
export function detectOutpaintKit(graph) {
	const notes = [];
	const boards = [];
	const crops = [];
	const restores = [];
	const encoders = [];
	const scales = [];
	const loads = [];
	for (const [id, node] of Object.entries(graph ?? {})) {
		if (!node || typeof node !== "object") continue;
		const cls = classOf(node);
		let variant = VARIANT_OF_CLASS.get(cls) ?? null;
		if (variant === null && CORE_PAD_CLASSES.has(cls)) variant = "core-pad";
		if (variant === null) {
			const byInputs = boardVariantByInputs(node);
			if (byInputs !== null) variant = byInputs;
		}
		if (variant === null && boardByOutputs(node)) variant = "visual";
		if (variant !== null) boards.push({ id, class: cls || "(无 class_type)", variant, level: CORE_PAD_CLASSES.has(cls) ? "core-pad" : cls === BOARD_VISUAL ? "goohai-board" : "goohai-trio" });
		if (CROP_RE.test(cls)) crops.push({ id, class: cls });
		if (RESTORE_RE.test(cls)) restores.push({ id, class: cls });
		if (ENCODER_RE.test(cls)) {
			const inputs = objectInputs(node);
			const latentSized = Object.prototype.hasOwnProperty.call(inputs, "latent_width") || Object.prototype.hasOwnProperty.call(inputs, "latent_height");
			encoders.push({ id, class: cls, latentSized, hasPrompt: Object.prototype.hasOwnProperty.call(inputs, "prompt"), hasMode: Object.prototype.hasOwnProperty.call(inputs, "mode"), hasMask: Object.prototype.hasOwnProperty.call(inputs, "mask") });
		}
		// t7 F1a：这台机器上的真名是「将边缩放到」（recon 文档写成「将边缩缩放」，写错名会被静默跳过）。
		// 识别按 /^将边缩/ 扫输入名，class 命中但没有这个名字的节点（版本不同）不当缩放节点用。
		const scaleTargetInput = scaleTargetInputOf(node);
		if (cls === SCALE_CLASS || scaleTargetInput !== null) scales.push({ id, class: cls, targetInput: scaleTargetInput });
		if (LOAD_IMAGE_RE.test(cls)) loads.push({ id, class: cls });
	}
	// 只有「真的能把原图喂进去」的画板才算命中：图像输入要么已连线，要么留给插件去接。
	// 0.9.9 需求① D5：ExtendCanvasV2 的图像输入真名是 `image`（不是孤海那套中文名），
	// 所以它和 core-pad 一样走「不检查中文名」的这一支。
	const usable = boards.filter((board) => {
		const node = graph[board.id];
		return board.variant === "core-pad" || board.variant === "extend-canvas" ? true : hasInput(node, "图像");
	});
	const level = usable.length === 0 ? "none" : usable.some((b) => b.level === "goohai-board") ? "goohai-board" : usable.some((b) => b.level === "goohai-trio") ? "goohai-trio" : "core-pad";
	if (boards.length > 0 && usable.length === 0) notes.push("画板节点的「图像」输入不在（无法把原图直插进去）");
	// 0.9.9 需求① D11：一条图里同时有核心补边节点和孤海画板时，`boardId` 以前取的是 **key 顺序**的第一个
	// ⇒ 口径（`padRule`）可能落在 core-pad 上，而 `level` 却按整图给 goohai-board：两个字段说的是两个节点，
	// 卡片显示、四边窗口、向内裁上限全跟着 core-pad 走。现在按能力档位稳定排序（孤海可视化 > 三件套 > 核心补边），
	// 与 `level` 同一套优先级；只有一块画板的图（本机所有真实条目）排序是 no-op，行为逐字不变。
	const LEVEL_RANK = { "goohai-board": 0, "goohai-trio": 1, "core-pad": 2 };
	const ranked = usable
		.map((board, index) => ({ board, index }))
		.sort((a, b) => (LEVEL_RANK[a.board.level] ?? 9) - (LEVEL_RANK[b.board.level] ?? 9) || a.index - b.index)
		.map((row) => row.board);
	if (ranked.length > 1 && ranked[0].id !== usable[0].id) {
		notes.push(`这条图里有 ${ranked.length} 块可用画板（${usable.map((b) => `${b.id}=${b.class}/${b.variant}`).join("、")}）：插件按能力档位选 ${ranked[0].id}（${ranked[0].class}，${ranked[0].variant}）作为写入目标，其余的不动 —— 四边窗口与向内裁上限按这一块算`);
	}
	const sizedEncoder = encoders.find((e) => e.latentSized) ?? null;
	return {
		detected: usable.length > 0,
		level,
		boards: ranked,
		boardId: ranked.length > 0 ? ranked[0].id : null,
		crops,
		cropId: crops.length > 0 ? crops[0].id : null,
		restores,
		restoreId: restores.length > 0 ? restores[0].id : null,
		encoders,
		encoderId: sizedEncoder ? sizedEncoder.id : encoders.length > 0 ? encoders[0].id : null,
		scales,
		scaleId: scales.length > 0 ? scales[0].id : null,
		// t7 F1：把节点上真实存在的「目标长边」输入名带出去（真图是「将边缩放到」，recon B1 抄成
		// 「将边缩缩放」）。换算内核与 planOutpaintGraph 都用这个解析结果，不再拼字面量。
		scaleTargetInput: scales.find((scale) => scale.targetInput)?.targetInput ?? null,
		// 编码器的 class 也要带出去：换算内核得按它的 cover-crop 容差（TextEncodeQwenImage21GH 是 64px）
		// 判画布与 latent 能不能对齐，不能只看参数层的常数。
		encoderClass: (sizedEncoder ? sizedEncoder.class : encoders.length > 0 ? encoders[0].class : null) ?? null,
		loads,
		loadId: loads.length > 0 ? loads[0].id : null,
		notes,
		// 「无痕」卖点靠 24/25 守恒（Captain 裁定 #4）；缺省保留。
		keepRestoreForFidelity: crops.length > 0 && restores.length > 0,
		ratioSupport: {
			nodeTokens: level === "goohai-board" ? GOOHAI_RATIO_TOKENS : level === "goohai-trio" ? GOOHAI_RATIO_TOKENS : [],
			pluginComputes: OUTPAINT_RATIO_TOKENS,
		},
	};
}

/** 缺 kit 时的可执行错误（点名缺什么 + 有哪些扩图工作流可用）。 */
export function kitMissingError(workflowName, availableOutpaint = []) {
	const have = availableOutpaint.length > 0 ? `当前可用的扩图工作流：${availableOutpaint.join(" / ")}。` : "当前没有任何 kind=outpaint 的工作流条目（请在 ComfyUI 资产面板里导入一条带外补画板的工作流）。";
	return new OutpaintKitError(
		`工作流「${workflowName}」里认不出外补画板节点：需要「孤海外补画板可视化 / 按目标宽高 / 按比例 / 按方向」任一节点，或核心 ImagePadForOutpaint / ImagePadKJ / LayerUtility: ExtendCanvasV2（判定按 class 名、输入签名（外补颜色 + 左/右/上/下 或 目标宽度/目标高度 或 比例宽/比例高）、输出签名 (IMAGE,MASK,BOOLEAN) 三层任一命中）。${have}`,
		{ workflow: workflowName, availableOutpaint },
	);
}

/* ------------------------------------------------------------------ 0.9.6 需求①：把没有外补链的普通编辑图增链成扩图
   docs/0.9.6-recon.md §2.2/§2.3 + Captain 裁定（m00014 第 2 条）。一句话契约：
   用户把一张**没有外补画板**的普通图像编辑图上传到扩图分类时，插件在**保存期**往图里注入一台
   外补画板（必要时再加一个 GetImageSize 尺寸载体），把「主图 → 生成/编码消费节点」那一条边改接到
   画板之后，于是这张图变成一条正常可用的 kind=outpaint 条目：detectOutpaintKit 认得出画板 ⇒
   预览（GET /comfyui/outpaint/board）、运行（POST /comfyui/outpaint/run）、planOutpaintGraph
   写四边边距与外补颜色，全都走既有链路，插件不为增链图另开一条运行路。

   四条纪律（都在下面的代码里，不是注释里的愿望）：
   1) 幂等：detectOutpaintKit 已经认得出画板（用户自带外补链，或者已经增过链）→ alreadyChained:true，
      图一个字节都不改。两个画板会让 kit.boardId = usable[0].id（lib/outpaint.js:979）变成掷骰子。
   2) 只改一条边：只动「主图进生成/编码消费节点」的那根连线。颜色参照（minimax-h3-edit 的
      184 ColorMatchV2.image_ref）、拼接对比图（270 easy imageConcat）这些出边一根都不动 ——
      0.9.1 的 R5 教训：颜色参照必须跟着**原图**，接到补灰后的画布上整张图就染灰了。
   3) 不发明参数：画板类必须由真机 /object_info 确认存在，且插件必须能覆盖它的全部必填输入；
      认不准的必填输入、写不进去的 combo 取值、没有 color 填充模式（外补就不是真灰边 ⇒ 需求⑤ 的
      减灰句落空）—— 一律判这一档「本机不适用」，换下一档或中文拒绝，绝不凭印象注入。
      这也是 core ImagePadForOutpaint 不在档序里的原因：它没有「外补颜色」输入，还会强制 alpha。
   4) 不静默吞异常图：认不出主图 / 认不出落点边 / 两档画板都没有 → 明确点名「哪里认不出」的
      中文原因（problems），路由把它变成 400，而不是先把图存下来、等用户点运行时才炸 422。 */

/** 两档画板的档序（Captain 裁定 #2：优先孤海外补画板可视化，其次 ImagePadKJ；都按 /object_info 判定）。 */
export const OUTPAINT_CHAIN_BOARD_CLASSES = Object.freeze(["孤海外补画板可视化", "ImagePadKJ"]);
/** 注入节点的缺省 id（撞名时 chainFreeId 会加后缀，真实 id 写进元数据，撤销按元数据走）。 */
export const OUTPAINT_CHAIN_BOARD_ID = "dsh_outpaint_chain_board";
export const OUTPAINT_CHAIN_SIZE_ID = "dsh_outpaint_chain_size";
/** 情形 (b) 用的尺寸载体：core 节点，输出 (WIDTH, HEIGHT, MASK)。 */
export const OUTPAINT_CHAIN_CARRIER_CLASS = "GetImageSize";
export const OUTPAINT_CHAIN_CARRIERS = Object.freeze(["linked", "GetImageSize", "none"]);
export const OUTPAINT_CHAIN_LEVELS = Object.freeze(["goohai-board", "core-pad"]);
/** 存进 index.json 条目记录的增链元数据键名（lib/workflows.js 的 store.save / toMeta 用同一个字符串）。 */
export const OUTPAINT_CHAIN_META_KEY = "outpaintChain";

/**
 * 两档画板各自的注入配方。widget 名与取值取自 docs/0.9.6-recon.md §2.2（T1 用真机 /object_info 读的字面），
 * 但**运行时不照抄这份表**：chainBoardVerdict 拿这台 ComfyUI 的 /object_info 逐项核过，
 * 表里没有的输入会被丢掉并留 note（多写一个类不认识的 widget 会在提交期变成 kwargs 错）。
 * 为什么 ImagePadKJ 的 pad_mode/color 要在保存期钉死：planOutpaintGraph 的 core-pad 分支
 * （lib/outpaint.js:1573）只写 left/right/top/bottom（该分支历史上就没有颜色输入），
 * 增链的灰边只能在图里写死。
 */
const CHAIN_BOARD_SPECS = Object.freeze({
	"孤海外补画板可视化": {
		level: "goohai-board",
		imageInput: "图像",
		maskInput: "遮罩",
		colorInput: "外补颜色",
		widgets: {
			单位: "像素",
			左: 0,
			右: 0,
			上: 0,
			下: 0,
			最大输出长边: 0,
			整除数: 0,
			外补颜色: PAD_COLOR,
			gh_visual_ratio: "自由比例",
			gh_visual_layout: "",
		},
	},
	ImagePadKJ: {
		level: "core-pad",
		imageInput: "image",
		maskInput: "mask",
		colorInput: "color",
		widgets: { left: 0, right: 0, top: 0, bottom: 0, extra_padding: 0, pad_mode: "color", color: PAD_COLOR },
	},
});

/**
 * 生成/编码消费节点：增链落点只在这些节点的**图像输入**上找。三分样本（docs/0.9.6-recon.md §1.4）逐个对上：
 *   minimax-h3-edit 的 178 MiniMaxH3ReferenceToVideo（ref_images.ref_image_0 ← 146 ImageScaleToTotalPixels）
 *   H3 局部重绘样本的 10 MiniMaxH3ImageConditioning（images.image_0 ← 8 ResizeImageMaskNode 之前的缩放链）
 *   qwen-image-edit-4slot 的 1 TextEncodeQwenImage21（images.image_1 ← 3 LoadImage）
 * 反例（故意不命中，因此它们的边不会被改）：184 ColorMatchV2、270 easy imageConcat、
 * 3 LayerUtility: ImageScaleByAspectRatio V2、7/8 ResizeImageMaskNode、12 GetImageSize、9/13 SaveImage/PreviewImage。
 */
const CHAIN_CONSUMER_CLASS_RE = /(Conditioning|Encode|Sampler|ReferenceToVideo|LatentFromBatch)/i;
/** 图像类输入的 raw key（API 图里多图槽是点号键，objectInputs 会把点号键折掉，所以这里读 raw inputs）。 */
const CHAIN_IMAGE_INPUT_RE = /^(?:images?\.[\w.]+|ref_images?\.[\w.]+|image_\d+|images?|图像|图片|主图|输入图像)$/;
/** 尺寸控件名（按档序取第一个存在的）：minimax/H3 的条件节点是 width/height，qwen 的尺寸载体在 EmptyLatentImage 上。 */
const CHAIN_WIDTH_INPUTS = Object.freeze(["width", "latent_width", "宽", "宽度", "目标宽度"]);
const CHAIN_HEIGHT_INPUTS = Object.freeze(["height", "latent_height", "高", "高度", "目标高度"]);
/** 情形 (a) 里可改接的尺寸节点图像输入（只接图像，绝不接蒙版输入）。 */
const CHAIN_SIZE_SOURCE_IMAGE_RE = /^(?:image|图像|图片|input_image)$/;
/** 情形 (b) 的字面尺寸载体类（qwen-image-edit-4slot 的 21 EmptyLatentImage，width/height 是 1024 字面）。 */
const CHAIN_LATENT_CARRIER_CLASSES = Object.freeze(["EmptyLatentImage"]);

/* 增链的小工具：node id 排序与 workflows.js 的 compareNodeIds（未导出）同一口径（数字段按数值比），
   标题尾号也同 trailingTitleNumber 的口径 —— 主图排名必须与 autoBind R1（lib/workflows.js:1154）一致，
   否则「R1 认为的主图」和「增链改的那条边的主图」会是两张图。 */
function chainIdParts(id) {
	return String(id).split(/[^\d]+/).filter((part) => part !== "").map(Number);
}

function chainCompareIds(a, b) {
	const ka = chainIdParts(a);
	const kb = chainIdParts(b);
	for (let i = 0; i < Math.max(ka.length, kb.length); i += 1) {
		const va = ka[i] ?? -1;
		const vb = kb[i] ?? -1;
		if (va !== vb) return va - vb;
	}
	return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

function chainTitleNumber(graph, id) {
	const node = graph?.[id];
	const title = (node && node._meta && typeof node._meta.title === "string" ? node._meta.title : node && typeof node.title === "string" ? node.title : "");
	const match = String(title).match(/(\d+)\s*$/);
	return match === null ? 0 : Number(match[1]);
}

const chainRawInputs = (node) => (node && node.inputs && typeof node.inputs === "object" ? node.inputs : {});

/** 主图候选：class 正好是 LoadImage 的节点（LoadImageMask / LoadImageBatch 不是主图）。排名同 R1。 */
function chainMainImageIds(graph) {
	const ids = [];
	for (const [id, node] of Object.entries(graph ?? {})) {
		if (classOf(node) !== "LoadImage") continue;
		ids.push(id);
	}
	return ids.sort((a, b) => chainTitleNumber(graph, a) - chainTitleNumber(graph, b) || chainCompareIds(a, b));
}

/** 从某个主图出发沿连线走到的下游节点集合（含起点自身）。 */
function chainForwardClosure(graph, rootId) {
	const reach = new Set([String(rootId)]);
	let grew = true;
	while (grew) {
		grew = false;
		for (const [id, node] of Object.entries(graph ?? {})) {
			if (reach.has(String(id))) continue;
			for (const value of Object.values(chainRawInputs(node))) {
				if (isLink(value) && reach.has(String(value[0]))) {
					reach.add(String(id));
					grew = true;
					break;
				}
			}
		}
	}
	return reach;
}

/** 落在闭包里的「消费节点图像输入」连线，按消费节点 id 升序 —— 这就是增链唯一能改的那条边。 */
function chainConsumerEdges(graph, reach) {
	const edges = [];
	for (const [id, node] of Object.entries(graph ?? {}).sort(([a], [b]) => chainCompareIds(a, b))) {
		if (!CHAIN_CONSUMER_CLASS_RE.test(classOf(node))) continue;
		for (const [key, value] of Object.entries(chainRawInputs(node))) {
			if (!isLink(value) || !CHAIN_IMAGE_INPUT_RE.test(key)) continue;
			if (!reach.has(String(value[0]))) continue;
			// `was` 留**原样**的生产者 id（可能是字符串也可能是数字）：撤销要把这条边一字不差接回去，
			// 归一成字符串会让「撤销后逐字节相同」（§2.6 场景 G）在数字 id 的图上失败。
			edges.push({ node: id, input: key, src: String(value[0]), was: value[0], slot: Number(value[1]) || 0, consumerClass: classOf(node) });
		}
	}
	return edges;
}

function firstOwnInputKey(node, names) {
	for (const name of names) if (hasInput(node, name)) return name;
	return null;
}

/**
 * 主图链上**没有**被改接的那些出边（回执要点名它们：颜色参照 / 对比图必须留在原图那边）。
 * producers 给两个：主图 LoadImage 本身（minimax 的 40 → 184 ColorMatchV2.image_ref / 270 imageConcat）
 * 和这条边的实际生产者（minimax 的 146 ImageScaleToTotalPixels → 191 easy imageSize）。
 */
function chainUntouchedSiblings(graph, producers, chosen) {
	const ids = [...new Set(producers.map(String))].filter((id) => id !== "" && Object.prototype.hasOwnProperty.call(graph ?? {}, id));
	const out = [];
	for (const [id, node] of Object.entries(graph ?? {}).sort(([a], [b]) => chainCompareIds(a, b))) {
		for (const [key, value] of Object.entries(chainRawInputs(node))) {
			if (!isLink(value) || !ids.includes(String(value[0]))) continue;
			if (chosen !== null && String(id) === String(chosen.node) && key === chosen.input) continue;
			out.push(`${id}.${key} ← ${value[0]}.${Number(value[1]) || 0}`);
		}
	}
	return out;
}

/** 图里是否已经有一条蒙版链（增链的 note 要说清「为什么画板的遮罩输入没接」）。 */
function chainMaskSpineHint(graph) {
	const maskClasses = [];
	for (const [id, node] of Object.entries(graph ?? {})) {
		if (/^(LoadImageMask|Mask|.*Mask.*Node|Mask Fill Holes)$/i.test(classOf(node))) maskClasses.push(`${id} ${classOf(node)}`);
	}
	return maskClasses;
}

/**
 * 尺寸载体三种情形（docs/0.9.6-recon.md §2.2 情形 a/b/c）：
 *  (a) linked —— 消费节点的 width/height 来自同一个尺寸节点（minimax 的 191 easy imageSize）：
 *      把那个尺寸节点的图像输入改接到画板之后，画布尺寸就跟着补边后的画布走。
 *  (b) 字面 widget —— 消费节点自己没有尺寸输入时，找图里的字面尺寸载体（qwen 的 21 EmptyLatentImage）：
 *      注入 GetImageSize(画板) 并把 width/height 从字面值改成连线。
 *  (c) neither —— 两种都够不着：只留 note，点名节点/控件，并建议绑 canvas_width / canvas_height
 *      （占位符词表 lib/workflows.js:49-104 里已有这两个 ph，插件不新增 ph）。
 */
function chainSizeCarrierPlan(graph, consumerNode) {
	const wKey = firstOwnInputKey(consumerNode, CHAIN_WIDTH_INPUTS);
	const hKey = firstOwnInputKey(consumerNode, CHAIN_HEIGHT_INPUTS);
	if (wKey !== null && hKey !== null) {
		const w = consumerNode.inputs[wKey];
		const h = consumerNode.inputs[hKey];
		if (isLink(w) && isLink(h) && String(w[0]) === String(h[0])) {
			const sizeNodeId = String(w[0]);
			const sizeNode = graph?.[sizeNodeId];
			const imgKey = Object.keys(chainRawInputs(sizeNode)).find((key) => CHAIN_SIZE_SOURCE_IMAGE_RE.test(key)) ?? null;
			if (imgKey === null) {
				return { case: "none", node: sizeNodeId, note: `尺寸载体来自 ${sizeNodeId}（${classOf(sizeNode)}），但那个节点没有可改接的图像输入（只有蒙版/数值输入），插件不动它` };
			}
			const was = chainRawInputs(sizeNode)[imgKey];
			return {
				case: "linked",
				node: sizeNodeId,
				sizeImageInput: imgKey,
				wasWas: [was[0], Number(was[1]) || 0],
				widthInput: wKey,
				heightInput: hKey,
				note: `尺寸载体（情形 a）：${sizeNodeId}.${imgKey} 改接到画板之后，${String(w[0])} 的宽/高输出继续喂 ${CHAIN_WIDTH_INPUTS.includes(wKey) ? `${wKey}/${hKey}` : "尺寸输入"} —— 画布尺寸跟着补边后的画布走`,
			};
		}
		if (!isLink(w) && !isLink(h)) {
			return { case: "GetImageSize", node: null, onConsumer: true, widthInput: wKey, heightInput: hKey, note: null };
		}
		return { case: "none", note: "消费节点的宽/高一个有连线一个是字面值，插件不猜该改哪一个" };
	}
	for (const [id, node] of Object.entries(graph ?? {}).sort(([a], [b]) => chainCompareIds(a, b))) {
		if (!CHAIN_LATENT_CARRIER_CLASSES.includes(classOf(node))) continue;
		const wk = firstOwnInputKey(node, CHAIN_WIDTH_INPUTS);
		const hk = firstOwnInputKey(node, CHAIN_HEIGHT_INPUTS);
		if (wk === null || hk === null) continue;
		if (isLink(node.inputs[wk]) || isLink(node.inputs[hk])) continue;
		return { case: "GetImageSize", node: id, onConsumer: false, widthInput: wk, heightInput: hk, note: null };
	}
	return { case: "none", note: "两种尺寸载体都够不着（消费节点没有宽/高输入，图里也没有带字面宽高的 EmptyLatentImage）：这次增链只补边、不改尺寸，建议在 bindings 里绑 canvas_width / canvas_height 自己控画布" };
}

/** /object_info 的一个输入定义 → 该 combo 的取值表（老式 ["COMBO", ["a","b"]] 与新式 ["COMBO",{values:[…}]）；不是 combo 给 null。 */
function chainComboOptions(def) {
	if (!Array.isArray(def)) return null;
	const extra = def[1];
	if (Array.isArray(extra)) return extra;
	if (extra && typeof extra === "object" && Array.isArray(extra.values)) return extra.values;
	return null;
}

function chainNumberRange(def) {
	const extra = Array.isArray(def) ? def[1] : null;
	if (!extra || typeof extra !== "object") return null;
	const min = typeof extra.min === "number" ? extra.min : null;
	const max = typeof extra.max === "number" ? extra.max : null;
	return min === null && max === null ? null : { min, max };
}

/**
 * 这一档画板在这台 ComfyUI 上到底能不能注入（纪律 3）。返回 ok:false 时 reason 是给用户的中文原因。
 * 检查项：类有没有公布输入表 / 有没有图像输入 / 蒙版是不是必填（增链时没有外补蒙版可接，蒙版要运行期现画）
 * / 必填输入是否全部有默认值 / 颜色输入是否真实存在且填充模式能选到 color（否则外补不是真灰边，减灰句就是空话）
 * / 每个要写的 widget 在该类里存在、combo 取值表里有这个值、数值落在该 widget 自己的区间里。
 */
function chainBoardVerdict(classType, info) {
	const spec = Object.prototype.hasOwnProperty.call(CHAIN_BOARD_SPECS, classType) ? CHAIN_BOARD_SPECS[classType] : null;
	if (spec === null) return { ok: false, reason: `插件没有 ${classType} 的增链配方` };
	if (!info || typeof info !== "object") return { ok: false, reason: `${classType} 的 /object_info 读数缺失` };
	const required = info?.input?.required && typeof info.input.required === "object" ? info.input.required : {};
	const optional = info?.input?.optional && typeof info.input.optional === "object" ? info.input.optional : {};
	const declared = new Set([...Object.keys(required), ...Object.keys(optional)]);
	if (declared.size === 0) return { ok: false, reason: `${classType} 的 /object_info 没有公布任何输入，插件不敢注入` };
	if (!declared.has(spec.imageInput)) return { ok: false, reason: `${classType} 没有 ${spec.imageInput} 图像输入，插件不知道该往哪儿接主图` };
	if (Object.prototype.hasOwnProperty.call(required, spec.maskInput)) {
		return { ok: false, reason: `${classType} 的 ${spec.maskInput} 是必填输入，而增链时手上没有外补蒙版可接（外补蒙版是运行期在表单里现画再上传的），这一档本机不适用` };
	}
	const missing = Object.keys(required).filter((name) => name !== spec.imageInput && name !== spec.maskInput && !Object.prototype.hasOwnProperty.call(spec.widgets, name));
	if (missing.length > 0) {
		return { ok: false, reason: `${classType} 还有插件不认识、也没有缺省值的必填输入 ${missing.join(" / ")}：增链会把它们留空，提交期直接 node_errors，插件不猜参数含义` };
	}
	const notes = [];
	const widgets = {};
	for (const [name, value] of Object.entries(spec.widgets)) {
		if (!declared.has(name)) {
			notes.push(`${classType} 没有输入「${name}」，这一项没写进去（注入多余 widget 会在提交期变成 kwargs 错）`);
			continue;
		}
		const def = optional[name] ?? required[name];
		const combo = chainComboOptions(def);
		/* F3（0.9.6 修复轮 2，t4 审查）：声明类型跟插件要写的值类型必须对得上。/object_info 里
		   ["INT",…] / ["FLOAT",…] 的输入收到字符串（例如某台机器把「外补颜色」声明成 INT 的 0xRRGGBB），
		   提交期就是一句 node_errors；反过来 ["STRING"] / ["COMBO"] 收到数字同样是猜值。跟上面
		   「不认识的必填输入」同一口径：这一档不用、给中文原因，宁可降级到下一档，也不写一个类型不对的 widget。
		   隐式 combo（def[0] 直接是取值数组）不参与这层，交给下面的取值表检查。 */
		const declaredType = Array.isArray(def) && typeof def[0] === "string" ? def[0].toUpperCase() : null;
		if (declaredType === "INT" || declaredType === "FLOAT") {
			if (typeof value !== "number" || !Number.isFinite(value)) {
				return { ok: false, reason: `${classType} 的「${name}」在这台机器上声明为 ${def[0]}，而插件要写进去的是 ${JSON.stringify(value)}（不是数字）：类型对不上，提交期直接 node_errors，这一档不用（插件不猜参数含义）` };
			}
		} else if (declaredType === "STRING" || declaredType === "COMBO") {
			if (typeof value !== "string") {
				return { ok: false, reason: `${classType} 的「${name}」在这台机器上声明为 ${def[0]}，而插件要写进去的是 ${JSON.stringify(value)}（不是字符串）：类型对不上，提交期直接 node_errors，这一档不用（插件不猜参数含义）` };
			}
		}
		if (combo !== null && typeof value === "string" && !combo.some((opt) => String(opt) === value)) {
			notes.push(`${classType} 的「${name}」取值表里没有 ${JSON.stringify(value)}（这台机器给的是 ${combo.slice(0, 8).map((opt) => JSON.stringify(opt)).join(" / ")}），这一项没写进去，由节点自己的缺省决定`);
			continue;
		}
		const range = chainNumberRange(def);
		if (range !== null && typeof value === "number") {
			if (Number.isFinite(range.min) && value < range.min) {
				notes.push(`${classType} 的「${name}」不接受 ${value}（该 widget 下限 ${range.min}），这一项没写进去`);
				continue;
			}
			if (Number.isFinite(range.max) && value > range.max) {
				notes.push(`${classType} 的「${name}」不接受 ${value}（该 widget 上限 ${range.max}），这一项没写进去`);
				continue;
			}
		}
		widgets[name] = value;
	}
	// 灰边的硬前提：这台机器上的这个类能填纯灰。填不出灰就不要增链 —— 需求⑤ 的减灰句会变成假话，
	// 用户看到的就是一圈羽化边缘被当成「灰色区域」重绘（core ImagePadForOutpaint 就是这么被排除的）。
	if (!declared.has(spec.colorInput)) {
		return { ok: false, reason: `${classType} 没有「${spec.colorInput}」这类外补颜色输入：补出来的边不是纯灰，减灰句「${GRAY_CLAUSE}」会落空` };
	}
	if (Object.prototype.hasOwnProperty.call(spec.widgets, "pad_mode") && !Object.prototype.hasOwnProperty.call(widgets, "pad_mode")) {
		return { ok: false, reason: `${classType} 的填充模式取值表里没有 color：外补不会走纯色档，补出来的边不是纯灰，减灰句会落空` };
	}
	if (!Object.prototype.hasOwnProperty.call(widgets, spec.colorInput)) {
		return { ok: false, reason: `${classType} 的「${spec.colorInput}」在这台机器上写不进 ${PAD_COLOR}（取值表或区间不认），外补底色不可控` };
	}
	return { ok: true, class_type: classType, level: spec.level, imageInput: spec.imageInput, maskInput: spec.maskInput, colorInput: spec.colorInput, widgets, notes };
}

/** 增链元数据的最小形状核对（撤销与「这条链条还在不在」都靠它；不认的形状一律不当链处理）。 */
export function chainStampShape(stamp) {
	if (!stamp || typeof stamp !== "object" || Array.isArray(stamp)) return { ok: false, reason: "增链元数据不是一个对象" };
	if (stamp.pluginMade !== true) return { ok: false, reason: "增链元数据没有 pluginMade:true（不是插件注入的链，插件不动）" };
	for (const key of ["addedAt", "boardClass", "boardId", "level"]) {
		if (typeof stamp[key] !== "string" || stamp[key] === "") return { ok: false, reason: `增链元数据缺 ${key}` };
	}
	if (!Array.isArray(stamp.inserted) || stamp.inserted.length === 0 || stamp.inserted.some((id) => typeof id !== "string" || id === "")) {
		return { ok: false, reason: "增链元数据的 inserted 不合法" };
	}
	if (!OUTPAINT_CHAIN_CARRIERS.includes(stamp.carrier)) return { ok: false, reason: `增链元数据的 carrier 不是 ${OUTPAINT_CHAIN_CARRIERS.join("/")} 之一` };
	if (!Array.isArray(stamp.edges)) return { ok: false, reason: "增链元数据缺 edges 数组" };
	for (const edge of stamp.edges) {
		if (!edge || typeof edge !== "object") return { ok: false, reason: "增链元数据里有一条边不是对象" };
		if (typeof edge.node !== "string" || typeof edge.input !== "string" || edge.input === "") return { ok: false, reason: "增链元数据里有一条边缺 node/input" };
		if (edge.literal === true) {
			// 情形 (b) 的宽高原本是字面 widget：撤销要能把原值一字不差写回去，所以原值得存进元数据。
			const literal = edge.wasLiteral;
			if (typeof literal === "number" ? !Number.isFinite(literal) : typeof literal !== "string" || literal === "") {
				return { ok: false, reason: "增链元数据里有一条字面输入边缺可复原的 wasLiteral" };
			}
			continue;
		}
		if (!Array.isArray(edge.was) || edge.was.length < 2 || (typeof edge.was[0] !== "string" && typeof edge.was[0] !== "number")) {
			return { ok: false, reason: "增链元数据里有一条边缺可复原的 was" };
		}
		if (typeof edge.was[1] !== "number" || !Number.isFinite(edge.was[1])) {
			return { ok: false, reason: "增链元数据里有一条边的 was 槽位不是数字" };
		}
	}
	if (typeof stamp.sourceKind !== "string" || stamp.sourceKind === "") return { ok: false, reason: "增链元数据缺 sourceKind（撤销要把 kind 还回去）" };
	return { ok: true, reason: null };
}

/** 元数据与图是否还互相对得上（用户手改过图、或从别处拷来的条目，都可能让元数据过期）。 */
export function chainStampCoherent(graph, stamp) {
	const shape = chainStampShape(stamp);
	if (shape.ok !== true) return { ok: false, reason: shape.reason };
	for (const id of stamp.inserted) {
		if (!Object.prototype.hasOwnProperty.call(graph ?? {}, id)) return { ok: false, reason: `增链注入的节点 #${id} 不在图里（图被手改过？）` };
	}
	if (!Object.prototype.hasOwnProperty.call(graph ?? {}, stamp.boardId)) return { ok: false, reason: `增链画板 #${stamp.boardId} 不在图里` };
	if (classOf(graph[stamp.boardId]) !== stamp.boardClass) {
		return { ok: false, reason: `增链画板 #${stamp.boardId} 的节点类是 ${classOf(graph[stamp.boardId])}，元数据写的是 ${stamp.boardClass}` };
	}
	for (const edge of stamp.edges) {
		if (!Object.prototype.hasOwnProperty.call(graph ?? {}, edge.node)) return { ok: false, reason: `增链改写过的那条边的宿主节点 #${edge.node} 不在图里` };
	}
	return { ok: true, reason: null };
}

/**
 * 只读勘探（analyze 与 materializeOutpaintChain 共用；不碰图、不联网）：
 * 这张图能不能增链、落在哪条边、尺寸走哪种载体、认不出来的话卡在哪一步。
 */
export function analyzeOutpaintChain(graph) {
	const kit = detectOutpaintKit(graph);
	if (kit.detected) {
		return {
			chainable: false,
			alreadyChained: true,
			level: kit.level,
			boardNode: kit.boardId ?? null,
			mainImages: [],
			edge: null,
			candidates: [],
			carrier: null,
			problems: [],
			notes: [...kit.notes],
		};
	}
	const mainImages = chainMainImageIds(graph);
	const problems = [];
	if (mainImages.length === 0) problems.push("图里没有 class 为 LoadImage 的主图节点：增链的落点是「主图 → 生成节点」的那条图像边，没有主图就无从下手");
	let edge = null;
	let root = null;
	let reach = null;
	let candidates = [];
	for (const id of mainImages) {
		const from = chainForwardClosure(graph, id);
		const edges = chainConsumerEdges(graph, from);
		if (edges.length > 0) {
			edge = edges[0];
			root = id;
			reach = from;
			candidates = edges;
			break;
		}
	}
	if (edge === null && problems.length === 0) {
		problems.push(`认不出「主图进生成节点」的图像边：主图 LoadImage #${mainImages.join(" / #")} 的下游里，没有 ${CHAIN_CONSUMER_CLASS_RE.source} 这类节点的图像输入接在这条链上（增链只改这一条边，不猜别的接法）`);
	}
	const carrier = edge === null ? null : chainSizeCarrierPlan(graph, graph[edge.node]);
	const untouched = edge === null ? [] : chainUntouchedSiblings(graph, [root, edge.src], edge);
	return {
		// 尺寸载体够不着（case "none"）不算「不能增链」：补边本身仍然成立，只是画布尺寸交给用户绑
		// canvas_width/canvas_height 或保持作者留下的尺寸 —— note 会说清，回执里也有落点表。
		chainable: edge !== null,
		alreadyChained: false,
		level: null,
		boardNode: null,
		mainImages,
		mainImageRoot: root,
		otherMainImages: edge === null ? [] : mainImages.filter((id) => id !== root),
		edge,
		reach: reach === null ? [] : [...reach],
		candidates,
		carrier,
		untouched,
		maskSpine: chainMaskSpineHint(graph),
		problems,
		notes: [],
	};
}

/**
 * 增链的执行体（保存期固化）。graph 不被改动，改动过的图在返回值的 graph 里。
 * @param graph API 图
 * @param options.objectInfo  { classType -> /object_info 的节点定义 | null（这台机器没有这个类） }；缺 → 不注入
 * @param options.boardClass  用户/面板指定要用哪一档画板（档序之外的显式选择）
 * @param options.sourceKind  撤销时把 kind 还回去的分类（缺省 "edit"：上传到扩图分类的普通编辑图）
 * @returns {{changed:boolean, alreadyChained:boolean, graph?:object, chain?:object, board:object|null,
 *            carrier:object|null, inserted:string[], edges:object[], notes:string[], problems:string[]}}
 */
export function materializeOutpaintChain(graph, options = {}) {
	const result = { changed: false, alreadyChained: false, level: null, board: null, carrier: null, inserted: [], edges: [], chain: null, notes: [], problems: [] };
	const plan = analyzeOutpaintChain(graph);
	if (plan.alreadyChained) {
		result.alreadyChained = true;
		result.level = plan.level;
		// 已经增过链（或用户自带外补链）：把**没动过**的那张图也还回去，回执才能逐字节证明「一个字节都没改」。
		result.graph = graph;
		const authoredBoard = plan.boardNode ?? null;
		result.board = authoredBoard === null ? null : { node: authoredBoard, class: classOf(graph?.[authoredBoard]), level: plan.level };
		result.notes = [...plan.notes, "图里已经有外补画板（用户自带外补链或已经增过链）：这次一个字节都没改"];
		return result;
	}
	if (plan.problems.length > 0) {
		result.problems = [...plan.problems];
		return result;
	}
	// 画板档位：必须由真机 /object_info 读数说话（纪律 3）。读数缺失 = 不能增链，而不是「赌一把」。
	const objectInfo = options.objectInfo && typeof options.objectInfo === "object" ? options.objectInfo : null;
	if (objectInfo === null) {
		result.problems = ["没有 ComfyUI /object_info 读数：增链前必须确认画板节点类在这台 ComfyUI 上真实存在（插件不凭印象注入节点类）"];
		return result;
	}
	const asked = typeof options.boardClass === "string" ? options.boardClass.trim() : "";
	if (asked !== "" && !Object.prototype.hasOwnProperty.call(CHAIN_BOARD_SPECS, asked)) {
		result.problems = [`不支持的画板类 ${JSON.stringify(asked)}：插件只有 ${Object.keys(CHAIN_BOARD_SPECS).join(" / ")} 两档配方`];
		return result;
	}
	const wanted = asked === "" ? [...OUTPAINT_CHAIN_BOARD_CLASSES] : [asked];
	let verdict = null;
	const boardNotes = [];
	for (const classType of wanted) {
		const info = Object.prototype.hasOwnProperty.call(objectInfo, classType) ? objectInfo[classType] : undefined;
		if (info === undefined) {
			boardNotes.push(`${classType}：/object_info 没有这一项的读数（查询失败或这台 ComfyUI 没响应）`);
			continue;
		}
		if (info === null) {
			boardNotes.push(`${classType}：这台 ComfyUI 没有这个节点类`);
			continue;
		}
		const v = chainBoardVerdict(classType, info);
		if (v.ok !== true) {
			boardNotes.push(v.reason);
			continue;
		}
		verdict = v;
		break;
	}
	if (verdict === null) {
		result.problems = [
			`两档外补画板都不适用于这张图（档序 ${OUTPAINT_CHAIN_BOARD_CLASSES.join(" → ")}）：${boardNotes.join("；")}`,
			"增链需要一台能补出纯灰边的画板节点；两档都不在或都缺关键输入时，插件拒绝增链而不是把一张跑不通的图存成扩图条目（请安装 Goohaitools / KJNodes，或改用带外补画板的导出包）",
		];
		return result;
	}
	const carrierPlan = plan.carrier;
	let carrierCase = carrierPlan.case;
	let carrierClassInfo = null;
	const downgradeNotes = [];
	if (carrierCase === "GetImageSize") {
		carrierClassInfo = Object.prototype.hasOwnProperty.call(objectInfo, OUTPAINT_CHAIN_CARRIER_CLASS) ? objectInfo[OUTPAINT_CHAIN_CARRIER_CLASS] : undefined;
		if (!carrierClassInfo || typeof carrierClassInfo !== "object") {
			downgradeNotes.push(`这台 ComfyUI 查不到 ${OUTPAINT_CHAIN_CARRIER_CLASS} 节点类（/object_info），尺寸载体不注入：这次增链只补边、不改画布尺寸`);
			carrierCase = "none";
		}
	}

	const out = structuredClone(graph);
	const edge = plan.edge;
	const boardId = chainFreeId(out, OUTPAINT_CHAIN_BOARD_ID);
	const boardInputs = { [verdict.imageInput]: [edge.was, edge.slot], ...verdict.widgets };
	out[boardId] = {
		class_type: verdict.class_type,
		inputs: boardInputs,
		_meta: { title: "dsh-comfyui 扩图增链画板（0.9.6 需求①）" },
	};
	const inserted = [boardId];
	const rewired = [{ node: edge.node, input: edge.input, was: [edge.was, edge.slot] }];
	out[edge.node].inputs[edge.input] = [boardId, 0];

	// 情形 (a)：尺寸节点的图像输入改接到画板之后。
	if (carrierCase === "linked") {
		rewired.push({ node: carrierPlan.node, input: carrierPlan.sizeImageInput, was: carrierPlan.wasWas });
		out[carrierPlan.node].inputs[carrierPlan.sizeImageInput] = [boardId, 0];
	}
	// 情形 (b)：注入 GetImageSize(画板)，把字面宽高换成连线（输出槽按该机器上的 output_name 认，认不出退回 0/1）。
	let sizeId = null;
	let literalBefore = null;
	if (carrierCase === "GetImageSize") {
		sizeId = chainFreeId(out, OUTPAINT_CHAIN_SIZE_ID);
		out[sizeId] = {
			class_type: OUTPAINT_CHAIN_CARRIER_CLASS,
			inputs: { image: [boardId, 0] },
			_meta: { title: "dsh-comfyui 扩图增链：画布尺寸（GetImageSize）" },
		};
		inserted.push(sizeId);
		const targetNode = carrierPlan.onConsumer === true ? edge.node : carrierPlan.node;
		const slots = chainSizeOutputSlots(carrierClassInfo);
		literalBefore = {
			width: out[targetNode].inputs[carrierPlan.widthInput],
			height: out[targetNode].inputs[carrierPlan.heightInput],
		};
		rewired.push({ node: targetNode, input: carrierPlan.widthInput, literal: true, wasLiteral: literalBefore.width });
		rewired.push({ node: targetNode, input: carrierPlan.heightInput, literal: true, wasLiteral: literalBefore.height });
		out[targetNode].inputs[carrierPlan.widthInput] = [sizeId, slots.width];
		out[targetNode].inputs[carrierPlan.heightInput] = [sizeId, slots.height];
	}

	const notes = [...boardNotes, ...downgradeNotes];
	if (verdict.level === "core-pad") {
		notes.push(`${verdict.class_type} 只有按像素补边（left/right/top/bottom），没有比例或目标宽高模式：ratio 模式由插件在运行期换算成四边像素再写进去（planOutpaintGraph 的 core-pad 分支），这条档位下「比例」不是节点原生参数`);
	}
	// 情形 (a) 会顺带改接尺寸节点的图像输入，那条不该出现在「一根没动」的名单里。
	const repointedKeys = new Set(rewired.map((entry) => `${entry.node}.${entry.input}`));
	const untouched = plan.untouched.filter((line) => !repointedKeys.has(line.split(" ← ")[0]));
	if (untouched.length > 0) {
		notes.push(`主图链上还有 ${untouched.length} 条出边保持原图，插件一根没动（0.9.1 的 R5 教训：颜色参照 / 对比图必须跟着原图，接到补灰画布上整张图会染色）：${untouched.join("、")}`);
	}
	if (Array.isArray(plan.otherMainImages) && plan.otherMainImages.length > 0) {
		notes.push(`图里还有 ${plan.otherMainImages.length} 张 LoadImage（#${plan.otherMainImages.join(" / #")}）没有当主图：它们的图像槽保持原接法，增链只认排在最前的那张主图（排名口径同 autoBind R1：标题尾号 → 节点 id）`);
	}
	if (plan.maskSpine.length > 0) {
		notes.push(`图里已有一条蒙版链（${plan.maskSpine.join("、")}），画板 ${boardId} 的「${verdict.maskInput}」没有接它：蒙版语义通常是「要重绘的区域」，而外补蒙版的口径是 1=外补区（recon B1:167-168），极性不同，插件不合并；外补蒙版请在扩图表单里现画（运行期上传后接进这个输入）`);
	}
	if (carrierCase === "none" && typeof carrierPlan.note === "string") notes.push(carrierPlan.note);
	if (carrierCase === "linked") notes.push(carrierPlan.note);
	if (carrierCase === "GetImageSize") {
		const targetNode = carrierPlan.onConsumer === true ? edge.node : carrierPlan.node;
		notes.push(`尺寸载体（情形 b）：注入 ${OUTPAINT_CHAIN_CARRIER_CLASS}(#${boardId})，把 #${targetNode} 的 ${carrierPlan.widthInput}/${carrierPlan.heightInput} 从字面值 ${JSON.stringify(literalBefore?.width)}/${JSON.stringify(literalBefore?.height)} 改成连线；原值已记进增链元数据，撤销会原样写回`);
	}
	if (plan.candidates.length > 1) {
		notes.push(`主图到生成节点有 ${plan.candidates.length} 条候选图像边，插件按节点 id 升序取了第一条 ${edge.node}.${edge.input} ← ${edge.src}.${edge.slot}，其余保持原接法：${plan.candidates.slice(1).map((c) => `${c.node}.${c.input} ← ${c.src}.${c.slot}`).join("、")}`);
	}

	const chain = {
		addedAt: new Date().toISOString(),
		boardClass: verdict.class_type,
		boardId,
		level: verdict.level,
		inserted,
		carrier: carrierCase,
		edges: rewired,
		sourceKind: typeof options.sourceKind === "string" && options.sourceKind !== "" ? options.sourceKind : "edit",
		pluginMade: true,
	};
	return {
		changed: true,
		alreadyChained: false,
		level: verdict.level,
		graph: out,
		chain,
		board: { node: boardId, class: verdict.class_type, level: verdict.level },
		carrier: { case: carrierCase, node: carrierCase === "GetImageSize" ? sizeId : carrierPlan.node ?? null, widthInput: carrierPlan.widthInput ?? null, heightInput: carrierPlan.heightInput ?? null, target: carrierCase === "GetImageSize" ? (carrierPlan.onConsumer === true ? edge.node : carrierPlan.node) : null },
		inserted,
		edges: rewired,
		notes,
		problems: [],
	};
}

/** GetImageSize 的输出槽：core 节点固定 (WIDTH, HEIGHT, MASK)，但按该机器的 output_name 认更稳（认不出退回 0/1）。 */
function chainSizeOutputSlots(info) {
	const names = Array.isArray(info?.output_name) ? info.output_name.map(String) : [];
	const w = names.findIndex((name) => /^width$/i.test(name));
	const h = names.findIndex((name) => /^height$/i.test(name));
	return { width: w >= 0 ? w : 0, height: h >= 0 ? h : 1 };
}

/** 注入节点的空 id：缺省 id 撞上已有节点（手改过的图里可能已经有 dsh_outpaint_* 之类）就加序号。 */
function chainFreeId(graph, base) {
	if (!Object.prototype.hasOwnProperty.call(graph ?? {}, base)) return base;
	for (let n = 2; n < 1000; n += 1) {
		const candidate = `${base}_${n}`;
		if (!Object.prototype.hasOwnProperty.call(graph, candidate)) return candidate;
	}
	return `${base}_${Date.now()}`;
}

/**
 * 撤销增链（T1 §2.6 场景 G）：删掉注入的节点、把记下来的边原样接回去，kind 还回 sourceKind。
 * 元数据不合法或跟图对不上时**什么都不动**（changed:false + problems），绝不凭印象删节点。
 */
export function undoOutpaintChain(graph, stamp) {
	const shape = chainStampShape(stamp);
	if (shape.ok !== true) return { changed: false, removed: [], restored: [], problems: [`撤销中止：${shape.reason}`], kind: null };
	const coherent = chainStampCoherent(graph, stamp);
	if (coherent.ok !== true) return { changed: false, removed: [], restored: [], problems: [`撤销中止：增链元数据与图对不上 —— ${coherent.reason}`], kind: null };
	const out = structuredClone(graph);
	const restored = [];
	for (const edge of stamp.edges) {
		const node = out[edge.node];
		if (!node || !node.inputs || typeof node.inputs !== "object") continue; // chainStampCoherent 已经保证节点在，这条只是兜底
		if (edge.literal === true) {
			// 情形 (b)：宽高原本是字面 widget，原值存在 wasLiteral 里 ⇒ 原样写回（§2.6 场景 G 的逐字节相同）。
			node.inputs[edge.input] = edge.wasLiteral;
			restored.push(`${edge.node}.${edge.input}（原为字面 widget ${JSON.stringify(edge.wasLiteral)}，已原样写回）`);
			continue;
		}
		node.inputs[edge.input] = [edge.was[0], edge.was[1]];
		restored.push(`${edge.node}.${edge.input} ← ${edge.was[0]}.${Number(edge.was[1]) || 0}`);
	}
	const removed = [];
	for (const id of stamp.inserted) {
		if (!Object.prototype.hasOwnProperty.call(out, id)) continue;
		delete out[id];
		removed.push(id);
	}
	const problems = [];
	if (stamp.edges.some((edge) => edge.literal === true)) {
		problems.push("尺寸载体那一档（GetImageSize）改写的是字面 widget（宽/高）：撤销已把元数据里存的原值原样写回，但用户若在编辑器里改过那些值，原样性以元数据为准（不是编辑器里那次改动）");
	}
	/* F2（修复轮 2）：撤销把情形 (b) 的字面控件原样复原了，但**没有**自动补回表单旋钮 —— 被摘掉的 ph 名单
	   不在元数据里（要存它得扩 lib/workflows.js 的元数据校验，超出本卡范围），所以这里点名让人重新绑，
	   而不是留一个「控件回来了但旋钮没了」的静默落差。 */
	const notes = [];
	if (stamp.edges.some((edge) => edge.literal === true)) {
		notes.push("这些控件从连线改回了字面 widget（原值按元数据原样写回）：它们原来若有表单旋钮，增链时已被插件摘掉，而那份名单没有存进增链元数据 ⇒ 撤销不自动补绑定，请在编辑器里重新绑定（或让 analyze / autoBind 重新算一遍）");
	}
	notes.push(`kind 已还回 ${stamp.sourceKind}：图文件跟着分类走，面板按分类分页时要切回 ${stamp.sourceKind} 那一页才看得到它`);
	return { changed: true, graph: out, removed, restored, notes, kind: stamp.sourceKind, problems };
}

/** /object_info 的增链读数：两档画板 + 尺寸载体类。只缓存成功（跟 lib/runtime.js:166 的 AV 探针同一口径）。 */
const CHAIN_BOARD_PROBE_TTL_MS = 60_000;
const chainBoardProbeCache = new Map(); // baseUrl -> { at, options }

export const clearChainBoardProbeCache = () => chainBoardProbeCache.clear();

export function chainBoardProbeClasses() {
	// 0.9.9 需求①：向内扩的预裁节点搭同一趟读数（同一份 60s 缓存），省一次往返。
	return [...OUTPAINT_CHAIN_BOARD_CLASSES, OUTPAINT_CHAIN_CARRIER_CLASS, ...OUTPAINT_PRECROP_CLASSES];
}

/** 这一档画板的向内裁要不要插件注入预裁节点（core-pad / ImagePadKJ：节点自己只吃 ≥0）。 */
export function variantNeedsPreCrop(variant) {
	return VARIANT_PAD_RULES[variant]?.preCrop === true;
}

/**
 * 这一档、这一趟，向内裁究竟由谁来裁：插件在画板上游插核心 `ImageCrop`（true），还是画板节点自己裁（false）。
 * 0.9.9 需求① 只在 `preCrop:true` 的 core-pad 档预裁。0.9.11 复测② D6（队长 2026-12-24）把孤海 `visual` 档
 * 也接上同一条路 —— 只要这台 ComfyUI 有核心 `ImageCrop`（`cropNodeReady === true`），或者这一趟压根没取读数
 * （`undefined`：核心节点绝大多数 ComfyUI 自带，按 core-pad 同一口径照常注入并留 note）。
 * 为什么这一步能治「向内扩之后成图和原图无关」（用户 0.9.11 复测②）：visual 档下游那颗裁剪节点吃的就是
 * 画板自己造的补边遮罩（`cropInputsComeFromBoard` :2070），四边含负数时那条带会退化，GH 遮罩裁剪按
 * 「纯白像素总数 < ${GH_MASK_WHITE_FLOOR}」把整张遮罩换成全白（遮罩裁剪V2.py:211-213）⇒ 裁框 = 整块画布
 * ⇒ 模型重绘整张 ⇒ `GH_CropRestore` 按全白遮罩整张贴回 ⇒ 原图一个像素不剩。预裁之后写进画板的四边永远 ≥0，
 * 那条带是非退化的向外带 ⇒ 贴回按「遮罩黑处留原图」逐像素守恒（混合内扩 + 外扩也保住原图区）。
 * `cropNodeReady === false`（确定缺 `ImageCrop`/`CropMask`）时退回节点自裁的老语义，不新增拒绝。
 */
function variantUsesPreCrop(variant, options) {
	if (variantNeedsPreCrop(variant)) return true;
	return variant === "visual" && (options === null || options === undefined ? true : options.cropNodeReady !== false);
}

/** 这次的四边里有没有向内裁的负数（要不要预裁 / 要不要探 ImageCrop）。 */
export function outpaintHasInnerCrop(geometry) {
	const pads = geometry?.padsPx;
	return pads !== null && pads !== undefined && PAD_KEYS.some((key) => Number(pads[key]) < 0);
}

/**
 * 预裁要的核心节点在这台机器上齐不齐：`true` 都有 / `false` 确定缺（/object_info 回了 404）/
 * `null` 不能断定（这一趟没探过，或那一条读数没拿到 ⇒ 不谎报）。
 * @param {Record<string, object|null>|undefined} options probeChainBoards 的 `options`
 */
export function precropNodesAvailable(options) {
	if (options === null || options === undefined) return null;
	const seen = OUTPAINT_PRECROP_CLASSES.map((classType) => options[classType]);
	if (seen.some((value) => value === null)) return false;
	if (seen.some((value) => value === undefined)) return null;
	return true;
}

/**
 * never throws：{ok, options:{classType: 定义|null}, errors:string[], fromCache}。
 * options 里出现过的类是**确定答案**（定义或 null=这台机器没有这个类）；网络/解析失败的类不进 options。
 */
export async function probeChainBoards(baseUrl, opts = {}) {
	const base = String(baseUrl ?? "").trim().replace(/\/+$/, "");
	if (base === "") return { ok: false, options: {}, errors: ["没有配置 ComfyUI 地址：插件无法确认画板节点类是否存在"], fromCache: false };
	const cached = chainBoardProbeCache.get(base);
	if (cached && Date.now() - cached.at < CHAIN_BOARD_PROBE_TTL_MS) return { ok: true, options: { ...cached.options }, errors: [], fromCache: true };
	const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 5_000;
	const fetchImpl = typeof opts.fetchImpl === "function" ? opts.fetchImpl : globalThis.fetch;
	const options = {};
	const errors = [];
	for (const classType of chainBoardProbeClasses()) {
		let response = null;
		try {
			response = await fetchImpl(`${base}/object_info/${encodeURIComponent(classType)}`, { method: "GET", signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
		} catch (error) {
			errors.push(`/object_info/${classType} 读不到：${error?.message ?? String(error)}`);
			continue;
		}
		if (!response?.ok) {
			// ComfyUI 的 /object_info/<类> 对不存在的类就是回 404：这是「这台机器没有这个节点类」的**确定答案**，
			// 不是读不到。记成 null（而不是错误），档位降级与「两档都缺 → 400」才有依据；
			// 真正的读不到（连不上 / 5xx / 非 JSON）仍然不进 options，那条路只能拒绝注入。
			if (response?.status === 404) {
				options[classType] = null;
				continue;
			}
			errors.push(`/object_info/${classType} 返回 ${response?.status ?? "无响应"}`);
			continue;
		}
		let parsed = null;
		try {
			const text = await response.text();
			parsed = text ? JSON.parse(text) : null;
		} catch {
			errors.push(`/object_info/${classType} 返回的不是 JSON`);
			continue;
		}
		options[classType] = parsed && typeof parsed === "object" && parsed[classType] ? parsed[classType] : null;
	}
	if (Object.keys(options).length === 0) return { ok: false, options: {}, errors, fromCache: false };
	chainBoardProbeCache.set(base, { at: Date.now(), options });
	return { ok: true, options, errors, fromCache: false };
}

/** analyze 响应的 outpaintKit 摘要（只读、不联网；T1 §2.4）。chainAutoAddable 是图上的判断，档位是否可用要 /object_info，留给保存/增链那一步。 */
export function outpaintKitSummary(graph) {
	const kit = detectOutpaintKit(graph);
	const plan = analyzeOutpaintChain(graph);
	return {
		detected: kit.detected,
		level: kit.level,
		boardNode: kit.boardId,
		cropNode: kit.cropId,
		restoreNode: kit.restoreId,
		encoderNode: kit.encoderId,
		scaleNode: kit.scaleId,
		chainAutoAddable: plan.chainable === true && plan.problems.length === 0,
		chainBlockReason: plan.problems.length > 0 ? plan.problems[0] : null,
		chainBoardClasses: [...OUTPAINT_CHAIN_BOARD_CLASSES],
	};
}

/* ------------------------------------------------------------------ 剪链 + 直插 */

/**
 * 剪掉喂给某个输入的整条上游链，但绝不剪投递链上的节点、也绝不剪还有「链外非展示消费者」
 * 的节点 —— 直接复用 workflows.js 里改写链同一套 guard（cutSetFromClosure），两条剪链路径
 * 对「哪些节点还有用」的判断必须一致。exceptLinks 把正要改接的那根线当成已经不在了。
 * t7 F4：exceptLinks 要点名**这个生产者连向目标节点的全部连线**，不能只点一条 —— 真图的
 * 39 数学运算_孤海 扇出到同一个目标的四个输入（24 GH_MaskCropV2 的 扩展系数上/下 ← ["39",1]、
 * 扩展系数左/右 ← ["39",3]）。只点一条的话，没点名的那几根线会把 39 保护下来，cut 变成空集，
 * 四条 widget 写入全被跳过，回执里却写着「已钉成 1.0」。
 * 但**不能**把「目标从闭包里任何节点取的线」都列进去：24.图像 ← 49（画板本身就在 39 的上游闭包里），
 * 假装这根线不存在就会把画板连同 LoadImage 一起剪掉。所以只按 `String(value[0]) === producerId` 收窄。
 */
function cutChainForInput(graph, targetId, inputName, startId) {
	const closure = upstreamClosure(graph, startId);
	const producerId = String(startId);
	const except = [];
	for (const [name, value] of Object.entries(objectInputs(graph[targetId] ?? {}))) {
		if (isLink(value) && String(value[0]) === producerId) except.push({ node: targetId, input: name });
	}
	if (except.every((link) => link.input !== inputName)) except.push({ node: targetId, input: inputName });
	return cutSetFromClosure(graph, closure, except);
}

/* ------------------------------------------------------------------ 裁剪扩展系数（t2 R1，docs/0.9.1-outpaint-recon.md §4） */

/** 插件注入的每边扩展系数节点（PrimitiveFloat）的 id 前缀。 */
export const OUTPAINT_FACTOR_INJECT_PREFIX = "dsh_outpaint_factor_";
/** 0.9.1 起注入系数用的节点类：widget 自己声明 max=3.0（遮罩裁剪V2.py INPUT_TYPES:17-20），单边扩图要 8.0 ⇒ 只能连线注入。 */
export const OUTPAINT_FACTOR_CLASS = "PrimitiveFloat";
const FACTOR_INPUT_RE = /^扩展系数/;
/** 四条边的插件内部键 ↔ 节点输入名后缀 ↔ 「该边还差多少像素才够到画布边」。 */
const FACTOR_SIDES = [
	{ key: "top", suffix: "上", needed: (bbox, canvas) => bbox.minY },
	{ key: "bottom", suffix: "下", needed: (bbox, canvas) => canvas.height - 1 - bbox.maxY },
	{ key: "left", suffix: "左", needed: (bbox, canvas) => bbox.minX },
	{ key: "right", suffix: "右", needed: (bbox, canvas) => canvas.width - 1 - bbox.maxX },
];
const FACTOR_KEYS = FACTOR_SIDES.map((side) => side.key);

/** 输入名 → 边（按后缀认，认不出返回 null：版本改名时按最大系数兜，多裁到边是安全的）。 */
function factorSideKeyOf(name) {
	for (const side of FACTOR_SIDES) {
		if (String(name).endsWith(side.suffix)) return side.key;
	}
	return null;
}

/**
 * 遮罩 bbox：按**插件自己写进画板的像素 pads** 反推，口径 = 画布去掉原图内框后剩下的那圈补边带
 * （画板遮罩 1=外补区，见 :1184 那条口径注释）。四边都补时 bbox == 画布；只补一条边时 bbox 就只有那条带。
 * 任一 pad 为负（向内裁）时这个模型不再成立 → 返回 null，调用方走「覆盖整块画布」的兜底档。
 */
export function outpaintMaskBBox(padsPx, canvas) {
	if (canvas === null || canvas === undefined || padsPx === null || padsPx === undefined) return null;
	const w = Number(canvas.width);
	const h = Number(canvas.height);
	if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) return null;
	const pads = {};
	for (const key of ["left", "right", "top", "bottom"]) {
		const value = Number(padsPx[key]);
		if (!Number.isInteger(value)) return null;
		pads[key] = value;
		if (pads[key] < 0) return null;
	}
	if (pads.left === 0 && pads.right === 0 && pads.top === 0 && pads.bottom === 0) {
		// 四边都不补：画板遮罩整张为 0，GH 那边「纯白像素 < 10 就换成全 1 遮罩」（遮罩裁剪V2.py:211-213）
		// ⇒ bbox = 整块画布，裁剪框本来就是画布，四边系数给 1 才对（别退到兜底档）。
		return { minX: 0, maxX: w - 1, minY: 0, maxY: h - 1 };
	}
	return {
		minX: pads.left > 0 || pads.top > 0 || pads.bottom > 0 ? 0 : w - pads.right,
		maxX: pads.right > 0 || pads.top > 0 || pads.bottom > 0 ? w - 1 : pads.left - 1,
		minY: pads.top > 0 || pads.left > 0 || pads.right > 0 ? 0 : h - pads.bottom,
		maxY: pads.bottom > 0 || pads.left > 0 || pads.right > 0 ? h - 1 : pads.top - 1,
	};
}

/**
 * 每边该给多大的扩展系数。节点那侧的算术（遮罩裁剪V2.py:227-249）：
 *   扩展量X = int(遮罩最短边 × (扩展系数X − 1))，再夹在画布边界内 ⇒ 要裁剪框够到画布边，就得
 *   int(shortSide × (f − 1)) ≥ 该边到画布边的距离 ⇒ f = 1 + ceil(needed / shortSide)。
 * `shortSide` = bbox 的短边（节点取的是 遮罩宽/高 的较小值 :231），下限 1（单像素带时节点那边也是 1）。
 * 返回 {bbox, bboxWidth, bboxHeight, shortSide, needed, factors, cropBox} —— cropBox 是按上面复算出的
 * 裁剪框（夹到画布内），R2 的「回执声称的 latent 是不是真的」就看它等不等于画布。
 */
export function outpaintExpansionFactors(padsPx, canvas) {
	const bbox = outpaintMaskBBox(padsPx, canvas);
	if (bbox === null) return null;
	const bboxWidth = bbox.maxX - bbox.minX + 1;
	const bboxHeight = bbox.maxY - bbox.minY + 1;
	if (bboxWidth <= 0 || bboxHeight <= 0) return null;
	const shortSide = Math.max(1, Math.min(bboxWidth, bboxHeight));
	const needed = {};
	const factors = {};
	for (const side of FACTOR_SIDES) {
		const need = Math.max(0, side.needed(bbox, canvas));
		needed[side.key] = need;
		factors[side.key] = 1 + Math.ceil(need / shortSide);
	}
	return {
		bbox,
		bboxWidth,
		bboxHeight,
		shortSide,
		needed,
		factors,
		cropBox: cropBoxOfFactors(factors, bbox, canvas),
	};
}

/** 兜底档（pads 未知 / 客户端蒙版 / keepKit=false）：系数大到「不管 bbox 在哪，裁剪框都被夹成整块画布」。 */
export function outpaintCoverCanvasFactors(canvas) {
	if (canvas === null || canvas === undefined) return null;
	const w = Number(canvas.width);
	const h = Number(canvas.height);
	if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) return null;
	// 最坏情形是 bbox 短边 = 1（单像素带），此时扩展量 = 1 × (f − 1) = f − 1，要 ≥ 画布长边 − 1。
	const factor = Math.max(w, h);
	const factors = {};
	for (const key of FACTOR_KEYS) factors[key] = factor;
	return factors;
}

/* ---- 0.9.10 需求⑧（R8）：画板那条「外补带」本身 ----
   用户报告：向内扩（四边给负数）跑完，成图里一个原图像素都没有。根因不在缩放，而在遮罩：
   GH 的遮罩裁剪拿到的遮罩就是画板那条外补带（1=外补区），带为空 ⇒ 遮罩整张为黑 ⇒
   `纯白像素总数 < 10` 把黑遮罩整张换成全白（Goohaitools 的 nodes/遮罩裁剪V2.py:211-213）
   ⇒ 裁剪框 = 整块画布 ⇒ 模型重绘整张，回填节点按全画布遮罩把重绘结果整张贴回。
   下面三个量（白像素下限 / 每条带的宽度 / 带的面积）是这条链上唯一需要新事实的地方，
   不改 outpaintMaskBBox 的签名与它那套有符号 pads 的口径（0.9.1 的纯函数钉照旧）。 */

/** GH 遮罩裁剪换全白遮罩的白像素下限（遮罩裁剪V2.py:211-213 的字面常数）。 */
export const GH_MASK_WHITE_FLOOR = 10;

/**
 * 画板那条外补带的每边宽度。向内的负边距不产生带：孤海外补画板先把原图裁掉再拼画布
 * （外补画板（可视化）.py:139-148），core-pad / extend-canvas 那两档 0.9.9 起由上游预裁节点裁掉
 * （planInnerCrop 把裁掉的量转进 ≥0 的 boardPads）⇒ 两种落点最后写进画板的都是「向外的那几条」，
 * 带宽 = max(0, pad)。pads 读不出（非整数 / 缺席）⇒ null，调用方按未知处理，不猜。
 */
export function outpaintBandPads(padsPx) {
	if (padsPx === null || padsPx === undefined) return null;
	const pads = {};
	for (const key of PAD_KEYS) {
		const value = Number(padsPx[key]);
		if (!Number.isInteger(value)) return null;
		pads[key] = Math.max(0, value);
	}
	return pads;
}

/**
 * 外补带的面积（px²），与节点那边逐像素同式：裁后原图 = 画布 − 该轴两条向外的带
 * （band_x = max(0,left)+max(0,right)、band_y 同理 ⇒ croppedW = 画布宽 − band_x；
 *  四边正负号的各种组合都按外补画板（可视化）.py:139-148 的 recompute 复算验过）。
 * 面积 0 ⇔ 四边没有一条向外 ⇒ 画板遮罩整张为黑（也就是 R8 的那条链）。
 * 带比画布本身还宽这类画不上屏的形状 ⇒ null（这份几何表达不了，交给调用方兜底）。
 */
export function outpaintBandAreaPx(bandPads, canvas) {
	if (bandPads === null || canvas === null || canvas === undefined) return null;
	const w = Number(canvas.width);
	const h = Number(canvas.height);
	if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) return null;
	const bandX = bandPads.left + bandPads.right;
	const bandY = bandPads.top + bandPads.bottom;
	if (bandX >= w || bandY >= h) return null;
	return w * h - (w - bandX) * (h - bandY);
}

/**
 * 裁剪节点吃的「图像」与「遮罩」是不是都来自画板那一路（= 它的遮罩就是画板那条外补带）。
 * 提交前的带校验（1b)）和 cropFactor 那档（3)）要用同一条判断，别写两份。
 */
function cropInputsComeFromBoard(graph, kit) {
	if (kit === null || kit === undefined || kit.cropId === null || kit.boardId === null) return false;
	const crop = graph?.[kit.cropId];
	return isLink(crop?.inputs?.["图像"]) && String(crop.inputs["图像"][0]) === String(kit.boardId)
		&& isLink(crop?.inputs?.["遮罩"]) && String(crop.inputs["遮罩"][0]) === String(kit.boardId);
}

/**
 * 「画板把上游遮罩带进出参」这句话的**出处按画板变体分叉**（1.0.0 t6 · F-A1，初版登记是
 * `docs/0.9.10-review-r8-followup.md` §F-R8-3 / 终版 `docs/0.9.10-review-r8-alpha.md` §4）。
 * 修前四处 note（提交侧两支 + 预览侧两支）都写死 `外补画板（可视化）.py:167-168`，而 core-pad
 * （`ImagePad` / `ImagePadKJ`）与 extend-canvas（`LayerUtility: ExtendCanvasV2`）压根不合成遮罩：
 * 它们是把图像与遮罩按同一圈 pads 一起扩边。放行决定本身站得住（那一支没有可解码的取证路），
 * 错的是机制出处 —— 用户或模型照那句去翻源码会翻到不相干的节点。出厂图目前只有 visual 档，
 * 所以 0.9.10 那一轮只登记没触发；非 visual 档【不再写 文件:行号】：三方包的行号比本仓漂得更快，
 * 机制写清就够（同一条纪律见 `docs/1.0.0-backlog-audit.md` §3.3 的注释行号债）。
 */
export function outpaintBoardMaskMechanismClause(variant) {
	if (variant === "core-pad") {
		return "这颗画板（ImagePad / ImagePadKJ）不自己合成遮罩：它把图像与遮罩按同一圈 pads 一起往外扩（遮罩先对齐到图像尺寸再补边），带为空时出参遮罩就是上游那张";
	}
	if (variant === "extend-canvas") {
		return "这颗画板（LayerUtility: ExtendCanvasV2）也不自己合成遮罩：它把图像与遮罩按同一圈 pads 一起往外扩，带为空时出参遮罩就是上游那张";
	}
	if (variant === "unknown") {
		return "这颗画板的档位插件认不出来，遮罩出参由它自己决定（不猜它内部怎么合成）：带为空时出参遮罩多半就是上游那张";
	}
	// visual / direction / target-wh / ratio-dir 都是孤海那几块画板，机制确实是「先铺白再换上游」。
	return "画板那一步是「先把整块画布填成白（1=外补区）、再把裁后原图那块换成上游那张遮罩」（外补画板（可视化）.py:167-168）";
}

/**
 * 画板遮槽那根线的上游怎么向用户点名（1.0.0 t6 · F-A3）：`LoadImage` 有两个出参，
 * 1 号是 MASK（= 1−alpha）、0 号是 RGB 图像。以前只报类别，接到 0 号出参时用户看不出
 * 「接错了那颗出参」，插件也没法把这一支当取证路（靶子只认 slot 1，见 outpaintMaskAlphaProbeTarget）。
 */
export function outpaintBoardMaskUpstreamShown(link) {
	if (link === null || link === undefined) return "类别未知";
	const cls = link.class || "类别未知";
	if (cls === "LoadImage" && Number(link.slot) === 1) return "LoadImage 的 MASK 出参";
	if (cls === "LoadImage") return `LoadImage 的 ${link.slot ?? "?"} 号出参（那是 RGB 图像，不是 1 号 MASK 出参）`;
	return cls;
}

/**
 * 两轴都没有向外的带（四条 max(0,·) 加起来两轴都是 0）⇒ 「白区 = 外补区」口径下画板出参遮罩整张为黑。
 * 0.9.10 t23（F-R8-2）：这条判据【不需要画布】。以前空带校验只比 outpaintBandAreaPx，而 canvas=null 是可达的
 * （原图尺寸取不到、比例档没原图尺寸 —— t12 复审的探针 E 行：全负 / 全 0 / 比例三种都 canvas=null，规划照样通过，
 * written=18）⇒ 面积算不出就等于把整条空带校验绕过去了。带宽为 0 这件事与画布多大无关，所以无条件成立。
 * bandPads 读不出（null）时返回 false = 「不知道」，不猜成空带。
 */
export function outpaintBandIsEmpty(bandPads) {
	if (bandPads === null || bandPads === undefined) return false;
	return bandPads.left + bandPads.right === 0 && bandPads.top + bandPads.bottom === 0;
}

/**
 * 画板那个遮罩输入【现在】接的是谁：null = 没接线（遮罩由画板自己按边距造那条带）；
 * 否则 { input, id, slot, class, plugin }。plugin=true 只给插件自己注入的那枚（2b) 蒙版档的 dsh_outpaint_mask）。
 * 0.9.10 t23（F-R8-1）：作者把上游遮罩接进画板时（LoadImage 的 MASK 出参 = 1−alpha、LoadImageMask、任何遮罩生产者），
 * 外补画板（可视化）.py:167-168 是 `mask = ones(canvas)` 再把裁后原图那块换成 source_mask —— 带为空时裁后原图 =
 * 整块画布 ⇒ 画板出参的遮罩就是上游那张，白区可以存在 ⇒ 「空带 ⇒ 遮罩全黑 ⇒ 被换成全白 ⇒ 整张重绘」那条 R8 链
 * 在这颗图上不成立，不许按空带拒绝。输入名沿用 planOutpaintGraph 那套认名（GH 画板 遮罩 / core-pad 与
 * ExtendCanvasV2 用 mask），认不出来（陌生画板类）就按没接线处理，与修前一致。
 */
export function outpaintBoardMaskLink(graph, boardId, pluginMaskIds = []) {
	if (boardId === null || boardId === undefined) return null;
	const board = graph?.[boardId];
	if (board === null || board === undefined) return null;
	const input = hasInput(board, "遮罩") ? "遮罩" : hasInput(board, "mask") ? "mask" : null;
	if (input === null) return null;
	const link = board.inputs[input];
	if (!isLink(link)) return null;
	const id = String(link[0]);
	return {
		input,
		id,
		slot: Number(link[1]) || 0,
		plugin: (pluginMaskIds ?? []).map(String).includes(id),
		class: classOf(graph[id]),
	};
}

/**
 * 0.9.11 R2（A1 · 只钉一处口径）：这张图上【已经接好线】的交付口 —— 谁负责把成图交出去。
 * 判据不用第二套：交付口 = lib/workflows.js:2873 isDeliverySinkNode（runtime.js:810 的清点与 :3261 的
 * 可达闭包都用它），所以「插件认为的交付口」与「ComfyUI 真会执行/保存的那批」永远同一个来源。
 * 只收【图像输入现在连着线】的那些：没接线的交付口本来就不吃图，改它等于凭空造一条连线（不这么干）。
 */
export function outpaintDeliveryImageSlots(graph) {
	const found = [];
	for (const [id, node] of Object.entries(graph ?? {})) {
		if (node === null || typeof node !== "object") continue;
		if (isDeliverySinkNode(node) !== true) continue;
		for (const input of OUTPAINT_DELIVERY_IMAGE_INPUTS) {
			if (isLink(node.inputs?.[input]) === true) found.push({ id, class: classOf(node), input });
		}
	}
	return found;
}

/**
 * 0.9.11 R2（A1）：纯内向（四边全负、拼不出任何一条向外补边）时的裁框。
 * 数学与 planInnerCrop 同一条（负边距就是往里收），但这一支【不喂画板】：裁的就是
 * 放大后的那张原图（geometry.scaledSource），所以不认 variant、也不转边距。
 * 读不出尺寸 / 裁到 <1px ⇒ 返回 null，由调用方点名拒绝 —— 绝不把负边距夹成 0 蒙混（0.9.9 D7 的成因）。
 */
export function outpaintInnerCropBox(pads, base) {
	if (pads === null || pads === undefined) return null;
	if (base === null || base === undefined) return null;
	const baseWidth = Math.trunc(Number(base.width));
	const baseHeight = Math.trunc(Number(base.height));
	if (!Number.isFinite(baseWidth) || !Number.isFinite(baseHeight) || baseWidth < 1 || baseHeight < 1) return null;
	const x = Math.max(0, -Math.trunc(Number(pads.left) || 0));
	const y = Math.max(0, -Math.trunc(Number(pads.top) || 0));
	const cutRight = Math.max(0, -Math.trunc(Number(pads.right) || 0));
	const cutBottom = Math.max(0, -Math.trunc(Number(pads.bottom) || 0));
	const width = baseWidth - x - cutRight;
	const height = baseHeight - y - cutBottom;
	if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) return null;
	return { x, y, width, height };
}

/* ------------------------------------------------------------------ 0.9.10 t25（F-R8-5）：上游遮罩白区的【正面证据】 */

const PNG_COLOR_TYPE_CHANNELS = new Map([[4, 2], [6, 4]]);
const TRANSPARENT_INFLATE_CAP = 96 * 1024 * 1024;

/** 逐块走一遍 PNG，只关心 tRNS / IDAT（这是取证，不是验文件，所以不校 CRC；长度对不上就停）。 */
function pngChunkWalk(bytes, onChunk) {
	let offset = 8;
	while (offset + 8 <= bytes.length) {
		const length = bytes.readUInt32BE(offset);
		const type = bytes.toString("latin1", offset + 4, offset + 8);
		const dataStart = offset + 8;
		if (dataStart + length > bytes.length) return false;
		onChunk(type, bytes.subarray(dataStart, dataStart + length));
		offset = dataStart + length + 4;
	}
	return true;
}

/**
 * 数一张图里**全透明**的像素有几个（0.9.10 t25 · F-R8-5 的取证口径）。返回：
 *   number ≥ 0  数到的全透明像素个数；超过 `limit` 就提前返回 `limit + 1`（调用方只关心够不够 GH_MASK_WHITE_FLOOR）
 *   0           证明压根没有 alpha 通道（PNG colorType 0/2、调色板但没有 tRNS、JPEG）⇒ MASK 必整幅为 0
 *   null        读不出 / 不在这条口径里（交错 PNG、bitDepth 不是 8/16 的带 alpha 灰度、调色板 + tRNS、WEBP/GIF、坏数据、超上限）
 * 为什么必须解码数像素、不能只看 colorType（imageHasAlpha 只读 IHDR 的 colorType）：
 *   LoadImage 的 MASK = 1−alpha（ComfyUI nodes.py:1761-1772），而 GH 遮罩裁剪只数 `遮罩_np == 1.0` 的像素
 *   （遮罩裁剪V2.py:209-213）⇒ 一张 alpha 全是 255 的 RGBA 图，MASK 仍旧整幅全黑 ⇒ 「带 alpha」不等于「遮罩有白区」。
 * JPEG 直接判 0 的依据：JPEG 没有 alpha 通道，LoadImage 那边只会 convert("RGB") ⇒ MASK 整幅为 0。
 */
export function imageFullyTransparentPixels(buffer, limit = GH_MASK_WHITE_FLOOR) {
	const floor = Number.isInteger(limit) && limit >= 0 ? limit : GH_MASK_WHITE_FLOOR;
	if (buffer === null || buffer === undefined) return null;
	const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
	if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return 0;
	if (bytes.length < 33 || bytes.readUInt32BE(0) !== 0x89504e47) return null;
	if (bytes.toString("latin1", 12, 16) !== "IHDR") return null;
	const width = bytes.readUInt32BE(16);
	const height = bytes.readUInt32BE(20);
	const bitDepth = bytes[24];
	const colorType = bytes[25];
	const interlace = bytes[28];
	if (!(width > 0) || !(height > 0)) return null;
	if (colorType === 0 || colorType === 2) return 0;
	if (colorType === 3) {
		let hasTrns = false;
		pngChunkWalk(bytes, (type) => {
			if (type === "tRNS") hasTrns = true;
		});
		// 调色板 + tRNS：白区取决于哪些索引真被用到，这条口径不猜 ⇒ 未知（调用方按保守处理）。
		return hasTrns ? null : 0;
	}
	const channels = PNG_COLOR_TYPE_CHANNELS.get(colorType);
	if (channels === undefined) return null;
	if ((bitDepth !== 8 && bitDepth !== 16) || interlace !== 0) return null;
	const sampleBytes = bitDepth / 8;
	const bpp = channels * sampleBytes;
	const alphaAt = (channels - 1) * sampleBytes;
	const stride = width * bpp;
	const idat = [];
	pngChunkWalk(bytes, (type, data) => {
		if (type === "IDAT") idat.push(data);
	});
	if (idat.length === 0) return null;
	let raw;
	try {
		raw = inflateSync(Buffer.concat(idat), { maxOutputLength: TRANSPARENT_INFLATE_CAP });
	} catch {
		return null;
	}
	if (raw.length < (stride + 1) * height) return null;
	const prev = new Uint8Array(stride);
	const row = new Uint8Array(stride);
	let transparent = 0;
	for (let y = 0; y < height; y += 1) {
		const lineStart = y * (stride + 1);
		const filterType = raw[lineStart];
		if (filterType > 4) return null;
		raw.copy(row, 0, lineStart + 1, lineStart + 1 + stride);
		for (let x = 0; x < stride; x += 1) {
			const a = x >= bpp ? row[x - bpp] : 0;
			const b = prev[x];
			const c = x >= bpp ? prev[x - bpp] : 0;
			let value;
			if (filterType === 0) value = row[x];
			else if (filterType === 1) value = row[x] + a;
			else if (filterType === 2) value = row[x] + b;
			else if (filterType === 3) value = row[x] + ((a + b) >> 1);
			else {
				/* PNG 规范的 PaethPredictor：p = a + b − c，再挑 |p−a| / |p−b| / |p−c| 最小的那个。
				   （写成 a + b − 2c 会把选择弄错、解出错的像素值 —— 取证就会数错透明像素。） */
				const p = a + b - c;
				const pa = Math.abs(p - a);
				const pb = Math.abs(p - b);
				const pc = Math.abs(p - c);
				value = row[x] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
			}
			row[x] = value & 0xff;
		}
		for (let x = alphaAt; x < stride; x += bpp) {
			let fully = true;
			for (let s = 0; s < sampleBytes; s += 1) {
				if (row[x + s] !== 0) {
					fully = false;
					break;
				}
			}
			if (fully) {
				transparent += 1;
				if (transparent > floor) return floor + 1;
			}
		}
		prev.set(row);
	}
	return transparent;
}

/**
 * F-A4（1.0.0 t6）：alpha 取证的【结论句】唯一来源。
 *
 * 0.9.10 把取证做全了（`outpaintMaskAlphaEvidence` 在运行侧取字节解码、`band.refused` / `band.alphaProbe`
 * 在预览载荷里给三态），但【出口那一半】一直缺：`index.js` 与 `client/index.js` 对 `maskAlpha` /
 * `alphaProbe` / `transparentPixels` / `band.refused` 零读取 —— 于是模型只能从一大段中文 note 里自己找那句
 * 结论，卡片更没有可渲染的结构（1.0.0 审计 §3 F-A4）。这里只把【已有判据】翻译成一行动作结论，
 * 【不新写第二套判定】：数像素的口径仍是 `imageFullyTransparentPixels`，放行门槛仍是 `GH_MASK_WHITE_FLOOR`，
 * 要不要取证仍是 `band.alphaProbe` ⇒ 判据变了改那几个函数就行，这里跟着走，不需要同步改文案表。
 * 返回 "" = 这一发压根没有 alpha 取证这回事（调用方就别写那个字段）。
 */
export function outpaintMaskAlphaDecisionOf(evidence, band = null) {
	const probe = band !== null && band !== undefined ? band.alphaProbe ?? null : null;
	if (evidence === null || evidence === undefined) {
		return probe === "loadimage-mask"
			? "这一发还没取那颗 LoadImage 原图的 alpha（预览这一趟不花那次取图往返）⇒ 会不会被空带护栏挡下要提交前才知道"
			: "";
	}
	const pixels = Number.isInteger(evidence.pixels) ? evidence.pixels : null;
	const who = `那颗原图（${evidence.filename ?? "文件名未记"}，取证走的是${evidence.source ?? "未知一路"}）`;
	if (pixels === null) {
		return `${who} 解码不出可用的 alpha：${evidence.reason ?? "字节读不出来"} ⇒ 插件既不据此放行、也不据此替你拦下（取不到证据不等于图里没有透明像素，0.9.10 t25 F-R8-5 的取证纪律）`;
	}
	if (pixels >= GH_MASK_WHITE_FLOOR) {
		return `${who} 有 ${pixels} 个全透明像素（≥ ${GH_MASK_WHITE_FLOOR}）⇒ LoadImage 的 MASK 确有白区，空带那一支按放行（重绘区由那张遮罩决定）`;
	}
	if (pixels > 0) {
		return `${who} 只有 ${pixels} 个全透明像素（< ${GH_MASK_WHITE_FLOOR}）⇒ 在 GH 遮罩裁剪眼里等同整幅全黑，提交会被空带护栏拒`;
	}
	return `${who} 里全透明像素 0 个（没有 alpha 通道，或通道里没有一个透明像素）⇒ MASK 整幅全黑，提交会被空带护栏拒`;
}

/**
 * 提交前要不要花一次 `/view` 往返去读那张上游遮罩的原图（0.9.10 t25 · F-R8-5）。
 * 只在「这一发真的会踩 R8」时才值得花这次往返，四条同时成立才给靶子：
 *   · 认到 GH 裁剪节点，且它的「图像」「遮罩」都来自画板（= 遮罩走的是画板出参那条路）；
 *   · 四边按带宽判据算不出向外的那条带（空带或面积 < 白像素下限）；
 *   · 画板遮罩接的是作者图上的上游节点（不是 2b) 注入的蒙版），且那颗节点是 `LoadImage` 的 MASK 出参（slot 1）
 *     —— 只有它的白区由原图 alpha 决定；别的遮罩生产者（LoadImageMask、任意 mask 节点）读原图 alpha 没有意义；
 *   · 那颗 LoadImage 的 image 输入是个字面文件名（不是连线），否则取不到字节。
 * 判空带用 geometry.padsPx（提交侧护栏用的是 boardPads）：core-pad 档 planInnerCrop 只会把负数转成 ≥0，
 * 空带只会更多、不会更少 ⇒ 这里宁可多读一次，不会漏读。返回 {node, class, slot, input, imageInput, board, filename} 或 null。
 * `imageInput` 是那颗 LoadImage 自己的图片输入名（`image` / `图像`）—— 调用方拿它去对照条目绑定表，
 * 判断这次运行会不会把那张图换成别的文件（绑了 `image_name` 就会换，图上存的字面名只是上一次留下的）。
 */
export function outpaintMaskAlphaProbeTarget(graph, kit, geometry, options = {}) {
	if (kit === null || kit === undefined || kit.detected !== true) return null;
	if (typeof options.maskRef === "string" && options.maskRef !== "") return null;
	if (kit.cropId === null || kit.boardId === null || !cropInputsComeFromBoard(graph, kit)) return null;
	const band = outpaintBandPads(geometry?.padsPx ?? null);
	const area = outpaintBandAreaPx(band, geometry?.canvas ?? null);
	if (!outpaintBandIsEmpty(band) && !(area !== null && area < GH_MASK_WHITE_FLOOR)) return null;
	const link = outpaintBoardMaskLink(graph, kit.boardId);
	if (link === null || link.plugin === true) return null;
	if (link.class !== "LoadImage" || link.slot !== 1) return null;
	const node = graph[link.id];
	const imageKey = hasInput(node, "image") ? "image" : hasInput(node, "图像") ? "图像" : null;
	const value = imageKey === null ? null : node.inputs[imageKey];
	if (typeof value !== "string" || value.trim() === "") return null;
	return { node: link.id, class: link.class, slot: link.slot, input: link.input, imageInput: imageKey, board: kit.boardId, filename: value.trim() };
}

/** 按节点那侧的公式复算裁剪框（夹在画布内），只用于回执/测试对照，不改图。 */
function cropBoxOfFactors(factors, bbox, canvas) {
	const short = bboxShortSide(bbox);
	const take = (key) => Math.trunc(short * (Number(factors[key]) - 1));
	return {
		x: Math.max(0, bbox.minX - take("left")),
		y: Math.max(0, bbox.minY - take("top")),
		width: Math.min(canvas.width, bbox.maxX + 1 + take("right")) - Math.max(0, bbox.minX - take("left")),
		height: Math.min(canvas.height, bbox.maxY + 1 + take("bottom")) - Math.max(0, bbox.minY - take("top")),
	};
}
const bboxShortSide = (bbox) => Math.max(1, Math.min(bbox.maxX - bbox.minX + 1, bbox.maxY - bbox.minY + 1));

/** 注入一个不撞名的插件节点 id（走法照 lib/workflows.js 的 rewriteInjectionId：同名就往后加 -2…-99）。 */
function freeInjectId(graph, base) {
	if (!Object.hasOwn(graph, base)) return base;
	for (let n = 2; n < 100; n += 1) {
		const id = `${base}-${n}`;
		if (!Object.hasOwn(graph, id)) return id;
	}
	return `${base}-${Date.now()}`;
}

/**
 * 把裁剪节点上所有 /^扩展系数/ 输入换成**插件自算**的系数。t7 F4 的摘链纪律原样保留：
 * 先按「一个生产者扇出到同一节点多个输入」一次摘链（真图的 39 数学运算_孤海 扇出到 24 的四条系数），
 * 再逐条落值（dropCutNodes 会把指向被剪节点的输入键一起删掉，所以要先留旧值形状）。
 * `factors === null` ⇒ 全部落 1.0，写法与 0.9.0 逐字节一致（四边都补时 bbox == 画布，1.0 恰好正确）。
 * 系数 > 1 的那几条走 `PrimitiveFloat` 连线：widget 上限 3.0（遮罩裁剪V2.py:17-20），真机
 * execution.py 只对**未连线**的 widget 校验范围（execution.py:1023,1062-1087），写 widget 会被挡。
 */
function applyExpansionFactors(graph, written, notes, cutAll, injected, id, factors, why) {
	const node = graph[id];
	if (node === undefined) return null;
	const names = Object.keys(objectInputs(node)).filter((name) => FACTOR_INPUT_RE.test(name));
	if (names.length === 0) return null;
	const previous = new Map(names.map((name) => [name, node.inputs[name]]));
	const cutProducers = new Set();
	for (const name of names) {
		const prev = previous.get(name);
		if (!isLink(prev)) continue;
		const producer = String(prev[0]);
		if (cutProducers.has(producer)) continue; // 同一个生产者的几条线一次摘就够了
		cutProducers.add(producer);
		const cut = cutChainForInput(graph, id, name, producer);
		cut.delete(id);
		cutAll.push(...dropCutNodes(graph, cut));
	}
	const maxFactor = factors === null ? 1 : Math.max(1, ...FACTOR_KEYS.map((key) => Number(factors[key]) || 1));
	const pinned = [];
	const factorNodes = [];
	for (const name of names) {
		const sideKey = factorSideKeyOf(name);
		const value = factors === null ? 1.0 : (sideKey === null ? maxFactor : Number(factors[sideKey]) || 1);
		if (!hasInput(node, name)) node.inputs[name] = sameShapeAs(previous.get(name), value);
		if (value > 1) {
			const injectId = freeInjectId(graph, `${OUTPAINT_FACTOR_INJECT_PREFIX}${sideKey ?? name}`);
			graph[injectId] = {
				class_type: OUTPAINT_FACTOR_CLASS,
				inputs: { value },
				_meta: { title: `dsh-comfyui 裁剪扩展系数 · ${name}` },
			};
			injected.push(injectId);
			node.inputs[name] = [injectId, 0];
			written.push({ node: id, input: name, value: `${injectId}.value = ${shown(value)}`, why });
			factorNodes.push({ node: injectId, input: name, side: sideKey, value });
			pinned.push(name);
			continue;
		}
		if (writeWidget(graph, written, id, name, 1.0, why)) pinned.push(name);
	}
	if (pinned.length < names.length) {
		notes.push(`节点 ${id}（${classOf(node)}）的 扩展系数 只落值 ${pinned.length}/${names.length} 条（${names.join("/")}）：没落值的那几条上游现算还在，裁剪框按工作流原样跑，别按整画布理解`);
	}
	return { pinned, factorNodes, maxFactor };
}

/* ------------------------------------------------------------------ 步骤预览注入（t2 需求①，recon §6） */

/** 步骤预览 PreviewImage / MaskToImage 的 id 前缀。 */
export const OUTPAINT_DEBUG_ID_PREFIX = "dsh_dbg_";
/** 探针节点 `properties` 上的步骤标记键（值 = 步骤 key）。runtime 用它区分「插件步骤探针」与作者自己的 Preview。 */
export const OUTPAINT_DEBUG_STEP_PROPERTY = "dshDebugStep";
/** 注入节点 `_meta.title` 的标题前缀（与既有「dsh-comfyui 提示词…」注入节点同族写法）。 */
export const OUTPAINT_DEBUG_TITLE_PREFIX = "dsh-comfyui 步骤预览";
/** `_meta.title` 里的步骤标记（形如 `… · step:crop`；lib/runtime.js 靠它认出哪些 Preview 节点是插件探针）。 */
export const OUTPAINT_DEBUG_TITLE_STEP = "step:";
export const OUTPAINT_DEBUG_PREVIEW_CLASS = "PreviewImage";
export const OUTPAINT_DEBUG_MASK_CLASS = "MaskToImage";
/** 走 MaskToImage → PreviewImage 的遮罩探针（MASK 不能直接喂 PreviewImage）。 */
export const OUTPAINT_DEBUG_MASK_PROBES = new Set(["mask_board", "mask_crop"]);

/**
 * 8 个步骤点（顺序即回执顺序）。`takes(ctx)` 决定「这一步从哪个节点的哪个输出取」：
 * 返回 `{link, source}` 就插探针，返回 `{why}` 就跳过并把原因写进回执（recon §6.3 硬规：
 * 缺节点只能跳过，不能让整次扩图失败）。ctx = {graph, kit}。
 */
const OUTPAINT_DEBUG_STEPS = [
	{
		key: "source",
		label: "① 原图输入",
		probes: ["src"],
		takes: ({ kit }) => (kit.scaleId !== null
			? { link: [String(kit.scaleId), 0], source: `节点 ${kit.scaleId}.输出0（插件插的原图缩放）` }
			: kit.loadId !== null
				? { link: [String(kit.loadId), 0], source: `节点 ${kit.loadId}.输出0（LoadImage 原图）` }
				: { why: "工作流里没有 LoadImage 原图节点，也没有插件插的缩放节点" }),
	},
	{
		key: "board",
		label: "② 画板输出（灰底画布）",
		probes: ["board"],
		takes: ({ kit }) => (kit.boardId !== null
			? { link: [String(kit.boardId), 0], source: `节点 ${kit.boardId}.输出0（画板 IMAGE）` }
			: { why: "没认出外补画板" }),
	},
	{
		key: "boardMask",
		label: "③ 画板遮罩（1=外补区）",
		probes: ["mask_board"],
		takes: ({ kit }) => (kit.boardId !== null
			? { link: [String(kit.boardId), 1], source: `节点 ${kit.boardId}.输出1（画板 MASK）` }
			: { why: "没认出外补画板" }),
	},
	{
		key: "crop",
		label: "④ 裁剪框图像（模型真正看到的）",
		probes: ["crop"],
		takes: ({ kit }) => (kit.cropId !== null
			? { link: [String(kit.cropId), 1], source: `节点 ${kit.cropId}.输出1（GH_MaskCropV2 的 IMAGE）` }
			: { why: "工作流里没有裁剪节点（模型拿的就是画板输出）" }),
	},
	{
		key: "cropMask",
		label: "⑤ 裁剪框遮罩（重绘区）",
		probes: ["mask_crop"],
		takes: ({ graph, kit }) => {
			if (kit.cropId === null) return { why: "工作流里没有裁剪节点" };
			// GH_MaskCropV2 的输出口径 = (SEAM, IMAGE, MASK)（遮罩裁剪V2.py:28）；别的 MaskCrop 族不保证，
			// 取错槽位会预览到一条不相干的东西 ⇒ 宁可跳过并说清楚。
			if (!CROP_RE.test(String(classOf(graph[kit.cropId])))) {
				return { why: `裁剪节点 ${kit.cropId}（${classOf(graph[kit.cropId])}）不属于 GH_MaskCropV2 那族（输出0=SEAM/1=IMAGE/2=MASK 的口径在它身上不成立）` };
			}
			return { link: [String(kit.cropId), 2], source: `节点 ${kit.cropId}.输出2（GH_MaskCropV2 的 MASK）` };
		},
	},
	{
		key: "modelRef",
		label: "⑥ 模型参考图 image_01",
		probes: ["ref"],
		takes: ({ graph, kit }) => {
			if (kit.encoderId === null) return { why: "没认出条件编码节点" };
			const link = objectInputs(graph[kit.encoderId])?.image_01;
			if (!isLink(link)) return { why: `编码器 ${kit.encoderId}（${classOf(graph[kit.encoderId])}）的 image_01 没有连线` };
			return { link: [String(link[0]), Number(link[1]) || 0], source: `节点 ${link[0]}.输出${Number(link[1]) || 0}（编码器 image_01 的上游）` };
		},
	},
	{
		key: "decoded",
		label: "⑦ VAE 解码（模型原始输出）",
		probes: ["dec"],
		takes: ({ graph, kit }) => {
			if (kit.restoreId === null) return { why: "没有裁剪恢复节点（keepKit=false 时被摘掉，或工作流里没有）" };
			const link = objectInputs(graph[kit.restoreId])?.["裁剪图像"];
			if (!isLink(link)) return { why: `恢复节点 ${kit.restoreId} 的「裁剪图像」不是连线，取不到它的上游` };
			return { link: [String(link[0]), Number(link[1]) || 0], source: `节点 ${link[0]}.输出${Number(link[1]) || 0}（恢复节点「裁剪图像」的上游，通常就是 VAEDecode）` };
		},
	},
	{
		key: "restored",
		label: "⑧ 恢复后（贴回原图）",
		probes: ["out"],
		takes: ({ kit }) => (kit.restoreId !== null
			? { link: [String(kit.restoreId), 0], source: `节点 ${kit.restoreId}.输出0（GH_CropRestore 的 IMAGE）` }
			: { why: "没有裁剪恢复节点（keepKit=false 时被摘掉，或工作流里没有）" }),
	},
];

/**
 * 落一个探针节点，返回它最终拿到的 id；`baseId` 已被**同类**节点占用就复用它（幂等：重跑/重存不叠第二层，
 * 同 rewriteInjectionId 的规矩），被**别的类**占用就返回 null（这一步跳过，不覆盖用户节点）。
 * `properties.dshDebugStep` 是回收标记（recon §6.3：lib/runtime.js 靠它把这批 Preview 认成**步骤探针**，
 * 而不是 0.6.0 那条「作者 Preview 不算产物」的规则要丢掉的东西）。刻意不复用 `dshTempSink`
 * （lib/workflows.js:rewriteSinksForTempDelivery 的标记，语义是「这是交付本身」）。
 */
function ensureDebugProbeNode(graph, baseId, classType, inputs, stepKey, label) {
	const title = `${OUTPAINT_DEBUG_TITLE_PREFIX} · ${OUTPAINT_DEBUG_TITLE_STEP}${stepKey} ${label}`;
	if (graph[baseId] !== undefined) {
		if (classOf(graph[baseId]) !== classType) return null;
		graph[baseId]._meta = { ...(graph[baseId]._meta ?? {}), title };
		graph[baseId].properties = { ...(graph[baseId].properties ?? {}), [OUTPAINT_DEBUG_STEP_PROPERTY]: stepKey };
		graph[baseId].inputs = inputs;
		return baseId;
	}
	const id = freeInjectId(graph, baseId);
	graph[id] = { class_type: classType, inputs, _meta: { title }, properties: { [OUTPAINT_DEBUG_STEP_PROPERTY]: stepKey } };
	return id;
}

/**
 * 在**已经过完 planOutpaintGraph** 的图上插 8 个步骤预览探针（`debug:true` 专用；recon §6）。
 * 用途：「原图到底以多大进到模型里」以前看不见 —— 这条链 画板 → 裁剪 → 缩放 → 编码器 → 解码 → 恢复，
 * 每一环的图像都可能与回执声称的尺寸不一致（R1/R2 的案发现场就在这几步里）。探针只**读**已有输出
 * （PreviewImage 是终端、写 ComfyUI 的 temp 目录，nodes.py:1730-1736），一条既有连线都不改，所以
 * debug=true 与 debug=false 的产图语义完全一致，只是多出几份中间图（每步一张，落进会话资产目录）。
 * 缺哪个节点就跳过哪个步骤（回执点名为什么跳），绝不因为探针插不上而让整次扩图失败（recon §6.3 硬规）。
 * @returns {{steps: Array<{key:string,label:string,source:string|null,probes:string[]}>, skipped: Array<{key:string,label:string,reason:string}>, probes: Array<{probe:string,step:string,node:string,from:string}>, injected: string[], latentLine: string|null}}
 */
export function injectOutpaintDebugPreviews(graph, kit) {
	const g = graph ?? {};
	const k = kit ?? {};
	const steps = [];
	const skipped = [];
	const probes = [];
	const injected = [];
	const ctx = { graph: g, kit: k };
	for (const step of OUTPAINT_DEBUG_STEPS) {
		const taken = step.takes(ctx);
		if (!taken || !Array.isArray(taken.link)) {
			skipped.push({ key: step.key, label: step.label, reason: taken?.why ?? "取不到这个输出" });
			continue;
		}
		const [fromId, fromSlot] = taken.link;
		if (g[fromId] === undefined) {
			skipped.push({ key: step.key, label: step.label, reason: `节点 ${fromId} 已不在图上（上游被摘链摘掉了）` });
			continue;
		}
		const stepProbes = [];
		const stepInjected = [];
		let failed = null;
		for (const probe of step.probes) {
			const baseId = `${OUTPAINT_DEBUG_ID_PREFIX}${probe}`;
			let feed = [fromId, fromSlot];
			if (OUTPAINT_DEBUG_MASK_PROBES.has(probe)) {
				// MASK 不能直接喂 PreviewImage（它只要 IMAGE）⇒ 先 MaskToImage（comfy_extras/nodes_mask.py:109-128）。
				const m2i = ensureDebugProbeNode(g, `${baseId}_m2i`, OUTPAINT_DEBUG_MASK_CLASS, { mask: [fromId, fromSlot] }, step.key, `${step.label} · MASK 转图`);
				if (m2i === null) {
					failed = `节点 ${baseId}_m2i 这个 id 被别的节点类占用（同名冲突），这一步跳过`;
					break;
				}
				stepInjected.push(m2i);
				feed = [m2i, 0];
			}
			const preview = ensureDebugProbeNode(g, baseId, OUTPAINT_DEBUG_PREVIEW_CLASS, { images: feed }, step.key, step.label);
			if (preview === null) {
				failed = `节点 ${baseId} 这个 id 被别的节点类占用（同名冲突），这一步跳过`;
				break;
			}
			stepInjected.push(preview);
			stepProbes.push(preview);
			probes.push({ probe, step: step.key, node: preview, from: `${fromId}.${fromSlot}` });
		}
		if (failed !== null) {
			// 这一步插坏了：把已经落下的半截探针撤掉，不留悬空节点。
			for (const id of stepInjected) delete g[id];
			skipped.push({ key: step.key, label: step.label, reason: failed });
			continue;
		}
		injected.push(...stepInjected);
		steps.push({ key: step.key, label: step.label, source: taken.source, probes: stepProbes });
	}
	return { steps, skipped, probes, injected, latentLine: debugLatentLine(k, g) };
}

/** 步骤 key → 中文步骤名（lib/runtime.js 给落盘文件命名、回执列「步骤名 → 节点 id → 文件」时用）。未知 key → null。 */
export function outpaintDebugLabelOf(stepKey) {
	for (const step of OUTPAINT_DEBUG_STEPS) if (step.key === stepKey) return step.label;
	return null;
}

/** 步骤 key → 探针 id 基名（`dsh_dbg_<probe>`；遮罩步骤的 Preview 探针基名就是 `dsh_dbg_mask_*`）。 */
export function outpaintDebugProbesOf(stepKey) {
	for (const step of OUTPAINT_DEBUG_STEPS) if (step.key === stepKey) return [...step.probes];
	return [];
}

/** latent 那一步只能拿数（latent 不是 IMAGE/MASK，PreviewImage 接不了）—— 回执按文本给（recon §6.3）。 */
function debugLatentLine(kit, graph) {
	if (kit?.encoderId == null) return null;
	const inputs = objectInputs(graph?.[kit.encoderId]);
	if (inputs === null) return null;
	const parts = [];
	for (const [name, label] of [["latent_width", "宽"], ["latent_height", "高"]]) {
		const value = inputs[name];
		if (isLink(value)) parts.push(`${label}=${shown(value)}（是连线：取自节点 ${value[0]} 的输出 ${value[1]}，不是 widget 数值）`);
		else if (value !== undefined) parts.push(`${label}=${shown(value)}`);
	}
	if (parts.length === 0) return null;
	return `⑨ latent 尺寸（编码器 ${kit.encoderId}）：${parts.join("；")}`;
}

/** 删除闭包里的节点，并把任何指向已删节点的连线输入一起摘掉（同 materializeRewriteBypass 的收尾）。 */
function dropCutNodes(graph, cut) {
	const dropped = [];
	for (const id of cut) {
		delete graph[id];
		dropped.push(id);
	}
	for (const node of Object.values(graph)) {
		if (!node || !node.inputs || typeof node.inputs !== "object") continue;
		for (const [key, value] of Object.entries(node.inputs)) {
			if (isLink(value) && cut.has(String(value[0]))) delete node.inputs[key];
		}
	}
	return dropped;
}

/** 写一个 widget，记进 written[]（回执里「新参数 → 节点 id.输入名」那张表就来自这里）。 */
function writeWidget(graph, written, id, name, value, why) {
	const node = graph[id];
	if (node === undefined) return false;
	if (!hasInput(node, name)) {
		// t7 F1b：输入名不存在（错名 / 版本不同）以前是**静默 return false** —— 真图节点 5 的输入叫
		// 「将边缩放到」而插件写「将边缩缩放」，结果回执声称写了、实际上什么都没写。留一行 + 点名
		// 该节点真实的输入清单，收尾统一转成中文 note（见 planOutpaintGraph 末尾）。
		written.push({
			node: id,
			input: name,
			value: shown(value),
			class: classOf(node),
			why,
			skipped: `该节点没有这个输入（错名或版本不同）；实际输入：${Object.keys(objectInputs(node)).join(" / ") || "（无）"}`,
		});
		return false;
	}
	if (isLink(node.inputs[name])) {
		written.push({ node: id, input: name, value: shown(value), skipped: "该输入是连线，不是 widget", why });
		return false;
	}
	const next = sameShapeAs(node.inputs[name], value);
	node.inputs[name] = next;
	written.push({ node: id, input: name, value: shown(next), why });
	return true;
}

/** 数值输入的连线先剪掉上游链，再把常量写进去（把 27 滑杆 + 28 数学 那类换成插件常量）。 */
function hardwireNumber(graph, written, cutAll, id, name, value, why) {
	const node = graph[id];
	if (node === undefined) return false;
	// 输入名不存在 → 交给 writeWidget 留那一行「该节点没有这个输入」的取证行（t7 F1b），
	// 不能像以前那样静默 false：真图上错名就是这么被吞掉的。
	if (!hasInput(node, name)) return writeWidget(graph, written, id, name, value, why);
	if (isLink(node.inputs[name])) {
		const prev = node.inputs[name];
		const cut = cutChainForInput(graph, id, name, String(prev[0]));
		cut.delete(id);
		cutAll.push(...dropCutNodes(graph, cut));
		// dropCutNodes 会把这根连线输入本身摘掉（收尾同 materializeRewriteBypass）；这个输入是节点的
		// 必填 widget，摘完必须写回常量，否则节点拿到的是自己的默认值，插件的换算就白算了。
		if (!hasInput(node, name)) node.inputs[name] = sameShapeAs(prev, value);
	}
	return writeWidget(graph, written, id, name, value, why);
}

/**
 * 把参数直插进外补链 + 剪掉作者提示词链。**只改命中特征的节点**，别的一律不碰。
 * @param {object} graph 运行期图副本（本函数原地改）
 * @param {ReturnType<detectOutpaintKit>} kit
 * @param {object} geometry resolveOutpaintGeometry().geometry
 * @param {{keepKit?: boolean, padColor?: string, notes?: string[]}} [options]
 * @returns {{injected: string[], pruned: string[], written: object[], notes: string[], promptInjected: boolean}}
 */
/**
 * 向内扩（负边距）在 core-pad 一档的落点计划（0.9.9 需求① 路线 a′）。
 * core-pad 的画板节点（ImagePadForOutpaint / ImagePadForOutpaintTargetSize / ImagePadKJ）四边只吃 ≥0：
 * 老代码在这里 `Math.max(0, pads.x)` 把向内裁**静默丢掉**（缺陷 D7 —— 插件按裁后的画布算 latent，
 * 节点却按未裁的原图补边，两边尺寸裂开）。现在改成在画板上游插核心 `ImageCrop` 真裁掉那几条边，
 * 裁掉的量转进画板的 ≥0 边距，守恒式 `画布 = 原图(含 scale) + 四边` 逐像素不变。
 * @param {string} variant 画板变体（只有 `preCrop:true` 的档需要预裁）
 * @param {object|null} pads geometry.padsPx（可为负）
 * @param {{width:number,height:number}|null} base 缩放后的原图（geometry.scaledSource ?? geometry.source）
 * @param {{cropNodeReady?: boolean}} options 这台 ComfyUI 有没有 `ImageCrop`（/object_info 读数；undefined = 没探过）
 * @returns {null|{x:number,y:number,width:number,height:number,boardPads:object,base:object}}
 *   null = 这次不需要预裁；否则给出预裁 box 与写进画板的那份 ≥0 边距
 */
function planInnerCrop(variant, pads, base, boardId, board, options) {
	const rule = variantPadRule(variant);
	/* 0.9.11 复测② D6：预裁门从「这一档声明 preCrop:true」放宽成「这一档这一趟该由插件裁」（见 variantUsesPreCrop）。 */
	if (!variantUsesPreCrop(variant, options)) return null;
	if (pads === null) return null;
	const signed = PAD_KEYS.map((key) => `${CN_PAD_NAME[key]} ${pads[key]}`).join(" / ");
	if (PAD_KEYS.every((key) => Number(pads[key]) >= 0)) return null;
	if (base === null || !Number.isFinite(base.width) || !Number.isFinite(base.height)) {
		/* 0.9.11 复测② D6：visual 档读不出原图尺寸时【退回节点自裁的老路】，不在这里新增拒绝 ——
		   这一档的节点自己吃负数（每轴保底 10%），只是那条带可能退化；core-pad 一档节点只吃 ≥0，
		   读不出尺寸就没法算预裁 box，照旧点名拒绝（0.9.9 需求① 验收⑤ / 缺陷 D7 的口径不变）。 */
		if (rule?.preCrop !== true) return null;
		throw new OutpaintKitError(`向内扩（四边含负数：${signed}）要在画板 ${boardId}（${classOf(board)}）上游插核心 \`ImageCrop\` 才能真正裁掉原图，而这次读不出原图尺寸（sourceWidth/sourceHeight 没传、文件头也读不了）⇒ 预裁的 x/y/width/height 算不出来。要么把原图尺寸带上，要么把这几条边改成 ≥0（只向外补）`, { node: boardId, class: classOf(board) });
	}
	const x = Math.max(0, -pads.left);
	const y = Math.max(0, -pads.top);
	const width = base.width - Math.max(0, -pads.right) - x;
	const height = base.height - Math.max(0, -pads.bottom) - y;
	if (width < 1 || height < 1) {
		throw new OutpaintKitError(`向内扩裁过头：四边 ${signed} 按缩放后原图 ${base.width}×${base.height} 裁完只剩 ${width}×${height}（核心 \`ImageCrop\` 的 width/height 最小 1）：这一轴两条边的向内裁合计最多裁到剩 1px（左右 ≤ ${base.width - 1}px、上下 ≤ ${base.height - 1}px）`, { node: boardId, class: classOf(board), got: { width, height } });
	}
	if (options.cropNodeReady === false) {
		throw new OutpaintKitError(`向内扩要在画板 ${boardId}（${classOf(board)}）上游插核心 \`ImageCrop\`（有蒙版时再按同一个 box 走 \`CropMask\`）才能真正裁掉原图 —— 这个画板节点自己的四边只接受 ≥0，而这台 ComfyUI 的 /object_info 里没有 ${OUTPAINT_PRECROP_CLASSES.join(" / ")}：这次向内扩做不了。三条出路：① 把这几条边改成 ≥0（只向外补）；② 把这条工作流的画板换成「${BOARD_VISUAL}」（它自己就能向内裁，每轴最多裁 90% 原图）；③ 给这台 ComfyUI 补上 ${OUTPAINT_PRECROP_CLASSES.join(" / ")}（ComfyUI 核心节点，随核心自带，升级 ComfyUI 即可）。插件不会把负边距夹成 0 蒙混过关`, { node: boardId, class: classOf(board), missing: [...OUTPAINT_PRECROP_CLASSES] });
	}
	return {
		x,
		y,
		width,
		height,
		// 裁掉的量转进画板的 ≥0 边距：left' = left + x，right' = right + (base.width - width - x)，
		// 于是 裁后原图 + 新四边 = 原图 + 旧四边 = 同一块画布（守恒式逐像素不变）。
		boardPads: {
			left: pads.left + x,
			right: pads.right + (base.width - width - x),
			top: pads.top + y,
			bottom: pads.bottom + (base.height - height - y),
		},
		base,
	};
}

/**
 * 0.9.11 R2（用户 2026-12-24 验收② + 队长采纳方案 A1）：四边全是负边距（纯「向内扩」）、按外补带模型
 * 拼不出任何一条向外的补边时，不再让模型重绘整张 —— 把【交付口】改吃「原图按裁框裁出来的那块」：只裁不采样。
 * 以前这一支只有两种结局：要么被 0.9.10 的 422 护栏拒（用户明确否掉「只加护栏」），要么放过去让 GH 的空遮罩
 * 兜底把整张重绘（成图与原图无关 —— 就是验收② 报的现象，0.9.10 需求⑧ R8 的现场）。
 * 为什么这样算真修而不是又一个护栏：采样 / VAE / 贴回那条链因此从交付口不可达 —— ComfyUI 只执行输出节点的
 * 依赖闭包（nodes.py 的 execution 按 output 反查），那条链压根不跑 ⇒ 「成图逐像素就是原图」是构造保证的事实，
 * 不依赖遮罩凑巧有白区，也不依赖模型自觉；代价是这一发不产生新内容，所以 note 里必须把代价写清。
 * 拒绝只留真做不到的几种（读不出尺寸 / 这台 ComfyUI 没有核心 `ImageCrop` / 裁到不足 1px / 交付口现在没吃图 /
 * 不知道裁哪张），绝不凭空造连线、绝不把负边距夹成 0 蒙混（0.9.9 缺陷 D7 的成因）。
 * @param {{injected: string[], pruned: string[], written: object[], notes: string[]}} acc planOutpaintGraph 的累加器
 * @returns {{box: object, base: object, cropId: string, feed: Array, scale: number, sinks: object[]}}
 */
function applyInnerCropOnlyDelivery(graph, kit, board, boardId, boardImageInput, pads, geometry, options, acc) {
	const { injected, written, notes } = acc;
	const signed = PAD_KEYS.map((key) => `${CN_PAD_NAME[key]}${pads[key]}`).join(" ");
	const base = geometry.scaledSource ?? geometry.source ?? null;
	const sinks = outpaintDeliveryImageSlots(graph);
	const refuse = (text, got) => {
		throw new OutpaintKitError(text, {
			node: kit.cropId ?? boardId,
			class: classOf(graph[kit.cropId ?? boardId]),
			board: boardId,
			/* 取证口径与 0.9.10 那条 422 对齐（bandZeroOnBothAxes / whiteFloor 都在）：这一支只在「两轴带宽为 0」
			   时才进来，所以 bandZeroOnBothAxes 恒真是事实，不是凑数；卡片/回执据此能显示「为什么这一发换了一条链」。 */
			got: { padsPx: pads, bandPads: outpaintBandPads(pads), bandZeroOnBothAxes: true, whiteFloor: GH_MASK_WHITE_FLOOR, canvas: geometry.canvas, ...(got ?? {}) },
		});
	};
	if (base === null) {
		refuse(`向内扩（四边全是负边距 ${signed}）要按裁框在原图上裁一块，但这次读不出原图尺寸`
			+ "（sourceWidth/sourceHeight 没传、文件头也读不了）⇒ 裁框的 x/y/width/height 算不出来；"
			+ "插件既不重绘整张、也不把负边距夹成 0 蒙混。出路：① 让原图能被读出尺寸（image_path 指到一张真实的图，或带上 sourceWidth/sourceHeight）；"
			+ "② 或至少给一条边正的像素走外补那条链；③ 或在扩图卡片里画一张蒙版走局部重绘。", {});
	}
	const box = outpaintInnerCropBox(pads, base);
	if (box === null) {
		refuse(`向内扩裁过头：原图 ${base.width}×${base.height}，四边 ${signed} ⇒ 裁框剩下不足 1px`
			+ `（核心 \`ImageCrop\` 的 width/height 最小 1）：同一轴两条边的向内裁合计最多裁到剩 1px（左右 ≤ ${base.width - 1}px、上下 ≤ ${base.height - 1}px）。`
			+ "插件不会把它夹成 1px 冒充成功。", { base });
	}
	if (options.cropNodeReady === false) {
		refuse(`向内扩（四边全是负边距 ${signed}）这次按「只裁不采样」交付，要在原图上游插核心 \`ImageCrop\`，`
			+ `而这台 ComfyUI 的 /object_info 读数里没有它（插件不假设核心节点存在，缺了就点名拒绝，绝不改走「让模型重绘整张」那条老路）⇒ 裁不动原图。`
			+ `出路：① 升级 ComfyUI（${OUTPAINT_PRECROP_CLASSES.join(" / ")} 随核心自带）或装任一提供 ImageCrop 的包；`
			+ "② 或至少给一条边正的像素走外补；③ 或在扩图卡片里画一张蒙版走局部重绘。", { base, cropNodeReady: options.cropNodeReady });
	}
	if (sinks.length === 0) {
		refuse(`向内扩（四边全是负边距 ${signed}）这次按「只裁不采样」交付，要把交付口改吃裁出来的那块，`
			+ "但这条工作流里找不到【现在正在吃图】的交付口（SaveImage / SaveAnimatedWEBP / PreviewImage 一类的图像输入都没有连线）"
			+ "⇒ 裁出来的那块没人接，插件不会凭空造一条连线。出路：① 在编辑器里把成联接上（交付口吃上某张图的输出）再提交；"
			+ "② 或至少给一条边正的像素走外补那条链。", { base, box });
	}
	const boardFeed = isLink(board?.inputs?.[boardImageInput]) === true ? board.inputs[boardImageInput] : null;
	const loadFeed = kit.loadId !== null && kit.loadId !== undefined ? [String(kit.loadId), 0] : null;
	const srcFeed = boardFeed ?? loadFeed;
	if (srcFeed === null) {
		refuse(`向内扩要裁的是那张原图，但画板 ${boardId}（${classOf(board)}）的「${boardImageInput}」现在没接线，`
			+ "套件也没认出这套链的 LoadImage 节点 ⇒ 插件不知道要裁哪张图，不会凭空造一条连线。"
			+ "出路：① 在编辑器里把原图接上画板；② 或至少给一条边正的像素走外补那条链。", { base, box });
	}
	let feed = [String(srcFeed[0]), Number(srcFeed[1]) || 0];
	/* scale ≠ 1（请求里带了 upscale）时先按同一份核心 ImageScale 契约放大：裁框落在 scaledSource 那一档尺寸上，
	   与外补那条链同一个坐标系（同一份契约见 t7 F2：required = image/upscale_method/width/height/crop）。 */
	if (geometry.scale !== 1 && geometry.scaledSource !== null && geometry.scaledSource !== undefined) {
		const scaleId = freeInjectId(graph, OUTPAINT_SCALE_INJECT_ID);
		graph[scaleId] = {
			class_type: "ImageScale",
			inputs: {
				image: feed,
				upscale_method: UPSCALE_METHOD,
				width: geometry.scaledSource.width,
				height: geometry.scaledSource.height,
				crop: "disabled",
			},
			_meta: { title: "dsh-comfyui 向内裁前先按 scale 放大（只裁不采样）" },
		};
		injected.push(scaleId);
		written.push({ node: scaleId, input: CORE_IMAGE_SCALE_REQUIRED.join("/"), value: `${geometry.scaledSource.width}×${geometry.scaledSource.height}`, why: `scale=${geometry.scale}（crop=disabled，等比缩放不变形；向内裁的坐标系与外补一致）` });
		feed = [scaleId, 0];
	}
	const cropId = freeInjectId(graph, OUTPAINT_INNER_CROP_INJECT_ID);
	graph[cropId] = {
		class_type: "ImageCrop",
		inputs: { image: feed, width: box.width, height: box.height, x: box.x, y: box.y },
		_meta: { title: "dsh-comfyui 向内裁（只裁不采样 · 逐像素守恒）" },
	};
	injected.push(cropId);
	written.push({
		node: cropId,
		input: "image/width/height/x/y",
		value: `${box.width}×${box.height} @(${box.x},${box.y})`,
		why: `向内扩只裁不采样：从 ${base.width}×${base.height} 里裁出这一块（0.9.11 R2 · A1）`,
	});
	for (const sink of sinks) {
		graph[sink.id].inputs[sink.input] = [cropId, 0];
		written.push({ node: sink.id, input: sink.input, value: `${cropId}.0`, why: "向内扩只裁不采样：交付口改吃裁出来的那块，采样链这次不可达（0.9.11 R2 · A1）" });
	}
	notes.push(`向内扩（四边全是负边距 ${signed}）这一发不按外补那条链跑，改按【只裁不采样】交付：`
		+ `在原图上游插核心 \`ImageCrop\`（#${cropId}）从 ${base.width}×${base.height} 里裁出 ${box.width}×${box.height}（左上角 (${box.x}, ${box.y})）`
		+ `${geometry.scale !== 1 ? "，裁前先按核心 ImageScale 放大到那一档（与外补同一坐标系）" : ""}，`
		+ `再把交付口 ${sinks.map((sink) => `#${sink.id}.${sink.input}`).join("、")} 改接到这一张。`
		+ "采样 / VAE / 贴回那条链这次从交付口不可达 ⇒ ComfyUI 压根不执行它（它只跑输出节点的依赖闭包）："
		+ "成图逐像素就是那张原图被裁出来的那块 —— 像素守恒是这么构造出来的，不靠遮罩凑巧有白区、也不靠模型自觉，"
		+ "也不会再出现「向内扩出来的一张图跟原图毫无关系」（0.9.10 需求⑧ R8 / 0.9.11 验收② 的现场）。"
		+ `代价说清楚：这一发【不产生新内容】，裁剩那块之外的画面不会自己长出来。要让画面向外长，至少给一条边正的像素（≥${GH_MASK_WHITE_FLOOR}px，那条带才由模型生成）；`
		+ "只想重绘原图里某一小块，就在扩图卡片里画一张蒙版走局部重绘（蒙版档不受这条限制）。");
	return { box, base, cropId, feed, scale: geometry.scale, sinks: sinks.map((sink) => ({ id: sink.id, class: sink.class, input: sink.input })) };
}

/**
 * 把参数直插进外补链 + 剪掉作者提示词链。**只改命中特征的节点**，别的一律不碰。
 * @param {object} graph 运行期图副本（本函数原地改）
 * @param {ReturnType<detectOutpaintKit>} kit
 * @param {object} geometry resolveOutpaintGeometry().geometry
 * @param {{keepKit?: boolean, padColor?: string, notes?: string[], maskRef?: string, cropNodeReady?: boolean}} [options]
 *   `cropNodeReady`（0.9.9 需求①）：这台 ComfyUI 有没有预裁用的核心节点 —— `true` 有、`false` 确定没有
 *   （提交前点名拒绝）、`undefined` 没探过（照常注入并留一条 note，不谎报）。
 * @returns {{injected: string[], pruned: string[], written: object[], notes: string[], promptInjected: boolean}}
 */
export function planOutpaintGraph(graph, kit, geometry, options = {}) {
	const keepKit = options.keepKit !== false;
	const padColor = options.padColor ?? PAD_COLOR;
	const notes = [...(options.notes ?? [])];
	const written = [];
	const injected = [];
	const pruned = [];
	if (!kit.detected) return { injected, pruned, written, notes, promptInjected: false, skipped: "kit-none" };

	const boardId = kit.boardId;
	const board = graph[boardId];
	const variant = kit.boards.find((b) => b.id === boardId)?.variant ?? "unknown";
	/* 0.9.6 需求①：增链出来的画板可能是**另一档**节点（ImagePadKJ 的输入叫 image / mask，不是 图像 / 遮罩），
	   而且插件注入的画板节点只写了增链用到的那几个输入 —— 未接线的输入在这个节点对象里根本没有键。
	   所以下面「原图缩放」与「客户端蒙版」两个分支要按 variant 认名，否则这两档上会静默 no-op（缩放不生效、蒙版丢失）。
	   顺序是先认图上有的键（GH 画板的原名 图像 / 遮罩 ⇒ 用户自带外补链的既有扩图条目走的是同一个分支、同一个字符串，
	   逐字节不变），图上没有再按 variant 补默认名；variant 认不出来（"unknown"，作者自带的陌生画板类）时保持老行为：只认图上有的键。 */
	// 0.9.9 需求① D5：ExtendCanvasV2 的输入名也是英文（image / mask），与 core-pad 同一套认名。
	const chainVariant = variant === "core-pad" || variant === "extend-canvas" ? { image: "image", mask: "mask" } : variant === "unknown" ? null : { image: "图像", mask: "遮罩" };
	const boardImageInput = hasInput(board, "图像") ? "图像" : hasInput(board, "image") ? "image" : chainVariant?.image ?? "图像";
	const boardMaskInput = hasInput(board, "遮罩") ? "遮罩" : hasInput(board, "mask") ? "mask" : chainVariant?.mask ?? "遮罩";
	const pads = geometry.padsPx;
	// 0.9.9 需求① a′：向内扩（负边距）的落点计划。core-pad 一档把裁掉的量转进画板的 ≥0 边距（boardPads），
	// 预裁节点在下面的 2c) 注入。0.9.11 复测② D6：visual 档在这台有核心 `ImageCrop` 时也走这条路（节点自裁那条
	// 路在四边含负数时会让画板自造的补边遮罩退化 ⇒ 整张重绘、原图不守恒）；extend-canvas（ExtendCanvasV2）
	// 自己吃负数且不产带遮罩，仍旧 preCrop 为 null。
	const preCrop = planInnerCrop(variant, pads, geometry.scaledSource ?? geometry.source ?? null, boardId, board, options);
	const boardPads = preCrop === null ? pads : preCrop.boardPads;
	// 客户端蒙版会顶掉画板那条带（2b) 把 LoadImageMask 接到画板的遮罩输入上）：这一趟遮罩就不是外补带了，
	// 无论是 1b) 的空带校验还是 3) 的 bbox 自算，都只能按「遮罩来源不是画板那条带」处理。
	const maskTakesOver = typeof options.maskRef === "string" && options.maskRef !== "";
	/* 0.9.10 t23（F-R8-1）：除插件蒙版档之外，作者自己把上游遮罩接进画板也算「遮罩来源不是画板那条带」。
	   这一步排在 2b) 注入【之前】读图 ⇒ 这里看到的连线必然是作者图上的（插件那枚 dsh_outpaint_mask 还不存在），
	   所以不必传 pluginMaskIds；下面 cropFactor 那一档复用同一个量，表达的是同一个意思。 */
	const boardMaskLink = outpaintBoardMaskLink(graph, boardId);
	const maskFromUpstream = boardMaskLink !== null && boardMaskLink.plugin !== true;

	/* ---- 1b) 0.9.10 需求⑧（R8）：GH 裁剪/回填链上「四边没有任何向外补边」的组合，写图之前点名拒绝 ----
	   必须在任何 writeWidget 之前：这条拒绝不该改动画布上任何一个字节（与 0.9.9 预裁拒绝同一纪律）。
	   机制（一步步，都有源码）：画板遮罩 = 那条外补带（1=外补区，见 detectOutpaintChain 那边的口径注释）；
	   带为空 ⇒ 遮罩全黑 ⇒ GH 遮罩裁剪按 `纯白像素总数 < 10` 把遮罩整张换成全白（遮罩裁剪V2.py:211-213）
	   ⇒ 裁剪框 = 整块画布 ⇒ 模型重绘整张 ⇒ GH_CropRestore 按全画布遮罩把重绘结果整张贴回
	   ⇒ 成图里一个原图像素都不留。以前这一支只会落到 cropFactor.mode="cover" 的兜底系数档，
	   回执只说一句「原图区不再逐像素守恒」，而实际后果比那句话严重得多（用户看到的
	   「向内扩后成图完全没有原图要素」= 四边全为负：画布比原图小、带为空、遮罩全黑）。
	   带着客户端蒙版提交时不校验：那时遮罩由蒙版说了算（蒙版自己有没有白区是另一件事，2b) 那条拒绝管它）。
	   0.9.10 t23 两处收正（t12 复审 F-R8-1 medium / F-R8-2 low）：
	   · F-R8-2：判空不再依赖画布（见 outpaintBandIsEmpty 那条注释）—— canvas=null 以前能绕过这条护栏；
	     「面积 < 白像素下限」那一支仍然要 canvas，因为面积本身要靠画布算。
	   · F-R8-1：画板遮罩被作者从上游接线时（真夹具 tests/fixtures/outpaint-goohai-real.json 里 #49 的遮罩 ← #57
	     LoadImage 的 MASK 出参：有 alpha ⇒ 1−alpha，无 alpha ⇒ 全零）不能按「画板白区=外补带」拒绝：那种图的
	     重绘区由上游那张遮罩决定，与空带无关 ⇒ 改成一行如实 note，把两种机制分开说。
	   0.9.10 t25（t24 复审 F-R8-5 medium · 队长裁定：需求⑧ 在出厂条目上必须硬拦，不能被 note 掩盖）把 F-R8-1
	   那句「白区可以存在」收成正向证据：画板遮罩接的正是某颗 `LoadImage` 的 MASK 出参时，白区【不是没有】必须拿出
	   证据 —— 插件把那颗 LoadImage 的原图字节取回来解码 alpha，数出**全透明像素** ≥ GH_MASK_WHITE_FLOOR 才放行
	   （与 GH 遮罩裁剪自己那条 `纯白像素总数 < 10` 同口径）。为什么必须解码数像素：「原图有 alpha 通道」不够 ——
	   alpha 全是 255 的 RGBA 图，MASK 仍旧整幅全黑（ComfyUI nodes.py:1761-1772 + 遮罩裁剪V2.py:209-213），R8 现场
	   照旧；现成的 imageHasAlpha 只看 IHDR 的 colorType，判不出这一层。取不到证据 ⇒ 照旧 422，不假放行。
	   上游不是 LoadImage 的 MASK 出参（LoadImageMask、任意 mask 节点）时仍旧放行 + note：那种遮罩的白区不来自原图
	   alpha，插件没有可解码的取证路，硬拒会误伤 0.9.9 那条「裁一块重绘」的正常用法。 */
	if (kit.cropId !== null && !maskTakesOver && boardPads !== null && cropInputsComeFromBoard(graph, kit)) {
		const emptyBandPads = outpaintBandPads(boardPads);
		const emptyBandArea = outpaintBandAreaPx(emptyBandPads, geometry.canvas);
		const bandZeroOnBothAxes = outpaintBandIsEmpty(emptyBandPads);
		const bandTinyWithCanvas = !bandZeroOnBothAxes && geometry.canvas !== null
			&& emptyBandArea !== null && emptyBandArea < GH_MASK_WHITE_FLOOR;
		const bandEmptyHere = bandZeroOnBothAxes || bandTinyWithCanvas;
		if (!bandEmptyHere) {
			// 带还在 ⇒ 画板出参的遮罩就是那条带（1=外补区），白区天然存在：既不取证也不需要拒绝。
		} else {
			const signed = PAD_KEYS.map((key) => `${CN_PAD_NAME[key]} ${boardPads[key]}`).join(" / ");
			const canvasShown = geometry.canvas === null
				? "这次连画布都算不出（原图尺寸取不到），而两轴带宽为 0 与画布多大无关"
				: `画布 ${geometry.canvas.width}×${geometry.canvas.height}`;
			const bandShown = bandZeroOnBothAxes
				? `${canvasShown}，两轴向外的带宽都是 0，一条带都拼不出来`
				: `${canvasShown} 上外补带面积 ${emptyBandArea}px < ${GH_MASK_WHITE_FLOOR}px`;
			if (maskFromUpstream) {
				/* 遮罩来自上游（不是 2b) 注入的蒙版）：白区跟那张上游遮罩走，与「带为空」无关 ⇒ 不能按带模型拒。
				   但「白区可以存在」在 LoadImage 那一支是要拿证据的（见上面 t25 那段注释），证据不足就照旧 422。 */
				const maskFromLoadImage = boardMaskLink.class === "LoadImage" && boardMaskLink.slot === 1;
				const evidence = options.maskAlphaEvidence ?? null;
				const transparentPixels = evidence !== null && Number.isInteger(evidence.pixels) ? evidence.pixels : null;
				if (maskFromLoadImage && transparentPixels !== null && transparentPixels >= GH_MASK_WHITE_FLOOR) {
					notes.push(`四边（${signed}）按外补带模型算不出任何一条向外的补边（${bandShown}），但这次【不按空带拒绝】：画板 ${boardId} 的「${boardMaskLink.input}」接的是上游 ${boardMaskLink.id}（LoadImage 的 MASK 出参），而插件把那颗 LoadImage 的原图（${evidence.filename ?? "文件名未记"}）的 alpha 通道解码数过：全透明像素 ${transparentPixels} 个 ≥ ${GH_MASK_WHITE_FLOOR} ⇒ 那张 MASK 确有白区（白=透明处）。`
						+ `「空带 ⇒ 遮罩全黑 ⇒ 被换成全白 ⇒ 裁剪框=整画布 ⇒ 整张重绘」这条 R8 链在这颗图上不成立：LoadImage 的 MASK = 1−alpha（ComfyUI nodes.py:1761-1772），0.9.10 t23 F-R8-1 / t25 F-R8-5 取证。`
						+ `代价换一种：重绘区完全由 ${boardMaskLink.id} 那张遮罩决定 —— 它白在哪就重绘哪里，其余原图区逐像素贴回；插件不替你造带，也不把这条链说成「四边外补」。`
						+ `要的是「裁掉原图一块、只重绘那块」，这条链在这个前提下可用；要的是四边外补，就别把四边都给成 0/负。`);
				} else if (maskFromLoadImage) {
					/* F-A2（1.0.0 t6）：以前两种真因糊成同一句「运行侧没递证据」：① 取证跑过了但字节取不到 /
					   解码不出 alpha（lib/runtime.js 的 outpaintMaskAlphaEvidence 在【本地读】与 /view 两条路上
					   各自填了 reason 与 source）；② 这一趟压根没跑取证（evidence === null）。两种出路不同：
					   前者是先确认那颗 LoadImage 指向的文件还在原处、或重新提交原图；后者才是换一张确有透明的 PNG。
					   现在分开说，并把走的是哪一路点名。①②③ 三条出路照旧（0.9.10 的钉不撤）。 */
					const evidenceFilenameShown = evidence !== null && typeof evidence.filename === "string" && evidence.filename !== "" ? evidence.filename : "文件名未记";
					const evidenceReasonShown = evidence !== null && typeof evidence.reason === "string" && evidence.reason !== ""
						? evidence.reason
						: "那条字节里解码不出可用的 alpha（不是 PNG，或 PNG 没有插件能读的透明通道）";
					const evidenceShown = transparentPixels === null
						? (evidence === null
							? "运行侧没有把证据递进来（这一趟插件压根没去取那颗 LoadImage 的原图字节 —— 这是【取证没跑起来】，不等于「图里没有透明像素」）⇒ 按保守处理，不假放行"
							: `插件去取了那颗原图（${evidenceFilenameShown}）的 alpha，走的是【${evidence.source ?? "未记的一路"}】这一路，没取到可用证据：${evidenceReasonShown}。这是「那张图取不到 / 读不出」，不是「图里没有透明像素」⇒ 按保守处理，不假放行；先确认那颗 LoadImage 里写的文件名还在那条路上（input 目录或本地路径），或把原图重新提交一次再跑这一发`)
						: `那颗原图（${evidence?.filename ?? "文件名未记"}）里全透明像素只有 ${transparentPixels} 个（< ${GH_MASK_WHITE_FLOOR}）`;
					throw new OutpaintKitError(
						`四边没有一条向外补（${signed} ⇒ ${bandShown}），而画板 ${boardId}（${classOf(board)}）的「${boardMaskLink.input}」接的是上游 ${boardMaskLink.id}（LoadImage）的 MASK 出参：这张原图【没有可用的透明像素】——${evidenceShown}。`
						+ "LoadImage 的 MASK 就是 1−alpha（ComfyUI nodes.py:1761-1772）：不带 alpha 通道、或者带 alpha 却没有一个全透明像素时，它是一张整幅全黑的遮罩（不带 alpha 时是 64×64 全黑）。"
						+ "遮罩整幅黑 ⇒ GH 的遮罩裁剪按「纯白像素总数 < 10」把空遮罩整张换成全白（遮罩裁剪V2.py:211-213），裁剪框随之 = 整块画布 ⇒ 模型重绘整张图，回填节点再把重绘结果整张贴回 ⇒ 成图里一个原图像素都不留（0.9.10 需求⑧ R8：「向内扩后成图完全没有原图要素」）。"
						+ "带 alpha 通道也不等于遮罩有白区：alpha 全是 255 的 RGBA 图，MASK 同样整幅全黑 —— 所以插件是把 alpha 解码数过才下这个判断（0.9.10 t25 F-R8-5）。三条出路："
						+ "① 在扩图卡片里自己画一张蒙版提交（蒙版档由插件把 LoadImageMask 接进画板，不受这条限制）；"
						+ `② 换一张确有透明像素的 PNG（全透明像素 ≥ ${GH_MASK_WHITE_FLOOR} 个，插件才认这条链的遮罩有白区）；`
						+ `③ 至少给一条边正的像素（哪怕 ${GH_MASK_WHITE_FLOOR}px）：原图按原位逐像素贴回，只有那条带由模型生成。`,
						{
							node: kit.cropId,
							class: classOf(graph[kit.cropId]),
							board: boardId,
							got: {
								padsPx: pads, boardPads, bandPads: emptyBandPads, bandAreaPx: emptyBandArea,
								bandZeroOnBothAxes, whiteFloor: GH_MASK_WHITE_FLOOR, canvas: geometry.canvas,
								boardMask: boardMaskLink, maskAlpha: evidence, transparentPixels,
							},
						},
					);
				} else {
					notes.push(`四边（${signed}）按外补带模型算不出任何一条向外的补边（${bandShown}），但这次【不按空带拒绝】：画板 ${boardId} 的「${boardMaskLink.input}」接的是上游 ${boardMaskLink.id}（${outpaintBoardMaskUpstreamShown(boardMaskLink)}）的遮罩。`
						+ `${outpaintBoardMaskMechanismClause(variant)}。带为空时裁后原图 = 整块画布，于是画板出参的遮罩就是上游那张，白区可以存在，`
						+ `「空带 ⇒ 遮罩全黑 ⇒ 被换成全白 ⇒ 裁剪框=整画布 ⇒ 整张重绘」这条 R8 链在这颗图上未必成立（0.9.10 t23 F-R8-1）。`
						+ `但插件写图之前证明不了它到底有没有白区：那颗节点不是 LoadImage 的 MASK 出参，白区不来自原图 alpha，插件没有可解码的取证路 ⇒ 这一支只能放行 + 如实登记（0.9.10 t25 F-R8-5）。`
						+ `后果请自己担：重绘区完全由 ${boardMaskLink.id} 那张遮罩决定，它要全黑就仍旧整张重绘、原图一个像素不留；要稳就先确认那张遮罩有白区（或在扩图卡片里自己画蒙版）。`);
				}
			} else {
				/* 0.9.11 R2：四边全负、一条向外的补边都拼不出来 ⇒ 不再重绘整张，改走【只裁不采样】
				   （上面 applyInnerCropOnlyDelivery 的注释写了为什么这算真修而不是又一个护栏）。
				   只收「至少有一条边是负的」：四边全 0 压根不是向内裁（那是「等于不扩」的退化请求），
				   0.9.10 那条拒绝照旧 —— 那条链上它同样会整张重绘，拒比默默把原图还回去诚实。
				   下面那条 0.9.10 的 422 只剩两种触发方式：① 四边全 0；② 退化带 —— 有向外的带但面积不足
				   GH_MASK_WHITE_FLOOR（1–9px）：GH 把「纯白像素总数 < 10」的遮罩整张换成全白
				   （遮罩裁剪V2.py:211-213），那条链必然整张重绘，只能拒；文案逐字保持 0.9.10，
				   它教的「至少留正的像素（哪怕 10px）」正是这两支的出路。 */
				if (bandZeroOnBothAxes === true && PAD_KEYS.some((key) => Number(pads[key]) < 0)) {
					const inner = applyInnerCropOnlyDelivery(graph, kit, board, boardId, boardImageInput, pads, geometry, options, { injected, pruned, written, notes });
					/* 整条采样链不再参与：提示词注入（含减灰句）与裁剪框系数这一发都不发生，
					   所以 cropFactor 明确给 null（runtime.js:2822 按 null 跳过，回执不会谎报一个裁剪框）。 */
					return { injected, pruned, written, notes, promptInjected: false, cropFactor: null, innerCropOnly: inner };
				}
				throw new OutpaintKitError(
					`四边没有一条向外补（${signed} ⇒ ${bandShown}），`
						+ `而裁剪节点 ${kit.cropId}（${classOf(graph[kit.cropId])}）的「图像」「遮罩」都接在画板 ${boardId}（${classOf(board)}）上：带为空就是画板遮罩整张为黑，`
						+ "GH 的遮罩裁剪会把全黑遮罩整张换成全白（遮罩裁剪V2.py:211-213），裁剪框随之 = 整块画布 ⇒ 模型重绘整张图，回填节点再把重绘结果整张贴回，"
						+ "成图里一个原图像素都不留（0.9.10 需求⑧ R8：「向内扩后成图完全没有原图要素」就是这么来的）。"
						+ "插件不会替你凭空造一条带（那要改画板自己的语义），三条出路："
						+ `① 至少给一条边留正的像素（哪怕 ${GH_MASK_WHITE_FLOOR}px）：原图按原位逐像素贴回，只有那条带由模型生成；`
						+ "② 只想裁掉原图边缘再重绘 → 别走扩图链，改用生图/编辑（或在扩图卡片里自己画一张蒙版，蒙版档不受这条限制）；"
						+ `③ 向内和向外同时要 → 向内那几条留负、再至少给另一条边正的像素（${BOARD_VISUAL} 先裁后补、core-pad 由上游预裁先裁，守恒式照样成立）`,
					{
						node: kit.cropId,
						class: classOf(graph[kit.cropId]),
						board: boardId,
						got: {
							padsPx: pads, boardPads, bandPads: emptyBandPads, bandAreaPx: emptyBandArea,
							bandZeroOnBothAxes, whiteFloor: GH_MASK_WHITE_FLOOR, canvas: geometry.canvas,
							boardMask: outpaintBoardMaskLink(graph, boardId),
						},
					},
				);
			}
		}
	}

	/* ---- 1) 画板：像素边距直插（recon B5 P1） ---- */
	if (variant === "visual" || variant === "direction") {
		// 单位=像素 才安全：百分比要跟着原图尺寸走，插件已经算成像素了（recon B1 的 signature 陷阱）。
		if (hasInput(board, "单位")) writeWidget(graph, written, boardId, "单位", "像素", "mode 换算成像素边距，避免百分比口径二次取整");
		if (pads !== null) {
			/* 0.9.11 复测② D6（关键一处）：写进画板的必须是【boardPads】而不是 `pads`。向内裁的那几条边在
			   预裁计划里已经由上游核心 `ImageCrop` 扣掉（`preCrop !== null` 时画板的图像输入已经接到那颗节点），
			   这里若把负号原样写进节点，节点会再裁一次 = 【双重裁】（docs/0.9.10-recon.md:286 早点名过这条隐患：
			   「GH 可视画板自己会内裁，插件又在上游注入 ImageCrop ⇒ 若写进画板的 pads 仍带负号，源会被裁两次」）。
			   以前 visual 档压根不预裁，用 `pads` 恰好等价 ⇒ 隐患一直没暴露；D6 把预裁接到 visual 档上之后必须改这一句。
			   direction 档不预裁 ⇒ `boardPads === pads`，行为一字不变。 */
			const writePads = boardPads ?? pads;
			for (const [name, key] of [["左", "left"], ["右", "right"], ["上", "top"], ["下", "bottom"]]) {
				const value = clamp(Math.trunc(writePads[key]), -OUTPAINT_LIMITS.marginAbs, OUTPAINT_LIMITS.marginAbs);
				if (!writeWidget(graph, written, boardId, name, value, `padsPx.${key}`)) notes.push(`画板 ${boardId} 没有「${name}」输入，${key} 边距没写进去`);
			}
		}
		if (variant === "visual") {
			/* 0.9.11 复测② D6 的另一面：这一趟没能预裁（这台 ComfyUI 探不到核心 ImageCrop/CropMask，
			   或读不出原图尺寸）⇒ 向内裁只能退回画板节点自己裁。那条老路正是复测②「内扩后成图和原图无关」的
			   现场：四边含负数时画板自造的补边遮罩会退化，GH 遮罩裁剪按「纯白像素 < GH_MASK_WHITE_FLOOR」
			   把整张遮罩当全白 ⇒ 裁框 = 整块画布 ⇒ 模型重绘整张 ⇒ GH_CropRestore 整张贴回。
			   跑通 ≠ 原图留住了，所以这一条必须当场讲出来，不能只留在注释里。 */
			if (preCrop === null && PAD_KEYS.some((key) => Number(pads?.[key]) < 0)) {
				notes.push(`向内裁这一趟退回「${BOARD_VISUAL}」自己裁（这一发没能在画板上游插核心 ${OUTPAINT_PRECROP_CLASSES.join(" / ")}：这台 ComfyUI 的 /object_info 里没有它，或原图尺寸读不出来）。注意这条老路的边界：节点每轴保底 10% 原图，而四边含负数时它自造的补边遮罩会退化 —— 带面积不足时 GH 的遮罩裁剪按「纯白像素 < ${GH_MASK_WHITE_FLOOR}」把整张遮罩当全白，裁框就成了整块画布，模型重绘整张、GH_CropRestore 整张贴回，成图与原图无关（复测② 的现场）。出路：给这台 ComfyUI 补上核心 \`ImageCrop\`（随核心自带，升级 ComfyUI 即可）后重开这张卡，插件会改成在画板上游预裁 + 守恒转边距，贴回按遮罩黑处逐像素留原图；或者把向内那几条改成 0、只向外补。`);
			}
			// 作者在前端拖过画板会留下 gh_visual_layout；签名对不上时节点会忽略它，签名碰巧对上时
			// 会用作者的旧 pads 覆盖我们的（recon B1:114-118）→ 一律显式清掉，translated 由我们写。
			const layout = geometry.translated === true && geometry.source !== null ? visualLayoutFor(graph[boardId], geometry) : "";
			if (hasInput(board, "gh_visual_layout")) writeWidget(graph, written, boardId, "gh_visual_layout", layout, geometry.translated === true ? "translated=true（拖原图调边距）" : "清掉作者残留的画板布局");
			else if (geometry.translated === true) notes.push(`画板 ${boardId} 没有 gh_visual_layout 输入：translated（拖原图）只能靠像素边距表达`);
			if (hasInput(board, "gh_visual_ratio")) writeWidget(graph, written, boardId, "gh_visual_ratio", "自由比例", "比例由插件自算（4:5/5:4 不在节点比例集里）");
			// 作者写的「最大输出长边」是个上限；比我们要的画布还小时会把画布缩掉 → 抬到我们的长边。
			// t7 F5：写入值必须落在该 widget 自己的口径里（INT 0..8192 step 128，真机 /object_info），
			// 否则提交期被拒；超过 8192 就写 8192（参数层已经在几何上把画布长边钳到 ≤4096，这里只是防御）。
			if (geometry.canvas !== null && hasInput(board, "最大输出长边") && !isLink(board.inputs["最大输出长边"])) {
				const authored = Number(board.inputs["最大输出长边"]);
				const want = Math.max(geometry.canvas.width, geometry.canvas.height);
				const cap = Math.min(BOARD_MAX_SIDE_MAX, Math.ceil(want / BOARD_MAX_SIDE_STEP) * BOARD_MAX_SIDE_STEP);
				if (Number.isFinite(authored) && authored > 0 && authored < cap) {
					writeWidget(graph, written, boardId, "最大输出长边", cap, `作者的上限 ${authored} 会缩掉我们要的画布长边 ${want}（写到 ${BOARD_MAX_SIDE_STEP} 的倍数，上限 ${BOARD_MAX_SIDE_MAX}）`);
					// t7 F5：抬高档位是改了作者的参数，必须进 note（回执里要点名原值与抬到的档位）。
					notes.push(`画板 ${boardId} 的「最大输出长边」从 ${authored} 抬到 ${cap}：我们要的画布长边是 ${want}，这个 widget 只接受 0..${BOARD_MAX_SIDE_MAX} 且按 ${BOARD_MAX_SIDE_STEP} 分档`);
				}
			}
			if (geometry.snap >= 8 && [8, 16, 32, 64].includes(geometry.snap) && hasInput(board, "整除数")) writeWidget(graph, written, boardId, "整除数", geometry.snap, `snap=${geometry.snap} 用节点的整除数口径实现`);
		}
		// 「外补颜色」是这几类画板节点的识别签名之一（recon B4：外补颜色 + 左/右/上/下），按理必然存在；
		// 万一不存在（版本不同 / 改名 / 被连上线）也必须留一行取证 + 一条 note（t7 F1b：静默跳过等于
		// 回执上谎报「固定灰已写入」）。
		if (!writeWidget(graph, written, boardId, "外补颜色", padColor, "Captain 裁定 #2：固定灰")) {
			notes.push(`画板 ${boardId}（${classOf(board)}）的「外补颜色」没能写成 ${padColor}：原因见落点表的 skipped 行（错名 / 被连线），这次的外补底色由节点自己的缺省决定`);
		}
	} else if (variant === "target-wh" && geometry.canvas !== null) {
		writeWidget(graph, written, boardId, "目标宽度", geometry.canvas.width, "目标画布宽");
		writeWidget(graph, written, boardId, "目标高度", geometry.canvas.height, "目标画布高");
		if (pads !== null) {
			const baseH = (geometry.scaledSource ?? geometry.source ?? {}).height ?? 0;
			const baseW = (geometry.scaledSource ?? geometry.source ?? {}).width ?? 0;
			if (baseH > 0 && baseW > 0) {
				writeWidget(graph, written, boardId, "左扩比例", Number((pads.left / baseW).toFixed(4)), "padsPx.left 换算成该节点的扩比例");
				writeWidget(graph, written, boardId, "上扩比例", Number((pads.top / baseH).toFixed(4)), "padsPx.top 换算成该节点的扩比例");
			}
		}
		if (!writeWidget(graph, written, boardId, "外补颜色", padColor, "Captain 裁定 #2：固定灰")) {
			notes.push(`画板 ${boardId}（${classOf(board)}）的「外补颜色」没能写成 ${padColor}：原因见落点表的 skipped 行（错名 / 被连线），这次的外补底色由节点自己的缺省决定`);
		}
	} else if (variant === "ratio-dir" && geometry.ratioPair) {
		writeWidget(graph, written, boardId, "比例宽", geometry.ratioPair.w, "目标比例（该节点自算画布）");
		writeWidget(graph, written, boardId, "比例高", geometry.ratioPair.h, "目标比例（该节点自算画布）");
		if (!writeWidget(graph, written, boardId, "外补颜色", padColor, "Captain 裁定 #2：固定灰")) {
			notes.push(`画板 ${boardId}（${classOf(board)}）的「外补颜色」没能写成 ${padColor}：原因见落点表的 skipped 行（错名 / 被连线），这次的外补底色由节点自己的缺省决定`);
		}
	} else if (variant === "extend-canvas" && pads !== null) {
		/* 0.9.9 需求① D5：`LayerUtility: ExtendCanvasV2` 的四边真机口径是 -99999..99999，且它自己就按
		   `画布 = 原图 + 四边` 拼（extend_canvas_v2.py：width = image.width + left + right、
		   `_canvas.paste(image, box=(left, top))`）⇒ 向内裁原样写进节点，不需要预裁节点，守恒式天然成立。
		   它的输入名是英文（left/right/top/bottom/color），没有 单位 / 外补颜色 / feathering。
		   `invert_mask` 不写：那是作者的参数，插件不替他改语义（蒙版口径相反的问题在 2b) 那条拒绝里点名）。 */
		for (const [name, key] of [["left", "left"], ["right", "right"], ["top", "top"], ["bottom", "bottom"]]) {
			if (!writeWidget(graph, written, boardId, name, pads[key], `padsPx.${key}（该节点自己向内裁，四边 -99999..99999）`)) notes.push(`画板 ${boardId} 没有 ${name} 输入，${key} 边距没写进去`);
		}
		if (hasInput(board, "color")) writeWidget(graph, written, boardId, "color", padColor, "Captain 裁定 #2：固定灰（该节点的外补底色输入叫 color）");
	} else if (variant === "core-pad" && boardPads !== null) {
		// 核心补边节点只有 left/top/right/bottom（+feathering），没有 单位/外补颜色。
		// 0.9.9 需求① a′：向内裁的那几条边已经在画板上游被预裁节点裁掉（见 2c) 与 planInnerCrop），
		// 写进这里的永远是 ≥0 的余量。这里以前是 `Math.max(0, pads.x)`：向内裁被静默丢掉，
		// 插件按裁后的画布算 latent、节点按未裁的原图补边 ⇒ 两边尺寸裂开（缺陷 D7）。现在这条退路没了：
		// 要么预裁到位，要么在提交前点名拒绝，绝不夹成 0 蒙混。
		writeWidget(graph, written, boardId, "left", boardPads.left, "padsPx.left（向内裁的部分已由上游预裁节点扣掉）");
		writeWidget(graph, written, boardId, "right", boardPads.right, "padsPx.right（向内裁的部分已由上游预裁节点扣掉）");
		writeWidget(graph, written, boardId, "top", boardPads.top, "padsPx.top（向内裁的部分已由上游预裁节点扣掉）");
		writeWidget(graph, written, boardId, "bottom", boardPads.bottom, "padsPx.bottom（向内裁的部分已由上游预裁节点扣掉）");
		if (hasInput(board, "feathering")) writeWidget(graph, written, boardId, "feathering", 0, "外补色就是纯灰，羽化只会糊边");
	} else if (pads === null) {
		notes.push("四边边距算不出来（读不出原图尺寸）：画板按工作流里作者留下的参数执行");
	}

	/* ---- 2) 原图缩放：插一个核心 ImageScale（画板节点没有源缩放输入） ----
	   t7 F2：键集合必须正好是 core ImageScale 的 required（真机 /object_info：image / upscale_method /
	   width / height / crop；没有 `method`，`crop` 又是必填）。多写或漏写都会在提交期被 node_errors 拒掉，
	   整条 prompt 一起失败 —— 与本插件预览链用的同一个契约（lib/runtime.js 的 previewGraph）。 */
	if (geometry.scale !== 1 && geometry.scaledSource !== null && geometry.source !== null) {
		const feed = board !== undefined && isLink(board.inputs?.[boardImageInput]) ? { from: String(board.inputs[boardImageInput][0]), slot: Number(board.inputs[boardImageInput][1]) || 0 } : null;
		if (feed !== null) {
			const scaleId = OUTPAINT_SCALE_INJECT_ID;
			graph[scaleId] = {
				class_type: "ImageScale",
				inputs: {
					image: [feed.from, feed.slot],
					upscale_method: UPSCALE_METHOD,
					width: geometry.scaledSource.width,
					height: geometry.scaledSource.height,
					crop: "disabled",
				},
				_meta: { title: "dsh-comfyui 原图缩放（scale 参数）" },
			};
			injected.push(scaleId);
			graph[boardId].inputs[boardImageInput] = [scaleId, 0];
			written.push({ node: scaleId, input: CORE_IMAGE_SCALE_REQUIRED.join("/"), value: `${geometry.scaledSource.width}×${geometry.scaledSource.height}`, why: `scale=${geometry.scale}（crop=disabled，等比缩放不变形）` });
			// t7 F2 的另一半：scale≠1 时 49 的「图像」被改接到缩放节点之后，而 49.遮罩 仍来自原 LoadImage。
			// 不插第三方 mask 缩放器 —— core ImageScale 只有 1 个 IMAGE 输出，把它的产物接进 MASK 输入会被
			// 类型校验当场拒掉（真机 /object_info）。画板节点自己会把遮罩重采样到「图像」输入的尺寸：
			// Goohaitools `外补画板（可视化）.py:159-160` 的 F.interpolate(size=(height,width))，
			// 而插件的 scale 是两轴同一个系数，所以遮罩与原图仍然对齐。这条证据写进 note，别让下一个人再查。
			if (hasInput(board, boardMaskInput) && isLink(board.inputs[boardMaskInput])) {
				notes.push(`scale=${geometry.scale}：画板 ${boardId} 的「${boardImageInput}」已改接 ${scaleId}（${UPSCALE_METHOD}, crop=disabled），「${boardMaskInput}」仍接原上游 —— 画板节点会把遮罩 F.interpolate 到缩放后图像的尺寸（外补画板（可视化）.py:159-160），两轴同系数缩放不改变遮罩与原图的对齐；core ImageScale 没有 MASK 输出，硬接会类型错，所以不插第三方遮罩缩放`);
			}
		} else {
			notes.push(`原图缩放 scale=${geometry.scale} 没生效：画板 ${boardId} 的「${boardImageInput}」输入没有上游可插缩放节点`);
		}
	}

	/* ---- 2b) 客户端画的外补蒙版：上传后接进画板的「遮罩」（验收⑤的「含蒙版上传」） ----
	   画板节点的遮罩口径是 1=外补区、0=原图区（recon B1:167-168），客户端按同一口径画即可。
	   没有这个输入（3合一 / core-pad）时只留一条说明，不去猜别的输入名。 */
	if (typeof options.maskRef === "string" && options.maskRef !== "") {
		// 0.9.9 需求① D5：ExtendCanvasV2 的遮罩口径与插件相反 —— 它是「把原图遮罩贴进画布」，
		// 1 = 原图区（extend_canvas_v2.py 的 mask 分支 + invert_mask 缺省只在接了遮罩时才生效），
		// 而插件与孤海画板那套是 1 = 外补区（见本函数 3) 与 recon B1:167-168）。接上去会补错地方，
		// 所以这条路径点名拒绝，而不是自作主张取反（取反 = 替用户改语义，且 invert_mask 还掺在里面）。
		if (variant === "extend-canvas") {
			throw new OutpaintKitError(`画板 ${boardId}（${classOf(board)}）的遮罩口径与插件相反：这个节点的「mask」是贴进画布的原图遮罩（1 = 原图区），插件和孤海画板那套画的是 1 = 外补区 —— 直接接上去会补错区域，插件不替你猜取反。这次请只用四边边距（向内扩照常可用：这个节点的四边本来就接受负数），或者把画板换成「${BOARD_VISUAL}」/core-pad 那两档再来画蒙版`, { node: boardId, class: classOf(board) });
		}
		if (hasInput(board, boardMaskInput) || variant !== "unknown") {
			const maskId = "dsh_outpaint_mask";
			graph[maskId] = {
				class_type: "LoadImage",
				inputs: { image: options.maskRef, upload: "image" },
				_meta: { title: "dsh-comfyui 外补蒙版（客户端绘制后上传）" },
			};
			injected.push(maskId);
			graph[boardId].inputs[boardMaskInput] = [maskId, 1];
			written.push({ node: boardId, input: boardMaskInput, value: `${maskId}.1`, why: "客户端绘制的外补蒙版（1=外补区，与画板节点口径一致）" });
		} else {
			notes.push(`画板 ${boardId} 没有「${boardMaskInput}」输入：上传的蒙版没有落点（该变体只按边距/目标尺寸补边），已忽略`);
		}
	}

	/* ---- 2c) 向内扩的预裁（0.9.9 需求① a′；0.9.11 复测② D6 起 core-pad 与 visual 两档都走）：四边里有负数时插 ----
	   位置必须在画板**上游**：下游的 carrier（`linked` 把尺寸节点的 image 改接画板 / `GetImageSize` 直接读画板）
	   量的是画布，预裁插在画板之后会让它们量到错的尺寸（勘探 §2.5）。有 scale 时顺序是
	   原图 → dsh_outpaint_scale → dsh_outpaint_crop → 画板；预裁的 x/y/width/height 用**缩放后**的像素
	   （geometry.scaledSource），与写进画板的那份余量同一口径。蒙版按同一个 box 走核心 `CropMask`，
	   保持遮罩与裁后原图对齐（CropMask 只裁 MASK，nodes_mask.py:225-249）。 */
	if (preCrop !== null) {
		const imageLink = isLink(board?.inputs?.[boardImageInput]) ? board.inputs[boardImageInput] : null;
		if (imageLink === null) {
			throw new OutpaintKitError(`向内扩（四边含负数）要在画板 ${boardId}（${classOf(board)}）的「${boardImageInput}」上游插预裁节点，但那个输入现在没有上游可插 ⇒ 插件裁不了原图，也不会把负边距夹成 0 蒙混（那等于偷偷不裁）。把原图接进画板，或把这几条边改成 ≥0`, { node: boardId, class: classOf(board), input: boardImageInput });
		}
		const cropId = OUTPAINT_PRECROP_INJECT_ID;
		graph[cropId] = {
			class_type: "ImageCrop",
			inputs: { image: [String(imageLink[0]), Number(imageLink[1]) || 0], width: preCrop.width, height: preCrop.height, x: preCrop.x, y: preCrop.y },
			_meta: { title: "dsh-comfyui 向内预裁（四边里为负的那几条先裁原图）" },
		};
		injected.push(cropId);
		graph[boardId].inputs[boardImageInput] = [cropId, 0];
		written.push({ node: cropId, input: "image/width/height/x/y", value: `${preCrop.width}×${preCrop.height} @(${preCrop.x},${preCrop.y})`, why: `向内扩：原图 ${preCrop.base.width}×${preCrop.base.height} 先裁成 ${preCrop.width}×${preCrop.height}，裁掉的量转进画板边距（守恒：画布 ${geometry.canvas?.width ?? "?"}×${geometry.canvas?.height ?? "?"}）` });
		const maskLink = isLink(board?.inputs?.[boardMaskInput]) ? board.inputs[boardMaskInput] : null;
		if (maskLink !== null) {
			const maskCropId = OUTPAINT_PRECROP_MASK_INJECT_ID;
			graph[maskCropId] = {
				class_type: "CropMask",
				inputs: { mask: [String(maskLink[0]), Number(maskLink[1]) || 0], width: preCrop.width, height: preCrop.height, x: preCrop.x, y: preCrop.y },
				_meta: { title: "dsh-comfyui 向内预裁：遮罩按同一个 box 裁" },
			};
			injected.push(maskCropId);
			graph[boardId].inputs[boardMaskInput] = [maskCropId, 0];
			written.push({ node: maskCropId, input: "mask/width/height/x/y", value: `${preCrop.width}×${preCrop.height} @(${preCrop.x},${preCrop.y})`, why: "遮罩与裁后原图对齐（同一个 box，核心 CropMask 只裁 MASK）" });
		}
		if (variant === "visual") {
			/* 0.9.11 复测② D6：这一档以前由节点自己向内裁（每轴保底 10%），四边含负数时画板自造的那条补边遮罩会
			   退化 ⇒ GH 遮罩裁剪按「纯白像素 < GH_MASK_WHITE_FLOOR」把遮罩当整张全白 ⇒ 裁框 = 整块画布 ⇒ 模型重绘
			   整张 ⇒ GH_CropRestore 整张贴回 = 原图不守恒（复测② 的现场）。预裁之后遮罩是非退化的向外带，守恒回来。 */
			notes.push(`向内扩（visual 档）：这一趟改由插件在画板上游用核心 \`ImageCrop\` 真裁原图（0.9.11 复测② D6），画板只看到真正的向外带 —— 以前由「${BOARD_VISUAL}」自己向内裁（每轴保底 10% 原图），那条路在四边含负数时画板自造的补边遮罩会退化（带面积不足 → 遮罩裁剪V2 把整张遮罩当全白 → 裁框=整块画布 → 模型重绘整张 → \`GH_CropRestore\` 整张贴回，原图一个像素不剩，就是复测②「内扩后成图和原图无关」的现场）。现在贴回按「遮罩黑处留原图」逐像素守恒，只有真正的向外带由模型生成`);
		}
		notes.push(`向内扩：已在画板 ${boardId} 上游插核心 \`ImageCrop\`（${cropId}）把原图 ${preCrop.base.width}×${preCrop.base.height} 裁成 ${preCrop.width}×${preCrop.height}（左上角 (${preCrop.x},${preCrop.y})），裁掉的 ${PAD_KEYS.filter((key) => pads[key] < 0).map((key) => `${CN_PAD_NAME[key]} ${pads[key]}`).join("、")} 转进画板边距 → 四边写成 ${boardPads.left}/${boardPads.right}/${boardPads.top}/${boardPads.bottom}（≥0），画布仍是 ${geometry.canvas?.width ?? "?"}×${geometry.canvas?.height ?? "?"}${maskLink !== null ? `；遮罩按同一个 box 走核心 \`CropMask\`（${OUTPAINT_PRECROP_MASK_INJECT_ID}）` : ""}${options.cropNodeReady === undefined ? "；这一趟没有取 /object_info 读数（没探过），预裁按核心节点照常注入 —— 提交若报「没有 ImageCrop 这个节点类」，请升级这台 ComfyUI 或换一条带「孤海外补画板可视化」的工作流" : ""}`);
	}

	/* ---- 3) 裁剪节点（24 GH_MaskCropV2）固定成守恒档（keepKit 缺省 true） ----
	   0.9.0 只把 扩展系数 钉成恒等 1.0，单边扩图时裁剪框被缩成那条补边带 ⇒ 模型参考只剩被放大几倍的灰带，
	   最后由 GH_CropRestore 羽化贴回画布 —— 用户看到的「原图参考很小、像生成后拼合」就是这么来的
	   （t2 R1，docs/0.9.1-outpaint-recon.md §4）。现在按插件写进画板的 pads 反推遮罩 bbox，
	   给每条边算「够到画布边需要多大系数」，> 1 的那几条走 PrimitiveFloat 连线注入（widget 上限 3.0）。
	   bbox 模型不成立的工作流（画板不是裁剪节点的直接上游 / 遮罩被客户端蒙版顶掉 / 向内裁的负 pads /
	   按比例画板拿不到画板实际 bbox）走**覆盖整块画布**的兜底档：裁剪框 = 整画布 ⇒ 原图在模型输入里
	   按原尺寸在场，代价是原图区不再逐像素守恒。只有认不出「扩展系数」这类输入的结构才原样不动。 */
	const cropFactor = { mode: null, bbox: null, bboxWidth: null, bboxHeight: null, shortSide: null, needed: null, factors: null, cropBox: null, note: null, nodes: [], bandPads: null, bandAreaPx: null };
	if (kit.cropId !== null) {
		const crop = graph[kit.cropId];
		if (keepKit) {
			for (const [name, value] of [["遮罩填充", false], ["输出尺寸", "原像素"], ["倍数取整", 0]]) {
				if (hasInput(crop, name)) writeWidget(graph, written, kit.cropId, name, value, "keepKit：原图区逐像素守恒（recon B5 步骤 4）");
			}
		}
		// t7 F4：真图里 24 的四条 扩展系数上/下/左/右 全是从同一个 39 节点扇出来的连线
		// （上/下 ← 39[1]，左/右 ← 39[3]）。逐条 hardwireNumber 时 exceptLinks 只点名一条，
		// cutSetFromClosure 的「别剪掉还有消费者的节点」护栏会把 39 保住 → 四条线一条都摘不掉，
		// 四个 widget 写不进去（真机 24 根本没有一个叫 `扩展系数` 的输入）。
		// applyExpansionFactors 保留了这条摘链纪律（按生产者去重，一次摘扇出），再逐条落值。
		let padFactors = null;
		let padErr = null;
		const cropTakesBoard = cropInputsComeFromBoard(graph, kit);
		/* 0.9.10 需求⑧（R8）：系数按**向外那条带**的真实位置算，喂的是写进画板的那几条边（boardPads：
		   core-pad 一档已由预裁把向内部分扣掉），并向内裁的负数取 max(0,·)（outpaintBandPads）。
		   以前这里直接喂 geometry.padsPx：四边含负数时 outpaintMaskBBox 返回 null ⇒ 整条链退回 cover 档，
		   回执还印一句「原图区不再逐像素守恒」，其实带是存在的，bbox 只是被负号弄丢了——真机那颗
		   （-418/418/869/564，画布 2048×3481，带面积 3.79M px）就是这种：明明有带，却给了 3481 的荒谬系数。
		   四边全为正的边距下 bandPads 与 padsPx 逐键相同 ⇒ 这条改动对既有档位一字不变（0.9.1 R1 的钉不破）。
		   带完全为空的组合已经在 1b) 提交前拒绝，走不到这里。 */
		const bandPads = outpaintBandPads(boardPads);
		cropFactor.bandPads = bandPads;
		cropFactor.bandAreaPx = outpaintBandAreaPx(bandPads, geometry.canvas);
		/* 蒙版档不进去：那时画板出参的遮罩是 LoadImageMask 那份，bbox 不再是这条带 ⇒ 老实用 cover 档。
		   （以前这里只看「crop 的两条线是不是从画板来的」，带蒙版提交时会把 pads 反推的 bbox 说成真话——
		   0.9.10 顺手把它收正，note 里那句「客户端蒙版」从此名副其实。） */
		if (cropTakesBoard && !maskTakesOver && bandPads !== null && geometry.canvas !== null) {
			try {
				padFactors = outpaintExpansionFactors(bandPads, geometry.canvas);
			} catch (error) {
				padErr = error instanceof Error ? error.message : String(error);
			}
		}
		if (padFactors !== null) {
			cropFactor.mode = "pads";
			cropFactor.bbox = padFactors.bbox;
			cropFactor.bboxWidth = padFactors.bboxWidth;
			cropFactor.bboxHeight = padFactors.bboxHeight;
			cropFactor.shortSide = padFactors.shortSide;
			cropFactor.needed = padFactors.needed;
			cropFactor.factors = padFactors.factors;
			cropFactor.cropBox = padFactors.cropBox;
			/* 0.9.11 复测② D6：触发条件从「写进画板的四边含负数」换成【这次请求的四边含负数】。
			   预裁把向内那几条折成 ≥0 之后 boardPads 里已经没有负号 ⇒ 这句话再也印不出来（0.9.10 t23 的
			   两条 note 钉的就是它，tests/verify-0.9.10-outpaint-inner.mjs:475-476），用户也就看不到
			   「bbox 按向外那条带算、没退回整画布兜底」这句实话。现在按 geometry.padsPx 判，并点名向内那几条
			   到底是谁裁的（上游预裁 / 画板自己裁）—— 同一趟里两条路都要能解释自己。 */
			if (pads !== null && PAD_KEYS.some((key) => Number(pads[key]) < 0)) {
				const asked = PAD_KEYS.map((key) => `${CN_PAD_NAME[key]} ${pads[key]}`).join(" / ");
				const writtenToBoard = boardPads === null ? "（这一趟没有写画板四边）" : `写进画板的四边 ${PAD_KEYS.map((key) => `${CN_PAD_NAME[key]} ${boardPads[key]}`).join(" / ")}`;
				const inward = PAD_KEYS.filter((key) => Number(pads[key]) < 0).map((key) => `${CN_PAD_NAME[key]} ${pads[key]}px ${preCrop !== null ? "已由上游核心 ImageCrop 预裁裁掉" : "由画板节点自己裁"}`).join(" / ");
				cropFactor.note = `向内扩与向外补同轴（这次请求的四边 ${asked}；${writtenToBoard}）：遮罩 bbox 按向外的那几条带算（${bandPads.left}/${bandPads.right}/${bandPads.top}/${bandPads.bottom}，向内那几条：${inward}），bbox ${padFactors.bboxWidth}×${padFactors.bboxHeight}，不退回整画布兜底档`;
			}
			/* 0.9.10 t23（F-R8-1）：画板的遮罩被作者从上游接线时，上面这份 bbox/裁剪框是【按外补带反推的对照值】：
			   节点真正看到的是那张上游遮罩，它按自己白区的 bbox 与最短边反推扩展量（遮罩裁剪V2.py:227-249），
			   上游另有白区 ⇒ 实际窗口比这里算的大；带全为 0 时这里给的是「整画布 + 系数 1」，节点却只裁上游遮罩那块。
			   这里刻意【不】退回 cover 档：cover 会把系数抬到 max(w,h)，等于替用户把整张重绘一遍，正好毁掉
			   「按 alpha 抠出来的那块重绘」这种图的意图（F-R8-1 要的就是不再误伤它）。 */
			if (maskFromUpstream) {
				cropFactor.note = `${cropFactor.note === null ? "" : cropFactor.note}｜遮罩来源：画板 ${boardId} 的「${boardMaskLink.input}」接的是上游 ${boardMaskLink.id}（${boardMaskLink.class || "类别未知"}）的遮罩 ⇒ 这里的 bbox / 裁剪框只是按外补带反推的对照值，节点实际的裁剪窗口跟那张遮罩的白区走（上游另有白区时窗口比这里算的更大，白区更窄时更小）；系数仍按带来给，不抬到整画布那档（抬上去 = 替你重绘整张，会毁掉按 alpha 重绘的意图）`;
			}
		} else if (geometry.canvas !== null) {
			cropFactor.mode = "cover";
			cropFactor.factors = outpaintCoverCanvasFactors(geometry.canvas);
			cropFactor.cropBox = { x: 0, y: 0, width: geometry.canvas.width, height: geometry.canvas.height };
			cropFactor.note = padErr !== null
				? `裁剪框按整块画布给系数（pads 换算失败：${padErr}）：原图在模型输入里按原尺寸在场，代价是原图区不再逐像素守恒`
				/* 0.9.11 R2：这句以前一律说成「原图区不再逐像素守恒」，把蒙版档也一起抹了 —— 与事实不符，
				   而且正是用户读到的「护栏没有真修」的观感来源。蒙版档（卡片画的那张 / 上游接进画板的那张）
				   由 GH_CropRestore 按遮罩贴回：遮罩黑的地方留原图（逐像素守恒），白的地方才由模型重绘。 */
				: maskTakesOver
					? `裁剪框按整块画布给系数（这次遮罩来自你在扩图卡片里画的那张，不是画板按边距造的那条带）：模型看的是整块画布，但贴回按那张遮罩走 —— GH_CropRestore 遮罩为黑处留原图（逐像素守恒）、为白处才由模型重绘，所以守恒范围 = 蒙版之外那一圈，不是「整张都不守恒」；重绘区多大完全由你画的蒙版决定（0.9.11 R2 把这句话从含糊写准）`
					: "裁剪框按整块画布给系数（遮罩来源不是画板那条带 —— 画板不喂这个裁剪节点 / 按比例画板拿不到画板实际 bbox / 写进画板的边距读不出，t2 R1、backlog P3）：原图在模型输入里按原尺寸在场，代价是原图区不再逐像素守恒";
		} else {
			cropFactor.mode = "off";
			cropFactor.note = `裁剪节点 ${kit.cropId}（${classOf(crop)}）的扩展系数原样不动（算不出目标画布）：裁剪框沿用工作流现算，原图区守恒按工作流理解`;
		}
		/* 这两条 note 的因果根子写在 docs/0.9.1-outpaint-recon.md（§3 的 R1 与 R6：单边外扩时停在 1.0 的
		   扩展系数会把裁剪框缩成只剩那条补边带；作者留在裁剪节点上的旧系数只对上作者自己那次画布）。
		   0.9.4 I-b（#R-4 并入本卡）：那份文档【不入发布包】，模型和用户都查得到这条因果、查不到它的章节号，
		   所以回执文本里只留因果结论，章节号留在这里的注释里（改动人仍找得到出处）。 */
		const applied = applyExpansionFactors(
			graph,
			written,
			notes,
			pruned,
			injected,
			kit.cropId,
			cropFactor.mode === "off" ? null : cropFactor.factors,
			cropFactor.mode === "pads"
				? "keepKit：扩展系数按插件自算的遮罩 bbox 给（单边扩图时，留在 1.0 的系数会把裁剪框缩成只剩那条补边带）"
				: "keepKit：扩展系数按整块画布给（bbox 推不出，兜底档）",
		);
		if (applied === null) {
			notes.push(`裁剪节点 ${kit.cropId}（${classOf(crop)}）上没有 /^扩展系数/ 这类输入，扩展系数原样不动：裁剪框沿用工作流现算`);
			cropFactor.mode = "off";
			cropFactor.factors = null;
			cropFactor.cropBox = null;
		} else {
			cropFactor.nodes = applied.factorNodes.map((entry) => ({ node: entry.node, input: entry.input, side: entry.side, value: entry.value }));
			if (cropFactor.mode === "pads" && cropFactor.cropBox !== null && geometry.canvas !== null) {
				const full = cropFactor.cropBox.width >= geometry.canvas.width && cropFactor.cropBox.height >= geometry.canvas.height;
				if (!full) {
					notes.push(`自算系数后裁剪框 ${cropFactor.cropBox.width}×${cropFactor.cropBox.height} 仍小于画布 ${geometry.canvas.width}×${geometry.canvas.height}（遮罩 bbox ${cropFactor.bboxWidth}×${cropFactor.bboxHeight}，最短边 ${cropFactor.shortSide}）：原图在模型输入里只占一部分，「放大 + 羽化拼合」的观感来自这里`);
				}
			}
		}
		if (cropFactor.note !== null) notes.push(cropFactor.note);
	}
	if (kit.cropId !== null && !keepKit) {
		notes.push(`keepKit=false：${kit.cropId}（${classOf(graph[kit.cropId])}）的守恒参数（遮罩填充 / 输出尺寸 / 倍数取整）不写，但扩展系数仍按上面那档给 —— 不摘链时工作流现算的旧值可能把裁剪框缩成单边带（作者留在裁剪节点上的旧系数只对应它自己那次画布，换一组边距就对不上）；原图区是否逐像素不变按工作流理解`);
	}
	if (kit.restoreId !== null && !keepKit) {
		// 摘掉 25：把它下游的 IMAGE 消费者直接接到 25 的输入来源上。
		const restore = graph[kit.restoreId];
		const src = isLink(restore?.inputs?.["裁剪图像"]) ? [String(restore.inputs["裁剪图像"][0]), Number(restore.inputs["裁剪图像"][1]) || 0] : null;
		if (src !== null) {
			let repointed = 0;
			for (const [id, node] of Object.entries(graph)) {
				if (id === kit.restoreId || !node || !node.inputs) continue;
				for (const [key, value] of Object.entries(node.inputs)) {
					if (isLink(value) && String(value[0]) === kit.restoreId && (Number(value[1]) || 0) === 0) {
						node.inputs[key] = [src[0], src[1]];
						repointed += 1;
					}
				}
			}
			if (repointed > 0) {
				pruned.push(...dropCutNodes(graph, new Set([kit.restoreId])));
				notes.push(`keepKit=false：已摘掉 ${kit.restoreId}（恢复原图分辨率的节点），模型输出按画布尺寸投递`);
			} else notes.push(`keepKit=false 但 ${kit.restoreId} 没有可改接的消费者，保留原节点`);
		} else notes.push(`keepKit=false 但 ${kit.restoreId} 的「裁剪图像」不是连线，无法摘除，保留原节点`);
	}

	/* ---- 4) 缩放节点：把孤海数学链算出来的目标长边换成插件常量 ----
	   t7 F1a：这个输入在真导出里叫 **「将边缩放到」**（`图像缩放V2_孤海`，真机 /object_info 也是
	   「将边缩放到」INT 64..100000），recon B1 抄成「将边缩缩放」。名字由 detectOutpaintKit 扫
	   inputs 解析（kit.scaleTargetInput），插件不再自己拼字面量；写错名以前是静默跳过 →
	   27 滑杆(2560) + 28 数学 那条链活着，latent 拿不到插件的换算，请求长边超过滑杆上限时
	   静默回落 2560，回执里的数字就成了虚构。 */
	if (kit.scaleId !== null && geometry.canvas !== null) {
		const want = Math.max(geometry.canvas.width, geometry.canvas.height);
		const scaleTarget = kit.scaleTargetInput ?? scaleTargetInputOf(graph[kit.scaleId]);
		if (scaleTarget !== null) {
			hardwireNumber(graph, written, pruned, kit.scaleId, scaleTarget, want, "目标画布长边（插件自算，不再走 27 滑杆 + 28 数学）");
		} else {
			notes.push(`缩放节点 ${kit.scaleId}（${classOf(graph[kit.scaleId])}）上没有「将边缩…」这类目标长边输入，插件没处写画布长边 ${want}：这条工作流的缩放仍由作者留下的上游决定（可能覆盖插件的换算）`);
		}
		if (hasInput(graph[kit.scaleId], "整除数") && !isLink(graph[kit.scaleId].inputs["整除数"])) writeWidget(graph, written, kit.scaleId, "整除数", OUTPAINT_LIMITS.roundTo, "latent 必须 32 的倍数（recon B2 ROUND_TO）");
	}

	/* ---- 5) 编码节点：mode=填充、ref_image_size=自动、mask 不接 ---- */
	const encoderId = kit.encoderId;
	if (encoderId !== null) {
		const encoder = graph[encoderId];
		if (hasInput(encoder, "mode") && !isLink(encoder.inputs.mode)) writeWidget(graph, written, encoderId, "mode", "填充", "外补走填充档（recon B2：mode 只有 裁剪/填充）");
		if (hasInput(encoder, "ref_image_size") && !isLink(encoder.inputs.ref_image_size)) writeWidget(graph, written, encoderId, "ref_image_size", "自动", "参考图尺寸交给节点按画布选（recon B2）");
		if (isLink(encoder.inputs?.mask)) {
			// 外补要的是「整块灰区都重绘」，接遮罩会被理解成「只改遮罩里」。recon B5 步骤 7。
			delete encoder.inputs.mask;
			notes.push(`${encoderId} 的 mask 输入已断开（外补语义下接遮罩只会缩小重绘范围）`);
		}
		if (geometry.latent !== null) {
			for (const [name, key] of [["latent_width", "width"], ["latent_height", "height"]]) {
				if (isLink(encoder.inputs?.[name])) {
					// t2 R2：真机 7.latent_width/height 是连线（取自 5[1]/5[2]），widget 写不进去，
					// 回执上那对数字是**推算值** —— 不写出来就没人知道 latent 由谁决定（recon §4 R2）。
					const [srcId, slot] = encoder.inputs[name];
					written.push({
						node: encoderId,
						input: name,
						value: `${srcId}.${slot}`,
						/* 0.9.1 t5（t8 复核 F-3）：这一行是**追踪行**，不是落点行 —— 带 skipped 是这张表既有的口径
						   （见 writeWidget 里那两种 skipped），任何按「写了几个输入」计数的地方都要滤掉它。
						   0.9.1 初版漏了这个标记，于是 latent 是连线的图平白多算两个「直插」。 */
						skipped: "该输入是连线，不是 widget：这一行只交代 latent 由哪个节点决定，插件没有写任何值",
						why: `latent.${key} 由连线决定（插件按目标画布 ${geometry.canvas?.width}×${geometry.canvas?.height} + 整除数 ${OUTPAINT_LIMITS.roundTo} 推算 ${geometry.latent[key]}，见 §4 缩放硬钉）`,
					});
					continue; // 上游缩放节点会喂正确的尺寸
				}
				if (hasInput(encoder, name)) writeWidget(graph, written, encoderId, name, geometry.latent[key], `latent.${key}`);
			}
			if (cropFactor.cropBox !== null
				&& (cropFactor.cropBox.width !== geometry.latent.width || cropFactor.cropBox.height !== geometry.latent.height)) {
				notes.push(`latent ${geometry.latent.width}×${geometry.latent.height} ≠ 裁剪节点实际裁剪框 ${cropFactor.cropBox.width}×${cropFactor.cropBox.height}（crop=${cropFactor.mode}）：模型按裁剪框出图，回执的 latent 只是画布换算值（t2 R2）`);
			}
		}
		// 原图直插：LoadImage 的产物已经由 upload-image-path 换名；这里只保证它接进画板。
		if (kit.loadId !== null && board !== undefined && !isLink(board.inputs?.图像)) {
			graph[boardId].inputs["图像"] = [kit.loadId, 0];
			written.push({ node: boardId, input: "图像", value: `${kit.loadId}.0`, why: "原图直插画板（不经作者提示词/参数链）" });
		}
		if (isLink(encoder.inputs?.image_01) && kit.scaleId === null && geometry.canvas !== null) {
			// image_01 已经是灰底画布（画板产物），宽高比要 ≈ latent，否则节点不走灰区补白（recon B2:240-252）。
			written.push({ node: encoderId, input: "image_01", value: "保持上游画布连线", skipped: "这一行只交代这根连线为什么不动，插件没有写任何值（t8 F-3 的计数口径）", why: "画布宽高比已按 latent 对齐" });
		}
	}

	/* ---- 6) 提示词：剪掉作者链，注入插件节点（value = {{prompt}}，含减灰句） ---- */
	let promptInjected = false;
	if (encoderId !== null && hasInput(graph[encoderId], "prompt")) {
		const encoder = graph[encoderId];
		const wired = isLink(encoder.inputs.prompt);
		const producerId = wired ? String(encoder.inputs.prompt[0]) : null;
		const producerIsPlugin = producerId !== null && isRewriteInjectionNode(graph[producerId]);
		if (wired && !producerIsPlugin) {
			const cut = cutChainForInput(graph, encoderId, "prompt", producerId);
			// t2 R3：作者留在提示词输入上的静态文本（含滑杆→字符串拼接链）整条被摘，条件文本只剩用户文本。
			// 这是设计意图（插件替用户写提示词），但过去没有痕迹 —— 回执只说「prompt ← dsh_prompt」，
			// 用户看不出「作者那套描述灰底的句子已经不在图上」。这里留一条点名清单，不改行为。
			const cutClasses = [...new Set([...cut].map((id) => `${id}(${classOf(graph[id])})`))];
			pruned.push(...dropCutNodes(graph, cut));
			if (cutClasses.length > 0) {
				notes.push(`提示词链上摘掉 ${cutClasses.length} 个作者节点（${cutClasses.slice(0, 8).join("、")}${cutClasses.length > 8 ? "…共 " + cutClasses.length + " 个" : ""}）：条件文本现在只有用户文本 + 减灰句（t2 R3）`);
			}
		}
		const injectId = rewriteInjectionId(graph);
		if (!isRewriteInjectionNode(graph[injectId])) {
			graph[injectId] = {
				class_type: REWRITE_BYPASS_INJECT_CLASS,
				inputs: { value: REWRITE_BYPASS_INJECT_VALUE },
				_meta: { title: "dsh-comfyui 扩图提示词（自动减灰）" },
			};
			injected.push(injectId);
		}
		encoder.inputs.prompt = [injectId, 0];
		promptInjected = true;
		written.push({ node: encoderId, input: "prompt", value: `${injectId}.value = ${REWRITE_BYPASS_INJECT_VALUE}`, why: "用户文本 + 减灰句（走既有占位符注入）" });
	}

	return { injected, pruned, written, notes, promptInjected, cropFactor: kit.cropId === null ? null : cropFactor };
}

/** gh_visual_layout 的 signature 必须和 widget 逐位一致才生效（recon B1:114-118）→ 用刚写进去的值拼。 */
function visualLayoutFor(boardNode, geometry) {
	const inputs = objectInputs(boardNode);
	const source = geometry.scaledSource ?? geometry.source;
	if (source === null || source === undefined) return "";
	const pads = geometry.padsPx ?? { left: 0, right: 0, top: 0, bottom: 0 };
	const signature = [source.width, source.height, inputs["单位"] ?? "像素", pads.left, pads.right, pads.top, pads.bottom];
	return JSON.stringify({ signature, pads: [pads.left, pads.right, pads.top, pads.bottom], translated: true });
}

/* ------------------------------------------------------------------ 无损 JSON 出口（t30 验收④ 根因 1 的兜底网） */

/**
 * 宿主对 comfy_* 工具的返回值做**无损 JSON** 校验：结构里留一个 JSON 表示不出来的洞，整次调用就判
 * `ToolOutputError INVALID_TOOL_OUTPUT / value is not lossless JSON`。语义固定成一张表：
 *   · 对象里值为 `undefined` 的键 → 整个键丢掉（键存在本身就是那个洞）；
 *   · 数组里的 `undefined` / 函数 / symbol → `null`（数组不能缩，长度是语义，JSON.stringify 也是这么补的）；
 *   · 对象里函数 / symbol 值的键 → 丢掉（与 JSON.stringify 同构）；
 *   · `NaN` / `±Infinity` → `null`；
 *   · 循环引用 → `"[Circular]"`（原来 JSON.stringify 直接 throw）；
 *   · 非纯对象（Date / Map / Buffer / 类实例）与 bigint/function/symbol 标量**原样返回**：这些不是插件
 *     会产出的洞，把它拆平反而会把附件对象、路径对象拆坏。
 * copy-on-write：干净的结果**原样返回同一个引用**（产物带里已经发布的记录不会被换成副本，
 * 客户端的 dedupe/signature 也不会因为对象换了而重画），只有真有洞时才产出副本 ——
 * 所以正常路径上这条网没有任何行为变化。
 * 放在叶子模块 lib/outpaint.js：它不 import runtime（runtime 反过来 import 它），所以 runtime 与
 * index 都能拿，不会成环。
 */
export function makeJsonSafe(value, seen = null) {
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value !== "object" || value === null) return value;
	const walk = seen ?? new WeakSet();
	/* 只有**祖先链上**再次出现才算循环：geometry.canvas 与 targetCanvas、payload.ratios 与模块常量
	   OUTPAINT_RATIO_TOKENS 这类「同一个对象被引用两处」是合法形状（JSON 往返只是复制两份），
	   把它们误判成 [Circular] 会把一份干净数据改坏 —— 那比原来的洞更糟。所以进栈/出栈成对，
	   数组同样入栈（arr[0] = arr 这种经数组绕回来的环也必须认）。 */
	if (walk.has(value)) return "[Circular]";
	walk.add(value);
	let dirty = false;
	if (Array.isArray(value)) {
		const copy = new Array(value.length);
		for (let i = 0; i < value.length; i += 1) {
			const item = value[i];
			const safe = item === undefined || typeof item === "function" || typeof item === "symbol" ? null : makeJsonSafe(item, walk);
			if (safe !== item) dirty = true;
			copy[i] = safe;
		}
		walk.delete(value);
		return dirty ? copy : value;
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) {
		walk.delete(value);
		return value;
	}
	const copy = {};
	for (const key of Object.keys(value)) {
		const item = value[key];
		if (item === undefined || typeof item === "function" || typeof item === "symbol") {
			dirty = true;
			continue;
		}
		const safe = makeJsonSafe(item, walk);
		if (safe !== item) dirty = true;
		copy[key] = safe;
	}
	walk.delete(value);
	return dirty ? copy : value;
}

/**
 * GET /comfyui/outpaint/board 的应答体（recon C3 route-A）。放在这里而不是路由里，是因为
 * 客户端卡片、定向套件和以后的 t9 真机取证都要同一份口径：kit 事实 + 原图尺寸 + 一次换算结果
 * + 上下限 + 比例白名单 + 减灰句，一处生成、处处一致。`raw` 里的查询参数非法时不吞：
 * 直接抛 OutpaintParamError，由路由翻译成 400（C4 的码位）。
 * `lenient`（0.9.0 根因 B / P0-B）：载荷层默认 false，谁调用谁显式传。显式传 true 的现在只有两处：工具 preview
 * （outpaintPreviewPayload 内部固定传 true）与 GET /comfyui/outpaint/board 那条路由（t12 已落地 —— 卡片首帧的
 * query 里只有 image / sessionId / cwd，raw 归一化成 {}，不补默认就是一份读不到 limits/kit/padRule 的降级应答）。
 * run 那条（validateOutpaintRunBody + 路由里那次 resolveOutpaintGeometry 预检 + lib/runtime.js 的 paramPolicy）
 * 以及不显式传的调用方都走 false = 与修复前逐字节一致。true 只对「没提供」的字段补默认几何 + note 出空表；
 * 「提供了但非法」的值一律不兜：内核抛的 OutpaintParamError 原样直穿出载荷层，由路由翻回中文 400（t13 收窄，
 * 理由写在下面那段注释里 —— 预览对坏值假装成功，等于给模型一张「看着能跑、run 路同参数必 400」的表）。
 */
export function outpaintBoardPayload({ graph, entryName = null, source = {}, raw = {}, workflowDefaulted = false, sourceUrl = null, sourceUrlReason = null, sourceUrlReasonText = null, lenient = false } = {}) {
	const kit = detectOutpaintKit(graph ?? {});
	// 边距的合法窗口按**识别到的画板变体**给（t7 F6）：±3000 只是可视化的口径，按方向/核心补边
	// 只接受 ≥0。客户端要在提交前就按这个窗口夹，否则表单跑出来的数会被服务端改过。
	const boardVariant = kit.boards.find((b) => b.id === kit.boardId)?.variant ?? null;
	const padRule = variantPadRule(boardVariant);
	const hasRaw = raw !== null && typeof raw === "object" && Object.keys(raw).length > 0;
	/* 0.9.0 根因 B（P0-B）：preview 专用宽松档（Captain 裁定 2 —— 不动上面那条恒真守卫，改调用侧）。
	   只补「缺参数」，不放宽「坏值」，而且 lenient=false（卡片 / 表单 / run 预检）时这一段一行都不执行，
	   行为与今天逐字节一致。补法：
	     · 一个几何参数都没有 → padsPx 四边 0（空表占位，不是建议参数），note 说清；
	     · width/height 只给一边 → 摘掉**在场**的那一个（内核报错点名的 field 正是缺的那一半，
	       照 resolveOutpaintGeometryLenient 里那句「不在场就抛回、在场才 delete」的镜像做，丢不动就只能整条摘掉）+ note；
	     · 摘完之后显式 mode=resolution 没了参数可依 → 退回按参数推断（否则 snapCanvas(undefined) 会算出 NaN 画布）；
	     · 显式 mode=ratio 却没 ratio → 按原图宽高比在白名单里就近取一个占位比例（读不出原图就 1:1）+ note；
	     · 摘干净之后仍然一个可用参数都没有 → padsPx 四边 0 兜底，note 说明这是空表占位；
	     · 内核本身一个字没改（resolveOutpaintGeometry 不含任何宽松开关）：补完缺省之后内核还能抛的，只剩
	       「调用方确实给了值」与「原图本身超出上限」两类，一律原样直穿给路由 → 中文 400（t13 收窄：
	       宽松档只补缺省，绝不吞内核的错，也不再用 notes 冒充一份换算结果）。 */
	const lenientNotes = [];
	let boardRaw = raw ?? {};
	if (lenient === true) {
		boardRaw = { ...boardRaw };
		const present = (key) => boardRaw[key] !== undefined && boardRaw[key] !== null;
		const hasAnyPad = PAD_KEYS.some(present) || present("margins") || present("padsPx") || present("ratios");
		// 进来时到底给过没有几何参数 —— 只影响下面那条 note 的措辞（摘过参数就不能再说「一个都没给」）。
		const geometryGiven = hasAnyPad || present("ratio") || present("width") || present("height");
		if ((present("width") || present("height")) && !(present("width") && present("height"))) {
			const givenKey = present("width") ? "width" : "height";
			const givenValue = boardRaw[givenKey];
			delete boardRaw[givenKey];
			lenientNotes.push(`preview：width 与 height 必须同时给出 —— 这次只收到 ${givenKey}=${shown(givenValue)}，缺另一半；已整条忽略这条目标分辨率（内核点名的 field 正是缺的那一半，在场这一个单独留着也换算不出画布），run 路仍按原文案 400：请在预览表里让用户补齐`);
		}
		if (boardRaw.mode === "resolution" && !(present("width") && present("height"))) {
			delete boardRaw.mode;
			lenientNotes.push("preview：mode=resolution 但没有完整的 width+height —— 已把 mode 退回按参数推断（这次落 pixels），run 路仍要求成对的 width+height");
		}
		if (boardRaw.mode === "ratio" && !present("ratio")) {
			boardRaw.ratio = nearestRatioToken(source);
			lenientNotes.push(`preview：mode=ratio 但没有 ratio —— 本轮按 0.9.2 口径先给一档自洽猜测再 preview：已按原图宽高比就近取白名单里的 ${boardRaw.ratio} 出一张空表占位（这是本轮的猜测值、不是建议参数；卡片上改什么、run 提交什么都由显式参数决定），run 路仍要求显式 ratio`);
		}
		if (!hasAnyPad && !present("ratio") && !present("width") && !present("height") && boardRaw.mode !== "ratio") {
			boardRaw.padsPx = { left: 0, right: 0, top: 0, bottom: 0 };
			/* 0.9.1 P1-4（backlog OBS-7）：这条 note 原来只说「一个参数都没给」，收到过 `pads: [256,256,0,0]`
			   这类拼错键名的调用方读到的是一句假话（它确实给了参数，只是这个名字这里不认）。两条路的口径
			   现在都在 note 里写明：卡片路（GET /comfyui/outpaint/board 的 OUTPAINT_BOARD_QUERY_FIELDS）与
			   run 路（validateOutpaintRunBody / OUTPAINT_RUN_FIELDS）对未知字段是**拒绝并点名**，
			   preview 按 0.9.0 验收④（Captain 裁定 2）只补一张占位表、不猜意图 —— 所以这里不拒，但必须
			   把「哪些键会被读到、别的名字等于没给」说清，让调用方自己发现拼错。 */
			const vocabSuffix = "会被读到的几何键只有 left、right、top、bottom、margins、padsPx、ratios、ratio、mp、width+height（必须成对）、scale、snap；写成别的名字（例如 pads、pad_left、expand_px）在这里等于没给 —— 卡片路与 run 路对未知字段一律直接拒绝并点名，preview 只补这张占位表、不猜你想说什么";
			lenientNotes.push(geometryGiven
				? `preview：这次没有任何可用的几何参数（上面那条 note 已把它忽略）—— 本轮按 0.9.2 口径先给一档自洽猜测再 preview：四边全 0（等于不扩）就是一张空表占位，limits、比例白名单与抽数一并带回；这张占位表不是建议参数，卡片上改什么、run 提交什么都由显式参数决定，run 路仍要求显式四边。${vocabSuffix}`
				: `preview：这次一个几何参数都没给（四边、margins、padsPx、ratios、ratio、width+height 全空）—— 本轮按 0.9.2 口径先给一档自洽猜测再 preview：四边全 0（等于不扩）就是一张空表占位，limits、比例白名单与抽数一并带回；这张占位表不是建议参数，卡片上改什么、run 提交什么都由显式参数决定，run 路仍要求显式四边。${vocabSuffix}`);
		}
	}
	let resolved = null;
	if (hasRaw || (source.width !== null && source.height !== null)) {
		/* 0.9.0 根因 B（P0-B）+ t13 收窄：宽松档只把「未提供」的字段补成默认几何（上面那段
		   `if (lenient === true)` 全补在 boardRaw 里），**不吞内核的错** —— 这里没有 catch，
		   lenient 与 strict 两条路在内核调用上是同一句话，resolveOutpaintGeometry 一个字都没改，
		   run 路的全部入口（lib/routes/outpaint.js 里 registerOutpaintRoutes 注册的 GET /comfyui/outpaint/board
		   与 POST /comfyui/outpaint/run 两个 handler、lib/outpaint.js 的 validateOutpaintRunBody、
		   lib/runtime.js 的 `outpaint-params` 步骤）拿到的内核行为与修复前完全相同。
		   补完缺省之后内核还能抛 OutpaintParamError 的只剩两类，都必须让路由翻回中文 400：
		     · 调用方确实给了值、而值非法或互相冲突（ratio:"abc" / left 超 ±3000 / width 与 height 超 64–4096 /
		       mode 不在白名单 / 画布长边超编码器上限 / latent 与画布差超 cover-crop 容差 …）。preview 若把
		       这种错兜成一张带 notes 的表，就是「预览看着能跑、run 路同参数必 400」的两段式意外，
		       模型和用户都不知道问题出在自己填的数上 —— Captain 裁定 2 明令 lenient 只补缺省、不放行坏值。
		     · 原图本身超出上限（长边 > limits.maxSide）：连四边全 0 的占位表都换算不出画布，直穿比硬造
		       一张空表诚实（那张表没有任何可展示的几何，用户只会在 run 路再撞同一条）。
		   自查：本分支注入的 padsPx {left:0,right:0,top:0,bottom:0} 自身合法（0 落在 ±3000 内，且不改变画布），
		   不会替内核造出非法值；唯一能让它撞上限的是原图长边本来就超 maxSide，见上一条。
		   注：内核若因别的成因抛错（非 OutpaintParamError），两条路同样直穿，与修复前一致。 */
		resolved = resolveOutpaintGeometry({
			...boardRaw,
			sourceWidth: source.width ?? null,
			sourceHeight: source.height ?? null,
			board: boardVariant === null ? null : { id: kit.boardId, class: kit.boards.find((b) => b.id === kit.boardId)?.class ?? null, variant: boardVariant },
			encoderClass: kit.encoderClass,
		});
	}
	/* 0.9.10 需求⑧（R8）：卡片要在【提交之前】就看见「这条 GH 链上到底有没有向外的那条带」——
	   预览侧不知道用户会不会带蒙版提交（board 查询里没有 mask 这个键），所以这一栏只是把事实摆出来，
	   并如实说清「这种四边提交会在写图之前被点名拒绝」，而不是在预览里就下一道拒绝令。
	   纯加法：`geometry` 里原有键一字未改，老卡片读不到 band 也只是看不见这条告警。 */
	const bandPads = outpaintBandPads(resolved?.geometry?.padsPx ?? null);
	const bandAreaPx = outpaintBandAreaPx(bandPads, resolved?.geometry?.canvas ?? null);
	const bandOnGhChain = cropInputsComeFromBoard(graph, kit);
	/* 0.9.10 t23（F-R8-2）：`empty` 不再只靠面积 —— 两轴带宽都是 0 这件事与画布无关，canvas=null（原图尺寸
	   取不到）时以前这里算不出面积就说「不空」，卡片于是把一批必被拒的四边显示成健康值。 */
	const bandZeroOnBothAxes = outpaintBandIsEmpty(bandPads);
	const bandEmpty = bandZeroOnBothAxes || (bandAreaPx !== null && bandAreaPx < GH_MASK_WHITE_FLOOR);
	/* 0.9.10 t23（F-R8-1）：预览路看不到用户会不会带蒙版提交（board 查询没有 mask 键），但能看见作者接的那条
	   上游遮罩 —— 那种图不按带模型拒，所以这里也不许照抄「会被拒绝」那句话。
	   0.9.10 t25（F-R8-5）：上游遮罩正是某颗 `LoadImage` 的 MASK 出参时，「提交会不会被挡」在预览这里【说不准】：
	   提交那一路会把那颗 LoadImage 的原图取回来解码 alpha（全透明像素 ≥ GH_MASK_WHITE_FLOOR 才放行，取不到证据
	   就拒），而预览不该为每张卡片多花那次 ComfyUI 往返 ⇒ `refused` 给 null（未知），note 把这条写清楚。
	   上游不是 LoadImage 的 MASK 出参（LoadImageMask / 任意 mask 节点）⇒ 白区不来自原图 alpha，插件没有取证路，
	   那一支放行（refused=false），note 如实说后果要用户自己确认。 */
	const maskLink = outpaintBoardMaskLink(graph, kit?.boardId ?? null);
	const maskUpstream = maskLink !== null && maskLink.plugin !== true;
	const maskFromLoadImage = maskUpstream && maskLink.class === "LoadImage" && maskLink.slot === 1;
	const bandRefused = !bandOnGhChain || !bandEmpty ? false : maskUpstream ? (maskFromLoadImage ? null : false) : true;
	if (bandOnGhChain && bandEmpty) {
		const signedBand = PAD_KEYS.map((key) => `${CN_PAD_NAME[key]} ${resolved.geometry.padsPx[key]}`).join(" / ");
		const bandShown = bandZeroOnBothAxes
			? `两轴向外的带宽都是 0${resolved.geometry.canvas === null ? "（这次连画布都算不出：原图尺寸取不到）" : `（画布 ${resolved.geometry.canvas.width}×${resolved.geometry.canvas.height}）`}`
			: `外补带面积 ${bandAreaPx}px < ${GH_MASK_WHITE_FLOOR}px`;
		if (maskFromLoadImage) {
			lenientNotes.push(`⚠ 这次四边（${signedBand}）按外补带模型算不出任何一条向外的补边（${bandShown}），而这条工作流的画板 ${kit.boardId} 的「${maskLink.input}」接的是上游 ${maskLink.id}（LoadImage 的 MASK 出参）：${outpaintBoardMaskMechanismClause(boardVariant)}，带为空时出参遮罩就是上游那张（0.9.10 t23 F-R8-1）。`
				+ `这种四边【提交时会不会被挡，预览这里说不准】：LoadImage 的 MASK = 1−alpha（ComfyUI nodes.py:1761-1772），提交前插件会把那颗 LoadImage 的原图取回来解码 alpha —— 全透明像素 ≥ ${GH_MASK_WHITE_FLOOR} 个才放行（那时重绘区 = 透明那块，其余原图区逐像素贴回）；不带 alpha 通道、或者通道里一个全透明像素都没有（alpha 全是 255 的 RGBA 图就是这种），MASK 仍旧整幅全黑 ⇒ 提交会在写图之前被拒，插件不替整张重绘放行（0.9.10 t25 F-R8-5）。`
				+ `预览这一步不花那次取图往返，所以这里只告警不下结论（载荷里 refused 给的是 null，卡片别渲染成「不会拒」）。`);
		} else if (maskUpstream) {
			lenientNotes.push(`⚠ 这次四边（${signedBand}）按外补带模型算不出任何一条向外的补边（${bandShown}），但这条工作流的画板 ${kit.boardId} 的「${maskLink.input}」接的是上游 ${maskLink.id}（${outpaintBoardMaskUpstreamShown(maskLink)}）的遮罩：${outpaintBoardMaskMechanismClause(boardVariant)}，带为空时出参遮罩就是上游那张，白区可以存在 ⇒ 提交【不会】被空带护栏挡下（0.9.10 t23 F-R8-1）。代价换一种：重绘区由 ${maskLink.id} 那张遮罩决定，它白在哪就重绘哪里，其余原图区逐像素贴回；插件不替你造带。`
				+ `那颗节点不是 LoadImage 的 MASK 出参 ⇒ 白区不来自原图 alpha，插件没有可解码的取证路（0.9.10 t25 F-R8-5）：它到底有没有白区要跑图才知道，全黑就仍旧整张重绘、原图一个像素不留 —— 这一条后果请自己确认那张遮罩有白区，或在扩图卡片里自己画蒙版。`);
		} else {
			lenientNotes.push(`⚠ 这条工作流的裁剪节点 ${kit.cropId} 直接吃画板 ${kit.boardId} 的遮罩，而这次四边（${signedBand}）在外补带模型下算不出任何一条向外的补边（${bandShown}）：提交会在写图之前被点名拒绝 —— 空遮罩会被 GH 的遮罩裁剪换成全白，裁剪框=整块画布，成图整张重绘、原图一个像素不留（0.9.10 需求⑧ R8）。至少给一条边正的像素（哪怕 ${GH_MASK_WHITE_FLOOR}px）；向内和向外同时要就向内留负、另一条边给正数；用户自己在扩图卡片里画了蒙版提交时不受这条限制。`);
		}
	}

	return {
		workflow: entryName,
		/* t40 根因②：`workflow` 现在可省略，缺省由调用方按 kind=outpaint 的 order 升序取第一条
		   （= 目录里那颗 ★）。这里回填解析后的名字，并把「是不是缺省挑的」如实告诉调用方，
		   免得模型/卡片把缺省挑的条目当成用户指定的条目。 */
		workflowDefaulted: workflowDefaulted === true,
		kit: {
			detected: kit.detected,
			level: kit.level,
			boardNode: kit.boardId,
			cropNode: kit.cropId,
			restoreNode: kit.restoreId,
			encoderNode: kit.encoderId,
			encoderClass: kit.encoderClass ?? null,
			scaleNode: kit.scaleId,
			scaleInput: kit.scaleTargetInput ?? null,
			classes: kit.boards.map((board) => ({ node: board.id, class: board.class, variant: board.variant })),
			ratioSupport: kit.ratioSupport,
			keepRestoreForFidelity: kit.keepRestoreForFidelity,
		},
		/* `url` 只在调用方给得出绝对路径时才填（t40 根因③：卡片那半屏要能显示用户磁盘上的
		   原图，浏览器加载不了 file://，需要插件侧的取图路由）。路由拼 URL，这里只放结果。 */
		source: {
			name: source.name ?? null,
			width: source.width ?? null,
			height: source.height ?? null,
			url: typeof sourceUrl === "string" && sourceUrl !== "" ? sourceUrl : null,
			/* 0.9.3 ①（真机：原图在卡里签不出）：`url: null` 以前是一句哑谜，卡片只能自己猜三种
			   （「不是绝对路径 / 扩展名不在白名单 / 太大 / 不在盘上」）并把猜出来的话印到界面上 —— 猜错就是
			   「原图取不到：文件扩展名不在可预览范围内」这种指着错误原因的文案。现在铸票那一步把**为什么**
			   交回来，这里原样搬两个键：`urlReason` 是稳定码（empty / not-absolute / not-on-disk / ext /
			   not-image / not-file / too-large / ok），`urlReasonText` 是对应的中文，卡片直接显示就行。
			   这是加法：`url` 字段的形状一字未改（绝对 URL 或 null），老卡片不受影响。 */
			urlReason: typeof sourceUrlReason === "string" && sourceUrlReason !== "" ? sourceUrlReason : null,
			urlReasonText: typeof sourceUrlReasonText === "string" && sourceUrlReasonText !== "" ? sourceUrlReasonText : null,
		},
		geometry: resolved === null ? null : {
			mode: resolved.geometry.mode,
			padsPx: resolved.geometry.padsPx,
			canvas: resolved.geometry.canvas,
			latent: resolved.geometry.latent,
			scale: resolved.geometry.scale,
			snap: resolved.geometry.snap,
			translated: resolved.geometry.translated,
			ratioListed: resolved.geometry.ratioListed ?? null,
			/* 0.9.10 需求⑧：外补带的事实（卡片据此在提交前告警；`ghCropChain=false` 时这条限制不适用，
			   因为遮罩不是画板那条带）。`empty` 就是提交会被挡下的那批四边。 */
			band: bandPads === null ? null : {
				padsPx: bandPads,
				areaPx: bandAreaPx,
				whiteFloor: GH_MASK_WHITE_FLOOR,
				empty: bandEmpty,
				ghCropChain: bandOnGhChain,
				/* 0.9.10 t23：加法三键 —— `zeroOnBothAxes` 是不靠画布的那份判据（卡片可据此解释 empty），
				   `maskSource` 说明遮罩到底谁在供（作者接的上游遮罩 ⇒ 空带不按带模型拒），`refused` 直接给出
				   「这一组四边提交会不会被挡」，卡片不必自己重推一遍护栏条件。
				   0.9.10 t25（F-R8-5）：`refused` 多一个取值 —— `null` = 要等提交前对那颗 LoadImage 原图取 alpha
				   证据才知道（卡片别把它渲染成「不会拒」，也别自己算）；`alphaProbe` 把这条单独露出来，
				   `maskSource` 补一个 `slot`（只有 MASK 出参那一支的白区由原图 alpha 决定）。 */
				zeroOnBothAxes: bandZeroOnBothAxes,
				maskSource: maskLink === null ? null : { node: maskLink.id, input: maskLink.input, class: maskLink.class, plugin: maskLink.plugin === true, slot: maskLink.slot },
				refused: bandRefused,
				alphaProbe: maskFromLoadImage ? "loadimage-mask" : null,
			},
		},
		applied: resolved === null ? null : resolved.applied,
		padRule: padRule === null ? null : { variant: boardVariant, ...padRule },
		limits: {
			maxSide: OUTPAINT_LIMITS.maxSide,
			roundTo: OUTPAINT_LIMITS.roundTo,
			marginAbs: OUTPAINT_LIMITS.marginAbs,
			resMin: OUTPAINT_LIMITS.resMin,
			maxSingleSideCrop: OUTPAINT_LIMITS.maxSingleSideCrop,
			boardMaxSide: [0, BOARD_MAX_SIDE_MAX, BOARD_MAX_SIDE_STEP],
			scale: [OUTPAINT_LIMITS.scaleMin, OUTPAINT_LIMITS.scaleMax],
			snap: [OUTPAINT_LIMITS.snapMin, OUTPAINT_LIMITS.snapMax],
			count: [OUTPAINT_LIMITS.countMin, OUTPAINT_LIMITS.countMax],
			mp: [OUTPAINT_LIMITS.mpMin, OUTPAINT_LIMITS.mpMax],
			ratioExpand: [OUTPAINT_LIMITS.ratioMin, OUTPAINT_LIMITS.ratioMax],
			ratioPairMax: OUTPAINT_LIMITS.ratioPairMax,
		},
		ratios: OUTPAINT_RATIO_TOKENS,
		padColor: PAD_COLOR,
		grayClause: GRAY_CLAUSE,
		notes: [...(kit.notes ?? []), ...lenientNotes, ...(resolved?.notes ?? [])],
	};
}

/**
 * comfy_outpaint 的 `preview:true` 应答（t30 验收④ 根因 2：模型遇到模糊尺寸只能猜数字）。
 * 载荷与 GET /comfyui/outpaint/board 的 outpaintBoardPayload **同构且同一份代码**（客户端表单、
 * 定向套件、这条预览不会各说一套口径），只多三样：`preview: true`、`effectiveCount`、`guide`。
 * 抽数三个字段语义在这里写死，别让模型把「没传 count」读成「不抽图」：
 *   · `limits.count` = 可传窗口 [countMin, countMax]；
 *   · `geometry` **不带 count**：没传就没有窗口值（见上面 :518 那条源头修）；
 *   · `effectiveCount` = 不传 count 时插件实际会抽几张 —— 由调用方从 lib/runtime.js resolveDrawCount
 *     那条阶梯算出来传进来，这个文件绝不另起第二套抽数口径（算不出就 null，让 UI/模型看得见未知）。
 * 出口过一遍 makeJsonSafe：预览载荷同样是交给宿主的 JSON，漏一个 undefined 就是一次 INVALID_TOOL_OUTPUT。
 */
export function outpaintPreviewPayload({ graph = null, entryName = null, source = {}, raw = {}, effectiveCount = null, workflowDefaulted = false, sourceUrl = null } = {}) {
	/* 0.9.0 根因 B（P0-B）：preview 这条路就是宽松路（Captain 裁定 1 给的方向：preview 走 lenient，
	   run / 表单预检保持严格档；GET board 那条由 T12 在路由侧显式传 true —— 载荷层这里不动它，
	   `lenient` 的默认值仍是 false，所以不显式传的调用方逐字节不变）。
	   工具路（index.js 里 comfy_outpaint 把 paramPolicy 标成 lenient 那一步）不需要改一个字：它调的就是这里，宽松档在载荷层落地。
	   想要严格预览（例如拿 preview 做一次 run 前预检）请直接用 outpaintBoardPayload(..., lenient:false)。 */
	const payload = outpaintBoardPayload({ graph, entryName, source, raw, workflowDefaulted, sourceUrl, lenient: true });
	return makeJsonSafe({
		preview: true,
		...payload,
		effectiveCount: Number.isInteger(effectiveCount) ? effectiveCount : null,
		countMeaning: "limits.count 是可传窗口（整数）；geometry 里没有 count 就是没传窗口值；effectiveCount 是不传 count 时插件按「条目 settings.count > 全局 outpaintCount」实际会抽的张数。",
		guide: "把这份载荷原样呈现给用户，让用户在扩图预览表里确认参数（模式 / 四边边距 / 目标比例 + mp / 目标分辨率 / 原图缩放 / 像素吸附 / 抽数），确认后把用户选定的参数原样传给 comfy_outpaint 再跑图。本次调用没有提交工作流、没有生成文件、没有 runId。",
	});
}

/* ------------------------------------------------------------------ 表单体校验（路由与工具共用） */

/** POST /comfyui/outpaint/run 的体白名单（recon C3 route-B）。
 *  0.9.3 ⑦ 加了 `cardRun`：卡片每次提交自带的归属键（见 OUTPAINT_CARD_RUN_PATTERN）。
 *  它只进路由与执行层的作业归属，**不进** outpaintRunParams 那份模型参数白名单，
 *  所以它永远不会变成 ComfyUI 的节点输入，也不在任何工具描述里（模型无从指定）。 */
export const OUTPAINT_RUN_FIELDS = ["sessionId", "cwd", "workflow", "image", "mask", "mode", "padsPx", "left", "right", "top", "bottom", "margins", "ratios", "ratio", "mp", "width", "height", "sourceWidth", "sourceHeight", "scale", "snap", "translated", "keepKit", "prompt", "negative", "seed", "count", "strict", "cardRun"];

/**
 * 0.9.3 ⑦：卡片每次「按下扩图」生成一个本次提交的身份（8~64 位字母/数字/下划线/短横，
 * 卡片自己用 crypto.randomUUID 之类生成即可）。为什么服务端要这个键：
 *   · 抽数 >1 时一次提交会开出 N 个 bus 作业，卡片要把这 N 个在飞作业**只**认领回自己那一格画廊；
 *     现成的归属只有 sessionId + attempt.{index,total}，同会话里两张扩图卡（或一次重抽）就会串图；
 *   · 卡片这条路走的是 formExec（index.js:817），它不带 callId/turnId ⇒ 归属里 callId/toolName 全是空串
 *     （t1 探针 E4a/F-A4），没有任何一个键能稳定指代「这一次提交」。
 * 校验只认形状，不解释内容（服务端不生成、不猜测、不回填）。缺省（老卡片/工具路）完全合法 ⇒
 * 归属里就不带这个键，回执 slots/cardRun 交 null，一切按 0.9.2 的语义走。
 */
export const OUTPAINT_CARD_RUN_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * 表单体的键名/类型校验。返回 `{error}` 时调用方直接 400；参数**数值**非法不在这里报，
 * 由 resolveOutpaintGeometry 统一给中文文案（两条入口共用一份换算，不各写一套）。
 */
export function validateOutpaintRunBody(body) {
	if (body === null || typeof body !== "object" || Array.isArray(body)) return { error: "请求体必须是 JSON 对象" };
	const unknown = Object.keys(body).filter((key) => !OUTPAINT_RUN_FIELDS.includes(key));
	if (unknown.length > 0) return { error: `未知字段：${unknown.join(", ")}（允许 ${OUTPAINT_RUN_FIELDS.join(" / ")}）` };
	for (const key of ["sessionId", "cwd", "workflow", "image", "mask", "prompt", "negative", "mode", "ratio"]) {
		if (body[key] !== undefined && body[key] !== null && typeof body[key] !== "string") return { error: `${key} 必须是字符串` };
	}
	for (const key of ["translated", "keepKit", "strict"]) {
		if (body[key] !== undefined && body[key] !== null && typeof body[key] !== "boolean") return { error: `${key} 必须是 true/false` };
	}
	for (const key of ["padsPx", "margins", "ratios"]) {
		if (body[key] !== undefined && body[key] !== null && (typeof body[key] !== "object" || Array.isArray(body[key]))) return { error: `${key} 必须是对象 {left,right,top,bottom}` };
	}
	if (typeof body.image === "string" && body.image.trim() === "") return { error: "image 不能是空串：要么是不在文件选择框里选中的原图绝对路径，要么是面板已上传图的 image_name" };
	/* 0.9.3 ⑦：cardRun 只校形状（缺省完全合法 —— 老卡片与工具路都不带它）。
	   形状必须钉死：这个键会被原样挂进 bus 作业、经 SSE 流回浏览器，脏值（带引号/换行/路径片段）
	   会把那条流变成注入面，也会让卡片按它做 Map 键时对不上。 */
	if (body.cardRun !== undefined && body.cardRun !== null) {
		if (typeof body.cardRun !== "string") return { error: "cardRun 必须是字符串（卡片每次提交自己生成的本次身份，8~64 位字母/数字/下划线/短横）" };
		if (!OUTPAINT_CARD_RUN_PATTERN.test(body.cardRun.trim())) {
			return { error: `cardRun 形状不对（收到「${String(body.cardRun).slice(0, 80)}」）：本次提交身份必须是 8~64 位字母、数字、下划线或短横；不带这个键也可以，插件就不会给这次提交做逐抽归属` };
		}
	}
	if (body.image === undefined || body.image === null) return { error: "缺少 image：扩图必须有一张原图（盘上的绝对路径，或面板已上传图的 image_name）" };
	/* t40 根因②：workflow 改成**可选**（缺省由调用方按 kind=outpaint 的 order 取第一条 = 目录 ★）。
	   这里只判「给了但不是字符串 / 给了空串」——空串当没给，由调用方挑默认条目，不再报「缺少 workflow」。
	   注意别退回旧文案：模型省略 workflow 是正常写法，不是错误。 */
	if (body.workflow !== undefined && body.workflow !== null && typeof body.workflow !== "string") return { error: "workflow 必须是字符串" };
	return { error: null };
}
