#!/usr/bin/env node
/* 1.0.0 t24 追加四项的补钉套件（实现卡 t24 交付；审查卡按这份证据核）。
   钉的是【行为】：路由真跑一遍（假 webServer + 假 req/res + 桩根盘上真文件）、拖拽守卫真喂一遍假 DOM 事件流、
   客户端纯函数段真求值一遍（切片 + new Function，本仓手法，不装 jsdom）。

   钉不到的（都在 docs/1.0.0-verify.md §1.8 里，必须真机人工看，别把这里的绿读成那四条已验收）：
     · 真实浏览器里的拖拽手感、接受态描边、宿主 attachment 的真实反应、离开托盘后宿主是否恢复；
     · 真实 composer 里那串 `@"…"` 到手、Ctrl+Z 撤销；
     · 真机上旧根里到底有没有东西（本机实测旧根 tmp 0 / sessions 46 / preview 0 ⇒ 旧根这一条只有桩根证据）。
   另两处「按边界钉而不是端到端」的取舍写在 §F 末尾。 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROUTE_BASE } from "../lib/http.js";
import { assetUploadLandingOf } from "../lib/assets.js";
import { legacyScanEnabledOf, registerAssetRoutes } from "../lib/routes/assets.js";

let checks = 0;
let failed = 0;
const ok = (cond, what) => {
	checks += 1;
	if (cond !== true) {
		failed += 1;
		console.error(`FAIL ${checks}: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`);
const readSrc = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

const ROUTES_SRC = readSrc("lib/routes/assets.js");
const CLIENT_SRC = readSrc("client/index.js");
const countOf = (hay, needle) => hay.split(needle).length - 1;

/* ---------- 0. 路由驱动（假 webServer / req / res，手法同 verify-assets-save-semantics.mjs） ---------- */
const registerWith = (options = {}) => {
	const routes = new Map();
	registerAssetRoutes({ effect: (fn) => { fn(); } }, { register: (r) => routes.set(`${r.kind} ${r.path}`, r) }, options);
	return routes;
};
const call = async (routes, path, req) => {
	const res = {
		statusCode: 0,
		text: "",
		body: null,
		headersSent: false,
		writableEnded: false,
		writeHead(status) { this.statusCode = status; this.headersSent = true; },
		end(chunk) {
			this.text = typeof chunk === "string" ? chunk : "";
			this.writableEnded = true;
			try { this.body = JSON.parse(this.text); } catch { this.body = null; }
		},
		write() { return true; },
		destroy() {},
		on() {},
	};
	await routes.get(`exact ${path}`).handler(req, res);
	return res;
};
const getReq = (path, query = "") => ({
	method: "GET",
	url: `${path}${query ? `?${query}` : ""}`,
	headers: {},
	[Symbol.asyncIterator]: async function* () {},
});
const postReq = (path, body) => ({
	method: "POST",
	url: path,
	headers: { "content-type": "application/json" },
	[Symbol.asyncIterator]: async function* () { yield Buffer.from(JSON.stringify(body)); },
});

/* ---------- 1. 上传落点判据只有一份（lib/assets.js），客户端绝不重写 ---------- */
{
	const root = join("X:", "root");
	eq(assetUploadLandingOf(root, join(root, "s1", "input", "a.png")), true, "三段 + 第二段是 input ⇒ 是上传原图的落点");
	eq(assetUploadLandingOf(root, join(root, "s1", "image", "a.png")), false, "插件自己写出的产物（image/）不算上传");
	eq(assetUploadLandingOf(root, join(root, "input", "a.png")), false, "两段不算（1.0.0 起落点永远按【根】判形状，扫描起点可以是会话目录）");
	eq(assetUploadLandingOf(root, join(root, "s1", "input", "deep", "a.png")), false, "四段不算");
	eq(assetUploadLandingOf(join("X:", "other"), join(root, "s1", "input", "a.png")), false, "根不对就不算（别拿另一代的根去判）");
	ok(!/===\s*"input"/.test(CLIENT_SRC), "客户端没有另写「第二段是不是 input」的判据（upload 布尔只从服务端行上来）");
	ok(!CLIENT_SRC.includes("ASSET_UPLOAD_SUBDIR"), "客户端不引 ASSET_UPLOAD_SUBDIR（判据的常量化只在 lib/assets.js）");
	ok(ROUTES_SRC.includes("assetUploadLandingOf(root.root ?? root.dir, abs)"), "服务端按【根】消费那一把尺子（不是按遍历起点）");
	eq(countOf(ROUTES_SRC, "assetUploadLandingOf("), 1, "服务端只消费这一把尺子【一次】（多一处 = 有人另写判据）");
	eq(countOf(ROUTES_SRC, "=== \"input\""), 0, "路由里没有第二条「第二段是不是 input」的写法");
}

