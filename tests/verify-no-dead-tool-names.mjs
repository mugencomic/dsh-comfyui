#!/usr/bin/env node
/*
 * verify-no-dead-tool-names.mjs — 死名清理的【计数口径】固化（1.0.0 t6 · F-T22-3）
 *
 * 为什么要这套件（登记：docs/0.9.x-backlog.md §「F-T22-3 · 死名清理的计数口径」）：
 *   同一枚死名（旧 `comfy_tts`）在三份报告里被报成「27/5」「34/5」这类两个数——前一个是【行命中数】、
 *   后一个是【出现次数】，两个数都对但含义不同；`github-export/index.js` 与 `docs/0.7.1-incident/index.rebuilt-*.js`
 *   是【冻结副本】（事故取证，不参与现势编译），全仓裸计数会把它们吸进来。t16/t19/t22 各用一种口径 ⇒ 谁也说不服谁。
 *   这条套件把那套口径变成可执行的东西：
 *     ① 只数【出现次数】（正则 match 数），不数行；
 *     ② 扫面 = 活代码（根 index.js、lib/**、client/**、dev/**、tests/**），按【出现次数】逐文件记账；
 *     ③ 排除冻结副本（FROZEN_PATHS），并自证「这些副本里确实含死名 ⇒ 排除清单不是摆设」；
 *     ④ 每条死名给一张【逐文件 allow 表】，多一处、少一处、换个文件都红；
 *     ⑤ 现势工具名对账 + 活代码里所有 `comfy_*` 词元必须在白名单里 ⇒ 拦住「下一个死名」。
 *
 * 变异代价（给复核者）：把 ② 的扫面换成「全仓」→ §4 的冻结副本自证与 §2 的 allow 表同时红；
 *   把 ① 换成行命中数 → §3 那条「client/index.js 行 4 / 次 5」的对账红；
 *   新造一个不存在的工具名写进产品码 → §5b 的词元白名单红。
 *
 * 跑法：node tests/verify-no-dead-tool-names.mjs      （DSH_TEST_VERBOSE=1 出声；纯静态读文件，不起服务）
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(import.meta.dirname ?? relative(process.cwd(), fileURLToPath(new URL(".", import.meta.url))), "..");
const SELF = "tests/verify-no-dead-tool-names.mjs";
const log = process.env.DSH_TEST_VERBOSE === "1";
const say = (...a) => log && console.log("·", ...a);

let pass = 0;
const fails = [];
const ok = (cond, label) => { if (cond) { pass += 1; say(label); } else fails.push(label); };
const eq = (label, got, want) => ok(Object.is(got, want) || JSON.stringify(got) === JSON.stringify(want), `${label} → 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
const has = (label, hay, needle) => ok(String(hay).includes(needle), `${label} → 里找不到 ${JSON.stringify(needle)}`);

/* ══════════════════ §1 口径本身：出现次数 ≠ 行命中数 ══════════════════ */
const occurrences = (text, re) => (text.match(re) ?? []).length;
/* 行命中数：【带 g 的正则不能在 test() 里复用】（lastIndex 会往后爬），所以每次现做一枚非全局的。 */
const lineHits = (text, re) => {
	const per = new RegExp(re.source, re.flags.replace(/[gy]/g, ""));
	return text.split("\n").filter((l) => per.test(l)).length;
};
const DEMO = "comfy_tts 不再进画廊——模型若自己跑 comfy_tts\ncomfy_tts: \"语音\"";
eq("§1 口径示例：同一段文本里【出现次数】与【行命中数】本就是两个数", [occurrences(DEMO, /comfy_tts(?![_A-Za-z0-9])/g), lineHits(DEMO, /comfy_tts(?![_A-Za-z0-9])/g)], [3, 2]);
eq("§1 口径示例：前缀不算命中（comfy_tts_form 不是死名 comfy_tts）", occurrences("comfy_tts_form comfy_tts_form2", /comfy_tts(?![_A-Za-z0-9])/g), 0);

