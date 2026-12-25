// verify-0.9.10-outpaint-pad-policy.mjs — 0.9.10 T7 · OBS-7：外补几何坏键的三条路口径。
//
// 这张卡要钉的是「同一个坏参数，三条路各自怎么处置、说什么」，并把我这一刀（只在工具路补词表 note）
// 钉成可回归的事实：
//   · 工具路（comfy_outpaint → lib/runtime.js 的 outpaint-params 步，params.paramPolicy="lenient"）
//     对**值坏**的几何键仍按 0.9.0 recon C4 的口径：摘掉坏键、按缺省继续、逐条留 note —— 这条**故意不推翻**，
//     它由 tests/verify-outpaint-params.mjs §H（:545-558、:953-955）与 tests/verify-0.9.10-outpaint-inner.mjs
//     （:314-316）三处钉着；把它改成硬报错会同时把这三条钉翻掉，而那不是 OBS-7 要的东西。
//   · 卡片 preview 路：一个可用几何参数都没落下来时补一张四边全 0 的占位表 + note，note 里带
//     「会被读到的几何键只有 …」这份词表（lib/outpaint.js 的 vocabSuffix）。
//   · 卡片 run 路：validateOutpaintRunBody 对未知字段直接拒绝并点名；同样的坏值由路由那次
//     resolveOutpaintGeometry 预检抛 OutpaintParamError → 中文 400，且都在占用会话槽之前。
// 本卡的增量只有那一刀：工具路的丢键 note 现在也带同一份词表，于是「按缺省继续」不再是不可解释的降级。
// 词表两处必须逐键一致 —— 这里从两份源码里把键名列出来对照，谁漂了谁红。
//
// 用法：node tests/verify-0.9.10-outpaint-pad-policy.mjs   （DSH_TEST_VERBOSE=1 打印每条断言）

import { readFileSync } from "node:fs";

import { OutpaintParamError, OUTPAINT_RUN_FIELDS, resolveOutpaintGeometry, resolveOutpaintGeometryLenient, validateOutpaintRunBody } from "../lib/outpaint.js";
import { RUN_PREPARE_STEPS } from "../lib/runtime.js";
import { createWorkflowStore } from "../lib/workflows.js";
import { FIXTURE_STORE_DIR } from "./fixtures/0.9.5-bundled-data/bundled-fixture.mjs";

const VERBOSE = process.env.DSH_TEST_VERBOSE === "1";
let passed = 0;
let failed = 0;
const failures = [];

