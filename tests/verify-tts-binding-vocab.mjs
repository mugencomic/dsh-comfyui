#!/usr/bin/env node
/* 0.6.3 C7（t39）：编辑页绑定词表按 kind 分发 —— 离线套件（零网络、零子进程、零写盘）。
 * 做法：把 client/index.js 里新增的四件东西（PH_VOCAB / PH_VOCAB_TTS / phVocabFor / phOptionsFor）
 * 从【未剥注释的源码】切出来 new Function 真跑，再钉 renderCandidateRow 的接线形状。
 * 覆盖：
 *   §1 phVocabFor 五 kind 分发（tts 收窄；image/edit/outpaint/video 返回 PH_VOCAB 本身；脏 kind 兜底不抛错）
 *   §2 TTS 排除项逐项不存在（15 项：image / image_name / image_name2..4 / image_subfolder / width / height /
 *      negative / left / right / top / bottom / cfg / denoise）
 *   §3 TTS 新增项逐项存在且顺序稳定（16 项逐位；八枚情绪开关的首字母大写；小写变体绝迹）
 *   §4 非 tts 四种 kind 与「0.6.2 的 29 项快照 + 0.8.6 t17 补的 image_name5..8」逐字相等（期望表 33 项）
 *   §5 phOptionsFor：bound 不在词表时仍补成可选项（不丢旧绑定）、bound 在词表时不重复、
 *      空 bound / __custom / 脏 bound 的形状，以及（不绑定）与 自定义… 两档永远在首尾
 *   §6 renderCandidateRow 接线钉：pinned 字面量仍在、走 phVocabFor(kind)/phOptionsFor(kind, bound)、
 *      selValue 与自定义输入框同用 boundInVocab、setBinding 路径不变
 *   §7 防回退：PH_VOCAB 字面量未被动、WorkflowPanel 有 kind 形参、C6/C4 既有机制未被牵连
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = readFileSync(join(ROOT, "client", "index.js"), "utf8");

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (cond) return;
	failed += 1;
	console.log(`FAILED: ${what}`);
};
const eq = (a, b, what) => ok(JSON.stringify(a) === JSON.stringify(b), `${what}（实得 ${JSON.stringify(a)}，期望 ${JSON.stringify(b)}）`);

/* ---------------- 切片 ---------------- */
const arrayLiteral = (startNeedle, what) => {
	const start = SRC.indexOf(startNeedle);
	ok(start >= 0, `${what} 锚点在源码里存在（${startNeedle}）`);
	if (start < 0) return [];
	const end = SRC.indexOf("];", start);
	ok(end > start, `${what} 的数组字面量有结尾`);
	const text = SRC.slice(start, end + 2).replace(/^\s*const\s+\w+\s*=\s*/, "");
	return new Function(`return ${text};`)();
};
const braceBalance = (fromIdx) => {
	let depth = 0;
	for (let i = fromIdx; i < SRC.length; i += 1) {
		if (SRC[i] === "{") depth += 1;
		else if (SRC[i] === "}" && (depth -= 1) === 0) return SRC.slice(fromIdx, i + 1);
	}
	return "";
};
const fnSlice = (needle, what) => {
	const at = SRC.indexOf(needle);
	ok(at >= 0, `${what} 锚点在源码里存在（${needle}）`);
	if (at < 0) return "";
	/* braceBalance 从第一个大括号起算并返回那一段，长度要加回大括号之前的锚点偏移，
	 * 否则切片会短掉「=> {」那段，尾巴落在字符串中间（SyntaxError）。 */
	const braceIdx = SRC.indexOf("{", at);
	const body = braceBalance(braceIdx);
	ok(body.length > 20, `${what} 的函数体切片非空`);
	return SRC.slice(at, braceIdx + body.length);
};
/* 单行箭头函数没有函数体大括号，只能按行切（按大括号切会吞掉下一条 const） */
const lineSlice = (needle, what) => {
	const at = SRC.indexOf(needle);
	ok(at >= 0, `${what} 锚点在源码里存在（${needle}）`);
	if (at < 0) return "";
	const nl = SRC.indexOf("\n", at);
	const line = SRC.slice(at, nl).trim();
	ok(line.endsWith(";"), `${what} 是一整行以分号结尾的表达式`);
	return line;
};

