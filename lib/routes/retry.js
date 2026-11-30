import { randomUUID } from "node:crypto";
import { activeRunCount } from "../runtime.js";
import { ROUTE_BASE, guardedRegister, readJsonBody, sendError, sendJson } from "../http.js";
import { retryKeyFor, summarizeParams } from "../retry-store.js";

/* 插件回执 (t22) — the two routes behind the 重抽 button.
 *
 * POST /comfyui/retry    {sessionId, turnId, mode:"same"} → 202 {accepted, receiptId}
 *   replays that session's last comfy tool call, same parameters, seed cleared so the
 *   run draws a fresh one; the artifacts land in tmp/<sessionId> exactly like a tool
 *   call did, and the SSE progress stream needs no change because the run goes through
 *   runComfyUI. It is NOT a conversation-level replay: the model's original call never
 *   entered the transcript as an actionable card (the user's decision is not a tool call
 *   the model made), so there is nothing for the client to "re-click" — the plugin's own
 *   snapshot is the only faithful source of the parameters.
 * GET /comfyui/receipts   ?sessionId=... → { receipts: [...] } newest first; the gallery
 *   renders them as 插件回执 cards and uses `paths` as that turn's image anchors.
 *
 * Everything that can fail before the run starts answers with the small status set the
 * client switches on (400 bad-request / 404 no-last-call / 409 busy); a run that starts
 * and then fails is reported as an ok:false receipt and nothing else — never as an
 * HTTP status, because the 202 has already been sent.
 *
 * 0.4.0 t24 (F-38) correction: this header used to promise that the settled result is
 * also pushed into the conversation. It must never be. The host splices whatever the
 * plugin hands its session driver into the transcript as a real role user line with
 * source kind user (proved by session log f3f07704: the agent/inbox/spliced record at
 * seq 34 re-appears as a user/message at seq 40), so the GUI draws a right-side user
 * bubble for a message the user never typed, and the model then obeys the sentence's
 * own 不必再调工具 and refuses to start the next run (the following turn only called
 * read_image). t22's claim that such a line would not show up as a chat message was
 * wrong, and the wording helpers that carried it are gone: the receipt is the only
 * delivery channel.
 */

/** Only `same` is a plugin replay; "改 prompt 重抽" stays conversation-level (conversation.send). */
export const RETRY_MODES = ["same"];

export const RETRY_ROUTE_PATH = `${ROUTE_BASE}/retry`;
export const RECEIPTS_ROUTE_PATH = `${ROUTE_BASE}/receipts`;

/** Caps how much of a host validation message lands in the receipt's error field. */
const ERROR_TEXT_MAX = 300;

function errorText(error) {
	const raw = error instanceof Error ? error.message : String(error ?? "未知错误");
	const flat = raw.replace(/\s+/g, " ").trim();
	return flat === "" ? "未知错误" : flat.length > ERROR_TEXT_MAX ? `${flat.slice(0, ERROR_TEXT_MAX)}…` : flat;
}

/**
 * deps: { retryStore, dispatch, hasTool, busyRuns?, onSettled?, log? }
 *   dispatch({ tool, args, sessionId, cwd }) → the tool's own execute path, so the replay
 *   gets the same argument validation and the same run (no execution logic is copied here);
 *   building the synthetic `exec` is the caller's job, because only the plugin entry knows
 *   what a session-scoped exec has to look like.
 *   hasTool(name) guards against a snapshot left by an older/renamed tool.
 *   busyRuns(sessionId) defaults to the runtime's in-flight counter (the bus cannot answer it).
 */
