import { ROUTE_BASE, guardResponse, guardRoute, readJsonBody, sendError, sendJson } from "../http.js";
/* 1.0.0 长期目标 M1（T8）：把「资产根住在哪」接进只读出口。三根从插件包搬进数据目录之后，
   「这一台机器上的根到底搬没搬、是不是还落在包内（升级会整目录替换包）」在日志之外必须有个能查的地方 ——
   口径同 t7 把 dataDirStatus 摊进日志：出口存在但没人消费，就等于没有出口。
   这一格【只读】：不建目录、不换根、不写标记（写标记只发生在 apply() 里那一次），
   迁移结果不需要从 apply() 传参 —— 完成标记本来就持久在 <dataDir>/.dsh-comfyui-asset-roots.json。 */
import { assetRoots } from "../assets.js";
import { assetRootsStatus, readAssetRootsMarker } from "../asset-roots.js";

/* Status routes: GET /comfyui/jobs, GET /comfyui/progress (SSE),
   GET /comfyui/client-config, GET+POST /comfyui/client-report. */

export const SSE_HEARTBEAT_MS = 15_000;

/* 0.7.7 (需求⑦ 第六次返工): the browser half of this plugin is the only party that knows
   which bundle the host actually loaded and what File it hands the composer. Both are
   invisible from the server and from a shell (the GUI answers 401 to a bare fetch), which
   is why five rounds of "is it the type? is it the session table?" could not be settled by
   reasoning alone. So the client reports: one "boot" line when the plugin's client half
   mounts (carrying its own version string) and one "drag" line per dragstart (carrying the
   name/type/size of the File it built). A bounded in-memory ring is enough — the operator
   reads it with GET /comfyui/client-report right after a test drag. */
export const CLIENT_REPORT_LIMIT = 32;
const clientReports = [];

export function recordClientReport(entry) {
	const row = {
		at: Date.now(),
		kind: typeof entry?.kind === "string" ? entry.kind.slice(0, 24) : "unknown",
		version: typeof entry?.version === "string" ? entry.version.slice(0, 40) : null,
		name: typeof entry?.name === "string" ? entry.name.slice(0, 200) : null,
		type: typeof entry?.type === "string" ? entry.type.slice(0, 80) : null,
		size: Number.isFinite(entry?.size) ? Number(entry.size) : null,
		note: typeof entry?.note === "string" ? entry.note.slice(0, 300) : null,
	};
	clientReports.push(row);
	while (clientReports.length > CLIENT_REPORT_LIMIT) clientReports.shift();
	return row;
}

export function readClientReports() {
	return clientReports.slice();
}

/* Test seam: the ring is module-level state, so a suite that drives it twice must be able to
   start from a known point without reloading the module. */
export function resetClientReports() {
	clientReports.length = 0;
}

/* 0.7.1 需求⑦ (decision D7): hand the host's OWN attachment gate to the client verbatim.
   The composer rejects an oversized image at its receive gate, and the figure it rejects
   against lives in ctx.get("attachments").imageLimits — the same read lib/runtime.js
   imagePreviewCap performs — so the client never has to hard-code a byte figure (that
   20 MiB-scale figure must stay out of this repo; tests/verify-client-config.mjs pins
   that). Anything we cannot read stays null: the client then takes NO shrink path rather
   than inventing a limit of its own. Exported so a test can drive the read-back directly. */
export function readImageLimits(get) {
	const numeric = (value) => (Number.isFinite(value) && value > 0 ? Number(value) : null);
	let limits = null;
	try {
		const attachments = typeof get === "function" ? get("attachments") : undefined;
		limits = attachments && attachments.imageLimits;
	} catch {
		limits = null;
	}
	if (!limits || typeof limits !== "object") return null;
	/* 0.7.2 (需求⑦ 真机复测): the composer refuses a drop on THREE independent gates, not one —
	   bytes (maxImageBytes), decoded pixels (maxImagePixels) and per-side dimension
	   (maxImageDimension). A 15 MiB 12000x9000 PNG passes the byte gate and still dies on the other
	   two, and the old read-back only shipped the byte figures, so the client could not even see
	   those gates. All five keys travel verbatim; whatever stays unreadable stays null. */
	/* 0.7.4: mediaTypes travels too. The composer classifies a dropped file as an image ONLY when
	   imageLimits.mediaTypes includes its File.type; anything else lands in the plain-file bucket and
	   the user just sees a filename chip (that is exactly what happened to the -preview.webp copy when
	   the session's list did not carry image/webp). The client needs this list to pick an encode target
	   the host actually accepts; unreadable stays null and the client keeps its old webp→jpeg order. */
	const mediaTypes = Array.isArray(limits.mediaTypes) ? limits.mediaTypes.filter((type) => typeof type === "string" && type !== "") : null;
	const read = {
		maxImageBytes: numeric(limits.maxImageBytes),
		maxImagesPerMessage: numeric(limits.maxImagesPerMessage),
		maxMessageImageBytes: numeric(limits.maxMessageImageBytes),
		maxImagePixels: numeric(limits.maxImagePixels),
		maxImageDimension: numeric(limits.maxImageDimension),
		mediaTypes,
	};
	const everyNull = Object.entries(read).every(([, value]) => value === null);
	return everyNull ? null : read;
}

