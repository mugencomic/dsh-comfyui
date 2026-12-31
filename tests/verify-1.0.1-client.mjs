#!/usr/bin/env node
/* tests/verify-1.0.1-client.mjs — dsh-comfyui v1.0.1 客户端四条（T3：R1 / R3 / R4 / R5）
 *
 * 这个文件守四件事（需求编号照 CHANGELOG 的 1.0.1 六条；R2 mask_color 绑定与 R6 附件托盘不在这里）：
 *
 * R1（需求①）蒙版编辑预览上的「蒙版捡回」噪声：0.9.11 起蒙版按会话隔离，board 那一发会把「库里另有几份
 *     旧蒙版 · 各自字节与 mtime · 旧命名还是别的会话 · 怎么沿用其中一份」整段念到卡下面。现在这一层进可
 *     展开的「细节」（默认不渲染），常驻行只留会阻断、或会改变「提交的是哪一份」的那几句。
 *     这里证三件事：① 两层的判点（纯函数求值，不抄副本）；② 卡上那两条写路径确实分层写（board GET 与
 *     回捡前的尺寸核对），常驻行不会因为折叠而变空；③ 服务端 notes 一个字都没删（直接读 lib 那两份源码，
 *     只读不改）。
 *
 * R3（需求③）降噪那一枚按钮的可见名从「不调」改成「复位」，title / aria-label / 两处错误提示同步；语义
 *     一个字没动：按下去回到「未调整」那一态 = 这一发【不发 denoise 这一键】（不是把降噪设成 0）。
 *     语义这半边直接求值 inpaintDenoiseSendOf（touched=false ⇒ send 为 null），另钉「复位」这一枚的
 *     onClick 仍是 touched=false + value=null，且没有任何一处把复位写成设 0。
 *
 * R4（需求④）资产灯箱的视图控制：放大 / 缩小 / 拖拽平移 / 复位（回适配）。几何全是纯函数（求值），
 *     交互走真组件求值（桩 React 的 useState/useRef/useEffect + 假 stage 元素）：按钮锚点与端点禁用、
 *     读数、transform、平移夹取、以及【适配态仍能原生拖出、放大后 dragstart 被拦】这条互斥；
 *     滚轮缩放故意不做（0.9.10 需求⑤ 留了一条「全文件合成 onWheel 零命中」的硬负控），也钉了一枚。
 *     非图片（video / audio / kind 未知）原样交出传进来的媒体节点，不套层、不出按钮。
 *
 * R5（需求⑤）「画廊位置」不再是可设置项：设置页那一栏整个删掉，模块 store 的 setter 退成空操作，
 *     位置恒为 GALLERY_POSITION_DEFAULT = "dialog"（放进会话流）。求值 store 那一段（照
 *     tests/gallery_fixture_test.cjs §25 的切法），再钉住「旧包里存过 strip 也不再回流」这一条：
 *     首屏水合与导入映射都不再把它送进 store / 面板 state。strip 的渲染能力仍在（永不触发）。
 *
 * 离线：不连 ComfyUI、不写盘、不改仓库里的 client/index.js 与 lib/*（自变异只发生在 --src= 指的副本上）。
 *   node tests/verify-1.0.1-client.mjs                 # 必须 exit 0
 *   node tests/verify-1.0.1-client.mjs --src=<副本>    # 副本缺了某段时必须 exit 1
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC_FLAG = "--src=";
const srcArg = process.argv.find((item) => item.startsWith(SRC_FLAG));
const CLIENT_PATH = srcArg ? srcArg.slice(SRC_FLAG.length) : join(import.meta.dirname, "..", "client", "index.js");
const CLIENT_SRC = readFileSync(CLIENT_PATH, "utf8");
// R1 的「服务端 notes 未删」这条不能靠注释自证，直接读内核那两份（只读，绝不写）。
const LIB_ROUTE_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "routes", "inpaint.js"), "utf8");
const LIB_CORE_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "inpaint.js"), "utf8");
console.log(`client source: ${CLIENT_PATH} (${CLIENT_SRC.length} chars)`);

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) =>
	ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const deepEq = (actual, expected, what) =>
	ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const match = (value, re, what) => ok(re.test(String(value)), `${what} —— 期望匹配 ${re}，实得 ${JSON.stringify(String(value))}`);
const nomatch = (value, re, what) => ok(!re.test(String(value)), `${what} —— 不该出现 ${re}，实得 ${JSON.stringify(String(value).slice(0, 200))}`);
const section = (title) => console.log(`\n--- ${title} ---`);
/* 只看代码、不看注释：文案钉要的是「用户看得见的那一份」。注释里出现「不调」是技术说法（不调用某个函数），
   不是界面文案 —— 所以这种钉先剥掉注释再查，别把注释也管了。（这一段的切片里没有 URL，剥 // 不会咬到字符串。） */
/* 剥注释：状态机走一遍源码（字符串 / 模板串 / 块注释 / 行注释各记一种状态），只把注释换成空格，
   代码与字符串原样留着。文案钉要的是「用户看得见的那一份」：源码里「不调模块 store」「不调 target.closest()」
   那种技术说法在注释里，「不调整」是另一个中文词，都不算界面文案 —— 但不能靠「这行看起来像注释」去猜。 */
const codeOnly = (text) => {
	let out = "";
	let state = "code";
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		const next = text[i + 1];
		if (state === "code") {
			if (ch === "/" && next === "/") { state = "line"; out += "  "; i += 1; continue; }
			if (ch === "/" && next === "*") { state = "block"; out += "  "; i += 1; continue; }
			if (ch === '"' || ch === "'" || ch === "`") { state = ch; out += ch; continue; }
			out += ch;
			continue;
		}
		if (state === "line") {
			if (ch === "\n") { state = "code"; out += ch; continue; }
			out += " ";
			continue;
		}
		if (state === "block") {
			if (ch === "*" && next === "/") { state = "code"; out += "  "; i += 1; continue; }
			out += ch === "\n" ? ch : " ";
			continue;
		}
		// 串内：跟着转义走，遇到没转义的同一个引号才回代码态
		if (ch === "\\") { out += ch + (next === undefined ? "" : next); i += 1; continue; }
		if (ch === state) { state = "code"; out += ch; continue; }
		out += ch;
	}
	return out;
};
// 「不调」这两字单独出现就是旧文案；「不调整」是另一个词（复位那枚的 title 里正当在用）。
const STALE_BU_DIAO = /不调(?!整)/;

/* 切片锚点全是源码里现成的字符串，不是行号（同 0.9.6 / 0.9.7 那批夹具的写法）。 */
const cut = (from, to, what) => {
	const i = CLIENT_SRC.indexOf(from);
	const j = CLIENT_SRC.indexOf(to, i + from.length);
	ok(i >= 0, `${what}：起始锚点在源码里找得到`);
	ok(j > i, `${what}：结束锚点在起始锚点之后`);
	return i >= 0 && j > i ? CLIENT_SRC.slice(i, j) : "";
};
const evaluate = (code, names, injections, what) => {
	try {
		const keys = Object.keys(injections);
		const factory = new Function(...keys, `${code}
		return { ${names.join(", ")} };`);
		return { made: true, out: factory(...keys.map((key) => injections[key])) };
	} catch (error) {
		ok(false, `${what}：切片求值失败 —— ${error && error.message}`);
		return { made: false, out: {} };
	}
};

