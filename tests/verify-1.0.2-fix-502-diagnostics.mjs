#!/usr/bin/env node
/* tests/verify-1.0.2-fix-502-diagnostics.mjs — 1.0.2 t9：卡片提交零产物 502 的失败文案与结构化载荷
 *
 * 真机反馈（用户 m00511）后续：卡片「提交修改」走 POST /comfyui/inpaint/run，跑完零产物时旧路由用
 * `failures.join("；")` 拼文案，而运行层交的是 {attempt, message}（lib/runtime.js failures.push）⇒
 * 文案出现 [object Object]，真实抽次/原因在服务端就丢了。t9 把这条改成：
 *   · error 摘要按形状展开（对象「第 N 抽：<message>」/ 字符串原样 / 其它对象安全串化），绝不 [object Object]；
 *   · 回执 additive 带 failures 原样数组（客户端 inpaintRunFailureOf 读它渲染逐抽明细），状态码仍 502；
 *   · 空数组仍是「没有任何失败记录」；前缀「局部重绘跑完一张产物都没有：」与后缀「（蒙版落到 #…，channel=…）」保留。
 * 手法同 verify-0.9.6-inpaint-server.mjs：真 createWorkflowStore(mkdtemp) + 真路由打进假 webServer，
 * runInpaint 用桩（不联网、不向 ComfyUI 提交）；样本用仓库真导出 tests/fixtures/inpaint-h3-real.json。
 * 运行: node tests/verify-1.0.2-fix-502-diagnostics.mjs → 末行 ALL PASS
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import { INPAINT_RUN_ROUTE_PATH, registerInpaintRoutes } from "../lib/routes/inpaint.js";
import { materializeInpaintMaskSource } from "../lib/inpaint.js";
import { createWorkflowStore } from "../lib/workflows.js";

const ROOT = join(import.meta.dirname, "..");
const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
const readSrc = (rel) => readFileSync(join(ROOT, rel), "utf8");
const clone = (v) => structuredClone(v);
const countOf = (src, needle) => src.split(needle).length - 1;

let assertions = 0;
let failed = 0;
const ok = (cond, what) => { assertions += 1; if (!cond) { failed += 1; console.error(`FAIL: ${what}`); } };
const eq = (a, b, what) => ok(Object.is(a, b), `${what} —— 期望 ${JSON.stringify(b)}，实得 ${JSON.stringify(a)}`);
const eqJson = (a, b, what) => ok(JSON.stringify(a) === JSON.stringify(b), `${what} —— 期望 ${JSON.stringify(b)}，实得 ${JSON.stringify(a)}`);
const has = (hay, needle, what) => ok(String(hay).includes(needle), `${what} —— 文案缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(hay))}`);
const lacks = (hay, needle, what) => ok(!String(hay).includes(needle), `${what} —— 不该出现 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(hay))}`);

const scratch = [];
const mkTemp = (prefix) => { const d = mkdtempSync(join(tmpdir(), prefix)); scratch.push(d); return d; };
const quietLog = { warn: () => {}, info: () => {}, error: () => {} };

/* ---------- 真 PNG 字节（readImageSize 读文件头） ---------- */
const crcTable = [];
for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0; }
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const pngChunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const t = Buffer.from(type, "ascii"); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, crc]); };
function makePng(w, h, paint = () => 255) {
	const rows = [];
	for (let y = 0; y < h; y += 1) { const row = Buffer.alloc(1 + w * 3); for (let x = 0; x < w; x += 1) { const v = paint(x, y); row[1 + x * 3] = v; row[2 + x * 3] = v; row[3 + x * 3] = v; } rows.push(row); }
	const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(Buffer.concat(rows))), pngChunk("IEND", Buffer.alloc(0))]);
}

/* ---------- 假 webServer / req / res（与 0.9.6 套件同语义） ---------- */
function hostLikeWebServer(sink) {
	const tables = new Map();
	return { register(route) {
		let table = tables.get(route.kind);
		if (table === undefined) { table = new Set(); tables.set(route.kind, table); }
		if (table.has(route.path)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
		table.add(route.path);
		if (Array.isArray(sink)) sink.push(route);
	} };
}
const fakeRes = () => { const res = { statusCode: null, text: "", writeHead(s) { res.statusCode = s; }, end(d) { res.text = d === undefined ? "" : String(d); } }; return res; };
const bodyReq = (method, body) => ({ method, [Symbol.asyncIterator]() { let sent = false; return { next: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: Buffer.from(JSON.stringify(body)) })) }; } });

