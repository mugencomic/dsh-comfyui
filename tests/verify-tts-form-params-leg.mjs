#!/usr/bin/env node
/* tests/verify-tts-form-params-leg.mjs — 0.6.3 C9：勾选卡的 params 腿（t41）
   离线：读 client/index.js 与 lib/runtime.js 的源码，切出纯函数与提交函数在本地求值。
   零子进程、零网络、零写盘。断言：
     1) ttsRunParamsOf 的真值表（对象 / 空对象 / 数组 / null / 标量 / 缺字段）
     2) ttsFormToolArgs 两条取参路径都带上 params（argsRaw 全量、宽松路径补对象）
     3) 真的把 submit() 切下来跑：不带 params 时提交体逐字节等于 0.6.3 之前的形状；
        带 params 时原样透传（键名、大小写、顺序、未知键都不动）；400 时内联报错并回到 idle
     4) 13 枚旋钮键名与 lib/runtime.js 的白名单逐字一致，并且都在 C7/C8 的绑定词表里
     5) 旧 payload 形状（voices / count / cwd / workflow）、勾选 × 重抽计数零回归 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = readFileSync(join(ROOT, "client/index.js"), "utf8");
const RT = readFileSync(join(ROOT, "lib/runtime.js"), "utf8");

let pass = 0;
const fails = [];
function ok(cond, name, extra) {
	if (cond) { pass++; return; }
	fails.push(name + (extra ? ` — ${extra}` : ""));
}
function eq(a, b, name) {
	const good = JSON.stringify(a) === JSON.stringify(b);
	ok(good, name, good ? "" : `实际 ${JSON.stringify(a)} / 期望 ${JSON.stringify(b)}`);
}
function must(needle, name) {
	ok(SRC.includes(needle), name, `源码里找不到：${needle.slice(0, 90)}`);
}
function mustNot(needle, name) {
	ok(!SRC.includes(needle), name, `源码里出现了不该有的：${needle.slice(0, 90)}`);
}
function balancedFrom(text, braceIdx) {
	if (braceIdx < 0) throw new Error("找不到 { ：" + text.slice(0, 60));
	let depth = 0;
	for (let i = braceIdx; i < text.length; i++) {
		const ch = text[i];
		if (ch === "{") depth++;
		else if (ch === "}") { depth--; if (depth === 0) return text.slice(braceIdx, i + 1); }
	}
	throw new Error("花括号不配对，起点：" + text.slice(braceIdx, braceIdx + 60));
}
// 旧写法保留（本文件其他地方不再用），新的 slices 走 balancedFrom 精确切法
function braceBalance(from) {
	const braceIdx = SRC.indexOf("{", from);
	return balancedFrom(SRC, braceIdx);
}
// 切一个「const 名 = … { … }」的完整定义：结尾按闭合 } 定位，不是按长度估
function sliceFn(name) {
	const at = SRC.indexOf(`const ${name} = `);
	if (at < 0) throw new Error(`找不到函数定义 ${name}`);
	const braceIdx = SRC.indexOf("{", at);
	const body = balancedFrom(SRC, braceIdx);
	return SRC.slice(at, braceIdx + body.length);
}

/* ---------- 0. 先确认三处切块都在（拿不到就整块失败，别静默跳过） ---------- */
must("const ttsRunParamsOf = ", "params 归一化纯函数存在");
must("const ttsFormToolArgs = ", "取参函数存在");
must("const submit = async () => {", "勾选卡的提交函数存在");

/* ---------- 1. ttsRunParamsOf 真值表 ---------- */
const RUN_PARAMS_SRC = sliceFn("ttsRunParamsOf");
const ttsRunParamsOf = new Function(`${RUN_PARAMS_SRC}; return ttsRunParamsOf;`)();

