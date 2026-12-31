#!/usr/bin/env node
/* 0.7.1 需求② (t8): 工具可见性 —— 四个生成工具 + comfy_tts_form 默认不进模型的工具清单，
   comfy_inspect 成功之后才放出。这份套件钉的是「账本」这层：
     · agent/created 到达时 restrict 收到哪几个名字（恰四个生成工具，另一次恰 comfy_tts_form）；
     · inspect 之后 disposer 恰被调一次（幂等，二次放不二次调），kind=tts/不带 kind 才顺带放 tts；
     · agent/disposed：先撤层再删账（0.9.5 #3 F2）—— 旧写法只删账，留下「账被删、层还活」这个与
       真机现场同形的形状（docs/0.9.4-visibility-regression.md §B5 探针 S2），之后每次 inspect 都是
       空放；撤层走 closeEntry，它自带「只调一次」保护，所以重复路径不会多调 disposer；
     · 0.9.5 #3（F1）：releaseOnInspect 落空（账找不到）⇒ 按【目录门同一口径】自愈补装再放开：
       restrict 模式走 armAgent，guardAll 走与 gateFor 同形的 guard 懒账（那条路上【不装 restrict】——
       没有 arm 事件源时，装一把解不开的层比懒拦更糟）；自愈在事件环与落盘诊断里都带「自愈补装」
       标记，miss 那行仍先落痕（自愈不抹痕迹），补不出账时另落一行「release 止步」；
     · 0.9.5 #3（F3 取证面）：进门那条 arm 带上宿主 announce 自带的 payload.source（startup / resume /
       …），snapshot 与 GET /comfyui/visibility 的载荷各多两枚【门身份】字段 instanceId / activatedAt
       （§D1 四种指纹里「两个门实例」以前根本分不开）；既有条目一项不改名、不挪顺序；
     · 同一个 agent 二次进门（resume/clear/compaction）必须先撤旧遮罩再装新的 —— restrict 会
       intersect（@deepseek-ai/dsh-tools/lib/types/index.d.ts:643），两把遮罩叠在一次 agent 上时
       只放一把等于没放，这是这条路径最阴的坑；
     · 监听器与工厂任何入口都不抛（宿主的 agent/created 是 serial 派发，监听器抛错会让 agent
       注册失败 = 搞挂会话创建，types/index.d.ts:289/:332）；
     · 退路 guard：restrict 装不上时按 exec.name 拒，inspect 后放行，且绝不在全局层释放；
     · 0.7.1 t22（t13 的两条 findings）：guardAll 的【终态】不能被抹掉 —— 旧写法放完两把就 delete，
       下一次 gateFor 会懒补一条【关着】的账，于是 inspect 之后每次调生成工具又被拒（只能反复
       inspect）；以及「ctx.on 在但注册监听器抛错」必须切 guardAll（工厂暴露 enableGuardAll），
       两种兜底形态的文案走同一个纯函数 visibilityFallbackNotice，保证文案与实际行为一致；
     · 面板直跑的替身 exec（retryExec / formExec 没有 agent）永远不被可见性拦 —— 否则重抽按钮和
       TTS 勾选卡会被自己人打死；
     · 文案两处（comfy_inspect description 与 comfyui:parameters 段）都在，且注册的工具数量/名字
       一个没变（仍是 6 个 comfy 工具、3 处 ctx.tools.register、4 处 registerComfyTool）。
   手法沿用本目录既有套件：静态源码断言 + 把真实工厂 import 进来用假 agent 驱动行为
   （`await import("../index.js")` 在离线测试里安全，见 verify-preview-output.mjs）。
   真机上还剩两件事测不了（只能靠日志看）：插件能不能收到 agent/created（收到会打一行
   「已订阅 agent/created」），以及中途调 disposer 是不是下一步生效。

   0.9.1 t20（t19 F-01）：这份套件【不能整体对 HEAD 字节跑】——本文件顶部那组 `import { … } from "../index.js"`
   里有五个
   导出（createVisibilityDiagnostics / VISIBILITY_DEBUG_ENV / VISIBILITY_DEBUG_FILENAME /
   rawSettingDebugValue / visibilityDevMode）是 t12 才有的，对 HEAD 的 index.js 是【链接期】SyntaxError
   （实测 "The requested module './headtree/index.js' does not provide an export named
   'createVisibilityDiagnostics'"），连 §5 都进不去。所以「旧字节必红」那组对照搬到 §6：取一份 HEAD 字节的
   独立副本，再把套件指过去（副本必须落在【仓库内】——旧 index.js 的 ./lib/ 分支要落在副本那棵树，宿主包
   要从仓库根的 node_modules 解析）：
     git -c core.autocrlf=false worktree add --detach .t20-scratch/pre-t12 4db7a0f
     node tests/verify-tool-visibility.mjs --legacy-dir=.t20-scratch/pre-t12   # 旧字节 RED + 现势 GREEN，exit 0
     git worktree remove --force .t20-scratch/pre-t12; git worktree prune      # 用完必须移除
   0.9.5 #3（t4）：配方里的 ref 从 `HEAD` 改成【钉死的 pre-t12 提交 4db7a0f】。原因：这组「旧字节必红」
   假定对照那份是 pre-t12 的 201,345 B（blob 63d144b8…），而 HEAD 早已把 t12 的引用扫描并进来了
   （现势 HEAD blob = 9c4b24d3…，234,530 B）——拿 HEAD 当 legacy 时「旧字节」与「现势」行为相同，
   §6 那组 RED 期望必然翻红：那是【基线选错】，不是回归。实测两面对照：
     · 拿两枚干净 HEAD 工作树互当 legacy（字节一字不差）⇒ 翻红 9 条，全是 §6 家族；
     · 按上面那条改指 4db7a0f（§6.1 的 blob 自证 = 63d144b8… / 201,345 B）⇒ 419 checks / 0 FAILED。
   取副本必须带 `-c core.autocrlf=false`：不带它 checkout 出来是 CRLF 版（201,345 → 203,791 B），
   §6.1 的字节自证当场就该红——这条针 t20 踩过，不是摆设。
   默认不带旗标 ⇒ 这套对照不跑（离线、不建副本、本套件零 child_process），但 §6.0 的自读钉常驻：
   那份不实的「git stash」配方一旦被写回来就红。 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	COMFY_GENERATION_TOOLS,
	COMFY_TTS_FORM_TOOL,
	TOOL_VISIBILITY_DENY_REASON,
	VISIBILITY_DEBUG_ENV,
	VISIBILITY_DEBUG_FILENAME,
	VISIBILITY_EVENT_LIMIT,
	VISIBILITY_DIAGNOSTIC_ROUTE_PATH,
	createToolVisibilityGate,
	createVisibilityDiagnostics,
	rawSettingDebugValue,
	readPluginVersionAt,
	visibilityDevMode,
	visibilityDiagnosticPayload,
	visibilityFallbackNotice,
} from "../index.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const IDX_SRC = readFileSync(join(ROOT, "index.js"), "utf8");

let checks = 0;
let fails = 0;
const ok = (condition, what) => {
	checks += 1;
	if (condition !== true) {
		fails += 1;
		console.log(`FAIL: ${what}`);
	}
};
const eq = (given, want, what) => ok(JSON.stringify(given) === JSON.stringify(want), `${what}（期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(given)}）`);
const countOf = (source, needle) => source.split(needle).length - 1;
/** 切一段源码（起点与终点都是可 grep 的锚点），切不出来就记一条 FAIL 并返回空串。 */
function slice(startNeedle, endNeedle, label) {
	const a = IDX_SRC.indexOf(startNeedle);
	const b = IDX_SRC.indexOf(endNeedle, a + startNeedle.length);
	ok(a >= 0 && b > a, `${label}：切片锚点都在（起点 ${JSON.stringify(startNeedle.slice(0, 40))}）`);
	return a >= 0 && b > a ? IDX_SRC.slice(a, b) : "";
}

/* ---------------------------------------------------------------- 假 agent / 假宿主 */

/** 假 agent：只带这条路径真正会碰的字段（session.id 与 ctx.tools.restrict）。
    options.noRestrict = 这个宿主的 agent scope 没有 restrict；
    options.restrictThrows = restrict 抛错（名字不认识、scope 不给遮…）；
    options.noDisposer = restrict 成功但不返回 disposer；
    options.throwingCtx = agent.ctx 本身是个会抛的 getter。 */
function fakeAgent(sessionId, options = {}) {
	const state = { restrictCalls: [], disposeCalls: 0 };
	const agent = { session: sessionId === null ? {} : { id: sessionId } };
	if (options.throwingCtx === true) {
		Object.defineProperty(agent, "ctx", {
			get() {
				throw new Error("agent.ctx 不可达");
			},
		});
		return { agent, state };
	}
	agent.ctx = {
		tools: {
			restrict: options.noRestrict === true ? undefined : (filter) => {
				state.restrictCalls.push(filter);
				if (options.restrictThrows === true) throw new Error("宿主拒绝了这个 restriction");
				if (options.noDisposer === true) return undefined;
				return () => {
					state.disposeCalls += 1;
					state[`dispose:${(filter?.deny ?? []).join("|")}`] = (state[`dispose:${(filter?.deny ?? []).join("|")}`] ?? 0) + 1;
				};
			},
		},
	};
	return { agent, state };
}

/** 把工厂接上假宿主：日志与告警都收进数组，断言只看数组。
    0.9.5 #3（F3）：门身份两枚（instanceId / activatedAt）在这里给固定值 —— 取证面的等式断言
    不该跟随机 UUID 打架；要验「两台门实例」的场景就显式传不同的值。 */
function mkGate(options = {}) {
	const lines = [];
	const warns = [];
	const gate = createToolVisibilityGate({
		log: (message) => lines.push(message),
		warn: (message) => warns.push(message),
		guardAll: options.guardAll === true,
		instanceId: typeof options.instanceId === "string" ? options.instanceId : "test-instance",
		activatedAt: typeof options.activatedAt === "string" ? options.activatedAt : "2026-01-01T00:00:00.000Z",
	});
	return { gate, lines, warns };
}

/* ---------------------------------------------------------------- §1 常量与接线（源码钉） */

// 0.9.6 需求②：名单多了一件 —— comfy_inpaint（局部重绘）。顺序跟着 lib/workflows.js 的 KIND_TOOL_NAME
// 与 WORKFLOW_KINDS（inpaint 排在 edit 之后），这条钉就是防着「新 kind 加进表里却忘了进遮罩名单」。
eq([...COMFY_GENERATION_TOOLS], ["comfy_generate", "comfy_edit", "comfy_inpaint", "comfy_outpaint", "comfy_video", "comfy_upscale"], "被遮的生成工具名单就是那六件，顺序也钉住（0.9.9 需求② 多一件 comfy_upscale）");
eq(COMFY_TTS_FORM_TOOL, "comfy_tts_form", "comfy_tts_form 的名字常量");
ok(typeof TOOL_VISIBILITY_DENY_REASON === "string" && TOOL_VISIBILITY_DENY_REASON.includes("comfy_inspect") && TOOL_VISIBILITY_DENY_REASON.includes("下一步"), "guard 兜底的拒绝理由点名了 comfy_inspect 与「下一步」这层时序");

eq(countOf(IDX_SRC, `name: "comfy_inspect",`), 1, "comfy_inspect 仍注册 1 次");
eq(countOf(IDX_SRC, `name: "comfy_tts_form",`), 1, "comfy_tts_form 仍注册 1 次");
eq(countOf(IDX_SRC, 'name: "comfy_generate",'), 1, "comfy_generate 仍注册 1 次");
eq(countOf(IDX_SRC, 'name: "comfy_edit",'), 1, "comfy_edit 仍注册 1 次");
eq(countOf(IDX_SRC, 'name: "comfy_outpaint",'), 1, "comfy_outpaint 仍注册 1 次");
eq(countOf(IDX_SRC, 'name: "comfy_video",'), 1, "comfy_video 仍注册 1 次");
	/* 1.0.3 T6a（t5 需求④）：注册点三处→五处，逐处点名——:2946 registerComfyTool 体内一处、:2957 comfy_inspect、
	   :3023 comfy_tts_form（原有三处），加 compare_image_present 的裸注册 :3117，再加注释 :3111 里对
	   `ctx.tools.register(defineTool(` 的一次【字面复读】（说明它刻意走 comfy_inspect 那条先例）。本仓库这一条按 raw 计数
	   （不剥注释；剥注释的口径在别处 stripComments），所以复读要算进来 ⇒ 5。若哪天把那行注释改写掉，这里回到 4 ⇒ 报告写明。
	   真正的不变量一字未松：compare_image_present 【不进】COMFY_GENERATION_TOOLS / COMFY_GATED_TOOLS、
	   【不走】registerComfyTool ⇒ :154 那份六件名单与下面 registerComfyTool 计数照旧，常驻注册没被可见性门藏起来。 */
	eq(countOf(IDX_SRC, "ctx.tools.register("), 5, "注册点五处：registerComfyTool 体内一处 + comfy_inspect + comfy_tts_form + 1.0.3 compare_image_present 裸注册 + index.js:3111 注释里对那行写法的一次复读；可见性靠遮罩不靠摘注册（这条口径没变）");
eq(countOf(IDX_SRC, "registerComfyTool("), 8, "registerComfyTool 的定义 + 六次调用（0.9.6 需求② 加 comfy_inpaint、0.9.9 需求② 加 comfy_upscale）+ 注释里那处提及都未变（六件生成工具仍走同一条注册路径）");
	/* 0.9.10 需求③④（R4）加到三处：第三道 guard 只【记账】—— 把这次工具调用属于哪个 agent 写进 refine 账本
	   （ctx.on 的 agent/created 事件在宿主走 else 分支时一个都没有，refine 那一路没有账本就只会回答「认不出这次
	   会话用的模型」，绝不会去猜一个设置里的默认模型）。它不调 visibility.gateFor、不改任何工具可见性，
	   所以这一关要钉的东西照旧成立：present 资产守卫 + 可见性兜底通道都在，兜底通道那行仍是原样一句。 */
	eq(countOf(IDX_SRC, "ctx.tools.guard("), 3, "guard 三处：present 资产守卫 + 本次的可见性兜底通道 + 0.9.10 R4 的 refine 账本记录（第三道只记账，不放行也不拦任何工具）");
