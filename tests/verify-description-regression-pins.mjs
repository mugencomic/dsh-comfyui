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
*/

import { readFileSync } from "node:fs";
import { join } from "node:path";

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
const EMPTY_PREVIEW_NEEDLE = "PLACEHOLDER table with four pads at 0";
ok(countOf(IDX_SRC, EMPTY_PREVIEW_NEEDLE) === 1, `comfy_outpaint 的「空参照出空表占位」警示在 index.js 里恰好一处 —— 实得 ${countOf(IDX_SRC, EMPTY_PREVIEW_NEEDLE)}`);

console.log(`verify-description-regression-pins: ${checks} 项检查，失败 ${failed} 项`);
process.exit(failed > 0 ? 1 : 0);
