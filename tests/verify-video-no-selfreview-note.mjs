#!/usr/bin/env node
/* tests/verify-video-no-selfreview-note.mjs — 0.8.5 (t1)：视频产物「不抽帧自评 / 不自行重跑」纪律
 *
 * 用户反馈（0.8.5 开工单）：comfy_video 返回之后，模型会像看图片那样抽几帧「看画面」，据此自评
 * 画质，然后擅自在同一轮里重跑。视频一次渲染以分钟计，重跑既不可靠又极耗时；画面是否合意和图片
 * 一样是用户的权利。所以这条纪律写进模型能看到的三个真源：
 *   ① comfy_video 工具 description（调用前就会读到）；
 *   ② comfyui:parameters 系统段里追加的一句（段内追加，不新开第二段）；
 *   ③ kind="video" 回执尾部散文段 —— 与 editNote 同一个槽位（previewNote 之后、note/delivery
 *      之前），由 editRetryNote 的 kind 门分派到 VIDEO_SELFREVIEW_NOTE。
 *
 * 本套件钉（契约验收 ①–⑥ + 防退化）：
 *  1) 常量本身：单行、不含 "Saved:"、不含 / 与 \、不含换行、不含 read_image 与搬运禁令的复读，
 *     并含三条禁令与理由（抽帧/截图/转码不再检视、不下画面质量的评价结论、不自行重跑或重抽；
 *     渲染以分钟计、判决权属用户；正确动作 = 交付 + 建议 + 等用户决定）。
 *  2) kind 门：editRetryNote("video") === VIDEO_SELFREVIEW_NOTE；image / outpaint / tts /
 *     空串 / 脏值仍是空串（kind 门只在一处定义，且 drawSummary 里只调用一次）。
 *  3) 落点：video 回执的散文行 = [pickNote, aspectNote, tally, failed, previewNote,
 *     VIDEO_SELFREVIEW_NOTE, skill, delivery, zh] 的顺序（previewNote 之后），整份回执仍是
 *     Saved: / Seeds: / 散文 三行；零交付形态也照样带这一段。
 *  4) 非 video 不串台：image / edit / outpaint / tts 的简单与复杂回执逐字节等于 0.6.0 assembly
 *     （edit 只多 EDIT_RETRY_NOTE），四个 kind 的回执里都不出现 VIDEO_SELFREVIEW_NOTE。
 *  5) 真 client 的 parseSavedPaths 往返：带视频纪律的 video 回执仍解析出全部交付路径；
 *     零交付 → 空表；常量单独成文本 → 不是路径表；纪律被拼进 Saved: 行 → 列表截断（反证）。
 *  6) 单一真源 + 真源位置：VIDEO_SELFREVIEW_NOTE 的定义与整段措辞在 index.js 里各只一次；
 *     comfy_video 的 description 含英文版三条禁令与理由；comfyui:parameters 段内含同等英文条款，
 *     系统段段数不变（仍然是 5 段，不新开第二段）。
 *  7) 0.9.5 #13（长作业语义，backlog 第 13 条 C-1/C-2/C-3）：同一处 description 里追加「超时 ≠ 渲染失败 /
 *     别重提交 / 别自己轮询 / 别用 /view 下载 / 别手写 sidecar 硬凑二采」的英文条款（段首标记
 *     `Long-job reality (0.9.5 #13)`），系统段里追加同口径的【中文】条款（`生视频是分钟级作业`），
 *     duration 参数描述补「上界可取 + 收尾报成片实际长度」。三份各自只有一处真源，中英不互相复读。
 *
 * 手法：drawSummary / receiptText / editRetryNote / EDIT_RETRY_NOTE / VIDEO_SELFREVIEW_NOTE
 * 全部 import index.js 真实现（不手抄措辞副本）；client 的 parseSavedPaths 从 client/index.js
 * 切出真实现喂真回执；既有散文常量（delivery / 技能提示 / zh note）从源码切片导出，快照只盯
 * 「新增段落的有无与位置」。零网络、零子进程、零写盘。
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
/* F-14b（与 verify-edit-retry-note 同一纪律）：先证那一行存在再读内容，缺行记具名 FAIL，
   绝不让 TypeError 炸掉整个文件——崩溃会吞掉 FAIL 清单与 exit code。 */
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
const SKILL_REL = "skills\\video\\skilled-video.md";
const SKILL_ABS = join(SKILL_DIR, SKILL_REL);
const SKILL_STORE = { dir: SKILL_DIR, get: (name) => (name === "skilled-video" ? { skill: SKILL_REL } : undefined) };
const ZH_OFF = { resolvePassthroughEntryFlag: () => false };
const ZH_ON = { resolvePassthroughEntryFlag: () => true };