/* 0.9.11 t7（复测⑥ F9，队长裁定 m01836）：把宿主的【归一化】阈值也交给客户端 —— 它和上面那份
   imageLimits 是两件事，别混：imageLimits 是准入闸门（本机默认大得离谱：maxImagePixels 64e6、
   maxImageDimension 65535、maxMessageImageBytes 200MiB 级），一张 6MP 的图在它面前 verdict 一直是「没超限」；
   真正把聊天里那张图压小的是 attachments.normalizationPolicy（宿主 canPassThroughNormalization 按
   maxBytes / maxPixels / maxDimension 三条件判「能不能原样过」，超任何一条就走归一化）。
   复测⑥ 的现场就是这么来的：图被宿主压了，插件按 imageLimits 判它「没超限」，于是既不拦也不备原图引用。
   口径与 readImageLimits 一致：只搬宿主给的数字，读不到/脏值一律留 null（客户端拿到 null 就不做判断，
   绝不自己补一个阈值 —— 那三个默认值属于宿主，写进本仓就是第 0.7.1 次翻车的重演）。
   逐请求重读（不是注册时定稿），所以下一次 GET 立刻跟着宿主设置走。
   导出给 tests/verify-client-config.mjs 直接喂假 ctx 验这三条读回口径。 */
export function readNormalizationPolicy(get) {
	const numeric = (value) => (Number.isFinite(value) && value > 0 ? Number(value) : null);
	let policy = null;
	try {
		const attachments = typeof get === "function" ? get("attachments") : undefined;
		policy = attachments && attachments.normalizationPolicy;
	} catch {
		policy = null;
	}
	if (!policy || typeof policy !== "object") return null;
	const read = {
		maxPixels: numeric(policy.maxPixels),
		maxDimension: numeric(policy.maxDimension),
		maxBytes: numeric(policy.maxBytes),
	};
	return Object.values(read).every((value) => value === null) ? null : read;
}

/* 装载期能力回执（设计 §5 L4）：三根的绝对路径 + 是否落在包内 + 旧根迁移的计数，一份读法。
   形状完全由 lib/asset-roots.js 的 assetRootsStatus 给（不在路由里造第二份口径）。
   marker 默认自己读（持久在 <dataDir>/.dsh-comfyui-asset-roots.json；读不到 = 没搬过 = migration:null）。
   导出给 tests/verify-1.0.0-longterm.mjs §H 喂假 roots / 假 marker 验这一份读法。 */
export function readAssetRootsEnvelope(roots = assetRoots(), marker = readAssetRootsMarker(roots?.dataDir)) {
	return assetRootsStatus(roots, marker ?? null);
}

