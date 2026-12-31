/* verify-mp-limits.mjs — 0.7.1 需求④：百万像素的【两把尺】（t2）
 *
 * 需求拍板（docs/0.7.1-decisions.md D1）：
 *   全局默认上限 2.5 → 4；「为该工作流单独设置」不再受全局上限约束，放宽到 ResolutionSelector
 *   节点自身的硬上限 16。默认尺寸（谁都没点名 size 时那次自动换算）仍旧只到 MP_MAX=4，
 *   不跟着放宽到 16 —— 16 是【用户点名给某一条 API】才允许的量，不是每次调用白拿的量。
 *
 * 盯的六件事：
 *   §A lib/pixels.js 的常量：MP_MIN 0.5 不变、MP_MAX=4、NODE_MP_MAX 仍 16、multiple 两把尺不动；
 *   §B index.js 的 Config schema：imageMp/editMp/videoMp 三处的 min/max 由 import 自动变成 0.5–4，
 *      并把实际区间打印出来（4 过、4.1 拒且报文带 maximum=4）；
 *   §C settings store：parsePatch 对 4 收、4.1 抛（文案带 0.5–4）；resolve 路径仍 clamp；
 *      fallback 没动（imageMp/editMp 1、videoMp 0.5）；
 *   §D 条目尺：8／16／2.6 现在合法（2.6 是「不再被 2.5 卡住」的直接证据），16.1 拒且文案带 0.5–16，
 *      0.4 拒，没勾 perWorkflow 仍拒 mp/count；读侧对 17 仍旧宽容成 null；
 *   §E 默认尺寸 clamp 仍旧只到 MP_MAX（不是 NODE_MP_MAX）；
 *   §F 源码层没有旧的 2.5 残留：客户端滑杆 max 是 "4"、条目框上限常量是 16、index.js 三处仍是 .max(MP_MAX)。
 *
 * 全程离线：写盘只进 os.tmpdir() 的 mkdtemp，不碰 store/、tmp/、sessions/，也不连 ComfyUI。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MP_MAX, MP_MIN, MULT_MAX, MULT_MIN, NODE_MP_MAX, NODE_MP_MIN, NODE_MULT_MAX, NODE_MULT_MIN, UPSCALE_DEFAULT_MP, UPSCALE_MAX_MP, UPSCALE_MIN_MP, defaultWH, resolveSizeDefaults } from "../lib/pixels.js";
import { COUNT_MAX, COUNT_MIN, SIZE_KEYS, SettingsValidationError, VIDEO_KEYS, createSettingsStore, entrySizeCountOverride, normalizeEntrySettings, sanitizeEntrySettings } from "../lib/settings.js";
import { Config } from "../index.js";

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
const eqPairs = (actualPairs, expectedPairs, what) => {
	checks += 1;
	const a = JSON.stringify(actualPairs);
	const b = JSON.stringify(expectedPairs);
	if (a !== b) {
		failed += 1;
		console.error(`FAIL: ${what} —— 期望 ${b}，实得 ${a}`);
	}
};
const countOf = (haystack, needle) => {
	let n = 0;
	for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) n += 1;
	return n;
};
/** 必须抛 SettingsValidationError，且消息里带上指定片段。 */
const rejectsSettings = (fn, named, what) => {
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
			console.error(`FAIL: ${what} —— 报错没有点名 ${JSON.stringify(named)}：${message}`);
		}
	}
};
const scratch = [];
const freshDir = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratch.push(dir);
	return dir;
};
const ROOT = join(import.meta.dirname, "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const warns = [];
const spyLog = { warn: (m) => warns.push(String(m)), log() {} };

/* ---------- §A 常量：两把尺各是多少 ---------- */
eq(MP_MIN, 0.5, "全局尺下限 MP_MIN 仍是 0.5（需求④只动上限）");
eq(MP_MAX, 4, "全局尺上限 MP_MAX＝4（旧值 2.5）");
eq(NODE_MP_MAX, 16, "节点硬上限 NODE_MP_MAX 仍是 16，同时也是条目尺的上限");
eq(NODE_MP_MIN, 0.1, "节点尺下限 NODE_MP_MIN 仍是 0.1（那是节点自己的下限，不是条目尺的下限）");
ok(MP_MIN < MP_MAX && MP_MAX < NODE_MP_MAX, `两把尺确实是 MP_MIN(${MP_MIN}) < MP_MAX(${MP_MAX}) < NODE_MP_MAX(${NODE_MP_MAX})：条目比全局宽，全局不是随口抄来的节点值`);
eq(MULT_MIN, 1, "对齐步长下限仍是 1（本次不动 multiple）");
eq(MULT_MAX, 256, "对齐步长上限仍是 256");
eq(NODE_MULT_MIN, 8, "节点 multiple 下限仍是 8");
eq(NODE_MULT_MAX, 128, "节点 multiple 上限仍是 128（放宽 mp 不顺手放宽它）");

/* ---------- §B index.js 的 Config schema：三处 max 自动跟着 MP_MAX 变成 4 ---------- */
/* schemastery 3.18.5：Config.dict[key] 本身就是校验函数（越界直接 throw，报文给出边界），
   边界同时挂在 field.meta 上。两个方向都测：meta 打出来给人看（这就是「打印实际 min/max」的证据），
   字段函数再拿真实值各验一遍。schemastery 没有 safeParse，所以这里手写捕获。 */
const throwsIncluding = (fn, needle, what) => {
	checks += 1;
	try {
		const got = fn();
		failed += 1;
		console.error(`FAIL: ${what} —— 应该抛错，却返回 ${JSON.stringify(got)}`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (!message.includes(needle)) {
			failed += 1;
			console.error(`FAIL: ${what} —— 报错没有包含 ${JSON.stringify(needle)}：${message}`);
		}
	}
};
for (const key of ["imageMp", "editMp", "videoMp"]) {
	const field = Config.dict[key];
	const meta = field.meta ?? {};
	console.log(`Config.${key}: meta.min=${meta.min}、meta.max=${meta.max}、meta.default=${meta.default}`);
	eq(meta.min, MP_MIN, `Config.${key} 的 meta 下界＝MP_MIN（0.5）`);
	eq(meta.max, MP_MAX, `Config.${key} 的 meta 上界＝MP_MAX＝4（不是旧的 2.5，也不是条目尺的 16）`);
	eq(field(MP_MIN), MP_MIN, `Config.${key} 收 ${MP_MIN}`);
	eq(field(MP_MAX), MP_MAX, `Config.${key} 收 ${MP_MAX}`);
	throwsIncluding(() => field(MP_MAX + 0.1), `<= ${MP_MAX}`, `Config.${key} 拒 ${MP_MAX + 0.1}（报文给出上界 ${MP_MAX}）`);
	throwsIncluding(() => field(MP_MIN - 0.1), `>= ${MP_MIN}`, `Config.${key} 拒 ${MP_MIN - 0.1}（报文给出下界 ${MP_MIN}）`);
	eq(field(2.5), 2.5, `Config.${key} 现在收 2.5（它只是 0.5–4 窗口里的普通值了）`);
	throwsIncluding(() => field(8), `<= ${MP_MAX}`, `Config.${key} 仍拒 8：条目尺的 16 不漏进全局 Config（两把尺不串）`);
}
eq(Config.dict.imageMp(undefined), 1, "imageMp 的缺省仍是 1");
eq(Config.dict.editMp(undefined), 1, "editMp 的缺省仍是 1");
eq(Config.dict.videoMp(undefined), 0.5, "videoMp 的缺省仍是 0.5");
ok(/0\.5–4/.test(String(Config.dict.imageMp.meta?.description ?? "")), "imageMp 的描述文案写的是 0.5–4（宿主 Config 界面读的就是这句）");
ok(/0\.5–4/.test(String(Config.dict.videoMp.meta?.description ?? "")), "videoMp 的描述文案同样写 0.5–4");
ok(/16/.test(String(Config.dict.imageMp.meta?.description ?? "")), "imageMp 描述里点明「单条工作流可到节点硬上限 16」（两把尺在 Config 文案里就说清）");

/* ---------- §C settings store：全局那把尺的存／校验／解析 ---------- */
eqPairs(
	SIZE_KEYS.filter((spec) => /Mp$/.test(spec.key)).map((spec) => [spec.key, spec.min, spec.max]),
	[["imageMp", MP_MIN, MP_MAX], ["editMp", MP_MIN, MP_MAX]],
	"SIZE_KEYS 里两枚 mp 键的窗口就是全局尺 [0.5, 4]（表里存的仍是 MP_MIN/MP_MAX，不是抄的数字）",
);
eqPairs(
	VIDEO_KEYS.filter((spec) => /Mp$/.test(spec.key)).map((spec) => [spec.key, spec.min, spec.max]),
	[["videoMp", MP_MIN, MP_MAX]],
	"videoMp 也走同一把全局尺 [0.5, 4]（VIDEO_KEYS 也 import 同一批常量）",
);
const store = createSettingsStore(freshDir("dsh-mp-limits-"), { log: spyLog });
for (const key of ["imageMp", "editMp", "videoMp"]) {
	eq(store.parsePatch({ [key]: MP_MAX })[key], MP_MAX, `parsePatch 收 ${key}=${MP_MAX}`);
	rejectsSettings(() => store.parsePatch({ [key]: MP_MAX + 0.1 }), `${MP_MIN}–${MP_MAX}`, `${key} 超过 4 被拒，报错文案带新区间 ${MP_MIN}–${MP_MAX}`);
	rejectsSettings(() => store.parsePatch({ [key]: MP_MIN - 0.1 }), `${MP_MIN}–${MP_MAX}`, `${key} 低于 0.5 仍被拒（放宽只动上限）`);
}
eq(store.resolveImageMp(undefined), 1, "没存过也没传：imageMp fallback 仍是 1（放宽上限不动缺省）");
eq(store.resolveEditMp(undefined), 1, "没存过也没传：editMp fallback 仍是 1");
eq(store.resolveVideoMp(undefined), 0.5, "没存过也没传：videoMp fallback 仍是 0.5");
eq(store.resolveImageMp(4.1), MP_MAX, "config 档越界仍被 clamp 到 4（resolve 路径不抛、静默夹住是既有语义）");
eq(store.resolveImageMp(16), MP_MAX, "config 档传 16 也只夹到 4：16 是条目尺的量，全局白拿不到");
eq(store.resolveImageMp(4), 4, "config 档 4 原样通过");
eq(store.resolveVideoMp(4.1), MP_MAX, "videoMp 的 clamp 同样以 4 为上界");
store.applyPatch(store.parsePatch({ imageMp: 4, editMp: 4, videoMp: 4 }));
eq(store.resolveImageMp(undefined), 4, "存进 settings.json 的 4 读得回来（旧版本这个值会被 parsePatch 拒掉）");
eq(store.resolveVideoMp(undefined), 4, "videoMp 也能存 4");
eq(store.view({ imageMp: 2 }).effective.imageMp, 4, "settings.json 仍压过 config：effective 是存进去的 4");
store.applyPatch({ imageMp: null, editMp: null, videoMp: null });
eq(store.resolveImageMp(undefined), 1, "传 null 清除覆盖之后回到缺省 1");
/* 手写脏 settings.json：越界值不该把整份设置废掉，也不该被当成合法值 */
const dirtyDir = freshDir("dsh-mp-dirty-");
writeFileSync(join(dirtyDir, "settings.json"), JSON.stringify({ imageMp: 4.5, videoMp: 16 }), "utf8");
const dirtyStore = createSettingsStore(dirtyDir, { log: spyLog });
eq(dirtyStore.resolveImageMp(2), 2, "手写的 imageMp 4.5 非法 ⇒ 丢弃后回落到 config 档（读侧宽容，不崩不 400）");
eq(dirtyStore.resolveVideoMp(undefined), 0.5, "手写的 videoMp 16 在全局尺非法 ⇒ 丢弃，回到 0.5（16 只在条目尺合法）");

/* ---------- §D 条目尺：单独为某条 API 设 mp 走的是 [0.5, 16] ---------- */
for (const mp of [2.6, 4.1, 8, 12.5, 16]) {
	eq(normalizeEntrySettings({ perWorkflow: true, mp }, "image").mp, mp, `条目 mp=${mp} 合法（全局 4 不再卡条目；2.6 就是「旧上限已废」的直接反证）`);
}
eq(normalizeEntrySettings({ perWorkflow: true, mp: 16 }, "video").mp, 16, "video 条目同样能吃满节点上限 16");
rejectsSettings(() => normalizeEntrySettings({ perWorkflow: true, mp: 16.1 }, "image"), `settings.mp 必须是 ${MP_MIN}–${NODE_MP_MAX}`, "条目 mp 高于 16 被拒，报错文案带条目尺区间 0.5–16");
rejectsSettings(() => normalizeEntrySettings({ perWorkflow: true, mp: 0.4 }, "image"), "settings.mp", "条目 mp 低于 0.5 仍被拒（下限与全局共用）");
rejectsSettings(() => normalizeEntrySettings({ perWorkflow: false, mp: 8 }, "image"), "perWorkflow", "没勾选就带 mp：仍然拒绝（放宽区间不改变「勾选才是明确动作」）");
rejectsSettings(() => normalizeEntrySettings({ perWorkflow: false, count: 3 }, "edit"), "perWorkflow", "没勾选就带 count：同上");
/* 0.9.9 需求②：同一处条目校验多出【第三把尺】，只给 kind==="upscale" 用——它的 mp 量的是
   「放大完成后的目标面积」，下限是 2K（3.6864），上限是那族节点的硬顶（16.777 插件 MP = 16.0 节点 MP）。
   两把尺不许串：image/edit/outpaint/video 走 0.5–16，upscale 走 3.6864–16.777。 */
for (const mp of [UPSCALE_MIN_MP, 4, UPSCALE_DEFAULT_MP, 12, UPSCALE_MAX_MP]) {
	eq(normalizeEntrySettings({ perWorkflow: true, mp }, "upscale").mp, mp, `upscale 条目 mp=${mp} 合法（2K 到 4096×4096 之间全通，放大这一类的尺跟别人不同）`);
}
rejectsSettings(() => normalizeEntrySettings({ perWorkflow: true, mp: 2 }, "upscale"), `必须是 ${UPSCALE_MIN_MP}–${UPSCALE_MAX_MP}`, "upscale 条目 mp=2（低于 2K）被拒：放大尺的下限不是 0.5");
rejectsSettings(() => normalizeEntrySettings({ perWorkflow: true, mp: 16.9 }, "upscale"), `必须是 ${UPSCALE_MIN_MP}–${UPSCALE_MAX_MP}`, "upscale 条目 mp 高于 16.777 被拒（节点硬顶），文案带的是放大尺区间");
rejectsSettings(() => normalizeEntrySettings({ perWorkflow: true, mp: 4, count: 2 }, "upscale"), "不设抽数", "upscale 条目带 count 直接被拒（这一类根本没有抽数这一项）");
let upscaleRulerMessage = "";
try {
	normalizeEntrySettings({ perWorkflow: true, mp: 2 }, "upscale");
} catch (error) {
	upscaleRulerMessage = error instanceof Error ? error.message : String(error);
}
ok(
	upscaleRulerMessage.includes(`${UPSCALE_MIN_MP}–${UPSCALE_MAX_MP}`) && !upscaleRulerMessage.includes(`${MP_MIN}–${NODE_MP_MAX}`),
	"放大尺的报错只报自己那把区间（3.6864–16.777），没有把条目尺的 0.5–16 串进来（两把尺各归各）",
);
eqPairs(
	Object.entries(entrySizeCountOverride({ perWorkflow: true, mp: 16 }, "image")).map(([k, v]) => [k, v]),
	[["mp", 16], ["count", null]],
	"条目钉 16 时 override 给出 mp=16、没钉的 count 是 null（不是 0/1）",
);
eq(sanitizeEntrySettings({ perWorkflow: true, mp: 17 }, "image", spyLog), null, "读侧对 17（超过条目上限 16）宽容成 null 并 warn 一次");
eq(warns.length, 1, "只 warn 一次");
ok(warns[0].includes("settings.mp"), "warn 里带上拒绝原因");
eq(sanitizeEntrySettings({ perWorkflow: true, mp: 16 }, "image", spyLog).mp, 16, "读侧对 16 原样返回（上限是闭区间）");
eq(warns.length, 1, "合法值不追加 warn");
eqPairs([["countMin", COUNT_MIN], ["countMax", COUNT_MAX]], [["countMin", 1], ["countMax", 8]], "count 那把尺没被顺手放宽（仍是 1–8）");

/* ---------- §E 默认尺寸：谁都没点名 size 时，仍只按全局尺换算 ---------- */
const at = (mp) => {
	const wh = resolveSizeDefaults({ kind: "image", mp, multiple: 32, sizeProvided: false, entryHasWH: false });
	return `${wh.width}x${wh.height}`;
};
const expect = (mp) => {
	const wh = defaultWH(mp * 1e6, 1, 32);
	return `${wh.width}x${wh.height}`;
};
eq(at(8), expect(MP_MAX), "resolveSizeDefaults(mp=8) 按 MP_MAX=4 换算，而不是按 NODE_MP_MAX=16（默认尺寸不跟着条目尺放宽）");
eq(at(16), expect(MP_MAX), "resolveSizeDefaults(mp=16) 同样只到 4MP");
ok(at(16) !== expect(NODE_MP_MAX), "同一句反面证明：默认尺寸的结果不是 16MP 那档（clamp 用的是 MP_MAX）");
eq(at(2), expect(2), "窗口内的 2MP 原样换算（clamp 没有把合法值改掉）");
eq(at(4), expect(4), "4MP（新上限）本身合法，不被夹小");
eq(at(0.4), expect(MP_MIN), "低于下限仍夹到 0.5MP");

/* ---------- §F 源码层：旧的 2.5 上限没有残留 ---------- */
const clientSrc = read("client/index.js");
ok(clientSrc.includes("const ENTRY_MP_MAX = 16;"), "客户端条目尺上限常量是 16");
ok(!/const ENTRY_MP_MAX = 2\.5/.test(clientSrc), "客户端没有残留的 ENTRY_MP_MAX = 2.5");
ok(!clientSrc.includes('max: "2.5"'), '客户端不再有 max="2.5" 的全局滑杆（那一栏现在写 4）');
ok(clientSrc.includes('min: "0.5"') && clientSrc.includes('max: "4"'), "全局滑杆的取值域是 min 0.5 / max 4");
ok(clientSrc.includes("min: String(ENTRY_MP_MIN)") && clientSrc.includes("max: String(ENTRY_MP_MAX)"), "条目数字框的 min/max 由常量派生（0.5 / 16）");
ok(/百万像素 \$\{ENTRY_MP_MIN\}–\$\{ENTRY_MP_MAX\}/.test(clientSrc), "条目那一栏的说明文案也由常量派生（会显示 0.5–16）");
ok(
	/百万像素必须是 \$\{mpRange\}/.test(clientSrc) && /百万像素只能是 \$\{mpRange\}/.test(clientSrc),
	"条目校验的两条报错文案仍由区间变量派生（0.9.9 需求② 起那条区间按 kind 取尺，不再是单一日字面量）",
);
ok(
	/const mpMin = k === "upscale" \? ENTRY_UPSCALE_MP_MIN : ENTRY_MP_MIN;/.test(clientSrc) && /const mpMax = k === "upscale" \? ENTRY_UPSCALE_MP_MAX : ENTRY_MP_MAX;/.test(clientSrc),
	"客户端条目 mp 的区间按 kind 取两把尺：非 upscale 仍是 ENTRY_MP_MIN–ENTRY_MP_MAX（0.5–16），upscale 用自己的那把",
);
ok(
	clientSrc.includes("const ENTRY_UPSCALE_MP_MIN = 3.6864;") && clientSrc.includes("const ENTRY_UPSCALE_MP_MAX = 16.777;") && clientSrc.includes("const mpRange = k === \"upscale\" ? `${mpMin}–${mpMax}"),
	"客户端放大尺的两个常量是单行字面量（verify-per-entry-ui 按单行取它们），区间文案对 upscale 走 mpRange 且额外点名 2K/4K 口径",
);
const indexSrc = read("index.js");
/* 1.0.3 需求②（t2）：Config 多一枚 inpaintMp（局部重绘全局百万像素），它的 zod 链同样夹 MP_MAX ⇒ 三处变四处。
   这条钉的口径从来是「全局 mp 键没有一处硬编数字、全部共用 import 的 MP_MAX」⇒ 加 kind 时计数跟着走就是机械刷新，
   断言本身一字未松（下面两枚负控照旧：没有 .max(2.5)、没有 max: 2.5）。 */
eq(countOf(indexSrc, ".max(MP_MAX)"), 4, "index.js 里四处 .max(MP_MAX) 都还在（imageMp/editMp/videoMp + 1.0.3 需求② 的 inpaintMp，共用同一个 import 常量）");
ok(!indexSrc.includes(".max(2.5)") && !indexSrc.includes("max: 2.5"), "index.js 没有硬编的 2.5 上限");
ok(countOf(indexSrc, "0.5–4") >= 2, "index.js 的两处描述文案跟着改成 0.5–4（imageMp 与 videoMp；editMp 那句写「同 imageMp」）");
const settingsSrc = read("lib/settings.js");
ok(
	settingsSrc.includes('kind === "upscale" ? UPSCALE_MAX_MP : NODE_MP_MAX') && settingsSrc.includes("value > ceiling"),
	"settings.js 的条目 mp 上界仍由 NODE_MP_MAX 派生（0.9.9 需求② 起 upscale 那一类换用它自己的尺 UPSCALE_MAX_MP，两把尺各归各）",
);
ok(
	settingsSrc.includes("${floor}–${ceiling}") && settingsSrc.includes('const floor = kind === "upscale" ? UPSCALE_MIN_MP : MP_MIN;') && settingsSrc.includes("${UPSCALE_MIN_MP}–${UPSCALE_MAX_MP}"),
	"settings.js 的条目报错文案带区间，且区间两端都来自 pixels.js 的常量（非 upscale＝MP_MIN–NODE_MP_MAX，upscale＝UPSCALE_MIN_MP–UPSCALE_MAX_MP）",
);
ok(!settingsSrc.includes("0.5–2.5"), "settings.js 的注释与文案里没有旧的 0.5–2.5");
ok(settingsSrc.includes("{ key: \"imageMp\", min: MP_MIN, max: MP_MAX"), "settings.js 的全局 mp 键仍绑 MP_MIN/MP_MAX（没被顺手换成 NODE_*）");
const pixelsSrc = read("lib/pixels.js");
ok(pixelsSrc.includes("export const MP_MAX = 4;"), "pixels.js 的 MP_MAX 字面量就是 4");
ok(pixelsSrc.includes("export const MP_MIN = 0.5;") && pixelsSrc.includes("export const NODE_MP_MAX = 16;"), "pixels.js 的 MP_MIN/NODE_MP_MAX 字面量没动");
ok(countOf(pixelsSrc, "Math.min(MP_MAX, Math.max(MP_MIN, mp))") === 1, "resolveSizeDefaults 的 clamp 仍是 MP_MAX 那一行（默认建议只到 4）");

/* ---------- 清理与收尾 ---------- */
for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
if (failed > 0) {
	console.error(`verify-mp-limits: ${failed}/${checks} FAILED`);
	process.exit(1);
}
console.log(`verify-mp-limits: ${checks} checks passed`);
