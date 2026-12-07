/*
 * 0.6.3 T13 (t38) — the TTS voice knobs the panel can now bind, made usable at run time.
 *
 * The user asked for a wider TTS binding surface: max_chars_per_chunk, max_text_tokens_per_segment,
 * temperature, top_p, top_k and the eight IndexTTSEmotionOptionsNode weights — and NOT the image-side
 * knobs (image / width / height / negative / margins / cfg / denoise). Their decision this round: the
 * plugin does no measuring or estimating of its own; it only widens what can be bound, and a caller who
 * names a parameter gets theirs while everybody else gets a documented default.
 *
 * Two halves, one table. (a) A run whose entry BINDS one of these placeholders but receives no value —
 * neither from the caller's params nor from entry.defaults — gets the default filled in, so the bound
 * knob stops being a placeholder applyBindings silently skips. (b) POST /comfyui/tts/run accepts an
 * optional `params` object, gated by the same whitelist: an off-list key or an out-of-range number is a
 * 400 that names the key, never a silent drop.
 *
 * The two gates that keep 0.6.x behaviour byte-identical, both pinned here: the BINDING gate (an entry
 * that binds none of these names — every example workflow, every text/voice/seed-only entry — gets
 * nothing injected, so workflows/f5-tts.json keeps its authored max_chars_per_chunk 400) and the KIND
 * gate (the step applies to kind=tts only; the wholesale baseParams re-merge that survives it is the
 * video stage-two step, which cannot be a TTS run).
 *
 * Pure unit test: no network, no ComfyUI, no child process, nothing written anywhere.
 *
 * 0.6.5 T14 (t46) adds the tier in the middle: auto-bind now claims all thirteen knobs at import
 * (lib/workflows.js R19), so a bound knob left unset must fall back to WHAT THE GRAPH SAYS before it
 * falls back to the table — otherwise auto-binding would quietly rewrite the author's settings on every
 * run (the F5 example's max_chars_per_chunk 400, the user's own 120 / 0.6 / 0.8 / 30). §3b pins the
 * four-tier ladder on the real graphs, and that the write-back through applyBindings is a no-op.
 *
 * 0.6.6 T17 (t53) adds the name-addressed path: an explicit param whose name no binding claims is
 * written straight into the runtime copy of the graph by input name (directTtsParams /
 * applyTtsParamDirectives / prepare step tts-param-direct). §11 here pins only the CROSSING — that the
 * two paths share one bindings list, so a knob never gets two landing spots in one run, and that the
 * 0.6.3 binding gate still injects nothing for an entry that binds nothing.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
	RUN_PREPARE_STEPS,
	TTS_EMOTION_KEYS,
	TTS_PARAM_DEFAULTS,
	TTS_PARAM_DIRECTIVES,
	TTS_PARAM_SPECS,
	applyTtsParamDirectives,
	directTtsParams,
	sanitizeTtsParams,
	ttsParamDefaultsFor,
	validateTtsParams,
} from "../lib/runtime.js";

import { applyBindings, autoBind } from "../lib/workflows.js";

let checks = 0;
const ok = (cond, what) => {
	checks += 1;
	assert.ok(cond, what);
};
const eq = (actual, expected, what) => {
	checks += 1;
	assert.equal(actual, expected, what);
};
const eqJson = (actual, expected, what) => {
	checks += 1;
	assert.deepEqual(actual, expected, what);
};
const read = (...parts) => readFileSync(fileURLToPath(new URL(`../${parts.join("/")}`, import.meta.url)), "utf8");

const FIVE_KEYS = ["max_chars_per_chunk", "max_text_tokens_per_segment", "temperature", "top_p", "top_k"];
const ALL_KEYS = [...FIVE_KEYS, ...TTS_EMOTION_KEYS];
const IMAGE_SIDE_KEYS = ["image", "width", "height", "negative", "left", "right", "top", "bottom", "cfg", "denoise", "steps", "text", "voice", "seed", "count", "aspect_ratio", "megapixel"];

/* ---------------------------------------------------------------- 1) one table, thirteen knobs
   键名权威 = 用户自己的条目 store/workflows/tts/index2.5-TTS.json（UnifiedTTSTextNode /
   IndexTTSEngineNode / IndexTTSEmotionOptionsNode 的 inputs 名），不是我们编的。 */
{
	eqJson(
		[...TTS_EMOTION_KEYS],
		["Happy", "Angry", "Sad", "Surprised", "Afraid", "Disgusted", "Calm", "Melancholic"],
		"八个情绪键名与 IndexTTSEmotionOptionsNode 的 inputs 完全一致（写错一个字母就是静默失效）",
	);
	eq(TTS_EMOTION_KEYS.length, 8, "情绪矩阵就是八项，不多不少");
	eqJson(Object.keys(TTS_PARAM_DEFAULTS), ALL_KEYS, "默认值表 = 五项 + 八项情绪，共 13 个键");
	eq(Object.keys(TTS_PARAM_DEFAULTS).length, 13, "13 个可绑定参数，与需求清单同数量");
	eq(Object.keys(TTS_PARAM_SPECS).join("|"), Object.keys(TTS_PARAM_DEFAULTS).join("|"), "白名单与默认表同一批键、同一个顺序：闸门与填值不可能漂移");

	/* 默认值逐键钉死（契约给的六项 + 八项 0） */
	const EXPECTED_DEFAULTS = {
		max_chars_per_chunk: 250,
		max_text_tokens_per_segment: 120,
		temperature: 0.6,
		top_p: 0.8,
		top_k: 30,
		Happy: 0,
		Angry: 0,
		Sad: 0,
		Surprised: 0,
		Afraid: 0,
		Disgusted: 0,
		Calm: 0,
		Melancholic: 0,
	};
	for (const key of ALL_KEYS) eq(TTS_PARAM_DEFAULTS[key], EXPECTED_DEFAULTS[key], `默认值 ${key} = ${EXPECTED_DEFAULTS[key]}`);

	/* 范围逐键钉死（HTTP 闸门的边界就是这些数） */
	eqJson(TTS_PARAM_SPECS.max_chars_per_chunk, { min: 50, max: 2000, integer: true }, "max_chars_per_chunk 50–2000 整数");
	eqJson(TTS_PARAM_SPECS.max_text_tokens_per_segment, { min: 20, max: 1000, integer: true }, "max_text_tokens_per_segment 20–1000 整数");
	eqJson(TTS_PARAM_SPECS.temperature, { min: 0, max: 2, integer: false }, "temperature 0–2");
	eqJson(TTS_PARAM_SPECS.top_p, { min: 0, max: 1, integer: false }, "top_p 0–1");
	eqJson(TTS_PARAM_SPECS.top_k, { min: 0, max: 200, integer: true }, "top_k 0–200 整数");
	for (const key of TTS_EMOTION_KEYS) eqJson(TTS_PARAM_SPECS[key], { min: 0, max: 1, integer: false }, `情绪 ${key} 0–1`);

	for (const key of IMAGE_SIDE_KEYS) {
		eq(TTS_PARAM_SPECS[key], undefined, `image 侧的 ${key} 绝不进 TTS 白名单（需求明确排除）`);
		eq(TTS_PARAM_DEFAULTS[key], undefined, `…默认表里也没有 ${key}`);
	}
	for (const key of ALL_KEYS) {
		const spec = TTS_PARAM_SPECS[key];
		const value = TTS_PARAM_DEFAULTS[key];
		ok(value >= spec.min && value <= spec.max, `默认值 ${key}=${value} 落在自己的闸门范围内（否则默认表会被自己 400）`);
		ok(!spec.integer || Number.isInteger(value), `…且 ${key} 满足整数要求`);
	}
	ok(Object.isFrozen(TTS_EMOTION_KEYS) && Object.isFrozen(TTS_PARAM_SPECS) && Object.isFrozen(TTS_PARAM_DEFAULTS), "三张表都是 frozen：谁都不能在运行时改这张表");
	for (const key of ALL_KEYS) ok(Object.isFrozen(TTS_PARAM_SPECS[key]), `${key} 的 spec 也 frozen`);
}