function fixture(over = {}) {
	const v = { workflow: "fixture-video", kind: "video", files: ["C:/out/a.mp4", "C:/out/b.mp4"], attempts: 1, draws: 1, failures: [], ...over };
	if (!("fileSeeds" in v) && !("seeds" in v) && !("seed" in v)) v.fileSeeds = v.files.map((_, i) => 1000 + i);
	return v;
}
const videoNoteOnce = (text) => countOf(text, VIDEO_SELFREVIEW_NOTE);
// 0.6.0 的 assembly（本任务只允许在 previewNote 之后插一段）：写出来当快照基线
const legacy060 = (kind, name, files, seeds, proseSegments) => `ComfyUI workflow "${name}" (${kind}) finished. Saved: ${files.join(", ")}\nSeeds: ${seeds.join(", ")}\n${proseSegments.filter((s) => s !== "").join(" ")}`;

/* ═══════════════════════════ 1. 常量本身（契约验收 ①） ═══════════════════════════ */

ok(typeof VIDEO_SELFREVIEW_NOTE === "string" && VIDEO_SELFREVIEW_NOTE.length >= 40, "视频纪律常量非空可读");
for (const needle of ["抽帧", "截图", "转码", "检视画面", "评价结论", "视频渲染以分钟计", "重跑代价", "由用户判断", "交付这条结果", "建议", "不要自行重跑或重抽", "等用户决定"]) {
	includes(VIDEO_SELFREVIEW_NOTE, needle, `声明含 ${JSON.stringify(needle)}（三条禁令 + 理由 + 正确动作，模型不需要再猜）`);
}
eq(VIDEO_SELFREVIEW_NOTE.includes("Saved:"), false, "声明不含 \"Saved:\"（parseSavedPaths 的锚点字样绝不能出现在散文里）");
eq(VIDEO_SELFREVIEW_NOTE.includes("/") || VIDEO_SELFREVIEW_NOTE.includes("\\"), false, "声明不含路径分隔符（含斜杠的词会被 parseSavedPaths 读成伪产物）");
eq(VIDEO_SELFREVIEW_NOTE.includes("\n") || VIDEO_SELFREVIEW_NOTE.includes("\r"), false, "声明单行（多行会开出第三行，client 的「最后一条 Saved: 匹配」规则可能被劫持）");
eq(VIDEO_SELFREVIEW_NOTE.includes("read_image"), false, "声明不复读 read_image 指引（那条在 editNote/系统段里，asset-copy 套件钉 video 回执里没有它）");
eq(VIDEO_SELFREVIEW_NOTE.includes("复制"), false, "声明不复读 T10 的搬运禁令（同源纪律各司其职，不把两条消息并成一条）");
eq(/[A-Za-z]:[\\/]/.test(VIDEO_SELFREVIEW_NOTE), false, "声明不含盘符形态路径（C:\\… 会被 client 当路径）");

/* ═══════════════════════════ 2. kind 门（纯函数，同一槽位的分派） ═══════════════════════════ */

eq(editRetryNote("video"), VIDEO_SELFREVIEW_NOTE, "editRetryNote(\"video\") 返回视频纪律常量本身（同一引用，不是副本）");
eq(editRetryNote("edit"), EDIT_RETRY_NOTE, "edit 仍返回编辑纪律（两条纪律不互相顶替）");
ok(VIDEO_SELFREVIEW_NOTE !== EDIT_RETRY_NOTE, "视频纪律与编辑纪律是两条措辞");
for (const kind of ["image", "outpaint", "tts", "", "Video", "videos", undefined, null, 0]) {
	eq(editRetryNote(kind), "", `editRetryNote(${JSON.stringify(kind)}) 为空串：视频纪律只对 kind === "video" 成立`);
}
eq(editRetryNote(), "", "不传 kind 也是空串（默认参数）");

