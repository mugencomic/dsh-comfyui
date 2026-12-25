/*
 * 0.6.5 T14 (t46) — R19: importing a TTS entry binds the voice knobs by themselves.
 *
 * Before this round the thirteen knobs (max_chars_per_chunk / max_text_tokens_per_segment / temperature /
 * top_p / top_k + the eight IndexTTSEmotionOptionsNode weights) were bindable in the panel but had to be
 * wired one by one by the user. They are named identically to ComfyUI's own widget names, so autoBind can
 * take them the way R5 takes seeds: an UNCONNECTED input whose value is a finite number gets bound to the
 * placeholder of the SAME name. Nothing about the graph changes — autoBind only produces bindings, and the
 * run-time ladder (lib/runtime.js tts-param-defaults, pinned in tests/verify-tts-params.mjs §3b) fills an
 * unset bound knob with the value the graph already carries, so binding never rewrites the author's setup.
 *
 * What this suite is about: WHICH rows R19 adds (per entry, per node, per input), that it adds nothing for
 * connected / boolean / string inputs, that the same name on two nodes resolves to the natural-order
 * smallest node id, that the four non-tts kinds of every shipped workflow keep their exact binding set, and
 * that one spelling is shared by three places (lib/workflows.js TTS_PARAM_AUTOBIND ≡ lib/runtime.js
 * TTS_PARAM_SPECS keys ≡ the panel's PH_VOCAB_TTS) — a rename in one place must break this suite.
 *
 * Expectations are computed from the real JSON on disk (workflows/*.json, store/workflows/tts/*.json), not
 * typed by hand, except the fixed non-tts snapshot table below: that one is deliberately transcribed from
 * the binding table the PRE-change autoBind produced (2026-11-25 probe), because its whole job is to catch a
 * change. Offline: no network, no ComfyUI, no child process, nothing written.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { TTS_PARAM_AUTOBIND, autoBind } from "../lib/workflows.js";
import { TTS_PARAM_DEFAULTS, TTS_PARAM_SPECS } from "../lib/runtime.js";

let checks = 0;
const ok = (cond, what) => {
	checks += 1;
	assert.ok(cond, what);
};
const eq = (actual, expected, what) => {
	checks += 1;
	assert.equal(actual, expected, what);
};
const deepEq = (actual, expected, what) => {
	checks += 1;
	assert.deepEqual(actual, expected, what);
};
const read = (...parts) => readFileSync(fileURLToPath(new URL(`../${parts.join("/")}`, import.meta.url)), "utf8");
const graph = (...parts) => JSON.parse(read(...parts));

const row = (b) => [b.node, b.input, b.ph];
const rowsOf = (g, kind) => autoBind(g, kind).map(row);
const rowKey = (b) => (Array.isArray(b) ? b.join("\u0000") : `${b.node}\u0000${b.input}\u0000${b.ph}`);
/* 绑定表按「node\u0000input\u0000ph」排序后比较：R19 只在 tts 分支里追加行，非 tts 的行序本来就不受本轮影响，
   排序比较只主张「这一组绑定行一模一样」，不去主张顺序（顺序由 R 规则顺序决定，另在源码钉里管）。 */
const sortedRows = (list) => [...list].sort((a, b) => (rowKey(a) < rowKey(b) ? -1 : 1));
const phsOf = (g, kind) => autoBind(g, kind).map((b) => b.ph);

const SHIPPED = [
	"f5-tts.json",
	"krea2-t2i.json",
	"krea2-t2i-selector.json",
	"minimax-h3-edit.json",
	"minimax-h3-video.json",
	"qwen-image-edit-4slot.json",
	"qwen-image-edit-multi.json",
	"qwen2.1-t2i.json",
];
const NON_TTS_KINDS = ["image", "edit", "outpaint", "video"];

