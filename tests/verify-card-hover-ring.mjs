#!/usr/bin/env node
/* tests/verify-card-hover-ring.mjs — 0.5.0 t3 需求③：工作流托盘卡片「悬停多出一圈」的回归钉
 *
 * 现场：设置页 → 工作流页签的卡片式托盘，鼠标悬停到卡片上时外圈多出一道边。
 * 来源不在 CSS（本文件里带 :hover 的 CSS 只有资产卡那一坨，且它只改 opacity），而在
 * client/index.js 的 WorkflowPanel.renderCard：卡片是内联 style，悬停态由 lift(name)
 * （hoverName === name 且没在被拖）判定。旧代码在 shadows 里对 lift 追加了一枚外扩落影
 * （旧 client/index.js:1932：shadows.push("0 6px 18px rgba(0,0,0,0.28)")），卡面图自带一圈
 * 玻璃边缘、托盘又是深色底 ⇒ 那层落影看过去就是"悬停多加的一圈框"。0.4.x t6 把静息态的
 * 描边/阴影清干净了，唯独漏了 hover 这一支。
 *
 * 0.5.0 t3 的改法：悬停什么都不画 —— 反馈只剩整卡上移 2px（translateY）＋容器底色与卡面图
 * 提亮（filter: brightness）。静息与悬停的外轮廓因此完全一致。
 *
 * 手法与其它 fixture 套件一致：直接从 client/index.js 切真源码，不求值、只钉文本形状。
 * 内联 style 的世界里，"目标选择器块"＝ renderCard 那段（卡片 div + 卡面 img）。
 * 钉三件事：① 那一块里 outline / 外扩 box-shadow ring token 绝迹；② 状态环（展开／高亮／
 * 拖放落点）没被顺手删；③ 悬停反馈还在（位移 + 提亮），别有人拿"删掉 hover"当修复。
 * 注释里的历史 token 不算数：断言前先把块注释剥掉，所以说明文字里可以再提那串旧值。
 *
 * 0.5.0 t10（OBS-A，qwen 在 t6 审查里发现）：上面那套切片只盖到 renderCard，同族但独立成块的
 * 「＋ 添加工作流」虚线瓦片（addCard，用 lift("__add__") 走同一套 hover 语言）在切片之外，
 * 那里还留着同一枚 0 6px 18px rgba(0,0,0,0.28) 外扩落影 ⇒ 悬停同样"多出一圈"。教训是切片式钉
 * 会漏掉切片之外的兄弟元素，所以这一轮补第 5 节：把 addCard 那块也钉住，并加一条全文件级的
 * token 绝迹断言（注释剥干净再查，历史说明里可以再提旧值）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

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

const CLIENT_SRC = readFileSync(join(import.meta.dirname, "..", "client", "index.js"), "utf8");
const sliceBetween = (startNeedle, endNeedle, what) => {
	const start = CLIENT_SRC.indexOf(startNeedle);
	ok(start >= 0, `${what}：起始锚点 ${JSON.stringify(startNeedle)} 还在 client/index.js 里`);
	const end = CLIENT_SRC.indexOf(endNeedle, start + 1);
	ok(end > start, `${what}：结束锚点 ${JSON.stringify(endNeedle)} 还在起始锚点之后`);
	return start >= 0 && end > start ? CLIENT_SRC.slice(start, end) : "";
};
const stripBlockComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, " ");
// t10：行注释里也会引用被删掉的旧 token（改动点就地留了证据），所以"绝迹"类断言前把行注释也剥掉。
// 先剥块注释再剥行注释；只对「不许出现」类断言用这个，presence 类断言仍用原文（钉的是代码本体的形状）。
const stripComments = (text) => stripBlockComments(text).replace(/\/\/[^\n]*/g, " ");