/* ═══════════════════════════ 3. 落点与形态（契约验收 ②③） ═══════════════════════════ */

{
	const v = fixture();
	const text = drawSummary(v, NO_SKILL_STORE, ZH_OFF);
	const lines = linesOf(text);
	eq(lines.length, 3, `无技能、旗标 off 的 video 回执是 3 行（Saved: / Seeds: / 散文），实到 ${lines.length}`);
	eq(lineAt(lines, 0, "Saved: 行"), 'ComfyUI workflow "fixture-video" (video) finished. Saved: C:/out/a.mp4, C:/out/b.mp4', "第 1 行逐字未变：视频纪律没有挤进 Saved: 行");
	eq(lineAt(lines, 1, "Seeds: 行"), "Seeds: 1000, 1001", "第 2 行仍是 Seeds:（纪律也没插到 Saved: 与 Seeds: 之间）");
	eq(lineAt(lines, 2, "散文行"), `${VIDEO_SELFREVIEW_NOTE} ${DELIVERY}`, "第 3 行 = 视频纪律 + 交付纪律（纪律在 delivery 之前）");
	eq(text, legacy060("video", "fixture-video", v.files, v.fileSeeds, [VIDEO_SELFREVIEW_NOTE, DELIVERY]), "video 简单回执 = 0.6.0 快照 + 一句视频纪律（同一散文槽位，不新开段）");
	eq(videoNoteOnce(text), 1, "整份回执里视频纪律只出现一次");
	eq(countOf(text, EDIT_RETRY_NOTE), 0, "video 回执里没有编辑纪律（kind 门不串台）");
	ok(text.indexOf(VIDEO_SELFREVIEW_NOTE) > text.indexOf("Seeds: "), "纪律位于 Seeds: 之后（合同：散文行）");
	ok(/finished\. Saved: [^\r\n]*\r?\n/.test(text), "Saved: 行仍以换行收尾（client 读「到第一个换行为止」）");
}

/* 零交付形态（工作流只有 Preview* 节点）：previewNote 在前、视频纪律紧随其后。 */
{
	const previewTxt = "此工作流的输出节点全是 Preview*，已丢弃 3 个预览产物（本次 3 次抽卡累计）。";
	const v = fixture({ workflow: "preview-only", files: [], fileSeeds: [], previewNote: previewTxt });
	const text = drawSummary(v, NO_SKILL_STORE, ZH_OFF);
	const lines = linesOf(text);
	eq(lines.length, 2, "零交付的 video 回执 2 行（Saved: / 散文，无 Seeds）");
	eq(lineAt(lines, 0, "零交付 Saved 行"), 'ComfyUI workflow "preview-only" (video) finished. Saved: ', "零交付的 Saved: 行形状不变");
	eq(lineAt(lines, 1, "零交付散文行"), `${previewTxt} ${VIDEO_SELFREVIEW_NOTE} ${DELIVERY}`, "previewNote 先于视频纪律（契约钉的 previewNote 之后）");
	eq(text, `ComfyUI workflow "preview-only" (video) finished. Saved: \n${previewTxt} ${VIDEO_SELFREVIEW_NOTE} ${DELIVERY}`, "零交付形态同样只多这一段，段序 = previewNote → 视频纪律 → delivery（无 Seeds 行）");
	eq(videoNoteOnce(text), 1, "零交付时纪律仍只出现一次");
}

