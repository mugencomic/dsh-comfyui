#!/usr/bin/env node
/*
 * 0.6.0 t2 — TTS engine #2: F5 (F5TTSEngineNode) beside IndexTTS.
 *
 * Real machine (ComfyUI 0.40.0, /object_info) says F5 reuses the SAME text node IndexTTS already
 * drives — UnifiedTTSTextNode(text / narrator_voice / seed) — and only swaps the engine node:
 * F5TTSEngineNode, title 「⚙️ F5 TTS Engine」, whose `language` COMBO is
 *   [F5TTS_Base, F5TTS_v1_Base, E2TTS_Base, F5-DE, F5-ES, F5-FR, F5-JP, F5-IT, F5-TH, F5-PT-BR,
 *    F5-Polish, F5-Hindi-Small]
 * and an exported graph writes the current value as `local:F5-TH` — a prefix the old alias table never
 * saw. Without the prefix strip and the F5 token map, `local:F5-TH` fell through to the lower-case
 * fallback and produced a garbage pseudo-code (`local:f5-th`), and F5TTS_Base / E2TTS_Base — genuinely
 * multi-language checkpoints — would have been read as three unknown single languages.
 *
 * Everything here runs off canned /object_info payloads: no network, no live ComfyUI, nothing written
 * inside the repo (scratch stores live under os.tmpdir()).
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { autoBind, applyBindings, createWorkflowStore, findTtsSeedTarget, findTtsVoiceTarget } from "../lib/workflows.js";
import {
	TTS_VOICE_INPUT,
	TTS_VOICE_NODE,
	fetchTtsVoices,
	languagesOfEntry,
	clearLanguageCache,
	clearVoiceCache,
	findLanguageTarget,
	normalizeLanguageToken,
	parseLanguageOptions,
	parseVoiceOptions,
} from "../lib/voices.js";
import { resolveTtsEntryForLanguage, ttsFormPayloadOf } from "../lib/routes/tts.js";

let checks = 0;
const ok = (cond, what) => {
	checks += 1;
	assert.ok(cond, what);
};
const eq = (actual, expected, what) => {
	checks += 1;
	assert.equal(actual, expected, `${what} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
};
const deepEq = (actual, expected, what) => {
	checks += 1;
	assert.deepEqual(actual, expected, `${what} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
};
const match = (value, re, what) => {
	checks += 1;
	assert.ok(re.test(String(value)), `${what} (${JSON.stringify(String(value))} !~ ${re})`);
};

const phs = (list) => list.map((row) => `${row.node}.${row.input}->${row.ph}`);
const read = (...parts) => readFileSync(new URL(`../${parts.join("/")}`, import.meta.url), "utf8");
const graphOf = (...parts) => JSON.parse(read(...parts));
const f5Graph = graphOf("workflows", "f5-tts.json");

/* ------------------------------------------------ 1) the shipped example: R11/R5 keep working on F5 */
{
	eq(f5Graph["2"].class_type, TTS_VOICE_NODE, "F5 的文本节点与 IndexTTS 同一个类（UnifiedTTSTextNode）");
	eq(f5Graph["2"]._meta.title, "🎤 TTS Text", "面板标题来自 _meta.title：真机上被改过的标题原样保留（不重新生成）");
	eq(f5Graph["8"].class_type, "F5TTSEngineNode", "引擎节点是 F5TTSEngineNode");
	eq(f5Graph["8"]._meta.title, "⚙️ F5 TTS Engine", "真机标题原样保留");
	eq(f5Graph["8"].inputs.language, "local:F5-TH", "示例保留导出里的 local: 前缀（带前缀解析要能穿透）");
	eq(f5Graph["10"].class_type, "SaveAudioAdvanced", "产物节点 SaveAudioAdvanced 原样保留");
	deepEq(f5Graph["2"].inputs.TTS_engine, ["8", 0], "文本节点的 TTS_engine 连线指向引擎（不因为 autoBind 而断开）");

	const bound = autoBind(f5Graph, "tts");
	deepEq(
		phs(bound),
		["2.seed->seed", "2.text->text", "2.narrator_voice->voice", "2.max_chars_per_chunk->max_chars_per_chunk", "8.temperature->temperature"],
		"kind=tts: text / voice / seed 与 IndexTTS 同款（R11 + R5），再加 R19 自动绑的白名单数值键——这张图上有两处（#2.max_chars_per_chunk、#8.temperature），不是契约括号里说的「F5 没有其它白名单输入」",
	);
	ok(!bound.some((row) => row.ph === "language"), "不新增 language 绑定：comfy_tts_form 没有 language 参数，绑了会在 run 里留下未填占位符");
	ok(bound.filter((row) => row.node === "8").every((row) => row.ph === "temperature"), "引擎节点 #8 只被 R19 拿到 temperature：language / nfe_step / cfg_strength / speed 这些不在白名单里的键仍然没人绑（t2 F5 的绑定面就是这么窄）");
	ok(!bound.some((row) => row.ph === "positive" || row.ph === "prompt"), "TTS 图不会被 prompt 规则误伤（prompt 目标名不含 text）");
	for (const kind of ["image", "edit", "outpaint", "video"]) {
		deepEq(phs(autoBind(f5Graph, kind)), ["2.seed->seed"], `kind=${kind} 只保留 seed（R11 是 tts 专属）`);
	}
	deepEq(findTtsSeedTarget(f5Graph), { node: "2", input: "seed" }, "findTtsSeedTarget 认这张 F5 图（comfy_tts 矩阵换 seed 用得上）");
	deepEq(findTtsVoiceTarget(f5Graph), { node: "2", input: "narrator_voice" }, "findTtsVoiceTarget 认这张 F5 图（音色回填用得上）");
	deepEq(f5Graph["2"].inputs.max_chars_per_chunk, 400, "max_chars_per_chunk 已被 R19 绑上，但 autoBind 不写图：作者的 400 原样留在图里（运行期「图内字面值优先」，见 lib/runtime.js 的 tts-param-defaults 与 verify-tts-params.mjs §3b）");
	eq(f5Graph["8"].inputs.nfe_step, 32, "引擎自己的 nfe_step / cfg_strength 不被绑（F5 采样参数由作者定）");
}