ok(IDX_SRC.includes('if (exec.name !== "present") return undefined;'), "present 守卫本体未被本次改动挪走");
eq(countOf(IDX_SRC, 'export const inject = ["llm", "attachments", "tools"];'), 1, "static inject 清单未动（本次不需要 agents 能力，遮罩走事件载荷里的 agent.ctx）");
eq(countOf(IDX_SRC, "retryExec(sessionId, cwd, turnId, retryBatch)"), 2, "面板重抽直跑入口未动（定义 + 调用点各一次）");
/* 0.8.1 需求1c (t4) 之后无模型直跑入口是【两处】，不是一处：TTS 勾选卡的 runRow 与视频二采的
 * runStage2，两处都拿 formExec(sessionId, cwd)（带 sessionId ⇒ 进度走既有 bus/progress；都不
 * markReplayExec ⇒ 客户端不会把它当重抽过滤掉）。这里只改数字会显得像随手改的，所以下面把两处
 * 各自的切片钉出来：切片里各恰一次，且各自那段确实是它自己的那次 runComfyUI 调用。 */
eq(countOf(IDX_SRC, "exec: formExec(sessionId, cwd)"), 2, "无模型直跑入口恰两处：TTS 勾选卡 runRow + 视频二采 runStage2（0.8.1 需求1c 新增，两处各由下面的切片钉一次）");
const TTS_RUNROW = slice("runRow: async ({ sessionId, cwd, text, voice, seed, label, workflowName, ttsParams }) =>", "registerVideoRoutes(ctx, webServer, {", "TTS 勾选卡的 runRow 切片");
eq(countOf(TTS_RUNROW, "exec: formExec(sessionId, cwd)"), 1, "TTS 勾选卡那处直跑入口在 runRow 切片里恰一次");
ok(TTS_RUNROW.includes('kind: "tts",') && TTS_RUNROW.includes("params: { text, voice, count: 1, seed },"), "runRow 切片确实是 TTS 矩阵那次 runComfyUI（kind=tts + 每行一份 text/voice/count/seed）");
const STAGE2_RUNROW = slice("runStage2: async ({ sessionId, cwd, videoPath, workflowName, label }) =>", "/* workflow store routes (SPEC-workflow-tabs.md", "视频二采的 runStage2 切片");
eq(countOf(STAGE2_RUNROW, "exec: formExec(sessionId, cwd)"), 1, "视频二采那处直跑入口在 runStage2 切片里恰一次");
ok(STAGE2_RUNROW.includes('kind: "video",') && STAGE2_RUNROW.includes("params: { stage2: true, fromVideo: videoPath },"), "runStage2 切片确实是二采按钮那次 runComfyUI（kind=video + params 带 stage2/fromVideo），不是别处的 formExec 调用");

const GATE_FN = slice("export function createToolVisibilityGate(options = {}) {", '\nexport const name = "comfyui";', "可见性工厂本体");
ok(GATE_FN.includes("agent.ctx?.tools"), "工厂只从 agent.ctx.tools 上取 restrict（插件不持全局 tools 句柄）");
eq(countOf(GATE_FN, "restrict.call(tools,"), 1, "restrict 只有一处调用点（agent scope）");
ok(GATE_FN.includes("{ deny: [...names] }"), "遮罩用 deny 名单形态（SDK：restrict({allow?,deny?})）");
ok(!GATE_FN.includes("ctx.tools.register(") && !GATE_FN.includes("unregister"), "工厂内部不注册/摘除任何工具（不做全局增删）");
ok(countOf(GATE_FN, "catch") >= 5, "工厂里每个可能抛的入口都有兜底：取 agent 键、装遮罩、解遮罩、放遮罩、guard 判定（宿主契约：serial agent/created 监听器抛错会让 agent 注册失败）");
ok(!/^\tthrow /m.test(GATE_FN), "工厂内部没有顶层 throw（任何异常都得变成退路，不能冒到宿主派发里）");

const WIRING = slice("const visibility = createToolVisibilityGate(", "/* 插件回执 (t22)", "apply() 里的可见性接线");
eq(countOf(WIRING, 'ctx.on("agent/created"'), 1, "agent/created 只订一次");
eq(countOf(WIRING, 'ctx.on("agent/disposed"'), 1, "agent/disposed 只订一次");
eq(countOf(WIRING, "{ global: true }"), 2, "两个监听器都显式 { global: true }（cordis 按 carrier 的 filter 过滤 hook；写 true 是 prepend 简写，等于没标）");
eq(countOf(WIRING, "ctx.tools.register("), 0, "接线段不做任何工具注册（不新增全局注册表状态）");
eq(countOf(WIRING, "restrict("), 0, "接线段自己不直接调 restrict（只在工厂里经 agent.ctx）");
	ok(WIRING.includes("visibility.armAgent(payload?.agent, payload?.source);"), "0.9.5 #3（F3①）：agent/created 把宿主 announce 自带的 payload.source（startup / resume / …）一起递给 armAgent —— 旧写法只递 agent，落盘与事件环里看不出「这次 arm 是谁发起的」，自愈补装也没法跟进门那条分开");
	ok(countOf(WIRING, "try {") >= 2, "agent/created 与 agent/disposed 两个监听器内部各自再兜一层 try（宿主用 ctx.serial 派发，监听器抛错会让 agent 注册失败 —— 这条钉只数 try 的个数，不锁它后面紧跟哪一行，注释插在中间也算数）");
	ok(WIRING.includes("visibility.forgetAgent(payload?.agent);"), "agent/disposed 递的是 agent 本身：先撤层再删账都发生在 forgetAgent 内部，接线段不自己拆层");
ok(WIRING.includes("guardAll: typeof ctx.on !== \"function\""), "订不到事件（宿主没有 ctx.on）时自动切 guard 兜底模式");
ok(WIRING.includes("ctx.tools.guard((exec) => visibility.gateFor(exec));"), "guard 兜底通道常挂（restrict 模式下 gateFor 自己会放行）");

const INSPECT_BODY = slice('name: "comfy_inspect",', 'name: "comfy_tts_form",', "comfy_inspect 的工具定义");
ok(INSPECT_BODY.includes("async execute(args, exec)"), "comfy_inspect 的 execute 收到 exec（要拿 exec.agent 记账）");
ok(INSPECT_BODY.includes("kindAsked"), "kind 归一化后交给账本判断要不要顺带放 comfy_tts_form");
ok(INSPECT_BODY.includes("args.kind.trim().toLowerCase()"), "kind 归一化就是 trim + 小写（大小写和空格不该影响放行）");
const releaseAt = INSPECT_BODY.indexOf("visibility.releaseOnInspect(exec?.agent, kindAsked)");
ok(releaseAt > INSPECT_BODY.indexOf("inspectWorkflows(wfStore, config,"), "放遮罩发生在 inspectWorkflows 之后（未知 kind 会 throw，那种情况不放）");
ok(releaseAt > INSPECT_BODY.indexOf("await attachTtsLanguages("), "放遮罩发生在整条查询 resolve 之后（execute 成功才算数）");

/* 文案两处：用户明确要求的风险点 —— 工具是在 inspect 之后的下一步出现的，不写清楚模型会原地等。 */
const INSPECT_DESC = INSPECT_BODY.slice(0, INSPECT_BODY.indexOf("parameters: {"));
ok(INSPECT_DESC.includes("TOOL VISIBILITY"), "comfy_inspect 的 description 写明了工具可见性规则");
	ok(INSPECT_DESC.includes("comfy_generate / comfy_edit / comfy_inpaint / comfy_outpaint / comfy_video"), "description 点名每个 kind 之后放出哪几个工具名（0.9.6 需求② 多一件 comfy_inpaint）");
ok(INSPECT_DESC.includes("comfy_tts_form stays hidden until"), "description 说明 comfy_tts_form 要查询覆盖 tts 才放出");
ok(INSPECT_DESC.includes("NEXT step") && INSPECT_DESC.includes("never inside the current one"), "description 写明「下一步生效、同一步不可能出现」");
ok(INSPECT_DESC.includes("does NOT mean ComfyUI lacks that capability"), "description 拦住「工具不在清单=没这个能力」的误判（用户点名的风险）");
const PARAMS_TEXT = IDX_SRC.slice(IDX_SRC.indexOf('text: "ComfyUI parameter discipline'), IDX_SRC.indexOf('name: "comfyui-workflow-skills"'));
ok(PARAMS_TEXT.includes("工具可见性（0.7.1 需求②）"), "comfyui:parameters 段补了同一条规则（走既有迟到注入注册，不新增段）");
ok(PARAMS_TEXT.includes("comfy_inspect → 下一步 → 该 kind 的生成工具"), "段里给出正确顺序");
eq(countOf(IDX_SRC, 'ctx.inject(["systemPrompt"], (scope) => registerPromptSections(scope))'), 1, "系统提示仍走迟到注入（本次只改文本，没换注册路径）");

/* ---------------------------------------------------------------- §2 restrict 主路径（真工厂 + 假 agent） */

{
	const { gate, lines, warns } = mkGate();
	const { agent, state } = fakeAgent("sess-a");
	eq(gate.armAgent(agent), "restrict", "有 restrict ⇒ 走 agent-scope 遮罩");
	eq(state.restrictCalls.length, 2, "一个 agent 装两把遮罩（生成工具一把、comfy_tts_form 一把，好分开放）");
	eq(state.restrictCalls[0].deny, [...COMFY_GENERATION_TOOLS], "第一把遮罩的 deny 名单恰是那六件生成工具");
	eq(state.restrictCalls[1].deny, [COMFY_TTS_FORM_TOOL], "第二把遮罩只遮 comfy_tts_form");
	eq(gate.modeOf(agent), "restrict", "modeOf 报 restrict");
	eq(gate.ledgerSize(), 1, "账本记了一个 agent");
	ok(lines.some((line) => line.includes("tool visibility armed for agent session:sess-a") && line.includes("已从清单遮掉")), "装载日志点名 agent 与遮掉的工具（键带 session: 前缀）");
	eq(warns.length, 0, "主路径不该有告警");

	eq(gate.gateFor({ name: "comfy_generate", agent }), undefined, "restrict 模式下 guard 不重复拦（名字根本不会递到 guard）");
	eq(gate.gateFor({ name: "present", agent }), undefined, "非 comfy 工具一律不判（present 有自己的守卫）");
	eq(gate.gateFor({ name: "read_image" }), undefined, "非 comfy 名字（也没有 agent）不判");

	const first = gate.releaseOnInspect(agent, "image");
	eq(first.released, [...COMFY_GENERATION_TOOLS], "kind=image 的 inspect 放掉那六件生成工具");
	eq(state[`dispose:${COMFY_GENERATION_TOOLS.join("|")}`], 1, "生成那把 disposer 调了一次");
	eq(state[`dispose:${COMFY_TTS_FORM_TOOL}`], undefined, "kind=image 不放 comfy_tts_form（语种纪律没读到 languages 守不住）");
	eq(gate.ledgerSize(), 1, "只放一把 ⇒ 账还在（tts 还没放）");

	const again = gate.releaseOnInspect(agent, "image");
	eq(again.released, [], "同一把不重复放（幂等）");
	eq(state[`dispose:${COMFY_GENERATION_TOOLS.join("|")}`], 1, "幂等：disposer 仍只调了一次（重复调 disposer 会让宿主 restriction 账错乱）");

	const tts = gate.releaseOnInspect(agent, "tts");
	eq(tts.released, [COMFY_TTS_FORM_TOOL], "kind=tts 的 inspect 才放 comfy_tts_form");
	eq(state[`dispose:${COMFY_TTS_FORM_TOOL}`], 1, "tts disposer 调了一次");
	eq(gate.ledgerSize(), 0, "两把都放完 ⇒ 清账");

	/* 0.9.5 #3（F1）：清账之后再 inspect 不再「什么都不放」，而是按目录门同一口径自愈补装再放开。
	   原钉（released = [] / disposer 总数恰 2）钉的是「没有账可放」这个旧实现细节；这条场景真正要保的
	   原意是【清单不会因此变短、不会叠层解不开、账本不泄漏】，所以换成下面五条：放出的仍是那七件
	   （自愈补的账照样放开）、via 写明是补出来的、装了几层就解几层、账本回到 0。
	   旧口径那个「空放」恰恰是 0.9.0 真机故障的形状（docs/0.9.4-visibility-regression.md §B3 / §E F1）。 */
	const third = gate.releaseOnInspect(agent, "");
	eq(third.released, [...COMFY_GENERATION_TOOLS, COMFY_TTS_FORM_TOOL], "0.9.5 #3：清账之后再 inspect ⇒ 自愈补装并放出那七件");
	ok(String(third.via).includes("自愈补装"), `0.9.5 #3：via 写明这次是自愈补出来的（实得 ${JSON.stringify(third.via)}）`);
	eq(state.restrictCalls.length, 4, "自愈补装又装了两把遮罩（restrict 调用累计四次）");
	eq(state.disposeCalls, 4, "装了几层就解几层（disposer 也是四次）：restrict 是 intersect 的，留下一层就等于永远解不开");
	eq(gate.ledgerSize(), 0, "自愈补出来的账走完照常清掉 ⇒ 账本不留常驻项（不泄漏）");
	ok(lines.some((line) => /\[dsh-comfyui\] tool visibility released for agent session:sess-a:.*下一步生效/.test(line)), "合同要求的诊断日志在（released for agent … + 下一步生效）");
}

{
	/* 不带 kind = 查全部，tts 也在里面 ⇒ 一次放两把。 */
	const { gate } = mkGate();
	const { agent, state } = fakeAgent("sess-all");
	gate.armAgent(agent);
	eq(gate.releaseOnInspect(agent, "").released, [...COMFY_GENERATION_TOOLS, COMFY_TTS_FORM_TOOL], "不带 kind 的 inspect 一次放两把（六件生成工具 + comfy_tts_form）");
	eq(state.disposeCalls, 2, "两把各解一次");
	eq(gate.ledgerSize(), 0, "放完清账");
}