/* 复杂形态：pickNote / aspectNote / tally / failed / previewNote / skill / zh 全齐 —— 0.6.0 段序一字未改。 */
{
	const files = ["C:/out/a.png", "C:/out/b.png"];
	const pickTxt = "选法：按 tag「视频」兜底选中 minimax-h3-video。";
	const aspectTxt = "aspectRatio folded: 16:9 dropped in favour of the call's explicit size 1280x720.";
	const previewTxt = "已丢弃 1 个预览产物。";
	const complex = {
		workflow: "skilled-video",
		kind: "video",
		files,
		fileSeeds: [11, 12],
		attempts: 3,
		draws: 4,
		failures: [{ attempt: 2, message: "boom" }],
		aspectRatioNote: aspectTxt,
		pickNote: pickTxt,
		previewNote: previewTxt,
	};
	const head060 = [pickTxt, aspectTxt, "3/4 attempt(s) succeeded.", "attempt 2: boom.", previewTxt];
	const tail060 = [skillNoteFor(SKILL_ABS), DELIVERY, zhNoteFor("skilled-video")];
	const videoText = drawSummary(complex, SKILL_STORE, ZH_ON);
	eq(videoText, legacy060("video", "skilled-video", files, [11, 12], [...head060, VIDEO_SELFREVIEW_NOTE, ...tail060]), "video 的复杂回执 = 0.6.0 段序 + previewNote 之后那一句视频纪律（其余段一字不差）");
	eq(linesOf(videoText).length, 3, "复杂形态仍是 3 行（多一段文字，不多一行）");
	eq(videoNoteOnce(videoText), 1, "复杂形态里视频纪律只出现一次");
	const prose = lineAt(linesOf(videoText), 2, "复杂形态的散文行");
	ok(prose.indexOf(previewTxt) < prose.indexOf(VIDEO_SELFREVIEW_NOTE), "纪律排在 previewNote 之后（契约钉的落点）");
	ok(prose.indexOf(VIDEO_SELFREVIEW_NOTE) < prose.indexOf(skillNoteFor(SKILL_ABS)), "纪律排在技能提示之前（与 edit 纪律同一位置）");
	ok(prose.indexOf(VIDEO_SELFREVIEW_NOTE) < prose.indexOf(DELIVERY), "纪律排在 delivery 之前");
	ok(prose.lastIndexOf("zh-passthrough") > prose.indexOf(VIDEO_SELFREVIEW_NOTE), "zh note 仍是散文段最后一句（0.5.0 段序不变）");
	eq(countOf(prose, EDIT_RETRY_NOTE), 0, "复杂 video 回执里也没有编辑纪律");

	// 结构对照：同一夹具换成 image，唯一差异就是 previewNote 之后多出的那一句视频纪律。
	const imageText = drawSummary({ ...complex, kind: "image" }, SKILL_STORE, ZH_ON);
	const imageLines = linesOf(imageText);
	const videoLines = linesOf(videoText);
	eq(videoLines.length, imageLines.length, "video 与 image 行数相同（纪律只加字，不加行）");
	eq(lineAt(videoLines, 0, "video 复杂 Saved 行"), lineAt(imageLines, 0, "image 复杂 Saved 行").replace("(image)", "(video)"), "第 1 行只差 kind 标记（Saved: 列表不受纪律影响）");
	eq(lineAt(videoLines, 1, "video 复杂 Seeds 行"), lineAt(imageLines, 1, "image 复杂 Seeds 行"), "第 2 行 Seeds 一字不差");
	eq(lineAt(videoLines, 2, "video 复杂散文行"), lineAt(imageLines, 2, "image 复杂散文行").replace(`${previewTxt} `, `${previewTxt} ${VIDEO_SELFREVIEW_NOTE} `), "第 3 行只在 previewNote 之后插入纪律，前后文字一字不差");
}

/* comfy_video 真正走的渲染路径：receiptText 把 inline / attach 两段各加一行。 */
{
	const v = fixture();
	const text = receiptText(v, ZH_OFF, "2 clip(s) attached below.", "Some videos were not inlined into the conversation.");
	const lines = linesOf(text);
	eq(lines.length, 5, "comfy_video 的完整回执是 5 行（Saved / Seeds / 散文 / 附加段两行）");
	eq(lineAt(lines, 0, "receiptText Saved 行").startsWith('ComfyUI workflow "fixture-video" (video) finished. Saved: '), true, "第 1 行仍是 Saved: 回执");
	includes(lineAt(lines, 2, "receiptText 散文行"), VIDEO_SELFREVIEW_NOTE, "纪律在 receiptText 的第 3 行（没被后续行挤掉）");
	eq(lineAt(lines, 3, "receiptText 附加行 1"), "2 clip(s) attached below.", "附加段自己一行、排在散文之后");
	eq(videoNoteOnce(text), 1, "receiptText 里纪律只出现一次");
	eq(receiptText(v, ZH_OFF), drawSummary(v, NO_SKILL_STORE, ZH_OFF), "无附加段时 receiptText == drawSummary（同一真实现，没有第二份措辞）");
}

