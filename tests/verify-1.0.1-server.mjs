#!/usr/bin/env node
/* tests/verify-1.0.1-server.mjs — v1.0.1 服务端两条（T2）
 *
 * R2 局部重绘的标记颜色：lib/workflows.js 认 comfyui-kjnodes 的 DrawMaskOnImage（识别只用 class_type +
 *   输入名 color；显示名 "Draw Mask On Image" 是 _meta.title，不在保存的 API graph 里，所以永不参与匹配），
 *   autoBind 规则 R19b 只在 kind==="inpaint" 时把【排序第一枚】绑成 ph=mask_color；运行期走 applyBindings
 *   那条唯一写值通道（没有第二条私路）；comfy_inspect 对这条链给出 maskColor{value,source,node} + maskColorNote，
 *   三档优先级 = 条目默认值 mask_color → 图里该节点自己写的 color 字面 → 节点自带默认（"0, 0, 0"，
 *   mask_nodes.py:1514）。★ 队长裁定：值【跟着工作流实际 color】，(0, 0, 255) 只是格式样例 —— 本文件用
 *   真 fixture 的蓝色与另一条图的红/绿对照，证明没有任何一处硬编码颜色。认不出节点 / color 由上游连线 /
 *   值是 {{...}} 占位符 ⇒ 整个字段不出（不编一个看着像默认的色）。
 *
 * R5 画廊位置服务端固定：resolveGalleryPosition 与 view().effective 恒 dialog；旧 settings.json 里的
 *   "strip" 照原样读进 stored、导出导入照带、旧 web bundle 的 POST 仍 200（不 400、不丢数据），只是不再
 *   参与答案；parsePatch 的收值/校验保留（一次校验全部键，回 400 会把那次保存的其它设置一起弄坏）。
 *   完整语义在 tests/verify-gallery-position.mjs（80 枚），这里只钉契约要求的四枚。
 *
 * R6 附件托盘：recon 判定不需要新服务端接口（图走既有 POST /comfyui/assets/ingest；音视频本机没有上传
 *   路由）。最后一节把这枚判定钉成断言，免得后来人以为本卡漏了服务端半边。
 *
 * 零子进程、零网络；写盘只在 mkdtemp。不碰用户 settings.json 与 store/。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
	MASK_COLOR_INPUT,
	MASK_COLOR_NODE_CLASS,
	MASK_COLOR_NODE_DEFAULT,
	MASK_COLOR_PH,
	MASK_COLOR_CELL_STATES,
	MASK_COLOR_SOURCES,
	PH_VOCAB,
	RESIZE_PH,
	applyBindings,
	autoBind,
	checkBindings,
	createWorkflowStore,
	detectRewriteChain,
	maskColorBindingOf,
	maskColorAnswer,
	maskColorRows,
} from "../lib/workflows.js";
import { withMaskColorBinding, withInpaintDenoiseBinding } from "../lib/inpaint.js";
import { maskColorNoteOf } from "../lib/inspect.js";
import { inspectWorkflows } from "../lib/inspect.js";
import { GALLERY_POSITIONS, GALLERY_POSITION_FIXED, POSITIONS, createSettingsStore } from "../lib/settings.js";
import { registerSettingsRoutes } from "../lib/routes/settings.js";
import { ROUTE_BASE } from "../lib/http.js";
import { ASSET_INGEST_ROUTE_PATH } from "../lib/routes/assets.js";
import { INGEST_ALLOWED_KINDS } from "../lib/assets.js";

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
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const has = (list, ph) => list.filter((b) => b.ph === ph).map((b) => `${b.node}.${b.input}`);
const scratchDirs = [];
const freshDir = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
};
const quietLog = { warn() {}, log() {} };
const WF_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "workflows.js"), "utf8");
const IDX_SRC = readFileSync(join(import.meta.dirname, "..", "index.js"), "utf8");
const SETTINGS_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "settings.js"), "utf8");

/* ---------- 0. 词表与常量 ---------- */
eq(MASK_COLOR_PH, "mask_color", "ph 就是 mask_color（需求给的命名）");
eq(MASK_COLOR_NODE_CLASS, "DrawMaskOnImage", "识别用的 class_type 逐字 = DrawMaskOnImage（kjnodes mask_nodes.py:1514）");
eq(MASK_COLOR_INPUT, "color", "写入的输入名逐字 = color（该节点 INPUT_TYPES 的 required 拼法）");
eq(MASK_COLOR_NODE_DEFAULT, "0, 0, 0", "节点自带默认是 0, 0, 0 —— 报告用的兜底，不是插件挑的颜色");
ok(PH_VOCAB.includes(MASK_COLOR_PH), "服务端 PH_VOCAB 收了 mask_color（导入闸门 IMPORT_PH_VOCAB 由 PH_VOCAB 展开，见 §6）");
eq(PH_VOCAB.filter((ph) => ph === MASK_COLOR_PH).length, 1, "词表里 mask_color 只出现一次（不重复登记）");
// mask_color 插在 mask_name 之后、target_*/resize_* 之前：那两块的位次语义（slice(-7) 等）不能被新键顶掉
eq(PH_VOCAB.indexOf(MASK_COLOR_PH), PH_VOCAB.indexOf("mask_name") + 1, "mask_color 紧跟 mask_name（同一根蒙版链）");
eqJson(PH_VOCAB.slice(-RESIZE_PH.length), RESIZE_PH, "表尾仍是 resize_* 那七枚（新键没有把它们后移）");
ok(/const IMPORT_PH_VOCAB = new Set\(\[\.\.\.PH_VOCAB/.test(readFileSync(join(import.meta.dirname, "..", "lib", "routes", "settings.js"), "utf8")), "导入闸门是从 PH_VOCAB 展开的 ⇒ mask_color 自动进得了导入包（不另开白名单）");

/* ---------- 1. 识别：真 fixture + 反证 ---------- */
const H3 = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "inpaint-h3-real.json"), "utf8"));
const h3ColorNodes = Object.keys(H3).filter((id) => H3[id].class_type === MASK_COLOR_NODE_CLASS);
eq(h3ColorNodes.length, 1, "fixture 里有一枚 DrawMaskOnImage（真用户导出，不是编的图）");
const h3ColorNode = h3ColorNodes[0];
const h3ColorValue = H3[h3ColorNode].inputs.color;
ok(typeof h3ColorValue === "string" && h3ColorValue.trim() !== "", "fixture 那一格写的是字符串颜色");
eq(h3ColorValue, "0, 0, 255", "★ 真图写的是蓝色 0, 0, 255（下面所有断言都用它，证明值来自图，不是插件塞的）");
const rows = maskColorRows(H3);
eq(rows.length, 1, "maskColorRows 在真图上认出一行");
eqJson([rows[0].node, rows[0].input], [h3ColorNode, MASK_COLOR_INPUT], "认出的就是那枚节点的 color 输入");
eq(rows[0].value, h3ColorValue, "行里带的值就是图里那一格的原文（识别不改写、不换算）");
eq(detectRewriteChain(H3).chain.length, 0, "H3 没有提示词改写链 ⇒ 本次识别口径不受旁路影响");

