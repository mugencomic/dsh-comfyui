#!/usr/bin/env node
/* tests/verify-1.0.3-client-refine-ui.mjs — 1.0.3 需求①（客户端）：局部重绘卡「精确描述」按钮下方的「精准描述补充」输入框。
 *
 * 需求原文（用户）：在局部重绘的「精确描述」按钮下方新增一个【一行高】的文本输入框，默认空，
 *   placeholder 原文「使用精准描述时，在这里额外强调或补充你想要的效果」；
 *   输入随「精确描述」请求一起提交；按【局部重绘表 id】（= 预览卡 id，1.0.2 需求③ 钉死的 cardId）
 *   持久化，切页 / 重进会话回来能回显。
 * 契约（docs/1.0.3-recon.md §1）：请求体新增 extraText（trim ≤ 2000，空则不带键）、sourcePng + sourceWidth/sourceHeight
 *   （整图缩略 ≤ 1024 长边，裸 base64）；快照新增 precisionNote（非空才写键）。
 * 手法：按源码切片当场求值纯函数（本仓既有手法，不装 jsdom）+ 源码钉（JSX 结构按字面钉）。
 * 既有钉不动：tests/verify-0.9.10-refine.mjs §13 要求 4 参调用 inpaintRefineBodyOf 的键集合仍是老 7 键。
 * 运行: node tests/verify-1.0.3-client-refine-ui.mjs → 末行 ALL PASS
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLIENT = readFileSync(join(HERE, "..", "client", "index.js"), "utf8");

let assertions = 0;
const failures = [];
const ok = (what, cond, extra = "") => {
	assertions += 1;
	if (cond !== true) {
		const where = [...String(new Error().stack || "").matchAll(/verify-1\.0\.3-client-refine-ui\.mjs:(\d+)/g)][1];
		failures.push(`FAIL${where ? ` (line ${where[1]})` : ""}: ${what}${extra === "" ? "" : ` —— ${extra}`}`);
		console.error(failures[failures.length - 1]);
	}
};
const eq = (what, actual, expected) => ok(what, Object.is(actual, expected), `期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const eqJson = (what, actual, expected) => ok(what, JSON.stringify(actual) === JSON.stringify(expected), `期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const has = (what, haystack, needle) => ok(what, typeof haystack === "string" && haystack.includes(needle), `缺 ${JSON.stringify(needle)}`);
const hasNot = (what, haystack, needle) => ok(what, typeof haystack === "string" && !haystack.includes(needle), `不该有 ${JSON.stringify(needle)}`);
const section = (title) => console.log(`\n== ${title}`);

const PLACEHOLDER = "使用精准描述时，在这里额外强调或补充你想要的效果";

/* ---------- §1 输入框本体（JSX 字面钉） ---------- */
section("§1 「精准描述补充」输入框：位置 / 形态 / placeholder");
const precisionStart = CLIENT.indexOf('{ "data-inpaint-row": "precision"');
const submitStart = CLIENT.indexOf('{ "data-inpaint-row": "submit"');
const cardStart = CLIENT.indexOf("function ComfyInpaintFormCard(");
const cardEnd = CLIENT.indexOf("\n\t\treturn {", cardStart); // 卡片函数之后就是模块的 return { inject, apply }
ok("「精准描述补充」那一行排在提交行【之后】（= 「精确描述」按钮下方）", submitStart > 0 && precisionStart > submitStart);
ok("那一行渲染在 ComfyInpaintFormCard 里（不是别的卡、不是设置页）", precisionStart < cardEnd);
const rowBlock = CLIENT.slice(precisionStart, Math.min(CLIENT.length, precisionStart + 2600));
has("单行文本框（input type=text，不是多行 textarea）", rowBlock, 'type: "text"');
hasNot("不再用 textarea（需求原文是「一行高」）", rowBlock, "textarea");
has("诊断键 data-inpaint-precision", rowBlock, '"data-inpaint-precision": "1"');
has("placeholder 原文逐字一致", rowBlock, `placeholder: "${PLACEHOLDER}"`);
has("受控值来自 precisionNote 状态", rowBlock, "value: precisionNote");
has("上限钉在 INPAINT_REFINE_EXTRA_MAX_CHARS", rowBlock, "maxLength: INPAINT_REFINE_EXTRA_MAX_CHARS");
has("输入即写状态（changePrecisionNote）", rowBlock, "onChange: (event) => changePrecisionNote(event.target.value)");
has("行有可见标题「精准描述补充」", rowBlock, '"精准描述补充"');
hasNot("默认值不是写死的 placeholder 文案（默认空）", CLIENT.slice(cardStart, cardEnd), `useState("${PLACEHOLDER}")`);
/* 默认空：状态初值来自快照读数；快照没这个键 ⇒ 空串（见 §4）。 */