/* ══════════════════ §2 扫面与排除清单 ══════════════════ */
/* 冻结副本：事故取证与公开镜像的本地克隆，不参与现势编译；全仓裸计数会把它们吸进来（backlog F-T22-3 原文）。 */
const FROZEN_PATHS = ["github-export/", "docs/0.7.1-incident/"];
const isFrozen = (relPath) => FROZEN_PATHS.some((p) => relPath.startsWith(p.split("/").join(sep)) || relPath.split(sep).join("/").startsWith(p));
/* 活代码根：产品码 + 客户端 + 开发通道 + 测试（本套件自己单独记，见 §5a） */
const LIVE_ROOTS = ["index.js", "lib", "client", "dev", "tests"];
const SRC_EXT = /\.(js|mjs|cjs)$/;
const walk = (rel) => {
	const abs = join(ROOT, rel);
	if (!statSync(abs).isFile() && !statSync(abs).isDirectory()) throw new Error(`扫面根不存在：${rel}`);
	if (statSync(abs).isFile()) return SRC_EXT.test(abs) ? [rel.split(sep).join("/")] : [];
	const out = [];
	for (const ent of readdirSync(abs, { withFileTypes: true })) {
		const child = join(rel, ent.name).split(sep).join("/");
		if (ent.isDirectory()) out.push(...walk(child));
		else if (SRC_EXT.test(ent.name)) out.push(child);
	}
	return out;
};
const liveFiles = LIVE_ROOTS.flatMap(walk).filter((p) => !isFrozen(p) && p !== SELF);
ok(liveFiles.length > 100, `§2 活代码扫面拿到 ${liveFiles.length} 个文件（根：${LIVE_ROOTS.join(" / ")}）`);
ok(!liveFiles.some((p) => p.startsWith("github-export/") || p.startsWith("docs/")), "§2 活代码里既没有 github-export/ 也没有 docs/（文档不参与计数）");
ok(liveFiles.includes("index.js") && liveFiles.includes("client/index.js") && liveFiles.includes("lib/runtime.js"), "§2 扫面确实覆盖到根 index.js、client/index.js、lib/runtime.js");
const frozenFiles = FROZEN_PATHS.flatMap((p) => {
	const abs = join(ROOT, p.split("/").join(sep));
	try { return walk(p).filter((f) => SRC_EXT.test(f)); } catch { return []; }
});
ok(frozenFiles.length >= 2, `§2 冻结副本仍在原位可扫到（${frozenFiles.length} 个 .js）：${frozenFiles.slice(0, 3).join(", ")}`);
ok(isFrozen("github-export/index.js") && isFrozen(join("docs", "0.7.1-incident", "index.corrupt-150830.js")), "§2 判定函数认得这两族冻结路径");
ok(!isFrozen("lib/runtime.js") && !isFrozen("tests/verify-0.9.10-temp-rename.mjs"), "§2 判定函数不误伤活代码路径");
const readLive = (rel) => readFileSync(join(ROOT, rel.split("/").join(sep)), "utf8");

/* ══════════════════ §3 逐条死名 + 逐文件 allow 表（出现次数口径） ══════════════════ */
/* 每条死名：regex（出现次数）+ allow（[[相对路径, 允许次数, 理由], …]）。理由必须是【这一处为什么允许】，
   不是「反正它是历史」——写不出理由的那一处就是待修项，别塞进表里。 */
/* allow 表 = 【出现次数】口径下的逐文件清单（产品码层 + 测试层同一张表）。每行必须写清「这一处为什么允许」；
   写不出理由的那一处就是待修项。清单变了（改名、删注释、新增负例）⇒ 这张表就是改它的地方，
   改的时候顺手把理由写全 —— 这正是 F-T22-3 要的「口径固化」。 */
