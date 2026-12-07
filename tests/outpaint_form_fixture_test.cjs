/* tests/outpaint_form_fixture_test.cjs — 0.9.0 需求②（t3 结构 → t14 修复轮 → t5 交互轮 → t31 失败过滤 → t41 语义轮 → t47 拖守卫 → t51 签名 URL 自救）扩图预览表的离线回归网。
 *
 * 手法与 retry_fixture_test.cjs 一致：只读 client/index.js，六件事——
 *   1) 静态源码钉：卡片 / 渲染器 / Definition / 注册都在；2x4 控件表四行的顺序与文案；
 *      七档比例含反向；三枚 slider 的范围；提交按钮的禁用条件与「已提交」态；
 *      t5 的预览分层（尺寸框 / 原图块 / ghost / 三枚手柄）与拖事件都挂在自己的元素上。
 *   2) 现势求值：把 client/index.js 里「常量 + 纯换算段」整段（两段 marker 之间）喂给
 *      new Function 真跑——不复制实现，改了 client 这段本测试立刻跟着变。
 *   3) 跨侧对拍（t14 F4 / t16 X1 新语义）：把卡片将要提交的 body 原样交给服务端内核
 *      lib/outpaint.js 的 resolveOutpaintGeometry，比 geometry.canvas / geometry.padsPx /
 *      geometry.latent 与卡片预览算出来的是否一致。客户端不许有第二套换算口径。
 *      t16 之后：pixels 既不吸画布也不重算四边（守恒），ratio / resolution 只 CEIL。
 *   4) t5 交互纯函数：拖动位移 → 四边 / scale / 目标尺寸，以及「改完 draft 再走一次预览」的
 *      实时联动（行数值、图内读数、提交 body 都来自同一份几何）。
 *   5) t31 失败过滤：把 galleryEventTurn + fold / nodeValue 段现势求值，喂宿主 tool/result 的
 *      两种形状（data.error / data.ok / data.state 与 message.isError / 结果文本里的 {"ok":false}），
 *      断言失败的 callId 那张表不出（nodeValue 返回 null）、成功的照出、顺序与去重不变。
 *   6) t41 语义轮 + t47 拖守卫：board 取数（省略 workflow 也照样请求、query 带 sessionId/cwd、
 *      非 2xx 也先读服务端 error、失败能重试）、preview 字符串写法归一、原图 <img> 的 props
 *      （有签名 URL 才出、URL 原样不重拼）；以及 t47 的反向钉 —— 全文件不许出现关掉可拖属性的
 *      那行字面量（0.7.3 教训），改由 onDragStart 现势求值证明这次拖动真被 preventDefault。
 *
 * 不 spawn 子进程（DSH 沙箱里被捕获的管道 stdio 会 EPERM），零网络。
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

let passed = 0;
const failures = [];
const ok = (cond, label) => {
	if (cond) {
		passed += 1;
		return true;
	}
	failures.push(label);
	return false;
};
const eq = (actual, expected, label) => ok(Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected), `${label} — got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);

const source = fs.readFileSync(path.join(__dirname, "..", "client", "index.js"), "utf8");

/* ---------- 1) 静态源码钉 ---------- */
ok(source.includes('const OUTPAINT_FORM_RUN_ROUTE = "/comfyui/outpaint/run";'), "提交路由是 /comfyui/outpaint/run");
ok(source.includes('const OUTPAINT_FORM_BOARD_ROUTE = "/comfyui/outpaint/board";'), "原图尺寸路由是 /comfyui/outpaint/board");
ok(source.includes('const OUTPAINT_FORM_NODE_KIND = "comfyui-outpaint-form";'), "A2 节点 kind 是 comfyui-outpaint-form（与 TTS 不同名）");
ok(source.includes('const OUTPAINT_FORM_TOOL_NAME = "comfy_outpaint";'), "匹配的工具名是 comfy_outpaint");
ok(source.includes("function comfyOutpaintFormDefinition()"), "Definition 函数存在");
ok(source.includes("function ComfyOutpaintFormCard(props)"), "卡片组件 ComfyOutpaintFormCard 存在");
ok(source.includes("function ComfyOutpaintFormNode(props)"), "渲染器 ComfyOutpaintFormNode 存在");
ok(source.includes("class ComfyOutpaintFormBoundary extends ComfyBoundaryBase"), "卡片有自带 ErrorBoundary 隔离");
ok(source.includes('name: "conversation.chat.node"'), "渲染器注册到 conversation.chat.node 槽");
ok(source.includes("key: OUTPAINT_FORM_NODE_KIND"), "渲染器 key 是 OUTPAINT_FORM_NODE_KIND");
ok(source.includes("const disposeOutpaintDefinition = uiConversation.events.register("), "Definition 注册进 uiConversation.events");
ok(source.includes("const disposeOutpaintRenderer = slots.inject("), "渲染器走 slots.inject 迟到注入");
ok(source.includes('"data-comfyui-outpaint-card": OUTPAINT_FORM_TOOL_NAME'), "卡片根节点带可定位的 data 属性");

/* 命名纪律（t14 验收第 10 条）：扩图卡排在 TTS 卡之前，扩图段里绝不能出现 TTS 提交体的锚点
   字面串，否则 tests/verify-tts-form-params-leg.mjs 的 indexOf 会抢位（TTS 自己那份是合法的）。 */
const outpaintRegion = source.slice(source.indexOf('const OUTPAINT_FORM_RUN_ROUTE = "/comfyui/outpaint/run";'), source.indexOf("function ComfyTtsFormCardSafe("));
ok(outpaintRegion.length > 1000, "能切出扩图卡整段（常量 → 卡片 → 到 TTS 卡之前）");
ok(!outpaintRegion.includes("const submit = async () => {"), "扩图段内不含 `const submit = async () => {`（让给 TTS 提交体）");
ok(source.includes("const submitOutpaint = async () => {"), "扩图提交函数叫 submitOutpaint");
ok(source.includes("onClick: submitOutpaint,"), "生成按钮挂的是 submitOutpaint");

/* F6：档位选择器就是每行标签格，表格外不再有第二排模式按钮 */
ok(source.includes('"aria-pressed": draft.mode === mode ? "true" : "false"'), "modeRadio 带 aria-pressed");
ok(source.includes('"data-outpaint-mode": mode'), "modeRadio 带 data-outpaint-mode（测试可钉四行）");
ok(!/\.map\(modeButton\)/.test(source), "表格外那排重复模式按钮已删（F6）");
ok(!source.includes('["pixels", "ratio", "targetRatio", "resolution"].map('), "没有第二处四档按钮数组（F6）");

/* 2x4 控件表：四行标签 + 渲染顺序 */
const modeLabels = [...source.matchAll(/(\w+):\s*"(固定像素|固定比例|目标比例|目标分辨率)"/g)].map((m) => m[2]);
eq(modeLabels.length >= 4 ? modeLabels.slice(0, 4) : modeLabels, ["固定像素", "固定比例", "目标比例", "目标分辨率"], "OUTPAINT_FORM_MODE_LABELS 四档顺序");
const rowOrder = ['"row-pixels"', '"row-ratios"', '"row-ratio"', '"row-resolution"'].map((anchor) => source.indexOf(anchor));
ok(rowOrder.every((value, index) => value >= 0 && (index === 0 || value > rowOrder[index - 1])), "四行渲染顺序是 像素→比例→目标比例→分辨率");

/* F5：非激活行只读（disabled）+ 占位符用等效值，不能是空串 */
for (const mode of ["pixels", "ratio", "targetRatio", "resolution"]) ok(source.includes(`disabled: !activeRow("${mode}")`), `非激活档「${mode}」的输入框 disabled（F5）`);
ok(source.includes("需原图尺寸"), "拿不到原图尺寸时占位符给可读说明，不是空占位");
ok(source.includes("ratioExpandToPixels") && source.includes("distributePads") && source.includes("ratioCanvas"), "占位符文案点名服务端口径（F4/F5）");

