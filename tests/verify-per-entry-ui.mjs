#!/usr/bin/env node
/* tests/verify-per-entry-ui.mjs — 0.6.0 需求⑦（t8 / C3）：编辑页「为该工作流单独设置」的客户端不变量
 *
 * 需求：TTS 以外的每个 kind，除全局百万像素／重抽数之外，每条 API 还能有自己的百万像素与重抽数。
 * 默认（没勾选）跟随全局；只有编辑页勾上「为该工作流单独设置」才激活这条工作流自己的控件。
 *
 * 服务端契约（T4／t7 已落库，客户端只消费、不自己推）：
 *   - store 条目可选 settings＝perWorkflow 布尔 + 勾选时才带的 mp／count；缺省＝跟随全局；
 *   - /workflows 每行与 /workflows/graph 都回 settingsRaw（原样那份）+ settingsEffective（此刻生效值＋来源）；
 *   - /workflows/save 带 settings 就写、【省略就保留原值】；tts 一律拒（连 perWorkflow:false 都拒）；
 *     mp 限条目尺 0.5–16（上限＝lib/pixels.js 的 NODE_MP_MAX，即 ResolutionSelector 节点自己的硬上限；
 *     全局滑杆那把尺是 0.5–4，两把尺的理由见 docs/0.7.1-decisions.md D1），count 限 1–8 的整数，
 *     video 的 count 恒 1；非法值回 400，不静默修正。
 *
 * 客户端形状（本文件钉的不变量）：
 *   1) 三个纯函数 + 一枚回显文案函数，全在 client/index.js 顶层：perEntryControlsOf（控件该不该出、
 *      开不开、框里显示什么）、perEntrySettingsIssue（提交前即时校验）、perEntrySettingsPayload
 *      （要发给服务端那份；跟库里已存的一样就返回 null＝连 settings 键都不发）、perEntryReadoutOf；
 *   2) 自动保存通道复用既有那一条：rememberPending 记基线 → scheduleSave 排 280ms debounce →
 *      persistEditor 只把草稿上算好的 settingsPending 捎进那次 POST（没待写补丁时 body 与 0.5.0 逐字相同）；
 *   3) 写失败按 pendingRef 里的 settings 记录整份回滚（type:"settings" 那条分支），非法值在客户端就被挡下、
 *      压根进不了 payload，用户敲的那串字符留在框里；
 *   4) tts／配置文件类条目（source 不是 store）整块不渲染；切换条目时草稿重建，不串味。
 *
 * 手法与其它 fixture 套件一致：只切 client/index.js 的现势源码，纯函数用 new Function 求值，
 * 不抄副本、不 spawn 子进程、不写盘、不联网。 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COUNT_MAX, COUNT_MIN } from "../lib/settings.js";
import { MP_MAX, MP_MIN, NODE_MP_MAX } from "../lib/pixels.js";
/* 0.9.9 需求②：高清放大那一档的 mp 尺与 pixels 同源，这里直接比数值，漂移就红。 */
import { UPSCALE_DEFAULT_MP, UPSCALE_MAX_MP, UPSCALE_MIN_MP } from "../lib/pixels.js";

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);

const CLIENT_SRC = readFileSync(join(import.meta.dirname, "..", "client", "index.js"), "utf8");
const lines = CLIENT_SRC.split(/\r?\n/);
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");

const lineWith = (needle) => {
	const index = lines.findIndex((line) => line.includes(needle));
	ok(index >= 0, `锚点在 client/index.js 里：${JSON.stringify(needle)}`);
	return index;
};
/* 锚点行起、大括号配平收尾（同 panel_zh_order_fixture_test.cjs / verify-drawer-align.mjs）：
   求值的是文件现势里那份函数，不是本文件抄的一份。前提：注释里不写大括号（源码侧纪律）。 */
const braceBalance = (needle) => {
	const start = lineWith(needle);
	let depth = 0;
	let opened = false;
	const collected = [];
	for (let index = start; index < lines.length; index += 1) {
		const line = lines[index];
		collected.push(line);
		for (const ch of line) {
			if (ch === "{") {
				depth += 1;
				opened = true;
			} else if (ch === "}") depth -= 1;
		}
		if (opened && depth === 0) return collected.join("\n");
	}
	ok(false, `大括号没配平：${JSON.stringify(needle)}`);
	return "";
};
const trimmedLine = (index) => (index >= 0 && index < lines.length ? lines[index].trim() : "");
/* 三元表达式不是大括号包起来的，braceBalance 会在第一个 { style: ... } 配平时就早退，
   所以这一块的收尾按【整行字面量】找：const 赋值那串的最后就是「: null;」那一行。 */
const sliceToTrim = (startNeedle, endTrim) => {
	const start = lineWith(startNeedle);
	for (let index = start; index < lines.length; index += 1) {
		if (lines[index].trim() === endTrim) return lines.slice(start, index + 1).join("\n");
	}
	ok(false, `切片收尾没找到整行＝${JSON.stringify(endTrim)}（起点 ${JSON.stringify(startNeedle)}）`);
	return "";
};
const indexTrimEqual = (text, from = 0) => {
	for (let index = from; index < lines.length; index += 1) if (lines[index].trim() === text) return index;
	ok(false, `找不到整行＝${JSON.stringify(text)}`);
	return -1;
};
/* 从某行起、到【之后】第一次出现某锚点的行前收尾（用于「这块组装逻辑」的切片，不含收尾注释行） */
const blockFrom = (startNeedle, endNeedle) => {
	const a = lineWith(startNeedle);
	const b = lines.findIndex((line, index) => index > a && line.includes(endNeedle));
	ok(b > a, `块收尾锚点在切片起点之后：${JSON.stringify(endNeedle)}`);
	return b > a ? lines.slice(a, b).join("\n") : "";
};

/* ---------------- 1) 常量：与服务端同一把【条目尺】 ----------------
   0.7.1 需求④之后有两把尺：全局 MP_MIN/MP_MAX（0.5–4）与条目 MP_MIN/NODE_MP_MAX（0.5–16）。
   这里把客户端的常量直接跟服务端导出的那两个值比，漂移就红，不再抄一遍数字。 */
/* 0.9.9 需求②：客户端那份纯函数现在引用了三枚新常量（无抽数 kind 表 + upscale 的 mp 窗）。
   这套件的取源手法是「按单行needle 抓声明」，新常量不列进来 new Function 里就会 ReferenceError，
   所以三枚都要显式钉在表里 —— 顺带也就钉住了「它们必须是单行字面量」这个约定。 */
const CONST_NEEDLES = ["const ENTRY_MP_MIN =", "const ENTRY_MP_MAX =", "const ENTRY_MP_STEP =", "const ENTRY_COUNT_MIN =", "const ENTRY_COUNT_MAX =", "const ENTRY_COUNT_STEP =", "const ENTRY_SETTINGS_KINDS =", "const ENTRY_NO_COUNT_KINDS =", "const ENTRY_UPSCALE_MP_MIN =", "const ENTRY_UPSCALE_MP_MAX ="];
for (const needle of CONST_NEEDLES) ok(lineWith(needle) >= 0, `常量声明在位：${needle}`);
const constSrc = CONST_NEEDLES.map((needle) => lines[lineWith(needle)]).join("\n");