const PH_VOCAB = arrayLiteral("const PH_VOCAB = [", "PH_VOCAB");
const PH_VOCAB_TTS = arrayLiteral("const PH_VOCAB_TTS = [", "PH_VOCAB_TTS");
const VOCAB_FN = lineSlice("const phVocabFor = ", "phVocabFor");
const OPTIONS_FN = fnSlice("const phOptionsFor = ", "phOptionsFor");
ok(VOCAB_FN.includes("PH_VOCAB_TTS") && VOCAB_FN.includes("PH_VOCAB"), "phVocabFor 的整行切片里同时提到两张表（没被切短）");
ok(!OPTIONS_FN.includes("const phVocabFor"), "phOptionsFor 的切片没有把 phVocabFor 吞进来（两条各自独立求值）");
const RULES = new Function(
	"PH_VOCAB",
	"PH_VOCAB_TTS",
	`${VOCAB_FN}\n${OPTIONS_FN};\nreturn { phVocabFor, phOptionsFor };`,
)(PH_VOCAB, PH_VOCAB_TTS);
const { phVocabFor, phOptionsFor } = RULES;
ok(typeof phVocabFor === "function" && typeof phOptionsFor === "function", "两条纯函数能被 new Function 求值成函数");

/* 0.6.2 那份全局词表的逐字快照（t39 只加 tts 分支，这份一字未改） */
const SNAPSHOT_062 = [
	"prompt",
	"negative",
	"seed",
	"width",
	"height",
	"steps",
	"cfg",
	"denoise",
	"left",
	"right",
	"top",
	"bottom",
	"text",
	"voice",
	"image_name",
	"image_name2",
	"image_name3",
	"image_name4",
	"image_subfolder",
	"megapixel",
	"multiple",
	"aspect_ratio",
	"upscale",
	"stage1_steps",
	"duration",
	"video_name",
	"video_name2",
	"audio_name",
	"audio_name2",
];
/* 0.8.6 t17（需求① R6 配套）：客户端 PH_VOCAB 在 image_name4 之后补 image_name5..8（与服务端
   lib/workflows.js 的 PH_VOCAB / IMAGE_SLOT_PH 同源，新绑定才不至于在面板上落进「自定义」）。
   上面那份 0.6.2 的 29 项快照【一字不动】——它仍是 tts 交集与历史口径的参照；只在它上面按位插入
   四枚 image 槽位名拼出【当时】的期望表，29 + 4 = 33 项。
   0.9.6 需求②（T7/C2）：词表末尾再加 mask_name（局部重绘蒙版占位符 {{mask_name}}，与服务端
   lib/workflows.js 同源）⇒ 当时期望表 33 + 1 = 34 项；SNAPSHOT_062 仍旧一字不动。
   0.9.10 需求①（R1，T17）：表尾再接七枚缩放占位符（{{resize_*}}，名字与顺序和服务端
   lib/workflows.js:169 的 RESIZE_PH 逐字同源）⇒ 当前期望表 34 + 7 = 41 项；mask_name 的位次
   一位没挪（那时它是倒数第八枚），SNAPSHOT_062 仍然一字不动。
   1.0.1 需求②（R2）：表尾再接一枚 mask_color（DrawMaskOnImage 的 color 输入要有名可绑，与服务端
   lib/workflows.js 同源）⇒ 期望表 41 + 1 = 42 项；mask_name 现在倒数第九枚，那七枚 resize_* 一位没挪。 */
