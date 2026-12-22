#!/usr/bin/env node
/*
verify-prompt-sections.mjs — 0.7.0 (t3) 需求④的结构性那一半：五段系统提示必须真的注册进宿主 prompt。

真机证据（11-17 与 11-25 的 host 日志里每个回合都有这 5 行）：
  dsh-comfyui: system prompt section not registered: cannot get property "systemPrompt" without inject
  dsh-comfyui: parameters prompt section not registered: …（另外三条同形）
插件顶部的 static inject 列表 = ["llm","attachments","tools"]，不含 systemPrompt；cordis 只把
static inject 声明过的根服务挂到 ctx 上，所以 0.6.x 那五处 `ctx.systemPrompt.section(...)` 全部抛错、
被各自的 try/catch 吞掉 —— 五段纪律（含「不许搬运产物/参考图」这一整族）一次都没进过模型 prompt。
这正是需求④「模型提交参考图前仍先把图片复制进工作区」顽固复发的结构性原因：不是措辞不对，是模型
从来没读到措辞。

契约面（本套件钉的，按 0.7.0 t3 契约的 1-4 点）：
  1. 注册形状：迟到注入恰一处 —— ctx.inject(["systemPrompt"], (scope) => registerPromptSections(scope))；
     五段全在注入回来的 scope 上注册、order 仍锚在 DELIVERABLE_FILE_REFERENCES、name 一字不改
     （comfyui:assets / comfyui:parameters / comfyui-workflow-skills / comfyui-workflows /
     comfyui-zh-passthrough）、三段动态 text 仍是函数；0.8.1 需求① 改了这三段的内容来源：注册时它们
     恒空（text: () => ""），真清单改由 comfy_inspect 门在宿主 assemble 时按 agent 填回（index.js 的
     createPromptCatalogueGate + 本目录 verify-inspect-gate.mjs）；本套件因此钉「注册形状 + 注册时恒空」
     这一半，清单真伪由那份套件钉。
     index.js 里不许再出现任何裸的 ctx.systemPrompt 取根服务；static inject 列表不许加 systemPrompt
     （加了会让缺该服务的宿主整插件激活失败）。宿主没有 inject 机制时只剩一行 warn（点名五段），
     不再刷 5 条错误。
  2. 参考图硬纪律进 comfyui:assets 段（且该段仍保留既有产物禁令与 read_image / 资产侧栏两条正当出口）。
  3. 同一句英文纪律出现在四个生成类工具各自的 description 里（逐字相同，出现次数 = 4）。
  4. comfy_edit 回执尾部那条中文短句（受 GALLERY CONTRACT 约束，逐字节形态由
     verify-asset-copy-discipline / verify-edit-retry-note 钉，这里只钉它存在于 EDIT_RETRY_NOTE 尾）。

手法沿用本目录既有套件：读真源码做静态断言，再把 registerPromptSections 的函数体整段切出来求值，
用桩 scope 检查「注册到宿主上的 payload 本身」（name / order / text / interpolate）—— 静态文案断言
只能证明源码里有这句话，桩求值证明的是模型真的会拿到它。离线：零网络、零子进程、零写盘。
*/

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EDIT_RETRY_NOTE } from "../index.js";

const ROOT = join(import.meta.dirname, "..");
const IDX_SRC = readFileSync(join(ROOT, "index.js"), "utf8");

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const includes = (haystack, needle, what) => ok(typeof haystack === "string" && haystack.includes(needle), `${what}（缺片段 ${JSON.stringify(needle)}）`);
const countOf = (haystack, needle) => (haystack.split(needle).length - 1);

/* ═══════════════════ 1. static inject 列表不加 systemPrompt ═══════════════════ */

/* 迟到注入的对立面就是把 systemPrompt 加进 static inject：cordis README 明说声明过的服务取不到
   会让整插件激活失败，那样五段没了、工具也没了。这条 pin 是防「图省事走 static」的闸门。 */
ok(IDX_SRC.includes(`export const inject = ["llm", "attachments", "tools"];`), "static inject 列表仍是 llm/attachments/tools 三项（0.6.x 原样）");
const injectLine = (IDX_SRC.match(/export const inject = \[[^\]]*\];/) ?? [""])[0];
eq(injectLine.includes("systemPrompt"), false, "systemPrompt 不在 static inject 里：它只能迟到注入，否则缺该服务的宿主整插件起不来");

