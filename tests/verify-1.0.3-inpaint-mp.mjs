#!/usr/bin/env node
/* 1.0.3 需求② —— 设置层：局部重绘的采样百万像素（inpaintMp）回归。
 * 契约来源：docs/1.0.3-recon.md §2。要点：
 *   · 新全局键 inpaintMp 走独立表 INPAINT_KEYS（绝不塞按位置绑的 SIZE_KEYS），窗口 0.5–4（MP_MIN..MP_MAX），缺省 1；
 *     进 FLAT_STORE_KEYS ⇒ 导出/导入自动带；POST 校验循环覆盖；GET effective + stored 都带；resolveInpaintMp 现读。
 *   · 条目级：kindAcceptsEntrySettings / kindTakesEntryMp 加 inpaint；globalMpSpec inpaint→INPAINT_KEYS[0]；
 *     条目 mp 窗口沿用 0.5–NODE_MP_MAX(16)；inpaint 不设抽数（count 显式拒）；未知 kind 报错文案含 inpaint。
 *   · 既有 image/edit/video/upscale 的 mp 语义不回归（outpaint 仍无 mp）。
 * 只写盘到 os.tmpdir() 的 mkdtemp 目录：仓库 settings.json 一个字节都不写。
 * 跑法：node tests/verify-1.0.3-inpaint-mp.mjs → 末行 ALL PASS。 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	INPAINT_KEYS,
	SettingsValidationError,
	createSettingsStore,
	effectiveEntrySettings,
	kindAcceptsEntrySettings,
	kindTakesEntryCount,
	kindTakesEntryMp,
	knownStoredSettingKeys,
	normalizeEntrySettings,
} from "../lib/settings.js";
import { MP_MIN, MP_MAX, NODE_MP_MAX } from "../lib/pixels.js";

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const has = (haystack, needle, what) => ok(String(haystack).includes(needle), `${what} —— 文案缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(haystack))}`);
const throws = (fn, needle, what) => {
	let message = null;
	try {
		fn();
	} catch (error) {
		message = error instanceof Error ? error.message : String(error);
		ok(error instanceof SettingsValidationError, `${what} —— 抛的是 SettingsValidationError`);
	}
	ok(message !== null, `${what} —— 应当抛错`);
	if (message !== null && needle !== null) has(message, needle, what);
};

const scratch = [];
const mkTemp = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratch.push(dir);
	return dir;
};
const noise = [];
const log = { warn: (line) => noise.push(String(line)), info: () => {}, error: (line) => noise.push(String(line)) };

/* ---------- 1. INPAINT_KEYS 表与 kind 门 ------------------------------------------ */

console.log("--- 1. INPAINT_KEYS 独立表 + kind 门回归 ---");
eq(INPAINT_KEYS.length, 1, "INPAINT_KEYS 只有一枚 inpaintMp");
eq(INPAINT_KEYS[0].key, "inpaintMp", "键名 inpaintMp");
eq(INPAINT_KEYS[0].min, MP_MIN, "窗口下限 = MP_MIN(0.5)");
eq(INPAINT_KEYS[0].max, MP_MAX, "窗口上限 = MP_MAX(4)");
eq(INPAINT_KEYS[0].fallback, 1, "缺省 1");
eq(INPAINT_KEYS[0].integer, false, "非整数键");
eq(MP_MIN, 0.5, "MP_MIN 仍是 0.5（既有尺没动）");
eq(MP_MAX, 4, "MP_MAX 仍是 4");

eq(kindAcceptsEntrySettings("inpaint"), true, "inpaint 接受条目级设置");
eq(kindTakesEntryMp("inpaint"), true, "inpaint 的 mp 有落点（1.0.3 反转）");
eq(kindTakesEntryCount("inpaint"), false, "inpaint 不设抽数");
// 既有 kind 的 mp 语义不回归
eq(kindTakesEntryMp("image"), true, "image mp 仍在");
eq(kindTakesEntryMp("edit"), true, "edit mp 仍在");
eq(kindTakesEntryMp("video"), true, "video mp 仍在");
eq(kindTakesEntryMp("upscale"), true, "upscale mp 仍在");
eq(kindTakesEntryMp("outpaint"), false, "outpaint 仍无 mp（不回归）");
eq(kindAcceptsEntrySettings("tts"), false, "tts 仍不接受条目级设置");
eq(kindTakesEntryCount("image"), true, "image 抽数仍在");
eq(kindTakesEntryCount("upscale"), false, "upscale 仍无抽数");