/* ---------------------------------------------------------------- 0) 词表：一份拼写，十三项 */
{
	deepEq(
		TTS_PARAM_AUTOBIND,
		["max_chars_per_chunk", "max_text_tokens_per_segment", "temperature", "top_p", "top_k", "Happy", "Angry", "Sad", "Surprised", "Afraid", "Disgusted", "Calm", "Melancholic"],
		"TTS_PARAM_AUTOBIND 就是这十三项，顺序也钉住（R19 按这个顺序绑，绑定表因此稳定）",
	);
	eq(TTS_PARAM_AUTOBIND.length, 13, "十三项：五个引擎参数 + 八枚情绪权重");
	deepEq([...TTS_PARAM_AUTOBIND].sort(), Object.keys(TTS_PARAM_SPECS).sort(), "绑定词表与运行期的闸门白名单是同一批名字（能绑的与能被 params 覆盖的必须一致）");
	deepEq([...TTS_PARAM_AUTOBIND].sort(), Object.keys(TTS_PARAM_DEFAULTS).sort(), "…也与默认表的键一致（绑上了就一定有值可填）");

	/* 面板那一侧（elite 的 PH_VOCAB_TTS）读不到就报错，不能默默放过：三处拼写必须同字。 */
	const clientSrc = read("client", "index.js");
	const vocab = clientSrc.slice(clientSrc.indexOf("const PH_VOCAB_TTS = ["), clientSrc.indexOf("const phVocabFor"));
	ok(vocab.length > 20 && vocab.includes("const PH_VOCAB_TTS = ["), "面板的 TTS 词表在 client/index.js 里找得到（这条断言是「三处一致」的前提）");
	for (const ph of TTS_PARAM_AUTOBIND) ok(vocab.includes(`"${ph}",`), `面板词表里有 ${ph}：面板能选的、服务端能绑的、闸门能收的是同一个拼写（改一处就会红这里）`);
	ok(!TTS_PARAM_AUTOBIND.some((ph) => ["text", "voice", "narrator_voice", "seed"].includes(ph)), "text/voice/seed/narrator_voice 不在 R19 里：它们由 R11/R5 与音色自动绑负责，R19 只管数值旋钮");
	const nonTtsVocab = clientSrc.slice(clientSrc.indexOf("const PH_VOCAB = ["), clientSrc.indexOf("const PH_VOCAB_TTS"));
	ok(!TTS_PARAM_AUTOBIND.some((ph) => nonTtsVocab.includes(`"${ph}",`)), "非 TTS 的词表里一个 TTS 旋钮都没有（否则 image/edit 也会去绑这些东西）");
}

/* ---------------------------------------------------------------- 1) 随包 F5 条目：只有这两处能被自动绑 */
{
	const f5 = graph("workflows", "f5-tts.json");
	const bound = autoBind(f5, "tts");
	deepEq(
		sortedRows(rowsOf(f5, "tts")),
		sortedRows([["2", "seed", "seed"], ["2", "text", "text"], ["2", "narrator_voice", "voice"], ["2", "max_chars_per_chunk", "max_chars_per_chunk"], ["8", "temperature", "temperature"]]),
		"F5 示例 tts 绑定表 = seed/text/voice 三条老绑定 + R19 的两条（#2.max_chars_per_chunk、#8.temperature）",
	);
	/* 契约写的是「F5 图里没有其它白名单输入」——实测不成立：文本节点上也带一个 max_chars_per_chunk。
	   这条断言把实测钉住，免得下次有人说「F5 只该多一条」。 */
	eq(bound.filter((b) => TTS_PARAM_AUTOBIND.includes(b.ph)).length, 2, "R19 在 F5 上只落两条，多一条少一条都是回归");
	eq(bound.filter((b) => TTS_PARAM_AUTOBIND.includes(b.ph)).map((b) => `${b.node}.${b.input}`).sort().join(","), "2.max_chars_per_chunk,8.temperature", "…就是这两处（节点.输入 逐字）");
	for (const b of bound.filter((b) => TTS_PARAM_AUTOBIND.includes(b.ph))) eq(b.ph, b.input, `${b.node}.${b.input}：ph 名与 ComfyUI 输入名逐字一致（下游没有翻译层）`);
	ok(!bound.some((b) => ["nfe_step", "cfg_strength", "speed", "enable_chunking", "chunk_combination_method", "batch_size", "silence_between_chunks_ms"].includes(b.ph)), "引擎/分块的其它数值输入不在词表里 ⇒ 不绑（那些是作者的风格设定，不是本轮要开的口子）");
}

