#!/usr/bin/env node
/* tests/verify-1.0.3-client-mask-preview.mjs — 1.0.3 待办②（客户端）：局部重绘卡「蒙版预览」小图切页 / 切会话 / 重进后能回捡。
 *
 * 现场（用户）：蒙版编辑区下方那格「蒙版预览」小图，切页 / 换会话 / 重进之后就没了。
 * 契约（docs/1.0.3-recon.md §9）：快照只存 {path,width,height,updatedAt}（不存票：票会过期），按【预览表 id】那条键持久化；
 *   回到卡片时按本卡 cardId 向 GET /comfyui/inpaint/mask 重新取票点亮小图；取不回（换过 ComfyUI / 删过文件）⇒ 格子不空白，
 *   说明句顶上 + 「刷新小图」按钮；绝不自己拼蒙版文件名；只换小图的票，不碰提交语义的 maskPathRef。
 * 手法：快照纯函数切片求值 + 卡片源码钉 + 把 rehydrateMaskPreview 那段 useCallback 真切出来跑（fetch 用桩）。
 * 运行: node tests/verify-1.0.3-client-mask-preview.mjs → 末行 ALL PASS
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLIENT = readFileSync(join(HERE, "..", "client", "index.js"), "utf8");

let assertions = 0;
const failures = [];
const ok = (what, cond, extra = "") => {
	assertions += 1;
	if (cond !== true) {
		const where = [...String(new Error().stack || "").matchAll(/verify-1\.0\.3-client-mask-preview\.mjs:(\d+)/g)][1];
		failures.push(`FAIL${where ? ` (line ${where[1]})` : ""}: ${what}${extra === "" ? "" : ` —— ${extra}`}`);
		console.error(failures[failures.length - 1]);
	}
};
const eq = (what, actual, expected) => ok(what, Object.is(actual, expected), `期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const eqJson = (what, actual, expected) => ok(what, JSON.stringify(actual) === JSON.stringify(expected), `期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const has = (what, haystack, needle) => ok(what, typeof haystack === "string" && haystack.includes(needle), `缺 ${JSON.stringify(needle)}`);
const hasNot = (what, haystack, needle) => ok(what, typeof haystack === "string" && !haystack.includes(needle), `不该有 ${JSON.stringify(needle)}`);
const section = (title) => console.log(`\n== ${title}`);

/* ---------- §1 快照：只存路径 + 尺寸 + 时间，不存票 ---------- */
section("§1 快照：maskPreview {path,width,height,updatedAt} 进快照（path 非空才写键），不存 url；旧快照读出来为 null");
const snapStart = CLIENT.indexOf("const inpaintSnapshotOf = (state) => {");
const snapEnd = CLIENT.indexOf("/* ---- 0.9.6 需求②：编辑器样式", snapStart);
ok("切片锚点在（inpaintSnapshotOf … 编辑器样式段）", snapStart > 0 && snapEnd > snapStart);
const S = new Function(
	"INPAINT_CARD_STROKE_CAP",
	"INPAINT_CARD_FILES_KEEP",
	"inpaintControlStateOf",
	"inpaintStrokeRestoreOf",
	"inpaintCardGalleryRowsOf",
	`${CLIENT.slice(snapStart, snapEnd)}\nreturn { inpaintSnapshotOf, inpaintSnapshotApplyOf, inpaintMaskPreviewOfSnapshot };`,
)(3000, 12, (src) => ({ tool: src.tool || "brush", color: src.color || "#fff", radius: src.radius || 12, feather: src.feather || 4, maskOpacity: src.maskOpacity ?? 0.6, previewOpacity: src.previewOpacity ?? 0.5, view: src.view || { zoom: 0, panX: 0, panY: 0 } }), () => null, (rows) => rows);
const baseState = { tool: "brush", color: "#fff", radius: 12, feather: 4, maskOpacity: 0.6, previewOpacity: 0.5, view: { zoom: 1, panX: 0, panY: 0 }, cleared: false, layers: [], strokes: [], maskPath: "", files: [], note: "", refinedPrompt: "" };
{
	const snap = S.inpaintSnapshotOf({ ...baseState, maskPreview: { path: "D:/masks/inpaint-c_card123.png", width: 1125.7, height: 2436.2, updatedAt: 1767000000123.9 } });
	eqJson("写进快照的形状（只四键、整数像素、整数时间）", snap.maskPreview, { path: "D:/masks/inpaint-c_card123.png", width: 1125, height: 2436, updatedAt: 1767000000123 });
	hasNot("…快照里不存票 url（票会过期）", JSON.stringify(snap), "ticket");
	hasNot("…快照里不存 data:image", JSON.stringify(snap), "data:image");
	const back = S.inpaintSnapshotApplyOf(snap);
	eqJson("回捡读得到同一份", back.maskPreview, snap.maskPreview);
	const noPath = S.inpaintSnapshotOf({ ...baseState, maskPreview: { path: "", width: 10, height: 10 } });
	ok("path 为空 ⇒ 不写键", !Object.prototype.hasOwnProperty.call(noPath, "maskPreview"));
	const nullPrev = S.inpaintSnapshotOf({ ...baseState, maskPreview: null });
	ok("没有小图 ⇒ 不写键", !Object.prototype.hasOwnProperty.call(nullPrev, "maskPreview"));
	const legacy = S.inpaintSnapshotApplyOf(S.inpaintSnapshotOf(baseState));
	eq("旧快照（1.0.2 及以前写的，没这个键）⇒ 读出 null，不报错", legacy.maskPreview, null);
}
{
	eq("纯函数：null ⇒ null", S.inpaintMaskPreviewOfSnapshot(null), null);
	eq("…字符串 ⇒ null", S.inpaintMaskPreviewOfSnapshot("x"), null);
	eq("…path 空 ⇒ null", S.inpaintMaskPreviewOfSnapshot({ path: "", width: 1, height: 1 }), null);
	eqJson("…只认四键", S.inpaintMaskPreviewOfSnapshot({ path: "p", width: "20", height: 3.9, updatedAt: "5", url: "http://ticket", extra: 1 }), { path: "p", width: 20, height: 3, updatedAt: 5 });
	eqJson("…尺寸 / 时间读不出 ⇒ 0（不写 NaN）", S.inpaintMaskPreviewOfSnapshot({ path: "p" }), { path: "p", width: 0, height: 0, updatedAt: 0 });
}

