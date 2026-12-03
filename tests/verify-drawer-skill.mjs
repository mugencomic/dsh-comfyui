#!/usr/bin/env node
/* verify-drawer-skill.mjs —— 0.6.5 T15（用户 0.6.5 需求②）：抽屉里的「提示词技能」面板
	＝【一条 fixed 单行】，不再被网格的 overflow:hidden 裁掉。

	被钉的模型：
	  · 面板渲染在网格【之外】（挂载点在网格 div 与那颗 hidden .json upload input 之后），样式来自
		模块级 skillPanelStyleOf ⇒ position:fixed ＋ 视口坐标。为什么必须在网格外：卡片 wrapper 带
		transform，transform 会接管 fixed 后代（退回「相对卡片」），于是 absolute／fixed 挂在卡片里
		都会被网格那层 overflow:hidden 裁掉 —— 用户截图里 textarea 下半截与按钮被切掉就是这个原因。
	  · 落位算术是纯函数 skillPanelRectOf(anchorRect, viewportWidth)：left 与触发按钮对齐（右边界收进
		视口，留 8px），top ＝ 按钮下沿 + 4，宽度以 220px 为下限（视口不够宽才收缩）。
	  · 一行里只有两种形态：有技能＝文件名（entry.skill 的 basename）＋ ×；没技能＝灰字「未启用技能」＋
		「选择技能文件」（选中 .md/.txt 立即读文本 POST，没有可编辑文本框、没有二次确认）。
	  × 走 POST /comfyui/workflows/skill/delete，body 只有 {name,kind}；启用走 POST /comfyui/workflows/skill，
	  body 是 {name,kind,text}。三个请求体的形状由 skillDeleteBodyOf／skillSaveBodyOf 真跑证明。
	  · 关闭三条：Escape、点在面板与触发按钮之外、scroll(capture)／resize ⇒ setSkillEdit(null)。
	  · 抽屉本身没有绝对定位的展开块：只剩触发按钮（技能按钮交出 skillAnchorRef、标签按钮交出 tagAnchorRef）。
		0.6.5 T15 那次无技能条目的卡片 DOM 与 0.6.4 逐字节一致；0.8.6 t4（用户 0.8.6 需求①）又把标签编辑行从
		抽屉里搬走 —— 它原来那条 absolute 覆盖层（top:DRAWER_ROW_H）正是「卡片在第二行时编辑 tag 被边缘遮挡」的
		根因，新形态的落位与形状钉在 tests/verify-drawer-tags.mjs。

	证据级别：离线源码切片 ＋ 把纯函数喂进 new Function 真跑（含视口收窄的containment 扫描）
	＋ DOM 形状钉（面板里到底渲染了什么）。不读 store/、不起子进程、不写盘、不联网、不开浏览器。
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
const eqJ = (got, want, msg) => ok(JSON.stringify(got) === JSON.stringify(want), `${msg}（得到 ${JSON.stringify(got)}，想要 ${JSON.stringify(want)}）`);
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
/* 从锚点行往下走到【与锚点同缩进】的那行 "};"（含该行）。两个坑：house 的 braceBalance 在第一个平衡的
   对象字面量就早退；而「任何一行 trim 等于 "};"」会停在函数体内层那个对象闭合上（实测把
   skillPanelStyleOf 切了一半，new Function 立刻 SyntaxError: Unexpected token ')'）。本文件一律用 tab 缩进，
   所以「闭合行的前缀正好等于锚点缩进」就是准确的分界。 */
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

