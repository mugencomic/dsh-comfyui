// tmp/verify-rebuilt-gallery-contract.mjs — 重建的历史审计套件 2/4:gallery-contract(历史 26 断言)
//
// 重建说明(t2):原 tmp/verify-gallery-contract.mjs 随 tmp/ 被插件 apply() 清空而丢失(lib/assets.js 的
// TMP_ROOT 就是本目录)。本文件按「当前源码语义」重建:历史契约(服务端回执 → client parseSavedPaths 往返)
// 全部保留,并纳入 0.3.0 落地项(交付纪律行、Seeds: 行、passthroughZh 条目 map 的 note)。
// §7b 纳入 F-36:size 与 aspectRatio 折叠后被丢参数的 note —— note 必须可见但只能落在 Saved: 行之后的
// 散文行,否则客户端按「到第一个换行为止」切路径表时会吞掉产物(历史故障形态)。
// §7c 纳入 F-37(真机 F-9d):插件按 tag 兜底选中条目时的 note —— 同一条落点纪律,外加「requested/name/
// default 三档不出 note」与「两条 note 同时存在时互不遮蔽」;标记本身由 tests/verify-rebuilt-taskc-index.mjs §6f 钉。
// 手法:回执函数直接 import index.js 真实现(drawSummary / seedsReceiptLine / receiptText / passthroughZhNote);
// 散文常量(交付纪律、技能提示、zh note 文案)一律从源码切片导出再比对,绝不手抄副本。
// 客户端 parseSavedPaths 同样从 client/index.js 切出真实现,喂真回执文本做往返。只读源码,不改源码。
// F-14b(t15):本文件所有「按行号取内容」都走 lineAt —— 行不存在时记具名 FAIL，不再让 TypeError
// 把整个文件炸掉（崩溃会吞掉收尾的 FAIL 清单与 exit code，reviewer 只看到一个栈，无法定位坏在哪条契约）。

import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drawSummary, seedsReceiptLine, receiptText, passthroughZhNote } from "../index.js";
import { foldRedundantAspectRatio, pickTagNote } from "../lib/runtime.js";

const IDX_SRC = readFileSync(join(import.meta.dirname, "..", "index.js"), "utf8");
const CLI_SRC = readFileSync(join(import.meta.dirname, "..", "client", "index.js"), "utf8");

let total = 0;
const fails = [];
const ok = (cond, label) => {
	total += 1;
	if (!cond) fails.push(label);
};
const eq = (actual, expected, label) => ok(Object.is(actual, expected), `${label} —— 期望 ${JSON.stringify(expected)},实得 ${JSON.stringify(actual)}`);
const eqJson = (actual, expected, label) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${label} —— 期望 ${JSON.stringify(expected)},实得 ${JSON.stringify(actual)}`);
// 切片:锚点自身也计入断言,源码挪位就 FAIL,绝不静默交空切片
function sliceBetween(src, start, end, what) {
	const i = src.indexOf(start);
	ok(i >= 0, `切片锚点在位(${what}): ${JSON.stringify(start)}`);
	const j = i >= 0 ? src.indexOf(end, i + start.length) : -1;
	ok(j >= 0, `切片尾锚点在位(${what}): ${JSON.stringify(end)}`);
	return i >= 0 && j >= 0 ? src.slice(i, j + end.length) : "";
}
function sliceInner(src, start, end, what) {
	const piece = sliceBetween(src, start, end, what);
	return piece === "" ? "" : piece.slice(start.length, piece.length - end.length);
}
// 左锚点计入、右锚点不计入:切出一段可以独立求值的完整语句区(右锚点是下一条声明的开头)
function sliceThrough(src, start, endBefore, what) {
	const i = src.indexOf(start);
	ok(i >= 0, `切片锚点在位(${what}): ${JSON.stringify(start)}`);
	const j = i >= 0 ? src.indexOf(endBefore, i + start.length) : -1;
	ok(j >= 0, `切片尾锚点在位(${what}): ${JSON.stringify(endBefore)}`);
	return i >= 0 && j >= 0 ? src.slice(i, j) : "";
}
const cellsOf = (line) => line.slice("Seeds: ".length).split(", ");
const linesOf = (text) => text.split("\n");
/* F-14b（同一类问题第二次被点名）：按下标取行内容之前必须先证那一行存在。
   直接写 lines[2].startsWith(...) 的代价是：一旦上面的「行数」断言红了，这里立刻
   TypeError: Cannot read properties of undefined (reading 'startsWith')，整个文件在
   中途炸掉，收尾的 FAIL 清单和 exit code 都不会打印——读日志的人只看到一个栈，
   看不出是哪条契约坏了。lineAt 把这种情况变成具名 FAIL，后面的断言照常跑完。 */
function lineAt(lines, index, what) {
	if (!Number.isInteger(index) || index < 0 || typeof lines[index] !== "string") {
		ok(false, `${what}:第 ${index + 1} 行必须存在（实到 ${lines.length} 行，下标 ${index}）——F-14b：先证有这行，再读它的内容`);
		return "";
	}
	return lines[index];
}
/* guard 自身的自检：缺行时必须记一条具名 FAIL 并返回空串，而不是把 TypeError 丢回调用方。
   这条故意的 FAIL 随即撤回，不影响最终红绿——它证明的是机制，不是契约。 */
{
	const before = fails.length;
	const probe = lineAt(["只有一行"], 2, "F-14b 自检(故意缺行,证明 guard 生效)");
	ok(fails.length === before + 1 && probe === "", "lineAt 在缺行时记具名 FAIL + 返回空串(F-14b 机制自证)");
	fails.length = before;
}

/* ---------- 0. 源码常量:全部切片导出 ---------- */

// 交付纪律行(0.3.0):drawSummary 里那句「产物已由插件自动交付进对话……」
const DELIVERY = sliceInner(IDX_SRC, 'const delivery = "', '";', "交付纪律行");
ok(DELIVERY.length > 20 && DELIVERY.includes("不要 present"), "交付纪律常量非空且含「不要 present」");
eq((IDX_SRC.match(/const delivery = "/g) ?? []).length, 1, "交付纪律行在 index.js 只出现一次(单一真源)");

// 技能提示行模板:「该工作流附带提示词技能:${skill}(下次调用前请先 read 并遵循)。」
const NOTE_LINE = sliceBetween(IDX_SRC, "const note = skill === null", "`;", "技能提示行模板");
const noteTpl = (NOTE_LINE.match(/`([^`]*)`/) ?? ["", ""])[1];
const [SKILL_PRE, SKILL_POST] = noteTpl.split("${skill}");
ok(noteTpl.includes("${skill}") && SKILL_PRE !== "" && SKILL_POST !== "", "技能提示模板含 ${skill} 且前后缀非空");
eq((IDX_SRC.match(/该工作流附带提示词技能/g) ?? []).length, 1, "技能提示文案只出现一次(单一真源)");

// zh note 的原始返回(设计上带前导空格:drawSummary 用 .trimStart(),故散文区不会有双空格)
const ZH_FN = sliceInner(IDX_SRC, "export function passthroughZhNote(", "\n}", "passthroughZhNote 函数体");
const zhTpl = (ZH_FN.match(/return `([^`]*)`/) ?? ["", ""])[1];
ok(zhTpl.startsWith(" "), "zh note 模板设计上带前导空格(源码自证)");
const zhNoteFor = (name) => zhTpl.replace("${workflowName}", name);

