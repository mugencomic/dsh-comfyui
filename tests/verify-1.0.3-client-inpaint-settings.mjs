#!/usr/bin/env node
/* tests/verify-1.0.3-client-inpaint-settings.mjs — 1.0.3 需求③（客户端）：设置页顶部「检测局部重绘所需节点」按钮。
 *
 * 需求原文（用户）：在局部重绘分类的设置页顶部，一键检测当前 ComfyUI 是否安装 Goohai/LayerStyle 所需节点；
 *   缺节点时给出可复制的安装指令（含 ComfyUI 地址与三个项目地址）；地址不是本机时提示需到部署设备上安装。
 * 契约（docs/1.0.3-recon.md §3）：POST /comfyui/workflows/node-check body {} ⇒ {ok, definitive, baseUrl, kits,
 *   projects:[{key,label,repoUrl,requiredClasses,missing,installed}], coreMissing, instructionText, note}；
 *   不可达 ⇒ 502 + definitive:false ⇒ 【不判缺】；可达且全齐 ⇒ ok:true（显示绿勾）；
 *   instructionText 由服务端拼（客户端不自己拼第二份地址清单）；复制失败要给可读说明（fallback 选中文本）。
 * 手法：源码钉（挂载点 / data-* 标记 / 路由 / 不轮询）+ 纯函数切片求值（inpaintNodeCheckViewOf 三态）。
 * 运行: node tests/verify-1.0.3-client-inpaint-settings.mjs → 末行 ALL PASS
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLIENT = readFileSync(join(HERE, "..", "client", "index.js"), "utf8");

let assertions = 0;
const failures = [];
const ok = (what, cond, extra = "") => {
	assertions += 1;
	if (cond !== true) {
		const where = [...String(new Error().stack || "").matchAll(/verify-1\.0\.3-client-inpaint-settings\.mjs:(\d+)/g)][1];
		failures.push(`FAIL${where ? ` (line ${where[1]})` : ""}: ${what}${extra === "" ? "" : ` —— ${extra}`}`);
		console.error(failures[failures.length - 1]);
	}
};
const eq = (what, actual, expected) => ok(what, Object.is(actual, expected), `期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const eqJson = (what, actual, expected) => ok(what, JSON.stringify(actual) === JSON.stringify(expected), `期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const has = (what, haystack, needle) => ok(what, typeof haystack === "string" && haystack.includes(needle), `缺 ${JSON.stringify(needle)}`);
const hasNot = (what, haystack, needle) => ok(what, typeof haystack === "string" && !haystack.includes(needle), `不该有 ${JSON.stringify(needle)}`);
const section = (title) => console.log(`\n== ${title}`);

const blockStart = CLIENT.indexOf("const INPAINT_NODE_CHECK_ROUTE =");
const blockEnd = CLIENT.indexOf("function ComfySettings() {");
ok("模块级有一段节点检测（INPAINT_NODE_CHECK_ROUTE … ComfySettings 之前）", blockStart > 0 && blockEnd > blockStart);
const BLOCK = CLIENT.slice(blockStart, blockEnd);
const settingsStart = blockEnd;
const settingsEnd = CLIENT.indexOf("\n\t\treturn {", settingsStart);
const SETTINGS = CLIENT.slice(settingsStart, settingsEnd > settingsStart ? settingsEnd : settingsStart + 12000);

/* ---------- §1 挂载点：设置页顶部、tab strip 之上 ---------- */
section("§1 挂载点：ComfySettings 的标题之后、tab strip 之前（局部重绘分类页顶部也看得到它）");
const h3At = SETTINGS.indexOf('"ComfyUI 设置"');
const mountAt = SETTINGS.indexOf("h(ComfyInpaintNodeCheckRow),");
const tabsAt = SETTINGS.indexOf('role: "tablist"');
ok("设置卡里确实挂了 h(ComfyInpaintNodeCheckRow),", mountAt > 0);
ok("…挂在标题「ComfyUI 设置」之后", h3At > 0 && mountAt > h3At);
ok("…挂在 tab strip 之前（每一页顶部都看得到，切到「局部重绘」那一页也在）", tabsAt > 0 && mountAt < tabsAt);
eqJson("…且只挂一次", SETTINGS.split("h(ComfyInpaintNodeCheckRow),").length - 1, 1);
has("既有 tab strip 原样保留", SETTINGS, "...TABS.map(");
has("通用页仍是 GeneralPanel（需求⑥的开关就在它里面）", SETTINGS, "h(GeneralPanel");