const IMAGE_SLOT_EXT = ["image_name5", "image_name6", "image_name7", "image_name8"];
const MASK_SLOT_EXT = ["mask_name"];
const RESIZE_SLOT_EXT = ["resize_algorithm", "resize_mode", "resize_width", "resize_height", "resize_scale_value", "resize_scale_side", "resize_multiple_of"];
const MASK_COLOR_EXT = ["mask_color"];
const EXPECTED_VOCAB = (() => {
	const at = SNAPSHOT_062.indexOf("image_name4");
	return [...SNAPSHOT_062.slice(0, at + 1), ...IMAGE_SLOT_EXT, ...SNAPSHOT_062.slice(at + 1), ...MASK_SLOT_EXT, ...RESIZE_SLOT_EXT, ...MASK_COLOR_EXT];
})();
eq(EXPECTED_VOCAB.length, 42, "期望表 = 0.6.2 的 29 项 + image_name5..8 四枚 + mask_name + resize_* 七枚 + mask_color（42 项）");
eq(EXPECTED_VOCAB.filter((ph) => IMAGE_SLOT_EXT.includes(ph)), IMAGE_SLOT_EXT, "四枚新槽位名在期望表里按 5→8 的顺序出现一次");
eq(EXPECTED_VOCAB[EXPECTED_VOCAB.length - 9], "mask_name", "mask_name 的位次一位没挪（后来追加的八枚排在它后面，旧项不搬家）");
eq(EXPECTED_VOCAB.slice(EXPECTED_VOCAB.length - 8, EXPECTED_VOCAB.length - 1), RESIZE_SLOT_EXT, "七枚 resize 槽位名按服务端 RESIZE_PH 的顺序排在倒数第二组，各出现一次");
eq(EXPECTED_VOCAB.at(-1), "mask_color", "1.0.1 的 mask_color 排在最末位（只追加，不动任何旧项）");
/* 契约要求的 tts 词表（顺序也是契约给的顺序；0.6.3 C8 在 voice 之后补 narrator_voice，其余 15 项不动） */
const TTS_WANT = [
	"text",
	"voice",
	"narrator_voice",
	"seed",
	"max_chars_per_chunk",
	"max_text_tokens_per_segment",
	"temperature",
	"top_p",
	"top_k",
	"Happy",
	"Angry",
	"Sad",
	"Surprised",
	"Afraid",
	"Disgusted",
	"Calm",
	"Melancholic",
];

/* ---------------- §1 分发 ---------------- */
eq(phVocabFor("tts"), TTS_WANT, "phVocabFor(\"tts\") 就是契约那张 tts 表");
eq(phVocabFor("tts").length, 17, `phVocabFor("tts") 是 17 项（0.6.3 C8 补 narrator_voice 后；实得 ${phVocabFor("tts").length}）`);
ok(phVocabFor("tts").includes("voice") && phVocabFor("tts").includes("narrator_voice"), "voice 与 narrator_voice 两项同时在 tts 词表里（voice 保留，没被替换掉）");
eq(phVocabFor("tts").indexOf("narrator_voice"), phVocabFor("tts").indexOf("voice") + 1, "narrator_voice 紧邻 voice 之后，仅此一处新增");
for (const kind of ["image", "edit", "outpaint", "video"]) {
	eq(phVocabFor(kind), EXPECTED_VOCAB, `phVocabFor(${JSON.stringify(kind)}) 与当前期望表逐字相等`);
}
const IMG = phVocabFor("image");
for (const kind of ["edit", "outpaint", "video"]) ok(phVocabFor(kind) === IMG, `phVocabFor(${JSON.stringify(kind)}) 与 image 是同一份引用（四种 kind 零差异，不是复制出来的副本）`);
ok(phVocabFor("tts") !== IMG && phVocabFor("tts") !== PH_VOCAB, "tts 走的是另一份表，且没有复用 PH_VOCAB");
for (const dirty of [null, undefined, "", "bogus", "TTS", " tts", 0, 42, {}, []]) {
	eq(phVocabFor(dirty), EXPECTED_VOCAB, `脏/未知 kind ${JSON.stringify(dirty)} 兜底回全局词表（不抛错、不收窄）`);
}
ok(phVocabFor("TTS") === phVocabFor("image"), "kind 大小写敏感：\"TTS\" 不等于 tts，按未知名兜底");

/* ---------------- §2 TTS 排除项逐项 ---------------- */
for (const gone of ["image", "image_name", "image_name2", "image_name3", "image_name4", "image_subfolder", "width", "height", "negative", "left", "right", "top", "bottom", "cfg", "denoise"]) {
	ok(!TTS_WANT.includes(gone), `tts 词表里不存在 ${gone}`);
	ok(!PH_VOCAB_TTS.includes(gone), `PH_VOCAB_TTS 字面量里也不存在 ${gone}`);
}
ok(PH_VOCAB.includes("width") && PH_VOCAB.includes("cfg") && PH_VOCAB.includes("image_name"), "这些项在 PH_VOCAB 里仍然存在（只是 tts 不再看到它们）");