// 反证一：显示名不是识别依据（保存的 API graph 里没有它）
const renamed = { "7": { class_type: MASK_COLOR_NODE_CLASS, _meta: { title: "随便叫的名" }, inputs: { image: "x", mask: "y", color: "1, 2, 3" } } };
eq(maskColorRows(renamed).length, 1, "换掉 _meta.title 照样认（显示名不参与匹配）");
// 反证二：别的类、别的输入名一律不认
const lookalikes = {
	"1": { class_type: "LoadImageMask", inputs: { image: "m.png", color: "0, 0, 255" } },
	"2": { class_type: "DrawMaskOnImage", inputs: { image: "x", mask: "y", colour: "0, 0, 255" } },
	"3": { class_type: "DrawMaskOnImagePlus", inputs: { image: "x", mask: "y", color: "0, 0, 255" } },
	"4": { class_type: MASK_COLOR_NODE_CLASS, inputs: { image: "x", mask: "y", color: "9, 9, 9" } },
};
eqJson(maskColorRows(lookalikes).map((row) => ({ node: row.node, input: row.input })), [{ node: "4", input: "color" }], "只认 class_type 逐字 + 输入名逐字：同名不同类、同类不同输入名、前缀相似类都不认");
// 反证三：卸载了的自定义节点存成 class_type "" ⇒ 认不出来，也不编默认色
const opaque = { "5": { class_type: "", inputs: { image: "x", mask: "y", color: "0, 0, 255" } } };
eq(maskColorRows(opaque).length, 0, "class_type 为空（自定义节点没装）⇒ 认不出（诚实的漏，胜过编一条绑定）");
eq(maskColorAnswer(opaque, { kind: "inpaint", bindings: [], defaults: {} }), null, "认不出的图 comfy_inspect 整字段不出：不给它编一个 0, 0, 0");
// 反证四：color 由上游连线供给 ⇒ 那一格没有可承诺的字面值
const wired = {
	"6": { class_type: "PrimitiveStringMultiline", inputs: { value: "255, 0, 0" } },
	"7": { class_type: MASK_COLOR_NODE_CLASS, inputs: { image: "x", mask: "y", color: ["6", 0] } },
};
eq(maskColorRows(wired).length, 0, "color 接了上游连线 ⇒ 没有可绑的字面行（连不上的输入不绑，与既有 checkBindings 口径一致）");
eq(checkBindings(wired, [{ node: "7", input: "color", ph: MASK_COLOR_PH }], "inpaint").length > 0, true, "把连线的 color 绑成 mask_color 会被 checkBindings 判违规（除 edit 的强制尺寸外，连线绑定一律不收）");
// 反证五：多枚 DrawingMask 时排序稳定，只取第一枚
const multi = {
	"10": { class_type: MASK_COLOR_NODE_CLASS, _meta: { title: "Draw Mask On Image 2" }, inputs: { image: "x", mask: "y", color: "0, 255, 0" } },
	"9": { class_type: MASK_COLOR_NODE_CLASS, _meta: { title: "Draw Mask On Image 1" }, inputs: { image: "x", mask: "y", color: "0, 0, 255" } },
	"3": { class_type: MASK_COLOR_NODE_CLASS, inputs: { image: "x", mask: "y", color: "255, 0, 0" } },
};
// trailingTitleNumber: 标题尾号优先，没尾号的是 0（lib/workflows.js:907），再按节点号排 —— 与 R19 挑蒙版行同一口径
eqJson(maskColorRows(multi).map((row) => row.node), ["3", "9", "10"], "多枚时排序 = 无尾号(0) → 标题尾号 1 → 标题尾号 2（与 R19 蒙版行同一口径，结果稳定可预期）");
eqJson(has(autoBind(multi, "inpaint"), MASK_COLOR_PH), ["3.color"], "多枚也只绑排序第一枚（一个诚实的旋钮，胜过几个同名旋钮）");

/* ---------- 2. autoBind：只在 inpaint 绑，且不重复绑 ---------- */
const bindings = autoBind(H3, "inpaint");
eqJson(has(bindings, MASK_COLOR_PH), [`${h3ColorNode}.${MASK_COLOR_INPUT}`], "★ inpaint 自动绑定把该节点的 color 绑成 ph=mask_color");
eq(checkBindings(H3, bindings, "inpaint").length, 0, "autoBind 的结果过 checkBindings 零违规（面板存盘/导入包都不会因此报错）");
for (const kind of ["image", "edit", "outpaint", "upscale", "video", "tts"]) {
	eq(has(autoBind(H3, kind), MASK_COLOR_PH).length, 0, `kind=${kind} 不绑 mask_color（同一张图，别种 kind 没有会填它的参数，绑上就是死旋钮）`);
}
const again = autoBind(JSON.parse(JSON.stringify(H3)), "inpaint");
eqJson(again, bindings, "autoBind 幂等：同一条图扫两次，绑定表逐字节一致（新规则没有随机或多绑的成分）");
eq(has(again, MASK_COLOR_PH).length, 1, "同图两次扫描仍只有一条 mask_color");
const placeholderGraph = {
	"1": { class_type: MASK_COLOR_NODE_CLASS, inputs: { image: "x", mask: "y", color: "{{mask_color}}" } },
};
eqJson(has(autoBind(placeholderGraph, "inpaint"), MASK_COLOR_PH), ["1.color"], "图里已经把 {{mask_color}} 写好的，也只落一条绑定（不重复绑）");
eq(has(autoBind(placeholderGraph, "inpaint"), MASK_COLOR_PH).length, 1, "同上：条数仍是 1");
// 面板/读侧带着既有 mask_color 来时不再加第二条（R19b 的 ph 级护栏）
const seeded = JSON.parse(JSON.stringify(H3));
seeded[h3ColorNode].inputs.color = "{{mask_color}}";
const twice = autoBind(seeded, "inpaint").filter((b) => b.ph === MASK_COLOR_PH);
eq(twice.length, 1, "带占位符重扫也不 doubling（重存不会攒出两条同名绑定）");
eqJson([twice[0].node, twice[0].input], [h3ColorNode, MASK_COLOR_INPUT], "那条唯一绑定仍指向该节点的 color");