const DEAD = [
	{
		name: "comfy_tts（0.5.0 m02190 删掉、0.8 换成 comfy_tts_form 之前的旧工具名）",
		re: /comfy_tts(?![_A-Za-z0-9])/g,
		covers: ["comfy_tts"],
		allow: [
			["lib/runtime.js", 2, "一处是 `const LEGACY_SIDECAR_TOOL = { tts: \"comfy_tts\" }` 本体（旧 sidecar 记录带的就是这个名字 ⇒ 那是兼容面，不是漏网的死名）；一处是它上面的来源注释"],
			["lib/workflows.js", 1, "KIND_TOOL_NAME 上方注释写明 tts 那格历史拼写过 comfy_tts（解释现名为什么是 comfy_tts_form）"],
			["client/index.js", 6, "四处是注释/面板文案里的历史称呼；两处是 `GALLERY_TOOL_LABELS` 那段 1.0.0 t7 的注释与旧 key 本身 = 历史兼容面（老会话 jsonl 里的记录带的就是 comfy_tts，删了会把历史轮次的画廊标签退回裸工具名）—— 现势 key comfy_tts_form 已在 t7 补上，见 §5c 的正向钉"],
			["tests/verify-f5-tts.mjs", 1, "注释：F5 矩阵换 seed  target 的历史称呼"],
			["tests/verify-gallery-actions.mjs", 3, "画廊/重试白名单的【负例名单】—— 钉的就是「comfy_tts 不在名单里」，删掉这枚负例反而危险"],
			["tests/verify-inline-gallery.mjs", 2, "同上：钉 GALLERY_TOOL_NAMES 名单里不含它（真机第 49 轮那条修正）"],
			["tests/verify-minimax-prompt-bind.mjs", 1, "注释：F5 图不新增 prompt ph 那段的历史称呼"],
			["tests/verify-rebuilt-a-limits.mjs", 2, "负钉 `!IDX_SRC.includes('name: \"comfy_tts\",')` —— 钉这枚工具没有重新注册回来"],
			["tests/verify-rebuilt-gallery-contract.mjs", 2, "断言文案/注释里的 m02190 历史说明（receiptText 计数为什么是 3）"],
			["tests/verify-rebuilt-taskc-index.mjs", 5, "负钉 `KIND_TOOL_NAME 里没有任何已删除的 comfy_tts` + 周围注释（与 a-limits 互补）"],
			["tests/verify-retry-route.mjs", 1, "把旧名当「记录里可能出现过的任意工具名」的 store 夹具字符串（兼容面）"],
			["tests/verify-seed-sidecar.mjs", 5, "钉 LEGACY_SIDECAR_TOOL 的旧拼写值就是 sidecar 里写的 tool 字段（0.9.0 那次漂移的兼容面）"],
			["tests/verify-tts-form.mjs", 3, "两枚负钉（工具已删）+ 一行矩阵一发的注释称呼"],
			["tests/verify-tts-run-binding.mjs", 3, "注释：一行 = 一发 count:1 的历史称呼（该文件的口径说明）"],
		],
	},
	{ name: "MUTLI_*（MULTI 的旧错拼，P2 已改名）", re: /MUTLI_/g, covers: ["MUTLI_SEED"], allow: [] },
	{ name: "comfy_comfy_*（0.7.1 事故里那种叠前缀幻觉名）", re: /comfy_comfy/g, covers: ["comfy_comfy_generate"], allow: [] },
	{
		name: "comfy_workflow（本插件从未有过的工具名，只活在注释举例里）",
		re: /comfy_workflow(?![_A-Za-z0-9])/g,
		covers: ["comfy_workflow"],
		allow: [["client/index.js", 2, "两处注释拿它当「别的工具」举例；本插件没有这个名字 ⇒ 属措辞面，改它要动 client/index.js（t6 契约不含该文件）"]],
	},
	{
		// 表单类【假想名】：它们不是工具，是被拿来当负例的名字（谁把表单名注册成工具、或塞进画廊名单，这两族钉就红）。
		name: "comfy_outpaint_form / comfy_inpaint_form（扩图/局部重绘【表单】的假想工具名，只作负例）",
		re: /comfy_(?:outpaint|inpaint)_form(?![_A-Za-z0-9])/g,
		covers: ["comfy_outpaint_form", "comfy_inpaint_form"],
		allow: [
			["tests/verify-gallery-actions.mjs", 11, "0.9.3 t21 F-3 的负例名单（outpaint_form 九处 + inpaint_form 两处，含行为级 factsOf([\"comfy_outpaint_form\"])）—— 表单不是生成类工具，出图那一轮走的是 comfy_outpaint"],
			["tests/verify-inline-gallery.mjs", 1, "注释：局部重绘编辑器表单不在画廊名单里（卡内「提交修改」走 POST /comfyui/inpaint/run，不给 turnId）"],
		],
	},
	{
		name: "comfy_removed（自造的占位名，只当测试夹具）",
		re: /comfy_removed(?![_A-Za-z0-9])/g,
		covers: ["comfy_removed"],
		allow: [["tests/verify-retry-route.mjs", 1, "noteLastCall 夹具里当「另一枚工具」的占位字符串，不参与任何判定"]],
	},
	{
		name: "comfy_resize（曾被注释误当成一枚工具名，实际是 comfy_generate 描述里的 resolution/缩放停止闸门）",
		re: /comfy_resize(?![_A-Za-z0-9])/g,
		covers: ["comfy_resize"],
		allow: [],
	},
];
for (const item of DEAD) {
	const perFile = [];
	for (const rel of liveFiles) {
		const n = occurrences(readLive(rel), item.re);
		if (n > 0) perFile.push([rel, n]);
	}
	const allow = item.allow.map(([p, n]) => [p, n]).sort();
	eq(`§3 ${item.name}：活代码里的逐文件出现次数与 allow 表逐行对上`, perFile.slice().sort(), allow);
	const total = perFile.reduce((s, [, n]) => s + n, 0);
	eq(`§3 ${item.name}：活代码总出现次数（不是行数）`, total, item.allow.reduce((s, [, n]) => s + n, 0));
	if (item.allow.length > 0) {
		for (const [p, n, why] of item.allow) {
			ok(why.length > 20, `§3 ${item.name} 在 ${p} 的 ${n} 处都写了允许理由（不是「历史」这种空话）`);
			if (item.name.startsWith("comfy_tts") && p === "client/index.js") {
				const src = readLive(p);
				eq(`§3 ${p} 的 comfy_tts 行命中数与出现次数确实不相等（口径之别就这一处能证）`, [lineHits(src, item.re), occurrences(src, item.re)], [5, n]);
			}
		}
	}
}

