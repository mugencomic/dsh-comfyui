// verify-0.9.10-client-resize-vocab.mjs — 0.9.10 需求①（R1.e，T17）：client 绑定词表补上七枚缩放占位符。
//
// 为什么要这一套：服务端（T3）把七枚 {{resize_*}} 建进 lib/workflows.js 的 PH_VOCAB / RESIZE_PH，
// autoBind R23 会在 image/edit/inpaint/outpaint/upscale/video 六个 kind 上绑出这些名字；但面板的
// 绑定下拉只认 client/index.js 里那张 PH_VOCAB（:3969 那份 options 由它 map 出来）。词表里没有这七枚，
// 用户想在面板上把某个缩放输入手动绑成 {{resize_mode}}，就只能落进「自定义…」手打拉丁名——写错一个
// 字符就绑不上，而 R23 自动绑上的行在下拉里也会被读成「不在词表」（boundInVocab 走的是 kindOptions）。
//
// 这套钉四件事：
//   ① 表尾追加不搬家：旧 34 项（0.6.2 的 29 项 + image_name5..8 + mask_name）一位没挪，
//      七枚 resize_* 按服务端 RESIZE_PH 的名字与顺序排在末尾（verify-tts-binding-vocab /
//      verify-per-entry-ui / verify-0.9.9-upscale-ui 那三份快照刷新的心跳，由本套独立复核一遍）。
//   ② 跨源不漂移：名字与顺序与服务端 lib/workflows.js 的 RESIZE_PH 逐字相等，且每枚都在服务端
//      PH_VOCAB 里（面板给的选项必须真的能被服务端识别，否则绑上去运行期没人吃它）。
//   ③ 分发形状不变：phVocabFor 的三分支原样（tts 收窄、upscale 走 PH_VOCAB_UPSCALE、其余走基表），
//      PH_VOCAB_UPSCALE 仍是「基表 + 三枚 target_*」的展开（所以 upscale 这一支自动跟着长到 44），
//      tts 那张表【不含】任何 resize 名字（负控：缩放词表不渗进 tts）。
//   ④ 接线不用改：下拉的 options 与 kindOptions 两行源码原样，新名字经由 PH_VOCAB.map 流入，
//      渲染侧没有新开分支（本任务不动 client/index.js 的其它面）。
//
// 用法：node tests/verify-0.9.10-client-resize-vocab.mjs   （DSH_TEST_VERBOSE=1 打印每条断言）

import { readFileSync } from "node:fs";

import { PH_VOCAB as SERVER_PH_VOCAB, RESIZE_PH } from "../lib/workflows.js";

const CLIENT = readFileSync(new URL("../client/index.js", import.meta.url), "utf8");
const IDX_SRC = readFileSync(new URL("../index.js", import.meta.url), "utf8");

const VERBOSE = process.env.DSH_TEST_VERBOSE === "1";
let passed = 0;
let failed = 0;
const failures = [];

