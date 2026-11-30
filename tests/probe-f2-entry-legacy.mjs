// F2 probe (captain): named entry + legacy kind flag, no map row.
// 0.8.1 需求 2.2 更新：这条探针原来记录的正是缺陷本身 —— 整表存在但没有该条目行时，legacy 的
// imagePassthroughZh:true 会把面板里从没勾过的条目点亮（真机 image_minimax_h3_image_t2i /
// image_minimax_h3_image_edit 就是这样被对外宣布成中文透传的）。现在口径是「条目表权威」：
// 有表（含空表）⇒ 没有行就是关；只有整表缺失或表形状不可信（0.7.2 老文件）才回退 kind 布尔。
// 原来的 print 一条不减（它们就是缺陷的历史记录），末尾补上能判红/绿的断言，把新口径钉住。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSettingsStore } from "../lib/settings.js";
import { passthroughZhNote } from "../index.js";

let checks = 0;
let failed = 0;
const eq = (actual, expected, what) => {
	checks += 1;
	if (!Object.is(actual, expected)) {
		failed += 1;
		console.error(`FAIL: ${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
	}
};
const ok = (cond, what) => {
	checks += 1;
	if (cond !== true) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};

const dir = mkdtempSync(join(tmpdir(), "f2-probe-"));
try {
	const store = createSettingsStore(dir);
	store.applyPatch({ imagePassthroughZh: true });
	const view = store.view({});
	console.log("effective image flag:", view.effective.imagePassthroughZh);
	const named = passthroughZhNote(store, "qwen2.1", "image");
	console.log("named entry note:", JSON.stringify(named));
	const auto = passthroughZhNote(store, "", "image");
	console.log("auto (no name) note:", JSON.stringify(auto));
	// map row false must still override legacy true
	store.applyPatch({ passthroughZh: { "qwen2.1": false } });
	console.log("after map false:", JSON.stringify(passthroughZhNote(store, "qwen2.1", "image")));
	store.applyPatch({ passthroughZh: { "other": true } });
	console.log("map without name, legacy true:", JSON.stringify(passthroughZhNote(store, "qwen2.1", "image")));

	/* ---- 0.8.1 需求 2.2：把新口径钉成断言（上面三条 print 对应的正是这三档） ---- */
	eq(view.effective.imagePassthroughZh, true, "legacy kind 键本身仍是 true（本卡没有拆掉兼容层）");
	ok(named.includes('=on'), "整表缺失（0.7.2 老文件档）⇒ 仍按 legacy kind 布尔点亮：named note 非空");
	ok(auto.includes('=on'), "整表缺失时连空条目名也会出 note —— index.js 既有行为（kind 门只挡 kind，不挡空条目名），本卡不改，已上报队长");
	eq(passthroughZhNote(store, "qwen2.1", "image"), "", "表里显式 false 行压过 legacy true（原来就是绿的，保持）");
	ok(passthroughZhNote(store, "other", "image").includes('=on'), "表里 true 行点亮（条目档开关语义不变）");
	// 这一条就是缺陷翻转的那一档：表里只有别的条目 ⇒ 本条目没有行 ⇒ 关，legacy true 不再抬
	eq(passthroughZhNote(store, "qwen2.1", "image"), "", "0.8.1 需求 2.2：整表存在但没有该条目行 ⇒ 无 note（缺陷修复点；修复前返回带 =on 的句子，就是上面最后一条 print）");
	// 此刻整表就是上面 print 的 { other: true }：qwen2.1 与空条目名都没有行
	eq(passthroughZhNote(store, "", "image"), "", "0.8.1：有表时空条目名 ⇒ 无 note（表里没有 \"\" 行；整表存在时不再由 legacy 布尔拼出真值，旧的空名意外也一并堵住）");
	store.applyPatch(store.parsePatch({ passthroughZh: null }));
	ok(passthroughZhNote(store, "qwen2.1", "image").includes('=on'), "清空整表 ⇒ 回到 0.7.2 老文件档，重新按 legacy kind 布尔点亮（兼容层还在）");
	console.log(`probe-f2-entry-legacy: ${checks} checks, ${failed} failed`);
	if (failed > 0) process.exit(1);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
