#!/usr/bin/env node
/* verify-drawer-align.mjs —— 0.6.1 C4（需求④再改版）：工作流卡片抽屉＝单行图标 ＋ 锚定浮层
	（本文件在 0.6.0 C1 那版上整体重写：旧的「插到下一行同一列」模型已废，两条取模纯函数不复存在。）

	被钉的模型（用户 0.6.1 反馈：抽屉占两行太高；点卡片时第二行整排被推开、某张卡从最左列跳到最右列）：
	  · 抽屉【不再进网格】：不是 gridChildren 的兄弟格子，落位全靠 CSS —— 卡片包一层 position:relative
		的 wrapper，抽屉 position:absolute ＋ top:100% ＋ left:0/right:0 ⇒ 宽度天然等于卡片宽、
		左边缘天然与卡片左边缘对齐（不写死任何像素）。
	  · 打开卡片时整卡上浮 DRAWER_ROW_H（＝那条单行操作区的高度）⇒ 抽屉正好盖进卡片让出来的位置，
		网格内部永不被推动；网格容器 overflow:hidden，最上一行的顶部允许被裁掉（用户明确允许）。
	  · 操作区只有一行图标：编辑（笔）／标签／删除（垃圾桶）＋ 中文透传紧凑 chip ＋ 提示词技能图标；
		不渲染 API 名字，也不渲染绑定／占位符计数行；nowrap 不换行。
	  · 0.8.6 t4（用户 0.8.6 需求①：「当前工作流卡片处于第二行时，编辑 tag 会被边缘遮挡」）：标签编辑行也不再是
		抽屉里那条 absolute 覆盖层——它挂在卡片 wrapper 里，卡片排到第二行时就被网格那层 overflow:hidden 裁掉。
		现在与 0.6.5 T15 的提示词技能面板同构：搬出网格、改成视口级 fixed 浮层（落位算术钉在
		tests/verify-drawer-tags.mjs；技能面板那些仍钉在 tests/verify-drawer-skill.mjs）。
	  · 关闭三条路：Escape（抽屉本体 onKeyDown）、点空白（根节点 onClick）、再点同一张卡（toggle）。
	  · prefers-reduced-motion 下没有过渡动画（reduced 时 transition:"none"）。
	  · 0.6.0 C1 那两条算格子的纯函数（取模／行尾槽位）必须绝迹，旧「插到下一行」的装配不许复活。
	  · 0.6.2 L1：现量网格列数的 state／测量 effect／挂在网格那层的 ref 全部删净——抽屉靠 CSS 锚定，
		不需要知道有几列；换列由 auto-fill 在 CSS 一侧发生，装配代码不读任何测量结果（见 §6/§9 的负向钉）。

	证据级别：离线源码切片 ＋ 纯函数求值 ＋ 网格装配模拟（把真实的 gridChildren 装配代码喂进 new Function，
	证明打开任意卡片时 children 序列一根不差）＋ CSS 宽度算术（240px 最窄列放不下换行）。
	没有浏览器实跑（V1 在面板里核视觉）。不读 store/、不起子进程、不写盘、不联网。
*/
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = fs.readFileSync(path.join(ROOT, "client", "index.js"), "utf8");
const LINES = SRC.split(/\r?\n/);

let passed = 0;
const fails = [];
const ok = (cond, msg) => {
	if (cond) passed += 1;
	else fails.push(msg);
};
const eq = (got, want, msg) => ok(got === want, `${msg}（得到 ${JSON.stringify(got)}，想要 ${JSON.stringify(want)}）`);
const lineWith = (needle) => {
	const i = LINES.findIndex((l) => l.includes(needle));
	if (i < 0) throw new Error(`锚点在 client/index.js 里找不到：${JSON.stringify(needle)}`);
	return i;
};
const sliceBetween = (startNeedle, endNeedle) => {
	const a = lineWith(startNeedle);
	const b = LINES.findIndex((l, i) => i > a && l.includes(endNeedle));
	if (b < 0) throw new Error(`收尾锚点找不到：${JSON.stringify(endNeedle)}`);
	return LINES.slice(a, b).join("\n");
};
/* 从锚点行往下走到「trim 等于收尾文本」那行为止（含该行）：house 那套 braceBalance 在第一个平衡的
   对象字面量就早退，切不了 `cond ? h(...) : null;` 这种三元，也切不了跨行注释块。 */