export function registerStatusRoutes(ctx, webServer, config, bus, settings) {
	ctx.effect(
		() => webServer.register({
			kind: "exact",
			path: `${ROUTE_BASE}/jobs`,
			handler: guardRoute((req, res) => {
				if (req.method !== "GET") {
					res.writeHead(405, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "method not allowed" }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({ jobs: bus.snapshot() }));
			}, "GET /comfyui/jobs"),
		}),
	);

	ctx.effect(
		() => webServer.register({
			kind: "exact",
			path: `${ROUTE_BASE}/progress`,
			handler: guardRoute((req, res) => {
				if (req.method !== "GET") {
					res.writeHead(405, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "method not allowed" }));
					return;
				}
				/* t2 (11-25 crash class): an SSE response outlives the handler that opened it, so
				   every later write happens outside any try/catch the dispatch could have given us.
				   A panel that closed mid-job leaves `res` half-open: res.write then emits EPIPE /
				   ERR_STREAM_WRITE_AFTER_END on the response, and an unlistened 'error' event is an
				   uncaught exception — i.e. the host, exactly the class the 11-25 post-mortem is about.
				   So: an 'error' listener on the response, and every write guarded, with a failed
				   write treated as "this client is gone" (stop the timer, drop the subscription). */
				guardResponse(res);
				res.writeHead(200, {
					"content-type": "text/event-stream",
					"cache-control": "no-cache",
					connection: "keep-alive",
					"x-accel-buffering": "no",
				});
				let unsubscribe = () => {};
				let heartbeat = null;
				const stop = () => {
					if (heartbeat !== null) clearInterval(heartbeat);
					unsubscribe();
				};
				const writeLine = (payload) => {
					try {
						res.write(`data: ${JSON.stringify(payload)}\n\n`);
						return true;
					} catch {
						stop();
						return false;
					}
				};
				const send = (jobs) => writeLine({ jobs });
				if (!send(bus.snapshot())) return;
				unsubscribe = bus.subscribe(send);
				heartbeat = setInterval(() => {
					try {
						res.write(": hb\n\n");
					} catch {
						stop();
					}
				}, SSE_HEARTBEAT_MS);
				if (typeof heartbeat.unref === "function") heartbeat.unref();
				req.on("close", stop);
			}, "GET /comfyui/progress"),
		}),
	);

	/* client UI preferences for the progress decoration (same-origin, no auth) */
	ctx.effect(
		() => webServer.register({
			kind: "exact",
			path: `${ROUTE_BASE}/client-config`,
			handler: guardRoute((req, res) => {
				if (req.method !== "GET") {
					res.writeHead(405, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "method not allowed" }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({
					progressPosition: settings.resolveProgressPosition(config.progressPosition),
					/* where the live gallery renders: "strip" = glued to the progress bar
					   (today's layout), "dialog" = at the conversation turn's tail. The client
					   reads this on boot and re-reads it when the settings panel saves. */
					galleryPosition: settings.resolveGalleryPosition(),
					baseUrl: settings.resolveBaseUrl(config.baseUrl),
					imageMp: settings.resolveImageMp(config.imageMp),
					imageMultiple: settings.resolveImageMultiple(config.imageMultiple),
					editMp: settings.resolveEditMp(config.editMp),
					editMultiple: settings.resolveEditMultiple(config.editMultiple),
					imageSizeMode: settings.resolveImageMode(config.imageSizeMode),
					editSizeMode: settings.resolveEditMode(config.editSizeMode),
					imageCount: settings.resolveImageCount(config.imageCount),
					editCount: settings.resolveEditCount(config.editCount),
					outpaintCount: settings.resolveOutpaintCount(config.outpaintCount),
					ttsCount: settings.resolveTtsCount(config.ttsCount),
					/* SPEC-video-twopass.md §1: the video slider trio for the ResolutionSelector-style
					   panel section (videoDuration steps by 0.5, so it is not an integer). */
					videoDuration: settings.resolveVideoDuration(config.videoDuration),
					videoMp: settings.resolveVideoMp(config.videoMp),
					videoMultiple: settings.resolveVideoMultiple(config.videoMultiple),
					/* profile-only (not a settings override): the client shows it read-only */
					rewriteSavePath: config.rewriteSavePath !== false,
			/* 0.8.5 BUG2: the panel checkbox 「ComfyUI 保存副本」 reads the live value from the
			   settings store (single source of truth, default false = temp mode). */
			saveCopies: settings.resolveSaveCopies(),
					/* 0.7.1 需求⑦: the host attachment gate (null = unreadable). The asset tray
					   pre-shrinks an oversized image with it BEFORE dragstart; null means the tray
					   takes no shrink path at all, never a limit guessed on the client. */
					imageLimits: readImageLimits((key) => ctx.get(key)),
					/* 0.9.11 t7 F9: the host NORMALIZATION policy (null = unreadable). Additive key —
					   imageLimits above keeps serving the admission gate unchanged. The asset tray uses
					   this to decide whether a dragged image is about to be re-encoded by the host, and
					   only then stages the original-path reference; null = the client stages nothing. */
					attachmentNormalization: readNormalizationPolicy((key) => ctx.get(key)),
					/* 1.0.0 M1（加法键，口径同上面两条：老键一个不少）：资产根在哪、是不是包内退路、旧根搬没搬。
					   不依赖 ctx.get ⇒ 有没有 attachments 都在（键集合稳定，verify-client-config.mjs:193 那条）。 */
					assetRoots: readAssetRootsEnvelope(),
				}));
			}, "GET /comfyui/client-config"),
		}),
	);

	/* 0.7.7 diagnostic: GET returns the client's own reports (bounded ring), POST appends one.
	   Same-origin, no auth — it only ever carries what the client already put on screen. */
	ctx.effect(
		() => webServer.register({
			kind: "exact",
			path: `${ROUTE_BASE}/client-report`,
			handler: guardRoute(async (req, res) => {
				if (req.method === "GET") {
					sendJson(res, 200, { reports: readClientReports(), limit: CLIENT_REPORT_LIMIT });
					return;
				}
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const body = await readJsonBody(req, res);
				if (body === undefined) return;
				recordClientReport(body);
				sendJson(res, 200, { ok: true, count: readClientReports().length });
			}, "GET+POST /comfyui/client-report"),
		}),
	);
}
