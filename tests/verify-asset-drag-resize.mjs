#!/usr/bin/env node
/* tests/verify-asset-drag-resize.mjs — 0.7.1 需求⑦ (t7)：托盘里 >宿主上限的图，拖动时自动缩
 *
 * 用户 D3 裁决 = 拖动时自动缩图（托盘不加 resize 按钮）；队长补充：附件名加 `-preview` 后缀
 * （免得跟资产本身同名混淆），目标长边从 2048 起，编码后仍超限就依次 1536 / 1024 / 768（最多四档，
 * 不做复杂反推），编码首选 image/webp（留 alpha），webp 不可用退白底 jpeg（先铺白再画，透明区不黑），
 * 再失败退原图 —— 原样进 DataTransfer 让宿主弹它自己的「每张图必须小于 X MB」，我们不静默失败。
 *
 * 本套件真跑逻辑，不是 grep：把 client/index.js 里那段 DOM-free 的 drag-shrink 纯函数块用
 * new Function 求值出来，喂桩 createImageBitmap / canvas / toBlob，断言阈值判定、四档降级顺序、
 * webp→jpeg→原图回退、文件名后缀、失败文案里的尺寸与上限数字。
 *
 * 面板接线（prefetchBlob 里 void prepareDragShrink、startDrag 同步 items.add 取 dragShrunkKey 副本、
 * 卡片 meta 与灯箱头部各一行提示）也在 §11 与 §14 里真求值：桩 React hooks / window.fetch /
 * document.createElement / DataTransfer，断言未超限件行为逐字不变、副本命中用 -preview 名、
 * 失败与未就绪都有含 MB 数字的提示且原件不被删、add 全在同步段里完成。
 *
 * t20（t12 复核的三条）补了 §11b、§12、§13：预缩链路只对 kind==="image" 开放（§11b 那组：超限的
 * video/audio/无 kind 卡片零画布、零上限请求、零提示，原件仍可拖，同一面板里图片卡片照旧预缩）、
 * 一次 canvas.toBlob 有超时上限且位图在 finally 里释放（§12 用换掉 setTimeout 的第二个求值实例
 * 数钟：只挂一条、结果到手就 clearTimeout、钟到点给 null ⇒ ladder 照常收尾）、GIF 动图解不开时
 * 措辞不许说「已损坏」（§13 钉新旧两句的分流）。
 *
 * 0.8.0（t3 客户端接显示副本）把 §20 从「0.7.8 的剪贴板绕行」翻成「那条绕行已整体删除」的负钉，
 * 并新增 §21：四处显示地址一律优先显示副本（assetDisplaySrcOf 是唯一出处、画廊不再手拼 raw）、
 * 灯箱那行副本说明在两处、另存为与 reveal 只读资产行的 originPath、徽标「缩图」由 scaled===true
 * 把关、图片卡片外层不再声明 draggable、懒生成只对「图片且还没副本」的行排队。纯函数的行为求值
 * （assetThumbSrcOf / assetDisplaySrcOf / 副本事实表 / 两行文案）在 tests/verify-thumb-display.mjs。
 *
 * 离线：不连 ComfyUI，不写盘（本文件只 readFileSync 被测源码）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const CLIENT_SRC = readFileSync(join(import.meta.dirname, "..", "client", "index.js"), "utf8");
/* 0.8.0 发版：这里的版本期望从 package.json 派生，不再钉 0.x.y 字面量——发版只动三处版本钉
   （package.json / CARD_ART_ASSET_REV / CLIENT_DIAG_VERSION），本套件跟着走，不必再逐条迁移。
   「三处同源」这个不变量本身由 tests/verify-client-report.mjs:95 与 tests/verify-card-art.mjs §8/§8b 钉。 */
const PKG_VERSION = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")).version;

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const match = (value, re, what) => ok(re.test(String(value)), `${what} —— 期望匹配 ${re}，实得 ${JSON.stringify(String(value))}`);
const section = (title) => console.log(`\n--- ${title} ---`);

/* ---------- 取块 ---------- */
const START = "/* ---- 0.7.1 需求⑦ drag-shrink helpers";
const END = "/* ---- /0.7.1 需求⑦ drag-shrink helpers";
const startAt = CLIENT_SRC.indexOf(START);
const endAt = CLIENT_SRC.indexOf(END);
ok(startAt > 0, "client/index.js 里有 0.7.1 需求⑦ 的 drag-shrink marker（跟 asset-tray 块一样可被切片求值）");
ok(endAt > startAt, "marker 有闭合那一半");
const block = CLIENT_SRC.slice(startAt, endAt);
const H = new Function(`
${block}
return { DRAG_SHRINK_SIDES, DRAG_SHRINK_QUALITY, DRAG_PREVIEW_SUFFIX, DRAG_SHRUNK_SUFFIX, dragShrunkKey, dragImageLimitBytes, dragNeedsShrink, dragItemTooLarge, dragTargetSides, dragImagePixelLimit, dragImageDimensionLimit, DRAG_ENCODE_PREFERENCE, dragPreviewMimes, dragTargetSize, dragPreviewName, dragMimeOfName, dragFileType, DRAG_MIME_BY_EXT, dragMegabytes, dragShrinkFailureNote, dragCloseBitmap, dragLooksGif, dragGifSkipNote, DRAG_ENCODE_TIMEOUT_MS, dragEncodeBlob, dragEncodeOnce, shrinkBlobForDrag };
`)();
ok(H.dragShrunkKey("store/tmp/a.png").startsWith("store/tmp/a.png"), "预缩副本键 = 原件键 + 后缀（blobCache 的两个键里，原件那条永远不被副本顶掉）");
ok(H.dragShrunkKey("store/tmp/a.png") !== "store/tmp/a.png", "副本键与原件键不是同一个（一份 blobCache 装两个物件，互不覆盖）");
ok(H.dragShrunkKey(null).length > 0 && H.dragShrunkKey(null).endsWith("shrunk"), "path 缺失也不炸（副本键仍可判）");
eq(H.DRAG_SHRUNK_SUFFIX, ":shrunk", "副本键的分隔符就是单冒号 + shrunk：这是只进 blobCache 的本地 Map 键后缀，跟服务端、跟附件名都无关（附件名那条是 -preview）");
ok(!H.DRAG_SHRUNK_SUFFIX.includes(String.fromCharCode(0)), "分隔符里没有不可见字符（0x00 曾把整个文件判成二进制，harness 与 node 都读不动）");

section("1. 上限只认宿主给的那两把字节闸门");
eqJson(H.dragImageLimitBytes({ maxImageBytes: 20971520, maxMessageImageBytes: 16777216 }), 16777216, "取 min：整条消息总量更小时以它为准");
eq(H.dragImageLimitBytes({ maxImageBytes: 8388608 }), 8388608, "只给单张上限就用它");
eq(H.dragImageLimitBytes({ maxMessageImageBytes: 1048576 }), 1048576, "只给消息总量也能用（宿主形状不固定）");
eq(H.dragImageLimitBytes({ maxImagesPerMessage: 4 }), null, "maxImagesPerMessage 是「张数」闸门，不参与字节阈值 ⇒ null");
eq(H.dragImageLimitBytes({ maxImageBytes: 0, maxMessageImageBytes: -5 }), null, "0 / 负数不是上限（否则宿主一个脏值就让所有图都被缩）");
eq(H.dragImageLimitBytes({ maxImageBytes: null, maxMessageImageBytes: null }), null, "两把都是 null ⇒ 没有阈值");
eq(H.dragImageLimitBytes(null), null, "imageLimits 缺失 ⇒ null");
eq(H.dragImageLimitBytes("20971520"), null, "不是对象 ⇒ null");
eq(H.dragNeedsShrink(21799865, { maxImageBytes: 20971520 }), true, "超过阈值 ⇒ 要缩（用户报的那对数）");
eq(H.dragNeedsShrink(20971520, { maxImageBytes: 20971520 }), false, "刚好等于阈值不缩（闸门是 >，不是 ≥）");
eq(H.dragNeedsShrink(1024, { maxImageBytes: 20971520 }), false, "小图 ⇒ 不缩");
eq(H.dragNeedsShrink(21799865, null), false, "没有阈值 ⇒ 一律不缩（宁可不缩，也不自己编一个上限）");
eq(H.dragNeedsShrink(21799865, { maxImageBytes: 20971520, maxMessageImageBytes: 8388608 }), true, "两把闸门里取小的那把（消息总量 8 MiB 更严）");
eq(H.dragNeedsShrink(9000000, { maxImageBytes: 20971520, maxMessageImageBytes: 8388608 }), true, "单张看着没事、按整条消息算已经超 ⇒ 也要缩");
eq(H.dragNeedsShrink(Number.NaN, { maxImageBytes: 20971520 }), false, "size 读不出来 ⇒ 不缩（不拿 NaN 去比较）");
eq(H.dragMegabytes(21799865), "20.8", "MB 数字给人看的形式（失败文案里要用）");
eq(H.dragMegabytes(Number.NaN), "?", "读不出的字节数不打成 NaN");

section("2. 目标尺寸：长边从 2048 起，等比，不放大");
eqJson(H.DRAG_SHRINK_SIDES, [2048, 1536, 1024, 768], "四档降级顺序写死（队长裁决：先 2048，超限依次 1536/1024/768）");
eq(H.DRAG_SHRINK_QUALITY, 0.85, "编码质量 0.85");
eq(H.DRAG_PREVIEW_SUFFIX, "-preview", "附件名后缀 -preview");
eqJson(H.dragTargetSize(3000, 2000, 2048), { width: 2048, height: 1365, scaled: true }, "3000x2000 @2048 ⇒ 等比 2048x1365");
eqJson(H.dragTargetSize(2000, 3000, 1536), { width: 1024, height: 1536, scaled: true }, "竖图同样按长边算");
eqJson(H.dragTargetSize(1200, 900, 2048), { width: 1200, height: 900, scaled: false }, "本来比 2048 小 ⇒ 只换编码，一个像素都不糊");
eqJson(H.dragTargetSize(1, 1, 768), { width: 1, height: 1, scaled: false }, "极端小图不放大");
eq(H.dragTargetSize(0, 2000, 2048), null, "宽/高非正 ⇒ null（解出来的位图坏了，别再往下编）");
eq(H.dragTargetSize(3000, 2000, 0), null, "档位非正 ⇒ null");
eq(H.dragTargetSize(3000, 2000, 768).width, 768, "最软一档也按长边 768 收");