const THIRTEEN = {
	max_chars_per_chunk: 180,
	max_text_tokens_per_segment: 96,
	temperature: 0.7,
	top_p: 0.9,
	top_k: 40,
	Happy: 0.6,
	Angry: 0.2,
	Sad: 0.1,
	Surprised: 0.3,
	Afraid: 0.4,
	Disgusted: 0.5,
	Calm: 0.8,
	Melancholic: 0.9,
};
ok(ttsRunParamsOf({ params: THIRTEEN }) !== null, "1.1 十三枚旋钮齐全 ⇒ 不是 null");
eq(ttsRunParamsOf({ params: THIRTEEN }), THIRTEEN, "1.2 十三枚旋钮原样返回（键名/大小写/数值都没动）");
eq(Object.keys(ttsRunParamsOf({ params: THIRTEEN })), Object.keys(THIRTEEN), "1.3 键顺序也按原样保留");
const nested = { temperature: 0.5, emo: { Happy: 1 }, list: [1, 2] };
const gotNested = ttsRunParamsOf({ params: nested });
eq(gotNested, nested, "1.4 嵌套结构整体透传（客户端不做深度改写）");
ok(gotNested.list === nested.list, "1.5 浅拷贝语义：值按引用带过去，不重新构造");
ok(ttsRunParamsOf({ params: { temperature: 0.5 } }).temperature === 0.5, "1.6 单键对象也透传");
ok(ttsRunParamsOf({ params: { bogus_key: 9, Happy: 1 } }) !== null, "1.7 未知键不在这里被丢掉（400 该由服务端点名）");
eq(Object.keys(ttsRunParamsOf({ params: { bogus_key: 9 } })), ["bogus_key"], "1.8 未知键按原样键名透传");
eq(ttsRunParamsOf({}), null, "1.9 没有 params ⇒ null");
eq(ttsRunParamsOf(null), null, "1.10 源是 null ⇒ null（不抛）");
eq(ttsRunParamsOf(undefined), null, "1.11 源是 undefined ⇒ null");
eq(ttsRunParamsOf("x"), null, "1.12 源是标量 ⇒ null");
eq(ttsRunParamsOf({ params: {} }), null, "1.13 空对象 ⇒ null（提交体里连键都不出现）");
eq(ttsRunParamsOf({ params: null }), null, "1.14 params: null ⇒ null");
eq(ttsRunParamsOf({ params: [] }), null, "1.15 params: 数组 ⇒ null");
eq(ttsRunParamsOf({ params: [1, 2] }), null, "1.16 非空数组也 ⇒ null（不是对象语义）");
eq(ttsRunParamsOf({ params: "0.7" }), null, "1.17 params: 字符串 ⇒ null");
eq(ttsRunParamsOf({ params: 42 }), null, "1.18 params: 数字 ⇒ null");

/* ---------- 2. ttsFormToolArgs 两条路径都带上 params ---------- */
const TOOL_ARGS_SRC = sliceFn("ttsFormToolArgs");
const ttsFormToolArgs = new Function(`${TOOL_ARGS_SRC}; return ttsFormToolArgs;`)();
const rawArgs = { text: "读一遍", language: "中文", voice: "clearethereal", params: { temperature: 0.55, Happy: 0.7 } };
const viaRaw = ttsFormToolArgs({ call: { argsRaw: JSON.stringify(rawArgs) } });
ok(viaRaw && viaRaw.params && viaRaw.params.temperature === 0.55, "2.1 argsRaw 路径带 params（整份解析返回）");
eq(viaRaw.params, rawArgs.params, "2.2 argsRaw 的 params 逐字一致");
const viaLoose = ttsFormToolArgs({ call: { args: rawArgs } });
ok(viaLoose && viaLoose.text === "读一遍" && viaLoose.language === "中文" && viaLoose.voice === "clearethereal", "2.3 宽松路径照旧收四个字符串键");
eq(viaLoose && viaLoose.params, rawArgs.params, "2.4 宽松路径也补上 params 对象（否则那 13 枚旋钮到不了运行侧）");
eq(ttsFormToolArgs({ call: { args: { text: "只有文本" } } }), { text: "只有文本" }, "2.5 宽松路径没有 params 时形状不变");
eq(ttsFormToolArgs({ call: { args: { params: { top_p: 0.5 } } } }), { params: { top_p: 0.5 } }, "2.6 只有 params 也算拿到参数（不再是 null）");
eq(ttsFormToolArgs({ call: { args: { params: [1, 2] } } }), null, "2.7 宽松路径的数组 params 不收（不是对象语义，交给服务端报错）");
eq(ttsFormToolArgs({ call: { args: { params: "x" } } }), null, "2.8 宽松路径的标量 params 不收");
eq(ttsFormToolArgs(null), null, "2.9 block 为 null ⇒ null（卡要能空跑不崩）");