/* ═══════════════════════════ 4. 非 video 不串台：逐字节等于 0.6.0 assembly ═══════════════════════════ */

for (const kind of ["image", "edit", "outpaint", "tts"]) {
	const v = fixture({ kind, workflow: `wf-${kind}` });
	const text = drawSummary(v, NO_SKILL_STORE, ZH_OFF);
	const expectedTail = kind === "edit" ? [EDIT_RETRY_NOTE, DELIVERY] : [DELIVERY];
	eq(text, legacy060(kind, `wf-${kind}`, v.files, v.fileSeeds, expectedTail), `${kind} 的简单回执逐字节等于改动前（video 纪律没有漏进来）`);
	eq(videoNoteOnce(text), 0, `${kind} 回执里没有视频纪律`);
	eq(linesOf(text).length, 3, `${kind} 行数不变（3 行）`);
}

{
	const files = ["C:/out/1.png", "C:/out/1.latent", "C:/out/2.png"];
	const pickTxt = "选型：按 tag「UI」兜底选中 krea2-t2i。";
	const aspectTxt = "aspectRatio folded: 16:9 dropped in favour of the call's explicit size 1152x864.";
	const previewTxt = "已丢弃 1 个预览产物。";
	const complex = {
		workflow: "skilled-video",
		files,
		fileSeeds: [11, 11, 12],
		attempts: 3,
		draws: 4,
		failures: [{ attempt: 2, message: "boom" }],
		aspectRatioNote: aspectTxt,
		pickNote: pickTxt,
		previewNote: previewTxt,
	};
	const head060 = [pickTxt, aspectTxt, "3/4 attempt(s) succeeded.", "attempt 2: boom.", previewTxt];
	const tail060 = [skillNoteFor(SKILL_ABS), DELIVERY, zhNoteFor("skilled-video")];
	for (const kind of ["image", "outpaint", "tts"]) {
		const text = drawSummary({ ...complex, kind }, SKILL_STORE, ZH_ON);
		eq(text, legacy060(kind, "skilled-video", files, [11, 11, 12], [...head060, ...tail060]), `${kind} 的复杂回执同样逐字节等于改动前`);
		eq(videoNoteOnce(text), 0, `复杂形态的 ${kind} 回执也没有视频纪律`);
	}
	const editText = drawSummary({ ...complex, kind: "edit" }, SKILL_STORE, ZH_ON);
	eq(editText, legacy060("edit", "skilled-video", files, [11, 11, 12], [...head060, EDIT_RETRY_NOTE, ...tail060]), "edit 的复杂回执 = 0.6.0 assembly + 编辑纪律（唯一差异，没被视频纪律污染）");
	eq(videoNoteOnce(editText), 0, "edit 回执里没有视频纪律（两条纪律各归各 kind）");
}

/* ═══════════════════════════ 5. 真 client 的 parseSavedPaths 往返（契约验收 ④） ═══════════════════════════ */