/* ---------------------------------------------------------------- 2) 绑定闸门 + 优先级（纯函数） */
{
	const allBindings = ALL_KEYS.map((ph) => ({ ph, node: 1, input: ph }));

	eqJson(ttsParamDefaultsFor(allBindings, {}), TTS_PARAM_DEFAULTS, "全绑 + 没人给值 ⇒ 十三项默认值全部注入");
	eqJson(ttsParamDefaultsFor([], {}), {}, "只绑了别的（空数组）⇒ 一个键都不注入");
	eqJson(ttsParamDefaultsFor(undefined, {}), {}, "entry.bindings 缺失 ⇒ 不注入（脏形状不炸）");
	eqJson(ttsParamDefaultsFor(null, {}), {}, "…null  likewise");
	eqJson(ttsParamDefaultsFor([null, "x", { node: 1 }, { ph: 5 }, { ph: "" }], {}), {}, "脏 binding 条目一律忽略，不抛异常也不注入");
	eqJson(
		ttsParamDefaultsFor([{ ph: "text", node: 3, input: "text" }, { ph: "voice", node: 3, input: "narrator_voice" }, { ph: "seed", node: 3, input: "seed" }], {}),
		{},
		"0.5.0 那种只绑 text/voice/seed 的旧条目 ⇒ 零注入，字节与 0.6.2 一致",
	);

	/* 显式 params 优先（given 里已有值 ⇒ 跳过） */
	const explicit = ttsParamDefaultsFor(allBindings, { max_chars_per_chunk: 800, temperature: 1.4 });
	eq(explicit.max_chars_per_chunk, undefined, "调用方给的 max_chars_per_chunk 不被默认值覆盖");
	eq(explicit.temperature, undefined, "…temperature likewise（显式与 entry.defaults 都走 baseParams，同一个优先级）");
	eq(Object.keys(explicit).length, 11, "…其余 11 项仍然填上");
	eq(explicit.max_text_tokens_per_segment, 120, "…填的是默认表里的值");

	/* entry.defaults 优先：merge-params 已经把它合进 baseParams，所以同一个 given 闸门就够 */
	const withEntryDefaults = ttsParamDefaultsFor(allBindings, { top_p: 0.95 });
	eq(withEntryDefaults.top_p, undefined, "entry.defaults 给过的 top_p 不覆盖（默认表排在最后）");

	eqJson(ttsParamDefaultsFor([{ ph: "max_chars_per_chunk", node: 3, input: "max_chars_per_chunk" }], {}), { max_chars_per_chunk: 250 }, "只绑一项 ⇒ 只注入那一项");
	eqJson(ttsParamDefaultsFor([{ ph: "Sad", node: 2, input: "Sad" }], {}), { Sad: 0 }, "只绑情绪键 ⇒ 只注入那个情绪");

	/* given 里显式 undefined 等于「没给」，仍要填 */
	eq(ttsParamDefaultsFor(allBindings, { max_text_tokens_per_segment: undefined }).max_text_tokens_per_segment, 120, "given 里是 undefined 视为没给值 ⇒ 仍然填默认值");
	/* given 给 0 是「给了值」，不能被当成没给 */
	eq(ttsParamDefaultsFor([{ ph: "Happy", node: 2, input: "Happy" }], { Happy: 1 }).Happy, undefined, "用户把情绪设成 1（非默认）时绝不覆盖 —— 0 与 falsy 不参与判断，用 undefined 判定");
	eq(ttsParamDefaultsFor([{ ph: "Sad", node: 2, input: "Sad" }], { Sad: 0 }).Sad, undefined, "…给了 0 同样是「给过」，不会被填第二遍");

	/* 大小写：情绪键名必须与节点 inputs 一模一样 */
	eqJson(ttsParamDefaultsFor([{ ph: "happy", node: 2, input: "happy" }], {}), {}, "小写 happy 不是 IndexTTSEmotionOptionsNode 的输入名 ⇒ 不注入（绑错名的人要在图里看见，不是被插件悄悄救）");

	eqJson(ttsParamDefaultsFor(allBindings, null), TTS_PARAM_DEFAULTS, "given 是 null ⇒ 脏形状容忍，按全填处理");
	eqJson(ttsParamDefaultsFor(allBindings, "nope"), TTS_PARAM_DEFAULTS, "given 是字符串 likewise");
}