const say = (line) => {
	if (VERBOSE) console.log(line);
};
function ok(cond, label) {
	if (cond === true) {
		passed += 1;
		say(`  ok   ${label}`);
	} else {
		failed += 1;
		failures.push(label);
		console.log(`  FAIL ${label}`);
	}
}
function eq(label, got, want) {
	ok(JSON.stringify(got) === JSON.stringify(want), `${label} — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}
function has(label, hay, needle) {
	ok(String(hay).includes(needle), `${label} — 应含 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(hay).slice(0, 320))}`);
}
function lacks(label, hay, needle) {
	ok(!String(hay).includes(needle), `${label} — 不该含 ${JSON.stringify(needle)}`);
}
function countOf(hay, needle) {
	return String(hay).split(needle).length - 1;
}

const RT_SRC = readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8");
const OUT_SRC = readFileSync(new URL("../lib/outpaint.js", import.meta.url), "utf8");
const INDEX_SRC = readFileSync(new URL("../index.js", import.meta.url), "utf8");

const paramsStep = RUN_PREPARE_STEPS.find((step) => step.id === "outpaint-params");
ok(paramsStep !== undefined, "拿到 prepare 的 outpaint-params 那一步");

const silentLog = { info() {}, warn() {}, error() {} };
const fixtureStore = createWorkflowStore(FIXTURE_STORE_DIR, { log: () => {} });
const qwenGraph = fixtureStore.graphOf("Qwen-2.1");
ok(qwenGraph !== undefined && qwenGraph !== null, "fixture store 里的 Qwen-2.1 外补图（孤海画板链）读到了");

const fakeState = ({ graph, baseParams, params = {}, bindings = [] }) => ({
	kind: "outpaint",
	entry: { name: "Qwen-2.1", bindings },
	graph,
	params,
	baseParams,
	sessionCwd: process.cwd(),
	baseUrl: "http://127.0.0.1:1",
	clientId: "c",
	exec: { signal: undefined },
	outpaintEntryNames: ["Qwen-2.1"],
	ctx: { logger: silentLog },
});
const noteText = (state) => (state.outpaint?.notes ?? []).join(" | ");
const BAD_GEOMETRY = { mode: "ratio", ratio: "16:9", mp: 9, scale: 9, sourceWidth: 1000, sourceHeight: 800, cfg: 2 };

/* ================================================================ §A 工具路：丢坏键 + 按缺省继续（不推翻） */

console.log("§A 工具路（paramPolicy=lenient）：坏值键照旧摘掉、按缺省继续、note 点名");

const lenient = fakeState({ graph: qwenGraph, baseParams: { ...BAD_GEOMETRY }, params: { paramPolicy: "lenient", cfg: 2 } });
paramsStep.run(lenient);
eq("mp=9 越界 → 摘键后按缺省 mp=1 继续（不炸整跑）", lenient.outpaint.geometry.mp, 1);
eq("scale=9 越界 → 同样摘键按缺省 scale=1", lenient.outpaint.geometry.scale, 1);
has("note 里点名「工具路已丢弃非法参数」", noteText(lenient), "工具路已丢弃非法参数");
has("note 点名 mp", noteText(lenient), "mp");
has("note 点名 scale", noteText(lenient), "scale");
ok((lenient.outpaint.dropped ?? []).length >= 2, `dropped 数组把丢掉的键都留着（实得 ${JSON.stringify((lenient.outpaint.dropped ?? []).map((d) => d.field))})`);
eq("每个被丢的键各留一条 note（0.9.0 C4 那口径照旧，本卡不改这个计数）", countOf(noteText(lenient), "工具路已丢弃非法参数"), (lenient.outpaint.dropped ?? []).length);
ok((lenient.outpaint.dropped ?? []).length >= 2, `至少两个坏键 → 至少两条丢键 note（实得 ${(lenient.outpaint.dropped ?? []).length}）`);

/* ================================================================ §B 本卡的一刀：工具路也给出词表 */

console.log("§B 工具路的丢键回执现在也带「会被读到的键名窗口」（与 preview 那份词表同一份）");

has("词表 note 出现在工具路", noteText(lenient), "被读到的键名窗口只有");
has("词表 note 明说这次是【按缺省继续】而不是失败", noteText(lenient), "按缺省继续");
has("词表里列出 left", noteText(lenient), "left");
has("词表里列出 left", noteText(lenient), "left");
has("词表里列出 padsPx", noteText(lenient), "padsPx");
has("词表里列出 margins", noteText(lenient), "margins");
has("词表里列出 width+height 成对这条约束", noteText(lenient), "width+height（必须成对）");
has("词表 note 说清 run 路是 400 而不是缺省（两条路口径写明白）", noteText(lenient), "直接 400 点名");
has("词表 note 教模型改哪里", noteText(lenient), "comfy_outpaint 的参数");
eq("词表 note 只塞一次（三枚坏键也只补一条，解释不叠层）", countOf(noteText(lenient), "被读到的键名窗口只有"), 1);
{
	const notes = lenient.outpaint.notes;
	const dropAt = notes.findIndex((n) => n.includes("工具路已丢弃非法参数"));
	const vocabAt = notes.findIndex((n) => n.includes("被读到的键名窗口只有"));
	ok(dropAt >= 0 && vocabAt > dropAt, `词表 note 排在丢键 note 之后（先点名丢了什么、再说该给什么；dropAt=${dropAt}, vocabAt=${vocabAt}）`);
}

console.log("  词表逐键对照（lib/runtime.js 这份与 lib/outpaint.js 那份不许漂）");
const splitKeys = (raw) => raw
	.split("、")
	.map((one) => one.trim())
	.filter((one) => one !== "");
const runtimeVocab = /const OUTPAINT_READABLE_GEOMETRY_KEYS = "([^"]*)"/.exec(RT_SRC);
const previewVocab = /会被读到的几何键只有 ([^；]*)；/.exec(OUT_SRC);
ok(runtimeVocab !== null, "lib/runtime.js 里那份词表常量在位");
ok(previewVocab !== null, "lib/outpaint.js 里 preview 那份词表（vocabSuffix）在位");
const runtimeKeys = runtimeVocab === null ? [] : splitKeys(runtimeVocab[1]);
const previewKeys = previewVocab === null ? [] : splitKeys(previewVocab[1]);
ok(runtimeKeys !== null && runtimeKeys.length >= 11, `runtime 那份词表能解析出键名（实得 ${JSON.stringify(runtimeKeys)}）`);
ok(previewKeys !== null && previewKeys.length >= 11, `outpaint 那份词表能解析出键名（实得 ${JSON.stringify(previewKeys)}）`);
eq("两份词表逐键、逐序一致", runtimeKeys, previewKeys);
eq("词表键数就是 12 项（left/right/top/bottom/margins/padsPx/ratios/ratio/mp/width+height/scale/snap）", runtimeKeys.length, 12);
for (const key of runtimeKeys) {
	// width+height 在词表里是合成写法（必须成对），内核源码里出现的是 width 与 height 两个键。
	const needles = key === "width+height（必须成对）" ? ["width", "height"] : [key];
	for (const needle of needles) {
		ok(OUT_SRC.includes(needle), `词表里的 ${key} → 内核源码里能看到 ${needle}`);
	}
}
has("工具路那份词表 note 也教模型改哪里（不是只报告）", noteText(lenient), "请在 comfy_outpaint 的参数里换成上面这些名字与窗口");

/* ================================================================ §C 没丢键时不多塞 note */

console.log("§C 负控：这次没有坏键 → 词表 note 不出现（降级才解释，正常不啰嗦）");

const clean = fakeState({ graph: qwenGraph, baseParams: { mode: "ratio", ratio: "16:9", mp: 2, scale: 1, sourceWidth: 1000, sourceHeight: 800 }, params: { paramPolicy: "lenient" } });
paramsStep.run(clean);
eq("mp=2 在窗口内 → 原样生效", clean.outpaint.geometry.mp, 2);
eq("没有键被丢", clean.outpaint.dropped, []);
lacks("正常路径不带丢键 note", noteText(clean), "工具路已丢弃非法参数");
lacks("正常路径不带词表 note", noteText(clean), "被读到的键名窗口只有");

/* ================================================================ §D 卡片 run / preview 路照旧严格（我没渗改） */

console.log("§D 卡片 run 路与 preview 路照旧（工具路的宽松没有渗进路由）");

const strictState = fakeState({ graph: qwenGraph, baseParams: { mode: "ratio", ratio: "16:9", mp: 9, sourceWidth: 1000, sourceHeight: 800 }, params: {} });
let kernelErr = null;
try {
	paramsStep.run(strictState);
} catch (error) {
	kernelErr = error;
}
ok(kernelErr instanceof OutpaintParamError, "不带 paramPolicy（卡片 run 预检那条路）时内核照旧抛 OutpaintParamError");
has("400 文案点名 mp", kernelErr?.message ?? "", "mp");
has("400 文案给出允许范围 1–4", kernelErr?.message ?? "", "1–4");
eq("400 的状态码是 400", kernelErr?.statusCode, 400);
eq("400 点名的字段是 mp", kernelErr?.field, "mp");

let runBodyErr = null;
// run 路的未知字段是【返回值里的 error】，不是抛异常：{ error: "未知字段：pad_left（允许 …）" }。
// 路由层（lib/routes/outpaint.js:904-922）据此在占用会话槽之前发 400，本卡只钉这一层的事实。
const runBodyUnknown = validateOutpaintRunBody({ sessionId: "s", cwd: ".", workflow: "Qwen-2.1", image: "a.png", pad_left: 40 });
ok(typeof runBodyUnknown?.error === "string" && runBodyUnknown.error !== "", `run 路对拼错的顶层键名（pad_left）返回 error 而不是收下（实得 ${JSON.stringify(runBodyUnknown)}）`);
has("拒绝文案点名那个拼错的键", runBodyUnknown?.error ?? "", "pad_left");
has("拒绝文案把允许的键名一起给出（可改正）", runBodyUnknown?.error ?? "", "允许");
ok(OUTPAINT_RUN_FIELDS.includes("left") && !OUTPAINT_RUN_FIELDS.includes("pad_left"), "run 白名单里只有 left，没有 pad_left（所以拼错必被点名）");
const ROUTES_SRC = readFileSync(new URL("../lib/routes/outpaint.js", import.meta.url), "utf8");
has("路由层把这份 error 直接翻成 400（本卡没有另造第二套校验）", ROUTES_SRC, "sendError(res, 400, bodyError.error)");
const strictUnknown = (() => {
	try {
		resolveOutpaintGeometry({ left: 10, right: 10, top: 0, bottom: 0, sourceWidth: 1000, sourceHeight: 800, count: 0 });
		return null;
	} catch (error) {
		return error;
	}
})();
ok(strictUnknown instanceof OutpaintParamError, "同一份坏值（count=0）走严格内核时是抛错，不是丢键 —— 与工具路的差别就在这里");
has("严格内核的文案点名 count", strictUnknown?.message ?? "", "count");

const kernelLenient = resolveOutpaintGeometryLenient({ left: 10, right: 10, top: 0, bottom: 0, sourceWidth: 1000, sourceHeight: 800, count: 0 });
ok(kernelLenient.dropped.some((d) => d.field === "count"), "内核级 lenient 包装照旧：值坏的 count 进 dropped");
has("内核级 note 也点名丢掉的键", kernelLenient.notes.join("；"), "工具路已丢弃非法参数");
let strictKernelErr = null;
try {
	resolveOutpaintGeometry({ left: 10, right: 10, top: 0, bottom: 0, sourceWidth: 1000, sourceHeight: 800, count: 0 });
} catch (error) {
	strictKernelErr = error;
}
ok(strictKernelErr instanceof OutpaintParamError, "同一份内核不带 lenient 时照旧抛（词表与范围都在文案里）");

/* ================================================================ §E 工具路收不到拼错的键名（schema 层已经关掉） */

console.log("§E 工具路能送出的几何键名 ⊆ 词表（拼错键名在 index.js 的逐条列举里进不来）");

// 锚点必须是【真正的 runComfyUI 调用点】，不是第一个 kind:"outpaint"：index.js 里 `kind: "outpaint",` 出现在
// 三处（comfy_outpaint 工具的 preview 载荷 :2761、它的 runComfyUI 调用 :2846、勾选卡的调用 :3370），
// 第一处是回给卡片的 preview 载荷，键名形状不一样。这里按 `runComfyUI(ctx, config, {` + 紧跟的 kind 定位，
// 再从那次调用里按花括号配平衡出 params 字面量（用 indexOf("outpaintEntryNames") 会吃到几千字符外）。
const callMatches = [...INDEX_SRC.matchAll(/runComfyUI\(ctx, config, \{/g)];
ok(callMatches.length >= 4, `index.js 里找到多处 runComfyUI 调用（实得 ${callMatches.length}）`);
const outpaintCall = callMatches.find((m) => /kind: "outpaint",/.test(INDEX_SRC.slice(m.index, m.index + 400)));
ok(outpaintCall !== undefined, "定位到 comfy_outpaint 的 runComfyUI 调用点（不是 preview 载荷那处 kind）");
const outpaintCallStart = outpaintCall.index;
const callBlock = INDEX_SRC.slice(outpaintCallStart, INDEX_SRC.indexOf("});", outpaintCallStart));
has("这一处就是工具路（它把 paramPolicy 标成 lenient）", callBlock, 'paramPolicy: "lenient"');
const paramsOpen = INDEX_SRC.indexOf("params: {", outpaintCallStart);
ok(paramsOpen > outpaintCallStart && paramsOpen < outpaintCallStart + callBlock.length, "params 字面量在那次调用里面");
let paramsClose = -1;
{
	let depth = 0;
	for (let i = paramsOpen; i < INDEX_SRC.length; i += 1) {
		if (INDEX_SRC[i] === "{") depth += 1;
		else if (INDEX_SRC[i] === "}") {
			depth -= 1;
			if (depth === 0) {
				paramsClose = i;
				break;
			}
		}
	}
}
ok(paramsOpen >= 0 && paramsClose > paramsOpen, `切到 comfy_outpaint 的 params 字面量（${paramsOpen} → ${paramsClose}）`);
const toolBlock = INDEX_SRC.slice(paramsOpen, paramsClose + 1);
ok(toolBlock.length > 200 && toolBlock.length < 3000, `params 块长度合理（${toolBlock.length} 字符）`);
has("params 块里能看到 snap（工具路的几何档位就是这么送进去的）", toolBlock, "snap:");
const toolKeys = [...toolBlock.matchAll(/(?:^{|[,{])\s*([a-z][a-zA-Z0-9]*):/g)].map((m) => m[1]);
ok(toolKeys.length >= 18, `列出工具 params 的键名（实得 ${toolKeys.length} 个：${toolKeys.join(",")}）`);
has("工具把 args.left 接进内核的 left（键名就是词表里那个）", toolBlock, "left: args.left,");
eq("params 字面量里没有任何 pad_* / padXxx 别名（工具送出的几何键名只有词表那一套）", toolKeys.filter((key) => /^pad[_A-Z]|[Pp]ad[_A-Z]/.test(key)), []);
lacks("index.js 全文没有 padLeft 这种驼峰别名（模型写错键名时它根本进不了 params，只会被静默忽略）", INDEX_SRC, "padLeft");
/* 诚实的边界：pad_left / pad_right / … 确实是【条目 defaults 与模板】那一层的键（运行期由外补步把算好的
   四边写回 baseParams 去替换 {{pad_left}} 这类占位符，lib/runtime.js:4595-4599），但它不在工具路的可读几何键里。
   所以「模型把 left 写成 pad_left」在工具路是【静默没给】，不是被拒绝 —— 这正是 §B 那份词表 note 存在的理由。 */
has("运行期会把算好的四边写回 baseParams.pad_*（占位符替换用的内部键，不是工具词表）", RT_SRC, "baseParams.pad_left = geometry.padsPx.left;");
has("读不出原图尺寸那条分支只夹越界值、不丢键（clampUnknownOutpaintPads）", RT_SRC, "clampUnknownOutpaintPads(baseParams)");
// 词边界是必要的：不写 \b 的话 "prompt" 里也含 "mp"，会被当成几何键名误报。
const GEOMETRY_SHAPED = /\b(pad|expand|inset|border|margin|ratio|mp|scale|snap|width|height|left|right|top|bottom)\w*\b/i;
const geometryKeys = toolKeys.filter((key) => GEOMETRY_SHAPED.test(key));
const unknownGeometry = geometryKeys.filter((key) => !runtimeKeys.includes(key) && key !== "margins" && key !== "width" && key !== "height" && key !== "image_path" && key !== "max_side" && key !== "keepKit");
eq("工具送出的几何形状键名都在词表里（width/height 是成对那一项，margins 在词表里）", unknownGeometry, []);
for (const key of ["left", "right", "top", "bottom", "margins", "ratios", "ratio", "mp", "width", "height", "scale", "snap"]) {
	ok(toolKeys.includes(key), `工具路的 params 里能看到词表里的 ${key}（实得 ${JSON.stringify(toolKeys)}）`);
}
eq("工具送出的几何键名集合就是这 12 个（多一个少一个都算漂）", geometryKeys, ["left", "right", "top", "bottom", "margins", "ratios", "ratio", "mp", "width", "height", "scale", "snap"]);

/* ================================================================ §F 边界：坏值只丢一次，不重复解释 */

console.log("§F 三个坏键也只补一条词表 note（解释不叠层）");

const threeBad = fakeState({ graph: qwenGraph, baseParams: { mode: "ratio", ratio: "16:9", mp: 9, scale: 9, snap: 7, sourceWidth: 1000, sourceHeight: 800 }, params: { paramPolicy: "lenient" } });
paramsStep.run(threeBad);
ok(threeBad.outpaint.dropped.length >= 2, `三个坏键至少丢了两个（实得 ${JSON.stringify(threeBad.outpaint.dropped.map((d) => d.field))}）`);
eq("词表 note 仍只有一条（三枚坏键共用一条）", countOf(noteText(threeBad), "被读到的键名窗口只有"), 1);
has("几何本身的 note 没被词表挤掉（这次目标画布小于原图那条仍在）", noteText(threeBad), "目标画布小于原图");
eq("丢键 note 数 == dropped 数（解释不叠层）", countOf(noteText(threeBad), "工具路已丢弃非法参数"), threeBad.outpaint.dropped.length);

console.log(`\nverify-0.9.10-outpaint-pad-policy: ${passed} 通过 / ${failed} 失败`);
if (failed > 0) {
	console.log(failures.map((f) => `  - ${f}`).join("\n"));
	process.exitCode = 1;
}
