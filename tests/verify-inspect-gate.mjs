#!/usr/bin/env node
/* verify-inspect-gate —— 0.8.1 需求 2.1（t3）：工作流目录 / 技能清单 / 中文透传声明必须过 comfy_inspect 这道门。
   契约面（卡面 acceptance ①② + 队长 m00480②、m00688 那条链的根因）：
     1) 全新会话、没查过 comfy_inspect 的 agent：三段照常注册，但送进模型的那一份里【不得】出现任何具体条目名、
        不得出现技能 .md 路径、不得出现 PASSTHROUGH(entry "…") 行；只允许不含条目名的通用纪律。
     2) comfy_inspect 是本机能力的唯一入口：它的返回必须带条目行（name/kind/tags/slots/settingsEffective）、
        带绝对 skillPath、并带上「只列真正开着的条目」的中文透传声明。
     3) 门是 agent/会话维度的：按 agent 记账、幂等（重复 inspect 不叠加）、可撤销（重复进门先撤旧监听器、
        agent/disposed 撤监听器并清账）、fail-closed（装不上监听器就永远空文本，而不是未查先泄漏）。
   跑法：node tests/verify-inspect-gate.mjs（离线，只读真机 store/settings，不写它们；假 agent 驱动门的路径）。 */
import { createPromptCatalogueGate, COMFY_CATALOGUE_SECTIONS, workflowSkillsSection, workflowsCatalogSection, passthroughZhSection } from "../index.js";
import { candidatesFor } from "../lib/pick.js";
import { createWorkflowStore } from "../lib/workflows.js";
import { createSettingsStore } from "../lib/settings.js";
import { inspectWorkflows } from "../lib/inspect.js";
/* 0.9.5 t21：目录段的文本是从 store/settings 现算的，原来读【工作区活盘】——用户在面板重命名一次条目
   （qwen2.1 → *_home 那一族），段落里的名字/★ 落点当场变，t10 全量回归里「最终 text 换成现算清单」那条
   红就是它。改读 tests/fixtures/0.9.5-bundled-data 的冻结出厂夹具；index.js 源码那半边仍读包根（那是产品码）。 */
import { FIXTURE_SETTINGS_DIR, FIXTURE_STORE_DIR, fixtureLiveDriftNote, fixtureSelfCheck } from "./fixtures/0.9.5-bundled-data/bundled-fixture.mjs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const BUNDLE_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const STORE_DIR = FIXTURE_STORE_DIR;
const ENTRY_NAMES = ["image_minimax_h3_image_t2i", "image_minimax_h3_image_edit", "krea2-t2i", "qwen2.1", "qwen2.1-edit", "qwen21-edit4slot", "minimax-h3-video", "index2.5-TTS"];
const zh = (s) => String(s).replace(/[^\u4e00-\u9fff]+/g, "");

let pass = 0;
let fail = 0;
const eq = (got, want, label) => { if (got === want) { pass += 1; return true } fail += 1; console.log(`FAIL ${label}\n  期望: ${JSON.stringify(want)}\n  实得: ${JSON.stringify(got)}`); return false };
const ok = (cond, label) => eq(!!cond, true, label);
const eqJson = (got, want, label) => { const a = JSON.stringify(got), b = JSON.stringify(want); if (a === b) { pass += 1; return true } fail += 1; console.log(`FAIL ${label}\n  期望: ${b}\n  实得: ${a}`); return false };

