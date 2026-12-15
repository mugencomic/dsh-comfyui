/* verify-entry-settings-runtime.mjs — 0.8.1 需求 2.4：条目级 mp/count 真正走到运行时（t1）
 *
 * 真机症状（用户报告）：store/index.json 里 image_minimax_h3_image_t2i 明明存着
 * settings {perWorkflow:true,mp:4,count:2}（面板那格是勾上的），跑出来却还是全局 0.6MP。
 * 根因不在解析器，而在选型那一跳：lib/pick.js 的 storedEntry() 只搬 name/kind/json/defaults/bindings/source
 * 六个字段，条目记录上的 settings 整层被丢掉 ⇒ lib/runtime.js:1769 的 entry 永远没有 settings ⇒
 * sizeDefaultsOf(:2010) 把 null 交给 effectiveEntrySettings ⇒ 条目档恒回退全局。
 * 既有套件（tests/verify-per-entry-settings.mjs §8）是把 store 元数据行【直接】喂给 effectiveEntrySettings
 * 与那两个步骤的，从没经过 pickWorkflow，所以这个断链没人钉住 —— 本套件钉的就是「选中的条目」这一段。
 *
 * 全程离线：写盘只进 os.tmpdir() 的 mkdtemp；store/、tmp/、sessions/、settings.json 一个字节都不改；
 * 不连 ComfyUI。对真机 store 的读取是只读的（不调 applyPatch，不改 index.json）。
 *
 * 盯的八件事：
 *  §1 pickWorkflow 显式点名那条路：条目自己的 settings 原样带出（真机三条条目：t2i 激活档、edit 激活档、krea2-t2i 未存档；
 *    具体 mp/count/order/tags 一律从 store/index.json 现读，见下面 RAW 块 —— 用户面板随时可改这些值，写死就会假红）。
 *     tags/order 一并带出，json/defaults/bindings/source 等既有字段一个不少，graph 仍可解析。
 *  §2 另外三条选型分支（name / tag / default 兜底）同样带 settings —— 修的是它们共用的 storedEntry，
 *     不是只补 requested 那条；pickVia 标记（F-37）不被新字段顶掉 —— 0.8.1 需求 2.3 之后 pickVia
 *     只剩 requested / name / default 三档，pickTag 键整体不再产生（tag 自动命中已删除）。
 *  §3 被选中的条目喂进 effectiveEntrySettings：勾了的条目 source:"entry" 且 mp/count 就是条目值；
 *     没勾的条目（settings:null）仍走全局解析链（settings.json > profile config）。
 *  §4 真机条目走真机步骤 size-context → stop-gate → selector-inject：注入 ResolutionSelector 的是
 *     条目自己的 4MP，不是全局 0.9MP；把同一份条目的 settings 抹掉，注入的就回到全局值 —— 证明上一句
 *     不是夹具巧合，而是 settings 这一层决定的。对齐步长 multiple 仍是全局（条目档只管 mp/count）。
 *  §5 没有 ResolutionSelector 的条目走 size-defaults 步：派生宽高跟着条目 mp（edit 条目 2.5MP），
 *     抹掉 settings 就回到全局 editMp 的宽高。
 *  §6 video：条目级 mp 同样注入（真机 minimax-h3-video 没存 settings，所以这条用临时 store 夹具）；
 *     video 的抽卡数恒 1，条目存了也不作数（0.7.1 口径，不许被这次修复顺手改动）。
 *  §7 抽卡数那一跳走真机 resolveDrawCount：条目 count 压过全局 imageCount/editCount，显式参数仍压过条目。
 *  §8 回归：没存 settings 的条目读回来是 null（不是 undefined、也不是 {}），条目级不激活时全局值逐字不变；
 *     perWorkflow:false 的条目不抬任何一档。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createSettingsStore, effectiveEntrySettings, VIDEO_DRAW_COUNT } from "../lib/settings.js";
import { createWorkflowStore } from "../lib/workflows.js";
/* 0.9.5 t21：这一整套的「条目档 / tags / order」期望值都是【从盘上现读】的，原来读工作区活 store/。
   store/ 是运行副本：用户在面板勾一下 perWorkflow、或重命名一次条目，这里就红（t10 全量回归里
   「前置：真机 edit 条目至少有一个 tag」那条红就是它）。盘改成 tests/fixtures/0.9.5-bundled-data 的
   冻结出厂夹具：期望值仍从盘上读、断言一条不动，只是那份盘不再跟着用户的 ComfyUI 面板漂。 */
