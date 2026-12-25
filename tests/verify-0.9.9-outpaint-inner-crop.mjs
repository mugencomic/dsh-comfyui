#!/usr/bin/env node
/* tests/verify-0.9.9-outpaint-inner-crop.mjs — 0.9.9 需求①：扩图支持「负数内扩」（向内扩 = 把原图往里裁）
 *
 * 契约来源 docs/0.9.9-outpaint-explore.md（T1 勘探）+ 任务契约 t3 的验收五条。用户那条报错是入口：
 *   「core-pad 画板节点的 bottom 只接受 0..16384（这个节点不接受向内裁）：现在填了 -76px…」
 * 勘探定案的路线 a′：core-pad 一档（含 0.9.6 给 edit 工作流补的 ImagePadKJ 档）的画板节点四边只吃 ≥0，
 * 于是插件在**画板上游**插核心 `ImageCrop` 真裁掉那几条边，再让画板用 ≥0 的余量补边；遮罩按同一个 box
 * 走核心 `CropMask`；`LayerUtility: ExtendCanvasV2` 拆成独立档（它四边真机是 -99999..99999，自己会裁）。
 * 这套件钉的是（对应验收①-⑤）：
 *   ① core-pad 含负边距不再被拒（-76 那种单值、以及四边混号），守恒式 canvas = 原图(含 scale) + 四边 照旧；
 *   ② 提交体里**不会**出现写进「只接受 ≥0 输入」的负数（画板四边永远 ≥0，裁的量在预裁节点上）；
 *   ③ 预裁节点落点与接线：必须在画板上游（carrier `GetImageSize`/`linked` 量的是画布），scale≠1 时顺序是
 *      原图 → dsh_outpaint_scale → dsh_outpaint_crop → 画板；
 *   ④ 遮罩按同一个 box 走 `CropMask`，遮罩与裁后原图对齐；
 *   ⑤ 这台 ComfyUI 缺 `ImageCrop`/`CropMask` 时在**提交前**中文点名拒绝，绝不夹成 0 蒙混（缺陷 D7）；
 *   外加 D1（每轴合计而不是每边）、D5（ExtendCanvasV2 独立档 + 遮罩口径相反要点名）、D11（多块画板选块）、
 *   D13（长边吸附不吞向内裁的负边距），以及「载荷与内核同源」——卡片窗口、参数层、计划层说的是同一份口径。
 * 手法：纯内存夹具（自己搭 API 图 + 真 detectOutpaintKit / resolveOutpaintGeometry / planOutpaintGraph），
 * 全程不联网、不碰 store、不改任何用户文件；`/object_info` 用夹具喂给 `cropNodeReady`（探针本身在
 * verify-0.9.6-outpaint-chain.mjs 里已有真机假服务器那套，这里只钉「三态判定」这一层函数）。
 * 运行: node tests/verify-0.9.9-outpaint-inner-crop.mjs → 末行 ALL PASS
 */

import {
	OutpaintKitError,
	chainBoardProbeClasses,
	detectOutpaintKit,
	outpaintBandAreaPx,
	outpaintBandPads,
	outpaintBoardPayload,
	outpaintHasInnerCrop,
	planOutpaintGraph,
	precropNodesAvailable,
	resolveOutpaintGeometry,
	variantNeedsPreCrop,
} from "../lib/outpaint.js";
import { readFileSync } from "node:fs";

/* 运行期那一步是「先探再提交」，套件里没法真连 ComfyUI —— 这里退而钉源码：这条接线在，
   就不会出现「卡片放行、提交时把负数塞给 ImagePadKJ」那套裂开的链路（缺陷 D4 的根因就是两头各说一套）。 */
const RUNTIME_SRC = readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8");
const ROUTES_SRC = readFileSync(new URL("../lib/routes/outpaint.js", import.meta.url), "utf8");

