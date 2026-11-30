/* lib 段：视频「二采」直跑路由（0.8.1 需求 1c）。

   0.7.x 的推进二采是客户端拼一句中文（「用「<名>」把这支一采视频推进二采」）丢回对话，让模型再调一次
   comfy_video(fromVideo, stage2:true)。0.8.1 起这条路改成插件直跑：客户端只 POST 这一个路由，对话里
   不再出现任何新消息，也不依赖模型这次挑没挑对工作流。参数口径写死成 {sessionId, cwd?, videoPath}：
   videoPath 就是画廊里那支一采视频在盘上的绝对路径，一采的全部参数（prompt / steps / cfg / seed /
   duration…）都在它旁边那份 `<stem>.json` 归档里，由 lib/runtime.js 的 planStageTwoRun 自己读回去，
   所以这里既不需要、也不许再传一遍参数——第二份参数就是第二份会漂移的真相。

   工作流名同样不来自「当前选中的条目」，而来自 sidecar.workflow：回溯一支旧视频时必须用它归档时的那条
   工作流，否则 planStageTwoRun 会按「工作流不匹配」拒绝，回溯旧结果就废了（队长在 t4 卡片里钉死的一条）。

   本路由只做校验 + 调度，不建 exec（index.js 拥有那条 stand-in exec），也不改 lib/runtime.js 的任何行为。
   潜空间那一档的分工（0.8.1 队长裁定 A）：归档【没承诺过】latent 通道（既没写 latentFile，也没
   latentReserve:true）→ 合法降级，路由放行 200，由 runtime 按归档里同一噪波复现一采（path B）并回 latentWarn；
   归档【承诺了但产物不在盘】（latentReserve:true 或写了 latentFile，文件却被清了）→ 路由自己回 422 中文并
   零提交，绝不静默退化成重跑一采——用户明知那次一采留过潜空间，静默改成重跑就是白烧一次 GPU。runtime 侧
   「切点改不动 → 抛中文错误」那条判定仍在 runtime，路由只把它的 message 原样透出去，不另写一套判定。

   码位（t4 队长钉死、t10 按同一套写正式验收，改之前先看那条）：body 不合法 → 400；视频或归档不在盘上 →
   404；归档里的工作流已查无此条目 → 404；已是二采结果 / 会话或这支视频已有一次二采在跑 / 已取消 → 409；
   归档承诺过潜空间产物却缺文件 → 422；执行失败或零产出 → 502。 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, dirname, join, resolve } from "node:path";
import { ROUTE_BASE, guardRoute, readJsonBody, sendError, sendJson } from "../http.js";
import { validSessionId } from "../assets.js";
import { videoSidecarPath } from "../runtime.js";
// 保存 / 删除 / 二采三条路必须看同一份 latent 伴生清单，所以这里复用 assets.js 的解析器（assets.js 不反向
// import 本文件，没有环）。验收⑦要求「latent 文件名与数量必须来自真 sidecar 字段」，不在这里再写一遍字段名。
import { latentSidecarEntries } from "./assets.js";

/** 路由路径常量走 lib/http.js 的 ROUTE_BASE，别处不写第二遍。 */
export const VIDEO_STAGE2_ROUTE_PATH = `${ROUTE_BASE}/video/stage2`;

/** 二采 body 只有三个字段，64 KB 已经宽到能装下一条绝对路径 + 一个会话 id；上限的意义在于 readJsonBody
    超限会自己回 400（`body too large (max N bytes)`），不给超大 body 机会进到校验里。 */
export const VIDEO_STAGE2_BODY_BYTES = 64 * 1024;

/**
 * 校验请求体形状 → 中文错误或 null（导出给定向套件直接打，不必先造一遍 HTTP）。
 * 只判形状，盘上有没有这支视频、归档好不好读都在 handler 里判（那两步要碰文件系统）。
 */
export function stage2BodyError(body) {
	if (body === null || typeof body !== "object" || Array.isArray(body)) return "请求体不是一段 JSON 对象";
	const { sessionId, cwd, videoPath } = body;
	if (typeof sessionId !== "string" || sessionId.trim() === "") {
		return "缺少 sessionId：二采的新视频要落到那一支一采所在的会话目录（tmp/<sessionId>/video），不然画廊里看不到它";
	}
	if (!validSessionId(sessionId)) {
		return "sessionId 必须是单个路径片段（字母、数字、点、短横、下划线）";
	}
	if (cwd !== undefined && (typeof cwd !== "string" || cwd.trim() === "")) return "cwd 必须是一段工作目录路径字符串";
	if (videoPath !== undefined && typeof videoPath !== "string") return "videoPath 必须是字符串";
	const video = typeof videoPath === "string" ? videoPath.trim() : "";
	if (video === "") return "缺少 videoPath：要把画廊里那支一采视频推进二采，得把它在盘上的绝对路径传进来";
	if (!isAbsolute(video)) return `videoPath 必须是绝对路径（收到「${video}」）`;
	return null;
}