/* ---------- 3. 运行期写值：只有 applyBindings 这一条通道 ---------- */
const runGraph = JSON.parse(JSON.stringify(H3));
const before = runGraph[h3ColorNode].inputs.color;
applyBindings(runGraph, [{ node: h3ColorNode, input: MASK_COLOR_INPUT, ph: MASK_COLOR_PH }], { [MASK_COLOR_PH]: "12, 34, 56" });
eq(runGraph[h3ColorNode].inputs.color, "12, 34, 56", "★ applyBindings 把 mask_color 原样写进该节点 color（既有唯一写值通道）");
eq(before, "0, 0, 255", "写之前的原值确实是图里的蓝（对照用）");
const runGraph2 = JSON.parse(JSON.stringify(H3));
applyBindings(runGraph2, [{ node: h3ColorNode, input: MASK_COLOR_INPUT, ph: MASK_COLOR_PH }], { [MASK_COLOR_PH]: "#FF0000" });
eq(runGraph2[h3ColorNode].inputs.color, "#FF0000", "#RRGGBB 也照写（该节点的 apply() 自己认这种拼法，插件不换算）");
const runGraph3 = JSON.parse(JSON.stringify(H3));
applyBindings(runGraph3, [{ node: h3ColorNode, input: MASK_COLOR_INPUT, ph: MASK_COLOR_PH }], {});
eq(runGraph3[h3ColorNode].inputs.color, before, "参数缺席 ⇒ 那一格保持图里原值（插件不替你挑色）");
const runGraph4 = JSON.parse(JSON.stringify(H3));
applyBindings(runGraph4, [{ node: h3ColorNode, input: MASK_COLOR_INPUT, ph: MASK_COLOR_PH }], { [MASK_COLOR_PH]: " 1, 2,3 " });
eq(runGraph4[h3ColorNode].inputs.color, " 1, 2,3 ", "合法字符串不做 trim/重排（原样落盘，避免把节点的拼法改成它不认的样式）");
/* t10 F-1（审查裁定「改文案而不是改拦截」）：插件的护栏只挡【空串 / 非字符串】。非空、但不是颜色的字符串是
   【原样写下去】的 —— 这两枚钉把那条诚实线钉成事实：不抛，那一格真的变成该串；报错发生在 ComfyUI 上那个
   DrawMaskOnImage 节点（它按逗号分段 float()），不是插件替它挡下。顺带钉住「为什么不拦」：KJ 吃得下 ".5, .5, .5"
   和负数段，maskColorLiteralOk（只认 \\d+）会把它们判成非法 ⇒ 拿它拦运行就是 out-veto，违背那条谓词自己的口径。 */
const runGraph5 = JSON.parse(JSON.stringify(H3));
let notAColorThrew = null;
try {
	applyBindings(runGraph5, [{ node: h3ColorNode, input: MASK_COLOR_INPUT, ph: MASK_COLOR_PH }], { [MASK_COLOR_PH]: "not a color" });
} catch (error) {
	notAColorThrew = error;
}
eq(notAColorThrew, null, '★ t10 F-1：applyBindings(graph, [{node,input,ph:mask_color}], {mask_color:"not a color"}) 不抛（插件不替节点验颜色）');
eq(runGraph5[h3ColorNode].inputs.color, "not a color", "★ t10 F-1：那一格确实被写成该串 ⇒ 这一发是那个节点在 ComfyUI 上报错，文案不能含混成「插件会拒」");
for (const nodeLegal of [".5, .5, .5", "-1, 256, 300"]) {
	const runGraphLegal = JSON.parse(JSON.stringify(H3));
	applyBindings(runGraphLegal, [{ node: h3ColorNode, input: MASK_COLOR_INPUT, ph: MASK_COLOR_PH }], { [MASK_COLOR_PH]: nodeLegal });
	eq(runGraphLegal[h3ColorNode].inputs.color, nodeLegal, `节点按逗号分段 float() 吃得下的拼法（${nodeLegal}）插件不拦：maskColorLiteralOk 只认 \\d+，拿它当运行门槛就是 out-veto`);
}
for (const bad of ["", "   ", null, 7, true, [1, 2, 3]]) {
	let threw = null;
	try {
		applyBindings(JSON.parse(JSON.stringify(H3)), [{ node: h3ColorNode, input: MASK_COLOR_INPUT, ph: MASK_COLOR_PH }], { [MASK_COLOR_PH]: bad });
	} catch (error) {
		threw = error;
	}
	ok(threw instanceof Error, `空串/非字符串（${JSON.stringify(bad)}）不写进去：抛错而不是把 color 变成节点读不懂的东西`);
	ok(String(threw?.message ?? "").includes(MASK_COLOR_PH), `那条报错点名 mask_color，便于定位是谁传的空值`);
}
eq(WF_SRC.includes("if (ph === MASK_COLOR_PH) {"), true, "护栏就挂在 normalizeBindValue 里（没有第二条私路：applyBindings 未改动）");

/* ---------- 4. comfy_inspect：绑定门控 + 两档颜色 + 交不出颜色时报状态（t5 F-01..F-04 改写） ----------
   t5 之前的这一节钉的是「三档优先级 = 条目默认值 → 图里字面 → 节点自带默认」。t5 F-01/F-02/F-03 认定那三档
   里有两档说不通：没有绑定行时【任何】一档都不该出现（运行期靠绑定行才写值）；那一格空着/写非法串时不该端出
   节点自带的 "0, 0, 0" 当读数（那是插件在编数字）。所以这里的旧 node-default 钉按 F-03 改掉，改成钉
   「读数 = 状态」，并补上 F-01（旧条目无存储绑定）、F-02（entry-defaults 必须有绑定）、F-04（多节点时绑定不指
   排序第一枚）三组缺例。旧的两档颜色对照（蓝/绿/红钉）一条不减。 */