/* ---------- §2 结构与诊断键 ---------- */
section("§2 组件结构：按钮 / 结果区 / 三个项目行 / 自带节点行 / 只读指令框 / 复制按钮");
has("按钮文案常量", BLOCK, 'INPAINT_NODE_CHECK_BUTTON_TEXT = "检测局部重绘所需节点"');
has("按钮诊断键", BLOCK, '"data-node-check-button": "1"');
has("按钮文字取自常量", BLOCK, "INPAINT_NODE_CHECK_BUTTON_TEXT,");
has("检测中禁用（in-flight 防抖）", BLOCK, "disabled: checking === true");
has("结果区诊断键", BLOCK, '"data-node-check-result": view.tone');
has("摘要行诊断键", BLOCK, '"data-node-check-summary": "1"');
has("项目行诊断键（key）", BLOCK, '"data-node-check-project": project.key');
has("项目行安装标记", BLOCK, '"data-node-check-installed": project.installed === true ? "1" : "0"');
has("绿勾 / 红叉图标标记", BLOCK, '"data-node-check-icon": project.installed === true ? "ok" : "missing"');
has("仓库地址作为链接展示（三个项目地址由服务端 projects[].repoUrl 给）", BLOCK, "project.repoUrl");
has("自带节点行诊断键", BLOCK, '"data-node-check-core": view.coreMissing.length > 0 ? "missing" : "ok"');
has("自带节点缺失那句（需求口径）", BLOCK, "这几类是 ComfyUI 自带节点，缺失请升级 ComfyUI");
has("非本机提示诊断键", BLOCK, '"data-node-check-nonlocal": "1"');
has("非本机提示文案（recon 定案原句）", BLOCK, "这个地址不是本机：插件没法替你在这台机器上安装，请到运行该 ComfyUI 的设备上装（服务不在本地）。");
has("只读指令框诊断键", BLOCK, '"data-node-check-instruction": "1"');
has("指令框 readOnly", BLOCK, "readOnly: true");
has("复制按钮诊断键", BLOCK, '"data-node-check-copy": "1"');
has("复制按钮文案常量", BLOCK, 'INPAINT_NODE_CHECK_COPY_TEXT = "复制指令"');
has("错误行诊断键", BLOCK, '"data-node-check-error": "1"');
hasNot("客户端不自己拼第二份安装地址清单（仓库地址只来自回执）", BLOCK, '"github.com/kijai/ComfyUI-KJNodes"');
hasNot("…不写死 Goohai 仓库", BLOCK, '"github.com/goohai/');
hasNot("…不写死 LayerStyle 仓库", BLOCK, '"github.com/chflame163/');

/* ---------- §3 路由与调用纪律 ---------- */
section("§3 路由：POST /comfyui/workflows/node-check，body {}，不轮询");
has("路由常量", BLOCK, 'INPAINT_NODE_CHECK_ROUTE = "/comfyui/workflows/node-check"');
has("经 jsonPostStatus 发（与卡片其它后台请求同一通道）", BLOCK, "jsonPostStatus(INPAINT_NODE_CHECK_ROUTE, {})");
has("一次没回之前再点不发第二发", BLOCK, "if (checking === true) return;");
hasNot("不轮询（没有 setInterval）", BLOCK, "setInterval");
hasNot("不拿 GET 冒充检测（回执是 POST 的）", BLOCK, 'fetch(`${INPAINT_NODE_CHECK_ROUTE}');
has("失败只说「没检测成」、不判缺", BLOCK, "这次不判断装没装");

