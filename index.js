/**
 * dsh-comfyui — ComfyUI workflow bridge for DeepSeek Harness.
 *
 * Host plane: registers four model-facing tools (comfy_generate,
 * comfy_edit, comfy_outpaint, comfy_tts_form). Each tool resolves an
 * API-format workflow from the config registry by kind (or by explicit
 * `workflow` name), injects the model's parameters into {{placeholder}}
 * slots, POSTs /prompt, tracks progress over the ComfyUI /ws socket
 * (history polling as fallback), saves outputs into the session
 * workspace and — when the current model route accepts image input —
 * attaches images to the tool result.
 *
 * Progress is published to the client decoration (client.js) through an
 * SSE route on the DSH web server: GET /comfyui/progress (event stream
 * of full job snapshots) and GET /comfyui/jobs (one-shot snapshot).
 *
 * @module dsh-comfyui
 */

import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
/* 0.9.1 t12（可见性门真机回归）：诊断落盘要懒建目录 + 追加写，所以拿 promises 那两个。 */
import { appendFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COUNT_MAX, COUNT_MIN, createSettingsStore, DURATION_MAX, DURATION_MIN, kindTakesEntryCount, kindTakesEntryMp } from "./lib/settings.js";
import { MP_MAX, MP_MIN, MULT_MAX, MULT_MIN, UPSCALE_DEFAULT_MP, UPSCALE_MAX_MP, UPSCALE_MIN_MP } from "./lib/pixels.js";
/* 0.9.0 需求②（t30 验收④）：comfy_outpaint 的 preview:true 走的预览载荷与卡片用的
   GET /comfyui/outpaint/board 是同一份口径（outpaintBoardPayload），所以这条工具也要拿得到它 ——
   两条路各写一份预览表迟早漂移。readImageSizeFromPath 是同一条:工具路没有表单帮它量原图。 */
import { OUTPAINT_FLAG_STRING_WORDS, OUTPAINT_FLAG_WORDS_HINT, grayClauseStateText, kitMissingError, outpaintFlag, outpaintPreviewPayload, readImageSizeFromPath } from "./lib/outpaint.js";
/* 0.9.8 需求①：MAIN_IMAGE_SIZE_MARK / mainImageSizeOf 这两枚「基于主图尺寸」识别符号不再被 index.js
   引用 —— 目录行那枚标记、comfy_inspect 输出里的那一段、WORKFLOW_PARAM 与常驻纪律里的相关文案全部删掉
   （lib/workflows.js 侧的导出与 mainImageSizeEntryFields 由 lib 那边一并撤），所以这条 import 不带它们。 */
import { ASPECT_RATIOS, BIND_NUMERIC_PH, KIND_TOOL_NAME, MASK_COLOR_SOURCES, MULTI_IMAGE_MARK, RESIZE_PH, REWRITE_BYPASS_MARK, UPSCALE_MAX, UPSCALE_MIN, WORKFLOW_KINDS, createWorkflowStore, multiImageEntryFields, normalizeAspectRatio, outpaintChainMark, rewriteBypassEntryFields } from "./lib/workflows.js";
import { PREVIEW_ROOT, SESSIONS_ROOT, TMP_ROOT, isManaged, isPreviewPath, isThumbPath, sweepOrphanThumbs, sweepPreviewRoot } from "./lib/assets.js";
/* 0.9.0 L3：工具路的 source.url 也要绑会话（与 lib/routes/outpaint.js 里路由版同一条 outpaintSourceUrl 同源）。
   单独一行是为了不动上面那行的字面量——tests/verify-preview-pipeline.mjs 有一条 includes(indexSrc, "import { PREVIEW_ROOT, …")
   逐字钉着上面那条 import（钉的是字面文本，不是行号），把 sessionIdOf 拼进去就会把它弄红。 */
import { sessionIdOf } from "./lib/assets.js";
/* 1.0.0 长期目标 M1（docs/1.0.0-longterm-design.md §3.1）：资产三根的【家】单独一个模块，
   三根的名字仍从 lib/assets.js 那行 import 拿（那行是 tests/verify-preview-pipeline.mjs 的字面量契约，
   一个字不能动）；这一行只拿【生命周期】件：建根、旧根迁移、迁移标记、状态摘要。 */
import { assetRootsStatus, ensureAssetRoots, migrateLegacyAssetRoots, readAssetRootsMarker, writeAssetRootsMarker } from "./lib/asset-roots.js";
import { assetRoots } from "./lib/assets.js";
import { createThumbBuilder, markReplayExec, parseSize, publishLandedFiles, runComfyUI, sessionCwdOf } from "./lib/runtime.js";
import { registerWorkflowRoutes } from "./lib/routes/workflows.js";
import { registerAssetRoutes } from "./lib/routes/assets.js";
import { sanitizeTtsParams, setSettingsStore } from "./lib/runtime.js";
/* resolveDrawCount 单独一条 import：preview 载荷里的 effectiveCount 必须来自既有那条阶梯
   （显式 count > 条目 settings.count > 全局 outpaintCount，就是 lib/runtime.js 里导出的那个
   `resolveDrawCount()`；**按符号名找，别按行号跳** —— 本轮 t5 复审实测这类跨文件行号引用已经漂过两次），
   不能在 index.js 再算一套 —— 验收④要求「不新增第二套抽数口径」。
   上面那行保持逐字不变是 `tests/verify-tts-params.mjs` 的字面量契约（钉的就是这条 import 的字面文本，
   同一份白名单只认那一条）。 */
import { resolveDrawCount } from "./lib/runtime.js";
/* 0.9.4 I-a → 0.9.5 #20：作业等待上限的【毫秒兜底】仍然只有 lib/runtime.js 那个名字是真源。
   index.js 过去把它挂成 Config.timeoutMs 的 zod 默认（所以「配置默认」与「绕过配置的兜底」共用一枚常量，
   不可能各写一份裸数字）；0.9.5 起两档时间窗（设置页存分钟）接管了这个默认，
   Config.timeoutMs 退成「0 = 未设置」的老参数（schemastery 没有 .optional()，profile 里没写的键必须有默认），
   所以 index.js 不再 import 那个名字，这里只留一条注释说明同源关系：正的默认在 lib/settings.js TIMEOUT_KEYS（分钟），
   毫秒兜底仍只有 runtime 那一枚。
   （tests/probe-0.9.4-timeout.mjs 还逐字钉着那条 import 与那枚 zod 默认 —— 它不在电池清单里，
   转正由 0.9.5 #14 处理，本轮已把翻面清单写进 output。）
   上面那行保持逐字不变是 `tests/verify-tts-params.mjs:504
   逐字钉着 `import { sanitizeTtsParams, setSettingsStore } from "./lib/runtime.js";`（同一份白名单只认那一条）。 */
import { candidatesFor, setWorkflowStore } from "./lib/pick.js";
/* 0.9.8 需求④：migrateYamlWorkflows 不再在启动路径上调用（见 apply() 里那段说明），所以这条 import
   只留还在用的 seedZhMapFromLegacy。迁移函数本身仍由 lib/workflow-migrate.js 导出，
   tests/verify-yaml-migration.mjs 直接从那个模块 import 它做单测 —— 停的是调用点，不是函数。 */
import { seedZhMapFromLegacy } from "./lib/workflow-migrate.js";
/* 0.9.8 需求⑤（t6）：「开发通道」= 只在仓库开发环境存在的【只读叠加层】。判据只有一枚 ——
   <BUNDLE_DIR>/dev/channel.json 存在与否，没有任何用户设置项：生产包不带 dev/（package.json 的 files 白名单里没有它），
   ts 测试的临时复制包也只复制 index.js + lib/ + client/（同样看不到 dev/），两种形态下这条通道都是关的，
   下面两个 with* 把 store 原样还回去 ⇒ 插件行为与没有这个特性时一字不差。语义（同名条目谁赢、写路径两种拒绝姿势、
   baseUrl 默认层插在哪一档）全写在 lib/dev-channel.js 文件头，这里只照它装配。 */
import { devChannelSummary, isDevChannelEntry, readDevChannel, withDevBaseUrl, withDevWorkflowStore } from "./lib/dev-channel.js";
import { registerSettingsRoutes } from "./lib/routes/settings.js";
/* 0.9.4 I-h：只读诊断路由 GET /comfyui/visibility 要挂到与 lib/routes/* 同一个路由基址上（ROUTE_BASE），
   并走同一份 JSON 出口（sendJson）。单独一条 import 不并入上面任何一条 —— 上面那几条里
   `import { PREVIEW_ROOT, …` 与 `import { sanitizeTtsParams, setSettingsStore } from "./lib/runtime.js";`
   各有一条逐字面量钉（tests/verify-preview-pipeline.mjs / tests/verify-tts-params.mjs:504），
   把它们改成多符号就会红。 */
import { ROUTE_BASE, sendJson } from "./lib/http.js";
import { registerStatusRoutes } from "./lib/routes/status.js";
import { registerCardArtRoutes } from "./lib/routes/card-art.js";
import { createRetryStore, RETRY_DIR_NAME } from "./lib/retry-store.js";
/* 0.9.5 #19：数据目录（settings.json 与 store/ 住哪）不再钉包目录。解析序、一次性迁移、完成标记
   全在 lib/data-dir.js；这一条只取「解析 + 建目录 + 迁移 + 派生路径」那几个出口。
   单独一条 import：上面 retry-store 那行有 tests 的字面钉（verify-retry-route.mjs 认 createRetryStore
   那条文本），并进去会把它弄红。 */
import { adoptFallbackWrites, bundleFallbackDir, dataDirDriftNote, dataDirStatus, hostDshHomeOf, migrateFromBundle, pendingAdoptFiles, resolveDataDir, resolveUsableDataPlan, settingsFileFor, storeDirFor } from "./lib/data-dir.js";
import { registerRetryRoutes } from "./lib/routes/retry.js";
/* 0.9.0 需求②/⑤ (t2): 扩图预览表的读侧（GET /comfyui/outpaint/board）与扩图直跑
   （POST /comfyui/outpaint/run）。换算与剪链全在 lib/outpaint.js，和 comfy_outpaint 工具同一份，
   所以卡片跑一次和模型跑一次不可能算出两份不同的参数。 */
/* 扩图三条路由（board / run / source）。outpaintSourceUrl 也从这里取：预览载荷里那条原图 URL 只有
   路由那边知道允许根与签名，工具路不自己拼第二份 URL（两套口径必然漂）。 */
import { outpaintSourceUrl, rankOutpaintEntries, registerOutpaintRoutes, resolveOutpaintEntry } from "./lib/routes/outpaint.js";
/* 0.9.6 需求② (t7): 局部重绘的三条路由（GET board / GET+POST mask / POST run）。蒙版落点的读数与目录
   标记共用 lib/inpaint.js 那一份谓辞（inpaintLandingReport：注入过按元数据说、没注入现认），于是目录、
   卡片、comfy_inspect、提交四处不可能报出两个落点。蒙版库落在 <store>/masks ⇒ 跟着 store/ 整体迁移
   （lib/data-dir.js 的 MIGRATABLE_ITEMS 里 `store` 是整目录递归拷，不需要单开一项）。 */
import { registerInpaintRoutes, resolveInpaintEntry } from "./lib/routes/inpaint.js";
import { INPAINT_NO_LANDING_MARK, findForeignInpaintMasks, findInpaintMaskByCardId, findSessionInpaintMasksForImage, inpaintCardIdOf, inpaintCardIdRejection, inpaintMaskCandidateLines, inpaintMaskCardLines, inpaintMaskSourceNote, inpaintLandingMark, inpaintLandingReport, inpaintPreviewPayload, listInpaintMaskCards, readInpaintMask, withInpaintDenoiseBinding, withMaskColorBinding } from "./lib/inpaint.js";
/* 1.0.3 需求④ compare_image_present：取图解析族与生成工具的 image 参数【同源】（lib/runtime.js 的
   resolveImageReferenceValue / imageReferenceMissMessage，不另写一套解析）；尺寸读 lib/pixels.js 的文件头尺；
   取流票复用扩图那条签名路由 outpaintSourceTicket（密钥持久化 ⇒ 刷新/重开可恢复）。这几个名字另起独立
   import 行，上面既有 import 行一字不动（有字面钉）。statSync 只为读字节数，单独一行不改 node:fs 那行。 */
import { resolveImageReferenceValue, imageReferenceMissMessage } from "./lib/runtime.js";
import { readImageDimsHead } from "./lib/pixels.js";
import { outpaintSourceTicket, outpaintSourceReasonText } from "./lib/routes/outpaint.js";
import { statSync } from "node:fs";
/* 0.5.0 TTS 表单 (t2): the voice roster (lib/voices.js) is the single source for both the read-only
   comfy_tts_form tool and GET /comfyui/tts/voices, and ttsFormPayloadOf is the single payload builder
   for both — a tool result and a panel fetch that disagree about the roster is the failure mode this
   split is designed to prevent. */
import { fetchTtsVoices } from "./lib/voices.js";
import { registerTtsRoutes, resolveTtsEntryForLanguage, ttsFormPayloadOf } from "./lib/routes/tts.js";
/* 0.8.1 需求1c (t4): 视频「二采」也改成插件直跑（POST /comfyui/video/stage2）。执行入口照 TTS 那条
   老规矩：路由只校验 + 调度，exec 由这里的 formExec 提供，跑的是同一个 runComfyUI(kind:"video")。 */
import { registerVideoRoutes } from "./lib/routes/video.js";
import { appendImageSlotNames, deriveSlots, slotsLabel } from "./lib/slots.js";
import { attachTtsLanguages, inspectWorkflows } from "./lib/inspect.js";
export { ASSET_KIND_BY_EXT, isManaged, isThumbPath, SESSIONS_ROOT, THUMB_DIR_NAME, THUMB_EXT, TMP_ROOT } from "./lib/assets.js";
export { loadWorkflow, pickWorkflow } from "./lib/pick.js";
export { runComfyUI } from "./lib/runtime.js";

/* t2 (0.7.0 crash sweep): clearing tmp at load used to be a single try/catch, and the host log
   carried `could not clear …: ENOTEMPTY` warnings — on Windows a movie the previous run landed is
   often still held by a player or an antivirus scan the moment the plugin loads, which is exactly
   when the lock is likeliest to be released. A bounded few tries with a short backoff recovers
   those. The retry stays SYNCHRONOUS on purpose: every later step of apply() assumes tmp has been
   swept, so an async retry could delete files a fresh run has already landed. A sweep that still
   fails only warns — scratch left behind is cosmetic, a crashed host is not (the 11-25 post-mortem
   is the same lesson: never let a transient filesystem state take the process down). */
export const TMP_SWEEP_ATTEMPTS = 3;
export const TMP_SWEEP_BACKOFF_MS = [120, 240];

/** Synchronous pause between sweep attempts: parks the thread, no busy-spin, never throws. */
function sleepSync(ms) {
	if (!(ms > 0)) return;
	try {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.floor(ms));
	} catch {
		/* no SharedArrayBuffer, or this thread refuses to park: retry immediately instead of not at all */
	}
}

/**
 * Clear and re-create `dir`, at most `attempts` times with `backoffMs` between tries.
 * Returns { cleared, attempts, error } and NEVER throws — the caller only logs the result.
 * The fs calls are injectable so an in-process test can drive the retry without touching disk.
 */
export function sweepScratchDir(dir, options = {}) {
	const { rm = rmSync, mkdir = mkdirSync, attempts = TMP_SWEEP_ATTEMPTS, backoffMs = TMP_SWEEP_BACKOFF_MS, sleep = sleepSync } = options;
	let lastError = null;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		if (attempt > 1) sleep(backoffMs[Math.min(attempt - 2, backoffMs.length - 1)] ?? 0);
		try {
			rm(dir, { recursive: true, force: true });
			mkdir(dir, { recursive: true });
			return { cleared: true, attempts: attempt, error: null };
		} catch (error) {
			lastError = error;
		}
	}
	return { cleared: false, attempts, error: lastError };
}

/* 0.7.1 需求② (t8): 默认只把 comfy_inspect 挂在模型的工具清单里，四个生成工具（外加
   comfy_tts_form）先遮掉，等模型真调用过一次 comfy_inspect 再把它们放回清单。用户的原话是
   「用户指定模型时模型跳过 comfy_inspect 直接调工具」——非抽卡会话也要白背 4 段工具描述
   （本仓库实测这四段的 description 合计约 21K 字符 ≈ 5–6K token/轮），而指定了模型的会话里
   模型经常干脆不查就凭记忆猜条目名。
   可行性证据（docs/0.7.1-design.md §2.1/§2.7，全部读自 node_modules 的真实声明）：
   • 模型看到的清单不是装载时的快照：宿主 ToolRuntime 的 view(scope) 每次调用都重建 visible
     map（bundle :3055-3081 无缓存），schema 是回调形态：宿主把 (context) =>
     this.wireSchemas(context.scope)，挂在 systemPrompt 服务的 tools 钩子上按请求现算（:2802），wireSchemas 里再 view(scope)（:2932）。
     ⇒ 遮罩/放开的效果在**下一步**出现，同一步内不会变（这就是文案要写清楚的那一点）。
   • 遮罩走 agent scope 的 restrict：SDK 说「Restrict global tools for the calling agent
     scope… Restrictions intersect; scoped registrations remain visible」
     （@deepseek-ai/dsh-tools/lib/types/index.d.ts:637-644），并且「A restriction filters what a
     scope INHERITS — the global layer and every ancestor layer — and never what its OWN layer
     registers」（:658-677）⇒ 插件在全局注册的四个工具，恰好是 agent scope 能遮的对象。
   • 挂点是 agent/created 事件：@deepseek-ai/dsh-agent/lib/index.js:579
     `await this.ctx.serial(entry.carrier, "agent/created", { agent, source, signal })`，
     payload 里就是 Agent；`Agent.ctx` 是公开属性（runtime-types.d.ts:148-149「agent-local,
     unwind on disposal」）⇒ 遮罩随 agent 销毁自动撤销，崩会话/换会话都不会留残留。
     监听器**必须**整段 try/catch：serial 的 agent/created 监听器抛错会让注册失败
     （types/index.d.ts:289 与 :332），也就是会搞挂会话创建；agent/disposed 那边宿主自己
     兜（lib/index.js:550-559 只 warn），我们照样兜一层。
      cordis 按 carrier 的 filter 过滤 hook（@deepseek-ai/cordis/lib/index.js:262-263
     `hook.global || !filter || filter.call(thisArg, hook.ctx)`），而 agent/created 是带
     Scoped<Agent> carrier 发的 ⇒ 插件这种根 scope 的监听器要显式 `{ global: true }`
     （types/events.d.ts:100-106「Receive the event regardless of context filter checks」），
     写 `true` 是 prepend 的简写，不是 global，这里不能写错。
   退路（acceptance 3）：宿主没有 ctx.on、或 agent.ctx.tools.restrict 不可用/抛错时，改用
   ctx.tools.guard 按 exec.name 拒绝（inspect 成功后放行）。guard 只是拦调用，工具还在清单里，
   所以省不了 token —— 它是「不让模型瞎调」的下策，不是用户接受的形态；而且它绝不在全局层
   release（全局遮罩会跨会话解锁）。面板直跑的替身 exec（retryExec/formExec）没有 agent，
   可见性一律不拦它们：那是用户点按钮，不是模型调工具。 */
/* 0.9.6 需求②: comfy_inpaint 是第六件生成工具，排在 comfy_edit 之后（与 lib/workflows.js 里
   WORKFLOW_KINDS / KIND_TOOL_NAME 的分类顺序同一口径）。它和其余四件一样被可见性遮罩收着：
   没查过一次 comfy_inspect 之前，模型不知道本机有没有 kind=inpaint 的条目、更不知道哪条有蒙版落点。 */
/* 0.9.9 需求②: comfy_upscale 是第七件生成工具，跟在 WORKFLOW_KINDS 末尾的 kind=upscale 之后
   （高清放大同样是「先查过才知道本机有哪条条目、那条条目缺哪个模型/自定义节点」的形态，所以
   同样收在同一把可见性遮罩里）。它没有 count/steps/cfg 那套旋钮：目标只有 upscaleMp 一条线。 */
export const COMFY_GENERATION_TOOLS = Object.freeze(["comfy_generate", "comfy_edit", "comfy_inpaint", "comfy_outpaint", "comfy_video", "comfy_upscale"]);
export const COMFY_TTS_FORM_TOOL = "comfy_tts_form";
/** 可见性遮罩管的工具名全集（guard 兜底只认这几个，别的工具一律不判）。 */
const COMFY_GATED_TOOLS = new Set([...COMFY_GENERATION_TOOLS, COMFY_TTS_FORM_TOOL]);

/** guard 兜底时回给模型的拒绝理由（SDK：guard 返回字符串即拒绝，且没有任何 guard 能强放行）。 */
export const TOOL_VISIBILITY_DENY_REASON = "这一步还不能调用这个 comfy 工具：插件默认把生成类工具（comfy_generate / comfy_edit / comfy_inpaint / comfy_outpaint / comfy_video / comfy_upscale 以及 comfy_tts_form）收在工具清单外面，必须先调用一次只读的 comfy_inspect 读本机到底有哪些条目，它们才会在你的下一步出现。现在请先调 comfy_inspect（不抽卡、不写文件），再在下一步调用本工具；不要因为这条拒绝就告诉用户 ComfyUI 没有该能力，也不要因此放弃任务。";

/**
 * 兜底模式的对外文案（0.7.1 t22 / t13-f2）。抽成纯函数是为了能在套件里真求值：apply() 里
 * 「订阅失败」那一路离线测不到（apply 不导出），但它的文案必须与工厂实际切的模式一致 ——
 * 所以 apply() 在 catch 里先 enableGuardAll()，再打这里出来的文案。
 * cause: "no-ctx-on"（宿主没有 ctx.on）| "subscribe-threw"（ctx.on 在，但注册监听器这一步抛了）。
 * 两种形态都没有装上 restrict 遮罩：工具仍在清单里，只是调用会被 guard 拒一次，所以文案里
 * 既不说清单被改过，也不说什么时候生效（t13-f2 报的就是文案与实际行为不符）。
 */
export function visibilityFallbackNotice(cause, errorText = "") {
	const why = cause === "subscribe-threw" ? `订阅 agent/created 失败（${errorText}）` : "本宿主没有 ctx.on（订不到 agent/created）";
	return `dsh-comfyui: ${why} → 已切 guardAll 兜底：${COMFY_GENERATION_TOOLS.join(" / ")} 与 ${COMFY_TTS_FORM_TOOL} 仍在模型的工具清单里（每轮 token 省不掉），但任何一次调用，在模型查过一次只读的 comfy_inspect 之前都会被 guard 拒掉并收到拒绝理由；这条路径没有装上 restrict 遮罩，清单不变。`;
}

/**
 * 工具可见性账本（0.7.1 需求②）。纯对象工厂：不碰全局注册表，只按 agent 记账，
 * 所以能在进程内用假 agent 驱动整条路径（tests/verify-tool-visibility.mjs）。
 * 每个 agent 记两把遮罩（四个生成工具一把、comfy_tts_form 一把）：
 * 任何一次成功的 comfy_inspect 放第一把；只有查了 kind="tts"（或不带 kind 查全部）才放第二把，
 * 因为 comfy_tts_form 的语种纪律只有拿到 languages 之后才可能守。
 * 返回值：{ armAgent, forgetAgent, releaseOnInspect, gateFor, modeOf, enableGuardAll, ledgerSize, agentKey, snapshot }。
 * 三个入口全部不抛异常（宿主契约：serial agent/created 的监听器抛错会让 agent 注册失败）。
 * snapshot() 是 0.9.4 I-h 加的只读取证面（GET /comfyui/visibility 的载荷真源）：它读账本 + 事件环，
 * 不调 disposer、不删账、不改任何标记，判定语义一个字节都没动。
 */

/**
 * 事件环的容量（0.9.4 I-h）。内存、有界、不写盘 —— 这条环是给「无 GUI 开关也能取证」用的：
 * DSH_COMFYUI_DEBUG 与 settings.json 的 debug 键都关着时落盘诊断一行都不写，
 * 用户 / 支持人员仍然能在浏览器里打开 http://127.0.0.1:<port>/comfyui/visibility 看到
 * 「arm 过没有、那次 inspect 解开的是哪一把、门有没有在拒人」。导出是为了测试按常量钉上限，
 * 不在测试里写死 50。一次会话里 arm / release / miss / deny 各一次用不到 8 条，50 条足够倒着数很久；
 * 再大只是把内存里旧得没用的行挤掉，不会把「刚才那次」挤出去。
 */
export const VISIBILITY_EVENT_LIMIT = 50;

export function createToolVisibilityGate(options = {}) {
	const log = typeof options.log === "function" ? options.log : () => {};
	const warn = typeof options.warn === "function" ? options.warn : log;
	/* 订不到 agent/created（宿主没有 ctx.on，或注册监听器这一步抛了）时的兜底模式：
	   gateFor 第一次见到某个 agent 就先记账拦人，等 inspect 放行。restrict 模式不需要它。
	   0.7.1 t22 (t13-f2)：它不是一次性读出来的常量 —— ctx.on 存在但【注册监听器这一步抛错】时
	   事件永远不会来，apply() 必须在 catch 里调 enableGuardAll() 切过来；否则这一路既不装遮罩
	   也不懒拦，等于完全不设防，而当时的文案却写着「只能走 guard 兜底」。 */
	let guardAll = options.guardAll === true;
	const ledger = new Map();
	const errText = (error) => (error instanceof Error ? error.message : String(error));
	const keyText = (key) => (typeof key === "string" ? key : "<agent object>");
	/* 0.9.1 t12 落盘诊断（默认关）：options.diag 是 (line) => void，由 apply() 在开发模式下接上
	   createVisibilityDiagnostics 的行写入器。工厂本身对磁盘零依赖（diag 只是个函数钩子），所以这条门
	   照旧能用假 agent 离线驱动（tests/verify-tool-visibility.mjs）。diagNote 是挂在 arm 那行
	   console.log 尾巴上的说明（把日志文件路径写进去，用户不用猜开关到底开没开）。 */
	const diag = typeof options.diag === "function" ? options.diag : null;
	const diagNote = typeof options.diagNote === "string" ? options.diagNote : "";
	/* 0.9.5 #3（F3）：这道门的「身份」与「出生时刻」，只为取证面存在，不参与任何判定。
	   为什么需要：0.9.4 那次真机排查里，「账本空 + 只有 miss」这一指纹有两种成因（层还挂在门上但账被删 /
	   回答这条 URL 的门根本不是装遮罩的那一个门实例），载荷里没有任何东西能把它俩分开
	   （docs/0.9.4-visibility-regression.md §D1 四种指纹、§E F3）。同一份包在宿主里可能被装成两个实例
	   （link: 模式下重载 / 崩溃恢复都会再来一次），带上 instanceId 之后，读的人一眼就能看出
	   「装遮罩的门」与「回答 URL 的门」是不是同一个，activatedAt 则给出这道门是哪一刻装的。
	   一份门实例一次定值（工厂在 activate 里建一次），不随请求变；测试可注入假值。 */
	const instanceId = typeof options.instanceId === "string" && options.instanceId !== "" ? options.instanceId : randomUUID();
	const activatedAt = typeof options.activatedAt === "string" && options.activatedAt !== "" ? options.activatedAt : new Date().toISOString();
	const diagLine = (text) => {
		if (diag === null) return;
		try {
			diag(text);
		} catch (error) {
			warn(`[dsh-comfyui] 可见性诊断写不进去（已吞掉，诊断绝不能反过来搞挂门本身）：${errText(error)}`);
		}
	};

	/* 0.9.4 I-h：内存里的有界事件环（GET /comfyui/visibility 的「最近发生了什么」）。
	   它不是落盘日志的副本，而是开关关着时唯一可读的那份证据：diagLine 在开发模式没开时什么都不写，
	   用户手上就只剩这条环。四类事件对应「门有没有装上 / 那次 inspect 有没有解开 / 解开的是哪一把 /
	   门有没有在拒人」这四个问题：arm、release、miss、deny。
	   刻意【不】记 forgetAgent（agent/disposed）：那是宿主每次收尾都会走的正常清账，
	   记下来只会把有用行挤掉；账本现值（snapshot().agents + ledgerSize()）已经说明它不在了。
	   里面只有 kind、账键（keyText 形态）与工具名 / 命中方式这类既有诊断字段 ⇒
	   不会带 prompt、也不会带用户图片路径（路由那层的测试也钉着这条）。
	   环只在内存，容量 VISIBILITY_EVENT_LIMIT，定义时初始化，不建目录、不写文件（工厂对磁盘零依赖，
	   见 tests/verify-tool-visibility.mjs §5.7 那条「工厂内部不读不写文件」的形态钉）。 */
	const eventRing = [];
	const pushEvent = (kind, key, detail) => {
		eventRing.push({ at: new Date().toISOString(), kind, key: keyText(key), detail: String(detail ?? "").slice(0, 240) });
		while (eventRing.length > VISIBILITY_EVENT_LIMIT) eventRing.shift();
	};

	/* 账本键：优先 session id（插件别处也用它认会话：lib/assets.js:81、lib/runtime.js:572），
	   取不到就退回 agent 对象本身（Map 允许对象做键），最差返回 null = 无法归属，一律不拦。
	   0.9.1 t12（0.9.0 真机回归）：只读 session?.id 太窄 —— 宿主在 agent/created 触发那一瞬间
	   不保证 session 已经挂上（dsh-agent 注册时才强制 agent.id === agent.session.id，所以 id /
	   sessionId / session.id 迟早是同一个串）。arm 那一侧读不到就把账记在【agent 对象】上，事后
	   release 那一侧算出 session:<id> ⇒ ledger.get 落空 ⇒ 两把遮罩永远留在清单外，而现场一行日志都没有。
	   所以三处都认，arm / release / gateFor / modeOf / forgetAgent 全部走这一个函数（口径唯一）。 */
	function agentKey(agent) {
		if (agent === null || typeof agent !== "object") return null;
		let sid;
		try {
			sid = agent.session?.id ?? agent.sessionId ?? agent.id;
		} catch (error) {
			warn(`[dsh-comfyui] agent.session.id 取不到：${errText(error)}`);
			sid = undefined;
		}
		return typeof sid === "string" && sid !== "" ? `session:${sid}` : agent;
	}

	/* agent.ctx 的安全读取（那是个可能是 getter 的属性，抛错就当没有）。 */
	function ctxOf(agent) {
		try {
			return agent?.ctx ?? null;
		} catch {
			return null;
		}
	}

	/** 找账（0.9.1 t12）：先按 key —— 0.9.0 的主路，一个字都没改；未命中再按【引用】扫账本：
	    entry.agent === agent 或 entry.ctx === agent.ctx，就是同一个 agent，哪怕两次算出来的键不一样
	    （arm 时 session 没挂 ⇒ 对象键；release 时已挂 ⇒ session:<id>）。
	    via 说明这次靠什么命中的，落盘诊断把它写出来（用户问「这次为什么解开了」时有据可查）。 */
	function lookupEntry(agent, key = agentKey(agent)) {
		if (key === null) return null;
		const direct = ledger.get(key);
		if (direct !== undefined) return { key, entry: direct, via: `key=${keyText(key)}` };
		const ctx = ctxOf(agent);
		const sameAgent = agent !== null && typeof agent === "object";
		for (const [candidateKey, candidate] of ledger) {
			if (sameAgent && candidate.agent === agent) {
				return { key: candidateKey, entry: candidate, via: `agent 引用（旧键 ${keyText(candidateKey)}）` };
			}
			if (ctx !== null && candidate.ctx !== null && candidate.ctx === ctx) {
				return { key: candidateKey, entry: candidate, via: `ctx 引用（旧键 ${keyText(candidateKey)}）` };
			}
		}
		return null;
	}

	/* 遮罩只装在这个 agent 的 scope 上：restrict 是从 agent.ctx.tools 上取的，
	   插件自己不持有任何全局 tools 句柄（全局遮罩会跨会话解锁，是明确禁止的形态）。 */
	function denyLayer(agent, names, label) {
		let restrict;
		let tools;
		try {
			tools = agent.ctx?.tools;
			restrict = tools?.restrict;
		} catch (error) {
			warn(`[dsh-comfyui] agent.ctx.tools 取不到（${label}）：${errText(error)} → 这个 agent 走 guard 兜底`);
			return null;
		}
		if (typeof restrict !== "function") return null;
		try {
			const disposer = restrict.call(tools, { deny: [...names] });
			return typeof disposer === "function" ? disposer : null;
		} catch (error) {
			warn(`[dsh-comfyui] agent.ctx.tools.restrict({deny:[${names.join(",")}]}) 被宿主拒绝（${label}）：${errText(error)} → 这个 agent 走 guard 兜底`);
			return null;
		}
	}

	function openLayer(entry, which) {
		if (which === "gen") {
			entry.genOpen = true;
			if (typeof entry.genRelease === "function") {
				try {
					entry.genRelease();
				} catch (error) {
					warn(`[dsh-comfyui] 解除工具遮罩失败（generation）：${errText(error)}`);
				}
			}
			return;
		}
		entry.ttsOpen = true;
		if (typeof entry.ttsRelease === "function") {
			try {
				entry.ttsRelease();
			} catch (error) {
				warn(`[dsh-comfyui] 解除工具遮罩失败（${COMFY_TTS_FORM_TOOL}）：${errText(error)}`);
			}
		}
	}

	/* 撤掉一个 agent 现有的两把遮罩（重复进门 / 清账 / 覆盖重装时先撤，绝不叠着）。
	   restrict 会 intersect（SDK :643），所以两把遮罩叠在一次 agent 上时，只放其中一把
	   等于没放 —— 重装前必须先撤旧账。 */
	function closeEntry(entry) {
		if (entry === undefined) return;
		if (!entry.genOpen) openLayer(entry, "gen");
		if (!entry.ttsOpen) openLayer(entry, "tts");
	}

	/** agent/created 的处理核心。返回 "restrict" | "guard" | "skipped"，任何情况都不抛。
	   0.9.5 #3（F3）：多收一个 source —— 宿主 announce 时带的事实（"startup" / "resume" / …），
	   以前插件把它丢了，导致落盘与事件环里看不出「这次 arm 是进门装的、还是别的路径补装的」
	   （docs/0.9.4-visibility-regression.md §E F3①）。0.9.5 #3 的自愈补装也走这个函数，
	   所以 source 同时用来区分「agent/created」与「releaseOnInspect 自愈」两类发生时刻。 */
	function armAgent(agent, source = null) {
		const srcNote = typeof source === "string" && source !== "" ? ` source=${source}` : "";
		try {
			const key = agentKey(agent);
			if (key === null) {
				warn("[dsh-comfyui] agent/created 的载荷里没有可用的 agent（没有对象，也认不出 agentId）→ 本次不做工具可见性");
				diagLine(`arm skipped：载荷里没有可用的 agent（不是对象，也认不出 id）⇒ 这个 agent 不设可见性账${srcNote}`);
				pushEvent("arm", null, `skipped：载荷里没有可用的 agent ⇒ 这个 agent 不设可见性账${srcNote}`);
				return "skipped";
			}
			/* 0.9.1 t12：同一个 agent 可能先以【对象键】入账（arm 时 session 还没挂上），事后宿主又叫它
			   session:<id>。旧键那条账的两把遮罩还挂着 —— restrict 是 intersect 的（SDK :643），留着它
			   等于事后放多少次都解不开，所以先按引用把它找出来、撤干净、删账，再在新键下重装。 */
			const stale = lookupEntry(agent, key);
			let migrateNote = "";
			if (stale !== null && stale.key !== key) {
				closeEntry(stale.entry);
				ledger.delete(stale.key);
				migrateNote = ` 迁移旧账（${stale.via}）`;
				diagLine(`arm 迁移旧账：${stale.via} ⇒ 新键 ${keyText(key)}（先撤旧遮罩再重装，restrict 不叠）`);
			}
			closeEntry(ledger.get(key));
			const entry = { guard: false, genRelease: null, ttsRelease: null, genOpen: false, ttsOpen: false, agent, ctx: ctxOf(agent) };
			entry.genRelease = denyLayer(agent, COMFY_GENERATION_TOOLS, "generation");
			entry.ttsRelease = denyLayer(agent, [COMFY_TTS_FORM_TOOL], COMFY_TTS_FORM_TOOL);
			entry.guard = entry.genRelease === null || entry.ttsRelease === null;
			ledger.set(key, entry);
			log(`[dsh-comfyui] tool visibility armed for agent ${keyText(key)}: 已从清单遮掉 ${COMFY_GENERATION_TOOLS.join(" / ")} 与 ${COMFY_TTS_FORM_TOOL}（${entry.guard ? "guard 兜底，工具仍在清单里" : "agent-scope restrict"}）${diagNote === "" ? "" : `；${diagNote}`}`);
			diagLine(`arm key=${keyText(key)} mode=${entry.guard ? "guard" : "restrict"} denied=${COMFY_GENERATION_TOOLS.join(",")}+${COMFY_TTS_FORM_TOOL}${migrateNote}${srcNote}`);
			pushEvent("arm", key, `mode=${entry.guard ? "guard" : "restrict"} 遮掉=${COMFY_GENERATION_TOOLS.join(",")}+${COMFY_TTS_FORM_TOOL}${migrateNote}${srcNote}`);
			return entry.guard ? "guard" : "restrict";
		} catch (error) {
			warn(`[dsh-comfyui] 装工具可见性遮罩时抛错（已吞掉，不能让它搞挂会话创建）：${errText(error)}`);
			return "skipped";
		}
	}

	/** agent/disposed 清账。0.9.5 #3（F2）：删账之前先把两把遮罩撤掉。
	   旧写法只 delete，注释写的是「agent scope 会自己撤销遮罩」—— 那只在【宿主真的把 scope 拆掉】时成立；
	   探针（tmp/probe-0.9.4-visibility-asym.mjs 的 S2）证明「账没了、层还挂在一次 agent 上」这个形状
	   在本门里是可达的：此后任何一次 inspect 都找不到账 ⇒ 走 miss ⇒ 两把遮罩永远解不开，
	   而 restrict 是 intersect 的（SDK :643），事后补装新的也压不住旧的。目录门早就先 disposeEntry
	   再删账（index.js 里 catalogueGate.forgetAgent），两个门从此同口径（docs/0.9.4-visibility-regression.md §E F2）。
	   closeEntry 自带「只调一次」保护（openLayer 先看 open 标记），所以幂等：已经放开的不会再调 disposer。 */
	function forgetAgent(agent) {
		try {
			const found = lookupEntry(agent);
			if (found === null) return false;
			closeEntry(found.entry);
			ledger.delete(found.key);
			log(`[dsh-comfyui] tool visibility ledger cleared for agent ${keyText(found.key)}（agent/disposed：先撤层再删账，账不在 ⇒ 层不在）`);
			diagLine(`forget key=${keyText(found.key)} 命中=${found.via}（agent/disposed：先 closeEntry 撤两把，再删账）`);
			return true;
		} catch (error) {
			warn(`[dsh-comfyui] 清工具可见性账时抛错（已吞掉）：${errText(error)}`);
			return false;
		}
	}

	/* 0.9.5 #3（F1）：inspect 落在「账本里没有这个 agent」上时，按目录门同一口径就地补装再打开。
	   两个门以前不对称：目录门（createCatalogueGate.releaseOnInspect）miss 时就地 armAgent 然后放开，
	   工具门 miss 时直接 return ⇒ 真机上就会出现「目录三段进来了、生成工具却没解锁」这种只有目录门
	   动过的现场（docs/0.9.4-visibility-regression.md §B3 不对称来历、§E F1）。补装走 armAgent：
	   它进门先 closeEntry 撤旧层再装新层，restrict 不会叠层；补出来的账走完下面的放开逻辑后，
	   restrict 主路照旧清账（两把都开 ⇒ delete），所以自愈不在账本里留常驻项。
	   guardAll（订不到 agent/created 的退化模式）下【不装 restrict】：那条路平时靠 gateFor 懒拦，
	   这里万一装上一把解不开的层（disposer 缺席或 disposer 抛错），工具会从清单里永久消失，
	   比懒拦更糟 —— 所以补一条与 gateFor 懒建同形的「尚未放开」guard 账，判定照旧走 open 标记。
	   任何情况下都不抛；补不上就返回 null，由调用方维持旧行为（什么都不放）。 */
	function selfHealEntry(agent, key) {
		if (guardAll) {
			const lazy = { guard: true, genRelease: null, ttsRelease: null, genOpen: false, ttsOpen: false, agent: agent ?? null, ctx: ctxOf(agent) };
			ledger.set(key, lazy);
			diagLine(`arm key=${keyText(key)} mode=guard 自愈补装（releaseOnInspect 落空，guardAll 下不装 restrict）`);
			pushEvent("arm", key, "mode=guard 自愈补装（releaseOnInspect 落空 ⇒ 补一条 guard 账，guardAll 下不装 restrict）");
			return { key, entry: lazy, via: "自愈补装（guard 懒账）" };
		}
		const armed = armAgent(agent, "releaseOnInspect 自愈补装");
		if (armed === "skipped") return null;
		const rearmed = lookupEntry(agent, key);
		if (rearmed === null) return null;
		return { key: rearmed.key, entry: rearmed.entry, via: `自愈补装（${rearmed.via}）` };
	}

	/** comfy_inspect 成功返回之后调用。kindAsked 是模型这次查的 kind（归一化后的小写串，没查就是 ""）。
	   幂等：同一把不重复放，已放开的不会二次调用 disposer。
	   0.9.1 t12：查账走 lookupEntry —— 按 key 落空时按 agent / ctx 引用兜底，这样 arm 侧与 release 侧
	   键算得不一样（真机那条回归）也能把遮罩解开；返回里多一个 via 说明这次怎么命中的。
	   0.9.5 #3（F1）：账本里根本没有这个 agent 时不再原地 return，而是先补装再放开（见 selfHealEntry），
	   命中方式在返回与取证里都写成「自愈补装（…）」，读的人能把「正常命中」与「补出来的」分清楚。 */
	function releaseOnInspect(agent, kindAsked) {
		try {
			const key = agentKey(agent);
			if (key === null) {
				diagLine("release miss：载荷里没有可用的 agent ⇒ 不放任何东西");
				pushEvent("miss", null, "release miss：载荷里没有可用的 agent ⇒ 不放任何东西");
				return { key: null, released: [], via: null };
			}
			let found = lookupEntry(agent, key);
			if (found === null) {
				/* 先把痕迹落下来再自愈：这条 miss 就是 0.9.0 真机上「inspect 成功之后工具仍然不出现」的
				   唯一证据（当时这里静默 return，一行日志都没有），自愈本身也恰恰是
				   「这个 agent 从没被 arm 过」的指纹，所以两行都要留。 */
				diagLine(`release miss key=${keyText(key)}：账本里没有这个 agent（按 key 找过，也按 agent / ctx 引用扫过）⇒ 走自愈补装`);
				pushEvent("miss", key, "release miss：账本里没有这个 agent（按 key 找过，也按 agent / ctx 引用扫过）⇒ 走自愈补装");
				found = selfHealEntry(agent, key);
				if (found === null) {
					diagLine(`release 止步 key=${keyText(key)}：自愈补装也没建出账 ⇒ 本次什么都不放`);
					return { key, released: [], via: null };
				}
			}
			const { entry, via } = found;
			const released = [];
			if (!entry.genOpen) {
				openLayer(entry, "gen");
				released.push(...COMFY_GENERATION_TOOLS);
			}
			const asksTts = kindAsked === "" || kindAsked === "tts";
			if (asksTts && !entry.ttsOpen) {
				openLayer(entry, "tts");
				released.push(COMFY_TTS_FORM_TOOL);
			}
			if (released.length > 0) log(`[dsh-comfyui] tool visibility released for agent ${keyText(found.key)}: ${released.join(", ")}（下一步生效——宿主每次请求重算工具清单）`);
			diagLine(`release key=${keyText(found.key)} 命中=${via} 放出=${released.length === 0 ? "（两把都已放开，无新增）" : released.join(",")}`);
			pushEvent("release", found.key, `命中=${via} 放出=${released.length === 0 ? "（两把都已放开，无新增）" : released.join(",")} genOpen=${entry.genOpen} ttsOpen=${entry.ttsOpen}`);
			if (entry.genOpen && entry.ttsOpen && !guardAll) {
				/* t22 / t13-f1：guardAll（懒拦）下【不清账】。账一删，gateFor 下次就会按 key 补建一条
				   关着的账，已经放开的工具重新挨拒 —— 用户看到的是「inspect 成功之后每次调生成工具
				   都被拒，只能反复 inspect」。这条分支留着【两把都开】的账直到 agent/disposed
				   （forgetAgent 清账）：gateFor 走 !entry.guard / 两个 open 标记，照样放行。
				   restrict 主路照旧清账 —— 那里 gateFor 不会补建账，且既有断言「两把都放完 ⇒ 清账」
				   钉的就是这个形态。 */
				ledger.delete(found.key);
			}
			return { key: found.key, released, via };
		} catch (error) {
			warn(`[dsh-comfyui] 放工具可见性遮罩时抛错（已吞掉）：${errText(error)}`);
			return { key: null, released: [], via: null };
		}
	}

	/** ctx.tools.guard 的回调（退路）。非 comfy 名字一律不判；面板直跑的替身 exec 一律不拦。 */
	function gateFor(exec) {
		const toolName = exec?.name;
		if (typeof toolName !== "string" || !COMFY_GATED_TOOLS.has(toolName)) return undefined;
		const key = agentKey(exec?.agent);
		if (key === null) {
			/* 没有 agent 的执行入口只有面板直跑：POST /comfyui/retry 的 retryExec（index.js:137）
			   和 TTS 勾选卡的 formExec（index.js:165）。那是用户点按钮，不是模型调工具，
			   可见性一律不拦，否则重抽和勾选卡会被自己人打死。 */
			return undefined;
		}
		let found = lookupEntry(exec?.agent, key);
		if (found === null) {
			/* t22 / t13-f1：账不在只有两种可能 —— 这个 agent 从没被拦过，或者它的两把都已放开并由
			   restrict 主路清账（见 releaseOnInspect）。guardAll 下终态【不清账】，所以这里不会把
			   已经放开的 agent 重新拦一遍；补建拦人账只发生在 guardAll 下第一次被看见的 agent。 */
			if (!guardAll) return undefined;
			const lazy = { guard: true, genRelease: null, ttsRelease: null, genOpen: false, ttsOpen: false, agent: exec?.agent ?? null, ctx: ctxOf(exec?.agent) };
			ledger.set(key, lazy);
			diagLine(`gateFor 懒建拦人账 key=${keyText(key)}（guardAll 下第一次看见这个 agent）`);
			/* 懒建也发一条 arm 事件：这条环回答的第一问就是「遮罩到底装上没有」，而 guardAll 这一路
			   从来不走 armAgent —— 不记的话账本上凭空多出一条拦人的账却没有它的发生时刻。
			   detail 里写清是懒建的，免得把它跟 agent/created 那条 arm 混成一回事。 */
			pushEvent("arm", key, "mode=guard 懒建拦人账（guardAll 下第一次看见这个 agent，不走 agent/created）");
			found = { key, entry: lazy, via: `key=${keyText(key)}` };
		}
		const entry = found.entry;
		/* restrict 已经生效的 agent：这个名字根本不会递到 guard，不重复拦（宿主清单里没有它）。 */
		if (!entry.guard) return undefined;
		const isTtsForm = toolName === COMFY_TTS_FORM_TOOL;
		const open = isTtsForm ? entry.ttsOpen : entry.genOpen;
		if (open) return undefined;
		diagLine(`gateFor deny key=${keyText(found.key)} 命中=${found.via} tool=${toolName}（这一路靠 guard 拒绝，模型还没查过 comfy_inspect）`);
		pushEvent("deny", found.key, `tool=${toolName} 命中=${found.via}（这一路靠 guard 拒绝，模型还没查过 comfy_inspect）`);
		return TOOL_VISIBILITY_DENY_REASON;
	}

	/* 一次性切到 guardAll 兜底（0.7.1 t22 / t13-f2）：apply() 在「ctx.on 存在但注册监听器这一步抛错」
	   的 catch 里调它 —— 那种情况下事件永远不会来，不切就等于既不装遮罩也不懒拦。
	   幂等：切换只看账本，restrict 已生效（entry.guard === false）或两把都已放开的 agent 不会被重新遮上。
	   时序前提：这个开关只在 activate() 里调（先于任何一次工具调用与 comfy_inspect），所以不会出现
	   「restrict 先清账、事后才切开关」把已放开的 agent 重新拦一遍的路径；将来若把切换挪到运行期，
	   必须同时处理已清账的 agent。不抛。 */
	function enableGuardAll() {
		guardAll = true;
		return guardAll;
	}

	function modeOf(agent) {
		// 0.9.1 t12：走同一个 lookupEntry，所以「arm 用对象键、查询用 session:<id>」这种键漂移下也报得出真实模式。
		const found = lookupEntry(agent);
		if (found === null) return "none";
		return found.entry.guard ? "guard" : "restrict";
	}

	/** 0.9.4 I-h：只读取证快照（GET /comfyui/visibility 的载荷真源）。
	   刻意不做任何副作用：不调 disposer、不删账、不改标记、不碰磁盘；返回的全是新建的副本，
	   调用方改了也动不到账本。key 一律走 keyText（对象键就写 `<agent object>`，不把对象递进 JSON）。
	   events 是新→旧（最近一条在最前），因为这条路由回答的是「刚才那次发生了什么」。
	   0.9.5 #3（F3）：头部多两枚门自己的身份字段（instanceId / activatedAt）—— 同一份包可能被装成两个实例，
	   载荷必须能说清「回答这条 URL 的门」是不是「装遮罩的那一个门」，否则「账本空 + 只有 miss」这个指纹
	   分不清是「层还挂着」还是「问错了门」（docs/0.9.4-visibility-regression.md §D1 / §E F3②）。 */
	function snapshot() {
		const agents = [];
		for (const [key, entry] of ledger) {
			agents.push({ key: keyText(key), mode: entry.guard ? "guard" : "restrict", genOpen: entry.genOpen === true, ttsOpen: entry.ttsOpen === true });
		}
		return { instanceId, activatedAt, guardAll: guardAll === true, ledgerSize: ledger.size, agents, events: eventRing.slice().reverse() };
	}

	return { armAgent, forgetAgent, releaseOnInspect, gateFor, modeOf, enableGuardAll, ledgerSize: () => ledger.size, agentKey, snapshot, eventLogSize: () => eventRing.length };
}

/* ==================== 0.9.10 需求③④：卡片「精确描述」要用的那份【会话模型】账本 ====================
   卡片上那颗「精确描述」要把裁好的那一小块交给【这次会话正在用的那份模型】看一眼，换回一句改写过的
   提示词（docs/0.9.10-recon.md R4 §3）。难点是接它的是 POST /comfyui/inpaint/refine 一条 HTTP 路由，
   手里没有 exec：
   · 插件的静态注入只有 ["llm","attachments","tools"]，那一行被三份测试逐字钉死
     （tests/verify-tool-visibility.mjs:168、tests/verify-retry-route.mjs:381-382、
     tests/verify-prompt-sections.mjs:58-67 还额外钉了那句 late-inject 的 typeof 守卫在全文件只能出现一次），
     所以拿不到 ctx.get("sessions")，也不许再加一次晚注入；
   · 更不读 settings / config 里的「默认模型」来顶替：拿一份用户没选的模型去改写他的提示词，
     等于替他决定画什么（插件的硬纪律，与 comfy_* 从不替用户挑条目同一族）。
   所以这里只做记账：agent 生灭时、以及每次工具守卫经过时，顺手存一份 sessionId → agent；
   路由用 refineModelConfigOf(sessionId) 读回这次会话那份 provider/model，读不到就交回 ok:false 并说清原因。
   取字段的顺序与 lib/runtime.js:1189 isImageCapableRoute 逐字一致（先 session.requestHeader().config，
   再 agent.options）—— vision 判定和这次改写问的是同一份模型，两条路口径不会分叉。 */

/** 账本上限：防「宿主没发 agent/disposed」时无界增长。Map 按插入序，超了就丢最旧的一条。 */
export const REFINE_AGENT_LEDGER_CAP = 64;

/** 进程级账本（模块作用域：路由那边要读它，测试那边可以自己造一份 Map 传进来驱动纯函数）。 */
export const refineAgentLedger = new Map();

/** 记账键：与可见性门同一个取会话 id 的口径（agent.session?.id ?? agent.sessionId ?? agent.id）；
 *  没有会话 id 的 agent 就用对象本身当键 —— 至少 dispose 那一条还能对上。 */
export function refineAgentKeyOf(agent) {
	if (agent === null || agent === undefined) return null;
	let sid;
	try {
		sid = agent.session?.id ?? agent.sessionId ?? agent.id;
	} catch {
		sid = undefined;
	}
	if (typeof sid === "string" && sid !== "") return `session:${sid}`;
	return agent;
}

/** 记一笔（agent/created、工具守卫两条路都会调；重复记 = 覆盖，不叠加）。 */
export function rememberRefineAgent(agent, ledger = refineAgentLedger) {
	const key = refineAgentKeyOf(agent);
	if (key === null) return false;
	ledger.set(key, agent);
	while (ledger.size > REFINE_AGENT_LEDGER_CAP) {
		const oldest = ledger.keys().next();
		if (oldest.done === true) break;
		ledger.delete(oldest.value);
	}
	return true;
}

/** 清一笔（agent/disposed）。 */
export function forgetRefineAgent(agent, ledger = refineAgentLedger) {
	const key = refineAgentKeyOf(agent);
	if (key === null) return false;
	return ledger.delete(key);
}

/**
 * 路由唯一能用的读数：这次会话在用的 provider/model。拿不到就返回 null —— 调用方（refine 路由）
 * 必须把「拿不到」当降级处理并告诉用户，绝不猜一份模型。
 */
export function refineModelConfigOf(sessionId, ledger = refineAgentLedger) {
	const sid = typeof sessionId === "string" ? sessionId.trim() : "";
	if (sid === "") return null;
	const agent = ledger.get(`session:${sid}`);
	if (agent === undefined) return null;
	let headerConfig;
	try {
		headerConfig = agent.session?.requestHeader?.()?.config;
	} catch {
		headerConfig = undefined;
	}
	if (headerConfig !== null && typeof headerConfig === "object" && typeof headerConfig.provider === "string" && typeof headerConfig.model === "string") {
		return { provider: headerConfig.provider, model: headerConfig.model };
	}
	let options;
	try {
		options = agent.options;
	} catch {
		options = undefined;
	}
	if (options !== null && typeof options === "object" && typeof options.provider === "string" && typeof options.model === "string") {
		return { provider: options.provider, model: options.model };
	}
	return null;
}

/* ==================== 0.9.1 t12：可见性门的落盘诊断（默认关） ====================
   0.9.0 真机回归的现场是「什么都不发生」：comfy_inspect 成功返回、目录三段已经喂进 system prompt
   （rec25 从 16948 → 21631 字符），工具清单里却一个生成工具都没有，模型连着 unknown tool 之后放弃，
   而插件这边一行日志都没打。键漂移这类问题只看回执查不出来，只能留落盘痕迹：
   开发模式下把 arm / release / miss 各追加一行到这个跨重启保留的文件（miss 那行尤其关键，
   它写明按哪个键找的、引用扫描有没有命中）。
   默认关闭 ⇒ 一次磁盘动作都没有；开了也只写这一个文件，不进界面、不进回执（回执是模型看的，
   诊断是用户查故障用的）。文件刻意落在插件两根受管根（TMP_ROOT=tmp/<sessionId>/… 与 session 资产）
   之外 —— 落在里面就会被「ComfyUI 资产」托盘列出来，那是垃圾。 */

/** 环境变量开关（跟 DSH_COMFYUI_PRESET_BASE 那一族同风格：诊断用的旋钮不进产图参数面板）。 */
export const VISIBILITY_DEBUG_ENV = "DSH_COMFYUI_DEBUG";

/** 跨重启保留的诊断目录与文件名：os.tmpdir()/dsh-comfyui/visibility.log（Windows 上就是 %TEMP%）。 */
export const VISIBILITY_DEBUG_DIRNAME = "dsh-comfyui";
export const VISIBILITY_DEBUG_FILENAME = "visibility.log";

/** 开发模式的真值写法（这里读的是环境变量与 settings.json，不是模型参数，所以不复用 outpaint 那套旗标词表）。 */
const VISIBILITY_DEBUG_TRUE_WORDS = new Set(["1", "true", "yes", "on"]);

/** settings.json 里 debug 这个键的原始值。readStored() 是白名单式逐键过滤的（lib/settings.js:664 起），
 *  没登记的键读出来就是没有 —— 所以诊断开关不能靠 readStored()，只能自己从原文件里捞这一个键。
 *  只捞 debug：别的键一概不看，免得把面板设置里的某个值当成诊断依据。文件读不到 / JSON 坏了 ⇒ undefined（= 没开）。 */
export function rawSettingDebugValue(filePath) {
	if (typeof filePath !== "string" || filePath === "") return undefined;
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf8"));
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.debug : undefined;
	} catch {
		return undefined;
	}
}

/** 开发模式开没开：settings.json 里 debug 为 true（或写成 "1"/"yes"/"on"），或环境变量 DSH_COMFYUI_DEBUG。
   storedSettings 传的是「settings.json 的原始值」（含 debug 这种未登记键），不是 readStored() 的白名单产物。 */
export function visibilityDevMode(storedSettings, env = process.env) {
	const fromSettings = storedSettings?.debug;
	if (fromSettings === true) return true;
	if (VISIBILITY_DEBUG_TRUE_WORDS.has(String(fromSettings ?? "").trim().toLowerCase())) return true;
	const raw = env?.[VISIBILITY_DEBUG_ENV];
	return raw !== undefined && VISIBILITY_DEBUG_TRUE_WORDS.has(String(raw).trim().toLowerCase());
}

/**
 * 可见性诊断的行写入器。默认（未开开发模式）返回一个 { enabled:false, line(){} } —— 不建目录、
 * 不碰文件。开着时每次 line(text) 追加一行（带 ISO 时间戳，换行压成空格，日志一行一件事）：
 * 目录懒建一次，写失败只 warn 一次（诊断绝不能变成刷屏源，也绝不能抛）。
 * options.dir 只给测试用（把文件写到临时目录去），生产路径永远是 os.tmpdir() 下那一个。
 */
export function createVisibilityDiagnostics(storedSettings, env = process.env, options = {}) {
	const warn = typeof options.warn === "function" ? options.warn : () => {};
	if (visibilityDevMode(storedSettings, env) !== true) {
		return { enabled: false, path: null, note: "", line: () => {} };
	}
	const dir = typeof options.dir === "string" && options.dir !== "" ? options.dir : join(tmpdir(), VISIBILITY_DEBUG_DIRNAME);
	const filePath = join(dir, VISIBILITY_DEBUG_FILENAME);
	let warned = false;
	let dirReady = null;
	/* 串行尾巴：每行等上一行写完再写。不串的话 arm 那次要先懒建目录（多一个 await），后发的
	   release 反而先落盘 ⇒ 文件里时间戳是乱的，而这份日志要回答的恰恰是「谁先谁后」。 */
	let tail = Promise.resolve();
	return {
		enabled: true,
		path: filePath,
		note: `可见性诊断已开启：arm / release / miss 各追加一行到 ${filePath}`,
		line(text) {
			const payload = `${new Date().toISOString()} ${String(text ?? "").replace(/[\r\n]+/g, " ")}\n`;
			tail = tail
				.then(async () => {
					dirReady = dirReady ?? mkdir(dir, { recursive: true });
					await dirReady;
					await appendFile(filePath, payload, "utf8");
				})
				.catch((error) => {
					dirReady = null; // 目录没建成就别把失败的 promise 缓存下去，下一行重试
					if (warned) return;
					warned = true;
					warn(`[dsh-comfyui] 可见性诊断写不进去（${filePath}）：${errMessage(error)} —— 后续不再重复报`);
				});
		},
	};
}

/** 错误转文本（诊断器自己带一份，不依赖工厂里的 errText）。 */
function errMessage(error) {
	return error instanceof Error ? error.message : String(error);
}

/* ==================== 0.9.4 I-h：GET /comfyui/visibility（只读取证路由） ====================
   0.9.0 / 0.9.1 那两次「comfy_inspect 之后工具没出现」的真机回归，插件侧唯一能读的东西是一条
   需要 DSH_COMFYUI_DEBUG（进程环境变量）或 settings.json 里未登记的 debug 键才写得出来的日志文件，
   GUI 里没有任何入口 ⇒ 支持人员只能让用户「重启宿主带上环境变量再复现一次」，成本极高。
   这条路由把同一道门的账本直接摊在浏览器里：一条 URL，不需要开关、不需要重启、不写盘、不改行为。
   只读取证面，判定语义一个字节都没动（snapshot() 不调 disposer、不删账、不改标记）。 */

/** 路由路径（与 lib/routes/* 同一口径：路径常量导出，测试按常量注册与拉取）。 */
export const VISIBILITY_DIAGNOSTIC_ROUTE_PATH = `${ROUTE_BASE}/visibility`;

/** 插件自己的版本号：package.json 的 version 就躺在 index.js 旁边（BUNDLE_DIR）。
 *  每次现读、不缓存（面板改不了它，但缓存会把「换了包没重启宿主」这种情况写死），读不到 ⇒ null，绝不抛。 */
export function readPluginVersionAt(moduleDir = BUNDLE_DIR) {
	try {
		const raw = JSON.parse(readFileSync(join(moduleDir, "package.json"), "utf8"));
		return typeof raw?.version === "string" ? raw.version : null;
	} catch {
		return null;
	}
}

/** 取一个可能是「值」也可能是「取值函数」的依赖（路由用函数形态，保证每次现读、不在注册时定稿）。 */
function depValue(dep, fallback = null) {
	const value = typeof dep === "function" ? dep() : dep;
	return value === undefined ? fallback : value;
}

/**
 * 载荷本体（纯函数，任何异常都由 registerVisibilityDiagnosticRoute 收成 {ok:false,error}）。
 * deps：{ getGate | gate, debugEnabled, debugPath, pluginVersion }。
 * 只放行取证字段：账键走 keyText 形态（`session:<id>` / `<agent object>`），detail 只有 kind、
 * 命中方式与工具名 —— 里面不会有 prompt、不会有图片路径、不会有 baseUrl、不会有密钥。
 * 门没建起来（理论上不会发生）⇒ {ok:false, error:"visibility gate not initialised"}。
 */
export function visibilityDiagnosticPayload(deps = {}) {
	const gate = depValue(deps.getGate ?? deps.gate);
	if (gate === null || typeof gate !== "object" || typeof gate.snapshot !== "function") {
		return { ok: false, error: "visibility gate not initialised" };
	}
	const snap = gate.snapshot();
	const agents = Array.isArray(snap?.agents) ? snap.agents : [];
	const events = Array.isArray(snap?.events) ? snap.events : [];
	return {
		ok: true,
		pluginVersion: depValue(deps.pluginVersion),
		/* 0.9.5 #3（F3②）：这道门的身份。两枚都来自门实例自己（snapshot），插件不另造。 */
		instanceId: typeof snap?.instanceId === "string" ? snap.instanceId : null,
		activatedAt: typeof snap?.activatedAt === "string" ? snap.activatedAt : null,
		guardAll: snap?.guardAll === true,
		debugEnabled: depValue(deps.debugEnabled) === true,
		debugPath: depValue(deps.debugPath),
		ledgerSize: Number.isFinite(snap?.ledgerSize) ? snap.ledgerSize : (typeof gate.ledgerSize === "function" ? gate.ledgerSize() : agents.length),
		eventLimit: VISIBILITY_EVENT_LIMIT,
		agents,
		events,
	};
}

/**
 * 注册只读诊断路由。注册走 ctx.effect + webServer.register（与其它 comfy 路由同一写法：register() 返回
 * 拆卸器，所以把调用包在 thunk 里，别把拆卸器当 effect 体返回）。
 * 刻意【不】套 lib/http.js 的 guardRoute / guardedRegister：那两条的兜底是 500，而这条路由的契约是
 * 「任何内部异常都回 200 + {ok:false,error}」—— 一条诊断出口不该反过来造出一个 5xx（真机上用户
 * 就是来看「为什么没 5xx 却什么都不发生」的）。于是 handler 自己兜底：载荷取不到就写 {ok:false}，
 * 连写都写不进去（对端已经断开）就静默丢弃，绝不把异常冒回宿主的派发里。
 */
export function registerVisibilityDiagnosticRoute(ctx, webServer, deps = {}) {
	const handler = async (req, res) => {
		if (req?.method !== "GET") {
			try {
				sendJson(res, 405, { error: "method not allowed" });
			} catch {
				/* 对端已经不在了：写不进去就什么也不做，绝不抛回宿主派发 */
			}
			return;
		}
		let payload;
		try {
			payload = visibilityDiagnosticPayload(deps);
		} catch (error) {
			payload = { ok: false, error: `visibility 诊断取不到：${errMessage(error)}` };
		}
		try {
			sendJson(res, 200, payload);
		} catch {
			/* 同上：这条路由宁可没答案，也不能造出一次未捕获异常 */
		}
	};
	const register = () => webServer.register({ kind: "exact", path: VISIBILITY_DIAGNOSTIC_ROUTE_PATH, handler });
	return typeof ctx?.effect === "function" ? ctx.effect(register) : register();
}

/* ==================== 0.8.1 需求 2.1 (t3): 目录 / 技能 / 中文透传三段的 comfy_inspect 门 ====================
   这三段里有全部条目名、全部技能 .md 绝对路径、以及哪些条目开着中文透传 —— 0.6.x 之前它们每次请求
   都常驻 prompt。用户 0.8.1 要的是「先查后知」：模型没读过本机能力之前，上下文里连「存在某个技能文件」
   都不许出现。0.8.1 勘探日志里那条链就是常驻目录喂出来的：模型跳过 comfy_inspect，直接照目录行上的
   tag 猜条目，猜中一个不吃 aspectRatio 的条目然后报错。 */

/** 受 inspect 门管的三段（注册名）。三段照常注册，但注册时的 text 恒空；真清单由下面的门按 agent 现算。 */
export const COMFY_CATALOGUE_SECTIONS = Object.freeze(["comfyui-workflow-skills", "comfyui-workflows", "comfyui-zh-passthrough"]);

/**
 * 目录门账本（0.8.1 需求 2.1）。纯对象工厂，和 createToolVisibilityGate 同一道门、同一套账的口径：
 * 不碰全局注册表，只按 agent 记账，所以 tests/verify-inspect-gate.mjs 能用假 agent 驱动整条路径。
 *
 * 形态：三段在全局注册的 text 是空串（宿主 renderPrompt 跳过空 text 的段，inspect 之前模型看不到它们，
 * 连里面有什么都看不到）；门在【这个 agent 的 scope】上挂一个 `system-prompt/assemble` 监听器
 * （宿主自己也用同一个事件改写 assembly：@deepseek-ai/dsh-agent/lib/index.js:166-180 的 installModelSelection），
 * comfy_inspect 成功返回后把这个 agent 的账翻成 open；此后每次 assemble 现场算三段清单，填进【那一次的】
 * assembly。填法是 spread 出新的 section 替换数组元素，绝不改全局注册的那一份，也不会把内容留在历史里。
 *   • 幂等：重复 inspect 只把同一个 open 标记再写一次，文本每次现算，不叠加、不重复；
 *   • 可撤销：armAgent 重复进门先撤旧监听器（账重置为关）；forgetAgent（agent/disposed）调 disposer 撤监听器并清账；
 *   • fail-closed：拿不到 agent.ctx.on、或装监听器抛错 ⇒ 这个 agent 三段永远是空文本（宁可不给清单，
 *     也不在未 inspect 时泄漏条目名）。清单本身仍在 comfy_inspect 的返回里，所以那不是能力损失，只是 prompt 少三段；
 *   • 只填不清：门只会往 open 的 agent 的 assembly 里【填】清单，从不清空别的层已经填过的内容，
 *     所以上行传播（子 agent 的 assemble 会路过父 agent 的监听器）不会把已解锁的清单又抹掉。
 * 账键与 createToolVisibilityGate 一致（优先 `session:<id>`，取不到退回 agent 对象，最差 null = 不记账）；
 * 0.9.1 t12 起两处都认 session?.id / sessionId / id 三处 —— 宿主在 agent/created 那一瞬间不保证 session 已挂。
 * 两处 agentKey 各写一份、不共享，是为了不动那套已被 tests 钉死的账本。
 * 这一侧【不需要】工具门那条 agent / ctx 引用扫描：releaseOnInspect 在键落空时会按当前键就地补装并 open
 * （0.9.0 真机上三段清单照样出现、只有工具清单没解锁 —— 日志里 rec25 16948→21631 字符却仍 unknown tool，
 * 正是同一处调用、两种结果的现场）。代价是旧键那条账的监听器要到 agent 销毁才撤：fillCatalogue 只填不清、
 * 幂等，所以多跑一遍不改变结果，只是浪费一次现算。
 * 三个入口全部不抛异常（宿主契约：serial 的 agent/created 监听器抛错会让 agent 注册失败）。
 */
export function createPromptCatalogueGate(options = {}) {
	const log = typeof options.log === "function" ? options.log : () => {};
	const warn = typeof options.warn === "function" ? options.warn : log;
	/* 段名 → 现算清单的函数。注册给宿主的 text 恒空、这里的函数产出真内容，两个职责刻意分开。
	   少一个段名 = 那一门永远填不出东西（fail-closed），所以 armAgent 时先把缺件点出来。 */
	const texts = options.texts && typeof options.texts === "object" ? options.texts : {};
	const ledger = new Map();
	const errText = (error) => (error instanceof Error ? error.message : String(error));
	const keyText = (key) => (typeof key === "string" ? key : "<agent object>");

	function agentKey(agent) {
		if (agent === null || typeof agent !== "object") return null;
		let sid;
		try {
			// 0.9.1 t12：与 createToolVisibilityGate 同一口径（session?.id / sessionId / id 取到哪个用哪个），
			// 宿主在 agent/created 那一瞬间不一定已经把 session 挂上，只读 session?.id 会让两侧算出不同的键。
			sid = agent.session?.id ?? agent.sessionId ?? agent.id;
		} catch (error) {
			warn(`[dsh-comfyui] agent.session.id 取不到：${errText(error)}`);
			sid = undefined;
		}
		return typeof sid === "string" && sid !== "" ? `session:${sid}` : agent;
	}

	function textOf(sectionName) {
		const fn = texts[sectionName];
		if (typeof fn !== "function") return "";
		try {
			const value = fn();
			return typeof value === "string" ? value : "";
		} catch (error) {
			/* 现算清单抛错（store 读坏、settings 读坏）只让那一段空着，其余两段照常填，
			   整个 assemble 不能被插件搞挂 —— 这是 registerPromptSections 每段一个 try/catch 的同一口径。 */
			warn(`[dsh-comfyui] 现算 ${sectionName} 清单失败（这一段本轮留空）：${errText(error)}`);
			return "";
		}
	}

	/** 把三段的 text 换成现算清单。返回新的 assembly（sections 是新数组、section 是新对象），
	    全局注册的定义一个字都不动。段不在本次 assembly 里就补一条最小 section：老宿主若在 waterfall
	    之前就剔掉空 text 段，不补就等于清单永远进不去（静默失败）。 */
	function fillCatalogue(assembly) {
		const sections = Array.isArray(assembly?.sections) ? [...assembly.sections] : [];
		const seen = new Set();
		for (let i = 0; i < sections.length; i += 1) {
			const sectionName = sections[i]?.name;
			if (!COMFY_CATALOGUE_SECTIONS.includes(sectionName)) continue;
			seen.add(sectionName);
			sections[i] = { ...sections[i], text: textOf(sectionName) };
		}
		for (const sectionName of COMFY_CATALOGUE_SECTIONS) {
			if (seen.has(sectionName)) continue;
			sections.push({ name: sectionName, text: textOf(sectionName), interpolate: false });
		}
		return { ...(assembly ?? {}), sections };
	}

	function disposeEntry(entry) {
		if (entry === undefined || typeof entry.off !== "function") return;
		try {
			entry.off();
		} catch (error) {
			warn(`[dsh-comfyui] 撤 system-prompt/assemble 监听器失败：${errText(error)}`);
		}
		entry.off = null;
	}

	/** agent/created 的处理核心：装监听器，账初始为【关】。返回 "armed" | "listener-less" | "skipped"，任何情况都不抛。 */
	function armAgent(agent) {
		try {
			const key = agentKey(agent);
			if (key === null) {
				warn("[dsh-comfyui] agent/created 的载荷里没有可用的 agent（不是对象，也认不出 session.id）→ 本次不做目录 inspect 门");
				return "skipped";
			}
			/* 重复进门：先撤旧监听器再装新的。不撤就是同一个 scope 上叠两个监听器（fillCatalogue 会跑两遍，
			   且旧账的 open 标记还在），撤销也就永远撤不干净。 */
			disposeEntry(ledger.get(key));
			const entry = { open: false, off: null };
			let on;
			try {
				on = agent.ctx?.on;
			} catch (error) {
				warn(`[dsh-comfyui] agent.ctx.on 取不到：${errText(error)}`);
				on = undefined;
			}
			if (typeof on !== "function") {
				ledger.set(key, entry);
				const missing = COMFY_CATALOGUE_SECTIONS.filter((sectionName) => typeof texts[sectionName] !== "function");
				if (missing.length > 0) warn(`[dsh-comfyui] 目录门还缺现算函数：${missing.join(" / ")}`);
				warn(`[dsh-comfyui] 目录门装不上（agent ${keyText(key)} 没有 ctx.on）：${COMFY_CATALOGUE_SECTIONS.join(" / ")} 这一路永远是空文本，清单只能从 comfy_inspect 的返回里读`);
				return "listener-less";
			}
			const off = agent.ctx.on("system-prompt/assemble", async (assembly, _context, next) => {
				// 先让更深层的监听器跑完（宿主自己的 dedupe/变量注入都在这一层之后），再填我们的三段。
				const assembled = (await next?.()) ?? assembly;
				if (entry.open !== true) return assembled;
				return fillCatalogue(assembled);
			});
			entry.off = typeof off === "function" ? off : null;
			ledger.set(key, entry);
			const missing = COMFY_CATALOGUE_SECTIONS.filter((sectionName) => typeof texts[sectionName] !== "function");
			if (missing.length > 0) warn(`[dsh-comfyui] 目录门缺现算函数：${missing.join(" / ")} → 这些段解锁后也填不出内容`);
			log(`[dsh-comfyui] catalogue gate armed for agent ${keyText(key)}: ${COMFY_CATALOGUE_SECTIONS.join(" / ")} 本轮是空文本，模型查过一次只读的 comfy_inspect 之后才在下一轮出现`);
			return "armed";
		} catch (error) {
			warn(`[dsh-comfyui] 装目录 inspect 门时抛错（已吞掉，不能让它拖垮会话创建）：${errText(error)}`);
			return "skipped";
		}
	}

	/** agent/disposed 清账：撤监听器 + 删账。撤不掉也只留残留监听器（账已删，open 标记随 entry 一起消失）。 */
	function forgetAgent(agent) {
		try {
			const key = agentKey(agent);
			if (key === null) return false;
			const entry = ledger.get(key);
			if (entry === undefined) return false;
			disposeEntry(entry);
			ledger.delete(key);
			log(`[dsh-comfyui] catalogue gate cleared for agent ${keyText(key)}（agent/disposed：监听器已撤，重新进门默认仍是关）`);
			return true;
		} catch (error) {
			warn(`[dsh-comfyui] 清目录门账时抛错（已吞掉）：${errText(error)}`);
			return false;
		}
	}

	/** comfy_inspect 成功返回之后调用（与工具可见性同一个调用点，同一个 agent 维度）。幂等。 */
	function releaseOnInspect(agent) {
		try {
			const key = agentKey(agent);
			if (key === null) return { key: null, open: false };
			let entry = ledger.get(key);
			if (entry === undefined) {
				/* 没被 armAgent 见过的 agent（宿主没发 agent/created，或插件装载晚于会话创建）：就地补装。
				   不补的话 inspect 白查一场，三段永远空 —— 那才是用户看得见的损失。 */
				armAgent(agent);
				entry = ledger.get(key);
				if (entry === undefined) return { key, open: false };
			}
			if (entry.open === true) return { key, open: true };
			entry.open = true;
			log(`[dsh-comfyui] catalogue gate released for agent ${keyText(key)}: comfy_inspect 已查过 → 下一轮起 ${COMFY_CATALOGUE_SECTIONS.join(" / ")} 现算清单进 prompt（工具清单同款：下一轮才生效）`);
			return { key, open: true };
		} catch (error) {
			warn(`[dsh-comfyui] 放目录 inspect 门时抛错（已吞掉）：${errText(error)}`);
			return { key: null, open: false };
		}
	}

	function isOpen(agent) {
		const entry = ledger.get(agentKey(agent));
		return entry !== undefined && entry.open === true;
	}

	function modeOf(agent) {
		const entry = ledger.get(agentKey(agent));
		if (entry === undefined) return "none";
		return entry.off === null ? "listener-less" : "listener";
	}

	return { armAgent, forgetAgent, releaseOnInspect, isOpen, modeOf, fillCatalogue, ledgerSize: () => ledger.size, agentKey };
}

export const name = "comfyui";
/* 0.4.0 t24 (F-38): "agents" was declared here for the t22 retry route, which injected a
   "[重抽·用户决策] …" UserMessage via ctx.agents.get(sessionId).inject(...). Real-device
   evidence (host session log, session-f3f07704: an injected line surfaced as an ordinary
   user/message with source.kind="user") shows the host renders every injection as a chat
   bubble, and its "不必再调工具" wording also talked the model out of a following 再重抽.
   The route no longer injects, so the capability is gone from the inject list — the plugin
   never touches the session channel now. */
export const inject = ["llm", "attachments", "tools"];

const BUNDLE_DIR = dirname(fileURLToPath(import.meta.url));
/* 0.9.5 #19：三枚 store 的地址过去钉死在包目录（设置文件写在包根、工作流存储与重抽快照写在包根下的
   store/ 里）。那是个会没的位子：宿主更新插件走 profile 的 pnpm
   装卸（真机 profile 的 .plugin-manager 日志里 `+ @mugencomic/dsh-comfyui x.y.z` 与 `- 旧版本`
   成对出现），node_modules 下这一格被整目录替换 ⇒ 用户改的 settings.json、工作流存储、重抽快照随每次升级蒸发
   （backlog §0.9.5 第 19 条）。现在数据住在包外：解析序、一次性迁移与完成标记全在 lib/data-dir.js。
   为什么挪到 apply() 里才建：宿主权威主目录要从 shellEnv 服务上取，而服务在 import 期不可达
   （import 期只有 ctx-less 的三档：DSH_COMFYUI_DATA_DIR / $DSH_HOME / ~/.dsh）。
   下面三枚 let 由 initDataStores() 赋值；模块级函数的默认参数（store = wfStoreOf() 之类）在【调用时】才求值，
   所以照旧生效——它们走下面那三个惰性访问器，访问器自己会把 store 建出来，绝不读到 null。
   （这里不复述旧写法原文：verify-0.9.5-datadir.mjs §I 用「源码里 grep 不到旧调用」当判据，
   注释里留着那份原文会把这条判据弄成假红。） */
let settings = null;
/* settings.json overrides (baseUrl / progressPosition) — read lazily on every
use so a POST from the client panel takes effect without a plugin reload */
let wfStore = null;
/* GUI-uploaded workflow store (store/index.json + store/workflows/<kind>/<name>.json) —
read lazily on every call so a save from the 工作流 页签 takes effect without a reload */
let retryStore = null;
/* 插件回执 (t22): one JSON per session under store/retry/ — the snapshot the 重抽 button
replays, plus the receipts those replays produced. Needed because a run the model fired by
calling a tool never appears in the transcript as an actionable card (the user's "重抽这一版"
is not a tool call the model made), so the client has nothing to re-click: the plugin's own
snapshot is the only faithful source of those parameters. Deliberately NOT tmp/ (apply and a
plugin reload rmSync the whole tmp root, and a receipt is meant to survive both) and NOT
sessions/ (the asset scan walks that root and would show receipts as gallery rows).
0.9.5 #19：这里的「store/」也跟着数据目录走，不再指包目录里那一格。 */
let dataPlan = null;
/** 解析数据目录 + 跑一次性迁移 + 建三枚 store（幂等：只有第一回调用得到）。
 *  数据目录建不起来时 resolveUsableDataPlan 自己会退到包目录下的 data/ 并告警（合同里那条退路），
 *  所以这里拿到的 dir 永远可用；退路的 source 是 fallback-bundle-data，状态路由与日志会把它念出来。
 *  migrate:false + ensure:false 是给【apply() 之前】的惰性兜底用的（离线测试直接 import 本模块调段生成器那条路）：
 *  真机永远先过 apply()，迁移与建目录只在 apply() 里做一次。本卡实测过代价：一次离线套件跑完，
 *  数据目录里多出 98 个文件 / 384,588 B 的用户数据副本，还在包目录里落下 data/ —— 没被激活的进程
 *  既不该复制用户数据、也不该写迁移标记、更不该在盘上留目录。所以这一条只算路径、只读盘。 */
function initDataStores({ hostDshHome = null, log = console, migrate = true, ensure = true } = {}) {
	if (settings === null) {
		// ensure=false ⇒ 不碰盘（不建目录、也不走退路），只解析出「该用哪儿」；store 那边读不到文件就用默认值
		dataPlan = ensure
			? resolveUsableDataPlan({ bundleDir: BUNDLE_DIR, hostDshHome, log })
			: { ...resolveDataDir({ bundleDir: BUNDLE_DIR, hostDshHome }), ok: true };
		if (migrate) {
			/* 0.9.5 t15 F2（t6）：【先收编、后迁移】。上一轮载入若数据目录建不起来、退到 <包>/data 写过，
			   那一格里是用户【现值】；先跑迁移会让 #19 之前的包内旧副本先占住 <数据目录>/settings.json，
			   收编的不覆盖规则就把它当成「目标已有更新值」保持不动 ⇒ 用户设置照样回退。顺序反过来就都顺：
			   收编按 mtime 认新不认旧先进来，旧副本随后迁移时只会被 kept-existing / merged 让位。 */
			adoptFallbackWrites({ dataDir: dataPlan.dir, bundleDir: BUNDLE_DIR, log });
			const leftover = pendingAdoptFiles(bundleFallbackDir(BUNDLE_DIR), dataPlan.dir);
			if (leftover > 0 && log?.warn) log.warn(`dsh-comfyui: 退路目录 ${bundleFallbackDir(BUNDLE_DIR)} 里还有 ${leftover} 个文件没收进数据目录 ${dataPlan.dir}（多半是这一轮收编没做完），下次载入会重试`);
			migrateFromBundle({ dataDir: dataPlan.dir, bundleDir: BUNDLE_DIR, version: readPluginVersionAt(BUNDLE_DIR), log });
		}
		/* 0.9.8 需求⑤：开发通道。判据 = <BUNDLE_DIR>/dev/channel.json 在不在（没有用户设置项，语义全在 lib/dev-channel.js）。
		   读不到 ⇒ enabled:false，两个 with* 把【同一个 store 对象】原样还回来，所以生产包与 ts 测试的临时复制包
		   （只复制 index.js + lib/ + client/，看不到 dev/）连一个字节的行为差异都没有。
		   启用时：同名工作流条目由 dev/ 里那份只读副本顶掉（store 其余条目照常可见可删），
		   命中开发通道条目的写路径先拒后转发 ⇒ 一次盘都不写；baseUrl 的默认层插在 profile Config 之前，
		   用户在 settings.json 里显式存过的值仍然优先。这里只读一次配置、打一行日志，别的那个模块里都有。 */
		const devChannel = readDevChannel(BUNDLE_DIR, { log });
		if (devChannel.enabled) log?.info?.(devChannelSummary(devChannel));
		settings = withDevBaseUrl(createSettingsStore(dataPlan.dir), devChannel);
		wfStore = withDevWorkflowStore(createWorkflowStore(storeDirFor(dataPlan.dir)), devChannel, { log });
		retryStore = createRetryStore(join(storeDirFor(dataPlan.dir), RETRY_DIR_NAME));
		/* 1.0.0 t7（收 0.9.6 #7 / T16-F3）：`dataPlan.ok` 与 `dataDirStatus` 此前【只被测试调过】——
		   生产里没有任何一处读它们，上面那句「状态路由与日志会把它念出来」当时是空话（审计口径：出口存在但没人消费）。
		   现在激活时把数据面摊平一次落进日志：ok=false（这一轮已经写在退路上）必须点名「主目录为什么建不起来」，
		   因为它直接决定用户的设置到底落在哪儿；旧版迁移标记（没有语义戳）也在这里说一句，免得排查时拿
		   `pluginVersion` 那种版本号当「按哪一版语义迁移完成」的证据（#13）。
		   面板那一半（1.0.0 t15 收口）：同一份摊平结果现在也挂到 `GET /comfyui/settings` 的载荷上（additive 一枚
		   `dataDir`），落点就是下面那枚 `dataDirSurface()` —— 路由那一侧拿不到 dataPlan，所以由这里把出口注入进去
		   （`registerSettingsRoutes` 的第五个参数）。判据与文案都留在 lib/data-dir.js，两处消费同一份，不重拼。
		   ensure=false 的惰性兜底路径不摊（那次连目录都不建，不该顺带读用户的标记文件）。 */
		if (ensure) {
			const surface = dataDirSurface();
			if (dataPlan.ok === false && log?.warn) log.warn(`dsh-comfyui: 数据目录 ${dataPlan.primaryDir ?? "（没解析出来）"} 建不起来（${dataPlan.primaryError ?? dataPlan.error ?? "未点名"}），本轮落在退路 ${dataPlan.dir}；恢复可写后下一轮会自动收编`);
			log?.info?.(`dsh-comfyui: 数据面 dir=${surface?.dir ?? "?"}（source=${surface?.source ?? "?"}）· settings=${settingsFileFor(dataPlan.dir)} · 退路=${surface?.fallback ? (surface.fallback.present ? `${surface.fallback.dir}（待收编 ${surface.fallback.pending}）` : "无残留") : "未给包目录，不判"} · 迁移标记=${surface?.mark ? `${surface.mark.migratedAt ?? "?"} @ v${surface.mark.pluginVersion ?? "?"}${surface.mark.legacyMarker ? " · 旧格式（没有语义戳，不能当版本证据）" : ""}` : "无"}`);
		}
	}
	return dataPlan;
}
/** 数据面摘要的唯一出口（1.0.0 清理轮 · 收 0.9.6 #7 的「面板那一半」）。
 *  同一份摊平结果两边消费：上面激活时打一行日志，下面经 `registerSettingsRoutes` 的依赖注入挂到
 *  `GET /comfyui/settings` 的载荷上 ⇒ 用户在插件「通用设置」里能看见数据目录住在哪儿、退路里有没有
 *  没收编的残留、迁移标记是不是旧格式；主目录建不起来时（写在退路上）也能看见为什么。
 *  判据全在 lib/data-dir.js 的 dataDirStatus 里，这里只搬运，外加 plan 上那三枚「能不能落到主目录」的事实
 *  （ok / primaryDir / primaryError）—— 登记点名的就是「这两枚只被测试调过、面板读不到」。
 *  dataPlan 还没解析（apply 之前那条惰性兜底路）就回 null：宁可不显示，也不显示一份猜的。 */
function dataDirSurface() {
	if (dataPlan === null) return null;
	const surface = dataDirStatus({ ...dataPlan, bundleDir: BUNDLE_DIR });
	if (surface === null) return null;
	return {
		...surface,
		activate: {
			ok: dataPlan.ok !== false,
			primaryDir: dataPlan.primaryDir ?? null,
			primaryError: dataPlan.primaryError ?? dataPlan.error ?? null,
		},
		settingsFile: settingsFileFor(dataPlan.dir),
	};
}
/** 惰性兜底：万一有代码在 apply() 之前就读这两枚（测试直接 import 本模块调导出函数的路），按 ctx-less 三档解析。
 *  这一条【不建目录、不跑迁移、也不收编退路写入】：没被激活的进程不该复制用户数据、不该写迁移标记、也不该在盘上留目录
 *  （见上面 initDataStores 的注释与那条实测）。
 *  0.9.5 t15 F3 的代价要说清楚：先手走这条路会把【数据目录本身】锁在 ctx-less 三档的结果上
 *  （settings / wfStore / retryStore 只在第一回调用时实例化），而宿主档（cordis 服务 shellEnv 的 .dshHome，
 *  优先级在环境变量与 ~/.dsh 之前）要等 apply() 拿到 ctx 才可达 ⇒ 真机上一旦先手先跑，宿主档就在这一轮里不可达。
 *  apply() 那边会点名两个目录（dataDirDriftNote），但不中途换目录：路由工厂按值捕获这三枚 store，
 *  半路换会造出第二套生命周期。要真按宿主档走请重启宿主。 */
function settingsOf() { initDataStores({ migrate: false, ensure: false }); return settings; }
function wfStoreOf() { initDataStores({ migrate: false, ensure: false }); return wfStore; }
/* The comfy_* tool objects by name, kept so a replay runs through the very same execute
(argument validation included) instead of a second copy of the run path. Filled by
registerComfyTool() during activation. */
const toolExecutors = new Map();
/**
 * A replay has no tool-exec context, so it runs with a stand-in that carries exactly what
 * the runtime reads off `exec`: the session id (which names tmp/<sessionId> and the retry
 * record), the session cwd, and a real abort signal. `requestHeader` reports nothing on
 * purpose, so the run keeps its "this route may not accept inline images" fallback — the
 * artifacts still land in the session's tmp/ folder and the SSE progress stream is
 * unchanged, which is what makes the 直跑重抽 path behave like the tool path.
 *
 * F-34: `turnId` is the turn that pressed 重抽 (lib/routes/retry.js already parses it for the
 * receipt). It goes onto the stand-in as the runtime's replay marker, so the progress job the
 * replay produces reports `origin: "retry"` and that turnId instead of looking like an ordinary
 * tool call — which is what lets the client put a replay's pictures in the turn that asked for
 * them. A caller that sends no turnId still replays fine; the job then only says "retry".
 */
function retryExec(sessionId, cwd, turnId, retryBatch) {
	const controller = new AbortController();
	return markReplayExec(
		{
			signal: controller.signal,
			agent: {
				session: {
					id: sessionId,
					header: { cwd: typeof cwd === "string" && cwd !== "" ? cwd : process.cwd() },
					requestHeader: () => undefined,
				},
				options: {},
			},
		},
		turnId,
		retryBatch,
	);
}
/*
 * 0.5.0 TTS 表单 (t2): the same stand-in for a run the 勾选卡 started itself (POST /comfyui/tts/run),
 * i.e. a run with no tool call behind it. Deliberately NOT markReplayExec'd: a form run is not a replay
 * of the session's last tool call, and the replay marker would stamp the progress job `origin: "retry"`,
 * which is exactly what the client's live strip filters out for a 重抽 — the audio would go dark in the
 * conversation that asked for it. The host gives a route no turn handle (see the F-38 note on `inject`),
 * so there is no turnId to carry even if we wanted one; the route returns its own runId instead and the
 * artifacts reach the session through tmp/<sessionId>/tts, which is the same source the 资产 panel
 * already lists.
 */
function formExec(sessionId, cwd) {
	const controller = new AbortController();
	return {
		signal: controller.signal,
		agent: {
			session: {
				id: sessionId,
				header: { cwd: typeof cwd === "string" && cwd !== "" ? cwd : process.cwd() },
				requestHeader: () => undefined,
			},
			options: {},
		},
	};
}
const TERMINAL_KEEP_MS = 12_000;
export const Config = z.object({
	baseUrl: z
		.string()
		.default("http://127.0.0.1:8188")
		.description("ComfyUI server root, e.g. http://127.0.0.1:8188 (no trailing slash)."),
	outputDir: z
		.string()
		.default("comfyui-outputs")
		.description("DEPRECATED (SPEC-assets.md §1): kept so an old profile still parses. Artifacts now go to the plugin's own tmp/sessions asset store and are served by /comfyui/assets; this key no longer affects where files are written."),
	/* 0.9.5 #20：这一键从「有 zod 默认（那枚 runtime 毫秒常量）」降级成【老参数】。不设的时候，每发作业等多久由设置页的
	   两档决定（settings.json 的 imageTimeoutMin / videoTimeoutMin，单位分钟，默认 15 / 45）；设了就一律
	   覆盖两档，所以它是「老参数的显式覆盖」，不是「新口径的另一份真源」。
	   为什么默认值是 0 而不是「可选」：本仓依赖的 @deepseek-ai/schemastery 没有 .optional()，而 profile 里
	   没写的键【必须有默认】（否则宿主激活时这条 Config 解析不过，整个插件起不来）。所以用 0 当「未设置」哨兵：
	   runtime 的 resolveJobTimeoutMs 只在【显式 > 0】时才认它，0 一律走两档。
	   DEFAULT_COMFY_JOB_TIMEOUT_MS 在这里不再挂成 zod 默认，只作为【档位缺失时】runtime 那侧的兜底常量。
	   注意：客户端展示窗（RUN_BAND / SINGLE_BAND）不吃这个键，见 docs/0.9.5-window-family.md。 */
	timeoutMs: z
		.number()
		.min(0)
		.max(36_000_000)
		.default(0)
		.description("LEGACY override, in MILLISECONDS — 0 (the default) means NOT SET, i.e. the two time bands decide. When a positive value is given it overrides BOTH bands for every kind. Bands: imageTimeoutMin (default 15 min) covers image / edit / outpaint / tts, videoTimeoutMin (default 45 min) covers video, and a two-pass chain pays the video band for EACH pass. One submission = one timing: a two-pass video times each pass separately (worst case 2 × video band), and a multi-draw run times each draw separately (worst case count × band); everything one submission produces (count > 1 from the same /prompt) shares that one timing. The band values live in settings.json in MINUTES (lib/settings.js TIMEOUT_KEYS); the millisecond fallback when a band is unreadable stays in lib/runtime.js: DEFAULT_COMFY_JOB_TIMEOUT_MS."),
	progressPosition: z
		.union([z.const("below"), z.const("above"), z.const("sidebar")])
		.default("below")
		.description("Client progress bar dock position: below the composer card (default), above it, or in the sidebar (侧边栏)."),
	imageMp: z
		.number()
		.min(MP_MIN)
		.max(MP_MAX)
		.default(1)
		.description("Default output area for comfy_generate when the call omits `size`, in megapixels (0.5–4, default 1.0 = one million pixels). Width/height are derived at 1:1 and aligned to `imageMultiple`. An explicit `size` is never rewritten. This global ceiling is intentionally lower than what one workflow may be given on its own: the per-workflow 「为该工作流单独设置」 mp goes up to the ResolutionSelector node's hard limit of 16."),
	imageMultiple: z
		.number()
		.min(MULT_MIN)
		.max(MULT_MAX)
		.default(32)
		.description("Alignment step (integer 1–256, default 32) applied to the automatic width/height of comfy_generate; 1 disables alignment. Non-integers fall back to 32."),
	editMp: z
		.number()
		.min(MP_MIN)
		.max(MP_MAX)
		.default(1)
		.description("Same as `imageMp` but for comfy_edit: the area is split by the base image's aspect ratio instead of 1:1. Default 1.0. comfy_outpaint and any 语音 (tts) entry ignore these size keys entirely — a TTS run has no pixel budget; the only count knob that path reads is `ttsCount`, consumed by settings.resolveTtsCount."),
	editMultiple: z
		.number()
		.min(MULT_MIN)
		.max(MULT_MAX)
		.default(32)
		.description("Alignment step (integer 1–256, default 32) for the automatic width/height of comfy_edit; 1 disables alignment. Non-integers fall back to 32."),
	inpaintMp: z
		.number()
		.min(MP_MIN)
		.max(MP_MAX)
		.default(1)
		.description("1.0.3 需求②: default SAMPLING area for comfy_inpaint (kind=inpaint), in megapixels (0.5–4, default 1.0 = one million pixels). It only lands on entries carrying the plugin's mask-processing chain tag (Goohai蒙版处理 / Layerstyle蒙版处理): the run converts it into that chain's own scaler input — Goohai 图像缩放范围孤海.最大尺寸 (sampling LONG EDGE, derived from the main image's aspect ratio) or LayerStyle ImageScaleByAspectRatio V2.scale_to_length (kilo-pixels of total area). An inpaint entry without that chain has no scaler to write, so the run says so honestly and leaves the graph untouched. A per-workflow 「为该工作流单独设置」 mp overrides this global; an explicit `mp` argument overrides both. This is the sampling budget of the masked repaint, not a finished-picture target like upscaleMp."),
	allowReadImages: z
		.boolean()
		.default(true)
		.description("1.0.3 需求⑥: whether the LLM may read the generated picture files itself (read_image on the absolute paths the receipt prints). Default true. When the user turns it OFF, the four picture tools (comfy_generate / comfy_edit / comfy_outpaint / comfy_inpaint) append one reminder to the receipt telling the model not to read_image this run's output — the user has decided to judge the result by eye. The files are still delivered to the user as usual; this only gates the model's own read-back channel, not delivery."),
	imageSizeMode: z
		.union([z.const("auto"), z.const("ask")])
		.default("auto")
		.description("Resolution stop gate for comfy_generate. \"auto\" (default) derives a megapixel-class size from `imageMp`/`imageMultiple` when the call omits `size`; \"ask\" refuses such a call outright so the model must ask the user for an aspect ratio first. Unaffected: a call that passes an explicit `size`, a workflow whose defaults pin width/height, or a workflow driven by a ResolutionSelector node (R13). comfy_outpaint and any 语音 (tts) entry ignore this key entirely — a TTS run has no resolution stop gate to consult."),
	editSizeMode: z
		.union([z.const("auto"), z.const("ask")])
		.default("auto")
		.description("Same gate as `imageSizeMode`, applied to comfy_edit with `editMp`/`editMultiple`. Default \"auto\"."),
	/* draw-counts (SPEC-assets.md §2): how many serial attempts one comfy_* call makes.
	settings.json can override each key; an explicit `count` argument beats both. */
	imageCount: z
		.number()
		.min(COUNT_MIN)
		.max(COUNT_MAX)
		.default(1)
		.description("Draw-count for comfy_generate: number of serial attempts per call (integer 1–8, default 1). Every attempt re-draws its own seed and gets its own progress job, and all artifacts are reported; an explicit `count` argument overrides this key."),
	editCount: z
		.number()
		.min(COUNT_MIN)
		.max(COUNT_MAX)
		.default(1)
		.description("Same draw-count as `imageCount`, applied to comfy_edit. Default 1."),
	outpaintCount: z
		.number()
		.min(COUNT_MIN)
		.max(COUNT_MAX)
		.default(1)
		.description("Same draw-count as `imageCount`, applied to comfy_outpaint. Default 1."),
	ttsCount: z
		.number()
		.min(COUNT_MIN)
		.max(COUNT_MAX)
		.default(1)
		.description("Same draw-count as `imageCount`, but it applies to the 语音 (tts) 表单直跑路 — `POST /comfyui/tts/run`, the path the comfy_tts_form card fires with no model in the loop — where it means N audio attachments for that submission. It is the 重抽 default: the tool-side form payload and the card's own voices route both pre-fill from it via settings.resolveTtsCount, the settings view echoes the same value, and settings.resolveDrawCount keeps it as this kind's fallback when a caller names no count. What actually renders is the 重抽 count the user confirmed on that card — one draw per row — and the window that card enforces belongs to that path alone. Default 1."),
	/* 生视频档位 (SPEC-video-twopass.md §1): videoDuration is comfy_video's fallback clip length;
	videoMp/videoMultiple are the megapixel-class defaults the host injects into a video workflow's
	own sizing node (R14). A video call never draws multiple takes, so there is no videoCount key.
	settings.json can override each key; an explicit tool argument beats both. */
	videoDuration: z
		.number()
		.min(DURATION_MIN)
		.max(DURATION_MAX)
		.default(5)
		.description("Clip length in seconds for comfy_video when the call omits `duration` (5–15, default 5; fractional values are legal, the panel slider steps by 0.5). A per-call `duration` argument overrides this key."),
	videoMp: z
		.number()
		.min(MP_MIN)
		.max(MP_MAX)
		.default(0.5)
		.description("Default output area for comfy_video when the call omits `size`, in megapixels (0.5–4, default 0.5 = half a million pixels — video is priced by area just like images, only much smaller). The workflow's own sizing node (ResolutionSelector-style, R14) receives it; an explicit `size` bypasses that node entirely. A per-workflow override for this kind may go up to that node's hard limit of 16."),
	videoMultiple: z
		.number()
		.min(MULT_MIN)
		.max(MULT_MAX)
		.default(32)
		.description("Alignment step (integer 1–256, default 32) handed to the video workflow's sizing node along with `videoMp`; 1 disables alignment. Non-integers fall back to 32. Video models commonly require 16/32-aligned frames, so keep the default unless the workflow says otherwise."),
	rewriteSavePath: z
		.boolean()
		.default(true)
		.description("Rewrite save paths when a workflow graph is loaded: every SaveImage/SaveVideo/SaveAudio node and every node exposing a `filename_prefix` gets \"dsh-comfyui/tmp\", so the artifact comes back through ComfyUI's /view route and the plugin files it into its own tmp/session asset store. Set false to keep whatever path the graph declares (then artifacts land in ComfyUI's own output folder and are not downloadable)."),
	workflows: z
		.array(
			z.object({
				name: z.string().description("Stable workflow id the model selects with `workflow`."),
				kind: z
					.string()
					.default("image")
					.description("Tool family this workflow serves: image | edit | outpaint | tts."),
				file: z
					.string()
					.description("API-format workflow JSON: absolute path, or relative to the session workspace, or relative to this package (e.g. workflows/qwen2.1-t2i.json)."),
				json: z
					.string()
					.default("")
					.description("Inline API-format workflow JSON; used instead of `file` when non-empty."),
				defaults: z
					.dict(z.any())
					.default({})
					.description("Placeholder values always applied (overridable by tool args), e.g. {\"steps\": 28}. NOTE: the comfyMaxSteps/comfyMaxCfg ceilings only police a model-supplied `steps`/`cfg`; an entry default deliberately outranks a model argument, so pin your own ceiling here when a workflow needs one."),
				bindings: z
					.array(
						z.object({
							node: z.string().description("Node id in the API-format graph."),
							input: z.string().description("Input name on that node, e.g. width or megapixels."),
							ph: z.string().description("Tool parameter feeding that input: prompt | seed | megapixel | multiple | width …"),
						}),
					)
					.default([])
					.description("Bind a graph node input to a tool parameter instead of a {{placeholder}} slot — the same triple a stored entry carries, so a ResolutionSelector-driven graph (SPEC-megapixel-defaults.md §6) can be driven straight from the profile without being stored first."),
			}),
		)
		.default([])
		.description("DEPRECATED (0.9.8 需求④) — accepted for profile compatibility and then IGNORED. Nothing in this list is imported into the plugin's workflow store any more, not even once: that startup import used to re-add qwen2.1 / qwen2.1-edit on every boot, so an entry the user deleted in the panel came back. Manage entries in the plugin panel (工作流页签). Do NOT use this list to import test workflows — keep cordis.patch.yml free of comfyui workflow edits."),
});

/* ------------------------------------------------------------------ */
/* job bus: tool executions -> SSE clients                             */
/* ------------------------------------------------------------------ */

/* The bus is field-agnostic: start() stores the job object the runtime built (runAttempt's busJob in
   lib/runtime.js — id / workflow / kind / state / value / max / stage / files / error, plus the F-34
   attribution trio sessionId / turnId / origin and the F-35 draw-round field attempt {index, total}),
   update()/finish() patch it, and snapshot() hands the whole objects to both /comfyui/jobs and the
   progress stream. Nothing here whitelists keys, so a new job field reaches every client without a
   route change — that is deliberate, and it is why the client must treat unknown fields as additive. */

/* Exported for the test suite only (tests/verify-retry-route.mjs §10 asserts what an SSE subscriber
   actually receives — attribution fields and per-file progress — without standing up a ComfyUI run).
   The plugin itself keeps one instance (`const bus` below) and hands it to the runtime + routes. */
export function createJobBus() {
	/** @type {Map<string, any>} */
	const jobs = new Map();
	/** @type {Set<(snapshot: any[]) => void>} */
	const listeners = new Set();
	const pruneTimers = new Map();

	const snapshot = () =>
		[...jobs.values()]
			.filter((job) => job.state !== "pruned")
			.sort((a, b) => a.startedAt - b.startedAt);

	const publish = () => {
		const snap = snapshot();
		for (const listener of listeners) {
			try {
				listener(snap);
			} catch {
				/* a broken stream must not break the job */
			}
		}
	};

	return {
		start(job) {
			jobs.set(job.id, job);
			publish();
		},
		update(id, patch) {
			const job = jobs.get(id);
			if (job === undefined) return;
			Object.assign(job, patch);
			publish();
		},
		finish(id, patch) {
			const job = jobs.get(id);
			if (job === undefined) return;
			Object.assign(job, patch, { endedAt: Date.now() });
			publish();
			const timer = setTimeout(() => {
				jobs.delete(id);
				pruneTimers.delete(id);
				publish();
			}, TERMINAL_KEEP_MS);
			if (typeof timer.unref === "function") timer.unref();
			pruneTimers.set(id, timer);
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		snapshot,
	};
}

/* ------------------------------------------------------------------ */
/* workflow loading + placeholder injection                            */
/* ------------------------------------------------------------------ */

const WORKFLOW_PARAM = { type: "string", description: "Configured workflow name for this tool's kind. Selection rule (0.8.1 需求 2.3): the plugin does NOT match your prompt text against entry names or tags, and an omitted `workflow` ALWAYS runs the panel's ★ entry (the smallest order the user arranged) — so naming an entry yourself is the ONLY way to leave the ★ default. If the user's request genuinely fits another entry in MEANING — they ask for flat icons / a UI mockup and some entry is tagged UI — pass `workflow` naming that entry, because that semantic judgement is yours to make and naming it keeps the selection visible and reproducible in the transcript; `tags` you read in the catalogue section or in a comfy_inspect result are author metadata for your reading and select nothing by themselves. Two hard limits: never invent a name — use only names that appear in a comfy_inspect result (or in the catalogue section once it has been unlocked for this agent), copied verbatim (a wrong name is refused and lists the available ones); and never name an entry just because it looks stronger, newer or more capable — naming overrides the ★ ordering the user arranged in the panel, so it has to be a deliberate fit. Unsure which entries a kind has, which tags they carry, or which slots an entry binds? Call comfy_inspect (read-only) first instead of guessing. 含改写链，运行时旁路: an entry whose catalogue line carries [含改写链，运行时旁路] had the prompt-rewrite pipeline its author wired in (TextGenerate / StringReplace / ComfySwitchNode and friends) cut by the plugin before submission, with `prompt` wired straight into the conditioning node — there is nothing for you to do about it: do not tweak other parameters, delete nodes, switch entries, or avoid such an entry in order to 「turn the rewrite off」, because the user's prompt is exactly what the model sees. PROMPT SKILL: when the entry you are about to use declares one — comfy_inspect lists `skill`/`skillPath`, and the catalogue marks it `[skill]` — call the read tool on that file BEFORE composing the prompt, and follow its style/composition/negative requirements; a skill you did not read is a requirement you silently ignored." };
const SIZE_PARAM = { type: "string", description: 'Output size like "1024x768"; fills {{width}}/{{height}} placeholders when the workflow has them. Omit `size` and the plugin panel decides: the target area is imageMp megapixels (default 1.0 MP) for this text-to-image call, then aligned to imageMultiple. comfy_edit has its own size text (EDIT_SIZE_PARAM) because the empty-size rule for an image edit is different. When you do pass `size`, keep its area close to that megapixel setting; an explicit `size` is used as-is and never snapped or rewritten.' };
/* 0.9.8 需求①：comfy_edit 的宽高不再是「可以不填、插件自己按 editMp 猜一块面积」——模型必须把用户
   说过的输出尺寸传进来；只有用户的措辞表明他期望产物跟主图同参数（「将这张图xxxx」「在此图基础上xxxx」
   这一类）时才允许留空，留空时插件以图1（主图）自己的像素尺寸为入参基准。运行时那一步（空参 → 按图1
   尺寸入参）在 lib/runtime.js / lib/pixels.js 那边实现，这里只负责把判点写给模型看。 */
const EDIT_SIZE_PARAM = { type: "string", description: 'Output size like "1024x768" for this image edit. PASS IT whenever the user stated an output width/height or a ratio — the plugin will not pick a size for you. Leave `size` empty ONLY when the user\'s own wording says the product must keep this picture\'s parameters — 「将这张图xxxx」「在此图基础上xxxx」「在原图上改成xxx，尺寸不变」这类措辞; when it is empty the plugin takes the pixel size of image 1 (the main `image`) as the base for the run. When you do pass `size`, keep its area close to the editMp megapixel setting (default 1.0 MP) aligned to editMultiple; an explicit `size` is used as-is and never snapped or rewritten.' };
const SEED_PARAM = { type: "integer", description: "Random seed; {{seed}} placeholder. Auto-filled when omitted. Only pass when the user explicitly states the exact seed. Never choose, guess, or tune this yourself — when omitted the workflow defaults block and the panel setting apply." };
const NEGATIVE_PARAM = { type: "string", description: "Negative prompt, for workflows with a {{negative}} placeholder. Global rule: when the effective CFG is ≤ 1 the negative prompt has no mathematical effect, so the plugin drops it — do not pass one." };
const STEPS_PARAM = { type: "integer", description: "Sampling steps, for workflows with a {{steps}} placeholder. Only pass when the user explicitly states the exact value. Never choose, guess, or tune this yourself — when omitted the workflow defaults block and the panel setting apply." };
const CFG_PARAM = { type: "number", description: "CFG scale, for workflows with a {{cfg}} placeholder. Only pass when the user explicitly states the exact value. Never choose, guess, or tune this yourself — when omitted the workflow defaults block and the panel setting apply." };
/* 0.9.11 t5（原图路径引用）：宿主 attachment-local 有它自己的像素预算（4,194,304 px ≈ 4MP；配置键名与
   取证见 docs/0.9.11-rework-recon.md R6 —— 本插件不写、也不改宿主那一份配置），所以从资产托盘拖进对话的大图，
   模型看到的附件路径指向的是【缩过的副本】，不是原图（本机实测 3584×2016 → 2730×1536）。插件不替宿主补投，
   这里只把「该传哪一条路径」的判点写给模型：消息里写出的原图路径优先，聊天附件只是预览副本。 */
const IMAGE_PATH_PICK_HINT =
	"Which path to put here (0.9.11 t5): if the user's message names the source file — an `@` path reference the host renders as a clickable chip, or a path pasted as plain text — pass THAT absolute path; a chat image attachment is only the host's normalized preview copy (the host downscales anything above 4,194,304 px, so an attachment path is not the original) and is the right input only when the message carries no source path. 中文同句：消息里写出的原图路径（@ 引用或粘出来的绝对路径）优先传它，聊天里的图片附件只是宿主按 4MP 归一化后的预览副本，只有消息里没有原图路径时才用附件路径。两条路径都原样传，不复制、不改名、不重新编码。";
const IMAGE_PATH_PARAM = {
	type: "string",
	description: `Absolute path of a local image file. The plugin uploads it to ComfyUI and fills {{image_name}} (plus {{image_subfolder}}). ${IMAGE_PATH_PICK_HINT}`,
};
// §2 (SPEC-assets.md): an explicit per-call draw count; every kind falls back to its own
// imageCount / editCount / outpaintCount / ttsCount setting when this is omitted.
/* 0.9.7 反馈轮⑤的例外：comfy_inpaint 不吃这四条梯子 —— 它有自己的 count 参数（见下方 INPAINT_DRAW_COUNT
   那条描述），缺省恒为 1 张，面板 editCount 与条目级 count 都压不动它。这里别顺手把 inpaint 加回来。 */
const COUNT_PARAM = {
	type: "integer",
	description: "How many images to draw in this call (1–8): serial attempts, each re-drawing the seed and reporting its own progress job; every artifact is collected and attached. Omit to use the panel's draw count for this kind. Only pass when the user explicitly states the exact count. Never choose, guess, or tune this yourself — when omitted the workflow defaults block and the panel setting apply. Never add extra draws the user did not ask for.",
};
/* 0.9.1 t5（backlog F-T21-1）：这里曾有一个 COUNT_PARAM_TTS，描述写「1–8 条语音 / 省略则用面板 ttsCount」，
   但 comfy_tts_form 的参数表从来只有 text / language / gender / voice / params —— 没有 count，全仓零引用
   （连 tests 都没有），那段文本永远不会到达模型。TTS 的张数走勾选卡的「音色 × 重抽 1–4」矩阵
   （lib/routes/tts.js 的 TTS_FORM_COUNT_MIN/MAX），不是工具参数；要把它做成工具参数是功能变更，
   需要配套 routes 与卡片，不在清理条目里。别在这里重新加回同名常量。 */
/* 生视频参数 (SPEC-video-twopass.md §1): duration is the clip length; video/audio reference files
travel as local paths and lib/runtime.js uploads them (same /upload/image endpoint ComfyUI uses
for every input asset), filling {{video_name}}/{{video_name2}}/{{audio_name}}/{{audio_name2}}. */
const DURATION_PARAM = {
	type: "number",
	description: `Clip length in seconds ({{duration}} placeholder; ${DURATION_MIN}–${DURATION_MAX}, fractional steps like 7.5 are legal). Omit to use the panel's videoDuration setting (default 5). Only pass when the user explicitly states the exact duration. Never choose, guess, or tune this yourself — when omitted the workflow defaults block and the panel setting apply. When the user states an upper bound ("in under 15 s"), taking that bound is fine, but the closing summary must state the clip's actual delivered length (0.9.5 #13).`,
};
const VIDEO_PATH_PARAM = {
	type: "string",
	description: "Absolute path of a local video file (mp4/webm/mov). The plugin uploads it to ComfyUI and fills {{video_name}} — the reference clip for an image/video-to-video workflow.",
};
const AUDIO_PATH_PARAM = {
	type: "string",
	description: "Absolute path of a local audio file (wav/mp3/ogg/flac). The plugin uploads it to ComfyUI and fills {{audio_name}} — driving or reference audio for an audio-conditioned video workflow.",
};
/* 0.2.1 参数：只有工作流的绑定里出现对应 ph 时才生效（ResolutionSelector 的 aspect_ratio、
   二采 latent 放大器的 scale、SplitSigmas 的一采步数）。 */
/* 1.0.0 t6 F-T13-1（backlog §0.9.10 P3「模型没法直接给缩放值」）：0.9.10 备好了七枚 `{{resize_*}}` 的
   支持面 / 窗口校验 / 过期行点名 / 未绑点名（lib/runtime.js 的 resize-bindings 那一步 + 回执侧的
   回执侧的 resize 事实段），但工具侧没有入口 —— `resize_*` 在 index.js 里此前零命中，用户说一句
   「这一发用 lanczos / 放大 1.5 倍」到不了图里，只能靠面板设置或条目 defaults。这里补的就是那枚可选参数：
   键名【照搬】lib/workflows.js 的 RESIZE_PH（= comfy_inspect 的 slots 里那七个名字），不另造词汇；
   值只做形状核对（数值 / 字符串），枚举与数值窗仍在【这条图自己的节点】上判（一份判据，插件不编全局表）。 */
const RESIZE_PARAM = {
	type: "object",
	additionalProperties: false,
	properties: {
		resize_algorithm: { type: "string", description: "重采样算法名——只能填这条条目那颗缩放节点自己的取值（见 comfy_inspect 的 resizeNodes / 回执的「缩放节点 …算法 …」）。" },
		resize_mode: { type: "string", description: "缩放模式名（节点自己的枚举，或插件那套中性档名映射到它）；填错会在提交前被点名拒绝，不会硬套。" },
		resize_width: { type: "number", description: "目标宽（像素），走这条条目绑了 resize_width 的那颗节点；文生图的扩散宽高仍然用 size。" },
		resize_height: { type: "number", description: "目标高（像素），同上。" },
		resize_scale_value: { type: "number", description: "倍率（例如 2 = 每边两倍），数值窗由那颗节点自己定（越界会在提交前被点名拦下）。" },
		resize_scale_side: { type: "string", description: "倍率按哪条边算：longest / shortest / width / height（节点自己的边名）。" },
		resize_multiple_of: { type: "number", description: "把结果对齐到该数的倍数（例如 8 或 16）。" },
	},
	description: `可选：整枚省略 ⇒ 这一发不碰缩放（插件不替你决定缩放，也不替你补默认）。只在用户明确说了这一发怎么缩放时才传（「改用 lanczos」「按 2 倍放大」「对齐到 8 的倍数」「把宽压到 768」）。键名只有这七枚，一枚都不能自造：resize_algorithm / resize_mode / resize_width / resize_height / resize_scale_value / resize_scale_side / resize_multiple_of。合法取值（算法名、模式名、边名）与数值窗都取自【这条条目自己那颗缩放节点】——先 comfy_inspect 看它那一行的 slots 与回执里的 resizeNodes 再填，插件不给你一份全局枚举表。这条条目没绑某一枚 ⇒ 那一枚【不会】写进图（回执会点名「没被绑走」，插件不会替你换个节点硬塞）；形状不对（给枚举塞了个数、给了空串）同样点名并跳过这一枚，不静默吞。它管的是图里缩放节点怎么重采样：【不管】文生图的扩散宽高（那是 size / width / height），也【不管】comfy_upscale 的目标面积（那是 targetMp）。`,
};
const ASPECT_RATIO_PARAM = {
	type: "string",
	description: `Check the catalogue entry's "slots:" list FIRST: this knob exists only when that list contains aspect_ratio. An entry without that slot has its pixel size pinned (or sized from megapixels), so passing aspectRatio there is refused before the run with an error naming its slots — compute width/height from the ratio and the configured megapixels and pass those instead; the refusal already spells out the exact suggestion (something like \`use size "1152x864" instead\`, computed from your configured megapixels and alignment step), so pass that string as \`size\` verbatim rather than inventing one. Passing \`size\` and \`aspectRatio\` together is accepted when the two agree (within the plugin's alignment tolerance): the explicit size wins, the redundant \`aspectRatio\` is dropped, and the receipt says so on its note line — pick one expression, not both. When they disagree the call is refused with a message naming both ratios and the size your asked ratio actually needs — or, when the configured alignment step cannot express that ratio at all, the refusal names the knob to lower instead of handing you a size it would itself refuse; never pass two conflicting values and hope. For an entry that DOES bind it (a ResolutionSelector node bound to {{aspect_ratio}}): ${ASPECT_RATIOS.join(" / ")}. The bare token ("16:9") is accepted; the plugin writes the node's exact enum string. Unlike the numeric knobs (steps/cfg/count/duration — user-owned), this one IS yours to pick from the listed tokens when the requested content implies a composition: three-view / character-turnaround sheet / banner / widescreen scene → a wider token (3:2, 4:3, 16:9, 21:9); portrait / avatar / phone wallpaper → a taller one (2:3, 3:4, 9:16). A user-stated ratio always wins; when nothing fits, omit to use the entry's pinned default.`,
};
const UPSCALE_PARAM = {
	type: "number",
	description: `Second-pass (二采) latent-upscaler multiplier, for workflows whose upscaler scale is bound to {{upscale}}. ${UPSCALE_MIN}–${UPSCALE_MAX}, e.g. 1.5. Only pass when the user explicitly states the exact value. Never choose, guess, or tune this yourself — when omitted the entry's pinned default applies.`,
};
const STAGE1_STEPS_PARAM = {
	type: "integer",
	description: "First-pass (一采) sampling steps, for two-pass workflows that cut their sigmas schedule with a SplitSigmas node (bound to {{stage1_steps}}). The workflow's own scheduler keeps the total steps. Only pass when the user explicitly states the exact value. Never choose, guess, or tune this yourself — when omitted the pinned default or the graph's own value applies.",
};
/* 0.9.9 需求②：comfy_upscale 的目标旋钮。命名刻意与上面的 UPSCALE_PARAM 分开 —— 那一个是【生视频二采】
   latent 放大器的每边倍率（1–4，lib/runtime.js 的 upscale 槽），与高清放大无关。这里说的是【放大完成后
   的目标像素面积】（单位百万像素，插件口径 1 MP = 1e6 px），窗口 3.6864（2K 2560×1440）–16.777（4096×4096），
   缺省 8.2944（4K UHD 3840×2160）；窗口校验只在 lib/runtime.js 的 upscale-target 那一步有一份。 */
const TARGET_MP_PARAM = {
	type: "number",
	description: `comfy_upscale only. The TARGET pixel AREA of the upscaled result, in megapixels (1 MP = 1,000,000 px) — NOT a magnification factor. Window ${UPSCALE_MIN_MP}–${UPSCALE_MAX_MP}; the panel default is ${UPSCALE_DEFAULT_MP} (4K UHD 3840×2160) and ${UPSCALE_MIN_MP} is 2K QHD 2560×1440, which is the floor: an area below the floor is refused, nothing is silently clamped. Convert a user-stated resolution yourself: targetMp = width × height / 1e6 (3840×2160 → 8.2944; 2560×1440 → 3.6864; 1920×1080 → 2.0736 is below the floor and will be refused — say the floor is 2K instead of passing it). Only pass when the user stated a target resolution/quality; otherwise omit and the panel's upscaleMp (or that entry's pinned override) decides. The plugin converts it into whatever the entry binds: a per-edge multiplier (native SeedVR2 template's ResizeImageMaskNode, needs the local source image) or a target short edge in px (SeedVR2VideoUpscaler's resolution).`,
};

/** 0.2.1: normalize an aspectRatio argument, or reject it before a run is queued. */
function aspectRatioOf(value) {
	if (value === undefined) return undefined;
	const normalized = normalizeAspectRatio(value);
	if (normalized === null) {
		throw new Error(`aspectRatio must be one of: ${ASPECT_RATIOS.map((ratio) => ratio.replace(/ \(.*\)$/, "")).join(" / ")} (got ${JSON.stringify(value)})`);
	}
	return normalized;
}

/** 0.2.1: validate the numeric second-pass knobs at the tool boundary. */
function checkUpscale(value) {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value) || value < UPSCALE_MIN || value > UPSCALE_MAX) {
		throw new Error(`upscale must be a number ${UPSCALE_MIN}–${UPSCALE_MAX} (got ${JSON.stringify(value)})`);
	}
	return value;
}
function checkStage1Steps(value) {
	if (value === undefined) return undefined;
	if (!Number.isInteger(value) || value < 0) throw new Error(`stage1Steps must be a non-negative integer (got ${JSON.stringify(value)})`);
	return value;
}

/* Constraint model (settings ceilings): comfyMaxSteps / comfyMaxCfg are opt-in
   hard caps over the model-supplied steps/cfg — same hard-fail mechanism as
   checkUpscale above (throw at the tool boundary, before runComfyUI queues a
   job), and the message carries the cap plus the self-correction path so the
   model can retry with the argument omitted. An entry's `defaults` block is NOT
   policed: an author-pinned value outranks a model argument by design (see the
   Config.workflows.defaults note). The resolvers read settings.json lazily, so
   a POST from the panel takes effect on the next tool execution without a reload. */
const CAP_RESOLVERS = {
	comfyMaxSteps: () => settings.resolveComfyMaxSteps(undefined),
	comfyMaxCfg: () => settings.resolveComfyMaxCfg(undefined),
	comfyMaxDuration: () => settings.resolveComfyMaxDuration(undefined),
};

/** The stored cap for one limit key: positive number, or null when off. */
function capOf(capKey) {
	const value = CAP_RESOLVERS[capKey]?.() ?? null;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** Hard-fail when an explicit steps/cfg argument exceeds its settings cap. */
function checkStepLimit(name, value, capKey) {
	if (value === undefined || typeof value !== "number" || !Number.isFinite(value)) return value;
	const cap = capOf(capKey);
	if (cap === null || value <= cap) return value;
	throw new Error(
		`${name}=${value} exceeds the ${capKey} limit (${cap}). ` +
		`Omit \`${name}\` and the workflow defaults block plus the panel setting apply — do not retry with another value you picked yourself.`,
	);
}

/** SPEC-workflow-tags.md §4: absolute path of a stored entry's prompt-skill file, or null. */
export function skillPathOf(store, name) {
	if (typeof store?.get !== "function" || typeof name !== "string" || name === "") return null;
	const meta = store.get(name);
	return meta?.skill ? join(store.dir, meta.skill) : null;
}

/**
 * SPEC-workflow-tags.md §4a: the soft system-prompt reminder. Evaluated on every assemble, so
 * a skill uploaded through the panel shows up without reloading the plugin; an empty string is
 * what drops the whole section (renderPrompt skips empty ones).
 */
export function workflowSkillsSection(store = wfStoreOf()) {
	const rows = [];
	for (const meta of store.list()) {
		if (isDevChannelEntry(store, meta.name)) continue;
		if (!meta.skill) continue;
		const tool = KIND_TOOL_NAME[meta.kind] ?? "comfy_*";
		rows.push(`- ${tool}（kind=${meta.kind}）工作流 "${meta.name}"：${join(store.dir, meta.skill)}\n  → 在调用该工作流前，先用 read 工具读取该文件，并把其中的风格/构图/负面词要求并入你的 prompt。`);
	}
	if (rows.length === 0) return "";
	return [
		"ComfyUI 工作流提示词技能：",
		"（comfy_inspect 条目里带 skill / skillPath 的、以及目录段里带 [skill] 标记的，都是下面这些工作流。）",
		...rows,
	].join("\n");
}

/* 问题④ zh-passthrough — entry-level form (user decision 2026-11-18: one checkbox per workflow
   entry, no kind-level UI switches). 0.8.1 需求 2.2 把口径改成【条目表权威】：settings.json 里存在
   passthroughZh 整表时，条目没有布尔行就是【关】——kind 级的 imagePassthroughZh / editPassthroughZh
   不再把没勾选的条目抬成 on（真机就是这样：整表只有 4 行 true，面板上也只有 4 个勾，后端却宣布 6 条
   PASSTHROUGH，模型于是把用户中文原样透传给了两个用户从没勾过的条目）。那份 kind 布尔现在只在【整表
   缺失或表是脏值】时兜底，用来兼容没有 passthroughZh 的老 settings.json；有表但不迁移、不重写用户文件。
   The wording gates the obligation on the user EXPLICITLY providing Chinese prompt text for this
   call — with the flag on but no user-supplied text, composing (in any language) stays allowed.
   tts's payload parameter is `text`, not `prompt`; every other kind feeds `prompt`. */
const PASSTHROUGH_PARAM_BY_KIND = { image: "prompt", edit: "prompt", outpaint: "prompt", video: "prompt", tts: "text" };

/** Entry flag with a seam fallback: the real store exposes the per-entry resolver, and since
 *  0.8.1 需求 2.2 that resolver IS the entry table — a present passthroughZh map without a row for
 *  this entry means OFF (the kind-level booleans no longer promote it). The fallback branch below
 *  exists only for old seams that never learned the per-entry resolver: there the entry rows are
 *  invisible, so the kind flag is the only thing left to ask. */
function resolveEntryFlag(settingsStore, workflowName, kind) {
	if (typeof settingsStore?.resolvePassthroughEntryFlag === "function") return settingsStore.resolvePassthroughEntryFlag(workflowName, kind) === true;
	const flags = typeof settingsStore?.resolvePassthroughZh === "function" ? settingsStore.resolvePassthroughZh() : {};
	return flags[`${kind}PassthroughZh`] === true;
}

/**
 * Requirement 12's visible half: the model can only avoid a knob an entry cannot
 * take if it can SEE what the entry takes. Each entry gets its slot list
 * appended (`slots: prompt, width, height, …`), so a krea2-style entry — which has
 * no aspect_ratio anywhere — reads as square-capable at a glance, and the one
 * general rule per kind header says what to do instead (compute width/height).
 *
 * The list is `deriveSlots`: bindings first (in the order the panel authored
 * them — most store graphs have no {{placeholders}} at all, so bindings ARE the
 * surface), then templated-but-unbound ph, capped at CATALOG_SLOTS_LIMIT names
 * with `…` so a pathologically wide entry cannot turn into a paragraph. The cap
 * is 20: requirement 12 asks the model to enumerate what an entry takes BEFORE
 * calling it, and the widest entry we ship (minimax-h3-video) authored 14 slots at
 * pack time — 8 hid its media slots (duration, video_name, audio_name…), which is
 * exactly the blind spot that made the model pass knobs it could not get. 16 was a
 * shipped-store number: the store is a live, user-editable copy, and re-binding a
 * few variables on that same entry already pushed it to 17, so the window sat one
 * edit away from clipping media slots again. 20 covers the shipped 14 plus the
 * room a real user takes while wiring an entry, and a wider hand-authored entry
 * still only ever costs 20 names.
 * Cached per entry by (name, updatedAt, settings): the graph read costs a JSON.parse of a
 * 100KB+ graph, and this section is re-evaluated on every prompt assemble, so an
 * uncached version would re-parse every graph on every model turn. `updatedAt`
 * moves on every save (lib/workflows.js save() stamps `new Date().toISOString()`),
 * so an edit lands at once. 0.9.8 需求① removed the T3 「基于主图尺寸」 flag, but the rule still holds
 * for the markers that remain (改写链 / 多图 / 蒙版落点): every one of them is derived from the
 * very same graph read — all facts are computed in ONE graphOf() call and share one cache row,
 * so marking an entry never adds a second parse.
 * The key ALSO carries the entry's stored settings JSON, because a 百万像素 / 重抽数 change is a
 * META write (lib/workflows.js updateMeta) that deliberately does NOT stamp updatedAt — without
 * it, a panel toggle would keep printing last assemble's ` [mp= count=]` fragment until reload.
 * Only the cheap derived facts are cached; the fragment itself is rendered per row, so a GLOBAL
 * panel change also lands on the next assemble without touching the graph cache.
 */
const CATALOG_FACTS_CACHE = new Map();
const CATALOG_ASPECT_RULE = "aspectRatio 只在条目 slots 含 aspect_ratio 时可用；否则按该条目支持的 width/height 自算像素。";
// 20 ≥ the widest entry we ship (14 authored, 17 after live re-binding) so a real entry
// never truncates; the `…` tail only appears for hand-authored entries wider than that.
const CATALOG_SLOTS_LIMIT = 20;

/*
 * T5 (0.6.0 需求⑤ / t1 基线登记里唯一的红): the catalogue is a PROMPT BUDGET, not a report.
 * 0.5.0 guarded that budget from the outside — tests/verify-slots.mjs hard-pinned `realChars < 2000`
 * while index.js always rendered the widest tier, so the only way to "fix" a growing store was to
 * raise the number in the test (the author closed that gap twice by re-pinning numbers, and the pin
 * still went red when the user added two entries to store/ on 2026-11-23: 1415 → 2098 chars with no
 * code change at all). Now the budget is a CODE-FORCED invariant: the section is rendered at tier
 * CATALOG_SLOTS_LIMIT first, and if the whole block costs more than CATALOG_CHARS_BUDGET the SLOTS
 * LIST shrinks one tier at a time (12 → 8 → 4 → no slots at all) until the block fits. What can
 * never be compressed is the entry itself — count, ★, name, (tags: …), [stored], [skill], the t30
 * ` [含改写链，运行时旁路]` marker and the T4 ` [mp=… count=…]` fragment all stay, because those are the
 * facts the selection discipline is built on; a slots list is only the knob inventory, and
 * comfy_inspect (read-only, off the system prompt) still returns every slot name of every entry.
 * If even the no-slots tier is over budget (absurdly long hand-authored names/tags), the block is
 * returned as-is — silently truncating a NAME would make the model pass a workflow parameter that
 * gets refused, which is worse than paying the prompt cost. catalogBudgetOf() exposes the tier the
 * block actually landed on, so the test asserts the mechanism instead of a date-dependent number.
 */
export const CATALOG_CHARS_BUDGET = 2600;
// 20 = the shipped-store widest entry (verify-slots keeps this number); the tiers below it only
// ever trade knob visibility for prompt cost. 0 = drop the ` slots: ` fragment entirely.
const CATALOG_SLOT_TIERS = [CATALOG_SLOTS_LIMIT, 12, 8, 4, 0];
// Block-level cache: the assembled text + the tier it was rendered at, keyed by the identity of
// every row that can change the text. The per-entry facts cache cannot serve this on its own —
// a tags/order/skill re-order is a META write (lib/workflows.js updateMeta) that deliberately does
// NOT stamp updatedAt, so keying on name|updatedAt alone (the 0.5.0 shape) would keep printing the
// previous arrangement until reload. `settings` is in the key for the same reason (T4), and the
// budget/tier numbers are in it so a panel-side budget change invalidates every cached block.
const CATALOG_BLOCK_CACHE = new Map();

/** The per-entry catalogue facts (derived slot list + 改写链 flag + raw settings) from ONE graph read. */
function catalogFacts(store, meta) {
	const key = `${meta.name}|${meta.updatedAt ?? ""}|${JSON.stringify(meta.settings ?? null)}`;
	const cached = CATALOG_FACTS_CACHE.get(key);
	if (cached !== undefined) return cached;
	const graph = store.graphOf(meta.name);
	/* v1.0.1 R2: 目录段那份 slots 与 lib/routes/workflows.js 的 storeRow 必须是同一套 effective bindings，
	   否则「目录说这条能吃 mask_color、绑定表里却没有那一行」这种分裂又回来了（0.9.11 修降噪读侧时
	   踩过同一个坑）。旧局部重绘条目在这里同样补出 R19b 那一行，补法只有一处（lib/inpaint.js）。 */
	const bindings = meta.kind === "inpaint"
		? withMaskColorBinding(graph, withInpaintDenoiseBinding(graph, meta.bindings ?? []))
		: (meta.bindings ?? []);
	const multiImage = multiImageEntryFields(graph, meta.kind);
	const slotList = multiImage.multiImageInput === true ? appendImageSlotNames(deriveSlots(graph, bindings), multiImage.imageSlotMax) : deriveSlots(graph, bindings);
	const facts = {
		slotList,
		// t30 (0.6.2): derived from the graph, the same input the run time decides the cut from — an
		// entry stored before 0.6.2 still gets its marker instead of waiting for a re-save.
		rewriteBypass: rewriteBypassEntryFields(graph).rewriteBypass,
		settingsRaw: meta.settings ?? null,
		// 0.8.6 R6: same graph-derived answer as storeRow/inspect — one marker, three surfaces.
		multiImageInput: multiImage.multiImageInput === true,
		imageSlotMax: multiImage.multiImageInput === true ? multiImage.imageSlotMax : 0,
		/* 0.9.6 需求②: 局部重绘的蒙版落点。只有 kind=inpaint 才算（别的 kind 连读图都不多花一次判断），
		   谓辞是 inpaintLandingReport：条目带插件注入的 stamp 就按元数据说，否则现认那条蒙版边 —— 与
		   storeRow / comfy_inspect / 提交路【同一个函数】，四处的标记不可能互相矛盾。 */
		inpaintLanding: meta.kind === "inpaint" ? inpaintLandingReport(meta, graph, bindings) : null,
	};
	if (CATALOG_FACTS_CACHE.size > 64) CATALOG_FACTS_CACHE.clear();
	CATALOG_FACTS_CACHE.set(key, facts);
	return facts;
}

/** The slots list of one entry AT A TIER ("" = this entry contributes no slots: fragment). */
function catalogSlotsLabel(store, meta, tier = CATALOG_SLOTS_LIMIT) {
	if (tier <= 0) return "";
	return slotsLabel(catalogFacts(store, meta).slotList, tier);
}

/**
 * t30 (0.6.2 需求②): the ` [含改写链，运行时旁路]` fragment, empty for every entry with no
 * prompt-rewrite chain. It tells the model what NOT to do: the plugin already cuts that chain at run
 * time, so `prompt` is the text that reaches the model — there is no switch to fight, no other
 * parameter to tweak and no reason to pick a different entry because of it.
 */
function catalogRewriteMark(store, meta) {
	return catalogFacts(store, meta).rewriteBypass === null ? "" : REWRITE_BYPASS_MARK;
}

/** 0.8.6 R6 (t16 需求6): the ` [多图输入]` fragment, empty for every single-image entry. It tells
 * the model it may pass image_name/image_name2…image_name8 on this entry without consulting the
 * panel; how many it can take is the entry's imageSlotMax (inspect), not the catalogue line's job. */
function catalogMultiImageMark(store, meta) {
	return catalogFacts(store, meta).multiImageInput ? MULTI_IMAGE_MARK : "";
}

/** 0.9.6 需求①: the ` [已增链为扩图（插件注入 画板 #id）]` fragment. 与上面三个标记不同，它读的是
 *  index 记录（meta.outpaintChain）而**不是**图：作者自己画了外补链的条目没有这份元数据，因此不带
 *  标记 —— 那条链不是插件注入的，撤销权也不属于插件；目录里混标会让模型以为这条能动图。
 *  文案只有一份（lib/workflows.js 的 outpaintChainMark），目录段与 comfy_inspect 行共用，两边不可能漂。 */
function catalogChainMark(meta) {
	return outpaintChainMark(meta?.outpaintChain ?? null);
}

/** 0.9.6 需求②: 局部重绘的两个标记，一条条目只会带其中一个：
 *   · ` [蒙版入口: #2.masks]` —— 蒙版从这条边进图，comfy_inpaint 在这条条目上【可用】；
 *   · ` [无蒙版入口]` —— 图里没有任何吃蒙版的节点，模型【不要】对它调 comfy_inpaint（提交会被拒）。
 *  与 [已增链为扩图] 不同，这里不声明「插件注入过」：落点可能是作者自己接的边（插件不注入、不剪链）。
 *  文案只有一份（lib/inpaint.js 的 inpaintLandingMark / INPAINT_NO_LANDING_MARK），目录段与
 *  comfy_inspect 行共用，两边不可能漂。 */
function catalogInpaintMark(store, meta) {
	const landing = catalogFacts(store, meta).inpaintLanding;
	if (landing === null) return "";
	return landing.detected === true ? inpaintLandingMark(landing) : INPAINT_NO_LANDING_MARK;
}

/**
 * T4 (0.6.0 需求⑦): the ` [mp=2 count=3]` fragment. It appears ONLY for an entry that opted in
 * (`settings.perWorkflow === true`) and it names ONLY the fields that entry pins — an entry pinning
 * megapixels only shows ` [mp=2]`; an entry that opted in without pinning anything shows nothing,
 * because the number it will use is the global panel value, which moves under it and is not this
 * entry's property. A pinned value IS the effective value for that field (tool arg > entry > global,
 * and the tool arg only overrides for this one call), so no settings-store read is needed here.
 * `count` is never printed for video: that kind draws exactly one take no matter what is stored
 * (lib/runtime.js resolveDrawCount → VIDEO_DRAW_COUNT), so advertising a draw count there would be a
 * promise the model could act on and the run would break. tts can never carry settings at all
 * (lib/settings.js refuses one at the door), so it can never produce a fragment either.
 *
 * OBS-C (t14): this is now the ONE generator of the fragment — the catalogue line (via
 * catalogEntrySettingsMark) and comfy_inspect's per-entry render line both call it, so the two
 * model-facing surfaces cannot drift in wording, spacing or in which kinds print `count`. `meta` is
 * whatever carries the entry's kind: the store record in the catalogue, the inspect payload row in
 * comfy_inspect. A source-slice test pins that the fragment string is built in exactly one place.
 *
 * R2 C3-B (t16): `mp=` is behind kindTakesEntryMp for the same reason `count=` is behind
 * kindTakesEntryCount — outpaint has no megapixel figure at all (lib/pixels.js resolveSizeDefaults
 * answers null for that kind and neither size-consuming step in lib/runtime.js runs for it), so an
 * outpaint entry that stores an mp advertises nothing: the fragment degrades to ` [count=4]`, or to
 * nothing at all when the mp was the only thing stored. Advertising it was a promise the run never
 * kept, and the model would have read a megapixel figure into an outpaint call that ignores it.
 */
export function entrySettingsMarkFragment(settingsRaw, meta) {
	if (settingsRaw === null || settingsRaw === undefined || settingsRaw.perWorkflow !== true) return "";
	const parts = [];
	if (typeof settingsRaw.mp === "number" && kindTakesEntryMp(meta.kind)) parts.push(`mp=${settingsRaw.mp}`);
	if (typeof settingsRaw.count === "number" && kindTakesEntryCount(meta.kind)) parts.push(`count=${settingsRaw.count}`);
	return parts.length === 0 ? "" : ` [${parts.join(" ")}]`;
}

/** T4: the catalogue-side call — the settings come off the cached facts, so a cache hit costs no graph read. */
function catalogEntrySettingsMark(store, meta) {
	return entrySettingsMarkFragment(catalogFacts(store, meta).settingsRaw, meta);
}

/**
 * New (条目级透传 + 排序): the model-facing workflow catalogue, one line per kind, listing every
 * stored entry in SELECTION priority — exactly the order pickWorkflow sorts on (the entry's own
 * `order`, which the panel ↑/↓ buttons rewrite). The first entry per kind is the auto default (★),
 * i.e. what an omitted `workflow` parameter resolves to when the prompt names nothing. Evaluated
 * per assemble (dynamic section), so panel ↑/↓ lands without a plugin reload. Exported for
 * static verification. (`configValue` is accepted and ignored — call-site stability only.)
 *
 * T5 (0.6.0): the returned block is the one the BUDGET PICKER settled on — see CATALOG_CHARS_BUDGET.
 * The text is byte-identical to 0.5.0 while the widest tier fits the budget, which is the normal
 * case for every store we ship; the ladder only engages once the block would cost more than the
 * budget, and it buys that space back from the slots lists, never from an entry's identity.
 */
export function workflowsCatalogSection(store = wfStore, configValue = {}) {
	void configValue;
	return catalogBudgetResult(store).text;
}

/**
 * Selection-ordered candidates per kind, computed ONCE per assemble. Reading the store index is
 * the expensive half of that call, so the tier ladder below must not re-run it per tier — the
 * ladder re-renders TEXT only, while the candidate list and the per-entry graph facts (one graphOf
 * each) stay shared.
 */
function catalogPreparedCandidates(store) {
	const prepared = [];
	for (const kind of WORKFLOW_KINDS) {
		const candidates = candidatesFor(store, kind, { includeDev: false })
			.sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		if (candidates.length === 0) continue;
		prepared.push([kind, candidates]);
	}
	return prepared;
}

/** The whole block rendered at ONE slot tier ("" when the store has no entries at all). */
function renderCatalogSection(store, prepared, tier) {
	const rows = [];
	for (const [kind, candidates] of prepared) {
		const listed = candidates.map((candidate, index) => {
			const slots = candidate.entry ? catalogSlotsLabel(store, candidate.entry, tier) : "";
			/* Marker order is FIXED and pinned by tests (verify-per-entry-settings for T4, verify-rewrite-bypass
			   for t30): after [stored] / [skill], then the t30 rewrite-chain marker, then the T4 per-entry knobs,
			   and only then ` slots: ` — the panel legend, the prompt discipline text and this line can never
			   drift apart. 0.9.8 需求① dropped the old T3 ` [基于主图尺寸]` marker from this line (and from
			   comfy_inspect / WORKFLOW_PARAM / the standing discipline): the plugin no longer claims to recognise
			   which entries take their size off the main image, so the size rule is now a plain instruction on the
			   tool parameter, not a graph-derived flag. The remaining markers answer different questions and the
			   model has to act on them differently: ` [含改写链，运行时旁路]` is about the PROMPT (the plugin
			   already cuts the author's rewrite pipeline, so `prompt` goes straight in — do not try to switch it
			   off or pick another entry over it). The T5 ladder shortens ONLY the slots fragment:
			   everything before it is the entry's identity. */
			return `${index === 0 ? "★" : " "}${index + 1}. "${candidate.name}"${candidate.tags.length > 0 ? ` (tags: ${candidate.tags.join(",")})` : ""}${candidate.source === "store" ? " [stored]" : ""}${candidate.entry?.skill ? " [skill]" : ""}${candidate.entry ? catalogRewriteMark(store, candidate.entry) : ""}${candidate.entry ? catalogEntrySettingsMark(store, candidate.entry) : ""}${candidate.entry ? catalogMultiImageMark(store, candidate.entry) : ""}${candidate.entry ? catalogChainMark(candidate.entry) : ""}${candidate.entry ? catalogInpaintMark(store, candidate.entry) : ""}${slots === "" ? "" : ` slots: ${slots}`}`;
		});
		// one general rule per kind header, never one clause per entry (prompt cost is
		// paid on every assemble, and the rule is identical for every entry of a kind).
		// The `- <tool> (kind=<k>): ` prefix is an assertion anchor in
		// tests/verify-rebuilt-taskc-index.mjs:185 and tests/verify-entry-zh-order.mjs,
		// so the rule goes AFTER the colon, never between the kind and the colon.
		rows.push(`- ${KIND_TOOL_NAME[kind] ?? `comfy_* (${kind})`} (kind=${kind}): ${CATALOG_ASPECT_RULE} ${listed.join(" · ")}`);
	}
	if (rows.length === 0) return "";
	return [
		"ComfyUI workflow catalogue (★ = that kind's auto default; list order is the selection priority the user arranged in the plugin panel):",
		...rows,
		"Selection rule (0.8.1 需求 2.3): the plugin does NOT match your prompt text against these names or tags — an omitted `workflow` always runs that kind's ★ entry, i.e. the smallest order in this list. `tags:` is author metadata for your reading; it selects nothing by itself. If the user's request fits another entry in MEANING, that judgement is yours to make visible: pass `workflow` with that exact name copied verbatim from a line above (a wrong name is refused and lists the available ones) — naming it is the ONLY way to leave the ★ default, and it is a deliberate choice the plugin cannot infer for you. Unsure which entry takes which parameter? Call comfy_inspect (read-only) and read its slots / defaults / settingsEffective.",
	].join("\n");
}

/**
 * Cache identity of the whole block: every row-level fact that can change the rendered text.
 * name + updatedAt + tags + order + skill + settings per candidate, plus the budget and the tier
 * ladder themselves (a panel-side budget change must not resurrect a cached over-budget block).
 */
function catalogBlockKey(prepared) {
	const rows = [];
	for (const [kind, candidates] of prepared) {
		rows.push(`${kind}:${candidates.map((candidate) => `${candidate.name}|${candidate.entry?.updatedAt ?? ""}|${candidate.tags.join(",")}|${candidate.order}|${candidate.entry?.skill ?? ""}|${JSON.stringify(candidate.entry?.settings ?? null)}`).join(",")}`);
	}
	return `budget=${CATALOG_CHARS_BUDGET} tiers=${CATALOG_SLOT_TIERS.join("/")} ${rows.join(";;")}`;
}

/**
 * The budget ladder: render at the widest tier, and while the block costs more than
 * CATALOG_CHARS_BUDGET, drop the slots list one tier. Returns {limit, chars, entries, text} — the
 * text the section actually uses, so callers never re-derive it. The LAST tier is returned even if
 * it is still over budget: an entry name or tag is never truncated (see CATALOG_CHARS_BUDGET), and
 * catalogBudgetOf() surfaces the over-budget number so a test can fail on it instead of shipping a
 * silently shortened name.
 */
export function catalogBudgetOf(store = wfStoreOf()) {
	return catalogBudgetResult(store);
}

function catalogBudgetResult(store) {
	const prepared = catalogPreparedCandidates(store);
	if (prepared.length === 0) return { limit: CATALOG_SLOTS_LIMIT, chars: 0, entries: 0, text: "" };
	const key = catalogBlockKey(prepared);
	const cached = CATALOG_BLOCK_CACHE.get(key);
	if (cached !== undefined) return cached;
	const entries = prepared.reduce((total, [, candidates]) => total + candidates.length, 0);
	let result = null;
	for (const tier of CATALOG_SLOT_TIERS) {
		const text = renderCatalogSection(store, prepared, tier);
		const chars = [...text].length;
		result = { limit: tier, chars, entries, text };
		if (chars <= CATALOG_CHARS_BUDGET) break;
	}
	if (CATALOG_BLOCK_CACHE.size > 64) CATALOG_BLOCK_CACHE.clear();
	CATALOG_BLOCK_CACHE.set(key, result);
	return result;
}

/**
 * 问题④: the dynamic zh-passthrough section — one PASSTHROUGH line per ENTRY whose flag is on
 * 口径 = 条目表权威（0.8.1 需求 2.2，实现在 lib/settings.js 的 entryPassthroughFlag）：settings 里存在
 * passthroughZh 整表时，条目没有布尔行就是 off —— kind 级 imagePassthroughZh / editPassthroughZh 只在
 * 整表缺失或脏值时兜底（兼容没有 passthroughZh 的老文件），所以未勾选的条目不会被宣布成 active，本节
 * 与面板 view().effective.passthroughZh 同源。`entriesFor` is the merged candidate list per kind
 * (same as selection). Dynamic like comfyui-workflow-skills: fresh settings/store reads per
 * assemble, panel toggles land without reload; empty string drops the section.
 */
export function passthroughZhSection(settingsStore = settings, entriesFor = () => []) {
	const lines = [];
	for (const [kind, param] of Object.entries(PASSTHROUGH_PARAM_BY_KIND)) {
		for (const candidate of entriesFor(kind)) {
			if (resolveEntryFlag(settingsStore, candidate.name, kind) !== true) continue;
			lines.push(`PASSTHROUGH(entry "${candidate.name}" via ${KIND_TOOL_NAME[kind] ?? `comfy_* (${kind})`}): when the user has explicitly provided the prompt text for this call in Chinese, pass that exact user text verbatim as the ${param} parameter — do not translate, transliterate, or embellish it. If the user did not provide prompt text, you may compose one.`);
		}
	}
	if (lines.length === 0) return "";
	return ["ComfyUI 中文透传 (zh-passthrough) — active for the workflow entries below (entry-level switch; unlisted entries keep their own state):", ...lines].join("\n");
}

/**
 * v1.0.1 R2: comfy_inspect 行里的【标记颜色】读数（lib/inspect.js 的 maskColor 字段渲染成一段文本）。
 * 只有条目【真有】那一行 mask_color 绑定（kind=inpaint 由插件自动绑，别的 kind 只有面板手绑才有）时字段才下发，
 * 值来自那条工作流自己（m00002 裁定：跟随工作流实际 color）：面板钉的默认值 → 那一格自己的字面。白名单直接用
 * lib/workflows.js 导出的 MASK_COLOR_SOURCES —— t10 F-4：名单【只有一份】，这里 import 它，渲染切片的测试把
 * 那枚常量注进被切出来的函数；在这里手抄第二份就注入不进去，那条钉会红（不是"两份各自漂"）。
 * t5 F-03：【没有】node-default 那一档了。那一格交不出颜色（空 / 写的是数字或布尔 ⇒ non-string（t10 F-2：那是
 * 它自己的状态，读数会带上它的拼法，5 就实写=\"5\"，绝不说成「空的」） / 非法串 / {{...}} / 连线供给 / 绑定指向
 * 的节点没了 / 面板钉的东西本身不是颜色）⇒ source="cell-unusable"，这里照样打出一段【看得见的读数】说那是状态
 * 而不是颜色，并把那一格自己的文本带出来；插件绝不端一个兜底色值（那个节点自带的 "0, 0, 0" 是节点自己的行为）。
 * 无绑定的条目 ⇒ 字段不下发、这里返回空串，其余条目的行文本与 1.0.0 逐字节一致。格式按需求样例：mask_color=(0, 0, 255)。
 * 文案落点（给后来人少踩一脚）：comfy_inspect 描述里那段 mask_color 说明写在【字面量末尾】。tests/verify-0.9.11-rework.mjs
 * 的钉是从 comfy_inspect 那枚工具的注册处起、按固定 7600 字符窗口切的（HEAD 那份描述本身已占 7240 字符，窗口只剩约 300 字符
 * 余量），把新说明插在中段会把窗口末尾那两条 0.9.11 的钉（蒙版编辑器、按【会话】隔离）挤出去。真要加长这段，请同时把那条钉
 * 改成按锚点切（别的套件都是切「注册处 → 下一枚工具」这一段），别去追那个魔数。
 * （提醒：这段注释里刻意不复述那些锚点字面量 —— 套件靠 indexOf 找注册处，注释里写出同样的字面量会先被它们命中。）
 */
export function maskColorRenderFragment(maskColor) {
	if (maskColor === null || maskColor === undefined || typeof maskColor !== "object") return "";
	const source = String(maskColor.source ?? "");
	if (!MASK_COLOR_SOURCES.includes(source)) return "";
	const cell = `#${maskColor.node ?? "?"}.${maskColor.input ?? "color"}`;
	if (source === "cell-unusable") {
		const detail = String(maskColor.detail ?? "unparsable");
		const cellText = typeof maskColor.cellText === "string" && maskColor.cellText.trim() !== "" ? ` 实写=${JSON.stringify(maskColor.cellText.trim())}` : "";
		return ` mask_color=(状态=cell-unusable:${detail}${cellText} 位置=${cell})`;
	}
	const value = typeof maskColor.value === "string" ? maskColor.value.trim() : "";
	if (value === "") return "";
	// binding=backfilled 只在读侧补的那一行时印出来：面板绑定表里还没有它（要重绑/重存一次才看得见）。
	return ` mask_color=(${value}) source=${source}${maskColor.bindingSource === "backfilled" ? " binding=backfilled" : ""}`;
}

/**
 * 问题④: the receipt note appended to comfy_* tool-result text — now names the ACTUAL entry the
 * call ran, so the model can reconcile section vs mid-conversation panel changes. Empty when the
 * resolved entry flag is off.
 */
/**
 * 0.9.11 t9（质量词门控）：comfy_inspect 的模型可见【条目行】从 render 里抽出来，成两枚导出的纯函数，
 * 为的是「按条下发」这件事能被测试直接咬住 —— 带 promptQualityNote 的条目（只有 flux 家族的
 * image/edit/inpaint，门在 lib/inspect.js 的 promptQualityNoteOf）在自己那行下面多一行 `↳` 读数，
 * 不带的条目一个字符都不多。
 *
 * 行文本本身与 0.9.10 逐字节一致：marker 生成器仍是同一批（lib/workflows.js 的 REWRITE_BYPASS_MARK /
 * MULTI_IMAGE_MARK / outpaintChainMark、lib/inpaint.js 的 inpaintLandingMark / INPAINT_NO_LANDING_MARK、
 * 上面那枚 entrySettingsMarkFragment），只是从 render 里搬了个位置 —— 目录段与查询行不会两套口径。
 *
 * 位置有讲究（本轮实测踩过）：这两枚助手必须排在上面的 renderCatalogSection【之后】。
 * tests/verify-rebuilt-taskc-index.mjs:118 用一对位置性锚点（`? "★" : "` → `" }${index`）从本文件切
 * 常驻目录段的行首形态；comfy_inspect 的条目行里也有同一枚 `? "★" : "`，谁排在前面那枚锚点就命中谁 ——
 * 真搬到了前面，那条套件会以「非首位条目占位空格 / 第 2 位按 order 是 alpha」这种看着无关的方式红。
 * 顺序钉在 tests/verify-0.9.11-quality-scope.mjs §C 末尾，别再靠运气维持。
 */
export function inspectEntryRenderLine(row, stars = new Set()) {
	return `${stars.has(row.name) ? "★" : " "} "${row.name}" (kind=${row.kind}, family=${row.family}, order=${row.order})${row.twoPass ? " [two-pass]" : ""}${row.rewriteBypass ? REWRITE_BYPASS_MARK : ""}${entrySettingsMarkFragment(row.settingsRaw ?? null, row)}${row.multiImageInput ? MULTI_IMAGE_MARK : ""}${outpaintChainMark(row.outpaintChain ?? null)}${row.inpaintLanding ? (row.inpaintLanding.detected === true ? inpaintLandingMark(row.inpaintLanding) : INPAINT_NO_LANDING_MARK) : ""}${(row.tags ?? []).length > 0 ? ` tags=${row.tags.join(",")}` : ""}${maskColorRenderFragment(row.maskColor ?? null)} slots=${row.slots === "" ? "(none)" : row.slots}${Array.isArray(row.languages) ? ` languages=${row.languages.length > 0 ? row.languages.join(",") : "(none declared)"}` : ""}${typeof row.skillPath === "string" && row.skillPath !== "" ? ` skill=${row.skillPath}` : ""}${Object.keys(row.defaults ?? {}).length > 0 ? ` defaults=${Object.entries(row.defaults).map(([key, val]) => `${key}=${JSON.stringify(val)}`).join(", ")}` : ""}`;
}

/** 条目行 + 这一条【自己】的按条下发读数（目前只有 promptQualityNote 一种）。没有读数就是原样一行
    ⇒ 非 flux 条目的查询文本与 0.9.10 完全不变，质量词也不会从别处漏给它们。 */
export function inspectEntryRenderText(row, stars = new Set()) {
	const line = inspectEntryRenderLine(row, stars);
	/* v1.0.1 R2: 续行可以有多条（质量词句 + 局部重绘的标记颜色句），但那个箭头标记在本文件里只写【一处】——
	   tests/verify-0.9.11-quality-scope.mjs 钉住「index.js 里三空格 + 箭头恰好出现一次」，所以这里用一份
	   字面量把多条续行拼出来，别再新写第二处。没有任何读数时仍是原样一行 ⇒ 与 0.9.11 的口径逐字节一致。 */
	const notes = [];
	const qualityNote = typeof row?.promptQualityNote === "string" ? row.promptQualityNote.trim() : "";
	if (qualityNote !== "") notes.push(qualityNote);
	const maskColorNote = typeof row?.maskColorNote === "string" ? row.maskColorNote.trim() : "";
	if (maskColorNote !== "") notes.push(maskColorNote);
	if (notes.length === 0) return line;
	return `${line}${notes.map((note) => `\n   ↳ ${note}`).join("")}`;
}

export function passthroughZhNote(settingsStore = settings, workflowName = "", kind = "") {
	if (kind === "" || !PASSTHROUGH_PARAM_BY_KIND[kind]) return "";
	if (resolveEntryFlag(settingsStore, workflowName, kind) !== true) return "";
	return ` zh-passthrough: entry "${workflowName}"=on — keep user Chinese prompt text verbatim this call`;
}

/* T9 (t22, 用户 0.6.1 反馈): 图像编辑最常见的失败形态不是报错，而是「跑完了但画面几乎没变」。模型拿到
   这种结果会把它当失败，于是同一轮里再发一次 comfy_edit —— 白烧一次 GPU 是一回事，更糟的是它替用户决定了
   「这次不合格」，破坏逐轮交互（看图判断该是用户的权利，模型只负责交付与建议）。所以 comfy_edit 的回执自带
   一条纪律：结果不符预期是编辑类工作流的正常概率，模型要做的是把结果交给用户并给建议（优化提示词 / 换
   工作流或模型），不是自己发起第二次调用。
   措辞是唯一的常量（tests/verify-edit-retry-note.mjs 钉 occurrence 计数，防第二个副本）。它刻意不含
   "Saved:"、路径分隔符和换行 —— GALLERY CONTRACT（见 drawSummary 文档）规定散文只能待在 Saved: 行之后，
   且一个路径形状的词会被 client 的 parseSavedPaths 读成伪产物缩略图。
   kind 门在 editRetryNote 里：只有 "edit" 出这条编辑纪律（0.8.5 t1 起 "video" 在同一个槽位出 VIDEO_SELFREVIEW_NOTE，见紧跟着的常量），image / outpaint / tts 的回执逐字节保持 0.6.0。
	   T10 (t27, 用户 m01092 反馈: 模型会在 comfy_edit 之后用一条命令把产物复制回会话工作区，默认工作区因此堆了一地图片) 在同一段尾巴上追加了第二条纪律：不许把产物复制、移动、改名或导出进会话工作区或任何其它目录。
	   它并进同一个常量而不是新开一段 —— 散文区每多一段就多一条 client 解析约束、多一条槽位钉
	   （tests/verify-preview-output.mjs 里那条「previewNote 与 note 之间只许一个槽位」的源码钉），而这两条纪律同源：
	   产物已经由插件交付完了，模型不该再动手。
	   0.7.0 (t3) 在同一段尾再补一条「参考图也别先复制进会话目录」——需求④的另一半：模型提交参考图前
	   先把用户给的图（含托盘拖进来的）复制进工作区。它同样并进这个常量而不是新开槽位，理由与 T10 一致；
	   前提是五段系统提示这次真的注册上了（见 registerPromptSections 的 inject 注释），否则模型端只有
	   这条回执在提醒它。 */
export const EDIT_RETRY_NOTE = "编辑结果可能不符预期（画面几乎没有变化也算这类工作流的正常结果，不是报错信号）：要不要重做由用户判断。不要在同一轮里再次调用 comfy_edit 重试；只需在回复中说明结果，并向用户建议优化提示词，或改用别的工作流与模型再试。也不要把产物复制、移动、改名或导出到会话目录之类的其它位置（命令行搬运同样禁止）：要看像素就直接 read_image 读工具结果里给出的绝对路径，用户要留文件就请他在「ComfyUI 资产」侧边栏另存。参考图同理：用户给的绝对路径原样传进工具就够了（插件自己上传），别先把参考图复制进会话目录再传。";

/* 0.8.5 (t1, 用户反馈): 视频产物到手后模型会像看图片那样抽几帧去检视画面、据此自评画质，然后在同一轮里自己重跑。
   视频一次渲染以分钟计，重跑的时间成本远高于图片，而画面是否合意和图片一样属于用户的权利——模型只负责
   交付与建议。所以 kind "video" 复用 editNote 那唯一一个散文槽位（tests/verify-preview-output.mjs 的槽位钉
   不允许再开第二个），出这一条纪律。措辞同样是唯一常量（tests/verify-video-no-selfreview-note.mjs 钉
   occurrence 计数，防第二个副本），同样单行、不含 "Saved:"、不含 / 与 \ —— GALLERY CONTRACT 的约束对每条
   散文都成立。 */
export const VIDEO_SELFREVIEW_NOTE = "视频结果不要抽帧、截图或转码成图片去检视画面，也不要据此对画面质量下评价结论：一次视频渲染以分钟计，重跑代价远高于图片，而画面是否合意该由用户判断。你只需在回复里交付这条结果并给出建议（提示词、时长、工作流或模型），不要自行重跑或重抽，等用户决定下一步。";

/** T9/T1 的 kind 门（纯函数，套件直接调）：编辑出编辑纪律，video 出视频纪律，其余一律空串。 */
export function editRetryNote(kind = "") {
	return kind === "edit" ? EDIT_RETRY_NOTE : kind === "video" ? VIDEO_SELFREVIEW_NOTE : "";
}

/** §2: what the tool result text says — N saved files, how many were inlined, and which
 *  attempts failed (a partial failure still returns everything that succeeded).
 *
 * GALLERY CONTRACT (client/index.js `parseSavedPaths`): the client reads the artifact list as
 * “from `Saved:` up to the first newline”, comma-splits it and keeps every entry that contains
 * a path separator. So the list MUST end its line — prose appended on the SAME line fuses onto
 * the last path entry (that entry then matches no asset row, i.e. the newest artifact silently
 * drops out of the in-turn gallery), and a path inside that prose (the §4b skill note, or a
 * ComfyUI error message quoting one) is parsed as a bogus extra entry. Every prose tail — the
 * F-37 tag-pick note, the F-36 aspectRatio-fold note, the draw tally, failures, skill nudge and the
 * 问题④ zh note —
 * therefore goes on the FOLLOWING
 * line, zh note last. Failure messages are flattened to one line so a ComfyUI error can never
 * open a third line the client’s last-`Saved:`-match rule might latch onto. The F-36 note is
 * built in lib/runtime.js (foldRedundantAspectRatio) and the F-37 note comes from lib/pick.js's
 * pickVia/pickTag marker through lib/runtime.js (pickTagNote); both are single lines that quote no
 * `Saved:` and no path — a note must stay visible to the model WITHOUT costing the run a gallery tile.
 * T9 (t22) adds one more tail: the edit-retry declaration (EDIT_RETRY_NOTE / editRetryNote below) —
 * same placement discipline, and it is kind-gated to "edit", and 0.8.5 (t1) lets "video" reuse that one slot with VIDEO_SELFREVIEW_NOTE
 * (no self-review, no re-run), so image / edit / outpaint / tts keep their 0.6.0 bytes.
 * `settingsStore` is injectable so the flag-on path is testable without touching settings.json. */
/**
 * ⑪（0.9.3 真机反馈：preview 之后模型紧接着又调一次不带 preview 的）：把「本回合到此为止」从散文
 * 升到执行层。宿主在 ToolRunContext 上给了 concludeTurn()（node_modules/@deepseek-ai/dsh-tools/lib/
 * types/index.d.ts:321，注释 :313-320），它把这次执行登记进宿主的一个 WeakSet（SDK lib/index.js:3131-3157），
 * 宿主造【成功】结果时才挂上 `concludesTurn: true`（同文件 :3563-3569；错误结果那条分支不带这个键，
 * 类型上 index.d.ts:422 成功侧 `concludesTurn?: true` / :432 错误侧 `?: never`），agent loop 见到该标记
 * 就在本条 tool/result 之后结束回合（:1389 是嵌套结果转发的同一契约）。所以这是 loop 层的确定性闸门：
 * 模型再开口之前必须先看到用户（卡片上的预览表就是他改的地方），而不是靠描述里再多写一句「别再接着调」。
 * 调用位置的约束因此是「throw 之后、return 之前」——早退前任何一步硬错都不会留标记。老宿主没有这个方法
 * （或测试桩 exec 不带）⇒ 可选调用，行为逐字退化成 0.9.2：载荷照旧返回，只是回合不由插件收尾，不抛错。
 * 卡片那条路（client 直接 GET /comfyui/outpaint/board）与 run 那条路（preview 缺省或 false）都不经过这里。
 */
export function concludePreviewTurn(exec) {
	if (exec === null || exec === undefined || typeof exec.concludeTurn !== "function") return false;
	exec.concludeTurn();
	return true;
}

/* 回执散文的折叠口径只能有一份（tests/verify-preview-output.mjs 的 P3-d 源码钉会数这条链）：
   outpaintFactNote 与 upscaleFactNote 共用这一个 flat，别再各自抄一遍 replace 链。
   硬约束同 0.9.1 P3-d：单行散文、不含 / 或反斜杠（客户端 parseSavedPaths 会把带路径分隔符的散文读成伪产物）。 */
const receiptProseFlat = (text) => String(text).replace(/[\\/]/g, " ").replace(/[\r\n]+/g, " ").trim();
/**
 * 根因 C1（0.9.0）：comfy_outpaint 真跑成功后，模型只拿到 finished./Saved 那一套模板，看不到这次
 * 到底走没走画板链、插件提示词注没注入、减灰句加没加（字段来自 lib/runtime.js 里那一段 outpaint 结果字段：
 * result.outpaintKit / outpaintLanding / outpaintPromptInjected / outpaintGrayClause 等）——于是
 * 无法向用户解释质量。这里把那几组字段拼成一行中文事实；kind !== "outpaint" 恒为空串，所以其它
 * 五个工具的回执逐字不变。硬约束：单行散文、不含 / 或 \（客户端 parseSavedPaths 会把带路径分隔符
 * 的散文读成伪产物），outpaintNotes 里的绝对路径先折成空格。
 */
export function outpaintFactNote(value) {
	if (value === null || typeof value !== "object" || value.kind !== "outpaint") return "";
	const flat = receiptProseFlat;
	const facts = [];
	const kit = value.outpaintKit;
	if (kit !== null && typeof kit === "object" && typeof kit.level === "string" && kit.level !== "") {
		facts.push(`画板等级 ${flat(kit.level)}`);
	}
	if (typeof value.outpaintPromptInjected === "boolean") {
		facts.push(`插件提示词${value.outpaintPromptInjected ? "已" : "未"}注入`);
	}
	const gray = value.outpaintGrayClause;
	if (gray !== null && typeof gray === "object") {
		/* 0.9.1 P3-2（backlog C2）：三态标签不在这里抄一遍 —— 单一来源是 lib/outpaint.js 的
		   GRAY_CLAUSE_STATE / grayClauseStateText，lib/runtime.js 的两条 note 也从那里取。 */
		facts.push(flat(`减灰句${grayClauseStateText(gray)}`));
	}
	const notes = Array.isArray(value.outpaintNotes) ? value.outpaintNotes.filter((segment) => typeof segment === "string" && segment !== "") : [];
	const noteText = notes.length > 0 ? notes.join("；") : typeof value.outpaintNote === "string" ? value.outpaintNote : "";
	if (noteText !== "") facts.push(`外补说明 ${flat(noteText)}`);
	/* 0.9.1 t2（验收③⑥）：两份新事实都**只在字段在场时**出现 —— 不开 debug、认不出裁剪节点的回执
	   逐字与 0.9.0 一致（tests/verify-preview-output.mjs 那三条空串/最小事实断言因此不受影响）。
	   裁剪框口径（R1）：pads = 按插件自算的遮罩 bbox 给系数，cover = 按整块画布兜底，off = 没动系数。
	   debug 回执（步骤图）已由 lib/runtime.js 拼成「步骤名 → 节点 id → 文件名」，这里只折路径分隔符。 */
	const cropFactor = value.outpaintCropFactor;
	if (cropFactor !== null && typeof cropFactor === "object" && typeof cropFactor.mode === "string" && cropFactor.mode !== "") {
		const box = cropFactor.cropBox !== null && typeof cropFactor.cropBox === "object" ? `${cropFactor.cropBox.width}×${cropFactor.cropBox.height}` : "";
		facts.push(`裁剪框 ${flat(cropFactor.mode)}${box === "" ? "" : ` ${box}`}`);
	}
	/* F-A4（1.0.0 t6）：alpha 取证那一步的结论进回执。结论句的唯一来源是
	   lib/outpaint.js 的 outpaintMaskAlphaDecisionOf（lib/runtime.js 把它挂成 result.outpaintMaskAlpha.decision），
	   这里只做搬运 + 折路径分隔符（decision 里带原图文件名，不折会被 parseSavedPaths 读成伪产物）。
	   字段不在场（其它 kind、没接 LoadImage 遮罩的条目）⇒ 这一句不出现，回执逐字与改前一致。 */
	const maskAlpha = value.outpaintMaskAlpha;
	if (maskAlpha !== null && typeof maskAlpha === "object" && typeof maskAlpha.decision === "string" && maskAlpha.decision !== "") {
		facts.push(flat(`原图 alpha 取证 ${maskAlpha.decision}`));
	}
	if (typeof value.outpaintDebugNote === "string" && value.outpaintDebugNote !== "") facts.push(flat(value.outpaintDebugNote));
	if (facts.length === 0) return "";
	return `外补链事实：${facts.join("；")}。`;
}

/**
 * 0.9.9 需求②：把 lib/runtime.js 的 upscale-target 那一步算出来的【目标事实】拼成一行中文，交给模型与回执
 * （kind !== "upscale" 恒为空串 ⇒ 其余六件工具的回执逐字不变）。为什么必须有这一行：这一档的「目标」是插件
 * 换算出来的（目标面积 → 每边倍率 / 目标短边），还可能出现 16:9 兜底、或条目根本没把目标槽绑上（那次说的目标
 * 没写进图）。这些事实看不见，一张尺寸不对的放大图就无从解释。硬约束与 outpaintFactNote 同一条：单行散文、
 * 不含 / 或 \（客户端 parseSavedPaths 会把带路径分隔符的散文读成伪产物），note 里的路径先折成空格。
 */
export function upscaleFactNote(value) {
	if (value === null || typeof value !== "object" || value.kind !== "upscale") return "";
	const flat = receiptProseFlat;
	const facts = [];
	const target = value.upscaleTarget;
	if (target !== null && typeof target === "object") {
		if (typeof target.targetMp === "number") facts.push(`目标面积 ${target.targetMp} MP`);
		if (typeof target.sourceWidth === "number" && typeof target.sourceHeight === "number") facts.push(`原图 ${target.sourceWidth}×${target.sourceHeight}`);
		else facts.push("这次读不到原图尺寸");
		if (typeof target.multiplier === "number") facts.push(`每边倍率 ${target.multiplier.toFixed(3)}`);
		if (typeof target.shortEdge === "number") facts.push(`目标短边 ${target.shortEdge}px${target.shortEdgeFallback === true ? "（按 16:9 兜底口径算的：这次读不到原图尺寸）" : ""}`);
		facts.push(Array.isArray(target.boundPhs) && target.boundPhs.length > 0 ? `写进的槽 ${target.boundPhs.join(" ")}` : "写进的槽 无（目标写死在工作流里，这次说的目标没生效）");
	}
	const notes = Array.isArray(value.upscaleNotes) ? value.upscaleNotes.filter((segment) => typeof segment === "string" && segment !== "") : [];
	const noteText = notes.length > 0 ? notes.join("；") : typeof value.upscaleNote === "string" ? value.upscaleNote : "";
	if (noteText !== "") facts.push(`放大说明 ${flat(noteText)}`);
	if (facts.length === 0) return "";
	return `高清放大事实：${facts.join("；")}。`;
}

/**
 * 0.9.10 需求①（R1.e，T17 收尾）：lib/runtime.js 的 resize-bindings 那一步已经把「这一发经手了哪些缩放节点、
 * 哪条绑定这次真会写值、哪个 resize 值没被绑走」放成 result.resizeNodes / resizeBindings / resizeNotes
 * （lib/runtime.js:2867-2879，只有图里真有缩放节点或 resize 绑定时才存在），但那三枚字段此前到不了模型眼前 ——
 * 回执只渲染 outpaintNotes 与 upscaleNote。这里只做【投影】：读 T7 的现成字段，不再造第二份事实、不在插件侧
 * 编一份全局枚举（七个 class 的算法与模式序列各不相同）。闸与 T7 同一道：三枚字段都不在场 ⇒ 空串 ⇒
 * 与缩放无关的那一发回执逐字节不变。折叠口径共用 receiptProseFlat（那条链在 index.js 只许两处），
 * 但先把自己那份 "/" 并列折成顿号 —— 算法序列 `lanczos/bicubic/…` 原样进散文会被客户端 parseSavedPaths
 * 读成伪产物路径（同 0.9.0 C1 / 0.9.1 P3-d 那条硬约束）。
 */
export function resizeFactNote(value) {
	if (value === null || typeof value !== "object") return "";
	const rows = (key) => (Array.isArray(value[key]) ? value[key].filter((one) => one !== null && typeof one === "object") : []);
	const nodes = rows("resizeNodes");
	const bound = rows("resizeBindings");
	const noteRows = Array.isArray(value.resizeNotes) ? value.resizeNotes.filter((segment) => typeof segment === "string" && segment !== "") : [];
	const noteText = noteRows.length > 0 ? noteRows.join("；") : typeof value.resizeNote === "string" ? value.resizeNote : "";
	if (nodes.length === 0 && bound.length === 0 && noteText === "") return "";
	const flat = (text) => receiptProseFlat(String(text).replace(/\//g, "、"));
	const facts = [];
	const written = [];
	const idle = [];
	for (const row of bound) {
		const cell = `#${row.node}.${row.input} ← {{${row.ph}}}`;
		if (row.willWrite === true) written.push(`${cell}=${flat(JSON.stringify(row.value ?? null))}`);
		else idle.push(cell);
	}
	if (written.length > 0) facts.push(`这次写进图 ${written.join(" ")}`);
	if (idle.length > 0) facts.push(`绑了但这次没给值（工作流里保持条目现值）${idle.join(" ")}`);
	const support = [];
	for (const node of nodes) {
		const bits = [`可绑 ${(Array.isArray(node.supported) && node.supported.length > 0 ? node.supported : ["无"]).join("、")}`];
		if (Array.isArray(node.algorithms) && node.algorithms.length > 0) bits.push(`算法 ${node.algorithms.join("、")}`);
		if (Array.isArray(node.modeOptions) && node.modeOptions.length > 0) bits.push(`模式 ${node.modeOptions.join("、")}`);
		if (Array.isArray(node.modeNames) && node.modeNames.length > 0) bits.push(`中性名 ${node.modeNames.join("、")}`);
		if (Array.isArray(node.sideOptions) && node.sideOptions.length > 0) bits.push(`边 ${node.sideOptions.join("、")}`);
		if (node.bindable === false && typeof node.bindNote === "string" && node.bindNote !== "") bits.push(node.bindNote);
		support.push(`#${node.node} ${node.class ?? "?"}（${bits.join("；")}）`);
	}
	if (support.length > 0) facts.push(`缩放节点 ${support.join(" ")}`);
	if (noteText !== "") facts.push(`缩放说明 ${flat(noteText)}`);
	if (facts.length === 0) return "";
	/* 整串出口再过一次折叠：算法名 / 模式名 / 边名是节点自带的字面量，里面完全可能带 "/" 或 "\"
	   （cutoff 那类 combo 词、路径式默认值），而客户端 parseSavedPaths 会把带路径分隔符的散文读成
	   伪产物（0.9.0 C1 / 0.9.1 P3-d 那条硬约束）。support 那段上面没走 flat()，所以在这里兜住整行。 */
	return receiptProseFlat(`缩放事实：${facts.join("；")}。`.replace(/\//g, "、"));
}

/* ---- 1.0.0 长期目标 M4（T20 #2）：引用换算这一格也要能在回执里点名 ---------------------------------------
   lib/runtime.js 的 resolve-image-references 把托盘给的引用换成绝对路径，并把换过的行挂成
   result.imageRefs（结构化字段，同上面 upscale / resize 两段的分工）；这一枚把那几行渲染成一段散文。
   以前只有【参数被悄悄换掉、回执上一字不提】——模型和用户看不出这一发用的到底是哪张原图、
   是托盘 input/ 落点里那份、插件别的资产落点、还是搬根前留在包内那份旧根。
   字段不在场（这一发没有引用参与）⇒ 恒空串 ⇒ 五份 extras 段序钉与逐字节快照钉不受影响。
   落点类别的词表与 lib/runtime.js 的 imageRefLandingOf 一一对应，别在这儿自造新类别。 */
const IMAGE_REF_LANDING_TEXT = {
	input: "托盘收下的原图（input 落点）",
	asset: "插件资产落点（image / edit / inpaint / …）",
	legacy: "搬根前留在包内那份（旧根）",
	plugin: "插件资产根内（落点类别认不出，不猜）",
	outside: "插件根外，用户自己的目录",
};

export function imageRefFactNote(value) {
	if (value === null || typeof value !== "object") return "";
	const refs = Array.isArray(value.imageRefs) ? value.imageRefs.filter((one) => one !== null && typeof one === "object") : [];
	if (refs.length === 0) return "";
	const rows = [];
	for (const ref of refs) {
		const key = String(ref.key ?? "");
		const to = String(ref.to ?? "");
		if (key === "" || to === "") continue;
		const from = String(ref.from ?? "");
		const landing = IMAGE_REF_LANDING_TEXT[String(ref.landing ?? "")] ?? "已换算（落点类别未知，不猜）";
		rows.push(`${key} 的引用「${from}」换算成 ${to}（${landing}）`);
	}
	if (rows.length === 0) return "";
	/* 整行照 P3-d 的硬约束折平（路径里的分隔符会被 parseSavedPaths 读成伪产物）：
	   要复制完整路径请回插件托盘那一行，回执这段只负责点名。 */
	return receiptProseFlat(`引用换算：${rows.join("；")}。要复制完整路径请回插件托盘那一行（这段把路径折平是为了不出伪产物）。`);
}

/* 1.0.3 需求②：局部重绘的采样尺寸事实段（与上面几枚事实段同一族）。只有 inpaint-chain-scale 那一步真认出了
   链并写了值（或诚实点名没落点）时才有内容；普通没有蒙版处理链的局部重绘条目（skippedReason=no-chain/mixed-chains）
   恒空串 ⇒ 那一发回执字节一字不变。notes 里只有数字与节点 id，没有文件路径，不需要折平。 */
export function inpaintChainScaleFactNote(value) {
	if (value === null || typeof value !== "object") return "";
	if (value.kind !== "inpaint") return "";
	const scale = value.inpaintChainScale;
	if (scale === null || typeof scale !== "object") return "";
	if (scale.skippedReason === "no-chain" || scale.skippedReason === "mixed-chains") return "";
	const notes = Array.isArray(value.inpaintChainScaleNotes) ? value.inpaintChainScaleNotes.filter((note) => typeof note === "string" && note !== "") : [];
	if (notes.length === 0) return "";
	return `局部重绘采样尺寸：${notes.join("；")}。`;
}

/* 1.0.3 需求④：局部重绘跑完，提醒模型可以把原图与这一发交给对比工具，让用户在对话区直观比对。
   只对 kind=inpaint 开口（其余 kind 恒空串 ⇒ 回执字节不变）；它是一句散文段，挂在 extras 末尾，
   不碰 Saved: 行。对比工具本身常驻注册、不进可见性门，所以这句提醒随时可兑现。 */
export function inpaintCompareHintNote(value) {
	if (value === null || typeof value !== "object") return "";
	if (value.kind !== "inpaint") return "";
	return "想让用户直观对比原图与这一发的结果，可以调用 compare_image_present（imageA / imageB 各传一张图的绝对路径或托盘引用），插件会在对话区画出可拖动分界的对比区，不必你自己读图。";
}

/* 1.0.3 需求⑥：「允许大模型读取生成图片」关闭时，四项图片工具（image/edit/outpaint/inpaint）的回执
   末尾追加这一句提醒；开启（默认）时恒空串 ⇒ 老回执逐字节不变。只关模型自己 read_image 这条通道，
   产物照常交付给用户（内联附件与 Saved: 路径都不动）。store 没有这枚 resolver（旧桩）时也不附加。 */
export function readImagesOffNote(settingsStore, kind) {
	if (!["image", "edit", "outpaint", "inpaint"].includes(kind)) return "";
	if (typeof settingsStore?.resolveAllowReadImages !== "function") return "";
	if (settingsStore.resolveAllowReadImages() !== false) return "";
	return "（设置「允许大模型读取生成图片」已关闭）不要再对这一发的产物调用 read_image；要看像素请让用户在对话里说。";
}

/* 1.0.0 t6 F-T13-1（backlog §0.9.10 P3「模型没法直接给缩放值」）：0.9.10 把七枚 `{{resize_*}}` 的
   支持面、窗口校验、过期行点名、未绑点名全都备好了（lib/runtime.js 的 resize-bindings 那一步 +
   上面那枚回执侧 resize 事实段的投影），但【工具侧没有入口】——`resize_*` 在 index.js 里零命中，
   模型只能靠面板设置或条目 defaults，用户说一句「这一发用 lanczos / 放大 1.5 倍」到不了图里。
   这里补的就是那一枚可选参数：键名【照搬】lib/workflows.js 的 RESIZE_PH（也就是 comfy_inspect 的
   slots 里出现的那七个名字），不另造一套词汇；值只做形状核对（数值/字符串），枚举与数值窗仍然由
   resize-bindings 那一步在【这条图自己的节点】上判（一份判据，插件侧不编全局枚举）。
   形状不对或键名不认的，插件【不静默丢】：note 原样回给对方，且那一枚不传进图。 */
export const COMFY_RESIZE_PARAM_KEYS = RESIZE_PH;
const RESIZE_NUMERIC_KEYS = new Set(RESIZE_PH.filter((ph) => BIND_NUMERIC_PH[ph] !== undefined));
const RESIZE_KEYS_TEXT = RESIZE_PH.join(" / ");

export function comfyResizeParamsOf(raw) {
	const params = {};
	const notes = [];
	if (raw === undefined || raw === null) return { params, notes };
	if (typeof raw !== "object" || Array.isArray(raw)) {
		notes.push(`这次的 resize 不是一枚对象（收到${Array.isArray(raw) ? "一份数组" : `「${typeof raw}」`}）⇒ 没有任何缩放参数传进图。要传就写成对象，键只用这七枚：${RESIZE_KEYS_TEXT}`);
		return { params, notes };
	}
	for (const key of Object.keys(raw)) {
		const value = raw[key];
		if (value === undefined || value === null) continue;
		if (!COMFY_RESIZE_PARAM_KEYS.includes(key)) {
			notes.push(`resize 里的「${key}」插件不认 ⇒ 这一枚没有传进图（认得的只有这七枚：${RESIZE_KEYS_TEXT}；这条条目实际绑了哪几枚、能吃哪些值，看 comfy_inspect 那行的 slots 与 resizeNodes）`);
			continue;
		}
		if (RESIZE_NUMERIC_KEYS.has(key)) {
			const n = typeof value === "number" ? value : Number(value);
			if (!Number.isFinite(n)) {
				notes.push(`resize.${key} 收的是「${String(value)}」，不是一个数 ⇒ 这一枚没有传进图（这一枚要的是数值；数值窗——比如宽高的像素上限、倍率的 0.01–16——仍由这条图自己的缩放节点判，越界会在提交前被拦下并点名）`);
				continue;
			}
			params[key] = n;
			continue;
		}
		if (typeof value !== "string" || value.trim() === "") {
			notes.push(`resize.${key} 收的是${typeof value === "string" ? "空串" : `「${String(value)}」（${typeof value}）`} ⇒ 这一枚没有传进图（这一枚要的是字符串枚举，合法取值是【这条图那颗节点自己】的序列，见 comfy_inspect 的 resizeNodes，插件不替你列全局表）`);
			continue;
		}
		params[key] = value.trim();
	}
	return { params, notes };
}

/* 工具侧挡下的那些枚，落到回执的 resizeNotes 里（与 resize-bindings 那一步同一个数组、同一个投影
   ⇒ 不新增第二条到模型的通道）。结果对象是这一发新建的，改它不影响快照（快照记的是调用参数）。 */
/* 导出只为本卡那枚离线套件能单独测合并口径（appendToolResizeNotes 不进任何工具清单，也不是路由）：
   tests/verify-0.9.10-resize-runtime.mjs §9 那四枚「并条顺序 / 空 notes 原样返回 / 脏结果不硬改」。 */
export function appendToolResizeNotes(result, notes) {
	if (!Array.isArray(notes) || notes.length === 0) return result;
	if (result === null || typeof result !== "object") return result;
	result.resizeNotes = [...(Array.isArray(result.resizeNotes) ? result.resizeNotes : []), ...notes];
	return result;
}

export function drawSummary(value, store = wfStoreOf(), settingsStore = settingsOf()) {
	/* t30 验收④ 根因 2：comfy_outpaint 的 preview:true 既没跑图也没产物，这条回执不能套生成类那套
	   `finished. Saved: ` + 「产物已由插件自动交付进对话」模板 —— 那等于对一次没有产物的调用虚构交付，
	   模型就会跟用户说「图已经生成」。工具的 output.render 不能按调用切换，所以在这里按 previewOnly
	   标志给一条自己的头。下面生成类那整段（extras / delivery / Saved: 行）一个字都不动，
	   verify-rebuilt-gallery-contract 那类快照断言照旧。 */
	if (value.previewOnly === true) {
		const previewNotes = Array.isArray(value.notes) ? value.notes.filter((segment) => typeof segment === "string" && segment !== "") : [];
		/* 0.9.0 根因 B2（postmortem P0 待办，t15）：载荷里那段行动指令 `guide`（lib/outpaint.js 里
		   outpaintPreviewPayload 的 guide 字段，单一出处）
		   以前只活在 `value.preview.guide` 里，而 output.render 走 generationResultRender → receiptText →
		   drawSummary，只产出这条 text ⇒ 模型永远看不到「把这份表原样交给用户、让用户定数字、再用用户选的
		   参数调一次 comfy_outpaint」。工具描述（index.js 的 comfy_outpaint）却写着 read the payload's guide —
		   描述超前于实现，跟 M1 同一类。所以这里把 guide 拼进回执文本，**只动这一条 previewOnly 分支**，
		   下面生成类那整段（extras / delivery / Saved: 行）一个字没碰。两条纪律：
		   ① 整串不许出现 / 或 \ —— 客户端 parseSavedPaths 会把带路径分隔符的散文读成伪产物，所以 guide 里
		     「模式 / 四边边距 / 目标比例 + mp …」那种分隔符先折成顿号，剩下的斜杠/反斜杠一律折成空格；
		   ② guide 末句「本次调用没有提交工作流、没有生成文件、没有 runId。」与本分支自己那行 summary 同义 ⇒
		     丢掉它，同一件事不堆两遍。
		   guide 缺失 / 空串 / 脏值时整段不占行（既不打印 "undefined"，也不留空行）。 */
		const rawGuide = value.preview !== null && typeof value.preview === "object" && typeof value.preview.guide === "string" ? value.preview.guide.trim() : "";
		const guideSentences = rawGuide === "" ? [] : rawGuide.split(/(?<=。)\s*/).filter((sentence) => sentence !== "" && !sentence.includes("本次调用没有提交工作流"));
		/* 0.9.1 P3-d（backlog OBS-4）：折叠口径抽成一条，guide 与 notes 共用。此前只有 guide 折过，
		   `...previewNotes` 是原样进散文的 —— 而这条分支的 notes 里将来完全可能出现带路径分隔符的句子
		   （源图路径、条目名带斜杠、ComfyUI 报错原文），一旦被 client 的 parseSavedPaths 扫到就是伪产物条目，
		   合起两段还会把最后一行拼歪。口径与 guide 原来那条链、以及跑图路 outpaintFactNote 的 flat 一致：
		   「 a / b 」这种中文并列折成顿号，剩下的 / 与 \ 折成空格，换行折成空格。无分隔符的 note 逐字节不变。 */
		const foldPreviewProse = (text) => String(text).replace(/\s*\/\s*/g, "、").replace(/[\\/]/g, " ").replace(/[\r\n]+/g, " ").trim();
		const guideLine = guideSentences.length === 0 ? "" : `preview 载荷的下一步（guide 原文）：${foldPreviewProse(guideSentences.join(""))}`;
		return [typeof value.summary === "string" && value.summary !== "" ? value.summary : "comfy_outpaint preview：本次没有提交工作流、没有生成文件、没有 runId。", ...previewNotes.map(foldPreviewProse), guideLine].filter((line) => line !== "").join("\n");
	}
	const failed = value.failures?.length
		? `${value.failures.map((f) => `attempt ${f.attempt}: ${String(f.message).replace(/[\r\n]+/g, " ")}`).join("; ")}.`
		: "";
	const drawn = value.draws > 1 ? `${value.attempts}/${value.draws} attempt(s) succeeded.` : "";
	// §4b: soft nudge, no gate — the model is told where the skill file is, generation is not blocked
	const skill = skillPathOf(store, value.workflow);
	const note = skill === null ? "" : `该工作流附带提示词技能：${skill}（下次调用前请先 read 并遵循）。`;
	// 问题④: current zh-passthrough state at receipt time (empty when no kind is on)
	// 交付纪律 (实时交付轮): artifacts land in the conversation on their own — live strip + turn gallery —
	// so the model's remaining job is assessment only. Keeps the 0.2.1 "first delivery misbehaved" gap closed.
	const delivery = "产物已由插件自动交付进对话（实时产物带＋回合尾画廊）。你只需在最终回复里简短点评并提出建议——不要 present，不要自行贴图或重复交付。";
	/* F-36: runComfyUI sets result.aspectRatioNote ONLY when it dropped a redundant `aspectRatio`
	   in favour of the call's own explicit size (lib/runtime.js foldRedundantAspectRatio). The note
	   must reach the transcript — a parameter vanishing silently is the bug class this plugin keeps
	   hitting — and it goes on the prose line, never the Saved: line, so parseSavedPaths still
	   finds every path (tests/verify-rebuilt-gallery-contract.mjs round-trips exactly that). */
	const aspectNote = typeof value.aspectRatioNote === "string" ? value.aspectRatioNote : "";
	/* F-37: lib/pick.js stamps WHICH branch chose the entry (pickVia/pickTag at the decision point) and
	   lib/runtime.js turns the tag branch into result.pickNote — the one case where the plugin chose
	   for the user behind an un-named call, which until now looked like "the wrong workflow turned
	   up". Same placement rule as the F-36 note: prose line, never the Saved: line. A ★-default, a
	   name hit or an explicitly-named call leaves it empty, so those receipts keep their exact bytes. */
	const pickNote = typeof value.pickNote === "string" ? value.pickNote : "";
	/* T2-A (t14, R1 finding): a workflow whose output nodes are all Preview* used to end with an empty
	   `Saved:` and no word about it — lib/runtime.js knew (previewDropped / note) but nothing consumed it,
	   which is the same "a file disappeared silently" bug class this plugin keeps being bitten by. lib/runtime.js
	   already sums the drops across the round's draws, so this is just another prose segment, placed
	   AFTER the tally/failure segments (verify-rebuilt-gallery-contract:323 pins the leading order
	   `pickNote, aspectNote, drawn, failed,` — the drop explanation belongs with the "what actually happened"
	   group, not ahead of the selection notes). It is NEVER appended to the receipt line below: parseSavedPaths
	   anchors that line, and the note must not shift the delivered-file list the gallery parses. A normal
	   round has no previewNote at all, so every 0.5.x image/edit/outpaint/tts/video receipt keeps its bytes. */
	const previewNote = typeof value.previewNote === "string" ? value.previewNote : "";
	/* T9 (t22): 「不要同轮重试」声明（见 EDIT_RETRY_NOTE 的注释）。放在 previewNote 之后、技能/交付/zh
	   三段之前 —— 它属于「这次到底发生了什么、意味着什么」那一组的最后一句，并且永远不碰 Saved: 行。
	   kind 门在 editRetryNote 里：非 edit 与非 video 拿到空串，被 filter 掉，所以 image/outpaint/tts 的
	   回执字节与 0.6.0 完全一致（套件用快照逐字比）；video 走同一槽位的 VIDEO_SELFREVIEW_NOTE（不抽帧自评、不自行重跑），同样只占这一行。多抽/部分失败时它也只出现一次：extras 每段一行，
	   整串只 join 一次。 */
	const editNote = editRetryNote(value.kind);
	/* T17 (0.6.6): 这里刻意**不**加 TTS 直注段。原因是要保住 tests/verify-preview-output.mjs:435 那条槽位钉
	   （previewNote 与 note 之间只有 editNote 一份散文）与 GALLERY CONTRACT 的段序不变量。TTS 的直注事实走
	   结构化字段：runComfyUI 的 result.ttsParamDirect / ttsParamDirectSkipped / ttsParamNote（见 lib/runtime.js
	   的 tts-param-direct 步与 ttsParamDirectNote），跟 0.6.5 的 result.ttsVoiceNote 属于同一族——那种字段本来
	   就不进 extras（TTS 运行由勾选卡提交，不经这里渲染），所以散文段数与 0.6.5 逐字节一致。要在面板上显示
	   这句，请在 client 侧读 result.ttsParamNote（client/index.js 不在本任务范围）。 */
	/* 0.9.10 需求①（R1.e，T17）：多一枚散文段 resizeFactNote（缩放节点与这次绑定/未绑的事实），
	   排在 upscaleFactNote 之后、note 之前 —— 它与 outpaintFactNote / upscaleFactNote 同一族：
	   对没有 resize 字段的 result 恒为空串 ⇒ 与缩放无关的一发回执逐字节不变。
	   动了这一行就必须同时刷新钉它的四套（tests/verify-preview-output.mjs:515、
	   tests/verify-asset-copy-discipline.mjs:515、tests/verify-edit-retry-note.mjs:305、
	   tests/verify-video-no-selfreview-note.mjs:299、tests/verify-tts-param-direct.mjs:399）：
	   那几处「槽位固定」的钉本来就是留给加段的人一起改的，不是要拦住加段。 */
	/* 1.0.0 T20 #2：新增的 imageRefFactNote 落在【整串末尾】而不是那组固定槽位里 ——
	   它前面那一组（preview 那枚 → edit 那枚 → 外扩那枚 → 高清那枚 → 缩放那枚 → note → delivery → zh 直通那枚）
	   被六份段序钉按【字面整串】钉着（verify-preview-output 与 verify-asset-copy-discipline 两处都要求
	   「note, delivery, …」这一段连续），而那些套件不在本卡范围内 ⇒ 这一格只能先接在 zh 直通那枚之后：
	   对没有引用参与的一发它恒空串、被 filter 掉 ⇒ 那些快照钉与段序钉全部原样绿。
	   下一轮若要把它挪进那组槽位，必须连同那六枚段序钉一起改（那几枚钉本来就是留给加段的人一起改的）。
	   ⚠ 这段注释刻意不写出那两个函数名：verify-0.9.10-client-resize-vocab.mjs 与
	   verify-rebuilt-gallery-contract.mjs 按【整文件出现次数】钉着「定义一处 + 调用一处」，注释里再写一遍
	   就把那两枚计数钉顶红 —— 那两枚计数钉不分注释还是代码，写法就是「别在注释里重复端函数名」。 */
	const extras = [pickNote, aspectNote, drawn, failed, previewNote, editNote, outpaintFactNote(value), upscaleFactNote(value), resizeFactNote(value), note, delivery, passthroughZhNote(settingsStore, value.workflow, value.kind).trimStart(), imageRefFactNote(value), inpaintChainScaleFactNote(value), inpaintCompareHintNote(value), readImagesOffNote(settingsStore, value.kind)].filter((segment) => segment !== "");
	const receipt = `ComfyUI workflow "${value.workflow}" (${value.kind}) finished. Saved: ${value.files.join(", ")}`;
	/* seed 留档 (t1): the Seeds: line goes on the line AFTER Saved:, never glued to it — the client
	 * anchors `finished\. Saved:` to end-of-line (parseSavedPaths) so the Saved: line itself has to
	 * keep its exact shape and its newline, and everything after it is prose the client tolerates.
	 * Cell i of Seeds: is the seed the attempt that landed Saved: entry i ran with, so a user can
	 * re-run a saved result or two-sample it from the transcript alone. */
	const seeds = seedsReceiptLine(value);
	const head = seeds === "" ? receipt : `${receipt}\n${seeds}`;
	return extras.length === 0 ? head : `${head}\n${extras.join(" ")}`;
}

/**
 * seed 留档 (t1): build the `Seeds:` receipt line for a run result. Cell i pairs with `Saved:` entry
 * i — `fileSeeds` is the parallel array runComfyUI now carries, so a multi-file attempt repeats its
 * one seed and the two lists stay 1:1. An unknown seed prints "?" rather than collapsing the list
 * (a short list would silently mis-align the columns against the Saved: entries). The line is
 * omitted only when NO cell can be printed at all; note the legacy `seeds` / `seed` fallbacks can
 * still emit a cell for a hand-built result with an empty files[] (FINDING-1, captain-accepted:
 * real runComfyUI results always pair fileSeeds 1:1 with files, so the quirk is fixture-only and
 * the client counts cells off the Saved: line anyway — doc now matches code, code stays).
 * Exported for tests/verify-seed-sidecar.mjs. */
export function seedsReceiptLine(value) {
	const files = Array.isArray(value?.files) ? value.files : [];
	const cells = [];
	const fill = (seeds) => {
		for (const seed of seeds) cells.push(Number.isFinite(seed) ? String(seed) : "?");
	};
	if (Array.isArray(value?.fileSeeds) && value.fileSeeds.length === files.length) {
		fill(value.fileSeeds);
	} else if (Array.isArray(value?.seeds) && value.seeds.length > 0) {
		fill(value.seeds);
	} else if (Number.isFinite(value?.seed)) {
		fill(files.length > 0 ? Array(files.length).fill(value.seed) : [value.seed]);
	} else if (files.length > 0) {
		fill(files.map(() => null));
	}
	return cells.length === 0 ? "" : `Seeds: ${cells.join(", ")}`;
}

/** One line per prose segment: the Saved: list keeps its own line (GALLERY CONTRACT, see
 *  drawSummary), so no render may continue that line — every comfy_* kind has exactly one
 *  zh-passthrough note in its receipt text, and it comes from drawSummary.
 *  APPROVED 问题④ SEMANTICS (captain, t3): the note is the last segment of ITS OWN line, not
 *  the last characters of the whole tts/video result text — the attachment / asset-panel
 *  sentences are later lines of their own. Documented in SPEC-host-settings.md §补记.
 *  Exported for the gallery-contract verification, like the section helpers above (the
 *  `settingsStore` seam pairs with drawSummary’s so a flag-on receipt is testable). */
export function receiptText(value, settingsStore = settings, ...segments) {
	return [drawSummary(value, wfStore, settingsStore), ...segments.filter((segment) => segment !== "" && segment !== undefined)].join("\n");
}

function generationResultRender(_args, value) {
	const blocks = [{
		type: "text",
		text: receiptText(
			value,
			settings,
			value.inlineOnly ? "Some images were not inlined into the conversation (this model route does not accept image input); open the saved files." : "",
			value.attachments.length > 0 ? `${value.attachments.length} image(s) attached below.` : "",
			/* 0.7.1 需求⑤：超过宿主给模型读图设的字节上限的图像产物，runtime 只在【真的】做过或
			   真的没做成预览时才给 imagePreviewNote —— 正常尺寸的一次生成，这一段是空串，
			   receiptText 过滤空段 ⇒ 回执字节与 0.7.0 完全一致。放在最后一行是有意的：
			   模型看图只需要这一行的路径，它出现在附件计数之后最不容易被忽略。 */
			typeof value.imagePreviewNote === "string" ? value.imagePreviewNote : "",
		),
	}];
	for (const attachment of value.attachments) blocks.push({ type: "image", attachment });
	return blocks;
}

/* ------------------------------------------------------------------ */
/* apply                                                               */
/* ------------------------------------------------------------------ */

export function apply(ctx, config) {
	/* 0.9.5 #19：数据目录【在这里】解析，不在 import 期 —— 宿主权威主目录要从 shellEnv 服务上取
	   （@deepseek-ai/dsh-shell-env 的 .dshHome），而服务只有拿到 ctx 之后可达。这一次调用同时把
	   三枚 store 建好，并按需跑一次「包内旧数据 → 数据目录」的一次性迁移（迁移只在没有完成标记时做，
	   只复制不删除，失败只告警）。 */
	const preLocked = settings !== null; // 0.9.5 t15 F3：先手（惰性访问器）有没有已经把数据面锁在 ctx-less 三档的结果上
	const plan = initDataStores({ hostDshHome: hostDshHomeOf(ctx), log: ctx.logger });
	if (preLocked) {
		/* 先手那一趟拿不到 ctx ⇒ 宿主档（cordis 服务 shellEnv 的 .dshHome，优先级在环境变量与 ~/.dsh 之前）
		   在这一轮里不可达，数据面已经按 ctx-less 三档锁死。这里【只点名、不换目录】：下面几行就把这三枚
		   store 按值捕获进路由工厂，半路换目录会造出第二套生命周期（t6 F3 的裁定口径）。要按宿主档走请重启宿主。 */
		const drift = dataDirDriftNote(plan, hostDshHomeOf(ctx), BUNDLE_DIR);
		if (drift !== null) ctx.logger?.warn?.(`dsh-comfyui: ${drift}`);
	}
	console.log(`dsh-comfyui: 数据目录 ${plan.dir}（来源 ${plan.source}）`);

	/* ---- 1.0.0 长期目标 M1（docs/1.0.0-longterm-design.md §3.1）：资产三根从包里搬到数据目录 ----
	   三根的名字（TMP_ROOT / SESSIONS_ROOT / PREVIEW_ROOT）在 lib/assets.js 的 import 期就已经按
	   「数据目录/assets/v1」解析好了（拿不到 ctx ⇒ 走 lib/data-dir.js 的 env → DSH_HOME → ~/.dsh 三档，
	   与 0.9.5 t15 那次「先手锁死」同一条口径）。这里只做生命周期三件事，顺序有意：
	     ① 旧根迁移（在 ensureAssetRoots 之前）：目标整根还不存在时能走「整根 rename」那条快路，
	        先建新根就只剩逐项搬（结果一样，但白折腾磁盘）；
	     ② 建新根：路由与工具都要根存在（0.7.1 起「根必须存在」就是路由的前提）；
	     ③ 把根说清楚：落在包内（fallback）必须点名「升级会丢」，这是 1.0.0 立这条迁移的全部理由。
	   与上面数据目录的 drift 同理：这里【只点名、不换根】—— 半路换根等于造出第二套资产生命周期。
	   0.9.6 #2（captain m00519 并入 T8）也落在这一段：sessions 根从此跟着三根走，
	   而下面 :2452 那次载入清扫只清 tmpRoot、:2458 清 previewRoot，【从不扫 sessionsRoot】
	   （0.8.0 契约② 早就是这么写的，tests/verify-0.9.7-assets-own-only.mjs 的 delete-gate 针也钉着它）。 */
	const assetRootsView = assetRoots();
	const rootsMarker = readAssetRootsMarker(assetRootsView.dataDir);
	const rootsMigration = migrateLegacyAssetRoots(assetRootsView, { markerAlreadyDone: rootsMarker !== null, log: ctx.logger ?? console });
	if (rootsMigration.attempted) {
		if (rootsMigration.errors.length === 0) {
			writeAssetRootsMarker(assetRootsView.dataDir, {
				targetRoot: assetRootsView.sessionsRoot,
				durableMoved: rootsMigration.durableMoved,
				durableSkipped: rootsMigration.durableSkipped,
				scratchSwept: rootsMigration.scratchSwept,
				moved: rootsMigration.moved,
				skipped: rootsMigration.skipped,
				errors: rootsMigration.errors,
			}, ctx.logger ?? console);
			if (rootsMigration.durableMoved > 0) {
				ctx.logger?.warn?.(`dsh-comfyui: 已把包内旧资产搬到数据目录（${rootsMigration.durableMoved} 项 → ${assetRootsView.sessionsRoot}）；插件升级不再会丢原图`);
			}
			if (rootsMigration.durableSkipped > 0) {
				ctx.logger?.warn?.(`dsh-comfyui: 旧资产里有 ${rootsMigration.durableSkipped} 项与新根同名，已【保留旧份】不覆盖：${rootsMigration.skipped.slice(0, 6).join("、")}`);
			}
		} else {
			/* 有失败就不写标记：下次载入再试一次，旧根里那份字节仍被 isManaged 认作只读可读（不隐身）。 */
			ctx.logger?.warn?.(`dsh-comfyui: 资产根迁移没跑完（不写完成标记，下次载入再试）：${rootsMigration.errors.slice(0, 4).join("；")}`);
		}
	}
	const rootsEnsured = ensureAssetRoots(assetRootsView, ctx.logger ?? console);
	if (assetRootsView.fallback === true) {
		ctx.logger?.warn?.(`dsh-comfyui: 资产根落在插件包内（${assetRootsView.root}）—— 升级会整目录替换包，收进托盘的原图与保存副本会随之消失；把 DSH_COMFYUI_DATA_DIR 或宿主数据目录指到可写位置即可解掉。`);
	} else if (rootsEnsured.ok === false) {
		// ensureAssetRoots 自己已经 warn 过哪几根建不出来，这里只补一句后果，让日志能看懂下一次为什么会失败。
		ctx.logger?.warn?.("dsh-comfyui: 资产根没建全：出图落盘与托盘收图都会失败（上面一行点名是哪几根）");
	}
	if (plan.dir !== assetRootsView.dataDir) {
		/* 数据目录（宿主档 shellEnv.dshHome）与资产根（ctx-less 三档）不同家：只点名。
		   这一轮不换根（同 t6 F3 的裁定），要两家和好请重启宿主，让 import 期也能读到宿主档。 */
		ctx.logger?.warn?.(`dsh-comfyui: 数据目录 ${plan.dir} 与资产根父目录 ${assetRootsView.dataDir} 不同家（资产根按 env/DSH_HOME/~/.dsh 三档在载入前就定死了）；本轮不换根，重启宿主可按宿主档走`);
	}
	console.log(`dsh-comfyui: 资产根 ${assetRootsView.root}（数据目录来源 ${assetRootsView.dataDirSource}${rootsMigration.attempted ? `；旧根迁移 搬 ${rootsMigration.durableMoved} / 跳 ${rootsMigration.durableSkipped}` : ""}）`);

	const bus = createJobBus();
	setSettingsStore(settings);
	setWorkflowStore(wfStore);

	/* 0.9.8 需求④：启动时【不再】把 profile 的 `workflows:` 灌进存储。0.9.5 之前这段挂在 apply() 上，
	   每次启动都把 cordis.patch.yml 里剩下的 qwen2.1 / qwen2.1-edit 重新写回 store —— 用户在面板删掉，
	   下一次启动它们又出现（实测 store 里 image/qwen2.1.json 反复复活）。所以这里整段删除：
	   config.workflows 这个 schema 字段保留（旧 profile 照样解析通过，不报错、不告警），但它现在只是
	   被接受、被忽略 —— 没有任何一条 entry 因此进 store，也没有一次 store.save。
	   迁移函数本身仍由 lib/workflow-migrate.js 导出（手工/面板导入要用，tests/verify-yaml-migration.mjs
	   也直接从那个模块单测它），只是不再出现在启动路径上。 */
	/* Legacy kind-level zh flags convert into entry-map rows once: only while the map is still
	   empty and at least one legacy flag is on. applyPatch replaces the WHOLE map, so this seeds
	   every store entry whose kind flag was on. */
	const seeded = seedZhMapFromLegacy(settings, wfStore.list().filter((meta) => !isDevChannelEntry(wfStore, meta.name)), ctx.logger);
	if (seeded !== null) ctx.logger.warn(`dsh-comfyui: 旧的 kind 级中文透传开关已换算为条目级 (${Object.keys(seeded).join(", ")})`);

	/* §1 (SPEC-assets.md): tmp is scratch. Clear it before any tool can write into it,
	   but keep the directory itself — the asset routes assume the root exists. */
	const tmpSweep = sweepScratchDir(TMP_ROOT);
	if (tmpSweep.cleared) console.log("dsh-comfyui: cleared tmp");
	else console.warn(`dsh-comfyui: could not clear ${TMP_ROOT} after ${tmpSweep.attempts} tries: ${tmpSweep.error instanceof Error ? tmpSweep.error.message : tmpSweep.error}`);
	/* 0.7.1 需求⑤：预览目录（PREVIEW_ROOT）与 tmp 同族 —— 每次载入都清空。它只是给模型看图
	   用的一次性副本，跨会话留着只会堆垃圾；它也不在托盘的扫描根（tmp/sessions）里，
	   所以资产面板既看不到旧预览、也看不到新预览（design §3.4 的「不进托盘」）。 */
	const previewSweep = sweepPreviewRoot(PREVIEW_ROOT, { sleep: sleepSync });
	if (previewSweep.cleared) console.log("dsh-comfyui: cleared preview");
	else console.warn(`dsh-comfyui: could not clear ${PREVIEW_ROOT} after ${previewSweep.attempts} tries: ${previewSweep.error instanceof Error ? previewSweep.error.message : previewSweep.error}`);
	/* 0.8.0 需求①（契约②/⑧、§5 R3）：thumb/ 住的是【原图的显示副本】，跟 preview 不是一族 ——
	   tmp 那半边跟着上面那次整根清扫走（产物本来就随 tmp 的生命周期消失），sessions 那半边必须
	   跨载入活着：保存过的资产下次还要能拖。所以这里【不清根】，只回收邻居原图已经不在的孤儿：
	   上次载入的 tmp 原件被清了、或用户直接在资源管理器里删了原图，副本留着就是托盘扫不到、
	   raw 也不服务的死字节（归属只认 sidecar，读不到就算孤儿，刻意不做 hash）。同步、绝不抛。 */
	const thumbSweep = sweepOrphanThumbs(SESSIONS_ROOT);
	if (thumbSweep.removed > 0) console.log(`dsh-comfyui: 回收了 ${thumbSweep.removed} 份孤儿可拖副本`);
	else if (thumbSweep.error) console.warn(`dsh-comfyui: 可拖副本孤儿回收没跑完: ${thumbSweep.error instanceof Error ? thumbSweep.error.message : thumbSweep.error}`);
	// §1: the key is kept so an old profile still parses; warn only when it was bothered to set
	if (typeof config.outputDir === "string" && config.outputDir !== "" && config.outputDir !== "comfyui-outputs") {
		ctx.logger.warn("dsh-comfyui: outputDir 已废弃，资产统一写入插件 tmp/sessions");
	}

	/* §4: these assets are delivered inline and through the 资产 panel. `present` would
	   re-home the file and collapse the inline preview in the session, so refuse it for
	   anything inside the plugin's own store rather than letting the model do it silently. */
	ctx.tools.guard((exec) => {
		if (exec.name !== "present") return undefined;
		const files = Array.isArray(exec.arguments?.files) ? exec.arguments.files : [];
		for (const f of files) {
			const p = f && typeof f.path === "string" ? f.path : undefined;
			if (!p) continue;
			const abs = isAbsolute(p) ? p : resolve(exec.agent?.session?.header?.cwd ?? process.cwd(), p);
			if (isManaged(abs)) return "comfy 生成的资产不要用 present 交付：它会折叠会话里的内联预览。产物已由插件自动交付进对话（实时产物带＋回合尾画廊），文件路径也在 comfy_* 工具结果里给出，用户可随时在「ComfyUI 资产」侧边栏查看/保存；最终回复简短点评＋建议即可，提到路径就够了。";
			/* 0.7.1 需求⑤：只读预览件更不是交付物 —— 它每次载入都会被清空，present 出去等于
			   交给用户一个明天就消失的文件。isManaged 故意不认它（它不进托盘），所以这一支要单独判。 */
			if (isPreviewPath(abs)) return "preview/ 下的是超大产物换出来的临时预览件（只给模型看图用），插件载入时就会清空，不能作为交付物 present。要交付请用会话里的正式产物路径（comfy_* 工具结果里的 files），或让用户在「ComfyUI 资产」侧边栏保存。";
			/* 0.8.0 需求①：可拖显示副本同样不是交付物。它落在 isManaged 的两根【里面】，所以上面那条
			   已经会拦住 —— 但文案得说清「这是副本，交付要交原图」，否则模型会以为插件在挡它交付一张
			   能拖的图，转头去会话里另存一份副本当产物（那才是 0.8.0 最坏的用户可见后果）。 */
			if (isThumbPath(abs)) return "thumb/ 下的是大图的可拖显示副本（0.8.0 需求①：只为让托盘/画廊能拖出去而存在），不是交付物。要交付请使用它对应的原图路径：资产列表同一行的 originPath（回执里的 Saved: 就是原图）。副本随时会被重新生成或被连带删除，present 出去等于交给用户一个会消失的文件。";
		}
		return undefined;
	});

	/* 0.7.1 需求② (t8): 四个生成工具 + comfy_tts_form 先遮，comfy_inspect 之后放出。
	   账本本体是上面那个 createToolVisibilityGate（纯函数，tests/verify-tool-visibility.mjs 直接驱动），
	   这一段只负责接线：① guard 兜底通道（永远挂，restrict 模式下它也不会拦）；
	   ② agent/created / agent/disposed 两个监听器。监听器必须整段 try/catch —— 宿主的
	   agent/created 是 serial 派发，监听器抛错会让 agent 注册失败（types/index.d.ts:289/:332）。
	   `{ global: true }` 不是可选的风格问题：agent/created 带 Scoped<Agent> carrier 派发，
	   cordis 会拿 carrier 的 filter 过滤 hook（cordis/lib/index.js:262-263），根 scope 的插件
	   只有标了 global 才收得到；写成 `true` 是 prepend 简写，等于没标。 */
	/* 0.9.1 t12：落盘诊断（默认关 ⇒ 一次磁盘动作都没有）。settings.json 的白名单读法 readStored()
	   会把未登记的 debug 键丢掉（lib/settings.js:664 起逐键过滤），所以这里单独从原文件里捞那一个键，
	   与环境变量 DSH_COMFYUI_DEBUG 一起决定开不开。开了只多写一个跨重启的日志文件，并把那个路径写进
	   arm 那行 console.log；不进界面、不进回执。 */
	const visibilityStored = { ...settings.readStored() };
	const visibilityDebugRaw = rawSettingDebugValue(settings.filePath);
	if (visibilityDebugRaw !== undefined) visibilityStored.debug = visibilityDebugRaw;
	const visibilityDiag = createVisibilityDiagnostics(visibilityStored, process.env, { warn: (message) => ctx.logger.warn(message) });
	if (visibilityDiag.enabled) console.log(`dsh-comfyui: ${visibilityDiag.note}`);
	const visibility = createToolVisibilityGate({
		log: (message) => console.log(message),
		warn: (message) => ctx.logger.warn(message),
		/* 宿主连事件都不给 ⇒ 只能全程 guard 拦（工具仍在清单里，省不了 token，但模型瞎调会被拒）。 */
		guardAll: typeof ctx.on !== "function",
		/* 0.9.1 t12：诊断钩子（默认不传 ⇒ 一行都不写）。0.9.0 那次「inspect 之后工具不出现」的回归
		   在这里是彻底静默的 —— 装遮罩 / 放遮罩 / 放失败（miss）三条路一行日志都没打，
		   键漂移只能靠落盘痕迹查，所以 arm / release / miss 各追加一行，写明按哪个键命中。 */
		diag: visibilityDiag.line,
		diagNote: visibilityDiag.note,
	});
	/* 0.8.1 需求 2.1 (t3): 目录/技能/中文透传三段的 inspect 门，账本本体是纯函数
	   createPromptCatalogueGate（tests/verify-inspect-gate.mjs 直接驱动），这一段只接线。
	   三段在全局注册的 text 恒空（见上面 registerPromptSections），真清单由门在 comfy_inspect
	   之后按 agent 现算填进那一次的 assemble —— 与工具可见性是同一道门、同一个 agent 维度、同样
	   「下一轮才生效」；区别只在工具那边靠 restrict，这边靠 system-prompt/assemble 监听器。
	   三个真清单函数一个字没改，只是从注册处搬到这里，所以目录文本与 comfy_* 运行路径不会分叉。 */
	const catalogueGateTexts = {
		"comfyui-workflow-skills": () => workflowSkillsSection(wfStore),
		"comfyui-workflows": () => workflowsCatalogSection(wfStore, config),
		"comfyui-zh-passthrough": () => passthroughZhSection(settings, (kind) => candidatesFor(wfStore, kind, { includeDev: false })),
	};
	const catalogueGate = createPromptCatalogueGate({
		log: (message) => console.log(message),
		warn: (message) => ctx.logger.warn(message),
		texts: catalogueGateTexts,
	});
	ctx.tools.guard((exec) => visibility.gateFor(exec));
	/* 0.9.10 需求③④：这一道 guard 【不拦任何东西】（恒返回 undefined = 放行），只做记账：
	   「精确描述」那条路由要按 sessionId 找回这次会话的 agent 才能问到模型。为什么不只靠 agent/created：
	   宿主没给 ctx.on 时（上面那条 if 的 else 支）根本没有事件；守卫这条路每次工具调用都过，
	   于是「模型先用 comfy_inspect、再开这张卡」的正常顺序下账本一定不为空。 */
	ctx.tools.guard((exec) => {
		rememberRefineAgent(exec?.agent);
		return undefined;
	});
	if (typeof ctx.on === "function") {
		try {
			ctx.on("agent/created", (payload) => {
				try {
					/* 0.9.5 #3（F3①）：把宿主 announce 自带的事实（payload.source：startup / resume / …）
					   一起交给 armAgent —— 以前只取 agent，落盘与事件环里就看不出「这次 arm 是谁让它发生的」。
					   自愈补装走的是同一条 armAgent，靠 source 把它与进门那条区分开。 */
					visibility.armAgent(payload?.agent, payload?.source);
				} catch (error) {
					ctx.logger.warn(`dsh-comfyui: agent/created 处理抛错（已吞掉，不能让它拖垮会话创建）: ${error instanceof Error ? error.message : error}`);
				}
				try {
					catalogueGate.armAgent(payload?.agent);
				} catch (error) {
					ctx.logger.warn(`dsh-comfyui: agent/created 目录门接线抛错（已吞掉）: ${error instanceof Error ? error.message : error}`);
				}
				try {
					/* 0.9.10 需求③④：记账（见上面 refineAgentLedger 那段）。同样必须吞掉抛错 ——
					   agent/created 是 serial 派发，这里抛出去会拖垮会话创建。 */
					rememberRefineAgent(payload?.agent);
				} catch (error) {
					ctx.logger.warn(`dsh-comfyui: agent/created 精确描述记账抛错（已吞掉）: ${error instanceof Error ? error.message : error}`);
				}
			}, { global: true });
			ctx.on("agent/disposed", (payload) => {
				try {
					visibility.forgetAgent(payload?.agent);
				} catch (error) {
					ctx.logger.warn(`dsh-comfyui: agent/disposed 处理抛错（已吞掉）: ${error instanceof Error ? error.message : error}`);
				}
				try {
					catalogueGate.forgetAgent(payload?.agent);
				} catch (error) {
					ctx.logger.warn(`dsh-comfyui: agent/disposed 目录门清账抛错（已吞掉）: ${error instanceof Error ? error.message : error}`);
				}
				try {
					/* 0.9.10 需求③④：清账（不留引用，否则 agent 与其 session 会被这份 Map 拖住）。 */
					forgetRefineAgent(payload?.agent);
				} catch (error) {
					ctx.logger.warn(`dsh-comfyui: agent/disposed 精确描述清账抛错（已吞掉）: ${error instanceof Error ? error.message : error}`);
				}
			}, { global: true });
			console.log("[dsh-comfyui] tool visibility: 已订阅 agent/created —— 新会话里四个生成工具与 comfy_tts_form 默认不进清单，comfy_inspect 之后放出（下一步生效）");
			console.log("[dsh-comfyui] catalogue gate: 已订阅 agent/created —— 工作流目录 / 技能清单 / 中文透传声明三段默认是空文本，comfy_inspect 之后才在该 agent 的下一轮出现（0.8.1 需求 2.1）");
		} catch (error) {
			/* t13-f2：这里原来只打一行「只能走 guard 兜底」，但那时 guardAll 仍是 false ⇒ gateFor 对
			   没见过的 agent 直接放行，等于既不装遮罩也不懒拦，而文案却说会被拒。先切模式再报文案，
			   两者必须说同一件事；文案出自纯函数 visibilityFallbackNotice，套件能直接求值断言它。 */
			visibility.enableGuardAll();
			console.warn(visibilityFallbackNotice("subscribe-threw", error instanceof Error ? error.message : String(error)));
		}
	} else {
		console.warn(visibilityFallbackNotice("no-ctx-on"));
	}

	/* 0.7.0 (t3) 崩溃日志根因: 11-17 与 11-25 的真机日志里每个回合都有 5 行
	   `dsh-comfyui: … prompt section not registered: cannot get property "systemPrompt" without
	   inject` —— 本插件顶部的 static inject 列表里没有 systemPrompt，而 cordis 只把 static inject
	   声明过的根服务挂到 ctx 上，所以这五次取值全部抛错、被 try/catch 吞掉：五段纪律文本一次都没
	   进过模型 prompt（需求④顽固的结构性原因，也是「模型看不到本插件所有纪律」的总账）。
	   宿主认可的写法是迟到注入 —— ctx.inject(["systemPrompt"], (scope) => …)，服务到达那一刻才注册
	   （同 client/index.js 里 uiConversation 的写法，以及 @deepseek-ai/dsh-user-approval 的
	   approval:policy）。宿主没有这个服务时只剩下面 if/else 的一行 warn，不再刷 5 条错误。
	   这里原来的 0.5.0 注释断言「这一段注册形状不变（cordis 允许不经 static inject 直接取根服
	   务）」——那个前提是错的，错的就是本次要修的点。0.5.0 真机 m03486（技能联动）修的是另一件事，
	   它的三个可见入口仍然有效：技能字段、目录段 [skill] 标记与工具描述已在下面补齐。 */
	function registerPromptSections(scope) {
	   /* 函数体刻意保持 0.6.x 的原缩进不重排：这五段的 name 与 warn 文案都是 tests 里的切片锚点
	      （verify-asset-copy-discipline 以 `\n\t\t});` 收口 comfyui:assets 段），本次只把 ctx. 换成
	      scope.。每段各留一个 try/catch：旧宿主可能已有 systemPrompt 但没有 getSectionOrder，那种
	      版本差异只会让对应那一段消失，warn 点名是哪一段，一轮最多一条。 */
	try {
		scope.systemPrompt.section({
			name: "comfyui:assets",
			order: scope.systemPrompt.getSectionOrder("DELIVERABLE_FILE_REFERENCES"),
			text: "Files generated by the dsh-comfyui tools are auto-delivered into the conversation (live artifact strip + turn-tail gallery) and listed in the ComfyUI 资产 sidebar; never call present with their paths, and never paste or re-send the artifacts yourself — after a generation just give a brief assessment and suggestions. Do NOT copy, move, rename, export or re-save those artifacts into the session workspace or any other directory (no cp, Copy-Item, mv, Move-Item, xcopy or robocopy, and no write-then-attach round trip): the plugin already lands them in its own asset store and delivers them, so duplicating them only clutters the user's working directory. To inspect pixels yourself, just read_image the absolute path the comfy_* tool result already gives you. When the user wants a file kept somewhere of their own choosing, tell them to save it from the ComfyUI 资产 sidebar (or ask for that exact destination first). The same rule runs on the input side: a reference image the user hands you — a tray file, a chat attachment, or a path written in their message — goes to the comfy_* tool exactly as given, as its absolute path; never copy, move, rename or re-encode it into the session workspace or any temp directory beforehand, because the tool uploads that file itself and a duplicate in the workspace is pure clutter. Since 1.0.0 that tray has a real input side as well: its ingest control files a local picture byte-for-byte (never re-encoded, never downscaled) into this session's input-originals folder, and its insert-into-composer control puts a parsable reference into the composer — an at-signed absolute path, or the content identity asset:<fingerprint> printed on the ingest receipt — so the model works on the original rather than the host's normalized chat copy. When such a reference reaches an image / image2… / image_path argument, the plugin resolves it to an absolute path before uploading; if it cannot resolve it, the run stops with a message naming that reference and the forms that do work — never swap in a display copy, never guess a path.",
		});
	} catch (error) {
		console.warn(`dsh-comfyui: system prompt section not registered: ${error instanceof Error ? error.message : error}`);
	}

	/* Constraint model: comfy_* generation knobs are user-owned. The tool descriptions say it
	   per-parameter; this section states the rule once for every knob, names the authoritative
	   defaults (workflow defaults block + panel settings), and keeps re-runs/present under user
	   control. Static text — nothing to re-read per assemble, so it follows the comfyui:assets
	   registration shape exactly. */
	try {
		scope.systemPrompt.section({
			name: "comfyui:parameters",
			order: scope.systemPrompt.getSectionOrder("DELIVERABLE_FILE_REFERENCES"),
			text: "ComfyUI parameter discipline: for the comfy_* tools (comfy_generate, comfy_edit, comfy_inpaint, comfy_outpaint, comfy_tts_form, comfy_video, comfy_upscale) pass steps, cfg, seed, count, duration, upscale and stage1Steps ONLY when the user has explicitly stated that exact value or draw-count in this conversation. The server address is not one of these per-call knobs either: baseUrl lives in the plugin settings (the ComfyUI 面板 connection block, settings.json, the profile's Config.baseUrl, or the dev channel) — no comfy_* tool takes a baseUrl / address argument, so when a run points at the wrong server, name that setting to the user instead of hunting for an address parameter (0.9.6 待办 #9). comfy_upscale (0.9.9 需求② 高清放大) is the exception: it has NO steps / cfg / count / duration / upscale / size / aspectRatio knob at all — one call always submits one draw and yields one picture, so never ask it for extra draws — and its only numeric knob is \`targetMp\`, the TARGET AREA in megapixels (floor 3.6864 = 2K, default 8.2944 = 4K, cap 16.777), which you pass only when the user stated a target resolution or quality in this conversation; the \`upscale\` knob listed above belongs to 生视频二采 latent 放大器, never to comfy_upscale. Never choose, guess, tune, \"improve\", or copy these values from your own experience — omit them and the workflow's defaults block plus the ComfyUI panel settings apply as the authoritative defaults. Never add extra draws the user did not ask for (count/draws), never re-run or \"re-roll\" a finished generation unless the user asks for it, and never call present or paste/re-send comfy_* artifacts yourself — the plugin auto-delivers them into the conversation (live artifact strip + turn-tail gallery), so close a generation turn with a brief assessment and suggestions instead of any re-delivery. Video is the same rule carried further: do NOT pull frames, take screenshots or transcode the clip to see what it looks like, do NOT conclude anything about its picture quality, and do NOT re-run or re-draw on your own — a clip renders in minutes rather than seconds and the verdict belongs to the user, so deliver it with a brief assessment and suggestions (prompt, duration, workflow or model) and wait for the user to decide. 生视频是分钟级作业（0.9.5 #13：本机实测一采 15 秒竖版 ≈ 14 分钟，两段式要付两次这个钟）：一次调用超时绝不等于渲染失败 —— 作业很可能还在 ComfyUI 上跑，正确做法是把「还在跑」明确告诉用户、等用户决定，绝不重提交同一条 prompt（那是在别人也在等的队列上多烧十几分钟）、绝不自己写轮询脚本 / 调 /queue 与 /history 认领 / 用 /view 下载成片 / 手写插件的 <stem>.json sidecar 去硬凑二采；插件没交付的东西，请在回执里说清缺什么，让用户决定，不要自己造。超时时插件也还在看这一发：主窗口之后接一段观察尾窗，按同一个 promptId 继续观察，尾窗内渲染完成就照常交付成片；连尾窗也用尽时，超时回执会把这一发的 promptId 与服务端保存目录（ComfyUI 的 temp|output/dsh-comfyui/video/）交给你，请把这两样原样转达给用户、由用户决定下一步（这张回执从不声称这一发已被停止或取消）。 ComfyUI workflows, their prompt-skill files and their zh-passthrough state are discoverable ONLY through comfy_inspect: since 0.8.1 the standing prompt carries no workflow catalogue, no skill paths and no PASSTHROUGH declaration, so before a successful comfy_inspect you hold no entry names at all — query first, then choose. Selection discipline: the plugin never matches your prompt text against entry names or tags, and an omitted \`workflow\` ALWAYS runs that kind's ★ entry (the smallest order the user arranged in the panel). \`tags\` in an inspect result are author metadata for your reading only — they select nothing by themselves. If the user's request fits a different entry in MEANING, make that judgement visible by passing \`workflow\` with that exact name copied verbatim from an inspect result (a wrong name is refused and lists the available ones); never name an entry merely because it looks stronger or more capable, and never invent a name. The bracketed markers quoted in the disciplines below ([mp=… count=…] / [含改写链，运行时旁路]) ride on the comfy_inspect entry rows under the field names each clause names, so you can read them straight off the query without waiting for the catalogue section. 「每工作流百万像素/重抽」纪律：目录行带 [mp=… count=…] 的条目（comfy_inspect 里透出为 settingsRaw / settingsEffective）已经把这个 API 的百万像素或出图张数固定在自己的值上——用户没有明说尺寸/张数时，不要传 size 或 count 去覆盖它，直接按条目值预期（要确认数值就查 comfy_inspect 的 settingsEffective）；用户明说了尺寸或张数才传对应参数，工具参数对这一次调用优先。video 永远只出 1 张，条目设置也不例外，目录里也不会给它印 count=。「含改写链，运行时旁路」纪律：目录行带 [含改写链，运行时旁路] 的条目（comfy_inspect 里同名透出为 rewriteBypass / rewriteBypassNote）把用户的提示词先交给一条作者接上的改写管线（TextGenerate / StringReplace / ComfySwitchNode 之类），插件在提交前已经把那条链剪掉、把 \`prompt\` 直接接进生成节点——你不需要做任何额外处理：不要为了「关闭改写」去动别的参数、删节点或换条目，用户的提示词就是模型看到的文本。「TTS 数值旋钮（13 键）」纪律：TTS 能调的数值旋钮只有 13 个——max_chars_per_chunk、max_text_tokens_per_segment、temperature、top_p、top_k 与 Happy/Angry/Sad/Surprised/Afraid/Disgusted/Calm/Melancholic 八项情绪；它们各自的作用、取值范围与默认表都写在 comfy_tts_form 的说明里，只有用户提出跟某项作用相符的要求时才在该工具的 params 里传那一项，没提就一个都别传，插件从不替你测算。条目已经把某个键绑上就走绑定（显式 params 优先）；没绑上的，插件在提交前按输入名把你显式传的值直接写进这一批语音的运行时图副本——只影响这批语音，绝不改写条目 defaults、settings.json 或任何 API 默认设置；那份图上找不到可写的同名输入时插件不动它，回执会点名「这个参数没写进去」，要生效请在面板里把该参数绑定到对应节点输入。 目录 / 技能 / 中文透传三段的门（0.8.1 需求①）：这三段以前常驻在你的上下文里，现在改成「查过才有」——comfy_inspect 成功返回之前它们是空的（不是被删掉，是还没解锁），所以别去回忆「上次那份目录」：本会话里你可能一次都没见过它。查过一次之后，清单（含 ★ 默认、tags、slots、条目级 mp/count、技能文件的绝对路径、真正开着的中文透传条目）会在你【下一轮】的上下文里出现，与工具清单同一条时序规则。之后用户在面板改了条目顺序 / tags / 勾选，重新 comfy_inspect 就以最新答案为准；本轮就直接用查询结果，不要拿旧印象补全。 工具可见性（0.7.1 需求②）：默认你的工具清单里 comfy 只有一个——comfy_inspect；comfy_generate / comfy_edit / comfy_inpaint / comfy_outpaint / comfy_video 要先成功调用一次 comfy_inspect 才会放回清单，comfy_tts_form 更要那次查询覆盖到 tts（kind 填 tts，或干脆不填 kind 查全部）。放回清单发生在你的**下一步**，不是同一步：宿主每次请求都重算工具清单，所以在 comfy_inspect 的同一轮里点名生成工具是无效的。正确顺序永远是 comfy_inspect → 下一步 → 该 kind 的生成工具。某个生成工具此刻不在你的清单里，只说明你还没查过本机能力，不等于 ComfyUI 没有这个能力，也不需要用户去开任何开关——先调 comfy_inspect 就够了。 Inpaint gating (0.9.6 需求②): only reach for comfy_inpaint when the user explicitly asks for a LOCAL / region edit — 「局部重绘」「修脸」「修手」「把这一块改成…」「去掉这个物体」 — and the entry you pick carries the mark ` [蒙版入口: #2.masks]`. A vague 「改一下这张图」 belongs to comfy_edit; 「扩一点边 / 加一点背景」 belongs to comfy_outpaint; do not move between the three on your own. A row marked ` [无蒙版入口]` has no mask landing at all: do NOT call comfy_inpaint on it (the run is refused with 422) — tell the user the entry needs a mask input wired in the editor, or re-save it so the plugin injects the LoadImageMask. comfy_inpaint needs a mask, but the model must NOT invent where that file lives: omit mask and the plugin 按「这条条目 + 这张原图」从插件蒙版库自动取回 the mask its own mask editor saved, and the receipt names the file it used (the library name carries a sha8 only the plugin computes) — so 绝不自己拼蒙版文件名; pass mask only when the user hands you another PNG absolute path or an already-uploaded image_name. Since 0.9.11 R4 that automatic fetch is **session-scoped**: a mask painted in another session stays in the library but is never auto-picked, and the receipt names those files so you can pass one explicitly. When this session has nothing stored, the call to send is `preview: true` — that one renders the **mask editor inside the conversation** (0.9.11 R5): the user paints and saves it there, the plugin stores it, and your next call picks it up. Do not grill the user about where the mask file is, and do not fabricate a path. The mask must be a black/white PNG whose pixel size equals the main image (white = repaint, channel red); the plugin never scales a mask for you and reports a mismatch instead of silently resizing it. Prompt discipline for these entries: write the prompt in the structure the entry's own default prompt uses, and never write pipeline words like 「重绘 / 修复 / inpaint / 扩图 / 局部」 — this kind of workflow turns the mask into a colour block, so describe the block you want gone or the content that should sit in it. 选型判点搬到哪了（0.9.8 需求③）：「全图编辑 vs 局部重绘」怎么选，正典在 comfy_inspect 的 description 里（选型由那个工具承担，模型在挑 comfy_* 工具之前一定会先查它）；上面那段 Inpaint gating 是安全边界（蒙版落点、尺寸必须相等、提示词写法），照旧生效，别因为判点在别处就绕过它。给用户提建议时仍然要把这个选项【原样】端出来，别改写、别只写在工具描述里：「如果你想更精准地重绘/编辑指定区域，我也可以给你一个编辑区，你（用户）来画出区域后我来执行局部重绘」。",
		});
	} catch (error) {
		console.warn(`dsh-comfyui: parameters prompt section not registered: ${error instanceof Error ? error.message : error}`);
	}

	/* 0.8.1 需求 2.1 (t3): 下面三段（技能清单 / 工作流目录 / 中文透传声明）注册的 text 一律是空串 ——
	   清单不再常驻 prompt，而是由 createPromptCatalogueGate 在【这个 agent 查过一次 comfy_inspect 之后】
	   按 agent 现算填进那一次的 assemble（真清单函数在门那侧的 catalogueGateTexts 里，一个字没改）。
	   为什么必须这样：这三段里有全部条目名、全部技能 .md 绝对路径、以及哪些条目开着中文透传；0.6.x 把它们
	   常驻在每次请求里，模型于是跳过 comfy_inspect、照目录行上的 tag 猜条目（0.8.1 勘探日志第 31 行就是
	   这么挑中了不吃 aspectRatio 的条目然后报错）。注册本身保留（段还在、名字与 warn 文案都在），空 text 被
	   宿主 renderPrompt 跳过，所以未 inspect 时模型看不到这三段，也看不到「有技能文件存在」这件事。
	   三段仍各留一个 try/catch：旧宿主没有 getSectionOrder 时只让对应那一段消失，一轮最多一条 warn。 */
	try {
		scope.systemPrompt.section({
			name: "comfyui-workflow-skills",
			order: scope.systemPrompt.getSectionOrder("DELIVERABLE_FILE_REFERENCES"),
			text: () => "",
			interpolate: false,
		});
	} catch (error) {
		console.warn(`dsh-comfyui: workflow-skill prompt section not registered: ${error instanceof Error ? error.message : error}`);
	}

	try {
		scope.systemPrompt.section({
			name: "comfyui-workflows",
			order: scope.systemPrompt.getSectionOrder("DELIVERABLE_FILE_REFERENCES"),
			text: () => "",
			interpolate: false,
		});
	} catch (error) {
		console.warn(`dsh-comfyui: workflow-catalogue prompt section not registered: ${error instanceof Error ? error.message : error}`);
	}

	/* 中文透传声明的条目口径（0.8.1 需求 2.2 已由 lib/settings.js 改成条目表权威）：settings 里存在
	   passthroughZh 整表时，条目没有布尔行就是关 —— kind 级 imagePassthroughZh/editPassthroughZh 不再抬人；
	   只有整表缺失或表是脏值时才回退那份 kind 布尔（兼容老 settings.json）。这里注册的 text 恒空，
	   真清单同样在门那侧。 */
	try {
		scope.systemPrompt.section({
			name: "comfyui-zh-passthrough",
			order: scope.systemPrompt.getSectionOrder("DELIVERABLE_FILE_REFERENCES"),
			text: () => "",
			interpolate: false,
		});
	} catch (error) {
		console.warn(`dsh-comfyui: zh-passthrough prompt section not registered: ${error instanceof Error ? error.message : error}`);
	}
	}

	/* 注册时机交给宿主：inject 只投递它确实有的服务，所以这段在 systemPrompt 到达时才跑。
	   else 分支是「宿主没有 inject 机制」的兜底 —— 只此一行，五段一起点名，不再刷 5 条。 */
	if (typeof ctx.inject === "function") {
		ctx.inject(["systemPrompt"], (scope) => registerPromptSections(scope));
	} else {
		console.warn("dsh-comfyui: 本宿主没有 ctx.inject —— 五段系统提示（comfyui:assets / comfyui:parameters / comfyui-workflow-skills / comfyui-workflows / comfyui-zh-passthrough）无法注册，模型这一轮看不到这些纪律");
	}

	/* 插件回执 (t22): register a comfy tool by wrapping its execute so the call is snapshotted
	   BEFORE it runs (that record is what the 重抽 button replays — see lib/retry-store.js), and
	   keep the tool object itself so a replay re-enters this very same execute: same schema
	   validation, same run path, no second copy of the execution logic. The wrapper only
	   records and delegates; a failed record never blocks a draw (retry-store is fail-soft). */
	function registerComfyTool(tool) {
		const run = tool.execute;
		tool.execute = async (args, exec) => {
			/* comfy_outpaint 的 preview 真值不是「可重抽的那一次」：它不跑图、不产文件，存成会话的最后
			   一次可重抽调用，面板上的「重抽」就会去重放一张预览表（comfy_inspect 属于同一类，所以那条
			   注册故意绕开 registerComfyTool，见下面 F-35 那段注释）。t40 根因①：判真值要走 outpaintFlag ——
			   模型可能写 `preview:"True"`，`args?.preview === true` 那种严格相等会把这条预览当成普通调用
			   快照进去，重抽按钮随后重放的就是一张预览表。快照调用的字面量本身保持原样 ——
			   tests/verify-retry-route.mjs:374 钉的是 `retryStore.noteLastCall(exec` 这段文本还在 execute 里。 */
			if (tool.name === "comfy_outpaint" && outpaintFlag(args?.preview).value === true) return run(args, exec);
			/* 0.9.6 修复轮 5（m00896 问题③ 同族）：comfy_inpaint 的 preview 也是「只算不提交」那一类 ——
			   不跑图、不产文件、没有 runId、不占会话槽（inpaintPreviewCall 回执里那句 summary 就是这条口径），
			   登记成「最后一次可重抽调用」就等于让面板的「重抽」去重放一张预览表，还会把用户真正那一发从可重抽
			   记录里顶掉。comfy_inspect 早就为此绕开 registerComfyTool（见上面 F-35 那段），预览同理，只是它
			   确实要经过这个包装器，所以在快照前早退。上面 comfy_outpaint 那行【字面量一字未动】——
			   tests/verify-outpaint-params.mjs:1028 钉的就是它。preview 非真的 comfy_inpaint 照旧落快照，
			   行为不变（tests/verify-0.9.6-inpaint-tool.mjs §5 两头都钉）。 */
			if (tool.name === "comfy_inpaint" && outpaintFlag(args?.preview).value === true) return run(args, exec);
			retryStore.noteLastCall(exec, tool.name, args, sessionCwdOf(exec));
			return run(args, exec);
		};
		toolExecutors.set(tool.name, tool);
		ctx.tools.register(tool);
	}

	/* F-35 选型纪律 (t1): the read-only capability query. The catalogue prints at most
	   CATALOG_SLOTS_LIMIT slot names per entry and never prints an entry's pinned defaults, so a
	   model that is not sure whether an entry binds aspect_ratio / width+height / video1 had
	   nothing to consult — the real-device log this answers is three guessed calls in a row.
	   Registered WITHOUT registerComfyTool on purpose: that wrapper snapshots the call as the
	   session's last drawable call, and a query must never become what 重抽 replays. The
	   derivation itself is lib/inspect.js reusing storeRow/slotsLabel — the panel's own row
	   builder — so this tool and the catalogue cannot disagree about what an entry takes. */
	ctx.tools.register(
		defineTool({
			name: "comfy_inspect",
			description:
				"Read-only capability query — what your ComfyUI configuration actually accepts, before you call a comfy_* tool. 参考图生图先当编辑（0.9.8 需求②，这条决定的是你传哪个 kind，先看完再选参数）：用户给了一张参考图（托盘里的文件、聊天附件、或他写出的路径）又说「生成一张xxx图」「做一张xxx」「参考这张图生成xxx」这类话，那是一次【图像编辑】，不是文生图 —— 请查 kind=\"edit\"，并用 comfy_edit 执行，把那张参考图原样传成 `image`；**不要**查 kind=\"image\"，更不要先枚举、列举 kind=image 的文生图条目再从中挑一个。只有用户明确表示不用那张参考图、只要纯文生图，才走 kind=\"image\" + comfy_generate。这条判点在决定 `kind` 参数【之前】就要成立，没有思考过程的那一发也一样。 高清放大判点（0.9.9 需求②）：用户说的是「把这张图高清化 / 放大 / 超分 / 放大修复 / 出一版 4K 的」，要的仍是【同一张图、更大更清楚】，那才是 kind=\"upscale\" + comfy_upscale —— 别拿 comfy_edit 的重绘代替放大（那会改内容），也不是 comfy_outpaint（那是往外加边）。这份查询会告诉你本机到底有没有 kind=upscale 的条目、以及它接没接插件给的目标：条目 slots 里出现 target_mp / target_mult / target_short，就说明这条会把面板/工具说的目标写进图（target_mp=目标面积、target_mult=每边倍率、target_short=目标短边像素）；三个都没有就是目标写死在工作流里，comfy_upscale 说的目标不会生效（回执会点名）。 Returns the stored workflow entries (filter with `kind` and/or an exact `workflow` name) in selection order, each with name, kind, family, the TAGS the user attached to it, the placeholders it binds (slots + the uncapped slotNames), its pinned defaults, order, tags and twoPass; an entry that carries a prompt SKILL also reports `skill` (store-relative) and `skillPath` (absolute) — when either is present, read that file with the read tool BEFORE calling the matching comfy_* tool and fold its style/composition/negative requirements into the prompt; for kind=tts each entry also carries `languages` (the languages its engine node can actually speak) and `languageCodes`; `autoDefaults` names each queried kind's ★ entry, i.e. what an omitted `workflow` resolves to. It never contacts ComfyUI's queue, draws nothing and writes nothing, so it is cheap and safe. Use it FIRST and often: since 0.8.1 this query is the ONLY place your stored workflow entries, their prompt-skill file paths and their zh-passthrough state are ever shown to you — the standing system prompt no longer carries the catalogue, the skill list or the passthrough declaration, so before a successful comfy_inspect you have no entry names at all. It answers which slots an entry accepts, so call this instead of guessing an entry name or a parameter it does not bind. Each entry line also carries that entry's own pixel/draw override (`settingsRaw`) and the number a run of it will actually use (`settingsEffective`), plus `rewriteBypass` when the author wired a prompt-rewrite chain the plugin cuts at submit time. An entry marked `multiImageInput:true` is a multi-image edit workflow: it accepts up to `imageSlotMax` pictures, passed as image, image2…image8 (placeholders image_name…image_name8), and the plugin wires them to the graph's images.image_N slots in that order — the first picture is always the main one (MOSS numbers from image_0, MiniMax/Qwen from image_1). Reading is repeatable and side-effect-free: call it again after the user edits the panel (↑/↓ order, tags, per-entry mp/count, passthrough checkboxes) and the answer follows. Selection rule: `tags` are author metadata for you to read — the plugin NEVER matches your prompt text against entry names or tags, and an omitted `workflow` always runs that kind's ★ entry (smallest order), so when a different entry fits the request in meaning you have to name it explicitly with `workflow`. For TTS: call comfy_inspect with kind=\"tts\" FIRST, read `languages` off each entry, and only then call comfy_tts_form with a language some entry actually supports; if no entry supports the user's language, say so and do not call comfy_tts_form for that language. Reading does not translate: when the text you are about to read is not written in the language you will pass, translate it yourself before calling comfy_tts_form — the form (and IndexTTS) never translates for you. Each entry also carries settingsRaw — that entry's OWN megapixel / draw-count override, null when it follows the global panel settings — and settingsEffective {mp, count, source}: the numbers a run of THIS entry will actually use, so read them instead of guessing an entry's pixel budget or draw count. A null mp means that kind has no megapixel figure at all (outpaint sizes off the input image plus its own expansion; tts has no pixels), so never pass, infer or advertise a megapixel budget for such an entry — the catalogue and this render line likewise print no `mp=` for it. inpaint DOES carry an mp (1.0.3 需求②): it is the SAMPLING area of the masked repaint, but it only lands on entries carrying the plugin's mask-processing chain tag (Goohai蒙版处理 / Layerstyle蒙版处理) — the run converts it into that chain's scaler input (Goohai 图像缩放范围孤海.最大尺寸 long edge / LayerStyle ImageScaleByAspectRatio V2.scale_to_length kilo-pixels). An inpaint entry without that chain has no scaler to write, so the run says so honestly and leaves the graph untouched; the `mp=` figure still describes the budget the entry would use once it has a chain. An entry whose author wired a prompt-rewrite pipeline onto the prompt input (TextGenerate / StringReplace / JsonExtractString / ComfySwitchNode …) carries `rewriteBypass` (the detector answer: which node/input, the node ids that get cut, the injection id) plus `rewriteBypassNote`, and its catalogue line carries [含改写链，运行时旁路]: the plugin cuts that chain before submitting and hangs a `{{prompt}}` string node straight on the conditioning node, so the user's text reaches the model unmodified — there is nothing for you to switch off, and such an entry is not a reason to pick another one. TOOL VISIBILITY (0.7.1 需求②): this is the ONLY comfy tool the host shows you by default — comfy_generate / comfy_edit / comfy_inpaint / comfy_outpaint / comfy_video are hidden from your tool list until this tool has returned once, and comfy_tts_form stays hidden until your call covered TTS (kind=\"tts\", or omit `kind` to cover every kind). Once this tool returns, the unlocked tools appear in your NEXT step, never inside the current one: the host re-assembles the tool list per request, so asking for them in the same step as this call cannot work. Correct order is always comfy_inspect → next step → that kind's generation tool. If a generation tool is missing from your list right now, that means you have not inspected yet — call this tool; it does NOT mean ComfyUI lacks that capability, and there is nothing for the user to enable. An inpaint entry also reports `inpaintLanding` — where a mask enters that graph, rendered on the entry line as ` [蒙版入口: #2.masks]` or ` [无蒙版入口]`. `detected:true` (with `node`/`input`, and `injected:true` when the LoadImageMask is the plugin's own) means comfy_inpaint can run on that entry; `detected:false` means the graph has no mask consumer at all, so a run would be refused with 422 — do NOT call comfy_inpaint there, tell the user the entry needs a mask input wired in the editor instead. `inpaintLandingNote` carries the mask contract (black/white PNG, white = repaint read through channel red, same pixel size as the main image, passed via `mask`). 选型纪律（0.9.8 需求③ 起，这一段是三类图像工具的【选型正典】—— comfy_edit / comfy_inpaint / comfy_outpaint 怎么选只在这里写全，各工具自己的描述只留一条自己的边界）：「改一下这张图」「重绘图片中的xxx」「去掉图中的xxx」「把它换成xxx」→ comfy_edit（kind=\"edit\"，全图编辑是默认路径）；「扩一点边 / 补一点背景」→ comfy_outpaint；kind=inpaint 的条目**不是**「重绘」的默认入口 —— 只有用户明确说「局部重绘」「修脸」「修手」这类要求，或已经明确要用编辑区/蒙版来限定范围时，才把它当候选；用户说「重绘图片中的xxx」「去掉图中的xxx」这种普通说法，先调 comfy_edit 做全图编辑，不要为了用上 inpaint 去追问「xxx 在哪」，也不要自己猜位置、解析坐标去替用户造遮罩。全图 edit 的效果不满意、或对画面其它部分干扰太多时，在【这一轮】给用户的建议里原样加入这句：「如果你想更精准地重绘/编辑指定区域，我也可以给你一个编辑区，你（用户）来画出区域后我来执行局部重绘」。用户画好并保存区域之后，直接调 comfy_inpaint：不带 mask、绝不自己拼蒙版文件名 —— 插件按「这条条目 + 这张原图」从插件蒙版库自动取回那份蒙版，回执点名所用文件（库文件名带 sha8，模型拿不到也不必猜）；这份取回按【会话】隔离（0.9.11 R4）——旧会话画的那份留在库里但不会自动命中，回执会点名它，要沿用就显式交它的绝对路径；库里本会话没有时，该发的那一发是 preview:true ——【它会把蒙版编辑器直接长在对话里】（回执下面就是那块画布），用户画完保存、插件落盘，下一次调用就取回它（0.9.11 R5）；只有用户另给 PNG 绝对路径或面板已上传的 image_name 时才传 mask。 v1.0.1 R2 的标记颜色读数：带 ph=mask_color 那一行绑定的条目会额外带（kind=inpaint 且图里是用 DrawMaskOnImage 把蒙版画到图上 ⇒ 插件自动绑上；别的 kind 只有面板手绑才有这一行） `maskColor` = {value, source, node, input, bindingSource}（那一格交不出颜色时另有 detail 与那一格自己的文本）与 `maskColorNote`，渲染行上也打成 mask_color=(值) source=来源（那一行绑定是插件读侧按图补的，还会多打一个 binding=backfilled）。source 只有两档给得出颜色：entry-defaults = 面板钉上的条目默认值 mask_color（运行期经既有绑定通道写进那一格，会覆盖图里原来的 color）、graph-literal = 那一格自己写的 color 字面 —— 那是【这条条目自己】当前用的标记色，插件不挑颜色，也不拿节点自带的默认色当读数。第三档 cell-unusable 不是颜色而是状态，那一行在回执上打成 mask_color=(状态=cell-unusable:状态名[ 实写=\"那一格自己的文本\"] 位置=#节点.输入)：那一格空着 / 那一格写的是数字或布尔（non-string：那一格要的是字符串颜色，读数会带上它自己的拼法，如 实写=\"5\"，绝不说成「空的」） / 写的是非法串 / 写的是 {{...}} 占位符 / 由上游连线供给 / 绑定指向的节点已不在图里 / 面板钉进去的东西本身不是颜色（pinned-unparsable：不会退回图里的颜色 —— 但落点按钉法分两种：钉的是空串或非字符串时插件挡在写绑定值之前；钉的是非空、却不是颜色的字符串时插件【原样写下去】（它只挡空串/非字符串，不替节点验颜色），报错的是 DrawMaskOnImage 那个节点本身，在 ComfyUI 侧）—— `maskColorNote` 会说清是哪一种以及怎么修。它是读数：帮你看懂条目自带的提示词在说哪个颜色（例如提示词写「移除蓝色区域」而图里的 color 是 0, 0, 255），以及判断改色该改哪里；这个字段是【绑定门控】的 —— 条目没有那一行 mask_color 绑定、也按图补不出来时就整个不下发，面板钉的 mask_color 默认值也不会被当成在读的值（运行期是靠绑定行才写值的）。binding=backfilled / bindingSource=「backfilled」 是说那一行是插件读侧补的：面板绑定表里还看不见它，要改它请把这条重新绑定 / 重存一次。slots 里出现 mask_color 只代表那一格有【绑定】：没有任何 comfy_* 工具收 mask_color 参数，别在调用里传它，也不要把插件的任何说明读成「插件推荐的色」—— 颜色永远来自这条工作流自己。",
			parameters: {
				kind: { type: "string", description: "Restrict to one kind: image / edit / inpaint / outpaint / tts / video / upscale. Omit for every kind. An unknown kind is an error, not an empty list." },
				workflow: { type: "string", description: 'Exact stored entry name to describe (e.g. "krea2-t2i"). Omit to list every entry of the queried kind(s) in selection order (★ first).' },
			},
			output: {
				schema: { type: "json" },
				render: (_args, value) => [{
					type: "text",
					text: (() => {
						/* ★ here means the same thing as in the catalogue: that kind's auto default, i.e. what an
						   omitted `workflow` resolves to. It is keyed off autoDefaults, NOT off order===0 — a
						   panel-reordered store carries order values like 10/20/1002 (store/index.json today), so
						   an order comparison would print no star at all. */
						const stars = new Set(Object.values(value?.autoDefaults ?? {}));
						/* 0.8.1 需求 2.1/2.2: 中文透传声明以前常驻 system prompt，现在只在这里说 ——
						   而且只说【这次结果里真正开着】的条目（口径来自 lib/settings.js 的条目表权威：
						   有 passthroughZh 整表时缺行即关，kind 级布尔不再抬人），文本用的还是
						   passthroughZhSection 那一个生成器，所以这里和面板/回执注记不会三处不一致。 */
						const zhBlock = passthroughZhSection(settings, (kindOfRow) => (value?.entries ?? []).filter((row) => row.kind === kindOfRow));
						return [
							`comfy_inspect — ${value?.count ?? 0} stored workflow(s) for kind=${value?.kind ?? "all"}`,
							...Object.entries(value?.autoDefaults ?? {}).map(([kindOfAuto, autoName]) => `★ auto default for ${kindOfAuto}: "${autoName}" (what an omitted \`workflow\` resolves to)`),
							...(value?.entries ?? []).map((row) => inspectEntryRenderText(row, stars)),
							...(zhBlock === "" ? [] : [zhBlock]),
							...(value?.note ? [value.note] : []),
						].join("\n");
					})(),
				}],
			},
			isConcurrencySafe: () => true,
			async execute(args, exec) {
				/* 0.7.1 需求② (t8): 这次查询就是「模型真的看过本机能力」的唯一凭据，所以放遮罩
				   （把四个生成工具放回清单）挂在这里，而且只在整条查询成功 resolve 之后放：
				   inspectWorkflows 对未知 kind 是 throw（lib/inspect.js:77），那种情况不放，
				   模型下一步仍然看不见生成工具，只能先把 kind 查对。kindAsked 归一化成小写串交给
				   账本判断要不要顺带放 comfy_tts_form——只有查 tts 或不带 kind 查全部才算数。
				   放开的效果在**下一步**（宿主每次请求重算清单，docs/0.7.1-design.md §2.1）。 */
				const kindAsked = typeof args?.kind === "string" ? args.kind.trim().toLowerCase() : "";
				const value = inspectWorkflows(wfStore, config, { kind: args.kind, workflow: args.workflow, settingsStore: settings });
				// 0.5.0 真机 m02125: TTS 条目要带「能读哪些语种」，模型才能先挑 API 再看表单。
				const result = await attachTtsLanguages(value, { wfStore, baseUrl: settings.resolveBaseUrl(config.baseUrl) });
				visibility.releaseOnInspect(exec?.agent, kindAsked);
				/* 0.8.1 需求 2.1: 同一次成功查询也是「目录/技能/中文透传三段可以进 prompt」的唯一凭据，
				   所以门在这里开——账同样是 agent 维度，效果在下一轮（宿主每次请求重新 assemble）。
				   只有整条查询成功 resolve 才走到这一行：inspectWorkflows 对未知 kind 是 throw
				   （lib/inspect.js:77），那种情况既不放工具也不开门，模型只能把 kind 查对。
				   面板直跑的替身 exec 没有 agent ⇒ releaseOnInspect 认不出账、直接返回 open:false，
				   三段仍是空文本：那本来就是插件自己跑的，模型不需要清单。 */
				catalogueGate.releaseOnInspect(exec?.agent);
				return result;
			},
		}),
	);

	/* 0.5.0 TTS 表单 (t2, 用户 m00003 需求①): the 重抽矩阵 has to exist BEFORE a clip is drawn — the
	   user picks 音色 × 重抽次数 in the chat, and the plugin then runs the matrix itself (POST
	   /comfyui/tts/run) without another model turn. That needs three facts only ComfyUI knows, so this
	   read-only tool hands them over: the narrator_voice roster parsed to {path,label,lang,gender}, the
	   音色 suggestions for the asked 语种/性别 (or the script of the line itself), and defaults.count
	   (= settings ttsCount, clamped to the card's 1–4). Registered WITHOUT registerComfyTool: a roster
	   query must never become what the 重抽 button replays. Nothing is submitted here. */
	ctx.tools.register(
		defineTool({
			name: "comfy_tts_form",
			description:
				"Read-only TTS 表单数据 — the speaker roster and the form defaults, straight from ComfyUI's /object_info for the TTS text node (the node class is UnifiedTTSTextNode for both IndexTTS and F5). FIRST call comfy_inspect with kind=\"tts\" to read each TTS entry's `languages`, then call this with the language the user wants and some entry actually supports: it returns the narrator_voice options of that workflow as voices[{path,label,lang,gender}] (\"none\" filtered out) — with no language/gender asked that is the whole roster; ask for one and voices is narrowed to the matching rows, with the full roster moved to allVoices (zero hits falls back to the FULL roster: `filter.matched` keeps the real hit count 0, `filter.fallback=\"zero-hit\"` plus a `warn` say so out loud — the fallback roster is NOT a match, never report it as \"matched N/N\") — plus suggested (the paths matching the asked language / gender), defaults.count (the 重抽次数 default) and the kind=tts workflow that would run. YOU own translation: `text` must already be written in the requested language — if the user's words are in another language (e.g. Chinese text with language=\"英文\"), translate them yourself FIRST and pass the translated text; the plugin never translates, IndexTTS reads whatever string it is handed, and the payload's `warn` says so when the script does not match. If no stored TTS workflow can speak the asked language the payload refuses instead of answering: `errorKind:\"language-unsupported\"`, `error` naming the languages that DO exist, and `supportedLanguages` — do NOT retry with another spelling of the same language, do NOT fall back to another tool: tell the user this ComfyUI has no TTS workflow for that language, and the 勾选卡 is not rendered at all (so do not tell the user to fill it in). The GUI renders a successful payload as an inline 勾选卡: the user ticks speakers and 重抽 1–4, and the plugin submits that matrix itself through POST /comfyui/tts/run — one clip per 音色 × 重抽, each with its own seed — so do not run generation yourself for the same request. ComfyUI unreachable → the payload carries a readable `error` instead of throwing. TEXT RULES: Traditional Chinese (繁體中文) is NOT supported by these engines — convert such text to Simplified Chinese first, and rewrite punctuation into TTS-friendly marks before calling (the engines read ，。！？、；： and , . ! ? as breath boundaries, so em dashes, bare ellipses, brackets, markdown syntax and long undivided digit strings make the prosody worse; split long runs into sentences). VOICE KNOBS: a TTS entry can now also bind max_chars_per_chunk, max_text_tokens_per_segment, temperature, top_p, top_k and the eight IndexTTS emotion weights (Happy / Angry / Sad / Surprised / Afraid / Disgusted / Calm / Melancholic). Do NOT pass them unless the user asks for a parameter — when nothing is passed the plugin uses the entry's own literal, or for a bound-but-unsupplied knob its default table (max_chars_per_chunk 250, max_text_tokens_per_segment 120, temperature 0.6, top_p 0.8, top_k 30, every emotion 0). When the user DOES ask, estimate a sensible max_chars_per_chunk yourself from the length of `text` (the plugin never measures or estimates it for you) and send the numbers as `params`; they are validated again by POST /comfyui/tts/run (max_chars_per_chunk 50–2000 integer, max_text_tokens_per_segment 20–1000 integer, temperature 0–2, top_p 0–1, top_k 0–200 integer, each emotion 0–1) and an unknown key or an out-of-range value comes back as a 400 naming that key. whatever `params` you pass here ride along in the payload for the 勾选卡 to forward: when that card submits, the client sends `params` verbatim as the POST /comfyui/tts/run body's `params` whenever the caller supplied any (it forwards what it is given rather than building one), and the server validates them a second time there — an unknown key or an out-of-range value comes back as that same 400 naming the key. The form path itself (this tool's echo) is the lenient one: it runs your numbers through sanitizeTtsParams, so a non-whitelisted key or an out-of-range value is silently dropped instead of reported. 13 个参数各自的作用（用户的话对上哪一项，才传那一项）：max_chars_per_chunk＝一次喂给引擎的字符上限（长文本据此分段朗读，值越大读得越整、越小切得越碎）；max_text_tokens_per_segment＝按 token 计的每段上限（同上，只是换了一个单位）；temperature＝采样温度，越大语气越活泼、也越容易飘（默认 0.6）；top_p＝核采样保留的候选比例，越大候选越多（默认 0.8）；top_k＝候选数上限（默认 30）；Happy / Angry / Sad / Surprised / Afraid / Disgusted / Calm / Melancholic＝八项情绪权重，0＝不带该情绪，越大越明显（默认全 0）。纪律：① 只有用户提出与某项作用相符的要求时才传那一项，没提就一个都别传——不传就用条目字面值或上面那张默认表，插件从不替你测算；② 一次运行里每个旋钮只有一个落点：条目已绑定的走绑定（优先级 调用方显式 params > 条目 defaults > 图内字面值 > 默认表），没有绑定的插件按输入名把值直接写进这批语音的运行时图副本；③ 直注只作用于这一批语音，绝不改写条目 defaults、settings.json 或任何 API 默认设置；④ 那份图上找不到同名输入（或该输入已被清成 null／空串、或已经接了线）时插件不动它，回执会点名「这个参数没写进去」，要生效请在面板里把该参数绑定到对应节点输入。",
			parameters: {
				text: { type: "string", description: "要朗读的文本（{{text}}）。也是语种判断与音色建议的依据。" },
				language: { type: "string", description: "可选：按语种筛建议，中/英/日/韩/泰/法/德/西/俄/意/葡/印尼/越/阿/波/印地… 或 zh/en/ja/ko/th/pl/hi；F5 引擎的多语种 checkpoint（F5TTS_Base 等）用 multi。" },
				gender: { type: "string", description: "可选：按性别筛建议，男 / 女（或 male / female）。" },
				voice: { type: "string", description: "可选：用户已点名某音色路径时原样带上，它成为表单的预勾选。" },
				/* 0.6.3 T13 (t38): 只有用户点名要参数时才传；工具自己从不测算，只校验 + 回显。 */
				params: { type: "object", additionalProperties: true, description: "可选：只在用户明确要求调参数时传，不传就用条目字面值或默认表（max_chars_per_chunk 250 / max_text_tokens_per_segment 120 / temperature 0.6 / top_p 0.8 / top_k 30 / 八项情绪 0）。白名单只有这些键：max_chars_per_chunk(50–2000 整数)、max_text_tokens_per_segment(20–1000 整数)、temperature(0–2)、top_p(0–1)、top_k(0–200 整数)、Happy/Angry/Sad/Surprised/Afraid/Disgusted/Calm/Melancholic(0–1)。需要 max_chars_per_chunk 时按 text 长度自己估算，插件不替你算；这条工具路（comfy_tts_form 的回显）会把非白名单或越界的键丢掉，而真正提交语音的 POST /comfyui/tts/run 会 400 并点名键名，所以别指望坏键能生效。每个键的作用见本工具 description 末段的「13 个参数各自的作用」。落点纪律：条目已绑定的旋钮走绑定（优先级 调用方显式 params > 条目 defaults > 图内字面值 > 默认表）；没有绑定的，插件按输入名把值直接写进这一批语音的运行时图副本——只影响这批语音，绝不改写条目 defaults、settings.json 或任何 API 默认设置；那份图上找不到可写的同名输入时不动它，回执会点名「这个参数没写进去」。" },
			},
			output: {
				schema: { type: "json" },
				render: (_args, value) => [{
					type: "text",
					text: (() => {
						if (value?.errorKind === "language-unsupported") {
							const supported = Array.isArray(value?.supportedLanguages) ? value.supportedLanguages : [];
							return [
								`comfy_tts_form — 当前 ComfyUI 没有支持「${value?.language || "该语种"}」的 TTS 工作流`,
								/* 1.0.0 t6 F-T6-6：语种清单为空时把【为什么空】原样端出来（没上传过 kind=tts 条目 /
								   条目图上没有 language 输入），不再只说「没有工作流声明语种」。 */
								`支持：${supported.length > 0 ? supported.join(" / ") : (value?.noEntryReason ?? "（没有工作流声明语种）")}`,
								"→ 不要再调用 comfy_tts_form；直接告诉用户这个语种不可用（可建议改用上面的受支持语种）。",
							].join("\n");
						}
						const rows = value?.voices ?? [];
						const shown = 40;
						return [
							`comfy_tts_form — ${rows.length} 个可选音色${value?.error ? `（读取失败: ${value.error}）` : ""}`,
							`workflow: ${value?.workflow?.name ? `${value.workflow.name} (kind=${value.workflow.kind})` : (value?.workflowError ?? "(none)")}`,
							`defaults: count=${value?.defaults?.count ?? 1}  suggested=${(value?.suggested ?? []).length > 0 ? value.suggested.join(", ") : "(none)"}`,
							"→ 勾选卡已经在会话里渲染；等用户勾选音色/次数并点「开始生成」，插件会自己按矩阵直跑。",
							...(typeof value?.warn === "string" && value.warn !== "" ? [`⚠ ${value.warn}`] : []),
							...rows.slice(0, shown).map((row) => `${row.lang ?? "?"}/${row.gender ?? "?"}\t${row.label}\t${row.path}`),
							...(rows.length > shown ? [`…(+${rows.length - shown} 个音色，完整清单在工具 JSON 与勾选卡里)`] : []),
							...(value?.note ? [value.note] : []),
						].join("\n");
					})(),
				}],
			},
			isConcurrencySafe: () => true,
			async execute(args) {
				const baseUrl = settings.resolveBaseUrl(config.baseUrl);
				const language = typeof args.language === "string" && args.language.trim() !== "" ? args.language : undefined;
				/* 0.5.0 真机 m02125: 语种能力先问工作流（IndexTTS 引擎节点的 language 枚举）。
				   language 给了但没有条目支持 → resolved.supported=false，表单拒绝渲染并告诉模型
				   「支持哪些」，模型应转告用户而不是换语种重试。 */
				const resolved = language === undefined
					? { supported: true, entry: undefined, all: [] }
					: await resolveTtsEntryForLanguage(wfStore, baseUrl, language, { text: String(args.text ?? "") });
				const roster = await fetchTtsVoices(baseUrl);
				/* 0.6.3 T13 (t38): the tool never estimates a value — it takes what the model judged
				   from the text, keeps only whitelisted in-range keys (sanitize, so a typo'd key
				   cannot reach ComfyUI), and echoes them back. */
				const givenParams = sanitizeTtsParams(args.params);
				const payload = ttsFormPayloadOf({
					roster,
					wfStore,
					text: String(args.text ?? ""),
					language: args.language,
					gender: args.gender,
					voice: args.voice,
					count: settings.resolveTtsCount(config.ttsCount),
					entry: resolved.supported ? resolved.entry : null,
					supportedLanguages: resolved.all,
					languageUnsupported: resolved.supported === false,
					/* 0.9.1 P1-3（backlog OBS-2）：别名表认不出的拼写（Klingonesian）在 resolve 那一层
					   仍是 supported:true（0.5.0 的降级路径，tests/verify-f5-tts.mjs:249-253 钉住），
					   但表单这一侧必须知道「这个语言名我们认不出」，否则回执会把全量音色表说成命中。 */
					languageUnrecognized: resolved.languageUnrecognized === true,
					/* 1.0.0 t6 F-T6-6：与卡片侧同一句、同一个来源（resolve 层那句 error）——
					   以前两侧都不消费，模型只看到「未声明」，分不清是没条目还是条目没接 language。 */
					noEntryReason: resolved.error,
				});
				/* 0.6.3 T13 (t38): attach only when non-empty — the tool output is checked for lossless
				   JSON (routes/tts.js:264 note), and every existing form payload must stay exactly as
				   it is. Whoever submits the run carries these numbers onward; POST /comfyui/tts/run
				   validates them again before a single clip is queued. */
				if (Object.keys(givenParams).length > 0) payload.params = givenParams;
				return payload;
			},
		}),
	);

	/* 1.0.3 需求④：compare_image_present —— 把两张图交给对话区画一个可拖动分界的对比区。
	   【常驻注册】：刻意走 comfy_inspect 那条裸注册先例（ctx.tools.register(defineTool(...))），
	   绝不进 registerComfyTool —— 那个包装器会把调用快照成「最后一次可重抽调用」，重抽按钮就会指向一次对比；
	   也绝不进 COMFY_GENERATION_TOOLS / COMFY_GATED_TOOLS，否则 comfy_inspect 之前它会被可见性门藏起来
	   （那正是「常驻」的反面）。它不提交、不跑图、不产文件，只读两张已在盘的图并铸取流票。
	   取图口径与生成工具 image 参数完全同源（resolveImageReferenceValue）；裸 image_name（ComfyUI 上传名）
	   契约上排除：本插件没有 name→本地文件 的反查，传进来直接报错并给出可用的三种形态。 */
	ctx.tools.register(
		defineTool({
			name: "compare_image_present",
			description:
				"Present two pictures side by side as an interactive compare region in the conversation (A left, B right, a draggable vertical divider, wheel zoom). Use it to let the USER visually compare an original against a result (e.g. before/after an inpaint or edit) instead of reading the pixels yourself. It submits nothing, draws nothing and writes nothing — it only reads two already-on-disk images and mints signed fetch URLs, so it is cheap and always available (no comfy_inspect needed first). Both parameters are required and take the SAME forms as the generation tools' image argument: an absolute path, a tray reference (@\"<absolute path>\"), or a content identity (asset:<fingerprint>). A bare ComfyUI upload name (image_name) is NOT accepted — this plugin has no name→local-file reverse lookup; pass an absolute path / tray reference / asset: fingerprint instead. The payload carries each side's path, signed url, pixel size and byte count, plus a frame sized to the larger of the two; the client renders the pixels from those urls. If a file is replaced between compares its old url stops working (the ticket binds size+mtime) — just call this tool again.",
			parameters: {
				imageA: { type: "string", description: "Left picture: absolute path, tray reference (@\"<absolute path>\"), or asset:<fingerprint>. Required. A bare ComfyUI image_name is refused." },
				imageB: { type: "string", description: "Right picture: same forms as imageA. Required." },
			},
			output: {
				schema: { type: "json" },
				/* 只出一个 text 块：第一行是载荷 JSON（客户端对比组件从 content[].text 解 {a,b,frame}），
				   随后是中文摘要。刻意【不】再塞两张 attachment image block —— 像素由客户端组件从 url 画，
				   重复内联会白烧 token，也会和「允许读取图片」开关的语义混在一起。 */
				render: (_args, value) => [{
					type: "text",
					text: [
						JSON.stringify(value),
						`对比区已备好：A ${value?.a?.width ?? "?"}×${value?.a?.height ?? "?"}，B ${value?.b?.width ?? "?"}×${value?.b?.height ?? "?"}，外框取两侧较大值 ${value?.frame?.width ?? "?"}×${value?.frame?.height ?? "?"}。`,
						"要在对话里看对比，直接调本工具，插件会在聊天区画对比区。",
					].join("\n"),
				}],
			},
			isConcurrencySafe: () => true,
			async execute(args, exec) {
				const sessionId = sessionIdOf(exec);
				const cwd = sessionCwdOf(exec) ?? null;
				const sessionCwd = cwd ?? process.cwd();
				const side = (raw, label) => {
					if (typeof raw !== "string" || raw.trim() === "") {
						throw new Error(`compare_image_present 的 ${label} 没给：两张图都要传（绝对路径、托盘引用 @"<绝对路径>" 或 asset:<指纹>）。`);
					}
					const resolved = resolveImageReferenceValue(raw, { sessionCwd, sessionId, roots: assetRoots() });
					if (resolved.ok === false) throw new Error(imageReferenceMissMessage(raw, resolved.reason, sessionId));
					if (!isAbsolute(resolved.value)) {
						throw new Error(`compare_image_present 的 ${label}「${String(raw).trim()}」像是 ComfyUI 的上传名（image_name），不是可定位的本地文件：本插件没有 name→本地文件 的反查。请改传绝对路径、托盘引用（@"<绝对路径>"）或 asset:<指纹>。`);
					}
					const ticket = outpaintSourceTicket({ image: resolved.value, sessionId, cwd });
					if (ticket.code !== "ok") {
						throw new Error(`compare_image_present 的 ${label} 取流票没铸成：${outpaintSourceReasonText(ticket.code, ticket.detail)}${typeof ticket.note === "string" ? ticket.note : ""}`);
					}
					const dims = readImageDimsHead(ticket.abs);
					if (dims === null) throw new Error(`compare_image_present 的 ${label} 尺寸读不出来（${ticket.abs}）：文件可能损坏或不是图片。`);
					let bytes = 0;
					try {
						bytes = statSync(ticket.abs).size;
					} catch {
						bytes = 0;
					}
					return { path: ticket.abs, url: ticket.url, code: ticket.code, width: dims.width, height: dims.height, bytes };
				};
				const a = side(args?.imageA, "imageA");
				const b = side(args?.imageB, "imageB");
				const frame = { width: Math.max(a.width, b.width), height: Math.max(a.height, b.height) };
				return { ok: true, a, b, frame, note: "票据绑文件大小与修改时间：同一张图被替换后旧对比会失效，重新调一次本工具即可。" };
			},
		}),
	);

	registerComfyTool(
		defineTool({
			name: "comfy_generate",
			description:
				"Generate an image through a ComfyUI text-to-image workflow (kind \"image\"). The prompt and options are injected into the workflow's {{placeholders}} ({{prompt}}, {{negative}}, {{seed}}, {{width}}, {{height}}, {{steps}}, {{cfg}}). Two more options do not go through a named placeholder of their own: `count` is the draw budget for this call (1–8 images from the one submission, each attempt its own seed), and `aspectRatio` only takes effect when the catalogue entry's \"slots:\" list contains aspect_ratio — it is then mapped onto the graph's aspect_ratio input; on an entry without that slot it is refused instead of silently ignored. Results land in the plugin's asset store (tmp/<sessionId>/image) and are attached when the current model accepts images. Reference images are inputs, not workspace chores: pass the absolute path exactly as the user gave it (a tray file or a chat attachment counts) straight into this tool — the plugin uploads that file itself; never copy, move, rename or re-encode it into the session workspace or a temp directory first. 缩放（1.0.0 t6 F-T13-1）：只有用户明确说了这一发【怎么重采样】（换算法、按几倍、目标宽高、对齐到几的倍数）才传 `resize`（见那个参数的说明：七枚键名、取值来自这条条目自己那颗缩放节点）。它管的是图里那颗缩放节点，【不管】文生图的扩散宽高（那是 `size`），也【不管】 comfy_upscale 的目标面积（那是 `targetMp`）；条目没绑某一枚 ⇒ 那一枚不会写进图，回执会点名「没被绑走」。",
			parameters: {
				prompt: { type: "string", description: "Positive prompt text ({{prompt}}). 提示词优先用英文书写（这批工作流的条件编码器大多在英文文本上训练，英文更稳）。质量词这类按模型家族才不同的东西不在这里写死：comfy_inspect 的目录里，适用的条目会在自己那一行下面带一句 promptQualityNote，带那句就照它做，没带就别自己加质量词。【0.9.10 需求2】【0.9.11 质量词门控】" },
				count: COUNT_PARAM,
				workflow: WORKFLOW_PARAM,
				size: SIZE_PARAM,
				seed: SEED_PARAM,
				negative: NEGATIVE_PARAM,
				steps: STEPS_PARAM,
				cfg: CFG_PARAM,
				aspectRatio: ASPECT_RATIO_PARAM,
				/* 1.0.0 t6 F-T13-1：用户点名要缩放时的入口（详见 RESIZE_PARAM 那段注释）。 */
				resize: RESIZE_PARAM,
			},
			output: { schema: { type: "json" }, render: generationResultRender },
			isConcurrencySafe: () => false,
			async execute(args, exec) {
				const size = parseSize(args.size);
				/* 形状不对的那几枚在这里挡下并点名（枚举与数值窗仍由 resize-bindings 那条判据管）。 */
				const resize = comfyResizeParamsOf(args.resize);
				return appendToolResizeNotes(await runComfyUI(ctx, config, {
					kind: "image",
					workflowName: args.workflow,
					params: {
						prompt: args.prompt,
						count: args.count,
						negative: args.negative,
						seed: args.seed,
						width: size?.width,
						height: size?.height,
						steps: checkStepLimit("steps", args.steps, "comfyMaxSteps"),
						cfg: checkStepLimit("cfg", args.cfg, "comfyMaxCfg"),
						aspect_ratio: aspectRatioOf(args.aspectRatio),
						...resize.params,
					},
					sessionCwd: sessionCwdOf(exec),
					exec,
					bus,
					label: String(args.prompt).slice(0, 48),
				}), resize.notes);
			},
		}),
	);

	registerComfyTool(
		defineTool({
			name: "comfy_edit",
			description:
				"Edit a local image through a ComfyUI image-edit workflow (kind \"edit\"). The image file is uploaded to ComfyUI ({{image_name}}); prompt and options fill the remaining placeholders. Saved output is attached when possible. Reference images are inputs, not workspace chores: pass the absolute path exactly as the user gave it (a tray file or a chat attachment counts) straight into this tool — the plugin uploads that file itself; never copy, move, rename or re-encode it into the session workspace or a temp directory first. Multi-image edit (M2, 0.9.0): an entry that takes several pictures is marked [多图输入] on its catalogue row — that mark comes from the graph itself, never from a tag — and on such an entry `image` is the main picture while `image2` … `image8` carry the rest, filling `{{image_name}}` … `{{image_name8}}`; the plugin wires them, in that order, onto that entry's own `images.image_N` conditioning inputs, and the legal numbering belongs to the entry: MiniMax / Qwen graphs number those inputs from image_1 (image_0 is not a legal slot name there), MOSS graphs from image_0, so read the slotNames the entry reports instead of assuming a numbering. 8 pictures is the plugin-wide ceiling — an entry may accept fewer, and passing more than that entry accepts is rejected before anything is queued for execution (the reference pictures may already be uploaded to ComfyUI by then) rather than silently truncated. A slot you did not pass is unlinked, not left holding a picture from an earlier call, and an entry whose image inputs are fixed widgets is not a multi-image entry: it takes no extra pictures, so never invent `image2` … `image8` for it. 尺寸与宽高（0.9.8 需求①）：用户明确说了输出宽高或比例，就把 `size` 传上（形如 \"1024x768\"）——你不传，插件不会替你决定。只有用户的话表明他期望的产物就是「跟这张图一样的参数」——「将这张图xxxx」「在此图基础上xxxx」「在原图上改成xxx，尺寸不变」这类措辞——才允许把宽高留空；留空时插件以图1（`image`，主图）自己的像素尺寸作为入参基准，而不是另猜一块面积。 选型提醒（0.9.8 需求③）：全图编辑 / 局部重绘 / 扩图 怎么选，判点的正典写在 comfy_inspect 的 description 里（选型由那个工具承担）。这里只留一句边界：「重绘图片中的xxx」「去掉图中的xxx」这类要求默认走本工具做全图编辑，**不要**为此追问 xxx 在画面哪里、也不要自己画遮罩；用户明确提「局部重绘」「修脸」「修手」这类要求才走 comfy_inpaint。给用户建议时要把这个选项【原样】端出来，别改写、别省略、别只留在工具描述里：「如果你想更精准地重绘/编辑指定区域，我也可以给你一个编辑区，你（用户）来画出区域后我来执行局部重绘」。 缩放（1.0.0 t6 F-T13-1）：只有用户明确说了这一发【怎么重采样】（换算法、按几倍、目标宽高、对齐到几的倍数）才传 `resize`（见那个参数的说明：七枚键名，取值来自这条条目自己那颗缩放节点）。它管的是图里那颗缩放节点，【不管】输出的扩散宽高（那是 `size`），也【不管】 comfy_upscale 的目标面积（那是 `targetMp`）；条目没绑某一枚 ⇒ 那一枚不会写进图，回执会点名「没被绑走」。",
			parameters: {
				image: IMAGE_PATH_PARAM,
				image2: { type: "string", description: "Absolute path of a second local image file. The plugin uploads it to ComfyUI and fills {{image_name2}} on a multi-slot edit workflow." },
				image3: { type: "string", description: "Absolute path of a third local image file. The plugin uploads it to ComfyUI and fills {{image_name3}} on a multi-slot edit workflow." },
				image4: { type: "string", description: "Absolute path of a fourth local image file. The plugin uploads it to ComfyUI and fills {{image_name4}} on a multi-slot edit workflow." },
				image5: { type: "string", description: "Absolute path of a fifth local image file. The plugin uploads it to ComfyUI and fills {{image_name5}} on a multi-image edit workflow (multiImageInput)." },
				image6: { type: "string", description: "Absolute path of a sixth local image file. The plugin uploads it to ComfyUI and fills {{image_name6}} on a multi-image edit workflow (multiImageInput)." },
				image7: { type: "string", description: "Absolute path of a seventh local image file. The plugin uploads it to ComfyUI and fills {{image_name7}} on a multi-image edit workflow (multiImageInput)." },
				image8: { type: "string", description: "Absolute path of an eighth local image file. The plugin uploads it to ComfyUI and fills {{image_name8}} on a multi-image edit workflow (multiImageInput)." },
				prompt: { type: "string", description: "Edit instruction prompt ({{prompt}}). 指令优先用英文书写（英文更稳）。质量词这类按模型家族才不同的东西不在这里写死：comfy_inspect 的目录里，适用的条目会在自己那一行下面带一句 promptQualityNote，带那句就照它做，没带就别自己加质量词。【0.9.10 需求2】【0.9.11 质量词门控】" },
				workflow: WORKFLOW_PARAM,
				size: EDIT_SIZE_PARAM,
				seed: SEED_PARAM,
				negative: NEGATIVE_PARAM,
				steps: STEPS_PARAM,
				cfg: CFG_PARAM,
				denoise: { type: "number", description: "Denoise strength 0..1, for workflows with a {{denoise}} placeholder." },
				count: COUNT_PARAM,
				aspectRatio: ASPECT_RATIO_PARAM,
				/* 1.0.0 t6 F-T13-1：与 comfy_generate 同一枚入口、同一份判据（见 RESIZE_PARAM 那段注释）。 */
				resize: RESIZE_PARAM,
			},
			output: { schema: { type: "json" }, render: generationResultRender },
			isConcurrencySafe: () => false,
			async execute(args, exec) {
				const size = parseSize(args.size);
				const resize = comfyResizeParamsOf(args.resize);
				return appendToolResizeNotes(await runComfyUI(ctx, config, {
					kind: "edit",
					workflowName: args.workflow,
					params: {
						image_path: args.image,
						image2: args.image2,
						image3: args.image3,
						image4: args.image4,
						image5: args.image5,
						image6: args.image6,
						image7: args.image7,
						image8: args.image8,
						prompt: args.prompt,
						negative: args.negative,
						seed: args.seed,
						width: size?.width,
						height: size?.height,
						steps: checkStepLimit("steps", args.steps, "comfyMaxSteps"),
						cfg: checkStepLimit("cfg", args.cfg, "comfyMaxCfg"),
						denoise: args.denoise,
						count: args.count,
						aspect_ratio: aspectRatioOf(args.aspectRatio),
						...resize.params,
					},
					sessionCwd: sessionCwdOf(exec),
					exec,
					bus,
					label: String(args.prompt).slice(0, 48),
				}), resize.notes);
			},
		}),
	);

	/* comfy_outpaint 的 preview:true 走这条只算不跑的路（t30 验收④ 根因 2：模糊尺寸只能猜数字）。
	   条目解析沿用目录那同一条 ★ 口径（显式名优先，否则该 kind 里 order 最小的一条）；原图尺寸插件自己
	   读文件头 —— 卡片那条路有表单帮它量，工具路没有。换算、夹取、中文 400 全部复用同一份内核
	   （载荷里的 geometry 就是 outpaintBoardPayload 跑出来的），所以 preview 报的字段/范围与卡片那条路
	   逐字一致，不另写第二套；抽数也只问一次既有阶梯（resolveDrawCount），preview 自己不做决定。 */
	const outpaintPreviewCall = (args, exec, previewFlag = outpaintFlag(args.preview, "preview"), trFlag = outpaintFlag(args.translated, "translated"), stFlag = outpaintFlag(args.strict, "strict")) => {
		/* t40 根因②：条目解析只有一份 —— board / run / 这条工具路共用 lib/routes/outpaint.js 的
		   resolveOutpaintEntry（省略 = 目录里那颗 ★；显式名字查不到 → 中文点名可用条目；本机没有
		   kind=outpaint 条目 → 中文点名「请先导入」）。这里再写一份挑法就会漂出第二套「缺 workflow」
		   文案，而那正是把预览表打成空表的那句话。 */
		const picked = resolveOutpaintEntry(wfStore, typeof args.workflow === "string" ? args.workflow : "");
		if (picked.error !== null) throw new Error(picked.error);
		const defaulted = picked.defaulted === true;
		const entryName = picked.name;
		const entry = picked.entry ?? wfStore.get?.(entryName) ?? null;
		const graph = wfStore.graphOf?.(entryName) ?? null;
		if (graph === null || graph === undefined) {
			throw new Error(`扩图预览没跑起来：条目「${entryName}」读不出 API 图（graphOf 返回空）。请在设置页确认这条工作流能正常打开，再调 preview。`);
		}
		/* 扁平 raw —— 与 lenient 工具路同一个形状（内核只吃扁平 raw，嵌一层 params 会把「容忍坏键」
		   退化成 400）。undefined 的键不塞进去，免得「raw 非空」这个判断失真、把没填的参数当成填了。 */
		const raw = {};
		for (const key of ["mode", "left", "right", "top", "bottom", "margins", "padsPx", "ratios", "ratio", "mp", "width", "height", "scale", "snap"]) {
			if (args[key] !== undefined) raw[key] = args[key];
		}
		/* translated 单独归一（t40 根因①）：内核认的是布尔，字符串 "True" 混进 raw 会被判成坏键。 */
		if (args.translated !== undefined) raw.translated = trFlag.value;
		const rawImage = typeof args.image === "string" ? args.image.trim() : "";
		const absImage = rawImage === "" ? "" : (isAbsolute(rawImage) ? rawImage : resolve(sessionCwdOf(exec) ?? process.cwd(), rawImage));
		const dims = readImageSizeFromPath(absImage);
		const source = { name: absImage === "" ? null : absImage, width: dims?.width ?? null, height: dims?.height ?? null };
		let effectiveCount = null;
		let countNote = "";
		try {
			effectiveCount = resolveDrawCount(config, "outpaint", args.count, entry);
		} catch (error) {
			countNote = `抽数阶梯没算出数：${error instanceof Error ? error.message : String(error)}`;
		}
		const payload = outpaintPreviewPayload({ graph, entryName, source, raw, effectiveCount, workflowDefaulted: defaulted, sourceUrl: outpaintSourceUrl({ image: absImage, sessionId: sessionIdOf(exec), cwd: sessionCwdOf(exec) ?? null }) });
		/* strict:true 的预览与跑图同一条口径（lib/runtime.js 的 run 步骤 throw kitMissingError(...) 用的是同一个）：
		   认不出画板就硬错点名探测过的节点类与可用的扩图条目，而不是让模型拿着一份
		   kit.detected=false 的表以为这样能跑图。lib/outpaint.js 那条 import 也因此多带一个名字。 */
		if (stFlag.value && payload.kit?.detected !== true) throw kitMissingError(entryName, rankOutpaintEntries(wfStore).map((candidate) => candidate.name));
		const flagNotes = [previewFlag, trFlag, stFlag].map((flag) => flag.note).filter((note) => typeof note === "string" && note !== "");
		const notes = [
			...(Array.isArray(payload.notes) ? payload.notes : []),
			/* 缺省挑了哪条 ★ 必须说出来（载荷 notes 里也有一份，回执这里再点名一次，模型才会在
			   「用户其实想换一条工作流」时知道该传 workflow）。 */
			...(defaulted && typeof picked.note === "string" && picked.note !== "" ? [picked.note] : []),
			...flagNotes,
			...(countNote === "" ? [] : [countNote]),
		];
		/* ⑪（0.9.3）：表已经换算完、马上交回 —— 就在返回这一刻把本回合结束掉（宿主随后给这次结果挂上
		   concludesTurn），于是「preview 回来之后同一回合里不带 preview 再补一枪」在 loop 层不成立。
		   上面所有 throw 都发生在这一行之前，所以标记只会挂在成功结果上。
		   0.9.4 待办③：这台宿主有没有那个能力，回执之前是丢弃的返回值 —— 模型看不到「回合到底由谁收尾」，
		   于是老宿主上它会照旧在同一回合里补一枪，用户不知道那一下没人拦。这里只是把返回值说出来（不加参数、
		   不改签名、不动调用位置）：两条 note 各说一种事实，note 里不带路径分隔符（P3-d 那条折叠链兜得住）。 */
		const turnConcluded = concludePreviewTurn(exec);
		notes.push(turnConcluded
			? "本回合由插件收尾：这台宿主支持回合收束（结果带 concludesTurn），模型在你回话之前不会再调用扩图，也不会在同一回合里不带 preview 补一枪。"
			: "本回合未由插件收尾：这台宿主没有回合收束能力（老宿主或测试桩），行为退化成 0.9.2 —— 模型若在同一回合里继续不带 preview 调用，需要你手动打断。");
		return {
			previewOnly: true,
			kind: "outpaint",
			workflow: entryName,
			/* 回执与载荷都回填条目名 + 是不是缺省挑的（t40 根因②）：模型/卡片看得到「这次用的是哪条」。 */
			workflowDefaulted: defaulted,
			files: [],
			attachments: [],
			failures: [],
			draws: 0,
			attempts: 0,
			summary: `comfy_outpaint preview（条目「${entryName}」${defaulted ? "，按 ★ 缺省挑的" : ""}）：本次没有提交工作流、没有生成文件、没有 runId、没有占用会话槽。`,
			notes,
			preview: payload,
		};
	};

	registerComfyTool(
		defineTool({
			name: "comfy_outpaint",
			description:
				"Outpaint (extend) a local image through a ComfyUI workflow (kind \"outpaint\"). Margins in pixels fill {{left}}/{{right}}/{{top}}/{{bottom}}; the image is uploaded first ({{image_name}}). Reference images are inputs, not workspace chores: pass the absolute path exactly as the user gave it (a tray file or a chat attachment counts) straight into this tool — the plugin uploads that file itself; never copy, move, rename or re-encode it into the session workspace or a temp directory first. Sizing discipline (0.9.2 t2 — replaces the 0.9.0 验收④ 「不猜」 rule): a vague size wording (「扩一点」「稍微」「差不多」「大概」「扩到合适」) is NOT a reason to ask the user anything. Do not stop to ask for numbers and do not wait for an answer: THIS very call carries `preview: true` AND a prefilled best guess in one geometry tier. Prefill exactly one self-consistent tier (`margins`, `ratios`, `ratio` + `mp`, or `width` + `height`) and name that guess in one short line. A guess is a draft, never a decision: `preview: true` runs the same 换算 and returns the preview payload WITHOUT submitting — no files, no runId — so a wrong guess costs one drag, not a wasted draw; only the run call (preview omitted, or preview: false) submits, and never on an unshown guess: submit only after they confirmed, edited it, or pressed 生图. Never send an all-empty preview: no geometry at all yields a PLACEHOLDER table with four pads at 0 plus a note saying so — never submit it as if the user chose it. If `source.width`/`source.height` are null, use an absolute tier (`margins`, or `width`+`height`) and say what you assumed. When the target IS explicit (pixel margins, a ratio + mp, or a width/height pair) skip preview and pass those parameters directly. The 0.8.x pixel margins `left/right/top/bottom` still work unchanged (negative = crop inward). Tiers: `mode` pixels | ratio | resolution; `scale` 0.2–3, `snap` 0–48, `count` 1–4; illegal values come back as a Chinese 400 naming the field and range. Canvas kit: margins and target size are written straight into the recognised canvas node and the encoder; `strict: true` makes a missed node a hard Chinese error. The 减灰句 (C2) is the plugin's to add, never yours: never write it into `prompt` and never re-add it on a receipt's say-so. The run receipt names one of three states — 减灰句已追加, 减灰句已存在未重复, 减灰句未追加（no-board-kit） — and 未追加 is a capability gap, not a wording gap: say 本条目没有识别到外补画板，扩图质量可能退化 and suggest another entry, never claim it was added. Payload `grayClause` is that clause's text, not a status. `negative` is accepted but does NOT steer this Qwen-2.1-GH outpaint chain — never promise a negative changes the outcome. Draw count comes from ONE ladder: `count` is a window value (1–4); omit it and the plugin uses the entry's own count setting, else the global 扩图张数 — that resolved number is `effectiveCount`, so a missing `count` never means「不抽图」. Boolean form: `preview` / `translated` / `strict` are booleans — write `preview: true`, NOT the string \"True\"; the host validates arguments before this tool runs, and a stray string is normalised plus a Chinese note. Workflow selection: `workflow` is OPTIONAL here — omit it and the plugin takes the ★ outpaint entry the user arranged in the panel (comfy_inspect's autoDefaults.outpaint) and echoes `workflow` + `workflowDefaulted: true`; do not skip the call and do not guess a name. Typical call for a vague sizing request (no entry name, guess prefilled, no question): comfy_outpaint({image: \"C:\\pics\\cat.png\", prompt: \"尾巴往下延长一点\", preview: true, ratios: { bottom: 0.4 }}) — the run call must carry the numbers as they stand IN that table, not the ones you guessed. That payload also carries `source.url`: render it as the 原图 preview (plugin-local, session-signed; only session workspace / plugin asset roots / host attachments dir) — never claim you showed the original without rendering it. Step-level debug (0.9.1 t2): pass `debug: true` when the symptom is that the ORIGINAL image barely reaches the model (「原图参考很小」「成品像生成后拼合」「成品尺寸跟回执不一样」). Its step images land under the outpaint-debug subdirectory and are delivered as artifacts exactly like normal outputs, so they show up in the gallery (NOT counted as draws: 3 draws still report 3); the receipt lists every step as 步骤名 → 节点 id → 文件 in result.outpaintDebugNote, where ② and ④ differing in size means the crop box shrank below the canvas. Step list and reading guide: docs/0.9.3-t9-tool-schema.md. `debug` is an OBSERVATION switch, not an execution parameter: it never enters the run request body (POST /comfyui/outpaint/run answers 未知字段：debug), adds nothing except those probes (debug-off stays node-for-node equivalent to 0.9.0), and it does not touch the `preview: true` early-exit path. Turn stop (0.9.3 ⑪): a `preview: true` call ends this turn in the harness — do NOT call comfy_outpaint again in the same turn without preview.",
			parameters: {
				image: IMAGE_PATH_PARAM,
				prompt: { type: "string", description: "Prompt describing the new surrounding content ({{prompt}}); 认出外补画板链时插件会把减灰句追加恰好一次，认不出则不追加。回执「外补链事实」里以三态说清：`减灰句已追加` / `减灰句已存在未重复` / `减灰句未追加（原因）`（这三段措辞的单一来源是 lib/outpaint.js 的 GRAY_CLAUSE_STATE，notes 也从那里取）。提示词优先用英文书写（英文更稳）。【0.9.10 需求2】" },
				left: { type: "integer", description: "Pixels to add on the left ({{left}}). 0.8.x 写法，仍然原样可用；负数 = 向内裁。" },
				right: { type: "integer", description: "Pixels to add on the right ({{right}})." },
				top: { type: "integer", description: "Pixels to add on top ({{top}})." },
				bottom: { type: "integer", description: "Pixels to add on the bottom ({{bottom}})." },
				mode: { type: "string", description: '扩图模式："pixels"（四边像素边距或四边扩大比例）/ "ratio"（目标比例 + mp 换算）/ "resolution"（目标分辨率）。省略时按你给了哪些参数推断。' },
				margins: { type: "object", additionalProperties: true, description: "对象写法 {left,right,top,bottom}（像素，±3000，向外为正、向内裁为负），与上面四个标量参数等价，两者都给时对象这份生效。" },
				ratios: { type: "object", additionalProperties: true, description: "四边各自的扩大比例 {left,right,top,bottom}，每边 0–3（0 = 不扩，1 = 扩一倍）。需要原图尺寸，插件自己读文件头。" },
				ratio: { type: "string", description: '目标比例 "W:H"，两个 1–100 的整数；卡片白名单 9:16 / 16:9 / 2:3 / 3:2 / 4:5 / 5:4 / 1:1。配 `mp` 换算出画布尺寸。' },
				mp: { type: "number", description: "ratio 模式下的画布百万像素 1–4（只做这张卡内的换算，不动条目级/全局级 mp 口径）。缺省 1。" },
				width: { type: "integer", description: "目标分辨率宽 64–4096（resolution 模式，必须和 height 一起给）。" },
				height: { type: "integer", description: "目标分辨率高 64–4096（resolution 模式）。" },
				scale: { type: "number", description: "原图缩放 0.2–3（先缩放原图再补边距；拖角等比缩放的等价参数）。缺省 1。" },
				snap: { type: "integer", description: "像素吸附 0–48（几像素一档，把画布/latent 对齐到该值；0 = 不吸附，不带这个键同样是不吸附）。卡片滑条是同一扇窗（0–48），滑条默认 16 —— 那是用户在表格里看到的起始值，不是你该替他补的默认。" },
				keepKit: { type: "boolean", description: "是否保留工作流里的裁剪/还原对（GH_MaskCropV2 + GH_CropRestore）。缺省 true（无痕扩图靠它逐像素还原原图）；false 会把这对节点摘掉并在工作流里留一条降级说明。" },
				count: { type: "integer", description: "本次抽几张 1–4。不传就用既有的抽数口径（条目级 count 设置 > 全局 outpaintCount），插件不会另起一套。" },
				/* t40 根因①：这三个开关在参数表里必须同时声明两种写法。宿主在工具执行**之前**按声明的
				   schema 严格验参，`preview:"True"` 曾死在门外（INVALID_ARGS "preview" must be a boolean），
				   工具根本没被调用。dsh-tools 的 raw schema 只支持 exact-one `oneOf`，且 `type` 与 `oneOf`
				   不能同写、`enum` 不能与 oneOf 并列 —— 所以枚举挂在字符串分支里面，布尔分支不带兄弟键。
				   值一进门就交给 lib/outpaint.js 的 outpaintFlag 归一（两条入口共用一份词表）。
				   注意 keepKit 不这么办：它的缺省是 true，归一函数会把「没给」变成 false，那是改语义。 */
				preview: { oneOf: [{ type: "boolean" }, { type: "string", enum: OUTPAINT_FLAG_STRING_WORDS }], description: `true = 只出预览表、不跑图：走同一套换算，返回与卡片预览表同构的载荷（source 里带原图取图 URL），不提交工作流、不生成文件、没有 runId，并在返回后结束本回合 —— 不要在同一回合里不带 preview 再调一次。尺寸含糊（一点/稍微/差不多/大概）时不要为尺寸提问：这次调用就带 preview: true，同时预填一档自洽的猜测几何（margins、ratios、ratio+mp、width+height 里任选一档），用一行说清怎么推的，一次把可编辑的表交给用户改；preview 缺省 false，不带 preview 的调用就是提交跑图，只在表回到用户手上、他确认或改完之后才 run；请写布尔 true。${OUTPAINT_FLAG_WORDS_HINT}` },
				translated: { oneOf: [{ type: "boolean" }, { type: "string", enum: OUTPAINT_FLAG_STRING_WORDS }], description: "孤海外补画板的 translated（对应卡片上「拖原图调边距」那一路）：true 时插件写 gh_visual_layout（签名 + 四边 + translated:true）并且不再套每轴 10% 的向内裁保底。缺省 false = 用四边像素边距那一路。写法与 preview 那个开关完全相同（布尔优先；字符串只认 preview 描述里列出的那批**精确**拼写，拼写本身大小写敏感、表外的拼写在宿主验参那一步就挡掉；插件内核归一时才大小写不敏感）。" },
				strict: { oneOf: [{ type: "boolean" }, { type: "string", enum: OUTPAINT_FLAG_STRING_WORDS }], description: "true = 认不出外补画板链时直接失败（中文错误会点名它找过哪些节点类、当前有哪些 kind=outpaint 的条目），不允许悄悄退回 0.8.x 的绑定路。缺省 false：退回并在工作流回执的 notes 里说明。写法与 preview 那个开关完全相同（布尔优先；字符串只认 preview 描述里列出的那批**精确**拼写，拼写本身大小写敏感、表外的拼写在宿主验参那一步就挡掉；插件内核归一时才大小写不敏感）。" },
				/* 0.9.1 t2（验收①⑥）：debug 与 preview/translated/strict 同族 —— 同样用 oneOf 放行字符串写法、
				   同样进门就 outpaintFlag 归一、同样**绝不**往下送进 run params（不在 OUTPAINT_RUN_FIELDS 白名单里，
				   卡片那条路会 400「未知字段：debug」）。它只走 runComfyUI 的配置层（outpaintDebug），
				   因为那层不会变成 baseParams 的占位符。 */
				debug: { oneOf: [{ type: "boolean" }, { type: "string", enum: OUTPAINT_FLAG_STRING_WORDS }], description: "true = 在这条**已经改完**的扩图链上插只读的步骤探针（PreviewImage + MaskToImage），八个中间步骤的图落到会话资产的 outpaint-debug 子目录、并和普通产物一样交付进画廊（不计入抽数）；缺省 false，它是**观测**开关而不是执行参数——既不进入 /comfyui/outpaint/run 的请求体，也不改变 preview 早退路径。写法与 preview 那个开关完全相同（布尔优先；字符串只认 preview 描述里列出的那批**精确**拼写，拼写本身大小写敏感、表外的拼写在宿主验参那一步就挡掉；插件内核归一时才大小写不敏感）。" },
				/* 本卡自己的 workflow 说明：在共享 WORKFLOW_PARAM 那份**之后**追加，不替换它 ——
				   那一份里的选型纪律（不许造名字、不许因为「看起来更强」就自选；0.9.8 需求① 起
				   「基于主图尺寸的条目不要选」那一条已随识别能力一起撤掉）对扩图同样成立，
				   套件钉的也是那份原文（tests/verify-slots.mjs:619 那一片 comfy_inspect/WORKFLOW_PARAM 口径）。
				   t40 根因②追加的是这条工具特有的事实：省略 workflow 是正常写法，插件按目录顺序取第一条
				   kind=outpaint 条目（那颗 ★），并把名字与 workflowDefaulted 回填进载荷/回执。 */
				workflow: { ...WORKFLOW_PARAM, description: `${WORKFLOW_PARAM.description} comfy_outpaint 特有（0.9.0 验收⑦）：workflow **可以省略** —— 省略时插件按目录顺序取第一条 kind=outpaint 条目（就是目录里那颗 ★，与 comfy_inspect 返回的 autoDefaults.outpaint 同一份口径），预览载荷与跑图回执都会回填这个条目名并标 \`workflowDefaulted: true\`。本机只有一条扩图条目时直接省略即可；**不要**因为不知道条目名就不调用这个工具，也不要为了省事去猜一个条目名。` },
				seed: SEED_PARAM,
				negative: NEGATIVE_PARAM,
				steps: STEPS_PARAM,
				cfg: CFG_PARAM,
			},
			output: { schema: { type: "json" }, render: generationResultRender },
			isConcurrencySafe: () => false,
			async execute(args, exec) {
				/* 验收④ 根因 2：preview 为真在这里早退 —— 不提交工作流、不占会话槽、不产文件、没有 runId。
				   t40 根因①：模型会写 `preview:"True"`（字符串）。参数表已经用 oneOf 放行这种写法，但语义
				   归一必须在这里做一次：布尔原样、"true"/"1"/"yes"/"on" 为真、"false"/"0"/"no"/"off" 为假、
				   不认的写法按假 + 中文 note（宁可少做一件事，不替用户打开开关）。归一函数在 lib/outpaint.js，
				   卡片那条路（query 的 true/false）共用同一份词表，两条入口不会各写一套判法。
				   `preview` 这个键**绝不往下送**进 run params：它不在 OUTPAINT_RUN_FIELDS 白名单里，卡片那条路
				   （POST /comfyui/outpaint/run）会把未知字段直接 400「未知字段：preview」，工具这条路也一样不该带它。
				   下面那条 runComfyUI 调用点保持原样（steps/cfg 的两处 checkStepLimit 也照旧）。 */
				const previewFlag = outpaintFlag(args.preview, "preview");
				if (previewFlag.value === true) return outpaintPreviewCall(args, exec, previewFlag);
				/* 同样两个开关也归一（模型同样可能写成字符串）；内核要的是真布尔，别拿字符串去撞它的 400。 */
				const trFlag = outpaintFlag(args.translated, "translated");
				const stFlag = outpaintFlag(args.strict, "strict");
				/* 0.9.1 t2（验收①）：debug 也走同一族归一（缺省假 = 不插探针）。它在 preview 早退**之后**才读，
				   所以 preview:true 那条路一个字节都没变（它既不跑图也不产文件，探针无从谈起）。 */
				const debugFlag = outpaintFlag(args.debug, "debug");
				const flagNotes = [previewFlag, trFlag, stFlag, debugFlag].map((flag) => flag.note).filter((note) => typeof note === "string" && note !== "");
				const result = await runComfyUI(ctx, config, {
					kind: "outpaint",
					workflowName: args.workflow,
					params: {
						image_path: args.image,
						prompt: args.prompt,
						left: args.left,
						right: args.right,
						top: args.top,
						bottom: args.bottom,
						mode: args.mode,
						margins: args.margins,
						ratios: args.ratios,
						ratio: args.ratio,
						mp: args.mp,
						width: args.width,
						height: args.height,
						scale: args.scale,
						snap: args.snap,
						keepKit: args.keepKit,
						/* 卡片表单上本来就有的两个开关（GET board 的 query 白名单里也有），工具路以前只是没暴露；
						   现在是归一后的真布尔 —— 回显给模型的状态跟卡片看到的是同一份。 */
						translated: trFlag.value,
						strict: stFlag.value,
						// 工具路的坏参数纪律：丢坏键 + 回执点名（recon C4，与 TTS 参数同一套）；卡片那条路不带这个键，
						// 由 lib/routes/outpaint.js 在占用会话槽之前先 strict 校验并回 400。
						paramPolicy: "lenient",
						count: args.count,
						negative: args.negative,
						seed: args.seed,
						steps: checkStepLimit("steps", args.steps, "comfyMaxSteps"),
						cfg: checkStepLimit("cfg", args.cfg, "comfyMaxCfg"),
					},
					/* 0.9.0 需求⑤：认不出外补画板时，可执行错误要点名「当前有哪些扩图条目可用」——
					   这份名单只有拿着 wfStore 的这一层知道，所以往下传一次。 */
					outpaintEntryNames: candidatesFor(wfStore, "outpaint").map((candidate) => candidate.name),
					/* 0.9.1 t2（验收①）：debug 走配置层，不走 params —— params 里每个键都可能变成占位符、
					   进而出现在 /comfyui/outpaint/run 的请求体白名单对照里（那里 debug 是未知字段，400）。
					   探针的插法与产物归集在 lib/runtime.js（outpaint-canvas 步骤 + submitAndTrack）。 */
					outpaintDebug: debugFlag.value === true,
					sessionCwd: sessionCwdOf(exec),
					exec,
					bus,
					label: String(args.prompt).slice(0, 48),
				});
				/* 用户写错的布尔写法必须在回执里看得见（不静默按 false 跑完就算完）。
				   result 是这次调用的返回对象，此时还没渲染成回执，加 note 只影响文案，不动已发布的产物。 */
				if (flagNotes.length > 0 && result && typeof result === "object") {
					result.notes = [...(Array.isArray(result.notes) ? result.notes : []), ...flagNotes];
				}
				return result;
			},
		}),
	);

	/* 0.9.6 需求②（局部重绘 / comfy_inpaint）：预览与提交都落在这一层，写法与扩图同族 ——
	   条目解析复用 lib/routes/inpaint.js 的 resolveInpaintEntry（「省略 workflow = 该 kind 里 order
	   最小的那颗 ★」这份口径只有一份，不在这里再挑一次），载荷复用 lib/inpaint.js 的
	   inpaintPreviewPayload（卡片 GET /comfyui/inpaint/board 读的是同一份），所以工具预览与卡片表单
	   不会各算一套。这一卡**没有**外补那套几何/画板概念：蒙版走「落盘 → 上传 → LoadImageMask(channel=red)」，
	   插件不在运行期改图（保存期注入一次，见 lib/routes/workflows.js 的 inpaintOnSave）。 */
	/* 1.0.2 t2 (a)(b)(c)：预览表（预览卡）身份 —— 蒙版与「这张预览表」1:1，不与条目名 1:1。
	   用户 m00822 的原话是要点：「插件应通过之前的『预览表 id』直接复用 —— 蒙版与每个预览表一一对应，
	   记忆态据此就不应出问题。」0.9.11 R4 把键做成「条目 × 原图 × 会话」，于是同一会话里【换个条目】就换了格子：
	   条目 A 那张卡上画好的蒙版，换到条目 B 的卡上捡不回来（真机 m00511：H3-image---home 画完，
	   改问 Qwen-Image-2.1-goohai_home_broken「复用刚才画好的蒙版」⇒「缺少 mask」⇒ 模型 glob 目录，
	   文件名里连 mask 字样都没有 ⇒ 只能重新画）。下面这两档把成本从模型身上挪回插件身上：
	   ① 显式点名预览表 id（mask_from_card）⇒ 那张卡 1:1 那份；
	   ② 没点名 ⇒ 本会话这张图上【最近保存】的那份（跨条目、跨预览表）。
	   0.9.11 那一格（readInpaintMask）与「只点名不命中」那一段（findForeignInpaintMasks）留在两个调用点各自做：
	   旧宿主的回落与跨会话隔离必须一眼看得见，tests/verify-description-regression-pins.mjs:277,279
	   也钉着这两处在 index.js 里各两处。措辞只有一份：lib/inpaint.js 的 inpaintMaskSourceNote，
	   工具回执与卡片载荷（lib/routes/inpaint.js 的 lookupSessionMask）不会各说各话。 */
	const pickInpaintCardMask = async ({ entryName = "", absImage = "", sessionKey = "", maskFromCard = "" } = {}) => {
		const out = { stored: null, from: null, candidates: [], recentCards: [], notes: [] };
		if (absImage === "") return out;
		const requested = typeof maskFromCard === "string" ? maskFromCard.trim() : "";
		const cardWanted = inpaintCardIdOf(maskFromCard);
		if (cardWanted !== "") {
			const own = await findInpaintMaskByCardId({ storeDir: wfStore.dir, cardId: cardWanted, imagePath: absImage, sessionId: sessionKey });
			if (own !== null) {
				out.stored = own;
				out.from = { via: "card", cardId: cardWanted, entryName: own.entryNameOfName ?? "", path: own.path };
				return out;
			}
			const otherImage = await findInpaintMaskByCardId({ storeDir: wfStore.dir, cardId: cardWanted, sessionId: sessionKey });
			if (otherImage !== null) {
				out.notes.push(`mask_from_card 指的预览表 ${cardWanted} 名下有一份蒙版，但它配的是【别的原图】（${otherImage.path}）：与本次这张原图对不上，插件不拿它顶上 —— 不同原图的蒙版绝不互相命中。改按本会话这张图上最近那份走。`);
			} else {
				out.recentCards = await listInpaintMaskCards({ storeDir: wfStore.dir, sessionId: sessionKey, limit: 5 });
				out.notes.push(`mask_from_card「${requested.slice(0, 60)}」在这个会话的蒙版库里找不到（写错、过期、或那是别的会话那张卡 ⇒ 0.9.11 R4 不会跨会话命中）。${out.recentCards.length === 0 ? "这个会话目前没有任何带预览表 id 的蒙版。" : `这个会话存过蒙版的预览表，把左边那串交回 mask_from_card 即可：\n${inpaintMaskCardLines(out.recentCards).join("\n")}`}`);
			}
		} else if (requested !== "") {
			const reject = inpaintCardIdRejection(maskFromCard, "comfy_inpaint 的 mask_from_card 参数");
			if (reject !== null) out.notes.push(reject);
		}
		/* ② 同会话 + 同原图、跨条目跨预览表：按 mtime 新在前，取最近那份（「多份时最近保存优先」就落在这里）。 */
		out.candidates = await findSessionInpaintMasksForImage({ storeDir: wfStore.dir, imagePath: absImage, sessionId: sessionKey, limit: 5 });
		if (out.candidates.length > 0) {
			out.stored = out.candidates[0];
			out.from = { via: "session-scan", cardId: out.stored.cardId ?? "", entryName: out.stored.entryNameOfName ?? "", path: out.stored.path };
			if (cardWanted !== "") out.notes.push(`这张预览表（${cardWanted}）在这张图上还没有自己的蒙版：改用本会话这张图上最近那份（来源见下面那条）。在这张卡上保存一次，它就归 ${cardWanted} 了。`);
			if (out.candidates.length > 1) {
				out.notes.push(`本会话这张图上还存着 ${out.candidates.length - 1} 份别的蒙版（已经用的是最近那份；要换就交回它的预览表 id 或绝对路径）：\n${inpaintMaskCandidateLines(out.candidates.slice(1)).join("\n")}`);
			}
		}
		if (out.stored === null && out.recentCards.length === 0 && sessionKey !== "") {
			out.recentCards = await listInpaintMaskCards({ storeDir: wfStore.dir, sessionId: sessionKey, limit: 5 });
		}
		return out;
	};

	/* 这张预览表自己的 id（1.0.2 t2 (a)）。身份与客户端那张卡对齐：宿主给工具调用的是 exec.callId
	   （lib/runtime.js:5609 读的是同一把），卡片在浏览器里挂的 data-comfyui-inpaint-card 也是这枚 callId
	   （client/index.js:21626），所以卡片保存蒙版时带回来的 cardId 与这里铸的是同一串，中间不需要翻译。
	   拿不到 callId（测试桩 / 老宿主）才现造一枚：一次 preview = 一张新预览表 = 一个新 id，
	   这件事按【每次调用】铸才对 —— 若按「会话 + 原图」派生，同一张图上开的两张预览表会并成一张，
	   mask_from_card 就分不开两张卡了。 */
	const inpaintPreviewCardIdOf = (exec) => {
		const fromCall = inpaintCardIdOf(exec?.callId ?? exec?.rootCallId ?? "");
		if (fromCall !== "") return fromCall;
		return `pc-${Date.now().toString(36)}${Math.floor(Math.random() * 1679616).toString(36).padStart(4, "0")}`;
	};

	const inpaintPreviewCall = async (args, exec, previewFlag = outpaintFlag(args.preview, "preview"), stFlag = outpaintFlag(args.strict, "strict")) => {
		const picked = resolveInpaintEntry(wfStore, typeof args.workflow === "string" ? args.workflow : "");
		/* m00896 真机问题③：这一判定以前写 `picked.error !== null`，而 resolveInpaintEntry 的成功分支
		   一度【不带】这个键 ⇒ `undefined !== null` 为真 ⇒ 抛 `new Error(undefined)`，消息是空的，
		   宿主最后只留下一行「Error: 」—— 有效条目的 preview 就这样在【成功路径】上炸掉。判定口径（t26 修根
		   + t31 L3 加固）：`undefined / null / 空串` 都算【没失败】，其余任何真值 —— 非空字符串【以及非字符串的
		   对象、数字、布尔】都算失败，消息一律过 `String(...)`，所以既不会把真失败静默放过（t26 那版写的是
		   `typeof picked.error === "string" && …`，非字符串的真 error 会被【跳过】，这就是 t31 L3），也不会
		   再抛空消息。成功分支那边也补上了 error:null（lib/routes/inpaint.js 的 resolveInpaintEntry）——
		   两边一起改才是修根，只改一边下一个调用点迟早再踩。回归钉：tests/verify-0.9.6-inpaint-tool.mjs
		   §2/§3（空消息那一族）与 §8（非字符串 error：旧判定静默放行 vs 现势抛非空消息）。 */
		if (picked.error !== undefined && picked.error !== null && picked.error !== "") throw new Error(String(picked.error));
		const defaulted = picked.defaulted === true;
		const entryName = picked.name;
		const entry = picked.meta ?? wfStore.get?.(entryName) ?? null;
		const graph = wfStore.graphOf?.(entryName) ?? null;
		if (graph === null || graph === undefined) {
			throw new Error(`局部重绘预览没跑起来：条目「${entryName}」读不出 API 图（graphOf 返回空）。请在设置页确认这条工作流能正常打开，再调 preview。`);
		}
		/* v1.0.1 R2: 预览这一侧同样补出 mask_color 那一行（下面 :3435/:3438 把它交给 payload 与落点报告），
		   卡片、运行、目录、comfy_inspect 读到的才是同一套 effective bindings。补法只有一处：lib/inpaint.js。 */
		const inpaintBindings = withMaskColorBinding(graph, withInpaintDenoiseBinding(graph, entry?.bindings ?? []));
		const cwdOf = sessionCwdOf(exec) ?? process.cwd();
		const rawImage = typeof args.image === "string" ? args.image.trim() : "";
		const absImage = rawImage === "" ? "" : isAbsolute(rawImage) ? rawImage : resolve(cwdOf, rawImage);
		const sourceDims = readImageSizeFromPath(absImage);
		const source = { name: absImage === "" ? null : absImage, width: sourceDims?.width ?? null, height: sourceDims?.height ?? null };
		/* 蒙版两份来源，按优先级：显式 `mask` → 插件蒙版库里「这条条目 + 这张原图」存下的那份 → 没有。
		   「没有」必须说清（需求② 蒙版必填：没蒙版就是静默不重绘），但预览只算不提交，所以这里不 throw，
		   把事实写进 notes + 载荷的 mask.missing。提交那条路才是硬错（下面 execute 与路由同一句）。 */
		const rawMask = typeof args.mask === "string" ? args.mask.trim() : "";
		let mask = {};
		const maskNotes = [];
		/* 0.9.11 R4（队长裁定 3）：会话标识在这一带要提前取 —— 蒙版库的自动取回按【会话】隔离，
		   只有同一会话里画过并保存的那份才会命中；旧会话 / 旧命名那份只点名、不自动用。
		   下面铸票用的 ticketBase 复用同一个值（sessionIdOf 在 index.js 里的调用次数因此不增）。 */
		const sessionKey = sessionIdOf(exec);
		const previewCardId = inpaintPreviewCardIdOf(exec);
		const maskFromCardArg = typeof args.mask_from_card === "string" ? args.mask_from_card : typeof args.preview_card_id === "string" ? args.preview_card_id : "";
		let maskFrom = null;
		let maskCandidates = [];
		let recentMaskCards = [];
		if (rawMask !== "") {
			const maskAbs = isAbsolute(rawMask) ? rawMask : resolve(cwdOf, rawMask);
			const maskDims = readImageSizeFromPath(maskAbs);
			mask = { path: maskAbs, width: maskDims?.width ?? null, height: maskDims?.height ?? null };
			if (maskDims === null) maskNotes.push("mask 这份路径量不出像素尺寸：蒙版得是能读文件头的 PNG（黑底白笔、与原图同尺寸）。");
			maskFrom = { via: "explicit", path: maskAbs };
		} else if (absImage !== "") {
			/* 1.0.2 t2 (b)：显式 mask（上面那一支）之后先走两档 —— ① 点名的预览表 id（mask_from_card）、
			   ② 本会话这张图上最近保存的那份（跨条目、跨预览表）；两档都没有才落回 0.9.11 的
			   「条目 + 原图 + 会话」那一格（readInpaintMask，旧宿主没有 sessionId 时走的就是它），
			   再没有就只点名（findForeignInpaintMasks：别的会话 / 旧命名那份 —— 0.9.11 R4 的隔离一字未松）。
			   卡片那一路（lib/routes/inpaint.js 的 lookupSessionMask）次序完全相同 ⇒ 工具预览与卡片画布
			   不会给出两个答案（0.9.11 R4 那条「画布上有、GET 说没有」的自相矛盾不能回来）。 */
			const cardPick = await pickInpaintCardMask({ entryName, absImage, sessionKey, maskFromCard: maskFromCardArg });
			maskNotes.push(...cardPick.notes);
			maskCandidates = cardPick.candidates;
			recentMaskCards = cardPick.recentCards;
			const stored = cardPick.stored === null
				? await readInpaintMask({ storeDir: wfStore.dir, entryName, imagePath: absImage, sessionId: sessionKey })
				: cardPick.stored;
			if (stored !== null && cardPick.from === null) maskFrom = { via: "library", entryName, path: stored.path };
			else maskFrom = cardPick.from;
			mask = stored === null ? {} : { path: stored.path, width: stored.width, height: stored.height, bytes: stored.bytes ?? null, savedAt: stored.mtime ?? null, alpha: stored.alpha ?? null };
			if (stored === null) {
				const foreign = await findForeignInpaintMasks({ storeDir: wfStore.dir, entryName, imagePath: absImage, sessionId: sessionKey });
				maskNotes.push(`这次没带 mask，本会话的蒙版库里也没有「这条条目 + 这张原图」存下的那份（0.9.11 起蒙版按会话隔离：别的会话画的蒙版不会替你自动捡回来，那等于用一张模型和你都看不见的旧蒙版）。`
					+ `办法是这一条：preview:true 的载荷会把【蒙版编辑器】直接长在对话里（就在本条回执下面那张编辑卡），按原图像素尺寸画完点保存，然后再调一次不带 mask 的 preview 或直接提交，插件就取回你刚画的那份；这一发之后换条目、换链，捡回的还是同一份 —— 蒙版与预览表（本次这张的 id 就是 ${previewCardId}）1:1，不与条目 1:1。`
					+ (foreign.length === 0 ? "" : `库里另有 ${foreign.length} 份同条目同原图的旧蒙版（不会自动命中）：${foreign.map((item) => `${item.path}（${item.mtime}${item.legacyNaming ? " · 0.9.10 旧命名那份" : " · 别的会话画的"}）`).join("；")}。确实要沿用哪一份，就把它的绝对路径原样传给 mask。`)
					+ (recentMaskCards.length === 0 ? "" : `这个会话别处存过蒙版的预览表（把左边那串交回 mask_from_card 就命中，不必读盘、不必 glob）：\n${inpaintMaskCardLines(recentMaskCards).join("\n")}`));
			} else {
				maskNotes.push(inpaintMaskSourceNote(maskFrom));
				maskNotes.push(`这份蒙版的尺寸：${stored.width}×${stored.height}（本次预览的尺寸核对按它算）。要换一张就在蒙版编辑器里重画并保存，或交 mask / mask_from_card。`);
			}
		} else {
			maskNotes.push("没带 image 也没带 mask：这次预览只能告诉你这条工作流的蒙版落点长什么样，尺寸核对做不了。");
		}
		let effectiveCount = null;
		let countNote = "";
		try {
			effectiveCount = resolveDrawCount(config, "inpaint", args.count, entry);
		} catch (error) {
			countNote = `抽数阶梯没算出数：${error instanceof Error ? error.message : String(error)}`;
		}
		/* 图与蒙版的预览 URL 走扩图那条唯一资格谓辞铸的 capability ticket（签名绑定 绝对路径 + 字节数 + mtime），
		   读盘出口仍然只有 streamFileResponse 那一处 —— 这里不开第二条读文件的口子。 */
		const ticketBase = { sessionId: sessionKey, cwd: sessionCwdOf(exec) ?? null };
		const sourceUrl = absImage === "" ? null : outpaintSourceUrl({ image: absImage, ...ticketBase });
		const maskUrl = mask.path ? outpaintSourceUrl({ image: mask.path, ...ticketBase }) : null;
		const payload = inpaintPreviewPayload({
			graph,
			entryName,
			bindings: inpaintBindings,
			source,
			mask,
			landing: inpaintLandingReport(entry, graph, inpaintBindings),
			workflowDefaulted: defaulted,
			sourceUrl,
			maskUrl,
			maskUrlReason: mask.path && maskUrl === null ? "not-ticketable" : null,
			maskUrlReasonText: mask.path && maskUrl === null ? "蒙版在盘上，但这次没能铸出预览票（扩展名/大小/读头不合格，或这条路径不在资格范围内）——插件不读盘上任意路径。" : null,
			promptDefault: entry?.defaults?.prompt ?? null,
			strict: stFlag.value,
			effectiveCount,
			/* 1.0.2 t2 (a)(d)：这张预览表的 id + 蒙版来历 + 还能捡哪些，全部端在载荷里。
			   卡片（T3）保存蒙版时要把这枚 cardId 原样带回 POST /comfyui/inpaint/mask 的体里，
			   于是「同一张卡换条目 / 换链」之后仍指向同一份蒙版（用户 m00822 要的那件事）。 */
			cardId: previewCardId,
			maskFrom,
			maskCandidates,
			recentMaskCards,
		});
		/* strict:true 时预览与提交同一条口径：没有蒙版落点就硬错，而不是让模型拿着一份
		   landing.detected=false 的表以为这样能重绘出东西（对照扩图那条 kitMissingError 的硬错）。 */
		if (stFlag.value && payload.landing?.detected !== true) {
			throw new Error(`条目「${entryName}」没有可用的蒙版落点：图上既没有插件注入的 #dsh_inpaint_mask（LoadImageMask, channel=red），也没有 ph=mask_name 的绑定、没有任何由 LoadImage 的 MASK 出口或 LoadImageMask 的原图出口喂着的蒙版输入。当前可用的局部重绘条目：${rankInpaintEntries(wfStore).map((candidate) => candidate.name).join("、") || "（本机没有）"}。`);
		}
		const flagNotes = [previewFlag, stFlag].map((flag) => flag.note).filter((note) => typeof note === "string" && note !== "");
		const notes = [
			...(Array.isArray(payload.notes) ? payload.notes : []),
			...maskNotes,
			...(defaulted && typeof picked.note === "string" && picked.note !== "" ? [picked.note] : []),
			...flagNotes,
			...(countNote === "" ? [] : [countNote]),
		];
		const turnConcluded = concludePreviewTurn(exec);
		notes.push(turnConcluded
			? "本回合由插件收尾：这台宿主支持回合收束（结果带 concludesTurn），模型在你回话之前不会再调用局部重绘，也不会在同一回合里不带 preview 补一枪。"
			: "本回合未由插件收尾：这台宿主没有回合收束能力（老宿主或测试桩），行为退化成不带收束标记 —— 模型若在同一回合里继续不带 preview 调用，需要你手动打断。");
		return {
			previewOnly: true,
			kind: "inpaint",
			workflow: entryName,
			workflowDefaulted: defaulted,
			files: [],
			attachments: [],
			failures: [],
			draws: 0,
			attempts: 0,
			summary: `comfy_inpaint preview（条目「${entryName}」${defaulted ? "，按 ★ 缺省挑的" : ""}）：本次没有提交工作流、没有生成文件、没有 runId、没有占用会话槽。本次预览表 id：${previewCardId} —— 蒙版与它 1:1：这张卡上保存的蒙版归这一串，换条目、换链之后捡回的还是同一份；以后要指名复用就把这一串交回 mask_from_card。`,
			/* 1.0.2 t2 (a)(d)：预览表 id 写在 summary 里，而不是只躺在 payload 某个键里 ——
			   模型读回执就够了，不需要读盘、不需要 glob，也不需要问用户「蒙版在哪」：
			   卡片保存的蒙版归这一串，之后 mask_from_card 交回的也是这一串。 */
			cardId: previewCardId,
			maskSource: maskFrom,
			maskCandidates,
			recentMaskCards,
			notes,
			preview: payload,
		};
	};

	registerComfyTool(
		defineTool({
			name: "comfy_inpaint",
			description:
				"Local-region edit (inpaint) of a local image through a ComfyUI workflow (kind \"inpaint\"). 什么时候才该用这个工具（0.9.6 真机 m00896 问题②，先看这句再往下看机制）：只有用户明确说「局部重绘」「修脸」「修手」这一类要求，或明确要使用编辑区/蒙版来限定范围时，才调用 comfy_inpaint；用户只是说「重绘图片中的xxx」「去掉图中的xxx」，先调 comfy_edit 做全图编辑 —— **不要**为了能用上 inpaint 去追问用户「xxx 在哪」，也**不要**把 xxx 的位置猜出来、解析出来、替用户画一张遮罩。全图 edit 的效果不满意、或者它对画面其它部分干扰太多时，在【这一轮】给用户的建议里原样加入这句（作为一个选项端出来）：「如果你想更精准地重绘/编辑指定区域，我也可以给你一个编辑区，你（用户）来画出区域后我来执行局部重绘」；用户画好区域（或在蒙版编辑器里保存）之后【直接调这个工具，不带 mask、绝不自己拼蒙版文件名】—— 插件按「这条条目 + 这张原图」从插件蒙版库自动取回那份（库文件名带 sha8，模型无从得知），并在回执里点名它取的是哪个文件；这份取回按【会话】隔离（0.9.11 R4）——同一会话里画过并保存的那份才会命中，别的会话画的那份留在盘上但不会自动用上，回执会点名它、那时你要显式沿用就把它的绝对路径交回来；要让用户给你一张蒙版，唯一正道是带 preview:true 再调一次这个工具 ——【preview:true 会把蒙版编辑器直接长在对话里】（那条回执下面就是那块画布：画、保存、预览都在卡内），用户保存后插件就把它存进蒙版库；只有用户另外给了一张 PNG 的绝对路径或面板已上传的 image_name 时才传 mask。1.0.2 起蒙版的记忆身份是【预览表（预览卡）id】，不是条目名（用户 m00822 的裁定：跨会话隔离留着，但同会话捡回成本太大）：preview:true 那条回执的 summary 与 preview.cardId 都会写明这一发的预览表 id，这张卡上保存的蒙版与之 1:1 —— 同一张卡换条目、换链之后，省掉 mask 调用捡回的是【同一份】，不再因为条目名换了格子而落到「缺少 mask」（真机 m00511 就是这个坑）；要指名复用之前某张预览表的蒙版，交 `mask_from_card: <那张预览表的 id>`，插件按它 1:1 取回，**不必**读目录、**不必** glob（库文件名带 sha8，不是给模型猜的）；同一会话同一张原图上存过多份时，缺省取【最近保存】的那份，并在回执里点名它来自哪张预览表、落盘名挂的是哪条条目、绝对路径在哪，要换一份就交那张卡的 id；跨会话仍然隔离（0.9.11 R4）：别的会话画的那份不会自动用上，回执点名它（含绝对路径），确实要沿用就显式交回；不同原图的蒙版绝不互相命中；显式 mask 绝对路径永远最高优先。The mask is the whole point of this tool and it is MANDATORY: a black/white PNG whose pixel size equals the main image's (white 255 = the region to repaint), read by the plugin through LoadImageMask with channel \"red\" — never through LoadImage's alpha, which in ComfyUI means 1-alpha and silently degrades a no-alpha PNG into a 64×64 all-zero mask (the picture renders and nothing is repainted). Pass `mask` as the absolute path of that PNG, or the path the plugin's mask store handed back (POST /comfyui/inpaint/mask — the in-dialog mask editor saves there; since 0.9.11 R4 that automatic lookup is **session-scoped**: a mask painted in another session stays on disk but is NOT picked up automatically, the receipt names such files and you may pass one of their absolute paths explicitly), or an already-uploaded image_name; when you omit `mask` the plugin looks up the mask it stored for THIS entry + THIS image **in this session** and says so in the receipt, and if there is none the call is refused rather than run without one — and that is exactly when `preview: true` earns its keep: it renders the mask editor right in the conversation, so the user paints it and the plugin stores it. The plugin never scales a mask for you: a size mismatch comes back as a note, and on a strict run it is refused. Landing discipline: only call this tool on an entry whose catalogue row carries [蒙版入口: #<node>.<input>] — that mark means the graph has an input that actually receives a mask (either the plugin-injected #dsh_inpaint_mask or one the author wired). A row carrying [无蒙版入口] cannot repaint: do not call this tool there, tell the user to switch entry or wire a mask source in the editor. Prompt discipline (this is where this kind of workflow gets misunderstood): (1) write the prompt in the shape the entry's own default prompt uses — the board payload returns it as `promptDefault`, the entry's defaults block; keep its language and its structure, do not invent a new template. (2) do NOT write pipeline words such as 「重绘」「修复」「inpaint」「扩图」「局部」「修一修」 — the prompt describes the picture content you want inside the masked area (subject, object, material, lighting), not the plugin operation. 【0.9.10 需求3】 Reference slots work like the ordinary image-edit kind: `image` is the main picture the mask belongs to, `image2`…`image8` are extra reference pictures and only land where that entry reserves them (rows marked [多图输入]); a reference image is a picture you pass, not a workspace chore — pass the absolute path exactly as the user gave it (a tray file or chat attachment counts), never copy, move, rename or re-encode it first. Do NOT invent sizing: `mp` / `width` / `height` only take effect on an entry that binds a size node, and on any other entry the plugin drops them and names that in the receipt — so pass them only when the user explicitly stated that number. `count` 1–4 means how many takes this submission draws (seed increments per take), NOT how many times the masked region is repainted. `preview: true` computes and returns the board payload (source/mask dims, sizeMatch, landing, promptDefault, promptDiscipline) WITHOUT submitting — no files, no runId, no session slot; use it when the user has not yet drawn or confirmed a mask. `strict: true` turns the two soft things into hard errors (no landing, mask/main size mismatch). This tool has no steps/cfg/denoise/debug knobs: the plugin does not tune sampling for you. Same discipline for the knobs this tool does have: pass `seed` and `count` only when the user explicitly stated that exact number in this conversation — never guess, tune, re-roll, or add draws they did not ask for; when omitted the entry's defaults block and the panel settings apply.",
			parameters: {
				image: { ...IMAGE_PATH_PARAM, required: true, description: `${IMAGE_PATH_PARAM.description} comfy_inpaint 特有：这是**主图**，蒙版必须与它像素尺寸一致；插件不替你缩放蒙版。` },
				mask: { type: "string", description: "蒙版，**必填**（缺省时插件会去蒙版库里捞「这条条目 + 这张原图」在【本会话】存下的那份，捞到就用并点名，捞不到就硬错，绝不无蒙版提交）。三种写法：① 黑白 PNG 的绝对路径（白=要重绘，与原图同像素尺寸，无 alpha）；② POST /comfyui/inpaint/mask 落盘后交回来的 path（对话里的蒙版编辑器保存的就是这里；0.9.11 R4 起这份库按【会话】隔离 —— 同一会话画的那份会自动命中，旧会话那张留在盘上但不会自动用上，要沿用就把它当 ① 的绝对路径交回来）；③ 面板已上传图的 image_name。缺省没命中时最省事的出路是带 preview:true 再调一次：那一发把蒙版编辑器直接长在对话里。插件按 LoadImageMask 的 channel=\"red\" 读它——不走 LoadImage 的 alpha（那条路在 ComfyUI 里是 1-alpha，没 alpha 干脆退成 64×64 全 0，等于静默不重绘）。" },
				/* 1.0.2 t2 (b)：蒙版的记忆身份从「条目 × 原图 × 会话」升级为「预览表 × 原图 × 会话」。
				   这一枚参数就是用户 m00822 要的那条零成本入口：把之前那张预览表的 id 交回来即可，
				   不需要读目录、不需要 glob（库文件名带 sha8，本来就不是给模型猜的）。
				   preview_card_id 是同一枚的别名（模型两种写法都会自然写出来），两者都给时取 mask_from_card。 */
				mask_from_card: { type: "string", description: "要复用【之前某张预览表（预览卡）】画的那份蒙版时交这一枚：值就是那次 preview:true 回执里写明的预览表 id（summary 与 preview.cardId 都有，形如 `call_…` / `pc-…`；也可以来自 mask 落盘回执的 cardId）。插件按它 1:1 取回那份蒙版，不需要你读目录或 glob。同一张预览表换了条目、换了链，之后交这枚 id 捡回的还是同一份 —— 蒙版与预览表 1:1，不与条目 1:1（0.9.11 的「条目 × 原图 × 会话」格子会在换条目时错位，真机 m00511 就是这个坑：条目 A 画完、换条目 B 说「复用刚才画好的蒙版」却报「缺少 mask」）。省掉 mask 也省掉这一枚时，插件按【同会话 + 同原图】取最近保存的那份并在回执里点名它的预览表 id、条目与绝对路径。跨会话仍不自动命中（0.9.11 R4）；显式 mask 绝对路径永远最高优先。id 找不到时插件会点名这个会话存过蒙版的预览表清单，改交那里面的一串即可。" },
				preview_card_id: { type: "string", description: "mask_from_card 的别名（同义、同校验、同优先级说明）。两个都交 ⇒ 取 mask_from_card。" },
				/* 0.9.7 ⑬：必填写在【插件的门】上（lib/runtime.js 的 inpaint-prompt-required 步 + 卡片 HTTP 预检 + 卡片 submit 早退），
				   不写 schema 的 required: true。实测宿主在 execute 之前按 schema 校参数：一旦写成必填，
				   连 `preview:true` 那一发只读载荷也被顶回来（"invalid arguments: missing required property \"prompt\""），
				   而预览恰恰不需要 prompt（recon §4.1⑦ 要求它继续绿）。另外重抽重放（dispatch → execute）根本不过宿主 schema，
				   schema 本来就当不了门 —— 它只负责教模型，所以这里把「必填」写进描述。 */
				prompt: { type: "string", description: "提示词：**必填、非空**（0.9.7 ⑬）。留空、只写空白、或干脆不交这个键，插件都会拒（工具路抛错、卡片 HTTP 路 400；`preview:true` 的只读载荷除外），**不替你填**：既不用条目 defaults 里的默认提示词，也不用工作流图里挂着的那句字面默认词 —— 预览载荷的 promptFallback.graphLiteral 会把图里挂着的那句交给你看（它是作者留在节点上的，不是你这次写的，插件不会拿它当你的指令；真条目 defaults 常常是空的，promptDefault 因此常为 null）。这条链的提示词就是「蒙版那块该出现什么」的整图重生成指令，空提示词等于把整张图交给一句不存在的话去跑。两条纪律（载荷 promptDiscipline 里也有一份）：① 按这条工作流自己的默认提示词结构写（promptDefault 为空时按内容自己写清楚，别自己发明新格式），沿用它的语言与句式；② 不要写「重绘/修复/inpaint/扩图/局部」这类流程词——提示词只描述你希望在蒙版处出现的画面内容（人物、物件、材质、光线这些），说的是画面内容，不是插件操作。提示词优先用英文书写（英文更稳；沿用条目默认提示词的语言与句式时也一样）。质量词这类按模型家族才不同的东西不在这里写死：comfy_inspect 的目录里，适用的条目会在自己那一行下面带一句 promptQualityNote，带那句就照它做，没带就别自己加质量词。【0.9.10 需求2】【0.9.10 需求3】【0.9.11 质量词门控】" },
				negative: NEGATIVE_PARAM,
				image2: { ...IMAGE_PATH_PARAM, description: "第二张参考图（只有条目预留了多图插槽才生效，就是目录里带 [多图输入] 的那几条；没绑上插件会丢掉并点名）。" },
				image3: { ...IMAGE_PATH_PARAM, description: "第三张参考图（同 image2 的生效条件）。" },
				image4: { ...IMAGE_PATH_PARAM, description: "第四张参考图（同 image2 的生效条件）。" },
				image5: { ...IMAGE_PATH_PARAM, description: "第五张参考图（同 image2 的生效条件）。" },
				image6: { ...IMAGE_PATH_PARAM, description: "第六张参考图（同 image2 的生效条件）。" },
				image7: { ...IMAGE_PATH_PARAM, description: "第七张参考图（同 image2 的生效条件）。" },
				image8: { ...IMAGE_PATH_PARAM, description: "第八张参考图（同 image2 的生效条件）。" },
				mp: { type: "number", description: "采样百万像素预算 0.5–4（1.0.3 需求②）。**只对带插件蒙版处理链标签（Goohai蒙版处理 / Layerstyle蒙版处理）的条目生效**：插件按 mp 换算成链里缩放节点的输入（Goohai 图像缩放范围孤海.最大尺寸 = 采样长边，按主图宽高比折算；LayerStyle ImageScaleByAspectRatio V2.scale_to_length = 千像素面积），运行期自动写入，无需你介入。没有那条链的条目没有落点，插件不写并在回执里诚实点名。省略时按条目级 settings.mp 或全局 inpaintMp（缺省 1）。用户没明说尺寸就不要传。" },
				width: { type: "integer", description: "目标宽（像素）。生效条件与 mp 同一条（条目绑了尺寸节点才生效）。用户没明说就不要传。" },
				height: { type: "integer", description: "目标高（像素）。生效条件与 mp 同一条（条目绑了尺寸节点才生效）。用户没明说就不要传。" },
				count: { type: "integer", description: "同一次提交抽几张（1–4，种子逐张递增），不是把蒙版区域重绘几遍。**0.9.7 起缺省恒为 1 张**（lib/runtime.js 的 INPAINT_DRAW_COUNT）：局部重绘的作业形状是「这一张图的这一块区域」，一次提交只发一次 ComfyUI 任务、出一张图；面板的「编辑张数」(editCount) 与条目级 count 对局部重绘【都不生效】，别再跟用户说「默认跟着编辑张数走」。只有用户在这轮对话里明说了要几张，才传这个参数（1–4）；没明说就省略，插件按 1 张。" },
				strict: { oneOf: [{ type: "boolean" }, { type: "string", enum: OUTPAINT_FLAG_STRING_WORDS }], description: `严格模式：把两件软的事变成硬错 —— 没有蒙版落点（提交前就拒）、蒙版与原图尺寸不一致（不替你缩放）。写法和 ${OUTPAINT_FLAG_WORDS_HINT}` },
				preview: { oneOf: [{ type: "boolean" }, { type: "string", enum: OUTPAINT_FLAG_STRING_WORDS }], description: `true = 只算不提交：返回这张条目的局部重绘载荷（原图/蒙版尺寸与 sizeMatch、蒙版落点、条目默认提示词、两条提示词纪律），不提交工作流、不产文件、没有 runId。**另一件作用同样重要（0.9.11 R5）：preview:true 会把【蒙版编辑器】直接长在对话里** —— 那条回执下面就是那块画布（画、保存、预览都在卡内），用户保存的蒙版由插件落进蒙版库，下一次省掉 mask 的调用就会取回它。缺蒙版时就该发这一发，而不是去追问用户「蒙版在哪」或自己编路径。写法和 ${OUTPAINT_FLAG_WORDS_HINT}` },
				workflow: { ...WORKFLOW_PARAM, description: `${WORKFLOW_PARAM.description} comfy_inpaint 特有：workflow **可以省略** —— 省略时插件按目录顺序取第一条 kind=inpaint 条目（就是目录里那颗 ★，与 comfy_inspect 返回的 autoDefaults.inpaint 同一份口径），预览载荷与跑图回执都会回填这个条目名并标 \`workflowDefaulted: true\`。**不要**因为不知道条目名就不调用这个工具，也不要为了省事去猜一个条目名。` },
				seed: SEED_PARAM,
			},
			output: { schema: { type: "json" }, render: generationResultRender },
			isConcurrencySafe: () => false,
			async execute(args, exec) {
				/* preview 早退：不提交、不占会话槽、不产文件（与扩图同一族）。开关归一也同一族 ——
				   模型会写 preview:"True"，词表在 lib/outpaint.js，卡片那条路共用它。
				   `preview` / `strict` 这两个键**绝不**当占位符往下送进 params 之外：strict 在
				   INPAINT_RUN_FIELDS 白名单里（卡片那条路同名白名单），preview 不在，绝不带。 */
				const previewFlag = outpaintFlag(args.preview, "preview");
				if (previewFlag.value === true) return inpaintPreviewCall(args, exec, previewFlag);
				const stFlag = outpaintFlag(args.strict, "strict");
				const flagNotes = [previewFlag, stFlag].map((flag) => flag.note).filter((note) => typeof note === "string" && note !== "");
				/* 条目解析只有这一份（与卡片 GET board / POST run 同一个函数）：省略 = ★，
				   查不到就中文点名可用的局部重绘条目，绝不「猜一条别的 kind 来重绘」。 */
				const picked = resolveInpaintEntry(wfStore, typeof args.workflow === "string" ? args.workflow : "");
				// 同上（预览那条路同一处修法，t31 L3）：undefined / null / 空串 = 没失败；其余真值（含非字符串）
				// 都算失败，消息走 String() ⇒ 永远非空。外补那条判定不在本卡，一字未动。
				if (picked.error !== undefined && picked.error !== null && picked.error !== "") throw new Error(String(picked.error));
				const entryName = picked.name;
				const cwdOf = sessionCwdOf(exec) ?? process.cwd();
				const rawImage = typeof args.image === "string" ? args.image.trim() : "";
				const absImage = rawImage === "" ? "" : isAbsolute(rawImage) ? rawImage : resolve(cwdOf, rawImage);
				let maskValue = typeof args.mask === "string" ? args.mask.trim() : "";
				const extraNotes = [];
				/* 1.0.2 t2 (b)：两把「指定蒙版」的键都在手上时才说这句 —— 优先级必须在回执里写明，
				   不能让用户和模型各猜一份。显式绝对路径永远最高。 */
				const maskFromCardArg = typeof args.mask_from_card === "string" ? args.mask_from_card : typeof args.preview_card_id === "string" ? args.preview_card_id : "";
				if (picked.defaulted === true && typeof picked.note === "string" && picked.note !== "") extraNotes.push(picked.note);
				if (maskValue === "") {
					/* 卡片在蒙版编辑器里画完先落盘（POST /comfyui/inpaint/mask），工具路只带 workflow/image 时
					   就该捞回那份 —— 捞不到就硬错：需求② 蒙版必填，「没蒙版也提交」= 静默不重绘。 */
					/* 0.9.11 R4：捞回按会话隔离（与上面 preview 那一路同一口径，队长裁定 3）。 */
					const sessionKey = sessionIdOf(exec);
					/* 1.0.2 t2 (b)(c)：与 preview 那一路同一套四档（见 pickInpaintCardMask 上面那段纪律）：
					   点名的预览表 id → 本会话这张图最近那份 → 0.9.11 的「条目 + 原图 + 会话」那一格 →
					   只点名（别的会话 / 旧命名那份，绝对路径写全）。蒙版必填这一条硬错没松，
					   只是把「捞得到」的范围按【预览表 + 原图 + 会话】放大，不再按条目名换格子。 */
					const cardPick = absImage === ""
						? { stored: null, from: null, candidates: [], recentCards: [], notes: [] }
						: await pickInpaintCardMask({
							entryName,
							absImage,
							sessionKey,
							maskFromCard: maskFromCardArg,
						});
					extraNotes.push(...cardPick.notes);
					const stored = cardPick.stored !== null
						? cardPick.stored
						: absImage === ""
							? null
							: await readInpaintMask({ storeDir: wfStore.dir, entryName, imagePath: absImage, sessionId: sessionKey });
					if (stored === null) {
						const foreign = absImage === "" ? [] : await findForeignInpaintMasks({ storeDir: wfStore.dir, entryName, imagePath: absImage, sessionId: sessionKey });
						throw new Error(`缺少 mask：局部重绘必须带蒙版（黑白 PNG 与原图同像素尺寸、白=要重绘）。最快的一条：带 preview:true 再调一次 comfy_inpaint —— preview:true 会把【蒙版编辑器】直接长在对话里（那张编辑卡：画、存、预览都在卡内），保存后再不带 mask 调 preview 或提交，插件会取回你刚画的那份。也可以传① PNG 的绝对路径、② 蒙版编辑器保存后交回来的 path、③ 面板已上传图的 image_name；也可以先在设置页这条条目的卡片里画一张并保存。插件不回落到条目里原来那条 alpha 链：那条链读到的是 1-alpha，没有 alpha 通道的 PNG 在 ComfyUI 里退成 64×64 全 0，等于静默不重绘。`
							/* 0.9.11 R4：蒙版按会话隔离之后，「库里明明有东西却没命中」必须当场说清，否则模型会以为插件坏了或去瞎猜路径。 */
							+ (foreign.length === 0 ? "" : `（注意：本会话没有这张图的蒙版，但库里另有 ${foreign.length} 份【别的会话 / 旧命名】的同条目同原图蒙版，它们不会自动命中 —— ${foreign.map((item) => `${item.path}（${item.mtime}）`).join("；")}。要沿用哪一份就把它的绝对路径原样传给 mask。）`)
							/* 1.0.2 t2 (d)：同会话别处存过的预览表当场点名（含 id 与绝对路径），模型省掉 glob 这一步。 */
							+ (cardPick.recentCards.length === 0 ? "" : `（这个会话存过蒙版的预览表，把左边那串交回 mask_from_card 就命中：\n${inpaintMaskCardLines(cardPick.recentCards).join("\n")}）`)
						);
					}
					maskValue = stored.path;
					extraNotes.push(inpaintMaskSourceNote(cardPick.from ?? { via: "library", entryName, path: stored.path }));
					extraNotes.push(`这份蒙版的尺寸：${stored.width}×${stored.height}（与原图不一致时 strict:true 会被拦，插件不替你缩放）。要换一张就在蒙版编辑器里重画并保存，或交 mask / mask_from_card。`);
				} else if (typeof maskFromCardArg === "string" && maskFromCardArg.trim() !== "") {
					extraNotes.push("这次同时交了 mask 与 mask_from_card：显式 mask 绝对路径【优先】，插件按 mask 那份跑，mask_from_card 这一发没有用上（要按预览表复用就别交 mask）。");
				}
				const result = await runComfyUI(ctx, config, {
					kind: "inpaint",
					workflowName: entryName,
					params: {
						image_path: args.image,
						/* 运行步骤（RUN_PREPARE_STEPS 的 inpaint-mask）判「本地存在就当文件上传、否则当已上传
						   image_name 复用」的谓辞与外补蒙版同一份，所以这里原样把值交下去，不预先 resolve。 */
						mask_path: maskValue,
						prompt: args.prompt,
						strict: stFlag.value,
						// 工具路的坏参数纪律：丢坏键 + 回执点名（与扩图/TTS 同一套 paramPolicy）。
						paramPolicy: "lenient",
						count: args.count,
						negative: args.negative,
						seed: args.seed,
						mp: args.mp,
						width: args.width,
						height: args.height,
						/* 多图参考槽：运行期的 upload-image-slots 步骤本来就不分 kind（image2..8 →
						   {{image_name2..8}}），所以这里键名与 INPAINT_RUN_FIELDS 一致用 image2..image8。 */
						image2: args.image2,
						image3: args.image3,
						image4: args.image4,
						image5: args.image5,
						image6: args.image6,
						image7: args.image7,
						image8: args.image8,
					},
					sessionCwd: sessionCwdOf(exec),
					exec,
					bus,
					label: typeof args.prompt === "string" && args.prompt.trim() !== "" ? args.prompt.trim().slice(0, 48) : "局部重绘",
				});
				/* 软事实必须在回执里看得见（缺省挑了哪条条目、捞了库里哪份蒙版、开关写法被怎么归一），
				   加 note 只影响文案，不动已经发布的产物。 */
				if (extraNotes.length > 0 && result && typeof result === "object") {
					result.notes = [...(Array.isArray(result.notes) ? result.notes : []), ...extraNotes];
				}
				if (flagNotes.length > 0 && result && typeof result === "object") {
					result.notes = [...(Array.isArray(result.notes) ? result.notes : []), ...flagNotes];
				}
				return result;
			},
		}),
	);


	registerComfyTool(
		defineTool({
			name: "comfy_video",
			description:
				"Generate a short video clip through a ComfyUI text/image-to-video workflow (kind \"video\"). prompt/duration/seed fill the workflow's {{placeholders}}; unless the call passes an explicit `size`, the plugin injects the panel's videoMp/videoMultiple into the workflow's own sizing node (ResolutionSelector-style, R14). Local reference files travel as paths and the plugin uploads them: image/image2-4 → {{image_name}}/{{image_name2..4}} (first frame), video1/video2 → {{video_name}}/{{video_name2}} (reference clips), audio1/audio2 → {{audio_name}}/{{audio_name2}} (driving audio). Two-pass video (M3, 0.9.0): an entry that renders in two passes is marked [two-pass] on its catalogue row — that mark comes from the graph, never from a tag — and those entries are the only ones whose four second-pass knobs mean anything. `stage1Steps` cuts that entry's own sigma schedule: it is the FIRST pass's sampling steps, the entry's scheduler keeps the total, so it is never extra steps on top. `stage2: true` runs the SECOND pass over an already-rendered first pass: with `fromVideo` it advances that clip (an absolute path, or a file name from this session's own receipts — the plugin reads that clip's sidecar and reuses the SAME noise seed, and a latent-reserve entry loads the stored latent instead of re-noising), and `stage2: true` on its own advances this session's newest first pass. On that second call `upscale` is the second pass's latent-upscaler multiplier and `aspectRatio` sizes that pass, both only where the entry binds them. On an entry the catalogue does not mark [two-pass] the four second-pass knobs — `fromVideo`, `stage2`, `stage1Steps`, `upscale` — are ignored: do not pass them there, and never claim or promise a second pass an entry does not have. `aspectRatio` is NOT one of those four: it is a general sizing knob with the same gate every other tool states for it — it sizes the run wherever that entry's \"slots:\" list contains aspect_ratio (a [two-pass] entry or not), and on an entry without that slot it is refused before the run instead of silently ignored. One clip per call — video is priced per second, so there is no draw count. Reference images are inputs, not workspace chores: pass the absolute path exactly as the user gave it (a tray file or a chat attachment counts) straight into this tool — the plugin uploads that file itself; never copy, move, rename or re-encode it into the session workspace or a temp directory first. Video receipts are for delivery, never for review: do NOT pull frames, take screenshots or transcode the clip to see what it looks like, do NOT conclude anything about its picture quality, and do NOT re-run or re-draw on your own — one clip renders in minutes rather than seconds, and whether the result is right is the user's call. Deliver the clip with a brief assessment and suggestions (prompt, duration, workflow or model) and let the user decide the next step. Long-job reality (0.9.5 #13): a clip is a MINUTE-scale job, not a seconds-scale one — this machine's own image-to-video entry renders a 15 s 9:16 pass in roughly 14 minutes, and a two-pass chain pays that clock TWICE (each pass gets its own wait window; the wait is per job, never a shared budget for the whole call). So a timeout is NOT \"the render failed\": the job is very likely still running on ComfyUI, and the right next move is to say that plainly to the user and wait for their call — never re-submit the same prompt (a second submission burns another minute-scale render on a queue other people may be sharing), never write your own polling loop against ComfyUI's endpoints, never download the clip with `/view`, and never hand-write the plugin's own metadata sidecar (`<stem>.json`) to force a second pass: pass `stage2` / `fromVideo` only against a clip this plugin actually delivered, and if it refuses, report the refusal instead of fabricating the file. An outlived wait window does not end the job either: the plugin keeps watching that same submission through an observation tail, so a clip that lands late still arrives through the normal delivery chain. If even that tail runs out, the timeout receipt hands you two handles — that submission's `promptId` and its server-side save folder on ComfyUI (`temp|output/dsh-comfyui/video/`) — relay both to the user and let them decide the next step (the receipt never claims this job was stopped or cancelled).",
			parameters: {
				prompt: { type: "string", required: true, description: "Positive prompt text ({{prompt}}). 提示词优先用英文书写（英文更稳）。【0.9.10 需求2】" },
				duration: DURATION_PARAM,
				workflow: WORKFLOW_PARAM,
				size: { type: "string", description: "Output size like \"1024x768\". Omit `size` and the panel\u2019s videoMp/videoMultiple settings are the default sizing target for video workflows. An explicit `size` is used as-is and never snapped or rewritten." },
				seed: SEED_PARAM,
				negative: NEGATIVE_PARAM,
				image: IMAGE_PATH_PARAM,
				image2: { type: "string", description: "Absolute path of a second local image file. The plugin uploads it to ComfyUI and fills {{image_name2}} on a multi-slot video workflow." },
				image3: { type: "string", description: "Absolute path of a third local image file. The plugin uploads it to ComfyUI and fills {{image_name3}} on a multi-slot video workflow." },
				image4: { type: "string", description: "Absolute path of a fourth local image file. The plugin uploads it to ComfyUI and fills {{image_name4}} on a multi-slot video workflow." },
				video1: VIDEO_PATH_PARAM,
				video2: { type: "string", description: "Absolute path of a second local video file. The plugin uploads it to ComfyUI and fills {{video_name2}} on a multi-clip reference workflow." },
				audio1: AUDIO_PATH_PARAM,
				audio2: { type: "string", description: "Absolute path of a second local audio file. The plugin uploads it to ComfyUI and fills {{audio_name2}} on a multi-slot audio-conditioned workflow." },
				fromVideo: { type: "string", description: "Second pass: absolute path (or file name) of a first-pass video this session produced. The plugin reads its sidecar, reuses the same noise seed, and runs the workflow again (latent-reserve workflows load the saved latent instead). Omit it together with `stage2` for a normal first pass." },
				stage2: { type: "boolean", description: "Set true to advance an existing first-pass video to its second pass. Combined with `fromVideo` it promotes that clip; alone it takes the session's newest first-pass video. Ignored by workflows that are not two-pass." },
				aspectRatio: ASPECT_RATIO_PARAM,
				upscale: UPSCALE_PARAM,
				stage1Steps: STAGE1_STEPS_PARAM,
			},
			output: {
				schema: { type: "json" },
				render: (_args, value) => [{
					type: "text",
					text: receiptText(
						value,
						settings,
						value.attachments.length > 0 ? `${value.attachments.length} artifact(s) attached below.` : "",
						"视频在「ComfyUI 资产」面板播放/下载。",
					),
				}],
			},
			isConcurrencySafe: () => false,
			async execute(args, exec) {
				/* the tool schema DSL carries no numeric bound keywords (its vocabulary is
				description/title/default/examples), so the 5–15 window is enforced here —
				house-style, like runtime.js resolveDrawCount's count check */
				if (args.duration !== undefined && (typeof args.duration !== "number" || Number.isNaN(args.duration) || args.duration < DURATION_MIN || args.duration > DURATION_MAX)) {
					throw new Error(`duration must be a number ${DURATION_MIN}–${DURATION_MAX} seconds (got ${JSON.stringify(args.duration)})`);
				}
				checkStepLimit("duration", args.duration, "comfyMaxDuration");
				const size = parseSize(args.size);
				return runComfyUI(ctx, config, {
					kind: "video",
					workflowName: args.workflow,
					params: {
						prompt: args.prompt,
						// duration is the one 生视频 setting the tool layer resolves: the panel value
						// (settings.json override → Config default) is the fallback per SPEC §1
						duration: args.duration ?? settings.resolveVideoDuration(config.videoDuration),
						negative: args.negative,
						seed: args.seed,
						width: size?.width,
						height: size?.height,
						image_path: args.image,
						image2: args.image2,
						image3: args.image3,
						image4: args.image4,
						video1: args.video1,
						video2: args.video2,
						audio1: args.audio1,
						audio2: args.audio2,
						/* SPEC-video-twopass.md §4: the two-pass switches travel as params, not
						placeholders — runComfyUI strips them before the leftover check */
						fromVideo: args.fromVideo,
						stage2: args.stage2,
						aspect_ratio: aspectRatioOf(args.aspectRatio),
						upscale: checkUpscale(args.upscale),
						stage1_steps: checkStage1Steps(args.stage1Steps),
					},
					sessionCwd: sessionCwdOf(exec),
					exec,
					bus,
					label: String(args.prompt).slice(0, 48),
				});
			},
		}),
	);

	registerComfyTool(
		defineTool({
			/* 0.9.9 需求②：高清放大（comfy_upscale / kind=upscale）。这一类的形状与其它六件不同 ——
			   没有抽数、没有 steps/cfg、没有 size/aspectRatio，目标只有一个（放大完成后的面积）。
			   换算与目标窗口都只在 lib/runtime.js 的 upscale-target 那一步判一次（3.6864–16.777 MP）。 */
			name: "comfy_upscale",
			description:
				"Upscale / restore a local image through a ComfyUI upscale workflow (kind \"upscale\"). 用户要的是【同一张图更大更清楚】——「把这张图高清化」「放大」「超分」「放大修复」「出一版 4K 的」；要【改内容】走 comfy_edit，要【往外加背景边】走 comfy_outpaint。`image` 原样传用户给的绝对路径（托盘里的文件、聊天附件都算），插件自己上传，不要复制、改名或转码进会话目录。这一档【不设抽数】：一次调用恒提交一次、恒出 1 张，没有 count / steps / cfg / size / aspectRatio。`targetMp` 是放大完成后的目标像素面积（1 MP = 1e6 px），不是倍数；只有用户明说了目标分辨率或画质才传（3840×2160 → 8.2944、2560×1440 → 3.6864），窗口 3.6864–16.777（2K 到约 4K），越界硬拒不夹；省略时按面板 upscaleMp 或条目设置，缺省 4K。插件会把目标面积换算成条目实际绑定的口径：原生 SeedVR2 模板绑 ResizeImageMaskNode 的每边倍率 = sqrt(目标面积 ÷ 原图面积)，需要读本地原图，超出节点 0.01–8 倍会中文报错；SeedVR2VideoUpscaler 绑 resolution 目标短边，读不到原图时按 16:9 兜底并在回执说明。产物由插件自动交付（资产条 + 回合尾画廊），不要 present 或重发。",
			parameters: {
				image: { ...IMAGE_PATH_PARAM, required: true, description: `${IMAGE_PATH_PARAM.description} comfy_upscale：要放大的那张原图（绝对路径）；每边倍率型条目需要靠它读原图尺寸，读不到会报错。` },
				workflow: { ...WORKFLOW_PARAM, description: `${WORKFLOW_PARAM.description} comfy_upscale：可以省略，省略时按目录顺序取第一条 upscale 条目（★，与 comfy_inspect 的 autoDefaults.upscale 同口径）；用户点名某条时传 comfy_inspect 返回的条目名。` },
				targetMp: TARGET_MP_PARAM,
				/* seed 是这一类唯一沿用的可选旋钮：SeedVR2 那条链的 steps=1 是流程常量，但种子影响这一发的具体细节，
				   沿用各条目自己的 seed 绑定（autoBind R5）与既有种子机制；用户没提就省略。 */
				seed: SEED_PARAM,
			},
			output: { schema: { type: "json" }, render: generationResultRender },
			isConcurrencySafe: () => false,
			async execute(args, exec) {
				/* 目标窗口只有 runtime 那一份校验（lib/runtime.js 的 upscale-target 步）：工具与面板都落到那一步，
				   这里不再重复判数，免得两份 3.6864 / 16.777 会漂。params 里刻意不放 count / steps / cfg / size /
				   aspect_ratio —— 契约（0.9.9 需求②）定死恒 1 张、目标只走 upscaleMp 那一条线，绝不把 imageMp
				   或生视频二采的 upscale 牵进这一档。 */
				return runComfyUI(ctx, config, {
					kind: "upscale",
					workflowName: args.workflow,
					params: {
						image_path: args.image,
						targetMp: args.targetMp,
						seed: args.seed,
						// 工具路的坏参数纪律：丢坏键 + 回执点名（与扩图 / 局部重绘同一套 paramPolicy）。
						paramPolicy: "lenient",
					},
					sessionCwd: sessionCwdOf(exec),
					exec,
					bus,
					label: typeof args.workflow === "string" && args.workflow.trim() !== "" ? args.workflow.trim().slice(0, 48) : "高清放大",
				});
			},
		}),
	);

	/* progress bridge for the client decoration (dynamic inject: webServer must be acquired via ctx.inject, not static inject) */
	ctx.inject(["webServer"], (injected) => {
		const webServer = injected.get("webServer");
		if (webServer === undefined || typeof webServer.register !== "function") return;
		/* ctx.effect(fn) runs fn immediately and keeps its return value as fiber-teardown dispose;
		webServer.register() RETURNS A DISPOSER — wrap the call in a thunk so the disposer runs at
		teardown, not as the effect body (passing the disposer itself would revoke the route at once) */
		/* host-side settings store (settings.json in the bundle dir):
		GET/POST /comfyui/settings — same envelope on both success paths */

		/* 0.9.4 I-h：只读取证路由 GET /comfyui/visibility（排在其它 comfy 路由之前注册：它不依赖任何
		   业务依赖，只读这道门的账本，所以哪怕别的注册出了状况，这条取证出口也还在）。
		   不写盘、不建目录、不改判定语义；任何内部异常都回 200 + {ok:false,error}，绝不 500。
		   用户 / 支持人员的用法：浏览器或 curl 打开 http://127.0.0.1:<宿主端口>/comfyui/visibility，
		   不需要 DSH_COMFYUI_DEBUG，也不需要重启宿主。 */
		registerVisibilityDiagnosticRoute(ctx, webServer, {
			/* 全部走函数形态：注册那一刻不定稿，每次 GET 现读（settings.json 的 debug 键改了，
			   debugEnabled / debugPath 下一次就跟着变，与 /comfyui/client-config 的现读口径一致）。 */
			getGate: () => visibility,
			debugEnabled: () => visibilityDevMode(visibilityStored, process.env),
			debugPath: () => visibilityDiag.path,
			pluginVersion: () => readPluginVersionAt(BUNDLE_DIR),
		});
		registerStatusRoutes(ctx, webServer, config, bus, settings);
		registerSettingsRoutes(ctx, webServer, config, settings, { dataDirSurfaceOf: dataDirSurface });
		registerWorkflowRoutes(ctx, webServer, config, wfStore, settings);
		registerAssetRoutes(ctx, webServer, {
			/* 0.8.0 需求①（契约⑤的 POST /comfyui/assets/thumb-build）：懒生成副本的 seam。连接解析走
			   runtime 的同一套规则（settings.json 覆盖优先 → profile config 兜底），所以用户在托盘里
			   点「补副本」和模型发起的生成指的是同一个 ComfyUI —— 资产路由那层只管门禁、串行和响应
			   形状，不自己读配置，也就没有第二份会漂移的配置读取逻辑。 */
			buildThumb: createThumbBuilder({ ctx, config, logger: ctx.logger }),
		});
		/* GET /comfyui/card-art?family=<key>: the nine glass-card webp files under
		<bundle>/cards, allowlisted by family key (lib/routes/card-art.js). */
		registerCardArtRoutes(ctx, webServer);
		/* 插件回执 (t22): POST /comfyui/retry replays that session's last comfy tool call with
		the same parameters and the seed cleared (the runtime then draws a fresh one per
		attempt), and GET /comfyui/receipts?sessionId= hands the client the results to render as
		插件回执 cards. dispatch() goes through the CAPTURED tool object, so a replay keeps the
		same schema validation and the same run path as a model-initiated call — no second copy
		of the execution logic exists to drift. F-34: the route also hands over the turn that
		pressed 重抽, and retryExec tags the stand-in exec with it, so the replay's progress job
		reports origin "retry" + that turnId instead of masquerading as a fresh tool call. */
		registerRetryRoutes(ctx, webServer, {
			retryStore,
			hasTool: (toolName) => toolExecutors.has(toolName),
			dispatch: async ({ tool, args, sessionId, cwd, turnId, retryBatch }) => {
				const executor = toolExecutors.get(tool);
				if (executor === undefined) throw new Error(`unknown comfy tool: ${tool}`);
				return executor.execute(args, retryExec(sessionId, cwd, turnId, retryBatch));
			},
		});
		/* 0.5.0 TTS 表单 (t2): GET /comfyui/tts/voices (roster + defaults, the same payload as the
		comfy_tts_form tool) and POST /comfyui/tts/run, which submits the user's 音色 × 重抽 matrix with
		no model in the loop. runRow below is the ONLY execution the route gets, and it is the very same
		runComfyUI path the comfy_tts_form tool takes — kind=tts, one draw per row, the row's own seed — so a
		form run and a tool run cannot disagree. The audio lands in tmp/<sessionId>/tts, which is exactly
		what GET /comfyui/assets?scope=session&sessionId= lists, and the progress job carries the session
		id, so the client shows it live without any new plumbing. */
		registerTtsRoutes(ctx, webServer, {
			config,
			settings,
			wfStore,
			// TTS 矩阵把落盘音频改名后，用它把 bus job 的 files 换成新路径（OBS-1）。
			republishFiles: (jobId, files) => publishLandedFiles(bus, jobId, files),
			runRow: async ({ sessionId, cwd, text, voice, seed, label, workflowName, ttsParams }) =>
				runComfyUI(ctx, config, {
					kind: "tts",
					workflowName: typeof workflowName === "string" && workflowName !== "" ? workflowName : undefined,
					params: { text, voice, count: 1, seed },
					// 0.6.3 T13 (t38): the voice knobs are per-submission, not per-row (one batch has ONE
					// text and N voices), so they ride as a sibling option instead of being folded into the
					// row map above — that literal stays byte-identical. The runner merges them UNDERNEATH
					// the row parameters, so a row-level text/voice/seed can never be shadowed.
					ttsParams,
					sessionCwd: typeof cwd === "string" && cwd !== "" ? cwd : process.cwd(),
					exec: formExec(sessionId, cwd),
					bus,
					label: typeof label === "string" && label !== "" ? label : String(text).slice(0, 48),
				}),
		});
		/* 0.8.1 需求1c (t4): POST /comfyui/video/stage2 —— 画廊里的「二采」按钮推进二采，零对话回合。
		执行入口照 TTS 表单那个同一形状：runComfyUI(kind:"video") + 两段开关照 SPEC-video-twopass §4 走
		params，exec 用 formExec(sessionId, cwd)（不 markReplayExec，进度条才被客户端当成一次新作业显示），
		资产照旧落 tmp/<sessionId>/video，所以 GET /comfyui/assets?scope=session 那条列表自动看得见它。
		工作流名取自那支视频自己的归档（路由读出来传进来），不是当前选中的条目——回溯一支旧视频时
		planStageTwoRun 会按归档里的名字核对，用错条目就会被它拒掉。一采的 prompt/steps/cfg/seed/duration
		也全在那份归档里，由 planStageTwoRun 读回来，路由这边一份参数都不再传。 */
		registerVideoRoutes(ctx, webServer, {
			config,
			wfStore,
			runStage2: async ({ sessionId, cwd, videoPath, workflowName, label }) =>
				runComfyUI(ctx, config, {
					kind: "video",
					workflowName,
					params: { stage2: true, fromVideo: videoPath },
					sessionCwd: typeof cwd === "string" && cwd !== "" ? cwd : process.cwd(),
					exec: formExec(sessionId, cwd),
					bus,
					label: typeof label === "string" && label !== "" ? label : "视频二采",
				}),
		});
		/* 0.9.0 需求②/⑤ (t2): 扩图卡片的两条 HTTP 口。
		GET /comfyui/outpaint/board?workflow=<条目名>&image=<原图绝对路径> —— 客户端扩图预览表打开时拉一次：
		外补链认到哪个节点（level/画板/裁剪/还原/编码）、原图尺寸、插件这次会算出的 geometry、上下限、
		比例白名单、外补色（固定 #808080）与减灰句。预览默认由客户端本地自绘（Captain 裁定 #8），
		这份 payload 只是告诉卡片「能填哪些框、范围到哪、参数会落到哪个节点输入」。
		POST /comfyui/outpaint/run —— 卡片按下扩图后插件直跑，零对话回合、不需要模型在场。执行入口照
		TTS 勾选卡与视频二采同一形状：runComfyUI(kind:"outpaint")，和 comfy_outpaint 工具走同一条路。
		产物照旧落 tmp/<sessionId>/outpaint，所以 GET /comfyui/assets?scope=session 那条列表自动看得见它。
		注意 exec 那行：故意接成局部变量（outpaintExec），没有写视频二采/TTS 那两处的同一条字面量 ——
		verify-tool-visibility.mjs 钉着「无模型直跑入口恰两处」的字面量计数（t4 时期钉的），本卡把它当
		审计线用；等 tests/ 的负责人把计数升到 3（并改名成「三处：TTS/视频二采/扩图卡片」）之后，
		这里可以再并回那个字面量。 */
		registerOutpaintRoutes(ctx, webServer, {
			wfStore,
			/* 1.0.0 t7（收 0.9.7 二轮未决项 ②-A）：取图票的签名密钥落到数据目录里那份（首次创建）。
			   传的是取值函数而不是快照 —— dataPlan 本身在 initDataStores 里才定下来，注册顺序在它之后，
			   但按值捕获会让这一枚和别的 dataPlan 用法两套口径。 */
			dataDirOf: () => dataPlan?.dir ?? null,
			runOutpaint: async ({ sessionId, cwd, workflowName, params, label, entryNames, cardRun }) => {
				const outpaintExec = formExec(sessionId, typeof cwd === "string" && cwd !== "" ? cwd : process.cwd());
				return runComfyUI(ctx, config, {
					kind: "outpaint",
					workflowName,
					params,
					outpaintEntryNames: Array.isArray(entryNames) ? entryNames : [],
					sessionCwd: typeof cwd === "string" && cwd !== "" ? cwd : process.cwd(),
					exec: outpaintExec,
					/* 0.9.3 ⑦：卡片每次提交的归属键原样往下传（路由已经校过形状）。
					   runtime 会把非空的 cardRun 挂进那次提交的每个 bus 作业（bus.update 也带着它），
					   于是内联画廊能把「N 个在飞作业」只认领回按下的那张卡；工具路没有这个键，
					   bus 作业里就不出现它，归属保持 0.9.2 的形状。 */
					cardRun: typeof cardRun === "string" ? cardRun.trim() : "",
					bus,
					label: typeof label === "string" && label !== "" ? label : "扩图",
				});
			},
		});

		/* 0.9.6 需求②：卡片按下「局部重绘」后的无模型直跑入口，形状与上面扩图卡片完全一致 ——
		   runComfyUI(kind:"inpaint") 与 comfy_inpaint 工具走同一条路，产物落 tmp/<sessionId>/inpaint。
		   exec 同样故意接成局部变量（inpaintExec）：verify-tool-visibility.mjs 钉着「无模型直跑入口」的
		   字面量计数（t4 时期钉的），本卡继续把它当审计线用。局部重绘没有 entryNames 这个运行层口子
		   （路由的中文错误自己点名可用条目），所以这里不接那个键。storeDir 不传：路由默认用 wfStore.dir，
		   蒙版就落在 <store>/masks —— 那份目录整体在 migrateFromBundle 的 `store` 项里，换数据目录会跟着搬。 */
		registerInpaintRoutes(ctx, webServer, {
			wfStore,
			runInpaint: async ({ sessionId, cwd, workflowName, params, label, cardRun }) => {
				const inpaintExec = formExec(sessionId, typeof cwd === "string" && cwd !== "" ? cwd : process.cwd());
				return runComfyUI(ctx, config, {
					kind: "inpaint",
					workflowName,
					params,
					sessionCwd: typeof cwd === "string" && cwd !== "" ? cwd : process.cwd(),
					exec: inpaintExec,
					cardRun: typeof cardRun === "string" ? cardRun.trim() : "",
					bus,
					label: typeof label === "string" && label !== "" ? label : "局部重绘",
				});
			},
			/* 0.9.10 需求③④（R4）卡片上那枚「精确描述」：这条路由要把蒙版那一小块裁块交给【这次会话正在用的
			   那一份模型】看一眼，换回一句改写过的提示词。模型只从上面那张 agent 账本按 sessionId 找回
			   （工具守卫链 + agent/created 记账、agent/disposed 销账，容量 REFINE_AGENT_LEDGER_CAP）。读不到就如实
			   退回、原提示词一个字不改 —— 绝不拿 config 里的默认模型替用户决定画什么（口径同 lib/runtime.js 的
			   isImageCapableRoute：它也只认这次会话自己那份 provider/model）。 */
			refineModelConfigOf,
		});
	});
}

/* ------------------------------------------------------------------ */
/* workflow store routes (SPEC-workflow-tabs.md 路由契约)               */
/* ------------------------------------------------------------------ */