const mkGraph = (color, cls = MASK_COLOR_NODE_CLASS) => ({
	"1": { class_type: "LoadImage", inputs: { image: "pic.png" } },
	"2": { class_type: "LoadImageMask", inputs: { image: "mask.png", channel: "red" } },
	"3": { class_type: cls, _meta: { title: "Draw Mask On Image" }, inputs: { image: ["1", 0], mask: ["2", 0], color, device: "cpu" } },
	"4": { class_type: "MiniMaxH3ImageConditioning", inputs: { image: ["3", 0], prompt: "移除蓝色区域" } },
});
/* 1.0.1 之前存的条目长这样：autoBind 的结果里【没有】mask_color 那一行（R19b 是 1.0.1 才加的），
   其余一行不少 —— 这就是 F-01 要的那张旧 shape，用「当前 autoBind 减掉那一行」造，免得手写漏掉别的行。 */
const legacyBindings = (graph) => autoBind(graph, "inpaint").filter((row) => row.ph !== MASK_COLOR_PH);
/* 两枚画蒙版节点：#3 与 #7（同标题、无编号 ⇒ 排序只比 node id ⇒ #3 在前）。 */
const mkTwoDrawGraph = () => ({
	...mkGraph("1, 1, 1"),
	"7": { class_type: MASK_COLOR_NODE_CLASS, _meta: { title: "Draw Mask On Image" }, inputs: { image: ["1", 0], mask: ["2", 0], color: "7, 7, 7", device: "cpu" } },
	"8": { class_type: "MiniMaxH3ImageConditioning", inputs: { image: ["7", 0], prompt: "移除蓝色区域" } },
});
const storeDir = freshDir("comfyui-101-server-store-");
const wfStore = createWorkflowStore(storeDir, { log: quietLog });
wfStore.save({ name: "lit-blue", kind: "inpaint", graph: mkGraph("0, 0, 255"), bindings: autoBind(mkGraph("0, 0, 255"), "inpaint"), defaults: {} });
wfStore.save({ name: "lit-green", kind: "inpaint", graph: mkGraph("0, 255, 0"), bindings: autoBind(mkGraph("0, 255, 0"), "inpaint"), defaults: {} });
wfStore.save({ name: "pinned-hex", kind: "inpaint", graph: mkGraph("0, 0, 255"), bindings: autoBind(mkGraph("0, 0, 255"), "inpaint"), defaults: { [MASK_COLOR_PH]: "#FF0000" } });
wfStore.save({ name: "blank-cell", kind: "inpaint", graph: mkGraph(""), bindings: autoBind(mkGraph(""), "inpaint"), defaults: {} });
wfStore.save({ name: "unparsable-cell", kind: "inpaint", graph: mkGraph("not a color"), bindings: autoBind(mkGraph("not a color"), "inpaint"), defaults: {} });
wfStore.save({ name: "placeholder-cell", kind: "inpaint", graph: mkGraph("{{mask_color}}"), bindings: autoBind(mkGraph("{{mask_color}}"), "inpaint"), defaults: {} });
wfStore.save({ name: "pinned-on-second-node", kind: "inpaint", graph: mkTwoDrawGraph(), bindings: [{ node: "7", input: MASK_COLOR_INPUT, ph: MASK_COLOR_PH }], defaults: {} });
wfStore.save({ name: "legacy-no-binding", kind: "inpaint", graph: mkGraph("9, 9, 9"), bindings: legacyBindings(mkGraph("9, 9, 9")), defaults: {} });
/* t10 F-2：那一格写的是【数字 5】而不是空串 —— 那是独立的一态（non-string），读数还得把那一格自己的拼法带出来，
   否则用户只看到「那一格是空的」，改无可改。绑定写死，免得 autoBind 的取值护栏变动把这一枚钉成别的东西。 */
wfStore.save({ name: "numeric-cell", kind: "inpaint", graph: mkGraph(5), bindings: [{ node: "3", input: MASK_COLOR_INPUT, ph: MASK_COLOR_PH }], defaults: {} });
/* t10 F-3：kind=edit 也能面板手绑那一行（词表是同一份，自动绑只对 inpaint 跑）⇒ 字段出现，但文案不许把这条
   条目说成「局部重绘条目」。 */
wfStore.save({ name: "edit-hand-bound", kind: "edit", graph: mkGraph("0, 0, 255"), bindings: [{ node: "3", input: MASK_COLOR_INPUT, ph: MASK_COLOR_PH }], defaults: {} });
// F-02 的对照：面板钉了 mask_color，但这一条【没有】那一行绑定（图里根本没有那枚节点）⇒ 整字段不出。
wfStore.save({ name: "pinned-no-node", kind: "inpaint", graph: { "1": { class_type: "LoadImageMask", inputs: { image: "m.png" } }, "2": { class_type: "MiniMaxH3ImageConditioning", inputs: { prompt: "x" } } }, bindings: [], defaults: { [MASK_COLOR_PH]: "#00FF00" } });
wfStore.save({ name: "no-draw-node", kind: "inpaint", graph: { "1": { class_type: "LoadImageMask", inputs: { image: "m.png" } }, "2": { class_type: "MiniMaxH3ImageConditioning", inputs: { prompt: "x" } } }, bindings: [], defaults: {} });
wfStore.save({ name: "wired-color", kind: "inpaint", graph: { "1": { class_type: "PrimitiveStringMultiline", inputs: { value: "1, 1, 1" } }, ...mkGraph(["1", 0]) }, bindings: [], defaults: {} });
wfStore.save({ name: "edit-same-node", kind: "edit", graph: mkGraph("0, 0, 255"), bindings: [], defaults: {} });
const byName = new Map(inspectWorkflows(wfStore, {}, {}).entries.map((row) => [row.name, row]));
eq(byName.size, 14, "十四条条目都进了查询结果");
const lit = byName.get("lit-blue").maskColor;
eqJson([lit?.value, lit?.source, lit?.node], ["0, 0, 255", "graph-literal", "3"], "★ 没钉默认值 ⇒ 值取图里那一格自己写的 color 字面（source=graph-literal）");
eq(lit?.bindingSource, "stored", "这一行绑定是作者存进 bindings 的 ⇒ bindingSource=stored（面板上看得见）");
const litGreen = byName.get("lit-green").maskColor;
eqJson([litGreen?.value, litGreen?.source], ["0, 255, 0", "graph-literal"], "★ 换一张写绿色的图 ⇒ 报的是绿色（跟着工作流实际 color，没有硬编码的蓝或黑）");
const pinned = byName.get("pinned-hex").maskColor;
eqJson([pinned?.value, pinned?.source, pinned?.node], ["#FF0000", "entry-defaults", "3"], "★ 钉了条目默认值 ⇒ 第一优先级是 defaults.mask_color（运行期就是这条值覆盖图里原值）");
eq(byName.get("pinned-hex").defaults[MASK_COLOR_PH], "#FF0000", "同一个值也在既有 defaults 面里原样可见（不是新造的平行字段）");
/* F-03 改钉：那一格空着【不再】端出 0, 0, 0。旧钉（旧行为）在此按审查裁定替换成「读数 = 状态」，
   同时加一组更硬的：任何一份 maskColor 读数里都不得出现那个兜底色值。 */
