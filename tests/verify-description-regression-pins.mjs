#!/usr/bin/env node
/*
verify-description-regression-pins.mjs — 0.9.0 t16 (F-R3-3)：给 t6 落的三段工具描述补最小回归钉。

为什么要钉（elite-client 在 t9 复审里点名的 F-R3-3）：M2 多图能力句、M3 两遍视频句、C2 的
「超限在入队前被拒」时机句，全落在 index.js 的 description 字符串里，而 tests/ 对这三句**一个钉都没有**
（`Multi-image edit` / `Two-pass video` / `refused before anything is queued` 在 tests 里 0 命中）
⇒ 一次描述重写就能把这三段静默抹掉，而 88 个套件照样全绿。描述是模型唯一的输入面（0.9.0 三根因里
「画板等级与灰句对模型不可见」就是这么来的），所以这里补的是**最小存在性钉**。

钉法纪律（契约第 6 项）：
  - 只断「该句在 index.js 里存在」，不断措辞的其它部分 ⇒ 将来润色句子主干不会被误伤；
  - 不新增语义要求（不去断「必须提到 image_name8」之类），也不改 / 不放松任何既有断言；
  - 三句各自一次，出现次数 == 1（写两处等于给同一能力两份可能互相矛盾的文案）。
needle 选的是每段句首的标记短语（`Multi-image edit (M2, 0.9.0)` / `Two-pass video (M3, 0.9.0)`），
它同时充当「这一段属于哪次修复」的锚：真要重写描述，请连同这个标记一起改，然后同步这里的 needle。
C2 那条钉的是时机短语本体（`refused before anything is queued`）——F-R3-2 已确认：超限拒绝发生在
prompt/参数入队之前，但图片此前已经上传，所以措辞里不许写「什么都不会发生」，只钉这个不越界的短语。
 0.9.5 t13（backlog 第 13 条 C-1/C-2 收尾）追加第 10 节：超时把手两枚子句的单一真源 + 顺序纪律（禁令在把手之前）
 + 不许声称这一发已被停止 / 取消 + 与 lib/runtime.js 的 SAVE_PREFIX_ROOT 跨源对表。钉法沿用本文件的存在性 /
 次数 / 出处三条，不新增语义、不改任何既有钉。

0.9.2 t2（backlog 0.9.2 待办①②）追加两节：第 7 节钉 preview 的服务端语义（只有显式 true 早退、缺省
false、previewOnly 只有生产处 + 收款处），第 8 节按 comfy_outpaint 块切片钉「描述里不再要求先问用户 /
先出空表让用户填」。两节沿用上面的钉法（存在性 + 次数 + 内核行为），措辞再润也不会误伤，但改判点必须连
段首标记和这里的 needle 一起改。
  0.9.6 t31（t28 复审 L1）追加第 11 节：局部重绘「谁负责 mask 路径」的四处选型指引 —— 旧「画完再把 mask
带回来」口径归零，新「插件按条目 + 原图自动取回 / 绝不自己拼蒙版文件名」三处齐（0.9.8 需求③：comfy_edit 描述里的选型长段撤走、选型归 comfy_inspect，所以从五处收成三处），并与 lib/inpaint.js 的蒙版库
函数签名 + 8 位摘要长度跨源对表。同样只断存在性 / 次数 / 出处，不锁措辞。
*/

import { readFileSync } from "node:fs";
import { join } from "node:path";
// 0.9.2 t2（待办②）：preview 的语义不靠抄文案，直接调归一内核（lib/outpaint.js 是它的单一来源，
// 纯函数、离线、无副作用 —— tests/verify-outpaint-params.mjs 早就这么用它）。
import { outpaintFlag } from "../lib/outpaint.js";

const ROOT = join(import.meta.dirname, "..");
const IDX_SRC = readFileSync(join(ROOT, "index.js"), "utf8");

let checks = 0;
let failed = 0;
function ok(cond, label) {
	checks++;
	if (!cond) {
		failed++;
		console.log(`FAIL: ${label}`);
	}
}
function countOf(haystack, needle) {
	return haystack.split(needle).length - 1;
}