/* ---------- §2 请求体：extraText / sourcePng（纯函数切片求值） ---------- */
section("§2 inpaintRefineBodyOf：extraText 与整图缩略随请求提交（老 4 参调用键集合不变）");
const cutLine = CLIENT.match(/^\t*const INPAINT_MASK_ALPHA_CUT = [^;]+;/m)?.[0];
const padLine = CLIENT.match(/^\t*const INPAINT_REFINE_PAD_PX = [^;]+;/m)?.[0];
const arithStart = CLIENT.indexOf("const inpaintMaskBBoxOf =");
const arithEnd = CLIENT.indexOf("const inpaintFitZoomOf =");
ok("切片锚点在（算术层区域）", arithStart > 0 && arithEnd > arithStart);
const A = new Function(
	`${cutLine}\n${padLine}\n${CLIENT.slice(arithStart, arithEnd)}\nreturn { inpaintRefineBodyOf, inpaintRefineExtraTextOf, INPAINT_REFINE_EXTRA_MAX_CHARS, INPAINT_REFINE_SOURCE_MAX_EDGE };`,
)();
eq("补充文字上限 2000（与服务端白名单同一口径）", A.INPAINT_REFINE_EXTRA_MAX_CHARS, 2000);
eq("整图缩略长边上限 1024", A.INPAINT_REFINE_SOURCE_MAX_EDGE, 1024);
{
	eq("空串 ⇒ 空", A.inpaintRefineExtraTextOf(""), "");
	eq("全空白 ⇒ 空（服务端不会收到一串空格）", A.inpaintRefineExtraTextOf("   "), "");
	eq("两端 trim", A.inpaintRefineExtraTextOf("  灯要暖光  "), "灯要暖光");
	eq("超长 ⇒ 截到 2000", A.inpaintRefineExtraTextOf("x".repeat(2500)).length, 2000);
	eq("非字符串 ⇒ 空（不抛）", A.inpaintRefineExtraTextOf(null), "");
}
{
	const ctx = { sessionId: "sess-1", workflow: "w", image: "C:\\pics\\a.png" };
	const crop = { bbox: { x: 1, y: 2, w: 3, h: 4 }, dataUrl: "data:image/png;base64,QUJD" };
	const plain = A.inpaintRefineBodyOf(ctx, crop, "remove the cat", "masks/x.png");
	eqJson("老 4 参调用：键集合仍恰是老 7 键（多一枚服务端就 400 —— verify-0.9.10-refine §13 那条钉继续成立）", Object.keys(plain).sort(), ["bbox", "cropPng", "currentPrompt", "image", "maskPath", "sessionId", "workflow"]);
	ok("…没给补充文字 ⇒ 不带 extraText", !Object.prototype.hasOwnProperty.call(plain, "extraText"));
	ok("…没给整图缩略 ⇒ 不带 sourcePng", !Object.prototype.hasOwnProperty.call(plain, "sourcePng"));
	const full = A.inpaintRefineBodyOf(ctx, crop, "remove the cat", "masks/x.png", "  灯要暖光  ", { dataUrl: "data:image/png;base64,REFB", width: 300.7, height: 200.2 });
	eq("补充文字 trim 后原样进 extraText", full.extraText, "灯要暖光");
	eq("整图缩略交裸 base64（data: 前缀剥掉，与 cropPng 同口径）", full.sourcePng, "REFB");
	eq("sourceWidth 取整像素", full.sourceWidth, 300);
	eq("sourceHeight 取整像素", full.sourceHeight, 200);
	eqJson("带齐两样时的键集合 = 老 7 键 + extraText/sourcePng/sourceWidth/sourceHeight", Object.keys(full).sort(), ["bbox", "cropPng", "currentPrompt", "extraText", "image", "maskPath", "sessionId", "sourceHeight", "sourcePng", "sourceWidth", "workflow"]);
	const onlyExtra = A.inpaintRefineBodyOf(ctx, crop, "p", "", "x", null);
	eq("只给补充文字 ⇒ 只多 extraText", onlyExtra.extraText, "x");
	ok("…source=null ⇒ 不带 sourcePng", !Object.prototype.hasOwnProperty.call(onlyExtra, "sourcePng"));
	const blankExtra = A.inpaintRefineBodyOf(ctx, crop, "p", "", "   ", null);
	ok("补充文字全空白 ⇒ 不带 extraText（不交空串）", !Object.prototype.hasOwnProperty.call(blankExtra, "extraText"));
	const emptySource = A.inpaintRefineBodyOf(ctx, crop, "p", "", "", { dataUrl: "", width: 10, height: 10 });
	ok("缩略 dataUrl 为空 ⇒ 三个 source* 键都不带（不交半截）", !Object.prototype.hasOwnProperty.call(emptySource, "sourcePng") && !Object.prototype.hasOwnProperty.call(emptySource, "sourceWidth"));
	/* t17 修复（t8 F5 / 队长裁定）：sourcePng 有字节但宽高不是都 >0 ⇒ 三键整键省略（绝不发 0 让服务端 400），服务端走 crop-only。 */
	/* maskPath 这里给的是【非空】路径：空 maskPath 客户端本来就不带那个键（见 inpaintRefineBodyOf 的
	   `maskPath !== ""` 那道闸），拿空串去核对「其余键仍是老 7 键」会把那条既有行为误当成 F5 的降级。 */
	for (const [label, source] of [
		["宽=0", { dataUrl: "data:image/png;base64,REFB", width: 0, height: 10 }],
		["高=0", { dataUrl: "data:image/png;base64,REFB", width: 10, height: 0 }],
		["宽高缺省", { dataUrl: "data:image/png;base64,REFB" }],
		["宽高是 NaN 字串", { dataUrl: "data:image/png;base64,REFB", width: "x", height: "y" }],
	]) {
		const body = A.inpaintRefineBodyOf(ctx, crop, "p", "masks/x.png", "", source);
		const keys = Object.keys(body);
		ok(`缩略有字节但${label} ⇒ sourcePng/sourceWidth/sourceHeight 整键省略`, !keys.includes("sourcePng") && !keys.includes("sourceWidth") && !keys.includes("sourceHeight"));
		eqJson(`…${label} 时其余键仍是老 7 键`, keys.sort(), ["bbox", "cropPng", "currentPrompt", "image", "maskPath", "sessionId", "workflow"]);
	}
	const healthy = A.inpaintRefineBodyOf(ctx, crop, "p", "", "", { dataUrl: "data:image/png;base64,REFB", width: 300.7, height: 200.2 });
	eqJson("宽高都 >0 ⇒ 三键一起带且取整", [healthy.sourcePng, healthy.sourceWidth, healthy.sourceHeight], ["REFB", 300, 200]);
}

