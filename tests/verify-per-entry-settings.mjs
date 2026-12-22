/* verify-per-entry-settings.mjs — T4 (0.6.0 需求⑦) 每工作流百万像素 / 重抽数（服务端）
 *
 * 需求要点：TTS 以外，每个 kind 要能「勾选后」为该 API 单独设百万像素与重抽数；不勾选就完全跟随全局。
 * 本套件全程离线：写盘只进 os.tmpdir() 的 mkdtemp，不碰 store/、tmp/、sessions/，也不连 ComfyUI。
 *
 * 盯的十件事：
 *  §1 校验只有一个口径（lib/settings.js）：mp 走【条目尺】0.5–16（上限＝lib/pixels.js 的 NODE_MP_MAX，
 *     也就是 ResolutionSelector 节点自己的硬上限；全局滑杆那把尺是 0.5–4，两把尺的理由见 docs/0.7.1-decisions.md D1）、
 *     count 整数 1–8、mp/count 必须先勾 perWorkflow；
 *     tts 条目一律拒（连 {perWorkflow:false} 也拒）；非法值是拒绝而不是静默修正，报错点名字段并带收到的值。
 *  §2 持久化：save 带 settings 就落 index.json；不带的条目连键都不写（0.5.0 条目字节不变）；重存工作流
 *     （save 覆盖 graph/bindings/defaults）不许丢 settings；非法 settings 在任何写盘之前就被拒。
 *  §3 updateMeta 是局部补丁：只改 tags 时 settings 保留；settings:null 清除；校验按条目自己的 kind；
 *     updateMeta 故意不刷 updatedAt —— 这正是目录段缓存键必须带 settings 的原因（§7 反向钉死）。
 *  §4 读取宽容：手改 index.json 写出非法 settings 也不能让列表/详情崩（读成 null + 一次 warn）。
 *  §5 effective 三档：勾选且钉值 → source:"entry"；勾选但没钉值 / 没勾选 → source:"global"（走全局解析链，
 *     settings.json 优先于 profile config）；video 的 count 恒 1；tts 没有 mp。
 *  §6 读侧三处同源之二：storeRow（面板行）与 inspectWorkflows（comfy_inspect 行）都带 settingsRaw /
 *     settingsEffective，且 0.5.0 既有字段一个不少、defaults 语义不动（C3 只吃这两个新字段）。
 *  §7 目录段：勾选条目追加 ` [mp=2 count=3]`，位置在 [stored] 之后、` slots: ` 之前；video 不显示 count；
 *     没勾选不显示；缓存命中不重复读图；updateMeta 改了 settings 标记必须即时变。
 *  §8 运行时优先级：工具显式 > 条目（勾选且 kind 允许）> 全局；selector-inject 注入条目 MP（对齐步长仍取全局）；
 *     size-defaults 步派生的宽高跟着条目 MP；比例冲突的建议尺寸也跟着条目 MP；video 恒 1；tts 走 ttsCount。
 *  §9 口径唯一：store 层与 routes 都不自带数值窗口，routes 只做 400 映射（防止出现第二套规则漂移）。
 *  §10 outpaint 没有「百万像素」这档（R2 C3-B / t16）：kindTakesEntryMp 一处决定条目档与全局档；读侧
 *     settingsEffective.mp = null（settingsRaw 仍如实回读存的值，存进去的 mp 原样保留、不 400）；目录段与
 *     comfy_inspect 不出现 `mp=`（count 仍可有）；运行时两条消费 mp 的路子对 outpaint 根本不启用，
 *     条目存什么 mp 都不改变注入参数。count 那档没被顺手收紧。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ENTRY_SETTINGS_KEY,
	SettingsValidationError,
	VIDEO_DRAW_COUNT,
	createSettingsStore,
	effectiveEntrySettings,
	entrySettingsActive,
	entrySizeCountOverride,
	kindAcceptsEntrySettings,
	kindTakesEntryCount,
	kindTakesEntryMp,
	normalizeEntrySettings,
	sanitizeEntrySettings,
} from "../lib/settings.js";
import { createWorkflowStore } from "../lib/workflows.js";
/* 0.9.5 #19：runtime 没被注入 store 时自建的那枚兜底 settings，落点已从包目录搬到数据目录；
   本套件的「兜底不残留」对照要跟产品读同一份文件，所以这里现读数据目录，不写死任何数字。 */
