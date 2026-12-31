#!/usr/bin/env node
/*
verify-0.9.10-inpaint-canvas.mjs — 0.9.10 需求⑤ + 需求⑥（recon R5 / R6）：局部重绘编辑画布的【滚轮隔离】与【右键拖拽提示行】的源码形钉。

为什么要有这份钉（docs/0.9.10-recon.md:208-235）：
  R5 —— 滚轮缩放原先挂在视口的 React 合成 wheel 属性上，而合成 wheel 在文档根上是 passive 注册的：
        passive 监听里 preventDefault() 无效 ⇒ 用户滚轮一缩放，整条会话也顺手往下滚一屏。
        修法是在视口元素上挂【原生】监听、显式把 passive 关成 false，才有权挡默认滚动。
  R6 —— 视口刻意不印说明文字（0.9.6 起就是这条口径），用户点名要「按住鼠标右键拖拽画布」这一行，
        位置在画布【上方】；右键拖拽平移本身早就实现了（beginPan / onContextMenu），本条一行没动它。

钉法纪律（沿用本仓库既有套件的三条：存在性 / 次数 / 出处，不锁措辞）：
  - 只钉「结构形状」：注册调用、cleanup、handler 里该调的三件事、提示行文案与位置。
  - 切片范围与两份挂载级套件一致：从 INPAINT_FORM_NODE_KIND 到「// Fiber-level service dependency:」，
    也就是局部重绘卡片那一段。client/index.js 里另有一张画布卡片也写 beginPan / preventDefault，
    全局计数会把那张一起数进来（实测 beginPan 全文件 2 次、preventDefault 判空 4 次），
    所以凡是「卡片里恰好一处」的断言都必须在 REGION 内数，不能拿全文件数 —— 这一点本身就是这份钉的存在理由之一。
  - 负控比正控更重要：`onWheel` 在 client/index.js 里必须【零命中】。合成属性与原生监听并存时，
    原生监听在元素上 stopPropagation ⇒ React 委托在根上收不到，那条合成路径一辈子不响（死代码）；
    一旦哪天漏了 stopPropagation 又会变成「一次滚轮缩两格」。单一来源是硬要求，不是风格偏好。
  - 本文件只管【源码形】。渲染级行为（监听真的被挂上 / 真的只有一条 / 派发滚轮后视图变、readout 变）
    由 verify-0.9.6-inpaint-editor.mjs 与 verify-0.9.7-inpaint-editor.mjs 的挂载级夹具负责；
    §7 反过来跟它们对表：那两个夹具要是退回 fire(node,"onWheel")，这里当场红。
  - §6 自变异：把修好的几条各改坏一次，验证上面的针真的会红（不是摆设）。
*/

import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const SRC = readFileSync(join(ROOT, "client", "index.js"), "utf8");
const SUITE6 = readFileSync(join(ROOT, "tests", "verify-0.9.6-inpaint-editor.mjs"), "utf8");
const SUITE7 = readFileSync(join(ROOT, "tests", "verify-0.9.7-inpaint-editor.mjs"), "utf8");

let checks = 0;
let failed = 0;
const ok = (cond, label) => {
	checks += 1;
	if (!cond) {
		failed += 1;
		console.log(`FAIL: ${label}`);
	}
};
const countOf = (haystack, needle) => haystack.split(needle).length - 1;
const has = (haystack, needle, label) => ok(countOf(haystack, needle) >= 1, `${label}（要含「${needle}」）`);
const section = (title) => console.log(`\n--- ${title} ---`);