const PURE_NEEDLES = ["const perEntryControlsOf = (entryKind, settingsStored, effective) => {", "const perEntrySettingsIssue = (entryKind, mpText, countText, showMp = true) => {", "const perEntrySettingsPayload = (entryKind, draft, stored) => {", "const perEntryReadoutOf = (controls) => {"];
const pureSrc = PURE_NEEDLES.map((needle) => braceBalance(needle)).join("\n");
const PURE = new Function(`${constSrc}\n${pureSrc}\nreturn { perEntryControlsOf, perEntrySettingsIssue, perEntrySettingsPayload, perEntryReadoutOf, ENTRY_MP_MIN, ENTRY_MP_MAX, ENTRY_MP_STEP, ENTRY_COUNT_MIN, ENTRY_COUNT_MAX, ENTRY_COUNT_STEP, ENTRY_SETTINGS_KINDS, ENTRY_NO_COUNT_KINDS, ENTRY_UPSCALE_MP_MIN, ENTRY_UPSCALE_MP_MAX };`)();
const controlsOf = PURE.perEntryControlsOf;
const issueOf = PURE.perEntrySettingsIssue;
const payloadOf = PURE.perEntrySettingsPayload;
const readoutOf = PURE.perEntryReadoutOf;

eq(PURE.ENTRY_MP_MIN, MP_MIN, "条目 mp 下限＝服务端 MP_MIN（两把尺共用同一个下限）");
eq(PURE.ENTRY_MP_MAX, NODE_MP_MAX, "条目 mp 上限＝服务端 NODE_MP_MAX＝ResolutionSelector 节点的硬上限（0.7.1 需求④）");
ok(PURE.ENTRY_MP_MAX > MP_MAX, `条目尺比全局滑杆那把尺宽（${PURE.ENTRY_MP_MAX} > 全局 MP_MAX ${MP_MAX}），所以「上限＝NODE_MP_MAX」不是同义反复，而是真的放宽`);
eq(MP_MAX, 4, "（对照）全局那把尺的上限仍是 MP_MAX＝4，没有被顺手放宽到 16");
eq(PURE.ENTRY_MP_STEP, 0.1, "条目 mp 步进 0.1");
eq(PURE.ENTRY_COUNT_MIN, COUNT_MIN, "条目 count 下限＝服务端 COUNT_MIN（count 仍只有一把尺）");
eq(PURE.ENTRY_COUNT_MAX, COUNT_MAX, "条目 count 上限＝服务端 COUNT_MAX（mp 放宽不带动 count）");
eq(PURE.ENTRY_COUNT_STEP, 1, "条目 count 步进＝整数 1");
/* 1.0.3 T6a（t2 需求②）：inpaint 进这两张表 —— 服务端 lib/settings.js:550-596 的 kindAcceptsEntrySettings /
   kindTakesEntryMp 已含 inpaint（条目档只有 { perWorkflow, mp } 两键，带 count 直接 400「不设抽数」），
   客户端这两张 mirror 表同步 ⇒ 名单各多一枚 "inpaint"。原来那两条「inpaint 不在」的旧钉是 0.9.6 裁定 2 的形状，
   1.0.3 需求② 明面反转它（docs/1.0.3-recon.md 需求②），所以这里按新契约钉：inpaint 在条目级设置名单里、
   也在无抽数名单里。tts 仍在门外（下面那条负控一字未松）。 */
eq(PURE.ENTRY_SETTINGS_KINDS, ["image", "edit", "outpaint", "video", "upscale", "inpaint"], "1.0.3 起这六类 kind 有条目级设置（upscale / inpaint 只放 mp 半侧）");
ok(!PURE.ENTRY_SETTINGS_KINDS.includes("tts"), "tts 不在条目级设置的 kind 名单里（需求⑦＋服务端 tts 一律拒）");
ok(PURE.ENTRY_SETTINGS_KINDS.includes("inpaint"), "1.0.3 需求②：inpaint 在名单里（反转 0.9.6 裁定 2；条目档只有 mp，没有 count）");
eq(PURE.ENTRY_NO_COUNT_KINDS, ["video", "upscale", "inpaint"], "不设抽数的只有 video / upscale / inpaint 三类（客户端那张 mirror 表）");
eq(PURE.ENTRY_UPSCALE_MP_MIN, UPSCALE_MIN_MP, "upscale 的条目 mp 下限＝服务端 UPSCALE_MIN_MP（2K＝2560×1440）");
eq(PURE.ENTRY_UPSCALE_MP_MAX, UPSCALE_MAX_MP, "upscale 的条目 mp 上限＝服务端 UPSCALE_MAX_MP（ResizeImageMaskNode 的 16.0 节点口径）");
ok(UPSCALE_MIN_MP > MP_MIN && UPSCALE_MAX_MP > PURE.ENTRY_MP_MAX, "upscale 那把尺比 0.5–4（全局）与 0.5–16（条目）都高出一截，是独立的一把（4K＝8.2944 会被全局尺夹回 4 MP）");
ok(MP_MAX < UPSCALE_DEFAULT_MP, "（对照）全局那把尺的上限 4 MP 连这一档的缺省 4K（8.2944）都容不下 ⇒ upscale 必须有自己的一把尺，不能复用 imageMp");

/* ---------------- 2) perEntryControlsOf：出不出、开不开、框里显示什么 ---------------- */
eq(controlsOf("tts", null, { mp: 1, count: 3 }).show, false, "tts 整块不出（show=false）");
eq(controlsOf("", null, { mp: 1, count: 3 }).show, false, "未知 kind 整块不出");
eq(controlsOf(undefined, null, null).show, false, "kind 缺失也不出（脏输入不崩）");
for (const k of ["image", "edit", "outpaint", "video", "upscale", "inpaint"]) eq(controlsOf(k, null, { mp: 1, count: 3 }).show, true, `${k} 出这一整块`);

