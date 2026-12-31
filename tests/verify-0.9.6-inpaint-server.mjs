#!/usr/bin/env node
/* tests/verify-0.9.6-inpaint-server.mjs — 0.9.6 需求②：局部重绘（kind=inpaint / comfy_inpaint）的服务端契约
 *
 * 契约来源 docs/0.9.6-recon.md §3（+ §3.7 的 Captain 裁定 #3「多图插槽要开」）与任务契约（t7）。这套件钉的是：
 *   · 蒙版极性这条最高风险线（recon §3.2）：真值载体只能是 LoadImageMask + channel:"red"（白=255=重绘）；
 *     LoadImage 的 MASK 是 1-alpha，没有 alpha 的 PNG 在 ComfyUI 里退成 64×64 全 0 —— 所以落点识别只认两种来源，
 *     蒙版必填（Captain 裁定 #1「不做原 alpha 链回接」），提交期缺 mask 直接 400，绝不静默跑一条不重绘的图；
 *   · 保存期注入（§3.5）：只换「蒙版源」那一条边，注入 dsh_inpaint_mask(LoadImageMask) + 元数据 inpaintMask；
 *     幂等、撤销逐字节还原、别的吃蒙版的边一条不动但要说出来；
 *   · §3.8 的边界：局部重绘【没有】 detectInpaintKit / planInpaintGraph / written[]/pruned[] / 几何键 ——
 *     这条套件把「越界」也当负控钉住（run 体带 mode/padsPx 一律 400「未知字段」）；
 *   · 落点谓辞同源：目录标记 [蒙版入口: #2.masks] / [无蒙版入口]、comfy_inspect 的 inpaintLanding、
 *     卡片 board 载荷、提交回执四处读的是同一份 inpaintLandingReport，不可能报出两个落点；
 *   · 三条路由的码位（400/404/409/422/500/502）与客户端（elite-client 已落地）读的键一一对上：
 *     source.url、mask.{width,height,sizeMatch}、landing.{detected,notes}、promptDiscipline；
 *   · 多图参考槽（裁定 #3）：image2..image8 进白名单、运行期通用多图槽对 inpaint 生效，
 *     H3 样例的 images.image_0 在保存时按 MiniMax 家族的 1-based 口径renumber（取证在 ComfyUI 源码里）。
 * 手法同 verify-0.9.6-outpaint-chain.mjs：真 createWorkflowStore(mkdtemp) + 真路由打进假 webServer，
 * handler 直接喂异步迭代器 req；ComfyUI 只在 /upload/image 这一处用本地假服务器；
 * 样本用仓库里真实的导出包（tests/fixtures/inpaint-h3-real.json = 用户导出的 H3 局部重绘图）。
 * 运行: node tests/verify-0.9.6-inpaint-server.mjs → 末行 ALL PASS
 */

import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import { ROUTE_BASE } from "../lib/http.js";
import { registerWorkflowRoutes } from "../lib/routes/workflows.js";
import {
	INPAINT_BOARD_ROUTE_PATH,
	INPAINT_MASK_BODY_FIELDS,
	INPAINT_MASK_ROUTE_PATH,
	INPAINT_QUERY_FIELDS,
	INPAINT_REFINE_ROUTE_PATH,
	INPAINT_RUN_ROUTE_PATH,
	inpaintQueryCwd,
	inpaintQueryError,
	inpaintDenoiseParamOf,
	inpaintRunParams,
	rankInpaintEntries,
	registerInpaintRoutes,
	resolveInpaintEntry,
} from "../lib/routes/inpaint.js";
import {
	INPAINT_LANDING_SOURCES,
	INPAINT_MASK_CHANNEL,
	INPAINT_MASK_CLASS,
	INPAINT_MASK_META_KEY,
	INPAINT_MASK_NODE_ID,
	INPAINT_MASK_PH,
	INPAINT_NO_LANDING_MARK,
	INPAINT_PROMPT_DISCIPLINE,
	INPAINT_RUN_FIELDS,
	detectMaskLanding,
	inpaintBoardPayload,
	inpaintLandingMark,
	inpaintLandingReport,
	inpaintMaskNodeShape,
	inpaintDenoiseBindingOf,
	inpaintDenoiseReportOf,
	inpaintDenoiseUnboundRejection,
	INPAINT_DENOISE_RANGE,
	INPAINT_DENOISE_STEP,
	inpaintPreviewPayload,
	inpaintRunPayload,
	inpaintStrictSizeRejection,
	materializeInpaintMaskSource,
	undoInpaintMaskSource,
	validateInpaintRunBody,
	withInpaintDenoiseBinding,
} from "../lib/inpaint.js";
import { pickWorkflow } from "../lib/pick.js";
import { RUN_PREPARE_STEPS, resolveDrawCount } from "../lib/runtime.js";
/* 0.9.7 真机反馈 ⑤：缺省张数这一档在 lib/runtime.js 只有一处定义，测试直接断这个导出（不抄数字）。 */
import { INPAINT_DRAW_COUNT } from "../lib/runtime.js";
import {
	WorkflowValidationError,
	autoBind,
	createWorkflowStore,
	detectRewriteChain,
	materializeRewriteBypass,
	REWRITE_BYPASS_INJECT_ID,
	multiImageEntryFields,
	rebindMultiImageInputs,
	applyMultiImageSlots,
	sanitizeInpaintMaskMeta,
	inpaintMaskMetaMatchesGraph,
	validateInpaintMaskMeta,
	WORKFLOW_KINDS,
	KIND_TOOL_NAME,
	IMAGE_SLOT_PH,
} from "../lib/workflows.js";
import { kindAcceptsEntrySettings, kindTakesEntryCount, kindTakesEntryMp } from "../lib/settings.js";

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const has = (haystack, needle, what) => ok(String(haystack).includes(needle), `${what} —— 文案缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(haystack))}`);
const throwsWith = (fn, needles, what) => {
	assertions += 1;
	let error = null;
	try {
		fn();
	} catch (caught) {
		error = caught;
	}
	if (!(error instanceof WorkflowValidationError)) {
		failed += 1;
		console.error(`FAIL: ${what} —— 没抛 WorkflowValidationError（实得 ${String(error)}）`);
		return null;
	}
	for (const needle of needles) {
		assertions += 1;
		if (!String(error.message).includes(needle)) {
			failed += 1;
			console.error(`FAIL: ${what} —— 文案缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(error.message)}`);
		}
	}
	return error;
};
/* 同一个核对，但等的是 async 那一步（运行期 inpaint-mask 那三步守卫是 await 才炸的）。 */
const failsWith = async (fn, needles, what) => {
	assertions += 1;
	let error = null;
	try {
		await fn();
	} catch (caught) {
		error = caught;
	}
	if (error === null || !(error instanceof Error)) {
		failed += 1;
		console.error(`FAIL: ${what} —— 没抛错（实得 ${String(error)}）`);
		return null;
	}
	for (const needle of needles) {
		assertions += 1;
		if (!String(error.message).includes(needle)) {
			failed += 1;
			console.error(`FAIL: ${what} —— 文案缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(error.message)}`);
		}
	}
	return error;
};

const ROOT = join(import.meta.dirname, "..");
const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
const readSrc = (rel) => readFileSync(join(ROOT, rel), "utf8");
const clone = (value) => structuredClone(value);
const bytes = (value) => JSON.stringify(value);
const countOf = (src, needle) => src.split(needle).length - 1;
const quietLog = { warn: () => {}, info: () => {}, error: () => {} };
const scratchDirs = [];
const mkTemp = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
};

/* ---------- PNG 小工具：蒙版与样例都要真字节（readImageSize / imageHasAlpha 都读文件头） */
const crcTable = [];
for (let n = 0; n < 256; n += 1) {
	let c = n;
	for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	crcTable[n] = c >>> 0;
}
function crc32(buf) {
	let c = 0xffffffff;
	for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length);
	const t = Buffer.from(type, "ascii");
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
	return Buffer.concat([len, t, data, crc]);
}
/** 一张 w×h 的真 PNG。paint 决定每个像素的红值（蒙版按红通道读 ⇒ 白=255=要重绘）；
    alpha:true 走 colorType 6（RGBA），用来钉 imageHasAlpha 那条【只报不修】的路。 */
function makePng(w, h, paint = () => 255, { alpha = false } = {}) {
	const channels = alpha ? 4 : 3;
	const rows = [];
	for (let y = 0; y < h; y += 1) {
		const row = Buffer.alloc(1 + w * channels);
		for (let x = 0; x < w; x += 1) {
			const v = paint(x, y);
			row[1 + x * channels] = v;
			row[2 + x * channels] = v;
			row[3 + x * channels] = v;
			if (alpha) row[4 + x * channels] = v === 0 ? 0 : 255;
		}
		rows.push(row);
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0);
	ihdr.writeUInt32BE(h, 4);
	ihdr[8] = 8;
	ihdr[9] = alpha ? 6 : 2;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(Buffer.concat(rows))),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}
/** 把 IDAT 解回行缓冲（filter 0 的直写行），用来自证蒙版字节真的是「黑底白笔」。 */
function pngRedValues(buffer) {
	const idatStart = buffer.indexOf(Buffer.from("IDAT", "ascii"));
	const len = buffer.readUInt32BE(idatStart - 4);
	const raw = inflate(Buffer.from(buffer.subarray(idatStart + 4, idatStart + 4 + len)));
	// 只支持这套件自己生成的 filter-0 行：每行 1 + w*channels
	const w = buffer.readUInt32BE(16);
	const channels = buffer[25] === 6 ? 4 : 3;
	const reds = [];
	for (let y = 0; y < buffer.readUInt32BE(20); y += 1) {
		const rowStart = y * (1 + w * channels);
		ok(raw[rowStart] === 0, `蒙版 PNG 第 ${y} 行用了非 0 的 filter（这套件的自证只覆盖 filter 0）`);
		for (let x = 0; x < w; x += 1) reds.push(raw[rowStart + 1 + x * channels]);
	}
	return reds;
}
import { inflateSync as inflate } from "node:zlib";

/* ---------- 样本 -------------------------------------------------------------- */
const H3 = readJson("tests/fixtures/inpaint-h3-real.json"); // 真导出：#1 LoadImage → #2.masks ← #1.1
const H3_BYTES = bytes(H3);
const QWEN4 = readJson("workflows/qwen-image-edit-4slot.json"); // 没有任何吃蒙版节点的编辑图（负控）
const MINIMAX = readJson("workflows/minimax-h3-edit.json");
const TTS_GRAPH = readJson("workflows/f5-tts.json");

console.log("--- 1. kind 表：inpaint 进了每一条白名单（漏一处就是一条静默错） ---");
ok(WORKFLOW_KINDS.includes("inpaint"), "WORKFLOW_KINDS 含 inpaint（lib/workflows.js:40 是全局唯一种类表）");
eq(WORKFLOW_KINDS.indexOf("inpaint"), WORKFLOW_KINDS.indexOf("edit") + 1, "inpaint 排在 edit 之后：目录/comfy_inspect 的 kind 顺序与 KIND_TOOL_NAME 一致（verify-rebuilt-taskc-index 钉着相对顺序）");
eq(KIND_TOOL_NAME.inpaint, "comfy_inpaint", "KIND_TOOL_NAME.inpaint = comfy_inpaint（lib/runtime.js 的 TOOL_BY_KIND 由这张表派生）");
eq(multiImageEntryFields(H3, "inpaint").multiImageInput, true, "H3 局部重绘图在 inpaint 分类下认出多图输入（Captain 裁定 #3：插槽要开）");
eq(multiImageEntryFields(QWEN4, "outpaint").multiImageInput, undefined, "负控：别的 kind 不开这个门（outpaint 不吃通用多图槽）");

console.log("--- 2. 落点识别：真导出样例（recon §3.2 的极性取证就靠这条边） ---");
const landing = detectMaskLanding(H3, []);
eq(landing.detected, true, "H3 样例认出了蒙版落点");
eq(landing.node, "2", "落点就是 #2 Mask Fill Holes（样例里唯一被 LoadImage 蒙版插槽喂着的输入）");
eq(landing.input, "masks", "落点输入名逐字：masks");
eq(landing.source, "auto", "来源 auto（图上那条边，不是绑定）");
eq(landing.channel, "alpha", "原边 channel 报 alpha：LoadImage 的 MASK 是 1-alpha（nodes.py:1772）—— 换掉它正是本卡要做的事");
eqJson(landing.was, ["1", 1], "was 记下原边 #1.1，撤销按它原样接回");
has(landing.notes.join("|"), "64×64", "notes 点名「没有 alpha 的 PNG 退成 64×64 全 0」这个静默错（用户看得见，不是插件自己知道就行）");
ok(!landing.notes.some((note) => note.includes("#3")), "#3 LayerUtility 的 mask ← [2,0] 不算候选：插件不认 MaskComposite 那种合成链（认错就毁别人的链）");
ok(!landing.notes.some((note) => note.includes("#9")), "#9 DrawMaskOnImage 的 mask ← [3,1] 不算候选（生产者不是 LoadImage/LoadImageMask）");
eq(bytes(detectMaskLanding(H3, [])), bytes(landing), "落点识别是纯函数：同样输入两次完全同判（不碰盘、不碰网络）");

console.log("--- 3. 多候选时的取舍：maskish 优先 + 节点 id 升序，只换一条边 ---");
const multiGraph = {
	"1": { class_type: "LoadImage", inputs: { image: "a.png" } },
	"3": { class_type: "Mask Fix", inputs: { masks: ["1", 1] } },
	"20": { class_type: "Mask Fix", inputs: { mask: ["1", 1] } },
	"7": { class_type: "Image Blend", inputs: { mask: ["9", 0] } },
	"9": { class_type: "Some Producer", inputs: { x: 1 } },
};
const multiLanding = detectMaskLanding(multiGraph, []);
eq(multiLanding.node, "3", "两处吃蒙版的输入里选 #3（名字像蒙版口 masks/遮罩 优先，同档按 id 升序 → 与出图/主图同一份排序口径）");
has(multiLanding.notes.join("|"), "#20", "多出的候选在 notes 里点名（只换第一条这件事是明说的，不是偷偷的）");
has(multiLanding.notes.join("|"), "一条不动", "notes 说清别处一条不动、也不替你剪原上游");
const loadMaskGraph = {
	"1": { class_type: "LoadImageMask", inputs: { image: "m.png", channel: "red" } },
	"3": { class_type: "Mask Fix", inputs: { mask: ["1", 0] } },
	"4": { class_type: "Mask Fix", inputs: { masks: ["1", 0] } },
};
const loadMaskLanding = detectMaskLanding(loadMaskGraph, []);
eq(loadMaskLanding.node, "3", "LoadImageMask 的输出也算蒙版源（作者已经用红通道读蒙版的图，插件认得）");
eq(loadMaskLanding.channel, "red", "这条落点的 channel 报 red（白=重绘的真值口径）");
eqJson(loadMaskLanding.was, ["1", 0], "was 记的是 LoadImageMask 的原图出口（slot 0），不是 LoadImage 的 1-alpha 出口");
const rankGraph = {
	"1": { class_type: "LoadImageMask", inputs: { image: "m.png", channel: "red" } },
	"2": { class_type: "Mask Fix", inputs: { image: ["1", 0] } },
	"30": { class_type: "Mask Fix", inputs: { masks: ["1", 0] } },
};
eq(detectMaskLanding(rankGraph, []).node, "30", "名字像蒙版口的输入（masks/遮罩 那一族）优先于名字不像的（image），哪怕节点 id 更大 —— 否则会把蒙版接到一个图像输入上");
eq(detectMaskLanding(loadMaskGraph, []).node, loadMaskLanding.node, "同档内按节点 id 升序取第一条（mask 与 masks 都算蒙版口 ⇒ #3 先）");

console.log("--- 4. 规则 1：条目里已经有 ph=mask_name 的绑定 ⇒ 什么都不注入 ---");
const boundGraph = {
	"9": { class_type: "LoadImageMask", inputs: { image: "author.png", channel: "red" } },
	"2": { class_type: "Mask Fill Holes", inputs: { masks: ["9", 0] } },
};
const bound = detectMaskLanding(boundGraph, [{ node: "9", input: "image", ph: INPAINT_MASK_PH }]);
eq(bound.source, "binding", "有 mask_name 绑定 ⇒ source:binding（作者/面板自己安排的落点）");
eq(bound.node, "9", "落点就是绑定指的那个节点");
eq(bound.channel, "red", "LoadImageMask 的 channel 从控件读出来交给卡片（作者自己定的 red）");
const dangling = detectMaskLanding(boundGraph, [{ node: "77", input: "image", ph: INPAINT_MASK_PH }]);
eq(dangling.source, "auto", "负控：绑定指向的节点不在图上 ⇒ 不当落点，退回规则 2（#2.masks ← #9.0 是 LoadImageMask 的输出）");
has(dangling.notes.join("|"), "落不了地", "悬空绑定的后果写进 notes（运行期 applyBindings 找不到节点会静默跳过 = 蒙版没落地）");
const wiredBound = detectMaskLanding({ "9": { class_type: "LoadImageMask", inputs: { image: ["1", 0], channel: "red" } }, "1": { class_type: "W", inputs: {} } }, [{ node: "9", input: "image", ph: INPAINT_MASK_PH }]);
has(wiredBound.notes.join("|"), "连线优先", "负控：绑定落点现在是连线输入 ⇒ 明说「蒙版实际不会落地」");
const none = detectMaskLanding(QWEN4, []);
eq(none.detected, false, "负控：没有任何吃蒙版节点的编辑图 ⇒ detected:false（不会被误当 inpaint 候选）");
eq(none.source, "none", "来源 none");
has(none.notes.join("|"), "没有任何吃蒙版的节点", "认不出来的中文说清插件只认哪两种来源，不去猜别的写法");
eqJson(INPAINT_LANDING_SOURCES, ["binding", "auto", "none"], "三种来源的枚举就是这三条（识别口径故意收窄，recon §3.5）");

console.log("--- 5. 保存期注入：只换一条边 + 元数据 + 幂等 + 撤销 ---");
const made = materializeInpaintMaskSource(H3, { bindings: [] });
eq(made.changed, true, "H3 样例：保存期注入蒙版入口");
eq(made.stamp.maskNodeId, INPAINT_MASK_NODE_ID, "注入节点 id 固定 dsh_inpaint_mask（撤销/绑定/目录标记都认它）");
eq(made.stamp.channel, "red", "channel 写死 red（这一格不是猜的）");
eqJson(made.stamp.landing, { node: "2", input: "masks" }, "元数据记下蒙版真正接进图的哪一条边");
eqJson(made.stamp.was, ["1", 1], "元数据原样记下被换掉的那条边");
eq(made.stamp.pluginMade, true, "pluginMade:true（作者自己接的边不会被当成插件注入，撤销也不会去删它）");
eqJson(made.stamp.binding, { node: INPAINT_MASK_NODE_ID, input: "image", ph: INPAINT_MASK_PH }, "注入自带绑定 ph=mask_name：面板与 analyze 看得见这个旋钮");
const madeGraph = made.graph;
eq(madeGraph[INPAINT_MASK_NODE_ID].class_type, INPAINT_MASK_CLASS, "注入的是 core 的 LoadImageMask（不需要 /object_info：核心节点本机必有）");
eq(madeGraph[INPAINT_MASK_NODE_ID].inputs.image, `{{${INPAINT_MASK_PH}}}`, "image 挂 {{mask_name}} 占位符：蒙版缺失时 leftover-check 会抛，而不是喂空串");
eq(madeGraph[INPAINT_MASK_NODE_ID].inputs.channel, "red", "注入节点的 channel=red");
eqJson(madeGraph["2"].inputs.masks, [INPAINT_MASK_NODE_ID, 0], "#2.masks 换成插件注入的蒙版节点");
const othersSame = Object.keys(H3).filter((id) => id !== "2").every((id) => bytes(madeGraph[id]) === bytes(H3[id]));
ok(othersSame, "除 #2 那一条边以外全图逐字节不变（预览/对比/DrawMaskOnImage/条件节点一根不动）");
eq(Object.keys(madeGraph).length, Object.keys(H3).length + 1, "全图只多一个节点");
has(made.notes.join("|"), "原边已原样记进条目元数据", "notes 说明撤销只删插件注入的那一个节点");
eq(made.notes.some((note) => note.includes("这几处也吃着原来那条蒙版边")), false, "样例里 #1.1 只有 #2 在吃 ⇒ 不该冒出 siblings 说明（没动别处就别喊）");