/* ---------- 夹具：一条有蒙版落点的 inpaint 条目 + 盘上原图/蒙版 ---------- */
const H3 = readJson("tests/fixtures/inpaint-h3-real.json");
const made = materializeInpaintMaskSource(H3, { bindings: [] });
const storeDir = mkTemp("dsh-102-502-store-");
const wfStore = createWorkflowStore(storeDir, { log: quietLog });
wfStore.save({ name: "zero502", kind: "inpaint", graph: clone(made.graph), bindings: [made.stamp.binding], defaults: {}, inpaintMask: made.stamp });
const srcPng = join(storeDir, "photo.png");
writeFileSync(srcPng, makePng(8, 4, () => 10));
const maskPng = join(storeDir, "mask.png");
writeFileSync(maskPng, makePng(8, 4, (x) => (x >= 4 ? 255 : 0)));
const landingNode = made.stamp.landing.node;
const landingInput = made.stamp.landing.input;

let stubResult = { files: [], failures: [], attempts: 1 };
const routes = [];
registerInpaintRoutes({ effect: (fn) => { fn(); } }, hostLikeWebServer(routes), {
	wfStore, log: quietLog,
	runInpaint: async () => stubResult,
});
const runHandler = routes.find((r) => r.path === INPAINT_RUN_ROUTE_PATH).handler;
let seq = 0;
const run502 = async (result) => {
	stubResult = result;
	seq += 1;
	const res = fakeRes();
	await runHandler(bodyReq("POST", { workflow: "zero502", image: srcPng, mask: maskPng, prompt: "去掉那块蓝色区域", sessionId: `sess-502-${seq}` }), res);
	return { status: res.statusCode, body: res.text === "" ? null : JSON.parse(res.text) };
};
const PREFIX = "局部重绘跑完一张产物都没有：";
const SUFFIX = `（蒙版落到 #${landingNode}.${landingInput}，channel=red）`;

console.log("--- §1 空数组：仍是「没有任何失败记录」，前缀/后缀保留，failures:[] ---");
{
	const r = await run502({ files: [], failures: [], attempts: 1 });
	eq(r.status, 502, "零产物 ⇒ 502");
	has(r.body.error, PREFIX, "前缀保留");
	has(r.body.error, "没有任何失败记录", "空数组文案不变");
	has(r.body.error, SUFFIX, "后缀点名蒙版落点与通道");
	eqJson(r.body.failures, [], "additive：failures 原样空数组");
	lacks(r.body.error, "[object Object]", "空数组也不出 [object Object]");
}

console.log("--- §2 字符串失败：原样进文案，failures 原样 ---");
{
	const r = await run502({ files: [], failures: ["ComfyUI 断开了", "第二次也断了"], attempts: 2 });
	eq(r.status, 502, "502");
	has(r.body.error, "ComfyUI 断开了；第二次也断了", "字符串项原样、用「；」join");
	eqJson(r.body.failures, ["ComfyUI 断开了", "第二次也断了"], "failures 原样字符串数组");
	lacks(r.body.error, "[object Object]", "无 [object Object]");
}

console.log("--- §3 {attempt,message} 对象：第 N 抽 + 真实 message（t1 的 node_errors 那句原文） ---");
{
	const failures = [
		{ attempt: 1, message: "prompt 里点名的那个模型不在盘上：qwen2.1-home.safetensors" },
		{ attempt: 2, message: "ComfyUI /prompt rejected (400): Value not in list: sampler_name: 'euler' not in ['deis']（#42 KSampler.sampler_name）" },
	];
	const r = await run502({ files: [], failures, attempts: 2 });
	eq(r.status, 502, "502");
	has(r.body.error, "第 1 抽：prompt 里点名的那个模型不在盘上", "第 1 抽 + message");
	has(r.body.error, "第 2 抽：ComfyUI /prompt rejected (400)", "第 2 抽 + message（node_errors 原文进文案）");
	has(r.body.error, "sampler_name", "真实输入名在文案里");
	lacks(r.body.error, "[object Object]", "对象数组不再串成 [object Object]（t9 主证）");
	eqJson(r.body.failures, failures, "failures 原样对象数组（客户端 inpaintRunFailureOf 读它渲染逐抽明细）");
}

