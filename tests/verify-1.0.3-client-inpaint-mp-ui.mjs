#!/usr/bin/env node
/* tests/verify-1.0.3-client-inpaint-mp-ui.mjs — 1.0.3 需求② 客户端：局部重绘分类设置页的百万像素（全局 inpaintMp + 分工作流 mp）。
 *
 * 契约（docs/1.0.3-recon.md §2；服务端 T2 已落地 lib/settings.js INPAINT_KEYS）：
 *   • 全局：新键 inpaintMp，窗口 0.5–4、步进 0.1、缺省 1，走 POST /comfyui/settings（与 saveCopies / upscaleMp 同一条补丁通道），
 *     只对带插件蒙版处理链标签的条目生效；局部重绘分类页给一枚独立的滑杆行 InpaintPixelDefaults（不复用 PixelDefaults：它的 mpKey 三选一会误落到 videoMp）。
 *   • 分工作流：inpaint 进 ENTRY_SETTINGS_KINDS（条目级 mp 开关 + 数值），不设抽数（进 ENTRY_NO_COUNT_KINDS，count 不发给服务端），
 *     条目尺仍是 0.5–16（节点硬上限那一把尺，与全局 0.5–4 是两把尺）。
 * 手法：客户端纯函数按源码切片 + new Function 真求值（本仓既有手法，不装 jsdom）；组件用最小 hook 桩渲染。
 * 运行: node tests/verify-1.0.3-client-inpaint-mp-ui.mjs → 末行 ALL PASS
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const CLIENT = readFileSync(join(REPO, "client", "index.js"), "utf8");

let assertions = 0;
const failures = [];
const callerLine = () => [...String(new Error().stack || "").matchAll(/verify-1\.0\.3-client-inpaint-mp-ui\.mjs:(\d+)/g)][1]?.[1] ?? "?";
const ok = (what, cond, extra = "") => {
	assertions += 1;
	if (cond !== true) {
		failures.push(`FAIL(L${callerLine()}): ${what}${extra === "" ? "" : ` —— ${extra}`}`);
		console.error(failures[failures.length - 1]);
	}
};
const eq = (what, actual, expected) => ok(what, Object.is(actual, expected), `期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const eqJson = (what, actual, expected) => ok(what, JSON.stringify(actual) === JSON.stringify(expected), `期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const has = (what, haystack, needle) => ok(what, typeof haystack === "string" && haystack.includes(needle), `文案缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(haystack)).slice(0, 300)}`);
const hasNot = (what, haystack, needle) => ok(what, typeof haystack === "string" && !haystack.includes(needle), `不该出现 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(haystack)).slice(0, 300)}`);
const section = (title) => console.log(`\n== ${title}`);

/* 源码里“真代码”那段（剥掉块注释与行注释）：计数钉 / 不许出现钉都只看它，注释里提到标识符不算。 */
const codeOnly = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\n)\s*\/\/[^\n]*/g, "$1");
const slice = (startAnchor, endAnchor, what) => {
	const a = CLIENT.indexOf(startAnchor);
	const b = CLIENT.indexOf(endAnchor, a + 1);
	ok(`夹到 ${what}`, a > 0 && b > a, `start=${a} end=${b}`);
	return CLIENT.slice(a, b);
};

/* ---------------- 服务端契约（漂移钉：客户端滑杆的窗口必须与服务端表同源，越窗服务端就 400） ---------------- */
section("§0 服务端窗口（lib/settings.js INPAINT_KEYS / lib/pixels.js）");
const settingsMod = await import("../lib/settings.js");
const pixelsMod = await import("../lib/pixels.js");
const INPAINT_KEYS = settingsMod.INPAINT_KEYS;
eq("服务端 INPAINT_KEYS 只有一枚键", Array.isArray(INPAINT_KEYS) ? INPAINT_KEYS.length : -1, 1);
eq("…键名 inpaintMp", INPAINT_KEYS[0].key, "inpaintMp");
eq("…下限 = MP_MIN", INPAINT_KEYS[0].min, pixelsMod.MP_MIN);
eq("…上限 = MP_MAX", INPAINT_KEYS[0].max, pixelsMod.MP_MAX);
eq("…缺省 1", INPAINT_KEYS[0].fallback, 1);
eq("MP_MIN = 0.5", pixelsMod.MP_MIN, 0.5);
eq("MP_MAX = 4", pixelsMod.MP_MAX, 4);
eq("kindTakesEntryMp(inpaint) = true（1.0.3 反转：inpaint 的 mp 有真实落点）", settingsMod.kindTakesEntryMp("inpaint"), true);
eq("kindTakesEntryMp(tts) = false（对照：没有 mp 的类型不进去）", settingsMod.kindTakesEntryMp("tts"), false);