/* ---------- §2 卡片接线源码钉 ---------- */
section("§2 卡片接线：小图的每次更新都走 adoptMaskTile（顺带记进快照）；回捡按本卡 id 重新取票");
const cardStart = CLIENT.indexOf("function ComfyInpaintFormCard(");
const cardEnd = CLIENT.indexOf("\n\t\treturn {", cardStart);
ok("卡片切片锚点在", cardStart > 0 && cardEnd > cardStart);
const CARD = CLIENT.slice(cardStart, cardEnd);
has("…小图的更新统一走一枚 setMaskTile 包装（名字不变，既有调用点与桩件不受影响）", CARD, "const setMaskTile = useCallback((tile) => {");
has("…包装里真改 state 的那一处叫 setMaskTileState（只此一处）", CARD, "setMaskTileState(tile);");
eq("…真 setter 在卡片代码里只被包装调用（别的更新点都走 setMaskTile）", CARD.split("setMaskTileState(").length - 1, 1);
has("…包装把路径 + 尺寸 + 时间记进 maskPreviewRef（进快照的记忆）", CARD, "maskPreviewRef.current =");
has("…换到一张新票 ⇒ 清掉「不在这台机器上」标记", CARD, "if (tile !== null) setMaskPreviewMissing(false);");
has("…快照对象带上 maskPreview", CARD, "maskPreview: maskPreviewRef.current");
has("…快照对象带上 precisionNote（需求①）", CARD, "precisionNote: precisionNoteRef.current");
has("…初值来自快照读数", CARD, "useRef(applied.maskPreview)");
has("…回捡函数存在", CARD, "const rehydrateMaskPreview = useCallback(() => {");
has("…回捡走 GET 蒙版路由（同一张票的铸法）", CARD, ".fetch(`${INPAINT_FORM_MASK_ROUTE}?${query}`");
has("…查询带本卡 cardId（按预览表 id 寻址，不按条目 × 原图）", CARD, "cardId: cardIdRef.current });");
has("…回执用 inpaintServerMaskOf 读（与服务端形状对齐）", CARD, "inpaintServerMaskOf(body)");
has("…取不回 ⇒ 标记 missing（格子不空白）", CARD, "setMaskPreviewMissing(true)");
has("…拿到票 ⇒ 只换小图（setMaskTile）", CARD, "setMaskTile({ url: mask.url, path: mask.path, width: mask.width, height: mask.height });");
has("…挂载时按快照里的 path 回捡", CARD, "if (!applied.maskPreview || applied.maskPreview.path === \"\") return undefined;");
has("…画布为空时让既有回捡 effect 顺带点亮（不重复发）", CARD, "strokesRef.current.length === 0 && layersRef.current.length === 0 && clearedRef.current !== true");
has("…清空画布同时清掉小图记忆", CARD, 'writePrefs({ cleared: true, strokes: [], layers: [], maskPath: "", refinedPrompt: "", maskPreview: null });');
hasNot("…绝不自己拼蒙版文件名", CARD, "-c${");
hasNot("…回捡不去读 /comfyui/assets/raw 当第二条腿", CARD, "assets/raw?");