section("3. 附件名：-preview 后缀 + 跟随实际 mime");
eq(H.dragPreviewName("shot.png", "image/webp"), "shot-preview.webp", "png 资产缩成 webp ⇒ shot-preview.webp");
eq(H.dragPreviewName("shot.png", "image/jpeg"), "shot-preview.jpg", "退 jpeg ⇒ 扩展名跟着变 jpg");
eq(H.dragPreviewName("shot.webp", "image/webp"), "shot-preview.webp", "本来就是 webp ⇒ 仍加后缀，不跟原名撞");
eq(H.dragPreviewName("a.b.tar.gz", "image/webp"), "a.b.tar-preview.webp", "多点文件名只切最后一个点；扩展名一律跟实际编码走（不保留原 .gz 这种对不上的后缀）");
eq(H.dragPreviewName("noext", "image/webp"), "noext-preview.webp", "无扩展名的名字也能派生");
eq(H.dragPreviewName("shot.png", "application/octet-stream"), "shot-preview", "mime 认不出来就不带扩展名（不瞎猜 .bin）");
eq(H.dragPreviewName("", "image/webp"), "-preview.webp", "空名字不炸");

section("4. 失败文案：必须带尺寸与上限数字（用户要能看懂为什么被拒）");
match(H.dragShrinkFailureNote(21799865, 8388608, "decode", []), /20\.8 MB/, "解不开那条要报出原图大小");
match(H.dragShrinkFailureNote(21799865, 8388608, "decode", []), /8\.0 MB/, "…以及宿主上限");
match(H.dragShrinkFailureNote(21799865, 8388608, "decode", []), /解不开/, "解不开要说「解不开」（损坏图跟「太大」是两回事）");
match(H.dragShrinkFailureNote(21799865, 8388608, "no-canvas", []), /canvas/, "没有 canvas 的环境要说环境不支持");
match(H.dragShrinkFailureNote(21799865, 8388608, "no-canvas", []), /8\.0 MB/, "同样带上限数字");
const failNote = H.dragShrinkFailureNote(21799865, 8388608, "oversize", [{ side: 768, mime: "image/jpeg", bytes: 9000000, width: 768, height: 512 }]);
match(failNote, /20\.8 MB/, "四档都超限：先报原图大小");
match(failNote, /8\.0 MB/, "…宿主上限…");
match(failNote, /8\.6 MB/, "…已经缩到的实际值（末档结果，不是凭空说「失败了」）");
match(failNote, /768/, "…以及最软那一档的长边");
match(failNote, /按原图送出|原图/, "并且说清楚拖过去会按原图送出、由宿主拒收（不静默）");

/* ---------- 桩：canvas / toBlob ---------- */
const hostStub = (plan, opts = {}) => {
	const drawn = [];
	const encoded = [];
	const canvases = [];
	const state = { decodeCalls: 0, bitmap: null, bitmapClosed: false };
	let step = 0;
	const host = {
		// 编码超时上限（t20 F2）：测试把它压到几十毫秒，不用真等 4s × 八档
		encodeTimeoutMs: opts.encodeTimeoutMs,
		createImageBitmap: async () => {
			state.decodeCalls += 1;
			if (opts.decodeThrows) throw new Error("decode exploded");
			if (opts.decodeBadDims) return { width: 0, height: 0, close() { state.bitmapClosed = true; } };
			if (opts.decodeNoDims) return { close() { state.bitmapClosed = true; } };
			state.bitmap = {
				width: opts.w ?? 3000,
				height: opts.h ?? 2000,
				closed: false,
				close() { state.bitmapClosed = true; },
			};
			return state.bitmap;
		},
		makeCanvas: (width, height) => {
			const canvas = {
				width,
				height,
				getContext: (kind) => {
					const rec = { kind, width, height, fillStyle: null, fillRect: false, draw: null };
					drawn.push(rec);
					return {
						set fillStyle(value) { rec.fillStyle = value; },
						get fillStyle() { return rec.fillStyle; },
						fillRect() { rec.fillRect = true; },
						drawImage(img, x, y, w, h) { rec.draw = { x, y, width: w, height: h, srcW: img && img.width, srcH: img && img.height }; },
					};
				},
				toBlob: (cb, mime, quality) => {
					const item = plan[step] ?? null;
					step += 1;
					if (item && item.throw) throw new Error("toBlob exploded");
					if (item && item.noCb) return; // 宿主不回调：§12 测的就是这一路（编码超时上限兜住，位图仍在 finally 里释放）
					const blob = item && item.size !== null ? { size: item.size, type: item.type ?? mime } : null;
					encoded.push({ mime, quality, size: blob ? blob.size : null, type: blob ? blob.type : null });
					cb(blob);
				},
			};
			canvases.push(canvas);
			return canvas;
		},
	};
	return { host, drawn, encoded, canvases, state };
};
const LIMIT = 8 * 1024 * 1024;
const BIG = { size: 21799865 };
const limits = (maxImageBytes) => ({ maxImageBytes, maxImagesPerMessage: null, maxMessageImageBytes: null });

section("5. shrinkBlobForDrag：未超限的路径一个字节都不多做");
const idle = hostStub([]);
eq((await H.shrinkBlobForDrag({ size: 1024 }, limits(LIMIT), idle.host)).action, "none", "小图 ⇒ action none");
eq(idle.state.decodeCalls, 0, "小图不 decode（不白烧一次 createImageBitmap）");
eq(idle.canvases.length, 0, "小图不建 canvas（不糊像素、不多分配）");
const idle2 = hostStub([]);
eq((await H.shrinkBlobForDrag(BIG, null, idle2.host)).action, "none", "宿主没给上限 ⇒ action none");
eq(idle2.state.decodeCalls, 0, "没上限同样完全不动：与 0.7.0 的拖动行为逐字一致");
const idle3 = hostStub([]);
const noneOut = await H.shrinkBlobForDrag(BIG, limits(21799865), idle3.host);
eq(noneOut.action, "none", "刚好等于上限 ⇒ 不缩（闸门是 >）");
eq(noneOut.size, 21799865, "none 也回报原 size，方便接线层判断要不要提示");

section("6. 四档降级：2048 → 1536 → 1024 → 768，最多四档");
const oneShot = hostStub([{ size: 1200000, type: "image/jpeg" }]);
const r1 = await H.shrinkBlobForDrag(BIG, limits(LIMIT), oneShot.host);
eq(r1.action, "shrunk", "第一档就达标 ⇒ shrunk");
eq(r1.blob.size, 1200000, "回报的是编出来的那个 blob（接线层直接存进 blobCache 的副本键）");
eq(r1.mime, "image/jpeg", "首选 jpeg：会话表里有没有 webp 不由我们的全局表决定，jpeg 是各部署都收的那一种");
eq(r1.side, 2048, "达标档位回报 2048");
eq(oneShot.canvases.length, 1, "达标就停，不再往下档浪费");
eqJson([oneShot.drawn[0].width, oneShot.drawn[0].height], [2048, 1365], "第一档按 3000x2000 等比缩到 2048x1365");
eq(oneShot.drawn[0].kind, "2d", "用的是 2d 上下文");
eq(oneShot.drawn[0].fillStyle, "#ffffff", "jpeg 档先铺白底（透明区不会变黑块）");
eq(oneShot.drawn[0].fillRect, true, "jpeg 档确实调了 fillRect");
eqJson([oneShot.drawn[0].draw.width, oneShot.drawn[0].draw.height], [2048, 1365], "drawImage 明确画到目标尺寸（不是原尺寸贴上去）");
eq(oneShot.encoded[0].quality, 0.85, "带 0.85 的质量参数");
eq(oneShot.state.bitmapClosed, true, "成功也要 bitmap.close()（不然整块位图压在内存里）");
eqJson(r1.attempts.map((a) => a.side), [2048], "attempts 记录走过哪几档（失败文案要用末档数字）");

const ladder = hostStub([{ size: 9000000 }, { size: 9000000 }, { size: 9000000 }, { size: 7000000, type: "image/jpeg" }]);
const r2 = await H.shrinkBlobForDrag(BIG, limits(LIMIT), ladder.host);
eq(r2.action, "shrunk", "前三档都超限、第四档达标 ⇒ 仍然 shrunk");
eq(r2.side, 768, "末档达标 ⇒ side 768");
eqJson(ladder.canvases.map((c) => c.width), [2048, 1536, 1024, 768], "四档顺序逐字：2048 → 1536 → 1024 → 768");
eq(ladder.canvases.length, 4, "最多四档，不反解、不无限降");
eqJson(r2.attempts.map((a) => a.side), [2048, 1536, 1024, 768], "attempts 把每一档都留了痕");
eq(ladder.state.bitmapClosed, true, "四档之后仍 close");

const allOver = hostStub([
	{ size: 9000000, type: "image/jpeg" }, { size: 9000000, type: "image/jpeg" }, { size: 9000000, type: "image/jpeg" }, { size: 9000000, type: "image/jpeg" },
	{ size: 9000000, type: "image/webp" }, { size: 9000000, type: "image/webp" }, { size: 9000000, type: "image/webp" }, { size: 9000000, type: "image/webp" },
]);
const r3 = await H.shrinkBlobForDrag(BIG, limits(LIMIT), allOver.host);
eq(r3.action, "failed", "四档都压不到阈值以下 ⇒ failed（不假装成功）");
eq(r3.reason, "oversize", "原因是「缩完还是超限」，跟解不开/没 canvas 区分开");
eqJson(allOver.encoded.map((e) => e.mime).filter((m, i) => i < 4), ["image/jpeg", "image/jpeg", "image/jpeg", "image/jpeg"], "jpeg 先走完四档");
eqJson(allOver.canvases.map((c) => c.width), [2048, 1536, 1024, 768, 2048, 1536, 1024, 768], "失败前 jpeg 四档 + webp 四档都走完（不提前放弃、也不越档）");
match(r3.note, /20\.8 MB/, "失败提示带原图大小");
match(r3.note, /8\.0 MB/, "失败提示带宿主上限");
match(r3.note, /8\.6 MB/, "失败提示带末档实际压到的大小");
eq(allOver.state.bitmapClosed, true, "失败路径也要 close 位图");

