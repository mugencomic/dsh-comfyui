#!/usr/bin/env node
/* tests/verify-0.9.10-outpaint-inner.mjs — 0.9.10 需求⑧（R8）：向内扩后成图「完全没有原图要素」
 *
 * 用户报告（docs/0.9.10-recon.md R8 节）：在「Qwen 2.1 无痕扩图」那条 GH 链上向内扩，跑完成片里
 * 一个原图像素都不剩。根因不在缩放、也不在 回填节点 没接 裁剪遮罩/背景图像，而在【遮罩本身】：
 *   画板那条外补带 = 遮罩的白区（1=外补区）；四边没有一条向外 ⇒ 带为空 ⇒ 遮罩整张为黑；
 *   GH 的遮罩裁剪见到「纯白像素总数 < 10」就把遮罩整张换成全白（Goohaitools nodes/遮罩裁剪V2.py:211-213）
 *   ⇒ 裁剪框 = 整块画布 ⇒ 模型重绘整张 ⇒ GH_CropRestore 按全画布遮罩把重绘结果整张贴回 ⇒ 原图归零。
 * 本套件钉的是修复后的四件事（对应验收①②③④⑤）：
 *   ① 带为空（四边全 ≤0）+ 裁剪节点吃画板遮罩 ⇒ 在【写图之前】中文点名拒绝，绝不静默产出全画布重绘；
 *   ② 带存在（向内与向外混号）⇒ 扩展系数按那条向外的带的真实 bbox 算，不再退回整画布兜底档，
 *      也不再印那句失真的「原图区不再逐像素守恒」；原图区由 回填节点 按原位贴回（逐像素守恒）；
 *   ③ 0.9.9 的内扩守恒与 0.9.1 的单边外扩（R1）系数档一字不破；
 *   ④ 预览载荷把 band 事实与 ⚠ 告警带回来（卡片能在提交前显示），蒙版档/非 GH 链不受这条限制；
 *   ⑤ OBS-7（四边键名在 preview / run / 工具路三处口径不对称）在本卡两个文件范围内逐项对表钉死。
 * t23（t12 复审 F-R8-1 medium / F-R8-2 low）在这四件之上补两条收正，两套断言都要在：
 *   F-R8-1：画板的遮罩【被作者从上游接线】时（真图 #49 的 遮罩 ← #57 LoadImage 的 MASK 出参），
 *     「画板白区 = 外补带」这个模型不成立 ⇒ 不能按它无条件拒绝（§3b、§6 的遮罩来源分叉）；
 *   F-R8-2：两轴带宽都是 0 这件事与画布无关 ⇒ canvas=null（原图尺寸取不到）不能再绕过这条护栏；
 *     「面积 < 10px」那一支仍旧保留画布前提（§3c）。
 * t25（t24 复审 F-R8-5 medium · 队长裁定：需求⑧ 在【出厂条目】上必须硬拦，不能被 note 掩盖）把 F-R8-1 那一支的
 * 「白区可以存在」收成【正向证据】：上游遮罩正是某颗 LoadImage 的 MASK 出参时（出厂那颗 Qwen 2.1 无痕扩图就是这么接的），
 * 插件要把那颗 LoadImage 的原图字节取回来解码 alpha、数出全透明像素 ≥ GH_MASK_WHITE_FLOOR 才放行；
 * 证据说没有、或取不到证据 ⇒ 照旧 422 零写入（「有 alpha 通道」不算证据：alpha 全是 255 的 RGBA 图 MASK 仍旧整幅全黑）。
 * 取证只在运行侧做（图上的字面名不是这次那张 ⇒ 要按绑定换成这次上传的那张），所以 §7c 钉靶子、§7d 钉取证与接线。
 * 上游不是 LoadImage 的 MASK 出参（LoadImageMask、任意 mask 节点）时仍旧放行 + note：那种遮罩的白区不来自原图 alpha，
 * 插件没有可解码的取证路，硬拒会误伤 0.9.9 那条「裁一块重绘」的正常用法（§3b (c)）。
 * 手法：真机导出夹具 tests/fixtures/outpaint-goohai-real.json（用户那份 Qwen+2.1+无痕扩图 导出的 API 图）
 * 驱动 detectOutpaintKit / resolveOutpaintGeometry / planOutpaintGraph / outpaintBoardPayload，
 * 外加一份【独立复算】孤海外补画板 recompute（外补画板（可视化）.py:139-148）当 band 面积的对表基准。
 * 不碰 store、不改任何用户文件；§7d 只往【本套件自己起的假 ComfyUI】和临时目录要字节，不碰真机。
 * 运行: node tests/verify-0.9.10-outpaint-inner.mjs → 末行 ALL PASS
 */

import {
	GH_MASK_WHITE_FLOOR,
	OutpaintKitError,
	OutpaintParamError,
	OUTPAINT_INNER_CROP_INJECT_ID,
	detectOutpaintKit,
	imageFullyTransparentPixels,
	imageHasAlpha,
	outpaintBandAreaPx,
	outpaintBandPads,
	outpaintBoardMaskMechanismClause,
	outpaintBoardMaskUpstreamShown,
	outpaintBoardPayload,
	outpaintMaskAlphaDecisionOf,
	outpaintDeliveryImageSlots,
	outpaintMaskAlphaProbeTarget,
	outpaintCoverCanvasFactors,
	outpaintInnerCropBox,
	outpaintExpansionFactors,
	outpaintMaskBBox,
	outpaintPreviewPayload,
	planOutpaintGraph,
	resolveOutpaintGeometry,
	resolveOutpaintGeometryLenient,
	validateOutpaintRunBody,
} from "../lib/outpaint.js";
import { outpaintBoardQueryToRaw, outpaintRunParams } from "../lib/routes/outpaint.js";
import { readFileSync } from "node:fs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { deflateSync } from "node:zlib";
import { outpaintMaskAlphaEvidence, downloadView } from "../lib/runtime.js";

const LIB_SRC = readFileSync(new URL("../lib/outpaint.js", import.meta.url), "utf8");
const RUNTIME_SRC = readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8");