/* ------------------------------------------- 2) a run writes into the text node, never the engine */
{
	const bound = autoBind(f5Graph, "tts");
	const run = structuredClone(f5Graph);
	applyBindings(run, bound, { text: "สวัสดีครับ วันนี้ฝนตก", voice: "voices_examples/泰-女性-口播/泰_女性-低.wav", seed: 4242 });
	eq(run["2"].inputs.text, "สวัสดีครับ วันนี้ฝนตก", "text 落到 #2.text（F5 念的就是这个输入）");
	eq(run["2"].inputs.narrator_voice, "voices_examples/泰-女性-口播/泰_女性-低.wav", "voice 落到 #2.narrator_voice");
	eq(run["2"].inputs.seed, 4242, "seed 落到 #2.seed");
	eq(run["8"].inputs.language, "local:F5-TH", "language 保持导出原值：没有 language 参数就不该被动过");
	deepEq(run["2"].inputs.TTS_engine, ["8", 0], "TTS_engine 连线没被改写");
	eq(run["8"].inputs.temperature, 0.6, "引擎的 temperature / speed / nfe_step 等仍是作者的值");
	eq(run["10"].inputs.format, "flac", "输出格式不变（flac 是 F5 示例的设定）");

	const reroll = structuredClone(f5Graph);
	applyBindings(reroll, bound, { seed: 99 });
	eq(reroll["2"].inputs.text, f5Graph["2"].inputs.text, "只换 seed 的重抽保留原文本");
	eq(reroll["2"].inputs.narrator_voice, f5Graph["2"].inputs.narrator_voice, "…也保留示例音色（voices_examples/… 相对路径）");
}