{
	const region = sliceThrough(CLI_SRC, "const GALLERY_WINDOW_BEFORE_MS", "\n\t\tconst blockText = ", "画廊解析区");
	const scope = new Function("React", `${region}\n\t\treturn { parseSavedPaths };`)({ createElement: () => null });
	ok(typeof scope.parseSavedPaths === "function", "切出的 parseSavedPaths 是真实现（可调用）");

	const files = ["C:/out/a.mp4", "C:/out/b.mp4"];
	const withNote = drawSummary(fixture({ files }), NO_SKILL_STORE, ZH_OFF);
	eqJson(scope.parseSavedPaths(withNote), files, "带视频纪律的 video 回执 → 客户端解析出的路径表与 files 完全一致（不多不少）");
	eq(scope.parseSavedPaths(withNote).length, files.length, "Seeds 单元与视频纪律都不进路径表（列数仍等于产物数）");

	const skilled = drawSummary(fixture({ workflow: "skilled-video", files }), SKILL_STORE, ZH_OFF);
	eqJson(scope.parseSavedPaths(skilled), files, "散文行里有技能绝对路径时，视频纪律与技能段都不造伪产物（列表仍两条）");

	const empty = drawSummary(fixture({ workflow: "preview-only", files: [], fileSeeds: [] }), NO_SKILL_STORE, ZH_OFF);
	eqJson(scope.parseSavedPaths(empty), [], "零交付 + 视频纪律 → 解析成空表，不报错也不伪造");

	eqJson(scope.parseSavedPaths(VIDEO_SELFREVIEW_NOTE), [], "视频纪律单独一段文本里没有 Saved: 锚点 → 不是路径表");

	const fused = `ComfyUI workflow "fixture-video" (video) finished. Saved: ${files[0]} ${VIDEO_SELFREVIEW_NOTE}\nSeeds: 1000`;
	eqJson(scope.parseSavedPaths(fused), [files[0]], "反证：若纪律被拼到 Saved: 同一行，客户端会截断列表（这正是落点纪律要防的故障形态）");

	const two = `${drawSummary(fixture({ workflow: "first", files: ["C:/out/old.mp4"] }), NO_SKILL_STORE, ZH_OFF)}\n${withNote}`;
	eqJson(scope.parseSavedPaths(two), files, "一次文本里两条 video 回执 → 取最后一条（回合尾画廊语义不变）");
}

/* ═══════════════════════════ 6. 单一真源 + 真源位置（契约验收 ⑤⑥） ═══════════════════════════ */

eq(countOf(IDX_SRC, 'export const VIDEO_SELFREVIEW_NOTE = "'), 1, "VIDEO_SELFREVIEW_NOTE 的定义只有一处");
eq(countOf(IDX_SRC, VIDEO_SELFREVIEW_NOTE), 1, "整段措辞在 index.js 里只出现一次（连注释里也不许出现副本）");
eq(countOf(IDX_SRC, "export function editRetryNote"), 1, "kind 门只有 editRetryNote 一处定义");
eq(countOf(IDX_SRC, "editRetryNote(value.kind)"), 1, "drawSummary 里只调用一次 kind 门（多抽也只出现一次）");
eq(countOf(IDX_SRC, 'kind === "video" ? VIDEO_SELFREVIEW_NOTE'), 1, "video 判定只写一次（别的模块不得再判 video 拼文案）");
eq(countOf(IDX_SRC, 'kind === "edit" ? EDIT_RETRY_NOTE'), 1, "同一 kind 门里的 edit 分支仍只有一处（两条纪律共用一个槽位）");
	includes(IDX_SRC, "previewNote, editNote, outpaintFactNote(value), upscaleFactNote(value), resizeFactNote(value), note, delivery,", "extras 段序钉死：previewNote → editNote → C1 的 outpaintFactNote → 0.9.9 的 upscaleFactNote → 0.9.10 的 resizeFactNote → note → delivery（视频纪律没有新开槽位）");
eq(countOf(IDX_SRC, "const editNote = editRetryNote(value.kind);"), 1, "editNote 只在 drawSummary 里算一次（kind 分派就是这唯一一处）");
eq(countOf(IDX_SRC, "const extras = [pickNote, aspectNote, drawn, failed, previewNote, editNote,"), 1, "extras 的 0.5.0 前缀段序未动");

