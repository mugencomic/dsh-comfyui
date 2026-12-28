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
0.9.11 t9（用户在 0.9.10 验收后复测里确认的方案）**改判**了第 12 节的一条既有钉：flux 质量词句在 index.js
里从「恰好 3 处」改成「0 处」——那 3 处正是复测点名的病灶（质量词被静态要求塞给 minimax-h3 / qwen / krea2
这些不吃这一套的家族）。这是有出处的改判，不是放松：质量词那句本身只剩 lib/inspect.js 一份，由
promptQualityNoteOf 按 family==="flux" × kind ∈ image/edit/inpaint 逐条下发。第 12 节因此多出「八块各 0 句
flux 质量词 + 三块各 1 句按条下发的指针」两组钉；第 13 节再从行为面（真 store + 真 inspectWorkflows + 真门
函数）钉 flux 正例、非 flux 与 flux 其它 kind 的反例、复合名归族（flux-krea-distill → krea2 ⇒ 不发）。
英文优先句那两条既有钉（EN_MARK / EN_CLAUSE 各恰好 5 处）一字未动。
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
/** 0.9.11 t9（⑬）：结构化对比（数组 / 标量按 JSON 比），断言消息带上两边读数。 */
function eq(actual, expected, label) {
	ok(JSON.stringify(actual) === JSON.stringify(expected), `${label} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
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
//    必须按 comfy_outpaint 块切片断言 —— index.js 里另一处 "ask the user" 在 comfy_generate 自己的
//    resolution 停止闸门描述里（按句首 `Resolution stop gate for comfy_generate` 找那枚 .description），
//    不属 comfy_outpaint，不在本次范围，全文件断会误伤。
//    （1.0.0 t6 F-T22-3 顺手修的两处：旧注释给那一处安了一枚【本插件从未存在过】的工具名当定语，
//     还写着一个早已漂移的行号（「:876 附近」现在落在一条路由注册上）；现在改成按句找。
//     那个假名字就此从仓里消失 —— 守它的钉在 tests/verify-no-dead-tool-names.mjs §3。）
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
	/* 0.9.11 R4 换钉：2/2 ⇒ 4/2。多出来的两处「不带 mask」不在调用指引里，而在两条【运行期文案】里
	   （preview 没命中蒙版时的 note、execute 缺 mask 时的硬错）：那两句教的是「preview:true 会调起蒙版编辑器，
	   画完保存后再不带 mask 调一次」——R5 的加固点，也是 R4 隔离后模型唯一可执行的一条出路。
	   「才传 mask」仍旧 2 处：只有 inspect + inpaint 两处指引有它，运行期文案不把「传路径」当首选。 */
	ok(countOf(IDX_SRC, "不带 mask") === 4 && countOf(IDX_SRC, "才传 mask") === 2, `⑪ 两处调用指引（inspect + inpaint）都同时写了「不带 mask」与「才传 mask」，另有两条运行期文案也写「不带 mask」（4/2）—— 实得 ${countOf(IDX_SRC, "不带 mask")}/${countOf(IDX_SRC, "才传 mask")}`);
	// 跨源对表①：文案承诺的取回键 = 条目 + 原图；内核的库路径函数正是这两个参数。
	/* 0.9.11 R4 换钉：键仍是「条目 + 原图」，但多了第三个键【会话】—— 文案说「自动取回」，内核就得真的按会话取，
	   否则「库里明明有、却用的是别的会话那张」这套错位又会复活（用户 2026-12-24 验收 R4，队长裁定 3）。
	   sessionId 一律带默认值 ""：不交会话的调用点（旧宿主 / 直调库函数）落回 0.9.10 那份命名，逐字节不变。 */
	ok(INPAINT_LIB_SRC.includes("export function inpaintMaskPathFor(storeDir, entryName, imagePath, sessionId = \"\")"), "⑪ lib/inpaint.js 的库路径函数按 (storeDir, entryName, imagePath, sessionId) 定位（文案那句「按条目 + 原图取回」有出处，R4 起再加一段会话）");
	ok(INPAINT_LIB_SRC.includes("export async function readInpaintMask({ storeDir, entryName, imagePath, sessionId = \"\" }"), "⑪ readInpaintMask 的入参形状与文案一致（不是文案自己编的一套键）");
	/* R4 的两条新出处：① 文件名里那段会话哈希确实由内核拼（长度写死，换算法会被发现）；
	   ② 「别的会话那份只点名、不自动命中」这件事有个真函数在数它，且工具路两处（preview / execute）都在调用。 */
	ok(/export const INPAINT_MASK_SESSION_HASH_LEN = 8;/.test(INPAINT_LIB_SRC), "⑪ R4：蒙版文件名的会话段摘要长度就是 8（与 -s<8hex> 那个口径对表）");
	ok(/export async function findForeignInpaintMasks\(\{ storeDir, entryName, imagePath, sessionId = "", limit = 5 \}/.test(INPAINT_LIB_SRC), "⑪ R4：库里有一份「不是本会话」的同条目同原图蒙版时，内核有个函数专门把它们列出来（点名用，不是自动用）");
	ok(countOf(IDX_SRC, "findForeignInpaintMasks(") === 2, `⑪ R4：工具路 preview / execute 两处都会在未命中时点名旧蒙版 —— 实得 ${countOf(IDX_SRC, "findForeignInpaintMasks(")}`);
	// 跨源对表②：工具路自己会读库，模型不交 mask 也拿得到 —— 生产调用点两处（预览 + 提交）。
	ok(countOf(IDX_SRC, "readInpaintMask(") === 2, `⑪ index.js 预览与提交两处各自去蒙版库取回 —— 实得 ${countOf(IDX_SRC, "readInpaintMask(")}`);
	// 跨源对表③：文案说「库文件名带 sha8」，内核确实把 8 位摘要拼进文件名（这条不许是编的）。
	ok(/export const INPAINT_MASK_HASH_LEN = 8;/.test(INPAINT_LIB_SRC), "⑪ 内核里蒙版文件名的摘要长度就是 8（文案那句 sha8 与内核对表）");
	ok(countOf(IDX_SRC, "sha8") >= 1, `⑪ 模型可见面至少一处解释了文件名带 sha8（所以别猜）—— 实得 ${countOf(IDX_SRC, "sha8")}`);
}

/* 12. 0.9.10 需求2 + 需求3：comfy_* 的提示词语言句 / flux 质量词句 / 局部重绘不再教「消除区域」。
 *     需求2 要的是「除 TTS 与高清放大以外的生成工具（generate / edit / inpaint / outpaint / video，
 *     comfy_inspect 不算）各一句『优先英文提示词』，其中生图 / 图像编辑 / 局部重绘 再各一句
 *     『flux 家族要带常见质量词（masterpiece、high quality）』」。钉法沿用本文件那三条：
 *     只断标记存在 + 断次数 + 断出处（切片按 name: 边界，逐工具算），措辞随便润、判点不会漂。
 *     为什么按切片而不是只数全局次数：全局 ==5 挡不住「把句子塞进 TTS/upscale 描述」这种把成本
 *     加到不该加的调用上（TTS 是中文语音、高清放大根本没有提示词）。
 *     需求3 的负控放在这里（而不是只放在 verify-0.9.6-inpaint-server.mjs 那份数组钉里）：
 *     旧口径「把那个色块里的东西换成什么 / 去掉那个色块里的东西」曾经同时活在数组和 index.js 两处，
 *     只钉数组的话，index.js 那份会在下次描述重写时自己长回来。 */
{
	const EN_MARK = "【0.9.10 需求2】";
	const FLUX_NEEDLE = "masterpiece、high quality";
	const EN_CLAUSE = "优先用英文书写";
	// 边界表：每个生成类工具的 description + parameters 整段（从自己的 name: 到下一个 name:）。
	const BOUNDS = [
		["comfy_inspect", "comfy_tts_form"],
		["comfy_tts_form", "comfy_generate"],
		["comfy_generate", "comfy_edit"],
		["comfy_edit", "comfy_outpaint"],
		["comfy_outpaint", "comfy_inpaint"],
		["comfy_inpaint", "comfy_video"],
		["comfy_video", "comfy_upscale"],
		["comfy_upscale", null],
	];
	const block = new Map();
	for (const [tool, next] of BOUNDS) {
		const from = IDX_SRC.indexOf(`name: "${tool}",`);
		ok(from >= 0, `⑫ index.js 里能找到 name: "${tool}"（切片边界还在，改名要连这里一起改）`);
		const to = next === null ? IDX_SRC.length : IDX_SRC.indexOf(`name: "${next}",`, from + 1);
		block.set(tool, from >= 0 && to > from ? IDX_SRC.slice(from, to) : "");
	}
	// 正钉①：五个生成类工具各一句英文优先（标记恰好 5 处，且逐块恰好 1 处）。
	ok(countOf(IDX_SRC, EN_MARK) === 5, `⑫「${EN_MARK}」在 index.js 里恰好 5 处（generate/edit/inpaint/outpaint/video）—— 实得 ${countOf(IDX_SRC, EN_MARK)}`);
	ok(countOf(IDX_SRC, EN_CLAUSE) === 5, `⑫「${EN_CLAUSE}」恰好 5 处（与标记同一批，不多不少）—— 实得 ${countOf(IDX_SRC, EN_CLAUSE)}`);
	for (const tool of ["comfy_generate", "comfy_edit", "comfy_inpaint", "comfy_outpaint", "comfy_video"]) {
		ok(countOf(block.get(tool), EN_MARK) === 1, `⑫ ${tool} 自己的描述+参数段里恰含 1 句英文优先（不是挂在共享参数块上蹭到别家）`);
	}
	/* 正钉②（0.9.11 t9 改判）：质量词【从静态描述里撤走】——index.js 里 flux 质量词句 0 命中，
	   generate/edit/inpaint 三块换成一枚「按条目下发」的指针句；质量词那句话本身只剩 lib/inspect.js
	   一份，门是 family==="flux" × kind ∈ PROMPT_QUALITY_KINDS，所以非 flux 条目（本机 store 里那几条
	   minimax-h3 / qwen 的 image/edit 恰恰都不是 flux）拿不到它。旧的「恰好 3 处」口径作废：那 3 处
	   正是用户在 0.9.10 验收后复测里点名的病灶（非 flux 家族被要求塞质量词）。 */
	ok(countOf(IDX_SRC, FLUX_NEEDLE) === 0, `⑫（0.9.11 t9）flux 质量词句（${FLUX_NEEDLE}）在 index.js 里 0 处 —— 静态描述不再对任何家族要求质量词 —— 实得 ${countOf(IDX_SRC, FLUX_NEEDLE)}`);
	for (const toolOfBound of BOUNDS.map(([nameOfBound]) => nameOfBound)) {
		ok(countOf(block.get(toolOfBound), FLUX_NEEDLE) === 0, `⑫（0.9.11 t9）${toolOfBound} 段内 0 句 flux 质量词（八块都不许留）—— 实得 ${countOf(block.get(toolOfBound), FLUX_NEEDLE)}`);
	}
	const POINTER = "质量词这类按模型家族才不同的东西不在这里写死";
	ok(countOf(IDX_SRC, POINTER) === 3, `⑫（0.9.11 t9）按条下发的指针句在 index.js 里恰好 3 处（generate/edit/inpaint）—— 实得 ${countOf(IDX_SRC, POINTER)}`);
	for (const tool of ["comfy_generate", "comfy_edit", "comfy_inpaint"]) {
		ok(countOf(block.get(tool), POINTER) === 1, `⑫（0.9.11 t9）${tool} 段内恰含 1 句指针（英文优先句留着、质量词改按条目下发）`);
		ok(countOf(block.get(tool), "promptQualityNote") === 1, `⑫（0.9.11 t9）${tool} 段内点名一次 promptQualityNote（指针句指向的就是这个字段，不是含糊的「按条目」）`);
		ok(countOf(block.get(tool), "flux") === 0, `⑫（0.9.11 t9）${tool} 段内连「flux」都不出现（谁吃质量词由 comfy_inspect 的条目门决定，不写死在参数描述里）—— 实得 ${countOf(block.get(tool), "flux")}`);
	}
	for (const tool of ["comfy_outpaint", "comfy_video", "comfy_tts_form", "comfy_upscale", "comfy_inspect"]) {
		ok(countOf(block.get(tool), POINTER) === 0, `⑫（0.9.11 t9）${tool} 段内不含指针句（扩图/视频/语音/高清放大/目录查询 都不该多这一嘴）—— 实得 ${countOf(block.get(tool), POINTER)}`);
		ok(countOf(block.get(tool), "promptQualityNote") === 0, `⑫（0.9.11 t9）${tool} 段内不出现 promptQualityNote（指针句只挂在真正会带该字段的三块上）`);
	}
	/* 出处单一：质量词那句话只有 lib/inspect.js 一份，且带门（family/kind 两张表都在）。 */
	const INSPECT_SRC = readFileSync(join(ROOT, "lib", "inspect.js"), "utf8");
	ok(countOf(INSPECT_SRC, FLUX_NEEDLE) === 1, `⑫（0.9.11 t9）flux 质量词句在 lib/inspect.js 里恰好 1 处（就是 PROMPT_QUALITY_NOTE 本体，注释里提历史不算第二份文案）—— 实得 ${countOf(INSPECT_SRC, FLUX_NEEDLE)}`);
	ok(INSPECT_SRC.includes('export const PROMPT_QUALITY_FAMILIES = Object.freeze(["flux"])'), "⑫（0.9.11 t9）门只认 flux（家族表是一枚可读的常量，不散在各处 if）");
	ok(INSPECT_SRC.includes('export const PROMPT_QUALITY_KINDS = Object.freeze(["image", "edit", "inpaint"])'), "⑫（0.9.11 t9）kind 边界就是 image/edit/inpaint（outpaint/video/tts/upscale 不进表）");
	// 负钉①：TTS 与高清放大不含英文优先句（需求2 明确排除；inspect 也不该带）。
	for (const tool of ["comfy_tts_form", "comfy_upscale", "comfy_inspect"]) {
		ok(countOf(block.get(tool), EN_MARK) === 0, `⑫ ${tool} 段内不含「${EN_MARK}」（用户点名排除 TTS 与高清放大；inspect 只是目录查询）—— 实得 ${countOf(block.get(tool), EN_MARK)}`);
		ok(countOf(block.get(tool), EN_CLAUSE) === 0, `⑫ ${tool} 段内也不含「${EN_CLAUSE}」的另一种写法（标记删了、句子留着也算违规）`);
	}
	// 负钉②（需求3）：index.js 整份不再出现「色块」教提示词的口径；蒙版极性的事实句另有措辞（channel red / 白=要重绘）。
	ok(countOf(IDX_SRC, "色块") === 0, `⑫ index.js 里「色块」0 命中（0.9.10 需求3：那是给模型的「消除区域」式引导，已从描述与参数段删净；机制事实仍讲，用的是 LoadImageMask channel=red 那套词）—— 实得 ${countOf(IDX_SRC, "色块")} 处`);
	ok(countOf(IDX_SRC, "去掉哪块颜色") === 0 && countOf(IDX_SRC, "那块里放什么") === 0 && countOf(IDX_SRC, "要去掉什么") === 0, "⑫ 旧口径的三段措辞（去掉哪块颜色 / 那块里放什么 / 要去掉什么）一律 0 命中");
	ok(countOf(IDX_SRC, "【0.9.10 需求3】") === 2, `⑫「【0.9.10 需求3】」在 index.js 里 2 处（comfy_inpaint 描述的纪律② + prompt 参数段）—— 实得 ${countOf(IDX_SRC, "【0.9.10 需求3】")}`);
	ok(countOf(block.get("comfy_inpaint"), "画面内容") >= 2, "⑫ comfy_inpaint 段内至少两处改口为「画面内容」（描述与参数段都换了）");
	// 出处：新句只活在模型可见的 index.js 描述面，不渗进 lib（蒙版内核的数组钉在 tests/verify-0.9.6-inpaint-server.mjs §19）。
	const INPAINT_LIB = readFileSync(join(ROOT, "lib", "inpaint.js"), "utf8");
	ok(INPAINT_LIB.includes("【0.9.10 需求3】"), "⑫ 内核那份 INPAINT_PROMPT_DISCIPLINE 第②条带着同一枚标记（三处口径同一轮改齐，不会只改一半）");
	ok(!INPAINT_LIB.split("export const INPAINT_PROMPT_DISCIPLINE")[1].split("])")[0].includes("色块"), "⑫ 内核数组本体里没有「色块」（注释里讲历史可以，喂给模型的那两句不行）");
}

/* ---------------------------------------------------------------- ⑬ 0.9.11 t9：质量词按条目下发（行为面）
   上面⑫钉的是「静态描述里不再有质量词」，这一节钉的是替代方案真的按条目下发：门在 lib/inspect.js，
   读的是 storeRow 那一枚 family（与面板/选型同源），所以 flux 家族只有 image/edit/inpaint 三条拿到
   promptQualityNote，非 flux 家族（本机 store 里那批 minimax-h3 / qwen / krea2）一条都拿不到。
   只喂一个临时 store，不碰 ComfyUI、不写盘外的东西。 */
{
	const INSPECT = await import("../lib/inspect.js");
	const { inspectWorkflows, promptQualityNoteOf, PROMPT_QUALITY_NOTE, PROMPT_QUALITY_FAMILIES, PROMPT_QUALITY_KINDS } = INSPECT;
	const { mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { createWorkflowStore } = await import("../lib/workflows.js");
	const INSPECT_13_SRC = readFileSync(join(ROOT, "lib", "inspect.js"), "utf8");
	ok(countOf(INSPECT_13_SRC, "promptQualityNote") >= 3, `⑬ lib/inspect.js 里 promptQualityNote 至少三处（门函数 + 计算点 + 字段挂载）—— 实得 ${countOf(INSPECT_13_SRC, "promptQualityNote")}`);
	eq(PROMPT_QUALITY_FAMILIES, ["flux"], "⑬ 质量词门只放行 flux 一族");
	eq(PROMPT_QUALITY_KINDS, ["image", "edit", "inpaint"], "⑬ 质量词门的 kind 边界就是 image/edit/inpaint");
	eq(promptQualityNoteOf("flux", "image"), PROMPT_QUALITY_NOTE, "⑬ 门：flux × image 放行");
	eq(promptQualityNoteOf("flux", "outpaint"), null, "⑬ 门：flux × outpaint 不放行（扩图按「外扩那块该出现什么」写提示词）");
	eq(promptQualityNoteOf("minimax-h3", "edit"), null, "⑬ 门：minimax-h3 × edit 不放行");
	eq(promptQualityNoteOf("qwen", "image"), null, "⑬ 门：qwen 不放行");
	eq(promptQualityNoteOf("FLUX", "edit"), PROMPT_QUALITY_NOTE, "⑬ 门对 family 大小写不敏感（family 口径若哪天写成大写也不会漏发）");
	eq(promptQualityNoteOf(undefined, "image"), null, "⑬ 门：family 缺失不放行（不猜）");

	const dir = mkdtempSync(join(tmpdir(), "dsh-0911-quality-pin-"));
	const store = createWorkflowStore(dir, { log: { warn() {}, log() {} } });
	const fluxGraph = { "5": { class_type: "FluxPipeline", inputs: { prompt: "{{prompt}}" } } };
	const plainGraph = { "7": { class_type: "CLIPTextEncode", inputs: { text: "{{prompt}}" } } };
	const fluxBindings = [{ node: "5", input: "prompt", ph: "prompt" }];
	const plainBindings = [{ node: "7", input: "text", ph: "prompt" }];
	const fluxWanted = [
		["flux-dev-t2i", "image", fluxGraph, fluxBindings],
		["flux-kontext-edit", "edit", fluxGraph, fluxBindings],
		["flux-inpaint-local", "inpaint", fluxGraph, fluxBindings],
		["flux-hires-upscale", "upscale", fluxGraph, fluxBindings],
		["flux-video-clip", "video", fluxGraph, fluxBindings],
		["flux-voice-tts", "tts", fluxGraph, fluxBindings],
		["flux-wide-outpaint", "outpaint", fluxGraph, fluxBindings],
		["flux-krea-distill", "image", fluxGraph, fluxBindings],
	];
	/* 门放行的是前三条；后五条都是「名字里有 flux 但门不放行」的反例（后四条形 kind 不在表里，
	   flux-krea-distill 则是 family 归 krea2 —— 名字里的字样不算数）。 */
	const fluxGated = ["flux-dev-t2i", "flux-kontext-edit", "flux-inpaint-local"];
	const fluxNotGated = ["flux-hires-upscale", "flux-video-clip", "flux-voice-tts", "flux-wide-outpaint", "flux-krea-distill"];
	const otherWanted = [
		["image_minimax_h3_image_edit_home", "edit", plainGraph, plainBindings],
		["image_minimax_h3_t2i_home", "image", plainGraph, plainBindings],
		["image_qwen_image_2_1_turbo_t2i_home", "image", plainGraph, plainBindings],
		["krea2--NVFP4-home", "image", plainGraph, plainBindings],
	];
	for (const [name, kind, graph, bindings] of [...fluxWanted, ...otherWanted]) {
		store.save({ name, kind, graph, bindings, defaults: {}, tags: [], order: 1000 });
	}
	const rows = inspectWorkflows(store, {}, {}).entries;
	eq(rows.length, fluxWanted.length + otherWanted.length, "⑬ 夹具条目全部被 comfy_inspect 看见");
	const rowOf = (name) => rows.find((row) => row.name === name) ?? null;
	eq(rowOf("flux-krea-distill").family, "krea2", "⑬ 复合名 flux-krea-distill 归 krea2（lib/families.js 的规则，门跟着 family 走、不跟着名字里的字样走）");
	for (const [name, kindOfEntry] of fluxWanted.filter(([nameOfEntry]) => fluxGated.includes(nameOfEntry))) {
		const row = rowOf(name);
		ok(row !== null && Object.prototype.hasOwnProperty.call(row, "promptQualityNote"), `⑬ flux × ${kindOfEntry} 条目 ${name} 带 promptQualityNote 键`);
		eq(row.promptQualityNote, PROMPT_QUALITY_NOTE, `⑬ ${name} 的质量词句就是 lib/inspect.js 那一份（不是第二套文案）`);
	}
	for (const [name, kindOfEntry] of fluxWanted.filter(([nameOfEntry]) => fluxNotGated.includes(nameOfEntry))) {
		const row = rowOf(name);
		ok("promptQualityNote" in row === false, `⑬ 反例 ${name}（kind=${kindOfEntry}, family=${row.family}）不带该字段（条件展开 ⇒ 键都不加）`);
	}
	for (const [name] of otherWanted) {
		const row = rowOf(name);
		ok("promptQualityNote" in row === false, `⑬ 非 flux 条目 ${name}（family=${row.family}）不带该字段 —— 质量词不会再漏给它`);
	}
	ok(PROMPT_QUALITY_NOTE.includes("masterpiece、high quality"), "⑬ 那一份质量词句里就是 masterpiece、high quality（⑫ 的 0 命中钉因此是真门，不是删干净）");
}

console.log(`verify-description-regression-pins: ${checks} 项检查，失败 ${failed} 项`);
process.exit(failed > 0 ? 1 : 0);