/* ---- 1) 纯函数真跑：文件名、两个请求体、落位算术 ---------------------------------- */
const PURE_HEAD = stripComments(sliceBetween("const SKILL_PANEL_MIN_W = 220;", "const skillPanelStyleOf = (rect) => {"));
const PURE_STYLE = stripComments(sliceFn("const skillPanelStyleOf = (rect) => {"));
const F = new Function(`${PURE_HEAD}\n${PURE_STYLE}\n; return { SKILL_PANEL_MIN_W, SKILL_PANEL_H, skillBaseNameOf, skillHasFile, skillDeleteBodyOf, skillSaveBodyOf, skillPanelRectOf, skillPanelStyleOf };`)();
{
	eq(F.SKILL_PANEL_MIN_W, 220, "契约：技能浮层最小宽度 220px");
	ok(F.SKILL_PANEL_H >= 36 && F.SKILL_PANEL_H <= 44, `契约：单行高度落在 36–44px（实测 ${F.SKILL_PANEL_H}）`);
	// 文件名＝entry.skill（服务端给的是 store 相对路径）的 basename；反斜杠形态也认，脏输入不炸
	eq(F.skillBaseNameOf("skills/edit/Minimax-H3--API.md"), "Minimax-H3--API.md", "正例：skills/edit/Minimax-H3--API.md → Minimax-H3--API.md");
	eq(F.skillBaseNameOf("skills\\image\\qwen3.5.md"), "qwen3.5.md", "反斜杠形态也能取出文件名");
	eq(F.skillBaseNameOf("skills/tts/a b.md"), "a b.md", "文件名里有空格也整段取出");
	eq(F.skillBaseNameOf("no-dir.md"), "no-dir.md", "没有目录分隔时原样就是文件名");
	eq(F.skillBaseNameOf(""), "", "空串 → 空串（走「未启用技能」那一支）");
	eq(F.skillBaseNameOf(undefined), "", "undefined 不炸，返回空串");
	eq(F.skillBaseNameOf(null), "", "null 不炸，返回空串");
	eq(F.skillBaseNameOf(42), "", "数字输入也不炸");
	eq(F.skillBaseNameOf("skills/image/"), "image", "结尾分隔不产出空文件名");
	// 有没有技能只看 entry.skill 这根非空字符串（列表行由服务端 storeRow 下发）
	eq(F.skillHasFile({ skill: "skills/image/a.md" }), true, "skill 是非空字符串 ⇒ 有技能");
	eq(F.skillHasFile({ skill: "" }), false, "skill 空串 ⇒ 无技能");
	eq(F.skillHasFile({ skill: null }), false, "skill null ⇒ 无技能");
	eq(F.skillHasFile({}), false, "没有 skill 键 ⇒ 无技能");
	eq(F.skillHasFile(null), false, "条目本身 null 也不炸");
	// 契约①：删除请求体只有 name/kind 两个键（服务端只认这两个）
	eqJ(F.skillDeleteBodyOf("Minimax-H3--API", "edit"), { name: "Minimax-H3--API", kind: "edit" }, "删除体＝{name,kind}");
	eqJ(Object.keys(F.skillDeleteBodyOf("a", "b")).sort(), ["kind", "name"], "删除体不多带任何键（text 一概不带）");
	eqJ(F.skillDeleteBodyOf(undefined, undefined), { name: "", kind: "" }, "缺名缺 kind 时落成空串，不产出 undefined");
	// 契约②：启用请求体＝{name,kind,text}
	eqJ(Object.keys(F.skillSaveBodyOf("a", "edit", "# 技能\n")), ["name", "kind", "text"], "启用体恰好三键，顺序 name/kind/text");
	eq(F.skillSaveBodyOf("a", "edit", "# 风格\n负面词：blurry。\n").text, "# 风格\n负面词：blurry。\n", "技能正文原样进 text（客户端不加工、不裁剪）");
	eq(F.skillSaveBodyOf("a", "edit", undefined).text, "", "非字符串正文退化成空串");
	eq(F.skillPanelStyleOf === undefined, false, "skillPanelStyleOf 也在同一块纯函数区里（面板样式不写在组件里）");
}
{
	// 落位算术：left 对齐触发按钮、top＝按钮下沿+4、宽度以 220 为下限、右边界收进视口
	const r1 = F.skillPanelRectOf({ left: 100, bottom: 220, width: 30 }, 1200);
	eqJ(r1, { left: 100, top: 224, width: 220 }, "常规落位：left 与按钮对齐，top＝bottom+4，宽度取 220 下限");
	const r2 = F.skillPanelRectOf({ left: 1150, bottom: 90 }, 1200);
	eq(r2.left, 972, "右边放不下时收回来：left＝1200-220-8＝972");
	eq(r2.left + r2.width, 1192, "收回来之后右边界＝视口右缘减 8px 边距");
	const r3 = F.skillPanelRectOf({ left: 10, bottom: 40 }, 200);
	eq(r3.width, 184, "视口比 220 还窄时收缩到 vw-16（200-16=184）");
	eq(r3.left, 8, "收缩后贴左边 8px 边距");
	ok(r3.left + r3.width <= 200, "窄视口下右边界仍不出视口");
	const r4 = F.skillPanelRectOf(null, 1200);
	eqJ(r4, { left: 8, top: 12, width: 220 }, "拿不到锚点（ref 未就绪）时退到左上角，不用任何写死的卡片像素");
	const r5 = F.skillPanelRectOf({ left: 300.4, bottom: 219.6 }, Number.NaN);
	eq([r5.left, r5.top, r5.width].join(","), "212,224,220", "视口宽度不可用时只退视口（440）：锚点照常采信并收进右边界 440-220-8＝212，坐标取整");
	ok([r5.left, r5.top, r5.width].every((n) => Number.isInteger(n)), "落位坐标全是整数（不会写出半像素）");
	// containment 扫描：常见视口 × 常见按钮位置，左不出 8px、右不出视口
	let inside = 0;
	let total = 0;
	for (const vw of [240, 320, 480, 768, 1024, 1440, 1920]) {
		for (const left of [0, 40, 120, 700, vw - 40]) {
			total += 1;
			const r = F.skillPanelRectOf({ left, bottom: 100, width: 30 }, vw);
			if (r.left >= 8 && r.left + r.width <= vw - 8 && r.width >= 160) inside += 1;
		}
	}
	eq(inside, total, `视口 containment：${total} 组（vw × 按钮 left）全部落在 8px 边距内`);
	const style = F.skillPanelStyleOf(r1);
	eq(style.position, "fixed", "面板样式是 position:fixed（不再靠卡片里的 absolute，也就不受网格 overflow 摆布）");
	eq([style.left, style.top, style.width].join(","), "100,224,220", "样式坐标逐键照抄落位结果（没有再加 margin/padding 改宽度）");
	eq(style.height, F.SKILL_PANEL_H, "面板高度＝SKILL_PANEL_H（单行）");
	eq(style.boxSizing, "border-box", "box-sizing:border-box ⇒ 内边距与边框不改变宽度");
	eq(style.display, "flex", "一行用 flex 排（文件名撑开、按钮靠右）");
	eq(style.flexWrap, "nowrap", "nowrap：面板不会折成第二行");
	ok(style.zIndex >= 20, `面板浮在卡片与抽屉之上（zIndex ${style.zIndex}）`);
	const fallbackStyle = F.skillPanelStyleOf(null);
	eq([fallbackStyle.position, fallbackStyle.left, fallbackStyle.top, fallbackStyle.width].join(","), "fixed,8,8,220", "没有 rect 时也给出一份可用的 fixed 落位，不抛异常");
	eq([...PURE_STYLE.matchAll(/position: "fixed"/g)].length, 1, "样式函数里只有一处 position:\"fixed\"（面板不是遮罩层）");
	ok(!PURE_STYLE.includes('position: "absolute"'), "样式函数里没有 absolute（旧形态彻底退役，不是两种并存）");
}

