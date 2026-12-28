/* verify-outpaint-params.mjs — 0.9.0 需求②/⑤：扩图全参数 + 外补链识别/剪链（t2）
 *
 * 盯的七件事（全离线：不连 ComfyUI、不写 store/、tmp/、sessions/）：
 *   §A 像素 ↔ 百分比 / 扩大比例 → 像素（孤海 49 节点口径：左右按宽、上下按高）；
 *   §B 目标比例 + 卡片内 mp → 画布宽高（Captain 裁定 #1：只做这张卡内的换算）；
 *   §C resolveOutpaintGeometry：0.8.x 的 left/right/top/bottom 原样能用，margins/ratios/ratio+mp/
 *      width+height/scale/snap/translated 都能算，非法值一律中文且点名字段 + 允许范围；
 *   §D 外补链识别：孤海外补画板（level=goohai-board）、core-pad（ImagePadForOutpaint）两档命中，
 *      没有画板的图 level=none，kitMissingError 点名需要哪类节点 + 有哪些条目可用；
 *   §E planOutpaintGraph：像素直插画板、作者提示词链（DF_Text_Box + easy string → easy promptConcat）
 *      被剪掉并换成插件注入的 {{prompt}} 节点、GH_MaskCropV2 守恒钉档并摘掉孤海数学链、
 *      图像缩放V2_孤海 的 将边缩缩放 换成插件常量、keepKit=false 摘掉 GH_CropRestore；
 *   §F 减灰句「移除图像中的灰色区域，无缝自然延展为完整图像。」：空提示词只发这一句、追加恰好一次、
 *      用户已写（哪怕标点不同）不重复；
 *   §G 参数落点走既有占位符机制：autoBind(kind="outpaint") 把中文输入名绑成新的 PH_VOCAB 占位符；
 *      路由的纯函数侧（体校验 / query→内核入参 / board payload / run params 映射）；
 *      RUN_PREPARE_STEPS 里 outpaint-params 在 outpaint-canvas 之前、upload-image-slots 之后、
 *      draw-count-and-landing 之前。
 *   §H–§J（t16）：真导出夹具上的直插/剪链对账与节点窗口口径；
 *   §K（t30 验收④）：无损 JSON 出口（makeJsonSafe + geometry 缺席不塞 count 键）、preview:true 的
 *      预览载荷（与卡片 board 同构）、index.js 那条工具的文案与两条入口都在。
 *   §L（t40）：preview 的 oneOf + 字符串归一、workflow 省略走 ★ 缺省（含零条目时的中文点名）、
 *      原图取图 URL 与那条新路由的读盘面（守卫的每条拒绝分支）；
 *   §M（t45，t42 复审 N1/N2）：flag 三处口径同源（把描述里的枚举反解出来做集合对账）+ 取图路由删掉
 *      进程 cwd 兜底根 + CORP 响应头（真跑 HTTP 核对响应头）；
 *   §N（t49，t46 复审 N1/N2）：board 铸出来的 source.url 必须能被 guard 读回（能力票语义 + 票绑
 *      size/mtimeMs 的防替换反证 + 签名重放反证）+ 「精确拼写」与「内核归一大小写不敏感」分层的文案钉。
 *   §O（t14，t12 交接③）：路由级 lenient 边界（HTTP 层）—— 卡片首帧 raw={} 走宽松 → 200 + 四边全 0 +
 *      kit/limits/padRule/ratios/notes 齐备；run 同样空参数仍 400 点名 margins；超大原图（5000×4000）仍 400
 *      编码器上限那句；坏值（ratio/left/mode）在 board 路由层 400 且文案与严格内核一字不差。
 *   §P（0.9.1 t5）：backlog P3-c（padsPx 未知时 pad_* 的夹取 + note）、t8 复核 F-4（imageHasAlpha 的
 *      true/false/null 三档）、t8 复核 F-1（debug 探针落盘提成 landOutpaintDebugProbes 后，零真产物那条
 *      throw 之前也落一次 + 顺序针）。§P3 那段只对**本机回环**的一个假 /view 发请求，仍不连 ComfyUI。
 *   §Q（0.9.3 t18）：像素吸附那扇窗服务端抬到 0–48，与卡片滑条（0/48/16）同源 —— 内核接受 20/48/0、
 *      拒 49 与 -1 且文案印新范围；卡片那三个常量当事实读进来做同源钉；board 载荷与 HTTP 层各钉一遍
 *      （run 带 48 必须过预检、带 49 必须 400；board query 带 48 必须 200、带 49 必须 400）。
 *      这一段同样只连本机回环，执行口是「一碰就 throw」的桩。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join as joinPath, resolve as resolvePath } from "node:path";
import { PH_VOCAB, autoBind } from "../lib/workflows.js";
import { RUN_PREPARE_STEPS, clampUnknownOutpaintPads, landOutpaintDebugProbes } from "../lib/runtime.js";
/* 0.9.1 t5（§P）：上面两个新导入是 P3-c 的 pad 夹取与 t8 F-1 的探针落盘 —— 它们被提出 submitAndTrack
   就是为了能在测试里单独跑（跑图那条路径要整套假 ComfyUI 才能走通）。 */
import {
	GRAY_CLAUSE,
	OUTPAINT_FLAG_FALSE_WORDS,
	OUTPAINT_FLAG_STRING_WORDS,
	OUTPAINT_FLAG_TRUE_WORDS,
	OUTPAINT_FLAG_WORDS_HINT,
	/* 0.9.1 t2（R1）：单边扩图的裁剪扩展系数 —— 注入前缀与节点类要在 §I 里点名断言，
	   所以下面那一组不写死字面量，用的是内核导出的这两个常量。 */
	OUTPAINT_FACTOR_CLASS,
	OUTPAINT_FACTOR_INJECT_PREFIX,
	OUTPAINT_LIMITS,
	OUTPAINT_RATIO_TOKENS,
	OUTPAINT_RUN_FIELDS,
	OUTPAINT_SCALE_INJECT_ID,
	OutpaintKitError,
	OutpaintParamError,
	appendGrayClause,
	detectOutpaintKit,
	/* 0.9.1 t5（t8 复核 F-4）：t2 R5 的原图 alpha 探针（只报不修）当时零测试，这里补上。 */
	imageHasAlpha,
	kitMissingError,
	makeJsonSafe,
	outpaintBoardPayload,
	outpaintExpansionFactors,
	outpaintFlag,
	outpaintMaskBBox,
	outpaintParamSnapshot,
	outpaintPreviewPayload,
	parseOutpaintRatio,
	percentToPixels,
	pixelsToPercent,
	planOutpaintGraph,
	ratioCanvas,
	ratioExpandToPixels,
	resolveOutpaintGeometry,
	resolveOutpaintGeometryLenient,
} from "../lib/outpaint.js";
/* §K7 要直接验回执渲染（预览那条不许声称有产物、生成那条一个字没动）—— 跟
   verify-asset-copy-discipline / verify-seed-sidecar 一样直接 import 这两个纯函数。 */
import { drawSummary } from "../index.js";
import {
	boardQueryError,
	outpaintBoardQueryToRaw,
	outpaintRunParams,
	registerOutpaintRoutes,
	outpaintSourceGuard,
	outpaintSourceRoots, outpaintSourceSign, outpaintSourceUrl, outpaintSourceVerify,
	readOrCreateSourceSignSecret,
	SOURCE_SIGN_SECRET_FILE,
	rankOutpaintEntries, resolveOutpaintEntry,
	OUTPAINT_ATTACHMENTS_ROOT,
	OUTPAINT_BOARD_ROUTE_PATH,
	OUTPAINT_BOARD_QUERY_FIELDS,
	OUTPAINT_RUN_ROUTE_PATH,
	OUTPAINT_SOURCE_MAX_BYTES,
	OUTPAINT_SOURCE_MIME_BY_EXT,
	OUTPAINT_SOURCE_ROUTE_PATH,
} from "../lib/routes/outpaint.js";
/* §L 的取图路由要证明「只发某几类根之下的图」，所以连资产根常量也要拿到（不在测试里另拼一份路径）。 */
import { PREVIEW_ROOT, SESSIONS_ROOT, TMP_ROOT } from "../lib/assets.js";
import { validateOutpaintRunBody } from "../lib/outpaint.js";