const blank = byName.get("blank-cell").maskColor;
eqJson([blank?.value, blank?.source, blank?.detail], [null, "cell-unusable", "blank"], "★ 那一格空着 ⇒ 读数不是颜色，是状态（detail=blank），不端节点自带的 0, 0, 0");
const unparsable = byName.get("unparsable-cell").maskColor;
eqJson([unparsable?.value, unparsable?.source, unparsable?.detail], [null, "cell-unusable", "unparsable"], "那一格写的是非法串 ⇒ 同样报状态（detail=unparsable）");
eq(unparsable?.cellText, "not a color", "状态里带上那一格【自己写的文本】，用户看得见该改什么（不是我们编的描述）");
const placeholder = byName.get("placeholder-cell").maskColor;
eqJson([placeholder?.value, placeholder?.source, placeholder?.detail], [null, "cell-unusable", "placeholder"], "那一格写的是 {{mask_color}} 占位符 ⇒ 报状态（detail=placeholder），不当成颜色报");
const blankNote = String(byName.get("blank-cell").maskColorNote ?? "");
ok(blankNote.includes("空"), "blank 那一态的 note 说得出「那一格是空的」");
ok(!blankNote.includes(MASK_COLOR_NODE_DEFAULT), "note 里不出现兜底色值 0, 0, 0（F-03：那会让模型把它读成这条条目的色）");
ok(blankNote.includes("#3.color"), "状态的 note 也点名是哪一枚节点的哪一格（绑定优先定位，不是泛泛一句）");
/* t10 F-2：数字那一格 ≠ 空那一格。旧实现把 typeof value !== "string" 也归进 blank，note 于是说「那一格是空的」
   —— 那是第二句假话。现在它自己一态，并把拼法（JSON 出来就是 5）带进读数。 */
const numericCell = byName.get("numeric-cell").maskColor;
eqJson([numericCell?.value, numericCell?.source, numericCell?.detail, numericCell?.cellText], [null, "cell-unusable", "non-string", "5"], "★ t10 F-2：color=5 ⇒ detail=non-string（不再是 blank），cellText 带它自己的拼法");
const numericNote = String(byName.get("numeric-cell").maskColorNote ?? "");
ok(numericNote.includes("5"), "★ t10 F-2：color=5 的读数里出现那一格写的 5（用户看得见该改什么）");
ok(/写的是\s*"?5"?/.test(numericNote), "★ t10 F-2：那句 5 是【那一格写的东西】本身（不是修法举例里的 255 —— 钉的是「写的是 5」这一句）");
ok(!numericNote.includes("空的"), "★ t10 F-2：数字那一格的 note 不再说「那一格是空的」");
ok(blankNote.includes("空的"), "对照：真空串那一格才说得出「空的」（两种态没并成一个）");
eq(MASK_COLOR_CELL_STATES.includes("non-string"), true, "状态名单收了 non-string（那一格写的不是字符串，这一态有名字）");
/* t10 F-3：kind=edit 手绑 ⇒ 字段在，头部按 kind 说。 */
ok("maskColor" in byName.get("edit-hand-bound"), "kind=edit 手绑那一行 ⇒ maskColor 字段照常下发（绑定门控不分 kind）");
eqJson([byName.get("edit-hand-bound").maskColor?.value, byName.get("edit-hand-bound").maskColor?.bindingSource], ["0, 0, 255", "stored"], "手绑那条按绑定定位到 #3.color（bindingSource=stored）");
ok(!String(byName.get("edit-hand-bound").maskColorNote ?? "").includes("局部重绘条目"), "★ t10 F-3：kind=edit 的 note 里不出现「局部重绘条目」（条目身份没说错）");
ok(String(byName.get("edit-hand-bound").maskColorNote ?? "").includes("kind=edit"), "kind=edit 的 note 按条目自己的 kind 起头");
const allAnswers = ["lit-blue", "lit-green", "pinned-hex", "blank-cell", "unparsable-cell", "placeholder-cell", "pinned-on-second-node", "legacy-no-binding", "numeric-cell", "edit-hand-bound"].map((name) => byName.get(name).maskColor);
eq(allAnswers.every((answer) => answer !== undefined && answer !== null), true, "这十条都该有 maskColor 字段（识别到 + 有绑定/可补出）");
ok(allAnswers.every((answer) => MASK_COLOR_SOURCES.includes(answer.source)), "每份读数的 source 都在 MASK_COLOR_SOURCES 里（没有第四种说法漂出去）");
ok(!MASK_COLOR_SOURCES.includes("node-default"), "★ MASK_COLOR_SOURCES 里没有 node-default：那个兜底档位被 F-03 删掉了，名单就是唯一事实");
ok(allAnswers.every((answer) => answer.source !== "node-default"), "没有任何一份读数用 node-default 报值");
ok(allAnswers.every((answer) => answer.value !== MASK_COLOR_NODE_DEFAULT), "★ 没有任何一份读数把节点自带的 0, 0, 0 当值交出去（这些图里也没有一格真写着 0, 0, 0）");
ok(allAnswers.every((answer) => typeof answer.node === "string" && typeof answer.input === "string" && typeof answer.bindingSource === "string"), "每份读数都带 node / input / bindingSource（绑定优先定位 + 存储还是补出来，一目了然）");
/* F-04：两枚节点、绑定指的不是排序第一枚 ⇒ 报的是【绑定那一枚】的颜色，绝不串到 #3。 */
eqJson(maskColorRows(mkTwoDrawGraph()).map((row) => row.node), ["3", "7"], "自证：这张图排序第一枚是 #3（所以下面报 #7 才叫『按绑定定位』）");
const second = byName.get("pinned-on-second-node").maskColor;
eqJson([second?.node, second?.value, second?.source, second?.bindingSource], ["7", "7, 7, 7", "graph-literal", "stored"], "★ F-04：绑定指 #7 ⇒ 报 #7 的颜色，不报排序第一枚 #3 的 1, 1, 1");
ok(String(byName.get("pinned-on-second-node").maskColorNote ?? "").includes("#7.color"), "note 点名的也是 #7.color（与读数同一枚）");
/* F-01：1.0.1 之前存的条目 bindings 里没有那一行 —— 读侧要补出来，并且【如实说】是补的。 */
const legacy = wfStore.get("legacy-no-binding");
eq(maskColorBindingOf(legacy.bindings), null, "自证：这条旧条目存下来的 bindings 里确实没有 mask_color 那一行");
const legacyColor = byName.get("legacy-no-binding").maskColor;
eqJson([legacyColor?.value, legacyColor?.source, legacyColor?.bindingSource], ["9, 9, 9", "graph-literal", "backfilled"], "★ F-01：旧条目经投影补出那一行 ⇒ 字段出现、bindingSource=backfilled（面板/运行/inspect 同一口径）");
ok(String(byName.get("legacy-no-binding").maskColorNote ?? "").includes("重绑"), "backfilled 那一态的 note 明说「要在面板里看见/改它，请重绑或重存一次」（不让用户对着看不见的绑定发懵）");
ok(maskColorAnswer(mkGraph("9, 9, 9"), { kind: "inpaint", bindings: legacyBindings(mkGraph("9, 9, 9")), storedBindings: legacyBindings(mkGraph("9, 9, 9")), defaults: {} })?.bindingSource === "backfilled", "不接投影、直接拿旧 bindings 调也能补（autoBind 派生只在 inpaint 上跑，且只派生一处）");
eq(maskColorAnswer(mkGraph("9, 9, 9"), { kind: "edit", bindings: [], storedBindings: [], defaults: {} }), null, "counter-pin：非 inpaint 不补那一行 ⇒ 整字段不出（旧条目兼容不是给所有 kind 开后门）");
/* F-02：面板钉了 mask_color 但没有那一行绑定 ⇒ 什么都不报（那个钉在运行期根本不会被写进图）。 */
for (const name of ["pinned-no-node", "no-draw-node", "wired-color", "edit-same-node"]) {
	ok(!("maskColor" in byName.get(name)), `${name} 这条不出 maskColor 字段（没有绑定 / 没有该节点 / color 接了线 / 不是 inpaint ⇒ 不编一个看着像默认的色）`);
	ok(!("maskColorNote" in byName.get(name)), `${name} 也不出 maskColorNote`);
}
eq(maskColorAnswer(mkGraph("0, 0, 255"), { kind: "edit", bindings: [], storedBindings: [], defaults: { [MASK_COLOR_PH]: "#FF0000" } }), null, "★ F-02：entry-defaults 里钉着 mask_color 但没有绑定行 ⇒ 不报（不承诺运行期做不到的事）");
eq(maskColorAnswer(mkGraph("0, 0, 255"), { kind: "inpaint", bindings: [], storedBindings: [], defaults: { [MASK_COLOR_PH]: "#FF0000" } })?.source, "entry-defaults", "同一条图换成 inpaint（那一行可补）⇒ 这时 entry-defaults 才成立");
const note = String(byName.get("lit-blue").maskColorNote ?? "");
ok(note.includes("mask_color") && note.includes("0, 0, 255") && note.includes("graph-literal"), "maskColorNote 把 ph、当前值、来源一次说清");
ok(note.includes("没有任何 comfy_* 工具收 mask_color 参数"), "maskColorNote 明确：没有任何 comfy_* 工具收 mask_color 参数（slots 里出现它只代表绑定，别在调用里传）");
ok(note.includes(MASK_COLOR_NODE_CLASS) && note.includes("#3.color"), "maskColorNote 点名是哪个节点的哪一格");
// 条件字段：其它 kind 的条目，查询结果里这两个键根本不出现
const ttsFree = inspectWorkflows(wfStore, {}, { kind: "inpaint" });
eq(ttsFree.entries.every((row) => row.kind === "inpaint"), true, "kind=inpaint 过滤仍然有效");
ok(ttsFree.entries.some((row) => "maskColor" in row), "过滤后的 inpaint 条目里确实带着这个字段（不是只在不过滤时才有）");