let passed = 0;
const failures = [];
const ok = (cond, what) => {
	if (cond) passed += 1;
	else failures.push(what);
};
const eq = (got, want, what) => ok(got === want, `${what} —— 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
const eqJson = (got, want, what) => ok(JSON.stringify(got) === JSON.stringify(want), `${what} —— 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
/* 系数这类「同一份数、键序按 FACTOR_SIDES」的对象：按键排序再比，免得键序把断言弄成假红。 */
const eqKeys = (got, want, what) => {
	const norm = (o) => JSON.stringify(Object.fromEntries(Object.keys(o ?? {}).sort().map((k) => [k, o[k]])));
	ok(norm(got) === norm(want), `${what} —— 期望 ${norm(want)}，实得 ${norm(got)}`);
};
const has = (haystack, needle, what) => ok(typeof haystack === "string" && haystack.includes(needle), `${what} —— 应在「${needle}」处命中，实得「${haystack}」`);
const clone = (value) => JSON.parse(JSON.stringify(value));
const bytes = (value) => JSON.stringify(value);
const section = (title) => console.log(`--- ${title} ---`);
/* 0.9.11 R2：从交付口往回走一遍上游闭包。用它证明「采样链不可达」是一句可验的事实，
   而不是插件嘴上说「已经不算它了」—— ComfyUI 也只按输出节点的反查闭包执行。 */
const closureOf = (graph, startIds) => {
	const seen = new Set();
	const stack = [...startIds];
	while (stack.length > 0) {
		const id = String(stack.pop());
		if (seen.has(id) || graph[id] === undefined) continue;
		seen.add(id);
		for (const value of Object.values(graph[id].inputs ?? {})) if (Array.isArray(value)) stack.push(String(value[0]));
	}
	return seen;
};

/* ---------------- 夹具 ----------------
   真图是主夹具：49 画板 → 24 GH_MaskCropV2 → 5 缩放 → 7 编码 → 21 VAEDecode → 25 GH_CropRestore，
   正是用户踩坑的那条形状（图像/遮罩 两条都从 49 出来，这条接线决定遮罩=那条外补带）。 */
const REAL = JSON.parse(readFileSync(new URL("./fixtures/outpaint-goohai-real.json", import.meta.url), "utf8"));
const realKit = detectOutpaintKit(REAL);
/* 0.9.10 t23（F-R8-1）：同一颗真图里，画板 #49 的「遮罩」还接着一根线 —— #57 LoadImage 的 MASK 出参
   （真图夹具原样带它：LoadImage 的 MASK = 1−alpha，原图不带 alpha 时是一张全黑的 64×64，ComfyUI nodes.py:1772）。
   那根线在不在，决定「画板白区 = 外补带」这个模型能不能用来拒绝：接了上游遮罩 ⇒ 白区由那张遮罩决定
   （带为空不代表遮罩为空，这种接法本身就是「按 alpha 重绘那块」的意图）；没接 ⇒ 画板自己铺的那条带就是遮罩
   （外补画板（可视化）.py:167-168：先 ones 铺满，再把裁后原图那块换成上游遮罩；没接线时换成全零）。
   两种形状都在真机里看得见 ⇒ 两套断言都得有：拒绝那一支走 NOALPHA，不拒那一支走 REAL。 */
const NOALPHA = (() => { const g = clone(REAL); delete g["49"].inputs["遮罩"]; return g; })();
/* 画板遮罩接的【不是】LoadImage 的 MASK 出参（作者自己接一枚 LoadImageMask）：0.9.10 t23 F-R8-1 那一支的形状，
   t25 之后仍旧放行 —— 那种遮罩的白区不来自原图 alpha，插件没有取证路，硬拒会误伤「裁一块重绘」的合法用法。 */
const MASKSRC = (() => {
	const g = clone(REAL);
	g["900"] = { class_type: "LoadImageMask", inputs: { image: "author-mask.png", channel: "red" }, _meta: { title: "作者接的遮罩" } };
	g["49"].inputs["遮罩"] = ["900", 0];
	return g;
})();
const boardOf = (kit, graph) => kit.boards.find((b) => b.id === kit.boardId) ?? null;
const plan = (graph, geometry, options = {}) => planOutpaintGraph(graph, detectOutpaintKit(graph), geometry, { keepKit: true, padColor: "#808080", ...options });
/* 放行的那些格子：不许用「抛错」来暴露松紧 —— 半途崩掉会把后面整段断言一起吞掉。
   这一层把抛错变成一条 FAILED，并给一个空壳让后面的取属性不再炸。 */
const safePlan = (label, fn) => {
	try {
		return fn();
	} catch (error) {
		ok(false, `${label}：这一支应当放行，实得抛错 —— ${String(error && error.message ? error.message : error).slice(0, 120)}`);
		return { notes: [], cropFactor: { mode: "<未放行>", note: "" }, written: [] };
	}
};
const geom = (graph, margins, extra = {}) => {
	const kit = detectOutpaintKit(graph);
	return resolveOutpaintGeometry({ margins, sourceWidth: 2048, sourceHeight: 2048, board: boardOf(kit, graph), encoderClass: kit.encoderClass, snap: 0, ...extra }).geometry;
};
const throwsKit = (fn) => {
	try {
		fn();
		return null;
	} catch (error) {
		return error instanceof OutpaintKitError ? error : new Error(`不是 OutpaintKitError：${error && error.message}`);
	}
};
const throwsAny = (fn) => {
	try {
		fn();
		return null;
	} catch (error) {
		return error instanceof Error ? error : new Error(String(error));
	}
};

/* 外补画板（可视化）.py:139-148 的 recompute —— 独立复算，只当对表基准用。
   源码里 pads 顺序是 [左, 右, 上, 下]，这里换对象；mask 的矩形是「原图落点」，白区=它的补集。 */
const nodeRecompute = (base, p) => {
	const totalW = base.width + p.left + p.right;
	const totalH = base.height + p.top + p.bottom;
	const srcX = Math.min(base.width, Math.max(0, -p.left));
	const endX = Math.min(base.width, Math.max(0, totalW - p.left));
	const srcY = Math.min(base.height, Math.max(0, -p.top));
	const endY = Math.min(base.height, Math.max(0, totalH - p.top));
	const croppedW = endX - srcX;
	const croppedH = endY - srcY;
	const rectX = Math.min(totalW, Math.max(0, p.left));
	const rectY = Math.min(totalH, Math.max(0, p.top));
	return { canvas: { width: totalW, height: totalH }, croppedW, croppedH, whiteArea: totalW * totalH - croppedW * croppedH, rectX, rectY };
};

/* ================= 1. 前置：真图的角色接线（这条链的遮罩来源） ================= */
section("1. 真图夹具：画板→裁剪 两条线都在（这条链的遮罩就是那条外补带）");
eq(realKit.detected, true, "真图认出外补链");
eq(realKit.level, "goohai-board", "真图 level=goohai-board");
eqJson([realKit.boardId, realKit.cropId, realKit.restoreId], ["49", "24", "25"], "画板/裁剪/回填三个角色 id");
eq(REAL["24"].inputs["图像"][0], "49", "24.图像 ← 49（画板的 IMAGE 出参 = 外补画布）");
eq(REAL["24"].inputs["遮罩"][0], "49", "24.遮罩 ← 49（画板的 MASK 出参 = 那条外补带，白=外补区）");
eq(REAL["49"].inputs["遮罩"][0], "57", "真图 #49 的「遮罩」还接自 #57 LoadImage ⇒ 白区由那张遮罩决定（F-R8-1 的入场条件）");
eq(NOALPHA["49"].inputs["遮罩"], undefined, "另一支：同一颗图只删掉这根线 = 画板不接上游遮罩（这时带就是遮罩）");
eqJson([detectOutpaintKit(NOALPHA).boardId, detectOutpaintKit(NOALPHA).cropId, detectOutpaintKit(NOALPHA).restoreId], ["49", "24", "25"], "删掉那根线不影响外补链识别（拒绝那一支用的仍是同一条 GH 链）");
eq(REAL["25"].inputs["裁剪图像"][0], "21", "25.裁剪图像 ← 21（VAEDecode 的成片，回填按遮罩贴回）");
for (const input of ["裁剪遮罩", "背景图像"]) {
	ok(REAL["25"].inputs[input] === undefined, `25 的可选输入「${input}」在真图上本来就没接线（R8 勘探 OBS：修复不靠补这两根线，见 §8 说明）`);
}

/* ================= 2. 外补带的纯函数：与节点那边逐像素同式 ================= */
section("2. outpaintBandPads / outpaintBandAreaPx：与 外补画板（可视化）.py:139-148 逐式对表");
eq(GH_MASK_WHITE_FLOOR, 10, "GH 换全白遮罩的白像素下限就是源码里那个 10（遮罩裁剪V2.py:211-213）");
eqJson(outpaintBandPads({ left: -418, right: 418, top: 869, bottom: 564 }), { left: 0, right: 418, top: 869, bottom: 564 }, "向内那几条不产生带：max(0,·)");
eqJson(outpaintBandPads({ left: 0, right: 0, top: 0, bottom: 0 }), { left: 0, right: 0, top: 0, bottom: 0 }, "全 0 还是全 0（空带）");
eq(outpaintBandPads(null), null, "pads 缺席 → null（未知，不猜）");
eq(outpaintBandPads({ left: 1.5, right: 0, top: 0, bottom: 0 }), null, "非整数 pad → null（这份几何读不出，交给调用方兜底）");
eq(outpaintBandPads({ left: 10, right: 0, top: 0 }), null, "缺一条 bottom → null（不半途补 0）");
eq(outpaintBandAreaPx(outpaintBandPads({ left: 0, right: 100, top: 0, bottom: 0 }), { width: 100, height: 50 }), null, "带比画布本身还宽（100 ≥ 100）→ null：这份几何表达不了");

const signMatrix = [];
for (const base of [{ width: 2048, height: 2048 }, { width: 1000, height: 800 }]) {
	for (const p of [
		{ left: 0, right: 0, top: 0, bottom: 0 },
		{ left: 100, right: 0, top: 0, bottom: 0 },
		{ left: 0, right: 100, top: 0, bottom: 0 },
		{ left: 100, right: 100, top: 0, bottom: 0 },
		{ left: -100, right: 100, top: 0, bottom: 0 },
		{ left: 100, right: -100, top: 0, bottom: 0 },
		{ left: -100, right: -100, top: 0, bottom: 0 },
		{ left: -50, right: 0, top: -60, bottom: 0 },
		{ left: -418, right: 418, top: 869, bottom: 564 },
		{ left: -300, right: -200, top: -100, bottom: -100 },
		{ left: 0, right: 1, top: 0, bottom: 0 },
		{ left: 0, right: 0, top: 200, bottom: 160 },
	]) signMatrix.push({ base, p });
}
let matrixBandEmpty = 0;
for (const { base, p } of signMatrix) {
	const node = nodeRecompute(base, p);
	const band = outpaintBandAreaPx(outpaintBandPads(p), node.canvas);
	const label = `${base.width}×${base.height} 四边 ${p.left}/${p.right}/${p.top}/${p.bottom} 画布 ${node.canvas.width}×${node.canvas.height}`;
	eq(band, node.whiteArea, `${label}：带面积 = 节点那边「画布 − 裁后原图」的白区面积（逐像素同式）`);
	const allInward = ["left", "right", "top", "bottom"].every((k) => p[k] <= 0);
	if (band === 0) matrixBandEmpty += 1;
	ok((band === 0) === allInward, `${label}：带为空 ⇔ 四边没有一条向外（全 ≤0）`);
	// 带为空的两支要分开看：四边全 0 时 outpaintMaskBBox 按 GH「空遮罩→全白」口径给整块画布（0.9.1 的钉）；
	// 含负数时它返回 null —— 正是这个 null 让老代码退回 cover 兜底档，把「带其实是空的」这件事混了过去。
	if (band === 0) {
		const bbox = outpaintMaskBBox(p, node.canvas);
		const allZero = ["left", "right", "top", "bottom"].every((k) => p[k] === 0);
		if (allZero) {
			eqJson([bbox.minX, bbox.maxX, bbox.minY, bbox.maxY], [0, node.canvas.width - 1, 0, node.canvas.height - 1], `${label}：四边全 0 时 bbox = 整块画布（0.9.1 那条纯函数钉不变）`);
		} else {
			eq(bbox, null, `${label}：含负数时 outpaintMaskBBox 仍是 null（签名口径没改；R8 的修复靠在它之外算带面积）`);
		}
	}
}
eq(matrixBandEmpty, 8, "对表矩阵里「空带」的样本数（两个基准尺寸 × 全 0 / 全负 / 一轴全负 / 两轴全负 那四支）—— 样本矩阵本身别被改瘦");

/* ================= 3. R8 主案：空带 + GH 链 + 遮罩就是那条带 ⇒ 不再重绘整张 =================
   这一支用的是 NOALPHA（画板不接上游遮罩）：那才是「带为空 ⇒ 遮罩全黑」成立的那颗图。
   真图 REAL 接了 LoadImage 的 MASK，走的是 §3b 那一支，不在那里判。
   0.9.11 R2（用户验收② 明确否掉「只加 422 护栏」+ 队长采纳方案 A1）把四边全负这一支的出口从
   「422 零写入」换成【只裁不采样】：在原图上游插一枚核心 ImageCrop，把交付口改吃裁出来的那块 ⇒
   采样/VAE/贴回那条链从交付口不可达（ComfyUI 只执行输出节点的依赖闭包）⇒ 成图逐像素就是原图裁剩的那块。
   旧那批拒句断言不是删了就完事：判据事实（带面积 0、两轴带宽为 0、GH「纯白像素 < 10 换全白」的出处）
   搬进了这一发的 note，以及仍然保留的两条真拒绝（四边全 0、退化带 1–9px —— 见本节末与 §3c）。 */
section("3. 空带：四边全负 ⇒ 只裁不采样（0.9.11 R2）；四边全 0 ⇒ 仍旧写图前拒绝，一个字节都不改");

const negGeo = geom(REAL, { left: -100, right: -100, top: -100, bottom: -100 });
eqJson([negGeo.canvas.width, negGeo.canvas.height], [1848, 1848], "四边 −100 ⇒ 画布 1848×1848（0.9.9 的内扩守恒照旧，几何层不拒）");
const negGraph = clone(NOALPHA);
/* 这一支现在不抛错了 ⇒ 不许用抛错暴露松紧：换成 safePlan + 逐条钉新契约。 */
const negFrozenKeys = Object.keys(negGraph).filter((id) => /KSampler|VAESample|VAEDecode|CropRestore|GH_MaskCrop/i.test(String(negGraph[id].class_type)));
ok(negFrozenKeys.length >= 3, `夹具前提：这条 GH 链上确实有裁剪/采样/解码/贴回节点（找到 ${negFrozenKeys.length} 颗）—— 否则「它们这次不执行」这句没有内容`);
const negBeforeGraph = clone(NOALPHA);
const negBefore = bytes(negBeforeGraph);
let negPlan = null;
const negThrew = throwsAny(() => { negPlan = plan(negGraph, negGeo); });
ok(negThrew === null, `四边全负 + 裁剪节点吃画板遮罩 ⇒ 不再 422，改按只裁不采样交付（0.9.11 R2 · A1）${negThrew === null ? "" : ` —— 实得：${String(negThrew.message).slice(0, 110)}`}`);
/* 注意别写成 `?.cropFactor ?? null`：null 也会被 ?? 顶掉，那样这条断言永远「实得 null」而看不出差别。 */
ok(negPlan !== null && negPlan !== undefined && Object.prototype.hasOwnProperty.call(negPlan, "cropFactor"), "放行对象带 cropFactor 这个键（这一支显式给 null，不是漏写）");
eq(negPlan?.cropFactor, null, "这一发压根不给扩展系数：cropFactor 是 null（旧那条链不参与，就没有「按整块画布兜底」这回事）");
eqJson(negPlan?.innerCropOnly?.box, { x: 100, y: 100, width: 1848, height: 1848 }, "裁框 = 画板这次要的画布那块：从 2048×2048 里裁 1848×1848 @(100,100)（向内扩 = 把裁框在原图里挪，不是重绘）");
eqJson(negPlan?.innerCropOnly?.base, { width: 2048, height: 2048 }, "取证带上裁的基准尺寸（按 scaledSource ?? source 算裁框，不拿画布反推）");
eq(negPlan?.innerCropOnly?.cropId, OUTPAINT_INNER_CROP_INJECT_ID, "注入的裁框节点用固定 id（回执与套件按它对表）");
eqJson(negPlan?.innerCropOnly?.feed, ["57", 0], "裁的是画板当前吃的那张原图（#57 LoadImage），不是凭空造一条连线");
eq(negPlan?.innerCropOnly?.scale, 1, "这次没带 upscale ⇒ 不注入放大（裁框坐标系就是原图坐标系）");
eqJson(negPlan?.injected ?? [], [OUTPAINT_INNER_CROP_INJECT_ID], "这一支只注入裁框这一颗节点（不多注入任何一颗）");
const negCrop = negGraph[OUTPAINT_INNER_CROP_INJECT_ID];
eq(negCrop?.class_type, "ImageCrop", "注入的是核心 ImageCrop（不依赖任何第三方包；缺它那一支另有拒绝）");
has(negCrop?._meta?.title, "逐像素守恒", "注入的裁框节点标题就把守恒说出来（编辑器里打开这颗图的人看得见）");
eqJson([negCrop?.inputs?.width, negCrop?.inputs?.height, negCrop?.inputs?.x, negCrop?.inputs?.y], [1848, 1848, 100, 100], "核心 ImageCrop 的 width/height/x/y 按裁框写死");
eqJson(negCrop?.inputs?.image, ["57", 0], "裁框直接吃原图那一颗的输出");
eqJson(negGraph["46"]?.inputs?.images, [OUTPAINT_INNER_CROP_INJECT_ID, 0], "交付口 #46.images 改吃裁出来的那块 —— 这一步才是「成图逐像素 = 原图」的构造保证");
const negReach = closureOf(negGraph, outpaintDeliveryImageSlots(negGraph).map((slot) => slot.id));
ok(negFrozenKeys.every((id) => negReach.has(id) === false), "裁剪/采样/解码/贴回这些节点从交付口不可达 ⇒ ComfyUI 压根不执行它们（不是插件声称剪掉，是那条链这次没在输出闭包里）");
const negChangedKeys = Object.keys(negGraph).filter((id) => JSON.stringify(negBeforeGraph[id] ?? null) !== JSON.stringify(negGraph[id])).sort();
eqJson(negChangedKeys, ["46", OUTPAINT_INNER_CROP_INJECT_ID].sort(), "整个图只动了两处：交付口那一根线 + 新注入的裁框节点（作者那条链一个字节没改）");
ok(negGraph["dsh_outpaint_mask"] === undefined, "这一支没带客户端蒙版 ⇒ 不注入蒙版节点（这一发的守恒不靠蒙版，也不靠遮罩凑巧有白区）");
eq(negGraph["49"]?.inputs?.["遮罩"] === undefined, true, "画板的遮罩输入照旧空着：只裁不采样这一支不碰 GH 那条链的遮罩");
const negNotes = (negPlan?.notes ?? []).filter((n) => n.includes("只裁不采样"));
eq(negNotes.length, 1, "只留恰好一条 note 说明这一发到底怎么跑");
/* 守恒那句在 note 里说的是「成图逐像素就是那张原图被裁出来的那块」—— 直接钉这句话，
   比钉一个抽象名词更能防「把守恒偷偷改成大概守恒」。 */
for (const needle of ["向内扩", "只裁不采样", "成图逐像素就是那张原图被裁出来的那块", "不产生新内容", `≥${GH_MASK_WHITE_FLOOR}px`, "#46.images", "蒙版档不受这条限制", "2048×2048", "1848×1848", "不可达"]) has(negNotes[0], needle, `note 把做法、判据与代价写清（缺「${needle}」）`);
ok(!negNotes[0].includes("整块画布兜底"), "note 不说「按整画布重绘」这种反话：这一发根本没进那条链");
eq(negPlan?.written?.length, 2, "written 恰好两行：写裁框读数 + 改交付口接线（写了什么就只 these 两处）");
/* 0.9.11 R2：纯内向 + 用户在卡片里画了蒙版 ⇒ 不许静默丢蒙版，也不许落 cover 冒充守恒（队长裁定）。
   蒙版接管遮罩那一支（下面 keepOff 之后）仍旧按蒙版语义跑，且 note 把守恒范围写准。 */
const axisNegGeo = geom(REAL, { left: -300, right: -200, top: -100, bottom: -100 });
const axisNegGraph = clone(NOALPHA);
const axisNegPlan = safePlan("轴向不平衡的全负（−300/−200/−100/−100，画布 1548×1848）", () => plan(axisNegGraph, axisNegGeo));
eqJson([axisNegGeo.canvas.width, axisNegGeo.canvas.height], [1548, 1848], "夹具：这一格的画布是 1548×1848");
eqJson(axisNegPlan?.innerCropOnly?.box, { x: 300, y: 100, width: 1548, height: 1848 }, "各边不同也照样挪裁框：x=300、1548×1848 = 这次的画布（不是只有对称那一格走得通）");
eqJson(axisNegGraph["46"]?.inputs?.images, [OUTPAINT_INNER_CROP_INJECT_ID, 0], "这一格同样把交付口改吃裁框");
eqJson(outpaintInnerCropBox({ left: -300, right: -200, top: -100, bottom: -100 }, { width: 2048, height: 2048 }), { x: 300, y: 100, width: 1548, height: 1848 }, "纯函数 outpaintInnerCropBox 与上面那次注入逐值对表（裁框算法只有一份）");

const zeroGeo = geom(REAL, { left: 0, right: 0, top: 0, bottom: 0 });
const zeroErr = throwsKit(() => plan(clone(NOALPHA), zeroGeo));
ok(zeroErr !== null, "四边全 0（等于不扩）在 GH 链上也拒绝：遮罩同样为空 ⇒ 成片同样整张重绘，不该静默");
has(zeroErr?.message, "左 0 / 右 0 / 上 0 / 下 0", "全 0 那一支的拒句把四边原样念出来（与全负那一支措辞可分辨）");
/* 0.9.11 R2 把这条拒绝【留着】的理由写进源码注释：四边全 0 压根不是向内裁（没有一条边是负的），
   在这种链上它只会得到一张「按整块画布重绘」的成片；拒比把原图默默还回去诚实。 */
has(zeroErr?.message, "三条出路", "全 0 这一支仍旧给得出路（0.9.11 R2 之后它不再被只裁不采样接管，判据与文案都没被冲掉）");
has(zeroErr?.message, "遮罩裁剪V2.py:211-213", "0.9.10 那句机制出处在全 0 这一支还在（换白那一步才是病根）");
eq(zeroErr?.statusCode, 422, "全 0 这一支的出口仍是外补能力档的 422（只裁不采样只接管「至少一条边为负」那一支）");

/* keepKit=false（插件不保留 GH 三件套）那一档以前也撞这条 422：换白发生在作者那条链上，不是插件写了才成立。
   0.9.11 R2 之后它同样走只裁不采样 —— 而且更干净：交付口一改，那三件套在不在都不影响成图逐像素是原图。 */
const keepOffGraph = clone(NOALPHA);
const keepOffPlan = safePlan("keepKit=false + 四边全负", () => plan(keepOffGraph, negGeo, { keepKit: false }));
eqJson(keepOffPlan?.innerCropOnly?.box, { x: 100, y: 100, width: 1848, height: 1848 }, "keepKit=false 同样按只裁不采样交付（裁框与那一格对称全负一致）");
eqJson(keepOffGraph["46"]?.inputs?.images, [OUTPAINT_INNER_CROP_INJECT_ID, 0], "keepKit=false 时交付口也改吃裁框：换白那件事不再有机会发生");
const maskErr = throwsKit(() => plan(clone(REAL), negGeo, { maskRef: "mask_up.png" }));
eq(maskErr, null, "带客户端蒙版时不套这条限制：遮罩由蒙版接管（2b) 那条拒绝管它）");
const maskGraph = clone(REAL);
const maskPlan = plan(maskGraph, negGeo, { maskRef: "mask_up.png" });
eq(maskPlan.cropFactor.mode, "cover", "蒙版档仍走整画布兜底系数（遮罩来源不是画板那条带 —— 这条 note 说的是真话）");
/* 0.9.11 R2：这句话原来含糊（「原图区不再逐像素守恒」会被读成「整张都不是原图了」）。
   GH_CropRestore 是按遮罩贴回的：遮罩为黑处留原图。所以守恒范围 = 蒙版之外那一圈，必须写准。 */
has(maskPlan.cropFactor.note, "这次遮罩来自你在扩图卡片里画的那张", "cover note 点名蒙版这一支（不是把负边距当理由）");
has(maskPlan.cropFactor.note, "GH_CropRestore", "note 点名贴回那一步的类别（守恒是按遮罩贴回构造出来的，不是空口保证）");
has(maskPlan.cropFactor.note, "遮罩为黑处留原图", "note 写准守恒范围：蒙版之外那一圈是逐像素守恒的");
has(maskPlan.cropFactor.note, "不是「整张都不守恒」", "旧那句失真的写法在这一轮改掉，并且钉住不再回来");
has(maskPlan.cropFactor.note, "0.9.11 R2", "note 点名是哪一轮把这句写准的（回执看得出改动来历）");
eq(maskGraph["dsh_outpaint_mask"] !== undefined, true, "纯内向 + 客户端蒙版 ⇒ 蒙版节点照旧注入（不许为了走只裁不采样把用户画的蒙版静默丢掉）");
/* 0.9.11 复测② D6（队长 2026-12-24）改钉：visual 档的向内裁现在由画板上游预裁兑现 ⇒ 遮罩按【同一个裁框】走核心
   `CropMask` 跟上（否则蒙版与原图错位 —— 与 0.9.9 在 core-pad 档钉的「CropMask 同框」同一口径）。
   蒙版节点本身照旧注入（上面那条钉没动），语义仍是「按蒙版局部重绘」，不冒充整张守恒。 */
eqJson(maskGraph["49"]?.inputs?.["遮罩"], ["dsh_outpaint_crop_mask", 0], "D6：蒙版仍接进画板的遮罩输入，只是按同一个 box 走核心 CropMask 与原图对齐（旧口径 dsh_outpaint_mask.1 是 visual 档不预裁那一阵子的形状）");
eq(maskPlan.notes.filter((n) => n.includes("不按空带拒绝")).length, 0, "蒙版顶掉上游遮罩 ⇒ §3b 那条 note 也不印（两条出口互斥，不叠印）");

/* ---- 3b. t23 F-R8-1 → t25 F-R8-5：画板遮罩接自上游时，白区【不是没有】要拿证据 ----
   真图 REAL 的 #49 遮罩 ← #57 LoadImage.MASK，出厂那颗 Qwen 2.1 无痕扩图正是这种接法（store/index.json 还把 57.image
   绑成 image_name）。LoadImage 的 MASK = 1−alpha：原图不带 alpha、或 alpha 全是 255 ⇒ MASK 整幅全黑（无 alpha 时只有
   64×64）⇒ GH 遮罩裁剪把空遮罩换成全白 ⇒ 整画布重绘 ⇒ 需求⑧ 在出厂条目上必然踩到（t24 复审 F-R8-5 + 队长裁定）。
   所以这一支不再无条件放行：证据（全透明像素 ≥ 下限）在 ⇒ 放行 + note；证据说没有 / 取不到 ⇒ 422 零写入。
   上游不是 LoadImage 的 MASK 出参（下面 MASKSRC 那一支）仍旧放行：那种白区不来自原图 alpha，插件没有取证路。 */
section("3b. 遮罩接自上游：LoadImage 那一支要正向证据（没证据=拒），别的上游仍旧放行 + note");
/* (a) 运行侧没把证据递进来 ⇒ 保守：拒。这条是 t25 的默认口径 —— 插件不替「大概有 alpha」放行。 */
const noEvGraph = clone(REAL);
const noEvBefore = bytes(noEvGraph);
const noEvErr = throwsKit(() => plan(noEvGraph, negGeo));
ok(noEvErr !== null, "上游遮罩是 LoadImage 的 MASK + 没有取证 ⇒ 拒绝（不假放行）");
has(noEvErr?.message, "没有可用的透明像素", "拒句说的是「没有可用的透明像素」，不是笼统的「遮罩为空」");
has(noEvErr?.message, "按保守处理，不假放行", "取不到证据这一支的口径写进拒句（F-R8-5：不确定 = 不放行）");
has(noEvErr?.message, "运行侧没有把证据递进来", "拒句如实说证据为什么缺（不是假装数过）");
has(noEvErr?.message, "整幅全黑", "机制写实：这种图的 MASK 是整幅全黑");
has(noEvErr?.message, "64×64 全黑", "不带 alpha 那一路连尺寸都摆出来（ComfyUI nodes.py:1771）");
has(noEvErr?.message, "alpha 全是 255", "「有 alpha 通道」不等于遮罩有白区：F-R8-5 的正身写进拒句");
has(noEvErr?.message, "把 alpha 解码数过才下这个判断", "拒句说清判断是数出来的，不是看 color type 猜的");
has(noEvErr?.message, "遮罩裁剪V2.py:211-213", "出处还在（空遮罩被换成全白那一步）");
has(noEvErr?.message, "nodes.py:1761-1772", "LoadImage 那一步的出处也在");
has(noEvErr?.message, "三条出路", "拒句给得出路（与 0.9.9 预裁那两条同一口径）");
for (const way of ["① ", "② ", "③ "]) ok(noEvErr?.message?.includes(way), `三条出路分条列出（缺 ${way}）`);
has(noEvErr?.message, "确有透明像素的 PNG", "出路② 是「换一张真有透明像素的 PNG」，不是劝人别用这条链");
eq(noEvErr?.detail?.got?.maskAlpha, null, "取证里如实带 maskAlpha:null");
eq(noEvErr?.detail?.got?.transparentPixels, null, "取证里如实带 transparentPixels:null（没数过就不编数）");
eqJson(noEvErr?.detail?.got?.boardMask, { input: "遮罩", id: "57", slot: 1, plugin: false, class: "LoadImage" }, "取证里带上那根上游遮罩线：卡片能显示「为什么这颗被拦、那颗放行」");
eq(bytes(noEvGraph), noEvBefore, "这一支同样写在图之前 —— 那张图一个字节都没被改（验收① 的零写入）");
/* (b) 证据说这张原图压根没有全透明像素（含 RGBA 但 alpha 全 255 那种）⇒ 拒 */
const opaqueErr = throwsKit(() => plan(clone(REAL), negGeo, { maskAlphaEvidence: { pixels: 0, filename: "run-opaque.png", source: "本地原图", reason: null } }));
ok(opaqueErr !== null, "证据 = 0 个全透明像素 ⇒ 拒绝（RGBA 全不透明也在这一支，队长裁定的那一层）");
has(opaqueErr?.message, "全透明像素只有 0 个", "拒句把数到的数字念出来");
has(opaqueErr?.message, "run-opaque.png", "拒句点名是按哪张图取的证（不是抽象的「原图」）");
eq(opaqueErr?.detail?.got?.transparentPixels, 0, "取证带上数到的 0");
eqJson(opaqueErr?.detail?.got?.maskAlpha, { pixels: 0, filename: "run-opaque.png", source: "本地原图", reason: null }, "取证把整份证据原样带回（哪张图、从哪取的）");
const fewErr = throwsKit(() => plan(clone(REAL), negGeo, { maskAlphaEvidence: { pixels: GH_MASK_WHITE_FLOOR - 1, filename: "few.png", source: "本地原图", reason: null } }));
ok(fewErr !== null, `只有 ${GH_MASK_WHITE_FLOOR - 1} 个全透明像素（< 下限）⇒ 仍旧拒：与 GH「纯白像素总数 < 10 就换全白」同口径`);
/* 边界：恰好等于下限 ⇒ 放行（>= 这一侧含等号，与 GH 的 < 正好互补，不留缝） */
/* 这一格【不许靠抛错来暴露】：把放行阈值悄悄改成 > 时，套件要红一条断言，而不是整轮崩在半路。 */
let floorPlan = null;
const floorErr = throwsAny(() => { floorPlan = plan(clone(REAL), negGeo, { maskAlphaEvidence: { pixels: GH_MASK_WHITE_FLOOR, filename: "edge.png", source: "本地原图", reason: null } }); });
ok(floorErr === null, `证据恰好 = ${GH_MASK_WHITE_FLOOR} 个 ⇒ 放行（判据是 ≥，与 GH 的 <10 互补不留缝）${floorErr ? ` —— 实得：${String(floorErr.message).slice(0, 90)}` : ""}`);
eq(floorPlan === null ? "throw" : floorPlan.notes.filter((n) => n.includes("不按空带拒绝")).length, 1, `证据恰好 = ${GH_MASK_WHITE_FLOOR} 个 ⇒ 只留恰好一条 note`);
/* (c) 证据充分 ⇒ 放行 + note 把取证数字摆出来（这一支就是「按 alpha 那块重绘」的合法用法） */
const alphaPlan = safePlan("证据充分（4096 个透明像素）", () => plan(clone(REAL), negGeo, { maskAlphaEvidence: { pixels: 4096, filename: "run-alpha.png", source: "ComfyUI /view", reason: null } }));
const alphaNotes = alphaPlan.notes.filter((n) => n.includes("不按空带拒绝"));
eq(alphaNotes.length, 1, "上游遮罩是 LoadImage 的 MASK + 证据充分 ⇒ 不抛错，只留恰好一条 note（F-R8-1 那层保护还在）");
has(alphaNotes[0], "画板 49 的「遮罩」接的是上游 57（LoadImage 的 MASK 出参）", "note 点名是哪根线、哪个上游节点");
has(alphaNotes[0], "run-alpha.png", "note 点名是按哪张图取的证");
has(alphaNotes[0], "全透明像素 4096 个 ≥ 10", "note 把数到的数字与下限一起摆出来（放行不是空口）");
has(alphaNotes[0], "1−alpha", "机制写实：MASK = 1−alpha ⇒ 白=透明处");
has(alphaNotes[0], "nodes.py:1761-1772", "出处写实（不再是那条只讲画板的 64×64 句）");
has(alphaNotes[0], "0.9.10 t23 F-R8-1 / t25 F-R8-5", "note 点名这两轮的出处（回执看得出是哪一轮改的）");
has(alphaNotes[0], "这条 R8 链在这颗图上不成立", "note 明说「空带⇒换全白⇒整张重绘」这条链在这里断了");
has(alphaNotes[0], "重绘区完全由 57 那张遮罩决定", "代价换一种说法：重绘区跟遮罩走，不是「四边外补」");
ok(!alphaPlan.notes.some((n) => n.includes("三条出路")), "note 不是拒句：不带「三条出路」那套（两种出口措辞必须可分辨）");
ok(!alphaPlan.notes.some((n) => n.includes("成图里一个原图像素都不留")), "同上：拒句里那句严重判断不混进 note");
eq(alphaPlan.cropFactor.mode, "pads", "这一支仍走 pads 档：不把系数抬到整画布兜底档（抬上去 = 替用户重绘整张，毁掉按 alpha 重绘的意图）");
has(alphaPlan.cropFactor.note, "遮罩来源", "cropFactor.note 也点名遮罩来源（回执不会把这里的 bbox 说成节点实际窗口）");
has(alphaPlan.cropFactor.note, "节点实际的裁剪窗口", "note 说清这里算出的 bbox / 裁剪框只是按带反推的对照值");
has(alphaPlan.cropFactor.note, "不抬到整画布那档", "note 说明为什么不给兜底系数");
/* (d) 卡片首帧那张四边全 0 的占位表：在出厂条目（画板遮罩接 LoadImage）上【也要拦】—— 队长裁定不能被 note 掩盖 */
const zeroNoEvGraph = clone(REAL);
const zeroNoEvBefore = bytes(zeroNoEvGraph);
const zeroNoEvErr = throwsKit(() => plan(zeroNoEvGraph, zeroGeo));
ok(zeroNoEvErr !== null, "四边全 0 + 上游 LoadImage 遮罩 + 没有证据 ⇒ 拒（以前 t23 这一支无条件放行，出厂条目上就是需求⑧ 的现场）");
has(zeroNoEvErr?.message, "左 0 / 右 0 / 上 0 / 下 0", "全 0 那一支把四边原样念出来");
eq(bytes(zeroNoEvGraph), zeroNoEvBefore, "全 0 这一支的拒绝也是零写入");
const zeroAlphaPlan = safePlan("四边全 0 但证据充分", () => plan(clone(REAL), zeroGeo, { maskAlphaEvidence: { pixels: 1024, filename: "zero-alpha.png", source: "本地原图", reason: null } }));
eq(zeroAlphaPlan.notes.filter((n) => n.includes("不按空带拒绝")).length, 1, "四边全 0 但证据充分 ⇒ 仍旧放行（不是一刀切把「全 0」当 bug）");
/* (e) 上游不是 LoadImage 的 MASK 出参（枚 LoadImageMask）⇒ 放行 + note，t23 那一支没被 t25 收走 */
const srcNotes = plan(clone(MASKSRC), negGeo).notes.filter((n) => n.includes("不按空带拒绝"));
eq(srcNotes.length, 1, "上游是 LoadImageMask（白区不来自原图 alpha）⇒ 放行，不套这条硬拦");
has(srcNotes[0], "接的是上游 900（LoadImageMask）", "note 点名那根线的上游节点与类别");
has(srcNotes[0], "不是 LoadImage 的 MASK 出参", "note 说清为什么这一支不取证");
has(srcNotes[0], "没有可解码的取证路", "note 承认插件证明不了白区存在（不许假装安全）");
has(srcNotes[0], "后果请自己担", "note 把「那张遮罩若全黑仍旧整张重绘」的后果交回用户");
has(srcNotes[0], "外补画板（可视化）.py:167-168", "这一支引的正是画板合成遮罩那一步的出处（F-R8-3 说的那句串档，在这一支是对的）");
has(srcNotes[0], "0.9.10 t25 F-R8-5", "note 点名本轮出处");
ok(!srcNotes.some((n) => n.includes("alpha 全是 255")), "这一支不谈 alpha（谈了就是串档：那颗遮罩跟原图 alpha 无关）");
eq(plan(clone(MASKSRC), negGeo, { maskAlphaEvidence: { pixels: 0, filename: "irrelevant.png", source: "本地原图", reason: null } }).notes.filter((n) => n.includes("不按空带拒绝")).length, 1, "上游不是 LoadImage 时，插件递来的 alpha 证据不参与这一支的判断");

/* ---- 3c. t23 F-R8-2：canvas=null（原图尺寸取不到）不再能绕过这条护栏 ----
   t12 探针 E 行的事实：全负 / 全 0 / 按比例这三行在拿不到原图尺寸时 canvas=null，
   而 t6 的护栏把 canvas!==null 写进了条件里 ⇒ 这一整支以前静默通过（written=18，一个字节都写了）。 */
section("3c. canvas=null 时「两轴带宽为 0」仍旧拒；面积<10px 那一支保留画布前提");
const noSrcGeo = (margins) => {
	const kit = detectOutpaintKit(NOALPHA);
	return resolveOutpaintGeometry({ margins, board: boardOf(kit, NOALPHA), encoderClass: kit.encoderClass, snap: 0 }).geometry;
};
const geoNoSrc = noSrcGeo({ left: -100, right: -100, top: -100, bottom: -100 });
eq(geoNoSrc.canvas, null, "夹具前提：拿不到原图尺寸 ⇒ canvas=null（t12 探针 E 行，这一支以前整条护栏被绕过）");
const noSrcErr = throwsKit(() => plan(clone(NOALPHA), geoNoSrc));
/* 0.9.11 R2：这一支现在归【只裁不采样的拒绝】管 —— 判据仍然是「两轴带宽为 0」这件事本身，
   但拒的理由换成了「裁框的 x/y/width/height 算不出来」。F-R8-2 的那层意思一个字没丢：
   拿不到原图尺寸不能变成放行，也不能变成「把负边距夹成 0」。 */
ok(noSrcErr !== null, "canvas=null（原图尺寸取不到）+ 四边全负 ⇒ 仍旧拒绝：裁框算不出来就只能拒（0.9.11 R2 保留的真拒绝之一）");
has(noSrcErr?.message, "读不出原图尺寸", "拒句说的是真判据：向内裁要按原图像素算裁框，尺寸取不到就裁不出（不是「带宽为 0」那句外补口径）");
has(noSrcErr?.message, "sourceWidth/sourceHeight", "拒句把出路写具体：让尺寸读得出（image_path 指真图，或带上 sourceWidth/sourceHeight）");
has(noSrcErr?.message, "也不把负边距夹成 0 蒙混", "口径照旧：既不重绘整张，也不夹成 0 冒充成功（0.9.9 缺陷 D7 的成因不复活）");
eq(noSrcErr?.detail?.got?.bandZeroOnBothAxes, true, "取证里带上这一支真正的判据（0.9.10 F-R8-2 那条事实仍在错误对象里）");
eqJson(noSrcErr?.detail?.got?.bandPads, { left: 0, right: 0, top: 0, bottom: 0 }, "取证带上向外的带（这一支四条边都是 0）");
eq(noSrcErr?.detail?.got?.canvas, null, "取证里如实带 canvas:null");
eq(noSrcErr?.statusCode, 422, "向内裁的拒绝走同一个外补能力档出口（卡片/模型读得到中文）");
const noSrcGraph = clone(NOALPHA);
const noSrcBefore = bytes(noSrcGraph);
throwsKit(() => plan(noSrcGraph, geoNoSrc));
eq(bytes(noSrcGraph), noSrcBefore, "这一支的拒绝同样不动那张图一个字节（只裁不采样也不是「先改图再报错」）");
const geoNoSrcSliver = noSrcGeo({ left: 0, right: 1, top: 0, bottom: 0 });
eq(geoNoSrcSliver.canvas, null, "夹具前提：只向外 1px 的这一支同样没有画布数字");
eq(throwsKit(() => plan(clone(NOALPHA), geoNoSrcSliver)), null, "带不为 0、只是面积算不出 ⇒ 不拒：<10px 那一支保留画布前提（F-R8-2 的收口只在不靠画布那一支，不顺手扩大拒绝面）");
/* <10px 那一支本身还在：带很小但画布算得出 ⇒ 照旧按面积拒，措辞也仍是面积那句（两条判据各说各的）。 */
const tinyKit = detectOutpaintKit(NOALPHA);
const tinyGeo = resolveOutpaintGeometry({ margins: { left: 0, right: 1, top: 0, bottom: 0 }, sourceWidth: 4, sourceHeight: 3, board: boardOf(tinyKit, NOALPHA), encoderClass: tinyKit.encoderClass, snap: 0 }).geometry;
eqJson([tinyGeo.canvas?.width, tinyGeo.canvas?.height], [5, 3], "夹具：4×3 的原图 + 向右 1px ⇒ 画布 5×3（这一支画布算得出）");
eq(outpaintBandAreaPx(outpaintBandPads(tinyGeo.padsPx), tinyGeo.canvas), 3, "带面积 = 3px（小于 GH 的 10 像素下限）");
const tinyErr = throwsKit(() => plan(clone(NOALPHA), tinyGeo));
ok(tinyErr !== null, "带面积 3px < 10px ⇒ 仍旧拒绝（白像素不够，节点那边同样会换成全白）");
has(tinyErr?.message, "外补带面积 3px < 10px", "这一支的措辞仍是面积那句（与「两轴带宽为 0」那支可分辨，两条判据不互相顶替）");

/* 非 GH 链（画板不喂裁剪节点）不吃这条限制：core-pad 档的内扩由 0.9.9 那套预裁管。 */
const coreGraph = () => ({
	"10": { class_type: "LoadImage", inputs: { image: "src.png", upload: "image" }, _meta: { title: "原图" } },
	"20": { class_type: "ImagePadKJ", inputs: { image: ["10", 0], left: 0, right: 0, top: 0, bottom: 0, extra_padding: 0, pad_mode: "color", color: "#808080" }, _meta: { title: "画板" } },
	"21": { class_type: "GetImageSize", inputs: { image: ["20", 0] } },
	"30": { class_type: "MyConditioning", inputs: { image: ["20", 0], width: ["21", 0], height: ["21", 1] } },
});
const coreKit = detectOutpaintKit(coreGraph());
eq(coreKit.cropId, null, "core-pad 夹具没有 GH 裁剪节点（这条拒绝的条件不成立）");
const coreGeo = resolveOutpaintGeometry({ margins: { left: -76, right: 40, top: -120, bottom: 28 }, sourceWidth: 800, sourceHeight: 600, board: boardOf(coreKit, coreGraph()), snap: 0 }).geometry;
const corePlan = plan(coreGraph(), coreGeo, { cropNodeReady: true });
eq(corePlan.cropFactor, null, "没有 GH 裁剪节点就没有 cropFactor 这一档（整个键是 null）：0.9.9 的内扩路径一字未动");

/* ================= 3e. 1.0.0 t6 · F-A1 / F-A2 / F-A3：机制句出处、取证分因、上游出参点名 ================= */
section("3e. 1.0.0 t6 F-A1/F-A2/F-A3：机制句按画板档位分叉；取证分「取不到」与「没跑」；LoadImage 0 号出参点名 slot");

/* F-A1：修前四处 note（提交两支 + 预览两支）都写死 外补画板（可视化）.py:167-168，core-pad / extend-canvas
   照抄就是引错节点（docs/0.9.10-review-r8-alpha.md §4）。判据：孤海那句只出现在孤海档位。 */
has(outpaintBoardMaskMechanismClause("visual"), "外补画板（可视化）.py:167-168", "visual 档仍旧引那条脚本（0.9.10 的钉 :406 靠这一句保活）");
for (const ghVariant of ["direction", "target-wh", "ratio-dir"]) {
	eq(outpaintBoardMaskMechanismClause(ghVariant), outpaintBoardMaskMechanismClause("visual"), `${ghVariant} 也是孤海那几块画板，机制句与 visual 同一句（分叉只分档位族，不制造第三种措辞）`);
}
has(outpaintBoardMaskMechanismClause("core-pad"), "ImagePadKJ", "core-pad 档点名它自己的画板族");
ok(!outpaintBoardMaskMechanismClause("core-pad").includes("外补画板"), "core-pad 不再引孤海那行（F-A1 的病灶就是这一句串档）");
has(outpaintBoardMaskMechanismClause("core-pad"), "同一圈 pads", "core-pad 说的是「图像与遮罩一起扩边」这条真机制，不是只换个文件名");
has(outpaintBoardMaskMechanismClause("extend-canvas"), "ExtendCanvasV2", "extend-canvas 同理点名自己那族");
ok(!outpaintBoardMaskMechanismClause("extend-canvas").includes("外补画板"), "extend-canvas 也不引孤海那行");
has(outpaintBoardMaskMechanismClause("unknown"), "认不出来", "陌生画板类：不猜机制，也不引出处");
for (const v of ["core-pad", "extend-canvas", "unknown"]) {
	ok(!/\b\.py:\d/.test(outpaintBoardMaskMechanismClause(v)), `${v} 那句不带 文件:行号（三方包的行号比本仓漂得快，1.0.0 t6 的纪律）`);
}

/* F-A3：LoadImage 有两个出参，接错 0 号（RGB）时用户得看得出来，插件也不把它当取证路。 */
eq(outpaintBoardMaskUpstreamShown({ class: "LoadImage", slot: 1 }), "LoadImage 的 MASK 出参", "1 号出参 = MASK（= 1−alpha）这一支的点名不变");
has(outpaintBoardMaskUpstreamShown({ class: "LoadImage", slot: 0 }), "0 号出参", "0 号出参要点名（F-A3：以前只报类别，看不出接错了哪颗出参）");
has(outpaintBoardMaskUpstreamShown({ class: "LoadImage", slot: 0 }), "不是 1 号 MASK 出参", "同时说清它不是取证认的那颗出参");
eq(outpaintBoardMaskUpstreamShown({ class: "LoadImageMask", slot: 0 }), "LoadImageMask", "别的遮罩生产者仍旧只报类别（0.9.10 的钉 :402 那句靠它）");
eq(outpaintBoardMaskUpstreamShown({ class: "", slot: 0 }), "类别未知", "类别读不出时不编");
eq(outpaintBoardMaskUpstreamShown(null), "类别未知", "没有那根线也不炸");

/* F-A2：取证跑过但取不到（有 source/reason）与压根没跑（evidence=null）两种真因要能分辨，出路也不同。
   边距用的是 §3 那一组四边全负 ⇒ 外补带为空，这一支才轮得到取证判断（混号那组有带，根本不进这里）。 */
const fa2Geo = geom(REAL, { left: -100, right: -100, top: -100, bottom: -100 });
const fa2Remote = throwsKit(() => plan(clone(REAL), fa2Geo, { maskAlphaEvidence: { pixels: null, filename: "gone.png", source: "ComfyUI /view", reason: "404 Not Found" } }));
has(fa2Remote?.message, "走的是【ComfyUI /view】这一路", "F-A2：点名这次取证走的是哪条路（本地读 / /view 两种出路不同）");
has(fa2Remote?.message, "404 Not Found", "把 runtime 填的 reason 原样递给用户（不是糊成一句「取不到」）");
has(fa2Remote?.message, "不是「图里没有透明像素」", "关键区分：取不到字节 ≠ 数过之后没有白区");
has(fa2Remote?.message, "把原图重新提交一次", "这一支的可执行出路（换文件路径 / 重传），不是只会劝人换图");
const fa2Decoded = throwsKit(() => plan(clone(REAL), fa2Geo, { maskAlphaEvidence: { pixels: null, filename: "odd.png", source: "本地原图", reason: null } }));
has(fa2Decoded?.message, "解码不出可用的 alpha", "reason 缺席时给得出具体那一步（字节读到了但解不出 alpha）");
const fa2NoRun = throwsKit(() => plan(clone(REAL), fa2Geo));
has(fa2NoRun?.message, "运行侧没有把证据递进来", "0.9.10 那句钉【不撤】：这一支的措辞仍在（改的是分因，不是删旧口径）");
has(fa2NoRun?.message, "取证没跑起来", "F-A2：这一支明确是「没跑取证」，与上面那两支可分辨");
for (const way of ["① ", "② ", "③ "]) ok(fa2NoRun?.message?.includes(way), "三条出路照旧分条列出（F-A2 没有把它们挤掉，缺 " + way + "）");

/* F-A1 的行为级：core-pad 画板 + GH 遮罩裁剪这条混链上，那句机制note 不能再引孤海。 */
const COREGH = (() => {
	const g = clone(REAL);
	g["49"] = {
		class_type: "ImagePadKJ",
		inputs: { image: g["49"].inputs["图像"], mask: ["901", 0], left: 0, right: 0, top: 0, bottom: 0, extra_padding: 0, pad_mode: "color", color: "#808080" },
		_meta: { title: "core-pad 画板" },
	};
	g["901"] = { class_type: "LoadImageMask", inputs: { image: "author-mask.png", channel: "red" }, _meta: { title: "作者接的遮罩" } };
	return g;
})();
const coreghKit = detectOutpaintKit(COREGH);
eq(coreghKit.boards.find((b) => b.id === coreghKit.boardId)?.variant ?? null, "core-pad", "夹具确实被判成 core-pad 档（不然这段测不到 F-A1）");
ok(coreghKit.cropId !== null, "夹具留着 GH 遮罩裁剪（混链：core-pad 画板喂 GH 裁剪）");
const coreghBoard = boardOf(coreghKit, COREGH);
const coreghGeo = resolveOutpaintGeometry({ margins: { left: -100, right: -100, top: -100, bottom: -100 }, sourceWidth: 2048, sourceHeight: 2048, board: coreghBoard, encoderClass: coreghKit.encoderClass, snap: 0, cropKeepMin: 1 }).geometry;
const coreghNotes = safePlan("core-pad 混链放行", () => plan(clone(COREGH), coreghGeo, { cropNodeReady: true })).notes.filter((n) => n.includes("不按空带拒绝"));
eq(coreghNotes.length, 1, "core-pad 混链仍旧放行 + 一条如实 note（放行决定没被 F-A1 改动，改的只是出处）");
const coreghNote = coreghNotes[0] ?? "";
ok(!coreghNote.includes("外补画板（可视化）"), "这一支不再引孤海那行（F-A1 的病根：用户照那句去翻源码会翻到不相干的节点）");
has(coreghNote, "ImagePadKJ", "note 点名这颗画板自己的族名");
has(coreghNote, "同一圈 pads", "core-pad 那一支说的是「图像与遮罩一起扩边」，不是孤海那条合成遮罩");
/* F-A3 行为级：把画板遮槽接到 LoadImage 的 0 号出参。 */
const SLOT0 = (() => { const g = clone(REAL); g["49"].inputs["遮罩"] = ["57", 0]; return g; })();
const slot0Notes = safePlan("0 号出参那一支放行", () => plan(clone(SLOT0), geom(SLOT0, { left: -100, right: -100, top: -100, bottom: -100 }))).notes.filter((n) => n.includes("不按空带拒绝"));
eq(slot0Notes.length, 1, "接 0 号出参仍旧放行（这一支没有可解码的取证路，插件不硬拒）");
const slot0Note = slot0Notes[0] ?? "";
has(slot0Note, "0 号出参", "F-A3：note 点名接的是哪颗出参（以前只写「LoadImage」，看不出接错）");
has(slot0Note, "不是 1 号 MASK 出参", "顺带说清插件为什么不拿它取证");

/* 源码自证：机制句只有一份取句，四处 note 都从它取（裂成两份就会漂）。 */
eq(LIB_SRC.split("outpaintBoardMaskMechanismClause(").length - 1, 4, "一份定义 + 三处调用（提交一支 + 预览两支）——同一条机制不许写两份");
eq(LIB_SRC.split("outpaintBoardMaskUpstreamShown(").length - 1, 3, "一份定义 + 两处调用（提交一支 + 预览一支的上游点名）");
const ghCiteLines = LIB_SRC.split("\n").filter((l) => l.includes("外补画板（可视化）.py:167-168"));
eq(ghCiteLines.length, 3, "孤海那行号只剩三处：机制句取句（visual 档）+ 两条解释性注释；四处 note 里写死的旧写法已清");
ok(!ghCiteLines.some((l) => /notes\.push|lenientNotes\.push/.test(l)), "F-A1：那行号不再出现在任何一条 note 的 push 语句上（core-pad / extend-canvas 照抄就是引错节点）");
ok(ghCiteLines.some((l) => l.includes('return "画板那一步是')), "机制句取句里留着孤海出处（visual 档：0.9.10 的钉 :406 靠它，没被顺手清掉）");
ok(LIB_SRC.indexOf("export function outpaintBoardMaskMechanismClause") < LIB_SRC.indexOf("if (maskFromUpstream) {"), "机制句取句定义在护栏之前（调用点在后，读代码的顺序与执行顺序一致）");

/* ================= 4. 带存在（混号）⇒ 系数按真实那条带算，不退回兜底档 ================= */
section("4. 带存在（向内+向外混号）：bbox/系数落在向外的带上，原图区守恒");

const liveGeo = geom(REAL, { left: -418, right: 418, top: 869, bottom: 564 });
eqJson([liveGeo.canvas.width, liveGeo.canvas.height], [2048, 3481], "作者那颗画板的四边（−418/418/869/564）⇒ 画布 2048×3481");
const liveGraph = clone(REAL);
const livePlan = plan(liveGraph, liveGeo);
eq(livePlan.cropFactor.mode, "pads", "混号但带非空 ⇒ 走 pads 档（以前这里退回 cover，系数给成 3481 那种荒谬值）");
eq(livePlan.cropFactor.bandAreaPx, 3790848, "带面积与节点复算一致（3,790,848 px）");
eqJson(livePlan.cropFactor.bandPads, { left: 0, right: 418, top: 869, bottom: 564 }, "cropFactor 里带上向外的带（回执与测试能对上）");
eqJson([livePlan.cropFactor.bboxWidth, livePlan.cropFactor.bboxHeight], [2048, 3481], "这条带横跨整块画布（左右上下都有向外）⇒ bbox = 画布");
eqKeys(livePlan.cropFactor.factors, { left: 1, right: 1, top: 1, bottom: 1 }, "bbox 已经够到四条画布边 ⇒ 四条系数都是 1（不是兜底档那个 3481）");
eqJson([livePlan.cropFactor.cropBox.width, livePlan.cropFactor.cropBox.height], [2048, 3481], "裁剪框 = 整块画布（这时是「系数 1 的自然结果」，不是兜底档硬塞）");
has(livePlan.cropFactor.note, "向外的那几条带", "note 说清 bbox 是按向外的带算的（0.9.10 需求⑧）");
has(livePlan.cropFactor.note, "不退回整画布兜底档", "note 明说这一支不再是兜底档");
ok(!livePlan.notes.some((n) => n.includes("不再逐像素守恒")), "那句失真的「原图区不再逐像素守恒」不再出现（带存在 ⇒ 回填按带贴回，原图区守恒）");
for (const name of ["扩展系数上", "扩展系数下", "扩展系数左", "扩展系数右"]) {
	eq(liveGraph["24"].inputs[name], 1, `24 的 ${name} 写成 1（带横跨画布，系数 1 就把裁剪框撑到画布）`);
}

const mixGeo = geom(REAL, { left: -100, right: 100, top: 0, bottom: 0 });
const mixGraph = clone(REAL);
const mixPlan = plan(mixGraph, mixGeo);
eq(mixPlan.cropFactor.mode, "pads", "一轴内一轴外（−100/+100）⇒ pads 档，带就是右边那条 100px 的带");
eqJson([mixPlan.cropFactor.bbox.minX, mixPlan.cropFactor.bbox.maxX, mixPlan.cropFactor.bbox.minY, mixPlan.cropFactor.bbox.maxY], [1948, 2047, 0, 2047], "bbox = 节点那边白区的真实位置（画布右端那条带）");
eq(mixPlan.cropFactor.bboxWidth, 100, "带宽 100（向内那条 −100 不产生带）");
eq(mixPlan.cropFactor.factors.left, 21, "向内那一侧要够到画布左边：1 + ceil(1948/100) = 21（GH 那边 扩展量 = int(最短边 ×(系数−1))）");
eqJson([mixPlan.cropFactor.cropBox.width, mixPlan.cropFactor.cropBox.height], [2048, 2048], "算完裁剪框仍是整块画布 ⇒ 模型输入里原图按原尺寸在场");
eq(mixPlan.cropFactor.bandAreaPx, 204800, "带面积 = 2048×2048 − 1948×2048");

const sliverGeo = geom(REAL, { left: 0, right: 1, top: 0, bottom: 0 });
const sliverPlan = plan(clone(REAL), sliverGeo);
eq(sliverPlan.cropFactor.mode, "pads", "单像素带（+1px）也走 pads 档：面积 2048 ≥ 10，不是空带");
eq(sliverPlan.cropFactor.bandAreaPx, 2048, "单像素带面积 = 画布高 × 1");

/* ================= 5. 既有档位不破：0.9.1 R1 单边外扩 + 兜底档 ================= */
section("5. 0.9.1 R1 单边外扩与兜底档一字不破（band 取 max(0,·) 对全正边距恒等）");
const outGeo = geom(REAL, { left: 0, right: 0, top: 0, bottom: 160 });
const outPlan = plan(clone(REAL), outGeo);
eq(outPlan.cropFactor.mode, "pads", "单边向下外扩（0.9.1 R1 那一支）");
eqJson([outPlan.cropFactor.bbox.minY, outPlan.cropFactor.bbox.maxY], [2048, 2207], "bbox = 底部那条带（原图下缘以下）");
eqKeys(outPlan.cropFactor.factors, { left: 1, right: 1, top: 14, bottom: 1 }, "系数按那条带自算（与 0.9.1 的钉同值）");
eqJson(outpaintBandPads(outGeo.padsPx), outGeo.padsPx, "四边全为正时 bandPads 与 padsPx 逐键相同 ⇒ 这条改动对既有档位是恒等变换");
eqJson(outpaintExpansionFactors(outpaintBandPads(outGeo.padsPx), outGeo.canvas).factors, outpaintExpansionFactors(outGeo.padsPx, outGeo.canvas).factors, "喂 bandPads 与喂 padsPx 在全正边距下逐键同值");
ok(outPlan.notes.some((n) => !n.includes("不再逐像素守恒")) === true, "全正边距那一支不会平白多出兜底 note");
const coverFactors = outpaintCoverCanvasFactors({ width: 1848, height: 1848 });
eqJson([coverFactors.left, coverFactors.top], [1848, 1848], "兜底档本身还在（蒙版 / 画板不喂裁剪节点 那两支要用）");
eq(outpaintMaskBBox({ left: -50, right: 0, top: 0, bottom: 0 }, { width: 100, height: 100 }), null, "outpaintMaskBBox 对有符号 pads 的 null 口径没改（0.9.1 的纯函数钉不破）");

/* ================= 6. 预览载荷：卡片能在提交前看见 band 并告警 ================= */
section("6. 预览载荷 geometry.band + ⚠ 告警（加法，不改 geometry 原有键；两种机制两种文案）");
const pv = outpaintPreviewPayload({ graph: clone(REAL), entryName: "Qwen 2.1 无痕扩图", source: { width: 2048, height: 2048 }, raw: { left: -100, right: -100, top: -100, bottom: -100 } });
eq(pv.geometry.band.ghCropChain, true, "载荷能认出「裁剪节点吃画板遮罩」这件事（预览侧也能判断这条限制适用）");
eq(pv.geometry.band.areaPx, 0, "预览带面积 0");
eq(pv.geometry.band.empty, true, "预览如实标 empty=true");
eq(pv.geometry.band.whiteFloor, 10, "载荷把 GH 的下限也带回去（卡片不必自己写死 10）");
eqJson(pv.geometry.band.padsPx, { left: 0, right: 0, top: 0, bottom: 0 }, "向外的带的每边宽度");
eqJson([pv.geometry.padsPx.left, pv.geometry.canvas.width], [-100, 1848], "geometry 原有键一字未改（band 是加法）");
/* t23 F-R8-1/F-R8-2 的加法键：卡片据此能在提交前分清「会被拒」和「不会被拒，但代价换一种」。 */
eq(pv.geometry.band.zeroOnBothAxes, true, "t23 F-R8-2 加法键：两轴带宽都是 0 这件事与画布无关，预览也带得出来");
eqJson(pv.geometry.band.maskSource, { node: "57", input: "遮罩", class: "LoadImage", plugin: false, slot: 1 }, "t23 F-R8-1 加法键：预览看得见作者接的那根上游遮罩；t25 起连出参 slot 都带回来（slot 1 = MASK，决定这一支要不要取证）");
eq(pv.geometry.band.refused, null, "t25 F-R8-5：上游是 LoadImage 的 MASK ⇒ 「提交会不会被挡」在预览【说不准】= refused:null（既不许渲染成「必拒」，也不许渲染成「必放行」）");
eq(pv.geometry.band.alphaProbe, "loadimage-mask", "t25 加法键：这一支单独把「提交前会去取 alpha 证据」露出来，卡片不用自己推");
const warn = pv.notes.filter((n) => n.includes("⚠"));
eq(warn.length, 1, "空带 + GH 链 ⇒ 恰好一条 ⚠ 告警（不重复印，两种文案互斥）");
has(warn[0], "上游 57（LoadImage 的 MASK 出参）", "告警点名那根线、上游节点，以及它是 MASK 出参这件事");
has(warn[0], "会不会被挡，预览这里说不准", "t25：这一支不替提交下结论（既不谎称安全，也不谎称必拒）");
has(warn[0], "解码 alpha", "告警说清提交前要做什么（不是只看文件类型）");
has(warn[0], "全透明像素 ≥ 10 个才放行", "告警把放行判据和数字写清楚（卡片不必自己写死下限）");
has(warn[0], "alpha 全是 255", "「有通道不算证据」这一层在预览就摆出来（F-R8-5 的正身）");
has(warn[0], "refused 给的是 null", "告警点名载荷里那个 null，卡片别渲染成「不会拒」");
has(warn[0], "1−alpha", "机制出处：LoadImage 的 MASK = 1−alpha");
has(warn[0], "0.9.10 t25 F-R8-5", "告警点名本轮出处");
has(warn[0], "0.9.10 t23 F-R8-1", "上一轮的出处也留着（同一根线、两轮各改了哪一层，回执里看得见）");
ok(!warn[0].includes("提交【不会】被空带护栏挡下"), "LoadImage 那一支不再照抄「不会被挡」那句（t23 的口径已被 t25 收成要证据）");
const pvRefuse = outpaintPreviewPayload({ graph: clone(NOALPHA), entryName: "Qwen 2.1 无痕扩图", source: { width: 2048, height: 2048 }, raw: { left: -100, right: -100, top: -100, bottom: -100 } });
eq(pvRefuse.geometry.band.maskSource, null, "画板不接上游遮罩 ⇒ maskSource:null（两种机制在载荷里就可分辨，不用等提交）");
eq(pvRefuse.geometry.band.refused, true, "这一支才是提交前会被点名拒绝的那一支");
const warnRefuse = pvRefuse.notes.filter((n) => n.includes("⚠"));
eq(warnRefuse.length, 1, "同一颗图只换一根线 ⇒ 仍然恰好一条 ⚠");
has(warnRefuse[0], "提交会在写图之前被点名拒绝", "告警说的是提交期的真事，不是在预览里下拒绝令");
has(warnRefuse[0], "0.9.10 需求⑧ R8", "告警点名需求出处");
has(warnRefuse[0], "画了蒙版提交时不受这条限制", "预览侧不知道会不会带蒙版（board 查询里没有 mask 键）⇒ 必须把这层说明带上");
ok(!warnRefuse.some((n) => n.includes("不会】被空带护栏挡下")), "两种文案不叠印：拒的那一支不印「不会被拒」，反之亦然（卡片读到的是一句自洽的话）");

const pvMix = outpaintPreviewPayload({ graph: clone(REAL), entryName: "Qwen 2.1 无痕扩图", source: { width: 2048, height: 2048 }, raw: { left: -418, right: 418, top: 869, bottom: 564 } });
eq(pvMix.geometry.band.empty, false, "作者那颗画板（带 3.79M px）不该告警");
eq(pvMix.geometry.band.areaPx, 3790848, "预览带面积与 plan 层同一份数");
eq(pvMix.notes.filter((n) => n.includes("⚠")).length, 0, "非空带不印 ⚠（告警不能变成噪音）");

const pvCore = outpaintPreviewPayload({ graph: coreGraph(), entryName: "core-pad 工作流", source: { width: 800, height: 600 }, raw: { left: -76, right: 0, top: -120, bottom: 0 } });
eq(pvCore.geometry.band.ghCropChain, false, "画板不喂 GH 裁剪节点 ⇒ ghCropChain=false，这条限制不适用");
eq(pvCore.geometry.band.empty, true, "带确实为空这个事实仍然如实带出（只是不套那条拒绝）");
eq(pvCore.notes.filter((n) => n.includes("⚠")).length, 0, "非 GH 链不印 ⚠（0.9.9 的内扩照常能预览）");

/* 上游接的是 LoadImageMask（不是某颗 LoadImage 的 MASK 出参）：白区不来自原图 alpha ⇒ 提交不会拒，
   但预览也不背书 —— 载荷把 class/slot 摆出来，卡片就能把这一支和上面那支分开显示。 */
const pvSrc = outpaintPreviewPayload({ graph: clone(MASKSRC), entryName: "Qwen 2.1 无痕扩图", source: { width: 2048, height: 2048 }, raw: { left: -100, right: -100, top: -100, bottom: -100 } });
eqJson(pvSrc.geometry.band.maskSource, { node: "900", input: "遮罩", class: "LoadImageMask", plugin: false, slot: 0 }, "载荷把「上游是哪颗、什么类别、哪个 slot」原样带回来（这一支与上面那支的差别就在 class/slot）");
eq(pvSrc.geometry.band.refused, false, "这一支【不会】被空带护栏挡（放行那一支 refused:false，与说不准的 null 可分辨）");
eq(pvSrc.geometry.band.alphaProbe, null, "非 LoadImage 的 MASK 出参 ⇒ 不取证（alphaProbe:null）");
const warnSrc = pvSrc.notes.filter((n) => n.includes("⚠"));
eq(warnSrc.length, 1, "同一颗图只换遮罩来源 ⇒ 仍然恰好一条 ⚠");
has(warnSrc[0], "提交【不会】被空带护栏挡下", "这一支的告警说的是真话：不会被拦");
has(warnSrc[0], "没有可解码的取证路", "但也不假装安全：插件证明不了那张遮罩有白区");
has(warnSrc[0], "后果请自己确认", "后果归谁写清楚（放行不等于背书）");

/* ================= 7. OBS-7：四边键名在 preview / run / 工具路 三处口径对表 ================= */
section("7. OBS-7：pad 键拼错在卡片路 / run 路 / 工具路 各自的口径（钉死，别再裂开）");
const qBad = outpaintBoardQueryToRaw(new URLSearchParams("left=10&right=10&top=0&bottom=0&pad_left=5"));
has(qBad?.error, "未知的查询字段「pad_left」", "卡片路（GET /comfyui/outpaint/board）对顶层拼错键：拒绝并点名");
has(qBad?.error, "允许", "点名的同时给出可读键清单");
const nested = { padsPx: { pad_left: 5, left: 0, right: 0, top: 0, bottom: 0 } };
const previewThrow = throwsAny(() => outpaintBoardPayload({ graph: clone(REAL), entryName: "x", source: { width: 2048, height: 2048 }, raw: clone(nested), lenient: true }));
const runThrow = throwsAny(() => resolveOutpaintGeometry({ ...clone(nested), sourceWidth: 2048, sourceHeight: 2048, board: boardOf(realKit, REAL), encoderClass: realKit.encoderClass }));
ok(previewThrow instanceof OutpaintParamError, "预览侧（lenient:true 也一样）对 padsPx 里拼错的键：抛 OutpaintParamError");
ok(runThrow instanceof OutpaintParamError, "run 内核：同一句话");
has(previewThrow?.message, "padsPx.pad_left 不是扩图边距字段", "预览点名到具体那把键");
eq(previewThrow?.message, runThrow?.message, "OBS-7 的正身：预览路与 run 路对嵌套拼错键【同一句话】，不再一头静默一头报错");
const bodyBad = validateOutpaintRunBody({ sessionId: "aaaaaaaa", workflow: "x", image: "C:/a.png", mode: "pixels", pad_left: 5, left: 0, right: 0, top: 0, bottom: 0 });
has(bodyBad?.error, "未知字段：pad_left", "run body 对顶层拼错键：400 并点名");
has(bodyBad?.error, "允许", "run body 也给可读键清单（与卡片路同一套口径）");
const toolLenient = resolveOutpaintGeometryLenient({ ...clone(nested), sourceWidth: 2048, sourceHeight: 2048, board: boardOf(realKit, REAL), encoderClass: realKit.encoderClass });
eqJson(toolLenient.geometry.padsPx, { left: 0, right: 0, top: 0, bottom: 0 }, "工具路（模型直接调 comfy_outpaint）仍然丢弃 + 按缺省继续 —— 这是有意的不对称，宽松只长在工具路");
has(toolLenient.notes.join("；"), "工具路已丢弃非法参数", "工具路的丢弃必须留 note（不是静默）；改这处归 lib/runtime.js 的 paramPolicy，不在本卡改（见报告）");
const pvEmpty = outpaintBoardPayload({ graph: {}, entryName: null, source: { width: 2048, height: 2048 }, raw: {}, lenient: true });
eqJson(pvEmpty.geometry.padsPx, { left: 0, right: 0, top: 0, bottom: 0 }, "preview 无几何时仍是那张全 0 占位表（0.9.0 验收④ / Captain 裁定 2 没动）");
has(pvEmpty.notes.join("；"), "空表占位", "占位语义还在");
has(pvEmpty.notes.join("；"), "pad_left", "OBS-7 的 0.9.1 修法还在：占位 note 点名「写成 pad_left 这种名字在这里等于没给」");
eq(pvEmpty.geometry.band.ghCropChain, false, "认不出外补链（graph={}）时 ghCropChain=false ⇒ 不套那条拒绝，也不印假告警");
eq(pvEmpty.notes.filter((n) => n.includes("⚠")).length, 0, "占位表那一支不印 ⚠（首帧空卡片不该被警告刷屏）");
const runBodyNoGeo = validateOutpaintRunBody({ sessionId: "aaaaaaaa", workflow: "x", image: "C:/a.png" });
eq(runBodyNoGeo?.error, null, "run body 层不要求几何（400 是后面内核那句「需要四边边距」，不是 body 校验抢跑）");
ok(outpaintRunParams({ workflow: "x", image: "C:/a.png", mode: "pixels", left: 10, right: 10, top: 0, bottom: 0 }).mode === "pixels", "run 参数映射没被这轮改动波及");

/* ================= 7b. 取证口径：把 alpha 真解码数像素（0.9.10 t25 F-R8-5） =================
   队长裁定点得很清楚：lib/outpaint.js 现成的 imageHasAlpha 只看 PNG IHDR 的 colorType，
   「RGBA 但每个像素 alpha 都是 255」在它眼里算「有透明通道」，而那种图的 LoadImage MASK 仍旧整幅全黑。
   所以这一节自己造【真 PNG】（zlib + crc32，逐种 filter 都过一遍），把「通道 ≠ 白区」钉成一张真值表。 */
section("7b. imageFullyTransparentPixels：alpha 解码真值表（造真 PNG，含 filter 0-4 / 16bit / 交错 / JPEG）");
const scratch = mkdtempSync(join(tmpdir(), "dsh-0910-alpha-"));
const PNG_CRC_TABLE = (() => {
	const t = new Int32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		t[n] = c;
	}
	return t;
})();
const pngCrc32 = (data) => {
	let c = -1;
	for (const b of data) c = PNG_CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
	return c ^ -1;
};
const pngChunk = (type, data) => {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(pngCrc32(body) >>> 0);
	return Buffer.concat([len, body, crc]);
};
const pngOf = ({ width, height, colorType, bitDepth = 8, interlace = 0, rows, beforeIdat = [], idat = null }) => {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = bitDepth;
	ihdr[9] = colorType;
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = interlace;
	const body = idat === null ? deflateSync(Buffer.concat(rows)) : idat;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		...beforeIdat,
		pngChunk("IDAT", body),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
};
/* 每行前面带 filter 字节；PNG 的 filter 是【相对原值】编码，解码端（插件那边）做逆运算。 */
const rowFiltered = (raw, prev, type, bpp) => {
	const out = Buffer.from(raw);
	const at = (i) => (i >= 0 && i < raw.length ? raw[i] : 0);
	if (type === 1) for (let i = raw.length - 1; i >= bpp; i -= 1) out[i] = (raw[i] - at(i - bpp)) & 0xff;
	else if (type === 2) for (let i = 0; i < raw.length; i += 1) out[i] = (raw[i] - (prev ? prev[i] : 0)) & 0xff;
	else if (type === 3) for (let i = raw.length - 1; i >= 0; i -= 1) out[i] = (raw[i] - ((at(i - bpp) + (prev ? prev[i] : 0)) >> 1)) & 0xff;
	else if (type === 4) {
		for (let i = raw.length - 1; i >= 0; i -= 1) {
			const a = at(i - bpp);
			const b = prev ? prev[i] : 0;
			const c = prev ? at(i - bpp) : 0;
			const p = a + b - c;
			const pa = Math.abs(p - a);
			const pb = Math.abs(p - b);
			const pc = Math.abs(p - c);
			const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
			out[i] = (raw[i] - pred) & 0xff;
		}
	}
	return Buffer.concat([Buffer.from([type]), out]);
};
const rgbaRawRows = (w, h, transparentSet, bit = 8) => {
	const rows = [];
	for (let y = 0; y < h; y += 1) {
		const raw = [];
		for (let x = 0; x < w; x += 1) {
			const transparent = transparentSet === "all" ? true : transparentSet instanceof Set ? transparentSet.has(y * w + x) : transparentSet === "firstN" ? y * w + x < 12 : false;
			const alpha = transparent ? 0 : bit === 8 ? 255 : 255;
			if (bit === 8) raw.push(9, 30, 71, alpha);
			else raw.push(0, 9, 0, 30, 0, 71, alpha >> 8, alpha & 0xff);
		}
		rows.push(Buffer.from(raw));
	}
	return rows;
};
const rgbaPng = (w, h, transparentSet, { bit = 8, interlace = 0, filter = 0 } = {}) => {
	const bpp = bit === 8 ? 4 : 8;
	const raws = rgbaRawRows(w, h, transparentSet, bit);
	const rows = [];
	let prev = null;
	for (const raw of raws) {
		rows.push(rowFiltered(raw, prev, filter, bpp));
		prev = raw;
	}
	return pngOf({ width: w, height: h, colorType: 6, bitDepth: bit, interlace, rows });
};
/* (a) 真有透明像素 ⇒ 达到下限就提前返回（下限 + 1 就是这个函数的返回口径：调用方只关心够不够）。 */
eq(imageFullyTransparentPixels(rgbaPng(6, 4, "firstN")), GH_MASK_WHITE_FLOOR + 1, "12 个全透明像素（≥ 下限）⇒ 提前返回「下限 + 1」（取证只要答「够不够」，不必数完整张图）");
eq(imageFullyTransparentPixels(rgbaPng(6, 4, new Set([0, 1, 2, 3, 4]))), 5, "只有 5 个全透明像素（< 下限）⇒ 如实给 5（这一张提交会被拒，数字要能对上）");
/* (b) 队长点名的那一格：RGBA 但 alpha 全是 255 ⇒ 通道【有】、白区【没有】。 */
const OPAQUE_RGBA = rgbaPng(6, 4, new Set());
eq(imageFullyTransparentPixels(OPAQUE_RGBA), 0, "alpha 全是 255 的 RGBA ⇒ 0 个全透明像素（= MASK 整幅全黑，这一张必须拒）");
/* imageHasAlpha 是【按路径】读的（t2 R5 那一路就是拿上传文件的路径读的），这里把它读的那张写成临时文件。 */
const OPAQUE_FILE = join(scratch, "rgba-opaque.png");
writeFileSync(OPAQUE_FILE, OPAQUE_RGBA);
eq(imageHasAlpha(OPAQUE_FILE), true, "对照：现成的 imageHasAlpha 只看 IHDR 的 colorType，把这张判成「有透明通道」—— 所以 T25 不能只调它（F-R8-5 的正身）");
ok(imageFullyTransparentPixels(OPAQUE_RGBA) === 0 && imageHasAlpha(OPAQUE_FILE) === true, "两份口径钉在一起：有通道 ≠ 有白区（谁把哪一侧改松都会红）");
/* (c) 16 bit：alpha 是两字节，只认两字节全 0。 */
eq(imageFullyTransparentPixels(rgbaPng(4, 4, "all", { bit: 16 })), GH_MASK_WHITE_FLOOR + 1, "16bit RGBA 全透明（alpha 两字节都 0）⇒ 认得出（≥ 下限）");
eq(imageFullyTransparentPixels(rgbaPng(4, 4, new Set(), { bit: 16 })), 0, "16bit RGBA alpha 全 65535 ⇒ 0");
/* (d) 灰度+alpha（colorType 4）。 */
const grayRows = [];
for (let y = 0; y < 4; y += 1) {
	const raw = [];
	for (let x = 0; x < 4; x += 1) raw.push(200, y * 4 + x < 12 ? 0 : 255);
	grayRows.push(Buffer.concat([Buffer.from([0]), Buffer.from(raw)]));
}
eq(imageFullyTransparentPixels(pngOf({ width: 4, height: 4, colorType: 4, rows: grayRows })), GH_MASK_WHITE_FLOOR + 1, "灰度+alpha（colorType 4）也按 alpha 数（12 个透明 ⇒ ≥ 下限）");
eq(imageFullyTransparentPixels(pngOf({ width: 4, height: 4, colorType: 4, interlace: 1, rows: grayRows })), null, "交错的带 alpha 图 ⇒ null（这条口径不处理 Adam7，宁可按未知保守走）");
const grayOpaqueRows = [];
for (let y = 0; y < 4; y += 1) {
	const raw = [];
	for (let x = 0; x < 4; x += 1) raw.push(200, 255);
	grayOpaqueRows.push(Buffer.concat([Buffer.from([0]), Buffer.from(raw)]));
}
eq(imageFullyTransparentPixels(pngOf({ width: 4, height: 4, colorType: 4, rows: grayOpaqueRows })), 0, "灰度+alpha 但 alpha 全 255 ⇒ 0（与 RGBA 那一格同一口径：有通道不算白区）");
/* (e) 压根没有 alpha 通道的：直接 0，不用解码。 */
const rgbRows = [];
for (let y = 0; y < 4; y += 1) rgbRows.push(Buffer.from(new Array(12).fill(9)));
eq(imageFullyTransparentPixels(pngOf({ width: 4, height: 4, colorType: 2, rows: rgbRows })), 0, "真彩 RGB（无 alpha）⇒ 0：LoadImage 那边 convert RGB ⇒ MASK 整幅为 0");
const grayOnlyRows = [];
for (let y = 0; y < 4; y += 1) grayOnlyRows.push(Buffer.from(new Array(4).fill(9)));
eq(imageFullyTransparentPixels(pngOf({ width: 4, height: 4, colorType: 0, rows: grayOnlyRows })), 0, "纯灰度（无 alpha）⇒ 0");
const palRows = [];
for (let y = 0; y < 4; y += 1) palRows.push(Buffer.from(new Array(4).fill(1)));
const PLTE = pngChunk("PLTE", Buffer.from([9, 30, 71, 200, 210, 220]));
eq(imageFullyTransparentPixels(pngOf({ width: 4, height: 4, colorType: 3, rows: palRows, beforeIdat: [PLTE] })), 0, "调色板、没有 tRNS ⇒ 0（没有透明索引）");
eq(imageFullyTransparentPixels(pngOf({ width: 4, height: 4, colorType: 3, rows: palRows, beforeIdat: [PLTE, pngChunk("tRNS", Buffer.from([0, 255]))] })), null, "调色板 + tRNS ⇒ null（白区取决于哪些索引被用到，这条口径不猜 ⇒ 按未知保守处理）");
/* (f) 非 PNG / 坏数据。 */
eq(imageFullyTransparentPixels(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])), 0, "JPEG ⇒ 0（JPEG 没有 alpha 通道，LoadImage 只会 convert RGB）");
eq(imageFullyTransparentPixels(Buffer.from("这不是 PNG，是一段随机的字节")), null, "不是 PNG ⇒ null（读不出就按未知保守）");
eq(imageFullyTransparentPixels(rgbaPng(4, 4, "all", { idat: null }).subarray(0, 40)), null, "PNG 被截断 ⇒ null（不许把读不全当成「没有透明像素」，也不许反过来）");
const BAD_IDAT = pngOf({ width: 4, height: 4, colorType: 6, rows: [], idat: deflateSync(Buffer.alloc(4)) });
eq(imageFullyTransparentPixels(BAD_IDAT), null, "IDAT 解压出来的行数不够 ⇒ null（读不出 = 未知，不 = 没有白区）");
/* (g) filter 0-4 全过一遍：解码端的 Sub/Up/Average/Paeth 逆运算写错，这里就红。 */
for (const filterType of [0, 1, 2, 3, 4]) {
	eq(imageFullyTransparentPixels(rgbaPng(6, 4, "firstN", { filter: filterType })), GH_MASK_WHITE_FLOOR + 1, `filter=${filterType} 的那张图（同一批像素）判据一致 ⇒ 解码端的逆 filter 运算（含 Paeth）没错`);
}
eq(imageFullyTransparentPixels(rgbaPng(6, 4, new Set(), { filter: 4 })), 0, "filter=Paeth 的全不透明那张也判 0（不是 filter 处理出错把 alpha 弄花了）");
/* (h) 上限可调（默认 = GH_MASK_WHITE_FLOOR；测试里换个下限证明口径是参数化的，不是写死 10）。 */
eq(imageFullyTransparentPixels(rgbaPng(6, 4, "firstN"), 2), 3, "自定义下限 2 ⇒ 到 3 就返回（下限是从 GH_MASK_WHITE_FLOOR 传进来的，别处不再写死数字）");