/* ---------------- 1c) 1.0.3 需求②：inpaint 与 upscale 同形——只有 mp 半侧，抽数那一问整个不存在 ---------------- */
const ip = controlsOf("inpaint", null, { mp: 1, count: null, source: "global" });
eq(ip.showCount, false, "inpaint 不出抽数控件（服务端 kindTakesEntryCount 不含它）");
eq(ip.count, 1, "inpaint 的 count 字段也是 showCount=false 那侧的占位 1（库里存了也不采信）");
eq(controlsOf("inpaint", { perWorkflow: true, mp: 2, count: 5 }, { mp: 2, count: null }).count, 1, "库里就算存了 count:5，inpaint 也不采信（payload 更不带 count）");
eq(ip.countFixedText, "该类型不设抽数（恒出 1 张）", "inpaint 的回显借用「不设抽数」那一句（它不是视频重抽），与 upscale 同一句");
eq(Object.keys(payloadOf("inpaint", { perWorkflow: true, mp: 2, count: 5 }, null)).join(","), "perWorkflow,mp", "inpaint 的 payload 不带 count（服务端对带 count 的 inpaint 条目回 400）");
eq(controlsOf("inpaint", null, { mp: 1, count: 1, source: "global" }).showMp, true, "inpaint 这一档适用 mp（服务端 settingsEffective.mp 给了数 ⇒ showMp=true，客户端不按 kind 自己推）");

/* ---------------- 1b) 0.9.9 需求②：upscale 只有 mp 半侧，抽数那一问整个不存在 ---------------- */
const up = controlsOf("upscale", null, { mp: 8.2944, count: null, source: "global" });
eq(up.showCount, false, "upscale 不出抽数控件（服务端 kindTakesEntryCount 不含它）");
/* count 字段沿用 video 那条老形状：showCount=false 时恒为占位 1（渲染层与 payload 都不看它）。
   判据是 showCount，不是这个数 —— 这里钉住「库里存的抽数不会渗进来」，见下面那条 count:5。 */
eq(up.count, 1, "upscale 的 count 字段是 showCount=false 那侧的占位 1（服务端 effective.count 为 null，也不会被读成别的数）");
eq(up.countFixedText, "该类型不设抽数（恒出 1 张）", "upscale 的回显说「不设抽数」，不借用 video 那句「固定 1 次」");
eq(controlsOf("video", null, { mp: 1, count: 1, source: "global" }).countFixedText, "视频重抽固定 1 次", "video 那句文案逐字不变（两类的说法不混用）");
eq(controlsOf("upscale", { perWorkflow: true, mp: 8.2944, count: 5 }, { mp: 8.2944, count: null }).count, 1, "库里就算存了 count:5，upscale 也不采信（仍是占位 1，payload 更不带 count）");
eq(issueOf("upscale", "8.2944", "").ok, true, "upscale：4K 档（8.2944）是合法目标");
eq(issueOf("upscale", "3.6864", "").ok, true, "upscale：2K 档（3.6864）是合法目标（下限本身可取）");
ok(String(issueOf("upscale", "2", "").errors.mp).includes("3.6864"), "upscale：低于 2K 的 mp 在客户端就被挡下，错误句点名下限");
ok(String(issueOf("upscale", "20", "").errors.mp).includes("16.777"), "upscale：高于 4096² 的 mp 在客户端就被挡下，错误句点名上限");
eq(issueOf("upscale", "8.2944", "3").errors.count, undefined, "upscale 不校验 count（根本没这格控件，脏 body 也不报错给前端）");
eq(Object.keys(payloadOf("upscale", { perWorkflow: true, mp: 8.2944, count: 5 }, null)).join(","), "perWorkflow,mp", "upscale 的 payload 不带 count");
eq(payloadOf("upscale", { perWorkflow: true, mp: 8.2944 }, null).mp, 8.2944, "upscale 的 mp 吸位保留四位小数（8.2944 不能被吸成 8.3）");
eq(Object.keys(payloadOf("upscale", { perWorkflow: true, mp: null, count: null }, null)).join(","), "perWorkflow", "null 的 mp/count 都不会被 Number(null)=0 变成 0");
const upRead = readoutOf(controlsOf("upscale", null, { mp: 8.2944, count: null, source: "global" }));
/* 回显那行的百万像素按老约定吸两位（8.2944 → 8.29，只影响显示；写回服务端的 payload 保留四位，见上面那条）。 */
ok(upRead.includes("百万像素 8.29 MP") && upRead.includes("该类型不设抽数（恒出 1 张）") && !/重抽 [0-9]+ 次/.test(upRead), `upscale 回显：目标面积在（吸两位）、抽数只说不设 —— 实得 ${JSON.stringify(upRead)}`);

const off = controlsOf("image", null, { mp: 1.5, count: 4, source: "global" });
eq(off.perWorkflow, false, "没勾（settings 缺省）＝perWorkflow:false");
eq(off.enabled, false, "没勾＝控件 disabled 的判据（渲染层用它写 disabled 属性，不只靠颜色）");
eq(off.mp, 1.5, "没勾时框里显示的是此刻生效的全局 mp");
eq(off.count, 4, "没勾时框里显示的是此刻生效的全局 count");
eq(off.source, "global", "来源标 global＝这份值来自全局层");
const offStored = controlsOf("image", { perWorkflow: false }, { mp: 2, count: 6, source: "global" });
eq([offStored.enabled, offStored.mp, offStored.count], [false, 2, 6], "库里显式存了 perWorkflow:false 也照样只读回显全局值");

const on = controlsOf("image", { perWorkflow: true, mp: 2, count: 5 }, { mp: 1, count: 3, source: "entry" });
eq([on.enabled, on.perWorkflow, on.mp, on.count, on.source], [true, true, 2, 5, "entry"], "勾上＝激活，且显示条目自己存的那份");
eq(controlsOf("image", { perWorkflow: true, mp: "abc", count: 99 }, { mp: 1.2, count: 3 }).mp, 1.2, "勾选但存的是脏 mp → 退回生效值（读侧宽容）");
eq(controlsOf("image", { perWorkflow: true, mp: "abc" }, { mp: 1.2, count: 3 }).count, 3, "勾选但缺 count → 退回生效值");
eq(controlsOf("image", "不是对象", { mp: 1.2, count: 3 }).mp, 1.2, "settings 不是对象＝按没勾选处理，不崩");
eq(controlsOf("image", null, null).mp, null, "effective 也没有 → mp:null（回显走「未设置」，不硬编像素）");
eq(controlsOf("image", null, null).count, 1, "effective 也没有 → count 退到 1");

const vid = controlsOf("video", null, { mp: 1, count: 1, source: "global" });
eq(vid.show, true, "video 有百万像素这一问");
eq(vid.showCount, false, "video 不出重抽控件（服务端 effective.count 恒 1）");
eq(controlsOf("video", { perWorkflow: true, mp: 2, count: 5 }, { mp: 1, count: 1 }).count, 1, "video 的 count 恒 1，就算库里存了 5 也不显示");