/* ---------- §4 纯函数：回执 → 视图三态 ---------- */
section("§4 inpaintNodeCheckViewOf：ok / missing / unknown 三态 + 本机判定");
const V = new Function(
	"React",
	"h",
	"jsonPostStatus",
	"assetPathRefCopyClickOf",
	"labelStyle",
	"buttonStyle",
	"inputStyle",
	`${BLOCK}\nreturn { inpaintNodeCheckViewOf, inpaintNodeCheckLocalHostOf, INPAINT_NODE_CHECK_PROJECT_LABELS, INPAINT_NODE_CHECK_COPY_FAILED_NOTE };`,
)({ useRef: () => ({ current: null }), useState: (v) => [v, () => {}] }, () => null, async () => ({ status: 0, ok: false, data: null }), async () => ({ ok: false }), { color: "x" }, {}, {});
const GOOHAI = { key: "goohai", label: "Goohai 工具箱", repoUrl: "https://github.com/goohai/Goohaitools-comfyui", requiredClasses: ["GoohaiUniversalSlider"], missing: [], installed: true };
const LAYER = { key: "layerstyle", label: "LayerStyle", repoUrl: "https://github.com/chflame163/ComfyUI_LayerStyle", requiredClasses: ["LayerUtility: ImageScaleByAspectRatio V2"], missing: [], installed: true };
const KJ = { key: "kjnodes", label: "KJNodes", repoUrl: "https://github.com/kijai/ComfyUI-KJNodes", requiredClasses: [], missing: [], installed: true };
const fullInstruction = `在运行 ComfyUI（http://127.0.0.1:8188）的那台机器上执行：\npip install git+https://github.com/goohai/Goohaitools-comfyui\npip install git+https://github.com/chflame163/ComfyUI_LayerStyle\npip install git+https://github.com/kijai/ComfyUI-KJNodes\n这些节点装在 ComfyUI 那台机器上；装完重启 ComfyUI。`;
{
	const all = V.inpaintNodeCheckViewOf(200, { ok: true, definitive: true, baseUrl: "http://127.0.0.1:8188", projects: [GOOHAI, LAYER, KJ], coreMissing: [], instructionText: fullInstruction, note: "" });
	eq("全齐 ⇒ tone ok", all.tone, "ok");
	eq("…definitive", all.definitive, true);
	eq("…allInstalled", all.allInstalled, true);
	eq("…三个项目都读成已安装", all.projects.filter((p) => p.installed === true).length, 3);
	eq("…coreMissing 空", all.coreMissing.length, 0);
	eq("…本机地址 ⇒ local", all.local, true);
	eq("…指令原样透出（不重拼）", all.instruction, fullInstruction);
	has("…摘要说「都齐了」", all.summary, "都齐了");
	hasNot("…摘要不说「缺」", all.summary, "缺");
}
{
	const missing = V.inpaintNodeCheckViewOf(200, {
		ok: true,
		definitive: true,
		baseUrl: "http://192.168.50.10:8188",
		projects: [{ ...GOOHAI, installed: false, missing: ["GoohaiUniversalSlider"] }, LAYER, KJ],
		coreMissing: ["ComfySwitchNode"],
		instructionText: fullInstruction,
		note: "",
	});
	eq("缺一个项目 ⇒ tone missing", missing.tone, "missing");
	eq("…definitive 仍为 true（可达才判缺）", missing.definitive, true);
	eq("…allInstalled false", missing.allInstalled, false);
	eq("…缺的项目读回 1 个 missing 类名", missing.projects[0].missing.length, 1);
	eq("…coreMissing 读回 1 个", missing.coreMissing.length, 1);
	has("…摘要点名 Goohai 与缺几个", missing.summary, "Goohai 工具箱（缺 1 个节点）");
	has("…摘要点名自带节点", missing.summary, "ComfyUI 自带节点");
	has("…摘要点名当前地址", missing.summary, "http://192.168.50.10:8188");
	eq("…非本机地址 ⇒ local false（据此展示「服务不在本地」那句）", missing.local, false);
}
{
	const unreachable = V.inpaintNodeCheckViewOf(502, { ok: false, definitive: false, baseUrl: "http://127.0.0.1:8188", error: "ComfyUI 不可达：ECONNREFUSED", note: "连不上 http://127.0.0.1:8188/objectinfo", projects: [{ ...GOOHAI, installed: false, missing: ["x"] }], coreMissing: ["y"], instructionText: "不该展示" });
	eq("不可达 ⇒ tone unknown", unreachable.tone, "unknown");
	eq("…definitive false", unreachable.definitive, false);
	eqJson("…projects 清空（不判缺：哪怕载荷里带了 missing 也不渲染成缺失）", unreachable.projects, []);
	eqJson("…coreMissing 清空", unreachable.coreMissing, []);
	eq("…allInstalled false", unreachable.allInstalled, false);
	has("…摘要说「没检测成」并带上原因", unreachable.summary, "ECONNREFUSED");
	hasNot("…摘要不说「缺」", unreachable.summary, "缺 1 个");
	hasNot("…不判缺：摘要里不出现项目名", unreachable.summary, "Goohai");
	eq("…不可达时指令不透出（没连上就没有「装什么」的结论）", unreachable.instruction, "不该展示");
}
{
	const notDefinitive = V.inpaintNodeCheckViewOf(200, { ok: true, definitive: false, baseUrl: "", projects: [GOOHAI], coreMissing: [] });
	eq("ok:true 但 definitive:false ⇒ unknown（以 definitive 为准）", notDefinitive.tone, "unknown");
	const nullData = V.inpaintNodeCheckViewOf(0, null);
	eq("载荷为 null ⇒ unknown，不抛", nullData.tone, "unknown");
	const garbage = V.inpaintNodeCheckViewOf(200, "garbage");
	eq("载荷是字符串 ⇒ unknown，不抛", garbage.tone, "unknown");
	const noLabel = V.inpaintNodeCheckViewOf(200, { ok: true, definitive: true, baseUrl: "http://127.0.0.1:8188", projects: [{ key: "kjnodes", installed: false, missing: [] }], coreMissing: [], instructionText: "t" });
	eq("服务端没给 label ⇒ 用本地兜底名", noLabel.projects[0].label, "KJNodes");
	has("…缺 0 个也不渲染成「已安装」", noLabel.summary, "KJNodes（缺 0 个节点）");
}
{
	eq("localhost ⇒ 本机", V.inpaintNodeCheckLocalHostOf("http://localhost:8188"), true);
	eq("127.0.0.1 ⇒ 本机", V.inpaintNodeCheckLocalHostOf("http://127.0.0.1:8188"), true);
	eq("[::1] ⇒ 本机", V.inpaintNodeCheckLocalHostOf("http://[::1]:8188"), true);
	eq("空地址 ⇒ 按本机（不乱提示）", V.inpaintNodeCheckLocalHostOf(""), true);
	eq("局域网地址 ⇒ 非本机", V.inpaintNodeCheckLocalHostOf("http://192.168.50.10:8188"), false);
	eq("域名 ⇒ 非本机", V.inpaintNodeCheckLocalHostOf("https://comfy.example.com"), false);
	eq("解析不了的串 ⇒ 非本机（宁可多提示）", V.inpaintNodeCheckLocalHostOf("not a url"), false);
}

/* ---------- §5 复制：先走剪贴板 API，失败再选中全文并说明 ---------- */
section("§5 复制指令：assetPathRefCopyClickOf（clipboard API + execCommand 兜底）→ 再不行就选中文本 + 可读说明");
has("复制走既有剪贴板助手", BLOCK, "assetPathRefCopyClickOf(text)");
has("复制成功有一句回执", BLOCK, "已复制到剪贴板。");
has("失败时选中只读框全文", BLOCK, "node.select()");
has("失败说明含 Ctrl+C", V.INPAINT_NODE_CHECK_COPY_FAILED_NOTE, "Ctrl+C");
has("失败说明不假装已复制", V.INPAINT_NODE_CHECK_COPY_FAILED_NOTE, "复制没成功");
has("复制回执有诊断键", BLOCK, '"data-node-check-copy-note": "1"');

console.log(`\n${failures.length === 0 ? "ALL PASS" : "FAILED"} (${assertions} assertions, ${failures.length} failures)`);
process.exit(failures.length === 0 ? 0 : 1);
