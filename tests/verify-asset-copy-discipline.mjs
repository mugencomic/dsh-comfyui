#!/usr/bin/env node
/*
verify-asset-copy-discipline.mjs — 0.6.1 T10：禁止模型把 comfy 产物搬运进工作区。

用户事故（2026-11-24）：模型在 comfy_edit 返回之后用一条命令把产物复制回会话工作区，默认工作区
堆了一地图片。产物本来已落在插件自己的 tmp/<sessionId>/<kind>/ 下，并已被交付进对话（实时产物带 +
回合尾画廊 + 「ComfyUI 资产」侧边栏），复制纯属多余且污染环境。本任务只收「模型侧纪律」，
不动任何落盘路径与文件操作行为。本套件钉这套纪律的全部契约面：

  1. comfyui:assets 系统段（每次对话都在场）明确禁止复制/移动/改名/导出/另存产物，并给出两条正当
     出路：read_image 直读工具结果里的绝对路径；用户要留文件就从「ComfyUI 资产」侧边栏另存。
     文本必须是静态字符串（不插值），注册处仍是 name + order + text 三条目。
  2. comfy_edit 回执：T10 的中文短句折叠在 T9 的 EDIT_RETRY_NOTE 同一条消息尾部（0.6.1 的
     「不要同轮重试」整句必须逐字保留为前缀），并受 GALLERY CONTRACT 约束：不含 "Saved:"、
     不含任何路径分隔符（含盘符形态）、不含换行。
  3. image / outpaint / tts 三种 kind 的回执与改动前逐字节一致（散文区段数与段序不变）；
     0.8.5 (t1) 起 video 在同一个散文槽位（previewNote 之后、note/delivery 之前）多一句
     VIDEO_SELFREVIEW_NOTE（不抽帧自评、不自行重跑），除这一句外与既有 assembly 逐字节一致；
     edit 回执也只多这一条消息、不新增行、不新增 extras 槽位。
  4. 落盘与文件操作零改动：TMP_ROOT / outDir / isManaged 判定不变，index.js 与 lib/runtime.js
     里不存在任何复制原语，用户侧唯一正当出口（侧边栏另存 = lib/routes/assets.js 的 renameSync）
     仍恰 1 处。

0.7.0 (t3) 在同一套件里补齐「输入侧」的同一件事（用户 m00001 需求④：模型提交参考图前先把图片
复制进工作区，连拖进对话的托盘图也要先复制）。三处措辞都在契约内；注册形状由
tests/verify-prompt-sections.mjs 钉，本套件钉文案与回执形态：
  1b. comfy_generate / comfy_edit / comfy_outpaint / comfy_video 四个 description 各追加同一句
      英文参考图纪律（逐字相同，钉出现次数 = 4），四个工具的原有首句与末句仍在原位（append-only）。
  1.  同一句的系统段英文版本进 comfyui:assets 段，排在产物禁令之后（仍静态、仍纯英文）。
  2.  comfy_edit 回执在同一条 EDIT_RETRY_NOTE 尾上再挂一条中文短句（T9 → T10 → T11，不分新段），
      同样受 GALLERY CONTRACT 约束。

离线：零网络、零子进程、零写盘；断言全部打在 index.js / client/index.js / lib 的真源码与真实现上。
*/

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TMP_ROOT, assetRoots, isManaged } from "../lib/assets.js";
import { drawSummary, receiptText, editRetryNote, EDIT_RETRY_NOTE, VIDEO_SELFREVIEW_NOTE } from "../index.js";

const ROOT = join(import.meta.dirname, "..");
const IDX_SRC = readFileSync(join(ROOT, "index.js"), "utf8");
const CLI_SRC = readFileSync(join(ROOT, "client", "index.js"), "utf8");
const RT_SRC = readFileSync(join(ROOT, "lib", "runtime.js"), "utf8");
const ROUTES_ASSETS_SRC = readFileSync(join(ROOT, "lib", "routes", "assets.js"), "utf8");