/* ---------- 锚点与切片（做成函数，§6 的自变异要拿同一批针去跑改坏的源码副本） ---------- */
const REGION_START = 'const INPAINT_FORM_NODE_KIND = "comfyui-inpaint-form";';
const REGION_END = "// Fiber-level service dependency:";
const APPLY_HEAD = "const applyWheelZoom = (event) => {";
const LAYOUT_PICK = "const wheelLayoutEffect = React.useLayoutEffect || useEffect;";
const ATTACH_HEAD = "wheelLayoutEffect(() => {";
const GUARD_EL = 'if (!el || typeof el.addEventListener !== "function") return undefined;';
const HANDLER_HEAD = "const onViewportWheel = (event) => {";
const PD_LINE = 'if (typeof event.preventDefault === "function") event.preventDefault();';
const SP_LINE = 'if (typeof event.stopPropagation === "function") event.stopPropagation();';
const ADD_CALL = 'el.addEventListener("wheel", onViewportWheel, { passive: false });';
const CLEANUP_HEAD = "return () => {";
const REMOVE_CALL = 'if (typeof el.removeEventListener === "function") el.removeEventListener("wheel", onViewportWheel);';
const EFFECT_TAIL_ANCHOR = "const zoomBy = (direction) => {";
const HINT_TEXT = "按住鼠标右键拖拽画布";
const HINT_ATTR = '"data-inpaint-hint": "pan"';
const VIEWPORT_ATTR = '"data-inpaint-viewport": "1"';
const LAST_SLIDER = '"data-inpaint-readout": "previewOpacity"';

const regionOf = (src) => {
	const a = src.indexOf(REGION_START);
	const b = a >= 0 ? src.indexOf(REGION_END, a) : -1;
	return a >= 0 && b > a ? src.slice(a, b) : "";
};
const effectBody = (src) => {
	const region = regionOf(src);
	const a = region.indexOf(ATTACH_HEAD);
	const b = a >= 0 ? region.indexOf(EFFECT_TAIL_ANCHOR, a) : -1;
	return a >= 0 && b > a ? region.slice(a + ATTACH_HEAD.length, b) : "";
};
/* handler 体 = 从 onViewportWheel 那行到注册调用之前（不必数 tab）。 */
const handlerBody = (src) => {
	const body = effectBody(src);
	const a = body.indexOf(HANDLER_HEAD);
	const b = a >= 0 ? body.indexOf(ADD_CALL, a) : -1;
	return a >= 0 && b > a ? body.slice(a, b) : "";
};
const hintBlock = (src) => {
	const region = regionOf(src);
	const a = region.indexOf(HINT_ATTR);
	const b = a >= 0 ? region.indexOf(VIEWPORT_ATTR, a) : -1;
	return a >= 0 && b > a ? region.slice(a, b) : "";
};
/* 在 from 之后剪掉 needle（全文件里同名片段可能出现在别的卡片，必须定点剪）。 */
const cutAfter = (src, needle, from) => {
	const i = src.indexOf(needle, from);
	return i < 0 ? null : src.slice(0, i) + src.slice(i + needle.length);
};

const pinApplyHead = (src) => countOf(regionOf(src), APPLY_HEAD) === 1;
const pinLayoutPick = (src) => countOf(src, LAYOUT_PICK) === 1;
/* 0.9.11 复测②（docs/0.9.x-backlog.md:45「扩图画布内滚轮期望只缩放视图、不滚动会话；复用局部重绘的滚轮捕获逻辑」）：
   自 0.9.10 之后，client/index.js 里【元素级】非 passive wheel 注册从一处变成两处 ——
   局部重绘视口（onViewportWheel，本套件钉的那一条）+ 扩图画布（onCanvasWheel，0.9.11 复测② 新加、照搬同一对写法）。
   这里把「恰好一处」的口径改成「视口这一处仍然恰好一处 + 全文件两处、且两处都是元素级」：
   本条需求真正的不变量从来不是【全文件只注册一次 wheel】，而是【只挂在画布元素上、window/document 上一处都不挂】
   ⇒ 画布外的滚轮照旧滚会话。window / document 那两枚负控一字未松（下面 §2/§5 都还在数）。
   改动逐条披露：pinNonPassiveAttach / pinElementScoped / removeEventListener 计数 / GUARD_EL 计数 / §5 的 MINE 名单。 */
/* 1.0.3 T6a（t5 需求④ 对比视图）再加一处：对比框 handleBoxWheel（client/index.js:21703 声明、:21718 注册、
   :21719 摘证，挂在 boxRef 那枚元素上）。本 suite 的口径是【全文件计数】⇒ 这一处必须一起数进来：
   addEventListener("wheel" 两处→三处、removeEventListener("wheel" 两处→三处、{ passive: false } 字面按代码数两处→三处。
   真正的不变量一字未松：window / document 上仍零处（§2/§5 那两条负控原样在），且 §5 的外来行白名单只多这一枚
   handler 名；§6 自变异①-⑥ 全部照旧会红（下面已复跑）。对比区不做滚轮【缩放画布内容】以外的其它事：它跟视口/扩图
   一样是「元素级 + 非 passive + preventDefault」，所以归本套件数，不该另开一份只数两处的口径。 */