section("7. 编码回退：jpeg 不可用（编码器只给别族）→ webp → 原图");
const noJpeg = hostStub([{ size: 500000, type: "image/webp" }, { size: 450000, type: "image/webp" }]);
const r4 = await H.shrinkBlobForDrag(BIG, limits(LIMIT), noJpeg.host);
eq(r4.action, "shrunk", "这个环境编不出 jpeg（要回来的却是 webp）⇒ 换 webp 族后成功");
eq(r4.mime, "image/webp", "回报实际 mime，接线层据此定附件扩展名");
eq(noJpeg.encoded.filter((e) => e.mime === "image/jpeg").length, 1, "jpeg 只试一次就判「这族在这里不可用」（不把四档白跑完）");
eq(noJpeg.canvases.length, 2, "jpeg 一次 + webp 一档 = 两次画布");
eq(noJpeg.drawn[1].fillStyle, null, "webp 档不铺白底（alpha 要留）");
eq(noJpeg.drawn[1].fillRect, false, "webp 档不调 fillRect");
eq(noJpeg.drawn[0].fillStyle, "#ffffff", "第一发 jpeg 档仍先铺白底（透明区不会变黑块）");

const encodeThrew = hostStub([{ throw: true }, { size: 450000, type: "image/webp" }]);
const r5 = await H.shrinkBlobForDrag(BIG, limits(LIMIT), encodeThrew.host);
eq(r5.action, "shrunk", "toBlob 直接抛异常 ⇒ 不炸调用方，换 webp 族成功");
eq(r5.mime, "image/webp", "换族后 mime 是 webp");
eq(encodeThrew.canvases.length, 2, "抛异常那档也算走过一次（不重试同一档）");

const encodeNull = hostStub([{ size: null }, { size: null }, { size: null }, { size: null }]);
const r6 = await H.shrinkBlobForDrag(BIG, limits(LIMIT), encodeNull.host);
eq(r6.action, "failed", "toBlob 回调 null（编码器罢工）⇒ 失败");
eq(r6.reason, "oversize", "拿不到 blob 归到「缩不出来」这一类（接线层同一退路）");
eq(encodeNull.canvases.length, 2, "编码器罢工时不重试整条阶梯：webp 一次失败就转 jpeg，jpeg 一次失败就收（不白烧八次编码）");
eq(encodeNull.encoded.filter((e) => e.mime === "image/webp").length, 1, "webp 只试一次就判「这个环境没有 webp 编码器」");
eq(encodeNull.encoded.filter((e) => e.mime === "image/jpeg").length, 1, "jpeg 也只试一次就换族（不白烧四档）");
eq(H.dragShrinkFailureNote(21799865, LIMIT, "oversize", []).includes("按原图送出"), true, "一次都没编出来时，提示仍然说清退路");

const smallOverBytes = hostStub([{ size: 300000, type: "image/jpeg" }], { w: 1200, h: 900 });
const r7 = await H.shrinkBlobForDrag({ size: 900000 }, limits(500000), smallOverBytes.host);
eq(r7.action, "shrunk", "像素不大但字节超上限（无损 PNG）⇒ 换编码就够");
eqJson([smallOverBytes.drawn[0].width, smallOverBytes.drawn[0].height], [1200, 900], "这种情况一个像素都不糊：目标尺寸 = 原尺寸");
eq(r7.side, 2048, "档位记 2048（没降档）");

section("8. 解不开 / 没有 canvas：失败要能看出来，不静默");
const badDecode = hostStub([], { decodeThrows: true });
const r8 = await H.shrinkBlobForDrag(BIG, limits(LIMIT), badDecode.host);
eq(r8.action, "failed", "图本身解不开 ⇒ failed");
eq(r8.reason, "decode", "原因记 decode");
eq(badDecode.canvases.length, 0, "解不开就不建画布");
match(r8.note, /解不开/, "提示说「解不开」（用户能判断是文件坏了，不是我们偷懒）");

const badDims = hostStub([], { decodeBadDims: true });
const r9 = await H.shrinkBlobForDrag(BIG, limits(LIMIT), badDims.host);
eq(r9.action, "failed", "解出来宽高超 0 ⇒ 同样判失败（不能拿 0x0 去编）");
eq(r9.reason, "oversize", "0x0 的坏位图走「编不出可用尺寸」这一类，跟解不开共用同一条退路（都是原图 + 提示）");
eq(badDims.canvases.length, 0, "坏尺寸不建画布（dragTargetSize 直接给 null，不浪费一次 toBlob）");
match(r9.note, /20\.8 MB|8\.0 MB/, "坏尺寸的提示里也有数字，用户看得出是这张图本身有问题");

const noCanvasHost = { createImageBitmap: async () => ({ width: 10, height: 10, close() {} }) };
const r10 = await H.shrinkBlobForDrag(BIG, limits(LIMIT), noCanvasHost);
eq(r10.action, "failed", "环境没有 canvas ⇒ failed（不硬撑）");
eq(r10.reason, "no-canvas", "原因记 no-canvas");
match(r10.note, /canvas/, "提示里点名是环境问题");
const noDecodeHost = { makeCanvas: () => ({ getContext: () => null, toBlob: () => {} }) };
const r11 = await H.shrinkBlobForDrag(BIG, limits(LIMIT), noDecodeHost);
eq(r11.action, "failed", "环境没有 createImageBitmap ⇒ failed");
eq(r11.reason, "no-canvas", "缺解码能力也归同一类（接线层同一句提示、同一条退路）");
const ctxNull = hostStub([]);
ctxNull.host.makeCanvas = () => ({ width: 0, height: 0, getContext: () => null, toBlob: (cb) => cb(null) });
const r12 = await H.shrinkBlobForDrag(BIG, limits(LIMIT), ctxNull.host);
eq(r12.action, "failed", "getContext 返回 null ⇒ failed，不dereference 炸掉");
eq(r12.reason, "oversize", "归到「缩不出来」这一类，退路仍是原图 + 提示");

section("9. 单个编码单元的契约（供接线层与以后复用）");
const single = hostStub([{ size: 1234, type: "image/webp" }]);
const once = await H.dragEncodeOnce({ width: 3000, height: 2000, close() {} }, single.host, { width: 100, height: 60 }, "image/webp", 0.85, false);
eqJson([once.blob.size, once.type], [1234, "image/webp"], "dragEncodeOnce 回报 blob + 实际 type（宿主不填 type 时回落成请求的那个）");
eq(single.canvases[0].width, 100, "画布尺寸 = 目标尺寸（不是原图尺寸，这是省字节的关键）");
eq(single.drawn[0].fillStyle, null, "opaque=false ⇒ 不铺白底");
const opaqueOnce = await H.dragEncodeOnce({ width: 3000, height: 2000, close() {} }, hostStub([{ size: 10, type: "image/jpeg" }]).host, { width: 100, height: 60 }, "image/jpeg", 0.85, true);
eq(opaqueOnce.mime === undefined || opaqueOnce.mime === "image/jpeg", true, "opaque 一路也是同一形状");
eq(await H.dragEncodeOnce({ width: 10, height: 10, close() {} }, { makeCanvas: () => null }, { width: 8, height: 8 }, "image/webp", 0.85, false), null, "makeCanvas 返回 null ⇒ null（不抛）");
eq(await H.dragEncodeBlob(null, "image/webp", 0.85), null, "canvas 是 null ⇒ dragEncodeBlob 给 null");
eq(await H.dragEncodeBlob({ getContext: () => null }, "image/webp", 0.85), null, "没有 toBlob ⇒ null（老/怪环境不炸）");

section("10. 源码级钉：这段必须 DOM-free，阈值不许硬编");
const codeOnly = block.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|\s)\/\/[^\n]*/g, " ");
ok(!/\bwindow\b|\bdocument\b|navigator\./.test(codeOnly), "drag-shrink 块里没有 window/document/navigator（能被 new Function 离线求值，也才能被托盘之外复用）");
ok(!codeOnly.includes("20" + "971520"), "块内代码没有宿主那个字节数硬编（阈值只从 client-config 下发的 imageLimits 来）");
ok(block.includes("image/webp") && block.includes("image/jpeg"), "两条编码线都在（webp 保 alpha、jpeg 铺白底）");
ok(block.includes("DRAG_SHRINK_SIDES"), "降级档位用同一个常量数组（改档位只改一处）");
ok(/bitmap\.close\(\)|\.close\(\)/.test(block), "位图有 close（预缩在 hover 时发生，不 close 会把整块位图留着）");
ok(CLIENT_SRC.includes("dragShrunkKey") || startAt > 0, "副本键有专门的函数（接线层不会两边各拼一份后缀）");

section("11. 面板接线求值：hover 预取当场预缩，startDrag 只同步取现成的");
/* 接线段（React 组件内部）也切出来真求值：桩 React.useState/useRef、window.fetch/createImageBitmap、
document.createElement、以及一个记录调用时序的桩 DataTransfer。这样「同步 add」「副本命中用 -preview」
「失败退回原图」都是跑出来的，不是 grep 出来的。 */
const WIRE_A = "const dragLimitsRef = React.useRef(";
const WIRE_A_END = "\n\t\t\t// 顶栏自适应";
const WIRE_B = "const prefetchBlob = (item) =>";
const WIRE_B_END = "\n\t\t\tconst load = useCallback(";
const wireAAt = CLIENT_SRC.indexOf(WIRE_A);
const wireAEndAt = CLIENT_SRC.indexOf(WIRE_A_END, wireAAt);
const wireBAt = CLIENT_SRC.indexOf(WIRE_B);
const wireBEndAt = CLIENT_SRC.indexOf(WIRE_B_END, wireBAt);
ok(wireAAt > 0 && wireAEndAt > wireAAt, "资产面板里 limits/shrinkNotes/prepareDragShrink 那段能切出来（接线不是只能靠 grep 看）");
ok(wireBAt > 0 && wireBEndAt > wireBAt, "prefetchBlob + startDrag 那段能切出来");
const wireA = CLIENT_SRC.slice(wireAAt, wireAEndAt);
const wireB = CLIENT_SRC.slice(wireBAt, wireBEndAt);
const wireCode = (wireA + wireB).replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|\s)\/\/[^\n]*/g, " ");
ok(!/\basync\b|\bawait\b/.test(wireCode), "接线段里没有 async/await：DataTransfer 只认 dragstart 里的同步 items.add，在那儿等 canvas 等于白做一次拖动");
ok(!wireCode.includes("20" + "971520"), "接线段里也没有宿主字节数硬编（阈值只从下发的 imageLimits 来）");
ok(wireA.includes('"/comfyui/client-config"') && wireA.includes("payload.imageLimits"), "上限的唯一来源就是服务端那半边的 imageLimits（客户端不自定数字）");

