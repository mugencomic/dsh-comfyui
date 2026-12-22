#!/usr/bin/env node
/* tests/verify-slots.mjs — t1 需求 12 根因:family + slots 上行、aspectRatio 前置校验
 *
 * 覆盖:
 *  1) lib/families.js detectFamily —— name token(含变体/负例)、graph class_type 兜底、混合图多数决、
 *     kind 不参与判定、任何输入都不抛且必落 FAMILIES 之一;并钉住两个已知盲区(名字骗过图、复合名先命中者赢)。
 *  2) lib/slots.js deriveSlots —— 绑定顺序 + 同 ph 首个绑定获胜 + 模板化未绑定挂尾(node/input=null)、
 *     图对象与序列化 JSON 文本等价、slotsLabel 截断。
 *  3) lib/routes/workflows.js storeRow + 真 GET /comfyui/workflows 与 POST /comfyui/workflows/graph
 *     —— 每行都带 family/slots(面板与目录段的数据源)。
 *  4) lib/runtime.js assertAspectRatioSlot —— 逐字对齐源码里的报错模板(切片自证),且 RUN_PREPARE_STEPS
 *     里那一步在 merge-params 之后、只对工具传值生效(即调用 ComfyUI 之前就会失败);F-35:文案尾巴是一条
 *     可执行的 size 建议,数值与 lib/pixels.js defaultWH(设置层 mp/multiple) 的换算逐位一致,无 width+height
 *     槽的条目则反过来叫用户别传 size。
 *  5) index.js 目录段 —— 每条目尾的 `slots:` 名单(窗口 = CATALOG_SLOTS_LIMIT=20 或预算档位 + …)、每 kind 行只有一句
 *     aspectRatio 总则、行首锚 `- <tool> (kind=k): ` 不变;ASPECT_RATIO_PARAM 描述改了读 slots。
 *  6) 仓库随包分发的真实 store/ —— 最宽条目(实测 17 槽)在目录行里的溢出形态(窗口按预算档位走,不硬钉 20)、
 *     以及 T5 的 prompt 预算机制:整块 ≤ CATALOG_CHARS_BUDGET(源码里的常量),超出时按档位阶梯 20→12→8→4→不列
 *     slots 逐级压缩;条目名/tags/★/[stored]/[skill]/标记一律不丢(§5c/§5d 正面断言,合成宽 store 盯降档过程)。
 *  7) comfy_inspect(lib/inspect.js + index.js 注册)—— 返回结构(name/kind/family/slots/slotNames/defaults/
 *     order/tags/twoPass)、顺序=选型顺序、与 storeRow/slotsLabel 同源、只读(不联网不写盘)、workflow 选型纪律
 *     在参数描述/提示段/目录段三处口径一致。
 *  8) F-36 foldRedundantAspectRatio(size+aspectRatio 同时传)—— 条目无 aspect_ratio 槽但绑 width+height 且
 *     kind 有尺寸语义时:比例一致(容差 ASPECT_RATIO_SIZE_TOLERANCE=2%)→ 接受、删掉 aspect_ratio(params 与
 *     baseParams 两份都删)、note 进回执散文行(不污染 Saved: 行);比例不一致 → 拒绝,文案含两个比值 + 该比例
 *     实际需要的 size(defaultWH 换算)+ 「或砍掉 aspectRatio」;只传 aspectRatio / 条目有 aspect_ratio 槽 /
 *     不绑 width+height / outpaint·tts / 比例读不出来 → 一律不折叠,维持 §4 的 F-35 行为。折叠在拒绝之前
 *     (源码顺序钉),容差是 lib/runtime.js 常量而非新 settings 键。
 * 零子进程;写盘只在 mkdtemp 里的假 store;仓库 store/ 只读(list/graphOf),不写、不碰 tmp/、sessions/、settings.json。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { detectFamily, FAMILIES } from "../lib/families.js";
import { appendImageSlotNames, deriveSlots, slotNames, slotsLabel } from "../lib/slots.js";
import { assertAspectRatioSlot, parseAspectToken, RUN_PREPARE_STEPS, foldRedundantAspectRatio, ASPECT_RATIO_SIZE_TOLERANCE } from "../lib/runtime.js";
import { defaultWH, MP_MAX, MP_MIN, MULT_MAX, MULT_MIN } from "../lib/pixels.js";
import { createSettingsStore } from "../lib/settings.js";
/* 0.9.5 #19：runtime 没被注入 store 时自建的兜底 settings 落在【数据目录】，不再落包目录。 */
import { resolveDataDir } from "../lib/data-dir.js";
/* 0.9.5 t21：这一套件的 settings / workflow store 两面原来读【工作区活盘】（settings 走 resolveDataDir
   的兜底链、store/ 直接拼仓库根）。那两份都是运行副本：用户在 ComfyUI 面板改一次档位或条目名，这里就从
   「档位矩阵对不上」变成 `Cannot read properties of null (reading 'bindings')` 这种崩法（t10 全量回归里
   本套件那条红正是它）。改读 tests/fixtures/0.9.5-bundled-data 的冻结出厂件：settings 那半边照走 #19 的
   resolveDataDir 解析器（只是把落点用 DSH_COMFYUI_DATA_DIR 钉到夹具上，解析语义没有被绕过），store 那半边
   直接指夹具目录。 */
import { FIXTURE_DIR, FIXTURE_STORE_DIR, fixtureSelfCheck } from "./fixtures/0.9.5-bundled-data/bundled-fixture.mjs";
process.env.DSH_COMFYUI_DATA_DIR = FIXTURE_DIR; // 必须早于下面 createSettingsStore(resolveDataDir(...))
import { createWorkflowStore, multiImageEntryFields } from "../lib/workflows.js";
import { storeRow } from "../lib/routes/workflows.js";
import { inspectWorkflows, INSPECT_SLOTS_LIMIT } from "../lib/inspect.js";
import { candidatesFor } from "../lib/pick.js";
import { ROUTE_BASE } from "../lib/http.js";
import { workflowsCatalogSection, drawSummary, catalogBudgetOf } from "../index.js";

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
const sliceInner = (src, start, end, what) => {
	const a = src.indexOf(start);
	if (a === -1) throw new Error(`切片失败:${what} 找不到起点锚 ${JSON.stringify(start)}`);
	const b = src.indexOf(end, a + start.length);
	if (b === -1) throw new Error(`切片失败:${what} 找不到终点锚 ${JSON.stringify(end)}`);
	return src.slice(a + start.length, b);
};
const scratchDirs = [];
const freshDir = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
};
const quietLog = { warn() {}, log() {} };

const RT_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "runtime.js"), "utf8");
const IDX_SRC = readFileSync(join(import.meta.dirname, "..", "index.js"), "utf8");
const ROUTE_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "routes", "workflows.js"), "utf8");

/* ---------- 1. detectFamily:name token ---------- */
const NAME_CASES = [
	["qwen2.1", "qwen"],
	["qwen21-edit4slot", "qwen"],
	["Qwen-Image-Edit", "qwen"],
	["QWEN", "qwen"],
	["flux-dev", "flux"],
	["Flux.1-dev", "flux"],
	["krea2-t2i", "krea2"],
	["KREA", "krea2"],
	["z-image", "zimage"],
	["zimage", "zimage"],
	["Z-Image-Turbo", "zimage"],
	["z image base", "zimage"],
	["anima", "anima"],
	["anima-style", "anima"],
	["minimax-h3-video", "minimax-h3"],
	["MiniMax-Video-01", "minimax-h3"],
	["hailuo-2", "minimax-h3"],
	["ltx2-3-t2v", "ltx2-3"],
	["LTXV-13B", "ltx2-3"],
	["index-tts", "index-tts"],
	["indextts-v2", "index-tts"],
	["IndexTTS2", "index-tts"],
	// 负例:英文词/无关名字不许抢 card
	["animation-helper", "blank"],
	["animatediff-x", "blank"],
	["index-of-workflows", "blank"],
	["my-t2i-v3", "blank"],
	["workflow 7", "blank"],
	["", "blank"],
];
for (const [name, expected] of NAME_CASES) {
	eq(detectFamily({ name, kind: "image", graph: null }), expected, `detectFamily name=${JSON.stringify(name)} → ${expected}`);
}

/* graph class_type 兜底(名字什么都没说) */
const GRAPH_CASES = [
	[{ "1": { class_type: "QwenImageEncode", inputs: {} } }, "qwen"],
	[{ "1": { class_type: "FluxGuidance", inputs: {} } }, "flux"],
	[{ "1": { class_type: "Krea2Pipeline", inputs: {} } }, "krea2"],
	[{ "1": { class_type: "ZImagePipeline", inputs: {} } }, "zimage"],
	[{ "1": { class_type: "AnimaSampler", inputs: {} } }, "anima"],
	[{ "1": { class_type: "MiniMaxHailuoNode", inputs: {} } }, "minimax-h3"],
	[{ "1": { class_type: "LTXVImgCond", inputs: {} } }, "ltx2-3"],
	[{ "1": { class_type: "IndexTTSLoader", inputs: {} } }, "index-tts"],
	[{ "1": { class_type: "EmptyLatentImage", inputs: {} }, "2": { class_type: "KSampler", inputs: {} } }, "blank"],
	// 混合图:节点数多的一方赢(2 Krea vs 1 Flux)
	[{ "1": { class_type: "Krea2Pipeline", inputs: {} }, "2": { class_type: "Krea2Upscale", inputs: {} }, "3": { class_type: "FluxGuidance", inputs: {} } }, "krea2"],
];
for (const [graph, expected] of GRAPH_CASES) {
	eq(detectFamily({ name: "my-t2i-v3", kind: "image", graph }), expected, `graph 兜底 ${Object.values(graph).map((n) => n.class_type).join("+")} → ${expected}`);
}
eq(detectFamily(), "blank", "无参调用不抛异常,直接 blank");
eq(detectFamily({ name: null, kind: undefined, graph: "not-an-object" }), "blank", "脏输入(graph 是字符串/名字为 null)也落 blank");
for (const [name] of NAME_CASES) {
	ok(FAMILIES.includes(detectFamily({ name })), `detectFamily(${JSON.stringify(name)}) 的返回必在 FAMILIES 里`);
}
// kind 不参与判定(同一名字在三种 kind 下必须同一张卡)
for (const name of ["qwen2.1", "krea2-t2i", "minimax-h3-video"]) {
	const fams = ["image", "edit", "outpaint", "tts", "video"].map((kind) => detectFamily({ name, kind, graph: null }));
	eq(new Set(fams).size, 1, `kind 不影响 family:${name} 在五种 kind 下都是 ${fams[0]}`);
	eq(detectFamily({ name: "krea2-t2i", kind: "video", graph: null }), "krea2", "kind 与名字矛盾时以名字为准(krea2-t2i + kind=video 仍 krea2)");
}
// 已知盲区(钉住成契约,改它必须是自觉决定):名字骗过 graph;复合名按 NAME_RULES 顺序先命中者赢
eq(detectFamily({ name: "anima-sketch", kind: "image", graph: { "1": { class_type: "QwenImageEncode", inputs: {} } } }), "anima", "盲区①已知:名字先于 graph —— anima-sketch 跑 Qwen 也拿 anima 卡");
eq(detectFamily({ name: "flux-krea-distill", kind: "image", graph: null }), "krea2", "盲区②已知:复合名取 NAME_RULES 里先命中的 family(flux-krea → krea2)");

/* ---------- 2. deriveSlots:绑定顺序 → 模板化未绑定挂尾 ---------- */
const GRAPH_T = {
	"1": { class_type: "QwenImageEncode", inputs: { text: "{{prompt}}", negative: "{{negative}}", width: "{{width}}", height: "{{height}}" } },
	"2": { class_type: "QwenImageKSampler", inputs: { seed: "{{seed}}" } },
};
const BIND_T = [
	{ node: "1", input: "text", ph: "prompt" },
	{ node: "2", input: "seed", ph: "seed" },
	{ node: "1", input: "text", ph: "prompt" }, // 同一 ph 绑两个节点:只算一个槽,首个绑定获胜
	{ node: "1", input: "width", ph: "width" },
];
const slotsT = deriveSlots(GRAPH_T, BIND_T);
eqJson(slotNames(slotsT), ["prompt", "seed", "width", "negative", "height"], "槽序 = 绑定顺序(prompt,seed,width)→ 未绑定按模板发现序(negative,height)挂尾");
eqJson(slotsT[0], { ph: "prompt", node: "1", input: "text" }, "绑定槽带 node/input");
eqJson(slotsT[2], { ph: "width", node: "1", input: "width" }, "同 ph 的第二个绑定不产生第二个槽");
eqJson(slotsT[3], { ph: "negative", node: null, input: null }, "模板化未绑定的槽 node/input=null(区别于「没有这个槽」)");
eqJson(deriveSlots(JSON.stringify(GRAPH_T), BIND_T), slotsT, "graph 传序列化 JSON 文本与传对象等价(pick.js 给运行时的是文本)");
eqJson(deriveSlots(null, BIND_T), slotsT.filter((s) => s.node !== null), "graph 读不到时只剩绑定槽(krea2/minimax 那类图本来就没有 {{ph}})");
eqJson(deriveSlots(GRAPH_T, null), [{ ph: "prompt", node: null, input: null }, { ph: "negative", node: null, input: null }, { ph: "width", node: null, input: null }, { ph: "height", node: null, input: null }, { ph: "seed", node: null, input: null }], "没有绑定时退化成纯模板槽");
eq(slotsLabel([], 8), "(no slots)", "空槽的 label 是 (no slots)");
eq(slotsLabel(slotsT, 3), "prompt, seed, width…", "slotsLabel 截断补 …,且不猜名字");
eq(slotsLabel(slotsT, 8), "prompt, seed, width, negative, height", "未超限的 label 用逗号+空格连接");

