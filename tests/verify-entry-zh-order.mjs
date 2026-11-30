/* verify-entry-zh-order.mjs —— 「条目级中文透传 + 列表顺序＝自动选型优先级」的服务端契约套件。
 *
 * 重建说明 (t4): 原 tmp/verify-entry-zh-order.mjs(13 断言) 被插件启动的 rmSync(TMP_ROOT) 洗掉
 * (index.js apply() → rmSync(TMP_ROOT))，按「测试一律放 tests/」的规矩重建，覆盖面不降。
 *
 * 与旧套件同样的四层：
 *   1) settings 层：sanitizeZhMap / parsePatch 的 400 文案与 null 清空 / applyPatch 整表替换且不动
 *      legacy kind 键 / readStored 保留显式 false 行 / entryPassthroughFlag 的判定口径（0.8.1 需求 2.2：
 *      条目表权威，整表缺失才回退 legacy kind 键）/
 *      view().effective.passthroughZh 恒对象 / 懒读 resolver（面板 POST 立刻对模型生效）；
 *   2) store 层：显式 order 持久、updateMeta 改写 order、order 非法抛错、index.json 重写丢弃
 *      旧的顶层 profileOrder 残留（yaml 层已移除，store 是唯一注册表）；
 *   3) pick 层：candidatesFor(store, kind) 两参 store-only、点名命中、未点名取最小 order、未命中抛错；
 *   4) index 层（模型可见文案）：workflowsCatalogSection 的 ★1＝最小 order、passthroughZhSection
 *      逐条目行＋legacy seam 兼容、passthroughZhNote 四态、drawSummary 的行结构与交付纪律＋zh note。
 * 全部跑在 mkdtemp 的隔离副本上，绝不碰用户的 settings.json 与 store/。
 * 运行: node tests/verify-entry-zh-order.mjs → 末行 ALL PASS
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ZH_MAP_KEY, createSettingsStore, entryPassthroughFlag, sanitizeZhMap } from "../lib/settings.js";
import { DEFAULT_ORDER_BASE, ORDER_STEP, WorkflowValidationError, createWorkflowStore } from "../lib/workflows.js";
import { candidatesFor, pickWorkflow } from "../lib/pick.js";
import { drawSummary, passthroughZhNote, passthroughZhSection, seedsReceiptLine, workflowsCatalogSection } from "../index.js";

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)},实得 ${JSON.stringify(actual)}`);
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)},实得 ${JSON.stringify(actual)}`);
const throwsWith = (fn, needles, what) => {
	assertions += 1;
	let error = null;
	try {
		fn();
	} catch (caught) {
		error = caught;
	}
	if (!(error instanceof Error)) {
		failed += 1;
		console.error(`FAIL: ${what} —— 没抛出 Error（实得 ${String(error)}）`);
		return null;
	}
	for (const needle of needles) {
		assertions += 1;
		if (!String(error.message).includes(needle)) {
			failed += 1;
			console.error(`FAIL: ${what} —— 错误文案缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(error.message)}`);
		}
	}
	return error;
};

const settingsDir = mkdtempSync(join(tmpdir(), "dsh-zh-order-settings-"));
const storeDir = mkdtempSync(join(tmpdir(), "dsh-zh-order-store-"));

try {
	/* ---------------- 1) settings 层 ---------------------------------------- */
	const settings = createSettingsStore(settingsDir, { log: { warn: () => {}, info: () => {}, error: () => {} } });

	eq(sanitizeZhMap(null), null, "sanitizeZhMap(null) → null（传 null 表示清空整表）");
	eqJson(sanitizeZhMap({ "qwen2.1": true, ghost: false }), { "qwen2.1": true, ghost: false }, "sanitizeZhMap 保留 true 与显式 false 两种行");
	eq(sanitizeZhMap(["a"]), null, "sanitizeZhMap 拒绝数组");
	eq(sanitizeZhMap("yes"), null, "sanitizeZhMap 拒绝标量");
	eq(sanitizeZhMap({ a: true, b: "on" }), null, "sanitizeZhMap 拒绝非布尔行（整表不接受半脏）");
	eq(sanitizeZhMap({ "": true }), null, "sanitizeZhMap 拒绝空条目名");
	eqJson(sanitizeZhMap({}), {}, "sanitizeZhMap 接受空对象（清空后的形状）");

	eqJson(settings.view({}).effective[ZH_MAP_KEY], {}, "view().effective.passthroughZh 缺省是 {}（面板据此渲染全关，不会见到 undefined）");

	const parsed = settings.parsePatch({ [ZH_MAP_KEY]: { "qwen2.1": true, legacy: false, other: true } });
	settings.applyPatch(parsed);
	eqJson(settings.readStored()[ZH_MAP_KEY], { "qwen2.1": true, legacy: false, other: true }, "applyPatch 写入整表（显式 false 行也留档）");
	eqJson(settings.view({}).effective[ZH_MAP_KEY], { "qwen2.1": true, legacy: false, other: true }, "GET 信封把整表回给面板（含 false 行）");

	eqJson(settings.parsePatch({ [ZH_MAP_KEY]: null })[ZH_MAP_KEY], null, "parsePatch 接受 null＝清空整表的指令");
	settings.applyPatch(settings.parsePatch({ imagePassthroughZh: true }));
	eqJson(settings.readStored()[ZH_MAP_KEY], { "qwen2.1": true, legacy: false, other: true }, "写 legacy kind 键不会顺手动条目级整表（两层各自独立）");
	eq(settings.readStored().imagePassthroughZh, true, "legacy kind 键仍可读（回退层没拆）");
	settings.applyPatch(settings.parsePatch({ [ZH_MAP_KEY]: { only: true } }));
	eqJson(settings.readStored()[ZH_MAP_KEY], { only: true }, "applyPatch 是整表替换（旧行不会被 merge 保留）");
	settings.applyPatch(settings.parsePatch({ [ZH_MAP_KEY]: null }));
	eq(settings.readStored()[ZH_MAP_KEY], undefined, "parsePatch(null) → applyPatch 把整表删掉（回到「没有任何条目级行」）");
	eqJson(settings.view({}).effective[ZH_MAP_KEY], {}, "整表被清空后 effective.passthroughZh 又回到 {}");
	throwsWith(() => settings.parsePatch({ [ZH_MAP_KEY]: "nope" }), ["passthroughZh 必须是工作流名→true/false 的对象", "传 null 清空整表"], "非法 passthroughZh → 面板看到 400 文案（并告知 null 的用法）");
	throwsWith(() => settings.parsePatch({ [ZH_MAP_KEY]: { a: "yes" } }), ["passthroughZh 必须是工作流名→true/false 的对象"], "非布尔行同样 400（不让面板写进半坏状态）");

	/* 判定口径（0.8.1 需求 2.2 起）：整表存在（含空表）⇒ 表说了算，没有行就是关；整表缺失/形状不可信 ⇒ 回退 legacy kind 键；两层都没有 ⇒ false */
	const legacyStored = { imagePassthroughZh: true, editPassthroughZh: false };
	eq(entryPassthroughFlag({}, "any", "image"), false, "回退链①：既无条目行也无 legacy 键 → 关");
	eq(entryPassthroughFlag(legacyStored, "any", "image"), true, "回退链②：条目行缺失时用 legacy imagePassthroughZh=true");
	eq(entryPassthroughFlag(legacyStored, "any", "edit"), false, "回退链③：legacy 显式 false → 关");
	eq(entryPassthroughFlag({ ...legacyStored, [ZH_MAP_KEY]: { pick: false } }, "pick", "image"), false, "回退链④：条目行 false 压过 legacy true（用户可以在面板单独关掉某个条目）");
	eq(entryPassthroughFlag({ ...legacyStored, [ZH_MAP_KEY]: { pick: true } }, "pick", "edit"), true, "回退链⑤：条目行 true 压过 legacy false");
	eq(entryPassthroughFlag(legacyStored, "any", "unknown-kind"), false, "未知 kind → 关（不因为拼串意外为真）");
	/* 0.8.1 需求 2.2 新增：整表存在时表就是权威 —— 上面②③那种 legacy 抬升只在整表缺失时成立 */
	eq(entryPassthroughFlag({ ...legacyStored, [ZH_MAP_KEY]: { pick: true } }, "other", "image"), false, "回退链⑥(0.8.1)：有表但没给 other 行 → 关，legacy imagePassthroughZh=true 不再抬");
	eq(entryPassthroughFlag({ ...legacyStored, [ZH_MAP_KEY]: {} }, "any", "image"), false, "回退链⑦(0.8.1)：空表也算有表 → 全关（面板清空整表后后端不再凭空点亮）");

	/* 懒读 resolver：面板 POST 之后不需要重载插件就能看到新状态 */
	const lazy = createSettingsStore(mkdtempSync(join(tmpdir(), "dsh-zh-lazy-")), { log: { warn: () => {}, info: () => {}, error: () => {} } });
	eqJson(lazy.resolvePassthroughZhMap(), {}, "懒读 resolver：空表 → {}");
	lazy.applyPatch(lazy.parsePatch({ [ZH_MAP_KEY]: { alpha: true, beta: false } }));
	eqJson(lazy.resolvePassthroughZhMap(), { alpha: true, beta: false }, "懒读 resolver：POST 后立刻读到新整表（无需 reload 插件）");
	eq(lazy.resolvePassthroughEntryFlag("alpha", "image"), true, "懒读 resolver：单条目解析 on");
	eq(lazy.resolvePassthroughEntryFlag("beta", "image"), false, "懒读 resolver：单条目解析 off（显式 false 行）");
	eq(lazy.resolvePassthroughEntryFlag("ghost", "image"), false, "懒读 resolver：没写过的条目 → off");

	/* ---------------- 2) store 层（order 是选型顺序的唯一真相） ------------------ */
	const wfStore = createWorkflowStore(storeDir, { log: { warn: () => {}, info: () => {}, error: () => {} } });
	const graph = (label) => ({ 1: { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: `${label}.safetensors` } }, 2: { class_type: "CLIPLoader", inputs: { clip_name: `${label}.safetensors` } } });
	const savedLate = wfStore.save({ name: "late", kind: "image", graph: graph("late"), order: 1500, tags: ["cartoon", "cn"] });
	const savedFirst = wfStore.save({ name: "first", kind: "image", graph: graph("first"), order: 1000 });
	eq(savedLate.order, 1500, "save 显式 order 落档（面板 ↑/↓ 与 yaml 迁移都靠这一层）");
	eq(savedFirst.order, 1000, "另一条目按各自 order 落档");
	eqJson(wfStore.list().map((entry) => entry.name), ["first", "late"], "list() 按 order 升序（不是保存时间顺序）");
	wfStore.updateMeta("late", { order: 900 });
	eq(wfStore.get("late").order, 900, "updateMeta 改写 order（POST /comfyui/workflows/order 走的就是这条）");
	eqJson(wfStore.list().map((entry) => entry.name), ["late", "first"], "改写 order 后列表顺序随之翻转（自动选型的默认条目换了）");
	throwsWith(() => wfStore.save({ name: "broken", kind: "image", graph: graph("broken"), order: Number.NaN }), ["order must be a finite number"], "order 非有限数 → WorkflowValidationError");
	ok(savedLate instanceof Object, "save 返回记录对象");
	throwsWith(() => wfStore.updateMeta("late", { order: "12" }), ["order must be a finite number"], "updateMeta 同样拒绝非数 order");
	eq(wfStore.save({ name: "plain", kind: "image", graph: graph("plain") }).order >= DEFAULT_ORDER_BASE, true, "没写 order 的条目落在 DEFAULT_ORDER_BASE 之后（不与手排 order 抢位）");
	const beforeTags = wfStore.save({ name: "late", kind: "image", graph: graph("late-v2") }).tags;
	eqJson(beforeTags, ["cartoon", "cn"], "重新保存 graph 不会清掉已存的 tags（order/tags 随 save 保留）");

	/* 旧 yaml 时代残留的顶层 profileOrder 键：下次 writeIndex 时被丢弃 */
	const indexPath = join(storeDir, "index.json");
	const indexed = JSON.parse(readFileSync(indexPath, "utf8"));
	indexed.profileOrder = { ghost: 1000 };
	writeFileSync(indexPath, `${JSON.stringify(indexed, null, 2)}\n`, "utf8");
	wfStore.updateMeta("first", { order: 1200 });
	const rewritten = JSON.parse(readFileSync(indexPath, "utf8"));
	ok(rewritten.profileOrder === undefined, "index.json 重写时丢弃旧的顶层 profileOrder 残留（store-only 之后没有第二套顺序）");
	ok(rewritten.entries && rewritten.entries.first && rewritten.entries.late, "丢残留的同时保住全部条目");
	eq(wfStore.list().find((entry) => entry.name === "first").order, 1200, "重写后 order 仍是面板写进去的值");

	/* ---------------- 3) pick 层 --------------------------------------------- */
	eqJson(candidatesFor(wfStore, "image").map((row) => [row.name, row.source, typeof row.order]), [["late", "store", "number"], ["plain", "store", "number"], ["first", "store", "number"]], "candidatesFor(store, kind)：两参、store-only、每行都带 order（first 已被 updateMeta 排到最后）");
	eq(candidatesFor(wfStore, "video").length, 0, "没有该 kind 的条目 → 空数组（不编造候选）");
	eq(pickWorkflow({}, "image", "first", "随便画点什么", wfStore).name, "first", "点名 workflow → 命中被点名的条目（即使它不是最小 order）");
	eq(pickWorkflow({}, "image", "", "画一只猫", wfStore).name, "late", "未点名也未命中 → 取最小 order 的条目（面板第 1 位＝默认条目）");
	eq(pickWorkflow({}, "image", "", "我想要 cartoon 风格", wfStore).name, "late", "prompt 里含条目 tag 也不改选择：这里 ★（最小 order）恰好就是带 tag 的 late，结果不变（0.8.1 需求 2.3 已删除 tag 命中）");
	/* 上一条不具判别力（tag 恰好在 ★ 上），所以补一条会红的：把带 tag 的 late 挪出 ★ 位，
	   命中它 tag 的提示词也绝不许把它抬回来 —— 这条红了就说明 tag 匹配又被接回去了。 */
	wfStore.updateMeta("late", { order: 9000 });
	eq(pickWorkflow({}, "image", "", "我想要 cartoon 风格", wfStore).name, "plain", "tag 挂在非 ★ 条目上时也不改选择：未点名一律走最小 order 的 ★（plain）");
	eq(pickWorkflow({}, "image", "", "我想要 cartoon 风格", wfStore).pickVia, "default", "未点名的选型标 pickVia=default（tag 档不再产生，回执也就不会念「按 tag 选的」）");
	wfStore.updateMeta("late", { order: 900 }); // 复原到 §2 末的面板位置（late=900 才是 ★），否则 §4 的目录断言会被这里牵连
	eq(pickWorkflow({}, "image", "late", "", wfStore).source, "store", "pick 结果标 source=store（面板与模型都只看到 store 条目）");
	throwsWith(() => pickWorkflow({}, "image", "does-not-exist", "", wfStore), ['no stored workflow named "does-not-exist"'], "点名不存在的条目 → 抛错并列出可用条目");
	throwsWith(() => pickWorkflow({}, "video", "late", "", wfStore), ["kind=image", "kind=video"], "点名条目 kind 不符 → 抛错（不能拿 image 条目跑 video 工具）");
	throwsWith(() => pickWorkflow({}, "video", "", "", wfStore), ['no stored workflow of kind "video"'], "该 kind 没有任何条目 → 抛错（提示去面板保存）");

	/* ---------------- 4) index 层：模型看到的目录与说明 ------------------------- */
	const catalog = workflowsCatalogSection(wfStore, {});
	ok(catalog.includes('★1. "late"'), "目录里 ★1 ＝ 当前最小 order 的条目（不是插入顺序）");
	ok(catalog.includes("(tags: cartoon,cn)"), "目录把 tags 透给模型（0.8.1 起 tags 只是给模型读的元数据，不再参与插件的自动命中）");
	ok(catalog.includes('[stored]'), "目录标明条目来源是 stored");
	ok(catalog.includes("an omitted `workflow` always runs that kind's ★ entry"), "目录告诉模型：不点名就跑该 kind 的 ★（没有 tag/名字兜底匹配这回事）");
	ok(!catalog.includes("read the tags first"), "目录不再教「先看 tags，语义相符就得点名」—— 那套按用户要求整条舍弃了");
	ok(catalog.includes("comfy_generate (kind=image)"), "目录按 kind 分行并给出对应工具名");
	const emptyStore = createWorkflowStore(mkdtempSync(join(tmpdir(), "dsh-zh-order-empty-")), { log: { warn: () => {}, info: () => {}, error: () => {} } });
	eq(workflowsCatalogSection(emptyStore, {}), "", "空目录 → 空串（这一段整段不进 system prompt）");

	const zhSettings = createSettingsStore(mkdtempSync(join(tmpdir(), "dsh-zh-section-")), { log: { warn: () => {}, info: () => {}, error: () => {} } });
	zhSettings.applyPatch(zhSettings.parsePatch({ [ZH_MAP_KEY]: { late: true, first: false } }));
	const section = passthroughZhSection(zhSettings, (kind) => (kind === "image" ? candidatesFor(wfStore, "image") : []));
	ok(section.includes('PASSTHROUGH(entry "late" via comfy_generate)'), "透传段逐条目出行：勾上的条目才有这一行");
	ok(!section.includes('entry "first"'), "没勾上的条目不出行（模型不会被要求逐字透传）");
	ok(section.includes("entry-level switch"), "段首文案说明这是条目级开关");
	eq(passthroughZhSection(zhSettings, () => []), "", "没有任何条目勾上 → 空串（整段不进 prompt）");
	const seamSection = passthroughZhSection({ resolvePassthroughZh: () => ({ imagePassthroughZh: true }) }, (kind) => (kind === "image" ? candidatesFor(wfStore, "image") : []));
	ok(seamSection.includes('PASSTHROUGH(entry "late" via comfy_generate)'), "老接缝（只有 legacy kind map）仍能用：kind 级开 → 该 kind 条目出行");
	eq(passthroughZhSection({ resolvePassthroughZh: () => ({ imagePassthroughZh: false }) }, (kind) => (kind === "image" ? candidatesFor(wfStore, "image") : [])), "", "老接缝里 kind 级关 → 空串");

	/* 0.8.1 需求 2.2 新增：表里只给 late 一行（first/plain 连行都没有）+ legacy image 旗标 true ⇒ 段里只出 late 一行 */
	const missingRowSettings = createSettingsStore(mkdtempSync(join(tmpdir(), "dsh-zh-missing-row-")), { log: { warn: () => {}, info: () => {}, error: () => {} } });
	missingRowSettings.applyPatch(missingRowSettings.parsePatch({ imagePassthroughZh: true, [ZH_MAP_KEY]: { late: true } }));
	const missingRowSection = passthroughZhSection(missingRowSettings, (kind) => (kind === "image" ? candidatesFor(wfStore, "image") : []));
	eq(missingRowSection.split("\n").filter((l) => l.startsWith("PASSTHROUGH(")).length, 1, "0.8.1：段里只出有 true 行的那一条（first/plain 没有行 ⇒ 不被 legacy imagePassthroughZh 抬进模型可见段）");
	ok(!missingRowSection.includes('entry "plain"'), "0.8.1：面板里从没勾过的条目（表里连行都没有）不进模型可见段");
	eq(passthroughZhNote(missingRowSettings, "plain", "image"), "", "0.8.1：同一口径下回执 note 也是空串（模型/面板/回执三处同源）");

	eq(passthroughZhNote(zhSettings, "late", ""), "", "note：kind 为空 → 空串");
	eq(passthroughZhNote(zhSettings, "late", "bogus-kind"), "", "note：未知 kind → 空串（拼串不会误开）");
	eq(passthroughZhNote(zhSettings, "first", "image"), "", "note：该条目关着 → 空串");
	eq(passthroughZhNote(zhSettings, "late", "image"), ' zh-passthrough: entry "late"=on — keep user Chinese prompt text verbatim this call', "note：该条目开着 → 带前导空格的短句（接在散文后不粘连）");

	const receipt = drawSummary({ workflow: "late", kind: "image", files: ["tmp/s/image/a.png", "tmp/s/image/b.png"], fileSeeds: [7, 7], attempts: 1, draws: 1, failures: [], attachments: [] }, wfStore, zhSettings);
	const receiptLines = receipt.split("\n");
	eq(receiptLines.length, 3, "回执是三行：Saved: 行 / Seeds: 行 / 散文行（客户端按最后一条 Saved: 锚点取路径）");
	eq(receiptLines[0], 'ComfyUI workflow "late" (image) finished. Saved: tmp/s/image/a.png, tmp/s/image/b.png', "第 0 行 Saved: 逐字形状（画廊锚点）");
	eq(receiptLines[1], "Seeds: 7, 7", "第 1 行 Seeds: 与产物 1:1 对齐");
	ok(receiptLines[2].includes("产物已由插件自动交付进对话"), "第 2 行起含交付纪律（不要 present、不要重复交付）");
	ok(receiptLines[2].includes('zh-passthrough: entry "late"=on'), "第 2 行起带当前条目的 zh 状态");
	ok(/\.png$/.test(receiptLines[0]), "Saved: 行以最后一个路径结尾（画廊锚点不被散文污染）");
	eq(seedsReceiptLine({ files: ["a.png"], fileSeeds: [null] }), "Seeds: ?", "seed 未知 → 出 ?（保住与 Saved: 的列对齐）");
	eq(seedsReceiptLine({ files: [], fileSeeds: [] }), "", "没有产物 → 不出 Seeds: 行（没东西可配对）");

	console.log(`verify-entry-zh-order: ${assertions} assertions, ${failed} failed`);
	if (failed > 0) process.exit(1);
	console.log("ALL PASS — 条目级中文透传 + 列表顺序契约（settings / store / pick / index 四层）");
} finally {
	rmSync(settingsDir, { recursive: true, force: true });
	rmSync(storeDir, { recursive: true, force: true });
}