// 1) M2（comfy_edit）：多图能力句。needle = 段首标记。
const M2_NEEDLE = "Multi-image edit (M2, 0.9.0)";
ok(countOf(IDX_SRC, M2_NEEDLE) === 1, `M2 多图能力句在 index.js 里恰好一处 —— 期望 1,实得 ${countOf(IDX_SRC, M2_NEEDLE)}`);

// 2) M3（comfy_video）：两遍视频能力句。needle = 段首标记。
const M3_NEEDLE = "Two-pass video (M3, 0.9.0)";
ok(countOf(IDX_SRC, M3_NEEDLE) === 1, `M3 两遍视频能力句在 index.js 里恰好一处 —— 期望 1,实得 ${countOf(IDX_SRC, M3_NEEDLE)}`);

// 3) C2（comfy_edit 描述里的多图上限时机句）：钉时机短语本体。
//    0.9.1 t5（backlog F-R3-2）：措辞按最小修法改成「rejected before anything is queued for
//    execution（参考图那时可能已经上传过）」——backlog 明确要求「改措辞要同时换这里的 needle」，
//    所以 needle 跟着换，钉法不变（仍是短语本体、仍只断恰好一处）。旧 needle `refused before anything
//    is queued` 现在必须 0 命中：留着两种说法就等于给同一个判点两份文案。
const C2_NEEDLE = "rejected before anything is queued for execution";
ok(countOf(IDX_SRC, C2_NEEDLE) === 1, `C2「超限在入队前被拒」时机短语在 index.js 里恰好一处 —— 期望 1,实得 ${countOf(IDX_SRC, C2_NEEDLE)}`);
ok(countOf(IDX_SRC, "refused before anything is queued") === 0, "C2 旧措辞不得残留（两种说法并存 = 判点漂移）");

// 4) 0.9.1 t2（comfy_outpaint）：debug 步骤预览能力句。同一个钉法：只断段首标记恰好一处。
//    这句是模型唯一的入口——没有它，模型不会知道 debug 存在、也不知道步骤图会进画廊（验收⑥）。
const T2_DEBUG_NEEDLE = "Step-level debug (0.9.1 t2)";
ok(countOf(IDX_SRC, T2_DEBUG_NEEDLE) === 1, `t2 扩图 debug 能力句在 index.js 里恰好一处 —— 期望 1,实得 ${countOf(IDX_SRC, T2_DEBUG_NEEDLE)}`);

// 5) 0.9.1 t5（backlog OBS-8）：C2 减灰句三态没有回归针（t19/t22 两轮终验都记了这条）。
//    三态标签的单一来源是 lib/outpaint.js 的 GRAY_CLAUSE_STATE（index.js 的回执与 lib/runtime.js 的
//    note 都从那里取），所以这里不抄字符串，而是把那个对象读进来，断「描述里说的三态 == 代码产出的三态」：
//    将来任何一方改标签，这里当场红。
const OUTPAINT_LIB_SRC = readFileSync(join(ROOT, "lib", "outpaint.js"), "utf8");
const stateBlock = OUTPAINT_LIB_SRC.slice(
	OUTPAINT_LIB_SRC.indexOf("export const GRAY_CLAUSE_STATE = {"),
	OUTPAINT_LIB_SRC.indexOf("export function grayClauseStateText("),
);
ok(stateBlock.length > 0, "GRAY_CLAUSE_STATE 在 lib/outpaint.js 里存在（三态文案的单一来源）");
const stateLabels = [...stateBlock.matchAll(/:\s*"([^"]+)"/g)].map((m) => m[1]);
ok(stateLabels.length === 3, `三态标签恰好三条（已追加 / 已存在未重复 / 未追加）—— 实得 ${stateLabels.length}`);
for (const label of stateLabels) {
	ok(countOf(IDX_SRC, `减灰句${label}`) >= 1, `描述里的三态与代码同源：index.js 必须写「减灰句${label}」`);
}
// 反向：描述里不许出现第三种/旧版说法（那说明有人在 index.js 里自己抄了一套标签）。
for (const stale of ["减灰句已添加", "减灰句未添加", "减灰句重复追加", "减灰句未追加（原因："]) {
	ok(countOf(IDX_SRC, stale) === 0, `减灰标签不得在 index.js 里另写一套（残留「${stale}」）`);
}
// 单一来源这件事本身也要对模型可见：prompt 参数描述点名 GRAY_CLAUSE_STATE。
// （index.js 里这个词还会出现在代码注释里，所以钉的是「带 description: 的那一行里恰好一处」。）
const descNamingIt = IDX_SRC.split("\n").filter((line) => line.includes("GRAY_CLAUSE_STATE") && line.includes("description:"));
ok(descNamingIt.length === 1, `模型可见面恰好一处点名 GRAY_CLAUSE_STATE —— 实得 ${descNamingIt.length}`);