{
	/* 0.9.5 #3（F2 + F1）：agent/disposed 先撤层再删账，清账之后的 inspect 走自愈补装。
	   旧写法（只 delete、不调 disposer）留下的形状是「账没了、层还挂在一次 agent 上」—— 探针 S2
	   （tmp/probe-0.9.4-visibility-asym.mjs）证明这个形状与真机故障同形：此后每次 inspect 都找不到账，
	   两把遮罩就永远解不开（restrict 是 intersect 的）。于是两条判据一起钉：forget 之后两把 disposer
	   各被调一次（层真撤了），且 inspect 仍能放出七件（自愈）。旧口径那两条
	   （「清账不调 disposer」「清账后空放」）是旧实现的描述，不是需求 —— 保留原意的写法见下面。 */
	const { gate, lines } = mkGate();
	const { agent, state } = fakeAgent("sess-gone");
	gate.armAgent(agent);
	eq(gate.forgetAgent(agent), true, "agent/disposed 清账返回 true");
	eq(state.disposeCalls, 2, "0.9.5 #3（F2）：清账前先撤两把遮罩（disposer 恰两次）——账不在 ⇒ 层也不在");
	eq(state[`dispose:${COMFY_GENERATION_TOOLS.join("|")}`], 1, "生成那把的 disposer 恰一次（不多不少，closeEntry 有「只调一次」保护）");
	eq(state[`dispose:${COMFY_TTS_FORM_TOOL}`], 1, "comfy_tts_form 那把的 disposer 恰一次");
	eq(gate.ledgerSize(), 0, "账已清");
	eq(gate.modeOf(agent), "none", "清账之后 modeOf 报 none：账与层一起没了");
	ok(lines.some((line) => line.includes("tool visibility ledger cleared for agent session:sess-gone") && line.includes("agent/disposed")), "清账日志点名 agent/disposed");
	const healed = gate.releaseOnInspect(agent, "tts");
	eq(healed.released, [...COMFY_GENERATION_TOOLS, COMFY_TTS_FORM_TOOL], "0.9.5 #3（F1）：清账之后的 inspect 自愈补装并放出七件（旧口径的「空放」正是那次故障的形状）");
	eq(state.restrictCalls.length, 4, "自愈补装重装两把（restrict 累计四次）");
	eq(state.disposeCalls, 4, "补出来的两把随即也解开（disposer 累计四次）：自愈不留解不开的层");
	eq(gate.ledgerSize(), 0, "自愈补出来的账照常清掉");
	eq(gate.forgetAgent(agent), false, "重复清账是 no-op");
	eq(gate.forgetAgent({ session: { id: "never-seen" } }), false, "不认识 agent 的清账不报错");
}

{
	/* 同一个 agent 二次进门（resume / clear / compaction 都会再发 agent/created）。
	   restrict 会 intersect：旧遮罩不撤，新遮罩解掉也没用 —— 必须先解旧再装新。 */
	const { gate } = mkGate();
	const { agent, state } = fakeAgent("sess-reenter");
	gate.armAgent(agent);
	const disposalsAfterFirst = state.disposeCalls;
	eq(gate.armAgent(agent), "restrict", "二次进门仍是 restrict");
	eq(state.restrictCalls.length, 4, "二次进门装了新的两把遮罩");
	eq(state.disposeCalls - disposalsAfterFirst, 2, "装新遮罩之前先解掉旧的两把（restrict intersect，留着旧账等于永远放不开）");
	eq(gate.ledgerSize(), 1, "二次进门不产生第二条账");
}

/* ---------------------------------------------------------------- §2.5 0.9.5 #3：自愈补装与撤层（T1 / T2 / T3）

   事故文档 docs/0.9.4-visibility-regression.md §B5 的探针矩阵里，与真机现场【完全同形】的两条候选是
   S2「账被删、层还活」与 S4「两个门实例」。本小节把它们的期望翻面成修复后的行为（= §E 的 T1 / T2 / T5
   套件版）：探针脚本 tmp/probe-0.9.4-visibility-asym.mjs 不在本卡 inScope（也不是电池成员），
   所以那两条的期望在这里以套件判据固化，每次回归都会跑。新判据一律是「离线假宿主」，不起真宿主。 */
{
	/* T1（= 探针 S2 的翻面）：arm → agent/disposed → 再 inspect。
	   旧写法留下的形状：层还挂在 agent 上、账却没了 ⇒ 之后每次 inspect 都是空放，那七件永久缺席。
	   现在：forget 先把层撤掉（net 归零），inspect 再自愈补装并放开，且不留解不开的层。 */
	const { gate } = mkGate();
	const { agent, state } = fakeAgent("sess-t1");
	gate.armAgent(agent, "startup");
	eq(state.restrictCalls.length - state.disposeCalls, 2, "T1：arm 之后这个 agent 上挂着两把遮罩（net = restrict − dispose = 2）");
	ok(gate.snapshot().events[0].detail.includes("source=startup"), "0.9.5 #3（F3①）：进门那条 arm 把宿主给的 source 记进了事件（以前载荷里的 source 到这里就被丢掉了）");
	eq(gate.forgetAgent(agent), true, "T1：agent/disposed 清账");
	eq(state.restrictCalls.length - state.disposeCalls, 0, "0.9.5 #3（F2）：forget 之后 net 层数归零 —— 「账不在 ⇒ 层也不在」，这正是目录门一直在做的顺序");
	const r1 = gate.releaseOnInspect(agent, "");
	eq(r1.released.length, 7, "T1：清账之后再 inspect ⇒ 七件放出（旧写法在这里永远空放）");
	eq(state.restrictCalls.length - state.disposeCalls, 0, "T1：自愈补上的两把当场也解开 ⇒ 不留解不开的层（restrict 是 intersect 的，留一层等于全遮）");
	const r2 = gate.releaseOnInspect(agent, "");
	eq(r2.released.length, 7, "T1：连着再 inspect 照样放得开（自愈可重复，不是「第一次侥幸」）");
	eq(state.restrictCalls.length, state.disposeCalls, "T1：跑完这段 restrict 与 dispose 计数相等 ⇒ 没有任何一层被落下");
	eq(gate.ledgerSize(), 0, "T1：账本不泄漏（自愈补的账按既有规则清掉）");
}

{
	/* T2（= 探针 S4 的翻面）：两台门实例共用同一个 agent（link: 模式下重载 / 崩溃恢复都会再来一次）。
	   B 从没 arm 过这个 agent ⇒ 它的账本本来就是空的：旧写法下 B 的 inspect 只留一行 miss、什么也不放，
	   这正是真机「目录三段进来了、生成工具没解锁」那种只有目录门动过的现场。现在 B 自愈补装并放开，
	   而且两台门的 instanceId 不同 ⇒ 读载荷的人能分清「回答 URL 的门」与「装遮罩的门」。 */
	const { gate: gateA } = mkGate({ instanceId: "gate-A" });
	const { gate: gateB } = mkGate({ instanceId: "gate-B" });
	const { agent, state } = fakeAgent("sess-t2");
	gateA.armAgent(agent, "startup");
	eq(gateA.releaseOnInspect(agent, "").released.length, 7, "T2：A 这台门正常走完 inspect ⇒ 七件放出");
	const viewA = visibilityDiagnosticPayload({ getGate: () => gateA, debugEnabled: false, debugPath: null, pluginVersion: "9.9.9-test" });
	const viewB = visibilityDiagnosticPayload({ getGate: () => gateB, debugEnabled: false, debugPath: null, pluginVersion: "9.9.9-test" });
	eq(viewA.instanceId, "gate-A", "T2：A 的载荷报自己的 instanceId");
	ok(viewB.instanceId === "gate-B" && viewB.instanceId !== viewA.instanceId, `0.9.5 #3（F3②）：B 的载荷报的是 B 自己（实得 ${JSON.stringify(viewB.instanceId)} vs ${JSON.stringify(viewA.instanceId)}）⇒ 「问错了门」这件事在载荷里看得见`);
	eq(viewB.ledgerSize, 0, "T2：B 的账本本来就是空的（它没 arm 过这个 agent）");
	const rB = gateB.releaseOnInspect(agent, "");
	eq(rB.released.length, 7, "T2：B 视角的 inspect 不再只留一行 miss ⇒ 自愈补装并放出七件（旧写法这一步就是那次故障的形状）");
	const viewB2 = visibilityDiagnosticPayload({ getGate: () => gateB, debugEnabled: false, debugPath: null, pluginVersion: "9.9.9-test" });
	eq(viewB2.events[0].kind, "release", "T2：B 的环里现在看得见那次放开（新→旧第一条就是 release）");
	ok(viewB2.events.some((row) => row.kind === "miss"), "T2：那次 miss 仍在环里 ⇒ 自愈不抹痕迹");
	ok(viewB2.events.some((row) => row.kind === "arm" && String(row.detail).includes("自愈补装")), "T2：B 补的那条 arm 在环里带「自愈补装」标记，跟进门那条分得开");
	eq(state.restrictCalls.length, state.disposeCalls, "T2：两台门在这个 agent 上装过的层全都解干净（不留解不开的层）");
	eq(gateA.ledgerSize() + gateB.ledgerSize(), 0, "T2：两台门的账本都不泄漏");
}

{
	/* T3：guardAll（订不到 agent/created 的退化模式）下的同形场景。验收第 1 条要求自愈覆盖这条路，
	   但这条路上【不能装 restrict】：guardAll 没有 arm 事件源，万一补上一把解不开的层（disposer 缺席
	   或 disposer 抛错），那七件会从清单里永久消失，比懒拦更糟 ⇒ 补一条与 gateFor 懒建同形的 guard 账。 */
	const { gate } = mkGate({ guardAll: true });
	const { agent, state } = fakeAgent("sess-t3");
	eq(gate.modeOf(agent), "none", "T3：guardAll 下这个 agent 从没被记过账");
	const r = gate.releaseOnInspect(agent, "");
	eq(r.released.length, 7, "T3：guardAll 下的 inspect 照样自愈放开七件（旧写法要先让 gateFor 懒建一条账才放得开）");
	eq(state.restrictCalls.length, 0, "0.9.5 #3：guardAll 的自愈【不装 restrict】——这条路上没有可靠的 disposer，装一把解不开的层比懒拦更糟");
	eq(gate.gateFor({ name: "comfy_generate", agent }), undefined, "T3：放开之后 guard 不再拦这个 agent");
	eq(gate.gateFor({ name: COMFY_TTS_FORM_TOOL, agent }), undefined, "T3：comfy_tts_form 也不再被拦（它跟着这次查询放开过）");
	eq(gate.ledgerSize(), 1, "T3：guardAll 下终态不清账（与 t13-f1 既有口径一致：一清就等于把放开的 agent 交回懒补的拦人账）");
	const t3snap = gate.snapshot();
	eq(t3snap.agents, [{ key: "session:sess-t3", mode: "guard", genOpen: true, ttsOpen: true }], "T3：自愈补的那条 guard 账在取证面里看得见，两把都已放开");
	ok(t3snap.events.some((row) => row.kind === "arm" && String(row.detail).includes("guardAll 下不装 restrict")), "T3：那条 arm 写清「guardAll 下不装 restrict」，跟 agent/created 那条与 restrict 自愈那条都分得开");
	eq(gate.forgetAgent(agent), true, "T3：agent/disposed 照样清得掉这条 guard 账");
	eq(state.disposeCalls, 0, "T3：这条路一次 disposer 都没调过（本来就没装层）");
	eq(gate.gateFor({ name: "comfy_generate", agent }), TOOL_VISIBILITY_DENY_REASON, "T3：清账之后重新先拦（不留「上一世放行」的鬼魂）");
}

/* ---------------------------------------------------------------- §3 guard 退路 */

{
	const { gate, warns } = mkGate();
	const { agent } = fakeAgent("sess-norestrict", { noRestrict: true });
	eq(gate.armAgent(agent), "guard", "agent scope 没有 restrict ⇒ 落 guard 兜底");
	eq(warns.length, 0, "restrict 缺席是合法形态，不告警也不抛");
	eq(gate.modeOf(agent), "guard", "modeOf 报 guard");
	eq(gate.gateFor({ name: "comfy_generate", agent }), TOOL_VISIBILITY_DENY_REASON, "guard 兜底：inspect 之前六件生成工具都拒");
	eq(gate.gateFor({ name: "comfy_video", agent }), TOOL_VISIBILITY_DENY_REASON, "guard 兜底：comfy_video 同样拒");
	eq(gate.gateFor({ name: COMFY_TTS_FORM_TOOL, agent }), TOOL_VISIBILITY_DENY_REASON, "guard 兜底：comfy_tts_form 也拒（要 tts 查询）");
	eq(gate.releaseOnInspect(agent, "image").released, [...COMFY_GENERATION_TOOLS], "guard 模式照样记账放行（放的是标志位，不是全局遮罩）");
	eq(gate.gateFor({ name: "comfy_generate", agent }), undefined, "inspect 之后 guard 放行生成工具");
	eq(gate.gateFor({ name: COMFY_TTS_FORM_TOOL, agent }), TOOL_VISIBILITY_DENY_REASON, "guard 模式下 tts 仍需 tts 查询才放");
	eq(gate.releaseOnInspect(agent, "tts").released, [COMFY_TTS_FORM_TOOL], "tts 查询放 comfy_tts_form");
	eq(gate.gateFor({ name: COMFY_TTS_FORM_TOOL, agent }), undefined, "放完之后 guard 不再拦 comfy_tts_form");
	eq(gate.ledgerSize(), 0, "两把都放开 ⇒ 清账");
}

{
	const { gate, warns } = mkGate();
	const { agent } = fakeAgent("sess-throw", { restrictThrows: true });
	eq(gate.armAgent(agent), "guard", "restrict 抛错 ⇒ 落 guard 兜底，不冒泡");
	ok(warns.some((line) => line.includes("被宿主拒绝") && line.includes("guard 兜底")), "restrict 被宿主拒时有告警并点名退路");
	eq(typeof gate.gateFor({ name: "comfy_edit", agent }), "string", "该 agent 的生成工具被 guard 拦住");
}

{
	const { gate, warns } = mkGate();
	const { agent } = fakeAgent("sess-nodisposer", { noDisposer: true });
	eq(gate.armAgent(agent), "guard", "restrict 成功但不返回 disposer ⇒ 按 guard 处理（放不开就得拦着）");
	eq(typeof gate.gateFor({ name: "comfy_outpaint", agent }), "string", "这种 agent 仍受 guard 保护");
	eq(warns.length, 0, "这种形态不告警");
}

