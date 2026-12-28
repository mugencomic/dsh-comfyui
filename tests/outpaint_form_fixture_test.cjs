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
ok(source.includes("const submitOutpaint = async (roundNote) => {"), "扩图提交函数叫 submitOutpaint（0.9.3 ⑤：多一个可选的轮次说明参数，重抽按钮复用同一条路径）");
ok(/onClick: \(\) => \{\s*void submitOutpaint\(\);\s*\}/.test(source), "0.9.3 ⑥：生成按钮挂的是 submitOutpaint（包一层 void：它现在返回 Promise 且收可选参数；钉法容忍换行）");
ok(source.includes('"data-outpaint-submit-row": "true"'), "0.9.3 ⑥：底行有一枚可定位的提交行容器（data-outpaint-submit-row）");
ok(source.includes('"data-outpaint-submit": "true"'), "0.9.3 ⑥：「生成扩图」按钮本身可定位（data-outpaint-submit）");
ok(source.includes('"data-outpaint-redraw": "same"') && source.includes('"data-outpaint-redraw": "prompt"'), "0.9.3 ⑥：卡内新增两枚重抽按钮（0.9.2 卡片根本没有这两枚，它们在回合尾 ComfyRetryActions 里 —— 真机⑥要求挪到生成旁边）");
{
	const submitRowIndex = source.indexOf('"data-outpaint-submit-row": "true"');
	const submitBtnIndex = source.indexOf('"data-outpaint-submit": "true"');
	const redrawSameIndex = source.indexOf('"data-outpaint-redraw": "same"');
	const redrawPromptIndex = source.indexOf('"data-outpaint-redraw": "prompt"');
	ok(submitRowIndex >= 0 && submitRowIndex < submitBtnIndex && submitBtnIndex < redrawSameIndex && redrawSameIndex < redrawPromptIndex,
		"0.9.3 ⑥：三枚按钮在同一行、紧邻（DOM 顺序 = 提交行 → 生成扩图 → 再次重抽 → 改变提示词重抽）");
}
ok(!outpaintRegion.includes('"/comfyui/retry"') && !outpaintRegion.includes("RETRY_PRESET_OPTIMIZE"),
	"0.9.3 ⑥：卡内不得出现 comfyui/retry 调用，也不得走 sendUser(RETRY_PRESET_OPTIMIZE)（那会变成模型调用、进回合尾画廊、不进卡内轮次）");

/* F6 → 0.9.1 需求②-六（取消切档）：档位选择器不再是可点的 radio，行标签就是这一行的名字；
   生效档由「用户改了哪一行」决定。这里同时钉三件事：标签不接操作（aria-disabled、没有 onClick）、
   测试抓手还在（data-outpaint-mode）、生效状态换到 data-outpaint-row-active 上。 */
ok(source.includes('"aria-disabled": "true"'), "0.9.1 行标签带 aria-disabled（辅助技术不把它当可操作控件）");
ok(source.includes('"data-outpaint-mode": mode'), "行标签仍带 data-outpaint-mode（测试可钉四行）");
ok(source.includes('"data-outpaint-row-active": state === "active" ? "true" : "false"'), "生效行用 data-outpaint-row-active 表达（不再靠 radio 的 aria-pressed）");
ok(!/const modeRadio = /.test(source), "可点的 modeRadio 实现已删（0.9.1 取消切档）");
ok(!/"aria-pressed": draft\.mode === mode/.test(source), "行标签上不再有 aria-pressed（那会把它表达成可切换的按钮）");
ok(!/\.map\(modeButton\)/.test(source), "表格外那排重复模式按钮已删（F6）");
ok(!source.includes('["pixels", "ratio", "targetRatio", "resolution"].map('), "没有第二处四档按钮数组（F6）");

/* 2x4 控件表：四行标签 + 渲染顺序 */
const modeLabels = [...source.matchAll(/(\w+):\s*"(固定像素|固定比例|目标比例|目标分辨率)"/g)].map((m) => m[2]);
eq(modeLabels.length >= 4 ? modeLabels.slice(0, 4) : modeLabels, ["固定像素", "固定比例", "目标比例", "目标分辨率"], "OUTPAINT_FORM_MODE_LABELS 四档顺序");
const rowOrder = ['"row-pixels"', '"row-ratios"', '"row-ratio"', '"row-resolution"'].map((anchor) => source.indexOf(anchor));
ok(rowOrder.every((value, index) => value >= 0 && (index === 0 || value > rowOrder[index - 1])), "四行渲染顺序是 像素→比例→目标比例→分辨率");

/* F5 → 0.9.1 需求②-六：四行同时可用。0.9.0 把非激活行的输入框 disabled 掉（F5），
   用户想改哪一行都得先点标签切档；0.9.1 起标签不可点 ⇒ 任何一处都不许再拿 activeRow 去禁用控件。
   占位符那一份照旧（等效值来自 outpaintEquivalentOf，见下面 F4/F5 那组）。 */