export function registerRetryRoutes(ctx, webServer, deps = {}) {
	const log = deps.log ?? console;
	const retryStore = deps.retryStore;
	const dispatch = deps.dispatch;
	const hasTool = deps.hasTool ?? (() => true);
	const busyRuns = deps.busyRuns ?? ((sessionId) => activeRunCount(retryKeyFor(sessionId) ?? ""));
	if (!retryStore || typeof dispatch !== "function") {
		log.warn?.("dsh-comfyui: 重抽路由未注册（缺 retryStore 或 dispatch）");
		return;
	}

	/* The 202 goes out before the run starts, so the runtime counter has not been
	   incremented yet in that window — this map is what closes it. */
	const inFlight = new Map();

	ctx.effect(() =>
		guardedRegister(webServer, {
			kind: "exact",
			path: RECEIPTS_ROUTE_PATH,
			handler: async (req, res) => {
				if (req.method !== "GET") return sendError(res, 405, "method not allowed");
				const sessionId = new URL(req.url, "http://dsh.local").searchParams.get("sessionId") ?? "";
				if (retryKeyFor(sessionId) === null) return sendError(res, 400, "bad-request");
				sendJson(res, 200, { receipts: retryStore.listReceipts(sessionId) });
			},
		}),
	);

	ctx.effect(() =>
		guardedRegister(webServer, {
			kind: "exact",
			path: RETRY_ROUTE_PATH,
			handler: async (req, res) => {
				if (req.method !== "POST") return sendError(res, 405, "method not allowed");
				const body = await readJsonBody(req, res);
				if (body === null) return; // readJsonBody already answered 400
				const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
				const key = retryKeyFor(sessionId);
				if (key === null) return sendError(res, 400, "bad-request");
				if (!RETRY_MODES.includes(body.mode)) return sendError(res, 400, "bad-request");
				/* 0.5.0 真机 m03265③：这里原来在上一轮还没跑完时直接 409 —— 用户在第一次重抽
				   结果上再点「再次重抽」时，只是被静默挡掉：没有新回执、也没有新的实时块，看起来
				   「嵌套重抽没反应」。重抽本来就该能排队（ComfyUI 自己会排队，同参数不同种子也不
				   冲突），所以不再拒绝并发点击；每一击各自拿一条 receiptId，客户端按它把同一击的
				   多次 attempt 合并成一行。 */
				const last = retryStore.lastCall(sessionId);
				if (last === null || !hasTool(last.tool)) return sendError(res, 404, "no-last-call");

				/* The host's turn id is a number; accept both and normalize to a string so a
				   caller cannot silently lose the turn the receipt must be attached to. */
				const rawTurnId = body.turnId;
				const turnId = typeof rawTurnId === "string"
					? rawTurnId
					: typeof rawTurnId === "number" && Number.isFinite(rawTurnId) ? String(rawTurnId) : null;
				const receiptId = randomUUID();
				const startedAt = new Date().toISOString();
				/* 同参数新种子: every parameter is replayed as it was, only the seed is
				   dropped — the runtime draws one per attempt whenever none is pinned
				   (lib/runtime.js: seedPinned / fullParams), and records it per file. */
				const args = { ...last.args };
				delete args.seed;

				inFlight.set(key, receiptId);
				sendJson(res, 202, { accepted: true, receiptId });

				const settled = Promise.resolve()
					/* F-34: the turn that pressed 重抽 rides into the replay, so the bus job the
					   replay produces carries it (`origin: "retry"` + that turnId) and the client can
					   attribute the pictures to this turn instead of whichever strip they used to bleed
					   into. A caller that sends no turnId gets "" — the job then only says "retry". */
					.then(() => dispatch({
						tool: last.tool,
						args,
						sessionId,
						cwd: typeof last.cwd === "string" ? last.cwd : null,
						turnId: turnId ?? "",
						/* m03265②：同一击的每个 attempt job 都带这张回执的 id，客户端据此合并成一行。 */
						retryBatch: receiptId,
					}))
					.then(
						(result) => ({
							id: receiptId,
							sessionId,
							turnId,
							mode: "same",
							tool: last.tool,
							workflow: typeof result?.workflow === "string" ? result.workflow : null,
							kind: typeof result?.kind === "string" ? result.kind : null,
							count: Array.isArray(result?.files) ? result.files.length : 0,
							paths: Array.isArray(result?.files) ? result.files : [],
							params: summarizeParams(args),
							seedUsed: result?.fileSeeds?.[0] ?? result?.seed ?? null,
							startedAt,
							endedAt: new Date().toISOString(),
							ok: true,
						}),
						(error) => ({
							id: receiptId,
							sessionId,
							turnId,
							mode: "same",
							tool: last.tool,
							workflow: null,
							kind: null,
							count: 0,
							paths: [],
							params: summarizeParams(args),
							seedUsed: null,
							startedAt,
							endedAt: new Date().toISOString(),
							ok: false,
							error: errorText(error),
						}),
					);

				/* The chain ends here, and nothing above it is on the stack when it settles: a throw
				   from onSettled (or from a bookkeeping caller that forgot to be fail-soft) would
				   surface as an unhandled rejection, which is what took the host down on 11-25. So the
				   tail of a fire-and-forget chain carries its own catch. */
				void settled.then((receipt) => {
					// t24（F-38）：这里过去会把结算文本送进会话通道。真机日志 session-f3f07704 证明
					// 宿主对任何 inbox 投递都渲染成一条真实用户消息（seq 34 的 agent/inbox/spliced 在
					// seq 40 变成 user/message），GUI 画成右侧用户气泡：用户以为是自己发了一条，而模型
					// 读到句里的「不必再调工具」后，下一轮只做 read_image、不再发起第三轮（seq 42-44）。
					// 所以结算只做三件事：清 inFlight、落回执、通知 onSettled。结果唯一的出口是回执
					// （store/retry + GET /comfyui/receipts）与画廊里的回执卡，路由不碰会话通道。
					inFlight.delete(key);
					retryStore.appendReceipt(sessionId, receipt);
					deps.onSettled?.(receipt);
				}).catch((error) => {
					log.warn?.(`dsh-comfyui: 回执结算失败: ${errorText(error)}`);
				});
			},
		}),
	);
}