import { FIXTURE_STORE_DIR, fixtureLiveDriftNote, fixtureSelfCheck } from "./fixtures/0.9.5-bundled-data/bundled-fixture.mjs";
import { pickWorkflow } from "../lib/pick.js";
import { RUN_PREPARE_STEPS, resolveDrawCount, runSteps, setSettingsStore } from "../lib/runtime.js";
import { defaultWH } from "../lib/pixels.js";

const BUNDLE_DIR = resolve(join(dirname(fileURLToPath(import.meta.url)), ".."));
const QUIET = { warn() {}, log() {}, error() {} };

let checks = 0;
let failed = 0;
const ok = (cond, what) => {
	checks += 1;
	if (cond !== true) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const notEq = (actual, unexpected, what) => ok(!Object.is(actual, unexpected), `${what} —— 不该等于 ${JSON.stringify(unexpected)}`);
const step = (id) => {
	const found = RUN_PREPARE_STEPS.find((candidate) => candidate.id === id);
	ok(found !== undefined, `RUN_PREPARE_STEPS 里有 id="${id}"`);
	return found;
};
/** 抹掉条目档，只留一个「没勾选」的条目 —— 用作每一条正例的对照组。 */
const stripEntry = (entry, settings = null) => ({ ...structuredClone(entry), settings });

const tmpRoot = mkdtempSync(join(tmpdir(), "t1-entry-settings-"));
try {
	/* 临时 settings.json：全局值故意与真机 settings.json 不同（0.9/5 而不是 0.6/2），
	   这样「拿到的是全局还是条目」在断言里不可能是巧合；mode 设 auto 是为了让 stop-gate 不在无关用例里拦路。 */
	const settingsDir = join(tmpRoot, "settings");
	mkdirSync(settingsDir, { recursive: true });
	writeFileSync(
		join(settingsDir, "settings.json"),
		JSON.stringify({ imageMp: 0.9, imageMultiple: 32, editMp: 1.2, editMultiple: 32, imageSizeMode: "auto", editSizeMode: "auto", imageCount: 5, editCount: 4, outpaintCount: 2, ttsCount: 1, videoMp: 0.7, videoMultiple: 32 }),
	);
	const settings = createSettingsStore(settingsDir, { log: QUIET });
	setSettingsStore(settings); // lib/runtime.js 里 settingsOf() 的那一层（selector-inject / size-defaults / resolveDrawCount 都问它）

	// 出厂夹具 store：只读（不是工作区那份运行副本，见上面 import 处的说明）
	const fxCheck = fixtureSelfCheck();
	ok(fxCheck.ok, `前置：随包出厂夹具 ${fxCheck.files} 枚逐字节对得上清单（${fxCheck.problems.slice(0, 3).join("；") || "无异常"}）`);
	for (const driftNote of fixtureLiveDriftNote(BUNDLE_DIR)) console.log(`NOTE: ${driftNote}`);
	const realStore = createWorkflowStore(FIXTURE_STORE_DIR, { log: QUIET });

	/* 夹具条目那几条断言的【期望值从盘上现读】，不写死字面 —— 0.9.5 t21 起这份盘是冻在 tests/fixtures/
	   0.9.5-bundled-data 的出厂夹具；改之前它读的是工作区活 store/，那是用户运行副本、面板那格随时可改。
	   触发这次更正的事实：2026-12-01 10:39:35 用户在面板把 image_minimax_h3_image_t2i 的 mp 从 4 改成 5，
	   代码一行没动 ⇒ §1/§3/§4 三条写死 4 的钉同时红（同族教训 0.8.1 记过一次：verify-unknown-node-tolerance
	   曾硬钉用户条目名 Minimax-H3，后来改成按图形状断言）。所以这里钉的不变式是
	   「pick 带出的 == store/index.json 那一行存的」＋「条目档与本套件的临时全局档可分辨」，不是具体数字。
	   面板把值改回去或改成别的数字，本套件都不用动；若哪天改到与临时全局撞值，下面两条判别式会先红并点名改哪一边。 */
	const rawIndex = JSON.parse(readFileSync(join(FIXTURE_STORE_DIR, "index.json"), "utf8"));
	const rawRow = (name) => rawIndex.entries?.[name];
	const EXP_T2I = rawRow("image_minimax_h3_image_t2i")?.settings;
	const EXP_EDIT = rawRow("image_minimax_h3_image_edit")?.settings;
	const EXP_T2I_ORDER = rawRow("image_minimax_h3_image_t2i")?.order;
	const EXP_T2I_TAGS = rawRow("image_minimax_h3_image_t2i")?.tags ?? [];
	const EXP_EDIT_TAGS = rawRow("image_minimax_h3_image_edit")?.tags ?? [];
	const EXP_KREA_SETTINGS = rawRow("krea2-t2i")?.settings ?? null;
	const EXP_KREA_ORDER = rawRow("krea2-t2i")?.order;
	const EXP_KREA_TAGS = rawRow("krea2-t2i")?.tags ?? [];
	ok(EXP_T2I?.perWorkflow === true && Number.isFinite(EXP_T2I.mp) && Number.isFinite(EXP_T2I.count), "前置：真机 t2i 条目确实存了 perWorkflow 档（面板没勾就先勾上，或本套件改用夹具 —— 别把断言削平）");
	ok(EXP_EDIT?.perWorkflow === true && Number.isFinite(EXP_EDIT.mp) && Number.isFinite(EXP_EDIT.count), "前置：真机 edit 条目确实存了 perWorkflow 档");
	ok(EXP_KREA_SETTINGS === null, "前置：krea2-t2i 这条【没】存条目级 settings —— §1/§3/§7 的「回退全局」正例全靠它（在面板勾了那格就请改夹具，别改断言）");
	ok(EXP_EDIT_TAGS.length > 0, "前置：真机 edit 条目至少有一个 tag（§1 要靠它验「非空 tag 也带出」这条通道）");
	ok(EXP_T2I.mp !== 0.9 && EXP_T2I.count !== 5 && EXP_T2I.count !== 7, `判别式：t2i 条目档 (${EXP_T2I.mp}MP/${EXP_T2I.count}张) 必须与本套件临时全局档 (0.9MP/5张) 及显式 count 7 都可分辨 ⇒ 撞值时改上面那份临时 settings.json，别削断言`);
	ok(EXP_EDIT.mp !== 1.2 && EXP_EDIT.count !== 4, `判别式：edit 条目档 (${EXP_EDIT.mp}MP/${EXP_EDIT.count}张) 必须与本套件临时全局档 (1.2MP/4张) 可分辨`);

	/* ---------------------------------------------------------------- §1 显式点名：settings/tags/order 带出 */
	const t2i = pickWorkflow({}, "image", "image_minimax_h3_image_t2i", "", realStore);
	eq(t2i.source, "store", "§1 真机 t2i 条目来自 store");
	eq(t2i.pickVia, "requested", "§1 F-37 pickVia 仍在（新增字段没顶掉选型标记）");
	eqJson(t2i.settings, EXP_T2I, "§1 pickWorkflow 把条目自己的 settings 原样带出（期望值＝盘上 store/index.json 那一行存的；2.4 的根因就断在这一跳）");
	eq(t2i.order, EXP_T2I_ORDER, "§1 顺带带出 order（面板排序值，同样从盘上现读）");
	eqJson(t2i.tags, EXP_T2I_TAGS, "§1 顺带带出 tags（空数组也如实是空）");
	ok(typeof t2i.json === "string" && t2i.json !== "", "§1 graph 仍随 entry 走 json 内联（loadWorkflow 的 json-first 路没被动）");
	const parsedGraph = JSON.parse(t2i.json);
	ok(Object.keys(parsedGraph).length > 0 && Object.values(parsedGraph).every((node) => node && typeof node === "object"), "§1 内联的 graph 仍是可解析的 API 图");
	ok(Array.isArray(t2i.bindings) && t2i.bindings.length > 0, "§1 既有 bindings 字段没丢");
	ok(t2i.defaults !== undefined && t2i.kind === "image" && t2i.name === "image_minimax_h3_image_t2i", "§1 kind/name/defaults 三个既有字段原样");

	const editEntry = pickWorkflow({}, "edit", "image_minimax_h3_image_edit", "", realStore);
	eqJson(editEntry.settings, EXP_EDIT, "§1 edit 条目（超高分辨率那张）的 settings 也带出（同样＝盘上那一行）");
	eqJson(editEntry.tags, EXP_EDIT_TAGS, "§1 中文 tag 也带出（不是只带空数组那种）");

	const krea = pickWorkflow({}, "image", "krea2-t2i", "", realStore);
	eq(krea.settings, EXP_KREA_SETTINGS, "§1 没存 settings 的条目读回来是 null，不是 undefined / {}（条目档未激活）");
	eq(krea.order, EXP_KREA_ORDER, "§1 无 settings 条目的 order 照样带出（从盘上现读）");
	eqJson(krea.tags, EXP_KREA_TAGS, "§1 无 settings 条目的 tags 照样带出");

	/* ---------------------------------------------------------------- §2 另外三条选型分支同样带 settings */
	const fxDir = join(tmpRoot, "store");
	mkdirSync(fxDir, { recursive: true });
	const fx = createWorkflowStore(fxDir, { log: QUIET });
	const tinyGraph = { "1": { class_type: "KSampler", inputs: { seed: 0 } }, "2": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "x.safetensors" } } };
	fx.save({ name: "fx-name", kind: "image", graph: tinyGraph, bindings: [{ node: "1", input: "seed", ph: "seed" }], defaults: {}, tags: [], order: 50, settings: { perWorkflow: true, mp: 1.5 } });
	fx.save({ name: "fx-tagged", kind: "image", graph: tinyGraph, bindings: [], defaults: {}, tags: ["透明图标"], order: 60, settings: { perWorkflow: true, count: 3 } });
	const selectorGraph = { "1": { class_type: "ResolutionSelector", inputs: { megapixel: 1, multiple: 32 } }, "2": { class_type: "KSampler", inputs: { seed: 0 } } };
	// 0.6.x 时代条目：根本没存 settings 键，但自带 ResolutionSelector —— 注入的那一格必须逐字回到全局
	fx.save({ name: "fx-plain", kind: "image", graph: selectorGraph, bindings: [{ node: "1", input: "megapixel", ph: "megapixel" }], defaults: {}, tags: [], order: 1 });
	fx.save({ name: "fx-video", kind: "video", graph: tinyGraph, bindings: [{ node: "1", input: "megapixel", ph: "megapixel" }], defaults: {}, tags: [], order: 70, settings: { perWorkflow: true, mp: 1.5, count: 5 } });
	fx.save({ name: "fx-video-plain", kind: "video", graph: tinyGraph, bindings: [{ node: "1", input: "megapixel", ph: "megapixel" }], defaults: {}, tags: [], order: 71 });

	const byName = pickWorkflow({}, "image", undefined, "用 fx-name 出一张", fx);
	eq(byName.pickVia, "name", "§2 走的是 name 命中分支");
	eqJson(byName.settings, { perWorkflow: true, mp: 1.5 }, "§2 name 分支带出的条目 settings 与 store 存的逐字相同（没钉 count 就只有 mp）");
	/* 0.8.1 需求 2.3 改的取法（口径翻转，不是削测试）：这里原本靠 tag 命中拿到 fx-tagged
	   （pickVia="tag" + pickTag="透明图标"）。tag 自动命中整条删除后，未点名的提示词不参与选型，
	   于是改成【显式点名】拿同一个条目 —— §8 那条「条目 count 独立于注入的全局 store」的证据链
	   （期望值 3）因此逐字保留。原来那三处 tag 档断言按废弃口径换成下面三条反向断言。 */
	const fxTagged = pickWorkflow({}, "image", "fx-tagged", "画一组透明图标", fx);
	eq(fxTagged.pickVia, "requested", "§2 显式点名走 requested 档（0.8.1 起这是离开 ★ 的唯一出口）");
	eqJson(fxTagged.settings, { perWorkflow: true, count: 3 }, "§2 点名带出的条目 settings 与 store 存的逐字相同（只钉 count 的条目如实只有 count）");
	eqJson(Object.keys(fxTagged).sort(), ["bindings", "defaults", "json", "kind", "name", "order", "pickVia", "settings", "source", "tags"], "§2 pick 结果里不再有 pickTag 键（tag 档整体删除，其余形状不变）");
	// 判别式：fx-tagged order=60、★ 是 order=1 的 fx-plain —— tag 匹配若被接回 pick，下面这条就红。
	const tagBait = pickWorkflow({}, "image", undefined, "画一组透明图标", fx);
	eq(tagBait.name, "fx-plain", "§2 命中条目 tag 的提示词不改选择：未点名仍走最小 order 的 ★");
	eq(tagBait.pickVia, "default", "§2 未点名的选型标 default（pickVia 不再可能出现 \"tag\"）");
	eq(tagBait.settings, null, "§2 被 tag 命中的那条条目不会再被选中，所以这里读到的是 ★ 条目的 null");
	const byDefault = pickWorkflow({}, "image", undefined, "", fx);
	eq(byDefault.pickVia, "default", "§2 没有任何命中时落到面板首位（order 最小）");
	eq(byDefault.name, "fx-plain", "§2 兜底选中的是 order=1 那条");
	eq(byDefault.settings, null, "§2 兜底分支对没存 settings 的条目仍给 null");

	/* ---------------------------------------------------------------- §3 effectiveEntrySettings 吃到的就是条目档 */
	const effT2i = effectiveEntrySettings(settings, {}, t2i);
	eq(effT2i.mp, EXP_T2I.mp, `§3 被选中的 t2i 条目：mp 是条目自己的 ${EXP_T2I.mp}（从盘上现读），不是临时全局 0.9`);
	eq(effT2i.count, EXP_T2I.count, `§3 被选中的 t2i 条目：count 是条目自己的 ${EXP_T2I.count}，不是临时全局 5`);
	eq(effT2i.source, "entry", "§3 source 说清是哪一档赢的");
	const effEdit = effectiveEntrySettings(settings, {}, editEntry);
	eq(effEdit.mp, EXP_EDIT.mp, `§3 edit 条目 mp=${EXP_EDIT.mp}（从盘上现读）`);
	eq(effEdit.count, EXP_EDIT.count, `§3 edit 条目 count=${EXP_EDIT.count}（不是临时全局 editCount=4）`);
	const effKrea = effectiveEntrySettings(settings, {}, krea);
	eq(effKrea.mp, 0.9, "§3 没勾选的条目仍回退全局 imageMp=0.9");
	eq(effKrea.count, 5, "§3 没勾选的条目仍回退全局 imageCount=5");
	eq(effKrea.source, "global", "§3 未激活条目 source 是 global");
	const effProfileOnly = effectiveEntrySettings(null, { imageMp: 1.6, imageCount: 3 }, krea);
	eq(effProfileOnly.mp, 1.6, "§3 没有 settings.json 的调用方（settingsStore=null）仍按 profile config 解析全局");
	eq(effProfileOnly.count, 3, "§3 同上，count 走 profile config");
	const realVideo = pickWorkflow({}, "video", "minimax-h3-video", "", realStore);
	eq(realVideo.settings, null, "§3 真机 minimax-h3-video 确实没存条目级 settings（所以 §6 的 video 正例用临时夹具）");
	const effVideo = effectiveEntrySettings(settings, {}, realVideo);
	eq(effVideo.mp, 0.7, "§3 video 未激活条目 → 全局 videoMp=0.7");
	eq(effVideo.count, VIDEO_DRAW_COUNT, "§3 video 抽卡数恒 1（0.7.1 口径，本卡不许改）");

	/* ---------------------------------------------------------------- §4 真机条目走真机步骤（有 ResolutionSelector） */
	const sizeContext = step("size-context");
	const stopGate = step("stop-gate");
	const inject = step("selector-inject");
	const sizeDefaults = step("size-defaults");
	const mergeParams = step("merge-params");
	const PREPARE_SIZE = [mergeParams, sizeContext, stopGate, inject];

	const runPrepare = async (entry, kind, params, overrideSteps) => {
		const state = { kind, config: {}, entry, params, sessionCwd: tmpRoot, graph: structuredClone(JSON.parse(entry.json)), baseParams: {} };
		// runSteps 原地改 state（返回值不是 state），所以这里自己拿着 state 读结果
		await runSteps(overrideSteps ?? PREPARE_SIZE, state);
		return state;
	};
	const PREPARE_DERIVED = [mergeParams, sizeContext, stopGate, sizeDefaults];

	const preparedT2i = await runPrepare(t2i, "image", { prompt: "一只在雨里走路的柴犬" });
	eq(preparedT2i.entryHasSelector, true, "§4 t2i 条目 bindings 里有 megapixel ⇒ size-context 认出这条条目自带 ResolutionSelector");
	eq(preparedT2i.sizeMode, "auto", "§4 sizeMode 取自（临时）settings.json 的 imageSizeMode");
	eq(preparedT2i.baseParams.megapixel, EXP_T2I.mp, `§4 注入 ResolutionSelector 的是条目自己的 ${EXP_T2I.mp}MP（2.4 的正例：真机条目经真机选型进真机步骤）`);
	eq(preparedT2i.baseParams.multiple, 32, "§4 对齐步长仍取全局 imageMultiple（条目档只管 mp/count，不动节点对齐）");
	notEq(preparedT2i.baseParams.megapixel, 0.9, "§4 拿到的不是全局 imageMp —— 上一条断言不是因为全局恰好等于条目值");

	const preparedT2iOff = await runPrepare(stripEntry(t2i), "image", { prompt: "一只在雨里走路的柴犬" });
	eq(preparedT2iOff.baseParams.megapixel, 0.9, "§4 对照组：同一份条目把 settings 抹掉 ⇒ 注入回到全局 0.9MP");
	const preparedT2iUnchecked = await runPrepare(stripEntry(t2i, { perWorkflow: false }), "image", { prompt: "一只在雨里走路的柴犬" });
	eq(preparedT2iUnchecked.baseParams.megapixel, 0.9, "§4 对照组：perWorkflow:false 的条目不抬 mp（面板那格没勾就是跟随全局）");

	/* ---------------------------------------------------------------- §5 无 ResolutionSelector 的条目走 size-defaults */
	const preparedEdit = await runPrepare(editEntry, "edit", { prompt: "把背景换成夜晚" }, PREPARE_DERIVED);
	eq(preparedEdit.entryHasSelector, false, "§5 真机 edit 条目没有 megapixel 绑定 ⇒ 走派生宽高那条路");
	const wantEdit = defaultWH(EXP_EDIT.mp * 1e6, 1, 32);
	eqJson([preparedEdit.baseParams.width, preparedEdit.baseParams.height], [wantEdit.width, wantEdit.height], `§5 条目 mp=${EXP_EDIT.mp}（从盘上现读）⇒ 派生宽高就是 ${EXP_EDIT.mp}MP 的那一档（${wantEdit.width}×${wantEdit.height}）`);
	const preparedEditOff = await runPrepare(stripEntry(editEntry), "edit", { prompt: "把背景换成夜晚" }, PREPARE_DERIVED);
	const wantEditGlobal = defaultWH(1.2e6, 1, 32);
	eqJson([preparedEditOff.baseParams.width, preparedEditOff.baseParams.height], [wantEditGlobal.width, wantEditGlobal.height], `§5 对照组：抹掉 settings ⇒ 回到全局 editMp=1.2 的 ${wantEditGlobal.width}×${wantEditGlobal.height}`);

	/* ---------------------------------------------------------------- §6 video：条目级 mp 生效，抽卡数恒 1 */
	const fxVideo = pickWorkflow({}, "video", "fx-video", "", fx);
	eqJson(fxVideo.settings, { perWorkflow: true, mp: 1.5, count: 5 }, "§6 临时 video 夹具的 settings（含存的 count=5）带出");
	const preparedVideo = await runPrepare(fxVideo, "video", { prompt: "镜头推近" });
	eq(preparedVideo.baseParams.megapixel, 1.5, "§6 video 条目自己的 mp 注入 ResolutionSelector（面板那格是 videoMp，条目覆盖的是同一格）");
	eq(preparedVideo.baseParams.multiple, 32, "§6 video 对齐步长仍取全局 videoMultiple");
	eq(resolveDrawCount({}, "video", undefined, fxVideo), VIDEO_DRAW_COUNT, "§6 video 恒 1：条目里存了 count=5 也不作数（这条不许被本卡顺手放开）");
	const preparedVideoOff = await runPrepare(stripEntry(fxVideo), "video", { prompt: "镜头推近" });
	eq(preparedVideoOff.baseParams.megapixel, 0.7, "§6 对照组：video 条目没 settings ⇒ 注入全局 videoMp=0.7");
	eq(preparedVideoOff.entryHasSelector, true, "§6 对照组仍然自带 selector（上一条差异只来自 settings 那一层）");

	/* ---------------------------------------------------------------- §7 抽卡数那一跳走真机 resolveDrawCount */
	eq(resolveDrawCount({}, "image", undefined, t2i), EXP_T2I.count, `§7 条目 count=${EXP_T2I.count}（从盘上现读）压过临时全局 imageCount=5（count 通道同样吃得到条目档）`);
	eq(resolveDrawCount({}, "edit", undefined, editEntry), EXP_EDIT.count, `§7 edit 条目 count=${EXP_EDIT.count} 压过临时全局 editCount=4`);
	eq(resolveDrawCount({}, "image", undefined, krea), 5, "§7 未勾选的条目仍是全局 imageCount=5");
	eq(resolveDrawCount({}, "image", 7, t2i), 7, "§7 工具显式传的 count 仍然压过条目（既有优先级不许被改动）");

	/* ---------------------------------------------------------------- §8 回归：不激活的条目逐字跟随全局 */
	const fxPlain = pickWorkflow({}, "image", "fx-plain", "", fx);
	eq(fxPlain.settings, null, "§8 0.6.x 时代存的条目（根本没有 settings 键）读回来是 null");
	eqJson(effectiveEntrySettings(settings, {}, fxPlain), { mp: 0.9, count: 5, source: "global" }, "§8 这种条目的 effective 与 0.7.2 一致（全局两档 + source:global）");
	const preparedPlain = await runPrepare(fxPlain, "image", { prompt: "一张测试图" });
	eq(preparedPlain.baseParams.megapixel, 0.9, "§8 注入的全局 mp 没被这次改动动过");
	const fxVideoPlain = pickWorkflow({}, "video", "fx-video-plain", "", fx);
	eq(fxVideoPlain.settings, null, "§8 video 无 settings 条目也是 null");
	eq((await runPrepare(fxVideoPlain, "video", { prompt: "镜头拉远" })).baseParams.megapixel, 0.7, "§8 video 未激活条目注入全局 videoMp");
	setSettingsStore(null);
	// 对照：撤掉注入的全局档之后，条目那一档必须还在 —— 用只钉 count=3 的夹具（随包 settings.json 的 imageCount=2），
	// 拿到 3 才说明条目档不依赖注入的那份 store；拿 2 就是断链复现。
	eq(resolveDrawCount({}, "image", undefined, fxTagged), 3, "§8 撤掉注入的 settings store 后条目 count 仍在（全局那档撤了，条目那档没撤）");
	setSettingsStore(settings);
} finally {
	rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
	setSettingsStore(null);
}

console.log(`verify-entry-settings-runtime: ${checks} checks, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