/* ---------- 2. 旧根要不要扫（纯函数开关）：钉住新根 ⇒ 默认关，免得套件扫真实用户数据 ---------- */
{
	eq(legacyScanEnabledOf({}), true, "生产那一代（没 pin 根）⇒ 旧根默认扫，用户看得见搬家前留下的东西");
	eq(legacyScanEnabledOf({ tmpRoot: join("X:", "t") }), false, "pin 了 tmpRoot ⇒ 旧根默认关掉");
	eq(legacyScanEnabledOf({ sessionsRoot: join("X:", "s") }), false, "pin 了 sessionsRoot ⇒ 同上");
	eq(legacyScanEnabledOf({ tmpRoot: join("X:", "t"), sessionsRoot: join("X:", "s"), legacyTmpRoot: join("X:", "old") }), false, "显式给旧根不改变这个开关的含义（旧根走另一枚 ?? 分支）");
}

/* ---------- 3. 列表：新旧两代根混在一起，标记与配对都得对 ---------- */
{
	const scratch = mkdtempSync(join(tmpdir(), "dsh-t24-follow-"));
	const newTmp = join(scratch, "new-tmp");
	const newSess = join(scratch, "new-sessions");
	const oldTmp = join(scratch, "old-tmp");
	const oldSess = join(scratch, "old-sessions");
	const sid = "sess-1";
	const mk = (rel, bytes) => {
		const abs = join(scratch, rel);
		mkdirSync(join(abs, ".."), { recursive: true });
		writeFileSync(abs, bytes);
		return abs;
	};
	const newOut = mk(join("new-tmp", sid, "image", "out.png"), "PNG-OUT");
	const newUp = mk(join("new-sessions", sid, "input", "up1.png"), "UP-ONE");
	const oldImg = mk(join("old-tmp", sid, "image", "old.png"), "OLD-IMG");
	const oldUp = mk(join("old-tmp", sid, "input", "oldup.png"), "OLD-UP");
	const oldPairSrc = mk(join("old-tmp", sid, "image", "pair.png"), "PAIR-BYTES");
	const oldPairHit = mk(join("old-sessions", sid, "image", "pair.png"), "PAIR-BYTES");
	// 诱饵：新 sessions 里同名【但不同字节】的一份。配对若错拿新根，这一份就成了「已保存」的假事实。
	const newPairDecoy = mk(join("new-sessions", sid, "image", "pair.png"), "XX");
	const strayLoose = mk(join("new-sessions", sid, "media", "loose.png"), "LOOSE");
	const oldSaved = mk(join("old-sessions", sid, "image", "oldsaved.png"), "OLD-SAVED");

	const routes = registerWith({ tmpRoot: newTmp, sessionsRoot: newSess, legacyTmpRoot: oldTmp, legacySessionsRoot: oldSess });

	for (const scope of ["all", "session"]) {
		const res = await call(routes, `${ROUTE_BASE}/assets`, getReq(`${ROUTE_BASE}/assets`, scope === "all" ? "scope=all" : `scope=session&sessionId=${sid}`));
		eq(res.statusCode, 200, `${scope} 作用域列表 200`);
		const items = res.body?.items ?? [];
		const byPath = new Map(items.map((it) => [it.path, it]));

		ok(byPath.has(oldImg), `${scope}: 旧根 tmp 里的产物列出来了（看不见 = 用户既不知道占盘也删不掉）`);
		eq(byPath.get(oldImg)?.legacy, true, `${scope}: 旧根那一行带 legacy 标记`);
		eq("upload" in (byPath.get(oldImg) ?? {}), false, `${scope}: image/ 落点不带 upload 键（不是上传的原图）`);
		ok(byPath.has(oldSaved), `${scope}: 旧根 sessions 里的会话副本也列出来了`);
		eq(byPath.get(oldSaved)?.legacy, true, `${scope}: 旧 sessions 行同样带 legacy`);
		eq(byPath.get(oldSaved)?.saved, true, `${scope}: 旧 sessions 行本身就是会话副本 ⇒ saved:true`);

		ok(byPath.has(newOut), `${scope}: 新根产物照常列出`);
		eq("legacy" in (byPath.get(newOut) ?? {}), false, `${scope}: 新根行【没有】legacy 键（additive，旧行才加）`);

		eq(byPath.get(newUp)?.upload, true, `${scope}: 新根 input/ 落点 ⇒ upload:true（「仅显示上传」靠它）`);
		eq(byPath.get(oldUp)?.upload, true, `${scope}: 旧根里的 input/ 落点也算上传`);
		eq(byPath.get(oldUp)?.legacy, true, `${scope}: 旧根那一行两个标记同时成立`);
		eq(items.filter((it) => it.upload === true).map((it) => it.path).sort(), [newUp, oldUp].sort(), `${scope}: upload 标记【只】落在那两条 input 行上`);

		// 配对必须同代：旧 tmp 那份只在【旧】sessions 里认它的会话副本。
		const paired = items.find((it) => it.savedFrom === oldPairSrc);
		ok(paired !== undefined, `${scope}: 旧 tmp 的 pair.png 被配成「已保存」（同源副本在旧 sessions 里）`);
		eq(paired?.path, oldPairHit, `${scope}: 配对配到【旧】sessions 那一份（pairRoot 起作用）`);
		eq(paired?.legacy, true, `${scope}: 配对改写 path 之后 legacy 标记还在（别把只读标记洗掉）`);
		ok(items.find((it) => it.savedFrom === oldPairSrc && it.path === newPairDecoy) === undefined, `${scope}: 没配到新 sessions 那份同名诱饵（不同字节 ⇒ 是另一次保存，说「已保存」就是假事实）`);
		ok(byPath.has(newPairDecoy), `${scope}: 新 sessions 那份同名不同字节的产物仍按自己的行列着`);

		eq(items.length, items.length - (items.filter((it, i) => items.findIndex((o) => o.path === it.path) !== i).length), `${scope}: 按最终 path 去重（同一个 path 不列两次）`);
	}

	/* 只 pin 新根 ⇒ 旧根默认不扫：否则每次跑套件都在读真实 <BUNDLE>/tmp|sessions 的用户数据。 */
	const pinnedOnly = registerWith({ tmpRoot: newTmp, sessionsRoot: newSess });
	const pinnedRes = await call(pinnedOnly, `${ROUTE_BASE}/assets`, getReq(`${ROUTE_BASE}/assets`, "scope=all"));
	eq((pinnedRes.body?.items ?? []).some((it) => it.legacy === true), false, "只钉新根时列表里没有旧根行（旧根默认关；要单看旧根用 legacyTmpRoot/legacySessionsRoot 显式给）");

	/* 旧行只读：写门只认新根 ⇒ 手构请求保存/删除旧根路径都得被拒，且盘上一个字没动。 */
	const saveOld = await call(routes, `${ROUTE_BASE}/assets/save`, postReq(`${ROUTE_BASE}/assets/save`, { path: oldImg, sessionId: sid }));
	ok(saveOld.statusCode >= 400, `旧根产物 POST save 被拒（实际 ${saveOld.statusCode}）`);
	ok(existsSync(oldImg), "被拒之后旧根那份字节还在（拒就是拒，不是先搬走再报错）");
	ok(!existsSync(join(newSess, sid, "image", "old.png")), "旧根那份没被复制进新根的会话目录（旧行没有「保存到会话」不是界面巧合，是写门）");
	const saveOldSess = await call(routes, `${ROUTE_BASE}/assets/save`, postReq(`${ROUTE_BASE}/assets/save`, { path: oldSaved, sessionId: sid }));
	ok(saveOldSess.statusCode >= 400, `旧根 sessions 里的行 POST save 也被拒（实际 ${saveOldSess.statusCode}）`);
	const delOld = await call(routes, `${ROUTE_BASE}/assets/delete`, postReq(`${ROUTE_BASE}/assets/delete`, { path: oldImg }));
	ok(delOld.statusCode >= 400, `旧根产物 POST delete 被拒（实际 ${delOld.statusCode}；卡片上没有删除按钮是同一道门的界面那一半）`);
	ok(existsSync(oldImg), "delete 被拒之后旧根那份仍在盘上");
	ok(ROUTES_SRC.includes("NOT_LANDING"), "写门那把落点尺子（NOT_LANDING）没被拆掉：旧根之外别人塞进新根的文件仍然既保存不进也删不掉");

	/* 需求4：strays 列的是【未登记】，不是你上传的原图。 */
	const strays = await call(routes, `${ROUTE_BASE}/assets/strays`, getReq(`${ROUTE_BASE}/assets/strays`));
	eq(strays.statusCode, 200, "strays 路由 200");
	const strayRels = (strays.body?.strays ?? []).map((it) => it.rel);
	ok(strayRels.includes(`${sid}/media/loose.png`), "形状不在落点约定里的文件仍然列得出来（0.9.7 收口之后不许隐形）");
	ok(!strayRels.includes(`${sid}/input/up1.png`), "刚上传的原图【不】进 strays —— 它是合法落点，走普通资产行");
	ok(!strayRels.includes(`${sid}/image/out.png`), "插件自己写出的产物也不进 strays");
	const handling = String(strays.body?.handling ?? "");
	ok(handling.includes("不保存、不删除"), "handling 仍写着「不保存、不删除」（0.9.7 那两枚钉）");
	ok(handling.includes("模型"), "handling 仍写着不会把它们交给模型");
	ok(handling.includes("仅显示上传"), "handling 把用户真正想问的事指到正确入口（「要找上传的原图请用『仅显示上传』」）");
	eq(strays.statusCode, 200, "strays 只列不改盘（下面这条是同一发的复查）");
	ok(!existsSync(join(newSess, sid, "media", "loose.png")) === false, "列出 stray 不删它（盘上那份还在）");
}