/* ================= 7c. 取证靶子：什么时候才去取字节（少花一次往返、也不误伤别的接法） ================= */
section("7c. outpaintMaskAlphaProbeTarget：只有「空带 + GH 链 + 作者接的 LoadImage MASK」才去取字节");
const alphaImageKey = REAL["57"].inputs.image !== undefined ? "image" : "图像";
eqJson(outpaintMaskAlphaProbeTarget(REAL, realKit, negGeo, {}), { node: "57", class: "LoadImage", slot: 1, input: "遮罩", imageInput: alphaImageKey, board: "49", filename: REAL["57"].inputs[alphaImageKey] }, "真图（出厂条目形状）+ 全负四边 ⇒ 靶子指向 57 那颗 LoadImage 的原图字面名");
ok(outpaintMaskAlphaProbeTarget(REAL, realKit, zeroGeo, {}) !== null, "四边全 0（卡片首帧那张占位表）也要取字节 —— 这一支在出厂条目上同样要拦");
eq(outpaintMaskAlphaProbeTarget(REAL, realKit, outGeo, {}), null, "四边有向外带 ⇒ 不需要取证（不白取一次往返）");
eq(outpaintMaskAlphaProbeTarget(REAL, realKit, mixGeo, {}), null, "作者那颗混号画板（带 3.79M px）⇒ 不取证");
eq(outpaintMaskAlphaProbeTarget(NOALPHA, detectOutpaintKit(NOALPHA), negGeo, {}), null, "画板不接上游遮罩 ⇒ 不取证（那一支走的是 t6 的空带拒绝，跟 alpha 无关）");
eq(outpaintMaskAlphaProbeTarget(MASKSRC, detectOutpaintKit(MASKSRC), negGeo, {}), null, "上游是 LoadImageMask（白区不来自原图 alpha）⇒ 不取证、不拒绝（放行那一支）");
eq(outpaintMaskAlphaProbeTarget(REAL, realKit, negGeo, { maskRef: "user-drawn.png" }), null, "蒙版档：遮罩由插件注入的 LoadImageMask 接管 ⇒ 不取证、不拒绝（验收② 的「现有护栏不变」）");
const LINKED_IMG = (() => { const g = clone(REAL); g["901"] = { class_type: "LoadImage", inputs: { image: "another.png" }, _meta: { title: "另一颗原图" } }; g["57"].inputs[alphaImageKey] = ["901", 0]; return g; })();
eq(outpaintMaskAlphaProbeTarget(LINKED_IMG, detectOutpaintKit(LINKED_IMG), negGeo, {}), null, "那颗 LoadImage 的原图是【接线】不是字面名 ⇒ 取不到字节，不硬猜（保守交给调用方）");
const MASK_SLOT0 = (() => { const g = clone(REAL); g["49"].inputs["遮罩"] = ["57", 0]; return g; })();
eq(outpaintMaskAlphaProbeTarget(MASK_SLOT0, detectOutpaintKit(MASK_SLOT0), negGeo, {}), null, "接的是 slot 0（IMAGE 不是 MASK）⇒ 这不是「按 alpha 重绘」那条链，不取证也不按它拒绝");

