/* lib 段：0.9.6 需求② 的局部重绘路由（t7）。

   三条入口，全部走同一份内核（lib/inpaint.js），这里只做「校形状 + 调度」：

   GET  /comfyui/inpaint/board —— 局部重绘卡片打开时拉一次：这条工作流的蒙版落点事实（认到哪个节点的
     哪个输入、插件有没有注入那枚 LoadImageMask、蒙版库里有几张、原图与蒙版的尺寸与预览 URL、两条提示词
     纪律）。客户端读的是 source.url、mask.{width,height,sizeMatch}、landing.{detected,notes}、
     promptDiscipline —— 缺键会退化成 note，不崩，但这里按契约给齐。

   GET/POST /comfyui/inpaint/mask —— 蒙版库。GET 把「条目 + 原图」两把键对应的落盘位置读回来（跨会话不丢，
     这是需求②「持久化蒙版编辑器」的服务端那一半）；POST 收蒙版编辑器吐的 PNG（pngBase64，可带 data: 前缀），
     验字节、量尺寸、落进 <store>/masks/<条目>__<原图 stem>-<哈希前 8>.png，再把 path 交回去。
     body 里【没有】cwd：蒙版的位置由 store 决定，跟哪个会话在画无关。

   POST /comfyui/inpaint/run —— 卡片按下「局部重绘」后插件直跑，零对话回合。执行口是 index.js 注入的
     runInpaint（就是 runComfyUI(kind:"inpaint")），与 comfy_inpaint 工具同一条路，两条入口不可能算出
     两份参数。蒙版按 body.mask 里那份盘上路径交给 lib/runtime.js 的 inpaint-mask 那一步去上传，
     路由不碰文件内容，也不开第二个读盘口（读字节进响应只有 /comfyui/outpaint/source 那一处）。

   码位（照扩图那套，别自创）：形状/参数非法 → 400（中文、点名字段与允许范围）；条目查无此名 /
     原图或蒙版不在盘上 → 404；条目不是 kind=inpaint → 400；同一会话已有一次局部重绘在跑 → 409；
     跑完零产物 → 502。能降级的一律 200 + notes（尺寸不一致、蒙版带 alpha、落点来自作者自己接的边）。 */

import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { ROUTE_BASE, guardRoute, readJsonBody, sendError, sendJson } from "../http.js";
import { validSessionId } from "../assets.js";
import { candidatesFor } from "../pick.js";
import { OUTPAINT_MASK_BODY_BYTES, OUTPAINT_RUN_BODY_BYTES, readImageSizeFromPath } from "../outpaint.js";
import { outpaintSourceReasonText, outpaintSourceTicket } from "./outpaint.js";
import {
	InpaintParamError,
	INPAINT_MASK_CHANNEL,
	detectMaskLanding,
	inpaintBoardPayload,
	inpaintLandingReport,
	inpaintGraphPromptLiteral,
	inpaintMissingPromptRejection,
	inpaintPromptSubmitted,
	inpaintStrictSizeRejection,
	maskSizeAudit,
	readInpaintMask,
	validateInpaintRunBody,
	writeInpaintMask,
} from "../inpaint.js";

/** 路由路径常量走 lib/http.js 的 ROUTE_BASE，别处不写第二遍。 */
export const INPAINT_BOARD_ROUTE_PATH = `${ROUTE_BASE}/inpaint/board`;
export const INPAINT_RUN_ROUTE_PATH = `${ROUTE_BASE}/inpaint/run`;
export const INPAINT_MASK_ROUTE_PATH = `${ROUTE_BASE}/inpaint/mask`;

/** board / mask 的查询串字段（多出来的键一概不理，与扩图那套一致）。 */
export const INPAINT_QUERY_FIELDS = Object.freeze(["workflow", "image", "mask", "sessionId", "cwd"]);