/* ---------- 4. 客户端：切片求值（bridge / insert / ingest / 守卫 / 样式 / 筛选 都在同一段连续纯函数里） ---------- */
const SLICE_START = "const assetPathReferenceOf = (path) => {";
const SLICE_END = "/* ---- /1.0.0 t8 输入托盘引用注入";
const helperSrc = CLIENT_SRC.slice(CLIENT_SRC.indexOf(SLICE_START), CLIENT_SRC.indexOf(SLICE_END));
ok(helperSrc.length > 4000 && helperSrc.includes("installAssetTrayFileDropGuard") && helperSrc.includes("assetUploadFilterOf"), "客户端切片边界还圈住这一段（改动这段的接线要同步这里）");
const H = new Function("console", `${helperSrc}
return {
	assetPathReferenceOf, assetInsertTextOf, assetPathRefInsertOf, assetInsertOrCopyOf, assetInsertPublishOf,
	comfyInputBridgeSetOf, comfyInputBridgeGetOf, comfyInputBridgeDropOf,
	ASSET_CARD_SEND_NOTE_UNFORMATTABLE,
	ASSET_INGEST_MAX_HINT_BYTES, ASSET_INGEST_BODY_CAP_BYTES, ASSET_INGEST_BODY_SLACK_BYTES, ASSET_INGEST_ACCEPT, ASSET_INGEST_BUTTON_TEXT,
	assetIngestMimeAcceptedOf, assetIngestBodyFitsOf, ingestBodyCapExceededNoteOf, assetIngestFilesOf, assetIngestVerdictOf,
	ASSET_TRAY_DROP_SURFACE_ATTR, ASSET_TRAY_BASE_STYLE, trayRootStyleOf, ASSET_INGEST_ROW_BASE_STYLE, ingestRowStyleOf,
	assetUploadFilterOf, assetDropTargetInTrayOf, assetDropHoverActiveOf, assetIngestDropWantsOf, installAssetTrayFileDropGuard,
};`)({ log() {}, warn() {}, error() {} });