/* ---------------- 3) perEntrySettingsIssue：越界当场报错 ---------------- */
eq(issueOf("image", "1", "3").ok, true, "合法 mp/count 通过");
eq(issueOf("image", "0.5", "1").ok, true, "mp 0.5／count 1 边界合法");
eq(issueOf("image", "2.5", "8").ok, true, "mp 2.5／count 8 合法（2.5 只是旧上限，如今是窗口内的普通值）");
eq(issueOf("image", "16", "8").ok, true, "mp 16＝条目尺上界（NODE_MP_MAX）本身合法");
eq(issueOf("image", "0.4", "3").ok, false, "mp 低于 0.5 拒");
ok(/百万像素/.test(issueOf("image", "0.4", "3").errors.mp || ""), "mp 越界的报错点名「百万像素」");
eq(issueOf("image", "2.6", "3").ok, true, "mp 2.6 不再被挡（0.7.1 需求④：上限不再是 2.5）");
eq(issueOf("image", "16.1", "3").ok, false, "mp 高于 16 拒（条目尺上限＝节点硬上限，不静默压）");
ok(/0\.5/.test(issueOf("image", "16.1", "3").errors.mp || "") && /16/.test(issueOf("image", "16.1", "3").errors.mp || ""), "mp 报错里带出条目尺区间 0.5–16");
eq(issueOf("image", "abc", "3").ok, false, "mp 非数值拒");
eq(issueOf("image", "", "3").ok, false, "mp 空拒（清空不写）");
eq(issueOf("image", "2.5", "").ok, false, "count 空拒");
eq(issueOf("image", "1", "2.5").ok, false, "count 非整数拒（服务端 COUNT 只认整数）");
ok(/整数/.test(issueOf("image", "1", "2.5").errors.count || ""), "count 的报错说明要整数");
eq(issueOf("image", "1", "0").ok, false, "count 0 拒");
eq(issueOf("image", "1", "9").ok, false, "count 9 拒");
eq(issueOf("image", "1", "-3").ok, false, "count 负数拒");
eq(issueOf("video", "2", "").ok, true, "video 不校验 count（根本没这格控件）");
eq(issueOf("video", "2", "").errors.count, undefined, "video 不带 count 错误");
eq(Object.keys(issueOf("image", "1", "3").errors).length, 0, "全合法时 errors 为空");

/* ---------------- 4) perEntrySettingsPayload：要发出去那份 ---------------- */
eq(payloadOf("tts", { perWorkflow: true, mp: 1, count: 1 }, null), null, "tts 连键都不带（服务端 tts 一律拒）");
eq(payloadOf("", { perWorkflow: true, mp: 1, count: 1 }, null), null, "未知 kind 不带 settings 键");
eq(payloadOf("image", { perWorkflow: false, mp: null, count: null }, null), null, "从没勾过、现在也没勾 → 不发键（0.5.0 条目 index.json 字节不变）");
eq(payloadOf("image", { perWorkflow: false, mp: null, count: null }, { perWorkflow: false }), null, "库里已是 false、这次还是 false → 不发键");
const uncheck = payloadOf("image", { perWorkflow: false, mp: null, count: null }, { perWorkflow: true, mp: 2, count: 3 });
eq(uncheck, { perWorkflow: false }, "取消勾选＝只写 perWorkflow:false");
eq(Object.keys(uncheck), ["perWorkflow"], "取消勾选时不许带 mp/count（服务端：没勾选带就 400）");
eq(payloadOf("image", { perWorkflow: true, mp: 2, count: 5 }, null), { perWorkflow: true, mp: 2, count: 5 }, "首次勾选带 perWorkflow/mp/count 三份");
const vidPayload = payloadOf("video", { perWorkflow: true, mp: 2, count: 1 }, null);
eq(Object.keys(vidPayload), ["perWorkflow", "mp"], "video 的 payload 不含 count");
eq(payloadOf("image", { perWorkflow: true, mp: 2, count: 3 }, { perWorkflow: true, mp: 2, count: 3 }), null, "跟库里已存的一模一样 → 不发键（省略＝保留原值）");
eq(payloadOf("image", { perWorkflow: true, mp: 2, count: 4 }, { perWorkflow: true, mp: 2, count: 3 }), { perWorkflow: true, mp: 2, count: 4 }, "只改 count 也照样发整份补丁");
eq(payloadOf("image", { perWorkflow: true, mp: 2.1000000003, count: 4 }, null).mp, 2.1, "mp 落库前收成两位小数（浮点毛边不进 store）");
eq(payloadOf("image", null, { perWorkflow: true, mp: 2, count: 3 }), { perWorkflow: false }, "草稿缺失（null）按没勾选处理 → 只写 false");

/* ---------------- 5) perEntryReadoutOf：未勾选时那行人话 ---------------- */
eq(readoutOf(controlsOf("image", null, { mp: 1, count: 3, source: "global" })), "百万像素 1 MP · 重抽 3 次（全局）", "未勾选回显全局值并标明（全局）");
eq(readoutOf(controlsOf("image", { perWorkflow: true, mp: 2.5, count: 7 }, { mp: 1, count: 3 })), "百万像素 2.5 MP · 重抽 7 次（该工作流）", "勾选后回显条目值并标明（该工作流）");
const vidRead = readoutOf(controlsOf("video", null, { mp: 1, count: 1, source: "global" }));
ok(vidRead.includes("视频重抽固定 1 次") && !/重抽 [0-9]+ 次/.test(vidRead), "video 的回显不提可变重抽数，只说固定 1 次");
ok(readoutOf(controlsOf("image", null, null)).includes("未设置"), "取不到数时写「未设置」，不显示假数字");
eq(readoutOf(controlsOf("image", { perWorkflow: true, mp: 1.234, count: 2 }, {})).includes("1.23 MP"), true, "mp 显示收两位小数");

/* ---------------- 6) persistEditor：复用那条 280ms 自动保存通道，且只在有待写补丁时带 settings ---------------- */
const PERSIST = braceBalance("const persistEditor = async (options) => {");
ok(/const settingsPatch = draft\.settingsPending && typeof draft\.settingsPending === "object" \? draft\.settingsPending : null;/.test(PERSIST), "persistEditor 只搬运草稿上算好的 settingsPending，自己不做取值判断");
ok(/const saveBody = \{ name: draft\.name, kind, graph: draft\.graph, bindings, defaults: draft\.defaults \|\| \{\} \};/.test(PERSIST), "saveBody 里那五个旧键一字不改（0.5.0 的 body 形状是基线）");
ok(/if \(settingsPatch\) saveBody\.settings = settingsPatch;/.test(PERSIST), "settings 键只在【这次真有待写补丁】时才加（否则 panel_zh_order 钉的 body 键序不变）");
ok(!/const saveBody = \{[^}]*settings:/.test(PERSIST), "saveBody 字面量里不许无条件写 settings 键");
ok(PERSIST.includes('await jsonPost("/comfyui/workflows/save", saveBody);'), "还是那一次 POST，没有第二条保存通道");
ok(PERSIST.includes("settingsRaw: settingsPatch, settingsPending: null"), "写成功后把补丁挂回草稿当已存那份 → UI 立刻按「该工作流」回显");
ok(PERSIST.indexOf("const settingsPatch") < PERSIST.indexOf('await jsonPost("/comfyui/workflows/save"'), "补丁先算、POST 在后（同一 try 里，失败走原回滚分支）");