/* ---------------------------------------------------------------- 3) prepare step：kind 隔离 + 真跑一遍 */
{
	const ids = RUN_PREPARE_STEPS.map((step) => step.id);
	eq(ids.filter((id) => id === "tts-param-defaults").length, 1, "填默认值的 step 在 RUN_PREPARE_STEPS 里只有一份");
	const at = ids.indexOf("tts-param-defaults");
	const mergeAt = ids.indexOf("merge-params");
	ok(mergeAt >= 0 && at > mergeAt, "它在 merge-params 之后：baseParams（= entry.defaults + 显式 params）已经合好，优先级由构造保证");
	ok(at > ids.indexOf("tts-voice-autobind") && at > ids.indexOf("tts-seed-rotation"), "…也在 voice/seed 自动绑之后：注入时看得到内存里补出来的绑定");
	ok(at < ids.indexOf("draw-count-and-landing"), "…在落盘/重抽数之前，baseParams 之后没人再整体重算它");
	eq(new Set(ids).size, ids.length, "step id 全不重复");

	const step = RUN_PREPARE_STEPS[at];
	eq(step.applies({ kind: "tts" }), true, "kind=tts 才跑");
	for (const kind of ["image", "edit", "outpaint", "video"]) eq(step.applies({ kind }), false, `kind=${kind} 不跑（其它 kind 的图与参数逐字节不变）`);
	eq(step.applies({}), false, "state 里连 kind 都没有 ⇒ 不跑（不抛异常）");

	/* 真跑：先过真实的 merge-params，再过这一步 ⇒ 两条优先级都在真实代码路径上 */
	const merge = RUN_PREPARE_STEPS[mergeAt];
	const state = {
		kind: "tts",
		entry: { name: "index2.5-TTS", kind: "tts", defaults: { temperature: 1.4, top_p: 0.95 }, bindings: ALL_KEYS.map((ph) => ({ ph, node: 2, input: ph })) },
		params: { max_chars_per_chunk: 800, text: "要念的话", voice: "voices_examples/中-女性-高.wav", count: 1, seed: 7 },
	};
	await merge.run(state);
	await step.run(state);
	eq(state.baseParams.max_chars_per_chunk, 800, "显式 params 赢过默认表（真 merge-params + 真填值 step）");
	eq(state.baseParams.temperature, 1.4, "entry.defaults 赢过默认表");
	eq(state.baseParams.top_p, 0.95, "…top_p likewise");
	eq(state.baseParams.max_text_tokens_per_segment, 120, "没给值的绑定参数补上默认值");
	eq(state.baseParams.top_k, 30, "…top_k");
	for (const key of TTS_EMOTION_KEYS) eq(state.baseParams[key], 0, `…情绪 ${key} 补 0`);
	eq(state.baseParams.text, "要念的话", "行身份参数 text 完全不受影响");
	eq(state.baseParams.seed, 7, "…seed likewise");
	eqJson(state.ttsParamFilled, ALL_KEYS.filter((k) => k !== "max_chars_per_chunk" && k !== "temperature" && k !== "top_p"), "state.ttsParamFilled 只说真正被补的键（回执要能看出来插件补了什么）");

	/* 幂等：再跑一遍不补第二遍 */
	const before = JSON.stringify(state.baseParams);
	await step.run(state);
	eq(JSON.stringify(state.baseParams), before, "同一个 state 跑第二次不改变任何值（幂等，重试/复用图都安全）");

	/* 未绑定 ⇒ 一个键都不加，baseParams 逐字节不变 */
	const legacy = {
		kind: "tts",
		entry: { name: "old-entry", kind: "tts", bindings: [{ ph: "text", node: 3, input: "text" }, { ph: "seed", node: 3, input: "seed" }] },
		params: { text: "旧条目", seed: 3 },
	};
	await merge.run(legacy);
	const legacyBefore = JSON.stringify(legacy.baseParams);
	await step.run(legacy);
	eq(JSON.stringify(legacy.baseParams), legacyBefore, "只绑 text/seed 的旧条目 ⇒ baseParams 逐字节不变");
	eq(legacy.ttsParamFilled, undefined, "…连状态键都不挂（没有补东西就什么都不说）");

	/* 只绑一部分：情绪矩阵里绑两项 */
	const partial = {
		kind: "tts",
		entry: { name: "partial", kind: "tts", bindings: [{ ph: "Happy", node: 2, input: "Happy" }, { ph: "Calm", node: 2, input: "Calm" }] },
		params: {},
	};
	await merge.run(partial);
	await step.run(partial);
	eqJson(partial.baseParams, { Happy: 0, Calm: 0 }, "只绑情绪矩阵里的两项 ⇒ 只补那两项，其余 11 项不出现");
	eqJson(partial.ttsParamFilled, ["Happy", "Calm"], "…ttsParamFilled 也只有这两项");

	/* 脏 entry：没有 bindings / entry 整个缺失也不炸 */
	const dirty = { kind: "tts", entry: {}, params: {} };
	await merge.run(dirty);
	await step.run(dirty);
	eqJson(dirty.baseParams, {}, "entry 里既没 bindings 也没 defaults ⇒ 空 baseParams，不抛异常");

	/* 这一步整体重算 baseParams 的只有一处（video 的二采），TTS 拿不到那种写法 */
	const runtimeSrc = read("lib", "runtime.js");
	eq((runtimeSrc.match(/state\.baseParams = /g) ?? []).length, 2, "给 baseParams 整体赋值的写法全文件只有两处：merge-params 与二采那一步");
	ok(runtimeSrc.includes("state.baseParams = baseParams;"), "其中一处就是 merge-params（entry.defaults + 显式 params 合出来的那份）");
	ok(runtimeSrc.includes("state.baseParams = { ...(entry.defaults ?? {}), ...stripUndefined(state.params) };"), "另一处是二采的整体重算（本轮没动它）");
	const stage2At = runtimeSrc.indexOf('id: "two-pass-stage2-source"');
	ok(stage2At > 0, "二采那一步还在（本轮没动它）");
	const stage2Slice = runtimeSrc.slice(stage2At, stage2At + 700);
	ok(/applies: \(state\) => state\.kind === "video"/.test(stage2Slice), "…它锁死 kind=video：TTS 运行不可能走到那个会整体重算 baseParams 的地方");
	ok(stage2Slice.includes("state.baseParams = { ...(entry.defaults ?? {}), ...stripUndefined(state.params) };"), "…而那处整体重算确实在这个 video-only 的 step 里（TTS 段之后没有任何 step 会把补好的值抹掉）");
	ok(runtimeSrc.indexOf("state.ttsSeedBase") < runtimeSrc.indexOf('id: "tts-param-defaults"'), "填值 step 排在 seed 轮换 step 之后（同一批 TTS 段里读起来是顺序的）");
	ok(runtimeSrc.includes("Object.assign(state.baseParams, filled);"), "补值用的是 Object.assign（只加键，不整体替换 ⇒ 已有的行参数结构不动）");
	eq((runtimeSrc.match(/Object\.assign\(state\.baseParams, filled\);/g) ?? []).length, 1, "…且只有一处");
}