/* ══════════════════ §4 冻结副本自证：它们真的含死名 ⇒ 排除不是摆设 ══════════════════ */
const frozenHits = frozenFiles.map((f) => [f, occurrences(readFileSync(join(ROOT, f.split("/").join(sep)), "utf8"), /comfy_tts(?![_A-Za-z0-9])/g)]).filter(([, n]) => n > 0);
ok(frozenHits.length >= 1, `§4 冻结副本里确实有 comfy_tts（共 ${frozenHits.reduce((s, [, n]) => s + n, 0)} 次 / ${frozenHits.length} 个文件）⇒ 若不排除，§3 的第一条立刻红`);
ok(frozenFiles.some((f) => f.includes("github-export")), "§4 github-export/ 这族参与自证（它是本地镜像克隆，不是本仓现势代码）");

/* ══════════════════ §5 现势工具名对账 + 词元白名单（拦住下一个死名） ══════════════════ */
const wf = await import("../lib/workflows.js");
const rootSrc = readLive("index.js");
const registered = [...new Set([...rootSrc.matchAll(/name:\s*"(comfy_[a-z_]+)"/g)].map((m) => m[1]))];
eq("§5a 根 index.js 注册的 comfy 工具名（恰好这八枚）", registered.slice().sort(), ["comfy_edit", "comfy_generate", "comfy_inpaint", "comfy_inspect", "comfy_outpaint", "comfy_tts_form", "comfy_upscale", "comfy_video"]);
const kindValues = [...new Set(Object.values(wf.KIND_TOOL_NAME))];
ok(registered.includes("comfy_inspect") && kindValues.every((n) => registered.includes(n)), `§5a KIND_TOOL_NAME 的取值（${kindValues.join(" / ")}）都在注册表里 ⇒ 不存在「kind 指着一枚没注册的工具」`);
for (const name of registered) {
	ok(occurrences(rootSrc, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) >= 1, `§5a 现势工具名 ${name} 在根 index.js 里至少出现一次（注册 + 描述 + 回执至少一处）`);
}
/* 活代码里所有 comfy_* 词元必须落在白名单里。白名单 = 八枚注册名 + 有理由的历史名 + ComfyUI 自己的包/模块名。 */
/* 白名单 = 八枚注册名 + ComfyUI 自己的包/模块名 + 上面 DEAD 清单已经逐处记过账的名字。
   DEAD 覆盖到的词元【不在这里重复报】（同一枚死名只在 §3 红一次）；DEAD 没覆盖、又不在这两份表里的
   新词元 ⇒ 红：这就是「拦住下一个死名」的那一枚。 */