const DIAG_VERSION = (/const CLIENT_DIAG_VERSION = "([^"]+)";/.exec(CLIENT_SRC) || [])[1];
ok(typeof DIAG_VERSION === "string" && /^\d+\.\d+\.\d+$/.test(DIAG_VERSION), "客户端诊断版本常量可解析（§19 用真值，不写死）");
const BIG_BLOB = new Blob([new Uint8Array(21799865)], { type: "image/png" });
const SMALL_BLOB = new Blob([new Uint8Array(4096)], { type: "image/png" });
const PLAN_OK = Array.from({ length: 8 }, () => ({ size: 1200000 }));
const CONFIG_OK = Promise.resolve({ ok: true, json: async () => ({ imageLimits: { maxImageBytes: LIMIT, maxImagesPerMessage: 4, maxMessageImageBytes: null } }) });
const ASSET = { path: "store/tmp/a.png", name: "a.png", kind: "image", size: 21799865, width: 3000, height: 2000, saved: false };

/* 0.8.6 t6：assetBlobPrefetch 已上提到模块级，接线段直接调它。求值时切真身回来（不是仿写），
   它只依赖注入的 assetRawSrcOf 与调用方给的 cache。 */
const SHARED_LEDGER_SRC = CLIENT_SRC.slice(
	CLIENT_SRC.indexOf("const assetBlobPrefetch = (item, cache, onArrived) => {"),
	CLIENT_SRC.indexOf("const assetFactsRowOf = (file, facts, dims) => {"),
);
ok(SHARED_LEDGER_SRC.includes("force-cache") && SHARED_LEDGER_SRC.includes("item.scaled === true"), "共享账本那段切得出来（含 scaled 守卫与 force-cache）");

const makeWiring = (opts = {}) => {
	const stateBox = { value: {} };
	const ReactStub = {
		useRef: (initial) => ({ current: initial }),
		useState: (initial) => {
			// 同一个引用、就地换内容：闭包里抓到的 shrinkNotes 才是「当前」状态（sticky 那条断言靠它）
			stateBox.value = { ...initial };
			return [
				stateBox.value,
				(updater) => {
					const next = typeof updater === "function" ? updater(stateBox.value) : updater;
					for (const key of Object.keys(stateBox.value)) delete stateBox.value[key];
					Object.assign(stateBox.value, next || {});
				},
			];
		},
	};
	const canvases = [];
	const plan = opts.plan ?? [];
	let step = 0;
	const documentStub = {
		createElement: () => {
			if (opts.createElementThrows) throw new Error("createElement exploded");
			const canvas = {
				width: 0,
				height: 0,
				getContext: () => ({ fillStyle: "", fillRect() {}, drawImage() {} }),
				toBlob: (cb, mime) => {
					const item = plan[step] ?? null;
					step += 1;
					cb(item ? new Blob([new Uint8Array(item.size)], { type: item.type ?? mime }) : null);
				},
			};
			canvases.push(canvas);
			return canvas;
		},
	};
	const fetchCalls = [];
	/* 0.7.7：startDrag 现在还会向 /comfyui/client-report 报一行（诊断），桩把它记下来，
	   这样「拖出去的那份 File 到底是什么」也是可断言的。 */
	const reports = [];
	const never = new Promise(() => {});
	const windowStub = {
		createImageBitmap: opts.noBitmap ? undefined : opts.bitmapNever ? () => never : async () => ({ width: 3000, height: 2000, close() {} }),
		fetch: (url) => {
			fetchCalls.push(url);
			if (url === "/comfyui/client-config") return opts.configResponse;
			return opts.rawResponse ?? Promise.resolve({ ok: true, blob: async () => opts.rawBlob ?? BIG_BLOB });
		},
	};
	const blobCache = { current: new Map() };
	/* 0.8.6 t6：面板接线把「账本本体」搬到了模块级（assetDragLimitsBox / assetThumbTry /
	   assetBlobPrefetch / assetThumbBuildRequest），面板里只剩指过去的壳。接线段是按固定名单求值的，
	   所以这里把那本账按【同一份源码】装回来 —— 语义只有一份，不是测试里另写一份仿制品：
	   - assetBlobPrefetch 直接切真身（它只依赖注入进来的 assetRawSrcOf 与 cache）；
	   - 三个账本各给一份新的（每次 makeWiring 互不串味）。 */
	const api = new Function(
		"React",
		"useRef",
		"useState",
		"window",
		"document",
		"blobCache",
		"assetRawSrcOf",
		"dragShrunkKey",
		"dragPreviewName",
		"dragFileType",
		"dragNeedsShrink",
		"dragMegabytes",
		"dragImageLimitBytes",
		"dragItemTooLarge",
		"shrinkBlobForDrag",
		"reportClient",
		"CLIENT_DIAG_VERSION",
		`const assetDragLimitsBox = { loaded: false, value: null, promise: null };
		const assetThumbTry = { tried: new Set(), busy: false, within: new Set() };
		const assetThumbBuildRequest = () => Promise.resolve(null);
		${SHARED_LEDGER_SRC}
		${wireA}
		${wireB}
		return { dragLimitsRef, prepareDragShrink, readDragImageLimits, setShrinkNote, prefetchBlob, startDrag, eagerShrinkRef, pumpEagerShrink };`,
	)(
		ReactStub,
		ReactStub.useRef,
		ReactStub.useState,
		windowStub,
		documentStub,
		blobCache,
		(p) => `/comfyui/assets/raw?path=${encodeURIComponent(String(p))}`,
		H.dragShrunkKey,
		H.dragPreviewName,
		H.dragFileType,
		H.dragNeedsShrink,
		H.dragMegabytes,
		H.dragImageLimitBytes,
		H.dragItemTooLarge,
		H.shrinkBlobForDrag,
		(payload) => {
			reports.push(payload);
		},
		DIAG_VERSION,
	);
	return { api, blobCache, stateBox, fetchCalls, canvases, reports };
};
const fakeEvent = () => {
	const rec = { added: [], order: [], prevented: false, effectAllowed: null };
	rec.dataTransfer = {
		items: {
			add: (file) => {
				rec.added.push(file);
				rec.order.push("add");
			},
		},
		get effectAllowed() {
			return rec.effectAllowed;
		},
		set effectAllowed(value) {
			rec.effectAllowed = value;
			rec.order.push("effectAllowed");
		},
	};
	rec.preventDefault = () => {
		rec.prevented = true;
		rec.order.push("preventDefault");
	};
	return rec;
};
const settle = async (times = 60) => {
	for (let i = 0; i < times; i += 1) await Promise.resolve();
};

const w1 = makeWiring({ configResponse: CONFIG_OK, rawBlob: BIG_BLOB, plan: PLAN_OK });
w1.api.prefetchBlob(ASSET);
await settle();
eq(w1.blobCache.current.get("store/tmp/a.png"), BIG_BLOB, "预取到的原件仍挂在原件键上（预缩不顶掉它，宿主拒收时还有退路）");
eq(typeof w1.blobCache.current.get(H.dragShrunkKey("store/tmp/a.png")), "object", "副本已编好并挂在副本键上（startDrag 只查缓存，不现场编）");
eq(w1.canvases.length, 1, "第一档就够 ⇒ 只编一次（不必连编四档）");
eq(w1.canvases[0].width, 2048, "画布长边 = 2048（最软那一档优先）");
eq(Object.keys(w1.stateBox.value).length, 0, "成功不留提示（正常卡片上不该有红字）");
const ev1 = fakeEvent();
w1.api.startDrag(ev1, ASSET);
eq(ev1.added.length, 0, "0.7.8：图片不再由我们合成 File —— 交还浏览器原生拖拽（真实文件带 path/type，宿主才按图片收）");
eq(ev1.order.length, 0, "图片这条路径连 effectAllowed 都不碰：DataTransfer 完全由浏览器填");
eq(ev1.prevented, false, "图片一律不拦拖动（拦了就等于把托盘拖拽关掉，用户明确说过很伤）");
eq(w1.canvases.length, 1, "预缩仍然发生（副本留给「复制缩略图」按钮用），只是不再塞进 DataTransfer");
eq(w1.fetchCalls.filter((u) => u === "/comfyui/client-config").length, 1, "client-config 只读一次（每张卡片 hover 都打一次宿主是浪费）");
const w1b = makeWiring({ configResponse: CONFIG_OK, rawBlob: BIG_BLOB, plan: PLAN_OK });
w1b.api.prefetchBlob({ path: "store/tmp/b.png", name: "b.png", kind: "image", saved: false });
await settle();
eq(w1b.fetchCalls.filter((u) => u === "/comfyui/client-config").length, 1, "第二张卡片复用已读到的上限（loaded 之后不再请求）");

const SMALL_ROW = { path: "store/tmp/small.png", name: "small.png", kind: "image", size: SMALL_BLOB.size, width: 640, height: 480, saved: false };
const w2 = makeWiring({ configResponse: CONFIG_OK, rawBlob: SMALL_BLOB, plan: PLAN_OK });
w2.api.prefetchBlob(SMALL_ROW);
await settle();
eq(w2.canvases.length, 0, "未超限：一张画布都不建（行为与 0.7.0 逐字一致）");
eq(w2.blobCache.current.get(H.dragShrunkKey("store/tmp/small.png")), undefined, "未超限：副本键不存在");
const ev2 = fakeEvent();
w2.api.startDrag(ev2, SMALL_ROW);
eq(ev2.added.length, 0, "0.7.8：小图同样走原生拖拽 —— 这是此前唯一还能显示缩略图的那条路");
eq(ev2.prevented, false, "小图不拦，原生拖拽原样进行");
eq(Object.keys(w2.stateBox.value).length, 0, "未超限：不写任何提示");

const w3 = makeWiring({ configResponse: Promise.resolve({ ok: false, json: async () => null }), rawBlob: BIG_BLOB, plan: PLAN_OK });
w3.api.prefetchBlob(ASSET);
await settle();
eq(w3.blobCache.current.get("store/tmp/a.png"), BIG_BLOB, "client-config 读失败 ⇒ 原件照旧缓存（拖动功能不能被预缩拖累）");
eq(w3.canvases.length, 0, "没有上限 ⇒ 一律不缩（客户端不自定阈值，也不自定宿主那个字节数）");
eq(w3.api.dragLimitsRef.current.value, null, "读失败时上限留 null（不猜）");
const ev3 = fakeEvent();
w3.api.startDrag(ev3, ASSET);
eq(ev3.added.length, 0, "上限未知同样交还原生拖拽（我们不猜阈值，也不拦）");
eq(ev3.prevented, false, "上限未知时不拦拖动");
eq(Object.keys(w3.stateBox.value).length, 0, "上限未知时不写提示（没有依据说这张超限，就不谎报）");