const WHEEL_OUTPAINT_ADD = 'el.addEventListener("wheel", onCanvasWheel, { passive: false });';
/* { passive: false } 这一枚按【代码】数，不按注释数：对比区 :21702 那条中文说明里也带这个字面（0.9.11 复测② 当年
   踩过同一坑，见下面 :126 那段注释），剥注释的口径与 §5/§6-⑤ 用的是同一对正则。 */
const CODE_ONLY = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
const WHEEL_COMPARE_ADD = 'node.addEventListener("wheel", handleBoxWheel, { passive: false });';
const pinNonPassiveAttach = (src) => countOf(src, ADD_CALL) === 1 && countOf(CODE_ONLY(src), "{ passive: false }") === 3 && countOf(src, WHEEL_OUTPAINT_ADD) === 1;
const pinHandlerContract = (src) => {
	const body = handlerBody(src);
	return body.includes("event.preventDefault()") && body.includes("event.stopPropagation()") && body.includes("applyWheelZoom(event)");
};
const pinGuardsOnce = (src) => countOf(handlerBody(src), PD_LINE) === 1 && countOf(handlerBody(src), SP_LINE) === 1;
const pinCleanup = (src) => {
	const body = effectBody(src);
	const c = body.indexOf(CLEANUP_HEAD);
	return body.includes(ADD_CALL) && body.includes(REMOVE_CALL) && c >= 0 && c < body.indexOf(REMOVE_CALL);
};
const pinNoDeps = (src) => {
	const body = effectBody(src);
	return body.length > 0 && !/\}\s*,\s*\[/.test(body) && body.trimEnd().endsWith("});");
};
const pinElementScoped = (src) => {
	const body = effectBody(src);
	return body.includes("const el = viewportRef.current;")
		&& countOf(src, 'el.addEventListener("wheel"') === 2 /* 视口 + 扩图（对比区挂的是 boxRef，字面是 node.） */
		&& countOf(src, WHEEL_COMPARE_ADD) === 1
		/* 注册字面按【代码】数：对比区 :21702 那条中文说明里也写了 addEventListener("wheel"（与 { passive: false }
		   同一个坑，见下面 :126 那段注释），拿原始源码数会把注释算成一处挂载。剥注释后恰好三处。 */
		&& countOf(CODE_ONLY(src), 'addEventListener("wheel"') === 3 /* 三处元素级：局部重绘视口 / 扩图画布 / 对比框 */
		&& countOf(src, 'window.addEventListener("wheel"') === 0 && countOf(src, 'document.addEventListener("wheel"') === 0;
};
/* 这一枚按【代码】数，不按注释数：0.9.11 复测② 在扩图卡里写的根因说明会提到那个合成属性的名字，
   数原始源码会把注释当代码（假红）。产品侧也顺手把那两处注释里的字面 token 换成中文说法，两边都干净；
   §6 的自变异把 onWheel: 属性加回代码里，剥注释之后照样红 ⇒ 这枚钉不 vacuous。 */
const pinNoSyntheticWheel = (src) => countOf(src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, ""), "onWheel") === 0;
const pinHintOnce = (src) => countOf(src, `"${HINT_TEXT}"`) === 1;
const pinHintAboveViewport = (src) => {
	const region = regionOf(src);
	const sliders = region.indexOf(LAST_SLIDER);
	const hint = region.indexOf(HINT_ATTR);
	const vp = region.indexOf(VIEWPORT_ATTR);
	return sliders >= 0 && hint > sliders && vp > hint;
};
const pinHintStyledLikeNotes = (src) => {
	const block = hintBlock(src);
	return block.includes("style: INPAINT_FORM_NOTE_STYLE") && block.includes(`"${HINT_TEXT}"`);
};
const pinRightDragUntouched = (src) => {
	const region = regionOf(src);
	return countOf(region, "onContextMenu: (event) => event.preventDefault(),") === 1 && countOf(region, "const beginPan = (event) => {") === 1 && countOf(region, "panRef.current = { pointerId:") === 1;
};