let passed = 0;
const failures = [];
const ok = (cond, what) => {
	if (cond) passed += 1;
	else failures.push(what);
};
const eq = (got, want, what) => ok(got === want, `${what} —— 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
const eqJson = (got, want, what) => ok(JSON.stringify(got) === JSON.stringify(want), `${what} —— 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
const has = (haystack, needle, what) => ok(typeof haystack === "string" && haystack.includes(needle), `${what} —— 应在「${needle}」处命中，实得「${haystack}」`);
const clone = (value) => JSON.parse(JSON.stringify(value));
const bytes = (value) => JSON.stringify(value);
const section = (title) => console.log(`--- ${title} ---`);

const CROP_ID = "dsh_outpaint_crop";
const CROP_MASK_ID = "dsh_outpaint_crop_mask";
const SCALE_ID = "dsh_outpaint_scale";
const MASK_ID = "dsh_outpaint_mask";

/* ---------------- 夹具：三档画板各搭一张最小可跑的 API 图 ----------------
   都是「LoadImage → 画板 → 消费节点（width/height 从 GetImageSize 取）」这个形状：
   carrier 走 GetImageSize，正是勘探 §2.5 里「预裁必须在画板上游」那条硬约束的判据所在。 */
const coreGraph = () => ({
	"10": { class_type: "LoadImage", inputs: { image: "src.png", upload: "image" }, _meta: { title: "原图" } },
	"20": {
		class_type: "ImagePadKJ",
		inputs: { image: ["10", 0], left: 0, right: 0, top: 0, bottom: 0, extra_padding: 0, pad_mode: "color", color: "#808080" },
		_meta: { title: "画板（core-pad 档）" },
	},
	"21": { class_type: "GetImageSize", inputs: { image: ["20", 0] } },
	"30": { class_type: "MyConditioning", inputs: { image: ["20", 0], width: ["21", 0], height: ["21", 1] } },
	"40": { class_type: "SaveImage", inputs: { images: ["30", 0] } },
});
const extendGraph = () => ({
	"10": { class_type: "LoadImage", inputs: { image: "src.png", upload: "image" }, _meta: { title: "原图" } },
	"20": {
		class_type: "LayerUtility: ExtendCanvasV2",
		inputs: { image: ["10", 0], invert_mask: true, top: 0, bottom: 0, left: 0, right: 0, color: "#808080" },
		_meta: { title: "画板（ExtendCanvasV2）" },
	},
	"21": { class_type: "GetImageSize", inputs: { image: ["20", 0] } },
	"30": { class_type: "MyConditioning", inputs: { image: ["20", 0], width: ["21", 0], height: ["21", 1] } },
});
const visualGraph = () => ({
	"10": { class_type: "LoadImage", inputs: { image: "src.png", upload: "image" }, _meta: { title: "原图" } },
	"49": {
		class_type: "孤海外补画板可视化",
		inputs: { 图像: ["10", 0], 单位: "百分比", 左: 0, 右: 0, 上: 0, 下: 0, 最大输出长边: 0, 整除数: 0, 外补颜色: "#808080" },
		_meta: { title: "画板（孤海外补画板可视化）" },
	},
	"21": { class_type: "GetImageSize", inputs: { image: ["49", 0] } },
	"30": { class_type: "MyConditioning", inputs: { image: ["49", 0], width: ["21", 0], height: ["21", 1] } },
});
const boardOf = (kit, graph) => kit.boards.find((b) => b.id === kit.boardId) ?? null;
const plan = (graph, kit, geometry, options = {}) => planOutpaintGraph(graph, kit, geometry, { keepKit: true, padColor: "#808080", ...options });
const geom = (kit, graph, margins, extra = {}) => resolveOutpaintGeometry({ margins, sourceWidth: 800, sourceHeight: 600, board: boardOf(kit, graph), ...extra }).geometry;
const throwsKit = (fn) => {
	try {
		fn();
		return null;
	} catch (error) {
		return error instanceof OutpaintKitError ? error : new Error(`不是 OutpaintKitError：${error && error.message}`);
	}
};
const writtenAt = (planned, node, input) => planned.written.filter((row) => row.node === node && row.input === input).map((row) => row.value);

/* ================= 1. 档位识别：三档各自认出来，core-pad 不再吞 ExtendCanvasV2（D5） ================= */
section("1. detectOutpaintKit：三档画板各自认出来（ExtendCanvasV2 从 core-pad 里拆出来）");

const coreKit = detectOutpaintKit(coreGraph());
eq(coreKit.detected, true, "core-pad 夹具图 detected");
eq(coreKit.boardId, "20", "认到的画板是 #20 ImagePadKJ");
eq(coreKit.boards[0].variant, "core-pad", "ImagePadKJ → variant core-pad");
eq(coreKit.level, "core-pad", "core-pad 档的 level 仍是 core-pad（保真度档序不变）");

const extendKit = detectOutpaintKit(extendGraph());
eq(extendKit.detected, true, "ExtendCanvasV2 夹具图 detected（以前它也并进 core-pad，四边窗口被报成 0..16384）");
eq(extendKit.boardId, "20", "认到的画板是 #20");
eq(extendKit.boards[0].variant, "extend-canvas", "D5：LayerUtility: ExtendCanvasV2 现在是独立 variant extend-canvas");
eq(extendKit.level, "core-pad", "它的 level 仍归 core-pad 档（没有孤海那套裁剪/还原回路）");

const visualKit = detectOutpaintKit(visualGraph());
eq(visualKit.boards[0].variant, "visual", "孤海外补画板可视化 → variant visual（回归：这一档一字不动）");

/* D11：图里同时有 core 画板和孤海可视画板时，选块不再按 JSON 键序掷骰子（勘探探针：旧口径 boardId 会落到 #2） */
const mixed = { ...coreGraph(), ...visualGraph(), "49": visualGraph()["49"] };
const mixedKit = detectOutpaintKit(mixed);
eq(mixedKit.boardId, "49", "D11：两块画板都在时选能力更高的那块（孤海外补画板可视化 #49），不再按图里键序落到 ImagePadKJ");
eq(mixedKit.boards[0].variant, "visual", "D11：boards 列表也按档序排，第一块就是写入目标");
ok(mixedKit.notes.some((n) => n.includes("块可用画板")), "D11：选块留了点名 note（哪块是写入目标、其余不动）");
const singleKit = detectOutpaintKit(coreGraph());
ok(!singleKit.notes.some((n) => n.includes("块可用画板")), "D11 对照：只有一块画板时不多嘴（ranked 排序对单块是 no-op）");

/* ================= 2. 参数层：core-pad 放行负数、上限是每轴合计（D1）、吸附不吞负边距（D13） ========= */
section("2. 参数层：向内扩放行 + 每轴合计上限 + 长边吸附只吸向外补边");

const mixedMargins = { left: -76, right: 40, top: -120, bottom: 28 };
const coreGeom = geom(coreKit, coreGraph(), mixedMargins);
eqJson(coreGeom.padsPx, mixedMargins, "core-pad：四边原样进 geometry（旧口径在这里抛「只接受 0..16384」，卡片则把 -76 静默夹成 0）");
eqJson([coreGeom.canvas.width, coreGeom.canvas.height], [764, 508], "守恒：画布 = 原图 + 四边（800−76+40 × 600−120+28）");

const axisOver = resolveOutpaintGeometry({ margins: { left: -500, right: -400, top: 0, bottom: 0 }, sourceWidth: 800, sourceHeight: 600, board: boardOf(coreKit, coreGraph()) });
eqJson([axisOver.geometry.padsPx.left, axisOver.geometry.padsPx.right], [-444, -355], "D1 core-pad：每轴【合计】−900 超上限 −799（这一轴保底 1px）→ 按原比例分摊 floor(799×500/900+0.5)=444");
eq(axisOver.geometry.canvas.width, 1, "D1：分摊后这一轴结到保底 1px，守恒式跟着结清");
ok(axisOver.notes.some((n) => n.includes("向内裁合计 -900px") && n.includes("至少留 1px")), "D1：分摊不静默，note 点名合计、上限与档名");

const visualOver = resolveOutpaintGeometry({ margins: { left: -950, right: 0, top: 0, bottom: 0 }, sourceWidth: 1000, sourceHeight: 1000, board: boardOf(visualKit, visualGraph()) });
eq(visualOver.geometry.padsPx.left, -900, "D1 visual：孤海节点 _limit_crops 的每轴 90% 口径（每边口径会算出 100×1000 的假画布，节点实际跑 100×100）");

const dirGraph = {
	"10": { class_type: "LoadImage", inputs: { image: "src.png" } },
	"20": { class_type: "孤海外补画板按方向", inputs: { 图像: ["10", 0], 单位: "像素", 左: 0, 右: 0, 上: 0, 下: 0 } },
};
const dirKit = detectOutpaintKit(dirGraph);
eq(dirKit.boards[0].variant, "direction", "按方向画板 → variant direction（真机四边就是 0..3000）");
const dirErr = throwsKit(() => resolveOutpaintGeometry({ margins: { left: -10, right: 0, top: 0, bottom: 0 }, sourceWidth: 800, sourceHeight: 600, board: boardOf(dirKit, dirGraph) }));
ok(dirErr instanceof OutpaintKitError, "按方向一档仍然中文拒绝向内裁（这一档节点没有负数输入，插件也不给它造预裁 —— 不假装支持）");
has(dirErr?.message, "只接受 0..3000", "拒绝文案给出这一档的真实窗口");
has(dirErr?.message, "它自己就能向内裁", "D2：文案不再说「只有孤海能向内裁」这句假话，改成说清哪几档能、怎么变成能");

const shrinkNeg = resolveOutpaintGeometry({ margins: { left: -500, right: 1600, top: 0, bottom: 0 }, sourceWidth: 3000, sourceHeight: 1000, board: boardOf(coreKit, coreGraph()), encoderMaxSide: 4096, encoderStrictCrop: false, snap: 8 });
eqJson([shrinkNeg.geometry.padsPx.left, shrinkNeg.geometry.padsPx.right], [-500, 1596], "D13：长边超上限时只吸【向外】的补边，向内裁的 −500 原样保留（旧口径一见负数就报 400，内扩与大画布被绑死）");
eq(shrinkNeg.geometry.canvas.width, 4096, "D13：吸附照样把长边结到编码器上限");

/* ================= 3. 计划层：core-pad 的预裁节点（验收①②③） ================================== */
section("3. 计划层 core-pad：负边距 → 上游插核心 ImageCrop，画板只吃 ≥0");

/* 用户那条原样报错的输入：bottom = -76 */
const userGraph = coreGraph();
const userKit = detectOutpaintKit(userGraph);
const userGeom = geom(userKit, userGraph, { left: 0, right: 0, top: 0, bottom: -76 });
const userPlan = plan(userGraph, userKit, userGeom, { cropNodeReady: true });
eq(userGeom.canvas.width, 800, "用户那条 -76（只动下边）：宽不变");
eq(userGeom.canvas.height, 524, "用户那条 -76：高 600−76=524（守恒）");
eq(userGraph[CROP_ID]?.class_type, "ImageCrop", "向内扩的兑现体：在画板上游插核心 ImageCrop（不是把负数塞给画板）");
eqJson(userGraph[CROP_ID].inputs, { image: ["10", 0], width: 800, height: 524, x: 0, y: 0 }, "预裁 box：从原图 (0,0) 裁出 800×524");
eqJson(userGraph["20"].inputs.image, [CROP_ID, 0], "画板的 image 输入改接预裁之后（预裁在原图与画板中间）");
eqJson([userGraph["20"].inputs.left, userGraph["20"].inputs.right, userGraph["20"].inputs.top, userGraph["20"].inputs.bottom], [0, 0, 0, 0], "验收②：写进 ImagePadKJ 的四边永远 ≥0（裁掉的量在预裁节点上，不在这里）");
ok(userPlan.written.filter((row) => row.node === "20" && ["left", "right", "top", "bottom"].includes(row.input)).every((row) => !row.value.startsWith("-")), "验收②：落点表里没有一条负值写进只接受 ≥0 的输入");
ok(userPlan.notes.some((n) => n.includes("ImageCrop") && n.includes("向内扩")), "回执点名了预裁节点与裁掉的边（不是静默改图）");

/* 四边混号（左/上向内、右/下向外）：box 与余量都要结清 */
const mixGraph = coreGraph();
const mixKit = detectOutpaintKit(mixGraph);
const mixGeom = geom(mixKit, mixGraph, mixedMargins);
const mixPlan = plan(mixGraph, mixKit, mixGeom, { cropNodeReady: true });
eqJson(mixGraph[CROP_ID].inputs, { image: ["10", 0], width: 724, height: 480, x: 76, y: 120 }, "混号：x/y = 左/上的向内裁，width/height = 原图减去两侧向内裁（800−76, 600−120）");
eqJson([mixGraph["20"].inputs.left, mixGraph["20"].inputs.right, mixGraph["20"].inputs.top, mixGraph["20"].inputs.bottom], [0, 40, 0, 28], "混号：向内裁转成 0，向外的补边原样留给画板（四边之和不变）");
eq(mixGraph["20"].inputs.color, "#808080", "core-pad 的外补底色仍是那枚灰（ImagePadKJ 的 color 输入）");
eqJson(mixGraph["21"].inputs.image, ["20", 0], "验收③：carrier GetImageSize 仍量画板（预裁在画板上游，量到的是补边后的画布）");
eqJson(mixGraph["30"].inputs.width, ["21", 0], "验收③：消费节点的 width/height 仍从尺寸节点取（预裁没有绕过 carrier 这条线）");
eq(mixGeom.canvas.width, mixGraph[CROP_ID].inputs.width + mixGraph["20"].inputs.left + mixGraph["20"].inputs.right, "验收①：预裁宽 + 画板左右 = 插件预测的画布宽（节点跑出来就是这个数）");
eq(mixGeom.canvas.height, mixGraph[CROP_ID].inputs.height + mixGraph["20"].inputs.top + mixGraph["20"].inputs.bottom, "验收①：预裁高 + 画板上下 = 插件预测的画布高");
ok(mixPlan.injected.includes(CROP_ID), "injected 里点名预裁节点（落点表与注入清单一致）");

/* 没有负数：一个节点都不多插（对照，防「为了内扩把正向路径也改掉」） */
const outGraph = coreGraph();
const outKit = detectOutpaintKit(outGraph);
const outPlan = plan(outGraph, outKit, geom(outKit, outGraph, { left: 60, right: 60, top: 40, bottom: 40 }), { cropNodeReady: false });
eq(outGraph[CROP_ID], undefined, "对照：四边都 ≥0 时不注入预裁节点（也不该探 ImageCrop —— cropNodeReady 传 false 都不影响）");
eqJson([outGraph["20"].inputs.left, outGraph["20"].inputs.right, outGraph["20"].inputs.top, outGraph["20"].inputs.bottom], [60, 60, 40, 40], "对照：向外补边照旧直插画板");
eq(outPlan.notes.some((n) => n.includes("ImageCrop")), false, "对照：没有向内扩就不出现预裁说明");

/* scale≠1：顺序必须是 原图 → scale → crop → 画板，且 box 用缩放后像素 */
const scaleGraph = coreGraph();
const scaleKit = detectOutpaintKit(scaleGraph);
const scaleGeom = geom(scaleKit, scaleGraph, mixedMargins, { scale: 0.5 });
eqJson([scaleGeom.scaledSource.width, scaleGeom.scaledSource.height], [400, 300], "scale=0.5：缩放后原图 400×300");
eqJson([scaleGeom.canvas.width, scaleGeom.canvas.height], [364, 208], "scale=0.5：画布 = 缩放后原图 + 四边（400−76+40 × 300−120+28）");
plan(scaleGraph, scaleKit, scaleGeom, { cropNodeReady: true });
eqJson(scaleGraph[SCALE_ID]?.inputs?.image, ["10", 0], "scale 节点在原图之后");
eqJson(scaleGraph[CROP_ID]?.inputs?.image, [SCALE_ID, 0], "验收③：预裁接在 scale 之后（box 用缩放后像素，不能对未缩放的图裁）");
eqJson(scaleGraph[CROP_ID].inputs, { image: [SCALE_ID, 0], width: 324, height: 180, x: 76, y: 120 }, "验收③：缩放后 box 400−76=324 × 300−120=180，左上角仍是 (76,120)");
eqJson(scaleGraph["20"].inputs.image, [CROP_ID, 0], "验收③：画板读的是 原图→scale→crop 的末端");
eq(scaleGraph[CROP_ID].inputs.width + scaleGraph["20"].inputs.left + scaleGraph["20"].inputs.right, scaleGeom.canvas.width, "scale≠1 也逐像素守恒");

/* ================= 4. 计划层：遮罩按同一个 box（验收④） ======================================= */
section("4. 遮罩：客户端蒙版 → CropMask 同一个 box → 画板");

const maskGraph = coreGraph();
const maskKit = detectOutpaintKit(maskGraph);
const maskGeom = geom(maskKit, maskGraph, mixedMargins);
const maskPlan = plan(maskGraph, maskKit, maskGeom, { cropNodeReady: true, maskRef: "mask.png" });
eq(maskGraph[MASK_ID]?.class_type, "LoadImage", "客户端画的蒙版仍是上传 LoadImage（0.9.6 口径不变）");
eq(maskGraph[CROP_MASK_ID]?.class_type, "CropMask", "验收④：遮罩走核心 CropMask（只裁 MASK，不碰图像）");
eqJson(maskGraph[CROP_MASK_ID].inputs, { mask: [MASK_ID, 1], width: 724, height: 480, x: 76, y: 120 }, "验收④：CropMask 的 box 与 ImageCrop 逐字相同（遮罩与裁后原图对齐）");
eqJson(maskGraph["20"].inputs.mask, [CROP_MASK_ID, 0], "验收④：画板的 mask 读的是裁后的遮罩");
ok(maskPlan.notes.some((n) => n.includes("CropMask")), "验收④：回执点名遮罩也走了同一个 box");
const maskNoNeg = coreGraph();
const noNegKit = detectOutpaintKit(maskNoNeg);
plan(maskNoNeg, noNegKit, geom(noNegKit, maskNoNeg, { left: 60, right: 60, top: 40, bottom: 40 }), { cropNodeReady: true, maskRef: "mask.png" });
eq(maskNoNeg[CROP_MASK_ID], undefined, "对照：没有向内裁就不插 CropMask（蒙版落点仍是 0.9.6 那条直连）");
eqJson(maskNoNeg["20"].inputs.mask, [MASK_ID, 1], "对照：蒙版仍接 LoadImage 的 MASK 输出（1=外补区口径不变）");

/* ================= 5. ImageCrop 不可用：提交前中文拒绝，绝不夹成 0（验收⑤ / 缺陷 D7） ============ */
section("5. 这台缺 ImageCrop：提交前点名拒绝（不静默丢边、不夹 0 蒙混）");

const missGraph = coreGraph();
const missKit = detectOutpaintKit(missGraph);
const missGeom = geom(missKit, missGraph, mixedMargins);
const missBefore = bytes(missGraph);
const missErr = throwsKit(() => plan(missGraph, missKit, missGeom, { cropNodeReady: false }));
ok(missErr instanceof OutpaintKitError, "验收⑤：cropNodeReady=false → 提交前 OutpaintKitError（不是提交后被 ComfyUI 拒）");
has(missErr?.message, "ImageCrop", "验收⑤：拒绝文案点名缺的是哪个节点类");
has(missErr?.message, "不会把负边距夹成 0", "验收⑤：明说不会夹 0 蒙混（那等于偷偷不裁，正是缺陷 D7）");
has(missErr?.message, "孤海外补画板可视化", "验收⑤：给出可执行的出路（换成能向内裁的画板 / 升级 ComfyUI / 改成 ≥0）");
eq(bytes(missGraph), missBefore, "验收⑤：拒绝发生在写图之前 —— 那张图一个字节都没被改（不会留下半改的提交体）");

const unknownGraph = coreGraph();
const unknownKit = detectOutpaintKit(unknownGraph);
const unknownPlan = plan(unknownGraph, unknownKit, geom(unknownKit, unknownGraph, mixedMargins), {});
eq(unknownGraph[CROP_ID]?.class_type, "ImageCrop", "读数没拿到（cropNodeReady=undefined）时照常注入预裁：核心节点，绝大多数 ComfyUI 都有");
ok(unknownPlan.notes.some((n) => n.includes("没有取 /object_info 读数")), "但 note 明说这趟没探过、缺了会怎么报（不谎报成已确认）");

const looseGraph = { ...coreGraph(), "20": { ...coreGraph()["20"], inputs: { ...coreGraph()["20"].inputs, image: "src.png" } } };
const looseKit = detectOutpaintKit(looseGraph);
const looseErr = throwsKit(() => plan(looseGraph, looseKit, geom(looseKit, looseGraph, mixedMargins), { cropNodeReady: true }));
ok(looseErr instanceof OutpaintKitError, "画板的图像输入没有上游可插时中文拒绝（预裁无处可落，也不能假装裁过）");
has(looseErr?.message, "没有上游可插", "文案说的是真实原因（这一档画板的图像输入被接成了字面值）");

/* 探针三态：不联网也能钉住「有 / 没有 / 没读数」这套判定 */
section("5b. 预裁节点的 /object_info 三态判定（不联网）");
const probeClasses = chainBoardProbeClasses();
ok(probeClasses.includes("ImageCrop") && probeClasses.includes("CropMask"), "预裁节点搭增链探针同一趟读数（同一份 60s 缓存，不多一次往返）");
eq(precropNodesAvailable({ ImageCrop: { input: {} }, CropMask: { input: {} } }), true, "两个都在 → true");
eq(precropNodesAvailable({ ImageCrop: null, CropMask: null }), false, "404 = 确定这台没有 → false（提交前拒绝）");
eq(precropNodesAvailable({}), null, "读数没拿到 → null（不谎报成「没有」，照常注入并留 note）");
eq(variantNeedsPreCrop("core-pad"), true, "只有 core-pad 这一档需要预裁");
eq(variantNeedsPreCrop("visual"), false, "孤海可视化节点自己吃负数，不预裁");
eq(variantNeedsPreCrop("extend-canvas"), false, "ExtendCanvasV2 自己吃负数，不预裁");
eq(variantNeedsPreCrop(null), false, "认不出画板 → 不预裁（也不假装能裁）");
eq(outpaintHasInnerCrop({ padsPx: mixedMargins }), true, "四边含负数 → 这次要预裁");
eq(outpaintHasInnerCrop({ padsPx: { left: 1, right: 2, top: 3, bottom: 4 } }), false, "四边都 ≥0 → 不探 ImageCrop（无负值路径不多一次往返）");

section("5c. 运行期接线：提交前探一次，把三态传给 planOutpaintGraph");
/* 0.9.11 R2（方案 A1）换口径：探针的前置条件从「这一档需要上游预裁」放宽成「这次有向内裁」——
   四边全负那一发现在由插件自己插核心 ImageCrop（只裁不采样），visual / extend-canvas 两档虽然自己会裁，
   这一发压根不经过它们。放宽只发生在【有负边距】这一支，无向内裁的路径逐字不变、仍旧不多一次往返。 */
ok(RUNTIME_SRC.includes("if (outpaintHasInnerCrop(outpaint.geometry)) {"), "运行期只在「这次真有负边距」时才联网探读数（无向内裁的路径不多一次往返）");
ok(RUNTIME_SRC.includes("needsPreCrop: variantNeedsPreCrop(boardVariant)"), "这一档要不要上游预裁仍旧算得出来，并留在回执 cropProbe 里（放宽的是探针，不是把档位判定丢掉）");
ok(RUNTIME_SRC.includes("cropNodeReady = precropNodesAvailable(probe.options)"), "读数的三态直接传下去（true/false/null，不在这一步替 planOutpaintGraph 猜）");
ok(/cropNodeReady,/.test(RUNTIME_SRC), "cropNodeReady 进了 planOutpaintGraph 的 options（漏了这一句 = 提交期永远不会拒绝，就是缺陷 D7 的复活路径）");
ok(RUNTIME_SRC.includes("outpaint.cropProbe ="), "这一发的判定留在回执里（缺节点被拒时用户能看到是哪台、哪一档）");
ok(!ROUTES_SRC.includes("precropNodesAvailable"), "对照：卡片那条 GET 路不探预裁（首帧不该联网；诚实性由提交前的中文拒绝保证，不是靠卡片提前装作不能）");

/* ================= 6. ExtendCanvasV2 档：节点自己裁；遮罩口径相反要点名（D5） ===================== */
section("6. extend-canvas 档：负数直写节点（不插预裁）；蒙版口径相反 → 中文拒绝");

const extGraph = extendGraph();
const extKit = detectOutpaintKit(extGraph);
const extGeom = geom(extKit, extGraph, mixedMargins);
plan(extGraph, extKit, extGeom, { cropNodeReady: false });
eq(extGraph[CROP_ID], undefined, "ExtendCanvasV2 不需要预裁节点（哪怕这台没有 ImageCrop）");
eqJson([extGraph["20"].inputs.left, extGraph["20"].inputs.right, extGraph["20"].inputs.top, extGraph["20"].inputs.bottom], [-76, 40, -120, 28], "D5：四边原样写负数（真机窗口 -99999..99999，节点自己 canvas = 原图 + 四边）");
eq(extGraph["20"].inputs.color, "#808080", "外补底色写进它的 color 输入（没有 外补颜色 这个中文名）");
eq(extGeom.canvas.width, extGraph["20"].inputs.left + extGraph["20"].inputs.right + 800, "D5：守恒式与节点自己的算法同源（800 + 左 + 右）");
const extDeep = resolveOutpaintGeometry({ margins: { left: -5000, right: 0, top: 0, bottom: 0 }, sourceWidth: 800, sourceHeight: 600, board: boardOf(extKit, extGraph) });
eqJson([extDeep.geometry.padsPx.left, extDeep.geometry.canvas.width], [-799, 1], "D5：这一档的向内裁上限也是每轴合计（窗口 −3000 先夹，再按每轴保底 1px 分摊）");
const extMaskErr = throwsKit(() => plan(extendGraph(), detectOutpaintKit(extendGraph()), geom(extKit, extGraph, mixedMargins), { maskRef: "mask.png" }));
ok(extMaskErr instanceof OutpaintKitError, "D5：ExtendCanvasV2 + 蒙版 → 中文拒绝（它 1=原图区，插件画的是 1=外补区，接上去会补错地方）");
has(extMaskErr?.message, "遮罩口径与插件相反", "D5：点名真实原因，并说明向内扩照常可用（只是这一档先别画蒙版）");
has(extMaskErr?.message, "只用四边边距", "D5：给出可执行的出路（这一档向内扩照常可用），不替用户取反改语义");

/* ================= 7. visual 档【退路】回归：这台没探到核心 ImageCrop ⇒ 负值仍直写孤海画板 ========= */
/* 0.9.11 复测② D6 之后，visual 档的**首选**路是「上游预裁 + 守恒转边距」（§9 钉那条）；这一节钉的是
   `cropNodeReady:false` 的退路：节点自己吃负数，四边原样写。退路上新增一条**必须印出来**的风险 note
   （那条老路在四边含负数时遮罩会退化 = 复测②「成图和原图无关」的现场），所以 0.9.9 当年那条
   「回执不扯预裁」改成：可以提 ImageCrop（讲清缺它才退这条），但不得用完成时态声称这一趟裁过。 */
section("7. 退路回归：这台没有核心 ImageCrop ⇒ 孤海外补画板可视化 自己吃负数（并点名退路风险）");

const visGraph = visualGraph();
const visKit = detectOutpaintKit(visGraph);
const visPlan = plan(visGraph, visKit, geom(visKit, visGraph, mixedMargins), { cropNodeReady: false });
eq(visGraph[CROP_ID], undefined, "visual 档不插预裁（这台没有 ImageCrop 也无所谓）");
eqJson([visGraph["49"].inputs["左"], visGraph["49"].inputs["右"], visGraph["49"].inputs["上"], visGraph["49"].inputs["下"]], [-76, 40, -120, 28], "visual：四边含负值原样写进节点（真机 -3000..3000）");
eq(visGraph["49"].inputs["单位"], "像素", "visual：单位仍被切到「像素」（百分比会跟着原图二次取整）");
ok(visPlan.notes.some((n) => n.includes("自己裁") && n.includes("复测②")), "0.9.11 复测② D6：退回节点自裁时，回执必须点名那条老路的遮罩退化风险与出路（跑通 ≠ 原图留住了）");
ok(!visPlan.notes.some((n) => n.includes("已在画板上游") || n.includes("已裁掉")), "D6 负控：这条路没走，回执就不能用完成时态声称这一趟预裁过（只准说缺什么、怎么办）");

/* ================= 8. 载荷与内核同源：卡片窗口说的是同一份口径 ================================= */
section("8. 卡片载荷：padRule 就是内核那份（客户端窗口与服务端规则不会各说一套）");

const cardCore = outpaintBoardPayload({ graph: coreGraph(), entryName: "core", source: { width: 800, height: 600 }, raw: { padsPx: mixedMargins }, lenient: true });
eq(cardCore.padRule?.variant, "core-pad", "core-pad 条目的载荷报的是 core-pad 口径");
eq(cardCore.padRule?.min, -3000, "载荷窗口下限已经是 −3000（以前是 0：卡片把键入的 −76 静默夹成 0，正是用户报错的另一半）");
eq(cardCore.padRule?.preCrop, true, "载荷把「这一档靠插件预裁」写清（卡片据此解释负数是插件兑现的）");
eq(cardCore.padRule?.cropKeepMin, 1, "载荷带上每轴保底（客户端镜像算上限要用它，不另起第二套）");
eq(cardCore.padRule?.forbidCrop, undefined, "载荷里不再有 forbidCrop（那条文案的触发条件从数据里消失了）");
eqJson([cardCore.geometry?.canvas?.width, cardCore.geometry?.canvas?.height], [764, 508], "载荷的几何与内核同一份（卡片预览画的裁框 = 提交后节点产出）");
const cardExt = outpaintBoardPayload({ graph: extendGraph(), entryName: "ext", source: { width: 800, height: 600 }, raw: { padsPx: mixedMargins }, lenient: true });
eq(cardExt.padRule?.variant, "extend-canvas", "D5：ExtendCanvasV2 条目的载荷口径独立（不再被报成 0..16384 的 core-pad）");
eq(cardExt.padRule?.nativeCrop, true, "载荷标出「节点自己裁」，客户端不必猜要不要预裁");
const cardDir = outpaintBoardPayload({ graph: dirGraph, entryName: "dir", source: { width: 800, height: 600 }, raw: { padsPx: { left: 10, right: 10, top: 10, bottom: 10 } }, lenient: true });
eqJson([cardDir.padRule?.min, cardDir.padRule?.max], [0, 3000], "按方向一档的窗口仍是 0..3000（这一档真的不能向内裁，窗口不说假话）");
eq(cardDir.padRule?.forbidCrop, true, "这一档的 forbidCrop 保留（拒绝文案由它触发，不是被屏蔽掉）");

/* ================= 9. 交接 0.9.10 需求⑧（R8）：空带护栏不吞掉 0.9.9 的内扩 ================
   0.9.10 在 GH 的 遮罩裁剪/回填 链上新加了一条护栏：四边没有一条向外补（外补带面积 < 10px）⇒ 提交前点名拒绝
   （细则与真图取证在 tests/verify-0.9.10-outpaint-inner.mjs）。这套件要钉的是它【没有】把 0.9.9 的内扩管死：
   core-pad / visual / extend-canvas 三档夹具都没有 GH 的 遮罩裁剪 节点 ⇒ 护栏的两个条件（吃画板遮罩的裁剪节点 +
   带为空）只成立一半，计划照旧；而混号四边在 core-pad 一档被 0.9.9 转成 ≥0 的画板边距后，向外的带恒非空。 */
section("9. 交接 0.9.10 R8：空带护栏只在 GH 裁剪链上生效，0.9.9 的内扩三档照旧能计划");
const allIn = { left: -100, right: -100, top: -100, bottom: -100 };
const coreAllGraph = coreGraph();
const coreAllKit = detectOutpaintKit(coreAllGraph);
eq(coreAllKit.cropId, null, "core-pad 夹具没有 GH 的遮罩裁剪节点（R8 护栏的条件之一不成立）");
const coreAllErr = throwsKit(() => plan(coreAllGraph, coreAllKit, geom(coreAllKit, coreAllGraph, allIn), { cropNodeReady: true }));
eq(coreAllErr, null, "core-pad 四边全负：不被 R8 拒（这条链上全黑遮罩不会像 GH 那样被换成全白，向内裁由插件预裁兑现）");
eqJson([coreAllGraph["20"].inputs.left, coreAllGraph["20"].inputs.right, coreAllGraph["20"].inputs.top, coreAllGraph["20"].inputs.bottom], [0, 0, 0, 0], "core-pad 四边全负：画板四边写 0，裁的量全在预裁节点上（0.9.9 的落点一字未改）");
eqJson([coreAllGraph[CROP_ID].inputs.width, coreAllGraph[CROP_ID].inputs.height], [600, 400], "core-pad 四边全负：原图 800×600 先裁成 600×400（每边各 −100）");
eq(outpaintBandAreaPx(outpaintBandPads(allIn), { width: 600, height: 400 }), 0, "这条链上「向外的带」确实为 0 —— 护栏只在外补带会被 GH 换成全白的那条链上才拒（两个条件都要成立）");
const visAllGraph = visualGraph();
/* 0.9.11 复测② D6 改钉（队长 2026-12-24）：visual 档在**这一趟没取 /object_info 读数**（这里 options 缺省
   ⇒ cropNodeReady === undefined）时改由插件在画板上游预裁 —— 与上面 :344-347 core-pad 那两条同一口径
   （:254 的旧钉：「读数没拿到照常注入预裁」）。旧钉（负值原样直写画板）没有删，它活在 :311-315 那一支
   `cropNodeReady:false`（这台确定缺核心节点 ⇒ 退回节点自裁的老语义）。R8 护栏仍不掺和：这套件三档夹具
   都没有 GH 的 遮罩裁剪 节点，护栏的两个条件只成立一半。 */
plan(visAllGraph, visKit, geom(visKit, visAllGraph, allIn));
eqJson([visAllGraph["49"].inputs["左"], visAllGraph["49"].inputs["右"], visAllGraph["49"].inputs["上"], visAllGraph["49"].inputs["下"]], [0, 0, 0, 0], "D6：visual 四边全负 → 裁的量转进预裁节点，写进画板的四边是 ≥0（以前原样直写 -100，那条路会让画板自造的补边遮罩退化 ⇒ 整张重绘、原图不守恒）");
eqJson([visAllGraph[CROP_ID]?.inputs?.width, visAllGraph[CROP_ID]?.inputs?.height], [600, 400], "D6：预裁节点真的插了（原图 800×600 先裁成 600×400，每边各 −100）");
const mixedBand = outpaintBandAreaPx(outpaintBandPads(mixedMargins), { width: 764, height: 508 });
ok(mixedBand > 0, `core-pad 的混号四边（${JSON.stringify(mixedMargins)}）在画布 764×508 上向外的带非空（${mixedBand}px²）⇒ 就算挂到 GH 链上也不会被 R8 拒`);

/* ================= 收尾 =============================================================== */
console.log(`\nverify-0.9.9-outpaint-inner-crop: ${passed} 项检查，失败 ${failures.length} 项`);
if (failures.length > 0) {
	for (const line of failures) console.log(`FAIL: ${line}`);
	process.exit(1);
}
console.log("ALL PASS");
