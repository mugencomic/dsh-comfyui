#!/usr/bin/env node
/* 0.7.1 需求② (t8): 工具可见性 —— 四个生成工具 + comfy_tts_form 默认不进模型的工具清单，
   comfy_inspect 成功之后才放出。这份套件钉的是「账本」这层：
     · agent/created 到达时 restrict 收到哪几个名字（恰四个生成工具，另一次恰 comfy_tts_form）；
     · inspect 之后 disposer 恰被调一次（幂等，二次放不二次调），kind=tts/不带 kind 才顺带放 tts；
     · agent/disposed 只清账，不重复调 disposer（agent scope 自带撤销）；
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
   「已订阅 agent/created」），以及中途调 disposer 是不是下一步生效。 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { COMFY_GENERATION_TOOLS, COMFY_TTS_FORM_TOOL, TOOL_VISIBILITY_DENY_REASON, createToolVisibilityGate, visibilityFallbackNotice } from "../index.js";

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

/** 把工厂接上假宿主：日志与告警都收进数组，断言只看数组。 */
function mkGate(options = {}) {
	const lines = [];
	const warns = [];
	const gate = createToolVisibilityGate({
		log: (message) => lines.push(message),
		warn: (message) => warns.push(message),
		guardAll: options.guardAll === true,
	});
	return { gate, lines, warns };
}

/* ---------------------------------------------------------------- §1 常量与接线（源码钉） */

eq([...COMFY_GENERATION_TOOLS], ["comfy_generate", "comfy_edit", "comfy_outpaint", "comfy_video"], "被遮的生成工具名单就是那四个，顺序也钉住");
eq(COMFY_TTS_FORM_TOOL, "comfy_tts_form", "comfy_tts_form 的名字常量");
ok(typeof TOOL_VISIBILITY_DENY_REASON === "string" && TOOL_VISIBILITY_DENY_REASON.includes("comfy_inspect") && TOOL_VISIBILITY_DENY_REASON.includes("下一步"), "guard 兜底的拒绝理由点名了 comfy_inspect 与「下一步」这层时序");

eq(countOf(IDX_SRC, `name: "comfy_inspect",`), 1, "comfy_inspect 仍注册 1 次");
eq(countOf(IDX_SRC, `name: "comfy_tts_form",`), 1, "comfy_tts_form 仍注册 1 次");
eq(countOf(IDX_SRC, 'name: "comfy_generate",'), 1, "comfy_generate 仍注册 1 次");
eq(countOf(IDX_SRC, 'name: "comfy_edit",'), 1, "comfy_edit 仍注册 1 次");
eq(countOf(IDX_SRC, 'name: "comfy_outpaint",'), 1, "comfy_outpaint 仍注册 1 次");
eq(countOf(IDX_SRC, 'name: "comfy_video",'), 1, "comfy_video 仍注册 1 次");
eq(countOf(IDX_SRC, "ctx.tools.register("), 3, "注册点仍是三处（registerComfyTool 里一处 + 两个只读工具各一处）：可见性靠遮罩不靠摘注册");
eq(countOf(IDX_SRC, "registerComfyTool("), 6, "registerComfyTool 的定义 + 四次调用 + 注释里那处提及都未变（四个生成工具仍走同一条注册路径）");
eq(countOf(IDX_SRC, "ctx.tools.guard("), 2, "guard 两处：present 资产守卫 + 本次的可见性兜底通道");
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
ok(WIRING.includes("try {\n\t\t\t\t\tvisibility.armAgent(payload?.agent);"), "agent/created 监听器内部再兜一层 try");
ok(WIRING.includes("try {\n\t\t\t\t\tvisibility.forgetAgent(payload?.agent);"), "agent/disposed 监听器内部再兜一层 try");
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
ok(INSPECT_DESC.includes("comfy_generate / comfy_edit / comfy_outpaint / comfy_video"), "description 点名每个 kind 之后放出哪几个工具名");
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
	eq(state.restrictCalls[0].deny, [...COMFY_GENERATION_TOOLS], "第一把遮罩的 deny 名单恰是那四个生成工具");
	eq(state.restrictCalls[1].deny, [COMFY_TTS_FORM_TOOL], "第二把遮罩只遮 comfy_tts_form");
	eq(gate.modeOf(agent), "restrict", "modeOf 报 restrict");
	eq(gate.ledgerSize(), 1, "账本记了一个 agent");
	ok(lines.some((line) => line.includes("tool visibility armed for agent session:sess-a") && line.includes("已从清单遮掉")), "装载日志点名 agent 与遮掉的工具（键带 session: 前缀）");
	eq(warns.length, 0, "主路径不该有告警");

	eq(gate.gateFor({ name: "comfy_generate", agent }), undefined, "restrict 模式下 guard 不重复拦（名字根本不会递到 guard）");
	eq(gate.gateFor({ name: "present", agent }), undefined, "非 comfy 工具一律不判（present 有自己的守卫）");
	eq(gate.gateFor({ name: "read_image" }), undefined, "非 comfy 名字（也没有 agent）不判");

	const first = gate.releaseOnInspect(agent, "image");
	eq(first.released, [...COMFY_GENERATION_TOOLS], "kind=image 的 inspect 放掉四个生成工具");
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

	const third = gate.releaseOnInspect(agent, "");
	eq(third.released, [], "清账之后再 inspect 什么都不放（没有账可放，也不报错）");
	eq(state.disposeCalls, 2, "总 disposer 调用恰两次（两把各一次）");
	ok(lines.some((line) => /\[dsh-comfyui\] tool visibility released for agent session:sess-a:.*下一步生效/.test(line)), "合同要求的诊断日志在（released for agent … + 下一步生效）");
}