/* ---------- §3 JSX：三态说明 + 刷新按钮 ---------- */
section("§3 JSX：小图三态（ok / broken / missing）与「刷新小图」按钮");
has("小图缺失标记", CARD, '"data-inpaint-mask-missing": maskTileBroken === true && maskPreviewMissing === true ? "1" : "0"');
has("说明行三态诊断键", CARD, '"data-inpaint-mask-caption-kind"');
has("…missing 文案（recon 定案原句）", CARD, "蒙版不在这台机器上（换过 ComfyUI 或删过文件）");
/* t17 修复（t8 F3）：missing / broken 两态分离 —— 说明句只给 missing；broken（票在但图加载失败 / 还没回捡过）
   caption 照 0.9.7 口径仍是「蒙版 W×H」，不再写「（取不到图）」。
   扫描范围刻意收到【caption 那两行 JSX】：整段 CARD 里 0.9.7 的老注释（画廊某格「取不到图」那段，
   client/index.js:22049 附近）合法带着这个词，整段 hasNot 会打到不相干的注释上。 */
const CAPTION_SRC = CARD.split("\n").filter((line) => line.includes("data-inpaint-mask-caption")).join("\n");
ok("…caption 行切得到（两行：broken 分支 + ok 分支）", CAPTION_SRC.split("\n").length === 2, `实得 ${CAPTION_SRC.split("\n").length} 行`);
hasNot("…broken 态不再写「（取不到图）」", CAPTION_SRC, "取不到图");
eq("…missing 文案只出现在 missing 分支（一处）", CARD.split("蒙版不在这台机器上（换过 ComfyUI 或删过文件）").length - 1, 1);
has("…broken 态 caption 复用 0.9.7 文案分支", CARD, 'maskPreviewMissing === true ? "蒙版不在这台机器上（换过 ComfyUI 或删过文件）" : maskTileDims === "" ? "蒙版" : `蒙版 ${maskTileDims}`');
has("…ok 文案仍是「蒙版 W×H」", CARD, 'maskTileDims === "" ? "蒙版" : `蒙版 ${maskTileDims}`');
has("刷新按钮诊断键", CARD, '"data-inpaint-mask-refresh": "1"');
has("…按钮文字", CARD, 'maskPreviewBusy === true ? "刷新中…" : "刷新小图"');
has("…点了再回捡一次", CARD, "onClick: () => { void rehydrateMaskPreview(); }");