/* ---------- §1 切片：局部重绘卡片这段真代码就是两份套件挂载的那段 ---------- */
section("1. 切片：滚轮与提示两处改动都在局部重绘卡片这段源码里（跟挂载级套件的 REGION 同一段）");
ok(regionOf(SRC).length > 0, `卡片段切得出来：${REGION_START.slice(0, 32)}… → ${REGION_END}`);
ok(regionOf(SRC).includes(APPLY_HEAD) && regionOf(SRC).includes(HINT_ATTR), "滚轮处理与提示行都在这一段（不是别的卡片里的同名代码）");
ok(effectBody(SRC).length > 0 && handlerBody(SRC).length > 0 && hintBlock(SRC).length > 0, "注册 effect、handler 体、提示块三处都切得出来（needle 漂了就先红在这里，而不是后面一堆 FAIL）");

/* ---------- §2 R5：滚轮 = 原生非 passive 监听，视口元素独占 ---------- */
section("2. R5：视口内的滚轮由原生非 passive 监听独占（会话不跟着滚）");
ok(pinApplyHead(SRC), `滚轮缩放的处理函数在卡片里只有一处（${APPLY_HEAD}）`);
ok(pinLayoutPick(SRC), "选 layout effect 的那行全文件只有一处，写法照 client/index.js:3066 的先例（React.useLayoutEffect || useEffect，不是条件调用）");
ok(pinNonPassiveAttach(SRC), `注册调用恰好一处且带 { passive: false }：passive 监听里 preventDefault() 无效，这是本条需求的根因（实得 add=${countOf(SRC, ADD_CALL)} / passive=${countOf(SRC, "{ passive: false }")}）`);
ok(pinHandlerContract(SRC), "handler 体里 preventDefault + stopPropagation + 调用缩放处理，三件事都在（少了 preventDefault 就还是会把会话滚走）");
ok(pinGuardsOnce(SRC), "两件事各带一次判空（假 DOM 桩 / 非标准事件不该把 handler 炸掉）；只在 handler 体内数，别的卡片里也有同名判空");
ok(pinElementScoped(SRC), `监听只挂在视口元素上（全文件 el.addEventListener("wheel" 恰好【两处】= 局部重绘视口 + 扩图画布，两个挂载都在 0.9.11 复测② 收口；window / document 上零处）⇒ 画布【外】的滚轮一个字节都没被动，照常滚会话（实得 viewport=${countOf(SRC, 'addEventListener("wheel"')} / window=${countOf(SRC, 'window.addEventListener("wheel"')} / document=${countOf(SRC, 'document.addEventListener("wheel"')})`);
/* 1.0.3 T6a：上面那句「两处」的措辞到 t5 之后是【三处】（对比框那一枚挂 boxRef，字面 node. 前缀）。
   下面这条把它按元素级逐条数清楚，实得计数也在这条里报，免得上一句的中文说明漂走。 */