// 6) 0.9.1 t5（backlog P1「comfy_outpaint 描述缺空参照出空表占位」）：这句警示本身就是判点。
//    0.9.2 t2（待办①）重写尺寸纪律时这句护栏按裁定保留（只是换了它前面的措辞），所以 needle 不动，
//    出现次数仍然恰好一处 —— 换文案没把护栏换成第二份说法。
const EMPTY_PREVIEW_NEEDLE = "PLACEHOLDER table with four pads at 0";
ok(countOf(IDX_SRC, EMPTY_PREVIEW_NEEDLE) === 1, `comfy_outpaint 的「空参照出空表占位」警示在 index.js 里恰好一处 —— 实得 ${countOf(IDX_SRC, EMPTY_PREVIEW_NEEDLE)}`);

// ── 0.9.2 t2 起（下面 7/8 两节）：契约要求把 preview 的语义与「描述里不再要求先问用户」钉成回归。
//    7/8 节沿用上面同一套纪律：只断存在性 / 出现次数 / 内核真实行为，不复制整句措辞。
//    范围边界：客户端那张表的门控属 T3，本节只看服务端（index.js + lib/outpaint.js 的归一内核）。

// 7) 0.9.2 t2（backlog 0.9.2 待办②）：服务端 preview 只有一种语义 —— 显式 true 才早退，缺省 false。
//    勘探已证、这里钉住：run 路只在 previewFlag.value === true 时走 outpaintPreviewCall；
//    previewOnly 全仓只有「生产处 + 收款处」这一族真代码，没有别的隐式预览入口。
//    0.9.6 需求②：生产处从一处变两处 —— comfy_outpaint 的 outpaintPreviewCall 与 comfy_inpaint 的
//    inpaintPreviewCall，两者同一族语义（previewFlag.value === true 才早退、不提交、不产文件、没有 runId），
//    收款处仍然只有一处（早退结果不进 runId/产物那套）。所以这里的计数按「每个带 preview 的工具一处」钉。
const OUTPAINT_GATE = "if (previewFlag.value === true) return outpaintPreviewCall(args, exec, previewFlag);";
ok(countOf(IDX_SRC, OUTPAINT_GATE) === 1, `② 预览早退那一句在 index.js 里恰好一处 —— 实得 ${countOf(IDX_SRC, OUTPAINT_GATE)}`);
ok(countOf(IDX_SRC, "outpaintPreviewCall(") === 1, `② 预览载荷的唯一生产者全仓只被那一处早退调用（定义行写作 const outpaintPreviewCall = …，不计入括号计数）—— 实得 ${countOf(IDX_SRC, "outpaintPreviewCall(")}`);
ok(countOf(IDX_SRC, "const outpaintPreviewCall") === 1, "② 预览载荷定义只有一个（两份定义 = 两份可能互相矛盾的预览载荷）");
// 扩图 + 局部重绘各一处，别的就是多出来的隐式预览入口。
ok(countOf(IDX_SRC, "previewOnly: true") === 2, `② previewOnly 载荷的生产处恰是「扩图一处 + 局部重绘一处」—— 实得 ${countOf(IDX_SRC, "previewOnly: true")}`);
ok(countOf(IDX_SRC, "if (previewFlag.value === true) return inpaintPreviewCall(args, exec, previewFlag);") === 1, "② 局部重绘的预览早退也只有这一处，且走的是同一个 flag 归一内核（outpaintFlag）");
ok(countOf(IDX_SRC, "const inpaintPreviewCall") === 1, "② 局部重绘的预览载荷定义只有一个（两份定义 = 两份可能互相矛盾的预览载荷）");
	ok(countOf(IDX_SRC, "value.previewOnly === true") === 1, `② previewOnly 的收款处恰好一处（早退结果不进 runId/产物那套）—— 实得 ${countOf(IDX_SRC, "value.previewOnly === true")}`);