/* ---------- 2. normalizeEntrySettings：inpaint 的 mp/count 校验 -------------------- */

console.log("--- 2. normalizeEntrySettings（inpaint）---");
eq(normalizeEntrySettings(null, "inpaint"), null, "null ⇒ null（跟随全局）");
eq(normalizeEntrySettings(undefined, "inpaint"), null, "undefined ⇒ null");
const okEntry = normalizeEntrySettings({ perWorkflow: true, mp: 2 }, "inpaint");
eq(okEntry.mp, 2, "inpaint 条目 mp=2 收下");
eq(okEntry.perWorkflow, true, "perWorkflow:true");
eq(normalizeEntrySettings({ perWorkflow: true, mp: NODE_MP_MAX }, "inpaint").mp, NODE_MP_MAX, "条目 mp 上限 = NODE_MP_MAX(16)");
eq(normalizeEntrySettings({ perWorkflow: true, mp: MP_MIN }, "inpaint").mp, MP_MIN, "条目 mp 下限 = MP_MIN(0.5)");
throws(() => normalizeEntrySettings({ perWorkflow: true, mp: NODE_MP_MAX + 0.1 }, "inpaint"), "settings.mp", "条目 mp 越上限拒");
throws(() => normalizeEntrySettings({ perWorkflow: true, mp: 0.4 }, "inpaint"), "settings.mp", "条目 mp 越下限拒");
throws(() => normalizeEntrySettings({ perWorkflow: true, count: 3 }, "inpaint"), "不设抽数", "inpaint 条目带 count 显式拒");
throws(() => normalizeEntrySettings({ perWorkflow: false, mp: 2 }, "inpaint"), "perWorkflow:true", "没勾 perWorkflow 不能带 mp");
throws(() => normalizeEntrySettings({ perWorkflow: true, mp: 2 }, "bogus"), "inpaint", "未知 kind 报错文案含 inpaint");
// 既有 kind 不回归
eq(normalizeEntrySettings({ perWorkflow: true, mp: 2, count: 3 }, "image").count, 3, "image 条目 count 仍在");
throws(() => normalizeEntrySettings({ perWorkflow: true, count: 3 }, "upscale"), "不设抽数", "upscale 仍拒 count");

/* ---------- 3. effectiveEntrySettings：四级取值与 source --------------------------- */

console.log("--- 3. effectiveEntrySettings（inpaint 四级）---");
{
	const dir = mkTemp("dsh-103-mp-eff-");
	const store = createSettingsStore(dir, { log });
	// 全局存值 inpaintMp=2.5，条目无覆盖 ⇒ mp=2.5 source global
	store.applyPatch(store.parsePatch({ inpaintMp: 2.5 }));
	const globalEff = effectiveEntrySettings(store, {}, { kind: "inpaint" });
	eq(globalEff.mp, 2.5, "全局 inpaintMp=2.5 生效");
	eq(globalEff.source, "global", "无条目覆盖 ⇒ source global");
	eq(globalEff.count, null, "inpaint 无抽数 ⇒ count null");
	// 条目覆盖 mp=3 ⇒ 赢全局，source entry
	const entryEff = effectiveEntrySettings(store, {}, { kind: "inpaint", settings: { perWorkflow: true, mp: 3 } });
	eq(entryEff.mp, 3, "条目 mp=3 赢全局");
	eq(entryEff.source, "entry", "条目覆盖 ⇒ source entry");
	// 无 store ⇒ config 档；config.inpaintMp=1.5
	const cfgEff = effectiveEntrySettings(null, { inpaintMp: 1.5 }, { kind: "inpaint" });
	eq(cfgEff.mp, 1.5, "无 store 时 config.inpaintMp 生效");
	// 缺省 1
	const defEff = effectiveEntrySettings(null, {}, { kind: "inpaint" });
	eq(defEff.mp, 1, "无 store 无 config ⇒ 缺省 1");
	// 回归：image 条目用的是 imageMp，不是 inpaintMp
	store.applyPatch(store.parsePatch({ imageMp: 1.2 }));
	const imgEff = effectiveEntrySettings(store, {}, { kind: "image" });
	eq(imgEff.mp, 1.2, "image 仍用 imageMp（不被 inpaintMp 串味）");
	// 回归：upscale 用自己的窗口
	const upEff = effectiveEntrySettings(null, { upscaleMp: 8.2944 }, { kind: "upscale" });
	eq(upEff.mp, 8.2944, "upscale 仍用 upscaleMp（4K）");
	// 回归：outpaint 无 mp
	const outEff = effectiveEntrySettings(store, {}, { kind: "outpaint" });
	eq(outEff.mp, null, "outpaint 仍无 mp");
}