{
	const { gate, warns } = mkGate();
	const { agent } = fakeAgent("sess-poison", { throwingCtx: true });
	eq(gate.armAgent(agent), "guard", "agent.ctx 是个会抛的 getter ⇒ 也不冒泡，退到 guard");
	ok(warns.some((line) => line.includes("agent.ctx.tools 取不到")), "取不到 agent.ctx 时点名原因");
	eq(typeof gate.gateFor({ name: "comfy_generate", agent }), "string", "仍然拦得住");
}

{
	/* 订不到事件（宿主没有 ctx.on）时 guardAll 模式：第一次见到某 agent 就先拦。 */
	const { gate } = mkGate({ guardAll: true });
	const { agent } = fakeAgent("sess-blind");
	eq(gate.modeOf(agent), "none", "guardAll 下没见过这个 agent 时账上是空的");
	eq(gate.gateFor({ name: "comfy_video", agent }), TOOL_VISIBILITY_DENY_REASON, "guardAll：没见过也先拦（宁可拒一次让模型去 inspect）");
	eq(gate.ledgerSize(), 1, "第一次拦的时候补记账");
	eq(gate.releaseOnInspect(agent, "image").released, [...COMFY_GENERATION_TOOLS], "guardAll：inspect 照样放行");
	eq(gate.gateFor({ name: "comfy_video", agent }), undefined, "放行后不再拦");
}

{
	/* t22 (t13-f1)：guardAll 的【终态】不能把「两把都已放开」这件事抹掉。旧写法到这里只 delete 账，
	   于是下一次 gateFor 又在懒建分支补一条【关着】的账 —— 模型 inspect 之后每次调生成工具都被重新
	   拒，只能反复 inspect。不带 kind（= 查全部）是最容易撞的常态：comfy_inspect 的 description 写着
	   省略 kind 就是查所有 kind，所以放两把是常规路径。修法是 guardAll 分支【不清账】：那条账留着
	   两把都开的标记，gateFor 走 open 标记放行，直到 agent/disposed 才清；restrict 主路照旧清账
	   （那里 gateFor 不会懒补账，且既有断言钉着「两把都放完 ⇒ 清账」）。 */
	const { gate } = mkGate({ guardAll: true });
	const { agent } = fakeAgent("sess-guardall-all");
	eq(gate.gateFor({ name: "comfy_generate", agent }), TOOL_VISIBILITY_DENY_REASON, "guardAll：inspect 之前先拦");
	eq(gate.releaseOnInspect(agent, "").released, [...COMFY_GENERATION_TOOLS, COMFY_TTS_FORM_TOOL], "guardAll：不带 kind ⇒ 一次放两把");
	eq(gate.gateFor({ name: "comfy_generate", agent }), undefined, "t13-f1：终态之后不得把生成工具重新拒（旧行为：清账 ⇒ 懒补一条拦人的账 ⇒ 这里又被拒）");
	eq(gate.gateFor({ name: "comfy_video", agent }), undefined, "t13-f1：六件生成工具都不再被拒");
	eq(gate.gateFor({ name: COMFY_TTS_FORM_TOOL, agent }), undefined, "t13-f1：comfy_tts_form 也不再被拒（它放开过）");
	eq(gate.releaseOnInspect(agent, "").released, [], "终态之后再 inspect 是空放（不谎报第二次释放）");
	eq(gate.modeOf(agent), "guard", "modeOf 报的是机制：这条记账仍是 guard 形态（两把都已开 ⇒ 什么都不拒）");
	eq(gate.ledgerSize(), 1, "guardAll 终态【不清账】：留着两把都开的这条（旧写法 delete ⇒ 下次 gateFor 懒补一条拦人的账）");
	eq(gate.forgetAgent(agent), true, "agent/disposed 清得掉这条终态记账（不留驻，不泄漏）");
	eq(gate.ledgerSize(), 0, "清账后账本为空");
	eq(gate.gateFor({ name: "comfy_generate", agent }), TOOL_VISIBILITY_DENY_REASON, "清账后同一个 key 再进门重新先拦（不留「上一世放行」的鬼魂）");
}

{
	/* t13-f1 的另一半：先 image 再 tts。第一把放完时 tts 那把还没放 ⇒ 账必须留着；第二把放完才进
	   终态，且终态不得把先前放行过的生成工具重新拒。 */
	const { gate } = mkGate({ guardAll: true });
	const { agent } = fakeAgent("sess-guardall-two-step");
	eq(gate.gateFor({ name: "comfy_generate", agent }), TOOL_VISIBILITY_DENY_REASON, "guardAll：第一次 inspect 之前拦着");
	eq(gate.releaseOnInspect(agent, "image").released, [...COMFY_GENERATION_TOOLS], "第一步只放那六件生成工具");
	eq(gate.gateFor({ name: "comfy_generate", agent }), undefined, "第一步之后生成工具可见");
	eq(gate.gateFor({ name: COMFY_TTS_FORM_TOOL, agent }), TOOL_VISIBILITY_DENY_REASON, "第一步之后 comfy_tts_form 仍拦（没拿到 languages 守不住语种纪律）");
	eq(gate.ledgerSize(), 1, "只放一把 ⇒ 账还在");
	eq(gate.releaseOnInspect(agent, "tts").released, [COMFY_TTS_FORM_TOOL], "第二步放 comfy_tts_form");
	eq(gate.gateFor({ name: "comfy_generate", agent }), undefined, "t13-f1：进终态后先前放行过的生成工具不被重新拒");
	eq(gate.gateFor({ name: COMFY_TTS_FORM_TOOL, agent }), undefined, "t13-f1：终态 comfy_tts_form 可见");
	eq(gate.ledgerSize(), 1, "t13-f1：guardAll 下终态也不清账（一清就等于把放开过的 agent 交回懒补的拦人账）");
}

{
	/* t13-f2：ctx.on 存在但【注册监听器这一步抛错】时事件永远不会来。工厂暴露 enableGuardAll()，
	   apply() 在那条 catch 里切模式（旧写法只打一行 warn，guardAll 仍是 false ⇒ 这一路既不装遮罩也
	   不懒拦 = 完全不设防，而文案写着「只能走 guard 兜底」）。这里求值测的是切换本身。 */
	const { gate, warns } = mkGate();
	const { agent: armed } = fakeAgent("sess-before-switch");
	eq(gate.armAgent(armed), "restrict", "切换之前走主路 restrict");
	eq(gate.gateFor({ name: "comfy_generate", agent: armed }), undefined, "restrict 已生效的 agent，guard 不重复拦");
	eq(gate.gateFor({ name: "comfy_video", agent: fakeAgent("sess-unseen-before").agent }), undefined, "切换之前：没见过事件的 agent 不拦（这正是 t13-f2 的空窗）");
	eq(gate.enableGuardAll(), true, "工厂暴露一次性开关（订阅抛错时 apply() 在 catch 里调它）");
	const unseen = fakeAgent("sess-unseen-after").agent;
	eq(gate.gateFor({ name: "comfy_video", agent: unseen }), TOOL_VISIBILITY_DENY_REASON, "切 guardAll 之后：没见过事件的 agent 也被懒拦");
	eq(gate.releaseOnInspect(unseen, "").released, [...COMFY_GENERATION_TOOLS, COMFY_TTS_FORM_TOOL], "懒拦之后 inspect 仍然放得开");
	eq(gate.gateFor({ name: "comfy_video", agent: unseen }), undefined, "放开之后不再拦（t13-f1 的不变量在切换之后同样成立）");
	eq(gate.enableGuardAll(), true, "开关幂等：第二次调用不会把已放开的工具重新遮上");
	eq(gate.gateFor({ name: "comfy_generate", agent: armed }), undefined, "切换也不回头拦 restrict 已生效的 agent");
	ok(warns.length === 0, "切换本身不告警（告警归 apply() 那条 catch，文案见 visibilityFallbackNotice）");
}

{
	/* t13-f2 的文案半边：两种兜底形态的文案都出自同一个纯函数，且必须与工厂实际切的模式一致 ——
	   不声称清单被改过，也不声称什么时候生效（那条路径根本没装 restrict 遮罩）。 */
	ok(WIRING.includes("visibility.enableGuardAll();"), "订阅失败那条 catch 先切 guardAll 再报文案（t13-f2）");
	eq(countOf(WIRING, "visibilityFallbackNotice("), 2, "两种兜底形态（注册抛错 / 没有 ctx.on）的文案走同一个纯函数");
	const noticeThrew = visibilityFallbackNotice("subscribe-threw", "宿主拒绝了这次订阅");
	const noticeNoOn = visibilityFallbackNotice("no-ctx-on");
	for (const [label, notice] of [["注册抛错", noticeThrew], ["没有 ctx.on", noticeNoOn]]) {
		ok(notice.includes("guardAll 兜底"), `${label}：文案点名 guardAll 兜底（说清退路是什么）`);
		ok(notice.includes("comfy_inspect"), `${label}：文案点名先查 comfy_inspect`);
		ok(notice.includes("仍在模型的工具清单里"), `${label}：文案说清工具没从清单消失（每轮 token 省不掉）`);
		ok(!notice.includes("下一步生效") && !notice.includes("已从清单遮掉"), `${label}：兜底形态不声称清单变化或生效时机（这条路径没装 restrict 遮罩）`);
	}
	ok(noticeThrew.includes("宿主拒绝了这次订阅"), "注册抛错的文案带上抛错原因（运维要能看出是哪一步失败）");
	ok(noticeNoOn.includes("没有 ctx.on"), "没有 ctx.on 的文案点名原因");
	ok(visibilityFallbackNotice("subscribe-threw") !== noticeThrew, "带不带 errorText 文案不同（原因不被静默吞掉）");
}

/* ---------------------------------------------------------------- §4 边界与不抛异常 */

{
	const { gate, warns } = mkGate();
	/* 面板直跑的替身 exec（retryExec / formExec）没有 agent：绝不能被可见性拦。 */
	const { agent } = fakeAgent("sess-panel", { noRestrict: true });
	gate.armAgent(agent);
	eq(gate.gateFor({ name: "comfy_generate" }), undefined, "exec 没有 agent ⇒ 一律不拦（那是用户点按钮：重抽按钮与 TTS 勾选卡）");
	eq(gate.gateFor({ name: COMFY_TTS_FORM_TOOL, agent: undefined }), undefined, "agent 明确 undefined ⇒ 不拦");
	const blindGate = createToolVisibilityGate({ guardAll: true });
	eq(blindGate.gateFor({ name: "comfy_generate", agent: null }), undefined, "guardAll 也不拦没有 agent 的调用");
	eq(blindGate.gateFor(undefined), undefined, "exec 整个缺失 ⇒ 不判");
	eq(blindGate.gateFor({ name: 42 }), undefined, "名字不是字符串 ⇒ 不判");

	eq(gate.armAgent(undefined), "skipped", "载荷里没有 agent ⇒ skipped，不抛");
	eq(gate.armAgent(null), "skipped", "null 同样 skipped");
	eq(gate.armAgent({}), "guard", "agent 带不上 ctx.tools ⇒ 退回 guard 兜底（照样记账，不抛）");
	ok(warns.some((line) => line.includes("没有可用的 agent")), "认不出 agent 时告警点名");
	eq(gate.releaseOnInspect(undefined, "").released, [], "releaseOnInspect 没有 agent ⇒ 空放，不抛");
	eq(gate.forgetAgent(undefined), false, "forgetAgent 没有 agent ⇒ false，不抛");
	eq(gate.modeOf(undefined), "none", "modeOf 查不到就是 none");

	/* 没有 session.id 时用对象本身做键：同一个对象只有一条账，不同对象互不干扰。 */
	const { gate: local } = mkGate();
	const one = fakeAgent(null).agent;
	const two = fakeAgent(null).agent;
	eq(local.armAgent(one), "restrict", "没有 session.id 但有 ctx.tools ⇒ restrict，键退化成对象本身");
	local.armAgent(two);
	eq(local.ledgerSize(), 2, "无 id 的两个 agent 各记一条账");
	local.armAgent(one);
	eq(local.ledgerSize(), 2, "同一个对象重复进门不翻倍");
	local.releaseOnInspect(one, "");
	eq(local.modeOf(one), "none", "放完的 agent 从账上消失");
	eq(local.modeOf(two), "restrict", "另一个 agent 不受影响（遮罩是 agent-local，不跨会话）");
}