/* ---------------- §3 TTS 新增项逐项 + 顺序 + 大小写 ---------------- */
eq(PH_VOCAB_TTS, TTS_WANT, "PH_VOCAB_TTS 字面量与契约表逐字逐序相等");
for (const [i, ph] of TTS_WANT.entries()) ok(PH_VOCAB_TTS.indexOf(ph) === i, `PH_VOCAB_TTS[${i}] === ${ph}（顺序稳定）`);
for (const ph of ["max_chars_per_chunk", "max_text_tokens_per_segment", "temperature", "top_p", "top_k"]) {
	ok(PH_VOCAB_TTS.includes(ph), `tts 新增切割/采样参数 ${ph} 在表里`);
	ok(PH_RE_OK(ph), `${ph} 是合法占位符名（能被 PH_RE 收）`);
}
for (const mood of ["Happy", "Angry", "Sad", "Surprised", "Afraid", "Disgusted", "Calm", "Melancholic"]) {
	ok(PH_VOCAB_TTS.includes(mood), `tts 情绪开关 ${mood} 在表里`);
	ok(!PH_VOCAB_TTS.includes(mood.toLowerCase()), `${mood} 的首字母大写不能退化成 ${mood.toLowerCase()}（占位符名要落到图里的输入名）`);
}
eq(SNAPSHOT_062.filter((ph) => !PH_VOCAB_TTS.includes(ph)).length, SNAPSHOT_062.length - PH_VOCAB_TTS.filter((ph) => SNAPSHOT_062.includes(ph)).length, "tts 与旧表的交集只是 text/voice/seed 这一类共有项");
eq(PH_VOCAB_TTS.filter((ph) => SNAPSHOT_062.includes(ph)), ["text", "voice", "seed"], "tts 表里来自旧表的项恰是 text/voice/seed 三项");

/* ---------------- §3b 词表与真节点 inputs 对齐（只读旁证） ---------------- */
// 八枚情绪的大小写不是我自己拟的：lib/runtime.js 里有一份服务端白名单常量，两份必须逐字同序。
const RT_SRC = readFileSync(join(ROOT, "lib/runtime.js"), "utf8");
const emoAt = RT_SRC.indexOf('export const TTS_EMOTION_KEYS = Object.freeze([');
ok(emoAt >= 0, "lib/runtime.js 里 TTS_EMOTION_KEYS 常量定位得到");
const rtEmo = JSON.parse(RT_SRC.slice(emoAt, RT_SRC.indexOf("]);", emoAt) + 1).replace("export const TTS_EMOTION_KEYS = Object.freeze(", ""));
eq(rtEmo, PH_VOCAB_TTS.filter((ph) => rtEmo.includes(ph)), "TTS_EMOTION_KEYS 的八枚情绪都在 tts 词表里，名称与顺序逐字相同（改名/改大小写会立刻红）");
// 真实 TTS 条目的输入名（store 只读 JSON.parse，不写盘）：这些参数确实落在图里的输入名上。
const realEntry = JSON.parse(readFileSync(join(ROOT, "store/workflows/tts/index2.5-TTS.json"), "utf8"));
const realInputs = [...new Set(Object.values(realEntry).flatMap((node) => Object.keys(node.inputs || {})))];
ok(realInputs.includes("narrator_voice"), "真条目 UnifiedTTSTextNode 的音色输入名确实是 narrator_voice（F5 与 IndexTTS 共用这个节点）");
ok(PH_VOCAB_TTS.includes("narrator_voice") && PH_VOCAB_TTS.includes("voice"), "0.6.3 C8：两个音色名都在 tts 词表里，真条目的音色绑定直接命中词表而不是靠补项保命");
eq(
	["max_text_tokens_per_segment", "temperature", "top_p", "top_k", "max_chars_per_chunk", "text", "seed"].filter((n) => realInputs.includes(n)),
	["max_text_tokens_per_segment", "temperature", "top_p", "top_k", "max_chars_per_chunk", "text", "seed"],
	"tts 词表里这七项确实出现在真条目的真实输入名里",
);

function PH_RE_OK(ph) {
	return /^[A-Za-z_][A-Za-z0-9_]*$/.test(ph);
}

