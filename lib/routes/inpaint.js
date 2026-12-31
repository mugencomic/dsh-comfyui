/* lib 段：0.9.6 需求② 的局部重绘路由（t7）。

   三条入口，全部走同一份内核（lib/inpaint.js），这里只做「校形状 + 调度」：

   GET  /comfyui/inpaint/board —— 局部重绘卡片打开时拉一次：这条工作流的蒙版落点事实（认到哪个节点的
     哪个输入、插件有没有注入那枚 LoadImageMask、蒙版库里有几张、原图与蒙版的尺寸与预览 URL、两条提示词
     纪律）。客户端读的是 source.url、mask.{width,height,sizeMatch}、landing.{detected,notes}、
     promptDiscipline —— 缺键会退化成 note，不崩，但这里按契约给齐。

   GET/POST /comfyui/inpaint/mask —— 蒙版库。GET 把「条目 + 原图」两把键对应的落盘位置读回来（跨会话不丢，
     这是需求②「持久化蒙版编辑器」的服务端那一半）；POST 收蒙版编辑器吐的 PNG（pngBase64，可带 data: 前缀），
     验字节、量尺寸、落进 <store>/masks/<条目>__<原图 stem>-<哈希前 8>.png，再把 path 交回去。
     body 里【没有】cwd：蒙版的目录由 store 决定；0.9.11 R4 之后文件名里多一段会话哈希（位置仍在 <store>/masks）。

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
	inpaintCardIdOf,
	inpaintCardIdRejection,
	inpaintMaskCandidateLines,
	inpaintMaskCardLines,
	inpaintLandingReport,
	inpaintMaskSourceNote,
	inpaintGraphPromptLiteral,
	inpaintDenoiseBindingOf,
	inpaintDenoiseUnboundRejection,
	inpaintMissingPromptRejection,
	inpaintPromptSubmitted,
	inpaintStrictSizeRejection,
	findInpaintMaskByCardId,
	findSessionInpaintMasksForImage,
	listInpaintMaskCards,
	maskSizeAudit,
	readInpaintMask,
	findForeignInpaintMasks,
	validateInpaintRunBody,
	withInpaintDenoiseBinding,
	withMaskColorBinding,
	writeInpaintMask,
} from "../inpaint.js";
import {
	INPAINT_REFINE_BODY_BYTES,
	INPAINT_REFINE_PAD_PX,
	INPAINT_REFINE_SYSTEM_PROMPT,
	cleanInpaintRefineResponse,
	decodeInpaintCrop,
	decodeInpaintRefineSource,
	gateInpaintRefineAttachment,
	inpaintRefineFailure,
	inpaintRefineInstruction,
	inpaintRefinePayload,
	validateInpaintRefineBody,
} from "../inpaint.js";

/** 路由路径常量走 lib/http.js 的 ROUTE_BASE，别处不写第二遍。 */
export const INPAINT_BOARD_ROUTE_PATH = `${ROUTE_BASE}/inpaint/board`;
export const INPAINT_RUN_ROUTE_PATH = `${ROUTE_BASE}/inpaint/run`;
export const INPAINT_MASK_ROUTE_PATH = `${ROUTE_BASE}/inpaint/mask`;
/* 0.9.10 需求③④：卡片上那颗「精确描述」的后端。单独一条 path、只有 POST ——
   它既不落盘也不跑图，跟上面三条各管各的，别把它们混成一条多入口路由。 */
export const INPAINT_REFINE_ROUTE_PATH = `${ROUTE_BASE}/inpaint/refine`;

/** board / mask 的查询串字段（多出来的键一概不理，与扩图那套一致）。
    1.0.2 t2 (b)：多收一枚 cardId = 这张预览表自己的 id（卡片从 preview 载荷的 cardId 带回来）。
    它只做身份：蒙版按「预览表 + 原图」1:1 找回，换条目、换链之后仍指向同一份。 */
export const INPAINT_QUERY_FIELDS = Object.freeze(["workflow", "image", "mask", "sessionId", "cwd", "cardId"]);

/** POST /comfyui/inpaint/mask 的体白名单：蒙版落盘不需要 cwd（位置由 store 决定）。 */
/* 1.0.2 t2 (a)：cardId = 画这笔蒙版的那张预览表。带了它，落盘名就多一段 `-c<id>`，
   于是这张卡之后换条目/换链都还认这份蒙版；不带 ⇒ 逐字节按 0.9.11 那一格落（旧调用零变化）。 */
export const INPAINT_MASK_BODY_FIELDS = Object.freeze(["workflow", "image", "pngBase64", "overwrite", "sessionId", "cardId"]);

/**
 * 「精确描述」这一发的墙钟上限（毫秒）。一次改写在本地模型上可以跑到几十秒，
 * 但插件不能把一张卡吊到无限久：超时主动断流，并交回一条说明这次为什么没改（原提示词不动）。
 */
export const INPAINT_REFINE_TIMEOUT_MS = 60_000;

/**
 * 交给附件服务的内部文件名。条目名里的非安全字符全塌成 `-`（中文条目名会塌成一串横线，
 * 不要紧：这只是宿主附件库里的一份缓存键，给用户看的名字仍然是条目名）。
 * 1.0.3 需求①：role="source" 时多一段 `src-` —— 整图缩略与裁图是两份附件，名字不能撞。
 */
export function inpaintRefineAttachmentName(entryName, crop, role = "crop") {
	const slug = String(entryName ?? "entry")
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48) || "entry";
	return `dsh-inpaint-refine-${role === "source" ? "src-" : ""}${slug}-${Number(crop?.width) || 0}x${Number(crop?.height) || 0}.png`;
}

/**
 * 路由侧取宿主服务（llm / attachments）的安全读法：测试桩的 ctx 可能根本没有 get，
 * 真机上拿不到服务也不算崩溃 —— 调用方一律降级成「这条路做不了」并给用户一句中文说明。
 */
function safeCtxGet(ctx, name) {
	try {
		return typeof ctx?.get === "function" ? (ctx.get(name) ?? null) : null;
	} catch {
		return null;
	}
}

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