/* ---------- 1. 夹具 ---------- */

const skillDir = mkdtempSync(join(tmpdir(), "comfyui-gc-skill-"));
const SKILL_STORE = { dir: skillDir, get: (name) => (name === "has-skill" ? { skill: "SKILL.md" } : undefined) };
const NO_SKILL_STORE = { dir: skillDir, get: () => undefined };
const seamOn = { resolvePassthroughEntryFlag: () => true };
const seamOff = { resolvePassthroughEntryFlag: () => false };
const seamSpy = { calls: [], resolvePassthroughEntryFlag(name, kind) { this.calls.push([name, kind]); return true; } };

// 默认注入 1:1 的 fileSeeds —— 用 in 判断而非真值(files:[] 也要能测)
function fixture(over = {}) {
	const v = { workflow: "fixture-wf", kind: "image", files: ["/abs/a.png", "/abs/b.png"], attempts: 1, draws: 1, ...over };
	if (!("fileSeeds" in v) && !("seeds" in v) && !("seed" in v)) v.fileSeeds = v.files.map((_, i) => 1000 + i);
	return v;
}

/* ---------- 2. Saved: 行:以 \n 收尾,且只有路径表 ---------- */

{
	const v = fixture({ draws: 4, attempts: 3, failures: [{ attempt: 2, message: "node exploded" }] });
	const text = drawSummary(v, NO_SKILL_STORE, seamOff);
	const lines = linesOf(text);
	eq(lines.length >= 3, true, "有产物 + 有散文 → 至少三行(Saved: / Seeds: / 散文)");
	const saved0 = lineAt(lines, 0, "Saved: 行");
	eq(saved0, 'ComfyUI workflow "fixture-wf" (image) finished. Saved: /abs/a.png, /abs/b.png', "第 1 行逐字:工作流名 + kind + Saved: 路径表");
	ok(/finished\. Saved: [^\r\n]*\r?\n/.test(text), "Saved: 路径表行以换行收尾(客户端读「到第一个换行为止」)");
	eq(saved0.endsWith("/abs/b.png"), true, "Saved: 行以最后一个路径结尾(无尾随逗号,无散文挤在同一行)");
	for (const needle of ["attempt(s) succeeded", "node exploded", DELIVERY, "zh-passthrough", "Seeds:"]) {
		ok(!saved0.includes(needle), `Saved: 行与 ${JSON.stringify(needle)} 不同行`);
	}
	eqJson(saved0.slice(saved0.indexOf("Saved: ") + 7).split(", "), ["/abs/a.png", "/abs/b.png"], "「逗号+空格」分隔的路径表可被客户端原样切回");

	const empty = drawSummary(fixture({ files: [], fileSeeds: [] }), NO_SKILL_STORE, seamOff);
	eq(lineAt(linesOf(empty), 0, "无产物时的 Saved: 行"), 'ComfyUI workflow "fixture-wf" (image) finished. Saved: ', "无产物时第 1 行仍是 Saved:(空表)");
	eq(empty.includes("Seeds:"), false, "无产物 + 无 seed 字段 → 不出 Seeds 行");
	eq(linesOf(empty).length, 2, "无产物 → 只有 Saved: 行 + 散文行(散文行仍在 Saved: 之后)");
}