/* ---------------- 7) 写失败回滚：type:"settings" 那条记录整份退回 ---------------- */
const ROLLBACK = braceBalance("const rollbackPending = () => {");
ok(ROLLBACK.includes('record.type === "settings"'), "回滚认得 settings 这类改动");
ok(ROLLBACK.indexOf('record.type === "settings"') < ROLLBACK.indexOf("record.value === undefined"), "settings 分支排在 defaults 兜底之前（否则会把设置塞进 defaults）");
// 服务端 400 那一路：既有 catch 会回滚本窗口改动并在保存 chip 里报错，settings 也在回滚范围内。
ok(PERSIST.includes('note({ status: "error", message: failText(error) });'), "服务端 400 走既有 error chip 文案，不会静默失败");
ok(ROLLBACK.includes("settingsRaw: settingsRollback.raw") && ROLLBACK.includes("entrySettings: settingsRollback.draft"), "回滚把已存的 settings 与界面上的勾选态一起退回上次保存值");
ok(ROLLBACK.includes("settingsRaw: settingsRollback.raw, entrySettings: settingsRollback.draft, settingsPending: settingsRollback.pending"), "回滚退回三份：库里那份、控件草稿、待写补丁");
ok(ROLLBACK.includes("let settingsRollback = null;"), "没有 settings 改动时不碰这些字段（旧行为逐字不变）");