{
	/* 不带 kind = 查全部，tts 也在里面 ⇒ 一次放两把。 */
	const { gate } = mkGate();
	const { agent, state } = fakeAgent("sess-all");
	gate.armAgent(agent);
	eq(gate.releaseOnInspect(agent, "").released, [...COMFY_GENERATION_TOOLS, COMFY_TTS_FORM_TOOL], "不带 kind 的 inspect 一次放五个工具");
	eq(state.disposeCalls, 2, "两把各解一次");
	eq(gate.ledgerSize(), 0, "放完清账");
}

{
	/* agent/disposed：只清账，不重复解（agent scope 自己会撤销遮罩）。 */
	const { gate, lines } = mkGate();
	const { agent, state } = fakeAgent("sess-gone");
	gate.armAgent(agent);
	eq(gate.forgetAgent(agent), true, "agent/disposed 清账返回 true");
	eq(state.disposeCalls, 0, "清账不调 disposer（scope 自带撤销，重复调是多余的副作用）");
	eq(gate.ledgerSize(), 0, "账已清");
	ok(lines.some((line) => line.includes("tool visibility ledger cleared for agent session:sess-gone") && line.includes("agent/disposed")), "清账日志点名 agent/disposed");
	eq(gate.releaseOnInspect(agent, "tts").released, [], "清账之后的 inspect 不放任何东西");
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

/* ---------------------------------------------------------------- §3 guard 退路 */

{
	const { gate, warns } = mkGate();
	const { agent } = fakeAgent("sess-norestrict", { noRestrict: true });
	eq(gate.armAgent(agent), "guard", "agent scope 没有 restrict ⇒ 落 guard 兜底");
	eq(warns.length, 0, "restrict 缺席是合法形态，不告警也不抛");
	eq(gate.modeOf(agent), "guard", "modeOf 报 guard");
	eq(gate.gateFor({ name: "comfy_generate", agent }), TOOL_VISIBILITY_DENY_REASON, "guard 兜底：inspect 之前四个生成工具都拒");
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
	eq(gate.gateFor({ name: "comfy_video", agent }), undefined, "t13-f1：四个生成工具都不再被拒");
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
	eq(gate.releaseOnInspect(agent, "image").released, [...COMFY_GENERATION_TOOLS], "第一步只放四个生成工具");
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

console.log(`verify-tool-visibility: ${checks} checks passed, ${fails} FAILED`);
process.exit(fails > 0 ? 1 : 0);