/* ---------- 3. Seeds: 行:紧随 Saved: 行(第 2 行) ---------- */

{
	const seeds1 = lineAt(linesOf(drawSummary(fixture(), NO_SKILL_STORE, seamOff)), 1, "Seeds: 行(第 2 行)");
	eq(seeds1.startsWith("Seeds: "), true, "Seeds: 行紧随 Saved: 行(第 2 行)");
	eq(seeds1, "Seeds: 1000, 1001", "Seeds: 与 Saved: 1:1 对齐(夹具 seed 1000+i)");
	eqJson(cellsOf(seeds1), ["1000", "1001"], "Seeds 单元数与产物数一致");

	eq(seedsReceiptLine({ files: ["/abs/a.png", "/abs/b.png"], fileSeeds: [1000, null] }), "Seeds: 1000, ?", "未知 seed 出 ? 而不是塌掉整列");
	eqJson(cellsOf(seedsReceiptLine({ files: ["/abs/a.png", "/abs/b.png"], fileSeeds: [1000, Number.NaN] })), ["1000", "?"], "? 保列(单元数仍等于产物数)");
	eqJson(cellsOf(seedsReceiptLine({ files: ["/abs/a.png", "/abs/b.png", "/abs/c.png"], fileSeeds: [1, 2] })), ["?", "?", "?"], "fileSeeds 长度不符 → 按产物数补 ?,不错位");
	eq(seedsReceiptLine({ files: ["/abs/a.png", "/abs/b.png", "/abs/c.png"], fileSeeds: [1, 2], seeds: [7, 8] }), "Seeds: 7, 8", "fileSeeds 不符 → 回退到旧的 seeds[](优先序自证)");
	eq(seedsReceiptLine({ files: ["/abs/a.png", "/abs/b.png"], seed: 42 }), "Seeds: 42, 42", "标量 seed 铺满每一列");
	eq(seedsReceiptLine({ files: ["/abs/a.png", "/abs/b.png"] }), "Seeds: ?, ?", "完全没有 seed 字段 → 全是 ?(列仍在)");
	eq(seedsReceiptLine({ files: [], fileSeeds: [] }), "", "无产物且无 seed → 空串(drawSummary 据此省略该行)");

	// 不变量:只要 Saved: 有产物,Seeds 行必出(未知补 ?),所以散文恒在第 3 行
	for (const [label, v2] of [
		["1:1 fileSeeds", fixture()],
		["全无 seed", fixture({ fileSeeds: undefined })],
		["标量 seed", fixture({ fileSeeds: undefined, seed: 42 })],
		["含 sidecar 产物", fixture({ files: ["/abs/a.png", "/abs/a.latent", "/abs/b.png"], fileSeeds: [1, 1, 2] })],
	]) {
		const ls = linesOf(drawSummary(v2, NO_SKILL_STORE, seamOff));
		const lsSeeds = lineAt(ls, 1, `${label} 的 Seeds: 行`);
		eq(lsSeeds.startsWith("Seeds: "), true, `${label}:有产物就一定有 Seeds 行(第 2 行)`);
		eq(lineAt(ls, 2, `${label} 的交付纪律行`).includes(DELIVERY), true, `${label}:交付纪律所在散文行恒在第 3 行`);
		eq(cellsOf(lsSeeds).length, v2.files.length, `${label}:Seeds 单元数 == 产物数`);
	}

	// 原 FINDING-1(low) 收口(captain):docstring 已改为「只有无格可印才不出行」,与实现一致;
	// 行为不变——seeds[] / 标量 seed 回退分支照出一行(仅手工构造的 result 会踩到,真 runComfyUI 恒 1:1)。
	ok(IDX_SRC.includes("omitted only when NO cell can be printed"), "FIXED(FINDING-1):文档与实现对齐(供下一条对照)");
	eq(seedsReceiptLine({ files: [], seeds: [7] }), "Seeds: 7", "无产物 + seeds[] 仍出行(legacy fallback 语义,行为不变)");
	eq(seedsReceiptLine({ files: [], seed: 9 }), "Seeds: 9", "无产物 + 标量 seed 仍出行(同上)");
	eq(linesOf(drawSummary(fixture({ files: [], fileSeeds: undefined, seed: 9 }), NO_SKILL_STORE, seamOff))[1], "Seeds: 9", "drawSummary 也不抑制这行(客户端按 Saved: 行计数,无实际危害)");
}