/* ---------------- §1 全局滑杆行 InpaintPixelDefaults（纯函数 + 组件） ---------------- */
section("§1 全局 inpaintMp 滑杆行（InpaintPixelDefaults）");
const globalSrc = slice("const INPAINT_GLOBAL_MP_MIN = ", "/* Megapixel-default controls for the image/edit tabs", "全局 mp 行区域");
{
	const hooks = { states: [], index: 0 };
	const React = { useState: (init) => { const i = hooks.index++; if (!(i in hooks.states)) hooks.states[i] = typeof init === "function" ? init() : init; return [hooks.states[i], (v) => { hooks.states[i] = typeof v === "function" ? v(hooks.states[i]) : v; }]; } };
	const h = (tag, props, ...children) => ({ tag, props: props || {}, children });
	const labelStyle = { color: "x" };
	const M = new Function("React", "h", "labelStyle", `${globalSrc}\nreturn { INPAINT_GLOBAL_MP_MIN, INPAINT_GLOBAL_MP_MAX, INPAINT_GLOBAL_MP_STEP, INPAINT_GLOBAL_MP_FALLBACK, inpaintGlobalMpOf, InpaintPixelDefaults };`)(React, h, labelStyle);
	eq("客户端下限 == 服务端 MP_MIN", M.INPAINT_GLOBAL_MP_MIN, pixelsMod.MP_MIN);
	eq("客户端上限 == 服务端 MP_MAX", M.INPAINT_GLOBAL_MP_MAX, pixelsMod.MP_MAX);
	eq("步进 0.1", M.INPAINT_GLOBAL_MP_STEP, 0.1);
	eq("缺省 1 == 服务端 fallback", M.INPAINT_GLOBAL_MP_FALLBACK, INPAINT_KEYS[0].fallback);
	const f = M.inpaintGlobalMpOf;
	eq("越窗下限：0.3 ⇒ 0.5（不是缺省 1，是夹回窗口）", f(0.3), 0.5);
	eq("越窗上限：9 ⇒ 4", f(9), 4);
	eq("步进吸附：1.26 ⇒ 1.3", f(1.26), 1.3);
	eq("非法值 ⇒ 缺省 1", f("abc"), 1);
	eq("null ⇒ 缺省 1", f(null), 1);
	eq("负数 ⇒ 缺省 1（不是夹成 0.5：没有正数就没有意思）", f(-2), 1);

	/* 组件：渲染形状 + 提交只带 inpaintMp 一键；同值不重复 POST。
	   hook 桩只按调用序号存状态：onChange 之后要【重渲染一次】再拿新的 onPointerUp（真 React 也是新一轮闭包才看到新值）。 */
	const saves = [];
	let propMp = 1; // 父组件（ComfySettings）手里的 inpaintMp：POST 成功后它会按回执重设 —— 桩里手动跟上
	const rerender = () => {
		hooks.index = 0;
		return M.InpaintPixelDefaults({ mp: propMp, save: (patch) => saves.push(patch), status: "saved" });
	};
	const tree0 = rerender();
	const rangeOf = (tree) => tree.children[1].children[0];
	const readoutOf = (tree) => tree.children[1].children[1];
	eq("根是 fieldset 且带 data-inpaint-mp-row", tree0.tag, "fieldset");
	eq("…data-inpaint-mp-row", tree0.props["data-inpaint-mp-row"], "1");
	has("图例说明它只对带链标签的条目生效", tree0.children[0].children[0], "局部重绘采样尺寸（百万像素，仅带链标签条目生效）");
	eq("range min 属性 == 服务端下限", rangeOf(tree0).props.min, String(pixelsMod.MP_MIN));
	eq("range max 属性 == 服务端上限", rangeOf(tree0).props.max, String(pixelsMod.MP_MAX));
	eq("range step 属性 0.1", rangeOf(tree0).props.step, "0.1");
	eq("range type range", rangeOf(tree0).props.type, "range");
	eq("range 的 data 标记", rangeOf(tree0).props["data-inpaint-mp-range"], "1");
	has("读数带 1.0 MP", readoutOf(tree0).children[0], "1.0 MP");
	eq("首次渲染不 POST（用户还没动）", saves.length, 0);
	rangeOf(tree0).props.onChange({ target: { value: "2.4" } });
	const tree1 = rerender();
	has("拖动中读数跟着变", readoutOf(tree1).children[0], "2.4 MP");
	rangeOf(tree1).props.onPointerUp();
	eq("拖完提交一次", saves.length, 1);
	eqJson("…只带 inpaintMp 一键", saves[0], { inpaintMp: 2.4 });
	propMp = 2.4; // 父组件按回执重设之后
	const tree1b = rerender();
	rangeOf(tree1b).props.onKeyUp();
	eq("同值再触发不重复 POST", saves.length, 1);
	rangeOf(tree1b).props.onChange({ target: { value: "9" } });
	const tree2 = rerender();
	rangeOf(tree2).props.onPointerUp();
	eqJson("…越窗的值夹回上限再提交", saves[1], { inpaintMp: 4 });
	propMp = 4;
	const tree2b = rerender();
	rangeOf(tree2b).props.onChange({ target: { value: "0.2" } });
	const tree3 = rerender();
	rangeOf(tree3).props.onKeyUp();
	eqJson("…越窗的值夹回下限再提交", saves[2], { inpaintMp: 0.5 });
	propMp = 0.5;
	const tree3b = rerender();
	rangeOf(tree3b).props.onChange({ target: { value: "" } });
	const tree4 = rerender();
	rangeOf(tree4).props.onKeyUp();
	eq("…空值 / 0 不是正数 ⇒ 回缺省 1，与当前值不同 ⇒ 按缺省提交（滑杆不能停在空值上）", saves.length, 4);
	eqJson("…提交的是缺省 1，不是 0 / NaN", saves[3], { inpaintMp: 1 });
	eq("已保存态有回显文案", tree0.children[3].children[0], "已保存 ✓");
}