/* ---------------------------------------------------------------- 3b) 0.6.5 T14：绑定后没人给值 ⇒ 先落到图里作者写的值
   R19 会在导入时把这十三个输入自动绑上（tests/verify-tts-autobind.mjs）。如果这一步仍然直接落默认表，
   「自动绑定」就等于把作者的设定改了 —— 那恰恰是自动绑定最不该做的事。这一节全部用真图现算期望。 */
{
	const ids = RUN_PREPARE_STEPS.map((s) => s.id);
	const merge = RUN_PREPARE_STEPS[ids.indexOf("merge-params")];
	const step = RUN_PREPARE_STEPS[ids.indexOf("tts-param-defaults")];
	const f5 = JSON.parse(read("workflows", "f5-tts.json"));
	const user = JSON.parse(read("store", "workflows", "tts", "index2.5-TTS.json"));
	const f5Bound = autoBind(f5, "tts");
	const userBound = autoBind(user, "tts");

	/* 先立对照：这张图的 max_chars_per_chunk 与默认表不同 ⇒ 补出 400 才说明中间那档真的在起作用 */
	eq(TTS_PARAM_DEFAULTS.max_chars_per_chunk, 250, "默认表里 max_chars_per_chunk 是 250（对照值）");
	eq(f5["2"].inputs.max_chars_per_chunk, 400, "…而随包 F5 示例的作者是 400（t2 起就钉着的分块设定）");
	const f5State = { kind: "tts", entry: { name: "f5-tts", kind: "tts", bindings: f5Bound }, params: { text: "สวัสดีครับ", voice: "voices_examples/泰-女性-低.wav", seed: 1 }, graph: f5 };
	await merge.run(f5State);
	await step.run(f5State);
	eq(f5State.baseParams.max_chars_per_chunk, 400, "绑了名、没人给值 ⇒ 补图里的 400，不是默认表的 250（自动绑定不会把作者的分块设定改掉）");
	eq(f5State.baseParams.temperature, 0.6, "…#8.temperature 补的是作者的 0.6（这一档与默认表同值，所以只有 400 那条能分辨来源）");
	eqJson(f5State.ttsParamFilled, ["max_chars_per_chunk", "temperature"], "…只补条目真绑了的两个键，text/voice/seed 不补（那是行身份参数）");

	/* 写回必须是 no-op：绑定 + 补值 + applyBindings 之后，那两个输入与原件逐字节相同 */
	const written = structuredClone(f5);
	applyBindings(written, f5Bound, f5State.baseParams);
	eq(written["2"].inputs.max_chars_per_chunk, 400, "…applyBindings 把补出来的 400 写回 #2.max_chars_per_chunk：写的是同一个值，图等于没动");
	eq(written["8"].inputs.temperature, 0.6, "…temperature  likewise（0.6 → 0.6）");
	ok(written["8"].inputs.nfe_step === f5["8"].inputs.nfe_step && written["8"].inputs.cfg_strength === f5["8"].inputs.cfg_strength, "…没绑的引擎参数（nfe_step / cfg_strength）压根不在 params 里，applyBindings 也碰不到");

	/* 用户自己的条目：十三个键逐个等于图里当前的字面值（自洽等式 ⇒ store 漂移也不会假绿） */
	const userState = { kind: "tts", entry: { name: "index2.5-TTS", kind: "tts", bindings: userBound }, params: { text: "念一句", voice: "voices_examples/中-女性-高.wav", seed: 2 }, graph: user };
	await merge.run(userState);
	await step.run(userState);
	for (const ph of ALL_KEYS) {
		const binding = userBound.find((b) => b.ph === ph);
		ok(binding !== undefined, `用户条目里 ${ph} 被 R19 自动绑上了（不用在面板里手点十三次）`);
		eq(userState.baseParams[ph], user[binding.node].inputs[binding.input], `${ph}：补的值就是图里 ${binding.node}.${binding.input} 当前的字面值（不是抄来的数）`);
	}

	/* 没有字面值的三种情形：悬空绑定 / 整字段占位符 / 没有图 —— 前两种落默认表，第三种保持 0.6.3 的老行为 */
	const dangling = { kind: "tts", entry: { name: "dangling", kind: "tts", bindings: [{ ph: "max_chars_per_chunk", node: "999", input: "max_chars_per_chunk" }] }, params: {}, graph: f5 };
	await merge.run(dangling);
	await step.run(dangling);
	eq(dangling.baseParams.max_chars_per_chunk, TTS_PARAM_DEFAULTS.max_chars_per_chunk, "绑定悬空（图里没这个节点）⇒ 落默认表；applyBindings 也写不到那里去，不会凭空加键");
	const placeholder = structuredClone(f5);
	placeholder["8"].inputs.temperature = "{{temperature}}";
	const phState = { kind: "tts", entry: { name: "ph", kind: "tts", bindings: [{ ph: "temperature", node: "8", input: "temperature" }] }, params: {}, graph: placeholder };
	await merge.run(phState);
	await step.run(phState);
	eq(phState.baseParams.temperature, TTS_PARAM_DEFAULTS.temperature, "输入里是整字段占位符 {{temperature}} ⇒ 没有字面值，落默认表（这正是 0.6.3 T13 要修的那个情形）");
	eqJson(ttsParamDefaultsFor([{ ph: "top_k", node: "8", input: "top_k" }], {}), { top_k: TTS_PARAM_DEFAULTS.top_k }, "两参调用（省略 graph）⇒ 一律默认表：0.6.3 的老行为对既有调用方一字不变");
	eqJson(ttsParamDefaultsFor([{ ph: "top_k", node: "8", input: "top_k" }], {}, null), { top_k: TTS_PARAM_DEFAULTS.top_k }, "…显式传 null 同理");

	/* 连线的输入：跳过注入，绝不拿默认值去盖一条作者接好的线 */
	const wired = structuredClone(f5);
	wired["8"].inputs.temperature = ["7", 0];
	const wiredState = { kind: "tts", entry: { name: "wired", kind: "tts", bindings: [{ ph: "temperature", node: "8", input: "temperature" }] }, params: {}, graph: wired };
	await merge.run(wiredState);
	await step.run(wiredState);
	eq(wiredState.baseParams.temperature, undefined, "绑定目标被连线 ⇒ 不注入任何值（默认表盖掉连线就是改图，插件不干这事）");
	ok(wiredState.ttsParamFilled === undefined, "…也没东西可补 ⇒ 连状态键都不挂（回执不会说「插件补了 temperature」）");

	/* 上面两档仍然压过图内字面值：调用方的 params、条目的 entry.defaults */
	const explicit = { kind: "tts", entry: { name: "f5-tts", kind: "tts", bindings: f5Bound }, params: { max_chars_per_chunk: 800, text: "念", voice: "v/a.wav", seed: 3 }, graph: f5 };
	await merge.run(explicit);
	await step.run(explicit);
	eq(explicit.baseParams.max_chars_per_chunk, 800, "调用方显式给的 params 压过图里的 400（用户/模型点名要的就是他的）");
	ok(!explicit.ttsParamFilled.includes("max_chars_per_chunk"), "…这条不算「插件补的」（ttsParamFilled 要能如实反映来源）");
	const defState = { kind: "tts", entry: { name: "f5-tts", kind: "tts", defaults: { temperature: 1.4 }, bindings: f5Bound }, params: { text: "念", voice: "v/a.wav", seed: 4 }, graph: f5 };
	await merge.run(defState);
	await step.run(defState);
	eq(defState.baseParams.temperature, 1.4, "条目的 entry.defaults 压过图里的 0.6（面板里设的默认值优先于导出值）");
	eq(defState.baseParams.max_chars_per_chunk, 400, "…defaults 没提的那一项仍然落到图里的 400（两档之间不互相顶）");

	/* 作者填的越界值照用；同一个值从 params 递进来就是 400 —— 闸门只管调用方 */
	const wild = structuredClone(f5);
	wild["2"].inputs.max_chars_per_chunk = 99999;
	const wildState = { kind: "tts", entry: { name: "wild", kind: "tts", bindings: [{ ph: "max_chars_per_chunk", node: "2", input: "max_chars_per_chunk" }] }, params: {}, graph: wild };
	await merge.run(wildState);
	await step.run(wildState);
	eq(wildState.baseParams.max_chars_per_chunk, 99999, "作者 widget 里的越界值照用不夹（那是他的图，插件不擅自改他的设定）");
	const wildCall = validateTtsParams({ max_chars_per_chunk: 99999 });
	eq(wildCall.ok, false, "…但同一个 99999 从 params 递进来就是非法（闸门只管调用方，不管作者的图）");
	ok(typeof wildCall.error === "string" && wildCall.error.includes("max_chars_per_chunk"), "…错误文案点名是哪个键");
}

