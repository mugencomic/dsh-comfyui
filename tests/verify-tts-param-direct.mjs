/* verify-tts-param-direct.mjs — 0.6.6 T17：TTS 参数在没有绑定的情况下也必须生效（按输入名直注运行时图副本）
 *
 * 这条断言集离线跑：零网络、零子进程、零写盘。真 store 只读，而且**不钉任何条目名**
 * （0.6.2 起的口径：实时 store 会被面板改名 / 增删 / 重存，只断自洽等式）。
 *
 * 产品事实（lib/runtime.js）：
 *   · TTS_PARAM_DIRECTIVES = Object.freeze([...Object.keys(TTS_PARAM_SPECS)]) ⇒ 白名单 13 键就是直注表，
 *     全仓不允许出现第二张键名表（曾经想另立 TTS_PARAM_KEYS，队长否掉，这里钉死它不再出现）。
 *   · directTtsParams(explicit, bindings)：只吃调用方显式提交的值（entry.defaults 与默认表排除在外），
 *     条目 bindings 覆盖的 ph 整条跳过（那些归 applyBindings），只留有限 number。
 *   · applyTtsParamDirectives(graph, directives)：只写「输入名逐字同名 + 当前值是有限 number」的节点输入，
 *     写值同时打 `${TTS_PARAM_DIRECTIVE_MARK}:${key}` 标记；接线的、null / 空串 / 字符串的一律不动，
 *     也不凭空加输入。
 *   · prepare step "tts-param-direct"：排在 "tts-param-defaults" 之后、"aspect-ratio-slots" 之前，
 *     只认 kind === "tts"；写成挂 state.ttsParamDirectives，写不成挂 state.ttsParamDirectSkipped（如实点名）。
 *   · 结果对象三个 additive 字段 result.ttsParamDirect / ttsParamDirectSkipped / ttsParamNote，只在非空时挂
 *     ⇒ 0.6.5 的回执字节不变；index.js 的 drawSummary extras 刻意未动（0.6.5 的段数钉必须原样绿）。
 *
 * 为什么必须有这一条：0.6.3 / 0.6.5 里参数只有「条目绑了名」才走得进去（applyBindings 只按绑定表写），
 * 用户报的「并不能传递参数」就是这个。本套件把两条路的边界钉住：绑过的走绑定，没绑的走按名直注，
 * 一个旋钮在一次运行里只有一个落点。
 */
import { readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	applyTtsParamDirectives,
	directTtsParams,
	injectPlaceholders,
	RUN_PREPARE_STEPS,
	TTS_PARAM_DEFAULTS,
	TTS_PARAM_DIRECTIVES,
	TTS_PARAM_DIRECTIVE_MARK,
	TTS_PARAM_SPECS,
	sanitizeTtsParams,
	ttsParamDefaultsFor,
	ttsParamDirectNote,
	validateTtsParams,
} from "../lib/runtime.js";
import { applyBindings, autoBind, createWorkflowStore } from "../lib/workflows.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const quietLog = { warn() {}, log() {} };