/* ---------- 3. 真 store + storeRow + 真路由:每行都带 family/slots ---------- */
const GRAPH_KREA2 = {
	"10": { class_type: "Krea2Pipeline", inputs: { prompt: "a cat", width: 1024, height: 1024, steps: 25, seed: 7, cfg: 3.5 } },
	"11": { class_type: "Krea2SaveImage", inputs: { images: ["10", 0] } },
};
const BIND_KREA2 = [
	{ node: "10", input: "prompt", ph: "prompt" },
	{ node: "10", input: "seed", ph: "seed" },
	{ node: "10", input: "steps", ph: "steps" },
	{ node: "10", input: "cfg", ph: "cfg" },
	{ node: "10", input: "width", ph: "width" },
	{ node: "10", input: "height", ph: "height" },
];
const GRAPH_WIDE = { "5": { class_type: "FluxPipeline", inputs: { a: "{{prompt}}" } } };
// 故意超过 index.js 的 CATALOG_SLOTS_LIMIT(当前 20)，这样目录段的 `…` 溢出分支一直有东西盯
// (真实条目最宽 17 个槽，落在窗口内；溢出只能靠 fixture 造)。
const BIND_WIDE = ["prompt", "negative", "seed", "width", "height", "steps", "cfg", "denoise", "megapixel", "multiple", "duration", "video_name", "video_name2", "audio_name", "audio_name2", "upscale", "text", "voice", "left", "right", "top", "bottom", "image_name", "image_name2"].map((ph) => ({ node: "5", input: ph, ph }));

const wfDir = freshDir("comfyui-slots-wf-");
const wfStore = createWorkflowStore(wfDir, { log: quietLog });
wfStore.save({ name: "krea2-t2i", kind: "image", graph: GRAPH_KREA2, bindings: BIND_KREA2, defaults: {}, tags: [], order: 1000 });
wfStore.save({ name: "qwen-mix", kind: "image", graph: GRAPH_T, bindings: BIND_T, defaults: {}, tags: [], order: 1010 });
wfStore.save({ name: "helper-7", kind: "edit", graph: { "1": { class_type: "EmptyLatentImage", inputs: {} } }, bindings: [], defaults: {}, tags: [], order: 1000 });
wfStore.save({ name: "wide-entry", kind: "video", graph: GRAPH_WIDE, bindings: BIND_WIDE, defaults: {}, tags: [], order: 1000 });

const rowKrea = storeRow(wfStore, wfStore.get("krea2-t2i"), {});
eq(rowKrea.family, "krea2", "storeRow 上行 family(krea2-t2i)");
eqJson(slotNames(rowKrea.slots), ["prompt", "seed", "steps", "cfg", "width", "height"], "storeRow 的 slots 就是绑定顺序:这张图没有 {{ph}},绑定面即全部槽");
eqJson(rowKrea.slots.map((s) => [s.node, s.input]), BIND_KREA2.map((b) => [b.node, b.input]), "每个槽都能回写到具体 node.input");
eqJson(rowKrea.placeholders, [], "krea2 这类图 placeholders 仍为空(旧面板就是据此判定,才误开放了 aspectRatio)");
ok(rowKrea.slots.length > 0 && rowKrea.placeholders.length === 0, "slots 与 placeholders 是两回事:前者是能力,后者只是模板");
const rowQwen = storeRow(wfStore, wfStore.get("qwen-mix"), {});
eq(rowQwen.family, "qwen", "storeRow 上行 family(qwen-mix:名字命中)");
eqJson(rowQwen.slots, slotsT, "storeRow 的 slots 与 deriveSlots 逐字一致(没有第二套推导)");
eq(storeRow(wfStore, wfStore.get("helper-7"), {}).family, "blank", "名字和 graph 都不认识 → blank(仍然有卡,不会 404)");
ok(Object.keys(rowKrea).includes("family") && Object.keys(rowKrea).includes("slots"), "行对象上 family/slots 是显式键(不是嵌套)");

// 真路由:GET /comfyui/workflows 每行带两键;POST /comfyui/workflows/graph 一并返回
const routes = [];
const { registerWorkflowRoutes } = await import("../lib/routes/workflows.js");
registerWorkflowRoutes({ effect: (fn) => { fn(); } }, { register: (r) => { routes.push(r); } }, {}, wfStore);
const byPath = new Map(routes.map((r) => [r.path, r]));
const fakeRes = () => {
	const res = { statusCode: null, headers: null, text: "", writeHead(status, headers) { res.statusCode = status; res.headers = headers ?? {}; }, end(data) { res.text = data === undefined ? "" : String(data); } };
	return res;
};
const getRes = fakeRes();
await byPath.get(`${ROUTE_BASE}/workflows`).handler({ method: "GET", url: `${ROUTE_BASE}/workflows` }, getRes);
eq(getRes.statusCode, 200, "GET /comfyui/workflows → 200");
const listed = JSON.parse(getRes.text).entries;
eq(listed.length, 4, "GET 列出四条 store 条目");
ok(listed.every((row) => typeof row.family === "string" && FAMILIES.includes(row.family)), "GET 每一行都带合法 family");
ok(listed.every((row) => Array.isArray(row.slots)), "GET 每一行都带 slots 数组");
const listedKrea = listed.find((row) => row.name === "krea2-t2i");
eqJson(slotNames(listedKrea.slots), ["prompt", "seed", "steps", "cfg", "width", "height"], "GET 行里的 slots 顺序与 storeRow 一致");
eq(listedKrea.family, "krea2", "GET 行里的 family 与 storeRow 一致");
const graphRes = fakeRes();
const postReq = (body) => ({
	method: "POST",
	url: `${ROUTE_BASE}/workflows/graph`,
	[Symbol.asyncIterator]() {
		let sent = false;
		return { next: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: Buffer.from(JSON.stringify(body)) })) };
	},
});
await byPath.get(`${ROUTE_BASE}/workflows/graph`).handler(postReq({ name: "krea2-t2i" }), graphRes);
eq(graphRes.statusCode, 200, "POST /comfyui/workflows/graph → 200");
const graphRow = JSON.parse(graphRes.text);
ok(typeof graphRow.family === "string" && Array.isArray(graphRow.slots), "graph 路由的响应也一并返回 family/slots");
eqJson(slotNames(graphRow.slots), ["prompt", "seed", "steps", "cfg", "width", "height"], "graph 路由的 slots 内容与 GET 一致");
ok(sliceInner(ROUTE_SRC, "export function storeRow(", "\n}\n").includes("family: detectFamily({"), "切片自证:family 只在 storeRow 里算一次(没有第二个消费者各自猜)");

/* ---------- 4. aspectRatio 前置校验:文案逐字对齐源码模板 + 可执行 size 建议(F-35) ---------- */
// 报错模板整段(含四处插值原文)按反引号对切出来:句首不能被锚点吃掉,否则自证出来的期望串会缺前半句
const TPL_START = RT_SRC.indexOf("`aspectRatio cannot be applied to workflow ");
ok(TPL_START > -1, "切片自证:runtime.js 里能定位 aspectRatio 报错模板的起点");
const TPL_END = RT_SRC.indexOf("`", TPL_START + 1);
ok(TPL_END > TPL_START, "切片自证:报错模板是不含内层反引号的模板字符串(切片锚不会被提前吃掉)");
const TPL_BODY = RT_SRC.slice(TPL_START + 1, TPL_END);
const p1 = TPL_BODY.split("${entry?.name}");
eq(p1.length, 2, "切片自证:模板里 entry.name 占位符恰好一处");
const p2 = p1[1].split("${entry?.kind}");
eq(p2.length, 2, "切片自证:模板里 entry.kind 占位符恰好一处");
const p3 = p2[1].split("${slotsLabel(slots, 20)}");
eq(p3.length, 2, "切片自证:模板里 slots 占位符恰好一处(报错时限 20 名)");
/* 0.6.0 需求⑦(T4 条目级百万像素/重抽数): 建议尺寸必须按「这个条目」实际会用的 mp 算，所以插值多了
   entry 第 5 参——本行断言的正是 runtime 只有一条建议路径(带 entry)，不存在第二套不感知条目的舍入。 */
const ADVICE_PH = "${aspectRatioSizeAdvice(slots, entry?.kind, params?.aspect_ratio, config, entry)}";
const p4 = p3[1].split(ADVICE_PH);
eq(p4.length, 2, "切片自证:句尾就是 size 建议的插值(建议拼在同一条报错里,不是第二条消息)");
eq(p4[1], "", "切片自证:建议插值是模板的最后一句(模型读到的最后一句必须可执行)");
ok(TPL_BODY.includes("compute width/height from the ratio and the configured megapixels"), "切片自证:报错句仍然给出修法(按 megapixels 换算),不是光报告失败");

const entryKrea = { name: "krea2-t2i", kind: "image", json: JSON.stringify(GRAPH_KREA2), bindings: BIND_KREA2 };
const kreaSlots = deriveSlots(entryKrea.json, entryKrea.bindings);
// F-35 契约核心:建议的尺寸 = lib/pixels.js 的真实换算。测试独立走一遍同一套 tier(直接读
// settings store 的 resolveImageMp/resolveImageMultiple,即 runtime 的 sizeDefaultsOf 走的同一批
// tier 函数),所以「文案里的数字」和「面板对未传 size 的换算」不可能各算各的。
/* 0.9.5 #19：那枚「没注入 store 时 runtime 自己建的兜底 settings」已经搬到数据目录（包目录会被宿主升级整目录
   替换）。所以这里也读数据目录 —— 否则两边各读各的文件，上面那句「同一套 tier」就是空话。
   判据不写死 MP 数值：它验的是「文案里的 size == defaultWH(当前 mp×1e6, 16/9, multiple)」这条换算纪律。 */
/* 夹具自检：档位矩阵的期望值全从这份冻结 settings.json 推导，先把盘本身钉住；顺带钉住
   「#19 的 resolveDataDir 在本套件解析到夹具目录」——解析链照走，只是落点被 DSH_COMFYUI_DATA_DIR 钉住。 */
{
	const fxCheck = fixtureSelfCheck();
	ok(fxCheck.ok, `前置：随包出厂夹具 ${fxCheck.files} 枚逐字节对得上清单（${fxCheck.problems.slice(0, 3).join("；") || "无异常"}）`);
	eq(resolveDataDir({ bundleDir: join(import.meta.dirname, "..") }).dir, FIXTURE_DIR, "前置：resolveDataDir 在本套件解析到夹具目录（不是包目录、也不是 ~/.dsh 那份运行副本）");
}
const SETTINGS = createSettingsStore(resolveDataDir({ bundleDir: join(import.meta.dirname, "..") }).dir);
const cfgMp = SETTINGS.resolveImageMp(undefined);
const cfgMultiple = SETTINGS.resolveImageMultiple(undefined);
/* 0.7.1 需求④：区间的上界不再写死 2.5，改成从 lib/pixels.js 的 MP_MAX 派生（全局尺现在是 0.5–4）。
   这条测的是 settings 层解析出来的【全局】imageMp，所以用全局尺；条目尺（上限 NODE_MP_MAX=16）
   由 verify-per-entry-settings.mjs / verify-mp-limits.mjs 钉。 */
