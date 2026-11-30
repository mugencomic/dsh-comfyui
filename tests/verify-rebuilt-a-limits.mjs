/* verify-rebuilt-a-limits.mjs —— 历史套件 verify-a-limits.mjs(57 断言)的重建版(t2)。
   覆盖 comfyMaxSteps / comfyMaxCfg / comfyMaxDuration 的 opt-in 夹逼语义:
   - opt-in:上限只作用在「模型显式传入」的 steps/cfg/duration 参数上(entry/workflow 的 defaults 有意优先,不受夹逼);
   - 非法存值按 off 处理(readStored 逐键过滤 → resolver 返回 null;只有文件级损坏才 warn);
   - effectiveLimit 回退链 stored → Config → null(绝不用兜底值当上限);
   - generate/edit/outpaint 三处 steps+cfg 夹逼点存在性 + video 的 duration 前置 checkStepLimit;
   - 0.3.0 已落地变更:comfyMaxDuration(三键 LIMIT_KEYS)与 video duration 上限。
   断言方式:index.js 源码切片 + new Function 注入真 createSettingsStore(不手抄实现)。
   运行: node tmp/verify-rebuilt-a-limits.mjs  → 期望末行 ALL PASS
*/

import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSettingsStore, LIMIT_KEYS } from "../lib/settings.js";

const ROOT = join(import.meta.dirname, "..");
const IDX_SRC = readFileSync(join(ROOT, "index.js"), "utf8");
const RUNTIME_SRC = readFileSync(join(ROOT, "lib/runtime.js"), "utf8");
const WF_SRC = readFileSync(join(ROOT, "lib/workflows.js"), "utf8");
const PICK_SRC = readFileSync(join(ROOT, "lib/pick.js"), "utf8");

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
	let error = null;
	try {
		fn();
	} catch (caught) {
		error = caught;
	}
	ok(error instanceof Error, `${what}(应抛出 Error)`);
	if (error instanceof Error) {
		for (const needle of needles) ok(String(error.message).includes(needle), `${what} 的错误文案包含 ${JSON.stringify(needle)}`);
	}
};

/** 源码切片(含首尾锚点);锚点必须是当前源码里逐字存在的文本 —— 这是「切片真实现」的自证。 */
const sliceBetween = (src, startNeedle, endNeedle, what) => {
	const start = src.indexOf(startNeedle);
	ok(start >= 0, `切片锚点在位: ${what} 起点 ${JSON.stringify(startNeedle.slice(0, 48))}`);
	const end = src.indexOf(endNeedle, start);
	ok(end >= 0, `切片锚点在位: ${what} 终点 ${JSON.stringify(endNeedle.slice(0, 48))}`);
	return src.slice(start, end + endNeedle.length);
};

/* ---------- 1) 从 index.js 切出真的闸门实现 ---------- */

const CAPS_SLICE = sliceBetween(IDX_SRC, "const CAP_RESOLVERS = {", "\n};", "CAP_RESOLVERS");
const CAPOF_SLICE = sliceBetween(IDX_SRC, "function capOf(capKey) {", "\n}", "capOf");
const CHECK_SLICE = sliceBetween(IDX_SRC, "function checkStepLimit(name, value, capKey) {", "\n}", "checkStepLimit");
const COMMENT_SLICE = sliceBetween(IDX_SRC, "/* Constraint model (settings ceilings):", "without a reload. */", "约束模型注释");