/**
 * 降噪值进 params 前的归一（1.0.0 t7：收 0.9.11 审查 t9 的硬伤 (b)）。
 * 为什么必须归一：`validateInpaintRunBody`（lib/inpaint.js）收的是 `Number(body.denoise)` 落在不在 0~1 内，
 * 所以手写脚本传 `"0.5"` 这种【数值字符串】是合法的、能过校验；但运行侧的 `applyBindings` /
 * `normalizeBindValue` 不做类型归一，原样透传就会把字符串写进 ComfyUI 的 FLOAT 控件 —— 服务端按自己的
 * 类型把它丢掉，既不报错也不回话 ⇒ 用户明明调了降噪，那一发却按工作流导入值跑，还看不见原因。
 * 归一之后卡片与脚本两条路落到同一个 number。非有限数在这里交 undefined（= 不进 params）：
 * 那一串本该先被 400 拦下（`denoise 必须是 0~1 之间的数字`），走到这里只当「没带这一键」回落，绝不写值。
 */
export function inpaintDenoiseParamOf(value) {
	if (value === undefined || value === null || value === "") return undefined;
	const n = Number(value);
	return Number.isFinite(n) ? n : undefined;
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
		/* 0.9.11 复测⑦（backlog:51-52）：卡片滑杆的降噪值交进 params（类型已由上面那枚归一器统一成 number；键名 = 占位符名 denoise，
		   与 autoBind R7 写的那行绑定同名）。形状已在 validateInpaintRunBody 校过（0~1）。
		   上面那行 filter 会把 undefined/空串抹掉 ⇒ 不带这一键就是【不进 params】，
		   运行层因此按「条目 defaults > 图内字面值」回落（用户口径：默认取该工作流导入值）。 */
		denoise: inpaintDenoiseParamOf(body.denoise),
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
	/* 「精确描述」的并发闸门（与 inFlight 分开：一次 refine 不是一次作业，不占 ComfyUI 的会话槽，
	   但它会花一次真实的模型调用 —— 同一会话+条目+原图同时来两次就是重复花钱，第二次直接 409。 */
	const refineInFlight = /* @__PURE__ */ new Set();

	/* 1.0.2 t2 (b)(d)：卡片这一侧的蒙版回捡 —— 与工具路（index.js 预览/提交）同一个次序、同一份措辞
	   （来源说明只有 lib/inpaint.js 的 inpaintMaskSourceNote 一份，两条路不会各说各话）。
	   ① 带了 cardId（本卡的预览表 id）⇒ 按这张卡 1:1 取回：同一张卡换条目、换链之后仍是这一份；
	   ② 没带或这张卡在这张图上还没有蒙版 ⇒ 本会话这张图上【最近保存】的那份（跨条目、跨预览表 ——
	      正是用户 m00822 那次「复用刚才画好的蒙版」捡不回来的那一档，成本全压在模型 glob 上）；
	   ③ 还没有 ⇒ 退回 0.9.11 的「条目 + 原图 + 会话」那一格（没有 sessionId 的旧宿主/直调路由走的就是这一格，
	      与 0.9.10 的旧命名口径逐字相同，tests/verify-0.9.7-inpaint-size.mjs:267 钉着）；
	   ④ 仍然没有 ⇒ 只在 notes / foreignMasks 里【点名】候选（跨会话与旧命名那份，绝对路径写全）——
	      0.9.11 R4 的隔离一字不动：别的会话、别的原图的蒙版绝不自动命中。
	   显式 mask 路径那一支在调用方各自处理（board 与卡片刷新会带 mask 参数，显式路径永远最高优先）。 */
	const lookupSessionMask = async ({ entryName, imagePath, sessionId, cardRaw }) => {
		const cardId = inpaintCardIdOf(cardRaw);
		const cardRequested = typeof cardRaw === "string" ? cardRaw.trim() : "";
		const out = { cardId, maskInfo: null, from: null, candidates: [], recentCards: [], notes: [] };
		if (imagePath === "") return out;
		/* 先扫一遍本会话这张图的候选：命中与点名共用这一份，不多扫第二次。 */
		out.candidates = await findSessionInpaintMasksForImage({ storeDir, imagePath, sessionId, limit: 5 });
		if (cardId !== "") {
			const own = await findInpaintMaskByCardId({ storeDir, cardId, imagePath, sessionId });
			if (own !== null) {
				out.maskInfo = own;
				out.from = { via: "card", cardId, entryName: own.entryNameOfName ?? "", path: own.path };
			} else {
				const otherImage = await findInpaintMaskByCardId({ storeDir, cardId, sessionId });
				if (otherImage !== null) {
					out.notes.push(`预览表 ${cardId} 名下已经有一份蒙版，但它配的是【别的原图】（${otherImage.path}）：跟本次这张原图对不上，插件不拿它顶上 —— 不同原图的蒙版绝不互相命中。`);
				}
			}
		} else if (cardRequested !== "") {
			/* 带了 id 却归一不成：不静默忽略，也不假装库里干净。卡片带错 id 会把蒙版挂到另一张卡上，
			   那种错位比一次点名难查得多，所以把「这次这枚 id 我不认」和「本会话还有哪些」一起端出来。 */
			const reject = inpaintCardIdRejection(cardRequested, "GET /comfyui/inpaint/board 与 /comfyui/inpaint/mask 的查询串");
			if (reject !== null) out.notes.push(reject);
			out.recentCards = await listInpaintMaskCards({ storeDir, sessionId, limit: 5 });
			if (out.recentCards.length > 0) {
				out.notes.push(`这个会话里存过蒙版的预览表（把左边那串当 cardId / mask_from_card 交回来即可）：\n${inpaintMaskCardLines(out.recentCards).join("\n")}`);
			}
		}
		if (out.maskInfo === null && out.candidates.length > 0) {
			const hit = out.candidates[0];
			out.maskInfo = hit;
			out.from = { via: "session-scan", cardId: hit.cardId ?? "", entryName: hit.entryNameOfName ?? "", path: hit.path };
			if (cardId !== "") {
				out.notes.push(`这张预览表（id ${cardId}）在这张图上还没有自己的蒙版：先铺本会话这张图上最近保存的那份（来源见上面那条）。在这张卡上保存一次，它就归 ${cardId} 了。`);
			}
		}
		if (out.maskInfo === null) {
			const legacy = await readInpaintMask({ storeDir, entryName, imagePath, sessionId });
			if (legacy !== null) {
				out.maskInfo = legacy;
				out.from = { via: "library", entryName, path: legacy.path };
			}
		}
		if (out.maskInfo === null && out.recentCards.length === 0 && sessionId !== "") {
			out.recentCards = await listInpaintMaskCards({ storeDir, sessionId, limit: 5 });
		}
		return out;
	};

	/* 载荷里的候选行（卡片与模型都能直接读；绝对路径 + 哪张预览表 + 哪条条目那一格 + 存的时间）。 */
	const candidateRows = (rows = []) =>
		(Array.isArray(rows) ? rows : []).map((row) => ({
			cardId: row.cardId ?? null,
			path: row.path,
			entryName: row.entryNameOfName ?? row.entryName ?? null,
			mtime: row.mtime ?? null,
			bytes: row.bytes ?? null,
			width: row.width ?? null,
			height: row.height ?? null,
		}));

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
				let payloadForeignNote = null;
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
				let maskFrom = null;
				let maskCandidates = [];
				let recentMaskCards = [];
				const boardCardId = inpaintCardIdOf(q.get("cardId") ?? "");
				let boardCardNotes = [];
				if (maskArg !== "") {
					const maskAbs = isAbsolute(maskArg) ? maskArg : resolve(boardCwd, maskArg);
					const st = existsSync(maskAbs) ? readImageSizeFromPath(maskAbs) : null;
					maskInfo = existsSync(maskAbs)
						? { path: maskAbs, width: st?.width ?? null, height: st?.height ?? null, bytes: null, savedAt: null, alpha: null }
						: { path: maskAbs, width: null, height: null, bytes: null, savedAt: null, alpha: null, missingOnDisk: true };
					maskFrom = { via: "explicit", path: maskAbs };
				} else {
					/* 0.9.11 R4：board 这一路也按会话隔离读回 —— 卡片画布上铺的那份与 mask GET 必须同一口径，
					   否则会出现「画布上有条旧蒙版、GET 却说库里没有」这种自相矛盾的状态。
					   旧命名 / 别的会话那份不自动铺，只在 notes 里点名（下面 foreignNote）。
					   1.0.2 t2：这一路从「条目 + 原图 + 会话」那一格起步，多读两档 —— 本卡的预览表 id（1:1）
					   与本会话这张图最近保存的那份（跨条目）。隔离条件一个没松：会话段仍是硬条件。 */
					const lookup = await lookupSessionMask({ entryName: picked.name, imagePath, sessionId, cardRaw: q.get("cardId") ?? "" });
					maskInfo = lookup.maskInfo;
					maskFrom = lookup.from;
					maskCandidates = candidateRows(lookup.candidates);
					recentMaskCards = lookup.recentCards;
					boardCardNotes = lookup.notes;
					if (maskInfo === null && imagePath !== "") {
						const foreign = await findForeignInpaintMasks({ storeDir, entryName: picked.name, imagePath, sessionId });
						if (foreign.length > 0) {
							payloadForeignNote = `这张「条目 + 原图」在本会话里没有已保存的蒙版（0.9.11 起蒙版按会话隔离，旧会话画的不会自动铺到画布上）。库里另有 ${foreign.length} 份同条目同原图的旧蒙版：${foreign.map((item) => `${item.name}（${item.bytes} 字节 · ${item.mtime}${item.legacyNaming ? " · 0.9.10 旧命名那份" : " · 别的会话画的"}）`).join("；")}。要沿用其中某一份：把它的【绝对路径】当 mask 交回来（工具路传 mask 参数），或在别的会话里重新画一张。${foreign.map((item) => `· ${item.path}`).join("\n")}`;
						}
					}
				}
				/* v1.0.1 R2: 卡片这一侧同样要看到 mask_color 那一行（1.0.1 之前存的局部重绘条目没写它），
				   否则面板「默认值」里钉的标记颜色在图上永远不生效，而 comfy_inspect 已经把它当在读的值报出来了。
				   补法与上面 denoise 同一处先例：只在缺这一行时追加，图里认不出那枚 color 就一行也不补。 */
				const bindings = withMaskColorBinding(graph, withInpaintDenoiseBinding(graph, meta?.bindings ?? []));
				const landing = inpaintLandingReport(meta, graph, bindings);
				const readout = inpaintMaskReadout(maskInfo?.missingOnDisk ? null : maskInfo, { sessionId: sessionId === "" ? null : sessionId, cwd: boardCwd === "" ? null : boardCwd });
				const sourceTicket = sourceAbs !== "" && existsSync(sourceAbs) ? outpaintSourceTicket({ image: sourceAbs, sessionId: sessionId === "" ? null : sessionId, cwd: boardCwd === "" ? null : boardCwd }) : null;
				const payload = inpaintBoardPayload({
					graph,
					entryName: picked.name,
					bindings,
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
					/* 0.9.11 复测⑦：滑杆默认值的回落链要有这一把（条目 defaults 优先于图内字面值）。
					   只交 defaults 那一份对象，载荷里的 denoise 报告在 lib/inpaint.js 一次算清。 */
					entryDefaults: meta?.defaults ?? null,
					/* 1.0.2 t2 (d)：卡片身份 + 蒙版来历 + 还有哪些可捡，全部端在载荷里（模型/卡片零成本）。 */
					cardId: boardCardId === "" ? null : boardCardId,
					maskFrom,
					maskCandidates,
					recentMaskCards,
				});
				if (sourceNote !== null) payload.notes.push(sourceNote);
				for (const note of boardCardNotes) if (note !== "") payload.notes.push(note);
				if (payloadForeignNote !== null) payload.notes.push(payloadForeignNote);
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
		/* 0.9.11 R4（用户 2026-12-24 验收 + 队长裁定 3）：读回按【会话】隔离 —— 本会话画过并保存的那份才会自动命中。
		   拿不到 sessionId（旧宿主没往这一格注入）时 sessionId 为空 ⇒ 落回 0.9.10 的旧命名，行为与以前逐字相同。
		   库里只有「别的会话 / 旧命名」那份时【不自动命中】，只在 notes 里点名它、并说明怎么显式用它。
		   1.0.2 t2 (b)(c)：这一读多两档 —— 查询带来的预览表 id（这张卡 1:1 那份）优先，其次本会话这张图上
		   最近保存的那份（跨条目）；再落回上面那一格。会话段仍是硬条件，别的会话只点名不命中。
		   卡片刷新（画布上铺哪份）与工具路（comfy_inpaint 不带 mask 时捡哪份）必须同一口径，否则会矛盾。 */
		const lookup = await lookupSessionMask({ entryName: picked.name, imagePath, sessionId, cardRaw: q.get("cardId") ?? "" });
		const maskInfo = lookup.maskInfo;
		const foreign = maskInfo === null && imagePath !== ""
			? await findForeignInpaintMasks({ storeDir, entryName: picked.name, imagePath, sessionId })
			: [];
		const readout = inpaintMaskReadout(maskInfo, { sessionId: sessionId === "" ? null : sessionId, cwd: boardCwd === "" ? null : boardCwd });
		/* 尺寸核对只在两张图都在盘上且量得出来时做；量不出来就当不知道（sizeMatch:null），
		   不拿一个猜出来的数去下结论（与 board 那一路同一个口径）。 */
		const sourceAbs = imagePath === "" ? "" : resolve(boardCwd, imagePath);
		const sourceDims = sourceAbs !== "" && existsSync(sourceAbs) ? readImageSizeFromPath(sourceAbs) : null;
		const audit = maskInfo === null ? { sizeMatch: null, note: "" } : maskSizeAudit({ mask: maskInfo, source: { width: sourceDims?.width ?? null, height: sourceDims?.height ?? null } });
		return sendJson(res, 200, {
			workflow: picked.name,
			/* 这张卡自己的 id（查询带了才写；面板直接开的卡片没有这一枚 ⇒ null）。 */
			cardId: lookup.cardId === "" ? null : lookup.cardId,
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
							/* 1.0.2 t2 (d)：这份蒙版归谁、怎么捡到的（additive，旧客户端不读也不影响）。 */
							cardId: maskInfo.cardId ?? lookup.from?.cardId ?? null,
							via: lookup.from?.via ?? null,
							fromEntry: maskInfo.entryNameOfName ?? lookup.from?.entryName ?? null,
							sourceNote: inpaintMaskSourceNote(lookup.from),
						},
			maskDir: storeDir,
			foreignMasks: foreign,
			/* 本会话这张图上还有哪些蒙版（含别的预览表、别的条目那一格），新在前；跨会话那份在 foreignMasks 里。 */
			maskCandidates: candidateRows(lookup.candidates),
			recentMaskCards: lookup.recentCards,
			notes: [
				...lookup.notes,
				...(maskInfo === null ? [] : [inpaintMaskSourceNote(lookup.from)].filter((line) => line !== "")),
				...(audit.note === "" ? [] : [audit.note]),
				...(foreign.length === 0 ? [] : [
					`这张「条目 + 原图」在本会话里没有已保存的蒙版（0.9.11 起蒙版按会话隔离，旧会话画的不会自动铺上来）。库里另有 ${foreign.length} 份同条目同原图的旧蒙版：${foreign.map((item) => `${item.name}（${item.bytes} 字节 · ${item.mtime}${item.legacyNaming ? " · 0.9.10 旧命名那份" : " · 别的会话画的"}）`).join("；")}。要沿用其中某一份：把它的【绝对路径】当 mask 交回来（工具路传 mask 参数），或在别的会话里重新画一张。${foreign.map((item) => `· ${item.path}`).join("\n")}`,
				]),
			],
		});
	};
	const maskWriteHandler = async (req, res) => {
		const body = await readJsonBody(req, res, OUTPAINT_MASK_BODY_BYTES);
		if (body === null) return;
		if (typeof body !== "object" || Array.isArray(body)) return sendError(res, 400, "请求体必须是 JSON 对象");
		const unknown = Object.keys(body).filter((key) => !INPAINT_MASK_BODY_FIELDS.includes(key));
		if (unknown.length > 0) return sendError(res, 400, `未知字段：${unknown.join(", ")}（只收 ${INPAINT_MASK_BODY_FIELDS.join(" / ")}；蒙版落盘不需要 cwd：目录是 <store>/masks，文件名带会话段 —— 哪个会话画的决定它归谁，见 R4）`);
		const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
		if (sessionId !== "" && !validSessionId(sessionId)) return sendError(res, 400, "sessionId 形状不对：只允许会话目录那一串安全字符。");
		/* 1.0.2 t2 (a)：带了 cardId 就必须认得出 —— 带错 id 会把这笔蒙版挂到另一张预览表上，
		   那种错位事后查不到，所以脏值直接 400 点名字段，不静默忽略（与 cardRun 那条纪律同一族）。 */
		if (body.cardId !== undefined && body.cardId !== null && body.cardId !== "") {
			const reject = inpaintCardIdRejection(body.cardId, "POST /comfyui/inpaint/mask 的体校验");
			if (reject !== null) return sendError(res, 400, reject);
		}
		const picked = resolveInpaintEntry(wfStore, typeof body.workflow === "string" ? body.workflow : "");
		if (picked.error) return sendError(res, picked.error.includes("不在插件的工作流列表里") || picked.error.startsWith("没有任何") ? 404 : 400, picked.error);
		const written = await writeInpaintMask({
			storeDir,
			entryName: picked.name,
			imagePath: typeof body.image === "string" ? body.image : "",
			pngBase64: body.pngBase64,
			overwrite: body.overwrite !== false,
			sessionId,
			cardId: typeof body.cardId === "string" ? body.cardId : "",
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
			/* 1.0.2 t2 (a)：落盘归哪张预览表（1:1 的那枚身份）+ 是不是复用了这张卡已有的那份文件。
			   卡片之后要按 id 复用，或换条目之后再捡，交回的就是这一串。 */
			cardId: written.cardId ?? null,
			cardReused: written.cardReused === true,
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

	/* POST /comfyui/inpaint/refine —— 0.9.10 需求③④：卡片那颗「精确描述」。
	   四条口径（docs/0.9.10-recon.md R4 §3；降级形状与 0.9.7 §3.1 同一族）：
	   ① 只把【客户端裁好的那一小块】交给这次会话正在用的模型看一眼，换回一句改写过的提示词：
	      不落盘、不跑图、不占 ComfyUI 的会话槽（提交仍然只有卡片那颗「提交修改」，载荷里 submitted 写死 false）；
	   ② 模型不猜：读不到这次会话的 provider/model 就交回 ok:false 并说清楚 —— 插件绝不替用户挑模型；
	   ③ 先判 vision：inputModalities 里明确没有 image 就不做（把图硬塞给纯文本模型，要么答非所问要么宿主直接报错，
	      两种都比「不改提示词」糟）；问不到模态时按「收得到图片」试一次，并把这份不确定写进 notes；
	   ④ 任何一环失败都是 200 + {ok:false, reason, error, notes}：卡片因此【保留原提示词】并把原因显示给用户；
	      只有请求形状/白名单/字节这类才是 4xx（与蒙版落盘、run 那两条同一个口径）。 */
	const refineHandler = async (req, res) => {
		const body = await readJsonBody(req, res, INPAINT_REFINE_BODY_BYTES);
		if (body === null) return;
		const bad = validateInpaintRefineBody(body);
		if (bad.error !== null) return sendError(res, 400, bad.error);
		const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
		if (sessionId !== "" && !validSessionId(sessionId)) return sendError(res, 400, "sessionId 形状不对：只允许会话目录那一串安全字符（不带这个键也可以，但那样插件读不到这次会话在用哪个模型，「精确描述」就没法做）。");
		const picked = resolveInpaintEntry(wfStore, typeof body.workflow === "string" ? body.workflow : "");
		if (picked.error) return sendError(res, picked.error.includes("不在插件的工作流列表里") || picked.error.startsWith("没有任何") ? 404 : 400, picked.error);
		const crop = decodeInpaintCrop(body.cropPng);
		if (crop.error !== undefined) return sendError(res, 400, crop.error);
		/* 1.0.3 需求①：整图缩略可缺（老客户端的体没有这个键）；带了但解不开 ⇒ 400（形状错尽早暴露）。
		   解得开但太大 ⇒ 下面走 source-too-large 降级（只交裁图 + note），不失败 —— 整图只是参考。 */
		const sourceThumb = typeof body.sourcePng === "string" && body.sourcePng.trim() !== "" ? decodeInpaintRefineSource(body.sourcePng) : null;
		if (sourceThumb !== null && sourceThumb.error !== undefined) return sendError(res, 400, sourceThumb.error);
		const bbox = body.bbox ?? null;
		const notes = [];
		if (picked.defaulted === true && picked.note) notes.push(picked.note);
		if (bbox !== null) {
			/* 裁块尺寸应当落在 [bbox, bbox + 2×外扩] 里（贴边时只会更小，不会更大）。服务端不做逐像素解码，
			   判不了这块是不是真蒙版的范围，所以【只报不拦】：客户端的外接矩形或坐标换算算歪了会在这里露出来。 */
			const bboxW = Math.round(Number(bbox.w));
			const bboxH = Math.round(Number(bbox.h));
			const maxW = bboxW + 2 * INPAINT_REFINE_PAD_PX;
			const maxH = bboxH + 2 * INPAINT_REFINE_PAD_PX;
			if (crop.width > maxW + 2 || crop.height > maxH + 2 || crop.width < bboxW || crop.height < bboxH) {
				notes.push(`裁块是 ${crop.width}×${crop.height}，可 bbox（${bboxW}×${bboxH}）加四边外扩 ${INPAINT_REFINE_PAD_PX} 推出来应当落在 ${bboxW}×${bboxH} 到 ${maxW}×${maxH} 之间：两边对不上。插件不据此下结论（服务端不解码像素），但卡片那边算外接矩形或换算坐标时算歪了就会在这里露出来 —— 提交前请核对这次要提交的句子。`);
			}
		}
		/* 模型从哪来：只有「这次会话正在用的那一份」。index.js 在工具守卫链上顺手记下 sessionId → agent，
		   把读数函数交到这里（deps.refineModelConfigOf）。这条路【不读盘、不猜模型、不读 config.json 的默认模型】。 */
		const modelOf = typeof deps.refineModelConfigOf === "function" ? deps.refineModelConfigOf : null;
		let config = null;
		if (modelOf !== null) {
			try {
				config = await modelOf(sessionId);
			} catch (error) {
				log.warn?.(`dsh-comfyui: 「精确描述」读会话模型失败（会话 ${sessionId || "（未点名）"}）：${error instanceof Error ? error.message : String(error)}`);
				config = null;
			}
		}
		if (config === null || typeof config !== "object" || typeof config.provider !== "string" || typeof config.model !== "string") {
			return sendJson(
				res,
				200,
				inpaintRefineFailure(
					"no-model",
					sessionId === ""
						? "这次请求没带 sessionId，插件读不到「这次会话在用哪个模型」，所以「精确描述」没做（卡片自己会带 sessionId；手搓这条请求时才需要自己带）。原提示词一个字没改。"
						: `插件没能从会话 ${sessionId} 里读到这次在用的模型（会话此刻没在跑、或那条链没接上），所以「精确描述」没做：插件绝不替用户挑模型 —— 拿一个默认模型去改写你的提示词，等于替你决定画什么。原提示词一个字没改。`,
				),
			);
		}
		const llm = deps.refineLlm ?? safeCtxGet(ctx, "llm");
		if (llm === null || typeof llm.prepareCall !== "function") {
			return sendJson(res, 200, inpaintRefineFailure("no-llm", "宿主这次没把 LLM 服务交给插件（ctx.get(\"llm\") 为空，或那份服务没有 prepareCall），「精确描述」没法做。原提示词一个字没改。"));
		}
		const attachments = deps.refineAttachments ?? safeCtxGet(ctx, "attachments");
		const gate = gateInpaintRefineAttachment(attachments, crop.buffer.length);
		if (gate.ok !== true) return sendJson(res, 200, inpaintRefineFailure(gate.reason, gate.note));
		let sourceReady = false;
		if (sourceThumb !== null && sourceThumb.error === undefined) {
			const sourceGate = gateInpaintRefineAttachment(attachments, sourceThumb.buffer.length, { role: "source" });
			if (sourceGate.ok === true) sourceReady = true;
			else notes.push(sourceGate.note);
		}
		/* 键名刻意不叫 lockKey：tests/verify-0.9.7-inpaint-prompt.mjs:579 用源码里【第一处】
		   第一处 lockKey 声明的下标去钉「run 那一路的 prompt 预检排在占用会话槽之前」。这条 refine 路注册在
		   run 之前，要是也叫 lockKey，那根针就会钉到我这里来（把 run 的顺序钉成假阴性）。两边各一把锁、
		   各清各的，本来就是两件事：那一把守 ComfyUI 的会话槽，这一把只守一次模型调用。 */
		const refineLockKey = `${sessionId}|${picked.name}|${String(body.image ?? "").trim()}`;
		if (refineInFlight.has(refineLockKey)) {
			return sendError(res, 409, `会话 ${sessionId || "（未点名）"} 里条目「${picked.name}」已经有一次「精确描述」在跑：等它结束再按（一次改写会花掉一次真实的模型调用，不重复烧这一发）。`);
		}
		refineInFlight.add(refineLockKey);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), INPAINT_REFINE_TIMEOUT_MS);
		try {
			let prepared = null;
			try {
				prepared = await llm.prepareCall({ provider: config.provider, model: config.model }, controller.signal);
			} catch (error) {
				return sendJson(res, 200, inpaintRefineFailure("llm-prepare-failed", `这次问模型在准备阶段就失败了（${error instanceof Error ? error.message : String(error)}）：多半是这份模型配置在宿主里取不到 key/base。原提示词一个字没改。`));
			}
			let modalities = Array.isArray(prepared?.inputModalities) ? prepared.inputModalities : null;
			if (modalities === null && typeof llm.resolveModelInfo === "function") {
				try {
					const info = await llm.resolveModelInfo(config.provider, config.model, controller.signal);
					modalities = Array.isArray(info?.inputModalities) ? info.inputModalities : null;
				} catch {
					modalities = null;
				}
			}
			if (Array.isArray(modalities) && !modalities.includes("image")) {
				return sendJson(
					res,
					200,
					inpaintRefineFailure(
						"no-vision",
						`这次会话用的模型 ${config.provider}/${config.model} 收不到图片（inputModalities = ${modalities.join(" / ")}），所以「精确描述」没做：这条路要把裁出来的那一小块【真的交给模型看】，纯文本模型看不见那块东西，只会照着原句编。原提示词一个字没改。要用的话请在会话里换一份收图片的模型；不然就自己把要改的内容写清楚再提交。`,
					),
				);
			}
			if (modalities === null) {
				notes.push(`这次问不到 ${config.provider}/${config.model} 的 inputModalities（模型信息读不出来），插件按「收得到图片」试了一次：万一模型其实看不见这张裁块，改回来的句子可能只是照着原句编的 —— 提交前请核对。`);
			}
			let attachmentRef = null;
			try {
				attachmentRef = await attachments.saveImage({ data: crop.buffer, mediaType: crop.mediaType, name: inpaintRefineAttachmentName(picked.name, crop) });
			} catch (error) {
				return sendJson(res, 200, inpaintRefineFailure("attachment-failed", `裁图存成附件这一步失败（${error instanceof Error ? error.message : String(error)}）：模型看不到那块东西，「精确描述」就不做了。原提示词一个字没改。`));
			}
		if (attachmentRef === null || typeof attachmentRef !== "object" || typeof attachmentRef.attachmentId !== "string" || attachmentRef.attachmentId === "") {
			return sendJson(res, 200, inpaintRefineFailure("attachment-failed", "宿主附件服务交回来的引用不完整（没有 attachmentId）：消息里挂不上这张裁图，「精确描述」就不做了。原提示词一个字没改。"));
		}
		/* 整图缩略存第二份附件：它失败不拦这一发（裁图已经在手），降级成只交裁图 + note。 */
		let sourceRef = null;
		if (sourceReady) {
			try {
				sourceRef = await attachments.saveImage({ data: sourceThumb.buffer, mediaType: sourceThumb.mediaType, name: inpaintRefineAttachmentName(picked.name, sourceThumb, "source") });
			} catch (error) {
				sourceRef = null;
				notes.push(`整图缩略存成附件这一步失败（${error instanceof Error ? error.message : String(error)}）：这次只交裁图，风格/光影参考缺席，改写仍按裁图进行。`);
			}
			if (sourceRef !== null && (typeof sourceRef !== "object" || typeof sourceRef.attachmentId !== "string" || sourceRef.attachmentId === "")) {
				sourceRef = null;
				notes.push("宿主给整图缩略交回来的引用不完整（没有 attachmentId）：这次只交裁图，风格/光影参考缺席，改写仍按裁图进行。");
			}
		}
		const instruction = inpaintRefineInstruction({ currentPrompt: body.currentPrompt ?? null, bbox, crop: { width: crop.width, height: crop.height }, entryName: picked.name, thumb: sourceRef !== null ? { width: sourceThumb.width, height: sourceThumb.height } : null, extraText: body.extraText ?? null });
			const callFields = {};
			for (const key of ["reasoningEffort", "temperature", "maxTokens", "stop"]) {
				const value = prepared?.config?.[key] ?? config[key];
				if (value !== undefined) callFields[key] = value;
			}
			let text = "";
			let terminal = null;
			try {
				for await (const chunk of prepared.stream({
					provider: config.provider,
					model: config.model,
					...callFields,
					system: INPAINT_REFINE_SYSTEM_PROMPT,
				messages: [{ role: "user", content: [{ type: "text", text: instruction }, { type: "image", attachment: attachmentRef }, ...(sourceRef !== null ? [{ type: "image", attachment: sourceRef }] : [])] }],
					...(sessionId === "" ? {} : { sessionId }),
					signal: controller.signal,
				})) {
					if (chunk?.type === "text-delta") text += String(chunk.text ?? "");
					else if (chunk?.type === "finish" && (chunk.reason === "error" || chunk.reason === "aborted")) terminal = chunk.reason;
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return sendJson(res, 200, inpaintRefineFailure(controller.signal.aborted ? "llm-timeout" : "llm-stream-failed", `问模型这一步失败（${message}）：原提示词一个字没改。`));
			}
			if (terminal !== null && text.trim() === "") {
				return sendJson(
					res,
					200,
					inpaintRefineFailure(
						controller.signal.aborted ? "llm-timeout" : `llm-${terminal}`,
						`这次问模型以「${terminal}」收尾，一个字都没交回来。原提示词一个字没改。${controller.signal.aborted ? `这一发超过 ${Math.round(INPAINT_REFINE_TIMEOUT_MS / 1000)} 秒还没跑完，插件主动把它断了（会话模型排队或网络慢的时候就是这个样子）：可以再按一次，或者先按原句提交。` : ""}`,
					),
				);
			}
			const cleaned = cleanInpaintRefineResponse(text, { currentPrompt: body.currentPrompt ?? null });
			if (cleaned.refined === null) {
				return sendJson(res, 200, inpaintRefineFailure(cleaned.reason, (cleaned.notes ?? []).join("；") || "模型没交回可用的提示词：原提示词一个字没改。"));
			}
			notes.push(...(cleaned.notes ?? []));
			notes.push(`「精确描述」只改写了这次要提交的提示词（由 ${config.provider}/${config.model} 看过那块裁图改的），没有提交、也没有跑图：要跑仍然按卡片那颗「提交修改」。`);
			return sendJson(
				res,
				200,
				{
					...inpaintRefinePayload({ refinedPrompt: cleaned.refined, model: { provider: config.provider, model: config.model }, crop: { width: crop.width, height: crop.height, bytes: crop.buffer.length }, bbox, notes }),
					...(typeof body.maskPath === "string" && body.maskPath.trim() !== "" ? { maskPath: body.maskPath.trim() } : {}),
					...(sourceRef !== null ? { source: { width: sourceThumb.width, height: sourceThumb.height, bytes: sourceThumb.buffer.length } } : {}),
				},
			);
		} finally {
			clearTimeout(timer);
			refineInFlight.delete(refineLockKey);
		}
	};
	ctx.effect(() =>
		webServer.register({
			kind: "exact",
			path: INPAINT_REFINE_ROUTE_PATH,
			/* 一条注册、只有 POST：这条既不读盘也不落盘，GET 没有意义（405 口径与其余几条一致）。 */
			handler: guardRoute(async (req, res) => {
				if (req.method !== "POST") return sendError(res, 405, "method not allowed");
				return refineHandler(req, res);
			}, "POST /comfyui/inpaint/refine"),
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
				// v1.0.1 R2: 运行这一侧补上同一行 —— 面板钉着的 mask_color 才会经既有绑定通道写进那一格（旧条目也照样生效）。
				const bindings = withMaskColorBinding(graph, withInpaintDenoiseBinding(graph, meta?.bindings ?? []));
				const landing = inpaintLandingReport(meta, graph, bindings);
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
							graphLiteral: inpaintGraphPromptLiteral(graph, bindings),
							where: "POST /comfyui/inpaint/run 的提交前预检（没有占用会话槽，也没有向 ComfyUI 提交或上传任何东西）",
						}),
					);
				}
				/* 0.9.11 复测⑦（backlog:51-52，队长 m00652 裁定 1 的第三态）：这次带了 denoise，
				   可这条条目的绑定里根本没有 denoise 那一行 ⇒ 这一键在图里【没有落点】。
				   不静默丢弃、也不替用户猜节点：400 点名，文案与判据同一份在 lib/inpaint.js。
				   位置与 strict / prompt 那两关同一条纪律：排在占用 inFlight 之前 ⇒ 卡片拿 400（不是 500）、
				   不占会话槽，而且 ComfyUI 一次都没收到这一发。
				   工具路不经这条路由，且 comfy_inpaint 的参数表里没有 denoise 这一枚 ⇒ 唯一能发这一键的
				   就是卡片滑杆（以及手写脚本）；卡片侧自己按载荷 denoise.bound 走「未绑 ⇒ 不发键」那一态，
				   这一关是给「卡片过期/脚本手写」兜底的第二道，两条路口径一致。 */
				if (body.denoise !== undefined && body.denoise !== null && body.denoise !== "" && inpaintDenoiseBindingOf(bindings) === null) {
					return sendError(
						res,
						400,
						inpaintDenoiseUnboundRejection({
							entryName: picked.name,
							where: "POST /comfyui/inpaint/run 的提交前预检（没有占用会话槽，也没有向 ComfyUI 提交或上传任何东西）",
						}),
					);
				}
				const lockKey = `${sessionId}|${picked.name}`;
				if (inFlight.has(lockKey)) {
					return sendError(res, 409, `会话 ${sessionId || "（未点名）"} 里条目「${picked.name}」已经有一次局部重绘在跑：等它结束再提交（同一会话不并发跑同一条局部重绘）。`);
				}
				/* 1.0.2 t2 (a)(b)：本卡的预览表 id（形状已在 validateInpaintRunBody 那一关校过）。
				   提交这一发的蒙版本来就写在 body.mask 里，所以这一枚 id 在这里只干两件事，一件都不改提交内容：
				   ① 回执写明「这份蒙版归哪张预览表、绝对路径在哪」（用户要的「回执含来源卡 id 与绝对路径」）；
				   ② body.mask 与这张卡 1:1 那份【不是同一份】时点名 —— 换条目 / 换链之后卡片拿错格这种事，
				      看得见才好查；不拒提交，因为显式路径本来就是最高优先级（用户有意选另一份是合法用法）。
				   它不进 inpaintRunParams、不进 ComfyUI：纯粹是身份，不是第二把蒙版开关。 */
				const runCardId = inpaintCardIdOf(body.cardId ?? "");
				const runMaskRaw = String(body.mask ?? "").trim();
				const runMaskAbs = runMaskRaw === "" ? "" : isAbsolute(runMaskRaw) ? runMaskRaw : resolve(cwd, runMaskRaw);
				const runMaskNotes = [];
				let runMaskOwner = null;
				if (runCardId !== "") {
					const own = await findInpaintMaskByCardId({ storeDir, cardId: runCardId, sessionId });
					if (own !== null) {
						runMaskOwner = { cardId: runCardId, path: own.path, entryName: own.entryNameOfName ?? null };
						if (own.path !== runMaskAbs) {
							runMaskNotes.push(`这次提交的 mask（${runMaskAbs}）与预览表 ${runCardId} 名下 1:1 那份（${own.path}${own.entryNameOfName ? ` · 条目「${own.entryNameOfName}」那一格` : ""}）不是同一份：显式路径优先，插件按你交的那份跑；若不是有意换的，请在卡片上重新保存一次蒙版。`);
						} else {
							runMaskNotes.push(`这份蒙版按预览表 ${runCardId} 1:1 取回（${own.path}${own.entryNameOfName ? ` · 落盘名里挂的是条目「${own.entryNameOfName}」` : ""}）：换条目、换链之后仍指向它。`);
						}
					} else if (runMaskAbs !== "") {
						runMaskNotes.push(`预览表 ${runCardId} 名下在蒙版库里没有 1:1 那份（这次提交走的是 body.mask 里的路径 ${runMaskAbs}）：在卡片上保存一次蒙版，它才会归到 ${runCardId} 名下，之后换条目、换链都指向这一份。`);
					}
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
					notes.push(...runMaskNotes);
				if (files.length === 0) {
					const failures = Array.isArray(result?.failures) ? result.failures : [];
					/* 1.0.2 t9：运行层交上来的是 {attempt, message}（lib/runtime.js 的 failures.push），
					   旧文案直接对对象数组做 join 会串成 [object Object] —— 真实抽次与原因在服务端
					   就丢了，客户端再怎么清也补不回来。这里按形状展开：带 message 的对象念
					   「第 N 抽：<message>」（没带抽号就只念 message），字符串原样，其它形状安全
					   JSON 串化（循环引用退成点名键，任何形状都不出 [object Object]）。 */
					const failureLine = (f) => {
						if (typeof f === "string") return f;
						if (f !== null && typeof f === "object" && typeof f.message === "string" && f.message !== "") {
							return `${Number.isFinite(f.attempt) ? `第 ${f.attempt} 抽：` : ""}${f.message}`;
						}
						try {
							const json = JSON.stringify(f);
							if (typeof json === "string") return json;
						} catch { /* 循环引用等：落到下面的点名键兜底 */ }
						return f !== null && typeof f === "object" ? `（无法串化的失败记录，键：${Object.keys(f).join("、") || "无"}）` : String(f);
					};
					const summary = failures.length === 0 ? "没有任何失败记录" : failures.map(failureLine).join("；");
					/* 回执 additive 带上结构化 failures 原样数组（客户端 inpaintRunFailureOf 读
					   payload.failures 渲染逐抽明细）；error 仍是一句人话摘要，状态码仍 502，
					   既有 {error} 形状只增不减 —— lib/http.js 不动。result 若带 node_errors 也平铺。 */
					const nodeErrors = result?.node_errors ?? result?.nodeErrors;
					return sendJson(res, 502, {
						error: `局部重绘跑完一张产物都没有：${summary}。（蒙版落到 #${landing.node}.${landing.input}，channel=${INPAINT_MASK_CHANNEL}）`,
						failures,
						...(nodeErrors !== null && nodeErrors !== undefined ? { node_errors: nodeErrors } : {}),
					});
				}
					return sendJson(res, 200, {
						...result,
						workflow: picked.name,
						workflowDefaulted: picked.defaulted,
						/* 1.0.2 t2 (d)：这一发用的蒙版与它的预览表身份，写在回执上（卡片与模型都能直接读，
						   不用再回去猜哪张卡画的、路径在哪）。 */
						cardId: runCardId === "" ? null : runCardId,
						maskUsed: runMaskAbs === "" ? null : runMaskAbs,
						maskOwner: runMaskOwner,
						inpaintLanding: result?.inpaintLanding ?? { detected: true, node: landing.node, input: landing.input, channel: INPAINT_MASK_CHANNEL, source: landing.source },
						/* 0.9.11 复测⑦（additive）：这一发的降噪到底落到哪、有没有落。
						   sent = 卡片这次交的那一份（没交 ⇒ null）；landing = 绑定指向的那个节点输入。
						   没有落点那一情形在上面那一关就被 400 挡了，不会走到这里 ⇒ 走到这里 bound 必为 true。 */
						denoiseLanded: (() => {
							const denoiseBinding = inpaintDenoiseBindingOf(bindings);
							if (denoiseBinding === null) return null;
							const sent = body.denoise === undefined || body.denoise === null || body.denoise === "" ? null : Number(body.denoise);
							return {
								bound: true,
								node: denoiseBinding.node,
								input: denoiseBinding.input,
								sent,
								note: sent === null
									? `这次没有调降噪 ⇒ 插件不写 #${denoiseBinding.node}.${denoiseBinding.input}，按这条工作流自己那份跑。`
									: `这次把降噪 ${sent} 交给 #${denoiseBinding.node}.${denoiseBinding.input}（0~1，滑杆步进 0.01）。`,
							};
						})(),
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
