#!/usr/bin/env node
/* tests/verify-edit-retry-note.mjs — 0.6.1 T9：comfy_edit 回执里的「不要同轮重试」声明（t22）
 *
 * 用户反馈（0.6.1 开工单）：图像编辑跑完，如果画面几乎没变，模型会「不接受」这个结果，
 * 于是在同一轮里再发一次 comfy_edit 重试。这既白烧一次 GPU，更破坏了逐轮交互——看图判断
 * 该由用户做，模型只负责交付与建议。所以 comfy_edit 的回执必须自带一条纪律：结果不符预期
 * 是编辑类工作流的正常概率，不要自己发起第二次调用，只需向用户说明并建议（优化提示词 /
 * 换工作流或模型）。
 *
 * 本套件钉五件事（契约四条验收 + 一条接线证明）：
 *  1) edit 的回执里确有这条声明，语义完整（不符预期 / 含「画面几乎没有变化」 / 不要同轮再调
 *     comfy_edit / 只需说明并建议改提示词或换工作流与模型），且整份回执里只出现一次。
 *  2) 落点：声明在 Saved: 行与其后的 Seeds: 行之后的散文行里，绝不在 `finished. Saved:`
 *     那一行内；声明自己不含 "Saved:"、不含路径分隔符、不含换行（GALLERY CONTRACT：
 *     client/index.js 的 parseSavedPaths 读「Saved: 到第一个换行为止」，散文挤进同一行会把
 *     最后一个产物粘坏，声明里若出现路径形状的词会造出伪产物缩略图）。
 *  3) 真 client 解析往返：带声明的 edit 回执 → parseSavedPaths 解析出的路径表与 files
 *     完全一致（一个不多、一个不少）；零交付形态解析成空表。
 *  4) kind 门：image / outpaint / tts 的回执逐字节等于 0.6.0 快照（含 pickNote /
 *     aspectNote / tally / failed / previewNote / skill / zh 各段齐备的复杂形态），
 *     只有 edit 多出这一句；多抽与部分失败时声明仍只出现一次。0.8.5 (t1) 起 video 在同一个
 *     散文槽位出 VIDEO_SELFREVIEW_NOTE（视频不抽帧自评、不自行重跑），所以 video 的快照按新
 *     事实更新：0.6.0 段序一字不改，只在 previewNote 之后多这一句。
 *  5) 单一真源与接线：措辞是 index.js 里唯一的常量（按出现次数计），kind 门只有 editRetryNote
 *     一处，comfy_edit 的 render 确实走 generationResultRender → receiptText → drawSummary，
 *     否则这条声明永远不会到达模型。
 *
 * 手法：drawSummary / receiptText / editRetryNote / EDIT_RETRY_NOTE / VIDEO_SELFREVIEW_NOTE
 * 全部 import index.js
 * 真实现（不手抄措辞副本）；client 的 parseSavedPaths 从 client/index.js 切出真实现喂真回执；
 * 既有散文常量（交付纪律行、技能提示模板）从源码切片导出，快照只盯「新增段落的有无与位置」。
 * 零网络、零子进程、零写盘。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { drawSummary, receiptText, editRetryNote, EDIT_RETRY_NOTE, VIDEO_SELFREVIEW_NOTE } from "../index.js";

const ROOT = join(import.meta.dirname, "..");
const IDX_SRC = readFileSync(join(ROOT, "index.js"), "utf8");
const CLI_SRC = readFileSync(join(ROOT, "client", "index.js"), "utf8");

let assertions = 0;
const fails = [];
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) fails.push(what);
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const includes = (hay, needle, what) => ok(hay.includes(needle), `${what} —— 缺片段 ${JSON.stringify(needle)}`);
const countOf = (hay, needle) => hay.split(needle).length - 1;
ok(countOf("a\ub000a", "a") === 2, "countOf 自检：按出现次数计（防止把 needle 当正则）");
/* F-14b（与 verify-rebuilt-gallery-contract 同一纪律）：先证那一行存在再读内容，缺行记具名
   FAIL，绝不让 TypeError 炸掉整个文件——崩溃会吞掉 FAIL 清单与 exit code，读日志的人只看到一个栈。 */