/* ---------- 3. 真的跑 submit()：捕获提交体 + 回执 + 提交态 ---------- */
const SUBMIT_AT = SRC.indexOf("const submit = async () => {");
const SUBMIT_SRC = SRC.slice(SUBMIT_AT, SRC.indexOf("{", SUBMIT_AT) + balancedFrom(SRC, SRC.indexOf("{", SUBMIT_AT)).length);
function runSubmit({ args, payload, response, cwd = "/work/dir", chosen = ["v1", "v2"], countValue = 2, sessionId = "sess-1", text = "读一遍", callId = "" }) {
	const seen = { body: null, route: null };
	let state = "idle";
	const receipts = [];
	const results = [];
	let cleared = false;
	const localStorage = { store: {}, getItem(k) { return this.store[k] ?? null; }, setItem(k, v) { this.store[k] = v; } };
	const win = { localStorage };
	const jsonPostStatus = async (route, body) => {
		seen.route = route;
		seen.bodyRaw = JSON.stringify(body);
		seen.body = body;
		return response;
	};
	const fn = new Function(
		"setSubmitState", "setReceipt", "setPriorNote", "setResults", "writeTtsResult", "readTtsResult",
		"jsonPostStatus", "TTS_FORM_RUN_ROUTE", "TTS_SUBMIT_LS_PREFIX", "window",
		"cwd", "payload", "args", "ttsRunParamsOf", "sessionId", "text", "chosen", "countValue",
		"matrixRows", "tooMany", "busy", "canSubmit", "callId",
		`${SUBMIT_SRC}; return submit;`,
	);
	const submit = fn(
		(v) => { state = v; },
		// 提交开头会 setReceipt(null) 清屏：只收真回执，顺手记下清屏发生过
		(v) => { if (v === null) cleared = true; else receipts.push(v); },
		() => {},
		(v) => results.push(v),
		() => {},
		() => null,
		jsonPostStatus,
		"/comfyui/tts/run",
		"comfyui.tts.submit.",
		win,
		cwd, payload, args, ttsRunParamsOf, sessionId, text, chosen, countValue,
		chosen.length * countValue, false, false, true, callId,
	);
	return { submit, seen, get state() { return state; }, receipts, results };
}
const OK_RESPONSE = { status: 200, ok: true, data: { ok: true, rows: [{ voice: "v1", seed: 1, text: "读一遍", files: ["a.wav"] }, { voice: "v1", seed: 2, text: "读一遍", files: ["b.wav"] }, { voice: "v2", seed: 3, text: "读一遍", files: ["c.wav"] }, { voice: "v2", seed: 4, text: "读一遍", files: ["d.wav"] }], matrix: { rows: 4 } } };