/* ================= R1：捡回细节折叠 ================= */
section("R1-1 两层的判点（DROP / DETAIL / 常驻），纯函数求值");
const NOTE_SRC = cut("const INPAINT_FORM_NOTE_DROP = [", "const inpaintBoardLandingNoteOf = (payload) => {", "R1 那句式名单与分层函数");
const N = evaluate(NOTE_SRC, ["INPAINT_FORM_NOTE_DROP", "inpaintFormNoteKeepOf", "INPAINT_FORM_NOTE_DETAIL", "inpaintFormNoteIsDetailOf", "inpaintFormNoteSplitOf"], {}, "R1 判点").out;

// 0.9.7 那张 DROP 名单【一字未动】：它行为变了，verify-0.9.7-inpaint-{editor,size}.mjs 直接求值它的那些钉就全是假话。
deepEq(
	N.INPAINT_FORM_NOTE_DROP,
	["蒙版走插件注入的", "带 alpha 通道", "没有点名 workflow", "原边来自 LoadImage", "蒙版或原图的尺寸量不出来"],
	"INPAINT_FORM_NOTE_DROP 仍是 0.9.7 那五条、顺序也不变",
);
deepEq(N.INPAINT_FORM_NOTE_DETAIL, ["库里另有", "在本会话里没有已保存的蒙版", "同条目同原图的旧蒙版"], "DETAIL 名单就是 0.9.11 那两条捡回枚举的三个抓手");
// 两张名单不许重叠：重叠的那条会被 DROP 吃掉，DETAIL 侧永远等不到，等于白写。
deepEq(
	N.INPAINT_FORM_NOTE_DROP.filter((drop) => N.INPAINT_FORM_NOTE_DETAIL.some((detail) => drop.includes(detail) || detail.includes(drop))),
	[],
	"DROP 与 DETAIL 两张名单没有交集（否则新名单形同虚设）",
);
ok(N.inpaintFormNoteKeepOf(["蒙版走插件注入的 channel:red"]).length === 0 && N.inpaintFormNoteKeepOf(["蒙版是 8×8、原图是 16×16"]).length === 1, "inpaintFormNoteKeepOf 的旧语义未变（滤 DROP、其余原样透传）");
eq(N.inpaintFormNoteIsDetailOf(""), false, "空串不算细节");
eq(N.inpaintFormNoteIsDetailOf(undefined), false, "非字符串不算细节");
eq(N.inpaintFormNoteIsDetailOf("库里另有 2 份同条目同原图的旧蒙版"), true, "含「库里另有」判成细节");

/* 服务端 0.9.11 那条 foreign 枚举的原样形状（逐字取自 lib/routes/inpaint.js 的模板，见 R1-3）。 */
const FOREIGN_NOTE =
	"这张「条目 + 原图」在本会话里没有已保存的蒙版（0.9.11 起蒙版按会话隔离，旧会话画的不会自动铺到画布上/上来）。" +
	"库里另有 2 份同条目同原图的旧蒙版：/x/a.png（1024 字节 · 2026-12-01 09:00:00 · 0.9.10 旧命名那份）、/x/b.png（2048 字节 · 2026-12-02 10:00:00 · 别的会话画的）。" +
	"要沿用其中某一份：把它的绝对路径当 mask 交回来（工具路传 mask 参数），或在别的会话里重新画一张。";
const SIZE_NOTE = "蒙版是 512×1024、原图是 1024×512 ⇒ 尺寸不一致，这一层没有铺上（否则会画一套像素、提交另一套）。";
const NO_LANDING_NOTE = "这条工作流没有蒙版落点（既没有插件注入的 LoadImageMask，也没有可写的 masks 输入）⇒ 局部重绘提交不了。";
const SPLIT = N.inpaintFormNoteSplitOf([FOREIGN_NOTE, SIZE_NOTE, NO_LANDING_NOTE, "蒙版走插件注入的 LoadImageMask（channel:red）", "带 alpha 通道的蒙版不会被采纳", "这张原图不在盘上"]);
eq(SPLIT.detail.length, 1, "一条 foreign 枚举进「细节」，别的都不进");
match(SPLIT.detail[0], /库里另有/, "细节层里就是那一大段旧蒙版枚举");
deepEq(SPLIT.blocked, [SIZE_NOTE, NO_LANDING_NOTE, "这张原图不在盘上"], "阻断/影响正确性的三句留在常驻行（顺序不变）");
// 「不再平铺」的量化钉：常驻行现在一个字符都没有那段审计，原句本身 200+ 字符。
ok(SPLIT.blocked.join("；").includes("库里另有") === false, "常驻行里不再出现「库里另有」那一段");
ok(FOREIGN_NOTE.length > 200 && SPLIT.blocked.join("；").length < SIZE_NOTE.length + NO_LANDING_NOTE.length + 20, "常驻行长度确实比原段短（折叠生效，不是换个地方平铺）");
// 阻断词一个都不许被误判成细节 —— 折叠只许吞审计句。
for (const blocking of [
	SIZE_NOTE,
	NO_LANDING_NOTE,
	"这张卡的画板信息读不回来（HTTP 500）",
	"原图的尺寸读不出来",
	"查询里带的 mask 路径在盘上找不到（/x/c.png）",
	"这张蒙版取不回来（HTTP 404）",
	"原图取不回来",
	"尺寸核对没过（strict）⇒ 提交会被服务端拒",
]) {
	eq(N.inpaintFormNoteIsDetailOf(blocking), false, `阻断句不该进细节层：${blocking.slice(0, 24)}…`);
}
deepEq(N.inpaintFormNoteSplitOf(null), { blocked: [], detail: [] }, "notes 不是数组 ⇒ 两层都空，不炸");
deepEq(N.inpaintFormNoteSplitOf([]), { blocked: [], detail: [] }, "notes 为空 ⇒ 两层都空");

section("R1-2 卡上那两条写路径：分层写、常驻行不许变空、渲染默认折叠");
// 写路径 A：board GET（notes 的唯一噪声源，见 lib/routes/inpaint.js 的 board 路由）
match(NOTE_SRC.length > 0 && CLIENT_SRC, /const split = inpaintFormNoteSplitOf\(inpaintBoardNotesOf\(body\)\);/, "board 那一发用同一把两层的刀");
match(CLIENT_SRC, /if \(landing !== ""\) setNote\(landing\);\s*\n\s*else if \(split\.blocked\.length > 0\) setNote\(split\.blocked\.join\("；"\)\);\s*\n\s*setNoteDetail\(split\.detail\);/, "落点句优先，其次阻断句；细节另写一格（常驻行不会因为折叠而变空）");
// 写路径 B：回捡前的尺寸核对（阻断句必须有兜底，不许被折叠成空行）
match(CLIENT_SRC, /const auditSplit = inpaintFormNoteSplitOf\(inpaintBoardNotesOf\(body\)\);\s*\n\s*setNote\(auditSplit\.blocked\.length > 0 \? auditSplit\.blocked\.join\("；"\) : inpaintLayerSizeNoteOf\(mask, size\)\);/, "回捡这一路：常驻行没有阻断句就用本卡那句尺寸不符（绝不空掉）");
match(CLIENT_SRC, /setNoteDetail\(auditSplit\.detail\);/, "回捡这一路也把审计细节写进细节格");
/* 1.0.2 需求③ (a)+(c)：细节格从两处写升到四处写，两处新增都【只在失败现场】落笔，不带回任何常驻长句：
   · 卡片「提交修改」失败（HTTP 4xx/5xx）⇒ 服务端 failures / node_errors 的逐抽明细（原来只有「提交失败（HTTP 502）」，
     服务端那句 join 还会把数组糊成 [object Object]）；
   · 原图两条取法都取不到 ⇒ board 说的那句原因 + 试过哪两条取法 + 怎么办（常驻行只留一枚短状态）。
   计数钉仍按【写点数】数：多一处就得在这里点名一次，不许有第五处偷偷塞东西。 */