/* ---------------- §2 分工作流：inpaint 进条目设置（mp 可覆盖、不设抽数） ---------------- */
section("§2 分工作流 mp（ENTRY_SETTINGS_KINDS / 抽数 / 校验 / 载荷 / 回显）");
const perEntrySrc = slice("const ENTRY_MP_MIN = ", "const AUTOSAVE_DEBOUNCE_MS = ", "条目设置纯函数段");
{
	const P = new Function(`${perEntrySrc}\nreturn { ENTRY_SETTINGS_KINDS, ENTRY_NO_COUNT_KINDS, perEntryControlsOf, perEntrySettingsIssue, perEntrySettingsPayload, perEntryReadoutOf };`)();
	ok("ENTRY_SETTINGS_KINDS 含 inpaint（条目级 mp 开关可见）", P.ENTRY_SETTINGS_KINDS.includes("inpaint"), JSON.stringify(P.ENTRY_SETTINGS_KINDS));
	for (const k of ["image", "edit", "outpaint", "video", "upscale"]) ok(`…原有 ${k} 不丢`, P.ENTRY_SETTINGS_KINDS.includes(k));
	ok("ENTRY_NO_COUNT_KINDS 含 inpaint（不设抽数）", P.ENTRY_NO_COUNT_KINDS.includes("inpaint"), JSON.stringify(P.ENTRY_NO_COUNT_KINDS));
	ok("…原有 video 不丢", P.ENTRY_NO_COUNT_KINDS.includes("video"));
	ok("…原有 upscale 不丢", P.ENTRY_NO_COUNT_KINDS.includes("upscale"));
	eq("image 仍设抽数（对照）", P.ENTRY_NO_COUNT_KINDS.includes("image"), false);

	const eff = { mp: 1, count: 1, source: "global" };
	const c = P.perEntryControlsOf("inpaint", { perWorkflow: true, mp: 2.2 }, eff);
	eq("条目行可见", c.show, true);
	eq("勾选了按工作流 ⇒ 控件可编辑", c.enabled, true);
	eq("mp 栏可见", c.showMp, true);
	eq("mp 取条目值 2.2", c.mp, 2.2);
	eq("抽数栏不显示", c.showCount, false);
	eq("抽数固定文案（不借视频那句）", c.countFixedText, "该类型不设抽数（恒出 1 张）");
	const cOff = P.perEntryControlsOf("inpaint", { perWorkflow: false }, eff);
	eq("没勾选 ⇒ 读全局 mp", cOff.mp, 1);
	eq("…控件禁用", cOff.enabled, false);
	eq("upscale 的固定文案与 inpaint 同一句", P.perEntryControlsOf("upscale", { perWorkflow: true }, { mp: 8.2944, count: 1 }).countFixedText, "该类型不设抽数（恒出 1 张）");
	eq("video 的固定文案不变", P.perEntryControlsOf("video", { perWorkflow: true }, eff).countFixedText, "视频重抽固定 1 次");

	const bad = P.perEntrySettingsIssue("inpaint", "0.3", "");
	ok("条目尺 0.5–16：0.3 被挡", bad.ok === false && typeof bad.errors.mp === "string", JSON.stringify(bad));
	has("…错误说明写的是条目尺 0.5–16（不是全局的 4）", bad.errors.mp, "0.5–16");
	eq("不设抽数 ⇒ 不校验 count（空串也不报）", bad.errors.count, undefined);
	eq("条目尺上限 16 放行", P.perEntrySettingsIssue("inpaint", "16", "").ok, true);
	eq("超过 16 被挡", P.perEntrySettingsIssue("inpaint", "16.5", "").ok, false);

	eqJson("载荷带 mp、不带 count（服务端对 inpaint 条目带 count 会拒）", P.perEntrySettingsPayload("inpaint", { perWorkflow: true, mp: 2.2, count: 3 }, null), { perWorkflow: true, mp: 2.2 });
	eqJson("取消勾选 ⇒ 只发 perWorkflow:false", P.perEntrySettingsPayload("inpaint", { perWorkflow: false, mp: null, count: null }, { perWorkflow: true, mp: 2.2 }), { perWorkflow: false });
	eq("没勾过、现在也没勾 ⇒ null（不发键）", P.perEntrySettingsPayload("inpaint", { perWorkflow: false }, null), null);
	eqJson("mp 吸到 2 位小数（0.5–4 那把尺 0.1 步进够用）", P.perEntrySettingsPayload("inpaint", { perWorkflow: true, mp: 1.23456 }, null), { perWorkflow: true, mp: 1.23 });

	eq("回显：mp + 不设抽数那句", P.perEntryReadoutOf(c), "百万像素 2.2 MP · 该类型不设抽数（恒出 1 张）（该工作流）");
	eq("回显：没勾选 ⇒ 全局", P.perEntryReadoutOf(cOff), "百万像素 1 MP · 该类型不设抽数（恒出 1 张）（全局）");
	eq("回显：老调用方没给 countFixedText ⇒ 退回视频那句", P.perEntryReadoutOf({ showMp: true, showCount: false, mp: 1, perWorkflow: false }), "百万像素 1 MP · 视频重抽固定 1 次（全局）");
}