/* ---------------- 假 agent：只喂门真正读的那几个字段 ---------------- */
// 宿主侧 system-prompt/assemble 是 scope waterfall：监听器收到 (assembly, context, next)，
// next() 交还给更深层、返回 undefined 时代表「没有更深层」。这里复刻那一条最小语义。
function fakeAgent(sessionId, opts = {}) {
	const calls = [];
	const listeners = [];
	const agent = {
		session: { id: sessionId },
		ctx: opts.noCtxOn ? {} : {
			on: (event, fn) => {
				calls.push(event);
				const rec = { event, fn };
				listeners.push(rec);
				return () => { const i = listeners.indexOf(rec); if (i >= 0) listeners.splice(i, 1) };
			},
		},
	};
	agent.listeners = listeners;
	agent.calls = calls;
	agent.assemble = async (assembly, deeper) => {
		let cur = assembly;
		for (const rec of [...listeners]) {
			cur = await rec.fn(cur, {}, async () => (typeof deeper === "function" ? await deeper(cur) : undefined));
		}
		return cur;
	};
	return agent;
}
const blankAssembly = () => ({ sections: COMFY_CATALOGUE_SECTIONS.map((name) => ({ name, text: "", interpolate: false })) });
// 送进模型的那一份：只看【受门管的三段的 text】拼起来是什么（段名本身不是模型读到的内容，
// 宿主 renderPrompt 打的是段标题，条目名只会出现在 text 里 —— 所以判「有没有泄漏」必须量 text）。
const textsOf = (assembly) => assembly.sections.filter((s) => COMFY_CATALOGUE_SECTIONS.includes(s.name)).map((s) => String(s.text ?? "")).join("\n");
const allBlank = (assembly) => assembly.sections.filter((s) => COMFY_CATALOGUE_SECTIONS.includes(s.name)).every((s) => String(s.text ?? "") === "");
const textOfAssembly = (assembly) => assembly.sections.map((s) => `${s.name}=${s.text}`).join("\n");
/* 常驻那两段的字面量（comfyui:assets / comfyui:parameters）扫一遍：它们不进门、每次都在 prompt 里，
   所以【里面】也不许出现条目名、技能文件路径或 PASSTHROUGH 行 —— 否则「inspect 之前什么都看不到」就是空话。
   这里扫的是 index.js 里的 JS 字面量原文（不反转义）：条目名、.md、PASSTHROUGH( 在原文里都是原样形状。 */
