#!/usr/bin/env node
/* dsh-comfyui 0.8.0 t3 —— 客户端「显示与拖拽走显示副本」的离线断言。
 *
 * 对着 t3 的七条验收里的【纯函数】那一半：
 *   ① 四处显示地址一律优先 displayPath，缺失或 scaled=false 回退原图 raw（视频/音频不动）；
 *   ② 灯箱那行「当前显示 2048px 显示副本（X MB）——拖动携带这张；原图 Y MB，见『另存为』/『在资源管理器中显示』」；
 *   ③ 另存为与 reveal 只读资产行的 originPath，绝不从副本文件名剥后缀反推；
 *   ④ 徽标「缩图」只在 scaled=true 出现，title 给原图字节/像素 + 副本字节/长边；
 *   ⑤ 0.7.8 的剪贴板绕行（按钮 + pasteNotes）全文件 0 命中；
 *   ⑥ 只保留原生拖拽：startDrag 对图片直接 return，图片卡片外层不再声明 draggable。
 *
 * 手法跟 verify-gallery-actions.mjs 一致：把 client/index.js 里那段标记块切出来 new Function 求值
 * 【真实现】（不抄副本），所以这里断言的就是面板真正调用的那份逻辑。装配点（四处 <img> 的 src、
 * 徽标、说明行、reveal/另存为的取径、卡片 draggable）在 §9 用源码钉补齐；面板行为求值与拖动契约
 * 在 tests/verify-asset-drag-resize.mjs §16/§20/§21。零网络、零落盘。
 */
import fs from "node:fs";
import path from "node:path";
import url from "node:url";

const here = path.dirname(url.fileURLToPath(import.meta.url));
const clientSrc = fs.readFileSync(path.join(here, "..", "client", "index.js"), "utf8");

let pass = 0;
const failures = [];
const ok = (a, b) => {
	const swapped = typeof a === "string";
	const cond = swapped ? b : a;
	const msg = swapped ? a : String(b);
	if (cond === true) pass += 1;
	else failures.push(msg);
};
const eq = (msg, a, b) => ok(JSON.stringify(a) === JSON.stringify(b), `${msg}\n    期望 ${JSON.stringify(b)}\n    实得 ${JSON.stringify(a)}`);
const has = (msg, needle, where) => ok(where.includes(needle), `${msg}\n    片段里找不到：${needle}`);
const section = (title) => console.log(`\n--- ${title} ---`);
const sliceBetween = (startNeedle, endNeedle, from = 0) => {
	const a = clientSrc.indexOf(startNeedle, from);
	const b = clientSrc.indexOf(endNeedle, a + startNeedle.length);
	ok(`${JSON.stringify(startNeedle)} 与 ${JSON.stringify(endNeedle)} 的边界都在（锚点没漂）`, a > 0 && b > a);
	return { start: a, end: b, code: a > 0 && b > a ? clientSrc.slice(a, b) : "" };
};

