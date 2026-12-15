/* 运行: node tmp/verify-rebuilt-taskc-settings.mjs   → 期望末行 ALL PASS
 * 历史 verify-taskc-settings.mjs 的重建版(原文件随 tmp/ 被插件 apply() 清空而丢失,见 FINDING-4)。
 * 覆盖 lib/settings.js 当前语义(store-only 重构之后):
 *   - LIMIT_KEYS 三键契约 + parsePatch 的 400 文案(逐字从源码切片推导,不手抄副本)
 *   - 五枚 legacy <kind>PassthroughZh 布尔的校验与存储(false 不入库)
 *   - 新 ZH_MAP_KEY=passthroughZh 条目 map:sanitize / 整表替换 / null 清表 / 400 文案
 *   - readStored 的不对称:legacy false 行丢弃 vs 条目 map 的 false 行保行;损坏文件 warn;非法单键静默丢弃
 *   - view 信封:上限 raw(null=off)、五枚布尔恒真布尔、effective.passthroughZh 缺省 {}、source 判定链
 *   - entryPassthroughFlag 判定口径(0.8.1 需求 2.2：条目表权威；整表缺失/脏表才回退 legacy kind 旗标)
 *   - resolver 懒读(改文件 / applyPatch 后无需重建 store)
 *   - 真实路由 GET/POST(lib/routes/settings.js + lib/http.js 的 sendError/readJsonBody)
 * 手法:import 真实现;要看源码内部文案的用切片自证,禁止手抄。不修改任何源文件。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMIT_KEYS, PASSTHROUGH_KEYS, ZH_MAP_KEY, SettingsValidationError, createSettingsStore, entryPassthroughFlag, sanitizeZhMap } from "../lib/settings.js";
import { registerSettingsRoutes } from "../lib/routes/settings.js";
import { ROUTE_BASE } from "../lib/http.js";

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (cond === true) return;
	failed += 1;
	console.log(`FAIL: ${what}`);
};
const eq = (actual, expected, what) => {
	assertions += 1;
	if (Object.is(actual, expected)) return;
	failed += 1;
	console.log(`FAIL: ${what} —— 期望 ${JSON.stringify(expected)},实得 ${JSON.stringify(actual)}`);
};
const eqJson = (actual, expected, what) => {
	assertions += 1;
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a === b) return;
	failed += 1;
	console.log(`FAIL: ${what} —— 期望 ${b},实得 ${a}`);
};
const throwsValidation = (fn, needles, what) => {
	assertions += 1;
	try {
		fn();
		failed += 1;
		console.log(`FAIL: ${what} —— 没有抛错`);
	} catch (error) {
		if (!(error instanceof SettingsValidationError)) {
			failed += 1;
			console.log(`FAIL: ${what} —— 抛的不是 SettingsValidationError:${error && error.message}`);
			return;
		}
		const missing = needles.filter((needle) => !String(error.message).includes(needle));
		if (missing.length > 0) {
			failed += 1;
			console.log(`FAIL: ${what} —— message 缺少 ${JSON.stringify(missing)};实际 ${JSON.stringify(error.message)}`);
		}
	}
};

const read = (...parts) => readFileSync(join(import.meta.dirname, "..", ...parts), "utf8");
const SET_SRC = read("lib", "settings.js");
const HTTP_SRC = read("lib", "http.js");
const ROUTE_SRC = read("lib", "routes", "settings.js");

/** 切片:(start, end) 两端都不含 —— 用来把「同一个 for 头名在多个函数里重复」限定到一个函数体内。 */
function sliceInner(src, startNeedle, endNeedle, what) {
	ok(src.includes(startNeedle), `${what}:起始锚点在位 ${JSON.stringify(startNeedle)}`);
	const from = src.indexOf(startNeedle) + startNeedle.length;
	const to = src.indexOf(endNeedle, from);
	ok(to > from, `${what}:结束锚点在位 ${JSON.stringify(endNeedle)}`);
	return src.slice(from, to);
}
function sliceBetween(src, startNeedle, endNeedle, what) {
	ok(src.includes(startNeedle), `${what}:起始锚点在位 ${JSON.stringify(startNeedle)}`);
	const from = src.indexOf(startNeedle);
	const to = src.indexOf(endNeedle, from + startNeedle.length);
	ok(to > from, `${what}:结束锚点在位 ${JSON.stringify(endNeedle)}`);
	return src.slice(from, to + endNeedle.length);
}

/* ---------- 0) 源码切片:400 文案一律从源码推导 ---------- */