const madeTwice = materializeInpaintMaskSource(madeGraph, { bindings: [] });
eq(madeTwice.changed, false, "幂等：同一张已注入的图再存一次不再注入");
eq(madeTwice.alreadyLanded, true, "alreadyLanded:true（第二次把插件自己那条边认成「已换过」，不会多出一枚 LoadImageMask）");
eq(bytes(madeTwice.graph), bytes(madeGraph), "第二次一个字节都没改");
const squatted = materializeInpaintMaskSource({ ...clone(H3), [INPAINT_MASK_NODE_ID]: { class_type: "SomethingCustom", inputs: { masks: ["1", 1] } } }, { bindings: [] });
eq(squatted.changed, false, "负控：dsh_inpaint_mask 这个 id 被别人的节点占了 ⇒ 不注入");
has(squatted.problems.join("|"), "插件不覆盖别人的节点", "占位冲突点名 class_type 并说清插件不动它");
const noLandingMake = materializeInpaintMaskSource(QWEN4, { bindings: [] });
eq(noLandingMake.changed, false, "负控：没有蒙版落点的图不注入（也不伪造一条遮罩链）");
has(noLandingMake.problems.join("|"), "没有任何吃蒙版的节点", "没有落点把问题交回调用方（保存不拒，提交与预览会点名）");

const undone = undoInpaintMaskSource(madeGraph, made.stamp, [{ node: INPAINT_MASK_NODE_ID, input: "image", ph: INPAINT_MASK_PH }, { node: "14", input: "seed", ph: "seed" }]);
eq(undone.changed, true, "撤销：删掉注入节点、把那条边接回去");
eq(bytes(undone.graph), H3_BYTES, "撤销后逐字节回到原图（连 #2.masks ← [\"1\",1] 的原始写法都一样）");
eqJson(undone.bindings, [{ node: "14", input: "seed", ph: "seed" }], "指向被删节点的绑定摘掉，别的绑定一条不动");
has(undone.notes.join("|"), "kind 仍是 inpaint", "撤销只换回蒙版源、分类不动，并明说这张图从此读的是原 alpha 链（没 alpha 就是 64×64 全 0）");
const undoBad = undoInpaintMaskSource(madeGraph, { channel: "red" }, []);
eq(undoBad.changed, false, "负控：元数据形状不对 ⇒ 不动图（插件不按猜的删节点）");
has(undoBad.problems.join("|"), "pluginMade", "坏元数据点名缺哪些字段");
const undoMissing = undoInpaintMaskSource(QWEN4, made.stamp, []);
eq(undoMissing.changed, false, "负控：图上没有那个注入节点 ⇒ 不撤销，并让你去编辑器里手工接");

const siblingGraph = {
	"1": { class_type: "LoadImageMask", inputs: { image: "m.png", channel: "red" } },
	"4": { class_type: "Mask Fix", inputs: { masks: ["1", 0] } },
	"3": { class_type: "Mask Fix", inputs: { mask: ["1", 0] } },
};
const siblingMade = materializeInpaintMaskSource(siblingGraph, { bindings: [] });
has(siblingMade.notes.join("|"), "#3.mask", "同一位生产者还被别处吃着的边一条不动，但必须在 notes 里点名（换掉蒙版源后它们读的还是旧链）");
ok(siblingMade.graph !== siblingGraph, "materialize 不改入参：返回的是克隆后的图（调用方手上的样本不会被悄悄改脏）");
eqJson(siblingGraph["4"].inputs.masks, ["1", 0], "入参那张图原样留着（#4.masks 还吃着 #1.0）");
eq(bytes(inpaintMaskNodeShape().inputs.image), bytes(`{{${INPAINT_MASK_PH}}}`), "注入形状与 stamp 的绑定共用同一个 ph 名（两条写值的路同一条口径）");

console.log("--- 6. 元数据：严格写 / 宽松读 / 与图互相核对 ---");
throwsWith(() => validateInpaintMaskMeta({ channel: "red" }, "inpaintMask"), ["pluginMade"], "严格写：形状不对当场抛（写坏了比不写更糟）");
eq(validateInpaintMaskMeta(null), null, "三态之一：null = 删键（不抛）");
eq(validateInpaintMaskMeta(undefined), null, "三态之一：undefined = 不动已存的那份（不抛）");
const metaRound = sanitizeInpaintMaskMeta(made.stamp);
eq(metaRound.landing.input, "masks", "宽松读：认得出的字段留着（读 index.json 时图可能已经被人手改过）");
eq(sanitizeInpaintMaskMeta({ pluginMade: true, maskNodeId: INPAINT_MASK_NODE_ID, maskClass: INPAINT_MASK_CLASS, channel: "red", landing: { node: "2", input: "masks" }, was: ["1"] }), null, "宽松读：was 不是 [节点,插槽] 形状 ⇒ 整份读不出来（null）—— 撤销不会被承诺，插件接不回去的边不装能接");
eq(sanitizeInpaintMaskMeta({ pluginMade: false, maskNodeId: INPAINT_MASK_NODE_ID, maskClass: INPAINT_MASK_CLASS, channel: "red", landing: { node: "2", input: "masks" }, was: ["1", 1] }), null, "宽松读：pluginMade 不是 true ⇒ 整份不算（作者自己接的边绝不会被当成插件注入）");
eq(inpaintMaskMetaMatchesGraph(madeGraph, made.stamp).ok, true, "元数据与增链后的图互相核对：过");
eq(inpaintMaskMetaMatchesGraph(H3, made.stamp).ok, false, "负控：原图上没有注入节点 ⇒ 核对不过（保存时这份 stamp 会被丢弃并 warn）");
has(inpaintMaskMetaMatchesGraph(H3, made.stamp).reason, "不在图里", "核对不过的理由是可读的（日志里看得见为什么丢，还点名是哪个节点）");
has(inpaintMaskMetaMatchesGraph(H3, made.stamp).reason, INPAINT_MASK_NODE_ID, "…并把节点 id 写进理由里（不是只说一句「对不上」）");

console.log("--- 7. store：kind=inpaint 的落盘位置与三态 stamp ---");
const storeDir = mkTemp("dsh-096-inpaint-store-");
const warnLines = [];
const wfStore = createWorkflowStore(storeDir, { log: { warn: (m) => warnLines.push(String(m)), info: () => {}, error: () => {} } });
const saved = wfStore.save({ name: "h3-inpaint", kind: "inpaint", graph: madeGraph, bindings: [...(autoBind(H3, "inpaint") ?? []), made.stamp.binding], defaults: { prompt: "移除蓝色区域，该蓝色区域为红色西服" }, inpaintMask: made.stamp });
eq(saved.kind, "inpaint", "store.save 认 kind=inpaint（lib/workflows.js:2521 那张种类表放开了）");
// graphFile 给的是**store 目录以内**的相对路径（index.json 里存的就是这一串，迁移时按它拼路径）：
// 「store/」这层前缀是 data-dir 拼的，不在这一列里。断言按源码的口径写，不照抄目录印象。
eq(saved.file, "workflows/inpaint/h3-inpaint.json", "图文件按分类落进 <store>/workflows/inpaint/（graphFile 由种类表派生，没有第二份硬编码）");
eq(saved.inpaintMask?.maskNodeId, INPAINT_MASK_NODE_ID, "save 的返回行带回 stamp（面板刷新即知这条条目有蒙版入口）");
eq(existsSync(join(storeDir, "workflows", "inpaint", "h3-inpaint.json")), true, "图文件真在盘上");
eq(wfStore.get("h3-inpaint").inpaintMask.landing.node, "2", "index.json 里那份记录带 inpaintMask（读回宽松、字段在）");
const reSaved = wfStore.save({ name: "h3-inpaint", kind: "inpaint", graph: clone(wfStore.graphOf("h3-inpaint")), bindings: wfStore.get("h3-inpaint").bindings, defaults: {} });
eq(reSaved.inpaintMask?.maskNodeId, INPAINT_MASK_NODE_ID, "不带 inpaintMask 参数再存一次：已存的 stamp 保住（三态的 undefined 语义）");
const warnBefore = warnLines.length;
const staleSave = wfStore.save({ name: "h3-inpaint", kind: "inpaint", graph: clone(H3), bindings: [], defaults: {} });
eq("inpaintMask" in staleSave, false, "负控：图被换回没有注入节点的那份 ⇒ 旧 stamp 不再写进去（元数据与图对不上就是脏的）");
ok(warnLines.length > warnBefore, "丢弃 stamp 会 warn（不是静默改）");
ok(warnLines.some((line) => line.includes("h3-inpaint") && line.includes("inpaint")), "warn 点名条目名与字段名");
/* §9 的卡片断言要用回一份「有 stamp + 有 defaults.prompt」的条目：上面那几次保存（staleSave 丢 stamp、
   defaults:{}）是故意把条目折腾脏的，测完得把它复位，否则 §9 读到的落点/promptDefault 是被脏状态污染的结果，
   测的就不是「stamp 优先」而是「stamp 不存在时怎么兜底」了。 */
const resetSave = wfStore.save({ name: "h3-inpaint", kind: "inpaint", graph: clone(madeGraph), bindings: [...(autoBind(H3, "inpaint") ?? []), made.stamp.binding], defaults: { prompt: "移除蓝色区域，该蓝色区域为红色西服" }, inpaintMask: made.stamp });
eq(resetSave.inpaintMask?.maskNodeId, INPAINT_MASK_NODE_ID, "复位保存把 stamp 带回来（§9 测的是 stamp 优先，不是缺 stamp 的兜底）");
/* 「显式 null = 删键」要在一份**专用的**条目上测：h3-inpaint 那一格是 §9 卡片断言要用的干净条目，
   在这儿把它清空会让 §9 读到的是「没有 stamp 时怎么兜底」，测出来就不是「stamp 优先」那件事了。 */
wfStore.save({ name: "stamp-clear", kind: "inpaint", graph: clone(madeGraph), bindings: [], defaults: {}, inpaintMask: made.stamp });
ok("inpaintMask" in wfStore.get("stamp-clear"), "对照：先存了 stamp 的条目，记录里本来带着它（删掉的是真存在过的一格）");
const cleared = wfStore.save({ name: "stamp-clear", kind: "inpaint", graph: clone(undone.graph), bindings: [], defaults: {}, inpaintMask: null });
eq("inpaintMask" in cleared, false, "显式 null = 删键（撤销那条路用的就是它）");
eq("inpaintMask" in wfStore.get("stamp-clear"), false, "删键之后 index 记录里也真的没有了（不是只从返回值里省掉这一格）");
throwsWith(() => wfStore.save({ name: "broken-meta", kind: "inpaint", graph: clone(H3), bindings: [], inpaintMask: { channel: "red" } }), ["inpaintMask"], "写脏 stamp ⇒ 抛错且什么都没写（store 里不会有半条记录）");
eq(wfStore.get("broken-meta") ?? null, null, "抛错之后条目不存在（写盘前就拦住了）");
wfStore.save({ name: "plain-edit", kind: "edit", graph: clone(MINIMAX), bindings: [], defaults: {} });
eq("inpaintMask" in wfStore.get("plain-edit"), false, "别的 kind 的条目不带 inpaintMask 键（edit 行逐字节照旧）");
eq(wfStore.save({ name: "tts-entry", kind: "tts", graph: clone(TTS_GRAPH), bindings: [], defaults: {} }).kind, "tts", "tts 条目照旧存得下来（种类表扩了一格不影响别人）");

console.log("--- 8. 路由：analyze / save 的保存期注入 + 目录行新键 ---");
const routes = new Map();
/* 与宿主同语义的 (kind,path) 查重（hostLikeWebServer 在下面的局部重绘段定义，函数声明会提升，这里先用没问题）：
   workflows 族这 13 条 path 互不重复，所以过得很干净；这条是防「以后谁再往同一条 path 上塞第二个注册」——
   0.9.6 的 B1 就是 inpaint 族犯了这条，按 path 存 Map 的旧桩对此完全无感。 */
const workflowsServer = hostLikeWebServer();
const registerSpy = (route) => {
	workflowsServer.register(route);
	routes.set(route.path, route);
};
registerWorkflowRoutes({ effect: (fn) => { fn(); } }, { register: registerSpy }, { baseUrl: "http://127.0.0.1:9" }, wfStore);
const fakeRes = () => {
	const res = { statusCode: null, text: "", writeHead(status) { res.statusCode = status; }, end(data) { res.text = data === undefined ? "" : String(data); } };
	return res;
};
const bodyReq = (method, body) => ({
	method,
	[Symbol.asyncIterator]() {
		let sent = false;
		return { next: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: Buffer.from(JSON.stringify(body)) })) };
	},
});
const call = async (path, body, method = "POST") => {
	const res = fakeRes();
	await routes.get(`${ROUTE_BASE}${path}`).handler(bodyReq(method, body), res);
	return { status: res.statusCode, body: res.text === "" ? null : JSON.parse(res.text) };
};
const urlReq = (method, pathWithQuery) => ({ method, url: pathWithQuery });
const callUrl = async (pathWithQuery, method = "GET") => {
	const res = fakeRes();
	await routes.get(pathWithQuery.split("?")[0]).handler(urlReq(method, pathWithQuery), res);
	return { status: res.statusCode, body: res.text === "" ? null : JSON.parse(res.text) };
};

const analyzeInpaint = await call("/workflows/analyze", { name: "any", kind: "inpaint", graph: clone(H3) });
eq(analyzeInpaint.status, 200, "analyze 吃 kind=inpaint（种类表放开后 kindOrError 不再 400）");
eq(analyzeInpaint.body.inpaintLanding?.node, "2", "analyze 新增键 inpaintLanding：把落点报给面板（用户能看到蒙版要接进哪条边）");
eq(analyzeInpaint.body.inpaintLanding?.source, "auto", "analyze 报的落点来源 auto（图上有那条边）");
ok(Array.isArray(analyzeInpaint.body.inpaintLanding?.notes) && analyzeInpaint.body.inpaintLanding.notes.length > 0, "analyze 的落点带 notes（极性那条风险要看得见）");
ok("candidates" in analyzeInpaint.body && "bindings" in analyzeInpaint.body, "analyze 的既有键一个不少（新增是加法）");
const analyzeBindings = analyzeInpaint.body.bindings.find((row) => row.ph === INPAINT_MASK_PH);
eq(analyzeBindings, undefined, "analyze 时（图上还没有注入节点）不给 mask_name 绑定：R19 只认图上的 LoadImageMask");
const analyzeNone = await call("/workflows/analyze", { name: "any", kind: "inpaint", graph: clone(QWEN4) });
eq(analyzeNone.body.inpaintLanding?.detected, false, "负控：没有蒙版落点的图 analyze 报 detected:false（不会被当成可用的局部重绘条目）");

const saveInpaint = await call("/workflows/save", { name: "route-inpaint", kind: "inpaint", graph: clone(H3), bindings: autoBind(clone(H3), "inpaint"), defaults: {} });
eq(saveInpaint.status, 200, "保存期注入：局部重绘分类上传 H3 样例 → 200");
eq(saveInpaint.body.inpaintMaskResult?.applied, true, "回执 inpaintMaskResult.applied:true（这次真的注入了 LoadImageMask）");
eq(saveInpaint.body.inpaintMaskResult?.landing?.node, "2", "回执点名落点节点");
eq(saveInpaint.body.inpaintMask?.maskNodeId, INPAINT_MASK_NODE_ID, "响应行带回元数据（面板刷新后卡片显示「蒙版入口」）");
eq(wfStore.graphOf("route-inpaint")[INPAINT_MASK_NODE_ID].class_type, INPAINT_MASK_CLASS, "写进 store 的图就是注入后的图（运行期不再改图）");
const onDiskAfterFirstSave = bytes(wfStore.graphOf("route-inpaint"));
eq(wfStore.get("route-inpaint").inpaintLanding ?? undefined, undefined, "index 记录里没有落点键：落点是每次读图重算的，不双份存");
const rowInpaint = wfStore.get("route-inpaint");
ok("inpaintMask" in rowInpaint, "目录行（storeRow 同源那份记录）带 inpaintMask");
const saveInpaintAgain = await call("/workflows/save", { name: "route-inpaint", kind: "inpaint", graph: clone(wfStore.graphOf("route-inpaint")), bindings: wfStore.get("route-inpaint").bindings, defaults: {} });
eq(saveInpaintAgain.body.inpaintMaskResult?.alreadyLanded, true, "同一张注入过的图再存一次：alreadyLanded:true（幂等）");
// onDiskAfterFirstSave 已经是 bytes() 出来的字符串，这里别再套一层：套了就变成「字符串的 JSON」对「图的 JSON」，
// 两次编码永远不相等，测的就不是幂等了。
eq(bytes(wfStore.graphOf("route-inpaint")), onDiskAfterFirstSave, "再存一次一个字节都没改（幂等不是「看起来没改」，是盘上字节相同）");
const saveNoLanding = await call("/workflows/save", { name: "route-nolanding", kind: "inpaint", graph: clone(QWEN4), bindings: [], defaults: {} });
eq(saveNoLanding.status, 200, "没有蒙版落点的图照样存得下来（kind=inpaint 条目不是非要插件注入才成立）");
eq(saveNoLanding.body.inpaintMaskResult?.applied, false, "applied:false：这次什么都没注入");
has(saveNoLanding.body.inpaintMaskResult?.problems?.join("|") ?? "", "没有任何吃蒙版的节点", "problems 交回面板（提交期会被 422 拒，不是静默跑一条不重绘的图）");
eq("inpaintMask" in wfStore.get("route-nolanding"), false, "没有落点的条目不带元数据");
const saveOff = await call("/workflows/save", { name: "route-off", kind: "inpaint", graph: clone(H3), bindings: [], defaults: {}, inpaintMask: false });
eq(saveOff.body.inpaintMaskResult?.applied, false, "面板传 inpaintMask:false ⇒ 不注入（逃生门还在）");
ok(saveOff.body.inpaintMaskResult.notes.some((note) => note.includes("inpaintMask:false")), "回执说清是面板让它别注入的");
const saveSeedOk = await call("/workflows/save", { name: "route-seed", kind: "inpaint", graph: clone(H3), bindings: [{ node: "14", input: "seed", ph: "seed" }], defaults: {} });
eq(saveSeedOk.status, 200, "注入蒙版入口后原有的 seed 绑定仍然成立（插件只换蒙版那一条边，不碰别人的接线）");
/* T8 F2（修复轮 2）：注入成功时插件会把 stamp.binding 去重并进落盘 bindings —— 所以这里断言的不再是
   「原样一份」，而是【客户端那条原样在 + 插件那条并进来了】：客户端的 seed 绑定既没被重写也没被摘掉，
   而 {{mask_name}} 从此有运行期填它（此前那份 stamp.binding 是没人读的字段）。 */
const seedRow = wfStore.get("route-seed").bindings;
eq(seedRow.some((row) => row.node === "14" && row.input === "seed" && row.ph === "seed"), true, "客户端那条 seed 绑定原样落盘：注入不重写、也不顺手摘掉别人的绑定");
eq(seedRow.filter((row) => row.ph === INPAINT_MASK_PH).length, 1, "T8 F2：蒙版旋钮（#dsh_inpaint_mask.image → mask_name）并进落盘 bindings，且只有一条");
ok(seedRow.some((row) => row.node === INPAINT_MASK_NODE_ID && row.input === "image"), "并进的那条落在注入节点上（不是随手挂个 ph）");
has(saveSeedOk.body.inpaintMaskResult?.notes?.join("|") ?? "", "并进这条目的 bindings", "回执点名「旋钮已并进 bindings」并解释不并进去会发生什么（leftover 检查拦下）");
const seedRowTwice = await call("/workflows/save", { name: "route-seed", kind: "inpaint", graph: clone(wfStore.graphOf("route-seed")), bindings: wfStore.get("route-seed").bindings, defaults: {} });
eq(seedRowTwice.body.inpaintMaskResult?.alreadyLanded, true, "再存一次：alreadyLanded（图里已有注入节点）");
eq(wfStore.get("route-seed").bindings.filter((row) => row.ph === INPAINT_MASK_PH).length, 1, "二次保存不重复并同一条绑定（去重口径 = 同 node+input 只有一条）");
eq(wfStore.get("route-seed").bindings.filter((row) => row.ph === "seed").length, 1, "二次保存也没把 seed 那条复制成两份");
const saveBad = await call("/workflows/save", { name: "route-bad", kind: "inpaint", graph: clone(H3), bindings: [{ node: "999", input: "x", ph: "seed" }], defaults: {} });
eq(saveBad.status, 400, "负控：绑定指向图上不存在的节点 ⇒ 400（注入蒙版入口不是把脏绑定放过去的理由）");
eq(wfStore.get("route-bad") ?? null, null, "400 之后什么都没写进 store");
/* 注入之后那一道再核对（checkBindings 对最终图重跑一遍）在源码里钉住：它能造出来的现场是「绑定落在插件注入的那个节点上」，
   而那种绑定在注入前的图上就已经不成立，所以路由先拒了 —— 守卫留着是给「面板交进来的图已经带着注入节点」那种路。 */