console.log("--- §4 混合形状：对象/字符串/其它对象/数字/null/无抽号对象 都安全 ---");
{
	const failures = [
		{ attempt: 1, message: "对象失败" },
		"字符串失败",
		{ code: "ECONNRESET" },
		42,
		null,
		{ message: "没带抽号的对象" },
		{ detail: { nested: true } },
	];
	const r = await run502({ files: [], failures, attempts: 7 });
	eq(r.status, 502, "502");
	has(r.body.error, "第 1 抽：对象失败", "对象项");
	has(r.body.error, "字符串失败", "字符串项原样");
	has(r.body.error, '"code":"ECONNRESET"', "其它对象安全 JSON 串化");
	has(r.body.error, "42", "数字安全串化");
	has(r.body.error, "null", "null 安全串化");
	has(r.body.error, "没带抽号的对象", "无抽号对象只念 message（不硬造抽号）");
	lacks(r.body.error, "第 undefined 抽", "无抽号不写「第 undefined 抽」");
	has(r.body.error, '"nested":true', "嵌套对象 JSON 串化");
	lacks(r.body.error, "[object Object]", "任何形状都不出 [object Object]");
	eqJson(r.body.failures, failures, "failures 原样混合数组");
}

console.log("--- §5 node_errors 平铺（additive，可选）：result 带则透出，不带则无此键 ---");
{
	const nodeErrors = { "42": { errors: [{ type: "value_not_in_list", message: "Value not in list" }], class_type: "KSampler" } };
	const withNE = await run502({ files: [], failures: [{ attempt: 1, message: "x" }], attempts: 1, node_errors: nodeErrors });
	eq(withNE.status, 502, "502");
	eqJson(withNE.body.node_errors, nodeErrors, "result.node_errors 平铺进回执");
	const withCamel = await run502({ files: [], failures: [{ attempt: 1, message: "x" }], attempts: 1, nodeErrors });
	eqJson(withCamel.body.node_errors, nodeErrors, "result.nodeErrors（驼峰）也认");
	const without = await run502({ files: [], failures: [{ attempt: 1, message: "x" }], attempts: 1 });
	ok(!("node_errors" in without.body), "result 不带 node_errors ⇒ 回执无此键（不造空键）");
}

console.log("--- §6 源码接线钉：sendJson 结构化、旧 join 已除、http.js 不动 ---");
{
	const src = readSrc("lib/routes/inpaint.js");
	eq(countOf(src, "return sendJson(res, 502, {"), 1, "502 改用 sendJson 结构化载荷（恰一处）");
	eq(countOf(src, 'failures.join("；")'), 0, "旧的 failures.join(\"；\") 已移除（[object Object] 的根）");
	has(src, "第 ${f.attempt} 抽：", "对象项按「第 N 抽」展开");
	has(src, "无法串化的失败记录", "循环引用等不可串化对象有兜底（绝不 [object Object]）");
	has(src, "failures,", "回执 additive 带 failures 原样数组");
	const http = readSrc("lib/http.js");
	eq(countOf(http, "sendJson(res, status, { error: message });"), 1, "lib/http.js sendError 仍只发 {error}（t9 不动它）");
}

console.log("--- §7 正路不回归：有产物 ⇒ 200，成功回执形状不变 ---");
{
	const r = await run502({ files: [{ path: join(storeDir, "out.png"), name: "out.png" }], failures: [], attempts: 1, inpaintNotes: [], notes: [] });
	eq(r.status, 200, "有产物照常 200（502 分支只改零产物那一条）");
	ok(Array.isArray(r.body.files) && r.body.files.length === 1, "成功回执 files 仍在");
	eq(r.body.workflow, "zero502", "成功回执 workflow 键不变");
}

for (const d of scratch) rmSync(d, { recursive: true, force: true });
if (failed > 0) {
	console.log(`\n${failed} FAILED / ${assertions} assertions`);
	process.exit(1);
}
console.log(`\n${assertions}/${assertions} 条断言通过`);
console.log("ALL PASS");