/* ---- 1. 求值：live-draw helper 块里的 0.8.0 副本纯函数 ---- */
section("1. 0.8.0 副本纯函数段（唯一一份判定与文案）");
const LM = sliceBetween("/* ---- 0.3.0 live-draw helpers", "/* ---- /live-draw helpers ---- */");
const stripComments = (code) => code.replace(/\/\*[\s\S]*?\*\//g, "");
const T = new Function(`${stripComments(LM.code)}
	return { ASSET_THUMB_SRC_ROUTE, ASSET_THUMB_BUILD_ROUTE, assetOriginPathOf, assetThumbSrcOf, assetDisplaySrcOf, assetThumbFactsMapOf, assetThumbFactsOf, assetItemWithThumbFacts, thumbBadgeVisible, thumbMegabytesOf, thumbBytesTextOf, thumbSideOf, thumbPixelsTextOf, thumbBadgeTitleOf, thumbDisplayNoteOf, thumbBuildBodyOf, assetRawSrcOf, assetRevealBodyOf, fileBaseOf };`)();

// 服务端契约（lib/routes/assets.js:49/52）—— 地址写错就是 404，这里钉死
eq("路由常量与服务端 ASSET_THUMB_SRC_ROUTE_PATH / ASSET_THUMB_BUILD_ROUTE_PATH 一字不差", [T.ASSET_THUMB_SRC_ROUTE, T.ASSET_THUMB_BUILD_ROUTE], ["/comfyui/assets/thumb-src", "/comfyui/assets/thumb-build"]);

// 一条典型的 scaled=true 资产行（t2 的 attachThumbFacts 七键 + 原有 path/size/width/height）
const WIN = "D:\\store\\sess-1\\image\\qwen2.1_00003_.jpg";
const COPY = "D:\\store\\sess-1\\thumb\\qwen2.1_00003_.png";
const ROW = { path: WIN, name: "qwen2.1_00003_.jpg", kind: "image", size: 20971520, width: 3000, height: 2000, saved: false, originPath: WIN, originBytes: 20971520, scaled: true, displayPath: COPY, displayBytes: 1258291, displayWidth: 2048, displayHeight: 1365 };

/* ---- 2. 原图路径只认 originPath ---- */
section("2. assetOriginPathOf：配对只能读服务端给的那份");
eq("有 originPath 就用它", T.assetOriginPathOf(ROW), WIN);
eq("没有 originPath（dock 实时件 / 旧行为）⇒ path 自己就是原图", T.assetOriginPathOf({ path: WIN }), WIN);
eq("originPath 是空串 ⇒ 退回 path，不留一个空地址", T.assetOriginPathOf({ path: WIN, originPath: "" }), WIN);
eq("两个都不是字符串 ⇒ 空串（调用方自己决定不画）", [T.assetOriginPathOf({ path: 3, originPath: null }), T.assetOriginPathOf(null), T.assetOriginPathOf("x")], ["", "", ""]);
eq("reveal 的请求体也从 originPath 出（同一个取径，两处不许各写一份）", T.assetRevealBodyOf(T.assetOriginPathOf({ path: WIN, originPath: WIN })), { path: WIN });

/* ---- 3. 副本地址：thumb-src 是 prefix 路由，段里只能是副本文件名 ---- */
section("3. assetThumbSrcOf：URL 形状 + 只有真副本才发");
eq("scaled=true ⇒ thumb-src/<副本文件名>?path=<原图>", T.assetThumbSrcOf(ROW), `/comfyui/assets/thumb-src/${encodeURIComponent("qwen2.1_00003_.png")}?path=${encodeURIComponent(WIN)}`);
eq("撞名回退那种名字（a.jpg.png）照抄进段里，绝不剥后缀", T.assetThumbSrcOf({ ...ROW, displayPath: "D:\\store\\sess-1\\thumb\\qwen2.1_00003_.jpg.png" }), `/comfyui/assets/thumb-src/${encodeURIComponent("qwen2.1_00003_.jpg.png")}?path=${encodeURIComponent(WIN)}`);
eq("路径里的反斜杠只取 basename（Windows 绝对路径不会整条塞进 URL 段）", T.fileBaseOf(COPY), "qwen2.1_00003_.png");
eq("scaled=false ⇒ null（调用方必须走 raw 回退）", T.assetThumbSrcOf({ ...ROW, scaled: false }), null);
eq("scaled 缺失（服务端没给 / 取数失败）⇒ null", T.assetThumbSrcOf({ ...ROW, scaled: undefined }), null);
eq("scaled=true 但没有 displayPath ⇒ null（脏事实不能造出一个 404 地址）", T.assetThumbSrcOf({ ...ROW, displayPath: "" }), null);
eq("scaled=true 但没有原图配对 ⇒ null", T.assetThumbSrcOf({ displayPath: COPY, scaled: true }), null);

/* ---- 4. 显示地址：有副本=副本，没副本=原图 raw ---- */
section("4. assetDisplaySrcOf：四处的 src 只有这一个出处");
eq("有副本 ⇒ 副本地址", T.assetDisplaySrcOf(ROW), T.assetThumbSrcOf(ROW));
eq("无副本 ⇒ 原图 raw（等价于 0.7.8 的行为）", T.assetDisplaySrcOf({ ...ROW, scaled: false, displayPath: null }), `/comfyui/assets/raw?path=${encodeURIComponent(WIN)}`);
eq("只有 path 的 item（账本没到货）⇒ raw(path)", T.assetDisplaySrcOf({ path: WIN }), `/comfyui/assets/raw?path=${encodeURIComponent(WIN)}`);
eq("originPath 与 path 不同 ⇒ raw 用 originPath（已保存的行原图在会话侧，副本名不可反推）", T.assetDisplaySrcOf({ path: "D:\\store\\sess-1\\thumb\\a.png", originPath: WIN, scaled: false }), `/comfyui/assets/raw?path=${encodeURIComponent(WIN)}`);

/* ---- 5. 列表行 → path→副本事实 ---- */
section("5. assetThumbFactsMapOf / assetThumbFactsOf");
const rows = [
	ROW,
	{ path: "D:\\store\\sess-1\\video\\clip.mp4", kind: "video", size: 9, scaled: true, displayPath: COPY },
	{ path: "D:\\store\\sess-1\\image\\plain.png", kind: "image", size: 4096, width: 800, height: 600 },
	{ path: "", kind: "image", scaled: true },
	{ path: "D:\\store\\sess-1\\image\\saved.jpg", kind: "image", size: 100, originPath: WIN, originBytes: 20971520, scaled: true, displayPath: "D:\\store\\sess-1\\thumb\\saved.png", displayBytes: 500, displayWidth: 1600, displayHeight: 1067 },
];
const FM = T.assetThumbFactsMapOf(rows);
eq("非图片行、脏 path 的行都不进表（脏数据休想把显示地址指歪）", [...FM.keys()], ["D:\\store\\sess-1\\image\\qwen2.1_00003_.jpg", "D:\\store\\sess-1\\image\\plain.png", "D:\\store\\sess-1\\image\\saved.jpg"]);
const f1 = T.assetThumbFactsOf(FM, WIN);
eq("七个键齐（服务端 attachThumbFacts 的形状）", Object.keys(f1).sort(), ["displayBytes", "displayHeight", "displayPath", "displayWidth", "originBytes", "originHeight", "originPath", "originWidth", "path", "scaled"]);
eq("scaled 只认真 true", [f1.scaled, T.assetThumbFactsOf(FM, "D:\\store\\sess-1\\image\\plain.png").scaled], [true, false]);
eq("originBytes 缺失 ⇒ 回退行自己的 size（徽标 title 才有量级可给）", T.assetThumbFactsOf(FM, "D:\\store\\sess-1\\image\\plain.png").originBytes, 4096);
eq("原图宽高取行的 width/height，副本宽高取 displayWidth/Height", [f1.originWidth, f1.originHeight, f1.displayWidth, f1.displayHeight], [3000, 2000, 2048, 1365]);
eq("副本宽高缺失 ⇒ null（文案里写「尺寸未知」，绝不写 NaN）", T.assetThumbFactsOf(FM, "D:\\store\\sess-1\\image\\plain.png").displayWidth, null);
eq("表里没有这条 / 表不是 Map ⇒ undefined", [T.assetThumbFactsOf(FM, "D:\\nope.png"), T.assetThumbFactsOf(null, WIN), T.assetThumbFactsOf(undefined, undefined)], [undefined, undefined, undefined]);

/* ---- 6. 把事实并进只有 path 的 item（两个画廊那边）---- */
section("6. assetItemWithThumbFacts：只补不覆盖");
const merged = T.assetItemWithThumbFacts({ path: WIN, name: "qwen2.1_00003_.jpg", kind: "image", live: true }, f1);
eq("补上了副本事实 ⇒ 显示走副本、动作走原图", [T.assetDisplaySrcOf(merged) === T.assetThumbSrcOf(ROW), T.assetOriginPathOf(merged)], [true, WIN]);
eq("item 自带的同名键不被覆盖（托盘的行对象本来就有全套七键）", T.assetItemWithThumbFacts({ path: WIN, scaled: false, displayPath: "" }, f1).scaled, false);
eq("facts 缺失 ⇒ 只补 originPath，显示与动作等同 0.7.8", T.assetItemWithThumbFacts({ path: WIN, kind: "image" }, undefined), { path: WIN, kind: "image", originPath: WIN });
eq("非对象 item 原样返回（不给 undefined 造属性）", [T.assetItemWithThumbFacts(null, f1), T.assetItemWithThumbFacts("x", f1)], [null, "x"]);

/* ---- 7. 徽标可见性与数字 ---- */
section("7. 徽标「缩图」的判据与数字");
eq("徽标只认 scaled===true（scaled=false / 缺失 / 脏值都不出）", [T.thumbBadgeVisible(ROW), T.thumbBadgeVisible({ ...ROW, scaled: false }), T.thumbBadgeVisible({ path: WIN }), T.thumbBadgeVisible(null)], [true, false, false, false]);
eq("MB 数字保留一位小数（20 MiB ⇒ 20.0）", [T.thumbMegabytesOf(20971520), T.thumbMegabytesOf(1258291)], ["20.0", "1.2"]);
eq("读不出来的字节 ⇒ \"?\" / 「大小未知」，绝不 NaN", [T.thumbMegabytesOf(undefined), T.thumbBytesTextOf(null), T.thumbBytesTextOf(20971520)], ["?", "大小未知", "20.0 MB"]);
eq("副本长边取 displayWidth/displayHeight 里大的那个", [T.thumbSideOf(ROW), T.thumbSideOf({ displayWidth: 1280, displayHeight: 2048 }), T.thumbSideOf({}), T.thumbSideOf(null)], [2048, 2048, 0, 0]);
eq("原图像素文案", [T.thumbPixelsTextOf(3000, 2000), T.thumbPixelsTextOf(0, 0), T.thumbPixelsTextOf(null, 2000)], ["3000×2000", "尺寸未知", "尺寸未知"]);
const title = T.thumbBadgeTitleOf(ROW);
has("徽标 title 给原图字节", "原图 20.0 MB", title);
has("徽标 title 给原图像素", "3000×2000", title);
has("徽标 title 给副本字节与长边", "显示副本 1.2 MB / 长边 2048px", title);
has("徽标 title 点名两个原图出口", "「另存为」与「在资源管理器中显示」取的是原图", title);
eq("scaled=false 没有 title（验收④：不出徽标也不提示）", T.thumbBadgeTitleOf({ ...ROW, scaled: false }), "");
has("托盘的行自带 width/height ⇒ title 用的是它们（不是只有并进来事实的那种才有线）", "3000×2000", title);
has("画廊那边并进来的 originWidth/originHeight 同样进 title", "3000×2000", T.thumbBadgeTitleOf(merged));

/* ---- 8. 灯箱那一行说明（验收②）---- */
section("8. thumbDisplayNoteOf：把「拖动携带的就是这张」说清楚");
const note = T.thumbDisplayNoteOf(ROW);
eq("整句措辞就是验收② 那一句（数字来自服务端事实）", note, "当前显示 2048px 显示副本（1.2 MB）——拖动携带这张；原图 20.0 MB，见『另存为』/『在资源管理器中显示』");
has("副本宽高读不出来时不写 NaN", "当前显示 显示副本（? MB）", T.thumbDisplayNoteOf({ scaled: true, originBytes: 20971520 }));
eq("无副本 ⇒ 空串（不显示这一行）", T.thumbDisplayNoteOf({ ...ROW, scaled: false }), "");
eq("长边拿不到 ⇒ 也不硬编一个 2048 给人看", T.thumbDisplayNoteOf({ ...ROW, displayWidth: null, displayHeight: null }), "当前显示 显示副本（1.2 MB）——拖动携带这张；原图 20.0 MB，见『另存为』/『在资源管理器中显示』");
eq("懒生成请求体只带原图 path（闸门与配额全在服务端）", T.thumbBuildBodyOf(WIN), { path: WIN });

/* ---- 9. 装配点源码钉（四处 <img> + 徽标 + 说明行 + 两个原图出口 + 拖拽）---- */
section("9. 装配点：四处显示副本、视频/音频沿用原路径、卡片外层不再 draggable");
const imgCalls = (clientSrc.match(/src: assetDisplaySrcOf\(/g) || []).length;
ok(`四处 <img> 的 src 都出自 assetDisplaySrcOf（实得 ${imgCalls} 处 ≥4）`, imgCalls >= 4);
  /* 1.0.0 t24 需求2（用户 m04708，队长 m04710/m04886 转述）：托盘这一面的拖拽整体下线 ⇒ 这两处从
     「显式可拖」改成「显式不可拖」。显示地址仍是显示副本（assetDisplaySrcOf），这一点一格没动。 */
  has("托盘卡片预览（1.0.0 起不可拖）", 'if (item.kind === "image") return h("img", { src: assetDisplaySrcOf(item), alt: item.name, draggable: false', clientSrc);
  has("托盘自己的灯箱（1.0.0 起不可拖）", 'h("img", { src: assetDisplaySrcOf(open), alt: open.name, draggable: false', clientSrc);
has("共享灯箱（两处画廊点开的那张）", "h(\"img\", { src: assetDisplaySrcOf(item), alt: item.name, onError: actions ? actions.onMediaError : undefined", clientSrc);
has("内联画廊图片格", 'h("img", { src: assetDisplaySrcOf(item), alt: name, loading: "lazy"', clientSrc);
has("回合尾画廊图片格", 'h("img", { src: assetDisplaySrcOf(item), alt: item.name, loading: "lazy"', clientSrc);
eq("全文件不再有手拼的 <img> raw 地址（显示地址只有一个出处）", (clientSrc.match(/h\("img", \{ src: `\/comfyui\/assets\/raw\?path=/g) || []).length, 0);
const imgRaw = clientSrc.split("\n").filter((line) => line.includes('h("img"') && line.includes("assetRawSrcOf(")).length;
eq("没有任何一行 <img> 还直接指向原图 raw（图片一律 assetDisplaySrcOf；raw 只在它内部作为回退存在）", imgRaw, 0);
const mediaRaw = (clientSrc.match(/src: assetRawSrcOf\(/g) || []).length;
ok(mediaRaw >= 6, `视频/音频沿用原路径：assetRawSrcOf 仍是它们的地址出处（dock 实时件 + 三处 video + 三处 audio，实得 ${mediaRaw} 处）`);
has("灯箱那行说明在共享灯箱里（两处画廊共用）", "thumbDisplayNoteOf(item)", clientSrc);
has("灯箱那行说明也在托盘自己的灯箱里", "thumbDisplayNoteOf(open)", clientSrc);
has("徽标只由 thumbBadgeVisible 决定", "thumbBadgeVisible(item)", clientSrc);
has("徽标那颗 chip 的 title 就是原图/副本两边的量级", 'h("span", { style: chipStyle, title: thumbBadgeTitleOf(item) }, "缩图")', clientSrc);
has("reveal 读 originPath", "const target = assetOriginPathOf(item);", clientSrc);
has("「另存为…」下载原图字节（绝不下载副本）", 'window.fetch(assetRawSrcOf(assetOriginPathOf(item) || item.path), { cache: "no-store" })', clientSrc);
  eq("卡片外层不再按 kind 分档声明可拖（1.0.0 t24：整块托盘都不发起拖拽）", clientSrc.includes('draggable: item.kind === "image" ? undefined : "true",'), false);
has("startDrag 对图片仍然直接 return（只保留原生拖拽）", 'if (item.kind === "image") return;', clientSrc);
eq("0.7.8 的剪贴板绕行不留痕迹：按钮文案 / 实现 / 提示状态全文件 0 命中", ["复制缩略图", "copyShrunkForPaste", "pasteNotes", "setPasteNote"].map((needle) => clientSrc.includes(needle)), [false, false, false, false]);
  ok(`托盘这一面显式关掉拖拽：draggable:false 至少七处（实得 ${(clientSrc.match(/draggable: false/g) || []).length}）`, (clientSrc.match(/draggable: false/g) || []).length >= 7);

console.log(`\n${pass}/${pass + failures.length} assertions passed`);
if (failures.length > 0) {
	for (const f of failures) console.error(`FAIL: ${f}`);
	console.error(`${failures.length} FAILURES`);
	process.exit(1);
}