/** POST /comfyui/inpaint/mask 的体白名单：蒙版落盘不需要 cwd（位置由 store 决定）。 */
export const INPAINT_MASK_BODY_FIELDS = Object.freeze(["workflow", "image", "pngBase64", "overwrite", "sessionId"]);

/** 条目排序（order 升序 = 面板上排第一的那条 = comfy_inspect 的 ★）。 */
export function rankInpaintEntries(wfStore) {
	return candidatesFor(wfStore, "inpaint");
}

/**
 * 条目解析（resolveOutpaintEntry 的 inpaint 版）：空名 = 排第一的那条并说明 defaulted；
 * 查无此名 / 别的 kind 一律硬错，插件不会替你挑一条别的 kind 来重绘。
 *
 * 返回形状（m00896 真机问题③的根因就在这里，0.9.6 修复轮 5）：成功分支【必须带 `error: null`】，
 * 与 resolveOutpaintEntry(outpaint.js:286/:300 那种 `error: null, errorCode: null`) 同形。以前成功时
 * 这个键根本不存在，而 index.js 的两处调用（预览与提交）写的是 `if (picked.error !== null) throw new
 * Error(picked.error)` ⇒ `undefined !== null` 为真 ⇒ 抛 `new Error(undefined)`，消息为空，宿主最后
 * 只显示一行「Error: 」。有效 H3 条目的 preview/execute 因此在【成功路径】上炸掉。
 * 错误分支保持原样（只带一条中文 `error`）：调用方的判定已改成「只有非空字符串才算解析失败」，
 * 对 missing / null / 空串都安全，所以这里不必给错误分支补 name/meta 那些占位键。
 * 回归钉：tests/verify-0.9.6-inpaint-tool.mjs §1（成功两态 error:null + 空 Error 负控）。
 */
export function resolveInpaintEntry(wfStore, wanted) {
	const name = String(wanted ?? "").trim();
	if (name !== "") {
		const meta = wfStore.get(name);
		if (meta === null || meta === undefined) {
			const known = rankInpaintEntries(wfStore).map((row) => row.name);
			return {
				error: `工作流「${name}」不在插件的工作流列表里；当前可用的局部重绘条目：${known.length === 0 ? "（一条都没有）" : known.join("、")}。`,
			};
		}
		if (meta.kind !== "inpaint") {
			return { error: `条目「${name}」是 ${meta.kind} 类型，局部重绘只认 kind=inpaint 的条目；请在面板里把它归到「局部重绘」分类，或改用 comfy_edit。` };
		}
		return { name, meta, defaulted: false, note: null, error: null };
	}
	const ranked = rankInpaintEntries(wfStore);
	if (ranked.length === 0) {
		return { error: "没有任何 kind=inpaint 的条目：请先在面板「局部重绘」分类里导入一条带蒙版链的工作流（例如 H3 局部重绘导出包），插件不会替你挑一条别的 kind 来重绘。" };
	}
	const first = ranked[0];
	return { name: first.name, meta: first.entry ?? null, defaulted: true, note: `没有点名 workflow：用了「局部重绘」分类里排第一的那条「${first.name}」（共 ${ranked.length} 条可用）。要换一条请显式带上 workflow。`, error: null };
}

/** board / mask 的查询串校形状（只校必需的两把键，其它键留着不理，跟扩图那套一样）。 */
export function inpaintQueryError(searchParams) {
	const workflow = searchParams.get("workflow");
	if (workflow !== null && workflow !== "" && typeof workflow !== "string") return "workflow 必须是字符串";
	const image = searchParams.get("image");
	if (image === null || image === "") return "缺少 image：局部重绘要知道给哪张原图配蒙版（盘上的绝对路径，或面板已上传图的 image_name）";
	if (typeof image !== "string") return "image 必须是字符串";
	return null;
}

