#!/usr/bin/env node
/*
 * verify-binding-node-cards.mjs —— dsh-comfyui 0.6.0 · C2（需求⑤：编辑页参数绑定按节点分组 +
 * ComfyUI 原生节点样式与社区配色）的离线静态/纯函数验收。跟 verify-drawer-align.mjs 一路：
 * 不起 ComfyUI、不 fork 进程、不联网、不写盘。
 *
 * 这个文件只做「代码层能证的事」，分五节：
 *   1) 纯函数归色：nodeAccentOf(classType, title) 按 class_type 归到社区习惯的六色 + 白兜底；
 *      验收样本 12 例（含 CLIPLoader 黄 / DualCLIPLoader 黄 / VAEDecode 红 / CLIPTextEncode 绿 /
 *      ColorMatchV2 白），并钉死「先 class_type、class 空才退回 title」与六档判定顺序。
 *   2) 纯函数分组：groupCandidatesByNode(candidates) —— 夹具里放【重复 node】（20 两次、105 两次）
 *      与【缺 node】的候选，断言组序＝图内首次出现序、组内按 input 名排、各组 items 加起来
 *      等于候选总数（一条不丢）、每条候选恰好出现一次。
 *   3) 编辑区结构（renderEditor 大括号配平切片 + 去注释）：候选行不再是平铺的
 *      「candidates.map ⇒ rows」，而是「按 nodeGroups 渲染节点卡，卡内 ...rows」；节点卡 header
 *      用 #id + class_type + 原 title，左侧 3px 是类别主色；行分隔 1px、圆角 8、body 半透明底。
 *   4) 候选行上的控件一样没少：title 属性 / #node . input / = 预览截断 / PH 下拉（含自定义输入）/
 *      即改即存的 setBinding(key, ...) 全在 renderCandidateRow 里。
 *   5) 防回退：编辑区玻璃容器、已绑定变量块（含解绑 ×）、二采放大倍率块仍在；「N 个候选」按
 *      candidateCount（分组后总数）写，不再按旧的 rows.length。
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
const eq = (actual, expected, what) => ok(Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);

const CLIENT_SRC = readFileSync(join(import.meta.dirname, "..", "client", "index.js"), "utf8");
const lines = CLIENT_SRC.split(/\r?\n/);
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");

const lineWith = (needle) => {
	const index = lines.findIndex((line) => line.includes(needle));
	ok(index >= 0, `锚点在 client/index.js 里：${JSON.stringify(needle)}`);
	return index;
};
/* 锚点行起、大括号配平收尾（同 panel_zh_order_fixture_test.cjs）：求值的是文件现势那份函数。 */
const braceBalance = (needle) => {
	const start = lineWith(needle);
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
	ok(false, `大括号配平失败：${JSON.stringify(needle)}`);
	return "";
};
/* 数组字面量切片：锚点行起、首个单独成行的 ]; 收尾（NODE_ACCENT_RULES 那种表）。 */
const arrayLiteral = (needle) => {
	const start = lineWith(needle);
	const end = lines.findIndex((line, index) => index > start && /^\s*\];\s*$/.test(line));
	ok(end > start, `数组字面量切片：${JSON.stringify(needle)}`);
	return end > start ? lines.slice(start, end + 1).join("\n").replace(/^\s*const\s+\w+\s*=\s*/, "") : "";
};