/* ================= 7d. 运行侧取证：字面名 ≠ 这次那张图（绑定要把名字换掉） ================= */
section("7d. outpaintMaskAlphaEvidence：按绑定换成这次上传的那张，本地优先、否则走 /view");
const localOpaque = join(scratch, "source-opaque.png");
const localTransparent = join(scratch, "source-transparent.png");
writeFileSync(localOpaque, OPAQUE_RGBA);
writeFileSync(localTransparent, rgbaPng(6, 4, "firstN"));
const BIND57 = [{ node: "57", input: alphaImageKey, ph: "image_name" }];
const seenQueries = [];
const servePng = (bytes, code = 200) => new Promise((resolve) => {
	const server = createServer((req, res) => {
		seenQueries.push(req.url);
		if (code !== 200) { res.writeHead(code); res.end("nope"); return; }
		res.writeHead(200, { "content-type": "image/png" });
		res.end(bytes);
	});
	server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});
/* (a) 绑定了这次上传：优先读本地那张（不花往返）。 */
const evLocalOpaque = await outpaintMaskAlphaEvidence({ graph: REAL, kit: realKit, geometry: negGeo, bindings: BIND57, localImagePath: localOpaque, runImageName: "run-opaque.png" });
eqJson(evLocalOpaque, { pixels: 0, filename: "run-opaque.png", source: "本地原图", reason: null }, "绑定 + 本地路径 ⇒ 读本地、按【这次的名字】登记（图上的字面名是上一轮的，不能用）");
const evLocalClear = await outpaintMaskAlphaEvidence({ graph: REAL, kit: realKit, geometry: negGeo, bindings: BIND57, localImagePath: localTransparent, runImageName: "run-alpha.png" });
ok((evLocalClear?.pixels ?? 0) >= GH_MASK_WHITE_FLOOR, "本地那张确有透明像素 ⇒ 证据 ≥ 下限");
eq(evLocalClear?.filename, "run-alpha.png", "取证登记的是这次那张，不是夹具里的字面名");
/* (b) 端到端：本地不透明 → 取证 → 拒绝零写入；有透明像素 → 取证 → 放行。 */
const e2eGraph = clone(REAL);
const e2eBefore = bytes(e2eGraph);
const e2eErr = throwsKit(() => planOutpaintGraph(e2eGraph, detectOutpaintKit(e2eGraph), negGeo, { keepKit: true, maskAlphaEvidence: evLocalOpaque }));
ok(e2eErr !== null, "取证 0 个透明像素 ⇒ 提交前被拒（取证 + 护栏接上才是这条修复，缺一半都拦不住）");
has(e2eErr?.message, "全透明像素只有 0 个", "拒句把取证数字接上");
has(e2eErr?.message, "run-opaque.png", "拒句点名这次那张文件名（用户能核对是不是自己传的那张）");
eq(bytes(e2eGraph), e2eBefore, "取证到拒绝这一路也是零写入");
const e2eClear = safePlan("端到端：取证到确有透明像素", () => planOutpaintGraph(clone(REAL), detectOutpaintKit(REAL), negGeo, { keepKit: true, maskAlphaEvidence: evLocalClear }));
eq(e2eClear.notes.filter((n) => n.includes("不按空带拒绝")).length, 1, "取证充分 ⇒ 放行（这条链在真有透明像素的原图上就是可用的）");
has(e2eClear.notes.filter((n) => n.includes("不按空带拒绝"))[0], "run-alpha.png", "放行的 note 也把取证来源那张点名（放行同样要说清是按哪张判的）");
/* (c) 没有本地文件 ⇒ 走 /view，type=input，subfolder 拆出来；【这次的名字】盖掉图上的字面名。 */
const viewUp = await servePng(OPAQUE_RGBA);
const evViewOpaque = await outpaintMaskAlphaEvidence({ graph: REAL, kit: realKit, geometry: negGeo, bindings: BIND57, runImageName: "sub/dir/run-view.png", baseUrl: viewUp.url });
eq(evViewOpaque?.pixels, 0, "没有本地路径 ⇒ 从 ComfyUI 取字节，取到的那张全不透明 ⇒ 0");
eq(evViewOpaque?.source, "ComfyUI /view", "取证来源如实登记");
has(seenQueries.at(-1) ?? "", "filename=run-view.png", "按【这次上传的名字】去取（图上的字面名这时已经过期 —— store/index.json 把 57.image 绑成 image_name）");
has(seenQueries.at(-1) ?? "", "subfolder=sub%2Fdir", "带子目录的名字拆成 subfolder 传给 /view（不整串塞进 filename）");
has(seenQueries.at(-1) ?? "", "type=input", "取的是输入区那张（type=input），不是产物区");
/* 接缝不自己拼 URL：走的是插件现成的 downloadView（同一份 query 构造，改动只会两边一起红）。 */
const viaDownloadView = await downloadView(viewUp.url, { filename: "run-view.png", subfolder: "sub/dir", type: "input" }, undefined);
eq(Buffer.from(viaDownloadView).length, OPAQUE_RGBA.length, "downloadView 取到的字节与取证取到的是同一张（接缝复用它，不是另写一遍 /view 请求）");
eq(seenQueries.at(-1) ?? "", seenQueries.at(seenQueries.length - 2) ?? "", "接缝发出的 /view 查询与直接调 downloadView 发的【逐字相同】（subfolder/type 的拼法只有一份）");
ok(!seenQueries.some((u) => u.includes(encodeURIComponent(String(REAL["57"].inputs[alphaImageKey])))), "负控：没有再按图上那份【字面名】去取字节（那就是「拿上一轮的图给这一轮判」的假证据）");
const evViewLiteral = await outpaintMaskAlphaEvidence({ graph: REAL, kit: realKit, geometry: negGeo, bindings: [], baseUrl: viewUp.url });
has(seenQueries.at(-1) ?? "", encodeURIComponent(String(REAL["57"].inputs[alphaImageKey])), "没有绑定这一行时（条目没把 57.image 绑成 image_name）⇒ 就用图上的字面名，这也是对的");
eq(evViewLiteral?.filename, REAL["57"].inputs[alphaImageKey], "无绑定时取证登记的就是图上那颗 LoadImage 的名字");
/* 没绑定这一行 ⇒ 连本地那条 params.image_path 也不许读：这次上传的文件不一定就是图上那颗 LoadImage 的图。 */
const qBeforeUnbound = seenQueries.length;
const evUnboundLocal = await outpaintMaskAlphaEvidence({ graph: REAL, kit: realKit, geometry: negGeo, bindings: [], localImagePath: localOpaque, runImageName: "run-elsewhere.png", baseUrl: viewUp.url });
eq(evUnboundLocal?.source, "ComfyUI /view", "没有 image_name 绑定这一行 ⇒ 不许改读本地 params.image_path（那可能不是图上那颗 LoadImage 对应的文件）");
eq(seenQueries.length, qBeforeUnbound + 1, "无绑定时改走 /view 取字节：多发这一发是必要的，宁可花往返也不拿对不上的文件当证据");
/* (d) 取不到字节 ⇒ 未知，护栏按保守拒；拒句要能看出是「没取到」而不是「数过没有」。 */
const viewDown = await servePng(null, 500);
const evBad = await outpaintMaskAlphaEvidence({ graph: REAL, kit: realKit, geometry: negGeo, bindings: BIND57, runImageName: "run-gone.png", baseUrl: viewDown.url });
eq(evBad?.pixels, null, "/view 失败 ⇒ pixels:null（未知，不是 0）");
ok(typeof evBad?.reason === "string" && evBad.reason !== "", "取不到字节要留原因（回执里能看出为什么拦）");
const badErr = throwsKit(() => plan(clone(REAL), negGeo, { maskAlphaEvidence: evBad }));
ok(badErr !== null, "取证失败 ⇒ 提交被拒（不替不确定的东西放行）");
has(badErr?.message, "按保守处理，不假放行", "拒句说清这是保守，不是数过说没有");
eq(bytes(clone(REAL)), bytes(REAL), "取证失败这一路也不写图（零写入）");
const evNoUrl = await outpaintMaskAlphaEvidence({ graph: REAL, kit: realKit, geometry: negGeo, bindings: BIND57, runImageName: "run-x.png" });
eq(evNoUrl?.pixels, null, "连 ComfyUI 地址都没有 ⇒ null（同样是未知）");
has(evNoUrl?.reason ?? "", "取不到", "没地址也要留原因");
/* (e) 不该取证的那些形状：一次请求都不许多发。 */
const beforeCount = seenQueries.length;
eq(await outpaintMaskAlphaEvidence({ graph: NOALPHA, kit: detectOutpaintKit(NOALPHA), geometry: negGeo, baseUrl: viewUp.url }), null, "画板不接上游遮罩 ⇒ 不取证（返回 null，护栏走 t6 那一支）");
eq(await outpaintMaskAlphaEvidence({ graph: REAL, kit: realKit, geometry: outGeo, baseUrl: viewUp.url }), null, "四边有向外带 ⇒ 不取证");
eq(await outpaintMaskAlphaEvidence({ graph: REAL, kit: realKit, geometry: negGeo, options: { maskRef: "m.png" }, baseUrl: viewUp.url }), null, "蒙版档 ⇒ 不取证");
eq(seenQueries.length, beforeCount, "上面三种形状一次 /view 都没发（取证不许变成每次提交的额外往返）");
viewUp.server.close();
viewDown.server.close();