has(readSrc("lib/routes/workflows.js"), "注入蒙版入口之后这些绑定在这张图上不成立", "注入后绑定再核对的中文文案在源码里（不静默放过对不上的绑定）");
/* T8 F2：这道注入后的复核读的是【要落盘的那一份】绑定（masked.bindings 已并进去插件那条），
   不是客户端原样交来的 parsed.bindings —— 并进去的旋钮同样要过 checkBindings。
   0.9.8 需求①（t2）：kind=edit 时强制宽高绑定也在同一条路上先合并，所以这两处锚点从 masked.bindings
   换成 maskedBindings —— 语义一个字没松：注入后的复核与增链摘绑定读的都还是【要落盘的那一份】，
   只是那一份现在多了 requiredEditSizeBindings 注入的宽高（别的 kind 下 withRequiredEditSizeBindings
   原样返回同一引用，行为与 0.9.6 逐字节一致）。masked.bindings 那份仍在锚点里（合并的入参）。 */
has(readSrc("lib/routes/workflows.js"), "const maskedBindings = withRequiredEditSizeBindings(masked.graph, parsed.kind, masked.bindings);", "0.9.8：注入后的图上也先合并强制宽高绑定，且合并的入参是并进旋钮的那份 masked.bindings（两步不互相覆盖）");
has(readSrc("lib/routes/workflows.js"), "const maskViolations = masked.graph === graph ? [] : checkBindings(masked.graph, maskedBindings, parsed.kind);", "注入后绑定再核对读的是落盘那份（并进去的旋钮 + 强制宽高都过这一关，kind 也交进去），且只在看得到注入改动时跑");
has(readSrc("lib/routes/workflows.js"), "function mergeMaskBinding(bindings, binding)", "去重合并有具名 helper（不是散在保存处理器里的一段）");
has(readSrc("lib/routes/workflows.js"), "chainBindingReconcile(chained.graph, chained.chain, maskedBindings)", "增链那条摘绑定的路也接在合并后的那份上（两步都在时不会丢蒙版旋钮，也不会丢宽高绑定）");
const saveKindTypo = await call("/workflows/save", { name: "route-typo", kind: "inpaintt", graph: clone(H3), bindings: [], defaults: {} });
eq(saveKindTypo.status, 400, "负控：kind 拼错的图不会被误当 inpaint");
has(saveKindTypo.body.error, "inpaint", "种类错的 400 文案里列出了合法种类（含 inpaint）");

console.log("--- 9. 路由：inpaint board / mask（卡片读的那几把键 + 落盘与跨会话读回） ---");
const inpaintRegistrations = [];
const uploads = [];
const fakeComfy = createServer((req, res) => {
	if ((req.url ?? "").startsWith("/upload/image")) {
		let n = 0;
		req.on("data", (chunk) => { n += chunk.length; });
		req.on("end", () => {
			uploads.push({ bytes: n });
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ name: "dsh_mask_up.png", subfolder: "", type: "input" }));
		});
		return;
	}
	res.writeHead(404, { "content-type": "application/json" });
	res.end(JSON.stringify({ error: "nope" }));
});
await new Promise((resolve) => fakeComfy.listen(0, "127.0.0.1", resolve));
const comfyBase = `http://127.0.0.1:${fakeComfy.address().port}`;
/* 假 webServer：与宿主【同语义】的 (kind,path) 查重。宿主的 WebServer.register 里是
   `if (table.has(route.path)) throw new Error(\`webserver: duplicate ${route.kind} route "${route.path}"\`)`
   （按 kind 分表，同 kind 同 path 第二次注册直接 throw）。以前这里的桩把路由按 path 塞进 Map，
   重复注册会被后一份静默吃掉 —— 0.9.6 的 B1（docs/0.9.6-verification.md §4.2：/comfyui/inpaint/mask
   被 GET 与 POST 各注册一次）因此在 99 套全绿里从没红过（T9 的 V3）。桩改成会 throw 之后，
   这条 bug 在测试面就必然红；修复（单次注册 + handler 内按 method 分派）之后三条 path 全部注册成功。 */