const sliceToTrim = (startNeedle, endTrim) => {
	const a = lineWith(startNeedle);
	for (let i = a; i < LINES.length; i += 1) {
		if (LINES[i].trim() === endTrim) return LINES.slice(a, i + 1).join("\n");
	}
	throw new Error(`收尾行找不到：${JSON.stringify(endTrim)}`);
};
/* 0.8.6 t4 起这里也要 sliceFn（抄 tests/verify-drawer-skill.mjs 那套）：从锚点行往下走到【与锚点同缩进】的
   那行 "};"。sliceToTrim 的「任何一行 trim 等于 };」会停在函数体内层那个对象闭合上，切出半个函数体。 */
const sliceFn = (startNeedle) => {
	const a = lineWith(startNeedle);
	const indent = LINES[a].slice(0, LINES[a].length - LINES[a].trimStart().length);
	const closer = `${indent}};`;
	for (let i = a + 1; i < LINES.length; i += 1) {
		if (LINES[i].replace(/\s+$/, "") === closer) return LINES.slice(a, i + 1).join("\n");
	}
	throw new Error(`同缩进闭合行 "${closer}" 找不到（锚点 ${JSON.stringify(startNeedle)}）`);
};
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

/* ---- 1) 旧「算格子」机制必须绝迹（抽屉不再进网格） -------------------------------- */
{
	const code = stripComments(SRC);
	for (const gone of ["rowEndSlotAfter", "drawerColumnOf", "drawerGridCol", "drawerSlot", "drawerPlaced"]) {
		ok(!code.includes(gone), `旧落格机制的标识符 ${gone} 在 client/index.js 里绝迹（抽屉不进网格）`);
	}
	ok(!/gridColumn:/.test(code), "整个客户端不再有 gridColumn 声明（0.6.0 的列号模型整体撤掉）");
	ok(!/1\s*\/\s*-1/.test(code), "通栏写法 1/-1 绝迹（0.5.0 时代整行通栏的根因）");
	ok(!code.includes('maxHeight: shown ? "560px"'), "旧的两行展开高（maxHeight 560）不存在：抽屉只有一条行高");
	eq(LINES.filter((l) => l.includes("gridChildren.push(")).length, 1, "网格 children 只有一路 push（卡片本身）：＋ 添加工作流 在数组字面量里，没有第三条把抽屉塞进网格");
}

/* ---- 2) 抽屉本体：锚定浮层的形状 -------------------------------------------------- */
const DRAW = stripComments(sliceBetween("const renderDrawer = (entry) => {", "const pickedIndex = openName === null"));
/* 抽屉根那层的 style 块（单行注释已剥掉，第一个 style: 就是根节点那层）：宽度类负向钉只看它，
   里面的标签输入框本来就要 width:100%，那是覆盖层内部的事。 */
const ROOT_STYLE = DRAW.slice(DRAW.indexOf("style: {"), DRAW.indexOf("},", DRAW.indexOf("style: {")));
{
	ok(DRAW.includes('position: "absolute"'), "抽屉本体 position:absolute（脱离网格流，锚在卡片 wrapper 那层）");
	ok(/top: "100%"/.test(DRAW), "抽屉 top:100% ⇒ 永远从被点卡片正下方开始");
	ok(/left: 0,/.test(DRAW) && /right: 0,/.test(DRAW), "抽屉 left:0 ＋ right:0 ⇒ 宽度＝卡片宽、左边缘与卡片左边缘对齐");
	ok(!/width: "100%"/.test(ROOT_STYLE), "不需要 width:100%（宽度由 absolute 的 left/right 决定，也不靠列轨道拉伸）");
	ok(DRAW.includes('boxSizing: "border-box"') && DRAW.includes("minWidth: 0"), "抽屉 box-sizing:border-box ＋ minWidth:0：内边距不会把宽度改窄");
	ok(!/padding|margin/.test(ROOT_STYLE), "抽屉根那层没有 padding/margin（不改宽度；内边距只在覆盖层里）");
	ok(DRAW.includes("zIndex: 4"), "抽屉 zIndex:4：盖在邻居卡片之上");
	ok(!DRAW.includes('position: "fixed"'), "抽屉不是 fixed（跟着卡片那一格走，只是脱离网格流）");
	ok(DRAW.includes('role: "group"') && DRAW.includes('"aria-expanded": "true"'), "抽屉是一段可命名区域（读屏知道这块浮层展开了）");
	eq([...DRAW.matchAll(/"aria-label"/g)].length, 5, "共 5 枚 aria-label：抽屉本体 1 ＋ 编辑／标签／删除／技能四枚图案");
	eq([...DRAW.matchAll(/title: /g)].length, 5, "抽屉里 5 枚 title（三枚图案＋中文 chip＋技能），动作名与解释都在；0.8.6 t4 之后标签编辑区搬到网格外浮层，抽屉本体只剩这一行图标（那枚「删除标签」title 随之搬到浮层里，正钉见 tests/verify-drawer-tags.mjs）");
	ok(DRAW.includes("closeDrawer(entry)") && DRAW.includes('event.key === "Escape"'), "Escape 在抽屉本体上就关闭并把焦点还给卡片（F-05 不变）");
}

