#!/usr/bin/env node
/*
 * verify-0.9.11-retest.mjs — 0.9.11 复测反馈修复（t2）的回归套件
 * ─────────────────────────────────────────────────────────────────────────────
 * 复测来源：队长 2026-12-24 转来的 4 条复测反馈（① 精确描述后点「提交修改」无反应；② 内扩后成图仍与原图无关；
 * ③ 扩图卡片四组数值「档位切换」+ 选中目标宽高比后拖不动原图主体；⑥ 托盘过大图提示位置/文案/限制可绕过），
 * 根因在 docs/0.9.11-retest-recon.md，落地与裁定在 docs/0.9.11-retest-implementation.md。
 * 本套件钉的是【修复后的行为】，不是实现细节的复述；每条都注明它守哪条验收。
 *
 * 手法（沿用仓里既有夹具）：
 *   · 纯函数：按锚点把 client/index.js 的真实实现切出来求值（不复制粘贴第二份），断言真值表与数值基准；
 *   · 接线：对源码做形状断言（source-shape），只钉「这条链真的接上了」的最小必要，不拿它替代行为断言；
 *   · 服务端：直接 import lib/outpaint.js 的导出函数，用 tests/fixtures/outpaint-goohai-real.json 那张真图跑计划。
 * 运行：node tests/verify-0.9.11-retest.mjs （无网络、无 ComfyUI、无 DOM；退出码 0 = 全绿）
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
	OUTPAINT_PRECROP_INJECT_ID,
	OUTPAINT_RUN_FIELDS,
	detectOutpaintKit,
	planOutpaintGraph,
	resolveOutpaintGeometry,
	outpaintBandPads,
	outpaintBandAreaPx,
	GH_MASK_WHITE_FLOOR,
	OutpaintKitError,
} from "../lib/outpaint.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(join(HERE, "..", "client", "index.js"), "utf8");
const LIB_SRC = readFileSync(join(HERE, "..", "lib", "outpaint.js"), "utf8");

let pass = 0;
const fails = [];
const ok = (cond, label) => { if (cond) { pass += 1; } else { fails.push(label); } };
const eq = (got, want, label) => ok(Object.is(got, want) || JSON.stringify(got) === JSON.stringify(want), `${label} —— 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
const has = (text, needle, label) => ok(typeof text === "string" && text.includes(needle), `${label} —— 应在「${needle}」处命中，实得${typeof text === "string" ? `「${text.slice(0, 260)}」` : "（不是字符串）"}`);
const noHas = (text, needle, label) => ok(typeof text !== "string" || !text.includes(needle), `${label} —— 不应出现「${needle}」，实得「${String(text).slice(0, 200)}」`);
const section = (t) => console.log(`\n--- ${t} ---`);

/* 通用：从锚点切一段源码；找不到锚点直接算失败（防止改动把锚点弄丢后测试空跑）。 */
const slice = (startAnchor, endAnchor, label, include = true) => {
	const a = SRC.indexOf(startAnchor);
	if (a < 0) { ok(false, `切片起点锚点丢了：${label}`); return ""; }
	const b = endAnchor === null ? SRC.length : SRC.indexOf(endAnchor, a);
	if (b < 0) { ok(false, `切片终点锚点丢了：${label}`); return ""; }
	// 终点锚点【含进来】：切出来的段落要能直接被 new Function 求值（少了收尾的 }; 就是半截语法）。
	// 终点锚点是一行**函数头**时要 include=false，否则段落末尾挂着一个没体的签名，求值必炸。
	return include ? SRC.slice(a, b + endAnchor.length) : SRC.slice(a, b);
};
const countOf = (needle, from) => {
	const span = typeof from === "string" ? from : SRC;
	let n = 0;
	let i = span.indexOf(needle);
	while (i >= 0) { n += 1; i = span.indexOf(needle, i + needle.length); }
	return n;
};

/* ============================ §A 复测①：精确描述之后，提交这一发要真的能跑 ===================== */
section("§A1 inpaintSeedLayerOf：改写成功后【立刻】能拿回那层（不靠两次网络往返回捡）");

const seedSpan = slice("const inpaintSeedLayerOf = (savedData, exported, size) => {", "\n\t\t};", "inpaintSeedLayerOf");
const inpaintSeedLayerOf = seedSpan === "" ? null : new Function(`${seedSpan}\n\t\treturn inpaintSeedLayerOf;`)();
ok(typeof inpaintSeedLayerOf === "function", "inpaintSeedLayerOf 切出来可求值（复测① 那颗播种层工厂是真的实现）");
if (typeof inpaintSeedLayerOf === "function") {
	const size = { width: 1080, height: 1389 };
	// 服务端落盘回执带宽高 ⇒ 直接用它铸层（url 优先服务端那条取图票）
	const fromServer = inpaintSeedLayerOf({ url: "/comfyui/inpaint/mask?x=1", width: 1080, height: 1389 }, { dataUrl: "data:image/png;base64,AAA" }, size);
	eq(fromServer && fromServer.url, "/comfyui/inpaint/mask?x=1", "回执里有 url ⇒ 层用服务端那条（本地 dataUrl 只是兜底）");
	eq(fromServer && fromServer.width, 1080, "层的宽取回执值");
	eq(fromServer && fromServer.sizeMatch, true, "层与原图同尺寸 ⇒ sizeMatch=true（inpaintPaintLayerImage 才肯画它）");
	// 宽高只认【服务端落盘回执】那一份：手里的 dataUrl 没有可对账的宽高，铸不出就退回老路并解释
	const noDims = inpaintSeedLayerOf({ url: "/x", path: "/盘上/那张.png" }, { dataUrl: "data:image/png;base64,BBB", width: 1080, height: 1389 }, size);
	eq(noDims, null, "回执读不出宽高 ⇒ null（宁可退回老路说清楚，也不铺一层画不上/尺寸对不上的层）");
	const localOnly = inpaintSeedLayerOf({ path: "/盘上/那张.png" }, { dataUrl: "data:image/png;base64,CCC", width: 1080, height: 1389 }, size);
	eq(localOnly && localOnly.url, "data:image/png;base64,CCC", "回执只有路径、没有 url ⇒ 用手里那张 dataUrl 顶上，不等第二次取数");
	/* 本地那份是刚才按 size 画出来的 ⇒ 回执少那两个数也能按 size 铸层；只有【服务端那条】读不出宽高才不要。 */
	eq(inpaintSeedLayerOf({ path: "/盘上/那张.png" }, { dataUrl: "data:image/png;base64,DDD" }, size)?.url, "data:image/png;base64,DDD", "回执没宽高、走的是本地那份导出 ⇒ 宽高按 size 补（它本来就是照 size 画的）");
	eq(inpaintSeedLayerOf({ path: "/盘上/那张.png" }, { dataUrl: "data:image/png;base64,FFF" }, null), null, "原图尺寸也读不出 ⇒ null（本地那份也无从对齐，宁缺毋滥）");
	eq(inpaintSeedLayerOf({ url: "/x", width: 100, height: 200 }, null, size), null, "层尺寸与原图对不上 ⇒ null（inpaintPaintLayerImage 会跳过它 = 画布还是空的）");
	eq(inpaintSeedLayerOf(null, null, size), null, "两份都没有 ⇒ null");
	eq(inpaintSeedLayerOf({ url: "/x", width: 1080, height: 1389 }, null, null), null, "原图尺寸未知 ⇒ null（无法判断这一层铺不铺得上）");
	eq(inpaintSeedLayerOf({ url: "", width: "1080", height: 1389 }, { dataUrl: "data:image/png;base64,EEE" }, size)?.url, "data:image/png;base64,EEE", "url 是空串 ⇒ 不算有 url，退回手里那张 dataUrl（这一次不用再取数）");
}