ok(CAPS_SLICE.includes("settings.resolveComfyMaxSteps(undefined)"), "CAP_RESOLVERS 走 resolveComfyMaxSteps(undefined)");
ok(CAPS_SLICE.includes("settings.resolveComfyMaxCfg(undefined)"), "CAP_RESOLVERS 走 resolveComfyMaxCfg(undefined)");
ok(CAPS_SLICE.includes("settings.resolveComfyMaxDuration(undefined)"), "CAP_RESOLVERS 走 resolveComfyMaxDuration(undefined)(0.3.0 第三键)");
ok(CAPOF_SLICE.includes("Number.isFinite(value) && value > 0 ? value : null"), "capOf:非正数一律视为 off");
ok(CHECK_SLICE.includes("if (value === undefined || typeof value !== \"number\" || !Number.isFinite(value)) return value;"), "checkStepLimit:非显式数值参数原样放行");
ok(CHECK_SLICE.includes("if (cap === null || value <= cap) return value;"), "checkStepLimit:off 或未超上限时原样放行");
ok(COMMENT_SLICE.replace(/\s+/g, " ").includes("block is NOT policed"), "注释自证:entry defaults 有意不受夹逼");
ok(COMMENT_SLICE.includes("The resolvers read settings.json lazily"), "注释自证:resolver 懒读 settings.json");
ok(IDX_SRC.includes("an entry default deliberately outranks a model argument"), "Config 文案自证:entry default 有意压过模型参数");

/* ---------- 2) opt-in:没有上限时完全不介入 ---------- */