/* ---- 3) 单行操作区：图标化、不换行、不写文字 -------------------------------------- */
{
	ok(DRAW.includes('flexWrap: "nowrap"'), "操作区 nowrap：240px 最窄列里不换行、不靠换行撑高");
	ok(/height: DRAWER_ROW_H/.test(DRAW), "操作区高度＝DRAWER_ROW_H（一条行高，也正是卡片上浮量）");
	ok(DRAW.includes('overflow: "hidden"'), "操作区 overflow:hidden：内容再挤也不溢出到别的格子");
	for (const key of ["pencil", "tags", "trash", "skill"]) {
		ok(DRAW.includes(`drawerIcon(DRAWER_ICON_PATHS.${key}`), `${key} 走同一条 drawerIcon（真 SVG，不是文字按钮也不是 emoji）`);
	}
	ok(!/, "(编辑|标签|删除)"\)/.test(DRAW), "编辑／标签／删除不再是文字标签按钮（0.6.1 换成图案）");
	ok(!DRAW.includes("fontWeight: 600") && !DRAW.includes("个绑定") && !DRAW.includes("占位符: "), "抽屉不渲染 API 名字，也不渲染绑定／占位符计数行");
	eq([...DRAW.matchAll(/type: "checkbox"/g)].length, 1, "抽屉里正好一枚勾选框（中文透传），没混进别的开关");
	ok(DRAW.includes('"中文"') && /title: `中文透传/.test(DRAW), "中文透传收成紧凑 chip：可见文案「中文」，整句解释留在 title（语义一条没改）");
	ok(/"aria-label": `编辑 \$\{entry\.name\}`/.test(DRAW) && /"aria-label": `标签 \$\{entry\.name\}`/.test(DRAW) && /"aria-label": `删除 \$\{entry\.name\}`/.test(DRAW), "三枚图案各有中文动作名（aria-label ＋ title），删除仍用错误色");
	ok(/"aria-label": skill \? `收起 \$\{entry\.name\} 的提示词技能`/.test(DRAW), "技能按钮的读屏名随展开态切换（展开＝收起 X 的提示词技能）");
	ok(!DRAW.includes("前移") && !DRAW.includes("后移"), "t18 那条「卡片不带前移／后移按钮」不变，抽屉也没混进排序按钮");
	ok(DRAW.includes("editEntry(entry)") && DRAW.includes("openTags(entry)") && DRAW.includes("removeEntry(entry)") && DRAW.includes("openSkillArea(entry)"), "编辑／标签／删除／技能四类调用原样保留（只换呈现形态）");
	ok(DRAW.includes("saveZh") && /checked: \(zhMap \|\| \{\}\)\[entry\.name\] === true/.test(DRAW), "中文透传仍是 zhMap 逐条目读写（服务端那条链路没动）");
}
{
	/* 240px 最窄列的算术：从源码读实际尺寸，证明一行真放得下（不是靠换行假装单行）。 */
	const btnLine = LINES[lineWith("const drawerIconButtonStyle = {")];
	const rowWindow = DRAW.slice(Math.max(0, DRAW.indexOf('flexWrap: "nowrap"') - 400), DRAW.indexOf('flexWrap: "nowrap"') + 400);
	const W = Number((btnLine.match(/width: "(\d+)px"/) ?? [])[1]);
	const G = Number((rowWindow.match(/gap: "(\d+)px"/) ?? [])[1]);
	const PAD = Number((rowWindow.match(/padding: "0 (\d+)px"/) ?? [])[1]);
	const chipMin = 40; // 中文 chip：勾选框 ＋ 两字文案的估值
	const fixed = 4 * W + 5 * G + chipMin + 2 * PAD;
	ok(Number.isFinite(W) && Number.isFinite(G) && Number.isFinite(PAD), `能从源码读出图标宽／行 gap／水平内边距（W=${W} G=${G} PAD=${PAD}）`);
	ok(fixed <= 240, `一行固定占 ${fixed}px ≤ 最窄列 240px ⇒ 不需要换行，也不靠 flexWrap 撑高`);
	eq(stripComments(LINES[lineWith("const DRAWER_ROW_H =")]).replace(/[^0-9]/g, ""), "44", "DRAWER_ROW_H＝44（单行紧凑高度＝上浮量）");
	const PATHS = new Function(`${sliceToTrim("const DRAWER_ICON_PATHS = {", "};")}; return DRAWER_ICON_PATHS;`)();
	eq(Object.keys(PATHS).sort().join(","), "pencil,skill,tags,trash", "图标路径表就是这四样（不多不少）");
	ok(Object.values(PATHS).every((arr) => Array.isArray(arr) && arr.length >= 2 && arr.every((d) => typeof d === "string" && d.startsWith("M"))), "每枚图标都是真 SVG path（至少两笔，全是 M 起头的路径）");
	ok(!/color: "#[0-9a-fA-F]/.test(DRAW), "抽屉里没有写死的十六进制颜色（颜色一律走主题 token）");
}

/* ---- 4) 展开态＝视口级 fixed 浮层：标签编辑行已搬出抽屉（0.8.6 t4） ---------------- */
{
	/* 0.8.6 t4（用户 0.8.6 需求①）：旧位置钉随实现改钉——计数从 1 改 0，并在下面把新形态逐键正钉，
	   不是把断言删掉。0.6.5 T15 把技能面板搬出网格时改的是同一批钉（先例），这次轮到标签编辑行。 */
	const overlays = LINES.filter((l) => l.includes("top: DRAWER_ROW_H"));
	eq(overlays.length, 0, "absolute ＋ top:DRAWER_ROW_H 的覆盖层全文件计数为 0：标签编辑行不再挂在抽屉下方（第二行卡片被网格底边裁掉的那条根因就此绝迹）");
	eq(LINES.filter((l) => l.includes("zIndex: 5")).length, 0, "旧覆盖层那枚 zIndex:5 一并绝迹（抽屉里不存在第二种展开形态，也没有新旧并存）");
	ok(!DRAW.includes("tagDraft(") && !DRAW.includes("linkStyle"), "抽屉里既没有标签草稿也没有 chip 的 × —— 编辑区本体已搬出抽屉，只剩那枚标签触发按钮");
	ok(DRAW.includes("tagAnchorRef.current = node"), "标签按钮交出 tagAnchorRef 当浮层落位锚点（与技能按钮交 skillAnchorRef 同构）");
	ok(DRAW.includes("openTags(entry)") && DRAW.includes("closeTags()"), "标签按钮仍是 toggle：点开＝openTags（现量锚点算落位），再点＝closeTags");
	const TAGPANEL = stripComments(sliceFn("const renderTagEditor = () => {"));
	ok(TAGPANEL.length > 300, `能切出标签编辑浮层的渲染函数（${TAGPANEL.length} 字符）`);
	ok(TAGPANEL.includes("tagEditorStyleOf(tagEdit.rect)"), "标签浮层的样式来自纯函数 tagEditorStyleOf(rect)（组件里没有写死的 left/top）");
	ok(!TAGPANEL.includes('position: "absolute"') && !TAGPANEL.includes("top: DRAWER_ROW_H"), "标签浮层里没有 absolute／top:DRAWER_ROW_H（旧形态没有偷偷并存第二份）");
	ok(TAGPANEL.includes("tagDraft(target)") && TAGPANEL.includes("linkStyle") && TAGPANEL.includes("addTag(target, undefined)") && TAGPANEL.includes("removeTag(target, tag)"), "草稿与提交流程原样跟着搬：回车加一枚／× 删一枚那两条调用一字未改（数据契约不变）");
	ok(TAGPANEL.includes("ref: tagPanelRef") && TAGPANEL.includes("onClick: (event) => event.stopPropagation()"), "浮层交出自身 ref 供「点外面」判定，并自带 stopPropagation（不会被根节点那条点空白收起误伤）");
	const TAGPURE = `${stripComments(sliceBetween("const TAG_VIEWPORT_PAD = 8;", "const tagEditorStyleOf = (rect) => {"))}\n${stripComments(sliceFn("const tagEditorStyleOf = (rect) => {"))}`;
	const TS = new Function(`${TAGPURE}\n; return { TAG_PANEL_MIN_W, TAG_PANEL_H, tagEditorStyleOf };`)();
	eq(TS.tagEditorStyleOf({ left: 10, top: 20, width: 240, height: 44 }).position, "fixed", "标签编辑浮层是 position:fixed ⇒ 视口坐标，不受卡片 transform 与网格 overflow 摆布（落位算术本身钉在 tests/verify-drawer-tags.mjs）");
	ok(TS.tagEditorStyleOf(null).zIndex > 40, `标签浮层的 zIndex 压过卡片(6)／抽屉(4)／技能浮层(40)：实测 ${TS.tagEditorStyleOf(null).zIndex}（第二行卡片点开时它盖在所有格子之上）`);
	ok(TS.tagEditorStyleOf(null).boxSizing === "border-box" && TS.tagEditorStyleOf(null).maxHeight >= 40, "浮层自带 border-box ＋ maxHeight 硬顶：内边距不改变宽度，chips 再多也只在这层内部滚，不撑出视口");
	const gridAt = lineWith("...gridChildren,");
	const tagMount = lineWith("renderTagEditor(),");
	ok(tagMount > gridAt, "标签浮层挂在网格 div 之后（不是网格的孩子 ⇒ 不受那层 overflow:hidden 裁切）");
	eq(LINES.filter((l) => l.includes("renderTagEditor(),")).length, 1, "标签浮层只挂一处（不会网格内外各画一份）");
	ok(!DRAW.includes('accept: ".md') && !DRAW.includes("submitSkill"), "负向钉（0.6.5 T15，契约①②）：抽屉里不再有 .md 选择器与旧的技能提交函数 —— 整个面板搬到网格外的 fixed 单行里，只留触发按钮");
	ok(DRAW.includes("skillAnchorRef"), "触发按钮交出 skillAnchorRef 作为浮层落位锚点（技能面板靠它算 left/top）");
}

/* ---- 5) 卡片 wrapper ＋ 上浮 ------------------------------------------------------ */
const CARD = stripComments(sliceBetween("const renderCard = (entry, index) => {", "const addCard = h("));
{
	ok(CARD.includes('position: "relative"'), "卡片外面包了 position:relative 的 wrapper（抽屉的锚点层）");
	ok(/zIndex: opened \? 6 : 1/.test(CARD), "打开的那张卡 zIndex 抬高（浮层压在邻居上面）");
	ok(/transform: `translateY\(\$\{lift\(entry\.name\) \? -2 : 0\}px\) translateY\(\$\{opened \? -DRAWER_ROW_H : 0\}px\)/.test(CARD), "wrapper 位移＝悬停 -2px 叠加打开时 -DRAWER_ROW_H（整卡上浮一条行高）");
	ok(/translateX\(\$\{nudged\}px\)/.test(CARD), "拖拽让位的 translateX 仍在（拖拽排序模型不变）");
	ok(CARD.includes("opened ? renderDrawer(entry) : null"), "抽屉作为卡片 wrapper 的兄弟节点渲染（只有打开那张卡带抽屉）");
	ok(CARD.indexOf("opened ? renderDrawer(entry) : null") > CARD.indexOf('aspectRatio: "2 / 1"'), "抽屉在卡片那层【之后】渲染 ⇒ 卡片的 overflow:hidden 裁不到它");
	const pre = CARD.slice(CARD.indexOf("return h("), CARD.indexOf('aspectRatio: "2 / 1"'));
	ok(!pre.includes("boxShadow"), "wrapper 那层不画阴影（阴影只留在卡片那层，避免双重投影）");
	ok(CARD.includes('aspectRatio: "2 / 1"') && CARD.includes('borderRadius: "16px"'), "卡片本身仍是 2:1 圆角玻璃卡（形状没被浮层模型改掉）");
	ok(CARD.includes('transition: "transform 120ms ease, box-shadow 120ms ease"'), "卡片那层的 transition 原文保留（tests/verify-card-hover-ring.mjs 按字面认它）");
	ok(CARD.includes('overflow: "hidden"'), "卡片那层仍 overflow:hidden（卡面图裁在圆角里）");
	ok(CARD.includes('draggable: "true"') && CARD.includes("onDrop"), "卡片的拖拽排序手柄不变");
}