let checks = 0;
let failed = 0;
const fmt = (value) => {
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
};
const ok = (cond, msg) => {
	checks++;
	if (cond !== true) {
		failed++;
		console.error(`FAIL: ${msg}`);
	}
};
const eq = (actual, expected, msg) => ok(Object.is(actual, expected) || (Number.isNaN(actual) && Number.isNaN(expected)), `${msg} —— 期望 ${fmt(expected)}，实得 ${fmt(actual)}`);
const eqJson = (actual, expected, msg) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${msg} —— 期望 ${fmt(expected)}，实得 ${fmt(actual)}`);
const sameJson = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), msg);
const srcOf = (rel) => readFileSync(join(ROOT, rel), "utf8");
const sliceInner = (src, startNeedle, endNeedle, what) => {
	const from = src.indexOf(startNeedle);
	if (from < 0) throw new Error(`${what}: 找不到起点 ${fmt(startNeedle)}`);
	const to = endNeedle === null ? src.length : src.indexOf(endNeedle, from + startNeedle.length);
	if (to < 0) throw new Error(`${what}: 找不到终点 ${fmt(endNeedle)}`);
	return src.slice(from, to);
};
const countOf = (src, re, what) => {
	const found = src.match(re);
	return found === null ? 0 : found.length;
};
const sha8 = (buf) => createHash("sha256").update(buf).digest("hex").slice(0, 8).toUpperCase();

const ALL_KEYS = ["max_chars_per_chunk", "max_text_tokens_per_segment", "temperature", "top_p", "top_k", "Happy", "Angry", "Sad", "Surprised", "Afraid", "Disgusted", "Calm", "Melancholic"];
const EMOTION_KEYS = ALL_KEYS.slice(5);
const IMAGE_SIDE_KEYS = ["width", "height", "negative", "margins", "cfg", "denoise", "seed", "text", "narrator_voice", "aspect_ratio", "duration", "upscale", "stage1_steps", "video_name", "audio_name"];

const rtSrc = srcOf("lib/runtime.js");
const idxSrc = srcOf("index.js");
const routeSrc = srcOf("lib/routes/tts.js");

/* ---------- §0 只有一份表：白名单就是直注表 ---------- */
eq(TTS_PARAM_DIRECTIVES.length, 13, "直注表 13 键（不多不少，跟 TTS 节点自身的输入表一致）");
eqJson([...TTS_PARAM_DIRECTIVES], ALL_KEYS, "直注表的键与顺序就是这 13 个");
eqJson([...TTS_PARAM_DIRECTIVES], Object.keys(TTS_PARAM_SPECS), "直注表 = TTS_PARAM_SPECS 的键（队长裁定：只有一份表，别复制常量表）");
eqJson([...TTS_PARAM_DIRECTIVES], Object.keys(TTS_PARAM_DEFAULTS), "直注表 = 默认表的键（同一批旋钮，不会一边有一边没有）");
for (const key of ALL_KEYS) ok(TTS_PARAM_DIRECTIVES.includes(key), `13 键里的 ${key} 在直注表里（面板可绑、也能直注）`);
for (const key of ["narrator_voice", "text", "seed"]) ok(!TTS_PARAM_DIRECTIVES.includes(key), `${key} 不在 13 键里：音色是勾选卡每行自己的，text/seed 由既有 TTS 语义管，直注不许插手`);
for (const key of IMAGE_SIDE_KEYS) ok(!TTS_PARAM_DIRECTIVES.includes(key), `image 侧的 ${key} 不进 TTS 直注表（t38 定的边界）`);
ok(rtSrc.includes("export const TTS_PARAM_DIRECTIVES = Object.freeze([...Object.keys(TTS_PARAM_SPECS)]);"), "直注表由 SPECS 派生，源码里就是这一句（改 SPECS 不会漏改直注表）");
eq(countOf(rtSrc, /TTS_PARAM_KEYS/g, "不存在第二张表"), 0, "全仓不再有 TTS_PARAM_KEYS 这张另立的表（0.6.6 队长裁定）");
eq(countOf(rtSrc, /export const TTS_PARAM_DIRECTIVE_MARK = "dsh_tts_param_written";/g, "标记名"), 1, "标记键名就是 dsh_tts_param_written（按输入名寻址，JSON 可往返）");
const directFnSrc = sliceInner(rtSrc, "export function directTtsParams(explicit, bindings) {", "\n}", "directTtsParams 函数体");
eq(directFnSrc.includes("entry"), false, "directTtsParams 的签名与函数体里都碰不到 entry ⇒ 结构上拿不到 entry.defaults（不会把 API 默认设置当成本批要求写回图）");
eq(directFnSrc.includes("TTS_PARAM_DEFAULTS"), false, "directTtsParams 不读默认表：没传就一个键都不进图（0.6.5 的字节不变）");

/* ---------- §1 directTtsParams 真值表 ---------- */
eqJson(directTtsParams({ max_chars_per_chunk: 900, temperature: 1.4, Happy: 0.5 }, []), { max_chars_per_chunk: 900, temperature: 1.4, Happy: 0.5 }, "没绑定 ⇒ 13 键里的显式值全部成为直注指令");
eqJson(directTtsParams({ temperature: 1.4, max_chars_per_chunk: 900 }, [{ node: "8", input: "temperature", ph: "temperature" }]), { max_chars_per_chunk: 900 }, "条目已绑 temperature ⇒ 这个键整条跳过（那个落点归 applyBindings，一次运行一个旋钮只写一次）");
eqJson(directTtsParams({ temperature: 0 }, [{ node: "8", input: "speed", ph: "temperature" }]), {}, "绑定行的 ph 同名就算绑过，不管它指向哪个输入");
eqJson(directTtsParams({ Happy: 0, Sad: 0.25 }, []), { Happy: 0, Sad: 0.25 }, "情绪权重 0 是显式要求（「不带该情绪」），不能被当成没传");
eqJson(directTtsParams({ temperature: "1.4" }, []), {}, "字符串数字不收：直注只写数值，别把类型错的值塞进图");
for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
	eqJson(directTtsParams({ temperature: bad }, []), {}, "NaN / ±Infinity 都不算有限数，不收");
}
eqJson(directTtsParams({ temperature: null, top_p: undefined, top_k: true }, []), {}, "null / undefined / 布尔都不收");
for (const key of IMAGE_SIDE_KEYS) eqJson(directTtsParams({ [key]: 7 }, []), {}, `image 侧的 ${key} 即使被提交也不进直注指令（写图只按 13 键）`);
eqJson(directTtsParams({ nonsense: 1, temperature: 1.1 }, []), { temperature: 1.1 }, "白名单外的键在直注这一层再收一次（上游闸门之外的调用方也拦得住）");
for (const dirty of [undefined, null, [], "params", 42]) eqJson(directTtsParams(dirty, []), {}, `脏 explicit ${fmt(dirty)} 不抛异常、也不写任何东西（脏调用方不该把语音任务炸成 500）`);
for (const dirtyBindings of [undefined, null, "x", [null, "y", { ph: 1 }, { node: "3" }]]) eqJson(directTtsParams({ temperature: 1.2 }, dirtyBindings), { temperature: 1.2 }, `脏 bindings ${fmt(dirtyBindings)} 不抛，且不因为脏而少写（宁可照常写，也不静默丢掉用户的值）`);
eqJson(Object.keys(directTtsParams({ top_k: 5, temperature: 1, max_chars_per_chunk: 900 }, [])), ["max_chars_per_chunk", "temperature", "top_k"], "产出顺序按直注表序，与调用方提交顺序无关（回执行序因此稳定可预期）");
eqJson(directTtsParams({}, []), {}, "params 传空对象 ⇒ 什么都不写");
eqJson(directTtsParams(undefined, []), {}, "调用方没提参数 ⇒ 13 键一个都不进图（0.6.5 的提交体因此逐字节不变）");

/* ---------- §2 applyTtsParamDirectives：只写同名且当前是有限 number 的输入 ---------- */
const synthGraph = () => ({
	"1": { class_type: "UnifiedTTSTextNode", inputs: { text: "原稿", max_chars_per_chunk: 250, temperature: 0.6, top_p: "{{top_p}}", top_k: null, narrator_voice: "男声" } },
	"2": { class_type: "IndexTTSEngineNode", inputs: { temperature: 0.8, silence_between_chunks_ms: 500, nfe_step: 30, cfg_strength: 2 } },
	"3": { class_type: "IndexTTSEmotionOptionsNode", inputs: { temperature: ["1", 5], Happy: 0, batched_adds: [] } },
	"4": { class_type: "PrimitiveStringMultiline", value: "{{prompt}}" },
	"5": { class_type: "Weird", inputs: ["not", "an", "object"] },
});
{
	const graph = synthGraph();
	const applied = applyTtsParamDirectives(graph, { max_chars_per_chunk: 900, temperature: 1.4, Happy: 0.5 });
	eq(applied.count, 4, "写成四处：#1 两个旋钮 + #2 temperature + #3 Happy（同名多节点都写，0 也写）");
	eqJson(applied.written.map((row) => `#${row.node}.${row.key}=${row.value}`), ["#1.max_chars_per_chunk=900", "#1.temperature=1.4", "#2.temperature=1.4", "#3.Happy=0.5"], "回执行的内容与顺序：外层按图内节点枚举序、节点内按直注表序（稳定，不受提交顺序影响）");
	eq(graph["1"].inputs.max_chars_per_chunk, 900, "#1.max_chars_per_chunk 从作者写的 250 变成调用方显式提交的 900");
	eq(graph["1"].inputs.temperature, 1.4, "#1.temperature 0.6 ⇒ 1.4");
	eq(graph["2"].inputs.temperature, 1.4, "同名输入在别的节点上也被写（引擎节点上的同名旋钮同样生效）");
	eq(graph["3"].inputs.Happy, 0.5, "#3.Happy 0 ⇒ 0.5（0 是可覆盖的当前值，不是「未设置」）");
	eq(graph["1"].inputs["dsh_tts_param_written:max_chars_per_chunk"], 900, "写过的输入带一个按输入名寻址的标记键（JSON 可往返，测试与回执都能查）");
	eq(graph["2"].inputs["dsh_tts_param_written:temperature"], 1.4, "标记键带值，能区分「写没写过」");
	eq(graph["1"].inputs["dsh_tts_param_written:Happy"], undefined, "没写的输入不带标记");
	eqJson(graph["3"].inputs.temperature, ["1", 5], "已经接线的输入不动：值归上游节点管（同 bindingInputValue 里 wired 那一档的理由），拆线就是改图");
	eq(graph["1"].inputs.top_p, "{{top_p}}", "当前值是字符串（作者留的整字段占位符）⇒ 不动，不当成可覆盖的数字");
	eq(graph["1"].inputs.top_k, null, "面板清成 null 的输入保持清掉（插件不替图凭空加值）");
	eq("max_chars_per_chunk" in graph["2"].inputs, false, "图里没有的同名输入不凭空加（只写已有的输入）");
	eq(graph["2"].inputs.silence_between_chunks_ms, 500, "13 键之外的引擎参数一律不碰（silence_between_chunks_ms 不在白名单）");
	eq(graph["2"].inputs.nfe_step, 30, "nfe_step 不在白名单：面板要调它得走绑定，不是直注");
	eq(graph["2"].inputs.cfg_strength, 2, "TTS 节点的 cfg_strength 与 image 侧的 cfg 是两回事，都不在 13 键里");
	eq(graph["1"].inputs.text, "原稿", "text 不进直注（文稿内容由 TTS 的文本参数那条路走，见 comfy_tts_form 的 text）");
	eq(graph["1"].inputs.narrator_voice, "男声", "narrator_voice 不进 13 键：音色是勾选卡每行自己的");
	sameJson(graph["4"], synthGraph()["4"], "没有 inputs 成员的节点整节点不动");
	sameJson(graph["5"], synthGraph()["5"], "inputs 是数组的畸形成员不动（也不报错）");
}
{
	/* 脏图：真实路径到不了这里（loadWorkflow / graphOf 先把图校成对象），纯防御 ⇒ 按实现收紧，不假装回显 keys */
	for (const dirty of [null, undefined, "graph", ["a"], 7]) eqJson(applyTtsParamDirectives(dirty, { temperature: 1 }), { count: 0, keys: [] }, `脏图 ${fmt(dirty)} ⇒ {count:0, keys:[]}，不抛异常`);
	eqJson(applyTtsParamDirectives(synthGraph(), {}), { count: 0, keys: [] }, "没有直注指令 ⇒ 什么都不写、也不遍历图");
	eqJson(applyTtsParamDirectives(synthGraph(), null), { count: 0, keys: [] }, "directives 传 null 不抛");
	const empty = applyTtsParamDirectives({}, { temperature: 1 });
	eq(empty.count, 0, "空图 ⇒ 写 0 处");
	eqJson(empty.keys, ["temperature"], "图能写但没地方写时 keys 回显提交的键（回执据此点名「找不到可写的同名输入」）");
}