/* ================= 7e. 1.0.0 t6 F-A4：alpha 取证的结论句与结构化出口 ================= */
section("7e. 1.0.0 t6 F-A4：alpha 取证有【结论句】与【结构化出口】（只搬运，不新写第二套判据）");
/* 审计 §3 F-A4 的口径：取证（outpaintMaskAlphaEvidence）与载荷里的 band.refused / band.alphaProbe 在 0.9.10
   就齐了，缺的是【出口那一半】—— index.js 与 client/index.js 对这些键零读取，结论只活在一段中文 note 里。
   t6 补的是搬运：lib/runtime.js 挂 result.outpaintMaskAlpha，index.js 的 outpaintFactNote 把结论句进回执。
   钉三件事：① 结论句真值表（分支齐全、缺字段不崩）；② 措辞只有一处来源（lib/outpaint.js），运行侧与回执侧都不抄文案；
   ③ 字段与那一条回执行只在取证存在时出现（其它 kind 的回执字节一字不变）。 */
const INDEX_SRC_F4 = readFileSync(new URL("../index.js", import.meta.url), "utf8");
const needleHits = (src, needle) => src.split(needle).length - 1;
const decOf = (pixels, extra = {}) => outpaintMaskAlphaDecisionOf({ pixels, filename: "input/a.png", source: "ComfyUI /view", reason: null, ...extra });
eq(outpaintMaskAlphaDecisionOf(null, null), "", "① 没有取证、这条链也不需要 ⇒ 空串（调用方就不写字段）");
eq(outpaintMaskAlphaDecisionOf(null, { alphaProbe: "loadimage-mask" }), "这一发还没取那颗 LoadImage 原图的 alpha（预览这一趟不花那次取图往返）⇒ 会不会被空带护栏挡下要提交前才知道", "① 没取证但这条链要取证（预览不花那次往返）⇒ 说「提交前才知道」，不假称放行");
ok(decOf(12).includes("有 12 个全透明像素（≥ 10）") && decOf(12).includes("确有白区"), "① 够门槛 ⇒ 结论是放行，并把数出来的个数端出来");
ok(decOf(GH_MASK_WHITE_FLOOR).includes("确有白区"), `① 恰好等于下限（${GH_MASK_WHITE_FLOOR}）也算够（判据是 ≥，不是 >）`);
ok(decOf(3).includes("只有 3 个全透明像素（< 10）") && decOf(3).includes("提交会被空带护栏拒"), "① 不到下限 ⇒ 结论是会被拒（GH 把 <10 的遮罩整张换成全白）");
ok(decOf(0).includes("全透明像素 0 个") && decOf(0).includes("MASK 整幅全黑"), "① 0 个（JPEG / 没有 alpha 通道 / 通道全是 255）⇒ 会被拒");
ok(outpaintMaskAlphaDecisionOf({ pixels: null, filename: "sub/a.png", source: "本地原图", reason: "本地那张原图读不出来：ENOENT" }, null).includes("解码不出可用的 alpha：本地那张原图读不出来：ENOENT"), "① 取不到证据 ⇒ 既不据此放行也不据此拦下，并把 reason 端出来");
ok(outpaintMaskAlphaDecisionOf({ pixels: null, source: "本地原图" }, null).includes("取证走的是本地原图"), "① 点名走的是哪一路取证（本地 /view 未取 三种来源都看得见）");
ok(outpaintMaskAlphaDecisionOf({ pixels: null, source: "未取字节", reason: "没有 ComfyUI 地址" }, null).includes("取不到证据不等于图里没有透明像素"), "① 取不到 ≠ 图里没有透明像素（0.9.10 t25 的取证纪律，结论句里要明写这一层，不许翻成后者）");
ok(outpaintMaskAlphaDecisionOf({ pixels: 12 }, null).includes("文件名未记"), "① 证据缺字段也不崩，并如实写「文件名未记」");
eq(outpaintMaskAlphaDecisionOf(null, undefined), "", "① band 传非对象也不崩");
for (const phrase of ["确有白区，空带那一支按放行", "等同整幅全黑，提交会被空带护栏拒", "既不据此放行、也不据此替你拦下", "会不会被空带护栏挡下要提交前才知道"]) {
	eq(needleHits(LIB_SRC, phrase), 1, `② 措辞只有一处来源：「${phrase.slice(0, 12)}…」在 lib/outpaint.js 里恰好一次`);
	eq(needleHits(RUNTIME_SRC, phrase), 0, `② 运行侧不抄文案：「${phrase.slice(0, 12)}…」在 lib/runtime.js 里 0 次`);
	eq(needleHits(INDEX_SRC_F4, phrase), 0, `② 回执侧不抄文案：「${phrase.slice(0, 12)}…」在 index.js 里 0 次`);
}
eq(needleHits(RUNTIME_SRC, "result.outpaintMaskAlpha = {"), 1, "③ 运行侧只挂一次 result.outpaintMaskAlpha");
ok(RUNTIME_SRC.includes("const maskAlphaDecision = outpaintMaskAlphaDecisionOf(maskAlphaEvidence, maskAlphaBand);") && RUNTIME_SRC.includes("decision: maskAlphaDecision,"), "③ 挂的是搬运：结论句由那一枚函数生成，运行侧不自己拼文案");
ok(RUNTIME_SRC.includes("if (maskAlphaEvidence !== null || maskAlphaBand?.alphaProbe != null) {"), "③ 写字段的门 = 取过证 或 这条链要取证（两者都没有就不写字段）");
eq(needleHits(INDEX_SRC_F4, "value.outpaintMaskAlpha"), 1, "③ 回执侧只读那一枚字段一次");
eq(needleHits(INDEX_SRC_F4, "原图 alpha 取证"), 1, "③ 回执里那一行的标签只有一处");
ok(INDEX_SRC_F4.includes("facts.push(flat(`原图 alpha 取证 ${maskAlpha.decision}`));"), "③ 那一条走 flat()：decision 里带原图文件名，不折路径会被 parseSavedPaths 读成伪产物");