/* ---------- 5. 收图：三道提交前闸（字节没出门，报的数才是真话） ---------- */
{
	eq(H.assetIngestMimeAcceptedOf({ type: "image/png" }), true, "image/png 放行");
	eq(H.assetIngestMimeAcceptedOf({ type: "IMAGE/GIF" }), true, "大小写不影响（type 一律先 lowercase）");
	eq(H.assetIngestMimeAcceptedOf({ type: "video/mp4" }), false, "视频不收：「收下」存的是给 LoadImage 当输入的原图");
	eq(H.assetIngestMimeAcceptedOf({ type: "audio/mpeg" }), false, "音频不收（服务端 INGEST_ALLOWED_KINDS=[\"image\"]，插件不冒充宿主的文件附件通道）");
	eq(H.assetIngestMimeAcceptedOf({ type: "" }), true, "type 是空串不在客户端挡（资源管理器改过扩展名的文件常这样），交服务端嗅探");
	eq(H.ASSET_INGEST_ACCEPT, "image/*", "选择框只圈图片这一族（放宽到 video/audio 是给了一条服务端会拒的路）");

	const files = [
		{ name: "clip.mp4", type: "video/mp4", size: 1200, arrayBuffer: async () => new Uint8Array(1200) },
		{ name: "huge.png", type: "image/png", size: H.ASSET_INGEST_MAX_HINT_BYTES + 1, arrayBuffer: async () => new Uint8Array(16) },
	];
	let fetchCalls = 0;
	const report = await H.assetIngestFilesOf(files, {
		sessionId: "sess-1",
		url: "/comfyui/assets/ingest",
		fetchImpl: async () => { fetchCalls += 1; return { status: 200, json: async () => ({ ok: true, path: "X" }) }; },
		readBytes: async () => new Uint8Array(16),
	});
	eq(fetchCalls, 0, "两道被挡的项【一个字节都没出门】（不是传到一半被掐）");
	eq(report.outcomes.map((o) => o.reason), ["unsupported-type", "too-large"], "两道闸各自的 reason 对得上");
	ok(report.outcomes[0].note.includes("没有上传"), "被挡那一项的 note 明说「这一项没有上传」");
	ok(report.outcomes[0].note.includes("音视频请用宿主自己的文件附件"), "被挡的音视频指到正确的出路");
	ok(report.outcomes[1].note.includes(String(H.ASSET_INGEST_MAX_HINT_BYTES)), "too-large 报了帽的确切字节数（不是空数字）");

	// 第三道闸（整批请求体的帽）按纯函数边界钉：端到端那一发要真造 32 MiB 字节，套件里不值当。
	eq(H.assetIngestBodyFitsOf(H.ASSET_INGEST_BODY_CAP_BYTES - H.ASSET_INGEST_BODY_SLACK_BYTES), true, "刚好贴着帽 ⇒ 放行");
	eq(H.assetIngestBodyFitsOf(H.ASSET_INGEST_BODY_CAP_BYTES - H.ASSET_INGEST_BODY_SLACK_BYTES + 1), false, "超一字节 ⇒ 不发（帽换算只有一份：×4/3 + 8192，与 lib/assets.js 同源）");
	ok(H.ingestBodyCapExceededNoteOf(413).includes("没有上传"), "413 那一句先说「这一发没有上传」");
	ok(H.ingestBodyCapExceededNoteOf(413).includes("不是 ComfyUI 拒绝"), "413 那一句点名是谁拒的（服务端进门处，不是 ComfyUI、不是渲染坏了）");
	eq(H.assetIngestVerdictOf(413, { error: "body too large" }).reason, "too-large", "413 归到 too-large 这一档");
	ok(H.assetIngestVerdictOf(413, { error: "body too large" }).note.includes("没有上传"), "服务端给了 error 也仍要点名「没上传」");
}

