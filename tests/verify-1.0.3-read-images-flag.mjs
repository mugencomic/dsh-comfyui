#!/usr/bin/env node
/* verify-1.0.3-read-images-flag —— 1.0.3 需求⑥（t4 服务端）：「允许大模型读取生成图片」布尔链 + 回执提醒。
   契约（docs/1.0.3-recon.md §6 / 卡面 acceptance）：
     · 新键 allowReadImages 默认 true（照 saveCopies 布尔链，但 resolver 反写 !==false）；
       readStored 只收真布尔、脏值丢；parsePatch 非布尔拒（文案点名默认 true）、null 清覆盖回默认；
       view.effective.allowReadImages 恒真布尔、source provenance 含它；knownStoredSettingKeys 含它（导出导入）。
     · 关闭时四项图片工具（image/edit/outpaint/inpaint）回执末尾追加一句提醒；开启（默认）恒空串 ⇒ 老回执逐字节不变。
       只关模型自己 read_image 这条通道，产物照常交付（内联附件 / Saved: 路径不动）。video/upscale/tts 不附加。
     · inpaint 回执另带一句 compare_image_present 邀请（需求④配套）。
   跑法：node tests/verify-1.0.3-read-images-flag.mjs（离线，temp bundle dir，不写真机 store/settings）。 */
import { readImagesOffNote, inpaintCompareHintNote } from "../index.js";
import { createSettingsStore, knownStoredSettingKeys, SettingsValidationError } from "../lib/settings.js";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const IDX = readFileSync(join(ROOT, "index.js"), "utf8");
const OFF_SENTENCE = "（设置「允许大模型读取生成图片」已关闭）不要再对这一发的产物调用 read_image；要看像素请让用户在对话里说。";
const PARSE_ERR = "allowReadImages（允许大模型读取生成图片）只能是 true 或 false，传 null 恢复默认（true）";

let pass = 0;
let fail = 0;
const ok = (cond, what) => { pass += 1; if (cond !== true) { fail += 1; console.log(`FAIL: ${what}`); } };
const eq = (got, want, what) => ok(JSON.stringify(got) === JSON.stringify(want), `${what}（期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}）`);

const bundle = mkdtempSync(join(tmpdir(), "dsh-readflag-"));
const log = { warn: () => {}, info: () => {}, error: () => {} };
const store = createSettingsStore(bundle, { log });

/* ---------------- §1 布尔链：默认 true / 设值 / null 清 / 脏值丢 ---------------- */
eq(store.resolveAllowReadImages(), true, "§1 未设 ⇒ 默认 true（反写 !==false）");
eq(store.view({}).effective.allowReadImages, true, "§1 view.effective 默认 true（真布尔，非 undefined）");
eq(store.view({}).source, "config", "§1 未设 ⇒ provenance=config");

store.applyPatch({ allowReadImages: false });
eq(store.resolveAllowReadImages(), false, "§1 设 false ⇒ resolver false");
eq(store.view({}).effective.allowReadImages, false, "§1 view.effective false");
eq(store.view({}).source, "storage", "§1 设过 ⇒ provenance=storage");
eq(store.readStored().allowReadImages, false, "§1 readStored 回显 false");

store.applyPatch({ allowReadImages: true });
eq(store.resolveAllowReadImages(), true, "§1 设 true ⇒ resolver true");

store.applyPatch({ allowReadImages: null });
eq(store.resolveAllowReadImages(), true, "§1 null 清覆盖 ⇒ 回默认 true");
eq(store.readStored().allowReadImages, undefined, "§1 null 清后 readStored 无此键");

/* parsePatch 校验 */
eq(store.parsePatch({ allowReadImages: false }).allowReadImages, false, "§1 parsePatch false 放行");
eq(store.parsePatch({ allowReadImages: true }).allowReadImages, true, "§1 parsePatch true 放行");
eq(store.parsePatch({ allowReadImages: null }).allowReadImages, null, "§1 parsePatch null ⇒ patch null（清覆盖）");
for (const bad of ["yes", 1, 0, "false", {}, []]) {
	let err = null;
	try { store.parsePatch({ allowReadImages: bad }); } catch (e) { err = e; }
	ok(err instanceof SettingsValidationError, `§1 parsePatch 非布尔 ${JSON.stringify(bad)} 拒（SettingsValidationError）`);
	ok(err && err.message.includes(PARSE_ERR), `§1 拒文案点名默认 true（实得：${err ? err.message : "无"}）`);
}

