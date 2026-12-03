#!/usr/bin/env node
/* tests/verify-skill-preset-ui.mjs — 0.8.6 需求④（t6 客户端一侧）：抽屉里的「从 GitHub 下载预设技能」
 *
 * 验收口径（任务书 0.8.6 m00001 第④条 + 队长给 t6 的追加口径）：
 *  1) 条目【没有】技能文件时才出现这一条；已有技能（手工上传/导入过）不探测、不出按钮。
 *  2) 探测走服务端 GET /comfyui/workflows/skill/preset?name=…，客户端【不直连 GitHub】（网络声明里也只有
 *     127.0.0.1:8188，直连会 403 且违背 dshhub.permissions.network）。
 *  3) 结果按 kind::family 缓存（同一抽屉反复开、同家族换条目只打一次网络）；↻ 只清这一条缓存再探一次。
 *  4) family=blank（认不出的模型）一次都不打网络：客户端先短路，按钮 disabled，原因写进 title。
 *  5) 点下载＝POST /comfyui/workflows/skill/import-preset {name}，等价于手工上传那份 .md：
 *     成功 flash + reload，409/502 把服务端那句中文原样写在旁边。
 *  6) 分档文案：404（没有这个家族的预设）/ 未识别（不发布，不联网）/ 主机闸门拒绝 / 超时 / 超字节 /
 *     网络连不上，六档不许串档 —— 尤其「根本没联网」不能被说成「预设源连不上」。
 *  7) 这一条挂视口级 fixed（skillPresetBarRectOf 纯函数夹视口），不进技能浮层那一行、不被卡片裁切。
 * 做法：纯函数（分诊、缓存键、按钮文案、落位矩形）从 client/index.js 切出来 new Function 真求值；
 * 探测/导入/渲染三处接线用源码切片钉（它们依赖 React 与 window，本套件不启浏览器）。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CLIENT = fileURLToPath(new URL("../client/index.js", import.meta.url));
const CLIENT_SRC = readFileSync(CLIENT, "utf8");

let assertions = 0;
let failed = 0;
const ok = (cond, msg) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${msg}`);
	}
};
const eq = (actual, expected, msg) => ok(Object.is(actual, expected), `${msg}（期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}）`);
const section = (title) => console.log(`\n--- ${title} ---`);

const sliceBetween = (start, end) => {
	const a = CLIENT_SRC.indexOf(start);
	const b = CLIENT_SRC.indexOf(end, a + start.length);
	ok(a > 0 && b > a, `能切出 ${start.slice(0, 40)}…（起点 ${a}、终点 ${b}）`);
	return CLIENT_SRC.slice(a, b);
};
const evalDecl = (startMarker, endMarker, name, prelude = "") => {
	const body = sliceBetween(startMarker, endMarker);
	const factory = new Function(`${prelude}\n${body.replace(/^\t+/gmu, "")}\nreturn ${name};`);
	return factory();
};

section("1. 纯函数：预设按钮文案与探测缓存键");
const presetButtonText = evalDecl("const PRESET_BUTTON_TEXT_OF =", "\n\t\t/* 服务端把上游失败的原因写成中文", "PRESET_BUTTON_TEXT_OF");
eq(presetButtonText("qwen"), "从 GitHub 下载预设技能（qwen）", "按钮文案带家族名（用户一眼知道点的是什么）");
ok(presetButtonText("minimax-h3").includes("minimax-h3"), "家族名原样进来，不做大小写改写");
const cacheKeyOf = evalDecl("const skillPresetCacheKeyOf =", "\n\t\t/* 同一 kind+family 的探测结果", "skillPresetCacheKeyOf");
eq(cacheKeyOf("image", "qwen"), "image::qwen", "缓存键 = kind::family（同家族换条目复用一次探测）");
eq(cacheKeyOf("edit", "qwen"), "edit::qwen", "kind 不同的 family 不串（image/qwen 与 edit/qwen 是两份预设）");
eq(cacheKeyOf("", ""), "::", "缺字段也不炸，空键自成一档（不会污染别的条目）");

section("2. 纯函数：不可用原因六档分诊（不许把「没联网」说成「连不上」）");
const noteOf = evalDecl("const presetUnavailableNoteOf = (reason) => {", "\n\t\t/* 导入成功之后要把", "presetUnavailableNoteOf", "");
const note404 = noteOf("上游没有这个家族级预设（HTTP 404）");
ok(note404.includes("没有这个家族的预设技能") && note404.includes("404"), "404 档：说「没有」，并点明上游 404");
ok(!note404.includes("连不上"), "404 档不许说成「连不上」（方向相反）");
const noteBlank = noteOf("模型家族未识别（family=blank）：预设镜像不发布这一族的文件，联网之前就已判定不可用");
ok(noteBlank.includes("不发布") || noteBlank.includes("不联网"), "blank/未识别档：说「本来就不发布/不联网」");
ok(!noteBlank.includes("连不上"), "blank 档绝不能说成「预设源连不上」（这才是真会误导用户的混淆）");
ok(!noteBlank.includes("404"), "blank 档也不该混进 404 档（它不是上游 404）");
const noteGate = noteOf("预设源被拒：主机 192.168.50.134 是回环/私网/链路本地地址（192.168.50.134）：预设源不能是本机或内网");
ok(noteGate.includes("闸门") || noteGate.includes("允许"), "主机闸门档：指向闸门与白名单开关，而不是「网络坏了」");
ok(noteGate.includes("192.168.50.134"), "闸门档保留服务端那句（排障要看具体主机）");
const noteTimeout = noteOf("拉取失败（15000ms 超时上限，已走 2 跳）：This operation was aborted");
ok(noteTimeout.includes("超时"), "超时档：说超时，且给「再点一次 / 换源」的出路");
const noteOversize = noteOf("预设文件超过 262144 bytes（技能文件上限），已在第 300000 字节处中止读取");
ok(noteOversize.includes("超过") && noteOversize.includes("上限"), "超字节档：说文件超上限、未下载");
ok(!noteOversize.includes("连不上"), "超字节不是网络问题，不许说成连不上");
const noteNetwork = noteOf("fetch failed: connect ECONNREFUSED");
ok(noteNetwork.startsWith("预设源连不上"), "其余（真·连不上）才轮到网络档");
eq(noteOf(""), "预设源连不上：检查网络，或在通用设置里换一个预设源地址", "空原因给最常见的建议（检查网络/换源）");
ok(noteOf("") !== noteBlank && noteOf("") !== note404 && noteOf("") !== noteGate && noteOf("") !== noteTimeout && noteOf("") !== noteOversize, "六档文案两两不同（不串档）");

section("3. 纯函数：预设条落位（视口级 fixed，卡片在第几行都裁不到）");
const rectOf = evalDecl(
	"const skillPresetBarRectOf = (rect, viewportWidth, viewportHeight) => {",
	"\n\t\tconst skillPresetBarStyleOf",
	"skillPresetBarRectOf",
	"const SKILL_PANEL_MIN_W = 220;\nconst SKILL_PANEL_H = 38;\nconst SKILL_PRESET_BAR_MIN_W = 320;\nconst SKILL_PRESET_BAR_H = 34;",
);
const below = rectOf({ left: 120, top: 40, width: 260, height: 148 }, 1440, 900);
ok(below.top === Math.round(40 + 148 + 4), "默认挂在浮层正下方（top = 浮层底 + 4）");
eq(below.left, 120, "左边界跟浮层对齐（不偏到视口角落）");
ok(below.width >= 320, "宽度至少容下一颗按钮 + 一句说明");
const clampedRight = rectOf({ left: 1400, top: 40, width: 260, height: 148 }, 1440, 900);
ok(clampedRight.left + clampedRight.width <= 1440 - 8, "右边界收进视口（留 8px）");
const clampedBottom = rectOf({ left: 40, top: 840, width: 260, height: 148 }, 1440, 900);
ok(clampedBottom.top + 34 <= 900 - 8, "底部越界时把 top 夹回视口内（浮层在最后一行也看得见）");
ok(clampedBottom.top >= 8, "顶部也不越界");
const degenerate = rectOf(null, 0, 0);
ok(Number.isFinite(degenerate.left) && Number.isFinite(degenerate.top) && degenerate.width > 0, "坐标缺失/视口未知也给一组可用数字（不抛异常）");
const styleOf = evalDecl(
	"const skillPresetBarStyleOf = (rect, viewportWidth, viewportHeight) => {",
	"\n\t\t/* 编辑区（需求 3/4/5/6/7）",
	"skillPresetBarStyleOf",
	"const SKILL_PANEL_MIN_W = 220;\nconst SKILL_PANEL_H = 38;\nconst SKILL_PRESET_BAR_MIN_W = 320;\nconst SKILL_PRESET_BAR_H = 34;\n" +
		CLIENT_SRC.slice(CLIENT_SRC.indexOf("const skillPresetBarRectOf ="), CLIENT_SRC.indexOf("const skillPresetBarStyleOf")),
);
const style = styleOf({ left: 120, top: 40, width: 260, height: 148 }, 1440, 900);
eq(style.position, "fixed", "样式是 position:fixed（不受网格 overflow:hidden 与卡片 transform 影响）");
eq(style.zIndex, 40, "zIndex 40：与技能浮层同层，压在卡片之上");
eq(style.boxSizing, "border-box", "box-sizing:border-box（宽度算的是含边框的实际占位）");

section("4. 探测接线：只在没有技能时探、blank 先短路、按 kind::family 缓存");
const PROBE = sliceBetween(
	"/* 0.8.6 需求④：条目没有技能文件时，先探一次",
	"const retryPresetProbe = (entry) => {",
);
ok(PROBE.includes("fetch(`${SKILL_PRESET_ROUTE}?name=${encodeURIComponent(name)}`, { cache: \"no-store\" })"), "探测走服务端路由，name 做了 encodeURIComponent（恶意名字不会拼进 URL）");
ok(!/fetch\(\s*["'`]https?:\/\//u.test(PROBE), "探测段里没有直连外网的 fetch（GitHub 由服务端代取）");
ok(PROBE.includes("skillPresetProbeCached(entryKind, family)"), "探测前先查 kind::family 缓存");
ok(PROBE.includes("skillPresetProbeStore(entryKind, family, value)"), "探测成功后按 kind::family 存缓存");
ok(PROBE.includes("if (cached) {"), "命中缓存就直接用，不再打网络");
ok(PROBE.includes('if (family === "blank") {'), "blank 家族在客户端就短路（一次网络都不打）");
const blankBranch = PROBE.slice(PROBE.indexOf('if (family === "blank") {'), PROBE.indexOf("const cached ="));
ok(!blankBranch.includes("fetch("), "blank 短路分支里没有 fetch（省掉一个注定 404 的来回）");
ok(blankBranch.includes("local: \"blank-family\""), "blank 档打上 local 标记（渲染层据此写 title）");
ok(PROBE.includes("typeof target.skill === \"string\" && target.skill !== \"\"") && PROBE.includes("return undefined;"), "条目已有技能 ⇒ 不探测（这一栏压根不出现）");
ok(PROBE.includes("familyOf(target)"), "家族从条目现算（familyOf，与服务端 detectFamily 同一口径）");
ok(PROBE.includes("const entryKind = String(target.kind || kind || \"\")"), "kind 取条目自己的，缺才退回抽屉的 kind（跨 kind 同名条目不会串预设）");
ok(PROBE.includes("local: \"probe-failed\""), "请求根本没打出去时打 local 标记");
ok(!PROBE.slice(PROBE.indexOf("local: \"probe-failed\"")).includes("skillPresetProbeStore"), "失败那一支不写缓存（否则 ↻ 也救不回来）");
ok(PROBE.includes("let cancelled = false;") && PROBE.includes("cancelled = true;"), "卸载/换条目时取消回调（不写进已关掉的抽屉）");
ok(PROBE.includes("}, [skillEdit && skillEdit.name, kind, presetProbe.retry]);"), "依赖是【条目名 + kind + 重试计数】，不是整个 skillEdit（否则每点一次就拆重建）");

section("5. 重试接线：只清这一条 kind::family 的缓存");
const RETRY = sliceBetween("const retryPresetProbe = (entry) => {", "/* 点下载＝POST /comfyui/workflows/skill/import-preset");
ok(RETRY.includes("skillPresetCache.delete(skillPresetCacheKeyOf(String(target.kind || kind || \"\"), familyOf(target)))"), "↻ 只删自己那条键（不把整个缓存清空）");
ok(RETRY.includes("retry: previous.retry + 1"), "重试计数 +1（才真的再探一次）");
eq((RETRY.match(/skillPresetCache\.clear\(/gu) || []).length, 0, "没有「一棍子打死全部缓存」的写法");

section("6. 下载接线：POST import-preset，等价于手工上传");
const IMPORT = sliceBetween("const importPresetSkill = async (entry) => {", "/* 0.8.6 t4（用户 0.8.6 需求①）");
ok(IMPORT.includes("jsonPostStatus(SKILL_PRESET_IMPORT_ROUTE, { name: String(target.name) })"), "POST /comfyui/workflows/skill/import-preset {name}");
ok(IMPORT.includes("if (response.ok) {") && IMPORT.includes("flash("), "成功走 flash（与手工上传同一条反馈通道）");
ok(IMPORT.includes("await reload()"), "成功后 reload（抽屉里那份文件名跟着变成预设）");
ok(IMPORT.includes("response.data && response.data.path"), "回执里的 path 写进 flash（用户知道落到哪个文件）");
ok(IMPORT.includes("预设技能导入失败（HTTP ${response.status}）"), "非 2xx 且服务端没给 error 时有兜底中文");
ok(IMPORT.includes("setPresetProbe((previous) => ({ ...previous, busy: false, note: why }))"), "失败原因写在按钮旁边（不弹新面板）");
ok(IMPORT.includes("busy: true") && IMPORT.includes("busy: false"), "点下去到回来之间按钮是 busy 态（防重复点）");

section("7. 渲染接线：禁用态、分档 title、↻ 只在 probe-failed 出现");
const ROW = sliceBetween("const renderPresetRow = (target) => {", "const renderSkillPanel = () => {");
ok(ROW.includes("if (!target || skillHasFile(target)) return null;"), "已有技能 ⇒ 整条不渲染（需求④只针对「当前没有技能文件」）");
ok(ROW.includes("if (!skillEdit || String(skillEdit.name) !== String(target.name)) return null;"), "只给当前打开抽屉的那个条目渲染（不串到别的卡片）");
ok(ROW.includes("disabled: !available || probing || busy"), "不可用/探测中/处理中都禁用（不会点出第二次请求）");
ok(ROW.includes("PRESET_BUTTON_TEXT_OF(family)"), "按钮写「从 GitHub 下载预设技能（family）」");
ok(ROW.includes("presetUnavailableNoteOf(value && value.reason)"), "不可用时用分诊文案写说明");
ok(ROW.includes("skillPresetBarStyleOf(skillEdit.rect, window.innerWidth, window.innerHeight)"), "位置来自纯函数 + 当前视口（每帧夹一次）");
ok(ROW.includes('value.local === "probe-failed"'), "↻ 只在「这一发没打出去」时出现（404 不该有「重试」的错觉）");
ok(ROW.includes("role: \"group\"") && ROW.includes("aria-label"), "有 role 与 aria-label（读屏能念出这是哪条条目的预设栏）");
ok(ROW.includes("event.stopPropagation()"), "点这一条不会把抽屉关掉");

section("8. 不越界：客户端不直连 GitHub、不越权写技能文件、不动手工上传那条路");
const BLOCK = sliceBetween("/* ---- 0.8.6 t6 设置导出/导入 + GitHub 预设技能（需求③④ 的客户端一侧） ----", "function AssetsPanel({ sessionId, sendUser }) {");
eq((CLIENT_SRC.match(/raw\.githubusercontent\.com/gu) || []).length, 0, "客户端源码里没有 raw.githubusercontent（预设只能由服务端代取）");
eq((CLIENT_SRC.match(/api\.github\.com/gu) || []).length, 0, "也没有 api.github.com（不用 token、不列目录）");
eq((BLOCK.match(/github\.com/gu) || []).length, 0, "整块只在文案里提 GitHub（没有可执行的外网地址）");
ok(CLIENT_SRC.includes('const SKILL_PRESET_ROUTE = "/comfyui/workflows/skill/preset";'), "探测端点常量与 t2 约定一致");
ok(CLIENT_SRC.includes('const SKILL_PRESET_IMPORT_ROUTE = "/comfyui/workflows/skill/import-preset";'), "导入端点常量与 t2 约定一致");
ok(!/comfyui\/workflows\/skill\/save|skills\/\$\{/u.test(BLOCK), "客户端不自己拼 skills/ 路径去写文件（落盘归服务端 putSkill）");
ok(CLIENT_SRC.includes("jsonPost(\"/comfyui/workflows/skill\", skillSaveBodyOf(entry.name, kind, text))"), "手工上传那条路仍在（预设只是它的另一条入口）");
ok(CLIENT_SRC.includes("familyOf"), "家族判定复用 drawer 里那一个 familyOf（不新写一份判定）");

section("9. 与 t4/t5 的分工：只动抽屉里的预设条，不碰标签浮层与画廊账本");
ok(!PROBE.includes("tagEditorRectOf"), "探测段不碰标签浮层");
ok(!ROW.includes("tagEditorRectOf"), "渲染段不碰标签浮层（需求① 的浮层归 t4）");
ok(!PROBE.includes("inlineArtifactLedger"), "探测段不碰画廊账本（需求② 归 t5）");
ok(!IMPORT.includes("inlineArtifactLedger"), "导入段也不碰画廊账本");

console.log(`\n${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