const scratch = mkdtempSync(join(tmpdir(), "comfyui-alimits-"));
try {
	const log = { warns: [], warn(line) { this.warns.push(String(line)); }, log() {} };
	const store = createSettingsStore(scratch, { log });
	const scoped = new Function(
		"settings",
		'"use strict";\n' + CAPS_SLICE + "\n" + CAPOF_SLICE + "\n" + CHECK_SLICE + "\nreturn { checkStepLimit, capOf };",
	)(store);

	eq(store.resolveComfyMaxSteps(undefined), null, "空 settings → comfyMaxSteps = off(null)");
	eq(store.resolveComfyMaxCfg(undefined), null, "空 settings → comfyMaxCfg = off(null)");
	eq(store.resolveComfyMaxDuration(undefined), null, "空 settings → comfyMaxDuration = off(null)");
	eq(scoped.capOf("comfyMaxSteps"), null, "capOf(off) → null");
	eq(scoped.checkStepLimit("steps", 999999, "comfyMaxSteps"), 999999, "off 时任意 steps 原样放行");
	eq(scoped.checkStepLimit("cfg", 88.5, "comfyMaxCfg"), 88.5, "off 时任意 cfg 原样放行");
	eq(scoped.checkStepLimit("duration", 15, "comfyMaxDuration"), 15, "off 时任意 duration 原样放行");

	/* ---------- 3) 上限生效:边界与逐字错误文案 ---------- */

	writeFileSync(join(scratch, "settings.json"), JSON.stringify({ comfyMaxSteps: 20, comfyMaxCfg: 3.5, comfyMaxDuration: 8 }), "utf8");
	eq(store.resolveComfyMaxSteps(undefined), 20, "存值 20 → 生效上限 20");
	eq(scoped.capOf("comfyMaxSteps"), 20, "capOf 懒读到 20");
	eq(scoped.checkStepLimit("steps", 20, "comfyMaxSteps"), 20, "steps == 上限 → 放行(上限含等号)");
	eq(scoped.checkStepLimit("steps", 19, "comfyMaxSteps"), 19, "steps < 上限 → 放行");
	const capMsg = [
		"steps=21 exceeds the comfyMaxSteps limit (20). ",
		"Omit `steps` and the workflow defaults block plus the panel setting apply — do not retry with another value you picked yourself.",
	];
	throwsWith(() => scoped.checkStepLimit("steps", 21, "comfyMaxSteps"), capMsg, "steps 超上限 → 硬失败 + 自纠路径文案");
	throwsWith(() => scoped.checkStepLimit("steps", 2000, "comfyMaxSteps"), ["steps=2000 exceeds the comfyMaxSteps limit (20). "], "远超上限同样硬失败");
	eq(scoped.checkStepLimit("cfg", 3.5, "comfyMaxCfg"), 3.5, "cfg == 非整数上限 3.5 → 放行");
	throwsWith(() => scoped.checkStepLimit("cfg", 3.6, "comfyMaxCfg"), ["cfg=3.6 exceeds the comfyMaxCfg limit (3.5). ", "Omit `cfg` and the workflow defaults block"], "cfg 超上限 → 硬失败");
	eq(scoped.checkStepLimit("duration", 8, "comfyMaxDuration"), 8, "duration == 上限 8 → 放行");
	throwsWith(() => scoped.checkStepLimit("duration", 8.5, "comfyMaxDuration"), ["duration=8.5 exceeds the comfyMaxDuration limit (8). ", "Omit `duration`"], "duration 超 comfyMaxDuration → 硬失败(0.3.0)");

	/* ---------- 4) 只夹逼「显式传入」的参数 ---------- */

	eq(scoped.checkStepLimit("steps", undefined, "comfyMaxSteps"), undefined, "steps 未传 → 原样 undefined(交给 defaults)");
	eq(scoped.checkStepLimit("steps", "40", "comfyMaxSteps"), "40", "steps 是字符串 → 不在数值夹逼范围(schema 层负责)");
	eq(scoped.checkStepLimit("steps", Number.NaN, "comfyMaxSteps"), Number.NaN, "NaN → 放行(交给下游校验)");
	eq(scoped.checkStepLimit("steps", Number.POSITIVE_INFINITY, "comfyMaxSteps"), Number.POSITIVE_INFINITY, "Infinity → 放行(非有限值不由上限处理)");
	eq(scoped.checkStepLimit("steps", null, "comfyMaxSteps"), null, "null → 放行(不是数值)");
	eq(scoped.capOf("comfyMaxNope"), null, "未知 capKey → null(不抛错)");

	/* ---------- 5) 非法存值按 off:逐键过滤,静默丢弃 ---------- */

	const badCases = [
		["\"50\"", { comfyMaxSteps: "50" }],
		["0", { comfyMaxSteps: 0 }],
		["-5", { comfyMaxSteps: -5 }],
		["20.5(整数键不接受小数)", { comfyMaxSteps: 20.5 }],
		["true", { comfyMaxSteps: true }],
		["{}", { comfyMaxSteps: {} }],
		["null(= off,不是非法)", { comfyMaxSteps: null }],
	];
	for (const [label, payload] of badCases) {
		writeFileSync(join(scratch, "settings.json"), JSON.stringify(payload), "utf8");
		log.warns.length = 0;
		eq(store.resolveComfyMaxSteps(undefined), null, `非法 comfyMaxSteps ${label} → off(null)`);
		eq(scoped.checkStepLimit("steps", 500, "comfyMaxSteps"), 500, `非法 comfyMaxSteps ${label} → 不夹逼`);
	}
	ok(log.warns.length === 0, "逐键非法上限值被 readStored 静默丢弃(只有文件级损坏才 warn;偏移说明见报告)");
	// cfg 是非整数键:小数上限合法;duration 是整数键:小数上限非法
	writeFileSync(join(scratch, "settings.json"), JSON.stringify({ comfyMaxCfg: 2.25, comfyMaxDuration: 7.5 }), "utf8");
	eq(store.resolveComfyMaxCfg(undefined), 2.25, "comfyMaxCfg 允许非整数上限 2.25");
	eq(store.resolveComfyMaxDuration(undefined), null, "comfyMaxDuration 是整数键 → 7.5 非法 → off");
	throwsWith(() => scoped.checkStepLimit("cfg", 2.5, "comfyMaxCfg"), ["cfg=2.5 exceeds the comfyMaxCfg limit (2.25). "], "非整数上限 2.25 生效后,2.5 被夹逼");

	/* ---------- 6) 文件级损坏:off + warn(唯一有 warn 的路径) ---------- */

	writeFileSync(join(scratch, "settings.json"), "{ not json", "utf8");
	log.warns.length = 0;
	eq(store.readStored().comfyMaxSteps, undefined, "损坏 JSON → 整表按空处理");
	eq(log.warns.filter((line) => line.includes("not valid JSON")).length, 1, "损坏 JSON:每次读恰好一条 warn(not valid JSON),按单次读计数");
	log.warns.length = 0;
	eq(scoped.checkStepLimit("steps", 400, "comfyMaxSteps"), 400, "损坏 JSON → 上限 off → 不夹逼");
	eq(log.warns.filter((line) => line.includes("not valid JSON")).length, 1, "闸门路径也会懒读并 warn 一次(损坏文件是唯一 warn 来源)");
	writeFileSync(join(scratch, "settings.json"), "[1,2,3]", "utf8");
	log.warns.length = 0;
	eq(Object.keys(store.readStored()).length, 0, "数组载荷 → 按空对象处理");
	eq(log.warns.filter((line) => line.includes("must hold a JSON object")).length, 1, "数组载荷恰好一条 warn(must hold a JSON object)");

	/* ---------- 7) effectiveLimit 回退链 stored → Config → null ---------- */

	writeFileSync(join(scratch, "settings.json"), "{}", "utf8");
	eq(store.resolveComfyMaxSteps(12), 12, "无存值 → 采用 Config 值 12");
	writeFileSync(join(scratch, "settings.json"), JSON.stringify({ comfyMaxSteps: 20 }), "utf8");
	eq(store.resolveComfyMaxSteps(12), 20, "存值优先于 Config");
	writeFileSync(join(scratch, "settings.json"), JSON.stringify({ comfyMaxSteps: "nope" }), "utf8");
	eq(store.resolveComfyMaxSteps(12), 12, "非法存值 → 落回 Config");
	writeFileSync(join(scratch, "settings.json"), JSON.stringify({ comfyMaxSteps: null }), "utf8");
	eq(store.resolveComfyMaxSteps(12), 12, "存值 null(清除) → 落回 Config");
	eq(store.resolveComfyMaxSteps(0), null, "Config 0 → 非法 → off(null),不是兜底成 0");
	writeFileSync(join(scratch, "settings.json"), "{}", "utf8");
	eq(store.resolveComfyMaxSteps("abc"), null, "Config 非法值 → off(null),绝不臆造上限");
	eq(store.resolveComfyMaxSteps(undefined), null, "Config 缺省 → off(null)");

	/* ---------- 8) 懒读:改文件即改行为,无需 reload ---------- */

	writeFileSync(join(scratch, "settings.json"), JSON.stringify({ comfyMaxSteps: 30 }), "utf8");
	eq(scoped.checkStepLimit("steps", 25, "comfyMaxSteps"), 25, "上限 30 → 25 放行");
	writeFileSync(join(scratch, "settings.json"), JSON.stringify({ comfyMaxSteps: 20 }), "utf8");
	throwsWith(() => scoped.checkStepLimit("steps", 25, "comfyMaxSteps"), ["exceeds the comfyMaxSteps limit (20). "], "面板改上限 → 下一次调用即生效(懒读)");

	/* ---------- 9) 夹逼点存在性:三族 steps+cfg + video duration ---------- */

	eq((IDX_SRC.match(/checkStepLimit\(/g) ?? []).length, 8, "index.js 里 checkStepLimit( 共 8 处 = 1 定义 + 7 调用");
	eq((IDX_SRC.match(/checkStepLimit\("(steps|cfg|duration)"/g) ?? []).length, 7, "其中 7 处是工具参数夹逼调用");
	const toolNames = ["comfy_generate", "comfy_edit", "comfy_outpaint", "comfy_video"];
	const marks = toolNames.map((name) => {
		const at = IDX_SRC.indexOf(`name: "${name}",`);
		ok(at >= 0, `工具块锚点在位: ${name}`);
		return at;
	});
	const blocks = new Map();
	for (let i = 0; i < toolNames.length; i += 1) {
		const from = marks[i];
		const to = i + 1 < marks.length ? marks[i + 1] : IDX_SRC.indexOf("/* progress bridge for the client decoration");
		blocks.set(toolNames[i], IDX_SRC.slice(from, to > from ? to : IDX_SRC.length));
	}
	for (const name of ["comfy_generate", "comfy_edit", "comfy_outpaint"]) {
		const block = blocks.get(name);
		eq((block.match(/checkStepLimit\("steps", args\.steps, "comfyMaxSteps"\)/g) ?? []).length, 1, `${name}:一处 steps 夹逼(comfyMaxSteps)`);
		eq((block.match(/checkStepLimit\("cfg", args\.cfg, "comfyMaxCfg"\)/g) ?? []).length, 1, `${name}:一处 cfg 夹逼(comfyMaxCfg)`);
		const params = sliceBetween(block, "params: {", "sessionCwd:", `${name} 的 params 字面量`);
		eq((params.match(/checkStepLimit\(/g) ?? []).length, 2, `${name}:两个夹逼都发生在 params 字面量里(runComfyUI 之前)`);
		ok(block.indexOf("runComfyUI(") >= 0, `${name} 块里有 runComfyUI( 调用点`);
	}
	ok(!IDX_SRC.includes('name: "comfy_tts",'), "comfy_tts 工具已删除（m02190：语音走 comfy_tts_form 直跑，工具留着只会误导模型）");
	const videoBlock = blocks.get("comfy_video");
	const clampAt = videoBlock.indexOf('checkStepLimit("duration", args.duration, "comfyMaxDuration")');
	ok(clampAt >= 0, "comfy_video:一处 duration 夹逼(comfyMaxDuration)");
	const windowAt = videoBlock.indexOf("duration must be a number");
	ok(windowAt >= 0 && windowAt < clampAt, "comfy_video:5–15 窗口校验先于 checkStepLimit");
	const runAt = videoBlock.indexOf("runComfyUI(", clampAt);
	ok(runAt > clampAt, "comfy_video:checkStepLimit 先于 runComfyUI(排队前硬失败)");
	eq((videoBlock.match(/checkStepLimit\(/g) ?? []).length, 1, "comfy_video 只有 duration 一处夹逼(不做 steps/cfg)");

	/* ---------- 10) defaults 不受夹逼:全库唯一夹逼点在 index.js 工具边界 ---------- */

	for (const [label, src] of [["lib/runtime.js", RUNTIME_SRC], ["lib/workflows.js", WF_SRC], ["lib/pick.js", PICK_SRC]]) {
		eq((src.match(/comfyMax|checkStepLimit/g) ?? []).length, 0, `${label} 里零 comfyMax/checkStepLimit → entry/workflow defaults 不被上限改写`);
	}
	eq((RUNTIME_SRC.match(/\.\.\.\(entry\.defaults \?\? \{\}\), \.\.\.stripUndefined\((?:state\.)?params\)/g) ?? []).length, 2, "runtime 一采/二采各一次:tool params 覆盖 entry defaults(有意优先,且不经上限)");

	/* ---------- 11) LIMIT_KEYS 三键契约(opt-in 三兄弟) ---------- */

	eq(LIMIT_KEYS.length, 3, "LIMIT_KEYS 恰好三键");
	eqJson(LIMIT_KEYS.map((spec) => spec.key), ["comfyMaxSteps", "comfyMaxCfg", "comfyMaxDuration"], "三键名与顺序");
	eqJson(LIMIT_KEYS.map((spec) => spec.integer), [true, false, true], "integer 标志:steps/duration 整数键,cfg 允许小数");
	for (const spec of LIMIT_KEYS) {
		ok(typeof spec.label === "string" && spec.label.includes("硬上限"), `${spec.key} 的 label 说明它是硬上限`);
		eq(spec.min, undefined, `${spec.key} 无 min(不像 SIZE/COUNT 那样有区间)`);
		eq(spec.max, undefined, `${spec.key} 无 max`);
		eq(spec.fallback, undefined, `${spec.key} 无 fallback(off 就是 off)`);
	}

	rmSync(scratch, { recursive: true, force: true });
} finally {
	// 兜底:即便上面抛出也要把 scratch 留给下面清理
}

console.log(`[verify-rebuilt-a-limits] 断言 ${assertions},失败 ${failed}`);
if (failed > 0) {
	console.log("SOME FAILED");
	process.exitCode = 1;
} else {
	console.log("ALL PASS");
}