/* ---------- §3 prepare step：位置、applies 门、五种情形 ---------- */
const stepIndex = (id) => RUN_PREPARE_STEPS.findIndex((step) => step.id === id);
const stepOf = (id) => RUN_PREPARE_STEPS.find((step) => step.id === id);
const runPrepare = async (state, ids) => {
	for (const id of ids) {
		const step = stepOf(id);
		if (step === undefined) throw new Error(`没有这个 prepare step: ${id}`);
		if (typeof step.applies === "function" && step.applies(state) !== true) continue;
		await step.run(state);
	}
};
const IDX_DEFAULTS = stepIndex("tts-param-defaults");
const IDX_DIRECT = stepIndex("tts-param-direct");
ok(IDX_DEFAULTS >= 0 && IDX_DIRECT >= 0, "默认值注入步与按名直注步都在 RUN_PREPARE_STEPS 里");
eq(IDX_DIRECT, IDX_DEFAULTS + 1, "直注步紧跟在默认值注入步之后（先补默认、再按名覆盖，两件事不纠缠）");
ok(IDX_DIRECT < stepIndex("aspect-ratio-slots"), "直注步排在图交给 attempt 链之前（写在 state.graph 上的值就是 ComfyUI 看到的值）");
const directStep = stepOf("tts-param-direct");
for (const kind of ["image", "edit", "outpaint", "video", undefined, ""]) {
	eq(directStep.applies({ kind }), false, `kind=${fmt(kind)} 不适用直注步（TTS 以外的 kind 逐字节不受本任务影响）`);
}
eq(directStep.applies({ kind: "tts" }), true, "只有 kind=tts 适用");

const mkState = ({ kind = "tts", entry, params, graph }) => ({ kind, entry, params, baseParams: {}, graph, config: {}, sessionCwd: ROOT });
const BIND_TEXT_VOICE = [{ node: "1", input: "text", ph: "text" }, { node: "1", input: "narrator_voice", ph: "voice" }, { node: "2", input: "seed", ph: "seed" }];