/* ---------- §3 整图缩略纯函数 ---------- */
section("§3 inpaintRefineSourceThumbOf：长边 ≤ 1024、比例不变、裸 PNG");
	const thumbStart = CLIENT.indexOf("const inpaintRefineSourceThumbOf =");
	const thumbEnd = CLIENT.indexOf("\n\t\t/* ---- 图标（SVG", thumbStart);
	ok("找到 inpaintRefineSourceThumbOf", thumbStart > 0);
	ok("…切到下一段（图标段）为止", thumbEnd > thumbStart);
{
	/* 最小画布桩：只实现用到的那几样（createElement("canvas")、getContext、toDataURL）。 */
	const mkCanvas = (width, height) => ({ width, height, style: {}, getContext: () => ({ drawImage: () => {} }), toDataURL: () => "data:image/png;base64,Thumb==" });
	const T = new Function(
		"INPAINT_REFINE_SOURCE_MAX_EDGE",
		"inpaintCanvasOf",
		"inpaintContextOf",
		`${CLIENT.slice(thumbStart, thumbEnd)}\nreturn { inpaintRefineSourceThumbOf };`,
	)(1024, (w, h) => mkCanvas(w, h), (canvas) => ({ drawImage: () => {} }));
	eq("没有 HTMLImageElement ⇒ error:empty（调用方据此不带 source*）", T.inpaintRefineSourceThumbOf(null, { width: 100, height: 50 }).error, "empty");
	const small = T.inpaintRefineSourceThumbOf({ width: 800, height: 600 }, { width: 800, height: 600 });
	eq("小图（长边 ≤ 1024）原样出缩略", small.error, null);
	eq("…宽不变", small.width, 800);
	eq("…高不变（比例保持）", small.height, 600);
	const big = T.inpaintRefineSourceThumbOf({ width: 3000, height: 1500 }, { width: 3000, height: 1500 });
	eq("大图缩到长边 1024", big.error, null);
	eq("…长边恰为 1024", big.width, 1024);
	eq("…短边按比例（3000×1500 ⇒ 1024×512）", big.height, 512);
	eq("…dataUrl 是 canvas 吐出的 PNG data URL", big.dataUrl, "data:image/png;base64,Thumb==");
	const tall = T.inpaintRefineSourceThumbOf({ width: 500, height: 4000 }, { width: 500, height: 4000 });
	eq("竖图：长边在高度上 ⇒ 高 1024", tall.height, 1024);
	eq("…宽按比例 500/4000*1024=128", tall.width, 128);
}