/* 脏值丢：直接写一个非布尔进 settings.json，readStored 应丢掉 ⇒ 回默认 true */
writeFileSync(store.filePath, JSON.stringify({ allowReadImages: "banana" }), "utf8");
eq(store.readStored().allowReadImages, undefined, "§1 脏值（字符串）readStored 丢掉");
eq(store.resolveAllowReadImages(), true, "§1 脏值丢后回默认 true");
writeFileSync(store.filePath, JSON.stringify({ allowReadImages: 1 }), "utf8");
eq(store.readStored().allowReadImages, undefined, "§1 脏值（数字 1）readStored 丢掉");
rmSync(store.filePath, { force: true });

/* 导出导入键集合 */
ok(knownStoredSettingKeys().includes("allowReadImages"), "§1 knownStoredSettingKeys 含 allowReadImages（随导出导入）");

/* ---------------- §2 readImagesOffNote：四 kind × 开关 ---------------- */
const offStore = { resolveAllowReadImages: () => false };
const onStore = { resolveAllowReadImages: () => true };
for (const kind of ["image", "edit", "outpaint", "inpaint"]) {
	eq(readImagesOffNote(offStore, kind), OFF_SENTENCE, `§2 ${kind} 关闭 ⇒ 提醒句逐字`);
	eq(readImagesOffNote(onStore, kind), "", `§2 ${kind} 开启 ⇒ 空串（老回执不变）`);
}
for (const kind of ["video", "upscale", "tts", ""]) {
	eq(readImagesOffNote(offStore, kind), "", `§2 ${kind || "(空)"} 即使关闭也不附加（非四项图片工具）`);
}
eq(readImagesOffNote({}, "image"), "", "§2 store 无 resolver（旧桩）⇒ 空串");
eq(readImagesOffNote(null, "image"), "", "§2 store=null ⇒ 空串");
/* 真 store：默认开启 ⇒ 空；设 false ⇒ 句 */
eq(readImagesOffNote(store, "image"), "", "§2 真 store 默认（true）⇒ 空串");
store.applyPatch({ allowReadImages: false });
eq(readImagesOffNote(store, "inpaint"), OFF_SENTENCE, "§2 真 store 设 false ⇒ 提醒句");
store.applyPatch({ allowReadImages: null });

/* ---------------- §3 inpaintCompareHintNote ---------------- */
const hint = inpaintCompareHintNote({ kind: "inpaint" });
ok(hint.includes("compare_image_present"), "§3 inpaint ⇒ 邀请句含 compare_image_present");
ok(hint.includes("imageA") && hint.includes("imageB"), "§3 邀请句点名 imageA / imageB");
eq(inpaintCompareHintNote({ kind: "image" }), "", "§3 非 inpaint ⇒ 空串");
eq(inpaintCompareHintNote({ kind: "video" }), "", "§3 video ⇒ 空串");
eq(inpaintCompareHintNote(null), "", "§3 null ⇒ 空串");
eq(inpaintCompareHintNote("x"), "", "§3 非对象 ⇒ 空串");

/* ---------------- §4 extras 接线 + Config zod（静态源码钉） ---------------- */
ok(IDX.includes("inpaintCompareHintNote(value), readImagesOffNote(settingsStore, value.kind)"), "§4 extras 末尾追加这两枚（前缀钉不变）");
const extrasTail = IDX.indexOf("inpaintCompareHintNote(value), readImagesOffNote(settingsStore, value.kind)");
const imgRefFact = IDX.lastIndexOf("imageRefFactNote(value)", extrasTail);
ok(imgRefFact > 0 && imgRefFact < extrasTail, "§4 这两枚挂在 imageRefFactNote(value) 之后（extras 末尾）");
ok(/allowReadImages:\s*z\s*\.boolean\(\)\s*\.default\(true\)/.test(IDX), "§4 Config zod allowReadImages: z.boolean().default(true)");

rmSync(bundle, { recursive: true, force: true });
console.log(fail === 0 ? `ALL PASS（${pass} assertions）` : `${fail} FAILED / ${pass} checks`);
process.exit(fail === 0 ? 0 : 1);