/* ---------- 5. index.js 的查询回执渲染 ---------- */
const fragMatch = /export function maskColorRenderFragment\(maskColor\) \{[\s\S]*?\n\}/.exec(IDX_SRC);
ok(fragMatch !== null, "index.js 里有 maskColorRenderFragment（渲染只在展示层，不改数据）");
/* t5 F-03 把档位名单收成两份事实：lib/workflows.js 导出 MASK_COLOR_SOURCES，index.js 只【引用】它。
   切片求值时把 lib 那份名单注进去 —— 注入的就是唯一那份，注入不了（片段里手抄了第二份名单）这条就红。 */
ok(/import \{[^}]*\bMASK_COLOR_SOURCES\b[^}]*\} from "\.\/lib\/workflows\.js";/.test(IDX_SRC), "★ F-03/F-04 pin：index.js 从 lib/workflows.js 导入 MASK_COLOR_SOURCES（两份名单不可能各写一份）");
const render = new Function("MASK_COLOR_SOURCES", `return ${fragMatch[0].replace("export function", "function")}`)(MASK_COLOR_SOURCES);
eq(render(null), "", "maskColor 缺席 ⇒ 不加任何文本（逐字节兼容 1.0.0 的行）");
eq(render(undefined), "", "undefined 同样不加");
eq(render({ value: "0, 0, 255", source: "graph-literal", node: "9" }), " mask_color=(0, 0, 255) source=graph-literal", "★ 有值时按需求的样例形态印出 mask_color=(0, 0, 255)，并把来源带上");
eq(render({ value: "0, 0, 0", source: "node-default", node: "9" }), "", "★ 旧形态不再可能：白名单不认 node-default ⇒ 一个字都不印（兜底色不会经渲染层复活）");
const unusableFrag = render({ value: null, source: "cell-unusable", detail: "blank", node: "3", input: "color", bindingSource: "stored" });
ok(unusableFrag.startsWith(" mask_color=(状态=cell-unusable:blank") && unusableFrag.includes("#3.color"), "★ cell-unusable 也有【可见】读数：状态 token + 状态名 + 位置，不是一条空文本骗人「这条没颜色问题」");
ok(!unusableFrag.includes("(0, 0, 0)"), "状态读数里不含任何兜底色值");
ok(render({ value: null, source: "cell-unusable", detail: "unparsable", cellText: "not a color", node: "3", input: "color" }).includes("not a color"), "那一格自己的文本跟着读数出来（用户看得见该改什么）");
eq(render({ value: "9, 9, 9", source: "graph-literal", node: "3", input: "color", bindingSource: "backfilled" }), " mask_color=(9, 9, 9) source=graph-literal binding=backfilled", "读侧补的那一行在行上也标出来（binding=backfilled）");
ok(/maskColorRenderFragment\(row\.maskColor \?\? null\)/.test(IDX_SRC), "inspectEntryRenderLine 里接上了这个片段");
const lineSrc = /return `\$\{stars\.has\(row\.name\)[\s\S]*?`;\n\}/.exec(IDX_SRC)?.[0] ?? "";
ok(lineSrc.includes("tags=") && lineSrc.includes(" slots="), "切片自证：抓到的是那条行文本");
ok(lineSrc.indexOf("maskColorRenderFragment") > lineSrc.indexOf("tags=") && lineSrc.indexOf("maskColorRenderFragment") < lineSrc.indexOf(" slots="), "片段插在 tags 与 slots 之间（既不打断已有片段，也不被 defaults 段吞掉）");
eq(IDX_SRC.split("   ↳").length - 1, 1, "行尾箭头字面量仍只有一处（多条 note 靠 join，不新增第二种排版）");
/* 工具描述的切片必须按【转义】扫到字面量真正的结尾。描述里就有 kind=\"tts\", 这种「转义引号紧跟半角逗号」的地方，
   上一版这里用非贪婪正则 /".../", 会在 5227 字符处断掉（当时文案恰好在前半段，所以没露馅）。文案搬到描述尾部之后
   那条正则就切不到了 —— 这一处按扫描器重写，并钉住「取到的是完整字面量」。 */