/* ---------------------------------------------------------------- §5 0.9.1 t12：账键漂移回归 + 引用兜底 + 落盘诊断

   真机回归（用户 0.9.0 会话日志 + 队长本机 fresh session）：comfy_inspect 成功返回、目录三段已进
   system prompt（rec25 16948 → 21631 字符），工具清单里却一个生成工具都没有，模型连着 unknown tool
   之后放弃 —— 而插件这边一行日志都没打。根因：两侧算出来的账键不同。arm（agent/created）那一瞬间
   agent 还没挂 session ⇒ 键退化成 agent 对象；inspect 时同一个 agent 已带 session.id ⇒ 键是
   session:<id> ⇒ ledger.get 落空 ⇒ 两把遮罩永不撤。同一处调用的目录门有兜底（键落空就地补装并 open），
   所以三段清单出来了、工具没出来 —— 正好对上日志里「一处调用、两种结果」。
   5.1 就是那条回归针：旧字节（HEAD 的 index.js）在同一段时序下必红 —— released 是 []、disposer 一次
   没调（两把遮罩还装在宿主上）、账本里那条按对象键的遮罩一路留着、modeOf 按漂移后的键查反而报 "none"
   （=当时连日志都不知道自己在拦谁）。
   0.9.1 t20（t19 F-01）：这里原先写的复现配方「git stash 掉 index.js 的改动再跑这份套件」【不实且有害】，
   已删。两条实测理由：①这是多轮共享的工作树，`git stash` 会把 t2/t5 尚未提交的 index.js 改动一起卷走
   （本队 t7 有过同类自伤先例），代价远大于收益；②照做也到不了「5.1 的第三条起连续 FAIL」——本套件
   :29-40 那组 import（现势行号已漂到 :38-53，找 `import {` 别看行号）里 t12 才有的 createVisibilityDiagnostics，对 HEAD 字节是链接期 SyntaxError，
   node 连模块图都建不起来，§5 一行都不会执行。可复算的配方在 §6：`git -c core.autocrlf=false worktree
   add --detach .t20-scratch/pre-t12 HEAD` 取一份独立副本，再 `node tests/verify-tool-visibility.mjs
   --legacy-dir=.t20-scratch/pre-t12`；§6 只驱动旧树里【本来就有】的 createToolVisibilityGate（t19 已核
   HEAD:371 返回 armAgent / forgetAgent / releaseOnInspect / gateFor / modeOf / enableGuardAll /
   ledgerSize / agentKey，且 HEAD 的旧测试 :211 已经在用 releaseOnInspect(...).released ⇒ 两侧可同形驱动），
   于是「旧字节 RED / 现势 GREEN」能在同一次运行里对着看，CI 与人工都按注释跑得动。用完必须
   `git worktree remove --force .t20-scratch/pre-t12; git worktree prune`。 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* 5.1 主回归针：arm 时无 session.id，release 时同一个 agent 已经挂上 session.id。 */
{
	const { gate, lines } = mkGate();
	const { agent, state } = fakeAgent(null);
	eq(gate.armAgent(agent), "restrict", "t12 前提：arm 时没有 session.id ⇒ 键退化成对象，两把遮罩照常装上");
	const armKey = gate.agentKey(agent);
	agent.session = { id: "sess-drift" };
	const releaseKey = gate.agentKey(agent);
	ok(typeof armKey === "object", "t12 前提：arm 侧的账键就是那个 agent 对象");
	eq(releaseKey, "session:sess-drift", "t12 前提：宿主挂上 session 之后 release 侧算出的键变成 session:<id>");
	ok(armKey !== releaseKey, "t12 前提：两侧键确实不相等 —— 旧代码的 ledger.get 必落空，这就是回归本体");
	const rel = gate.releaseOnInspect(agent, "");
	eq(rel.released, [...COMFY_GENERATION_TOOLS, COMFY_TTS_FORM_TOOL], "t12 修复：键漂移下两把照常放出（旧代码这里 released:[] ⇒ 本条必红）");
	eq(state.disposeCalls, 2, "t12 修复：两条 disposer 各调一次，遮罩真从 agent scope 上撤了（不只是翻标志位）");
	ok(typeof rel.via === "string" && rel.via.includes("agent 引用"), "t12：回执写明这次按 agent 引用命中（落盘诊断要能回答「这次是怎么解开的」）");
	ok(lines.some((line) => line.includes("tool visibility released for agent") && line.includes("下一步生效")), "t12：释放日志照旧打，且键名用账上那一条（日志与账不错位）");
	eq(gate.modeOf(agent), "none", "t12：清账删的是命中的那条旧键 ⇒ 按新键再查不会看到一条永不释放的孤儿账");
	eq(gate.ledgerSize(), 0, "t12：账本干净（不会留一条没人能解开的遮罩）");
}

/* 5.2 引用兜底的第二条路：agent.ctx 相同（宿主递过来的 agent 句柄不保证是同一个对象）。 */
{
	const { gate } = mkGate();
	const a = fakeAgent(null).agent;
	const b = { session: { id: "sess-wrap" }, ctx: a.ctx };
	eq(gate.armAgent(a), "restrict", "t12 前提：账记在没有 id 的 agent 对象上");
	const first = gate.releaseOnInspect(b, "image");
	eq(first.released, [...COMFY_GENERATION_TOOLS], "t12：release 侧换了包装对象但 ctx 同一个 ⇒ 按 ctx 引用命中生成那把");
	ok(first.via.includes("ctx 引用"), "t12：回执区分 agent 引用与 ctx 引用（两种漂移要能分开查）");
	eq(gate.modeOf(b), "restrict", "t12：kind=image 只放生成那把 ⇒ tts 仍关着，账还在（引用扫描下 modeOf 报得出真实模式）");
	eq(gate.releaseOnInspect(b, "tts").released, [COMFY_TTS_FORM_TOOL], "t12：第二次 inspect（kind=tts）把 tts 那把也放掉");
	eq(gate.ledgerSize(), 0, "t12：两把都放开 ⇒ 按既有规则清账");
}

/* 5.3 引用扫描绝不跨 agent：不同 agent、不同 ctx ⇒ 只解自己那条。 */
{
	const { gate } = mkGate();
	const one = fakeAgent(null).agent;
	const two = fakeAgent(null).agent;
	gate.armAgent(one);
	gate.armAgent(two);
	one.session = { id: "sess-one" };
	eq(gate.releaseOnInspect(one, "").released.length, 7, "t12：按引用只命中 one 那条账");
	eq(gate.modeOf(two), "restrict", "t12：另一个 agent（不同对象、不同 ctx）不受影响 —— 跨会话解锁是明确禁止的形态");
	eq(gate.ledgerSize(), 1, "t12：账上只剩 two 那一条");
}

/* 5.4 键函数容错（三处取到哪个用哪个）+ 漂移下的重装迁移（restrict 会 intersect，旧账必须先撤）。 */
{
	const { gate } = mkGate();
	const restrictStub = () => () => {};
	const bySessionId = { sessionId: "sess-s", ctx: { tools: { restrict: restrictStub } } };
	const byId = { id: "sess-i", ctx: { tools: { restrict: restrictStub } } };
	eq(gate.agentKey(bySessionId), "session:sess-s", "t12 键容错：没有 session.id 时认 agent.sessionId");
	eq(gate.agentKey(byId), "session:sess-i", "t12 键容错：宿主注册时强制 agent.id === agent.session.id ⇒ 认 id 与认 session.id 同键");
	ok(gate.agentKey({ session: { id: "a" }, sessionId: "b", id: "c" }) === "session:a", "t12 键容错：三处都在时优先 session.id（口径唯一，不猜）");
	eq(gate.armAgent(bySessionId), "restrict", "t12：sessionId 形态照样记账");
	eq(gate.releaseOnInspect({ sessionId: "sess-s", ctx: bySessionId.ctx }, "").released.length, 7, "t12：arm / release 两侧同一个容错键 ⇒ 不用引用兜底也对得上");
	eq(gate.armAgent(byId), "restrict", "t12：agent.id 形态照样记账");
	eq(gate.modeOf({ id: "sess-i" }), "restrict", "t12：modeOf 也走同一个容错键");

	const { gate: mig, lines: migLines } = mkGate();
	const drift = fakeAgent(null);
	mig.armAgent(drift.agent);
	drift.agent.session = { id: "sess-mig" };
	eq(mig.armAgent(drift.agent), "restrict", "t12：同一个 agent 换了键二次进门（resume / clear / compaction 都会再 arm）");
	eq(mig.ledgerSize(), 1, "t12：旧键那条账被迁走，不翻倍（两条 restrict 叠着 = 只放一把等于没放）");
	ok(drift.state.disposeCalls >= 2, "t12：迁移先撤旧遮罩（dispose 先于重装）");
	ok(!migLines.some((line) => line.includes("arm 迁移旧账")), "t12：迁移只写进落盘诊断，不污染 console.log（默认关 ⇒ 一个字都不多）");
	eq(mig.releaseOnInspect(drift.agent, "").released.length, 7, "t12：迁移之后一次 inspect 仍能全放");
}

/* 5.5 开发模式判定（默认关）+ settings.json 那个键的捞法。 */
{
	eq(VISIBILITY_DEBUG_ENV, "DSH_COMFYUI_DEBUG", "t12 环境变量名（诊断旋钮与 DSH_COMFYUI_PRESET_* 同族：不进产图参数面板）");
	eq(VISIBILITY_DEBUG_FILENAME, "visibility.log", "t12 落盘文件名（跨重启保留）");
	eq(visibilityDevMode({}, {}), false, "t12：默认关 —— settings 里没有 debug、环境变量也没有");
	eq(visibilityDevMode(undefined, {}), false, "t12：settings 缺失也不开，且不抛");
	eq(visibilityDevMode({ debug: true }, {}), true, "t12：settings.json 里 debug=true ⇒ 开");
	eq(visibilityDevMode({ debug: "on" }, {}), true, "t12：debug 写成字符串 on / 1 / yes / true 都算（手改文件的人写法不统一）");
	eq(visibilityDevMode({ debug: false }, {}), false, "t12：debug=false 是明确关");
	eq(visibilityDevMode({}, { DSH_COMFYUI_DEBUG: "yes" }), true, "t12：环境变量 DSH_COMFYUI_DEBUG=yes ⇒ 开");
	eq(visibilityDevMode({}, { DSH_COMFYUI_DEBUG: "0" }), false, "t12：环境变量写 0 是关");
	/* readStored() 是白名单式逐键过滤（lib/settings.js:664 起），未登记的 debug 键读不到 ⇒ 只能从原文件捞。 */
	const sdir = mkdtempSync(join(tmpdir(), "dsh-comfyui-vis-settings-"));
	const sfile = join(sdir, "settings.json");
	writeFileSync(sfile, JSON.stringify({ baseUrl: "http://127.0.0.1:8188", debug: true }), "utf8");
	eq(rawSettingDebugValue(sfile), true, "t12：rawSettingDebugValue 捞出原文件里的 debug");
	writeFileSync(sfile, "{ not json", "utf8");
	eq(rawSettingDebugValue(sfile), undefined, "t12：settings.json 坏了 ⇒ undefined（= 没开，不抛）");
	eq(rawSettingDebugValue(join(sdir, "nope.json")), undefined, "t12：文件不存在 ⇒ undefined");
	eq(rawSettingDebugValue(undefined), undefined, "t12：连路径都拿不到 ⇒ undefined");
	rmSync(sdir, { recursive: true, force: true });
}

/* 5.6 落盘诊断本身：arm / release / miss 各一行，写明按哪个键命中；默认关 ⇒ 零磁盘动作。 */
{
	const off = createVisibilityDiagnostics({}, {});
	eq(off.enabled, false, "t12：默认（未开开发模式）⇒ 诊断器不启用");
	eq(off.path, null, "t12：不启用就没有路径（arm 日志因此不会带路径）");
	off.line("这一行不该落到任何地方");
	ok(true, "t12：不启用时 line() 不抛");
	const DIAG_FN = slice("export function createVisibilityDiagnostics(", "/** 错误转文本", "诊断工厂");
	ok(DIAG_FN.includes("tmpdir()"), "t12：默认路径落在 os.tmpdir() 下（插件两根受管根之外 ⇒ 不会污染「ComfyUI 资产」托盘）");
	ok(!DIAG_FN.includes("TMP_ROOT"), "t12：诊断文件绝不落在插件自己的 tmp 根里（那是资产托盘扫的目录）");
	ok(DIAG_FN.includes("if (visibilityDevMode(storedSettings, env) !== true)"), "t12：未开启时直接返回 no-op，一次磁盘动作都没有");

	const dir = mkdtempSync(join(tmpdir(), "dsh-comfyui-vis-log-"));
	const diag = createVisibilityDiagnostics({ debug: true }, {}, { dir });
	eq(diag.enabled, true, "t12：开了开发模式 ⇒ 诊断器启用");
	eq(diag.path, join(dir, VISIBILITY_DEBUG_FILENAME), "t12：日志文件路径（本次指到临时目录，生产默认是 os.tmpdir()/dsh-comfyui/visibility.log）");
	ok(diag.note.includes(diag.path), "t12：note 带绝对路径");
	const lines = [];
	const gate = createToolVisibilityGate({ log: (message) => lines.push(message), warn: () => {}, diag: diag.line, diagNote: diag.note });
	const armed = fakeAgent("sess-vis").agent;
	eq(gate.armAgent(armed), "restrict", "t12：正常进门（这次两侧键相同，走的是 key 主路）");
	ok(lines.some((line) => line.includes(diag.note)), "t12：arm 那行 console.log 带上了日志路径（用户不用猜开关到底生效没有）");
	const ghost = fakeAgent("sess-ghost").agent;
	const ghostOut = gate.releaseOnInspect(ghost, "");
	eq(ghostOut.released.length, 7, "0.9.5 #3（F1）：没装过遮罩的 agent ⇒ 就地自愈补装并放出七件（旧口径是空放，那正是 0.9.0 故障的形状；miss 仍照旧落盘一行）");
	eq(gate.releaseOnInspect(armed, "").released.length, 7, "t12：正常释放两把");
	await sleep(250);
	const text = readFileSync(diag.path, "utf8");
	ok(text.includes("arm key=session:sess-vis mode=restrict"), "t12：落盘里有 arm 行（带模式）");
	ok(text.includes("release miss key=session:sess-ghost"), "t12：落盘里有 miss 行 —— 0.9.0 那次回归当时唯一的静默点就在这里（自愈也不抹掉它）");
	ok(text.includes("按 key 找过，也按 agent / ctx 引用扫过"), "t12：miss 行写清找过哪些口径（键漂移 vs 真的没这个 agent）");
	ok(text.includes("release key=session:sess-vis 命中=key=session:sess-vis"), "t12：release 行写明按哪个键命中");
	ok(text.includes("命中=自愈补装（key=session:sess-ghost）"), "0.9.5 #3：自愈那次放开单独落一行，命中方式写明是自愈补出来的（跟正常命中分得开）");
	eq(gate.gateFor({ name: "comfy_generate", agent: fakeAgent("sess-guard").agent }), undefined, "t12：restrict 模式下 guard 判定照旧放行（不写 deny 行）");
	ok(readFileSync(diag.path, "utf8").split("\n").filter((line) => line !== "").length >= 3, "t12：arm / miss / release 各一行，一行一件事");
	const written = readFileSync(diag.path, "utf8");
	ok(written.split("\n").filter((line) => line.includes(" release ")).length === 3, "0.9.5 #3：一次 release 一行 ⇒ 三行（ghost 的 miss 行 + ghost 的自愈放开行 + 正常命中行），不重复刷");
	ok(written.includes("arm ") && written.includes("release miss ") && !written.includes("gateFor deny "), "t12：guard 判定只在真拦人时落一行（restrict 模式放行不写）");
	/* 这份日志要回答的就是「谁先谁后」，所以写必须串行：arm 那次要先懒建目录（多一个 await），
	   不串行就会出现「release 行排在 arm 行前面」这种时间戳倒挂，读日志的人会被骗一次。 */
	const armAt = written.indexOf(" arm key=session:sess-vis ");
	const missAt = written.indexOf(" release miss key=session:sess-ghost");
	const hitAt = written.indexOf(" release key=session:sess-vis ");
	ok(armAt >= 0 && armAt < missAt && missAt < hitAt, "t12：落盘顺序 == 调用顺序（串行尾巴，不带时间戳倒挂）");
	ok(DIAG_FN.includes("tail = tail") && DIAG_FN.includes("dirReady = null;"), "t12：写入走串行尾巴（每行等上一行），且目录没建成时不缓存失败的 promise（下一行重试）");
	rmSync(dir, { recursive: true, force: true });
}