// 3.1 不带 params ⇒ 提交体逐字节等于 0.6.3 之前的形状（键序也不能变）
{
	const card = runSubmit({ args: { text: "读一遍", language: "中文" }, payload: { workflow: { name: "index2.5-TTS" }, voices: [], defaults: { count: 2 } }, response: OK_RESPONSE });
	await card.submit();
	eq(card.seen.route, "/comfyui/tts/run", "3.1a 提交仍打到 /comfyui/tts/run");
	eq(card.seen.bodyRaw, '{"sessionId":"sess-1","text":"读一遍","voices":["v1","v2"],"count":2,"cwd":"/work/dir","workflow":"index2.5-TTS"}', "3.1b 无 params ⇒ 提交体逐字节与 0.6.3 之前一致（含键序）");
	ok(!Object.prototype.hasOwnProperty.call(card.seen.body, "params"), "3.1c 无 params 时提交体里连 params 键都不存在");
	eq(card.state, "idle", "3.1d 提交完回到 idle（不卡在提交中）");
}
// 3.2 带 params ⇒ 原样带上，且加在既有键之后
{
	const card = runSubmit({
		args: { text: "读一遍", language: "中文", params: { max_chars_per_chunk: 180, temperature: 0.7, Happy: 0.6 } },
		payload: { workflow: { name: "index2.5-TTS" } },
		response: OK_RESPONSE,
	});
	await card.submit();
	eq(card.seen.body.params, { max_chars_per_chunk: 180, temperature: 0.7, Happy: 0.6 }, "3.2a params 原样进提交体");
	eq(Object.keys(card.seen.body), ["sessionId", "text", "voices", "count", "cwd", "workflow", "params"], "3.2b params 加在末尾，旧键顺序不变");
	ok(card.seen.bodyRaw.startsWith('{"sessionId":"sess-1","text":"读一遍","voices":["v1","v2"],"count":2,"cwd":"/work/dir","workflow":"index2.5-TTS"'), "3.2c 旧键前缀逐字节不变（params 只在末尾追加）");
	eq(card.state, "idle", "3.2d 带 params 成功提交后同样回到 idle");
	ok(card.receipts.length === 1 && card.receipts[0].ok === true, "3.2e 成功回执只有一条");
	ok(/已提交 2 音色 × 2 次（共 4 次渲染）· 全部落盘/.test(card.receipts[0].text), "3.2f 回执文案与旧流程一致（params 不污染计数）", card.receipts[0].text);
}
// 3.3 十三枚旋钮齐全时逐键一致，未知键也照样透传（服务端 400 才有得点名）
{
	const card = runSubmit({ args: { params: { ...THIRTEEN, not_a_knob: 1 } }, payload: { workflow: { name: "index2.5-TTS" } }, response: OK_RESPONSE });
	await card.submit();
	eq(Object.keys(card.seen.body.params), [...Object.keys(THIRTEEN), "not_a_knob"], "3.3a 十三枚 + 一枚未知键：客户端不过滤、不改名");
	eq(card.seen.body.params, { ...THIRTEEN, not_a_knob: 1 }, "3.3b 十三枚旋钮的值逐字一致");
}
// 3.4 空对象 / 数组 / null 归一化 ⇒ 提交体里不出现 params
for (const bad of [{}, [], null, "x", 42]) {
	const card = runSubmit({ args: { text: "读一遍", params: bad }, payload: { workflow: { name: "index2.5-TTS" } }, response: OK_RESPONSE });
	await card.submit();
	ok(!Object.prototype.hasOwnProperty.call(card.seen.body, "params"), `3.4 params = ${JSON.stringify(bad)} ⇒ 提交体不带该键`, card.seen.bodyRaw);
}
// 3.5 服务端 400：内联显示错误文本，不卡在提交中
{
	const card = runSubmit({
		args: { text: "读一遍", params: { not_a_knob: 1 } },
		payload: { workflow: { name: "index2.5-TTS" } },
		response: { status: 400, ok: false, data: { error: "params.not_a_knob 不在白名单里（允许：max_chars_per_chunk / max_text_tokens_per_segment / temperature / top_p / top_k / Happy / Angry / Sad / Surprised / Afraid / Disgusted / Calm / Melancholic）" } },
	});
	await card.submit();
	ok(card.receipts.length === 1 && card.receipts[0].ok === false, "3.5a 400 走失败回执");
	ok(/提交失败（HTTP 400）：params\.not_a_knob 不在白名单里/.test(card.receipts[0].text), "3.5b 服务端点名的文案原样内联显示", card.receipts[0].text);
	eq(card.state, "idle", "3.5c 400 之后回到 idle（不进入提交中死循环）");
	ok(card.receipts[0].detail === "", "3.5d 失败回执不带半截 detail");
	ok(Object.prototype.hasOwnProperty.call(card.seen.body, "params"), "3.5e 被拒的 params 仍原样发出（客户端没先偷偷删）");
}
// 3.6 越界值同样原样发出，由服务端点名（客户端不做范围校验）
{
	const card = runSubmit({ args: { params: { max_chars_per_chunk: 99999 } }, payload: { workflow: { name: "index2.5-TTS" } }, response: { status: 400, ok: false, data: { error: "params.max_chars_per_chunk 必须在 50–2000 之间（收到 99999）" } } });
	await card.submit();
	eq(card.seen.body.params, { max_chars_per_chunk: 99999 }, "3.6a 越界值不被客户端改写");
	ok(/必须在 50–2000 之间（收到 99999）/.test(card.receipts[0].text), "3.6b 越界文案内联显示", card.receipts[0].text);
}
// 3.7 args 里没有 params、payload 里有 params ⇒ 也带上（两处来源都认）
{
	const card = runSubmit({ args: { text: "读一遍" }, payload: { workflow: { name: "index2.5-TTS" }, params: { temperature: 0.6 } }, response: OK_RESPONSE });
	await card.submit();
	eq(card.seen.body.params, { temperature: 0.6 }, "3.7 payload.params 作为备用来源也透传");
}
// 3.8 无 cwd / 无 workflow 时的旧形状不变
{
	const card = runSubmit({ args: { text: "读一遍" }, payload: {}, response: OK_RESPONSE, cwd: "" });
	await card.submit();
	eq(card.seen.bodyRaw, '{"sessionId":"sess-1","text":"读一遍","voices":["v1","v2"],"count":2}', "3.8 无 cwd / 无 workflow ⇒ 提交体就是那四个旧键，顺序不变");
}
// 3.9 成功路径的 rows 显示不被 params 污染
{
	const card = runSubmit({ args: { params: { Happy: 1 } }, payload: { workflow: { name: "index2.5-TTS" } }, response: OK_RESPONSE, callId: "call-9" });
	await card.submit();
	ok(card.results.length === 1 && card.results[0].runs.length === 1 && card.results[0].runs[0].rows.length === 4, "3.9a 结果区仍按 rows 记录四行（2 音色 × 2 抽）");
	eq(card.results[0].runs[0].rows.map((r) => r.voice), ["v1", "v1", "v2", "v2"], "3.9b rows 里的 voice 未被改写");
	eq(card.results[0].runs[0].count, 2, "3.9c 结果区记的仍是重抽次数（params 不挤掉 count）");
	ok(typeof card.results[0].runs[0].rows[0].seed === "number", "3.9d rows 里的 seed 仍是数字");
}