let checks = 0;
let failed = 0;
const ok = (cond, what) => {
	checks += 1;
	if (cond !== true) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const has = (haystack, needle, what) => ok(String(haystack).includes(needle), `${what} —— 应在「${needle}」处命中，实得「${String(haystack).slice(0, 240)}」`);
/** 非法参数必须是 OutpaintParamError，且文案里同时点名字段与允许范围（验收①的中文 400）。 */
const badParam = (fn, field, rangeText, what) => {
	checks += 1;
	try {
		fn();
		failed += 1;
		console.error(`FAIL: ${what} —— 没有抛错`);
	} catch (error) {
		if (!(error instanceof OutpaintParamError)) {
			failed += 1;
			console.error(`FAIL: ${what} —— 抛的不是 OutpaintParamError：${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		const msg = error.message;
		const good = error.statusCode === 400 && (error.field === field || msg.includes(field)) && (rangeText === "" || msg.includes(rangeText));
		if (!good) {
			failed += 1;
			console.error(`FAIL: ${what} —— 期望点名 ${field} / ${rangeText}，实得 status=${error.statusCode} field=${error.field} 「${msg}」`);
		}
	}
};

/* ---------------------------------------------------------------- §A 像素 ↔ 百分比 */
eq(pixelsToPercent(1000, 200), 20, "§A pixelsToPercent 左右按源宽");
eq(pixelsToPercent(800, 200), 25, "§A pixelsToPercent 上下按源高（同一函数、另一条边）");
eq(percentToPixels(1000, 20), 200, "§A percentToPixels 反算");
eq(pixelsToPercent(0, 200), null, "§A 源边长非法 → null（不猜）");
eq(ratioExpandToPixels(1000, 0.25), 250, "§A 扩大比例 0.25 → 250px");
eq(ratioExpandToPixels(1000, 1), 1000, "§A 扩大比例 1 = 扩一倍");

/* ---------------------------------------------------------------- §B 比例 + mp → 宽高 */
eqJson(ratioCanvas({ w: 9, h: 16 }, 1), { width: 768, height: 1344, longSide: 1344, clamped: false }, "§B 9:16 @1MP → 768×1344（32 取整）");
eqJson(ratioCanvas({ w: 16, h: 9 }, 1), { width: 1344, height: 768, longSide: 1344, clamped: false }, "§B 16:9 @1MP → 横过来的同一档");
eqJson(ratioCanvas({ w: 1, h: 1 }, 2), { width: 1408, height: 1408, longSide: 1408, clamped: false }, "§B 1:1 @2MP → 1408×1408");
eqJson(ratioCanvas({ w: 4, h: 5 }, 1), { width: 896, height: 1120, longSide: 1120, clamped: false }, "§B 4:5 不在节点比例集里，插件自算（Captain 裁定 #3）");
const tight = ratioCanvas({ w: 16, h: 9 }, 4, { ...OUTPAINT_LIMITS, maxSide: 1500 });
eq(tight.longSide, 1500, "§B 长边超过 maxSide 时夹取");
eq(tight.clamped, true, "§B 夹取要标出来（clamped）");
eq(ratioCanvas({ w: 0, h: 5 }, 1), null, "§B 比例非法 → null");

/* ---------------------------------------------------------------- §C 参数换算与中文 400 */
const gPixels = resolveOutpaintGeometry({ left: 100, right: 100, top: 0, bottom: 0, sourceWidth: 1000, sourceHeight: 800 });
eq(gPixels.geometry.mode, "pixels", "§C 只给像素 → mode 推断为 pixels");
eqJson(gPixels.geometry.padsPx, { left: 100, right: 100, top: 0, bottom: 0 }, "§C 0.8.x 的四个标量参数原样可用（向后兼容）");
eqJson(gPixels.geometry.canvas, { width: 1200, height: 800 }, "§C pixels 模式画布 = 原图 + pads（snap=0 不吸附）");
eqJson(gPixels.geometry.latent, { width: 1216, height: 800 }, "§C latent 按 32 取整（编码器 ROUND_TO=32）");
has(gPixels.geometry.snapshot, "mode=pixels", "§C 快照含 mode");
has(gPixels.geometry.snapshot, "1200×800", "§C 快照含目标画布");
has(outpaintParamSnapshot(gPixels.geometry), "原图=1000×800", "§C 快照含原图尺寸");

const gMargins = resolveOutpaintGeometry({ margins: { left: 0, right: 0, top: 0, bottom: 200 }, scale: 2, sourceWidth: 1000, sourceHeight: 800 });
eqJson(gMargins.geometry.scaledSource, { width: 2000, height: 1600 }, "§C scale=2 → 缩放后的计算基准");
eqJson(gMargins.geometry.canvas, { width: 2000, height: 1800 }, "§C scale 之后画布跟着长");
has(gMargins.geometry.snapshot, "×2 = 2000×1600", "§C 快照把 scale 的前后都写出来");

const gRatios = resolveOutpaintGeometry({ ratios: { left: 0.2, right: 0.2 }, sourceWidth: 1000, sourceHeight: 800 });
eqJson(gRatios.geometry.padsPx, { left: 200, right: 200, top: 0, bottom: 0 }, "§C ratios 四边扩大比例 → 像素");
eq(gRatios.applied.ratioExpand, true, "§C 用了 ratios 要标出来（运行期没画板就必然落空）");

const gRatio = resolveOutpaintGeometry({ ratio: "9:16", mp: 1, sourceWidth: 1000, sourceHeight: 800 });
eqJson(gRatio.geometry.targetCanvas, { width: 768, height: 1344 }, "§C ratio 模式的目标画布");
eqJson(gRatio.geometry.canvas, { width: 768, height: 1344 }, "§C 目标小于原图那一维时画布按目标算，不能被正边距顶回 1000 宽");
eqJson(gRatio.geometry.latent, { width: 768, height: 1344 }, "§C latent 与灰底画布同比例（编码器 image_01 的宽高比要对齐 latent）");
eqJson(gRatio.geometry.padsPx, { left: -116, right: -116, top: 272, bottom: 272 }, "§C 目标小于原图的那一维 → 负边距 = 向内裁");
ok(gRatio.notes.some((n) => n.includes("向内裁")), "§C 负边距必须有中文说明（画板节点保底 10% 原图区）");
eq(gRatio.geometry.ratio, "9:16", "§C 快照里的比例 token");

const mp3 = resolveOutpaintGeometry({ ratio: "16:9", mp: 3, sourceWidth: 1000, sourceHeight: 800 });
eqJson(mp3.geometry.targetCanvas, { width: 2304, height: 1312 }, "§C 16:9 @3MP → 32 一档取整的画布（mp 只做这张卡里的换算）");
eqJson(mp3.geometry.padsPx, { left: 652, right: 652, top: 256, bottom: 256 }, "§C 目标 − 原图 → 居中分配（奇数余数给右/下）");
eq(mp3.geometry.mp, 3, "§C mp 原样带着（回执要对得上卡片）");
has(mp3.geometry.snapshot, "mode=ratio", "§C 快照含 mode=ratio");
has(mp3.geometry.snapshot, "2304×1312", "§C 快照含目标画布");
const mp3snap = resolveOutpaintGeometry({ ratio: "16:9", mp: 3, sourceWidth: 1000, sourceHeight: 800, snap: 7 });
eqJson(mp3snap.geometry.targetCanvas, { width: 2310, height: 1316 }, "§C snap=7 → 目标画框吸附到 7 的倍数，只向上（旧实现用四舍五入吸成 2303×1309，比用户按下的目标还小）");
eqJson(mp3snap.geometry.latent, { width: 2304, height: 1312 }, "§C latent 仍按编码器的 32 一档（TextEncodeQwenImage21GH ROUND_TO=32）");
ok(mp3snap.notes.some((n) => n.includes("snap=7 向上吸附") && n.includes("2304×1312 → 2310×1316")), `§C 吸附说明要点名吸附前后的数值（用户能核对；实得 ${JSON.stringify(mp3snap.notes)}）`);
ok(mp3snap.notes.some((n) => n.includes("latent 尺寸按 32 取整")), "§C 画布与 latent 不同值时必须解释");
const oneByOne = resolveOutpaintGeometry({ ratio: "1:1", mp: 1, sourceWidth: 100, sourceHeight: 100 });
eq(oneByOne.geometry.targetCanvas.width, 992, "§C 1:1 @1MP → 992 见方（sqrt(1e6)=1000，按编码器 32 一档取整到 992，不是 1024）");
eq(oneByOne.geometry.targetCanvas.width % 32, 0, "§C 目标画布必须是 32 的倍数（TextEncodeQwenImage21GH ROUND_TO=32）");
const d45 = resolveOutpaintGeometry({ ratio: "4:5", mp: 2, sourceWidth: 1000, sourceHeight: 800 });
eqJson(d45.geometry.targetCanvas, { width: 1248, height: 1568 }, "§C 4:5 @2MP（gh_visual_ratio 的比例集里没有 4:5/5:4）→ 插件自算画布");
eqJson(d45.geometry.padsPx, { left: 124, right: 124, top: 384, bottom: 384 }, "§C 4:5 的边距同样由插件分配（Captain 裁定 #3）");
const gRes = resolveOutpaintGeometry({ width: 1536, height: 864, sourceWidth: 1000, sourceHeight: 800, snap: 8 });
eqJson(gRes.geometry.canvas, { width: 1536, height: 864 }, "§C resolution 模式：给了宽高就是宽高");
eqJson(gRes.geometry.padsPx, { left: 268, right: 268, top: 32, bottom: 32 }, "§C 目标 − 原图 → 四边居中分配");
eq(gRes.geometry.snap, 8, "§C snap 原样带着");

// t16 F3 之后：resolution 模式的目标框要吸（那是用户按下的目标），但只准 ceil —— 四舍五入会把目标框吸小，
// 连带把四边重算成向内裁（100/100/0/0 + snap=7 曾被吸成 1197×798，比原图高还小）。所以 1530→1536 而不是 1528。
const gSnap = resolveOutpaintGeometry({ width: 1530, height: 860, sourceWidth: 1000, sourceHeight: 800, snap: 8 });
eqJson(gSnap.geometry.canvas, { width: 1536, height: 864 }, "§C snap=8 只向上吸附：1530→1536、860→864（旧的 nearest 会吸成 1528×864，把目标框压小）");
eqJson(gSnap.geometry.targetCanvas, { width: 1536, height: 864 }, "§C targetCanvas 记的是插件最终要画板产出的画布（latent/缩放常量都从它推）");
ok(gSnap.notes.some((n) => n.includes("snap=8 向上吸附") && n.includes("1530×860 → 1536×864")), `§C 用户按下的原始值必须留在说明里（对账用；实得 ${JSON.stringify(gSnap.notes)}）`);
eqJson(gSnap.geometry.latent, { width: 1536, height: 864 }, "§C latent 按 32 一档，与 snap=8 的画布可以不同");

const gPadless = resolveOutpaintGeometry({ ratio: "1:1", mp: 2 });
eq(gPadless.geometry.padsPx, null, "§C 读不出原图尺寸时不猜 pads（交给按比例画板）");
has(gPadless.geometry.snapshot, "自算", "§C 快照对「算不出」也照实写");

eq(resolveOutpaintGeometry({ margins: { left: 99999, right: 0, top: 0, bottom: 0 }, sourceWidth: 100, sourceHeight: 100 }).notes.some((n) => n.includes("已夹到 ±3000")), true, "§C 卡片给的边距超范围 → 夹取 + 说明（不是拒）");

badParam(() => resolveOutpaintGeometry({ mode: "bogus", left: 1, right: 1, top: 0, bottom: 0 }), "mode", "pixels / ratio / resolution", "§C mode 非法");
badParam(() => resolveOutpaintGeometry({ mode: "pixels", sourceWidth: 1000, sourceHeight: 800 }), "margins", "left/right/top/bottom", "§C pixels 模式不给任何边距");
badParam(() => resolveOutpaintGeometry({ left: 3001, right: 0, top: 0, bottom: 0 }), "left", "±3000", "§C 0.8.x 标量边距超范围（0.8.x 口径：拒，不静默夹）");
badParam(() => resolveOutpaintGeometry({ margins: { lft: 10 }, sourceWidth: 1000, sourceHeight: 800 }), "margins.lft", "left", "§C margins 拼错键名");
badParam(() => resolveOutpaintGeometry({ ratios: { left: 4 }, sourceWidth: 1000, sourceHeight: 800 }), "ratios.left", "0–3", "§C ratios 超上限");
badParam(() => resolveOutpaintGeometry({ ratio: "4:abc", mp: 1 }), "ratio", "9:16", "§C ratio 写法非法（白名单也印在文案里）");
badParam(() => resolveOutpaintGeometry({ ratio: "9:16", mp: 5 }), "mp", "1–4", "§C mp 超上限（卡片内换算的窗口）");
badParam(() => resolveOutpaintGeometry({ left: 10, right: 10, top: 0, bottom: 0, scale: 4 }), "scale", "0.2–3", "§C scale 超上限");
badParam(() => resolveOutpaintGeometry({ left: 10, right: 10, top: 0, bottom: 0, snap: 49 }), "snap", "0–48", "§C snap 超上限（0.9.3 t18 改钉，旧→新：旧钉 `snap: 21` / 「0–20」；窗口随卡片滑条抬到 0–48，见 §Q）");
badParam(() => resolveOutpaintGeometry({ left: 10, right: 10, top: 0, bottom: 0, count: 5 }), "count", "1–4", "§C 抽数超这张卡的窗口（更大的量走 outpaintCount / 条目 count）");
badParam(() => resolveOutpaintGeometry({ width: 1536 }), "width", "64–4096", "§C resolution 模式只给宽不给高");
badParam(() => resolveOutpaintGeometry({ width: 40, height: 300, sourceWidth: 1000, sourceHeight: 800 }), "width", "64–4096", "§C 目标分辨率低于下限");

/* ---------------------------------------------------------------- §D 外补链识别 */
const goohaiGraph = () => ({
	"57": { class_type: "LoadImage", inputs: { image: "cat.png", upload: "image" } },
	"49": { class_type: "孤海外补画板可视化", inputs: { 图像: ["57", 0], 遮罩: ["57", 1], 单位: "百分比", 左: -20, 右: 20, 上: 42, 下: 28, 最大输出长边: 5120, 整除数: 32, 外补颜色: "#808080", gh_visual_ratio: "自由比例", gh_visual_layout: "" } },
	"24": { class_type: "GH_MaskCropV2", inputs: { 图像: ["49", 0], 遮罩: ["49", 1], 遮罩填充: false, 扩展系数: ["39", 0], 输出尺寸: "原像素", 倍数取整: 0 } },
	"39": { class_type: "数学运算_孤海", inputs: { a: ["40", 0], expression: "1" } },
	"40": { class_type: "孤海遮罩分析", inputs: { 遮罩: ["49", 1] } },
	"30": { class_type: "长边短边", inputs: { 图像: ["24", 1] } },
	"27": { class_type: "GoohaiUniversalSlider", inputs: { value: 2560 } },
	"28": { class_type: "数学运算_孤海", inputs: { a: ["27", 0], b: ["30", 0], expression: "min(max(1024,b),a)" } },
	"5": { class_type: "图像缩放V2_孤海", inputs: { 图像: ["24", 1], 将边缩缩放: ["28", 0], 整除数: 32, 填充颜色: "#808080" } },
	"7": { class_type: "TextEncodeQwenImage21GH", inputs: { clip: ["17", 0], prompt: ["60", 0], negative_prompt: "", latent_width: ["5", 1], latent_height: ["5", 2], mode: "裁剪", ref_image_size: "768", image_01: ["5", 0] } },
	"2": { class_type: "DF_Text_Box", inputs: { Text: "延展背景" } },
	"33": { class_type: "easy string", inputs: { value: "移除图像中的灰色区域，无缝自然延展为完整图像。" } },
	"60": { class_type: "easy promptConcat", inputs: { prompt1: ["2", 0], prompt2: ["33", 0], separator: "," } },
	"17": { class_type: "LoraLoaderModelOnly", inputs: { model: ["14", 0] } },
	"14": { class_type: "UNETLoader", inputs: { unet_name: "qwen21.safetensors" } },
	"25": { class_type: "GH_CropRestore", inputs: { 裁剪图像: ["21", 0], 接缝: ["24", 0] } },
	"21": { class_type: "VAEDecode", inputs: { samples: ["19", 0], vae: ["14", 0] } },
	"19": { class_type: "SamplerCustomAdvanced", inputs: { noise: ["18", 0], guider: ["20", 0], sampler: ["15", 0], sigmas: ["16", 0], latent: ["7", 2] } },
	"18": { class_type: "RandomNoise", inputs: { noise_seed: 123 } },
	"46": { class_type: "SaveImage", inputs: { images: ["25", 0], filename_prefix: "dsh" } },
});

const kit = detectOutpaintKit(goohaiGraph());
eq(kit.detected, true, "§D 示例工作流的画板节点要认出来");
eq(kit.level, "goohai-board", "§D 可视化画板 = 最高档");
eq(kit.boardId, "49", "§D 画板节点 id");
eq(kit.cropId, "24", "§D 裁剪节点 GH_MaskCropV2");
eq(kit.restoreId, "25", "§D 还原节点 GH_CropRestore");
eq(kit.encoderId, "7", "§D 编码节点 TextEncodeQwenImage21GH（带 latent_width/height 的那档）");
eq(kit.scaleId, "5", "§D 缩放节点 图像缩放V2_孤海");
eq(kit.loadId, "57", "§D 原图入口 LoadImage");
eq(kit.keepRestoreForFidelity, true, "§D 有裁剪+还原对 → 缺省保留（Captain 裁定 #4）");
eq(kit.ratioSupport.pluginComputes.length, 7, "§D 插件自算的比例白名单 7 项");

const coreGraph = () => ({
	"1": { class_type: "LoadImage", inputs: { image: "cat.png", upload: "image" } },
	"2": { class_type: "ImagePadForOutpaint", inputs: { image: ["1", 0], left: 0, top: 0, right: 0, bottom: 0, feathering: 40 } },
	"3": { class_type: "VAEEncode", inputs: { pixels: ["2", 0], vae: ["9", 0] } },
	"4": { class_type: "SaveImage", inputs: { images: ["3", 0] } },
});
const coreKit = detectOutpaintKit(coreGraph());
eq(coreKit.detected, true, "§D 核心补边节点也算命中（兜底档）");
eq(coreKit.level, "core-pad", "§D 兜底档的 level 名");
eq(coreKit.boardId, "2", "§D 兜底档的画板就是补边节点本身");

const bareKit = detectOutpaintKit({ "1": { class_type: "LoadImage", inputs: { image: "a.png" } }, "2": { class_type: "VAEEncode", inputs: { pixels: ["1", 0] } }, "3": { class_type: "SaveImage", inputs: { images: ["2", 0] } } });
eq(bareKit.detected, false, "§D 没有画板 → 未命中（不猜别的节点）");
eq(bareKit.level, "none", "§D 未命中的 level");
eq(bareKit.boardId, null, "§D 未命中时不返回任何节点 id");
const kitErr = kitMissingError("无痕扩图", ["无痕扩图", "Qwen 扩图"]);
ok(kitErr instanceof OutpaintKitError && kitErr.statusCode === 422, "§D 缺画板的错误用 422（recon C4）");
has(kitErr.message, "孤海外补画板可视化", "§D 错误点名需要哪类节点");
has(kitErr.message, "ImagePadForOutpaint", "§D 错误也点名核心兜底节点");
has(kitErr.message, "无痕扩图 / Qwen 扩图", "§D 错误点名当前有哪些扩图条目可用");

/* ---------------------------------------------------------------- §E 剪链 + 直插 */
const graph = goohaiGraph();
const geo = resolveOutpaintGeometry({ margins: { left: 100, right: 100, top: 0, bottom: 0 }, sourceWidth: 1000, sourceHeight: 800 }).geometry;
const planned = planOutpaintGraph(graph, detectOutpaintKit(graph), geo, { keepKit: true, padColor: "#808080" });
eq(graph["49"].inputs["单位"], "像素", "§E 画板单位钉成像素（百分比口径会被二次取整）");
eqJson([graph["49"].inputs["左"], graph["49"].inputs["右"], graph["49"].inputs["上"], graph["49"].inputs["下"]], [100, 100, 0, 0], "§E 四边像素边距直插画板");
eq(graph["49"].inputs["gh_visual_layout"], "", "§E 清掉作者残留的画板布局（签名碰巧对上会覆盖我们的 pads）");
eq(graph["49"].inputs["gh_visual_ratio"], "自由比例", "§E 比例由插件自算（4:5/5:4 不在节点比例集里）");
eq(graph["7"].inputs.mode, "填充", "§E 编码器 mode 钉成填充（外补走灰区补白）");
eqJson(graph["7"].inputs.prompt, ["dsh_prompt", 0], "§E 编码器的 prompt 换成插件注入的节点");
eq(graph["dsh_prompt"].inputs.value, "{{prompt}}", "§E 注入节点的值是既有占位符（不新开私有通道）");
for (const dead of ["2", "33", "60"]) ok(graph[dead] === undefined, `§E 作者提示词链的 ${dead} 被剪掉`);
for (const dead of ["39", "40", "27", "28", "30"]) ok(graph[dead] === undefined, `§E 只为「扩展系数/目标长边」服务的孤海数学链 ${dead} 被摘掉`);
eq(graph["24"].inputs["扩展系数"], 1.0, "§E keepKit=true：GH_MaskCropV2 的扩展系数钉 1.0（原图区逐像素守恒）");
eq(graph["24"].inputs["遮罩填充"], false, "§E keepKit=true：遮罩填充关掉");
eq(graph["5"].inputs["将边缩缩放"], 1200, "§E 缩放节点的目标长边换成插件常量（不再走滑杆+数学）");
ok(graph["25"] !== undefined, "§E keepKit=true 时 GH_CropRestore 保留（无痕扩图靠它还原原图）");
ok(planned.promptInjected === true, "§E 回执要说清提示词是被插件送进去的");
ok(planned.pruned.length >= 8, `§E 剪掉的节点数（实得 ${planned.pruned.length}）`);
ok(planned.written.length >= 10, `§E 直插的输入数（实得 ${planned.written.length}）`);
ok(planned.written.every((row) => typeof row.node === "string" && typeof row.input === "string" && row.why !== undefined), "§E 「参数 → 节点.输入名」表每一行都能自证");
const landingPairs = planned.written.map((row) => `${row.node}.${row.input}`);
for (const pair of ["49.左", "49.右", "49.上", "49.下", "49.单位", "7.mode", "7.prompt", "5.将边缩缩放", "24.扩展系数"]) {
	ok(landingPairs.includes(pair), `§E 落点表里有 ${pair}（实得 ${landingPairs.join(" ")}）`);
}

const graph2 = goohaiGraph();
planOutpaintGraph(graph2, detectOutpaintKit(graph2), geo, { keepKit: false, padColor: "#808080" });
ok(graph2["25"] === undefined, "§E keepKit=false：把 GH_CropRestore 摘掉");
eqJson(graph2["46"].inputs.images, ["21", 0], "§E 摘掉还原节点后，下游直接接它的上游（不是留在图里的死线）");
ok(planOutpaintGraph(goohaiGraph(), { detected: false }, geo, {}).skipped === "kit-none", "§E 未命中时 planOutpaintGraph 一个节点都不改");

const coreGraph2 = coreGraph();
const corePlanned = planOutpaintGraph(coreGraph2, detectOutpaintKit(coreGraph2), geo, { keepKit: true, padColor: "#808080" });
eqJson([coreGraph2["2"].inputs.left, coreGraph2["2"].inputs.right, coreGraph2["2"].inputs.top, coreGraph2["2"].inputs.bottom], [100, 100, 0, 0], "§E 兜底档：四边直插 ImagePadForOutpaint");
eq(coreGraph2["2"].inputs.feathering, 0, "§E 兜底档：羽化关掉（外补色就是纯灰）");
ok(corePlanned.written.length >= 5, "§E 兜底档也要有落点表");

const translated = goohaiGraph();
const geoT = resolveOutpaintGeometry({ margins: { left: 40, right: 260, top: 10, bottom: 90 }, translated: true, sourceWidth: 1000, sourceHeight: 800 }).geometry;
planOutpaintGraph(translated, detectOutpaintKit(translated), geoT, { keepKit: true, padColor: "#808080" });
const layout = JSON.parse(translated["49"].inputs["gh_visual_layout"]);
eq(layout.translated, true, "§E 拖原图（translated）要把语义写进 gh_visual_layout");
eqJson(layout.pads, [40, 260, 10, 90], "§E gh_visual_layout 的 pads 与刚写进 widget 的像素一致");
eqJson(layout.signature, [1000, 800, "像素", 40, 260, 10, 90], "§E signature 必须逐位等于 widget 值，否则节点会忽略 pads（recon B1:114-118）");

const scaled = goohaiGraph();
const geoS = resolveOutpaintGeometry({ margins: { left: 10, right: 10, top: 10, bottom: 10 }, scale: 0.5, sourceWidth: 1000, sourceHeight: 800 }).geometry;
planOutpaintGraph(scaled, detectOutpaintKit(scaled), geoS, { keepKit: true, padColor: "#808080" });
eq(scaled["dsh_outpaint_scale"].class_type, "ImageScale", "§E scale≠1 → 插一个核心 ImageScale（不是私有通道）");
eqJson(scaled["49"].inputs["图像"], ["dsh_outpaint_scale", 0], "§E 画板的图像改接缩放节点");
eq(scaled["dsh_outpaint_scale"].inputs.width, 500, "§E scale=0.5 → 500×400");

/* ---------------------------------------------------------------- §F 减灰句 */
eq(appendGrayClause(""), GRAY_CLAUSE, "§F 空提示词只发这一句");
eq(appendGrayClause(undefined), GRAY_CLAUSE, "§F 没传 prompt 同样只发这一句");
eq(appendGrayClause("延展背景"), `延展背景，${GRAY_CLAUSE}`, "§F 用户文本 + 追加一次");
eq(appendGrayClause(`延展背景，${GRAY_CLAUSE}`), `延展背景，${GRAY_CLAUSE}`, "§F 用户已经写了就不再重复");
eq(appendGrayClause(`延展背景。${GRAY_CLAUSE}`), `延展背景。${GRAY_CLAUSE}`, "§F 用户以句号结尾时不再补「，」");
eq(appendGrayClause(`延展背景 ${GRAY_CLAUSE.replace("。", "！")}`), `延展背景 ${GRAY_CLAUSE.replace("。", "！")}`, "§F 句号换成感叹号也算写过这句（去重比汉字主干，不比标点）");
eq(appendGrayClause("延展背景，移除图像中的灰色区域 无缝自然延展为完整图像"), "延展背景，移除图像中的灰色区域 无缝自然延展为完整图像", "§F 逗号写成空格 / 末标点缺失，同一句 → 不再追加");
eq(appendGrayClause(`${GRAY_CLAUSE} ${GRAY_CLAUSE}`), `${GRAY_CLAUSE} ${GRAY_CLAUSE}`, "§F 用户自己贴了两遍，插件不再加第三遍（只保证自己不追加）");
ok(!appendGrayClause("延展背景").includes("。，"), "§F 不产生「。，」这种连写标点");
has(GRAY_CLAUSE, "移除图像中的灰色区域，无缝自然延展为完整图像。", "§F 减灰句一字不差（需求⑤的文案）");

/* ---------------------------------------------------------------- §G 占位符 / 路由 / 步骤 */
for (const ph of ["pad_left", "pad_right", "pad_top", "pad_bottom", "pad_unit", "max_side", "canvas_width", "canvas_height", "latent_width", "latent_height", "source_scale", "mask_name"]) {
	ok(PH_VOCAB.includes(ph), `§G PH_VOCAB 收录 ${ph}`);
}
const bindGraph = goohaiGraph();
delete bindGraph["49"].inputs["遮罩"];
const bindings = autoBind(bindGraph, "outpaint");
const bindPairs = bindings.filter((b) => b.node === "49").map((b) => `${b.input}→${b.ph}`);
for (const pair of ["左→pad_left", "右→pad_right", "上→pad_top", "下→pad_bottom", "单位→pad_unit", "最大输出长边→max_side"]) {
	ok(bindPairs.includes(pair), `§G autoBind(outpaint) 把中文输入名绑成占位符：${pair}（实得 ${bindPairs.join(" ")}）`);
}
// 整除数 在这份图里有两处（49 画板与 5 缩放节点）：规则按输入名绑、最小 node id 优先（同 R19 口径）
const multipleBind = bindings.find((b) => b.input === "整除数" && b.ph === "multiple");
ok(multipleBind !== undefined, `§G autoBind(outpaint) 把 整除数 绑成 multiple（实得 ${bindings.map((b) => `${b.node}.${b.input}→${b.ph}`).join(" ")}）`);
ok(multipleBind === undefined || multipleBind.node === "5", `§G 同名多输入时最小 node id 优先（实得 #${multipleBind?.node}）`);
ok(autoBind(coreGraph(), "outpaint").some((b) => b.input === "left" && b.ph === "left"), "§G 0.8.x 的 latin left 绑定仍在（向后兼容）");
ok(!autoBind(goohaiGraph(), "edit").some((b) => String(b.ph).startsWith("pad_")), "§G 中文绑定规则只在 kind=outpaint 分支里生效");

eqJson([OUTPAINT_BOARD_ROUTE_PATH, OUTPAINT_RUN_ROUTE_PATH], ["/comfyui/outpaint/board", "/comfyui/outpaint/run"], "§G 路由路径照 recon C3");
/* t40 根因② 改了这条的期望（不是放宽，是语义变了）：workflow **可以省略**，缺省由 handler 按
   kind=outpaint 的目录顺序取第一条（★）。旧断言要求「缺 workflow 要报错」，正是把模型/子 agent
   一条正常调用报成 400 的那道闸；这里换成「省略 workflow 的体合法」，缺省挑法由 §L 逐条钉住。 */
eq(validateOutpaintRunBody({ image: "C:\\a.png" }).error, null, "§G+t40 体校验：省略 workflow 合法（缺省走目录 ★，不再 400）");
eq(validateOutpaintRunBody({ image: "C:\\a.png", workflow: "   " }).error, null, "§G+t40 空白 workflow 等同省略（卡片那条路以前会拼成「undefined」）");
has(validateOutpaintRunBody({ image: "C:\\a.png", workflow: 123 }).error, "workflow", "§G+t40 workflow 给了但不是字符串仍然点名 workflow（形状错不等于省略）");
has(validateOutpaintRunBody({ workflow: "无痕扩图" }).error, "image", "§G 体校验：缺 image 点名 image");
has(validateOutpaintRunBody({ workflow: "w", image: "a.png", padleft: 1 }).error, "未知字段", "§G 体校验：拼错的键要点名");
has(validateOutpaintRunBody({ workflow: "w", image: "a.png", padsPx: [1, 2] }).error, "padsPx", "§G 体校验：padsPx 必须是对象");
eq(validateOutpaintRunBody({ workflow: "w", image: "a.png", mode: "ratio", ratio: "1:1" }).error, null, "§G 合法体放行（数值窗口交给内核同一份校验）");
const mapped = outpaintRunParams({ workflow: "w", image: "C:\\a.png", mask: "C:\\m.png", mode: "ratio", ratio: "9:16", mp: 2, count: 3 });
eq(mapped.image_path, "C:\\a.png", "§G body.image → params.image_path（走既有上传口）");
eq(mapped.mask_path, "C:\\m.png", "§G body.mask → params.mask_path");
eq(mapped.image_name, undefined, "§G 不自己发明第二套上传字段");
eqJson([mapped.mode, mapped.ratio, mapped.mp, mapped.count], ["ratio", "9:16", 2, 3], "§G 新参数原样进内核");
ok(Object.values(mapped).every((v) => v !== undefined), "§G 没给的键不进 params（不覆盖条目 defaults）");

const q1 = outpaintBoardQueryToRaw(new URLSearchParams("workflow=w&mode=ratio&ratio=9:16&mp=2&translated=yes"));
eq(q1.error, null, "§G board query 合法");
eqJson([q1.raw.mode, q1.raw.ratio, q1.raw.mp, q1.raw.translated], ["ratio", "9:16", "2", true], "§G query 原样进内核（数值范围由内核判）+ 布尔真值字面量");
ok(outpaintBoardQueryToRaw(new URLSearchParams("workflow=w&pad_left=1")).error.includes("pad_left"), "§G query 拼错字段直接点名");
ok(outpaintBoardQueryToRaw(new URLSearchParams("workflow=w&margins=notjson")).error.includes("margins"), "§G query 里的 JSON 对象写法坏了要中文说明");
/* 同上，t40 根因② 换掉这条：空 query 现在**合法**（handler 会挑 ★ 条目、source 缺席就不算 geometry），
   旧文案「缺少 workflow…」已从代码里消失；这里改钉「空 query 不再报错」+ image 形状仍要校。 */
eq(boardQueryError(new URLSearchParams("")), null, "§G+t40 board 空 query 不再报「缺少 workflow」（缺省挑条目，预览表不再无缘由地空白）");
ok(![...readFileSync(new URL("../lib/routes/outpaint.js", import.meta.url), "utf8"), ...readFileSync(new URL("../lib/outpaint.js", import.meta.url), "utf8")].some((src) => src.includes("缺少 workflow")), "§G+t40 「缺少 workflow」这句文案在两条服务端路径里彻底消失（契约要求：不许再出现）");
ok(boardQueryError(new URLSearchParams("workflow=w&image=relative.png")).includes("绝对路径"), "§G board 的 image 必须绝对路径（不替用户复制）");
eq(OUTPAINT_BOARD_QUERY_FIELDS.includes("workflow"), true, "§G query 白名单含 workflow");

const payload = outpaintBoardPayload({ graph: goohaiGraph(), entryName: "无痕扩图", source: { width: 1000, height: 800 }, raw: { mode: "ratio", ratio: "9:16", mp: 1 } });
eq(payload.workflow, "无痕扩图", "§G payload 带回条目名");
eq(payload.kit.detected, true, "§G payload 带外补链事实");
eq(payload.kit.boardNode, "49", "§G payload 点名画板节点");
eq(payload.kit.classes.length, 1, "§G payload 列出命中的 class");
eq(payload.padColor, "#808080", "§G 外补色固定灰（Captain 裁定 #2）");
eq(payload.grayClause, GRAY_CLAUSE, "§G 减灰句随 payload 给客户端（文案只有一份）");
eq(payload.ratios.length, 7, "§G 比例白名单随 payload 给客户端");
eq(payload.limits.maxSide, 4096, "§G 上限照编码器口径（MAX_RESOLUTION=4096）");
eqJson(payload.limits.scale, [0.2, 3], "§G 原图缩放窗口");
eqJson(payload.limits.snap, [0, 48], "§G 像素吸附窗口（0.9.3 t18 改钉，旧→新：[0,20] → [0,48]，与卡片滑条同源，见 §Q）");
eqJson(payload.limits.count, [1, 4], "§G 抽数窗口（更大的量走 outpaintCount / 条目 count）");
eqJson(payload.geometry.padsPx, { left: -116, right: -116, top: 272, bottom: 272 }, "§G payload 里的 geometry 与内核同一份换算");

const stepIds = RUN_PREPARE_STEPS.map((s) => s.id);
ok(stepIds.includes("outpaint-params") && stepIds.includes("outpaint-canvas"), "§G 扩图的两个步骤挂进了 RUN_PREPARE_STEPS");
ok(stepIds.indexOf("upload-image-slots") < stepIds.indexOf("outpaint-params"), "§G 参数步骤在上传原图之后（要用 image_path 量尺寸）");
ok(stepIds.indexOf("outpaint-params") < stepIds.indexOf("outpaint-canvas"), "§G 先换算参数再改图");
ok(stepIds.indexOf("outpaint-canvas") < stepIds.indexOf("draw-count-and-landing"), "§G 改图在落盘准备之前");
ok(stepIds.filter((id) => id.startsWith("outpaint-")).length === 2, "§G 扩图步骤只有两步（不新开第二套流水线）");

/* ------------------------------- §H 两步在真实 state 上的行为：命中 / 未命中 / 两条坏参数路（验收 [1][4][5][6]） */
const paramsStep = RUN_PREPARE_STEPS.find((s) => s.id === "outpaint-params");
const canvasStep = RUN_PREPARE_STEPS.find((s) => s.id === "outpaint-canvas");
const silentLog = { info() {}, warn() {}, error() {} };
const fakeState = ({ graph, baseParams, params = {}, bindings = [] }) => ({
	kind: "outpaint",
	entry: { name: "无痕扩图", bindings },
	graph,
	params,
	baseParams,
	sessionCwd: process.cwd(),
	baseUrl: "http://127.0.0.1:1",
	clientId: "c",
	exec: { signal: undefined },
	outpaintEntryNames: ["无痕扩图"],
	ctx: { logger: silentLog },
});
const noteText = (st) => st.outpaint.notes.join(" | ");
const clauseCount = (text) => String(text).split(GRAY_CLAUSE).length - 1;

{
	// 命中：原图与参数直插画板 widget、提示词链换成注入节点、减灰句恰好一次并回执 note
	const g = goohaiGraph();
	const st = fakeState({
		graph: g,
		baseParams: { prompt: "延展背景", negative: "别画多余的手", mode: "pixels", margins: { left: 100, right: 100, top: 0, bottom: 0 }, sourceWidth: 1000, sourceHeight: 800, snap: 8 },
	});
	paramsStep.run(st);
	await canvasStep.run(st);
	eq(st.outpaint.kit.level, "goohai-board", "§H 命中档：goohai-board");
	eq(g["49"].inputs["单位"], "像素", "§H 画板 单位 被直插成「像素」（不再按作者接的百分比）");
	eqJson([g["49"].inputs["左"], g["49"].inputs["右"], g["49"].inputs["上"], g["49"].inputs["下"]], [100, 100, 0, 0], "§H 四边 pads 直插进画板 widget");
	eq(g["49"].inputs["整除数"], 8, "§H snap=8 直插成画板的 整除数（snap 不在 {8,16,32,64} 时这一步会留 note）");
	eq(g["49"].inputs["外补颜色"], "#808080", "§H 外补颜色固定 #808080（验收 [6]）");
	ok(g["60"] === undefined && g["33"] === undefined, "§H 作者的提示词链（33 easy string + 60 promptConcat）被摘掉");
	eqJson(g["7"].inputs.prompt, ["dsh_prompt", 0], "§H 插件注入的提示词节点直连编码器 prompt");
	ok(clauseCount(st.baseParams.prompt) === 1, `§H 命中后 prompt 里减灰句恰好一次（实得 ${clauseCount(st.baseParams.prompt)}：${st.baseParams.prompt}）`);
	has(st.baseParams.prompt, "延展背景，", "§H 用户原文在前，减灰句拼在后面");
	has(noteText(st), "已自动追加减灰句", "§H note 明确「已自动追加减灰句」（验收 [5]）");
	ok(g["60"] === undefined && g["33"] === undefined && g["2"] === undefined, "§H 作者的提示词链（2 DF_Text_Box + 33 easy string + 60 promptConcat）整条摘掉（验收 [4]）");
	ok(st.outpaint.plan.written.some((row) => row.node === "49" && row.input === "左"), "§H 参数落点表（outpaintLanding）记下了 49.左");
	has(noteText(st), "negative", "§H 这条 Goohai 链上带的 negative 有点名 note（节点把 negative 写成 positive，recon B3:305-318）");
	// 守恒：原图 + 四边 == 画布，画板节点不会因此整体缩放原图（验收 [2]）
	eq(st.baseParams.canvas_width, 1000 + st.baseParams.pad_left + st.baseParams.pad_right, "§H 占位符落点自洽：原图+四边 == 画布（原图区逐像素守恒，t16 F3 后 pixels 模式不吸画布也不重算四边）");
	eq(st.baseParams.canvas_height, 800 + st.baseParams.pad_top + st.baseParams.pad_bottom, "§H 纵向同一守恒");
}
{
	// t16 F3 之后：pixels 模式既不改四边也不吸画布（守恒 原图+四边==画布），snap 只经节点整除数与 latent 取整生效。
	const padless = resolveOutpaintGeometry({ margins: { left: 100, right: 100, top: 0, bottom: 0 }, snap: 7, sourceWidth: 1000, sourceHeight: 800 });
	const g7 = padless.geometry;
	eqJson([g7.canvas.width, g7.canvas.height], [1200, 800], "§H snap=7 不动 pixels 模式的画布（旧实现吸成 1197×798 < 原图高 800）");
	eq(g7.padsPx.left, 100, "§H pixels 模式下用户手填的四边不被重算");
	eq(g7.padsPx.top, 0, "§H 纵向四边也不被改成向内裁（旧实现会算出 -1）");
	eq(g7.canvas.width, 1000 + g7.padsPx.left + g7.padsPx.right, `§H 守恒：原图+四边==画布（画布 ${g7.canvas.width}，pads ${JSON.stringify(g7.padsPx)}）`);
	eq(g7.canvas.height, 800 + g7.padsPx.top + g7.padsPx.bottom, `§H 纵向同一守恒（画布 ${g7.canvas.height}）`);
	ok(padless.notes.some((n) => /既不改四边也不吸画布/.test(n)), `§H pixels 模式的 snap 语义留了 note（实得 ${JSON.stringify(padless.notes)}）`);
}
{
	// 用户自己写过减灰句 → 不再重复追加，note 说清「这次没有再加」
	const g = goohaiGraph();
	const st = fakeState({ graph: g, baseParams: { prompt: `延展背景，${GRAY_CLAUSE}`, left: 50, right: 50, top: 0, bottom: 0, sourceWidth: 1000, sourceHeight: 800 } });
	paramsStep.run(st);
	await canvasStep.run(st);
	eq(clauseCount(st.baseParams.prompt), 1, "§H 已写过减灰句就不再加（全跑只出现一次）");
	has(noteText(st), "没有再加", "§H note 说明这次没再加（去重可见）");
}
{
	// 未命中：保持 0.8.x 行为、不改任何节点、note 说明降级；减灰句不追加（没有保证的灰底）
	// 先走一遍核心补边兜底档（本机 ComfyUI 0.46 有 ImagePadForOutpaint，recon B4）
	const st = fakeState({
		graph: coreGraph(),
		baseParams: { prompt: "延展背景", left: 30, right: 30, top: 0, bottom: 0, sourceWidth: 1000, sourceHeight: 800 },
		bindings: [
			{ node: "2", input: "left", ph: "left" },
			{ node: "2", input: "right", ph: "right" },
		],
	});
	paramsStep.run(st);
	await canvasStep.run(st);
	eq(st.outpaint.kit.detected, true, "§H ImagePadForOutpaint 走 core-pad 兜底档（本机 0.46 有，recon B4）");
	eq(st.outpaint.kit.level, "core-pad", "§H 兜底档 level=core-pad");
	eqJson([st.graph["2"].inputs.left, st.graph["2"].inputs.right], [30, 30], "§H core-pad 档把四边直插进补边节点");
	eq(clauseCount(st.baseParams.prompt), 1, "§H core-pad 档也有灰底 → 追加减灰句");
	const bare = fakeState({ graph: { "1": { class_type: "CLIPTextEncode", inputs: { text: "hi" } }, "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } } }, baseParams: { prompt: "延展背景", left: 30, right: 30, top: 0, bottom: 0, sourceWidth: 100, sourceHeight: 100 }, bindings: [{ node: "9", input: "left", ph: "left" }] });
	paramsStep.run(bare);
	await canvasStep.run(bare);
	eq(bare.outpaint.kit.detected, false, "§H 没有外补节点 → detected=false");
	eq(clauseCount(bare.baseParams.prompt), 0, "§H 未命中就不追加减灰句（没有保证的 #808080 灰底，验收 [5]）");
	has(noteText(bare), "减灰句这次没有追加", "§H 未命中的降级 note 说清了为什么不追加");
	has(noteText(bare), "0.8.x", "§H 未命中 note 说明按 0.8.x 老路继续（验收 [4]）");
	eq(Object.keys(bare.graph).length, 2, "§H 未命中时一个节点都没改（不猜、不动别的节点）");
}
{
	// strict=true 才 422，并给出 C4 文案（点名需要哪类节点 + 可用条目）
	const strict = fakeState({ graph: { "1": { class_type: "CLIPTextEncode", inputs: { text: "hi" } } }, baseParams: { prompt: "x", left: 10, right: 10, top: 0, bottom: 0, sourceWidth: 100, sourceHeight: 100 }, params: { strict: true } });
	paramsStep.run(strict);
	let strictErr = null;
	try {
		await canvasStep.run(strict);
	} catch (error) {
		strictErr = error;
	}
	ok(strictErr instanceof OutpaintKitError, "§H strict=true 且没画板 → 抛 OutpaintKitError");
	eq(strictErr?.statusCode, 422, "§H 无外补链的错误码是 422（recon C4）");
	has(strictErr?.message, "孤海外补画板", "§H 422 文案点名需要的外补节点类");
	has(strictErr?.message, "无痕扩图", "§H 422 文案列出可用的 kind=outpaint 条目");
}
{
	// 新参数在没有画板时必然落空 → 即便没勾 strict 也要抛可执行错误
	const needKit = fakeState({ graph: { "1": { class_type: "CLIPTextEncode", inputs: { text: "hi" } } }, baseParams: { mode: "ratio", ratio: "16:9", mp: 2, sourceWidth: 1000, sourceHeight: 800 } });
	paramsStep.run(needKit);
	let needErr = null;
	try {
		await canvasStep.run(needKit);
	} catch (error) {
		needErr = error;
	}
	ok(needErr instanceof OutpaintKitError, "§H 用了 ratio/mp 这类「没画板就落空」的参数 → 不静默跑，抛可执行错误");
}
{
	// 工具路丢坏键（验收 [1] 的「工具路丢坏键」+ [6] 的 cfg≤1 提示）
	const lenient = fakeState({
		graph: goohaiGraph(),
		baseParams: { mode: "ratio", ratio: "16:9", mp: 9, scale: 9, sourceWidth: 1000, sourceHeight: 800, cfg: 2 },
		params: { paramPolicy: "lenient", cfg: 2 },
	});
	paramsStep.run(lenient);
	eq(lenient.outpaint.geometry.mp, 1, "§H 工具路 mp=9 被丢弃后按缺省 mp=1 继续（不炸整跑）");
	eq(lenient.outpaint.geometry.scale, 1, "§H 工具路 scale=9 同样丢弃按缺省");
	has(noteText(lenient), "工具路已丢弃非法参数", "§H 丢弃的键逐条进 notes（模型看得见自己哪个参数没生效）");
	has(noteText(lenient), "mp", "§H note 点名 mp");
	has(noteText(lenient), "cfg=2 大于 1", "§H cfg>1 给出「negative 就是 positive」的提示（验收 [6]）");
	ok(lenient.outpaint.dropped.length >= 2, `§H dropped 数组记录了被丢的键（实得 ${lenient.outpaint.dropped.length}）`);
	// 路由那条路不带 paramPolicy → 同一份内核仍然抛（路由在占用会话槽之前 400）
	const strictKernel = fakeState({ graph: goohaiGraph(), baseParams: { mode: "ratio", ratio: "16:9", mp: 9, sourceWidth: 1000, sourceHeight: 800 } });
	let kernelErr = null;
	try {
		paramsStep.run(strictKernel);
	} catch (error) {
		kernelErr = error;
	}
	ok(kernelErr instanceof OutpaintParamError, "§H 不带 paramPolicy 时内核照旧抛（路由路 400 点名键名）");
	has(kernelErr?.message, "mp", "§H 路由路的 400 文案点名 mp");
	has(kernelErr?.message, "1–4", "§H 路由路的 400 文案给出允许范围 1–4");
}

/* -------------------- §I 真机导出夹具（t7 F1/F4/F7）：真图驱动，手搓夹具只留做变体边界
 * 夹具来源：用户那份 C:\Users\Administrator\Desktop\API导出\Qwen+2.1+无痕扩图.json，只摘掉节点 23
 * （Image Comparer (rgthree)，inputs 里带 /api/view 的一次性 URL，断言用不上；recon B5 步骤 8 也建议运行期摘掉），
 * id 不重编号。手搓夹具（goohaiGraph）当年在最关键几处与真图不一致（24 的 扩展系数 写成一条 widget、
 * 5 的目标长边用了 recon 抄错的名字、49 的整除数与 gh_visual_layout 都是虚构值），所以这段单独跑真图。 */
const REAL = JSON.parse(readFileSync(new URL("./fixtures/outpaint-goohai-real.json", import.meta.url), "utf8"));
const realKit = detectOutpaintKit(REAL);
eq(realKit.detected, true, "§I 真图（用户的无痕扩图导出）认出来");
eq(realKit.level, "goohai-board", "§I 真图 level=goohai-board");
eqJson([realKit.boardId, realKit.cropId, realKit.restoreId, realKit.encoderId, realKit.scaleId, realKit.loadId], ["49", "24", "25", "7", "5", "57"], "§I 真图上画板/裁剪/还原/编码/缩放/原图六个角色的 id 全对上");
eq(realKit.scaleTargetInput, "将边缩放到", "§I F1：5 的目标长边真名是「将边缩放到」（U+5230 结尾；recon B1 抄成「将边缩缩放」，按错名写就是静默丢失）");
eq(realKit.encoderClass, "TextEncodeQwenImage21GH", "§I 编码器 class 透出，换算内核按它的 cover-crop 容差判画布↔latent");
eq(realKit.boards[0].variant, "visual", "§I 49 = 可视化画板（四边可负、每轴有 10% 保底）");
eq(REAL["24"].inputs["扩展系数上"][0], "39", "§I F4 前提：真图 24 的 扩展系数上 是 39 的连线不是 widget");
eq(REAL["24"].inputs["扩展系数左"][0], "39", "§I F4 前提：四条 扩展系数* 都来自 39（上/下←39[1]、左/右←39[3]）");

const realGraph = structuredClone(REAL);
const realGeo = resolveOutpaintGeometry({ mode: "ratio", ratio: "4:5", mp: 2, sourceWidth: 1000, sourceHeight: 800, board: realKit.boards[0], encoderClass: realKit.encoderClass }).geometry;
eqJson([realGeo.canvas.width, realGeo.canvas.height], [1248, 1568], "§I 4:5 不在节点自带比例集里 → 插件自算 pads（Captain 裁定 #3）");
const realPlanned = planOutpaintGraph(realGraph, detectOutpaintKit(realGraph), realGeo, { keepKit: true, padColor: "#808080" });
eqJson([realGraph["49"].inputs["单位"], realGraph["49"].inputs["左"], realGraph["49"].inputs["右"], realGraph["49"].inputs["上"], realGraph["49"].inputs["下"]], ["像素", 124, 124, 384, 384], "§I 真图四边按像素直插画板（节点缺省是百分比，混口径会二次取整）");
eq(realGraph["49"].inputs["gh_visual_layout"], "", "§I F7：作者那份带旧 signature 的 gh_visual_layout 必须清掉（signature 与 widget 值不逐位相符时节点会忽略 pads，recon B1:114-118）");
eq(realGraph["49"].inputs["最大输出长边"], REAL["49"].inputs["最大输出长边"], "§I 作者的上限（5120）够用就不动——只抬高不压低");
for (const name of ["扩展系数上", "扩展系数下", "扩展系数左", "扩展系数右"]) {
	eq(realGraph["24"].inputs[name], 1, `§I F4：真图 24 的 ${name} 钉成 1.0（exceptLinks 点名 39 连进 24 的全部四条连线才写得进）`);
}
eq(realGraph["5"].inputs["将边缩缩放"], undefined, "§I F1：不往不存在的输入名上写（写了 writeWidget 只会静默 false）");
eq(realGraph["5"].inputs["将边缩放到"], 1568, "§I F1：目标长边写进真名，值 = 画布长边（不再走 27 滑杆 + 28 数学那条链）");
for (const dead of ["2", "33", "60", "39", "40", "27", "28", "30"]) {
	ok(realGraph[dead] === undefined, `§I 真图上被摘掉的节点 ${dead}（提示词链 + 只为扩展系数/目标长边服务的数学链）`);
}
eqJson(realGraph["7"].inputs.prompt, ["dsh_prompt", 0], "§I 真图的 7.prompt 换成插件注入节点（走既有 {{prompt}} 占位符）");
eq(realGraph["7"].inputs.mode, "填充", "§I 真图的编码器 mode 钉成填充（灰区补白的入口）");
eqJson(realGraph["49"].inputs["图像"], ["57", 0], "§I 原图入口 LoadImage 不动（不猜、不改别人的线）");
const realPairs = realPlanned.written.filter((row) => row.skipped === undefined).map((row) => `${row.node}.${row.input}`);
for (const pair of ["49.左", "49.右", "49.上", "49.下", "49.单位", "24.扩展系数上", "5.将边缩放到", "7.mode", "7.prompt"]) {
	ok(realPairs.includes(pair), `§I 真图落点表里有 ${pair}（实得 ${realPairs.join(" ")}）`);
}

/* F2：scale≠1 时注入的核心 ImageScale 必须正好是本机 ComfyUI 0.40 的那五个必填输入
   （t16 真机 object_info：image / upscale_method / width / height / crop，无 method；
   与 tests/verify-preview-pipeline.mjs:160 钉的预览图同一份契约）——多写 method 或缺 crop 都会在提交期被 node_errors 拒掉。 */
const scaledReal = structuredClone(REAL);
const scaledGeo = resolveOutpaintGeometry({ margins: { left: 100, right: 100, top: 0, bottom: 0 }, scale: 0.5, sourceWidth: 1000, sourceHeight: 800, board: realKit.boards[0], encoderClass: realKit.encoderClass }).geometry;
const scaledPlanned = planOutpaintGraph(scaledReal, detectOutpaintKit(scaledReal), scaledGeo, { keepKit: true, padColor: "#808080" });
const inject = scaledReal[OUTPAINT_SCALE_INJECT_ID];
ok(inject !== undefined, "§I F2：scale≠1 时插件注入核心 ImageScale 先把原图缩到位");
eqJson(Object.keys(inject.inputs).sort(), ["crop", "height", "image", "upscale_method", "width"], "§I F2：注入节点的输入名 = 真机 ImageScale 必填集（多余的 method 会被提交期拒）");
eq(inject.inputs.crop, "disabled", "§I F2：crop 给了值（缺它就是必填缺失）");
eqJson(inject.inputs.image, ["57", 0], "§I F2：缩放节点吃的是原图入口 LoadImage 的输出");
eqJson(scaledReal["49"].inputs["图像"], [OUTPAINT_SCALE_INJECT_ID, 0], "§I F2：画板的「图像」改接缩放后的图");
eqJson([inject.inputs.width, inject.inputs.height], [500, 400], "§I F2：缩放目标 = 原图 × scale");
has(scaledPlanned.notes.join("｜"), "遮罩", "§I F2：scale≠1 时遮罩的对齐有点名（画板节点自己把遮罩 F.interpolate 到图像尺寸，外补画板（可视化）.py:159-160；核心 ImageScale 只有一个 IMAGE 输出，硬接进 MASK 输入是类型错）");
has(scaledGeo.snapshot, "×0.5", "§I F2：快照里写清原图被缩到的尺寸（回执数字不虚构）");

/* R1（0.9.1 t2 主修）：单边外补 —— 用户报的「原图参考很小、成品像生成后拼合」正是这条路。
   0.9.0 把 24 的四条扩展系数钉成 1.0，于是 GH_MaskCropV2 的裁剪框 = 遮罩 bbox = 只有那条 160px 的灰带
   （遮罩裁剪V2.py:223-249），模型唯一参考 7.image_01（←5←24[1]）就是被放大 ~7.4× 的灰带，
   GH_CropRestore 再把它 LANCZOS 拉回羽化贴回画布 —— 拼合感字面成立。
   现在插件自算 f_side = 1 + ceil(需要的边长 / 遮罩最短边)，并用 PrimitiveFloat 连线注入
   （widget 上限 3.0，遮罩裁剪V2.py:17-20，写不进去）。这一组把修复钉住。 */
{
	const singleSrc = { mode: "pixels", padsPx: { left: 0, right: 0, top: 0, bottom: 160 }, sourceWidth: 2048, sourceHeight: 2048, scale: 0.5 };
	const sGeo = resolveOutpaintGeometry({ ...singleSrc, board: realKit.boards[0], encoderClass: realKit.encoderClass }).geometry;
	eqJson([sGeo.canvas.width, sGeo.canvas.height], [1024, 1184], "§I R1：单边（只有下 160）的目标画布 = 1024×1184");
	eqJson([sGeo.latent.width, sGeo.latent.height], [1024, 1184], "§I R1：这条案例里 latent 与画布同为 32 的倍数（不需要额外对齐）");
	const singleGraph = structuredClone(REAL);
	const singleKit = detectOutpaintKit(singleGraph);
	const sPlan = planOutpaintGraph(singleGraph, singleKit, sGeo, { keepKit: true, padColor: "#808080" });
	const cf = sPlan.cropFactor;
	ok(cf !== null && cf.mode === "pads", "§I R1：裁剪系数走「按画板四边自算」这条路（crop 的图像/遮罩都来自画板，bbox 推得出来）");
	eqJson([cf.bboxWidth, cf.bboxHeight, cf.shortSide], [1024, 160, 160], "§I R1：插件推出的遮罩 bbox = 1024×160、最短边 160（与 GH 自己 np.where 的 bbox 同口径）");
	eqJson(cf.factors, { top: 8, bottom: 1, left: 1, right: 1 }, "§I R1：f_top = 1 + ceil(1024/160) = 8，其余三条 1（0.9.0 在这里四条全钉 1 ⇒ 裁剪框塌成灰带）");
	eqJson(cf.cropBox, { x: 0, y: 0, width: 1024, height: 1184 }, "§I R1：按 GH 自己的算法复算，修完的裁剪框 = 整块画布（原图整张进模型）");
	// 独立复算一遍（不借实现里的函数），钉住「裁剪框 == 画布」这个结论本身。
	const expand = (f) => Math.trunc(cf.shortSide * (f - 1));
	const top = Math.max(0, cf.bbox.minY - expand(cf.factors.top));
	const bottom = Math.min(sGeo.canvas.height - 1, cf.bbox.maxY + expand(cf.factors.bottom));
	const leftX = Math.max(0, cf.bbox.minX - expand(cf.factors.left));
	const rightX = Math.min(sGeo.canvas.width - 1, cf.bbox.maxX + expand(cf.factors.right));
	eqJson([top, bottom, leftX, rightX], [0, 1183, 0, 1023], "§I R1：裁剪框四至独立复算 = 0..1183 × 0..1023（整画布）");
	eqJson(singleGraph["24"].inputs["扩展系数上"], [`${OUTPAINT_FACTOR_INJECT_PREFIX}top`, 0], "§I R1：上边系数改成连线（widget 上限 3.0，8 只能走 PrimitiveFloat 注入）");
	eq(singleGraph[`${OUTPAINT_FACTOR_INJECT_PREFIX}top`].class_type, OUTPAINT_FACTOR_CLASS, "§I R1：注入节点是 PrimitiveFloat（comfy_extras/nodes_primitive.py:60-75，FLOAT 输出无上限）");
	eq(singleGraph[`${OUTPAINT_FACTOR_INJECT_PREFIX}top`].inputs.value, 8, "§I R1：注入的系数值 = 8");
	for (const name of ["扩展系数下", "扩展系数左", "扩展系数右"]) eq(singleGraph["24"].inputs[name], 1, `§I R1：不需要扩的那条边仍写 widget 1（与 0.9.0 逐字节一致，不搞多余连线）`);
	ok(!singleGraph["24"].inputs["扩展系数上"].includes("39") && !("39" in singleGraph), "§I R1：作者那条补偿链（39/40）仍被摘掉（t7 F4：系数不再由链上算出）");
	const sTarget = singleKit.scaleTargetInput ?? "将边缩放到";
	eq(singleGraph["5"].inputs[sTarget], 1184, "§I R1：缩放节点目标长边 = 画布长边 1184（原来吃 28 滑杆）");
	eq(singleGraph["5"].inputs["整除数"], 32, "§I R1：缩放节点整除数 = 32（latent 必须 32 的倍数）");
	// R2：crop≠canvas 时回执的 latent 是虚构值。修好后裁剪框 = 画布 ⇒ 模型出图口径与回执一致。
	eqJson(singleGraph["7"].inputs["latent_width"], ["5", 1], "§I R1：7.latent_width 仍是连线（取自节点 5 的输出 1）");
	ok(sPlan.written.some((row) => row.node === "7" && row.input === "latent_width" && row.skipped !== undefined && String(row.value) === "5.1"),
		"§I R2：latent 是连线时，落点表补一行可核对的追踪（0.9.0 这里什么都不写，回执数字无从对照）");
	/* 0.9.1 t5（t8 复核 F-3）：上面那两行追踪行现在必须带 skipped —— 这张表既有的口径就是「带 skipped 的不是
	   改写」（writeWidget 里那两种 skipped 同理），日志按它数「直插 N 个输入」。0.9.1 初版漏了标记 ⇒ 单边案例
	   平白多算两个直插，真机上「直插 12 个」和数得出来的改写数对不上。 */
	const sWrites = sPlan.written.filter((row) => row.skipped === undefined);
	ok(!sWrites.some((row) => row.input === "latent_width" || row.input === "latent_height"),
		"§I F-3：latent 那两行追踪不算「直插的输入」（插件没写任何值）");
	ok(sPlan.written.length > sWrites.length, `§I F-3：这条 fixture 确实含不落点的追踪行（实得 ${sPlan.written.length} 行 / ${sWrites.length} 个落点），否则上面那条断言是空的`);
	eqJson([Math.max(cf.cropBox.width, cf.cropBox.height), cf.cropBox.width % 32, cf.cropBox.height % 32], [1184, 0, 0],
		"§I R2：修完后模型真正出图的裁剪框口径 = 回执 latent 1024×1184（长边 1184、两边都是 32 的倍数）");
	ok(!sPlan.notes.join("｜").includes("仍小于画布"), "§I R1：单边案例修完不再出现「裁剪框小于画布」的警告（问题被解决，不是被解释）");
	// 单元级：bbox/系数公式本身的边界
	eqJson(outpaintMaskBBox({ left: 0, right: 0, top: 0, bottom: 0 }, { width: 100, height: 100 }), { minX: 0, maxX: 99, minY: 0, maxY: 99 },
		"§I R1：四边全 0 ⇒ bbox = 整图（GH 对空遮罩按全 1 处理，遮罩裁剪V2.py:211-213，插件跟这个口径）");
	eq(outpaintMaskBBox({ left: -50, right: 0, top: 0, bottom: 0 }, { width: 100, height: 100 }), null,
		"§I R1：向内裁的负边距推不出 bbox ⇒ 返回 null，调用方改走整画布兜底（不猜）");
	const allSides = outpaintExpansionFactors({ left: 100, right: 100, top: 0, bottom: 160 }, { width: 1024, height: 1184 });
	ok(Object.values(allSides.factors).every((f) => f === 1), "§I R1：对边都补时 bbox 横跨两轴 ⇒ 系数全 1（0.9.0 在这条路上本来就是对的，修复不误伤）");
}

/* F1b：输入名不存在时不再静默——留一行落点 + 一条中文 note，点名节点实际有哪些输入。 */
const brokenName = structuredClone(REAL);
delete brokenName["49"].inputs["外补颜色"];
const brokenPlan = planOutpaintGraph(brokenName, detectOutpaintKit(brokenName), realGeo, { keepKit: true, padColor: "#808080" });
const skippedRow = brokenPlan.written.find((row) => row.skipped !== undefined);
ok(skippedRow !== undefined, "§I F1b：输入名不存在时落点表里留一行（不再静默 return false）");
has(skippedRow?.skipped, "没有这个输入", "§I F1b：skipped 说清是没这个输入（错名或版本不同）");
has(skippedRow?.skipped, "整除数", "§I F1b：顺带列出该节点实际有哪些输入，便于排查");
has(brokenPlan.notes.join("｜"), "外补颜色", "§I F1b：skipped 行同时转成中文 note（回执里看得见，不靠人翻表）");

/* §H 那条路也用真图跑一遍（步骤级：outpaint-params → outpaint-canvas）。 */
{
	const st = fakeState({ graph: structuredClone(REAL), baseParams: { mode: "ratio", ratio: "16:9", mp: 1, sourceWidth: 1000, sourceHeight: 800 }, params: {} });
	paramsStep.run(st);
	await canvasStep.run(st);
	eq(st.outpaint.kit.scaleTargetInput, "将边缩放到", "§I 真图：outpaint-params 认出的 kit 被 outpaint-canvas 复用（不重复扫图）");
	ok((st.outpaint.plan?.written ?? []).some((row) => row.node === "5" && row.input === "将边缩放到" && row.skipped === undefined), "§I 真图步骤级：目标长边真名进了落点表");
	eq(clauseCount(st.baseParams.prompt), 1, "§I 真图步骤级：减灰句恰好一次");
	has(noteText(st), "已自动追加减灰句", "§I 真图步骤级：追加减灰句有 note（验收 [5]）");
	for (const dead of ["2", "33", "60"]) ok(st.graph[dead] === undefined, `§I 真图步骤级：作者提示词链 ${dead} 被摘`);
}

/* 绑定侧（验收 [7]）：真名也得进 kind==="outpaint" 的中文输入名规则。 */
{
	const bindReal = structuredClone(REAL);
	bindReal["5"].inputs["将边缩放到"] = 2560; // 真图里它是连线（scanInputs 不收连线），这里改成 widget 才测得到绑定
	const realBindings = autoBind(bindReal, "outpaint");
	ok(realBindings.some((b) => b.input === "最大输出长边" && b.ph === "max_side"), "§I 真图：49.最大输出长边 绑到 max_side（可视化画板优先吃这个值）");
	delete bindReal["49"].inputs["最大输出长边"];
	const noCap = autoBind(structuredClone(bindReal), "outpaint");
	ok(noCap.some((b) => b.node === "5" && b.input === "将边缩放到" && b.ph === "max_side"), "§I F1：真名「将边缩放到」也在绑定表里（旧实现只有错名那条，真图上永远绑不上）");
	ok(realBindings.some((b) => b.node === "49" && b.input === "左" && b.ph === "pad_left"), "§I 真图：中文四边也绑成 pad_*（走既有占位符通道，没有第二套注入）");
}

/* ------------------------------- §J 变体口径 / 长边钳制 / 吸附语义 / 死字段（t7 F3/F5/F6/F8） */
const VISUAL_BOARD = { id: "49", class: "孤海外补画板可视化", variant: "visual" };
const DIRECTION_BOARD = { id: "49", class: "孤海外补画板按方向", variant: "direction" };
const CORE_BOARD = { id: "2", class: "ImagePadForOutpaint", variant: "core-pad" };
{
	// F3/X1 第一条修法（pixels 不吸画布）：pads 不是 8 的倍数也不动四边，守恒 原图+四边==画布。
	const g = resolveOutpaintGeometry({ margins: { left: 101, right: 50, top: 20, bottom: 30 }, snap: 5, sourceWidth: 1000, sourceHeight: 800, board: VISUAL_BOARD, encoderClass: "TextEncodeQwenImage21GH" });
	eqJson([g.geometry.canvas.width, g.geometry.canvas.height], [1151, 850], "§J F3：pixels 模式画布 = 原图+四边，精确相加（旧实现吸成 1150×850 再把四边重算成居中）");
	eqJson(g.geometry.padsPx, { left: 101, right: 50, top: 20, bottom: 30 }, "§J F3：用户手填的四边不被静默重分配（验收 [5]）");
	eqJson([g.geometry.latent.width, g.geometry.latent.height], [1152, 864], "§J latent 另按 32 取整（编码器的口径，与画板产出的画布解耦）");
	has(g.notes.join("｜"), "既不改四边也不吸画布", "§J F3：snap 在 pixels 模式的语义有点名（只经节点整除数与 latent 取整生效）");
	ok(g.geometry.snapshot.includes("L101 R50 T20 B30"), `§J F3：快照里的四边就是最终写进 widget 的四边（实得 ${JSON.stringify(g.geometry.snapshot)}）`);
}
{
	// t7 的复现用例：pads 100/100/0/0 + snap=7 曾被 nearest 吸成 1197×798（比原图高还小）→ 四边重算成 98/99/−1/−1 = 向内裁原图。
	const g = resolveOutpaintGeometry({ margins: { left: 100, right: 100, top: 0, bottom: 0 }, snap: 7, sourceWidth: 1000, sourceHeight: 800, board: VISUAL_BOARD, encoderClass: "TextEncodeQwenImage21GH" });
	eqJson([g.geometry.canvas.width, g.geometry.canvas.height], [1200, 800], "§J F3：画布不得小于原图+四边（验收 [2] 的逐像素守恒靠这条）");
	eqJson(g.geometry.padsPx, { left: 100, right: 100, top: 0, bottom: 0 }, "§J F3：四边保持用户原值，没有凭空向内裁");
	ok(g.geometry.padsPx.top >= 0 && g.geometry.padsPx.bottom >= 0, "§J F3：纵向四边不为负（不裁原图）");
	ok(!g.notes.some((n) => /向内裁/.test(n)), "§J F3：这条路径不再产生向内裁的副作用");
}
{
	// ratio / resolution 模式要吸（那是用户自己的目标框），但只准 ceil：绝不把目标框压到原图以下。
	const g = resolveOutpaintGeometry({ mode: "ratio", ratio: "16:9", mp: 3, snap: 7, sourceWidth: 1000, sourceHeight: 800, board: VISUAL_BOARD, encoderClass: "TextEncodeQwenImage21GH" });
	eqJson([g.geometry.canvas.width, g.geometry.canvas.height], [2310, 1316], "§J ratio 模式按 snap 吸附且只向上取整（2304×1312 → 2310×1316）");
	ok(g.geometry.canvas.width % 7 === 0 && g.geometry.canvas.height % 7 === 0, "§J 吸附后的画布确实是 snap 的倍数");
	has(g.notes.join("｜"), "向上吸附", "§J 吸附的 note 说清只向上（旧实现用四舍五入会吸小）");
	eq(g.geometry.mode, "ratio", "§J 吸附不改变 mode 判定（验收 [5]）");
}
{
	// F5：长边超过编码器上限，先按这一轴两条边距的相对比例吸差量；吸不动才 400 给可执行范围。
	const big = resolveOutpaintGeometry({ margins: { left: 2000, right: 2000, top: 0, bottom: 0 }, sourceWidth: 1000, sourceHeight: 800, board: VISUAL_BOARD, encoderClass: "TextEncodeQwenImage21GH" });
	eqJson([big.geometry.canvas.width, big.geometry.canvas.height], [4096, 800], "§J F5：超出 4096 的差量按左右边距的相对比例吸掉（5000×800 → 4096×800）");
	eqJson([big.geometry.padsPx.left, big.geometry.padsPx.right], [1548, 1548], "§J F5：被改过的四边如实进 geometry");
	has(big.notes.join("｜"), "四边", "§J F5：note 点名重算后的四边（用户能看见自己的像素被改了）");
	ok(big.geometry.snapshot.includes("L1548 R1548"), `§J F5：快照与 note 一致（实得 ${JSON.stringify(big.geometry.snapshot)}）`);
	let err = null;
	try {
		resolveOutpaintGeometry({ margins: { left: 3000, right: 3000, top: 0, bottom: 0 }, sourceWidth: 6000, sourceHeight: 4000, board: VISUAL_BOARD, encoderClass: "TextEncodeQwenImage21GH" });
	} catch (error) {
		err = error;
	}
	ok(err instanceof OutpaintParamError, "§J F5：原图本身就已经超上限 + 边距吸不动 → 可执行错误（不是只留一条 note 让 latent 与画布裂开）");
	has(err?.message, "4096", "§J F5：错误给出上限");
	has(err?.message, "scale 降到 ≤", "§J F5：错误给可执行的 scale 范围（原图长边得先缩到编码器上限以内）");
		has(err?.message, "向外的补边之和降到 ≤", "§J F5：错误同时给可执行的边距范围（0.9.9 D13：向内裁的负边距不参与吸附，所以那句说的是【向外的补边】）");
}
{
	// F5：最大输出长边是画板节点的档位，只抬高不压低，且按它自己的 step128 / INT 上限 8192 对齐。
	const capGraph = goohaiGraph();
	capGraph["49"].inputs["最大输出长边"] = 1024;
	const capGeo = resolveOutpaintGeometry({ margins: { left: 100, right: 100, top: 0, bottom: 0 }, sourceWidth: 1000, sourceHeight: 800, board: VISUAL_BOARD }).geometry;
	const capPlan = planOutpaintGraph(capGraph, detectOutpaintKit(capGraph), capGeo, { keepKit: true, padColor: "#808080" });
	eq(capGraph["49"].inputs["最大输出长边"], 1280, "§J F5：作者档位不够时才抬，抬到按 128 对齐的值（画布 1200 → 1280；节点自身 INT 0..8192 step128）");
	has(capPlan.notes.join("｜"), "最大输出长边", "§J F5：抬档位留 note（点名作者原值与目标画框）");
}
{
	// F6：四边的合法窗口是节点属性，不能只按 ±3000 一把尺。
	let dirErr = null;
	try {
		resolveOutpaintGeometry({ margins: { left: -200, right: -200, top: 0, bottom: 0 }, sourceWidth: 1000, sourceHeight: 800, board: DIRECTION_BOARD });
	} catch (error) {
		dirErr = error;
	}
	ok(dirErr instanceof OutpaintKitError, "§J F6：按方向（0..3000）不接受向内裁 → 可执行错误，不是静默写个 0");
	has(dirErr?.message, "0..3000", "§J F6：错误点名这个节点的取值范围");
	has(dirErr?.message, "孤海外补画板按方向", "§J F6：错误点名是哪类节点");
	has(dirErr?.message, "可视化", "§J F6：错误指出去哪条工作流能向内裁");
	// §J F6 · 0.9.9 需求①：core-pad 一档从 forbidCrop 改成「插件在画板上游预裁」。
	// 旧口径在这里抛 OutpaintKitError（卡片则把 -76 静默夹成 0，两头都不兑现裁）；现在参数层放行、
	// 负边距原样进 geometry、守恒照旧，真正裁原图由 planOutpaintGraph 的 2c) 负责。
	const coreIn = resolveOutpaintGeometry({ margins: { left: -76, right: 40, top: -120, bottom: 28 }, sourceWidth: 800, sourceHeight: 600, board: CORE_BOARD });
	eqJson(coreIn.geometry.padsPx, { left: -76, right: 40, top: -120, bottom: 28 }, "§J F6/0.9.9①：core-pad 的负边距原样进 geometry（不再抛、也不再夹 0）");
	eqJson([coreIn.geometry.canvas.width, coreIn.geometry.canvas.height], [764, 508], "§J F6/0.9.9①：画布 = 原图 + 四边，向内裁也逐像素守恒（800−76+40 × 600−120+28）");
	ok(!coreIn.notes.join("｜").includes("分摊") && !coreIn.notes.join("｜").includes("夹取"), "§J F6/0.9.9①：参数层没替你改动四边（放行就是不夹、不分摊；真正裁原图在 planOutpaintGraph 的 2c)，那条 note 由新测试钉）");
	// core-pad 的向内裁上限是【每轴合计】= 这一轴至少留 1px（核心 ImageCrop 的 width/height 最小 1）。
	const coreTight = resolveOutpaintGeometry({ margins: { left: -500, right: -400, top: 0, bottom: 0 }, sourceWidth: 800, sourceHeight: 600, board: CORE_BOARD });
	eqJson([coreTight.geometry.padsPx.left, coreTight.geometry.padsPx.right], [-444, -355], "§J F6/0.9.9①：每轴合计 −900 超上限 −799 → 按原比例分摊（floor(799×500/900+0.5)=444），裁到剩 1px 为止");
	eq(coreTight.geometry.canvas.width, 1, "§J F6/0.9.9①：分摊后这一轴只剩保底 1px，守恒式跟着结清");
	has(coreTight.notes.join("｜"), "至少留 1px", "§J F6/0.9.9①：分摊不静默，note 点名档名与这一轴的保底");
	// D13：长边超上限时，吸附只吸这一轴的【向外补边】，向内裁的负边距原样保留。
	const shrinkIn = resolveOutpaintGeometry({ margins: { left: -500, right: 1600, top: 0, bottom: 0 }, sourceWidth: 3000, sourceHeight: 1000, board: CORE_BOARD, encoderMaxSide: 4096, encoderStrictCrop: false, snap: 8 });
	eqJson([shrinkIn.geometry.padsPx.left, shrinkIn.geometry.padsPx.right], [-500, 1596], "§J F6/0.9.9① D13：向内裁 −500 不参与吸附，只把 +1600 吸成 +1596（旧口径在这里直接报 400）");
	eq(shrinkIn.geometry.canvas.width, 4096, "§J F6/0.9.9① D13：吸附照样把长边结到上限");
	const floor = resolveOutpaintGeometry({ margins: { left: -950, right: 0, top: 0, bottom: 0 }, sourceWidth: 1000, sourceHeight: 800, board: VISUAL_BOARD });
	eq(floor.geometry.padsPx.left, -900, "§J F6：可视化画板的向内裁按每轴 10% 保底夹住（节点 _limit_crops，recon B1:14-25）");
	has(floor.notes.join("｜"), "-900", "§J F6：被夹的值进 note");
	eq(floor.geometry.canvas.width, 100, "§J F6：夹完之后仍然 原图+四边==画布");
}
{
	// F8：卡片九种比例之外的比值不再是恒真的死字段，供 UI 与回执用。
	eq(parseOutpaintRatio("9:16").listed, true, "§J F8：白名单内的比例 listed=true");
	eq(parseOutpaintRatio("1.7777778").listed, false, "§J F8：白名单外的数值比值 listed=false（旧实现写死 includes(\"1:1\") 恒真）");
	const off = resolveOutpaintGeometry({ mode: "ratio", ratio: "3:4", mp: 1, sourceWidth: 1000, sourceHeight: 800, board: VISUAL_BOARD });
	eq(off.geometry.ratioListed, false, "§J F8：geometry 里透出 ratioListed（3:4 是节点支持但卡片没列的比例）");
	has(off.notes.join("｜"), "不在卡片的九个白名单比例", "§J F8：不在白名单时 note 说清（不是拒绝，是告知）");
	off.notes.length > 0 && ok(true, "§J F8：note 非空");
}
{
	// 画布与 latent 的差超过编码器的 cover-crop 容差（64px）就不再补灰边 → 硬冲突，报错。
	let cropErr = null;
	try {
		resolveOutpaintGeometry({ limits: { roundTo: 256 }, margins: { left: 100, right: 0, top: 0, bottom: 0 }, sourceWidth: 1000, sourceHeight: 800, board: VISUAL_BOARD, encoderClass: "TextEncodeQwenImage21GH" });
	} catch (error) {
		cropErr = error;
	}
	ok(cropErr instanceof OutpaintParamError, "§J F5：画布↔latent 的差超过 64px 容差时报错（那条路径会放弃灰区补白改走整图缩放）");
	has(cropErr?.message, "cover-crop", "§J F5：错误文案点名冲突原因");
}

/* ---------------------------------------------------------------- §K t30 验收④：无损 JSON 出口 / preview 预览载荷 / 工具文案与两条入口
 * 真机那条报错是 ToolOutputError INVALID_TOOL_OUTPUT / "value is not lossless JSON"（用户只说了
 * 「把这张图往下扩一点」）。泄漏点：geometry 里那个 undefined 的 count ——
 * lib/outpaint.js:377 readNumber（缺席即 undefined）→ 旧 :518 `out.count = count;` →
 * lib/runtime.js:2188 `result.outpaintGeometry = outpaint.geometry` 交给宿主。修分两层，各有一组断言，
 * 少任何一层都能红：
 *   ① 源头：count 缺席就**不塞这个键**（它是「输入窗口值」1–4，实际生效抽数走 lib/runtime.js 的
 *      resolveDrawCount 阶梯：显式 count → 条目 settings.count → 全局 outpaintCount，两者语义不同）；
 *   ② 出口：lib/runtime.js 把 result 交给宿主前过一遍 makeJsonSafe（copy-on-write：干净就原样返回，
 *      产物带里已发布的记录不换引用；真有洞才产副本）。
 */
/** 深扫一个值，返回每个「JSON 表示不出来的洞」的路径（宿主判 INVALID_TOOL_OUTPUT 数的就是这些）。
 *  只有**祖先链上**再次出现才算循环：geometry.canvas 与 targetCanvas、payload.ratios 与模块常量
 *  OUTPAINT_RATIO_TOKENS 这类「同一对象被引用两次」在 JSON 往返里只是被复制两份，不是洞。 */
const kHoles = (value, path = "", ancestors = new Set()) => {
	if (typeof value === "number") return Number.isFinite(value) ? [] : [`${path}(NaN/Infinity)`];
	if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") return [`${path}(${typeof value})`];
	if (typeof value !== "object" || value === null) return [];
	if (ancestors.has(value)) return [`${path}(circular)`];
	ancestors.add(value);
	const found = [];
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i += 1) found.push(...kHoles(value[i], `${path}[${i}]`, ancestors));
	} else {
		// (纯对象分支在下面；数组也要入栈，否则 arr[0]=arr 这种环会把扫描器递归爆掉)
		for (const key of Object.keys(value)) {
			if (value[key] === undefined) {
				found.push(`${path}.${key}(undefined)`);
				continue;
			}
			found.push(...kHoles(value[key], `${path}.${key}`, ancestors));
		}
	}
	ancestors.delete(value);
	return found;
};
/** 按「键集」比的深等：值为 undefined 的键算一个差异（JSON.stringify 会把它悄悄丢掉，所以纯字符串比对抓不到）。 */
const kDeepEqual = (a, b) => {
	if (Object.is(a, b)) return true;
	if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	const ka = Object.keys(a);
	const kb = Object.keys(b);
	if (ka.length !== kb.length) return false;
	for (const key of ka) {
		if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
		if (!kDeepEqual(a[key], b[key])) return false;
	}
	return true;
};
/** 验收④ 的核心断言：JSON 往返前后**深度相等**且全程无洞（往返单独比是抓不到 undefined 键的）。 */
const kLossless = (value, what) => {
	const holes = kHoles(value);
	checks += 1;
	if (holes.length > 0) {
		failed += 1;
		console.error(`FAIL: ${what} —— 不是无损 JSON，洞：${holes.slice(0, 6).join(", ")}`);
		return;
	}
	checks += 1;
	if (!kDeepEqual(value, JSON.parse(JSON.stringify(value)))) {
		failed += 1;
		console.error(`FAIL: ${what} —— JSON 往返前后深度不相等`);
	}
};

/* K0 负对照：探测器本身能抓到那个泄漏键（这条红不了，后面所有「无洞」断言都是空的） */
const kLeakProbe = { mode: "pixels", count: undefined, canvas: { width: 100, height: 100 } };
eq(kHoles(kLeakProbe).length, 1, "§K 负对照：kHoles 能在 count:undefined 上抓到恰好一个洞");
eq(kHoles(kLeakProbe)[0], ".count(undefined)", "§K 负对照点名的正是真机那个泄漏键");
checks += 1;
if (kDeepEqual(kLeakProbe, JSON.parse(JSON.stringify(kLeakProbe)))) {
	failed += 1;
	console.error("FAIL: §K 负对照：键集深等必须把 undefined 值键判成差异（否则 §C 那类断言抓不到回归）");
}

/* K1 makeJsonSafe 的语义表（出口那条兜底网） */
const kClean = { a: 1, b: { c: "x" }, d: [1, 2] };
ok(makeJsonSafe(kClean) === kClean, "§K makeJsonSafe 干净输入必须返回**同一个引用**（已发布的产物记录不能被换成副本）");
const kUndef = makeJsonSafe({ a: 1, count: undefined, nested: { keep: 1, drop: undefined } });
ok(!("count" in kUndef), "§K 值为 undefined 的键整键丢掉（真机那个泄漏的形状）");
ok(!("drop" in kUndef.nested), "§K 嵌套层的 undefined 键也丢掉");
eq(kUndef.nested.keep, 1, "§K 同层干净的键不能顺手删");
eqJson(makeJsonSafe({ list: [1, undefined, 3] }).list, [1, null, 3], "§K 数组里的 undefined → null（长度是语义，不能缩）");
eq(makeJsonSafe({ n: Number.NaN }).n, null, "§K NaN → null");
eq(makeJsonSafe({ n: Number.POSITIVE_INFINITY }).n, null, "§K +Infinity → null");
eq(makeJsonSafe({ n: Number.NEGATIVE_INFINITY }).n, null, "§K -Infinity → null");
const kCirc = { a: 1 };
kCirc.self = kCirc;
eq(makeJsonSafe(kCirc).self, "[Circular]", "§K 循环引用 → \"[Circular]\"（否则 JSON.stringify 直接 throw）");
/* 反向钉：共享引用**不是**循环。误判会把一份干净数据改成 "[Circular]"，比原来那个洞更糟。 */
const kShared = { left: 10, right: 10, top: 0, bottom: 0 };
const kSharedSafe = makeJsonSafe({ a: kShared, b: kShared, list: [kShared, kShared] });
ok(!JSON.stringify(kSharedSafe).includes("[Circular]"), "§K 同一对象被引用两处不算循环（geometry.canvas/targetCanvas、payload.ratios/模块常量都是这种形状）");
ok(kSharedSafe.a === kShared && kSharedSafe.list[1] === kShared, "§K 干净且共享的引用不重建（引用同一性要保住）");
const kArrCycle = [1];
kArrCycle.push(kArrCycle);
ok(JSON.stringify(makeJsonSafe(kArrCycle)).includes("[Circular]"), "§K 经数组绕回来的真循环也要认出来（否则递归爆栈）");
eq(kHoles({ a: kShared, b: kShared }).length, 0, "§K kHoles 同样不把共享引用报成洞（否则 K2 那五条会假红）");
class KThing { constructor() { this.v = 1; this.ghost = undefined; } }
const kThing = new KThing();
ok(makeJsonSafe({ t: kThing }).t === kThing, "§K 非纯对象（类实例）原样穿过，不拆平不重建");
const kDate = new Date(0);
ok(makeJsonSafe({ d: kDate }).d === kDate, "§K Date 不被重建");
const kFnSym = makeJsonSafe({ f: () => 1, s: Symbol("x"), keep: 2 });
ok(!("f" in kFnSym) && !("s" in kFnSym) && kFnSym.keep === 2, "§K 函数/symbol 值的键丢掉，其它留");
eq(makeJsonSafe([undefined, 1])[0], null, "§K 顶层数组里的 undefined → null");

/* K2 五种输入形状的 geometry 全部无损（真机那次泄漏就在这五种里冒过一次）+ 缺席的 count 不塞键 */
for (const [label, raw] of [
	["legacy 四边标量", { left: 100, right: 50, top: 20, bottom: 30, sourceWidth: 1000, sourceHeight: 800 }],
	["margins + scale", { margins: { left: 0, right: 0, top: 0, bottom: 200 }, scale: 1.5, sourceWidth: 1000, sourceHeight: 800 }],
	["targetRatio + mp", { ratio: "16:9", mp: 3, sourceWidth: 1000, sourceHeight: 800 }],
	["resolution 目标分辨率", { width: 1536, height: 864, sourceWidth: 1000, sourceHeight: 800, snap: 8 }],
	["pixels + scale + snap", { mode: "pixels", left: 64, right: 64, top: 32, bottom: 32, scale: 2, snap: 8, sourceWidth: 1000, sourceHeight: 800 }],
]) {
	const kGeom = resolveOutpaintGeometry(raw).geometry;
	kLossless(kGeom, `§K ${label} 的 geometry 是无损 JSON`);
	ok(!("count" in kGeom), `§K ${label}：没传 count 就不该有 count 键（旧实现在这里塞 undefined）`);
}

/* K3 count 的三态语义（窗口值 ≠ 生效抽数；回执和载荷都靠这三态说话） */
eq(resolveOutpaintGeometry({ left: 10, right: 10, top: 0, bottom: 0, sourceWidth: 1000, sourceHeight: 800, count: 3 }).geometry.count, 3, "§K 传了 count → geometry 存的是**窗口值**原样，不是 resolveDrawCount 的结果");
ok(!("effectiveCount" in resolveOutpaintGeometry({ left: 10, right: 10, top: 0, bottom: 0, sourceWidth: 1000, sourceHeight: 800 }).geometry), "§K 内核不算生效抽数（那条阶梯在 lib/runtime.js 只有一份）");
badParam(() => resolveOutpaintGeometry({ left: 10, right: 10, top: 0, bottom: 0, sourceWidth: 1000, sourceHeight: 800, count: 0 }), "count", "1–4", "§K 严格路：count=0 低于窗口 → 中文 400 点名字段与范围");
const kLenient = resolveOutpaintGeometryLenient({ left: 10, right: 10, top: 0, bottom: 0, sourceWidth: 1000, sourceHeight: 800, count: 0 });
ok(!("count" in kLenient.geometry), "§K lenient 工具路：坏 count 被丢掉而不是塞成 undefined");
ok(kLenient.notes.some((n) => n.includes("工具路已丢弃非法参数") && n.includes("count")), `§K lenient 路必须在 notes 里点名丢掉的键（实得 ${JSON.stringify(kLenient.notes)}）`);
kLossless(kLenient.geometry, "§K lenient 路的 geometry 同样无损");

/* K4 预览载荷：与卡片 GET board 同构、无洞、不带任何跑图痕迹；effectiveCount 只回显调用方算好的阶梯值 */
const kBoard = outpaintBoardPayload({ graph: REAL, entryName: "Qwen+2.1+无痕扩图", source: { name: "C:/pics/cat.png", width: 1000, height: 800 }, raw: { mode: "ratio", ratio: "16:9", mp: 2 } });
kLossless(kBoard, "§K 卡片载荷（outpaintBoardPayload）本身无损（预览载荷从它同构扩出来，泄漏会一起继承）");
ok(kBoard.geometry !== null && kBoard.geometry.mode === "ratio", "§K 扁平 raw 能被内核吃下（嵌一层 params 就会退化成算不出/400）");
const kPreview = outpaintPreviewPayload({ graph: REAL, entryName: "Qwen+2.1+无痕扩图", source: { name: "C:/pics/cat.png", width: 1000, height: 800 }, raw: { mode: "ratio", ratio: "16:9", mp: 2 }, effectiveCount: 2 });
kLossless(kPreview, "§K 预览载荷（comfy_outpaint preview:true 要返回的东西）无损");
eq(kPreview.preview, true, "§K 预览载荷带 preview:true");
eq(kPreview.effectiveCount, 2, "§K effectiveCount 原样回显调用方从 resolveDrawCount 拿到的生效抽数");
has(kPreview.countMeaning, "条目 settings.count > 全局 outpaintCount", "§K 载荷必须写清 count 的语义（模型不能把缺 count 读成不抽图）");
has(kPreview.guide, "没有提交工作流、没有生成文件、没有 runId", "§K 载荷的中文指引要点名这次什么都没跑");
has(kPreview.guide, "把这份载荷原样呈现给用户", "§K 载荷的中文指引要教模型把表交给用户");
has(JSON.stringify(kPreview.kit), "孤海外补画板", "§K 预览载荷含 kit（外补链识别结果，与卡片同一份）");
eq(kPreview.grayClause, GRAY_CLAUSE, "§K 预览载荷含减灰句常量");
eqJson(kPreview.limits.count, [1, 4], "§K limits.count 就是可传窗口（载荷里第三处语义锚点）");
ok(!("runId" in kPreview) && !("files" in kPreview) && !("sessionId" in kPreview), "§K 预览载荷不含 runId/files/sessionId（它不是一次提交）");
/* effectiveCount 的三种输入（整数 / 非整数 / 字符串）：只有真整数才回显，其余标 null（未知就标未知）。
   raw/source 给全 —— 载荷里的 geometry 那条换算本身要求能算得出，否则这里先撞上参数错。 */
const kProbeRaw = { mode: "pixels", left: 10, right: 10, top: 0, bottom: 0 };
const kProbeSource = { name: null, width: 1000, height: 800 };
eq(outpaintPreviewPayload({ graph: REAL, entryName: "x", source: kProbeSource, raw: kProbeRaw }).effectiveCount, null, "§K 没给 effectiveCount → null（不猜抽数）");
eq(outpaintPreviewPayload({ graph: REAL, entryName: "x", source: kProbeSource, raw: kProbeRaw, effectiveCount: 2.5 }).effectiveCount, null, "§K 非整数的 effectiveCount → null");
eq(outpaintPreviewPayload({ graph: REAL, entryName: "x", source: kProbeSource, raw: kProbeRaw, effectiveCount: "3" }).effectiveCount, null, "§K 字符串 effectiveCount → null");
kLossless(outpaintPreviewPayload({ graph: REAL, entryName: "x", source: kProbeSource, raw: kProbeRaw }), "§K 空 effectiveCount 的预览载荷同样无损（count 缺席不能被塞成 undefined）");

/* K5 preview 绝不走 run body（卡片那条路会把未知字段直接 400，工具路同样不送） */
has(validateOutpaintRunBody({ sessionId: "s-1", cwd: "C:\\work", workflow: "w", image: "C:\\a.png", preview: true }).error, "未知字段：preview", "§K preview 不在 OUTPAINT_RUN_FIELDS 白名单里 → run body 会拒（工具路必须不带它）");
ok(OUTPAINT_RUN_FIELDS.includes("translated") && OUTPAINT_RUN_FIELDS.includes("strict"), "§K translated/strict 本来就在白名单里（工具直传不需要新增字段，也不新开通道）");

/* K6 index.js 那条工具：参数、文案、两条入口都在、preview 不进 run params */
const kIdx = readFileSync(new URL("../index.js", import.meta.url), "utf8");
/* 工具块从它自己的预览那条切起（preview 早退调的就是紧贴工具块上方那条 outpaintPreviewCall，
   两条属于同一个工具，切在工具名上会把 helper 漏出去）。 */
const kHelperAt = kIdx.indexOf("const outpaintPreviewCall");
const kToolAt = kIdx.indexOf('name: "comfy_outpaint",');
ok(kHelperAt > -1 && kToolAt > -1 && kHelperAt < kToolAt, "§K index.js 里预览 helper 与 comfy_outpaint 工具块相邻（同一工具的早退路径，不是别处的复用）");
const kBlock = kIdx.slice(kHelperAt, kIdx.indexOf('name: "comfy_video",'));
ok(kBlock.length > 1500, "§K 能切出 comfy_outpaint 的工具块（下面每条断言都靠它）");
/* §K 这三条的字面量在 t40 里换了形状，原因写清楚（不是把断言改松，是宿主契约要求的写法变了）：
   宿主按声明 schema 在工具执行**之前**验参，`type:"boolean"` 会把 `preview:"True"` 直接打死在宿主
   （用户验收⑦ 的 ToolArgsError）。现在三个开关声明成 exact-one oneOf（dsh-tools 不允许 type 与
   oneOf 同写，也不允许 enum 做 oneOf 的兄弟键），语义归一在 lib/outpaint.js:outpaintFlag。 */
eq((kBlock.match(/oneOf: \[\{ type: "boolean" \}, \{ type: "string", enum: OUTPAINT_FLAG_STRING_WORDS \}\]/g) ?? []).length, 6, "§K+t40 preview/translated/strict 三个开关 + 0.9.1 t2 的 debug + 0.9.6 需求② 局部重绘的 preview/strict（两个都复用同一形状，不另造一套旗标）都声明成「布尔 + 八个白名单字符串」的 oneOf（宿主 exact-one，type 不能与 oneOf 同写）");
ok(!kBlock.includes('preview: { type: "boolean"'), "§K+t40 旧的纯布尔声明已消失（那条正是把 preview:\"True\" 打死在宿主的形状）");
has(kBlock, 'keepKit: { type: "boolean"', "§K+t40 keepKit 仍是纯布尔：它缺省是 true，归一成 false 会静默摘掉 GH_CropRestore 守恒，不能顺手容错");
has(kBlock, "if (previewFlag.value === true) return outpaintPreviewCall(args, exec, previewFlag);", "§K+t40 execute 里 preview 早退在 runComfyUI 之前，且用的是归一后的开关（字符串写法也能预览）");
has(kBlock, "runComfyUI(ctx, config, {", "§K 跑图那条调用点没被早退删掉（两条入口都得还在）");
has(kBlock, 'checkStepLimit("steps", args.steps, "comfyMaxSteps")', "§K steps 上限仍在工具块里（早退没绕过它）");
has(kBlock, 'checkStepLimit("cfg", args.cfg, "comfyMaxCfg")', "§K cfg 上限仍在工具块里");
const kRunParams = kBlock.slice(kBlock.indexOf("params: {"), kBlock.indexOf("sessionCwd:"));
ok(kRunParams.length > 100, "§K 能切出 comfy_outpaint 的 run params 片段");
ok(!kRunParams.includes("preview"), "§K preview 不出现在 run params 里（否则卡片/工具两条路的白名单纪律就不一致）");
has(kBlock, 'for (const key of ["mode", "left", "right", "top", "bottom", "margins", "padsPx", "ratios", "ratio", "mp", "width", "height", "scale", "snap"])', "§K+t40 preview 的 raw 是扁平键表（内核只认扁平 raw；translated 已从这张表里挪出，因为它要先过 outpaintFlag 归一，字符串混进 raw 会被内核判成坏键）");
has(kBlock, "if (args.translated !== undefined) raw.translated = trFlag.value;", "§K+t40 预览 raw 里的 translated 是归一后的布尔（工具参数写 \"True\" 也能落对）");
has(kBlock, "translated: trFlag.value,", "§K+t40 translated 现在能从工具直传（卡片表单本来就有这个开关），且送进内核的是归一后的布尔");
has(kBlock, "strict: stFlag.value,", "§K+t40 strict 现在能从工具直传（认不出画板链时硬失败，不静默退 0.8.x），同样送归一后的布尔");
has(kBlock, "outpaintPreviewPayload(", "§K 预览载荷用的是 lib/outpaint.js 那份与卡片同构的口径（不另写一份表）");
has(kBlock, "stFlag.value && payload.kit?.detected !== true", "§K+t40 strict:true 的预览也硬失败（与 lib/runtime.js:3652 跑图那条同一个 kitMissingError 口径，不给一张跑不了的表；字符串 \"True\" 同样触发）");
has(kBlock, "resolveOutpaintEntry(wfStore,", "§K+t40 工具路的工作流挑法也走 lib/routes/outpaint.js 那份（board/run/工具三条入口同一个 ★ 口径，不漂出第二套文案）");
has(kBlock, "rankOutpaintEntries(wfStore)", "§K+t40 缺条目名单也用同一颗排序函数（kitMissingError 点名的可用条目与 ★ 同源）");
has(kBlock, "kitMissingError(entryName,", "§K 预览的硬错就是内核那条点名节点类与可用条目的中文错，不在 index.js 另写一份文案");
has(kBlock, 'resolveDrawCount(config, "outpaint", args.count, entry)', "§K effectiveCount 复用既有抽数阶梯（不新增第二套口径）");
has(kBlock, "Sizing discipline", "§K 描述里有尺寸纪律那段");
/* 0.9.2 T2（backlog 0.9.2 待办①）：尺寸纪律的判点换了 —— 0.9.0 那句「do NOT invent numbers + 先 preview
   再让用户填」在真机上变成「模型一边提问一边出表、用户答完再二次调用」。裁定改为：含糊尺寸这一枪就带
   preview:true 并预填一档猜测几何，把可编辑表一次交给用户，模型不提问。所以两条 needle 跟着换，
   并且旧的两句必须 0 命中（并存 = 判点漂移，同 §C2 那套纪律）。 */
has(kBlock, "Sizing discipline (0.9.2 t2", "§K 0.9.2 t2：尺寸纪律那段换了段首标记（换文案要连标记一起换）");
has(kBlock, "is NOT a reason to ask the user anything", "§K 0.9.2 t2：含糊尺寸不构成向用户提问的理由（代替旧的「不许猜数字」）");
has(kBlock, "carries `preview: true` AND a prefilled best guess", "§K 0.9.2 t2：含糊尺寸这一枪就带 preview + 预填猜测几何");
ok(!kBlock.includes("do NOT invent numbers"), "§K 0.9.2 t2 旧句「do NOT invent numbers」不得残留（它正是真机那条连锁的源头）");
ok(!kBlock.includes("ask the user for the numbers first"), "§K 0.9.2 t2 旧句「先问用户要数字」不得残留");
ok(!kBlock.includes("把表交给用户填，别自己猜数字"), "§K 0.9.2 t2 preview 参数描述里旧的中文同款句不得残留");
has(kBlock, "PLACEHOLDER table with four pads at 0", "§K 0.9.2 t2：换文案之后「空表占位」这条护栏仍在（四边全 0 不许当建议参数提交）");
has(kBlock, "only the run call (preview omitted, or preview: false) submits", "§K 0.9.2 t2：preview 不提交、run 提交这条语义写进描述（②的一半）");
has(kBlock, "skip preview and pass those parameters directly", "§K 描述：目标明确就直接传参跑图");
has(kBlock, "still work unchanged", "§K 描述：legacy left/right/top/bottom 仍然原样可用");
has(kBlock, "does NOT steer this Qwen-2.1-GH outpaint chain", "§K 描述：不承诺 negative 能改变这条链的结果");
has(kBlock, "never means「不抽图」", "§K 描述写清缺 count ≠ 不抽图");
has(kIdx, "value.previewOnly === true", "§K drawSummary 给预览一条自己的头（不套 Saved:/已交付 模板）");
has(kIdx, 'if (tool.name === "comfy_outpaint" && outpaintFlag(args?.preview).value === true) return run(args, exec);', "§K+t40 预览调用不落进「最后一次可重抽调用」快照（重抽不会重放预览表），判的也是归一后的开关 —— 否则 preview:\"True\" 会先被记成可重抽的一次，再在工具里预览");
has(kIdx, "retryStore.noteLastCall(exec", "§K 快照那条字面量还在原处（verify-retry-route:374 钉的就是它）");
eq((kIdx.match(/picture quality/g) ?? []).length, 2, "§K 扩图描述没有引入 \"picture quality\"（视频自评那两条钉不变）");

/* K7 回执渲染：预览那条不许声称有产物，生成那条一个字没动 */
const kPreviewReceipt = drawSummary({ previewOnly: true, kind: "outpaint", workflow: "Qwen+2.1+无痕扩图", files: [], attachments: [], notes: ["NOTE-A"], summary: "SUMMARY-HEAD" });
has(kPreviewReceipt, "SUMMARY-HEAD", "§K 预览回执用预览自己的头");
has(kPreviewReceipt, "NOTE-A", "§K 预览回执带 notes");
ok(!kPreviewReceipt.includes("产物已由插件自动交付"), "§K 预览回执不许说「产物已自动交付」（这次调用没有产物）");
ok(!kPreviewReceipt.includes("Saved:"), "§K 预览回执不许出现 Saved:（没有文件可列）");
const kGenReceipt = drawSummary({ kind: "outpaint", workflow: "§K-不存在的条目", files: ["C:\\out\\a.png"], attachments: [], failures: [], draws: 1, attempts: 1 });
has(kGenReceipt, "Saved: C:\\out\\a.png", "§K 生成类回执的 Saved: 行没被动（画廊契约的快照断言照旧）");
has(kGenReceipt, "产物已由插件自动交付进对话", "§K 生成类回执的交付句仍然在");
ok(!kGenReceipt.includes("previewOnly"), "§K 生成类回执里不出现预览标志");

/* K8 出口兜底网的位置（lib/runtime.js）：只挂一处、挂在聚合 note 之后、且用的是内核那份净化规则。
   挂在 note 之后很关键 —— 挂早了会把还没写进去的 previewNote / outpaintGeometry 当"干净"放过。 */
const kRT = readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8");
eq((kRT.match(/result = makeJsonSafe\(result\);/g) ?? []).length, 1, "§K 兜底网在 lib/runtime.js 只挂一处（两条工具路共用同一个出口，不在别处再包一层）");
const kInnerAt = kRT.indexOf("async function runComfyUIInner(");
const kInner = kRT.slice(kInnerAt, kRT.indexOf("\n}\n", kInnerAt));
ok(kInner.indexOf("result = makeJsonSafe(result);") > kInner.indexOf("const previewDrop = aggregatePreviewDrops(outcomes);"), "§K 兜底网排在聚合 note 之后（真机上 note 与 outpaintGeometry 一定带得到）");
ok(/import \{[^}]*\bmakeJsonSafe\b[^}]*\} from "\.\/outpaint\.js";/.test(kRT), "§K runtime 用的是 lib/outpaint.js 那份净化规则（不在 runtime 里再写一套，两处口径会漂）");

/* ══ §L（t40 验收⑦）：preview 写法容错 + workflow 缺省 ★ + 原图取图路由 ══
 * 三件事都是「用户验收⑦ 现场翻车」的根因：模型传 preview:"True" 死在宿主 schema 之前；
 * 省略 workflow 被 board 报成 400「缺少 workflow」，预览表成了一张空表；卡片拿不到原图 URL
 * （浏览器加载不了 file://，而 /comfyui/assets/raw 只肯发插件自己资产根里的文件）。
 * 全离线：不起 HTTP、不碰 store/、tmp/、sessions/；临时文件只落在 os.tmpdir() 的一个 mkdtemp 目录里，
 * 用完 rmSync 掉（仓库 tmp/ 保持空）。 */

/* L1 布尔写法归一（语义只在 lib/outpaint.js 一份，工具路与卡片路共用） */
/* t45（T42-N1）：这里以前钉的是「枚举 = 那八个写法」，可归一词表里还有 yes/on/no/off，模型看到的描述
   又写着 yes/on —— 三份词表各写各的，结果描述承诺的 yes/on 会被宿主挡在门外（正是用户报的那类翻车）。
   现在枚举由归一词表派生（lib/outpaint.js 的 flagSpellings），钉法换成两条能反向失败的：
   ① 旧的八个写法仍在（已发布的放行窗口不许缩小）；② 枚举恰等于归一词表的大小写闭包。
   谁再手写第二份词表，下面这条必红。 */
const lCaseClosure = [...OUTPAINT_FLAG_TRUE_WORDS, ...OUTPAINT_FLAG_FALSE_WORDS].flatMap((word) => (/^[a-z]+$/.test(word) ? [word, `${word[0].toUpperCase()}${word.slice(1)}`, word.toUpperCase()] : [word]));
eqJson(OUTPAINT_FLAG_STRING_WORDS, lCaseClosure, "§L+§M 枚举就是归一词表的大小写闭包（不再手写第二份）：描述 / oneOf 枚举 / 归一三处不可能再漂移");
for (const legacy of ["true", "True", "TRUE", "1", "false", "False", "FALSE", "0"]) {
	ok(OUTPAINT_FLAG_STRING_WORDS.includes(legacy), `§M 旧写法「${legacy}」还在放行窗口里（已发布的拼写不许收回，否则用户上一次那么写会突然被宿主挡）`);
}
eqJson([...new Set(OUTPAINT_FLAG_STRING_WORDS.map((word) => word.toLowerCase()))], [...OUTPAINT_FLAG_TRUE_WORDS, ...OUTPAINT_FLAG_FALSE_WORDS], "§M 枚举忽略大小写后正好等于那两张归一词表：没有「只被宿主放行却不参与归一」的词，也没有「归一认得却被宿主挡」的词");
eqJson([OUTPAINT_FLAG_TRUE_WORDS, OUTPAINT_FLAG_FALSE_WORDS], [["true", "1", "yes", "on"], ["false", "0", "no", "off"]], "§L 归一用的真假词表（卡片 query 那条路现在也 import 这两张表，两条入口不各写一套）");
for (const word of OUTPAINT_FLAG_STRING_WORDS) {
	const flag = outpaintFlag(word, "preview");
	/* t45：判「该归一成 true」的依据改成那张真值词表本身（旧版写死 ["true","1"]，
	   补进 yes/on 之后那条硬编码就会把真值词误判成 false，等于测试自己写了第四份词表）。 */
	const want = OUTPAINT_FLAG_TRUE_WORDS.includes(word.toLowerCase());
	ok(flag.known, `§L enum 里的「${word}」是插件认得的写法（不该留 known:false）`);
	eq(flag.value, want, `§L enum 里的「${word}」归一成 ${want}（大小写与 1/0 都算）`);
}
eq(outpaintFlag(true, "preview").value, true, "§L 布尔 true 原样");
eq(outpaintFlag(false, "preview").value, false, "§L 布尔 false 原样（不是「缺席」）");
eq(outpaintFlag(true, "preview").note, null, "§L 正规布尔写法不留 note（否则每次预览都多一行噪音）");
for (const absent of [undefined, null, ""]) {
	const flag = outpaintFlag(absent, "preview");
	eqJson([flag.value, flag.known, flag.note], [false, true, null], `§L 缺席（${absent === undefined ? "undefined" : JSON.stringify(absent)}）按未提供：false、不算错、不留 note`);
}
/* 0.9.2 ②（服务端这半边）：卡片那扇门只在 preview 归一为 true 时才立起来（client/index.js 的 outpaintFormFold
   + outpaintFormPreviewCallOf），run 调用因此根本不会长出可编辑的预览表与提交按钮。这扇门读的是这份语义，
   所以「不带 preview / preview:false / 各种假值写法」必须一律 false —— 少一条，跑图那条 call 就会又渲一张表。 */
for (const notPreview of [undefined, null, false, "", "false", "False", "0", "no", "off", "maybe"]) {
	eq(outpaintFlag(notPreview, "preview").value, false, `0.9.2 ②：preview=${notPreview === undefined ? "undefined" : JSON.stringify(notPreview)} 归一必须是 false ⇒ 这条 call 不该立起可编辑预览表（服务端与卡片读同一份语义，不能一侧认一侧不认）`);
}
for (const yesWord of [...OUTPAINT_FLAG_TRUE_WORDS, "True", "YES", "On"]) {
	eq(outpaintFlag(yesWord, "preview").value, true, `0.9.2 ②：preview=${yesWord} 归一必须是 true ⇒ 这条 call 才该立起预览表（真值词表里的词一个都不能在门上失灵）`);
}
/* 词表同源：卡片自己那份真值词表必须与内核这张一字不差（fixture 那边钉的是卡片内部只用一份，
   这条钉的是两边之间只有一份 —— 否则「服务端以为预览了、卡片以为没预览」这种分裂没人拦得住）。 */
const lCliFlagSrc = readFileSync(new URL("../client/index.js", import.meta.url), "utf8");
const lCliFlagWords = ((lCliFlagSrc.match(/const OUTPAINT_FORM_FLAG_TRUE_WORDS = \[([^\]]*)\];/) ?? [])[1] ?? "")
	.split(",")
	.map((part) => part.trim().replace(/^["']|["']$/g, ""))
	.filter((word) => word !== "");
eqJson(lCliFlagWords, [...OUTPAINT_FLAG_TRUE_WORDS], "0.9.2 ②：卡片的 preview 真值词表与内核那张完全同源（预览门两侧同一份词表，不各写一套）");
eq(outpaintFlag(" True ", "preview").value, true, "§L 带空格也认（模型常把值写成 \" True \"）");
has(outpaintFlag("True", "preview").note, "已按 true 处理", "§L 字符串成真要留一条 note：回执里看得见「这次是字符串写法」");
has(outpaintFlag("True", "preview").note, "请写布尔 true", "§L note 顺手教模型下次写布尔（描述之外第二次提醒）");
has(outpaintFlag("no", "preview").note, "已按 false 处理", "§L 字符串假值也留 note（用户说「不要预览」时回执能对上）");
for (const junk of ["也许", "ture", "是", "yes but", "maybe"]) {
	const flag = outpaintFlag(junk, "strict");
	eq(flag.value, false, `§L 不认识的「${junk}」按 false：宁可少做一件事，也不把用户没说的开关打开`);
	eq(flag.known, false, `§L 「${junk}」标 known:false（调用方可以另给一条硬错）`);
	has(flag.note, "只认 true/false", `§L 「${junk}」的 note 点名允许写法`);
	has(flag.note, "没有替你猜", `§L note 明说没有猜（这是 t7 之后一贯的口径）`);
	has(flag.note, "strict", "§L note 带上字段名，三条开关不会混");
}

/* L2 workflow 省略 = 目录 ★（board / run / 工具三条入口共用同一颗解析函数） */
const lEntries = [
	{ name: "Z-第二", kind: "outpaint", order: 20, tags: [] },
	{ name: "A-第一", kind: "outpaint", order: 10, tags: [] },
	{ name: "B-同序", kind: "outpaint", order: 10, tags: [] },
	{ name: "图片条目", kind: "image", order: 1, tags: [] },
];
const lStore = { list: () => lEntries, get: (name) => lEntries.find((e) => e.name === name) ?? null };
eqJson(rankOutpaintEntries(lStore).map((c) => `${c.order}:${c.name}`), ["10:A-第一", "10:B-同序", "20:Z-第二"], "§L ★ 口径＝order 升序、同 order 按名字（candidatesFor 不排序，这颗 ★ 必须自己排；与目录/comfy_inspect 同一条规则）");
const lDef = resolveOutpaintEntry(lStore, undefined);
eq(lDef.error, null, "§L 省略 workflow 不报错（旧行为是 400/throw，正是把正常调用打死的那道闸）");
eq(lDef.name, "A-第一", "§L 缺省挑的是 order 最小的那条");
eq(lDef.defaulted, true, "§L 缺省挑的要如实标 defaulted:true（载荷/回执里模型和卡片都看得见）");
has(lDef.note, "按目录顺序取第一条", "§L 缺省挑法在中文 note 里说清（不是悄悄替用户决定）");
has(lDef.note, "本机当前有 3 条", "§L note 数得出有几条 outpaint 条目");
has(lDef.note, "要换别的条目请显式传 workflow=", "§L note 教模型怎么换条目");
eq(resolveOutpaintEntry(lStore, "").name, "A-第一", "§L 空串等同省略（卡片那条路以前会拼成「undefined」并把名字带进 404）");
eq(resolveOutpaintEntry(lStore, "   ").defaulted, true, "§L 全空格也等同省略");
const lExp = resolveOutpaintEntry(lStore, "Z-第二");
eqJson([lExp.name, lExp.defaulted, lExp.note, lExp.error], ["Z-第二", false, null, null], "§L 显式名字就用显式的，defaulted:false（不是缺省挑的）");
eq(lExp.entry.name, "Z-第二", "§L 解析顺带把 entry 交出来（抽数阶梯 effectiveCount 要用它，不回头再查一遍）");
const lMiss = resolveOutpaintEntry(lStore, "没这条");
eq(lMiss.errorCode, 404, "§L 显式名字查不到 → 404（不是 500，也不是悄悄挑一条）");
has(lMiss.error, "没这条", "§L 404 里点名收到的名字");
has(lMiss.error, "当前可用的扩图条目：A-第一 / B-同序 / Z-第二", "§L 404 把可用条目列全（模型下一步就能传对名字）");
const lWrongKind = resolveOutpaintEntry(lStore, "图片条目");
eq(lWrongKind.errorCode, 400, "§L 显式指着一条非 outpaint 条目 → 400（不替用户换 kind）");
has(lWrongKind.error, "是 image 类型", "§L 400 点名实际 kind（不替用户换 kind）");
const lNoStore = resolveOutpaintEntry({ list: () => [{ name: "i", kind: "image", order: 1 }], get: () => null }, "");
eq(lNoStore.errorCode, 404, "§L 本机没有 outpaint 条目 → 404");
has(lNoStore.error, "本机没有 kind=outpaint 的工作流，请先导入", "§L 缺条目时的文案点名「请先导入」并说清导入什么");
ok(!lNoStore.error.includes("缺少 workflow"), "§L 这条文案里不再出现「缺少 workflow」（契约明写不许再出现）");
eq(OUTPAINT_RUN_FIELDS.includes("workflow"), true, "§L workflow 仍在 run body 白名单里（只是从必填变成可选）");
const lQuery = outpaintBoardQueryToRaw(new URLSearchParams("workflow=A&image=C%3A%5Ca.png&sessionId=s-1&cwd=C%3A%5Cwork&mode=pixels&left=10"));
eq(lQuery.error, null, "§L sessionId / cwd 进了 board query 白名单（拼原图取图 URL 要用它们）");
ok(!("sessionId" in lQuery.raw) && !("cwd" in lQuery.raw) && !("image" in lQuery.raw), "§L sessionId/cwd/image 绝不混进 raw（raw 里的野键会让严格内核直接 400）");
ok(OUTPAINT_BOARD_QUERY_FIELDS.includes("sessionId") && OUTPAINT_BOARD_QUERY_FIELDS.includes("cwd"), "§L 白名单里确实加了这两个键（拼错的字段照样会被点名）");
has(outpaintBoardQueryToRaw(new URLSearchParams("anchor=center")).error, "未知的查询字段", "§L 没有发明 anchor 旋钮：契约文本里那个 anchor 服务端不存在，传上来照样被点名");

/* L3 原图取图 URL 与守卫（卡片要能显示用户磁盘上的原图） */
eq(outpaintSourceUrl({}), null, "§L 没有 image 就不拼 URL（载荷里 source.url=null，卡片留占位，不白屏）");
eq(outpaintSourceUrl({ image: "   " }), null, "§L 空串不拼 URL");
eq(outpaintSourceUrl({ image: "pics/a.png" }), null, "§L 相对路径不拼 URL（也不替用户 resolve 成猜出来的绝对路径）");
	/* 0.9.2 ④：BMP 补进位图白名单。0.9.1 那句「浏览器内联不了 BMP」站不住（Chromium 直接渲染 image/bmp），
	   它真正的后果是多造了一条 source.url=null 的路：真机④「尺寸正常但原图不渲染」里就有这一条。 */
	eqJson([...OUTPAINT_SOURCE_MIME_BY_EXT.keys()], [".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"], "0.9.2 ④) 取图放行这六种位图（BMP 补进来了）");
	eq(OUTPAINT_SOURCE_MIME_BY_EXT.get(".bmp"), "image/bmp", "0.9.2 ④) BMP 的 MIME 是 image/bmp（不是 octet-stream：挂上 <img> 才不会被内容嗅探拒掉，nosniff 那条才有意义）");
eq(OUTPAINT_SOURCE_MAX_BYTES, 32 * 1024 * 1024, "§L 预览取图上限 32 MiB（够 4K 位图；再大只是把预览表卡住）");
const lTmp = mkdtempSync(joinPath(tmpdir(), "dsh-outpaint-L-"));
try {
	const lPng = joinPath(lTmp, "原图预览.png");
	writeFileSync(lPng, Buffer.from("89504e470d0a1a0a", "hex"));
	const lAbsPng = resolvePath(lPng);
	/* 0.9.2 ④（真机④的相对名形状）：board 量尺寸那一步走 resolve(imagePath)，铸取票那一步走的是**原始输入串**，
	   而铸票器只认绝对路径 ⇒ 同一张盘上的图，board 报得出宽高等、source.url 却是 null，卡片只剩「原图」占位。
	   修的是路由：交出去的名字先 resolve。这一对把「修的是哪一半」钉清楚 —— 铸票器自己的口径一个字没改。 */
	const lRelName = joinPath("tests", "fixtures", "hourglass-root-sample.png");
	const lRelAbs = resolvePath(joinPath(process.cwd(), lRelName));
	if (existsSync(lRelAbs)) {
		eq(outpaintSourceUrl({ image: lRelName, sessionId: "s-1", cwd: process.cwd() }), null, "0.9.2 ④ 对照：铸票器仍不替用户 resolve（相对名交进来照样 null —— 这条故意保留，不在这里放开成任意相对路径都放行）");
		ok(outpaintSourceUrl({ image: lRelAbs, sessionId: "s-1", cwd: process.cwd() }) !== null, "0.9.2 ④) 同一张图按 resolve 之后再交就铸得出票 ⇒ 路由改成交 sourceAbs，正是「尺寸正常却没图」消失的那一环");
	} else {
		ok(true, `0.9.2 ④ 相对名对照跳过（当前工作目录 ${process.cwd()} 下没有 ${lRelName}；上面那三条 sourceAbs 静态钉仍在校，改动没跑掉）`);
	}
	const lUrl = outpaintSourceUrl({ image: lPng, sessionId: "s-1", cwd: lTmp });
	ok(lUrl.startsWith(`${OUTPAINT_SOURCE_ROUTE_PATH}?`), "§L source.url 就是那条新路由，不是 /comfyui/assets/raw（那条只认插件自己资产根里的文件，桌面原图进不去）");
	const lQ = new URL(lUrl, "http://127.0.0.1/").searchParams;
	eq(lQ.get("image"), lAbsPng, "§L 中文文件名经 URL 编码后原样解回来（用户桌面图常常是中文名）");
	/* t49（T46-N2 + 队长约束①）：签名的绑定从「只有路径」改成「路径 + 字节数 + mtimeMs」。
	   所以下面每一次验签都要把当前 stat 交进去 —— 少交一个 stat 参数会直接 throw（见 §N 那条），
	   不可能悄悄退回旧那份弱签名。 */
	const lStat = statSync(lPng);
	ok(outpaintSourceVerify(lQ.get("image"), lStat, lQ.get("sig")), "§L 载荷里的 URL 自带本次进程签名，验得过");
	ok(!outpaintSourceVerify(lQ.get("image"), lStat, "0000000000000000"), "§L 伪造签名验不过");
	ok(!outpaintSourceVerify(`${lAbsPng}x`, lStat, lQ.get("sig")), "§L 路径改一个字符签名就废（签名覆盖的首先是路径）");
	eq(outpaintSourceSign(lAbsPng, lStat).length, 16, "§L 签名是 16 位 hex（够短能挂在 URL 上，够长不能猜）");
	eq(outpaintSourceSign(lAbsPng, lStat), outpaintSourceSign(lAbsPng, lStat), "§L 文件没动时签名稳定（卡片每次刷新不会换 URL，能命中浏览器缓存）");
	ok(!outpaintSourceVerify(lAbsPng, { size: lStat.size + 1, mtimeMs: lStat.mtimeMs }, lQ.get("sig")), "§N 字节数变了 → 票作废（同名换一张大图不能再拿旧票进门）");
	ok(!outpaintSourceVerify(lAbsPng, { size: lStat.size, mtimeMs: lStat.mtimeMs + 1000 }, lQ.get("sig")), "§N mtimeMs 变了 → 票作废（同尺寸换内容也拦）");
	let lWeakSign = "没抛";
	try {
		outpaintSourceSign(lAbsPng, { size: 1 });
	} catch (error) {
		lWeakSign = String(error?.message ?? error);
	}
	has(lWeakSign, "能力票必须绑字节数与修改时间", "§N 缺 mtimeMs 时不许静默铸一张只签路径的弱票：throw，不降级");
	eq(lQ.get("sessionId"), "s-1", "§L 合法 sessionId 挂在 URL 上（放开插件自己那份会话资产根）");
	eq(lQ.get("cwd"), lTmp, "§L cwd 挂在 URL 上（浏览器发 <img> 时只有 query）");
	ok(!outpaintSourceUrl({ image: lPng, sessionId: "a/b" }).includes("sessionId="), "§L 非法 sessionId 不进 URL（validSessionId 那道闸，防路径片段混进根）");
	/* 安全钉（契约之外的收紧，必须写进回执）：请求方自己填的 cwd 不能当根。 */
	ok(!outpaintSourceRoots({ cwd: lTmp, signed: false }).includes(resolvePath(lTmp)), "§L 签名不对时 query 里的 cwd 不算根：否则任何本地页面用一个 <img> 就能读本机任意图片");
	ok(outpaintSourceRoots({ cwd: lTmp, signed: true }).includes(resolvePath(lTmp)), "§L 只有插件签过名的 URL 才承认会话工作区这个根");
	const lBare = outpaintSourceRoots({});
	ok(lBare.includes(OUTPAINT_ATTACHMENTS_ROOT), "§L 什么都没给时至少还有宿主附件目录（托盘附件常在那儿）");
	/* t45（T42-N2）：旧版这里钉的是「什么都没给 → 顺带允许进程 cwd」，复审实测那样能 200 读到
	   插件被拉起时所在目录下的 png。那条兜底已删：插件进程所在目录不是对用户承诺的工作区。
	   下面三条是成对的反证（旧实现上第一条会放行、第三条文案也对不上）。 */
	ok(!lBare.includes(resolvePath(process.cwd())), "§M 兜底根里没有进程 cwd：无 sig、无 cwd、无 sessionId 时不再把插件自己的进程工作目录当可读根");
	eq(outpaintSourceGuard({ image: joinPath(process.cwd(), "index.png") }).errorCode, 400, "§M 对照：真实落在进程 cwd 下的路径，未签名又不带 sessionId → 400（旧实现在这条上是放行）");
	has(outpaintSourceGuard({ image: joinPath(process.cwd(), "index.png") }).error, "宿主附件目录", "§M 拒绝文案念出真正允许的根（附件目录 / 插件资产根），不承诺进程 cwd");
	ok(!outpaintSourceGuard({ image: joinPath(process.cwd(), "index.png") }).error.includes("进程工作目录"), "§M 文案不再声称进程工作目录是允许根（上面那条 400 就是它的反证）");
	ok(!lBare.includes(lTmp), "§L 什么都没给时临时目录不在根内（下面那条未签名拒绝就是靠这条）");
	const lSess = outpaintSourceRoots({ sessionId: "s-1" });
	ok(lSess.includes(joinPath(TMP_ROOT, "s-1")) && lSess.includes(joinPath(SESSIONS_ROOT, "s-1")) && lSess.includes(joinPath(PREVIEW_ROOT, "s-1")), "§L 合法 sessionId 放开插件自己的 tmp/sessions/preview 三份根（客户端生成的画板图落在那儿）");
	eq(outpaintSourceGuard({}).errorCode, 400, "§L image 空 → 400");
	has(outpaintSourceGuard({}).error, "image 不能为空", "§L 空 image 的中文文案点名 image");
	eq(outpaintSourceGuard({ image: "rel.png", roots: [lTmp] }).errorCode, 400, "§L 相对路径 → 400");
	has(outpaintSourceGuard({ image: "rel.png", roots: [lTmp] }).error, "必须是绝对路径", "§L 相对路径的文案点名绝对路径要求");
	writeFileSync(joinPath(lTmp, "笔记.txt"), "x");
	const lTxt = outpaintSourceGuard({ image: joinPath(lTmp, "笔记.txt"), roots: [lTmp] });
	eq(lTxt.errorCode, 400, "§L 非图片扩展名 → 400");
	has(lTxt.error, ".jpg/.jpeg/.png/.webp/.gif", "§L 扩展名拒绝把允许清单念出来");
	const lOut = outpaintSourceGuard({ image: joinPath(process.cwd(), "index.png"), roots: [lTmp] });
	eq(lOut.errorCode, 400, "§L 根外的图 → 400（越界先拒，连文件在不在都不问）");
	has(lOut.error, "原图不在允许的范围里", "§L 越界文案点名「范围」");
	has(lOut.error, "插件不承认请求方自己填的 cwd", "§L 未签名越界的文案直接说明那条安全规则");
	const lGone = outpaintSourceGuard({ image: joinPath(lTmp, "没有这张.png"), roots: [lTmp] });
	eq(lGone.errorCode, 404, "§L 根内但不在盘上 → 404（与越界的 400 分开，卡片才分得清「挪图」还是「路径写错」）");
	has(lGone.error, "原图不在盘上", "§L 404 文案说清不替用户复制改名");
	mkdirSync(joinPath(lTmp, "假目录.png"));
	const lDir = outpaintSourceGuard({ image: joinPath(lTmp, "假目录.png"), roots: [lTmp] });
	eqJson([lDir.errorCode, lDir.error.includes("不是普通文件")], [400, true], "§L 目录（哪怕名字像图片）→ 400，绝不当文件发出去");
	const lBig = joinPath(lTmp, "超大.png");
	writeFileSync(lBig, Buffer.alloc(1));
	truncateSync(lBig, OUTPAINT_SOURCE_MAX_BYTES + 1);
	const lBigG = outpaintSourceGuard({ image: lBig, roots: [lTmp] });
	eq(lBigG.errorCode, 400, "§L 超过 32 MiB → 400（不为了预览把整张大图灌进浏览器）");
	has(lBigG.error, "超过预览取图上限", "§L 超限文案点名上限");
	has(lBigG.error, "跑图时插件仍然按原图路径读", "§L 超限文案说明跑图不受影响（只是这张表看不清）");
	const lOk = outpaintSourceGuard({ image: lPng, roots: [lTmp], sig: outpaintSourceSign(lAbsPng, statSync(lPng)) });
	eq(lOk.error, null, "§L 根内 + 白名单扩展名 + 普通文件 + 没超限 → 放行");
	eqJson([lOk.abs, lOk.mime, lOk.signed], [lAbsPng, "image/png", true], "§L 放行时交出 abs / mime / signed（handler 直接喂 streamFileResponse，不再自己判）");
	ok(lOk.size > 0, "§L 放行时带 size（卡片可以先估体积）");
	const lUnsigned = outpaintSourceGuard({ image: lPng, roots: [lTmp] });
	eqJson([lUnsigned.error, lUnsigned.signed], [null, false], "§L 根内的图没签名也放行：签名只决定 query 里的 cwd 算不算根，不给根内文件另加一道签名闸");
	/* Windows 8.3 短名（TMP 常是 ADMINI~1）不能把根内的图误判成越界 —— 闸门两边都比规范化路径。 */
	const lShort = /^.{0,6}~\d/.test(lTmp) ? lTmp : lTmp;
	eq(outpaintSourceGuard({ image: joinPath(lShort, "原图预览.png"), roots: [lTmp] }).error, null, "§L 同一条路径反复判都放行（规范化覆盖 8.3 短名/junction/大小写这类误判）");
	/* t49（T46-N2）铸这一侧的资格检查：读不出来的图**不铸 URL**（不抛、不 500）。
	   旧版只判 isAbsolute 就签名，桌面/缺失/超限/BMP 都会铸出一条注定 400 的 URL ——
	   卡片只看「url 非空」就把占位换成 <img>，用户看到的就是破图。 */
	eq(outpaintSourceUrl({ image: joinPath(lTmp, "没有这张.png"), cwd: lTmp }), null, "§N 不在盘上的图不铸 URL（卡片落「原图」占位，不是一张碎图）");
	eq(outpaintSourceUrl({ image: joinPath(lTmp, "笔记.txt"), cwd: lTmp }), null, "§N 白名单外扩展名不铸 URL");
	eq(outpaintSourceUrl({ image: lBig, cwd: lTmp }), null, "§N 超过 32 MiB 的图不铸 URL（跑图仍按原路径读，只有这张预览表不挂图）");
	eq(outpaintSourceUrl({ image: joinPath(lTmp, "假目录.png"), cwd: lTmp }), null, "§N 目录不铸 URL");
	/* 结构性不变量（队长约束②「签得出 ⇒ 一定取得到」的正面形状）：铸出来的 URL 喂回 guard 必须放行。
	   两条用例都故意选**不在任何默认根里**的路径（os.tmpdir() 与进程 cwd 都不是根，t45 起）——
	   也就是 t46 实测的桌面形状：以前这种图铸得出 URL、读回来 400，卡片就是一张破图。
	   第二条用**仓库内测试夹具** tests/fixtures/hourglass-root-sample.png（0.9.1 t24：套件自带样本）。
	   它的形状跟「桌面上的一张原图」等价，而且不变量逐条显式钉住：盘上读得到、扩展名在白名单、体积在
	   取图上限之内、不在插件的 tmp/sessions/preview 三根之内。为什么不取仓库根那张 UI 图：它是主仓
	   .gitignore:38 忽略的工作区产物 ⇒ 干净检出 / 公开镜像 / CI / npm 解包里根本没有，t11 §5.2 在镜像里
	   实测这条恒红 4 项（主仓那声 832/0 是「开发工作树口径」，不是干净安装口径）。路径从套件自身位置
	   解析（import.meta.dirname），不取 process.cwd() —— 镜像与 CI 的 cwd 未必是仓库根。 */
	const lRepoShot = resolvePath(import.meta.dirname, "fixtures", "hourglass-root-sample.png");
	const lShotStat = existsSync(lRepoShot) ? statSync(lRepoShot) : null;
	const lShotInPluginRoot = [TMP_ROOT, SESSIONS_ROOT, PREVIEW_ROOT].some(
		(root) => resolvePath(lRepoShot).replaceAll("\\", "/").startsWith(`${resolvePath(root).replaceAll("\\", "/")}/`),
	);
	ok(
		lShotStat !== null && lShotStat.size > 0 && lShotStat.size < OUTPAINT_SOURCE_MAX_BYTES && lShotInPluginRoot === false,
		`§N 前置：套件自带的样本夹具得是「盘上读得到的根外真图」（实得 size=${lShotStat === null ? "文件不存在" : lShotStat.size}，上限 ${OUTPAINT_SOURCE_MAX_BYTES}，落在插件三根之内=${lShotInPluginRoot}）；别换成假字节，也别换成插件根内的文件（那就不是 t46 那个桌面形状了）`,
	);
	for (const [lCase, lFile] of [["临时目录里的图（不在任何默认根内）", joinPath(lTmp, "原图预览.png")], ["仓库内夹具那张真图（桌面形状，同样不在根内）", lRepoShot]]) {
		const lMinted = outpaintSourceUrl({ image: lFile });
		ok(typeof lMinted === "string", `§N ${lCase}：能读的图就一定铸得出 URL`);
		const lMintQ = new URL(lMinted, "http://127.0.0.1/").searchParams;
		const lBack = outpaintSourceGuard({ image: lMintQ.get("image"), sig: lMintQ.get("sig") });
		eq(lBack.error, null, `§N ${lCase}：同一条 URL 喂回 guard 必须放行（旧版这条会 400 —— 就是 t46 实测的破图）`);
		eq(lBack.signed, true, `§N ${lCase}：放行是靠能力票，不是靠根（这条路径本来不在任何根里）`);
	}
} finally {
	rmSync(lTmp, { recursive: true, force: true });
}

/* L4 载荷只增不减：workflowDefaulted / source.url 是加进去的，旧字段一个没动 */
const lPayload = outpaintBoardPayload({
	graph: REAL,
	entryName: "Qwen+2.1+无痕扩图",
	source: { name: "C:/pics/cat.png", width: 1000, height: 800 },
	raw: { mode: "ratio", ratio: "16:9", mp: 2 },
	workflowDefaulted: true,
	sourceUrl: "/comfyui/outpaint/source?image=C%3A%5Cpics%5Ccat.png&sig=abc123",
});
eq(lPayload.workflowDefaulted, true, "§L 载荷回填 workflowDefaulted（卡片/模型据此知道这次是缺省挑的条目）");
eq(lPayload.source.url, "/comfyui/outpaint/source?image=C%3A%5Cpics%5Ccat.png&sig=abc123", "§L 载荷的 source.url 原样带出那条取图 URL（URL 知识只住在路由里，载荷只放结果）");
eqJson([lPayload.source.name, lPayload.source.width, lPayload.source.height], ["C:/pics/cat.png", 1000, 800], "§L source 原有三键语义没动（只多了 url）");
eq(lPayload.workflow, "Qwen+2.1+无痕扩图", "§L 条目名回填仍在（缺省与显式两条路都回）");
kLossless(lPayload, "§L 加了两个键的 board 载荷仍然无损 JSON（url/defaulted 不许是 undefined）");
const lPayloadBare = outpaintBoardPayload({ graph: REAL, entryName: "x", source: kProbeSource, raw: kProbeRaw });
eqJson([lPayloadBare.workflowDefaulted, lPayloadBare.source.url], [false, null], "§L 不传这两个键时缺省 false / null（卡片按 null 留「原图」占位，不会白屏）");
kLossless(lPayloadBare, "§L 缺省形态同样无损");
const lPrev2 = outpaintPreviewPayload({ graph: REAL, entryName: "x", source: kProbeSource, raw: kProbeRaw, effectiveCount: 2, workflowDefaulted: true, sourceUrl: "/comfyui/outpaint/source?image=x&sig=y" });
eqJson([lPrev2.preview, lPrev2.workflowDefaulted, lPrev2.source.url, lPrev2.effectiveCount], [true, true, "/comfyui/outpaint/source?image=x&sig=y", 2], "§L preview 载荷把同两个键转出去（工具路与卡片路一份口径，不各拼一份）");
ok(!("runId" in lPrev2) && !("files" in lPrev2), "§L 预览载荷仍然没有 runId/files（加键不等于变成一次提交）");
kLossless(lPrev2, "§L preview 载荷无损");

/* L5 index.js 那条工具：形状、早退、缺省挑法、描述（宿主契约 + 模型看得见的文案） */
eq((kBlock.match(/outpaintFlag/g) ?? []).length >= 4, true, "§L 工具块里开关归一至少出现四处（参数守卫、execute、预览 helper 的三个开关）");
has(kBlock, "const previewFlag = outpaintFlag(args.preview, \"preview\");", "§L execute 第一件事就是归一（早退与跑图共用同一个结果，不会两条路判得不一样）");
has(kBlock, "flagNotes.length > 0", "§L 不认识的写法会攒成 note");
has(kBlock, "result.notes = [", "§L 那些 note 合并进生成回执（模型下次能看见自己写错了什么）");
has(kBlock, "workflowDefaulted: defaulted,", "§L 预览返回值与载荷都回填 defaulted（两处都用同一个变量，不会漂）");
has(kBlock, "sourceUrl: outpaintSourceUrl(", "§L 预览载荷的 source.url 由路由那份拼（0.9.0 t5 起两条路都带 sessionId：工具路取 sessionIdOf(exec)，卡片路由取 body.sessionId；两者都再带上会话 cwd）");
has(kBlock, "按 ★ 缺省挑的", "§L 预览回执的头一行也标出这是缺省挑的条目");
has(kBlock, "NOT the string", "§L 描述明写不要传字符串 \"True\"（用户验收⑦ 的第一现场）");
has(kBlock, "`workflow` is OPTIONAL here", "§L 描述明写 workflow 可以省略");
has(kBlock, "Typical call for a vague sizing request", "§L 描述给了一条「模糊尺寸」的示例调用（不写 workflow、也不向用户提问）");
has(kBlock, "尾巴往下延长一点", "§L 示例里的提示词是含糊说法（示范的就是这种请求要 preview + 预填）");
// 0.9.2 t2（待办①）：示例调用从「只带 preview: true，等用户填」换成「同一枪带 preview: true + 一档猜测」。
// 旧 needle `preview: true})` 当场红 —— 那不是放宽，是判点换了：示例现在要同时证明布尔写法与「预填」。
has(kBlock, "preview: true, ratios: { bottom: 0.4 }})", "§L 示例调用把 preview 写成布尔，并且同一枪就把猜测几何（ratios.bottom 0.4）预填进参数里");
ok(!kBlock.includes("preview: true})"), "§L 旧示例（只给 preview、表里全空等用户填）不得残留");
has(kBlock, "workflowDefaulted: true", "§L 描述告诉模型载荷会回填这两键");
has(kBlock, "source.url", "§L 描述要求把 source.url 渲染成原图预览（不许嘴上说展示了图）");
has(kBlock, "...WORKFLOW_PARAM", "§L workflow 参数仍是共享常量的展开（追加段只加描述，不改共享口径）");

/* L6 路由那三条注册与取图响应的形状（源码级钉，起 HTTP 的份归真机卡）
 * ── t12/F-1（t5 复审 medium，2026-12-09）：本段那些「源码子串钉」一度被【注释里逐字引用的同一段代码】
 * 自满足。t5 的实测形态：把盘上 lib/routes/outpaint.js:752 的真代码改成 `sourceUrl: null,` 后，本套仍
 * 881/0 全绿 —— 因为 :754 的注释里逐字写着 `sourceUrl: outpaintSourceUrl({ image: sourceAbs, sessionId:`、
 * :757 又写了 `sourceUrl: outpaintSourceUrl(...)`，本段那两条钉照旧命中（只有
 * tests/verify-0.9.3-server.mjs 红 9 条）。与 0.9.3 t9/t10 那轮的「注释法假绿」同形。
 * 修法（只改测试，产品码一字不动）：源码形状钉一律只喂**代码区**文本 lRTCode —— 注释内容先剥掉再匹配；
 * 注释内容不参与匹配 ⇒ 注释再怎么写代码都不满足钉。下面的自检①..⑤钉的是【这个口径本身】还有效，
 * 不是只钉一次结果。反过来说：剥注释后剩下的就是可执行文本，语义与「代码里真的这么写」等价。
 * 盘上物理负控配方（本卡实测数字；复验时照做，跑完逐字节还原）：
 *   0) 省事的开关：`node tmp/t12_nc.mjs on` / `off`（gitignore 里的一次性脚本：on 自动留原始字节备份并施加变异，
 *      off 从备份逐字节写回并打印前后 sha256-16）
 *   1) 手工路径：先把 lib/routes/outpaint.js 的原始字节存一份（记 sha256-16 = AD43557F4CB59FF6）
 *   2) 把 board 载荷那一行的 `sourceUrl: outpaintSourceUrl({ image: sourceAbs, … })` 改成 `sourceUrl: null,`
 *   3) node tests/verify-outpaint-params.mjs ⇒ 本卡实测 **890 项里红 5 条 / exit 1**，全部落在本段：两条 F-1 针
 *      （`sourceUrl: outpaintSourceUrl(` 的调用点、`…({ image: sourceAbs, sessionId:` 交的是 resolve 过的绝对路径）
 *      + 自检②的两条计数钉（期望 1 实得 0）+ 自检④a 的前提钉。改前这条 mutation 下本套曾 881/0 全绿（t5 的 medium）。
 *      同时 node tests/verify-0.9.3-server.mjs ⇒ 红 9 条（那条走真 HTTP，本来就能咬；与 t5 的 NEG-A 同数）
 *   4) 还原后 sha256-16 必须回到 AD43557F4CB59FF6。别把「git diff 为空」当判据：0.9.3 整轮未 commit，该文件对
 *      HEAD 的 diff 本来就非空 —— 要核的是 diff 与改前那份一字不差（本卡比的是改前/改后两份 diff 的字节数与
 *      `git hash-object`，外加 sha256 逐位相同）。
 * 注意：本文件里 §M 的 `has(lRT, "t45（T42-N2）")`（按 §M 那段「取图允许根」的说明钉，不写裸行号——本文件
 * 行数会随每轮增删漂移）是**注释钉** —— 它钉的是「源码注释里写明了
 * 为什么删掉那条兜底根」，语义就是 prose，所以它故意还看原文 lRT；自检⑤把这两种口径的区分也钉住。
 * 负向钉（ok(!...test(lRT)) 那几条）也保持看原文：它们的语义是「这段文本里（含注释）都不该出现那个写法」，
 * 且实测 raw 与代码区计数同为 0，改喂 lRTCode 只会放宽 prose 那一半，没有收益，故不动。 */
const lRT = readFileSync(new URL("../lib/routes/outpaint.js", import.meta.url), "utf8");
/* stripJsComments：迷你词法扫描（不是正则一把梭）—— 字符串/模板/正则字面量里的 // 与 /* 不是注释，
   必须原样保留；模板里的 ${…} 插值按代码处理（里面的字符串同样受保护）。幂等：再剥一次不变。 */
function stripJsComments(src) {
	const out = [];
	const n = src.length;
	const regexAllowedAfter = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "~", "^", "<", ">", "\n"]);
	let i = 0;
	let prev = "";
	while (i < n) {
		const c = src[i];
		const d = src[i + 1];
		if (c === "/" && d === "/") {
			while (i < n && src[i] !== "\n") i++;
			continue;
		}
		if (c === "/" && d === "*") {
			i += 2;
			while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
			i += 2;
			out.push(" ");
			continue;
		}
		if (c === '"' || c === "'") {
			out.push(c);
			i++;
			while (i < n) {
				if (src[i] === "\\") {
					out.push(src[i], src[i + 1] ?? "");
					i += 2;
					continue;
				}
				out.push(src[i]);
				if (src[i] === c) {
					i++;
					break;
				}
				if (src[i] === "\n") break;
				i++;
			}
			prev = c;
			continue;
		}
		if (c === "`") {
			out.push("`");
			i++;
			while (i < n) {
				if (src[i] === "\\") {
					out.push(src[i], src[i + 1] ?? "");
					i += 2;
					continue;
				}
				if (src[i] === "$" && src[i + 1] === "{") {
					out.push("${");
					i += 2;
					let inner = 0;
					while (i < n) {
						const ch = src[i];
						if (ch === '"' || ch === "'") {
							out.push(ch);
							i++;
							while (i < n) {
								if (src[i] === "\\") {
									out.push(src[i], src[i + 1] ?? "");
									i += 2;
									continue;
								}
								out.push(src[i]);
								if (src[i] === ch) {
									i++;
									break;
								}
								if (src[i] === "\n") break;
								i++;
							}
							continue;
						}
						if (ch === "{") {
							inner++;
							out.push(ch);
							i++;
							continue;
						}
						if (ch === "}") {
							out.push("}");
							i++;
							if (inner === 0) break;
							inner--;
							continue;
						}
						out.push(ch);
						i++;
					}
					continue;
				}
				out.push(src[i]);
				if (src[i] === "`") {
					i++;
					break;
				}
				i++;
			}
			prev = "`";
			continue;
		}
		if (c === "/" && (regexAllowedAfter.has(prev) || /\b(return|typeof|case|in|of|new|delete|void|instanceof|do|else|yield|await)$/.test(out.join("").slice(-14)))) {
			out.push("/");
			i++;
			let cls = false;
			while (i < n) {
				if (src[i] === "\\") {
					out.push(src[i], src[i + 1] ?? "");
					i += 2;
					continue;
				}
				if (src[i] === "[") cls = true;
				if (src[i] === "]") cls = false;
				if (src[i] === "/" && !cls) {
					out.push("/");
					i++;
					while (i < n && /[a-z]/.test(src[i])) {
						out.push(src[i]);
						i++;
					}
					break;
				}
				if (src[i] === "\n") break;
				out.push(src[i]);
				i++;
			}
			prev = "/";
			continue;
		}
		out.push(c);
		if (!/\s/.test(c)) prev = c;
		i++;
	}
	return out.join("");
}
/* 代码区文本：§L6/§M/§N 的源码形状钉一律喂它（注释已剥掉）。原文 lRT 只留给 prose 钉与负向钉。 */
const lRTCode = stripJsComments(lRT);
const countIn = (text, needle) => text.split(needle).length - 1;
eq((lRTCode.match(/webServer\.register\(/g) ?? []).length, 3, "§L 扩图路由现在注册三条：board / run / source（多出来的这条就是原图取图，卡片不用改 fetch 也能挂 <img>）");
eq((lRTCode.match(/kind: "exact"/g) ?? []).length, 3, "§L 三条都是精确路由（不给通配留口子）");
has(lRTCode, "path: OUTPAINT_SOURCE_ROUTE_PATH", "§L 第三条注册的就是取图路由");
eq((lRTCode.match(/streamFileResponse\(res,/g) ?? []).length, 1, "§L 响应体只走 lib/http.js 那条 streamFileResponse（全仓唯一允许把盘上文件变成响应体的地方，verify-stream-safety 钉的就是它）");
ok(!lRT.includes("createReadStream"), "§L 路由里绝不自己 createReadStream（绕过那条闸就等于绕过它的错误处理）");
has(lRTCode, "\"cache-control\": \"private, max-age=60\"", "§L 取图响应带 private, max-age=60（本地原图不进共享缓存，也不必每次刷新重读盘）");
has(lRTCode, "\"x-content-type-options\": \"nosniff\"", "§L 取图响应带 nosniff");
has(lRTCode, "resolveOutpaintEntry(wfStore, wanted)", "§L board 用那颗共享解析（缺省 ★）");
has(lRTCode, "resolveOutpaintEntry(wfStore, body.workflow)", "§L run 也用同一颗（卡片以前省略 workflow 会拿到 404「工作流「undefined」…」）");
has(lRTCode, "workflowDefaulted: picked.defaulted", "§L board 载荷回填 defaulted");
has(lRTCode, "workflowDefaulted: pickedRun.defaulted", "§L run 回执回填 defaulted");
has(lRTCode, "sourceUrl: outpaintSourceUrl(", "§L board 载荷带 source.url（t12/F-1：这条现在只看代码区 —— 注释里再逐字写一遍不算命中）");
	/* 0.9.2 ④（服务端半边）：board 里量尺寸那一步早就 resolve 过（:558 起），铸取票那一步却把【原始输入串】
	   直接交给 outpaintSourceUrl —— 两套口径 ⇒ 相对名一律铸出 null：board 回了尺寸、卡片却没图（真机④）。
	   现在把 resolve 的结果提成 sourceAbs，量尺寸与铸票吃同一个绝对路径；原始输入名仍留在 source.name 里给用户看。 */
	has(lRTCode, "const sourceAbs = imagePath === \"\" ? \"\" : resolve(boardCwd, imagePath);", "0.9.2 ④ + 0.9.3 ①：board 把原图名先 resolve 成绝对路径（与量尺寸同一颗）再拿去铸取票 URL；0.9.3 起落点是【会话工作区 boardCwd】= board query 的 cwd，不再是插件进程 cwd —— 真机上卡片带的是自己那个工作区里的相对名，落在进程 cwd 上就量不到、也铸不出票");
	has(lRTCode, "sourceUrl: outpaintSourceUrl({ image: sourceAbs, sessionId:", "0.9.2 ④) 铸票交的就是 resolve 过的那一个，不是用户输入的原始串（t12/F-1：t5 实测把 routes:752 改成 sourceUrl: null 后本套曾照旧 881/0 全绿 —— 因为 routes:754 那段注释里逐字引用了同一个字面量；现在注释先剥掉，那种 mutation 必须红在本条）");
	ok(!/sourceUrl: outpaintSourceUrl\(\{ image: imagePath[,}]/.test(lRT), "0.9.2 ④) 不得退回「原始 imagePath 直接铸票」的老写法（那正是相对名永远 null 的成因）");
	has(lRTCode, `".bmp", "image/bmp"`, "0.9.2 ④) 位图白名单里补了 BMP（Chromium 原生渲染 image/bmp；0.9.1 挡掉它等于自己再造一条 source.url=null）");
has(lRTCode, "picked.note", "§L 缺省挑法的中文 note 进载荷 notes");
has(lRTCode, "canonDirPath", "§L 越界判断比的是规范化路径（8.3 短名 / junction / 大小写都不该把根内的图误判成根外）");
has(lRTCode, "detectOutpaintKit(preGraph)", "§L run 预检用 detectOutpaintKit（t12/F-1：本针在 0.9.3 一度被注释自满足 —— 这条 needle 在 routes 的注释里也逐字出现过一次）");
has(lRTCode, "detectOutpaintKit,", "§L 关键修复：detectOutpaintKit 在 import 清单里（旧代码没 import 它 → 预检抛 ReferenceError → POST /comfyui/outpaint/run 一律 500「扩图参数换算失败：detectOutpaintKit is not defined」，卡片的扩图按钮从来没通过）");
ok(!/=\s*String\(body\.workflow\)\.trim\(\)/.test(lRT), "§L 不再有 `workflowName = String(body.workflow).trim()`（省略时会把「undefined」当条目名去查，404 文案里就带着那个字面量）；注释里提到旧写法是允许的，所以这里只校赋值形态");
has(lRTCode, "const workflowName = pickedRun.name;", "§L run 用的条目名是解析出来的那个（label 与回执都跟着它，不会一个缺省一个「undefined」）");

/* ── t12/F-1 自检（t5 复审 medium，2026-12-09）：钉的是「只看代码区」这个口径本身还有效 ──
   背景：t5 把 lib/routes/outpaint.js:752 的真代码 `sourceUrl: outpaintSourceUrl({ image: sourceAbs,
   sessionId: … })` 改成 `sourceUrl: null,` 后，本套曾 881/0 全绿 —— 注释（routes:754 逐字引用 +
   routes:757 的 `sourceUrl: outpaintSourceUrl(...)`）把 :1343/:1348 两条钉自满足了，只有
   tests/verify-0.9.3-server.mjs 红 9 条。修法是把源码形状钉改喂 lRTCode（注释已剥）。下面五条把
   这条防线钉成可回归的东西：① 剥注释不是空操作；② 那三 needle 在代码区恰好一次；③ 合成一段
   「只有注释里逐字引用」的文本，源码钉必须不认；④ 内存内负控：把代码区那一行改成 null ⇒ 两条
   F-1 针同时不成立（不碰盘上的产品文件，也不依赖任何测试顺序）；⑤ 代码区钉 vs 注释钉两种口径
   的区分本身有钉，防止哪天把两套混回一个口径。 */
ok(lRTCode.length < lRT.length && lRTCode.length * 2 > lRT.length, `§L6 自检①：剥注释确实剥掉了东西、又没把代码吃掉（原文 ${lRT.length} → 代码区 ${lRTCode.length} 字符）—— 否则「只看代码区」是空操作，将来退回原文也没人报警`);
ok(stripJsComments(lRTCode) === lRTCode, "§L6 自检①b：剥注释是幂等的（词法扫描没把字符串/模板/正则里的 // 误当注释，否则二次剥会改变文本）");
eq(countIn(lRTCode, "sourceUrl: outpaintSourceUrl({ image: sourceAbs, sessionId:"), 1, "§L6 自检②（t12/F-1）：铸票那一行在代码区恰好一次（注释里的逐字引用不再计数；多于一次说明有人把代码抄成第二处，钉就会失去指向）");
eq(countIn(lRTCode, "sourceUrl: outpaintSourceUrl("), 1, "§L6 自检②（t12/F-1）：board 路由里 outpaintSourceUrl( 的调用点在代码区恰好一次（原文里它是 3 次：一次代码 + 两次注释）");
eq(countIn(lRTCode, "detectOutpaintKit(preGraph)"), 1, "§L6 自检②（t12/F-1）：run 预检那次 detectOutpaintKit(preGraph) 在代码区恰好一次（原文 2 次里另一次是注释）");
ok(!stripJsComments("/* 注释里逐字引用一下：sourceUrl: outpaintSourceUrl({ image: sourceAbs, sessionId: —— 这种引用不得再满足源码钉 */").includes("sourceUrl: outpaintSourceUrl("), "§L6 自检③（t12/F-1）：只在注释里逐字写出那段代码，源码钉不认（这正是 t5 实测到的假绿形态）");
const lRTMutNeedle = "sourceUrl: outpaintSourceUrl({ image: sourceAbs, sessionId:";
const lRTMutated = lRTCode.replace(lRTMutNeedle, "sourceUrl: null,");
ok(lRTCode.includes(lRTMutNeedle) && lRTMutated !== lRTCode, "§L6 自检④a（t12/F-1）：内存内负控的前提成立 —— 代码区里那一行还在、replace 真的改掉了一处（前提没了这条负控就是空转，必须当场红）");
ok(!lRTMutated.includes("sourceUrl: outpaintSourceUrl(") && !lRTMutated.includes(lRTMutNeedle), "§L6 自检④b（t12/F-1）：把代码区那一行改成 sourceUrl: null ⇒ 两条 F-1 针同时不成立（盘上物理负控配方见本段上面的注释）");
ok(lRT.includes("t45（T42-N2）") && !lRTCode.includes("t45（T42-N2）"), "§L6 自检⑤：§M 那条 t45（T42-N2） 只存在于注释里，所以它只能看原文 —— 这条钉住「代码区钉 / 注释钉」两种口径的区分，不许哪天统一成一个口径");

/* ══ §M（t45，来自 t42 复审的两条 low）：flag 词表三处必须同源 + 取图路由的读盘面/响应头 ══
 * N1 的翻车形状：lib/outpaint.js 的归一词表（true/1/yes/on）、index.js 的 oneOf enum（只有八个大小写
 * 拼写）、模型看到的描述（写着 yes/on）—— 三份各写各的，结果描述承诺的词被宿主挡在门外，用户看到一句
 * INVALID_ARGS。现在只有一份源（OUTPAINT_FLAG_TRUE_WORDS/FALSE_WORDS）：enum 由 flagSpellings 派生，
 * 描述里那两段枚举由 OUTPAINT_FLAG_WORDS_HINT 拼。所以这里不钉「文案里有某个词」，而是把三处枚举
 * **反解出来做集合对账**：任何一处偷改词表都必红。
 * N2：取图路由原先有一条兜底根 = 插件自己的进程工作目录（复审实测：无 sig、无 cwd、无 sessionId 也能
 * 200 读到那底下的 png）。那条已删；顺带补 cross-origin-resource-policy: same-origin（nosniff 只管类型
 * 嗅探，挡不住别的端口的页面 cross-origin 嵌 <img> 借这条路由读本地原图）。 */

/* M1 flag 三处同源：描述里的两段枚举 == 内核词表 == 宿主放行的 enum（反解，不是逐字钉文案） */
const mSpellMatch = OUTPAINT_FLAG_WORDS_HINT.match(/表外的拼写一律不收）：(.+?)。内核归一时才大小写不敏感：/);
ok(mSpellMatch !== null, "§M 模型可见那句提示里的拼写枚举能反解（钉集合才有意义，逐字钉文案只会把措辞钉死）");
eqJson(mSpellMatch[1].split(" / "), [...OUTPAINT_FLAG_STRING_WORDS], "§M 描述列举的拼写集合 == 宿主 oneOf 放行的 enum：模型照描述写就一定过得了宿主（t42 N1 的核心）");
const mNormMatch = OUTPAINT_FLAG_WORDS_HINT.match(/真值词 (.+?)、假值词 (.+?)，/);
ok(mNormMatch !== null, "§M 那句提示里的真/假值词枚举能反解");
eqJson(mNormMatch[1].split("/"), [...OUTPAINT_FLAG_TRUE_WORDS], "§M 描述列举的真值词 == 内核归一用的真值词表（描述不许再多承诺一个词）");
eqJson(mNormMatch[2].split("/"), [...OUTPAINT_FLAG_FALSE_WORDS], "§M 描述列举的假值词 == 内核归一用的假值词表");
for (const word of mNormMatch[1].split("/")) {
	eq(outpaintFlag(word, "preview").value, true, `§M 描述说「${word}」记真，内核真的记真（三处对账收口在语义，不只是字面一致）`);
}
for (const word of mNormMatch[2].split("/")) {
	eq(outpaintFlag(word, "preview").value, false, `§M 描述说「${word}」记假，内核真的记假`);
}
has(kBlock, "${OUTPAINT_FLAG_WORDS_HINT}", "§M preview 描述里那段清单是插值来的（词表只住在 lib/outpaint.js，改一处三处跟着变）");
has(kIdx, "OUTPAINT_FLAG_WORDS_HINT,", "§M index.js 真的 import 了那份文案常量（不 import 就插不进描述）");
ok(!kBlock.includes("字符串只有"), "§M 旧的自相矛盾句「字符串只有 true/1/yes/on」已删（它承诺的词 enum 不收，模型照描述写就死在宿主）");
eq((kBlock.match(/enum: OUTPAINT_FLAG_STRING_WORDS/g) ?? []).length, 6, "§M preview/translated/strict 三个开关 + 0.9.1 t2 的 debug + 0.9.6 需求② 局部重绘的 preview/strict 共用同一份 enum 常量（不各写一份拼写清单）");
ok(!/enum: \[[^\]]*"[Tt]rue"/.test(kBlock), "§M 工具块里没有内联的拼写清单（那就是第四份词表，漂移的起点）");
eq((kIdx.match(/写法与 preview 那个开关完全相同/g) ?? []).length, 3, "§M translated/strict/debug 三处都指回 preview 那一份说明，不再各列一份词表（恰好三处）");
has(kIdx, "keepKit: { type: \"boolean\"", "§M keepKit 仍是纯布尔：它缺省 true，若也走归一，缺席会被归成 false = 静默改掉守恒语义");
/* T46-N1（t49）：「宿主只收精确拼写」与「内核归一时大小写不敏感」是两层，必须分开讲、顺序不能倒。
   上一版一句话把两层揉成「大小写不敏感归一」，模型据此写 yEs —— 那条死在宿主验参那一步；
   而内核其实认得它：文案比实现更乐观，是最难查的一类矛盾。这里钉的是「分两层 + 顺序 + 反证」。 */
ok(!OUTPAINT_FLAG_WORDS_HINT.includes("大小写不敏感归一"), "§M 旧的融合措辞「大小写不敏感归一」必须消失（与新规并存也算失败：两层又混回去了）");
ok(OUTPAINT_FLAG_WORDS_HINT.indexOf("精确拼写") < OUTPAINT_FLAG_WORDS_HINT.indexOf("大小写不敏感"), "§M 顺序钉：先讲宿主收的精确拼写，再讲内核归一才大小写不敏感（反过来读就成了「大小写随便写」）");
ok(!OUTPAINT_FLAG_STRING_WORDS.includes("yEs"), "§M 反证一半：yEs 不在 enum 里 —— 照旧文案写它，宿主那一步就 INVALID_ARGS");
eq(outpaintFlag("yEs", "preview").value, true, "§M 反证另一半：内核真的认 yEs（大小写不敏感归一）—— 正因为认，文案才必须把两层分开讲");
ok(!kIdx.includes("大小写不敏感归一"), "§M index.js 的工具描述里不再出现那句融合措辞");
eq((kIdx.match(/拼写本身大小写敏感/g) ?? []).length, 3, "§M translated/strict/debug 三处都补上了「拼写本身大小写敏感」这一层（恰好三处，不多不少）");

/* M2 卡片 query 那条路吃同一份词表（放宽的是拼写，不认的词仍然当场 400） */
has(lRTCode, "OUTPAINT_FLAG_TRUE_WORDS.includes(word)", "§M query 的布尔解析用的是内核那张真值词表（旧版路由自己写了一份 Set，三条入口各一份就是 N1 的根）");
has(lRTCode, "OUTPAINT_FLAG_FALSE_WORDS.includes(word)", "§M 假值词同理");
ok(!/const (TRUE|FALSE)_WORDS = new Set/.test(lRT), "§M 路由里那两份私有 Set 已删（词表只有一份）");
has(lRTCode, "真值词 ${OUTPAINT_FLAG_TRUE_WORDS.join(\"/\")}", "§M query 的 400 文案把词表现场念出来（拒了还要告诉卡片该写什么）");
const mQueryOk = outpaintBoardQueryToRaw(new URLSearchParams("strict=True&translated=YES"));
eqJson([mQueryOk.error, mQueryOk.raw.strict, mQueryOk.raw.translated], [null, true, true], "§M 卡片写 True/YES 现在也能过 query 那条路（输入已 trim+toLowerCase，放宽的只是拼写）");
const mQueryBad = outpaintBoardQueryToRaw(new URLSearchParams("strict=可能"));
has(mQueryBad.error, "只认 true/false", "§M 但处置不变：query 里不认的词当场 400 —— 卡片拼错要吵一声，不能像工具路那样静默按 false 跑图");
has(mQueryBad.error, "true/1/yes/on", "§M 那条 400 里带着真值词表（卡片不用猜该写什么）");

/* M3 取图路由的读盘面：兜底的进程 cwd 根已删（源码级 + 行为级都在 L3 反证过，这里钉源码） */
ok(!/push\(process\.cwd\(\)\)/.test(lRT), "§M 根清单里不再 push(process.cwd())：插件被拉起时所在目录不是对用户承诺的工作区（run handler 把 body.cwd 缺省成 process.cwd() 是另一件事，那不是读盘闸）");
has(lRT, "t45（T42-N2）", "§M 源码里写明了为什么删（复审给的实跑证据要能在代码里找到落点）—— 注意这条是【注释钉】，故意看原文 lRT：它钉的就是那段说明存在（实测代码区里为 0 次），与本段「代码区钉」是两种口径，别混（§L6 自检⑤钉住这个区分）");
has(lRTCode, "\"cross-origin-resource-policy\": \"same-origin\"", "§M 取图响应带 CORP same-origin：卡片与宿主 webview 同源够用，别的端口的页面不能借 <img> 跨源读本地原图");

/* M4 真跑一次 HTTP：响应头不是源码里的字符串，浏览器那一侧真收到才算（L6 只有源码级钉） */
const mPngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const mDir = mkdtempSync(joinPath(tmpdir(), "dsh-outpaint-M-"));
try {
	const mImg = joinPath(mDir, "预览原图.png");
	writeFileSync(mImg, Buffer.from(mPngBase64, "base64"));
	const mHandlers = new Map();
	registerOutpaintRoutes(
		{ effect: (fn) => fn() },
		{ register: (entry) => mHandlers.set(entry.path, entry.handler) },
		{
			wfStore: { list: () => [], get: () => null, graphOf: () => null },
			// §M 只验取图，跑到执行口就是探针写错了（不许真的去连 ComfyUI）
			runOutpaint: async () => {
				throw new Error("§M 取图探针不该走到执行口");
			},
			log: { warn: () => {}, info: () => {}, error: () => {} },
		},
	);
	eq(mHandlers.has(OUTPAINT_SOURCE_ROUTE_PATH), true, "§M 取图路由真的注册上了（三条精确路由之一）");
	const mServer = createServer((req, res) => {
		const mPath = new URL(req.url, "http://127.0.0.1").pathname;
		const mHandler = mHandlers.get(mPath);
		if (mHandler === undefined) {
			res.statusCode = 404;
			res.end("no route");
			return;
		}
		// 观测都在外面断言（套件里在 handler 里 throw 会把整个进程挂住）
		Promise.resolve(mHandler(req, res)).catch(() => {
			try {
				res.statusCode = 500;
				res.end("probe error");
			} catch {}
		});
	});
	await new Promise((mListen) => mServer.listen(0, "127.0.0.1", mListen));
	const mBase = `http://127.0.0.1:${mServer.address().port}`;
	const mSignedUrl = outpaintSourceUrl({ image: mImg, cwd: mDir });
	const mHit = await fetch(`${mBase}${mSignedUrl}`);
	eq(mHit.status, 200, "§M 载荷自己签过名的那条 URL 取得到图（cwd 只在这条路上算根）");
	eq(mHit.headers.get("content-type"), "image/png", "§M 响应 content-type 真的按扩展名给（浏览器才会渲染）");
	eq(mHit.headers.get("cache-control"), "private, max-age=60", "§M 响应头真的挂在路上（不是只在源码里）");
	eq(mHit.headers.get("x-content-type-options"), "nosniff", "§M nosniff 实测在响应里");
	eq(mHit.headers.get("cross-origin-resource-policy"), "same-origin", "§M CORP 实测在响应里（t42 N2 要的就是这条）");
	const mStripped = await fetch(`${mBase}${mSignedUrl.replace(/&sig=[0-9a-f]{16}/, "")}`);
	eq(mStripped.status, 400, "§M 把签名摘掉，同一张图立刻读不到：签名只买「query 里的 cwd 算不算根」这一件事");
	const mForged = await fetch(`${mBase}${OUTPAINT_SOURCE_ROUTE_PATH}?image=${encodeURIComponent(mImg)}&cwd=${encodeURIComponent(mDir)}`);
	eq(mForged.status, 400, "§M 请求方自己填的 cwd 不算根：否则任何本地页面用一个 <img> 就能读本机任意图片");
	const mBmp = joinPath(mDir, "另一张.bmp");
	writeFileSync(mBmp, Buffer.from(mPngBase64, "base64"));
	/* 0.9.2 ④：BMP 改判。t49 当初把 BMP 挡在门外，理由是「浏览器内联不了」—— 那个理由错了
	   （Chromium 原生渲染 image/bmp），真实后果是它自己造了一条 source.url=null 的路：
	   桌面挑一张 .bmp，board 量得出尺寸、却铸不出票，卡片只剩「原图」两个字。
	   现在 BMP 进白名单：同一张 .bmp 铸得出票、也读得回来，且读不回时依旧不会铸半条 URL。
	   t49 那件事（白名单外的扩展名连 URL 都不该铸）仍然钉着 —— 换一个真不支持的扩展名继续钉。 */
	const mBmpSigned = outpaintSourceUrl({ image: mBmp, cwd: mDir });
	ok(typeof mBmpSigned === "string" && mBmpSigned !== "", "0.9.2 ④) 盘上真实的 .bmp 现在铸得出取票 URL（0.9.1 这里返回 null，就是真机④「有尺寸没图」的一条路）");
	const mBmpHit2 = await fetch(`${mBase}${mBmpSigned}`);
	eq(mBmpHit2.status, 200, "0.9.2 ④) 那张 .bmp 真能读回来（铸出来的票不是注定 400 的空头）");
	eq(mBmpHit2.headers.get("content-type"), "image/bmp", "0.9.2 ④) 响应按 image/bmp 给 ⇒ 浏览器 <img> 认它（这条推翻了 t49 当初那句「内联不了」）");
	const mTiff = joinPath(mDir, "第三张.tiff");
	writeFileSync(mTiff, Buffer.from(mPngBase64, "base64"));
	eq(outpaintSourceUrl({ image: mTiff, cwd: mDir }), null, "§N 白名单外扩展名仍不铸 URL（这次拿 .tiff 当反例：读不出来的图不给卡片一张碎图，t49 那件事没被顺手放开）");
	const mBmpHit = await fetch(`${mBase}${OUTPAINT_SOURCE_ROUTE_PATH}?image=${encodeURIComponent(mBmp)}`);
	eq(mBmpHit.status, 400, "0.9.2 ④) 手工拼一条无签名 BMP 请求仍然当场 400：放行的是扩展名，不是范围 —— 签名/根判定照旧排在前面");
	has(mBmpHit.headers.get("content-type") ?? "", "application/json", "§M 被拒时回的是中文 JSON 说明，不是半张图（卡片能直接把话说给用户）");
	mServer.closeAllConnections();
	await new Promise((mClose) => mServer.close(mClose));
} finally {
	rmSync(mDir, { recursive: true, force: true });
}

/* ══ §N（t49，来自 t46 复审 N2）：board 铸出来的那条 URL 必须真能被读回 ══
 * 翻车形状（t46 实测）：桌面原图 → board 铸出一条**签名有效**的 URL（旧版只判 isAbsolute）→
 * 卡片只看「url 非空」就把占位换成 <img> → GET 回来 400「原图不在允许的范围里」→ 用户看到的
 * 是一张破图。修法走「能力票」（队长 m02835 拍板）：sig 绑「规范化绝对路径 + size + mtimeMs」，
 * 插件刚铸过票的那条确切路径直接放行、不看根；根判定一字未改（不把桌面/任意盘符加进根清单）。
 * 四条成对断言（铸→200 / 摘 sig→400 / 别张图的 sig 套用→400 / 无签名时根内 200 根外 400）
 * 加一条防替换反证（签完换同名文件必须作废），都是队长点名的口径。 */
const nDir = mkdtempSync(joinPath(tmpdir(), "dsh-outpaint-N-"));
try {
	const nDesk = joinPath(nDir, "桌面原图.png"); // 桌面形状：一张真实 png，且**不在任何根内**（t45 起 tmp 也不是根）
	writeFileSync(nDesk, Buffer.from(mPngBase64, "base64"));
	const nOther = joinPath(nDir, "另一张图.png");
	writeFileSync(nOther, Buffer.from(mPngBase64, "base64"));
	const nHandlers = new Map();
	registerOutpaintRoutes(
		{ effect: (fn) => fn() },
		{ register: (entry) => nHandlers.set(entry.path, entry.handler) },
		{
			wfStore: { list: () => [], get: () => null, graphOf: () => null },
			runOutpaint: async () => {
				throw new Error("§N 取图探针不该走到执行口");
			},
			log: { warn: () => {}, info: () => {}, error: () => {} },
		},
	);
	const nServer = createServer((req, res) => {
		const nPath = new URL(req.url, "http://127.0.0.1").pathname;
		const nHandler = nHandlers.get(nPath);
		if (nHandler === undefined) {
			res.statusCode = 404;
			res.end("no route");
			return;
		}
		Promise.resolve(nHandler(req, res)).catch(() => {
			try {
				res.statusCode = 500;
				res.end("probe error");
			} catch {}
		});
	});
	await new Promise((nListen) => nServer.listen(0, "127.0.0.1", nListen));
	const nBase = `http://127.0.0.1:${nServer.address().port}`;
	// ① 成对断言：铸得出 ⇒ 读得回。URL 里既没有 cwd 也没有 sessionId —— 桌面原图本来就该这样读。
	const nUrl = outpaintSourceUrl({ image: nDesk });
	ok(typeof nUrl === "string", "§N 桌面形状的路径（不在任何根内）现在铸得出 URL");
	ok(!new URL(nUrl, "http://127.0.0.1").searchParams.has("cwd") && !new URL(nUrl, "http://127.0.0.1").searchParams.has("sessionId"), "§N 这条票不需要往 URL 上挂 cwd/sessionId —— 桌面路径挂上也落不进任何根（t46 复审就是这么点出的）");
	const nHit = await fetch(`${nBase}${nUrl}`);
	eq(nHit.status, 200, "§N 成对断言①：board 铸出来的那条 URL 喂回 GET 必须 200（旧版这条 400 = 卡片上的破图，t46 N2 的实测）");
	eq(nHit.headers.get("content-type"), "image/png", "§N 200 时 content-type 仍然是 image/png（能力票没有把响应头改成 octet-stream）");
	eq((await fetch(`${nBase}${nUrl}`)).headers.get("cross-origin-resource-policy"), "same-origin", "§N 走票的那条响应同样带 CORP（放行路径不豁免响应头）");
	// ② 摘掉 sig → 400：票不是「把桌面加进根」，只是覆盖这一条路径。
	const nStripped = await fetch(`${nBase}${nUrl.replace(/&sig=[0-9a-f]{16}/, "")}`);
	eq(nStripped.status, 400, "§N 成对断言②：把 sig 摘掉同一张图立刻 400 —— 放行靠的是票，不是根清单被放宽");
	const nStrippedBody = await nStripped.text();
	has(nStrippedBody, "插件不承认请求方自己填的 cwd", "§N 摘签名那条 400 回的是中文说明（卡片可以把话说给用户，而不是留一张碎图）");
	ok(nStrippedBody.includes("宿主附件目录") || nStrippedBody.includes("tmp/sessions"), "§N 那条 400 里把可读范围念出来（用户能据此决定把原图放哪）");
	// ③ 另一张图的 sig 套过来 → 400（防重放/防借票）
	const nSig = new URL(nUrl, "http://127.0.0.1").searchParams.get("sig");
	eq(typeof nSig, "string", "§N 票里确实带 sig（长度 16 的 hex，见 §L）");
	const nReplay = await fetch(`${nBase}${OUTPAINT_SOURCE_ROUTE_PATH}?image=${encodeURIComponent(nOther)}&sig=${nSig}`);
	eq(nReplay.status, 400, "§N 成对断言③：A 图的签名套到 B 图上读不到 —— 签名覆盖的首先是那条确切路径");
	// ①b 卡片实际形状（验收①的字面口径：sessionId + cwd + 绝对路径 → URL 非空 → 原样 GET 200）。
	const nCardUrl = outpaintSourceUrl({ image: nDesk, sessionId: "probe-session-uuid", cwd: nDir });
	ok(typeof nCardUrl === "string", "§N 验收①：board 那种「sessionId + cwd + 绝对路径」的形状照样铸得出 URL（t49 之前这条也一样铸，但读回来 400）");
	eq(new URL(nCardUrl, "http://127.0.0.1").searchParams.get("cwd"), nDir, "§N 验收①：载荷把 cwd 带回在 URL 上，卡片原样透传就能读，不需要自己拼（自己拼会把 sig 弄丢）");
	eq((await fetch(`${nBase}${nCardUrl}`)).status, 200, "§N 验收①：卡片那条 URL 原样 GET 回来 200 image/png —— 桌面/工作区原图的预览表从此有图");
	// ④a 的 HTTP 级版本：本机 store 里有现成会话图就拿它验「无签名 + 会话根内 → 200」，
	// 绝不往用户的 sessions/ 里塞探针文件（崩在半路会留下东西，那些根不是我的临时目录）。
	let nRealShot = null;
	let nRealId = null;
	try {
		for (const id of readdirSync(SESSIONS_ROOT)) {
			const imgDir = joinPath(SESSIONS_ROOT, id, "image");
			if (!existsSync(imgDir)) continue;
			const hit = readdirSync(imgDir).find((f) => /\.(png|jpe?g|webp|gif)$/i.test(f));
			if (hit) {
				nRealId = id;
				nRealShot = joinPath(imgDir, hit);
				break;
			}
		}
	} catch {
		// store 还没建起来（全新机器）：这条走下面的 roots 清单钉，不算失败。
	}
	if (nRealShot !== null) {
		eq((await fetch(`${nBase}${OUTPAINT_SOURCE_ROUTE_PATH}?image=${encodeURIComponent(nRealShot)}&sessionId=${nRealId}`)).status, 200, `§N 验收①「插件根内来源」：真实会话存储里的图（${nRealId}）不带 sig 也照样 200 —— 根判定这条通道一字未改`);
	} else {
		eqJson(outpaintSourceRoots({ sessionId: "probe-session-uuid" }), [joinPath(TMP_ROOT, "probe-session-uuid"), joinPath(SESSIONS_ROOT, "probe-session-uuid"), joinPath(PREVIEW_ROOT, "probe-session-uuid"), OUTPAINT_ATTACHMENTS_ROOT], "§N 验收①「插件根内来源」：本机没有现成会话图可验，退而钉根清单就是这四类（tmp/sessions/preview + 附件目录），一条不多一条不少");
	}
	// ④ 无签名时根判定一字未改：根外仍然 400（根内 200 那一半在下面 guard 层钉，理由见注释）
	const nSession = await fetch(`${nBase}${OUTPAINT_SOURCE_ROUTE_PATH}?image=${encodeURIComponent(nDesk)}&sessionId=dsh-outpaint-N-probe`);
	eq(nSession.status, 400, "§N 成对断言④b：无签名、带 sessionId，根外的图仍然 400 —— 桌面/任意目录没被塞进根清单");
	/* ④a 的另一半（根内无签名 → 放行）钉在 guard 层：往插件真实的 sessions/preview 根里塞一张探针图，
	   会在用户的 tmp/sessions 里留下需要别人清理的东西（崩在半路就留下了），所以这里用注入 roots 的
	   等价形状：同一条判定函数，roots 换成临时目录。回执里按这个层级差如实写明。 */
	eq(outpaintSourceGuard({ image: nDesk, roots: [nDir] }).error, null, "§N 成对断言④a：无签名但落在给定根内 → 放行（根判定这条路径本身没被 t49 改动）");
	eq(outpaintSourceGuard({ image: nDesk, roots: [nDir] }).signed, false, "§N ④a 那条放行不是靠签名（signed=false：证明根判定与票判定是两条独立通道）");
	// 防替换：签完之后同名换一张（字节数变了）→ 旧票必须作废；重新铸一张又能读。
	writeFileSync(nDesk, Buffer.concat([readFileSync(nDesk), Buffer.from("xx")]));
	const nStale = await fetch(`${nBase}${nUrl}`);
	eq(nStale.status, 400, "§N 防替换：同名换过内容（size/mtimeMs 变了）之后旧票作废 —— 否则 32 MiB 上限与扩展名白名单都能被「签完再换」绕过");
	const nRemint = await fetch(`${nBase}${outpaintSourceUrl({ image: nDesk })}`);
	eq(nRemint.status, 200, "§N 防替换的另一半：重新铸一张票又能读（作废不是把这条路径永久关死）");
	has(lRTCode, "!signed &&", "§N 源码钉：票放行的路径跳过根/符号链接复检 —— 票绑的是 size+mtimeMs，残余风险写在 routes 上方注释里（同名同尺寸同 mtime 换文件 + 符号链接重指向），不许悄悄藏");
	nServer.closeAllConnections();
	await new Promise((nClose) => nServer.close(nClose));
} finally {
	rmSync(nDir, { recursive: true, force: true });
}

/* ══ §O（t14，t12 交接③）：卡片首帧走 lenient、run 路仍严格 —— 钉在 HTTP 层，不留在探针里 ══
 * t12 用一次性探针验过「首帧 400→200 / run 仍 400 / 超大图仍 400 / 坏值不吞」，但那套验证没沉淀成断言：
 * 谁把 lib/routes/outpaint.js 里那行 `lenient: true` 摘掉，卡片首帧就退回一张读不到 limits/kit/padRule 的降级
 * 应答（只在运行时暴露）；反过来谁在 run 侧放宽，t13 刚收窄掉的「预览看着能跑、直跑必 400」也会静默回来。
 * 所以照 §M/§N 的样板真起 server + fetch：wfStore 用内存桩，执行口桩一碰就记红（绝不去连 ComfyUI）。 */
const oDir = mkdtempSync(joinPath(tmpdir(), "dsh-outpaint-O-"));
try {
	const oImg = joinPath(oDir, "首帧原图.png");
	writeFileSync(oImg, Buffer.from(mPngBase64, "base64")); // 1×1 PNG：文件头量出来的尺寸是真的，长边远小于编码器上限
	const oHandlers = new Map();
	let oRunTouched = false;
	registerOutpaintRoutes(
		{ effect: (fn) => fn() },
		{ register: (entry) => oHandlers.set(entry.path, entry.handler) },
		{
			// 目录里只放一条 kind=outpaint 条目：workflow 省略时 resolveOutpaintEntry 必然挑它（★ 口径，与卡片首帧一致）
			wfStore: {
				list: () => [{ name: "probe-outpaint-O", kind: "outpaint", order: 1, tags: [] }],
				get: (name) => (name === "probe-outpaint-O" ? { name, kind: "outpaint", order: 1, tags: [] } : null),
				graphOf: () => ({}),
			},
			runOutpaint: async () => {
				oRunTouched = true;
				throw new Error("§O 路由探针不许真的去连 ComfyUI（run 路必须在预检那一步就 400）");
			},
			log: { warn: () => {}, info: () => {}, error: () => {} },
		},
	);
	ok(oHandlers.has(OUTPAINT_BOARD_ROUTE_PATH) && oHandlers.has(OUTPAINT_RUN_ROUTE_PATH), "§O board 与 run 两条路由真的注册上了（这条回归钉要钉的就是这两条）");
	const oServer = createServer((req, res) => {
		const oPath = new URL(req.url, "http://127.0.0.1").pathname;
		const oHandler = oHandlers.get(oPath);
		if (oHandler === undefined) {
			res.statusCode = 404;
			res.end("no route");
			return;
		}
		// 观测都在外面断言（在 handler 里 throw 会把整个进程挂住，处理法与 §M 一致）
		Promise.resolve(oHandler(req, res)).catch(() => {
			try {
				res.statusCode = 500;
				res.end("probe error");
			} catch {}
		});
	});
	await new Promise((oListen) => oServer.listen(0, "127.0.0.1", oListen));
	const oBase = `http://127.0.0.1:${oServer.address().port}`;
	const oImgQ = `image=${encodeURIComponent(oImg)}&sessionId=o-probe&cwd=${encodeURIComponent(oDir)}`;
	/* ① 卡片首帧那个形状：query 里只有 image / sessionId / cwd（+ 卡片自己报的原图尺寸），
	   outpaintBoardQueryToRaw 明确把这几个键排除在 raw 之外 ⇒ raw={}。这条钉的就是 t12 修的那件事。 */
	const oFirst = await fetch(`${oBase}${OUTPAINT_BOARD_ROUTE_PATH}?${oImgQ}&sourceWidth=2048&sourceHeight=2048`);
	const oFirstBody = await oFirst.json().catch(() => null);
	eq(oFirst.status, 200, "§O ①：首帧空 raw 必须 200（把路由里那行 lenient:true 摘掉，这条当场变红 —— 卡片退回 status:\"error\"，kit/limits/padRule 全空）");
	eq(oFirstBody?.geometry?.mode, "pixels", "§O ①：缺省几何落在 pixels 档（没有任何比例或目标宽高可依，不该猜成 ratio/resolution）");
	eqJson(oFirstBody?.geometry?.padsPx ?? {}, { left: 0, right: 0, top: 0, bottom: 0 }, "§O ①：缺省几何是四边全 0 的占位表，不是某个「建议参数」");
	eqJson(oFirstBody?.geometry?.canvas ?? {}, { width: 2048, height: 2048 }, "§O ①：四边 0 ⇒ 画布等于原图，插件不替用户偷偷扩");
	for (const oKey of ["kit", "limits", "padRule", "ratios", "notes", "source", "grayClause"]) {
		ok(oFirstBody !== null && oKey in oFirstBody, `§O ①：应答体里有 ${oKey}（旧版那条降级应答缺的正是这些字段，t12 修的就是这件事）`);
	}
	eq(oFirstBody?.kit?.detected, false, "§O ①：graph={} 认不出外补链 → kit.detected=false（字段在、值是诚实的 false，不是整个字段缺席）");
	eq(oFirstBody?.limits?.maxSide, OUTPAINT_LIMITS.maxSide, "§O ①：limits 带的是内核那份真上限（卡片要靠它画可扩范围，不能在测试里另拼一份数）");
	ok(Array.isArray(oFirstBody?.notes) && oFirstBody.notes.length > 0, "§O ①：notes 非空 —— 缺省几何必须说出来，不能让全 0 看着像用户填的");
	has((oFirstBody?.notes ?? []).join("；"), "空表占位", "§O ①：那条 note 明说这是空表占位、不是建议参数（否则模型与卡片都会把全 0 读成「该这么扩」）");
	/* 0.9.2 note 口径（t2 换了工具描述，t3 把这三条 lenient 占位 note 对齐到同一套说法）：
	   占位表不是「停下来问用户要数字」的理由 —— 本轮就先按口径给一档自洽猜测再 preview，卡片与 run 都由显式参数决定。
	   老那两句（「等用户定数字」「先让用户看到…」）是在教模型把回合停下，跟描述正相反；
	   但占位的三层语义一个字都不许少：四边全 0、不是建议参数、run 路仍要求显式参数。 */
	const oNoteText = (oFirstBody?.notes ?? []).join("；");
	for (const banned of ["等用户定数字", "等用户定比例", "先让用户看到"]) {
		ok(!oNoteText.includes(banned), `0.9.2 note 口径：占位 note 里不得出现「${banned}」（那是让模型停下来等用户，与 0.9.2 t2 的描述口径正相反）`);
	}
	has(oNoteText, "本轮按 0.9.2 口径先给一档自洽猜测再 preview", "0.9.2 note 口径：note 明说本轮先给自洽猜测再 preview（note 与工具描述两头同一套口径，模型不会打架）");
	has(oNoteText, "不是建议参数", "0.9.2 note 口径：「占位不是建议参数」这层意思还在（全 0 不能被读成「该这么扩」）");
	has(oNoteText, "run 路仍要求显式", "0.9.2 note 口径：「run 路仍要求显式参数」这层意思还在（宽松只长在预览侧，t2/t13 那条边界没动）");
	/* 三条 note 全在 lib/outpaint.js 的 lenient 段里，动态那条只覆盖「一个几何参数都没给」这一支；
	   另两支（mode=ratio 缺 ratio、给了几何但全被忽略）在这里按源文本一起校，免得某一支悄悄漏改。 */
	const lLibSrc = readFileSync(new URL("../lib/outpaint.js", import.meta.url), "utf8");
	has(lLibSrc, "preview：mode=ratio 但没有 ratio —— 本轮按 0.9.2 口径先给一档自洽猜测再 preview", "0.9.2 note 口径①：mode=ratio 缺 ratio 那条 note 换上了新口径（按原图宽高比就近取一档猜测，而不是停下来问用户）");
	has(lLibSrc, "preview：这次没有任何可用的几何参数（上面那条 note 已把它忽略）—— 本轮按 0.9.2 口径先给一档自洽猜测再 preview", "0.9.2 note 口径②：几何参数给了但全被忽略那一支，同一句新口径");
	has(lLibSrc, "preview：这次一个几何参数都没给（四边、margins、padsPx、ratios、ratio、width+height 全空）—— 本轮按 0.9.2 口径先给一档自洽猜测再 preview", "0.9.2 note 口径③：一个几何参数都没给那一支，同一句新口径（三条 note 说法必须一致，模型才不会两头读到不同指令）");
	for (const banned of ["等用户定数字", "等用户定比例", "先让用户看到"]) {
		ok(!lLibSrc.includes(banned), `0.9.2 note 口径：lib/outpaint.js 整份文件里都不该再有「${banned}」（任何一条 note 漏改都算没收口）`);
	}
	ok((lLibSrc.match(/空表占位/g) ?? []).length >= 3, "0.9.2 note 口径：三条 note 各自的「空表占位」还在（占位这个词是卡片与模型认它的方式，改措辞不能把它洗掉）");
	ok((lLibSrc.match(/不是建议参数/g) ?? []).length >= 3, "0.9.2 note 口径：三条 note 各自的「不是建议参数」还在（换措辞不等于把占位语义洗掉）");
	eq((lLibSrc.match(/run 路仍要求显式/g) ?? []).length, 3, "0.9.2 note 口径：三条 note 各自的「run 路仍要求显式…」都还在（预览宽松不外溢到 run，t2/t13 那条边界没动）");
	/* ② run 路同样的空参数必须仍然 400：宽松只准长在预览侧（t2 的注入点 + t13 收窄的边界）。 */
	const oRun = await fetch(`${oBase}${OUTPAINT_RUN_ROUTE_PATH}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ sessionId: "o-probe", cwd: oDir, image: oImg, prompt: "占位提示词", sourceWidth: 2048, sourceHeight: 2048 }),
	});
	const oRunText = await oRun.text();
	eq(oRun.status, 400, "§O ②：run 路与首帧同样的空参数必须仍然 400（预览放宽、直跑不放宽才是 t2/t13 定的那条边界）");
	has(oRunText, "margins", "§O ②：那条 400 点名 margins（run 路要求显式四边）");
	has(oRunText, "需要四边边距", "§O ②：run 的缺参文案是内核那句中文，不是通用的 bad request（模型据此才知道该补什么）");
	eq(oRunTouched, false, "§O ②：run 在预检那一步就拦住，没走到执行口（这条同时保证回归不会真去连 ComfyUI）");
	/* ③ 超大原图：原图本身不可用，不许 lenient 兜成一份缺 geometry 的降级应答（队长裁定，t12 交接）。 */
	const oBig = await fetch(`${oBase}${OUTPAINT_BOARD_ROUTE_PATH}?${oImgQ}&sourceWidth=5000&sourceHeight=4000`);
	const oBigText = await oBig.text();
	eq(oBig.status, 400, "§O ③：原图长边本身超编码器上限 → 首帧也 400（兜成降级应答等于把「这图太大」推到 run 路再炸一次）");
	has(oBigText, "长边超过", "§O ③：400 点名的是「长边超过」这条原图事实，不是缺四边那句（缺参文案会把用户指错方向）");
	has(oBigText, String(OUTPAINT_LIMITS.maxSide), "§O ③：那句里带着编码器上限的数字（用户据此才知道要降 scale 或先降分辨率）");
	/* ④ 坏值在路由层不被吞，且文案与严格内核一字不差：基准是**同一份 raw** 现算出来的那句。
	   基准必须走 outpaintBoardQueryToRaw 而不是手写对象 —— query 是字符串通道，路由喂给内核的
	   left 是 "99999"（:128 原样带上，类型归一在内核里做），内核回显「收到 …」时带的是那份类型；
	   手写 {left:99999} 会让基准多一次类型转换，「一字不差」就成了假失败（t14 首跑就是这么红过一次）。 */
	for (const [oLabel, oQs] of [["ratio=abc", "ratio=abc"], ["left=99999", "left=99999"], ["mode=nonsense", "mode=nonsense"]]) {
		const oConv = outpaintBoardQueryToRaw(new URLSearchParams(oQs));
		eq(oConv.error, null, `§O ④ ${oLabel}：这条 query 能过 query→raw（基准用的就是路由那同一个函数，不是另拼一份）`);
		let oKernelMsg = null;
		try {
			resolveOutpaintGeometry({ ...oConv.raw, sourceWidth: 2048, sourceHeight: 2048 });
		} catch (error) {
			oKernelMsg = error instanceof OutpaintParamError ? error.message : `抛的不是 OutpaintParamError：${error instanceof Error ? error.message : String(error)}`;
		}
		ok(oKernelMsg !== null, `§O ④ 基准：严格内核对 ${oLabel} 当场抛（路由该回的就是这一句）`);
		const oHit = await fetch(`${oBase}${OUTPAINT_BOARD_ROUTE_PATH}?${oImgQ}&sourceWidth=2048&sourceHeight=2048&${oQs}`);
		const oHitBody = await oHit.json().catch(() => null);
		eq(oHit.status, 400, `§O ④：${oLabel} 在 board 路由层必须 400（t13 已把载荷层那条 catch 删掉；谁加回「兜进 notes」这条就红）`);
		eq(oHitBody?.error, oKernelMsg, `§O ④：${oLabel} 的路由 400 与严格内核一字不差（同一份 raw 现算的基准，不是抄来的字符串）`);
	}
	oServer.closeAllConnections();
	await new Promise((oClose) => oServer.close(oClose));
} finally {
	rmSync(oDir, { recursive: true, force: true });
}

/* ---------------------------------------------------------------- §P（0.9.1 t5：backlog P3-c/F2 + t8 复核 F-1/F-4）
 *   §P1 P3-c（backlog F2 / OBS-2 那一族）：padsPx 算不出来（读不出原图尺寸）时，整条画板写入连夹取都不跑，
 *        条目默认值 / 用户自己接上的 pad_* 于是原样进图，而回执说的是「四边由节点自己算」⇒ 两边口径对不上。
 *        修法是把越界值按画板写入那**同一对边界**夹回 + 一行 note；窗口内的值一概不动。
 *   §P2 t8 复核 F-4：t2 R5 的 imageHasAlpha（带 alpha 的 PNG 被 LoadImage 丢通道、透明区被外补色涂掉，
 *        lib/outpaint.js:356 起）当时零测试。只认 PNG 头，非 PNG / 读不到 → null（不谎报）。
 *   §P3 t8 复核 F-1：debug 探针落盘从 submitAndTrack 里提成 landOutpaintDebugProbes，好让「零真产物」那条
 *        throw **之前**也能调一次（预览图自己失败的那种跑图，正是 debug 要诊断的现场，0.9.1 初版一张探针
 *        都留不下来）。这一段要开一个**本机回环**的假 /view —— 除 §O 之外本套件第一次发 HTTP，
 *        仍然不连 ComfyUI、不读 store/。throw 之前的顺序另用源码位置针钉（契约外套件钉不了这次改动）。
 */
{
	/* §P1 P3-c：夹取只在越界时动手，边界复用 OUTPAINT_LIMITS.marginAbs（不在测试里另拼一份数）。 */
	const pWindow = { pad_left: 5000, pad_right: "20", pad_top: -99999, pad_bottom: undefined };
	eqJson(clampUnknownOutpaintPads(pWindow), [
		{ key: "pad_left", from: 5000, to: OUTPAINT_LIMITS.marginAbs },
		{ key: "pad_top", from: -99999, to: -OUTPAINT_LIMITS.marginAbs },
	], "§P1 F2：只有越界的两条被夹回，夹回的是插件本来就承认的窗口边界（±marginAbs，与画板写入同源）");
	eq(pWindow.pad_left, OUTPAINT_LIMITS.marginAbs, "§P1 F2：夹回后的值写回原对象（run 那一步直接拿这份 baseParams）");
	eq(pWindow.pad_right, "20", "§P1 F2：窗口内的字符串值原样不动 —— 不顺手做类型转换，条目接什么就还是什么");
	eq(pWindow.pad_bottom, undefined, "§P1 F2：缺失的键不补默认值（四边未知就是未知）");
	const pClean = { pad_left: OUTPAINT_LIMITS.marginAbs, pad_right: -OUTPAINT_LIMITS.marginAbs, pad_top: "abc", pad_bottom: null };
	const pCleanBefore = structuredClone(pClean);
	eqJson(clampUnknownOutpaintPads(pClean), [], "§P1 F2：正好压在边界上 / 非数值 / null ⇒ 一行都不报（不是第二套校验）");
	eqJson(pClean, pCleanBefore, "§P1 F2：上面那种输入对象一个字节都没被改");
	eqJson(clampUnknownOutpaintPads({ pad_top: OUTPAINT_LIMITS.marginAbs + 0.7 }), [{ key: "pad_top", from: OUTPAINT_LIMITS.marginAbs + 0.7, to: OUTPAINT_LIMITS.marginAbs }], "§P1 F2：小数按 Math.trunc 取整（与画板写入那一步的 Math.trunc 同口径）");
	eqJson(clampUnknownOutpaintPads(undefined), [], "§P1 F2：拿不到 baseParams 时返回空数组，不抛（这一路是给 run 步骤兜的，不该把整次跑图炸掉）");
	const rtPadSrc = readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8");
	has(rtPadSrc, "const padWindow = clampUnknownOutpaintPads(baseParams);", "§P1 F2：调用点就在 padsPx===null 那一条分支里（不是另加一处校验）");
	has(rtPadSrc, "这次读不出原图尺寸，四边边距沿用工作流里已有的值", "§P1 F2：夹回了就必须在回执里说清这次四边不是插件算的");
	has(rtPadSrc, "if (geometry.padsPx !== null) {", "§P1 F2：pads 已知的老路径一个字没动（那条本来就有夹取）");
	ok(rtPadSrc.indexOf("clampUnknownOutpaintPads(baseParams)") > rtPadSrc.indexOf("if (geometry.padsPx !== null) {"),
		"§P1 F2：新逻辑排在 padsPx 判定之后（else 分支），不是插在前面抢写");

	/* §P2 F-4：PNG 手搭就够 —— imageHasAlpha 只读文件头（不校验 CRC，lib/outpaint.js:356 起），
	   所以这里能造出真 PNG 造不出来的那几档（palette+tRNS、坏签名、截断）。 */
	const pngP = (colorType, extraChunk = null) => {
		const ihdr = Buffer.alloc(13);
		ihdr.writeUInt32BE(1, 0);
		ihdr.writeUInt32BE(1, 4);
		ihdr[8] = 8; // bit depth
		ihdr[9] = colorType;
		const chunk = (type, data) => {
			const len = Buffer.alloc(4);
			len.writeUInt32BE(data.length, 0);
			return Buffer.concat([len, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]);
		};
		return Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			chunk("IHDR", ihdr),
			...(extraChunk === null ? [] : [chunk(extraChunk, Buffer.alloc(0))]),
			chunk("IDAT", Buffer.from([0])),
			chunk("IEND", Buffer.alloc(0)),
		]);
	};
	const pAlphaDir = mkdtempSync(joinPath(tmpdir(), "dsh-t5-alpha-"));
	const pPng = (name, buf) => {
		const file = joinPath(pAlphaDir, name);
		writeFileSync(file, buf);
		return file;
	};
	try {
		eq(imageHasAlpha(pPng("rgba.png", pngP(6))), true, "§P2 F-4：colorType 6（RGBA）⇒ true（画板会把它当 RGB 用，透明区被外补色涂掉 = t2 R5）");
		eq(imageHasAlpha(pPng("gray-a.png", pngP(4))), true, "§P2 F-4：colorType 4（灰+alpha）⇒ true");
		eq(imageHasAlpha(pPng("pal-trns.png", pngP(3, "tRNS"))), true, "§P2 F-4：调色板 + tRNS ⇒ true（这类图没 RGBA 通道但确实有透明）");
		eq(imageHasAlpha(pPng("pal.png", pngP(3))), false, "§P2 F-4：调色板但没 tRNS ⇒ false（不能一看到调色板就喊透明）");
		eq(imageHasAlpha(pPng("rgb.png", pngP(2))), false, "§P2 F-4：colorType 2（RGB）⇒ false");
		eq(imageHasAlpha(pPng("gray.png", pngP(0))), false, "§P2 F-4：colorType 0（灰度）⇒ false");
		eq(imageHasAlpha(pPng("fake.jpg", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40)]))), null,
			"§P2 F-4：JPEG ⇒ null（JPG/WEBP/GIF 的透明口径不同，不谎报成 false）");
		eq(imageHasAlpha(pPng("tiny.png", Buffer.alloc(10))), null, "§P2 F-4：文件太短读不出 IHDR ⇒ null");
		eq(imageHasAlpha(pPng("shifted.png", Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8), Buffer.from("IHDR", "latin1"), Buffer.alloc(13)]))), null,
			"§P2 F-4：签名对但 12 处不是 IHDR ⇒ null（不把没读到的东西讲成事实）");
		eq(imageHasAlpha(joinPath(pAlphaDir, "不存在.png")), null, "§P2 F-4：文件不存在 ⇒ null（读不到就是读不到）");
		eq(imageHasAlpha(""), null, "§P2 F-4：空路径 ⇒ null，不抛");
		eq(imageHasAlpha(undefined), null, "§P2 F-4：非字符串 ⇒ null，不抛");
	} finally {
		rmSync(pAlphaDir, { recursive: true, force: true });
	}

	/* §P3 F-1：探针落盘本身（假 /view 只对本机回环开）。三张探针故意留一张取不回，钉的是
	   「单张失败只记一行，绝不让整次扩图失败」+「带步骤名和抽数标号 ⇒ 不互相覆盖」。 */
	const fOutRoot = mkdtempSync(joinPath(tmpdir(), "dsh-t5-probe-"));
	const fServer = createServer((req, res) => {
		const u = new URL(req.url ?? "/", "http://127.0.0.1");
		if (u.pathname !== "/view" || u.searchParams.get("filename") === "missing.png") {
			res.writeHead(404);
			res.end();
			return;
		}
		res.writeHead(200, { "content-type": "image/png" });
		res.end(pngP(6));
	});
	const fBase = await new Promise((resolve, reject) => {
		fServer.once("error", reject);
		fServer.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${fServer.address().port}`));
	});
	try {
		const fGraph = {
			dsh_dbg_crop: { class_type: "PreviewImage", properties: { dshDebugStep: "crop" } },
			dsh_dbg_cropMask_m2i: { class_type: "MaskToImage", properties: { dshDebugStep: "cropMask" } },
			dsh_dbg_board: { class_type: "PreviewImage", properties: { dshDebugStep: "board" } },
		};
		const fLanded = [];
		const fRows = await landOutpaintDebugProbes({
			images: [
				{ nodeId: "dsh_dbg_crop", filename: "out_00001.png", subfolder: "", type: "output" },
				{ nodeId: "dsh_dbg_cropMask_m2i", filename: "out_00002.png", subfolder: "sub", type: "output" },
				{ nodeId: "dsh_dbg_board", filename: "missing.png", subfolder: "", type: "output" },
			],
			baseUrl: fBase,
			outDir: joinPath(fOutRoot, "outpaint"),
			graph: fGraph,
			busJob: { attempt: { index: 2, total: 3 } },
			onLanded: (row) => fLanded.push(row),
		});
		eq(fRows.length, 3, "§P3 F-1：三张探针各留一行（包括取不回的那张 —— 回执要能列出这一步失败了）");
		eq(fLanded.length, 2, "§P3 F-1：onLanded 只在真落成的时候调 ⇒ 正常路径不会把取不回的文件挂进 files/artifacts");
		eq(fRows[2].path, null, "§P3 F-1：取不回的那行 path:null（不是整次失败）");
		has(fRows[2].note ?? "", "取回来失败", "§P3 F-1：那一行带着失败原因，模型和用户都看得见是哪一步坏的");
		const fDir = joinPath(fOutRoot, "outpaint-debug");
		const fNames = readdirSync(fDir).sort();
		eqJson(fNames, ["dshdbg-crop-a2-out_00001.png", "dshdbg-cropMask-a2-out_00002.png"],
			"§P3 F-1：文件落在 outDir 同级的 outpaint-debug/，名字带步骤名 + 抽数标号（两阶段或 3 抽各跑一次不会互相覆盖）");
		ok(fRows[0].path !== null && existsSync(fRows[0].path), "§P3 F-1：path 是真实存在的绝对路径（回执按它列「步骤 → 节点 → 文件」）");
		eqJson([fRows[0].attempt, fRows[0].attemptTotal], [2, 3], "§P3 F-1：行里带抽数序号（多抽时能分清是哪一抽的中间图）");
		ok(typeof fRows[0].label === "string" && fRows[0].label !== "" && fRows[0].label !== fRows[0].step,
			`§P3 F-1：行里带的是中文步骤名而不是节点号/步骤键（回执要靠它读；实得 label=${JSON.stringify(fRows[0].label)}）`);
		eq(fRows[1].step, "cropMask", "§P3 F-1：遮罩探针的 step 取自 properties.dshDebugStep（MaskToImage 那一跳也在表里）");
		/* 同一批探针再落一次（两阶段各跑一次的等价情形）：saveUnique 兜住，不覆盖上一张。 */
		const fAgain = await landOutpaintDebugProbes({
			images: [{ nodeId: "dsh_dbg_crop", filename: "out_00001.png", subfolder: "", type: "output" }],
			baseUrl: fBase,
			outDir: joinPath(fOutRoot, "outpaint"),
			graph: fGraph,
			busJob: { attempt: { index: 2, total: 3 } },
		});
		ok(fAgain[0].path !== null && fAgain[0].path !== fRows[0].path, "§P3 F-1：同名再落一次走 saveUnique 换名，不覆盖上一张（count>1 / 双卡不互相覆盖）");
		eq(readdirSync(fDir).length, 3, "§P3 F-1：目录里三张，前两张还在");
		/* 没有探针时不建目录：零产物那条分支每次都会调这个函数，空跑不该留一个空目录。 */
		const fEmpty = await landOutpaintDebugProbes({ images: [], baseUrl: fBase, outDir: joinPath(fOutRoot, "second", "outpaint"), graph: {} });
		eqJson(fEmpty, [], "§P3 F-1：没有探针时返回空数组");
		eq(existsSync(joinPath(fOutRoot, "second")), false, "§P3 F-1：空跑不建目录（throw 之前那次调用因此是零成本的）");
	} finally {
		fServer.closeAllConnections();
		await new Promise((close) => fServer.close(close));
		rmSync(fOutRoot, { recursive: true, force: true });
	}
	/* 顺序针（契约内套件的唯一覆盖）：零真产物那条分支里，探针落盘排在 throw **之前**；
	   契约外那套件（verify-outpaint-debug.mjs:321）钉的是正常路径那段 debug 排在零交付判定之后 ——
	   两条合起来才是完整顺序：先收集 → 零交付判定 → 探针落盘 → throw。 */
	const rtProbeSrc = readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8");
	const rtZeroAt = rtProbeSrc.indexOf("if (countOutputs(found) === 0) {");
	const rtThrowAt = rtProbeSrc.indexOf("with no image or audio outputs", rtZeroAt);
	const rtLandAt = rtProbeSrc.indexOf("landOutpaintDebugProbes({ images: outpaintDebugImagesOf(found)", rtZeroAt);
	ok(rtZeroAt > 0 && rtThrowAt > 0, "§P3 F-1：零交付判定与那句 throw 都在源码里（上面几处锚点没飘）");
	ok(rtLandAt > rtZeroAt && rtLandAt < rtThrowAt,
		"§P3 F-1：零真产物时探针先落盘再 throw —— 那种「预览图自己失败」的现场正是 debug 要看的，0.9.1 初版在这里一张都不留");
	has(rtProbeSrc, "export async function landOutpaintDebugProbes(", "§P3 F-1：落盘是导出函数（两处都调得到，也才单测得了）");
	ok(rtProbeSrc.split("landOutpaintDebugProbes({").length - 1 >= 2,
		"§P3 F-1：至少两处调用点（正常路径 + 零产物路径），只留一处就等于把 F-1 再犯一遍");
}

/* ══ §Q（0.9.3 t18）：像素吸附那扇窗服务端抬到 0–48，与卡片滑条同源 ══════════════
 * 真机链条：t17 把卡片滑条抬到 0–48、默认 16（client 的 OUTPAINT_FORM_SNAP_MIN/_MAX/_DEFAULT），
 * 服务端 OUTPAINT_LIMITS 的旧上限于是把 21–48 判成越界 —— 卡片提交前只按【自己那扇窗】夹取
 * （client/index.js:9823），不会替用户降回旧上限 ⇒ 滑过 20 提交必 400（t17 上报，队长裁给 t18）。
 * 本节钉四件事，少一条就是「两侧各改一套」：
 *   1) 内核接受 20（旧上限）、48（新上限）、显式 0；49 与 -1 仍拒，且文案点名字段 + 新范围；
 *   2) 服务端窗口 == 卡片滑条那三个常量（把 client 当只读事实读进来，任一侧漂了就红）；
 *   3) board 载荷回显的 limits.snap 与内核同一份（§G 那条 limits 钉同步翻成新值）；
 *   4) HTTP 层：POST run 带 48 必须过几何预检（走到执行口桩即算放行）、带 49 必须 400 且不进执行口；
 *      board query 带 48 必须 200 且 geometry.snap=48，带 49 必须 400 并印新范围。
 * 负控：把 lib/outpaint.js 里那扇窗的上限改回旧值 ⇒ 本节的 48 内核例、同源钉、两条 HTTP 钉、
 * §G 的 limits 回显全红（实跑台账见 docs/0.9.3-verify.md §2.6）。 */
{
	eqJson([OUTPAINT_LIMITS.snapMin, OUTPAINT_LIMITS.snapMax], [0, 48], "§Q 内核那扇窗 = 0–48（单一真源：路由文案与 board 回显都从它派生，不另写一份）");
	/* 三条「该接受」的取值一律包一层再断言：窗口被改窄时这里要 FAIL 出一条可读的红，
	   不能让 OutpaintParamError 把整套件炸成未捕获异常（红要能数、要能对上负控台账）。 */
	const qGeom = (raw) => {
		try {
			return { g: resolveOutpaintGeometry(raw), err: null };
		} catch (error) {
			return { g: null, err: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
		}
	};
	const q20 = qGeom({ width: 1550, height: 900, sourceWidth: 1000, sourceHeight: 800, snap: 20 });
	eq(q20.err === null ? q20.g.geometry.snap : `当场抛了 —— ${q20.err}`, 20, "§Q 旧上限 20 仍在窗内（抬窗口不许让原先合法的数变非法）");
	const q48 = qGeom({ width: 1550, height: 900, sourceWidth: 1000, sourceHeight: 800, snap: 48 });
	eq(q48.err === null ? q48.g.geometry.snap : `当场抛了 —— ${q48.err}`, 48, "§Q 新上限 48 被接受（旧上限时这里当场抛越界 ⇒ 卡片滑到 21–48 那条真机路径就是在这儿死的）");
	eqJson(q48.g ? q48.g.geometry.targetCanvas : null, { width: 1584, height: 912 }, "§Q snap=48 真按 48 的整数倍吸：1550×900 → 1584×912（只向上取整，不是只放开校验、几何里当 0 处理）");
	ok(q48.g !== null && q48.g.notes.some((n) => n.includes("snap=48 向上吸附")), `§Q 说明里点名这次吸附的阈值是用户按下的 48（对账用；实得 ${JSON.stringify(q48.g ? q48.g.notes : q48.err)}）`);
	const q0 = qGeom({ left: 10, right: 10, top: 0, bottom: 0, sourceWidth: 1000, sourceHeight: 800, snap: 0 });
	eq(q0.err === null ? q0.g.geometry.snap : `当场抛了 —— ${q0.err}`, 0, "§Q 显式 snap=0（关闭吸附）仍合法（抬上限没把 0 挤成别的默认；工具路不带这个键同样是 0）");
	badParam(() => resolveOutpaintGeometry({ left: 10, right: 10, top: 0, bottom: 0, snap: 49 }), "snap", "0–48", "§Q snap=49 仍拒，且文案点名字段与【新】范围（抬窗口 ≠ 取消窗口）");
	badParam(() => resolveOutpaintGeometry({ left: 10, right: 10, top: 0, bottom: 0, snap: -1 }), "snap", "0–48", "§Q 负数照样拒（下限 0 没在抬上限时被顺手放宽）");
	/* 同源钉：client 是只读参照（t17 已冻结字节），这里只读不写。三个常量任一改名 ⇒ 读不到 ⇒ 红，
	   免得「同源」退化成两边各自硬写一份数字。 */
	const qClientSrc = readFileSync(new URL("../client/index.js", import.meta.url), "utf8");
	const qClientMin = Number((qClientSrc.match(/const OUTPAINT_FORM_SNAP_MIN = (\d+);/) ?? [])[1]);
	const qClientMax = Number((qClientSrc.match(/const OUTPAINT_FORM_SNAP_MAX = (\d+);/) ?? [])[1]);
	const qClientDef = Number((qClientSrc.match(/const OUTPAINT_FORM_SNAP_DEFAULT = (\d+);/) ?? [])[1]);
	ok([qClientMin, qClientMax, qClientDef].every((n) => Number.isInteger(n)), `§Q 卡片那三个常量读得到（改名=绕开同源钉；实得 MIN=${qClientMin} MAX=${qClientMax} DEFAULT=${qClientDef}）`);
	eq(OUTPAINT_LIMITS.snapMin, qClientMin, "§Q 服务端与卡片滑条同一下限（两侧各改一套正是真机 400 的根因）");
	eq(OUTPAINT_LIMITS.snapMax, qClientMax, "§Q 服务端与卡片滑条同一上限（t17 上报的就是「卡片 max=48、服务端仍是旧上限」这一撞）");
	ok(qClientDef >= OUTPAINT_LIMITS.snapMin && qClientDef <= OUTPAINT_LIMITS.snapMax, `§Q 卡片默认 16 落在服务端窗内（否则卡片一开门就把自己判成越界；实得 ${qClientDef}）`);
	eq(qClientDef > 0, true, "§Q 卡片默认确实是「开着吸附」的那档（t17 B：默认 16，不是 0）");
	/* 载荷侧同样包一层：窗口改窄时这条要 FAIL，不要抛穿整套件。 */
	let qPayloadLimits = null;
	try {
		qPayloadLimits = outpaintBoardPayload({
			graph: goohaiGraph(),
			entryName: "无痕扩图",
			source: { width: 1000, height: 800 },
			raw: { mode: "pixels", left: 100, right: 0, top: 0, bottom: 0, snap: 48 },
		}).limits.snap;
	} catch (error) {
		qPayloadLimits = `outpaintBoardPayload 当场抛了 —— ${error instanceof Error ? error.message : String(error)}`;
	}
	eqJson(qPayloadLimits, [0, 48], "§Q board 载荷回显的 limits.snap 与内核同源（卡片滑条的刻度来自这里，不在客户端另拼一份数）");
	/* HTTP 层：内核过 ≠ 路由过。卡片走的是 GET board query 与 POST run，这两条都得放行 21–48。 */
	const qDir = mkdtempSync(joinPath(tmpdir(), "dsh-outpaint-Q-"));
	try {
		const qImg = joinPath(qDir, "吸附原图.png");
		writeFileSync(qImg, Buffer.from(mPngBase64, "base64"));
		const qHandlers = new Map();
		let qExecTouched = false;
		registerOutpaintRoutes(
			{ effect: (fn) => fn() },
			{ register: (entry) => qHandlers.set(entry.path, entry.handler) },
			{
				wfStore: {
					list: () => [{ name: "probe-outpaint-Q", kind: "outpaint", order: 1, tags: [] }],
					get: (name) => (name === "probe-outpaint-Q" ? { name, kind: "outpaint", order: 1, tags: [] } : null),
					graphOf: () => ({}),
				},
				runOutpaint: async () => {
					qExecTouched = true;
					throw new Error("§Q 的 run 桩不许真的去连 ComfyUI（这里只看几何预检放不放行）");
				},
				log: { warn: () => {}, info: () => {}, error: () => {} },
			},
		);
		ok(qHandlers.has(OUTPAINT_BOARD_ROUTE_PATH) && qHandlers.has(OUTPAINT_RUN_ROUTE_PATH), "§Q 两条路由真的注册上了（要钉的正是卡片走的那两条）");
		const qServer = createServer((req, res) => {
			const qPath = new URL(req.url, "http://127.0.0.1").pathname;
			const qHandler = qHandlers.get(qPath);
			if (qHandler === undefined) {
				res.statusCode = 404;
				res.end("no route");
				return;
			}
			Promise.resolve(qHandler(req, res)).catch(() => {
				try {
					res.statusCode = 500;
					res.end("probe error");
				} catch {}
			});
		});
		await new Promise((qListen) => qServer.listen(0, "127.0.0.1", qListen));
		const qBase = `http://127.0.0.1:${qServer.address().port}`;
		const qHead = `image=${encodeURIComponent(qImg)}&sessionId=q-probe&cwd=${encodeURIComponent(qDir)}&sourceWidth=2048&sourceHeight=2048&mode=pixels&left=100&right=0&top=0&bottom=0`;
		const qRun = (snap) => fetch(`${qBase}${OUTPAINT_RUN_ROUTE_PATH}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				sessionId: "q-probe", cwd: qDir, image: qImg, prompt: "吸附提示词",
				mode: "pixels", left: 100, right: 0, top: 0, bottom: 0, sourceWidth: 2048, sourceHeight: 2048, snap,
			}),
		});
		/* ① 卡片滑到顶（48）：run 必须过预检。桩一碰就算放行；旧上限时这里连预检都出不去。 */
		const qRun48 = await qRun(48);
		const qRun48Text = await qRun48.text();
		eq(qExecTouched, true, `§Q HTTP：run 带 snap=48 必须过几何预检走到执行口（旧上限时这一步就 400；实得 status=${qRun48.status} 「${qRun48Text.slice(0, 140)}」）`);
		ok(qRun48.status !== 400, `§Q HTTP：run 带 snap=48 不得回 400（卡片滑到 21–48 的真机提交就是在这儿被判死的；实得「${qRun48Text.slice(0, 140)}」）`);
		/* ② 越界（49）：仍要 400，且不许走到执行口（抬窗口不是取消窗口）。 */
		qExecTouched = false;
		const qRun49 = await qRun(49);
		const qRun49Text = await qRun49.text();
		eq(qRun49.status, 400, "§Q HTTP：run 带 snap=49 仍 400");
		eq(qExecTouched, false, "§Q HTTP：越界的 snap 在预检就拦住，不许漏到执行口");
		has(qRun49Text, "snap", "§Q HTTP：那条 400 点名字段名 snap");
		has(qRun49Text, "0–48", "§Q HTTP：那条 400 印的是新范围 0–48（文案随 limits 派生，路由里没有第二份数字）");
		/* ③ 卡片首帧与滑条回显：query 带 48 → 200 + geometry 原样 + limits 同源；带 49 → 400。 */
		const qBoard48 = await fetch(`${qBase}${OUTPAINT_BOARD_ROUTE_PATH}?${qHead}&snap=48`);
		const qBoard48Body = await qBoard48.json().catch(() => null);
		eq(qBoard48.status, 200, "§Q HTTP：board query 带 snap=48 必须 200（滑条拉到顶就是这张卡自己发的请求）");
		eq(qBoard48Body?.geometry?.snap, 48, "§Q HTTP：board 载荷里的 geometry.snap 原样是 48（路由没把它夹回旧上限）");
		eqJson(qBoard48Body?.limits?.snap, [0, 48], "§Q HTTP：board 回显给卡片的 limits.snap 就是 0–48（卡片按它画刻度，两侧不可能各一份）");
		const qBoard49 = await fetch(`${qBase}${OUTPAINT_BOARD_ROUTE_PATH}?${qHead}&snap=49`);
		const qBoard49Text = await qBoard49.text();
		eq(qBoard49.status, 400, "§Q HTTP：board query 带 snap=49 仍 400（lenient 只兜「缺参」，不兜「越界值」—— 与 §O 同一那条边界）");
		has(qBoard49Text, "0–48", "§Q HTTP：board 那条 400 同样印新范围（预览路与直跑路给用户的范围必须一字不差）");
		qServer.closeAllConnections();
		await new Promise((qClose) => qServer.close(qClose));
	} finally {
		rmSync(qDir, { recursive: true, force: true });
	}
}

/* ---------------- §R 取图票密钥随数据目录活（1.0.0 t7 收 0.9.7 二轮未决项 ②-A）---------------- */
/* 旧口径：SOURCE_SIGN_SECRET = randomUUID() 只活在进程里 ⇒ 宿主/插件重启后卡片里那些取图 URL
   （原图预览、蒙版格）全部 403，真机现象就是「恢复之后蒙版格仍裂」。
   现在密钥住在 <数据目录>/.dsh-comfyui-source-sign-secret：重启后同一把 ⇒ 旧票仍验得过。
   票的安全面没动：仍绑 size+mtime（见 §L 那两枚「换文件票就废」的钉）。 */
{
	const rDir = mkdtempSync(joinPath(tmpdir(), "dsh-outpaint-R-"));
	const rQuiet = { log: () => {}, warn: () => {}, error: () => {} };
	try {
		const first = readOrCreateSourceSignSecret(rDir, { log: rQuiet });
		ok(/^[0-9a-f]{64}$/.test(first), `§R 首次生成是一把 64 位 hex —— 实得「${first}」`);
		const secretFile = joinPath(rDir, SOURCE_SIGN_SECRET_FILE);
		eq(existsSync(secretFile), true, "§R 密钥落到数据目录里那份文件（0.9.5 #19 之后数据目录不随升级蒸发 ⇒ 重启也还在）");
		eq(readFileSync(secretFile, "utf8").trim(), first, "§R 盘上那份就是本次在用的那份");
		eq(readOrCreateSourceSignSecret(rDir, { log: rQuiet }), first, "§R 再读一次（模拟重启后）拿到同一把 ⇒ 旧的取图 URL 不会因重启 403");
		/* 1.0.0 t15（t11 复核 T11-4）：这把钥匙泄出去 = 任何人都能伪造「这张图是这个文件的原样副本」那张凭证
		   （0.9.7 二轮 ②-A 那整块机制就是靠它签名的）。0600 在 Windows 上看不出差别（NTFS ACL 不理这个位，
		   本机没法行为级验证），所以这里钉的是【源码形状】：写那一发必须带 mode，而且模式挂在建目录那一发上 ——
		   `writeFileSync` 对【已存在】的文件不改权限，把它挂在 writeFileSync 上只是安慰剂。 */
		ok(/writeFileSync\(file, fresh, \{ encoding: "utf8", mode: 0o600 \}\)/.test(lRT), "§R 写密钥那一发带 mode 0o600（NAS/Linux/SMB 上别把这把钥匙摊给整机读）");
		ok(lRT.includes('writeFileSync(file, fresh, { encoding: "utf8" })') === false, "§R 这条路径只有一处落盘，旧的不带 mode 写法没有留在别处");
		/* 接线：注册时给了 dataDirOf ⇒ 默认签名用的就是盘上那把（不是进程随机那份）。
		   这一步把「读到了但没人用」那种假修挡在门外。注册必须排在下面那几段【之前】：
		   那几段会故意把密钥文件写坏，注册要是排在后面，读到的就是坏文件 ⇒ 另铸一把 ⇒
		   下面两枚「默认签名 == 盘上那把」会假红（本机实测过一次）。 */
		const rRoutes = [];
		registerOutpaintRoutes({ effect: (fn) => fn() }, { register: (r) => rRoutes.push(r) }, {
			wfStore: { get: () => null, graphOf: () => null },
			runOutpaint: async () => ({}),
			dataDirOf: () => rDir,
			log: rQuiet,
		});
		ok(rRoutes.length > 0, "§R 假 deps 下路由照常注册（这段测试没有改变注册契约）");
		const rStat = statSync(secretFile);
		eq(outpaintSourceSign(secretFile, rStat), outpaintSourceSign(secretFile, rStat, first), "§R 注册过 dataDirOf 之后，默认签名用的就是数据目录里那把 ⇒ 重启前后铸出的票一致");
		eq(outpaintSourceVerify(secretFile, rStat, outpaintSourceSign(secretFile, rStat, first)), true, "§R 用盘上那把铸的票，默认口径验得过");
		eq(outpaintSourceVerify(secretFile, rStat, "0000000000000000"), false, "§R 换一把钥匙之前，伪造签名照样验不过（持久化没有把门放宽）");
		/* 坏文件：不静默复用、也不许被覆盖（可能有人在对着那份查），但要 warn 说清旧票会失效。 */
		const rWarns = [];
		writeFileSync(secretFile, "not-a-secret-at-all");
		const repaired = readOrCreateSourceSignSecret(rDir, { log: { warn: (m) => rWarns.push(String(m)) } });
		ok(repaired !== first && /^[0-9a-f]{64}$/.test(repaired), "§R 内容不像密钥 ⇒ 重新生成一份，不复用坏值");
		ok(rWarns.some((m) => m.includes("不是 hex")), "§R 这种情况要 warn 并说清原因（不静默换钥匙）");
		eq(readFileSync(secretFile, "utf8").trim(), "not-a-secret-at-all", "§R 不覆盖那份坏文件（留给人查）");
		/* 写不进去 ⇒ 本轮照样给一把自洽的密钥，并 warn 说清「重启后会换」，不假装已修。 */
		const rBlocker = joinPath(rDir, "blocker.txt");
		writeFileSync(rBlocker, "i am a file");
		const rBlockedWarns = [];
		const blocked = readOrCreateSourceSignSecret(joinPath(rBlocker, "nested"), { log: { warn: (m) => rBlockedWarns.push(String(m)) } });
		ok(/^[0-9a-f]{64}$/.test(blocked), "§R 建不了目录也要给一把（不抛，插件不能因为一把钥匙起不来）");
		ok(rBlockedWarns.some((m) => m.includes("②-A")), `§R 写不进去要点名这是 ②-A 那条现象仍在（重启后旧票会失效），不许静默 —— 实得「${rBlockedWarns.join(" | ").slice(0, 200)}」`);
		/* 没给数据目录（离线套件的假 deps）⇒ 给一把临时的，不写盘也不 warn 刷屏。 */
		const rSilent = [];
		const ephemeral = readOrCreateSourceSignSecret(null, { log: { warn: (m) => rSilent.push(String(m)) } });
		ok(typeof ephemeral === "string" && ephemeral.length > 0, "§R 没给数据目录也照样给一把");
		eq(rSilent.length, 0, "§R 测试形状不刷 warn（那是别人的计数面）");
	} finally {
		rmSync(rDir, { recursive: true, force: true });
	}
}

console.log(`verify-outpaint-params: ${checks} 项检查，失败 ${failed} 项`);
process.exit(failed > 0 ? 1 : 0);