eq((CLIENT_SRC.match(/setNoteDetail\(/g) || []).length, 4, "细节格只有四处写（board GET、回捡前的尺寸核对、卡片提交失败明细、原图取不到明细），没有第五处在偷偷塞东西");
match(CLIENT_SRC, /setNoteDetail\(failure\.detail\);/, "1.0.2 (c)：卡片提交失败时把服务端 failures / node_errors 明细写进细节格（常驻行仍是一句人话）");
match(CLIENT_SRC, /setNoteDetail\(\(prev\) => \{[\s\S]{0,320}?inpaintCardSourceFailureDetailOf\(sourceReason, attempts, image\)[\s\S]{0,200}?return merged;[\s\S]{0,40}?\}\);/, "1.0.2 (a)：原图取不到时把原因与取法【并入】细节格（读 prev 再合并，不覆盖 board 那句原因）");
// 渲染层：常驻行仍然只有一个 note（细节文本绝不塞回它）
match(CLIENT_SRC, /note === "" \? null : h\("div", \{ "data-inpaint-note": "1", style: INPAINT_FORM_NOTE_STYLE \}, note\),/, "data-inpaint-note 那一行的内容仍是单个 note");
nomatch(CLIENT_SRC, /"data-inpaint-note": "1"[^\n]*noteDetail/, "细节文本没有被塞进常驻行那个节点");
eq((CLIENT_SRC.match(/noteDetail\.join\("；"\)/g) || []).length, 1, "noteDetail 只在细节节点里 join 一次");
match(CLIENT_SRC, /noteDetail\.length === 0\s*\n\s*\? null/, "没有细节就整行不渲染（默认不占位）");
match(CLIENT_SRC, /"data-inpaint-note-detail-row": "1"/, "细节那一行有自己的锚点");
match(CLIENT_SRC, /"data-inpaint-note-detail-toggle": "1"/, "折叠按钮有锚点");
match(CLIENT_SRC, /"data-inpaint-note-detail-open": noteDetailOpen === true \? "true" : "false"/, "折叠状态写在锚点上（夹具能读，不必猜）");
match(CLIENT_SRC, /"data-inpaint-note-detail-count": String\(noteDetail\.length\)/, "条数写在锚点上（放 title 之外也能核对折叠没吞条目）");
match(CLIENT_SRC, /noteDetailOpen === true\s*\n\s*\? h\(/, "细节正文默认【不渲染】，展开才出节点");
match(CLIENT_SRC, /"data-inpaint-note-detail": "1"/, "展开后的细节节点有独立锚点");
match(CLIENT_SRC, /"aria-label": noteDetailOpen === true \? "收起局部重绘的捡回细节" : "展开局部重绘的捡回细节"/, "折叠按钮的 aria-label 说得出这一枚在做什么（可见文本只有「细节」两个字）");
match(CLIENT_SRC, /\},\s*\n\s*"细节",\s*\n\s*\),/, "可见文案恰好是「细节」，不写解释句（0.9.6 ⑥ 编辑器内不得有引导句）");
match(CLIENT_SRC, /"data-inpaint-note-detail-toggle"[\s\S]{0,600}?onPointerDown: \(event\) => event\.stopPropagation\(\)/, "折叠按钮自己挡住 pointer 事件（否则会在编辑视口外误起一笔）");
match(CLIENT_SRC, /"data-inpaint-note-detail-row": "1", style: \{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" \}/, "细节那一行不用 flex-end（0.9.x 那批夹具靠它认页脚）");
// 状态不进卡片快照：刷新恢复不该把「上次展开过」当成用户偏好存下来
match(CLIENT_SRC, /const \[noteDetail, setNoteDetail\] = useState\(\[\]\);/, "细节层是卡片 state");
match(CLIENT_SRC, /const \[noteDetailOpen, setNoteDetailOpen\] = useState\(false\);/, "默认收起：state 初值就是 false");
nomatch(cut("const snapshot = inpaintSnapshotOf({", "inpaintCardPrefsWriteOf(inpaintCardStorageOf(), cardKey, snapshot);", "卡片快照那一份字段表"), /noteDetail/, "「捡回细节」与其展开态不写进卡片快照（那是排查信息，不是用户偏好；常驻 note 仍然照旧进快照）");

section("R1-3 服务端 notes 与回执一个字都没删（读内核源码，只读）");
for (const phrase of ["库里另有", "在本会话里没有已保存的蒙版", "要沿用其中某一份", "0.9.11 起蒙版按会话隔离"]) {
	ok(LIB_ROUTE_SRC.includes(phrase), `lib/routes/inpaint.js 里那句捡回枚举仍在（${phrase}）`);
}
eq((LIB_ROUTE_SRC.match(/库里另有/g) || []).length, 2, "board 与 mask GET 两条 foreign 枚举都还在（不是只留了一条）");
ok(LIB_CORE_SRC.includes("maskSizeAudit"), "lib/inpaint.js 的 maskSizeAudit 仍在");
ok(/sizeMatch/.test(LIB_CORE_SRC), "尺寸审计那份三态结果照旧交给服务端 payload");

/* ================= R3：降噪「不调」→「复位」 ================= */
section("R3-1 文案改了、语义没改（求值 inpaintDenoiseSendOf）");
const DENOISE_ROW = cut('"data-inpaint-row": "denoise"', "底部：提交修改（插件把原图与蒙版交给对应工作流）", "降噪那一行");
ok(DENOISE_ROW.length > 0, "降噪那一行切得出来");
match(DENOISE_ROW, /"data-inpaint-denoise-reset": "1"/, "复位那一枚的既有锚点没改（旧夹具还能找到它）");
match(DENOISE_ROW, /\},\s*\n\s*"复位",\s*\n\s*\)/, "可见文案就是「复位」");
nomatch(codeOnly(DENOISE_ROW), STALE_BU_DIAO, "降噪那一行的【代码】里没有「不调」这两字了（注释里那句「从「不调」改成「复位」」是历史说明，不算文案）");
match(DENOISE_ROW, /title: "复位降噪：回到「不调整」那一态，这一发不发降噪这一键，插件按这条工作流自己那份跑"/, "title 说清复位是什么、不发什么");
match(DENOISE_ROW, /"aria-label": "复位降噪（回到按这条工作流默认跑）"/, "aria-label 同步改成「复位」");
match(DENOISE_ROW, /onClick: \(\) => \{\s*\n\s*setDenoiseTouched\(false\);\s*\n\s*setDenoiseValue\(null\);\s*\n\s*\}/, "复位的动作仍是「回到未调整」：touched=false + value=null");
nomatch(DENOISE_ROW, /setDenoiseValue\(0\)/, "复位不是把降噪设成 0（那是用户自己拖滑杆）");
match(DENOISE_ROW, /denoiseTouched === true && denoiseView\.bound === true\s*\n\s*\? h\(/, "按钮出现条件未变：只有真动过滑杆且已绑定才出（不新增常驻钮）");
match(DENOISE_ROW, /"data-inpaint-denoise-state":\s*\n\s*denoiseView\.bound !== true \? "unbound" : denoiseView\.value === null \? "no-default" : denoiseTouched === true \? "adjusted" : "workflow-default"/, "那一行的状态锚点未变（复位后落回 workflow-default）");

const SEND_SRC = cut("const inpaintDenoiseSendOf = (view, touched, value) => {", "const inpaintFormErrorOf = (status, data) => {", "降噪三态出口 + 读数");
const SEND = evaluate(SEND_SRC, ["inpaintDenoiseSendOf", "inpaintDenoiseReadoutOf"], {}, "降噪三态出口").out;
const boundView = { bound: true, present: true, range: [0, 100], step: 1, value: 20, note: "", where: "" };
deepEq(SEND.inpaintDenoiseSendOf(boundView, false, null), { send: null, error: null }, "复位之后这一发【不发 denoise 这一键】（send=null，也不报错）");
deepEq(SEND.inpaintDenoiseSendOf(boundView, true, 35), { send: 35, error: null }, "动过滑杆就发这一键（复位前后的对照）");
const overRange = SEND.inpaintDenoiseSendOf(boundView, true, 999);
eq(overRange.send, null, "范围外不发（插件不替你夹到边界）");
match(overRange.error, /按「复位」回到按工作流那份跑/, "范围外那句错误提示里给的是「复位」（旧文案「不调」不再出现）");
const notANumber = SEND.inpaintDenoiseSendOf(boundView, true, "abc");
eq(notANumber.send, null, "不是数不发");
match(notANumber.error, /按「复位」回到「按这条工作流自己那份跑」/, "「不是数」那句错误提示也同步成「复位」");
deepEq(SEND.inpaintDenoiseSendOf({ bound: false, present: true, range: [0, 100], step: 1, value: null }, true, 5), { send: null, error: null }, "未绑定 ⇒ 连这一键都不谈（三态顺序未变）");
eq(SEND.inpaintDenoiseReadoutOf(boundView, false, null), "按 20", "复位后的读数仍是「按 <工作流那份>」（读数没被改名牵连）");

section("R3-2 全文件不漏改、不误改（剥掉注释之后整份源码扫一遍）");
const CODE = codeOnly(CLIENT_SRC);
const stale = [];
const codeLines = CODE.split("\n");
for (let i = 0; i < codeLines.length; i += 1) {
	if (STALE_BU_DIAO.test(codeLines[i])) stale.push(`${i + 1}: ${codeLines[i].trim().slice(0, 70)}`);
}
deepEq(stale, [], "剥掉注释的源码里「不调」（单独那两字）一个不剩：可见文案都改完了，注释里的技术说法也没被顺手改");
ok(CLIENT_SRC.includes("不调模块 store") && CLIENT_SRC.includes("不调 target.closest()"), "两处注释里的「不调」（不调用某模块 / 不调某方法）原样留着，没被误替换");
ok(CODE.includes("回到「不调整」那一态"), "「不调整」这个中文词没被当成旧文案替换掉（复位那枚的 title 正当在用）");
eq((CODE.match(/data-inpaint-denoise-reset/g) || []).length, 1, "复位锚点在代码里只此一枚（注释里提它不算，也没被复制成第二份）");

/* ================= R4：资产灯箱四控件 ================= */
section("R4-1 几何与判点：纯函数求值");
const VIEW_SRC = cut("const ASSET_LIGHTBOX_VIEW_ZOOM_STEP = 1.25;", "/* 灯箱：实时产物带与回合尾画廊共用同一份 markup", "灯箱视图控制那一族（纯函数 + 组件）");
const fakeStyle = { background: "var(--x)" };
const STAGE_RECT = { width: 800, height: 600 };
const makeStageEl = () => ({
	getBoundingClientRect: () => STAGE_RECT,
	setPointerCapture(id) {
		this.captured.push(id);
	},
	releasePointerCapture(id) {
		this.released.push(id);
	},
	captured: [],
	released: [],
});
const fakeH = (type, props, ...children) => {
	const p = props || {};
	if (p.ref && typeof p.ref === "object" && p.ref.current === null) p.ref.current = makeStageEl();
	return { type, props: p, children: children.flat(Infinity) };
};
const fakeWindow = { listeners: {}, addEventListener(kind, fn) { (this.listeners[kind] = this.listeners[kind] || []).push(fn); }, removeEventListener() {} };
/* 组件里那句 `const { useEffect, useRef, useState } = React;` 拿的是求值时注入的那一枚 React —— 所以这里给一个
   【转发壳】：真正的钩子实现每次挂载现做（各挂载自己一套槽位），壳只把调用转给当前那次挂载。 */
let activeHarness = null;
const reactStub = {
	Fragment: "Fragment",
	useState: (init) => activeHarness.useState(init),
	useRef: (init) => activeHarness.useRef(init),
	useEffect: (run) => activeHarness.useEffect(run),
};
const V = evaluate(VIEW_SRC, ["assetLightboxViewAppliesOf", "assetLightboxFrameOf", "assetLightboxViewZoomOf", "assetLightboxViewZoomStepOf", "assetLightboxPanClampOf", "assetLightboxViewStepOf", "assetLightboxViewPanOf", "assetLightboxViewResetOf", "assetLightboxViewTransformOf", "assetLightboxViewBlocksNativeDragOf", "assetLightboxViewReadoutOf", "assetLightboxViewButtonsOf", "AssetLightboxView"], { React: reactStub, h: fakeH, window: fakeWindow, buttonStyle: fakeStyle }, "灯箱视图控制").out;

eq(V.assetLightboxViewAppliesOf({ kind: "image" }), true, "image 参与视图控制");
for (const kind of ["video", "audio", "file", "", undefined]) eq(V.assetLightboxViewAppliesOf({ kind }), false, `kind=${JSON.stringify(kind)} 不参与（播放器自己带控件）`);
eq(V.assetLightboxViewAppliesOf(null), false, "没有 item 也不参与");
deepEq(V.assetLightboxFrameOf({ getBoundingClientRect: () => ({ width: 800, height: 600 }) }), { width: 800, height: 600 }, "frame 从 stage 盒子量出来");
deepEq(V.assetLightboxFrameOf(null), { width: 0, height: 0 }, "量不到就是 0×0（下游当「这一轴不平移」）");
deepEq(V.assetLightboxFrameOf({ getBoundingClientRect: () => ({ width: Number.NaN, height: -5 }) }), { width: 0, height: 0 }, "脏 rect（NaN / 负数）收敛为 0，绝不把 NaN 写进 transform");
eq(V.assetLightboxViewZoomOf(null), 1, "适配态 = 以 1 为基准");
eq(V.assetLightboxViewZoomOf({ zoom: 0 }), 1, "脏 zoom 收敛为 1");
eq(V.assetLightboxViewZoomOf({ zoom: 999 }), 8, "上限 8");
eq(V.assetLightboxViewZoomOf({ zoom: 0.001 }), 0.2, "下限 0.2");
eq(V.assetLightboxViewZoomStepOf(null, 1), 1.25, "适配态按一次放大 = ×1.25");
eq(V.assetLightboxViewZoomStepOf(null, -1), 0.8, "适配态按一次缩小 = ÷1.25");
eq(V.assetLightboxViewZoomStepOf({ zoom: 0.2 }, -1), 0.2, "到头就不再往外（不越界、不回弹）");
eq(V.assetLightboxViewZoomStepOf({ zoom: 8 }, 1), 8, "上限那端同样停住");
deepEq(V.assetLightboxPanClampOf({ x: 5000, y: -5000 }, { width: 800, height: 600 }, 2), { x: 400, y: -300 }, "放大后按 ±(内容−视口)/2 夹住（x/y 各自独立，符号跟着拖动方向走）");
deepEq(V.assetLightboxPanClampOf({ x: -5000, y: 5000 }, { width: 800, height: 600 }, 2), { x: -400, y: 300 }, "两个方向对称：负轴同样夹在 -limit");
deepEq(V.assetLightboxPanClampOf({ x: 5000, y: 0 }, { width: 800, height: 600 }, 1), { x: 760, y: 0 }, "内容比视口小也还能拖，底线是本轴留 40 像素在画面里");
deepEq(V.assetLightboxPanClampOf({ x: 12, y: 9 }, { width: 0, height: 0 }, 2), { x: 0, y: 0 }, "frame 还没量到 ⇒ 不平移（不攒一次「以后再说」）");
deepEq(V.assetLightboxPanClampOf({ x: Number.NaN, y: undefined }, { width: 800, height: 600 }, 2), { x: 0, y: 0 }, "脏平移收敛为 0");
deepEq(V.assetLightboxViewStepOf({ zoom: 2, panX: 400, panY: 0 }, { width: 800, height: 600 }, -1), { zoom: 1.6, panX: 240, panY: 0 }, "缩小之后平移按新档重夹（不会歪在一角）");
deepEq(V.assetLightboxViewPanOf({ zoom: 2, panX: 0, panY: 0 }, { width: 800, height: 600 }, { x: 120, y: 40 }), { zoom: 2, panX: 120, panY: 40 }, "平移按指针位移一比一");
deepEq(V.assetLightboxViewPanOf({ zoom: 2, panX: 0, panY: 0 }, { width: 800, height: 600 }, { x: 900, y: 0 }), { zoom: 2, panX: 400, panY: 0 }, "平移过界夹在边界上");
deepEq(V.assetLightboxViewPanOf(null, { width: 800, height: 600 }, { x: 30, y: 0 }), { zoom: 1, panX: 30, panY: 0 }, "适配态起拖也能算（组件侧另有闸门，判点本身不拦）");
eq(V.assetLightboxViewResetOf(), null, "复位就是交回适配态（不是 100% 原始像素）");
eq(V.assetLightboxViewTransformOf(null), null, "适配态不加任何 transform");
eq(V.assetLightboxViewTransformOf({ zoom: 1, panX: 0, panY: 0 }), null, "zoom=1 且零平移也不加 transform（画面与适配态逐像素一致）");
eq(V.assetLightboxViewTransformOf({ zoom: 1.25, panX: 10, panY: -4 }), "translate(10px, -4px) scale(1.25)", "先平移后缩放（transform 从右往左作用，拖动距离一比一）");
eq(V.assetLightboxViewBlocksNativeDragOf(null), false, "适配态不拦原生拖出（0.8.0 J1：拖出去的仍是被服务的那份字节）");
eq(V.assetLightboxViewBlocksNativeDragOf({ zoom: 1.25, panX: 0, panY: 0 }), true, "只要用户动过视图就拦下 dragstart，改走指针捕获平移（两套拖拽互斥）");
eq(V.assetLightboxViewReadoutOf(null), "适配", "读数：适配态写「适配」");
eq(V.assetLightboxViewReadoutOf({ zoom: 1.25 }), "125%", "读数：放大后写百分比");
eq(V.assetLightboxViewReadoutOf({ zoom: 0.2 }), "20%", "读数：缩到下限");
deepEq(V.assetLightboxViewButtonsOf(null), { out: true, in: true, reset: false }, "适配态：复位不可点（按它没意义，却会让人以为画面动过）");
deepEq(V.assetLightboxViewButtonsOf({ zoom: 0.2 }), { out: false, in: true, reset: true }, "缩到端点就把「缩小」关掉");
deepEq(V.assetLightboxViewButtonsOf({ zoom: 8 }), { out: true, in: false, reset: true }, "放大到端点就把「放大」关掉");

section("R4-2 组件真跑一遍（桩 React + 假 stage）：按钮、读数、transform、平移、拖拽互斥");
/* 桩 React：useState/useRef 按调用顺序落槽位，useEffect 只收集（跑一次，让组件真去量 stage）。 */
const makeReact = () => {
	const slots = [];
	const effects = [];
	let cursor = 0;
	let dirty = false;
	const React = {
		Fragment: "Fragment",
		useState: (init) => {
			const i = cursor++;
			if (!(i in slots)) slots[i] = typeof init === "function" ? init() : init;
			return [slots[i], (next) => {
				slots[i] = typeof next === "function" ? next(slots[i]) : next;
				dirty = true;
			}];
		},
		useRef: (init) => {
			const i = cursor++;
			if (!(i in slots)) slots[i] = { current: init };
			return slots[i];
		},
		useEffect: (run) => effects.push(run),
	};
	const render = (passes = 4) => {
		let tree = null;
		activeHarness = React;
		for (let i = 0; i < passes; i += 1) {
			cursor = 0;
			dirty = false;
			tree = V.AssetLightboxView(React.__props);
			if (effects.length) {
				const pending = effects.splice(0, effects.length);
				for (const run of pending) {
					const cleanup = run();
					React.__cleanups.push(cleanup);
				}
				cursor = 0;
				tree = V.AssetLightboxView(React.__props);
			}
			if (!dirty) break;
		}
		return tree;
	};
	React.__slots = slots;
	React.__cleanups = [];
	React.__render = render;
	return React;
};
const IMG_VNODE = { type: "img", props: { src: "/comfyui/assets/raw/a.png", alt: "a.png", "data-marker": "media" }, children: [] };

const walk = (node, fn) => {
	if (!node || typeof node !== "object") return;
	if (Array.isArray(node)) {
		for (const one of node) walk(one, fn);
		return;
	}
	fn(node);
	for (const child of node.children || []) walk(child, fn);
};
const findBy = (tree, key, value) => {
	const hits = [];
	walk(tree, (node) => {
		if (node.props && node.props[key] !== undefined && (value === undefined || node.props[key] === value)) hits.push(node);
	});
	return hits;
};
const textOf = (node) => (node ? (node.children || []).flat(Infinity).filter((one) => typeof one === "string").join("") : "");
const mount = (item, children) => {
	const React = makeReact();
	React.__props = { item, children };
	return { React, tree: React.__render(), stage: findBy(React.__render(), "data-asset-lightbox-stage")[0] };
};
const img = mount({ path: "/x/a.png", name: "a.png", kind: "image" }, [IMG_VNODE]);
const tree0 = img.tree;
eq(findBy(tree0, "data-asset-lightbox-stage").length, 1, "图片那一叉外面套了一层 stage");
eq(findBy(tree0, "data-asset-lightbox-view-layer").length, 1, "stage 里有一层只负责 transform 的层");
eq(findBy(tree0, "data-asset-lightbox-view-row").length, 1, "按钮那一行在 stage 外面（不被 transform 带着走）");
const rowNode = findBy(tree0, "data-asset-lightbox-view-row")[0];
ok(rowNode && rowNode.props.style && rowNode.props.style.justifyContent !== "flex-end", "按钮行不用 flex-end（verify-gallery-actions 拿它认页脚，别抢）");
const buttons = findBy(tree0, "data-asset-lightbox-view");
deepEq(buttons.map((node) => node.props["data-asset-lightbox-view"]), ["out", "in", "reset"], "三枚按钮的锚点值与顺序");
deepEq(buttons.map((node) => textOf(node)), ["−", "+", "复位"], "可见文案：− / + / 复位");
for (const node of buttons) {
	ok(typeof node.props.title === "string" && node.props.title.length > 0, `按钮 ${node.props["data-asset-lightbox-view"]} 有 title`);
	ok(typeof node.props["aria-label"] === "string" && node.props["aria-label"].length > 0, `按钮 ${node.props["data-asset-lightbox-view"]} 有 aria-label`);
	eq(node.props.type, "button", `按钮 ${node.props["data-asset-lightbox-view"]} 是 type=button（不在表单里顺手提交）`);
	let stopped = false;
	node.props.onPointerDown({ stopPropagation() { stopped = true; } });
	eq(stopped, true, `按钮 ${node.props["data-asset-lightbox-view"]} 按下不触发平移`);
}
let readouts = findBy(tree0, "data-asset-lightbox-view-readout");
eq(readouts.length, 1, "有一枚缩放读数");
eq(textOf(readouts[0]), "适配", "初始读数 = 适配");
const layer0 = findBy(tree0, "data-asset-lightbox-view-layer")[0];
eq(layer0.props.style.transform, "none", "适配态那层不加 transform（画面逐像素与旧灯箱一致）");
const imgHits = findBy(tree0, "data-marker");
eq(imgHits.length, 1, "媒体节点被包进了视图层（不是被丢掉、也不是复制成两份）");
eq(imgHits[0].type, "img", "里面那枚还是原来的 img（verify-gallery-actions 的 img 钉因此一字未改）");
const stage0 = findBy(tree0, "data-asset-lightbox-stage")[0];
ok(stage0 && stage0.props.ref && stage0.props.ref.current, "stage 挂了 ref（frame 才量得到）");

/* —— 放大一档 —— */
const R = img.React;
const bump = (key) => {
	const node = findBy(R.__render(), "data-asset-lightbox-view", key)[0];
	node.props.onClick({ stopPropagation() {} });
	return R.__render();
};
const tree1 = bump("in");
eq(textOf(findBy(tree1, "data-asset-lightbox-view-readout")[0]), "125%", "放大一档后读数写 125%");
eq(findBy(tree1, "data-asset-lightbox-view-layer")[0].props.style.transform, "translate(0px, 0px) scale(1.25)", "放大落到 transform 上");
eq(findBy(tree1, "data-asset-lightbox-view", "reset")[0].props.disabled, undefined, "放大后「复位」可点");
eq(findBy(tree1, "data-asset-lightbox-view", "out")[0].props.disabled, undefined, "放大后「缩小」也可点");
/* —— 复位 —— */
const tree2 = bump("reset");
eq(textOf(findBy(tree2, "data-asset-lightbox-view-readout")[0]), "适配", "复位回适配（口径：不是 100% 原始像素）");
eq(findBy(tree2, "data-asset-lightbox-view-layer")[0].props.style.transform, "none", "复位后 transform 收回（不是停在 1.25）");
eq(findBy(tree2, "data-asset-lightbox-view", "reset")[0].props.disabled, true, "复位在适配态不可点");
/* —— 缩到端点 —— */
for (let i = 0; i < 12; i += 1) bump("out");
const tree3 = R.__render();
eq(textOf(findBy(tree3, "data-asset-lightbox-view-readout")[0]), "20%", "连点缩小停在 0.2（不越界）");
eq(findBy(tree3, "data-asset-lightbox-view", "out")[0].props.disabled, true, "到端点「缩小」禁用");
eq(findBy(tree3, "data-asset-lightbox-view", "in")[0].props.disabled, undefined, "到端点另一侧仍可反着点");
bump("reset");

/* —— 平移 + 与原生拖出的互斥 —— */
bump("in"); // 现在 zoom = 1.25，frame 800×600 ⇒ 本轴夹取上限 100
let treeP = R.__render();
let stage = findBy(treeP, "data-asset-lightbox-stage")[0];
let dragged = false;
stage.props.onDragStart({ preventDefault() { dragged = true; } });
eq(dragged, true, "放大之后 dragstart 被拦（否则两套拖拽同时抢，用户拖的是原生拖出）");
stage.props.onPointerDown({ button: 0, pointerId: 7, clientX: 100, clientY: 100 });
stage.props.onPointerMove({ pointerId: 7, clientX: 160, clientY: 130 });
treeP = R.__render();
stage = findBy(treeP, "data-asset-lightbox-stage")[0];
eq(findBy(treeP, "data-asset-lightbox-view-layer")[0].props.style.transform, "translate(60px, 30px) scale(1.25)", "指针位移一比一落到 transform（stage 已量到 800×600）");
stage.props.onPointerMove({ pointerId: 7, clientX: 4000, clientY: 0 });
treeP = R.__render();
// 同一次按压里继续甩到 (4000, 0)：位移从【按下那一刻】算，不是逐帧累加 ⇒ x 甩过 +100、y 甩过 −75
// （800×600 铺到 1.25 倍 ⇒ 横轴剩 (1000−800)/2=100、纵轴剩 (750−600)/2=75）
eq(findBy(treeP, "data-asset-lightbox-view-layer")[0].props.style.transform, "translate(100px, -75px) scale(1.25)", "平移过界夹在 ±(内容−视口)/2，两轴各自独立（横 +100 / 纵 −75，不是无限拖）");
stage = findBy(treeP, "data-asset-lightbox-stage")[0];
stage.props.onPointerUp({ pointerId: 7 });
let stageAfter = findBy(R.__render(), "data-asset-lightbox-stage")[0];
const beforeIdle = findBy(R.__render(), "data-asset-lightbox-view-layer")[0].props.style.transform;
stageAfter.props.onPointerMove({ pointerId: 7, clientX: 1200, clientY: 1200 });
eq(findBy(R.__render(), "data-asset-lightbox-view-layer")[0].props.style.transform, beforeIdle, "松手之后的移动不再拖着画面走（指针捕获已释放）");
/* —— 滚轮：这一档【故意不做】—— 0.9.10 需求⑤ 把滚轮改成「只挂画布元素、非 passive 原生监听」，
   并留下一条全文件硬负控（tests/verify-0.9.10-inpaint-canvas.mjs:173：合成 onWheel 属性零命中）。
   合成 wheel 在文档根上是 passive 注册的，在灯箱里 preventDefault() 根本不生效 —— 硬加一条滚轮
   等于同时破坏那条负控和「滚灯箱不该滚会话」。这里钉住这条不变量：四控件按按钮 + 指针平移已经齐全。 */
eq(((codeOnly(CLIENT_SRC).match(/onWheel/g) || []).length), 0, "R4 没有引入第二条滚轮路径：全文件（剥掉注释）合成 onWheel 仍零命中（0.9.10 需求⑤ 的硬负控不被打破）");
eq(((codeOnly(VIEW_SRC).match(/[Ww]heel/g) || []).length), 0, "视图控制那一段（剥掉注释）里不出现 wheel 字样：滚轮缩放不在这一档");
ok(CLIENT_SRC.includes("这一档【不做】滚轮缩放"), "为什么不做写在代码注释里（后来人别再顺手把 onWheel 加回来）");
/* —— 适配态：既不能平移，也必须仍能原生拖出 —— */
bump("reset");
treeP = R.__render();
stage = findBy(treeP, "data-asset-lightbox-stage")[0];
let draggedFit = false;
stage.props.onDragStart({ preventDefault() { draggedFit = true; } });
eq(draggedFit, false, "适配态不拦 dragstart：0.8.0 J1「灯箱里也能拖原图」这条行为没被视图控制吃掉");
stage.props.onPointerDown({ button: 0, pointerId: 9, clientX: 0, clientY: 0 });
stage.props.onPointerMove({ pointerId: 9, clientX: 300, clientY: 0 });
eq(findBy(R.__render(), "data-asset-lightbox-view-layer")[0].props.style.transform, "none", "适配态按下不平移（否则「拖出」和「平移」永远撞车）");
eq(textOf(findBy(R.__render(), "data-asset-lightbox-view-readout")[0]), "适配", "适配态按下之后读数仍是适配（视图没被动过）");
/* —— 放大一档再按回来：视图自己交回适配态（口径②：适配就是 view=null，不是「zoom:1 的 view」）——
   不这么归位的话，那一发会停在一份等价的 {zoom:1,pan:0} 上，三件看得见的东西跟着错：读数写「100%」、
   「复位」一直可点（按它其实什么都没发生）、共享灯箱这一面的原生拖出被 dragstart 一直拦着（0.8.0 J1
   那条「灯箱里也能拖原图」就这么被吞掉）。t11 补托盘那面时发现这条，一起修在这里。 */
bump("in"); // 适配 → 1.25（零平移）
bump("out"); // 1.25 → 1.0，平移还是 0 ⇒ 这就是适配态
treeP = R.__render();
eq(textOf(findBy(treeP, "data-asset-lightbox-view-readout")[0]), "适配", "放大再按回来：读数写「适配」，不停在 100%");
eq(findBy(treeP, "data-asset-lightbox-view-layer")[0].props.style.transform, "none", "……transform 收回，不写 scale(1) 那种等价但多余的写法");
eq(findBy(treeP, "data-asset-lightbox-view", "reset")[0].props.disabled, true, "……「复位」自己回到不可点");
let draggedBack = false;
findBy(treeP, "data-asset-lightbox-stage")[0].props.onDragStart({ preventDefault() { draggedBack = true; } });
eq(draggedBack, false, "……原生拖出跟着放回来（视图归位后不吞 0.8.0 J1 那条拖出）");
findBy(treeP, "data-asset-lightbox-stage")[0].props.onPointerDown({ button: 0, pointerId: 11, clientX: 0, clientY: 0 });
treeP = R.__render();
findBy(treeP, "data-asset-lightbox-stage")[0].props.onPointerMove({ pointerId: 11, clientX: 300, clientY: 0 });
eq(findBy(R.__render(), "data-asset-lightbox-view-layer")[0].props.style.transform, "none", "……同一根指针也不再被平移接管（拖出与平移不会同时抢这一发）");

section("R4-3 非图片原样交出媒体节点（video / audio 不被破坏）");
for (const kind of ["video", "audio", "file", undefined]) {
	const child = { type: kind === "video" ? "video" : "audio", props: { controls: true, "data-marker": "media" }, children: [] };
	const React = makeReact();
	React.__props = { item: { path: "/x/a.webm", name: "a.webm", kind }, children: child }; // React 对单个 child 给的是标量，不是数组
	const out = React.__render();
	ok(out === child, `kind=${JSON.stringify(kind)}：交回的就是传进来的那枚媒体节点本身（一个节点进、一个节点出，没有被套层）`);
	eq(findBy(out, "data-asset-lightbox-stage").length, 0, `kind=${JSON.stringify(kind)}：没有 stage`);
	eq(findBy(out, "data-asset-lightbox-view").length, 0, `kind=${JSON.stringify(kind)}：没有视图控制按钮（播放器控件不被挤没）`);
	ok(out.props.controls === true, `kind=${JSON.stringify(kind)}：controls 原样保留`);
}
const singleArray = V.AssetLightboxView({ item: { kind: "video" }, children: [IMG_VNODE] });
eq(singleArray, IMG_VNODE, "children 是「单元素数组」那种形状也照样原样交出（不返回数组）");
const noChild = V.AssetLightboxView({ item: { kind: "video" }, children: undefined });
eq(noChild, null, "没有孩子就交 null（不渲染空 div）");

section("R4-4 挂载点：只有图片那一叉被包（灯箱 markup 只多一个名字）");
const LB = cut("const assetLightbox = (item, close, actions) =>", "function ComfyProgress(props) {", "灯箱那段 markup");
eq((LB.match(/h\(AssetLightboxView, \{ item \}/g) || []).length, 1, "灯箱里只包一次（四个调用点共用同一份 markup）");
match(LB, /\? h\(AssetLightboxView, \{ item \},\s*h\("img",/, "包的是图片那一叉（这一支整个写在一行里，不要求换行）");
eq((LB.match(/AssetLightboxView/g) || []).length, 1, "video / audio 那两叉没有被包");
ok(LB.length < 4000, `灯箱那段仍短于自证钉的长度闸（实得 ${LB.length} < 4000）`);
match(CLIENT_SRC, /\[attrOf\("stage"\)\]: "1"/, "stage 锚点在源码里（t11 起前缀现拼，两处灯箱各一组）");
ok(CLIENT_SRC.includes('viewPrefix : "data-asset-lightbox"'), "不传前缀就落回原来那一组：共享灯箱的 data-asset-lightbox-* 一个字节没变（上面 R4-2 那组挂载也是只传 item 就跑出来的）");
nomatch(CLIENT_SRC, /\[attrOf\("view-row"\)\][^\n]*flex-end/, "视图按钮行不会伪装成页脚");

/* ================= R5：画廊位置不再是可设置项 ================= */
section("R5-1 store 求值：setter 退成空操作，位置恒为 dialog");
const STORE_SRC = cut("const gallerySubscribers = new Set();", "/* ---- 0.3.0 t4 (需求 11) 实时状态 store", "画廊位置那节 store");
const S = evaluate(STORE_SRC, ["GALLERY_POSITION_DEFAULT", "galleryPositionChoice", "getGalleryPosition", "setGalleryPosition", "subscribeGalleryPosition"], {}, "画廊位置 store").out;
eq(S.GALLERY_POSITION_DEFAULT, "dialog", "缺省常量仍是 dialog（放进会话流）");
eq(S.getGalleryPosition(), "dialog", "store 初值仍是 dialog");
eq(S.setGalleryPosition("strip"), undefined, "setter 还在（旧调用点不会 TypeError），但已经是空操作");
eq(S.getGalleryPosition(), "dialog", "setGalleryPosition(「strip」) 之后仍是 dialog —— 旧包残值、旧 bundle 都改不动它");
S.setGalleryPosition("sideways");
S.setGalleryPosition(undefined);
eq(S.getGalleryPosition(), "dialog", "脏值同样进不来");
deepEq([S.galleryPositionChoice("strip"), S.galleryPositionChoice("dialog"), S.galleryPositionChoice("nonsense"), S.galleryPositionChoice(undefined)], ["strip", "dialog", "dialog", "dialog"], "认值函数本身保留（语义没被证伪，只是不再有人喂它）");
const seen = [];
const unsubscribe = S.subscribeGalleryPosition((value) => seen.push(value));
eq(seen.join(","), "dialog", "订阅首帧立刻拿到当前值（这条语义一字未动）");
S.setGalleryPosition("strip");
eq(seen.length, 1, "空操作 setter 不广播（不会有第二个值涌进来）");
eq(typeof unsubscribe, "function", "订阅仍能退订（两个画廊的 useEffect 清理路径不变）");
unsubscribe();

section("R5-2 设置页不再有这一栏，导入/首屏也不回流");
nomatch(CLIENT_SRC, /name:\s*"comfyui-gallery-position"/, "那一栏的两枚 radio 整个没了（锚名不再出现）");
nomatch(CLIENT_SRC, /放进输入框上方（进度条窗格）|放进会话流（回合开头画廊）/, "两档旧文案不在源码里了");
nomatch(CLIENT_SRC, /const \[galleryPosition, setGalleryPositionValue\]/, "面板里那枚 state 没了（不是只是藏起来）");
nomatch(CLIENT_SRC, /const changeGalleryPosition = /, "没有 changeGalleryPosition：不再有「即点即存」这一档");
nomatch(CLIENT_SRC, /save\(\{\s*galleryPosition/, "不再 POST/PUT galleryPosition");
nomatch(CLIENT_SRC, /setGalleryPositionValue\(/, "没有任何地方回填那枚 state");
match(CLIENT_SRC, /position, saveCopies, status, source \}, save, changePosition, changeSaveCopies/, "GeneralPanel 的实参里不再带它（签名本身一字未改，旧切片钉照绿）");
nomatch(CLIENT_SRC, /galleryPosition, saveCopies, status, source/, "面板 state 里也不再塞它");
const FIELDS_SRC = cut("const hostSettingsFieldsOf = (payload) => {", "const readTextFileAs = (file) =>", "导入那一份字段映射");
const F = evaluate(FIELDS_SRC, ["hostSettingsFieldsOf"], {}, "导入字段映射").out;
const imported = F.hostSettingsFieldsOf({ source: "file", stored: { baseUrl: "http://old/", galleryPosition: "strip" }, effective: { baseUrl: "http://new/", progressPosition: "below", galleryPosition: "strip", saveCopies: true } });
eq(imported.galleryPosition, undefined, "旧设置包/旧 payload 里的 galleryPosition 不再回流成面板字段");
eq(imported.position, "below", "其余字段照旧（删这一项没牵连别人）");
eq(imported.saveCopies, true, "saveCopies 仍在映射里");
eq("galleryPosition" in imported, false, "字段表里连键都不存在（不是值为 undefined）");
/* 首屏那两行水合【调用形状未改】（tests/verify-inline-gallery.mjs:472 与 tests/gallery_fixture_test.cjs:471/:472
   按它切片），但落点是空操作 setter。这里不用 cut()：注释在下面、调用在更下面，用「锚点 + 窗口」的取法更稳。 */
const BOOT_AT = CLIENT_SRC.indexOf('位置恒为 GALLERY_POSITION_DEFAULT = "dialog"（放进会话流）');
ok(BOOT_AT > -1, "首屏水合那段 1.0.1 注释的锚点在（它给旧夹具留了同一份说明）");
const BOOT = CLIENT_SRC.slice(Math.max(0, BOOT_AT - 900), BOOT_AT + 1400);
ok(/setGalleryPosition\(galleryPositionChoice\(payload\.stored/.test(BOOT), "首屏那行调用形状保留（旧夹具的锚不炸）");
ok(/if \(clientConfig && clientConfig\.galleryPosition\) setGalleryPosition\(clientConfig\.galleryPosition\);/.test(BOOT), "client-config 兜底那一行也照原形状留着");
ok(/setter 是【空操作】/.test(BOOT), "注释说明这两行落进空操作 setter ⇒ 值进不来");
ok(/位置恒为 GALLERY_POSITION_DEFAULT = "dialog"（放进会话流）/.test(BOOT), "注释把「恒为 dialog」这条口径写死在代码里");
// strip 的渲染能力仍在（永不触发），删的是「可设置」，不是「画得出来」
ok((CLIENT_SRC.match(/!== "dialog"/g) || []).length >= 2, "strip 那两条渲染分支保留在原位（只是再没有值能走到）");

section("R5-3 与既有夹具的口径对齐（这三枚钉翻负向是有意的）");
eq(CLIENT_SRC.includes('const setGalleryPosition = () => {};'), true, "空操作 setter 是显式写的（tests/verify-inline-gallery.mjs:471 直接钉这一枚）");
eq(CLIENT_SRC.includes("let galleryPosition = GALLERY_POSITION_DEFAULT;"), true, "store 初值那两行字节未改（tests/verify-inline-gallery.mjs:469 那枚钉仍成立）");
eq((codeOnly(CLIENT_SRC).match(/subscribeGalleryPosition\(/g) || []).length, 3, "订阅点三处仍在原位置（进度窗格 + 两处画廊；空操作 setter 没让它们搬家）");
ok(/const subscribeGalleryPosition = \(listener\) => \{/.test(codeOnly(CLIENT_SRC)), "store 仍导出 subscribeGalleryPosition（可订阅这句话还成立）");

console.log(`\n${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