/* 5.7 形态钉：容错口径两处一致；工厂本身仍然不碰磁盘（诊断只是函数钩子）。 */
{
	/* 0.9.10 R4 是这套容错的第三个消费者（refineAgentKeyOf：refine 账本要用同一个会话键），不是把两份收成一份的
	   借口——「各写一份不共享」这个既有决定没动，这里只是把「恰好两处」改成「恰好三处」。三处必须一字不差同口径：
	   两扇可见性门 + refine 账本认的是同一个会话，否则卡片记账与工具记账会各认各的。 */
	eq(countOf(IDX_SRC, "sid = agent.session?.id ?? agent.sessionId ?? agent.id;"), 3, "t12：三处 agentKey 同一套容错（两扇门 + 0.9.10 R4 的 refine 账本 refineAgentKeyOf；各写一份不共享是既有决定）");
	ok(GATE_FN.includes("candidate.agent === agent") && GATE_FN.includes("candidate.ctx === ctx"), "t12：release 未命中 key 时按 agent / ctx 引用扫账本");
	ok(GATE_FN.includes("const stale = lookupEntry(agent, key)"), "t12：二次进门先按引用找到旧账（旧遮罩不撤就永远解不开）");
	ok(GATE_FN.includes("agent: exec?.agent ?? null"), "t12：guardAll 懒建的账也存 agent / ctx 引用（否则事后按引用找不到）");
	/* 工厂本体单独切一段（GATE_FN 那段还包含下面新加的诊断器，那里必然有 fs 调用）。 */
	const GATE_BODY = slice("export function createToolVisibilityGate(options = {}) {", "/* ==================== 0.9.1 t12：可见性门的落盘诊断", "可见性工厂本体（不含诊断器）");
	ok(GATE_BODY.includes("appendFile(") === false, "t12：工厂内部不写文件（诊断只是注入的函数钩子 ⇒ 这套门照旧能离线驱动）");
	ok(GATE_BODY.includes("readFileSync(") === false && GATE_BODY.includes("mkdir(") === false, "t12：工厂内部不读文件也不建目录");
	ok(GATE_BODY.includes('const diag = typeof options.diag === "function"'), "t12：诊断钩子默认没有 ⇒ 默认关（工厂对磁盘零依赖）");
	ok(GATE_BODY.includes("const diagNote = typeof options.diagNote === \"string\""), "t12：arm 日志的路径尾巴也来自注入的 note，默认空串");
	ok(GATE_BODY.includes("const ctx = ctxOf(agent)"), "t12：ctx 引用扫描的读取走 ctxOf（ctx 可能是会抛的 getter）");
	ok(WIRING.includes("diag: visibilityDiag.line") && WIRING.includes("diagNote: visibilityDiag.note"), "t12：接线把诊断钩子交给工厂（磁盘动作只发生在诊断器里）");
	ok(IDX_SRC.includes("rawSettingDebugValue(settings.filePath)"), "t12：settings.json 的 debug 从原文件捞（readStored 的白名单会丢掉它）");
	ok(IDX_SRC.includes("if (visibilityDiag.enabled) console.log("), "t12：开关生效时在启动日志里点名日志文件");
}

/* ---------------------------------------------------------------- §5.8 0.9.4 I-h：只读取证面（snapshot + 有界事件环）

   这条路由要解决的是「现场读不到状态」：0.9.0 / 0.9.1 那两次真机回归里，插件侧唯一可读的东西
   是一条要 DSH_COMFYUI_DEBUG（进程环境变量）或 settings.json 里未登记的 debug 键才写得出来的日志，
   GUI 没有入口 ⇒ 支持人员只能请用户带环境变量重启再复现。GET /comfyui/visibility 把同一道门的
   账本 + 最近事件摊在浏览器里，不需要开关、不写盘、不改判定。本节的判据：
     · snapshot() 只有读、没有副作用（不调 disposer、不删账、不改标记）；
     · 四类事件（arm / release / miss / deny）都真的被记录，且 armAgent 每次调用只记一条；
     · 环有界（VISIBILITY_EVENT_LIMIT），溢出丢最旧的，返回顺序新→旧；
     · 载荷里没有 prompt、没有图片路径、没有盘符路径、没有密钥；
     · 路由排在其它 comfy 路由之前注册，且内部异常回 200 + {ok:false}，不会 500。
   路由级（真 HTTP：200 / 稳定 keys / 载荷里不出现 5xx）那条钉放在 tests/verify-0.9.3-server.mjs §V，
   那里已有 fake webServer + createServer 的现成模式；本节只钉门自己这侧。 */
{
	const { agent } = fakeAgent("sess-ring");
	const { gate } = mkGate();
	eq(typeof gate.snapshot, "function", "I-h：门导出 snapshot()（只读取证面）");
	eq(Object.keys(gate.snapshot()), ["instanceId", "activatedAt", "guardAll", "ledgerSize", "agents", "events"], "0.9.5 #3（F3②）：返回键头两枚是门自己的身份（instanceId / activatedAt），判定语义的入口一个没少");
	eq(gate.snapshot().instanceId, "test-instance", "0.9.5 #3（F3②）：instanceId 可注入（测试注固定值，生产由 randomUUID 一份门实例一次）");
	eq(gate.snapshot().activatedAt, "2026-01-01T00:00:00.000Z", "0.9.5 #3（F3②）：activatedAt 是这道门装配那一刻的 ISO 串");
	const fresh = gate.snapshot();
	eq(fresh, { instanceId: "test-instance", activatedAt: "2026-01-01T00:00:00.000Z", guardAll: false, ledgerSize: 0, agents: [], events: [] }, "I-h：空门 = 空账本 + 空事件（身份两枚照样在），不是 undefined");
	/* 0.9.5 #3（F3②）：不注入时那两枚是真值，而且【每份门实例一份】—— 载荷能分清
	   「回答 GET /comfyui/visibility 的门」与「装了遮罩的那一个门」，这正是 §D1 四种指纹里
	   「两个门实例」那条以前分不开的原因（docs/0.9.4-visibility-regression.md §E F3②）。 */
	const bareGateA = createToolVisibilityGate({});
	const bareGateB = createToolVisibilityGate({});
	ok(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(bareGateA.snapshot().instanceId)), `0.9.5 #3（F3②）：不注入时 instanceId 是一枚 UUID（实得 ${JSON.stringify(bareGateA.snapshot().instanceId)}）`);
	ok(bareGateA.snapshot().instanceId !== bareGateB.snapshot().instanceId, "0.9.5 #3（F3②）：两台门实例的 instanceId 不同（同一份包被装两次也不会混成一件事）");
	ok(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(String(bareGateA.snapshot().activatedAt)), "0.9.5 #3（F3②）：activatedAt 是 ISO 串（工厂在 activate 里建一次 ⇒ 它等于这道门的出生时刻）");
	eq(gate.eventLogSize(), 0, "I-h：没发生过任何事 ⇒ 环是空的");

	gate.armAgent(agent);
	const afterArm = gate.snapshot();
	eq(afterArm.events.length, 1, "I-h：arm 之后恰好一条事件（一次 armAgent 记一条，不重复记）");
	eq(afterArm.events[0].kind, "arm", "I-h：那条事件是 arm");
	eq(afterArm.events[0].key, "session:sess-ring", "I-h：事件里的 key 就是现成的 keyText 形态（session:<id>）");
	eq(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(afterArm.events[0].at), true, `I-h：事件时间是 ISO 串（实得 ${JSON.stringify(afterArm.events[0].at)}）`);
	ok(afterArm.events[0].detail.includes("mode=restrict"), "I-h：arm 事件的 detail 说清这次装的是 restrict（不是 guard 兜底）");
	eq(afterArm.agents, [{ key: "session:sess-ring", mode: "restrict", genOpen: false, ttsOpen: false }], "I-h：agents 一行给出键 / 模式 / 两把遮罩的开合");
	eq(afterArm.ledgerSize, 1, "I-h：ledgerSize 与 agents 行数一致");

	/* 只放一把（kind 不带 tts）⇒ 账留着，取证面正好能看到「gen 开了、tts 还开着没放」。 */
	gate.releaseOnInspect(agent, "image");
	const halfOpen = gate.snapshot();
	eq(halfOpen.events[0].kind, "release", "I-h：release 记一条事件，且它在最前（新→旧）");
	ok(halfOpen.events[0].detail.includes("genOpen=true") && halfOpen.events[0].detail.includes("ttsOpen=false"), "I-h：release 的 detail 把两把遮罩的开合写出来（用户问「这次解开了哪一把」有直接答案）");
	eq(halfOpen.agents, [{ key: "session:sess-ring", mode: "restrict", genOpen: true, ttsOpen: false }], "I-h：只放一把 ⇒ 账上那行跟着变成 genOpen=true / ttsOpen=false");

	gate.releaseOnInspect(agent, "");
	const cleared = gate.snapshot();
	eq(cleared.agents, [], "I-h：两把都放完（restrict 主路）⇒ 既有规则清账 ⇒ 取证面也不再列它");
	eq(cleared.ledgerSize, 0, "I-h：清账后 ledgerSize 归零");
	eq(cleared.events.length, 3, "I-h：清账不额外记事件（四类之外不记，agent/disposed 也不记）");

	/* miss：账不在这个门上（0.9.0 真机那条「inspect 成功但工具没出现」的唯一痕迹）。
	   0.9.5 #3（F1）之后 miss 不再是这次调用的终点：紧跟着是自愈补装的 arm 与放开 ⇒ 环里三行，
	   但【痕迹一行没少】——旧写法只留 miss 一行，读的人看见 miss 却不知道后来到底放没放。 */
	const { agent: stranger } = fakeAgent("sess-stranger");
	gate.releaseOnInspect(stranger, "");
	const strangerRows = gate.snapshot().events.slice(0, 3);
	eq(strangerRows.map((row) => row.kind), ["release", "arm", "miss"], "0.9.5 #3：一次自愈补装在环里留三行（新→旧：release / arm / miss），miss 那行没被抹掉");
	ok(strangerRows[2].detail.includes("账本里没有这个 agent"), "I-h：miss 的 detail 说清为什么放不了（按 key 找过、也按引用扫过）");
	ok(strangerRows[1].detail.includes("source=releaseOnInspect 自愈补装"), "0.9.5 #3（F3①）：自愈那条 arm 带 source，跟 agent/created 那条 arm 在环里分得开");
	ok(strangerRows[0].detail.includes("命中=自愈补装"), "0.9.5 #3：那条 release 写明命中方式是自愈补出来的（正常命中与补出来的分得开）");

	/* deny：guardAll 兜底那一路（工具仍在清单里、靠 guard 拒）。懒建的拦人账也记 arm，
	   否则账本上会凭空多出一条拦人的账却没有它的发生时刻。 */
	const { gate: guardGate } = mkGate({ guardAll: true });
	const { agent: gAgent } = fakeAgent("sess-guard");
	eq(guardGate.snapshot().guardAll, true, "I-h：guardAll 兜底在取证面里读得出来（它是「工具为什么还在清单里」的答案）");
	guardGate.gateFor({ name: "comfy_generate", agent: gAgent });
	const guarded = guardGate.snapshot();
	eq(guarded.events.map((row) => row.kind), ["deny", "arm"], "I-h：guardAll 下第一次调用记两条：先 arm（懒建拦人账）后 deny");
	ok(guarded.events[0].detail.includes("comfy_generate"), "I-h：deny 事件点名被拒的工具");
	ok(guarded.events[1].detail.includes("懒建拦人账"), "I-h：那条 arm 写明是懒建的，不跟 agent/created 那条混");
	eq(guarded.agents, [{ key: "session:sess-guard", mode: "guard", genOpen: false, ttsOpen: false }], "I-h：guardAll 的账在取证面里 mode=guard");
	guardGate.releaseOnInspect(gAgent, "");
	eq(guardGate.snapshot().agents, [{ key: "session:sess-guard", mode: "guard", genOpen: true, ttsOpen: true }], "I-h：guardAll 下终态不清账 ⇒ 取证面照样看得到两把都已放开");

	/* 有界：连打 60 次 miss，环里只剩 50 条，而且丢的是最旧的。 */
	for (let i = 0; i < 60; i += 1) {
		const { agent: churn } = fakeAgent(`sess-churn-${i}`);
		gate.releaseOnInspect(churn, "");
	}
	const bounded = gate.snapshot();
	eq(bounded.events.length, VISIBILITY_EVENT_LIMIT, `I-h：事件环有界（打 60+ 次只剩 ${VISIBILITY_EVENT_LIMIT} 条）`);
	eq(gate.eventLogSize(), VISIBILITY_EVENT_LIMIT, "I-h：环本体也被同样截断（不是只在返回时切片截短）");
	eq(bounded.events[0].key, "session:sess-churn-59", "I-h：环里最前那条就是刚发生的那条（新→旧，溢出丢最旧）");
	ok(bounded.events.some((row) => row.key === "session:sess-ring") === false, "I-h：溢出把最旧的行挤掉了，而不是把最新的挤掉");
	eq(bounded.events.every((row) => typeof row.at === "string" && typeof row.kind === "string" && typeof row.key === "string" && typeof row.detail === "string"), true, "I-h：每条事件都是 {at,kind,key,detail} 四个字符串字段");
	eq([...new Set([...bounded.events, ...guardGate.snapshot().events].map((row) => row.kind))].sort(), ["arm", "deny", "miss", "release"], "I-h：两道门的环里出现过的 kind 合起来就是那四类（没有第五种记录面）");
	eq([...new Set(bounded.events.map((row) => row.kind))].sort(), ["arm", "miss", "release"], "0.9.5 #3：溢出后残留的全是刚连打那 60 轮留下的行（每轮 miss + 自愈 arm + 自愈 release）⇒ 旧行（arm/release）确实被挤掉了；kind 仍只有那四类里的三种出现，没有第五种记录面");

	/* 载荷安全性：这条路由是给人打开的，里面不能出现 prompt、图片路径、盘符路径。 */
	const leaky = gate.snapshot().events.concat(guardGate.snapshot().events);
	ok(leaky.every((row) => /[A-Za-z]:[\\/]/.test(`${row.key} ${row.detail}`) === false), "I-h：事件里没有 Windows 盘符路径（路由不泄露绝对路径）");
	ok(leaky.every((row) => /prompt|图片|\.png|\.webp/i.test(`${row.key} ${row.detail}`) === false), "I-h：事件里没有 prompt 字样、也没有图片文件名（detail 只有 kind / 命中方式 / 工具名）");

	/* 快照没有副作用：连拍两次一模一样，且不消耗任何遮罩。 */
	const { agent: idemAgent } = fakeAgent("sess-idem");
	const idemGate = mkGate().gate;
	idemGate.armAgent(idemAgent);
	const first = idemGate.snapshot();
	const second = idemGate.snapshot();
	eq(second, first, "I-h：snapshot() 幂等（读两次一模一样，不会自己改状态）");
	eq(idemGate.ledgerSize(), 1, "I-h：拍了两次快照，账本还是那一条（没删账）");
	const poked = idemGate.snapshot();
	poked.agents.push({ key: "伪造" });
	poked.events.length = 0;
	eq(idemGate.snapshot().agents.length, 1, "I-h：返回的是副本，调用方改了动不到账本");
	eq(idemGate.snapshot().events.length, 1, "I-h：events 也是副本（清空返回数组不影响环）");

	/* 静态钉：上限只有一处定义，溢出写法有界，记录点就是那七个（四类）。 */
	eq(countOf(IDX_SRC, "export const VISIBILITY_EVENT_LIMIT = 50;"), 1, "I-h：环上限是一枚导出常量，只定义一处（测试按它钉，不写死 50）");
	ok(IDX_SRC.includes("const eventRing = [];"), "I-h：环在工厂定义时就初始化（不是懒建，避免「没建就没有取证面」）");
	eq(countOf(IDX_SRC, "while (eventRing.length > VISIBILITY_EVENT_LIMIT) eventRing.shift();"), 1, "I-h：溢出写法是有界的 shift（不写盘、不无界增长）");
	eq(countOf(IDX_SRC, "pushEvent(\"arm\""), 4, "0.9.5 #3：arm 记录点四处（armAgent 成功分支 / 载荷没有可用 agent 的跳过分支 —— 两条互斥，一次调用只记一条；第三处 guardAll 的懒建；第四处是 #3 F1 在 guardAll 下自愈补的那条 guard 账）。四处都不离开那四类 kind ⇒ 记录面没有第五种");
	eq(countOf(IDX_SRC, "pushEvent(\"release\""), 1, "I-h：release 记录点一处");
	eq(countOf(IDX_SRC, "pushEvent(\"miss\""), 2, "I-h：miss 记录点两处（没有可用 agent / 账不在）");
	eq(countOf(IDX_SRC, "pushEvent(\"deny\""), 1, "I-h：deny 记录点一处");
	eq(countOf(IDX_SRC, "pushEvent(\"forget\"") + countOf(IDX_SRC, "pushEvent(\"dispose\""), 0, "I-h：agent/disposed 刻意不记（正常清账会淹没有用行；账本现值已说明它不在了）");
	eq(countOf(IDX_SRC, "const stale = lookupEntry(agent, key)"), 1, "I-h：加了取证面也没动 t12 那段迁旧账的写法");

	/* 路由侧的形态钉（真 HTTP 那条在 verify-0.9.3-server.mjs §V）：排在前面注册、不套 500 兜底。 */
	const ROUTE_FN = slice("export function registerVisibilityDiagnosticRoute(", "/* ==================== 0.8.1 需求 2.1 (t3)", "I-h 诊断路由工厂");
	ok(IDX_SRC.includes("export const VISIBILITY_DIAGNOSTIC_ROUTE_PATH = `${ROUTE_BASE}/visibility`;"), "I-h：路由路径挂在 lib/http.js 的 ROUTE_BASE 上（不自己拼 /comfyui）");
	ok(IDX_SRC.includes('path: VISIBILITY_DIAGNOSTIC_ROUTE_PATH'), "I-h：注册用的是那枚路径常量");
	eq(countOf(IDX_SRC, "registerVisibilityDiagnosticRoute(ctx, webServer, {"), 1, "I-h：接线处只注册一次");
	ok(IDX_SRC.indexOf("registerVisibilityDiagnosticRoute(ctx, webServer, {") < IDX_SRC.indexOf("registerStatusRoutes(ctx, webServer"), "I-h：这条取证路由排在其它 comfy 路由之前注册（后面的注册炸了它也还在）");
	ok(ROUTE_FN.includes("sendJson(res, 200, payload)"), "I-h：载荷走 sendJson(res, 200, …)");
	ok(ROUTE_FN.includes("guardRoute") === false && ROUTE_FN.includes("guardedRegister") === false && ROUTE_FN.includes("sendRouteFailure") === false, "I-h：不套 guardRoute / guardedRegister（那两条的兜底是 500，与这条路由「永远 200」的契约相反）");
	ok(/catch\s*\{[^}]*\}/.test(ROUTE_FN) && ROUTE_FN.includes("ok: false"), "I-h：内部异常被收成 {ok:false,error}，不外抛");
	eq(countOf(ROUTE_FN, "sendJson(res, 500"), 0, "I-h：这条路由没有任何 500 出口");
	ok(IDX_SRC.includes("getGate: () => visibility") && IDX_SRC.includes("debugEnabled: () => visibilityDevMode(visibilityStored, process.env)") && IDX_SRC.includes("debugPath: () => visibilityDiag.path"), "I-h：接线把门、开关状态与日志路径都交给路由（每次现读，注册时不定稿）");
	ok(IDX_SRC.includes("pluginVersion: () => readPluginVersionAt(BUNDLE_DIR)"), "I-h：版本号也从包自己的 package.json 现读（不写死版本串）");

	/* 载荷本体：门没建起来 / 门齐了两种形状，外加字段清单与安全。 */
	eq(visibilityDiagnosticPayload({}), { ok: false, error: "visibility gate not initialised" }, "I-h：门没 init ⇒ {ok:false,error}，不是抛、也不是空载荷");
	/* 门自己崩了：载荷函数【会】往上抛（它只负责取数），兜底的是路由那层的 catch —— 下面这条钉的就是这个分工。 */
	let throwingGateCrashed = false;
	try {
		visibilityDiagnosticPayload({ getGate: () => { throw new Error("门自己崩了"); } });
	} catch {
		throwingGateCrashed = true;
	}
	eq(throwingGateCrashed, true, "I-h：取数崩了时载荷函数把异常交给路由（它不吞，吞是路由的活）");
	eq(visibilityDiagnosticPayload({ getGate: null }), { ok: false, error: "visibility gate not initialised" }, "I-h：getGate 是 null（门还没建起来的那种理论上状态）也说清原因");
	eq(visibilityDiagnosticPayload({ getGate: { ledgerSize: () => 0 } }), { ok: false, error: "visibility gate not initialised" }, "I-h：旧形状的门（没有 snapshot）不当成可用门，直接点名原因");
	const payloadGate = mkGate().gate;
	payloadGate.armAgent(fakeAgent("sess-payload").agent);
	payloadGate.releaseOnInspect(fakeAgent("sess-nope").agent, "");
	const payload = visibilityDiagnosticPayload({ getGate: () => payloadGate, debugEnabled: false, debugPath: null, pluginVersion: "9.9.9-test" });
	eq(Object.keys(payload), ["ok", "pluginVersion", "instanceId", "activatedAt", "guardAll", "debugEnabled", "debugPath", "ledgerSize", "eventLimit", "agents", "events"], "0.9.5 #3（F3②）：载荷字段 = 契约里那几项 + 门身份两枚（instanceId / activatedAt），既有条目一项没挪也没改名");
	eq(payload.ok, true, "I-h：正常路径 ok:true");
	eq(payload.pluginVersion, "9.9.9-test", "I-h：pluginVersion 由注入的依赖给（测试可注假值，生产注 package.json 的）");
	eq(payload.instanceId, "test-instance", "0.9.5 #3（F3②）：载荷里的 instanceId 就是回答这条 URL 的那份门实例（真机上拿它跟另一份实例比，就知道是不是问错了门）");
	eq(payload.activatedAt, "2026-01-01T00:00:00.000Z", "0.9.5 #3（F3②）：activatedAt 由门自己给出（插件不另造第二枚时间）");
	eq(payload.ledgerSize, 1, "I-h：载荷里的 ledgerSize 是账本现值");
	eq(payload.eventLimit, VISIBILITY_EVENT_LIMIT, "I-h：eventLimit 就是那枚上限常量（读的人不用猜）");
	eq(payload.events.map((row) => row.kind), ["release", "arm", "miss", "arm"], "0.9.5 #3：载荷里 events 也是新→旧（第二次 inspect 落空后自愈 ⇒ 多出 release + 自愈 arm 两行，旧写法只有 miss + arm）");
	ok(payload.events.every((row) => typeof row.at === "string" && typeof row.kind === "string" && typeof row.key === "string" && typeof row.detail === "string"), "I-h：载荷里每条事件仍是 {at,kind,key,detail} 四个字符串字段（门身份不带进事件）");
	eq(readPluginVersionAt(join(ROOT, "..", "nowhere")), null, "I-h：package.json 读不到 ⇒ pluginVersion 是 null，绝不抛");
	eq(typeof readPluginVersionAt(ROOT), "string", "I-h：仓根的 package.json 读得出版本号");
	eq(readPluginVersionAt(ROOT), JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version, "I-h：版本号真源就是 package.json（不写死版本串）");
}