{
	// (a) 未绑定 ⇒ 按名写进图，且默认值注入与直注同时在场但互不覆盖
	const graph = synthGraph();
	const state = mkState({ entry: { name: "合成条目", kind: "tts", bindings: BIND_TEXT_VOICE, defaults: {} }, params: { text: "稿子", temperature: 1.2, max_chars_per_chunk: 800 }, graph });
	await runPrepare(state, ["merge-params", "tts-param-defaults", "tts-param-direct"]);
	eqJson(state.ttsParamDirectives, ["#1.max_chars_per_chunk=800", "#1.temperature=1.2", "#2.temperature=1.2"], "未绑定时直注确实写进了图（回执列出每一处）");
	eq(state.ttsParamDirectSkipped, undefined, "全都写成了 ⇒ 不挂 skipped");
	eq(graph["1"].inputs.max_chars_per_chunk, 800, "图上 #1.max_chars_per_chunk 真的变了（不是只进了 baseParams）");
	eq(graph["2"].inputs.temperature, 1.2, "图上 #2.temperature 真的变了");
	eq(state.baseParams.temperature, 1.2, "同一次运行里 baseParams 也带着这个值（绑定那条路照常）");
	eq(graph["1"].inputs.top_k, null, "写不成的输入保持原样");
	eq(state.ttsParamFilled, undefined, "13 键一个都没绑 ⇒ 默认值注入不插手（0.5.0/0.6.5 的老条目字节不变）");
}
{
	// (b) 没提参数 ⇒ 图逐字节不变
	const graph = synthGraph();
	const before = JSON.stringify(graph);
	const state = mkState({ entry: { name: "合成条目", kind: "tts", bindings: BIND_TEXT_VOICE, defaults: {} }, params: { text: "稿子" }, graph });
	await runPrepare(state, ["merge-params", "tts-param-defaults", "tts-param-direct"]);
	eq(JSON.stringify(graph), before, "没提 13 键 ⇒ 图逐字节不变（0.6.5 的提交体与回执完全一致）");
	eq(state.ttsParamDirectives, undefined, "不挂直注字段 ⇒ result 也不会挂（additive 的门在 state 这一层就关上了）");
	eq(state.ttsParamDirectSkipped, undefined, "没提参数就不许凭空点名用户没提的键");
}
{
	// (c) entry.defaults 里的值只走 baseParams，绝不写进图（「不改写 API 默认设置」的核心边界）
	const graph = synthGraph();
	const state = mkState({ entry: { name: "合成条目", kind: "tts", bindings: BIND_TEXT_VOICE, defaults: { temperature: 1.9, max_chars_per_chunk: 700 } }, params: { text: "稿子" }, graph });
	await runPrepare(state, ["merge-params", "tts-param-defaults", "tts-param-direct"]);
	eq(state.baseParams.temperature, 1.9, "entry.defaults 走 baseParams 那条老路（绑定缺值时的兜底）");
	eq(graph["1"].inputs.temperature, 0.6, "entry.defaults 不写图：把 API 存的默认设置当成本批要求写回图，等于偷偷改用户的条目");
	eq(state.ttsParamDirectives, undefined, "只有 defaults、没有显式 params ⇒ 不直注，也不挂字段");
}
{
	// (d) 一部分写成、一部分找不到可写输入 ⇒ 两边都要点名
	const graph = synthGraph();
	const state = mkState({ entry: { name: "合成条目", kind: "tts", bindings: BIND_TEXT_VOICE, defaults: {} }, params: { temperature: 1.1, top_k: 40 }, graph });
	await runPrepare(state, ["merge-params", "tts-param-defaults", "tts-param-direct"]);
	eqJson(state.ttsParamDirectives, ["#1.temperature=1.1", "#2.temperature=1.1"], "写成的部分照样列出");
	eqJson(state.ttsParamDirectSkipped, ["top_k"], "写不成的部分如实点名（图里没有可写的同名输入）");
	eq(state.baseParams.top_k, 40, "写不成不代表丢掉：这个值仍按 0.6.5 那条路留在 baseParams（语义没被削弱）");
	const note = ttsParamDirectNote(state.ttsParamDirectives, state.ttsParamDirectSkipped);
	ok(note.includes("#1.temperature=1.1") && note.includes("top_k"), "一份说明里同时交代写成与没写成（t14 的「一份口径一处家」纪律）");
	ok(note.includes("要在面板里把该参数绑定到对应节点输入"), "没写成时给出可执行的下一步（去面板绑定），而不是让用户以为生效了");
	ok(note.includes("只作用于这一批语音"), "写成时明确说只作用于这批语音（不回写默认设置）");
}
{
	// (e) 已绑定 ⇒ 直注不插手，applyBindings 那条路优先，且不会带直注标记
	const graph = synthGraph();
	const bindings = [...BIND_TEXT_VOICE, { node: "2", input: "temperature", ph: "temperature" }];
	const state = mkState({ entry: { name: "合成条目", kind: "tts", bindings, defaults: { temperature: 1.9 } }, params: { text: "稿子", temperature: 1.2 }, graph });
	await runPrepare(state, ["merge-params", "tts-param-defaults", "tts-param-direct"]);
	eq(state.ttsParamDirectives, undefined, "绑过的键直注整条跳过 ⇒ 没有直注记录");
	eq(graph["2"].inputs.temperature, 0.8, "绑定那条路不在准备链里写图（写图发生在 attempt 链的 applyBindings）⇒ 准备链结束时图仍是作者的值");
	eq(state.baseParams.temperature, 1.2, "显式 params 压过 entry.defaults（四档优先级：显式 > defaults > 图内字面值 > 默认表）");
	const injected = injectPlaceholders(structuredClone(graph), state.baseParams, new Set());
	applyBindings(injected, bindings, state.baseParams);
	eq(injected["2"].inputs.temperature, 1.2, "绑定那条路由 applyBindings 落到绑定目标（0.6.5 的行为一字未变）");
	eq(injected["2"].inputs["dsh_tts_param_written:temperature"], undefined, "走绑定的落点不带直注标记 ⇒ 一条参数只有一个落点，能查出来是哪条路写的");
	eq(state.ttsParamFilled, undefined, "绑了但调用方给了值 ⇒ 默认表不覆盖用户值（t46 的四档没被削弱）");
}
{
	// (f) 已绑定 + 调用方没提 ⇒ 默认表补进 baseParams（t46 语义仍在）
	const graph = synthGraph();
	const bindings = [...BIND_TEXT_VOICE, { node: "2", input: "temperature", ph: "temperature" }];
	const state = mkState({ entry: { name: "合成条目", kind: "tts", bindings, defaults: {} }, params: { text: "稿子" }, graph });
	await runPrepare(state, ["merge-params", "tts-param-defaults", "tts-param-direct"]);
	eq(state.baseParams.temperature, 0.8, "绑定缺值 ⇒ 图内字面值仍作兜底（t46 的四档顺序不变）");
	eqJson(state.ttsParamFilled, ["temperature"], "默认值注入照常记账（直注没有把它挤掉）");
	eq(state.ttsParamDirectives, undefined, "默认表补出来的值不直注（只有显式 params 才写图）");
}

