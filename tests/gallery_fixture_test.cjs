"use strict";
/*
 * tests/gallery_fixture_test.cjs — 回合尾画廊（conversation.chat.turnTail / comfyui.gallery）离线回归
 * 0.3.0 t3 重建+扩回（历史套件随 tmp/ 启动清理两次丢失；本份落 tests/ 持久化）。
 * 方式：对 client/index.js 的 gallery 纯函数区做源码切片 eval（禁手抄副本），
 * 另对注册块/常量做源码文本断言。覆盖：
 *  - parseSavedPaths：锚 finished.Saved、多条回执取最后、zh/skill/tally 同行污染截断、
 *    Comfy 错误劫持免疫、.latent/.json 跳过、含空格路径完整保留、去重、未知扩展修复式截断、
 *    无 finished. 前缀时 legacy 裸 Saved: 回退锚
 *  - readTurnId：TurnLocation / 裸数字 / 垃圾输入
 *  - extractComfyTurn：turn-scoped（跨回合隔离）、tool-result root 与 blocks 两形态、
 *    hasResult/time/lastTurn、null 三态
 *  - gallerySignature/readGallerySignature：四态编码往返、含 | 路径退化
 *  - matchAssetRows：精确+反斜杠归一后缀匹配、去重、行序
 *  - windowAssetRows：闭区间边界、非法锚
 *  - ASSET_EXT_SET 与 lib/assets.js ASSET_KIND_BY_EXT 镜像一致（+ .latent/.json 跳过集）
 *  0.3.0 t4（需求 11）补：按分辨率窗格 tileBoxOf（高固定 132，宽 clamp 80–320；不再是 132×132 死方）、
 *  liveAssetItems（galleryPosition=dialog 时回合尾挂的「实时」分组：只按精确 path 去重、只出媒体卡、
 *  受 GALLERY_MAX_ITEMS 限）、灯箱改成 strip/画廊共用的 assetLightbox。
 * 运行：node tests/gallery_fixture_test.cjs   （仓库根；exit 0 + ALL PASS）
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const clientSrc = fs.readFileSync(path.join(ROOT, "client", "index.js"), "utf8");
const assetsSrc = fs.readFileSync(path.join(ROOT, "lib", "assets.js"), "utf8");
const runtimeSrc = fs.readFileSync(path.join(ROOT, "lib", "runtime.js"), "utf8");

let passed = 0;
let failed = 0;
const ok = (name, cond) => {
	if (cond) passed += 1;
	else {
		failed += 1;
		console.error("FAIL:", name);
	}
};
const eq = (name, a, b) => ok(name + ` (got ${JSON.stringify(a)})`, JSON.stringify(a) === JSON.stringify(b));

/* 0.9.4 I-c（t4）+ I-e（t12 口径纠偏）：RUN_BAND 口径（docs/0.9.4-exploration.md §B 第 3/4 行）。
   「跨抽 / 无锚 / 缺 endedAt 上界」这三类窗口必须按【单次调用的最坏跨度】算，而不是按单抽时长：
   多抽是顺序提交（docs/0.9.x-backlog.md:254），第 1 抽与最后一抽落盘之间能隔 (COUNT_MAX−1) × 作业上限，
   再加最后一抽自己的 15 分钟 ⇒ 最坏 = COUNT_MAX × 作业上限。
   作业上限【从 lib/runtime.js 现读】、抽数基数【从 lib/settings.js 现读 COUNT_MAX】：服务端把这两枚
   任一改动，这几条带的钉立刻红，客户端窗口不会悄悄落后于服务端（同源靠公式钉，不靠引用：client 那几个
   常量分属不同的源码切片区间，跨块引用会让下面的 new Function 抛 ReferenceError）。
   ⚠ 基数不能取 lib/outpaint.js 的表单 countMax（4）：那是扩图表单窗的上限；工具路
   （comfy_generate / comfy_edit / comfy_outpaint）的抽数闸是 lib/settings.js 的 COUNT_MAX=8，
   经 lib/runtime.js 的 resolveDrawCount 生效 —— 0.9.4 I-e（R-c）就是纠在这个口径上。
   comfy_video 不在名单里：它单抽（resolveDrawCount 对 kind === "video" 返回 lib/settings.js 的
   VIDEO_DRAW_COUNT = 1），不贡献跨抽跨度。 */
const jobCapMatch = /DEFAULT_COMFY_JOB_TIMEOUT_MS\s*=\s*([\d_]+)/.exec(runtimeSrc);
ok("lib/runtime.js exports DEFAULT_COMFY_JOB_TIMEOUT_MS", Boolean(jobCapMatch));
const settingsSrc = fs.readFileSync(path.join(ROOT, "lib", "settings.js"), "utf8");
const countMaxMatch = /export const COUNT_MAX\s*=\s*([\d_]+)/.exec(settingsSrc);
ok("lib/settings.js exports COUNT_MAX（RUN_BAND 的抽数基数从这里现读，不从 lib/outpaint.js 的表单 countMax 推）", Boolean(countMaxMatch));
const JOB_CAP_MS = jobCapMatch ? Number(jobCapMatch[1].replace(/_/g, "")) : 0;
const DRAW_CAP_TOOL_PATH = countMaxMatch ? Number(countMaxMatch[1].replace(/_/g, "")) : 0;
const CLOSING_MARGIN_MS = 120_000; // 收尾余量：回执/SSE 落定与宿主渲染之间
const RUN_BAND = DRAW_CAP_TOOL_PATH * JOB_CAP_MS + CLOSING_MARGIN_MS;
ok(`0.9.4 契约：作业上限 15 分钟 × 工具路 COUNT_MAX=${DRAW_CAP_TOOL_PATH} ⇒ RUN_BAND = ${DRAW_CAP_TOOL_PATH} × ${JOB_CAP_MS} + ${CLOSING_MARGIN_MS} = ${RUN_BAND}（改这里必须连 lib/runtime.js、lib/settings.js 与 docs/0.9.4-exploration.md §B 一起改）`, JOB_CAP_MS === 900_000 && DRAW_CAP_TOOL_PATH === 8 && RUN_BAND === 7_320_000);
/* 自钉：本文件里那行按表单 countMax 推的旧推导（`const MAX_DRAWS` + ` = 4`，0.9.4 I-e 之前）必须消失。
   字面拆成两截写，免得这条 notHas 被自己的 needle 触发。 */
const SELF_SRC = fs.readFileSync(path.join(ROOT, "tests", "gallery_fixture_test.cjs"), "utf8");
ok("0.9.4 I-e：夹具不再从 lib/outpaint.js 的 countMax(4) 推 RUN_BAND（旧推导行必须已删）", !SELF_SRC.includes("const MAX_DRAWS " + "= 4"));
ok("0.9.4 I-e：基数确实来自 lib/settings.js 的 COUNT_MAX（现读，不是抄死的 8）", SELF_SRC.includes("export const COUNT_MAX"));

/* ---- 1. 切片 gallery 纯函数区（自证边界存在，防重构漂移） ---- */
const START = "const GALLERY_WINDOW_BEFORE_MS";
const END = "function ComfyTurnGallery";
const iStart = clientSrc.indexOf(START);
const iEnd = clientSrc.indexOf(END);
ok("slice bounds present", iStart > 0 && iEnd > iStart);
const slice = clientSrc.slice(iStart, iEnd);
const lines = slice.split(/\r?\n/).filter((l) => !/^\s*(\/\/)?\s*\*?\s*/.test(l) || true); // keep as-is; block comments are valid JS
/* t4（需求 11）：这段切片里新添的 liveAssetItems 依赖 live-draw 标记块的 IMAGE_EXT_RE /
   VIDEO_EXT_RE / AUDIO_EXT_RE / fileBaseOf。标记块照样切真代码求值，再作为参数注进来 ——
   两边都不抄副本，重构漂移会直接 anchor not found。 */
const LM_START = clientSrc.indexOf("/* ---- 0.3.0 live-draw helpers");
const LM_END = clientSrc.indexOf("/* ---- /live-draw helpers ---- */");
ok("live-draw marker block bounds present", LM_START > 0 && LM_END > LM_START);
const L = new Function(`${clientSrc.slice(LM_START, LM_END).replace(/\/\*[\s\S]*?\*\//g, "")}
	return { IMAGE_EXT_RE, VIDEO_EXT_RE, AUDIO_EXT_RE, fileBaseOf, fileIconOf, STRIP_TILE_H, STRIP_W_MIN, STRIP_W_MAX, STRIP_FILES_PER_JOB, GALLERY_TILE_H, GALLERY_W_MIN, GALLERY_W_MAX, tileBoxOf, inlineGalleryShownFiles, inlineGalleryRoundFiles, publishInlineGalleryShown, claimInlineGalleryTurn, releaseInlineGalleryTurn, hasInlineGalleryTurn, GALLERY_TOOL_NAMES, ASSET_REVEAL_ROUTE, assetRevealBodyOf, assetRevealFailureNote, assetRevealTransportNote, ASSET_REVEAL_SUCCESS_NOTE, ASSET_REVEAL_SUCCESS_MS, stage2ButtonVisible, STAGE2_BUTTON_TITLE, STAGE2_BUTTON_LABEL, STAGE2_RUN_ROUTE, stage2RunBodyOf, stage2RunFailureNote, stage2RunTransportNote, STAGE2_RUN_BUSY_LABEL, STAGE2_RUN_BUSY_TITLE, STAGE2_RUN_DONE_NOTE, STAGE2_RUN_DONE_MS, assetStageMapOf, assetStageOf, videoThumbSrcOf, VIDEO_THUMB_STYLE, assetRawSrcOf, assetOriginPathOf, assetThumbSrcOf, assetDisplaySrcOf, assetThumbFactsMapOf, assetThumbFactsOf, assetItemWithThumbFacts, thumbDisplayNoteOf, thumbBadgeTitleOf, INLINE_THUMB_PENDING_NOTE };`)();
/* 0.7.0 需求③⑤：那段 builders 标记块也在客户端真源码里、只依赖 h + buttonStyle + 标记块里的纯函数。
   0.8.1 需求1c：这一段里的二采按钮已经删掉（它要 useState 管 busy/提示，纯 builder 装不下），改切
   AssetStage2Button 组件本体那段字节 —— 两边都切真代码，不抄副本。 */
const GB_START = clientSrc.indexOf("/* ---- 0.7.0 gallery-action builders");
const GB_END = clientSrc.indexOf("/* ---- /0.7.0 gallery-action builders ---- */");
ok("gallery-action builders marker block bounds present", GB_START > 0 && GB_END > GB_START);
const buildersSrc = clientSrc.slice(GB_START, GB_END).replace(/\/\*[\s\S]*?\*\//g, "");
ok("0.8.1：builders 段里不再有那份「发一句话进会话」的二采 builder（那条对话路已废）", !buildersSrc.includes("assetStage2Button"));
const fakeH = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) });
/* 二采组件的字节 + 它紧下面那条 builders 标记锚点当收尾边界（锚点挪位 = anchor not found，整套红，
   不会静默切错）。组件本体要 React / window 才能跑，所以留到 renderGalleryTree 里带假 React 求值。 */
const S2_START = clientSrc.indexOf("function AssetStage2Button(");
ok("AssetStage2Button 组件体在客户端真源码里", S2_START > 0);
const S2_END = clientSrc.indexOf("/* ---- 0.7.0 gallery-action builders");
ok("二采组件与它下面那条 builders 锚点顺序对（切片边界自证）", S2_END > S2_START);
const stage2ButtonSrc = clientSrc.slice(S2_START, S2_END);
ok("0.8.1 需求1c：二采组件里没有任何对话通道（零对话回合是它的契约）", !stage2ButtonSrc.includes("sendUser"));
ok("0.8.1：二采组件 POST 那条直跑路由，body 只有 sessionId + 那支视频的 path", stage2ButtonSrc.includes("window.fetch(STAGE2_RUN_ROUTE") && stage2ButtonSrc.includes("stage2RunBodyOf(item, sessionId)"));
ok("0.8.1：请求期间按钮禁用 + 有加载态文案（防双击排两次 GPU 活）", /if \(busy\) return;/.test(stage2ButtonSrc) && stage2ButtonSrc.includes("disabled: busy") && stage2ButtonSrc.includes("busy ? STAGE2_RUN_BUSY_LABEL : STAGE2_BUTTON_LABEL"));
ok("0.8.1：失败把服务端那句中文显示在按钮旁边（不弹窗、不写会话）", stage2ButtonSrc.includes("stage2RunFailureNote(response.status, await stage2ErrorText(response))") && stage2ButtonSrc.includes('role: "status"'));

const make = new Function(
	"IMAGE_EXT_RE",
	"VIDEO_EXT_RE",
	"AUDIO_EXT_RE",
	"fileBaseOf",
	// 0.7.0 需求①：extractComfyTurn 的 retryable 判定改成查 GALLERY_TOOL_NAMES（标记块里那份真集合）
	// ⇒ 这一格必须把集合注进来，否则求值就是 ReferenceError。
	"GALLERY_TOOL_NAMES",
	`"use strict";
	${lines.join("\n")}
	return { GALLERY_WINDOW_BEFORE_MS, GALLERY_WINDOW_AFTER_MS, GALLERY_MAX_ITEMS, GALLERY_FALLBACK_ANCHOR_MS, GALLERY_FALLBACK_BEFORE_MS, ASSET_EXT_SET, GALLERY_SKIP_EXT_SET, assetPathExt, parseSavedPaths, blockText, nodeTimestamp, readTurnId, GALLERY_SIG_UNAVAILABLE, GALLERY_SIG_NO_COMFY, GALLERY_SIG_EMPTY, extractComfyTurn, gallerySignature, readGallerySignature, matchAssetRows, windowAssetRows, liveAssetItems, liveGroupVisible, liveFileSources, liveGroupsOwned, groupAttr, liveGroupsForTurn, LIVE_ANCHOR_BEFORE_MS, LIVE_NO_ANCHOR_SPAN_MS, RECEIPT_MAX_CARDS, receiptTurnMatch, receiptStamp, pickReceipts, receiptImagePaths, mergeAnchorPaths, assetRowIndexOf, onlyAssetItems, retryAssetRows, excludePaths, receiptClock, receiptLine, liveRowsForGroups, liveRowHeading };`,
);
const H = make(L.IMAGE_EXT_RE, L.VIDEO_EXT_RE, L.AUDIO_EXT_RE, L.fileBaseOf, L.GALLERY_TOOL_NAMES);
/* 0.8.6 t6（BUG5 收尾，t6 交付后画廊那一格才接上拖拽闸门）：画廊 <img> 上的
   `...assetDragGuardPropsOf(item, assetDragLimitsBox.value, assetThumbTry)` 是模块级 t6 标记块里的真实现
   （不在 live-draw 块里）⇒ 这里照样切真源码求值，不桩、不抄副本：
   · dragItemTooLarge 从 0.7.1 drag-shrink 块切（t6 闸门的超限判据就是它，拿空函数糊弄等于测不到闸门）；
   · assetThumbSrcOf / assetOriginPathOf / INLINE_THUMB_PENDING_NOTE 从 live-draw 块注入。
   两个锚点都自证存在/顺序，重构挪位会直接 anchor not found 整套红。 */
const T6_START = clientSrc.indexOf("/* ---- 0.8.6 t6 缩略副本共用能力上提");
const T6_END = clientSrc.indexOf("/* ---- /0.8.6 t6 缩略副本共用能力上提");
ok("0.8.6 t6 shared-helper marker block bounds present", T6_START > 0 && T6_END > T6_START);
const DRAG_START = clientSrc.indexOf("/* ---- 0.7.1 需求⑦ drag-shrink helpers");
const DRAG_END = clientSrc.indexOf("/* ---- /0.7.1 需求⑦ drag-shrink helpers");
ok("0.7.1 drag-shrink marker block bounds present（t6 闸门的 dragItemTooLarge 来自这里）", DRAG_START > 0 && DRAG_END > DRAG_START);
const DRAG = new Function(`${clientSrc.slice(DRAG_START, DRAG_END).replace(/\/\*[\s\S]*?\*\//g, "")}
	return { dragItemTooLarge, dragImageLimitBytes, dragImagePixelLimit, dragImageDimensionLimit };`)();
const T6 = new Function(
	"assetThumbSrcOf", "assetOriginPathOf", "dragItemTooLarge", "INLINE_THUMB_PENDING_NOTE", "dragImageLimitBytes", "dragImagePixelLimit", "dragImageDimensionLimit",
	`${clientSrc.slice(T6_START, T6_END).replace(/\/\*[\s\S]*?\*\//g, "")}
	return { assetDragLimitsBox, assetThumbTry, assetBlobCacheMap, assetDragGateOf, assetDragGuardPropsOf, assetDragActionGateOf, ASSET_OVERSIZE_NOTE, ASSET_DRAG_MEASURING_NOTE, assetOversizeNoticeBox, assetOversizeNoticeOf };`,
)(L.assetThumbSrcOf, L.assetOriginPathOf, DRAG.dragItemTooLarge, L.INLINE_THUMB_PENDING_NOTE, DRAG.dragImageLimitBytes, DRAG.dragImagePixelLimit, DRAG.dragImageDimensionLimit);

/* ---- 2. 常量基线 ---- */
/* 0.9.4 I-c（t4）逐条口径（窗口 → 锚 → 旧值 → 新值 → 为什么）写在 client/index.js 那两段注释里：
   - GALLERY_WINDOW_BEFORE_MS：锚 = 回合内 comfy 节点自己的时间戳，下界余量。旧 2000 → 新 2000【不动】：
     回合是串行的，上一回合的文件必然早于本回合节点时间，放宽下界才是真串轮。
   - GALLERY_WINDOW_AFTER_MS：同一条带的上界。旧 10_000 → 新 RUN_BAND：10s 编码的是「文件几秒内落盘」，
     15 分钟作业落在节点时间之后一整个作业上限，旧值对长作业【完全捞不到】。
   - GALLERY_FALLBACK_ANCHOR_MS：无真锚时锚点 = now−60s。旧 60_000 → 新 60_000【不动】：把锚挪到 now 正是
     这条兜底要避免的「把早几回合的产物扫进本轮」；§B 第 7 行那个「最近 50 秒」空洞由上界抬宽盖掉。
   - GALLERY_FALLBACK_BEFORE_MS：同一条锚的下界。旧 5×60_000 → 新 RUN_BAND：兜底带要够长才追得上长作业
     在 strip 挂载之前就已经落盘的那几张。 */
eq("window before ms（0.9.4 I-c：不动，放宽下界＝串轮）", H.GALLERY_WINDOW_BEFORE_MS, 2000);
eq("window after ms（0.9.4 I-c：10000 → RUN_BAND）", H.GALLERY_WINDOW_AFTER_MS, RUN_BAND);
eq("max items cap（计数闸，与时长无关 ⇒ 不动）", H.GALLERY_MAX_ITEMS, 16);
eq("fallback anchor ms（0.9.4 I-c：锚故意不动，挪锚会重新打开串轮的口子）", H.GALLERY_FALLBACK_ANCHOR_MS, 60_000);
eq("fallback before ms（0.9.4 I-c：5 分钟 → RUN_BAND）", H.GALLERY_FALLBACK_BEFORE_MS, RUN_BAND);
eq("0.9.4 I-c：三条按作业时长放宽的窗同源（AFTER / FALLBACK_BEFORE 都 = RUN_BAND）", [H.GALLERY_WINDOW_AFTER_MS, H.GALLERY_FALLBACK_BEFORE_MS], [RUN_BAND, RUN_BAND]);

/* 0.9.4 I-c：长作业可见性复算（用【现值】跑，不是只钉数字）。
   ① 真锚 + 15 分钟后落盘：旧 +10s 的网里它根本进不来。
   ② 无真锚兜底：锚 = now−60s，14 分钟前落盘的文件必须在带内（旧 5 分钟前界把它剪掉）。
   ③ §B 第 7 行那个「最近 50 秒」空洞：now−30s 落盘的文件在带内（旧上界 = now−50s ⇒ 它在带外）。
   0.9.4 I-e（R-c）加两行【工具路满 8 抽】的最坏落盘：真锚后 120 分钟、无锚带里 120 分钟 —— 旧的 4 抽
   档（62 分钟）会把这两行剪掉，那正是 comfy_generate/edit 选 5–8 抽时「早几抽看不见」的复现形状。 */