/* ---------------- 8) 三个动作：即改即存 ＋ 当场校验挡住非法值 ---------------- */
const PATCH = braceBalance("const patchEntrySettings = (nextDraft) => {");
ok(PATCH.includes('rememberPending({ type: "settings"'), "改设置也记回滚基线（F-02 那张表）");
ok(PATCH.includes("perEntrySettingsPayload(kind, nextDraft, previous.settingsRaw)"), "待写补丁由纯函数现算挂在草稿上");
ok(PATCH.includes("scheduleSave();"), "改设置走的是同一条 debounce 自动保存（没有另开定时器）");
const TOGGLE = braceBalance("const toggleEntrySettings = (checked) => {");
ok(TOGGLE.includes("perEntryControlsOf(kind,"), "勾选时那份初始值取自此刻生效的控件值（＝首次勾选以全局生效值初始化）");
ok(/setEntryMpText\(/.test(TOGGLE) && /setEntryCountText\(/.test(TOGGLE), "勾上的同时把初始值写进两个框");
ok(TOGGLE.includes("{ perWorkflow: false, mp: null, count: null }"), "取消＝草稿退回没勾选（补丁只剩 perWorkflow:false）");
const COMMIT = braceBalance("const commitEntryNumber = (field, rawText) => {");
ok(COMMIT.includes("perEntrySettingsIssue(kind, mpText, countText, controls.showMp)"), "提交前跑同一把尺的即时校验，并把服务端那枚 mp 适用性一起带进去");
ok(COMMIT.indexOf("if (issue.errors[field]) return;") >= 0 && COMMIT.indexOf("if (issue.errors[field]) return;") < COMMIT.indexOf("patchEntrySettings("), "C3-A：只有本栏非法才当场返回（这一栏不写草稿、不排保存，非法 payload 出不了门）");
ok(COMMIT.includes("setEntryMpError(") && COMMIT.includes("setEntryCountError("), "C3-A（t17）：两栏各挂各的内联提示，不再共用一枚会被清空的提示");
ok(COMMIT.includes('issue.errors.mp === undefined ? Number(mpText) : draft.mp') && COMMIT.includes('issue.errors.count === undefined && String(countText).trim() !== "" ? Number(countText) : draft.count'), "C3-A：兄弟栏非法时本栏照常提交，兄弟那份退回上次已提交的合法值（不进草稿）");
ok(!COMMIT.includes("window.setTimeout("), "校验这一路不自己排定时器（debounce 只有 scheduleSave 那一份）");

/* ---------------- 9) 编辑页那一块：控件、禁用、video 隐藏、内联错误、挂载位置 ---------------- */
const BLOCK = sliceToTrim("const entrySettingsBlock = editor.entrySettings", ": null;");
ok(BLOCK.length > 1500, `编辑页那一块切片完整（${BLOCK.length} 字符）`);
ok(BLOCK.includes('"为该工作流单独设置"'), "可见文案就是契约里那句「为该工作流单独设置」");
ok(BLOCK.includes('htmlFor: "per-entry-workflow-switch"') && BLOCK.includes('id: "per-entry-workflow-switch"'), "勾选框有 label 关联（htmlFor ↔ id）");
ok(BLOCK.includes("checked: entryControls.perWorkflow"), "勾选框是受控的，状态来自库里那份 settings");
ok((BLOCK.match(/disabled: !entryControls\.enabled/g) || []).length === 2, "mp 与 count 两个框都带 disabled 属性（不只靠颜色）");
ok(BLOCK.includes("min: String(ENTRY_MP_MIN)") && BLOCK.includes("max: String(ENTRY_MP_MAX)") && BLOCK.includes("step: String(ENTRY_MP_STEP)"), "mp 框带上限／下限／步进（取值域的机器可读副本）");
ok(BLOCK.includes("min: String(ENTRY_COUNT_MIN)") && BLOCK.includes("max: String(ENTRY_COUNT_MAX)") && BLOCK.includes("step: String(ENTRY_COUNT_STEP)"), "count 框带上限／下限／步进");
ok(BLOCK.includes('htmlFor: "per-entry-mp-input"') && BLOCK.includes('id: "per-entry-mp-input"'), "mp 框有 label 关联");
ok(BLOCK.includes('htmlFor: "per-entry-count-input"') && BLOCK.includes('id: "per-entry-count-input"'), "count 框有 label 关联");
ok(BLOCK.includes("entryControls.showCount"), "count 那两枚控件按 kind 条件渲染");
ok(BLOCK.includes("视频重抽固定 1 次"), "video 那一格换成「固定 1 次」的说明");
ok(BLOCK.includes("perEntryReadoutOf(entryControls)"), "未勾选时那行只读说明就是「此刻生效值」（跟框里同源）");
ok(BLOCK.includes('var(--dsw-alias-state-error-primary)') && (BLOCK.match(/var\(--dsw-alias-state-error-primary\)/g) || []).length === 2 && BLOCK.includes("entryMpError") && BLOCK.includes("entryCountError"), "C3-A：两栏各有一枚内联提示（同一 token），不再共用一枚");
ok(!BLOCK.includes("entrySettingsError"), "C3-A：这块里已经没有共用提示的残留");
ok(!/#[0-9a-fA-F]{3,8}/.test(BLOCK), "这一整块没有新增硬编十六进制色（复用既有 CSS 变量）");
ok(BLOCK.includes("type: \"text\"") && BLOCK.includes('inputMode: "decimal"'), "数字框用 type=text（F-17：type=number 的中间态会把正在敲的字吞掉）");
ok(BLOCK.includes("onBlur:") && BLOCK.includes('commitEntryNumber("mp"') && BLOCK.includes('commitEntryNumber("count"'), "失焦才提交（打字途中不写入）");
ok(BLOCK.includes("Escape") && BLOCK.includes('setEntryMpError("");') && BLOCK.includes('setEntryCountError("");'), "Esc＝丢掉正在打的字并只清掉本栏提示（不牵连另一栏）");
ok(BLOCK.includes("style: glassBlock"), "外观复用编辑页既有那块玻璃样式，不新造一套");
const blockDefLine = lineWith("const entrySettingsBlock = editor.entrySettings");
ok(trimmedLine(indexTrimEqual(": null;", blockDefLine)) === ": null;", "整块由 editor.entrySettings 把门：tts／非 store 条目那份是 null ⇒ 整块不出");
const refLine = indexTrimEqual("entrySettingsBlock,");
const candidateLine = indexTrimEqual("candidateCount");
const upsNullLine = (() => {
	for (let index = refLine - 1; index >= 0; index -= 1) if (trimmedLine(index) === ": null,") return index;
	return -1;
})();
ok(refLine >= 0 && upsNullLine >= 0 && upsNullLine < refLine && refLine < candidateLine, "挂载位置＝二采那块之后、「参数绑定」之前（在参数／默认值区域里，不破坏既有顺序）");

/* ---------------- 10) 状态与同步：切条目不串味、非法输入不被受控值吞掉 ---------------- */
ok(lineWith("const [entryMpText, setEntryMpText] = useState(\"\");") >= 0, "mp 框的本地文本 state 在位");
ok(lineWith("const [entryCountText, setEntryCountText] = useState(\"\");") >= 0, "count 框的本地文本 state 在位");
ok(lineWith('const [entryMpError, setEntryMpError] = useState("");') >= 0, "mp 栏自己的内联提示 state 在位");
ok(lineWith('const [entryCountError, setEntryCountError] = useState("");') >= 0, "count 栏自己的内联提示 state 在位");
ok(!CLIENT_SRC.includes("entrySettingsError"), "C3-A：共用那枚提示的 state 已撤走（全文件不再出现 entrySettingsError）");
ok(lineWith("const entryMpStored = editor && editor.entrySettings ? editor.entrySettings.mp : null;") >= 0, "同步 effect 的依赖取原始数值而不是 editor 对象（F-17 教训）");
ok(lineWith("}, [entryMpStored]);") >= 0 && lineWith("}, [entryCountStored]);") >= 0, "两个同步 effect 的依赖数组是那两个原始值");
const OPEN = braceBalance("const openEditor = async ({ name,");
ok(OPEN.includes("settingsRaw") && OPEN.includes("settingsEffective"), "打开编辑态时把服务端给的两份答案一次带进来（面板不自己推）");
ok(OPEN.includes('(source || "") === "store"'), "配置文件类条目（source 不是 store）不給条目级设置：canEntrySettings 判据");
ok(OPEN.includes("settingsPending: null"), "每次进编辑都从「无待写补丁」开始 → 切换条目不串味");
ok(OPEN.includes("const entrySettingsBlock") === false, "openEditor 里不重复定义那一块（只有一份 UI）");
ok(lineWith("source: entry.source,") >= 0, "editEntry 把条目的 source 透给 openEditor（非 store 条目据此不出这一整块）");
ok(lineWith("settingsRaw: result.settingsRaw ?? entry.settingsRaw ?? null,") >= 0, "editEntry 优先用 /workflows/graph 回的那份，退回列表行那份");

/* ---------------- 11) 防回退：既有的自动保存与全局设置那几条不能被我改坏 ---------------- */
ok(lineWith("const AUTOSAVE_DEBOUNCE_MS = 280;") >= 0, "自动保存仍是 280ms 防抖（契约要求复用这条通道）");
ok(lineWith("const scheduleSave = () => {") >= 0, "scheduleSave 只有一份");
ok(!CLIENT_SRC.includes('jsonPost("/comfyui/workflows/save", { name: draft.name'), "编辑区保存只有 saveBody 那一次 POST（旧的内联 body 已被取代，settings 才有地方挂）");
ok(lineWith("const patchDefault = (key, value, options) => {") >= 0, "defaults 的即改即存入口未被动过（二采那块的基线）");
ok(lineWith("const rollbackPending = () => {") >= 0, "回滚入口未改名（panel_zh_order 的锚点）");
ok(lineWith("const persistEditor = async (options) => {") >= 0, "persistEditor 签名未变（panel_zh_order 用 new Function 求值它）");
const panelTimers = (CLIENT_SRC.match(/window\.setTimeout\(/g) || []).length;
ok(panelTimers >= 3, "面板里 window.setTimeout 的既有用法仍在（saved chip 自退那两三条）");

/* ---------------- 12) C3-B（t17）：mp 这一档适不适用，只认服务端的 settingsEffective.mp ---------------- */
const noMp = controlsOf("outpaint", { perWorkflow: true, mp: 1.2, count: 3 }, { mp: null, count: 3, source: "global" });
eq(noMp.show, true, "outpaint 仍有条目级设置这一块（只是少一档），不是整块关掉");
eq(noMp.showMp, false, "settingsEffective.mp ＝ null ⇒ showMp=false（这一档不适用百万像素）");
eq(noMp.mp, null, "不适用时没有 mp 值可显示：库里存过的历史 mp 也不算现役值，不回流到界面/payload");
eq(noMp.showCount, true, "outpaint 的 count 照常存在");
eq(noMp.count, 3, "outpaint 的 count 生效值照常读出");
eq(controlsOf("image", null, { mp: null, count: 2, source: "global" }).showMp, false, "判据只有服务端那个字段：kind 是 image 但 mp 为 null 也按不适用（不按 kind 字符串硬编码）");
eq(controlsOf("edit", null, { count: 2, source: "global" }).showMp, true, "老服务端没有 mp 这个键（undefined）⇒ 按适用处理，不吞掉数字");
eq(controlsOf("image", null, { mp: 1, count: 2, source: "global" }).showMp, true, "mp 是数字 ⇒ showMp=true，行为与 t8 一致");
eq(issueOf("outpaint", "", "3", false).ok, true, "不适用那一栏压根不校验：空文本不算错（否则那次改动根本出不了门）");
ok(issueOf("outpaint", "", "0", false).errors.count !== undefined, "count 照旧校验（showMp=false 不影响它）");
ok(issueOf("image", "0.4", "3").errors.mp !== undefined, "第四枚参数缺省（老调用方／老服务端）⇒ mp 照旧校验");
const noMpRead = readoutOf(noMp);
ok(noMpRead.includes("该类型不适用百万像素"), `不适用时那行说明换成「该类型不适用百万像素」（读到：${noMpRead}）`);
ok(!noMpRead.includes(" MP"), "不适用时那行不含百万像素那一段（更不许写 0 MP 这种假数）");
ok(noMpRead.includes("重抽 3 次"), "不适用时重抽那一段仍在");
const vidNoMpRead = readoutOf(controlsOf("video", null, { mp: null, count: 1, source: "global" }));
ok(vidNoMpRead.includes("该类型不适用百万像素") && vidNoMpRead.includes("视频重抽固定 1 次"), "video：mp 不适用与「重抽固定 1 次」两种说法同时成立");
ok(BLOCK.includes("entryControls.showMp"), "UI：mp 那一栏按 showMp 条件渲染（showMp 来自服务端字段）");
ok(BLOCK.includes("该类型不适用这一档"), "UI：不适用时 mp 的位置换成一句短说明，不留空荡的标签");
ok((BLOCK.match(/entryControls\.showMp/g) || []).length >= 3, "UI：标签/输入框/提示三处都受 showMp 管辖");
const legacyPayload = payloadOf("outpaint", { perWorkflow: true, mp: null, count: 4 }, null);
eq(Object.keys(legacyPayload).join(","), "perWorkflow,count", "payload 不带 mp：草稿里 mp 是 null 时不能 Number(null)=0 塞个 0 给服务端");
eq(legacyPayload.count, 4, "count 照常带上");
eq(Object.keys(payloadOf("video", { perWorkflow: true, mp: null, count: null }, null)).join(","), "perWorkflow", "null 的 mp/count 都不会被 Number(null)=0 变成 0（video 连 count 都不带）");

/* ---------------- 13) C3-A（t17）真行为：跨栏序列——本栏合法必须真的保存 ---------------- */
const PATCH_SRC = braceBalance("const patchEntrySettings = (nextDraft) => {");
const COMMIT_SRC = braceBalance("const commitEntryNumber = (field, rawText) => {");
ok(PATCH_SRC.length > 200 && COMMIT_SRC.length > 400, `两个 handler 切片完整（${PATCH_SRC.length}/${COMMIT_SRC.length} 字符）`);
const runCommit = ({ entryKind, editorState, mpText, countText, field, rawText }) => {
	const box = { editorSource: editorState, remember: [], saved: null, schedule: 0, mpError: null, countError: null, mpText, countText };
	const commit = new Function(
		"editor", "kind", "entryMpText", "entryCountText", "setEntryMpText", "setEntryCountText", "setEntryMpError", "setEntryCountError",
		"rememberPending", "setEditor", "scheduleSave", "perEntryControlsOf", "perEntrySettingsIssue", "perEntrySettingsPayload",
		`${PATCH_SRC}\n${COMMIT_SRC}\nreturn commitEntryNumber;`,
	)(
		editorState, entryKind, mpText, countText,
		(value) => { box.mpText = value; },
		(value) => { box.countText = value; },
		(value) => { box.mpError = value; },
		(value) => { box.countError = value; },
		(record) => { box.remember.push(record); },
		(update) => { box.saved = typeof update === "function" ? update(box.editorSource) : update; },
		() => { box.schedule += 1; },
		controlsOf, issueOf, payloadOf,
	);
	commit(field, rawText);
	return box;
};
const storeOn = { perWorkflow: true, mp: 1, count: 3 };
const editorOn = { name: "X", kind: "image", settingsRaw: storeOn, settingsEffective: { mp: 1, count: 3, source: "entry" }, entrySettings: { perWorkflow: true, mp: 1, count: 3 }, settingsPending: null, graph: [], bindings: {}, defaults: {} };
const step1 = runCommit({ entryKind: "image", editorState: editorOn, mpText: "1", countText: "3", field: "count", rawText: "0" });
ok(step1.countError !== "" && /重抽/.test(step1.countError), "count=0 失焦：count 那一行挂上越界提示");
eq(step1.mpError, "", "同一次校验里 mp 栏不背锅（它的值合法）");
eq(step1.schedule, 0, "count=0 非法 ⇒ 不排保存");
eq(step1.remember.length, 0, "非法那一栏不写草稿、也不登记回滚记录");
eq(step1.saved, null, "非法那一栏没有任何草稿写入");
const step2 = runCommit({ entryKind: "image", editorState: editorOn, mpText: "1", countText: "0", field: "mp", rawText: "2" });
eq(step2.mpError, "", "mp=2 合法 ⇒ mp 行没有提示");
ok(step2.countError !== "" && /重抽/.test(step2.countError), "R2 死点：兄弟栏的非法提示没被这次失焦抹掉，仍挂在 count 那一行");
eq(step2.schedule, 1, "R2 死点：本栏合法 ⇒ 照常排上 280ms 防抖（旧行为是静默不保存，这条断言就是防回归的钉子）");
eq(step2.remember.length, 1, "登记了一条回滚记录（服务端 400 时 rollbackPending 有东西可退）");
eq(step2.remember[0].type, "settings", "回滚记录类型仍是 settings ⇒ rollbackPending 那条分支照旧生效");
eq(step2.saved.entrySettings, { perWorkflow: true, mp: 2, count: 3 }, "草稿：mp 写成本次的 2，count 退回上次已提交的 3（兄弟栏的非法文本不进草稿）");
eq(Object.keys(step2.saved.settingsPending).join(","), "perWorkflow,mp,count", "settings 补丁成形：三键齐全");
eq(step2.saved.settingsPending.mp, 2, "补丁里的 mp＝本次的合法值");
eq(step2.saved.settingsPending.count, 3, "补丁里的 count＝上次已提交的合法值（不是 0）");
const step3 = runCommit({ entryKind: "image", editorState: editorOn, mpText: "0.4", countText: "0", field: "count", rawText: "0" });
ok(step3.countError !== "" && step3.mpError !== "", "两栏都非法 ⇒ 两条提示同时可见（不再只剩被编辑那一栏）");
eq(step3.schedule, 0, "本栏非法 ⇒ 这次不保存（非法 payload 出不了门）");
const editorOut = { name: "O", kind: "outpaint", settingsRaw: { perWorkflow: true, count: 4 }, settingsEffective: { mp: null, count: 4, source: "entry" }, entrySettings: { perWorkflow: true, mp: null, count: 4 }, settingsPending: null, graph: [], bindings: {}, defaults: {} };
const step4 = runCommit({ entryKind: "outpaint", editorState: editorOut, mpText: "", countText: "4", field: "count", rawText: "6" });
eq(step4.countError, "", "outpaint：count 合法时不报错");
eq(step4.mpError, "", "outpaint：mp 那一栏不适用 ⇒ 空文本不该报「百万像素必须是…」这种假错");
eq(step4.schedule, 1, "outpaint：count 改动照常保存");
eq(Object.keys(step4.saved.settingsPending).join(","), "perWorkflow,count", "outpaint：发出去的补丁不带 mp");
eq(step4.saved.entrySettings.mp, null, "outpaint：草稿里 mp 保持 null（不是 Number(\"\")=0）");

/* ---------------- 14) 0.9.8 需求①：卡片上那枚「主图定尺寸」chip 随识别一起撤掉 ----------------
   0.8.6 这一节钉的是 chip 的文案 / title 优先级 / 脏输入容错——判据是服务端列表行的 mainImageSized。
   0.9.8 把识别整条撤销了（edit 条目改成 analyze/save 时强行注入 width/height 绑定，尺寸由注入的字面量
   决定），服务端不再给 mainImageSized / mainImageSizeNote，客户端也就没有任何可判的依据。这里钉的是
   「那段判定与 chip 在客户端源码里彻底不在」，而技能 chip 与标签仍在原位——撤的是中间那一枚，不是整排。 */
ok(!CLIENT_SRC.includes("mainImageSizeChipOf("), "client/index.js 里不再调用 mainImageSizeChipOf（判定入口随识别删除）");
ok(!/const\s+mainImageSizeChipOf\s*=/.test(CLIENT_SRC), "mainImageSizeChipOf 的定义也一并删除（不留一份没人调用的判定）");
ok(!/entry\.mainImageSized/.test(CLIENT_SRC), "客户端不再消费 entry.mainImageSized（服务端也不再给，见 lib/inspect.js）");
ok(!CLIENT_SRC.includes('key: "main-size"'), '卡片上不再有 key: "main-size" 那枚 chip');
ok(!CLIENT_SRC.includes("基于主图尺寸"), "客户端文案里也不留「基于主图尺寸」四个字（不留半个解释性残留）");
const chipsSrc = blockFrom("const chips = [];", "0.6.1 C4");
ok(!/mainImageSizeOf|mainImageSized|graph|\.width|\.height/.test(chipsSrc), "chips 这一段既不重算宽高、也不读 graph，更没有尺寸识别的残留");
const skillIdx = chipsSrc.indexOf('key: "skill"');
const tagIdx = chipsSrc.indexOf("for (const tag of tags.slice(0, 3))");
ok(skillIdx >= 0 && tagIdx > skillIdx, "撤掉那枚 chip 之后技能 chip 仍紧邻标签（chip 顺序没有被顺手重排）");
ok(lines.some((line) => line.trim() === 'const CARD_INK_SOFT = "rgba(34,38,46,0.7)";'), "CARD_INK_SOFT 仍是原来那一枚色（没有为新 chip 改卡面配色常量）");
ok(lines.some((line) => line.trim() === 'const CARD_INK = "#22262e";') && lines.some((line) => line.trim() === 'const CARD_HALO = "0 1px 0 rgba(255,255,255,0.6)";'), "CARD_INK / CARD_HALO 也一字未动");

/* ---------------- 15) 0.8.6 t17（需求① R6 配套）：面板词表补 image_name5..8 ---------------- */
const PH_VOCAB_CLIENT = new Function(`return ${CLIENT_SRC.slice(CLIENT_SRC.indexOf("const PH_VOCAB = [") + "const PH_VOCAB = ".length, CLIENT_SRC.indexOf("];", CLIENT_SRC.indexOf("const PH_VOCAB = [")) + 1)};`)();
const PH_VOCAB_TTS_CLIENT = new Function(`return ${CLIENT_SRC.slice(CLIENT_SRC.indexOf("const PH_VOCAB_TTS = [") + "const PH_VOCAB_TTS = ".length, CLIENT_SRC.indexOf("];", CLIENT_SRC.indexOf("const PH_VOCAB_TTS = [")) + 1)};`)();
const IMAGE_SLOTS_1_4 = ["image_name", "image_name2", "image_name3", "image_name4"];
const IMAGE_SLOTS_5_8 = ["image_name5", "image_name6", "image_name7", "image_name8"];
for (const ph of IMAGE_SLOTS_5_8) ok(PH_VOCAB_CLIENT.includes(ph), `客户端 PH_VOCAB 含 ${ph}`);
eq(PH_VOCAB_CLIENT.slice(PH_VOCAB_CLIENT.indexOf("image_name"), PH_VOCAB_CLIENT.indexOf("image_name4") + 1), IMAGE_SLOTS_1_4, "1..4 的名字与顺序一字不动");
eq(PH_VOCAB_CLIENT.slice(PH_VOCAB_CLIENT.indexOf("image_name4") + 1, PH_VOCAB_CLIENT.indexOf("image_name4") + 5), IMAGE_SLOTS_5_8, "5..8 紧接 image_name4，按 5→8 顺序（与服务端 IMAGE_SLOT_PH 同源）");
/* 0.9.6 需求②（T7/C2）：词表末尾再加 mask_name ⇒ 34 项（29 + image_name5..8 四枚 + mask_name）。
   image_name5..8 的位置与顺序仍按上一条逐字钉，mask_name 只追加在末尾，不挪任何旧项。
   0.9.10 需求①（R1，T17）：末尾再接七枚 resize_* ⇒ 41 项（34 + 7），mask_name 的位次一位没挪。
   1.0.1 需求②（R2）：末尾再接一枚 mask_color ⇒ 42 项（41 + 1）；mask_name 与那七枚的相对位次一位没挪，
   mask_color 排在最末。位次一律按「倒数第几枚」写，下次再加名字不用再改这几枚钉的下标算法。 */
eq(PH_VOCAB_CLIENT.length, 42, "词表从 29 项长到 42 项（image_name5..8 四枚 + 0.9.6 的 mask_name + 0.9.10 的七枚 resize_* + 1.0.1 的 mask_color）");
eq(PH_VOCAB_CLIENT[PH_VOCAB_CLIENT.length - 9], "mask_name", "mask_name 仍排在倒数第九位（后来追加的八枚都排在它后面，旧项一位没挪）");
eq(PH_VOCAB_CLIENT.slice(PH_VOCAB_CLIENT.length - 8, PH_VOCAB_CLIENT.length - 1), ["resize_algorithm", "resize_mode", "resize_width", "resize_height", "resize_scale_value", "resize_scale_side", "resize_multiple_of"], "七枚 resize_* 按服务端 RESIZE_PH 的顺序排在倒数第二组，逐字与顺序都不变");
eq(PH_VOCAB_CLIENT.at(-1), "mask_color", "1.0.1 的 mask_color 追加在最末位（DrawMaskOnImage 的 color 输入要有名可绑）");
ok(IMAGE_SLOTS_5_8.every((ph) => !PH_VOCAB_TTS_CLIENT.includes(ph)), "tts 那份表不含 image_name5..8（一个字符都没动）");

/* 0.9.9 需求② 顺手修的一处分报：这一行以前无论成败都打「全绿」，只有 exit code 是对的 ⇒
   批量跑回归时红套会被这行谎报掩盖。断言一条没松，只是把结论说真。 */
console.log(failed === 0 ? `OK: verify-per-entry-ui.mjs 全绿（${assertions} 条断言）` : `FAIL: verify-per-entry-ui.mjs —— ${failed}/${assertions} 条断言失败`);
process.exit(failed === 0 ? 0 : 1);