/* --------------------------------------- 3) normalizeLanguageToken: the local: prefix and F5 tokens */
{
	const lang = (token) => normalizeLanguageToken(token);
	eq(lang("local:F5-TH")?.code, "th", "local:F5-TH → th（示例里的原值）");
	eq(lang("F5-TH")?.code, "th", "不带前缀也认");
	eq(lang("LOCAL:f5-th")?.code, "th", "前缀大小写不敏感、token 也大小写不敏感");
	eq(lang("  local:F5-TH  ")?.code, "th", "两端空白先 trim");
	eq(lang("local:F5-TH")?.token, "泰", "…并且落到表里的中文 token（音色目录前缀就是用它匹配的）");
	for (const [token, code] of [["F5-DE", "de"], ["F5-ES", "es"], ["F5-FR", "fr"], ["F5-JP", "ja"], ["F5-IT", "it"], ["F5-PT-BR", "pt"], ["F5-Polish", "pl"], ["F5-Hindi-Small", "hi"]]) {
		eq(lang(token)?.code, code, `${token} → ${code}`);
		ok(lang(`local:${token}`)?.code === code, `…带 local: 前缀同样 → ${code}`);
	}
	eq(lang("F5-PT-BR")?.label, "葡萄牙语（巴西）", "巴西葡语单独标注（不是笼统的「葡萄牙文」）");
	for (const token of ["F5TTS_Base", "F5TTS_v1_Base", "E2TTS_Base", "local:F5TTS_Base"]) {
		eq(lang(token)?.code, "multi", `${token} 是多语种 checkpoint → code multi`);
		eq(lang(token)?.label, "多语种", `${token} 的标签是「多语种」`);
	}
	ok(lang("F5TTS_Base") !== null && !String(lang("F5TTS_Base").code).includes(":"), "绝不落出 local:… 这类垃圾 code");
	ok(lang("F5-DE") !== null && !String(lang("F5-DE").code).startsWith("f5-"), "也不落出 f5-de 这种把引擎名当语种的 code");

	/* the 0.6.0 language-table additions the F5 map needs, plus the 14 old rows */
	eq(lang("波兰语")?.code, "pl", "pl 进了别名表（中文别名）");
	eq(lang("polish")?.code, "pl", "…英文别名也一样");
	eq(lang("印地语")?.code, "hi", "hi 同样补齐");
	eq(lang("hindi")?.code, "hi", "…含英文别名");
	for (const [token, code] of [["Chinese", "zh"], ["English", "en"], ["Japanese", "ja"], ["Spanish", "es"], ["Arabic", "ar"], ["泰语", "th"], ["泰", "th"], ["th", "th"], ["韩语", "ko"]]) {
		eq(lang(token)?.code, code, `IndexTTS 时代的 ${token} 仍归一到 ${code}（零回退）`);
	}
	eq(lang("klingon"), null, "未知语种仍然返回 null（调用方自己决定怎么兜底）");
	eq(lang("local:"), null, "只剩前缀的 token 也是 null，不会编出一个空语种");
	eq(lang(""), null, "空串 null");
	eq(lang(undefined), null, "缺参 null");
}