// 语义本体走内核函数，不抄文案：不带 preview 就是 false ⇒ 早退条件不成立 ⇒ 那次调用是提交跑图，
// 不会返回 previewOnly（这正是契约要的「不带 preview 的调用不返回 previewOnly」的可证形式）。
for (const missing of [undefined, null]) {
	const flag = outpaintFlag(missing, "preview");
	ok(flag.value === false, `② 不带 preview（收到 ${String(missing)}）必须解析为 false ⇒ 走 run 提交，不会返回 previewOnly`);
	ok(flag.note === null, `② 不带 preview（收到 ${String(missing)}）不该给模型一条「按 false 处理」的噪音 note`);
}
ok(outpaintFlag(false, "preview").value === false, "② 显式 preview: false 同样是提交跑图");
ok(outpaintFlag(true, "preview").value === true, "② 只有显式布尔 true 让早退条件成立");
ok(outpaintFlag("true", "preview").value === true, "② t40 根因①：字符串 \"true\" 仍归一为真（本次改动没碰这条归一）");
ok(outpaintFlag("false", "preview").value === false, "② 字符串 \"false\" 归一为假 = 提交跑图");
ok(outpaintFlag("banana", "preview").value === false, "② 表外拼写按 false：宁可少做一件事，不替用户打开开关");

// 8) 0.9.2 t2（backlog 0.9.2 待办①）：comfy_outpaint 的描述里不再出现「先问用户 / 先出空表让用户填」。
//    真机现象（backlog:198-216 第 1 条）：旧文案的「不猜」让模型一边提问一边出预览表、用户答完再二次调用。
//    裁定：含糊尺寸这一枪就带 preview: true + 预填一档猜测几何，把可编辑表一次交给用户。
//    必须按 comfy_outpaint 块切片断言 —— index.js 另一处 "ask the user"（:876 附近）是 comfy_resize 的
//    resolution 停止闸门描述，属 comfy_generate，不在本次范围，全文件断会误伤。
const TOOL_AT = IDX_SRC.indexOf('name: "comfy_outpaint",');
const TOOL_END = IDX_SRC.indexOf('name: "comfy_video",');
ok(TOOL_AT > 0 && TOOL_END > TOOL_AT, "① comfy_outpaint 描述块可切片（两个 name 标记都在，切片顺序正确）");
const OUTPAINT_BLOCK = IDX_SRC.slice(TOOL_AT, TOOL_END);
// 正向：新判点的段首标记 + 四条核心句，各自恰好一处（两处 = 同一判点两份文案）。
const T2_SIZE_NEEDLE = "Sizing discipline (0.9.2 t2";
ok(countOf(IDX_SRC, T2_SIZE_NEEDLE) === 1, `① 新尺寸纪律的段首标记在全文件恰好一处（单一来源）—— 实得 ${countOf(IDX_SRC, T2_SIZE_NEEDLE)}`);
ok(countOf(IDX_SRC, "Sizing discipline") === 1, "① 「Sizing discipline」这个段首标记只有一个（旧 (0.9.0 验收④) 段不得并存）");
for (const live of [
	"is NOT a reason to ask the user anything",
	"Do not stop to ask for numbers and do not wait for an answer",
	"carries `preview: true` AND a prefilled best guess",
	"only the run call (preview omitted, or preview: false) submits",
	"不要为尺寸提问",
	"一次把可编辑的表交给用户改",
]) {
	ok(countOf(OUTPAINT_BLOCK, live) >= 1, `① 新判点句必须在 comfy_outpaint 描述块里存在：「${live}」`);
}
// 负向：旧「先问用户 / 空表让用户填」的措辞一句都不许残留（并存 = 判点漂移，同第 3 节 C2 那套纪律）。
for (const stale of [
	"do NOT invent numbers",
	"ask the user for",
	"invented numbers",
	"numbers THEY chose",
	"Call with `preview: true` first",
	"先问用户",
	"把表交给用户填",
	"别自己猜数字",
	"等用户定数字",
]) {
	ok(countOf(OUTPAINT_BLOCK, stale) === 0, `① 旧「先问用户 / 空表让用户填」措辞不得残留在 comfy_outpaint 描述块：「${stale}」`);
}