/* ---- 6) 网格装配：打开任意卡片，children 序列一根不差 ---------------------------- */
{
	const ASM = sliceToTrim("const gridChildren = [addCard];", "});");
	ok(ASM.includes("const gridChildren = [addCard];") && ASM.includes("visible.forEach((entry, index) => {") && ASM.includes("gridChildren.push(renderCard(entry, index));"), "装配就是「＋ 添加工作流」＋ 每张卡各一次 push（没有抽屉的格子占位）");
	ok(!ASM.includes("renderDrawer"), "装配代码里连 renderDrawer 都不出现 ⇒ 抽屉不可能再变成网格兄弟节点");
	ok(!/columns|gridRef|setColumns/.test(ASM), "0.6.2 L1：装配代码不读任何「现量的列数」也不挂 ref ⇒ 列数那一维对 children 序列毫无影响，换列只发生在 CSS 那一侧");
	const build = new Function("addCard", "visible", "renderCard", "openName", `${ASM} return gridChildren;`);
	const names = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
	for (const n of [1, 2, 3, 5, 8, 10]) {
		const visible = names.slice(0, n).map((name) => ({ name }));
		const closed = build("ADD", visible, (entry) => `card:${entry.name}`, null);
		eq(closed.length, n + 1, `${n} 张卡关闭时 children＝1 枚添加卡 ＋ ${n} 张卡`);
		for (let k = 0; k < n; k += 1) {
			const opened = build("ADD", visible, (entry) => `card:${entry.name}`, names[k]);
			eq(opened.join(","), closed.join(","), `打开第 ${k + 1} 张卡时 children 序列与关闭时完全相同（其余卡片不被推动、不重排）`);
		}
	}
	const visible7 = names.slice(0, 7).map((name) => ({ name }));
	const base7 = build("ADD", visible7, (entry) => `card:${entry.name}`, null).join(",");
	for (let k = 0; k < visible7.length; k += 1) {
		eq(build("ADD", visible7, (entry) => `card:${entry.name}`, visible7[k].name).join(","), base7, "7 张卡逐个打开：children 逐字不变（0.6.1 这里还按「量出来的列数」跑 6 组笛卡尔积，C4 之后那一维是空转 ⇒ 换成上面那条装配代码不读列数的直接钉，覆盖不减）");
	}
	const dragged = names.slice(0, 4).reverse().map((name) => ({ name }));
	const dragBase = build("ADD", dragged, (entry) => `card:${entry.name}`, null).join(",");
	eq(build("ADD", dragged, (entry) => `card:${entry.name}`, dragged[1].name).join(","), dragBase, "拖拽换序后打开卡片同样不改变 children 序列");
}