const w4 = makeWiring({ configResponse: CONFIG_OK, rawBlob: BIG_BLOB, noBitmap: true, plan: [] });
w4.api.prefetchBlob(ASSET);
await settle();
eq(w4.blobCache.current.get("store/tmp/a.png"), BIG_BLOB, "预缩失败时原件【不能】被从缓存删掉（否则连原图都送不出去）");
const dragFailNote = w4.stateBox.value["store/tmp/a.png"];
match(dragFailNote, /20\.8 MB/, "失败提示带原图实际大小（用户看得见数字）");
match(dragFailNote, /8\.0 MB/, "失败提示带宿主上限");
match(dragFailNote, /canvas|环境/, "失败提示说清楚为什么缩不出来");
eq(w4.blobCache.current.get(H.dragShrunkKey("store/tmp/a.png")), undefined, "失败不留半截副本（下次 hover 会重试）");
const ev4 = fakeEvent();
w4.api.startDrag(ev4, ASSET);
eq(ev4.added.length, 0, "预缩失败也不影响拖动：图片走原生，我们本来就不 add");
eq(ev4.prevented, false, "预缩失败不拦拖动（拦了会让用户觉得托盘坏了）");
eq(w4.stateBox.value["store/tmp/a.png"], dragFailNote, "更具体的失败提示不会被「还没预缩好」覆盖（同一次失败不换个说法再报一遍）");

const w5 = makeWiring({ configResponse: CONFIG_OK, rawBlob: BIG_BLOB, bitmapNever: true, plan: PLAN_OK });
w5.api.prefetchBlob(ASSET);
await settle();
eq(w5.api.dragLimitsRef.current.value.maxImageBytes, LIMIT, "上限已经到手（卡在解码这一步）");
const ev5 = fakeEvent();
w5.api.startDrag(ev5, ASSET);
eq(ev5.added.length, 0, "解码卡住也不 add（图片这条路径根本不进合成分支）");
eq(ev5.prevented, false, "解码卡住也不拦：原生拖拽照旧，超限由宿主给它的文案");

const w6 = makeWiring({ configResponse: CONFIG_OK, rawBlob: BIG_BLOB, createElementThrows: true, plan: [] });
w6.api.prefetchBlob(ASSET);
await settle();
eq(w6.blobCache.current.get("store/tmp/a.png"), BIG_BLOB, "预缩链里抛异常也不能把原件从缓存删掉（那是 prefetchBlob 的 .catch 的活，两条链不能串）");
const crashNote = w6.stateBox.value["store/tmp/a.png"];
ok(typeof crashNote === "string" && crashNote.length > 0, "编码单元抛异常也归到「失败」这一类：照样有一行提示，不静默");
match(crashNote, /MB/, "这一路也带 MB 数字（用户看得见是被哪道闸门挡的）");

const w7 = makeWiring({ configResponse: CONFIG_OK, rawResponse: Promise.resolve({ ok: false, status: 404 }), plan: PLAN_OK });
w7.api.prefetchBlob(ASSET);
await settle();
eq(w7.blobCache.current.has("store/tmp/a.png"), false, "raw 404 的预取仍然清掉占位（0.7.0 那条 catch 未被接线改坏）");
eq(w7.canvases.length, 0, "raw 404 ⇒ 根本没有 blob，也就不进预缩（不拿 null 去 decode）");

const w8 = makeWiring({ configResponse: CONFIG_OK, rawBlob: BIG_BLOB, plan: PLAN_OK });
const ev8 = fakeEvent();
const MOVIE8 = { path: "store/tmp/clip8.mp4", name: "clip8.mp4", kind: "video", saved: false };
w8.api.startDrag(ev8, MOVIE8);
eq(ev8.added.length, 0, "视频这条合成路径：字节还没预取到 ⇒ 不塞半截文件");
eq(ev8.prevented, true, "视频字节没到才 preventDefault（图片那条分支不拦）");
eq(w8.fetchCalls.filter((u) => u.includes("/comfyui/assets/raw")).length, 1, "顺手补一次预取（下一次 hover/拖动就能用）");
const ev8b = fakeEvent();
w8.api.startDrag(ev8b, ASSET);
eq(ev8b.prevented, false, "对照组：同一实例里图片仍然不被拦（0.7.8 的分支只放行图片）");

section("11b. 预缩链路只对图片开放：超限的视频/音频不得有假告警（t20 F1）");
const w9 = makeWiring({ configResponse: CONFIG_OK, rawBlob: BIG_BLOB, plan: PLAN_OK });
const MOVIE = { path: "store/tmp/clip.mp4", name: "clip.mp4", kind: "video", saved: false };
w9.api.prefetchBlob(MOVIE);
await settle();
eq(w9.canvases.length, 0, "超限的视频卡片不进预缩：一张画布都不建（视频常态就超「单张图」的上限，hover 一次假告警一次）");
eq(w9.fetchCalls.filter((u) => u === "/comfyui/client-config").length, 0, "非图片连上限都不去取：kind 闸门在取配置之前");
eq(w9.blobCache.current.get("store/tmp/clip.mp4"), BIG_BLOB, "视频原件照常预取（拖动功能不能被 kind 闸门带坏）");
eq(w9.blobCache.current.get(H.dragShrunkKey("store/tmp/clip.mp4")), undefined, "视频不产生预缩副本");
eq(Object.keys(w9.stateBox.value).length, 0, "视频 hover 不写任何提示（「图解不开（可能已损坏）」那种话不该落在 mp4 上）");
const ev9 = fakeEvent();
w9.api.startDrag(ev9, MOVIE);
eq(ev9.added.length, 1, "超限视频照样能拖：同步 add 原图（宿主自己决定收不收视频）");
eq(ev9.added[0].name, "clip.mp4", "视频附件名不变（没缩过就不带 -preview）");
eq(ev9.added[0].size, BIG_BLOB.size, "视频塞进 DataTransfer 的是原始字节");
eq(Object.keys(w9.stateBox.value).length, 0, "拖超限视频也不写 pending 提示（那句「还没预缩好」只对图片成立）");
w9.api.prefetchBlob(ASSET);
await settle();
eq(w9.canvases.length, 1, "同一面板里图片卡片仍然预缩：闸门是按类型分流，不是把整条链关掉");
eq(typeof w9.blobCache.current.get(H.dragShrunkKey("store/tmp/a.png")), "object", "图片那条链完好：副本照样编出来");
eq(w9.fetchCalls.filter((u) => u === "/comfyui/client-config").length, 1, "上限只在真正要用时取一次（视频那次没有顺手打请求）");
const w9b = makeWiring({ configResponse: CONFIG_OK, rawBlob: BIG_BLOB, plan: PLAN_OK });
w9b.api.prefetchBlob({ path: "store/tmp/voice.mp3", name: "voice.mp3", kind: "audio", saved: false });
await settle();
eq(w9b.canvases.length, 0, "音频也不进预缩（createImageBitmap 解 mp3 必失败，同样只会产出假告警）");
eq(Object.keys(w9b.stateBox.value).length, 0, "音频卡片也不写提示");
const ev9b = fakeEvent();
w9b.api.startDrag(ev9b, { path: "store/tmp/voice.mp3", name: "voice.mp3", kind: "audio", saved: false });
eq(ev9b.added[0].name, "voice.mp3", "音频按原文件送出（行为与 0.7.0 逐字一致）");
const w9c = makeWiring({ configResponse: CONFIG_OK, rawBlob: BIG_BLOB, plan: PLAN_OK });
w9c.api.prefetchBlob({ path: "store/tmp/what.png", name: "what.png", saved: false });
await settle();
eq(w9c.canvases.length, 0, "kind 缺失一律不预缩：认死 image，不做「看名字像图就试一把」的猜测");
eq(Object.keys(w9c.stateBox.value).length, 0, "kind 缺失也不写提示（没预缩过就没有失败可报）");

section("12. 编码超时兜底：toBlob 永不回调也不能把 hover 挂死，位图必须释放（t20 F2）");
eq(H.DRAG_ENCODE_TIMEOUT_MS, 4000, "默认编码上限 4s（八档最坏约 32s，面板侧 void + catch，不卡 UI）");
{
	// 真时钟：toBlob 一次都不回调 ⇒ 每档在注入的上限处按「这一档编不出来」退档。
	// webp 首档失败即判定不支持 ⇒ 两族各试一档、共两块画布，最后必须交回 failed。
	const noCbStub = hostStub([{ noCb: true }, { noCb: true }], { encodeTimeoutMs: 30 });
	const r13 = await H.shrinkBlobForDrag(BIG, limits(LIMIT), noCbStub.host);
	eq(r13.action, "failed", "toBlob 挂死 ⇒ 不能永挂，最终必须有个结果（原图仍可拖）");
	eq(r13.reason, "oversize", "两族都编不出来 ⇒ 归到「缩不出来」那一类");
	match(r13.note, /20\.8/, "失败提示仍带原图 MB 数字");
	match(r13.note, /8\.0/, "…与宿主附件上限…");
	match(r13.note, /一档都编不出来/, "一档都没编出来时说真话，不编造「已缩到 X MB」");
	eq(noCbStub.canvases.length, 2, "webp 一档 + jpeg 一档：编码器罢工不重复跑四档");
	eq(noCbStub.state.bitmapClosed, true, "挂死这一路也必须释放位图（t12 F2 的泄漏点：close 不在 finally 就漏一块）");
}
{
	// 换一份 setTimeout 求值：只数钟不真等，断言「一次编码只挂一条钟」且结果到手后清钟。
	const clock = { armed: [], cleared: 0 };
	const HT = new Function("setTimeout", "clearTimeout", `
${block}
return { dragEncodeBlob, DRAG_ENCODE_TIMEOUT_MS };`)(
		(fn, ms) => {
			const rec = { fn, ms };
			clock.armed.push(rec);
			return rec;
		},
		(rec) => {
			clock.cleared += 1;
			void rec;
		},
	);
	const hung = HT.dragEncodeBlob({ toBlob: () => {} }, "image/webp", 0.85, 1234);
	eq(clock.armed.length, 1, "一次编码只挂一条超时钟（不是每档叠一条）");
	eq(clock.armed[0].ms, 1234, "调用方注入的上限要直接用在 setTimeout 上（测试才压得动）");
	let hungOut = "pending";
	void hung.then((value) => { hungOut = value; });
	await settle(4);
	eq(clock.cleared, 0, "结果还没到手 ⇒ 钟不能先清（它正是挂死 toBlob 的兜底）");
	eq(hungOut, "pending", "没到点也不许提前给结果");
	clock.armed[0].fn();
	await settle(6);
	eq(hungOut, null, "钟到点 ⇒ 按「这一档编不出来」交回 null，让 ladder 照常退档");
	eq(clock.cleared, 1, "结果到手后清钟：不留悬钟（node 求值时悬钟会拖住进程退出）");
	const quick = await HT.dragEncodeBlob({ toBlob: (cb) => cb({ size: 7, type: "image/webp" }) }, "image/webp", 0.85, 999);
	eqJson([quick && quick.size, quick && quick.type], [7, "image/webp"], "编码先回来就用编码结果，超时不改结果");
	eq(clock.armed.length, 2, "第二次编码同样只挂一条");
	eq(clock.cleared, 2, "先回这一路也清了钟（清钟在 race 之后，两条路都覆盖）");
	void HT.dragEncodeBlob({ toBlob: () => {} }, "image/webp", 0.85, 0);
	eq(clock.armed[clock.armed.length - 1].ms, HT.DRAG_ENCODE_TIMEOUT_MS, "注入非法上限（0）⇒ 回落到 4000，不许变成「不超时」");
}
eq(await H.dragEncodeBlob({ toBlob: () => {} }, "image/webp", 0.85, 25), null, "真钟下也要在 25ms 后拿到 null（不是只有桩里能退）");