function lineAt(lines, index, what) {
	if (!Number.isInteger(index) || index < 0 || typeof lines[index] !== "string") {
		fails.push(`${what}:第 ${index + 1} 行必须存在（实到 ${lines.length} 行，下标 ${index}）——F-14b`);
		return "";
	}
	return lines[index];
}
const linesOf = (text) => text.split("\n");
function sliceBetween(src, start, end, what) {
	const i = src.indexOf(start);
	ok(i >= 0, `切片起点在位（${what}）：${JSON.stringify(start)}`);
	const j = i >= 0 ? src.indexOf(end, i + start.length) : -1;
	ok(j >= 0, `切片终点在位（${what}）：${JSON.stringify(end)}`);
	return i >= 0 && j >= 0 ? src.slice(i, j + end.length) : "";
}
function sliceInner(src, start, end, what) {
	const piece = sliceBetween(src, start, end, what);
	return piece === "" ? "" : piece.slice(start.length, piece.length - end.length);
}
function sliceThrough(src, start, endBefore, what) {
	const i = src.indexOf(start);
	ok(i >= 0, `切片起点在位（${what}）：${JSON.stringify(start)}`);
	const j = i >= 0 ? src.indexOf(endBefore, i + start.length) : -1;
	ok(j >= 0, `切片终点在位（${what}）：${JSON.stringify(endBefore)}`);
	return i >= 0 && j >= 0 ? src.slice(i, j) : "";
}

/* 既有散文常量一律从源码切片导出，不手抄：本套件证的是「新增段落有无 + 落点」，
   既有文案被别处合法改写时快照不该假红。 */