const BAND_T0 = 1_737_000_000_000;
const bandRow = (offsetMs, p) => ({ mtime: BAND_T0 + offsetMs, path: p, name: p, kind: "image" });
eq("0.9.4 I-c：真锚 + 15 分钟后落盘进网（旧 +10s 捞不到）；0.9.4 I-e：真锚后满 8 抽（120 分钟）也在网内；上界边界落在 RUN_BAND（±1s 精确）", H.windowAssetRows([bandRow(15 * 60_000, "a/late.png"), bandRow(DRAW_CAP_TOOL_PATH * JOB_CAP_MS, "a/late-8draw.png"), bandRow(RUN_BAND - 1_000, "a/at-edge.png"), bandRow(RUN_BAND + 1_000, "a/too-late.png")], BAND_T0, H.GALLERY_WINDOW_BEFORE_MS, H.GALLERY_WINDOW_AFTER_MS).map((r) => r.path), ["a/late.png", "a/late-8draw.png", "a/at-edge.png"]);
{
	const fallbackAnchor = BAND_T0 - 60_000;
	const fbRows = [
		bandRow(-60_000 - (RUN_BAND - 1_000), "a/fb-in.png"), // 带内下边界（RUN_BAND−1s）
		bandRow(-60_000 - (RUN_BAND + 1_000), "a/fb-out.png"), // 刚过下界 ⇒ 出局
		bandRow(-14 * 60_000, "a/fb-14min.png"), // 旧 5 分钟前界会剪掉它
		bandRow(-60_000 - (DRAW_CAP_TOOL_PATH * JOB_CAP_MS), "a/fb-8draw.png"), // 0.9.4 I-e：满 8 抽最坏落盘（120 分钟）
		bandRow(-30_000, "a/fb-30s.png"), // §B 第 7 行的 50 秒空洞
	];
	eq("0.9.4 I-c：无真锚兜底带 = [now−60s−RUN_BAND, now−60s+RUN_BAND]，14 分钟前与 30 秒前都在带内、RUN_BAND+1s 出局；0.9.4 I-e：满 8 抽的 120 分钟落盘同样在带内（旧 4 抽档会剪掉它）",
		H.windowAssetRows(fbRows, fallbackAnchor, H.GALLERY_FALLBACK_BEFORE_MS, H.GALLERY_WINDOW_AFTER_MS).map((r) => r.path),
		["a/fb-in.png", "a/fb-14min.png", "a/fb-8draw.png", "a/fb-30s.png"]);
}

/* ---- 3. ASSET_EXT_SET 镜像 lib/assets.js ---- */
const mapBody = assetsSrc.slice(assetsSrc.indexOf("ASSET_KIND_BY_EXT"), assetsSrc.indexOf("]]"));
const extFromMap = [...mapBody.matchAll(/"(\.[a-z0-9]+)"/g)].map((m) => m[1]);
const mirrorOk = extFromMap.every((ext) => H.ASSET_EXT_SET.has(ext)) && [...H.ASSET_EXT_SET].every((ext) => extFromMap.includes(ext));
ok("ASSET_EXT_SET mirrors ASSET_KIND_BY_EXT", mirrorOk);
ok("skip set covers .latent/.json", H.GALLERY_SKIP_EXT_SET.has(".latent") && H.GALLERY_SKIP_EXT_SET.has(".json"));

/* ---- 4. parseSavedPaths ---- */
const REC1 = 'comfy_generate "qwen2.1" finished. Saved: C:\\out\\a.png, C:\\out\\b.png';
eq("basic two paths", H.parseSavedPaths(REC1), ["C:\\out\\a.png", "C:\\out\\b.png"]);

// 多条回执取最后一条
eq("last receipt wins", H.parseSavedPaths(REC1 + "\n" + 'comfy_edit "qwen2.1-edit" finished. Saved: C:\\out\\c.png'), ["C:\\out\\c.png"]);

// 历史污染：tally 散文同行 → 只留合法路径，散文成幻影即断
const tallyPolluted = 'comfy_generate finished. Saved: C:\\out\\a.png, C:\\out\\b.png, 4 draws attempted (3 succeeded, 1 failed). 产物已由插件自动交付进对话。';
eq("tally prose pollution cut", H.parseSavedPaths(tallyPolluted), ["C:\\out\\a.png", "C:\\out\\b.png"]);

// zh note 同行（服务端现保证次行，但客户端必须免疫同行回归）
const zhPolluted = 'comfy_generate finished. Saved: C:\\out\\a.png zh-passthrough: entry "qwen2.1"=on — keep user Chinese prompt text verbatim this call';
eq("zh note same-line cut", H.parseSavedPaths(zhPolluted), ["C:\\out\\a.png"]);

// skill 注记同行
const skillPolluted = 'comfy_generate finished. Saved: C:\\out\\a.png, workflow skill: use negative "blurry" for this entry';
eq("skill note same-line cut", H.parseSavedPaths(skillPolluted), ["C:\\out\\a.png"]);

// Comfy 错误文本劫持：错误里出现裸 Saved:，真回执在其后用 finished. 锚
const hijack = 'Error from node: Saved: not a real path here\ncomfy_generate finished. Saved: C:\\out\\real.png';
eq("finished. anchor beats bare Saved hijack", H.parseSavedPaths(hijack), ["C:\\out\\real.png"]);

// 无 finished. 前缀时 legacy 裸 Saved: 回退锚仍可用（旧宿主文本形态）
eq("legacy bare-Saved fallback", H.parseSavedPaths('old receipt Saved: C:\\out\\old.png'), ["C:\\out\\old.png"]);

// 视频回执里的 sidecar 跳过（.latent/.json 中间出现不断链）
const videoReceipt = 'comfy_video finished. Saved: C:\\out\\clip.mp4, C:\\out\\clip.latent, C:\\out\\clip.json, C:\\out\\clip.wav';
eq("sidecar skipped not end", H.parseSavedPaths(videoReceipt), ["C:\\out\\clip.mp4", "C:\\out\\clip.wav"]);

// 含空格路径完整保留（C:\Users\Some Name\…）
const spaced = 'comfy_generate finished. Saved: C:\\Users\\Some Name\\.dsh\\a.png, C:\\out\\b.png';
eq("space path intact", H.parseSavedPaths(spaced), ["C:\\Users\\Some Name\\.dsh\\a.png", "C:\\out\\b.png"]);

// 去重
eq("dedup", H.parseSavedPaths('x finished. Saved: C:\\out\\a.png, C:\\out\\a.png'), ["C:\\out\\a.png"]);

// 无分隔符 token（散文）→ 断在第一个
eq("prose token without separator ends list", H.parseSavedPaths('x finished. Saved: nothing here'), []);

// 非字符串/空
eq("non-string -> []", H.parseSavedPaths(null), []);
eq("empty -> []", H.parseSavedPaths(""), []);

// Seeds: 行存在不影响 Saved: 解析（0.3.0 回执第 2 行是 Seeds）
const withSeeds = 'comfy_generate finished. Saved: C:\\out\\a.png, C:\\out\\b.png\nSeeds: 11, 12\n4 draws attempted. 产物已由插件自动交付进对话。';
eq("Seeds line does not disturb Saved", H.parseSavedPaths(withSeeds), ["C:\\out\\a.png", "C:\\out\\b.png"]);

/* ---- 5. blockText ---- */
eq("blockText string", H.blockText("hello"), "hello");
eq("blockText multi-key join", H.blockText({ output: "one", text: "two" }), "one\ntwo");
eq("blockText array parts", H.blockText({ content: ["p", { text: "q" }] }), "p\nq");
eq("blockText non-object", H.blockText(42), "");

/* ---- 6. readTurnId ---- */
eq("TurnLocation", H.readTurnId({ turn: 7, seq: 0 }), 7);
eq("bare number", H.readTurnId(3), 3);
eq("NaN turn null", H.readTurnId({ turn: NaN }), null);
eq("string turn null", H.readTurnId({ turn: "7" }), null);
eq("undefined null", H.readTurnId(undefined), null);

/* ---- 7. extractComfyTurn ---- */
const receiptNode = {
	kind: "tool-call",
	data: {
		root: { kind: "tool-result", name: "comfy_generate", content: REC1, time: 1000 },
	},
};
const blocksNode = {
	kind: "assistant",
	data: {
		blocks: [{ name: "comfy_edit", call: { name: "comfy_edit" }, content: REC1, callTime: 2000 }],
	},
};
const otherTurnNode = { kind: "assistant", data: { blocks: [{ type: "text", text: "no tool here" }] } };
/* t23（F-34）：turn 6 是 turn 7 的【前一回合】，只带一条 900ms 的时间戳 —— 验 prevTime 真的从
   timeline.turnOrder 的前一项取，而不是拿本轮时间减一个固定余量。 */
const prevTurnNode = { kind: "assistant", data: { blocks: [{ type: "text", text: "上一回合的话", callTime: 900 }] } };
const snapshot = {
	nodes: {
		get: (key) => ({ n7: receiptNode, n7b: blocksNode, n8: otherTurnNode, n6: prevTurnNode, n7plain: { kind: "user", data: { turn: 7 } } })[key],
	},
	locations: { getTurn: (id) => (id === 7 ? ["n7", "n7b", "n7plain"] : id === 8 ? ["n8"] : id === 6 ? ["n6"] : []) },
	timeline: { turnOrder: [5, 6, 7, 8] },
};
const f7 = H.extractComfyTurn(snapshot, 7);
ok("t7 facts", f7 !== null && f7.comfy === true);
eq("t7 paths dedup union", f7.paths, ["C:\\out\\a.png", "C:\\out\\b.png"]);
eq("t7 hasResult", f7.hasResult, true);
eq("t7 max time", f7.time, 2000);
eq("t7 lastTurn false", f7.lastTurn, false);
/* t23（F-34）：prevTime 取的是【前一回合】节点里最晚的时间戳（timeline.turnOrder 的前一项），
   不是「本轮时间减一个固定余量」。turn 7 的前一项是 turn 6（只有那条 900ms）。 */
eq("t7 prevTime = 前一回合（turn 6）最晚时间戳", f7.prevTime, 900);
const f8 = H.extractComfyTurn(snapshot, 8);
ok("t8 no comfy (cross-turn isolation)", f8 !== null && f8.comfy === false && f8.paths.length === 0);
eq("t8 prevTime = 前一回合（turn 7）里最晚的那条（root.time 1000 与 callTime 2000 取 max）", f8.prevTime, 2000);
const f9 = H.extractComfyTurn(snapshot, 9);
ok("t9 empty keys -> comfy false, lastTurn false", f9 !== null && f9.comfy === false && f9.lastTurn === false);
eq("t9 不在 turnOrder 里 → 没有前一项可取 → prevTime null（宁缺不猜）", f9.prevTime, null);
const noStore = H.extractComfyTurn({ nodes: new Map() }, 7);
ok("Map-shaped nodes -> null (host store is a class, duck-type .get only if callable)", noStore === null);
ok("bad snapshot -> null", H.extractComfyTurn(null, 7) === null);
ok("bad turnId -> null", H.extractComfyTurn(snapshot, "7") === null);
ok("no locations -> null", H.extractComfyTurn({ nodes: snapshot.nodes }, 7) === null);
ok("getTurn non-array -> null", H.extractComfyTurn({ nodes: snapshot.nodes, locations: { getTurn: () => "n7" } }, 7) === null);
// visible-but-pathless = 跑过但没存东西：hasResult true, paths []（画廊不出，也不启用时间窗）
const failedRun = {
	nodes: { get: () => ({ kind: "tool-call", data: { root: { kind: "tool-result", name: "comfy_generate", content: "generation failed: node error", isError: false } } }) },
	locations: { getTurn: () => ["x"] },
	timeline: { turnOrder: [1] },
};
const fF = H.extractComfyTurn(failedRun, 1);
ok("failed run hasResult true paths [] lastTurn true", fF.comfy === true && fF.hasResult === true && fF.paths.length === 0 && fF.lastTurn === true);
eq("first turn (turnOrder [1]) → 没有前一项 → prevTime null", fF.prevTime, null);

/* ---- 8. 签名编码往返 ---- */
eq("sig unavailable", H.gallerySignature(null), "u");
eq("sig no comfy", H.gallerySignature({ comfy: false, paths: [], hasResult: false, time: null, lastTurn: false }), "n");
eq("sig empty (hasResult no paths)", H.gallerySignature({ comfy: true, paths: [], hasResult: true, time: 5, lastTurn: false }), "e");
const sig = H.gallerySignature(f7);
ok("sig y-prefixed", sig.startsWith("y|"));
const back = H.readGallerySignature(sig);
eq("roundtrip paths", back.paths, f7.paths);
eq("roundtrip time", back.time, f7.time);
eq("roundtrip hasResult", back.hasResult, true);
eq("roundtrip lastTurn", back.lastTurn, false);
/* t23（F-34）：签名多了 prevTime 一段，段数就是协议。原来那条「路径里带 | 会退化」的样本是五段串，
   六段协议下它反而能解析了 —— 意图一字没改，所以样本按新协议补一段（变成七段），照旧必须退化。
   签名是每轮现算的（subscribeChat 的 selector 里），从来不落盘、不跨版本存活，所以没有「旧串」要兼容；
   真会撞上的只有【路径里带 |】这一条：段数超标 → 整块当读不到（宁缺不猜）。 */
eq("pipe in path degrades", H.readGallerySignature("y|5|0|1|-1|a|b.png").paths, []);
eq("pipe in path degrades comfy", H.readGallerySignature("y|5|0|1|-1|a|b.png").comfy, false);
eq("段数刚好但 prevTime 槽位脏 → 只丢那一个字段（解码容错，不整块崩、也不猜时间）", [H.readGallerySignature("y|5|0|1|a|b.png").comfy, H.readGallerySignature("y|5|0|1|a|b.png").prevTime, H.readGallerySignature("y|5|0|1|a|b.png").paths], [true, null, ["b.png"]]);
eq("sig 段序钉死", H.gallerySignature({ comfy: true, paths: ["/a.png"], hasResult: true, time: 5, prevTime: 4, lastTurn: true }), "y|5|1|1|4|/a.png");
eq("prevTime 缺值编码成 -1，解码回 null", H.readGallerySignature(H.gallerySignature({ comfy: true, paths: ["/a.png"], hasResult: true, time: 5, lastTurn: true })).prevTime, null);
eq("roundtrip prevTime", back.prevTime, f7.prevTime);
eq("non-y sig decodes empty", H.readGallerySignature("n").comfy, false);

/* ---- 9. matchAssetRows ---- */
// 真机通道：GET /comfyui/assets 行 path 与回执 Saved: 同为绝对路径 → 精确命中(按行序)。
// 兜底通道：回执比行短(相对形态)或分隔符不同 → 反斜杠归一后缀命中。
const rows = [
	{ path: "C:/out/a.png", kind: "image" },
	{ path: "C:/out/b.png", kind: "image" },
	{ path: "C:/out/zz.png", kind: "image" },
	{ path: null },
];
eq("exact hits follow row order", H.matchAssetRows(["C:/out/b.png", "C:/out/zz.png"], rows).map((r) => r.path), ["C:/out/b.png", "C:/out/zz.png"]);
eq("separator-mismatch suffix hit", H.matchAssetRows(["C:\\out\\a.png"], rows).map((r) => r.path), ["C:/out/a.png"]);
eq("relative saved suffix hit", H.matchAssetRows(["out\\b.png"], rows).map((r) => r.path), ["C:/out/b.png"]);
eq("no match -> []", H.matchAssetRows(["C:\\nowhere.png"], rows).length, 0);
eq("dedup identical saved path -> one row", H.matchAssetRows(["C:/out/a.png", "C:/out/a.png"], rows).length, 1);
// 已知行为(非缺陷): 两条不同写法的 Saved:(真机回执不会同时出现)会各自命中同一行 → 两行。钉住现状防误改。
eq("two spellings of same file = two rows (pinned current behavior)", H.matchAssetRows(["C:/out/a.png", "C:\\out\\a.png"], rows).length, 2);

/* ---- 10. windowAssetRows 闭区间 ---- */
const t0 = 1_000_000;
const win = H.windowAssetRows(
	[
		{ path: "in1", mtime: t0 - 2000 },
		{ path: "in2", mtime: t0 + 10000 },
		{ path: "early", mtime: t0 - 2001 },
		{ path: "late", mtime: t0 + 10001 },
		{ path: "nomtime" },
	],
	t0,
	2000,
	10000,
);
eq("inclusive band", win.map((r) => r.path), ["in1", "in2"]);
eq("bad anchor -> []", H.windowAssetRows([{ path: "a", mtime: t0 }], NaN, 2000, 10000).length, 0);

/* ---- 11. 注册块与组件用 cap 的源码断言 ---- */
ok("gallery registered turnTail order 70", clientSrc.includes('{ name: "conversation.chat.turnTail", id: "comfyui.gallery", order: 70'));
ok("retry registered turnTail order 80", clientSrc.includes('{ name: "conversation.chat.turnTail", id: "comfyui.retry", order: 80'));
ok("component caps rows by GALLERY_MAX_ITEMS", /slice\(0,\s*GALLERY_MAX_ITEMS\)/.test(clientSrc));
ok("fallback band used only for lastTurn & no receipt (guard text)", /facts\.lastTurn/.test(clientSrc) && /GALLERY_FALLBACK_BEFORE_MS/.test(clientSrc));
ok("session fetch route present", clientSrc.includes("/comfyui/assets?scope=session&sessionId="));
ok("raw thumbnail route present", clientSrc.includes("/comfyui/assets/raw?path="));

/* ---- 12. t4 需求 11：按分辨率窗格 + dialog 位置的「实时」分组 + 共用灯箱 ---- */
eq("gallery tile base height 132", L.GALLERY_TILE_H, 132);
eq("gallery tile min width 80", L.GALLERY_W_MIN, 80);
eq("gallery tile max width 320", L.GALLERY_W_MAX, 320);
eq("strip tile base height 96 (对照)", L.STRIP_TILE_H, 96);
eq("16:9 → 235px 宽", L.tileBoxOf(1600, 900, 132, 80, 320).width, "235px");
eq("9:16 → clamp 到 80px", L.tileBoxOf(900, 1600, 132, 80, 320).width, "80px");
eq("8:1 全景 → clamp 到 320px", L.tileBoxOf(8000, 1000, 132, 80, 320).width, "320px");
eq("未知尺寸 → 1:1 兜底(132×132)", [L.tileBoxOf(undefined, undefined, 132, 80, 320).width, L.tileBoxOf(undefined, undefined, 132, 80, 320).height], ["132px", "132px"]);
ok("132×132 死正方形常量已删（cardSizePx 绝迹）", !clientSrc.includes("cardSizePx"));

const liveRowsIn = [
	{ key: "k1", workflow: "qwen-image", files: ["C:/out/a.png", "C:/out/song.mp3", "C:/out/note.txt", "C:/out/clip.mp4"] },
	{ key: "k2", workflow: "flux-dev", files: ["C:/out/a.png", "D:/other/b.png", 42] },
];
eq("live group: media only + input order + 重复只留一条", H.liveAssetItems(liveRowsIn, new Set(), 16).map((r) => r.path), ["C:/out/a.png", "C:/out/song.mp3", "C:/out/clip.mp4", "D:/other/b.png"]);
eq("live group: kind 分类", H.liveAssetItems(liveRowsIn, new Set(), 16).map((r) => r.kind), ["image", "audio", "video", "image"]);
eq("live group: name 取文件名", H.liveAssetItems(liveRowsIn, new Set(), 16).map((r) => r.name), ["a.png", "song.mp3", "clip.mp4", "b.png"]);
ok("live group: 每条都标 live 且带 workflow", H.liveAssetItems(liveRowsIn, new Set(), 16).every((r) => r.live === true && r.workflow !== ""));
eq("已归档的同一 path 被排除（只按精确 path 去重）", H.liveAssetItems(liveRowsIn, new Set(["D:/other/b.png"]), 16).map((r) => r.path), ["C:/out/a.png", "C:/out/song.mp3", "C:/out/clip.mp4"]);
eq("跨 artifact 重复 path 只留一条", H.liveAssetItems([{ key: "x", workflow: "", files: ["C:/out/a.png"] }, { key: "y", workflow: "", files: ["C:/out/a.png"] }], new Set(), 16).length, 1);
eq("同名不同路径是两张合法文件（不按 basename 去重）", H.liveAssetItems([{ key: "x", workflow: "", files: ["C:/out/a.png"] }, { key: "y", workflow: "", files: ["D:/other/a.png"] }], new Set(), 16).length, 2);
eq("limit 生效（与 GALLERY_MAX_ITEMS 同通道）", H.liveAssetItems(liveRowsIn, new Set(), 2).map((r) => r.path), ["C:/out/a.png", "C:/out/song.mp3"]);
eq("非媒体文件不出卡（strip 里本来就是文字 chip）", H.liveAssetItems([{ key: "k", workflow: "", files: ["C:/out/note.txt", "C:/out/x.json"] }], new Set(), 16).length, 0);
eq("脏输入 -> []", H.liveAssetItems(null, new Set(), 16).length, 0);