/* ---------------- §4 非 tts 与当前期望表逐字相等 ---------------- */
eq(PH_VOCAB, EXPECTED_VOCAB, "PH_VOCAB 源码字面量 = 0.6.2 的 29 项快照按位插入 image_name5..8、末尾追加 mask_name、再接七枚 resize_*、1.0.1 再接 mask_color 后的 42 项（快照本体未动）");
ok(PH_VOCAB.length === 42, `PH_VOCAB 是 42 项（0.9.10 之前是 34，0.9.10 追加七枚 resize_*，1.0.1 追加一枚 mask_color；实得 ${PH_VOCAB.length}）`);
/* 0.9.6 需求②：inpaint 这一枚 kind 也走全局词表（没有独立的 inpaint 词表分支）。 */
for (const kind of ["image", "edit", "outpaint", "video", "inpaint"]) ok(phVocabFor(kind).length === 42, `phVocabFor(${JSON.stringify(kind)}).length === 42`);
eq(phVocabFor("inpaint"), EXPECTED_VOCAB, "phVocabFor(\"inpaint\") 与非 tts 全局表逐字相等（含 mask_name）");
ok(phVocabFor("inpaint").includes("mask_name"), "inpaint 词表里有 mask_name（局部重绘绑定不至于落进「自定义」）");
/* 0.8.6 t17：1..4 的名字与顺序一字不动，四枚新名紧接 image_name4（不是追加到表尾，也不是另一张表） */
eq(PH_VOCAB.slice(PH_VOCAB.indexOf("image_name"), PH_VOCAB.indexOf("image_name4") + 1), ["image_name", "image_name2", "image_name3", "image_name4"], "image_name..4 仍在各自原位、顺序不变");
eq(PH_VOCAB.slice(PH_VOCAB.indexOf("image_name4") + 1, PH_VOCAB.indexOf("image_name4") + 5), IMAGE_SLOT_EXT, "image_name5..8 紧接 image_name4 之后，按 5→8 顺序");
eq(PH_VOCAB.indexOf("image_subfolder"), PH_VOCAB.indexOf("image_name8") + 1, "image_subfolder 仍在整块 image 槽位名之后（只插入了四枚，没挤掉别的位置语义）");
ok(!PH_VOCAB_TTS.includes("image_name5"), "PH_VOCAB_TTS 一个字符都没动：不含 image_name5");
eq(SRC.split("const PH_VOCAB = [").length - 1, 1, "PH_VOCAB 只有一处定义（没有第二份偷偷收窄的表）");

/* ---------------- §5 phOptionsFor ---------------- */
const head = (list) => list[0];
const tail = (list) => list[list.length - 1];
const valuesOf = (list) => list.map((option) => option.value);

const ttsEmpty = phOptionsFor("tts", "");
eq(valuesOf(ttsEmpty), ["", ...TTS_WANT, "__custom"], "tts + 空 bound：（不绑定）+ 17 项 + 自定义…");
eq(head(ttsEmpty), { value: "", label: "（不绑定）" }, "首项是（不绑定）");
eq(tail(ttsEmpty), { value: "__custom", label: "自定义…" }, "末项是 自定义…");
eq(valuesOf(phOptionsFor("image", "")), ["", ...EXPECTED_VOCAB, "__custom"], "image + 空 bound：当前期望表（33 项）＋首尾两档逐字相等");

const ttsVoice = phOptionsFor("tts", "voice");
eq(valuesOf(ttsVoice), valuesOf(ttsEmpty), "tts + bound 已在表内：不追加重复项");
ok(valuesOf(ttsVoice).filter((v) => v === "voice").length === 1, "voice 在 tts 选项里只出现一次");

/* 0.6.3 C8：narrator_voice 已进词表 ⇒ 命中词表（不靠补项）；不在词表的旧名仍补项 */
const ttsNarrator = phOptionsFor("tts", "narrator_voice");
eq(valuesOf(ttsNarrator), valuesOf(ttsEmpty), `tts + bound=narrator_voice 的选项表与空 bound 逐字相同（${valuesOf(ttsNarrator).length} 项，没补任何尾项）`);
eq(valuesOf(ttsNarrator).filter((v) => v === "narrator_voice").length, 1, "narrator_voice 在 tts 选项里只出现一次（词表项，不是补项）");
eq(valuesOf(ttsNarrator).indexOf("narrator_voice"), 1 + TTS_WANT.indexOf("narrator_voice"), "narrator_voice 排在词表原位（紧跟 voice），不在 自定义… 之前那种补项位");
const ttsLegacy = phOptionsFor("tts", "legacy_random");
eq(valuesOf(ttsLegacy), ["", ...TTS_WANT, "legacy_random", "__custom"], "tts + 词表外的旧绑定仍原样补进选项（0.6.3 C8 没有削弱这条兼容）");
eq(ttsLegacy[ttsLegacy.length - 2], { value: "legacy_random", label: "legacy_random" }, "词表外旧绑定仍排在 自定义… 之前，可显示可保持选中");