for (const mode of ["pixels", "ratio", "targetRatio", "resolution"]) ok(!source.includes(`disabled: !activeRow("${mode}")`), `「${mode}」行不再被 disabled 锁掉（0.9.1 四行同时可用）`);
ok(!/disabled:\s*!activeRow\(/.test(outpaintRegion), "整段扩图卡里没有任何一处用 activeRow 去禁用控件（切档取消的机器可查形式）");
ok(source.includes("const activeRow = (mode) => draft.mode === mode;"), "activeRow 留着，但只用于文案（说清当前是哪一档在生效）");
/* 0.9.3 t17 C（真机第三批·文案删减）改钉，旧→新：
   旧钉：source 含可见小字「改这里的值就切到本档」（0.9.1 起写在目标分辨率那行的 hint 里）。
   新钉：这句可见解释按队长要求删掉；「改哪一行就用哪一档」这条语义【没有丢】，现在写在可访问位置——
   行标签的 aria-label「改这一行的值就用这一档，不必点标签」与 title（含 OUTPAINT_FORM_MODE_HINTS 的取值窗口），
   加上目标宽/高输入框自己的 title「留空＝联动…输入过就以输入为准」。产品需求变化，不是放宽：
   机器可查的字符串从可见文案换成 aria/可访问属性，正反两面都钉住。 */
ok(!source.includes("改这里的值就切到本档"), "t17 C：可见小字「改这里的值就切到本档」已删（截图红圈那条）");
ok(source.includes("改这一行的值就用这一档"), "t17 C：同一语义挪进行标签 aria-label，读屏与悬停仍讲得清「改哪行用哪档」");
ok(source.includes("留空＝这一格跟其它档联动"), "t17 C：目标宽/高输入框的 title 仍写联动与提交口径（校验语义没删）");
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
/* 0.9.3 t17 B（队长 m01702）改钉，旧→新：旧钉「MIN=0 / MAX=20，像素吸附 0–20」；
   新钉「MIN=0 / MAX=48 / DEFAULT=16」—— 真机要求初始 16px、滑条上限 48px。
   同一条改动里，旧兜底三处不一致（draft/快照 5、预览与提交体 0）统一成 DEFAULT。
   当时上报的口径冲突已由 t18 结案：服务端那扇窗的上限跟着抬到同一个数（内核 + 工具描述 + 路由文案同一份），
   ⇒ 卡片滑到 21–48 提交不再被判越界；两侧同源的回归钉在 tests/verify-outpaint-params.mjs §Q。 */
ok(source.includes("const OUTPAINT_FORM_SNAP_MIN = 0;") && source.includes("const OUTPAINT_FORM_SNAP_MAX = 48;"), "t17 B 像素吸附窗口 = 0–48（旧 0–20）");
ok(source.includes("const OUTPAINT_FORM_SNAP_DEFAULT = 16;"), "t17 B 新增默认常量 = 16（卡片初始值与旧快照缺 snap 时的兜底，同一份）");
ok(source.includes("const OUTPAINT_FORM_COUNT_MIN = 1;") && source.includes("const OUTPAINT_FORM_COUNT_MAX = 4;"), "抽数 1–4");
ok(source.includes('slider(draft.scale, OUTPAINT_FORM_SCALE_MIN'), "原图大小 slider 渲染");
ok(source.includes('slider(draft.snap, OUTPAINT_FORM_SNAP_MIN'), "像素吸附 slider 渲染");
ok(source.includes('slider(draft.count, OUTPAINT_FORM_COUNT_MIN'), "抽数 slider 渲染");
ok(source.includes("slider(draft.mp, OUTPAINT_FORM_MP_MIN"), "MP slider 渲染在目标比例行");
ok(!source.includes("disabled: !activeRow(\"targetRatio\")"), "MP slider 不再被禁用（0.9.1：拖它就把生效档切到目标比例行）");
ok(source.includes("只在「目标比例」这一行生效"), "MP 的 title 仍说清它只在这一行生效（Captain 裁定 #1：不动条目级 mp）");

/* F7：预览是静态图形（灰底尺寸框 + 缩放后的原图块），board 命中信息有独立一行 */
ok(source.includes('"data-outpaint-stage": "true"'), "预览有目标尺寸框（灰底 canvas 舞台）");
ok(source.includes('"data-outpaint-source-box": "true"'), "预览里有按比例缩放的原图占位块");
ok(source.includes('background: board.padColor || OUTPAINT_FORM_PAD_COLOR, overflow: "visible"'), "0.9.2 ⑩：尺寸框底色取 board 给的补色（回退 #808080），stage 不再裁剪 ⇒ 原图块不会整块被裁没（真机第 ⑩ 条「原图消失」就是这一刀）");
	ok(!source.includes('OUTPAINT_FORM_PAD_COLOR, overflow: "hidden"'), "0.9.2 ⑩：画板那层不许回到 overflow:hidden（回去就等于又把原图裁没）");
	ok(source.includes('"data-outpaint-crop-shade": shade.edge'), "0.9.2 ⑩：被裁掉的几块改用斜纹阴影表达（data-outpaint-crop-shade），信息不丢、图也不缺");
	ok(/const outpaintCropShadesOf = /.test(source), "0.9.2 ⑩：裁切阴影的几何出自纯函数 outpaintCropShadesOf");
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
/* 0.9.2 ③（队长裁定 #3 当年推翻 0.9.1 t5）→ 0.9.3 真机②（队长 2026-12-09 裁定 6 加回）：
   拖原图块 = 【同时改四边】（语义不是平移），而拖网格空白仍是平移。0.9.2 摘掉它的理由是
   「0.9.1 那条会在拖动里把档位从目标比例翻成固定像素、并把四边夹回 [0,3000]」——
   本次加回时把那个病因一起治掉：路由在 pointerdown 按【当前档】定（只有 pixels/ratio 档走 body 拖），
   拖动过程中不跨档（outpaintBodyDragOf 对其它档返回 null），四边按守恒重分配、允许带符号。
   旧钉（三条，全部反转，旧→新在此披露）：
     · `!source.includes('beginDrag("body"')` → 现在必须出现（且只在 beginSourceDrag 这一条路上）
     · `onPointerDown: beginPan` ≥ 2 处 → 只剩画布空白 1 处（原图块改挂 beginSourceDrag）
     · `onPointerMove/onPointerUp: movePan/endPan` 各 ≥ 2 处 → 原图块那一对换成 sourcePointerMove/sourcePointerEnd */
	ok(source.includes('beginDrag("body", "")'), "0.9.3 ②：原图块重新挂上 body 拖（语义＝同时改四边，不是平移）");
	ok(source.includes("onPointerDown: beginSourceDrag"), "0.9.3 ②：原图块的 onPointerDown 挂 beginSourceDrag（按当前档路由，不在拖动里切档）");
	ok((source.match(/onPointerDown: beginPan/g) || []).length >= 1, "0.9.3 ②：画布空白仍走 beginPan ⇒ 拖空白 = 平移视角（这条 0.9.2 的语义保留）");
	ok(source.includes("onPointerMove: sourcePointerMove") && source.includes("onPointerUp: sourcePointerEnd") && source.includes("onPointerCancel: sourcePointerEnd"),
		"0.9.3 ②：原图块的 move/up/cancel 成对挂在 sourcePointerMove/sourcePointerEnd（同一层可能承载 body 拖或平移，两半各自没启动就空转）");
	/* 0.9.11 R3（队长裁定 D2 = 方案 ii「挪裁框」开关，默认【关闭】）：这一枚 DOM 读数多了一种取值
	   「reposition」= 另两档 + 开关打开时，原图块那一层在按下那一刻走的是「把裁框在原图里挪」。
	   默认（开关关着）取值集合与 0.9.3–0.9.10 一字不差（pixels/ratio → body，另两档 → pan），
	   所以这不是放宽：开关没打开却报 reposition，下面第二句就红。行为级的另一半证明在
	   tests/verify-0.9.11-rework.mjs §R3（渲染级开关两态 + 纯函数级挪裁框守恒）。 */
	ok(source.includes('"data-outpaint-source-drag": draft.mode === "pixels" || draft.mode === "ratio"')
		&& source.includes('? "body"') && source.includes(': reposition === true ? "reposition" : "pan"'),
		"0.9.3 ②⑧ + 0.9.11 R3：原图块把【这次按下会走哪条路】写进 DOM（pixels/ratio 档 = body 改四边；targetRatio/resolution 档默认 = 平移，打开「挪裁框」= reposition），夹具可钉路由而不是猜");
	ok(source.includes('onPointerDown: beginDrag("scale", "")'), "t5 拖原图右下角 = 等比缩放（挂在 scale 手柄上）");
	ok(source.includes('onPointerDown: beginDrag("frame", edge)'), "t5 拖尺寸框右/下边 + 右下角 = 改目标尺寸");
	{
		// 0.9.3 ②（真机② + T1 C9）：手柄命中必须优先于原图块拖拽 —— 原图层在下、手柄在上。
		const sourceBoxIndex = source.indexOf('"data-outpaint-source-box": "true"');
		const frameHandleIndex = source.indexOf('"data-outpaint-frame-handle"');
		const scaleHandleIndex = source.indexOf('"data-outpaint-scale-handle": "true"');
		ok(sourceBoxIndex >= 0 && frameHandleIndex > sourceBoxIndex && scaleHandleIndex > sourceBoxIndex,
			"0.9.3 ②：六条边手柄与右下角缩放柄在 DOM 里排在原图块【之后】⇒ 同层叠置上手柄在上，先吃掉 pointer 事件（负控：把原图块挪到手柄后面会红）");
	}
ok(source.includes("onPointerMove: moveDrag"), "t5 move 只挂在被拖元素上（不开全局监听，验收 7）");
ok(source.includes("onPointerUp: endDrag") && source.includes("onPointerCancel: endDrag"), "t5 up/cancel 都收尾（endDrag）");
ok((source.match(/touchAction: "none"/g) || []).length >= 5, "t5 拖拽元素都带 touch-action:none（不污染宿主滚动，验收 7）");
ok(source.includes("node.setPointerCapture(pointerId);") && source.includes("node.releasePointerCapture(drag.pointerId);"), "t5 setPointerCapture / releasePointerCapture 成对（验收 1 的指针捕获）");
ok(source.includes("rafRef.current = window.requestAnimationFrame("), "t5 move 合并进一帧 rAF（连续 move 不重复重算几何）");
ok(source.includes("if (rafRef.current) window.cancelAnimationFrame(rafRef.current);"), "t5 卸载时取消挂着的 rAF（无悬挂回调，验收 7）");
ok(source.includes('"data-outpaint-crop": "true"'), "t5 负边距的「向内裁」读数行在渲染里（R3）");

/* ---------- 1e) 0.9.1 需求②-二/四/五/① 的渲染接线静态钉 ----------
   动态那一半（视角换算、手动吸附、ghost props、开发模式旗标）在内核对拍段末尾现势求值；
   这一组只钉「卡片真的把这些挂上了」，纯函数算得再好、渲染里没挂也是零。 */
// 需求②-二：深灰网格画布 + 视角层 + 三枚视角按钮 + 平移三件套。
ok(source.includes('"data-outpaint-canvas": "true"') && source.includes("...OUTPAINT_FORM_CANVAS_STYLE") && source.includes("...gridBackground"), "0.9.1 ②-二) 预览区里那块是画布（CANVAS_STYLE + 网格 backgroundImage），不再是白底壳");
ok(/background: OUTPAINT_FORM_CANVAS_BG,/.test(source), "0.9.1 ②-二) 画布底色取 CANVAS_BG（恒定中性深灰，不是主题别名）");
ok(/backgroundPosition: `\$\{view\.panX\}px \$\{view\.panY\}px`/.test(source), "0.9.1 ②-二) 网格跟着平移走 ⇒ 网格与内容同一个视角，不会拖空白时网格钉死在壳上");
ok(source.includes('onPointerDown: beginPan') && source.includes("onPointerMove: movePan") && source.includes("onPointerUp: endPan") && source.includes("onPointerCancel: endPan"), "0.9.1 ②-三) 画布空白处挂 pan 三件套（拖空白 = 平移视角）");
	/* 0.9.1 ②-三) 视角自成一态（不复用 draft ⇒ 不可能混进提交 body）。
	   旧钉只认一眼 `useState({ ...OUTPAINT_FORM_VIEW_RESET })`；0.9.3 ③ 要把视角整份存进卡记忆，
	   初值改成 restored-aware（恢复出来的 zoom/panX/panY，否则复位常量），这是③ 的行为差异，
	   按裁定 5 改写钉，并补一条「恢复分支只取那三键」的钉 —— 不变量一个都没少。 */
	ok(/const \[view, setView\] = useState\(\(\) => \(restored \? \{ zoom: restored\.view\.zoom, panX: restored\.view\.panX, panY: restored\.view\.panY \} : \{ \.\.\.OUTPAINT_FORM_VIEW_RESET \}\)\);/.test(source), "0.9.3 ③：view 仍是自成一态的一份 state（旧钉的常量初值 → 恢复初值 | 复位常量，两条来源之外没有第三种）");
	ok(/restored \? \{ zoom: restored\.view\.zoom, panX: restored\.view\.panX, panY: restored\.view\.panY \}/.test(source), "0.9.3 ③：恢复视角只取 zoom/panX/panY 三键（快照里多出别的键也不会漏进 view）");
	ok(/setView\(\{ \.\.\.OUTPAINT_FORM_VIEW_RESET \}\)/.test(source), "0.9.1 ②-三) 复位仍走同一份常量（「复位」按钮与换板那两处都写它）");
	ok(/setView\(\(current\) => /.test(source), "0.9.1 ②-三) 平移/缩放用函数式 setView 写同一份 view（没有第二条视角状态来源）");
ok(!/patch\(\{[^}]*\b(zoom|panX|panY)\b/.test(source) && !/setDraft\(\([^)]*\)[^;]*\b(zoom|panX|panY):/.test(source), "0.9.1 ②-三) 视角三值不进 draft（draft 是唯一喂给 outpaintRunBodyOf 的那张表）");
ok(source.includes('"data-outpaint-view": "out"') && source.includes('"data-outpaint-view": "in"') && source.includes('"data-outpaint-view": "reset"'), "0.9.1 ②-三) 缩小 / 放大 / 复位三枚按钮在渲染里（不用滚轮也能缩放，验收要靠按钮）");
ok(source.includes("onClick: () => zoomBy(-1)") && source.includes("onClick: () => zoomBy(1)") && source.includes("onClick: resetView"), "0.9.1 ②-三) 三枚按钮只挂视角动作（没有任何一处提交 / 取板调用）");
ok(!/zoomBy[^)]*submitOutpaint|resetView[^)]*submitOutpaint/.test(source), "0.9.1 ②-三) 视角动作里没有提交的影子");
ok(source.includes('"data-outpaint-view-readout": "true"') && source.includes("视角 ${Math.round(view.zoom * 100)}%"), "0.9.1 ②-三) 当前缩放有读数（用户看得见自己在几倍，不是隐形态态）");
ok(source.includes('"data-outpaint-view-layer": "true"') && source.includes("...OUTPAINT_FORM_VIEW_LAYER_STYLE"), "0.9.1 ②-二) 画布里面另有一层视角层（画布是窗口，缩放/平移都发生在这一层）");
ok(source.includes("translate(calc(-50% + ${view.panX}px), calc(-50% + ${view.panY}px))"), "0.9.1 ②-三) 复位视角 = zoom 1 + pan 0 + 50% 居中 ⇒ 内容比视口小时天然居中，不需要实测视口宽");
ok(source.includes("fit: viewFit") && !/fit: previewFit,/.test(source), "0.9.1 ②-三) 拖拽快照的换算分母是 viewFit = fit × zoom（放大之后拖一屏仍是同一段模型位移；退回 previewFit 就等于越放大拖得越快）");
ok(source.includes("!(viewFit > 0)"), "0.9.1 ②-三) 能不能拖的闸也看 viewFit（视角层还没算出来就不挂手势）");
// 需求②-四：真原图进 ghost 层（与 stage 里那块同一张签名票）。
ok(source.includes('"data-outpaint-source-ghost-img": "true"') && source.includes("outpaintSourceGhostPropsOf(board.sourceUrl, vg ? vg.ghost : null)"), "0.9.1 ②-四) ghost 层里也是真原图（同一个 sourceUrl，不另签第二张票），不再是空白块");
ok(source.includes("const ghostImg = srcBroken ? null") && /ghostImg\s*\n?\s*\?\s*h\("img", \{ key: "source-ghost-img"/.test(source), "0.9.1 ②-四) URL 失效时 ghost 退回描边框（不显示破图图标，也不白屏）");
// 需求②-五：尺寸框的交互覆盖层不可见，命中区 + cursor + aria-label 保留。
ok(/const OUTPAINT_FORM_HANDLE_STYLE = \{[\s\S]*?background: "transparent"/.test(source), "0.9.1 ②-五) 尺寸框手柄的样式常量里没有可见底色（不再是 rgba(127,127,127,…) 灰条）");
ok(!/background: dragging === `frame:\$\{edge\}`/.test(source), "0.9.1 ②-五) 渲染里不再给手柄 inline 灰底（0.9.0 那两条 0.22/0.55 的半透明方块已删）");
ok(source.includes('"data-outpaint-frame-handle": "true"') && /"aria-label": outpaintHandleLabelOf\(edge\)/.test(source), "0.9.1 ②-五) 不可见的手柄用 aria-label 说明拖的是什么 · 0.9.2 ⑥：标签出自 outpaintHandleLabelOf(edge)，六枚共用一套写法（左/上/左上角不会再漏）");
ok(/cursor: outpaintHandleCursorOf\(edge\)/.test(source), "0.9.1 ②-五) 光标仍表达可拖方向（不可见的命中区靠光标露出来）· 0.9.2 ⑥：六种光标由 outpaintHandleCursorOf 一处给（左/右 ew、上/下 ns、右下 nwse、左上 nesw），布局与光标跟新边一致");
ok(source.includes('"按住原图拖动 = 同时改四边边距（视角不动）；拖原图右下角缩放柄或尺寸框边手柄的优先级更高；「目标比例」「目标分辨率」两档里按住原图仍是平移视角"') && source.includes('"aria-label": reposition === true') && source.includes('"data-outpaint-reposition"'), "0.9.3 ②⑧ 原图块 aria-label 说的是【同时改四边】（旧钉 0.9.2 那句「= 平移视角（不改任何扩图参数）」已反转）并点名手柄优先与两档退回平移 · 0.9.11 R3：这句现在是两态的，默认（「挪裁框」关着）那一支仍旧逐字含这句；开关打开换成「挪裁框 + 每轴之和守恒」那一支（行为级两态证明在 tests/verify-0.9.11-rework.mjs §R3）");
// 需求②-①：说明 / notes / 视角 debug 文字默认不显示，只有开发模式下可见。
ok(/devMode && board\.notes\.length > 0/.test(source), "0.9.1 ②-①) 服务端 notes 默认不渲染（只在开发模式下原样输出）");
ok(source.includes('"data-outpaint-dev-hint": "true"') && /devMode\s*\n\s*\?\s*h\("div", \{ key: "hint-mode"/.test(source), "0.9.1 ②-①) 那段档位口径解释句也收进开发模式");
ok(source.includes('"data-outpaint-view-debug": "true"') && /devMode\s*\n\s*\?\s*h\(\s*\n?\s*"span",\s*\n?\s*\{ key: "view-debug"/.test(source), "0.9.1 ②-①) 视角 debug 读数也只在开发模式下出现");
ok(/outpaintFormDevModeOf\(args\)/.test(source), "0.9.1 ②-①) 开发模式由纯函数判（与 preview 旗标同一形状，可在夹具里现势求值）");
// 需求②-六：手动输入吃吸附（四边 + 目标宽高），与拖拽同一口径。
ok(/outpaintInputPadOf\(value, current\.snap, padWindow\(\), current\.pads\[key\]\)/.test(source), "0.9.1 ②-六) 四边输入 = 先按 padRule 窗口夹取、再按 snap 吸格（与拖拽同一 outpaintSnapStepOf）");
ok(/outpaintInputSideOf\(value, current\.snap\)/.test(source), "0.9.1 ②-六) 目标宽高输入同样吸格（走 patchSide，夹取 64–4096 在 outpaintInputSideOf 内部，R1 不放松）");
// 需求②-九（最小版）：方向标识上卡，数据源就是 preview.pads。
ok(source.includes('"data-outpaint-direction": directionLabel'), "0.9.1 ②-九) 卡上有一行方向标识（t4 的控件表之后可以把它挂到行标签上，同一份换算）");
ok(source.includes("· 方向 ${directionLabel || \"无\"}"), "0.9.1 ②-九) 状态行的四边读数里也带方向（用户不用自己数 L/R/T/B 哪几条非 0）");

/* ---------- 1a3b) t13（t6 复审 needs_revision）：F-01 / F-02 / F-03 / F-06 的静态钉 ----------
   这四条都是「改动没断言」那一类：t6 用变异证明摘掉它们本套网照样绿，所以这里补形式钉，
   渲染级（verify-outpaint-card-render 的 §3 / §3d / §7）补现场钉 —— 两边都有，摘任一侧都会红。 */
/* F-01（medium）：原图右下角那枚 scale 命中区与三条尺寸框手柄同一口径 —— 默认隐形，只在真拖它时亮一下。
   上面那组 rgba(127,127,127,…) 的钉只覆盖三条手柄；这一枚正压在用户点名的右/下交界上，
   所以在【样式常量】与【渲染处】两侧各钉一遍：把白底放回任一侧都红。 */
const scaleConstStart = source.indexOf("const OUTPAINT_FORM_SCALE_HANDLE_STYLE = {");
ok(scaleConstStart >= 0, "F-01) scale 命中区的样式常量还在锚点处（锚点漂了要先改测试，别把断言顺手删掉）");
const scaleHandleConst = source.slice(scaleConstStart, scaleConstStart + 420);
ok(/border: "1px solid transparent"/.test(scaleHandleConst), "F-01) 它的样式常量默认无边框（0.9.0 那圈 rgba(255,255,255,0.7) 白框已删）");
ok(/background: "transparent"/.test(scaleHandleConst), "F-01) 它的样式常量默认无填充（0.9.0 那块 rgba(255,255,255,0.3) 半透明白底已删）");
ok(!/rgba\(255,255,255,0\.3\)/.test(scaleHandleConst), "F-01) 常量里不再留那份 0.3 白底（反向变异：把它放回常量 ⇒ 这条红）");
ok(/background: dragging === "scale" \? "rgba\(255,255,255,0\.55\)" : "transparent"/.test(source), "F-01) 渲染处只有真在拖 scale 时才亮，其余时刻是 transparent（与三条手柄 borderColor 那招同一时态写法）");
ok(/borderColor: dragging === "scale" \? "rgba\(255,255,255,0\.75\)" : "transparent"/.test(source), "F-01) 描边同样只在拖的时候出现（拖哪一块只有那一块亮）");
ok(source.includes('"data-outpaint-scale-handle": "true"') && /"aria-label": "拖原图右下角命中区 = 等比缩放原图/.test(source), "F-01) 隐形之后这一处仍靠 aria-label + cursor 说清「这里能拖、拖它改原图大小」");
ok(/cursor: "nwse-resize"/.test(scaleHandleConst), "F-01) cursor 语义没被顺手改掉（②-二 的「拖右下角调 scale」靠的是命中区 + 光标，不是看得见）");
/* F-02（medium）：那条 169 字的手势说明默认只留一句短的，完整口径句收进开发模式，且两态各只有一枚。 */
ok(/devMode\s*\n\s*\?\s*h\("span", \{ key: "drag-hint", "data-outpaint-hint": "full"/.test(source), "F-02) 完整那句由 devMode 把关（摘掉这个判断 ⇒ 这一条与渲染级 §3d 那组一起红，就是 captain 要的反向变异对照）");
ok(source.includes('"data-outpaint-hint": "short"'), "F-02) 默认那一枚是压短过的、且带可断言的标记（0.9.0 那枚无标记 ⇒ 当时根本没法断言它是否常显）");
eq((source.match(/"data-outpaint-hint"/g) || []).length, 2, "F-02) 这一行只有长短两枚、不存在第三枚（长短并排 = 说明又铺回默认视图）");
ok(!/key: "drag-hint", style: OUTPAINT_FORM_DRAG_STYLE \}, "拖画布空白/.test(source), "F-02) 那条无标记、常显的长句没有以原样回来（这种写法被复制回来时这里就红）");
ok(!/key: "drag-hint", "data-outpaint-hint": "short"[^\n]*\}, "拖画布空白 = 平移视角（＋/.test(source), "F-02) 短句没被偷偷写回长句那么长（标记对了但内容又膨胀，§3 那条字数上限同时红）");
/* F-03（low）：两种拖互不打架 —— beginDrag 必须把冒泡截住，否则同一次按下会被画布的 beginPan 再接一遍。 */
ok(/const beginDrag = \(kind, edge\) => \(event\) => \{[\s\S]{0,400}?event\.stopPropagation\(\);/.test(source), "F-03) beginDrag 一开头就 stopPropagation（t6 变异 H 删掉这 24 字节 ⇒ 这一条与渲染级 §7 那串现场断言一起红）");
ok(/const moveDrag = \(event\) => \{[\s\S]{0,160}?if \(!drag\) return;[\s\S]{0,120}?event\.stopPropagation\(\);/.test(source), "F-03) 拖动路径上也一样：没在拖就直接返回，截流只发生一次（不会替别的层记账）");
ok(/const beginPan = \(event\) => \{/.test(source) && /if \(submitting \|\| !vg\) return;/.test(source), "F-03) 平移入口自己有闸（没有视角几何时点画布什么都不做，也不会误起一个拖拽）");
/* F-06（low）：用户看得见的文案里不许出现仓库文档路径 —— GUI 里点不开一个 .md 的章节号。 */
/* 逐行扫扩卡区域：任何一行里【引号内】出现 docs/ 就是把它写进了用户看得见的文案（注释里那些不算，
   注释行本身没有引号包着这段路径）。整仓扫不行 —— 别处卡片的老注释（client/index.js:191 引 0.5.0 的契约文档）
   本来就该留着，那条不在扩图卡区域内。 */
const docInStringLines = outpaintRegion.split("\n").filter((line) => /["'`][^"'`]*docs\//.test(line));
eq(docInStringLines.length, 0, "F-06) 扩图卡里没有任何字符串带仓库文档路径（GUI 里点不开一个 .md 的章节号）；出处只留在注释里");
ok(!/见 docs\//.test(outpaintRegion), "F-06) 扩图卡区域内连「见 docs/」这个说法都不出现（连注释都不这么写，免得下一个人以为该指路给用户）");
ok(!/—— 见 docs\/0\.9\.1-outpaint-recon\.md/.test(source), "F-06) 单边外扩那句提示不再以文档章节号收尾");
ok(source.includes("把另一侧也给一点"), "F-06) 换成用户照着能做的说法（另一侧也给一点 / 改用四边都有外扩的设法）");
ok(/docs\/0\.9\.1-outpaint-recon\.md/.test(source), "F-06) 仓库出处没丢，只是退回注释里（后来的改动人仍要找得到根因文档）");

/* t15 复核 R1–R4（t5 一并收）：输入即时夹紧 / blockedReason 覆盖 workflow / 手柄与档位有 title */
ok(source.includes('numberInput(draft.width ?? "", (value) => patchSide("width", value), "res-w"') && source.includes('numberInput(draft.height ?? "", (value) => patchSide("height", value), "res-h"'), "R1 目标分辨率输入即时夹 64–4096（不显示 99999 那种假数）· 0.9.1 需求②-六：走 patchSide ⇒ 同一个入口按「像素吸附」阈值吸格（snap=0 不吸，夹取由 outpaintInputSideOf 内部的 outpaintResIntOf 保证），并且改这里就把生效档切到目标分辨率行 · 0.9.2 ⑨：draft 为 null 时显示空串（框里不再常驻 1024），留空就是「由其它档联动」");
	ok(source.includes('const side = String(value ?? "").trim() === "" ? null : outpaintInputSideOf(value, current.snap)'), "0.9.2 ⑨：清空目标宽高把 draft 放回 null（联动占位重新接管），输入过的值仍走 outpaintInputSideOf 同一入口");
ok(source.includes('mode: OUTPAINT_FORM_ROW_MODE.resolution') && source.includes("outpaintInputSideOf(value, current.snap)"), "patchSide = 切生效档 + 夹取/吸附，一处入口（0.9.1 ②-六/②-二）");

/* ---------- 1a4) 0.9.1 需求②-六/七/八/九 + 需求③：2x4 控件表与内联画廊的静态钉 ---------- */
/* ① 取消切档：四行标签由 rowLabel 生成，顺序不变；可点 radio 已删（上面 aria-pressed / modeRadio 归零组钉过形式）。 */
const rowLabelOrder = ['rowLabel("pixels")', 'rowLabel("ratio")', 'rowLabel("targetRatio")', 'rowLabel("resolution")'].map((anchor) => source.indexOf(anchor));
ok(rowLabelOrder.every((value, index) => value >= 0 && (index === 0 || value > rowLabelOrder[index - 1])), "0.9.1 ②-六) 四行标签都来自 rowLabel，渲染顺序仍是 像素→比例→目标比例→分辨率");
/* ② 四行同时可用 + 占位联动：行 → UI 档的映射只有一处；四行各自的写入都从那张表取档，
   不各自散落字面量（散落四处就会和 wire 映射漂移）。wire 那一层仍只有 OUTPAINT_FORM_WIRE_MODE 一份。 */
ok(/const OUTPAINT_FORM_ROW_MODE = \{ pads: "pixels", ratios: "pixels", ratio: "targetRatio", resolution: "resolution" \};/.test(source), "0.9.3 ④：行 → UI 档的映射仍只有一处定义；0.9.2 的 ratios:\"ratio\" 已并成 ratios:\"pixels\"（固定比例不再是一档，两行写同一族 pads —— 旧钉 { pads:\"pixels\", ratios:\"ratio\", … } 按裁定 8 改写）");
/* t17 F-06：这一枚以前写成 source.includes(`mode: OUTPAINT_FORM_ROW_MODE.${row}`)。
   而 "ratio" 的匹配串恰好是 "ratios" 那一行的【前缀】⇒ patchMp（百万像素滑条）那处切档写入
   其实从没被钉住：摘掉它的 mode 字面量，三套测试当场全绿（t16 探针实测）。
   现在改成带右边界 (?![a-z]) 的计数，四行各要求【恰好一处】：少一处 = 有人摘了切档写入，
   多一处 = 档名散落回字面量、和那张表漂移。作用域也从全文件收成扩图卡区域。 */
const rowModeWriteCount = {};
for (const row of ["pads", "ratios", "ratio", "resolution"]) rowModeWriteCount[row] = (outpaintRegion.match(new RegExp(`mode: OUTPAINT_FORM_ROW_MODE\\.${row}(?![a-z])`, "g")) || []).length;
for (const row of ["pads", "ratios", "ratio", "resolution"]) eq(rowModeWriteCount[row], 1, `0.9.1 ②-六 / t17 F-06) 「${row}」行的切档写入恰好一处，且不被相邻行前缀顶包（旧写法下 ratio 能被 ratios 顶掉）`);
eq(rowModeWriteCount.ratio, (outpaintRegion.replace(/mode: OUTPAINT_FORM_ROW_MODE\.ratios/g, "").match(/mode: OUTPAINT_FORM_ROW_MODE\.ratio(?![a-z])/g) || []).length, "t17 F-06) 独立性证明：把 ratios 那一行整行抹掉之后，ratio 那一处仍然数得出来（不是靠两条计数互相蒙过去）");
/* 这两枚负钉读的是【这份测试自己】的文本。t17 的变异对照实测到：拿 client 那份文本做对照的负钉
   挡不住测试自己退步 —— 把前缀写法放回这份文件，用 source 对照的那枚照样全绿（等于空转）。
   所以「写法本身」要由这份文件自己钉住。 */
const selfSource = fs.readFileSync(__filename, "utf8");
ok(selfSource.includes("(?![a-z])"), "t17 F-06) 带右边界的写法还在这份测试里（摘掉右边界 ⇒ ratio 又能被 ratios 顶包，这一条先红）");
ok(!selfSource.includes("ok(source.includes(" + String.fromCharCode(96) + "mode: OUTPAINT_FORM_ROW_MODE."), "t17 F-06) 前缀写法不许回到这份测试里（它一回来，patchMp 的护栏就又空转了 —— 本条就是挡这次退步的）");
/* t17 F-07：dev-hint 那句里以前印着内部任务号（「t16 起」）。用户在 GUI 里查不到 t16 是什么，
   只会当成内部黑话；别处（三态注释、画板整除数、拖拽说明）写的都是「0.9.1 起」。
   所以这里钉的是：扩图卡区域内【字符串字面量】里不许出现「t<数字> 起」这种工单编号，注释里怎么写随人。 */
const taskIdInStringLines = outpaintRegion.split("\n").filter((line) => /["'`][^"'`]*\bt\d{1,2}\s*起/.test(line));
eq(taskIdInStringLines.length, 0, "t17 F-07) 用户可见文案里不印内部任务号（GUI 里点不开一个工单；要写就写版本号）");
ok(/吸附阈值 0 = 不吸；「固定像素\/固定比例」的画布 = 缩放后原图 \+ 四边/.test(outpaintRegion), "0.9.5 #5 / t17 F-07) 那句读起来是现势事实：既没有工单号，也没有「0.9.1 起」这种陈旧版本标记（0.9.5 #5 删掉标记，其余一字未动）");
eq(/吸附阈值 0 = 不吸；0\.9\.1 起/.test(outpaintRegion), false, "0.9.5 #5) 那句里「0.9.1 起」已删（把旧口径放回 ⇒ 这条与 card-render 那两枚一起红）");
/* t17 F-06 的静态面：MP 滑条那句「拖它就把生效档切到本行」只活在 patchMp 的字面量上，
   字面量没钉 ⇒ 这句提示就是空头支票。这里钉文案，card-render §8c 钉行为（改档 + body 发这一档）。 */
ok(source.includes('slider(draft.mp, OUTPAINT_FORM_MP_MIN, OUTPAINT_FORM_MP_MAX, 0.1, patchMp, "mp-slider", "百万像素"') && source.includes("拖它就把生效档切到本行"), "t17 F-06) MP 滑条走的是 patchMp，且那句「拖它就把生效档切到本行」的提示语在（行为由 card-render §8c 现算）");
ok(source.includes("const equivalent = outpaintEquivalentOf(preview, draft)"), "0.9.1 ②-二) 联动占位的唯一来源仍是 outpaintEquivalentOf(preview, draft)，而 preview 只此一份（outpaintPreviewOf 一处）");
eq((source.match(/outpaintEquivalentOf\(/g) || []).length, 1, "0.9.1 ②-二) 全文件只在卡片取数那一处调用 outpaintEquivalentOf(（渲染里每行各算一份等效值的写法没回来）");
eq((source.match(/= outpaintPreviewOf\(/g) || []).length, 1, "0.9.1 ②-二) 扩图几何仍只由 outpaintPreviewOf 一份决定（占位联动靠它，不另算一套）");
/* ③ 按钮三态：判定唯一入口 + 开局那格不算激活 + 两态差异只在填充不在描边。 */
ok(/const outpaintButtonStateOf = \(engaged, selected\) => \(engaged === true && selected === true \? "active" : "idle"\);/.test(source), "0.9.1 ②-七) 三态唯一判定：没被用户动过 ⇒ idle；动过且被选中 ⇒ active");
ok(source.includes('outpaintButtonStateOf(engagedOf("mode")') && source.includes('outpaintButtonStateOf(engagedOf("ratio", index)'), "0.9.1 ②-七) 行标签与比例徽标共用同一个判定入口（engagedOf 把开局那一格排除在激活之外）");
ok(source.includes("if (initialRef.current === null)"), "0.9.1 ②-七) 开卡那一刻的档位/比例记在 initialRef ⇒ 「初始态 === 非激活态」有依据，不是靠运气");
ok(source.includes("const touchedRef = useRef({ mode: false, ratio: false });"), "0.9.1 ②-七) 只记两族是否被用户动过（mode / ratio），不记别的");
const radioPair = source.slice(source.indexOf("const OUTPAINT_FORM_RADIO_STYLE = {"), source.indexOf("const OUTPAINT_FORM_CELL_STYLE = {"));
ok(radioPair.includes('border: "1px solid transparent"') && radioPair.includes("...OUTPAINT_FORM_RADIO_STYLE"), "0.9.1 ②-七) 行标签两态共用同一份透明描边（激活态靠展开继承，不另写描边）");
eq((radioPair.match(/borderColor/g) || []).length, 0, "0.9.1 ②-七) 这一对里不再有任何 borderColor（0.9.0 开局那格的黑描边就是它）");
eq((radioPair.match(/background:/g) || []).length, 2, "0.9.1 ②-七) 两态差异只在填充：非激活 transparent / 激活实心（全黑），别的属性一致");
const buttonPair = source.slice(source.indexOf("const OUTPAINT_FORM_BUTTON_STYLE = {"), source.indexOf("const OUTPAINT_FORM_SLIDER_STYLE = {"));
eq((buttonPair.match(/borderColor/g) || []).length, 0, "0.9.1 ②-七) 比例徽标这一对同样没有 borderColor 差异（描边两态一致）");
ok(buttonPair.includes('background: "transparent"') && buttonPair.includes('background: "var(--dsw-alias-brand-primary)"') && buttonPair.includes("...OUTPAINT_FORM_BUTTON_STYLE"), "0.9.1 ②-七) 徽标激活态 = 实心填充（继承同一份描边），非激活/初始 = 透明填充");
/* ④ 抽数行：单独一行 + 行不折行 + label 不折行 + 滑条定宽。 */
ok(source.includes('"data-outpaint-count-row": "true"'), "0.9.1 ②-八) 抽数自己一行（带抓手）");
ok(/const OUTPAINT_FORM_COUNT_ROW_STYLE = \{[^}]*flexWrap: "nowrap"/.test(source), "0.9.1 ②-八) 这一行 flexWrap:nowrap ⇒ 窄窗口里 label 与滑条不会再被拆到两行");
ok(/const OUTPAINT_FORM_COUNT_LABEL_STYLE = \{[^}]*whiteSpace: "nowrap"/.test(source), "0.9.1 ②-八) 抽数 label 自身不换行");
ok(/const OUTPAINT_FORM_COUNT_SLIDER_STYLE = \{[^}]*flex: "0 0 76px"/.test(source), "0.9.1 ②-八) 抽数滑条定宽 76px（只有 1–4 四档，弹性宽正是把 label 顶走的元凶）");
ok(source.includes('slider(draft.count, OUTPAINT_FORM_COUNT_MIN, OUTPAINT_FORM_COUNT_MAX, 1, (value) => patch({ count: Math.round(value) }), "count-slider", "抽数", { style: OUTPAINT_FORM_COUNT_SLIDER_STYLE'), "0.9.1 ②-八) 挂上去的就是那份定宽样式，范围/步进/写回口径没变（1–4，整数）");
ok(source.includes('"data-outpaint-count-readout": "true"'), "0.9.1 ②-八) 同一行有可读的张数读数");
ok(source.indexOf('"scale-slider"') < source.indexOf('"data-outpaint-count-row"'), "0.9.1 ②-八) 原来那条会折行的 原图大小/像素吸附 行在前，抽数行在其后（不是把三组重新挤回一行）");
/* ⑤ 四边标识：两行都由 EDGE_KEYS.map 生成「标识 + 输入框」四对，顺序 = wire padsPx 顺序。 */
ok(/const OUTPAINT_FORM_EDGE_KEYS = \["left", "right", "top", "bottom"\];/.test(source), "0.9.1 ②-九) 四边顺序 = 线上 padsPx 顺序（左/右/上/下），且只有一处定义");
eq((source.match(/const OUTPAINT_FORM_EDGE_KEYS = /g) || []).length, 1, "0.9.1 ②-九) 没有第二份四边顺序表（免得与 wire 漂移）");
ok(source.includes('OUTPAINT_FORM_EDGE_LABELS = { left: "左", right: "右", top: "上", bottom: "下" }'), "0.9.1 ②-九) 四边中文标识按同一顺序（与画板节点 49.左/右/上/下 对齐）");
ok(source.includes('"data-outpaint-edge": edge') && source.includes('"aria-hidden": "true"'), "0.9.1 ②-九) 边标识有抓手、且对读屏隐藏（方向由输入框自己的 aria-label 念一次，不重复）");
for (const edge of ["left", "right", "top", "bottom"]) {
	ok(source.includes(`"${edge}"`), `0.9.1 ②-九) EDGE 表里有 ${edge}（四边都在，不是缺一条）`);
}
ok(source.includes("`px-${edge}`") && source.includes("`rt-${edge}`"), "0.9.1 ②-九) 两行各自的输入 key 由边名拼出（px-left…px-bottom / rt-left…rt-bottom）：四格都在，且顺序跟着 EDGE_KEYS，不是手写四遍");
const padControlsStart = source.indexOf("const padControls = ");
const controlsSpanEnd = padControlsStart > 0 ? source.indexOf("const rows = [", padControlsStart) : -1;
const controlsSpan = padControlsStart > 0 && controlsSpanEnd > padControlsStart ? source.slice(padControlsStart, controlsSpanEnd) : "";
ok(controlsSpan.length > 100, "0.9.1 ②-九) 切出四边控件段（padControls / ratioPadControls → 本卡 rows 之前）");
eq((controlsSpan.match(/edgeTag\(edge\)/g) || []).length, 2, "0.9.1 ②-九) 两行各由 EDGE_KEYS.map 生成四对「标识+输入」（不是手写八遍，顺序才不会与 wire 漂开）");
eq((controlsSpan.match(/numberInput\(/g) || []).length, 2, "0.9.1 ②-九) 每行各一次 numberInput 映射 ⇒ 一共 8 个数字输入框");
eq((controlsSpan.match(/OUTPAINT_FORM_EDGE_KEYS\.map/g) || []).length, 2, "0.9.1 ②-九) 两处映射都跟着那份 EDGE_KEYS 顺序走（wire 顺序 = 界面顺序 = 读数顺序）");
/* ⑥⑦ 预览表下方内联画廊：数据只来自这次回执；取字节与放大都复用既有机制。 */
const galleryRegion = outpaintRegion;
ok(galleryRegion.includes('"data-outpaint-gallery": "true"'), "0.9.1 ③) 预览表下方有内联画廊的抓手（整段在扩图卡区域内，渲染测试能切到）");
ok(source.includes("setGallery(outpaintGalleryStateOf(data));"), "0.9.1 ③) 提交成功那一刻就把回执喂给画廊 state ⇒ 本次产物实时进入，不等会话流、不重开卡");
ok(source.includes("setGallery({ ...outpaintGalleryStateOf(data), error:"), "0.9.1 ③) HTTP 失败态也喂给画廊（失败态在画廊位置说人话，而不是留个空区）");
ok(source.includes("setGallery({ files: [], debugFiles: [], error:"), "0.9.1 ③) 网络异常同样进画廊失败态（三条出口都有态）");
ok(source.includes("assetRawSrcOf(file)"), "0.9.1 ③/⑦ + 0.9.3 ⑤/⑦：缩略图的 src 走既有 assetRawSrcOf（既有资产/签名 URL 机制，零新路由零新依赖）—— 0.9.3 一轮里的槽位带多张文件，循环变量从 path 改叫 file，机制本身没动");
ok(source.includes("assetLightbox(galleryOpen"), "0.9.1 ③) 点开走既有 assetLightbox（不是卡片里另起一份灯箱）");
for (const attr of ['"data-outpaint-gallery-head"', '"data-outpaint-gallery-item"', '"data-outpaint-gallery-thumb"', '"data-outpaint-gallery-step"', '"data-outpaint-gallery-error"', '"data-outpaint-gallery-empty"', '"data-outpaint-gallery-missing"']) {
	ok(galleryRegion.includes(attr), `0.9.1 ③) 画廊各状态的抓手都在渲染里：${attr}`);
}
eq((galleryRegion.match(/EventSource\(|new WebSocket|\/comfyui\/assets\?/g) || []).length, 0, "0.9.1 ③) 画廊不自建推送、不轮询、不查会话资产台账（recon §7.1：台账会把同会话历史产物混进来）");
eq((galleryRegion.match(/OUTPAINT_FORM_BOARD_ROUTE/g) || []).length, 2, "0.9.1 ③) 画廊没有第二次取数：扩图区域内 BOARD_ROUTE 只有声明 + 那一次 GET 两处（产物不靠再拉一次台账）");
ok(source.includes("const [gallery, setGallery] = useState(null);"), "0.9.1 ③) 画廊自成一份 state（不塞进 submitted ⇒ 提交那一刻实时上图）");
ok(source.includes('const [galleryOpen, setGalleryOpen] = useState(null);') && source.includes("onClick: () => setGalleryOpen({ path: file, name: outpaintGalleryNameOf(file), kind: \"image\" })"), "0.9.1 ③) + 0.9.3 ⑤/⑦：点开一格只切一个 galleryOpen（点开语义与灯箱解耦）—— 0.9.3 里一格是一抽的多张文件，所以传的是 file + outpaintGalleryNameOf(file)，仍只有一处 setter");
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
ok(source.includes("点一下生效档就是目标比例"), "R4 → 0.9.1 需求②-六：比例按钮任何时候可点，title 说清点它就把生效档切到目标比例（0.9.0 那句「先点亮…才能选」已作废）");
ok(source.includes("提交发 ratio + mp"), "比例按钮 title 仍说清线上发什么字段（R4 不丢）");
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
/* 0.9.3 t17 P7（真机①「拖出边界时旁边出现一块半透明黑影」）改钉，旧→新：
   旧：第二枚参数是 vg.sourceInStage（原图块挂在 stage 里，用 stage 坐标）。
   新：换成 vg.ghost（原图块搬到 frame 层，与 ghost/crop 斜纹同一坐标系 —— 黑影的根因就是斜纹用 frame 坐标、
   原图块用 stage 坐标，两套数字叠出双重偏移）。语义没变：outpaintSourceImgPropsOf 只读 box 的 width/height，
   ghost 与 sourceInStage 的宽高一字相同（fixture 下方 :1277-1286 那组纯函数钉仍在钉这件事）。 */
ok(/outpaintSourceImgPropsOf\(\s*board\.sourceUrl,\s*vg \? vg\.ghost : null,/.test(source), "t41-2) 卡片经纯函数决定要不要 <img>（不在渲染里手搓判断；t51 起第三枚参数是 onError/onLoad 接线，判断仍在纯函数里 —— 语义随签名更新，不是放宽。0.9.1 需求②-二：第二枚参数从 geom.source 换成 vg.sourceInStage；t17 P7 再换成 vg.ghost —— 同一份几何换到 frame 坐标系，仍是纯函数算出来的框，渲染里没有手搓尺寸）");
ok(source.includes('"data-outpaint-source-img": "true"') && source.includes('alt: "原图"') && source.includes('objectFit: "fill"') && source.includes('pointerEvents: "none"'), "t41-2) <img> 的钉：data-* 标记 + alt + 铺满 + 不吃指针（拖拽手势还在外层框上）");
ok(source.includes('sourceImg') && source.includes('h("img", { key: "source-img", ...sourceImg })'), "t41-2) 渲染里真的挂 h(\"img\", …)");
ok(/:\s*h\("span",\s*\{\s*style:\s*\{\s*fontSize:\s*"11px",\s*opacity:\s*0\.8\s*\}\s*\},\s*"原图"\)/.test(source), "t41-2) 没有 url 时仍留「原图」占位标注（不会白屏/破图）");
/* t47：0.7.3 那轮「关掉可拖属性」换来的就是「图片变文件名芯片」，三套全文件钉（verify-thumb-display.mjs:158 /
   verify-asset-drag-resize.mjs:772+868 / verify-inline-gallery.mjs:620）按「冒号后带空格」那种写法钉 0 命中。
   ⚠ 1.0.0 t24 需求2 把这枚「全文件 0 命中」的口径【反转了一半】，而且是用户明确要求的：合同验收原话是
   「托盘卡片与灯箱媒体 draggable 关闭」。现势是「谁要能拖谁就不写、托盘那一族写死关掉」——
   卡片预览 / 时长探针 / 灯箱三枚媒体 / 卡片外层共 7 枚 `draggable: false`（见 client/index.js:8704 起、
   :8833-8836、:9312 那三处注释，每处都留了历史口径一句）。剩下那三套不再钉全文件，而是钉它们真正要守的
   那一族（内联画廊/回合尾画廊仍可拖 ⇒ 那边出现 `draggable: false` 才算红）。本套守的是【扩图卡】那一族：
   下面 :440 钉的就是「扩图原图 props 里连 draggable 这个键都不出现」，它一行没改。
   本仓 :1889 / :6808 / :8343 三处教训注释里写的是【不带空格】的同名说法 —— 那是文字不是属性，那三套也没钉它，
   所以这里只跟三套同口径钉带空格那一枚；把不带空格也钉成 0 会把三条注释一起判红，那是错的口径。 */
const ihAnchor = "const outpaintSourceImgPropsOf = (sourceUrl, box, handlers) => {";
const ihNextAnchor = "const outpaintBlockedReasonOf = (input) => {";
const ihStart = source.indexOf(ihAnchor);
const ihEnd = source.indexOf(ihNextAnchor);
const sourceImgHelperSpan = ihStart > 0 && ihEnd > ihStart ? source.slice(ihStart, ihEnd) : "";
ok(ihStart > 0 && ihEnd > ihStart, "t47 切片锚点齐（outpaintSourceImgPropsOf → outpaintBlockedReasonOf）");
ok((source.match(/draggable: false/g) || []).length >= 7, "t24 需求2 现势钉：全文件至少 7 枚带空格的可拖关断字面量（托盘那一族按用户要求关掉原生可拖；断口方向从「不许出现」改成「必须出现够这些」，因为 0.7.3 的动机——用户当时要原生拖拽——已被本轮要求反转）");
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
eq((source.match(/const OUTPAINT_FORM_SRC_BROKEN_NOTE = /g) || []).length, 1, "t51 那句真话只有一份【定义】（文案不散写成两处字符串）");
eq((source.match(/OUTPAINT_FORM_SRC_BROKEN_NOTE/g) || []).length, 3, "t51 + 0.9.2 ④：定义一份 + 两处渲染（状态行那句，以及原图块占位上的 hover title —— 用户盯着那块深灰看的时候，鼠标正好落在这里）；仍是同一个常量，没有第二份文案");
ok(source.includes('board.status === "error" || srcBroken'), "t51-3) 重试放行条件放宽：board 错 或 原图读不进来");
ok(boardEffectSpan.includes("setSrcBrokenMap({})"), "t51-3) 复位路径①：每次重新取数（deps 带 boardTick）先清账 ⇒ 新 board / 新签的 URL 必然从头计");
ok(source.includes("sourceImg && !srcBroken"), "t51-1) 读取点在渲染处：坏图那格回落「原图」占位，界面不留裸破图图标");
ok(source.includes('"data-outpaint-src-broken": "true"'), "t51-2) 说明行带 data-* 标记（可定位、可样式化），不是散在渲染里的裸串");
/* 0.9.3 t17 P7 改钉（同上一条）：第二枚参数 vg.sourceInStage ⇒ vg.ghost，宽高一字相同。 */
ok(source.includes("const outpaintSourceImgPropsOf = (sourceUrl, box, handlers) => {") && /outpaintSourceImgPropsOf\(board\.sourceUrl, vg \? vg\.ghost : null,\s*\{/.test(source), "t51-1) props 仍由纯函数一次性交出，onError/onLoad 由卡片接线注入（纯函数不碰 state，fixture 才能现势求值；t17 P7 后第二枚参数是 vg.ghost）");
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
/* 0.9.2 ②：fold 里那道 preview 闸门必须用同一份词表（outpaintPreviewFlagOf），不能另写一套。
   词表段单独求值出来，再作为参数注入 fold 段 —— 两段都来自真身，测试里没有第二份 true 词表。 */
const FLAGWORDS_START = "const OUTPAINT_FORM_FLAG_TRUE_WORDS";
const FLAGWORDS_END = "const outpaintBoardErrorTextOf";
const flagWordsAt = source.indexOf(FLAGWORDS_START);
const flagWordsEnd = source.indexOf(FLAGWORDS_END);
const flagWordsSpan = flagWordsAt > 0 && flagWordsEnd > flagWordsAt ? source.slice(flagWordsAt, flagWordsEnd) : "";
ok(flagWordsSpan !== "" && flagWordsSpan.includes("const outpaintPreviewFlagOf"), "能切出真 outpaintPreviewFlagOf（0.9.2 ② 的闸门不复制词表）");
let flagApi = null;
if (flagWordsSpan !== "") {
	// eslint-disable-next-line no-new-func
	flagApi = new Function(`${flagWordsSpan}\nreturn { outpaintPreviewFlagOf, OUTPAINT_FORM_FLAG_TRUE_WORDS };`)();
}
ok(flagApi && typeof flagApi.outpaintPreviewFlagOf === "function", "outpaintPreviewFlagOf 求值成功");
ok(foldSpan !== "" && foldSpan.includes("outpaintPreviewFlagOf("), "0.9.2 ②：fold 段真的调用 outpaintPreviewFlagOf（闸门与词表同源，改词表本测试立刻跟着变）");
let foldApi = null;
if (foldSpan !== "") {
	// eslint-disable-next-line no-new-func
	foldApi = new Function("OUTPAINT_FORM_TOOL_NAME", "outpaintPreviewFlagOf", `${foldSpan}\nreturn { outpaintFormInit, outpaintFormFold, outpaintFormNodeValue, outpaintResultFailedOf, outpaintResultCallIdOf, outpaintPayloadFailedText, outpaintFormPreviewCallOf };`)(
		"comfy_outpaint",
		flagApi ? flagApi.outpaintPreviewFlagOf : () => { throw new Error("词表段没切出来"); },
	);
}
ok(foldApi !== null && typeof foldApi.outpaintFormFold === "function" && typeof foldApi.outpaintFormNodeValue === "function", "fold / nodeValue 段跑得起来（改 client 那段本测试立刻跟着变）");
if (foldApi !== null) {
	const foldAll = (events) => events.reduce((state, event) => foldApi.outpaintFormFold(state, event), foldApi.outpaintFormInit());
	const dataCalls = (state) => {
		const value = foldApi.outpaintFormNodeValue(state);
		return value === null ? null : value.calls;
	};
	// 成功：tool/call + 成功 result ⇒ 表照旧出，参数与锚点都不动。
	// 0.9.2 ②：这张可编辑表只服务 preview 调用，所以样例参数现在一律带 preview:true（闸门在 fold 那一层）。
	const okState = foldAll([
		evCall(3, "c1", { prompt: "扩一点", mode: "pixels", preview: true }),
		evResult({ callId: "c1", message: { source: { callId: "c1" }, content: [{ type: "text", text: '{"ok":true,"files":["a.png"]}' }] } }),
	]);
	eq(dataCalls(okState)?.length, 1, "验收 3：成功的调用仍然出表");
	eq(dataCalls(okState)?.[0]?.argsRaw, '{"prompt":"扩一点","mode":"pixels","preview":true}', "验收 3：成功那张表的模型参数没丢");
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
		eq(dataCalls(foldAll([evCall(3, "c1", { prompt: "x", preview: true }), resultEvent])), null, `验收 2：${label} → 不发扩图表（nodeValue 给 null，已交过的走 visibility:"hidden"，不留空容器）`);
	}
	// 反向不许误判：成功载荷（ok:true、error 空串）必须照常出表。
	eq(dataCalls(foldAll([evCall(3, "c1", { prompt: "x", preview: true }), evResult({ callId: "c1", ok: true, message: { source: { callId: "c1" }, content: [{ type: "text", text: '{"ok":true,"error":"","runId":"r1"}' }] } })]))?.length, 1, "成功载荷（ok:true / error 空串）不被误判成失败");
	// callId 是权威键：对不上就不动别人的卡。
	eq(dataCalls(foldAll([evCall(3, "c1", { prompt: "x", preview: true }), evResult({ callId: "zz", error: "别的工具炸了" })]))?.length, 1, "callId 对不上的失败不撤这张表（不误伤同回合其它调用）");
	// 同回合两条调用，一条炸：另一条照出，顺序 / 去重 / 锚点都不变。
	const mixed = foldAll([evCall(3, "c1", { prompt: "第一条", preview: true }), evCall(5, "c2", { prompt: "第二条", preview: true }), evResult({ callId: "c1", error: "第一条炸了" })]);
	eq(dataCalls(mixed)?.map((call) => call.callId), ["c2"], "验收 2：一条失败只撤那一条，同回合成功的还在且顺序不变");
	eq(dataCalls(mixed)?.[0]?.argsRaw, '{"prompt":"第二条","preview":true}', "幸存那张表的参数原样可读");
	eq(foldApi.outpaintFormNodeValue(mixed)?.anchorSeq, 3, "锚点取第一条 call 的 seq（哪怕那条已失败，位置仍稳定）");
	eq(dataCalls(foldAll([evCall(3, "c1", { prompt: "x", preview: true }), evCall(4, "c1", { prompt: "x", preview: true })]))?.length, 1, "重复 tool/call 的去重口径不变（t31 没动它）");
	// 旧形状拿不到 callId：退回「同名且还没交 callId」那一条（画廊先例同款兜底）。
	eq(dataCalls(foldAll([evCall(3, undefined, { prompt: "x", preview: true }), evResult({ message: { isError: true, content: [{ type: "text", text: "失败" }] } })])), null, "拿不到 callId 时退回「同名且未交 callId」的兜底");
	// result 先到（历史窗口从回合中间切）：不许造幽灵卡片。
	const orphan = foldAll([evResult({ callId: "c1", error: "先到但没人等它" })]);
	eq(foldApi.outpaintFormNodeValue(orphan), null, "result 先到也不造幽灵卡片");
	eq(orphan.calls.length, 0, "失败 result 只打标记，不新增条目");
	// 折叠必须不可变：返回新对象，否则宿主那条 mutation 快路径可能不刷新 UI。
	const prevState = foldAll([evCall(3, "c1", { prompt: "x", preview: true })]);
	const afterFail = foldApi.outpaintFormFold(prevState, evResult({ callId: "c1", error: "炸了" }));
	ok(afterFail !== prevState, "打失败标记走的是新对象（不走 mutation 快路径 ⇒ 界面会刷新）");
	eq(prevState.calls[0].failed, undefined, "旧 state 对象没被原地改（不可变折叠）");
	eq(afterFail.calls[0].failed, true, "新对象上带了 failed 标记");
	ok(foldSpan.includes('event.type === "tool/result"'), "失败事件真的进了 fold 的 tool/result 分支（不是只在注册 map 里订阅）");
	ok(foldSpan.includes("if (!next.calls.some(hit)) return next;"), "已有条目才打标记（不新增、不重排）");

	/* ---------- 1c) 0.9.2 ②：这张可编辑表只服务 preview 调用 ----------
	   真机十条第 ② 条：跑图（不带 preview / preview:false）也在聊天里渲出一整张可编辑扩图表。
	   闸门落在 fold 这一层（唯一入口）：解析不为 true 的调用根本不进 calls ⇒ nodeValue 给 null，
	   宿主那条 call 退回通用 tool/call + tool/result 视图（只有只读回执与产物，没有表、没有提交按钮）。
	   词表与工具端 outpaintFlag 同源（上面注入的就是真身），所以这里不再手写第二套 true 判定。 */
	const okPayload = evResult({ callId: "c1", ok: true, message: { source: { callId: "c1" }, content: [{ type: "text", text: '{"ok":true,"files":["a.png"]}' }] } });
	const previewShapes = [
		["不带 preview（0.9.1 的默认＝跑图）", { prompt: "跑一张", mode: "pixels" }, false],
		["preview:false", { prompt: "跑一张", preview: false }, false],
		['preview:"false"', { prompt: "跑一张", preview: "false" }, false],
		["preview:null", { prompt: "跑一张", preview: null }, false],
		["preview 空串", { prompt: "跑一张", preview: "" }, false],
		["preview 乱词（0 也不算）", { prompt: "跑一张", preview: "0" }, false],
		["preview 乱词（maybe）", { prompt: "跑一张", preview: "maybe" }, false],
		["preview:true", { prompt: "扩一点", preview: true }, true],
		['preview:"True"（大小写不敏感）', { prompt: "扩一点", preview: "True" }, true],
		['preview:"1"', { prompt: "扩一点", preview: "1" }, true],
		['preview:"yes"', { prompt: "扩一点", preview: "yes" }, true],
		['preview:"on"', { prompt: "扩一点", preview: "on" }, true],
	];
	for (const [label, args, accepted] of previewShapes) {
		const state = foldAll([evCall(3, "c1", args), okPayload]);
		eq(dataCalls(state)?.length ?? 0, accepted ? 1 : 0, `0.9.2 ②：${label} ⇒ ${accepted ? "进扩图预览表" : "不进表（交回宿主通用结果视图）"}`);
	}
	// 客户端词表这一半：outpaintFlag 的 false 语义在客户端要逐一对齐（队长契约点名 undefined/null/false）。
	for (const value of [undefined, null, false]) {
		eq(flagApi.outpaintPreviewFlagOf(value), false, `0.9.2 ②：outpaintPreviewFlagOf(${String(value)}) 必须是 false（与服务端 outpaintFlag 同一口径）`);
	}
	eq(flagApi.outpaintPreviewFlagOf(true), true, "0.9.2 ②：真旗标就是 true");
	// 参数还没流完（arguments 是半截 JSON）时不许漏：JSON.parse 炸了走正则兜底，也只认那五个词。
	eq(foldApi.outpaintFormPreviewCallOf('{"prompt":"x","preview":true'), true, "0.9.2 ②：半截 JSON 里已经写明 preview:true ⇒ 认（流式参数不能整张表消失）");
	eq(foldApi.outpaintFormPreviewCallOf('{"prompt":"x","preview":fal'), false, "0.9.2 ②：半截 JSON 里 preview 不是那五个词 ⇒ 不认");
	eq(foldApi.outpaintFormPreviewCallOf(""), false, "0.9.2 ②：空参数不进表");
	eq(foldApi.outpaintFormPreviewCallOf(undefined), false, "0.9.2 ②：没有 arguments 不进表");
	eq(foldApi.outpaintFormPreviewCallOf('{"preview":"nope"}'), false, "0.9.2 ②：完整 JSON 走解析口径（乱词不算 true）");
	// 一条跑图调用（无 preview）配成功回执：整段 fold 完全不记它，锚点也不许被它占掉。
	const runOnly = foldAll([evCall(3, "c1", { prompt: "跑一张", mode: "pixels" }), okPayload]);
	eq(foldApi.outpaintFormNodeValue(runOnly), null, "0.9.2 ②：纯跑图调用连 Context 节点都不生成（聊天里不再多出一张表）");
	eq(runOnly.calls.length, 0, "0.9.2 ②：纯跑图调用连条目都没进（不是进来了再隐藏）");
	eq(runOnly.anchorSeq, null, "0.9.2 ②：跑图调用不许占用锚点（否则同回合的 preview 表会错位）");
	// 同回合先跑图后预览：只有 preview 那一条进表，锚点取它自己的 seq。
	const mixed2 = foldAll([evCall(3, "r1", { prompt: "跑一张" }), evCall(5, "p1", { prompt: "扩一点", preview: true })]);
	eq(dataCalls(mixed2)?.map((call) => call.callId), ["p1"], "0.9.2 ②：同回合的跑图与预览并存时，只有 preview 那条进表");
	eq(foldApi.outpaintFormNodeValue(mixed2)?.anchorSeq, 5, "0.9.2 ②：锚点落在 preview 那条的 seq 上");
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
		/* 0.9.9 需求①：向内裁的上限改成**每轴合计**（内核 axisCropBudget / PAD_AXES）—— 这两个镜像件
		   必须同样能被夹具现势求值，否则「卡片预览的数 == 提交的数」这条对拍就只剩半边。 */
		"outpaintCropBudgetOf", "outpaintPadAxesOf",
		"OUTPAINT_FORM_CROP_TOL",
		// t5 交互层的纯函数：落点吸附、预览矩形换算、三种拖动的换算。
		"outpaintSnapStepOf", "outpaintFitOf", "outpaintFrameGeomOf", "outpaintBodyDragOf", "outpaintScaleDragOf", "outpaintFrameDragOf",
		"OUTPAINT_FORM_PREVIEW_MAX", "OUTPAINT_FORM_HIT_PX", "OUTPAINT_FORM_GHOST_OPACITY", "OUTPAINT_FORM_FRAME_EDGES",
		/* 0.9.1 需求②-二/三/六/①：画布视角（zoom/pan/复位）+ 手动输入吸附 + 真原图 ghost + 开发模式的纯换算。
		   这一段仍然必须无 DOM：视角怎么变都不许碰扩图几何，所以这些换算能在离线夹具里现势求值。 */
		"OUTPAINT_FORM_ZOOM_MIN", "OUTPAINT_FORM_ZOOM_MAX", "OUTPAINT_FORM_ZOOM_STEP", "OUTPAINT_FORM_VIEWPORT_H",
		"OUTPAINT_FORM_GRID_PX", "OUTPAINT_FORM_CANVAS_BG", "OUTPAINT_FORM_VIEW_RESET",
		"outpaintZoomStepOf", "outpaintViewGeomOf", "outpaintPanClampOf", "outpaintGridBackgroundOf",
		"outpaintInputPadOf", "outpaintInputSideOf", "outpaintDirectionOf", "outpaintDirectionCountOf",
		"outpaintSourceGhostPropsOf", "outpaintFormDevModeOf",
		/* 0.9.3 ②④⑧⑩⑦：这一版新增/改写的纯换算 —— 键入的「只夹不吸」、比例↔像素的双向换算、
		   拖角守恒画布的四边重算 + 目标分辨率定格、拖动落点的统一路由、卡内轮次键。 */
		"outpaintInputPadLiveOf", "outpaintPercentSideOf", "outpaintPadPercentOf", "outpaintPercentToPadOf",
		"outpaintDragPadOf", "outpaintScalePadsOf", "outpaintScaleFreezeCanvasOf", "outpaintDragPatchOf",
		"OUTPAINT_CARD_RUN_PATTERN", "outpaintCardRunOf",
		/* 0.9.2 ③/⑤/⑥/⑦/⑨/⑩/④：这一版新增的纯换算 —— 平移余量、裁切阴影、百分比口径、
		   目标分辨率联动、原图 URL 问题说明。它们仍然全留在 marker 段里（无 DOM，可离线现算）。 */
		"OUTPAINT_FORM_PAN_KEEP_PX", "OUTPAINT_FORM_RATIO_PERCENT_MAX",
		"outpaintCropShadesOf", "outpaintRatioPercentOf", "outpaintPercentInputOf", "outpaintPercentEchoOf",
		/* 0.9.11 R3：尺寸框手柄的锚点换算（向内裁时贴【看得见的目标框】，外扩时仍旧贴外接框）——
		   新钉在 tests/verify-0.9.11-rework.mjs §R3a 对它做现势求值对拍，所以必须进这份导出名单。 */
		"outpaintHandleAnchorOf",
		"outpaintLinkedPadsOf", "outpaintLinkedCanvasOf", "outpaintSourceIssueOf",
		/* 0.9.1 需求②-六/七/八/九 + 需求③：新加的行模型 / 三态 / 边标识 / 内联画廊纯换算。 */
		"OUTPAINT_FORM_EDGE_KEYS", "OUTPAINT_FORM_EDGE_LABELS", "OUTPAINT_FORM_ROW_MODE",
		"outpaintButtonStateOf", "outpaintEngagedOf",
		"OUTPAINT_FORM_GALLERY_MAX", "OUTPAINT_FORM_DEBUG_SUBDIR_MARK", "OUTPAINT_FORM_DEBUG_FILE_PREFIX", "OUTPAINT_FORM_DEBUG_STEP_KEYS",
		"outpaintGalleryFilesOf", "outpaintGalleryNameOf", "outpaintGalleryStepOf", "outpaintGalleryMissingStepsOf", "outpaintGalleryStateOf",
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
	eq(api.outpaintUiModeOf({ mode: "pixels", ratios: { left: 0.5, right: 0.5, top: 0, bottom: 0 } }), "pixels", "0.9.3 ④：mode=pixels + 只给 ratios → 仍落「固定像素」行（旧钉 0.9.2 的 \"ratio\" 独立档已按裁定 8 退休：四边只有 pads 一份真源，ratios 在 board 量到尺寸后换算成整数四边）");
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

	const ratiosBody = api.outpaintRunBodyOf(target, draftOf({ mode: "ratio", ratios: { left: 9, right: 0, top: 0, bottom: 0 } }), SOURCE_SIZE);
	eq(ratiosBody.mode, "pixels", "固定比例口径线上仍是 mode=pixels（F2 映射不变）");
	eq(ratiosBody.padsPx, { left: 2400, right: 0, top: 0, bottom: 0 }, "0.9.3 ④（裁定 8）：只给 ratios 时线上发【换算后的整数 padsPx】—— 旧钉是发 ratios {left:3,…}（越界 9 夹到 ratioMax=3 ⇒ 800×3=2400），现在换算在同一条 outpaintRatioPxOf 上（服务端 ratioExpandToPixels 等价，T1 B5c），不再留第二条来路");
	ok(!("ratios" in ratiosBody) && !("width" in ratiosBody), "0.9.3 ④：pixels 族不再发 ratios 字段（旧钉「不带 padsPx」正好反转）");
	{
		// 用户填过任何一个像素值就以他的为准，ratios 不覆盖（联动只在这一边是 0 时接管）。
		const mixedBody = api.outpaintRunBodyOf(target, { ...dirty, mode: "pixels", pads: { left: 40, right: 0, top: 0, bottom: 0 } }, SOURCE_SIZE);
		eq(mixedBody.padsPx, { left: 40, right: 0, top: 0, bottom: 0 }, "0.9.3 ④：四边有非零值 ⇒ ratios 不参与（不覆盖用户填的像素）");
	}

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
	ok(api.outpaintZeroExtensionOf(draftOf({ mode: "ratio", ratios: { left: 0.25, right: 0, top: 0, bottom: 0 } })) === false, "0.9.3 ④：ratios 口径（预填/旧快照）不再判零外扩 —— 线上发的是换算后的 padsPx，四边全 0 那条闸只看 pads（旧钉 mode:\"ratio\" 也判 true 已删）");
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
	// 验收 4：落点吸附阈值 0 / 5 / 20（当时 slider 0–20、初值 5、步长 1；0.9.3 t17/t18 起改成 0–48、默认 16）。
	/* 0.9.3 ⑩（真机⑩ / 队长裁定 4）：「像素吸附」不再把值折到能整除 snap 的格点上 ——
	   它只剩一件事：【贴到原图边上的小值归零】（0 < |v| < snap ⇒ 0），其余保留用户/拖动给出的整数。
	   旧钉是「落点取最近格点」：122→120、123→125、139→140、−7→−5、3→5 —— 五条全部按新口径改写，
	   逐条披露在断言文案里（用户投诉的「输入 100 被夹成 0/别的数」就是这套取整在键入路径上造成的）。 */
	eq(api.outpaintSnapStepOf(123, 0), 123, "snap=0 → 只取整不吸附（不变）");
	eq(api.outpaintSnapStepOf(122, 5), 122, "0.9.3 ⑩：122 原样保留（旧钉 120 = 向下取格，已删）");
	eq(api.outpaintSnapStepOf(123, 5), 123, "0.9.3 ⑩：123 原样保留（旧钉 125 = 向上取格，已删）");
	eq(api.outpaintSnapStepOf(139, 20), 139, "0.9.3 ⑩：阈值上限 20 也不折格（旧钉 140，已删）");
	eq(api.outpaintSnapStepOf(-7, 5), -7, "0.9.3 ⑩：向内裁 −7 保留符号与原值（旧钉 −5）");
	eq(api.outpaintSnapStepOf(3, 5), 0, "0.9.3 ⑩：0 < 3 < 5 ⇒ 视作贴在原图边上 → 归零（旧钉 5「至少一格」正好反转）");
	eq(api.outpaintSnapStepOf(-3, 5), 0, "0.9.3 ⑩：负的小值同样归零（不带符号留一个说不清的裁边）");
	eq(api.outpaintSnapStepOf(5, 5), 5, "0.9.3 ⑩：等于阈值的不动（只有【严格小于】才算贴边）");
	eq(api.outpaintInputPadLiveOf("100", { min: -3000, max: 3000 }, 0), 100, "0.9.3 ⑩：键入过程只夹不吸 —— 打「1」「10」「100」不会被吸附改写");
	eq(api.outpaintInputPadOf("100", 5, { min: -3000, max: 3000 }, 0), 100, "0.9.3 ⑩：提交时机（Enter/失焦）也不改 100（旧口径会把它折到 100 之外？不 —— 现在根本不折格）");
	eq(api.outpaintInputPadOf("3", 5, { min: -3000, max: 3000 }, 7), 0, "0.9.3 ⑩：提交时 3 < snap=5 ⇒ 贴边归零");
	eq(api.outpaintInputPadOf("", 5, { min: -3000, max: 3000 }, 7), 7, "0.9.3 ⑩：清空后提交回落到原值（不把空串当 0 抹掉用户的数）");
	eq(api.outpaintInputPadOf("9999", 5, { min: -300, max: 300 }, 0), 300, "0.9.3 ⑩：先夹进 padWindow 再谈吸附（夹完是 300，不小于 snap，保留）");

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
	/* 0.9.9 需求① D1：孤海节点的保底是**每轴合计**（外补画板（可视化）.py:14-25 budget = size − ceil(size×0.1)），
	   不是每边 —— notes 因此点名「合计 / 上限 / 分摊后的两条边」，而不是一句「夹到某一边」。 */
	ok(visualPreview.notes.some((line) => line.includes("向内裁合计 -560px") && line.includes("上限 -540px") && line.includes("每轴保底 10% 原图") && line.includes("-540 / 0")), "卡片不静默改数：notes 写明这一轴的合计、上限与分摊结果");
	eq(visualPreview.canvas, { width: 800, height: 60 }, "画板口径改过四边后画布随之重算（守恒仍成立）");
	const resizePreview = api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "pixels", pads: { left: -100, right: 0, top: 0, bottom: 0 }, snap: 0 }), { padRule: { variant: "target-wh", min: 0, max: 3000, forbidCrop: "resize" } });
	eq(resizePreview.pads.left, 0, "按目标宽高节点的负边距 → 夹到 0（服务端会等比缩原图，卡片夹边距 + 守恒失效要看得见）");
	ok(resizePreview.notes.some((line) => line.includes("已夹到 0") && line.includes("扩比例")), "夹到下限时在 notes 里说明（卡片不静默改数，且点破 target-wh 的 resize 语义）");

	/* ===== 0.9.9 需求①：core-pad（ImagePadKJ / ImagePadForOutpaint 一类）支持负数内扩 =====
	   用户那条报错文案（「core-pad 画板节点的 bottom 只接受 0..16384（这个节点不接受向内裁）：现在填了 -76px」）
	   就是下面这条 blocked。内核现在把 core-pad 的档改成「插件预裁」：负边距由 lib/outpaint.js 在画板上游
	   插核心 ImageCrop 先裁原图，再让画板按 ≥0 补边 ⇒ 卡片这一侧**放行**：不 blocked、不夹 0、画布守恒。 */
	const corePadRule = { variant: "core-pad", min: -3000, max: 16384, cropKeepMin: 1 };
	eq(api.outpaintCropBudgetOf(visualRule, 600), 540, "每轴预算（visual）：600 − ceil(600×0.1) = 540（逐式镜像节点 _limit_crops）");
	eq(api.outpaintCropBudgetOf(corePadRule, 600), 599, "每轴预算（core-pad）：向内裁后这一轴至少留 1px → 599");
	eq(api.outpaintCropBudgetOf(directionRule, 600), null, "按方向档没有向内裁预算（它真不接受向内裁）");
	eq(api.outpaintPadFloorOf(corePadRule, 600), -599, "core-pad 的输入窗口下限 = −这一轴预算（不再夹成 0：用户能键入 −76）");
	eq(api.outpaintInputPadOf("-76", 0, { min: corePadRule.min, max: corePadRule.max }, 0), -76, "core-pad 条目上键入 −76 原样留下（旧口径 padWindow 下限 0 ⇒ 静默夹成 0 = 用户看不到自己填的数）");
	eq(api.outpaintInputPadLiveOf("-76", { min: corePadRule.min, max: corePadRule.max }, 0), -76, "键入途中也不吞负号（只夹进窗口）");
	const coreFit = api.outpaintFitPadsOf({ left: -76, right: 40, top: -120, bottom: 28 }, corePadRule, SOURCE_SIZE, []);
	eq(coreFit.blocked, "", "core-pad 的负边距不再产生 blocked（用户那条报错的正因在此）");
	eq(coreFit.pads, { left: -76, right: 40, top: -120, bottom: 28 }, "负边距原样提交：不夹 0、不静默丢裁（内核由预裁节点兑现同一批数）");
	const corePreview = api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "pixels", pads: { left: -76, right: 40, top: -120, bottom: 28 }, snap: 0 }), { padRule: corePadRule });
	eq(corePreview.canvas, { width: 764, height: 508 }, "core-pad 内扩的画布 = 原图 + 四边（800−76+40 × 600−120+28，守恒逐像素）");
	eq(corePreview.padsSource, "asked", "四边没被口径改过 → 来源仍是 asked（卡片显示的就是提交的）");
	eq(corePreview.blocked, "", "预览不拦（提交前不出现 422 风险，除非这台 ComfyUI 缺预裁节点，那是服务端提交期的事）");
	// 每轴合计的账（core-pad 档：向内裁后这一轴至少留 1px）
	const coreOverNotes = [];
	const coreOverFit = api.outpaintFitPadsOf({ left: -500, right: -400, top: 0, bottom: 0 }, corePadRule, SOURCE_SIZE, coreOverNotes);
	eq(coreOverFit.pads, { left: -444, right: -355, top: 0, bottom: 0 }, "每轴合计 −900 超上限 −799 → 按原比例分摊（floor(799×500/900+0.5)=444，另一边吃余数）");
	ok(coreOverNotes.length === 1 && coreOverNotes[0].includes("向内裁合计 -900px") && coreOverNotes[0].includes("至少留 1px"), "分摊不静默：notes 点名合计、上限与档名");
	eq(api.outpaintCanvasFromPadsOf(SOURCE_SIZE, coreOverFit.pads).width, 1, "分摊后这一轴只剩保底 1px（守恒式跟着结清）");
	// D13：内扩 + 长边超编码器上限 —— 老口径一见负边距就 impossible（等于禁止内扩），现在只吸向外补边
	const innerOver = api.outpaintPreviewOf({ width: 3000, height: 1000 }, draftOf({ mode: "pixels", pads: { left: -500, right: 1600, top: 0, bottom: 0 }, snap: 0 }), { padRule: corePadRule });
	eq(innerOver.blocked, "", "内扩 + 长边 4100 > 上限 4096 不再被禁（向外补边够吸）");
	eq(innerOver.pads, { left: -500, right: 1596, top: 0, bottom: 0 }, "向内裁的 −500 原样保留，4px 差量全落在向外的 +1600 上");
	eq(innerOver.canvas, { width: 4096, height: 1000 }, "画布仍 = 原图 + 四边 = 4096（守恒没被吸边破坏）");
	/* 上限这一侧的账跟着内扩变了：向内裁是**缩**画布的，于是「超一点点」现在总能靠吸向外补边结掉
	   （grow < delta 在 axisSide ≤ maxSide 时数学上不可能再成立），而「内扩把超限原图裁回上限以内」
	   是不进吸附的正常路径 —— 旧口径在这里一律 impossible，等于禁止用户用内扩救超限。 */
	const croppedUnder = api.outpaintPreviewOf({ width: 5000, height: 1000 }, draftOf({ mode: "pixels", pads: { left: -1000, right: 0, top: 0, bottom: 0 }, snap: 0 }), { padRule: corePadRule });
	eq(croppedUnder.canvas, { width: 4000, height: 1000 }, "内扩把画布裁到上限以内 → 根本不进吸附（4000 ≤ 4096）");
	eq(croppedUnder.blocked, "", "这条路不 blocked（旧口径：含负边距就 impossible）");
	const sourceOver = api.outpaintPreviewOf({ width: 5000, height: 1000 }, draftOf({ mode: "pixels", pads: { left: -200, right: 900, top: 0, bottom: 0 }, snap: 0 }), { padRule: corePadRule });
	ok(sourceOver.blocked !== "" && sourceOver.blocked.includes("原图大小"), "原图裁完仍然超上限 → 仍然 blocked，文案给可执行动作（降 scale / 降向外补边）");
	// extend-canvas（LayerUtility: ExtendCanvasV2）：节点自己吃负数，卡片同样放行；蒙版那一侧服务端拒绝
	const extendRule = { variant: "extend-canvas", min: -3000, max: 3000, cropKeepMin: 1 };
	const extendFit = api.outpaintFitPadsOf({ left: -30, right: 0, top: -20, bottom: 10 }, extendRule, SOURCE_SIZE, []);
	eq(extendFit.blocked, "", "ExtendCanvasV2 档不 blocked（四边 −99999..99999，负数就是裁）");
	eq(extendFit.pads, { left: -30, right: 0, top: -20, bottom: 10 }, "负边距原样提交给节点自己裁");
	eq(api.outpaintPadFloorOf(extendRule, 600), -599, "extend-canvas 的输入窗口下限同样按每轴留 1px");

	// 验收 1：拖原图本体 → 四边实时变；拖动期间不许把原图推出尺寸框（不产生负边距）。
	const bodyDraft = draftOf({ mode: "pixels", pads: { left: 100, right: 50, top: 20, bottom: 30 }, snap: 5 });
	const bodyPreview = api.outpaintPreviewOf(SOURCE_SIZE, bodyDraft);
	eq(bodyPreview.padsSource, "asked", "t16 固定像素档：用户填的四边就是最终四边（asked，不被重算）");
	ok(bodyPreview.notes.some((line) => line.includes("不改四边也不吸画布")), "卡片在 notes 里说明 snap 在这一档只走整除数 / latent");
	eq(bodyPreview.latent, { width: 960, height: 640 }, "snap 影响的只有 latent（950×650 → 960×640）");
	const moved = api.outpaintBodyDragOf(bodyPreview, "pixels", { x: 30, y: -10 }, 5);
	eq(moved.patch.pads, { left: 130, right: 20, top: 10, bottom: 40 }, "拖动位移 → 四边（左右之和 / 上下之和守恒 = 尺寸框不动）");
	eq(moved.switched, false, "固定像素行内部拖动不切档");
	/* 0.9.3 ②（真机② / 裁定 6）：拖原图本体现在【允许带符号】—— 每轴之和守恒（尺寸框不动），
	   负数就是原图越出那一边的框（向内裁），推到尽头由 ±3000 闸夹住并把余量还给对面。
	   旧钉（0.9.1 验收 1）要求「推到底 ⇒ 那一边 0、不出现负数」，那是当年「不许把原图推出框」的口径；
	   0.9.3 把守恒放在第一位：框的大小不变，原图可以挪出去（向内裁本来就是这条行的既有能力）。 */
	eq(api.outpaintBodyDragOf(bodyPreview, "pixels", { x: -9999, y: 0 }, 5).patch.pads, { left: -2850, right: 3000, top: 20, bottom: 30 }, "往左推到底 → 左 −2850 / 右 3000（每轴之和仍是 150，尺寸框不动；旧钉的「左 0 / 右 150」按裁定 6 反转）");
	eq(api.outpaintBodyDragOf(bodyPreview, "pixels", { x: 9999, y: 9999 }, 5).patch.pads, { left: 3000, right: -2850, top: 3000, bottom: -2950 }, "往右/下推到底 → 同样守恒夹在 ±3000（左+右 = 150、上+下 = 50）");
	{
		const pushed = api.outpaintBodyDragOf(bodyPreview, "pixels", { x: 9999, y: 9999 }, 5).patch.pads;
		eq(pushed.left + pushed.right, 150, "0.9.3 ②：推到夹位也守恒（左右之和 = 拖前之和）");
		eq(pushed.top + pushed.bottom, 50, "0.9.3 ②：上下同理守恒");
		eq(api.outpaintPreviewOf(SOURCE_SIZE, { ...bodyDraft, ...pushed }).canvas, bodyPreview.canvas, "0.9.3 ②：拖原图本体永远不改目标画布（画布只由四边手柄/目标行改）");
	}
	const landedDraft = { ...bodyDraft, ...moved.patch };
	const landedPreview = api.outpaintPreviewOf(SOURCE_SIZE, landedDraft);
	eq(landedPreview.pads, moved.patch.pads, "实时联动：拖完的 draft 再走预览 = 拖出来的四边（图内读数跟着变）");
	eq(landedPreview.canvas, { width: 950, height: 650 }, "实时联动：本体拖动不改目标画布（只改原图在框里的位置）");
	eq(api.outpaintRunBodyOf(target, landedDraft, SOURCE_SIZE).padsPx, moved.patch.pads, "实时联动：提交 body 的四边 = 拖动落点（固定像素行的数值跟着变）");
	const ratioDragPreview = api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "ratio", ratios: { left: 0.25, right: 0.25, top: 0.5, bottom: 0.5 }, snap: 0 }));
	eq(ratioDragPreview.pads, { left: 200, right: 200, top: 300, bottom: 300 }, "固定比例档的等效四边（trunc(800×0.25)=200 / trunc(600×0.5)=300）");
	/* 0.9.3 ②（裁定 6）：本体拖【不跨参数族】—— 「固定比例」那族（模型预填 / 旧快照的 ratios 口径）
	   不做本体拖：换算成别的族写回去就是「悄悄改了另一族」。返回 null ⇒ 卡片落回平移视角。
	   旧钉（0.9.1）要求同样拖动换算成 ratios {left:0.13,…}，按裁定 6 反转。 */
	eq(api.outpaintBodyDragOf(ratioDragPreview, "ratio", { x: -100, y: 0 }, 0), null, "0.9.3 ②：ratios 族的本体拖返回 null（不跨族写；卡片在那一档仍走平移）");
	eq(api.outpaintRunBodyOf(target, { ...draftOf({ mode: "ratio" }), ratios: { left: 0.13, right: 0.38, top: 0.5, bottom: 0.5 } }, SOURCE_SIZE).padsPx, { left: 104, right: 304, top: 300, bottom: 300 }, "0.9.3 ④（裁定 8）：ratios 口径在线上换成换算后的整数 padsPx（trunc(800×0.13)=104 / trunc(800×0.38)=304 / 600×0.5=300）—— 旧钉「仍然发 ratios」已反转");
	ok(!("ratios" in api.outpaintRunBodyOf(target, { ...draftOf({ mode: "ratio" }), ratios: { left: 0.13, right: 0.38, top: 0.5, bottom: 0.5 } }, SOURCE_SIZE)), "0.9.3 ④：线上不再有 ratios 这条来路");
	const offCenter = api.outpaintBodyDragOf(api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "targetRatio", ratio: "9:16", mp: 1, snap: 0 })), "targetRatio", { x: 40, y: 0 }, 5);
	eq(offCenter, null, "0.9.3 ②（裁定 6）：目标比例档的本体拖【不再切档】—— 旧钉 switched:true（把 targetRatio 切成 pixels）违反「不跨档」；那一档按住原图就是平移");

	// 验收 2：拖右下角 → 等比 scale（落点吸附、上下限夹紧、只改 scale 这一族）。
	/* 0.9.3 ⑧（真机⑧）：拖原图右下角的缩放柄【不再带着目标读数一起缩】。
	   固定像素/固定比例口径：目标画布就是画在舞台上的那圈尺寸框 —— 原图变大，四边按原比例的相对
	   份额收窄（守恒：原图 + 四边 == 画布，画布不动）；旧钉（0.9.1 t16）写的是「只改 scale、画布随原图长」，
	   T1 §8 已预授权在同一次提交里改这条钉。目标分辨率档见下面 ⑧ 那段：width/height 逐值不变。 */
	const scaled = api.outpaintScaleDragOf(bodyPreview, SOURCE_SIZE, 1, { x: 50, y: 40 }, 5);
	eq(scaled.patch.scale, 1.063, "拖角 → scale 落格 1.063（800×1.063 ≈ 850 = 每 5px 一档；0.9.3 这条口径没动，改的是四边怎么补）");
	ok(Math.abs(Math.round(scaled.patch.scale * 800) - 850) <= 1, "验收 2：落点在吸附格上（round(800×scale)=850）");
	ok("base" in scaled.patch, "0.9.3 ⑧：纯函数把【落点原图边长】捎给卡片（base 不是 draft 字段，路由层会摘掉它再重算四边）");
	eq(scaled.patch.base, { width: 850, height: 638 }, "0.9.3 ⑧：base = round(原图 × scale)（守恒重算要用它，不是再用一次旧的原图尺寸）");
	const routedScale = api.outpaintDragPatchOf("scale", "pixels", bodyPreview, bodyDraft, scaled, { min: -3000, max: 3000 });
	ok("pads" in routedScale.patch, "0.9.3 ⑧：路由后的 patch 带上四边联动（旧钉「Object.keys = [scale]」已反转）");
	ok(!("base" in routedScale.patch), "0.9.3 ⑧：base 在写进 draft 前被摘掉（draft 里绝不多出一份原图源尺寸当第二真源）");
	eq(routedScale.patch.pads.left + routedScale.patch.pads.right, 100, "0.9.3 ⑧：左右两边距之和 = 画布宽 − 新原图宽 = 950−850 = 100（画布不动）");
	eq(routedScale.patch.pads.top + routedScale.patch.pads.bottom, 12, "0.9.3 ⑧：上下两边距之和 = 650 − 638 = 12");
	ok(routedScale.patch.pads.left >= 0 && routedScale.patch.pads.right >= 0 && routedScale.patch.pads.top >= 0 && routedScale.patch.pads.bottom >= 0, "0.9.3 ⑧：联动出来的四边不为负（这一档原图不许超出框）");
	eq([routedScale.patch.pads.left, routedScale.patch.pads.right], [67, 33], "0.9.3 ⑧：两条边按拖之前的相对份额分摊（100:50 ⇒ 2:1 ⇒ 100 分成 67/33，不是硬对半分）");
	eq(routedScale.overflow, false, "0.9.3 ⑧：这次没有装不下的问题（原图仍比画布小）");
	const scaledMax = api.outpaintScaleDragOf(bodyPreview, SOURCE_SIZE, 1, { x: 99999, y: 99999 }, 5);
	eq(scaledMax.patch.scale, 3, "验收 2：超出上限夹到 3（不抖）");
	ok(Object.keys(scaledMax.patch).join(",") === "scale,base", "0.9.3 ⑧：夹紧后仍是 scale + 落点边长两键（旧钉「只改 scale」已反转）");
	eq(api.outpaintScaleDragOf(bodyPreview, SOURCE_SIZE, 1, { x: -99999, y: -99999 }, 5).patch.scale, 0.2, "验收 2：低于下限夹到 0.2（不抖）");
	{
		/* 0.9.3 ⑧ 的另一半：原图被拖得比目标框还大。目标框是【不动的那一个】，
		   于是四边转成向内裁（负数）—— 这与 0.9.2 的「画布跟着原图长」正相反，就是真机⑧ 要的。
		   卡片在状态行说实话（outpaintDragPatchOf 给 overflow，卡片 setNote）。 */
		const blownDrag = api.outpaintScaleDragOf(bodyPreview, SOURCE_SIZE, 1, { x: 3000, y: 3000 }, 0);
		eq(blownDrag.patch.scale, 3, "0.9.3 ⑧ 前置：这一路先把 scale 夹到上限 3（原图 2400×1800，比 950×650 的框大得多）");
		const blown = api.outpaintDragPatchOf("scale", "pixels", bodyPreview, bodyDraft, blownDrag, { min: -3000, max: 3000 });
		eq(blown.overflow, true, "0.9.3 ⑧：原图超过目标框 → overflow 为真（卡片据此在状态行说实话，不静默）");
		eq(blown.patch.pads.left + blown.patch.pads.right, -1450, "…四边转成向内裁：左右之和 = 950 − 2400 = −1450（画布不动，靠负边距把原图裁进框里）");
		eq(blown.patch.pads.top + blown.patch.pads.bottom, -1150, "…上下同理 = 650 − 1800 = −1150");
		ok(blown.patch.pads.left <= 0 && blown.patch.pads.right <= 0 && blown.patch.pads.top <= 0 && blown.patch.pads.bottom <= 0, "…四条边全是负的（向内裁），没有一条被偷偷改成 0");
		eq(api.outpaintPreviewOf(SOURCE_SIZE, { ...bodyDraft, ...blown.patch }).canvas, { width: 950, height: 650 }, "…预览画布仍是 950×650 = 2400−1450 / 1800−1150（读数自洽，不是画了一张假图）");
		const tight = api.outpaintDragPatchOf("scale", "pixels", bodyPreview, bodyDraft, blownDrag, { min: -100, max: 3000 });
		eq([tight.patch.pads.left, tight.patch.pads.right], [-100, -100], "0.9.3 ⑧：board 给的边距窗口装不下这么深的裁 ⇒ 只能夹到窗口边（这里 min=−100），不硬写越界的数");
		eq(tight.overflow, true, "…夹了窗口就守不住守恒，overflow 仍然为真 —— 卡片那句提示在这种情况下必须出现");
		eq(api.outpaintPreviewOf(SOURCE_SIZE, { ...bodyDraft, ...tight.patch }).canvas, { width: 2200, height: 1600 }, "…这时预览诚实放大（宽 2400−200 = 2200 / 高 1800−200 = 1600）：宁可画布变大，也不把超出窗口的数写进表里");
	}
	const scaledDraft = { ...bodyDraft, ...routedScale.patch };
	const scaledPreview = api.outpaintPreviewOf(SOURCE_SIZE, scaledDraft);
	eq(scaledPreview.scaledSource, { width: 850, height: 638 }, "实时联动：原图块按新 scale 等比长（round(800/600×1.063)）");
	eq(scaledPreview.canvas, { width: 950, height: 650 }, "0.9.3 ⑧：拖角【不改目标画布】—— 旧钉是 1000×688（画布跟着原图缩放），现在画布钉死在框上，差额由四边吃");
	eq(scaledPreview.pads, routedScale.patch.pads, "0.9.3 ⑧：四边就是联动出来的那四个数（图内读数 = 框里读数）");
	eq(api.outpaintRunBodyOf(target, scaledDraft, SOURCE_SIZE).scale, scaled.patch.scale, "实时联动：提交 body 的 scale = 拖角落点（与 slider 同一个值）");
	eq(api.outpaintRunBodyOf(target, scaledDraft, SOURCE_SIZE).padsPx, routedScale.patch.pads, "0.9.3 ⑧：提交的四边 = 联动后的四边（不是拖前的旧数）");
	/* 0.9.3 ⑧（真机⑧ 的正身）：目标分辨率档拖原图角 —— width/height 逐值不变，差额由 distributePads 吃。
	   0.9.2 的毛病：那两格【留空】时联动值 = 当前画布，于是拖角把画布推大、框里的分辨率读数跟着变大
	   （用户看到的就是「我拖原图，目标分辨率自己缩/涨」）。现在按下缩放手柄那一刻就把留空的两格
	   定格成当时的画布（outpaintScaleFreezeCanvasOf），此后只有四边动。 */
	{
		const resDraft = draftOf({ mode: "resolution", width: null, height: null, scale: 1, snap: 0, pads: { left: 100, right: 100, top: 50, bottom: 50 } });
		const resPreview = api.outpaintPreviewOf(SOURCE_SIZE, resDraft);
		eq(resPreview.canvas, { width: 1000, height: 700 }, "⑧ 前置：目标分辨率两格留空 → 联动值 = 原图 + 当前四边（1000×700）");
		const resScaledPure = api.outpaintScaleDragOf(resPreview, SOURCE_SIZE, 1, { x: 100, y: 75 }, 0);
		eq(resScaledPure.patch.scale, 1.125, "⑧：拖角只测算 scale（1.125 ⇒ 原图 900×675）");
		ok(!("width" in resScaledPure.patch) && !("height" in resScaledPure.patch), "⑧：纯函数自己不写 width/height（定格是卡片那一层做的，见 outpaintScaleFreezeCanvasOf）");
		const routed = api.outpaintDragPatchOf("scale", "resolution", resPreview, resDraft, resScaledPure, { min: -3000, max: 3000 });
		eq(routed.patch.width, 1000, "0.9.3 ⑧：目标分辨率档拖角 —— width 逐值不变（旧行为会跟着原图涨到 1100）");
		eq(routed.patch.height, 700, "0.9.3 ⑧：height 同样不变");
		eq(routed.patch.scale, 1.125, "0.9.3 ⑧：scale 照旧写进去");
		const resRoutedDraft = { ...resDraft, ...routed.patch };
		const resRoutedPreview = api.outpaintPreviewOf(SOURCE_SIZE, resRoutedDraft);
		eq(resRoutedPreview.canvas, { width: 1000, height: 700 }, "0.9.3 ⑧：拖完的画布读数 = 拖之前的画布读数（用户没碰它就不许变）");
		eq(resRoutedPreview.pads, { left: 50, right: 50, top: 12, bottom: 13 }, "0.9.3 ⑧：差额由 distributePads 分摊到四边（1000−900 左右各 50；700−675 = 25 → 上 trunc(25/2)=12、下拿余数 13 —— outpaintDistributeOf :9343 的既有口径，本次一个字没动）");
		ok(api.outpaintDragPatchOf("scale", "pixels", bodyPreview, bodyDraft, { patch: { scale: 1.5 } }, { min: -3000, max: 3000 }).patch.width === undefined, "0.9.3 ⑧：固定像素档不写 width/height（那两格是联动占位）");
	}

	// 验收 3：拖尺寸框 → 改目标尺寸；落到按钮档之外的比例 ⇒ 所有比例按钮失活。
	const framePixels = api.outpaintFrameDragOf(bodyPreview, "pixels", "right", { x: 50, y: 0 }, 5);
	eq(framePixels.patch.pads, { left: 100, top: 20, right: 100, bottom: 30 }, "固定像素行拖右边 = 只改这一边的边距（落格 5）");
	eq([framePixels.patch.pads.left, framePixels.patch.pads.right, framePixels.patch.pads.top, framePixels.patch.pads.bottom], [100, 100, 20, 30], "同一组四边按左/右/上/下读一遍（不依赖键序）");
	eq(api.outpaintPreviewOf(SOURCE_SIZE, { ...bodyDraft, ...framePixels.patch }).canvas, { width: 1000, height: 650 }, "实时联动：拖框后目标画布 950→1000");
	/* 0.9.9 需求①（用户那条 bottom = −76）：core-pad 一档的边距窗口现在是 −3000..16384（载荷从内核那份规则带过来），
	   把目标框的下边推进原图内部就能拖出负边距，提交体也原样把负数交给服务端 —— 旧口径这一发要么被输入窗口静默夹成 0，
	   要么被卡片 blocked 成「core-pad 画板节点的 bottom 只接受 0..16384（这个节点不接受向内裁）」，两头都不兑现裁（缺陷 D7/D4）。 */
	const inward = api.outpaintFrameDragOf(bodyPreview, "pixels", "bottom", { x: 0, y: -106 }, 0);
	eq(inward.patch.pads.bottom, -76, "0.9.9：把下边往原图里推 106px（基线 30）→ 四边写出 bottom = −76，正是用户打的那个数");
	eq(api.outpaintPreviewOf(SOURCE_SIZE, { ...bodyDraft, ...inward.patch }).canvas, { width: 950, height: 544 }, "0.9.9：预览画布跟着缩（守恒 600 + 上 20 + 下 −76 = 544，宽不变）—— 预览说的就是提交后节点产出的尺寸");
	const inwardRun = api.outpaintRunBodyOf(target, { ...bodyDraft, ...inward.patch }, SOURCE_SIZE);
	eq(inwardRun.padsPx.bottom, -76, "0.9.9：提交体把 −76 原样交给服务端（向内扩由插件在画板上游插核心 ImageCrop 兑现，见 verify-0.9.9-outpaint-inner-crop.mjs）");
	const inwardFit = api.outpaintFitPadsOf(inwardRun.padsPx, { variant: "core-pad", min: -3000, max: 16384, cropKeepMin: 1 }, SOURCE_SIZE, []);
	eq(inwardFit.blocked, "", "0.9.9：同一组四边按 core-pad 口径不再 blocked（用户那条报错文案从数据里消失了：forbidCrop 已不在这一档）");
	const dirBlocked = api.outpaintFitPadsOf({ left: 0, right: 0, top: 0, bottom: -76 }, directionRule, SOURCE_SIZE, []);
	ok(dirBlocked.blocked.includes("0..3000"), "对照：按方向一档仍然 blocked —— 那是这一档真实的窗口（0..3000），不是被屏蔽掉的检查");
	ok(dirBlocked.blocked.includes("它自己就能向内裁"), "对照：拒绝文案顺带说清哪几档能向内裁（D2：不再推用户去「换工作流」了事）");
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
	eq(ceilFrame.patch, { width: 1025, height: 680 }, "0.9.3 ⑩：目标分辨率档拖框【只吸一次】—— 位移原样进画布（576+103=679），再由内核那条 ceil 吸到 680（旧钉 685 是【位移先落格 105 → 681 → ceil 685】的两次吸附，已按裁定 4 去掉；画布仍落在 5 的格点上，没动的那一维 1024→1025 照旧也吸）");

	/* ===== 0.9.2 ⑥（真机⑥）：左 / 上 / 左上角与右 / 下 / 右下角一样能拖 =====
	   0.9.1 只有 right/bottom/corner 三枚 ⇒ 用户「左边距不对」只能去输入框里改。现在六枚都在，
	   符号与锚点镜像：向左/向上拖是放大画布，拖左边改的是左 pad（右/下/右下角逐字不变）。 */
	const leftDrag = api.outpaintFrameDragOf(bodyPreview, "pixels", "left", { x: -50, y: 0 }, 5);
	eq([leftDrag.patch.pads.left, leftDrag.patch.pads.right, leftDrag.patch.pads.top, leftDrag.patch.pads.bottom], [150, 50, 20, 30], "0.9.2 ⑥：拖左边（向左 50）只改 left（右/上/下一条都不动），落格 5");
	eq(api.outpaintPreviewOf(SOURCE_SIZE, { ...bodyDraft, ...leftDrag.patch }).canvas, { width: 1000, height: 650 }, "0.9.2 ⑥：拖完的画布就是拖出来的框（950→1000，预览不是假数）");
	eq(leftDrag.switched, false, "0.9.2 ⑥：固定像素行内部拖动不切档");
	eq(framePixels.patch.pads.right, 100, "0.9.2 ⑥ 前置：拖右边向右 50 → right 50→100（0.9.1 那条口径逐字不变）");
	eq(api.outpaintPreviewOf(SOURCE_SIZE, { ...bodyDraft, ...framePixels.patch }).canvas.width, api.outpaintPreviewOf(SOURCE_SIZE, { ...bodyDraft, ...leftDrag.patch }).canvas.width, "0.9.2 ⑥：左右对称 —— 同样拖 50px，画布同样大 1000");
	const leftPush = api.outpaintFrameDragOf(bodyPreview, "pixels", "left", { x: 30, y: 0 }, 5);
	eq(leftPush.patch.pads.left, 70, "0.9.2 ⑥：把左边手柄往右推 = 收窄这一边（left 100→70），不是把画布推到别处");
	eq(leftPush.patch.pads.right, 50, "…对面那条边一个像素都不动");
	const topDrag = api.outpaintFrameDragOf(bodyPreview, "pixels", "top", { x: 0, y: -50 }, 5);
	eq([topDrag.patch.pads.left, topDrag.patch.pads.right, topDrag.patch.pads.top, topDrag.patch.pads.bottom], [100, 50, 70, 30], "0.9.2 ⑥：拖上边（向上 50）只改 top（20→70）");
	eq(api.outpaintPreviewOf(SOURCE_SIZE, { ...bodyDraft, ...topDrag.patch }).canvas, { width: 950, height: 700 }, "…画布只长高，宽度不变");
	eq(api.outpaintFrameDragOf(bodyPreview, "pixels", "top", { x: 999, y: -20 }, 5).patch.pads.top, 40, "0.9.2 ⑥：上边手柄的 delta.x 不参与（这一枚只管这一轴）");
	const cornerTL = api.outpaintFrameDragOf(bodyPreview, "pixels", "cornerTL", { x: -50, y: -50 }, 5);
	eq([cornerTL.patch.pads.left, cornerTL.patch.pads.right, cornerTL.patch.pads.top, cornerTL.patch.pads.bottom], [150, 50, 70, 30], "0.9.2 ⑥：左上角同时改 left/top，右与下不动（与右下角同一套镜像写法）");
	const ratioEdgePreview = api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "ratio", ratios: { left: 0.25, right: 0.1, top: 0.05, bottom: 0.05 }, snap: 0 }));
	eq(ratioEdgePreview.pads, { left: 200, right: 80, top: 30, bottom: 30 }, "0.9.2 ⑥ 前置：固定比例行的四边 = ratios × 该边原图边长（800×0.25 / 800×0.1 / 600×0.05…）");
	const ratioLeft = api.outpaintFrameDragOf(ratioEdgePreview, "ratio", "left", { x: -100, y: 0 }, 0);
	eq(ratioLeft.patch.ratios.left, 0.375, "0.9.2 ⑥：拖左边把 left 200→300 ⇒ ratios.left = 300/800 = 0.375（换算就是 ÷该边原图）");
	eq([ratioLeft.patch.ratios.right, ratioLeft.patch.ratios.top, ratioLeft.patch.ratios.bottom], [0.1, 0.05, 0.05], "…另外三条 ratios 一个数都不动");
	eq(ratioLeft.switched, false, "…还在 0–3 窗口里就不切档");
	const resPreview = api.outpaintPreviewOf(SOURCE_SIZE, draftOf({ mode: "resolution", width: 1024, height: 576, snap: 0 }));
	eq(api.outpaintFrameDragOf(resPreview, "resolution", "left", { x: -64, y: 0 }, 0).patch, { width: 1088, height: 576 }, "0.9.2 ⑥：分辨率行拖左边 = 改 width（1024→1088）—— 这一族四边由居中分配，改边就是改画布分配（T1 建议的等效做法）");
	eq(api.outpaintFrameDragOf(resPreview, "resolution", "top", { x: 0, y: -64 }, 0).patch, { width: 1024, height: 640 }, "…拖上边 = 改 height，宽不变");
	eq(api.outpaintFrameDragOf(resPreview, "resolution", "cornerTL", { x: -32, y: 32 }, 0).patch, { width: 1056, height: 544 }, "…左上角同时改两轴（向上拖放大、向下推收窄）");
	ok(/const outpaintHandleStyleOf = /.test(source) && /const outpaintHandleCursorOf = /.test(source) && /const outpaintHandleLabelOf = /.test(source), "0.9.2 ⑥：手柄的落位 / 光标 / 标签都是函数化的（六枚共用一套写法，不会再漏一枚）");
	ok(/if \(edge === "corner"\) return "nwse-resize";/.test(source) && /if \(edge === "cornerTL"\) return "nesw-resize";/.test(source) && /edge === "left" \|\| edge === "right" \? "ew-resize" : "ns-resize"/.test(source), "0.9.2 ⑥：六种光标各有其值（右下角 nwse、左上角 nesw、左右 ew、上下 ns）——光标不一致用户就不知道这一枚能拖");
	for (const edge of api.OUTPAINT_FORM_FRAME_EDGES) {
		ok(new RegExp(`if \\(edge === "${edge}"\\) return "`).test(source) || edge === "right" || edge === "bottom" || edge === "corner", `0.9.2 ⑥：${edge} 在标签/光标函数里有自己的分支（不会掉进默认分支拿错文案）`);
	}

	/* ===== 0.9.2 ⑦⑧（真机⑦⑧）：固定比例四框 = 百分比口径，小数一路不吞 =====
	   队长裁定（0.9.2 收口）：这一行说的是【补边占该边原图边长的百分比】——
	   输 20 ⇒ draft 0.2；显示 = draft×100；空值占位显示当前等效百分比（缺省 0%，不是 100%）。
	   0.9.1 的问题在【显示】那一层：等效比例先被 Math.round(x*100)/100 折成 2 位小数
	   （128/1024 = 0.125 存成 0.13），再乘 100 就成了 13%；1.2% 那档会被折没。 */
	eq(api.outpaintRatioPercentOf(0.2), 20, "0.9.2 ⑦：draft 0.2 显示成 20（这一边补 20%）");
	eq(api.outpaintRatioPercentOf(0.012), 1.2, "0.9.2 ⑧：0.012 显示成 1.2 —— 1.2→1 那一刀在显示层也不许有");
	eq(api.outpaintRatioPercentOf(0.125), 12.5, "0.9.2 ⑦：128/1024 这一档显示 12.5，不是四舍五入过的 0.13×100 = 13");
	eq(api.outpaintRatioPercentOf(0), 0, "0.9.2 ⑦：不补边就是 0%（空值占位因此是 0%，不是 100%）");
	eq(api.outpaintRatioPercentOf(3), api.OUTPAINT_FORM_RATIO_PERCENT_MAX, "0.9.2 ⑦：百分比口径的天花板明写出来（300% = 线上 ratios 的 3）");
	eq(api.outpaintPercentInputOf("20", 0), 0.2, "0.9.2 ⑦：输入 20 ⇒ draft 0.2（换算只有 ÷100 这一处）");
	eq(api.outpaintPercentInputOf("1.2", 0), 0.012, "0.9.2 ⑧：输入 1.2 ⇒ draft 0.012");
	eq(String(api.outpaintPercentInputOf("1.2", 0)), "0.012", "0.9.2 ⑧：draft 的字符串就是 0.012，不留 0.012000000000000001 那种二进制粉尘");
	eq(api.outpaintPercentInputOf("", 0.2), 0, "0.9.2 ⑦：清空这一格 = 0%（不补），不是回填旧值");
	eq(api.outpaintPercentInputOf("abc", 0.2), 0.2, "不是数就沿用自己旧值（坏字符不进 body，0.9.1 的 F3 口径不变）");
	eq(api.outpaintPercentInputOf("500", 0), 3, "0.9.2 ⑦：500% 夹到线上 ratios 的天花板 3（=300%），而不是被当成 5 发出去");
	for (const expand of [0, 0.012, 0.2, 0.375, 1, 3]) {
		const shown = api.outpaintRatioPercentOf(expand);
		eq(api.outpaintPercentInputOf(String(shown), 0), expand, `0.9.2 ⑦⑧：${expand} → 显示 ${shown}% → 再输回去还是 ${expand}（显示与输入闭合，小数不掉）`);
	}
	const pctPreview = api.outpaintPreviewOf({ width: 1024, height: 1024 }, draftOf({ mode: "pixels", pads: { left: 128, right: 128, top: 64, bottom: 64 }, snap: 16 }));
	eq(api.outpaintPercentEchoOf(pctPreview, "left"), 12.5, "0.9.2 ⑦：占位里的等效百分比现算 pad÷该边原图（128/1024 = 12.5%）");
	eq(api.outpaintPercentEchoOf(pctPreview, "top"), 6.3, "…上下两条按 height 算（64/1024 = 6.25% → 一位小数 6.3），不是照抄左右");
	eq(api.outpaintPercentEchoOf({ pads: { left: -100, right: 0, top: 0, bottom: 0 }, scaledSource: { width: 1000, height: 1000 } }, "left"), -10, "0.9.2 ⑦：向内裁（负 pad）就给负百分比，读数与画布同一口径");
	eq(api.outpaintPercentEchoOf(null, "left"), null, "没有预览（没原图）就报 null，卡片自己写「需原图尺寸」");
	const pctEquiv = api.outpaintEquivalentOf(pctPreview, draftOf({ mode: "pixels", pads: { left: 128, right: 128, top: 64, bottom: 64 }, snap: 16 }));
	eq(pctEquiv.percent.left, 12.5, "0.9.2 ⑦：equivalent.percent 与 outpaintPercentEchoOf 是同一个数（卡上两处读数不能两套口径）");
	eq(pctEquiv.ratios.left, 0.13, "0.9.2 ⑦ 前置：equivalent.ratios 仍是 0.9.1 那个 2 位小数读数（别的读数在用，百分比不走它）");
	/* 真机⑧（0.9.2）的整条小数路：1.2 输进去 → 换算层 1000×0.012 = 12px —— 这条一个数没变；
	   变的是【线上发什么】：0.9.3 ④/裁定 8 把 ratios 那条来路关了，提交一律发换算后的整数 padsPx。
	   旧钉 `runBody.ratios.left === 0.012` 已反转为 padsPx.left === 12（并钉死 body 里没有 ratios）。 */
	const decimalDraft = draftOf({ mode: "ratio", ratios: { left: api.outpaintPercentInputOf("1.2", 0), right: 0, top: 0, bottom: 0 }, snap: 0 });
	const decimalPreview = api.outpaintPreviewOf({ width: 1000, height: 1000 }, decimalDraft);
	eq(decimalPreview.pads.left, 12, "0.9.2 ⑧：1.2% 在换算层就是 1000×0.012 = 12px（不是 0，也不是 1200）");
	eq(api.outpaintRunBodyOf(target, decimalDraft, { width: 1000, height: 1000 }).padsPx.left, 12, "0.9.3 ④：同一条小数在提交体里是整数 padsPx.left = 12（旧钉 ratios.left = 0.012 已反转，T1 B5c 证两条路等价）");
	ok(!("ratios" in api.outpaintRunBodyOf(target, decimalDraft, { width: 1000, height: 1000 })), "0.9.3 ④：body 里不再出现 ratios 这条来路");
	eq(decimalPreview.canvas, { width: 1012, height: 1000 }, "…画布随之是 1012×1000");

	/* ===== 0.9.2 ⑨（真机⑨）：目标分辨率两格留空 = 跟其它档联动 ===== */
	const linkedDraft = draftOf({ mode: "resolution", width: null, height: null, pads: { left: 128, right: 128, top: 64, bottom: 64 }, snap: 16 });
	eq(api.outpaintLinkedCanvasOf({ width: 1024, height: 1024 }, linkedDraft), { width: 1280, height: 1152 }, "0.9.2 ⑨：联动宽高 = 原图 + 当前生效四边（1024+128+128 / 1024+64+64）");
	const linkedPreview = api.outpaintPreviewOf({ width: 1024, height: 1024 }, linkedDraft);
	eq(linkedPreview.canvas, { width: 1280, height: 1152 }, "0.9.2 ⑨：分辨率档两格为空时预览取联动值（不再是 0.9.1 常驻 1024 那种与四边无关的假数）");
	eq(linkedPreview.pads, { left: 128, right: 128, top: 64, bottom: 64 }, "…居中分配出来的四边正好等于当前生效四边（联动不是二次分配）");
	const linkedBody = api.outpaintRunBodyOf(target, linkedDraft, { width: 1024, height: 1024 });
	eq(linkedBody.width, 1280, "0.9.2 ⑨：提交体的 width 走同一条联动 —— 框里空着 ≠ 交 1024 或被夹成 64（所见 == 所交）");
	eq(linkedBody.height, 1152, "0.9.2 ⑨：提交体的 height 同理");
	eq(api.outpaintRunBodyOf(target, { ...linkedDraft, width: 1600 }, { width: 1024, height: 1024 }).width, 1600, "0.9.2 ⑨：用户输入过的值优先于联动");
	eq(api.outpaintPreviewOf({ width: 1024, height: 1024 }, { ...linkedDraft, width: 1600 }).canvas, { width: 1600, height: 1152 }, "…预览也立刻以输入值为准（清空前不回到联动）");
	eq(api.outpaintLinkedCanvasOf({ width: 1024, height: 1024 }, draftOf({ mode: "ratio", ratios: { left: 0.25, right: 0.25, top: 0.125, bottom: 0.125 }, width: null, height: null })), { width: 1536, height: 1280 }, "0.9.2 ⑨：联动跟着【生效档】走（固定比例档就用 ratios 折出来的四边）");
	eq(api.outpaintLinkedCanvasOf({ width: 1024, height: 1024 }, draftOf({ width: null, height: null })), { width: 1024, height: 1024 }, "…四边都没值时联动就是原图尺寸（不猜数字）");
	eq(api.outpaintLinkedCanvasOf(null, linkedDraft), null, "没有原图就没有联动值（占位写「需原图尺寸」）");

	/* ===== 0.9.3 ①（队长裁定 7）：原因由服务端给，客户端只转述 =====
	   旧钉要求卡上那句原因【自带原图名 + 三因猜测】（相对名 / 白名单 / 体积）—— 那是 0.9.2 客户端瞎猜的产物，
	   真机① 之后 t2 把稳定码 + 中文原文（urlReason / urlReasonText）放进 board.source，
	   客户端不再猜：有 urlReasonText 就逐字显示，没有就报「原因码：无」这条兜底真话。 */
	{
		const reasonBoard = { status: "ready", source: { name: "pics/a.png", width: 1024, height: 1024, url: null, urlReason: "not-absolute", urlReasonText: "原图 pics/a.png 是相对名，不在插件可服务的目录里" }, sourceUrl: "", sourceReason: "not-absolute", sourceReasonText: "原图 pics/a.png 是相对名，不在插件可服务的目录里" };
		eq(api.outpaintSourceIssueOf(reasonBoard, false), "原图 pics/a.png 是相对名，不在插件可服务的目录里", "0.9.3 ①：board 给了原因原文 ⇒ 卡片逐字转述服务端那句（不改写、不另编一套）");
		ok(!String(api.outpaintSourceIssueOf(reasonBoard, false)).includes("可能是"), "0.9.3 ①：不再出现 0.9.2 那种「可能是相对路径 / 不在白名单 / 太大」的三因猜测句");
		const bareBoard = { status: "ready", source: { name: "pics/a.png", width: 1024, height: 1024, url: null }, sourceUrl: "" };
		ok(String(api.outpaintSourceIssueOf(bareBoard, false)).includes("没签出可用的原图 URL"), "0.9.2 ④ 的兜底仍在：尺寸读到了却没有 URL ⇒ 卡上必须有句话（旧钉「签不出可用的原图 URL」措辞改成「没签出」，与卡片实际那句对齐）");
		ok(String(api.outpaintSourceIssueOf(bareBoard, false)).includes("原因码"), "0.9.3 ①：兜底句把「服务端没给原因码」这件事说出来，而不是替服务端猜原因（旧钉要求自带原图名，已按裁定 7 撤掉）");
		eq(api.outpaintSourceIssueOf({ ...bareBoard, sourceUrl: "/comfyui/outpaint/source?ticket=x" }, false), "", "0.9.2 ④ 前置：URL 铸出来了就不多嘴");
		eq(api.outpaintSourceIssueOf({ status: "error", source: null, sourceUrl: "" }, false), "", "error 态另有服务端那句真话（t51），这里不重复");
		eq(api.outpaintSourceIssueOf(bareBoard, true), "", "srcBroken（图读失败）走 t51 那一行，不叠加两句");
		eq(api.outpaintSourceIssueOf(null, false), "", "board 还没回来时不讲话");
	}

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
	eq(api.OUTPAINT_FORM_FRAME_EDGES, ["left", "top", "right", "bottom", "corner", "cornerTL"], "0.9.2 ⑥：尺寸框六枚手柄（左 / 上 / 右 / 下 / 右下角 / 左上角）—— 真机第 ⑥ 条只有右和下能动");
	ok(api.OUTPAINT_FORM_FRAME_EDGES.includes("left") && api.OUTPAINT_FORM_FRAME_EDGES.includes("top") && api.OUTPAINT_FORM_FRAME_EDGES.includes("cornerTL"), "0.9.2 ⑥：左边、上边、左上角都在册（少一枚就退回「只能拖右下」那条毛病）");
	/* 0.9.2 ⑤：fit 只在首载 / 复位那一趟算一次。右边距 50→800 让画布长边变长，fit 若跟着重算，
	   肉眼看到的原图就「随参数缩小」（真机第 ⑤ 条）。锁进首载那次的 fit ⇒ 原图块尺寸不动，只有内容区变大。 */
	const wideDraft = draftOf({ mode: "pixels", pads: { left: 100, right: 800, top: 20, bottom: 30 }, snap: 5 });
	const widePreview = api.outpaintPreviewOf(SOURCE_SIZE, wideDraft);
	ok(widePreview.canvas.width > bodyPreview.canvas.width, "0.9.2 ⑤ 前置：右边距拉到 800 之后画布确实变长（这正是会让 fit 重算的那种变化）");
	const unlockedWide = api.outpaintFrameGeomOf(widePreview, 260);
	ok(unlockedWide.fit < fitGeom.fit, "0.9.2 ⑤ 前置：不锁 fit 就是真机那个毛病 —— 画布一变长，fit 自己变小，原图跟着缩");
	const lockedWide = api.outpaintFrameGeomOf(widePreview, 260, fitGeom.fit);
	eq(lockedWide.fit, fitGeom.fit, "0.9.2 ⑤：把首载那次的 fit 传进去 ⇒ 四边 / 档位怎么变都不重算缩放系数");
	eq(lockedWide.source.width, fitGeom.source.width, "0.9.2 ⑤：原图块在屏上的像素宽不变（看得见的原图不跟着参数缩）");
	eq(lockedWide.source.height, fitGeom.source.height, "0.9.2 ⑤：原图像素高同理");
	ok(lockedWide.stage.width > unlockedWide.stage.width, "0.9.2 ⑤：变的是内容区（尺寸框随画布变大），不是整幅画面被缩小");
	eq(lockedWide.fit0, unlockedWide.fit, "0.9.2 ⑤：geom 仍带 fit0（按当前画布该用的那档）⇒ 复位 / 首载拿它重新起算");
	eq(unlockedWide.fit0, unlockedWide.fit, "0.9.2 ⑤：不传 fitLock 时 fit 就是 fit0（首载与复位走的就是这条路）");
	/* 0.9.2 ⑩：原图越出画布的那几块用斜纹阴影表达，不再靠 stage 的 overflow 把整块原图裁没。 */
	const cropVg0 = api.outpaintViewGeomOf(cropGeom, 1);
	const shadesOut = api.outpaintCropShadesOf(cropVg0);
	ok(shadesOut.length > 0, "0.9.2 ⑩：左边距为负（原图比画布宽）⇒ 越界那几块要画出阴影，而不是把原图整块裁掉");
	ok(shadesOut.some((sh) => sh.edge === "left" || sh.edge === "right"), "0.9.2 ⑩：横向越界至少报出一条（左或右）");
	ok(shadesOut.every((sh) => sh.width > 0 && sh.height > 0), "0.9.2 ⑩：每条阴影都是实矩形（零宽零高等于没画）");
	eq(api.outpaintCropShadesOf(api.outpaintViewGeomOf(api.outpaintFrameGeomOf(bodyPreview, 260), 1)), [], "0.9.2 ⑩：原图完全落在画布内时一条都不画（不许凭空多图层）");
	eq(api.outpaintCropShadesOf(null), [], "0.9.2 ⑩：没有几何就返回空数组（卡片不崩）");
	ok(Number(api.OUTPAINT_FORM_GHOST_OPACITY) <= 0.5, "验收 5：框外/被裁部分的不透明度 ≤0.5（用 ghost 层 + 尺寸框裁剪表达）");
	ok(Number(api.OUTPAINT_FORM_HIT_PX) >= 16, "验收 2：手柄命中区 ≥16px");

	/* ===== 0.9.1 需求②-二/三/四/六 + ① · 画布视角换算 / 手动输入吸附 / 真原图 ghost / 开发模式 =====
	   这一段仍然只做纯换算：视角三值（zoom / panX / panY）怎么变都不许碰扩图几何，
	   几何仍然只有 outpaintPreviewOf 一份（上面 t5 那组已经钉死）。 */
	// 1) 放大 / 缩小：只动 zoom，两头有闸。
	eq(api.outpaintZoomStepOf(1, 1), 1.25, "放大一档 = ×1.25（八步到顶，键盘 +/− 同一个函数）");
	eq(api.outpaintZoomStepOf(1.25, -1), 1, "缩小一档 = ÷1.25（与放大严格互逆，复位不靠累计误差）");
	eq(api.outpaintZoomStepOf(api.OUTPAINT_FORM_ZOOM_MAX, 1), api.OUTPAINT_FORM_ZOOM_MAX, "顶到上限不再往上（画布不会被拖成像素泥）");
	eq(api.outpaintZoomStepOf(api.OUTPAINT_FORM_ZOOM_MIN, -1), api.OUTPAINT_FORM_ZOOM_MIN, "跌到下限不再往下（整张画布边界仍然看得见）");
	eq(api.outpaintZoomStepOf(2, 0), 2, "方向不是数就原地不动（键盘事件里没有第三态）");
	eq(api.outpaintZoomStepOf("nope", 1), api.OUTPAINT_FORM_ZOOM_STEP, "传进来不是数 → 当 1 起步，不 NaN");

	// 2) 视角层几何：把已经按 fit 缩过的 geom 再按 zoom 放大一档；zoom=1 必须逐值恒等 geom。
	const vg1 = api.outpaintViewGeomOf(fitGeom, 1);
	const vg2 = api.outpaintViewGeomOf(fitGeom, 2);
	eq(api.outpaintViewGeomOf(null, 2), null, "没有预览几何时视角层返回 null（卡片不崩）");
	eq(vg1.stage.width, fitGeom.stage.width, "zoom=1：尺寸框宽度恒等 0.9.0 那份几何（复位视角 = 原来的画法，不是另一套新几何）");
	eq(vg1.stage.height, fitGeom.stage.height, "zoom=1：高度同样恒等");
	eq(vg1.sourceInStage.left, fitGeom.source.left, "zoom=1：原图块 left 恒等 geom.source（stage 坐标系里的同一块）");
	eq(vg1.sourceInStage.top, fitGeom.source.top, "zoom=1：原图块 top 恒等");
	eq(vg1.sourceInStage.width, fitGeom.source.width, "zoom=1：原图块宽恒等");
	eq(vg1.sourceInStage.height, fitGeom.source.height, "zoom=1：原图块高恒等");
	eq(vg2.stage.width, fitGeom.stage.width * 2, "放大一档：尺寸框等比放大（需求②-二「等比缩放画布内图像」）");
	eq(vg2.stage.height, fitGeom.stage.height * 2, "…高度同一档，不成椭圆");
	eq(vg2.sourceInStage.width, fitGeom.source.width * 2, "…原图块也跟着放大（图与框永远同一系数）");
	eq(vg2.sourceInStage.left, fitGeom.source.left * 2, "…原图块的落位也放大，不是只把图变大");
	eq(vg2.ghost.left, vg2.stage.left + vg2.sourceInStage.left, "ghost（frame 坐标系）与 stage 内那块是同一个矩形，只是坐标系不同");
	eq(vg2.ghost.width, vg2.sourceInStage.width, "…两块尺寸一致（一套数字，画两处）");
	eq(vg2.view.width, vg2.frame.width, "视角层尺寸 = frame 那块（平移钳位与居中都按它算）");
	eq(vg2.scale, fitGeom.fit * 2, "scale = fit × zoom = 每 1 模型像素的屏幕像素 ⇒ 拖拽位移除的是它，不是 fit（否则越放大拖得越快）");
	eq(vg2.scale / vg1.scale, 2, "缩放系数随 zoom 线性走（网格与图同步，靠的是同一个 zoom）");

	// 3) 平移钳位：内容比视口小就钉回 0（配合 50% 居中），大才允许拖、且有边界。
	eq(api.outpaintPanClampOf({ x: 999, y: -999 }, { width: 520, height: 356 }, { width: 400, height: 300 }).x, 60, "内容比视口宽 → 最多拖到 (520−400)/2 = 60px（不许把内容整块拖出视野）");
	eq(api.outpaintPanClampOf({ x: 999, y: -999 }, { width: 520, height: 356 }, { width: 400, height: 300 }).y, -28, "…纵向钳到 (356−300)/2 = ±28px（往反方向拖也只到那一格，符号跟着拖的方向走）");
	eq(api.outpaintPanClampOf({ x: -999, y: 999 }, { width: 520, height: 356 }, { width: 400, height: 300 }).x, -60, "另一边对称");
	eq(api.outpaintPanClampOf({ x: 30, y: -10 }, { width: 520, height: 356 }, { width: 400, height: 300 }), { x: 30, y: -10 }, "窗口内的平移原样保留（不越钳不吸）");
	/* 0.9.2 ③（真机③）：内容比视口小不再钉回 0 —— 真机现场就是 fit 把内容压到 260、视口约 720×320，
	   于是每张卡都被这一钉按死：拖空白位移 0px。现在能自由放，底线是这一轴至少留 48px 在画面里。 */
	eq(api.outpaintPanClampOf({ x: 50, y: 50 }, { width: 200, height: 150 }, { width: 400, height: 300 }), { x: 50, y: 50 }, "0.9.2 ③：内容比视口小 → 平移原样保留（0.9.1 在这里钉 0，真机就是「拖空白没反应」）");
	eq(api.outpaintPanClampOf({ x: 120, y: -80 }, { width: 260, height: 260 }, { width: 720, height: 320 }), { x: 120, y: -80 }, "0.9.2 ③：真机那组数（内容 260、视口 720×320）拖 +120/−80 就真位移 +120/−80（T1 §0 探针 0px 那条从此翻案）");
	eq(api.outpaintPanClampOf({ x: 99999, y: 99999 }, { width: 260, height: 260 }, { width: 720, height: 320 }), { x: (720 - 260) / 2 + 260 - api.OUTPAINT_FORM_PAN_KEEP_PX, y: (320 - 260) / 2 + 260 - api.OUTPAINT_FORM_PAN_KEEP_PX }, "0.9.2 ③：往死里拖也有底线 —— 留 OUTPAINT_FORM_PAN_KEEP_PX 像素在视野里，不许整块推出去");
	ok(api.OUTPAINT_FORM_PAN_KEEP_PX >= 48, "0.9.2 ③：底线像素数是个明写的常量（不许悄悄缩成 0 变成自由平移）");
	eq(api.outpaintPanClampOf({ x: 30, y: 30 }, { width: 520, height: 356 }, null), { x: 0, y: 0 }, "拿不到视口实测（夹具那种假 DOM）→ 不 NaN，退化成居中");
	eq(api.outpaintPanClampOf({ x: NaN, y: undefined }, { width: 520, height: 356 }, { width: 400, height: 300 }), { x: 0, y: 0 }, "平移值不是数 → 归 0，不写 NaNpx 进 transform");

	// 4) 网格随视角缩放（需求②-二）：格距 = 基准 × zoom，深浅两套主题都靠恒定深灰底 + 半透明白线。
	eq(api.outpaintGridBackgroundOf(1).backgroundSize, "20px 20px, 100px 100px", "zoom=1：细格 20px、粗格每 5 格一条（视口里读得出这是多大的画布）");
	eq(api.outpaintGridBackgroundOf(2).backgroundSize, "40px 40px, 200px 200px", "放大一档格距也翻倍 ⇒ 网格与图是同一个 zoom，不脱节");
	eq(api.outpaintGridBackgroundOf(0.1).backgroundSize, "4px 4px, 20px 20px", "缩到极小也不糊成一团灰（格距下限 4px）");
	ok(api.outpaintGridBackgroundOf(1).backgroundImage.includes("linear-gradient"), "网格走 backgroundImage，不额外起一层 DOM");
	ok(api.outpaintGridBackgroundOf(1).backgroundImage.includes("rgba(255,255,255,"), "网格线是半透明白 ⇒ 压在恒定深灰底上，浅色主题也仍是深灰画布（不再白底）");
	eq(api.OUTPAINT_FORM_CANVAS_BG, "rgb(52,52,52)", "画布底色是写死的中性深灰，不是主题别名（浅色主题下的 bg 别名几乎是白的，正是需求②-二那一头）");
	ok(Number(api.OUTPAINT_FORM_VIEWPORT_H) >= 240, "画布视口有确定高度（固定高 + overflow:hidden 才是「窗口」，超出靠平移看）");

	// 5) 手动输入也吃「像素吸附」（需求②-六）：与拖拽同一个 outpaintSnapStepOf，snap=0 不吸。
	/* 0.9.3 ⑩：输入框的提交口径改成「先夹进 padWindow，再只把贴原图边的小值归零」。
	   旧钉（0.9.1 验收 6）是「吸到最近格点」：123→125、122→120、−7→−5、2999@20→3000、
	   2995@窗上限 2990→2980（退到不超过上限的最大格点）。这五条按新口径逐条改写并留在原处，
	   用户投诉的「打 100 被夹成别的数」正是这套格点造成的（裁定 4）。 */
	eq(api.outpaintInputPadOf(123, 5, { min: -3000, max: 3000 }, 0), 123, "0.9.3 ⑩：四边输入 123 + 吸附 5 → 原样 123（旧钉 125：向上吸格已删）");
	eq(api.outpaintInputPadOf(122, 5, { min: -3000, max: 3000 }, 0), 122, "0.9.3 ⑩：122 保留（旧钉 120：向下吸格已删）");
	eq(api.outpaintInputPadOf(123, 0, { min: -3000, max: 3000 }, 0), 123, "snap=0 不吸附（验收 6 的后半句不变）");
	eq(api.outpaintInputPadOf(-7, 5, { min: -3000, max: 3000 }, 0), -7, "0.9.3 ⑩：向内裁的 −7 保留（旧钉 −5；只有严格小于阈值的才当贴边归零）");
	eq(api.outpaintInputPadOf(-4, 5, { min: -3000, max: 3000 }, 0), 0, "0.9.3 ⑩：−4 的绝对值小于阈值 ⇒ 视作贴在原图边上，归零");
	eq(api.outpaintInputPadOf("", 5, { min: -3000, max: 3000 }, 42), 42, "输入框被清空 → 沿用自己旧值，不会一次清空就把这一边归零");
	eq(api.outpaintInputPadOf("   ", 5, { min: -3000, max: 3000 }, 42), 42, "只留空格也算清空（Number(\"   \") === 0 是有限数，这一支只能自己挡）");
	eq(api.outpaintInputPadOf(null, 5, { min: -3000, max: 3000 }, 42), 42, "null 同样原样不动");
	eq(api.outpaintInputPadOf("abc", 20, { min: -3000, max: 3000 }, 42), 42, "不是数就不动（不让一个坏字符变成 0 混进提交 body）");
	eq(api.outpaintInputPadOf(99999, 0, null, 0), 3000, "board 没给 padRule 时退 ±PAD_ABS 硬闸（R1 那条不变）");
	eq(api.outpaintInputPadOf(-100, 0, { min: 0, max: 3000 }, 0), 0, "direction 档的窗口比 ±3000 更紧 ⇒ 夹到窗口下限（卡片不猜，服务端 422 才是真相）");
	eq(api.outpaintInputPadOf(2999, 20, { min: -3000, max: 3000 }, 0), 2999, "0.9.3 ⑩：2999 在窗内就保留 2999（旧钉 3000：不许把用户的数折到格点上）");
	eq(api.outpaintInputPadOf(2995, 20, { min: -3000, max: 2990 }, 0), 2990, "0.9.3 ⑩：越窗就夹到窗口上限 2990 本身（旧钉 2980 = 还要再退一格，已删）");
	eq(api.outpaintInputPadOf(100, 5, { min: -3000, max: 3000 }, 0), 100, "0.9.3 ⑩ 真机口径：打 100 就留 100（用户投诉的那一条）");
	/* 0.9.3 ⑩（真机⑩ / 裁定 4）：目标宽高的【输入框】不再被「像素吸附」折格 —— 旧钉的
	   1002→1000、1003→1005、4095@20→4080 三条全部改写：存进去的就是用户打的整数。
	   吸附并没有消失，它挪回它本来该在的地方：目标画布的 ceil（outpaintSnapCeilOf 那一条，逐值没动），
	   所以下面补两条钉：填 1002 而 snap=5 ⇒ 框里/读数上的画布是 1005，输入框仍是 1002。 */
	eq(api.outpaintInputSideOf(99999, 0), 4096, "目标宽/高输入仍夹 64–4096（R1 不放松）");
	eq(api.outpaintInputSideOf(1, 0), 64, "…下限 64 同样守住");
	eq(api.outpaintInputSideOf(1002, 5), 1002, "0.9.3 ⑩：1002 原样存（旧钉 1000 = 就近吸格，已删）");
	eq(api.outpaintInputSideOf(1003, 5), 1003, "0.9.3 ⑩：1003 原样存（旧钉 1005）");
	eq(api.outpaintInputSideOf(1002, 5), api.outpaintResIntOf(1002), "0.9.3 ⑩：输入这一层只剩夹取（outpaintResIntOf），不再调吸附口径");
	eq(api.outpaintInputSideOf(4095, 20), 4095, "0.9.3 ⑩：4095 在窗内就保留（旧钉 4080 = 越格退回，已删）");
	eq(api.outpaintInputSideOf(1000, 0), 1000, "目标分辨率 snap=0 不吸（也不动）");
	{
		const resSnapDraft = draftOf({ mode: "resolution", width: 1002, height: 703, snap: 5 });
		const resSnapPreview = api.outpaintPreviewOf(SOURCE_SIZE, resSnapDraft);
		eq([resSnapPreview.canvas.width, resSnapPreview.canvas.height], [1005, 705], "0.9.3 ⑩：吸附仍然作用于【目标画布】那侧 —— outpaintSnapCeilOf 对 1002×703 向上取到 1005×705（口径逐值没动）");
		eq(api.outpaintSnapCeilOf(1002, 703, 5, 4096), { width: 1005, height: 705, snapped: true }, "0.9.3 ⑩：ceil 吸附的旧真值原样保留（1002→1005 / 703→705），证明这次只改了输入那一层");
	}
	/* 0.9.3 ⑩（裁定 4）：提交时的吸附只剩「贴边归零」—— 123 配 snap=5 不再被折到 125。
	   旧钉三处（框里 125 / 画布 800+125+right / body 125）整体改写为 123，
	   并补一条 3 配 snap=5 → 0（这才叫吸附：把贴在原图边上的碎屑清成 0，不是把整数折格点）。 */
	const snappedDraft = { ...bodyDraft, mode: "pixels", snap: 5, pads: { ...bodyDraft.pads, left: api.outpaintInputPadOf(123, 5, { min: -3000, max: 3000 }, bodyDraft.pads.left) } };
	eq(snappedDraft.pads.left, 123, "0.9.3 ⑩：输入框写回的就是用户打的那个数（旧钉 125 = 折到 5 的格点，已删）");
	eq(api.outpaintPreviewOf(SOURCE_SIZE, snappedDraft).canvas.width, 800 + 123 + bodyDraft.pads.right, "0.9.3 ⑩：预览画布 = 原图 + 这一份四边（框里/预览/body 三处仍是同一份数）");
	eq(api.outpaintRunBodyOf(target, snappedDraft, SOURCE_SIZE).padsPx.left, 123, "0.9.3 ⑩：提交 body 的 padsPx.left 也是 123（三处一致这件事没因为去掉折格而松动）");
	eq(api.outpaintInputPadOf(3, 5, { min: -3000, max: 3000 }, 0), 0, "0.9.3 ⑩：比吸附阈值还小的四边 → 归 0（贴在原图边上就当没有外扩）");
	eq(api.outpaintInputPadOf(-3, 5, { min: -3000, max: 3000 }, 0), 0, "…向内裁那一侧同理：−3 配 snap=5 归 0（符号不参与折格）");

	// 6) 视角三值不进 body（需求②-二最后一句：＋/－ 与复位不发任何扩图参数）。
	const viewBody = api.outpaintRunBodyOf(target, { ...bodyDraft, zoom: 3, panX: 120, panY: -40 }, SOURCE_SIZE);
	ok(!["zoom", "panX", "panY", "pan", "view", "viewport"].some((key) => Object.prototype.hasOwnProperty.call(viewBody, key)), "视角键即使混进 draft 也不会进 body（outpaintRunBodyOf 只发白名单字段）");
	eq(viewBody.padsPx, api.outpaintRunBodyOf(target, bodyDraft, SOURCE_SIZE).padsPx, "改视角不改四边（body 逐键一致）");
	eq(viewBody.scale, api.outpaintRunBodyOf(target, bodyDraft, SOURCE_SIZE).scale, "改视角也不改原图缩放（scale 只由 t5 那个右下角手柄/slider 动）");

	// 7) 方向标识的纯换算（需求②-九的数据源，卡片先在状态行/单独一行用它）。
	eq(api.outpaintDirectionOf({ left: 0, right: 0, top: 0, bottom: 160 }), "下", "单边外扩报出方向（正是 t1 §4-R1 的发病形状：恰有一条边非 0）");
	eq(api.outpaintDirectionCountOf({ left: 0, right: 0, top: 0, bottom: 160 }), 1, "并且数得清是一条边（卡片据此提示裁剪框会退化）");
	eq(api.outpaintDirectionOf({ left: 120, right: 0, top: 0, bottom: 160 }), "下左", "两条边按 上/下/左/右 的固定顺序报（不随键序变）");
	eq(api.outpaintDirectionCountOf({ left: 120, right: 0, top: 0, bottom: 160 }), 2, "两条边 ⇒ 不是那条退化形状，不额外吓用户");
	eq(api.outpaintDirectionOf({ left: 0, right: 0, top: 0, bottom: 0 }), "", "全 0 没有方向");
	eq(api.outpaintDirectionOf({ left: -100, right: 0, top: 0, bottom: 0 }), "", "向内裁（负数）不算方向");
	eq(api.outpaintDirectionOf(null), "", "拿不到四边时返回空串，不报错");

	// 8) 真原图（需求②-三）：ghost 层与 stage 里那块共用同一张签名票。
	const ghostProps = api.outpaintSourceGhostPropsOf("/comfyui/outpaint/source?ticket=t9", { left: 27, top: 5, width: 219, height: 164 });
	eq(ghostProps.src, "/comfyui/outpaint/source?ticket=t9", "ghost 里挂的是 board.sourceUrl 原样那份（服务端签名，卡片不另签第二张）");
	eq(ghostProps["data-outpaint-source-ghost-img"], "true", "ghost 里的 <img> 有可点名的标记");
	eq(ghostProps.alt, "原图整块", "ghost 有 alt（读屏与破图时说得清是什么）");
	eq(ghostProps.style.width, "219px", "ghost 尺寸来自调用点给的 vg.ghost ⇒ 随视角缩放");
	eq(ghostProps.style.pointerEvents, "none", "ghost 不抢 t5 的拖拽手势（层序在最底，但指针也不接）");
	eq(ghostProps.style.objectFit, "fill", "ghost 里的图按框铺满（与 stage 里那块同一口径，不保持比例留白）");
	ok(ghostProps.style.opacity === undefined, "图片自己不另设透明度：淡出仍由外层 OUTPAINT_FORM_GHOST_OPACITY（≤0.5 那条闸）统一压");
	eq(ghostProps.onDragStart({ preventDefault() {}, stopPropagation() {} }), false, "ghost 的图也不可被 HTML5 拖走（与 t47 那轮同一处理）");
	eq(api.outpaintSourceGhostPropsOf("", { width: 10, height: 10 }), null, "签名失败（sourceUrl 空）时不挂 <img>：留尺寸正确的占位块，不白屏不破图");
	eq(api.outpaintSourceGhostPropsOf("/x", { width: 0, height: 10 }), null, "框尺寸不合法就不挂（不写 0px 的图）");

	// 9) 开发模式旗标（需求②-①）：说明句 / notes / 视角 debug 读数默认不显示。
	eq(api.outpaintFormDevModeOf({ debug: true }), true, "debug=true → 开发模式");
	eq(api.outpaintFormDevModeOf({ debug: "1" }), true, "「1」也认（与 preview 旗标同一组词表 OUTPAINT_FORM_FLAG_TRUE_WORDS）");
	eq(api.outpaintFormDevModeOf({ debug: " ON " }), true, "大小写与空白不敏感");
	eq(api.outpaintFormDevModeOf({ debug: "off" }), false, "off 不算开发模式");
	eq(api.outpaintFormDevModeOf({ preview: true }), false, "只有 preview 不等于开发模式（两枚旗标各管各的）");
	eq(api.outpaintFormDevModeOf(null), false, "没有参数不报错（默认隐藏解释句）");

	/* ============ 0.9.1 需求②-六/七/八/九 + 需求③：控件表与画廊的现算对拍 ============ */
	// ③ 按钮三态：唯一判定入口的四格真值表。没被用户动过的时候，无论选没选中都必须是 idle
	//    ⇒ 开卡那一刻没有任何一格带描边/实心（初始态 === 非激活态，合同第 3 条）。
	eq(api.outpaintButtonStateOf(false, false), "idle", "三态①：没动过 + 未选中 ⇒ idle");
	eq(api.outpaintButtonStateOf(false, true), "idle", "三态②：没动过 + 是当前默认那格 ⇒ 仍然 idle（开局不高亮就是这条）");
	eq(api.outpaintButtonStateOf(true, false), "idle", "三态③：这一族被动过、但选的不是这格 ⇒ idle");
	eq(api.outpaintButtonStateOf(true, true), "active", "三态④：动过且选中的就是这格 ⇒ active（实心那身）");
	eq(api.outpaintEngagedOf("9:16", "9:16"), false, "三态：值还是开局那份 ⇒ 不算被动过");
	eq(api.outpaintEngagedOf("4:5", "9:16"), true, "三态：值离开开局那份 ⇒ 算被动过");
	// ①② 行 → 档那张表必须仍是既有四档，且线上仍只有三个词（表漂了就会被 wire 映射或 body 族别抓出来）。
	const rowKeys = Object.keys(api.OUTPAINT_FORM_ROW_MODE);
	eq(rowKeys, ["pads", "ratios", "ratio", "resolution"], "②-六) 四行各自对应一行模型（pads/ratios/ratio/resolution）");
	for (const row of rowKeys) {
		const uiMode = api.OUTPAINT_FORM_ROW_MODE[row];
		ok(api.OUTPAINT_FORM_WIRE_MODE[uiMode] !== undefined, `②-六) ROW_MODE.${row} = ${uiMode} 是既有 UI 档位（没有发明第五档）`);
		ok(["pixels", "ratio", "resolution"].includes(api.OUTPAINT_FORM_WIRE_MODE[uiMode]), `②-六) ${row} 行改完之后线上 mode 仍是三词之一（wire 映射只有一份）`);
		const rowDraft = draftOf({
			mode: uiMode,
			pads: { left: 100, right: 50, top: 20, bottom: 30 },
			ratios: { left: 0.25, right: 0.1, top: 0.1, bottom: 0.1 },
			ratio: "4:5",
			mp: 2,
			width: 1200,
			height: 900,
		});
		const rowBody = api.outpaintRunBodyOf(target, rowDraft, SOURCE_SIZE);
		for (const key of Object.keys(rowBody)) ok(kernel.OUTPAINT_RUN_FIELDS.includes(key), `②-六) ${row} 行的 body 字段 ${key} 在内核白名单里`);
		eq(rowBody.mode, api.OUTPAINT_FORM_WIRE_MODE[uiMode], `②-六) ${row} 行 → 线上 mode=${rowBody.mode}`);
		if (row === "pads") {
			eq(rowBody.padsPx, { left: 100, right: 50, top: 20, bottom: 30 }, "②-六) 固定像素行发 padsPx（语义与 0.9.0 一致）");
			ok(rowBody.ratios === undefined && rowBody.width === undefined, "②-六) 固定像素行不带 ratios/width（别族字段不进 body）");
		}
		if (row === "ratios") {
			/* 0.9.3 ④/裁定 8：「固定比例」不再是一条独立的参数族 —— 它是同一份整数 pads 的百分比视图。
			   旧钉（0.9.1/0.9.2 ②-六）要求这一行发 ratios {left:0.25,…} 且【不带】padsPx，已整体反转。 */
			eq(rowBody.padsPx, { left: 100, right: 50, top: 20, bottom: 30 }, "0.9.3 ④：固定比例行发的就是同一份 padsPx（两行是同一套几何的两个显示，不是两份真源）");
			ok(!("ratios" in rowBody) && rowBody.ratio === undefined, "0.9.3 ④：这一行不再发 ratios（旧钉「不带 padsPx」反过来钉：不得出现 ratios 这条来路）");
		}
		if (row === "ratio") {
			eq(rowBody.ratio, "4:5", "②-六) 目标比例行发 ratio");
			eq(rowBody.mp, 2, "②-六) 目标比例行带 mp（Captain 裁定 #1：MP 只在这一行）");
			ok(rowBody.padsPx === undefined && rowBody.width === undefined, "②-六) 目标比例行不带 padsPx/width");
		}
		if (row === "resolution") {
			eq(rowBody.width, 1200, "②-六) 目标分辨率行发 width");
			eq(rowBody.height, 900, "②-六) 目标分辨率行发 height");
			ok(rowBody.padsPx === undefined && rowBody.ratio === undefined, "②-六) 目标分辨率行不带 padsPx/ratio");
		}
	}
	// ② 占位联动：别的行显示的占位 = 按「当前生效档」现算的等效值（outpaintEquivalentOf 那一份）。
	// 这里现算两遍：先在固定像素档，再把生效档切到目标分辨率（就是改那两格会发生的事），
	// 另一行的占位必须跟着变 —— 因为两份等效值都从同一份 preview 推出来，没有第二套口径。
	const linkPx = draftOf({ mode: "pixels", pads: { left: 100, right: 100, top: 50, bottom: 50 } });
	const linkPxPreview = api.outpaintPreviewOf(SOURCE_SIZE, linkPx, { padRule: null, limits: null });
	const linkPxEq = api.outpaintEquivalentOf(linkPxPreview, linkPx);
	eq(linkPxEq.canvas.width, 1000, "②-二) 固定像素档：画布 = 原图 800 + 左右各 100（目标分辨率行的占位就是这个宽）");
	eq(linkPxEq.canvas.height, 700, "②-二) 同上一条的高（600 + 上下各 50）");
	ok(typeof linkPxEq.ratioToken === "string" && linkPxEq.ratioToken !== "", "②-二) 固定像素档也给得出等效比例 token（目标比例那行的占位有数）");
	const linkRes = { ...linkPx, mode: "resolution", width: 1200, height: 900 };
	const linkResPreview = api.outpaintPreviewOf(SOURCE_SIZE, linkRes, { padRule: null, limits: null });
	const linkResEq = api.outpaintEquivalentOf(linkResPreview, linkRes);
	eq(linkResEq.pads.left, 200, "②-二) 切到目标分辨率 1200×900 后，固定像素行的占位当场变成 (1200−800)/2 = 200");
	eq(linkResEq.pads.top, 150, "②-二) 上下同理 (900−600)/2 = 150");
	eq(linkResEq.canvas.width, 1200, "②-二) 生效档自己的读数就是它自己的数（不是另一档的等效值）");
	ok(linkPxEq.pads.left !== linkResEq.pads.left, "②-二) 两次等效值确实不同 ⇒ 「改一行、其他行的占位跟着变」不是文案，是同一份 preview 推出来的");
	// 目标分辨率行的输入口径：只夹取，不吸附（0.9.3 ⑩ 改写；旧钉 1202→1200 / 1203→1205 已删）。
	eq(api.outpaintInputSideOf(1202, 0), 1202, "②-六) snap=0 ⇒ 目标边长不吸（合同：snap=0 不吸附）");
	eq(api.outpaintInputSideOf(1202, 5), 1202, "0.9.3 ⑩：snap=5 也不吸输入值（旧钉 1200，已删；吸附在画布那侧，见上面那段）");
	eq(api.outpaintInputSideOf(1203, 5), 1203, "0.9.3 ⑩：1203 同理原样（旧钉 1205）");
	eq(api.outpaintInputSideOf(99999, 0), 4096, "②-六) 夹取仍在 64–4096 里（R1 不放松）");
	// ⑥⑦ 内联画廊：数据只从回执清洗出来 —— 去重 / 保序 / 截断 / 步骤图归属 / 取不到的步骤 / 只有步骤图的回执。
	eq(api.outpaintGalleryFilesOf(["a.png", "", "   ", "a.png", null, 7, " b.png "]), ["a.png", "b.png"], "⑥ 画廊清单：非字符串/空/纯空白丢掉，重复丢掉，两端空白 trim，顺序照回执");
	eq(api.outpaintGalleryFilesOf(null), [], "⑥ 回执没有 files ⇒ 空清单（空态由渲染分支说人话，不是 undefined）");
	eq(api.outpaintGalleryFilesOf(undefined, 3), [], "⑥ undefined 也不崩");
	eq(api.outpaintGalleryFilesOf(Array.from({ length: 20 }, (_, i) => `f${i}.png`)).length, api.OUTPAINT_FORM_GALLERY_MAX, `⑥ 超过上限截断（上限 ${api.OUTPAINT_FORM_GALLERY_MAX}）`);
	eq(api.outpaintGalleryFilesOf(Array.from({ length: 20 }, (_, i) => `f${i}.png`), 3).length, 3, "⑥ 可传更小的上限（窄区域/测试用）");
	eq(api.outpaintGalleryNameOf("C:\\w\\out\\ComfyUI_00001_.png"), "ComfyUI_00001_.png", "⑥ 文件名：Windows 分隔符认得（回执是服务端 join 出来的绝对路径）");
	eq(api.outpaintGalleryNameOf("/tmp/w/out/a.png"), "a.png", "⑥ 文件名：POSIX 分隔符也认得");
	eq(api.outpaintGalleryNameOf(""), "", "⑥ 空路径给空名，不抛");
	eq(api.outpaintGalleryStepOf("/tmp/sid/outpaint-debug/dshdbg-boardMask-1-x.png", []), { step: "boardMask", label: "步骤 boardMask", note: "" }, "⑦ 步骤图：清单缺席时从落盘名前缀认步骤（lib/runtime.js 的 saveOutpaintDebugImage 命名）");
	eq(api.outpaintGalleryStepOf("C:\\w\\ComfyUI_00002_.png", []), null, "⑦ 普通产物不当步骤图（不会被标成步骤）");
	eq(api.outpaintGalleryStepOf("/tmp/sid/outpaint-debug/mystery.png", []), { step: "", label: "步骤图", note: "" }, "⑦ 在 debug 目录里但名字认不出步骤 ⇒ 仍标「步骤图」，不硬编一个假步骤名");
	eq(api.outpaintGalleryStepOf("/tmp/outpaint-debug/dshdbg-notastep-1-x.png", []), { step: "", label: "步骤图", note: "" }, "⑦ 前缀后面那段不在八个步骤键里 ⇒ 也不硬报（服务端加新步骤时界面不会说谎）");
	eq(api.outpaintGalleryStepOf("/tmp/s2/x.png", [{ step: "crop", label: "③ 画板遮罩裁剪出的模型输入框", path: "/tmp/s2/x.png", note: "" }]), { step: "crop", label: "③ 画板遮罩裁剪出的模型输入框", note: "" }, "⑦ 回执给了结构化清单就用回执的中文标签（不在客户端另抄一份标签表）");
	ok(api.OUTPAINT_FORM_DEBUG_STEP_KEYS.length === 8 && api.OUTPAINT_FORM_DEBUG_STEP_KEYS.includes("modelRef"), "⑦ 八个步骤键钉在客户端（与 lib/outpaint.js 那份对齐，漂了就红）");
	eq(api.outpaintGalleryMissingStepsOf([{ step: "decoded", label: "⑦ 解码回像素", path: null, note: "这一步的中间图取回来失败：404" }, { step: "crop", path: "/tmp/y.png" }]), [{ step: "decoded", label: "⑦ 解码回像素", note: "这一步的中间图取回来失败：404" }], "⑥/⑦ 取回失败的步骤单独列（照实说，不画破图），有图的步骤不进这份");
	eq(api.outpaintGalleryMissingStepsOf(null), [], "⑥ 没有 debugFiles 时缺失清单是空数组（不是 undefined）");
	eq(api.outpaintGalleryStateOf({ files: ["a.png", "b.png"], debugFiles: [{ step: "crop", label: "L", path: "c.png" }] }), { files: ["a.png", "b.png"], debugFiles: [{ step: "crop", label: "L", path: "c.png" }], error: "" }, "⑥ 回执正常 ⇒ files/debugFiles 原样清洗进来，error 空");
	eq(api.outpaintGalleryStateOf({ files: [], debugFiles: [{ step: "crop", label: "L", path: "c.png" }] }).files, ["c.png"], "⑦ 只有 debug 产物（跑图失败但探针已落地）时步骤图兜底进画廊 —— 合同「debug 产物存在时展示步骤图」");
	eq(api.outpaintGalleryStateOf({}), { files: [], debugFiles: [], error: "" }, "⑥ 什么字段都没有的回执 ⇒ 三份都空、不崩（渲染分支给空态）");
	eq(api.outpaintGalleryStateOf(null).files, [], "⑥ 回执为 null 也不崩（提交失败路径喂的就是这种）");
	// ⑥/⑦ 加了画廊与行模型之后，提交语义一个字没多：单边外扩那份 body 仍只有四边。
	const galleryBody = api.outpaintRunBodyOf(target, draftOf({ mode: "pixels", pads: { left: 40, right: 0, top: 0, bottom: 160 } }), SOURCE_SIZE);
	for (const key of Object.keys(galleryBody)) ok(kernel.OUTPAINT_RUN_FIELDS.includes(key), `⑥/⑦ body 字段 ${key} 仍在内核白名单里（没夹带界面状态）`);
	eq(galleryBody.padsPx, { left: 40, right: 0, top: 0, bottom: 160 }, "⑥/⑦ 单边外扩（recon §4-R1 的病例形状）仍按四边发，没被行模型改动");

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