/**
 * 读那支视频的 `<stem>.json` 归档 → {sidecarPath, sidecar, error}。找不到 / 读不动 / 不是 JSON 都只回
 * error，不抛：调用方要的是「一条能显示在按钮旁边的中文」，不是一个 500 栈。
 */
export async function readVideoStage2Sidecar(videoPath) {
	const sidecarPath = videoSidecarPath(videoPath);
	if (sidecarPath === "") return { sidecarPath: "", sidecar: null, error: "这支视频的路径读不出归档文件名" };
	if (!existsSync(sidecarPath)) {
		return {
			sidecarPath,
			sidecar: null,
			error: `这支视频旁边没有一采归档（${sidecarPath}）：插件只认【指着产物自己那一行】的归档。0.8.1 之前的旧会话副本不带归档，请对临时那一行推进二采，或重新生成一采后再保存（0.8.1 起保存会把归档与潜空间伴生件一起搬进会话）`,
		};
	}
	let raw;
	try {
		raw = await readFile(sidecarPath, "utf8");
	} catch (error) {
		return { sidecarPath, sidecar: null, error: `一采归档读不动（${sidecarPath}）：${error instanceof Error ? error.message : String(error)}` };
	}
	try {
		return { sidecarPath, sidecar: JSON.parse(raw), error: null };
	} catch (error) {
		return { sidecarPath, sidecar: null, error: `一采归档不是合法 JSON（${sidecarPath}）：${error instanceof Error ? error.message : String(error)}` };
	}
}

/**
 * 归档内容够不够推进二采 → {status, error} 或 null。也是纯函数，套件可以直接喂假归档。
 * 码位按队长在 t4 钉死的口径写死（t10 会照同一套码位写正式验收）：
 *   已是二采 → 409（重采无意义，要用户换一支一采）；kind 不对 / 归档没写工作流 → 400（这份归档本身不合法）；
 *   工作流已不在插件列表里 → 404（那个名字现在查无此条目，把它重新导入后重试才有意义）。
 * sidecar 里没写 twoPass/stage 的老归档（0.7.x 落的东西）不在这里挡：runtime 会按「认不出两段采样链」
 * 给出口，路由不替 runtime 猜。
 */
export function stage2SidecarIssue(sidecar, { sidecarPath, workflowKnown, workflowKind } = {}) {
	if (sidecar === null || typeof sidecar !== "object") {
		return { status: 400, error: `一采归档读不出可用内容（${sidecarPath ?? ""}）` };
	}
	if (sidecarStageIsTwo(sidecar)) {
		return { status: 409, error: "该视频已是二采结果，不能再推进一次二采；要换一个倍率或步数，请对原来那支一采视频推进" };
	}
	if (typeof sidecar.kind === "string" && sidecar.kind !== "" && sidecar.kind !== "video") {
		return { status: 400, error: `这支归档的产物类型是「${sidecar.kind}」，二采只认视频` };
	}
	const workflow = typeof sidecar.workflow === "string" ? sidecar.workflow.trim() : "";
	if (workflow === "") {
		return { status: 400, error: "一采归档里没写工作流名，插件不知道该用哪条工作流推进二采" };
	}
	if (workflowKnown === false) {
		return { status: 404, error: `这条一采用的工作流「${workflow}」已经不在插件的工作流列表里；把它重新导入（或改回同名条目）才能从不重跑一采的角度推进二采` };
	}
	if (workflowKind !== undefined && workflowKind !== "video") {
		return { status: 400, error: `归档里的工作流「${workflow}」是 ${workflowKind} 类型，不是视频工作流` };
	}
	return null;
}

/**
 * 「这支视频已经是二采结果」的唯一判据（0.8.1 需求① / t10 裁定 B）。
 * lib/runtime.js 落盘的 sidecar 里 stage 是【字符串】"1"/"2"（0.8.0 既有格式，不为这个改 runtime），
 * 而画廊行、旧归档、手工归档都可能给数字 2 或带空格的 " 2 "。客户端隐藏按钮用的是同一把尺
 * （client/index.js 的 stage2ButtonVisible），两边必须一起判，否则会出现「路由已经拒绝、按钮还挂着」
 * 这种只有点下去才发现的错位。
 */