// 注意:parsePatch 是 createSettingsStore 里的嵌套函数(\t 缩进),而 readStored 里也有
// for (const spec of LIMIT_KEYS/PASSTHROUGH_KEYS) 循环 —— 所以必须先把 parsePatch 的函数体单独切出来。
const PARSE_BODY = sliceInner(SET_SRC, "\n\tfunction parsePatch(body) {", "\n\t}", "parsePatch 函数体");
ok((PARSE_BODY.match(/for \(const spec of LIMIT_KEYS\) \{/g) ?? []).length === 1, "parsePatch 体内恰好一个 LIMIT_KEYS 循环(切片没有把 readStored 的同名循环混进来)");
const LIMIT_LOOP = sliceBetween(PARSE_BODY, "for (const spec of LIMIT_KEYS) {", "for (const spec of TIMEOUT_KEYS) {", "LIMIT_KEYS 校验循环");
 /* 0.9.5 #20 新增的 TIMEOUT_KEYS 校验循环坐在 LIMIT 与 PASSTHROUGH 之间 ⇒ 旧版本把 LIMIT 切片结束锚点
    定在 PASSTHROUGH，会把这枚新循环一起卷进来（文案计数虚高、"之间的整数" 串味）。这里给两档窗口单独切一段，
    老的两段（LIMIT/PASS）判据一字不动，新的一段自带判据 —— 切片边界跟着源码形状走，不是把期望值调大蒙过去。 */
 const TIMEOUT_LOOP = sliceBetween(PARSE_BODY, "for (const spec of TIMEOUT_KEYS) {", "for (const spec of PASSTHROUGH_KEYS) {", "TIMEOUT_KEYS 校验循环");
const PASS_LOOP = sliceBetween(PARSE_BODY, "for (const spec of PASSTHROUGH_KEYS) {", "if (body[ZH_MAP_KEY] !== undefined) {", "PASSTHROUGH_KEYS 校验循环");
const ZH_PARSE = sliceBetween(SET_SRC, "if (body[ZH_MAP_KEY] !== undefined) {", "return patch;", "zh map 的 parsePatch 分支");

const limitTemplates = [...LIMIT_LOOP.matchAll(/`\$\{spec\.label\}([^`]*)`/g)].map((m) => m[1]);
eq(limitTemplates.length, 2, "LIMIT 循环里恰好两种 400 文案(整数键 / 非整数键)");
const [intSuffix, numSuffix] = limitTemplates;
ok(intSuffix.includes("正整数") && !intSuffix.includes("正数值"), "整数键文案用「正整数」");
ok(numSuffix.includes("正数值"), "非整数键文案用「正数值」");
ok(intSuffix.includes("传 null 关闭上限") && numSuffix.includes("传 null 关闭上限"), "两种上限文案都提示可传 null 关闭");
const limitIntMsg = (label) => `${label}${intSuffix}`;
const limitNumMsg = (label) => `${label}${numSuffix}`;

const passTemplates = [...PASS_LOOP.matchAll(/`\$\{spec\.label\}([^`]*)`/g)].map((m) => m[1]);
eq(passTemplates.length, 1, "PASSTHROUGH 循环只有一种 400 文案");
ok(passTemplates[0].includes("只能是 true 或 false") && passTemplates[0].includes("传 null 恢复默认"), `布尔旗标文案取自源码:${JSON.stringify(passTemplates[0])}`);
const passMsg = (label) => `${label}${passTemplates[0]}`;

const zhTemplateMatch = ZH_PARSE.match(/SettingsValidationError\(\s*`\$\{ZH_MAP_KEY\}([^`]*)`/);
ok(zhTemplateMatch !== null, "zh map 的 400 文案锚点在位");
const zhMsg = zhTemplateMatch === null ? "" : `${ZH_MAP_KEY}${zhTemplateMatch[1]}`;
ok(zhMsg.includes("必须是工作流名→true/false 的对象") && zhMsg.includes("传 null 清空整表"), `zh map 文案取自源码:${JSON.stringify(zhMsg)}`);
ok(!LIMIT_LOOP.includes("之间的整数") && !PASS_LOOP.includes("之间的整数"), "上限/布尔文案与 SIZE/COUNT 的区间文案是不同代码路径(切片没有互相污染)");
	/* 两档时间窗（0.9.5 #20）：它借的是 SIZE/COUNT 那套「区间整数」机械，文案里带「之间的整数」是应该的 ——
	   但不能长得像上限文案（上限是 opt-in 天花板、没有区间，语义不同，用户看文案就该分得清）。 */
	const timeoutTemplates = [...TIMEOUT_LOOP.matchAll(/`\$\{spec\.label\}([^`]*)`/g)].map((m) => m[1]);
	eq(timeoutTemplates.length, 1, "TIMEOUT 循环里恰好一种 400 文案（两档共用同一份推导，不各自编文案）");
	ok(timeoutTemplates[0].includes("之间的整数") && timeoutTemplates[0].includes("分钟"), `两档窗口的文案点明单位是分钟:${JSON.stringify(timeoutTemplates[0])}`);
	ok(timeoutTemplates[0].includes("传 null 恢复默认"), "两档窗口的文案提示可传 null 回到 15/45 默认");
	ok(!TIMEOUT_LOOP.includes("关闭上限") && !LIMIT_LOOP.includes("分钟"), "区间文案与上限文案互不串味（切片边界对齐源码里的循环边界）");
ok(ZH_PARSE.includes("wholesale replacement"), "条目 map 是整表替换语义(源码注释自证)");
ok(ROUTE_SRC.includes("sendError(res, 400, error.message)"), "路由把 SettingsValidationError 的 message 原样放进 400(不改写文案)");
const ERROR_HELPER = sliceBetween(HTTP_SRC, "export function sendError(res, status, message) {", "}", "sendError 信封");
ok(ERROR_HELPER.includes("{ error: message }"), "错误信封是 {\"error\": message}(断言 400 body 的依据)");

/* ---------- 1) LIMIT_KEYS 三键契约 ---------- */

const labelOf = (key) => {
	const spec = LIMIT_KEYS.find((s) => s.key === key) ?? PASSTHROUGH_KEYS.find((s) => s.key === key);
	return spec === undefined ? `«源码里没有键 ${key}»` : spec.label;
};
eq(LIMIT_KEYS.length, 3, "LIMIT_KEYS 恰好三键");
eqJson(LIMIT_KEYS.map((spec) => spec.key), ["comfyMaxSteps", "comfyMaxCfg", "comfyMaxDuration"], "三键名与顺序");
eqJson(LIMIT_KEYS.map((spec) => spec.integer), [true, false, true], "integer 标志:steps/duration 是整数键,cfg 允许小数");
for (const spec of LIMIT_KEYS) {
	ok(spec.label.includes("硬上限"), `${spec.key} 的 label 说明它是硬上限`);
	eq(spec.min, undefined, `${spec.key} 无 min(opt-in,不像 SIZE/COUNT 有区间)`);
	eq(spec.max, undefined, `${spec.key} 无 max`);
	eq(spec.fallback, undefined, `${spec.key} 无 fallback(off 就是 off)`);
}

const scratch = mkdtempSync(join(tmpdir(), "comfyui-suitec-"));
const mkLog = (warns) => ({ info: () => {}, warn: (line) => warns.push(line), error: () => {} });
const newStore = (dirName, rawFile) => {
	const dir = join(scratch, dirName);
	mkdirSync(dir, { recursive: true });
	if (rawFile !== undefined) writeFileSync(join(dir, "settings.json"), rawFile, "utf8");
	const warns = [];
	return { dir, warns, store: createSettingsStore(dir, { log: mkLog(warns) }) };
};

try {
	/* ---------- 2) parsePatch:三键的接受 / 拒绝矩阵 ---------- */

	const a = newStore("bundle-a");
	throwsValidation(() => a.store.parsePatch({ comfyMaxSteps: "50" }), [limitIntMsg(labelOf("comfyMaxSteps"))], "comfyMaxSteps=\"50\" 拒(不做隐式数字转换)");
	throwsValidation(() => a.store.parsePatch({ comfyMaxSteps: "40" }), [limitIntMsg(labelOf("comfyMaxSteps"))], "comfyMaxSteps=\"40\" 同样拒");
	throwsValidation(() => a.store.parsePatch({ comfyMaxSteps: 0 }), [limitIntMsg(labelOf("comfyMaxSteps"))], "comfyMaxSteps=0 拒(0 不是正数)");
	throwsValidation(() => a.store.parsePatch({ comfyMaxSteps: -5 }), [limitIntMsg(labelOf("comfyMaxSteps"))], "comfyMaxSteps=-5 拒");
	throwsValidation(() => a.store.parsePatch({ comfyMaxSteps: 20.5 }), [limitIntMsg(labelOf("comfyMaxSteps"))], "comfyMaxSteps 非整数拒(integer 键)");
	throwsValidation(() => a.store.parsePatch({ comfyMaxSteps: true }), [limitIntMsg(labelOf("comfyMaxSteps"))], "comfyMaxSteps=true 拒");
	throwsValidation(() => a.store.parsePatch({ comfyMaxSteps: {} }), [limitIntMsg(labelOf("comfyMaxSteps"))], "comfyMaxSteps={} 拒");
	throwsValidation(() => a.store.parsePatch({ comfyMaxDuration: 7.5 }), [limitIntMsg(labelOf("comfyMaxDuration"))], "comfyMaxDuration 必须整数(7.5 拒)");
	throwsValidation(() => a.store.parsePatch({ comfyMaxCfg: 0 }), [limitNumMsg(labelOf("comfyMaxCfg"))], "comfyMaxCfg=0 拒,且走「正数值」文案");
	throwsValidation(() => a.store.parsePatch({ comfyMaxCfg: "3.5" }), [limitNumMsg(labelOf("comfyMaxCfg"))], "comfyMaxCfg 字符串拒,走「正数值」文案");
	eqJson(a.store.parsePatch({ comfyMaxCfg: 2.25 }), { comfyMaxCfg: 2.25 }, "comfyMaxCfg 允许小数(2.25 收)");
	eqJson(a.store.parsePatch({ comfyMaxSteps: 20, comfyMaxCfg: 3.5, comfyMaxDuration: 15 }), { comfyMaxSteps: 20, comfyMaxCfg: 3.5, comfyMaxDuration: 15 }, "三键可同时提交");
	eqJson(a.store.parsePatch({ comfyMaxSteps: null }), { comfyMaxSteps: null }, "传 null 关闭上限(patch 保留 null,由 applyPatch 删除)");
	eqJson(a.store.parsePatch({}), {}, "空 body → 空 patch(一个键都不校验)");
	eqJson(a.store.parsePatch({ comfyMaxSteps: 20 }), { comfyMaxSteps: 20 }, "未提交的键不出现在 patch 里(否则合并会误删)");

	/* ---------- 3) 五枚 legacy <kind>PassthroughZh 布尔 ---------- */

	eqJson(PASSTHROUGH_KEYS.map((spec) => spec.key), ["imagePassthroughZh", "editPassthroughZh", "outpaintPassthroughZh", "ttsPassthroughZh", "videoPassthroughZh"], "五枚 legacy kind 旗标键名与顺序");
	eq(PASSTHROUGH_KEYS.length, 5, "legacy 旗标恰好五枚(image/edit/outpaint/tts/video)");
	for (const spec of PASSTHROUGH_KEYS) {
		eq(spec.fallback, false, `${spec.key} 缺省 false`);
		ok(spec.label.includes("中文透传"), `${spec.key} 的 label 说明它是中文透传`);
		eqJson(a.store.parsePatch({ [spec.key]: true }), { [spec.key]: true }, `${spec.key}=true 收`);
		eqJson(a.store.parsePatch({ [spec.key]: false }), { [spec.key]: false }, `${spec.key}=false 收`);
		eqJson(a.store.parsePatch({ [spec.key]: null }), { [spec.key]: null }, `${spec.key}=null 恢复默认`);
		throwsValidation(() => a.store.parsePatch({ [spec.key]: "yes" }), [passMsg(spec.label)], `${spec.key}="yes" 拒(文案逐字)`);
		throwsValidation(() => a.store.parsePatch({ [spec.key]: 1 }), [passMsg(spec.label)], `${spec.key}=1 拒`);
	}

	/* ---------- 4) 新条目 map:ZH_MAP_KEY 的 parse + sanitize ---------- */

	eq(ZH_MAP_KEY, "passthroughZh", "ZH_MAP_KEY 字面值");
	eqJson(a.store.parsePatch({ passthroughZh: { "qwen2.1": true, other: false } }), { passthroughZh: { "qwen2.1": true, other: false } }, "条目 map 逐行原样收(true/false 都保留)");
	eqJson(a.store.parsePatch({ passthroughZh: {} }), { passthroughZh: {} }, "空 map 是合法值(不是脏值)");
	eqJson(a.store.parsePatch({ passthroughZh: null }), { passthroughZh: null }, "传 null 清空整表");
	for (const bad of ["oops", 42, true, ["a"], { a: "yes" }, { "": true }, { a: undefined }, { a: 1 }]) {
		throwsValidation(() => a.store.parsePatch({ passthroughZh: bad }), ["必须是工作流名→true/false 的对象"], `脏 map 载荷 ${JSON.stringify(bad)} → 400(文案逐字)`);
	}
	throwsValidation(() => a.store.parsePatch({ passthroughZh: { good: true, bad: "yes" } }), ["必须是工作流名→true/false 的对象"], "单行脏值即整表 400(整表替换要求整表干净)");

	eqJson(sanitizeZhMap({ a: true, b: false }), { a: true, b: false }, "sanitizeZhMap:true/false 行都保留");
	eqJson(sanitizeZhMap({}), {}, "sanitizeZhMap:{} 合法");
	for (const bad of [null, "oops", 42, true, ["a"], { a: "yes" }, { "": true }, { a: undefined }]) {
		eq(sanitizeZhMap(bad), null, `sanitizeZhMap(${JSON.stringify(bad)}) → null`);
	}

	/* ---------- 5) readStored:false 行的不对称 + 脏 map + 损坏文件 ---------- */

	{
		const f = newStore("read-asym", JSON.stringify({ imagePassthroughZh: false, passthroughZh: { qwen: false, other: true } }));
		eq(f.store.readStored().imagePassthroughZh, undefined, "legacy 旗标的 false 行不入库(false 是缺省)");
		eqJson(f.store.readStored().passthroughZh, { qwen: false, other: true }, "条目 map 的 false 行原样保行(读保 false 行)");
		eq(f.store.view({}).effective.imagePassthroughZh, false, "legacy false 缺省仍是 false");
		eq(f.store.resolvePassthroughEntryFlag("qwen", "image"), false, "map false 行 → 该条目 off");
		eq(f.store.resolvePassthroughEntryFlag("other", "image"), true, "map true 行 → 该条目 on");
		eq(f.warns.length, 0, "readStored 对 false 行与合法 map 零 warn");
	}
	{
		const f = newStore("read-dirtymap", JSON.stringify({ imagePassthroughZh: true, passthroughZh: { good: true, bad: "yes" } }));
		eq(f.store.readStored().passthroughZh, undefined, "单行脏值 → 整层 map 丢弃(不做部分保留)");
		eqJson(f.store.view({}).effective.passthroughZh, {}, "脏 map → effective.passthroughZh 为 {}");
		eq(f.store.resolvePassthroughEntryFlag("good", "image"), true, "脏 map 被丢整层后回落到 legacy kind 旗标(= captain 复核 F2 的口径)");
		eq(f.warns.length, 0, "脏 map 在 readStored 层静默丢弃(400 只发生在 parsePatch 层)→ 记入 FINDING-3 家族");
	}
	{
		const f = newStore("read-badcaps", JSON.stringify({ comfyMaxSteps: "50", comfyMaxCfg: 0, comfyMaxDuration: 7.5 }));
		eq(f.store.readStored().comfyMaxSteps, undefined, "非法 comfyMaxSteps 存值被丢弃 → off");
		eq(f.store.readStored().comfyMaxCfg, undefined, "非法 comfyMaxCfg 存值被丢弃 → off");
		eq(f.store.readStored().comfyMaxDuration, undefined, "非法 comfyMaxDuration 存值被丢弃 → off");
		eq(f.store.resolveComfyMaxSteps(undefined), null, "非法上限存值 → effective null(off),不是把脏值透传给闸门");
		eq(f.warns.length, 0, "FINDING-3:非法单键存值在 readStored 里静默丢弃、零 warn(warn 只出现在损坏文件路径)");
	}
	{
		const f = newStore("read-corrupt", "{ not json");
		eqJson(f.store.readStored(), {}, "损坏 JSON → 整表按空处理");
		eq(f.warns.filter((line) => line.includes("not valid JSON")).length, 1, "损坏 JSON:单次读恰好一条 warn(not valid JSON)");
		const g = newStore("read-array", "[1,2]");
		eqJson(g.store.readStored(), {}, "顶层是数组 → 按空处理");
		eq(g.warns.filter((line) => line.includes("must hold a JSON object")).length, 1, "非对象载荷:单次读恰好一条 warn(must hold a JSON object)");
		const h = newStore("read-blank", "");
		eqJson(h.store.readStored(), {}, "空文件 → 空对象");
		eq(h.warns.length, 0, "空文件不 warn(与损坏文件不同:这是正常的未配置状态)");
		const i = newStore("read-missing");
		eqJson(i.store.readStored(), {}, "settings.json 不存在 → 空对象");
		eq(i.warns.length, 0, "缺文件不 warn");
	}

	/* ---------- 6) applyPatch:合并语义 + map 整表替换 / null 清表 ---------- */

	{
		const f = newStore("patch-a");
		f.store.applyPatch(f.store.parsePatch({ comfyMaxSteps: 20, comfyMaxCfg: 3.5 }));
		let v = f.store.view({});
		eq(v.effective.comfyMaxSteps, 20, "applyPatch 后上限生效");
		eq(v.effective.comfyMaxCfg, 3.5, "小数上限原样生效(不被取整)");
		eq(v.source, "storage", "有上限存值 → source=storage");
		f.store.applyPatch(f.store.parsePatch({ comfyMaxSteps: null }));
		v = f.store.view({});
		eq(v.effective.comfyMaxSteps, null, "传 null → 上限关闭");
		eq(v.effective.comfyMaxCfg, 3.5, "合并语义:null 只清自己,不清同表其它键");
		f.store.applyPatch(f.store.parsePatch({ imagePassthroughZh: true }));
		f.store.applyPatch(f.store.parsePatch({ comfyMaxSteps: 40 }));
		eq(f.store.view({}).effective.imagePassthroughZh, true, "跨次 applyPatch 也是合并(后一次不清掉前一次)");
		f.store.applyPatch(f.store.parsePatch({ passthroughZh: { a: true } }));
		f.store.applyPatch(f.store.parsePatch({ passthroughZh: { b: false } }));
		eqJson(f.store.view({}).effective.passthroughZh, { b: false }, "条目 map 整表替换:后一次覆盖前一次(a 行不再存在)");
		eq(f.store.resolvePassthroughEntryFlag("a", "image"), false, "0.8.1 条目表权威：map 里没有 a 行 ⇒ off，legacy imagePassthroughZh=true 不再抬（需求 2.2）");
		eq(f.store.resolvePassthroughEntryFlag("b", "image"), false, "map false 行压过 legacy true");
		f.store.applyPatch(f.store.parsePatch({ passthroughZh: null }));
		eqJson(f.store.view({}).effective.passthroughZh, {}, "传 null → 清空整表");
		eq(f.store.readStored().passthroughZh, undefined, "清表后 map 键从存值中删除");
		eq(f.store.resolvePassthroughEntryFlag("b", "image"), true, "清表后 b 回落 legacy true(条目级覆盖被移除)");
		const text = readFileSync(join(f.dir, "settings.json"), "utf8");
		ok(text.endsWith("\n"), "writeStored 以换行收尾(可 hand-edit / git-friendly)");
		ok(/\n\s+"/.test(text), "writeStored 用缩进 JSON(人可读)");
		eqJson(JSON.parse(text), f.store.readStored(), "settings.json 内容与 readStored 一致");
	}

	/* ---------- 7) entryPassthroughFlag 判定口径(0.8.1 需求 2.2：条目表权威；无表/脏表才回退 legacy) ---------- */

	eq(entryPassthroughFlag({}, "qwen2.1", "image"), false, "无任何存值 → false");
	eq(entryPassthroughFlag({ passthroughZh: { "qwen2.1": true } }, "qwen2.1", "image"), true, "map true 行 → on");
	eq(entryPassthroughFlag({ passthroughZh: { "qwen2.1": false }, imagePassthroughZh: true }, "qwen2.1", "image"), false, "map false 行显式压过 legacy true");
	eq(entryPassthroughFlag({ imagePassthroughZh: true }, "qwen2.1", "image"), true, "整表缺失(0.7.2 老文件) → 仍回退 legacy kind 旗标；有表时不再走这层（需求 2.2 兼容层）");
	eq(entryPassthroughFlag({ imagePassthroughZh: false }, "qwen2.1", "image"), false, "legacy false → off");
	eq(entryPassthroughFlag({ passthroughZh: {} }, "qwen2.1", "image"), false, "空 map 合法：整表存在 ⇒ 没有行就是 off");
	eq(entryPassthroughFlag({ passthroughZh: {}, imagePassthroughZh: true }, "qwen2.1", "image"), false, "0.8.1：空表也算有表，legacy true 不再抬（面板清空后两侧都得关）");
	eq(entryPassthroughFlag({ passthroughZh: "junk", imagePassthroughZh: true }, "qwen2.1", "image"), true, "脏 map(非对象)整层作废 → 回落 legacy");
	eq(entryPassthroughFlag({ imagePassthroughZh: true }, "qwen2.1", "tts"), false, "旗标按 kind 取值:image 旗标不点亮 tts");
	eq(entryPassthroughFlag({ ttsPassthroughZh: true, videoPassthroughZh: true }, "x", "tts"), true, "tts kind 读 ttsPassthroughZh");
	eq(entryPassthroughFlag(undefined, "x", "image"), false, "stored 为 undefined 也不炸(可选链)");
	eq(entryPassthroughFlag({ passthroughZh: { other: true }, imagePassthroughZh: true }, "qwen2.1", "image"), false, "0.8.1：map 里只有别的条目 ⇒ 本条目没有行就是 off，不再走 legacy（真机两个 minimax 条目就是这个形状）");
	eq(entryPassthroughFlag({ passthroughZh: { "qwen2.1": true } }, "qwen2.1", "tts"), true, "条目 map 是 kind 无关的:条目 on 对所有 kind 生效");

	/* ---------- 8) view 信封 + source 判定链(FINDING-2) ---------- */

	{
		const f = newStore("view-empty");
		const v = f.store.view({});
		eqJson(v.stored, {}, "无 settings.json → view().stored 是空对象(存值层可观测)");
		eq(v.effective.comfyMaxSteps, null, "view:上限缺省 null(off),不是某个数字兜底");
		eq(v.effective.comfyMaxCfg, null, "view:comfyMaxCfg 缺省 null");
		eq(v.effective.comfyMaxDuration, null, "view:comfyMaxDuration 缺省 null");
		eqJson(PASSTHROUGH_KEYS.map((spec) => v.effective[spec.key]), [false, false, false, false, false], "view:五枚 legacy 布尔恒是真布尔(面板不会看到 undefined)");
		eqJson(v.effective.passthroughZh, {}, "view:effective.passthroughZh 缺省 {}(面板可按条目渲染)");
		eq(v.source, "config", "无存值 → source=config");
		const v2 = f.store.view({ comfyMaxSteps: 30, comfyMaxCfg: 4 });
		eq(v2.effective.comfyMaxSteps, 30, "无存值时 Config 值生效(effectiveLimit 回退链第二级)");
		eq(v2.effective.comfyMaxCfg, 4, "Config 的小数上限也生效");
		eq(f.store.view({ comfyMaxSteps: "abc" }).effective.comfyMaxSteps, null, "Config 里的非法值按 off(不透传脏值)");
		eq(f.store.view({ comfyMaxSteps: 0 }).effective.comfyMaxSteps, null, "Config 0 也按 off(0 不是正数)");
		eq(f.store.view({ comfyMaxSteps: 20 }).effective.comfyMaxSteps, 20, "Config 合法上限生效");
	}
	{
		const f = newStore("view-zhonly", JSON.stringify({ passthroughZh: { a: true } }));
		const v = f.store.view({});
		eqJson(v.effective.passthroughZh, { a: true }, "只有条目 map 存值时 effective.passthroughZh 仍正确");
		eq(v.source, "storage", "FIXED(FINDING-2, captain):source 判定链现枚举非空 ZH_MAP_KEY → 只有 map 存值时也报 storage");
		const chainStart = SET_SRC.lastIndexOf("source:");
		const chainEnd = SET_SRC.indexOf(': "config"', chainStart);
		ok(chainStart > 0 && chainEnd > chainStart, "源码锚点在位(source: … : \"config\")");
		const chain = SET_SRC.slice(chainStart, chainEnd + 10);
		ok(chain.includes("baseUrl") && chain.includes("LIMIT_KEYS.some") && chain.includes("PASSTHROUGH_KEYS.some"), "同一条链确实枚举了 baseUrl/上限/legacy 旗标");
		ok(chain.includes("ZH_MAP_KEY"), "FIXED(FINDING-2) 源码自证:source 链里已含 ZH_MAP_KEY");
	}

	/* ---------- 9) resolver 懒读(改文件 / POST 后无需重建 store) ---------- */

	{
		const f = newStore("lazy-a");
		eq(f.store.resolveComfyMaxSteps(undefined), null, "懒读:起始无上限");
		writeFileSync(join(f.dir, "settings.json"), JSON.stringify({ comfyMaxSteps: 30 }), "utf8");
		eq(f.store.resolveComfyMaxSteps(undefined), 30, "懒读:外部改文件后下一次读即生效(无需重建 store / 重载插件)");
		writeFileSync(join(f.dir, "settings.json"), JSON.stringify({ comfyMaxSteps: "nope" }), "utf8");
		eq(f.store.resolveComfyMaxSteps(undefined), null, "懒读:改成非法值 → 立刻回 off");
		f.store.applyPatch(f.store.parsePatch({ comfyMaxSteps: 40 }));
		eq(f.store.resolveComfyMaxSteps(undefined), 40, "懒读:面板 POST(applyPatch)后下一次工具调用即生效");
		eq(f.store.resolvePassthroughEntryFlag("qwen2.1", "image"), false, "懒读:条目旗标起始 off");
		f.store.applyPatch(f.store.parsePatch({ passthroughZh: { "qwen2.1": true } }));
		eq(f.store.resolvePassthroughEntryFlag("qwen2.1", "image"), true, "懒读:map POST 后旗标立即翻转");
		eq(f.store.resolvePassthroughZh().imagePassthroughZh, false, "懒读:五枚旗标一次读,仍是缺省 false");
		f.store.applyPatch(f.store.parsePatch({ imagePassthroughZh: true }));
		eq(f.store.resolvePassthroughZh().imagePassthroughZh, true, "懒读:legacy 旗标 POST 后立即生效");
		eq(f.store.resolvePassthroughZhMap()["qwen2.1"], true, "懒读:resolvePassthroughZhMap 也读到最新 map");
	}

	/* ---------- 10) 真实路由 GET / POST(lib/routes/settings.js) ---------- */

	{
		const f = newStore("route-a");
		let route = null;
		registerSettingsRoutes({ effect: (fn) => { fn(); } }, { register: (r) => { route = r; } }, { comfyMaxSteps: 12 }, f.store);
		ok(route !== null, "路由注册:webServer.register 收到一条路由");
		eq(route.kind, "exact", "路由 kind=exact");
		eq(ROUTE_BASE, "/comfyui", "ROUTE_BASE 字面值");
		eq(route.path, `${ROUTE_BASE}/settings`, "路由路径 = ROUTE_BASE + /settings");

		const call = async (method, rawBody) => {
			const res = {
				statusCode: 0,
				headers: null,
				text: "",
				writeHead(status, headers) {
					this.statusCode = status;
					this.headers = headers;
				},
				end(data) {
					if (data !== undefined) this.text += data;
				},
			};
			const req = { method };
			if (rawBody !== undefined) {
				let sent = false;
				req[Symbol.asyncIterator] = () => ({
					next: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: Buffer.from(rawBody, "utf8") })),
				});
			}
			await route.handler(req, res);
			return { status: res.statusCode, text: res.text, json: res.text === "" ? null : JSON.parse(res.text) };
		};

		const get = await call("GET");
		eq(get.status, 200, "GET /comfyui/settings → 200");
		eq(get.json.effective.comfyMaxSteps, 12, "GET 响应里 Config 上限生效(无存值)");
		eqJson(get.json.effective.passthroughZh, {}, "GET 响应带 passthroughZh 信封(缺省 {})");
		eq(get.json.source, "config", "GET 无存值 → source=config");

		const put = await call("PUT", "{}");
		eq(put.status, 405, "非 GET/POST → 405");
		eqJson(put.json, { error: "method not allowed" }, "405 信封");

		const bad1 = await call("POST", JSON.stringify({ comfyMaxSteps: "50" }));
		eq(bad1.status, 400, "POST 非法上限 → 400");
		eq(bad1.json.error, limitIntMsg(labelOf("comfyMaxSteps")), "400 文案逐字等于源码模板(整数键变体)");
		const bad2 = await call("POST", JSON.stringify({ imagePassthroughZh: "yes" }));
		eq(bad2.status, 400, "POST 非法布尔 → 400");
		eq(bad2.json.error, passMsg(labelOf("imagePassthroughZh")), "布尔 400 文案逐字");
		const bad3 = await call("POST", JSON.stringify({ passthroughZh: "oops" }));
		eq(bad3.status, 400, "POST 非法条目 map → 400");
		eq(bad3.json.error, zhMsg, "map 400 文案逐字");
		const dirty = await call("POST", JSON.stringify({ passthroughZh: { good: true, bad: "yes" } }));
		eq(dirty.status, 400, "POST map 单行脏值 → 整表 400");

		const good = await call("POST", JSON.stringify({ comfyMaxDuration: 9, passthroughZh: { one: true, two: false } }));
		eq(good.status, 200, "POST 合法载荷 → 200");
		eq(good.json.effective.comfyMaxDuration, 9, "200 响应回显 effective 新值");
		eqJson(good.json.effective.passthroughZh, { one: true, two: false }, "F1 收口:成功 POST 把整张 map(含 false 行)完整回显 —— 与 captain probe 一致,当前源码不可复现该 finding");
		eq(good.json.source, "storage", "POST 之后 source=storage");
		eq(f.store.resolveComfyMaxDuration(undefined), 9, "POST 后闸门解析器立即看到新上限(懒读闭环)");

		const broken = await call("POST", "{ not json");
		eq(broken.status, 400, "POST 请求体不是 JSON → 400(readJsonBody 层)");
		ok(broken.text.includes("body is not valid JSON"), "readJsonBody 的 400 文案");
		eq(f.warns.length, 0, "路由路径全程零 warn(错误都走 400,不写 warn 日志)");
	}
} finally {
	// scratch 在下面统一清理;finally 只保证断言汇总一定打印
}

rmSync(scratch, { recursive: true, force: true });

console.log(`[verify-rebuilt-taskc-settings] 断言 ${assertions},失败 ${failed}`);
if (failed > 0) {
	console.log("SOME FAILED");
	process.exitCode = 1;
} else {
	console.log("ALL PASS");
}