/* ---------- 0. renderCard 那块切得出来（锚点跟 panel_zh_order 套件用的是同两条） ---------- */
const CARD_CODE = sliceBetween("const renderCard = (entry, index) => {", "const addCard = h(", "renderCard 切片");
ok(CARD_CODE.length > 800, `renderCard 切片非空（实得 ${CARD_CODE.length} 字符）`);
const CODE = stripBlockComments(CARD_CODE);
ok(CODE.includes("const shadows = [];"), "卡片阴影仍是 shadows 数组汇总（改动没把这套机制换成别的）");
ok(CODE.includes('boxShadow: shadows.join(", ")'), "卡片 boxShadow 只由 shadows 汇总而来（不许再写死一枚外扩阴影）");

/* ---------- 1. 那一块里 outline / 外扩 ring token 绝迹（这就是被修掉的东西） ---------- */
ok(!CODE.includes("outline"), "renderCard 块内没有任何 outline（描边一律走内侧 box-shadow，外轮廓只属于卡面图）");
ok(!CODE.includes("0 6px 18px"), "renderCard 块内没有那枚 hover 落影 0 6px 18px rgba(0,0,0,0.28)（就是「悬停多出一圈」的现场元凶）");
ok(!CODE.includes("0 1px 3px rgba"), "renderCard 块内没有静息落影 token（t6 清掉的那层不许回来）");
ok(!/shadows\.push\("0 0 0 2px/.test(CODE), "renderCard 块内没有外侧 ring（0 0 0 2px 会在卡面图之外再套一圈）");
ok(!/shadows\.push\("0 \d/.test(CODE), "shadows 里没有任何外扩阴影（push 进去的只能是 inset 内侧标记）");
const pushes = [...CODE.matchAll(/shadows\.push\("([^"]*)"\)/g)].map((match) => match[1]);
eq(pushes.length, 3, "shadows 恰好三处 push：展开／高亮品牌环 + 拖放落点左右各一枚");
for (const value of pushes) ok(value.startsWith("inset "), `shadows.push 的每一项都必须是内侧标记（画在外侧就又是一圈）：${JSON.stringify(value)}`);
ok(!/lift\(entry\.name\)\)\s*shadows\.push/.test(CODE), "没有任何由 lift（悬停／拖起）触发的 shadows.push —— 悬停不画一圈");
ok(!/hoverName[\s\S]{0,160}shadows\.push/.test(CODE), "悬停状态（hoverName）不直接往 shadows 里加东西");

/* ---------- 2. 状态环没被顺手删：展开／高亮 2px 品牌环 + 拖放落点 ±2px ---------- */
ok(CODE.includes("inset 0 0 0 2px var(--dsw-alias-brand-primary)"), "展开／新卡高亮仍画 2px 品牌环（画在内侧）");
ok(/if \(opened \|\| highlight === entry\.name\)\s*shadows\.push\("inset 0 0 0 2px/.test(CODE), "品牌环只在 opened／highlight 这一支加");
ok(CODE.includes("inset 2px 0 0 0 var(--dsw-alias-brand-primary)") && CODE.includes("inset -2px 0 0 0 var(--dsw-alias-brand-primary)"), "拖放落点那对 ±2px 品牌条还在（拖拽期间的临时状态，不是静息描边）");

/* ---------- 3. 悬停反馈还在：位移 + 底色／卡面提亮 ---------- */
ok(/const lift = \(name\) => hoverName === name/.test(CLIENT_SRC), "hover 状态机还在（lift = hoverName === name 且没在被拖）");
ok(CARD_CODE.includes("onMouseEnter:") && CARD_CODE.includes("onMouseLeave:"), "卡片仍挂 onMouseEnter／onMouseLeave（别拿「删掉 hover」当修复）");
ok(/transform: `translateY\(\$\{lift\(entry\.name\) \? -2 : 0\}px\)/.test(CODE), "悬停仍有上移 2px 的位移反馈");
ok(/background: lift\(entry\.name\) \? "var\(--dsw-alias-bg-layer-2\)" : "var\(--dsw-alias-bg-layer-1\)"/.test(CODE), "悬停底色变亮一档（bg-layer-1 → bg-layer-2）");
ok(/filter: lift\(entry\.name\) \? "brightness\(1\./.test(CODE), "悬停时卡面图提亮（filter: brightness）—— 卡面图盖着底色，这层才是看得见的反馈");
ok(CODE.includes('transition: "transform 120ms ease, box-shadow 120ms ease"'), "过渡仍按 transform／box-shadow 走 120ms（t18 的钉子原样保留）");

/* ---------- 4. 全文件级：CSS 里也不许有 hover 描边（工作流卡以外的那份 CSS 只改 opacity） ---------- */
// 注释剥干净再查：t10 的改动点注释里点名了旧 token 与"别加描边"这件事，历史说明不该被判成回归。
const CLIENT_CODE = stripComments(CLIENT_SRC);
ok(!CLIENT_CODE.includes("outline"), "client/index.js 全文（注释剥掉后）没有任何 outline（宿主焦点环不在这里加，卡片描边只走内侧 box-shadow）");
ok(!CLIENT_CODE.includes("0 6px 18px"), "client/index.js 全文（注释剥掉后）再没有 0 6px 18px 那枚外扩落影 —— 托盘里所有卡与瓦片的 hover 都不画外扩圈（t3 修了卡片，t10 修了添加瓦片）");
ok(!/lift\([^)]*\)[\s\S]{0,40}"0 \d+px \d+px/.test(CLIENT_CODE), "没有任何由 lift（悬停／拖起）触发的外扩阴影字面量 —— 同族的第三处也别再冒出来");
const ASSET_CSS = sliceBetween("const ASSET_DELETE_CSS = `", "`;", "资产卡 CSS 字符串");
ok(!/[^-a-z]box-shadow/i.test(ASSET_CSS) && !ASSET_CSS.includes("outline"), "资产卡那段带 :hover 的 CSS 不带 box-shadow／outline（它只改 × 的 opacity）");

/* ---------- 5. 「＋ 添加工作流」虚线瓦片（0.5.0 t10 / OBS-A）：切片之外的兄弟元素也在钉子里 ---------- */
const ADD_CODE = sliceBetween("const addCard = h(", "const renderDrawer = (entry) => {", "addCard 切片");
ok(ADD_CODE.length > 300, `addCard 切片非空（实得 ${ADD_CODE.length} 字符）`);
const ADD = stripComments(ADD_CODE);
ok(!ADD.includes("0 6px 18px"), "addCard 里没有 0 6px 18px rgba(0,0,0,0.28)（OBS-A：与 renderCard 同一枚元凶，t3 的切片没盖到这里）");
ok(!/box-shadow|boxShadow/i.test(ADD), "addCard 里没有任何 boxShadow（静息与悬停外轮廓一致；那圈虚线 border 是它自己的静息样式，不算 hover 多出来的一圈）");
ok(!ADD.includes("outline"), "addCard 里没有 outline（不许拿描边当 hover 反馈）");
ok(/transform: lift\("__add__"\) \? "translateY\(-2px\)" : "none"/.test(ADD), "addCard 悬停仍上移 2px（跟卡片同一套位移语言）");
ok(/backgroundColor: lift\("__add__"\) \? "var\(--dsw-alias-bg-layer-2\)" : "transparent"/.test(ADD), "addCard 悬停底色提亮一档（transparent → bg-layer-2），补掉删落影之后剩下的反馈缺口");
ok(!/transition: "[^"]*box-shadow/.test(ADD), "addCard 的 transition 不再提 box-shadow（没属性在变它，留着只是无用声明）");
ok(ADD.includes('onMouseEnter: () => setHoverName("__add__")') && ADD.includes("onMouseLeave:"), "addCard 仍挂 hover 状态机（别拿「删掉 hover」当修复）");
ok(ADD.includes('border: "2px dashed var(--dsw-alias-border-l1)"'), "addCard 静息那圈虚线边框没被动（它是「这里可以放新工作流」的语义，不是 hover 环）");

if (failed > 0) {
	console.error(`FAILED — ${failed}/${assertions} 断言不过（工作流卡片 hover 一圈回归钉）`);
	process.exit(1);
}
console.log(
	`ALL PASS — ${assertions} checks, client/index.js 工作流托盘：卡片与「＋ 添加工作流」瓦片悬停都不再多出一圈（outline／外扩 box-shadow 绝迹），状态环与悬停位移／提亮反馈都在`,
);