/* ---------- 4. 失败消息压平单行 + 散文区第 3 行的组成 ---------- */

{
	const v = fixture({
		draws: 4,
		attempts: 2,
		failures: [
			{ attempt: 1, message: "first line\r\nsecond line\n\tthird" },
			{ attempt: 3, message: "CUDA out of memory" },
		],
	});
	const text = drawSummary(v, NO_SKILL_STORE, seamOff);
	const lines = linesOf(text);
	eq(lines.length, 3, "多行失败消息不会多开行(压平:整段回执恒 3 行)");
	const flatProse = lineAt(lines, 2, "散文行(F-14b 保护点:行数断了也要具名 FAIL,不许 TypeError)");
	ok(/attempt 1: first line second line\s+third/.test(flatProse) && !/\r/.test(text) && flatProse.includes("third; attempt 3: CUDA out of memory."), "失败消息 \\r\\n / \\n / \\t 全压成空格,多条以 ; 连接并以 . 收尾");
	ok(flatProse.startsWith("2/4 attempt(s) succeeded. "), "draws>1 才出 tally,且它是散文行开头");
	eq(flatProse.includes(DELIVERY), true, "交付纪律行在散文行(第 3 行)");
	eq((text.match(new RegExp(DELIVERY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) ?? []).length, 1, "交付纪律行在整段回执里只出现一次");

	const single = linesOf(drawSummary(fixture({ attempts: 1, draws: 1 }), NO_SKILL_STORE, seamOff));
	const singleProse = lineAt(single, 2, "draws==1 时的散文行");
	eq(singleProse.includes("attempt(s) succeeded"), false, "draws==1 → 不出 tally");
	eq(singleProse, DELIVERY, "无 tally / 无失败 / 无技能 / 旗标 off → 散文行恰等于交付纪律行");

	const full = fixture({ workflow: "has-skill", draws: 3, attempts: 2, failures: [{ attempt: 1, message: "boom" }] });
	const prose = lineAt(linesOf(drawSummary(full, SKILL_STORE, seamOn)), 2, "技能 + tally + 失败齐备时的散文行");
	const expectedProse = [
		"2/3 attempt(s) succeeded.",
		"attempt 1: boom.",
		SKILL_PRE + join(skillDir, "SKILL.md") + SKILL_POST,
		DELIVERY,
		zhNoteFor("has-skill").trimStart(),
	].join(" ");
	eq(prose, expectedProse, "散文行 = tally + 失败 + 技能提示 + 交付纪律 + zh note(去前导空格)按序以空格连接");

	eq(lineAt(linesOf(drawSummary(fixture(), SKILL_STORE, seamOff)), 2, "无 skill 夹具的散文行").includes("提示词技能"), false, "夹具工作流无 skill → 散文行不含技能提示");
	eq(lineAt(linesOf(drawSummary(full, SKILL_STORE, seamOff)), 2, "旗标 off 时的散文行").includes(join(skillDir, "SKILL.md")), true, "有 skill → 散文行含技能文件绝对路径");
}

/* ---------- 5. zh note 的条目/kind 门 ---------- */

{
	eq(passthroughZhNote(seamOn, "qwen2.1", ""), "", 'kind "" → 无 note');
	eq(passthroughZhNote(seamOn, "qwen2.1", "nope"), "", "未知 kind → 无 note");
	eq(passthroughZhNote(seamOff, "qwen2.1", "image"), "", "条目旗标 off → 无 note");
	eq(passthroughZhNote(seamOn, "qwen2.1", "image"), zhNoteFor("qwen2.1"), "note 原文逐字来自源码模板(含前导空格)");
	for (const kind of ["image", "edit", "outpaint", "video", "tts"]) {
		eq(passthroughZhNote(seamOn, "entry-x", kind) !== "", true, `kind=${kind} 有 note(五类全覆盖)`);
	}
	seamSpy.calls.length = 0;
	drawSummary(fixture(), NO_SKILL_STORE, seamSpy);
	eqJson(seamSpy.calls, [["fixture-wf", "image"]], "drawSummary 把 (workflow, kind) 交给条目级旗标 resolver");
}

/* ---------- 6. receiptText:每段散文独占一行,zh note 只出现一次 ---------- */

{
	const v = fixture({ kind: "tts", files: ["/abs/a.mp3"], fileSeeds: [11] });
	eq(receiptText(v, seamOff), drawSummary(v, undefined, seamOff), "无 segment 时 receiptText == drawSummary(同一真实现)");
	const text = receiptText(v, seamOn, "语音合成已完成。", "", undefined, "附件面板已列出产物。");
	const lines = linesOf(text);
	eqJson(lines.slice(3), ["语音合成已完成。", "附件面板已列出产物。"], "空串/undefined 段被过滤,其余每段独占一行");
	eq(lines.length, 5, "Saved: + Seeds: + 散文 + 两段附件文案");
	eq((text.match(/zh-passthrough: entry "fixture-wf"=on/g) ?? []).length, 1, "整段回执里 zh note 只出现一次(条目级,不重复注入)");
	eq(lineAt(lines, 2, "zh note 所在的散文行").endsWith(zhNoteFor("fixture-wf").trimStart()), true, "zh note 是它自己那一行(第 3 行)的最后一段,不是整段文本的尾巴");
	eq(lineAt(lines, 4, "附件面板文案行"), "附件面板已列出产物。", "附件/资产面板文案在 note 之后的独立行(APPROVED 问题④ SEMANTICS)");
	ok(IDX_SRC.includes("the note is the last segment of ITS OWN line"), "源码注释记录了这条已批准语义(契约来源自证)");
	eq((IDX_SRC.match(/\breceiptText\(/g) ?? []).length, 3, "receiptText 共 3 处 = 1 处定义 + 2 处 kind 渲染调用(生成/视频；m02190 删除 comfy_tts 后语音不再走工具回执)");
	eq((IDX_SRC.match(/text: receiptText\(/g) ?? []).length, 2, "两处 comfy_* 结果文本走 receiptText（m02190：comfy_tts 工具已删除）");
	eq((IDX_SRC.match(/passthroughZhNote\(/g) ?? []).length, 2, "passthroughZhNote 共 2 处 = 1 处定义 + drawSummary 里 1 处调用,不重复注入");
}

/* ---------- 7. 客户端 parseSavedPaths:喂真回执文本做往返 ---------- */

{
	// sliceThrough:左锚点计入、右锚点(下一条声明的开头)不计入 —— 切出的必须是一段完整可求值的语句区
	const region = sliceThrough(CLI_SRC, "const GALLERY_WINDOW_BEFORE_MS", "\n\t\tconst blockText = ", "画廊解析区");
	const scope = new Function("React", `${region}\n\t\treturn { parseSavedPaths, assetPathExt, ASSET_EXT_SET, GALLERY_SKIP_EXT_SET };`)({ createElement: () => null });
	ok(typeof scope.parseSavedPaths === "function", "切出的 parseSavedPaths 是真实现(可调用)");
	ok(CLI_SRC.includes("The server's gallery contract"), "client 注释点名服务端契约(切片锚点自证)");
	eq(scope.GALLERY_SKIP_EXT_SET.has(".latent"), true, "client 侧车后缀表含 .latent(与服务端 lists-but-never-shows 契约对齐)");
	eq(scope.ASSET_EXT_SET.has(".mp3"), true, "client 资产后缀表含 .mp3(镜像 lib/assets.js ASSET_KIND_BY_EXT)");

	const files = [join(skillDir, "a.png"), join(skillDir, "b.png")];
	const realReceipt = drawSummary(fixture({ files }), NO_SKILL_STORE, seamOn);
	eqJson(scope.parseSavedPaths(realReceipt), files, "真回执 → 客户端解析出完全一致的路径表(往返)");
	eq(scope.parseSavedPaths(realReceipt).length, files.length, "Seeds 行的单元不会被算进路径表(列数仍等于产物数)");

	const withSidecar = [join(skillDir, "a.png"), join(skillDir, "seed.latent"), join(skillDir, "graph.json"), join(skillDir, "b.png")];
	eqJson(scope.parseSavedPaths(drawSummary(fixture({ files: withSidecar }), NO_SKILL_STORE, seamOff)), files, "中间 .latent/.json 侧车被跳过而不是截断列表");

	const two = `${drawSummary(fixture({ files: [join(skillDir, "old.png")] }), NO_SKILL_STORE, seamOff)}\n${drawSummary(fixture({ files }), NO_SKILL_STORE, seamOff)}`;
	eqJson(scope.parseSavedPaths(two), files, "一次文本里两条回执 → 取最后一条(回合尾画廊语义)");

	const hijack = `agent 说:Saved: ${join(skillDir, "evil.png")}\n${drawSummary(fixture({ files }), NO_SKILL_STORE, seamOff)}`;
	eqJson(scope.parseSavedPaths(hijack), files, '别的文本引用「Saved:」不会劫持列表(锚定 "finished. Saved:")');

	const fused = 'ComfyUI workflow "x" (image) finished. Saved: ' + files[0] + ", prose tail";
	eqJson(scope.parseSavedPaths(fused), [files[0]], "历史故障(散文挤到同一行)→ 截断而非造伪缩略图");
	const spaced = join(skillDir, "Some Name", "c d.png");
	eqJson(scope.parseSavedPaths(`finished. Saved: ${spaced}`), [spaced], "路径含空格仍完整保留(先验整条,再考虑切)");
	eqJson(scope.parseSavedPaths(`finished. Saved: ${join(skillDir, "x.png")} 交付说明`), [join(skillDir, "x.png")], "无逗号挤进来的尾部说明被切掉,前面的路径保住");
	eqJson(scope.parseSavedPaths("Seeds: 1000, 1001"), [], "Seeds 行本身不含 Saved: 锚点 → 不会被当成路径表");
	eqJson(scope.parseSavedPaths(""), [], "空文本 → 空列表");
	eqJson(scope.parseSavedPaths(undefined), [], "非字符串 → 空列表");
	eqJson(scope.parseSavedPaths('ComfyUI workflow "x" (image) finished. Saved: '), [], "无产物回执(空表)→ 空列表,不报错");
}

/* ---------- 7b. F-36:被丢掉的 aspectRatio 的 note 进散文行,Saved: 行仍可被客户端取全 ---------- */

{
	// 服务端折叠(F-36:size 与 aspectRatio 同时传、比例一致)产出的 note,喂进真回执文本再走真客户端解析器。
	// 契约要求就是这条链:note 必须可见,但绝不能碰到 Saved: 行 —— 一碰到就吞掉最后一个产物。
	const region7b = sliceThrough(CLI_SRC, "const GALLERY_WINDOW_BEFORE_MS", "\n\t\tconst blockText = ", "画廊解析区(F-36 复喂)");
	const scope7b = new Function("React", `${region7b}\n\t\treturn { parseSavedPaths };`)({ createElement: () => null });
	const foldEntry = {
		name: "fold-wf",
		kind: "image",
		json: JSON.stringify({ "1": { class_type: "KSampler", inputs: { prompt: "{{prompt}}", width: "{{width}}", height: "{{height}}" } } }),
		bindings: [{ node: "1", input: "prompt", ph: "prompt" }, { node: "1", input: "width", ph: "width" }, { node: "1", input: "height", ph: "height" }],
	};
	const foldParams = { aspect_ratio: "4:3 (Standard)", width: 1152, height: 864 };
	const foldNote = foldRedundantAspectRatio(foldEntry, foldParams, { imageMp: 1, imageMultiple: 32 });
	eq(typeof foldNote, "string", "折叠命中时服务端返回 note(这一步决定回执里到底有没有这条)");
	eq(foldParams.aspect_ratio, undefined, "折叠确实把冗余参数从调用里删掉了(note 描述的是已经发生的事,不是警告)");
	const files = [join(skillDir, "one.png"), join(skillDir, "two.png"), join(skillDir, "three.png")];
	const folded = drawSummary(fixture({ files, aspectRatioNote: foldNote }), NO_SKILL_STORE, seamOn);
	const lines = linesOf(folded);
	eqJson(scope7b.parseSavedPaths(folded), files, "带折叠 note 的回执 → 客户端仍然解析出全部三个路径(一个都不少)");
	ok(lineAt(lines, 0, "F-36 的 Saved: 行").endsWith("three.png"), "Saved: 行仍然以最后一个路径结尾(note 没挤到该行行尾)");
	eq(lineAt(lines, 0, "F-36 的 Saved: 行").includes("was ignored"), false, "note 不在 Saved: 行上(在那行就是吞产物的老故障)");
	eq(lineAt(lines, 1, "F-36 的 Seeds: 行").startsWith("Seeds: "), true, "note 没有把 Seeds: 行挤下第 2 行(1:1 对齐不变)");
	const noteLine = lines.findIndex((line) => line.includes("was ignored"));
	ok(noteLine >= 2, "折叠 note 落在 Saved:/Seeds: 之后的散文行");
	// F-14b 保护点：noteLine 来自 findIndex，没找到就是 -1 —— 以前直接 lines[-1].includes(...) 会 TypeError
	const noteText = lineAt(lines, noteLine, "F-36 的 note 散文行");
	ok(noteText.includes(foldNote), "note 整条出现在散文行里(不是被截半)");
	eq(noteText.endsWith(zhNoteFor("fixture-wf").trimStart()), true, "加了折叠 note 之后 zh note 仍是它自己那一行的最后一段(APPROVED 语义不被顶掉)");
	eq((folded.match(/was ignored/g) ?? []).length, 1, "折叠 note 在一次回执里只出现一次(不在 JSON 与文本两处各写一遍)");
	eqJson(scope7b.parseSavedPaths(foldNote), [], "note 自己不是路径表(它不含 Saved: 锚点,也不会被别的锚点吃掉)");
	const foldedNoSeeds = drawSummary(fixture({ files: [], aspectRatioNote: foldNote, fileSeeds: [] }), NO_SKILL_STORE, seamOff);
	eqJson(scope7b.parseSavedPaths(foldedNoSeeds), [], "无产物时带 note 也不伪造路径表");
	ok(lineAt(linesOf(foldedNoSeeds), 0, "无产物时的 Saved: 行").endsWith("Saved: "), "无产物时 Saved: 行仍然空着结尾(note 在下一行)");
	const plain = drawSummary(fixture({ files }), NO_SKILL_STORE, seamOn);
	eq(plain.includes("was ignored"), false, "没折叠就不出现 note(否则用户以为插件丢过参数)");
	eqJson(scope7b.parseSavedPaths(plain), files, "不带 note 的旧回执解析结果一字未变(改动对既有回执零影响)");
	eq(drawSummary(fixture({ files, aspectRatioNote: "" }), NO_SKILL_STORE, seamOn), plain, 'note 为空串时不占散文段(不是打印一个 "undefined")');
	eq(drawSummary(fixture({ files, aspectRatioNote: undefined }), NO_SKILL_STORE, seamOn), plain, "note 缺失(undefined)时回执字节与旧的一致(旧结果没被塞进新字段)");
	eq(drawSummary(fixture({ files, aspectRatioNote: 42 }), NO_SKILL_STORE, seamOn), plain, "note 类型不对(脏值)时不进回执(不打印 42)");
	ok(IDX_SRC.includes("const aspectNote = typeof value.aspectRatioNote === \"string\" ? value.aspectRatioNote : \"\";"), "drawSummary 只接受字符串 note(自证:脏值不会打印进回执)");
	ok(sliceInner(IDX_SRC, "const extras = [", "].filter", "extras 段序").startsWith("pickNote, aspectNote, drawn, failed,"), "选型 note 与折叠 note 排在散文段最前、交付纪律与 zh note 仍在最后(段序钉)");
	ok(sliceInner(IDX_SRC, "GALLERY CONTRACT (client/index.js", "is injectable", "GALLERY CONTRACT 注释").includes("F-36"), "画廊契约注释写明 F-36 note 的落点约束(后来者看得见)");
	ok(sliceInner(IDX_SRC, "GALLERY CONTRACT (client/index.js", "is injectable", "GALLERY CONTRACT 注释").includes("F-37"), "画廊契约注释同样写明 F-37 note 的落点约束(两条 note 走同一条纪律)");
}

/* ---------- 7c. F-37:插件按 tag 兜底选中条目时的 note(真机 F-9d) ---------- */

{
	/* 标记的真实性在 tests/verify-rebuilt-taskc-index.mjs §6f 用真 pickWorkflow 钉；这里钉的是
	   「那句话进了回执之后，客户端的 Saved: 锚点是否毫发无损」——F-9d 的可见性修复不能反过来吞缩略图。 */
	const tagNote = pickTagNote({ name: "qwen2.1", pickVia: "tag", pickTag: "UI" });
	eq(tagNote, 'note: workflow "qwen2.1" was picked by tag "UI" — pass `workflow` explicitly to override.', "tag 兜底的 note 文案(契约原话，点名才能覆盖)");
	eq(tagNote.toLowerCase().includes("fallback"), false, "note 里不出现 fallback(中文语境会被读成降级/出错，而这里没有任何东西降级)");
	eq(tagNote.includes("\n"), false, "note 是单行(多一行就会被客户端「最后一条 Saved:」规则挑来当路径表)");
	eq(/[\\/]/.test(tagNote), false, "note 不含路径分隔符(硬要求:同一行不得混进路径,免得被切成伪产物)");
	eq(tagNote.includes("Saved:"), false, "note 不含 Saved: 锚点");
	const files = [join(skillDir, "one.png"), join(skillDir, "two.png"), join(skillDir, "three.png")];
	const scope7c = new Function("React", `${sliceThrough(CLI_SRC, "const GALLERY_WINDOW_BEFORE_MS", "\n\t\tconst blockText = ", "画廊解析区(F-37 复喂)")}\n\t\treturn { parseSavedPaths };`)({ createElement: () => null });
	const withPick = drawSummary(fixture({ files, pickNote: tagNote }), NO_SKILL_STORE, seamOn);
	const lines = linesOf(withPick);
	eqJson(scope7c.parseSavedPaths(withPick), files, "带选型 note 的回执 → 客户端仍解析出全部三个路径(一个都不少)");
	ok(lineAt(lines, 0, "F-37 的 Saved: 行").endsWith("three.png"), "Saved: 行仍然以最后一个路径结尾");
	eq(lineAt(lines, 0, "F-37 的 Saved: 行").includes("picked by tag"), false, "选型 note 不在 Saved: 行上(那是吞产物的老故障形态)");
	eq(lineAt(lines, 1, "F-37 的 Seeds: 行").startsWith("Seeds: "), true, "Seeds: 行仍在第 2 行(选型 note 没把版面挤乱)");
	const noteLine = lines.findIndex((line) => line.includes("picked by tag"));
	ok(noteLine >= 2, "note 落在 Saved:/Seeds: 之后的散文行(契约:必须在 Saved: 行之后)");
	// F-14b 保护点：noteLine 来自 findIndex，没找到就是 -1 —— 以前直接 lines[-1].includes(...) 会 TypeError
	const noteText7c = lineAt(lines, noteLine, "F-37 的 note 散文行");
	ok(noteText7c.includes(tagNote), "note 整条出现在散文行里(不是被截半)");
	eq((withPick.match(/picked by tag/g) ?? []).length, 1, "一次回执里只出现一次(不在 JSON 与文本各写一遍)");
	eqJson(scope7c.parseSavedPaths(tagNote), [], "note 自己不是路径表");
	const plain = drawSummary(fixture({ files }), NO_SKILL_STORE, seamOn);
	eq(plain.includes("picked by tag"), false, "★ 默认落位时不出这条 note(★ 就是用户自己摆的顺序，不需要解释)");
	eq(drawSummary(fixture({ files, pickNote: undefined }), NO_SKILL_STORE, seamOn), plain, "结果里没有 pickNote 字段时回执字节与旧的一致(显式点名/名字命中/★ 默认都走这条路)");
	eq(drawSummary(fixture({ files, pickNote: "" }), NO_SKILL_STORE, seamOn), plain, 'pickNote 为空串时不占散文段(不会打印一个空段或 "undefined")');
	eq(drawSummary(fixture({ files, pickNote: 42 }), NO_SKILL_STORE, seamOn), plain, "pickNote 是脏值时不进回执");
	ok(IDX_SRC.includes('const pickNote = typeof value.pickNote === "string" ? value.pickNote : "";'), "drawSummary 只接受字符串 pickNote(自证:脏值不会打印进回执)");
	/* 两条 note 同时存在(既兜底选型、又折叠了 aspectRatio)必须各自完整可见，且 Saved: 行不受影响 */
	const foldEntry = {
		name: "fold-wf",
		kind: "image",
		json: JSON.stringify({ "1": { class_type: "KSampler", inputs: {} } }),
		bindings: [{ node: "1", input: "width", ph: "width" }, { node: "1", input: "height", ph: "height" }],
	};
	const foldNote = foldRedundantAspectRatio(foldEntry, { aspect_ratio: "4:3 (Standard)", width: 1152, height: 864 }, { imageMp: 1, imageMultiple: 32 });
	const both = drawSummary(fixture({ files, pickNote: tagNote, aspectRatioNote: foldNote }), NO_SKILL_STORE, seamOn);
	const bothLines = linesOf(both);
	ok(bothLines.some((line) => line.includes("picked by tag") && line.includes("was ignored")), "两条 note 同一次运行里都在(互相不遮蔽)");
	ok(lineAt(bothLines, 0, "两条 note 都在时的 Saved: 行").endsWith("three.png"), "两条 note 都在时 Saved: 行仍然完好");
	eqJson(scope7c.parseSavedPaths(both), files, "两条 note 都在时客户端仍解析出全部路径");
	eq(lineAt(bothLines, bothLines.length - 1, "两条 note 都在时的末行(zh note)").endsWith(zhNoteFor("fixture-wf").trimStart()), true, "note 再多，zh note 仍是末段(问题④语义不被顶掉)");
	/* 服务端侧:字段只在 tag 分支出现，其余三档一个字节都不加(契约第 2/3 条) */
	const RT_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "runtime.js"), "utf8");
	ok(RT_SRC.includes("const pickNote = pickTagNote(entry)"), "runComfyUIInner 读的是 entry 上的标记(pickVia/pickTag 来自 lib/pick.js 的决策点)");
	ok(sliceInner(RT_SRC, "if (pickNote !== null) {", "}", "pickNote 上结果").includes("result.pickNote = pickNote;"), "pickNote 只在非 null 时挂上结果(★ 默认/点名的结果对象不多出一个字段)");
	ok(sliceInner(RT_SRC, "export function pickTagNote(entry) {", "\n\n", "pickTagNote 函数体").includes('entry.pickVia !== "tag"'), "只有 tag 档出 note:requested/name/default 一律 null(契约第 2、3 条)");
	ok(sliceInner(RT_SRC, "export function pickTagNote(entry) {", "\n\n", "pickTagNote 函数体").includes("by tag"), "note 文案在 runtime 里(不在测试里手抄一份)");
}

/* ---------- 8. 交付纪律家族在 index.js 的三处落点(与 taskc-index 互补) ---------- */

{
	ok(IDX_SRC.includes("comfy 生成的资产不要用 present 交付"), "present 工具守卫提到交付纪律");
	ok(IDX_SRC.includes("ComfyUI parameter discipline: for the comfy_* tools"), "comfyui:parameters 段是英文参数纪律(与交付纪律同族)");
	ok(IDX_SRC.includes("实时产物带"), "交付纪律文案提到实时产物带");
	ok(IDX_SRC.includes("回合尾画廊"), "交付纪律文案提到回合尾画廊");
	ok(IDX_SRC.includes("GALLERY CONTRACT"), "drawSummary 文档点名画廊契约");
}

console.log(`[verify-rebuilt-gallery-contract] 断言 ${total},失败 ${fails.length}`);
for (const f of fails) console.log(`FAIL: ${f}`);
console.log(fails.length === 0 ? "ALL PASS" : "SOME FAILED");
process.exitCode = fails.length === 0 ? 0 : 1;