/* ---------- 6. 「仅显示上传」与收图高亮样式 ---------- */
{
	const rows = [
		{ path: "a", upload: true },
		{ path: "b", upload: false },
		{ path: "c" },
		{ path: "d", upload: "yes" },
	];
	eq(H.assetUploadFilterOf(rows, false).map((r) => r.path), ["a", "b", "c", "d"], "关掉这一枚 ⇒ 一行都不筛、顺序不动（切换本身不 sort）");
	eq(H.assetUploadFilterOf(rows, true).map((r) => r.path), ["a"], "打开 ⇒ 只留 upload===true 的行；没有这个键（旧缓存/别的根）当 false");
	eq(H.assetUploadFilterOf([], true), [], "空列表不炸");
	eq(H.assetUploadFilterOf(null, true), [], "非数组 ⇒ 空（不猜）");

	const trayKeys = (hot) => Object.keys(H.trayRootStyleOf(hot)).sort();
	eq(trayKeys(true).filter((k) => !trayKeys(false).includes(k)), ["boxShadow"], "托盘根热态只多一圈描边（布局一格没动：收图时不跳版）");
	ok(String(H.trayRootStyleOf(true).boxShadow).startsWith("inset "), "那一圈走【内侧】box-shadow：外轮廓是宿主焦点环的地盘（verify-card-hover-ring.mjs 把 client 全文的 outline 钉成 0 命中，这条别再被「顺手加个 outline」破掉）");
	eq(Object.keys(H.ingestRowStyleOf(true)).sort(), Object.keys(H.ingestRowStyleOf(false)).sort(), "收下那一行两态键集相同（热态只换 border 的值）");
	ok(H.ingestRowStyleOf(true).border !== H.ingestRowStyleOf(false).border, "那一行热态确实换了描边");
	ok(H.trayRootStyleOf(false).flex === H.ASSET_TRAY_BASE_STYLE.flex, "根的基础样式仍来自那一份常量（样式只有一处来源）");
}