/* ---------------------------------------------------------------- §6 0.9.1 t20：旧字节对照（t19 F-01 的可复算路径）

   这套对照要回答一个此前无法自动回答的问题：§5.1 那组「旧代码必红」的断言不是空转。同一段时序、同一份
   假 agent，喂给旧字节（钉死的 pre-t12 提交 4db7a0f 的 index.js）里的 createToolVisibilityGate 必须 RED，喂给现势必须 GREEN。
   它只在给旗标时跑（默认运行不建副本、不碰 git、零 child_process —— 本环境的命名管道不可开，进程内跑
   git 会被沙箱挡成 EPERM，所以 git 那两步留给外面，套件只吃路径）：

     git -c core.autocrlf=false worktree add --detach .t20-scratch/pre-t12 4db7a0f
     node tests/verify-tool-visibility.mjs --legacy-dir=.t20-scratch/pre-t12    # 期望 exit 0：里面 RED/GREEN 成对
     git -C .t20-scratch/pre-t12 -c core.autocrlf=false checkout -- index.js   # 在副本上做反证探针之后，用这条还原（不带 -c 会还原成 CRLF 版）
     git worktree remove --force .t20-scratch/pre-t12; git worktree prune       # 必须收尾，别留残副本
     node tests/verify-tool-visibility.mjs --src=<一份旧 index.js 的路径>                              # 只给一个文件时只跑 §6.1 字节自证，§6.2/§6.3 会【点名跳过】

   副本为什么必须在【仓库内】：旧 index.js 的 ./lib/ 分支要落在副本那棵树（那才是要测的旧环境），而宿主包
   @deepseek-ai/* 要从仓库根的 node_modules 解析（node 沿目录往上找）。放到系统临时目录会缺依赖。
   autocrlf=false 是必须的，而且取副本与【还原 / 重新 checkout】每一步都要带它：t20 实测不带它 checkout 出来是
   CRLF 版（pre-t12 那份 index.js 201,345 B → 203,791 B，每行多一个 CR），§6.1 的字节自证会当场红。这个陷阱是我自己
   踩到的，所以那枚针把「期望 sha / 实得 sha / 字节数」一起打出来——一眼能分清是换行符被重写还是 HEAD 前进了。
   --src=<path to 一个旧 index.js> 是同一件事的低配入口（只有 index.js 一个文件时 ./lib/ 的相对 import 会
   落回现势树 ⇒ 那种用法只够看 §6.2 的链接期探针，跑不了 §6.3 的行为对照，所以 --src 单独给时套件会点名
   这件事，不会假装跑全了）。
   注意：这一节会在同一进程里 import 两份 index.js（现势 + 旧树）。index.js 的顶层只定义不激活（activate
   由宿主调），且旧那份的 settings 路径落在它自己那棵树里，互不干扰；§6 排在最后，就算有副作用也不会污染
   前面 §1-§5 的结论。 */

/* 6.0 自读钉（默认运行也跑）：不实配方不能写回来，核实过的配方不能丢。 */
{
	const selfSrc = readFileSync(fileURLToPath(import.meta.url), "utf8");
	ok(/想复核[^\n]{0,20}git ?stash/.test(selfSrc) === false, "t20（F-01）：套件里不得再有「先 stash 再跑这份套件」这种指示——它会把 t2/t5 未提交的 index.js 一起卷走，而且照做也跑不到 §5");
	ok(/复现配方「git stash 掉 index\.js 的改动再跑这份套件」【不实且有害】/.test(selfSrc), "t20（F-01）：那条不实配方必须以【点名 + 标实 + 已删】的形式留档（只删不写，下一个人还会照着旧报告写回来）");
	ok(/git worktree add --detach/.test(selfSrc), "t20：核实过的取副本配方（git -c core.autocrlf=false worktree add --detach）写在套件里，人和 CI 都照着能跑");
	ok(/worktree remove --force/.test(selfSrc) && /worktree prune/.test(selfSrc), "t20：配方自带收尾（不留残副本，也不留 .git/worktrees 里的悬挂登记）");
	ok(selfSrc.includes("--legacy-dir="), "t20：旧字节对照有旗标入口（不靠口头复现）");
	ok(selfSrc.includes("--src=") && /完整副本树/.test(selfSrc), "t20：两种旗标的分工（--legacy-dir=一棵完整副本树 / --src 只够 §6.1 字节自证）写在套件注释里，不靠事后澄清");
	ok(selfSrc.includes("does not provide an export named"), "t20：链接期 SyntaxError 的实测文案留在套件里，后人不必重新踩一遍");
	ok(IDX_SRC.includes("export function createVisibilityDiagnostics("), "t20：现势 index.js 确实导出那个符号 ⇒ 本套件顶部那组 import 只在 t12 之后的字节上合法（这正是不能整份对 HEAD 跑的原因）");
}