const descAnchor = IDX_SRC.indexOf('"Read-only capability query');
ok(descAnchor > 0, "comfy_inspect 的工具描述锚点找得到");
let descEnd = descAnchor + 1;
for (;;) {
	descEnd = IDX_SRC.indexOf('"', descEnd + 1);
	if (IDX_SRC[descEnd - 1] !== "\\") break;
}
const toolDesc = IDX_SRC.slice(descAnchor + 1, descEnd);
ok(toolDesc.length > 7000, `comfy_inspect 的描述取到完整字面量（${toolDesc.length} 字符；按转义扫描，不在 kind=\\"tts\\", 那种地方断掉）`);
ok(toolDesc.length > 0, "comfy_inspect 的工具描述找得到");
ok(toolDesc.includes("maskColor") && toolDesc.includes("maskColorNote"), "工具描述里点名这两个字段（模型查之前不知道有它们，查了就该知道怎么读）");
ok(toolDesc.includes("没有任何 comfy_* 工具收 mask_color 参数"), "工具描述明说：没有任何 comfy_* 工具收 mask_color 参数（读数不是入参）");
ok(toolDesc.includes("mask_color=("), "工具描述给出渲染形态 mask_color=(值)，模型读得懂回执那一行");
ok(toolDesc.includes("cell-unusable") && toolDesc.includes("binding=backfilled"), "★ 工具描述跟着改：第三档是状态（cell-unusable）、读侧补的绑定会标 backfilled（旧条目那一态模型也得读得懂）");
ok(toolDesc.includes("状态=cell-unusable:"), "工具描述给出状态读数的渲染形态，回执那一行模型读得懂（不只在字段名里提一次）");
const UNUSABLE_TOKEN = "mask_color=(状态=cell-unusable:";
ok(unusableFrag.trim().startsWith(UNUSABLE_TOKEN), "状态读数按这个 token 形态渲染（回执那一行的前缀）");
ok(toolDesc.includes(UNUSABLE_TOKEN) && toolDesc.includes("实写=") && toolDesc.includes("位置="), "★ 同一个 token 形态也写在工具描述里（渲染层与描述两份文案不会各写一份，漂了就红）");
ok(!toolDesc.includes("node-default"), "工具描述里不再有 node-default 那档的说法（旧文案不留在描述里误导）");
ok(!toolDesc.includes("这一发会在插件写绑定值那一步被拒"), "★ t10 F-1：工具描述里那句假断言也删了（描述与 maskColorNote 同一口径，不能一处改一处留）");
ok(toolDesc.includes("DrawMaskOnImage 那个节点本身") && toolDesc.includes("在 ComfyUI 侧"), "★ t10 F-1：描述点明非空但不是颜色的字符串【原样写下去】、由那个节点在 ComfyUI 上报错");
ok(toolDesc.includes("non-string") && toolDesc.includes("数字或布尔"), "★ t10 F-2：描述收了 non-string 那一态（那一格写数字时不说成「空着」）");
ok(render({ value: null, source: "cell-unusable", detail: "non-string", cellText: "5", node: "3", input: "color" }).includes("实写=\"5\""), "★ t10 F-2：数字那一格的行读数带出它自己的拼法（实写=\"5\"）");
/* maskColorNote 的文案器（lib/inspect.js 的 maskColorNoteOf）单独钉一遍：它比字段本身更容易漂。 */
const unusableNote = maskColorNoteOf({ value: null, source: "cell-unusable", detail: "wired", node: "5", input: "color", bindingSource: "stored" });
ok(unusableNote.includes("连线") && unusableNote.includes("#5.color"), "note：wired 那一态说得出「那一格由上游连线供给」并点名位置");
/* t10 F-1：这一态的文案按插件【实际做的事】钉。旧文案断言「这一发会在插件写绑定值那一步被拒掉」是假的 ——
   normalizeBindValue 只挡空串 / 非字符串，"not a color" 会原样写进那一格，报错的是 ComfyUI 上那个节点。
   旧那枚钉（标签写着「会被拒」）按审查裁定换掉，保留其中真的那半句「不会退回」。 */