/* ═══════════════════ 2. 注册形状：迟到注入 + 五段挂在 scope 上 ═══════════════════ */

eq(countOf(IDX_SRC, `ctx.inject(["systemPrompt"], (scope) => registerPromptSections(scope))`), 1, "systemPrompt 走 ctx.inject 迟到注入，注册点恰一处（宿主到达那一刻才注册）");
eq(countOf(IDX_SRC, "typeof ctx.inject === \"function\""), 1, "inject 机制本身有一道 typeof 守卫（本文件里只此一处判断）");
eq(countOf(IDX_SRC, "scope.systemPrompt.section({"), 5, "五段系统提示全部经注入的 scope 注册");
eq(countOf(IDX_SRC, `order: scope.systemPrompt.getSectionOrder("DELIVERABLE_FILE_REFERENCES"),`), 5, "五段仍锚在 DELIVERABLE_FILE_REFERENCES 的 order 上（段族位置不动）");
eq(countOf(IDX_SRC, "ctx.systemPrompt."), 0, "index.js 里零处裸取 ctx.systemPrompt 根服务（那正是静默失败的形状，11-17/11-25 日志就是它）");
eq(countOf(IDX_SRC, "ctx.ctx.systemPrompt"), 0, "没有 ctx.ctx.systemPrompt 这种字符串替换事故");

/* else 分支：宿主没有 inject 机制时「只留一行」，且那一行点名是哪五段没注册。 */
const NO_INJECT_WARN = "本宿主没有 ctx.inject";
eq(countOf(IDX_SRC, NO_INJECT_WARN), 1, "没有 inject 机制的宿主只有一条 warn（不再刷 5 条 not registered）");
const warnLine = (IDX_SRC.match(/console\.warn\("[^"]*本宿主没有 ctx\.inject[^"]*"\);/) ?? [""])[0];
for (const name of ["comfyui:assets", "comfyui:parameters", "comfyui-workflow-skills", "comfyui-workflows", "comfyui-zh-passthrough"]) {
	includes(warnLine, name, `那一行 warn 点名了 ${name}：用户/维护者一眼能看到模型这轮看不到哪些纪律`);
}