/* ---- 2) 面板 DOM 形状：一行里只有文件名／×／选文件按钮 ---------------------------- */
const PANEL = stripComments(sliceFn("const renderSkillPanel = () => {"));
{
	ok(PANEL.length > 200, `能切出技能面板的渲染函数（${PANEL.length} 字符）`);
	ok(PANEL.includes("skillPanelStyleOf(skillEdit.rect)"), "面板样式来自纯函数 skillPanelStyleOf(rect)（组件里没有写死的定位）");
	ok(!PANEL.includes('position: "absolute"') && !PANEL.includes("top: DRAWER_ROW_H"), "面板里既没有 absolute 也没有 top:DRAWER_ROW_H（旧覆盖层形态绝迹）");
	ok(!PANEL.includes('h("textarea"'), "面板里没有文本输入区（契约①②：不再手抄技能正文）");
	ok(!PANEL.includes('"保存技能"') && !PANEL.includes('"删除技能"'), "旧的「保存技能」／「删除技能」两键按钮都不在面板里");
	ok(!PANEL.includes("技能文件会存到插件"), "面板底部那句说明文字删掉了（契约②：只留必要元素）");
	ok(PANEL.includes('"未启用技能"'), "无技能那一支渲染灰字「未启用技能」");
	ok(PANEL.includes('"选择技能文件"'), "无技能那一支渲染「选择技能文件」按钮");
	ok(PANEL.includes('accept: ".md,.txt,text/markdown,text/plain"'), "文件选择器只认 .md/.txt（accept 原样保留）");
	ok(PANEL.includes('"×"'), "有技能那一支的删除键就是 ×");
	ok(PANEL.includes("deleteSkillFile(target)"), "× 调 deleteSkillFile（不是旧的提交函数）");
	ok(PANEL.includes("skillFileInput"), "「选择技能文件」弹的是面板里那颗隐藏 input");
	eq([...PANEL.matchAll(/h\("button"/g)].length, 2, "面板里恰好两枚按钮：有技能＝×、无技能＝选择文件（互斥两支）");
	eq([...PANEL.matchAll(/h\("span"/g)].length, 1, "面板里只有一枚文字 span（文件名／未启用提示），没有多余的说明句");
	eq([...PANEL.matchAll(/h\("textarea"/g)].length, 0, "面板里 textarea 计数为 0");
	// 分支归属：有技能 → ×；无技能 → 选择文件 ＋ 隐藏 input
	ok(/fileName\s*\?\s*h\("button"[\s\S]*?"×"/.test(PANEL), "fileName 为真那一支就是 ×（有技能只显示文件名 ＋ 删除）");
	ok(/:\s*h\("button"[\s\S]{0,900}?"选择技能文件"/.test(PANEL), "fileName 为假那一支是「选择技能文件」");
	ok(/fileName \? null : h\("input"/.test(PANEL), "隐藏 file input 只在无技能那一支挂着（有技能时不出现第二个选择器）");
	ok(PANEL.indexOf("void deleteSkillFile(target)") < PANEL.indexOf('"选择技能文件"'), "× 在「选择技能文件」之前：两支顺序稳定");
	ok(PANEL.includes("String(item.name) === String(skillEdit.name)"), "面板只跟当前打开的那条目配对（切卡片不会串）");
	ok(PANEL.includes("onClick: (event) => event.stopPropagation()"), "面板自带 stopPropagation：点面板不会被根节点的「点空白收起」误伤");
	ok(PANEL.includes("ref: skillPanelRef"), "面板交出自己的 ref，供「点外面」判定用");
}

/* ---- 3) 请求与开关路径 ------------------------------------------------------------- */
const FN_OPEN = stripComments(sliceFn("const openSkillArea = (entry) => {"));
const FN_DEL = stripComments(sliceFn("const deleteSkillFile = async (entry) => {"));
const FN_SAVE = stripComments(sliceFn("const saveSkillFile = async (entry, text, fileName) => {"));
{
	ok(FN_OPEN.includes("getBoundingClientRect()"), "openSkillArea 现量触发按钮的矩形（不写死任何像素）");
	ok(FN_OPEN.includes("skillPanelRectOf(") && FN_OPEN.includes("window.innerWidth"), "落位＝skillPanelRectOf(锚点矩形, 视口宽度)");
	ok(!FN_OPEN.includes("window.fetch") && !FN_OPEN.includes("/comfyui/workflows/skill?"), "打开面板不再 GET 技能文件（列表行已带 skill 路径，没技能时那个 GET 只会 404）");
	ok(FN_OPEN.includes("setSkillEdit(null)") && FN_OPEN.includes("skillEdit.name === entry.name"), "再点同一枚图标＝收起面板（toggle 语义不变）");
	ok(FN_DEL.includes('"/comfyui/workflows/skill/delete"'), "× 打到 /comfyui/workflows/skill/delete");
	ok(FN_DEL.includes("skillDeleteBodyOf(entry.name, kind)"), "删除体走纯函数（body 只有 name/kind）");
	ok(FN_DEL.includes("setSkillEdit(null)"), "删除成功后收起面板（契约①）");
	ok(!FN_DEL.includes("skillSaveBodyOf"), "删除路径不带保存体");
	ok(FN_SAVE.includes('"/comfyui/workflows/skill"'), "选完文件打到 /comfyui/workflows/skill");
	ok(FN_SAVE.includes("skillSaveBodyOf(entry.name, kind, text)"), "保存体走纯函数（name/kind/text）");
	ok(!FN_SAVE.includes("/skill/delete"), "保存路径不碰删除路由");
	const EFF = stripComments(sliceBetween("if (!skillEdit) return undefined;", "}, [skillEdit]);"));
	ok(EFF.includes('event.key === "Escape"'), "契约③：Escape 收起面板");
	for (const ev of ["keydown", "pointerdown", "scroll", "resize"]) {
		ok(EFF.includes(`window.addEventListener("${ev}"`), `契约③：订阅了 ${ev}`);
		ok(EFF.includes(`window.removeEventListener("${ev}"`), `卸载时摘掉 ${ev} 的监听（不泄漏）`);
	}
	ok(/addEventListener\("scroll",\s*dismiss,\s*true\)/.test(EFF), "scroll 用 capture：面板被任何可滚容器带着走也不会漏关闭");
	ok(EFF.includes("skillPanelRef.current") && EFF.includes("skillAnchorRef.current"), "「点外面」判定同时看面板与触发按钮（按钮自己负责 toggle）");
	ok(EFF.includes("return () => {"), "effect 返回清理函数");
	eq(LINES.filter((l) => l.includes("if (!skillEdit) return undefined;")).length, 1, "这条关闭订阅只有一份（没复制出第二份监听）");
}

/* ---- 4) 挂载点：必须在网格之外 ---------------------------------------------------- */
{
	const gridAt = lineWith("...gridChildren,");
	const uploadAt = lineWith("ref: uploadInput,");
	const mountAt = lineWith("renderSkillPanel(),");
	const tailAt = lineWith("scoped.length === 0");
	ok(mountAt > gridAt, "面板挂在网格 div 之后（不是网格的孩子 ⇒ 不受 overflow:hidden 裁切）");
	ok(mountAt > uploadAt && mountAt < tailAt, "挂载点就在隐藏上传 input 与空列表提示之间（面板 children 末尾）");
	eq(LINES.filter((l) => l.includes("renderSkillPanel(),")).length, 1, "面板只挂一处（不会网格内外各画一份）");
	ok(SRC.includes("const renderSkillPanel = () => {"), "面板渲染函数在 WorkflowPanel 里（组件级，样式仍是模块级纯函数）");
}

/* ---- 5) 抽屉本体一字未动（契约④）＋ 防回退 ---------------------------------------- */
const DRAW = stripComments(sliceBetween("const renderDrawer = (entry) => {", "const pickedIndex = openName === null"));
{
	ok(!DRAW.includes("renderSkillPanel") && !DRAW.includes("skillPanelStyleOf"), "抽屉里没有面板本体（只有触发按钮），旧技能块也没留在抽屉里");
	ok(!DRAW.includes('accept: ".md') && !DRAW.includes('h("textarea"') && !DRAW.includes("submitSkill"), "抽屉里既没有 .md 选择器、也没有文本输入区、也没有旧提交函数");
	ok(DRAW.includes("openSkillArea(entry)"), "抽屉里的技能触发调用形式原样保留（形态换了，调用没换）");
	ok(DRAW.includes("skillAnchorRef.current = node"), "触发按钮交出锚点 ref（浮层落位靠它）");
	eq([...DRAW.matchAll(/drawerIcon\(DRAWER_ICON_PATHS\./g)].length, 4, "抽屉仍是四枚图标：编辑／标签／删除／提示词技能（没多没少）");
	ok(DRAW.includes('position: "absolute"') && /top: "100%"/.test(DRAW), "抽屉本体仍是锚在卡片底下的 absolute ＋ top:100%（这次改动没碰它）");
	eq(DRAW.includes('position: "fixed"'), false, "抽屉本体不是 fixed（fixed 只有网格外那两块浮层：提示词技能面板 ＋ 0.8.6 t4 的标签编辑器，两块都在 renderDrawer 之外）");
	ok(!DRAW.includes("tagDraft(") && !DRAW.includes("linkStyle"), "0.8.6 t4：标签编辑行也已搬出抽屉（抽屉里只剩那枚标签触发按钮，与技能按钮同构）—— 旧钉「标签行还在抽屉里」随实现改钉，正钉见 tests/verify-drawer-tags.mjs");
}
{
	const gridLine = LINES[lineWith('gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))"')];
	ok(gridLine.includes('gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: "12px"'), "网格仍是 minmax(240px,1fr) ＋ gap 12px 原文（没靠改网格修裁切）");
	ok(gridLine.includes('overflow: "hidden"'), "网格的 overflow:hidden 故意留着（C4 的上浮边界）—— 面板是被搬出网格修的，不是把裁切关掉");
	eq(LINES.filter((l) => l.includes("top: DRAWER_ROW_H")).length, 0, "absolute top:DRAWER_ROW_H 全文件计数 0：技能面板（0.6.5 T15）与标签编辑行（0.8.6 t4）两块展开块都已改成网格外的 fixed（旧钉「只剩标签行一处」随实现改钉）");
	eq(stripComments(LINES[lineWith("const DRAWER_ROW_H =")]).replace(/[^0-9]/g, ""), "44", "DRAWER_ROW_H 仍是 44（卡片上浮量＝抽屉行高，没被顺手改）");
	const rev = SRC.match(/const CARD_ART_ASSET_REV = "([0-9.]+)";/);
	/* 0.7.0 t8 同步：这里原本钉 /^0\.6\.[3-9]$/，意图是「抽屉/技能面板那次改动没顺手改卡图版本号」。
	   版本升到 0.7.0 之后那条字面钉必然红，所以改钉真正的不变量：CARD_ART_ASSET_REV 必须等于
	   package.json 的 version（三处版本同源由 tests/verify-card-art.mjs §8b 统一钉；本套件只保证
	   没有谁单独动它）。这样每轮发版 bump 不必再来翻这一条。 */
	const pkgVersion = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
	ok(!!rev && rev[1] === pkgVersion, `卡图资源版本号与 package.json 同源（实测 CARD_ART_ASSET_REV=${rev && rev[1]}，package.json=${pkgVersion}）—— 抽屉/技能面板那次改动没有单独动它`);
	eq([...SRC.matchAll(/accept: "\.md/g)].length, 1, "全文件只有技能面板这一处 .md 选择器");
	ok(!SRC.includes("submitSkill"), "旧的技能提交函数全文件绝迹（拆成 deleteSkillFile／saveSkillFile 两条明确路径）");
	ok(!SRC.includes('"保存技能"'), "全文件不再有「保存技能」按钮文案");
}

if (fails.length) {
	console.log(`FAIL — ${fails.length} 条不过（共 ${passed + fails.length} 条）`);
	fails.forEach((f) => console.log(`  · ${f}`));
	process.exitCode = 1;
} else {
	console.log(`verify-drawer-skill: ${passed} 条断言全过（0.6.5 T15 技能单行浮层 ＋ fixed 锚定）`);
}