let fails = 0;
let checks = 0;
const ok = (cond, what) => {
	checks++;
	if (!cond) {
		fails++;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => {
	checks++;
	if (actual !== expected) {
		fails++;
		console.error(`FAIL: ${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
	}
};
const eqJson = (actual, expected, what) => {
	checks++;
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) {
		fails++;
		console.error(`FAIL: ${what} —— 期望 ${b}，实得 ${a}`);
	}
};
const includes = (haystack, needle, what) => ok(haystack.includes(needle), `${what}（缺片段 ${JSON.stringify(needle)}）`);
const countOf = (haystack, needle) => haystack.split(needle).length - 1;
const lineAt = (lines, index, what) => {
	if (typeof lines[index] !== "string") throw new Error(`${what}: 回执没有第 ${index} 行（共 ${lines.length} 行）`);
	return lines[index];
};
// 起止都含在内的切片（用来圈注册块、圈函数体）。
const sliceBetween = (src, startNeedle, endNeedle, what) => {
	const i = src.indexOf(startNeedle);
	if (i < 0) throw new Error(`${what}: 源码里找不到起始片段 ${JSON.stringify(startNeedle)}`);
	const j = src.indexOf(endNeedle, i + startNeedle.length);
	if (j < 0) throw new Error(`${what}: 源码里找不到结束片段 ${JSON.stringify(endNeedle)}`);
	return src.slice(i, j + endNeedle.length);
};
// 含起点、不含终点：切一段可以直接 new Function 求值的源码区（终点是下一段的开头，绝不能带进来）。
const sliceThrough = (src, startNeedle, endNeedle, what) => {
	const i = src.indexOf(startNeedle);
	if (i < 0) throw new Error(`${what}: 源码里找不到起始片段 ${JSON.stringify(startNeedle)}`);
	const j = src.indexOf(endNeedle, i + startNeedle.length);
	if (j < 0) throw new Error(`${what}: 源码里找不到结束片段 ${JSON.stringify(endNeedle)}`);
	return src.slice(i, j);
};
const sliceInner = (src, startNeedle, endNeedle, what) => {
	const i = src.indexOf(startNeedle);
	if (i < 0) throw new Error(`${what}: 源码里找不到起始片段 ${JSON.stringify(startNeedle)}`);
	const j = src.indexOf(endNeedle, i + startNeedle.length);
	if (j < 0) throw new Error(`${what}: 源码里找不到结束片段 ${JSON.stringify(endNeedle)}`);
	return src.slice(i + startNeedle.length, j);
};

/* ═══════════════════════════ 1. comfyui:assets 系统段 ═══════════════════════════ */

const ASSETS_BLOCK = sliceBetween(IDX_SRC, `name: "comfyui:assets",`, "\n\t\t});", "comfyui:assets 注册块");
// text 是一个含逗号 / 破折号 / CJK 的长双引号字符串：必须按「转义感知」的引号配对整段取，
// 不能切到第一个逗号（禁令整段都是逗号，切一半会截出假文本，还会让 JSON.parse 抛错）。
const ASSETS_LITERAL = (ASSETS_BLOCK.match(/\n\t\t\ttext:\s*"((?:[^"\\]|\\.)*)"/) ?? [])[1];
if (typeof ASSETS_LITERAL !== "string") throw new Error("comfyui:assets 的 text 字符串没切出来（注册处形状变了）");
const ASSETS_TEXT = JSON.parse(`"${ASSETS_LITERAL}"`);
eq(countOf(ASSETS_BLOCK, "text: "), 1, "comfyui:assets 段只有一条 text（措辞不拆两段，后来人只看一处）");
eq(countOf(IDX_SRC, `name: "comfyui:assets",`), 1, "comfyui:assets 段只注册一处（纪律只有一份出处）");
eq(countOf(ASSETS_BLOCK, "${"), 0, "comfyui:assets 文本是静态字符串：不含任何模板插值");
eq(countOf(ASSETS_BLOCK, "=>"), 0, "comfyui:assets 段没有条件逻辑：禁令在任何会话里都在场");
eq(
	ASSETS_BLOCK.includes(`order: scope.systemPrompt.getSectionOrder("DELIVERABLE_FILE_REFERENCES"),`),
	true,
	"注册仍挂在 DELIVERABLE_FILE_REFERENCES 的 order 上（与交付/画廊纪律同段族，位置没挪）",
);

includes(ASSETS_TEXT, "Do NOT copy, move, rename, export or re-save those artifacts", "系统段含明确禁令：不许复制/移动/改名/导出/另存产物");
includes(ASSETS_TEXT, "into the session workspace or any other directory", "禁令覆盖面：会话工作区之外也不许搬");
for (const command of ["cp", "Copy-Item", "mv", "Move-Item", "xcopy", "robocopy"]) {
	includes(ASSETS_TEXT, command, `禁令点名搬运命令 ${command}（模型用的就是这类命令动作）`);
}
includes(ASSETS_TEXT, "no write-then-attach round trip", "禁令也挡住「先写文件再 attach/present」这条绕行路");
includes(ASSETS_TEXT, "clutters the user's working directory", "禁令给出理由：复制只是污染用户的工作目录");
eq(countOf(ASSETS_TEXT, "Do NOT copy"), 1, "禁令在系统段里只有一份措辞");

/* 0.7.0 需求④（t3）：同一个禁令在「输入侧」的那一半。用户 m00001 的原话是模型提交参考图前
   仍先把图片复制进工作区，甚至把托盘拖进对话的图片也要先复制 —— 因为五段系统提示此前根本没
   注册（见 verify-skill-link 第 4 节）。这里钉住输入侧禁令的四个要素：路径原样传、点名三种来源、
   禁止四种动作、给出「插件自己上传」这个理由。 */
includes(ASSETS_TEXT, "The same rule runs on the input side", "系统段补齐输入侧：参考图与产物走同一条纪律");
includes(ASSETS_TEXT, "a tray file, a chat attachment, or a path written in their message", "点名参考图的三种来源：托盘文件 / 对话附件 / 消息里的路径（需求④的两种情形都在内）");
includes(ASSETS_TEXT, "goes to the comfy_* tool exactly as given, as its absolute path", "要求的动作：按用户给的原样（绝对路径）交给 comfy_* 工具");
includes(ASSETS_TEXT, "never copy, move, rename or re-encode it into the session workspace or any temp directory", "禁止的四种动作：复制 / 移动 / 改名 / 重新编码进工作区或临时目录");
includes(ASSETS_TEXT, "the tool uploads that file itself", "给出理由：工具自己上传，复制这一步纯属多余");
ok(
	ASSETS_TEXT.indexOf("Do NOT copy, move, rename, export or re-save") < ASSETS_TEXT.indexOf("The same rule runs on the input side"),
	"输入侧禁令排在产物禁令之后：先交付纪律、再输入纪律，段序与 0.6.x 兼容",
);
eq(countOf(ASSETS_TEXT, "The same rule runs on the input side"), 1, "输入侧禁令在系统段里只有一份措辞");

includes(ASSETS_TEXT, "just read_image the absolute path the comfy_* tool result already gives you", "系统段含 read_image 直读绝对路径的指引");
includes(ASSETS_TEXT, "tell them to save it from the ComfyUI 资产 sidebar", "系统段含「请用户从侧边栏另存」子句（用户要留文件时的正当出口）");
includes(ASSETS_TEXT, "ask for that exact destination first", "确实要落到别处时：先问准目的地，不是先搬了再说");
ok(ASSETS_TEXT.indexOf("Do NOT copy") < ASSETS_TEXT.indexOf("read_image"), "先禁令、后给出路（只记住前半句的模型至少还知道怎么正当看图）");
ok(
	ASSETS_TEXT.indexOf("read_image") < ASSETS_TEXT.lastIndexOf("tell them to save it from the ComfyUI 资产 sidebar"),
	"侧边栏另存排在 read_image 之后：那是用户主导的动作，模型只需指路，不该自己搬",
);

/* 既有 0.5.x 交付纪律必须逐字留着 —— 本任务是追加，不是替换（替换会重新打开 present 那条老洞）。
   下面是这段文本改动前就有的前半句（实测切片），钉住它等于钉住「只追加」这件事。 */
includes(
	ASSETS_TEXT,
	"Files generated by the dsh-comfyui tools are auto-delivered into the conversation (live artifact strip + turn-tail gallery) and listed in the ComfyUI 资产 sidebar; never call present with their paths, and never paste or re-send the artifacts yourself — after a generation just give a brief assessment and suggestions.",
	"既有交付纪律整句原封不动（本任务只在它之后追加禁令）",
);
eq(ASSETS_TEXT.startsWith("Files generated by the dsh-comfyui tools are auto-delivered"), true, "禁令接在既有句子之后，不是替换开头");

/* 契约要求英文、静态；中文短句只待在 edit 回执里（两处措辞迟早漂移）。
   该段唯一的中文是界面专有名词「资产」（出现两次：描述侧边栏、指路另存）。 */
eqJson(ASSETS_TEXT.match(/[\u4e00-\u9fff]+/g) ?? [], ["资产", "资产"], "系统段除界面专有名词「资产」外纯英文");
for (const zhFragment of ["不要把产物复制", "侧边栏另存", "要看像素", "命令行搬运"]) {
	eq(countOf(ASSETS_TEXT, zhFragment), 0, `中文短句的片段「${zhFragment}」不在英文系统段里重复（措辞单点在回执里）`);
}

/* ═══════════════ 1b. 四个生成类工具 description 里的同一句参考图纪律（0.7.0 t3 需求④）═══════════════ */

/* 系统段每一轮都在场，但工具描述是模型真正下手前读到的最后一段文字 —— 契约要求两处都在。
   四个工具追加的是同一句（逐字相同）：出现次数钉死成 4，任何一处单独改动都会让这条断言红。 */
const REF_EN_SENTENCE =
	"Reference images are inputs, not workspace chores: pass the absolute path exactly as the user gave it (a tray file or a chat attachment counts) straight into this tool — the plugin uploads that file itself; never copy, move, rename or re-encode it into the session workspace or a temp directory first.";
eq(countOf(IDX_SRC, REF_EN_SENTENCE), 4, "comfy_generate / comfy_edit / comfy_outpaint / comfy_video 的 description 各含同一句参考图纪律（逐字相同，不会四处漂移）");
for (const tool of ["comfy_generate", "comfy_edit", "comfy_outpaint", "comfy_video"]) {
	const at = IDX_SRC.indexOf(`name: "${tool}",`);
	ok(at >= 0, `工具块锚点在位: ${tool}`);
	ok(IDX_SRC.slice(at, at + 3000).includes(REF_EN_SENTENCE), `${tool}：这句话就在它自己的 description 里（调用该工具前必然读到）`);
}
/* 只追加，不重写：四个工具的原有首句与原有末句仍逐字在原位，新句接在末句之后。 */
for (const opening of [
	"Generate an image through a ComfyUI text-to-image workflow",
	"Edit a local image through a ComfyUI image-edit workflow",
	"Outpaint (extend) a local image through a ComfyUI workflow",
	"Generate a short video clip through a ComfyUI text/image-to-video workflow",
]) {
	ok(IDX_SRC.includes(opening), `工具 description 的原有首句仍在原位：${opening.slice(0, 42)}…`);
}
for (const junction of [
	"attached when the current model accepts images. Reference images are inputs",
	"Saved output is attached when possible. Reference images are inputs",
	"the image is uploaded first ({{image_name}}). Reference images are inputs",
	"so there is no draw count. Reference images are inputs",
]) {
	eq(countOf(IDX_SRC, junction), 1, `新句直接接在原有末句之后（append-only，占位符与既有语义一字未动）：${junction.slice(0, 46)}…`);
}
includes(REF_EN_SENTENCE, "a tray file or a chat attachment counts", "英文句也点名来源：托盘文件与对话附件（与系统段三种来源一致）");
eq(countOf(REF_EN_SENTENCE, "Saved:"), 0, "工具描述里不出现 \"Saved:\" 锚点字样（虽然描述不进回执，也守住同一条纪律）");

/* ═══════════════════════════ 2. edit 回执里的 T10 短句 ═══════════════════════════ */

const DEFINED = sliceInner(IDX_SRC, 'export const EDIT_RETRY_NOTE = "', '";\n', "EDIT_RETRY_NOTE 定义");
eq(EDIT_RETRY_NOTE, DEFINED, "index.js 导出的 EDIT_RETRY_NOTE 与源码字面量一致（测试读的就是实现本身）");

// 0.6.1 t22 的「不要同轮重试」整句必须原封不动留在开头 —— 本任务只追加。
const T9_ORIGINAL = "编辑结果可能不符预期（画面几乎没有变化也算这类工作流的正常结果，不是报错信号）：要不要重做由用户判断。不要在同一轮里再次调用 comfy_edit 重试；只需在回复中说明结果，并向用户建议优化提示词，或改用别的工作流与模型再试。";
ok(EDIT_RETRY_NOTE.startsWith(T9_ORIGINAL), "T9 的「不要同轮重试」声明逐字保留为前缀（本任务只追加短句）");
const T10_TAIL = EDIT_RETRY_NOTE.slice(T9_ORIGINAL.length);
ok(T10_TAIL.startsWith("也不要把产物复制"), "追加的短句接在 T9 之后（同一条消息，不分新段）");
includes(T10_TAIL, "会话目录之类的其它位置", "短句点名目的地：会话目录之类的其它位置");
includes(T10_TAIL, "命令行搬运同样禁止", "短句点名手段：命令行搬运（cp / Copy-Item 这类）同样禁止");
includes(T10_TAIL, "要看像素就直接 read_image", "短句给出 read_image 直读绝对路径的出路");
includes(T10_TAIL, "「ComfyUI 资产」侧边栏另存", "短句给出「用户从侧边栏另存」的正当出口");
includes(T10_TAIL, "用户要留文件就请他", "短句说明用户要留文件时的正确做法（请他自己另存）");
eq(countOf(EDIT_RETRY_NOTE, "也不要把产物复制"), 1, "T10 短句在源码里只有一份措辞");

/* 0.7.0 (t3) 需求④输入侧：模型提交参考图前先把用户给的图（含托盘拖进对话的那张）复制进会话
   工作区。短句同样并进这条常量而不是新开散文槽位（§6 的槽位闸门只准 previewNote 与 note 之间
   一个槽位），于是回执里的三条纪律是一条消息：T9 不重试 → T10 不搬产物 → T11 不搬参考图。 */
const REF_ZH_SENTENCE = "参考图同理：用户给的绝对路径原样传进工具就够了（插件自己上传），别先把参考图复制进会话目录再传。";
ok(T10_TAIL.endsWith(REF_ZH_SENTENCE), "参考图短句接在常量最尾（T9→T10→T11 同一条 editNote，不分新段）");
eq(countOf(EDIT_RETRY_NOTE, REF_ZH_SENTENCE), 1, "参考图短句在源码里只有一份措辞（不复制到系统段，两处措辞迟早漂移）");
includes(REF_ZH_SENTENCE, "用户给的绝对路径原样传进工具", "短句要求的动作：按用户给的原路径直接传");
includes(REF_ZH_SENTENCE, "插件自己上传", "短句给出理由：上传这一步是插件做的，模型不需要先落地");
includes(REF_ZH_SENTENCE, "别先把参考图复制进会话目录", "短句点名被禁止的动作：先复制进会话目录");

/* GALLERY CONTRACT（index.js 的文档注释 + client 的 parseSavedPaths）：散文区不得越出安全形态。 */
for (const [label, text] of [["EDIT_RETRY_NOTE 整条", EDIT_RETRY_NOTE], ["T10 短句", T10_TAIL], ["T11 参考图短句", REF_ZH_SENTENCE]]) {
	eq(countOf(text, "Saved:"), 0, `${label} 不含 "Saved:"（client 按这个锚点取路径表）`);
	eq(countOf(text, "/"), 0, `${label} 不含 /（路径分隔符会造出伪产物条目）`);
	eq(countOf(text, "\\"), 0, `${label} 不含反斜杠（同上）`);
	eq(countOf(text, "\n"), 0, `${label} 是单行（散文必须待在 Saved: 行之后，不能自己造行）`);
	ok(!/[A-Za-z]:[\\/]/.test(text), `${label} 不含盘符形态路径（C:\\… 会被 client 当路径）`);
}
ok(T10_TAIL.includes("read_image") && !/read_image\s*[\\/]/.test(T10_TAIL), "read_image 在短句里是工具名，后面不跟路径（真路径会喂给 parse 一个伪条目）");

// kind 门不因追加短句而改变：非 edit、非 video 永远空串。
eq(editRetryNote("edit"), EDIT_RETRY_NOTE, "kind=edit 返回整条消息（T9 + T10）");
eq(editRetryNote("video"), VIDEO_SELFREVIEW_NOTE, "0.8.5 (t1)：kind=video 在同一槽位出视频纪律（不是空串，也不是编辑纪律）");
for (const kind of ["image", "outpaint", "tts", "", "nope"]) {
	eq(editRetryNote(kind), "", `kind=${JSON.stringify(kind)} 仍得空串（非 edit/video 字节不变）`);
}
for (const dirty of ["Edit", "EDIT", "editing", null, 0, undefined, 42, {}]) {
	eq(editRetryNote(dirty), "", `脏 kind ${JSON.stringify(dirty) ?? String(dirty)} 不触发 editNote`);
}
eq(countOf(IDX_SRC, 'export const EDIT_RETRY_NOTE = "'), 1, "EDIT_RETRY_NOTE 的定义只有一处");
eq(countOf(IDX_SRC, 'kind === "edit" ? EDIT_RETRY_NOTE'), 1, "editRetryNote 的 kind 门只有一处（不存在第二份措辞）");
eq(countOf(IDX_SRC, "editRetryNote(value.kind)"), 1, "drawSummary 里只调用一次 editRetryNote（多抽也只出现一次）");
	/* 1.0.3 T6a（t2 需求⑥「允许大模型读取生成图片」开关）：read_image 的字面从两处变六处，逐处点名——
	   原有两处不变：回执短句 READ_IMAGES_OFF_NOTE（:2360）与系统段 OFF_SENTENCE（:2844，英文那句 read_image the absolute path…）。
	   新增四处都在同一族：:1332 Config zod 的 .description（【两次】提到 read_image：一次点工具名、一次点「不要 read_image」）、
	   :2113 EDIT_RETRY_NOTE 里那句「要看像素就直接 read_image 读…绝对路径」（t10 收口时就在，旧钉当时数的是两处 ⇒ 见下方说明）、
	   :2354 那段中文注释。按【现状】钉：这一条要防的从来不是「字面出现几次」，而是【散文区不得造出伪产物条目】与
	   【开关关掉时那句提醒只出现在四件图片工具的回执里】——那两条由上面 :236（read_image 后面不跟路径）与下面 §4/§5 的
	   行为钉守着，一字未松。措辞漂移的风险由 :239-249 那组 kind 门计数钉兜着（只有一处 editRetryNote 调用）。 */
	eq(countOf(IDX_SRC, "read_image"), 6, "read_image 在 index.js 里六处：回执短句 + 系统段 + Config zod 描述两处 + EDIT_RETRY_NOTE 一句 + :2354 注释（1.0.3 需求⑥ 的读回通道开关）；散文形态与 kind 门由上面/下面的行为钉守，不靠这条计数");

/* ═══════════════════════════ 3. 非 edit 四 kind 回执：逐字节不变 ═══════════════════════════ */

const NO_SKILL_STORE = { dir: join(ROOT, "store"), get: () => undefined };
const SKILL_REL = join("skills", "image", "skilled-api.md");
// skillPathOf 给的是 join(store.dir, meta.skill) 的绝对路径，快照必须用同一个形态。
const SKILL_ABS = join("C:\\skill-dir", SKILL_REL);
const SKILL_STORE = { dir: "C:\\skill-dir", get: (name) => (name === "skilled-api" ? { skill: SKILL_REL } : undefined) };
const ZH_OFF = { resolvePassthroughEntryFlag: () => false };
const ZH_ON = { resolvePassthroughEntryFlag: () => true };

const DELIVERY = sliceInner(IDX_SRC, 'const delivery = "', '";', "delivery 常量");
const SKILL_NOTE_TEMPLATE = (() => {
	const statement = sliceBetween(IDX_SRC, "const note = skill === null", "`;", "技能提示模板");
	const m = statement.match(/`([^`]*)`/);
	if (!m) throw new Error("技能提示模板里找不到模板字面量");
	return m[1];
})();
// passthroughZhNote 的返回值以空格开头，drawSummary 对它做 trimStart()，快照按同样形态拼。
const ZH_TEMPLATE = sliceInner(
	sliceBetween(IDX_SRC, "export function passthroughZhNote(", "\n}", "passthroughZhNote"),
	"return `",
	"`;",
	"zh-passthrough note 模板",
);
const skillNoteFor = (skillPath) => SKILL_NOTE_TEMPLATE.replace("${skill}", skillPath);
const zhNoteFor = (name) => ZH_TEMPLATE.replace("${workflowName}", name).trimStart();

/* 这三段都是 lib/runtime.js 写进 value 的现成字符串（drawSummary 只照抄，不拼措辞），
   所以用哨兵值就能把「段序 + 段数」钉死，且不依赖其它任务的措辞。 */
const PICK_MARK = "PICK-NOTE-SENTINEL";
const ASPECT_MARK = "ASPECT-FOLD-SENTINEL";
const PREVIEW_MARK = "PREVIEW-DROP-SENTINEL";
const TALLY = (attempts, draws) => `${attempts}/${draws} attempt(s) succeeded.`;
const FAILURES = (message) => message;

function fixture(overrides = {}) {
	return {
		workflow: "api",
		kind: "image",
		promptId: "p1",
		jobId: "j1",
		files: ["C:/out/a.png"],
		attachments: [],
		artifacts: [],
		imageCount: 1,
		inlineOnly: false,
		fileSeeds: [1234],
		...overrides,
	};
}

/* 逐字节快照：按 index.js 当前 assembly 顺序（段序 = pickNote, aspectNote, drawn, failed,
   previewNote, editNote, note, delivery, zh）拼出期望值，与真 drawSummary 的整串输出比。
   非 edit / video 快照里没有 editNote 槽位 ⇒ 「其余 kind 与改动前逐字节一致」是真断言，不是长度比较。 */
function snapshot(value, { skillNote = "", zh = false }) {
	const head = `ComfyUI workflow "${value.workflow}" (${value.kind}) finished. Saved: ${value.files.join(", ")}`;
	// Seeds 行的真实规则（seedsReceiptLine）：有产物就有这一行；fileSeeds 长度与产物不一致时
	// 先取其中的有限值再补 ?，全为空则每个产物一个 ?。快照照抄这条规则，才能把「本任务没动 Seeds
	// 行」做成真断言。
	const files = Array.isArray(value.files) ? value.files : [];
	const seeds = Array.isArray(value.fileSeeds) ? value.fileSeeds : [];
	let seedsLine = "";
	if (files.length > 0) {
		let cells;
		if (seeds.length === files.length) cells = seeds;
		else if (seeds.some((s) => Number.isFinite(s))) {
			cells = seeds.filter((s) => Number.isFinite(s));
			while (cells.length < files.length) cells.push(null);
		} else cells = files.map(() => null);
		seedsLine = `\nSeeds: ${cells.map((s) => (Number.isFinite(s) ? String(s) : "?")).join(", ")}`;
	}
	const tally = value.draws > 1 ? TALLY(value.attempts, value.draws) : "";
	const failed = Array.isArray(value.failures) && value.failures.length > 0 ? `${value.failures.map((f) => `attempt ${f.attempt}: ${f.message}`).join("; ")}.` : "";
	const prose = [
		typeof value.pickNote === "string" ? value.pickNote : "",
		typeof value.aspectRatioNote === "string" ? value.aspectRatioNote : "",
		tally,
		failed,
		typeof value.previewNote === "string" ? value.previewNote : "",
		value.kind === "edit" ? EDIT_RETRY_NOTE : value.kind === "video" ? VIDEO_SELFREVIEW_NOTE : "",
		skillNote,
		DELIVERY,
		zh ? zhNoteFor(value.workflow) : "",
	].filter((segment) => segment !== "");
	return prose.length === 0 ? `${head}${seedsLine}` : `${head}${seedsLine}\n${prose.join(" ")}`;
}

const RICH = {
	workflow: "skilled-api",
	files: ["C:/out/a.png", "C:/out/b.png"],
	fileSeeds: [2000, 2001],
	draws: 4,
	attempts: 3,
	failures: [{ attempt: 2, message: "node exploded second line" }],
	pickNote: PICK_MARK,
	aspectRatioNote: ASPECT_MARK,
	previewNote: PREVIEW_MARK,
};

for (const kind of ["image", "outpaint", "tts"]) {
	const simpleValue = fixture({ kind });
	eq(drawSummary(simpleValue, NO_SKILL_STORE, ZH_OFF), snapshot(simpleValue, {}), `${kind} 简单回执逐字节等于既有 assembly（本任务没动任何非 edit/video 段）`);

	const richValue = fixture({ kind, ...RICH });
	eq(
		drawSummary(richValue, SKILL_STORE, ZH_ON),
		snapshot(richValue, { skillNote: skillNoteFor(SKILL_ABS), zh: true }),
		`${kind} 各段齐备（选法/折叠/计数/失败/预览丢弃/技能/zh）时回执逐字节等于既有 assembly`,
	);

	const rich = drawSummary(richValue, SKILL_STORE, ZH_ON);
	eq(countOf(rich, T10_TAIL), 0, `${kind} 回执里没有 T10 短句（短句只对 edit 生效）`);
	eq(countOf(rich, "不要把产物复制"), 0, `${kind} 回执里没有禁止搬运的措辞`);
	eq(countOf(rich, "read_image"), 0, `${kind} 回执里没有 read_image 指引`);
	eq(countOf(rich, EDIT_RETRY_NOTE), 0, `${kind} 回执里没有 editNote 整条消息`);

	const noSeedValue = fixture({ kind, fileSeeds: [] });
	eq(drawSummary(noSeedValue, NO_SKILL_STORE, ZH_OFF), snapshot(noSeedValue, {}), `${kind} 无逐文件种子时 Seeds 行仍按 assembly 填 ?（该规则未被本任务改动）`);
	eq(
		receiptText(fixture({ kind }), ZH_OFF),
		drawSummary(fixture({ kind }), NO_SKILL_STORE, ZH_OFF),
		`${kind} 的 receiptText 与 drawSummary 同源（没有第二份措辞）`,
	);
}

/* 0.8.5 (t1)：video 在同一个散文槽位（previewNote 之后、note/delivery 之前）多一句视频纪律，
   其余与既有 assembly 逐字节一致 —— 快照的 video 分支就是这条事实，断言按原生 eq 比整串。 */
{
	const simpleValue = fixture({ kind: "video" });
	const simple = drawSummary(simpleValue, NO_SKILL_STORE, ZH_OFF);
	eq(simple, snapshot(simpleValue, {}), "video 简单回执 = 既有 assembly + 一句视频纪律（本任务只在同一槽位多这一句）");
	eq(countOf(simple, VIDEO_SELFREVIEW_NOTE), 1, "video 回执里视频纪律只出现一次");
	eq(simple.split("\n")[0], `ComfyUI workflow "api" (video) finished. Saved: C:/out/a.png`, "video 的 Saved: 行逐字节不变（纪律没挤进去）");

	const richValue = fixture({ kind: "video", ...RICH });
	const rich = drawSummary(richValue, SKILL_STORE, ZH_ON);
	eq(rich, snapshot(richValue, { skillNote: skillNoteFor(SKILL_ABS), zh: true }), "video 各段齐备（选法/折叠/计数/失败/预览丢弃/技能/zh）时回执 = 既有 assembly + 视频纪律");
	eq(countOf(rich, T10_TAIL), 0, "video 回执里没有 T10 短句（短句只对 edit 生效）");
	eq(countOf(rich, "不要把产物复制"), 0, "video 回执里没有禁止搬运的措辞");
	eq(countOf(rich, "read_image"), 0, "video 回执里没有 read_image 指引");
	eq(countOf(rich, EDIT_RETRY_NOTE), 0, "video 回执里没有 editNote 整条消息（kind 门不串台）");

	const noSeedValue = fixture({ kind: "video", fileSeeds: [] });
	eq(drawSummary(noSeedValue, NO_SKILL_STORE, ZH_OFF), snapshot(noSeedValue, {}), "video 无逐文件种子时 Seeds 行仍按 assembly 填 ?（该规则未被本任务改动）");
	eq(receiptText(fixture({ kind: "video" }), ZH_OFF), drawSummary(fixture({ kind: "video" }), NO_SKILL_STORE, ZH_OFF), "video 的 receiptText 与 drawSummary 同源（没有第二份措辞）");
}

/* ═══════════════════════════ 4. edit 回执：短句在散文区，行数与槽位不变 ═══════════════════════════ */

{
	const editValue = fixture({ kind: "edit" });
	const editLines = drawSummary(editValue, NO_SKILL_STORE, ZH_OFF).split("\n");
	eq(editLines.length, 3, "edit 简单回执仍是三行（Saved: / Seeds: / 散文）—— T10 没开新行，也没开新的 extras 槽位");
	eq(lineAt(editLines, 0), `ComfyUI workflow "api" (edit) finished. Saved: C:/out/a.png`, "第 0 行 Saved: 逐字节不动");
	eq(lineAt(editLines, 1), "Seeds: 1234", "第 1 行 Seeds: 逐字节不动");
	eq(lineAt(editLines, 2), `${EDIT_RETRY_NOTE} ${DELIVERY}`, "第 2 行 = T9 + T10 合并消息 + delivery");
	eq(drawSummary(editValue, NO_SKILL_STORE, ZH_OFF), snapshot(editValue, {}), "edit 简单回执也等于 assembly（assembly 里 editNote 槽位唯一）");
	eq(countOf(editLines[2], T10_TAIL), 1, "T10 短句在一条 edit 回执里只出现一次");
	eq(countOf(editLines[2], "不要在同一轮里再次调用 comfy_edit 重试"), 1, "「不要同轮重试」也只有一次（T9/T10 合并成一条消息）");

	const zhEdit = drawSummary(editValue, NO_SKILL_STORE, ZH_ON);
	eq(
		zhEdit,
		`${lineAt(editLines, 0)}\n${lineAt(editLines, 1)}\n${EDIT_RETRY_NOTE} ${DELIVERY} ${zhNoteFor("api")}`,
		"zh-passthrough 开启时 edit 回执只多 zh 段，短句位置不受影响",
	);

	const zeroValue = fixture({ kind: "edit", files: [], fileSeeds: [], previewDropped: 1, previewNote: PREVIEW_MARK });
	const zeroLines = drawSummary(zeroValue, NO_SKILL_STORE, ZH_OFF).split("\n");
	eq(zeroLines.length, 2, "零交付 edit 回执仍是两行（无 Seeds 行 + 散文）");
	eq(lineAt(zeroLines, 0), `ComfyUI workflow "api" (edit) finished. Saved: `, "零交付的 Saved: 行形状不变（后随空格，不是路径）");
	eq(lineAt(zeroLines, 1), `${PREVIEW_MARK} ${EDIT_RETRY_NOTE} ${DELIVERY}`, "零交付时短句紧跟 previewNote（段序不变），且该行没有任何路径");
	eq(countOf(lineAt(zeroLines, 0), "不要把产物复制"), 0, "零交付的 Saved: 行里没有散文（路径表没被污染）");

	eq(
		countOf(drawSummary(fixture({ kind: "edit", files: ["C:/out/a.png", "C:/out/b.png"], fileSeeds: [1, 2] }), NO_SKILL_STORE, ZH_OFF), T10_TAIL),
		1,
		"多文件抽卡也只有一条短句（不是每条产物一次）",
	);

	const richEditValue = fixture({ kind: "edit", ...RICH });
	const richEdit = drawSummary(richEditValue, SKILL_STORE, ZH_ON);
	const richEditLines = richEdit.split("\n");
	eq(richEditLines.length, 3, "edit 各段齐备时仍是三行（散文区没因 T10 增行）");
	eq(richEdit, snapshot(richEditValue, { skillNote: skillNoteFor(SKILL_ABS), zh: true }), "edit 各段齐备时逐字节等于 assembly（含唯一 editNote 槽位）");
	const richEditProse = lineAt(richEditLines, 2);
	eq(
		richEditProse,
		[PICK_MARK, ASPECT_MARK, TALLY(RICH.attempts, RICH.draws), FAILURES("attempt 2: node exploded second line."), PREVIEW_MARK, EDIT_RETRY_NOTE, skillNoteFor(SKILL_ABS), DELIVERY, zhNoteFor("skilled-api")].join(" "),
		"edit 散文段序：pick → aspect → 计数 → 失败 → previewNote → editNote（T9+T10）→ 技能提示 → delivery → zh",
	);
	eq(countOf(richEditProse, T10_TAIL), 1, "各段齐备时短句也只出现一次");
	ok(richEditProse.indexOf(PREVIEW_MARK) < richEditProse.indexOf(T10_TAIL), "T10 短句在 previewNote 之后（段序不变）");
	ok(richEditProse.indexOf(EDIT_RETRY_NOTE) < richEditProse.indexOf(skillNoteFor(SKILL_ABS)), "editNote 整条在技能提示之前（段序不变）");
	ok(richEditProse.indexOf(EDIT_RETRY_NOTE) < richEditProse.indexOf(zhNoteFor("skilled-api")), "editNote 整条在 zh 段之前（段序不变）");

	eq(
		receiptText(fixture({ kind: "edit" }), ZH_OFF),
		drawSummary(fixture({ kind: "edit" }), NO_SKILL_STORE, ZH_OFF),
		"无附加段时 receiptText == drawSummary（同一真实现；receiptText 不注入 store，技能段走模块级 wfStore）",
	);
	const composed = receiptText(fixture({ kind: "edit" }), ZH_OFF, "side note", "").split("\n");
	eq(composed.length, 4, "receiptText 追加段的行数结构不变（短句不吞并附加段）");
	eq(lineAt(composed, 3), "side note", "附加段仍在回执最末");
	ok(lineAt(composed, 2).startsWith(EDIT_RETRY_NOTE), "散文区仍以 editNote 开头（短句不会被附加段挤到后面）");

	// 同夹具下 image 与 edit 的差异必须只有 editNote 一处。
	const pairValue = fixture({ kind: "image", files: ["C:/out/a.png", "C:/out/b.png"], fileSeeds: [2000, 2001], previewNote: PREVIEW_MARK });
	const pairEdit = fixture({ kind: "edit", files: ["C:/out/a.png", "C:/out/b.png"], fileSeeds: [2000, 2001], previewNote: PREVIEW_MARK });
	const pairImageLines = drawSummary(pairValue, NO_SKILL_STORE, ZH_OFF).split("\n");
	const pairEditLines = drawSummary(pairEdit, NO_SKILL_STORE, ZH_OFF).split("\n");
	eq(pairImageLines.length, pairEditLines.length, "同一夹具下 image 与 edit 的行数相同（短句不另开行）");
	eq(lineAt(pairEditLines, 1), lineAt(pairImageLines, 1), "两种 kind 的 Seeds 行一字不差");
	eq(lineAt(pairEditLines, 2), `${PREVIEW_MARK} ${EDIT_RETRY_NOTE} ${DELIVERY}`, "edit 散文 = image 散文插入整条 editNote（差异只有这一处）");
	eq(lineAt(pairImageLines, 2), `${PREVIEW_MARK} ${DELIVERY}`, "image 散文没有 editNote 槽位内容（非 edit 字节不变）");
	eq(pairEditLines[0].replace("(edit)", "(image)"), lineAt(pairImageLines, 0), "第 0 行只差 kind 标记（Saved: 表完全一致）");
}

/* ═══════════════════════════ 5. client 的 parseSavedPaths 真往返 ═══════════════════════════ */

{
	// 切出 client/index.js 抽屉区里的真 parseSavedPaths（锚点与 verify-rebuilt-gallery-contract.mjs 一致；
	// 终点是下一段开头，必须排除在外，否则切出来的是半句语法，new Function 会抛）。
	const region = sliceThrough(CLI_SRC, "const GALLERY_WINDOW_BEFORE_MS", "\n\t\tconst blockText = ", "client 抽屉区");
	const scope = new Function("React", `${region}\n\t\treturn { parseSavedPaths };`)({ createElement: () => null });
	if (typeof scope.parseSavedPaths !== "function") throw new Error("client 的 parseSavedPaths 没切出来（锚点需要更新）");

	const files = ["C:/out/a.png", "C:/out/b.png"];
	eqJson(scope.parseSavedPaths(drawSummary(fixture({ kind: "edit", files, fileSeeds: [1, 2] }), NO_SKILL_STORE, ZH_OFF)), files, "带 T10 短句的真 edit 回执：parseSavedPaths 仍解析出全部交付路径");
	eqJson(scope.parseSavedPaths(drawSummary(fixture({ kind: "edit", files, fileSeeds: [1, 2] }), SKILL_STORE, ZH_ON)), files, "带技能提示 + zh 段的 edit 回执同样全量解析（绝对技能路径不会造伪条目）");
	eqJson(scope.parseSavedPaths(drawSummary({ ...fixture({ kind: "edit", files: [], fileSeeds: [] }), previewDropped: 2, previewNote: PREVIEW_MARK }, NO_SKILL_STORE, ZH_OFF)), [], "零交付 edit 回执解析成空表（不抛错）");
	eqJson(scope.parseSavedPaths(EDIT_RETRY_NOTE), [], "整条 editNote 自身没有路径：单独解析也不造伪产物条目");

	/* 落点纪律的反证（实测 client 行为，不是猜）：
	   - 散文挤在 Saved: 行的路径【中间】→ client 遇到第一个不含分隔符的条目就收尾，后面的路径全丢
	     （最新那张图静默从回合尾画廊消失），这条救不回来 —— 所以散文绝不能上那行。
	   - 融合在【行尾】时 client 的 0.4.x repair 会把条目在第一个空白处剪回媒体路径，不丢路径也不造
	     伪缩略图；「短句不含任何分隔符」正是让这条 repair 永远不必被触发的保险带。 */
	eqJson(
		scope.parseSavedPaths(`ComfyUI workflow "api" (edit) finished. Saved: ${files[0]}, ${T10_TAIL}, ${files[1]}`),
		[files[0]],
		"反证：散文夹进 Saved: 行的路径中间会丢掉后面的产物（所以落点必须钉死在 Saved: 行之后）",
	);
	eqJson(
		scope.parseSavedPaths(`ComfyUI workflow "api" (edit) finished. Saved: ${files.join(", ")} ${T10_TAIL}`),
		files,
		"保险带：即使将来被误拼到行尾，不含分隔符的短句也不丢路径、不造伪条目（repair 无需触发）",
	);
	eqJson(
		scope.parseSavedPaths(`ComfyUI workflow "api" (edit) finished. Saved: ${files.join(", ")} 详见 C:/docs/note.md`),
		files,
		"含分隔符的散文条目会被 repair 剪回媒体路径（伪条目进不了画廊），短句本身不给它机会",
	);
	eqJson(scope.parseSavedPaths(drawSummary(fixture({ kind: "image", files, fileSeeds: [1, 2] }), NO_SKILL_STORE, ZH_OFF)), files, "非 edit 形态（无短句）的既有解析行为不变");
	eqJson(scope.parseSavedPaths(`ComfyUI workflow "api" (image) finished. Saved: C:/old/z.png\n\n${drawSummary(fixture({ kind: "edit", files, fileSeeds: [1, 2] }), NO_SKILL_STORE, ZH_OFF)}`), files, "同回合两条回执时仍取最后一条的路径表（短句不干扰锚点匹配）");
	eqJson(scope.parseSavedPaths('ComfyUI finished. Saved: C:/elsewhere/external.png'), ["C:/elsewhere/external.png"], "外部文本里的「Saved:」不劫持解析");
	eqJson(scope.parseSavedPaths("没有交付表"), [], "无 Saved: 锚点时解析为空表");
}

/* ═══════════════════════════ 6. 散文槽位闸门（防散文区静默膨胀） ═══════════════════════════ */

{
	eq(IDX_SRC.includes("const extras = [pickNote, aspectNote, drawn, failed, previewNote,"), true, "extras 前缀段序不变（pickNote…previewNote，本任务没挪）");
	eq(IDX_SRC.includes("previewNote, editNote, outpaintFactNote(value), upscaleFactNote(value), resizeFactNote(value), note, delivery, passthroughZhNote("), true, "段序钉：previewNote → editNote → outpaintFactNote → upscaleFactNote → resizeFactNote → note → delivery → zh");
	eq((IDX_SRC.match(/editNote,(?! outpaintFactNote\(value\),)/g) ?? []).length, 0, "editNote 之后紧跟的只有 C1 的 outpaintFactNote（没有匿名槽位混进来）");
	eq((IDX_SRC.match(/previewNote, [a-zA-Z]+, note, delivery,/g) ?? []).length, 0, "previewNote 与 note 之间不再是单个裸标识符（已插 outpaintFactNote 调用）");
	eq((IDX_SRC.match(/previewNote, editNote, outpaintFactNote\(value\), upscaleFactNote\(value\), resizeFactNote\(value\), note, delivery,/g) ?? []).length, 1, "previewNote 与 note 之间恰好四个固定槽位（0.9.9 需求② 多一枚 upscaleFactNote、0.9.10 需求① 多一枚 resizeFactNote，散文区没有再宽）");
	eq((IDX_SRC.match(/editNote,/g) ?? []).length, 1, "extras 里 editNote 只出现一次（没有第二处注入）");
	eq(countOf(IDX_SRC, "const editNote = editRetryNote(value.kind);"), 1, "editNote 只在 drawSummary 里算一次（每轮一次，多抽也只一次）");
}

/* ═══════════════════════════ 7. 落盘与文件操作零改动（本任务只做措辞） ═══════════════════════════ */

{
	/* 1.0.0 长期目标 M1：产物落盘的 tmp 根从插件包搬到数据目录下的 assets/v1/tmp（升级不再被整包替换抹掉）。
	   这条钉要守的原意——产物落盘位置不是模型工作区、也不是随手改出来的——仍由下面两条守着；
	   这里只把"家在哪儿"跟着现势写对（判据见 tests/verify-1.0.0-longterm.mjs §A）。 */
	ok(TMP_ROOT === assetRoots().tmpRoot && TMP_ROOT !== join(ROOT, "tmp"), "TMP_ROOT 现势在资产根下的 tmp（1.0.0 M1 搬出插件包；不再指向仓库根下的 tmp/）");
	ok(isManaged(join(TMP_ROOT, "s1", "edit", "a.png")), "插件 tmp 内的产物仍判为已托管（自动交付的前提不变）");
	ok(!isManaged(join(ROOT, "workspace-artifact.png")), "工作区里的文件不被判为已托管（禁令针对的正是模型自己复制出来的那份）");
	eq(countOf(RT_SRC, "const outDir = join(TMP_ROOT, sessionIdOf(exec), kind);"), 1, "outDir 计算式未改（每 kind 一个目录）");
	eq(countOf(RT_SRC, "state.outDir = outDir;"), 1, "outDir 注入 run 上下文的位置未改");

	// 禁令句子本身就点名 cp / Copy-Item / xcopy / robocopy，所以「index.js 里出现这些词」是预期的。
	// 真正要钉的是：这些词只存在于禁令文本里，代码里没有任何搬运动作 —— 把那段文本摘掉再查。
	const IDX_CODE = IDX_SRC.replace(ASSETS_LITERAL, "<<ASSETS-TEXT-OMITTED>>");
	eq(IDX_CODE.length < IDX_SRC.length, true, "禁令文本确实来自 index.js（摘掉后源码变短，说明上面查的不是空切片）");
	for (const primitive of ["copyFileSync", "copyFile(", "createReadStream", "xcopy", "robocopy", "Copy-Item", "Move-Item"]) {
		eq(countOf(IDX_CODE, primitive), 0, `index.js 的代码里不存在 ${primitive}（本任务不新增任何文件搬运行为）`);
		eq(countOf(RT_SRC, primitive), 0, `lib/runtime.js 里没有 ${primitive}`);
	}
	for (const named of ["xcopy", "robocopy", "Copy-Item", "Move-Item"]) {
		eq(countOf(IDX_SRC, named) > 0, true, `${named} 在 index.js 里被点名（禁令写清了模型会用的那类命令）`);
		eq(countOf(IDX_SRC, named), countOf(ASSETS_TEXT, named), `${named} 的全部提及都来自禁令文本本身，不是代码`);
	}
	eq(countOf(ROUTES_ASSETS_SRC, "copyFileSync(abs, dest);"), 1, "用户侧唯一正当出口仍是侧边栏「保存到会话」（lib/routes/assets.js 的 copyFileSync(abs, dest)，恰 1 处）");
	/* 0.7.1 需求⑥（裁决＝方案 A）把这一处出口从 renameSync 改成 copyFileSync：保存不再搬走 tmp
	   原件，回执里的 tmp 锚点才不会在保存后变裂图（docs/0.7.1-design.md §4）。禁令本身一字未改
	   —— 它禁的是【把产物复制进工作区/别的目录】，而这里复制的目的地始终是插件自己的 sessions store。 */
	eq(countOf(ROUTES_ASSETS_SRC, "renameSync(abs, dest);"), 0, "0.7.1 之后 save 不再 renameSync：旧写法会让回执里的 tmp 路径当场失效（需求⑥ 的根因）");
	eq(countOf(CLI_SRC, "不要把产物复制"), 0, "client 端没有第二份中文禁令措辞（措辞只在 index.js 两处）");
}

console.log(`verify-asset-copy-discipline: ${checks} checks${fails ? `, ${fails} FAILED` : ""}`);
process.exit(fails ? 1 : 0);