/* ------------------------- 4) parseLanguageOptions: F5's COMBO → stable codes, deduped, no garbage */
{
	const F5_LANG_ENUM = ["F5TTS_Base", "F5TTS_v1_Base", "E2TTS_Base", "F5-DE", "F5-ES", "F5-FR", "F5-JP", "F5-IT", "F5-TH", "F5-PT-BR", "F5-Polish", "F5-Hindi-Small"];
	const info = (enumList) => ({
		F5TTSEngineNode: { input: { required: {}, optional: { language: [enumList, { default: "F5TTS_v1_Base" }] }, narrator_voice: [["voices_examples/泰-男性-口播/泰_男性-高.wav", "voices_examples/波兰-女性-播客/波兰_女性-低.wav"], {}] } },
	});
	const rows = parseLanguageOptions(info(F5_LANG_ENUM), "F5TTSEngineNode");
	eq(rows.length, 10, "12 个枚举值归一后去重成 10 个语种（三个多语种 checkpoint 合成一行）");
	deepEq(rows.map((row) => row.code), ["multi", "de", "es", "fr", "ja", "it", "th", "pt", "pl", "hi"], "code 序列 = 引擎枚举的归一结果");
	deepEq(rows.map((row) => row.label), ["多语种", "德文", "西班牙文", "法文", "日文", "意大利文", "泰文", "葡萄牙语（巴西）", "波兰文", "印地文"], "label 全中文，多语种单独一行");
	eq(rows[0].value, "F5TTS_Base", "value 是节点枚举原值（run 时要按它写回控件）");
	eq(rows[6].value, "F5-TH", "…泰语那行保留 F5-TH 原值");
	eq(rows[0].token, "多语种", "多语种行的 token 也是「多语种」（音色目录前缀匹配不会误命中）");
	ok(rows.every((row) => !row.code.includes(":")), "没有任何 code 含冒号（local: 前缀不会漏进 code）");
	ok(rows.every((row) => !row.code.startsWith("f5-") && row.code !== "f5tts_base" && row.code !== "e2tts_base"), "没有把引擎/checkpoint 名当语种的垃圾 code");
	ok(rows.every((row) => typeof row.label === "string" && row.label !== "" && row.label !== row.value), "每个 code 都拿到了中文 label，不是原样回吐枚举值");

	const prefixed = parseLanguageOptions(info(F5_LANG_ENUM.map((token) => `local:${token}`)), "F5TTSEngineNode");
	deepEq(prefixed.map((row) => row.code), rows.map((row) => row.code), "枚举本身带 local: 前缀时 code 序列完全一致（真机导出两种写法都出现过）");
	eq(prefixed[6].value, "local:F5-TH", "…value 仍是带前缀的原值（写回控件要用它）");

	eq(parseLanguageOptions(info(F5_LANG_ENUM), "IndexTTSEngineNode"), null, "payload 里没有这个 class → null（「读不到」和「没有语种输入」是两回事，调用方分开处理）");
	deepEq(parseLanguageOptions({ F5TTSEngineNode: { input: { required: {}, optional: { seed: [[1, 2 ** 32 - 1, 1], {}] } } } }, "F5TTSEngineNode"), [], "没有 language 输入 → 空数组");
	deepEq(parseLanguageOptions({ F5TTSEngineNode: { input: { optional: { language: [["F5-TH"], {}] } } } }, "F5TTSEngineNode", "nfe_step"), [], "指名的输入在这个 class 上不存在 → 空数组（不会退回 language）");
	deepEq(parseLanguageOptions({ F5TTSEngineNode: { input: { required: { nfe_step: [8, 64, 1, 1] } } } }, "F5TTSEngineNode", "nfe_step"), [], "指名的输入是 INT 范围而不是 COMBO → 空数组");
	eq(parseLanguageOptions(null, "F5TTSEngineNode"), null, "payload 缺失 → null（调用方按「读不到」处理）");
	deepEq(parseLanguageOptions({ X: { input: { optional: { language: [["", "  ", "F5-TH"], {}] } } } }, "X"), [{ value: "F5-TH", code: "th", label: "泰文", token: "泰" }], "空选项被丢掉，不会造出一行空语种");
	deepEq(parseLanguageOptions({ X: { input: { optional: { language: [["unknown-xyz"], {}] } } } }, "X"), [{ value: "unknown-xyz", code: "unknown-xyz", label: "unknown-xyz", token: "unknown-xyz" }], "表外语种仍按小写原值兜底（0.5.0 的行为，不改）");
}