const DELIVERY = sliceInner(IDX_SRC, 'const delivery = "', '";', "交付纪律行");
ok(DELIVERY.length > 20 && DELIVERY.includes("不要 present"), "交付纪律常量非空且含「不要 present」");
ok(!DELIVERY.includes("/") && !DELIVERY.includes("\\"), "夹具散文区（交付纪律行）不含路径分隔符 —— 于是「声明所在行不含分隔符」是有意义的断言");
const noteTpl = ((sliceBetween(IDX_SRC, "const note = skill === null", "`;", "技能提示行模板").match(/`([^`]*)`/) ?? ["", ""])[1]);
ok(noteTpl.includes("${skill}"), "技能提示模板含 ${skill}（据此拼快照，不手抄）");
const skillNoteFor = (absPath) => noteTpl.replace("${skill}", absPath);
const zhTpl = (sliceInner(IDX_SRC, "export function passthroughZhNote(", "\n}", "passthroughZhNote 函数体").match(/return `([^`]*)`/)?.[1] ?? "");
ok(zhTpl.startsWith(" "), "zh note 模板设计上带前导空格（drawSummary 用 .trimStart()，据此拼快照）");
const zhNoteFor = (name) => zhTpl.replace("${workflowName}", name).trimStart();

/* ---------- 夹具 ---------- */

const NO_SKILL_STORE = { dir: join(ROOT, "tests-no-such-store-dir"), get: () => undefined };
const SKILL_DIR = "C:\\skill-dir";
const SKILL_REL = "skills\\edit\\skilled-edit.md";
const SKILL_ABS = join(SKILL_DIR, SKILL_REL);
const SKILL_STORE = { dir: SKILL_DIR, get: (name) => (name === "skilled-edit" ? { skill: SKILL_REL } : undefined) };
const ZH_OFF = { resolvePassthroughEntryFlag: () => false };
const ZH_ON = { resolvePassthroughEntryFlag: () => true };

function fixture(over = {}) {
	const v = { workflow: "fixture-edit", kind: "edit", files: ["C:/out/a.png", "C:/out/b.png"], attempts: 1, draws: 1, failures: [], ...over };
	if (!("fileSeeds" in v) && !("seeds" in v) && !("seed" in v)) v.fileSeeds = v.files.map((_, i) => 1000 + i);
	return v;
}
const noteOnce = (text) => countOf(text, EDIT_RETRY_NOTE);
// 0.6.0 的 assembly（本任务只允许在 previewNote 之后插一段）：写出来当快照基线
const legacy060 = (kind, name, files, seeds, proseSegments) => `ComfyUI workflow "${name}" (${kind}) finished. Saved: ${files.join(", ")}\nSeeds: ${seeds.join(", ")}\n${proseSegments.filter((s) => s !== "").join(" ")}`;

/* ---------- 1. kind 门：editRetryNote 是纯函数，只有 edit 出这句话 ---------- */

eq(editRetryNote("edit"), EDIT_RETRY_NOTE, "editRetryNote(\"edit\") 返回措辞常量本身（同一引用，不是副本）");
eq(editRetryNote("video"), VIDEO_SELFREVIEW_NOTE, "0.8.5 (t1)：editRetryNote(\"video\") 走视频纪律（同一槽位），不是空串、也不是编辑纪律");
ok(VIDEO_SELFREVIEW_NOTE !== EDIT_RETRY_NOTE, "视频纪律与编辑纪律是两条措辞（kind 门不串台）");
for (const kind of ["image", "outpaint", "tts", "", "Edit", "editing", undefined, null, 0]) {
	eq(editRetryNote(kind), "", `editRetryNote(${JSON.stringify(kind)}) 为空串：这条纪律只管图像编辑`);
}
eq(editRetryNote(), "", "不传 kind 也是空串（默认参数）");
ok(typeof EDIT_RETRY_NOTE === "string" && EDIT_RETRY_NOTE.length >= 40, "措辞常量非空可读");

/* ---------- 2. 措辞语义完整（契约验收 ①）---------- */

for (const needle of ["编辑结果", "不符预期", "画面几乎没有变化", "不要在同一轮里再次调用 comfy_edit 重试", "只需在回复中说明结果", "建议", "优化提示词", "工作流", "模型"]) {
	includes(EDIT_RETRY_NOTE, needle, `声明含 ${JSON.stringify(needle)}（语义完整，模型不需要再猜该怎么做）`);
}
eq(EDIT_RETRY_NOTE.includes("Saved:"), false, "声明不含 \"Saved:\"（parseSavedPaths 的锚点字样绝不能出现在散文里）");
eq(EDIT_RETRY_NOTE.includes("/") || EDIT_RETRY_NOTE.includes("\\"), false, "声明不含路径分隔符（含斜杠的词会被 parseSavedPaths 读成伪产物）");
eq(EDIT_RETRY_NOTE.includes("\n") || EDIT_RETRY_NOTE.includes("\r"), false, "声明单行（多行会开出第三行，client 的「最后一条 Saved: 匹配」规则可能被劫持）");
includes(EDIT_RETRY_NOTE, "comfy_edit", "声明点名 comfy_edit：模型要防的正是自己再调这个工具");

/* ---------- 3. edit 回执的落点（契约验收 ②）---------- */

{
	const text = drawSummary(fixture(), NO_SKILL_STORE, ZH_OFF);
	const lines = linesOf(text);
	eq(lines.length, 3, `无技能、旗标 off 的 edit 回执是 3 行（Saved: / Seeds: / 散文），实到 ${lines.length}`);
	eq(lineAt(lines, 0, "Saved: 行"), 'ComfyUI workflow "fixture-edit" (edit) finished. Saved: C:/out/a.png, C:/out/b.png', "第 1 行逐字未变：声明没有挤进 Saved: 行");
	eq(lineAt(lines, 1, "Seeds: 行"), "Seeds: 1000, 1001", "第 2 行仍是 Seeds:（声明也没插到 Saved: 与 Seeds: 之间）");
	eq(lineAt(lines, 2, "散文行"), `${EDIT_RETRY_NOTE} ${DELIVERY}`, "声明独占散文行开头，交付纪律紧随其后（契约钉的 previewNote 之后、note/delivery 之前）");
	eq(noteOnce(text), 1, "整份回执里声明只出现一次");
	const prose = lineAt(lines, 2, "散文行");
	eq(prose.includes("Saved:"), false, "声明所在行不含 \"Saved:\"");
	eq(prose.includes("/") || prose.includes("\\"), false, "声明所在行不含路径分隔符");
	ok(text.indexOf(EDIT_RETRY_NOTE) > text.indexOf("Seeds: "), "声明位于 Seeds: 之后（合同：位于 Saved:/Seeds: 行之后的散文行）");
	ok(/finished\. Saved: [^\r\n]*\r?\n/.test(text), "Saved: 行仍以换行收尾（client 读「到第一个换行为止」）");
}

/* 带技能的 edit：散文行里同时有技能绝对路径与声明；声明仍只一次，Saved: 行不动。 */
{
	const text = drawSummary(fixture({ workflow: "skilled-edit" }), SKILL_STORE, ZH_OFF);
	const lines = linesOf(text);
	eq(lineAt(lines, 0, "带技能的 Saved: 行"), 'ComfyUI workflow "skilled-edit" (edit) finished. Saved: C:/out/a.png, C:/out/b.png', "有技能时 Saved: 行依旧逐字不变");
	const prose = lineAt(lines, 2, "带技能的散文行");
	includes(prose, skillNoteFor(SKILL_ABS), "技能提示仍在散文行（本任务没动它）");
	includes(prose, EDIT_RETRY_NOTE, "技能提示与声明共存（声明不被技能段挤掉）");
	ok(prose.indexOf(EDIT_RETRY_NOTE) < prose.indexOf(skillNoteFor(SKILL_ABS)), "声明排在技能提示之前（契约钉的落点）");
	eq(noteOnce(text), 1, "有技能时声明也只出现一次");
}

/* 零交付形态（工作流只有 Preview* 节点）：声明照样到位，且不与 previewNote 混成一团。 */
{
	const previewNote = "此工作流的输出节点全是 Preview*，已丢弃 3 个预览产物（本次 3 次抽卡累计）。";
	const text = drawSummary(fixture({ workflow: "preview-only", files: [], fileSeeds: [], attempts: 3, draws: 3, previewDropped: 3, previewNote }), NO_SKILL_STORE, ZH_OFF);
	const lines = linesOf(text);
	eq(lines.length, 2, "零交付无 Seeds 行 → 只有 Saved: 行 + 散文行");
	eq(lineAt(lines, 0, "零交付 Saved: 行"), 'ComfyUI workflow "preview-only" (edit) finished. Saved: ', "零交付时第 1 行仍是空的 Saved: 行（声明没被写进那一行）");
	const prose = lineAt(lines, 1, "零交付散文行");
	includes(prose, previewNote, "previewNote 在前（「发生了什么」那一组）");
	includes(prose, EDIT_RETRY_NOTE, "零交付时也有「不要同轮重试」声明（这类工作流最容易交出无变化的结果）");
	ok(prose.indexOf(previewNote) < prose.indexOf(EDIT_RETRY_NOTE), "声明紧随 previewNote 之后（契约钉的落点）");
	eq(noteOnce(text), 1, "零交付形态里声明只出现一次");
}

/* 多抽 + 部分失败：声明仍只一次，tally / failed 段照旧在前。 */
{
	const text = drawSummary(fixture({ attempts: 3, draws: 4, failures: [{ attempt: 2, message: "node exploded\nsecond line" }] }), NO_SKILL_STORE, ZH_OFF);
	const prose = lineAt(linesOf(text), 2, "多抽部分失败的散文行");
	includes(prose, "3/4 attempt(s) succeeded.", "tally 段仍在（没打乱既有段落）");
	includes(prose, "attempt 2: node exploded second line.", "失败信息压成一行（既有纪律不动）");
	includes(prose, EDIT_RETRY_NOTE, "部分失败时同样给出声明（失败也不是模型自己重跑的理由）");
	eq(noteOnce(text), 1, "多抽/部分失败时声明只出现一次（extras 每段一行、整串只 join 一次）");
	ok(prose.indexOf("attempt(s) succeeded") < prose.indexOf(EDIT_RETRY_NOTE), "声明在 tally/failed 之后（不遮蔽「这次到底发生了什么」）");
}

/* zh 旗标 on 的 edit：声明与 zh note 共存，zh note 仍是该段最后一句。 */
{
	const text = drawSummary(fixture(), NO_SKILL_STORE, ZH_ON);
	const prose = lineAt(linesOf(text), 2, "zh on 的散文行");
	includes(prose, EDIT_RETRY_NOTE, "zh 旗标 on 时声明仍在");
	includes(prose, zhNoteFor("fixture-edit"), "zh note 文案逐字不变（切片拼回）");
	ok(prose.indexOf(EDIT_RETRY_NOTE) < prose.lastIndexOf("zh-passthrough"), "zh note 保持散文段最后（0.5.0 的段落顺序没被本任务改动）");
	eq(noteOnce(text), 1, "zh on 时声明也只出现一次");
}

/* comfy_edit 真正走的渲染路径：receiptText 把 inline / attach 两段各加一行。 */
{
	const v = fixture();
	const text = receiptText(v, ZH_OFF, "Some images were not inlined into the conversation (this model route does not accept image input); open the saved files.", "2 image(s) attached below.");
	const lines = linesOf(text);
	eq(lines.length, 5, "comfy_edit 的完整回执是 5 行（Saved / Seeds / 散文 / inline 说明 / attach 说明）");
	eq(lineAt(lines, 0, "receiptText Saved 行").startsWith('ComfyUI workflow "fixture-edit" (edit) finished. Saved: '), true, "第 1 行仍是 Saved: 回执");
	includes(lineAt(lines, 2, "receiptText 散文行"), EDIT_RETRY_NOTE, "声明在 receiptText 的第 3 行（没被后续行挤掉）");
	eq(lineAt(lines, 4, "attach 行"), "2 image(s) attached below.", "附件说明自己一行、仍在最后（声明不是全文最后一句也无妨：它自己成行）");
	eq(noteOnce(text), 1, "receiptText 里声明只出现一次");
	eq(receiptText(v, ZH_OFF), drawSummary(v, NO_SKILL_STORE, ZH_OFF), "无附加段时 receiptText == drawSummary（同一真实现，没有第二份措辞）");
}

/* ---------- 4. 真 client 的 parseSavedPaths 往返（契约验收 ②）---------- */

{
	const region = sliceThrough(CLI_SRC, "const GALLERY_WINDOW_BEFORE_MS", "\n\t\tconst blockText = ", "画廊解析区");
	const scope = new Function("React", `${region}\n\t\treturn { parseSavedPaths };`)({ createElement: () => null });
	ok(typeof scope.parseSavedPaths === "function", "切出的 parseSavedPaths 是真实现（可调用）");

	const files = ["C:/out/a.png", "C:/out/b.png"];
	const withNote = drawSummary(fixture({ files }), NO_SKILL_STORE, ZH_OFF);
	eqJson(scope.parseSavedPaths(withNote), files, "带声明的 edit 回执 → 客户端解析出的路径表与 files 完全一致（不多不少）");
	eq(scope.parseSavedPaths(withNote).length, files.length, "Seeds 单元与声明都不进路径表（列数仍等于产物数）");

	const skillText = drawSummary(fixture({ workflow: "skilled-edit", files }), SKILL_STORE, ZH_OFF);
	eqJson(scope.parseSavedPaths(skillText), files, "散文行里有技能绝对路径时，声明与技能段都不造伪产物（列表仍两条）");

	const empty = drawSummary(fixture({ workflow: "preview-only", files: [], fileSeeds: [] }), NO_SKILL_STORE, ZH_OFF);
	eqJson(scope.parseSavedPaths(empty), [], "零交付 + 声明 → 解析成空表，不报错也不伪造");

	eqJson(scope.parseSavedPaths(EDIT_RETRY_NOTE), [], "声明单独一段文本里没有 Saved: 锚点 → 不是路径表");
	const hijack = `agent 说：Saved: C:/out/evil.png\n${drawSummary(fixture({ files }), NO_SKILL_STORE, ZH_OFF)}`;
	eqJson(scope.parseSavedPaths(hijack), files, "别的文本引用「Saved:」不劫持列表（锚点仍是 finished. Saved:）");
	const two = `${drawSummary(fixture({ workflow: "first", files: ["C:/out/old.png"] }), NO_SKILL_STORE, ZH_OFF)}\n${drawSummary(fixture({ files }), NO_SKILL_STORE, ZH_OFF)}`;
	eqJson(scope.parseSavedPaths(two), files, "一次文本里两条 edit 回执 → 取最后一条（回合尾画廊语义不变）");
	const fused = `ComfyUI workflow "fixture-edit" (edit) finished. Saved: ${files[0]} ${EDIT_RETRY_NOTE}\nSeeds: 1000`;
	eqJson(scope.parseSavedPaths(fused), [files[0]], "反证：若声明被拼到 Saved: 同一行，客户端会截断列表（这正是落点纪律要防的历史故障形态）");
}

/* ---------- 5. 其它 kind 逐字节等于 0.6.0 快照（契约验收 ③）---------- */

for (const kind of ["image", "outpaint", "video", "tts"]) {
	const v = fixture({ kind, workflow: `wf-${kind}` });
	const text = drawSummary(v, NO_SKILL_STORE, ZH_OFF);
	eq(text, legacy060(kind, `wf-${kind}`, v.files, v.fileSeeds, kind === "video" ? [VIDEO_SELFREVIEW_NOTE, DELIVERY] : [DELIVERY]), kind === "video" ? "video 的简单回执 = 0.6.0 快照 + 一句视频纪律（同一散文槽位，不新开段）" : `${kind} 的简单回执逐字节等于 0.6.0 快照`);
eq(countOf(text, VIDEO_SELFREVIEW_NOTE), kind === "video" ? 1 : 0, `${kind} 回执里视频纪律的出现次数（video=1，其余=0）`);
	eq(noteOnce(text), 0, `${kind} 回执里没有「不要同轮重试」声明`);
	eq(linesOf(text).length, 3, `${kind} 行数不变（3 行）`);
}

{
	// 复杂形态：pickNote / aspectNote / tally / failed / previewNote / skill / zh 全齐 —— 0.6.0 段序一字未改
	const files = ["C:/out/1.png", "C:/out/1.latent", "C:/out/2.png"];
	const pickNoteTxt = "选型：按 tag「UI」兜底选中 krea2-t2i。";
	const aspectTxt = "aspectRatio folded: 16:9 dropped in favour of the call's explicit size 1152x864.";
	const previewTxt = "已丢弃 1 个预览产物。";
	const complex = {
		workflow: "skilled-edit",
		files,
		fileSeeds: [11, 11, 12],
		attempts: 3,
		draws: 4,
		failures: [{ attempt: 2, message: "boom" }],
		aspectRatioNote: aspectTxt,
		pickNote: pickNoteTxt,
		previewNote: previewTxt,
	};
	const head060 = [pickNoteTxt, aspectTxt, "3/4 attempt(s) succeeded.", "attempt 2: boom.", previewTxt];
	const tail060 = [skillNoteFor(SKILL_ABS), DELIVERY, zhNoteFor("skilled-edit")];
	const imageText = drawSummary({ ...complex, kind: "image" }, SKILL_STORE, ZH_ON);
	eq(imageText, legacy060("image", "skilled-edit", files, [11, 11, 12], [...head060, ...tail060]), "image 的复杂回执（各段齐备）逐字节等于 0.6.0 快照");
	eq(noteOnce(imageText), 0, "复杂形态的 image 回执也不含 edit 声明");
	for (const outKind of ["outpaint", "tts"]) {
		eq(drawSummary({ ...complex, kind: outKind }, SKILL_STORE, ZH_ON), legacy060(outKind, "skilled-edit", files, [11, 11, 12], [...head060, ...tail060]), `${outKind} 的复杂回执同样逐字节不变`);
	}
	eq(drawSummary({ ...complex, kind: "video" }, SKILL_STORE, ZH_ON), legacy060("video", "skilled-edit", files, [11, 11, 12], [...head060, VIDEO_SELFREVIEW_NOTE, ...tail060]), "video 的复杂回执 = 0.6.0 段序 + previewNote 之后那一句视频纪律（其余段一字不差）");
// 同一夹具改成 edit：唯一差异就是 previewNote 之后多出的那一段
	const editText = drawSummary({ ...complex, kind: "edit" }, SKILL_STORE, ZH_ON);
	eq(editText, legacy060("edit", "skilled-edit", files, [11, 11, 12], [...head060, EDIT_RETRY_NOTE, ...tail060]), "同夹具改成 edit：只多出 previewNote 之后的声明段，其余段序不动");
	eq(noteOnce(editText), 1, "复杂 edit 形态里声明出现一次");
	ok(editText !== imageText, "对照证明：kind 是唯一变量（同样的输入，edit 多出这一句）");
	{
		// 结构对照：两形态行数相同，只有第 1 行的 kind 标记与第 3 行多出的那段不同（Seeds 行一字不差）。
		const imageLines = linesOf(imageText);
		const editLines = linesOf(editText);
		eq(editLines.length, imageLines.length, "两形态行数相同（多一段文字，不多一行）");
		eq(lineAt(editLines, 0, "edit 复杂 Saved 行"), lineAt(imageLines, 0, "image 复杂 Saved 行").replace("(image)", "(edit)"), "第 1 行只差 kind 标记（Saved: 列表不受声明影响）");
		eq(lineAt(editLines, 1, "edit 复杂 Seeds 行"), lineAt(imageLines, 1, "image 复杂 Seeds 行"), "第 2 行 Seeds 一字不差");
		eq(lineAt(editLines, 2, "edit 复杂散文行"), lineAt(imageLines, 2, "image 复杂散文行").replace(`${previewTxt} `, `${previewTxt} ${EDIT_RETRY_NOTE} `), "第 3 行只在 previewNote 之后插入声明，前后文字一字不差");
	}
}

/* 脏 kind / 缺 kind：不炸，也不出声明（回执形状按 0.5.0 的宽松约定）。 */
for (const kind of [undefined, null, 42, ""]) {
	const text = drawSummary(fixture({ kind }), NO_SKILL_STORE, ZH_OFF);
	eq(noteOnce(text), 0, `kind=${JSON.stringify(kind)} 时不出声明（kind 门只在 "edit"/"video" 上为真）`);
}

/* ---------- 6. 单一真源 + 接线（防退化）---------- */

eq(countOf(IDX_SRC, "export const EDIT_RETRY_NOTE"), 1, "措辞常量只有一个定义（不复制第二份文案）");
eq(countOf(IDX_SRC, EDIT_RETRY_NOTE), 1, "整段措辞在 index.js 里只出现一次（连注释里也不许出现副本）");
eq(countOf(IDX_SRC, "export function editRetryNote"), 1, "kind 门只有 editRetryNote 一处定义");
eq(countOf(IDX_SRC, "editRetryNote(value.kind)"), 1, "drawSummary 里只调用一次 kind 门（不在两处各拼各的）");
eq(countOf(IDX_SRC, 'kind === "edit" ? EDIT_RETRY_NOTE'), 1, "kind 判定只写一次（别的模块不得再判 edit 拼文案）");
	includes(IDX_SRC, "previewNote, editNote, outpaintFactNote(value), upscaleFactNote(value), resizeFactNote(value), note, delivery,", "extras 段序钉死：声明在 previewNote 之后、C1 的 outpaintFactNote、0.9.9 的 upscaleFactNote、0.9.10 的 resizeFactNote 与 note/delivery 之前（契约钉的落点）");
eq(countOf(IDX_SRC, "const extras = [pickNote, aspectNote, drawn, failed, previewNote, editNote,"), 1, "extras 的 0.5.0 前缀段序（pickNote,aspectNote,drawn,failed）未动，只在 previewNote 后插入 editNote");
includes(IDX_SRC, "T9 (t22) adds one more tail: the edit-retry declaration", "GALLERY CONTRACT 文档点名这条新尾巴（后来人能看到散文区的完整清单）");
includes(IDX_SRC, 'const previewNote = typeof value.previewNote === "string" ? value.previewNote : "";', "t14 的 previewNote 取法未改（本任务只在其后插一段）");

/* 接线：comfy_edit 的 render 走 generationResultRender → receiptText → drawSummary，
   否则声明永远不会到达模型。 */
{
	const editTool = sliceThrough(IDX_SRC, 'name: "comfy_edit",', '\n\t\t\tname: "', "comfy_edit 工具块");
	includes(editTool, 'output: { schema: { type: "json" }, render: generationResultRender }', "comfy_edit 的 render 是 generationResultRender（声明据此到达模型）");
eq(countOf(IDX_SRC, "render: generationResultRender"), 5, "generate/edit/outpaint 三个图像类工具 + 0.9.6 需求② 的 inpaint + 0.9.9 需求② 的 comfy_upscale（交出去的同样是一批文件，回执口径就该跟编辑一致）共用这一份 render（tts/video 各有自己的 render，不受本任务影响）");
	includes(IDX_SRC, "function generationResultRender(", "generationResultRender 存在");
	eq(countOf(IDX_SRC, "text: receiptText("), 2, "两处 comfy_* 结果文本走 receiptText（与 gallery-contract 的既有计数钉一致，本任务没新增第二处）");
}

console.log(`verify-edit-retry-note: ${assertions} 断言，${fails.length} 失败`);
if (fails.length > 0) {
	for (const f of fails) console.error(`FAIL: ${f}`);
	process.exit(1);
}