/* ---------- 4. 十三枚键名与服务端白名单逐字一致 ---------- */
	const rtLines = RT.split(/\r?\n/);
	const specLine = rtLines.find((line) => line.includes("export const TTS_PARAM_SPECS = ")) || "";
	ok(/Object\.freeze\(\{/.test(specLine), "4.1 lib/runtime.js 里有 TTS_PARAM_SPECS（Object.freeze 包着）");
	const emoLine = rtLines.find((line) => line.includes("export const TTS_EMOTION_KEYS = Object.freeze(")) || "";
	const EMOTION_KEYS = JSON.parse(emoLine.slice(emoLine.indexOf("["), emoLine.lastIndexOf("]") + 1));
	eq(EMOTION_KEYS.length, 8, `4.2 八枚情绪键（实际 ${EMOTION_KEYS.length}）`);
	// 表里的键行形如：	max_chars_per_chunk: Object.freeze({ min: 50, max: 2000, integer: true }),
	const specAt = rtLines.indexOf(specLine);
	const RANGE_KEYS = [];
	for (let i = specAt + 1; i < rtLines.length; i++) {
		const line = rtLines[i];
		if (/^\}\);/.test(line)) break;
		if (/^\t\.\.\./.test(line)) continue; // 八枚情绪由 ...Object.fromEntries(...) 展开
		const m = line.match(/^\t([A-Za-z_][A-Za-z0-9_]*)\s*:/);
		if (m) RANGE_KEYS.push(m[1]);
	}
	eq(RANGE_KEYS, ["max_chars_per_chunk", "max_text_tokens_per_segment", "temperature", "top_p", "top_k"], "4.3 表里明写的范围旋钮就是这五枚");
	// 展开的那八枚补回表尾，凑出服务端实际认的 13 枚
	const SERVER_KEYS = [...RANGE_KEYS, ...EMOTION_KEYS];
	eq(SERVER_KEYS.length, 13, `4.4 服务端白名单合计 13 枚（实际 ${SERVER_KEYS.length}）`);
	eq(SERVER_KEYS, Object.keys(THIRTEEN), "4.5 本用例的十三枚键名与服务端逐字一致（含大小写与顺序）");
	eq(EMOTION_KEYS, ["Happy", "Angry", "Sad", "Surprised", "Afraid", "Disgusted", "Calm", "Melancholic"], "4.5b 八枚情绪键名与大小写就是这八个");
	ok(/max_chars_per_chunk:[^}]*min:\s*50,[^}]*max:\s*2000/.test(RT), "4.6 max_chars_per_chunk 界 50–2000（越界文案的期望值来源）");
	ok(/max_text_tokens_per_segment:[^}]*min:\s*20,[^}]*max:\s*1000/.test(RT), "4.7 max_text_tokens_per_segment 界 20–1000");
	ok(/temperature:[^}]*min:\s*0,[^}]*max:\s*2[,}]/.test(RT), "4.8 temperature 界 0–2");