/* ---- 7) 关闭与恢复：Escape／点空白／再点卡片 ------------------------------------- */
{
	const CLOSE = stripComments(sliceBetween("const closeDrawer = (entry) => {", "const renderCard = (entry, index) => {"));
	ok(CLOSE.includes("setOpenName(null)") && CLOSE.includes("setTagEdit(null)") && CLOSE.includes("setSkillEdit(null)"), "closeDrawer 把抽屉与两处展开态一起收掉");
	ok(CLOSE.includes("focusCard(entry.name)"), "关闭后焦点回到来源卡片（键盘用户不会掉进空气里）");
	ok(CARD.includes("setOpenName(opened ? null : entry.name)"), "再点同一张卡＝收起（点别的卡＝换抽屉，其余卡片照常）");
	const rootClose = LINES[lineWith("if (openName !== null) setOpenName(null);")];
	ok(rootClose.includes("setOpenName(null)"), "点空白（根节点 onClick）收起抽屉：状态与位移恢复原状");
	const TOGGLE = stripComments(sliceBetween("const toggleDrawer = (entry) => {", "const closeDrawer = (entry) => {"));
	ok(TOGGLE.includes("setOpenName(openedNow ? null : entry.name)") && TOGGLE.includes("focusCard(entry.name)"), "toggleDrawer 收起时同样把焦点还给卡片");
}

