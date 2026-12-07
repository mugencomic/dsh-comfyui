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
const C2_NEEDLE = "refused before anything is queued";
ok(countOf(IDX_SRC, C2_NEEDLE) === 1, `C2「超限在入队前被拒」时机短语在 index.js 里恰好一处 —— 期望 1,实得 ${countOf(IDX_SRC, C2_NEEDLE)}`);

console.log(`verify-description-regression-pins: ${checks} 项检查，失败 ${failed} 项`);
process.exit(failed > 0 ? 1 : 0);