/* ---------- §4 快照往返：precisionNote 按卡 id 持久化 / 回显 ---------- */
section("§4 快照：precisionNote 进快照（非空才写键）并回捡");
{
	const start = CLIENT.indexOf("const inpaintSnapshotOf = (state) => {");
	const end = CLIENT.indexOf("/* ---- 0.9.6 需求②：编辑器样式", start);
	ok("切片锚点在（inpaintSnapshotOf … 编辑器样式段）", start > 0 && end > start);
	const pair = new Function(
		"INPAINT_CARD_STROKE_CAP",
		"INPAINT_CARD_FILES_KEEP",
		"inpaintControlStateOf",
		"inpaintStrokeRestoreOf",
		`${CLIENT.slice(start, end)}
		 return { inpaintSnapshotOf, inpaintSnapshotApplyOf };`,
	)(3, 2, (src) => ({ tool: src.tool }), (stroke) => stroke);
	const state = { tool: "brush", view: {}, cleared: false, layers: [], strokes: [], precisionNote: "  灯要暖光  " };
	const snap = pair.inpaintSnapshotOf(state);
	eq("precisionNote trim 后写进快照", snap.precisionNote, "灯要暖光");
	const back = pair.inpaintSnapshotApplyOf(snap);
	eq("回捡读得到 ⇒ 重进会话输入框回显那句话", back.precisionNote, "灯要暖光");
	const empty = pair.inpaintSnapshotOf({ ...state, precisionNote: "" });
	ok("空串不写键 ⇒ 旧快照里不留噪音", !Object.prototype.hasOwnProperty.call(empty, "precisionNote"));
	const legacy = pair.inpaintSnapshotApplyOf({ v: 1, tool: "brush", cleared: false, layers: [], strokes: [] });
	eq("旧快照（0.9.10/1.0.2 写的，没这个键）⇒ 读出来为空，输入框默认空，不报错", legacy.precisionNote, "");
}

/* ---------- §5 卡片接线：输入 → 状态 → 快照 → 请求体 ---------- */
section("§5 卡片接线：changePrecisionNote 写快照；refineDescription 把补充与缩略一起交给请求体");
const cardSrc = CLIENT.slice(cardStart, cardEnd);
has("状态初值取自快照读数（默认空）", cardSrc, "useState(applied.precisionNote)");
has("输入改动写进本卡快照（按预览表 id 的那条键）", cardSrc, "writePrefs({ precisionNote: next })");
has("快照对象里带上 precisionNote", cardSrc, "precisionNote: precisionNoteRef.current");
has("refine 请求带补充文字（读 ref，不用可能过期的 state）", cardSrc, "maskPathRef.current, precisionNoteRef.current, sourceThumb.error === null ? sourceThumb : null");
has("整图缩略在改写前算好", cardSrc, "const sourceThumb = inpaintRefineSourceThumbOf(sourceImageRef.current, size);");
has("补充文字上限同一条常量", cardSrc, "INPAINT_REFINE_EXTRA_MAX_CHARS");

console.log(`\n${failures.length === 0 ? "ALL PASS" : "FAILED"} (${assertions} assertions, ${failures.length} failures)`);
process.exit(failures.length === 0 ? 0 : 1);