/* ---------- 7. 拖拽总闸：document 捕获相 + 宿主（冒泡相）一次都收不到 ---------- */
{
	const listeners = [];
	const trayRoot = { tag: "tray-root", children: [] };
	trayRoot.contains = (node) => node === trayRoot || trayRoot.children.includes(node);
	const insideTray = { tag: "card-preview" };
	trayRoot.children.push(insideTray);
	const outsideTray = { tag: "composer" };
	const doc = {
		addEventListener(kind, fn, opts) { listeners.push({ kind, fn, capture: opts === true }); },
		removeEventListener(kind, fn) { const i = listeners.findIndex((l) => l.kind === kind && l.fn === fn); if (i >= 0) listeners.splice(i, 1); },
		querySelector(sel) { return sel === `[${H.ASSET_TRAY_DROP_SURFACE_ATTR}]` ? trayRoot : null; },
	};
	const fire = (kind, ev) => {
		for (const l of listeners.filter((x) => x.kind === kind && x.capture)) l.fn(ev);
		// 真浏览器：document 捕获相在前、document 冒泡相在后；捕获相 stopPropagation 之后冒泡相不再跑。
		if (ev.propagationStopped !== true) for (const l of listeners.filter((x) => x.kind === kind && !x.capture)) l.fn(ev);
	};
	const event = (kind, target, types, files = [], relatedTarget = null) => ({
		type: kind,
		target,
		relatedTarget,
		dataTransfer: { types, files },
		defaultPrevented: false,
		propagationStopped: false,
		preventDefault() { this.defaultPrevented = true; },
		stopPropagation() { this.propagationStopped = true; },
	});

	// 宿主的四条监听挂在 document 冒泡相（attachment/src/client/drop-events.ts）。装一个替身 spy 来证明它收不到。
	let hostHits = 0;
	for (const kind of ["dragenter", "dragover", "dragleave", "drop"]) doc.addEventListener(kind, () => { hostHits += 1; });

	const seenFiles = [];
	const surfaces = [];
	const dispose = H.installAssetTrayFileDropGuard({
		documentLike: doc,
		onFiles: (files) => seenFiles.push(Array.from(files).map((f) => f.name)),
		onSurfaceChange: (hot) => surfaces.push(hot),
	});
	eq(listeners.filter((l) => l.capture).map((l) => l.kind).sort(), ["dragenter", "dragleave", "dragover", "drop"], "四事件都装在【捕获相】（挂在 React 合成层就晚于宿主：那是 t24 之前的写法，只在行内有效）");

	let ev = event("dragover", outsideTray, ["Files"]);
	fire("dragover", ev);
	ok(ev.defaultPrevented && ev.propagationStopped, "落点在托盘【外】（对话框）也拦：这就是用户要的「宿主不再收操作系统文件拖入」");
	eq(hostHits, 0, "宿主（冒泡相）这一发一次都没收到 ⇒ 没有全屏接受态、没有 onAddFiles");
	eq(surfaces, [false], "托盘外 ⇒ 接受态不亮");

	ev = event("dragenter", insideTray, ["Files"]);
	fire("dragenter", ev);
	eq(surfaces.at(-1), true, "落在托盘里（卡片预览那层也算托盘内）⇒ 接受态亮");

	ev = event("drop", insideTray, ["Files"], [{ name: "shot.png" }]);
	fire("drop", ev);
	eq(seenFiles, [["shot.png"]], "落在托盘里松手 ⇒ 交给收下那条路（与点「上传资产」同一发）");
	eq(hostHits, 0, "托盘内的 drop 也没漏给宿主");
	eq(surfaces.at(-1), false, "松手后接受态熄灭（dragleave 口径）");

	ev = event("drop", outsideTray, ["Files"], [{ name: "elsewhere.png" }]);
	fire("drop", ev);
	eq(seenFiles.length, 1, "落在托盘外 ⇒ 不吞进插件（拦宿主 ≠ 自己收下）");

	// 宿主自己的链路一律不动：in-app 拖动带 application/x-dsh* 令牌、拖引用用 text/plain。
	const beforeHost = hostHits;
	ev = event("dragover", insideTray, ["application/x-dsh-file-drag"]);
	fire("dragover", ev);
	ok(!ev.defaultPrevented && !ev.propagationStopped, "宿主内部拖拽令牌：插件不碰");
	ev = event("drop", insideTray, ["text/plain"]);
	fire("drop", ev);
	ok(!ev.defaultPrevented, "text/plain 拖引用：插件不碰");
	ok(hostHits > beforeHost, "上面两发都照旧到了宿主（守卫只认 Files）");

	ev = event("dragleave", insideTray, ["Files"], [], insideTray);
	fire("dragleave", ev);
	eq(surfaces.at(-1), true, "dragleave 要去的那层仍在托盘里 ⇒ 接受态【不】灭（鼠标掠过卡片缝隙就闪一下，那是用户报过的毛病）");
	ev = event("dragleave", insideTray, ["Files"], [], outsideTray);
	fire("dragleave", ev);
	eq(surfaces.at(-1), false, "dragleave 要去的那层在托盘外 ⇒ 接受态灭掉");

	dispose();
	eq(listeners.filter((l) => l.capture).length, 0, "卸载时四事件都摘掉（总闸随托盘挂载装、随卸载卸 ⇒ 离开托盘宿主原样恢复）");
	const noDoc = H.installAssetTrayFileDropGuard({ documentLike: null, onFiles: () => { throw new Error("不该被调用"); } });
	eq(typeof noDoc, "function", "没有 document（SSR/测试桩）⇒ 返回 no-op，不报错（这条守卫是增强项，不是前置条件）");
	noDoc();
	// 纯函数那两枚单独钉，行为级才有牙。
	eq(H.assetIngestDropWantsOf({ types: ["Files"] }), true, "Files ⇒ 归这一发管");
	eq(H.assetIngestDropWantsOf({ types: ["application/x-dsh-asset"] }), false, "带宿主令牌 ⇒ 一律不动");
	eq(H.assetIngestDropWantsOf({ types: ["text/plain"] }), false, "text/plain ⇒ 不动");
	eq(H.assetIngestDropWantsOf(null), false, "没有 dataTransfer ⇒ 不动");
	eq(H.assetDropHoverActiveOf({ target: insideTray, relatedTarget: null }, "dragleave", trayRoot), false, "拖出窗口（拿不到 relatedTarget）⇒ 按离开托盘处理");
}

