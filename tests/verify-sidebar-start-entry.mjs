/*
 * tests/verify-sidebar-start-entry.mjs — 0.9.0 需求④ 客户端侧静态断言（t13）
 *
 * 钉三件事（全部对着 client/index.js 的实文；G 段还把 guide 的 icon 组件切出现场渲染一次）：
 *   G) guide 入口注册：rightTabs.register 带显式 id + guide 数组；成员形状
 *      {id,order,title,description,icon}（契约 dsh-client-ui-sidebar-right README.zh.md:83，
 *      活样本 browser-skill lib/client.cjs:4778-4788）；kind 不变（comfyui-assets）；
 *      客户端不自己写 openTab 跳转进 guide（点击由宿主 openTab(selected.kind,{replaceTab:true}) 完成）。
 *   S) 无会话兜底：AssetsPanel 有 sessionLocked/effectiveScope；sessionLocked 判据是
 *      sessionId 非字符串或空（trim 后）；锁档时 useState 初值强制 "all"；load/silentRefresh
 *      的 assetQuery 用 effectiveScope（不再拿空 sessionId 撞服务端 400）；localStorage 回写
 *      effect 有 sessionLocked 短路（强制档不写回 ASSET_PREFS）；「当前会话」页签 disabled + 中文
 *      title；不出现裸 "400" 当作界面文案的路径（错误行还是中文文案 + 既有重试括号）。
 *   R) 恢复：拿到 sessionId 后（sessionLocked=false）scope 走既有 bootPrefs / localStorage 覆盖
 *      行为；既有空守卫文案不被破坏。
 *
 * 跑法：node tests/verify-sidebar-start-entry.mjs
 */
"use strict";

import fs from "node:fs";
import path from "node:path";
import url from "node:url";