/* 真源 ①：comfy_video 的 description（调用前模型就会读到）。 */
{
	const desc = sliceBetween(IDX_SRC, 'name: "comfy_video",', "parameters: {", "comfy_video 工具块");
	includes(desc, "Video receipts are for delivery, never for review", "description 明说视频回执只用于交付、不用于复审");
	for (const needle of ["do NOT pull frames", "take screenshots", "transcode", "do NOT conclude anything about its picture quality", "do NOT re-run or re-draw", "renders in minutes rather than seconds", "the user's call", "brief assessment and suggestions", "let the user decide the next step"]) {
		includes(desc, needle, `description 含 ${JSON.stringify(needle)}`);
	}
	eq(countOf(desc, "Video receipts are for delivery, never for review"), 1, "description 里的视频条款只有一句（不复制）");
	includes(desc, "so there is no draw count. Reference images are inputs", "0.8.1 的参考图纪律句仍在原位（append-only）");
}

/* 真源 ③（0.9.5 #13）：长作业与超时语义 —— 追加在【同一处】描述里（append-only，不新开第二份英文说法），
   系统段那份是同等【中文】条款（视频不自评那条在中英两处各一份，是本文件既有口径的延续）。
   钉法沿用本套件的段首标记：真要把这段重写，连同标记一起改，再同步这里的 needle。 */
{
	const desc = sliceBetween(IDX_SRC, 'name: "comfy_video",', "parameters: {", "comfy_video 工具块");
	const section = sliceBetween(IDX_SRC, 'name: "comfyui:parameters"', "parameters prompt section not registered", "comfyui:parameters 系统段");
	eq(countOf(IDX_SRC, "Long-job reality"), 1, "0.9.5 #13：长作业语义只有一份英文真源（工具描述里），系统段那份用中文，两边不互相复读");
	includes(desc, "Long-job reality (0.9.5 #13)", "description 里那段有段首标记（跟 M2 / M3 / 0.9.2 t2 同一套标记法）");
	for (const needle of ["MINUTE-scale job", "pays that clock TWICE", "a timeout is NOT", "very likely still running on ComfyUI", "never re-submit the same prompt", "never write your own polling loop", "never download the clip with `/view`", "never hand-write the plugin's own metadata sidecar", "report the refusal instead of fabricating the file"]) {
		includes(desc, needle, `description 含长作业条款的 ${JSON.stringify(needle)}`);
	}
	eq(countOf(IDX_SRC, "生视频是分钟级作业"), 1, "0.9.5 #13：中文那份长作业条款只出现在系统段一处（不在回执里复读，也不在描述里复读）");
	includes(section, "生视频是分钟级作业", "常驻纪律串（系统段）内含同等中文条款");
	for (const needle of ["一次调用超时绝不等于渲染失败", "绝不重提交同一条 prompt", "用 /view 下载成片", "手写插件的 <stem>.json sidecar 去硬凑二采", "请在回执里说清缺什么", "让用户决定，不要自己造"]) {
		includes(section, needle, `系统段含中文长作业条款的 ${JSON.stringify(needle)}`);
	}
	/* C-3：duration 的「上界可以取，但收尾要说成片实际长度」—— 把 B3 那类判断从自由心证变成有口径。 */
	eq(countOf(IDX_SRC, "the clip's actual delivered length"), 1, "0.9.5 #13 C-3：成片实际长度的收尾口径只有一处（在 duration 参数描述里，不复制）");
	ok(countOf(IDX_SRC, "sidecar") >= 1 && desc.includes("<stem>.json"), "描述点名插件自己的 sidecar（模型那次手写 foggy_v2.json 的形状，从「没说过」变成「明确禁止 + 给了正确出口」）");
	/* ── C-1 / C-2 收尾（0.9.5 t13）：#9 观察尾窗 + #10 超时回执落地之后，模型可见面要交得出
	   「超时之后还剩什么把手」。两份新子句各自只有一处真源；那枚目录口径必须与 lib/runtime.js 里
	   回执真念的那一处同源（各写一套 = 0.9.0 那类「描述与实际放行错过」的老病）。 */
	const RT_SRC = readFileSync(join(ROOT, "lib", "runtime.js"), "utf8");
	includes(desc, "the timeout receipt hands you", "description 的 C-1 补上「超时回执交把手」这半句（#9/#10 之后描述才说得出剩下什么）");
	for (const needle of ["observation tail", "that submission's `promptId`", "server-side save folder", "`temp|output/dsh-comfyui/video/`"]) {
		includes(desc, needle, `description 含超时把手条款的 ${JSON.stringify(needle)}`);
	}
	eq(countOf(IDX_SRC, "the timeout receipt hands you"), 1, "0.9.5 #13 收尾：英文超时把手子句全仓只有一份（在 comfy_video 描述里，回执与系统段都不复读英文）");
	eq(countOf(IDX_SRC, "observation tail"), 1, "0.9.5 #13 收尾：观察尾窗的英文说法只在描述里出现一次（不新开第二处英文真源）");
	eq(countOf(IDX_SRC, "超时回执会把这一发的 promptId 与服务端保存目录"), 1, "0.9.5 #13 收尾：中文超时把手子句只在常驻纪律串里出现一次（回执里不复读）");
	includes(section, "超时回执会把这一发的 promptId 与服务端保存目录", "常驻纪律串（系统段）内含同等中文把手条款");
	includes(section, "观察尾窗", "系统段那份也说得清「主窗口之后还接一段观察尾窗」");
	/* 跨源一致：描述承诺的目录，就是回执真念的那一处算出来的，不是文案里编的路径。 */
	includes(RT_SRC, 'const SAVE_PREFIX_ROOT = "dsh-comfyui";', "服务端目录的前缀在 runtime 只有一份定义（描述不许自己编一套）");
	includes(RT_SRC, "serverDir: `temp|output/${SAVE_PREFIX_ROOT}/${kind}/`,", "回执念的目录由这一处算出 ⇒ 描述与它同源");
	includes(desc, "temp|output/dsh-comfyui/video/", "描述里那枚目录字面量 = SAVE_PREFIX_ROOT + video，跟 runtime 的口径一字不差");
	ok(!desc.includes("已替你停") && !desc.includes("stopped the job") && !desc.includes("cancelled the job"), "#11 L1 的诚实边界：描述不许写「已经替你把它停了」（/interrupt 带 prompt_id 也给不出「停下的只是这一发」）");
}