section("§A2 接线：改写成功的「复制到新编辑区」那一段换成就地换层，不再清空 + 回捡");
const refineSpan = slice("const refineDescription = async () => {", "\n\t\t\t};", "refineDescription 全体");
ok(refineSpan.length > 4000, "refineDescription 切到位（复测① 那一段的接线断言靠它）");
has(refineSpan, "let seedLayer = null;", "改写前先声明 seedLayer（复制成功要把那一份当场装进画布）");
has(refineSpan, "seedLayer = inpaintSeedLayerOf(maskSaved.data, exported, size);", "seedLayer 由【刚落盘的回执 + 手里那份导出】铸出来");
has(refineSpan, "layersRef.current = seedLayer === null ? [] : [seedLayer];", "清空笔迹那一格同时把层装上（不是先清空再指望网络回捡）");
ok(SRC.includes("if (seedLayer === null) {") && SRC.includes("loadMaskLayer(seedLayer.url);"), "seedLayer 铸得出 ⇒ 直接 loadMaskLayer；只有铸不出才退回 boardTick 老路");
has(refineSpan.slice(refineSpan.indexOf("if (seedLayer === null) {")), "蒙版已复制到新的编辑区，但落盘回执里读不出它的宽高", "铸不出那一条要当场说出为什么退回老路（不静默）");
noHas(refineSpan.slice(0, refineSpan.indexOf("if (seedLayer === null) {")).split("copied === true")[1] || "", "setBoardTick((n) => n + 1)", "复制成功那段在 seedLayer 铸得出时不再 bump boardTick（不靠 GET 回捡）");

section("§A3 静默族拆干净：每个早退都要有看得见的说法");
for (const [needle, label] of [
	["这张卡的画板信息读不回来", "board GET 失败要有 note（以前只有 hover title，按钮永久禁用而看不出来）"],
	["那层历史蒙版的图取不回来", "loadMaskLayer 的 img.onerror 要有 note（以前静默把画布擦空）"],
	["历史蒙版读不回来", "回捡 GET 非 2xx 要有 note"],
	["读得到路径", "回捡里「有 path 但铸不出 url」那一支要有 note"],
	["历史蒙版这一发取数失败", "回捡 fetch reject 要有 note（以前 .catch(()=>{})）"],
	["这一发已经在提交", "submit 撞 busy 的静默 return 现在会说话（点着没反应最难查）"],
	["蒙版正在从库里重新播种", "按钮禁用时 title 写的是真实原因，不再一律「原图信息读取中」"],
]) {
	has(SRC, needle, label);
}
/* 这份文件是 CRLF ⇒ 跨行锚点必须连 \r 一起写，很容易踩空；这里两个锚点都落在同一行内，稳。 */
const submitSpan = slice('setNote("这一发已经在提交', "蒙版是空的（没有笔迹，也没有已播种的图层", "inpaint submit 头部");
ok(submitSpan.length > 400, "inpaint submit 头部切到位（busy 重入那条与强调行撤销那条都靠它）");
has(submitSpan, "setRefineFeedback(null);", "提交一入口就撤掉「要跑按「提交修改」」那行强调（禁用态下不能再喊一句做不到的话）");
ok(submitSpan.indexOf("setRefineFeedback(null);") > submitSpan.indexOf("这一发已经在提交"), "强调行在 busy 早退【之后】才撤（以前排在 setBusy 之后 ⇒ 前置条件挡住时那句话还挂着，用户照做又被挡）");
has(SRC, "蒙版是空的（没有笔迹，也没有已播种的图层），没有提交", "空白画布闸门那条 note 会把「盘上那份 ≠ 画布上这一格」说清，并给下一步（重新画 / 重开这张卡）");

section("§A4 ready 不再被一次刷新锁死：首次加载之后刷新在飞时按钮不该整枚禁用");
has(SRC, "const boardSettledRef = useRef(false);", "首次加载完成记在 ref 上（不是 draft）");
has(SRC, "const boardSettled = board.loading === false || boardSettledRef.current === true;", "boardSettled 的口径：首载之后刷新在飞也算已就绪");
ok(countOf("const ready = Boolean(size) && sourceReady === true && boardSettled", SRC) === 1, "ready 只有一份，且吃的是 boardSettled（不是 board.loading 裸判）");

/* ============================ §B 复测②：内扩之后成图里还得是那张原图 ========================= */
section("§B1 visual 档 + 有核心 ImageCrop ⇒ 上游预裁 + 画板只看到向外的带（不再双重裁）");

/* 主夹具 = 用户那份「Qwen2.1 无痕扩图」导出的真机 API 图（49 画板 → 24 GH_MaskCropV2 → 25 GH_CropRestore）。
   NOALPHA 那一支只删掉 #49.遮罩 ← #57 这根线：带就是遮罩，走得到那条空带护栏（不掺 alpha 取证那条岔路）。 */
const REAL = JSON.parse(readFileSync(join(HERE, "fixtures", "outpaint-goohai-real.json"), "utf8"));
const BOARD_ID = "49";
const clone = (o) => JSON.parse(JSON.stringify(o));
const boardOf = (kit) => kit.boards.find((b) => b.id === kit.boardId) ?? null;
const planOn = (graph, geometry, options = {}) => planOutpaintGraph(graph, detectOutpaintKit(graph), geometry, { keepKit: true, padColor: "#808080", ...options });
const geomOn = (graph, margins, source = { width: 1799, height: 701 }, snap = 16) => {
	const kit = detectOutpaintKit(graph);
	return resolveOutpaintGeometry({ margins, sourceWidth: source.width, sourceHeight: source.height, board: boardOf(kit), encoderClass: kit.encoderClass, snap }).geometry;
};