/* ---------- 8. 「发送到对话」= 走同一条插入通道，插不进去才退回剪贴板 ---------- */
{
	// 卡片上传的是【换算好的引用】（`@"…"`），不是裸路径：`assetInsertTextOf` 只加尾随空格，不再包引号。
	const sendPath = "C:\\shots\\a.png";
	const ref = H.assetPathReferenceOf(sendPath);
	eq(ref, '@"C:\\shots\\a.png"', "卡片那一枚先把路径换算成宿主 @ 引用写法（一律带引号形式，含空格的路径也不会散）");
	const box = { bySession: new Map(), subs: new Set() };
	H.comfyInputBridgeSetOf(box, "s1", { captureInsertion: () => ({ draftRev: 3 }), insertText: (text, span) => text.startsWith('@"') && span?.draftRev === 3 });
	eq(H.comfyInputBridgeGetOf(box, "s1")?.insertText !== undefined, true, "桥接按 sessionId 存到手（同一会话多处入口共用一份）");

	let inserted = "";
	const goodActions = { captureInsertion: () => ({ draftRev: 9 }), insertText: (text) => { inserted = text; return true; } };
	const a = await H.assetInsertOrCopyOf(ref, goodActions, async () => { throw new Error("剪贴板不该被调用"); });
	eq([a.ok, a.via], [true, "insert"], "有通道 ⇒ 走插入（不会又插又贴出两份引用）");
	ok(inserted === `${ref} `, "插的是那串引用 + 一个尾随空格（免得光标停在 @ 后把宿主 @ 菜单顶出来）");

	const b = await H.assetInsertOrCopyOf(ref, null, async (text) => ({ ok: true, reason: "" , text }));
	eq([b.ok, b.via, b.copyOk, b.reason], [false, "clipboard", true, "no-channel"], "没有输入通道 ⇒ 退回剪贴板并点名原因");
	eq(H.assetInsertPublishOf(b, { failedNote: "x" }).kind, "copied", "降级成功那一档报「已复制」");

	const throwing = { captureInsertion: () => { throw new Error("rev changed"); }, insertText: () => true };
	const c = await H.assetInsertOrCopyOf(ref, throwing, async () => ({ ok: false, reason: "no-clipboard" }));
	eq([c.via, c.reason, c.copyOk, c.copyReason], ["clipboard", "threw", false, "no-clipboard"], "插入抛错 ⇒ 退回剪贴板；两条都没走通时报 failed 并把【两个原因】都印出来");
	eq(H.assetInsertPublishOf(c, { failedNote: "两条出口都没走通" }).kind, "failed", "两条都失败 ⇒ 行必须落「失败」（t20 #3 修的就是这条：读 Promise 上的字段永远显示已复制）");
	ok(H.assetInsertPublishOf(c, { failedNote: "两条出口都没走通" }).note.includes("threw"), "失败那一行点名插入为什么没走（reason 码；Error 原文在 outcome.error 里，不在这一行）");
	ok(H.assetInsertPublishOf(c, { failedNote: "两条出口都没走通" }).note.includes("no-clipboard"), "失败那一行点名剪贴板为什么没写");
	eq(H.assetInsertPublishOf({ ok: true, via: "insert" }, { failedNote: "x" }).kind, "inserted", "插入成功那一档");
	ok(typeof H.ASSET_CARD_SEND_NOTE_UNFORMATTABLE === "string" && H.ASSET_CARD_SEND_NOTE_UNFORMATTABLE.includes("没有写进输入框"), "路径带引号/换行那种（按 @ 写法有歧义）有专门的文案，不猜");
	eq(H.assetPathReferenceOf('C:\\we"ird\\a.png'), null, "带引号的路径换算成 null ⇒ 卡片按钮走「没写进输入框」那一档");
}