/** 查询串里的 cwd：只有绝对路径才当基准用（同扩图卡片），其它一律空。 */
export function inpaintQueryCwd(searchParams) {
	const raw = typeof searchParams.get("cwd") === "string" ? searchParams.get("cwd").trim() : "";
	return isAbsolute(raw) ? resolve(raw) : "";
}

/** body → runComfyUI 的 params（同 outpaintRunParams：undefined 一概不进 params，cardRun 永不当模型参数）。 */
export function inpaintRunParams(body) {
	const params = {
		image_path: typeof body.image === "string" ? body.image.trim() : undefined,
		mask_path: typeof body.mask === "string" ? body.mask.trim() : undefined,
		prompt: typeof body.prompt === "string" ? body.prompt : undefined,
		negative: typeof body.negative === "string" ? body.negative : undefined,
		seed: body.seed,
		count: body.count,
		mp: body.mp,
		width: body.width,
		height: body.height,
		strict: body.strict,
	};
	for (const slot of ["image2", "image3", "image4", "image5", "image6", "image7", "image8"]) {
		if (typeof body[slot] === "string" && body[slot].trim() !== "") params[slot] = body[slot].trim();
	}
	return Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined && value !== ""));
}

/**
 * 局部重绘蒙版的读盘/落盘 + 预览 URL 铸票（铸的是 store/masks 那份 PNG 的票，
 * 取图仍走 GET /comfyui/outpaint/source —— 全插件只有那一处把盘上字节变成响应体，别开第二个）。
 */
function inpaintMaskReadout(maskInfo, { sessionId = null, cwd = null } = {}) {
	if (maskInfo === null || maskInfo?.path === undefined) {
		return { url: null, reason: "empty", text: "蒙版库里没有这张图的蒙版：先在卡片上画一笔并保存（POST /comfyui/inpaint/mask），插件才有东西可显示。" };
	}
	/* 铸票器自己从不 return null：它交的是 {url, code, abs, detail}，判不过是带码的（0.9.3 ① 的口径），
	   所以这里直接把码转成中文交给卡片，别再让卡片对着「URL 为空」猜三种原因。 */
	const ticket = outpaintSourceTicket({ image: maskInfo.path, sessionId, cwd });
	if (ticket.url === null) return { url: null, reason: ticket.code, text: outpaintSourceReasonText(ticket.code, ticket.detail) };
	return { url: ticket.url, reason: null, text: null };
}