const PACKAGE_NAMES = new Set(["comfy_extras", "comfy_execution", "comfy_api"]);
const coveredByDead = (token) => DEAD.some((d) => new RegExp(`^(?:${d.re.source})$`, "y").test(token));
/* 覆盖面自检用【不锚定】的口径：MUTLI_ / comfy_comfy 这类条目本来就是前缀模式，
   锚定后它盖不住 MUTLI_SEED / comfy_comfy_generate 这种完整词元（§5b 的跳过逻辑仍用锚定，别混）。 */
const deadPatternCovers = (d, token) => new RegExp(d.re.source).test(token);
const tokenRe = /comfy_[a-z_]*[a-z]/g;
const strays = new Map();
for (const rel of liveFiles) {
	for (const m of readLive(rel).matchAll(tokenRe)) {
		if (registered.includes(m[0]) || PACKAGE_NAMES.has(m[0]) || coveredByDead(m[0])) continue;
		strays.set(m[0], (strays.get(m[0]) ?? 0) + 1);
	}
}
eq("§5b 活代码里没有任何「注册名 / ComfyUI 包名 / DEAD 清单」之外的 comfy_* 词元（新死名当场红）", [...strays.entries()].sort(), []);
for (const d of DEAD) {
	for (const token of d.covers) ok(deadPatternCovers(d, token), `§5b DEAD 条目「${d.name.slice(0, 24)}…」的模式确实盖得住样例词元 ${token}（同一枚死名只在 §3 红一次，不在 §5b 重复报）`);
}
ok(!PACKAGE_NAMES.has("comfy_resize"), "§5b comfy_resize 不在包名白名单里 ⇒ 它由那条 allow 为空的 DEAD 条目守着（仓里出现一次就红）");
eq("§5b 那条 allow 为空的 comfy_resize 条目现在确实是零命中（本轮把误叫它的注释改掉了）", occurrences(readLive("tests/verify-description-regression-pins.mjs"), /comfy_resize(?![_A-Za-z0-9])/g), 0);
/* 本套件自身被排除在扫面之外：它自己持有这些名字的模式串。 */
ok(occurrences(readFileSync(join(ROOT, SELF.split("/").join(sep)), "utf8"), /comfy_tts(?![_A-Za-z0-9])/g) > 0, "§5a 本套件自己也写着这些名字（模式串）⇒ 必须把自己排除在扫面外，口径才不自我污染");

/* §5c 现势钉（1.0.0 t7 收口：这条原本是「钉住现状」的观察项）：客户端那张标签表当时只有旧 key、缺现势 key，
   语音轮次因此退回裸工具名。t7 把现势 key 补上了、旧 key 作为历史兼容面有意留着 ⇒ 下面两枚钉改成钉【修好之后】
   的形状：谁把现势 key 删掉、或者把旧 key 一并删掉（那会打掉老会话轮次的标签），这里就红。 */
const clientSrc = readLive("client/index.js");
const labelLine = clientSrc.split("\n").find((l) => l.includes("const GALLERY_TOOL_LABELS")) ?? "";
ok(labelLine.includes("comfy_tts_form:") && labelLine.includes("comfy_tts:"), "§5c 现势（1.0.0 t7 已修）：现势 key comfy_tts_form 已补、旧 key comfy_tts 有意留着（老会话 jsonl 里的记录带的就是旧名）⇒ 语音轮次不再退回裸工具名");
ok(/GALLERY_TOOL_LABELS\[round\.toolName\]\s*\?\?\s*round\.toolName/.test(clientSrc), "§5c 消费面确实是「查不到就退回裸工具名」（所以那格缺 key 不会崩，只是少一个中文标签）");

/* ══════════════════ §6 这套件的口径写进源码注释，别只写在报告里 ══════════════════ */
has("§6 死名兼容面的来源注释仍在（LEGACY_SIDECAR_TOOL 那一段解释了为什么留着旧拼写）", readLive("lib/runtime.js"), "const LEGACY_SIDECAR_TOOL = { tts: \"comfy_tts\" };");
has("§6 KIND_TOOL_NAME 仍是单一来源（工具名不再各处手抄）", readLive("lib/runtime.js"), "Object.entries(KIND_TOOL_NAME)");

console.log(`verify-no-dead-tool-names: ${pass} 条断言，${fails.length} 失败`);
for (const f of fails) console.log("  ✗ " + f);
process.exit(fails.length === 0 ? 0 : 1);