function say(line) {
	if (VERBOSE) console.log(line);
}
function ok(cond, label) {
	if (cond) {
		passed += 1;
		say(`  ok   ${label}`);
	} else {
		failed += 1;
		failures.push(label);
		console.log(`FAIL: ${label}`);
	}
}
function eq(label, got, want) {
	const same = JSON.stringify(got) === JSON.stringify(want);
	ok(same, `${label} —— 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
}
function has(label, hay, needle) {
	ok(hay.includes(needle), `${label}（缺片段 ${JSON.stringify(needle)}）`);
}
function countOf(hay, needle) {
	return hay.split(needle).length - 1;
}

/* ---------------- §0 源码切片：把 client 那四件东西求值成数据 ---------------- */

console.log("§0 读 client/index.js 并求值 PH_VOCAB / PH_VOCAB_UPSCALE / PH_VOCAB_TTS / phVocabFor / phOptionsFor");

const arrayLiteral = (decl, what) => {
	const at = CLIENT.indexOf(decl);
	ok(at >= 0, `${what} 的声明锚点在（${decl}）`);
	if (at < 0) return [];
	/* 这张表在 client 里是缩进在块内的，收尾不是行首的 "];"（verify-per-entry-ui.mjs:421 也是按
	   「声明之后的第一个 "];"」切），所以按开括号位置往后找第一个 "];" 收尾。 */
	const open = at + decl.length - 1;
	const end = CLIENT.indexOf("];", open);
	ok(end > open, `${what} 的数组字面量有收尾（从开括号往后找 "];"）`);
	return new Function(`return ${CLIENT.slice(open, end + 2)};`)();
};
const lineSlice = (needle, what) => {
	const at = CLIENT.indexOf(needle);
	ok(at >= 0, `${what} 锚点在源码里存在（${needle}）`);
	if (at < 0) return "";
	const nl = CLIENT.indexOf("\n", at);
	const line = CLIENT.slice(at, nl).trim();
	ok(line.endsWith(";"), `${what} 是一整行以分号结尾的表达式`);
	return line;
};
const braceBalance = (fromIdx) => {
	let depth = 0;
	for (let i = fromIdx; i < CLIENT.length; i += 1) {
		if (CLIENT[i] === "{") depth += 1;
		else if (CLIENT[i] === "}" && (depth -= 1) === 0) return CLIENT.slice(fromIdx, i + 1);
	}
	return "";
};
const fnSlice = (needle, what) => {
	const at = CLIENT.indexOf(needle);
	ok(at >= 0, `${what} 锚点在源码里存在（${needle}）`);
	if (at < 0) return "";
	const braceIdx = CLIENT.indexOf("{", at);
	const body = braceBalance(braceIdx);
	ok(body.length > 20, `${what} 的函数体切片非空`);
	return CLIENT.slice(at, braceIdx + body.length);
};

const PH_VOCAB = arrayLiteral("const PH_VOCAB = [", "PH_VOCAB");
const PH_VOCAB_TTS = arrayLiteral("const PH_VOCAB_TTS = [", "PH_VOCAB_TTS");
const VOCAB_FN = lineSlice("const phVocabFor = ", "phVocabFor");
const OPTIONS_FN = fnSlice("const phOptionsFor = ", "phOptionsFor");
ok(OPTIONS_FN.length > 0 && VOCAB_FN.length > 0, "phVocabFor / phOptionsFor 都切到了（能独立求值）");
const RULES = new Function(
	`const PH_VOCAB = ${JSON.stringify(PH_VOCAB)};
	 const PH_VOCAB_TTS = ${JSON.stringify(PH_VOCAB_TTS)};
	 const PH_VOCAB_UPSCALE = [...PH_VOCAB, "target_mp", "target_mult", "target_short"];
	 ${VOCAB_FN}
	 ${OPTIONS_FN}
	 return { phVocabFor, phOptionsFor };`,
)();
const { phVocabFor, phOptionsFor } = RULES;
ok(typeof phVocabFor === "function" && typeof phOptionsFor === "function", "两条纯函数求值成函数");

/* ---------------- §1 表尾追加：旧项一位没挪 ---------------- */

console.log("§1 PH_VOCAB 末尾追加七枚 resize_*，1.0.1 需求② 再接一枚 mask_color，旧 34 项原位不动");

// 1.0.1 需求②：表尾再多一枚 mask_color ⇒ 41 变 42。位次全按「倒数第几枚」写，不写死绝对下标。
eq("词表长度 = 0.9.10 之前的 34 + 七枚 resize_* + 1.0.1 的 mask_color = 42", PH_VOCAB.length, 42);
eq("mask_name 仍在倒数第九位（0.9.6 那枚的位置一位没挪）", PH_VOCAB[PH_VOCAB.length - 9], "mask_name");
eq("表尾倒数第二组七枚逐字 = 服务端 RESIZE_PH（名字与顺序同源，client 不另起名字）", PH_VOCAB.slice(PH_VOCAB.length - 8, PH_VOCAB.length - 1), [...RESIZE_PH]);
eq("表尾末位是 1.0.1 的 mask_color（DrawMaskOnImage 的 color 输入要有名可绑）", PH_VOCAB.at(-1), "mask_color");
eq("去掉七枚 resize_* 与 mask_color 之后仍是 34 项的旧表（旧项一位没增没减）", PH_VOCAB.filter((ph) => !RESIZE_PH.includes(ph) && ph !== "mask_color").length, 34);
eq("旧表末位仍是 mask_name（新名字追加在它后面，没有插进旧段中间）", PH_VOCAB.filter((ph) => !RESIZE_PH.includes(ph) && ph !== "mask_color").at(-1), "mask_name");
eq("词表里没有重复项", PH_VOCAB.length, new Set(PH_VOCAB).size);
ok(PH_VOCAB.every((ph) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(ph)), "全部项都是合法占位符名（{{name}} 去括号后能直接匹配）");

/* ---------------- §2 跨源不漂移：面板给的选项服务端必须认得 ---------------- */

console.log("§2 与服务端 lib/workflows.js 同源：名字、顺序、可识别性");

eq("client 表尾倒数第二组七枚 === 服务端 RESIZE_PH（逐字）", PH_VOCAB.slice(PH_VOCAB.length - 8, PH_VOCAB.length - 1), [...RESIZE_PH]);
ok(SERVER_PH_VOCAB.includes("mask_color"), "服务端 PH_VOCAB 也含 mask_color（面板给的这一档服务端认得，不是 client 单方面造名）");
eq("mask_color 在 client 表里只出现一次", PH_VOCAB.filter((ph) => ph === "mask_color").length, 1);
ok(RESIZE_PH.length === 7, "服务端 RESIZE_PH 是七枚（本套的钉不跟着别的规模漂）");
ok(RESIZE_PH.every((ph) => SERVER_PH_VOCAB.includes(ph)), "七枚都在服务端 PH_VOCAB 里（T3 已并入，面板选项不是空穴）");
eq(
	"七枚在服务端表里的相对顺序与 RESIZE_PH 一致（同源不是巧合）",
	SERVER_PH_VOCAB.filter((ph) => RESIZE_PH.includes(ph)),
	[...RESIZE_PH],
);
eq(
	"client 相对旧 34 项只多出这七枚 resize_* 加 1.0.1 的 mask_color（没有顺手加别的名字）",
	PH_VOCAB.filter((ph) => !PH_VOCAB.filter((x) => !RESIZE_PH.includes(x) && x !== "mask_color").includes(ph)),
	[...RESIZE_PH, "mask_color"],
);
/* 服务端那张扁表里有的缩放语义名，client 现在都有了；反过来 client 不得自己造 resize 开头的名字 */
ok(PH_VOCAB.filter((ph) => ph.startsWith("resize_")).every((ph) => RESIZE_PH.includes(ph)), "client 里 resize_ 开头的名字只有服务端那七枚（不发明名字）");

/* ---------------- §3 phVocabFor 分发：六个 kind 拿到词表，tts 不吃 ---------------- */

console.log("§3 phVocabFor：六个 kind 吃到七枚；tts 那张表一个 resize 名字都没有（负控）");

has("phVocabFor 仍是 tts / upscale / 其余 三分支（形状未变）", VOCAB_FN, 'kind === "tts" ? PH_VOCAB_TTS : kind === "upscale" ? PH_VOCAB_UPSCALE : PH_VOCAB');
for (const kind of ["image", "edit", "outpaint", "inpaint", "video"]) {
	const v = phVocabFor(kind);
	eq(`phVocabFor(${JSON.stringify(kind)}).length === 42`, v.length, 42);
	ok(RESIZE_PH.every((ph) => v.includes(ph)), `phVocabFor(${JSON.stringify(kind)}) 含全部七枚 resize_*（面板上手动绑不至于落进「自定义」）`);
}
const upscaleVocab = phVocabFor("upscale");
eq("upscale 这一支 = 基表 42 + 三枚 target_* = 45（spread 自动跟着长）", upscaleVocab.length, 45);
ok(RESIZE_PH.every((ph) => upscaleVocab.includes(ph)), "upscale 词表里七枚 resize_* 与三枚 target_* 同屏（R23 在 upscale 上会绑出这两族）");
eq("upscale 表尾三枚仍是 target_mp / target_mult / target_short（0.9.9 的钉不被 resize_* 挤位）", upscaleVocab.slice(-3), ["target_mp", "target_mult", "target_short"]);
const ttsVocab = phVocabFor("tts");
eq("tts 词表长度仍是 17 项（0.9.10 的七枚没有渗进去，那一支逐字节不变）", ttsVocab.length, 17);
eq("tts 词表里没有任何 resize_*（缩放词表不渗进 tts）", ttsVocab.filter((ph) => ph.startsWith("resize_")), []);
eq("脏/未知 kind 兜底回基表（不抛错、不收窄）", phVocabFor("nope"), PH_VOCAB);
eq("kind 缺失（undefined）也兜底回基表", phVocabFor(undefined), PH_VOCAB);

/* ---------------- §4 PH_VOCAB_UPSCALE 的形状：仍是「基表 + 三枚」的展开 ---------------- */

console.log("§4 PH_VOCAB_UPSCALE 的字面形状未改（所以 41 会自动流进 upscale 那一支）");

has(
	"PH_VOCAB_UPSCALE 仍是 [...PH_VOCAB, 三枚 target_*] 的展开（没有抄一份 41 项的字面表）",
	CLIENT,
	'const PH_VOCAB_UPSCALE = [...PH_VOCAB, "target_mp", "target_mult", "target_short"];',
);
eq("target_* 三枚不在基表里（其余 kind 的绑定面逐字不变）", PH_VOCAB.filter((ph) => ph.startsWith("target_")), []);
eq("upscale 支 = 基表逐字 + 三枚（前 41 项与基表逐字相等）", upscaleVocab.slice(0, PH_VOCAB.length), PH_VOCAB);

/* ---------------- §5 phOptionsFor：已有绑定不丢、不重复 ---------------- */

console.log("§5 phOptionsFor：空 bound 给全表；已绑 resize_* 的行不重复补项；词表外旧绑定仍补成选项");

const valuesOf = (list) => list.map((option) => option.value);
eq("image + 空 bound：空档 + 41 项 + 自定义档", valuesOf(phOptionsFor("image", "")), ["", ...PH_VOCAB, "__custom"]);
const boundMode = phOptionsFor("image", "resize_mode");
eq("bound = resize_mode 时该项不重复出现（词表里已经有了）", boundMode.filter((option) => option.value === "resize_mode").length, 1);
eq("image + 词表外旧绑定仍补在自定义档之前（旧条目不丢绑定）", valuesOf(phOptionsFor("image", "legacy_resize_thing")), ["", ...PH_VOCAB, "legacy_resize_thing", "__custom"]);
eq("upscale + resize_width：两族都在同一张下拉里", phOptionsFor("upscale", "resize_width").filter((option) => option.value === "resize_width").length, 1);
eq("upscale + 词表外绑定也补项（口径统一）", valuesOf(phOptionsFor("upscale", "foo")).at(-2), "foo");

/* ---------------- §6 接线：新名字经由 PH_VOCAB.map 流进下拉，渲染侧没有新开分支 ---------------- */

console.log("§6 下拉接线两行源码原样（本任务不动渲染，只长词表）");

has("options 仍由 PH_VOCAB.map 生成（追加到基表末尾的名字自动进下拉）", CLIENT, '...PH_VOCAB.map((ph) => ({ value: ph, label: ph }))');
has(
	"kindOptions 仍按 phVocabFor(kind) === PH_VOCAB 判「没被收窄」（同一引用这个技巧没被换掉）",
	CLIENT,
	"const kindOptions = phVocabFor(kind) === PH_VOCAB ? options : phOptionsFor(kind, bound);",
);
eq("PH_VOCAB 在 client 里仍是唯一那份基表（没有第二处字面缩放词表）", countOf(CLIENT, "const PH_VOCAB = ["), 1);
eq("resize_* 的名字在 client/index.js 源码里只出现在词表那一处（不另起第二份名单）", countOf(CLIENT, '"resize_algorithm"'), 1);

/* ---------------- §7 跨面：回执侧确实把 result.resize* 渲染出来（验收① 的落点） ---------------- */

console.log("§7 回执渲染只有一处出口（与五份段序钉同一份字面）");

eq("index.js 里 resizeFactNote 出现三次：定义 + 那段解释注释 + extras 那一格", countOf(IDX_SRC, "resizeFactNote"), 3);
has("extras 里那一格排在 upscaleFactNote 之后、note 之前", IDX_SRC, "upscaleFactNote(value), resizeFactNote(value), note, delivery,");
has("渲染函数把三个字段一起读（nodes / bindings / notes，不重复造字段）", IDX_SRC, 'const noteRows = Array.isArray(value.resizeNotes)');
ok(IDX_SRC.indexOf("export function resizeFactNote(value)") > IDX_SRC.indexOf("export function upscaleFactNote(value)"), "resizeFactNote 定义紧跟 upscaleFactNote 之后（同一族事实段挨在一起）");

console.log(`\nverify-0.9.10-client-resize-vocab: ${passed} 通过 / ${failed} 失败`);
if (failed > 0) {
	console.log(failures.map((f) => `  - ${f}`).join("\n"));
	process.exitCode = 1;
}