/* ---------- §4 随包示例 workflows/f5-tts.json：绑定让路 / 解绑才直注 / 磁盘字节不变 ---------- */
const F5_REL = join("workflows", "f5-tts.json");
const f5BytesBefore = readFileSync(join(ROOT, F5_REL));
{
	const f5 = JSON.parse(f5BytesBefore.toString("utf8"));
	const f5Bindings = autoBind(f5, "tts");
	ok(f5Bindings.some((row) => row.ph === "max_chars_per_chunk"), "随包 F5 示例的两个数值旋钮已被 R19（t46）自动绑定 ⇒ 默认情况走绑定那条路");
	ok(f5Bindings.some((row) => row.ph === "temperature"), "同上：temperature 也绑上了");
	const state = mkState({ entry: { name: "f5-tts", kind: "tts", bindings: f5Bindings, defaults: {} }, params: { text: "稿子", max_chars_per_chunk: 700, temperature: 1.6 }, graph: structuredClone(f5) });
	await runPrepare(state, ["merge-params", "tts-param-defaults", "tts-param-direct"]);
	eq(state.ttsParamDirectives, undefined, "两个旋钮都绑着 ⇒ 直注整条跳过（不会先写图再被绑定覆盖）");
	const injected = injectPlaceholders(structuredClone(state.graph), state.baseParams, new Set());
	applyBindings(injected, f5Bindings, state.baseParams);
	const boundMax = f5Bindings.find((row) => row.ph === "max_chars_per_chunk");
	const boundTemp = f5Bindings.find((row) => row.ph === "temperature");
	eq(injected[boundMax.node].inputs[boundMax.input], 700, "提交体里 max_chars_per_chunk 是调用方显式提交的 700（绑定那条路写进去）");
	eq(injected[boundTemp.node].inputs[boundTemp.input], 1.6, "提交体里 temperature 是 1.6（同上）");
	eq(countOf(JSON.stringify(injected), /dsh_tts_param_written/g, "标记计数"), 0, "走绑定的提交体里不含任何直注标记（两条路可区分）");
	// 用户在面板上把这条绑定删掉 ⇒ 同一个键改由直注生效
	const unbound = f5Bindings.filter((row) => row.ph !== "max_chars_per_chunk");
	const state2 = mkState({ entry: { name: "f5-tts", kind: "tts", bindings: unbound, defaults: {} }, params: { text: "稿子", max_chars_per_chunk: 900, temperature: 1.6 }, graph: structuredClone(f5) });
	await runPrepare(state2, ["merge-params", "tts-param-defaults", "tts-param-direct"]);
	ok(Array.isArray(state2.ttsParamDirectives) && state2.ttsParamDirectives.length === 1 && state2.ttsParamDirectives[0].endsWith("max_chars_per_chunk=900"), "解绑之后同一个键由直注写进图（这就是用户报的「并不能传递参数」的修法）");
	eq(state2.ttsParamDirectSkipped, undefined, "写成了 ⇒ 不点名");
	const injected2 = injectPlaceholders(structuredClone(state2.graph), state2.baseParams, new Set());
	applyBindings(injected2, unbound, state2.baseParams);
	eq(injected2[boundMax.node].inputs[boundMax.input], 900, "提交给 ComfyUI 的图里这个输入确实是 900（不是只停在参数层）");
	eq(injected2[boundMax.node].inputs[`dsh_tts_param_written:max_chars_per_chunk`], 900, "这条落点带直注标记（面板/回执要如实交代时能查到）");
	eq(injected2[boundTemp.node].inputs[boundTemp.input], 1.6, "同时提交的另一个键仍走绑定那条路（同一次运行两条路并存、互不覆盖）");
	eq(countOf(JSON.stringify(injected2), /dsh_tts_param_written/g, "标记计数"), 1, "只有解绑那条键带标记（标记不会传染）");
	// 「只作用于这次运行」的反证：随包文件与再读一次的图都没变
	eq(readFileSync(join(ROOT, F5_REL)).equals(f5BytesBefore), true, "跑完之后随包 workflows/f5-tts.json 逐字节不变（写的是运行时副本，不是文件）");
	ok(f5BytesBefore.toString("utf8").includes('"max_chars_per_chunk": 400'), "作者在这个示例里写的字面值 400 原样在盘上（运行期覆盖过它，盘上没动）");
	eqJson(JSON.parse(readFileSync(join(ROOT, F5_REL), "utf8")), JSON.parse(f5BytesBefore.toString("utf8")), "再读一次与进链前完全一致（graphOf / loadWorkflow 每次都重新解析 ⇒ 写副本不会污染 store）");
}

/* ---------- §5 真 store 只读：期望从图现算，条目名一个都不钉 ---------- */
{
	const indexPath = join(ROOT, "store", "index.json");
	const indexBefore = readFileSync(indexPath);
	const indexStat = statSync(indexPath);
	const realStore = createWorkflowStore(join(ROOT, "store"), { log: quietLog });
	const metas = realStore.list().filter((meta) => meta.kind === "tts");
	ok(metas.length >= 1, "真 store 里至少有一条 tts 条目（这条只断存在性，不断名字）");
	let sawDirect = 0;
	let sawBoundOnly = 0;
	for (const meta of metas) {
		const graph = realStore.graphOf(meta.name);
		const graphBefore = structuredClone(graph);
		const params = { text: "测试文稿。", temperature: 1.23, top_p: 0.42, Happy: 0.3, max_chars_per_chunk: 777 };
		const state = mkState({ entry: structuredClone(meta), params, graph });
		await runPrepare(state, ["merge-params", "tts-param-defaults", "tts-param-direct"]);
		// 模型侧：同样从真图现算一遍期望（自洽等式，不查快照表、不钉条目名）
		const model = structuredClone(graphBefore);
		const directives = directTtsParams(params, meta.bindings);
		const modelResult = applyTtsParamDirectives(model, directives);
		eqJson(JSON.stringify(state.graph), JSON.stringify(model), `真 store 条目 ${meta.name}：直注结果与「按图现算」的模型逐字节一致（期望不是抄来的）`);
		eqJson(state.ttsParamDirectSkipped ?? [], Object.keys(directives).filter((key) => !modelResult.written.some((row) => row.key === key)), `真 store 条目 ${meta.name}：没写成的键如实点名`);
		if (modelResult.count > 0) sawDirect++;
		else sawBoundOnly++;
		// 零回写：再读一次 store，与进链前一致
		eq(JSON.stringify(realStore.graphOf(meta.name)), JSON.stringify(graphBefore), `真 store 条目 ${meta.name} 跑完之后 graphOf 再读与进链前逐字节一致（没写盘）`);
		eqJson(realStore.list().find((row) => row.name === meta.name).defaults ?? {}, meta.defaults ?? {}, `真 store 条目 ${meta.name} 的 defaults 没被改动（不改写 API 默认设置）`);
		for (const key of Object.keys(params)) {
			if (key === "text") continue;
			for (const nodeId of Object.keys(graphBefore)) {
				const inputs = graphBefore[nodeId]?.inputs;
				if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs) || !Object.hasOwn(inputs, key)) continue;
				const current = inputs[key];
				if (typeof current !== "number" || !Number.isFinite(current)) eq(state.graph[nodeId].inputs[key], current, `真 store ${meta.name} #${nodeId}.${key} 当前不是有限数 ⇒ 不动`);
			}
		}
	}
	ok(sawDirect + sawBoundOnly === metas.length, "每条 tts 条目都被检查过（要么直注写了东西、要么 13 键全绑着）");
	const indexAfter = readFileSync(indexPath);
	eq(indexAfter.equals(indexBefore), true, "跑完真 store 之后 store/index.json 字节不变（本套件对它只读）");
	eq(statSync(indexPath).size, indexStat.size, "store/index.json 大小不变");
	eq(statSync(indexPath).mtimeMs, indexStat.mtimeMs, "store/index.json mtime 不变（连 touch 都没有）");
	eq(readFileSync(join(ROOT, F5_REL)).equals(f5BytesBefore), true, "workflows/f5-tts.json 仍然逐字节不变");
}