/* ---------- 9. 源码接线钉（行为级钉不到的那半：入口只有一个、旧行不给写按钮） ---------- */
{
	eq(countOf(CLIENT_SRC, '"data-asset-card-send"'), 1, "「发送到对话」在卡片上只有一枚（灯箱里没加：用户 m04797 明确要灯箱原样）");
	ok(CLIENT_SRC.includes('"data-asset-card-legacy"'), "旧根那一行有独立标记（界面据此不给写按钮）");
	ok(CLIENT_SRC.includes("!item.saved && item.legacy !== true"), "旧根行不渲染「保存到会话」（写门拒它，界面不许先撒谎）");
	eq(countOf(CLIENT_SRC, '"aria-label": "删除"'), 1, "预览区右上角那枚删除红 × 只有一处（区域钉的锚点别漂）");
	{
		const delIdx = CLIENT_SRC.indexOf('"aria-label": "删除"');
		ok(CLIENT_SRC.slice(Math.max(0, delIdx - 600), delIdx).includes("item.legacy === true"), "旧根行不给删除按钮：同一枚 legacy 标记在按钮之前把关（写门只认新根，有按钮也只会挨拒）");
	}
	eq(countOf(CLIENT_SRC, "installAssetTrayFileDropGuard({"), 1, "总闸只装一处（随托盘挂载）");
	eq(countOf(CLIENT_SRC, '"data-asset-drop-surface": "tray"'), 1, "托盘根带落点标记，且只有一枚");
	eq(countOf(CLIENT_SRC, "startDrag(event, item)"), 0, "卡片不再起手拖拽（startDrag 定义留着是被语义钉着，无人调用 = 死码，登记在设计 §8.5）");
	ok(CLIENT_SRC.includes("onFiles:"), "托盘内松手接的是收下那条路（不是另写一份上传）");
	ok(CLIENT_SRC.includes("assetUploadFilterOf("), "「仅显示上传」消费的是服务端那个布尔（判据不重写）");
	eq(countOf(ROUTES_SRC, "if (root.legacy === true) row.legacy = true;"), 1, "列表只在旧根行上加 legacy 键（additive：新根行形状一字不变，旧套件才不会红）");
	eq(countOf(CLIENT_SRC, "const sendRef = assetPathReferenceOf(item.path);"), 1, "卡片那一枚走的是换算好的引用（不是把裸路径塞给宿主）");
	ok(ROUTES_SRC.includes("LEGACY_TMP_ROOT, assetUploadLandingOf"), "旧根的名字来自 lib/assets.js（路由不自己拼旧根路径）");
	ok(ROUTES_SRC.includes("pairRoot: legacySessionsRoot"), "旧 tmp 行的配对根写死成【同一代】的 sessions");
	ok(/const ASSET_UPLOAD_SUBDIR = "input";/.test(readSrc("lib/assets.js")), "input 这一枚常量在 lib/assets.js（且必须先于 ASSET_LANDING_SUBDIRS 定义：ESM const TDZ）");
	ok(CLIENT_SRC.includes("ASSET_INGEST_BUTTON_TEXT"), "按钮文案集中在一枚常量（改名不再散在渲染里）");
	ok(CLIENT_SRC.includes("0.9.11") && CLIENT_SRC.includes("installAssetPathRefDragWatch("), "0.9.11 那条拖图片备引用的 watch 仍在（作用面收窄到内联画廊/聊天图片，登记在设计 §8.3）");
	ok(/INGEST_ALLOWED_KINDS = Object\.freeze\(\["image"\]\)/.test(readSrc("lib/assets.js")), "服务端只收图片（客户端 ASSET_INGEST_ACCEPT=image/* 与它同源；这条钉的是「别把口子放宽成服务端会拒的那条路」）");
}

console.log(`${checks - failed}/${checks} checks, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