const here = path.dirname(url.fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, "..", "client", "index.js"), "utf8");
const lines = source.split(/\r?\n/);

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
const eq = (actual, expected, label) =>
	ok(Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected), `${label} — got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);

const lineWith = (needle, from = 0) => {
	const index = lines.findIndex((line, i) => i >= from && line.includes(needle));
	if (index < 0) throw new Error(`anchor not found: ${needle}`);
	return index;
};
const stripComments = (code) => code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
/** 从 startNeedle 那行起到「花括号重新配平」为止的整段（含注册对象字面量）。 */
const blockFrom = (startNeedle) => {
	const start = lineWith(startNeedle);
	let depth = 0;
	let opened = false;
	const collected = [];
	for (let index = start; index < lines.length; index += 1) {
		const line = lines[index];
		collected.push(line);
		for (const ch of line) {
			if (ch === "{") {
				depth += 1;
				opened = true;
			} else if (ch === "}") depth -= 1;
		}
		if (opened && depth === 0) return collected.join("\n");
	}
	throw new Error(`unbalanced braces for ${startNeedle}`);
};

/* ---- G) guide 入口注册 -------------------------------------------------------- */

// 注册调用本体（从 register 行到对象字面量闭合）
const registerBlock = blockFrom('rightTabs.register({');
const registerCode = stripComments(registerBlock);
ok(registerCode.includes('id: "dsh-comfyui.assets"'), "G1 注册仍带 id dsh-comfyui.assets（页签类型身份不变）");
ok(registerCode.includes('kind: "comfyui-assets"'), "G2 kind 仍是 comfyui-assets（宿主 openTab(selected.kind) 落到本插件页签）");
ok(registerCode.includes('multiple: false'), "G3 multiple:false 未变");
ok(registerCode.includes('title: () => "ComfyUI 资产"'), "G4 页签标题未变");

ok(/guide:\s*\[/.test(registerCode), "G5 rightTabs.register 带 guide 字段（开始页入口的注册形态，README.zh.md:83）");
eq([...registerCode.matchAll(/guide:\s*\[/g)].length, 1, "G6 guide 字段只有一处（一张卡，不铺第二张）");
ok(/guide:\s*\[\s*\{\s*id:\s*"assets"/.test(registerCode), "G7 guide 条目显式写 id:\"assets\"（宿主不给 entry.id 兜底，必须自带）");
ok(/order:\s*55\b/.test(registerCode), "G8 guide 条目 order:55（排在宿主五张卡之间的空位）");
ok(/title:\s*\(\)\s*=>\s*"ComfyUI 资产"/.test(registerCode), "G9 guide 卡标题「ComfyUI 资产」");
ok(/description:\s*\(\)\s*=>\s*"[^"]*ComfyUI[^"]*"/.test(registerCode), "G10 guide 卡带中文 description（活样本 browser-skill 同为 () => 字符串）");
ok(/icon:\s*ComfyLogoGlyph\b/.test(registerCode), "G11 guide 卡 icon 传的是【组件引用 ComfyLogoGlyph】（宿主 jsx(Icon,{size}) 要的是函数/类类型）");
ok(!/icon:\s*\{/.test(registerCode), "G11b 严禁 icon: {…} 对象形状——宿主 EntryBox 把 entry.icon 当 jsx 类型调用（dsh-client-ui-sidebar-right lib/client.js:517-549），交对象会抛「Element type is invalid … got: object」，整棵 guide 树连带宿主自带五张卡一起白掉（真机症状：开始页一个按钮都没有）");
ok(!/icon:\s*ComfyLogoGlyph\s*\(/.test(registerCode), "G11c 不是先调用一次再把元素塞进去（icon: ComfyLogoGlyph(…) 交出的是元素而非类型）");
ok(!/icon:\s*\(/.test(registerCode), "G11d 也不是就地写个箭头组件（注册每跑一次就换一个类型，图标会被重建）");
ok(/title:\s*\(\)\s*=>/.test(registerCode) && /description:\s*\(\)\s*=>/.test(registerCode), "G12 title/description 都是 () => 字符串（宿主按活样本形状调用，不是裸字符串）");

// 客户端不替宿主写跳转：guide 卡的点击是宿主 openTab(selected.kind,{replaceTab:true})（:632-634）
ok(!/replaceTab/.test(registerCode), "G13 guide 注册块内没有客户端自写的 replaceTab/openTab（跳转归宿主）");
// 既有 openAssets（会话页头按钮那条路）保持原样，两条入口互不影响
const openAssetsIdx = lineWith("const openAssets = () => {");
const openAssetsBlock = stripComments(lines.slice(openAssetsIdx, lineWith("ctx.effect(", openAssetsIdx)).join("\n"));
ok(openAssetsBlock.includes('openTab("comfyui-assets")'), "G14 会话页头按钮那条 openAssets 路仍走 sidebarRight.openTab（不受 guide 影响）");

/* ---- G2) guide 卡 icon 的【可渲染性】：把组件真身切出现场渲染 --------------------- */
// G11 只能证明形状对；这里把 client/index.js 里的 ComfyLogoGlyph 切出来真跑一遍，
// 证明宿主 jsx(Icon,{size:22|26}) 拿到的确实是一个能产出 <svg> 的函数类型。
ok(/function ComfyLogoGlyph\(\{ size = 26, className \}\)/.test(source), "G15 有 module 级 function ComfyLogoGlyph({ size = 26, className })（声明提升 + 稳定引用）");
eq([...source.matchAll(/function ComfyLogoGlyph\b/g)].length, 1, "G16 全文件只声明一处 ComfyLogoGlyph（不重复定义、不两处漂移）");
const glyphBlock = blockFrom("function ComfyLogoGlyph({ size = 26, className }) {");
ok(glyphBlock.includes("COMFY_LOGO_PATH"), "G17 复用的是页头资产按钮同一枚官方标志常量 COMFY_LOGO_PATH（两处入口同一枚图标）");
const stubH = (tag, props, ...kids) => ({ tag, props, kids });
// eslint-disable-next-line no-new-func
const ComfyLogoGlyphEval = new Function("h", "COMFY_LOGO_PATH", `${glyphBlock}\nreturn ComfyLogoGlyph;`)(stubH, "MOCK_LOGO_PATH");
eq(typeof ComfyLogoGlyphEval, "function", "G18 求值出来是函数——宿主 jsx(Icon,{size}) 需要的就是这种类型（对象形状在这里直接抛，正是真机零按钮的成因）");
const glyph22 = ComfyLogoGlyphEval({ size: 22 });
eq(glyph22.tag, "svg", "G19 渲染根节点是 <svg>（不是 <div> 背景图，缩放不发虚）");
eq(glyph22.props.width, 22, "G20 宿主传的 {size:22} 落到 width");
eq(glyph22.props.height, 22, "G21 宿主传的 {size:22} 落到 height");
eq(ComfyLogoGlyphEval({}).props.width, 26, "G22 缺省 26（宿主带 description 的卡按 26px 档，正是我们这张卡的档）");
eq(ComfyLogoGlyphEval({ size: "abc" }).props.width, 26, "G23 size 不是正数时退回 26（宿主传什么都不会渲染出 0×0 的空白图标）");
ok(/^[-\d]+\s+[-\d]+\s+[-\d]+\s+[-\d]+$/.test(String(glyph22.props.viewBox)), "G24 带 viewBox（图标随 size 等比缩放而不变形）");
eq(glyph22.kids.map((kid) => kid.tag), ["rect", "path"], "G25 两层：底色块 + 标志路径");
eq(glyph22.kids[1].props.d, "MOCK_LOGO_PATH", "G26 path 的 d 来自 COMFY_LOGO_PATH（注入什么画什么，没抄第二份路径）");
eq(glyph22.kids[1].props.fill, "#F0FF41", "G27 标志黄 #F0FF41（ComfyUI 品牌色，与设置页/页头一致）");
eq(glyph22.kids[0].props.fill, "#111925", "G28 底色 #111925（品牌底色）");
eq(glyph22.props["aria-hidden"], "true", "G29 装饰图标 aria-hidden（读屏不重复念标题）");
ok(glyph22.props.style && glyph22.props.style.flexShrink === 0, "G30 style.flexShrink:0 —— CSS 全在 style 对象里（tests/verify-no-bare-style-props.mjs 的口径）");

/* ---- S) 无会话兜底（AssetsPanel） ---------------------------------------------- */

const panelStart = lineWith("function AssetsPanel({ sessionId, sendUser })");
const panelEnd = (() => {
	/* 结构性锚点（t12 改，根因与读数见 docs/0.9.11-stability-fix.md）：AssetsPanel 的结束 = 它下面第一个
	   【同级或更外层】的 function 声明。旧写法只看 trim 后以 `function ` 开头，两个毛病：面板里更深一层的
	   嵌套 function 会提前假结束；而面板一长（0.9.11 复测轮加了过大图提示挂载、路径引用副行等几行），
	   真结束——同级的 function ComfyLogoGlyph，现 :8352，距面板起点 1216 行——就滑出 1200 行的窗口，
	   整个 S 段直接 throw。现在按缩进判层级（面板声明自身缩进 2 个 tab：同级声明缩进相同，嵌套的更深），
	   行数只留作「锚点真找不到就响亮失败」的上界，不参与语义判断。今天的字节下两种写法切出同一段。 */
	const panelIndent = lines[panelStart].match(/^\s*/)[0].length;
	for (let index = panelStart + 1; index < Math.min(lines.length, panelStart + 2000); index += 1) {
		if (!lines[index].trimStart().startsWith("function ")) continue;
		if (lines[index].match(/^\s*/)[0].length > panelIndent) continue; // 面板内部的嵌套声明，不算结束
		return index;
	}
	throw new Error("AssetsPanel end not found");
})();
const panelCode = stripComments(lines.slice(panelStart, panelEnd).join("\n"));

ok(panelCode.includes('const sessionLocked = typeof sessionId !== "string" || sessionId.trim() === "";'), "S1 sessionLocked 判据：sessionId 非字符串或 trim 后为空");
ok(/useState\(sessionLocked \? "all" : bootPrefs\.scope\)/.test(panelCode), "S2 锁档时 scope 初值强制 \"all\"（不读 localStorage 的 session 偏好）");
ok(panelCode.includes("const effectiveScope = sessionLocked ? \"all\" : scope;"), "S3 effectiveScope：锁档恒 all，解锁后跟 scope state");
eq([...panelCode.matchAll(/assetQuery\(effectiveScope/g)].length, 2, "S4 load + silentRefresh 两处 fetch 都改用 effectiveScope（不再拿空 sessionId 撞 400）");
ok(!/assetQuery\(scope,/.test(panelCode), "S5 面板内不再有 assetQuery(scope,… 的裸 scope 取用（防回归）");
ok(/\[effectiveScope, sessionId\]/.test(panelCode), "S6 load 的依赖表带 effectiveScope（scope 变了会重读）");
ok(/\[effectiveScope, sessionId, markHighlight\]/.test(panelCode), "S7 silentRefresh 的依赖表带 effectiveScope");

// localStorage 回写：锁档期间短路
const prefsEffectStart = panelStart + lines.slice(panelStart, panelEnd).findIndex((line) => line.includes("ASSET_PREFS_KEY, JSON.stringify"));
const prefsEffectCode = stripComments(lines.slice(Math.max(panelStart, prefsEffectStart - 6), prefsEffectStart + 6).join("\n"));
ok(/if \(sessionLocked\) return;/.test(prefsEffectCode), "S8 localStorage 回写 effect 在锁档期间短路（强制 scope=all 不写回 ASSET_PREFS）");
ok(/\[sessionLocked, scope, cardSize, ratioIdx, kindFilter\]/.test(prefsEffectCode), "S9 回写 effect 依赖表带 sessionLocked（解锁那一帧能把既有偏好补写回去）");

// 「当前会话」页签锁死 + 中文解释
ok(/disabled:\s*sessionLocked/.test(panelCode), "S10 「当前会话」页签 disabled 绑 sessionLocked（锁成不可选）");
ok(panelCode.includes("还没有会话：先发一条消息让会话跑起来，这里才可选。"), "S11 锁死的页签有中文 title 说明（不出现裸 400）");
ok(/cursor:\s*sessionLocked \? "not-allowed" : "pointer"/.test(panelCode) && /opacity:\s*sessionLocked \? 0\.4 : 1/.test(panelCode), "S12 锁死的页签有可读的视觉降级（opacity/cursor）");
/* t10-F3：S13 原是 `!X || Y` 且 Y 与 S10 重复 ⇒ 恒真。改成三个独立可失败的断言：
   页签必须仍由 setScope("session") 驱动，且 disabled 与锁档 title 绑在同一个按钮上。 */
const sessionTab = (() => {
	const start = panelCode.indexOf('setScope("session")');
	if (start < 0) return "";
	const from = panelCode.lastIndexOf('h("button"', start);
	if (from < 0) return "";
	return panelCode.slice(from, start + 400);
})();
eq(sessionTab === "" ? 0 : 1, 1, 'S13a 找得到「当前会话」页签按钮（仍由 setScope("session") 驱动，解锁后可点回单会话视图）');
ok(/disabled:\s*sessionLocked/.test(sessionTab), "S13b 该按钮的 disabled 绑 sessionLocked（锁档不可选，不是移除按钮）");
ok(sessionTab.includes("还没有会话：先发一条消息让会话跑起来，这里才可选。"), "S13c 该按钮带锁档中文 title（与 disabled 同点，不是散落别处）");

// 界面不得出现裸 "400"：错误行保持「中文文案 + (重试)」结构；fetch 失败那条链没有把状态码直接当文案塞回界面的新路径
ok(panelCode.includes('status === "error" ? "重试" : ""'), "S14 错误行的重试括号结构未变（裸状态码不会以新形态顶到界面上）");
ok(!/"400"/.test(panelCode) && !/'400'/.test(panelCode), "S15 面板代码里没有硬编码的 400 文案");

/* ---- R) 恢复既有行为 / 既有空守卫不被破坏 -------------------------------------- */

// 既有默认与 localStorage 覆盖逻辑原样保留（readAssetPrefs 那段不动）
ok(source.includes('const ASSET_PREFS_KEY = "dsh-comfyui.assets.prefs.v1"'), "R1 ASSET_PREFS_KEY 原样（记忆键不改名）");
ok(source.includes("ASSET_SCOPES = [\"session\", \"all\"]"), "R2 ASSET_SCOPES 原样");
ok(/readAssetPrefs\s*=\s*\(\)\s*=>/.test(source), "R3 readAssetPrefs 仍在（localStorage 覆盖逻辑本体）");
ok(panelCode.includes("useState(readAssetPrefs)"), "R4 bootPrefs 仍走 readAssetPrefs（拿到 sessionId 后恢复既有默认/覆盖行为）");

// 既有空守卫文案不被破坏（0.9.0 只加锁，不删既有中文守卫）
const guardSamples = [
	"没拿到会话标识，这张卡提交不出去（宿主没给 sessionId）。",
];
for (const sample of guardSamples) ok(source.includes(sample), `R5 既有空守卫文案仍在：${sample.slice(0, 18)}…`);

// 0.9.0 的三处中文文案都是中文（无英文占位/裸状态码回填）
const zhAdded = [
	"还没有会话：先发一条消息让会话跑起来，这里才可选。",
	"只看本次会话生成的资产",
	"看本机全部 ComfyUI 资产（不限会话）",
];
for (const text of zhAdded) ok(source.includes(text), `R6 新增文案在源码里（中文）：${text.slice(0, 14)}…`);

/* ---- 环境与卫生 ----------------------------------------------------------------- */

// NUL 卫生：新增中文段不能带进 U+0000
let nulCount = 0;
for (const ch of source) if (ch.charCodeAt(0) === 0) nulCount += 1;
eq(nulCount, 0, "N1 client/index.js 全文 NUL 计数为 0");

// 不新增运行时依赖：package.json 的 dependencies 必须仍是 0.8.x 那 4 个 @deepseek-ai/*（本任务零新增）
const pkg = JSON.parse(fs.readFileSync(path.join(here, "..", "package.json"), "utf8"));
const depNames = Object.keys(pkg.dependencies ?? {}).sort();
eq(
	JSON.stringify(depNames),
	JSON.stringify(["@deepseek-ai/cosmokit", "@deepseek-ai/dsh-tools", "@deepseek-ai/dsh-util-values", "@deepseek-ai/schemastery"]),
	"N2 package.json 依赖名单一字不变（零新增运行时依赖）",
);

console.log(`verify-sidebar-start-entry: ${passed} passed, ${failures.length} failed`);
for (const label of failures) console.log(`  FAIL ${label}`);
if (failures.length > 0) process.exit(1);
console.log("ALL PASS");