/* 真源 ②：comfyui:parameters 系统段内追加的同等英文条款 —— 段内追加，不新开第二段。 */
{
	const section = sliceBetween(IDX_SRC, 'name: "comfyui:parameters"', "parameters prompt section not registered", "comfyui:parameters 系统段");
	includes(section, "ComfyUI parameter discipline:", "系统段本体在（同一个 text 字符串里）");
	includes(section, "Video is the same rule carried further", "系统段内含视频条款的前半句");
	for (const needle of ["do NOT pull frames", "take screenshots", "transcode", "do NOT conclude anything about its picture quality", "do NOT re-run or re-draw", "renders in minutes rather than seconds", "the verdict belongs to the user", "brief assessment and suggestions", "wait for the user to decide"]) {
		includes(section, needle, `系统段含 ${JSON.stringify(needle)}`);
	}
	eq(countOf(section, "Video is the same rule carried further"), 1, "系统段里的视频条款只有一句");
	eq(countOf(IDX_SRC, "scope.systemPrompt.section({"), 5, "系统段仍是 5 段（视频条款追加进 parameters 段，没有新开第二段）");
	eq(countOf(IDX_SRC, "comfyui:video"), 0, "不存在 comfyui:video 这个新段名");
	eq(countOf(IDX_SRC, "pull frames"), 2, "英文视频禁令只有两处真源（工具 description + 系统段），全仓没有第三份");
	eq(countOf(IDX_SRC, "picture quality"), 2, "「不评价画面质量」只在两处真源出现（回执里是中文表述，不重复）");
	eq(countOf(IDX_SRC, "不要抽帧"), 1, "中文禁令只在回执常量里出现一次（系统段不复读中文）");
	eq(countOf(IDX_SRC, "画面质量"), 1, "中文「画面质量」只在回执常量里出现一次");
}

console.log(`verify-video-no-selfreview-note: ${assertions} 断言，${fails.length} 失败`);
if (fails.length > 0) {
	for (const f of fails) console.error(`FAIL: ${f}`);
	process.exit(1);
}