const LEGACY_DIR_FLAG = "--legacy-dir=";
const LEGACY_SRC_FLAG = "--src=";
/* 注释里留档的对照锚点：HEAD 4db7a0f 的 index.js 的 git blob sha1（t19 与我各自独立重算过同一枚）。
   它不是判据（HEAD 会前进），只是让人一眼看出跑的是哪一枚字节。 */
const PRE_T12_INDEX_BLOB = "63d144b87564db0e60f48b2a75637688d943471a";

/* 6.1 旗标与字节自证：两侧必须是不同字节，且旧那份确实没有 t12 的导出。 */
{
	const dirArg = process.argv.find((item) => item.startsWith(LEGACY_DIR_FLAG));
	const srcArg = process.argv.find((item) => item.startsWith(LEGACY_SRC_FLAG));
	if (dirArg === undefined && srcArg === undefined) {
		console.log("t20 旧字节对照：本次未跑（不带旗标时不建副本）。要跑：git -c core.autocrlf=false worktree add --detach .t20-scratch/pre-t12 4db7a0f && node tests/verify-tool-visibility.mjs --legacy-dir=.t20-scratch/pre-t12");
	} else {
		const legacyIndex = srcArg !== undefined
			? (isAbsolute(srcArg.slice(LEGACY_SRC_FLAG.length)) ? srcArg.slice(LEGACY_SRC_FLAG.length) : resolve(ROOT, srcArg.slice(LEGACY_SRC_FLAG.length)))
			: join(resolve(ROOT, dirArg.slice(LEGACY_DIR_FLAG.length)), "index.js");
		ok(existsSync(legacyIndex), `t20：旧字节入口存在（${legacyIndex}）`);
		const gitBlobSha = (bytes) => createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${bytes.length}\u0000`, "utf8"), bytes])).digest("hex");
		const legacyBytes = readFileSync(legacyIndex);
		const workBytes = readFileSync(join(ROOT, "index.js"));
		const legacySha = gitBlobSha(legacyBytes);
		const workSha = gitBlobSha(workBytes);
		/* 0.9.1 t19 实测 pre-t12 提交 4db7a0f 的 index.js blob 就是这一枚。0.9.5 #3（t4）起，配方直接把这枚
		   基线钉在 4db7a0f 上（不再写 HEAD）：HEAD 早已把 t12 的引用扫描并进来了，拿 HEAD 当对照会让
		   「旧字节」与「现势」行为相同 ⇒ §6 那组 RED 期望翻红（0.9.5 实测 9 条），那是基线选错不是回归。
		   下面那条「旧那份没有 createVisibilityDiagnostics」仍然不随 HEAD 前进而失效。 */
		console.log(`t20 旧字节对照：legacy blob sha1=${legacySha}（${legacyBytes.length} B；钉死的 pre-t12 基线 4db7a0f 是 ${PRE_T12_INDEX_BLOB} / 201,345 B）/ 现势 index.js=${workSha}（${workBytes.length} B）`);
		ok(legacySha !== workSha, "t20：旧副本与现势 index.js 字节不同 ⇒ 这套对照不是自己对自己");
		const legacyText = legacyBytes.toString("utf8");
		const legacyHasDebugExport = legacyText.includes("export function createVisibilityDiagnostics(");
		if (legacyHasDebugExport === false) {
			ok(legacySha === PRE_T12_INDEX_BLOB, `t20：旧副本必须就是钉死的那枚 pre-t12 字节（4db7a0f 的 index.js）（期望 ${PRE_T12_INDEX_BLOB}，实得 ${legacySha} / ${legacyBytes.length} B）。对不上最常见的原因是副本被换行符重写了一遍（其次才是 ref 给错：给了 HEAD 而不是 4db7a0f）：取副本与还原都必须带 -c core.autocrlf=false，不带它 checkout 出来是 CRLF 版（实测 201,345 B → 203,791 B），对照的字节自证就该红——这条针 t20 当场踩过一次，不是摆设`);
		} else {
			console.log("t20：旧那份【有】createVisibilityDiagnostics ⇒ 这是变异副本用法（把 t12 的兜底拆掉再跑对照）：链接期探针跳过，§6.3 照跑；此时旧字节那一侧的断言【应当变红】——它不变红才说明那组断言在空转。");
		}

		/* 6.2 链接期探针（只在旧那份真的没有那个导出时跑）：把「对 HEAD 字节跑这份套件会先在链接期炸」这条
		   事实钉住，而不是写在注释里当口头。探针文件写在旧副本目录里（用完删），只 import 旧树没有的导出。 */
		const legacyDir = dirname(legacyIndex);
		/* --legacy-dir 给的是【一棵完整副本树】（里面有 lib/）⇒ 旧 index.js 的 ./lib/* 在副本那侧解析；
		   --src 只给一个文件时它自己的依赖落空 ⇒ 只能跑 §6.1 的字节自证，§6.2/§6.3 必须【点名跳过】，
		   不能假装跑过（t19 的对照副本也是这么要求的）。 */
		const legacyTreeComplete = existsSync(join(legacyDir, "lib"));
		if (legacyTreeComplete === false) {
			console.log(`t20：${legacyDir} 里没有 lib/ ⇒ 这份旧 index.js 自己的 ./lib/* 依赖落空 ⇒ §6.2 与 §6.3 跳过（--src 只给一个文件时只能到 §6.1）。要跑全套对照请把旗标换成 --legacy-dir=<一棵完整副本树>。`);
		}
		if (legacyHasDebugExport === false && legacyTreeComplete === true) {
			const probePath = join(legacyDir, "dsh-t20-link-probe.mjs");
			let linkError = null;
			try {
				writeFileSync(probePath, `import { createVisibilityDiagnostics } from "./${basename(legacyIndex)}";\nexport const probed = createVisibilityDiagnostics;\n`, "utf8");
				try {
					await import(pathToFileURL(probePath).href);
				} catch (error) {
					linkError = error;
				}
			} finally {
				rmSync(probePath, { force: true });
			}
			ok(linkError !== null, "t20（F-01）：在旧字节目录里静态 import t12 才有的导出必须被拒——所以 0.9.0 那种「整份套件对 HEAD 跑」的路子根本进不到 §5");
			ok(linkError instanceof SyntaxError, `t20：而且炸在【链接期】（SyntaxError），不是运行期：实得 ${linkError?.constructor?.name ?? "无异常"}`);
			ok(String(linkError?.message).includes("does not provide an export named"), "t20：报错文案就是 t19 实测的那句 does not provide an export named（钉住机制，不钉住我的复述）");
			ok(String(linkError?.message).includes("createVisibilityDiagnostics"), "t20：报错点名的正是那个导出名");
			ok(existsSync(probePath) === false, "t20：探针文件收尾删掉（不留残）");
		}

		/* 6.3 行为对照：只驱动旧树里【本来就有】的 createToolVisibilityGate（HEAD:371 那行返回
		   armAgent / forgetAgent / releaseOnInspect / gateFor / modeOf / enableGuardAll / ledgerSize / agentKey，
		   旧测试 :211 已经在用 releaseOnInspect(...).released ⇒ 两侧可以同形驱动）。 */
		let legacy = null;
		/* §6.3 要 import 旧那份，它得能解析自己的 ./lib/* ⇒ 只有完整副本树（--legacy-dir）跑得动；
		   单文件 --src 已在上文点名跳过，不假装跑过。 */
		if (legacyTreeComplete === true) try {
			legacy = await import(pathToFileURL(legacyIndex).href);
		} catch (error) {
			ok(false, `t20：旧副本的 index.js import 失败（多半是副本不在仓库内 ⇒ ./lib/ 或宿主包 node_modules 解析不到）：${error?.message ?? error}`);
		}
		if (legacy !== null) {
			ok(typeof legacy.createToolVisibilityGate === "function", "t20：旧字节里就有 createToolVisibilityGate ⇒ 对照只需要这一个入口，不需要旧树没有的新导出");
			eq(legacy.createVisibilityDiagnostics, undefined, "t20：旧字节的命名空间里没有 createVisibilityDiagnostics（§6.2 那条 SyntaxError 的命名空间版证据）");
			eq([...legacy.COMFY_GENERATION_TOOLS], [...COMFY_GENERATION_TOOLS], "t20：两侧遮的是同四个名字 ⇒ 同一份假 agent 喂两边才算对照");

			/* 同一段时序：arm 时没有 session.id（键退化成对象）→ 宿主挂上 session.id → 一次不带 kind 的
			   comfy_inspect。现势靠引用兜底解开，旧字节 ledger.get 落空。 */
			const runDriftControl = (factory) => {
				const lines = [];
				const gate = factory({ log: (message) => lines.push(message), warn: (message) => lines.push(`warn:${message}`) });
				const { agent, state } = fakeAgent(null);
				const armed = gate.armAgent(agent);
				const armKey = gate.agentKey(agent);
				const linesBeforeRelease = lines.length;
				agent.session = { id: "sess-t20-drift" };
				const rel = gate.releaseOnInspect(agent, "");
				const snapshot = {
					armed,
					armKeyIsObject: typeof armKey === "object",
					released: Array.isArray(rel?.released) ? rel.released : [],
					via: rel?.via ?? null,
					restrictCalls: state.restrictCalls.length,
					disposeCalls: state.disposeCalls,
					ledgerSize: gate.ledgerSize(),
					modeAfterDrift: gate.modeOf(agent),
					releaseLogLines: lines.length - linesBeforeRelease,
				};
				/* resume / clear / compaction 都会再 arm 一次。旧字节按漂移键找不到旧账 ⇒ 遮罩叠加、
				   上一条 disposer 永远拿不回来（restrict 是 intersect，叠两层只解一层 = 没解）。 */
				gate.armAgent(agent);
				snapshot.afterSecondArm = { restrictCalls: state.restrictCalls.length, disposeCalls: state.disposeCalls, ledgerSize: gate.ledgerSize() };
				return snapshot;
			};
			const red = runDriftControl(legacy.createToolVisibilityGate);
			const green = runDriftControl(createToolVisibilityGate);
			console.log(`t20 旧字节对照：旧字节 RED(released=${red.released.length}, disposer=${red.disposeCalls}, 账本=${red.ledgerSize}, modeOf=${red.modeAfterDrift}, 释放日志=${red.releaseLogLines} 行) / 现势 GREEN(released=${green.released.length}, disposer=${green.disposeCalls}, 账本=${green.ledgerSize}, 命中=${JSON.stringify(green.via)}, 释放日志=${green.releaseLogLines} 行)`);
			for (const [side, snap] of [["旧字节", red], ["现势", green]]) {
				eq(snap.armed, "restrict", `t20 ${side}：两把遮罩照常装上（restrict 主路，不是 guard 兜底）`);
				ok(snap.armKeyIsObject, `t20 ${side}：arm 那一刻没有 session.id ⇒ 账键退化成 agent 对象（前提成立，两侧都成立才有对照可言）`);
				eq(snap.restrictCalls, 2, `t20 ${side}：arm 只装了两次 restrict（不叠加）`);
			}
			eq(red.released, [], "t20 旧字节 = RED：键漂移下 releaseOnInspect 什么都没放出（=用户那次「comfy_inspect 成功但生成工具还是不出现」）");
			eq(red.disposeCalls, 0, "t20 旧字节 = RED：disposer 一次没调 ⇒ 两把遮罩还装在假宿主上，从这一步往后永远解不开");
			eq(red.ledgerSize, 1, "t20 旧字节 = RED：账本里那条按对象键的遮罩一路留着（孤儿账，没人再能按 session:<id> 找到它）");
			eq(red.modeAfterDrift, "none", "t20 旧字节 = RED：按漂移后的键查 modeOf 反而报 none（失明——当年连日志都不知道自己在拦谁）");
			eq(red.releaseLogLines, 0, "t20 旧字节 = RED：miss 分支零日志（t19 说「完全静默」就是在这一句上）");
			eq(red.via, null, "t20 旧字节 = RED：旧字节没有 via 这个字段 ⇒ 它连自己是按哪个键命中的都报不出");
			eq(red.afterSecondArm, { restrictCalls: 4, disposeCalls: 0, ledgerSize: 2 }, "t20 旧字节 = RED：二次 arm 只会在 intersect 上再叠一层，两条旧 disposer 永远拿不回来（这就是 t12 要在 arm 里先迁旧账的理由）");
			ok(green.released.length === 5 && [...green.released].sort().join(",") === [...COMFY_GENERATION_TOOLS, COMFY_TTS_FORM_TOOL].sort().join(","), "t20 现势 = GREEN：一次 inspect 把五个名字全放出来");
			ok(typeof green.via === "string" && green.via.includes("agent 引用"), "t20 现势 = GREEN：按 agent 引用命中旧账（回执可审计，不是碰巧解开）");
			eq(green.disposeCalls, 2, "t20 现势 = GREEN：两条 disposer 各调一次，遮罩真从 agent scope 上撤了");
			eq(green.ledgerSize, 0, "t20 现势 = GREEN：账清干净（不留一条没人能解开的遮罩）");
			eq(green.modeAfterDrift, "none", "t20 现势 = GREEN：这里的 none 是【账已清】，与旧字节那个「失明 none」靠 disposer/账本区分（旧字节 disposer=0/账本=1，现势 2/0）");
			ok(green.releaseLogLines >= 1, "t20 现势 = GREEN：释放这一路至少打一行日志（旧字节那一行都没有）");
			ok(red.released.length === 0 && green.released.length === 5, "t20 核心对照：同一段时序旧字节 released:0、现势 released:5 ⇒ §5.1 那组断言不是空转（这就是 t19 F-01 要的复算路径）");
			ok(red.disposeCalls === 0 && green.disposeCalls === 2, "t20 核心对照：旧字节遮罩永不撤、现势两条都撤 ⇒ 症状与修复各在自己那侧成立");
		}
	}
}

console.log(`verify-tool-visibility: ${checks} checks passed, ${fails} FAILED`);
process.exit(fails > 0 ? 1 : 0);