/* ---------------------------------------------------------------- 4) POST /comfyui/tts/run 的 params 闸门 */
{
	eqJson(validateTtsParams(undefined), { ok: true, params: {} }, "不传 params ⇒ 合法的空集（全部走默认值：本轮的产品决定就是插件不替你算）");
	eqJson(validateTtsParams(null), { ok: true, params: {} }, "显式 null 同样等于不传");
	eqJson(validateTtsParams({}), { ok: true, params: {} }, "空对象 likewise");

	for (const bad of ["0.6", 42, true, [], ["temperature"]]) {
		const res = validateTtsParams(bad);
		eq(res.ok, false, `${JSON.stringify(bad)} 不是 params 对象 ⇒ 400`);
		ok(String(res.error).includes("params 必须是对象"), "…文案说的是「params 必须是对象」，不是某键不合法");
	}

	/* 合法：逐键、含边界 */
	for (const [key, value] of [
		["max_chars_per_chunk", 50], ["max_chars_per_chunk", 250], ["max_chars_per_chunk", 2000],
		["max_text_tokens_per_segment", 20], ["max_text_tokens_per_segment", 120], ["max_text_tokens_per_segment", 1000],
		["temperature", 0], ["temperature", 0.6], ["temperature", 2],
		["top_p", 0], ["top_p", 0.8], ["top_p", 1],
		["top_k", 0], ["top_k", 30], ["top_k", 200],
	]) {
		const res = validateTtsParams({ [key]: value });
		eq(res.ok, true, `${key}=${value} 合法（含边界）`);
		eq(res.params[key], value, `…原样透传 ${key}=${value}`);
	}
	for (const key of TTS_EMOTION_KEYS) {
		for (const value of [0, 0.5, 1]) {
			const res = validateTtsParams({ [key]: value });
			eq(res.ok, true, `情绪 ${key}=${value} 合法（0–1）`);
			eq(res.params[key], value, `…${key} 透传`);
		}
	}
	const all = validateTtsParams(Object.fromEntries(ALL_KEYS.map((key) => [key, TTS_PARAM_DEFAULTS[key]])));
	eq(all.ok, true, "十三项一起给 ⇒ 全合法");
	eq(Object.keys(all.params).length, 13, "…十三项全部进入 params");

	/* 非法：越界 / 非整数 / 负数 / 字符串 / NaN */
	const reject = (input, why) => {
		const res = validateTtsParams(input);
		eq(res.ok, false, `${JSON.stringify(input)} ⇒ 400（${why}）`);
		return res.error;
	};
	for (const [key, value] of [
		["max_chars_per_chunk", 49], ["max_chars_per_chunk", 2001], ["max_chars_per_chunk", 250.5], ["max_chars_per_chunk", "250"], ["max_chars_per_chunk", -10], ["max_chars_per_chunk", NaN], ["max_chars_per_chunk", Infinity],
		["max_text_tokens_per_segment", 19], ["max_text_tokens_per_segment", 1001], ["max_text_tokens_per_segment", 120.5], ["max_text_tokens_per_segment", "120"], ["max_text_tokens_per_segment", -1],
		["temperature", -0.1], ["temperature", 2.1], ["temperature", "0.6"], ["temperature", null],
		["top_p", -0.01], ["top_p", 1.01], ["top_p", "high"],
		["top_k", -1], ["top_k", 201], ["top_k", 30.5], ["top_k", "30"],
	]) {
		const error = reject({ [key]: value }, `${key}=${value}`);
		ok(error.includes(key), `…错误文案点名 ${key}`);
		ok(/50–2000|20–1000|0–2|0–1|0–200/.test(error), "…文案把范围写在脸上（调用方不必去读源码就知道该改什么）");
	}
	for (const key of TTS_EMOTION_KEYS) {
		for (const value of [-0.5, 1.5, "0.5"]) {
			const error = reject({ [key]: value }, `${key}=${value}`);
			ok(error.includes(key), `…${key} 的错误点名了键名`);
			ok(error.includes("0–1"), `…${key} 的文案带上 0–1`);
		}
	}

	/* 非白名单键：点名 + 把可用键列出来，绝不静默丢弃 */
	for (const key of ["width", "height", "negative", "left", "right", "top", "bottom", "cfg", "denoise", "steps", "text", "voice", "seed", "count", "aspect_ratio", "megapixel", "emotion_list"]) {
		const res = reject({ [key]: 5 }, `image 侧/行身份键 ${key} 不在 TTS 白名单`);
		ok(res.includes(key), `…${key} 被点名`);
		ok(res.includes("可用的键只有"), `…${key} 的文案把可用的 13 个键列出来`);
		ok(res.includes("max_chars_per_chunk"), `…列出来的清单里有 max_chars_per_chunk`);
	}
	const proto = reject(JSON.parse('{"__proto__": {"a": 1}}'), "__proto__ 不是可绑定参数");
	ok(proto.includes("__proto__"), "…原型污染式键名也被当成未知键点名（不会写进对象）");

	const firstBad = validateTtsParams({ temperature: 0.2, width: 1024 });
	eq(firstBad.ok, false, "一批里只要有一个键非法就整批 400（不是「能收多少收多少」）");
	ok(firstBad.error.includes("width"), "…点名的是那个非法键，而不是合法的 temperature");

	/* 返回的是副本：调用方改 params 不会回头改动请求体 */
	const src = { temperature: 0.4 };
	const copy = validateTtsParams(src);
	copy.params.temperature = 1.9;
	eq(src.temperature, 0.4, "validate 返回的是新建对象，不引用调用方那个对象（路由往里塞东西不会污染 body）");
	eq(copy.params !== src, true, "…确实是另一个对象");
}