/* ---------- §6 一份口径一处家：note 文案与 runtime 的挂载点 ---------- */
eq(ttsParamDirectNote([], []), "", "没事可说 ⇒ 空串（调用方按非空才挂字段，0.6.5 的回执因此字节不变）");
eq(ttsParamDirectNote(["#1.temperature=1.4"], []), "本次按参数名直接写进工作流：#1.temperature=1.4（只作用于这一批语音，条目与全局设置都没被改动）", "写成的文案：明确「按参数名直注」与「只作用于这批」");
eq(ttsParamDirectNote([], ["top_k"]), "你提交的参数在这份工作流里找不到可写的同名输入：top_k —— 要在面板里把该参数绑定到对应节点输入才会起作用", "没写成的文案：点名键名 + 给出下一步");
eq(ttsParamDirectNote(["#1.temperature=1.4"], ["top_k"]), "本次按参数名直接写进工作流：#1.temperature=1.4（只作用于这一批语音，条目与全局设置都没被改动）；你提交的参数在这份工作流里找不到可写的同名输入：top_k —— 要在面板里把该参数绑定到对应节点输入才会起作用", "两段都在时用「；」连（同 previewDropNote 的拼接口径）");
eq(countOf(rtSrc, /function ttsParamDirectNote/g, "note 只有一处定义"), 1, "note 文案全仓只有一份实现（t14 立下的「一份口径一处家」）");
ok(rtSrc.includes("export function ttsParamDirectNote("), "note 函数导出，测试与调用方共用它");
eq(countOf(rtSrc, /result\.ttsParamDirect = /g, "result 字段挂载点"), 1, "result.ttsParamDirect 只挂一处（不会两处各挂一份）");
eq(countOf(rtSrc, /result\.ttsParamDirectSkipped = /g, "result 字段挂载点"), 1, "result.ttsParamDirectSkipped 只挂一处");
eq(countOf(rtSrc, /result\.ttsParamNote = /g, "result 字段挂载点"), 1, "result.ttsParamNote 只挂一处");
ok(rtSrc.includes("if (Array.isArray(state.ttsParamDirectives) && state.ttsParamDirectives.length > 0) {"), "写空数组不挂字段 ⇒ 无直注时 result 的键集与 0.6.5 相同");
ok(rtSrc.includes("if (Array.isArray(state.ttsParamDirectSkipped) && state.ttsParamDirectSkipped.length > 0) {"), "skipped 同样非空才挂");
ok(rtSrc.includes("const ttsParamNote = ttsParamDirectNote(state.ttsParamDirectives ?? [], state.ttsParamDirectSkipped ?? []);"), "note 从 state 现算（不缓存、不跨运行残留）");
ok(rtSrc.includes("const directives = directTtsParams(state.params, state.entry?.bindings);"), "直注只吃 state.params（显式那条路），不读 entry.defaults");
ok(rtSrc.includes("const applied = applyTtsParamDirectives(state.graph, directives);"), "写的是 state.graph（运行时副本），不是 store 里的对象");
ok(/state\.ttsParamDirectives = applied\.written\.map\(\(row\) => `#\$\{row\.node\}\.\$\{row\.key\}=\$\{row\.value\}`\);/.test(rtSrc), "回执行由 written 现造（节点号 + 输入名 + 值，用户能在自己的图里核对）");
ok(rtSrc.includes("const skipped = Object.keys(directives).filter((key) => !landed.has(key));"), "部分写成的那半也要点名（不许只报写成的）");
const attemptRegion = sliceInner(rtSrc, "const RUN_ATTEMPT_STEPS = [", "\n];", "attempt 链整块");
ok(/const injected = injectPlaceholders\(structuredClone\(graph\), fullParams, seen\);/.test(attemptRegion), "attempt 链第一棒对 structuredClone(graph) 注占位符 ⇒ 准备期写进 state.graph 的值会随克隆进提交体");
	ok(attemptRegion.indexOf('"inject-placeholders"') < attemptRegion.indexOf('"apply-bindings"'), "inject-placeholders 排在 apply-bindings 之前（直注的值不会被占位符那一步抹掉）");
	ok(
		/applyBindings\(\s*injected,\s*withRequiredEditSizeBindings\(injected, kind, entry\.bindings \?\? \[\]\),\s*fullParams\)/.test(attemptRegion),
		"绑定那条路写在 injected 上（与直注互不覆盖，两条路各写各的落点）；0.9.8 需求①起那份绑定先过一次强制宽高合并 —— 条目本来就带宽高行时 withRequiredEditSizeBindings 原样返回同一引用，落点没变",
	);