/* ---- 8) prefers-reduced-motion：关掉动画 ----------------------------------------- */
{
	ok(/const reduceMotion = \(\) =>/.test(SRC) && SRC.includes("prefers-reduced-motion: reduce"), "reduceMotion() 读 prefers-reduced-motion: reduce");
	ok(DRAW.includes('transition: reduced ? "none" :'), "抽屉的过渡在 reduced 下是 none（不做动画）");
	ok(DRAW.includes('transform: reduced || shown ? "none" :'), "reduced 下抽屉不从 -6px 滑进来（直接到位）");
	ok(/if \(reduceMotion\(\)\)/.test(SRC) && /setDrawerIn\(true\)/.test(SRC), "展开动画的挂载效果在 reduced 下直接判定为已到位（不做 rAF 两段）");
}

/* ---- 9) 防回退：网格轨道不变／列数测量已删净／＋ 添加卡 ---------------------------- */
{
	ok(SRC.includes('gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: "12px"'), "响应式网格轨道（minmax(240px,1fr) ＋ gap 12）不变：抽屉宽度就等于这条轨道宽");
	const gridLine = LINES[lineWith('gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))"')];
	ok(gridLine.includes('overflow: "hidden"'), "网格容器 overflow:hidden ⇒ 上浮后顶部可被裁（用户明确允许），网格内部不被推动");
	ok(!gridLine.includes("ref:"), "网格那层不再挂任何 ref：0.6.1 挂它是为了现量一次算格子，锚定浮层模型下没有消费方 ⇒ 连挂载点一起删净，不留悬空引用");
	ok(!/const \[columns, setColumns\] = useState/.test(SRC), "0.6.2 L1：量列数的 state 已删（C4 之后无人读它；抽屉宽度＝CSS 轨道宽，不靠 JS 算列）");
	ok(!/getComputedStyle\(node\)\.gridTemplateColumns/.test(SRC), "0.6.2 L1：量网格轨道的 getComputedStyle 那段已删（换列交给 auto-fill，JS 不参与）");
	ok(!SRC.includes("setColumns"), "0.6.2 L1：setColumns 全文件绝迹（不会被别处偷偷复用）");
	ok(SRC.includes("const observer = new ResizeObserver(measure);"), "仍在用的那两处 ResizeObserver（编辑器/其它量高）没被顺手删掉：量列 effect 删除后它们照旧");
	ok(LINES[lineWith("const gridChildren = [addCard];")].includes("[addCard]"), "＋ 添加工作流 仍是第一格（上传入口位置不变）");
	ok(!(CARD + DRAW).includes("0 6px 18px"), "t18 那条「不再有外扩一圈阴影」仍成立（新浮层阴影是 0 8px 20px／0 10px 24px）");
	ok(/key: `drawer:\$\{entry\.name\}`/.test(SRC), "抽屉带自己的 key（切换卡片时 React 复用而不是重建整棵树）");
}

if (fails.length) {
	console.log(`FAIL — ${fails.length} 条不过（共 ${passed + fails.length} 条）`);
	for (const f of fails) console.log(`  · ${f}`);
	process.exit(1);
}
console.log(`ALL PASS — ${passed} checks：0.6.1 抽屉＝单行图标 ＋ 锚定浮层（不进网格、宽度与左边缘对齐卡片、上浮可裁顶、展开态覆盖不回流、关闭三条路、reduced-motion 无动画）`);
