#!/usr/bin/env node
/* tmp/verify-rebuilt-taskc-index.mjs — 重建的历史审计套件 4/4(taskc-index)
 *
 * 覆盖(按 t2 契约):comfyui-zh-passthrough 的逐条目 section 文本、passthroughZhNote 的条目门与 kind 门、
 * note 落在 drawSummary 的第 3 行散文区、交付纪律行存在、comfyui-workflows 目录段的 ★ 语义。
 * 与历史版本的偏移(captain 2026-11-18 裁定,store-only 重构已落地):不再断言 yaml 条目 / profileOrder。
 * candidatesFor 的形状随 0.9.8 开发通道轮对齐(captain 2026-12-22 T8 裁定):喂给 systemPrompt 清单的那几处
 * 必须显式写 { includeDev: false }(开发通道条目不进清单),只有一条「可执行错误点名可用扩图条目」的诊断
 * 名单按通道口径留 2 参 —— 守卫在下面的「store-only 守卫」与「签名守卫」两段,语义没放宽,只是形状跟着搬家。
 * ↑/↓ 用 save({order}) 与 updateMeta(name,{order}) 复刻面板路由
 * lib/routes/workflows.js:237 的 (index + 1) * ORDER_STEP。
 * 全部断言打在真实现上:真 createWorkflowStore(mkdtemp) + 真 candidatesFor + 真 createSettingsStore +
 * 真 workflowsCatalogSection / passthroughZhSection / passthroughZhNote / drawSummary。
 * 文本形态一律切源码(切片自证),绝不手抄副本。本套件只读写 mkdtemp 临时目录,零源文件改动。
 */
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkflowStore, WORKFLOW_KINDS, KIND_TOOL_NAME, ORDER_STEP } from "../lib/workflows.js";
import { candidatesFor, pickWorkflow, tagsHit, tokensOf } from "../lib/pick.js";
import { createSettingsStore } from "../lib/settings.js";
import { workflowsCatalogSection, passthroughZhSection, passthroughZhNote, drawSummary } from "../index.js";
/* t11(F-37):回执注记的文案由 runtime 生成，而标记由 pick 生成 —— 这里跑的是真链条(真 pickWorkflow → 真 pickTagNote)，
   不是手抄一份句子。drawSummary 那句的落点与 parseSavedPaths 的往返在 tests/verify-rebuilt-gallery-contract.mjs。 */
import { pickTagNote } from "../lib/runtime.js";

let assertions = 0;
const failures = [];
const ok = (cond, label) => {
	assertions++;
	if (!cond) failures.push(label);
};
const eq = (actual, expected, label) => {
	assertions++;
	if (!Object.is(actual, expected)) failures.push(`${label} —— 期望 ${JSON.stringify(expected)},实得 ${JSON.stringify(actual)}`);
};
const eqJson = (actual, expected, label) => {
	assertions++;
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) failures.push(`${label} —— 期望 ${b},实得 ${a}`);
};
/** 切片:两个锚点都含进结果(自证用)。 */
const sliceBetween = (src, start, end, what) => {
	const a = src.indexOf(start);
	if (a === -1) throw new Error(`切片失败:${what} 找不到起点锚 ${JSON.stringify(start)}`);
	const b = src.indexOf(end, a + start.length);
	if (b === -1) throw new Error(`切片失败:${what} 找不到终点锚 ${JSON.stringify(end)}`);
	return src.slice(a, b + end.length);
};
/** 切片:两个锚点都排除(取字面量/模板内部)。 */
const sliceInner = (src, start, end, what) => {
	const a = src.indexOf(start);
	if (a === -1) throw new Error(`切片失败:${what} 找不到起点锚 ${JSON.stringify(start)}`);
	const b = src.indexOf(end, a + start.length);
	if (b === -1) throw new Error(`切片失败:${what} 找不到终点锚 ${JSON.stringify(end)}`);
	return src.slice(a + start.length, b);
};
/** 切片:起点锚含进、终点锚排除(取源码里从某个字面量起点到下一个边界之间的原文)。 */
const sliceThrough = (src, start, endBefore, what) => {
	const a = src.indexOf(start);
	if (a === -1) throw new Error(`切片失败:${what} 找不到起点锚 ${JSON.stringify(start)}`);
	const b = src.indexOf(endBefore, a + start.length);
	if (b === -1) throw new Error(`切片失败:${what} 找不到终点锚 ${JSON.stringify(endBefore)}`);
	return src.slice(a, b);
};

const IDX_SRC = readFileSync(join(import.meta.dirname, "..", "index.js"), "utf8");
const SET_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "settings.js"), "utf8");
const PICK_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "pick.js"), "utf8"); // 签名守卫要读它:显式 includeDev:false 是否承重,取决于导出的默认值
const IDX_NORM = IDX_SRC.replace(/\s+/g, " "); // 源码里长句会折行,散文 needle 一律先压平空白再比
const ROUTE_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "routes", "workflows.js"), "utf8");
const scratchDirs = [];
const freshDir = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
};
const quietLog = { warn() {}, log() {} };

/* ---------- 0. 切片自证:以下所有期望都从当前源码切出来,不是手抄 ---------- */

const CAT_FN = sliceInner(IDX_SRC, "export function workflowsCatalogSection(", "\n}", "workflowsCatalogSection 函数体");
ok(CAT_FN.includes("void configValue;"), "切片自证:目录段函数体里有 void configValue(config 层被显式忽略)");
/* t12(0.6.0 T5 目录段预算):条目取数从这一段函数体里搬进了 catalogPreparedCandidates —— 预算档位
   要对同一批候选渲染多次,store 索引只能读一次。断言的是同一件事的另一半:目录段整块(公开入口 +
   候选准备 + 渲染 + 预算判定)里 candidatesFor 走的是 store-only 口径 —— 0.9.8 开发通道轮之后那个口径
   的形状是三参、显式 { includeDev: false }(更早是两参),且整块只有一个调用点。
   本文件本来就写过这种"调用点搬家就跟着搬断言"的先例(见文件头),所以这里跟着搬家而不是放松:
   显式 false + 唯一调用点 + 出口同源,三条一起钉 —— 开发通道条目不进目录文本,这条在 0.9.8 之后仍然成立。 */