const ttsCfg = phOptionsFor("tts", "cfg");
ok(valuesOf(ttsCfg).filter((v) => v === "cfg").length === 1, "tts 旧条目里绑过 cfg：仍作为可选项出现一次（不静默丢绑定）");
eq(ttsCfg[ttsCfg.length - 2], { value: "cfg", label: "cfg" }, "补进来的旧绑定排在 自定义… 之前");
eq(valuesOf(ttsCfg), ["", ...TTS_WANT, "cfg", "__custom"], "tts + bound=cfg 的完整选项表");
const ttsBoth = phOptionsFor("tts", "老式自定义名");
eq(valuesOf(ttsBoth), ["", ...TTS_WANT, "老式自定义名", "__custom"], "tts + 任意旧绑定名也原样补进选项（保留可显示、可选中）");
eq(valuesOf(phOptionsFor("image", "foo")), ["", ...EXPECTED_VOCAB, "foo", "__custom"], "image + 词表外 bound 也补项（纯函数口径统一，非 tts 的行仍走那份字面列表）");

eq(valuesOf(phOptionsFor("tts", "__custom")), valuesOf(ttsEmpty), "bound === __custom 不重复补项（自定义档本来就在）");
for (const dirty of [null, undefined, 0, 42, {}, [], true]) {
	eq(valuesOf(phOptionsFor("tts", dirty)), valuesOf(ttsEmpty), `脏 bound ${JSON.stringify(dirty)} 不被补成选项，也不抛错`);
}
ok(new Set(valuesOf(ttsCfg)).size === ttsCfg.length, "tts + bound=cfg 的选项表里没有重复 value");

/* ---------------- §6 renderCandidateRow 接线 ---------------- */
const ROW = fnSlice("const renderCandidateRow = (candidate) => {", "renderCandidateRow");
ok(ROW.includes('const options = [{ value: "", label: "（不绑定）" }, ...PH_VOCAB.map((ph) => ({ value: ph, label: ph })), { value: "__custom", label: "自定义…" }];'), "0.6.2 那份字面下拉仍在 renderCandidateRow 里（非 tts 走它，逐字节不变）");
ok(ROW.includes("const kindOptions = phVocabFor(kind) === PH_VOCAB ? options : phOptionsFor(kind, bound);"), "按 kind 取表的接线：未收窄时用那份字面列表，收窄后用 phOptionsFor(kind, bound)");
ok(ROW.includes("const boundInVocab = kindOptions === options ? PH_VOCAB.includes(bound) : kindOptions.some((option) => option.value === bound);"), "boundInVocab 一份判定：未收窄时沿用 PH_VOCAB.includes（非 tts 语义一字未变）");
ok(ROW.includes('const selValue = bound === "" ? "" : boundInVocab ? bound : "__custom";'), "selValue 走 boundInVocab：旧绑定在选项表里就保持选中，不退成 __custom");
ok(ROW.includes("editor.customMode[key] || (bound !== \"\" && !boundInVocab)"), "自定义输入框的显示条件与 selValue 同一份判定（旧绑定不再被强制切到自定义输入框）");
ok(ROW.includes('value: selValue, onChange: (event) => setBinding(key, event.target.value)'), "下拉改动仍走 setBinding(key, ph)（即改即存路径不变）");
ok(ROW.includes("...kindOptions.map((option) => h(\"option\""), "select 的 children 渲染的是按 kind 取回的选项表");
ok(!ROW.includes("...options.map("), "select 不再直接渲染未经 kind 分发的 options（漏接线会立刻红）");
eq(ROW.split("PH_VOCAB.includes(bound)").length - 1, 1, "renderCandidateRow 里 PH_VOCAB.includes(bound) 只剩一处（在未收窄分支）");
ok(SRC.includes("function WorkflowPanel({ kind, zhMap, zhStatus, saveZh })"), "kind 来自 WorkflowPanel 的形参（每个 kind 一个 tab 实例）");
eq(SRC.split("editor.kind").length - 1, 0, "没有依赖 editor.kind（editor 状态里本来就没有 kind 字段）");