section("13. 措辞分流：GIF 动图解不开不许说「已损坏」（t20 F3）");
{
	const gifDecode = hostStub([], { decodeThrows: true });
	const g1 = await H.shrinkBlobForDrag({ size: BIG.size, type: "image/gif" }, limits(LIMIT), gifDecode.host);
	eq(g1.action, "failed", "动图照样 failed：不假装能预缩");
	eq(g1.reason, "decode", "reason 仍是 decode：只改措辞，不新增分支");
	match(g1.note, /GIF|动图/, "提示点名是 GIF 动图（用户知道为什么没缩）");
	ok(!String(g1.note).includes("损坏"), "不对合法动图断言「已损坏」：Chromium 解不动 GIF 动图是浏览器的边界，不是文件坏了");
	match(g1.note, /20\.8/, "…仍带原图 MB 数字…");
	match(g1.note, /8\.0/, "…与宿主附件上限…");
	match(g1.note, /按原图送出/, "…以及下一步（按原图送出）");
}
{
	const upGif = hostStub([], { decodeThrows: true });
	const g2 = await H.shrinkBlobForDrag({ size: BIG.size, type: "IMAGE/GIF" }, limits(LIMIT), upGif.host);
	ok(!String(g2.note).includes("损坏"), "mime 大小写不敏感（服务端给的 content-type 未必小写）");
}
{
	const noDims = hostStub([], { decodeNoDims: true });
	const g3 = await H.shrinkBlobForDrag({ size: BIG.size, type: "image/gif" }, limits(LIMIT), noDims.host);
	eq(g3.reason, "decode", "解不出宽高 ⇒ 走 decode 那一路");
	ok(!String(g3.note).includes("损坏"), "动图 + 解不出宽高也不说坏了");
	eq(noDims.state.bitmapClosed, true, "这一路也要释放位图（早退出口在 finally 之前，靠 dragCloseBitmap）");
}
{
	const plainDecode = hostStub([], { decodeThrows: true });
	const g4 = await H.shrinkBlobForDrag(BIG, limits(LIMIT), plainDecode.host);
	match(g4.note, /解不开/, "认不出 mime 的普通图仍用原句（不放宽其它情形）");
	ok(String(g4.note).includes("已损坏"), "非动图不替它猜：保留「可能已损坏」这句提示");
}
eq(H.dragLooksGif({ type: "image/png" }), false, "非 gif ⇒ false");
eq(H.dragLooksGif({}), false, "没有 type 的 blob ⇒ false");
eq(H.dragLooksGif(null), false, "blob 缺失 ⇒ false（不抛）");