/* 9) 0.9.3 t18：`comfy_outpaint` 的 snap 窗口与卡片滑条同源（0–48，卡片默认 16）。
 *    为什么钉在描述侧：模型只有这一面可读。t17 先把卡片滑条抬到 0–48（撞服务端旧上限 ⇒ 真机 21–48 提交 400），
 *    t18 把服务端那扇窗抬到同一个数；描述若还写旧范围，模型就会自己限定「只传 ≤20」或反问用户，
 *    而服务端这时其实放行 —— 那正是 0.9.0 三条老根因里「模型看到的描述与宿主放行的枚举不一致」那一族的复发。
 *    服务端那份数字本身由 tests/verify-outpaint-params.mjs §Q 钉（内核 + HTTP 两层），这里只钉描述与「只有一份」。
 *    0.9.3 t18 新增（不改任何既有钉的语义）。 */
ok(countOf(IDX_SRC, "`snap` 0–48") === 1, "⑨ 长描述里 snap 的窗口必须与新上限一字不差，且全仓只出现一次（模型据此才知道 21–48 能传）");
ok(countOf(IDX_SRC, "`snap` 0–20") === 0, "⑨ 旧窗口的英文写法不得残留（描述与实际放行错过 = 0.9.0 老根因复发）");
ok(countOf(OUTPAINT_BLOCK, "像素吸附 0–48") === 1, "⑨ 参数短说明里也必须是新窗口（同一段描述两处写数字，就会有一次漏改）");
ok(countOf(OUTPAINT_BLOCK, "像素吸附 0–20") === 0, "⑨ 参数短说明里旧窗口不得残留");
ok(countOf(OUTPAINT_BLOCK, "滑条默认 16") === 1, "⑨ 短说明复述卡片滑条默认 16（契约要求复述默认值；卡片滑条起始值就是它）");
ok(OUTPAINT_BLOCK.includes("0 = 不吸附"), "⑨ 抬上限没把「0 = 不吸附」这层意思挤掉（0 仍是关闭吸附的那档）");
ok(OUTPAINT_BLOCK.includes("不是你该替他补的默认"), "⑨ 短说明明说 16 是卡片起始值、不是模型该替用户补的默认（工具路不带这个键＝不吸附，两种默认不能混）");
ok(countOf(OUTPAINT_LIB_SRC, "snapMax: 48,") === 1, "⑨ 服务端上限在 lib 里只有一处、且是新值（路由 400 文案与 board 回显都从这份 limits 派生）");
ok(countOf(OUTPAINT_LIB_SRC, "snapMax: 20,") === 0, "⑨ 旧上限字面量不得残留在 lib（两处数字 = 两侧各改一套的老病）");