const CAT_REGION = sliceInner(IDX_SRC, "export function workflowsCatalogSection(", "export function passthroughZhSection(", "目录段整块(入口 + 候选准备 + 渲染 + 预算判定)");
ok(CAT_REGION.includes("candidatesFor(store, kind, { includeDev: false })"), "切片自证:目录段仍是 store-only 口径 —— candidatesFor(store, kind, { includeDev: false })(开发通道条目不进目录文本)");
eq((CAT_REGION.match(/candidatesFor\(/g) ?? []).length, 1, "切片自证:目录段整块只有一个 candidatesFor 调用点(预算阶梯按同一批候选渲染,不会把索引读五遍)");
ok(CAT_FN.includes("return catalogBudgetResult(store).text;"), "切片自证:目录段出口就是预算判定那一块(渲染与判定同源,不存在第二份目录文本)");
const CAT_BODY = CAT_FN.slice(CAT_FN.indexOf(") {") + 3);
ok(CAT_FN.startsWith("store = wfStore"), "切片自证:目录段的真实 store 只出现在默认参数上(可注入的形态)");
eq(CAT_BODY.includes("wfStore"), false, "切片自证:目录段函数体(签名之外)不引用闭包 store,只吃入参");
eq(CAT_FN.includes("profile"), false, "切片自证:目录段里没有任何 profile/yaml 残留");

const ZH_FN = sliceInner(IDX_SRC, "export function passthroughZhSection(", "\n}", "passthroughZhSection 函数体");
ok(ZH_FN.includes("entriesFor(kind)"), "切片自证:zh section 的条目来自 entriesFor(kind) 注入");
eq(ZH_FN.includes("wfStore"), false, "切片自证:zh section 函数体不引用真实 store(逐条目由调用方喂)");
ok(ZH_FN.includes("resolveEntryFlag("), "切片自证:zh section 走 resolveEntryFlag 逐条目判定");

const NOTE_FN = sliceInner(IDX_SRC, "export function passthroughZhNote(", "\n}", "passthroughZhNote 函数体");
ok(NOTE_FN.includes('if (kind === "" || !PASSTHROUGH_PARAM_BY_KIND[kind]) return "";'), "切片自证:note 的 kind 门(空 kind 与未知 kind 直接返回空串)");
ok(NOTE_FN.includes("if (resolveEntryFlag(settingsStore, workflowName, kind) !== true) return \"\";"), "切片自证:note 的条目门(条目不为 true 直接返回空串)");
const SEAM_FN = sliceInner(IDX_SRC, "function resolveEntryFlag(", "\n}", "resolveEntryFlag 函数体");
ok(SEAM_FN.includes("typeof settingsStore?.resolvePassthroughEntryFlag === \"function\""), "切片自证:resolveEntryFlag 优先用条目级 seam");
ok(SEAM_FN.includes("resolvePassthroughZh()"), "切片自证:resolveEntryFlag 保留旧 seam(resolvePassthroughZh 的 kind 旗标)回退路径");
const FLAG_FN = sliceInner(SET_SRC, "export function entryPassthroughFlag(", "\n}", "entryPassthroughFlag 函数体");
ok(FLAG_FN.includes("[`${kind}PassthroughZh`] === true"), "切片自证:legacy kind 旗标这一层还在（0.8.1 起只在整表缺失/形状不可信时才走到）");

// 目录段文本形态:header / footer / ★ 标记 / 分隔符 / [stored] / tags 片段,全部从源码切
const CAT_HEADER = 'ComfyUI workflow catalogue (' + sliceInner(IDX_SRC, '"ComfyUI workflow catalogue (', '",', "目录段 header 正文");
const CAT_FOOTER = "Selection rule (0.8.1 需求 2.3)" + sliceInner(IDX_SRC, '"Selection rule (0.8.1 需求 2.3)', '",\n', "目录段 footer 正文");
const STAR = sliceInner(IDX_SRC, '{index === 0 ? "', '" :', "★ 标记字面量");
const NOT_STAR = sliceInner(IDX_SRC, '? "★" : "', "\"}${index", "非首位条目的占位空格");
const CAT_JOIN = sliceInner(IDX_SRC, "listed.join(\"", "\")", "目录段条间分隔符");
const STORED_MARK = sliceInner(IDX_SRC, 'candidate.source === "store" ? "', '" :', "[stored] 标记");
const TAGS_WRAP = " (tags: ";
ok(IDX_SRC.includes("` (tags: "), "切片自证:tags 片段在源码里是反引号模板(前导空格 + 「(tags: 」)");
const TAGS_JOIN = sliceInner(IDX_SRC, "candidate.tags.join(\"", "\")", "tags 片段分隔符");
eq(NOT_STAR, " ", "切片自证:非首位条目前有一个占位空格(所以 join 后是「 ·  2.」两个空格)");
eq(STAR, "★", "切片自证:★ 字面量取自源码(不是测试自己写的字符)");
eq(CAT_JOIN, " · ", "切片自证:目录条目间分隔符是源码里的 join");
eq(TAGS_JOIN, ",", "切片自证:tags 用无空格的逗号 join(所以断言里不能出现 (tags: a, b))");
eq(STORED_MARK, " [stored]", "切片自证:[stored] 标记带前导空格");
ok(CAT_HEADER.startsWith("ComfyUI workflow catalogue (★ = "), "切片自证:目录段 header 点名 ★ 的含义");
ok(CAT_FOOTER.includes("the plugin does NOT match your prompt text against these names or tags"), "切片自证:目录 footer 明写插件不做提示词→名字/tag 的匹配（0.8.1 需求 2.3 的删除口径）");

// zh section 文本形态:header + PASSTHROUGH 行模板(三个占位符切成四段)
const ZH_HEADER = "ComfyUI 中文透传" + sliceInner(IDX_SRC, '"ComfyUI 中文透传', '", ...lines]', "zh section header 正文");
const ZH_TPL_PIECES = sliceInner(IDX_SRC, "lines.push(`PASSTHROUGH(entry ", "`);", "PASSTHROUGH 行模板").split("${candidate.name}");
eq(ZH_TPL_PIECES.length, 2, "切片自证:PASSTHROUGH 行模板里条目名占位符恰好一处");
const ZH_TPL_P2 = ZH_TPL_PIECES[1].split("${KIND_TOOL_NAME[kind] ?? `comfy_* (${kind})`}");
eq(ZH_TPL_P2.length, 2, "切片自证:PASSTHROUGH 行模板里工具名占位符恰好一处");
const ZH_TPL_P3 = ZH_TPL_P2[1].split("${param}");
eq(ZH_TPL_P3.length, 2, "切片自证:PASSTHROUGH 行模板里参数名占位符恰好一处");
const zhLine = (name, tool, param) => `PASSTHROUGH(entry ${ZH_TPL_PIECES[0]}${name}${ZH_TPL_P2[0]}${tool}${ZH_TPL_P3[0]}${param}${ZH_TPL_P3[1]}`;
ok(ZH_TPL_P3[1].includes("do not translate"), "切片自证:逐条目行含「不得翻译」措辞(从源码切出)");
ok(ZH_HEADER.includes("zh-passthrough") && ZH_HEADER.includes("entry-level switch"), "切片自证:zh header 是条目级开关的说明(源码原文)");

/* 0.9.0 工具描述审查 · 缺陷 7(t11) 的口径钉:KIND_TOOL_NAME 的值是**直接印给模型的工具名**,三处共用同一段
   插值 —— 技能段 `- <tool>（kind=…）`、目录段 kind 头 `- <tool> (kind=…):`、zh 段 `via <tool>`。上面 :131
   那条切片自证钉的就是 zh 模板里 ${KIND_TOOL_NAME[kind] ?? comfy_* (${kind})} 这段源码原文,
   所以 zh 段**不是**一套独立的历史行格式:它跟目录段复用同一张表,表改了它跟着改,不存在「zh 保留旧名」的口径。
   tts 原来印的是 0.5.0(m02190)就删掉的 `comfy_tts`,而宿主清单里 tts 这一 kind 放出的是只读表单工具
   `comfy_tts_form` ⇒ 模型照目录行/zh 行点名点不到工具,与 comfy_inspect 的可见性说法互相矛盾。这里钉三条:
   表里没有已删除的名字、tts 的值是真名、每个值都能在 index.js 的注册表里找到 `name: "<tool>",`。
   同一口径的墓碑断言在 tests/verify-tts-form.mjs:560 与 tests/verify-rebuilt-a-limits.mjs:204(钉的是注册名,
   与本段互补:那边说「comfy_tts 没被注册」,这边说「映射不许指向它」)。 */
eq(KIND_TOOL_NAME.tts, "comfy_tts_form", "KIND_TOOL_NAME.tts 是真实工具名 comfy_tts_form(缺陷 7)");
eq(Object.values(KIND_TOOL_NAME).includes("comfy_tts"), false, "KIND_TOOL_NAME 里没有任何已删除的 comfy_tts");
for (const [kind, tool] of Object.entries(KIND_TOOL_NAME)) ok(IDX_SRC.includes(`name: "${tool}",`), `KIND_TOOL_NAME.${kind} = ${tool} 在 index.js 里确有注册`);

// note 文本形态
const NOTE_PRE = sliceInner(IDX_SRC, "return ` zh-passthrough: entry \"", "\"=on", "note 前段模板");
eq(NOTE_PRE, "${workflowName}", "切片自证:note 只插值条目名一次(其余是源码散文)");
const NOTE_BODY = sliceInner(IDX_SRC, "\"=on — ", "`;", "note 散文");
const expectedNote = (name) => ` zh-passthrough: entry "${name}"=on — ${NOTE_BODY}`;
ok(NOTE_BODY.includes("keep user Chinese prompt text verbatim"), "切片自证:note 散文点名「逐字保留用户中文」(源码原文)");

// 交付纪律家族 + 注册切面
const DELIVERY = sliceInner(IDX_SRC, 'const delivery = "', '";', "交付纪律行");
ok(DELIVERY.length > 0, "切片自证:交付纪律行从 index.js 切出");
const PRESENT_GUARD = sliceThrough(IDX_SRC, "if (isManaged(abs)) return \"", "\";", "present 工具门");
ok(PRESENT_GUARD.includes("comfy 生成的资产不要用 present 交付"), "切片自证:present 工具的门禁文案在 apply() 里(切自源码)");
const PARAMS_SECTION = sliceBetween(IDX_SRC, 'name: "comfyui:parameters"', "parameters prompt section not registered", "comfyui:parameters 注册块");
ok(PARAMS_SECTION.includes('text: "ComfyUI parameter discipline: for the comfy_* tools'), "切片自证:comfyui:parameters 是静态纪律段(不是 thunk)");
eq(PARAMS_SECTION.includes("interpolate"), false, "切片自证:静态纪律段没有 interpolate(纯静态文本)");
const REG_SKILLS = sliceBetween(IDX_SRC, 'name: "comfyui-workflow-skills"', "workflow-skill prompt section not registered", "技能段注册块");
const REG_WF = sliceBetween(IDX_SRC, 'name: "comfyui-workflows"', "workflow-catalogue prompt section not registered", "目录段注册块");
const REG_ZH = sliceBetween(IDX_SRC, 'name: "comfyui-zh-passthrough"', "zh-passthrough prompt section not registered", "zh 段注册块");
/* 0.8.1 需求 2.1 的改动登记:三段注册的 text 从「真实现 thunk」改成恒空 `text: () => "",`，
   真清单生成器整体搬进 activate 里的 catalogueGateTexts —— 只有 comfy_inspect 成功查过的那个 agent，
   才会在它自己的 system-prompt/assemble 里拿到内容。原来那三条 `text: () => <builder>(...)` 的 needle
   在注册块里已不存在 ⇒ 拆成两半:注册块钉「恒空」，IDX_SRC 全局钉「生成器与参数链一字不动地搬进」。 */
for (const [name, block] of [
	["comfyui-workflow-skills", REG_SKILLS],
	["comfyui-workflows", REG_WF],
	["comfyui-zh-passthrough", REG_ZH],
]) {
	ok(block.includes('text: () => "",'), `注册切面:${name} 的 text 是恒空 thunk(没 inspect 过的 agent 连条目名和技能路径都看不到)`);
	ok(block.includes("interpolate: false,"), `注册切面:${name} 用 interpolate: false(每回合重新求值,不是注册时定稿)`);
	ok(block.includes('getSectionOrder("DELIVERABLE_FILE_REFERENCES")'), `注册切面:${name} 挂在交付引用同一 order 锚点`);
	ok(block.includes("} catch (error)"), `注册切面:${name} 的注册被 try/catch 包住(注册失败不崩插件)`);
	ok(!/text: \(\) => (workflowSkillsSection|workflowsCatalogSection|passthroughZhSection)\(/.test(block), `注册切面:${name} 的注册块里不再直接挂真清单函数(那会让清单常驻 systemPrompt)`);
}
for (const needle of ['"comfyui-workflow-skills": () => workflowSkillsSection(wfStore),', '"comfyui-workflows": () => workflowsCatalogSection(wfStore, config),', '"comfyui-zh-passthrough": () => passthroughZhSection(settings, (kind) => candidatesFor(wfStore, kind, { includeDev: false })),']) {
	ok(IDX_SRC.includes(needle), `门侧自证:真清单生成器搬进 catalogueGateTexts 且参数链一字不动 —— ${needle}`);
}
ok(IDX_SRC.includes("catalogueGate.armAgent(") && IDX_SRC.includes("catalogueGate.releaseOnInspect(") && IDX_SRC.includes("catalogueGate.forgetAgent("), "门侧自证:agent/created 挂监听、comfy_inspect 成功才开门、agent/disposed 清账(与工具可见性同一道门)");
ok(IDX_SRC.includes('ctx.on("system-prompt/assemble"') || IDX_SRC.includes(".on(\"system-prompt/assemble\""), "门侧自证:开门靠订阅 system-prompt/assemble，不是在注册时把清单塞进全局段(那会污染历史)");
ok(IDX_SRC.includes("candidatesFor(wfStore, kind, { includeDev: false })"), "门侧喂给 zh 段的条目仍是 store-only 口径 candidatesFor(wfStore, kind, { includeDev: false })(开发通道条目不进中文透传清单)");
eq((IDX_SRC.match(/profileOrder/g) ?? []).length, 0, "store-only 守卫:index.js 里已无 profileOrder");
/* 0.9.8 开发通道轮(captain 2026-12-22 T8 裁定):调用点形状从两参搬到三参带 options,守卫跟着对齐但不放宽 ——
   清单口径(目录段 + 中文透传)必须显式 includeDev:false;唯一按通道口径留两参的是 index.js:2880 那条
   「认不出外补画板时,可执行错误要点名当前有哪些扩图条目可用」的诊断名单,它喂的是错误文案里的候选名单、
   不是 systemPrompt 清单,带上开发通道条目才是对的(白名单写死,新增调用点不会自动放过)。 */
const CALL_SITES = IDX_SRC.match(/candidatesFor\([^()]*\)/g) ?? [];
const CHANNEL_CALL_SITES = ['candidatesFor(wfStore, "outpaint")'];
eq(CALL_SITES.length, 3, "store-only 守卫:index.js 里的 candidatesFor 调用点就是名单这三处(搬家要显式改守卫,别把调用点写成带嵌套括号让正则失去抓手)");
for (const call of CALL_SITES) {
	if (CHANNEL_CALL_SITES.includes(call)) {
		eq((call.match(/,/g) ?? []).length, 1, `通道口径守卫:诊断名单那一条仍按通道口径留 2 参 —— ${call}`);
		continue;
	}
	eq((call.match(/,/g) ?? []).length, 2, `store-only 守卫:candidatesFor 调用是 3 参带 options —— ${call}`);
	ok(call.includes("includeDev: false"), `store-only 守卫:清单口径必须显式 includeDev:false(缺了就会把开发通道条目读进清单) —— ${call}`);
}
ok(PICK_SRC.includes("export function candidatesFor(wfStore, kind, { includeDev = true } = {})"), "签名守卫:lib/pick.js 的 candidatesFor 默认 includeDev:true —— 上面那些显式 false 才是承重的(默认值翻成 false 就等于清单口径白钉)");
ok(PICK_SRC.includes("if (!includeDev && isDevChannelEntry(wfStore, entry.name)) continue;"), "签名守卫:includeDev 这个开关真在过滤开发通道条目,不是个没人读的装饰参数");
const REORDER_ROUTE = sliceThrough(ROUTE_SRC, "wfStore.updateMeta(name, { order: ", " });", "面板 ↑/↓ 的 order 写法");
eq(REORDER_ROUTE, "wfStore.updateMeta(name, { order: (index + 1) * ORDER_STEP", "切片自证:面板 ↑/↓ 就是按 (index+1)*ORDER_STEP 重写 order");

/* ---------- 1. 目录段:真 store + 真 candidatesFor + ★ 语义 ---------- */

const wfDir = freshDir("comfyui-idx-wf-");
const wfStore = createWorkflowStore(wfDir, { log: quietLog });
const GRAPH = { "1": { class_type: "KSampler", inputs: {} } };
const emptyCatalogue = workflowsCatalogSection(wfStore, {});
eq(emptyCatalogue, "", "空 store → 目录段返回空串(不输出空 header)");

wfStore.save({ name: "gamma", kind: "image", graph: GRAPH, tags: [], order: 1000 });
wfStore.save({ name: "alpha", kind: "image", graph: GRAPH, tags: ["a", "b"], order: 1010 });
wfStore.save({ name: "beta", kind: "image", graph: GRAPH, order: 1020 });
wfStore.save({ name: "editbase", kind: "edit", graph: GRAPH, order: 1000 });
wfStore.save({ name: "sayhi", kind: "tts", graph: GRAPH, order: 1000 });
wfStore.save({ name: "clipmove", kind: "video", graph: GRAPH, order: 1000 });

const cat1 = workflowsCatalogSection(wfStore, {}).split("\n");
eq(cat1[0], CAT_HEADER, "目录段第 1 行是 header(逐字来自源码切片)");
eq(cat1.at(-1), CAT_FOOTER, "目录段最后一行是 OMIT-workflow 指引(逐字来自源码切片)");
const rows = cat1.slice(1, -1);
eqJson(rows.map((r) => r.match(/\(kind=(\w+)\)/)[1]), ["image", "edit", "tts", "video"], "目录段行序 = WORKFLOW_KINDS(image,edit,outpaint,tts,video);没条目的 kind 整行缺席(outpaint 缺席)");
const imageRow = rows.find((r) => r.includes("(kind=image)"));
ok(imageRow.startsWith(`- ${KIND_TOOL_NAME.image} (kind=image): `), "目录段行首是「- <该 kind 的工具名> (kind=image): 」");
ok(imageRow.includes(`${STAR}1. "gamma"`), "★ 落在 order 最小的条目上(第 1 位),且与序号 1 连写");
ok(imageRow.includes(`${CAT_JOIN}${NOT_STAR}2. "alpha"`), "第 2 位按 order 是 alpha(1010)");
ok(imageRow.includes(`${CAT_JOIN}${NOT_STAR}3. "beta"`), "第 3 位是 beta(1020)");
eq((imageRow.match(/★/g) ?? []).length, 1, "同一 kind 行里只有一枚 ★(★ 只标自动默认,不是每条都标)");
ok(!imageRow.includes(`${STAR}2.`) && !imageRow.includes(`${STAR}3.`), "★ 不会挂在第 2/3 位");
ok(imageRow.includes(`${TAGS_WRAP}a${TAGS_JOIN}b)`), "tags 片段是源码切出来的「 (tags: a,b)」(逗号后无空格)");
ok(!imageRow.includes("(tags: a, b)"), "目录段不出现带空格的 tags 写法(与 join(\",\") 一致)");
eq((cat1.join("\n").match(/\[stored\]/g) ?? []).length, 6, "六个 store 条目各带一次 [stored](没有 profile/yaml 来源行)");
// 同名 order 打平时按名字排序(lib/workflows.js 的比较器是 order 相同则比 name)
wfStore.save({ name: "aime1", kind: "image", graph: GRAPH, order: 1020 });
const row2 = workflowsCatalogSection(wfStore, {}).split("\n").find((r) => r.includes("(kind=image)"));
ok(row2.indexOf('"aime1"') < row2.indexOf('"beta"'), "order 打平(同为 1020)时按 name 排:aime1 在 beta 前");
wfStore.updateMeta("aime1", { order: 900 });
const row3 = workflowsCatalogSection(wfStore, {}).split("\n").find((r) => r.includes("(kind=image)"));
ok(row3.includes(`${STAR}1. "aime1"`), "改 order 后 ★ 立刻跟着走:order 900 的 aime1 成为该 kind 的自动默认");
eq(row3.includes(`${STAR}1. "gamma"`), false, "★ 不留在旧的位置上(★ 语义 = 当前第 1 位,不是注册顺序)");

/* ---------- 2. ↑/↓ 语义:复刻面板路由的 order 写法,目录段与 zh 段跟着走 ---------- */

const panelOrderWrite = (names) => names.map((name, index) => wfStore.updateMeta(name, { order: (index + 1) * ORDER_STEP }));
panelOrderWrite(["beta", "gamma", "alpha", "aime1"]);
const imageNames = candidatesFor(wfStore, "image").map((c) => c.name);
eqJson(wfStore.list().filter((m) => m.kind === "image").map((m) => [m.name, m.order]).sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])), [["beta", 10], ["gamma", 20], ["alpha", 30], ["aime1", 40]], "↑/↓ 后存下来的 order 就是 (index+1)*ORDER_STEP");
const rowAfter = workflowsCatalogSection(wfStore, {}).split("\n").find((r) => r.includes("(kind=image)"));
ok(rowAfter.includes(`${STAR}1. "beta"`), "面板重写 order 后,目录段的 ★ 跟着移到新的首位 beta");
eqJson(candidatesFor(wfStore, "image").map((c) => c.name), imageNames, "candidatesFor(store,kind) 与目录段用同一份数据(不是各自排序)");
const rowOrder = [...rowAfter.matchAll(/(\d)\. "([^"]+)"/g)].map((m) => `${m[1]}:${m[2]}`);
eqJson(rowOrder, ["1:beta", "2:gamma", "3:alpha", "4:aime1"], "目录段条目序列就是用户排的序(★ 之后序号连续 1..n)");