/* ---------- 1) 归色：NODE_ACCENT_RULES ＋ nodeAccentOf 全部来自源码求值 ---------- */
const RULES_SRC = arrayLiteral("const NODE_ACCENT_RULES = [");
const ACCENT_FN_SRC = braceBalance("const nodeAccentOf = (classType, title) => {");
ok(/const nodeAccentOf = \(classType, title\) => \{/.test(ACCENT_FN_SRC), "nodeAccentOf(classType, title) 是可切片求值的顶层纯函数");
const PURE = new Function(`const NODE_ACCENT_RULES = ${RULES_SRC};\n${ACCENT_FN_SRC}\nreturn { nodeAccentOf, NODE_ACCENT_RULES };\n`)();
const accent = PURE.nodeAccentOf;
ok(PURE.NODE_ACCENT_RULES.length === 6, "社区配色是六档（紫黄红蓝绿灰），白是兜底不是档位");
eq(
	PURE.NODE_ACCENT_RULES.map((rule) => rule[0]),
	["purple", "yellow", "red", "blue", "green", "gray"],
	"档位顺序固定＝紫→黄→红→蓝→绿→灰（CLIPTextEncode 不撞黄那条依赖这个顺序）",
);

/* 验收样本：12 例一个都不能归错色（顺带多塞几例常见的） */
const ACCENT_SAMPLES = [
	["UNETLoader", "purple"],
	["CheckpointLoaderSimple", "purple"],
	["LoraLoaderModelOnly", "purple"],
	["CLIPLoader", "yellow"],
	["DualCLIPLoader", "yellow"],
	["TripleCLIPLoader", "yellow"],
	["VAELoader", "red"],
	["VAEDecode", "red"],
	["EmptyLatentImage", "red"],
	["KSampler", "blue"],
	["BasicScheduler", "blue"],
	["RandomNoise", "blue"],
	["PrimitiveStringMultiline", "green"],
	["PrimitiveInt", "white"],
	["CLIPTextEncode", "green"],
	["TextEncodeQwenImageEditPlus", "green"],
	["LoadImage", "gray"],
	["ColorMatchV2", "white"],
	["ModelSamplingFlux", "white"],
	["IPAdapterAdvanced", "white"],
];
for (const [classType, want] of ACCENT_SAMPLES) eq(accent(classType, ""), want, `归色 ${classType}`);
/* 撞色检查：除白兜底外，每个样本恰好被一条档位命中（黄档的 clip.*loader 不吞 CLIPTextEncode）。 */
for (const [classType, want] of ACCENT_SAMPLES) {
	const hits = PURE.NODE_ACCENT_RULES.filter((rule) => rule[1].test(classType)).map((rule) => rule[0]);
	eq(hits.length === 1 ? hits : hits.length === 0 && want === "white" ? [] : hits, want === "white" ? [] : [want], `归色档位唯一命中：${classType}`);
}
/* class_type 优先，空了才退回 _meta.title；两个都空＝白 */
eq(accent("", "KSampler"), "blue", "class_type 空 → 按 title 兜底归蓝");
eq(accent("", "LoadImage"), "gray", "class_type 空 → 按 _meta.title 兜底归灰");
eq(accent("", ""), "white", "两个都没有 → 白");
eq(accent(undefined, undefined), "white", "入参 undefined 也不炸，落白");
eq(accent("VAEDecode", "正向提示词"), "red", "class_type 命中就不再看 title（红优先于绿的 Prompt 字样）");
/* 七档色值都在，且都是 hex（header 条左侧 3px 竖条引的就是这张表） */
const COLOR_SRC = braceBalance("const NODE_ACCENT_COLOR = {");
const COLORS = new Function(`return ${COLOR_SRC.replace(/^\s*const\s+NODE_ACCENT_COLOR\s*=\s*/, "")};`)();
for (const key of ["purple", "yellow", "red", "blue", "green", "gray", "white"]) ok(/^#[0-9a-fA-F]{6}$/.test(COLORS[key]), `配色表有 ${key} 且是 6 位 hex`);
ok(/^#2a2d34$/.test(COLORS.gray) === false, "灰档不是 header 底色（别把两者混成一个常量）");
ok(CLIENT_SRC.includes('const NODE_HEADER_BG = "#2a2d34";'), "节点卡 header 深灰条＝#2a2d34 系（ComfyUI 那种），集中成一个常量");

/* ---------- 2) 分组：groupCandidatesByNode 夹具（重复 node ＋ 缺 node ＋ 组内排序） ---------- */
const GROUP_FN_SRC = braceBalance("const groupCandidatesByNode = (candidates) => {");
ok(/const groupCandidatesByNode = \(candidates\) => \{/.test(GROUP_FN_SRC), "groupCandidatesByNode(candidates) 是可切片求值的顶层纯函数");
const groupCandidatesByNode = new Function(`return ${GROUP_FN_SRC.replace(/^\s*const\s+groupCandidatesByNode\s*=\s*/, "")};`)();

const CANDIDATES = [
	{ node: "20", class: "UNETLoader", title: "Load Diffusion Model", input: "unet_name", type: "COMBO", valuePreview: "flux1.safetensors" },
	{ node: "105", class: "PrimitiveStringMultiline", title: "正向提示词", input: "value", type: "STRING", valuePreview: "a cat", ph: "prompt" },
	{ node: "20", class: "UNETLoader", title: "Load Diffusion Model", input: "weight_name", type: "COMBO", valuePreview: "default" },
	{ node: "107", class: "PrimitiveStringMultiline", title: "负向提示词", input: "value", type: "STRING", valuePreview: "blurry" },
	{ node: "105", class: "PrimitiveStringMultiline", title: "正向提示词", input: "controls_node", type: "COMBO", valuePreview: "" },
	{ node: "30", class: "CLIPLoader", title: "Load CLIP", input: "clip_name", type: "COMBO", valuePreview: "clip_l.safetensors" },
	{ class: "LoadImage", title: "Load image", input: "image", type: "COMBO", valuePreview: "photo.png" },
	{ node: "105", input: "prefix", type: "STRING", valuePreview: "" },
];
const groups = groupCandidatesByNode(CANDIDATES);
eq(groups.length, 5, "五个节点组：20 / 105 / 107 / 30 / 缺 node 那个（重复 node 只成一卡）");
eq(groups.map((group) => group.node), ["20", "105", "107", "30", ""], "组序＝候选在图里第一次出现的顺序（服务端 graph 序，稳定不重排）");
eq(groups.reduce((sum, group) => sum + group.items.length, 0), CANDIDATES.length, "各组 items 加起来＝候选总数（分组一条不丢）");
eq(
	groups.map((group) => group.items.map((item) => item.input)),
	[["unet_name", "weight_name"], ["controls_node", "prefix", "value"], ["value"], ["clip_name"], ["image"]],
	"组内按 input 名排（同一节点的多个输入不会互相穿插）",
);
eq(
	[groups[0].classType, groups[0].title, groups[1].classType, groups[1].title],
	["UNETLoader", "Load Diffusion Model", "PrimitiveStringMultiline", "正向提示词"],
	"组的 class_type／title 取该节点候选带来的那份（给卡头和归色用）",
);
eq(
	[groups[3].classType, groups[3].title],
	["CLIPLoader", "Load CLIP"],
	"同一条候选的 node 重复出现也不会把 class/title 抹空",
);
eq(groups[4].node, "", "缺 node 的候选照样成组（key 空串），不会被丢掉");
eq(groups[4].classType, "LoadImage", "缺 node 那组照样带 class（卡头写「未标注节点」时归色仍按 class）");
/* 每条候选恰好出现一次：按 node|input 多重集合比对 */
const flatKeys = groups.flatMap((group) => group.items.map((item) => `${item.node}|${item.input}`)).sort();
eq(flatKeys, CANDIDATES.map((item) => `${item.node}|${item.input}`).sort(), "每条候选恰好出现一次（既不重复也不漏；分组只搬行，不动候选本身）");
eq(groupCandidatesByNode([]).length, 0, "空候选 → 空分组（编辑区走「这张图里没有可绑定的输入」那句）");
eq(groupCandidatesByNode(undefined).length, 0, "candidates 缺失 → 空数组，不抛错");
ok(groups.every((group) => group.items.length > 0), "每个节点组至少一行（不会出现空卡）");
/* 卡头/归色吃的就是组上的 class_type/title：class 缺失的组走 title 兜底那条路 */
const noMeta = groupCandidatesByNode([{ node: "9", input: "seed", valuePreview: "0" }]);
eq([noMeta[0].classType, noMeta[0].title], ["", ""], "候选没带 class/title → 组上都是空串（卡头写「未标注节点」，归色落白）");

/* ---------- 3) 编辑区结构：按节点分组渲染节点卡（renderEditor 去注释切片） ---------- */
const EDITOR = stripComments(braceBalance("const renderEditor = () => {"));
ok(EDITOR.length > 800, "编辑态整块还在 renderEditor 里（锚点找得到才算结构在）");
/* 基线翻转（0.6.2 C6）：0.6.1 这里钉的是「喂 editor.candidates、不过滤」，C6 明确要过滤掉
   被剪改写链节点与未安装（opaque）节点，所以改钉「先过纯函数再分组」。过滤是顶层纯函数
   visibleAnalyzeCandidatesOf：无 bypass / 无 opaque 时它返回【同一个数组引用】，
   旧条目的分组结果与 0.6.1 逐字节一致。 */
ok(EDITOR.includes("const visibleCandidates = visibleAnalyzeCandidatesOf(editor);") && EDITOR.includes("const nodeGroups = groupCandidatesByNode(visibleCandidates);"), "编辑区把候选按节点分组（候选先过 visibleAnalyzeCandidatesOf 这道纯函数过滤）");
ok(!EDITOR.includes("groupCandidatesByNode(editor.candidates || [])"), "0.6.1 那行「不过滤」的写法已不在（C6 要求过滤被剪链与 opaque 节点）");
ok(EDITOR.includes("const candidateCount = nodeGroups.reduce((sum, group) => sum + group.items.length, 0);"), "候选总数按分组后的 items 汇总（跟分组前同数）");
ok(EDITOR.includes("...nodeGroups.map(renderNodeCard),"), "参数绑定那块渲染的是【节点卡列表】，不再是一串平铺候选行");
ok(!/const rows = \(editor\.candidates \|\| \[\]\)\.map/.test(EDITOR), "旧的「candidates.map ⇒ 一平铺行」写法绝迹");
ok(EDITOR.includes("const rows = group.items.map(renderCandidateRow);"), "每卡的行来自该组候选（组内行还是同一个 renderCandidateRow）");
ok(EDITOR.includes("...rows,"), "卡内仍然是 ...rows（panel_zh_order 钉的那条不变：候选行照旧全量列出）");
ok(EDITOR.includes("nodeAccentOf(group.classType, group.title)"), "卡头的类别色按该节点的 class_type（可带 title 兜底）算");
ok(EDITOR.includes("const renderCandidateRow = (candidate) => {"), "候选行抽成了具名函数（分组与旧行为同一份行渲染）");

/* 0.6.1 C5：节点卡样式＝整卡类别主色底（浅渐层）＋同色边框 ＋ 深灰 header 只写节点名 ＋ 8px 圆角 */
ok(EDITOR.includes("backgroundColor: NODE_HEADER_BG"), "header 条底色仍取 NODE_HEADER_BG（#2a2d34 系，衬托浅色卡身）");
const CARD_FN = stripComments(braceBalance("const renderNodeCard = (group, groupIndex) => {"));
ok(/background: `linear-gradient\(180deg, \$\{accentColor\}[0-9a-fA-F]{2}, \$\{accentColor\}[0-9a-fA-F]{2}\)`/.test(CARD_FN), "整卡底色＝该节点类别主色的浅渐层（accentColor 两处带 alpha，整卡可见着色）");
ok(/border: `1px solid \$\{accentColor\}`/.test(CARD_FN) && /borderBottom: `1px solid \$\{accentColor\}`/.test(CARD_FN), "卡身 1px 边框 ＋ header 下边框都取同一类别主色");
ok(!/borderLeft: `3px solid/.test(CARD_FN), "旧的「只有左侧 3px 竖条代表配色」写法绝迹");
ok(!CARD_FN.includes('backgroundColor: "var(--dsw-alias-bg-layer-2)"') && !CARD_FN.includes('glassMix("bg-layer-2"'), "卡身不再用中性 token 底（换成类别色底）");
ok(!/marginTop/.test(CARD_FN), "卡片自己不再管 marginTop（间距交给网格 gap，卡片不再各占整行）");
ok(EDITOR.includes('borderRadius: "8px"'), "节点卡圆角 8px（契约值）");
ok(EDITOR.includes("color: NODE_HEADER_TEXT"), "header 文字取 NODE_HEADER_TEXT 常量（浅色卡身上的深色 header，文字可读）");
ok(EDITOR.includes('whiteSpace: "nowrap"'), "header 文字 nowrap（配省略号，不折行）");
ok(/group\.title \|\| group\.classType \|\| "未标注节点"/.test(CARD_FN), "卡顶只显示节点名：_meta.title 优先，无 title 退 class_type，再没有写「未标注节点」");
ok(!CARD_FN.includes('`${group.node || "?"} ${group.classType'), "卡顶不再显示 #<id> class_type 组合");
ok(/title: `#\$\{group\.node \|\| "\?"\} \$\{group\.classType \|\| ""\}`/.test(CARD_FN), "#<id> 与 class_type 只留在悬停 title 里");
ok(!CARD_FN.includes('group.title || ""'), "卡顶不再有第二行（右侧那条原 title span 已并进节点名）");
ok(!/index \+ 1|第 \$\{|\bidx\b/.test(CARD_FN + stripComments(braceBalance("const renderCandidateRow = (candidate) => {"))), "卡与行里都没有参数编号");
/* 组内分隔行：候选行自带 1px 上边框 ⇒ 行与行之间 1px 分隔；header 自己不重复压一条双线 */
const ROW_FN = stripComments(braceBalance("const renderCandidateRow = (candidate) => {"));
ok(ROW_FN.includes('borderTop: "1px solid var(--dsw-alias-border-l1)"'), "候选行有 1px 上边框＝组内行分隔（同原生节点的行缝）");

/* ---------- 4) 候选行＝参数名 ＋ 值预览 ＋ 控件（0.6.1 C5：不再摆节点名，也没有 #node . input 坐标） ---------- */
ok(ROW_FN.includes("}, candidate.input)"), "行上第一个可见文字是参数名（input）");
ok(!ROW_FN.includes("candidate.title || candidate.class"), "行上不再显示节点 title/class_type（参数旁边不需要节点名）");
ok(!ROW_FN.includes('`#${candidate.node} . ${candidate.input}`'), "行上的 #<id> . <input> 坐标已删除（节点名只在卡顶）");
ok(/title: `\$\{candidate\.input\}（图内节点 #\$\{candidate\.node\}）`/.test(ROW_FN), "行只在悬停 title 里带 #<id>，够排查又不占版面");
ok(ROW_FN.includes("`=${candidate.valuePreview ?? \"\"}`") || ROW_FN.includes("= ${candidate.valuePreview ?? \"\"}"), "行上有输入当前值预览（valuePreview，服务端已截断）");
ok(ROW_FN.includes("candidate.ph ? h("), "已含 {{ph}} 的候选仍给标记");
ok(ROW_FN.includes("const options = [{ value: \"\", label: \"（不绑定）\" }, ...PH_VOCAB.map((ph) => ({ value: ph, label: ph })), { value: \"__custom\", label: \"自定义…\" }];"), "PH 下拉：不绑定 / 内置 PH_VOCAB / 自定义 三档都在");
ok(ROW_FN.includes("value: selValue, onChange: (event) => setBinding(key, event.target.value)"), "下拉改动仍走 setBinding(key, ph)（即改即存，路径不变）");
ok(ROW_FN.includes('placeholder: "自定义占位符名"'), "自定义占位符输入框还在");
ok(ROW_FN.includes("const key = `${candidate.node}|${candidate.input}`;"), "绑定 key 仍是 node|input（分组不影响 key 的形状）");

/* ---------- 6) 0.6.1 C5：窄卡多列 / 不横向溢出 / 卡顶单行 ---------- */
const gridMatch = /auto-fill, minmax\((\d+)px, 1fr\)\)", gap: "(\d+)px/.exec(EDITOR);
ok(Boolean(gridMatch), "节点卡容器改成 repeat(auto-fill, minmax(<n>px, 1fr)) 网格（卡片不再各占整行）");
const MIN_W = gridMatch ? Number(gridMatch[1]) : 0;
const GAP_W = gridMatch ? Number(gridMatch[2]) : 0;
ok(MIN_W > 0 && MIN_W <= 200, `单卡最小宽度 ${MIN_W}px ≤ 200px（契约要求，比 0.6.0 的整行卡明显缩窄）`);
ok(Math.floor((480 + GAP_W) / (MIN_W + GAP_W)) >= 2, `480px 面板宽按 ${MIN_W}px 轨 ＋ ${GAP_W}px gap 起 ${Math.floor((480 + GAP_W) / (MIN_W + GAP_W))} 列 ⇒ 同一行并排 ≥2 张卡`);
ok(EDITOR.includes('alignItems: "start"'), "网格 alignItems:start（同行窄卡高度不齐时不互相拉伸）");
ok(CARD_FN.includes('overflow: "hidden"') && ROW_FN.includes('minWidth: "0"') && ROW_FN.includes('maxWidth: "100%"'), "卡 overflow:hidden ＋ 行 minWidth:0 / 控件 maxWidth:100% ⇒ 窄卡里不横向溢出");
ok(!ROW_FN.includes('minWidth: "110px"') && !ROW_FN.includes('maxWidth: "180px"'), "旧的固定列宽（110px 节点名列 / 180px 预览）已删，版面随列宽伸缩");
eq((CARD_FN.match(/textOverflow: "ellipsis"/g) || []).length, 1, "卡顶只有一条会省略的文字＝节点名那一行（卡顶不再有第二行）");
ok(EDITOR.includes("...nodeGroups.map(renderNodeCard),") && EDITOR.includes('gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))"'), "分组结果整体喂进这个网格：一节点一卡、顺序＝分组顺序，候选不丢");

/* ---------- 7) 防回退：编辑区其它块与玻璃容器没被动过 ---------- */
ok(EDITOR.includes('glassMix("bg-layer-1"'), "编辑区玻璃容器还在（半透明底仍从 token 派生）");
ok(EDITOR.includes("glassBlock") && EDITOR.includes("已绑定变量"), "「已绑定变量」玻璃块还在（置顶那块没删）");
ok(EDITOR.includes("...boundChips.map") && EDITOR.includes("onClick: () => unbindVariable(chip.key)"), "chip 上的 ×＝解绑即存，路径没变");
ok(EDITOR.includes("二采放大倍率 upscale") && EDITOR.includes("hasUpscale"), "「二采放大倍率 upscale」块还在（hasUpscale 条件不变）");
ok(EDITOR.includes('patchDefault("upscale"'), "倍率改动仍写 defaults");
ok(EDITOR.includes("${candidateCount}"), "「参数绑定（N 个候选…）」那行按 candidateCount 写");
ok(!EDITOR.includes("参数绑定（${rows.length}"), "旧的 rows.length 计数写法绝迹（rows 现在是组内行数组）");
ok(EDITOR.includes("这张图里没有可绑定的输入"), "没有候选时那句话照旧（空态没丢）");
ok(CLIENT_SRC.includes("const renderEditor = () => {") && CLIENT_SRC.includes("const renderCandidateRow = (candidate) => {"), "renderEditor / renderCandidateRow 两个锚点都在文件现势里（切片自证）");

console.log(`\n${failed === 0 ? "ALL PASS" : "FAILURES"}: ${assertions - failed}/${assertions} checks`);
process.exit(failed === 0 ? 0 : 1);