/* 九档比例（含反向）与 1:1 */
const ratioTokensLine = source.match(/const OUTPAINT_FORM_RATIO_TOKENS = \[([^\]]*)\];/);
ok(ratioTokensLine !== null, "OUTPAINT_FORM_RATIO_TOKENS 常量存在");
if (ratioTokensLine) {
	const tokens = [...ratioTokensLine[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
	eq(tokens, ["9:16", "2:3", "4:5", "1:1", "5:4", "3:2", "16:9"], "九档比例（4 正向 + 反向 + 1:1）");
	ok(tokens.length === 7, "比例档共 7 个 token（1:1 的反向就是自己）");
}

/* 三枚 slider 的范围与渲染 */
ok(source.includes("const OUTPAINT_FORM_MP_MIN = 1;") && source.includes("const OUTPAINT_FORM_MP_MAX = 4;"), "MP 范围 1–4");
ok(source.includes("const OUTPAINT_FORM_SCALE_MIN = 0.2;") && source.includes("const OUTPAINT_FORM_SCALE_MAX = 3;"), "原图大小 0.2–3");
ok(source.includes("const OUTPAINT_FORM_SNAP_MIN = 0;") && source.includes("const OUTPAINT_FORM_SNAP_MAX = 20;"), "像素吸附 0–20");
ok(source.includes("const OUTPAINT_FORM_COUNT_MIN = 1;") && source.includes("const OUTPAINT_FORM_COUNT_MAX = 4;"), "抽数 1–4");
ok(source.includes('slider(draft.scale, OUTPAINT_FORM_SCALE_MIN'), "原图大小 slider 渲染");
ok(source.includes('slider(draft.snap, OUTPAINT_FORM_SNAP_MIN'), "像素吸附 slider 渲染");
ok(source.includes('slider(draft.count, OUTPAINT_FORM_COUNT_MIN'), "抽数 slider 渲染");
ok(source.includes("slider(draft.mp, OUTPAINT_FORM_MP_MIN"), "MP slider 渲染在目标比例行");
ok(source.includes("disabled: !activeRow(\"targetRatio\")"), "MP slider 只在目标比例行可用（Captain 裁定 #1）");

/* F7：预览是静态图形（灰底尺寸框 + 缩放后的原图块），board 命中信息有独立一行 */
ok(source.includes('"data-outpaint-stage": "true"'), "预览有目标尺寸框（灰底 canvas 舞台）");
ok(source.includes('"data-outpaint-source-box": "true"'), "预览里有按比例缩放的原图占位块");
ok(source.includes('background: board.padColor || OUTPAINT_FORM_PAD_COLOR, overflow: "hidden"'), "尺寸框底色取 board 给的补色（回退 #808080），并且裁掉框外部分（t5 用裁剪表达被裁的原图）");
ok(source.includes('"data-outpaint-kit": board.kit.detected ? "detected" : "missing"'), "外补链命中情况独立成行（F7）");
ok(source.includes("OUTPAINT_FORM_PADS_SOURCE_LABELS[preview.padsSource]"), "预览说明四边边距的来源（吸附有没有重算，F4/F7）");
ok(source.includes("const OUTPAINT_FORM_PAD_COLOR = \"#808080\";"), "灰底色值与服务端 padColor 对齐");

/* t5：交互层的钉——拖事件挂在自己的元素上、不开全局监听、卸载收尾（验收 1/2/3/7） */
ok(source.includes('"data-outpaint-frame": "true"'), "t5 预览外框（尺寸框坐标系）在渲染里");
ok(source.includes('"data-outpaint-source-ghost": "true"'), "t5 原图整块 ghost 层在渲染里（R3：被裁的那截要看得见）");
ok(source.includes("opacity: OUTPAINT_FORM_GHOST_OPACITY }"), "t5 框外/被裁部分的不透明度取常量（不在 JSX 里硬编码）");
ok(source.includes('const OUTPAINT_FORM_GHOST_OPACITY = "0.35";'), "t5 验收 5：框外部分不透明度 0.35（≤0.5）");
ok(source.includes("const OUTPAINT_FORM_HIT_PX = 16;"), "t5 验收 2：手柄命中区 16px（≥16px）");
ok(source.includes("width: `${OUTPAINT_FORM_HIT_PX}px`"), "t5 右下角手柄按命中区常量定宽（不是 8px 那种难点的角）");
ok(source.includes('"data-outpaint-scale-handle": "true"'), "t5 等比缩放手柄在渲染里（data-outpaint-scale-handle）");
ok(source.includes('"data-outpaint-frame-handle": "true"'), "t5 尺寸框手柄在渲染里（拖框改目标尺寸）");
ok(source.includes('"data-outpaint-frame-edge": edge'), "t5 三枚尺寸框手柄按 edge 打标记（right/bottom/corner）");
ok(source.includes('onPointerDown: beginDrag("body", "")'), "t5 拖原图本体 = 改四边（挂在原图块上）");
ok(source.includes('onPointerDown: beginDrag("scale", "")'), "t5 拖原图右下角 = 等比缩放（挂在 scale 手柄上）");
ok(source.includes('onPointerDown: beginDrag("frame", edge)'), "t5 拖尺寸框右/下边 + 右下角 = 改目标尺寸");
ok(source.includes("onPointerMove: moveDrag"), "t5 move 只挂在被拖元素上（不开全局监听，验收 7）");
ok(source.includes("onPointerUp: endDrag") && source.includes("onPointerCancel: endDrag"), "t5 up/cancel 都收尾（endDrag）");
ok((source.match(/touchAction: "none"/g) || []).length >= 5, "t5 拖拽元素都带 touch-action:none（不污染宿主滚动，验收 7）");
ok(source.includes("node.setPointerCapture(pointerId);") && source.includes("node.releasePointerCapture(drag.pointerId);"), "t5 setPointerCapture / releasePointerCapture 成对（验收 1 的指针捕获）");
ok(source.includes("rafRef.current = window.requestAnimationFrame("), "t5 move 合并进一帧 rAF（连续 move 不重复重算几何）");
ok(source.includes("if (rafRef.current) window.cancelAnimationFrame(rafRef.current);"), "t5 卸载时取消挂着的 rAF（无悬挂回调，验收 7）");
ok(source.includes('"data-outpaint-crop": "true"'), "t5 负边距的「向内裁」读数行在渲染里（R3）");

/* t15 复核 R1–R4（t5 一并收）：输入即时夹紧 / blockedReason 覆盖 workflow / 手柄与档位有 title */
ok(source.includes("patch({ width: outpaintResIntOf(value) })") && source.includes("patch({ height: outpaintResIntOf(value) })"), "R1 目标分辨率输入即时夹 64–4096（不显示 99999 那种假数）");
ok(source.includes("const padWindow = () => {"), "R1 四边输入按 board 给的边距窗口夹紧（padWindow ← geometry.padRule）");
/* t41-3) 这里原本是 R2 那条「blockedReason 覆盖没有 workflow」的钉法，按合同换成下面三条 grep 归零：
   服务端 t40 已经把省略的 workflow 解析成 ★ kind=outpaint 条目，卡片再拦一把就是谎报（而且它压根
   没有选条目的控件）。R2 的原意——拦下「没有原图就不能提交」——改由下面 1c 段现势跑
   outpaintBlockedReasonOf 守住，比原来那条字符串钉更强。条数只增不减。 */
for (const [label, phrase] of [
	["旧「先让模型（或在表里）选定一条扩图工作流」", "选定一条扩图工作流"],
	["旧「工具参数里没有 workflow」", "里没有 workflow"],
	["旧「（或没有 workflow）」", "（或没有 workflow）"],
]) {
	eq((source.split(phrase).length - 1), 0, `t41-3) 全文件 ${label} 命中 0 次（workflow 省略由服务端解析，卡片不许谎报）`);
}
ok(source.includes("线上 mode=${OUTPAINT_FORM_WIRE_MODE[mode]}"), "R4 四枚行 radio 的 title 点名线上 mode 值");
ok(source.includes("先点亮「目标比例」这一行才能选比例"), "R4 非激活档的比例按钮 title 解释为什么点不动");
ok(source.includes("整除数") && source.includes("64"), "卡片文案按 t16 语义解释 snap（画板整除数 + latent 取整），不再声称改画布/四边");

/* F8：零外扩时按钮禁用并给原因；提交成功后切「已提交」态 */
ok(source.includes("const zeroExtension = outpaintZeroExtensionOf(draft);"), "卡片算零外扩判定（F8）");
ok(source.includes("disabled: submitting || blockedReason !== \"\""), "禁用条件含 blockedReason（F8）");
ok(source.includes('submitting ? "扩图执行中…" : "生成扩图"'), "生成扩图按钮有提交中态");
ok(source.includes('note !== "" ? note : blockedReason'), "被拦下有单独一行可读原因（F8）");
ok(source.includes("档四边都是 0"), "零外扩原因文案点名「四边都是 0」（F8）");
ok(source.includes('"data-outpaint-submitted": "true"'), "提交成功后有「已提交」标记（F8 验收）");
ok(source.includes("fetch(`${OUTPAINT_FORM_BOARD_ROUTE}?${query.toString()}`, { cache: \"no-store\" })"), "挂载时读原图尺寸（board 路由，失败静默）");
ok(source.includes("mode: outpaintUiModeOf(args),"), "预填的激活行走线上词表反解（F2，不是把 args.mode 当 UI 档名）");
ok(source.includes("jsonPostStatus(OUTPAINT_FORM_RUN_ROUTE, outpaintRunBodyOf("), "提交走 outpaintRunBodyOf 的分族 body（F2/F3）");
ok(source.includes("外补链：未命中") && source.includes("422"), "外补链未命中时给出服务端 422 的要点（F7）");
ok(source.includes("body.prompt = draft.prompt;"), "提交体带上卡片里的提示词（不丢模型给的 prompt）");
ok(source.includes('"tool/result": outpaintDefinition.match,'), "验收 2：注册 map 里订阅了 tool/result（否则 fold 永远收不到失败事件）");
ok(source.includes('if (type !== "turn/start" && type !== "turn/end" && type !== "tool/call" && type !== "tool/result") return null;'), "验收 2：扩图 Definition 的 match 放行 tool/result");
ok(source.includes('data.state === "error" || data.state === "canceled"'), "验收 2：失败谓辞与画廊先例（client/index.js:431-452）用同一套词");

/* board 取数那一段（boardEmpty 工厂 → effect 依赖数组收尾）单独切出来钉：
   下面的 (b)/(c) 断言只在这段里查，免得被 TTS 卡或别处的相似文案蒙混。 */
const beStart = source.indexOf("const boardEmpty = (status, error) =>");
const beEnd = source.indexOf("[image, workflow, sessionId, cwd, boardTick]);");
const boardEffectSpan = beStart > 0 && beEnd > beStart ? source.slice(beStart, beEnd + "[image, workflow, sessionId, cwd, boardTick]);".length) : "";
ok(beStart > 0 && beEnd > beStart, "t41 找到了 board 取数段的两个锚点（boardEmpty 工厂 + effect 依赖数组）");

/* ---------- 1a2) t41 静态钉：真实原图 / board 取数与错误 / 缺省条目名 / preview 徽标 ---------- */
// t41-2) 有 source.url 就渲染 <img>（URL 由服务端签名，卡片原样用），没有就留占位框。
ok(/outpaintSourceImgPropsOf\(\s*board\.sourceUrl,\s*sourceBox,/.test(source), "t41-2) 卡片经纯函数决定要不要 <img>（不在渲染里手搓判断；t51 起第三枚参数是 onError/onLoad 接线，判断仍在纯函数里 —— 语义随签名更新，不是放宽）");
ok(source.includes('"data-outpaint-source-img": "true"') && source.includes('alt: "原图"') && source.includes('objectFit: "fill"') && source.includes('pointerEvents: "none"'), "t41-2) <img> 的钉：data-* 标记 + alt + 铺满 + 不吃指针（拖拽手势还在外层框上）");
ok(source.includes('sourceImg') && source.includes('h("img", { key: "source-img", ...sourceImg })'), "t41-2) 渲染里真的挂 h(\"img\", …)");
ok(/:\s*h\("span",\s*\{\s*style:\s*\{\s*fontSize:\s*"11px",\s*opacity:\s*0\.8\s*\}\s*\},\s*"原图"\)/.test(source), "t41-2) 没有 url 时仍留「原图」占位标注（不会白屏/破图）");
/* t47：0.7.3 那轮「关掉可拖属性」换来的就是「图片变文件名芯片」，三套全文件钉（verify-thumb-display.mjs:158 /
   verify-asset-drag-resize.mjs:772+868 / verify-inline-gallery.mjs:620）按「冒号后带空格」那种写法钉 0 命中。
   本仓 :1889 / :6808 / :8343 三处教训注释里写的是【不带空格】的同名说法 —— 那是文字不是属性，那三套也没钉它，
   所以这里只跟三套同口径钉带空格那一枚；把不带空格也钉成 0 会把三条注释一起判红，那是错的口径。 */
const ihAnchor = "const outpaintSourceImgPropsOf = (sourceUrl, box, handlers) => {";
const ihNextAnchor = "const outpaintBlockedReasonOf = (input) => {";
const ihStart = source.indexOf(ihAnchor);
const ihEnd = source.indexOf(ihNextAnchor);
const sourceImgHelperSpan = ihStart > 0 && ihEnd > ihStart ? source.slice(ihStart, ihEnd) : "";
ok(ihStart > 0 && ihEnd > ihStart, "t47 切片锚点齐（outpaintSourceImgPropsOf → outpaintBlockedReasonOf）");
eq((source.match(/draggable: false/g) || []).length, 0, "t47 反向钉：全文件不出现带空格的可拖关断字面量（与三套全文件钉同口径）");
ok(!/draggable\s*:/.test(sourceImgHelperSpan), "t47 反向钉：原图 props 里连 draggable 这个键都不出现（属性根本不交，行为靠拦）");
ok(/onDragStart:\s*\(event\)\s*=>\s*\{\s*if \(event && typeof event\.preventDefault === "function"\) event\.preventDefault\(\);\s*return false;\s*\},/.test(sourceImgHelperSpan), "t47 正钉：props 里交 onDragStart，里面真的 preventDefault + return false");
ok(/pointerEvents:\s*"none"/.test(sourceImgHelperSpan), "t47 第一层保险仍在：pointerEvents none ⇒ 拖动无从在 <img> 上发起，手势归外层框");
// t41-1) 省略 workflow 也照样取 board，并把解析出来的名字用回去。
ok(source.includes('if (workflow !== "") query.set("workflow", workflow);'), "t41-1) workflow 为空就不进 query（让服务端解析 ★ 条目），而不是干脆不请求");
ok(!/if\s*\(\s*workflow\s*===\s*""\s*\)\s*\{?\s*(setBoard|return)/.test(boardEffectSpan), "t41-1) board effect 里没有「workflow 为空就早退」这条路（缺省也能拿到条目与几何）");
ok(source.includes('query.set("sessionId", sessionId);') && source.includes('if (cwd !== "") query.set("cwd", cwd);'), "t41-2) board query 带上 sessionId + cwd（服务端靠它们把原图根签进 source.url，lib/routes/outpaint.js:491）");
ok(source.includes("[image, workflow, sessionId, cwd, boardTick]"), "t41 取数依赖含 sessionId/cwd/boardTick（重试能重跑同一条 effect）");
ok(source.includes("outpaintWorkflowNameOf(board.workflow, workflow)"), "t41-1) 提交 body 用 board 解析出的条目名（卡片说的工作流==真跑的那条）");
ok(source.includes("outpaintWorkflowLabelOf(board.workflow, board.defaulted, workflow)"), "t41-1) 标题右侧显示解析出的条目名（默认条目要标出来）");
ok(source.includes('workflowDefaulted') && source.includes("（默认条目）"), "t41-1) 认 workflowDefaulted 并写「默认条目」字样（vet-server 定的唯一拼写）");
// t41-3) 失败时显示服务端那句话，并给重试。
ok(/try\s*\{\s*payload\s*=\s*await response\.json\(\);\s*\}\s*catch/.test(boardEffectSpan), "t41-3) 非 2xx 也先 response.json() 取服务端 error（不再把它吞掉）");
ok(boardEffectSpan.includes("outpaintBoardErrorTextOf(data)"), "t41-3) 错误文案走纯函数提取服务端 error");
ok(boardEffectSpan.includes("服务端没给出可读的 error 字段"), "t41-3) 服务端没给 error 时才用通用文案（不编造原因）");
ok(source.includes('"data-outpaint-retry": "true"') && source.includes("setBoardTick((tick) => tick + 1)"), "t41-3) board.status===\"error\" 时有「重试」按钮，走同一条取数路径");
ok(source.includes('"data-outpaint-board-notes": "true"'), "t41-1) 缺省解析的说明（board.notes）直接显示服务端那句，不自己拼");
// t41-4) preview 字符串写法要看得见。
ok(source.includes("outpaintPreviewFlagOf(args ? args.preview : undefined)"), "t41-4) 卡片读 args.preview 走与服务端同词表的归一（只影响展示）");
ok(source.includes('"data-outpaint-preview-flag": "true"'), "t41-4) preview=true 时卡上有徽标（说明这条只回过参数预览）");

/* ---------- 1a3) t51 静态钉：签名 URL 失效（就地覆盖 / 删除 / 改名原图）时的自救链 ---------- */
// 这条链必须闭环：写入点（onError）→ 卡片自持 state → 渲染处读 → 占位 + 真话 → 重试放行 → 复位。
// 记账口径按队长 m01645/m01652 的更正：markMediaBroken(:6144) 是资产抽屉组件内的 curried setter，
// 跨组件借不到；正确做法 = 卡片自己的 useState + 复用模块级 assetMediaBrokenOf(:1827) 那一份判定
// （:1825 注释本来就写「哪些路径坏了仍然记在各组件自己的 state 里」），不许写第二套判定逻辑。
ok(source.includes('const OUTPAINT_FORM_SRC_BROKEN_NOTE = "原图在磁盘上已经变了或不在原位，按『重试』重新取一次"'), "t51-2) 真话是常量，三态（改过 / 删了改名 / 读不了）都兜在里面");
eq((source.match(/文件已不可读（可能已被删除）/g) || []).length, 1, "t51 反向钉：扩图卡【不】借资产那句文案（全仓只剩 :1826 那处定义）—— 签名失效多半是「改过 / 票作废」，说「可能已被删除」是不实陈述");
ok(source.includes("assetMediaBrokenOf(srcBrokenMap, board.sourceUrl)"), "t51-2) 判定复用模块级 assetMediaBrokenOf(:1827)，扩图卡没有第二份谓辞");
ok(/const \[srcBrokenMap, setSrcBrokenMap\] = useState\(\{\}\);/.test(source), "t51-2) 账记在卡片自己的 state 里（组件自持，不是模块级 Map，也不是闭包里的一次性标记）");
ok(source.includes("outpaintMarkSrcBrokenOf(board.sourceUrl, setSrcBrokenMap)") && source.includes("outpaintClearSrcBrokenOf(board.sourceUrl, setSrcBrokenMap)"), "t51-1) 写入点 onError 与复位点 onLoad 挂在同一枚 props 对象上");
eq((source.match(/outpaintMarkSrcBrokenOf/g) || []).length, 2, "t51 记账工厂全仓只有一份定义 + 一处接线（不复制第二套 onError 降级，:6791 那条纪律）");
eq((source.match(/OUTPAINT_FORM_SRC_BROKEN_NOTE/g) || []).length, 2, "t51 那句真话只有一份定义 + 一处渲染（文案不散写）");
ok(source.includes('board.status === "error" || srcBroken'), "t51-3) 重试放行条件放宽：board 错 或 原图读不进来");
ok(boardEffectSpan.includes("setSrcBrokenMap({})"), "t51-3) 复位路径①：每次重新取数（deps 带 boardTick）先清账 ⇒ 新 board / 新签的 URL 必然从头计");
ok(source.includes("sourceImg && !srcBroken"), "t51-1) 读取点在渲染处：坏图那格回落「原图」占位，界面不留裸破图图标");
ok(source.includes('"data-outpaint-src-broken": "true"'), "t51-2) 说明行带 data-* 标记（可定位、可样式化），不是散在渲染里的裸串");
ok(source.includes("const outpaintSourceImgPropsOf = (sourceUrl, box, handlers) => {") && /outpaintSourceImgPropsOf\(board\.sourceUrl, sourceBox,\s*\{/.test(source), "t51-1) props 仍由纯函数一次性交出，onError/onLoad 由卡片接线注入（纯函数不碰 state，fixture 才能现势求值）");
ok(/srcBroken\s*\n?\s*\?/.test(source) && source.includes("OUTPAINT_FORM_SRC_BROKEN_NOTE)"), "t51-1) srcBroken 为真才渲染那行说明（正常态不多嘴）");

/* ---------- 1b) t31 失败过滤：工具报错时那张扩图表根本不出 ---------- */
// 现势求值：连 galleryEventTurn 都切真身，不另写一份 turn 取法。
const GTURN_START = "const galleryEventTurn = (event) => {";
const FOLD_START = "const outpaintFormInit = () => ({ turn: null, anchorSeq: null, calls: [] });";
const FOLD_END = "const outpaintFormMaterialized = new WeakMap();";
const gturnAt = source.indexOf(GTURN_START);
const gturnEnd = gturnAt < 0 ? -1 : source.indexOf("\n\t\t};", gturnAt);
const foldAt = source.indexOf(FOLD_START);
const foldEnd = source.indexOf(FOLD_END);
ok(gturnAt > 0 && gturnEnd > gturnAt, "能切出真 galleryEventTurn（失败过滤段不复制 turn 取法）");
ok(foldAt > 0 && foldEnd > foldAt, "能切出 fold / nodeValue 段（失败过滤现势求值）");
const foldSpan = gturnAt > 0 && gturnEnd > gturnAt && foldAt > 0 && foldEnd > foldAt
	? `${source.slice(gturnAt, gturnEnd + 5)}\n${source.slice(foldAt, foldEnd)}`
	: "";
ok(foldSpan !== "" && !/\bh\(/.test(foldSpan) && !foldSpan.includes("window.") && !foldSpan.includes("document."), "fold 段无 DOM/React/window（可离线求值）");
// 事件形状照宿主 @deepseek-ai/dsh-client-ui-chat lib/client.js:10178-10198（rootResult）：
// event.data.message = { source:{callId}, content, isError }，外加可选 event.data.error。
const evCall = (seq, callId, args) => ({
	type: "tool/call",
	seq,
	data: { turn: 7, name: "comfy_outpaint", callId, arguments: typeof args === "string" ? args : JSON.stringify(args ?? { prompt: "x" }) },
});
const evResult = (over) => ({ type: "tool/result", seq: 9, data: { turn: 7, name: "comfy_outpaint", ...over } });
const textResult = (text) => evResult({ message: { source: { callId: "c1" }, content: [{ type: "text", text }] } });
let foldApi = null;
if (foldSpan !== "") {
	// eslint-disable-next-line no-new-func
	foldApi = new Function("OUTPAINT_FORM_TOOL_NAME", `${foldSpan}\nreturn { outpaintFormInit, outpaintFormFold, outpaintFormNodeValue, outpaintResultFailedOf, outpaintResultCallIdOf, outpaintPayloadFailedText };`)("comfy_outpaint");
}
ok(foldApi !== null && typeof foldApi.outpaintFormFold === "function" && typeof foldApi.outpaintFormNodeValue === "function", "fold / nodeValue 段跑得起来（改 client 那段本测试立刻跟着变）");
if (foldApi !== null) {
	const foldAll = (events) => events.reduce((state, event) => foldApi.outpaintFormFold(state, event), foldApi.outpaintFormInit());
	const dataCalls = (state) => {
		const value = foldApi.outpaintFormNodeValue(state);
		return value === null ? null : value.calls;
	};
	// 成功：tool/call + 成功 result ⇒ 表照旧出，参数与锚点都不动。
	const okState = foldAll([
		evCall(3, "c1", { prompt: "扩一点", mode: "pixels" }),
		evResult({ callId: "c1", message: { source: { callId: "c1" }, content: [{ type: "text", text: '{"ok":true,"files":["a.png"]}' }] } }),
	]);
	eq(dataCalls(okState)?.length, 1, "验收 3：成功的调用仍然出表");
	eq(dataCalls(okState)?.[0]?.argsRaw, '{"prompt":"扩一点","mode":"pixels"}', "验收 3：成功那张表的模型参数没丢");
	eq(foldApi.outpaintFormNodeValue(okState)?.anchorSeq, 3, "锚点仍是第一条 tool/call 的 seq（result 不把它挪走）");
	// 失败：六种形状各自都要让表消失（用户验收「工具报错时不要发出扩图编辑工具」）。
	const failShapes = [
		["data.error 非空", evResult({ callId: "c1", error: "502 没有任何扩图产出" })],
		["data.ok === false", evResult({ callId: "c1", ok: false })],
		['data.state === "canceled"', evResult({ callId: "c1", state: "canceled" })],
		["message.isError === true", evResult({ message: { source: { callId: "c1" }, isError: true, content: [{ type: "text", text: "工具执行失败" }] } })],
		['结果文本 {"ok":false,…}', textResult('{"ok":false,"error":"mode 只能是 pixels / ratio / resolution 之一"}')],
		['结果文本里夹着 "error":"…"', evResult({ message: { source: { callId: "c1" }, content: [{ type: "text", text: "执行结果：" }, { type: "text", text: '{"error":"scale 需在 0.2–3 之间"}' }] } })],
	];
	for (const [label, resultEvent] of failShapes) {
		eq(dataCalls(foldAll([evCall(3, "c1", { prompt: "x" }), resultEvent])), null, `验收 2：${label} → 不发扩图表（nodeValue 给 null，已交过的走 visibility:"hidden"，不留空容器）`);
	}
	// 反向不许误判：成功载荷（ok:true、error 空串）必须照常出表。
	eq(dataCalls(foldAll([evCall(3, "c1", { prompt: "x" }), evResult({ callId: "c1", ok: true, message: { source: { callId: "c1" }, content: [{ type: "text", text: '{"ok":true,"error":"","runId":"r1"}' }] } })]))?.length, 1, "成功载荷（ok:true / error 空串）不被误判成失败");
	// callId 是权威键：对不上就不动别人的卡。
	eq(dataCalls(foldAll([evCall(3, "c1", { prompt: "x" }), evResult({ callId: "zz", error: "别的工具炸了" })]))?.length, 1, "callId 对不上的失败不撤这张表（不误伤同回合其它调用）");
	// 同回合两条调用，一条炸：另一条照出，顺序 / 去重 / 锚点都不变。
	const mixed = foldAll([evCall(3, "c1", { prompt: "第一条" }), evCall(5, "c2", { prompt: "第二条" }), evResult({ callId: "c1", error: "第一条炸了" })]);
	eq(dataCalls(mixed)?.map((call) => call.callId), ["c2"], "验收 2：一条失败只撤那一条，同回合成功的还在且顺序不变");
	eq(dataCalls(mixed)?.[0]?.argsRaw, '{"prompt":"第二条"}', "幸存那张表的参数原样可读");
	eq(foldApi.outpaintFormNodeValue(mixed)?.anchorSeq, 3, "锚点取第一条 call 的 seq（哪怕那条已失败，位置仍稳定）");
	eq(dataCalls(foldAll([evCall(3, "c1", { prompt: "x" }), evCall(4, "c1", { prompt: "x" })]))?.length, 1, "重复 tool/call 的去重口径不变（t31 没动它）");
	// 旧形状拿不到 callId：退回「同名且还没交 callId」那一条（画廊先例同款兜底）。
	eq(dataCalls(foldAll([evCall(3, undefined, { prompt: "x" }), evResult({ message: { isError: true, content: [{ type: "text", text: "失败" }] } })])), null, "拿不到 callId 时退回「同名且未交 callId」的兜底");
	// result 先到（历史窗口从回合中间切）：不许造幽灵卡片。
	const orphan = foldAll([evResult({ callId: "c1", error: "先到但没人等它" })]);
	eq(foldApi.outpaintFormNodeValue(orphan), null, "result 先到也不造幽灵卡片");
	eq(orphan.calls.length, 0, "失败 result 只打标记，不新增条目");
	// 折叠必须不可变：返回新对象，否则宿主那条 mutation 快路径可能不刷新 UI。
	const prevState = foldAll([evCall(3, "c1", { prompt: "x" })]);
	const afterFail = foldApi.outpaintFormFold(prevState, evResult({ callId: "c1", error: "炸了" }));
	ok(afterFail !== prevState, "打失败标记走的是新对象（不走 mutation 快路径 ⇒ 界面会刷新）");
	eq(prevState.calls[0].failed, undefined, "旧 state 对象没被原地改（不可变折叠）");
	eq(afterFail.calls[0].failed, true, "新对象上带了 failed 标记");
	ok(foldSpan.includes('event.type === "tool/result"'), "失败事件真的进了 fold 的 tool/result 分支（不是只在注册 map 里订阅）");
	ok(foldSpan.includes("if (!next.calls.some(hit)) return next;"), "已有条目才打标记（不新增、不重排）");
}

/* ---------- 2) 现势求值：marker 段整段喂 new Function ---------- */
const SECTION_START = "/* ---- 0.9.0 扩图卡 · 常量 + 纯换算段";
const SECTION_END = "/* ---- /0.9.0 扩图卡 · 常量 + 纯换算段";
const start = source.indexOf(SECTION_START);
const end = source.indexOf(SECTION_END);
ok(start > 0 && end > start, "client/index.js 里有「常量 + 纯换算段」的成对 marker");
let api = null;
if (start > 0 && end > start) {
	const section = source.slice(start, end);
	// 这段必须是无 DOM / 无 React / 无 window 的纯代码，否则下面求值就是自欺。
	ok(!/\bh\(/.test(section) && !section.includes("window.") && !section.includes("React."), "marker 段内无 DOM/React/window（可离线求值）");
	const exported = [
		"OUTPAINT_FORM_WIRE_MODE", "OUTPAINT_FORM_MODE_LABELS", "OUTPAINT_FORM_RATIO_TOKENS",
		"OUTPAINT_FORM_MP_MIN", "OUTPAINT_FORM_MP_MAX", "OUTPAINT_FORM_SCALE_MIN", "OUTPAINT_FORM_SCALE_MAX",
		"OUTPAINT_FORM_SNAP_MIN", "OUTPAINT_FORM_SNAP_MAX", "OUTPAINT_FORM_COUNT_MIN", "OUTPAINT_FORM_COUNT_MAX",
		"OUTPAINT_FORM_RES_MIN", "OUTPAINT_FORM_RES_MAX", "OUTPAINT_FORM_PAD_ABS", "OUTPAINT_FORM_ROUND_TO",
		"OUTPAINT_FORM_RATIO_EXPAND_MAX", "OUTPAINT_FORM_RATIO_PAIR_MAX", "OUTPAINT_FORM_PAD_COLOR",
		"outpaintNumOf", "outpaintClampOf", "outpaintRoundToOf", "outpaintPadIntOf", "outpaintRatioExpandOf",
		"outpaintResIntOf", "outpaintRatioPxOf", "outpaintDistributeOf", "outpaintRatioCanvasOf",
		// t16（X1 落地）后内核只剩一种吸附口径（snapCanvas 只 ceil），客户端跟着删掉取最近的旧 outpaintSnapOf。
		"outpaintSnapCeilOf", "outpaintCanvasFromPadsOf", "outpaintPadFloorOf", "outpaintFitPadsOf", "outpaintShrinkPadsOf",
		"OUTPAINT_FORM_CROP_TOL",
		// t5 交互层的纯函数：落点吸附、预览矩形换算、三种拖动的换算。
		"outpaintSnapStepOf", "outpaintFitOf", "outpaintFrameGeomOf", "outpaintBodyDragOf", "outpaintScaleDragOf", "outpaintFrameDragOf",
		"OUTPAINT_FORM_PREVIEW_MAX", "OUTPAINT_FORM_HIT_PX", "OUTPAINT_FORM_GHOST_OPACITY", "OUTPAINT_FORM_FRAME_EDGES",
		"outpaintPreviewOf", "outpaintEquivalentOf", "outpaintEquivalentRatioOf", "outpaintZeroExtensionOf",
		"outpaintWireModeOf", "outpaintUiModeOf", "outpaintRunBodyOf", "outpaintPadsOf", "outpaintRatiosOf",
		"outpaintRatioAspectOf",
		// t51：签名 URL 失效自救的三段（文案常量 + 两枚记账工厂），都在标记纯段里，能被现势求值。
		"OUTPAINT_FORM_SRC_BROKEN_NOTE",
		"outpaintMarkSrcBrokenOf",
		"outpaintClearSrcBrokenOf",
		// t41：卡片语义纯函数（条目名 / 原图 <img> props / 服务端错误提取 / preview 标志 / 拦提交理由）。
		"OUTPAINT_FORM_FLAG_TRUE_WORDS", "outpaintPreviewFlagOf", "outpaintBoardErrorTextOf",
		"outpaintWorkflowNameOf", "outpaintWorkflowLabelOf", "outpaintSourceImgPropsOf", "outpaintBlockedReasonOf",
	];
	// eslint-disable-next-line no-new-func
	api = new Function(`${section}\nreturn { ${exported.join(", ")} };`)();
	ok(exported.every((name) => api[name] !== undefined), "纯换算段的导出全部可见");
}

const draftOf = (over) => ({
	mode: "pixels",
	pads: { left: 0, right: 0, top: 0, bottom: 0 },
	ratios: { left: 0, right: 0, top: 0, bottom: 0 },
	ratio: "9:16",
	mp: 1,
	width: 1024,
	height: 1024,
	scale: 1,
	snap: 5,
	prompt: "p",
	steps: null,
	cfg: null,
	negative: "",
	seed: null,
	...over,
});
const target = { sessionId: "s1", cwd: "C:/w", workflow: "Qwen+2.1+无痕扩图", image: "C:/w/a.png" };
const SOURCE_SIZE = { width: 800, height: 600, name: "a.png" };

/* ---------- 2b) t41 卡片语义纯函数：preview 标志 / 服务端错误 / 条目名 / 原图 <img> / 拦提交 ---------- */
if (api !== null) {
	// t41-4) preview 字符串写法的词表与口径必须跟服务端同一份（lib/outpaint.js:61-65 + :108 trim→lowercase）。
	eq(api.OUTPAINT_FORM_FLAG_TRUE_WORDS, ["true", "1", "yes", "on"], "t41-4) 真词表照抄服务端 OUTPAINT_FLAG_TRUE_WORDS");
	for (const value of [true, "true", "True", "TRUE", "1", " true "]) {
		eq(api.outpaintPreviewFlagOf(value), true, `t41-4) preview=${JSON.stringify(value)} 按 true 处理`);
	}
	for (const value of [false, undefined, null, "", "false", "False", "0", "yes?", 1]) {
		eq(api.outpaintPreviewFlagOf(value), false, `t41-4) preview=${JSON.stringify(value)} 不算 true（未知词一律假，与服务器一致）`);
	}
	// t41-3) 路由每条错误都是 sendError 的 `{"error": 中文}`（lib/http.js:19-23），卡片显示的永远是那句原文。
	eq(api.outpaintBoardErrorTextOf({ error: "原图不在盘上：C:\\x.png；请在文件选择框里重新选一张，插件不会替你复制或改名" }), "原图不在盘上：C:\\x.png；请在文件选择框里重新选一张，插件不会替你复制或改名", "t41-3) board 非 2xx 时显示服务端那句中文 error（原文，不改写）");
	eq(api.outpaintBoardErrorTextOf({ error: { message: "嵌套形状也要能读出来" } }), "嵌套形状也要能读出来", "t41-3) error 是对象时退到 error.message");
	eq(api.outpaintBoardErrorTextOf({ message: "只有 message 时也能读" }), "只有 message 时也能读", "t41-3) 再退到 payload.message");
	eq(api.outpaintBoardErrorTextOf("   "), "", "t41-3) 只有空白 → 空串（触发通用文案，不显示空错误）");
	eq(api.outpaintBoardErrorTextOf(null), "", "t41-3) 载荷不是 JSON 时不编造原因");
	eq(api.outpaintBoardErrorTextOf({ ok: false }), "", "t41-3) 服务端没有 ok 字段这回事：光 ok:false 提不出文字（走通用文案）");
	// t41-1) 标题右侧与提交 body 都用 board 解析出来的名字；缺省条目要看得见是谁替选的。
	eq(api.outpaintWorkflowNameOf("Qwen-2.1", ""), "Qwen-2.1", "t41-1) 条目名优先取 board 回的（服务端解析 ★ 条目后的真名）");
	eq(api.outpaintWorkflowNameOf("", "args 里的名字"), "args 里的名字", "t41-1) board 没回名字时退回 args（board 还没到货也不空着）");
	eq(api.outpaintWorkflowNameOf(null, null), "", "t41-1) 两边都没有 → 空串（渲染层自己有兜底文案）");
	eq(api.outpaintWorkflowLabelOf("Qwen-2.1", true, "别的"), "Qwen-2.1（默认条目）", "t41-1) workflowDefaulted===true 标「默认条目」");
	eq(api.outpaintWorkflowLabelOf("Qwen-2.1", false, "别的"), "Qwen-2.1", "t41-1) 显式传名不加后缀");
	eq(api.outpaintWorkflowLabelOf("", true, ""), "", "t41-1) 没名字时不输出「（默认条目）」孤串");
	// t41-2) 真实原图：有签名 URL 才出 <img>，URL 原样用；没有就 null ⇒ 渲染层留占位框。
	const imgUrl41 = "/comfyui/outpaint/source?image=C%3A%5Ca.png&sig=0123456789abcdef&cwd=C%3A%5Cw";
	const geom41 = api.outpaintFrameGeomOf(api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ pads: { left: 100, right: 50, top: 20, bottom: 30 } }), api.OUTPAINT_FORM_PREVIEW_MAX));
	eq(geom41 && [geom41.source.width, geom41.source.height], [219, 164], "t41-2) 换算出来的原图框（800×600 在 950×650 画布上、长边 260）");
	const imgProps41 = api.outpaintSourceImgPropsOf(imgUrl41, geom41.source);
	ok(imgProps41 !== null, "t41-2) 有 source.url ⇒ 交得出 <img> 的 props");
	eq(imgProps41.src, imgUrl41, "t41-2) src 原样用服务端签好的 URL（不重拼 query，sig 才不失效）");
	eq([imgProps41.alt, imgProps41["data-outpaint-source-img"]], ["原图", "true"], "t41-2) alt / data-outpaint-source-img 两项都在");
	eq(imgProps41.draggable, undefined, "t47 现势求值反向钉：props 对象里根本没有 draggable 这个键 —— 0.7.3 那轮的写法不许回来");
	eq(typeof imgProps41.onDragStart, "function", "t47 现势求值：换成拦 dragstart ⇒ props 交的是一枚函数");
	let dragged47 = false;
	eq(imgProps41.onDragStart({ preventDefault: () => { dragged47 = true; } }), false, "t47 现势求值：这次 dragstart 被拦下并返回 false（浏览器拿不到拖动源，图片不会变文件名芯片）");
	eq(dragged47, true, "t47 现势求值：拦法是真调了 event.preventDefault()，不是只 return 一个 false");
	eq(imgProps41.onDragStart(null), false, "t47 现势求值：没有 event 对象时不炸（宿主合成事件缺失也只当拦下）");
	eq([imgProps41.style.width, imgProps41.style.height], ["219px", "164px"], "t41-2) 宽高取换算框并取整（与预览同一套换算）");
	eq([imgProps41.style.objectFit, imgProps41.style.display, imgProps41.style.pointerEvents], ["fill", "block", "none"], "t41-2) fill 铺满框 + pointerEvents:none ⇒ t5 的拖原图手势仍归外层 data-outpaint-source-box");

	/* t51 现势求值：真调用 onError / onLoad，并用【源码里那份真的】 assetMediaBrokenOf 去读账本 ——
	   不重写谓辞、不假装状态变了。三种复位路径都要能观察到：新 URL、onLoad、（effect 里的清账由静态钉兜）。 */
	const ambAt = source.indexOf("const assetMediaBrokenOf = (broken, path) =>");
	const ambEol = ambAt < 0 ? -1 : source.indexOf("\n", ambAt);
	ok(ambAt > 0 && ambEol > ambAt, "t51 能切出模块级那份真 assetMediaBrokenOf(:1827)（判定全仓只有一份，测试也不抄第二份）");
	const realBrokenOf = new Function(`${source.slice(ambAt, ambEol)}\nreturn assetMediaBrokenOf;`)();
	eq(typeof realBrokenOf, "function", "t51 切出来的是可调用判定（不是我把源码那句重抄一遍）");
	const url51 = "/comfyui/outpaint/source?image=C%3A%5Ca.png&sig=aaaa1111bbbb2222";
	const url51new = "/comfyui/outpaint/source?image=C%3A%5Ca.png&sig=cccc3333dddd4444";
	let map51 = {};
	const setMap51 = (fn) => { map51 = fn(map51); };
	const props51 = api.outpaintSourceImgPropsOf(url51, geom41.source, {
		onError: api.outpaintMarkSrcBrokenOf(url51, setMap51),
		onLoad: api.outpaintClearSrcBrokenOf(url51, setMap51),
	});
	eq([typeof props51.onError, typeof props51.onLoad], ["function", "function"], "t51-1) 传了 handlers ⇒ props 带上 onError / onLoad");
	eq(props51.src, url51, "t51 加了 handlers 也没动 src（还是服务端签好的那串，sig 不会被我们重拼）");
	eq([props51.draggable, props51.style.pointerEvents], [undefined, "none"], "t51 红线：仍然不交 draggable 键，pointerEvents 照旧 none（t47 那两层保险没被这次改动碰掉）");
	eq(realBrokenOf(map51, url51), false, "t51 起点：账本是干净的（真判定说没坏）");
	const mapBefore51 = map51;
	props51.onError();
	ok(map51 !== mapBefore51, "t51-1) onError 真调用换了 state 对象 ⇒ React 会重渲染，占位与说明才看得见（不是闭包标记）");
	eq(realBrokenOf(map51, url51), true, "t51-1) onError 真调用后 srcBroken 为真（读的是 :1827 那份判定）");
	const mapTwice51 = map51;
	props51.onError();
	ok(map51 === mapTwice51, "t51 同一条 URL 重复 onError 不换对象（照 :6144 的写法，不给卡片添无谓重渲染）");
	eq(realBrokenOf(map51, url51new), false, "t51-3) 复位路径②：重试后服务端按新 stat 重签 ⇒ 新 URL，旧账不牵连它");
	props51.onLoad();
	eq(realBrokenOf(map51, url51), false, "t51-3) 复位路径③：<img> 重新加载成功 ⇒ 清掉这枚 URL 的账");
	let map51clean = {};
	const pristine51 = map51clean;
	api.outpaintClearSrcBrokenOf(url51, (fn) => { map51clean = fn(map51clean); })();
	ok(map51clean === pristine51, "t51 没坏过就 onLoad ⇒ 不换对象（干净态不产生多余渲染）");
	let map51empty = {};
	api.outpaintMarkSrcBrokenOf("", (fn) => { map51empty = fn(map51empty); })();
	eq(Object.keys(map51empty).length, 0, "t51 服务端给 null URL（BMP / 相对路径 / 读不出文件头）时不记空键");
	const props51bare = api.outpaintSourceImgPropsOf(url51, geom41.source);
	eq(typeof props51bare.onError, "undefined", "t51 不传 handlers 时 props 不带 onError（t41 那两枚旧钉的形状仍成立）");
	const props51evil = api.outpaintSourceImgPropsOf(url51, geom41.source, { onDragStart: () => "override" });
	eq(props51evil.onDragStart(null), false, "t51 反向钉：handlers 里的同名键盖不掉 t47 的 dragstart 保险（spread 排在 onDragStart 之前）");
	ok(api.OUTPAINT_FORM_SRC_BROKEN_NOTE.includes("变了或不在原位") && api.OUTPAINT_FORM_SRC_BROKEN_NOTE.includes("重试"), "t51-2) 文案常量本身可求值：三态都兜 + 指向「重试」");
	for (const [label, url, box] of [["url 是 null", null, geom41.source], ["url 空串", "", geom41.source], ["没有框（board 还没到）", imgUrl41, null], ["框宽 0", imgUrl41, { width: 0, height: 164 }]]) {
		eq(api.outpaintSourceImgPropsOf(url, box), null, `t41-2) ${label} → null，渲染层保留「原图」占位（不出破图/白屏）`);
	}
	// t41-1/3) 拦提交只剩四种理由，workflow 缺席不再拦（(d) 的真断言：入参里根本没有 workflow 这个键）。
	eq(api.outpaintBlockedReasonOf({ image: "C:/w/a.png", sessionId: "s1", preview: null, zeroExtension: false, modeLabel: "固定像素" }), "", "t41-1) 入参里根本没有 workflow 键也不再拦提交（服务端会解析 ★ 条目）");
	eq(api.outpaintBlockedReasonOf({ image: "", sessionId: "s1", preview: null, zeroExtension: false, modeLabel: "固定像素" }), "工具参数里没有 image 路径：这张表先只读参数，等 comfy_outpaint 带上原图再提交。", "t41-3) 空 image 仍给只读提示（R2 的原意换到这里守住）");
	eq(api.outpaintBlockedReasonOf({ image: "C:/w/a.png", sessionId: "", preview: null, zeroExtension: false, modeLabel: "固定像素" }), "没有会话上下文（sessionId 为空），服务端会以 400 拒绝这次提交。", "t41 没有 sessionId 时先拦住（服务端 400 在前面，卡片不装没看见）");
	eq(api.outpaintBlockedReasonOf({ image: "C:/w/a.png", sessionId: "s1", preview: { blocked: "direction 画板节点的 top 只接受 0..3000（这个节点不接受向内裁）：现在填了 -50px。" }, zeroExtension: false, modeLabel: "固定像素" }), "direction 画板节点的 top 只接受 0..3000（这个节点不接受向内裁）：现在填了 -50px。", "t41 画板节点拒绝时原样转述 preview.blocked（t16 那套每节点规则）");
	ok(api.outpaintBlockedReasonOf({ image: "C:/w/a.png", sessionId: "s1", preview: null, zeroExtension: true, modeLabel: "目标比例" }).includes("目标比例档四边都是 0"), "t41 零外扩仍然拦，且点名当前档位");
	eq(api.outpaintBlockedReasonOf({}), "工具参数里没有 image 路径：这张表先只读参数，等 comfy_outpaint 带上原图再提交。", "t41 入参全缺时不炸，且第一优先仍是 image");
}

/* ---------- 3) 与服务端内核交叉对拍（t14 F1–F4） ---------- */
(async () => {
	const kernelUrl = pathToFileURL(path.join(__dirname, "..", "lib", "outpaint.js")).href;
	const kernel = await import(kernelUrl);
	ok(typeof kernel.resolveOutpaintGeometry === "function", "服务端内核 resolveOutpaintGeometry 可调用");
	ok(Array.isArray(kernel.OUTPAINT_MODES) && kernel.OUTPAINT_MODES.join(",") === "pixels,ratio,resolution", "服务端 mode 词表就是 pixels/ratio/resolution");

	// F1：映射表钉的是 wire 值，不是 UI 标签；值必须全在服务端词表里。
	eq(api.OUTPAINT_FORM_WIRE_MODE, { pixels: "pixels", ratio: "pixels", targetRatio: "ratio", resolution: "resolution" }, "UI 四档 → wire 三词映射表（钉 wire 值）");
	ok(Object.values(api.OUTPAINT_FORM_WIRE_MODE).every((value) => kernel.OUTPAINT_MODES.includes(value)), "映射表每个值都在服务端 OUTPAINT_MODES 里");
	eq(api.OUTPAINT_FORM_MODE_LABELS, { pixels: "固定像素", ratio: "固定比例", targetRatio: "目标比例", resolution: "目标分辨率" }, "UI 四档标签");

	// F2 反解：预填按线上词表 + 服务端推断顺序（lib/outpaint.js:348）。
	eq(api.outpaintUiModeOf({ mode: "pixels", ratios: { left: 0.5, right: 0.5, top: 0, bottom: 0 } }), "ratio", "mode=pixels + ratios 非零 + 无像素边距 → 点亮「固定比例」行");
	eq(api.outpaintUiModeOf({ mode: "pixels", margins: { left: 100, right: 0, top: 0, bottom: 0 } }), "pixels", "mode=pixels + 给了像素边距 → 点亮「固定像素」行");
	eq(api.outpaintUiModeOf({ mode: "pixels", margins: { left: 100, right: 0, top: 0, bottom: 0 }, ratios: { left: 0.5, right: 0, top: 0, bottom: 0 } }), "pixels", "两种都给了 → 归「固定像素」（提交发 padsPx）");
	eq(api.outpaintUiModeOf({ mode: "ratio", ratio: "1:1", mp: 2 }), "targetRatio", "mode=ratio → 点亮「目标比例」行");
	eq(api.outpaintUiModeOf({ mode: "resolution", width: 2048, height: 1152 }), "resolution", "mode=resolution → 点亮「目标分辨率」行");
	eq(api.outpaintUiModeOf({ ratio: "9:16", mp: 2 }), "targetRatio", "缺省 mode、只给 ratio+mp → 反解成「目标比例」行");
	eq(api.outpaintUiModeOf({ width: 1024, height: 1024 }), "resolution", "缺省 mode、只给 width/height → 反解成「目标分辨率」行");
	eq(api.outpaintUiModeOf({}), "pixels", "什么都没给 → 回落到「固定像素」行");
	eq(api.outpaintUiModeOf({ mode: "targetRatio" }), "pixels", "脏 mode（UI 名）不当真，回落像素行");

	// F2/F3：提交体只带激活族字段，非激活族哪怕填了越界值也不进 body。
	const dirty = draftOf({
		pads: { left: 99999, right: -99999, top: 0, bottom: 0 },
		ratios: { left: 9, right: 0, top: 0, bottom: 0 },
		width: 99999,
		height: 99999,
	});
	const commonKeys = ["sessionId", "cwd", "workflow", "image", "mode", "scale", "snap", "count", "prompt", "sourceWidth", "sourceHeight"];
	const bodyKeys = (body) => Object.keys(body).sort();

	const pixelsBody = api.outpaintRunBodyOf(target, { ...dirty, mode: "pixels", pads: { left: 100, right: 50, top: -20, bottom: 30 } }, SOURCE_SIZE);
	eq(pixelsBody.mode, "pixels", "固定像素档提交 mode=pixels");
	eq(pixelsBody.padsPx, { left: 100, right: 50, top: -20, bottom: 30 }, "固定像素档发 padsPx（负数=向内裁，原样带符号）");
	ok(!("ratios" in pixelsBody) && !("ratio" in pixelsBody) && !("mp" in pixelsBody) && !("width" in pixelsBody) && !("height" in pixelsBody), "固定像素档不带别的族（F2）");
	eq(bodyKeys(pixelsBody), [...commonKeys, "padsPx"].sort(), "固定像素档 body 键集合＝公共键 + padsPx");

	const ratiosBody = api.outpaintRunBodyOf(target, { ...dirty, mode: "ratio" }, SOURCE_SIZE);
	eq(ratiosBody.mode, "pixels", "固定比例档线上仍是 mode=pixels（F2 映射）");
	eq(ratiosBody.ratios, { left: 3, right: 0, top: 0, bottom: 0 }, "固定比例档发 ratios，且越界值 9 夹到 ratioMax=3");
	ok(!("padsPx" in ratiosBody) && !("width" in ratiosBody), "固定比例档不带 padsPx / width-height（F2/F3）");

	const ratioBody = api.outpaintRunBodyOf(target, { ...dirty, mode: "targetRatio", ratio: "9:16", mp: 2 }, SOURCE_SIZE);
	eq(ratioBody.mode, "ratio", "目标比例档提交 mode=ratio");
	eq(ratioBody.ratio, "9:16", "目标比例档发 ratio");
	eq(ratioBody.mp, 2, "目标比例档发 mp");
	ok(!("padsPx" in ratioBody) && !("ratios" in ratioBody) && !("width" in ratioBody), "目标比例档不带别族（MP 只在这档，Captain 裁定 #1）");

	const resBody = api.outpaintRunBodyOf(target, { ...dirty, mode: "resolution", width: 2048, height: 1152 }, SOURCE_SIZE);
	eq(resBody.mode, "resolution", "目标分辨率档提交 mode=resolution");
	eq(resBody.width, 2048, "目标分辨率档发 width");
	eq(resBody.height, 1152, "目标分辨率档发 height");
	ok(!("padsPx" in resBody) && !("mp" in resBody), "目标分辨率档不带别族（dirty 的 99999 也没进来，F3）");

	const clampBody = api.outpaintRunBodyOf(target, { ...dirty, mode: "pixels" }, SOURCE_SIZE);
	eq(clampBody.padsPx, { left: 3000, right: -3000, top: 0, bottom: 0 }, "padsPx 提交前夹到 ±3000（F3）");

	const noSourceBody = api.outpaintRunBodyOf(target, { ...dirty, mode: "pixels", pads: { left: 10, right: 10, top: 10, bottom: 10 } }, null);
	ok(!("sourceWidth" in noSourceBody) && !("sourceHeight" in noSourceBody), "没拿到原图尺寸时不发 sourceWidth/sourceHeight（board 量不到就别瞎报）");

	for (const [label, body] of [["固定像素", pixelsBody], ["固定比例", ratiosBody], ["目标比例", ratioBody], ["目标分辨率", resBody]]) {
		ok(bodyKeys(body).every((key) => kernel.OUTPAINT_RUN_FIELDS.includes(key)), `${label}档 body 的每个键都在服务端 OUTPAINT_RUN_FIELDS 白名单里`);
		ok(!JSON.stringify(body).includes("targetRatio"), `${label}档 body 里不出现 UI 档名 targetRatio`);
	}

	// F8：激活族外扩全 0 → 卡片拦下（服务端对显式 0 不报错，所以只有卡片能拦）。
	ok(api.outpaintZeroExtensionOf(draftOf({ mode: "pixels" })) === true, "固定像素档四边全 0 → 判定零外扩（F8）");
	ok(api.outpaintZeroExtensionOf(draftOf({ mode: "ratio" })) === true, "固定比例档四边全 0 → 判定零外扩（F8）");
	ok(api.outpaintZeroExtensionOf(draftOf({ mode: "pixels", pads: { left: 0, right: 0, top: 0, bottom: 1 } })) === false, "只要一边非 0 就不算零外扩");
	ok(api.outpaintZeroExtensionOf(draftOf({ mode: "targetRatio" })) === false, "目标比例档不算零外扩（永远有目标画布）");
	ok(api.outpaintZeroExtensionOf(draftOf({ mode: "resolution" })) === false, "目标分辨率档不算零外扩");
	{
		const zeroBody = api.outpaintRunBodyOf(target, draftOf({ mode: "pixels" }), SOURCE_SIZE);
		const zeroGeo = kernel.resolveOutpaintGeometry({ ...zeroBody, sourceWidth: SOURCE_SIZE.width, sourceHeight: SOURCE_SIZE.height }).geometry;
		eq([zeroGeo.canvas.width, zeroGeo.canvas.height], [800, 600], "零外扩的 body 服务端照跑（画布＝原图）→ 白花一次 GPU，所以卡片必须拦（F8）");
	}

	// F4：卡片预览 ↔ 服务端内核，逐档对拍 canvas / padsPx / latent。
	const cases = [
		{ label: "固定像素 snap5（t16：pixels 既不吸画布也不重算四边）", draft: draftOf({ mode: "pixels", pads: { left: 100, right: 50, top: 20, bottom: 30 }, snap: 5 }), wantPadsSource: "asked" },
		{ label: "固定像素 snap8（同上，阈值不再是画布模数）", draft: draftOf({ mode: "pixels", pads: { left: 100, right: 50, top: 20, bottom: 30 }, snap: 8 }), wantPadsSource: "asked" },
		{ label: "固定像素 snap0（关闭吸附）", draft: draftOf({ mode: "pixels", pads: { left: 100, right: 50, top: 20, bottom: 30 }, snap: 0 }), wantPadsSource: "asked" },
		{ label: "固定像素四边过大 → 内核按相对比例吸边距（padsPx 会被改写）", draft: draftOf({ mode: "pixels", pads: { left: 2000, right: 2000, top: 0, bottom: 0 }, snap: 0 }), wantPadsSource: "snapped" },
		{ label: "固定比例 snap0", draft: draftOf({ mode: "ratio", ratios: { left: 0.25, right: 0.25, top: 0.5, bottom: 0.5 }, snap: 0 }), wantPadsSource: "asked" },
		{ label: "目标比例 9:16 @1MP snap0", draft: draftOf({ mode: "targetRatio", ratio: "9:16", mp: 1, snap: 0 }), wantPadsSource: "distributed" },
		{ label: "目标比例 9:16 @1MP snap5", draft: draftOf({ mode: "targetRatio", ratio: "9:16", mp: 1, snap: 5 }), wantPadsSource: "distributed" },
		{ label: "目标比例 16:9 @1MP snap0", draft: draftOf({ mode: "targetRatio", ratio: "16:9", mp: 1, snap: 0 }), wantPadsSource: "distributed" },
		{ label: "目标比例 4:5 @2MP snap8", draft: draftOf({ mode: "targetRatio", ratio: "4:5", mp: 2, snap: 8 }), wantPadsSource: "distributed" },
		{ label: "目标比例 1:1 @1MP snap0 + 原图 0.5", draft: draftOf({ mode: "targetRatio", ratio: "1:1", mp: 1, snap: 0, scale: 0.5 }), wantPadsSource: "distributed" },
		{ label: "目标分辨率 2048×1152 snap5", draft: draftOf({ mode: "resolution", width: 2048, height: 1152, snap: 5 }), wantPadsSource: "distributed" },
		{ label: "目标分辨率 1024×576 snap0 + 原图 2", draft: draftOf({ mode: "resolution", width: 1024, height: 576, snap: 0, scale: 2 }), wantPadsSource: "distributed" },
	];
	for (const testCase of cases) {
		const preview = api.outpaintPreviewOf(SOURCE_SIZE, testCase.draft);
		const body = api.outpaintRunBodyOf(target, testCase.draft, SOURCE_SIZE);
		const kernelGeo = kernel.resolveOutpaintGeometry({ ...body, sourceWidth: SOURCE_SIZE.width, sourceHeight: SOURCE_SIZE.height }).geometry;
		eq(preview.canvas, { width: kernelGeo.canvas.width, height: kernelGeo.canvas.height }, `${testCase.label}：卡片预览画布 == 内核 geometry.canvas（F4）`);
		eq(preview.pads, { left: kernelGeo.padsPx.left, right: kernelGeo.padsPx.right, top: kernelGeo.padsPx.top, bottom: kernelGeo.padsPx.bottom }, `${testCase.label}：卡片预览四边 == 内核 geometry.padsPx（F4）`);
		eq(preview.latent, { width: kernelGeo.latent.width, height: kernelGeo.latent.height }, `${testCase.label}：卡片预览 latent == 内核 geometry.latent`);
		if (testCase.wantPadsSource) eq(preview.padsSource, testCase.wantPadsSource, `${testCase.label}：边距来源标注＝${testCase.wantPadsSource}`);
	}

	// 钉死 Captain 点名的真值：ratioCanvas 先定长边再 32 取整，9:16@1MP 必须是 768×1344（不是 736×1344）。
	const portrait = api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "targetRatio", ratio: "9:16", mp: 1, snap: 0 }));
	eq([portrait.canvas.width, portrait.canvas.height], [768, 1344], "9:16@1MP（吸附关）＝ 768×1344（Captain 真值）");
	const landscape = api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "targetRatio", ratio: "16:9", mp: 1, snap: 0 }));
	eq([landscape.canvas.width, landscape.canvas.height], [1344, 768], "16:9@1MP（吸附关）＝ 1344×768（Captain 真值）");
	const snappedPortrait = api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "targetRatio", ratio: "9:16", mp: 1, snap: 5 }));
	eq([snappedPortrait.canvas.width, snappedPortrait.canvas.height], [770, 1345], "9:16@1MP（吸附 5）＝ 770×1345（吸附是模数，不是 32）");
	const kernelPortrait = kernel.resolveOutpaintGeometry({ ...api.outpaintRunBodyOf(target, draftOf({ mode: "targetRatio", ratio: "9:16", mp: 1, snap: 0 }), SOURCE_SIZE), sourceWidth: 800, sourceHeight: 600 }).geometry;
	eq([kernelPortrait.canvas.width, kernelPortrait.canvas.height], [768, 1344], "同一组参数内核也是 768×1344（两侧同口径）");
	eq(api.outpaintRatioCanvasOf(api.outpaintRatioAspectOf("9:16"), 1), { width: 768, height: 1344 }, "outpaintRatioCanvasOf 与服务端 ratioCanvas 逐步同式（先长边后短边）");
	eq(api.outpaintRatioCanvasOf(api.outpaintRatioAspectOf("1:1"), 4), { width: 2016, height: 2016 }, "1:1@4MP 走同一换算");

	// F5 等效读数：占位符里的换算也是服务端口径（trunc(边长 × 比例) / distributePads）。
	const pixelsPreview = api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "pixels", pads: { left: 200, right: 200, top: 300, bottom: 300 }, snap: 0 }));
	const echo = api.outpaintEquivalentOf(pixelsPreview, draftOf({ mode: "pixels", pads: { left: 200, right: 200, top: 300, bottom: 300 }, snap: 0 }));
	eq(echo.ratios, { left: 0.25, right: 0.25, top: 0.5, bottom: 0.5 }, "像素档等效扩大比例 ＝ pad ÷ 该边原图边长（F5 占位符）");
	eq(api.outpaintRatioPxOf(800, 0.25), 200, "outpaintRatioPxOf 与内核 ratioExpandToPixels 同式（trunc）");
	eq(api.outpaintRatioPxOf(600, 0.5), 300, "outpaintRatioPxOf 上边按高算");
	ok(/^(?:≈?\d+:\d+)$/.test(echo.ratioToken), `等效比例 token 形如 W:H 或 ≈W:H — got ${echo.ratioToken}`);
	eq(echo.ratioToken, "1:1", "1200×1200 约成整数比 1:1（不是白名单近似档）");
	const squareEcho = api.outpaintEquivalentOf(api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "pixels", pads: { left: 200, right: 200, top: 300, bottom: 300 }, snap: 0 })), draftOf({ mode: "pixels" }));
	eq(squareEcho.canvas, { width: 1200, height: 1200 }, "等效读数的画布与预览一致");
	const resEcho = api.outpaintEquivalentOf(api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "targetRatio", ratio: "9:16", mp: 1, snap: 0 })), draftOf({ mode: "targetRatio" }));
	eq(resEcho.ratioToken, "4:7", "768×1344 约成整数比 4:7（1024:576 那种无效 token 不能直接回填）");

	// 边界夹紧（F3）
	eq(api.outpaintPadIntOf(99999), 3000, "outpaintPadIntOf 夹上界 +3000");
	eq(api.outpaintPadIntOf(-99999), -3000, "outpaintPadIntOf 夹下界 −3000");
	eq(api.outpaintRatioExpandOf(9), 3, "outpaintRatioExpandOf 夹到 ratioMax=3");
	eq(api.outpaintResIntOf(99999), 4096, "outpaintResIntOf 夹到 maxSide=4096");
	eq(api.outpaintResIntOf(1), 64, "outpaintResIntOf 夹到 resMin=64");
	// t16 语义：画布吸附只在 ratio/resolution 两档、只向上取整；pixels 档画布 = 原图 + 四边 精确相加。
	eq(api.outpaintSnapCeilOf(1000, 700, 0, 4096), { width: 1000, height: 700, snapped: false }, "snap=0 关闭吸附（内核同口径）");
	eq(api.outpaintSnapCeilOf(1000, 700, 32, 4096), { width: 1024, height: 704, snapped: true }, "snap=32 按 32 **向上**取整（内核只 ceil，旧的取最近口径已删）");
	eq(api.outpaintSnapCeilOf(768, 1344, 5, 4096), { width: 770, height: 1345, snapped: true }, "snap=5 的 ceil 真值 770×1345（与内核 ratio 档一致）");
	eq(api.outpaintCanvasFromPadsOf({ width: 800, height: 600 }, { left: 100, right: 50, top: 20, bottom: 30 }), { width: 950, height: 650 }, "pixels 档 canvas = 原图 + 四边 精确相加（内核 :602-607，无吸附）");
	ok(!source.includes("const outpaintSnapOf ="), "客户端不留第二套吸附口径（t16 后只有 snapCanvas(…, ceil) 一条）");
	eq(api.outpaintRoundToOf(1000, 32), 992, "outpaintRoundToOf 取最近 32 倍（向下 992）");
	eq(api.outpaintRoundToOf(1024, 32), 1024, "outpaintRoundToOf 已是 32 倍数不变");

	/* ---------- t5 交互层：拖动数学全在纯函数里，卡片只接指针 ---------- */
	// 验收 4：落点吸附阈值 0 / 5 / 20（slider 0–20，初值 5，步长 1）。
	eq(api.outpaintSnapStepOf(123, 0), 123, "snap=0 → 只取整不吸附");
	eq(api.outpaintSnapStepOf(122, 5), 120, "snap=5 落点向下取格 122→120");
	eq(api.outpaintSnapStepOf(123, 5), 125, "snap=5 落点向上取格 123→125");
	eq(api.outpaintSnapStepOf(139, 20), 140, "snap=20 阈值上限：139→140");
	eq(api.outpaintSnapStepOf(-7, 5), -5, "负位移（向内裁）同样落格");
	eq(api.outpaintSnapStepOf(3, 5), 5, "小位移不塌成 0（至少一格）");

	// t16：长边超上限时内核按这一轴相对比例吸四边（padsPx 会被改写 → 卡片必须显示来源）。
	const shrinkPreview = api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "pixels", pads: { left: 2000, right: 2000, top: 0, bottom: 0 }, snap: 0 }));
	eq(shrinkPreview.canvas, { width: 4096, height: 600 }, "长边超上限 → 画布吸回 4096");
	eq(shrinkPreview.pads, { left: 1648, right: 1648, top: 0, bottom: 0 }, "四边按这一轴相对比例分摊（2000/2000 → 1648/1648）");
	eq(shrinkPreview.cropGap, 8, "latent 与画布的差在容差内（cropGap 8 ≤ 64）");
	eq(shrinkPreview.blocked, "", "长边吸得动 → 不阻塞提交");
	const raisedLimits = api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "pixels", pads: { left: 2000, right: 2000, top: 0, bottom: 0 }, snap: 0 }), { limits: { maxSide: 8192, roundTo: 32, marginAbs: 3000, maxSingleSideCrop: 64 } });
	eq(raisedLimits.canvas, { width: 4800, height: 600 }, "limits 读的是 board payload（服务端抬高 maxSide 时卡片不还按 4096 判）");
	eq(raisedLimits.padsSource, "asked", "limits 抬高后四边保持用户填的原值");
	const impossible = api.outpaintPreviewOf({ width: 5000, height: 1000 }, draftOf({ mode: "pixels", pads: { left: 100, right: 100, top: 0, bottom: 0 }, snap: 0 }));
	ok(impossible.blocked !== "", "长边吸不动（原图本身超上限）→ blocked 给可读原因（禁提交，不白跑 GPU）");
	ok(impossible.blocked.includes("原图大小"), "原因里给了可执行动作（降原图大小 / 降边距）");

	// t16：四边过画板变体口径（内核 :617-666）——卡片按 board 给的 padRule 拦/夹，并说清来源。
	const directionRule = { variant: "direction", min: 0, max: 3000, forbidCrop: true };
	eq(api.outpaintPadFloorOf(directionRule, 600), 0, "按方向节点的下限 = 0（不接受向内裁）");
	const dirFit = api.outpaintFitPadsOf({ left: 100, right: 100, top: -50, bottom: 0 }, directionRule, SOURCE_SIZE, []);
	ok(dirFit.blocked.includes("direction") && dirFit.blocked.includes("0..3000"), "blocked 文案点名节点与允许范围（与服务端 422 同要点）");
	eq(dirFit.pads.top, -50, "forbidCrop=true 时卡片不改值（服务端 422 才是真相，卡片只拦不猜）");
	ok(api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "pixels", pads: { left: 100, right: 100, top: -50, bottom: 0 }, snap: 0 }), { padRule: directionRule }).blocked !== "", "预览里就带出这条 422 风险（不必等提交才发现）");
	const visualRule = { variant: "visual", min: -3000, max: 3000, cropFloorRatio: 0.9 };
	eq(api.outpaintPadFloorOf(visualRule, 600), -540, "可视化画板每轴可裁到 90% → 下限 −floor(600×0.9) = −540");
	const visualPreview = api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "pixels", pads: { left: 0, right: 0, top: -560, bottom: 0 }, snap: 0 }), { padRule: visualRule });
	eq(visualPreview.pads.top, -540, "向内裁夹到画板保底（−560 → −540）");
	eq(visualPreview.padsSource, "nodeRule", "被画板口径改过 → 边距来源标记 nodeRule");
	ok(visualPreview.notes.some((line) => line.includes("向内裁到 -540")), "卡片不静默改数：notes 写明改到哪");
	eq(visualPreview.canvas, { width: 800, height: 60 }, "画板口径改过四边后画布随之重算（守恒仍成立）");
	const resizePreview = api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "pixels", pads: { left: -100, right: 0, top: 0, bottom: 0 }, snap: 0 }), { padRule: { variant: "target-wh", min: 0, max: 3000, forbidCrop: "resize" } });
	eq(resizePreview.pads.left, 0, "按目标宽高节点的负边距 → 夹到 0（服务端会等比缩原图，卡片夹边距 + 守恒失效要看得见）");
	ok(resizePreview.notes.some((line) => line.includes("向内裁到")), "夹到下限时在 notes 里说明（卡片不静默改数）");

	// 验收 1：拖原图本体 → 四边实时变；拖动期间不许把原图推出尺寸框（不产生负边距）。
	const bodyDraft = draftOf({ mode: "pixels", pads: { left: 100, right: 50, top: 20, bottom: 30 }, snap: 5 });
	const bodyPreview = api.outpaintPreviewOf(SOURCE_SIZE, bodyDraft);
	eq(bodyPreview.padsSource, "asked", "t16 固定像素档：用户填的四边就是最终四边（asked，不被重算）");
	ok(bodyPreview.notes.some((line) => line.includes("不改四边也不吸画布")), "卡片在 notes 里说明 snap 在这一档只走整除数 / latent");
	eq(bodyPreview.latent, { width: 960, height: 640 }, "snap 影响的只有 latent（950×650 → 960×640）");
	const moved = api.outpaintBodyDragOf(bodyPreview, "pixels", { x: 30, y: -10 }, 5);
	eq(moved.patch.pads, { left: 130, right: 20, top: 10, bottom: 40 }, "拖动位移 → 四边（左右之和 / 上下之和守恒 = 尺寸框不动）");
	eq(moved.switched, false, "固定像素行内部拖动不切档");
	eq(api.outpaintBodyDragOf(bodyPreview, "pixels", { x: -9999, y: 0 }, 5).patch.pads, { left: 0, right: 150, top: 20, bottom: 30 }, "往左推到底 → 左边 0 / 右边吃掉全部（原图不越出尺寸框，验收 1）");
	eq(api.outpaintBodyDragOf(bodyPreview, "pixels", { x: 9999, y: 9999 }, 5).patch.pads, { left: 150, right: 0, top: 50, bottom: 0 }, "往右/下推到底 → 同样夹在框内（拖动期间不出现负边距）");
	const landedDraft = { ...bodyDraft, ...moved.patch };
	const landedPreview = api.outpaintPreviewOf(SOURCE_SIZE, landedDraft);
	eq(landedPreview.pads, moved.patch.pads, "实时联动：拖完的 draft 再走预览 = 拖出来的四边（图内读数跟着变）");
	eq(landedPreview.canvas, { width: 950, height: 650 }, "实时联动：本体拖动不改目标画布（只改原图在框里的位置）");
	eq(api.outpaintRunBodyOf(target, landedDraft, SOURCE_SIZE).padsPx, moved.patch.pads, "实时联动：提交 body 的四边 = 拖动落点（固定像素行的数值跟着变）");
	const ratioDragPreview = api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "ratio", ratios: { left: 0.25, right: 0.25, top: 0.5, bottom: 0.5 }, snap: 0 }));
	eq(ratioDragPreview.pads, { left: 200, right: 200, top: 300, bottom: 300 }, "固定比例档的等效四边（trunc(800×0.25)=200 / trunc(600×0.5)=300）");
	const ratioDragged = api.outpaintBodyDragOf(ratioDragPreview, "ratio", { x: -100, y: 0 }, 0);
	eq(ratioDragged.patch.ratios, { left: 0.13, right: 0.38, top: 0.5, bottom: 0.5 }, "固定比例行：同样的拖动换算成 ratios（ratioExpandToPixels 的反函数）");
	ok("ratios" in api.outpaintRunBodyOf(target, { ...draftOf({ mode: "ratio" }), ...ratioDragged.patch }, SOURCE_SIZE), "固定比例行拖完仍然发 ratios（不泄漏成 padsPx）");
	const offCenter = api.outpaintBodyDragOf(api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "targetRatio", ratio: "9:16", mp: 1, snap: 0 })), "targetRatio", { x: 40, y: 0 }, 5);
	eq(offCenter.switched, true, "目标比例档的四边由服务端居中分配，表达不了偏心 → 切档（验收 3 的另一半）");
	eq(offCenter.patch.mode, "pixels", "偏心拖动切到「固定像素」行（四边输入随即变成真值，不是占位）");

	// 验收 2：拖右下角 → 等比 scale（落点吸附、上下限夹紧、只改 scale 这一族）。
	const scaled = api.outpaintScaleDragOf(bodyPreview, SOURCE_SIZE, 1, { x: 50, y: 40 }, 5);
	eq(Object.keys(scaled.patch), ["scale"], "拖角只改 scale（t16 守恒：pixels 档画布随原图一起长，四边不动）");
	eq(scaled.patch.scale, 1.063, "拖角 → scale 落格 1.063（800×1.063 ≈ 850 = 每 5px 一档）");
	ok(Math.abs(Math.round(scaled.patch.scale * 800) - 850) <= 1, "验收 2：落点在吸附格上（round(800×scale)=850）");
	eq(api.outpaintScaleDragOf(bodyPreview, SOURCE_SIZE, 1, { x: 99999, y: 99999 }, 5).patch.scale, 3, "验收 2：超出上限夹到 3（不抖）");
	eq(api.outpaintScaleDragOf(bodyPreview, SOURCE_SIZE, 1, { x: -99999, y: -99999 }, 5).patch.scale, 0.2, "验收 2：低于下限夹到 0.2（不抖）");
	eq(Object.keys(api.outpaintScaleDragOf(bodyPreview, SOURCE_SIZE, 1, { x: 99999, y: 99999 }, 5).patch), ["scale"], "夹紧后仍然只改 scale 一个字段");
	const scaledDraft = { ...bodyDraft, ...scaled.patch };
	const scaledPreview = api.outpaintPreviewOf(SOURCE_SIZE, scaledDraft);
	eq(scaledPreview.scaledSource, { width: 850, height: 638 }, "实时联动：原图块按新 scale 等比长（round(800/600×1.063)）");
	eq(scaledPreview.canvas, { width: 1000, height: 688 }, "实时联动：目标画布随原图长（守恒：原图 + 四边 == 画布）");
	eq(scaledPreview.pads, { left: 100, right: 50, top: 20, bottom: 30 }, "拖角不改四边（与「原图大小」slider 同一个语义）");
	eq(api.outpaintRunBodyOf(target, scaledDraft, SOURCE_SIZE).scale, scaled.patch.scale, "实时联动：提交 body 的 scale = 拖角落点（与 slider 同一个值）");

	// 验收 3：拖尺寸框 → 改目标尺寸；落到按钮档之外的比例 ⇒ 所有比例按钮失活。
	const framePixels = api.outpaintFrameDragOf(bodyPreview, "pixels", "right", { x: 50, y: 0 }, 5);
	eq(framePixels.patch.pads, { left: 100, top: 20, right: 100, bottom: 30 }, "固定像素行拖右边 = 只改这一边的边距（落格 5）");
	eq([framePixels.patch.pads.left, framePixels.patch.pads.right, framePixels.patch.pads.top, framePixels.patch.pads.bottom], [100, 100, 20, 30], "同一组四边按左/右/上/下读一遍（不依赖键序）");
	eq(api.outpaintPreviewOf(SOURCE_SIZE, { ...bodyDraft, ...framePixels.patch }).canvas, { width: 1000, height: 650 }, "实时联动：拖框后目标画布 950→1000");
	const trPreview = api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "targetRatio", ratio: "9:16", mp: 1, snap: 0 }));
	const trDragged = api.outpaintFrameDragOf(trPreview, "targetRatio", "corner", { x: 32, y: -64 }, 0);
	eq(trDragged.patch.ratio, "5:8", "拖框后写成拖出来的精确整数比 5:8（不在七档按钮里）");
	eq(api.OUTPAINT_FORM_RATIO_TOKENS.includes(trDragged.patch.ratio), false, "验收 3：新比例不是按钮档 ⇒ 所有比例按钮的激活态自动取消");
	eq(trDragged.patch.mp, 1, "验收 3：MP 读数按新面积重算（800×1280 ≈ 1.02MP → 1）");
	eq(trDragged.switched, false, "面积在 1–4MP 窗口 + 约得成整数比 → 留在目标比例行");
	eq(api.outpaintPreviewOf(SOURCE_SIZE, { ...draftOf({ mode: "targetRatio", ratio: "9:16", mp: 1, snap: 0 }), ...trDragged.patch }).canvas, { width: 800, height: 1280 }, "实时联动：改值后再走一次预览 = 拖出来的框（预览不是假数）");
	const offWindow = api.outpaintFrameDragOf(trPreview, "targetRatio", "corner", { x: 64, y: -144 }, 0);
	eq(offWindow.switched, true, "面积掉出 1–4MP 窗口 → 这一族装不下，切档（验收 3）");
	eq(offWindow.patch, { mode: "resolution", width: 832, height: 1200 }, "装不下时切到「目标分辨率」行写 width/height");
	const ratioFrame = api.outpaintFrameDragOf(ratioDragPreview, "ratio", "right", { x: 5000, y: 0 }, 0);
	eq(ratioFrame.switched, true, "固定比例行拖出 0–3 窗口 → 切档（线上词表装不下）");
	eq(ratioFrame.patch.width, 4096, "切档时宽高也即时夹进 64–4096（R1：不把 6200 写进表）");
	const resFrame = api.outpaintFrameDragOf(api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "resolution", width: 1024, height: 576, snap: 0 })), "resolution", "bottom", { x: 0, y: 100 }, 0);
	eq(resFrame.patch, { width: 1024, height: 676 }, "目标分辨率行拖下边 → 直接改 height（不切档）");
	eq(resFrame.switched, false, "目标分辨率行内部拖动不切档");
	const ceilFrame = api.outpaintFrameDragOf(api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "resolution", width: 1024, height: 576, snap: 0 })), "resolution", "bottom", { x: 0, y: 103 }, 5);
	eq(ceilFrame.patch, { width: 1025, height: 685 }, "目标比例/分辨率档拖框按内核 ceil 吸画布（位移先落格 105 → 681 → ceil 5 = 685）");

	// 验收 5 / R3：预览矩形换算——负边距要画到框外（不是被 Math.max(0,…) 吞掉）。
	const cropGeom = api.outpaintFrameGeomOf(api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "pixels", pads: { left: -100, right: 0, top: 0, bottom: 0 }, snap: 0 })), 260);
	ok(cropGeom.source.left < 0, "R3：负边距时原图块的 left 是负数（画到尺寸框外）");
	eq(cropGeom.source.left, -37, "R3：负边距按 fit 等比换算（round(−100×260/700) = −37）");
	eq(cropGeom.cropped, true, "R3：cropped 标记告诉卡片要画被裁的那块（ghost 层 + 向内裁读数）");
	eq(cropGeom.frame.width, 297, "外框 = 尺寸框 ∪ 原图块 的外接框（溢出的地方有地方画）");
	eq(cropGeom.frameOffset, { x: 37, y: 0 }, "尺寸框在外框里的原点（ghost 层与尺寸框共用一套坐标）");
	eq(api.outpaintFrameGeomOf(null, 260), null, "拿不到预览时 frameGeom 返回 null（卡片不崩）");
	const fitGeom = api.outpaintFrameGeomOf(bodyPreview, 260);
	eq(fitGeom.stage, { width: 260, height: 178 }, "验收 5：尺寸框边长随目标尺寸走（长边压到 260）");
	eq(fitGeom.source, { width: 219, height: 164, left: 27, top: 5 }, "验收 5：原图块按同一 fit + 四边等比落位");
	eq(fitGeom.cropped, false, "四边都是正的向内布局 → 不算被裁");
	eq(api.outpaintFitOf({ width: 950, height: 650 }, 260), 260 / 950, "fit = 最长边压到 260 的等比系数");
	eq(api.outpaintFitOf({ width: 100, height: 80 }, 260), 1, "小图只缩不放（fit ≤ 1）");
	eq(api.OUTPAINT_FORM_FRAME_EDGES, ["right", "bottom", "corner"], "t5 尺寸框手柄就三枚（右 / 下 / 右下角）");
	ok(Number(api.OUTPAINT_FORM_GHOST_OPACITY) <= 0.5, "验收 5：框外/被裁部分的不透明度 ≤0.5（用 ghost 层 + 尺寸框裁剪表达）");
	ok(Number(api.OUTPAINT_FORM_HIT_PX) >= 16, "验收 2：手柄命中区 ≥16px");

	// 没有原图尺寸时表照样渲染（预览返回 null，占位符给可读说明）
	eq(api.outpaintPreviewOf(null, draftOf({})), null, "拿不到原图尺寸时预览返回 null（卡片不崩）");
})()
	.catch((error) => {
		failures.push(`内核对拍段抛错：${error && error.stack ? error.stack : error}`);
	})
	.then(() => {
		if (failures.length > 0) {
			console.error(`\noutpaint form fixture: ${failures.length} failed / ${passed} passed`);
			for (const label of failures) console.error(`  - ${label}`);
			process.exitCode = 1;
		} else {
			console.log(`outpaint form fixture: ${passed}/${passed} passed`);
		}
	});