/* ================= 8. 源码级自证：接线位置与单份判断 ================= */
section("8. 源码自证：拒绝在写图之前；判断只有一份；兜底喂的确实是带");
eq(LIB_SRC.split("cropInputsComeFromBoard(").length - 1, 5, "「裁剪节点吃画板遮罩」只有一份定义 + 四处调用（1b 空带校验、3 系数档、载荷 band 栏、取证靶子）—— 四处都得是同一份口径");
eq(LIB_SRC.split("outpaintBoardMaskLink(").length - 1, 5, "「画板遮罩接没接上游」只有一份定义 + 四处调用（1b 校验、拒句取证、载荷 band 栏、取证靶子）—— cropFactor 那档复用的是 1b 算出的同一个量");
eq(LIB_SRC.split("outpaintBandIsEmpty(").length - 1, 4, "「两轴带宽都是 0」只有一份定义 + 三处调用（1b 校验、载荷 band 栏、取证靶子）：F-R8-2 靠它把 canvas 前提摘掉，不写两份口径");
eq(LIB_SRC.split("imageFullyTransparentPixels(").length - 1, 1, "「把 alpha 解码数像素」这份口径在 lib/outpaint.js 里只有一份定义（运行侧复用，不另写一份 PNG 解析）");
eq(LIB_SRC.split("outpaintMaskAlphaProbeTarget(").length - 1, 1, "「什么时候值得去取字节」这份判断只有一份定义（lib/runtime.js 调它，不在运行侧重写一遍条件）");
eq(RUNTIME_SRC.split("outpaintMaskAlphaEvidence(").length - 1, 2, "取证函数：一份定义 + 一处接线（outpaint-canvas 那一步），不复制");
has(RUNTIME_SRC, "outpaintMaskAlphaProbeTarget,", "lib/runtime.js 从 lib/outpaint.js 复用靶子（不是把条件在运行侧重抄一遍）");
has(RUNTIME_SRC, "imageFullyTransparentPixels,", "lib/runtime.js 也从 lib/outpaint.js 复用解码口径");
eq(RUNTIME_SRC.split('maskAlphaEvidence: maskAlpha,').length - 1, 1, "取证结果只有一处接进 planOutpaintGraph（卡片与工具两条路共用同一个接缝）");
ok(RUNTIME_SRC.indexOf("const maskAlpha = await outpaintMaskAlphaEvidence(") < RUNTIME_SRC.indexOf("maskAlphaEvidence: maskAlpha,"), "取证在接之前：先取字节、再交给 planOutpaintGraph（顺序反了就等于永远没有证据）");
has(RUNTIME_SRC, "outpaint.maskAlpha = maskAlpha", "取证结果也随预览载荷透出去（排查时看得见是按哪张图判的）");
ok(LIB_SRC.indexOf("transparentPixels >= GH_MASK_WHITE_FLOOR") < LIB_SRC.indexOf("} else if (maskFromLoadImage)"), "F-R8-5：先看证据放行，再谈保守拒绝（顺序反了会把合法那支也拦掉）");
ok(LIB_SRC.indexOf("options.maskAlphaEvidence") > LIB_SRC.indexOf("1b) 0.9.10 需求⑧"), "护栏读的是调用方递进来的取证（护栏自己不联网：可测、可离线复现）");
const guardAt = LIB_SRC.indexOf("1b) 0.9.10 需求⑧");
const boardWriteAt = LIB_SRC.indexOf("1) 画板：像素边距直插");
ok(guardAt > 0 && boardWriteAt > 0 && guardAt < boardWriteAt, "空带拒绝排在画板写值之前（这条拒绝不该改动画布上任何字节）");
ok(LIB_SRC.indexOf("if (maskFromUpstream) {") < LIB_SRC.indexOf("带为空就是画板遮罩整张为黑"), "F-R8-1：先走「遮罩接自上游」那一支（取证/放行），再谈「画板自己那条带」的拒绝（顺序反了会把合法接法一起拒掉）");
ok(LIB_SRC.indexOf("if (maskFromLoadImage && transparentPixels !== null") < LIB_SRC.indexOf("} else if (maskFromLoadImage) {"), "F-R8-5 那一支内部：先按证据放行，再谈保守拒绝（两个 else-if 的次序就是判据的次序）");
ok(LIB_SRC.indexOf("const boardMaskLink = outpaintBoardMaskLink(") < LIB_SRC.indexOf("2b) 客户端画的外补蒙版"), "F-R8-1 的接线判定读在【插件 2b) 注入蒙版之前】⇒ 这里看到的连线必是作者图上的（插件那枚 dsh_outpaint_mask 还不存在），不用猜 pluginMaskIds");
eq(LIB_SRC.split("outpaintExpansionFactors(bandPads").length - 1, 1, "系数那档喂的是 bandPads（只有一处调用）");
eq(LIB_SRC.includes("outpaintExpansionFactors(geometry.padsPx"), false, "负控：老的「直接喂 geometry.padsPx」写法没回来（就是它把负边距的 bbox 弄丢的）");
ok(LIB_SRC.includes("cropFactor.bandPads = bandPads") && LIB_SRC.includes("cropFactor.bandAreaPx"), "cropFactor 里透出 bandPads/bandAreaPx（回执与测试对得上）");
ok(/export const GH_MASK_WHITE_FLOOR = 10;/.test(LIB_SRC), "白像素下限是导出的常数，别处不再写死 10");
/* R8 勘探那两条「补 裁剪遮罩/背景图像」的建议为什么不做：回填节点的 背景图像 尺寸必须等于 接缝["原像素"]，
   否则它自己抛 ValueError（遮罩裁剪V2.py:717-718），而 接缝["原始图像"] 本来就是画板那张画布 ——
   接上去只会新增失败面、没有行为增益。这里钉住「没接线」这个事实，避免下轮误接。 */
ok(REAL["25"].inputs["裁剪遮罩"] === undefined && REAL["25"].inputs["背景图像"] === undefined, "0.9.10 没有代接 25 的两根可选线（理由见文件头与 §1）");
eq(LIB_SRC.includes("裁剪遮罩:"), false, "lib/outpaint.js 里没有代接 裁剪遮罩 的代码（这条修复走的是遮罩来源本身，不是补线）");

if (failures.length > 0) {
	console.log(`\nFAILED ${failures.length}:`);
	for (const f of failures) console.log("  ✗ " + f);
	process.exit(1);
}
console.log(`\nALL PASS — ${passed} assertions, 0 failed`);