/* ---------- §7 index.js 的说明与可见面边界 ---------- */
const formAt = idxSrc.indexOf(`name: "comfy_tts_form"`);
ok(formAt > 0, "index.js 里有 comfy_tts_form 这个工具");
const paramsAt = idxSrc.indexOf("parameters: {", formAt);
const descSlice = idxSrc.slice(formAt, paramsAt > 0 ? paramsAt : formAt + 20000);
ok(descSlice.includes("estimate a sensible max_chars_per_chunk yourself from the length of `text`"), "0.6.3 的英文原句仍在（插件从不替你测算）");
ok(descSlice.includes("the plugin never measures or estimates it for you"), "同上：英文原句没被动过");
ok(descSlice.includes("Do NOT pass them unless the user asks for a parameter"), "同上：纪律「没提就别传」仍在");
ok(descSlice.includes("max_chars_per_chunk 250, max_text_tokens_per_segment 120, temperature 0.6, top_p 0.8, top_k 30, every emotion 0"), "同上：默认表原句仍在（英文）");
ok(descSlice.includes("comes back as a 400 naming that key"), "同上：坏键会被 400 点名的原句仍在");
ok(!descSlice.includes("The 勾选卡 submits no params of its own today"), "M1（0.9.0）：勾选卡「自己不传 params、只当容器」的旧说法已删除，不得回潮");
	ok(descSlice.includes("when that card submits, the client sends `params` verbatim as the POST /comfyui/tts/run body's `params` whenever the caller supplied any"), "M1（0.9.0）：新说法如实交代勾选卡会把调用方给的 params 原样转发（有就转，不是无条件构造）");
	ok(descSlice.includes("The form path itself (this tool's echo) is the lenient one"), "M1（0.9.0）：同段补了表单路（comfy_tts_form 回显）会经 sanitizeTtsParams 静默丢弃坏键的说法");
	ok(descSlice.includes("a non-whitelisted key or an out-of-range value is silently dropped instead of reported"), "M1（0.9.0）：静默丢弃的语义写清了（与 run 路的 400 点名形成对照）");
const glossAt = descSlice.indexOf("13 个参数各自的作用");
ok(glossAt > 0, "comfy_tts_form 描述里新增了一段「13 个参数各自的作用」");
const gloss = glossAt > 0 ? descSlice.slice(glossAt) : "";
ok(gloss.length > 300, `这段作用说明有实质内容（${gloss.length} 字符），不是塞一句话糊弄契约`);
for (const key of ALL_KEYS) ok(gloss.includes(key), `作用说明里逐个点名了 ${key}`);
for (const phrase of ["一次喂给引擎的字符上限", "每段上限", "采样温度", "候选", "情绪", "越大越明显"]) ok(gloss.includes(phrase), `作用说明里有「${phrase}」这类说法（模型据此才知道该参数是干什么的）`);
for (const phrase of ["只有用户提出", "没提就一个都别传", "默认", "条目", "这批语音", "不改写", "这个参数没写进去", "点名"]) ok(gloss.includes(phrase), `纪律里含「${phrase}」`);
ok(gloss.includes("只在用户") || gloss.includes("只有用户提出"), "纪律①：只在用户提出与该参数作用相符的要求时才传那一项");
ok(gloss.includes("这批语音"), "纪律③：只影响这一批语音");
ok(gloss.includes("settings.json") || gloss.includes("默认设置"), "纪律③：绝不改写条目 defaults、settings.json 或任何 API 默认设置");
const paramsInputDesc = sliceInner(idxSrc, "params: { type: \"object\"", " },", "comfy_tts_form 的 params 入参说明");
ok(paramsInputDesc.includes("白名单"), "params 入参说明讲明白只有白名单 13 键");
ok(paramsInputDesc.includes("400"), "params 入参说明里保留 400 与点名键名的说法（闸门在 /comfyui/tts/run，不在这里被绕过）");
ok(paramsInputDesc.includes("只作用于") || paramsInputDesc.includes("只影响"), "params 入参说明点明落点：只作用于这批语音，不改默认设置");
ok(idxSrc.includes("TTS 数值旋钮（13 键）"), "comfyui:parameters 段里加了 TTS 数值旋钮的纪律（模型在选参数前就该知道两条路）");
eq(countOf(idxSrc, /ttsParamNote/g, "index.js 里 ttsParamNote 的出现次数"), 2, "index.js 里没有第四段散文：ttsParamNote 只出现在那段解释注释的两处（都指向 result 字段），drawSummary 的 extras 里没有它（0.6.5 的槽位数钉必须原样绿）");
ok(idxSrc.includes("result.ttsParamDirect / ttsParamDirectSkipped / ttsParamNote"), "注释把可见面指向结构化字段：要在面板显示就读 result 字段");
ok(idxSrc.includes("client/index.js 不在本任务范围"), "注释写明显示那一跳属 client（elite 的文件），本腿刻意不做");
ok(idxSrc.includes("client/index.js 不在本任务范围"), "代码注释里写明可见面缺口的边界（面板显示属另一条腿，别悄悄越界）");
const extrasLine = sliceInner(idxSrc, "const extras = [pickNote, aspectNote,", "];", "drawSummary 的 extras 段");
	ok(extrasLine.startsWith("const extras = [pickNote, aspectNote, drawn, failed, previewNote, editNote, outpaintFactNote(value), upscaleFactNote(value), resizeFactNote(value), note, delivery, passthroughZhNote"), "extras 段的槽位与顺序逐字与 0.9.0 C1 之后、0.9.9 需求② 多一枚 upscaleFactNote、0.9.10 需求① 多一枚 resizeFactNote 的形态一致（非 TTS 与无直注的回执字节不变；outpaintFactNote 对非 outpaint、upscaleFactNote 对非 upscale、resizeFactNote 对无 resize* 字段的一发恒空串）");
ok(!extrasLine.includes("ttsParamNote") && !extrasLine.includes("ttsParamDirect"), "extras 段里没有 TTS 直注说明：TTS 不经 drawSummary 渲染（勾选卡提交），加进去只会把 0.6.5 的槽位数钉挤红");