/* ---------------------------------------------------------------- 2) 用户自己的 IndexTTS 条目：十三项全绑上 */
{
	const g = graph("store", "workflows", "tts", "index2.5-TTS.json");
	const bound = autoBind(g, "tts");
	/* 期望从图里现算：未连线 + 有限 number + 名字在词表里的输入，一个不落。 */
	const expect = [];
	for (const [node, def] of Object.entries(g)) {
		const inputs = def?.inputs;
		if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) continue;
		for (const [input, value] of Object.entries(inputs)) {
			if (Array.isArray(value)) continue;
			if (typeof value !== "number" || !Number.isFinite(value)) continue;
			if (!TTS_PARAM_AUTOBIND.includes(input)) continue;
			expect.push([node, input, input]);
		}
	}
	ok(expect.length >= 13, `这张图本身就有 ${expect.length} 个白名单数值输入（IndexTTS 三件套齐全，用户不用手点）`);
	deepEq(sortedRows(bound.filter((b) => TTS_PARAM_AUTOBIND.includes(b.ph)).map((b) => [b.node, b.input, b.ph])), sortedRows(expect), "每一个未连线的白名单数值输入都拿到了同名绑定（期望从图里现算，不是手抄）");
	const byPh = new Map(bound.map((b) => [b.ph, b]));
	for (const ph of TTS_PARAM_AUTOBIND) {
		const b = byPh.get(ph);
		ok(b !== undefined, `${ph}：绑定存在`);
		if (b !== undefined) eq(typeof g[b.node]?.inputs?.[b.input], "number", `…绑到的位置在图里确实是个数值输入（${b.node}.${b.input}）`);
	}
	ok(bound.some((b) => b.ph === "text" && b.input === "text"), "R11 的 text 绑定还在（R19 不抢、也不影响它）");
	ok(bound.some((b) => b.ph === "voice" && b.input === "narrator_voice"), "R11 的 voice 绑定还在（同上）");
	ok(bound.some((b) => b.ph === "seed" && b.input === "seed"), "R5 的 seed 绑定还在（同上）");
	eq(new Set(bound.map((b) => `${b.node}\u0000${b.input}`)).size, bound.length, "没有重复的绑定行（同一个输入不会被绑两次）");
	eq(new Set(bound.filter((b) => TTS_PARAM_AUTOBIND.includes(b.ph)).map((b) => b.ph)).size, TTS_PARAM_AUTOBIND.length, "十三项各绑一处（一个 ph 不会被两条行抢）");
}