function staticSectionLiteral(name) {
	const at = IDX_SRC.indexOf(`name: "${name}",`);
	if (at < 0) return null;
	const m = /text: "((?:[^"\\]|\\.)*)"/.exec(IDX_SRC.slice(at, at + 24000));
	return m ? m[1] : "";
}
const noEntryNameLeak = (text, label) => {
	if (!ok(typeof text === "string" && text !== "", `${label}：取到了一段真实文案（切片成功，不是空扫）`)) return;
	for (const name of ENTRY_NAMES) ok(!text.includes(name), `${label}：不含具体条目名 ${name}`);
	for (const m of storedRows) ok(!text.includes(m.name), `${label}：不含真机条目 ${m.name}`);
	ok(!text.includes(".md") && !text.includes("store/skills") && !text.includes("skills/"), `${label}：不含技能文件路径`);
	ok(!text.includes("PASSTHROUGH(entry "), `${label}：不含 PASSTHROUGH(entry …) 声明行（提到这个机制的元叙述可以有，逐条声明不行）`);
	ok(!/entry\s+"/.test(text), `${label}：没有「entry "名字"」这种把条目名写进纪律句的形态`);
};

const logs = [];
const warns = [];
/* 夹具自检：目录文本是从这份 store/settings 现算的，先把盘钉住（缺文件/字节变了都要点名）。 */
const fxCheck = fixtureSelfCheck();
ok(fxCheck.ok, `前置：随包出厂夹具 ${fxCheck.files} 枚逐字节对得上清单（${fxCheck.problems.slice(0, 3).join("；") || "无异常"}）`);
for (const driftNote of fixtureLiveDriftNote(BUNDLE_DIR)) console.log(`NOTE: ${driftNote}`);
const realStore = createWorkflowStore(STORE_DIR, { log: () => {} });
const realSettings = createSettingsStore(FIXTURE_SETTINGS_DIR, { log: () => {} });
const IDX_SRC = (await import("node:fs")).readFileSync(join(BUNDLE_DIR, "index.js"), "utf8");
const gate = createPromptCatalogueGate({
	log: (m) => logs.push(String(m)),
	warn: (m) => warns.push(String(m)),
	texts: {
		"comfyui-workflow-skills": () => workflowSkillsSection(realStore),
		"comfyui-workflows": () => workflowsCatalogSection(realStore, {}),
		"comfyui-zh-passthrough": () => passthroughZhSection(realSettings, (kind) => candidatesFor(realStore, kind)),
	},
});
const storedRows = realStore.list();
const onEntries = storedRows.filter((m) => realSettings.resolvePassthroughEntryFlag(m.name, m.kind) === true);
const offEntries = storedRows.filter((m) => realSettings.resolvePassthroughEntryFlag(m.name, m.kind) !== true);

/* ---------------- 1) 受门管的三段 + 注册时的形态 ---------------- */
eqJson([...COMFY_CATALOGUE_SECTIONS], ["comfyui-workflow-skills", "comfyui-workflows", "comfyui-zh-passthrough"], "受 inspect 门管的段名就是这三段（不多不少，tests 与 index 用同一份清单）");
for (const n of COMFY_CATALOGUE_SECTIONS) {
	ok(new RegExp(`name: "${n}",[\\s\\S]{0,400}?text: \\(\\) => "",`).test(IDX_SRC), `${n}：注册处就是恒空 text（清单不再由注册处交给模型）`);
}
eq(IDX_SRC.split(`text: () => "",`).length - 1, 3, "index.js 里恒空 text 恰好三处（只有这三段被门接管，别段没被顺手清空）");
/* 常驻两段（assets / parameters 纪律）每次都在 prompt 里：它们自身必须不含条目名 / 技能路径 / 透传行。
   这是 acceptance ① 的另一半 —— 门只管三段，剩下两段要是写着条目名，未 inspect 一样会泄漏。 */
staticSectionLiteral("comfyui:assets");
noEntryNameLeak(staticSectionLiteral("comfyui:assets"), "常驻 comfyui:assets 段");
noEntryNameLeak(staticSectionLiteral("comfyui:parameters"), "常驻 comfyui:parameters 段");
ok(staticSectionLiteral("comfyui:parameters").includes("comfy_inspect"), "comfyui:parameters 段把「先 comfy_inspect 再选条目」写进纪律（未 inspect 时模型至少知道该去查）");

/* ---------------- 2) 未 inspect：模型看到的那一份里没有任何条目名/技能路径/透传行 ---------------- */
const fresh = fakeAgent("gate-fresh");
eq(gate.armAgent(fresh), "armed", "agent/created → 门挂上 system-prompt/assemble 监听器");
eqJson(fresh.calls, ["system-prompt/assemble"], "门只订 system-prompt/assemble 这一个事件（不是在注册时改全局段）");
eq(gate.isOpen(fresh), false, "刚进门的 agent 账是【关】的（默认不给清单）");
const before = await fresh.assemble(blankAssembly());
const beforeText = textsOf(before);
ok(allBlank(before), "未 inspect 的 agent：三段 text 全是空串（宿主 renderPrompt 因此跳过这三段）");
for (const name of ENTRY_NAMES) ok(!beforeText.includes(name), `未 inspect：prompt 里没有条目名 ${name}`);
for (const m of storedRows) ok(!beforeText.includes(m.name), `未 inspect：真机 store 里的条目 ${m.name} 也不许出现`);
ok(!beforeText.includes(".md") && !beforeText.includes("store") && !beforeText.includes("skills"), "未 inspect：没有技能文件路径（连「存在某个 .md」都不暴露）");
ok(!beforeText.includes("PASSTHROUGH"), "未 inspect：没有任何 PASSTHROUGH(entry …) 声明行");
eq(before.sections.length, 3, "未 inspect：assembly 里段数不变（门没有塞新段，也没有删段）");
eqJson(before.sections.map((s) => s.name), [...COMFY_CATALOGUE_SECTIONS], "未 inspect：段还在、名字没动（空 text 被宿主跳过，不是被插件删掉）");

/* ---------------- 3) inspect 之后：同一 agent 的下一轮拿到真清单 ---------------- */
eqJson(gate.releaseOnInspect(fresh), { key: "session:gate-fresh", open: true }, "comfy_inspect 成功 → 该 agent 的账翻成 open（账键与工具可见性同款 session:<id>）");
const after = await fresh.assemble(blankAssembly());
const afterText = textOfAssembly(after);
const skillsText = after.sections.find((s) => s.name === "comfyui-workflow-skills").text;
const catText = after.sections.find((s) => s.name === "comfyui-workflows").text;
const zhText = after.sections.find((s) => s.name === "comfyui-zh-passthrough").text;
ok(skillsText.length > 0 && catText.length > 0, "inspect 之后：技能段与目录段都现算出真内容");
for (const m of storedRows.filter((row) => row.skill)) ok(skillsText.includes(join(realStore.dir, m.skill)), `技能段里有 ${m.name} 的技能绝对路径 ${join(realStore.dir, m.skill)}`);
ok(/^[A-Za-z]:[\\/]|^[\\/]/.test(skillsText.match(/[\w\-.\\/ ]+\.md/)?.[0] ?? ""), "技能路径是绝对路径（模型可直接 read）");
for (const m of storedRows) ok(catText.includes(`"${m.name}"`), `目录段里有真机条目 ${m.name}（清单只从 inspect 这一路进来）`);
ok(catText.includes("★"), "目录段仍标 ★ = 该 kind 省略 workflow 时的默认条目");
/* 目录段的行必须带着「模型做判断要用的那些事实」：每条目级 mp/count、技能标记、改写链旁路标记。
   这三类标记的唯一生成器是 entrySettingsMarkFragment / MAIN_IMAGE_SIZE_MARK / REWRITE_BYPASS_MARK，
   所以这里用真 store 的数据反查它们有没有落到同一行里（不是复制一份文案去比）。 */
const inspectRows = inspectWorkflows(realStore, {}, { settingsStore: realSettings }).entries;
for (const m of storedRows.filter((row) => row.settings?.perWorkflow === true)) {
	ok(catText.includes(`mp=${m.settings.mp}`) || catText.includes(`count=${m.settings.count}`), `目录段带着 ${m.name} 的条目级 mp/count 标记（[mp=… count=…]）`);
}
for (const m of storedRows.filter((row) => row.skill)) ok(catText.includes("[skill]"), `目录段给带技能的 ${m.name} 打上 [skill] 标记（与技能段互为索引）`);
for (const row of inspectRows.filter((r) => r.rewriteBypass)) ok(catText.includes("[含改写链，运行时旁路]"), `目录段带着 ${row.name} 的「含改写链，运行时旁路」标记`);
const zhNames = zhText.split("\n").filter((l) => l.startsWith("PASSTHROUGH(entry")).map((l) => l.match(/PASSTHROUGH\(entry "([^"]+)"(?: via [^)]+)?\)/)?.[1] ?? "«没匹配上»");
eqJson([...zhNames].sort(), [...onEntries.map((m) => m.name)].sort(), "zh 段只列条目表里真正开着的条目（T1 的条目表权威口径，没被勾选的不列）");
ok(onEntries.length > 0, "真机确实有开着的条目（否则上面那条「只列开着的」会因空数组而失去意义）");
eq(zhNames.length, onEntries.length, "zh 段的声明行数 = 开着的条目数（一条不多、一条不少）");
ok(zhNames.every((n) => realSettings.resolvePassthroughEntryFlag(n, storedRows.find((m) => m.name === n)?.kind) === true), "zh 段里出现的每一条都是【条目表里为 true】的那条（不是 kind 级 legacy 布尔抬上来的）");
for (const m of offEntries) ok(!zhText.includes(`entry "${m.name}"`), `未勾选条目 ${m.name} 不出现在 zh 声明里`);

/* ---------------- 4) 幂等 / 隔离 / 可撤销 / fail-closed ---------------- */
gate.releaseOnInspect(fresh);
gate.releaseOnInspect(fresh);
const twice = await fresh.assemble(blankAssembly());
eq(twice.sections.length, 3, "重复 inspect 不叠加段（幂等：段数仍是三）");
for (const n of COMFY_CATALOGUE_SECTIONS) eq(twice.sections.filter((s) => s.name === n).length, 1, `重复 inspect 后 ${n} 只有一份（不重复注入）`);
eq(textOfAssembly(twice), afterText, "重复 inspect 后文本一字不差（每轮现算，不累加）");

const other = fakeAgent("gate-other");
gate.armAgent(other);
gate.releaseOnInspect(fresh);
const otherText = textOfAssembly(await other.assemble(blankAssembly()));
ok(allBlank(await other.assemble(blankAssembly())), "agent 维度隔离：A 查过不影响 B —— 未 inspect 的 B 仍是空文本");
eq(gate.isOpen(other), false, "B 的账仍是关");

const rearmed = fakeAgent("gate-rearm");
gate.armAgent(rearmed);
gate.releaseOnInspect(rearmed);
eq(gate.armAgent(rearmed), "armed", "重复进门返回 armed（同一 agent 再进门不报错）");
eq(rearmed.listeners.length, 1, "重复进门先撤旧监听器：同一个 scope 上只有一个监听器（不会 fillCatalogue 跑两遍）");
eq(gate.isOpen(rearmed), false, "重复进门把账重置为关（撤销必须是真撤销）");
ok(allBlank(await rearmed.assemble(blankAssembly())), "重复进门后未再 inspect ⇒ 三段又回到空文本");
gate.forgetAgent(rearmed);
eq(rearmed.listeners.length, 0, "agent/disposed → forgetAgent 撤掉监听器");
eq(gate.isOpen(rearmed), false, "forgetAgent 清账（重新进门默认仍是关）");

const deaf = fakeAgent("gate-no-ctx-on", { noCtxOn: true });
eq(gate.armAgent(deaf), "listener-less", "没有 agent.ctx.on → 门装不上，如实报 listener-less（不抛，宿主契约）");
gate.releaseOnInspect(deaf);
eq(gate.modeOf(deaf), "listener-less", "装不上的 agent 记的是 listener-less 账");
ok(warns.some((m) => m.includes("永远是空文本")), "装不上监听器时有 warn：这三段永远空文本，清单只能从 comfy_inspect 的返回里读");
eq(workflowSkillsSection(realStore).length > 0, true, "fail-closed 不是能力损失：清单仍在 comfy_inspect 的返回里（生成器本身有内容）");

const hollow = createPromptCatalogueGate({ log: () => {}, warn: (m) => warns.push(String(m)), texts: {} });
const hollowAgent = fakeAgent("gate-hollow");
hollow.armAgent(hollowAgent);
hollow.releaseOnInspect(hollowAgent);
const hollowOut = await hollowAgent.assemble(blankAssembly());
eqJson(hollowOut.sections.map((s) => s.text), ["", "", ""], "缺现算函数时 fail-closed：解锁了也填不出内容（空串），而不是抛错或塞半成品");
ok(warns.some((m) => m.includes("缺现算函数")), "armAgent 时就把缺件点出来（不静默）");

/* ---------------- 5) 只填不清 + 不动全局定义 ---------------- */
const globalSection = { name: "comfyui-workflows", text: "", interpolate: false };
const frozenAssembly = { sections: [globalSection, { name: "comfyui:assets", text: "ASSETS-KEEP", interpolate: false }] };
const filled = gate.fillCatalogue(frozenAssembly);
eq(globalSection.text, "", "fillCatalogue 不改全局注册的那一份定义（spread 出新 section 换数组元素）");
ok(filled.sections.find((s) => s.name === "comfyui:assets").text === "ASSETS-KEEP", "别层的段原样保留（门只填自己那三段）");
ok(filled.sections.find((s) => s.name === "comfyui-workflows").text.includes("minimax-h3-video"), "fillCatalogue 直接调用也能填出清单（waterfall 之外的入口同一条路）");
/* 先让更深层跑完（next()），再在【它返回的那一份 assembly】上填我们的三段：
   - 别层的段（更深层新增的）必须原样留着 —— 门只填自己那三段，不清别人的东西；
   - 我们那三段以更深层的结果为基座，最终 text 是现算清单（这三段归我们所有，覆盖它们自己的 text 是设计意图，
     所以这里刻意不再断言「保留更深层写进我们段里的文本」，而是断言更深层新增的别层段完好）。 */
const deeperAssembly = { sections: [{ name: "comfyui-workflows", text: "从下一层拿回的", interpolate: false }] };
const upstream = await fresh.assemble(deeperAssembly, () => ({
	sections: [
		{ name: "comfyui-workflows", text: "从下一层拿回的|deeper", interpolate: false },
		{ name: "comfyui:other-layer", text: "OTHER-LAYER-KEEP", interpolate: false },
	],
}));
ok(upstream.sections.some((s) => s.name === "comfyui:other-layer" && s.text === "OTHER-LAYER-KEEP"), "更深层新增的别层段原样保留（门不清空、不覆盖别人写过的东西）");
const workflowsFilled = upstream.sections.find((s) => s.name === "comfyui-workflows");
ok(workflowsFilled.text.includes("minimax-h3-video") && !workflowsFilled.text.includes("|deeper"), "我们那三段以 next() 的结果为基座、最终 text 换成现算清单（这三段归插件所有）");
eq(upstream.sections.filter((s) => COMFY_CATALOGUE_SECTIONS.includes(s.name)).length, 3, "更深层交回的 assembly 缺两段时，门补回三段各一份（不静默少段）");
const noSections = gate.fillCatalogue({});
eqJson(noSections.sections.map((s) => s.name), [...COMFY_CATALOGUE_SECTIONS], "老宿主若把空 text 段提前剔了，门会补回最小 section（不静默失败）");

/* ---------------- 6) comfy_inspect 的返回 = 唯一信息入口（含绝对 skillPath 与透传声明） ---------------- */
const payload = inspectWorkflows(realStore, {}, { settingsStore: realSettings });
eq(payload.count, storedRows.length, "inspect 的条目数 = 本机 store 的条目数（全量、不裁剪）");
/* t39：autoDefaults 期望不再写死四类。lib/inspect.js:82-85 的口径是「按 WORKFLOW_KINDS 逐 kind 问
 * candidatesFor(store, kind)，该 kind 在 store 里有条目才入表」——所以正确期望 = store 里真实出现过的
 * kind 集合。用户 store 现有 kind=outpaint 条目（"Qwen-2.1" → workflows/outpaint/Qwen-2.1.json），
 * 多出 "outpaint" 是 0.9.0 的正确行为，不是服务端回归。这里从同一份 realStore 推导期望：
 * 有该 kind 条目 ⇒ 必须在 autoDefaults 里；没有 ⇒ 必须不在（两个方向都可失败）。 */
const expectedKinds = [...new Set(storedRows.map((row) => row.kind).filter((k) => typeof k === "string" && k !== ""))].sort();
const gotKinds = Object.keys(payload.autoDefaults).sort();
eqJson(gotKinds, expectedKinds, "inspect 带 autoDefaults：kind 集合 = store 里真实出现过的 kind（有该 kind 条目才入表；t39 起 store 含 outpaint 也合法）");
ok(expectedKinds.length > 0, "store 非空 ⇒ autoDefaults 至少有一个 kind（空表才是空对象）");
/* 每个 kind 的 ★ 默认条目名都要在返回里，且与 candidatesFor 的 order 首位一致 */
for (const kindOfQuery of expectedKinds) {
	const candidates = candidatesFor(realStore, kindOfQuery);
	ok(candidates.length > 0 && payload.autoDefaults[kindOfQuery] === candidates[0].name, `${kindOfQuery} 的 ★ 默认 = candidatesFor 首位 ${candidates[0]?.name}（order 最小者）`);
}
for (const m of storedRows.filter((row) => row.skill)) {
	const row = payload.entries.find((e) => e.name === m.name);
	eq(row?.skillPath, join(realStore.dir, m.skill), `${m.name} 的 inspect 行带绝对 skillPath`);
}
for (const m of storedRows.filter((row) => row.settings?.perWorkflow === true)) {
	const row = payload.entries.find((e) => e.name === m.name);
	ok(row?.settingsEffective && row.settingsEffective.mp === m.settings.mp && row.settingsEffective.count === m.settings.count, `${m.name} 的 inspect 行带 settingsRaw/settingsEffective（T1 的条目级 mp/count 从这一路可读）`);
}
for (const m of storedRows.filter((row) => Array.isArray(row.tags) && row.tags.length > 0)) {
	const row = payload.entries.find((e) => e.name === m.name);
	eqJson(row?.tags, m.tags, `${m.name} 的 tags 仍透出（只是不再参与选型，见 verify-pick-no-tag.mjs）`);
}
const inspectSource = (await import("node:fs")).readFileSync(join(BUNDLE_DIR, "index.js"), "utf8");
ok(inspectSource.includes('const zhBlock = passthroughZhSection(settings, (kindOfRow) =>'), "comfy_inspect 的 render 里挂了 zh 透传声明（复用同一个生成器，不会三处不一致）");
ok(inspectSource.includes("catalogueGate.releaseOnInspect(exec?.agent)"), "comfy_inspect 成功返回处开门（与工具可见性同一个调用点、同一个 agent 维度）");
ok(!/read the tags first/.test(inspectSource), "index.js 里不再教「先读 tags 再省略 workflow」那套语义命中（需求 2.3 已废）");

console.log(`\nverify-inspect-gate: ${pass} +, ${fail} -`);
process.exit(fail === 0 ? 0 : 1);