export function registerInpaintRoutes(ctx, webServer, deps = {}) {
	const log = deps.log ?? console;
	const wfStore = deps.wfStore;
	const runInpaint = deps.runInpaint;
	if (wfStore === undefined || typeof wfStore.get !== "function" || typeof wfStore.graphOf !== "function" || typeof runInpaint !== "function") {
		log.warn?.("dsh-comfyui: 局部重绘路由未注册（缺 wfStore / runInpaint）");
		return;
	}
	const storeDir = typeof deps.storeDir === "string" && deps.storeDir.trim() !== "" ? deps.storeDir : wfStore.dir;
	const entryNames = () => {
		try {
			return rankInpaintEntries(wfStore).map((row) => row.name);
		} catch {
			return [];
		}
	};
	const inFlight = /* @__PURE__ */ new Map();

	/* GET /comfyui/inpaint/board —— 卡片一次性读数：落点 + 蒙版 + 原图 + 纪律。 */
	ctx.effect(() =>
		webServer.register({
			kind: "exact",
			path: INPAINT_BOARD_ROUTE_PATH,
			handler: guardRoute(async (req, res) => {
				if (req.method !== "GET" && req.method !== "HEAD") return sendError(res, 405, "method not allowed");
				const q = new URL(req.url ?? INPAINT_BOARD_ROUTE_PATH, "http://127.0.0.1").searchParams;
				const bad = inpaintQueryError(q);
				if (bad !== null) return sendError(res, 400, bad);
				const picked = resolveInpaintEntry(wfStore, q.get("workflow") ?? "");
				if (picked.error) return sendError(res, picked.error.includes("不在插件的工作流列表里") || picked.error.startsWith("没有任何") ? 404 : 400, picked.error);
				const meta = picked.meta ?? wfStore.get(picked.name);
				const graph = wfStore.graphOf(picked.name);
				if (graph === null) return sendError(res, 404, `条目「${picked.name}」的图文件读不出来（store/workflows/inpaint 里那份 JSON 不在或坏了）：请重新导入。`);
				const sessionId = typeof q.get("sessionId") === "string" ? q.get("sessionId").trim() : "";
				const boardCwd = inpaintQueryCwd(q);
				const imagePath = String(q.get("image") ?? "").trim();
				const sourceAbs = imagePath === "" ? "" : resolve(boardCwd, imagePath);
				const source = { name: imagePath, width: null, height: null };
				let sourceNote = null;
				if (sourceAbs !== "" && existsSync(sourceAbs)) {
					const dims = readImageSizeFromPath(sourceAbs);
					source.width = dims?.width ?? null;
					source.height = dims?.height ?? null;
					if (dims === null) sourceNote = "原图的尺寸读不出来（文件头不是插件认识的位图格式）：插件不做蒙版尺寸核对，也不替你缩放。";
				} else if (sourceAbs !== "") {
					/* 面板已上传图的 image_name 走到这里也一样：它不在盘上，但提交期照样能用（运行层会按名字复用）。 */
					sourceNote = "这张原图不在盘上（可能是面板里已上传的 image_name）：尺寸核对跳过，提交时插件按名字复用 ComfyUI 上那份。";
					source.width = null;
					source.height = null;
				}
				/* 蒙版：查询带了 mask 就用那个路径（卡片刚保存后会带），否则按「条目 + 原图」两把键去蒙版库读回。 */
				const maskArg = String(q.get("mask") ?? "").trim();
				let maskInfo = null;
				if (maskArg !== "") {
					const maskAbs = isAbsolute(maskArg) ? maskArg : resolve(boardCwd, maskArg);
					const st = existsSync(maskAbs) ? readImageSizeFromPath(maskAbs) : null;
					maskInfo = existsSync(maskAbs)
						? { path: maskAbs, width: st?.width ?? null, height: st?.height ?? null, bytes: null, savedAt: null, alpha: null }
						: { path: maskAbs, width: null, height: null, bytes: null, savedAt: null, alpha: null, missingOnDisk: true };
				} else {
					maskInfo = await readInpaintMask({ storeDir, entryName: picked.name, imagePath });
				}
				const landing = inpaintLandingReport(meta, graph, meta?.bindings ?? []);
				const readout = inpaintMaskReadout(maskInfo?.missingOnDisk ? null : maskInfo, { sessionId: sessionId === "" ? null : sessionId, cwd: boardCwd === "" ? null : boardCwd });
				const sourceTicket = sourceAbs !== "" && existsSync(sourceAbs) ? outpaintSourceTicket({ image: sourceAbs, sessionId: sessionId === "" ? null : sessionId, cwd: boardCwd === "" ? null : boardCwd }) : null;
				const payload = inpaintBoardPayload({
					graph,
					entryName: picked.name,
					bindings: meta?.bindings ?? [],
					source,
					mask: maskInfo ?? {},
					landing,
					workflowDefaulted: picked.defaulted,
					sourceUrl: sourceTicket?.url ?? null,
					sourceUrlReason: sourceTicket === null ? (sourceAbs === "" ? "empty" : "not-on-disk") : sourceTicket.code === "ok" ? null : sourceTicket.code,
					sourceUrlReasonText: sourceTicket === null ? (sourceAbs === "" ? "没有带 image：插件不知道给哪张原图配蒙版，也就没有可显示的图。" : "这张原图不在盘上（可能是面板里已上传的 image_name）：铸票要的是盘上的绝对路径。") : sourceTicket.code === "ok" ? null : outpaintSourceReasonText(sourceTicket.code, sourceTicket.detail),
					maskUrl: readout.url,
					maskUrlReason: readout.reason,
					maskUrlReasonText: readout.text,
					promptDefault: meta?.defaults?.prompt ?? null,
					strict: q.get("strict") === "true",
					effectiveCount: typeof deps.effectiveCount === "function" ? deps.effectiveCount(meta) : null,
				});
				if (sourceNote !== null) payload.notes.push(sourceNote);
				if (maskInfo?.missingOnDisk === true) payload.notes.push(`查询里带的 mask 路径在盘上找不到（${maskInfo.path}）：蒙版库里的位置由「条目 + 原图」决定，插件不会替你新建目录。`);
				if (picked.note !== null) payload.notes.push(picked.note);
				return sendJson(res, 200, payload);
			}, "GET /comfyui/inpaint/board"),
		}),
	);

	/* GET+HEAD 与 POST 共用【一条】注册，handler 内按 method 分派 —— 口径照 lib/routes/settings.js:1032 那份 /settings。
	 * 宿主的 WebServer.register 按 (kind,path) 查重并 throw（app.asar：`webserver: duplicate <kind> route "<path>"`），
	 * 所以「GET 注册一条 + POST 注册一条」这种写法在真机上是【启动期阻断】：第二次注册直接 throw，POST 落盘入口没了，
	 * 连排在同一个 effect 后面的 run 路由都注册不上。T9 终验（docs/0.9.6-verification.md §4.2 B1）据此把需求② 判成
	 * 有条件通过。测试面的假 webServer 同步改成「同 (kind,path) 重复即 throw」（两份 hostLikeWebServer 桩）：以前它按
	 * path 存 Map，后一份静默吃掉前一份，99 套全绿也咬不出这个 bug（T9 的 V3）。客户端与工具契约都用这一个 path，
	 * 不拆成两条路径。405 的口径与合并前逐字相同（其余动词一律 sendError(res, 405, "method not allowed")）。 */
	const maskReadHandler = async (req, res) => {
		const q = new URL(req.url ?? INPAINT_MASK_ROUTE_PATH, "http://127.0.0.1").searchParams;
		const bad = inpaintQueryError(q);
		if (bad !== null) return sendError(res, 400, bad);
		const picked = resolveInpaintEntry(wfStore, q.get("workflow") ?? "");
		if (picked.error) return sendError(res, picked.error.includes("不在插件的工作流列表里") || picked.error.startsWith("没有任何") ? 404 : 400, picked.error);
		const sessionId = typeof q.get("sessionId") === "string" ? q.get("sessionId").trim() : "";
		const boardCwd = inpaintQueryCwd(q);
		const imagePath = String(q.get("image") ?? "").trim();
		const maskInfo = await readInpaintMask({ storeDir, entryName: picked.name, imagePath });
		const readout = inpaintMaskReadout(maskInfo, { sessionId: sessionId === "" ? null : sessionId, cwd: boardCwd === "" ? null : boardCwd });
		/* 尺寸核对只在两张图都在盘上且量得出来时做；量不出来就当不知道（sizeMatch:null），
		   不拿一个猜出来的数去下结论（与 board 那一路同一个口径）。 */
		const sourceAbs = imagePath === "" ? "" : resolve(boardCwd, imagePath);
		const sourceDims = sourceAbs !== "" && existsSync(sourceAbs) ? readImageSizeFromPath(sourceAbs) : null;
		const audit = maskInfo === null ? { sizeMatch: null, note: "" } : maskSizeAudit({ mask: maskInfo, source: { width: sourceDims?.width ?? null, height: sourceDims?.height ?? null } });
		return sendJson(res, 200, {
			workflow: picked.name,
			mask:
				maskInfo === null
					? null
					: {
							path: maskInfo.path,
							width: maskInfo.width,
							height: maskInfo.height,
							bytes: maskInfo.bytes,
							mtime: maskInfo.mtime,
							url: readout.url,
							urlReason: readout.reason,
							urlReasonText: readout.text,
							alpha: maskInfo.alpha,
							sizeMatch: audit.sizeMatch,
						},
			maskDir: storeDir,
			notes: audit.note === "" ? [] : [audit.note],
		});
	};
	const maskWriteHandler = async (req, res) => {
		const body = await readJsonBody(req, res, OUTPAINT_MASK_BODY_BYTES);
		if (body === null) return;
		if (typeof body !== "object" || Array.isArray(body)) return sendError(res, 400, "请求体必须是 JSON 对象");
		const unknown = Object.keys(body).filter((key) => !INPAINT_MASK_BODY_FIELDS.includes(key));
		if (unknown.length > 0) return sendError(res, 400, `未知字段：${unknown.join(", ")}（只收 ${INPAINT_MASK_BODY_FIELDS.join(" / ")}；蒙版落盘不需要 cwd：位置是 <store>/masks，跟哪个会话在画无关）`);
		const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
		if (sessionId !== "" && !validSessionId(sessionId)) return sendError(res, 400, "sessionId 形状不对：只允许会话目录那一串安全字符。");
		const picked = resolveInpaintEntry(wfStore, typeof body.workflow === "string" ? body.workflow : "");
		if (picked.error) return sendError(res, picked.error.includes("不在插件的工作流列表里") || picked.error.startsWith("没有任何") ? 404 : 400, picked.error);
		const written = await writeInpaintMask({
			storeDir,
			entryName: picked.name,
			imagePath: typeof body.image === "string" ? body.image : "",
			pngBase64: body.pngBase64,
			overwrite: body.overwrite !== false,
		});
		if (written.error) return sendError(res, 400, written.error);
		const readout = inpaintMaskReadout(written, { sessionId: sessionId === "" ? null : sessionId, cwd: null });
		return sendJson(res, 200, {
			workflow: picked.name,
			path: written.path,
			width: written.width,
			height: written.height,
			bytes: written.bytes,
			savedAt: written.savedAt,
			replaced: written.replaced,
			reused: written.reused === true,
			url: readout.url,
			urlReason: readout.url === null ? readout.reason : null,
			urlReasonText: readout.url === null ? readout.text : null,
			/* 空 workflow 会落到分类里排第一的那条（★）—— 这是 inpaint 几条路由共用的口径，
			   但落盘这件事把蒙版挂到了【哪条条目】上必须写在回执里：手搓请求的人不然只能靠猜。 */
			notes: [...(picked.defaulted === true && picked.note ? [picked.note] : []), ...written.notes],
			workflowDefaulted: picked.defaulted === true,
		});
	};
	ctx.effect(() =>
		webServer.register({
			kind: "exact",
			path: INPAINT_MASK_ROUTE_PATH,
			/* 一次注册、两条入口：POST 落盘，GET/HEAD 跨会话读回落盘位置，其余动词 405。
			   分派只看 method，两条入口的既有行为与错误码都不变（落盘 ≤16 MiB 的上限在 readJsonBody 里）。 */
			handler: guardRoute(async (req, res) => {
				if (req.method === "POST") return maskWriteHandler(req, res);
				if (req.method !== "GET" && req.method !== "HEAD") return sendError(res, 405, "method not allowed");
				return maskReadHandler(req, res);
			}, "GET|HEAD|POST /comfyui/inpaint/mask"),
		}),
	);

	/* POST /comfyui/inpaint/run —— 卡片直跑（体 ≤32 KiB；蒙版字节不进 body，只进 path）。 */
	ctx.effect(() =>
		webServer.register({
			kind: "exact",
			path: INPAINT_RUN_ROUTE_PATH,
			handler: guardRoute(async (req, res) => {
				if (req.method !== "POST") return sendError(res, 405, "method not allowed");
				const body = await readJsonBody(req, res, OUTPAINT_RUN_BODY_BYTES);
				if (body === null) return;
				const bad = validateInpaintRunBody(body);
				if (bad.error !== null) return sendError(res, 400, bad.error);
				const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
				if (sessionId !== "" && !validSessionId(sessionId)) return sendError(res, 400, "sessionId 形状不对：只允许会话目录那一串安全字符（不带这个键也可以）。");
				/* cwd 客户端总会带（可能是空串）：它只是产物落盘的根，不是读盘资格闸（同扩图）。 */
				const cwdArg = typeof body.cwd === "string" ? body.cwd.trim() : "";
				const cwd = cwdArg === "" || !isAbsolute(cwdArg) ? process.cwd() : resolve(cwdArg);
				const cardRun = typeof body.cardRun === "string" && body.cardRun.trim() !== "" ? body.cardRun.trim() : null;
				const picked = resolveInpaintEntry(wfStore, typeof body.workflow === "string" ? body.workflow : "");
				if (picked.error) return sendError(res, picked.error.includes("不在插件的工作流列表里") || picked.error.startsWith("没有任何") ? 404 : 400, picked.error);
				const graph = wfStore.graphOf(picked.name);
				if (graph === null) return sendError(res, 404, `条目「${picked.name}」的图文件读不出来（store/workflows/inpaint 里那份 JSON 不在或坏了）：请重新导入。`);
				const meta = picked.meta ?? wfStore.get(picked.name);
				const landing = inpaintLandingReport(meta, graph, meta?.bindings ?? []);
				if (landing.detected !== true) {
					return sendError(res, 422, `条目「${picked.name}」没有蒙版落点：${(landing.notes ?? []).join("；")}。插件拒绝提交一条「静默不重绘」的图 —— 请在编辑器里把蒙版源接到那个输入，或重存一次让插件注入 LoadImageMask。`);
				}
				/* T8 F1：strict 的尺寸硬拒必须在【占用 inFlight 之前、任何一次 ComfyUI 调用之前】做掉。
				   只拒「两边都从盘上量得出来且不相等」这一种：相等放行；有一边量不出来（PNG 读头失败、
				   或 mask 交的是面板已上传的 image_name，本地根本没有那份文件）一律放行 —— 量不出来
				   不能当成不一致，那只会新增误拒。工具路（comfy_inpaint → runComfyUI）不经过这条路由，
				   同一个内核在 lib/runtime.js 的 inpaint-mask 步骤里、上传蒙版之前再拦一次，
				   两条路都保证「ComfyUI 一次都没收到这一发」。文案只有一份：lib/inpaint.js 的
				   inpaintStrictSizeRejection。 */
				if (body.strict === true) {
					const preMaskRaw = String(body.mask ?? "").trim();
					const preMaskAbs = preMaskRaw === "" ? "" : (isAbsolute(preMaskRaw) ? preMaskRaw : resolve(cwd, preMaskRaw));
					const preMaskDims = preMaskAbs !== "" && existsSync(preMaskAbs) ? readImageSizeFromPath(preMaskAbs) : null;
					const preSourceRaw = String(body.image ?? "").trim();
					const preSourceAbs = preSourceRaw === "" ? "" : (isAbsolute(preSourceRaw) ? preSourceRaw : resolve(cwd, preSourceRaw));
					const preSourceDims = preSourceAbs !== "" && existsSync(preSourceAbs) ? readImageSizeFromPath(preSourceAbs) : null;
					const rejected = inpaintStrictSizeRejection({
						mask: { width: preMaskDims?.width ?? null, height: preMaskDims?.height ?? null },
						source: { width: preSourceDims?.width ?? null, height: preSourceDims?.height ?? null },
						where: "POST /comfyui/inpaint/run 的提交前预检（没有占用会话槽，也没有向 ComfyUI 提交或上传任何东西）",
					});
					if (rejected !== null) return sendError(res, 400, rejected);
				}
				/* 0.9.7 ⑬-b（docs/0.9.7-prompt-guard-recon.md §3.2）：prompt 必填的 HTTP 预检。
				   位置是硬要求：排在 strict 尺寸预检之后、占用 inFlight 之前 ⇒ 卡片拿 400（不是 500），
				   而且【不占会话槽】：同一 sessionId+workflow 连点两次都是 400，不会冒出 409。
				   D3（不带 prompt 键 / 空串：客户端 inpaintRunBodyOf 会把空值抹掉）与
				   D4（全空白串：inpaintRunParams 只比 !== ""）都在这一关挡下；内核门
				   （lib/runtime.js 的 inpaint-prompt-required，排在上传蒙版之前）仍然在后面兜第二发。
				   判据与文案与内核门同一份（lib/inpaint.js），两条路口径一致。 */
				if (!inpaintPromptSubmitted(body.prompt)) {
					return sendError(
						res,
						400,
						inpaintMissingPromptRejection({
							entryName: picked.name,
							graphLiteral: inpaintGraphPromptLiteral(graph, meta?.bindings ?? []),
							where: "POST /comfyui/inpaint/run 的提交前预检（没有占用会话槽，也没有向 ComfyUI 提交或上传任何东西）",
						}),
					);
				}
				const lockKey = `${sessionId}|${picked.name}`;
				if (inFlight.has(lockKey)) {
					return sendError(res, 409, `会话 ${sessionId || "（未点名）"} 里条目「${picked.name}」已经有一次局部重绘在跑：等它结束再提交（同一会话不并发跑同一条局部重绘）。`);
				}
				inFlight.set(lockKey, true);
				try {
					const result = await runInpaint({
						sessionId,
						cwd,
						workflowName: picked.name,
						params: inpaintRunParams(body),
						runId: `inp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
						/* 0.9.7 ⑬-b：label 口径与工具路（index.js 的 comfy_inpaint.execute）对齐 ——
						   旧写法在 prompt 是空白串时会交出一个【空 label】（门落地后这是防御，
						   但两条路口径不一致本身是 0.9.6 就有的小漂移）。 */
						label: inpaintPromptSubmitted(body.prompt) ? body.prompt.trim().slice(0, 48) : "局部重绘",
						cardRun,
						entryNames: entryNames(),
					});
					const files = Array.isArray(result?.files) ? result.files : [];
					const notes = [...(landing.notes ?? []), ...(Array.isArray(result?.inpaintNotes) ? result.inpaintNotes : []), ...(Array.isArray(result?.notes) ? result.notes : [])];
					if (picked.note !== null) notes.push(picked.note);
					if (files.length === 0) {
						const failures = Array.isArray(result?.failures) ? result.failures : [];
						return sendError(res, 502, `局部重绘跑完一张产物都没有：${failures.length === 0 ? "没有任何失败记录" : failures.join("；")}。（蒙版落到 #${landing.node}.${landing.input}，channel=${INPAINT_MASK_CHANNEL}）`);
					}
					return sendJson(res, 200, {
						...result,
						workflow: picked.name,
						workflowDefaulted: picked.defaulted,
						inpaintLanding: result?.inpaintLanding ?? { detected: true, node: landing.node, input: landing.input, channel: INPAINT_MASK_CHANNEL, source: landing.source },
						notes,
					});
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					if (error instanceof InpaintParamError) return sendError(res, error.statusCode ?? 400, message);
					log.warn?.(`dsh-comfyui: 局部重绘路由失败（条目「${picked.name}」）：${message}`);
					return sendError(res, 500, `局部重绘提交失败：${message}`);
				} finally {
					inFlight.delete(lockKey);
				}
			}, "POST /comfyui/inpaint/run"),
		}),
	);
}