/* ---------------- §3 设置页接线（ComfySettings 状态 / 读回 / 保存 / 导入回填 / 分类页挂载） ---------------- */
section("§3 设置页接线（源码钉）");
const settingsStart = CLIENT.indexOf("function ComfySettings() {");
const settingsEnd = CLIENT.indexOf("\n\t\treturn {", settingsStart);
ok("夹到 ComfySettings", settingsStart > 0 && settingsEnd > settingsStart);
const SETTINGS = settingsStart > 0 ? CLIENT.slice(settingsStart, settingsEnd) : "";
const SETTINGS_CODE = codeOnly(SETTINGS);
has("状态：inpaintMp 缺省 1", SETTINGS_CODE, 'const [inpaintMp, setInpaintMp] = useState(1);');
const inpaintHydrate = SETTINGS.match(/if \(payload\.effective\.inpaintMp !== undefined\) setInpaintMp\(payload\.effective\.inpaintMp\);/g) || [];
const upscaleHydrate = SETTINGS.match(/if \(payload\.effective\.upscaleMp !== undefined\) setUpscaleMp\(payload\.effective\.upscaleMp\);/g) || [];
eq("…GET 读回与 save 之后重读两处都带 effective.inpaintMp（与 upscaleMp 先例同数）", inpaintHydrate.length, upscaleHydrate.length);
eq("…且恰好两处（GET + POST）", inpaintHydrate.length, 2);
has("…导入回填 fields.inpaintMp", SETTINGS_CODE, "if (fields.inpaintMp !== undefined) setInpaintMp(fields.inpaintMp);");
has("…状态声明紧挨 upscaleMp（同一组尺寸档）", SETTINGS_CODE, 'const [upscaleMp, setUpscaleMp] = useState(8.2944);');
has("…局部重绘分类页挂 InpaintPixelDefaults", SETTINGS_CODE, '? h(InpaintPixelDefaults, { key: "inpaint-mp", mp: inpaintMp, save, status })');
has("…挂载点在 tab === \"inpaint\" 分支", SETTINGS_CODE, 'tab === "inpaint"');
{
	const idx = SETTINGS_CODE.indexOf("? h(InpaintPixelDefaults");
	const branchStart = SETTINGS_CODE.lastIndexOf("tab === \"inpaint\"", idx);
	ok("…它所在的分支就是 inpaint（不是别的 tab）", idx > 0 && branchStart > 0 && idx - branchStart < 200, `idx=${idx} branchStart=${branchStart}`);
	const pixelIdx = SETTINGS_CODE.indexOf("? h(PixelDefaults, {");
	ok("…既有 PixelDefaults（image/edit/video）仍在", pixelIdx > 0);
	ok("…InpaintPixelDefaults 不抢 PixelDefaults 分支（排在它之后）", pixelIdx < idx);
	has("…既有「inpaint / upscale 不设抽数行」仍在", SETTINGS_CODE, 'tab === "inpaint" || tab === "upscale"');
	has("…既有 UpscaleTargetDefaults 仍在", SETTINGS_CODE, 'h(UpscaleTargetDefaults, { key: "upscale-target", mp: upscaleMp, save, status })');
	ok("…GeneralPanel（通用页）接线不变", SETTINGS_CODE.includes("h(GeneralPanel,"));
	ok("…WorkflowPanel（分类页工作流表）接线不变", SETTINGS_CODE.includes("h(WorkflowPanel, { key: tab, kind: tab, zhMap, zhStatus, saveZh: saveZhEntry })"));
}
{
	const hostStart = CLIENT.indexOf("const hostSettingsFieldsOf = ");
	const hostEnd = CLIENT.indexOf("\n\t\t", CLIENT.indexOf("]", hostStart));
	const HOST = CLIENT.slice(hostStart, hostEnd);
	has("导入 / 导出的字段表带上 inpaintMp（否则导出压缩包会漏这一键）", HOST, '"inpaintMp"');
	has("…既有 saveCopies 不丢", HOST, '"saveCopies"');
	has("…既有 upscaleMp 不丢", HOST, '"upscaleMp"');
}
{
	/* 条目编辑器那一行说明：不设抽数的几类各念各的（不再把 inpaint 念成视频），且仍带「服务端按 kind 定」那句。 */
	const edStart = CLIENT.indexOf("const entrySettingsBlock = ");
	const edEnd = CLIENT.indexOf("\n\t\t", edStart + 40);
	const ED = edStart > 0 ? CLIENT.slice(edStart, edStart + 6000) : "";
	has("条目编辑器用 countFixedText 念说明", codeOnly(ED), "entryControls.countFixedText");
	has("…保留「服务端按 kind 定，条目改不了」", ED, "服务端按 kind 定，条目改不了");
}
has("保存走既有 save(patch) 通道（InpaintPixelDefaults 只交 { inpaintMp }）", CLIENT, "save({ inpaintMp: next })");
hasNot("全局滑杆不复用 PixelDefaults（它的 mpKey 三选一会落到 videoMp）", codeOnly(globalSrc), "videoMp");

console.log(`\n${failures.length === 0 ? "ALL PASS" : "FAILED"} (${assertions} assertions, ${failures.length} failures)`);
if (failures.length > 0) {
	for (const line of failures) console.error(line);
	process.exit(1);
}