/* t10 F-01（high）：实时分组必须按回合限定。live store 是【会话全域 + 产物带时间窗（0.9.4 I-c 起 25min，之前 10min）】而不是回合级，
   宿主对每一回合都挂一个 turnTail occurrence，所以「非最新回合」也出实时组 = 旧回合尾巴挂上这一轮
   的图，而那块 title 写的是「本回合生成的 ComfyUI 产物」。这几条会在回归时真的红：判断本身是纯函数
   （下面），取值处必须用 facts.lastTurn（下面 §12 的接线断言）。 */
eq("F-01: dialog + 最后一回合 → 出实时组", H.liveGroupVisible("dialog", true), true);
eq("F-01: dialog + 不是最后一回合 → 绝不出实时组（关键回归点）", H.liveGroupVisible("dialog", false), false);
eq("F-01: strip 位置任何时候都不出实时组", [H.liveGroupVisible("strip", true), H.liveGroupVisible("strip", false)], [false, false]);
eq("F-01: lastTurn 缺值/脏值不开（只有字面量 true 才算）", [H.liveGroupVisible("dialog", undefined), H.liveGroupVisible("dialog", "1"), H.liveGroupVisible("dialog", 1)], [false, false, false]);
eq("F-01: 位置脏值/大写也按 strip 处理（与服务端 resolver 同语义）", [H.liveGroupVisible("DIALOG", true), H.liveGroupVisible(undefined, true), H.liveGroupVisible("", true)], [false, false, false]);
/* 0.5.0 t4 第四实参 inlineTurn —— 这一回合自己那一格内联画廊已经在会话流里画出来了（渲染器挂载时
   认领那一回合）。真就把回合尾的未归档实时行收起：同一批图不该在一屏里出现两次，而内联那一格比这里
   快、比这里准。缺省/undefined/false 一律保持 0.4.x 语义（上面那 12 条就是这个缺省态的真值表）。 */
eq("0.5.0：内联画廊已认领这一回合 → 回合尾不再出实时行（即便 dialog + 最新回合）", [H.liveGroupVisible("dialog", true, true, true), H.liveGroupVisible("dialog", false, false, true)], [false, false]);
eq("0.5.0：inlineTurn=false / 缺省 → 与 0.4.x 一字不差（回退路完整）", [H.liveGroupVisible("dialog", true, true, false), H.liveGroupVisible("dialog", false, false, false), H.liveGroupVisible("dialog", true)], [true, true, true]);
eq("0.5.0：inlineTurn 脏值不等于字面量 true 就不收起（跟 lastTurn/hasResult 同一套严格判定）", [H.liveGroupVisible("dialog", true, true, undefined), H.liveGroupVisible("dialog", true, true, "true"), H.liveGroupVisible("dialog", true, true, 1)], [true, true, true]);

// 0.7.0 需求⑤：签名多了 sendUser（画廊要能把「二采」那句话发进会话）⇒ 锚点收成前缀，
// 以后再加参数不会让这条锚点失效（anchor not found 会让整个套件红）。
const gStart = clientSrc.indexOf("function ComfyTurnGallery(");
const gEnd = clientSrc.indexOf("function ComfySettings(");
ok("gallery component bounds present", gStart > 0 && gEnd > gStart);
const galleryCode = clientSrc.slice(gStart, gEnd);
ok("live group 只从共享实时 store 取（不另开 SSE）", galleryCode.includes("useLiveSnapshot(sessionId)") && !galleryCode.includes("EventSource"));
ok("t2-A: 画廊订阅时把本会话报给 store（跨会话的「临时」图才有依据挡掉）", galleryCode.includes("const live = useLiveSnapshot(sessionId);"));
/* t18 第 5 条改写了取值链：原来这条是「实时组走 liveAssetItems(live.artifacts, …)」的存在性断言，
   而 artifacts 只在 job 到 done 时才产生 ⇒ 生成过程中恒空（用户症状「生成过程中看不到，回合结束才
   出现」）。按需求翻成正向断言【两个来源都进组】+ 反向禁掉只看 artifacts 的旧写法，语义没降级。 */