function hostLikeWebServer(sink) {
	const tables = new Map();
	return {
		register(route) {
			if (typeof route?.path !== "string" || typeof route?.handler !== "function") throw new Error("假 webServer：route 缺 path 或 handler");
			let table = tables.get(route.kind);
			if (table === undefined) {
				table = new Set();
				tables.set(route.kind, table);
			}
			if (table.has(route.path)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
			table.add(route.path);
			if (Array.isArray(sink)) sink.push(route);
		},
	};
}
/* 负控：先证明这枚桩真的会咬人（否则「修复后全绿」本身是假的）。 */
{
	const biter = hostLikeWebServer([]);
	biter.register({ kind: "exact", path: "/comfyui/dup-probe", handler: () => {} });
	let biteError = null;
	try {
		biter.register({ kind: "exact", path: "/comfyui/dup-probe", handler: () => {} });
	} catch (error) {
		biteError = error;
	}
	ok(biteError instanceof Error && biteError.message === 'webserver: duplicate exact route "/comfyui/dup-probe"', `桩与宿主同语义：同 (kind,path) 第二次注册直接 throw（B1 以前就是被按 path 存 Map 的桩吃掉的；实得 ${biteError?.message ?? "没有抛"}`);
	let otherKindOk = true;
	try {
		biter.register({ kind: "prefix", path: "/comfyui/dup-probe", handler: () => {} });
	} catch {
		otherKindOk = false;
	}
	ok(otherKindOk, "查重按 (kind,path)：换 kind 的同 path 不算重复（照宿主那张 per-kind 表，别把桩做得比宿主还严）");
}
const runCalls = [];
let runGate = null;
const stubRun = async (args) => {
	runCalls.push(args);
	if (runGate !== null) await runGate;
	return { files: [{ path: join("tmp", "x.png"), name: "x.png" }], prompt: args.params?.prompt ?? null, inpaintNotes: ["运行期：蒙版按红通道读"], notes: ["运行层的一句 note"], attempts: 1, failures: [] };
};
/* 这枚桩就是上面那台与宿主同语义的 webServer：局部重绘那族路由若在同一 path 上注册两次，
   这里直接 throw，套件当场红（修复前 B1 就是这个形状；修复后 mask 只有一条注册，POST/GET 在 handler 里分派）。 */
registerInpaintRoutes({ effect: (fn) => { fn(); } }, hostLikeWebServer(inpaintRegistrations), { wfStore, runInpaint: stubRun, log: quietLog });
	/* 0.9.10 需求③④（R4）：局部重绘族多出第 4 条注册 —— refine（卡片上那枚「精确描述」：把蒙版那一小块
	   裁给这次会话的模型换一句提示词，不提交、不跑图）。这一关真正要钉的两件事都没松：mask 的 path 仍只注册
	   一条（B1 那个形状），0.9.6 那三条的相对顺序一字未动（新那条插在 mask 与 run 之间，run 仍在末位，
	   所以 prompt 预检排在占用会话槽之前那条源码钉照旧成立）。 */
	eq(inpaintRegistrations.length, 4, "局部重绘一共注册 4 条：board、mask（GET/HEAD 与 POST 合并在同一条里按 method 分派）、refine（0.9.10 R4）、run —— B1 修复后 mask 的 path 只有一条注册");
	eqJson(inpaintRegistrations.map((r) => r.path), [INPAINT_BOARD_ROUTE_PATH, INPAINT_MASK_ROUTE_PATH, INPAINT_REFINE_ROUTE_PATH, INPAINT_RUN_ROUTE_PATH], "注册顺序与路径名单（同一份常量，且没有任何 path 注册两次）");
	ok(inpaintRegistrations.every((r) => r.kind === "exact"), "四条都是 exact 注册（与扩图同款：路由表按路径精确匹配）");
eq(new Set(inpaintRegistrations.map((r) => `${r.kind} ${r.path}`)).size, inpaintRegistrations.length, "负控：(kind,path) 组合互不重复（宿主会 throw 的那种重复在这里必须不存在）");
/* 源码钉：合并的是【注册】，不是把 GET/POST 拆成两条 path（客户端与工具契约都用 /comfyui/inpaint/mask）。 */
{
	const routeSrc = readSrc("lib/routes/inpaint.js");
	eq(countOf(routeSrc, "path: INPAINT_MASK_ROUTE_PATH,"), 1, "源码钉：/comfyui/inpaint/mask 在 lib/routes/inpaint.js 里只注册一次（不许再拆成 GET 一条 + POST 一条）");
	eq(countOf(routeSrc, 'if (req.method === "POST") return maskWriteHandler(req, res);'), 1, "源码钉：同一条 handler 里 POST 分派到落盘那份（行为没被合并掉）");
	eq(countOf(routeSrc, "return maskReadHandler(req, res);"), 1, "源码钉：GET/HEAD 仍走读回落盘位置那份");
}
/* mask 只有一条注册了，取 handler 按 path 取就行；动词由 req.method 决定，分派发生在 handler 里面
   （合并前靠「按注册顺序取第 0 份 / 第 1 份」模拟，那正是宿主会 throw 的写法）。 */
const pickHandler = (path) => inpaintRegistrations.find((r) => r.path === path).handler;
const inpaintCall = async (pathWithQuery, method = "GET") => {
	const res = fakeRes();
	await pickHandler(pathWithQuery.split("?")[0])({ method, url: pathWithQuery }, res);
	return { status: res.statusCode, body: res.text === "" ? null : JSON.parse(res.text) };
};
const inpaintPost = async (path, body) => {
	const res = fakeRes();
	await pickHandler(path)(bodyReq("POST", body), res);
	return { status: res.statusCode, body: res.text === "" ? null : JSON.parse(res.text) };
};
/* 同一条注册上三个动词都得对：POST 落盘（下面有真落盘用例）、GET/HEAD 读回、其余 405（口径与合并前逐字一致）。 */
const maskVerbPut = await inpaintCall(`${INPAINT_MASK_ROUTE_PATH}?workflow=h3-inpaint`, "PUT");
eq(maskVerbPut.status, 405, "负控：mask 那条注册只认 POST（落盘）与 GET/HEAD（读回）⇒ PUT 405（合并的是注册，405 这一关没被合并掉）");
const maskVerbDelete = await inpaintCall(`${INPAINT_MASK_ROUTE_PATH}?workflow=h3-inpaint`, "DELETE");
eq(maskVerbDelete.status, 405, "负控：DELETE 同样 405（插件没有删蒙版的入口，别把 405 说成 404）");
const maskVerbHead = await inpaintCall(`${INPAINT_MASK_ROUTE_PATH}?workflow=h3-inpaint&image=nope.png`, "HEAD");
eq(maskVerbHead.status, 200, "HEAD 走的是读回那份（合并前 GET/HEAD 一起放行，合并后不变）");
const board405 = await inpaintCall(INPAINT_RUN_ROUTE_PATH, "GET");
eq(board405.status, 405, "负控：拿 GET 去打 run ⇒ 405（每条只认自己那一个动词）");
const mask405 = await inpaintCall(INPAINT_BOARD_ROUTE_PATH, "POST");
eq(mask405.status, 405, "负控：拿 POST 去打 board ⇒ 405");

const board = await inpaintCall(`${INPAINT_BOARD_ROUTE_PATH}?workflow=h3-inpaint&image=nope.png`);
eq(board.status, 200, "GET /comfyui/inpaint/board：认得出的条目 200");
for (const key of ["workflow", "kind", "source", "mask", "landing", "promptDiscipline", "promptDefault", "limits", "effectiveCount", "countMeaning", "notes", "guide"]) {
	ok(key in board.body, `board 载荷带 ${key}（elite-client 读的契约键，缺了会退化成 note）`);
}
eq(board.body.kind, "inpaint", "board 载荷 kind=inpaint");
eq(board.body.landing.detected, true, "board 的 landing.detected（客户端门控用）");
eq(board.body.landing.node, "2", "board 的落点节点与目录标记同源");
eq(board.body.landing.channel, "red", "board 的 channel=red（极性写进载荷，卡片能照着画）");
eq(board.body.landing.source, "binding", "落点来自注入的绑定（stamp 优先，四处不可能报出两个落点）");
has(board.body.landing.notes.join("|"), "LoadImageMask", "notes 说明蒙版走插件注入的 LoadImageMask");
eq(board.body.promptDiscipline.length, 2, "两条提示词纪律（工作流默认结构 / 别写流程词）在载荷里");
eq(board.body.promptDiscipline.length, INPAINT_PROMPT_DISCIPLINE.length, "条数与内核那份一致（两条纪律，没人在卡片上多加一条）");
ok(board.body.promptDiscipline.every((line, i) => line === INPAINT_PROMPT_DISCIPLINE[i]), "载荷里的纪律与内核那份逐字相同（四处不各写一套谓辞）");
has(INPAINT_PROMPT_DISCIPLINE.join("|"), "默认提示词结构", "第一条纪律的内容在（照工作流自己的默认结构写）");
has(INPAINT_PROMPT_DISCIPLINE.join("|"), "画面内容", "第二条纪律说「只描述你希望在蒙版处出现的画面内容」（0.9.10 需求3 改了口径：不再教「去掉那块 / 换成什么」）");
ok(!INPAINT_PROMPT_DISCIPLINE.join("|").includes("色块"), "负控（0.9.10 需求3）：两条纪律里不再出现「色块」式引导（蒙版→色块只在卡片 note 与工具描述的机制段讲，不拿它教提示词）");
ok(!/消除|要去掉什么|去掉那个|去掉那块/.test(INPAINT_PROMPT_DISCIPLINE.join("|")), "负控（0.9.10 需求3）：没有「消除 xx 区域」式措辞回流");
eq(board.body.promptDefault, "移除蓝色区域，该蓝色区域为红色西服", "promptDefault 取条目 defaults.prompt（卡片预填，用户照着改）");
eqJson(board.body.limits, { count: [1, 4], mp: [0.1, 4] }, "limits 与面板一致（局部重绘没有外补那套 pads/ratios）");
eq(board.body.source.url, null, "board：原图不在盘上 ⇒ source.url 为 null");
eq(board.body.source.urlReason, "not-on-disk", "…并且给出理由码（不是只给空 URL 让用户猜）");
has(board.body.source.urlReasonText, "不在盘上", "理由文案是中文可读的");
eq(board.body.mask.missing, true, "蒙版库里还没有这份 ⇒ mask.missing:true");
eq(board.body.mask.sizeMatch, null, "蒙版缺失时 sizeMatch:null（插件不拿猜出来的数下结论）");
ok(Array.isArray(board.body.notes), "board 的 notes 始终是数组（客户端缺键时退化成 note，不崩）");

const storeDir2 = mkTemp("dsh-096-inpaint-routes-");
const store2 = createWorkflowStore(storeDir2, { log: quietLog });
const srcPng = join(storeDir2, "photo.png");
writeFileSync(srcPng, makePng(8, 4, () => 10));
await new Promise((r) => setTimeout(r, 5));
const postMask = await inpaintPost(INPAINT_MASK_ROUTE_PATH, { workflow: "h3-inpaint", image: srcPng, pngBase64: `data:image/png;base64,${makePng(8, 4, (x) => (x >= 4 ? 255 : 0)).toString("base64")}`, overwrite: true });
eq(postMask.status, 200, "POST /comfyui/inpaint/mask（客户端那份带 data: 前缀的 toDataURL）→ 200");
ok(String(postMask.body.path).endsWith(join("masks", "h3-inpaint__photo-cb1c9e5d.png").replace(/\//g, process.platform === "win32" ? "\\" : "/")) || String(postMask.body.path).includes(`${join("masks", "")}`), `蒙版落进 <store>/masks/<条目>__<原图 stem>-<哈希>.png（实得 ${postMask.body.path}）`);
const maskBase = String(postMask.body.path).split(/[\\/]/).pop();
ok(/^h3-inpaint__photo-[0-9a-f]{8}\.png$/.test(maskBase), `蒙版文件名口径 <条目 slug>__<原图 stem>-<sha1(原图绝对路径) 前 8>.png（实得 ${maskBase}）`);
has(String(postMask.body.path).replace(/\\/g, "/"), "/masks/", "蒙版落在 <store>/masks/ 底下（这条目录跟着 store 整体迁移，换 dataDir 不丢）");
eq(postMask.body.reused, false, "第一次落盘 reused:false（不是捡回旧的）");
eq(postMask.body.replaced, false, "第一次落盘 replaced:false（库里本来没有）");
eq(postMask.body.width, 8, "落盘读出蒙版宽 8");
eq(postMask.body.height, 4, "落盘读出蒙版高 4");
ok(String(postMask.body.url).includes("/comfyui/outpaint/source"), "蒙版预览 URL 复用外补那套能力票（全插件只有一处把盘上字节变成响应体）");
const postMaskBad = await inpaintPost(INPAINT_MASK_ROUTE_PATH, { workflow: "h3-inpaint", image: srcPng, pngBase64: Buffer.from("not a png").toString("base64") });
eq(postMaskBad.status, 400, "负控：不是 PNG 的字节 400（脏字节不进蒙版库）");
has(postMaskBad.body.error, "PNG", "400 点名 PNG 魔数");
const postMaskCwd = await inpaintPost(INPAINT_MASK_ROUTE_PATH, { workflow: "h3-inpaint", image: srcPng, pngBase64: makePng(8, 4).toString("base64"), cwd: storeDir2 });
eq(postMaskCwd.status, 400, "负控：蒙版体里带 cwd ⇒ 400（落盘位置由 store 决定，跟哪个会话在画无关）");
has(postMaskCwd.body.error, "不需要 cwd", "400 把「为什么蒙版不收 cwd」写进文案");
const postMaskEmpty = await inpaintPost(INPAINT_MASK_ROUTE_PATH, { workflow: "h3-inpaint", image: srcPng });
eq(postMaskEmpty.status, 400, "负控：没有 pngBase64 ⇒ 400（插件不替你画蒙版）");
const postMaskUnknownEntry = await inpaintPost(INPAINT_MASK_ROUTE_PATH, { workflow: "no-such-entry", image: srcPng, pngBase64: makePng(8, 4).toString("base64") });
eq(postMaskUnknownEntry.status, 404, "负控：条目查无此名 ⇒ 404，并列出可用的局部重绘条目");
const getMask = await inpaintCall(`${INPAINT_MASK_ROUTE_PATH}?workflow=h3-inpaint&image=${encodeURIComponent(srcPng)}`);
eq(getMask.status, 200, "GET /comfyui/inpaint/mask 读回落盘位置（POST 与 GET 都没交会话 ⇒ 两边都在 0.9.10 那份旧命名格，字节口径逐字不变）");
eq(getMask.body.mask.path, postMask.body.path, "GET 读回的是同一份文件（条目 + 原图两把键；无 sessionId ⇒ 文件名【不带】会话段）");
eq(getMask.body.mask.sizeMatch, true, "GET 也做尺寸核对：蒙版 8×4 与原图 8×4 ⇒ sizeMatch:true");
/* 0.9.11 R4（用户 2026-12-24 验收④ + 队长裁定 3）换钉：这一条以前钉的是「带不带 sessionId 都读回同一格」，
   而那正是缺陷本身 —— 卡片 A 会话画的蒙版会被 B 会话的 comfy_inpaint 静默捡走，模型和用户都没看见那张蒙版，
   现场就是「对一张图提交 inpaint，结果按另一张图/另一次作业画的块改了」。现在按会话隔离：
   sess-aaa 自己没有这份 ⇒ 不命中（mask:null），但库里那份旧命名的要点名交出来（foreignMasks + note），
   旧文件【不迁移、不删除】，要沿用就显式把绝对路径当 mask 交回来。 */
const getMaskOther = await inpaintCall(`${INPAINT_MASK_ROUTE_PATH}?workflow=h3-inpaint&sessionId=sess-aaa&image=${encodeURIComponent(srcPng)}`);
eq(getMaskOther.status, 200, "换个 sessionId 来读仍是 200（不是错误：这一格没有【本会话】的蒙版而已）");
eq(getMaskOther.body.mask, null, "R4：别的会话读不到那份旧命名蒙版 ⇒ 绝不自动命中");
eq((getMaskOther.body.foreignMasks ?? []).length, 1, "R4：库里那份旧蒙版被点名（foreignMasks 一条）");
	has(String(getMaskOther.body.foreignMasks?.[0]?.name ?? ""), String(getMask.body.mask.path).split(/[\\/]/).pop(), "R4：点名的就是那份旧命名文件（名字里【没有】会话段，取自上一节 GET 的落盘名）");
	/* 0.9.11 R7（t3 F2）：这一枚以前写成 ok(label, cond, true) —— 本文件的 ok 是 ok(cond, what)，
	   于是第一个参数是那条非空字符串文案，条件恒真 ⇒ 假绿：legacyNaming 到底给没给，这条一条都没验。
	   现在按本文件形状写成条件式，并把两个旗标一起钉死（旧命名那份 ⇒ legacyNaming:true / sessionScoped:false）。 */
	ok(getMaskOther.body.foreignMasks?.[0]?.legacyNaming === true, "R4：那份标成旧命名（legacyNaming:true，不是别的会话画的）");
	ok(getMaskOther.body.foreignMasks?.[0]?.sessionScoped === false, "R4：同一格标 sessionScoped:false（点名器分得清「0.9.10 旧命名」与「别的会话画的」）");
has((getMaskOther.body.notes ?? []).join("；"), "不会自动", "R4：note 明说它不会自动命中（不是插件坏了，也不是库里没东西）");
has((getMaskOther.body.notes ?? []).join("；"), "绝对路径", "R4：note 给出可执行出路（要沿用就传它的绝对路径）");
ok(existsSync(getMask.body.mask.path), "R4：裁定 3 的「保留在盘上」—— 旧那份既不迁移也不删除");
const postMaskSess = await inpaintPost(INPAINT_MASK_ROUTE_PATH, { workflow: "h3-inpaint", image: srcPng, pngBase64: makePng(8, 4, (x) => (x >= 2 ? 255 : 0)).toString("base64"), overwrite: true, sessionId: "sess-aaa" });
eq(postMaskSess.status, 200, "R4：同一个条目 + 同一张图，带 sessionId 再存一份 ⇒ 200（各会话各一格，互不覆盖）");
ok(postMaskSess.body.path !== getMask.body.mask.path, `R4：带会话那份另起一格（旧那份还在）—— 实得 ${postMaskSess.body.path}`);
has(String(postMaskSess.body.path), "-s", "R4：会话段就写在文件名里（-s<sha1(会话) 前 8>），人在资源管理器里认得出是谁的");
const getMaskSess = await inpaintCall(`${INPAINT_MASK_ROUTE_PATH}?workflow=h3-inpaint&sessionId=sess-aaa&image=${encodeURIComponent(srcPng)}`);
eq(getMaskSess.body.mask.path, postMaskSess.body.path, "R4：本会话自己画过的那份照常读得到（同会话不丢，这是 0.9.6 需求② 的「持久化」现在真正指的东西）");
	/* 1.0.0 t15（t20 交账报的偶发红）：这两格是【连续】写的 —— 文件系统把 mtime 取整到同一个 tick 时，
	   「按 mtime 新在前」以前会退化成读目录的名字序（跨平台不同）。给两格钉死明确时间戳（带会话那格晚于
	   旧命名那格），下面那句点名就与平台无关；服务端相等那一档也补了 tie-break（钉在 verify-0.9.11-rework）。 */
	utimesSync(getMask.body.mask.path, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
	utimesSync(postMaskSess.body.path, new Date("2026-01-01T00:10:00Z"), new Date("2026-01-01T00:10:00Z"));
	const getMaskThird = await inpaintCall(`${INPAINT_MASK_ROUTE_PATH}?workflow=h3-inpaint&sessionId=sess-ccc&image=${encodeURIComponent(srcPng)}`);
eq(getMaskThird.body.mask, null, "R4：第三个会话也读不到前两个会话的（不是「只隔离旧命名」那种半成品）");
eq((getMaskThird.body.foreignMasks ?? []).length, 2, "R4：两份旧蒙版都点名（按 mtime 新在前），但不自动用其中任何一份");
const getMaskNone = await inpaintCall(`${INPAINT_MASK_ROUTE_PATH}?workflow=h3-inpaint&image=${encodeURIComponent(join(storeDir2, "brand-new.png"))}`);
eq(getMaskNone.body.mask, null, "负控：换一张原图就没有蒙版（不是捡回上一张的）");
const getMaskNoImage = await inpaintCall(`${INPAINT_MASK_ROUTE_PATH}?workflow=h3-inpaint`);
eq(getMaskNoImage.status, 400, "负控：查询不带 image ⇒ 400「缺少 image」");
const boardWithMask = await inpaintCall(`${INPAINT_BOARD_ROUTE_PATH}?workflow=h3-inpaint&image=${encodeURIComponent(srcPng)}`);
eq(boardWithMask.body.mask.width, 8, "board 不带 mask 参数时按两把键去库里读回（用户重开卡片还在）");
eq(boardWithMask.body.mask.sizeMatch, true, "board 的 mask.sizeMatch 对上（客户端钉的契约键）");
ok(boardWithMask.body.source.url !== null && String(boardWithMask.body.source.url).includes("/comfyui/outpaint/source"), "board 的原图 URL 也走同一套能力票");
const boardWrongKind = await inpaintCall(`${INPAINT_BOARD_ROUTE_PATH}?workflow=plain-edit&image=${encodeURIComponent(srcPng)}`);
eq(boardWrongKind.status, 400, "负控：拿一条 edit 条目来开局部重绘卡片 ⇒ 400「只认 kind=inpaint」");
const boardUnknown = await inpaintCall(`${INPAINT_BOARD_ROUTE_PATH}?workflow=nope-nope&image=${encodeURIComponent(srcPng)}`);
eq(boardUnknown.status, 404, "负控：条目查无此名 ⇒ 404");
const boardDefault = await inpaintCall(`${INPAINT_BOARD_ROUTE_PATH}?image=${encodeURIComponent(srcPng)}`);
eq(boardDefault.body.workflowDefaulted, true, "不点名 workflow ⇒ 取分类里排第一的那条并标 defaulted");
has(boardDefault.body.notes.join("|"), "排第一", "defaulted 把用了哪条、共几条可用说在 notes 里");
eq(inpaintQueryError(new URL("http://x/?image=a.png", "http://127.0.0.1").searchParams), null, "inpaintQueryError：image 在 ⇒ 通过");
has(inpaintQueryError(new URL("http://x/", "http://127.0.0.1").searchParams) ?? "", "缺少 image", "inpaintQueryError：缺 image 的中文文案");
eq(inpaintQueryCwd(new URL(`http://x/?cwd=${encodeURIComponent("relative/path")}`, "http://127.0.0.1").searchParams), "", "查询里的 cwd 只有绝对路径才当基准（相对路径一律空，同扩图口径）");
/* 1.0.2 t2 (b)：查询串多收一枚 cardId = 这张预览表自己的 id（board 与 mask GET 用它按 1:1 找回蒙版）。
   名单加在末尾：前面五把（workflow/image/mask/sessionId/cwd）位置一字不动，老调用点不受影响。 */
eqJson([...INPAINT_QUERY_FIELDS], ["workflow", "image", "mask", "sessionId", "cwd", "cardId"], "board/mask 查询串字段名单（1.0.2 t2 起含预览表 id）");
eq(INPAINT_QUERY_FIELDS.includes("cardId"), true, "1.0.2 t2 (b)：cardId 进查询串白名单（不带这一键 ⇒ 行为与 0.9.11 逐字相同）");
eq(INPAINT_MASK_BODY_FIELDS.includes("cardId"), true, "1.0.2 t2 (a)：蒙版落盘体收 cardId（这张卡 1:1 那份的身份）");
eq(INPAINT_RUN_FIELDS.includes("cardId"), true, "1.0.2 t2 (b)：提交体收 cardId（只做身份，不进 params、不进 ComfyUI）");
eq([...INPAINT_RUN_FIELDS].indexOf("cardId"), INPAINT_RUN_FIELDS.length - 1, "cardId 加在提交体名单【末尾】：slice(3,11) 那段 image..image8 的位序不被推移");
eq(INPAINT_MASK_BODY_FIELDS.includes("cwd"), false, "蒙版体白名单里没有 cwd（elite-client 的体形状对得上）");

console.log("--- 10. 路由：run（码位 + 蒙版必填 + 多图槽透传 + 越界键） ---");
const runOk = await inpaintPost(INPAINT_RUN_ROUTE_PATH, { workflow: "h3-inpaint", image: srcPng, mask: postMask.body.path, prompt: "移除蓝色区域，该蓝色区域为红色西服", cwd: "", sessionId: "sess-096", cardRun: "cardrun01", image2: srcPng, image3: "uploaded/name.png", count: 2 });
eq(runOk.status, 200, "POST /comfyui/inpaint/run（带 cwd:\"\"，客户端永远带这一格）→ 200（t6 审查补充 #1）");
eq(runCalls[0].cwd, process.cwd(), "cwd 空串 = 落盘根退回 process.cwd()（它只是产物根，不是读盘资格闸）");
eq(runCalls[0].params.mask_path, postMask.body.path, "body.mask 转成 params.mask_path（蒙版字节不进 body，只进 path）");
eq(runCalls[0].params.image_path, srcPng, "body.image 转成 params.image_path");
eq(runCalls[0].params.image2, srcPng, "image2 透传（Captain 裁定 #3 的参考槽）");
eq(runCalls[0].params.image3, "uploaded/name.png", "image3 允许是面板已上传的 image_name");
eq(runCalls[0].params.count, 2, "count 进 params（同一次抽几张）");
eq(runCalls[0].cardRun, "cardrun01", "cardRun 进作业归属");
eq(runOk.body.inpaintLanding.node, "2", "200 的回执带 inpaintLanding：蒙版落到哪条边写清楚（这一卡最容易静默错的地方）");
has(runOk.body.notes.join("|"), "运行期：蒙版按红通道读", "运行层的 notes 与落点 notes 合并交回卡片（都不丢）");
const runNoMask = await inpaintPost(INPAINT_RUN_ROUTE_PATH, { workflow: "h3-inpaint", image: srcPng, cwd: "" });
eq(runNoMask.status, 400, "负控：缺 mask ⇒ 400（Captain 裁定 #1：不做原 alpha 链回接）");
has(runNoMask.body.error, "缺少 mask", "400 点名缺 mask");
has(runNoMask.body.error, "64×64", "400 把「为什么不回落原链」讲清：那条链读到的是 1-alpha，没 alpha 就是 64×64 全 0 = 静默不重绘");
eq(runCalls.length, 1, "400 之前没有提交任何工作流");
const runNoImage = await inpaintPost(INPAINT_RUN_ROUTE_PATH, { workflow: "h3-inpaint", mask: postMask.body.path });
eq(runNoImage.status, 400, "负控：缺 image ⇒ 400");
const runGeom = await inpaintPost(INPAINT_RUN_ROUTE_PATH, { workflow: "h3-inpaint", image: srcPng, mask: postMask.body.path, mode: "pixels", padsPx: { left: 10 } });
eq(runGeom.status, 400, "负控（recon §3.8 边界）：带外补几何键 mode/padsPx ⇒ 400「未知字段」");
has(runGeom.body.error, "未知字段", "越界字段被点名（局部重绘不算几何，契约里出现这种键就是越界）");
/* T8 F1（修复轮 2，vet-review 的实测口径）：strict:true + 尺寸不一致 ⇒ 两条路都硬拒，
   且这一发在拒掉之前【一次都没碰过 ComfyUI】。路由这条预检排在占用会话槽之前。 */
const strictMaskPath = join(storeDir2, "mask-strict-6x3.png");
writeFileSync(strictMaskPath, makePng(6, 3, () => 255));
const runCallsBeforeStrict = runCalls.length;
const uploadsBeforeStrict = uploads.length;
const runStrictMismatch = await inpaintPost(INPAINT_RUN_ROUTE_PATH, { workflow: "h3-inpaint", image: srcPng, mask: strictMaskPath, prompt: "去掉这个物体", strict: true, cwd: "", sessionId: "sess-strict" });
eq(runStrictMismatch.status, 400, "正控（卡片路）：strict:true + 蒙版 6×3 vs 原图 8×4 ⇒ 400（此前是 200 并照常提交）");
has(runStrictMismatch.body.error, "6×3", "400 把两个尺寸都写出来（用户能看出差在哪）");
has(runStrictMismatch.body.error, "8×4", "…原图那一边也写出来");
has(runStrictMismatch.body.error, "重画", "400 给的是可执行指引（按原图尺寸重画 / 自己裁），不是只说「不一致」");
eq(runCalls.length, runCallsBeforeStrict, "strict 拦下时 runInpaint 一次都没被调（预检排在提交之前）");
eq(uploads.length, uploadsBeforeStrict, "…假 ComfyUI 的 /upload/image 也没有新增调用（蒙版字节都没碰过它）");
const runSoftMismatch = await inpaintPost(INPAINT_RUN_ROUTE_PATH, { workflow: "h3-inpaint", image: srcPng, mask: strictMaskPath, prompt: "去掉这个物体", strict: false, cwd: "", sessionId: "sess-soft" });
eq(runSoftMismatch.status, 200, "正控：同一对尺寸的 strict:false ⇒ 照常提交（软路没被硬拒带的默认改掉）");
eq(runCalls.length, runCallsBeforeStrict + 1, "strict:false 确实提交了这一次（说明上面那次 400 是 strict 造成的，不是路由坏了）");
const runStrictMatch = await inpaintPost(INPAINT_RUN_ROUTE_PATH, { workflow: "h3-inpaint", image: srcPng, mask: postMask.body.path, prompt: "去掉这个物体", strict: true, cwd: "", sessionId: "sess-match" });
eq(runStrictMatch.status, 200, "正控：strict:true 但尺寸相等（8×4 vs 8×4）⇒ 放行（硬拒不能新增误拒）");
const runStrictUnmeasurable = await inpaintPost(INPAINT_RUN_ROUTE_PATH, { workflow: "h3-inpaint", image: srcPng, mask: "uploaded-name.png", prompt: "去掉这个物体", strict: true, cwd: "", sessionId: "sess-unmeas" });
eq(runStrictUnmeasurable.status, 200, "正控：mask 交的是面板已上传的 image_name（本地没有那份文件 ⇒ 量不出尺寸）⇒ strict 也不拒：量不出不等于不一致");
eq(inpaintStrictSizeRejection({ mask: { width: 6, height: 3 }, source: { width: 8, height: 4 }, where: "单元测试" }).includes("6×3"), true, "两条路共用的内核文案带尺寸（路由与 runtime 步骤都调这一个函数，不各写一套）");
eq(inpaintStrictSizeRejection({ mask: { width: null, height: null }, source: { width: 8, height: 4 }, where: "单元测试" }), null, "内核负控：量不出尺寸 ⇒ 返回 null（不拒）");
eq(inpaintStrictSizeRejection({ mask: { width: 8, height: 4 }, source: { width: 8, height: 4 }, where: "单元测试" }), null, "内核负控：尺寸相等 ⇒ 返回 null");
eq(inpaintStrictSizeRejection({ mask: { width: 6, height: 3 }, source: { width: null, height: null }, where: "单元测试" }), null, "内核负控：原图量不出 ⇒ 也不拒（不能拿一边猜的数下结论）");
has(runGeom.body.error, "padsPx", "越界的每一个键都列出来");
const runBadCard = await inpaintPost(INPAINT_RUN_ROUTE_PATH, { workflow: "h3-inpaint", image: srcPng, mask: postMask.body.path, cardRun: "a;b" });
eq(runBadCard.status, 400, "负控：cardRun 形状不对 ⇒ 400（它会经 SSE 流回浏览器，脏值就是注入面）");
const runBadCount = await inpaintPost(INPAINT_RUN_ROUTE_PATH, { workflow: "h3-inpaint", image: srcPng, mask: postMask.body.path, count: 9 });
eq(runBadCount.status, 400, "负控：count 超上限 ⇒ 400");
has(runBadCount.body.error, "1~4", "count 的 400 给出允许范围");
const runNoLanding = await inpaintPost(INPAINT_RUN_ROUTE_PATH, { workflow: "route-nolanding", image: srcPng, mask: postMask.body.path });
eq(runNoLanding.status, 422, "负控：没有蒙版落点的条目提交 ⇒ 422（不是静默跑一条不重绘的图）");
has(runNoLanding.body.error, "静默不重绘", "422 的文案说清插件为什么拒绝提交");
const runUnknown = await inpaintPost(INPAINT_RUN_ROUTE_PATH, { workflow: "no-such", image: srcPng, mask: postMask.body.path });
eq(runUnknown.status, 404, "负控：run 的条目查无此名 ⇒ 404");
const runSessionBad = await inpaintPost(INPAINT_RUN_ROUTE_PATH, { workflow: "h3-inpaint", image: srcPng, mask: postMask.body.path, sessionId: "../etc" });
eq(runSessionBad.status, 400, "负控：sessionId 形状不对 ⇒ 400（会话目录那一串安全字符）");
const zeroDir = mkTemp("dsh-096-inpaint-zero-");
const zeroStore = createWorkflowStore(zeroDir, { log: quietLog });
zeroStore.save({ name: "zero", kind: "inpaint", graph: clone(madeGraph), bindings: [made.stamp.binding], defaults: {}, inpaintMask: made.stamp });
const zeroRoutes = [];
registerInpaintRoutes({ effect: (fn) => { fn(); } }, hostLikeWebServer(zeroRoutes), {
	wfStore: zeroStore,
	log: quietLog,
	runInpaint: async () => ({ files: [], failures: ["ComfyUI 断开了"], attempts: 1 }),
});
const zeroRes = await (() => {
	const res = fakeRes();
	const handler = zeroRoutes.find((r) => r.path === INPAINT_RUN_ROUTE_PATH).handler;
	// 0.9.7 ⑬：跑这一发的夹具必须带非空 prompt（不带现在先被 400 拦下，就测不到 502 了）。
	return handler(bodyReq("POST", { workflow: "zero", image: srcPng, mask: postMask.body.path, prompt: "去掉那块蓝色区域" }), res).then(() => ({ status: res.statusCode, body: res.text === "" ? null : JSON.parse(res.text) }));
})();
eq(zeroRes.status, 502, "负控：跑完零产物 ⇒ 502（与扩图同一档）");
has(zeroRes.body.error, "蒙版落到 #2.masks", "502 里也点名蒙版落点（失败时用户仍然知道接上了没有）");
const errStore = createWorkflowStore(mkTemp("dsh-096-inpaint-err-"), { log: quietLog });
errStore.save({ name: "boom", kind: "inpaint", graph: clone(madeGraph), bindings: [], defaults: {}, inpaintMask: made.stamp });
const errRoutes = [];
registerInpaintRoutes({ effect: (fn) => { fn(); } }, hostLikeWebServer(errRoutes), { wfStore: errStore, log: quietLog, runInpaint: async () => { throw new Error("运行层炸了"); } });
const errRes = await (() => {
	const res = fakeRes();
	const handler = errRoutes.find((r) => r.path === INPAINT_RUN_ROUTE_PATH).handler;
	return handler(bodyReq("POST", { workflow: "boom", image: srcPng, mask: postMask.body.path, prompt: "去掉那块蓝色区域" }), res).then(() => ({ status: res.statusCode, body: res.text === "" ? null : JSON.parse(res.text) }));
})();
eq(errRes.status, 500, "负控：运行层抛错 ⇒ 500（不是 200 带个空 files）");
has(errRes.body.error, "运行层炸了", "500 把运行层的原话交出来");
const lockStore = createWorkflowStore(mkTemp("dsh-096-inpaint-lock-"), { log: quietLog });
lockStore.save({ name: "lock", kind: "inpaint", graph: clone(madeGraph), bindings: [], defaults: {}, inpaintMask: made.stamp });
const lockRoutes = [];
let releaseLock = null;
registerInpaintRoutes({ effect: (fn) => { fn(); } }, hostLikeWebServer(lockRoutes), {
	wfStore: lockStore,
	log: quietLog,
	runInpaint: () => new Promise((resolve) => { releaseLock = () => resolve({ files: [{ path: "a.png" }], attempts: 1, failures: [] }); }),
});
const lockHandler = lockRoutes.find((r) => r.path === INPAINT_RUN_ROUTE_PATH).handler;
const firstReq = { status: null };
const firstP = (() => {
	const res = fakeRes();
	// 0.9.7 ⑬：两发都带 prompt，测的才是【并发 409】而不是「空 prompt 先被 400」。
	return lockHandler(bodyReq("POST", { workflow: "lock", image: srcPng, mask: postMask.body.path, prompt: "去掉那块蓝色区域", sessionId: "sess-lock" }), res).then(() => { firstReq.status = res.statusCode; });
})();
await new Promise((r) => setTimeout(r, 20));
const lockRes = await (() => {
	const res = fakeRes();
	return lockHandler(bodyReq("POST", { workflow: "lock", image: srcPng, mask: postMask.body.path, prompt: "去掉那块蓝色区域", sessionId: "sess-lock" }), res).then(() => ({ status: res.statusCode, body: res.text === "" ? null : JSON.parse(res.text) }));
})();
eq(lockRes.status, 409, "负控：同一会话同一条局部重绘已经在跑 ⇒ 409");
releaseLock();
await firstP;
eq(firstReq.status, 200, "第一次照常 200（409 只拦并发那一次）");

console.log("--- 11. 提交体白名单（INPAINT_RUN_FIELDS）单元 ---");
eqJson([...INPAINT_RUN_FIELDS].slice(3, 11), ["image", "image2", "image3", "image4", "image5", "image6", "image7", "image8"], "白名单里 image2..image8 是客户端会发的键（elite-client 对接口径 #1）");
/* 0.9.11 复测⑦（docs/0.9.x-backlog.md:51-52）—— 旧→新逐条披露：
   旧钉把 "denoise" 与 mode/padsPx/ratios/scale/snap/keepKit/mask_name 一起列进【不含】名单，
   那句括注写的是「局部重绘没有外补几何、也没有 steps/cfg/denoise 旋钮」。用户真机复测要的正是卡片上的
   降噪滑杆（0~1、步进 0.01、默认取该工作流导入值），队长 m00652 裁定 1 选「端到端做」⇒ denoise 从这份
   名单里【移出】，另钉一条正向断言（下面那组）；其余外补几何键一条不动（局部重绘仍不算几何，
   recon §3.8「两套内核不互相打洞」那条边界没改）。steps/cfg 照旧不在名单里：卡片没有这两枚旋钮，
   工具 comfy_inpaint 的参数表里也没有（描述里那句 "no steps/cfg/denoise/debug knobs" 本轮【不改】——
   它说的是【工具】没有 denoise 参数，这一点仍然成立；denoise 只走卡片这一条路）。 */
for (const key of ["mode", "padsPx", "ratios", "scale", "snap", "keepKit", "mask_name", "steps", "cfg"]) {
	ok(!INPAINT_RUN_FIELDS.includes(key), `白名单不含 ${key}（局部重绘没有外补几何，卡片也没有 steps/cfg 旋钮）`);
}
ok(INPAINT_RUN_FIELDS.includes("denoise"), "0.9.11 复测⑦：denoise 进了提交体白名单（卡片滑杆那一枚；形状校验见下面那组）");
eq(INPAINT_DENOISE_RANGE.join(","), "0,1", "0.9.11 复测⑦：滑杆范围 0~1 是导出常量（卡片与服务端校验共用一份，不各写一遍）");
eq(INPAINT_DENOISE_STEP, 0.01, "0.9.11 复测⑦：滑杆步进 0.01 是导出常量（用户口径逐字）");
eq(validateInpaintRunBody({ image: "a.png", mask: "m.png", prompt: "p", denoise: 1.4 }).error.includes("denoise"), true, "0.9.11 复测⑦：降噪越界 ⇒ 400 点名 denoise");
ok(validateInpaintRunBody({ image: "a.png", mask: "m.png", prompt: "p", denoise: 1.4 }).error.includes("0~1"), "0.9.11 复测⑦：那句 400 说清范围 0~1（不静默夹取）");
eq(validateInpaintRunBody({ image: "a.png", mask: "m.png", prompt: "p", denoise: "abc" }).error.includes("denoise"), true, "0.9.11 复测⑦：不是数字 ⇒ 同样点名（不收 NaN）");
eq(validateInpaintRunBody({ image: "a.png", mask: "m.png", prompt: "p", denoise: -0.5 }).error.includes("denoise"), true, "0.9.11 复测⑦：负数也拒（滑杆画不出负值）");
eq(validateInpaintRunBody({ image: "a.png", mask: "m.png", prompt: "p", denoise: 0 }).error, null, "0.9.11 复测⑦：边界 0 放行（完全不降噪是合法值）");
eq(validateInpaintRunBody({ image: "a.png", mask: "m.png", prompt: "p", denoise: 1 }).error, null, "0.9.11 复测⑦：边界 1 放行");
eq(validateInpaintRunBody({ image: "a.png", mask: "m.png", prompt: "p", denoise: 0.35 }).error, null, "0.9.11 复测⑦：范围内的小数放行");
eq(validateInpaintRunBody({ image: "a.png", mask: "m.png", prompt: "p", denoise: "" }).error, null, "0.9.11 复测⑦：空串算「没带这一键」⇒ 放行，运行层按这条工作流自己那份跑");
ok(inpaintDenoiseUnboundRejection({ entryName: "h3-inpaint", where: "卡片预检" }).includes("没有把降噪"), "0.9.11 复测⑦：「条目没绑却发了 denoise」那一关有唯一文案口径（点名条目名与拦在哪层）");
ok(inpaintDenoiseUnboundRejection({ entryName: "h3-inpaint" }).includes("重新绑定"), "0.9.11 复测⑦：那句拒话说给出路（面板重绑/重存，或去掉这一键）");
eq(validateInpaintRunBody([]).error, "请求体必须是 JSON 对象", "体不是对象 ⇒ 中文 400");
eq(validateInpaintRunBody({ image: "", mask: "m.png" }).error.includes("空串"), true, "image 空串被拒（绝对路径或已上传 image_name，不是空串）");
eq(validateInpaintRunBody({ image: "a.png", mask: " " }).error.includes("缺少 mask"), true, "mask 只有空格也算缺");
eq(validateInpaintRunBody({ image: "a.png", mask: "m.png", strict: "yes" }).error.includes("strict"), true, "strict 只收 true/false");
eq(validateInpaintRunBody({ image: "a.png", mask: "m.png", mp: "abc" }).error.includes("mp"), true, "mp 必须是数字（收不收由条目有没有绑尺寸节点在运行层判，这里只管形状）");
eq(validateInpaintRunBody({ image: "a.png", mask: "m.png", image2: 42 }).error.includes("image2 必须是字符串"), true, "参考槽的类型也管");
eq(validateInpaintRunBody({ image: "a.png", mask: "m.png", workflow: "" }).error, null, "workflow 空串 = 省略（面板没点名）");
eq(inpaintRunParams({ image: " a.png ", mask: " m.png ", prompt: "", negative: undefined, seed: 7, image4: " ", image5: "x.png" }).image_path, "a.png", "params 两侧空格剪掉、空串一概不进 params");
eq(inpaintRunParams({ image: "a.png", mask: "m.png", prompt: "", negative: undefined, seed: 7, image4: " ", image5: "x.png" }).prompt, undefined, "空 prompt 不进 params（不会把空串喂给模型）");
eq(inpaintRunParams({ image: "a.png", mask: "m.png", cardRun: "abcdef12" }).cardRun, undefined, "cardRun 永不当模型参数（只进作业归属）");
/* 0.9.7 反馈轮⑤（真机：一次提交在 ComfyUI 控制台看到不止一次 /prompt）：卡片这一路的 params 里 count
   只有用户明说张数才会出现（客户端 inpaintRunBodyOf 只在 draft.count 有值时转发，面板 editCount 根本不进 body）；
   不带 count ⇒ 抽图梯子落到 INPAINT_DRAW_COUNT=1 ⇒ 提交一次 = /prompt 一次。面板「编辑重抽次数」拧到哪一档都不再喂局部重绘。 */
eq(inpaintRunParams({ image: "a.png", mask: "m.png", prompt: "去掉红块" }).count, undefined, "⑤ 卡片默认不带 count（面板 editCount 不进 run body）");
eq(inpaintRunParams({ image: "a.png", mask: "m.png", prompt: "p", count: 3 }).count, 3, "⑤ 用户明说张数时 count 原样转发（显式优先）");
eq(
	resolveDrawCount({ editCount: 9, imageCount: 5, outpaintCount: 4 }, "inpaint", inpaintRunParams({ image: "a.png", mask: "m.png", prompt: "p" }).count, null),
	1,
	"⑤ 卡片 body → 路由 params → 抽图梯子 = 1：一次提交只发一次 /prompt（editCount 拧到 9 也一样）",
);
eq(
	resolveDrawCount({ editCount: 9 }, "inpaint", inpaintRunParams({ image: "a.png", mask: "m.png", prompt: "p", count: 3 }).count, null),
	3,
	"⑤ 用户显式要 3 张时仍按 3 抽（这是唯一能多发的入口）",
);

console.log("--- 12. 载荷形状（卡片/预览/回执共用同一份谓辞） ---");
const payload = inpaintBoardPayload({ graph: madeGraph, entryName: "h3-inpaint", bindings: [made.stamp.binding], source: { name: "p.png", width: 8, height: 4 }, mask: { path: "m.png", width: 8, height: 4, bytes: 12, savedAt: "2026-01-01T00:00:00.000Z" }, landing: inpaintLandingReport({ inpaintMask: made.stamp }, madeGraph, [made.stamp.binding]), promptDefault: "默认句子", effectiveCount: 3 });
eq(payload.landing.detected, true, "载荷落点 detected");
eq(payload.landing.source, "binding", "stamp 优先 ⇒ 四处读数都报 binding（目录/comfy_inspect/卡片/提交同源）");
eq(payload.mask.sizeMatch, true, "载荷 mask.sizeMatch:true");
eq(payload.mask.missing, false, "有蒙版 ⇒ missing:false");
eq(payload.promptDefault, "默认句子", "promptDefault 原样交给卡片预填");
eq(payload.effectiveCount, 3, "effectiveCount 由面板的抽图梯子给（插件不自己算）");
has(payload.countMeaning, "不是把蒙版区域重绘几遍", "countMeaning 说清 count 不是「重绘几遍」（局部重绘最容易误解的一格）");
has(payload.guide, "白=要重绘", "guide 里写极性（黑底白笔、白=要重绘）");
const previewPayload = inpaintPreviewPayload({ graph: H3, entryName: "x", bindings: [], source: { width: 8, height: 4 }, mask: { path: "m.png", width: 9, height: 4 } });
eq(previewPayload.preview, true, "inpaintPreviewPayload 带 preview:true（工具 preview 早退的那一份）");
/* H3 样例本来就有一条作者接好的蒙版边 ⇒ 用它测「没落点」永远测不出东西（detected 必然 true）。
   「没有落点」这一档要用一张图上根本没有蒙版消费者的图（qwen 四槽编辑图）来测。 */
const previewNoLanding = inpaintPreviewPayload({ graph: QWEN4, entryName: "x", bindings: [], source: { width: 8, height: 4 }, mask: { path: "m.png", width: 8, height: 4 } });
eq(previewNoLanding.landing.detected, false, "预览里没落点也如实报 detected:false（换一张没有蒙版消费者的图来测这一档）");
has(previewNoLanding.notes.join("|"), "没有任何吃蒙版的节点", "没有落点时预览就把话说死：这条图注入不进去");
has(previewNoLanding.landing.notes.join("|"), "没有任何吃蒙版的节点", "落点自己的 notes 也带上同一句话（卡片读 landing.notes）");
eq(previewPayload.mask.sizeMatch, false, "预览里蒙版与原图不同尺寸 ⇒ sizeMatch:false");
has(previewPayload.notes.join("|"), "不替你缩放", "不同尺寸的后果与「按原图尺寸重画」写进 notes（recon §3.3）");
/* T8 F1（修复轮 2）：带 strict 的预览/卡片只能写【将来时】。预览这一路根本不提交，
   所以「这次带 strict:true ⇒ 已经拒绝提交」那句话在完成时态下是假陈述（vet-review 点名的就是它）；
   完成时态现在只有真拦下提交的那两个调用点才可能出现（lib/runtime.js 步骤与 POST run 预检）。 */
const previewStrict = inpaintPreviewPayload({ graph: H3, entryName: "x", bindings: [], source: { width: 8, height: 4 }, mask: { path: "m.png", width: 9, height: 4 }, strict: true });
eq(previewStrict.mask.sizeMatch, false, "带 strict 的预览里 sizeMatch 判定不变（strict 改的是语气与后果，不是判定）");
has(previewStrict.notes.join("|"), "真要提交的时候会被拒", "带 strict 的预览写将来时：真要提交会被拒（并说明预览本身不提交）");
ok(previewStrict.notes.some((note) => note.includes("已经拒绝提交")) === false, "负控：预览里不出现「已经拒绝提交」这种完成时（预览没提交，这句话不能凭空出现）");
const boardStrictNoMaskPayload = inpaintBoardPayload({ graph: madeGraph, entryName: "h3-inpaint", bindings: [made.stamp.binding], source: { name: "p.png", width: 8, height: 4 }, mask: null, landing: inpaintLandingReport({ inpaintMask: made.stamp }, madeGraph, [made.stamp.binding]), strict: true });
ok(boardStrictNoMaskPayload.notes.some((note) => note.includes("会被拒") && note.includes("已经拒绝提交")) === false, "负控：没有蒙版时也不会冒出 strict 的拒稿语气（连尺寸都谈不到）");
/* T8 F1（修复轮 2）另一半：载荷必须把「strict 这一关这次到底生没生效」如实报出来 ——
   与回执里 mp/width/height「没有写进去」那条同族：用户提了开关，就得看得到结果。 */
eq(previewStrict.mask.strictRequested, true, "载荷如实报 strictRequested（这次带了 strict）");
eq(previewStrict.mask.strictSizeGate, "would-refuse", "尺寸不一致 + strict ⇒ 载荷标 would-refuse（提交那一步会被拦）");
const previewStrictMatch = inpaintPreviewPayload({ graph: H3, entryName: "x", bindings: [], source: { width: 8, height: 4 }, mask: { path: "m.png", width: 8, height: 4 }, strict: true });
eq(previewStrictMatch.mask.strictSizeGate, "match", "尺寸一致 ⇒ 载荷标 match：这一关不会拦");
ok(previewStrictMatch.notes.some((note) => note.includes("会被拒")) === false, "负控：尺寸一致时不出现 strict 的拒稿语气");
const previewStrictBlind = inpaintPreviewPayload({ graph: H3, entryName: "x", bindings: [], source: { width: 8, height: 4 }, mask: { path: "uploaded-mask.png" }, strict: true });
eq(previewStrictBlind.mask.sizeMatch, null, "蒙版尺寸量不出来 ⇒ sizeMatch 是 null（不当结论，更不当成不一致）");
eq(previewStrictBlind.mask.strictSizeGate, "not-measurable", "量不出来 ⇒ 载荷标 not-measurable：这一关没核对成，也不会拦");
has(previewStrictBlind.notes.join("|"), "没有核对成", "量不出来时把 strict 那一关的实情写进 notes（不能默默放过）");
eq(inpaintPreviewPayload({ graph: H3, entryName: "x", bindings: [], source: { width: 8, height: 4 }, mask: { path: "m.png", width: 9, height: 4 } }).mask.strictRequested, false, "没带 strict ⇒ strictRequested false（负控：不能把别人的开关报成自己的）");
/* 0.9.11 复测⑦：载荷里那把 additive 的 `denoise` 是卡片滑杆的唯一数据来源（客户端不再自己翻 bindings）。
   旧键一条不删（notes / mask / limits / promptDiscipline 照旧），这一组钉的是「新键挂上了、形状对、来源对」。 */
const denoiseBoard = inpaintBoardPayload({ graph: H3, entryName: "x", bindings: autoBind(H3, "inpaint"), source: { width: 8, height: 4 }, mask: { path: "m.png", width: 8, height: 4 }, entryDefaults: { denoise: 0.4 } });
eq(Object.hasOwn(denoiseBoard, "denoise"), true, "0.9.11 复测⑦：卡片载荷里有 denoise 这一把（additive，不删旧键）");
eq(denoiseBoard.denoise.bound, true, "0.9.11 复测⑦：载荷那把的 bound 与 autoBind 结果一致（同一枚判据，不各算一遍）");
eq(denoiseBoard.denoise.value, 0.4, "0.9.11 复测⑦：载荷按条目 defaults 预填（面板上那条默认值优先）");
ok(Array.isArray(denoiseBoard.notes) && Array.isArray(denoiseBoard.promptDiscipline) && denoiseBoard.limits !== undefined, "负控：旧键一条没动（notes / promptDiscipline / limits 都还在）");
has(previewNoLanding.notes.join("|"), "没有蒙版落点", "预览也说清提交会被拒，而不是静默跑（这一句只在真的没有落点时出现）");
ok(previewPayload.notes.some((note) => note.includes("没有蒙版落点")) === false, "负控：图上有落点时不会冒出「没有蒙版落点」那句（H3 样例有作者那条边）");
const runPayload = inpaintRunPayload({ files: [{ path: "a.png" }], attempts: 1, prompt: "p" }, { runId: "r1", sessionId: "s", workflowName: "h3-inpaint", cardRun: "c1", mask: { path: "m.png", uploadedName: "u.png", width: 8, height: 4 }, landing, count: 1 });
eq(runPayload.ok, true, "回执 ok 由 files 决定");
eq(runPayload.tool, "comfy_inpaint", "回执 tool=comfy_inpaint（与 KIND_TOOL_NAME 派生的那张表一致）");
eq(runPayload.grayClause, null, "grayClause:null：局部重绘不追加外补那句灰句（§3.8 不越界）");
eq(runPayload.mask.node, INPAINT_MASK_PH, "回执 mask.node 说清蒙版名写进哪个占位符");
eqJson(runPayload.mask.landing, { node: "2", input: "masks" }, "回执 mask.landing 点名蒙版真正进图的哪条边");

console.log("--- 13. 运行期 inpaint-mask 那一步（上传/复用/守卫） ---");
const maskStep = RUN_PREPARE_STEPS.find((step) => step.id === "inpaint-mask");
ok(maskStep !== undefined, "RUN_PREPARE_STEPS 里有 inpaint-mask 那一步");
eq(maskStep.applies({ kind: "inpaint" }), true, "applies：kind=inpaint 才跑");
for (const kind of ["edit", "outpaint", "image", "video", "tts"]) {
	eq(maskStep.applies({ kind }), false, `applies：kind=${kind} 不跑这一步（别的分类不会被蒙版步骤改动）`);
}
const maskPng = join(storeDir2, "mask-step.png");
writeFileSync(maskPng, makePng(8, 4, (x) => (x >= 4 ? 255 : 0)));
/* state.entry 就是 store 里那条记录（runtime 传的是 entry 本体），所以这里也要带上 inpaintMask：
   运行期的 hostLanding（「插件当初改的是哪条边」）读的就是记录里那份元数据。 */
const stepState = { kind: "inpaint", graph: clone(madeGraph), entry: { name: "h3-inpaint", bindings: [made.stamp.binding], inpaintMask: made.stamp }, params: { mask_path: maskPng, image_path: srcPng }, baseParams: {}, baseUrl: comfyBase, exec: {} };
const stepRun = await maskStep.run(stepState);
eq(stepRun, undefined, "这一步自己不算返回什么（写的是 state）");
eq(stepState.baseParams.mask_name, "dsh_mask_up.png", "本地蒙版上传后把 ComfyUI 交回的名字写进 baseParams.mask_name（LoadImageMask 读的就是这个名字）");
ok(uploads.length >= 1, "假 ComfyUI 的 /upload/image 真被调过（蒙版字节走通用上传，插件不另开一条上传路）");
eq(stepState.inpaint.mask.channel, "red", "state.inpaint.mask.channel=red（回执与 result.inpaintMask 同源）");
eq(stepState.inpaint.mask.width, 8, "state.inpaint.mask.width 从蒙版文件头读出来");
eq(stepState.inpaint.landing.detected, true, "state.inpaint.landing 带落点（result.inpaintLanding 的来源）");
// 落点有两口径，运行时两个都给：规则 1 认的是「蒙版自己落在哪个节点」（绑定的口径 ⇒ 注入条目就是注入节点本身），
// 而插件**改写的是哪条边**记在条目元数据里（#2.masks）——只报前者的话回执会读出一句用户看不懂的话。
eq(stepState.inpaint.landing.source, "binding", "运行期落点来源 binding（条目已注入 ⇒ 与目录/卡片同一份谓辞）");
eq(stepState.inpaint.landing.node, INPAINT_MASK_NODE_ID, "规则 1 口径：绑定落在注入节点自己身上（#dsh_inpaint_mask.image）");
eqJson(stepState.inpaint.landing.hostLanding, { node: "2", input: "masks" }, "hostLanding 给出「插件当初改的是哪条边」⇒ 提交前就知道蒙版真正进图的位置");
eq(stepState.inpaint.mask.reused, false, "这次是上传（不是复用已上传的名字）");
eq(stepState.inpaint.notes.filter((note) => note.includes("蒙版是")).length, 0, "蒙版与原图同为 8×4 ⇒ 不该冒尺寸不符的 note");
const reusedState = { kind: "inpaint", graph: clone(madeGraph), entry: { bindings: [made.stamp.binding] }, params: { mask_path: "already-on-comfyui.png", image_path: srcPng }, baseParams: {}, baseUrl: comfyBase, exec: {} };
await maskStep.run(reusedState);
eq(reusedState.baseParams.mask_name, "already-on-comfyui.png", "蒙版给的是面板已上传的 image_name ⇒ 按名字复用（与外补蒙版同一份判据）");
const uploadDelta = uploads.length;
const mismatchState = { kind: "inpaint", graph: clone(madeGraph), entry: { bindings: [made.stamp.binding] }, params: { mask_path: join(storeDir2, "mask-bad.png"), image_path: srcPng }, baseParams: {}, baseUrl: comfyBase, exec: {} };
writeFileSync(join(storeDir2, "mask-bad.png"), makePng(6, 3, () => 255));
await maskStep.run(mismatchState);
ok(mismatchState.inpaint.notes.some((note) => note.includes("蒙版是 6×3、原图是 8×4")), "尺寸不一致的 note 把两个数都写出来（插件不替你缩放）");
/* T8 F1（修复轮 2）的主现场：工具路（comfy_inpaint → runComfyUI）不经过 POST /comfyui/inpaint/run，
   所以硬拒必须挂在这一步里 —— vet-review 的实测口径是「两条路都硬拒，且 /prompt 与 /upload/image 计数都是 0」，
   因此这一步的拒排在【上传蒙版之前】。这里用同一个假 ComfyUI 的上传计数当证据。 */
const strictUploadsBefore = uploads.length;
const strictStepState = { kind: "inpaint", graph: clone(madeGraph), entry: { name: "h3-inpaint", bindings: [made.stamp.binding] }, params: { mask_path: join(storeDir2, "mask-bad.png"), image_path: srcPng, strict: true }, baseParams: {}, baseUrl: comfyBase, exec: {} };
await failsWith(async () => maskStep.run(strictStepState), ["已经拒绝提交", "6×3", "8×4", "重画"], "正控（工具路 / runtime 步骤）：strict:true + 尺寸不一致 ⇒ 抛，且文案带两个尺寸与可执行指引");
eq(uploads.length, strictUploadsBefore, "正控：这次拦下时假 ComfyUI 的 /upload/image 计数没有增加（拒在上传之前，蒙版字节一次都没交出去）");
eq(strictStepState.baseParams.mask_name ?? null, null, "正控：拦下时连 baseParams.mask_name 都没写（这条提交根本没走到能填占位符的那一步）");
const softStepState = { kind: "inpaint", graph: clone(madeGraph), entry: { name: "h3-inpaint", bindings: [made.stamp.binding] }, params: { mask_path: join(storeDir2, "mask-bad.png"), image_path: srcPng, strict: false }, baseParams: {}, baseUrl: comfyBase, exec: {} };
await maskStep.run(softStepState);
eq(uploads.length, strictUploadsBefore + 1, "正控：同一对尺寸改成 strict:false ⇒ 照常上传并提交（软路仍然是默认）");
ok(softStepState.inpaint.notes.some((note) => note.includes("蒙版是 6×3、原图是 8×4") && note.includes("已经拒绝提交")) === false, "负控：strict:false 的 note 不提「已经拒绝提交」（那句话只有在真拦下时才准出现）");
const strictMatchState = { kind: "inpaint", graph: clone(madeGraph), entry: { name: "h3-inpaint", bindings: [made.stamp.binding] }, params: { mask_path: maskPng, image_path: srcPng, strict: true }, baseParams: {}, baseUrl: comfyBase, exec: {} };
await maskStep.run(strictMatchState);
eq(strictMatchState.baseParams.mask_name, "dsh_mask_up.png", "正控：strict:true 但尺寸相等（同为 8×4）⇒ 照常提交（硬拒不能新增误拒）");
ok(strictMatchState.inpaint.notes.some((note) => note.includes("没有核对成")) === false, "负控：尺寸核对成了就不冒出「没有核对成」那句");
const strictUnmeasurableState = { kind: "inpaint", graph: clone(madeGraph), entry: { name: "h3-inpaint", bindings: [made.stamp.binding] }, params: { mask_path: "already-on-comfyui.png", image_path: srcPng, strict: true }, baseParams: {}, baseUrl: comfyBase, exec: {} };
await maskStep.run(strictUnmeasurableState);
eq(strictUnmeasurableState.baseParams.mask_name, "already-on-comfyui.png", "正控：蒙版交的是面板已上传的 image_name（本地没有文件 ⇒ 读不出尺寸）⇒ strict 也不拒：读不出尺寸不等于不一致");
eq(strictUnmeasurableState.inpaint.notes.filter((note) => note.includes("蒙版是")).length, 0, "…也不拿猜出来的尺寸去写不一致的 note");
has(strictUnmeasurableState.inpaint.notes.join("|"), "没有核对成", "提了 strict 但这一关没核对成 ⇒ 回执里必须说清（与 mp/width/height「没有写进去」同族，不能默默放过）");
const strictNoSourceState = { kind: "inpaint", graph: clone(madeGraph), entry: { name: "h3-inpaint", bindings: [made.stamp.binding] }, params: { mask_path: maskPng, strict: true }, baseParams: {}, baseUrl: comfyBase, exec: {} };
await maskStep.run(strictNoSourceState);
eq(strictNoSourceState.baseParams.mask_name, "dsh_mask_up.png", "正控：这条提交没交原图路径（原图尺寸无从量）⇒ strict 同样不拒，只留 note");
has(readSrc("lib/runtime.js"), "state.params?.strict === true && sizeAudit.sizeMatch === false", "runtime 步骤真的读了 strict（此前这一步只 push note，strict 是死参数）");
has(readSrc("lib/runtime.js"), "inpaintStrictSizeRejection(", "runtime 与路由调同一个内核函数（文案与判据只有一份）");
has(readSrc("lib/routes/inpaint.js"), "inpaintStrictSizeRejection(", "卡片路也调那份内核（POST run 排在占用会话槽之前）");
ok(readSrc("lib/inpaint.js").includes("refused = false") === true, "maskSizeAudit 的形参改成 refused：只有真拦下提交的调用点准传 true（strict 不再被拿去拼完成时文案）");
ok(/maskSizeAudit\(\{[^}]*refused:\s*true/.test(readSrc("lib/inpaint.js").replace(/\n\s*/g, " ")), "正控：refused:true 有真实调用点（就是 inpaintStrictSizeRejection 里那一次），不是又一个死参数");
ok(/maskSizeAudit\([^)]*strict/.test(readSrc("lib/routes/inpaint.js").replace(/\n\s*/g, " ")) === false, "负控：卡片路的 maskSizeAudit 调用不再把 strict 传进核对函数（完成时文案的来源就此断掉）");
await failsWith(async () => maskStep.run({ kind: "inpaint", graph: clone(madeGraph), entry: { bindings: [made.stamp.binding] }, params: {}, baseParams: {}, baseUrl: comfyBase, exec: {} }), ["缺少 mask"], "负控：没有 mask ⇒ 抛（不做原 alpha 链回接，Captain 裁定 #1）");
// H3 样例有作者那条 alpha 边 ⇒ 拿它当「没有落点」的负控是假负控（落点必然认得出）。
// 真正没有落点的现场是一张图上根本没有吃蒙版的节点（qwen 四槽编辑图）+ 没有注入节点。
await failsWith(async () => maskStep.run({ kind: "inpaint", graph: clone(QWEN4), entry: { bindings: [] }, params: { mask_path: maskPng }, baseParams: {}, baseUrl: comfyBase, exec: {} }), ["没有蒙版落点"], "负控：图上没有落点也没有注入节点 ⇒ 抛（不会把蒙版喂给一个不存在的输入）");
await failsWith(async () => maskStep.run({ kind: "inpaint", graph: { ...clone(madeGraph), [INPAINT_MASK_NODE_ID]: { class_type: "Custom", inputs: {} } }, entry: { bindings: [] }, params: { mask_path: maskPng }, baseParams: {}, baseUrl: comfyBase, exec: {} }), ["落点被占了"], "负控：注入位被别的类占着 ⇒ 抛并点名 class_type（提交期 node_errors 好过静默错）");
await failsWith(async () => maskStep.run({ kind: "inpaint", graph: clone(madeGraph), entry: { bindings: [made.stamp.binding] }, params: { mask_path: join(storeDir2, "no-such-mask.png") }, baseParams: {}, baseUrl: comfyBase, exec: {} }), [], "负控：蒙版文件不在盘上 ⇒ 这一步不会静默把蒙版丢掉（要么落地要么抛）");
await failsWith(async () => maskStep.run({ kind: "inpaint", graph: clone(madeGraph), entry: { bindings: [made.stamp.binding] }, params: { mask_path: join(storeDir2, "no-such-mask.png"), image_path: srcPng }, baseParams: {}, baseUrl: comfyBase, exec: {} }), ["no-such-mask"], "蒙版不在盘上时抛错里带着那个文件名（用户能看出是哪一个文件不对）");
const autoLandingState = { kind: "inpaint", graph: clone(H3), entry: { bindings: [{ node: "2", input: "masks", ph: INPAINT_MASK_PH }] }, params: { mask_path: maskPng }, baseParams: {}, baseUrl: comfyBase, exec: {} };
await maskStep.run(autoLandingState);
eq(autoLandingState.baseParams.mask_name, "dsh_mask_up.png", "正控：作者自己绑了 ph=mask_name（没走插件注入）也照样能落地 —— 落点识别不偏心插件那条路");

console.log("--- 14. 多图参考槽（Captain 裁定 #3）：门开了，别的 kind 不开 ---");
const h3Slots = multiImageEntryFields(madeGraph, "inpaint");
eq(h3Slots.multiImageInput, true, "inpaint 条目认多图输入（H3 样例的条件节点有 images.image_N）");
eq(h3Slots.imageSlotMax, 8, "上限 8 与图像编辑同一份（image2..image8 就是这些槽）");
/* madeGraph 在 §7 被 store.save 传进去过：kind=inpaint 现在也走保存期 renumber（裁定 #3），
   所以那次保存已经把 madeGraph 里的 image_0 改成 image_1 了。renumber 本体的断言必须从**原始样例**出发，
   否则测的是「已经改过的图再改一次」（必然 changed:false），门有没有开都测不出来。 */
const rebindTarget = clone(H3);
const rebind = rebindMultiImageInputs(rebindTarget, "inpaint");
eq(rebind.changed, true, "保存期 renumber：样例里作者写的 images.image_0 按 MiniMax 家族的 1-based 口径改成 image_1");
eqJson(rebindTarget["10"].inputs["images.image_1"], ["8", 0], "renumber 换的是槽名不是接线：主图那条边还挂在 #10 上");
eq(rebindTarget["10"].inputs["images.image_0"], undefined, "image_0 这个槽名没了：MiniMaxH3ImageConditioning 的 autogrow 从 image_1 起，image_0 会被 ComfyUI 静默丢掉（真机核对归 T9）");
has(readSrc("lib/workflows.js"), "image_0 is not a legal name", "取证在注释里：nodes_minimax_h3.py:758-759 的 autogrow 模板从 image_1 起（tooltip「image_1 is the picture to edit」）—— 样例里的 image_0 不是这个类的合法槽名");
const rebindTwice = rebindMultiImageInputs(rebindTarget, "inpaint");
eq(rebindTwice.changed, false, "幂等：再 renumber 一次什么都不改（同 edit 家族那条已审过的路，不新造一套）");
const rebindEdit = rebindMultiImageInputs(clone(H3), "edit");
eq(rebindEdit.changed, true, "同一条 renumber 路在 edit 分类下同样生效（inpaint 复用，不是复制了一份逻辑）");
const slotApplied = applyMultiImageSlots(clone(madeGraph), { image_name: "main.png", image_name2: "ref-a.png", image_name3: "ref-b.png" }, []);
eq(slotApplied.applied, true, "运行期通用多图槽这一步对 inpaint 图生效（applyMultiImageSlots 内部按 edit 家族同一份谓辞）");
eq(slotApplied.count, 3, "三张图都接上了（主图 + 两张参考）");
const slotOver = (() => {
	try {
		applyMultiImageSlots(clone(madeGraph), Object.fromEntries(IMAGE_SLOT_PH.map((name, i) => [name, `p${i}.png`])), []);
		return null;
	} catch (error) {
		return error;
	}
})();
ok(slotOver === null || slotOver.code === "MULTI_IMAGE_OVERFLOW", "多图超出上限时抛的是带 code 的错（与图像编辑同一档，不新造一套）");

console.log("--- 15. R19 与抽图梯子：inpaint 的 mask_name 绑定只认 LoadImageMask ---");
const boundAuto = autoBind(madeGraph, "inpaint");
const maskBind = boundAuto.find((row) => row.ph === INPAINT_MASK_PH);
ok(maskBind !== undefined, "R19：注入的 LoadImageMask.image 被 autoBind 认成 mask_name 旋钮（面板/analyze 看得见）");
eq(maskBind.node, INPAINT_MASK_NODE_ID, "绑定落在注入节点上");
eq(boundAuto.filter((row) => row.ph === INPAINT_MASK_PH).length, 1, "mask_name 只绑一次（不会给每条 LoadImageMask 都绑一遍）");
const editAuto = autoBind(madeGraph, "edit");
eq(editAuto.some((row) => row.ph === INPAINT_MASK_PH), false, "负控：edit 分类不会被 R19 塞进 mask_name（别的 kind 的行为逐字节不变）");
const h3Auto = autoBind(H3, "inpaint");
eq(h3Auto.some((row) => row.ph === "prompt" && row.node === "10"), true, "R20 在 inpaint 分类下也生效：样例 #10 自带的字面 prompt 可绑（T3 落地的规则继承给 T5）");
/* 0.9.11 复测⑦（backlog:51-52；autoBind R7 的门从 `kind === "edit"` 放开成 `edit || inpaint`，
   lib/workflows.js 那一行旁边写了完整注释）。真导出的 H3 图里 #14 是 KSampler、denoise=1 ⇒
   这一组钉的是「重存/重绑之后 inpaint 条目会自动接上 denoise」——卡片滑杆的牙就在这。 */
eq(h3Auto.filter((row) => row.ph === "denoise").length, 1, "0.9.11 复测⑦：autoBind(H3,\"inpaint\") 恰绑一枚 denoise（R7 放开 inpaint；只绑 firstOf 那一枚，不给每个 KSampler 都绑一遍）");
eq(h3Auto.find((row) => row.ph === "denoise")?.node, "14", "0.9.11 复测⑦：denoise 落在 #14（H3 图里那枚 KSampler）");
eq(h3Auto.find((row) => row.ph === "denoise")?.input, "denoise", "0.9.11 复测⑦：绑的是那枚节点的 denoise 输入（不是同名节点）");
eq(autoBind(H3, "edit").some((row) => row.ph === "denoise"), true, "对照：edit 照旧绑 denoise（0.9.11 只是把 inpaint 并进那一行，edit 侧一字未改）");
for (const otherKind of ["image", "outpaint", "video", "tts"]) {
	eq(autoBind(H3, otherKind).some((row) => row.ph === "denoise"), false, `负控：autoBind(H3,"${otherKind}") 仍【不】绑 denoise（那几 kind 没有交这一值的参数入口，放开就是给 leftover-check 埋雷）`);
}
/* 卡片载荷那把 additive 的 `denoise`：三态一次算清（已绑预填 / 绑了但读不出可预填的数值 / 未绑不发键）。
   默认值口径逐字取自用户原话「默认取该工作流导入值」⇒ 回落次序与运行层一致：条目 defaults > 图内字面值。 */
const denoiseReportBound = inpaintDenoiseReportOf({ graph: H3, bindings: h3Auto, entryDefaults: {} });
eq(denoiseReportBound.bound, true, "0.9.11 复测⑦：已绑 ⇒ 载荷 bound:true（客户端据此出滑杆）");
eq(denoiseReportBound.value, 1, "0.9.11 复测⑦：预填取「该工作流导入值」= 图里 #14.denoise 那一份");
eq(denoiseReportBound.valueSource, "graph-literal", "0.9.11 复测⑦：这份预填的来源点名是图内字面值（条目 defaults 是空的）");
eq(denoiseReportBound.node, "14", "0.9.11 复测⑦：载荷点名落到哪个节点");
eq(denoiseReportBound.input, "denoise", "0.9.11 复测⑦：载荷点名落到哪个输入");
eq(denoiseReportBound.range.join(","), "0,1", "0.9.11 复测⑦：载荷交范围（客户端滑杆据此画，不自己写死）");
eq(denoiseReportBound.step, 0.01, "0.9.11 复测⑦：载荷交步进");
const denoiseReportEntryDefault = inpaintDenoiseReportOf({ graph: H3, bindings: h3Auto, entryDefaults: { denoise: 0.5 } });
eq(denoiseReportEntryDefault.value, 0.5, "0.9.11 复测⑦：条目 defaults 优先于图内字面值（与运行层回落次序同一口径）");
eq(denoiseReportEntryDefault.valueSource, "entry-defaults", "0.9.11 复测⑦：来源点名切到 entry-defaults（卡片要能说清预填的是哪一份）");
const denoiseReportUnbound = inpaintDenoiseReportOf({ graph: H3, bindings: [], entryDefaults: {} });
eq(denoiseReportUnbound.bound, false, "0.9.11 复测⑦：没绑 ⇒ bound:false（卡片那一态：只给说明，不发这一键）");
eq(denoiseReportUnbound.value, null, "0.9.11 复测⑦：没绑 ⇒ 不预填任何值");
ok(denoiseReportUnbound.note.includes("不提供滑杆") && denoiseReportUnbound.note.includes("不会发这一键"), "0.9.11 复测⑦：未绑那一态的说明句写清「不发这一键」（发了图里没有落点）");
const denoiseLinkedGraph = structuredClone(H3);
denoiseLinkedGraph["14"].inputs.denoise = ["9", 0];
const denoiseReportLinked = inpaintDenoiseReportOf({ graph: denoiseLinkedGraph, bindings: h3Auto, entryDefaults: {} });
eq(denoiseReportLinked.bound, true, "0.9.11 复测⑦：绑了、但那一处被连线占着 ⇒ 仍算 bound");
eq(denoiseReportLinked.value, null, "0.9.11 复测⑦：连线不是标量 ⇒ 不预填（绝不替用户猜一个数）");
ok(denoiseReportLinked.note.includes("读不出一个 0~1 的数值"), "0.9.11 复测⑦：那种情形的说明句点名「读不出数值 ⇒ 你拖了才发这一键」");
const denoiseOutRangeGraph = structuredClone(H3);
denoiseOutRangeGraph["14"].inputs.denoise = 1.5;
eq(inpaintDenoiseReportOf({ graph: denoiseOutRangeGraph, bindings: h3Auto, entryDefaults: {} }).value, null, "0.9.11 复测⑦：图里字面值越界（1.5）⇒ 不预填，滑杆画不出越界值");
eq(inpaintDenoiseBindingOf(h3Auto)?.ph, "denoise", "0.9.11 复测⑦：inpaintDenoiseBindingOf 取的就是那一行（路由那一关与卡片共用同一枚判据）");
/* 1.0.0 t7（收 0.9.11 那一轮审查 t9 的两条低危硬伤）：上面那些 denoise 断言全在【纯函数】层，
   这里补两条【执行级】HTTP 用例，把「拒句真会发出去」与「数值字符串真被归一」钉死。
   (a) 条目没绑 denoise 却带这一键 ⇒ POST /comfyui/inpaint/run 当场 400（不是运行期静默丢弃），
       且 runInpaint 一次都没被调、会话槽没被占（路由里那一关排在 inFlight 之前）。
   (b) 绑了的条目带数值字符串 "0.5" ⇒ 放行，但交到运行层的是 number ——
       applyBindings / normalizeBindValue 不做类型归一，字符串写进 ComfyUI 的 FLOAT 控件会被服务端
       静默丢掉 ⇒ 用户明明调了降噪、那一发却按工作流导入值跑，而且看不见原因。 */
/* 0.9.11 R7 兼容：没有 denoise 行但图里有 denoise 标量的旧 inpaint 条目，现在会读出一行
   effective denoise 绑定（withInpaintDenoiseBinding，见下面的 denoise-legacy 用例）；要考「真未绑」
   那一态，图本身必须没有可绑定的 denoise 标量。 */
const unboundGraph = clone(madeGraph);
delete unboundGraph["14"].inputs.denoise;
wfStore.save({ name: "denoise-unbound", kind: "inpaint", graph: unboundGraph, bindings: (autoBind(unboundGraph, "inpaint") ?? []).filter((row) => row.ph !== "denoise"), defaults: {}, inpaintMask: made.stamp });
const runDenoiseUnbound = await inpaintPost(INPAINT_RUN_ROUTE_PATH, { workflow: "denoise-unbound", image: srcPng, mask: postMask.body.path, prompt: "去掉红块", denoise: 0.4, sessionId: "sess-denoise-400" });
eq(runDenoiseUnbound.status, 400, "执行级 (a)：条目没绑 denoise 却发这一键 ⇒ HTTP 400（不是运行期静默丢弃）");
ok(String(runDenoiseUnbound.body?.error ?? "").includes("没有把降噪"), "执行级 (a)：那句 400 走 lib/inpaint.js 的唯一文案口径（点名「没有把降噪」）");
ok(String(runDenoiseUnbound.body?.error ?? "").includes("denoise-unbound"), "执行级 (a)：400 点名是哪条条目");
ok(String(runDenoiseUnbound.body?.error ?? "").includes("提交前预检"), "执行级 (a)：400 说清拦在提交前预检（用户据此知道 ComfyUI 一次都没收到这一发）");
eq(runDenoiseUnbound.body?.denoiseLanded, undefined, "执行级 (a)：被拒的这一发没有回执载荷，denoiseLanded 根本不该出现");
/* 0.9.11 R7 之前的旧条目（bindings 无 denoise、图里 KSampler 有 denoise 标量）不能逼用户去面板重存：
   effective binding 由图表派生，board 载荷、run 关、运行时 pickWorkflow 投影三处读到同一行。 */
const legacyBindings = (autoBind(H3, "inpaint") ?? []).filter((row) => row.ph !== "denoise");
const effectiveLegacy = withInpaintDenoiseBinding(madeGraph, legacyBindings);
eq(effectiveLegacy.filter((row) => row.ph === "denoise").length, 1, "旧条目兼容：withInpaintDenoiseBinding 从图里补出恰一枚 denoise 绑定");
eq(effectiveLegacy.find((row) => row.ph === "denoise")?.node, "14", "旧条目兼容：补出的 denoise 落在 #14（与 autoBind R7 同源）");
eq(withInpaintDenoiseBinding(madeGraph, h3Auto), h3Auto, "已有 denoise 绑定 ⇒ 原样返回同一个数组（不重算、不重复追加）");
const noDenoiseGraph = clone(madeGraph);
delete noDenoiseGraph["14"].inputs.denoise;
eq(withInpaintDenoiseBinding(noDenoiseGraph, legacyBindings), legacyBindings, "图里没有 denoise 标量 ⇒ 不凭空补绑定（真未绑那一态保持）");
wfStore.save({ name: "denoise-legacy", kind: "inpaint", graph: clone(madeGraph), bindings: legacyBindings, defaults: {}, inpaintMask: made.stamp });
const legacyBoard = await inpaintCall(`${INPAINT_BOARD_ROUTE_PATH}?workflow=denoise-legacy&image=nope.png`);
eq(legacyBoard.status, 200, "旧条目兼容：GET /comfyui/inpaint/board 200");
eq(legacyBoard.body?.denoise?.bound, true, "旧条目兼容：board 载荷 denoise.bound=true（卡片出滑杆，不再提示没接降噪）");
eq(legacyBoard.body?.denoise?.node, "14", "旧条目兼容：board 载荷 denoise.node=14");
eq(legacyBoard.body?.denoise?.value, 1, "旧条目兼容：滑杆默认取图内字面值 1");
const pickedLegacy = pickWorkflow({}, "inpaint", "denoise-legacy", "", wfStore);
eq(inpaintDenoiseBindingOf(pickedLegacy?.bindings)?.node, "14", "旧条目兼容：pickWorkflow 投影带出 effective denoise 绑定（运行层 applyBindings 有落点）");
const runDenoiseLegacy = await inpaintPost(INPAINT_RUN_ROUTE_PATH, { workflow: "denoise-legacy", image: srcPng, mask: postMask.body.path, prompt: "去掉红块", denoise: 0.4, sessionId: "sess-denoise-legacy", cwd: "" });
eq(runDenoiseLegacy.status, 200, "旧条目兼容：带 denoise 的 run 不被 400 拦（effective 绑定已读出来）");
eq(runCalls[runCalls.length - 1]?.params?.denoise, 0.4, "旧条目兼容：denoise=0.4 真交到运行层 params");
eq(runDenoiseLegacy.body?.denoiseLanded?.node, "14", "旧条目兼容：回执 denoiseLanded 点名 #14");
const runDenoiseStr = await inpaintPost(INPAINT_RUN_ROUTE_PATH, { workflow: "h3-inpaint", image: srcPng, mask: postMask.body.path, prompt: "去掉红块", denoise: "0.5", sessionId: "sess-denoise-num", cwd: "" });
eq(runDenoiseStr.status, 200, "执行级 (b)：h3-inpaint（autoBind 已绑 denoise）带数值字符串 ⇒ 放行（字符串合法，归一在 params 侧做）");
const denoiseSentCall = runCalls[runCalls.length - 1];
eq(denoiseSentCall?.params?.denoise, 0.5, "执行级 (b)：交到运行层的 denoise 是 0.5（值对）");
eq(typeof denoiseSentCall?.params?.denoise, "number", "执行级 (b)：而且是 number 不是字符串（字符串会被 ComfyUI 的 FLOAT 控件静默丢弃 ⇒ t9 硬伤 (b)）");
eq(runDenoiseStr.body?.denoiseLanded?.sent, 0.5, "执行级 (b)：回执里 denoiseLanded.sent 是同一个 number（卡片据此能说清落到哪）");
eq(runDenoiseStr.body?.denoiseLanded?.node, "14", "执行级 (b)：回执点名落到 #14（与 autoBind R7 那一行同源）");
eq(inpaintDenoiseParamOf("0.5"), 0.5, "归一器：数值字符串 ⇒ number");
eq(inpaintDenoiseParamOf(0.35), 0.35, "归一器：已经是 number ⇒ 原值不动");
eq(inpaintDenoiseParamOf(""), undefined, "归一器：空串 = 没带这一键（不进 params ⇒ 按条目 defaults / 图内字面值回落）");
eq(inpaintDenoiseParamOf(undefined), undefined, "归一器：缺省 ⇒ undefined");
eq(inpaintDenoiseParamOf(null), undefined, "归一器：null 同样算没带");
eq(inpaintDenoiseParamOf("abc"), undefined, "负控：非数字绝不写值（那一串本该先被 400 拦下，走到这里只当没带）");
eq(inpaintDenoiseParamOf(Number.NaN), undefined, "负控：NaN 绝不写进 FLOAT");
eq(inpaintDenoiseParamOf("Infinity"), undefined, "负控：Infinity 也不写（Number.isFinite 挡住）");
has(readSrc("lib/routes/inpaint.js"), "denoise: inpaintDenoiseParamOf(body.denoise),", "同源钉：params 那一格真的走归一器，不是只在测试里归一");
eq(countOf(readSrc("lib/routes/inpaint.js"), "denoise: body.denoise,"), 0, "同源钉：旧的「原样透传」写法不再存在");
eq(inpaintDenoiseBindingOf([]), null, "0.9.11 复测⑦：没有绑定行 ⇒ null（未绑那一态的唯一判据，不靠字符串比对）");
const outpaintAuto = autoBind(H3, "outpaint");
eq(outpaintAuto.some((row) => row.ph === INPAINT_MASK_PH), false, "负控：outpaint 也不吃 R19");
const config = { ttsCount: 1, editCount: 3, imageCount: 2, outpaintCount: 4 };
/* 这里断言的是「同一格梯子」这个设计口径，不是某个具体数字：edit 那一格怎么算（面板的 editCount 怎么映射）
   是 lib/settings.js 已有的矩阵，inpaint 只要跟它一格不差就算对；写死 3 会把矩阵的口径当成 inpaint 的口径。 */
	/* 0.9.7 真机反馈 ⑤（2026-12-18）：面板「编辑重抽次数」editCount=2 被 inpaint 照吃 ⇒ 一次提交在
	   ComfyUI 控制台上出现两次 /prompt（history 里 09:54:50 与 09:58:12 两条 inpaint prompt、同上传源不同
	   seed，tmp/session-5bcbbebf…/inpaint/ 下两张各 1 发）。队长裁定：面板那格梯子对局部重绘【作废】，
	   缺省恒 1 发；上面那条「与 edit 梯子一格不差」是 0.9.6 需求② 的旧口径，翻转成「必须与 edit 不同」。 */
	eq(resolveDrawCount(config, "inpaint", undefined, null), 1, "抽图梯子：inpaint 缺省恒 1 发（0.9.7 ⑤，不再吃面板的 edit 梯子）");
	ok(resolveDrawCount(config, "inpaint", undefined, null) !== resolveDrawCount(config, "edit", undefined, null), "⑤ inpaint 与 edit 梯子必须【不再相同】（edit 那边照旧吃 editCount=3）");
	eq(resolveDrawCount({ ...config, editCount: 9 }, "inpaint", undefined, null), 1, "⑤ 把 editCount 顶到 9 也不影响 inpaint（面板那格对局部重绘没有口径）");
	eq(resolveDrawCount(config, "inpaint", undefined, { settings: { perWorkflow: true, count: 3 } }), 1, "⑤ 条目级 count 也吃不进 inpaint（入口本身不绑这个槽）");
	eq(INPAINT_DRAW_COUNT, 1, "⑤ 出口常量 INPAINT_DRAW_COUNT=1 是导出的（回执文案与运行时读同一份，不各写一遍 1）");
	/* 1.0.3 T6a（t2 catalog D）：这条夹具从一开始就【缺 kind 字段】—— effectiveEntrySettings 读 entry?.kind，
	   空串 ⇒ globalCountSpec("")=null ⇒ count:null ⇒ 回落 imageCount=2。以前 inpaint 被门挡住、恰好没人跑红；
	   t2 放开 inpaint 的条目 mp 门（count 门照旧关）后，夹具缺陷显形：期望 3 实得 2。按意图修夹具——补 kind:"image"
	   ⇒ 走 image 那一格梯子、条目 count:3 生效。断言口径一字未松（inpaint 那三条 :1185-:1188 原样保留）。 */
	eq(resolveDrawCount(config, "image", undefined, { kind: "image", settings: { perWorkflow: true, count: 3 } }), 3, "⑤ 护栏：image/edit 那几格梯子一条没动（改的只有 inpaint）");
/* 裁定 #2（v1 局部重绘**不吃条目自带的 mp / count**）要在门本身那儿钉，不要在调用结果上猜：
   条目覆盖还得面板的 perWorkflow 开关开着才生效（lib/settings.js:643 的口径），拿 resolveDrawCount 的结果
   当证据会把「面板没开覆盖」误读成「inpaint 被挡住了」。所以这里钉的是四把 kind 门，
   再钉 inpaint 与 edit 的梯子一格不差（上面那条已钉）—— 两条合起来才是裁定 #2 的落点。
   ——1.0.3 需求②（t2，队长授权反转）：mp 半侧【翻】、count 半侧照旧 false。inpaint 进条目 mp 白名单
   （lib/settings.js:643-647 的反转注释写明「1.0.3 需求② 起 inpaint 吃条目 mp」），kindTakesEntryCount 仍不含它 ⇒
   上面 :1188 那条「条目级 count 吃不进 inpaint」仍是行为证据、一字未动。这里按门各钉各的期望，不是摘断言。 */
const ENTRY_MP_REVERSED = new Set(["kindAcceptsEntrySettings", "kindTakesEntryMp"]);
for (const gate of [["kindAcceptsEntrySettings", kindAcceptsEntrySettings], ["kindTakesEntryCount", kindTakesEntryCount], ["kindTakesEntryMp", kindTakesEntryMp]]) {
	const wantInpaint = ENTRY_MP_REVERSED.has(gate[0]);
	eq(gate[1]("inpaint"), wantInpaint, wantInpaint
		? `1.0.3 需求②：${gate[0]}("inpaint") 是 true（局部重绘进条目 mp 白名单；count 那族照旧不含它，见上面 :1188 行为钉）`
		: `裁定 #2 · count 半侧仍成立：${gate[0]}("inpaint") 是 false（局部重绘不进条目 count 白名单）`);
	eq(gate[1]("edit"), true, `对照：${gate[0]}("edit") 是 true（同一道门对图像编辑是开着的 ⇒ 上面那条 false 是 inpaint 被挡，不是门本身关着）`);
}
/* 面板那一侧的读法（不是本卡改的东西，只是把裁定 #2 的后果钉住）：这三把门是 lib/settings.js 唯一的入口，
   没导出就别去数它的私有函数 —— 门开了没有，看的就是这三把。 */
	has(readSrc("lib/runtime.js"), 'case "inpaint":', "resolveDrawCount 里 inpaint 有自己的那一格 case（不吃条目覆盖，也不吃面板梯子）");
	/* 源码切片只切 inpaint 那一格：整文件 has("resolveEditCount(config.editCount)") 现在仍然为真
	   （edit 那一格还在读它），所以必须按格切，否则这条钉等于没钉。 */
	{
		const ladderSrc = readSrc("lib/runtime.js");
		const inpaintCaseStart = ladderSrc.indexOf('case "inpaint":');
		/* 切到下一格分支的起点（inpaint 后面就是 default）。候选只收【命中位置】，
		   搜索起点本身不能混进候选，否则切出来只剩 10 个字符（这条钉第一次跑就是这么红的）。 */
		const branchCandidates = [ladderSrc.indexOf("case ", inpaintCaseStart + 10), ladderSrc.indexOf("default:", inpaintCaseStart + 10)]
			.filter((at) => at > inpaintCaseStart);
		const inpaintCaseEnd = branchCandidates.length ? Math.min(...branchCandidates) : inpaintCaseStart + 400;
		const inpaintCase = ladderSrc.slice(inpaintCaseStart, inpaintCaseEnd);
		has(inpaintCase, "return INPAINT_DRAW_COUNT;", "⑤ inpaint 那一格直接回 INPAINT_DRAW_COUNT（缺省 1 发）");
		eq(inpaintCase.includes("resolveEditCount"), false, "⑤ inpaint 那一格不再读面板的 edit 重抽梯子（旧口径翻身的铁证）");
		has(ladderSrc, "export const INPAINT_DRAW_COUNT = 1;", "⑤ 常量就一处定义（要调档位只改这一行）");
		const loopStart = ladderSrc.indexOf("for (let attempt = 1; attempt <= count;");
		ok(loopStart > 0, "⑤ 抽图循环仍是这一条：count 就是提交次数（1 发 ⇒ /prompt 恰好一次）");
		has(ladderSrc, "const count = resolveDrawCount(config, kind, params.count, entry);", "⑤ 循环上界来自 resolveDrawCount（同一条路，卡片与工具两条入口都过它）");
	}
eq(resolveDrawCount(config, "inpaint", 4, null), 4, "显式 count 优先");
await failsWith(async () => resolveDrawCount(config, "inpaint", 9, null), ["count must be an integer"], "显式越界的 count 直接抛（跟别的分类同一出口，不在 inpaint 上另开一套）");

console.log("--- 16. 目录标记 / comfy_inspect / 工具文案：四处同源 + 名单齐 ---");
eq(inpaintLandingMark(landing), " [蒙版入口: #2.masks]", "有落点的标记写清蒙版进哪条边（模型据此决定能不能调 comfy_inpaint）");
eq(inpaintLandingMark(none), "", "没落点的标记由 mark 函数交空串，[无蒙版入口] 由调用方按 kind 决定");
eq(INPAINT_NO_LANDING_MARK, " [无蒙版入口]", "没有落点的标记就是它（对着它调 comfy_inpaint 只会在提交期被拒）");
const idxSrc = readSrc("index.js");
eq(countOf(idxSrc, 'name: "comfy_inpaint",'), 1, "index.js 注册了 name: \"comfy_inpaint\",（verify-rebuilt-taskc-index 那张 KIND_TOOL_NAME 逐值核对钉）");
ok(countOf(idxSrc, "catalogInpaintMark") >= 2, "目录行走 catalogInpaintMark（标记由条目读数算，不复制一份谓辞）");
ok(idxSrc.includes("INPAINT_NO_LANDING_MARK"), "目录/comfy_inspect 两处都用了那份「无蒙版入口」标记常量");
has(idxSrc, "comfy_inpaint, comfy_outpaint", "常驻纪律段把 comfy_inpaint 排进 comfy_* 名单（工具可见性门也认它）");
has(idxSrc, "局部重绘", "常驻纪律段有局部重绘那段门（什么时候该用、什么时候归 comfy_edit/comfy_outpaint）");
has(idxSrc, "修手", "那段门举了「修手」这类原话（模型只有对着具体说法才不会误用）");
has(idxSrc, "无蒙版入口", "那段门教模型读标记：[无蒙版入口] 的条目不要调 comfy_inpaint");
has(readSrc("lib/inspect.js"), "inpaintLanding", "comfy_inspect 的条目读数带 inpaintLanding");
has(readSrc("lib/inspect.js"), "inpaintLandingNote", "comfy_inspect 还带一份中文说明（极性、同尺寸、蒙版参数怎么写）");
/* t18：注入分支不能暗示「有话可用的撤销」。T16 的 F3 已经把事实写进 docs/0.9.6-recon.md §3.9 ——
   undoInpaintMaskSource 只在内核与测试层，没有任何路由或面板按钮调它，inpaintMask:false 也只是「这次不注入」。
   这份 note 是模型读到的原文，所以它必须自己说清这一点，否则模型会对用户许诺一个不存在的撤销入口。
   钉的是源码里那份字符串（模型看到的与它逐字一致），而不是行为断言：文案漂移就该打回。 */
const inspectNoteSrc = readSrc("lib/inspect.js");
eq(countOf(inspectNoteSrc, "撤销只删它并把原来那条蒙版边原样接回"), 0, "t18 负控：注入分支里那句「撤销只删它…接回」的可用入口暗示已经删掉（扩图那条 note 里的撤销是真的有路由，不在此列）");
has(inspectNoteSrc, "面板与路由当前都没有撤销按钮", "注入分支明确没有撤销入口（模型不能对用户许诺撤销）");
has(inspectNoteSrc, "inpaintMask:false 只表示「这次不注入」", "…并明确 inpaintMask:false 只是这次不注入");
has(inspectNoteSrc, "不会移除图上已经注入的那一枚", "…也不会移除已注入的 #dsh_inpaint_mask（用户以为传 false 能摘链，是这条要挡的误会）");
has(inspectNoteSrc, "别对用户许诺撤销", "收尾一句把结论钉死：内核里有撤销但没有入口");
has(inspectNoteSrc, "白（255）= 要重绘、黑 = 不动", "防回归：通道与极性口径仍在这份 note 里（本卡只该动撤销那半句）");
has(inspectNoteSrc, "蒙版必须是与原图同像素尺寸的 PNG（插件不替你缩放）", "防回归：同像素尺寸 + 不替你缩放的口径未漂");
has(inspectNoteSrc, "comfy_inpaint 的 mask 参数交盘上的绝对路径或面板已上传图的 image_name", "防回归：mask 参数写法未漂");
has(inspectNoteSrc, "这个落点是条目作者自己的接线（插件没有注入任何节点，也不识别蒙版链、不剪链）", "防回归：非注入分支一字未动");
has(readSrc("lib/routes/workflows.js"), "inpaintLanding: detectMaskLanding(graph,", "analyze 的落点键与目录读的是同一份 detectMaskLanding");
has(readSrc("lib/runtime.js"), 'applies: (state) => state.kind === "edit" || state.kind === "inpaint"', "运行期多图槽那一步的门开给 inpaint（裁定 #3 的第三处）");
has(readSrc("lib/runtime.js"), "inpaintMask", "result 里带 inpaintMask（提交回执能点名蒙版落点）");
has(readSrc("lib/runtime.js"), "inpaintLanding", "result 里带 inpaintLanding");
ok(countOf(readSrc("lib/runtime.js"), "detectInpaintKit") === 0, "§3.8 边界：运行期没有 detectInpaintKit / planInpaintGraph 那种东西（局部重绘不算几何、不写 widget）");
ok(countOf(readSrc("lib/outpaint.js"), "inpaint") === 0, "§3.8 边界：扩图内核里也不出现 inpaint（两套内核不互相打洞）");
has(readSrc("lib/inpaint.js"), "nodes.py:1772", "极性取证（LoadImage MASK=1-alpha）写在代码注释里，后人改得动但改不掉证据");
has(readSrc("lib/inpaint.js"), "1795-1799", "…以及「没 alpha 退成 64×64 全 0」的取证行号");
/* 计数钉的是**定义**，不是名字出现的次数：lib/inpaint.js 的文件头注释里就点名过这两个名字（说明「本卡不该长成那样」），
   按名字计数会把自证边界的注释也算成越界 —— 那种钉既挡不住真越界，也会把诚实的注释当罪证。 */
eq(countOf(readSrc("lib/inpaint.js"), "function planInpaintGraph") + countOf(readSrc("lib/inpaint.js"), "function detectInpaintKit"), 0, "§3.8：内核里没有扩图式的东西（契约里出现「识别蒙版节点并剪链」的字段就该打回）");

console.log("--- 17. 越界与回退：撤销之后这张条目回到「作者自己接的链」 ---");
const storeUndoDir = mkTemp("dsh-096-inpaint-undo-");
const undoStore = createWorkflowStore(storeUndoDir, { log: quietLog });
const madeForUndo = materializeInpaintMaskSource(H3, { bindings: [] });
undoStore.save({ name: "will-undo", kind: "inpaint", graph: madeForUndo.graph, bindings: [madeForUndo.stamp.binding], defaults: {}, inpaintMask: madeForUndo.stamp });
const onDiskStamped = bytes(undoStore.graphOf("will-undo"));
const undoOut = undoInpaintMaskSource(undoStore.graphOf("will-undo"), undoStore.get("will-undo").inpaintMask, undoStore.get("will-undo").bindings);
undoStore.save({ name: "will-undo", kind: "inpaint", graph: undoOut.graph, bindings: undoOut.bindings, defaults: {}, inpaintMask: null });
/* 撤销后的逐字节核对要拆成两段，不能一口咬「跟原导出一模一样」：
   保存期还有一件与蒙版无关的事在改这张图 —— 裁定 #3 的多图槽 renumber（作者导出的 images.image_0 按 MiniMax
   autogrow 的 1-based 口径改成 image_1）。那是 edit 家族已有的已审行为，不是增蒙版注入的东西，撤销不该、也不会
   把它退回去。所以：蒙版注入的东西必须一个字节都不留；槽名那一处差异必须点名，并给出「只有这一处」的证明。 */
const undoneGraph = undoStore.graphOf("will-undo");
eqJson(undoneGraph["2"].inputs.masks, ["1", 1], "被改写过的那条边逐字节接回原样（#2.masks ← #1.1，连原始写法都一样）");
eq(undoneGraph[INPAINT_MASK_NODE_ID], undefined, "注入节点真的不在了");
eq(Object.keys(undoneGraph).length, Object.keys(H3).length, "撤销后节点数回到原导出的数量（没有多出来的、也没有少掉的）");
const restSame = Object.keys(H3).filter((id) => id !== "10").every((id) => bytes(undoneGraph[id]) === bytes(H3[id]));
ok(restSame, "除 #10 之外全图逐字节回到原导出");
eq(Object.keys(undoneGraph["10"].inputs).filter((k) => k.startsWith("images.")).join(","), "images.image_1", "唯一的差异只有 #10 的槽名：保存期的多图槽 renumber（裁定 #3）留下的，插件撤销不会回滚它");
eqJson(undoneGraph["10"].inputs["images.image_1"], ["8", 0], "renumber 只改槽名，不改接线：#10 的主图边还挂在 #8 上");
ok(JSON.stringify(undoneGraph).includes("image_0") === false, "图里不再有 image_0 这个槽名（MiniMax autogrow 从 image_1 起 ⇒ 真机核对归 T9）");
eq(bytes(undoStore.graphOf("will-undo")) === H3_BYTES, false, "诚实说明：与原始导出并非逐字节相同，差异就是上面那一条 renumber（不是插件注入残留）");
eq(onDiskStamped.includes(INPAINT_MASK_NODE_ID), true, "对照：写盘那一刻图上确实带着注入节点（撤销删的就是它）");
eq("inpaintMask" in undoStore.get("will-undo"), false, "撤销把元数据删干净（下次保存不会再按旧 stamp 动图）");
eq(undoStore.get("will-undo").kind, "inpaint", "撤销不改分类：条目还在「局部重绘」里（recon §3.5：蒙版源换回作者的链，kind 不动）");
eq(detectMaskLanding(undoStore.graphOf("will-undo"), []).detected, true, "撤销后落点还能认出来（回到作者那条 alpha 链，插件认得它）");
eq(undoStore.graphOf("will-undo")[INPAINT_MASK_NODE_ID], undefined, "注入节点真的不在了");
console.log("--- 18. 提示词改写链与蒙版链互不干涉（需求② 的「只识别改写链、不做扩图式剪链」）---");
/* 需求② 的边界（recon §3.8）：局部重绘只按既有 detectRewriteChain/bypass 处理提示词改写链，
   绝不按「看起来像蒙版操作」去识别并剪链。这一段把两件事同时按在一张图上验：
   作者把 TextGenerate 接进 #10.prompt（改写链），插件同时注入 LoadImageMask（蒙版链）。
   下面这些期望是先用一次性探针（跑完即删）跑出真实行为再钉的，不是先写断言再猜实现。 */
const rwGraph = clone(H3);
rwGraph["20"] = { class_type: "TextGenerate", inputs: { model: ["5", 0], prompt: "把蓝色西服改成红色", hint: "描述画面" }, _meta: { title: "改写提示词" } };
rwGraph["10"].inputs.prompt = ["20", 0];
const rwDetect = detectRewriteChain(rwGraph);
eq(rwDetect.detected, true, "样本上接一条 TextGenerate 就被 detectRewriteChain 认出来（既有检测器，不为 inpaint 另写一套）");
eqJson(rwDetect.targets.map((t) => `${t.node}.${t.input}`), ["10.prompt"], "改写链的目标就是 #10.prompt（作者把字面默认词换成连线之后，R20 让位给 bypass）");
eqJson(rwDetect.targets[0].chain, ["20"], "将被剪掉的闭包只有改写节点本身（#20）");
const rwMade = materializeInpaintMaskSource(rwGraph, { bindings: [] });
eq(rwMade.changed, true, "同一条图上蒙版注入照样成立（注入只认蒙版那条边，跟提示词链无关）");
eqJson([rwMade.landing.node, rwMade.landing.input, rwMade.landing.was], ["2", "masks", ["1", 1]], "蒙版落点仍是 #2.masks ← #1.1（原边记进 stamp，撤销要用它）");
const rwBypass = materializeRewriteBypass(clone(rwMade.graph));
eqJson(rwBypass.injected, [REWRITE_BYPASS_INJECT_ID], "改写链按既有语义旁路：注入 dsh_prompt");
eqJson(rwBypass.pruned, ["20"], "剪掉的只有 #20 —— 蒙版链上的节点一个都没进剪集");
eqJson(rwBypass.graph["10"].inputs.prompt, [REWRITE_BYPASS_INJECT_ID, 0], "#10.prompt 改挂注入节点（模型看到的就是用户写的那句）");
eqJson(rwBypass.graph["2"].inputs.masks, [INPAINT_MASK_NODE_ID, 0], "蒙版那条边在旁路之后仍然指着插件注入的 LoadImageMask（两套机制不打洞）");
ok(rwBypass.graph[INPAINT_MASK_NODE_ID] !== undefined, "注入的 LoadImageMask 没被旁路链顺手删掉");
for (const id of rwBypass.pruned) {
	ok(["Mask Fill Holes", "DrawMaskOnImage", INPAINT_MASK_CLASS, "LayerUtility: ImageScaleByAspectRatio V2"].includes(rwBypass.graph[id]?.class_type) === false, `剪集里没有蒙版类节点（#${id}）—— 插件不靠「像不像蒙版操作」剪链`);
}
const rwAuto = autoBind(rwMade.graph, "inpaint");
eq(rwAuto.filter((b) => b.ph === "prompt").length, 1, "autoBind(inpaint) 在改写链图上只给一个 prompt 旋钮（bypass 尾部规则赢，不重复注入）");
eqJson(rwAuto.find((b) => b.ph === "prompt"), { node: REWRITE_BYPASS_INJECT_ID, input: "value", ph: "prompt" }, "prompt 旋钮落在注入节点的 value 上（跟扩图/编辑同一套）");
ok(rwAuto.some((b) => b.node === INPAINT_MASK_NODE_ID && b.input === "image" && b.ph === INPAINT_MASK_PH), "R19 把 mask_name 绑到注入的 LoadImageMask.image（蒙版有落点，运行期由 applyBindings 填）");
const rwStep = RUN_PREPARE_STEPS.find((s) => s.id === "rewrite-bypass");
ok(rwStep !== undefined, "运行期那一步 rewrite-bypass 还在（局部重绘走的是同一条已审路径）");
const rwStepState = { graph: clone(rwMade.graph), params: { prompt: "去掉那块蓝色区域" }, entry: { name: "rw", bindings: [rwMade.stamp.binding] } };
await rwStep.run(rwStepState);
eqJson(rwStepState.rewriteInjected, [REWRITE_BYPASS_INJECT_ID], "驱动那一步（kind=inpaint 的条目）同样注入 ⇒ 那一步没有种类闸，inpaint 自动继承");
eqJson(rwStepState.rewritePruned, ["20"], "同样只剪 #20");
eqJson(rwStepState.graph["2"].inputs.masks, [INPAINT_MASK_NODE_ID, 0], "运行期旁路之后蒙版边仍然完好（提交期的图也是这个形状）");
const rwUndo = undoInpaintMaskSource(rwMade.graph, rwMade.stamp, []);
eq(rwUndo.changed, true, "撤销蒙版注入在带改写链的图上也照常工作");
eqJson(rwUndo.graph["2"].inputs.masks, ["1", 1], "撤销把 #2.masks 接回作者原来的 #1.1");
ok(rwUndo.graph["20"] !== undefined && JSON.stringify(rwUndo.graph["10"].inputs.prompt) === JSON.stringify(["20", 0]), "撤销只碰蒙版那一条边：改写链节点与 #10.prompt 的连线一个字节没动");
const rtSrc = readSrc("lib/runtime.js");
const rbAt = rtSrc.indexOf('id: "rewrite-bypass",');
ok(rbAt >= 0, "运行期 rewrite-bypass 那一步的存在可查");
eq(rtSrc.slice(rbAt, rtSrc.indexOf('id: "', rbAt + 10)).includes("applies"), false, "那一步没有种类闸 ⇒ 局部重绘继承它，而不是再实现一遍（契约要求「按既有 bypass 语义」）");
for (const rel of ["lib/inpaint.js", "lib/routes/inpaint.js"]) {
	eq(countOf(readSrc(rel), "detectRewriteChain") + countOf(readSrc(rel), "materializeRewriteBypass"), 0, `${rel} 里没有第二套改写链实现（识别与剪链只在 lib/workflows.js 一处）`);
	eq(countOf(readSrc(rel), "Conditioning") + countOf(readSrc(rel), "R20"), 0, `${rel} 里没有第二份条件节点白名单 ⇒ R20 用 T3 那份，不重复实现`);
}

console.log("--- 19. 文案纪律：模型读到的那段话里必须有该说的两件事 ---");
/* 需求② 把「提示词怎么写」当成契约的一部分（工作流把蒙版转成色块，模型听不懂「重绘」这类流程词），
   也把「不要自己拧参数」当成 comfy_* 家族的既有纪律。这两件事必须逐字出现在工具描述里，
   不是只写在代码注释里 —— 注释到不了模型。 */
const idxToolSrc = readSrc("index.js");
const toolAt = idxToolSrc.indexOf('name: "comfy_inpaint",');
const toolBlock = idxToolSrc.slice(toolAt, idxToolSrc.indexOf('name: "comfy_video",'));
for (const needle of ["重绘", "修复", "inpaint", "扩图", "局部", "【0.9.10 需求3】", "promptDefault", "[蒙版入口:", "[无蒙版入口]", "64×64", "never scales a mask", "no steps/cfg/denoise/debug knobs", "only when the user explicitly stated", "channel \\\"red\\\""]) {
	ok(toolBlock.includes(needle), `comfy_inpaint 的工具描述里逐字含 ${JSON.stringify(needle)}（这条纪律是给模型看的，不是给评审看的）`);
}
/* 0.9.10 需求3 的负控：这套描述以前教模型「把那个色块里的东西换成什么 / 去掉那个色块里的东西」，
   用户反馈那是「消除 xx 区域」式引导（把模型往「先抹掉再重画」带），已删。蒙版→红通道这件事本身
   还得讲（机制事实，见 INPAINT_SOURCE_EXT_NOTE 与卡片 note），讲它的地方不在提示词纪律里。 */
ok(!toolBlock.includes("色块"), "负控（0.9.10 需求3）：comfy_inpaint 的 description + 参数段整段里没有「色块」字样（不再拿它教提示词怎么写）");
ok(!/消除[^」]{0,6}区域|去掉那[块个]|要把[^」]{0,6}去掉/.test(toolBlock), "负控（0.9.10 需求3）：描述里没有「消除 xx 区域 / 去掉那块」式措辞回流");
ok(toolBlock.includes("画面内容"), "正钉（0.9.10 需求3）：描述改口为「只描述你希望出现的画面内容」");
eq(INPAINT_PROMPT_DISCIPLINE.length, 2, "两条提示词纪律是一份数组（载荷 promptDiscipline 与工具描述同一份口径，不各写一份）");
ok(INPAINT_PROMPT_DISCIPLINE.every((line) => typeof line === "string" && line.length > 10), "两条纪律都是成句话，不是关键词");
const discPayload = inpaintPreviewPayload({ graph: clone(H3), entryName: "h3", bindings: [], source: { name: "a.png", width: 4, height: 2 }, mask: null, landing: detectMaskLanding(H3, []), promptDefault: "移除蓝色区域", strict: false, effectiveCount: 1 });
/* 蒙版库里没命中就是 null（readInpaintMask 的返回形状）。载荷必须吃得下这个 null：
   「刚选好图、蒙版还没画」是局部重绘最常见的初始状态，这里抛出去就是面板打不开、工具预览 500。 */
eq(discPayload.mask.missing, true, "mask 传 null 时载荷照样给全形状，mask.missing=true（不是崩，也不是含糊）");
eq(discPayload.mask.urlReason, "empty", "没有蒙版时 urlReason 说清是 empty（客户端退化成 note 也要有个可读的理由）");
has(discPayload.mask.urlReasonText, "还没有蒙版", "没有蒙版时给的是「先去编辑器画一张」这句可操作的话");
eq(discPayload.mask.sizeMatch, null, "没有蒙版时尺寸核对是 null（做不了就说做不了，不是猜一个 true）");
/* 源码级钉：这份宽容不能只靠调用方各自兜 —— 内核自己得把 null 兜住（路由与工具预览两处调用方
   已经各自 ?? {}，一旦哪天有人删了那边的一份，这里就得红，而不是等面板打开时 500）。 */
has(readSrc("lib/inpaint.js"), "const maskInfo = mask ?? {};", "载荷内核自己对显式 null 蒙版兜底（不是指望调用方兜）");
ok(!/mask\.alpha\s*===\s*true/.test(readSrc("lib/inpaint.js").split("export function inpaintBoardPayload")[1] ?? ""), "载荷里读 alpha 用的是兜过底的副本，不是裸 mask.alpha");
has(INPAINT_PROMPT_DISCIPLINE[0], "默认提示词", "纪律① 说的是「按这条工作流自己的默认提示词结构写」");
has(INPAINT_PROMPT_DISCIPLINE[1], "画面内容", "纪律② 说的是「别写重绘/修复这类流程词，只描述你希望出现的画面内容」（0.9.10 需求3）");
eqJson(discPayload.promptDiscipline, INPAINT_PROMPT_DISCIPLINE, "预览载荷把这两条纪律原样交回面板（面板上用户也看得见）");
eq(discPayload.promptDefault, "移除蓝色区域", "预览载荷把条目默认提示词交出来（纪律① 的参照物就是它）");
const inspectDescAt = idxToolSrc.indexOf('name: "comfy_inspect",');
ok(inspectDescAt >= 0, "index.js 里注册着 comfy_inspect（调用门的另一半在它的描述上）");
const inspectDesc = idxToolSrc.slice(inspectDescAt, idxToolSrc.indexOf('name: "comfy_generate",', inspectDescAt));
for (const needle of ["[蒙版入口:", "[无蒙版入口]", "inpaintLanding", "422", "channel red"]) {
	ok(inspectDesc.includes(needle), `comfy_inspect 的描述里点名 ${JSON.stringify(needle)}（调用门要靠模型读这一份，光写在代码注释里到不了它）`);
}
const discSec = idxToolSrc.slice(idxToolSrc.indexOf('text: "ComfyUI parameter discipline'), idxToolSrc.indexOf('text: "ComfyUI parameter discipline') + 6000);
for (const needle of ["comfy_inpaint", "局部重绘", "修脸", "去掉这个物体", "改一下这张图", "扩一点"]) {
	ok(discSec.includes(needle), `常驻纪律段点名 ${JSON.stringify(needle)}（什么时候不该用 comfy_inpaint，得写在模型每次都能看到的地方）`);
}

for (const dir of scratchDirs) {
	try {
		/* 跑完把临时 store 删掉，免得每次跑都堆一份。Windows 上偶尔有文件锁，
		   maxRetries 让它自己重试，删不掉也不影响判定（tmp 目录，不碰仓库）。 */
		rmSync(dir, { recursive: true, maxRetries: 3 });
	} catch { /* 忽略 */ }
}
await new Promise((resolve) => fakeComfy.close(resolve));
console.log(`${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILED`);
	process.exitCode = 1;
} else {
	console.log("ALL PASS");
}