ok(countOf(CODE_ONLY(SRC), 'addEventListener("wheel"') === 3 && countOf(SRC, WHEEL_COMPARE_ADD) === 1, `全文件元素级 wheel 注册恰好【三处】= 局部重绘视口 :22747 + 扩图画布 :16963 + 对比视图 :21718（t5 需求④），且对比那一处的注册写法逐字钉住；window / document 仍零处（按代码数实得 ${countOf(CODE_ONLY(SRC), 'addEventListener("wheel"')}）`);
ok(!/\{\s*passive:\s*false\s*,\s*capture/.test(SRC) && !/addEventListener\("wheel",[^\n]*,\s*true\s*\)/.test(SRC), "注册不带 capture（捕获阶段抢在宿主之前、把别人的滚动挡掉不是本条需求要的）");
ok(countOf(regionOf(SRC), "inpaintZoomStepOf(") === 2 && countOf(SRC, "const inpaintZoomStepOf = (view, frame, size, direction) => {") === 1, "滚轮与 +/- 按钮共用同一套缩放纯函数（卡片里调用恰好 2 处 + 纯函数定义恰好 1 处）⇒ 搬监听没搬出第二套缩放算法");
ok(countOf(SRC, "window.setTimeout(() => writePrefs(), 400)") === 2, "滚轮仍走原来那档 400ms 偏好防抖（与另一处调用者同源，不是新写一份）");

/* ---------- §3 R5：卸载与不重不漏 ---------- */
section("3. R5：cleanup 必定摘掉监听；effect 不给 deps（每轮先摘再挂，处理器不闭包旧 view）");
ok(pinCleanup(SRC), `effect 返回 cleanup，且 cleanup 里真的摘掉 wheel 监听（注册在 return 之前）⇒ 组件销毁时监听不残留（实得 remove=${countOf(SRC, REMOVE_CALL)}）`);
	/* 0.9.11 复测②：两处【元素级】注册（视口 / 扩图画布）⇒ 摘听证的调用也各一处，配成一对。
	   真正的口径是「每条注册都有自己的摘证」，不是「全文件只摘一次」：数一下就是 2 配 2。 */
	/* 1.0.3 T6a：三处元素级注册 ⇒ 摘证也三条，2 配 2 改成 3 配 3；对比区那条是 :21719 的
	   return () => node.removeEventListener("wheel", handleBoxWheel);（写法与视口那条不同形，所以按自己的字面单独数）。 */
	ok(countOf(SRC, 'removeEventListener("wheel"') === 3 && countOf(SRC, REMOVE_CALL) === 1 && countOf(SRC, 'if (typeof el.removeEventListener === "function") el.removeEventListener("wheel", onCanvasWheel);') === 1 && countOf(SRC, 'return () => node.removeEventListener("wheel", handleBoxWheel);') === 1, "每条元素级 wheel 注册都配一条摘证（视口 + 扩图画布 + 对比框）⇒ 组件销毁时监听不残留（实得 remove=" + countOf(SRC, 'removeEventListener("wheel"') + "）");
	ok(pinNoDeps(SRC), "effect 调用不带 deps 数组 ⇒ 每次渲染先 remove 再 add：handler 永远闭包到当下的 view / frame / size（不会拿旧倍率算新倍率），也不会同时挂上两条");
	/* 1.0.3 T6a：对比区那条判空写的是 node 版（:21700），字面与 el 版不同 ⇒ GUARD_EL 仍是两处，
	   但「每条注册都有自己的判空」这条口径要按三处数：补一枚 node 版计数。 */
	ok(countOf(SRC, GUARD_EL) === 2 && countOf(SRC, 'if (!node || typeof node.addEventListener !== "function") return undefined;') === 1, "元素不在 / 桩上没有 addEventListener 时直接返回 undefined（不炸渲染，也不留半条监听）：三处注册各带一条判空（el 版两处 = 视口 + 扩图画布；node 版一处 = 对比框 :21700）");
ok(pinNoSyntheticWheel(SRC), `负控：client/index.js 里 onWheel 全局零命中（合成属性与原生监听并存 = 一条死路径 + 漏 stopPropagation 就双缩放 ⇒ 单一来源是硬要求；实得 ${countOf(SRC, "onWheel")}）`);
ok(countOf(SRC, '"data-inpaint-viewport": "1",') === 1 && countOf(regionOf(SRC), "ref: viewportRef,") >= 1, "挂监听靠的就是视口那个 ref（没有第二条隐藏元素被挂）");

/* ---------- §4 R6：画布上方那一行提示 ---------- */
section("4. R6：「按住鼠标右键拖拽画布」只在画布上方印一次");
ok(pinHintOnce(SRC), `提示文案 "${HINT_TEXT}" 在整份 client/index.js 里恰好一处（多印一次就是两份会漂移的文案）`);
ok(countOf(SRC, HINT_ATTR) === 1, `提示节点带自己的定位锚 ${HINT_ATTR}（恰好一处，夹具按它查）`);
ok(pinHintAboveViewport(SRC), "位置：在最后一行滑条（previewOpacity readout）之后、data-inpaint-viewport 之前 ⇒ 画布【上方】，不是下面也不是里面");
ok(pinHintStyledLikeNotes(SRC), "提示复用 INPAINT_FORM_NOTE_STYLE（与卡片其它说明同一套字号/颜色，不是新造一份样式）");
ok(!HINT_TEXT.includes("滚轮") && !HINT_TEXT.includes("缩放"), "印出来的那句不提滚轮（需求⑤ 之后滚轮 = 缩放视图，印一行解释反而会跟行为打架）");
{
	const block = hintBlock(SRC);
	const titleLine = block.split("\n").find((line) => line.includes("滚轮在画布里只缩放视图")) || "";
	ok(titleLine.includes("title:") && titleLine.includes("右键"), "滚轮怎么运作只写在 title 里（悬停看得见，不额外占一行）");
}
ok(pinRightDragUntouched(SRC), "右键拖拽本身一行没改：卡片里 onContextMenu preventDefault / beginPan / panRef 各自仍在（本条只加一行提示）");

/* ---------- §5 这张卡片之外没有第二处滚轮（视口外不受影响的源码级根据） ---------- */
section("5. 全文件 wheel 注册只有【画布元素】那两处：视口 / 扩图画布之外没有第二条滚轮路径");
{
	/* 先把注释剥掉再逐行数：注释里的中文说明也带 "wheel" 这个词，不该被当成代码。 */
	const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
	const wheelish = CODE.split("\n").filter((line) => /[Ww]heel/.test(line));
	/* 0.9.11 复测②（backlog:45）把局部重绘那对写法【照搬】到扩图画布 ⇒ 带 wheel 的代码行从一处变两处。
	   这里把扩图那一对的三个标识符列进白名单（outpaintWheelLayoutEffect / onCanvasWheel + 共用的 "wheel" 字面量），
	   外来行仍然必须为零 ⇒ 仍然没有任何 window / document 级或第三处卡内的滚轮代码。 */
	/* 1.0.3 T6a（t5 需求④）：对比视图自己也挂了一枚滚轮缩放 —— client/index.js:21703 handleBoxWheel（:21718 注册、
	   :21719 摘证），元素级 + 非 passive + preventDefault，跟上面两处同一族 ⇒ 白名单只多这一枚 handler 名。
	   它命名成 handleBoxWheel（不叫 onWheel）正是为了避开下面 §6-⑤ 那条「合成 onWheel 属性零命中」的硬负控：
	   对比区走原生 addEventListener + preventDefault（:21702 注释写明），两条负控一字未松。 */
	const MINE = ["wheelLayoutEffect", "applyWheelZoom", "onViewportWheel", '"wheel"', "outpaintWheelLayoutEffect", "onCanvasWheel", "handleBoxWheel"];
	const foreign = wheelish.filter((line) => !MINE.some((k) => line.includes(k)));
	ok(wheelish.length >= 4, `代码里带 wheel 的行都在（实得 ${wheelish.length} 行：处理函数 + effect 选择 + 注册 + 摘除）`);
	ok(foreign.length === 0, `每一条 wheel 代码行都归属那【三处】元素级监听（局部重绘视口 + 扩图画布 + 对比框；除此之外没有任何 window / document 级或第四处卡内滚轮代码；外来行：${JSON.stringify(foreign.slice(0, 3))}）`);
	/* 新增的两处扩图 wheel 代码必须【成对】：注册一条、摘证一条、判空一条 —— 少一条就是半条监听留在页面上。 */
	ok(countOf(CODE, "onCanvasWheel") === 3, `扩图那一对的 onCanvasWheel 恰好出现三处（声明 + 注册 + 摘证；实得 ${countOf(CODE, "onCanvasWheel")}）`);
	ok(countOf(CODE, "outpaintWheelLayoutEffect") === 2, `扩图那对 effect 的选型与调用各一处（实得 ${countOf(CODE, "outpaintWheelLayoutEffect")}）`);
	/* 1.0.3 T6a：对比框那一枚同样【成对】：声明 + 注册 + 摘证 = 三处，少一条就是半条监听留在页面上。 */
	ok(countOf(CODE, "handleBoxWheel") === 3, `对比视图的 handleBoxWheel 恰好出现三处（声明 :21703 + 注册 :21718 + 摘证 :21719；实得 ${countOf(CODE, "handleBoxWheel")}）`);
}

/* ---------- §6 自变异：把修好的几条各改坏一次，验针真的会红 ---------- */
section("6. 自变异：改坏的副本必须被对应的针拒掉（针不是摆设）");
{
	const attachIdx = SRC.indexOf(ADD_CALL);
	const m1 = cutAfter(SRC, ", { passive: false }", attachIdx - 1);
	ok(m1 !== null && m1 !== SRC, "自变异①：把 { passive: false } 摘掉（回到 passive 默认）");
	ok(!pinNonPassiveAttach(m1), "自变异① 被 非 passive 注册 的针拒掉");

	const hStart = effectBody(SRC).indexOf(HANDLER_HEAD);
	const m2 = cutAfter(SRC, PD_LINE, SRC.indexOf(ATTACH_HEAD) + hStart);
	ok(m2 !== null && m2 !== SRC, "自变异②：handler 里漏掉 preventDefault（视图缩放的同时会话照旧滚 = 原 bug 复活）");
	ok(!pinHandlerContract(m2), "自变异② 被 handler 三件事 的针拒掉");

	const m3 = cutAfter(SRC, REMOVE_CALL, SRC.indexOf(CLEANUP_HEAD));
	ok(m3 !== null && m3 !== SRC, "自变异③：cleanup 里不摘监听（卸载后监听残留、handler 还闭包着旧 state）");
	ok(!pinCleanup(m3), "自变异③ 被 cleanup 摘监听 的针拒掉");

	const m4 = SRC.replace(`"${HINT_TEXT}",`, `"${HINT_TEXT}",\n\t\t\t\t\t"${HINT_TEXT}",`);
	ok(m4 !== SRC, "自变异④：提示行印两遍");
	ok(!pinHintOnce(m4), "自变异④ 被 提示恰好一处 的针拒掉");

	const m5 = SRC.replace("onContextMenu: (event) => event.preventDefault(),", "onWheel: onWheel,\n\t\t\t\t\t\tonContextMenu: (event) => event.preventDefault(),");
	ok(m5 !== SRC && countOf(m5, "onWheel:") === 1, "自变异⑤：把合成 wheel 属性加回去（两条来源并存）");
	ok(!pinNoSyntheticWheel(m5), "自变异⑤ 被 onWheel 零命中 的负控拒掉");

	const NL = SRC.includes("\r\n") ? "\r\n" : "\n";
	const m6 = SRC.replace(`\t\t\t});${NL}\t\t\tconst zoomBy`, `\t\t\t}, [view, frame, size]);${NL}\t\t\tconst zoomBy`);
	ok(m6 !== SRC, "自变异⑥：给 effect 加上 deps（旧 view 会被闭包，换元素时也不摘旧监听）");
	ok(!pinNoDeps(m6), "自变异⑥ 被 不给 deps 的针拒掉");
}

/* ---------- §7 与两份挂载级套件对表：它们按【监听】派发滚轮，并同样钉住提示行 ---------- */
section("7. 跨源对表：0.9.6 / 0.9.7 编辑器套件按监听派发滚轮（退回合成属性就红）");
for (const [name, src] of [["verify-0.9.6-inpaint-editor.mjs", SUITE6], ["verify-0.9.7-inpaint-editor.mjs", SUITE7]]) {
	ok(countOf(src, `"${HINT_TEXT}"`) >= 1, `${name}：钉了提示文案 "${HINT_TEXT}"（R6 的渲染级针在那边）`);
	has(src, "__listeners", `${name}：元素桩把原生监听记了账`);
	has(src, "onWheel === undefined", `${name}：负控——视口 props 上不再有合成 wheel 属性`);
	ok(countOf(src, 'fire(viewportNode(), "onWheel"') + countOf(src, 'fire(findNode(tree, "data-inpaint-viewport"), "onWheel"') === 0, `${name}：负控——没有一处再按合成属性派发滚轮（那条路在真浏览器里已被撤掉）`);
}
has(SUITE6, "wheelFire(", "0.9.6 有按监听派发的滚轮夹具");
has(SUITE6, "options.passive === false", "0.9.6 钉了注册选项 passive === false");
has(SUITE6, "attached.length === 1", "0.9.6 钉了「同一时刻恰好一条监听」（先摘再挂 / 卸载即摘）");
has(SUITE7, "fireWheel(", "0.9.7 有按监听派发的滚轮夹具");
has(SUITE7, "entry.options.passive", "0.9.7 钉了注册选项 passive === false");
has(SUITE7, "attached.length, 1", "0.9.7 钉了「同一时刻恰好一条监听」");

console.log(`\nassertions: ${checks}, failed: ${failed}`);
process.exit(failed === 0 ? 0 : 1);