/* ---------- §8 闸门没被绕过：越界与未知键仍然点名，直注不成为后门 ---------- */
{
	eq(validateTtsParams(undefined).ok, true, "不传 params 合法");
	eqJson(validateTtsParams(undefined).params, {}, "不传 ⇒ 空 params（不是 13 个默认值，别把默认表当作用户要求）");
	eqJson(validateTtsParams(null).params, {}, "null 同样当没传");
	const badUnknown = validateTtsParams({ width: 1024 });
	eq(badUnknown.ok, false, "未知键（image 侧的 width）仍然被拒：直注不是绕过闸门的后门");
	ok(typeof badUnknown.error === "string" && badUnknown.error.includes("width"), "错误文案点名那个键");
	const badRange = validateTtsParams({ temperature: 9 });
	eq(badRange.ok, false, "越界值仍然被拒");
	ok(typeof badRange.error === "string" && badRange.error.includes("temperature"), "越界文案点名键名并回显值");
	for (const key of ALL_KEYS) {
		const spec = TTS_PARAM_SPECS[key];
		eq(validateTtsParams({ [key]: spec.min }).ok, true, `${key} 取下界 ${fmt(spec.min)} 合法（直注表与闸门同一份边界）`);
		eq(validateTtsParams({ [key]: spec.max }).ok, true, `${key} 取上界 ${fmt(spec.max)} 合法`);
	}
	eqJson(validateTtsParams({ temperature: 0.5, Happy: 0 }).params, { temperature: 0.5, Happy: 0 }, "合法值原样通过（0 不被丢掉）");
	eqJson(sanitizeTtsParams({ temperature: 9, top_k: 30, bogus: 1 }).params ?? sanitizeTtsParams({ temperature: 9, top_k: 30, bogus: 1 }), { top_k: 30 }, "工具那条路的宽容第二道：坏键丢掉、好键留下");
}
ok(routeSrc.includes("const paramCheck = validateTtsParams("), "路由里的闸门仍在（/comfyui/tts/run 先校验再抢在飞槽位）");
ok(routeSrc.includes("ttsParams: paramCheck.params"), "校验过的 params 交给每一行 runRow（勾选卡那条矩阵路也吃到同一份校验）");
eq(countOf(routeSrc, /directTtsParams|applyTtsParamDirectives/g, "路由不写图"), 0, "路由里不做直注 ⇒ 写图只发生在 runtime 一处（不会两处各写一遍、值还不同）");
eq(countOf(rtSrc, /applyTtsParamDirectives/g, "写图的调用点"), 2, "runtime 里 applyTtsParamDirectives 只有两处：定义（:2147 附近）与 tts-param-direct 步的调用 ⇒ 写图入口只有一个 step，没有第二处偷偷写图");

/* ---------- §9 提交体对拍 + 非 tts kind 逐字节不动 ---------- */
{
	const graph = synthGraph();
	const state = mkState({ entry: { name: "合成条目", kind: "tts", bindings: BIND_TEXT_VOICE, defaults: {} }, params: { text: "稿子", temperature: 1.7, Happy: 0.3 }, graph });
	await runPrepare(state, ["merge-params", "tts-param-defaults", "tts-param-direct"]);
	const beforeAttempt = JSON.stringify(state.graph);
	const injected = injectPlaceholders(structuredClone(state.graph), state.baseParams, new Set());
	applyBindings(injected, BIND_TEXT_VOICE, state.baseParams);
	eq(injected["1"].inputs.temperature, 1.7, "提交给 ComfyUI 的图里 #1.temperature 确实是 1.7（acceptance ①：值真的变了）");
	eq(injected["2"].inputs.temperature, 1.7, "同上 #2");
	eq(injected["3"].inputs.Happy, 0.3, "同上 #3.Happy（情绪权重也真的落到图上）");
	eqJson(injected["3"].inputs.temperature, ["1", 5], "接线的输入在提交体里仍是连线（拆线就不会发生）");
	eq(injected["1"].inputs["dsh_tts_param_written:temperature"], 1.7, "标记随图进提交体（事后从 /prompt 的 body 也能查出这条是谁写的）");
	eq(injected["1"].inputs.text, "稿子", "text 走占位符/绑定那条路（值仍填进去，与直注互不干扰）");
	eq(JSON.stringify(state.graph), beforeAttempt, "attempt 链不回改 state.graph：一次运行的直注不会被二次覆盖");
}
for (const kind of ["image", "edit", "outpaint", "video"]) {
	const graph = synthGraph();
	const before = JSON.stringify(graph);
	const state = mkState({ kind, entry: { name: "合成条目", kind, bindings: [], defaults: {} }, params: { prompt: "x", temperature: 1.5, top_p: 0.9 }, graph });
	await runPrepare(state, ["merge-params", "tts-param-defaults", "tts-param-direct", "aspect-ratio-slots"]);
	eq(JSON.stringify(graph), before, `kind=${kind} 的图逐字节不动（TTS 以外的 kind 完全不接触直注与默认值注入）`);
	eq(state.ttsParamDirectives, undefined, `kind=${kind} 不挂直注字段 ⇒ 回执与 0.6.5 一致`);
	eq(state.ttsParamFilled, undefined, `kind=${kind} 也不做 TTS 默认值注入（两条 TTS 专属路都不适用）`);
	eq(state.baseParams.temperature, 1.5, `kind=${kind} 的参数仍按 0.5.0 那条 merge-params 老路合并（本任务只加 TTS 的落点，不改参数合并语义）`);
}

/* ---------- §10 一个旋钮一次运行只有一个落点 ---------- */
{
	const graph = {
		"4": { class_type: "Sampler", inputs: { temperature: 0.9 } },
		"7": { class_type: "Engine", inputs: { temperature: ["4", 0], top_p: 0.7 } },
	};
	const bindings = [{ node: "7", input: "temperature", ph: "temperature" }];
	const state = mkState({ entry: { name: "合成条目", kind: "tts", bindings, defaults: {} }, params: { temperature: 1.5, top_p: 0.3 }, graph });
	await runPrepare(state, ["merge-params", "tts-param-defaults", "tts-param-direct"]);
	eqJson(state.ttsParamDirectives, ["#7.top_p=0.3"], "同名键：绑过的（#7.temperature，而且是接线）完全不碰，没绑的（top_p）由直注写");
	eqJson(graph["7"].inputs.temperature, ["4", 0], "接线的那条绑定输入在任何一条路上都不许被拆（值归上游节点管）");
	eq(graph["7"].inputs.top_p, 0.3, "未绑定但同名可写的输入由直注生效");
	const injected = injectPlaceholders(structuredClone(graph), state.baseParams, new Set());
	applyBindings(injected, bindings, state.baseParams);
	eq(injected["7"].inputs.top_p, 0.3, "提交体里 top_p 是直注写的 0.3");
	eq(countOf(JSON.stringify(injected), /dsh_tts_param_written/g, "标记计数"), 1, "这次运行只有一个落点 ⇒ 只有一个标记");
}

/* ---------- 收尾 ---------- */
if (failed > 0) {
	console.error(`verify-tts-param-direct: ${failed}/${checks} 条断言失败`);
	process.exitCode = 1;
} else {
	console.log(`verify-tts-param-direct: ${checks} checks passed（0.6.6 T17：TTS 参数按输入名直注 + 只吃显式 params + store 零写入 + 未写成如实点名）`);
}
