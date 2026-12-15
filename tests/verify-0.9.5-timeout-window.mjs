#!/usr/bin/env node
/* 0.9.5 #20 · 两档时间窗（image 15 分钟 / video 45 分钟，存分钟、跑毫秒）—— 离线验收套件
 *
 * 运行：node tests/verify-0.9.5-timeout-window.mjs   → 期望末行 ALL PASS，退出码 0
 *
 * 覆盖什么：
 *  §T 两档表本身：TIMEOUT_KEYS 的形状（整数、区间、fallback、label 点名单位）、kind → 档 的映射
 *     （video → 视频档；image / edit / outpaint / tts / 未知 kind → 图片档，未知 kind 不造第三条路）
 *  §P parsePatch：合法值入库；0 / 越界 / 小数 / 字符串一律 SettingsValidationError 且文案点名字段与单位；
 *     null 是「清除覆盖 → 回默认」而不是「存 0」
 *  §E 默认与换算：没存过 ⇒ 15 / 45 分钟 ⇒ 900000 / 2700000 ms；view 的 effective 回显的是分钟（不是毫秒）；
 *     source 判定在两枚键任一有存值时切到 storage；落盘文件里存的是分钟整数
 *  §R runtime 取档（setSettingsStore 注入临时 store）：按 kind 取档、legacy 显式毫秒覆盖两档、
 *     legacy 为 0 / 未设 / NaN 时一律走档位（0 是「未设置」哨兵，不是「零超时」）
 *  §L 同源与边界（队长在 docs/0.9.5-window-family.md 的裁定）：
 *     图片档默认 × MINUTE_MS == lib/runtime.js 的 DEFAULT_COMFY_JOB_TIMEOUT_MS（全仓不许造第三个数字）；
 *     客户端那五枚窗字面量本卡一枚都不动（RUN_BAND 仍是 7_320_000，SINGLE_BAND 仍走 25 分钟那条）；
 *     lib/runtime.js 里不许出现 timeoutMsByKind / JOB_TIMEOUT_BY_KIND 这类新形状名字（probe 的负控钉）；
 *     submitAndTrack 只留一行取档，不许再留 `config.timeoutMs ?? …` 的旧兜底链
 *  §X 导入导出面：两枚新键进 knownStoredSettingKeys（导出的 settings 段会带上它们），
 *     且不进 NON_IMPORTABLE_SETTING_KEYS（它们是可搬运的用户偏好，不是环境耦合值）
 *  §G 真实路由 GET/POST /comfyui/settings：200 回显新值 + 下一次解析即生效（懒读）；非法值 400 且点名字段
 *
 * 三条负控（改错就红，不是为绿而绿）：
 *  N1 把两档退化成「一刀切 900000 ms」→ §E 的 2700000 与 §R 的 video 断言红
 *  N2 把 video 也接进图片档（映射退化）→ §T 的映射与 §R 的 video=45min 红
 *  N3 让 legacy 不再优先（或把 0 当成有效超时）→ §R 的 legacy 三行红（0 会变成「零超时立刻掐死」）
 *  N4 顺手把 RUN_BAND 一起放大（队长明令 0.9.5 不动）→ §L 的五枚窗字面量红
 *
 * 手法：import 真实现（lib/settings.js / lib/runtime.js / lib/routes/settings.js / index.js 的 Config），
 * 要看源码内部形状的用 readFileSync 切片自证，不手抄副本。不改任何源文件，不碰仓内 store/ 与 settings.json。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	COUNT_MAX,
	DEFAULT_IMAGE_TIMEOUT_MIN,
	DEFAULT_VIDEO_TIMEOUT_MIN,
	IMAGE_TIMEOUT_KEY,
	IMAGE_TIMEOUT_MAX,
	MINUTE_MS,
	NON_IMPORTABLE_SETTING_KEYS,
	TIMEOUT_KEYS,
	TIMEOUT_OVERRIDE_KEY,
	TIMEOUT_OVERRIDE_MAX,
	TIMEOUT_OVERRIDE_MIN,
	VIDEO_TIMEOUT_KEY,
	VIDEO_TIMEOUT_MAX,
	SettingsValidationError,
	createSettingsStore,
	knownStoredSettingKeys,
	timeoutSpecForKind,
} from "../lib/settings.js";
import { registerSettingsRoutes } from "../lib/routes/settings.js";
import { ROUTE_BASE } from "../lib/http.js";
import {
	DEFAULT_COMFY_JOB_TIMEOUT_MS,
	DEFAULT_COMFY_VIDEO_TIMEOUT_MS,
	DEFAULT_PROMPT_TIMEOUT_MS,
	resolveJobTimeoutMinutes,
	resolveJobTimeoutMs,
	setSettingsStore,
} from "../lib/runtime.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => readFileSync(join(ROOT, ...p), "utf8");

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
	console.log(`FAIL: ${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
};
const eqJson = (actual, expected, what) => {
	assertions += 1;
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a === b) return;
	failed += 1;
	console.log(`FAIL: ${what} —— 期望 ${b}，实得 ${a}`);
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
			console.log(`FAIL: ${what} —— 抛的不是 SettingsValidationError：${error && error.message}`);
			return;
		}
		const missing = needles.filter((needle) => !String(error.message).includes(needle));
		if (missing.length > 0) {
			failed += 1;
			console.log(`FAIL: ${what} —— message 缺少 ${JSON.stringify(missing)}；实际 ${JSON.stringify(error.message)}`);
		}
	}
};
const countOf = (haystack, needle) => {
	let n = 0;
	let at = haystack.indexOf(needle);
	while (at !== -1) {
		n += 1;
		at = haystack.indexOf(needle, at + needle.length);
	}
	return n;
};

const scratch = mkdtempSync(join(tmpdir(), "dsh-comfyui-095-timeout-"));
const newStore = (name) => {
	const dir = join(scratch, name);
	mkdirSync(dir, { recursive: true });
	return { dir, store: createSettingsStore(dir, { log: { warn() {} } }) };
};

try {
	console.log("— §T 两档表与 kind → 档 的映射 —");
	{
		eqJson(TIMEOUT_KEYS.map((spec) => [spec.key, spec.min, spec.max, spec.integer, spec.fallback]),
			[[IMAGE_TIMEOUT_KEY, 1, IMAGE_TIMEOUT_MAX, true, DEFAULT_IMAGE_TIMEOUT_MIN],
				[VIDEO_TIMEOUT_KEY, 1, VIDEO_TIMEOUT_MAX, true, DEFAULT_VIDEO_TIMEOUT_MIN]],
			"§T 两档表就是这两行：图片 1–240 默认 15、视频 1–600 默认 45，都是整数分钟");
		eq(IMAGE_TIMEOUT_MAX, 240, "§T 图片档上限 240 分钟（4 小时，够 P0 的长图批次又不至于挂一整天）");
		eq(VIDEO_TIMEOUT_MAX, 600, "§T 视频档上限 600 分钟（两段式 2×45 之外还容得下更长的成片）");
		ok(TIMEOUT_KEYS.every((spec) => String(spec.label).includes("分钟")), "§T label 里写明单位是分钟（面板与 400 文案都要用它点名单位）");
		eq(MINUTE_MS, 60_000, "§T 一分钟的毫秒数只此一处定义");
		for (const kind of ["image", "edit", "outpaint", "tts", "nonsense-kind", undefined, null]) {
			eq(timeoutSpecForKind(kind).key, IMAGE_TIMEOUT_KEY, `§T kind=${JSON.stringify(kind)} 吃图片档`);
		}
		eq(timeoutSpecForKind("video").key, VIDEO_TIMEOUT_KEY, "§T 只有 video 吃视频档（负控 N2）");
	}

	console.log("— §P parsePatch：合法 / 非法 / null 清覆盖 —");
	{
		const f = newStore("patch-shape");
		eqJson(f.store.parsePatch({ [IMAGE_TIMEOUT_KEY]: 30 }), { [IMAGE_TIMEOUT_KEY]: 30 }, "§P 合法图片档入库");
		eqJson(f.store.parsePatch({ [VIDEO_TIMEOUT_KEY]: 45 }), { [VIDEO_TIMEOUT_KEY]: 45 }, "§P 合法视频档入库");
		eqJson(f.store.parsePatch({ [IMAGE_TIMEOUT_KEY]: 1, [VIDEO_TIMEOUT_KEY]: 600 }), { [IMAGE_TIMEOUT_KEY]: 1, [VIDEO_TIMEOUT_KEY]: 600 }, "§P 区间端点都收");
		eqJson(f.store.parsePatch({ [IMAGE_TIMEOUT_KEY]: null }), { [IMAGE_TIMEOUT_KEY]: null }, "§P null 是「清除覆盖」，patch 里留 null 交给 applyPatch 删行");
		throwsValidation(() => f.store.parsePatch({ [IMAGE_TIMEOUT_KEY]: 0 }), [IMAGE_TIMEOUT_KEY, "1–240", "分钟"], "§P 0 分钟被拒（0 会让作业一发出去就判超时）");
		throwsValidation(() => f.store.parsePatch({ [IMAGE_TIMEOUT_KEY]: 241 }), [IMAGE_TIMEOUT_KEY, "1–240"], "§P 图片档 241 被拒");
		throwsValidation(() => f.store.parsePatch({ [VIDEO_TIMEOUT_KEY]: 601 }), [VIDEO_TIMEOUT_KEY, "1–600"], "§P 视频档 601 被拒（负控：上限不是随手抄的图片档）");
		throwsValidation(() => f.store.parsePatch({ [VIDEO_TIMEOUT_KEY]: 0 }), [VIDEO_TIMEOUT_KEY], "§P 视频档 0 被拒");
		throwsValidation(() => f.store.parsePatch({ [IMAGE_TIMEOUT_KEY]: 2.5 }), [IMAGE_TIMEOUT_KEY], "§P 小数分钟被拒（档位是整数）");
		throwsValidation(() => f.store.parsePatch({ [IMAGE_TIMEOUT_KEY]: "15" }), [IMAGE_TIMEOUT_KEY], "§P 字符串分钟被拒");
		throwsValidation(() => f.store.parsePatch({ [IMAGE_TIMEOUT_KEY]: -1 }), [IMAGE_TIMEOUT_KEY], "§P 负数被拒");
		ok(f.store.parsePatch({ nonsenseBandMin: 5 }) !== null, "§P 未知键不报错（沿用既有口径：静默丢弃，见 readStored 白名单）");
		eq(f.store.parsePatch({ nonsenseBandMin: 5 })[IMAGE_TIMEOUT_KEY], undefined, "§P 未知键不会顺手写进两档");
	}

	console.log("— §E 默认值、毫秒换算、view 信封与落盘形状 —");
	{
		const f = newStore("defaults");
		eq(f.store.resolveImageTimeoutMin(), DEFAULT_IMAGE_TIMEOUT_MIN, "§E 没存过 ⇒ 图片档默认 15 分钟");
		eq(f.store.resolveVideoTimeoutMin(), DEFAULT_VIDEO_TIMEOUT_MIN, "§E 没存过 ⇒ 视频档默认 45 分钟（backlog 第 20 条的用户拍板值）");
		eq(f.store.resolveTimeoutMinForKind("video"), 45, "§E 按 kind 取分钟：video = 45");
		eq(f.store.resolveTimeoutMinForKind("edit"), 15, "§E 按 kind 取分钟：edit = 15");
		eq(f.store.resolveTimeoutMsForKind("video"), 2_700_000, "§E 视频档换算成毫秒 = 2700000（负控 N1：一刀切就这里红）");
		eq(f.store.resolveTimeoutMsForKind("image"), 900_000, "§E 图片档换算成毫秒 = 900000（与 0.9.4 及之前逐毫秒相同，图片路径行为不变）");
		const v0 = f.store.view({});
		eq(v0.effective[IMAGE_TIMEOUT_KEY], 15, "§E GET 信封回显分钟 15，不是毫秒（面板要显示分钟）");
		eq(v0.effective[VIDEO_TIMEOUT_KEY], 45, "§E GET 信封回显分钟 45");
		eq(v0.source, "config", "§E 没有存值时 source=config（既有判定链不被新键破坏）");
		f.store.applyPatch(f.store.parsePatch({ [IMAGE_TIMEOUT_KEY]: 20 }));
		const v1 = f.store.view({});
		eq(v1.effective[IMAGE_TIMEOUT_KEY], 20, "§E applyPatch 后 effective 立即是新值（懒读，不需重载插件）");
		eq(v1.effective[VIDEO_TIMEOUT_KEY], 45, "§E 只改图片档不动视频档");
		eq(v1.source, "storage", "§E 两枚新键任一有存值 ⇒ source 切到 storage");
		eq(f.store.resolveTimeoutMsForKind("image"), 1_200_000, "§E 改档后毫秒跟着变（20 分钟 = 1200000）");
		const onDisk = JSON.parse(readFileSync(join(f.dir, "settings.json"), "utf8"));
		eq(onDisk[IMAGE_TIMEOUT_KEY], 20, "§E 落盘存的是分钟整数，不是毫秒");
		eq(onDisk[VIDEO_TIMEOUT_KEY], undefined, "§E 没改的档不落盘（保持「没存 = 用默认」）");
		f.store.applyPatch(f.store.parsePatch({ [IMAGE_TIMEOUT_KEY]: null }));
		eq(f.store.resolveImageTimeoutMin(), DEFAULT_IMAGE_TIMEOUT_MIN, "§E 传 null 清覆盖 → 回到 15 分钟默认");
		// 脏值（手改文件写进越界值）等同于没存：不能让一个坏字节把提交拖进未知区间
		const dirtyDir = join(scratch, "dirty");
		mkdirSync(dirtyDir, { recursive: true });
		const dirtyFile = join(dirtyDir, "settings.json");
		writeFileSync(dirtyFile, JSON.stringify({ [IMAGE_TIMEOUT_KEY]: 99999 }), "utf8");
		const dirty = createSettingsStore(dirtyDir, { log: { warn() {} } });
		eq(dirty.resolveImageTimeoutMin(), DEFAULT_IMAGE_TIMEOUT_MIN, "§E 盘上脏值（越界）等同于没存，回默认 15");
		eq(dirty.resolveTimeoutMsForKind("image"), 900_000, "§E 脏值路径下毫秒回落到图片档默认");
	}

	console.log("— §R runtime 取档：按 kind / legacy 覆盖 / 0 是未设置 —");
	{
		const f = newStore("runtime-band");
		setSettingsStore(f.store);
		eq(resolveJobTimeoutMs({}, "image"), 900_000, "§R 没给 legacy ⇒ image 900000 ms");
		eq(resolveJobTimeoutMs({}, "edit"), 900_000, "§R edit 走图片档");
		eq(resolveJobTimeoutMs({}, "outpaint"), 900_000, "§R outpaint 走图片档");
		eq(resolveJobTimeoutMs({}, "tts"), 900_000, "§R tts 走图片档（语音是秒级作业，同档只是不给它单独口子）");
		eq(resolveJobTimeoutMs({}, "video"), 2_700_000, "§R video 走视频档 45 分钟（负控 N1/N2）");
		eq(resolveJobTimeoutMs({}, "unknown-kind"), 900_000, "§R 未知 kind 落图片档，不造第三条路");
		eq(resolveJobTimeoutMinutes("video"), 45, "§R 回执文案要用的「现在这一档是几分钟」（#10 那张卡的把手）");
		eq(resolveJobTimeoutMinutes("image"), 15, "§R 图片档分钟数");
		eq(resolveJobTimeoutMs({ timeoutMs: 8000 }, "video"), 8000, "§R legacy 显式毫秒压过视频档（0.9.4 及之前的行为不变，负控 N3）");
		eq(resolveJobTimeoutMs({ timeoutMs: 45_000 }, "image"), 45_000, "§R legacy 显式毫秒同样压过图片档");
		eq(resolveJobTimeoutMs({ timeoutMs: 0 }, "video"), 2_700_000, "§R legacy = 0 是「未设置」哨兵，不是零超时（否则每发作业秒失败，负控 N3）");
		eq(resolveJobTimeoutMs({ timeoutMs: undefined }, "video"), 2_700_000, "§R legacy 未给走档位");
		eq(resolveJobTimeoutMs({ timeoutMs: Number.NaN }, "video"), 2_700_000, "§R legacy 是 NaN 走档位（0.9.2 那次 NaN 事故的口径）");
		eq(resolveJobTimeoutMs({ timeoutMs: -5 }, "video"), 2_700_000, "§R legacy 负数不认，走档位");
		eq(resolveJobTimeoutMs(undefined, "image"), 900_000, "§R config 整个缺失也不炸");
		// 档位可改：面板 POST 之后下一发就吃到新值
		f.store.applyPatch(f.store.parsePatch({ [VIDEO_TIMEOUT_KEY]: 90 }));
		eq(resolveJobTimeoutMs({}, "video"), 5_400_000, "§R 改档后下一发作业即生效（90 分钟 = 5400000 ms）");
		eq(resolveJobTimeoutMs({}, "image"), 900_000, "§R 改视频档不动图片档");
		// trackPrompt 自己那层不动：undefined / 空串仍走失控保护层，与档位是两层语义
		eq(resolveJobTimeoutMs({}, "video") > DEFAULT_PROMPT_TIMEOUT_MS, true, "§R 档位毫秒远大于 120s 失控保护层（两者不许合流）");

		// 合同④/⑤的优先级链：存储显式覆盖 > profile Config > 档位。裁决只在 settings 一处。
		const chain = newStore("chain");
		setSettingsStore(chain.store);
		chain.store.applyPatch({ [TIMEOUT_OVERRIDE_KEY]: 30_000 });
		eq(resolveJobTimeoutMs({ timeoutMs: 99_000 }, "image"), 30_000, "§R 存储里的显式覆盖压过 profile 的 Config.timeoutMs");
		eq(chain.store.resolveTimeoutMsOverride({ timeoutMs: 99_000 }), 30_000, "§R 裁决函数自己也认这个次序（不是只在取档点判过）");
		chain.store.applyPatch({ [TIMEOUT_OVERRIDE_KEY]: null });
		eq(resolveJobTimeoutMs({ timeoutMs: 99_000 }, "image"), 99_000, "§R 清掉存储覆盖 ⇒ profile 的值接着生效");
		eq(resolveJobTimeoutMs({ timeoutMs: 0 }, "image"), 900_000, "§R profile 未设（0 = 未设置）⇒ 走图片档默认");
		eq(chain.store.resolveTimeoutMsOverride({}), null, "§R 两边都没给 ⇒ null（「未设置」是 null，不是 0）");
		eq(resolveJobTimeoutMs({}, "image"), 900_000, "§R 两边都没给 ⇒ 档位接手");
		chain.store.applyPatch({ [IMAGE_TIMEOUT_KEY]: 30 });
		eq(resolveJobTimeoutMs({}, "image"), 1_800_000, "§R 改过的图片档也接手（30 分钟 = 1800000 ms）");
		eq(resolveJobTimeoutMinutes("image"), 30, "§R 分钟口径同步（回执与文案要用它，别自己除 60000）");
	}

	console.log("— §L 同源等式与「本卡不动」的边界钉 —");
	{
		const runtimeSrc = read("lib", "runtime.js");
		const settingsSrc = read("lib", "settings.js");
		const clientSrc = read("client", "index.js");
		const indexSrc = read("index.js");
		eq(DEFAULT_IMAGE_TIMEOUT_MIN * MINUTE_MS, DEFAULT_COMFY_JOB_TIMEOUT_MS, "§L 图片档默认 × 一分钟 == runtime 那枚毫秒常量（全仓不许造第三个数字）");
		eq(DEFAULT_COMFY_JOB_TIMEOUT_MS, 900_000, "§L 那枚常量仍是 900000（gallery 两套从 lib/runtime.js 现读它推 RUN_BAND）");
		eq(countOf(runtimeSrc, "= 900_000"), 1, "§L lib/runtime.js 里 900_000 字面量只许出现一次");
		ok(!runtimeSrc.includes("timeoutMsByKind") && !runtimeSrc.includes("JOB_TIMEOUT_BY_KIND"), "§L 不引入 by-kind 映射表那两类形状（probe 的负控钉还守着）");
		eq(countOf(runtimeSrc, "timeoutMs: resolveJobTimeoutMs(config, kind),"), 1, "§L submitAndTrack 只留一行取档");
		eq(countOf(runtimeSrc, "timeoutMs: config.timeoutMs ?? DEFAULT_COMFY_JOB_TIMEOUT_MS,"), 0, "§L 旧的 ?? 兜底链不在调用点复活（「谁赢」只在一处裁决）");
		eq(countOf(settingsSrc, "resolveTimeoutMsForKind"), 2, "§L ms resolver 只有定义 + 注释引用各一处（第二处会造出「谁换算」的歧义）");
		eq(countOf(settingsSrc, "* MINUTE_MS"), 1, "§L 分钟→毫秒的乘法在 lib/settings.js 里只出现一次");
		// 合同⑤要新增毫秒常量：它必须由分钟推导 ⇒ runtime 里允许【一处】乘法，且只有这一处。
		eq(countOf(runtimeSrc, "* MINUTE_MS"), 1, "§L runtime 里分钟×毫秒只许这一处，就是下面那行默认推导（负控：别在取档点再乘一遍）");
		ok(runtimeSrc.includes("export const DEFAULT_COMFY_VIDEO_TIMEOUT_MS = DEFAULT_VIDEO_TIMEOUT_MIN * MINUTE_MS;"), "§L 视频档毫秒默认由分钟推导 ⇒ 全仓唯一真源仍是分钟数");
		eq(DEFAULT_COMFY_VIDEO_TIMEOUT_MS, DEFAULT_VIDEO_TIMEOUT_MIN * MINUTE_MS, "§L 新增的毫秒常量与分钟真源同源（合同⑤）");
		eq(DEFAULT_COMFY_VIDEO_TIMEOUT_MS, 2_700_000, "§L 它算出来就是 45 分钟 = 2700000 ms");
		eq(countOf(runtimeSrc, "2_700_000"), 0, "§L runtime 里不许出现 2700000 字面量（那会造出第二个真源，改档位就不再跟着变）");
		ok(runtimeSrc.includes("resolveTimeoutMsOverride(config)"), "§L 取档先问 settings 的 LEGACY 裁决（存储 > profile 只在一处判）");
		eq(countOf(runtimeSrc, "config?.timeoutMs"), 0, "§L runtime 不再自己读 config.timeoutMs（比较链搬进 settings 一处，免得两处判「谁赢」）");
		ok(countOf(settingsSrc, "resolveTimeoutMsOverride") >= 2, "§L LEGACY 裁决在 settings 里成对出现（定义 + 出口），不在 runtime 里另立一条链");
		// 客户端五枚窗字面量：队长裁定 0.9.5 一律不动（RUN_BAND 失真的口径写进对外文案，0.9.6 再做 per-kind 窗族）
		for (const name of ["INLINE_SCOPE_OPEN_MS", "GALLERY_WINDOW_AFTER_MS", "LIVE_NO_ANCHOR_SPAN_MS", "GALLERY_FALLBACK_BEFORE_MS"]) {
			ok(new RegExp(`const ${name} = 7_320_000;`).test(clientSrc), `§L 客户端窗 ${name} 仍是 RUN_BAND（7_320_000），本卡一枚都不动（负控 N4）`);
		}
		eq(countOf(clientSrc, "7_320_000"), 8, "§L 客户端 7_320_000 的命中数没变（4 处赋值 + 4 处注释，没有第五枚、也没有把窗改大）");
		ok(/const LIVE_ARTIFACT_WINDOW_MS = 25 \* 60 \* 1000;/.test(clientSrc), "§L SINGLE_BAND 那条（25 分钟）也没动 —— 队长裁定：在飞作业走 jobs 占位，45 分钟不会被它剪");
		eq(countOf(clientSrc, "7_320_000"), 8, "§L 客户端没有多出第五枚 7_320_000，也没有把窗改大");
		ok(clientSrc.includes("imageTimeoutMin") && clientSrc.includes("videoTimeoutMin"), "§L 0.9.5 t5 改口径：客户端【认得】两枚键名（通用设置页要显示与写回它们）——旧钉「客户端不知道两档」作废");
		/* 0.9.5 t5：通用设置页那两行（#20 客户端那一半）落地 ⇒ 上一版这条「客户端不知道两档的存在」必然红
		（vet 的对照实验：换回 HEAD 版 client ⇒ 本套 146/0）。队长 0.9.5 裁的新口径是【客户端不重复档位的算术】：
		允许出现键名、面板 label、读写与 save；禁止三件事——① 分钟→毫秒换算、② 复制那两枚默认分钟数、
		③ 引用服务端的分钟常量或任何超时常量的算术。下面按这三条把【那一节整段】切出来逐条钉，
		而不是只看两个 includes（只 includes 的话，抄一份默认值也能蒙混过去）。 */
		const BAND_BANNER = "/* ---- 0.9.5 #20（用户 m00001）：通用设置里的【两档作业时间窗】";
		const BAND_END = "function GeneralPanel({ state, save, changePosition, changeGalleryPosition, changeSaveCopies }) {";
		const bandSlice = (() => {
			const i = clientSrc.indexOf(BAND_BANNER);
			const j = clientSrc.indexOf(BAND_END);
			ok(i >= 0 && j > i, "§L 两档那整节切得出来（banner 锚点在、GeneralPanel 在其后）");
			return i >= 0 && j > i ? clientSrc.slice(i, j) : "";
		})();
		ok(bandSlice.includes('const TIMEOUT_BAND_KEYS = { image: "imageTimeoutMin", video: "videoTimeoutMin" };'), "§L 键名只在这一处映射到两档（label/读写/save 都从它取，不在别处再写一遍键名）");
		eq(countOf(clientSrc, "imageTimeoutMin"), 1, "§L 客户端全仓 imageTimeoutMin 只出现一次（第二处就是第二个真源）");
		eq(countOf(clientSrc, "videoTimeoutMin"), 1, "§L 客户端全仓 videoTimeoutMin 只出现一次（同上）");
		ok(!bandSlice.includes("MINUTE_MS"), "§L 客户端不引用服务端的分钟常量（引用它等于把换算搬到两端）");
		eq(countOf(bandSlice, "* 60"), 0, "§L 客户端不做分钟→秒/毫秒的乘法（换算只在 lib/settings.js 一处）");
		for (const ms of ["60000", "60_000", "900000", "900_000", "2700000", "2_700_000", "36000000", "36_000_000"]) {
			eq(countOf(bandSlice, ms), 0, `§L 那一节里不出现毫秒字面量 ${ms}（客户端只谈分钟，抄毫秒就是第二个真源）`);
		}
		for (const minute of ["15", "45"]) {
			eq(new RegExp(`(?<![\\d.])${minute}(?![\\d.])`).test(bandSlice), false, `§L 那一节里不复制默认分钟数 ${minute}（默认值只有服务端一处，卡片现读信封）`);
		}
		ok(!/max\s*\(|\/\s*3\b|jobTailWindowMs|JOB_TAIL/.test(bandSlice), "§L 那一节不复述服务端的尾窗算术（尾窗是 lib/runtime.js 的推导，文案只讲行为）");
		eq(countOf(bandSlice, '"/comfyui/settings"'), 2, "§L 那一节只读写 /comfyui/settings 这一张口（GET 一次 + POST 一次，不另开口子）");
		ok(bandSlice.includes("JSON.stringify({ [key]: checked.value })"), "§L 写回发的是【分钟整数】本身（POST body 里就是那一枚键）");
		ok(countOf(clientSrc, "registerComfyuiTimeoutRows(slots)") === 1, "§L 通用设置页槽的接线恰一处（apply() 里那一次）");
		ok(countOf(clientSrc, "h(ComfyTimeoutImageRow)") === 1 && countOf(clientSrc, "h(ComfyTimeoutVideoRow)") === 1, "§L 设置卡里那两行各挂一次（槽不可用时的兜底路径，永远在树上）");
		ok(countOf(clientSrc, '"settings.general.item"') === 1, "§L 槽 key 只写一次（两处挂载共用那一枚常量）");
		ok(countOf(clientSrc, "comfyui.timeout.image") === 1 && countOf(clientSrc, "comfyui.timeout.video") === 1, "§L 两行的 id 各一处，且走 comfyui.* 命名空间（不复用出厂 id ⇒ 不顶替宿主那一格）");
		// index.js：老参数留成 LEGACY 覆盖，默认 0 = 未设置；index.js 里不许出现裸 900000
		eq(countOf(indexSrc, "900_000"), 0, "§L index.js 里没有 900_000 字面量（默认不再来自那枚常量的 zod default）");
		eq(countOf(indexSrc, "900000"), 0, "§L index.js 里没有裸 900000");
		ok(countOf(indexSrc, "timeoutMs: z") === 1, "§L Config.timeoutMs 只剩一处定义");
		ok(/timeoutMs:\s*z[\s\S]{0,200}?\.default\(0\)/.test(indexSrc), "§L Config.timeoutMs 的 zod 默认是 0（= 未设置哨兵）");
		ok(indexSrc.includes("imageTimeoutMin") && indexSrc.includes("videoTimeoutMin"), "§L 老参数的 description 点名两档键名（profile 里的人看得见）");
	}

	console.log("— §X 导入 / 导出面 —");
	{
		const keys = knownStoredSettingKeys();
		ok(keys.includes(IMAGE_TIMEOUT_KEY) && keys.includes(VIDEO_TIMEOUT_KEY), "§X 两枚新键是「已知存储键」⇒ 导出包的 settings 段会带上它们，导入侧也认");
		ok(!NON_IMPORTABLE_SETTING_KEYS.includes(IMAGE_TIMEOUT_KEY) && !NON_IMPORTABLE_SETTING_KEYS.includes(VIDEO_TIMEOUT_KEY), "§X 两枚新键可导入（它们是用户偏好，不是环境耦合值）");
		eq(COUNT_MAX, 8, "§X 顺带钉住「8 抽」这个 RUN_BAND 基数没被本卡动（8×45=360 分钟的失真由此而来）");
		ok(keys.includes(TIMEOUT_OVERRIDE_KEY), "§X 老参数也是「已知存储键」⇒ 它随导出包走、导入侧也认（换机复现时显式覆盖不会掉）");
		ok(!NON_IMPORTABLE_SETTING_KEYS.includes(TIMEOUT_OVERRIDE_KEY), "§X 老参数可导入（它仍是用户偏好，不是环境耦合值）");
		eq(TIMEOUT_OVERRIDE_MIN, 1, "§X 覆盖下限 1 ms（0 只能当「未设置」哨兵，不能存 0）");
		eq(TIMEOUT_OVERRIDE_MAX, 36_000_000, "§X 覆盖上限 36000000 ms = 10 小时（够罩两段式 2×600 分钟，再长就是挂死）");
	}

	console.log("— §G 真实路由 GET / POST /comfyui/settings —");
	{
		const f = newStore("route");
		setSettingsStore(f.store); // 路由与 runtime 读同一枚 store：这才叫「POST 之后下一发作业就生效」
		let route = null;
		registerSettingsRoutes({ effect: (fn) => { fn(); } }, { register: (r) => { route = r; } }, {}, f.store);
		ok(route !== null, "§G 路由注册：webServer.register 收到一条路由");
		eq(route.path, `${ROUTE_BASE}/settings`, "§G 路由路径 = ROUTE_BASE + /settings（读写口不变，面板不必改）");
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
		eq(get.status, 200, "§G GET → 200");
		eq(get.json.effective[IMAGE_TIMEOUT_KEY], 15, "§G GET 里图片档默认 15 分钟");
		eq(get.json.effective[VIDEO_TIMEOUT_KEY], 45, "§G GET 里视频档默认 45 分钟");
		const put = await call("PUT", "{}");
		eq(put.status, 405, "§G 非 GET/POST → 405（既有语义没被新键影响）");
		const bad = await call("POST", JSON.stringify({ [IMAGE_TIMEOUT_KEY]: 0 }));
		eq(bad.status, 400, "§G POST 0 分钟 → 400");
		ok(bad.json.error.includes(IMAGE_TIMEOUT_KEY), "§G 400 文案点名字段（imageTimeoutMin）");
		ok(bad.json.error.includes("1–240") && bad.json.error.includes("分钟"), "§G 400 文案点名区间与单位");
		const bad2 = await call("POST", JSON.stringify({ [VIDEO_TIMEOUT_KEY]: 601 }));
		eq(bad2.status, 400, "§G POST 视频档越界 → 400");
		ok(bad2.json.error.includes(VIDEO_TIMEOUT_KEY) && bad2.json.error.includes("1–600"), "§G 越界文案点名的字段与区间是视频档自己那行");
		const bad3 = await call("POST", JSON.stringify({ [VIDEO_TIMEOUT_KEY]: 2.5 }));
		eq(bad3.status, 400, "§G POST 小数 → 400");
		const good = await call("POST", JSON.stringify({ [IMAGE_TIMEOUT_KEY]: 25, [VIDEO_TIMEOUT_KEY]: 60 }));
		eq(good.status, 200, "§G POST 合法两档 → 200");
		eq(good.json.effective[IMAGE_TIMEOUT_KEY], 25, "§G 200 回显新的图片档");
		eq(good.json.effective[VIDEO_TIMEOUT_KEY], 60, "§G 200 回显新的视频档");
		eq(good.json.source, "storage", "§G POST 之后 source=storage");
		eq(f.store.resolveTimeoutMsForKind("video"), 3_600_000, "§G POST 后 runtime 侧解析器立刻看到新值（懒读闭环，不需重载插件）");
		eq(resolveJobTimeoutMs({}, "video"), 3_600_000, "§G 同一份 store 注入 runtime 后，下一发作业就是新窗口");
		const cleared = await call("POST", JSON.stringify({ [IMAGE_TIMEOUT_KEY]: null, [VIDEO_TIMEOUT_KEY]: null }));
		eq(cleared.status, 200, "§G POST null 清覆盖 → 200");
		eq(cleared.json.effective[IMAGE_TIMEOUT_KEY], 15, "§G 清覆盖后图片档回 15");
		eq(cleared.json.effective[VIDEO_TIMEOUT_KEY], 45, "§G 清覆盖后视频档回 45");
		ok(get.json.effective[TIMEOUT_OVERRIDE_KEY] === null, "§G 没存显式覆盖时 GET 里它就是 null（null 才是「未设置」，不是 0）");

		// 合同④：老 timeoutMs 也能经 POST 下发（不必手改 profile），且它压过两档。
		const ov = await call("POST", JSON.stringify({ [TIMEOUT_OVERRIDE_KEY]: 45_000 }));
		eq(ov.status, 200, "§G POST 老 timeoutMs（毫秒）→ 200：显式覆盖从面板/脚本都能下发");
		eq(ov.json.effective[TIMEOUT_OVERRIDE_KEY], 45_000, "§G GET 回显显式覆盖的毫秒数");
		eq(ov.json.source, "storage", "§G 存了覆盖 ⇒ source=storage（不是被 config 顶掉）");
		eq(resolveJobTimeoutMs({}, "video"), 45_000, "§G 存了覆盖 ⇒ 所有 kind 吃它（0.9.4 及之前的语义，优先级高于档位）");
		eq(resolveJobTimeoutMs({ timeoutMs: 7_000 }, "video"), 45_000, "§G 存储里的覆盖压过 profile 的 Config.timeoutMs（优先级：存储 > profile > 档位）");
		const badOv = await call("POST", JSON.stringify({ [TIMEOUT_OVERRIDE_KEY]: 0 }));
		eq(badOv.status, 400, "§G POST 老参数 0 → 400（存进去的覆盖必须正整数；要清就传 null）");
		ok(badOv.json.error.includes(TIMEOUT_OVERRIDE_KEY) && badOv.json.error.includes("毫秒"), "§G 400 文案点名老参数与单位「毫秒」（免得用户按分钟填错一个数量级）");
		const badOv2 = await call("POST", JSON.stringify({ [TIMEOUT_OVERRIDE_KEY]: TIMEOUT_OVERRIDE_MAX + 1 }));
		eq(badOv2.status, 400, "§G POST 老参数越界 → 400");
		ok(badOv2.json.error.includes(String(TIMEOUT_OVERRIDE_MAX)), "§G 越界文案点名上限（一亿毫秒那种手滑挡得住）");
		const badOv3 = await call("POST", JSON.stringify({ [TIMEOUT_OVERRIDE_KEY]: "45000" }));
		eq(badOv3.status, 400, "§G POST 老参数字符串 → 400（不接收字符串，免得存进去一个没法比较的值）");
		const clearedOv = await call("POST", JSON.stringify({ [TIMEOUT_OVERRIDE_KEY]: null }));
		eq(clearedOv.status, 200, "§G POST null 清除显式覆盖 → 200");
		eq(clearedOv.json.effective[TIMEOUT_OVERRIDE_KEY], null, "§G 清除后 GET 回显 null = 未设置（档位接手）");
		eq(resolveJobTimeoutMs({}, "video"), 2_700_000, "§G 清除覆盖后回到视频档 45 分钟（清除是真清除，不是留个 0 或留个旧值）");
	}

	console.log("— §C Config 侧：老参数不炸、默认 0 —");
	{
		const { Config } = await import("../index.js");
		eq(Config({}).timeoutMs, 0, "§C profile 里不写 timeoutMs ⇒ 解析出 0（= 未设置，两档说话）");
		eq(Config({ timeoutMs: 45_000 }).timeoutMs, 45_000, "§C profile 里显式给了就照给（LEGACY 覆盖仍可用）");
		let rejected = false;
		try {
			Config({ timeoutMs: -1 });
		} catch {
			rejected = true;
		}
		ok(rejected, "§C 负数毫秒被 Config 层挡掉（不放进 runtime 再判）");
		ok(String(Config.dict.timeoutMs.meta.description ?? "").includes("imageTimeoutMin"), "§C description 点名两档键（宿主配置界面读这份，profile 的人看得见）");
		ok(String(Config.dict.timeoutMs.meta.description ?? "").includes("0 (the default) means NOT SET"), "§C description 明写 0 = 未设置，不是「零超时」");
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}

console.log(`[verify-0.9.5-timeout-window] 断言 ${assertions}，失败 ${failed}`);
if (failed > 0) {
	console.log("SOME FAILED");
	process.exitCode = 1;
} else {
	console.log("ALL PASS");
}