eq(typeof cfgMp === "number" && cfgMp >= MP_MIN && cfgMp <= MP_MAX, true, `settings 层 imageMp 落在 ${MP_MIN}..${MP_MAX}(实测 ${cfgMp})`);
eq(Number.isInteger(cfgMultiple) && cfgMultiple >= 1 && cfgMultiple <= 256, true, `settings 层 imageMultiple 是 1..256 的整数(实测 ${cfgMultiple})`);
eqJson(parseAspectToken("16:9 (Widescreen)"), { w: 16, h: 9 }, "parseAspectToken 认得带英文后缀的枚举 token(工具传进来的就是这种)");
eqJson(parseAspectToken("2.35:1 (Ultrawide)"), { w: 2.35, h: 1 }, "parseAspectToken 支持小数比例");
eq(parseAspectToken("(not a ratio)"), null, "parseAspectToken 对读不出比例的 token 返回 null(此时不硬编尺寸)");
const wantWH = defaultWH(cfgMp * 1e6, 16 / 9, cfgMultiple);
const expectedAdvice = ` — use size "${wantWH.width}x${wantWH.height}" instead (16:9 at ${cfgMp} MP, aligned to ${cfgMultiple})`;
let threw = null;
try {
	assertAspectRatioSlot(entryKrea, { aspect_ratio: "16:9 (Widescreen)" });
} catch (error) {
	threw = error;
}
ok(threw instanceof Error, "aspectRatio 打在无 aspect_ratio 槽的条目上必须抛错(而不是静默丢掉)");
eq(threw?.message, `${p1[0]}krea2-t2i${p2[0]}image${p3[0]}${slotsLabel(kreaSlots, 20)}${p4[0]}${expectedAdvice}`, "报错文案 = 源码模板 + 实际 name/kind/slots + 独立算出的 size 建议(逐字)");
ok(threw.message.includes("prompt, seed, steps, cfg, width, height"), "报错里点名了真实槽位名(用户不看目录也能改对)");
ok(!threw.message.includes("aspect_ratio"), "无槽条目的报错不会误称自己有 aspect_ratio 槽");
// 建议本身可执行:串能被 parseSize 吃下、两个维度都对齐 multiple、面积不离 MP 档位
const adviceSize = (threw.message.match(/use size "(\d+)x(\d+)" instead/) || [])[0];
ok(typeof adviceSize === "string", `报错文案里就是 use size "<w>x<h>" instead 的形态(实测 ${JSON.stringify(adviceSize)})`);
eq(Number(threw.message.match(/use size "(\d+)x(\d+)/)[1]), wantWH.width, "建议宽度 = defaultWH 的换算结果(不是随手挑的)");
eq(Number(threw.message.match(/use size "(\d+)x(\d+)/)[2]), wantWH.height, "建议高度 = defaultWH 的换算结果(不是随手挑的)");
eq(Number(threw.message.match(/use size "(\d+)x(\d+)/)[1]) % cfgMultiple, 0, "建议尺寸满足 multiple 对齐规则(pixels.js 的 snapMultiple)");
eq(Number(threw.message.match(/use size "(\d+)x(\d+)/)[2]) % cfgMultiple, 0, "建议的另一维同样对齐 multiple");
eq(/\buse size "\d{1,5}x\d{1,5}"/.test(threw.message), true, "建议串就是 size 参数收的格式(WxH,parseSize 吃得下)");
ok(threw.message.includes(`${cfgMp} MP`) && threw.message.includes(`aligned to ${cfgMultiple}`), "建议同时报出所用的 MP 档位与对齐步长(用户能在面板核对)");
// 不绑 width+height 的条目:不能叫用户传一个会被静默丢掉的 size
const entryNoWH = { name: "pinned-pixels", kind: "image", json: JSON.stringify({ "1": { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1024 } } }), bindings: [{ node: "1", input: "prompt", ph: "prompt" }] };
let threwNoWH = null;
try {
	assertAspectRatioSlot(entryNoWH, { aspect_ratio: "4:3 (Standard)" }, {});
} catch (error) {
	threwNoWH = error;
}
ok(threwNoWH instanceof Error, "不绑 width/height 的条目上 aspectRatio 同样前置失败");
eq(threwNoWH?.message.endsWith("; this entry does not bind BOTH width and height, so a `size` would be dropped just as silently — omit both `aspectRatio` and `size` (the graph's own pixel size wins), or pick an entry whose slots list width and height"), true, "无 width+height 槽时建议翻转成「别传 size」(尺寸会被静默丢掉,不能再教人传)");
eq(threwNoWH.message.includes("use size"), false, "无槽条目的报错里绝不出现 use size(那是会被丢掉的建议)");

// 不该抛的三种情形
let quiet = 0;
try {
	assertAspectRatioSlot(entryKrea, { prompt: "x" });
	assertAspectRatioSlot(entryKrea, undefined);
	assertAspectRatioSlot({ ...entryKrea, bindings: [...BIND_KREA2, { node: "10", input: "ratio", ph: "aspect_ratio" }] }, { aspect_ratio: "16:9 (Widescreen)" });
	assertAspectRatioSlot({ name: "tmpl", kind: "image", json: JSON.stringify({ "1": { class_type: "Krea2Pipeline", inputs: { ratio: "{{aspect_ratio}}" } } }), bindings: [] }, { aspect_ratio: "1:1 (Square)" });
} catch (error) {
	quiet = error;
}
eq(quiet, 0, "没传 aspectRatio / 绑定了 aspect_ratio / 图里模板化了 aspect_ratio —— 三种都不拦");
eq(assertAspectRatioSlot(entryKrea, { aspect_ratio: undefined }), undefined, "aspect_ratio 显式 undefined 不拦(工具是把未传的参数置为 undefined)");
ok(sliceInner(RT_SRC, "export function assertAspectRatioSlot(", "\n}\n").includes("if (params?.aspect_ratio === undefined) return"), "切片自证:闸门只看工具传值,不查 entry.defaults 的钉死值");

const stepIds = RUN_PREPARE_STEPS.map((s) => s.id);
const mergeIdx = stepIds.indexOf("merge-params");
const guardIdx = stepIds.indexOf("aspect-ratio-slots");
ok(mergeIdx > -1, "RUN_PREPARE_STEPS 有 merge-params");
eq(guardIdx > mergeIdx, true, "aspectRatio 闸门排在 merge-params 之后(能看到最终 params),且仍在 prepare 阶段 = 调 ComfyUI 之前");
ok(RUN_PREPARE_STEPS.every((s) => typeof s.id === "string"), "prepare 步都有 id");
const guardStep = RUN_PREPARE_STEPS[guardIdx];
eq(guardStep.applies?.({ params: { prompt: "x" } }), false, "闸门 applies 对未传 aspectRatio 的调用直接跳过(不增加常规开销)");
eq(guardStep.applies?.({ params: { aspect_ratio: "1:1 (Square)" } }), true, "闸门 applies 只对带 aspectRatio 的调用生效");
eq(await guardStep.run({ entry: entryKrea, params: { aspect_ratio: "16:9 (Widescreen)" } }).then(() => null, (e) => e.message), threw === null ? null : threw.message, "真跑这一步也抛同一句(装配阶段就失败,ComfyUI 收不到请求)");
ok(RT_SRC.indexOf("runSteps(RUN_PREPARE_STEPS, state)") < RT_SRC.indexOf("runSteps(RUN_ATTEMPT_STEPS, attemptState)"), "切片自证:prepare 调用在 attempts 调用之前(行 1076 < 1676)—— 闸门抛错到不了 ComfyUI");

/* ---------- 5. 目录段:每条目 slots + 每 kind 一句总则 ---------- */
const RULE = sliceInner(IDX_SRC, 'const CATALOG_ASPECT_RULE = "', '";', "目录段 aspectRatio 总则");
ok(RULE.includes("aspectRatio") && RULE.includes("aspect_ratio") && RULE.includes("width/height"), "切片自证:总则点名 slots 含 aspect_ratio 才可用、否则自算 width/height");
// 目录段的槽名单上限:t8 从 8 提到 16(盲区⑦收口),t22 再提到 20 —— 16 那个数字是按随包 store
// 的出厂宽度定的,而 store/ 是运行副本,用户再绑几个变量就把最宽条目推到窗口外了。断言取源码里的值。
const CAT_LIMIT = Number(sliceInner(IDX_SRC, "const CATALOG_SLOTS_LIMIT = ", ";", "目录段槽名单上限"));
eq(CAT_LIMIT, 20, "目录段槽名单上限 = 20(8 会截掉媒体类槽,16 会被真机上的再绑变量顶掉)");
ok(Number.isInteger(CAT_LIMIT) && CAT_LIMIT >= 17, "上限 ≥ 17 = 真机上随包条目最宽的实测值(minimax-h3-video 出厂 14,用户再绑变量后 17),随包条目不被截断；更宽的手写条目按上限截断并补 …(下面 §5b 断言这一行为)");
const cat = workflowsCatalogSection(wfStore, {});
const rows = cat.split("\n").filter((l) => l.startsWith("- "));
eq(rows.length, 3, "fixture 的 image / edit / video 三个 kind 各一行(tts/outpaint 没条目 → 整行缺席)");
const imageRow = rows.find((r) => r.includes("(kind=image)"));
ok(imageRow.startsWith("- comfy_generate (kind=image): "), "目录行首锚 `- <tool> (kind=k): ` 未变(历史断言仍成立)");
ok(imageRow.includes(RULE), "image 行带一句 aspectRatio 总则");
ok(imageRow.includes('krea2-t2i" [stored] slots: prompt, seed, steps, cfg, width, height'), "krea2 条目一眼看出没有 aspect_ratio 槽(slots 名单直陈)");
ok(!/krea2-t2i"[^\n]*aspect_ratio/.test(imageRow), "krea2 条目行里不出现 aspect_ratio");
ok(imageRow.includes('qwen-mix" [stored] slots: prompt, seed, width, negative, height'), "qwen-mix 的 slots 含未绑定的模板槽(面板/模型都能看到全貌)");
const editRow = rows.find((r) => r.includes("(kind=edit)"));
ok(editRow.includes("slots: (no slots)"), "没有任何槽的条目直陈 (no slots)");
const videoRow = rows.find((r) => r.includes("(kind=video)"));
const wideSlots = deriveSlots(GRAPH_WIDE, BIND_WIDE);
eq(wideSlots.length, BIND_WIDE.length, `fixture 的宽条目就是 ${wideSlots.length} 个槽:故意超过上限 ${CAT_LIMIT},溢出分支才有东西盯(随包条目都在窗口内)`);
ok(wideSlots.length > CAT_LIMIT, `宽条目 fixture(${wideSlots.length} 槽)仍超过上限 ${CAT_LIMIT}`);
const wideLabel = slotsLabel(wideSlots, CAT_LIMIT);
ok(wideLabel.endsWith("…"), `slotsLabel 在 ${CAT_LIMIT} 处仍截断并补 …(溢出标记没被删)`);
eqJson(wideSlots.slice(0, CAT_LIMIT).map((s) => s.ph), BIND_WIDE.slice(0, CAT_LIMIT).map((b) => b.ph), `可见窗口就是前 ${CAT_LIMIT} 个槽(顺序不变,不猜名字)`);
eq(wideLabel, `${BIND_WIDE.slice(0, CAT_LIMIT).map((b) => b.ph).join(", ")}…`, `窗口外只剩 ${wideSlots.length - CAT_LIMIT} 个名字:slotsLabel 就是在上限处切一刀再补 …`);
ok(videoRow.includes(`slots: ${wideLabel}`), `宽条目在目录行里就是 ${CAT_LIMIT} 名 + …(目录段用的就是这同一个上限)`);
ok(videoRow.includes("duration") && videoRow.includes("video_name"), "上限抬到 20 后媒体类槽(duration/video_name)进了目录");
eq((cat.match(new RegExp(RULE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) ?? []).length, 3, "总则只按 kind 出现一次(不是每条目一句:目录段的 prompt 成本按次计费)");

/* ---------- 5b. 仓库随包分发的真实 store/(只读):全量槽位可见 + prompt 预算 ----------
   fixture 证明机制,这一段证明「用户机器上真能看到」:随包分发的 minimax-h3-video 就有
   14 个槽(真机上重新绑过变量后到了 17),旧上限 8 会把 duration/video_name/video_name2/
   audio_name/audio_name2/upscale 这些媒体类槽截掉,模型据此就以为这条视频工作流不吃这些
   参数(正是需求 12 的投诉点)。 */
/* 0.9.5 t21：这一段要的是「随包分发那份 store」，原来拼的是【工作区活 store/】——用户在面板重命名条目后
   minimax-h3-video 就不在里面了，realMeta 为 null，下一行 .bindings 直接崩（t10 全量回归那条红的确切形状：
   `TypeError: Cannot read properties of null (reading 'bindings')`）。改读冻结出厂夹具里那一份，语义不变。 */
const realStore = createWorkflowStore(FIXTURE_STORE_DIR, { log: quietLog });
const realMeta = realStore.get("minimax-h3-video");
ok(realMeta !== null && realMeta !== undefined, "出厂夹具 store/index.json 里有 minimax-h3-video(随包分发的 5 个条目之一)");
const realSlots = deriveSlots(realStore.graphOf("minimax-h3-video"), realMeta.bindings);
/* t18 drift 收口：这一句原本把条目的槽数硬钉成 14。store/ 是真机上可写的运行副本，
   用户 2026-11-19 在面板里给 minimax-h3-video 多绑了 stage1_steps 之类（顺带还拖拽改过
   order），条目就从 14 涨到 17 —— 于是「没人改代码」也会让这条断言变红。断言的是能力，
   不是某一天的数据：槽数只要求不少于随包基线 14（旧上限 8 会把媒体类槽吞掉，那才是需求 12
   的投诉点），超出上限时的截断行为在下面正面断言。上限该不该再抬高是产品决定（index.js 的
   CATALOG_SLOTS_LIMIT），不在本轮范围。 */
ok(realSlots.length >= 14, `minimax-h3-video 实测 ${realSlots.length} 个槽(≥ 随包基线 14,> 旧上限 8)`);
const realCat = workflowsCatalogSection(realStore, {});
const realRows = realCat.split("\n").filter((l) => l.startsWith("- "));
/* 0.5.0 t3：按上面 t18 那条的同一口径收 —— store/ 是真机上可写的运行副本，用户在面板上传
	index2.5-TTS.json（0.5.0 TTS 表单流水线要的就是这条）之后 kind 行就成了 4 行
	（image / edit / video / tts），"没人改代码"也会让硬钉 3 行的断言变红。这里断言的是能力：
	三个随包 kind 各有一行；行数只要求不少于这三行，用户上传什么条目不归它管。 */
for (const kind of ["image", "edit", "video"]) {
	ok(realRows.some((r) => r.includes(`(kind=${kind})`)), `真实 store 渲染出 (kind=${kind}) 行`);
}
ok(realRows.length >= 3, `真实 store 至少三个 kind 行（实测 ${realRows.length} 行；0.5.0 起用户上传的 tts 条目也算一行）`);
const realVideoRow = realRows.find((r) => r.includes("(kind=video)"));
/* t12（T5 预算自适应）:这一段以前把「窗口 = CATALOG_SLOTS_LIMIT」当常量断言，而目录段的窗口现在是
   运行时按 CATALOG_CHARS_BUDGET 选的（catalogBudgetOf(realStore).limit）。上限本身仍是能力（§5 的
   fixture 段仍按 CAT_LIMIT 钉机制），真机段则跟着实际档位走：档位没降时 REAL_LIMIT == CAT_LIMIT，
   断言逐字退化成 0.5.0 那一份；降了则必须按新窗口重算，同时 comfy_inspect 仍给全量槽名。 */
const realBudget = catalogBudgetOf(realStore);
const REAL_LIMIT = realBudget.limit;
ok([CAT_LIMIT, 12, 8, 4, 0].includes(REAL_LIMIT), `真实 store 选中的窗口 ${REAL_LIMIT} 属于档位阶梯 [${[CAT_LIMIT, 12, 8, 4, 0].join(", ")}]`);
ok(realVideoRow.includes('"minimax-h3-video"'), "video 行里就是 minimax-h3-video 这条");
ok(realVideoRow.includes(`slots: ${slotsLabel(realSlots, REAL_LIMIT)}`), `目录行里的名单逐字等于 slotsLabel(实测 ${realSlots.length} 槽, 实际窗口 ${REAL_LIMIT}) 渲染出的那份(是否带 … 由下一段正面断言)`);
for (const ph of ["duration", "video_name", "video_name2", "audio_name", "audio_name2"]) {
	const at = realSlots.findIndex((slot) => slot.ph === ph);
	ok(at >= 0, `${ph} 在该条目的全量槽名单里(deriveSlots 口径,与目录窗口无关)`);
	if (at < REAL_LIMIT) {
		ok(realVideoRow.includes(ph), `${ph} 落在可见窗口内(索引 ${at},窗口 ${REAL_LIMIT})⇒ 目录行直接能看到它(旧上限 8 下这一项是隐形的)`);
	} else {
		const inspRow = inspectWorkflows(realStore, {}, { kind: "video" }).entries.find((row) => row.name === "minimax-h3-video");
		ok(inspRow?.slotNames?.includes(ph) === true, `${ph} 被预算档位挤出目录窗口(索引 ${at} ≥ ${REAL_LIMIT})⇒ comfy_inspect 的 slotNames 必须仍给得出它(信息只是从 system prompt 挪进只读工具,没有丢)`);
	}
}
// 溢出标记不许被硬钉成「有」或「没有」：它取决于条目宽度与窗口的相对关系，两种情形都得断言对。
if (realSlots.length <= REAL_LIMIT) {
	ok(!realVideoRow.includes("…"), "条目没超过实际窗口时 video 行不带溢出标记");
} else {
	ok(realVideoRow.includes("…"), `条目 ${realSlots.length} 个槽 > 窗口 ${REAL_LIMIT} ⇒ 必须显式补 …，不许静默吞掉尾部槽位`);
	const windowNames = realSlots.slice(0, REAL_LIMIT).map((slot) => slot.ph);
	let cursor = -1;
	let ordered = true;
	for (const ph of windowNames) {
		const found = realVideoRow.indexOf(ph, cursor + 1);
		if (found < 0) {
			ordered = false;
			break;
		}
		cursor = found;
	}
	ok(ordered, `溢出时可见窗口就是前 ${REAL_LIMIT} 个名字、顺序不变(不猜名字、不重排)`);
}
/* t22（测试基线修正，不是实现缺陷）:0.8.6 R6 起，目录行对「已标记多图输入」的条目打印的是
   deriveSlots 之后再由 appendImageSlotNames 补上 image_name5..8 的最终槽位表（index.js:1072 的
   catalogFacts 口径，docs/0.8.6-multi-image-input.md §4）。这一段原先只看 deriveSlots 的原始槽数，
   t16 落地后 edit 的最宽条目从 12 涨到 16、超过实际窗口 12，目录行出现 …，于是 635/636 单条红。
   修正方式:按与渲染同源的口径算最终槽位表 —— 未标记条目（multiImageInput 不为 true）原样走
   deriveSlots，期望值与修正前逐字不变；只有标记条目的上限按补名后的长度算。断言强度不降。 */
const perKindMax = new Map();
for (const entry of realStore.list()) {
	const graph = realStore.graphOf(entry.name);
	const multiImage = multiImageEntryFields(graph, entry.kind);
	const slots = deriveSlots(graph, entry.bindings);
	const finalSlots = multiImage.multiImageInput === true ? appendImageSlotNames(slots, multiImage.imageSlotMax) : slots;
	perKindMax.set(entry.kind, Math.max(perKindMax.get(entry.kind) || 0, finalSlots.length));
}
if (REAL_LIMIT === 0) {
	// 档位 0 = 整段不列 slots：条目身份必须全在，槽位信息由 comfy_inspect（只读、不进 system prompt）承担。
	ok(realRows.every((row) => !row.includes(" slots:")), "降到 0 档 ⇒ 目录行整段不再列 slots(是整段省略,不是截断)");
	for (const entry of realStore.list()) {
		ok(realCat.includes(`"${entry.name}"`), `0 档下条目 ${entry.name} 的名字仍在目录里(预算压缩只吃 slots,条目不丢)`);
	}
} else {
	for (const row of realRows) {
		const kind = (row.match(/\(kind=([a-z]+)\)/) || [])[1] || "?";
		const truncated = / slots:[^\n]*…/.test(row);
		eq(truncated, (perKindMax.get(kind) || 0) > REAL_LIMIT, `${kind} 行的 … 当且仅当该 kind 最宽条目(${perKindMax.get(kind) || 0} 槽)超过实际窗口 ${REAL_LIMIT} 时出现`);
	}
}

/* ---------- 5c. T5(0.6.0 需求③ / t1 登记的唯一红):prompt 预算是代码强制的不变量 ----------
   0.5.0 把预算钉成测试里的一个数字(2000)，index.js 却永远按最宽档渲染 ⇒ store/ 一长就红，而收口方式
   只能是抬数字（历史上已经抬过：字符 1415→2000，槽窗口 8→16→20）。t12 把不变量搬进代码：整块超过
   CATALOG_CHARS_BUDGET 就按 20→12→8→4→不列 slots 逐级降档，条目名 / tags / ★ / [stored] / [skill] /
   [mp=… count=…] 一律不参与压缩（0.9.8 需求① 之后「基于主图尺寸」那段标记本身已经不存在了）。这一段断言机制本身：常量与档位从源码切片取、
   判定与渲染同源、真实 store 落在预算内；§5d 再用合成宽 store 正面证明「降档确实发生、且只压 slots」。
   这里不再出现任何硬钉字符数（t1 登记的就是它：2098→2107，随用户往 store 加条目而漂移）。 */
const BUDGET = Number(sliceInner(IDX_SRC, "export const CATALOG_CHARS_BUDGET = ", ";", "目录段字符预算常量"));
ok(Number.isInteger(BUDGET) && BUDGET >= 2000 && BUDGET <= 4000, `源码里有预算常量(${BUDGET})；区间下限继承 0.5.0 的 2000，上限防止有人把它抬成「没有上限」`);
const TIERS_SRC = sliceInner(IDX_SRC, "const CATALOG_SLOT_TIERS = [", "];", "目录段压缩档位阶梯");
eqJson([CAT_LIMIT, ...TIERS_SRC.split(",").map((t) => Number(t.trim())).filter((n) => Number.isFinite(n))], [CAT_LIMIT, 12, 8, 4, 0], "档位阶梯就是 20→12→8→4→0（只压 slots 名单；0 = 整段不列 slots）");
eq(realBudget.chars, [...realCat].length, "catalogBudgetOf(realStore).chars 就是 workflowsCatalogSection(realStore) 那一块的长度（判定与渲染同源，不是各算一遍）");
eq(realBudget.entries, realStore.list().length, `预算判定里的 entries(${realBudget.entries})就是 store 的条目数（压缩不会让条目消失）`);
ok(realBudget.chars <= BUDGET, `真实目录段 ${realBudget.chars} 字符 ≤ 预算 ${BUDGET} —— t1 登记的 2098/2107 由机制吸收（实际窗口 ${REAL_LIMIT}），不是把 2000 换成另一个硬数字`);
ok(IDX_SRC.includes("CATALOG_BLOCK_CACHE"), "存在块级缓存：键含每条 name|updatedAt|tags|order|skill|settings + 预算/档位版本号，任一项变化即失效（0.5.0 只按 name|updatedAt 会让 tags/order 变化看不见）");
console.log(`catalogue measured: ${realBudget.chars} chars / ${realCat.split("\n").length} lines / ${realBudget.entries} entries / limit ${REAL_LIMIT} / budget ${BUDGET} (tiers ${[CAT_LIMIT, 12, 8, 4, 0].join("→")})`);

/* ---------- 5d. 合成宽 store（mkdtemp）：逐级降档确实发生，而且只压 slots ----------
   真实 store 只有 7 条目，预算没顶到 ⇒ 「降档会不会白写」必须有合成 store 盯着。同一份 store 从 1 条目
   长到 20 条目（每条 24 槽，比最宽档位还宽），每加一条就重新判定一次：窗口只降不升、块永远 ≤ 预算、
   entries 永远等于条目数。*/
const budgetDir = mkdtempSync(join(tmpdir(), "dsh-catalog-budget-"));
try {
	const budgetStore = createWorkflowStore(join(budgetDir, "store"), { log: quietLog });
	const WIDE_PH = 24;
	const wideGraph = {};
	for (let n = 1; n <= WIDE_PH; n += 1) wideGraph[String(n)] = { class_type: "TestNode", inputs: { [`in${n}`]: `v${n}` } };
	const wideBindings = Array.from({ length: WIDE_PH }, (_, n) => ({ node: String(n + 1), input: `in${n + 1}`, ph: `ph${n + 1}` }));
	const ladder = [];
	for (let count = 1; count <= 20; count += 1) {
		budgetStore.save({ name: `wide-entry-${count}`, kind: "image", graph: wideGraph, bindings: wideBindings, defaults: {}, tags: [`t${count}`], order: count });
		const probe = catalogBudgetOf(budgetStore);
		ladder.push({ count, limit: probe.limit, chars: probe.chars });
		ok(probe.chars <= BUDGET, `${count} 条目 × ${WIDE_PH} 槽：整块 ${probe.chars} ≤ 预算 ${BUDGET}（预算是硬不变量，不是事后追认）`);
		eq(probe.entries, count, `${count} 条目时 entries=${probe.entries}（条目一个没少）`);
		ok([CAT_LIMIT, 12, 8, 4, 0].includes(probe.limit), `${count} 条目时窗口 ${probe.limit} 落在档位阶梯里`);
		if (count === 1) eq(probe.limit, CAT_LIMIT, "预算内不降级：单条目（块远小于预算）仍是 20 档，0.5.0 行为逐字不变");
		if (count === 20) ok(probe.limit < CAT_LIMIT, `20 条目 × ${WIDE_PH} 槽把块顶到预算外 ⇒ 实际降档到窗口 ${probe.limit}（<${CAT_LIMIT}）：这正是 t1 那条红等不到的那道机制`);
	}
	for (let i = 1; i < ladder.length; i += 1) {
		ok(ladder[i].limit <= ladder[i - 1].limit, `条目变多时窗口只降不升（${ladder[i - 1].count}→${ladder[i].count} 条目：${ladder[i - 1].limit}→${ladder[i].limit}）`);
	}
	ok(ladder.some((row, i) => i > 0 && row.limit < ladder[i - 1].limit), `整条阶梯上至少发生过一次真实降档（降到的窗口序列 ${ladder.map((row) => row.limit).join(" ")}）`);
	const wideCat = workflowsCatalogSection(budgetStore, {});
	const finalLimit = catalogBudgetOf(budgetStore).limit;
	for (let count = 1; count <= 20; count += 1) {
		ok(wideCat.includes(`"wide-entry-${count}"`), `降档没删条目：wide-entry-${count} 还在目录里`);
		ok(wideCat.includes(`(tags: t${count})`), `降档没删 tags：t${count} 还在`);
	}
	eq((wideCat.match(/ \[stored\]/g) ?? []).length, 20, "20 个条目都带 [stored]：压缩只吃 slots，身份段一条不丢");
	ok(wideCat.includes("★1. "), "★ 语义未被压缩（该 kind 第一条仍是自动默认）");
	const firstSlots = deriveSlots(budgetStore.graphOf("wide-entry-1"), budgetStore.get("wide-entry-1").bindings);
	eq(firstSlots.length, WIDE_PH, "合成条目确实比最宽档位还宽（24 槽 > 20）⇒ 降档不是因为 fixture 本来就窄");
	if (finalLimit > 0) {
		ok(wideCat.includes(`slots: ${slotsLabel(firstSlots, finalLimit)}`), `降档后的窗口就是 slotsLabel(24 槽, ${finalLimit}) 那份（与 §2 同一个函数，没有第二套切法）`);
		// 同 kind 的条目是用 " · " 串在一行的，所以按「条目名 → 该条目名单末尾的 …」逐个匹配，
		// 分隔符 · 做边界，footer 里那句 (tags: …) 不会被误计。
		eq((wideCat.match(/"wide-entry-\d+"[^·\n]*…/g) ?? []).length, 20, `每个超宽条目自己那段名单末尾都带溢出标记 …（20 条全带，不静默吞尾部槽位）`);
		ok(!wideCat.includes("ph24"), `窗口外的槽名 ph24 不在目录里（压缩确实落在 slots 名单上，而不是落在条目身份上）`);
	} else {
		ok(!wideCat.includes(" slots:"), "20 条目 × 24 槽降到 0 档 ⇒ 整段不列 slots（条目与标记仍在，槽位由 comfy_inspect 给全量）");
	}
	eq(wideCat.split("\n").length, 3, "无论降到哪一档，行数结构不变（header + 每 kind 一行 + footer）：压缩改内容不改骨架");
} finally {
	rmSync(budgetDir, { recursive: true, force: true });
}

/* ASPECT_RATIO_PARAM 的新描述:先读目录条目的 slots */
const PARAM_SRC = sliceInner(IDX_SRC, "const ASPECT_RATIO_PARAM = {", "\n};", "aspectRatio 参数描述");
ok(PARAM_SRC.includes("slots"), "描述改为先看目录条目的 slots");
ok(PARAM_SRC.includes('"slots:"'), "新描述点名目录条目的 slots: 名单(它是模型的第一判据)");
ok(PARAM_SRC.includes("aspect_ratio"), "新描述点名 aspect_ratio 槽");
ok(/compute width\/height from the ratio and the configured megapixels/.test(PARAM_SRC.replace(/\s+/g, " ")), "新描述给出替代方案(按 megapixels 自算 width/height),与报错句同一说法");
ok(PARAM_SRC.includes("refused"), "新描述预告会被拒绝(不是静默丢弃)");
ok(PARAM_SRC.includes("type: \"string\""), "参数类型未被改动");
ok(PARAM_SRC.includes("ASPECT_RATIOS.join"), "描述仍插值枚举清单(有 aspect_ratio 槽时仍给得出可选 token)");
ok(IDX_SRC.includes("aspectRatio must be one of"), "枚举校验仍在 aspectRatioOf 里(未被本次改动替换)");

/* ---------- 7. comfy_inspect(lib/inspect.js + index.js 注册)——返回结构 / 顺序 / 只读 ---------- */
// 这个工具存在的理由:目录段每条只印 CATALOG_SLOTS_LIMIT 个槽名且不印 defaults,模型不确定时
// 只能猜(真机日志里连错三次那次就是这样)。所以这里钉三件事:字段齐全、顺序就是选型顺序、
// 与面板/目录段共用同一份 storeRow/slotsLabel —— 三处口径不可能各自漂移。
const INSPECT_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "inspect.js"), "utf8");
eq(INSPECT_SLOTS_LIMIT, CAT_LIMIT, "comfy_inspect 的 slots 标签窗口与目录段同一个上限(两处读数一致)");
const inspAll = inspectWorkflows(realStore, {}, {});
eq(inspAll.kind, "all", "不传 kind → kind 字段是 \"all\"(不是空串,消费方不用猜)");
eq(inspAll.workflow, "", "不传 workflow → workflow 字段是空串");
eq(inspAll.count, inspAll.entries.length, "count 就是 entries 的长度");
eq(inspAll.count, realStore.list().length, "两个参数都不传时返回 store 里的全部条目");
eq(inspAll.entries.every((row) => typeof row.name === "string" && typeof row.kind === "string" && FAMILIES.includes(row.family)), true, "每条都带 name/kind/合法 family");
eq(inspAll.entries.every((row) => typeof row.slots === "string" && Array.isArray(row.slotNames) && row.defaults !== null && typeof row.defaults === "object" && typeof row.order === "number" && Array.isArray(row.tags) && typeof row.twoPass === "boolean"), true, "每条都带 slots/slotNames/defaults/order/tags/twoPass(契约字段一个不少)");
eqJson(Object.keys(inspAll).sort(), ["autoDefaults", "count", "entries", "kind", "workflow"], "顶层字段就是这五个(不夹带执行结果或路径)");
eq(inspAll.entries.every((row) => row.slots === slotsLabel(row.slotNames.map((ph) => ({ ph })), INSPECT_SLOTS_LIMIT)), true, "slots 就是 slotNames 在前 INSPECT_SLOTS_LIMIT 名处的截断(标签与全量名单同源,不是两套算法)") ;

const inspImage = inspectWorkflows(realStore, {}, { kind: "image" });
const imageOrder = candidatesFor(realStore, "image")
	.sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
	.map((candidate) => candidate.name);
eq(inspImage.kind, "image", "传了 kind 就回填该 kind");
eq(inspImage.count, imageOrder.length, `kind=image 查询覆盖该 kind 的全部 ${imageOrder.length} 条`);
eq(inspImage.entries.every((row) => row.kind === "image"), true, "kind 过滤真的过滤(不混进别的 kind)");
eqJson(inspImage.entries.map((row) => row.name), imageOrder, "条目顺序 = 选型顺序(★ 在首),与目录段/candidatesFor 同一份数据同一套排序");
eq(inspImage.autoDefaults.image, imageOrder[0], "autoDefaults.image 就是 ★ 条目 = 省略 workflow 时命中的那条");
eq(inspImage.autoDefaults.video, undefined, "只查一个 kind 时 autoDefaults 只含该 kind");

const inspVideo = inspectWorkflows(realStore, {}, { kind: "video" }).entries[0];
const videoSlotsReal = deriveSlots(realStore.graphOf("minimax-h3-video"), realMeta.bindings);
eq(inspVideo.slotNames.length, videoSlotsReal.length, `随包 video 条目实测 ${videoSlotsReal.length} 个槽,slotNames 一个不少`);
eq(inspVideo.slots, slotsLabel(videoSlotsReal, CAT_LIMIT), "slots 就是目录段渲染出的那份标签(逐字一致)");
eq(inspVideo.slots.includes("…"), videoSlotsReal.length > CAT_LIMIT, "随包条目都在窗口内 ⇒ 标签不带 …(与目录段同一个判断,不是两套规则)");
// 真机上用户再绑变量就是另一回事:fixture 里那条超过上限的宽条目用来钉溢出形态
const inspWide = inspectWorkflows(wfStore, {}, { kind: "video" }).entries.find((row) => row.slotNames.length > INSPECT_SLOTS_LIMIT);
ok(inspWide !== undefined, `fixture 里有一条超过上限 ${INSPECT_SLOTS_LIMIT} 的宽条目(${wideSlots.length} 槽),溢出分支才有东西盯`);
eq(inspWide.slotNames.length, wideSlots.length, "slotNames 不截断:目录段被 … 吃掉的尾巴槽,在这里照样查得到(工具存在的理由)");
eq(inspWide.slots.includes("…") && !inspWide.slotNames.includes("…"), true, "标签带溢出标记而 slotNames 不带 —— 两处读数分工明确");

const kreaRow = storeRow(realStore, realStore.get("krea2-t2i"), {});
const inspKrea = inspectWorkflows(realStore, {}, { workflow: "krea2-t2i" });
eq(inspKrea.count, 1, "workflow 精确名过滤命中一条");
eq(inspKrea.entries[0].name, "krea2-t2i", "命中的就是那条");
eq(inspKrea.entries[0].family, kreaRow.family, "family 逐字来自 storeRow(面板同一实现,不是第二套判定)");
eqJson(inspKrea.entries[0].defaults, kreaRow.defaults ?? {}, "defaults 逐字来自 storeRow(条目钉死的 steps/cfg 这类值终于可查)") ;
eq(inspKrea.entries[0].order, kreaRow.order, "order 也来自 storeRow(★/序号与面板一致)");
const inspMiss = inspectWorkflows(realStore, {}, { workflow: "nope-not-in-store" });
eq(inspMiss.count, 0, "不存在的条目 → 0 条而不是回一条空壳");
ok(typeof inspMiss.note === "string" && inspMiss.note.includes("nope-not-in-store") && inspMiss.note.includes("krea2-t2i"), "0 命中时 note 点名缺的名字并列出现有名字(下一步能选对,而不是再猜)");
let inspThrew = null;
try {
	inspectWorkflows(realStore, {}, { kind: "images" });
} catch (error) {
	inspThrew = error;
}
ok(inspThrew instanceof Error && /unknown kind "images"/.test(inspThrew.message), "写错的 kind 是报错而不是空列表(调用方下一步要挑工具,空列表会被读成「没配工作流」)");

// 只读自证:这个工具不碰网络、不产图、不写盘 —— 它能被随意调用是前提
ok(!/\bfetch\(|http\.request|https\.request|WebSocket|runComfyUI\(|submitAndTrack\(/.test(INSPECT_SRC), "切片自证:lib/inspect.js 里没有网络调用,也不进 runtime 的执行路径");
ok(!/writeFile|mkdir|rename\(|rmSync|unlink|saveUnique|TMP_ROOT/.test(INSPECT_SRC), "切片自证:lib/inspect.js 不写 store、不碰 tmp/、不产 artifacts");
ok(INSPECT_SRC.includes("storeRow(") && INSPECT_SRC.includes("slotsLabel(") && INSPECT_SRC.includes("candidatesFor("), "切片自证:行数据全部复用 storeRow/slotsLabel/candidatesFor(index.js 没有第二套推导)");

const inspectToolAt = IDX_SRC.indexOf('name: "comfy_inspect"');
ok(inspectToolAt > -1, "index.js 注册了 comfy_inspect 工具");
const inspectHead = IDX_SRC.slice(Math.max(0, inspectToolAt - 200), inspectToolAt);
ok(inspectHead.includes("ctx.tools.register(") && inspectHead.includes("defineTool({"), "comfy_inspect 走 ctx.tools.register(defineTool(...))");
ok(!inspectHead.includes("registerComfyTool("), "comfy_inspect 不经 registerComfyTool(只读查询不能被记成「最后一次可绘制调用」从而被重抽回放)");
const inspectToolSlice = sliceInner(IDX_SRC, 'name: "comfy_inspect"', "isConcurrencySafe", "comfy_inspect 工具块");
ok(inspectToolSlice.includes("Read-only"), "工具描述写明只读");
ok(inspectToolSlice.includes("kind:") && inspectToolSlice.includes("workflow:"), "入参就是 kind / workflow 两个(都是可选)") ;
ok(/call this instead of guessing/i.test(inspectToolSlice), "工具描述给出「不确定先查,别猜」的动作");
// tags 要真的到得了模型眼前才谈得上「按 tag 语义点名」:comfy_inspect 的条目字段 + 渲染行 + 目录行
wfStore.save({ name: "tagged-entry", kind: "image", graph: GRAPH_T, bindings: BIND_T, defaults: {}, tags: ["UI", "透明通道"], order: 999 });
const inspTagged = inspectWorkflows(wfStore, {}, { workflow: "tagged-entry" });
eqJson(inspTagged.entries[0].tags, ["UI", "透明通道"], "comfy_inspect 把用户打的 tags 原样带回(模型才能做语义比对,而不是只能猜名字)");
ok(IDX_SRC.includes("tags=${row.tags.join"), "comfy_inspect 的渲染行把 tags 打成文本(工具结果里看得见,不只是 JSON 字段)");
ok(inspectToolSlice.includes("tags"), "comfy_inspect 工具描述写明返回 tags");
ok(realCat.includes("(tags: "), "目录行本身带 tags(不查工具也能看到条目都打了什么标签)");

/* t7:选型改成「模型按 tag 语义显式点名,插件词元匹配只兜底」——三处口径必须一致且不可回退。
   这里钉的是文案(服务端兜底链的行为断言在 tests/verify-rebuilt-taskc-index.mjs §6)。 */
const PARAMS_SRC = sliceInner(IDX_SRC, 'name: "comfyui:parameters"', "});", "参数纪律段");
ok(PARAMS_SRC.includes("comfy_inspect"), "systemPrompt 参数纪律段点名 comfy_inspect(不确定槽位先查)");
const WF_PARAM_SRC = sliceInner(IDX_SRC, "const WORKFLOW_PARAM = {", "};", "workflow 参数描述");
/* 0.8.1 需求 2.3:tag 自动命中已删除 —— 三处文案不许再教模型「插件会拿你的提示词去匹配 tag」。
   点名仍然是唯一能离开 ★ 的动作，但那是模型的语义判断，不是插件的兜底链。 */
ok(WF_PARAM_SRC.includes("the ONLY way to leave the ★ default"), "WORKFLOW_PARAM:省略就是 ★，自己点名是离开 ★ 的唯一出口");
ok(WF_PARAM_SRC.includes("does NOT match your prompt text against entry names or tags"), "WORKFLOW_PARAM:明写插件不再拿提示词去匹配条目名/tag");
ok(!/tag hit/.test(WF_PARAM_SRC), "WORKFLOW_PARAM:旧的 name → tag → ★ 兜底链措辞已清除(留着就是在教一个不存在的机制)");
ok(/never invent a name/i.test(WF_PARAM_SRC), "WORKFLOW_PARAM:不许编造名字(只能抄 comfy_inspect 结果里出现过的)");
ok(/never name an entry just because it looks stronger/.test(WF_PARAM_SRC), "WORKFLOW_PARAM:不能因为「这条看起来更强」就自选");
ok(PARAMS_SRC.includes("Selection discipline"), "参数纪律段给出同一条选型纪律(inspect 是唯一入口 + 省略恒走 ★)");
ok(PARAMS_SRC.includes("ALWAYS runs that kind's ★ entry") && PARAMS_SRC.includes("with that exact name copied verbatim from an inspect result"), "参数纪律段:相符→显式点名 / 省略→走 ★");
ok(/never invent a name/.test(PARAMS_SRC), "参数纪律段:禁止自造条目名");
ok(realCat.includes("does NOT match your prompt text against these names or tags"), "目录段 footer:明写插件不做提示词→名字/tag 的匹配(2.3 的删除口径)");
ok(realCat.includes("always runs that kind's ★ entry") && realCat.includes("naming it is the ONLY way to leave the ★ default"), "目录段 footer:省略→★ / 点名是唯一出口");
ok(realCat.includes("the smallest order in this list"), "目录段 footer 保留「★ = 用户在面板排的最小 order」这条(t1 口径没被丢掉)");
ok(!realCat.includes("read the tags first"), "目录段 footer 不再教「先看 tags，语义相符就得点名」(那套命中机制按用户要求整条舍弃)");
ok(WF_PARAM_SRC.includes("comfy_inspect") && PARAMS_SRC.includes("comfy_inspect") && realCat.includes("comfy_inspect"), "「先查 comfy_inspect」三处都写着(参数描述 / 参数纪律段 / 目录段)");

/* ---------- 8. F-36:size 与 aspectRatio 同时传 —— 比例一致就折叠,不一致给含两个数的冲突报文 ---------- */
/* 真机证据(session-4697769b):第二次调用已经照 F-35 的建议补了 size "1152x864",却仍被同一句
   `use size "1152x864" instead` 拒掉 —— 拒绝一条已经包含建议内容的调用就是死循环。折叠因此必须
   发生在拒绝之前,且只在真冗余时折叠。 */
const stepAR = RUN_PREPARE_STEPS.find((step) => step.id === "aspect-ratio-slots");
ok(stepAR !== undefined, 'RUN_PREPARE_STEPS 里仍有 id="aspect-ratio-slots" 那一步');
const STEP_AR_SRC = sliceInner(RT_SRC, 'id: "aspect-ratio-slots",', "id: \"two-pass-stage2-source\"", "aspect-ratio-slots 步");
ok(STEP_AR_SRC.includes("foldRedundantAspectRatio(state.entry, state.params, state.config)"), "这一步先做 F-36 折叠(接受路径)");
ok(STEP_AR_SRC.indexOf("foldRedundantAspectRatio(") < STEP_AR_SRC.indexOf("assertAspectRatioSlot("), "顺序钉:折叠在拒绝之前(折叠若被搬去后面,死循环就回来了)");
ok(RT_SRC.indexOf("export function foldRedundantAspectRatio(") < RT_SRC.indexOf("export function assertAspectRatioSlot("), "顺序钉:折叠函数与拒绝函数是两个独立函数(合并成一个就能悄悄把接受路径删了)");
eq(ASPECT_RATIO_SIZE_TOLERANCE, 0.02, "容差是 lib/runtime.js 里的常量 0.02(2%),按 asked 那一侧算相对偏差");
eq(/config\.aspect|aspectRatioTolerance/.test(RT_SRC), false, "没有新增 settings 键(容差不允许做成用户可调的开关)");

// 折叠命中:1152x864 就是 4:3 —— 接受,删掉 aspect_ratio,给出可核对的 note
const foldParams = { aspect_ratio: "4:3 (Standard)", width: 1152, height: 864 };
const foldNote = foldRedundantAspectRatio(entryKrea, foldParams, { imageMp: 1, imageMultiple: 32 });
// F-14b(review 第二次点名的同一类毛病):读 note 之前先证明它存在。折叠没命中时要的是
// 一条具名 FAIL,而不是 foldNote.includes(...) 抛 TypeError 把整个套件打死(那样连原因都没有)。
ok(typeof foldNote === "string", "比例一致时折叠必须命中并返回 string note(后面几条都读它 —— 先证有,再读)");
eq(foldNote ?? "", 'note: aspectRatio "4:3" was ignored — the entry has no aspect_ratio slot; explicit size "1152x864" (4:3) matches it and was used.', "比例一致时折叠的 note 文案逐字(点名被丢的参数、条目无槽、以及真正落下去的尺寸与其比例)");
eq(foldParams.aspect_ratio, undefined, "折叠把 aspect_ratio 从调用参数里删掉(不是留着让下游静默丢)");
eq(foldRedundantAspectRatio(entryKrea, { width: 1152, height: 864 }, {}), null, "没传 aspectRatio 就不该折叠(也没有 note 可发)");
// note 本身不能带 Saved: 或换行(画廊契约:F-36 那条只能在散文行,不能污染 Saved: 行)
eq(typeof foldNote === "string" && foldNote.includes("Saved:"), false, "折叠 note 里不含 Saved:(不抢客户端的解析锚点)");
eq(typeof foldNote === "string" && /[\r\n]/.test(foldNote), false, "折叠 note 是单行(客户端按行切 Saved:)");
// 真机那条被误拒的调用:折叠后不再抛(F-35 的建议尺寸这次被接受)
let afterFold = null;
try {
	const p = { aspect_ratio: "4:3 (Standard)", width: 1152, height: 864 };
	foldRedundantAspectRatio(entryKrea, p, { imageMp: 1.5, imageMultiple: 32 });
	assertAspectRatioSlot(entryKrea, p, { imageMp: 1.5, imageMultiple: 32 });
} catch (error) {
	afterFold = error;
}
eq(afterFold, null, "真机第二次调用的形态(size 4:3 + aspectRatio 4:3)现在一路通过,不再要人重抽");
// 容差边界:21:9(2.333) vs 2.35:1 的 size 是 0.7% 偏差 → 折叠;4:3 vs 3:2 是 12.5% → 冲突
eq(typeof foldRedundantAspectRatio(entryKrea, { aspect_ratio: "2.35:1 (Ultrawide)", width: 1344, height: 576 }, { imageMp: 1, imageMultiple: 32 }), "string", "对齐/取整带来的 0.7% 偏差在容差内(21:9 与 2.35:1 实质等价,不该拒绝)");
let foldConflict = null;
try {
	foldRedundantAspectRatio(entryKrea, { aspect_ratio: "4:3 (Standard)", width: 1152, height: 768 }, { imageMp: 1, imageMultiple: 32 });
} catch (error) {
	foldConflict = error;
}
ok(foldConflict instanceof Error, "4:3 配 3:2 的 size(12.5% 偏差)必须拒绝 —— 折叠不是放过乱传");
/* 契约给的冲突样例:16:9 配 1024x1024。报文建议的那个数字不是字面量 —— 它来自
 * sizeForRatio → sizeDefaultsOf → settings.resolve*(config.*)(lib/runtime.js:1302-1312),而
 * stored(settings.json)压过调用方传的 config(lib/settings.js:491-503):面板把 imageMp 从 1.5
 * 改成 0.9,报文里的尺寸就跟着变(1632x928 → 1248x704)。所以期望值用与产品同一套 resolver +
 * 同一个 defaultWH 现算,断言验的仍是同一件事:文案给出的 size 必须正是「按 asked 比例、按当前
 * 档位」的换算结果(用户抄了就能用)。纯数学锚点(1.5MP/32 → 1632x928)在 §9 之后单独钉。 */
const CONFLICT_CFG = { imageMp: 1.5, imageMultiple: 32 }; // 调用方兜底值;真实档位仍由 store 决定
const conflictWH = defaultWH(
	SETTINGS.resolveImageMp(CONFLICT_CFG.imageMp) * 1e6,
	16 / 9,
	SETTINGS.resolveImageMultiple(CONFLICT_CFG.imageMultiple),
	ASPECT_RATIO_SIZE_TOLERANCE,
);
let conflict = null;
const conflictParams = { aspect_ratio: "16:9 (Widescreen)", width: 1024, height: 1024 };
try {
	foldRedundantAspectRatio(entryKrea, conflictParams, CONFLICT_CFG);
} catch (error) {
	conflict = error;
}
ok(conflict instanceof Error, "size 与 aspectRatio 真冲突时仍然拒绝(不能默默挑一个)");
ok(/conflicts with size/.test(conflict?.message ?? ""), "冲突文案点名「conflicts with size」(不是原来那句泛泛的 cannot be applied)");
ok(/conflicts with size "1024x1024" \(1:1\)/.test(conflict?.message ?? ""), "冲突文案把 size 和它自己的比例(1:1)都写出来(两个数都在,模型不用猜插件读成了什么)");
ok(new RegExp(`pass "size" alone with "${conflictWH.width}x${conflictWH.height}" for 16:9`).test(conflict?.message ?? ""), `冲突文案给出的 size 正是 defaultWH(store 解析出的 imageMp, 16:9, store 解析出的对齐步长, 折叠容差)现算的 ${conflictWH.width}x${conflictWH.height}(要传什么照抄就行;档位来自 settings,resolver 与产品同一个)`);
ok(`${conflictWH.width}x${conflictWH.height}` !== `${conflictParams.width}x${conflictParams.height}`, "现算的建议尺寸不等于刚被拒绝的尺寸(否则用户原地打转 —— 这条不依赖档位)");
ok(/or drop aspectRatio to keep 1024x1024/.test(conflict?.message ?? ""), "冲突文案给出另一条出路:砍掉 aspectRatio 保留原尺寸(两条都写得出来才叫可执行)");
eq(conflictParams.aspect_ratio, "16:9 (Widescreen)", "冲突路径不删参数(拒绝就是拒绝,参数状态留给调用方自己看)");
eq(/use size/.test(conflict?.message ?? ""), false, "冲突文案不再用「use size … instead」那套话(它会把已经传了的 size 再说一遍,正是真机的死循环)");
// 只有 aspectRatio:维持 F-35 行为(带 size 建议的拒绝)
eq(foldRedundantAspectRatio(entryKrea, { aspect_ratio: "16:9 (Widescreen)" }, { imageMp: 1.5, imageMultiple: 32 }), null, "只传 aspectRatio(没 size)不折叠 → 仍走 F-35 那条带算术建议的拒绝");
// 条目本身有 aspect_ratio 槽:两个参数各有用处,谁都不许丢
eq(foldRedundantAspectRatio({ ...entryKrea, bindings: [...BIND_KREA2, { node: "10", input: "ratio", ph: "aspect_ratio" }] }, { aspect_ratio: "16:9 (Widescreen)", width: 1024, height: 1024 }, {}), null, "条目真有 aspect_ratio 槽时不折叠(size 与比例都下得去,没有冗余可判)");
// size 无处落地的条目:交给现有那句「别传 size」
eq(foldRedundantAspectRatio(entryNoWH, { aspect_ratio: "4:3 (Standard)", width: 1024, height: 1024 }, {}), null, "条目不绑 width+height 时不折叠(现有拒绝文案已经在教用户别传 size,不能改成叫 he 传)");
// 非尺寸 kind:没有像素语义可对齐
eq(foldRedundantAspectRatio({ ...entryKrea, kind: "outpaint" }, { aspect_ratio: "4:3 (Standard)", width: 1152, height: 864 }, {}), null, "outpaint/tts 不参与折叠(没有 width/height 语义可比)");
eq(foldRedundantAspectRatio(entryKrea, { aspect_ratio: "(not a ratio)", width: 1152, height: 864 }, {}), null, "读不出比例的 token 不折叠(维持原报错,别拿猜出来的比例去折叠)");
// 比例写反必须拒绝:1152x864 配 3:4(0.75) 是 78% 偏差
let flip = null;
try {
	foldRedundantAspectRatio(entryKrea, { aspect_ratio: "3:4 (Portrait Standard)", width: 1152, height: 864 }, { imageMp: 1, imageMultiple: 32 });
} catch (error) {
	flip = error;
}
ok(flip instanceof Error && /conflicts with size "1152x864" \(4:3\)/.test(flip.message), "把比例写反(横屏尺寸配 3:4)同样拒绝,并把它读到的 4:3 摊开说明");

// 走真步骤:baseParams 里那份合并值也必须删掉(merge-params 在前),否则注入/留档还带着它
const stepState = {
	entry: entryKrea,
	kind: "image",
	config: { imageMp: 1, imageMultiple: 32 },
	params: { aspect_ratio: "4:3 (Standard)", width: 1152, height: 864 },
	baseParams: { prompt: "x", aspect_ratio: "4:3 (Standard)", width: 1152, height: 864 },
};
let stepErr = null;
try {
	await stepAR.run(stepState);
} catch (error) {
	stepErr = error;
}
eq(stepErr, null, "真步骤跑折叠场景不抛(整条 pre-flight 在合并参数之后仍能接受这次调用)");
eq(stepState.aspectRatioNote, foldNote, "步骤把 note 挂到 state.aspectRatioNote(结果对象才带得出去)");
eq(stepState.params.aspect_ratio, undefined, "步骤后 state.params 里的 aspect_ratio 已删");
eq(stepState.baseParams.aspect_ratio, undefined, "步骤后合并出来的 baseParams 里那份也删了(否则注入与 seed 留档仍会带着一个没生效的参数)");
eq(stepState.baseParams.width, 1152, "折叠只删冗余参数,不动 size 本身(1152x864 照常落地)");
const stepConflictState = { entry: entryKrea, kind: "image", config: { imageMp: 1.5, imageMultiple: 32 }, params: { aspect_ratio: "16:9 (Widescreen)", width: 1024, height: 1024 }, baseParams: {} };
let stepConflict = null;
try {
	await stepAR.run(stepConflictState);
} catch (error) {
	stepConflict = error;
}
ok(stepConflict instanceof Error && /conflicts with size/.test(stepConflict.message), "真步骤跑冲突场景仍然拒绝(接受路径没把拒绝路径吃掉)");
eq(stepConflictState.aspectRatioNote, undefined, "拒绝场景不留 note");
// 结果字段只在真折叠时出现(旧结果字节不变,别的消费者对 result.shape 的既有断言不受影响)
ok(sliceInner(RT_SRC, "async function runComfyUIInner(", "\n}\n").includes("result.aspectRatioNote = state.aspectRatioNote;"), "结果对象带出 aspectRatioNote(否则 note 到不了回执)");
ok(/if \(typeof state\.aspectRatioNote === "string" && state\.aspectRatioNote !== ""\)/.test(RT_SRC), "折叠 note 字段是条件加的(没折叠的结果一字节没变)");

// 回执散文行:note 在 Saved: 之后那一行,Saved: 行自身保持原形(客户端 parseSavedPaths 的锚点是行尾)
const foldedSummary = drawSummary({
	workflow: "krea2-t2i",
	kind: "image",
	draws: 1,
	attempts: 1,
	failures: [],
	files: ["C:\\a\\one.png", "C:\\a\\two.png"],
	aspectRatioNote: foldNote,
});
const foldedLines = foldedSummary.split("\n");
const savedLine = foldedLines.find((line) => line.includes("finished. Saved:"));
ok(savedLine !== undefined, "折叠场景的回执仍有 `finished. Saved:` 行");
ok(savedLine.endsWith("two.png"), "Saved: 行以最后一个路径结尾(note 没有粘在该行行尾 —— 客户端会按行尾切)");
ok(savedLine.includes("was ignored") === false, "note 不在 Saved: 行上");
ok(foldedLines.some((line) => line.includes("was ignored")), "折叠 note 出现在回执文本里(参数被丢不能静默)");
const plainSummary = drawSummary({ workflow: "krea2-t2i", kind: "image", draws: 1, attempts: 1, failures: [], files: ["C:\\a\\one.png"] });
eq(plainSummary.includes("was ignored"), false, "没折叠就不出现 note(否则用户以为丢过参数)");
eq(plainSummary.includes("aspectRatioNote"), false, "没折叠时回执不提 aspectRatioNote");
ok(IDX_SRC.includes("typeof value.aspectRatioNote === \"string\""), "drawSummary 读 result.aspectRatioNote(带注释,不是临时插的)");
ok(IDX_SRC.includes("[pickNote, aspectNote, drawn, failed,"), "两条 plugin note 排在散文段最前(选型先于参数折叠)、交付纪律与 zh note 仍在最后(段序钉)");
const ASPECT_PARAM_SRC = sliceInner(IDX_SRC, "const ASPECT_RATIO_PARAM = {", "};", "aspectRatio 参数描述");
ok(ASPECT_PARAM_SRC.includes("accepted when the two agree") && ASPECT_PARAM_SRC.includes("never pass two conflicting values"), "参数描述写明:两个都给时一致才接受(会在回执注明)、不一致直接拒绝 —— 不要同时传两个不一致的值");
ok(ASPECT_PARAM_SRC.includes("compute width/height from the ratio and the configured megapixels"), "参数描述保留 F-35 那句(只传 aspectRatio 时仍教人换算)");

/* ---------- 9. F-14a：报文建议的数字必须过得了自己的容差（真机原地打死的死路） ----------
 * t14 复审实测：defaultWH 把两条边各自 snapMultiple，低 MP 档位下误差全落在比值上
 * （1.0MP/32：16:9→1344x736 偏 2.72%、21:9→1536x640 偏 2.86%、9:16→736x1344 偏 2.65%、
 * 2:3→832x1216 偏 2.60%），全都超过折叠自己的 2%。于是冲突报文让用户抄一个我们下一秒就拒的
 * 数字：第二封报文建议的正是它刚拒绝的那个尺寸。下面这批断言就是这条死路的回归 ——
 * 三个档位 × 六个比例，把报文建议的尺寸原样填回 foldRedundantAspectRatio，必须拿到 note。
 */
const PIXELS_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "pixels.js"), "utf8");
const RATIOS_F14A = [["16:9", 16 / 9], ["21:9", 21 / 9], ["9:16", 9 / 16], ["4:3", 4 / 3], ["2:3", 2 / 3], ["1:1", 1]];
/* 档位不能拿字面量当事实：settings 的优先级是 stored(settings.json) → profile config → 键默认值
 * （lib/settings.js:491-503），面板存过的 imageMp 会覆盖调用方传的 config —— 真机报文里那句
 * 「at 1.5 MP」就是这么来的，用户把 imageMp 存成 0.9 之后报文数字立刻跟着变。所以三个档位的
 * mp/multiple 一律先问 store，矩阵才和插件实际用的数字同源。下面那份 1.5 / 1 / 0.6 / 32 只是
 * 【调用方兜底值】（插件在 prepare 相位喂给 resolver 的 config 层），不是「当前 settings 的事实」。 */
const CONFIG_TIER_FALLBACK = {
	image: { mp: 1.5, multiple: 32 },
	edit: { mp: 1, multiple: 32 },
	video: { mp: 0.6, multiple: 32 },
};
const TIERS_F14A = [
	["image", SETTINGS.resolveImageMp(CONFIG_TIER_FALLBACK.image.mp), SETTINGS.resolveImageMultiple(CONFIG_TIER_FALLBACK.image.multiple)],
	["edit", SETTINGS.resolveEditMp(CONFIG_TIER_FALLBACK.edit.mp), SETTINGS.resolveEditMultiple(CONFIG_TIER_FALLBACK.edit.multiple)],
	["video", SETTINGS.resolveVideoMp(CONFIG_TIER_FALLBACK.video.mp), SETTINGS.resolveVideoMultiple(CONFIG_TIER_FALLBACK.video.multiple)],
];
const configForTierF14A = (tier, mp, multiple) =>
	tier === "image" ? { imageMp: mp, imageMultiple: multiple } : tier === "edit" ? { editMp: mp, editMultiple: multiple } : { videoMp: mp, videoMultiple: multiple };
const entryKindKrea = (kind) => ({ ...entryKrea, name: `f14a-${kind}`, kind });
/* 面板改档后这里不再红，但矩阵仍【跟随 store】：三档必须等于 resolver 现算的档位（settings.json
 * 一改就跟着改，不再把某一天的 1.5/1/0.6 钉成事实），同时档位本身要还在 settings 层认得的范围里，
 * 否则这批矩阵测的就不是插件真用的旋钮。stored 优先这条另走 view() 这条独立路径核对一次 ——
 * 它保证「面板存过的档位真的出现在矩阵里」，而不是把 resolver 的结果再念一遍。 */
eqJson(TIERS_F14A.map(([tier, mp]) => [tier, mp]), [
	["image", SETTINGS.resolveImageMp(CONFIG_TIER_FALLBACK.image.mp)],
	["edit", SETTINGS.resolveEditMp(CONFIG_TIER_FALLBACK.edit.mp)],
	["video", SETTINGS.resolveVideoMp(CONFIG_TIER_FALLBACK.video.mp)],
], "三个档位的 mp 就是 settings resolver 现算出来的档位（矩阵跟着 store 走，不把某天的面板读数当事实）");
eqJson(TIERS_F14A.map(([, , multiple]) => multiple), [
	SETTINGS.resolveImageMultiple(CONFIG_TIER_FALLBACK.image.multiple),
	SETTINGS.resolveEditMultiple(CONFIG_TIER_FALLBACK.edit.multiple),
	SETTINGS.resolveVideoMultiple(CONFIG_TIER_FALLBACK.video.multiple),
], "三个档位的对齐步长同样来自 resolver（建议尺寸的换算按它做）");
ok(TIERS_F14A.every(([, mp, multiple]) => mp >= MP_MIN && mp <= MP_MAX && Number.isInteger(multiple) && multiple >= MULT_MIN && multiple <= MULT_MAX), `三个档位的 mp 落在 [${MP_MIN}, ${MP_MAX}]、multiple 是 [${MULT_MIN}, ${MULT_MAX}] 内的整数（档位必须仍是 settings 层认得的旋钮，否则 F-14a 矩阵测的不是插件真用的数字；实得 ${JSON.stringify(TIERS_F14A)}）`);
const TIER_SIZE_KEYS = { image: ["imageMp", "imageMultiple"], edit: ["editMp", "editMultiple"], video: ["videoMp", "videoMultiple"] };
const TIER_SETTINGS_VIEW = SETTINGS.view();
for (const [tier, mp, multiple] of TIERS_F14A) {
	const [mpKey, multKey] = TIER_SIZE_KEYS[tier];
	if (TIER_SETTINGS_VIEW.stored[mpKey] !== undefined) eq(mp, TIER_SETTINGS_VIEW.stored[mpKey], `${tier}：settings.json 存过 ${mpKey} 时矩阵必须用存值（stored 压过调用方兜底 —— 面板改档后不红、但也绝不能被忽略，就是这条在保）`);
	else eq(mp, CONFIG_TIER_FALLBACK[tier].mp, `${tier}：没存 ${mpKey} 时矩阵用调用方兜底 ${CONFIG_TIER_FALLBACK[tier].mp}（兜底链没被别的东西截走）`);
	if (TIER_SETTINGS_VIEW.stored[multKey] !== undefined) eq(multiple, TIER_SETTINGS_VIEW.stored[multKey], `${tier}：settings.json 存过 ${multKey} 时矩阵必须用存值`);
	else {
		eq(multiple, CONFIG_TIER_FALLBACK[tier].multiple, `${tier}：没存 ${multKey} 时对齐步长就是兜底的 ${CONFIG_TIER_FALLBACK[tier].multiple}`);
		ok(multiple % 32 === 0, `${tier}：兜底对齐步长 ${multiple} 是 32 的整数倍（defaultWH 的邻域搜索以它为单位）`);
	}
}
for (const [tier, mp, multiple] of TIERS_F14A) {
	const config = configForTierF14A(tier, mp, multiple);
	for (const [label, ratio] of RATIOS_F14A) {
		// ① 换算本身：比值误差在容差内，面积仍贴着档位（对齐步长允许的偏移 ±35%）
		const fit = defaultWH(mp * 1e6, ratio, multiple);
		const ratioErr = Math.abs(fit.width / fit.height - ratio) / ratio;
		const areaErr = Math.abs(fit.width * fit.height - mp * 1e6) / (mp * 1e6);
		ok(ratioErr <= ASPECT_RATIO_SIZE_TOLERANCE, `${tier} ${mp}MP ${label} 的建议 ${fit.width}x${fit.height} 比值误差 ${(ratioErr * 100).toFixed(2)}%，必须 ≤ ${(ASPECT_RATIO_SIZE_TOLERANCE * 100).toFixed(1)}%（否则报文自相矛盾）`);
		ok(areaErr <= 0.35, `${tier} ${mp}MP ${label} 的 ${fit.width}x${fit.height} 面积只离档位 ${(areaErr * 100).toFixed(1)}%（对齐步长允许 ≤35%）`);
		// ② 冲突报文给的数字，原样填回去必须折叠成功
		const wrongSize = label === "1:1" ? { width: 1440, height: 1080 } : { width: 1024, height: 1024 };
		let conflict = null;
		try {
			foldRedundantAspectRatio(entryKindKrea(tier), { aspect_ratio: `${label} (Token)`, ...wrongSize }, config);
		} catch (error) {
			conflict = error;
		}
		ok(conflict instanceof Error && /conflicts with size/.test(conflict?.message ?? ""), `${tier} ${label}：给的尺寸与 asked 不符时必须拒绝（F-14b：先证有抛，再读文案）`);
		const quoted = conflict instanceof Error ? (conflict.message.match(/pass "size" alone with "(\d{1,5})x(\d{1,5})"/) ?? []) : [];
		ok(quoted.length === 3, `${tier} ${label}：拒绝文案必须带 pass "size" alone with "<W>x<H>"（实得 ${JSON.stringify(quoted[0] ?? null)}）`);
		if (quoted.length === 3) {
			let refoldNote = null;
			let refoldErr = null;
			try {
				refoldNote = foldRedundantAspectRatio(entryKindKrea(tier), { aspect_ratio: `${label} (Token)`, width: Number(quoted[1]), height: Number(quoted[2]) }, config);
			} catch (error) {
				refoldErr = error;
			}
			ok(refoldErr === null && typeof refoldNote === "string", `${tier} ${label}：把报文建议的 ${quoted[1]}x${quoted[2]} 填回去必须折叠成功，不能再抛（实得 ${refoldErr instanceof Error ? JSON.stringify(refoldErr.message) : "note ok"}）`);
			ok(`${quoted[1]}x${quoted[2]}` !== `${wrongSize.width}x${wrongSize.height}`, `${tier} ${label}：建议尺寸不等于刚被拒绝的尺寸（否则用户原地打转）`);
		}
		// ③ F-35「只传 aspectRatio」那条建议走同一个 helper → 同一个数字，且同样填得回去
		let f35 = null;
		try {
			assertAspectRatioSlot(entryKindKrea(tier), { aspect_ratio: `${label} (Token)` }, config);
		} catch (error) {
			f35 = error;
		}
		const advised = f35 instanceof Error ? (f35.message.match(/use size "(\d{1,5})x(\d{1,5})" instead/) ?? []) : [];
		ok(advised.length === 3, `${tier} ${label}：只传 aspectRatio 时仍然给 use size "<W>x<H>" instead`);
		if (advised.length === 3) {
			ok(`${advised[1]}x${advised[2]}` === `${fit.width}x${fit.height}`, `${tier} ${label}：两处建议（冲突报文 / F-35 文案）与 defaultWH 是同一个数字 —— 只 snap 一条边的 helper 复用到位`);
			let refold2Note = null;
			let refold2Err = null;
			try {
				refold2Note = foldRedundantAspectRatio(entryKindKrea(tier), { aspect_ratio: `${label} (Token)`, width: Number(advised[1]), height: Number(advised[2]) }, config);
			} catch (error) {
				refold2Err = error;
			}
			ok(refold2Err === null && typeof refold2Note === "string", `${tier} ${label}：F-35 建议的 ${advised[1]}x${advised[2]} 也过得了自己的折叠`);
		}
	}
}
// 人读锚点至少保一个：image 1.5MP/32 的 16:9 仍是 1632x928（真机文案里出现过、用户抄过）
const anchor16 = defaultWH(1.5e6, 16 / 9, 32);
eqJson([anchor16.width, anchor16.height], [1632, 928], "锚点：image 1.5MP/32 的 16:9 建议仍是 1632x928（不许悄悄漂移成另一个数）");
// SPEC-megapixel-defaults.md §4 的真实生成锚点同样不许因为这次改动漂移
const whPair = (fit) => [fit.width, fit.height];
eqJson(whPair(defaultWH(1e6, 1, 32)), [992, 992], "SPEC-megapixel-defaults §4：1.0MP/32 的 1:1 仍是 992x992（真实生成落点）");
eqJson(whPair(defaultWH(0.5e6, 1, 32)), [704, 704], "SPEC §4：0.5MP/32 → 704x704");
eqJson(whPair(defaultWH(2.5e6, 1, 32)), [1568, 1568], "SPEC §4：2.5MP/32 → 1568x1568");
eqJson(whPair(defaultWH(1e6, 4 / 3, 32)), [1152, 864], "SPEC §4：4:3/1.0MP/32 → 1152x864（comfy_edit 无 size 的落点）");
// F-14a 的旧算法（两边各自 snap）在这四个组合把误差全推给比值 —— 钉住它们不再回来
for (const [label, ratio, old] of [["16:9", 16 / 9, "1344x736"], ["21:9", 21 / 9, "1536x640"], ["9:16", 9 / 16, "736x1344"], ["2:3", 2 / 3, "832x1216"]]) {
	const now = defaultWH(1e6, ratio, 32);
	ok(`${now.width}x${now.height}` !== old, `F-14a 的旧算法产物 ${old}（1.0MP/32 ${label}）不许回来（实得 ${now.width}x${now.height}）`);
}
// 对齐步长比容差还粗时：不许甩一个自己会拒的数字，要讲清楚为什么给不出。
// 步长不写死 256：stored 压过调用方 config（见上面档位注释），用户存过 imageMultiple 时 256 根本
// 不生效。所以从候选里挑一个「store 不会压掉」的粗步长；真被存过就退用 store 认的那个 —— 这段测的
// 永远是当前生效的旋钮（矩阵跟随 store）。
const COARSE_MULTIPLE_CANDIDATES = [256, 512, 384, 640, 128, 96];
const coarseMultiple = COARSE_MULTIPLE_CANDIDATES.find((step) => SETTINGS.resolveImageMultiple(step) === step) ?? SETTINGS.resolveImageMultiple(undefined);
const coarseMp = SETTINGS.resolveImageMp(undefined); // mp 一直跟着 store 解析出的 image 档位走
const coarseConfig = { imageMultiple: coarseMultiple };
eq(SETTINGS.resolveImageMultiple(coarseMultiple), coarseMultiple, `前置条件成立：这段用的对齐步长 ${coarseMultiple} 就是 store 解析出来的那个（否则粗步长分支测的不是生效旋钮）`);
/* 比例同样不再写死 3:4：档位一变它就不是「做不到」的例子（imageMp 存成 0.9 后，3:4 + 256 步长正好
 * 落在 768x1024，偏 0%）。现在按当前 mp + 当前步长在常见比例里程序化挑一个确实超出容差的；
 * 挑不到就明确失败并把实测值摊开（那说明档位变细了，得补更粗的步长候选或更极端的比例）。 */
const COARSE_RATIO_CANDIDATES = [
	["21:9", 21 / 9, "21:9 (Ultrawide)"],
	["16:9", 16 / 9, "16:9 (Widescreen)"],
	["9:16", 9 / 16, "9:16 (Portrait Widescreen)"],
	["3:2", 3 / 2, "3:2 (Photo)"],
	["2:3", 2 / 3, "2:3 (Portrait Photo)"],
	["4:3", 4 / 3, "4:3 (Standard)"],
	["3:4", 3 / 4, "3:4 (Portrait Standard)"],
];
const COARSE_PROBES = COARSE_RATIO_CANDIDATES.map(([label, ratio, token]) => {
	const fit = defaultWH(coarseMp * 1e6, ratio, coarseMultiple, ASPECT_RATIO_SIZE_TOLERANCE);
	return { label, ratio, token, fit, err: Math.abs(fit.width / fit.height - ratio) / ratio };
});
const coarsePick = COARSE_PROBES.find((probe) => probe.err > ASPECT_RATIO_SIZE_TOLERANCE);
ok(coarsePick !== undefined, `前置条件成立：${coarseMp}MP + 对齐步长 ${coarseMultiple} 下，常见比例里至少有一个确实做不到 ${(ASPECT_RATIO_SIZE_TOLERANCE * 100).toFixed(0)}% 以内（实测 ${COARSE_PROBES.map((probe) => `${probe.label}→${probe.fit.width}x${probe.fit.height} 偏 ${(probe.err * 100).toFixed(1)}%`).join("；")}）—— 全都做得到说明档位/步长变细了，这段测不到粗步长分支，请补更粗的步长候选或更极端的比例`);
if (coarsePick) {
	// 挑中的比例还得与 fixture 尺寸(1024x1024 即 1:1)真的冲突，否则这段走的是折叠而不是拒绝
	ok(Math.abs(1 - coarsePick.ratio) / coarsePick.ratio > ASPECT_RATIO_SIZE_TOLERANCE, `前置条件成立：挑中的 ${coarsePick.label} 与 fixture 的 1024x1024(1:1) 确实冲突（否则测不到拒绝分支）`);
	let coarse = null;
	try {
		foldRedundantAspectRatio(entryKrea, { aspect_ratio: coarsePick.token, width: 1024, height: 1024 }, coarseConfig);
	} catch (error) {
		coarse = error;
	}
	ok(coarse instanceof Error && new RegExp(`no size aligned to ${coarseMultiple}`).test(coarse?.message ?? ""), `做不到时文案改成「这套对齐步长(${coarseMultiple})下没有满足 ${coarsePick.label} 的尺寸」（F-14b：先证有抛，再读文案）`);
	ok(coarse instanceof Error && !/pass "size" alone with "/.test(coarse?.message ?? ""), "做不到时绝不出现 pass \"size\" alone with \"…\"（那等于让用户抄一个我们下一秒就拒的值）");
	ok(coarse instanceof Error && /closest this alignment step allows is "\d+x\d+"/.test(coarse?.message ?? "") && /off\)/.test(coarse?.message ?? ""), `文案仍然报出这套步长允许的最接近值（本例 ${coarsePick.fit.width}x${coarsePick.fit.height}，偏 ${(coarsePick.err * 100).toFixed(1)}%）并标明它偏多少（用户能自己判断要不要）`);
	ok(coarse instanceof Error && /drop aspectRatio to keep 1024x1024/.test(coarse?.message ?? ""), "做不到时仍然保住另一条可执行出路：砍掉 aspectRatio 保留原尺寸");
	ok(coarse instanceof Error && coarse?.message.includes(coarsePick.label), `粗步长文案点名的是用户问的那个比例(${coarsePick.label})，不是硬编码的 3:4`);
	let coarseAdvice = null;
	try {
		assertAspectRatioSlot(entryKrea, { aspect_ratio: coarsePick.token }, coarseConfig);
	} catch (error) {
		coarseAdvice = error;
	}
	ok(coarseAdvice instanceof Error && new RegExp(`no size aligned to ${coarseMultiple}`).test(coarseAdvice?.message ?? "") && !/use size "/.test(coarseAdvice?.message ?? ""), "只传 aspectRatio 的 F-35 文案走同一分支：两处共用一个 helper，口径一致");
}
// 只 snap 一条边 + 两处复用同一 helper（源码钉：不许再长出第二套舍入）
ok(RT_SRC.includes("const fix = sizeForRatio(kind, config, asked, entry);"), "冲突报文的建议尺寸来自 sizeForRatio（唯一 helper，且带条目设置）");
ok(RT_SRC.includes("const fix = sizeForRatio(kind, config, ratio.w / ratio.h, entry);"), "F-35 建议同样来自 sizeForRatio（没有各写一套舍入，同样带条目设置）");
eq((RT_SRC.match(/defaultWH\(/g) ?? []).length, 2, "lib/runtime.js 里 defaultWH 只剩两处调用：sizeForRatio 与 ResolutionSelector 的 sidecar 镜像（建议路径上不再双边 snap）");
ok(/export const ASPECT_RATIO_SIZE_TOLERANCE = RATIO_FIT_TOLERANCE;/.test(RT_SRC), "折叠容差与建议拟合容差是同一个常量（re-export，不是重抄一遍数字）");
ok(/export const RATIO_FIT_TOLERANCE = 0\.02;/.test(PIXELS_SRC), "pixels.js 导出这个容差（换算与判定同源）");
ok(/export function defaultWH\(area, aspect, multiple, tolerance = RATIO_FIT_TOLERANCE\)/.test(PIXELS_SRC), "defaultWH 的签名带容差参数：它自己知道什么叫「可用」");
ok(PIXELS_SRC.includes("alignCandidates("), "defaultWH 走 floor/round/ceil 邻域搜索（21:9 必须让宽退一格到 1504 才过 2%）");
ok(!/width: snapMultiple\(Math\.sqrt\(areaSafe \* a\), multiple\),\n\t\theight: snapMultiple\(Math\.sqrt\(areaSafe \/ a\), multiple\),\n\t\};/.test(PIXELS_SRC), "「两条边各自 snap」的旧写法已不存在（F-14a 的根因形态，别被简化回去）");
ok(/ratioError/.test(PIXELS_SRC) && /areaError/.test(PIXELS_SRC), "defaultWH 自己上报比值/面积误差，报文因此能自检");
// 工具描述必须说实话：档位太粗时不给尺寸（给了也会被自己拒），而是点名要调的旋钮
const AR_DESC = (IDX_SRC.match(/const ASPECT_RATIO_PARAM = \{[\s\S]*?\n\};/) ?? [""])[0];
ok(AR_DESC.length > 200, "切到 ASPECT_RATIO_PARAM 参数块（工具描述的真源）");
ok(AR_DESC.includes("cannot express that ratio at all"), "描述交代了档位太粗的分支：不给尺寸，点名要调的旋钮");
ok(AR_DESC.includes("the size your asked ratio actually needs"), "描述交代了冲突分支会给按 askedRatio 的正确尺寸");

for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
console.log(`${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
console.log("ALL PASS");