/* ---------------------------- 5) findLanguageTarget + languagesOfEntry on the shipped F5 graph */
{
	const target = findLanguageTarget(f5Graph);
	deepEq(target, { node: "8", input: "language", classType: "F5TTSEngineNode", value: "local:F5-TH" }, "findLanguageTarget 从 #8 抓到 language（带前缀的值不拦它）");

	const scratch = mkdtempSync(join(tmpdir(), "dsh-f5-tts-"));
	const base = "http://127.0.0.1:8188";
	try {
		const store = createWorkflowStore(join(scratch, "store"), { log: { warn: () => {}, log: () => {} } });
		store.save({ name: "f5-tts", kind: "tts", graph: f5Graph, bindings: autoBind(f5Graph, "tts"), defaults: {}, tags: [], order: 20 });
		const asked = [];
		const opts = {
			ttlMs: 0,
			fetchImpl: async (url) => {
				asked.push(String(url));
				return { ok: true, status: 200, async text() { return JSON.stringify({ F5TTSEngineNode: { input: { required: {}, optional: { language: [F5_ENUM(), { default: "F5TTS_v1_Base" }] } } } }); } };
			},
		};
		const info = await languagesOfEntry(store, store.get("f5-tts"), base, opts);
		eq(info.ok, true, "languagesOfEntry 对 F5 条目成功");
		deepEq(info.languages.map((row) => row.code), ["multi", "de", "es", "fr", "ja", "it", "th", "pt", "pl", "hi"], "F5 条目的 languages 含 th（泰语），也含 multi");
		ok(info.languages.some((row) => row.code === "th" && row.label === "泰文"), "th 带中文标签（comfy_tts_form 拒绝时要念给用户听）");
		ok(!info.unknown, "F5 条目不是 unknown（它确实暴露了 language 输入）");
		eq(asked.length, 1, "只发了一次 /object_info（不重复抓）");
		eq(asked[0], `${base}/object_info/F5TTSEngineNode`, "抓的是引擎节点的 class，而不是文本节点");

		const noEngine = createWorkflowStore(join(scratch, "store2"), { log: { warn: () => {}, log: () => {} } });
		noEngine.save({ name: "tts-no-lang", kind: "tts", graph: { 2: { class_type: "UnifiedTTSTextNode", inputs: { text: "x", seed: 1 } } }, bindings: [], defaults: {}, tags: [], order: 10 });
		const unknownInfo = await languagesOfEntry(noEngine, noEngine.get("tts-no-lang"), base, opts);
		eq(unknownInfo.ok, false, "没有 language 输入的条目 → ok:false");
		eq(unknownInfo.unknown, true, "…按 unknown 处理，不当成「不支持任何语种」");
		match(unknownInfo.error, /没有暴露 language 输入/, "…错误文案与 IndexTTS 时代一致");
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

function F5_ENUM() {
	return ["F5TTS_Base", "F5TTS_v1_Base", "E2TTS_Base", "F5-DE", "F5-ES", "F5-FR", "F5-JP", "F5-IT", "F5-TH", "F5-PT-BR", "F5-Polish", "F5-Hindi-Small"];
}
function INDEX_ENUM() {
	return ["English", "Chinese", "Japanese", "Spanish", "Arabic"];
}

/* --------------- 6) resolveTtsEntryForLanguage: language=th 命中 F5，IndexTTS 的行为一字不变 */
{
	const scratch = mkdtempSync(join(tmpdir(), "dsh-f5-resolve-"));
	const base = "http://127.0.0.1:8189";
	const indexGraph = {
		1: { class_type: "IndexTTSTextNode", inputs: { text: "你好", voice: "voices/zs.wav", seed: 1 } },
		2: { class_type: "IndexTTSEngineNode", inputs: { language: "Chinese", device: "auto" } },
	};
	try {
		const fetchImpl = async (url) => {
			const classType = String(url).includes("F5TTSEngineNode") ? "F5TTSEngineNode" : "IndexTTSEngineNode";
			const list = classType === "F5TTSEngineNode" ? F5_ENUM() : INDEX_ENUM();
			return { ok: true, status: 200, async text() { return JSON.stringify({ [classType]: { input: { required: {}, optional: { language: [list, {}] } } } }); } };
		};
		const opts = { fetchImpl, ttlMs: 0 };

		const only = createWorkflowStore(join(scratch, "only-f5"), { log: { warn: () => {}, log: () => {} } });
		only.save({ name: "f5-tts", kind: "tts", graph: f5Graph, bindings: autoBind(f5Graph, "tts"), defaults: {}, tags: [], order: 10 });
		for (const asked of ["th", "泰", "泰语", "Thai", "local:F5-TH"]) {
			const got = await resolveTtsEntryForLanguage(only, base, asked, opts);
			eq(got.supported, true, `只有 F5 条目时 language=${asked} 支持`);
			eq(got.entry?.name, "f5-tts", `…并且选中 F5 条目（language=${asked}）`);
			ok(Array.isArray(got.languages) && got.languages.length === 10, `…带 10 行语种（language=${asked}）`);
		}
		const zh = await resolveTtsEntryForLanguage(only, base, "zh", opts);
		eq(zh.supported, false, "只有 F5 条目时中文不支持（F5 的 COMBO 里没有 Chinese）");
		eq(zh.entry, null, "…不硬塞一个跑不通的条目");
		ok(zh.all.includes("泰文") && zh.all.includes("多语种"), "…但把支持的语种说出来（拒绝时要能给清单）");
		const multi = await resolveTtsEntryForLanguage(only, base, "multi", opts);
		eq(multi.entry?.name, "f5-tts", "language=multi 命中多语种 checkpoint 的条目");
		/* an unrecognised token is NOT a refusal: normalizeLanguageToken → null hands the choice to
		   pickTtsWorkflowEntry (name-stem / text heuristics + the panel's order). F5 must not change that. */
		const junk = await resolveTtsEntryForLanguage(only, base, "klingon", opts);
		eq(junk.supported, true, "未知语种不拒绝（0.5.0 的降级路径：让面板顺序决定，不假装 supported:false）");
		eq(junk.entry?.name, "f5-tts", "…store 里只有 F5 就是它，不会返回 null 卡住表单");
		ok(!("wanted" in junk), "…返回里没有 wanted：根本没做语种过滤，不是「误命中 F5 的 th」那种假阳性");
		eq(junk.unknown, false, "…F5 条目自己暴露了 language，所以也不是 unknown 条目");

		const both = createWorkflowStore(join(scratch, "both"), { log: { warn: () => {}, log: () => {} } });
		both.save({ name: "index-tts", kind: "tts", graph: indexGraph, bindings: autoBind(indexGraph, "tts"), defaults: {}, tags: [], order: 10 });
		both.save({ name: "f5-tts", kind: "tts", graph: f5Graph, bindings: autoBind(f5Graph, "tts"), defaults: {}, tags: [], order: 20 });
		const backZh = await resolveTtsEntryForLanguage(both, base, "中文", opts);
		eq(backZh.entry?.name, "index-tts", "两个条目都在时「中文」仍选 IndexTTS（零回退，0.5.0 的行为）");
		deepEq(backZh.languages.map((row) => row.code), ["en", "zh", "ja", "es", "ar"], "…IndexTTS 的语种清单一字不变");
		const backTh = await resolveTtsEntryForLanguage(both, base, "泰语", opts);
		eq(backTh.entry?.name, "f5-tts", "…「泰语」以前没有工作流能念，现在命中 F5");
		eq(backTh.supported, true, "…从 unsupported 变成 supported");
		const backPl = await resolveTtsEntryForLanguage(both, base, "波兰语", opts);
		eq(backPl.entry?.name, "f5-tts", "新增的 pl 也能路由到 F5");
		const backHi = await resolveTtsEntryForLanguage(both, base, "印地语", opts);
		eq(backHi.entry?.name, "f5-tts", "…hi 同样");
		ok((await resolveTtsEntryForLanguage(both, base, "th", opts)).entry?.name === "f5-tts", "引擎排序不影响命中（IndexTTS 在前也让位）");
		ok((await resolveTtsEntryForLanguage(both, base, "泰语", { fetchImpl, ttlMs: 0, workflowName: "f5-tts" })).entry?.name === "f5-tts", "点名 workflow 时仍然按语种过滤（不绕过检查）");
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/* ------------------- 7) the 勾选卡 payload: the F5 roster narrows by language, the same as IndexTTS */
{
	const scratch = mkdtempSync(join(tmpdir(), "dsh-f5-form-"));
	const base = "http://127.0.0.1:8190";
	try {
		const store = createWorkflowStore(join(scratch, "store"), { log: { warn: () => {}, log: () => {} } });
		store.save({ name: "f5-tts", kind: "tts", graph: f5Graph, bindings: autoBind(f5Graph, "tts"), defaults: {}, tags: [], order: 10 });
		const VOICES = [
			"voices_examples/泰-男性-口播/泰_男性-高.wav",
			"voices_examples/泰-女性-口播/泰_女性-低.wav",
			"voices_examples/波兰-女性-播客/波兰_女性-低.wav",
			"voices_examples/印地-男性-口播/印地_男性-中.wav",
			"voices_examples/英-男性-对话/英_男性-高.wav",
		];
		const INFO = {
			UnifiedTTSTextNode: {
				input: {
					required: {},
					optional: {
						narrator_voice: [VOICES, { default: VOICES[0] }],
						language: [[], {}],
					},
				},
			},
		};
		const roster = await fetchTtsVoices(base, { fetchImpl: async () => ({ ok: true, status: 200, async text() { return JSON.stringify(INFO); } }), ttlMs: 0, now: () => Date.now() });
		eq(roster.ok, true, "F5 的音色表可读（narrator_voice 在同一个 UnifiedTTSTextNode 上，跟 IndexTTS 同一条路）");
		eq(roster.voices.length, 5, "五行音色，顺序就是 ComfyUI 的顺序");
		deepEq(roster.voices[0], { path: VOICES[0], label: "口播·泰_男性-高", lang: "泰", gender: "男" }, "目录前缀给出 lang=泰 / gender=男，label 用「场景·文件名」");
		eq(roster.voices[2].lang, "波", "波兰目录 → lang=波（LANG_TABLE 补 pl 才有这一步）");
		eq(roster.voices[3].lang, "印地", "印地目录 → lang=印地（补 hi）");
		eq(roster.voices[2].langCode, undefined, "…roster 行不带 langCode（那是 parseVoicePath 的字段，不是卡片字段）");

		const payload = ttsFormPayloadOf({ roster, wfStore: store, text: "สวัสดีครับ", language: "泰语", count: 2 });
		deepEq(payload.voices.map((row) => row.path), [VOICES[0], VOICES[1]], "language=泰语 只留泰语音色（F5 条目同样走这条筛选）");
		eq(payload.filter.language.code, "th", "filter 里回显归一后的 code=th");
		eq(payload.filter.language.token, "泰", "…token 是目录前缀用的「泰」");
		eq(payload.filter.matched, 2, "matched=2 / total=5");
		eq(payload.allVoices.length, 5, "筛过之后仍留 allVoices（卡片能改回全量）");
		eq(payload.workflow.name, "f5-tts", "workflow 行指向 F5 条目");
		eq(payload.defaults.count, 2, "count 进 1–4 区间");
		ok(payload.suggested.every((path) => VOICES.includes(path)), "suggested 只可能来自这张表");

		const plForm = ttsFormPayloadOf({ roster, wfStore: store, text: "Cześć", language: "pl" });
		deepEq(plForm.voices.map((row) => row.path), [VOICES[2]], "language=pl 命中波兰目录（0.6.0 新增的 pl 在筛选里可用）");
		const hiForm = ttsFormPayloadOf({ roster, wfStore: store, text: "नमस्ते", language: "hi" });
		deepEq(hiForm.voices.map((row) => row.path), [VOICES[3]], "…hi 命中印地目录");
		const genderForm = ttsFormPayloadOf({ roster, wfStore: store, text: "สวัสดี", language: "th", gender: "女" });
		deepEq(genderForm.voices.map((row) => row.path), [VOICES[1]], "语种 + 性别 双重筛选照旧生效");
		const missForm = ttsFormPayloadOf({ roster, wfStore: store, text: "hello", language: "法" });
		deepEq(missForm.voices.map((row) => row.path), VOICES, "没有匹配行时不掏空表格（退回全量，与 IndexTTS 一致）");
		eq(missForm.filter.language.code, "fr", "…filter 仍如实标出所求语种");

		const unsupported = ttsFormPayloadOf({ roster, wfStore: store, text: "مرحبا", language: "阿拉伯语", languageUnsupported: true, supportedLanguages: ["泰文", "多语种"] });
		deepEq(unsupported.voices, [], "unsupported 时清空音色表（卡片不渲染空矩阵）");
		deepEq(unsupported.supportedLanguages, ["泰文", "多语种"], "…并给出支持清单");
		match(unsupported.error ?? unsupported.note ?? JSON.stringify(unsupported), /.+/, "unsupported 载荷仍然可解释（不产生 undefined 键的 JSON）");
		ok(Object.values(unsupported).every((value) => value !== undefined), "载荷里没有 undefined 值（lossless-JSON 纪律）");
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/* ---------------------------------------- 8) the F5 parse never reaches into the repo's store */
{
	const rawIndex = read("store", "index.json");
	ok(!rawIndex.includes("f5-tts"), "store/index.json 没有 f5-tts 条目（本轮没有 seed 进 store/）");
	ok(!rawIndex.includes("minimax-h3-edit"), "store/index.json 没有 minimax-h3-edit 条目（同上）");
	ok(read("workflows", "f5-tts.json").includes('"local:F5-TH"'), "示例文件里保留 local:F5-TH 原值（解析测试覆盖真实形态）");
	const rosterless = parseVoiceOptions({ UnifiedTTSTextNode: { input: { optional: { [TTS_VOICE_INPUT]: [["voices_examples/泰-男性-口播/泰_男性-高.wav"], {}] } } } }, TTS_VOICE_NODE, TTS_VOICE_INPUT);
	eq(rosterless.length, 1, "parseVoiceOptions 在 F5 的 narrator_voice 上工作（默认 class/input 就是 UnifiedTTSTextNode.narrator_voice）");
	ok(typeof TTS_VOICE_NODE === "string" && TTS_VOICE_NODE === "UnifiedTTSTextNode", "TTS_VOICE_NODE 仍是 UnifiedTTSTextNode：两个引擎共用一个文本节点");
}

console.log(`verify-f5-tts: ${checks} checks passed`);