/* 截图3 那一发的口径：向内 左 -652、向外 右 +53 / 下 +515，缩放后原图块 1799×701，目标画布 1200×1216。
   这一组数就是用户卡片上打的那一份（快照里四边 -652/53/0/515、目标分辨率 1200×1216、吸附 16px）。 */
const mixed = { left: -652, right: 53, top: 0, bottom: 515 };
const visPlanGraph = clone(REAL);
const visKit = detectOutpaintKit(visPlanGraph);
eq([visKit.boardId, visKit.cropId, visKit.restoreId], [BOARD_ID, "24", "25"], "夹具里画板/裁剪/回填三个角色认得出来（GH 那条守恒链）");
const visGeometry = geomOn(visPlanGraph, mixed);
eq([visGeometry?.canvas?.width, visGeometry?.canvas?.height], [1200, 1216], "预览/内核同源的画布就是卡片上那两格（1799−652+53 × 701+515）");
const visPlan = planOn(visPlanGraph, visGeometry, { cropNodeReady: true });
eq(visPlanGraph[OUTPAINT_PRECROP_INJECT_ID]?.class_type, "ImageCrop", "visual 档这一趟在画板上游插了核心 ImageCrop（D6）");
const boardInputs = visPlanGraph[BOARD_ID].inputs;
eq([boardInputs["左"], boardInputs["右"], boardInputs["上"], boardInputs["下"]], [0, 53, 0, 515], "写进画板的四边必须全是 ≥0（向内那几条已经由预裁扣掉；再写负号 = 裁两次）");
ok(visPlan.notes.some((n) => n.includes("向内扩（visual 档）") && n.includes("复测②")), "回执点名这一档改走上游预裁，并写明以前那条老路为什么会把原图丢掉");
has(visPlan.cropFactor.note, "向外的那几条带", "混合内/外这一支仍按向外的带算 bbox（0.9.10 t23 的钉不破）");
has(visPlan.cropFactor.note, "不退回整画布兜底档", "混合内/外不退回整画布兜底（那条 = 整张重绘 = 复测② 的现场）");
has(visPlan.cropFactor.note, "已由上游核心 ImageCrop 预裁裁掉", "note 点名向内那几条是谁裁的（这次是插件预裁，不是画板自己裁）");
has(visPlan.cropFactor.note, "写进画板的四边", "note 把「请求的四边」和「写进画板的四边」分开讲（预裁之后画板看不到负号）");

section("§B2 退化带仍拒：全 0（拼不出任何一条向外的带）与 1–9px 的退化带 ⇒ 写图之前点名拒绝");
const noAlphaGraph = clone(REAL);
delete noAlphaGraph[BOARD_ID].inputs["遮罩"]; // 带就是遮罩：走得到那条空带护栏（不掺 alpha 取证的岔路）
let zeroErr = null;
try { planOn(noAlphaGraph, geomOn(noAlphaGraph, { left: 0, right: 0, top: 0, bottom: 0 }), { cropNodeReady: true }); } catch (e) { zeroErr = e; }
ok(zeroErr instanceof OutpaintKitError, "四边拼不出任何一条向外的带 ⇒ 提交前拒绝（空遮罩会被 GH 遮罩裁剪当成全白 ⇒ 裁框=整块画布 ⇒ 整张重绘，原图一个像素不留）");
has(zeroErr?.message ?? "", "一条带都拼不出来", "拒绝理由说的是「带为零」，不是含糊的「参数不对」");
// 1–9px 的退化带：内核按【面积】判（< GH_MASK_WHITE_FLOOR），不是按「有没有负号」判
const tinyGeo = geomOn(noAlphaGraph, { left: 0, right: 1, top: 0, bottom: 0 }, { width: 4, height: 3 }, 0);
let tinyErr = null;
try { planOn(noAlphaGraph, tinyGeo, { cropNodeReady: true }); } catch (e) { tinyErr = e; }
ok(tinyErr instanceof OutpaintKitError, "只向外 1px 的退化带（面积 3px < GH_MASK_WHITE_FLOOR=10）同样拒绝 —— 就是「1–9px 也拒」那条验收");
ok(outpaintBandAreaPx(outpaintBandPads(mixed), { width: 1200, height: 1216 }) >= GH_MASK_WHITE_FLOOR, "反证：截图3 的带（右 53 / 下 515）面积远大于 10 ⇒ 这条闸门不误伤它");

section("§B3 D2 所见即所得：被画板保底夹小的向内裁，必须报出 请求 / 生效 / 被夹掉 三个数");
const overKit = detectOutpaintKit(REAL);
const overResolve = resolveOutpaintGeometry({ margins: { left: -1200, right: 0, top: 0, bottom: 0 }, sourceWidth: 666, sourceHeight: 701, board: boardOf(overKit), encoderClass: overKit.encoderClass, snap: 16 });
const overNotes = [].concat(overResolve.notes ?? [], overResolve.geometry?.notes ?? []);
has(overNotes.join("\n"), "请求 -1200px", "被夹小的向内裁要点名请求值（以前只有节点偷偷夹，用户只看见数字自己变了）");
has(overNotes.join("\n"), "生效 ", "要点名生效值");
has(overNotes.join("\n"), "被夹掉 ", "要点名差值");
const budget = 666 - Math.ceil(666 * 0.1);
eq(overResolve.geometry?.padsPx?.left, -budget, "生效值 = 这一轴的向内裁上限（每轴保底 10% 原图），卡片与预览显示的就是它（D2）");

/* ============================ §C 复测③：四组数值是一套几何的四个显示，不是四个档位 ============= */
section("§C1 D4 基准（合成：原图块 969×624、吸附 16px）：目标宽 1200→1300 时每一格都说同一个数");
/* 求值用的是 client 里成对 marker 圈出的「常量 + 纯换算段」（无 DOM/React/window，tests/outpaint_form_fixture_test.cjs 同一手法）。
   以前这里按「扩图卡路由常量 → TTS 卡之前」切，那一段里含 React 组件与 class，new Function 必炸。 */