/* 五段 name 与 warn 文案（warn 文案是别的套件的切片锚点，一字都不许改）。 */
const FN_HEAD = "\tfunction registerPromptSections(scope) {";
const FN_START = IDX_SRC.indexOf(FN_HEAD);
ok(FN_START >= 0, "五段注册收在一个具名函数里（inject 回调只负责把 scope 交给它，形状可被套件钉死）");
const FN_TAIL_MARKER = "\n\t}\n\n\t/* 注册时机交给宿主";
const FN_END = IDX_SRC.indexOf(FN_TAIL_MARKER, FN_START);
ok(FN_START >= 0 && FN_END > FN_START, "registerPromptSections 的收口注释仍在原位（函数体切得出整段 = 求值测得了真实现）");
const FN_SRC = FN_START >= 0 && FN_END > FN_START ? IDX_SRC.slice(FN_START, FN_END + "\n\t}".length) : "";
ok(FN_SRC.startsWith(FN_HEAD) && FN_SRC.endsWith("\n\t}"), "自证：切出来的是完整一个函数（首尾都对齐，不是半截函数体）");
eq(countOf(FN_SRC, "} catch (error) {"), 5, "自证：段内恰五个 try/catch（求值的函数与静态断言的是同一个函数）");
eq(countOf(FN_SRC, "scope.systemPrompt.section({"), 5, "自证：切出的函数含五处注册调用");
/* 切片尾之后紧跟的就是迟到注入调用点 —— 边界钉死，后来人改一处就会让这条红。 */
const AFTER_FN = IDX_SRC.slice(FN_END + "\n\t}".length, FN_END + "\n\t}".length + 800);
ok(/if \(typeof ctx\.inject === "function"\) \{\n\t\tctx\.inject\(\["systemPrompt"\], \(scope\) => registerPromptSections\(scope\)\);/.test(AFTER_FN), "函数收口之后就是迟到注入调用点（切片边界正确，注册函数与注册点挨在一起）");
for (const [needle, what] of [
	[`name: "comfyui:assets",`, "assets 段 name 不动"],
	[`name: "comfyui:parameters",`, "parameters 段 name 不动"],
	[`name: "comfyui-workflow-skills",`, "技能段 name 保持 comfyui-workflow-skills（宿主按 name 排序/去重，改名等于删段）"],
	[`name: "comfyui-workflows",`, "目录段 name 不动"],
	[`name: "comfyui-zh-passthrough",`, "zh 段 name 不动"],
	["system prompt section not registered", "assets 段 warn 文案不动（别的套件的切片锚点）"],
	["parameters prompt section not registered", "parameters 段 warn 文案不动"],
	["workflow-skill prompt section not registered", "技能段 warn 文案不动"],
	["workflow-catalogue prompt section not registered", "目录段 warn 文案不动"],
	["zh-passthrough prompt section not registered", "zh 段 warn 文案不动"],
	/* 0.8.1 需求 2.1: 三段注册时不再自带清单 —— 真机缺陷就是这三段每次 assemble 无条件进 prompt，
	   没 inspect 的会话也照样看到条目名、技能绝对路径和 PASSTHROUGH 行。注册形状不变（name/order/
	   interpolate 都不动），只有 text 换成恒空函数；真清单的生成器搬到 activate 的 catalogueGateTexts，
	   由 comfy_inspect 门在 assemble 时填（下面「门接线」那段单独钉，因为这个循环只钉恰一次的东西）。 */
	/* 三处恒空与门接线的断言在下面「2b」段单独钉 —— 上面这个循环只钉「恰出现一次」的那些 name/warn 文案。 */
]) {
	eq(countOf(FN_SRC, needle), 1, `${what}：${JSON.stringify(needle)}`);
}
/* ═══════════ 2b. 0.8.1 需求 2.1: 注册处三段恒空，真清单挂在 comfy_inspect 门上 ═══════════ */

/* 缺陷形状（0.8.1 勘探日志）：这三段每次 assemble 无条件把清单交给模型 —— 一次 comfy_inspect 都没调过
   的会话里，模型照样看到全部条目名、每条技能文件的绝对路径和六行 PASSTHROUGH 声明。修法是把「有什么」
   搬进 comfy_inspect 的返回，注册处只留恒空壳（不是删段：name/order/interpolate/失败 warn 全部原样）。
   这里钉注册处的恒空形态与门接线；行为侧（门开没开、填得对不对、能否撤销、装不上监听器时会不会泄漏）
   由 tests/verify-inspect-gate.mjs 直接驱动真工厂跑桩 agent 钉。 */
eq(countOf(FN_SRC, `text: () => "",`), 3, "注册处三段动态 text 都是恒空函数（门没开就不该有任何清单）");
for (const gone of ["text: () => workflowSkillsSection(wfStore)", "text: () => workflowsCatalogSection(wfStore, config)", "text: () => passthroughZhSection(settings, (kind) => candidatesFor(wfStore, kind))"]) {
	eq(countOf(FN_SRC, gone), 0, `注册处不再直接调清单生成器（那正是常驻泄漏的形状）：${JSON.stringify(gone)}`);
}
includes(IDX_SRC, "export function createPromptCatalogueGate(", "门的实现在 index.js 里并导出（可被套件直接驱动，不是只在 activate 内联）");
includes(IDX_SRC, "export const COMFY_CATALOGUE_SECTIONS", "三段名字导出成一份常量（门按这份名单填，注册处与门不会各写一套名字）");
for (const [needle, what] of [
	["catalogueGateTexts", "真清单的三个生成器搬进 activate 里的一份 texts 表（注册处与门共用同一份生成器）"],
	["createPromptCatalogueGate({", "activate 里真的建了门实例"],
	["catalogueGate.armAgent(", "agent 进门时登记（与工具可见性同一个 agent/created 时机）"],
	["catalogueGate.releaseOnInspect(", "comfy_inspect 成功后才开门"],
	["catalogueGate.forgetAgent(", "agent 销毁时撤监听器并清账（不泄漏）"],
	[`"system-prompt/assemble"`, "门订阅的是宿主每次 assemble 的那条 hook（效果在下一轮，与工具清单同一时序）"],
]) {
	ok(IDX_SRC.includes(needle), `${what}：缺 ${JSON.stringify(needle)}`);
}
/* 三个生成器调用本身仍在 index.js 里，且各只有一处 —— 它们只是从注册处搬到了门的 texts 表，
   参数链（wfStore / config / settings + 候选查询函数）一个都没少，面板 ↑/↓ 与勾选因此照旧免重载。 */
for (const [needle, what] of [
	["workflowSkillsSection(wfStore)", "技能清单生成器仍读模块级 wfStore 本体"],
	["workflowsCatalogSection(wfStore, config)", "目录生成器仍同时拿 wfStore 与 apply(ctx, config) 的 config"],
	["passthroughZhSection(settings, (kind) => candidatesFor(wfStore, kind, { includeDev: false }))", "zh 段仍把 settings 与候选查询函数交给同一个生成器（旗标与面板顺序都是现读，且过滤开发通道条目）"],
]) {
	eq(countOf(IDX_SRC, needle), 1, `${what}：恰一处，且不是复制出的第二份路径`);
}

const nameOrder = ["comfyui:assets", "comfyui:parameters", "comfyui-workflow-skills", "comfyui-workflows", "comfyui-zh-passthrough"].map((n) => FN_SRC.indexOf(`name: "${n}",`));
ok(nameOrder.every((at) => at >= 0) && nameOrder.every((at, i) => i === 0 || at > nameOrder[i - 1]), "五段注册顺序不变（assets → parameters → skills → workflows → zh）");
eq(countOf(FN_SRC, "interpolate: false"), 3, "三段动态 text 仍带 interpolate:false（工作流名/面板文本是字面量，不插值）");

/* ═══════════════════ 3. 求值桩件：注册到宿主上的 payload 本身 ═══════════════════ */

const REF_EN_SENTENCE =
	"Reference images are inputs, not workspace chores: pass the absolute path exactly as the user gave it (a tray file or a chat attachment counts) straight into this tool — the plugin uploads that file itself; never copy, move, rename or re-encode it into the session workspace or a temp directory first.";

function buildSections({ sectionThrows = null } = {}) {
	const attempts = [];
	const registered = [];
	const anchors = [];
	const warns = [];
	let orderSeq = 40;
	const scope = {
		systemPrompt: {
			section: (spec) => {
				attempts.push(spec?.name ?? "(无名)");
				if (typeof sectionThrows === "function" && sectionThrows(spec?.name, attempts.length)) throw new Error(`宿主拒绝注册 ${spec?.name}`);
				registered.push(spec);
			},
			getSectionOrder: (anchor) => {
				anchors.push(anchor);
				orderSeq += 1;
				return orderSeq;
			},
		},
	};
	/* 桩：动态段的四个 builder 与两个模块级 store 全部替身，只验「thunk 是否被原样交给宿主」。 */
	const stubWfStore = { __stub: "wfStore" };
	const stubSettings = { __stub: "settings" };
	const stubConfig = { outputDir: join(ROOT, "out") };
	const calls = { skills: 0, catalogue: 0, zh: 0, candidates: [] };
	const fn = new Function(
		"config",
		"wfStore",
		"settings",
		"console",
		"workflowSkillsSection",
		"workflowsCatalogSection",
		"passthroughZhSection",
		"candidatesFor",
		`${FN_SRC}\nreturn registerPromptSections;`,
	)(
		stubConfig,
		stubWfStore,
		stubSettings,
		{ warn: (msg) => warns.push(String(msg)) },
		(store) => {
			calls.skills += 1;
			ok(store === stubWfStore, "技能段 thunk 拿到的是模块级 wfStore 本体（store 没被换成快照或副本）");
			return "SKILL-SECTION";
		},
		(store, config) => {
			calls.catalogue += 1;
			ok(store === stubWfStore && config === stubConfig, "目录段 thunk 同时拿到 wfStore 与 apply(ctx, config) 的 config（面板/会话参数没丢）");
			return "CATALOGUE-SECTION";
		},
		(settings, kindFn) => {
			calls.zh += 1;
			ok(settings === stubSettings && typeof kindFn === "function", "zh 段 thunk 拿到 settings 本体 + 候选查询函数（旗标与 store 顺序都是现读）");
			calls.candidates.push(kindFn);
			return "ZH-SECTION";
		},
		(store, kind) => {
			calls.candidates.push(kind);
			return ["candidate"];
		},
	);
	fn(scope);
	return { attempts, registered, anchors, warns, calls };
}

{
	const run = buildSections();
	eq(run.attempts.length, 5, "健康宿主：五段全部尝试注册，一次不落（此前 0 段能到宿主）");
	eqJson(run.registered.map((s) => s.name), ["comfyui:assets", "comfyui:parameters", "comfyui-workflow-skills", "comfyui-workflows", "comfyui-zh-passthrough"], "注册到宿主的 name 逐字不变");
	eqJson(run.anchors, Array(5).fill("DELIVERABLE_FILE_REFERENCES"), "五段都问 DELIVERABLE_FILE_REFERENCES 的 order（跟交付/画廊纪律同段族，位置没挪）");
	eq(new Set(run.registered.map((s) => s.order)).size, 5, "五段各自取到自己的 order（不是硬编码同一个数，宿主重排时仍能落位）");
	eqJson(run.registered.map((s) => s.interpolate), [undefined, undefined, false, false, false], "只有三段动态 text 带 interpolate:false，两段静态 text 不带（0.6.x 语义不动）");
	eqJson(run.registered.map((s) => typeof s.text), ["string", "string", "function", "function", "function"], "动态 text 交给宿主的仍是函数（宿主每次 assemble 重新求值）");
	eq(run.calls.skills + run.calls.catalogue + run.calls.zh, 0, "注册时不求值动态段（thunk 不在这里跑，store 读取仍归宿主的 assemble 时刻）");

	const assetsText = run.registered[0].text;
	ok(typeof assetsText === "string" && assetsText.length > 400, "comfyui:assets 段的文本真的交给了宿主（不是空壳）");
	includes(assetsText, "Files generated by the dsh-comfyui tools are auto-delivered", "既有交付纪律仍在模型可见的第一句");
	includes(assetsText, "Do NOT copy, move, rename, export or re-save those artifacts", "既有产物禁令仍在模型可见的 payload 里");
	includes(assetsText, "just read_image the absolute path the comfy_* tool result already gives you", "正当出口一：read_image 直读绝对路径仍在 payload 里");
	includes(assetsText, "tell them to save it from the ComfyUI 资产 sidebar", "正当出口二：请用户从资产侧边栏另存仍在 payload 里");
	includes(assetsText, "The same rule runs on the input side", "0.7.0 新增的输入侧（参考图）禁令真的进了模型 payload");
	includes(assetsText, "a tray file, a chat attachment, or a path written in their message", "参考图三种来源都点名（托盘 / 附件 / 消息里的路径）");
	includes(assetsText, "goes to the comfy_* tool exactly as given, as its absolute path", "要求的动作在 payload 里：按原路径直接交给 comfy_* 工具");
	includes(assetsText, "never copy, move, rename or re-encode it into the session workspace or any temp directory", "禁止的四种动作在 payload 里");
	eq(countOf(assetsText, "Do NOT copy"), 1, "payload 里产物禁令仍只有一份措辞（新句是追加，不是重复）");
	includes(run.registered[1].text, "ComfyUI parameter discipline: for the comfy_* tools", "parameters 段的静态文本原样交给宿主");

	/* 动态三段：0.8.1 需求 2.1 起，注册给宿主的 thunk 恒空 —— 清单内容由门在 assemble 时填。
	   这条钉的是「定义级 fail-closed」：就算门那一层整体没跑（宿主没有 agent/created、工厂抛错……），
	   模型最多看不到清单，绝不会看到清单的一半或旧的一份。 */
	const thunks = run.registered.slice(2).map((s) => s.text);
	eqJson(thunks.map((t) => t()), ["", "", ""], "三段 thunk 求值就是空串：注册给宿主的形态本身不带任何清单");
	eq(run.calls.skills + run.calls.catalogue + run.calls.zh, 0, "注册和 thunk 求值都不触发清单生成器（生成只在门开后的 assemble 里发生）");
	ok(thunks.every((t) => typeof t === "function"), "三段仍是函数形态（宿主每次 assemble 重新求值，门才有填进去的机会）");
	ok(run.registered.slice(2).every((s) => s.interpolate === false), "三段仍带 interpolate:false（工作流名/技能路径是字面量，不插值）");
	eq(run.warns.length, 0, "健康宿主下静默成功：一行 warn 都不刷（0.6.x 每轮刷 5 行的噪声这次从根上消失）");
}

{
	/* 单段失败不塌全段：旧宿主可能有 systemPrompt 却没有 getSectionOrder。 */
	const run = buildSections({ sectionThrows: (name) => name === "comfyui-workflow-skills" });
	eq(run.attempts.length, 5, "某一段抛错后，其余四段仍被尝试（每段各留一个 try/catch 的用意）");
	eqJson(run.registered.map((s) => s.name), ["comfyui:assets", "comfyui:parameters", "comfyui-workflows", "comfyui-zh-passthrough"], "只有那一段消失，其余四段照常注册进宿主");
	eq(run.warns.length, 1, "一段失败只 warn 一行（不是一串连锁错误）");
	includes(run.warns[0], "workflow-skill prompt section not registered", "warn 点名是哪一段（维护者一眼定位，别的段不受牵连）");
}

{
	/* 五段全被拒时正好五条 warn，且各点名自己的段名 —— 与「宿主缺 inject 只留一行」是两种不同故障。 */
	const run = buildSections({ sectionThrows: () => true });
	eq(run.warns.length, 5, "宿主对五段全抛错时才刷 5 行（此时服务已到达，逐段点名才有意义）");
	for (const id of ["system prompt section not registered", "parameters prompt section not registered", "workflow-skill prompt section not registered", "workflow-catalogue prompt section not registered", "zh-passthrough prompt section not registered"]) {
		eq(run.warns.filter((w) => w.includes(id)).length, 1, `warn 里 ${id} 恰出现一次（段名不重复也不缺席）`);
	}
}

/* ═══════════════════ 4. 纪律文本的三处落点（模型可见面）═══════════════════ */

eq(countOf(IDX_SRC, REF_EN_SENTENCE), 4, "四个生成类工具（generate/edit/outpaint/video）的 description 各含同一句参考图纪律，逐字相同");
eq(IDX_SRC.includes(REF_EN_SENTENCE) && countOf(IDX_SRC, REF_EN_SENTENCE) === 4, true, "四句是同一句（一处漂移这条断言就红，不靠肉眼比对）");
includes(EDIT_RETRY_NOTE, "参考图同理：用户给的绝对路径原样传进工具就够了（插件自己上传），别先把参考图复制进会话目录再传。", "comfy_edit 回执尾部那条中文短句挂在 EDIT_RETRY_NOTE 真值上（不是只在源码里出现一次）");
eq(countOf(EDIT_RETRY_NOTE, "参考图同理"), 1, "回执里的参考图短句只有一份措辞");
eq(countOf(EDIT_RETRY_NOTE, "Saved:"), 0, "回执短句不引入 \"Saved:\" 锚点（GALLERY CONTRACT 的另一半由 verify-asset-copy-discipline 全量钉）");
eq(EDIT_RETRY_NOTE.includes("/") || EDIT_RETRY_NOTE.includes("\\"), false, "回执整条不含路径分隔符（含新加的短句：伪产物条目会让画廊掉格）");
eq(EDIT_RETRY_NOTE.includes("\n"), false, "回执整条单行（新短句没有开新行）");

/* 系统段的输入侧句子在 index.js 里只有一份（第四点：文案单点，不与工具描述互相抄）。 */
eq(countOf(IDX_SRC, "The same rule runs on the input side"), 1, "输入侧禁令在 index.js 里只有一份出处（系统段一处；工具描述用的是各自的同一句）");

console.log(`verify-prompt-sections: ${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
console.log("ALL PASS");