/* ---------- 3. zh 逐条目 section:真 settings store + 真 store 条目 ---------- */

const setDir = freshDir("comfyui-idx-set-");
writeFileSync(join(setDir, "settings.json"), JSON.stringify({
	imagePassthroughZh: true, // legacy kind 旗标：0.8.1 起整表存在时它不再点亮没有 map 行的条目（beta/aime1 就是这一格）
	passthroughZh: { gamma: false, alpha: true, editbase: true, clipmove: true, sayhi: true }, // map 的 false 行显式压过 legacy true
}), "utf8");
const settingsStore = createSettingsStore(setDir, { log: quietLog });
const entriesFor = (kind) => candidatesFor(wfStore, kind);
const zhLines = passthroughZhSection(settingsStore, entriesFor).split("\n");
eq(zhLines[0], ZH_HEADER, "zh section 第 1 行是 header(逐字来自源码切片)");
const body = zhLines.slice(1);
eqJson(body.map((l) => l.match(/entry "([^"]+)" via (\w+)/).slice(1)), [
	["alpha", "comfy_generate"],
	["editbase", "comfy_edit"],
	["clipmove", "comfy_video"],
	["sayhi", "comfy_tts_form"],
], "逐条目行点名条目 + 该 kind 的工具(这一格自 0.9.0 缺陷 7 起 tts = comfy_tts_form);map 的 false 行压住 legacy true(gamma 不出);0.8.1 需求 2.2：没有 map 行的 beta/aime1 也不再被 legacy image 旗标点亮(条目表权威);kind 行序是参数表顺序(video 在 tts 前,与目录段的 WORKFLOW_KINDS 顺序相反)");
ok(body.every((l) => { const m = l.match(/^PASSTHROUGH\(entry "([^"]+)" via (\w+)\)/); const p = l.match(/ as the (\w+) parameter/); return m !== null && p !== null && l === zhLine(m[1], m[2], p[1]); }), true, "zh 段每一行都能被源码模板切片逐字复现(条目名/工具/参数三处插值取自该行自身)");
eq(body.filter((l) => l.includes("gamma")).length, 0, "map 里 false 的条目不出行(条目级开关,不是 kind 级)");
eq(body.filter((l) => l.includes('entry "alpha"')).length, 1, "同一条目只出一行(不会因为 map 缺行而重复)");
eq(body.filter((l) => l.includes('entry "beta"')).length, 0, "0.8.1 需求 2.2：map 里没有 beta 行 ⇒ 整条不出行，legacy imagePassthroughZh=true 不再抬（真机两个 minimax 条目就是这个形状）");
eq(body.filter((l) => l.includes('entry "aime1"')).length, 0, "0.8.1 需求 2.2：同上，aime1 也没有 map 行 ⇒ 不出行");
ok(body.includes(zhLine("alpha", "comfy_generate", "prompt")), "image 条目整行逐字对齐源码模板切片(param=prompt)");
ok(body.at(-1) === zhLine("sayhi", "comfy_tts_form", "text"), "tts 条目整行逐字对齐源码模板切片(param=text,不是 prompt;via 后面必须是真实工具名 comfy_tts_form —— 缺陷 7)");
eqJson(body.map((l) => l.match(/as the (\w+) parameter/)[1]), ["prompt", "prompt", "prompt", "text"], "只有 tts 用 text 参数,其余 kind 用 prompt");
// 目录段行序 vs zh 段 kind 序:两处顺序不同是源码事实,钉住以免日后被「顺手统一」改坏
const catTtsIdx = workflowsCatalogSection(wfStore, {}).split("\n").findIndex((r) => r.includes("(kind=tts)"));
const catVideoIdx = workflowsCatalogSection(wfStore, {}).split("\n").findIndex((r) => r.includes("(kind=video)"));
ok(catTtsIdx < catVideoIdx, "目录段 kind 顺序里 tts 在 video 前(WORKFLOW_KINDS)");
ok(body.findIndex((l) => l.includes("comfy_video")) < body.findIndex((l) => l.includes("comfy_tts_form")), "zh 段 kind 顺序里 video 在 tts 前(PASSTHROUGH_PARAM_BY_KIND)——两处顺序不同是既有语义;needle 写全名 comfy_tts_form,免得旧名 comfy_tts 当子串蒙混过关");
// 全关 → 整段空(连 header 都不出)
const offDir = freshDir("comfyui-idx-off-");
writeFileSync(join(offDir, "settings.json"), JSON.stringify({ passthroughZh: { alpha: false, beta: false, editbase: false, clipmove: false, sayhi: false } }), "utf8");
eq(passthroughZhSection(createSettingsStore(offDir, { log: quietLog }), entriesFor), "", "全部条目 off → zh section 返回空串(不输出孤立 header)");
eq(passthroughZhSection(settingsStore), "", "zh section 不自己抓 store:entriesFor 缺省时没有条目 → 空串");
// ↑/↓ 之后 zh 段行内顺序跟着变
panelOrderWrite(["alpha", "beta", "gamma", "aime1"]);
const zhAfter = passthroughZhSection(settingsStore, entriesFor).split("\n").slice(1);
eqJson(zhAfter.map((l) => l.match(/entry "([^"]+)"/)[1]).filter((n) => ["alpha", "beta", "gamma", "aime1"].includes(n)), ["alpha"], "重排后 zh 段里 image 只剩有 map 行的 alpha 一行(beta/gamma/aime1 按 0.8.1 口径都不出行；行序仍跟着 order 走)");

/* ---------- 4. note 的 kind 门 / 条目门 + 在 drawSummary 的第 3 行 ---------- */

eq(passthroughZhNote(settingsStore, "alpha", ""), "", "kind 门:空 kind → 无 note");
eq(passthroughZhNote(settingsStore, "alpha", "nonsense"), "", "kind 门:未知 kind → 无 note(不能凭空给 note)");
eq(passthroughZhNote(settingsStore, "gamma", "image"), "", "条目门:map false 的条目 → 无 note(即便 legacy kind 旗标是 true)");
eq(passthroughZhNote(settingsStore, "sayhi", "tts"), expectedNote("sayhi"), "条目门:map true 的 tts 条目 → note 逐字对齐源码模板");
eq(passthroughZhNote(settingsStore, "beta", "image"), "", "条目门：0.8.1 需求 2.2 —— 整表存在但没有 map 行的条目 ⇒ 无 note（legacy imagePassthroughZh=true 不再抬，回执也不再宣布透传）");
eq(passthroughZhNote({ resolvePassthroughZh: () => ({ outpaintPassthroughZh: true }) }, "whatever", "outpaint"), expectedNote("whatever"), "旧 seam 回退:只有 resolvePassthroughZh 的 store 也能点亮(kind 旗标)");
eq(passthroughZhNote({ resolvePassthroughZh: () => ({ imagePassthroughZh: false }) }, "alpha", "image"), "", "旧 seam 回退:false 不点亮");

const noteReceipt = drawSummary({ workflow: "alpha", kind: "image", files: ["C:/x/a.png"], seeds: [7], draws: 1, attempts: 1, failures: [] }, wfStore, settingsStore);
const nLines = noteReceipt.split("\n");
eq(nLines.length, 3, "note 开着的回执仍是三行(Saved / Seeds / 散文)");
eq(nLines[0], 'ComfyUI workflow "alpha" (image) finished. Saved: C:/x/a.png', "第 1 行不受 note 影响");
eq(nLines[1], "Seeds: 7", "第 2 行仍是 Seeds:");
eq(nLines[2], `${DELIVERY} ${expectedNote("alpha").trimStart()}`, "第 3 行散文区 = 交付纪律行 + note(note 在该行尾部)");
eq((noteReceipt.match(/zh-passthrough/g) ?? []).length, 1, "note 在整段回执里只出现一次(不在 Saved/Seeds 行重复)");
eq(nLines[0].includes("zh-passthrough"), false, "note 不进 Saved: 行");
eq(nLines[1].includes("zh-passthrough"), false, "note 不进 Seeds: 行");
const offReceipt = drawSummary({ workflow: "gamma", kind: "image", files: ["C:/x/a.png"], seeds: [7], draws: 1, attempts: 1, failures: [] }, wfStore, settingsStore);
eq(offReceipt.split("\n")[2], DELIVERY, "条目关着 → 第 3 行只有交付纪律行,没有 note 残留");
eq(offReceipt.includes("zh-passthrough"), false, "条目关着 → 整段回执无 zh-passthrough 痕迹");
const ttsReceipt = drawSummary({ workflow: "sayhi", kind: "tts", files: ["C:/x/a.wav"], seeds: [], draws: 1, attempts: 1, failures: [] }, wfStore, settingsStore);
eq(ttsReceipt.split("\n")[2], `${DELIVERY} ${expectedNote("sayhi").trimStart()}`, "tts 条目开着 → 第 3 行同样带 note");

/* ---------- 5. 交付纪律行本身 ---------- */

eq(cat1.length > 2, true, "目录段多行结构(header + 行 + footer)");
eq((noteReceipt.match(new RegExp(DELIVERY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "g") ?? []).length, 1, "交付纪律行在回执里恰好出现一次(第 3 行)");
ok(IDX_SRC.includes('name: "comfyui:parameters"'), "交付纪律家族:静态 comfyui:parameters 段在 apply() 里注册");
eq((IDX_SRC.match(/ComfyUI parameter discipline: for the comfy_\* tools/g) ?? []).length, 1, "纪律段正文只有一份(没有被复制成两处)");
ok(IDX_NORM.includes("and the workflow defaults block plus the panel setting apply \u2014 do not retry with another value you picked yourself"), "交付纪律家族:夹逼自纠正句在 index.js 里(index.js:352 的模板,${name} 处插值;套件 A 已按行为断言钉过它拼出来的整句)");
ok(IDX_SRC.includes('comfy 生成的资产不要用 present 交付'), "交付纪律家族:present 工具门文案在 index.js 里");

/* ---------- 6. 选型匹配粒度(t5 → 0.8.1 需求 2.3 改写):tag 档已从选型链整条删除，档位只剩 显式点名 → 名字 → ★ ---------- */

/* 真机取证(captain):同一提示词两次不带 workflow 的 comfy_generate 选了不同条目——session-e12b670e seq24 选了
 * 排第二的 qwen2.1，seq40 选了 ★ krea2-t2i。原因不在 order，而在 tag 命中当时是裸子串:qwen2.1 的 tag「UI」
 * 是 buildings / circuitry / circuit 里的两个字符。0.4.x 用词元边界止血(6a 那段真值表仍在钉它)，0.8.1 把整条
 * 决策路径删掉:未显式点名 workflow 时一律走最小 order 的 ★，提示词文本不参与任何 tag/语义打分。
 * 因此本段现在的形状是:①tagsHit 纯函数本体的词元粒度真值表照旧(6a，函数仍在、只是不再被 pickWorkflow 调用)；
 * ②选择层证明「含 tag 词的 prompt 一张票都拿不到」(6b/6f)；③显式点名与名字档照旧优先(6d)；
 * ④源码侧反过来钉「pickWorkflow 体内不得再出现 tag 匹配」(6c/6f 反向禁令)。
 * 注意:pickWorkflow 返回的对象没有顶层 name(图以 json 内联)，所以每条图放一个可识别的 class_type 来认条目。 */

const pickSrc = readFileSync(join(import.meta.dirname, "..", "lib", "pick.js"), "utf8");
const pickDir = freshDir("comfyui-idx-pick-");
const pickStore = createWorkflowStore(pickDir, { log: quietLog });
const marked = (mark) => ({ "1": { class_type: mark, inputs: {} } });
const pick = (prompt, kind = "image") => JSON.parse(pickWorkflow({}, kind, "", prompt, pickStore).json)["1"].class_type;
// 复刻真机 store 的形状:★ 条目无 tag，被误选的那条 order 更大、tag 里有 2 个字母的「UI」
pickStore.save({ name: "krea2-t2i", kind: "image", graph: marked("KreaSampler"), tags: [], order: 10 });
pickStore.save({ name: "qwen2.1", kind: "image", graph: marked("QwenSampler"), tags: ["UI", "透明通道"], order: 20 });
pickStore.save({ name: "ui-king", kind: "image", graph: marked("KingSampler"), tags: ["ui", "kit"], order: 30 });
pickStore.save({ name: "photo-pro", kind: "image", graph: marked("PhotoSampler"), tags: ["cinematic lighting"], order: 40 });

/* 6a. 词元粒度本身(tokensOf/tagsHit 是导出 seam，行为断言优先，源码只钉不回退的那一条) */

eqJson(tokensOf("neon UI design"), ["neon", "ui", "design"], "tokensOf:英文整词成一个令牌，大小写归一");
eqJson(tokensOf("透明通道"), ["透", "明", "通", "道"], "tokensOf:汉字逐字成令牌(中文没有空格可切，所以中文 tag 只能按出现比)");
eq(tokensOf("cyberpunk buildings and glowing circuitry").includes("ui"), false, "buildings/circuitry 里没有 ui 这个整词 —— 裸子串就是把这两个词当成了命中");
eqJson(tagsHit(["UI", "透明通道"], "cyberpunk buildings and glowing circuitry, neon signage"), [], "回归①(真机 seq24):含 buildings/circuitry 的提示词不再因 tag「UI」命中 qwen2.1");
eqJson(tagsHit(["UI", "透明通道"], "a flat dashboard with UI design"), ["ui"], "回归②:含独立词 UI 的提示词仍然命中(且大小写不敏感，命中记的是归一后的 tag)");
for (const word of ["buildings", "circuitry", "circuit", "suited", "guide", "built"]) {
	eqJson(tagsHit(["UI"], `paint ${word} at dusk`), [], `整词边界:2 字 tag「UI」不再命中「${word}」`);
}
eqJson(tagsHit(["cinematic lighting"], "a cinematic lighting portrait"), ["cinematic lighting"], "多词 tag = 连续令牌序列");
eqJson(tagsHit(["cinematic lighting"], "the lighting is cinematic"), [], "多词 tag 不为散词计分:词都在但顺序反了 → 不命中");
eqJson(tagsHit(["photoreal-v2"], "a photoreal v2 render"), ["photoreal-v2"], "标点两侧同样切令牌:tag「photoreal-v2」命中「photoreal v2」");
eqJson(tagsHit(["透明通道"], "导出带透明通道的 png"), ["透明通道"], "中文 tag 按出现比命中");
eqJson(tagsHit(["透明通道"], "通常的说法"), [], "中文包含不会被相邻词里的同一个字反向误伤(tag 是整串「透明通道」)");
eqJson(tagsHit(["透明通道"], "透明"), ["透明通道"], "提示词只说出短语的一部分也算命中(既有口径，钉住以免静默收紧)");
eqJson(tagsHit(["通"], "这件事很通常"), ["通"], "单汉字 tag 按出现比就是会计分 —— 这是契约要求的中文口径，也因此 标签 不该填单字");
eqJson(tagsHit(["", null, "  "], "anything"), [], "空 tag / 非字符串 tag 不计分也不抛错");

/* 6b. 选择层:0.8.1 需求 2.3 的删除口径 —— 含 tag 词的提示词一张票都拿不到，未点名一律 ★ */

eq(pick("paint a cyberpunk city at dusk"), "KreaSampler", "名字与 tag 词都没命中 → 最小 order 的 ★ 条目");
eq(pick("cyberpunk buildings and glowing circuitry, neon signage at dusk"), "KreaSampler", "真机 seq24 那条 prompt 现在仍选 ★(0.4.x 是靠修 tag 粒度止血，0.8.1 是把整条投票路径拆掉)");
// 下面三条 0.8.1 之前是靠 tag 得分赢的(ui+kit=5 分、并列取 order 小者、长 tag「cinematic lighting」)，
// 现在提示词不再计分，而它们也都不含条目名字词元 ⇒ 全部落回 ★。三条一起就是「tag 档已死」的判别式。
eq(pick("a flat vector ui kit"), "KreaSampler", "旧口径:「ui」+「kit」两个 tag 词赢过 ★(0.8.1 已删)；ui-king 的名字词元(ui-king/king)都不在句子里 → ★");
eq(pick("ui"), "KreaSampler", "旧口径:tag「UI」打平时取 order 小的 qwen2.1(0.8.1 已删)；单说一个 ui 不改选");
eq(pick("a cinematic lighting scene"), "KreaSampler", "旧口径:长 tag「cinematic lighting」计分最高(0.8.1 已删)；prompt 里没有 photo-pro 的名字词元 → ★");
eq(pick("the lighting is cinematic"), "KreaSampler", "词序正反都不再是选票(以前这条是因为词元序列不连续才没得分)");
eq(pick("扁平图标，透明通道导出"), "KreaSampler", "旧口径:中文 tag「透明通道」按出现比给 qwen2.1 计分(0.8.1 已删)；中文提示词同样不参与选型");
eq(pick("qwen 风格，cinematic lighting 画面"), "QwenSampler", "名字档仍在:qwen 是 qwen2.1 的名字词元 → 选它(与 tag 无关，后半句的 cinematic lighting 不再给 photo-pro 加分)");
eq(pick("cyberpunk buildings and glowing circuitry", "image"), "KreaSampler", "最短回归形态:只有 buildings/circuitry 两个词时也不会被「UI」牵走");
// 一整组 bait:大小写、多词 tag、中文 tag、tag 与名字无关的自由描述 —— 全部必须落回 ★。
// 选词讲究:bait 里刻意不含任何条目名字词元 —— 名字档(第 2 档)是 substring 命中，那是既有行为、不在 2.3 的
// 删除范围，单独在下一组钉住（"photoreal" 含住 photo-pro 的词元 photo 就是这种情形）。
for (const bait of ["neon UI design", "a flat vector UI KIT", "cinematic LIGHTING scene", "透明通道", "导出带透明通道的扁平图标", "a flat dashboard icon set", "UI 图标 kit", "vector line-art sticker"]) {
	eq(pick(bait), "KreaSampler", `tag bait「${bait}」不改选型(未点名恒为 ★)`);
	eq(pickWorkflow({}, "image", "", bait, pickStore).pickVia, "default", `tag bait「${bait}」的选型标 pickVia="default"，不是 "tag"`);
}
// 名字档(第 2 档)原样保留:提示词里报出条目名(或其词元)仍是票 —— 2.3 删的是标签打分，不是「用户自己报名字」。
eq(pick("photoreal v2 render"), "PhotoSampler", '名字档不变:"photoreal" 含住 photo-pro 的名字词元 photo → 选它(2026-11-19 定的 substring 口径原样)');
eq(pickWorkflow({}, "image", "", "photoreal v2 render", pickStore).pickVia, "name", "上面这条标 name 档而不是 tag 档(2.3 之后 pickVia 只剩 requested/name/default)");
// 真机那次事故的可复现回归:同一条 prompt 连跑三次必须同一个条目(旧口径下两次跑出不同条目)。
eq(new Set([pick("cyberpunk buildings and glowing circuitry, neon UI design"), pick("cyberpunk buildings and glowing circuitry, neon UI design"), pick("cyberpunk buildings and glowing circuitry, neon UI design")]).size, 1, "同一条提示词重复选型结果恒定(session-e12b670e seq24/seq40 漂移的根因已拆)");

/* 6c. 源码侧:0.8.1 起钉的是「tag 匹配不许再接回选型」，同时 tagsHit 纯函数本体必须还在 */

ok(!pickSrc.includes("tagsHit(candidate.tags"), "pickWorkflow 里对 tagsHit 的调用已整条删除(0.8.1 需求 2.3 的删除口径)");
ok(pickSrc.includes("export function tagsHit(") && pickSrc.includes("export function tokensOf("), "tagsHit/tokensOf 两个纯函数本体仍导出(真值表要跑得动；队长口径:废的是行为，不是把测试删光)");
ok(!/const\s+tagHits\s*=/.test(pickSrc), "tag 打分档的变量不再存在(不许留一段没人调用的打分代码，也不许注释掉当兜底)");
eq(pickSrc.includes("haystack.includes(tag.toLowerCase())"), false, "裸子串 tag 匹配已从源码消失(不许「顺手简化」回去)");
ok(pickSrc.includes("§3-3") && pickSrc.includes("§3-4") && pickSrc.includes("§3-5"), "注释段落号与 SPEC §3 的条目序一致(名字=3、order=5；§3-4 的 tag 档只在历史叙述里出现)");
eq(pickSrc.includes("§3-2"), false, "注释里不再留着上一版偏了一位的小节号(§3-2 是「取该 kind 全部条目」那一步)");
/* 0.8.1 改动:t5 那两条钉的是「注释登记了与 SPEC 的偏离(WAS written as that substring rule / do not
   "restore" this branch to includes())」。tag 分支整段被删后这两句英文注释随代码一起消失，
   于是这里改钉新注释里的同一层禁令(中文写的，理由同源):tag 匹配不许接回选型，接回=把真机事故装回去。
   逐条登记见卡面 output(原文 → 新钉法 → 冲突原因)。 */
ok(pickSrc.includes("这套命中机制早就该舍弃，不稳定也无法判语义") && pickSrc.includes("接回选型 = 把上面那次真机事故装回去，不许"), "注释仍写明 tag 档为什么被整条删除，并明令不许接回(历史事故留在原地，防止「顺手加回去」)");
const SPEC_SRC = readFileSync(join(import.meta.dirname, "..", "SPEC-workflow-tags.md"), "utf8");
const SPEC_TAG = sliceInner(SPEC_SRC, "4. **tag 匹配", "取得分最高", "SPEC §3-4 tag 档");
ok(SPEC_TAG.includes("词元边界，不是子串") && SPEC_TAG.includes("禁止裸 `includes`"), "SPEC §3-4 现在写的是词元边界(0.4.x 修订),与 lib/pick.js 的实现一致——文档不再是那条教人写子串的旧文");
const specRe = (SPEC_TAG.match(/`\/(.+?)\/g`/) ?? [])[1];
ok(typeof specRe === "string", "SPEC 把词元切分的正则原文写进了文档(可核对,不是散文)");
ok(pickSrc.includes(`/${specRe}/g`), "SPEC 文档里的词元正则与 lib/pick.js 的 TOKEN_RE 是同一串(文档与代码不许各定一套规则)");
ok(SPEC_TAG.includes("每个汉字自成词元"), "SPEC 写明汉字自成词元(中文按出现比这半边也在文档里,不再只活在注释里)");

/* 6d. t7:模型语义点名优先 —— 语义相符时点名是模型的活，插件的词元匹配只在模型沉默时兜底。
 *     这两条行为必须在:显式点名绝不被 tag/name 命中覆盖；编出来的名字是报错并列出可用名，
 *     而不是静默退回 ★ —— 否则「点名」就成了看不见的路由，transcript 里的选型不可复现。 */

const pickedByName = (name, prompt, kind = "image") => JSON.parse(pickWorkflow({}, kind, name, prompt, pickStore).json)["1"].class_type;
eq(pickedByName("krea2-t2i", "a flat vector ui kit"), "KreaSampler", "模型显式点名 ★ 条目时,tag 分更高的 ui-king 不得覆盖(点名就是最终决定)");
eq(pickedByName("qwen2.1", "paint a cyberpunk city at dusk"), "QwenSampler", "显式点名不要求词匹配也命中:名字指定了就选它(哪怕 ★ 条目更符合词匹配)");
eq(pickedByName("photo-pro", "扁平图标，透明通道导出"), "PhotoSampler", "显式点名压过中文 tag 命中,不会因「语义不符」被改回(服务端不做二次语义裁判)");
eq(pickedByName("", "a flat vector ui kit"), "KreaSampler", "模型沉默时的兜底链只剩 名字 → ★:ui-king 的名字词元不在句子里，tag 词也不再计分 → ★(0.8.1 之前这里选 ui-king)");
let pickThrew = null;
try {
	pickedByName("krea-2-t2i", "a flat vector ui kit");
} catch (error) {
	pickThrew = error;
}
/* F-9c(t9 复核):下面两条原来把「有没有抛」和「文案内容」写在同一条 ok(...) 里,而紧跟着的第三条
   直接读 pickThrew.message —— 点名纪律一旦回退成「静默退回 ★ 条目」,这里不是红一条具名 FAIL,
   而是 TypeError 崩溃、整套当场中断,后面所有断言都不用跑了。规则:先 assert(err instanceof Error),
   再读 .message。 */
ok(pickThrew instanceof Error, "编造的名字确实抛了 Error(先证有抛,再读文案——F-9c 的崩溃式失败就修在这)");
ok(pickThrew instanceof Error && /no stored workflow named "krea-2-t2i"/.test(pickThrew.message), "编造的名字是报错,而不是静默回退到 ★ 条目(回退会让选型过程在 transcript 里失真)");
ok(pickThrew instanceof Error && pickThrew.message.includes("available:") && pickThrew.message.includes("krea2-t2i:image(stored)") && pickThrew.message.includes("qwen2.1:image(stored)"), "写错名字时错误文案列出可用名字(下一步改得对,不用再猜一轮)");
let kindThrew = null;
try {
	pickedByName("krea2-t2i", "a flat vector ui kit", "edit");
} catch (error) {
	kindThrew = error;
}
ok(kindThrew instanceof Error && /kind=image/.test(kindThrew.message) && kindThrew.message.includes("krea2-t2i:image(stored)"), "点名点到别的 kind 也是报错并列可用名(不是硬塞进本工具)");
ok(pickSrc.includes('if (requestedName !== undefined && requestedName !== "")') && pickSrc.indexOf('if (requestedName !== undefined') < pickSrc.indexOf('mark(picked, "name")') && pickSrc.indexOf('mark(picked, "name")') < pickSrc.indexOf('mark(picked, "default")'), "源码顺序就是保证:显式点名先返回，名字档先于 ★ 档；0.8.1 删掉 tag 档后链条只剩这三档(旧断言钉的是点名先于 tagsHit(，那个调用已不存在)");
ok(pickSrc.includes("available: ${available()}"), "「列出可用名」的错误文案在源码里(不是只在测试断言里成立)");

/* 6e. 目录段的 tags 透出与选型措辞:tags 仍然摊给模型读(0.8.1 起只是元数据，不再是插件的选票) */
const pickCat = workflowsCatalogSection(pickStore, {});
ok(pickCat.includes('"qwen2.1" (tags: UI,透明通道)'), "目录行仍把该条目的 tags 透出来(给模型/人读；插件自己不再拿提示词去比这些标签)");
ok(pickCat.includes('"krea2-t2i"') && !pickCat.includes('"krea2-t2i" (tags'), "无 tag 的条目不渲染空 tags 段(★ 首位就是省略 workflow 时的落点)");
ok(pickCat.includes("does NOT match your prompt text against these names or tags") && pickCat.includes("naming it is the ONLY way to leave the ★ default") && pickCat.includes("a wrong name is refused and lists the available ones"), "目录段 footer:明写插件不做提示词→名字/tag 的匹配、点名是离开 ★ 的唯一出口、不许造名字(与 WORKFLOW_PARAM/参数纪律段同一口径)");
ok(!pickCat.includes("read the tags first"), "目录段不再教「先看 tags 再决定点不点名」——那套启发式按用户要求整条舍弃");

/* 6f. t11(F-37/F-9d) → 0.8.1 需求 2.3:选型标记打在决策点上，但只剩 requested / name / default 三档，
 *     pickTag 这个键整体不再产生（不是置空，是根本不写）。标记可判别、不从错误文案反推；
 *     既有字段形状不许变(消费方:loadWorkflow 的 json 直取路径、runtime 的 state.entry)。 */

const rawPick = (prompt, kind = "image", name = "") => pickWorkflow({}, kind, name, prompt, pickStore);
const baitPick = rawPick("an interface in a UI style with transparency");
eq(baitPick.name, "krea2-t2i", "过去靠 tag 兜底选 qwen2.1 的那条 prompt(独立 UI 词元命中)现在选 ★ —— 0.8.1 的删除口径");
eq(baitPick.pickVia, "default", "它现在只是 ★ 默认，标 pickVia=\"default\"(旧口径这里是 \"tag\")");
ok(!("pickTag" in baitPick), "pickTag 键根本不写(旧口径这里回显作者拼写「UI」)——「没有这个键」就是回执读到的事实");
const hanBait = rawPick("透明通道 导出扁平图标");
eq(hanBait.pickVia, "default", "中文 tag bait 同样只剩 ★ 档(旧口径这里标 tag 档并回显「透明通道」)");
ok(!("pickTag" in hanBait), "中文 bait 也不产出 pickTag 键");
eq(rawPick("透明通道 的 UI 图标").name, "krea2-t2i", "一条目多标签同时命中的取最长那个已无意义:提示词一律不投票 → ★");
eq(rawPick("paint a cyberpunk city at dusk").pickVia, "default", "名字也没命中 → pickVia=\"default\"(★ 默认是用户自己摆的顺序，不需要解释)");
ok(!("pickTag" in rawPick("paint a cyberpunk city at dusk")), "default 档不带 pickTag 键(回执因此不会给 ★ 默认加注记)");
eq(rawPick("用 qwen 画猫").pickVia, "name", "用户在提示词里报出条目名 → pickVia=\"name\"(不算插件替他选的)");
ok(!("pickTag" in rawPick("用 qwen 画猫")), "name 档不带 pickTag 键");
eq(rawPick("a flat vector ui kit", "image", "krea2-t2i").pickVia, "requested", "模型显式点名 → pickVia=\"requested\"，含 tag 词的提示词不能改它(点名就是决定)");
ok(!("pickTag" in rawPick("a flat vector ui kit", "image", "krea2-t2i")), "requested 档不带 pickTag 键");
eqJson(Object.keys(rawPick("paint a cyberpunk city at dusk")).sort(), ["bindings", "defaults", "json", "kind", "name", "order", "pickVia", "settings", "source", "tags"], "default 档字段形状:既有字段一个不少 + pickVia(0.7.2) + settings/tags/order(0.8.1 需求 2.4：storedEntry 必须把条目级 settings 交给 runtime 的 sizeDefaultsOf)；无 pickTag");
eqJson(Object.keys(rawPick("a flat vector ui kit", "image", "krea2-t2i")).sort(), ["bindings", "defaults", "json", "kind", "name", "order", "pickVia", "settings", "source", "tags"], "requested 档字段形状与 default 档完全一致(0.8.1 之前 tag 档还多一个 pickTag，随该档一起消失)");

/* 回执那句话由 lib/runtime.js 的 pickTagNote 生成。0.8.1 起 pickWorkflow 不再产出 tag 档对象 ⇒ 这条注记在
 * 真链条上已不可达。lib/runtime.js 在本卡 out of scope，所以这里两边都钉:①真 pickWorkflow 的全部档位产物
 * 一律不生成注记(把「不可达」钉成行为，接回 tag 档就会红)；②手工对象仍锁住那句话的文案形状与硬禁令
 * (0.8.2 清理这段死代码时要按它判，不能顺手把句子改成带路径的形态)。逐条登记见卡面 output。
 * 顺带记:pickTagNote(null) 会 TypeError(t5 的 F3)——那是这段死代码的健壮性问题，同样归 0.8.2，本卡不改 runtime.js。 */
const handTagPick = { name: "qwen2.1", pickVia: "tag", pickTag: "UI" };
eq(pickTagNote(handTagPick), 'note: workflow "qwen2.1" was picked by tag "UI" — pass `workflow` explicitly to override.', "tag 档回执句的文案形状仍锁住(契约原话:点名才是用户的决定；不用「fallback」这个词)");
for (const [label, obj] of [["default", rawPick("paint a cyberpunk city at dusk")], ["name", rawPick("用 qwen 画猫")], ["requested", rawPick("a flat vector ui kit", "image", "krea2-t2i")], ["tag bait", baitPick], ["中文 tag bait", hanBait], ["真机 seq24 那条 prompt", rawPick("cyberpunk buildings and glowing circuitry, neon UI design")]]) {
	eq(pickTagNote(obj), null, `${label} 档的真产物不生成注记(tag 档已删 ⇒ 真链条上这条注记永不可达)`);
}
eq(pickTagNote({ name: "x", pickVia: "requested" }), null, "标记不是 tag 时一律 null(回执不啰嗦)");
eq(pickTagNote({ name: "x" }), null, "没有标记的旧条目对象 → null(不加注记而不是崩)");
ok(pickTagNote({ name: "x", pickVia: "tag" }).includes('note: workflow "x" was picked by one of its tags'), "标记丢了 tag 名时句子降级但仍然出注记(可见性优先，不把信号吞掉)");
eq(pickTagNote(handTagPick).includes("Saved:"), false, "注记里没有 Saved: —— 客户端 parseSavedPaths 锚的就是那行");
eq(/[\\/]/.test(pickTagNote(handTagPick)), false, "注记里不含路径分隔符(硬要求:同一行不许混进路径，免得被当成产物条目)");
ok(pickTagNote(handTagPick).includes("pass `workflow` explicitly to override"), "注记保留了给用户的行动项(点名就能翻盘)");

/* 反向禁令(0.8.1 需求 2.3 的新形态):pickWorkflow 函数体内不许再出现任何按提示词/标签打分的代码。
   只钉「SPEC 文档怎么写」是不够的 —— 文档不动、代码把 tag 档加回来的话，测试必须红。
   0.8.1 改动登记:原来切的是 "const tagHits = candidates" 到 "SPEC §3-5" 这段 tag 档本体，
   该段随删除一起消失，切片锚不存在了 ⇒ 换成切 pickWorkflow 函数体本身做反向断言。 */
const PICK_BODY = sliceBetween(pickSrc, "export function pickWorkflow(", "\n}\n", "pickWorkflow 函数体");
ok(PICK_BODY.length > 800, "切片自证:pickWorkflow 函数体切到了(反向断言作用域就是它)");
eq(PICK_BODY.includes("tagsHit("), false, "pickWorkflow 体内不得调用 tagsHit(接回就是把 session-e12b670e 那次真机事故装回去)");
eq(PICK_BODY.includes("candidate.tags"), false, "pickWorkflow 体内不得读候选条目的 tags 来投票");
eq(PICK_BODY.includes('"tag"'), false, "pickWorkflow 体内不得再出现 \"tag\" 这个档位值(pickVia 只剩 requested/name/default)");
eq(PICK_BODY.includes(".score"), false, "pickWorkflow 体内不得有打分对象残留(不许留一段没人调用的打分代码)");
eq(pickSrc.includes("candidate.tags.filter("), false, "旧的 tags.filter(子串) 写法已彻底消失(不是留在原地当注释)");
ok(/if \(tokenRun\(needles\)\) matched\.push\(norm\);/.test(pickSrc), "tagsHit 函数体内 ASCII tag 的命中仍只能经 tokenRun(连续令牌序列)——函数本体的粒度不许被顺手改掉，6a 真值表钉的是它");
ok(pickSrc.includes('mark(picked, "name")') && pickSrc.includes('mark(picked, "default")') && pickSrc.includes('mark(storedEntry(stored), "requested")') && !pickSrc.includes('mark(picked, "tag"') && !pickSrc.includes('mark(picked, "name", '), "标记只剩三档且打在各自决策点上(第四档 tag 的标记连同其 tag 名参数一起消失；不从事后推断、不从错误文案反推)");
ok(pickSrc.indexOf('if (requestedName !== undefined') < pickSrc.indexOf('return mark(storedEntry(stored), "requested")'), "点名短路仍是「先返回」，标记就在返回处");

/* ---------- 收尾 ---------- */

for (const dir of scratchDirs) {
	rmSync(dir, { recursive: true, force: true });
}
console.log(`[verify-rebuilt-taskc-index] 断言 ${assertions},失败 ${failures.length}`);
if (failures.length > 0) {
	for (const f of failures) console.log(`FAIL: ${f}`);
	console.log("NOT PASS");
	process.exitCode = 1;
} else {
	console.log("ALL PASS");
}