/* ---------- 4. store 往返：POST 校验 / GET 回显 / 清覆盖 / 脏值 --------------------- */

console.log("--- 4. createSettingsStore 往返（inpaintMp）---");
{
	const dir = mkTemp("dsh-103-mp-store-");
	const store = createSettingsStore(dir, { log });
	eq(typeof store.resolveInpaintMp, "function", "resolveInpaintMp 存在（effectiveEntrySettings 模板拼名要用）");
	eq(store.resolveInpaintMp(), 1, "无存值无 config ⇒ 缺省 1");
	eq(store.resolveInpaintMp(2), 2, "config 档 inpaintMp=2 生效");
	// POST 合法值
	const patch = store.parsePatch({ inpaintMp: 2.5 });
	eq(patch.inpaintMp, 2.5, "parsePatch 收下 2.5");
	store.applyPatch(patch);
	const view = store.view({});
	eq(view.effective.inpaintMp, 2.5, "GET effective.inpaintMp=2.5");
	eq(view.stored.inpaintMp, 2.5, "GET stored.inpaintMp=2.5");
	eq(view.source, "storage", "有存值 ⇒ source storage");
	eq(store.resolveInpaintMp(), 2.5, "POST 之后 resolveInpaintMp 现读新档");
	// 越窗硬拒（不夹）
	throws(() => store.parsePatch({ inpaintMp: 5 }), "inpaintMp", "越上限 5 拒");
	throws(() => store.parsePatch({ inpaintMp: 0.1 }), "inpaintMp", "越下限 0.1 拒");
	throws(() => store.parsePatch({ inpaintMp: "x" }), "inpaintMp", "非数值拒");
	// null 清覆盖 ⇒ 回缺省
	store.applyPatch(store.parsePatch({ inpaintMp: null }));
	eq(store.view({}).effective.inpaintMp, 1, "null 清覆盖 ⇒ 回缺省 1");
	eq(store.view({}).stored.inpaintMp, undefined, "清覆盖后 stored 无此键");
	// 导出/导入白名单带上 inpaintMp
	ok(knownStoredSettingKeys().includes("inpaintMp"), "knownStoredSettingKeys 含 inpaintMp（导出/导入自动带）");
}

/* ---------- 5. readStored 脏值丢掉（不夹） ---------------------------------------- */

console.log("--- 5. readStored 脏值丢掉 ---");
{
	const dir = mkTemp("dsh-103-mp-junk-");
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ inpaintMp: 99 }), "utf8");
	const store = createSettingsStore(dir, { log });
	eq(store.readStored().inpaintMp, undefined, "盘上 inpaintMp=99 越窗 ⇒ readStored 丢掉");
	eq(store.resolveInpaintMp(), 1, "脏值丢掉后回缺省 1");
}

for (const dir of scratch) {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		/* best effort */
	}
}

if (failed > 0) {
	console.error(`\n${failed} / ${assertions} assertions FAILED`);
	process.exit(1);
}
console.log(`\nALL PASS (${assertions} assertions)`);