import { resolveDataDir } from "../lib/data-dir.js";
import { storeRow } from "../lib/routes/workflows.js";
import { inspectWorkflows } from "../lib/inspect.js";
import { entrySettingsMarkFragment, workflowsCatalogSection } from "../index.js";
import { NODE_MP_MAX, resolveSizeDefaults } from "../lib/pixels.js";
import { aspectRatioSizeAdvice, RUN_PREPARE_STEPS, resolveDrawCount, setSettingsStore } from "../lib/runtime.js";
import { deriveSlots } from "../lib/slots.js";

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
const countOf = (haystack, needle) => {
	let n = 0;
	for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) n += 1;
	return n;
};
/** 必须抛 SettingsValidationError，而且消息里点名某个字段。 */
const rejects = (fn, named, what) => {
	checks += 1;
	try {
		const got = fn();
		failed += 1;
		console.error(`FAIL: ${what} —— 应该拒绝，却返回 ${JSON.stringify(got)}`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (!(error instanceof SettingsValidationError)) {
			failed += 1;
			console.error(`FAIL: ${what} —— 抛的不是 SettingsValidationError：${message}`);
		} else if (!message.includes(named)) {
			failed += 1;
			console.error(`FAIL: ${what} —— 报错消息没有点名 ${JSON.stringify(named)}：${message}`);
		}
	}
};
/** 必须抛（不限类型），且消息点名某字段。 */
const throwsWith = (fn, named, what) => {
	checks += 1;
	try {
		fn();
		failed += 1;
		console.error(`FAIL: ${what} —— 应该抛错`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (!message.includes(named)) {
			failed += 1;
			console.error(`FAIL: ${what} —— 消息没有点名 ${JSON.stringify(named)}：${message}`);
		}
	}
};
const scratch = [];
const freshDir = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratch.push(dir);
	return dir;
};
const warns = [];
const spyLog = { warn: (m) => warns.push(String(m)), log() {} };
const ROOT = join(import.meta.dirname, "..");
const node = (classType, inputs, title) => ({ class_type: classType, inputs, ...(title === undefined ? {} : { _meta: { title } }) });

/* ---------- §1 校验口径（lib/settings.js 一处导出） ---------- */
eq(ENTRY_SETTINGS_KEY, "settings", "条目级设置存在 settings 这个键（index.json 的形状与契约一致）");
eqJson(["image", "edit", "outpaint", "video"].map(kindAcceptsEntrySettings), [true, true, true, true], "TTS 以外的四个 kind 都能带条目级设置");
eq(kindAcceptsEntrySettings("tts"), false, "tts 不接受条目级设置");
eqJson(["image", "edit", "outpaint"].map(kindTakesEntryCount), [true, true, true], "image/edit/outpaint 可以勾重抽数");
eq(kindTakesEntryCount("video"), false, "video 的重抽数不在条目级口径里（一次抽卡几分钟 GPU，恒 1）");
eq(VIDEO_DRAW_COUNT, 1, "video 的抽卡常量就是 1");
eq(normalizeEntrySettings(undefined, "image"), null, "不传 = 跟随全局（缺省是 absent，不是 1）");
eq(normalizeEntrySettings(null, "image"), null, "传 null = 清除，同样是跟随全局");
eqJson(normalizeEntrySettings({ perWorkflow: true, mp: 2, count: 3 }, "image"), { perWorkflow: true, mp: 2, count: 3 }, "合法形状逐字保留（面板勾选后要能读回来）");
eqJson(normalizeEntrySettings({ perWorkflow: true }, "video"), { perWorkflow: true }, "只勾选不钉值也合法（数值仍跟随全局）");
eqJson(normalizeEntrySettings({ perWorkflow: false }, "edit"), { perWorkflow: false }, "perWorkflow:false 是「这次不单独设」，允许存");
eqJson(Object.keys(normalizeEntrySettings({ perWorkflow: true, mp: 2, count: 3 }, "image")).sort().join(","), "count,mp,perWorkflow", "落库只有这三个字段");
eqJson(Object.keys(normalizeEntrySettings({ perWorkflow: true, mp: 2, multiple: 64, note: "x" }, "image")).sort().join(","), "mp,perWorkflow", "对齐步长等其它键一律丢掉：multiple 属于全局口径，条目级只碰 mp/count");
for (const mp of [0.5, 1, 2.5, 2.6, 8, 16]) ok(normalizeEntrySettings({ perWorkflow: true, mp }, "image").mp === mp, `mp=${mp} 在条目尺窗口内（0.5–${NODE_MP_MAX}，与面板数字框同一把尺）`);
for (const count of [1, 4, 8]) ok(normalizeEntrySettings({ perWorkflow: true, count }, "edit").count === count, `count=${count} 在窗口内`);
rejects(() => normalizeEntrySettings({ perWorkflow: true, mp: 0.4 }, "image"), "settings.mp", "mp 低于 0.5 拒绝（不静默抬到 0.5）");
/* 0.7.1 需求④：条目尺从 2.5 放宽到 NODE_MP_MAX=16。2.6 从此是合法值（上面那行 for 循环里的正向证据），
   上限挪到节点硬上限，报错文案里的区间也跟着变——旧断言「mp 高于 2.5 被拒」在这里换成「高于 16 被拒」。 */
eq(normalizeEntrySettings({ perWorkflow: true, mp: 2.6 }, "image").mp, 2.6, "2.6 不再被旧的 2.5 卡住（需求④放宽的直接证据）");
rejects(() => normalizeEntrySettings({ perWorkflow: true, mp: 16.1 }, "image"), "settings.mp 必须是 0.5–16", "mp 高于 16 拒绝（不静默压到 16），报错带新的 0.5–16 区间");
rejects(() => normalizeEntrySettings({ perWorkflow: true, mp: 16.000001 }, "video"), "settings.mp", "video 走同一条条目尺：刚过 16 一样拒");
eq(normalizeEntrySettings({ perWorkflow: true, mp: 16 }, "video").mp, 16, "16 本身合法（节点硬上限是闭区间上界）");
rejects(() => normalizeEntrySettings({ perWorkflow: true, mp: Number.NaN }, "image"), "settings.mp", "NaN 拒绝");
rejects(() => normalizeEntrySettings({ perWorkflow: true, mp: Number.POSITIVE_INFINITY }, "image"), "settings.mp", "Infinity 拒绝");
rejects(() => normalizeEntrySettings({ perWorkflow: true, mp: "2" }, "image"), "settings.mp", "字符串数值拒绝（不做类型宽容，免得面板存下脏值）");
rejects(() => normalizeEntrySettings({ perWorkflow: true, count: 0 }, "image"), "settings.count", "count 0 拒绝");
rejects(() => normalizeEntrySettings({ perWorkflow: true, count: 9 }, "image"), "settings.count", "count 9 拒绝（超过上限 8）");
rejects(() => normalizeEntrySettings({ perWorkflow: true, count: 2.5 }, "image"), "settings.count", "count 非整数拒绝");
rejects(() => normalizeEntrySettings({ perWorkflow: true, count: "3" }, "image"), "settings.count", "count 字符串拒绝");
rejects(() => normalizeEntrySettings({ mp: 2 }, "image"), "perWorkflow", "没有 perWorkflow 就想钉 mp：拒绝（勾选才是明确动作）");
rejects(() => normalizeEntrySettings({ perWorkflow: "true", mp: 2 }, "image"), "perWorkflow", "perWorkflow 必须是真布尔");
rejects(() => normalizeEntrySettings({ perWorkflow: false, mp: 2 }, "image"), "perWorkflow", "没勾选就带 mp：拒绝，避免半开状态");
rejects(() => normalizeEntrySettings({ perWorkflow: false, count: 3 }, "edit"), "perWorkflow", "没勾选就带 count：同上");
rejects(() => normalizeEntrySettings({ perWorkflow: true, mp: 2 }, "tts"), "tts", "tts 条目连勾选都不许（语音合成没有像素尺寸，抽卡走 ttsCount 与勾选卡）");
rejects(() => normalizeEntrySettings({ perWorkflow: false }, "tts"), "tts", "tts 只给 perWorkflow:false 也拒：该 kind 根本不该有 settings");
rejects(() => normalizeEntrySettings({ perWorkflow: true }, "audio"), "kind", "未知 kind 拒绝");
rejects(() => normalizeEntrySettings(2, "image"), "settings", "标量 settings 拒绝");
rejects(() => normalizeEntrySettings([], "image"), "settings", "数组 settings 拒绝");
rejects(() => normalizeEntrySettings("perWorkflow", "image"), "settings", "字符串 settings 拒绝");
eq(sanitizeEntrySettings({ perWorkflow: true, mp: 99 }, "image", spyLog), null, "读取侧宽容：非法值 → null（跟随全局），不抛");
eq(warns.length, 1, "读取侧宽容只 warn 一次（脏行要被看见，但不能刷屏）");
ok(warns[0].includes("settings.mp"), "warn 里带上拒绝原因，运维能在日志里定位");
warns.length = 0;
eq(sanitizeEntrySettings({ perWorkflow: true, mp: 1.5 }, "image", spyLog).mp, 1.5, "读取侧对合法值原样返回");
eq(sanitizeEntrySettings({ perWorkflow: true, mp: 2 }, "tts", spyLog), null, "读取侧也按 kind 复核：kind 改成 tts 之后旧 settings 自动失效");
eq(warns.length, 1, "kind 漂移也留一条日志");
warns.length = 0;
eq(entrySettingsActive({ perWorkflow: true, mp: 2 }, "image"), true, "active = 勾选 + kind 允许");
eq(entrySettingsActive({ perWorkflow: false, mp: 2 }, "image"), false, "未勾选不生效");
eq(entrySettingsActive(null, "image"), false, "null 不生效（0.5.0 的条目走这条）");
eq(entrySettingsActive({ perWorkflow: true, mp: 2 }, "tts"), false, "kind 不允许就不生效");
eqJson(entrySizeCountOverride({ perWorkflow: true, mp: 2, count: 3 }, "image"), { mp: 2, count: 3 }, "条目钉了两个值就两个都覆盖");
eqJson(entrySizeCountOverride({ perWorkflow: true, mp: 2 }, "image"), { mp: 2, count: null }, "没钉的字段是 null（交给全局），不是 0/1");
eqJson(entrySizeCountOverride({ perWorkflow: true, mp: 2, count: 5 }, "video"), { mp: 2, count: null }, "video 的 count 被丢掉（恒 1 是 kind 规则，先于条目设置）");
eqJson(entrySizeCountOverride({ perWorkflow: false, mp: 2 }, "image"), { mp: null, count: null }, "未勾选 ⇒ 两个都不覆盖");

/* ---------- 夹具：workflow store + settings store（都进 mkdtemp） ---------- */
const WF_GRAPH = {
	"1": node("CheckpointLoaderSimple", { ckpt_name: "sd.safetensors" }),
	"2": node("CLIPTextEncode", { text: "a cat" }),
	"3": node("EmptyLatentImage", { width: 1024, height: 768, batch_size: 1 }),
	"4": node("KSampler", { model: ["1", 0], positive: ["2", 0], latent_image: ["3", 0], seed: 7, steps: 20, cfg: 6 }),
	"5": node("VAEDecode", { samples: ["4", 0], vae: ["1", 2] }),
	"6": node("SaveImage", { images: ["5", 0], filename_prefix: "ComfyUI" }),
};
const SEL_GRAPH = {
	"1": node("ResolutionSelector", { megapixels: 1, multiple: 32, aspect_ratio: "1:1" }),
	"2": node("KSampler", { seed: 7, steps: 20 }),
	"3": node("SaveImage", { images: ["2", 0], filename_prefix: "ComfyUI" }),
};
const WH_GRAPH = {
	"1": node("EmptyLatentImage", { width: 1024, height: 768, batch_size: 1 }),
	"2": node("KSampler", { latent_image: ["1", 0], seed: 7, steps: 20 }),
	"3": node("SaveImage", { images: ["2", 0], filename_prefix: "ComfyUI" }),
};
const TTS_GRAPH = {
	"1": node("UnifiedTTSTextNode", { text: "hello", narrator_voice: "voices_examples/英-男性-口播/a.wav", seed: 1 }),
	"2": node("IndexTTSEngineNode", { language: "English" }),
	"3": node("SaveAudio", { audio: ["1", 0], filename_prefix: "audio/ComfyUI" }),
};
const wfDir = freshDir("dsh-per-entry-store-");
const wfStoreDir = join(wfDir, "store");
const wfStore = createWorkflowStore(wfStoreDir, { log: spyLog });
const metaOf = (name) => wfStore.list().find((row) => row.name === name);
const PROMPT_BINDING = [{ node: "2", input: "text", ph: "prompt" }];
wfStore.save({ name: "img-on", kind: "image", graph: WF_GRAPH, bindings: PROMPT_BINDING, defaults: {}, tags: [], order: 1, settings: { perWorkflow: true, mp: 2, count: 3 } });
wfStore.save({ name: "img-plain", kind: "image", graph: WF_GRAPH, bindings: PROMPT_BINDING, defaults: {}, tags: [], order: 2 });
wfStore.save({ name: "img-flag-only", kind: "image", graph: WF_GRAPH, bindings: PROMPT_BINDING, defaults: {}, tags: [], order: 3, settings: { perWorkflow: true } });
wfStore.save({ name: "vid-on", kind: "video", graph: SEL_GRAPH, bindings: [{ node: "1", input: "megapixels", ph: "megapixels" }], defaults: {}, tags: [], order: 4, settings: { perWorkflow: true, mp: 1.5, count: 5 } });
wfStore.save({ name: "sel-on", kind: "image", graph: SEL_GRAPH, bindings: [{ node: "1", input: "megapixels", ph: "megapixel" }], defaults: {}, tags: [], order: 5, settings: { perWorkflow: true, mp: 2 } });
wfStore.save({ name: "wh-on", kind: "image", graph: WH_GRAPH, bindings: [{ node: "1", input: "width", ph: "width" }, { node: "1", input: "height", ph: "height" }], defaults: {}, tags: [], order: 6, settings: { perWorkflow: true, mp: 2 } });
wfStore.save({ name: "wh-plain", kind: "image", graph: WH_GRAPH, bindings: [{ node: "1", input: "width", ph: "width" }, { node: "1", input: "height", ph: "height" }], defaults: {}, tags: [], order: 7 });
wfStore.save({ name: "tts-plain", kind: "tts", graph: TTS_GRAPH, bindings: [{ node: "1", input: "text", ph: "text" }], defaults: {}, tags: [], order: 8 });

/* ---------- §2 save 的持久化与「非法不落盘」 ---------- */
eqJson(metaOf("img-on").settings, { perWorkflow: true, mp: 2, count: 3 }, "list() 的行把 settings 原样带回来");
eqJson(wfStore.get("img-on").settings, { perWorkflow: true, mp: 2, count: 3 }, "get() 同样带回（面板编辑页走这条）");
eq(metaOf("img-plain").settings, null, "0.5.0 形状的条目 settings 读成 null");
const indexFile = join(wfStoreDir, "index.json");
const rawIndex = () => JSON.parse(readFileSync(indexFile, "utf8"));
const rawRecord = (name) => {
	const dump = rawIndex();
	return dump.entries?.[name] ?? dump[name];
};
ok(rawRecord("img-on") !== undefined, "index.json 里能定位到这条记录（测试读的是真实落盘形状）");
ok("settings" in rawRecord("img-on"), "index.json 里这条记录真的有 settings 键（不是只在内存里）");
ok(!("settings" in rawRecord("img-plain")), "没勾选的条目在 index.json 里连键都不写 ⇒ 既有 store 的字节形状不变（只增不退）");
eqJson(rawRecord("img-on").settings, { perWorkflow: true, mp: 2, count: 3 }, "落库 JSON 与内存一致（重开插件也是这个值）");
/* 重存工作流：契约里最容易丢设置的一条路径 */
const RESAVED = structuredClone(WF_GRAPH);
RESAVED["2"].inputs.text = "a red cat";
wfStore.save({ name: "img-on", kind: "image", graph: RESAVED, bindings: PROMPT_BINDING, defaults: { steps: 24 }, tags: ["重抽"], order: 1 });
eqJson(metaOf("img-on").settings, { perWorkflow: true, mp: 2, count: 3 }, "重存工作流（graph/bindings/defaults 全被覆盖）settings 不许丢");
eqJson(metaOf("img-on").defaults, { steps: 24 }, "defaults 确实是新值：证明 settings 不是读到旧记录的顺带产物");
eqJson(metaOf("img-on").tags, ["重抽"], "重存没带 tags 时保留旧 tags（settings 跟 tags/order 同一套 patch 语义）");
wfStore.save({ name: "img-on", kind: "image", graph: WF_GRAPH, bindings: PROMPT_BINDING, defaults: {}, tags: [], order: 1, settings: { perWorkflow: true, mp: 0.7 } });
eqJson(metaOf("img-on").settings, { perWorkflow: true, mp: 0.7 }, "save 显式带 settings 就覆盖旧值");
eq(metaOf("img-on").settings.count, undefined, "覆盖后没钉 count 就是没钉（不会留着旧的 3）");
wfStore.save({ name: "img-on", kind: "image", graph: WF_GRAPH, bindings: PROMPT_BINDING, defaults: {}, tags: [], order: 1, settings: { perWorkflow: true, mp: 2, count: 3 } });
rejects(() => wfStore.save({ name: "never-saved", kind: "image", graph: WF_GRAPH, bindings: PROMPT_BINDING, defaults: {}, tags: [], order: 9, settings: { perWorkflow: true, mp: 42 } }), "settings.mp", "非法 settings 在 save 里也被拒");
eq(wfStore.get("never-saved") ?? null, null, "被拒的条目根本没进 index");
ok(!existsSync(join(wfStoreDir, "workflows", "image", "never-saved.json")), "被拒的 save 也没写图文件（校验在任何写盘之前）");
ok(rawRecord("never-saved") === undefined, "index.json 里也没有被拒条目的痕迹");
rejects(() => wfStore.save({ name: "tts-bad", kind: "tts", graph: TTS_GRAPH, bindings: [{ node: "1", input: "text", ph: "text" }], defaults: {}, tags: [], order: 10, settings: { perWorkflow: true, mp: 1 } }), "tts", "kind=tts 的 save 带 settings 直接拒");
eq(wfStore.get("tts-bad") ?? null, null, "tts 的非法条目同样没落盘");

/* ---------- §3 updateMeta 局部补丁 ---------- */
wfStore.updateMeta("img-on", { tags: ["标记"] });
eqJson(metaOf("img-on").settings, { perWorkflow: true, mp: 2, count: 3 }, "只改 tags 的补丁不碰 settings（局部 patch 语义）");
eqJson(metaOf("img-on").tags, ["标记"], "tags 确实改了：证明这次写真的生效了");
const metaUpdatedAt = metaOf("img-on").updatedAt;
wfStore.updateMeta("img-on", { settings: { perWorkflow: true, mp: 1.2, count: 6 } });
eqJson(metaOf("img-on").settings, { perWorkflow: true, mp: 1.2, count: 6 }, "updateMeta 能设 settings（面板勾选走这条，没有新开路由）");
eq(metaOf("img-on").updatedAt, metaUpdatedAt, "updateMeta 故意不刷 updatedAt —— 所以目录段缓存键必须带 settings（§7 钉死）");
eqJson(rawRecord("img-on").settings, { perWorkflow: true, mp: 1.2, count: 6 }, "updateMeta 的 settings 也落 index.json");
wfStore.updateMeta("img-on", { settings: { perWorkflow: true, mp: 2, count: 3 } });
wfStore.updateMeta("img-plain", { settings: { perWorkflow: true, count: 4 } });
eqJson(metaOf("img-plain").settings, { perWorkflow: true, count: 4 }, "0.5.0 条目也能新增勾选（只钉重抽数，mp 仍跟随全局）");
wfStore.updateMeta("img-plain", { settings: null });
eq(metaOf("img-plain").settings, null, "settings:null = 清除");
ok(!("settings" in rawRecord("img-plain")), "清除后 index.json 里的键也删掉（回到 0.5.0 的字节形状）");
rejects(() => wfStore.updateMeta("img-on", { settings: { perWorkflow: true, count: 99 } }), "settings.count", "updateMeta 也校验（不静默修正）");
eqJson(metaOf("img-on").settings, { perWorkflow: true, mp: 2, count: 3 }, "被拒的补丁没留下半个改动");
rejects(() => wfStore.updateMeta("tts-plain", { settings: { perWorkflow: false } }), "tts", "tts 条目 updateMeta 也拒（kind 取条目自己的）");
ok(readFileSync(join(ROOT, "lib", "workflows.js"), "utf8").includes("const record = { ...entries[from], file };"), "改名沿用整条记录展开 ⇒ settings 自然跟着走（不额外发明规则）");

/* ---------- §4 读取宽容：脏 index.json 不能让列表崩 ---------- */
const dirty = rawIndex();
const dirtyTarget = dirty.entries?.["img-on"] ?? dirty["img-on"];
dirtyTarget.settings = { perWorkflow: true, mp: 99, count: 3 };
writeFileSync(indexFile, JSON.stringify(dirty, null, 2), "utf8");
warns.length = 0;
const reread = createWorkflowStore(wfStoreDir, { log: spyLog });
const dirtyRow = reread.get("img-on");
eq(dirtyRow.settings, null, "手改出非法 settings：读到 null（跟随全局），绝不抛");
eq(warns.length, 1, "只 warn 一次（每行一条会刷屏，但必须留痕）");
ok(reread.list().length >= 8 && reread.list().every((row) => typeof row.name === "string"), "其它行不受影响：一行脏值不拖垮整个列表");
const half = rawIndex();
const halfTarget = half.entries?.["img-on"] ?? half["img-on"];
halfTarget.settings = { mp: 2 };
writeFileSync(indexFile, JSON.stringify(half, null, 2), "utf8");
eq(createWorkflowStore(wfStoreDir, { log: spyLog }).get("img-on").settings, null, "缺 perWorkflow 的脏行也读成 null（不会把 mp 当有效值偷偷用）");
const ttsDirty = rawIndex();
const ttsTarget = ttsDirty.entries?.["tts-plain"] ?? ttsDirty["tts-plain"];
ttsTarget.settings = { perWorkflow: true, mp: 2 };
writeFileSync(indexFile, JSON.stringify(ttsDirty, null, 2), "utf8");
eq(createWorkflowStore(wfStoreDir, { log: spyLog }).get("tts-plain").settings, null, "kind=tts 的记录带着旧 settings：按 kind 复核后失效（不静默保留）");
wfStore.updateMeta("img-on", { settings: { perWorkflow: true, mp: 2, count: 3 } });
eqJson(createWorkflowStore(wfStoreDir, { log: spyLog }).get("img-on").settings, { perWorkflow: true, mp: 2, count: 3 }, "脏行能被一次合法补丁救回来");
wfStore.updateMeta("tts-plain", { tags: [] });

/* ---------- §5 effective 三档（含 settings.json 覆盖 profile config） ---------- */
const bundleDir = freshDir("dsh-per-entry-cfg-");
writeFileSync(join(bundleDir, "settings.json"), JSON.stringify({ imageMp: 1, imageMultiple: 64, imageCount: 2, editMp: 0.8, editCount: 1, outpaintCount: 1, videoMp: 0.7, videoMultiple: 32, ttsCount: 3 }), "utf8");
const settingsStore = createSettingsStore(bundleDir, { log: spyLog });
const globalImageMultiple = settingsStore.resolveImageMultiple({});
const globalVideoMultiple = settingsStore.resolveVideoMultiple({});
eqJson(effectiveEntrySettings(settingsStore, {}, metaOf("img-on")), { mp: 2, count: 3, source: "entry" }, "条目勾选并钉值：数值来自条目，source=entry");
eqJson(effectiveEntrySettings(settingsStore, {}, metaOf("img-plain")), { mp: 1, count: 2, source: "global" }, "0.5.0 条目：完全走全局（imageMp 1 / imageCount 2）");
eqJson(effectiveEntrySettings(settingsStore, {}, metaOf("img-flag-only")), { mp: 1, count: 2, source: "global" }, "勾选但没钉值：仍算全局，source 不是 entry（面板不能谎报「单独设过」）");
eqJson(effectiveEntrySettings(settingsStore, {}, metaOf("vid-on")), { mp: 1.5, count: 1, source: "entry" }, "video：条目 mp 生效，count 恒 1（存了 5 也不算数）");
eqJson(effectiveEntrySettings(settingsStore, {}, metaOf("tts-plain")), { mp: null, count: 3, source: "global" }, "tts：没有像素尺寸（mp null），抽卡数走全局 ttsCount");
eqJson(effectiveEntrySettings(null, { imageMp: 1.8, imageCount: 5 }, metaOf("img-plain")), { mp: 1.8, count: 5, source: "global" }, "没有 settings.json 的调用方（storeRow 三参形态）也能算：退回 profile config");
eqJson(effectiveEntrySettings(settingsStore, { imageMp: 2.4, imageCount: 7 }, metaOf("img-plain")), { mp: 1, count: 2, source: "global" }, "settings.json 优先于 config：条目级不另开一套优先级");
eqJson(effectiveEntrySettings(settingsStore, {}, metaOf("sel-on")), { mp: 2, count: 2, source: "entry" }, "条目只钉 mp：count 取全局 2，source 仍是 entry（确实单独设过东西）");

/* ---------- §6 storeRow / inspectWorkflows：读侧三处同源之二 ---------- */
const rowOn = storeRow(wfStore, metaOf("img-on"), {}, settingsStore);
const rowPlain = storeRow(wfStore, metaOf("img-plain"), {}, settingsStore);
const rowVid = storeRow(wfStore, metaOf("vid-on"), {}, settingsStore);
eqJson(rowOn.settingsRaw, { perWorkflow: true, mp: 2, count: 3 }, "storeRow：settingsRaw 是条目自己的原始值（面板勾选框读它）");
eqJson(rowOn.settingsEffective, { mp: 2, count: 3, source: "entry" }, "storeRow：settingsEffective 是这次跑真正会用到的数（面板显示的就是它）");
eq(rowPlain.settingsRaw, null, "storeRow：没勾选的条目 settingsRaw 是 null（不是 {}）");
eqJson(rowPlain.settingsEffective, { mp: 1, count: 2, source: "global" }, "storeRow：没勾选也给出 effective（消费端不用自己拼全局）");
eqJson(rowVid.settingsEffective, { mp: 1.5, count: 1, source: "entry" }, "storeRow：video 行同样按恒 1 报 effective.count");
eqJson(rowOn.defaults, {}, "storeRow：defaults 语义没被改动（0.5.0 的字段仍是条目默认参数）");
/* 0.9.8 需求①：mainImageSized 从面板契约行里撤掉（识别整条撤销，字段跟着没了）；其余字段一个不少。 */
for (const key of ["name", "kind", "source", "family", "slots", "defaults", "bindings", "placeholders", "updatedAt", "tags", "order", "skill", "twoPass"]) {
	ok(key in rowPlain, `storeRow 既有字段 ${key} 还在（面板 GET /workflows 的契约行不缩水）`);
}
const rowBare = storeRow(wfStore, metaOf("img-plain"), {});
eq(rowBare.settingsRaw, null, "storeRow 三参调用（既有测试与旧调用方）不报错");
eq(typeof rowBare.settingsEffective?.mp, "number", "三参调用也给出 effective（全局口径取自兜底 settings store —— 0.9.5 #19 后那份住在数据目录，不再住包目录）");
eq(rowBare.settingsEffective.source, "global", "没勾选的条目在三参形态下同样是 global 来源");
const inspected = inspectWorkflows(wfStore, {}, { kind: "image", settingsStore });
const insOn = inspected.entries.find((row) => row.name === "img-on");
const insPlain = inspected.entries.find((row) => row.name === "img-plain");
eqJson(insOn.settingsRaw, { perWorkflow: true, mp: 2, count: 3 }, "comfy_inspect：settingsRaw 与面板行同源");
eqJson(insOn.settingsEffective, { mp: 2, count: 3, source: "entry" }, "comfy_inspect：settingsEffective 同源（模型据此读数，不用自己猜）");
eq(insPlain.settingsRaw, null, "comfy_inspect：没勾选的条目也是 null");
/* 同上：0.9.8 需求① 之后 comfy_inspect 的行里没有 mainImageSized（lib/inspect.js 不再给这个字段）。 */
for (const key of ["name", "kind", "family", "slots", "slotNames", "defaults", "order", "tags", "twoPass", "skill", "skillPath"]) {
	ok(key in insPlain, `comfy_inspect 既有字段 ${key} 保留（0.5.0 的 comfy_inspect 契约不缩水）`);
}
const insBare = inspectWorkflows(wfStore, {}, { kind: "image" });
eq(insBare.entries.some((row) => row.settingsRaw !== undefined), true, "没传 settingsStore 的 comfy_inspect 也带这两个字段（行形状稳定，值退到 config 口径）");

/* ---------- §7 目录段：文本、位置、缓存失效 ---------- */
const catalog = () => workflowsCatalogSection(wfStore, {});
const fragment = (name) => {
	const at = catalog().indexOf(`"${name}"`);
	if (at === -1) throw new Error(`目录段里找不到条目 ${name}`);
	const next = catalog().indexOf(" · ", at);
	return catalog().slice(at, next === -1 ? catalog().length : next);
};
const onFrag = fragment("img-on");
ok(onFrag.includes(" [mp=2 count=3]"), `勾选条目行里有 " [mp=2 count=3]"（实得 ${JSON.stringify(onFrag)}）`);
ok(onFrag.indexOf(" slots:") > onFrag.indexOf("[mp=2 count=3]"), "标记排在 slots: 之前（沿用 t6 的行形状：先标记后槽位）");
ok(onFrag.indexOf("[stored]") < onFrag.indexOf("[mp=2 count=3]"), "标记排在 [stored] 之后（不拆既有片段）");
ok(!fragment("img-plain").includes("[mp="), "没勾选的条目行里没有任何数值标记（目录段不为 0.5.0 条目付字数）");
ok(!fragment("img-flag-only").includes("[mp="), "勾选但没钉值的条目也不显示数值（显示了就是假信息）");
const vidFrag = fragment("vid-on");
ok(vidFrag.includes("[mp=1.5]"), "video 条目显示自己的 mp");
ok(!vidFrag.includes("count="), "video 条目不显示 count（存了也不作数，显示出来就是撒谎）");
const calls = { graphOf: 0 };
const spyStore = { list: () => wfStore.list(), graphOf: (name) => { calls.graphOf += 1; return wfStore.graphOf(name); } };
workflowsCatalogSection(spyStore, {});
const afterFirst = calls.graphOf;
workflowsCatalogSection(spyStore, {});
eq(calls.graphOf, afterFirst, "第二次组装不再读图：facts 缓存命中（settings 标记不额外付一次解析）");
wfStore.updateMeta("img-on", { settings: { perWorkflow: true, mp: 2.4, count: 5 } });
ok(fragment("img-on").includes("[mp=2.4 count=5]"), "updateMeta 之后目录段标记跟着变（updatedAt 没刷，缓存键必须带 settings，否则面板改完到刷新前都显示旧值）");
wfStore.updateMeta("img-on", { settings: null });
ok(!fragment("img-on").includes("[mp="), "清除勾选后标记即时消失");
wfStore.updateMeta("img-on", { settings: { perWorkflow: true, mp: 2, count: 3 } });
ok(fragment("img-on").includes("[mp=2 count=3]"), "重新勾选又即时出现（同一进程内三次都正确，缓存不粘连）");

/* ---------- §8 运行时优先级：工具显式 > 条目 > 全局 ---------- */
setSettingsStore(settingsStore);
try {
	eq(resolveDrawCount({}, "image", undefined, metaOf("img-on")), 3, "条目勾了 count=3 → 跑 3 张（不勾就是全局 2）");
	eq(resolveDrawCount({}, "image", undefined, metaOf("img-plain")), 2, "没勾选的条目：全局 imageCount=2");
	eq(resolveDrawCount({}, "image", 5, metaOf("img-on")), 5, "工具显式传 count 压过条目（用户当场要 5 张）");
	eq(resolveDrawCount({}, "image", undefined, null), 2, "没有条目对象时就是全局值（0.5.0 的解析路径原样）");
	eq(resolveDrawCount({}, "video", undefined, metaOf("vid-on")), 1, "video 恒 1：条目里存了 5 也不作数（条目档位抬不高 video）");
	eq(resolveDrawCount({}, "video", 4, metaOf("vid-on")), 4, "显式参数仍压过 kind 缺省：0.5.0 既有语义，本任务只让「条目存的 count」对 video 无效，没改动显式档位的顺序（要收紧就另开任务翻这条 pin）");
	eq(resolveDrawCount({}, "tts", undefined, metaOf("tts-plain")), 3, "tts 走全局 ttsCount（条目级口径根本不参与）");
	eq(resolveDrawCount({}, "edit", undefined, { ...metaOf("img-on"), kind: "edit" }), 3, "edit 也吃条目 count（kind 在允许集合里）");
	eq(resolveDrawCount({}, "outpaint", undefined, { ...metaOf("img-on"), kind: "outpaint" }), 3, "outpaint 同上");
	throwsWith(() => resolveDrawCount({}, "image", 99, null), "count", "工具显式越界仍然抛（既有行为不变）");
	const inject = RUN_PREPARE_STEPS.find((step) => step.id === "selector-inject");
	ok(inject !== undefined, 'RUN_PREPARE_STEPS 里有 id="selector-inject"');
	const stateOn = { kind: "image", config: {}, entry: metaOf("img-on"), params: {}, baseParams: {}, entryHasSelector: true, entryHasWH: false, sizeProvided: false, sessionCwd: wfDir };
	await inject.run(stateOn);
	eq(stateOn.baseParams.megapixel, 2, "条目 mp=2 → 注入节点的是 2MP，不是全局 1MP（契约的正例）");
	eq(stateOn.baseParams.multiple, globalImageMultiple, "对齐步长仍取全局：条目级只管 mp，不许改动节点对齐口径");
	const statePlain = { kind: "image", config: {}, entry: metaOf("img-plain"), params: {}, baseParams: {}, entryHasSelector: true, entryHasWH: false, sizeProvided: false, sessionCwd: wfDir };
	await inject.run(statePlain);
	eq(statePlain.baseParams.megapixel, 1, "没勾选的条目：注入全局 1MP（0.5.0 逐字行为）");
	const stateVid = { kind: "video", config: {}, entry: metaOf("vid-on"), params: {}, baseParams: {}, entryHasSelector: true, entryHasWH: false, sizeProvided: false, sessionCwd: wfDir };
	await inject.run(stateVid);
	eq(stateVid.baseParams.megapixel, 1.5, "video 条目自己的 mp 也注入（面板行是 videoMp，条目覆盖的是同一格）");
	eq(stateVid.baseParams.multiple, globalVideoMultiple, "video 的对齐步长也仍是全局值");
	const defaultsStep = RUN_PREPARE_STEPS.find((step) => step.id === "size-defaults");
	ok(defaultsStep !== undefined, 'RUN_PREPARE_STEPS 里有 id="size-defaults"');
	const dimsOn = { kind: "image", config: {}, entry: metaOf("wh-on"), params: {}, baseParams: {}, entryHasSelector: false, entryHasWH: false, sizeProvided: false, sessionCwd: wfDir };
	const dimsPlain = { kind: "image", config: {}, entry: metaOf("wh-plain"), params: {}, baseParams: {}, entryHasSelector: false, entryHasWH: false, sizeProvided: false, sessionCwd: wfDir };
	await defaultsStep.run(dimsOn);
	await defaultsStep.run(dimsPlain);
	ok(Number.isFinite(dimsOn.baseParams.width) && Number.isFinite(dimsPlain.baseParams.width), "两条路径都派生出宽高（size-defaults 步确实在跑）");
	const areaOn = dimsOn.baseParams.width * dimsOn.baseParams.height;
	const areaPlain = dimsPlain.baseParams.width * dimsPlain.baseParams.height;
	ok(Math.abs(areaOn / areaPlain - 2) < 0.15, `条目 mp=2 / 全局 mp=1 ⇒ 派生面积比约 2（对齐步长取整会带来几个百分点的偏差，实得 ${(areaOn / areaPlain).toFixed(3)}）`);
	const adviceSlots = deriveSlots(WH_GRAPH, [{ node: "1", input: "width", ph: "width" }, { node: "1", input: "height", ph: "height" }]);
	const adviceOn = aspectRatioSizeAdvice(adviceSlots, "image", "16:9", {}, metaOf("wh-on"));
	const advicePlain = aspectRatioSizeAdvice(adviceSlots, "image", "16:9", {}, metaOf("wh-plain"));
	const pixelsOf = (text) => {
		const m = /(\d+)x(\d+)/.exec(text);
		return m === null ? 0 : Number(m[1]) * Number(m[2]);
	};
	ok(pixelsOf(adviceOn) > 0 && pixelsOf(advicePlain) > 0, `比例冲突的建议尺寸里带得出像素对（on=${JSON.stringify(adviceOn)} plain=${JSON.stringify(advicePlain)}）`);
	ok(Math.abs(pixelsOf(adviceOn) / pixelsOf(advicePlain) - 2) < 0.08, "建议尺寸也跟着条目 mp 走：条目 mp=2 的建议像素面积约为全局的 2 倍（说一套做一套就会把模型引到错的尺寸上）");
	const noWH = aspectRatioSizeAdvice(deriveSlots(SEL_GRAPH, [{ node: "1", input: "megapixels", ph: "megapixels" }]), "image", "16:9", {}, metaOf("sel-on"));
	ok(noWH.includes("does not bind BOTH width and height"), "宽高都没绑的条目：建议仍是那句「不要带 size」（既有分支没被条目参数碰坏）");
} finally {
	setSettingsStore(null);
}
const bundleSettings = createSettingsStore(resolveDataDir({ bundleDir: ROOT }).dir, { log: spyLog });
eq(resolveDrawCount({}, "image", undefined, null), bundleSettings.resolveImageCount({}), "撤掉注入的 settings store 之后不残留（回到 #19 的数据目录兜底口径：期望与产品读同一份文件，不写死数字）");
eq(resolveDrawCount({}, "image", undefined, metaOf("img-on")), 3, "条目档位不依赖注入的 settings store（显式 > 条目 > 全局，条目那层始终在）");

/* ---------- §9 口径唯一：只有一份规则，路由只做 400 映射 ---------- */
const SETTINGS_SRC = readFileSync(join(ROOT, "lib", "settings.js"), "utf8");
const WF_SRC = readFileSync(join(ROOT, "lib", "workflows.js"), "utf8");
const ROUTES_SRC = readFileSync(join(ROOT, "lib", "routes", "workflows.js"), "utf8");
const INDEX_SRC = readFileSync(join(ROOT, "index.js"), "utf8");
ok(WF_SRC.includes('import { normalizeEntrySettings, sanitizeEntrySettings } from "./settings.js";'), "store 层不自建规则：直接 import lib/settings.js 的同一份校验");
eq(countOf(WF_SRC, "MP_MIN") + countOf(WF_SRC, "COUNT_MIN"), 0, "lib/workflows.js 里没有第二套数值窗口");
eq(countOf(ROUTES_SRC, "MP_MIN") + countOf(ROUTES_SRC, "COUNT_MIN"), 0, "routes 里也没有第二套数值窗口");
ok(!ROUTES_SRC.includes("perWorkflow ==="), "routes 不参与判定「勾没勾」：只转发与映射错误");
eq(countOf(ROUTES_SRC, "error instanceof WorkflowValidationError || error instanceof SettingsValidationError"), 2, "/save 与 /meta 两个 catch 都把 SettingsValidationError 映射成 400");
eq(countOf(ROUTES_SRC, "settings: parsed.settings"), 1, "/workflows/save 把 settings 交给 store.save");
eq(countOf(ROUTES_SRC, "settings: parsed?.settings"), 1, "/workflows/meta 把 settings 交给 store.updateMeta");
eq(countOf(ROUTES_SRC, "settingsRaw:"), 2, "面板行与单条目详情行都透出 settingsRaw（编辑页要显示当前勾选）");
eq(countOf(ROUTES_SRC, "settingsEffective:"), 2, "两处都透出 settingsEffective");
ok(SETTINGS_SRC.includes("export function normalizeEntrySettings") && SETTINGS_SRC.includes("export function sanitizeEntrySettings"), "严格校验 + 宽容读取两个导出都在 lib/settings.js（一处规则）");
ok(SETTINGS_SRC.includes("VIDEO_DRAW_COUNT"), "video 恒 1 是命名常量，不是散落的魔法数");
eq(countOf(WF_SRC, "normalizeEntrySettings(settings, kind)"), 2, "save 的写前校验与落库校验是同一句（两处调用一份规则），updateMeta 另按条目 kind 调一次");
ok(INDEX_SRC.includes("JSON.stringify(meta.settings ?? null)"), "目录段缓存键含 settings（§7 的即时性靠它）");
ok(INDEX_SRC.includes("kindTakesEntryCount(meta.kind)"), "目录段的 count 片段按 kind 决定（video 不显示）");
ok(INDEX_SRC.includes("[mp=") && INDEX_SRC.includes("count="), "目录段标记片段只在 index.js 一处拼装");

/* ---------- §10 outpaint 没有「百万像素」这档（R2 C3-B / t16）----------
   需求⑦ 落地时把 mp 当成「TTS 以外四个 kind 通用」，但 outpaint 的尺寸来自输入图 + 图自身的外扩：
   lib/pixels.js resolveSizeDefaults 对 outpaint 直接返回 null（:304 的文档 + :312 的 kind 判定），
   lib/runtime.js 里两个消费 mp 的步骤（selector-inject、size-defaults）的 applies 也把 outpaint 排除在外。
   于是条目级 mp 对 outpaint 是个死数字：面板显示它，目录段与 comfy_inspect 还对外喊 ` [mp=…]`，模型读到的
   是一个永远不会生效的像素预算。
   修法：一处 kind 门 kindTakesEntryMp 决定条目档与全局档，读侧答 mp:null，片段里不出现 mp=。存的值本身
   原样保留 —— 面板今天还在发这个键，改成 400 会当场打断能用的保存，而静默删掉用户敲过的数字违反这个文件
   「非法值是拒绝、绝不静默修正」的口径（契约允许二选一，这里选读侧置 null，并把选定的行为在测试里钉死）。 */
const OUT_GRAPH = {
	"1": node("CheckpointLoaderSimple", { ckpt_name: "sd.safetensors" }),
	"2": node("CLIPTextEncode", { text: "a cat" }),
	"3": node("LoadImage", { image: "example-ref.png" }),
	"4": node("ImagePadForOutpaint", { image: ["3", 0], width: 1024, height: 1024, left: 64, top: 64, right: 64, bottom: 64 }),
	"5": node("VAEEncode", { pixels: ["4", 0], vae: ["1", 2] }),
	"6": node("KSampler", { model: ["1", 0], positive: ["2", 0], latent_image: ["5", 0], seed: 7, steps: 20, cfg: 6 }),
	"7": node("VAEDecode", { samples: ["6", 0], vae: ["1", 2] }),
	"8": node("SaveImage", { images: ["7", 0], filename_prefix: "ComfyUI" }),
};
const OUT_SETTINGS = { perWorkflow: true, mp: 1.2, count: 4 };
const outStoreDir = join(freshDir("dsh-per-entry-outpaint-"), "store");
const outStore = createWorkflowStore(outStoreDir, { log: spyLog });
const outMeta = (name) => outStore.list().find((row) => row.name === name);
const outRaw = (name) => {
	const dump = JSON.parse(readFileSync(join(outStoreDir, "index.json"), "utf8"));
	return dump.entries?.[name] ?? dump[name];
};
outStore.save({ name: "out-on", kind: "outpaint", graph: OUT_GRAPH, bindings: PROMPT_BINDING, defaults: {}, tags: ["op"], order: 1, settings: OUT_SETTINGS });
outStore.save({ name: "out-mp-only", kind: "outpaint", graph: OUT_GRAPH, bindings: PROMPT_BINDING, defaults: {}, tags: ["op"], order: 2, settings: { perWorkflow: true, mp: 1.2 } });
outStore.save({ name: "out-plain", kind: "outpaint", graph: OUT_GRAPH, bindings: PROMPT_BINDING, defaults: {}, tags: ["op"], order: 3 });
outStore.save({ name: "out-sel-on", kind: "outpaint", graph: SEL_GRAPH, bindings: [{ node: "1", input: "megapixels", ph: "megapixel" }], defaults: {}, tags: ["op"], order: 4, settings: OUT_SETTINGS });
outStore.save({ name: "ed-on", kind: "edit", graph: WF_GRAPH, bindings: PROMPT_BINDING, defaults: {}, tags: ["ed"], order: 5, settings: OUT_SETTINGS });
const INSPECT_SRC = readFileSync(join(ROOT, "lib", "inspect.js"), "utf8");

/* kind 门本身：一份定义，两处消费，逐字段而非一刀切 */
eqJson(["image", "edit", "video"].map(kindTakesEntryMp), [true, true, true], "image/edit/video 有百万像素这档（video 哪怕某张图没 selector 也留着：该 kind 可能有，全局对照档就是 videoMp）");
eqJson(["outpaint", "tts", "nope"].map(kindTakesEntryMp), [false, false, false], "outpaint 与 tts 没有这档（未知 kind 也没有）");
ok(kindAcceptsEntrySettings("outpaint") === true && kindTakesEntryCount("outpaint") === true && kindTakesEntryMp("outpaint") === false, "outpaint 收 count、不收 mp：适用性是逐字段的，没把 outpaint 整个踢出需求⑦");
ok(SETTINGS_SRC.indexOf("export function kindTakesEntryMp") > SETTINGS_SRC.indexOf("export function kindTakesEntryCount") && SETTINGS_SRC.indexOf("export function kindTakesEntryMp") < SETTINGS_SRC.indexOf("function globalMpSpec"), "kindTakesEntryMp 紧邻 kindTakesEntryCount、同风格：两块 kind 规则放在一起才看得见");
eq(countOf(SETTINGS_SRC, "kindTakesEntryMp("), 3, "mp 的 kind 门只有一份：定义 + 条目档 + 全局档，没有第三处规则可漂移");
eq(countOf(INDEX_SRC, "kindTakesEntryMp(meta.kind)"), 1, "片段里的 mp 与 count 各自问一个 kind 门，都只问一次（目录段与 inspect 共用同一段代码）");

/* 条目档：outpaint 存的 mp 连「钉住了」都不算 */
eqJson(entrySizeCountOverride(OUT_SETTINGS, "outpaint"), { mp: null, count: 4 }, "outpaint 条目存的 mp 不进条目档；count 照旧进");
eqJson(entrySizeCountOverride({ perWorkflow: true, mp: 1.2 }, "outpaint"), { mp: null, count: null }, "只存 mp 的 outpaint 条目等于没钉任何东西（交给全局，source 不会是 entry）");
eqJson(entrySizeCountOverride(OUT_SETTINGS, "edit"), { mp: 1.2, count: 4 }, "同一份 settings 挂在 edit 上两档都认：门按 kind 判，不是把 mp 档整个削掉");

/* 写侧：选定「原样收下」，既不是 400 也不是静默删键 */
eqJson(normalizeEntrySettings(OUT_SETTINGS, "outpaint"), OUT_SETTINGS, "save/meta 对 outpaint 的 mp 原样收下（选读侧置 null 而非 400：面板今天还在发这个键）");
rejects(() => normalizeEntrySettings(OUT_SETTINGS, "tts"), "tts", "tts 仍然整份拒绝：t16 没顺手放宽别的 kind");
eqJson(outRaw("out-on")[ENTRY_SETTINGS_KEY], OUT_SETTINGS, "index.json 里 outpaint 条目真的存着这个 mp（读侧的 null 不是靠删数据实现）");
outStore.updateMeta("out-on", { order: 6 });
eqJson(outRaw("out-on")[ENTRY_SETTINGS_KEY], OUT_SETTINGS, "updateMeta 只改 order：mp 与 count 都还在（局部补丁不吃 kind 门）");
eq(outRaw("out-sel-on")[ENTRY_SETTINGS_KEY].count, 4, "带 selector 的 outpaint 条目同样落库（这条路径没有别的静默丢弃）");

/* 读侧：settingsEffective.mp = null 的含义是「这个 kind 没有百万像素口径」 */
eqJson(effectiveEntrySettings(settingsStore, {}, outMeta("out-on")), { mp: null, count: 4, source: "entry" }, "outpaint 勾选条目：count 走条目档、mp 不适用，source 按真钉住的那一项判");
eqJson(effectiveEntrySettings(settingsStore, {}, outMeta("out-mp-only")), { mp: null, count: 1, source: "global" }, "只存 mp 的 outpaint 条目：可生效字段一个都没钉 ⇒ 全局 outpaintCount=1");
eqJson(effectiveEntrySettings(settingsStore, {}, outMeta("out-plain")), { mp: null, count: 1, source: "global" }, "没勾选的 outpaint 条目：完全跟随全局，与 0.5.0 一致");
eqJson(effectiveEntrySettings(settingsStore, {}, outMeta("ed-on")), { mp: 1.2, count: 4, source: "entry" }, "对照组：同样的 settings 在 edit 条目上 mp 生效（可适用的 kind 一点没退）");
eq(effectiveEntrySettings(null, {}, outMeta("out-on")).mp, null, "没有 settings store（三参老调用路径）也不给 outpaint 编一个 mp");
eq(resolveDrawCount({}, "outpaint", undefined, outMeta("out-on")), 4, "运行时同理：outpaint 条目级重抽数仍然生效（只关掉不适用字段，没顺手收紧 count）");

/* 面板行与 inspect 行：raw 如实，effective 说不适用 */
const outRow = storeRow(outStore, outMeta("out-on"), {}, settingsStore);
eqJson(outRow.settingsRaw, OUT_SETTINGS, "面板行 settingsRaw 如实回读存的值（编辑页输入框显示什么是这个字段说话）");
eq(outRow.settingsEffective.mp, null, "面板行 settingsEffective.mp = null ⇒ 编辑页据此隐藏 mp 控件（不在客户端按 kind 再推一遍）");
eq(outRow.settingsEffective.count, 4, "count 控件照旧显示条目值");
const outInspect = inspectWorkflows(outStore, {}, { kind: "outpaint", settingsStore }).entries.find((row) => row.name === "out-on");
eqJson(outInspect.settingsRaw, OUT_SETTINGS, "comfy_inspect 的条目行同样如实回读");
eq(outInspect.settingsEffective.mp, null, "模型读到的也是「不适用」，不是别的 kind 的数（面板/目录段/inspect 三处同源）");
ok(ROUTES_SRC.includes("kindTakesEntryMp") && INSPECT_SRC.includes("kindTakesEntryMp"), "routes 与 inspect 的注释写明这条口径：两处只转发，不自己按 kind 判定");

/* 片段：目录段与 comfy_inspect 都不再对 outpaint 喊 mp */
eq(entrySettingsMarkFragment(OUT_SETTINGS, { kind: "outpaint" }), " [count=4]", "片段：outpaint 不出现 mp=，count 照旧");
eq(entrySettingsMarkFragment({ perWorkflow: true, mp: 1.2 }, { kind: "outpaint" }), "", "只存 mp 的 outpaint 条目整段不出现（不承诺一个不会生效的数字）");
eq(entrySettingsMarkFragment(OUT_SETTINGS, { kind: "edit" }), " [mp=1.2 count=4]", "edit 照旧两个字段都显示");
eq(entrySettingsMarkFragment(OUT_SETTINGS, { kind: "video" }), " [mp=1.2]", "video 显示 mp、不显示 count（t7 的行为一字未动）");
eq(entrySettingsMarkFragment(OUT_SETTINGS, { kind: "tts" }), "", "tts 连 mp 也不出：与 outpaint 同一条 kind 门（该 kind 没有像素尺寸；store 层根本不收 tts 的 settings，这段只是第二道防线）");
const outCat = workflowsCatalogSection(outStore);
const outCatLine = outCat.split("\n").find((line) => line.includes("(kind=outpaint)"));
ok(outCatLine !== undefined, "目录段真的有 outpaint 这一行");
ok(outCatLine.includes('"out-on" (tags: op) [stored] [count=4] slots:'), `目录段 outpaint 行只显示 count（标记顺序按 0.6.0 落地的版本：tags 之后、slots 之前）：${JSON.stringify(outCatLine.slice(0, 240))}`);
ok(!outCatLine.includes("mp="), "目录段 outpaint 那一行完全没有 mp=（不再对模型承诺像素预算）");
const edCatLine = outCat.split("\n").find((line) => line.includes("(kind=edit)"));
ok(edCatLine !== undefined && edCatLine.includes('"ed-on" (tags: ed) [stored] [mp=1.2 count=4] slots:'), "对照：同一份 settings 在 edit 行照旧显示两个字段（顺序与空格一字不差）");
ok(INDEX_SRC.includes("entrySettingsMarkFragment(row.settingsRaw ?? null, row)"), "comfy_inspect 的渲染行调用同一个片段生成器 ⇒ 它对 outpaint 同样不显示 mp=");
eq(countOf(INDEX_SRC, ' [${parts.join(" ")}]'), 1, "片段字符串仍然只有一处拼装（两个展示面不可能漂移）");

/* 运行时：outpaint 根本不进那两条消费 mp 的路；条目存什么 mp 都不改变注入参数 */
const triggerState = (kind, entry, entryHasSelector) => ({ kind, config: {}, entry, params: {}, baseParams: {}, entryHasSelector, entryHasWH: false, sizeProvided: false, sizeMode: "auto", sessionCwd: outStoreDir });
const stepById = (id) => RUN_PREPARE_STEPS.find((step) => step.id === id);
for (const id of ["size-context", "stop-gate", "selector-inject", "size-defaults"]) {
	const step = stepById(id);
	ok(step !== undefined && typeof step.applies === "function", `RUN_PREPARE_STEPS 里有 ${id} 且带 applies`);
	ok(step.applies(triggerState("outpaint", outMeta("out-sel-on"), true)) === false, `${id} 对 outpaint 不启用（条目绑了 ResolutionSelector、尺寸一个都没给也不启用）`);
}
ok(stepById("selector-inject").applies(triggerState("image", metaOf("sel-on"), true)) === true, "对照：同一份夹具换成 image 就启用 ⇒ 上面的 false 是 kind 决定的，不是夹具缺字段");
ok(stepById("size-defaults").applies(triggerState("image", metaOf("wh-plain"), false)) === true, "对照：size-defaults 对无 selector 的 image 启用");
const outInjectOn = triggerState("outpaint", outMeta("out-on"), true);
const outInjectPlain = triggerState("outpaint", outMeta("out-plain"), true);
await stepById("selector-inject").run(outInjectOn);
await stepById("selector-inject").run(outInjectPlain);
eq(outInjectOn.baseParams.megapixel, outInjectPlain.baseParams.megapixel, "就算 outpaint 被叫进这一步，注入的 mp 也与「条目没设置」逐字相同：存的 1.2 漏不进参数");
ok(outInjectOn.baseParams.megapixel !== 1.2, "条目存的 1.2 确实没被注入（拿到的是全局口径的值）");
eq(outInjectOn.baseParams.multiple, outInjectPlain.baseParams.multiple, "对齐步长同样不变（它本来就是全局口径）");
const outDims = triggerState("outpaint", outMeta("out-on"), false);
await stepById("size-defaults").run(outDims);
eqJson(outDims.baseParams, {}, "size-defaults 被叫到也不给 outpaint 派生宽高（resolveSizeDefaults 对该 kind 返回 null）");
for (const mp of [1, 1.2, 2.5]) eq(resolveSizeDefaults({ kind: "outpaint", mp, multiple: 64, sizeProvided: false, entryHasWH: false }), null, `resolveSizeDefaults(outpaint, mp=${mp}) 恒 null：该 kind 的尺寸不是由百万像素决定（契约 ⑤ 的直证）`);
ok(aspectRatioSizeAdvice(deriveSlots(WH_GRAPH, [{ node: "1", input: "width", ph: "width" }, { node: "1", input: "height", ph: "height" }]), "outpaint", "16:9", {}, outMeta("out-on")).includes("does not bind BOTH width and height"), "比例冲突的建议尺寸那一路也对 outpaint 关闭 ⇒ 条目 mp 连建议文案都影响不到（最后一个可能的泄漏口）");

/* ---------- 清理与收尾 ---------- */
for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
if (failed > 0) {
	console.error(`verify-per-entry-settings: ${failed}/${checks} FAILED`);
	process.exit(1);
}
console.log(`verify-per-entry-settings: ${checks} checks passed`);