/* ---------------------------------------------------------------- 3) 非 TTS 四类：绑定表逐字节不变（固定快照）
   这张 CSV 快照逐字抄自 tests/verify-minimax-prompt-bind.mjs §5 那份自 t1 基线冻结、0.6.4 时仍全绿的表
   （它的注释自己就写着「任何漂移都是规则回归，不是示例更新」）。抄过来而不是现场算，是为了让 R19 一旦
   漏到别的 kind 上就会红；连 ph 的**顺序**都钉住，因为绑定顺序由 R 规则顺序决定，R19 只在 tts 分支里追加。
   0.9.8 需求①给这张表开了一格受控例外：kind=edit 时，只要这张图还没有任何一条绑定拥有 width/height，
   R21 就在表尾补那两行（krea2-t2i-selector / minimax-h3-edit / minimax-h3-video 三份如此；另外五份要么早就
   带宽高行、要么图里没有宽高输入，一个字节都没动）。image / outpaint / video 三类仍是原快照，所以「R19 漏到
   别的 kind」这条红线照旧有效 —— 例外只写在 edit 那一列里。
    0.9.10 R1/R23 再开一格受控例外，而且只认这两份图，因为它们是八份示例里唯二含 R1 缩放 class 的：
    minimax-h3-edit（#146 ImageScaleToTotalPixels ⇒ 它自己的 upscale_method 一枚 resize_algorithm）与
    qwen2.1-t2i（#490 ImageResizeKJv2 ⇒ upscale_method / keep_proportion / divisible_by 三枚；它的 width/height
    是连线，所以画布宽高两行仍归 R9 的标题常量）。新增行都排在 R9 之后、R21 强制宽高之前；其余六份一个字节没动，
    tts 那一列也不受影响（R23 不在 tts 的 kind 名单里）⇒ 「R19 漏到别的 kind」与「无关示例漂移」两条红线照旧。 */
{
	const SNAPSHOT = {
		"f5-tts.json": { image: "seed", edit: "seed", outpaint: "seed", video: "seed" },
		"krea2-t2i.json": { image: "prompt,seed,steps,cfg,width,height", edit: "prompt,seed,steps,cfg,width,height", outpaint: "prompt,seed,steps,cfg,width,height", video: "prompt,seed,steps,cfg,width,height" },
		"krea2-t2i-selector.json": { image: "prompt,seed,steps,cfg,megapixel,multiple,aspect_ratio", edit: "prompt,seed,steps,cfg,megapixel,multiple,aspect_ratio,width,height", outpaint: "prompt,seed,steps,cfg,megapixel,multiple,aspect_ratio", video: "prompt,seed,steps,cfg,megapixel,multiple,aspect_ratio" },
		"minimax-h3-edit.json": { image: "image_name,prompt,seed,steps,resize_algorithm", edit: "image_name,image_name2,image_name3,image_name4,prompt,seed,steps,denoise,resize_algorithm,width,height", outpaint: "image_name,prompt,seed,steps,resize_algorithm", video: "image_name,image_name2,image_name3,image_name4,prompt,seed,steps,resize_algorithm" },
		"minimax-h3-video.json": { image: "image_name,prompt,seed,steps,megapixel,multiple,aspect_ratio", edit: "image_name,image_name2,image_name3,image_name4,prompt,seed,steps,denoise,megapixel,multiple,aspect_ratio,width,height", outpaint: "image_name,prompt,seed,steps,megapixel,multiple,aspect_ratio", video: "image_name,image_name2,image_name3,image_name4,prompt,seed,steps,stage1_steps,megapixel,multiple,aspect_ratio,duration,video_name,video_name2,audio_name,audio_name2,upscale" },
		"qwen-image-edit-4slot.json": { image: "image_name,prompt,negative,seed,cfg,width,height,steps", edit: "image_name,image_name2,image_name3,image_name4,prompt,negative,seed,cfg,denoise,width,height,steps", outpaint: "image_name,prompt,negative,seed,cfg,width,height,steps", video: "image_name,image_name2,image_name3,image_name4,prompt,negative,seed,cfg,width,height,steps" },
		"qwen-image-edit-multi.json": { image: "image_name,prompt,prompt,negative,seed,seed,steps,cfg,width,height", edit: "image_name,prompt,prompt,negative,seed,seed,steps,cfg,denoise,width,height", outpaint: "image_name,prompt,prompt,negative,seed,seed,steps,cfg,width,height", video: "image_name,prompt,prompt,negative,seed,seed,steps,cfg,width,height" },
		"qwen2.1-t2i.json": { image: "prompt,prompt,negative,seed,seed,steps,cfg,width,height,resize_algorithm,resize_mode,resize_multiple_of", edit: "prompt,prompt,negative,seed,seed,steps,cfg,denoise,width,height,resize_algorithm,resize_mode,resize_multiple_of", outpaint: "prompt,prompt,negative,seed,seed,steps,cfg,width,height,resize_algorithm,resize_mode,resize_multiple_of", video: "prompt,prompt,negative,seed,seed,steps,cfg,width,height,resize_algorithm,resize_mode,resize_multiple_of" },
	};
	eq(Object.keys(SNAPSHOT).length, SHIPPED.length, "快照覆盖全部八份随包示例");
	let groups = 0;
	for (const name of SHIPPED) {
		const g = graph("workflows", name);
		for (const kind of NON_TTS_KINDS) {
			groups += 1;
			eq(autoBind(g, kind).map((b) => b.ph).join(","), SNAPSHOT[name][kind], `${name} × kind=${kind}：绑定表与改动前逐字相同（含顺序；R19 在 tts 分支里，够不着别的 kind）`);
			ok(!autoBind(g, kind).some((b) => TTS_PARAM_AUTOBIND.includes(b.ph)), `…${name} × ${kind} 里没有任何 TTS 旋钮绑定（最直接的「不越界」检查）`);
		}
	}
	eq(groups, 32, "八份示例 × 四类 = 32 组快照全部比过");
	for (const name of SHIPPED) {
		const g = graph("workflows", name);
		for (const kind of NON_TTS_KINDS) {
			deepEq(autoBind(g, kind), autoBind(structuredClone(g), kind), `${name} × ${kind}：autoBind 不写图，也不依赖上一轮的图状态`);
		}
	}
}

/* ---------------------------------------------------------------- 4) 什么样的输入不绑：连线 / 布尔 / 字符串 */
{
	const g = {
		"1": { class_type: "UnifiedTTSTextNode", inputs: { text: "念这句", top_p: ["7", 0], enable_chunking: true, chunk_combination_method: "auto", temperature: "0.7", max_chars_per_chunk: 250 } },
		"7": { class_type: "SomeProducer", inputs: { anything: 1 } },
	};
	const bound = autoBind(g, "tts").filter((b) => TTS_PARAM_AUTOBIND.includes(b.ph));
	deepEq(bound.map((b) => `${b.node}.${b.input}->${b.ph}`), ["1.max_chars_per_chunk->max_chars_per_chunk"], "同一种节点里：连线的不绑（值是别的节点算的）、布尔不绑、字符串不绑，只有有限 number 才绑");
	ok(!bound.some((b) => b.input === "top_p"), "…连了线的 top_p 不绑：绑上去再补默认值就是拿数盖一条线");
	ok(!bound.some((b) => b.input === "temperature"), "…写成字符串 \"0.7\" 的 temperature 不绑（R19 只认数值 widget；这种手写占位另有来路）");
	ok(!bound.some((b) => b.input === "enable_chunking"), "…布尔开关不绑：它不是可缩放的参数，绑了也没法用 number 表达");
}