/* §6b 把 renderCandidateRow 那两条表达式按源码字面口径真跑一遍（§6 已钉住这两行原文）：
   验收④「旧绑定 narrator_voice 的条目在 TTS 编辑页正常显示并保持选中」的离线证据。
   注意 boundInVocab 问的是「bound 在不在选项表里」：词表外的旧绑定被 phOptionsFor 补进选项表，
   所以它也是 true —— 这正是旧绑定保持选中（selValue = bound）的原因，两种情形靠有没有多补一项区分。 */
for (const bound of ["narrator_voice", "voice", "legacy_random", "cfg"]) {
	const inVocab = TTS_WANT.includes(bound);
	const kindOptions = phVocabFor("tts") === PH_VOCAB ? optionsLiteralForTest() : phOptionsFor("tts", bound);
	const boundInVocab = kindOptions === optionsLiteralForTest() ? PH_VOCAB.includes(bound) : kindOptions.some((option) => option.value === bound);
	ok(boundInVocab, `tts 条目 bound=${bound}：boundInVocab=true ⇒ selValue 就是 ${bound}，下拉里原样显示并保持选中`);
	ok(kindOptions.some((option) => option.value === bound), `bound=${bound} 确实在下拉的选项表里（不静默丢值）`);
	eq(kindOptions.length, ttsEmpty.length + (inVocab ? 0 : 1), `bound=${bound} ${inVocab ? "命中词表：没有多补一项" : "不在词表：补且只补一项"}`);
	eq(bound === "" ? "" : boundInVocab ? bound : "__custom", bound, `bound=${bound} 的 selValue（照抄源码那条三元）就是它本身，不是 __custom`);
}
function optionsLiteralForTest() {
	return PH_VOCAB; // 非 tts 分支的哨兵：源码里那一行是 options，phVocabFor 未收窄时返回 PH_VOCAB 本身
}

/* ---------------- §7 防回退 ---------------- */
ok(SRC.includes("const PH_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;"), "PH_RE 未动");
// 0.9.6 需求②：白名单加 inpaint（局部重绘）；这张表只服务「读得懂」的地方（aria-label / 占位符 kind 口径），
// 卡面上的 kind 标签按 0.9.6 需求③ 已经删掉了 ⇒ 这里仍然钉住整行，只是多一枚词条。
ok(SRC.includes("const KIND_LABELS = { image: \"生图\", edit: \"图片编辑\", video: \"生视频\", tts: \"TTS\", outpaint: \"扩图\", inpaint: \"局部重绘\", upscale: \"高清放大\" };"), "KIND_LABELS 含 tts 与 0.9.6 的 inpaint（词表分发才有的 kind 口径）");
eq(SRC.split("gridTemplateColumns: \"repeat(auto-fill, minmax(240px, 1fr))\"").length - 1, 1, "卡片网格那行字面量未动（抽屉/卡片套件的正向钉仍成立）");
ok(SRC.includes("const visibleAnalyzeCandidatesOf = "), "C6 的候选过滤仍在（本任务没牵连它）");
ok(SRC.includes("const hiddenNodeIdsOf = "), "C6 的隐藏集合纯函数仍在");
ok(!/const (drawerGridCol|drawerSlot|drawerPlaced)\s*=/.test(SRC) && !SRC.includes('"1 / -1"'), "C4 旧机制没被顺手复活（按 panel_zh_order 口径的定义式负向钉）");
ok(SRC.includes("const PH_VOCAB_TTS = [") && SRC.includes('kind === "tts" ? PH_VOCAB_TTS'), "PH_VOCAB_TTS 既有定义也被 phVocabFor 的 tts 分支真用（不是只写在注释里）");

console.log(failed === 0 ? `ALL PASS — ${assertions} checks（tts 绑定词表按 kind 收窄 + 旧绑定兼容）` : `${failed} FAILED / ${assertions} checks`);
process.exit(failed === 0 ? 0 : 1);