ok("t18：实时组来源 = live.jobs ∪ live.artifacts（生成中的文件也进组）", galleryCode.includes("liveFileSources(live.jobs, live.artifacts)"));
ok("t18：实时组先过回合过滤再按组分格（t24 起条目由 liveRowsForGroups 分行，不再摊平；0.5.0 r49 起工具组与重抽组分开取）", galleryCode.includes("liveGroupsForTurn(") && galleryCode.includes("liveRowsForGroups(toolLiveGroups,"));
ok("t18：只看 artifacts 的旧写法绝迹（那样生成中恒空）", !/liveAssetItems\(\s*live\.artifacts\s*,/.test(galleryCode));
/* t10 F-01 接线：取值必须过 liveGroupVisible(位置, facts.lastTurn, facts.hasResult)。把调用点改回
   「只看位置」，这两条都会红（正向要整串三参数调用，反向禁掉旧写法）。
   t24 F-40：第三个入参就是 hasResult —— 本轮还没有 tool-result 即「正在生成」，那时宿主 turnOrder
   还没登记这一回合、lastTurn 为假，只有这一参数能让首轮生图的实时行出现。删掉它这条会红。 */
ok("F-01/F-40 接线：dialog + (最新回合 || 本轮无 tool-result) 才取实时条目", galleryCode.includes("liveGroupVisible(galleryPos, facts.lastTurn, facts.hasResult, inlineTurn)"));
ok("F-01 接线：旧写法（只看 galleryPos 就取实时条目）绝迹", !/galleryPos === "dialog" \? liveAssetItems/.test(galleryCode));
ok("F-01：lastTurn 由 extractComfyTurn 算出并解码回来（不是新造的字段）", /lastTurn:\s*turnOrder === null \? false : turnOrder\[turnOrder\.length - 1\] === turnId/.test(clientSrc) && /lastTurn: parts\[2\] === "1"/.test(clientSrc));
/* t24 F-39 结构变更：实时条目不再和已交付条目挤在同一条 flex 行里（真机症状是重抽的新一批图
   挂到上一回合图片行末尾）。现在的顺序是「交付行在前、实时行按组各一行在后」，两条都必须存在。 */
ok("交付行在前、实时行在后（实时条目不再是交付行的兄弟节点）", galleryCode.indexOf('{ key: "delivered"') > 0 && galleryCode.indexOf('{ key: "delivered"') < galleryCode.indexOf("...liveRows.map(liveRowBlock)"));
ok("实时行由 liveRowBlock 渲染，标题走 liveRowHeading、数字取本行 items.length（不是整组计数）", galleryCode.includes("...liveRows.map(liveRowBlock)") && /liveRowHeading\(row\)/.test(galleryCode) && /\$\{liveRowHeading\(row\)\}（\$\{row\.items\.length\}）/.test(galleryCode));
ok("实时卡片带「临时」角标（图卡与媒体卡各一处）", (galleryCode.match(/"临时"/g) || []).length >= 2);
/* t18 第 3 条：原来这条钉的是 tileBoxOf(item.width, item.height, …) 那一串字面量；实时条目压根不带
   width/height（liveAssetItems 只给 path/name/kind/workflow），所以恒定 1:1。现在改成【先查已测到的
   尺寸、再退回 item 自带尺寸】，仍是同一个 tileBoxOf 通道 —— 断言只是换了形状，没降级。 */
ok("卡片宽度按分辨率走 tileBoxOf", galleryCode.includes("tileBoxOf(width, height, GALLERY_TILE_H, GALLERY_W_MIN, GALLERY_W_MAX)"));
ok("t18：实时窗格按图源比例出块 —— 卡片 onLoad 记下 naturalWidth/Height（跟 strip 同一套路）", galleryCode.includes("const [liveDims, setLiveDims] = useState({})") && galleryCode.includes("const noteLiveDims = (file, element) => {"));
ok("t18：只有实时条目挂 onLoad，已归档条目走它自己的 width/height（不重复测量）", galleryCode.includes("onLoad: item.live ? (event) => noteLiveDims(item.path, event.currentTarget) : undefined"));
ok("t18：cardBox 先查 liveDims 再退 item.width/height", galleryCode.includes("liveDims[item.path]") && /item\.width/.test(galleryCode) && galleryCode.includes("tileBoxOf(width, height,"));
ok("t18：strip 的 noteDims 仍是原样（两边同一套路，不是各抄一份）", /const noteDims = \(file, element\) => \{/.test(clientSrc) && [...clientSrc.matchAll(/const noteLiveDims = /g)].length === 1);
ok("容器仍 flex-wrap（多行流动，顺序不变）", galleryCode.includes('flexWrap: "wrap"'));
ok("画廊灯箱走共用 assetLightbox", galleryCode.includes("assetLightbox(open"));
ok("画廊不再自带遮罩层（灯箱只留共用那一处）", !galleryCode.includes("inset: 0"));
eq("assetLightbox 全插件只定义一次", [...clientSrc.matchAll(/const assetLightbox = /g)].length, 1);
ok("strip 窗格点开的也是同一份灯箱", clientSrc.includes("assetLightbox(preview"));

/* ---- 13. t4 需求 11 → 1.0.1 需求⑤：画廊位置【不再是可设置项】，固定 dialog（放进会话流）---- */
/* 0.3.0 t4 引入的两枚 radio（值域 dialog|strip，走 settings 路由持久化）在 1.0.1 整个删掉：
   dialog 那档就是「回合开头会话流里的内联画廊」，strip 那档（输入框上方的进度条窗格）自此不可选。
   旧口径（两枚 radio、两条中文文案、dialog 排第一带「（默认）」、POST body 带 galleryPosition）
   到这里翻面：下面这组钉的是「那组 radio 与它的文案、那次 POST、那枚 local state 都不在源里了」，
   以及「位置恒为 dialog」的真求值（在 §25 用切出来的 store 验）。 */
ok("1.0.1 需求⑤：通用设置里不再有「画廊位置」radio 组", !clientSrc.includes('name: "comfyui-gallery-position"'));
ok("1.0.1 需求⑤：两档位置的中文文案都从源里撤干净（不留半截选项）",
	!clientSrc.includes("放进会话流（回合开头画廊）") && !clientSrc.includes("放进输入框上方（进度条窗格）") && !/\["strip", /.test(clientSrc));
ok("0.5.0：dialog 文案不再自称「回合末尾」（画廊长在回合开头）", !clientSrc.includes("放进对话框（回合末尾画廊）"));
ok("1.0.1 需求⑤：客户端不再往 settings 路由写这个键（POST body 不带 galleryPosition）", !/save\(\{\s*galleryPosition:/.test(clientSrc));
ok("模块级位置 store 可订阅（面板改值 → 两个组件立即换位）", clientSrc.includes("const subscribeGalleryPosition = (listener) => {") && clientSrc.includes("const getGalleryPosition = () =>"));
/* 0.5.0 t16：首帧改从 /comfyui/settings 的信封读（那条带 stored，分得出「存过」与「没存过」）；
   client-config 退成路由不可用时的兜底，那条本身仍按已解析值照单全收。 */
ok("0.5.0 t16 首帧：settings 优先、按 stored 存值灌进模块 store",
	/fetch\("\/comfyui\/settings", \{ cache: "no-store" \}\)/.test(clientSrc) &&
		/setGalleryPosition\(galleryPositionChoice\(payload\.stored \? payload\.stored\.galleryPosition : undefined\)\);/.test(clientSrc));
ok("首帧仍有 client-config 兜底（老宿主 404 时照它，刷新后保持）", /if \(clientConfig && clientConfig\.galleryPosition\) setGalleryPosition\(clientConfig\.galleryPosition\);/.test(clientSrc));
/* 0.5.0 t16：面板读回值走 stored（GET 与 POST 回显各一处），不再读服务端 effective 的缺省
   （lib/settings.js 那条仍回 "strip"，在本刀范围外）。
   1.0.1 需求⑤：面板侧这一读法整个撤掉（设置页没有这一栏，也就不需要把存值回显成 radio 的当前项），
   所以那两处按 stored 的读法【一处都不该再出现】；水合那两行（§上面首帧那组钉）字节未动，但 setter
   已是空操作 —— 见 §25 的真求值。 */
eq("1.0.1 需求⑤：GET 与 POST 回显里都不再按 stored 读 galleryPosition（旧残值不回界面）",
	(clientSrc.match(/payload\.stored && \(payload\.stored\.galleryPosition === "dialog" \|\| payload\.stored\.galleryPosition === "strip"\) \? payload\.stored\.galleryPosition : "dialog"/g) || []).length,
	0);
ok("0.5.0 t16：客户端不再读服务端 effective 的 galleryPosition 缺省", !/payload\.effective\.galleryPosition/.test(clientSrc));
/* 0.8.5 t6：GeneralPanel 新增「ComfyUI 保存副本」。这条钉当前真实形状的两件事：
   ① radio（checkbox）画出来 —— 组件体里 checked: saveCopies === true 的 input 在；
   ② handler 接进去 —— 形参收 changeSaveCopies，调用实参把它与 state.saveCopies 成对传进 GeneralPanel。
   缺一即红；不是只匹配 UI，也不是恒真。 */
ok("radio 与 handler 一起接进 GeneralPanel（不是只画 UI）",
	clientSrc.includes("function GeneralPanel({ state, save, changePosition, changeGalleryPosition, changeSaveCopies }) {") &&
		clientSrc.includes('h("input", { type: "checkbox", checked: saveCopies === true, onChange: (event) => changeSaveCopies(event.target.checked) })') &&
		clientSrc.includes("position, saveCopies, status, source }, save, changePosition, changeSaveCopies"));
/* 1.0.1 需求⑤：GeneralPanel 的【形参表】仍带 changeGalleryPosition —— 那行签名是 panel_zh_order /
   verify-client-settings-io / verify-0.9.5-client-settings 的切片锚，刻意一字未改；但实参侧已经不再
   传它，也不再传 state.galleryPosition（上面那条实参钉就是这条口径）。
   旧的「脏值收敛成 strip」那条判定随 changeGalleryPosition 一起撤掉：认值函数 galleryPositionChoice
   还在（§25 直接求值），但 store 自己不再采纳任何交来的值。 */
ok("1.0.1 需求⑤：changeGalleryPosition 这条「先广播 store 再 POST」的通道已撤", !/const changeGalleryPosition = /.test(clientSrc));

/* ---- 14. t18：实时条目按回合过滤（串轮）+ 在飞文件也进组（生成中就该看见）---- */
/* 两条现场症状：①「生成过程中看不到，回合结束才出现在对话里」—— 服务端只在 job 收尾时把 files 挂上
   并产出 artifact，dialog 那侧原来只读 artifacts 所以恒空；② 实时带是【会话全域 + 25 分钟】（0.9.4 I-c 前是 10 分钟），同一会话
   里上一回合的产物也在里面，会被挂进写着「本回合生成的 ComfyUI 产物」的容器。先把两个纯 helper 的
   行为钉死（这两条回归时真的会红：把 liveFileSources 改回只读 artifacts，第 1 组立刻红；把
   liveGroupsForTurn 摘掉，第 4 组立刻红），再靠 §12 的接线断言保证调用点真的在用它们。 */
const LT0 = Date.now();
/* 0.9.4 I-c（t4）：这两条【拆开裁定】，不再同档（旧钉把两条捆成 [120000, 90000]，见下面两条的新口径）。
   - LIVE_ANCHOR_BEFORE_MS：有真锚时的【下界】余量。旧 120_000 → 新 120_000【不动】。它管的是「节点时间
     与文件落盘时间能差多远」，主路下界另有前一回合收尾时间（F-34，下面 §15）；放宽它只会把上一回合的
     产物挂进本轮，正是 t19 那条 finding 的场景。
   - LIVE_NO_ANCHOR_SPAN_MS：无真锚时「只认最近一批」的跨度。旧 90_000 → 新 RUN_BAND。多抽是【顺序】提交
     （docs/0.9.x-backlog.md:254），无锚时 newest 是已落盘的最新一枚，90s 的跨度会把本回合早落盘的那几抽
     剪掉 —— 这条剪的是回合【内部】的前几抽，跟 #20「画廊只挂 1 轮」是两回事。 */
eq("t18: 常量 —— 锚前余量 120s（0.9.4 I-c：不动，放宽它＝把上一轮挂进本轮）", H.LIVE_ANCHOR_BEFORE_MS, 120000);
eq("t18: 常量 —— 无锚「最近一批」跨度（0.9.4 I-c：90s → RUN_BAND）", H.LIVE_NO_ANCHOR_SPAN_MS, RUN_BAND);
/* 1) 在飞文件进组 */
const inflightGroups = H.liveFileSources([{ name: "j1", state: "running", startedAt: LT0, workflow: "qwen-image-max", files: ["C:/out/a.png"] }], []);
eq("t18: 生成中的 job 一条 artifact 都没有也出组（关键回归点）", inflightGroups.map((g) => [g.workflow, g.running, g.files.length]), [["qwen-image-max", true, 1]]);
eq("t18: 在飞 job 的 when 退回 startedAt（endedAt 还是 0）", inflightGroups[0].when, LT0);
eq("t18: artifact 出组时 running=false、when=endedAt", H.liveFileSources([], [{ workflow: "flux-dev", endedAt: LT0 + 5000, files: ["C:/out/b.png"] }]).map((g) => [g.workflow, g.running, g.when]), [["flux-dev", false, LT0 + 5000]]);
eq("t18: 两个来源按时间倒序合并（新的在前，跟 artifact 带同一套排序）", H.liveFileSources([{ state: "running", startedAt: LT0, files: ["C:/out/a.png"] }], [{ endedAt: LT0 + 5000, files: ["C:/out/b.png"] }]).map((g) => g.when), [LT0 + 5000, LT0]);
eq("t18: done/error/canceled 都算终态 running=false（只有没完的才算在飞）", H.liveFileSources([{ state: "done", endedAt: LT0, workflow: "done", files: ["a.png"] }, { state: "error", endedAt: LT0 + 1, workflow: "error", files: ["b.png"] }, { state: "canceled", endedAt: LT0 + 2, workflow: "canceled", files: ["c.png"] }, { state: "running", startedAt: LT0 + 3, workflow: "running", files: ["d.png"] }], []).map((g) => `${g.workflow}:${g.running}`).sort(), ["canceled:false", "done:false", "error:false", "running:true"]);
eq("t18: job 没有 workflow 字段时退回 label（卡片要报得出是谁产的）", H.liveFileSources([{ state: "running", startedAt: LT0, label: "flux-dev", files: ["a.png"] }], [])[0].workflow, "flux-dev");
eq("t18: 脏输入 -> []（null / 非数组 / files 空）", [H.liveFileSources(null, null).length, H.liveFileSources([{ state: "running", files: [] }], []).length, H.liveFileSources([{ state: "running", files: [42, "", "  "] }], []).length, H.liveFileSources([], [{ files: "not-an-array" }]).length], [0, 0, 0, 0]);
eq("t18: 同一个 path 在 jobs 与 artifacts 里各出现一次 -> 只出一张卡，且留下时间最新那组的 workflow", H.liveAssetItems(H.liveFileSources([{ state: "running", startedAt: LT0, workflow: "qwen-image-max", files: ["C:/out/a.png"] }], [{ workflow: "flux-dev", endedAt: LT0 + 1000, files: ["C:/out/a.png"] }]), new Set(), 16).map((r) => [r.path, r.workflow]), [["C:/out/a.png", "flux-dev"]]);
eq("t18: 实时条目仍带 live 标记（「临时」角标的依据）", H.liveAssetItems(H.liveFileSources([{ state: "running", startedAt: LT0, workflow: "qwen", files: ["C:/out/a.png"] }], []), new Set(), 16).every((r) => r.live === true), true);
/* 2) 按回合时间锚过滤 */
/* 0.9.4 I-c：threeGroups 里 prev-turn 的偏移从 -200000 改成「比 RUN_BAND 更远」（RUN_BAND+100000）。
   旧口径下 −200s 已经越过 90s 的无锚跨度、也越过 120s 的锚前余量，两条退路都能挡掉它；现在无锚跨度是
   RUN_BAND，要让它继续当「上一回合那条」，就得落在 RUN_BAND 之外。−100s 的 just-before 则从「无锚时被挡」
   变成「无锚时保留」—— 这正是这次放宽要的语义（本回合内早落盘的那几抽不该被剪），下面逐条标了旧→新。 */
const threeGroups = [{ workflow: "new", when: LT0 + 5000, running: false, files: ["n.png"] }, { workflow: "just-before", when: LT0 - 100000, running: false, files: ["j.png"] }, { workflow: "prev-turn", when: LT0 - (RUN_BAND + 100000), running: false, files: ["p.png"] }];
eq("t18: 有真锚 —— 锚前 120s 以内留下，上一回合（RUN_BAND+100s）那条挡掉（120s 这条 0.9.4 不动）", H.liveGroupsForTurn(threeGroups, LT0).map((g) => g.workflow), ["new", "just-before"]);
eq("t18: 边界（锚前正好 120s 留、再多 1ms 挡）", H.liveGroupsForTurn([{ when: LT0 - 120000, running: false, files: ["a.png"] }, { when: LT0 - 120001, running: false, files: ["b.png"] }], LT0).map((g) => g.when), [LT0 - 120000]);
eq("t18: running 的组无视锚点留下（时间戳没落地也不该藏掉正在跑的那一轮）", H.liveGroupsForTurn([{ workflow: "run", when: 0, running: true, files: ["r.png"] }, { workflow: "old", when: 0, running: false, files: ["o.png"] }], LT0).map((g) => g.workflow), ["run"]);
eq("t18: 锚脏值（0/null/NaN/字符串）走「只认最近一批」，跨度边界精确（旧：只留最新一枚 / 90s；新：RUN_BAND 以内都留 ⇒ just-before 从被挡变成保留）", [H.liveGroupsForTurn(threeGroups, 0).map((g) => g.workflow), H.liveGroupsForTurn(threeGroups, null).map((g) => g.workflow), H.liveGroupsForTurn(threeGroups, NaN).map((g) => g.workflow), H.liveGroupsForTurn([{ when: LT0, running: false, files: ["a.png"] }, { when: LT0 - RUN_BAND, running: false, files: ["b.png"] }, { when: LT0 - RUN_BAND - 1, running: false, files: ["c.png"] }], "abc").map((g) => g.when)], [["new", "just-before"], ["new", "just-before"], ["new", "just-before"], [LT0, LT0 - RUN_BAND]]);
eq("0.9.4 I-c：无锚时四抽顺序落盘（每抽隔 15 分钟）全留下 —— 旧 90s 跨度只会剩下最后一抽", H.liveGroupsForTurn([{ workflow: "d1", when: LT0 - 3 * 15 * 60_000, running: false, files: ["1.png"] }, { workflow: "d2", when: LT0 - 2 * 15 * 60_000, running: false, files: ["2.png"] }, { workflow: "d3", when: LT0 - 15 * 60_000, running: false, files: ["3.png"] }, { workflow: "d4", when: LT0, running: false, files: ["4.png"] }], 0).map((g) => g.workflow), ["d1", "d2", "d3", "d4"]);
eq("t18: 无锚时没落时间戳的组挡掉（宁可少挂不串轮），running 例外", H.liveGroupsForTurn([{ when: 0, running: false, files: ["x.png"] }, { when: LT0, running: false, files: ["y.png"] }, { when: 0, running: true, files: ["z.png"] }], 0).map((g) => g.files[0]), ["y.png", "z.png"]);
eq("t18: 无锚且全是 0 时间 -> 原样返回（不把条目吞光）", H.liveGroupsForTurn([{ when: 0, running: false, files: ["a.png"] }, { when: 0, running: true, files: ["b.png"] }], 0).length, 2);
eq("t18: 非数组输入 -> []", [H.liveGroupsForTurn(null, LT0).length, H.liveGroupsForTurn(undefined, 0).length], [0, 0]);
/* 3) 整条链的组合回归：上一轮的图不挂进这一轮，而这一轮正在跑的文件当场就挂上 */
eq("t18: 链式 —— 上一轮产物被挡、在飞文件出现在本回合", H.liveAssetItems(H.liveGroupsForTurn(H.liveFileSources([{ state: "running", startedAt: LT0, workflow: "qwen-image-max", files: ["C:/in-flight/1.png"] }], [{ workflow: "old-turn", endedAt: LT0 - 200000, files: ["C:/out/2.png"] }]), LT0), new Set(), 16).map((r) => r.path), ["C:/in-flight/1.png"]);
eq("t18: 链式 —— 已归档的同一路径不会被实时条目重复挂（跟 items 去重照旧）", H.liveAssetItems(H.liveGroupsForTurn(H.liveFileSources([{ state: "running", startedAt: LT0, files: ["C:/out/a.png", "C:/out/b.png"] }], []), LT0), new Set(["C:/out/a.png"]), 16).map((r) => r.path), ["C:/out/b.png"]);

/* ---- 15. t23 F-34：实时组下界改用「前一回合的收尾时间」，不再固定 120s ---- */
/* t19 那条现场场景：间隔 30s 连跑两轮。固定 120s 余量会把上一轮刚落盘的文件挂进本轮那个写着
   「本回合生成的 ComfyUI 产物」的容器。回合是串行的：上一轮的文件落盘必然早于它自己那条 tool-result
   的时间戳（结果文本是跑完才记的），所以 prevTime 当下界时【不留余量】；拿不到 prevTime 才退 120s。
   下面的 LT0 = 本轮那条 tool-result 的时间；PREV = 上一轮的 = LT0-30000；上一轮作业收尾 = LT0-30500。 */
const PREV = LT0 - 30000;
const prevRun = { workflow: "prev-turn", when: LT0 - 30500, running: false, files: ["C:/out/prev.png"] };
const thisRun = { workflow: "this-turn", when: LT0 - 2000, running: false, files: ["C:/out/now.png"] };
eq("F-34: 间隔 30s 连跑两轮 —— 给了 prevTime 就把上一轮挡掉（固定 120s 会放进来）", H.liveGroupsForTurn([thisRun, prevRun], LT0, PREV).map((g) => g.workflow), ["this-turn"]);
eq("F-34: 同一组数据不传 prevTime → 退固定余量，上一轮就被放进来（反证前回合时间真的在起作用）", H.liveGroupsForTurn([thisRun, prevRun], LT0).map((g) => g.workflow), ["this-turn", "prev-turn"]);
eq("F-34: 下界精确落在 prevTime 本身（正好等于留、早 1ms 挡）", H.liveGroupsForTurn([{ when: PREV, running: false, files: ["a.png"] }, { when: PREV - 1, running: false, files: ["b.png"] }], LT0, PREV).map((g) => g.when), [PREV]);
eq("F-34: running 的作业无视下界（在飞这条属于本轮，时间戳可能还没落地）", H.liveGroupsForTurn([{ workflow: "run", when: 0, running: true, files: ["r.png"] }, { workflow: "prev", when: PREV - 100000, running: false, files: ["p.png"] }], LT0, PREV).map((g) => g.workflow), ["run"]);
eq("F-34: prevTime 脏值（null/0/NaN/字符串）退回 120s 余量，那条边界照旧精确", [H.liveGroupsForTurn(threeGroups, LT0, null).map((g) => g.workflow), H.liveGroupsForTurn(threeGroups, LT0, 0).map((g) => g.workflow), H.liveGroupsForTurn(threeGroups, LT0, NaN).map((g) => g.workflow), H.liveGroupsForTurn(threeGroups, LT0, "abc").map((g) => g.workflow), H.liveGroupsForTurn([{ when: LT0 - 120000, running: false, files: ["a.png"] }, { when: LT0 - 120001, running: false, files: ["b.png"] }], LT0, null).map((g) => g.when)], [["new", "just-before"], ["new", "just-before"], ["new", "just-before"], ["new", "just-before"], [LT0 - 120000]]);
eq("F-34: 没有锚时 prevTime 不替代「只认最近一批」那套（两条退路各管各的；0.9.4 I-c 后跨度是 RUN_BAND ⇒ 本回合内 −100s 那条从被挡变成保留，上一轮仍挡）", H.liveGroupsForTurn(threeGroups, 0, LT0 - 1000).map((g) => g.workflow), ["new", "just-before"]);
eq("F-34: 链式 —— 上一轮的产物不挂进本轮，本轮在飞的文件当场挂上", H.liveAssetItems(H.liveGroupsForTurn(H.liveFileSources([{ state: "running", startedAt: LT0, workflow: "qwen", files: ["C:/in/1.png"] }], [{ workflow: "prev-turn", endedAt: LT0 - 30500, files: ["C:/out/2.png"] }]), LT0, PREV), new Set(), 16).map((r) => r.path), ["C:/in/1.png"]);
ok("F-34: 调用点真的把 facts.prevTime 传进去（不是只写好 helper 没用）", /liveGroupsForTurn\(\s*liveGroupsOwned\(liveFileSources\(live\.jobs, live\.artifacts\), sessionId, turnId\),\s*liveAnchor,\s*facts\.prevTime,/.test(galleryCode));
ok("t2-D: 调用点真的把本会话与本轮 turnId 报给归属过滤（不是只写好 helper 没用）", /liveGroupsOwned\(liveFileSources\(live\.jobs, live\.artifacts\), sessionId, turnId\)/.test(galleryCode));

/* ---- 16. t23：插件回执（用户裁决：直跑用回执作证，不伪造工具卡片）---- */
/* 字段形态由服务端定：lib/routes/retry.js 只保留字符串形态的 body.turnId（宿主给的是数字），
   startedAt 是 ISO 串（lib/retry-store.js 用 Date.parse 算耗时）。匹配与排序都得扛住这两种形态。 */
const RC0 = Date.now();
const isoOf = (ms) => new Date(ms).toISOString();
const rc = (over) => Object.assign({ id: "r1", sessionId: "s-1", turnId: "7", mode: "same", tool: "comfy_generate", workflow: "qwen-image-max", kind: "image", count: 3, paths: ["C:/out/1.png", "C:/out/2.png", "C:/out/3.png"], seedUsed: 42, startedAt: isoOf(RC0), endedAt: isoOf(RC0 + 9000), ok: true }, over);
eq("一回合最多 4 张回执卡（别把产物窗格挤没）", H.RECEIPT_MAX_CARDS, 4);
eq("turnId 数字↔字符串都算同一条（宿主数字、服务端只留字符串，两边都得兜）", [H.receiptTurnMatch(rc({}), 7), H.receiptTurnMatch(rc({ turnId: 7 }), "7"), H.receiptTurnMatch(rc({ turnId: 7 }), 7)], [true, true, true]);
eq("两边任一缺 turnId 都不算命中（挂不回回合就干脆不显示）", [H.receiptTurnMatch(rc({ turnId: null }), 7), H.receiptTurnMatch(rc({}), null), H.receiptTurnMatch(rc({ turnId: "" }), ""), H.receiptTurnMatch(null, 7), H.receiptTurnMatch(rc({}), undefined)], [false, false, false, false, false]);
eq("receiptStamp：ISO 串解析、数字直通、脏值 0（脏值不能把排序打乱）", [H.receiptStamp(rc({ startedAt: isoOf(RC0) })) === RC0, H.receiptStamp({ startedAt: RC0 + 5 }), H.receiptStamp({ startedAt: "昨天" }), H.receiptStamp(null)], [true, RC0 + 5, 0, 0]);
const many = [1, 2, 3, 4, 5, 6].map((n) => rc({ id: `r${n}`, startedAt: isoOf(RC0 + n * 1000) }));
eq("服务端倒序给（最近在前），画廊按 startedAt 正序显示（契约）", H.pickReceipts([...many].reverse(), 7, 4).map((r) => r.id), ["r3", "r4", "r5", "r6"]);
eq("超上限留最近那几条、顺序仍正序（不是砍老的再倒回来）", H.pickReceipts(many, 7, 4).every((r, i, arr) => i === 0 || H.receiptStamp(arr[i - 1]) <= H.receiptStamp(r)), true);
eq("别的回合／缺 turnId 的回执一条都不进本回合（串轮正是 F-34 那类）", H.pickReceipts([rc({ turnId: "7" }), rc({ turnId: "8" }), rc({ turnId: null })], 7, 4).map((r) => r.turnId), ["7"]);
eq("pickReceipts 脏输入 -> []（null／非数组／元素非对象）", [H.pickReceipts(null, 7, 4).length, H.pickReceipts("nope", 7, 4).length, H.pickReceipts([null, 3], 7, 4).length], [0, 0, 0]);
eq("receiptImagePaths：只收 ok:true 的 paths，精确去重、顺序保留", H.receiptImagePaths([rc({ id: "a", paths: ["C:/out/1.png", "C:/out/2.png"] }), rc({ id: "b", paths: ["C:/out/2.png", "C:/out/3.png"] })]), ["C:/out/1.png", "C:/out/2.png", "C:/out/3.png"]);
eq("receiptImagePaths：失败回执一条路径都不出（红字卡不配图）", H.receiptImagePaths([rc({ ok: false, error: "boom", paths: ["C:/out/x.png"] })]), []);
eq("receiptImagePaths：脏 paths（非数组／非字符串／空白）跳过", H.receiptImagePaths([rc({ paths: "nope" }), rc({ paths: [null, "", "  ", 42, "C:/ok.png"] })]), ["C:/ok.png"]);
eq("mergeAnchorPaths：回执锚在前、精确去重（matchAssetRows 的 seen 管行不管锚）", H.mergeAnchorPaths(["C:/1.png", "C:/2.png"], ["C:/2.png", "C:/3.png", "C:/1.png"]), ["C:/1.png", "C:/2.png", "C:/3.png"]);
eq("mergeAnchorPaths：脏输入当空数组", [H.mergeAnchorPaths(null, null).length, H.mergeAnchorPaths(undefined, ["x"]).length], [0, 1]);
eq("receiptClock：本地 HH:MM 补零；脏值空串（卡上退化成 --:--，不猜时间）", [H.receiptClock(isoOf(new Date(2026, 0, 5, 9, 7).getTime())), H.receiptClock("garbage"), H.receiptClock(null)], ["09:07", "", ""]);
const rcClock = H.receiptClock(isoOf(RC0));
eq("receiptLine：成功行字段齐全（工作流·张数·时间·seed）", H.receiptLine(rc({})), `重抽 · qwen-image-max · 3 张 · ${rcClock} · seed 42`);
eq("receiptLine：缺 workflow→未知工作流、缺 seed→?、时间脏→--:--（都不许抛，也不能出「重抽 · 重抽」这种复读）", [H.receiptLine(rc({ workflow: null })), H.receiptLine(rc({ seedUsed: null })), H.receiptLine(rc({ startedAt: "x" }))], [`重抽 · 未知工作流 · 3 张 · ${rcClock} · seed 42`, `重抽 · qwen-image-max · 3 张 · ${rcClock} · seed ?`, "重抽 · qwen-image-max · 3 张 · --:-- · seed 42"]);
eq("receiptLine：失败行只说工作流 + 重抽失败（错误详情另起一行红字）", H.receiptLine(rc({ ok: false, workflow: "flux-dev", error: "upscale must be a number 1–4" })), "flux-dev · 重抽失败");
eq("receiptLine：失败行缺 workflow 兜成「重抽」；元素脏（null）也不抛", [H.receiptLine(rc({ ok: false, workflow: null })), H.receiptLine(null)], ["重抽 · 重抽失败", "重抽 · 重抽失败"]);
ok("回执卡文案走 receiptLine、错误行走 error token（不硬编码颜色）", /receiptLine\(receipt\)/.test(galleryCode) && /const receiptErrorStyle = \{[^}]*var\(--dsw-alias-state-error-primary\)/.test(galleryCode));
const rcStart = galleryCode.indexOf("const receiptCard =");
const rcText = rcStart > 0 ? galleryCode.slice(rcStart, galleryCode.indexOf("};", rcStart)) : "";
ok("回执卡取到了（anchor not found 就是重构漂移）", rcStart > 0);
ok("回执卡是信息卡不是按钮：没 onClick、不抢 lightbox", rcText.includes('"div"') && !rcText.includes("onClick") && !rcText.includes("setOpen"));
const rcStyleStart = galleryCode.indexOf("const receiptCardStyle");
const rcStyleText = rcStyleStart === -1 ? "" : galleryCode.slice(rcStyleStart, galleryCode.indexOf("const receiptNameStyle", rcStyleStart));
ok("回执卡宽度跟窗格同一把尺：GALLERY_W_MIN/MAX 模板串（不是裸像素，也不是 nameStyle 那个减 16 的变体）",
	/minWidth: `\$\{GALLERY_W_MIN\}px`/.test(rcStyleText) && /maxWidth: `\$\{GALLERY_W_MAX\}px`/.test(rcStyleText));
ok("组标签写明「插件回执」，不伪装成工具卡片", galleryCode.includes("插件回执（直跑重抽"));

/* ---- 17. t23：回执接线（同一 effect、失败静默、锚点优先、卡在最前）---- */
ok("画廊发 GET /comfyui/receipts?sessionId=…", /\/comfyui\/receipts\?sessionId=/.test(galleryCode));
ok("回执与资产共用一个 effect（同一生命周期，依赖里带上 turnId 与 receiptTick）", /Promise\.all\(\[assetsWork, receiptsWork\]\)/.test(galleryCode) && /\[signature, sessionId, turnId, receiptTick\]/.test(galleryCode));
ok("回执读失败静默降级（catch → null，不连带把资产那侧清掉）", /const receiptsWork =[\s\S]{0,400}\.catch\(\(\) => null\)/.test(galleryCode));
ok("资产读失败照旧清空本回合条目（语义没被回执改动）", /if \(!assetsResult\.ok\) \{[\s\S]{0,120}setItems\(\[\]\)/.test(galleryCode));
ok("回执先按 turnId 过滤再按上限裁（不是把整会话倒挂进这一回合）", /pickReceipts\(receiptPayload && receiptPayload\.receipts, turnId, RECEIPT_MAX_CARDS\)/.test(galleryCode));
ok("锚点优先级：回执 paths 在解析出的 Saved: 之前", /mergeAnchorPaths\(receiptImagePaths\(receiptRows\), facts\.paths\)/.test(galleryCode));
ok("只有锚点全空才启用时间窗兜底（原语义不变，条件改成 anchors）", /if \(matched\.length === 0 && anchors\.length === 0 && facts\.hasResult === false && facts\.lastTurn\)/.test(galleryCode));
ok("t6-A（改写 t23 那条顺序钉子，语义更强）：回执块与重抽组各自成块、都在交付行之前，交付行里只剩 deliveredItems（旧混排写法绝迹）",
	galleryCode.indexOf('key: "receipts"') > 0
		&& galleryCode.indexOf("key: `retry-items-") > 0
		&& galleryCode.indexOf("...receipts.map(receiptCard)") < galleryCode.indexOf("...deliveredItems.map(galleryCard)")
		&& galleryCode.indexOf("...block.items.map((item) => galleryCard(item))") < galleryCode.indexOf("...deliveredItems.map(galleryCard)")
		&& !galleryCode.includes("...items.map(galleryCard)"));
ok("只有回执也能出画廊：直跑不进对话，回执卡就是这一回合唯一的可见证据（t24 起实时计数叫 liveCount；t6-B 把 items 口径换成账本查得到的 knownItems）", /knownItems\.length === 0 && liveCount === 0 && receipts\.length === 0/.test(galleryCode));
ok("t24 F-39：实时条目去重要同时排除已交付条目与本回合回执 receipt.paths（两个来源都在调用点上；t6-B 后第一实参是账本过滤过的 knownItems；0.5.0 r49 工具组走 toolLiveGroups，重抽组另走 retryLiveGroups）", /liveRowsForGroups\(toolLiveGroups,\s*knownItems\.map\(\(item\) => item\.path\),\s*receiptImagePaths\(receipts\)/.test(galleryCode));
ok("t24 F-39：整组计数取自行渲染的格数之和（标题里的 N 就是实际格数）", /liveCount = liveRows\.reduce\(/.test(galleryCode));
ok("直跑落定后补一次 GET：盯实时作业表 busy→空闲拨 receiptTick（不另开长连接）", /comfyBusy\(live\.jobs, sessionId\)/.test(galleryCode) && /setReceiptTick\(\(value\) => value \+ 1\)/.test(galleryCode));
ok("换会话／换回合先把上一张回执清掉（不残留）", /setReceipts\(\(current\) => \(current\.length === 0 \? current : \[\]\)\)/.test(galleryCode));
ok("t21 的直跑请求体把 turnId 送成字符串：服务端只保留字符串形态，数字会落成 null → 回执挂不回回合，画廊白找", /turnId: String\(turnId\)/.test(clientSrc));

/* ---------- 18. t24 F-39/F-40：实时行的分行、去重、小标题与「在飞」判定 ---------- */
// F-40 的根因：宿主只在 turn/end 登记 turnOrder，所以「正在生成的那一回合」lastTurn 为假。
// 只有本轮还没有 tool-result（hasResult === false）能让它显示实时行；已交付的旧回合仍按 lastTurn 收。
eq("F-40 判定表：dialog + (最新回合 || 本轮无 tool-result) 才显示实时行", [
	H.liveGroupVisible("dialog", false, false), // 在飞、且不是 turnOrder 里最新那条 —— 首轮生图正是这种
	H.liveGroupVisible("dialog", true, true), // 最新且已交付
	H.liveGroupVisible("dialog", false, true), // 已交付的旧回合 —— 真机抱怨的就是它的尾巴挂了别人的图
	H.liveGroupVisible("assets", false, false), // 托盘位置由托盘自己渲染，画廊不出实时行
	H.liveGroupVisible("assets", true, true),
], [true, true, false, false, false]);
eq("F-40：脏 hasResult 不算在飞（只有严格 false 才是「本轮还没有 tool-result」）", [
	H.liveGroupVisible("dialog", false, undefined),
	H.liveGroupVisible("dialog", false, null),
	H.liveGroupVisible("dialog", false, 0),
], [false, false, false]);
eq("F-40：第三个入参是可选的 —— t10 那张两参表仍然成立（旧调用没被改坏）", [
	H.liveGroupVisible("dialog", false),
	H.liveGroupVisible("dialog", true),
], [false, true]);
eq("F-40：签名把 hasResult 原样带回（订阅选择器算「在飞」靠的就是第 4 段）", [
	H.readGallerySignature(H.gallerySignature({ comfy: true, paths: ["/a.png"], hasResult: false, time: 5, prevTime: 4, lastTurn: false })).hasResult,
	H.readGallerySignature(H.gallerySignature({ comfy: true, paths: ["/a.png"], hasResult: false, time: 5, prevTime: 4, lastTurn: false })).lastTurn,
], [false, false]);

const liveGroup = (workflow, files, running) => ({ workflow, when: LT0 - 1000, running, files });
const pathsOf = (rows) => rows.flatMap((row) => row.items.map((item) => item.path));
const gAlpha = liveGroup("alpha", ["C:/out/a1.png", "C:/out/a2.png"], true);
const gBeta = liveGroup("beta", ["C:/out/b1.png", "C:/out/b2.png"], false);

eq("F-39：一个作业组一行（不再把所有组摊进上一回合那一行）",
	H.liveRowsForGroups([gAlpha, gBeta], [], [], 10).map((row) => [row.workflow, row.running, row.items.length]),
	[["alpha", true, 2], ["beta", false, 2]]);
eq("F-39①：跨组同一个 path 只出现在一行里（去重集跨行累计）",
	pathsOf(H.liveRowsForGroups([gAlpha, liveGroup("gamma", ["C:/out/a1.png", "C:/out/c1.png"], false)], [], [], 10)).filter((p) => p === "C:/out/a1.png").length,
	1);
eq("F-39②：已交付 items 与本回合回执 receipt.paths 都不进实时行（回执卡自己展示那些缩略图）",
	pathsOf(H.liveRowsForGroups([gAlpha, gBeta], ["C:/out/a1.png"], ["C:/out/b1.png", "C:/out/b2.png"], 10)),
	["C:/out/a2.png"]);
eq("F-39：整组被去重完就不出行 —— 不留一条只有小标题的空行",
	H.liveRowsForGroups([gBeta], [], ["C:/out/b1.png", "C:/out/b2.png"], 10).length,
	0);
eq("F-39：limit 是所有实时行的总格数，按组序分配（不是每组各给一份）",
	H.liveRowsForGroups([gAlpha, gBeta], [], [], 3).map((row) => row.items.length),
	[2, 1]);
eq("F-39：workflow 缺失归一为空串、running 只认严格 true（脏 job 记录不会伪装成在飞）", [
	H.liveRowsForGroups([liveGroup(undefined, ["C:/out/x.png"], true)], [], [], 5)[0].workflow,
	H.liveRowsForGroups([liveGroup("w", ["C:/out/x.png"], "yes")], [], [], 5)[0].running,
], ["", false]);
eq("F-39③：每行有独立小标题 —— 在飞与已落定的措辞不同（这就是「独立成行」的文本锚点）", [
	H.liveRowHeading({ workflow: "qwen2.1", running: true, items: [1] }),
	H.liveRowHeading({ workflow: "qwen2.1", running: false, items: [1] }),
	H.liveRowHeading({ workflow: "", running: true, items: [1] }),
], ["正在生成 · qwen2.1", "本次运行 · 未归档 · qwen2.1", "正在生成"]);
ok("F-39：实时行标题绝不说「重抽」——只有回执卡能声明那是重抽（直跑可能是普通回合的最后一批）",
	[H.liveRowHeading({ workflow: "a", running: true, items: [] }), H.liveRowHeading({ workflow: "a", running: false, items: [] })]
		.every((text) => !text.includes("重抽")));

/* ---------- 19. t26 (F-41)：实时行必须与交付行【并列】，不能嵌回交付行里面 ---------- */
/* t25 复核指出：上面那些行序断言只钉了「谁在前」，把 `...liveRows.map(liveRowBlock)` 塞回交付行
   （h("div", { key: "delivered" … }) 的 children）内部时整套 207 条仍然全绿 —— 用户报过的原始症状
   「重抽产物混进上一轮那一排」于是可以带着绿套件回归。这里补的是【父子关系】本身：按 h(...) 调用的
   括号跨度判定谁是谁的子节点，并拿 items/receipts 这两个【已知应当嵌套】的映射做对照，扫描器一旦
   空转对照那条就先红。另加一条源码闭合序列护栏（同级缩进 + `),` 紧跟 spread），两种写法都钉住。
   生产代码一行没动 —— 这条断言是纯源码结构判定，改的是渲染结构时它才会红。 */
const closeBracketOf = (code, openIdx) => {
	// openIdx 指向 ( [ { 之一；返回与它配对的闭合字符下标。跳过字符串/模板字面量（含 ${} 嵌套）与注释。
	let depth = 0;
	for (let i = openIdx; i < code.length; i += 1) {
		const c = code[i];
		if (c === '"' || c === "'" || c === "`") {
			i = skipLiteralOf(code, i);
			continue;
		}
		if (c === "/" && (code[i + 1] === "/" || code[i + 1] === "*")) {
			if (code[i + 1] === "/") {
				const nl = code.indexOf("\n", i);
				i = nl < 0 ? code.length : nl;
			} else {
				const end = code.indexOf("*/", i + 2);
				i = end < 0 ? code.length : end + 1;
			}
			continue;
		}
		if (c === "(" || c === "[" || c === "{") depth += 1;
		else if (c === ")" || c === "]" || c === "}") {
			depth -= 1;
			if (depth === 0) return i;
		}
	}
	return -1;
};
const skipLiteralOf = (code, i) => {
	// i 指向引号；返回该字面量收尾引号的下标
	const quote = code[i];
	i += 1;
	while (i < code.length) {
		const c = code[i];
		if (c === "\\") {
			i += 2;
			continue;
		}
		if (c === quote) return i;
		if (quote === "`" && c === "$" && code[i + 1] === "{") i = closeBracketOf(code, i + 1);
		i += 1;
	}
	return i;
};
const callOpenOf = (code, needleIdx) => {
	// 找到 needle 之前最近的那个 h( —— 渲染里行首就是裸 `h(`，needle 在它的第二个参数对象里
	const hIdx = code.lastIndexOf("h(", needleIdx);
	if (hIdx < 0) return -1;
	return code.indexOf("(", hIdx);
};
const indentLineAt = (code, idx) => {
	const lineStart = code.lastIndexOf("\n", idx) + 1;
	return /^[ \t]*/.exec(code.slice(lineStart))[0];
};
const depthAt = (code, openIdx, targetIdx) => {
	// 从 openIdx 走到 targetIdx 时的嵌套深度（1 = openIdx 那次调用的直接子级）；-1 = 已在这对括号之外
	let depth = 0;
	for (let i = openIdx; i < targetIdx; i += 1) {
		const c = code[i];
		if (c === '"' || c === "'" || c === "`") {
			i = skipLiteralOf(code, i);
			continue;
		}
		if (c === "/" && (code[i + 1] === "/" || code[i + 1] === "*")) {
			if (code[i + 1] === "/") {
				const nl = code.indexOf("\n", i);
				i = nl < 0 ? code.length : nl;
			} else {
				const end = code.indexOf("*/", i + 2);
				i = end < 0 ? code.length : end + 1;
			}
			continue;
		}
		if (c === "(" || c === "[" || c === "{") depth += 1;
		else if (c === ")" || c === "]" || c === "}") {
			depth -= 1;
			if (depth === 0) return -1;
		}
	}
	return depth;
};
const deliveredKeyIdx = galleryCode.indexOf('{ key: "delivered"');
const receiptKeyIdx = galleryCode.indexOf('{ key: "receipts"');
const retryKeyIdx = galleryCode.indexOf("key: `retry-items-");
const shellStyleIdx = galleryCode.indexOf("style: shellStyle }");
const deliveredOpen = callOpenOf(galleryCode, deliveredKeyIdx);
const deliveredClose = deliveredOpen < 0 ? -1 : closeBracketOf(galleryCode, deliveredOpen);
const receiptOpen = callOpenOf(galleryCode, receiptKeyIdx);
const receiptClose = receiptOpen < 0 ? -1 : closeBracketOf(galleryCode, receiptOpen);
const retryOpen = callOpenOf(galleryCode, retryKeyIdx);
const retryClose = retryOpen < 0 ? -1 : closeBracketOf(galleryCode, retryOpen);
const shellOpen = callOpenOf(galleryCode, shellStyleIdx);
const shellClose = shellOpen < 0 ? -1 : closeBracketOf(galleryCode, shellOpen);
const liveSpreadIdx = galleryCode.indexOf("...liveRows.map(liveRowBlock)");
const itemSpreadIdx = galleryCode.indexOf("...deliveredItems.map(galleryCard)");
const receiptSpreadIdx = galleryCode.indexOf("...receipts.map(receiptCard)");
const retrySpreadIdx = galleryCode.indexOf("...block.items.map((item) => galleryCard(item))");
const liveLineIndent = indentLineAt(galleryCode, liveSpreadIdx);
ok("F-41 自证：切片里全部锚点都在（锚点丢了必须红，不能让结构判定空转）",
	[deliveredKeyIdx, receiptKeyIdx, retryKeyIdx, shellStyleIdx, liveSpreadIdx, itemSpreadIdx, receiptSpreadIdx, retrySpreadIdx, deliveredOpen, deliveredClose, receiptOpen, receiptClose, retryOpen, retryClose, shellOpen, shellClose]
		.every((idx) => typeof idx === "number" && idx > 0));
ok("F-41 结构①：实时行映射【不在】交付行的 children 里（按 h(...) 括号跨度判定，不是只看先后顺序）",
	deliveredClose > deliveredOpen && liveSpreadIdx > 0
		&& (liveSpreadIdx < deliveredOpen || liveSpreadIdx > deliveredClose)
		&& galleryCode.slice(deliveredClose, deliveredClose + 2) === "),");
ok("F-41 结构②：实时行映射与交付行【同为 shell 列的直接子级】（深度都是 1 = 并列；嵌回交付行里面就变成 2）",
	depthAt(galleryCode, shellOpen, liveSpreadIdx) === 1
		&& depthAt(galleryCode, shellOpen, deliveredOpen) === 1
		&& depthAt(galleryCode, deliveredOpen, liveSpreadIdx) === -1);
ok("F-41 对照（防扫描器空转）：deliveredItems / receipts / retryItems 三处映射【分别】落在各自那对括号之内",
	itemSpreadIdx > deliveredOpen && itemSpreadIdx < deliveredClose
		&& receiptSpreadIdx > receiptOpen && receiptSpreadIdx < receiptClose
		&& retrySpreadIdx > retryOpen && retrySpreadIdx < retryClose);
ok("t6-A 结构：回执卡与重抽产物【都不在】交付行那对括号里（混排正是用户看到的「空窗格 + 重抽图被塞回上一轮画廊」）",
	!(receiptSpreadIdx > deliveredOpen && receiptSpreadIdx < deliveredClose)
		&& !(retrySpreadIdx > deliveredOpen && retrySpreadIdx < deliveredClose)
		&& receiptClose < deliveredOpen && retryClose < deliveredOpen);
ok("F-41 对照（depthAt 自己的对照）：交付/回执映射在 shell 列里深度是 2（嵌套），重抽块多一层 map 但实时行仍是 1 —— 扫描器分得出这几种",
	depthAt(galleryCode, shellOpen, itemSpreadIdx) === 2
		&& depthAt(galleryCode, shellOpen, receiptSpreadIdx) === 2
		&& depthAt(galleryCode, shellOpen, retrySpreadIdx) >= 2
		&& depthAt(galleryCode, shellOpen, liveSpreadIdx) === 1
		&& depthAt(galleryCode, deliveredOpen, itemSpreadIdx) === 1);
ok("t6-A 结构：回执块 / 重抽组 / 交付行都【不是】交付行的子级；重抽块的图映射不在交付行括号里（渲染树另有一条独立断言）",
	depthAt(galleryCode, shellOpen, receiptOpen) === 1
		&& depthAt(galleryCode, shellOpen, deliveredOpen) === 1
		&& depthAt(galleryCode, shellOpen, retryOpen) >= 2
		&& !(retryKeyIdx > deliveredOpen && retryKeyIdx < deliveredClose)
		&& depthAt(galleryCode, shellOpen, liveSpreadIdx) === 1);
ok("F-41 源码护栏（t6 改写）：交付行闭合之后【同缩进】紧接着就是 `...liveRows.map(liveRowBlock),`（源码里就是同级两项）",
	liveSpreadIdx > 0
		&& galleryCode.slice(deliveredClose).startsWith(`),\n${liveLineIndent}...liveRows.map(liveRowBlock),`));

/* ---- 20. t2-D：回合尾实时组只收「本会话 + 本回合」，重抽产物只走回执卡 ---- */
/* 两条现场症状：① 切到别的会话，带「临时」标的画廊出现在旧会话、切回来又消失；② 上一回合（甚至
   上一轮重抽）的图挂在写着「本回合生成的 ComfyUI 产物」的容器尾巴下面。t1 之后服务端每条 bus job
   都带 sessionId / turnId / origin，merge 归一成字符串，所以这道归属门能精确判 —— 判定表逐格钉死，
   摘掉 liveGroupsOwned 里任一条规则，下面对应的格子会红。时间带（§14/§15）是另一道门，两者叠加。 */
const OWN = "sess-a";
const TURN = 7;
const gOf = (over) => Object.assign({ workflow: "wf", when: LT0, running: false, sessionId: "", turnId: "", origin: "", files: ["C:/out/x.png"] }, over);
eq("t2-D: 别的会话的组一律挡掉（哪怕时间就落在本回合窗口里）", H.liveGroupsOwned([gOf({ sessionId: "sess-b", running: true })], OWN, TURN).length, 0);
eq("t2-D: 同会话、本轮收尾的组留下", H.liveGroupsOwned([gOf({ sessionId: OWN, turnId: "7" })], OWN, TURN).map((r) => r.workflow), ["wf"]);
eq("t2-D: turnId 数字↔字符串都算同一条（宿主给数字，直跑重抽 POST 的是字符串）", H.liveGroupsOwned([gOf({ sessionId: OWN, turnId: 7 })], OWN, "7").length, 1);
eq("t2-D: 带 turnId 但不是本回合 → 挡（产物带窗口里的旧「临时」图不再串轮；0.9.4 I-c 起那一档是 25 分钟，更宽 ⇒ 这层归属判定更不能省）", H.liveGroupsOwned([gOf({ sessionId: OWN, turnId: "6" })], OWN, TURN).length, 0);
eq("t2-D: 本会话【在飞】的作业即使拿不到 turnId 也留下（生成中可见这条不能断）", H.liveGroupsOwned([gOf({ sessionId: OWN, running: true })], OWN, TURN).length, 1);
eq("t2-D: 本会话已收尾、又没有 turnId → 挡（那些文件已在交付产物里，再挂就是重复的「临时」卡）", H.liveGroupsOwned([gOf({ sessionId: OWN })], OWN, TURN).length, 0);
eq("t2-D: 直跑重抽带本回合 turnId → 留下来（真机 m02190③：重抽要实时出图，不能等回执）", H.liveGroupsOwned([gOf({ sessionId: OWN, turnId: "7", origin: "retry" }), gOf({ sessionId: OWN, running: true, origin: "retry" })], OWN, TURN).length, 1);
eq("t2-D: 重抽作业没有 turnId → 挡（无法归属，交给回执卡）", H.liveGroupsOwned([gOf({ sessionId: OWN, running: true, origin: "retry" })], OWN, TURN).length, 0);
eq("t2-D: 三个归属字段全缺（旧服务端）→ 原样放行，退化成 t23 的时间带过滤", H.liveGroupsOwned([gOf({ sessionId: "", turnId: "", origin: "" })], OWN, TURN).length, 1);
eq("t2-D: 拿不到本会话 sessionId 时不按会话硬挡（降级），但 turnId 那支照旧严格", [H.liveGroupsOwned([gOf({ sessionId: OWN, turnId: "7" })], "", TURN).length, H.liveGroupsOwned([gOf({ sessionId: OWN, turnId: "6" })], "", TURN).length], [1, 0]);
eq("t2-D: 本回合没有 turnId（宿主不给）→ 只认「在飞 + 会话相容」这一类", H.liveGroupsOwned([gOf({ sessionId: OWN, running: true }), gOf({ sessionId: OWN })], OWN, null).map((r) => [r.workflow, r.running]), [["wf", true]]);
eq("t2-D: 混一批 —— 只剩「本会话在飞」与「本回合收尾」这两类", H.liveGroupsOwned([
	gOf({ workflow: "inflight", sessionId: OWN, running: true }),
	gOf({ workflow: "this-turn", sessionId: OWN, turnId: "7" }),
	gOf({ workflow: "other-session", sessionId: "sess-b", running: true }),
	gOf({ workflow: "prev-turn", sessionId: OWN, turnId: "6" }),
	gOf({ workflow: "retry", sessionId: OWN, turnId: "7", origin: "retry" }),
], OWN, TURN).map((r) => r.workflow), ["inflight", "this-turn", "retry"]);
eq("t2-D: 脏输入 -> []（null / 非数组 / 元素非对象）", [H.liveGroupsOwned(null, OWN, TURN).length, H.liveGroupsOwned(undefined, OWN, TURN).length, H.liveGroupsOwned([null, 3], OWN, TURN).length], [0, 0, 0]);
/* 上游把归属传到组上，上面那张表才有料可读：job 三个字段直传，artifact 条目只带 sessionId/turnId */
const ownedJob = H.liveFileSources([{ state: "running", startedAt: LT0, workflow: "wf", files: ["C:/out/j.png"], sessionId: OWN, turnId: 7, origin: "retry" }], [])[0];
eq("t2-D: liveFileSources 把 job 的 sessionId/turnId/origin 挂到组上（数字 turnId 归一成字符串）", [ownedJob.sessionId, ownedJob.turnId, ownedJob.origin, ownedJob.running], [OWN, "7", "retry", true]);
const ownedArtifact = H.liveFileSources([], [{ workflow: "wf", endedAt: LT0, files: ["C:/out/a.png"], sessionId: "sess-b", turnId: "9" }])[0];
eq("t2-D: 产物条目也带归属（merge 里落的），跨会话的那条照样挡", [ownedArtifact.sessionId, ownedArtifact.turnId, H.liveGroupsOwned([ownedArtifact], OWN, TURN).length], ["sess-b", "9", 0]);
const legacyGroup = H.liveFileSources([{ state: "done", endedAt: LT0, workflow: "wf", files: ["C:/out/old.png"] }], [])[0];
eq("t2-D: 旧服务端没有归属字段 -> 空串（不能瞎判成别人会话的）", [legacyGroup.sessionId, legacyGroup.turnId, legacyGroup.origin], ["", "", ""]);
/* 整条链：归属门在时间门之前，两道门都过才挂卡 */
eq("t2-D: 链式 —— 上一会话在飞的、上一轮的进不了本回合的行；本会话在飞的本回合重抽当场挂上", H.liveAssetItems(H.liveGroupsForTurn(H.liveGroupsOwned(H.liveFileSources([
	{ state: "running", startedAt: LT0, workflow: "mine", files: ["C:/in/mine.png"], sessionId: OWN, turnId: "", origin: "tool" },
	{ state: "running", startedAt: LT0, workflow: "theirs", files: ["C:/in/theirs.png"], sessionId: "sess-b", turnId: "", origin: "tool" },
	{ state: "done", endedAt: LT0 - 30500, workflow: "prev", files: ["C:/out/prev.png"], sessionId: OWN, turnId: "6", origin: "tool" },
	{ state: "done", endedAt: LT0 - 1000, workflow: "retry", files: ["C:/out/retry.png"], sessionId: OWN, turnId: "7", origin: "retry" },
], []), OWN, TURN), LT0, PREV), new Set(), 16).map((r) => r.path), ["C:/in/mine.png", "C:/out/retry.png"]);
eq("t2-D: 链式（旧服务端对照）—— 归属全空时行为跟 t23 一致，不会因为 t2 空屏", H.liveAssetItems(H.liveGroupsForTurn(H.liveGroupsOwned(H.liveFileSources([{ state: "running", startedAt: LT0, workflow: "qwen", files: ["C:/in/1.png"] }], [{ workflow: "prev-turn", endedAt: LT0 - 30500, files: ["C:/out/2.png"] }]), OWN, TURN), LT0, PREV), new Set(), 16).map((r) => r.path), ["C:/in/1.png"]);
eq("t2-D: groupAttr 归一 —— 数字转字符串、null/undefined/脏值成空串", [H.groupAttr(7), H.groupAttr("7"), H.groupAttr(null), H.groupAttr(undefined), H.groupAttr({}), H.groupAttr(NaN)], ["7", "7", "", "", "", ""]);

/* ---- 21. t6-A/B：重抽块与交付块分离 + 空窗格过滤 ---- */
const aRow = (p, over) => ({ path: p, name: String(p).split("/").pop(), kind: "image", width: 1024, height: 1024, ...(over || {}) });
const book = H.assetRowIndexOf([aRow("C:/out/a.png"), aRow("C:/out/b.png"), null, 7, {}, { path: "   " }, { path: "" }]);
eq("t6-B: 账本按 path 建行，脏行（null / 非对象 / 空白 path）不吃", [book.size, book.get("C:/out/a.png")?.name], [2, "a.png"]);
eq("t6-B: 脏输入 -> 空账本（不能抛）", [H.assetRowIndexOf(null).size, H.assetRowIndexOf(undefined).size, H.assetRowIndexOf("nope").size], [0, 0, 0]);
eq("t6-B: 交付 items 里查不到行的 path 一律不出格（空窗格就是这么来的：文件删过、改过根、状态错位）",
	H.onlyAssetItems([aRow("C:/out/a.png"), aRow("C:/gone.png"), aRow("C:/out/b.png")], book).map((item) => item.path), ["C:/out/a.png", "C:/out/b.png"]);
eq("t6-B: 账本没建起来（资产列表读失败）→ 一格都不出，而不是照着 path 硬画", H.onlyAssetItems([aRow("C:/out/a.png")], H.assetRowIndexOf([])).length, 0);
eq("t6-B: onlyAssetItems 脏输入 -> []", [H.onlyAssetItems(null, book).length, H.onlyAssetItems([null, "x", {}], book).length], [0, 0]);
const aRcpt = (paths, over) => ({ id: "r1", ok: true, turnId: "7", paths, ...(over || {}) });
eq("t6-B: 重抽那几张换成资产行 —— 回执说有、盘上没有的 path 不占格子", H.retryAssetRows([aRcpt(["C:/out/a.png", "C:/missing.png"])], book).map((r) => r.path), ["C:/out/a.png"]);
eq("t6-B: retryAssetRows 脏输入 -> 0（空回执 / 无 paths / 非数组都不画格）", [H.retryAssetRows([], book).length, H.retryAssetRows(null, book).length, H.retryAssetRows([aRcpt([])], book).length], [0, 0, 0]);
eq("t6-A: 重抽的 path 从交付 items 里剔掉（同一张图不会既在交付行又在重抽行）", H.excludePaths([aRow("C:/out/a.png"), aRow("C:/out/b.png")], ["C:/out/a.png"]).map((item) => item.path), ["C:/out/b.png"]);
eq("t6-A: 剔除表为空 -> 原样返回（不复制出另一条语义）", H.excludePaths([aRow("C:/out/a.png")], []).map((item) => item.path), ["C:/out/a.png"]);
eq("t6-A: excludePaths 脏输入不抛（脏表 / 脏 items 都得回一个数组，不能把 null 传下去）", [(H.excludePaths(null, ["x"])?.length ?? -1), (H.excludePaths([aRow("a")], null)?.map((r) => r.path))], [0, ["a"]]);
eq("t6-A/B 链式：账本 + 回执 + items → known 3 / retry 只剩盘上真有的那一张 / delivered 只剩真正交付的两张", (() => {
	const rows = [aRow("C:/out/a.png"), aRow("C:/out/b.png"), aRow("C:/retry/r1.png")];
	const idx = H.assetRowIndexOf(rows);
	const known = H.onlyAssetItems([aRow("C:/out/a.png"), aRow("C:/out/b.png"), aRow("C:/retry/r1.png"), aRow("C:/out/deleted.png")], idx);
	const retry = H.retryAssetRows([aRcpt(["C:/retry/r1.png", "C:/retry/gone.png"])], idx);
	const delivered = H.excludePaths(known, retry.map((r) => r.path));
	return [known.length, retry.map((r) => r.path), delivered.map((r) => r.path), delivered.filter((r) => r.path === "C:/retry/r1.png").length];
})(), [3, ["C:/retry/r1.png"], ["C:/out/a.png", "C:/out/b.png"], 0]);
ok("t6-B 接线：组件留了一份会话级资产行当账本（assetRows），并把整份结果存进去（不新增请求）",
	/const \[assetRows, setAssetRows\] = useState\(\[\]\);/.test(galleryCode) && /setAssetRows\(rows\)/.test(galleryCode));
ok("t6-B 接线：账本跟着取数一起清（换会话 / 换回合 / 资产读失败三条路都清）",
	/setAssetRows\(\(current\) => \(current\.length === 0 \? current : \[\]\)\)/.test(galleryCode)
		&& /if \(!assetsResult\.ok\) \{[\s\S]{0,160}setAssetRows\(\[\]\)/.test(galleryCode));
eq("t6-B 纪律：账本用的还是那一次 GET /comfyui/assets，没有为了过滤多发请求", (galleryCode.match(/\/comfyui\/assets\?/g) || []).length, 1);
ok("t6-A/B 接线：渲染前算出 knownItems / retryItems / deliveredItems 三档",
	/const knownItems = onlyAssetItems\(items, assetIndex\)/.test(galleryCode)
		&& /const retryItems = retryAssetRows\(receipts, assetIndex\)/.test(galleryCode)
		// 0.5.0 t14：剔除表从「只有重抽」扩成「重抽 + 内联画廊这一屏画过的那些文件」。
		// retryItems 那一段原样还在（重抽分轮与它的标签契约要求不动），新增的只有 ...inlineShown。
		&& /const deliveredItems = excludePaths\(knownItems, \[\.\.\.retryItems\.map\(\(row\) => row\.path\), \.\.\.retryAllPaths, \.\.\.inlineShown\]\)/.test(galleryCode));
ok("0.5.0 t14：inlineShown 是订阅来的状态（不是挂载时算一次定死），且只读模块级那份清单",
	/const \[inlineShown, setInlineShown\] = useState\(\(\) => inlineGalleryShownFiles\(sessionId, turnId\)\);/.test(galleryCode)
		&& /setInlineShown\(inlineGalleryShownFiles\(sessionId, turnId\)\)/.test(galleryCode)
		&& (galleryCode.match(/inlineGalleryShownFiles\(/g) || []).length === 2);
ok("t6-A 措辞：每条重抽回执各一块，小标题是「重抽结果 · N 张」（m03038③：不再并成同一画廊）",
	/`重抽结果 · \$\{block\.items\.length\} 张/.test(galleryCode) && /retryReceiptBlocks\.sort/.test(galleryCode));
ok("t6-A 措辞：回执那一块仍写着「插件回执」（不伪装成工具卡片）", /`插件回执（直跑重抽 \$\{receipts\.length\}）`/.test(galleryCode));
ok("t6-B：为空就不渲染（回执块与交付行连标题都不出；重抽块按 receipt 过滤后才 push，空回执不会生成空块）",
	/receipts\.length === 0\s*\n\s*\?\s*null/.test(galleryCode)
		&& /if \(blockItems\.length > 0\) retryReceiptBlocks\.push/.test(galleryCode)
		&& /deliveredItems\.length === 0\s*\n\s*\?\s*null/.test(galleryCode));
ok("t6-A：旧的内联小标题 key: \"receipt-group\" 不再挂在交付行上（回执有了自己的容器）", !galleryCode.includes('key: "receipt-group"'));

/* ---- 22. t12（F-9b）：渲染层断言 —— 同一磁盘路径在回合尾只出现一次 ---- */
/* t9 复核 F-9b：上面 §21 那几条「重抽与交付分离 / 空窗格」全是源码文本钉 —— 把 client/index.js 里
   deliveredItems 的 excludePaths 调用摘掉，只会红那根文本钉，真机上同一张重抽图会同时出现在
   「重抽结果」和交付行（重复出格）。这里补的是【真渲染】：把真的 ComfyTurnGallery 组件体求值成组件，
   喂 React / h / window.fetch / useLiveSnapshot 的桩，走完整一条链（useChat → extractComfyTurn →
   gallerySignature → 取数 effect → 账本过滤 → 三块渲染），然后在结果树里【按路径数格子】。
   做法照搬 live_strip fixture 的 §8（真组件求值 + h 桩 + 遍历结果树），差别是画廊带状态与网络，所以：
     - hook 槽位映射到一份跨渲染轮复用的 states（第一轮出 null/空，effect 结算后第二轮出真树）；
     - 注入一枚【同步结算】的假 Promise：取数链在一次 effect 调用里就走完，套件仍是同步 CJS，
       退出码语义不变（不靠微任务，也不引入 async）；
     - effect 只跑一遍：它的 cleanup 会置 alive=false，重复跑会把 setItems 挡掉。
   纯函数全部来自 §1 那份切片（H），不是抄的副本 —— 所以产品源码里 excludePaths 一变，这棵树就跟着变。 */
ok("F-9b 前置：galleryCode 就是整个组件体（末尾正是它的收尾 }，能被求值成组件）", galleryCode.trimEnd().endsWith("}"));

function renderGalleryTree({ sessionId, turn, snapshot, assetRows, receiptRows, assetsOk, position, live, inlineClaim }) {
	const states = [];
	const refSlots = [];
	let slot = 0;
	const pendingEffects = [];
	const React = {
		useState: (init) => {
			const index = (slot += 1) - 1;
			if (!(index in states)) states[index] = typeof init === "function" ? init() : init;
			return [states[index], (next) => { states[index] = typeof next === "function" ? next(states[index]) : next; }];
		},
		useRef: (init) => {
			const index = (slot += 1) - 1;
			if (!(index in refSlots)) refSlots[index] = { current: init };
			return refSlots[index];
		},
		useEffect: (fn) => { pendingEffects.push(fn); },
	};
	// 同步 thenable：.then 立刻执行回调并返回同型对象，回调返回 thenable 时自动摊平（真 Promise 的语义）。
	const settled = (value, error) => ({
		__sync: true,
		value,
		error,
		then(onFulfilled, onRejected) {
			if (error !== undefined) {
				if (typeof onRejected !== "function") return settled(undefined, error);
				try { const out = onRejected(error); return out && out.__sync ? out : settled(out); } catch (e) { return settled(undefined, e); }
			}
			if (typeof onFulfilled !== "function") return settled(value);
			try { const out = onFulfilled(value); return out && out.__sync ? out : settled(out); } catch (e) { return settled(undefined, e); }
		},
		catch(onRejected) { return this.then(undefined, onRejected); },
	});
	const SyncPromise = {
		resolve: (value) => settled(value),
		reject: (error) => settled(undefined, error),
		all: (list) => {
			const values = [];
			for (const item of Array.isArray(list) ? list : []) {
				if (item && item.__sync) {
					if (item.error !== undefined) return settled(undefined, item.error);
					values.push(item.value);
				} else values.push(item);
			}
			return settled(values);
		},
	};
	const fetchUrls = [];
	/* 0.8.1 需求1c：二采那条 fetch 单独记账 —— 断言的是「点一下 = 一次 POST 到直跑路由」，
	   而 /comfyui/assets? 那条取数计数不能被它污染（§25 那几条钉的是「只有一处列表请求」）。 */
	const stage2Posts = [];
	const fakeWindow = {
		fetch: (url, init) => {
			fetchUrls.push(String(url));
			if (String(url) === L.STAGE2_RUN_ROUTE) {
				stage2Posts.push({ url: String(url), init: init || {} });
				return settled({ ok: true, status: 200, json: () => settled({ ok: true, runId: "r-1", note: "这次二采是从一采的潜空间起跑的，没有重跑一采。" }) });
			}
			if (String(url).startsWith("/comfyui/assets?")) {
				if (assetsOk === false) return settled({ ok: false, status: 500, json: () => settled(null) });
				return settled({ ok: true, json: () => settled({ items: assetRows }) });
			}
			return settled({ ok: true, json: () => settled({ receipts: receiptRows }) });
		},
		setTimeout: (fn, ms) => ({ fn, ms }),
		clearTimeout: () => {},
	};
	/* 二采那颗按钮是组件：h 桩只把 h(AssetStage2Button,…) 收成一颗元素，不会自己展开。这里把 §1 切来的
	   组件字节带上假 React（真 hook 槽位）与假 window 求成真函数 —— 渲染层先确认画廊只给 stage 1 那一格
	   挂这颗元素，再亲手调它，拿到的才是真按钮（busy 态 / title / onClick 全是真代码，不是桩）。 */
	/* 组件自己一套 hook 槽位（不与画廊共用来回倒腾 slot 计数）：这样点一次之后【再调一次组件】就能读到
	   busy 的真实后果（按钮 disabled + 文案换「二采中」），而不是每次新开槽位、永远读到初始值。 */
	const stage2States = [];
	const stage2Refs = [];
	let stage2Slot = 0;
	const stage2Effects = [];
	const stage2React = {
		useState: (init) => {
			const index = (stage2Slot += 1) - 1;
			if (!(index in stage2States)) stage2States[index] = typeof init === "function" ? init() : init;
			return [stage2States[index], (next) => { stage2States[index] = typeof next === "function" ? next(stage2States[index]) : next; }];
		},
		useRef: (init) => {
			const index = (stage2Slot += 1) - 1;
			if (!(index in stage2Refs)) stage2Refs[index] = { current: init };
			return stage2Refs[index];
		},
		useEffect: (fn) => { stage2Effects.push(fn); },
	};
	const stage2ButtonComp = new Function(
		"React", "window", "h", "buttonStyle", "stage2ButtonVisible", "STAGE2_BUTTON_TITLE", "STAGE2_BUTTON_LABEL",
		"STAGE2_RUN_ROUTE", "stage2RunBodyOf", "stage2RunFailureNote", "stage2RunTransportNote",
		"STAGE2_RUN_BUSY_LABEL", "STAGE2_RUN_BUSY_TITLE", "STAGE2_RUN_DONE_NOTE", "STAGE2_RUN_DONE_MS",
		stage2ButtonSrc + "\nreturn AssetStage2Button;",
	)(
		stage2React, fakeWindow,
		(type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }), { padding: "2px 10px" },
		L.stage2ButtonVisible, L.STAGE2_BUTTON_TITLE, L.STAGE2_BUTTON_LABEL,
		L.STAGE2_RUN_ROUTE, L.stage2RunBodyOf, L.stage2RunFailureNote, L.stage2RunTransportNote,
		L.STAGE2_RUN_BUSY_LABEL, L.STAGE2_RUN_BUSY_TITLE, L.STAGE2_RUN_DONE_NOTE, L.STAGE2_RUN_DONE_MS,
	);
	const component = new Function(
		"React", "Promise", "window", "h", "useLiveSnapshot", "getGalleryPosition", "subscribeGalleryPosition", "comfyBusy", "assetLightbox", "KIND_MEDIA_ICON", "formatDuration",
		"readTurnId", "GALLERY_SIG_UNAVAILABLE", "gallerySignature", "extractComfyTurn", "readGallerySignature", "pickReceipts", "RECEIPT_MAX_CARDS", "mergeAnchorPaths", "receiptImagePaths", "matchAssetRows", "windowAssetRows",
		"GALLERY_WINDOW_BEFORE_MS", "GALLERY_WINDOW_AFTER_MS", "GALLERY_MAX_ITEMS", "GALLERY_FALLBACK_ANCHOR_MS", "GALLERY_FALLBACK_BEFORE_MS",
		"assetRowIndexOf", "onlyAssetItems", "retryAssetRows", "excludePaths", "liveFileSources", "liveGroupsOwned", "liveGroupsForTurn", "liveGroupVisible", "liveRowsForGroups", "liveRowHeading", "receiptLine", "receiptClock",
		"tileBoxOf", "GALLERY_TILE_H", "GALLERY_W_MIN", "GALLERY_W_MAX",
		"hasInlineGalleryTurn", "subscribeInlineGalleryTurns", "inlineGalleryShownFiles",
		// 0.7.0 需求⑤：回合尾画廊现在会做 path→stage 缓存、渲染 <video> 首帧、并按需出「二采」。
		// 0.8.1 需求1c：那枚按钮不再走 builders 段的纯 builder，而是客户端真源码里那个 AssetStage2Button
		// 组件（上面刚求值的那一份）——画廊只负责决定给哪一格挂它。
		"assetStageMapOf", "assetStageOf", "videoThumbSrcOf", "VIDEO_THUMB_STYLE", "AssetStage2Button",
		// 0.8.0：回合尾那五格现在先并上资产行的副本事实、图 src 走 assetDisplaySrcOf（有副本＝thumb-src，
		// 没有＝回退插件自己的 raw）。这四样同样从标记块取真实现，不是桩。
		"assetRawSrcOf", "assetThumbFactsMapOf", "assetThumbFactsOf", "assetItemWithThumbFacts", "assetDisplaySrcOf",
		// 0.8.6 t6（BUG5）：那一格 <img> 还要挂拖拽闸门（assetDragGuardPropsOf + 共用的上限/在飞账本），
		// 三样都从上面那条 t6 切片取真实现 —— 拖拽路径不是桩。
		"assetDragGuardPropsOf", "assetDragLimitsBox", "assetThumbTry",
		`${galleryCode}
	return ComfyTurnGallery;`) (
		React, SyncPromise, fakeWindow,
		(type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
		() => live, () => position, () => () => {}, () => false, () => null,
		{ image: "🖼 ", video: "🎬 ", audio: "🔊 " }, (seconds) => `${Math.round(seconds)}s`,
		H.readTurnId, H.GALLERY_SIG_UNAVAILABLE, H.gallerySignature, H.extractComfyTurn, H.readGallerySignature,
		H.pickReceipts, H.RECEIPT_MAX_CARDS, H.mergeAnchorPaths, H.receiptImagePaths, H.matchAssetRows, H.windowAssetRows,
		H.GALLERY_WINDOW_BEFORE_MS, H.GALLERY_WINDOW_AFTER_MS, H.GALLERY_MAX_ITEMS, H.GALLERY_FALLBACK_ANCHOR_MS, H.GALLERY_FALLBACK_BEFORE_MS,
		H.assetRowIndexOf, H.onlyAssetItems, H.retryAssetRows, H.excludePaths, H.liveFileSources, H.liveGroupsOwned, H.liveGroupsForTurn, H.liveGroupVisible, H.liveRowsForGroups, H.liveRowHeading, H.receiptLine, H.receiptClock,
		L.tileBoxOf, L.GALLERY_TILE_H, L.GALLERY_W_MIN, L.GALLERY_W_MAX,
		// 0.5.0 t4：回合尾组件问「这一回合的内联画廊是不是已经在会话流里画出来了」。桩按 inlineClaim
		// 回答（true = 内联那一格在位），订阅桩返回一个空的 disposer。
		// 0.5.0 t14：「这一屏画了哪几个文件」不桩 —— 直接用标记块里那份真 store（L），这样
		// 「渲染器 publish → 回合尾去重」这条链是被真代码走通的，不是桩自己骗自己。
		() => inlineClaim === true, () => () => {}, L.inlineGalleryShownFiles,
		L.assetStageMapOf, L.assetStageOf, L.videoThumbSrcOf, L.VIDEO_THUMB_STYLE, stage2ButtonComp,
		L.assetRawSrcOf, L.assetThumbFactsMapOf, L.assetThumbFactsOf, L.assetItemWithThumbFacts, L.assetDisplaySrcOf,
		T6.assetDragGuardPropsOf, T6.assetDragLimitsBox, T6.assetThumbTry,
	);
	/* 0.7.0 需求⑤时这里是「记录 sendUser 发出去的那句话」；0.8.1 需求1c 把二采改成直跑路由，这个桩留着
	是反证用的：整条链路（含点「二采」）跑完，它必须还是空的 —— 会话里一条消息都不许多出来。 */
	const sentTexts = [];
	const componentProps = { sessionId, turn, useChat: (selector) => selector(snapshot), sendUser: (text) => sentTexts.push(text) };
	// 每一遍渲染都要把 hook 槽位指针归零（否则第二遍会往后开新槽，读到空的初始 state）。
	const renderOnce = () => { slot = 0; return component(componentProps); };
	const first = renderOnce(); // 第一遍：state 还空（真机上此刻就是 null/空行）
	for (const effect of pendingEffects.splice(0)) effect(); // 取数在假 Promise 上同步结算进 states
	const second = renderOnce(); // 第二遍：账本与 items 都到位 → 三块渲染
	return {
		root: second,
		first,
		fetchUrls,
		sentTexts,
		stage2Posts,
		stage2ButtonComp,
		// 组件单独一轮：每次调都把它的槽位归零（跟 renderOnce 同一套路），这样点完按钮再调一次就能读到
		// busy 的真实后果，而不是每次新开槽、永远读到初始值。
		stage2Render: (props) => {
			stage2Slot = 0;
			return stage2ButtonComp(props);
		},
	};
}

const walkNodes = (node, out = []) => {
	if (!node || typeof node !== "object") return out;
	out.push(node);
	for (const child of node.children || []) walkNodes(child, out);
	return out;
};
const blockOf = (root, key) => {
	if (!root) return null;
	const nodes = walkNodes(root);
	// m03038③：重抽产物改成「每条回执一块」，key 变成 `retry-items-<receiptId>`；按前缀兜一层，
	// 让调用方继续用稳定语义名 "retry-items" 找容器。
	return (
		nodes.find((node) => node.props && node.props.key === key) ||
		nodes.find((node) => node.props && typeof node.props.key === "string" && node.props.key.startsWith(`${key}-`)) ||
		null
	);
};
const keyCount = (root, key) => (root ? walkNodes(root).filter((node) => node.props && node.props.key === key).length : 0);
const rawUrl = (p) => `/comfyui/assets/raw?path=${encodeURIComponent(p)}`;
const srcCount = (root, p) => (root ? walkNodes(root).filter((node) => node.type === "img" && String((node.props || {}).src || "") === rawUrl(p)).length : 0);
const imgCountUnder = (node) => (node ? walkNodes(node).filter((child) => child.type === "img").length : 0);
const cardsUnder = (node) => (node ? walkNodes(node).filter((child) => child.type === "button" && child.props && typeof child.props.key === "string").map((child) => child.props.key) : []);

const RUN_SESSION = "sess-a";
const RUN_TURN = 7;
const rowA = aRow("C:/out/a.png"); // 本回合真正交付的那张
const rowR = aRow("C:/retry/r1.png"); // 这一回合直跑重抽产出的那张
const runSnapshot = {
	nodes: {
		get: (key) => (key === "rn7"
			? { kind: "tool-call", data: { root: { kind: "tool-result", name: "comfy_generate", content: 'comfy_generate "wf" finished. Saved: C:\\out\\a.png', time: 1700 } } }
			: key === "rn6" ? { kind: "assistant", data: { blocks: [{ type: "text", text: "上一回合的话", callTime: 900 }] } } : undefined),
	},
	locations: { getTurn: (id) => (id === 7 ? ["rn7"] : id === 6 ? ["rn6"] : []) },
	timeline: { turnOrder: [6, 7] },
};
const runReceipt = { id: "rr1", ok: true, turnId: "7", paths: ["C:/retry/r1.png"], workflow: "wf", count: 1, seedUsed: 123, startedAt: "2026-01-01T00:00:00.000Z" };
const emptyLive = { jobs: [], artifacts: [] };
const runRender = renderGalleryTree({ sessionId: RUN_SESSION, turn: RUN_TURN, snapshot: runSnapshot, assetRows: [rowA, rowR], receiptRows: [runReceipt], assetsOk: true, position: "strip", live: emptyLive });
const runTree = runRender.root;

ok("F-9b 前置：真渲染跑通了（回执块 / 重抽块 / 交付块三个容器都在，不是空树假装通过）",
	runTree !== null && ["receipts", "retry-items", "delivered"].every((key) => blockOf(runTree, key) !== null));
eq("t12 F-9b 渲染层：这一回合重抽那张（C:/retry/r1.png）在整棵结果树里只出现 1 次（交付行不再重复它）", keyCount(runTree, "C:/retry/r1.png"), 1);
eq("t12 F-9b 渲染层：同一 path 的 <img> 也只有一张（换成 src 口径独立数一遍，不靠 key 自证）", srcCount(runTree, "C:/retry/r1.png"), 1);
eq("t12 F-9b 渲染层对照：本回合自己那张（C:/out/a.png）照样只有一格（去重没误伤）", keyCount(runTree, "C:/out/a.png"), 1);
eq("t12 F-9b 正向控制：重抽块里画的确实是 r1、交付块里画的确实是 a（两处都真出格，主断言不是「两边都没画」蒙对）",
	[cardsUnder(blockOf(runTree, "retry-items")), cardsUnder(blockOf(runTree, "delivered"))],
	[["C:/retry/r1.png"], ["C:/out/a.png"]]);
eq("t12 F-9b 渲染层：整棵树的缩略图总数＝2（没有第三格，也没有空窗格）", walkNodes(runTree).filter((node) => node.type === "img").length, 2);
eq("t12 F-9b 渲染层：回执那一块只有信息卡、自己不出图（两张图都在产物块里，用户看到的「怪异空窗格」就是以前混排那张）",
	[imgCountUnder(blockOf(runTree, "receipts")), keyCount(runTree, "receipt-rr1")],
	[0, 1]);
eq("t12 F-9b 纪律：一次渲染只发一次资产 GET + 一次回执 GET（账本沿用同一份结果，没为过滤多加请求）",
	[runRender.fetchUrls.filter((url) => url.startsWith("/comfyui/assets?")).length, runRender.fetchUrls.filter((url) => url.startsWith("/comfyui/receipts?")).length],
	[1, 1]);

/* 空窗格的渲染层版本：回执里那条盘上查不到的 path（删过 / 改过根）连容器都不该出现 */
const gapRender = renderGalleryTree({ sessionId: RUN_SESSION, turn: RUN_TURN, snapshot: runSnapshot, assetRows: [rowA, rowR], receiptRows: [{ ...runReceipt, paths: ["C:/retry/gone.png"] }], assetsOk: true, position: "strip", live: emptyLive });
eq("t6-B 渲染层：回执里盘上查不到的那条 path 一格都不出（srcCount＝0 —— 空窗格就是这么来的）", srcCount(gapRender.root, "C:/retry/gone.png"), 0);
eq("t6-B 渲染层：过滤后为空的重抽块连容器带标题都不渲染", [blockOf(gapRender.root, "retry-items"), cardsUnder(blockOf(gapRender.root, "delivered"))], [null, ["C:/out/a.png"]]);
eq("t6-B 渲染层：这种情况整棵树只剩一张图（不会多出一格取不到图的空位）", walkNodes(gapRender.root).filter((node) => node.type === "img").length, 1);

/* 账本读失败（GET /comfyui/assets 非 2xx）：产物格子一张都不出，而不是照着 path 硬画 */
const failedRender = renderGalleryTree({ sessionId: RUN_SESSION, turn: RUN_TURN, snapshot: runSnapshot, assetRows: [], receiptRows: [runReceipt], assetsOk: false, position: "strip", live: emptyLive });
eq("t6-B 渲染层：资产列表读失败 → 账本空 ⇒ 一张产物格都不出（不照着 path 硬画），只剩回执那张信息卡", [
	walkNodes(failedRender.root).filter((node) => node.type === "img").length,
	keyCount(failedRender.root, "C:/retry/r1.png"),
	[blockOf(failedRender.root, "retry-items"), blockOf(failedRender.root, "delivered")].map((node) => (node ? node.props.key : null)),
], [0, 0, [null, null]]);
ok("t6-B 渲染层：这种情况回执信息卡照旧在（账本坏了也不谎称什么都没发生）", keyCount(failedRender.root, "receipt-rr1") === 1);

/* ---- 23. 0.5.0 t4：内联画廊在位时，回合尾不再挂「未归档」实时行（同一批图只出现一次）---- */
/* 真渲染对照：两组渲染只差 inlineClaim 这个桩（= 这一回合的内联画廊有没有在会话流里挂载）。
   在位 → live-row-* 容器一个都不出；不在位 → 退回 0.4.x，实时行照出。dialog 位置 + 本轮在飞作业
   是实时行最容易冒出来的组合（真机上用户就是在这里看到同一批图出现两次）。 */
const runningLive = {
	jobs: [{ promptId: "live1", workflow: "wf", state: "running", startedAt: 1700, endedAt: 0, files: ["C:/live/pending.png"], sessionId: RUN_SESSION, turnId: "", origin: "tool" }],
	artifacts: [],
};
const liveNoClaim = renderGalleryTree({ sessionId: RUN_SESSION, turn: RUN_TURN, snapshot: runSnapshot, assetRows: [rowA, rowR], receiptRows: [runReceipt], assetsOk: true, position: "dialog", live: runningLive });
eq("0.5.0 对照基线：内联画廊没在位 → 回合尾实时行照出（0.4.x 语义是回退路，不是摆设）", [keyCount(liveNoClaim.root, "live-row-0"), srcCount(liveNoClaim.root, "C:/live/pending.png")], [1, 1]);
const liveClaim = renderGalleryTree({ sessionId: RUN_SESSION, turn: RUN_TURN, snapshot: runSnapshot, assetRows: [rowA, rowR], receiptRows: [runReceipt], assetsOk: true, position: "dialog", live: runningLive, inlineClaim: true });
eq("0.5.0 渲染层：内联画廊已认领这一回合 → 回合尾不再出实时行（live-row-* 归零，那张在飞图也不在回合尾出现）", [keyCount(liveClaim.root, "live-row-0"), srcCount(liveClaim.root, "C:/live/pending.png")], [0, 0]);
eq("0.5.0 不误伤：收起实时行之后，本回合交付/重抽那两块照旧在（不是整块画廊被藏）", [
	[blockOf(liveClaim.root, "delivered") !== null, blockOf(liveClaim.root, "retry-items") !== null, blockOf(liveClaim.root, "receipts") !== null],
	cardsUnder(blockOf(liveClaim.root, "delivered")),
], [[true, true, true], ["C:/out/a.png"]]);
ok("0.5.0 接线：回合尾订阅内联认领集合（不是自己算一遍，避免两边规则漂移）",
	galleryCode.includes("hasInlineGalleryTurn(sessionId, turnId)") && galleryCode.includes("subscribeInlineGalleryTurns(refresh)"));
ok("0.5.0：认领/释放的入口在模块级 store，渲染器与回合尾共用同一份（各自只有一处定义）",
	[(clientSrc.match(/const inlineGalleryTurns = /g) || []).length, (clientSrc.match(/const claimInlineGalleryTurn = /g) || []).length, (clientSrc.match(/const releaseInlineGalleryTurn = /g) || []).length],
	[1, 1, 1]);
ok("0.5.0 渲染层：回合尾的内联认领是订阅式的（渲染器认领/释放 → 回合尾重算），不是挂载时算一次定死",
	galleryCode.includes("subscribeInlineGalleryTurns(refresh)") && galleryCode.includes("setInlineTurn("));

/* ---- 24. 0.5.0 t14（含 OBS-G 收口）：内联画廊画过的那些文件，回合尾不再重画 ---- */
/* §23 那两条只收起了「本次运行 · 未归档」那条实时行；0.4.x 既有的交付行（key "delivered"）与重抽分轮
   （key "retry-items"）走的是账本过滤，照样会把同一批图在回合开头（内联画廊）与回合尾各画一遍 ——
   m00003 截图里就是这个双份。0.5.0 的验收口径是一条：同一磁盘路径在这一回合只出现一次，内联画廊优先。
   这里把渲染器那份清单（标记块里的真 store，L.publishInlineGalleryShown）喂进回合尾，再按路径数格子：
   部分重叠只剔重叠的，全覆盖则两处图块都不出格、只剩回执文字行。receipts 那块本身没有图块（一直钉着
   imgCountUnder(receipts) === 0），所以文字行不受影响；strip 位置下清单恒空 ⇒ 两处照旧。 */
L.publishInlineGalleryShown(RUN_SESSION, RUN_TURN, ["C:/out/a.png"]);
eq("0.5.0 t14 清单口径：一轮的文件按轮序摊平（去重交给 publish），渲染器与回合尾共用同一函数",
	[L.inlineGalleryRoundFiles([{ key: "a", files: ["C:/out/a.png", "C:/out/a.png"] }, { key: "b", files: ["C:/retry/r1.png"] }]).length, L.inlineGalleryShownFiles(RUN_SESSION, RUN_TURN)],
	[3, ["C:/out/a.png"]]);
const dedupRender = renderGalleryTree({ sessionId: RUN_SESSION, turn: RUN_TURN, snapshot: runSnapshot, assetRows: [rowA, rowR], receiptRows: [runReceipt], assetsOk: true, position: "dialog", live: runningLive, inlineClaim: true });
eq("0.5.0 t14 渲染层：内联画廊画过 C:/out/a.png ⇒ 回合尾交付行不再出这一格（key 与 src 两个口径都是 0）",
	[keyCount(dedupRender.root, "C:/out/a.png"), srcCount(dedupRender.root, "C:/out/a.png"), cardsUnder(blockOf(dedupRender.root, "delivered"))],
	[0, 0, []]);
eq("0.5.0 t14 不误伤：这一屏内联画廊只画了 a ⇒ 重抽分轮（retry-items）照旧在位，回执信息卡照旧",
	[cardsUnder(blockOf(dedupRender.root, "retry-items")), keyCount(dedupRender.root, "receipt-rr1"), imgCountUnder(blockOf(dedupRender.root, "receipts"))],
	[["C:/retry/r1.png"], 1, 0]);
eq("0.5.0 t14 渲染层：这一屏整棵树只剩重抽那一张（交付块连容器都不留，也没有第三格）",
	[walkNodes(dedupRender.root).filter((node) => node.type === "img").length, blockOf(dedupRender.root, "delivered") === null],
	[1, true]);
/* 清单清空（内联那格被历史窗口挤掉 / 切回 strip → release 连清单一起清）⇒ 交付行必须原样回来 */
L.releaseInlineGalleryTurn(RUN_SESSION, RUN_TURN);
eq("0.5.0 t14 回退路：release 把清单连同回合认领一起清掉（清单不泄漏给之后的渲染）",
	[L.hasInlineGalleryTurn(RUN_SESSION, RUN_TURN), L.inlineGalleryShownFiles(RUN_SESSION, RUN_TURN).length],
	[false, 0]);
const backRender = renderGalleryTree({ sessionId: RUN_SESSION, turn: RUN_TURN, snapshot: runSnapshot, assetRows: [rowA, rowR], receiptRows: [runReceipt], assetsOk: true, position: "dialog", live: emptyLive, inlineClaim: true });
eq("0.5.0 t14 回退路：清单空了交付行照旧出 a 那张（t14 最要紧的一条 —— 去重不能把图变没）",
	[cardsUnder(blockOf(backRender.root, "delivered")), keyCount(backRender.root, "C:/out/a.png")],
	[["C:/out/a.png"], 1]);
/* 只画走一半的情况：内联画廊只覆盖部分产物（产物带过期后剩下的那几张）⇒ 只剔重叠的那些。
   0.5.0 t14（OBS-G 收口）：清单里是 r1 ⇒ 重抽分轮那一格也归内联画廊画，回合尾不再重画。 */
L.publishInlineGalleryShown(RUN_SESSION, RUN_TURN, ["C:/retry/r1.png"]);
const partialRender = renderGalleryTree({ sessionId: RUN_SESSION, turn: RUN_TURN, snapshot: runSnapshot, assetRows: [rowA, rowR], receiptRows: [runReceipt], assetsOk: true, position: "dialog", live: emptyLive, inlineClaim: true });
eq("0.5.0 t14 部分重叠：清单里只有 r1 ⇒ 交付行照旧出 a，重抽分轮那一格不再重画（整块为空连标题都不留）",
	[cardsUnder(blockOf(partialRender.root, "delivered")), blockOf(partialRender.root, "retry-items") === null, srcCount(partialRender.root, "C:/retry/r1.png"), walkNodes(partialRender.root).filter((node) => node.type === "img").length],
	[["C:/out/a.png"], true, 0, 1]);
/* 全画走：内联画廊把这一屏的产物全覆盖（首轮 + 重抽轮都在开头那一屏里）⇒ 回合尾只剩回执文字 */
L.publishInlineGalleryShown(RUN_SESSION, RUN_TURN, ["C:/out/a.png", "C:/retry/r1.png"]);
const coveredRender = renderGalleryTree({ sessionId: RUN_SESSION, turn: RUN_TURN, snapshot: runSnapshot, assetRows: [rowA, rowR], receiptRows: [runReceipt], assetsOk: true, position: "dialog", live: emptyLive, inlineClaim: true });
eq("0.5.0 t14 全覆盖（OBS-G 验收口径）：同一 path 这一屏只剩内联画廊那一份 ⇒ 交付行与重抽分轮都不出格",
	[blockOf(coveredRender.root, "delivered") === null, blockOf(coveredRender.root, "retry-items") === null, blockOf(coveredRender.root, "本次运行") === null, walkNodes(coveredRender.root).filter((node) => node.type === "img").length],
	[true, true, true, 0]);
eq("0.5.0 t14 全覆盖时回执块本身照留、里面那张信息卡照在、块内没有图（收的是图块，不是把整条画廊撤掉）",
	[blockOf(coveredRender.root, "receipts") !== null, keyCount(coveredRender.root, "receipt-rr1"), imgCountUnder(blockOf(coveredRender.root, "receipts"))],
	[true, 1, 0]);
L.releaseInlineGalleryTurn(RUN_SESSION, RUN_TURN);
/* 对照：strip 位置（渲染器那条 strip 门 ⇒ 永远不会 publish）⇒ 两处图块照旧，跟 0.4.x 一字不差 */
const stripContrast = renderGalleryTree({ sessionId: RUN_SESSION, turn: RUN_TURN, snapshot: runSnapshot, assetRows: [rowA, rowR], receiptRows: [runReceipt], assetsOk: true, position: "strip", live: emptyLive, inlineClaim: true });
eq("0.5.0 t14 strip 对照：strip 位置下交付行与重抽分轮都照旧出格（内联画廊那条 strip 门 ⇒ 清单恒空，回合尾行为不变）",
	[cardsUnder(blockOf(stripContrast.root, "delivered")), cardsUnder(blockOf(stripContrast.root, "retry-items")), L.inlineGalleryShownFiles(RUN_SESSION, RUN_TURN).length],
	[["C:/out/a.png"], ["C:/retry/r1.png"], 0]);
ok("0.5.0 t14 「重抽结果 · N 张」标签仍在，且 N 与真正画出的格数同源（过滤后的 block.items.length）⇒ 去重后不谎报张数",
	/重抽结果 · \$\{block\.items\.length\} 张/.test(galleryCode) && /const retryItems = retryAssetRows\(receipts, assetIndex\)\.filter/.test(galleryCode));
ok("0.5.0 t14 同一份清单同时喂给两处图块（retryItems 与 deliveredItems 共用 inlineShownSet；r49 起回执还要排除「重抽实时行已经画过」的路径）",
	/const inlineShownSet = new Set\(inlineShown\);/.test(galleryCode) &&
		/const retryItems = retryAssetRows\(receipts, assetIndex\)\.filter\(\(row\) => !inlineShownSet\.has\(row\.path\) && !retryLivePaths\.has\(row\.path\)\)/.test(galleryCode) &&
		/const deliveredItems = excludePaths\(knownItems, \[\.\.\.retryItems\.map\(\(row\) => row\.path\), \.\.\.retryAllPaths, \.\.\.inlineShown\]\)/.test(galleryCode));
ok("m03712：重抽实时行只画「还在跑/回执未到」的组，跑完的交给回执块；delivered 一律不收重抽路径（否则结束后两轮并成一块、实时行压在上轮结果上方）",
	/const retryGroupsLive = retryLiveGroups\.filter/.test(galleryCode) &&
		/const retryAllPaths = new Set\(receiptPathSet\);/.test(galleryCode) &&
		/galleryPos === "dialog" && retryGroupsLive\.length > 0/.test(galleryCode) &&
		/\.\.\.retryAllPaths, \.\.\.inlineShown\]\)/.test(galleryCode));

/* ---- 25. 0.5.0 t16 → 1.0.1 需求⑤：画廊位置固定 dialog（设置页那一栏已删，store 的 setter 退成空操作）---- */
/* 不只钉字符串：把 client/index.js 里「画廊位置 store」那一节真切出来求值，读它的缺省、认值规则和
   订阅首帧。切法是从那节注释的 "/*" 起、到下一节「实时状态 store」的 "/*" 止（两节注释都在源里）。 */
const posStoreStart = clientSrc.lastIndexOf("/*", clientSrc.indexOf("0.3.0 t4 (需求 11) 画廊位置 store"));
const posStoreEnd = clientSrc.lastIndexOf("/*", clientSrc.indexOf("0.3.0 t4 (需求 11) 实时状态 store"));
ok("0.5.0 t16：位置 store 那节能按节注释切出来（两段标记都在且顺序对）", posStoreStart > 0 && posStoreEnd > posStoreStart);
const posStore = new Function(`${clientSrc.slice(posStoreStart, posStoreEnd)}
return { getGalleryPosition, setGalleryPosition, subscribeGalleryPosition, galleryPositionChoice, GALLERY_POSITION_DEFAULT };`)();
eq("0.5.0 t16：模块 store 的缺省就是 dialog（缺省常量与初值是同一个值，不是两处各写一遍）",
	[posStore.GALLERY_POSITION_DEFAULT, posStore.getGalleryPosition()],
	["dialog", "dialog"]);
eq("0.5.0 t16：认值规则 —— strip/dialog 原样收，其余（undefined / 脏值）回落缺省 dialog；显式 fallback 仍可指",
	[posStore.galleryPositionChoice("strip"), posStore.galleryPositionChoice("dialog"), posStore.galleryPositionChoice(undefined), posStore.galleryPositionChoice("sideways"), posStore.galleryPositionChoice(undefined, "strip")],
	["strip", "dialog", "dialog", "dialog", "strip"]);
/* 1.0.1 需求⑤：认值函数照旧认这两个值（上面那条钉未动），但【store 自己不再采纳】——
   setGalleryPosition 退成空操作。下面这两条是这次需求的核心回归钉：谁交来 strip（老 settings.json
   里的残值、老 client-config 的兜底、老 web bundle 的直接调用、导入包里的旧键）都改不动位置。 */
posStore.setGalleryPosition("strip");
eq("1.0.1 需求⑤：setter 是空操作 —— 交来 strip 也切不动，位置恒为 dialog（放进会话流）", posStore.getGalleryPosition(), "dialog");
posStore.setGalleryPosition("sideways");
eq("1.0.1 需求⑤：脏值同样落不了地（连「先认值再丢」都不必走，值根本没进 store）", posStore.getGalleryPosition(), "dialog");
const posSeen = [];
posStore.subscribeGalleryPosition((value) => posSeen.push(value));
eq("0.5.0 t16：订阅首帧立刻拿到当前值（新挂载的组件不会先按旧缺省画一帧）", posSeen, ["dialog"]);
ok("1.0.1 需求⑤：设置页那枚 local state 已撤 —— 位置只剩 store 一处真值（双默认那个老毛病一并消掉）",
	!/const \[galleryPosition, setGalleryPositionValue\]/.test(clientSrc));

/* ---- 26. 0.7.0 需求⑤：回合尾画廊的视频格 = <video> 首帧 + 按 stage 的「二采」（真组件真按钮）---- */
/* 这一节没有桩：assetStageMapOf / videoThumbSrcOf 是标记块里那份真实现，AssetStage2Button 是客户端真源码
   切出来求值的真组件（0.8.1 需求1c：它不再往会话里发话，而是 POST 那条直跑路由），sendUser 桩留着做反证。
   两支视频都挂在同一回合的重抽产物账本里：一支 stage 1（还能推进）、一支 stage 2（已是二采结果）。 */
const videoRow1 = aRow("C:/out/clip.mp4", { kind: "video", stage: 1, duration: 6 });
const videoRow2 = aRow("C:/out/twice.mp4", { kind: "video", stage: 2, duration: 8 });
const twoPassReceipt = { id: "rr-video", ok: true, turnId: "7", paths: ["C:/out/clip.mp4", "C:/out/twice.mp4"], workflow: "wf", count: 2, seedUsed: 9, startedAt: "2026-01-01T00:00:00.000Z" };
const videoRender = renderGalleryTree({ sessionId: RUN_SESSION, turn: RUN_TURN, snapshot: runSnapshot, assetRows: [videoRow1, videoRow2], receiptRows: [twoPassReceipt], assetsOk: true, position: "strip", live: emptyLive });
const videoTreeNodes = (pred) => walkNodes(videoRender.root).filter((n) => n.type === "video" && pred(String((n.props || {}).src || "")));
eq("0.7.0 渲染层：视频格不再是图标，是一支 <video> 首帧（src = asset/raw + #t=0.1，只 preload 元数据，muted/playsInline/objectFit cover）",
  videoTreeNodes((src) => src === `${rawUrl("C:/out/clip.mp4")}#t=0.1`).map((n) => [n.props.preload, n.props.muted, n.props.playsInline, n.props.style && n.props.style.objectFit]),
  [["metadata", true, true, "cover"]]);
eq("0.7.0 渲染层：两支视频各出一格缩略图，取的都是各自那支原文件",
  [walkNodes(videoRender.root).filter((n) => n.type === "video").length, videoTreeNodes((src) => src === `${rawUrl("C:/out/twice.mp4")}#t=0.1`).length],
  [2, 1]);
eq("0.7.0 渲染层：缩略图在位时不再画 🎬 图标（图标只留给 onError 降级，见 verify-gallery-actions）",
  walkNodes(videoRender.root).some((n) => n.type === "span" && (n.children || []).includes("🎬 ")),
  false);
/* 0.8.1 需求1c：二采那颗按钮换成了组件，所以渲染层看到的不再是「button 节点」，而是画廊挂上去的
   AssetStage2Button 元素。三步都要钉：① 画廊给两支视频各挂一颗元素，并把这一格的 item / stage / sessionId
   交下去（筛选不在调用方，判定只有 stage2ButtonVisible 那一份）；② 亲手调开：stage 2 那颗渲染出 null，
   stage 1 那颗才是一枚真按钮；③ 点它 = 一次 POST 到直跑路由，会话里一条消息都不许多出来。 */
const stage2Elements = walkNodes(videoRender.root).filter((n) => n.type === videoRender.stage2ButtonComp);
eq("0.8.1 渲染层：两支视频各挂一颗二采元素（不在调用方筛掉，隐藏由组件自己判）", stage2Elements.length, 2);
const stage2For = (stage) => stage2Elements.map((n) => n.props || {}).find((p) => p.stage === stage) || null;
eq("0.8.1：那颗元素拿到的是这一格的 item / stage / sessionId（POST 要落到那一采所在的会话）",
  [stage2For(1).stage, stage2For(1).item && stage2For(1).item.path, stage2For(1).sessionId],
  [1, "C:/out/clip.mp4", RUN_SESSION]);
eq("0.8.1：stage 2 那一格也照样把 stage 交下去（隐藏判定不靠调用方猜字段）", [stage2For(2) ? stage2For(2).item.path : null], ["C:/out/twice.mp4"]);
eq("0.8.1 渲染层：stage 2 那格调开组件 = 什么都不渲染（已是二采结果，不给第二次推进）", videoRender.stage2Render(stage2For(2)), null);
const stage2Tree = videoRender.stage2Render(stage2For(1));
const stage2Buttons = stage2Tree ? walkNodes(stage2Tree).filter((n) => n.type === "button") : [];
eq("0.8.1 渲染层：stage 1 那格调开组件是一枚按钮，带那对唯一的 title/label 常量与「二采」二字",
  [stage2Buttons.length, stage2Buttons[0] ? stage2Buttons[0].props["aria-label"] : null, stage2Buttons[0] ? (stage2Buttons[0].children || []).join("") : null],
  [1, L.STAGE2_BUTTON_TITLE, L.STAGE2_BUTTON_LABEL]);
let stopped = 0;
if (stage2Buttons[0]) stage2Buttons[0].props.onClick({ stopPropagation: () => { stopped += 1; } });
eq("0.8.1 需求1c：点「二采」= 恰好一次 POST 到那条直跑路由，且不冒泡去开灯箱（stopPropagation 一次）",
  [videoRender.stage2Posts.length, stopped],
  [1, 1]);
eq("0.8.1：POST 的 body 只有 sessionId + 这支视频自己的 path（一采参数一个都不带，那些只在归档里）",
  JSON.parse(videoRender.stage2Posts[0] ? videoRender.stage2Posts[0].init.body : "{}"),
  { sessionId: RUN_SESSION, videoPath: "C:/out/clip.mp4" });
eq("0.8.1：POST 带 content-type: application/json（与 reveal / TTS 表单路由同一形状）",
  videoRender.stage2Posts[0] ? videoRender.stage2Posts[0].init.headers : null,
  { "content-type": "application/json" });
eq("0.8.1 需求1c：点击零对话回合 —— 会话那条通道到这儿仍然是空的（0.7.x 会发一句话进会话）", videoRender.sentTexts, []);
/* 请求在飞时再调一次组件（同一套 hook 槽位）：按钮禁用 + 文案换「二采中」，再点也不会排队第二次作业。 */
const busyButtons = walkNodes(videoRender.stage2Render(stage2For(1))).filter((n) => n.type === "button");
eq("0.8.1：请求期间按钮禁用并换加载态文案（防双击排两次 GPU 活）",
  [busyButtons[0] ? busyButtons[0].props.disabled : null, busyButtons[0] ? (busyButtons[0].children || []).join("") : null, busyButtons[0] ? busyButtons[0].props.title : null],
  [true, L.STAGE2_RUN_BUSY_LABEL, L.STAGE2_RUN_BUSY_TITLE]);
if (busyButtons[0]) busyButtons[0].props.onClick({ stopPropagation: () => {} });
eq("0.8.1：busy 守卫在组件里，不靠四个调用方各自记账（再点一次仍然只有那一次 POST）", videoRender.stage2Posts.length, 1);
eq("0.8.1 渲染层：组件自己那棵树里 button 没有套 button（非法 HTML 也点不进开窗）",
  stage2Tree ? walkNodes(stage2Tree).filter((n) => n.type === "button").some((b) => walkNodes(b).some((c) => c !== b && c.type === "button")) : null,
  false);
eq("0.7.0 不误伤：图片格照旧是 <img>（视频那两处改动没动图片分支）",
  [keyCount(runTree, "C:/out/a.png"), srcCount(runTree, "C:/out/a.png"), walkNodes(runTree).filter((n) => n.type === "video").length],
  [1, 1, 0]);
ok("0.7.0 接线：回合尾不再为 stage 另开请求（整个组件仍只有一处 /comfyui/assets?）",
  [...galleryCode.matchAll(/\/comfyui\/assets\?/g)].length === 1 && galleryCode.includes("assetStageMapOf(assetRows)"));

/* ---- 26. 0.8.7 t9：保存到会话之后，「重抽结果」那张不再消失（资产行 savedFrom 别名） ---- */
/* 真机 m00306：点「保存到会话」＝复制（lib/routes/assets.js:720-744，tmp 原件留在原地），随后
   GET /comfyui/assets 把 tmp 那一行【改写】成会话行（lib/routes/assets.js:616-622：path → 会话副本、
   saved:true、savedFrom → tmp 原件；0.7.1 需求⑥ 的既定契约）。可客户端所有锚点说的还是 tmp 那串
   （回执 paths / 实时组 files / 内联清单）⇒ 账本一重拉（重挂载、effect 重跑）就查不到行：
   retryAssetRows 空 ⇒ blockItems 空 ⇒ 「重抽结果 · N 张」连标题一起消失；matchAssetRows 空 ⇒ 交付行同样没了。
   修法只有两处、都在 client/index.js：assetRowIndexOf 给 tmp 原件补一个别名键（同一个 row 对象）、
   matchAssetRows 在既有两轮【之前】先认一次精确 savedFrom。先把两个纯函数钉住，再用真渲染钉「保存后仍出图」。 */
const SESS_R1 = "C:/sessions/sess-a/image/r1.png";
const TMP_R1 = "C:/retry/r1.png";
const savedRow = aRow(SESS_R1, { saved: true, savedFrom: TMP_R1, mtime: 1700, size: 2048 });
const savedIdx = H.assetRowIndexOf([savedRow]);
eq("0.8.7 t9: 会话副本自己的 path 照样建行（改写契约没被动）", savedIdx.get(SESS_R1) === savedRow, true);
ok("0.8.7 t9: tmp 原件那串命中【同一个】会话行对象（别名键，不是又造了一份行）", savedIdx.get(TMP_R1) === savedRow);
eq("0.8.7 t9: 一行只多一个别名键（不膨胀、不互相覆盖）", [...savedIdx.keys()], [SESS_R1, TMP_R1]);
eq("0.8.7 t9: 没有 savedFrom 的行 —— 账本行为与 0.8.6 一字不变", [...H.assetRowIndexOf([aRow("C:/out/a.png")]).keys()], ["C:/out/a.png"]);
eq("0.8.7 t9: savedFrom 与 path 同名 → 不多任何键，也不产生怪键", [...H.assetRowIndexOf([aRow(SESS_R1, { saved: true, savedFrom: SESS_R1 })]).keys()], [SESS_R1]);
eq("0.8.7 t9: savedFrom 空串 / 空白 / 非字符串 / null → 一个额外键都不加", [
	H.assetRowIndexOf([aRow(SESS_R1, { savedFrom: "" })]).size,
	H.assetRowIndexOf([aRow(SESS_R1, { savedFrom: "   " })]).size,
	H.assetRowIndexOf([aRow(SESS_R1, { savedFrom: 7 })]).size,
	H.assetRowIndexOf([aRow(SESS_R1, { savedFrom: null })]).size,
], [1, 1, 1, 1]);
eq("0.8.7 t9: 那个键已被先出现的行占着就不覆盖（账本里同时有 tmp 行与会话行时，tmp 键仍归 tmp 行）", (() => {
	const tmpFirst = aRow(TMP_R1);
	const rewritten = aRow(SESS_R1, { saved: true, savedFrom: TMP_R1 });
	const idx = H.assetRowIndexOf([tmpFirst, rewritten]);
	return [idx.size, idx.get(TMP_R1) === tmpFirst, idx.get(SESS_R1) === rewritten];
})(), [2, true, true]);
eq("0.8.7 t9: retryAssetRows —— 回执里的 tmp path 现在换回【会话副本行】（保存后那一块不再被过滤空）",
	H.retryAssetRows([aRcpt([TMP_R1])], savedIdx).map((row) => row.path), [SESS_R1]);
eq("0.8.7 t9: retryAssetRows 不误伤 —— 没保存过的行仍按自己的 path 命中，盘上没有的 path 仍不出格",
	H.retryAssetRows([aRcpt([TMP_R1, "C:/retry/gone.png"])], H.assetRowIndexOf([aRow(TMP_R1)])).map((row) => row.path), [TMP_R1]);
eq("0.8.7 t9: matchAssetRows 认 savedFrom —— 锚点是 tmp 那串时命中会话行（交付行不再跟着一起消失）",
	H.matchAssetRows([TMP_R1], [savedRow]).map((row) => row.path), [SESS_R1]);
eq("0.8.7 t9: matchAssetRows 一个 anchor 只产出一行 —— 锚点同时含 tmp 与会话 path 也只出 1 行（不重复出格）",
	H.matchAssetRows([TMP_R1, SESS_R1], [savedRow]).map((row) => row.path), [SESS_R1]);
eq("0.8.7 t9: 既有两轮的结果一字不变（精确 1 / 反斜杠后缀 1 / 两种拼写仍是两行 —— 都没有 savedFrom）",
	[H.matchAssetRows(["C:/out/a.png"], [aRow("C:/out/a.png")]).length,
		H.matchAssetRows(["C:\\out\\a.png"], [aRow("C:/out/a.png")]).length,
		H.matchAssetRows(["C:/out/a.png", "C:\\out\\a.png"], [aRow("C:/out/a.png")]).length],
	[1, 1, 2]);
eq("0.8.7 t9: 链式（保存后）—— known 认会话行 / retry 只剩那张会话行 / delivered 不再重复它", (() => {
	const idx = H.assetRowIndexOf([savedRow, aRow("C:/out/a.png")]);
	const known = H.onlyAssetItems([aRow(SESS_R1), aRow("C:/out/a.png"), aRow("C:/out/deleted.png")], idx);
	const retry = H.retryAssetRows([aRcpt([TMP_R1])], idx);
	const delivered = H.excludePaths(known, [...retry.map((row) => row.path), TMP_R1]);
	return [known.map((row) => row.path), retry.map((row) => row.path), delivered.map((row) => row.path)];
})(), [[SESS_R1, "C:/out/a.png"], [SESS_R1], ["C:/out/a.png"]]);
/* 渲染层：保存后的那一回合 —— 账本里只有会话行（path 是副本、savedFrom 是 tmp），回执锚仍是 tmp。
   真组件真渲染（同一个 renderGalleryTree 桩），按 src/key 数格子，并确认 tmp 那串在树里一次都不出现。 */
const savedRender = renderGalleryTree({ sessionId: RUN_SESSION, turn: RUN_TURN, snapshot: runSnapshot, assetRows: [savedRow], receiptRows: [runReceipt], assetsOk: true, position: "strip", live: emptyLive });
ok("0.8.7 t9 渲染层：保存到会话后「重抽结果」那块仍在（修复前 blockItems 为空 ⇒ 连标题一起消失，就是 m00306）",
	savedRender.root !== null && blockOf(savedRender.root, "retry-items") !== null && blockOf(savedRender.root, "receipts") !== null);
eq("0.8.7 t9 渲染层：重抽块里画的就是会话副本那一格（卡片 key 是 durable 路径，tmp 被清扫后图还在）",
	cardsUnder(blockOf(savedRender.root, "retry-items")), [SESS_R1]);
eq("0.8.7 t9 渲染层：那块的小标题仍在数得清（用户看得见的那行「重抽结果 · 1 张」）",
	JSON.stringify(savedRender.root).includes("重抽结果 · 1 张"), true);
eq("0.8.7 t9 渲染层：会话副本的 <img> 恰一张", srcCount(savedRender.root, SESS_R1), 1);
eq("0.8.7 t9 渲染层：整棵树不再出现 tmp 原件那串（0 格 / 0 key / 整棵树的 JSON 里也没有）",
	[srcCount(savedRender.root, TMP_R1), keyCount(savedRender.root, TMP_R1), JSON.stringify(savedRender.root).includes(TMP_R1)],
	[0, 0, false]);
eq("0.8.7 t9 渲染层：全树图总数＝1（既不重复出格，也没有空窗格）",
	walkNodes(savedRender.root).filter((node) => node.type === "img").length, 1);
/* 交付行那一半：锚点来自工具回执那句 Saved:（反斜杠拼写），行已被服务端改写成会话行 ⇒ 只有 savedFrom 能认回来 */
const TMP_A = "C:\\out\\a.png";
const SESS_A = "C:/sessions/sess-a/image/a.png";
const deliveredRender = renderGalleryTree({ sessionId: RUN_SESSION, turn: RUN_TURN, snapshot: runSnapshot, assetRows: [aRow(SESS_A, { saved: true, savedFrom: TMP_A })], receiptRows: [], assetsOk: true, position: "strip", live: emptyLive });
eq("0.8.7 t9 渲染层：交付行经 matchAssetRows 认回会话行 —— 只剩会话那一格、不重复",
	[blockOf(deliveredRender.root, "delivered") !== null, cardsUnder(blockOf(deliveredRender.root, "delivered")), srcCount(deliveredRender.root, SESS_A), srcCount(deliveredRender.root, TMP_A)],
	[true, [SESS_A], 1, 0]);
eq("0.8.7 t9 反向对照：同一份数据把 savedFrom 拿掉就查不到行（整格都不渲染 ⇒ 上面那两条钉不是白给的）",
	(() => {
		const noAlias = renderGalleryTree({ sessionId: RUN_SESSION, turn: RUN_TURN, snapshot: runSnapshot, assetRows: [aRow(SESS_A, { saved: true })], receiptRows: [], assetsOk: true, position: "strip", live: emptyLive });
		return [noAlias.root, srcCount(noAlias.root, SESS_A)];
	})(), [null, 0]);
eq("0.8.7 t9 纪律：保存后仍然只有那一次资产 GET + 一次回执 GET（别名不靠额外请求，纯在既有账本里认）",
	[savedRender.fetchUrls.filter((url) => url.startsWith("/comfyui/assets?")).length, savedRender.fetchUrls.filter((url) => url.startsWith("/comfyui/receipts?")).length, deliveredRender.fetchUrls.filter((url) => url.startsWith("/comfyui/assets?")).length],
	[1, 1, 1]);

console.log(failed === 0 ? `ALL PASS (${passed} checks)` : `FAILED (${passed} passed, ${failed} failed)`);
process.exit(failed === 0 ? 0 : 1);