/* ---------------------------------------------------------------- 5) 同名多节点：取自然序最小的 node id */
{
	const g = {
		"10": { class_type: "IndexTTSEngineNode", inputs: { top_k: 60, temperature: 1.2 } },
		"2": { class_type: "IndexTTSEngineNode", inputs: { top_k: 20, temperature: 0.4 } },
		"459:458": { class_type: "IndexTTSEngineNode", inputs: { top_k: 30 } },
	};
	const bound = autoBind(g, "tts").filter((b) => TTS_PARAM_AUTOBIND.includes(b.ph));
	deepEq(bound.map((b) => `${b.node}.${b.input}->${b.ph}`).sort(), ["2.temperature->temperature", "2.top_k->top_k"], "同一个名字散在多个节点上 ⇒ 绑 node id 自然序最小的那个（#2 胜 #10，也胜 #459:458）");
	eq(new Set(bound.map((b) => b.ph)).size, bound.length, "…且每个 ph 只绑一处（不会给同一个参数写两条绑定）");
	const again = autoBind(g, "tts").filter((b) => TTS_PARAM_AUTOBIND.includes(b.ph)).map((b) => b.node);
	deepEq([...new Set(again)], ["2"], "…结果稳定可复现：只落在 #2，不依赖 ComfyUI 的键序（换台机器导出也不会变）");
}

/* ---------------------------------------------------------------- 6) 源码钉：R19 只在 tts 分支里，且只有一处 */
{
	const wfSrc = read("lib", "workflows.js");
	ok(/export const TTS_PARAM_AUTOBIND = Object\.freeze\(\[/.test(wfSrc), "词表导出且 frozen（面板/运行期/绑定三处共享同一份拼写的锚点）");
	const r19 = wfSrc.indexOf("for (const ph of TTS_PARAM_AUTOBIND)");
	eq((wfSrc.match(/for \(const ph of TTS_PARAM_AUTOBIND\)/g) ?? []).length, 1, "R19 的循环全文件只有一处（不会在别的 kind 分支里再抄一遍）");
	const ttsAt = wfSrc.indexOf('if (kind === "tts")');
	ok(ttsAt > 0, "autoBind 里确实有 kind === \"tts\" 分支（R11 那一段）");
	ok(r19 > ttsAt && r19 - ttsAt < 2000, "…R19 紧跟在 tts 分支里（离 ttsAt 不到 2000 字符）：非 TTS 的 kind 走不到它");
	ok(wfSrc.indexOf("VOICE_INPUT_NAME_RE") < r19, "…且在 R11 的 text/voice 之后：老绑定先占位，R19 只捡剩下的（taken 去重）");
	ok(wfSrc.includes('typeof row.value === "number" && Number.isFinite(row.value)'), "…R19 的门槛写在源码里：只认未连线的有限数值输入");
	ok(wfSrc.includes("compareNodeIds(a.node, b.node)"), "…同名多节点按 compareNodeIds 排序（自然序，#2 先于 #10）");
}

/* ---------------------------------------------------------------- 7) 绑定只是绑定：图不动、跑两次不变、条目重导入稳定 */
{
	for (const name of SHIPPED) {
		const g = graph("workflows", name);
		const before = JSON.stringify(g);
		autoBind(g, "tts");
		eq(JSON.stringify(g), before, `${name}：autoBind 之后图逐字节不变（绑定不改作者的 max_chars_per_chunk 等字面值）`);
		deepEq(rowsOf(g, "tts"), rowsOf(structuredClone(g), "tts"), `…${name}：再算一次绑定表完全相同（幂等，面板重复「重新分析」不会累积绑定）`);
	}
	const f5 = graph("workflows", "f5-tts.json");
	eq(f5["2"].inputs.max_chars_per_chunk, 400, "F5 作者的分块设定 400 还在图里（绑定不写图这条的具体证据）");
}

console.log(`ALL PASS — ${checks} checks（R19：TTS 数值旋钮导入自动绑定 + 词表三方一致 + 非 TTS 绑定表不变）`);