/* ---------------------------------------------------------------- 5) 第二道收口（绕过路由直接调运行器） */
{
	eqJson(sanitizeTtsParams(undefined), {}, "不传 ⇒ 空对象");
	eqJson(sanitizeTtsParams("nope"), {}, "非对象 ⇒ 空对象（不抛异常，运行器不能被调用方炸掉）");
	eqJson(sanitizeTtsParams([]), {}, "数组 likewise");
	eqJson(sanitizeTtsParams({ temperature: 0.2, nope: 1 }), { temperature: 0.2 }, "混着非法键 ⇒ 只留合法的那一个（工具路径的入参是模型给的，丢了要能继续跑）");
	eqJson(sanitizeTtsParams({ temperature: 9, top_p: 0.5 }), { top_p: 0.5 }, "越界的键丢掉，合法的留下");
	eqJson(sanitizeTtsParams({ max_chars_per_chunk: 800, Happy: 0.3 }), { max_chars_per_chunk: 800, Happy: 0.3 }, "合法的十三项之一路通过");
	eqJson(sanitizeTtsParams({ width: 1024, cfg: 7 }), {}, "image 侧的键一律不进 TTS");
}

/* ---------------------------------------------------------------- 6) 运行器合并顺序（源码自证） */
{
	const runtimeSrc = read("lib", "runtime.js");
	ok(/export const TTS_EMOTION_KEYS = Object\.freeze\(\["Happy", "Angry", "Sad", "Surprised", "Afraid", "Disgusted", "Calm",\s*\n?\s*"Melancholic"\]\)/.test(runtimeSrc.replace(/\s+/g, " ").replace("] )", "])")) || runtimeSrc.includes('export const TTS_EMOTION_KEYS = Object.freeze(["Happy", "Angry", "Sad", "Surprised", "Afraid", "Disgusted", "Calm", "Melancholic"]);'), "TTS_EMOTION_KEYS 以 frozen 数组导出（单一来源）");
	ok(/export const TTS_PARAM_SPECS = Object\.freeze\(\{/.test(runtimeSrc), "TTS_PARAM_SPECS 导出并 frozen");
	ok(/export const TTS_PARAM_DEFAULTS = Object\.freeze\(\{/.test(runtimeSrc), "TTS_PARAM_DEFAULTS 导出并 frozen");
	ok(/export function validateTtsParams\(raw\)/.test(runtimeSrc), "validateTtsParams 导出（路由要用它，白名单与闸门只有一份）");
	ok(/export function sanitizeTtsParams\(raw\)/.test(runtimeSrc), "sanitizeTtsParams 导出（运行器的第二道）");
	ok(/export function ttsParamDefaultsFor\(bindings, given = \{\}, graph = null\)/.test(runtimeSrc), "ttsParamDefaultsFor 导出：绑定闸门 + given 判定 + 图（0.6.5 T14 中间那档要读图，默认表只是兜底）");
	ok(/function bindingInputValue\(graph, binding\) \{/.test(runtimeSrc), "读绑定目标当前值这件事只有一个私有函数（好审，也保证四处判断口径一致）");
	ok(runtimeSrc.includes("if (!Object.hasOwn(inputs, binding?.input)) return { unknown: true };"), "输入在图里不存在 ⇒ unknown：落默认表，但 applyBindings 也写不到那里去（不会凭空加键）");
	ok(runtimeSrc.includes('if (Array.isArray(value)) return { wired: true };'), "那个输入被连线 ⇒ wired");
	ok(runtimeSrc.includes("if (at.wired === true) continue;"), "…连线的输入直接跳过注入：插件不拿默认值去盖一条作者接好的线");
	ok(runtimeSrc.includes("filled[ph] = at.literal === undefined ? fallback : at.literal;"), "补值三选一写在一行：作者字面值优先，默认表只在没有字面值时兜底");
	ok(runtimeSrc.includes("const filled = ttsParamDefaultsFor(state.entry?.bindings, state.baseParams, state.graph);"), "step 把 state.graph 一起传进去（这就是最终提交给 ComfyUI 的那份图）");
	ok(runtimeSrc.includes('if (raw === undefined || raw === null) return { ok: true, params: {} };'), "缺省/null 走「不传 = 用默认值」这条产品口径");
	ok(runtimeSrc.includes('return { ok: false, error: `params 不接受 "${key}"；可用的键只有'), "未知键 ⇒ ok:false 且点名键名（绝不静默丢）");
	ok(runtimeSrc.includes("const wanted = new Map();") && runtimeSrc.includes("if (binding === undefined) continue;"), "绑定闸门：本条目没绑的 ph 不注入（0.6.5 之后闸门留的是绑定对象本身，因为中间那档要知道绑到哪个 node.input）");
	ok(runtimeSrc.includes('if (given !== null && typeof given === "object" && given[ph] !== undefined) continue;'), "given 判定用 undefined（0 也算「给过值」）");
	ok(/id: "tts-param-defaults",\s*\n\s*applies: \(state\) => state\.kind === "tts",/.test(runtimeSrc), "step 锁死 kind=tts");

	/* 表单级 params 排在行参数**下面**：一行一个音色，text/voice/seed 永远赢过批次级参数 */
	ok(runtimeSrc.includes('const formTtsParams = kind === "tts" ? sanitizeTtsParams(ttsParams) : {};'), "非 tts kind 连 sanitize 都不走（其它 kind 的参数处理逐字节是 0.6.2 的写法）");
	ok(runtimeSrc.includes("? { ...formTtsParams, ...params }"), "…tts 的合并顺序是 formTtsParams 在下、行 params 在上");
	ok(runtimeSrc.includes(": Object.keys(formTtsParams).length > 0 ? { ...formTtsParams } : params;"), "…没有表单级 params 时合并结果与 0.6.2 一致（不多造一个对象）");
}

/* ---------------------------------------------------------------- 7) 路由闸门与透传（源码自证） */
{
	const routeSrc = read("lib", "routes", "tts.js");
	ok(routeSrc.includes('import { shiftSeed, validateTtsParams } from "../runtime.js";'), "路由从 runtime 取闸门（同一份白名单，两处不可能漂移）");
	const bodyCheck = routeSrc.indexOf("const checked = validateTtsRunBody(body, voicePaths);");
	const paramCheck = routeSrc.indexOf("const paramCheck = validateTtsParams(body.params);");
	const inFlight = routeSrc.indexOf("if (inFlight.has(sessionId))");
	ok(bodyCheck > 0 && paramCheck > bodyCheck, "params 在 body 主校验之后马上检查（先确认这是谁的哪一批，再谈参数）");
	ok(paramCheck > 0 && inFlight > paramCheck, "…且在 in-flight 409 之前：一个写坏的 body 不会占住会话的 in-flight 槽");
	ok(routeSrc.includes("if (paramCheck.ok === false) return sendError(res, 400, paramCheck.error);"), "非法 params ⇒ 400，文案就是闸门写的（里面点名了哪个键）");
	eq((routeSrc.match(/ttsParams: paramCheck\.params,/g) ?? []).length, 1, "合法的 params 逐行透传给 runRow，且只有一处（不会漏行也不会重复）");
	ok(routeSrc.includes("seed: rowSeed,"), "行 seed 的写法一字未动（矩阵的可复现性不受影响）");
	const ok200 = routeSrc.slice(routeSrc.indexOf("sendJson(res, 200, {"), routeSrc.indexOf("sendJson(res, 200, {") + 900);
	eq(ok200.includes("params"), false, "响应体刻意不加 params 键：run 的响应形状与 0.6.2 逐字节一致（应用的值在工具回显与 sidecar 里已经能看见）");
}

/* ---------------------------------------------------------------- 8) 工具面：说明、入参、回显、runRow（源码自证） */
{
	const idx = read("index.js");
	const descAt = idx.indexOf('name: "comfy_tts_form"');
	ok(descAt > 0, "comfy_tts_form 还在（本轮只扩参数，没换工具）");
	const descSlice = idx.slice(descAt, idx.indexOf("parameters: {", descAt));
	ok(descSlice.includes("Traditional Chinese") && descSlice.includes("繁體中文") && descSlice.includes("Simplified Chinese"), "说明①：不支持繁體中文，要先转简体");
	ok(descSlice.includes("punctuation") && descSlice.includes("，。！？、；："), "说明②：标点要换成 TTS 友好的标点（引擎按句读断气口）");
	ok(descSlice.includes("estimate a sensible max_chars_per_chunk yourself from the length of `text`"), "说明③：按 text 长度自己估算 max_chars_per_chunk");
	ok(descSlice.includes("the plugin never measures or estimates it for you"), "…并明说插件不替你测算（本轮的产品决定）");
	ok(descSlice.includes("Do NOT pass them unless the user asks for a parameter"), "说明④：只在用户提出参数要求时才传");
	ok(descSlice.includes("max_chars_per_chunk 250, max_text_tokens_per_segment 120, temperature 0.6, top_p 0.8, top_k 30, every emotion 0"), "…不传就用条目字面值或默认表，并把默认表数值写说明里（模型不必猜）");
	ok(descSlice.includes("comes back as a 400 naming that key"), "…说明带上「未知键/越界会 400 并点名键名」");
	ok(!descSlice.includes("The 勾选卡 submits no params of its own today"), "…M1（0.9.0）：勾选卡「自己不传 params」的旧说法已删除（它会把调用方给的 params 原样转发）");
	ok(descSlice.includes("when that card submits, the client sends `params` verbatim as the POST /comfyui/tts/run body's `params` whenever the caller supplied any"), "…说明如实交代勾选卡会把调用方给的 params 原样转发（有就转，不承诺没实现的事）");
	ok(descSlice.includes("The form path itself (this tool's echo) is the lenient one"), "…同段交代表单路（本工具回显）会用 sanitizeTtsParams 静默丢弃坏键，与 run 路的 400 点名对照");
	for (const key of ALL_KEYS) ok(descSlice.includes(key), `说明里点名了 ${key}（可绑定面要能被模型看见）`);

	ok(idx.includes('params: { type: "object", additionalProperties: true, description: "可选：只在用户明确要求调参数时传'), "comfy_tts_form 多了 params 入参（模型估的值有地方放）");
	/* dsh-tools 的 defineTool() 在 apply() 里就编译参数 schema：object 型必须显式 additionalProperties: boolean，
	   缺了直接 authorError，插件整个加载失败（0.6.3 真机事故：设置页全红、/comfyui/* 全 404）。 */
	ok(/params: \{ type: "object", additionalProperties: (?:true|false),/.test(idx), "object 型参数必须显式 additionalProperties: boolean（宿主硬要求，缺了插件加载失败）");
	const paramDesc = idx.slice(idx.indexOf('params: { type: "object"'), idx.indexOf('params: { type: "object"') + 1200);
	ok(paramDesc.includes("max_chars_per_chunk(50–2000 整数)") && paramDesc.includes("top_p(0–1)") && paramDesc.includes("Melancholic(0–1)"), "…入参说明带全 13 个键与范围（越界在路由那儿会被 400）");
	ok(idx.includes("const givenParams = sanitizeTtsParams(args.params);"), "工具只校验 + 回显，不替模型算值");
	ok(idx.includes("if (Object.keys(givenParams).length > 0) payload.params = givenParams;"), "…只在非空时挂 payload.params（表单载荷在模型没传参数时与 0.6.2 逐字节一致，也守住工具的 lossless-JSON 要求）");
	ok(idx.includes("return payload;"), "…载荷仍然是那一份，只是多带一个可选键");
	ok(idx.includes('import { sanitizeTtsParams, setSettingsStore } from "./lib/runtime.js";'), "index.js 从 runtime 取 sanitize（同一份白名单）");

	/* 表单级参数走兄弟字段，行参数那两个字面量一字未动（verify-tts-run-binding.mjs:329 钉着它） */
	ok(idx.includes("runRow: async ({ sessionId, cwd, text, voice, seed, label, workflowName, ttsParams }) =>"), "runRow 接住路由透传的 ttsParams");
	ok(idx.includes("params: { text, voice, count: 1, seed },"), "…行参数字面量原样保留（text/voice/count/seed 仍是每行自己算）");
	ok(idx.includes("\t\t\t\t\tttsParams,\n"), "…ttsParams 作为 runComfyUI 的兄弟选项透传（不是塞进行参数）");

	/* 随包示例的作者的数值没被动过：没绑定就没有注入 */
	const f5 = read("workflows", "f5-tts.json");
	ok(f5.includes('"max_chars_per_chunk": 400'), "workflows/f5-tts.json 里作者写的 400 仍在（绑定闸门保证它不会被默认表改写）");

	/* 与面板词表的接缝（C7 / t39 那份 PH_VOCAB_TTS）：绑得上的名字 == 填得上的名字，两端不能各写一张表 */
	const clientSrc = read("client", "index.js");
	const vocabAt = clientSrc.indexOf("const PH_VOCAB_TTS = [");
	ok(vocabAt > 0, "面板的 TTS 绑定词表 PH_VOCAB_TTS 在 client/index.js 里（C7 落点）");
	const vocab = clientSrc.slice(vocabAt, clientSrc.indexOf("];", vocabAt));
	eq(vocab.length > 0 && vocabAt < clientSrc.indexOf("const phVocabFor"), true, "…phVocabFor 在它之后，按 kind 分发");
	for (const key of ALL_KEYS) ok(vocab.includes(`"${key}"`), `面板词表里有 ${key}：用户能在编辑页绑上，而绑上就有默认值兜住（两端同一个名字）`);
	for (const key of ["width", "height", "negative", "left", "right", "top", "bottom", "cfg", "denoise"]) {
		eq(vocab.includes(`"${key}"`), false, `面板词表里没有 image 侧的 ${key}（需求明确排除，服务端闸门同样排除）`);
	}
	ok(vocab.includes('"narrator_voice"') && TTS_PARAM_SPECS.narrator_voice === undefined, "narrator_voice 可以在面板上绑，但不进批次级 params —— 音色是矩阵每行自己的，批次级参数不能盖掉它");
}

/* ---------------------------------------------------------------- 11) 0.6.6 T17 的交叉钉：两条路共用一份 bindings
   这个套件是 TTS 参数在 0.6.3/0.6.5 的家，直注（T17）住在 lib/runtime.js 的另一个函数里。
   两边各自有套件，但「同一个旋钮一次运行只有一个落点」这条不变量只有在两份数据都过一遍才成立，
   所以这里只钉交叉关系，不重复 verify-tts-param-direct.mjs 那张真值表。 */
{
	const rtSrc = read("lib", "runtime.js");
	const idxSrc = read("index.js");

	eqJson([...TTS_PARAM_DIRECTIVES], [...ALL_KEYS], "直注表与默认值表/闸门表就是同一份 13 键（不另写第二张表 ⇒ 不存在「闸门收了但写不进去」的键）");

	/* 直注只读调用方显式提交的 params：签名里没有 entry，实现里也不读 entry.defaults */
	ok(/const directives = directTtsParams\(state\.params, state\.entry\?\.bindings\);/.test(rtSrc), "直注喂进去的就是 state.params（显式那一路），不是 baseParams ⇒ 条目 defaults 与默认表不会被当成「用户显式要求」回写进图");
	ok(/if \(bound\.has\(key\)\) continue;/.test(rtSrc), "已被条目绑定覆盖的键，直注让路：那些走 applyBindings，一条参数只有一个落点");

	/* 随包 F5 图 + R19 自动绑定：两个旋钮都绑上了 ⇒ 直注一个都不写，值仍从绑定那一路进去 */
	const f5Graph = JSON.parse(read("workflows", "f5-tts.json"));
	const f5Bindings = autoBind(f5Graph, "tts");
	ok(f5Bindings.some((b) => b.ph === "max_chars_per_chunk") && f5Bindings.some((b) => b.ph === "temperature"), "F5 这张图有两处旋钮可绑（#2.max_chars_per_chunk / #8.temperature）—— 交叉钉要的就是这种条目");
	eqJson(directTtsParams({ max_chars_per_chunk: 700, temperature: 1.6 }, f5Bindings), {}, "都绑上了 ⇒ 直注表空：绑定那条路已经接管这两个键");
	const base = { ...ttsParamDefaultsFor(f5Bindings, { max_chars_per_chunk: 700, temperature: 1.6 }, f5Graph) };
	eqJson(base, {}, "默认表也不填：显式值已在 given 里（四档优先级由构造保证）");
	const submitted = structuredClone(f5Graph);
	applyBindings(submitted, f5Bindings, { max_chars_per_chunk: 700, temperature: 1.6, text: "你好", voice: "v", seed: 1 });
	eq(submitted["2"].inputs.max_chars_per_chunk, 700, "提交体里 #2.max_chars_per_chunk 是 700 —— 走的是绑定那一路，不是直注");
	eq(submitted["8"].inputs.temperature, 1.6, "同上，#8.temperature");
	eq(JSON.stringify(submitted).includes("dsh_tts_param_written"), false, "绑定路径写的值不带直注标记：两条路互不打招呼也不会重复落点");

	/* 同一份图，把 bindings 清空（等价于「用户没绑」）⇒ 显式值改按输入名写进图，且带标记 */
	const unwritten = structuredClone(f5Graph);
	const applied = applyTtsParamDirectives(unwritten, directTtsParams({ max_chars_per_chunk: 700, temperature: 1.6 }, []));
	eq(applied.count, 2, "没绑定 ⇒ 两处按名写进去（这正是 T13 之前会被静音丢掉的那一半）");
	eq(unwritten["2"].inputs.max_chars_per_chunk, 700, "作者写的 400 在这一批的运行时副本里换成用户要的 700");
	eq(unwritten["2"].inputs["dsh_tts_param_written:max_chars_per_chunk"], 700, "写成要打标记，回执与事后核对才说得清这轮到底改了什么");
	eq(read("workflows", "f5-tts.json").includes('"max_chars_per_chunk": 400'), true, "…而磁盘上那份随包示例仍然是 400：只改运行时副本，不动 API 默认设置");

	/* 绑定闸门（0.6.3 那条）没被直注削弱：没绑的名字，默认表一个字都不填 */
	eqJson(ttsParamDefaultsFor([], {}, f5Graph), {}, "没有任何绑定 ⇒ 默认表不注入（随包示例与历史条目逐字节不变）");

	/* 描述侧：13 键作用段与落点纪律挂在 comfy_tts_form，parameters 段也补了同一条纪律 */
	ok(idxSrc.includes("13 个参数各自的作用"), "comfy_tts_form 的说明里逐键交代了各是什么（模型不猜）");
	ok(idxSrc.includes("POST /comfyui/tts/run 会 400 并点名键名"), "params 入参的说明里把「工具路会丢坏键 / 提交路会 400 点名」分开写清（不让模型以为坏键能生效）");
	ok(idxSrc.includes("「TTS 数值旋钮（13 键）」纪律"), "comfyui:parameters 段补了 TTS 旋钮的按需传参纪律（与 image 侧那段并列，模型每次调用都读到）");
	ok(idxSrc.includes("绝不改写条目 defaults、settings.json 或任何 API 默认设置"), "落点纪律写死在描述里：这一批只影响这批语音");
}

console.log(`verify-tts-params: ${checks} checks passed`);