/* 10) 0.9.5 t13（backlog 第 13 条 C-1/C-2 收尾）：#9 观察尾窗 + #10 超时回执落地之后，
 *     comfy_video 的描述与常驻纪律串各补了一枚「超时之后还剩什么把手」的子句。
 *     这一族要钉的是两条纪律（措辞本体由 tests/verify-video-no-selfreview-note.mjs 真源③块钉存在性，这里不重复）：
 *       · 单一真源 —— 同一个判点写两份，迟早变成两份互相矛盾的文案（0.9.0 三根因那一族）；
 *       · 描述不许越界 —— #11 L1 的 /interrupt 带 prompt_id 只保证服务器查了一眼 running 集合，
 *         标志本身【非原子】（一手源码见 docs/0.9.5-exploration.md §Q3），所以模型可见面不能写
 *         「已经替你把它停了」；同理，超时交出的两枚把手（promptId + 服务端目录）是【转达给用户】用的，
 *         不是给模型自己取回的授权 ⇒ 那半句必须排在「never download the clip with /view」之后。
 *     外加一枚跨源对表：描述里那枚目录字面量是从 runtime 的 SAVE_PREFIX_ROOT 读出来再拼的，改一侧必红另一侧。 */
{
	const RUNTIME_SRC = readFileSync(join(ROOT, "lib", "runtime.js"), "utf8");
	const VIDEO_TOOL = IDX_SRC.indexOf('name: "comfy_video",');
	const VIDEO_PARAMS = IDX_SRC.indexOf("parameters: {", VIDEO_TOOL);
	const VIDEO_BLOCK = IDX_SRC.slice(VIDEO_TOOL, VIDEO_PARAMS);
	ok(VIDEO_TOOL > 0 && VIDEO_PARAMS > VIDEO_TOOL, "⑩ comfy_video 描述块可切片（name 标记与紧随的 parameters 标记都在）");
	// 单一真源：两枚新子句各恰好一处（中英各一份是本仓既有口径，同一语言不许有两份）。
	ok(countOf(IDX_SRC, "the timeout receipt hands you") === 1, `⑩ 英文超时把手子句全文件恰好一处 —— 实得 ${countOf(IDX_SRC, "the timeout receipt hands you")}`);
	ok(countOf(IDX_SRC, "超时回执会把这一发的 promptId 与服务端保存目录") === 1, `⑩ 中文超时把手子句全文件恰好一处 —— 实得 ${countOf(IDX_SRC, "超时回执会把这一发的 promptId 与服务端保存目录")}`);
	// 顺序纪律：先禁令、后把手。倒了就等于把「自己去 /view 取回」重新授权给模型（0.9.5 #13 的原始故障形态）。
	const forbidAt = VIDEO_BLOCK.indexOf("never download the clip with `/view`");
	const handleAt = VIDEO_BLOCK.indexOf("the timeout receipt hands you");
	ok(forbidAt >= 0 && handleAt > forbidAt, `⑩ 「别自己用 /view 取回」必须排在「超时交把手」之前（forbidAt=${forbidAt}, handleAt=${handleAt}）`);
	// 不许声称这一发已被停止 / 取消：L1 给不出「停下的只是这一发」，超时那一发更没被停。
	for (const claim of ["stopped the job", "cancelled the job", "已经替你停", "已把它停止", "已经把它取消"]) {
		ok(countOf(IDX_SRC, claim) === 0, `⑩ 模型可见面不得声称这一发已被停止 / 取消：「${claim}」实得 ${countOf(IDX_SRC, claim)} 处`);
	}
	// 跨源对表：描述里的目录 = runtime 的 SAVE_PREFIX_ROOT + video，不是文案里编的一条路径。
	const prefix = /const SAVE_PREFIX_ROOT = "([^"]+)";/.exec(RUNTIME_SRC);
	ok(prefix !== null, "⑩ runtime 里 SAVE_PREFIX_ROOT 的定义仍可读取（描述那枚目录要跟它对表）");
	if (prefix) {
		ok(VIDEO_BLOCK.includes(`temp|output/${prefix[1]}/video/`), `⑩ comfy_video 描述里的服务端目录必须等于 runtime 的 SAVE_PREFIX_ROOT（${prefix[1]}）+ video —— 改一侧必然另一侧红，两侧不会各写一套`);
	}
	ok(RUNTIME_SRC.includes("serverDir: `temp|output/${SAVE_PREFIX_ROOT}/${kind}/`,"), "⑩ 超时回执念的目录确实由 runtime 那一处算出（描述的承诺有出处，不是描述自己造的一套）");
}