section("14. 源码钉：提示行落在卡片 meta 与灯箱头部；删除链路清副本键与提示");
ok(/shrinkNotes\[open\.path\]/.test(CLIENT_SRC), "灯箱头部读一次提示（打开大图就能看到为什么没缩）");
ok(/shrinkNotes\[item\.path\]/.test(CLIENT_SRC), "卡片 meta 读一次提示（不用点开灯箱也看得见）");
const renderNotes = CLIENT_SRC.match(/shrinkNotes\[[^\]]+\][\s\S]{0,320}/g) || [];
ok(renderNotes.length >= 2, "两处渲染都在（卡片 + 灯箱），不是只加在一个地方");
for (const chunk of renderNotes) {
	ok(/style: \{/.test(chunk), "提示行的 CSS 写在 style 对象里（h() 不接裸 CSS 属性，verify-no-bare-style-props 会扫）");
}
ok((CLIENT_SRC.match(/var\(--dsw-alias-state-error-primary\)/g) || []).length >= 2, "两处提示都用面板既有的错误色变量（不自造色号，深浅主题都跟）");
const removeAt = CLIENT_SRC.indexOf("const remove = async (item) => {");
const removeSlice = removeAt > 0 ? CLIENT_SRC.slice(removeAt, CLIENT_SRC.indexOf("\n\t\t\t};", removeAt)) : "";
ok(removeSlice.includes("blobCache.current.delete(dragShrunkKey(item.path));"), "删资产时副本键一起清（同名文件回来不会带出旧副本）");
ok(/setShrinkNote\(item\.path, ""\)/.test(removeSlice), "删资产时提示一起清（不给下一份留红字）");

/* t20 三条修复的形状钉：行为已经在 §11b / §12 / §13 里真跑过，这里只钉「写法没被后来的重构挪走」，
	尤其 F1 的闸门位置——同一个函数里把 kind 判断挪到 readDragImageLimits() 之后，行为测试还是绿的，
	但视频卡片每次 hover 都会多打一次 /comfyui/client-config，这条钉能把它拦住。 */
const prepareAt = CLIENT_SRC.indexOf("const prepareDragShrink = (item, blob) => {");
const prepareSlice = prepareAt > 0 ? CLIENT_SRC.slice(prepareAt, CLIENT_SRC.indexOf("\n\t\t\t};", prepareAt)) : "";
ok(prepareSlice.length > 0, "prepareDragShrink 还在（hover 预取到货时的预缩入口）");
const gateAt = prepareSlice.indexOf('if (!item || item.kind !== "image" || item.scaled === true) return Promise.resolve(null);');
const limitsAt = prepareSlice.indexOf("readDragImageLimits()");
ok(gateAt >= 0, "F1：非 image 资产一律不预缩（video/audio 常态就比宿主那个「单张图」上限大，解它必然假告警）");
ok(gateAt >= 0 && limitsAt >= 0 && gateAt < limitsAt, "F1：闸门排在取宿主配置之前 ⇒ 视频卡片连 /comfyui/client-config 都不该多打一次");
ok(prepareSlice.includes("item.scaled === true"), "0.8.0：服务端已出显示副本的行（scaled=true）连客户端预缩都不跑 —— 卡片显示的就是副本、拖出去的也是副本，再花一次 canvas 是纯浪费");
ok(/if \(item\.kind === "image"\) return;/.test(CLIENT_SRC), "F1 的 0.7.8 形态：图片在取字节/写提示之前就 return，视频/音频那条路不会再冒出「图解不开」");
ok(/finally\s*\{\s*dragCloseBitmap\(bitmap\);\s*\}/.test(block), "F2：位图释放在 finally 里 —— ladder 里任一档抛异常或挂死都不漏位图");
ok(/Promise\.race\(\[encode, alarm\]\)/.test(block), "F2：超时兜底就是 race([encode, alarm])（toBlob 不回调时 hover 不能永挂）");
ok(/clearTimeout\(timer\)/.test(block), "F2：定胜局之后撤钟，事件循环里不留悬钟");
const gifLines = block.split("\n").filter((line) => line.includes("GIF 动图不做预缩"));
eq(gifLines.length, 1, "F3：GIF 的单独文案只有一句（别让它悄悄长出第二种说法）");
ok(gifLines.length === 1 && gifLines[0].includes("不是文件坏了") && !gifLines[0].includes("损坏"), "F3：动图那句明说不是坏了，也不出现「损坏」二字（把合法 GIF 说成坏文件就是 t12 F3）");
ok(/dragLooksGif\(blob\)/.test(block), "F3：解码失败按 blob.type 分流（认不出的仍走「解不开（可能已损坏）」原句，不放宽其它情形）");

section("15. 0.7.2：宿主三道闸门（字节/像素/边长）都要预检，且列表到手就排队预缩");
const FIVE = { maxImageBytes: LIMIT, maxImagesPerMessage: 4, maxMessageImageBytes: null, maxImagePixels: 64e6, maxImageDimension: 8192 };
eq(H.dragImagePixelLimit(FIVE), 64e6, "像素上限从宿主配置透传进来（客户端不硬编 64e6）");
eq(H.dragImagePixelLimit({ maxImageBytes: LIMIT }), null, "宿主没给像素上限 ⇒ null（不猜）");
eq(H.dragImageDimensionLimit(FIVE), 8192, "单边上限同样透传");
eq(H.dragImageDimensionLimit(null), null, "没有配置 ⇒ null");
// 真机那条：20.8 MB、3000×2000 —— 字节超 + 像素 6e6 没超 ⇒ 判 bytes
eq(H.dragItemTooLarge({ size: 21799865, width: 3000, height: 2000 }, FIVE), "bytes", "字节超 ⇒ bytes（用户报的那张图）");
// 6 MiB 但 12000×9000 = 1.08e8 px ⇒ 字节没超（LIMIT=8 MiB）、像素超
eq(H.dragItemTooLarge({ size: 6 * 1024 * 1024, width: 12000, height: 9000 }, FIVE), "pixels", "字节达标但像素超 ⇒ pixels（0.7.1 漏掉的那类）");
eq(H.dragItemTooLarge({ size: 1024, width: 9000, height: 1000 }, FIVE), "dimension", "单边超 ⇒ dimension");
eq(H.dragItemTooLarge({ size: 1024, width: 800, height: 600 }, FIVE), "", "三项都过 ⇒ 空串（一切照旧）");
eq(H.dragItemTooLarge({ size: 1024 }, FIVE), "", "行里没有宽高 ⇒ 只按字节判，不拿 undefined 比较");
eq(H.dragItemTooLarge({ size: 1024, width: 800, height: 600 }, { maxImageBytes: LIMIT }), "", "宿主没给像素/边长 ⇒ 只按字节判（不误报）");
eq(H.dragTargetSides(FIVE)[0], 2048, "档位仍从 2048 起");
eq(H.dragTargetSides({ maxImageDimension: 1000 })[0], 1000, "边长上限比档位小时，档位被压到上限（否则编完仍超边长闸门）");
eqJson(H.dragTargetSides({ maxImageDimension: 1000 }), [1000, 768], "去重后只剩合规档位（1536/1024 被压成 1000 后合并）");
eq(H.dragTargetSides({ maxImageDimension: 8192 }).length, 4, "上限够大 ⇒ 四档都在");
// 像素超限的图：字节很小、也必须真的缩，且缩到像素达标就算成
const pixPlan = Array.from({ length: 8 }, () => ({ size: 900000 }));
const pixHost = hostStub(pixPlan, {});
const pix = await H.shrinkBlobForDrag({ size: 1024, type: "image/png" }, { ...FIVE, maxImagePixels: 1e6 }, pixHost.host, "pixels");
eq(pix.action, "shrunk", "字节很小但像素超 ⇒ 也要缩（forced 分支）");
eq(pixHost.canvases.length >= 1, true, "真的建了画布（不是直接返回 none）");
ok(!/20\.8 MB/.test(String(pix.note || "")), "forced 分支文案不再拿字节上限说事（这张字节根本没超）");
const dimHost = hostStub(pixPlan, {});
const dim = await H.shrinkBlobForDrag({ size: 1024, type: "image/png" }, { ...FIVE, maxImageDimension: 900 }, dimHost.host, "dimension");
eq(dim.action, "shrunk", "边长超 ⇒ 同样强制缩");
eq(dimHost.canvases[0].width, 900, "画布长边被压到边长上限（targetSides 的第一档）");
eq((await H.shrinkBlobForDrag({ size: 1024, type: "image/png" }, FIVE, hostStub([], {}).host, "")).action, "none", "reason 为空且字节合格 ⇒ 照旧 none（不白解一次图）");
ok(/dragItemTooLarge\(item, limits\)/.test(prepareSlice), "接线层：reason 来自列表行的三项判据，不是只比 blob.size（0.8.0 起 limits 由 readDragImageLimits 解析后传进来）");
ok(/if \(item\.kind === "image"\) return;/.test(CLIENT_SRC), "0.7.8：图片在 startDrag 第一行就交还原生拖拽（不再合成 File、也不再拦）");
ok(/eagerShrinkRef/.test(CLIENT_SRC) && /pumpEagerShrink/.test(CLIENT_SRC), "列表到手就排后台预缩队列（不再只靠 hover 到 dragstart 那几帧）");
ok(/for \(const row of items\)[\s\S]{0,500}dragItemTooLarge\(row, limits\)[\s\S]{0,800}pumpEagerShrink\(\)/.test(CLIENT_SRC), "排队入口用行自带的 size/width/height 判超限（不多打请求）");

section("16. 1.0.0 t24 需求2：托盘整面停拖（属性关掉 + 外层不再按 kind 分档），会话画廊那一侧照旧");
/* 口径翻面的理由写在这（不是随手删钉）：0.7.3「图片变文件名芯片」那轮之后，本仓立过一条
   「全文件不许出现 draggable:false」的规矩 —— 它的前提是【这一页还在拖】。
   1.0.0 t24 需求2（用户 m04708，经队长 m04710 转述）明确把托盘这一面的拖拽下线：
   卡片外层、卡片预览的 img/video/audio、托盘自己灯箱的 img/video/audio 一律显式 draggable:false，
   并在 document 捕获相掐掉文件拖拽（见 tests/verify-1.0.0-assets-followup.mjs 的行为级证明）。
   ⇒ 这条规矩的作用面从「全文件」收窄到「仍在拖的那几处」：内联画廊 / 回合尾画廊 / 共享灯箱
   仍然不写 draggable:false（它们靠 assetDragGuardPropsOf 把图片交还原生拖拽，见 verify-inline-gallery 与 verify-gallery-actions）。
   startDrag / prepareDragShrink 那套实现按裁定先留着（六枚语义钉仍读它内部），已登记为 2.0.0 清理项。 */
const draggableFalse = (CLIENT_SRC.match(/draggable: false/g) || []).length;
ok(draggableFalse >= 7, `托盘这一面至少七处显式 draggable:false（卡片外层 + 卡片预览 img/video/audio + 托盘灯箱 img/video/audio，实得 ${draggableFalse} 处）`);
const draggableTrue = (CLIENT_SRC.match(/draggable: true/g) || []).length;
eq(draggableTrue, 0, `托盘与灯箱不再有任何显式 draggable:true（0.7.x 那种正向声明全部撤掉，实得 ${draggableTrue} 处）`);
ok(/if \(item\.kind === "image"\) return h\("img", \{ src: assetDisplaySrcOf\(item\), alt: item\.name, draggable: false/.test(CLIENT_SRC), "卡片预览图不再自己可拖：显示仍是显示副本（assetDisplaySrcOf），只是不从它发起拖拽");
ok(/h\("video", \{ src: assetRawSrcOf\(open\.path\), draggable: false, controls: true/.test(CLIENT_SRC), "托盘灯箱 video 也不可拖（0.8.x 的「video 由卡片外层发起」一并撤掉）");
ok(/h\("img", \{ src: assetDisplaySrcOf\(open\), alt: open\.name, draggable: false/.test(CLIENT_SRC), "托盘灯箱大图也不可拖（队长 m04886/m04915 裁定：需求1 的「灯箱原样」指按钮组，不等于保留 draggable）");
ok(/event\.dataTransfer\.items\.add\(file\);/.test(CLIENT_SRC) && /if \(item\.kind === "image"\) return;/.test(CLIENT_SRC), "startDrag 那套合成 File 的实现还在（现势已是无人调用的死码 ⇒ 这两条只钉它没被改坏，真正的现势钉是本节上面几条）");

section("18. 0.7.6：DataTransfer 里那份 File 的 type 自己按文件名算，不信 blob.type（真机：<20 MB 的图拖进去也变文件名芯片）");
eq(H.dragMimeOfName("krea2-t2i_00070_.png"), "image/png", "png 原图 ⇒ image/png");
eq(H.dragMimeOfName("image_minimax_h3_image_edit_00003_-preview.jpg"), "image/jpeg", "jpeg 副本 ⇒ image/jpeg");
eq(H.dragMimeOfName("clip-preview.webp"), "image/webp", "webp 副本 ⇒ image/webp");
eq(H.dragMimeOfName("CLIP.MP4"), "video/mp4", "扩展名大小写不敏感（视频卡也走这条路）");
eq(H.dragMimeOfName("no-extension"), "", "没有扩展名 ⇒ 空串，交给 blob.type 兜底");
eq(H.dragMimeOfName(""), "", "空名字不炸");
eq(H.dragMimeOfName("a.unknownext"), "", "不认识的扩展名 ⇒ 空串（绝不瞎猜成 image/*）");
eq(H.dragFileType("krea2-t2i_00070_.png", { type: "" }), "image/png", "blob.type 是空串（dsh-app:// 拿回来的就是这种）⇒ 仍按文件名给出 image/png，宿主才认它是图片");
eq(H.dragFileType("krea2-t2i_00070_.png", null), "image/png", "连 blob 都没有也不影响");
eq(H.dragFileType("weird.bin", { type: "image/png" }), "image/png", "文件名认不出来时退回 blob 声明的 type");
eq(H.dragFileType("weird.bin", { type: "" }), "application/octet-stream", "两头都没有 ⇒ 通用二进制（宿主当普通文件，不假装是图片）");
ok(/const file = new File\(\[payload\], fileName, \{ type: dragFileType\(fileName, payload\) \}\)/.test(CLIENT_SRC), "startDrag 构造 File 时用的就是 dragFileType(fileName, payload)，不是裸 payload.type");
ok(/const declared = blob && typeof blob\.type === "string" \? blob\.type : ""/.test(CLIENT_SRC), "blob.type 只当兜底（真机证明它可以是空串）");
section("17. 0.7.4/0.7.5：编码族按宿主 mediaTypes 挑，且 jpeg 优先（0.7.3 一律编 webp，会话表里没有 webp 就变成文件名芯片）");
eqJson(H.dragPreviewMimes(null), ["image/jpeg", "image/webp"], "宿主没给表 ⇒ jpeg 优先、webp 退路（0.7.5：会话表可能比全局表窄，jpeg 才是各部署都收的那一种）");
eqJson(H.dragPreviewMimes({ mediaTypes: ["image/png", "image/jpeg"] }), ["image/jpeg", "image/png"], "表里没有 webp ⇒ 先 jpeg 再 png（绝不编宿主不收的那族）");
eqJson(H.dragPreviewMimes({ mediaTypes: ["image/webp", "image/png"] }), ["image/webp", "image/png"], "表里同时有 webp/png（没有 jpeg）⇒ webp 优先（alpha 不丢）");
eqJson(H.dragPreviewMimes({ mediaTypes: ["image/gif"] }), [], "表里只有 gif（我们编不出来）⇒ 空表，调用方自己决定接下来怎么办");
eqJson(H.dragPreviewMimes({ mediaTypes: [] }), [], "空表也是空（不当成「没给表」——宿主明确说一张图都不收）");
const jpegOnlyStub = hostStub([{ size: 400000, type: "image/jpeg" }]);
const jpegOnly = await H.shrinkBlobForDrag(BIG, { ...limits(LIMIT), mediaTypes: ["image/jpeg"] }, jpegOnlyStub.host);
eq(jpegOnly.action, "shrunk", "宿主只收 jpeg ⇒ 编出来的 jpeg 副本照样合格");
eq(jpegOnly.mime, "image/jpeg", "回报的 mime 是 jpeg（不是我们过去一律写的 webp）");
eqJson(jpegOnlyStub.encoded.map((e) => e.mime), ["image/jpeg"], "一次编码都不浪费在宿主不收的 webp 上");
eq(jpegOnlyStub.drawn[0].fillRect, true, "jpeg 档照旧先铺白底（透明区不变黑）");
const pngFirstStub = hostStub([{ size: 400000, type: "image/jpeg" }]);
const pngRun = await H.shrinkBlobForDrag(BIG, { ...limits(LIMIT), mediaTypes: ["image/png", "image/jpeg"] }, pngFirstStub.host);
eq(pngRun.mime, "image/jpeg", "表里 jpeg 与 png 都收、但没有 webp ⇒ 第一发就编 jpeg（偏好顺序里 jpeg 在 png 前）");
eqJson(pngFirstStub.encoded.map((e) => e.mime), ["image/jpeg"], "一发命中 ⇒ png 一档都不试（阶梯按可用族数收窄，不白烧编码）");
ok(/const DRAG_ENCODE_PREFERENCE = \["image\/jpeg", "image\/webp", "image\/png"\]/.test(CLIENT_SRC), "编码族偏好表是显式常量（jpeg 优先、webp 保 alpha 次之、png 垫底）");
ok(/const order = mimes\.length > 0 \? mimes : \["image\/jpeg", "image\/webp"\]/.test(CLIENT_SRC), "空表退回 jpeg→webp：客户端不替宿主猜「什么都不收」");
section("19. 0.7.7：合成 File 的拖动仍向 /comfyui/client-report 报一行（宿主到底收到什么）");
{
	/* 复用 §11 的接线 harness：报告桩把 startDrag 报的东西记下来。
	   0.7.8 起图片不再合成 File，所以这里用视频卡片取证；图片那条路径必须一条都不报。 */
	const w19 = makeWiring({ configResponse: CONFIG_OK, rawBlob: SMALL_BLOB, plan: PLAN_OK });
	const MOVIE19 = { path: "store/tmp/clip19.mp4", name: "clip19.mp4", kind: "video", saved: false };
	w19.api.prefetchBlob(MOVIE19);
	await settle();
	const ev19 = fakeEvent();
	w19.api.startDrag(ev19, MOVIE19);
	eq(w19.reports.length, 1, "一次合成拖动只报一行（不刷屏）");
	const report = w19.reports[0];
	eq(report.kind, "drag", "报告 kind 是 drag");
	eq(report.version, PKG_VERSION, "报告带客户端版本（用于区分「新包没装上 / 旧 bundle 还在跑」；0.8.0 起从 package.json 派生，不再钉字面量）");
	eq(report.type, "video/mp4", "报告里的 type 就是真正塞进 DataTransfer 的那份 File.type");
	eq(report.name, "clip19.mp4", "报告里的 name 就是落进输入框的文件名");
	eq(report.size, SMALL_BLOB.size, "报告里的 size 是实际字节数");
	ok(/item=video/.test(report.note ?? ""), "note 里带 item.kind（区分图片/视频/音频卡片）");
	eq(ev19.added.length, 1, "视频只塞一份");
	const ev19b = fakeEvent();
	w19.api.startDrag(ev19b, SMALL_ROW);
	eq(w19.reports.length, 1, "图片不再合成 File ⇒ 也不再上报（原生那份我们看不见，报了会误导）");
}

section("20. 0.8.0：0.7.8 那条「剪贴板绕行」已整体删除（超限图从交付起就有服务端副本）");
ok(!/copyShrunkForPaste/.test(CLIENT_SRC), "复制动作那份实现已删除：全文件 0 命中（0.8.0 验收⑤）");
ok(!/pasteNotes/.test(CLIENT_SRC) && !/setPasteNote/.test(CLIENT_SRC), "它的提示状态也一并删净（不留一个没人写的 state、也没人读它）");
ok(!/"复制缩略图"/.test(CLIENT_SRC), "那枚按钮的文案也不再出现（用户不会看到一个点了没用的入口）");
eq((CLIENT_SRC.match(/ClipboardItem/g) || []).length, 0, "写剪贴板图片的那条 ClipboardItem 通路已撤走（0 命中）");
ok(/if \(item\.kind === "image"\) return;/.test(CLIENT_SRC), "拖动路径只剩原生拖拽这一条：startDrag 对图片仍然第一行就 return（0.8.0 验收⑥）");

section("21. 0.8.0：四处显示地址优先显示副本；另存为／reveal 指向 originPath；卡片外层不再 draggable");
/* 这一节是源码级钉（真求值的纯函数在 tests/verify-thumb-display.mjs 里跑）。这里只钉「装配点有没有接上」，
   因为四处 <img> 的 src 全都要从同一份事实出发，靠的是调用点写法，不是某个函数的返回值。 */
{
	const displayCalls = (CLIENT_SRC.match(/assetDisplaySrcOf\(/g) || []).length;
	ok(displayCalls >= 4, `四处显示地址都由 assetDisplaySrcOf 出（托盘卡片 / 托盘灯箱 / 内联画廊 / 回合尾画廊，实得 ${displayCalls} 处）`);
	ok(!/h\("img", \{ src: `\/comfyui\/assets\/raw\?path=/.test(CLIENT_SRC), "两个画廊的图片格不再手拼 raw 地址 —— 显示地址只有 assetDisplaySrcOf 一个出处（0.7.0 需求⑧ A4 那条同源规矩在 0.8.0 同样成立）");
	ok(/src: assetDisplaySrcOf\(item\)/.test(CLIENT_SRC) && /src: assetDisplaySrcOf\(open\)/.test(CLIENT_SRC), "托盘卡片与托盘灯箱这两处确实用的是显示副本（有副本时）");
	ok(/src: assetDisplaySrcOf\(item\), alt: name, loading: "lazy"/.test(CLIENT_SRC), "内联画廊图片格接上了（item 已并进副本事实）");
	ok(/const item = assetItemWithThumbFacts\(rawItem, factsOf\(rawItem\)\);/.test(CLIENT_SRC), "回合尾画廊的卡片一出生就带副本事实（setOpen 进灯箱的也是带事实的对象）");
	ok(/const item = assetItemWithThumbFacts\(\{ path: file, name, kind: kind === "" \? "file" : kind, live: true \}, thumbFactsOf\(file\)\);/.test(CLIENT_SRC), "内联画廊的 item 同样先并事实（它的 path 是从 SSE 拼出来的，只能靠账本补）");
	ok(/if \(item && item\.kind === "image" && item\.scaled === true\) return Promise\.resolve\(null\);/.test(CLIENT_SRC), "有副本的行连 blob 预取都不做：显示与拖动都是那张 PNG，取原图字节是纯浪费");
	/* 验收②：灯箱里那一行副本说明（托盘自己那份灯箱 + 两处画廊共用的 assetLightbox 各一处）。 */
	ok(/thumbDisplayNoteOf\(item\)/.test(CLIENT_SRC) && /thumbDisplayNoteOf\(open\)/.test(CLIENT_SRC), "灯箱那行「当前显示…显示副本…拖动携带这张」两处都在（共用灯箱 + 托盘自己的灯箱）");
	ok(/const side = thumbSideOf\(row\);/.test(CLIENT_SRC), "说明里的长边数字来自服务端事实（displayWidth/displayHeight 取大者），不是客户端猜的 2048");
	/* 验收③：两个「取原图」的出口只能读 originPath。 */
	ok(/const target = assetOriginPathOf\(item\);/.test(CLIENT_SRC) && /assetRevealBodyOf\(target\)/.test(CLIENT_SRC), "「在资源管理器中显示」读资产行的 originPath（不从副本名剥后缀）");
	ok(/window\.fetch\(assetRawSrcOf\(assetOriginPathOf\(item\) \|\| item\.path\), \{ cache: "no-store" \}\)/.test(CLIENT_SRC), "「另存为…」下载的是原图字节，绝不下载显示副本（否则存下一张 2048px PNG 冒充原图）");
	ok(/originPath[^]{0,200}绝不从副本文件名剥后缀反推/.test(CLIENT_SRC) || /绝不从副本文件名剥后缀反推/.test(CLIENT_SRC), "「副本名不可反推」这条规矩写在代码注释里（撞名回退会切成 a.jpg.png）");
	/* 验收④：徽标只在 scaled=true 出现，且 title 给原图与副本两边的量级。 */
	ok(/thumbBadgeVisible\(item\)/.test(CLIENT_SRC) && /"缩图"/.test(CLIENT_SRC), "卡片有「缩图」徽标，且由 thumbBadgeVisible 把关");
	ok(/const thumbBadgeVisible = \(row\) => !!row && typeof row === "object" && row\.scaled === true;/.test(CLIENT_SRC), "徽标的唯一判据是 scaled===true（scaled=false 既不出现也不提示）");
	ok(/title: thumbBadgeTitleOf\(item\)/.test(CLIENT_SRC), "徽标的 title 带原图字节/像素与副本字节/长边");
	/* 验收⑥（1.0.0 t24 需求2 改写）：卡片外层不再按 kind 分档声明可拖 —— 整块托盘都不发起拖拽。 */
	ok(!/draggable: item\.kind === "image" \? undefined : "true"/.test(CLIENT_SRC), "卡片外层不再出现「image 交原生、video/audio 由外层发起」那套分档声明（1.0.0 t24 需求2 把托盘拖拽整体下线）");
	ok((CLIENT_SRC.match(/draggable: false/g) || []).length >= 7, "托盘这一面显式 draggable:false（旧规矩「全文件不许写 draggable:false」的前提是这一页还在拖，现势不成立了；仍在拖的画廊那一侧由 verify-inline-gallery / verify-gallery-actions 各自钉住）");
	/* 懒生成：超限又没有副本的行才去 POST thumb-build，且绝不在 GET 里生成。 */
	ok(/ASSET_THUMB_BUILD_ROUTE = "\/comfyui\/assets\/thumb-build"/.test(CLIENT_SRC), "懒生成的地址是服务端那条 exact 路由（ASSET_THUMB_BUILD_ROUTE_PATH）");
	ok(/row\.kind !== "image" \|\| row\.scaled === true/.test(CLIENT_SRC), "只对「是图片且还没有副本」的行排队生成（已有副本绝不重跑一次 mini-run）");
	ok(!/fetch\(`[^`]*thumb-src/.test(CLIENT_SRC), "thumb-src 只写进 <img> 的 src，客户端从不去 fetch 它（生成一律走 POST thumb-build —— 服务端在 GET 里绝不生成，一次 mini-run ≈3.75s）");
	ok(/requestThumbBuild/.test(CLIENT_SRC) && /tried/.test(CLIENT_SRC), "同一张原图在一次面板生命周期里只试一次（tried 记账），失败也不刷屏");
}

console.log(`\n${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