export function sidecarStageIsTwo(sidecar) {
	return String(sidecar?.stage ?? "").trim() === "2";
}

/**
 * 0.8.1 需求①（t10 裁定 A）：这份归档【有没有承诺过走潜空间通道】。
 * 承诺 = 归档自己写 latentReserve:true，或它声明了 latentFile / latentAudioFile（字段名与
 * lib/runtime.js 的 finalizeVideoRun 一致，解析规则复用 lib/routes/assets.js 的 latentSidecarEntries，
 * 于是保存、删除、二采三条路看的是同一份清单）。
 * 没承诺过（旧归档、图没预留）→ 按同一噪波重跑一采是【合法降级】，路由放行 200，runtime 会给
 * latentWarn，客户端在按钮旁边显示那句中文（验收③：这条 path B 必须一直有人看守）。
 */
export function sidecarPromisesLatent(sidecar) {
	return sidecar?.latentReserve === true || latentSidecarEntries(sidecar).length > 0;
}

/**
 * 承诺过、但产物不在盘上 → {status:422, error:中文}；否则 null。
 * 422 而不是 409/404 的理由（队长裁定 A 写死的档位）：请求本身合法、视频也在，只是它【声称能跳过
 * 一采】这件事已经不成立——静默退回重跑一采会把「白等几分钟」伪装成一次成功，用户以为跳过了、其实
 * 换了噪波重抽，这是验收④要点名防的事故。必须在登记 inFlight 之前判，保证零提交。
 * @param {string} sidecarDir 归档自己所在目录（= 那支视频所在目录）
 */
export function stage2LatentIssue(sidecar, sidecarDir) {
	if (!sidecarPromisesLatent(sidecar)) return null;
	const entries = latentSidecarEntries(sidecar);
	if (entries.length === 0) {
		return { status: 422, error: "该一采归档说它预留了潜空间（latentReserve:true），却没写 latentFile：潜空间产物已不存在，无法跳过一采；请重新一采后再推进二采" };
	}
	const missing = entries.filter((entry) => !existsSync(join(sidecarDir, entry.name)));
	if (missing.length === 0) return null;
	const names = missing.map((entry) => entry.name).join("、");
	return { status: 422, error: `该一采结果的潜空间产物（${names}）已不存在，无法跳过一采；请重新一采后再推进二采` };
}

/**
 * 回执里给用户看的中文一行：潜空间通道到底走没走。runtime 已经把 latentReserve / latentWarn 摆在结果上，
 * 这里只做措辞，不自己判定。
 */
export function stage2RunNote(result) {
	if (typeof result?.latentWarn === "string" && result.latentWarn !== "") return result.latentWarn;
	if (result?.latentReserve === true) return "这次二采是从一采的潜空间起跑的，没有重跑一采。";
	return "这次二采按归档里的同一噪波重跑了一采。";
}

/**
 * POST /comfyui/video/stage2 —— 插件直跑，零对话回合。
 * deps: { config, wfStore, runStage2, log }。runStage2 是 index.js 注入的唯一执行入口，走的就是
 * comfy_video 那条 runComfyUI（kind=video + params.stage2/params.fromVideo），所以表单跑和模型跑不可能
 * 长出不一致。缺 runStage2 / wfStore 就不注册（和 TTS 路由同一个退法）。
 */