const geomSpan = slice("/* ---- 0.9.0 扩图卡 · 常量 + 纯换算段", "/* ---- /0.9.0 扩图卡 · 常量 + 纯换算段", "outpaint 常量 + 纯换算段", false);
ok(geomSpan.length > 20000, "outpaint「常量 + 纯换算段」切到位（D4 那组基准要整段求值）");
ok(!/\bh\(/.test(geomSpan) && !geomSpan.includes("window.") && !geomSpan.includes("React."), "这一段确实无 DOM/React/window（求值不是自欺）");
const api = geomSpan === "" ? {} : new Function(`${geomSpan}
		return {
			outpaintDistributeOf, outpaintRatioCanvasOf, outpaintRatioCanvasAreaOf, outpaintRatioCanvasRealOf,
			outpaintSnapCeilOf, outpaintCanvasFromPadsOf,
			outpaintGeomAdoptMpOf, outpaintGeomFromPadsOf, outpaintGeomFromCanvasOf, outpaintFitPadsOf,
			outpaintEquivalentOf, outpaintEquivalentRatioOf, outpaintPadPercentOf, outpaintPercentToPadOf,
			outpaintBodyDragOf, outpaintDragPatchOf, outpaintRunBodyOf, outpaintPreviewOf,
		};`)();
ok(typeof api.outpaintGeomFromCanvasOf === "function" && typeof api.outpaintGeomFromPadsOf === "function", "几何统一口径那两条工厂切出来可求值（真实现，不是第二份）");
/* 挪裁框默认值那颗在卡片偏好段（outpaintCardRestoreOf 之后），不在纯换算段 ⇒ 单独切一颗求值。 */
// 真实现是一行箭头函数（client/index.js:12535）⇒ 按整行切出来求值，不按函数体锚点切
const repositionLine = SRC.split("\n").find((line) => line.includes("const outpaintBodyRepositionDefaultOf = "));
ok(Boolean(repositionLine), "outpaintBodyRepositionDefaultOf 那一行还在（复测③ 默认翻态的判据就长在这一行上）");
const repositionDefaultOf = repositionLine ? new Function(`${repositionLine.trim()}\n\t\treturn outpaintBodyRepositionDefaultOf;`)() : null;
ok(typeof repositionDefaultOf === "function", "outpaintBodyRepositionDefaultOf 切出来可求值（复测③ 默认翻态那颗判据是真的实现）");

const base = { width: 969, height: 624 };
const fromCanvas = api.outpaintGeomFromCanvasOf(base, { width: 1300, height: 624 }, 16, []);
eq(fromCanvas?.canvas?.width, 1312, "打 1300、吸附 16px ⇒ 生效 1312（内核 snapCanvas(round:ceil) 同一口径）");
eq(fromCanvas?.canvas?.height, 624, "只改宽 ⇒ 高一动不动");
eq(fromCanvas?.pads?.left, 171, "左右边距按内核 distributePads 派生：左 = (1312−969)/2 下取整");
eq(fromCanvas?.pads?.right, 172, "奇数余数落右（与内核同一份算法，不是卡片自己抹的）");
eq([fromCanvas?.pads?.top, fromCanvas?.pads?.bottom], [0, 0], "这一轴没改 ⇒ 上下还是 0（不会出现「另一档」的值）");
eq(fromCanvas?.snapped, true, "被吸附过这件事本身要能被 UI 说出来");
eq(fromCanvas?.snapFrom, { width: 1300, height: 624 }, "snapFrom 留的是用户打的那个数（note 里要同时端出打的与生效的）");
eq(fromCanvas?.mp, 0.8, "改宽之后 MP 读数一起跟着动（不是「两数不变但无效」）；读的是【真实面积】1312×624=0.8187MP→0.8，"
	+ "不再被抬进滑条窗口下限 1MP（t5 F2：抬过一次，chip 一点面积就涨 22%，而且滑条读数与卡片画的画布说的不是同一个数）");
const fakePreview = { scaledSource: base, pads: fromCanvas?.pads, canvas: fromCanvas?.canvas };
const readout = api.outpaintEquivalentOf(fakePreview, { pads: fromCanvas?.pads });
eq(readout?.mp, 0.8, "卡片上那行等效读数与收养值共用一份口径（outpaintGeomAdoptMpOf）：真实面积 0.8MP，不是窗口值 1MP（t5 F2）");
eq(readout?.canvas, { width: 1312, height: 624 }, "读数行的画布 = 生效画布（所见即所得）");
eq(api.outpaintPadPercentOf(fakePreview, fromCanvas?.pads, "left"), 17.6, "外扩比例那一行读的是同一份 pads ⇒ 左 17.6%");
eq(api.outpaintPadPercentOf(fakePreview, fromCanvas?.pads, "right"), 17.8, "右 17.8%（171/969、172/969，不是另一套基准）");
eq(api.outpaintEquivalentRatioOf({ width: fromCanvas?.canvas?.width, height: fromCanvas?.canvas?.height }), "82:39", "等效整数比（1312×624 约到 82:39 —— 用户能看到自己那个比例并不是标准 chip）");
// 反向：从四边出发也必须派生同一份宽高（这才叫「联动」，不是各存一套）
const fromPads = api.outpaintGeomFromPadsOf(base, fromCanvas?.pads);
eq(fromPads?.width, 1312, "改四边 ⇒ 目标分辨率两格自动跟上（统一几何的正面）");
eq(fromPads?.height, 624, "另一轴守恒");
eq(fromPads?.pads, fromCanvas?.pads, "从四边推出来的四边一字不变（不是又抹了一次）");
const negPads = { left: -652, right: 53, top: 0, bottom: 515 };
const mixedGeom = api.outpaintGeomFromPadsOf(base, negPads);
eq([mixedGeom?.width, mixedGeom?.height], [969 - 652 + 53, 624 + 515], "含负边距时两格仍是【原图 + 四边】的守恒式（不会被哪一档吃掉）");

section("§C2 点 chip 只改形状不改面积（D3：面积只有 MP 滑条能显式改）");
const adopted = api.outpaintGeomAdoptMpOf({ width: 1632, height: 928 });
eq(adopted, 1.5, "16:9 @ 1.5MP 的画布收养回 1.5（chip 再点别的比例时面积不会跳到滑条上的陈旧值）");
// outpaintRatioCanvasOf 收的是 {w,h} 那个形状比（token→形状比那一步在卡片里，这里直接给比值）
const shapeOnly = api.outpaintRatioCanvasOf({ w: 4, h: 5 }, adopted);
ok(Math.abs(shapeOnly.width * shapeOnly.height - 1632 * 928) <= 0.06 * 1632 * 928, "换 4:5 之后面积仍在 1.5MP 的 6% 内（吸附取整带来的差）");
const staleDraftMp = 3;
const shapeFromStale = api.outpaintRatioCanvasOf({ w: 4, h: 5 }, staleDraftMp);
ok(shapeFromStale.width * shapeFromStale.height > 2.5e6, "负控：拿滑条上的陈旧 3MP 去算就会把面积抬到 3MP —— 正是复测③ 抱怨的跳变");
/* t5 F2（t3 复验）：面积落在滑条窗口 1–4MP 之外时，chip 仍旧守住面积，那一发改由 resolution 族表达。
   这组数就是 t3 报告里点名的那一格：969×624（0.605MP）点 4:3 —— 老口径按窗口夹成 1152×864（面积 +64.6%）。 */
const smallBase = { width: 969, height: 624 };
const smallAdopted = api.outpaintGeomAdoptMpOf(smallBase);
eq(smallAdopted, 0.6, "小画布的收养值是真实面积 0.6MP，不被抬进滑条窗口（t5 F2）");
const smallShape = api.outpaintRatioCanvasRealOf({ w: 4, h: 3 }, smallAdopted);
ok(smallShape !== null && Math.abs(smallShape.width * smallShape.height - 969 * 624) <= 0.08 * 969 * 624,
	`点 4:3 之后面积守住 0.605MP（实得 ${smallShape?.width}×${smallShape?.height} = ${smallShape ? (smallShape.width * smallShape.height / 1e6).toFixed(3) : "?"}MP，D3 的面积守恒`);
const windowedJump = api.outpaintRatioCanvasOf({ w: 4, h: 3 }, smallAdopted);
ok(windowedJump.width * windowedJump.height > 0.99e6,
	`负控：仍按窗口夹（老口径）就会把 0.605MP 抬到 ${windowedJump.width}×${windowedJump.height}=${(windowedJump.width * windowedJump.height / 1e6).toFixed(3)}MP —— t3 F2 报的就是这一格`);
const smallDraft = { mode: "targetRatio", ratio: "4:3", mp: smallAdopted, pads: { left: 0, right: 0, top: 0, bottom: 0 }, width: smallShape.width, height: smallShape.height, scale: 1, snap: 0, count: 1, prompt: "" };
const smallBody = api.outpaintRunBodyOf("/comfyui/outpaint/run", smallDraft, smallBase);
eq(smallBody.mode, "resolution", "面积在窗口外 ⇒ 这一发按 resolution 族提交：内核 ratio+mp 表达不了 <1MP（lib/outpaint.js:167 mpMin=1），窗口不放宽（队长裁定）");
eq([smallBody.width, smallBody.height], [smallShape.width, smallShape.height], "提交的就是卡片联动出来的那块画布 —— 预览上画的与真跑的是同一个数");
ok(!("mp" in smallBody) && !("ratio" in smallBody), "窗外那一发不带 ratio+mp（否则内核把面积夹回 1MP，卡片与成图又是两个数）");
ok(Object.keys(smallBody).every((key) => OUTPAINT_RUN_FIELDS.includes(key)), `窗外那一发的 body 键集合仍 ⊆ 服务端白名单：${Object.keys(smallBody).join(",")}`);
const kernelCanvas = resolveOutpaintGeometry({ width: smallShape.width, height: smallShape.height, sourceWidth: smallBase.width, sourceHeight: smallBase.height, snap: 0 })?.geometry?.canvas;
eq(kernelCanvas, { width: smallShape.width, height: smallShape.height }, "内核按 resolution 族真能开出这块 <1MP 画布（客户端预览与内核现势对拍 ⇒ resolution 这条路成立，不是客户端自说自话）");
const inWindowDraft = { ...smallDraft, ratio: "16:9", mp: 1.5, width: 1632, height: 928 };
const inWindowBody = api.outpaintRunBodyOf("/comfyui/outpaint/run", inWindowDraft, smallBase);
eq(inWindowBody.mode, "ratio", "窗口内那一发仍旧按 ratio+mp 上线 —— 三族提交体不收敛（D5），族切换只发生在窗外");
eq(inWindowBody.mp, 1.5, "窗口内的 mp 原样上线");
ok(!("width" in inWindowBody) && !("padsPx" in inWindowBody), "窗口内不带 width/padsPx（族切换没有误伤窗口内的档）");
has(SRC, "面积只有 MP 滑条", "chip 那行的 title 写明了这条口径（用户读得懂自己点的是什么：chip 改形状、滑条改面积）");
ok(SRC.includes("const ratioChipPatch = (token) => {") && SRC.includes("onClick: () => patch(ratioChipPatch(token)),"), "chip 真的走 ratioChipPatch（不是老那套只写 mode+ratio）");
const chipSpan = slice("const ratioChipPatch = (token) => {", "\n\t\t};", "ratioChipPatch");
has(chipSpan, "outpaintGeomAdoptMpOf(", "ratioChipPatch 先收养面积（行为接线的最小必要）");
has(chipSpan, "outpaintGeomFromCanvasOf(", "ratioChipPatch 用统一工厂 ⇒ 四边/宽高一起算，不是只换 mode");
has(chipSpan, "outpaintRatioCanvasRealOf(", "chip 用的是【不按窗口夹】的那一枚算画布（t5 F2 面积守恒的接线点）");
has(SRC, "const outpaintRatioCanvasAreaOf = (aspect, areaPx) => {", "面积窗口从 ratioCanvas 里拆出来了（窗口内 = 内核同式、窗外 = 真实面积两枚包装共用一份算法）");
	has(SRC, "生效面积在窗外时，这一发按「目标分辨率」族提交同一块画布", "MP 滑条那句提示把窗外怎么办说清了（读数诚实 + 不放宽窗口的口径写在界面上）");

section("§C2b 预览与提交体同一个数（t6 F7：<1MP 不被 MP 滑条窗口放大、>4MP 不被压小）");
ok(typeof api.outpaintPreviewOf === "function", "outpaintPreviewOf 也在那段「常量 + 纯换算段」里 ⇒ 这里调的是真预览实现，不是第二份");
/* 卡片上点 chip 之后 draft 里的四边就是这么写进去的（ratioChipPatch → geom 工厂）⇒ 拿同一份 pads 喂预览，
   预览再算一次必须得到同一份，否则「固定像素那一行显示的」与「框里画的」又是两个数。 */
const smallGeom = api.outpaintGeomFromCanvasOf(smallBase, smallShape, 0, []);
const smallDraft2 = { ...smallDraft, pads: smallGeom.pads };
const smallPreview = api.outpaintPreviewOf(smallBase, smallDraft2, null);
ok(smallPreview !== null && smallPreview.canvas, "0.6MP 的 targetRatio 档预览算得出来（老口径这一步会被窗口夹）");
eq([smallPreview.canvas.width, smallPreview.canvas.height], [Number(smallBody.width), Number(smallBody.height)],
	"F7 正例：预览画布 == 提交体的 width/height（老口径这里会画成 1152×864=0.995MP，成图却是 0.6MP 那块 ⇒ 卡片与成图两个数）");
eq(smallPreview.pads, smallDraft2.pads, "预览的四边 == draft 里那四格显示的同一份（同一个数写在四个显示位上，不是四套基准）");
eq(smallPreview.canvas, { width: smallShape.width, height: smallShape.height }, "预览没有被抬进滑条窗口下限（<1MP 保持 <1MP）");
const inWindowPreview = api.outpaintPreviewOf(smallBase, { ...smallDraft2, ratio: "4:5", mp: 1.5, width: null, height: null }, null);
eq([inWindowPreview?.canvas?.width, inWindowPreview?.canvas?.height], [1088, 1376],
	"窗内负控：1.5MP 点 4:5 仍旧走与内核 ratioCanvas 同式的那一枚（1088×1376）—— 族切换没有把窗口内的档也改路");
const bigShape = { width: 2560, height: 2048 };
const bigAdopted = api.outpaintGeomAdoptMpOf(bigShape);
eq(bigAdopted, 5.2, "收养读数就是真实面积 5.2MP（不被压回滑条上限 4）");
const bigGeom = api.outpaintGeomFromCanvasOf(smallBase, bigShape, 0, []);
const bigDraft = { mode: "targetRatio", ratio: "5:4", mp: bigAdopted, pads: bigGeom.pads, width: bigShape.width, height: bigShape.height, scale: 1, snap: 0, count: 1, prompt: "" };
const bigBody = api.outpaintRunBodyOf("/comfyui/outpaint/run", bigDraft, smallBase);
eq(bigBody.mode, "resolution", ">4MP 也换 resolution 族表达：内核 ratio+mp 会把面积压回 4MP（lib/outpaint.js mpMax=4）");
const bigPreview = api.outpaintPreviewOf(smallBase, bigDraft, null);
eq([bigPreview?.canvas?.width, bigPreview?.canvas?.height], [Number(bigBody.width), Number(bigBody.height)],
	"F7 正例（另一侧）：>4MP 时预览画布 == 提交体的 width/height，没被压成 4MP 那块");
ok(bigPreview?.canvas?.width === bigShape.width && bigPreview?.canvas?.height === bigShape.height, ">4MP 预览保持 2560×2048 那块（长边仍在 64–4096 之内，不触发内核那一步分摊）");
ok(Object.keys(bigBody).every((key) => OUTPAINT_RUN_FIELDS.includes(key)), `>4MP 那一发的 body 键集合仍 ⊆ 服务端白名单：${Object.keys(bigBody).join(",")}`);
has(SRC, "预览与提交体【同一条族规则】", "预览那一段的注释写明了它与提交体共用一条族规则（以后谁改一族必须同时红这格）");

section("§C3 目标分辨率那一格：输入中途不折叠，Enter/失焦才派生（1 / 13 / 130 不能被当成数字）");
has(SRC, 'commit: (value) => patchSide("width", value, true)', "目标宽那格带 final 提交");
has(SRC, 'commit: (value) => patchSide("height", value, true)', "目标高那格带 final 提交");
const patchSideSpan = slice("const patchSide = (key, value, final) => setDraft((current) => {", "\n\t\t\t});", "patchSide");
has(patchSideSpan, "outpaintGeomFromCanvasOf(", "final 那一支走统一工厂（派生四边 + 另一轴）");
ok(patchSideSpan.indexOf("outpaintGeomFromCanvasOf(") > patchSideSpan.indexOf("final !== true"), "输入中途（final !== true）只写这一格，不提前派生（打 1 / 13 / 130 不会被当成数字折掉负边距）");
has(patchSideSpan, "这不是丢边距，是吸附格点", "被吸附时当场说清「打的 1300 → 生效 1312」为什么不是丢边距（D4 要求 UI 解释 +6）");

section("§C4 选中目标宽高比之后，按住原图主体要能挪裁框（复测③ 的拖不动）");
eq(repositionDefaultOf === null ? "切不出来" : repositionDefaultOf(null), true, "没有快照 ⇒ 默认打开（新卡片拖主体 = 挪裁框）");
eq(repositionDefaultOf === null ? "切不出来" : repositionDefaultOf({}), true, "旧快照里没这个键 ⇒ 默认打开（不把老卡片退回成拖不动）");
eq(repositionDefaultOf === null ? "切不出来" : repositionDefaultOf({ reposition: true }), true, "快照里写的是开 ⇒ 开");
eq(repositionDefaultOf === null ? "切不出来" : repositionDefaultOf({ reposition: false }), false, "用户显式关掉 ⇒ 尊重（但刷新后回到打开，见实现文档那条登记）");
const dragPreview = { scaledSource: base, pads: { left: 120, right: 120, top: 10, bottom: 10 } };
const moved = api.outpaintBodyDragOf(dragPreview, "targetRatio", { x: 40, y: 0 }, 8, {}, true);
ok(moved !== null, "targetRatio 档 + 挪裁框打开 ⇒ 按原图主体真的能挪（以前这里直接 return null）");
eq(moved?.patch?.pads.left + moved?.patch?.pads.right, 240, "挪裁框守恒：每轴两条边之和不变（= 目标画布一个像素没动）");
eq(moved?.patch?.pads.left, 160, "位移 40px 落在 snap=8 的格点上：左 120 → 160");
eq(moved?.patch?.pads.right, 80, "对侧同步让出 40：右 120 → 80（这就是「裁框在原图里挪」，不是平移视角）");
eq(moved?.patch?.pads.top + moved?.patch?.pads.bottom, 20, "没拖的那一轴一字不动");
const routed = api.outpaintDragPatchOf("body", "targetRatio", dragPreview, { mode: "targetRatio" }, moved, {});
eq(routed?.patch?.mode, "pixels", "挪完把控件表切到「固定像素」（四边才是这次真正改的东西）");
eq(routed?.switched, true, "切档要能被 UI 说出来（dragNotice 那一行）");
const offRoute = api.outpaintBodyDragOf(dragPreview, "targetRatio", { x: 40, y: 0 }, 8, {}, undefined);
eq(offRoute, null, "负控：显式关掉的语义仍在（纯函数那一层不动 0.9.3 ② 的老口径）");
has(SRC, '"data-outpaint-reposition"', "「挪裁框」那颗开关仍在卡片上（默认打开 ≠ 把选择权拿走）");

/* ============================ §D 复测⑥：过大图提示的位置、文案、以及闸门绕不过 ================== */
section("§D1 文案逐字、无按钮、挂在这张图的灯箱与卡片上");
const t6Span = slice("/* ---- 0.8.6 t6 缩略副本共用能力上提", "/* ---- /0.8.6 t6 缩略副本共用能力上提（BUG5） ---- */", "0.8.6 t6 段");
const dragSpan = slice("/* ---- 0.7.1 需求⑦ drag-shrink helpers", "/* ---- /0.7.1 需求⑦ drag-shrink helpers ---- */", "0.7.1 drag-shrink 段");
/* 注入的两枚桩必须照真实现的【返回值口径】：assetThumbSrcOf 没有副本时返回 null（不是空串），
   assetOriginPathOf 拿的是行上的 path。桩写错会让闸门在第一道就放行，整节空跑。 */
const assetApi = t6Span === "" || dragSpan === "" ? null : new Function("INLINE_THUMB_PENDING_NOTE", "assetThumbSrcOf", "assetOriginPathOf", "ASSET_THUMB_SRC_ROUTE", "console", "document", `${dragSpan}
		${t6Span}
		return {
			dragItemTooLarge, dragImageLimitBytes, dragImagePixelLimit, dragImageDimensionLimit,
			assetDragGateOf, assetDragGuardPropsOf, assetDragActionGateOf, assetDragFactsKnownOf,
			ASSET_OVERSIZE_NOTE, ASSET_DRAG_MEASURING_NOTE, ASSET_OVERSIZE_NOTICE_MS,
			assetOversizeNoticeBox, assetOversizeNoticeOf, assetOversizeNoticePublish,
		};`)("", (item) => (item && typeof item.thumbSrc === "string" && item.thumbSrc !== "" ? item.thumbSrc : null), (item) => (item && typeof item.path === "string" ? item.path : ""), "/comfyui/assets/thumb", console, { addEventListener() { }, removeEventListener() { } });
ok(assetApi !== null, "asset 拖动闸门切出来可求值（真实现）");
if (assetApi) {
	const USER_TEXT = "图片尺寸过大，拖入对话框输入会被DeepSeek Harness压缩。已将文件路径复制到剪贴板，在对话框中Ctrl+V粘贴使用这张图片";
	eq(assetApi.ASSET_OVERSIZE_NOTE, USER_TEXT, "⑥ 文案逐字照用户那句（不是插件自己另写一句）");
	ok(!/[「」]/.test(assetApi.ASSET_OVERSIZE_NOTE), "提示句里没有引号套嵌、没有按钮文案（用户要求「不再有复制/知道了」）");
	ok(assetApi.ASSET_OVERSIZE_NOTICE_MS >= 6000 && assetApi.ASSET_OVERSIZE_NOTICE_MS <= 8000, `提示自动消退窗口落在 6–8s（实得 ${assetApi.ASSET_OVERSIZE_NOTICE_MS}ms，D7：不设常驻角标）`);
	// 行形状照 lib/assets.js 的 assetRow：kind/size/width/height/path；limits 照宿主 composer 那三把尺子的键名
	const big = { kind: "image", name: "big.png", path: "C:\\assets\\big.png", size: 9_000_000, width: 6000, height: 6000 };
	const limits = { maxImageBytes: 4_000_000, maxImagePixels: 4_000_000, maxImageDimension: 4096 };
	const noticeBox = assetApi.assetOversizeNoticeBox;
	noticeBox.byPath.clear();
	const noThumb = () => ({ tried: new Set(), within: new Set(), busy: false });
	const gate = assetApi.assetDragGateOf(big, limits, noThumb());
	eq(gate.block, true, "超限又没有现成副本 ⇒ 拦（D8：不把 raw 原图放进这次拖拽）");
	eq(gate.note, USER_TEXT, "拦下的理由就是那句用户文案（灯箱上那行 = 同一个字符串，不是另一套话）");
	/* t5 F1（t3 复验的高危项）：这一支被 render 路径反复求值（托盘 tile / turn-tail tile / 灯箱理由行），
	   上一版把发布写在闸门里 ⇒ 每次渲染都发布 + notify + setState ⇒ 再渲染，7s 的自动消退永远在续期。
	   现在闸门【只判断、不发布】；发布只发生在用户真的起手拖那一刻（onDragStart 被 preventDefault 的那一发）。 */
	eq(noticeBox.byPath.size, 0, "t5 F1：闸门自己【不发布】提示（渲染路径每帧都会调它，在这里发布就是 render→publish→setState→render 打圈）");
	assetApi.assetDragGateOf(big, limits, noThumb());
	assetApi.assetDragGateOf(big, limits, noThumb());
	assetApi.assetDragActionGateOf(big, "lightbox");
	eq(noticeBox.byPath.size, 0, "t5 F1 负控：渲染路径连调三次（含灯箱那条走 assetDragActionGateOf 的路由）仍然不发布、不给提示续期");
	const guard = assetApi.assetDragGuardPropsOf(big, limits, noThumb(), "card");
	eq(noticeBox.byPath.size, 0, "t5 F1：还没按下 onDragStart ⇒ 依旧不发布（挂 props 不是发布点）");
	let prevented = false;
	guard.onDragStart?.({ preventDefault: () => { prevented = true; }, dataTransfer: { setData() { }, setDragImage() { } }, currentTarget: { getAttribute: () => "", querySelector: () => null } });
	eq(prevented, true, "拦下的那一发 onDragStart 必须 preventDefault（提示出现与否都不改变这一点 = D8 不可绕过）");
	ok(noticeBox.byPath.has(big.path), "用户真的起手 ⇒ 事件那一路才发布，而且按【这张图的 path】建键（挂在这张图的卡片 meta 与灯箱上）");
	ok(assetApi.assetOversizeNoticeOf(noticeBox, big.path, Date.now()) !== null, "发布后按 path 读得到（无按钮，靠时间自动消退）");
	ok(assetApi.assetOversizeNoticeOf(noticeBox, big.path, Date.now() + assetApi.ASSET_OVERSIZE_NOTICE_MS + 1) === null, "过期后读不到（不需要用户点「知道了」）");
	noticeBox.byPath.clear();
	const again = assetApi.assetDragGateOf(big, limits, noThumb());
	eq(again.block, true, "负控：提示消退之后闸门照样拦（提示不参与闸门，绕不过去）");
	eq(noticeBox.byPath.size, 0, "t5 F1：消退掉的 key 不会被后面的渲染写回来（这一发是真的收干净了）");
	// 尺寸未知 / 上限读不出 ⇒ 也不放行（以前这两支直接放行 raw 原图）
	eq(assetApi.assetDragGateOf({ kind: "image", name: "x.png", path: "C:\\a\\x.png", size: 9_000_000 }, limits, noThumb()).note, assetApi.ASSET_DRAG_MEASURING_NOTE, "宽高发不出 ⇒ 按 measuring 拦，不放原图");
	eq(assetApi.assetDragGateOf(big, null, noThumb()).note, assetApi.ASSET_DRAG_MEASURING_NOTE, "宿主上限读不出 ⇒ 也不放行（以前 limits null 整条闸门失效）");
	eq(assetApi.assetDragGateOf({ ...big, thumbSrc: "/comfyui/assets/thumb?x" }, limits, noThumb()).block, false, "已有合格副本 ⇒ 放行副本（这条不受过大提示影响）");
	eq(assetApi.assetDragGateOf({ kind: "file", name: "note.txt", path: "C:\\a\\note.txt", size: 9_000_000 }, limits, noThumb()).block, false, "非图片不按图片尺寸闸拦");
	ok(assetApi.assetDragFactsKnownOf({ kind: "image", size: 9_000_000 }, limits) === false, "assetDragFactsKnownOf：给了字节上限却没尺寸 ⇒ 事实不全（别按「没超限」放行）");
	ok(assetApi.assetDragFactsKnownOf({ kind: "image", size: 10, width: 6000, height: 6000 }, limits) === true, "事实齐全 ⇒ true");
	eq(typeof guard.onDragStart, "function", "闸门给的是同一个 onDragStart（内联/托盘/灯箱共用同一判定）");
	ok(countOf("assetOversizeNoticePublish(assetOversizeNoticeBox", SRC) === 1, "t5 F1：全文件只有一处发布点 = onDragStart 那一路（渲染路径里没有第二处；盒子自己的定义不算调用）");
}

section("§D2 面板接线：两处挂载（卡片 meta + 灯箱），且提示子树里没有按钮");
ok(countOf('"data-asset-oversize-note": "card"', SRC) === 1 && countOf('"data-asset-oversize-note": "lightbox"', SRC) === 1, "过大图提示挂在【这张图的卡片 meta 与灯箱】各一处（不再钉在资源管理器顶部）");
const noticeRenderSpan = slice('"data-asset-oversize-note": "card"', "ASSET_OVERSIZE_NOTE,", "卡片那处挂载（多行写法：尾行是那句加逗号）");
noHas(noticeRenderSpan, "h(\"button\"", "卡片那处提示里没有按钮（用户要求去掉复制/知道了）");
has(noticeRenderSpan, "ASSET_OVERSIZE_NOTE", "挂载点直接印那句用户文案");
has(SRC, "assetOversizeNoticeSubscribe(assetOversizeNoticeBox", "面板订阅了提示盒子（发布即重渲染，不靠轮询）");

section("§D3 路径引用那一行降为低调副行：短句可见、长句进 title、7 秒自动收");
const t5Span = slice("/* ---- 0.9.11 t5 原图路径引用（A 方案", "/* ---- /0.9.11 t5 原图路径引用 ---- */", "0.9.11 t5 段");
const pathRefApi = t5Span === "" ? null : new Function("console", "document", "navigator", "fileBaseOf", "assetRawSrcOf", "ASSET_THUMB_SRC_ROUTE", "assetOriginPathOf", "assetThumbSrcOf", `${t5Span}
		return { assetPathRefShownOf, assetPathRefRowTextOf, ASSET_PATH_REF_ROW_MS, assetPathRefPublish, assetPathRefBox };`)(console, { addEventListener() { }, removeEventListener() { } }, { clipboard: { writeText: async () => { } } }, (p) => String(p).split(/[\\/]/).pop(), (p) => `/comfyui/assets/raw?path=${encodeURIComponent(p)}`, "/comfyui/assets/thumb", (r) => r?.path ?? "", () => "");
if (pathRefApi) {
	eq(pathRefApi.ASSET_PATH_REF_ROW_MS, 7000, "路径引用那行也是 7 秒收（与过大提示同一消退窗口，不留常驻条）");
	// 真实现的引用条目用 `kind` 分流（armed / copied / failed），长说明留在 note 里进 title
	eq(pathRefApi.assetPathRefShownOf({ kind: "copied", stamp: 1000, note: "长句" }, 1000 + 6999, pathRefApi.ASSET_PATH_REF_ROW_MS) !== null, true, "窗口内仍显示");
	eq(pathRefApi.assetPathRefShownOf({ kind: "copied", stamp: 1000, note: "长句" }, 1000 + 7000, pathRefApi.ASSET_PATH_REF_ROW_MS), null, "到点自动不显示（不需要点「知道了」）");
	has(pathRefApi.assetPathRefRowTextOf({ kind: "copied", note: "很长的一句，还带 Ctrl+V 和删掉芯片的说明" }), "Ctrl+V", "可见行是短句（长句挪进 title）");
	eq(pathRefApi.assetPathRefRowTextOf({ kind: "copied", note: "很长的一句" }).length <= 40, true, "看得见那一行不超过一行（复测⑥「文字过长」）");
	noHas(pathRefApi.assetPathRefRowTextOf({ kind: "copied", note: "把它从输入框删掉" }), "把它从输入框删掉", "短句里不再塞那段使用说明");
	eq(pathRefApi.assetPathRefRowTextOf({ kind: "degraded", note: "剪贴板这条路走不通，路径还在这行里" }), "剪贴板这条路走不通，路径还在这行里", "degraded 那种直接把服务端那句端出来（不藏）");
} else {
	ok(false, "0.9.11 t5 段切不出来 ⇒ 路径引用那行的断言没法跑");
}

/* ============================ §E 反向护栏：修复没把别的口径带跑 ================================= */
section("§E 负控与不变量");
ok(LIB_SRC.includes("const writePads = boardPads ?? pads;"), "服务端：写画板用的是预裁后的那份四边（双重裁的负控，lib/outpaint.js）");
ok(LIB_SRC.includes("if (preCrop === null && PAD_KEYS.some((key) => Number(pads?.[key]) < 0))"), "服务端：缺预裁节点那一条【必须印出来】的退路风险 note");
ok(LIB_SRC.includes("variantUsesPreCrop(variant, options)"), "服务端：visual 档的预裁门（D6）在，不是只给 core-pad 用那份");
ok(countOf("逐像素守恒", SRC) >= 1, "蒙版档那句「逐像素守恒」仍在客户端（0.9.11 R2 的口径没被这轮改动回退掉）");
noHas(slice("const ratioChipPatch = (token) => {", "\n\t\t};", "chip"), "mode: \"resolution\"", "点 chip 不会顺手把用户切到「目标分辨率」档（不制造档位切换）");
ok(countOf("if (reposition === true) snap.reposition = true", SRC) === 1, "快照写键口径仍是 0.9.11 R3 那一份（改动没顺手把持久化格式换掉）");

if (fails.length === 0) {
	console.log(`\nALL PASS — verify-0.9.11-retest: ${pass} assertions, 0 failed`);
	process.exit(0);
}
console.log(`\nFAILED ${fails.length}:`);
for (const f of fails) console.log(`  ✗ ${f}`);
console.log(`（通过 ${pass} 条）`);
process.exit(1);
