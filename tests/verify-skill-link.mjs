#!/usr/bin/env node
/* tests/verify-skill-link.mjs — 0.5.0 真机 m03486（API 技能联动）
 *
 * 用户报了「qwen2.1 在设置面板上保存了技能，但 comfy_inspect 结果里看不到，也没有任何
 * 『带技能的 API，生图前先读那份技能』的提醒」。这条测试钉住四件事：
 *
 *  1) lib/inspect.js 每个条目都带 `skill`（store 相对路径）和 `skillPath`（绝对路径），
 *     没有技能的条目两键都是 null —— 模型能直接看见「这个 API 有技能」。
 *  2) index.js 的 comfy_inspect 结果文本逐行带 ` skill=<绝对路径>`，且工具描述里写明
 *     「先用 read 工具读该文件」。
 *  3) 目录段（系统提示）给带技能的条目加 `[skill]` 标记，workflowSkillsSection 列出
 *     绝对路径 + 「先用 read 工具读取」。
 *  4) 系统提示段改用 cordis 的迟到注入（ctx.inject(["systemPrompt"], …)）而不是裸
 *     ctx.systemPrompt.section —— 插件静态 inject 里没有 systemPrompt，裸取会静默失败，
 *     这正是「提醒从来没出现」的根因。
 *
 * 零子进程；写盘只在 mkdtemp 的假 store 里。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createWorkflowStore } from "../lib/workflows.js";
import { inspectWorkflows } from "../lib/inspect.js";
import { workflowSkillsSection, workflowsCatalogSection } from "../index.js";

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

const quietLog = { warn() {}, log() {} };
const dir = mkdtempSync(join(tmpdir(), "comfyui-skill-link-"));
const store = createWorkflowStore(dir, { log: quietLog });
const graph = { "5": { class_type: "FluxPipeline", inputs: { prompt: "{{prompt}}" } } };
const bindings = [{ node: "5", input: "prompt", ph: "prompt" }];
store.save({ name: "skilled-entry", kind: "image", graph, bindings, defaults: {}, tags: ["demo"], order: 1000 });
store.save({ name: "plain-entry", kind: "image", graph, bindings, defaults: {}, tags: [], order: 1010 });
store.putSkill("skilled-entry", "# 风格技能\n\n赛博朋克霓虹，负面词：blurry。\n");

const IDX_SRC = readFileSync(join(import.meta.dirname, "..", "index.js"), "utf8");

/* ---------- 1. inspect 条目带 skill / skillPath ---------- */
const inspected = inspectWorkflows(store, {}, { kind: "image" });
const skilled = inspected.entries.find((row) => row.name === "skilled-entry");
const plain = inspected.entries.find((row) => row.name === "plain-entry");
ok(skilled !== undefined && plain !== undefined, "inspect 列出两个条目");
eq(skilled.skill, "skills/image/skilled-entry.md", "带技能的条目给出 store 相对路径 skill");
eq(skilled.skillPath, join(dir, "skills/image/skilled-entry.md"), "带技能的条目给出绝对路径 skillPath");
eq(plain.skill, null, "无技能条目 skill=null（不是 undefined，JSON 往返稳定）");
eq(plain.skillPath, null, "无技能条目 skillPath=null");
ok(Object.prototype.hasOwnProperty.call(plain, "skill"), "无技能条目也显式带 skill 键（模型能区分「没有」和「不知道」）");
ok(Object.prototype.hasOwnProperty.call(plain, "skillPath"), "无技能条目也显式带 skillPath 键");
eq(skilled.slots, "prompt", "新增字段不影响既有 slots 输出");

/* ---------- 2. comfy_inspect 结果文本 + 工具描述 ---------- */
ok(IDX_SRC.includes("` skill=${row.skillPath}`"), "结果文本逐行带 skill=<绝对路径>");
ok(IDX_SRC.includes("read that file with the read tool BEFORE calling the matching comfy_* tool"), "工具描述写明：先 read 技能文件再调 comfy_* 工具");
ok(IDX_SRC.includes("an entry that carries a prompt SKILL also reports"), "工具描述点名 skill/skillPath 两个字段");

/* ---------- 3. 目录段 [skill] 标记 + 技能提示段 ---------- */
ok(IDX_SRC.includes('${candidate.entry?.skill ? " [skill]" : ""}'), "目录段给带技能条目加 [skill] 标记");
const catalog = workflowsCatalogSection(store, {});
ok(catalog.includes("[skill]"), "目录段文本里真的出现 [skill]（skilled-entry 命中）");
ok(catalog.includes('"plain-entry"') && !catalog.includes('"plain-entry" [stored] [skill]'), "无技能条目不背 [skill] 标记");
const skillsSection = workflowSkillsSection(store);
ok(skillsSection.includes(join(dir, "skills/image/skilled-entry.md")), "技能段列出技能文件绝对路径");
ok(skillsSection.includes("先用 read 工具读取该文件"), "技能段要求先用 read 工具读取");
ok(skillsSection.includes("skilled-entry") && !skillsSection.includes("plain-entry"), "技能段只列有技能的条目");
ok(skillsSection.includes("comfy_inspect 条目里带 skill / skillPath"), "技能段把 inspect 的 skill/skillPath 与目录段 [skill] 标记都点名，模型三个入口都能看到");

/* ---------- 4. 系统提示段走宿主认可的迟到注入（0.7.0 t3 修的就是这一点） ----------
   本套件 0.5.0 的 header（上面第 13-14 行）当时就写下了这个判断：插件的静态 inject 里没有
   systemPrompt，裸取根服务会静默失败。0.6.x 恰恰退回成 ctx.systemPrompt 直取，后果写在
   11-17 与 11-25 的真机日志里：每回合 5 行 `cannot get property "systemPrompt" without inject`，
   五段纪律（含本套件依赖的技能段）一次都没进过模型 prompt。0.7.0 起注册形状钉死为：
   ctx.inject 迟到注入恰一处、五段都挂在注入回来的 scope 上、根服务绝不裸取。 */
ok((IDX_SRC.match(/ctx\.inject\(\["systemPrompt"\], \(scope\) => registerPromptSections\(scope\)\)/g) ?? []).length === 1, "systemPrompt 经 ctx.inject 迟到注入，注册点恰一处");
ok((IDX_SRC.match(/scope\.systemPrompt\.section\(/g) ?? []).length === 5, "五段系统提示都在注入的 scope 上注册");
ok(!IDX_SRC.includes("ctx.systemPrompt."), "index.js 里没有任何裸的 ctx.systemPrompt 取根服务（那正是静默失败的形状）");
ok(!IDX_SRC.includes("ctx.ctx.systemPrompt"), "没有重复前缀的 ctx.ctx.systemPrompt（字符串替换事故守卫）");
ok(IDX_SRC.includes("技能字段、目录段 [skill] 标记与工具描述已在下面补齐"), "代码注释记录了 m03486 的三个可见入口");

rmSync(dir, { recursive: true, force: true });

console.log(`verify-skill-link: ${assertions} assertions, ${failed} failed`);
if (failed > 0) process.exit(1);