export function registerVideoRoutes(ctx, webServer, deps = {}) {
	const log = deps.log ?? console;
	const wfStore = deps.wfStore;
	const runStage2 = deps.runStage2;
	if (wfStore === undefined || typeof wfStore.get !== "function" || typeof runStage2 !== "function") {
		log.warn?.("dsh-comfyui: 视频二采路由未注册（缺 wfStore / runStage2）");
		return;
	}

	/* 一个会话同时只允许一次二采，同一支视频也只允许一次。二采一次就是几分钟的 GPU 活，双击队列两份
	   是纯浪费；重抽路由和 TTS 路由都已经让面板习惯 409 这个形状了。 */
	const inFlight = /* @__PURE__ */ new Map();

	ctx.effect(() =>
		webServer.register({
			kind: "exact",
			path: VIDEO_STAGE2_ROUTE_PATH,
			handler: guardRoute(async (req, res) => {
				if (req.method !== "POST") return sendError(res, 405, "method not allowed");
				const body = await readJsonBody(req, res, VIDEO_STAGE2_BODY_BYTES);
				if (body === null) return;
				const bodyError = stage2BodyError(body);
				if (bodyError !== null) return sendError(res, 400, bodyError);
				const sessionId = String(body.sessionId).trim();
				const cwd = typeof body.cwd === "string" && body.cwd.trim() !== "" ? resolve(body.cwd.trim()) : process.cwd();
				const videoPath = resolve(String(body.videoPath).trim());

				if (!existsSync(videoPath)) {
					return sendError(res, 404, `二采要的那支视频不在盘上：${videoPath}；它可能已被删除或改名，请在画廊里重新选一支一采视频`);
				}
				const { sidecarPath, sidecar, error: sidecarReadError } = await readVideoStage2Sidecar(videoPath);
				if (sidecarReadError !== null) {
					return sendError(res, 404, `${sidecarReadError}；没有这份归档插件没法复现它的噪波与参数，请重新生成一采预览再推进二采`);
				}
				const workflowName = typeof sidecar?.workflow === "string" ? sidecar.workflow.trim() : "";
				const stored = workflowName === "" ? null : wfStore.get(workflowName);
				const issue = stage2SidecarIssue(sidecar, {
					sidecarPath,
					workflowKnown: stored !== null && stored !== undefined,
					workflowKind: stored?.kind,
				});
				if (issue !== null) return sendError(res, issue.status, issue.error);

				/* 裁定 A：归档声称能跳过一采、latent 产物却不在盘上 → 422，且必须在登记在跑【之前】返回，
				   保证零提交（往下任何一条路都只会走 runStage2，那是 index.js 注入的唯一执行口）。 */
				const latentIssue = stage2LatentIssue(sidecar, dirname(sidecarPath));
				if (latentIssue !== null) return sendError(res, latentIssue.status, latentIssue.error);

				if (inFlight.has(sessionId) || inFlight.has(`video:${videoPath}`)) {
					const busy = inFlight.get(sessionId) ?? inFlight.get(`video:${videoPath}`);
					return sendError(res, 409, `这支视频或这个会话已经有一次二采在跑（${busy}），等它结束再点`);
				}

				const runId = randomUUID();
				const label = `${String(sidecar?.prompt ?? sidecar?.workflow ?? "视频二采").slice(0, 48)}（二采）`;
				inFlight.set(sessionId, videoPath);
				inFlight.set(`video:${videoPath}`, videoPath);
				let result;
				try {
					result = await runStage2({ sessionId, cwd, videoPath, workflowName, runId, label });
				} catch (error) {
					/* 码位按队长在 t4 钉死的口径：执行失败一律 502，但 message 原样透传——runtime 的每一条
					   中文失败（改接受拒、归档与工作流不匹配、会话里没有一采元数据…）都是用户下一步能处理的
					   事，套一层「服务器内部错误」就等于把可操作的信息抹掉。取消（aborted）单独回 409。 */
					const message = error instanceof Error ? error.message : String(error);
					log.warn?.(`dsh-comfyui: 二采直跑失败（会话 ${sessionId}）：${message}`);
					sendError(res, message === "aborted" ? 409 : 502, message === "aborted" ? "这次二采已取消" : message);
					return;
				} finally {
					inFlight.delete(sessionId);
					inFlight.delete(`video:${videoPath}`);
				}
				const files = Array.isArray(result?.files) ? result.files : [];
				if (files.length === 0) {
					const failed = Array.isArray(result?.failures) && result.failures.length > 0 ? result.failures[0].message : "二采没有产出视频";
					sendError(res, 502, `${failed}（会话 ${sessionId}，视频 ${videoPath}）`);
					return;
				}
				sendJson(res, 200, {
					ok: true,
					runId,
					sessionId,
					workflow: result?.workflow ?? workflowName,
					stage: result?.stage ?? 2,
					sourceVideo: result?.sourceVideo ?? videoPath,
					promptId: result?.promptId ?? null,
					promptIds: Array.isArray(result?.promptIds) ? result.promptIds : [],
					files,
					seeds: Array.isArray(result?.seeds) ? result.seeds : (result?.seed === undefined ? [] : [result.seed]),
					latentReserve: result?.latentReserve === true,
					latentMode: result?.latentMode ?? null,
					latentWarn: typeof result?.latentWarn === "string" ? result.latentWarn : null,
					note: stage2RunNote(result),
				});
			}, "POST /comfyui/video/stage2"),
		}),
	);
}