const VOCAB_AT = SRC.indexOf("const PH_VOCAB_TTS = [");
ok(VOCAB_AT >= 0, "4.9 客户端有 PH_VOCAB_TTS（C7/C8 的绑定词表）");
const VOCAB = new Function(`return ${SRC.slice(VOCAB_AT + "const PH_VOCAB_TTS = ".length, SRC.indexOf("];", VOCAB_AT) + 1)};`)();
for (const key of SERVER_KEYS) ok(VOCAB.includes(key), `4.10 绑定词表里有 ${key}（编辑页能把它绑到节点）`);
eq(VOCAB.filter((k) => SERVER_KEYS.includes(k)), [...SERVER_KEYS], "4.11 词表里的旋钮顺序与服务端白名单一致");
ok(VOCAB.includes("narrator_voice"), "4.12 词表里有 narrator_voice（t40 补的那枚）");

/* ---------- 5. 源码级防回退 ---------- */
must("const body = { sessionId, text, voices: chosen, count: countValue };", "5.1 旧提交体字面量原样保留");
must('if (cwd !== "") body.cwd = cwd;', "5.2 cwd 仍按旧条件附加");
must('if (payload && payload.workflow && typeof payload.workflow.name === "string" && payload.workflow.name !== "") body.workflow = payload.workflow.name;', "5.3 workflow 仍按旧条件附加");
must("if (runParams !== null) body.params = runParams;", "5.4 params 只在非 null 时附加");
eq((SRC.match(/body\.params\s*=/g) || []).length, 1, "5.5 提交体只在一处写 params");
const atWorkflow = SRC.indexOf('body.workflow = payload.workflow.name;');
const atParams = SRC.indexOf("body.params = runParams;");
ok(atWorkflow >= 0 && atParams > atWorkflow, "5.6 params 的附加在 workflow 之后（旧键顺序不动）");
must("const matrixRows = chosen.length * countValue;", "5.7 勾选 × 重抽 的计数不变");
must("const canSubmit = chosen.length > 0 && !busy && !tooMany && text !== \"\" && sessionId !== \"\";", "5.8 可提交条件不变");
must('setSubmitState("idle"); // 不锁死：改完勾选还能再提一次', "5.9 提交末尾无条件回 idle");
must('for (const key of ["text", "language", "gender", "voice"]) if (typeof loose[key] === "string") out[key] = loose[key];', "5.10 宽松路径四个字符串键照旧");
must("if (loose.params && typeof loose.params === \"object\" && !Array.isArray(loose.params)) out.params = loose.params;", "5.11 宽松路径补 params 的守卫");
mustNot("body.params = {", "5.12 客户端不自己拼 params 结构（不塞默认值）");
mustNot("TTS_PARAM_DEFAULTS", "5.13 客户端不引用服务端默认值表（不代为填默认）");
mustNot("params.split", "5.14 客户端不解析 params 内容");

/* ---------- 6. 卡片常量与旧流程钉（重抽范围 / 行数上限 / 去重键） ---------- */
must('const TTS_FORM_RUN_ROUTE = "/comfyui/tts/run";', "6.1 运行路由不变");
must("const TTS_FORM_COUNT_MIN = 1;", "6.2 重抽下界 1");
must("const TTS_FORM_COUNT_MAX = 4;", "6.3 重抽上界 4");
must("const TTS_RUN_MAX_ROWS = 16;", "6.4 矩阵行数上限 16");

console.log(`verify-tts-form-params-leg: ${pass}/${pass + fails.length} 条通过`);
if (fails.length) {
	for (const f of fails) console.log("FAIL " + f);
	console.log(`${fails.length} FAILED`);
	process.exit(1);
}
console.log("ALL PASS");