/* ---------- §4 真跑 rehydrateMaskPreview（fetch 用桩） ---------- */
section("§4 真跑 rehydrateMaskPreview：取票点亮 / 取不回标记 missing / 不碰 maskPathRef");
function eqJsonCount(what, actual, expected) {
	eq(what, JSON.stringify(actual), JSON.stringify(expected));
}
const reStart = CARD.indexOf("const rehydrateMaskPreview = useCallback(() => {");
const reEnd = CARD.indexOf("}, [image, workflowArg, sessionId, cwd, setMaskTile]);", reStart);
ok("切到 rehydrateMaskPreview 整段", reStart > 0 && reEnd > reStart);
const REHYDRATE = CARD.slice(reStart, reEnd + "}, [image, workflowArg, sessionId, cwd, setMaskTile]);".length);
const queryStart = CLIENT.indexOf("const inpaintBoardQueryOf = ");
const queryEnd = CLIENT.indexOf("const inpaintMaskSaveBodyOf = ", queryStart);
const QUERY_SRC = CLIENT.slice(queryStart, queryEnd);
const mkRehydrate = ({ image = "C:/pics/a.png", respond }) => {
	const calls = [];
	const adopted = [];
	const states = { busy: [], missing: [] };
	const windowStub = { fetch: (url, init) => {
		calls.push({ url, init });
		return respond(url);
	}, URLSearchParams };
	const queryFns = new Function("window", `${QUERY_SRC}\nreturn { inpaintMaskQueryOf };`)(windowStub);
	const serverMaskSrc = CLIENT.slice(CLIENT.indexOf("const inpaintServerMaskOf = (payload) => {"), CLIENT.indexOf("const inpaintMaskHasPathOf = ", CLIENT.indexOf("const inpaintServerMaskOf = (payload) => {")));
	const inpaintServerMaskOf = new Function(`${serverMaskSrc}\nreturn inpaintServerMaskOf;`)();
	const fn = new Function(
		"useCallback",
		"image",
		"workflowArg",
		"sessionId",
		"cwd",
		"setMaskPreviewBusy",
		"setMaskPreviewMissing",
		"cardIdRef",
		"inpaintMaskQueryOf",
		"INPAINT_FORM_MASK_ROUTE",
		"window",
		"inpaintServerMaskOf",
		"setMaskTile",
		`${REHYDRATE}\nreturn rehydrateMaskPreview;`,
	)((f) => f, image, "refine-h3", "sess-9", "D:/ws", (v) => states.busy.push(v), (v) => states.missing.push(v), { current: "call-1234" }, queryFns.inpaintMaskQueryOf, "/comfyui/inpaint/mask", windowStub, inpaintServerMaskOf, (tile) => adopted.push(tile));
	return { fn, calls, adopted, states };
};
const jsonResponse = (status, body) => Promise.resolve({ status, json: () => Promise.resolve(body) });
{
	const r = mkRehydrate({ respond: () => jsonResponse(200, { ok: true, mask: { url: "/comfyui/inpaint/mask/ticket?sig=abc", path: "D:/masks/inpaint-c_card-1234.png", width: 1125, height: 2436 } }) });
	await r.fn();
	eq("发了一次 GET", r.calls.length, 1);
	has("…打到蒙版路由", r.calls[0].url, "/comfyui/inpaint/mask?");
	has("…查询带 cardId=call-1234（按预览表 id）", r.calls[0].url, "cardId=call-1234");
	has("…查询带 workflow / image / sessionId / cwd（与服务端白名单同口径）", r.calls[0].url, "sessionId=sess-9");
	eqJsonCount("拿到票 ⇒ 小图换成新票 + 尺寸", r.adopted, [{ url: "/comfyui/inpaint/mask/ticket?sig=abc", path: "D:/masks/inpaint-c_card-1234.png", width: 1125, height: 2436 }]);
	eq("…missing 没被标", r.states.missing.includes(true), false);
	eq("…busy 收尾为 false", r.states.busy[r.states.busy.length - 1], false);
}
{
	const r = mkRehydrate({ respond: () => jsonResponse(404, { ok: false, error: "没有这张蒙版" }) });
	await r.fn();
	eq("404 ⇒ 标 missing（换过 ComfyUI / 删过文件）", r.states.missing[r.states.missing.length - 1], true);
	eq("…不动小图（上一格保留，不闪空）", r.adopted.length, 0);
}
{
	const r = mkRehydrate({ respond: () => jsonResponse(200, { ok: true, mask: { path: "D:/masks/x.png", missing: false } }) });
	await r.fn();
	eq("蒙版在库但没铸出票 ⇒ 也标 missing（文件在、票没有 ⇒ 这台机器上展示不了）", r.states.missing[r.states.missing.length - 1], true);
}
{
	const r = mkRehydrate({ respond: () => Promise.reject(new Error("ECONNREFUSED")) });
	await r.fn();
	eq("网络抛错 ⇒ missing，不向上抛", r.states.missing[r.states.missing.length - 1], true);
	eq("…busy 收尾为 false", r.states.busy[r.states.busy.length - 1], false);
}
{
	const r = mkRehydrate({ image: "", respond: () => jsonResponse(200, {}) });
	await r.fn();
	eq("没有原图 ⇒ 一个请求都不发", r.calls.length, 0);
}
{
	/* 提交语义不被回捡碰：整段 rehydrate 的【代码】里没有 maskPathRef 这个名字（注释里那句「故意不碰」不算）——
	   有就会在真卡片里悄悄把旧蒙版挂回提交。 */
	const codeOnly = REHYDRATE.replace(/\/\*[\s\S]*?\*\//g, "");
	hasNot("回捡只换小图，不碰 maskPathRef（提交 / refine 用的那张）", codeOnly, "maskPathRef");
	hasNot("…也不调 writePrefs（小图记忆由 setMaskTile 包装顺带写）", codeOnly, "writePrefs");
}

console.log(`\n${failures.length === 0 ? "ALL PASS" : "FAILED"} (${assertions} assertions, ${failures.length} failures)`);
process.exit(failures.length === 0 ? 0 : 1);