/* 11. 0.9.6 t31（t28 复审 L1）：局部重绘的「谁负责 mask 路径」这句选型指引。
 *     旧文案写「用户画好之后再带 mask 调 comfy_inpaint」，可蒙版是卡片存进插件蒙版库的，文件名带
 *     sha1 前 8 位（lib/inpaint.js:52 INPAINT_MASK_HASH_LEN = 8），模型既拿不到也不该猜 ⇒ 那句是把
 *     插件知道的事推给模型去编。本节钉三件：旧口径归零、新口径三处齐（常驻英文段 + comfy_inspect + comfy_inpaint；
 *     以及新口径那句「按条目 + 原图自动取回」在内核里有出处（跨源对表，同第 10 节 SAVE_PREFIX_ROOT 那套）。
 *     沿用本文件的钉法：只断存在性 / 次数 / 出处，不锁措辞。 */
{
	const INPAINT_LIB_SRC = readFileSync(join(ROOT, "lib", "inpaint.js"), "utf8");
	// 负向：两句旧口径一句都不许复活（并存 = 判点漂移，模型会以为路径是自己该交的东西）。
	for (const phrase of ["再带 mask 调 comfy_inpaint", "之后再带 mask 回来", "needs BOTH image and mask", "mask is an absolute path"]) {
		ok(countOf(IDX_SRC, phrase) === 0, `⑪ 旧口径「${phrase}」不得残留 —— 实得 ${countOf(IDX_SRC, phrase)} 处`);
	}
	// 正向：自动取回 + 绝不自己拼路径 各三处（常驻纪律英文段、comfy_inspect、comfy_inpaint）。
	// 0.9.8 需求③ 起这是三而不是五：「全图编辑 vs 局部重绘」的选型逻辑从 comfy_edit 描述里撤走（选型由
	// comfy_inspect 承担），常驻纪律里那段中文选型复述也换成「判点在 comfy_inspect」的指针 —— 同一句口径
	// 写五遍本来就是漂移的温床（0.9.6 那轮钉 5 处时没人想到 0.9.8 要精简）。建议句仍是 4 处（见
	// tests/verify-0.9.6-inpaint-tool.mjs §4），因为「给用户端出这个选项」是每条路都要说的动作。
	ok(countOf(IDX_SRC, "按「这条条目 + 这张原图」从插件蒙版库自动取回") === 3, `⑪ 「按条目 + 原图自动取回」恰好三处（常驻英文段 / inspect / inpaint）—— 实得 ${countOf(IDX_SRC, "按「这条条目 + 这张原图」从插件蒙版库自动取回")}`);
	ok(countOf(IDX_SRC, "绝不自己拼蒙版文件名") === 3, `⑪ 「绝不自己拼蒙版文件名」恰好三处 —— 实得 ${countOf(IDX_SRC, "绝不自己拼蒙版文件名")}`);
	// 每处都写了正反两面：不带 mask（默认）/ 什么时候才传 mask（用户另给路径或已上传 image_name）。
	ok(countOf(IDX_SRC, "不带 mask") === 2 && countOf(IDX_SRC, "才传 mask") === 2, `⑪ 两处调用指引（inspect + inpaint）都同时写了「不带 mask」与「才传 mask」（2/2）—— 实得 ${countOf(IDX_SRC, "不带 mask")}/${countOf(IDX_SRC, "才传 mask")}`);
	// 跨源对表①：文案承诺的取回键 = 条目 + 原图；内核的库路径函数正是这两个参数。
	ok(INPAINT_LIB_SRC.includes("export function inpaintMaskPathFor(storeDir, entryName, imagePath)"), "⑪ lib/inpaint.js 的库路径函数确实按 (storeDir, entryName, imagePath) 定位（文案那句「按条目 + 原图取回」有出处）");
	ok(INPAINT_LIB_SRC.includes("export async function readInpaintMask({ storeDir, entryName, imagePath }"), "⑪ readInpaintMask 的入参形状与文案一致（不是文案自己编的一套键）");
	// 跨源对表②：工具路自己会读库，模型不交 mask 也拿得到 —— 生产调用点两处（预览 + 提交）。
	ok(countOf(IDX_SRC, "readInpaintMask(") === 2, `⑪ index.js 预览与提交两处各自去蒙版库取回 —— 实得 ${countOf(IDX_SRC, "readInpaintMask(")}`);
	// 跨源对表③：文案说「库文件名带 sha8」，内核确实把 8 位摘要拼进文件名（这条不许是编的）。
	ok(/export const INPAINT_MASK_HASH_LEN = 8;/.test(INPAINT_LIB_SRC), "⑪ 内核里蒙版文件名的摘要长度就是 8（文案那句 sha8 与内核对表）");
	ok(countOf(IDX_SRC, "sha8") >= 1, `⑪ 模型可见面至少一处解释了文件名带 sha8（所以别猜）—— 实得 ${countOf(IDX_SRC, "sha8")}`);
}

console.log(`verify-description-regression-pins: ${checks} 项检查，失败 ${failed} 项`);
process.exit(failed > 0 ? 1 : 0);