const pinnedNote = maskColorNoteOf({ value: null, source: "cell-unusable", detail: "pinned-unparsable", cellText: "not a color", node: "3", input: "color", bindingSource: "stored" });
ok(pinnedNote.includes(MASK_COLOR_NODE_CLASS) && pinnedNote.includes("ComfyUI"), "★ t10 F-1：文案点名【那个节点】在 ComfyUI 上报错，不再一律说成「插件写绑定值那一步会拒」");
ok(!pinnedNote.includes("会在插件写绑定值那一步被拒掉"), "★ t10 F-1：那句假文案不再出现在任何一态里（插件并不挡非空但不是颜色的字符串）");
ok(pinnedNote.includes("空串") && pinnedNote.includes("非空"), "★ t10 F-1：落点按钉法分两种说清（空串/非字符串 ⇒ 插件挡下；非空但不是颜色的字符串 ⇒ 原样写下去）");
ok(pinnedNote.includes("不会退回"), "note：面板钉的东西本身不是颜色 ⇒ 不会退回图里原本那个颜色（F-02 的同一条诚实线，这一半是真的）");
const nonStringNote = maskColorNoteOf({ value: null, source: "cell-unusable", detail: "non-string", cellText: "5", node: "3", input: "color", bindingSource: "stored" });
ok(/写的是\s*"?5"?/.test(nonStringNote) && !nonStringNote.includes("空的"), "★ t10 F-2：non-string 的 note 带出那一格自己的拼法（5），不说「空的」");
eq(MASK_COLOR_CELL_STATES.includes("pinned-unparsable"), true, "状态名单收了 pinned-unparsable（写进面板的值本身非法那一态有名字）");
/* t10 F-3：文案器按 kind 起头（store 那一枚钉在 §4，这里钉文案器本身，两边都漂不了）。 */
const editHeadNote = maskColorNoteOf({ value: "0, 0, 255", source: "graph-literal", node: "3", input: "color", bindingSource: "stored" }, "edit");
ok(!editHeadNote.includes("局部重绘条目") && editHeadNote.includes("kind=edit"), "★ t10 F-3：kind=edit 的 note 头部不说「局部重绘条目」，按 kind 说");
ok(maskColorNoteOf({ value: "0, 0, 255", source: "graph-literal", node: "3", input: "color", bindingSource: "stored" }, "inpaint").includes("局部重绘条目"), "对照：kind=inpaint 仍说「局部重绘条目」（自动绑那一径的措辞没漂走）");
ok(maskColorNoteOf({ value: "0, 0, 255", source: "graph-literal", node: "3", input: "color", bindingSource: "stored" }).includes("kind=?"), "不传 kind ⇒ 头部标 kind=?，不猜成局部重绘");

/* ---------- 6. 导入闸门（PH_VOCAB 展开的那张表）认 mask_color ---------- */
{
	const src = readFileSync(join(import.meta.dirname, "..", "lib", "routes", "settings.js"), "utf8");
	const gate = /const IMPORT_PH_VOCAB = new Set\(\[\.\.\.PH_VOCAB[^\n]*\);/.exec(src)?.[0] ?? "";
	ok(gate.includes("PH_VOCAB") && gate.includes("TTS_PARAM_AUTOBIND"), "闸门表 = PH_VOCAB ∪ TTS 参数 ∪ narrator_voice（没有第二张需要补的表）");
	ok(gate !== "" && gate.includes("...PH_VOCAB"), "新 ph 只在一处登记（服务端 PH_VOCAB），闸门自动跟着 ⇒ 不会出现「面板能绑、导入被丢」的错位");
}

/* ---------- 7. R5 画廊位置固定（四枚契约钉，完整语义见 verify-gallery-position.mjs） ---------- */
const setDir = freshDir("comfyui-101-server-settings-");
writeFileSync(join(setDir, "settings.json"), JSON.stringify({ galleryPosition: "strip", progressPosition: "above", comfyMaxSteps: 33 }), "utf8");
const settings = createSettingsStore(setDir, { log: quietLog });
eq(settings.resolveGalleryPosition(), GALLERY_POSITION_FIXED, "★ 旧 settings.json 存着 strip ⇒ resolver 仍答 dialog");
eq(settings.view({}).effective.galleryPosition, GALLERY_POSITION_FIXED, "effective 同样是 dialog（两条出口同一真相）");
eq(settings.view({}).stored.galleryPosition, "strip", "★ 旧值照原样读回 stored：不删、不改写、不损坏（用户数据还在）");
eq(settings.view({}).effective.progressPosition, "above", "旁边那把位置键照常生效（固定只针对 galleryPosition）");
eq(GALLERY_POSITION_FIXED, "dialog", "固定的那枚就是 dialog（放进会话流）");
eqJson(GALLERY_POSITIONS, ["strip", "dialog"], "合法值表仍留着（旧 bundle 的 POST 与 400 文案要用它）");
eqJson(POSITIONS, ["below", "above", "sidebar"], "progressPosition 的表没被顺手动");
const routes = [];
registerSettingsRoutes({ effect: (fn) => { fn(); } }, { register: (r) => { routes.push(r); } }, {}, settings);
const byPath = new Map(routes.map((r) => [r.path, r]));
const call = async (path, method, body) => {
	const res = { statusCode: null, headers: null, text: "", writeHead(status, headers) { res.statusCode = status; res.headers = headers ?? {}; }, end(data) { res.text = data === undefined ? "" : String(data); } };
	const req = { method, url: path };
	if (body !== undefined) {
		req[Symbol.asyncIterator] = () => {
			let sent = false;
			return { next: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: Buffer.from(JSON.stringify(body)) })) };
		};
	}
	await byPath.get(path).handler(req, res);
	return { status: res.statusCode, json: JSON.parse(res.text) };
};
const legacyPost = await call(`${ROUTE_BASE}/settings`, "POST", { galleryPosition: "strip" });
eq(legacyPost.status, 200, "★ 旧 web bundle 再写一次 strip ⇒ 200，不 400（否则它那次保存整单失败）");
eq(legacyPost.json?.effective?.galleryPosition, "dialog", "响应回显的 effective 仍是固定 dialog（不把旧值又端回去）");
eq(settings.readStored().galleryPosition, "strip", "那次 POST 存下的旧值仍在 stored，没被清掉");
eq(settings.resolveGalleryPosition(), "dialog", "存了 strip 之后答案仍是 dialog");
const mixed = await call(`${ROUTE_BASE}/settings`, "POST", { galleryPosition: "strip", comfyMaxSteps: 44 });
eq(mixed.status, 200, "旧字段和新字段混在一次 POST 里照样 200");
eq(settings.readStored().comfyMaxSteps, 44, "同批的其它设置正常落盘（旧字段不拖累新字段）");
ok(/return GALLERY_POSITION_FIXED;/.test(SETTINGS_SRC), "切片自证：resolver 没有藏着读存值的分支");

/* ---------- 8. R6：附件托盘不需要新服务端接口（recon 判定钉成断言） ---------- */
eq(ASSET_INGEST_ROUTE_PATH, `${ROUTE_BASE}/assets/ingest`, "既有托盘收图路由仍在（1.0.0 M3/M4），本卡不新增路由");
eqJson([...INGEST_ALLOWED_KINDS], ["image"], "本机 ingest 只放行 image：音视频没有上传路由 ⇒ 托盘 MVP 不扩服务端（recon 结论）");

for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
console.log(`${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
console.log("ALL PASS");
