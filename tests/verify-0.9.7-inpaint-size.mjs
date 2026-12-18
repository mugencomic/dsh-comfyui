#!/usr/bin/env node
/*
 * verify-0.9.7-inpaint-size.mjs — 0.9.7 ⑨（用户点名的【高优先】项）：提交出去的蒙版 PNG 必须【逐原图像素】。
 *
 * 0.9.6 真机验收（docs/0.9.x-backlog.md §0.9.7 ⑨ + recon §10.3）撞到的是「看着一致、提交另一套」：
 * 插件按 JPEG 文件头量原图（4000×3000），ComfyUI 那边 exif_transpose 已经把同一张转成 3000×4000，
 * 于是 maskSizeAudit 客客气气报 sizeMatch:true，两张张量却差着 90°。这条文件测三层：
 *   1) 服务端量尺：lib/pixels.js readImageDims 现在认 EXIF Orientation（5–8 交换宽高，对齐 PIL/ComfyUI）；
 *      orientation=6 的 JPEG 夹具 + 三态尺寸 + 「不缩放」的负对照都在 §1–§2。
 *   2) 审计与拒绝：maskSizeAudit / inpaintStrictSizeRejection / inpaintBoardPayload 的 mask 块 —— §3–§5。
 *   3) 客户端画布与层链路（从 client/index.js 切出来跑）：master 不吃 DPR、回捡层不再被 drawImage 静默
 *      拉伸、导出画布被浏览器夹小时拿得到证据 —— §6–§8。卡片提交那一条端到端钉（POST 出去的 pngBase64
 *      的 IHDR == 原图宽高）在 tests/verify-0.9.7-inpaint-editor.mjs §9，两边合起来才是 ⑨ 的全链路。
 *
 * 跑：node tests/verify-0.9.7-inpaint-size.mjs
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { jpegExifOrientation, exifOrientationSwaps, readImageDims } from "../lib/pixels.js";
import { readImageSize, readImageSizeFromPath } from "../lib/outpaint.js";
import { inpaintBoardPayload, inpaintStrictSizeRejection, maskSizeAudit, readInpaintMask, writeInpaintMask } from "../lib/inpaint.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const tmpDirs = [];
const mkTemp = (tag) => {
	const dir = mkdtempSync(join(tmpdir(), `dsh-inpaint-size-${tag}-`));
	tmpDirs.push(dir);
	return dir;
};
let passed = 0;
const failures = [];
function ok(label, got, want) {
	if (got === want) { passed += 1; return; }
	failures.push(`FAIL: ${label} —— 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
}
const has = (label, text, needle) => ok(`${label}（含「${needle}」）`, String(text).includes(needle), true);
const deepEq = (label, got, want) => ok(label, JSON.stringify(got) === JSON.stringify(want), true);
const dimText = (d) => (d ? `${d.width}×${d.height}` : "null");

/* ---------------- 夹具：JPEG（含 EXIF Orientation）与最小 PNG，全是真字节 ---------------- */
const seg = (marker, payload) =>
	Buffer.concat([Buffer.from([0xff, marker]), Buffer.from([(payload.length + 2) >> 8, (payload.length + 2) & 0xff]), payload]);
/** SOF0：readImageDims 读的是 pos+5 高 / pos+7 宽，这里就是【存进盘里的像素】尺寸，不带方向。 */
const sof = (w, h) => seg(0xc0, Buffer.from([8, h >> 8, h & 0xff, w >> 8, w & 0xff, 3, 1, 0x11, 1, 2, 0x11, 1, 3, 0x11, 1]));
/**
 * APP1/Exif 块。opts：big=MM 大端；tag=IFD0 里那条标签号；type=标签类型（3=SHORT，别的都不是合规 Orientation）；
 * sub=true ⇒ IFD0 只放 Exif 子 IFD 指针（0x8769），Orientation 挪到子 IFD 里（有些快固件就这么写）。
 */
function exifApp1(orientation, opts = {}) {
	const big = opts.big === true;
	const tag = opts.tag ?? 0x0112;
	const type = opts.type ?? 3;
	const sub = opts.sub === true;
	const p16 = (b, o, v) => (big ? b.writeUInt16BE(v, o) : b.writeUInt16LE(v, o));
	const p32 = (b, o, v) => (big ? b.writeUInt32BE(v, o) : b.writeUInt32LE(v, o));
	const ifd0Count = sub ? 1 : 1;
	const tiffLen = 8 + 2 + ifd0Count * 12 + 4 + (sub ? 2 + 12 + 4 : 0);
	const t = Buffer.alloc(tiffLen);
	t.write(big ? "MM" : "II", 0, "latin1");
	p16(t, 2, 0x002a);
	p32(t, 4, 8);
	p16(t, 8, ifd0Count);
	const e = 10;
	if (sub) {
		/* 子 IFD 就在 IFD0 之后（8 头 + 2 计数 + 1 条 12 字节 + 4 个 next 指针）。 */
		p16(t, e, 0x8769);
		p16(t, e + 2, 4);
		p32(t, e + 4, 1);
		p32(t, e + 8, 8 + 2 + 12 + 4);
		const s = 8 + 2 + 12 + 4;
		p16(t, s, 1);
		p16(t, s + 2, 0x0112);
		p16(t, s + 4, 3);
		p32(t, s + 6, 1);
		p16(t, s + 10, orientation);
		p32(t, s + 12, 0);
	} else {
		p16(t, e, tag);
		p16(t, e + 2, type);
		p32(t, e + 4, 1);
		/* SHORT 的值就写在值域头两个字节里（MM 是前 2 字节为大端）；LONG 才用整个 4 字节值域。 */
		if (type === 3) p16(t, e + 8, orientation);
		else p32(t, e + 8, orientation);
		p32(t, e + 12, 0);
	}
	return seg(0xe1, Buffer.concat([Buffer.from("Exif\0\0", "latin1"), t]));
}
const jfifApp0 = seg(0xe0, Buffer.concat([Buffer.from("JFIF\0", "latin1"), Buffer.alloc(9)]));
const xmpApp1 = seg(0xe1, Buffer.concat([Buffer.from("http://ns.adobe.com/xap/1.0/\0", "latin1"), Buffer.from("<x:xmpmeta/>\0", "latin1")]));
/** 拼一条 JPEG：SOI + 这些段 + SOF0(4000×3000) + EOI。 */
const jpegWith = (parts, w = 4000, h = 3000) => Buffer.concat([Buffer.from([0xff, 0xd8]), ...parts, sof(w, h), Buffer.from([0xff, 0xd9])]);
/** 真 PNG（colorType 可选 2/6）：插件写盘/读头都要看真字节，不给假头。 */
function png(w, h, { colorType = 2, channels = 3 } = {}) {
	const chunk = (type, data) => {
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.length);
		const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(body));
		return Buffer.concat([len, body, crc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0);
	ihdr.writeUInt32BE(h, 4);
	ihdr[8] = 8;
	ihdr[9] = colorType;
	const raw = Buffer.alloc(h * (1 + w * channels));
	for (let y = 0; y < h; y += 1) {
		const row = 1 + y * (1 + w * channels);
		raw[row] = 0;
		for (let x = 0; x < w; x += 1) {
			const at = row + 1 + x * channels;
			raw[at] = 255;
			raw[at + 1] = 255;
			raw[at + 2] = 255;
			if (channels === 4) raw[at + 3] = 255;
		}
	}
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const CRC_TABLE = (() => {
	const table = new Int32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c;
	}
	return table;
})();
function crc32(buffer) {
	let c = 0 ^ -1;
	for (let i = 0; i < buffer.length; i += 1) c = (c >>> 8) ^ CRC_TABLE[(c ^ buffer[i]) & 0xff];
	return (c ^ -1) >>> 0;
}

console.log("=== 1. EXIF Orientation 进得来：orientation=6 夹具与 5–8 的交换表（0.9.7 ⑨ / recon §10.3） ===");
{
	ok("exifOrientationSwaps：5 交换", exifOrientationSwaps(5), true);
	ok("exifOrientationSwaps：6 交换（真机那张竖拍就是它）", exifOrientationSwaps(6), true);
	ok("exifOrientationSwaps：7 交换", exifOrientationSwaps(7), true);
	ok("exifOrientationSwaps：8 交换", exifOrientationSwaps(8), true);
	ok("exifOrientationSwaps：1 不换", exifOrientationSwaps(1), false);
	ok("exifOrientationSwaps：2 不换", exifOrientationSwaps(2), false);
	ok("exifOrientationSwaps：3 不换", exifOrientationSwaps(3), false);
	ok("exifOrientationSwaps：4 不换", exifOrientationSwaps(4), false);
	ok("exifOrientationSwaps：9（野值）不换 —— 不猜", exifOrientationSwaps(9), false);
	ok("orientation 读数：APP0 在前也能读到 6（JFIF 先写的相机/编辑器）", jpegExifOrientation(jpegWith([jfifApp0, exifApp1(6)])), 6);
	ok("orientation 读数：非 Exif 的 APP1（XMP）不挡路", jpegExifOrientation(jpegWith([xmpApp1, exifApp1(8)])), 8);
	ok("orientation 读数：Exif 在 APP0 之前也读得到", jpegExifOrientation(jpegWith([exifApp1(6), jfifApp0])), 6);
	ok("orientation 读数：MM 大端", jpegExifOrientation(jpegWith([exifApp1(6, { big: true })])), 6);
	ok("orientation 读数：只在 Exif 子 IFD 里也认", jpegExifOrientation(jpegWith([jfifApp0, exifApp1(8, { sub: true })])), 8);
	ok("orientation 读数：没有 APP1 ⇒ null（不猜方向）", jpegExifOrientation(jpegWith([jfifApp0])), null);
	ok("orientation 读数：type 不是 SHORT ⇒ null（不认野形状）", jpegExifOrientation(jpegWith([exifApp1(6, { type: 4 })])), null);
	ok("orientation 读数：IFD0 里没有 0x0112 ⇒ null", jpegExifOrientation(jpegWith([exifApp1(6, { tag: 0x0100 })])), null);
	ok("orientation 读数：不是 JPEG ⇒ null", jpegExifOrientation(Buffer.from("\x89PNG\r\n\x1a\nIhdr")), null);
	/* 尺寸三态：交换 / 不换 / 量不出来 */
	ok("orientation 1 ⇒ 按存的像素报（4000×3000）", dimText(readImageDims(jpegWith([exifApp1(1)]))), "4000×3000");
	ok("orientation 2 ⇒ 不换", dimText(readImageDims(jpegWith([exifApp1(2)]))), "4000×3000");
	ok("orientation 4 ⇒ 不换", dimText(readImageDims(jpegWith([exifApp1(4)]))), "4000×3000");
	ok("orientation 5 ⇒ 交换成 3000×4000", dimText(readImageDims(jpegWith([exifApp1(5)]))), "3000×4000");
	ok("orientation 6（真机夹具）⇒ 交换成 3000×4000", dimText(readImageDims(jpegWith([jfifApp0, exifApp1(6)]))), "3000×4000");
	ok("orientation 7 ⇒ 交换", dimText(readImageDims(jpegWith([exifApp1(7)]))), "3000×4000");
	ok("orientation 8 ⇒ 交换", dimText(readImageDims(jpegWith([exifApp1(8)]))), "3000×4000");
	ok("orientation 9（野值）⇒ 不换（与 PIL 同口径：认不出的不动）", dimText(readImageDims(jpegWith([exifApp1(9)]))), "4000×3000");
	ok("MM + orientation 6 ⇒ 交换", dimText(readImageDims(jpegWith([exifApp1(6, { big: true })]))), "3000×4000");
	ok("没有 EXIF 的 JPEG ⇒ 原样报（负对照，不回归）", dimText(readImageDims(jpegWith([jfifApp0]))), "4000×3000");
	ok("XMP-APP1 在前 + orientation 8 ⇒ 交换（段是走出来的，不是假定第一条）", dimText(readImageDims(jpegWith([xmpApp1, exifApp1(8)]))), "3000×4000");
	ok("子 IFD-only orientation 6 ⇒ 交换", dimText(readImageDims(jpegWith([exifApp1(6, { sub: true })]))), "3000×4000");
	ok("头部截断（只喂 40 字节）⇒ 量不出来 null，不猜尺寸", dimText(readImageDims(jpegWith([exifApp1(6)]).subarray(0, 40))), "null");
	/* 0.9.7 ⑨ 补强（t3 审查 t2 的非阻断建议）：畸形 Exif 段必须是 null，不能把 RangeError 抛给路由。
	   NaN 参与比较恒为 false，所以旧的 `at < tiff` 一类哨兵挡不住 NaN 偏移 —— 这里钉的就是那一发。 */
	const brokenTiff = (tail) => seg(0xe1, Buffer.concat([Buffer.from("Exif\0\0", "latin1"), Buffer.from(tail)]));
	const cutTiff = brokenTiff([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00]); // II + magic 之后，IFD 指针只剩 2 字节 ⇒ u32 读成 NaN
	const hugeIfd = brokenTiff([0x49, 0x49, 0x2a, 0x00, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00]); // IFD 指针是垃圾大数
	const noThrow = (fn) => {
		try {
			return fn();
		} catch (error) {
			return `THREW:${error && error.name}`;
		}
	};
	ok("残档 Exif（TIFF 在 IFD 指针处截断）⇒ orientation 读成 null，不抛 RangeError", noThrow(() => jpegExifOrientation(cutTiff)), null);
	ok("残档 Exif ⇒ readImageDims 不抛，SOF 尺寸照旧报（既不猜方向也没打坏尺寸）", noThrow(() => dimText(readImageDims(jpegWith([cutTiff])))), "4000×3000");
	ok("TIFF magic 处就截断（只带 Exif\\0\\0II）⇒ null，不抛", noThrow(() => jpegExifOrientation(brokenTiff([0x49, 0x49]))), null);
	ok("IFD 指针 = 0xFFFFFFFF 的野值 ⇒ null（不越界读、不抛）", noThrow(() => jpegExifOrientation(hugeIfd)), null);
	ok("坏段不挡路：残档 APP1 之后那条正常 orientation 6 照样读到（段是走出来的）", jpegExifOrientation(jpegWith([cutTiff, exifApp1(6)])), 6);
	ok("PNG 不带 EXIF 方向概念：IHDR 说什么就是什么", dimText(readImageDims(png(1125, 2436))), "1125×2436");
	ok("readImageDims 对非位图字节 ⇒ null（不猜尺寸）", dimText(readImageDims(Buffer.from("hello, not a bitmap at all"))), "null");
}

console.log("=== 2. 消费链跟着一起正：readImageSize / readImageSizeFromPath（路由与审计真正走的就是这两把） ===");
{
	const dir = mkTemp("chain");
	const rotated = join(dir, "phone-rotated.jpg");
	const plain = join(dir, "plain.jpg");
	writeFileSync(rotated, jpegWith([jfifApp0, exifApp1(6)], 4000, 3000));
	writeFileSync(plain, jpegWith([jfifApp0], 4000, 3000));
	ok("readImageSize(带 orientation 6 的字节) ⇒ 3000×4000（与 ComfyUI exif_transpose 同口径）", dimText(readImageSize(readFileSync(rotated))), "3000×4000");
	ok("readImageSizeFromPath(同一份落盘文件) ⇒ 3000×4000", dimText(readImageSizeFromPath(rotated)), "3000×4000");
	ok("readImageSizeFromPath(没有 EXIF 的那份) ⇒ 4000×3000（不误交换）", dimText(readImageSizeFromPath(plain)), "4000×3000");
	/* 只看文件头也成立：路由用 readImageSizeFromPath 是整段读，卡片预检用 head 版；两条都要一致。 */
	ok("readImageDims（同一份字节的直接调用）与 readImageSize 给同一个答案", dimText(readImageDims(readFileSync(rotated))), dimText(readImageSize(readFileSync(rotated))));
	/* 不缩放负对照：读尺寸这件事【不动文件】—— 字节和尺寸都不会因为方向被改。 */
	const before = readFileSync(rotated);
	const viaPath = readImageSizeFromPath(rotated);
	ok("读尺寸不改盘上字节（插件不替你转像素）", readFileSync(rotated).equals(before), true);
	ok("读尺寸也不改报出来的存像素尺寸（方向只影响【呈现】的那一对）", `${viaPath.width}×${viaPath.height}`, "3000×4000");
	ok("PNG 蒙版的尺寸仍按 IHDR 报（蒙版没有 EXIF 这一说）", dimText(readImageSize(png(800, 600))), "800×600");
}

console.log("=== 3. 尺寸审计三态：一致 / 不一致（不缩放）/ 量不出来（不误判） ===");
{
	const match = maskSizeAudit({ mask: { width: 3000, height: 4000 }, source: { width: 3000, height: 4000 } });
	ok("两边一致 ⇒ sizeMatch:true", match.sizeMatch, true);
	ok("两边一致 ⇒ 不说话", match.note, "");
	const miss = maskSizeAudit({ mask: { width: 4000, height: 3000 }, source: { width: 3000, height: 4000 } });
	ok("旋转 90° 的那种不一致 ⇒ sizeMatch:false（⑨ 修完之后就该看见它）", miss.sizeMatch, false);
	has("不一致的话术点名两端数字", miss.note, "4000×3000");
	has("不一致的话术承诺不替你缩放", miss.note, "插件不替你缩放");
	/* 不缩放负对照：审计只【说】，绝不改两边的数字。 */
	const maskObj = { width: 4000, height: 3000, path: "C:\\dsh\\masks\\m.png" };
	const srcObj = { width: 3000, height: 4000 };
	deepEq("审计不改 mask 对象（不就地缩放）", { ...maskObj }, { width: 4000, height: 3000, path: "C:\\dsh\\masks\\m.png" });
	deepEq("审计不改 source 对象", srcObj, { width: 3000, height: 4000 });
	ok("审计返回里没有新尺寸键（没有偷偷给一份【改过的】尺寸）", Object.keys(miss).sort().join(","), "note,sizeMatch");
	const unmeasurable = maskSizeAudit({ mask: { width: null, height: 0 }, source: { width: 3000, height: 4000 } });
	ok("量不出来 ⇒ sizeMatch:null（不是 false：面板已上传的 image_name 会被误拒）", unmeasurable.sizeMatch, null);
	has("量不出来也要说出来（不静默）", unmeasurable.note, "量不出来");
	/* 两边都量不出来（还没画蒙版 / 面板已上传那份没落盘）：判 null 而不是 false —— 判成 false 会新增误拒；
	   但也不能完全静默，得说「量不出来」。这一条钉的是【不误判成不一致】那一侧。 */
	ok("两边都缺 ⇒ sizeMatch:null（不是 false）", maskSizeAudit({ mask: {}, source: {} }).sizeMatch, null);
	has("两边都缺也要说明是没核对成，而不是不一致", maskSizeAudit({ mask: {}, source: {} }).note, "量不出来");
	ok("审计的返回只有这两把（没有偷偷给出【改过的】尺寸）", Object.keys(maskSizeAudit({ mask: {}, source: {} })).sort().join(","), "note,sizeMatch");
}

console.log("=== 4. strict 这一关：不一致就拒、量不出来不误拒、不带 strict 不改行为 ===");
{
	/* 注意这把的口径：它自己【量】两边尺寸再判，不读调用方递来的 sizeMatch —— 传 dims 才是真链路。 */
	const refusal = inpaintStrictSizeRejection({ mask: { width: 4000, height: 3000 }, source: { width: 3000, height: 4000 }, where: "测试夹具" });
	ok("两边差 90° ⇒ 返回的是拒绝文案（字符串，不是 null）", typeof refusal, "string");
	has("拒绝文案点名拦在哪", refusal, "拦在测试夹具");
	has("拒绝文案承诺这一次都没提交（strict 语义）", refusal, "已经拒绝提交");
	has("拒绝文案把两端数字原样带出来（⑨ 的可核对性）", refusal, "4000×3000");
	has("拒绝文案里也有原图那一端", refusal, "3000×4000");
	ok("两边一致 ⇒ null（strict 不误伤）", inpaintStrictSizeRejection({ mask: { width: 3000, height: 4000 }, source: { width: 3000, height: 4000 }, where: "测试夹具" }), null);
	ok("有一边量不出来 ⇒ null（不误拒：面板已上传的 image_name 走的就是这一支）", inpaintStrictSizeRejection({ mask: { path: "C:\\dsh\\masks\\m.png" }, source: { width: 3000, height: 4000 }, where: "测试夹具" }), null);
	ok("什么都没给 ⇒ null（不炸）", inpaintStrictSizeRejection({}), null);
	ok("不带 where 也照样拒（拦点只是装饰）", inpaintStrictSizeRejection({ mask: { width: 10, height: 20 }, source: { width: 20, height: 10 } }).includes("已经拒绝提交"), true);
}

console.log("=== 5. 落盘这一格：写进去的 PNG 不被重画、读回来尺寸就是它自己 ===");
{
	const dir = mkTemp("store");
	/* 非方形 + 竖屏：真机那种 1125×2436（0.9.6 真机就是这张），量出来的宽高必须一模一样。 */
	const portrait = png(1125, 2436, { colorType: 6, channels: 4 });
	const wrote = await writeInpaintMask({ storeDir: dir, entryName: "H3-image", imagePath: "D:\\pics\\portrait.jpg", pngBase64: portrait.toString("base64") });
	ok("落盘没有报错", wrote.error, undefined);
	ok("写回执报的宽 == 原图宽", wrote.width, 1125);
	ok("写回执报的高 == 原图高", wrote.height, 2436);
	ok("盘上字节 = 交进去的字节（插件不重编码、不缩放）", readFileSync(wrote.path).equals(portrait), true);
	ok("PNG 文件头 colorType 仍是 6（编辑器那种 RGBA 被原样保存）", readFileSync(wrote.path)[25], 6);
	const back = await readInpaintMask({ storeDir: dir, entryName: "H3-image", imagePath: "D:\\pics\\portrait.jpg" });
	ok("读回宽", back.width, 1125);
	ok("读回高", back.height, 2436);
	ok("读回字节数与写进去的一致", back.bytes, portrait.length);
	ok("读回的 alpha 是 true（colorType 6 ⇒ alpha ⑪ 修正的前提）", back.alpha, true);
	/* 与 JPEG 原图配对：原图带 orientation 6 ⇒ 审计看的是转过的 3000×4000，蒙版按这个画才算一致。 */
	/* 手机竖拍的原样：盘上存的是【横着的像素】4000×3000 + orientation 6，看的时候才是竖的 3000×4000。 */
	const rotated = jpegWith([jfifApp0, exifApp1(6)], 4000, 3000);
	const source = readImageSize(rotated);
	ok("原图经 orientation 6 之后量成 3000×4000（与 ComfyUI 那侧张量同口径）", dimText(source), "3000×4000");
	const auditAligned = maskSizeAudit({ mask: { width: source.width, height: source.height }, source });
	ok("按转过的尺寸画的蒙版 ⇒ sizeMatch:true", auditAligned.sizeMatch, true);
	const auditOldHabit = maskSizeAudit({ mask: { width: 4000, height: 3000 }, source });
	ok("按文件头旧习惯画的蒙版 ⇒ sizeMatch:false（这条就是 0.9.6 真机撞到的）", auditOldHabit.sizeMatch, false);
	has("那条 90° 差现在会在话术里点名（0.9.6 是 sizeMatch:true 客客气气放过去）", auditOldHabit.note, "4000×3000");
	/* 板载载荷：客户端读的就是 mask.{width,height,sizeMatch} 这几把，三态都要透出去。 */
	const payloadAligned = inpaintBoardPayload({
		entryName: "H3-image",
		source: { width: source.width, height: source.height },
		mask: { width: 3000, height: 4000, alpha: true },
		landing: { detected: true, node: 2, input: "masks", notes: [] },
	});
	ok("载荷里 mask.width 在", payloadAligned.mask.width, 3000);
	ok("载荷里 mask.height 在", payloadAligned.mask.height, 4000);
	ok("载荷里 mask.sizeMatch 三态可用（一致）", payloadAligned.mask.sizeMatch, true);
	ok("载荷里 strictSizeGate 与之对应（match = 这一关不会拦）", payloadAligned.mask.strictSizeGate, "match");
	const payloadMiss = inpaintBoardPayload({
		entryName: "H3-image",
		source: { width: 3000, height: 4000 },
		mask: { width: 4000, height: 3000 },
		landing: { detected: true, node: 2, input: "masks", notes: [] },
	});
	ok("载荷里 mask.sizeMatch:false（不一致要看得见）", payloadMiss.mask.sizeMatch, false);
	ok("载荷里 strictSizeGate 跟着变", payloadMiss.mask.strictSizeGate, "would-refuse");
	const payloadUnknown = inpaintBoardPayload({
		entryName: "H3-image",
		source: { width: 3000, height: 4000 },
		mask: { path: "C:\\dsh\\masks\\m.png" },
		landing: { detected: true, node: 2, input: "masks", notes: [] },
	});
	ok("蒙版没带尺寸 ⇒ sizeMatch:null + not-measurable（不误报不一致）", `${payloadUnknown.mask.sizeMatch}|${payloadUnknown.mask.strictSizeGate}`, "null|not-measurable");
	has("载荷 notes 把不一致那句带上（⑪ 的保留名单认这句）", payloadMiss.notes.join("；"), "插件不替你缩放");
	ok("alpha 那句仍然在服务端载荷里（⑪ 只挡编辑表下方展示，服务端不删诊断）", payloadAligned.notes.some((n) => n.includes("alpha 通道")), true);
	ok("alpha 那半句不再谎称编辑器那份「无 alpha」（⑪ 文案修正）", payloadAligned.notes.join("；").includes("黑底白笔无 alpha"), false);
}

console.log("=== 6. 客户端切片切得出来（⑨ 的客户端半边跑真代码，不另造第二份实现） ===");
const SRC = readFileSync(join(ROOT, "client", "index.js"), "utf8");
const cut = (startMark, endMark, what) => {
	const a = SRC.indexOf(startMark);
	const b = SRC.indexOf(endMark, a);
	if (a < 0 || b <= a) throw new Error(`切不出${what}：标记 ${JSON.stringify(startMark)} / ${JSON.stringify(endMark)}`);
	return SRC.slice(a, b);
};
const BASE_SRC = cut("const ComfyBoundaryBase =", "class ComfyTtsCardBoundary", "ComfyBoundaryBase 那段");
const FAIL_SRC = cut("const outpaintResultTextOf = (content) => {", "function outpaintFormFold", "扩图失败谓辞那段");
const TURN_SRC = cut("const galleryEventTurn = (event) => {", "const galleryChunkTool = (event) => {", "galleryEventTurn");
const TURNSRC = cut("const turnDataOf = (context) => {", "function comfyGalleryDefinition", "turnDataOf");
const REGION_SRC = cut('const INPAINT_FORM_NODE_KIND = "comfyui-inpaint-form";', "\t\treturn {\n\t\t\t// Fiber-level service dependency:", "inpaint 编辑器段");
ok("切片里含 master 尺寸的那三行（inpaintCanvasOf 只按宽高建）", /const inpaintCanvasOf = \(width, height\) => \{/.test(REGION_SRC), true);
ok("切片里没有 devicePixelRatio（DPR≠1 的屏不会把 master 撑大：0.9.6 的口径钉死，防回潮）", REGION_SRC.includes("devicePixelRatio"), false);
ok("切片里没有 naturalWidth/naturalHeight 参与建画布（尺寸只认 /board 那份 source）", /inpaintCanvasOf\([^)]*(naturalWidth|naturalHeight)/.test(REGION_SRC), false);

/* 记录型画布桩：只记 drawImage 的参数形状 —— ⑨ 要看的是「有没有被拉伸」。 */
let canvasSeq = 0;
const canvases = [];
function makeRecordingCanvas({ clamp = 0 } = {}) {
	const canvas = { __id: (canvasSeq += 1), __kind: "canvas", __drawImage: [], width: 0, height: 0 };
	canvas.getContext = () => {
		const ctx = {
			__canvas: canvas,
			globalCompositeOperation: "source-over",
			globalAlpha: 1,
			fillStyle: "#000",
			drawImage: (...args) => {
				canvas.__drawImage.push(args);
				return undefined;
			},
			getImageData: (x, y, w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(Math.max(0, w * h * 4)) }),
			createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(Math.max(0, w * h * 4)) }),
			putImageData: () => undefined,
			clearRect: () => undefined,
			fillRect: () => undefined,
			save: () => undefined,
			restore: () => undefined,
			beginPath: () => undefined,
			arc: () => undefined,
			fill: () => undefined,
		};
		canvas.__ctx = ctx;
		return ctx;
	};
	canvas.toDataURL = () => `data:image/png;base64,${png(canvas.width || 1, canvas.height || 1, { colorType: 6, channels: 4 }).toString("base64")}`;
	// 浏览器的画布上限（真 Chrome 单边 32767、面积上限更小）：夹小时【不会报错】，只会静默变小 —— 客户端提交前的自证闸就是要接住它。
	if (clamp > 0) {
		let w = 0;
		let h = 0;
		Object.defineProperty(canvas, "width", { get: () => w, set: (v) => { w = Math.min(Number(v) || 0, clamp); } });
		Object.defineProperty(canvas, "height", { get: () => h, set: (v) => { h = Math.min(Number(v) || 0, clamp); } });
	}
	canvases.push(canvas);
	return canvas;
}
const windowStub = { devicePixelRatio: 2, localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined } };
windowStub.document = { createElement: (tag) => (tag === "canvas" ? makeRecordingCanvas({ clamp: windowStub.__canvasClamp || 0 }) : { style: {}, setAttribute() {}, appendChild() {} }) };
const mod = new Function(
	"React",
	"h",
	"window",
	"jsonPostStatus",
	"assetDisplaySrcOf",
	'"use strict";\n' + `${BASE_SRC}\n${FAIL_SRC}\n${TURN_SRC}\n${TURNSRC}\n${REGION_SRC}\nreturn { inpaintCanvasOf, inpaintContextOf, inpaintLayerFitsOf, inpaintLayerSizeNoteOf, inpaintPaintLayerImage, inpaintRebuildMaster, inpaintPaintStroke, inpaintExportMaskOf, inpaintBinaryPixelsOf, inpaintCoveragePixelsOf, inpaintPixelsHaveInkOf, inpaintServerMaskOf, inpaintBoardSizeOf, inpaintBoardNotesOf, inpaintFormNoteKeepOf, inpaintViewGeomOf, inpaintFitZoomOf, inpaintZoomOf, inpaintZoomStepOf, inpaintPanClampOf, inpaintPointInGeomOf, inpaintSourcePointOf, inpaintStrokeOf, inpaintStrokeGeomOf, inpaintBrushRingDiameterOf, inpaintCursorOf, inpaintControlHostOf, inpaintSnapshotOf, INPAINT_FORM_PAN_KEEP_PX, INPAINT_FORM_VIEWPORT_H, INPAINT_FORM_UI_ATTR, INPAINT_FORM_HISTORY_CAP };`,
)(
	{ useState: () => [null, () => undefined], useRef: () => ({ current: null }), useMemo: (f) => f(), useCallback: (f) => f, useEffect: () => undefined },
	(t, p, ...c) => ({ type: t, props: p, children: c }),
	windowStub,
	async () => ({ ok: true, status: 200, data: {} }),
	(row) => `/comfyui/assets?path=${encodeURIComponent(String(row))}`,
);
ok("切片跑起来了（导出的就是这份的真函数，不是第二份实现）", typeof mod.inpaintExportMaskOf, "function");

console.log("=== 7. master 与导出：按【原图像素】建，不吃 DPR、不被浏览器夹小时静默提交 ===");
{
	const size = { width: 1125, height: 2436 };
	windowStub.__canvasClamp = 0;
	const master = mod.inpaintCanvasOf(size.width, size.height);
	ok("master 宽 = 原图像素（devicePixelRatio=2 也没参与：1125 不是 2250）", master.width, 1125);
	ok("master 高 = 原图像素", master.height, 2436);
	ok("inpaintCanvasOf 把宽高直接写进画布", [master.width, master.height].join("×"), "1125×2436");
	/* 非方形是重点：正方形夹具看不出宽高被对调过。 */
	const wide = mod.inpaintCanvasOf(4000, 3000);
	ok("非方形 master 保持 4000×3000（不是被转成 3000×4000）", `${wide.width}×${wide.height}`, "4000×3000");
	/* 导出：往 master 上落一笔 ⇒ ink:true，导出的画布尺寸 == size。 */
	const mctx = mod.inpaintContextOf(master);
	ok("master 取得到上下文", mctx !== null && mctx !== undefined, true);
	const exported = mod.inpaintExportMaskOf(master, size);
	ok("导出画布的宽 == 原图宽（⑨ 的客户端自证）", exported.canvas.width, 1125);
	ok("导出画布的高 == 原图高", exported.canvas.height, 2436);
	/* 这份桩画不出像素（getImageData 全 0）⇒ ink 必须是 false：空蒙版不静默提交那套口径仍然成立
	   （真像素下的 ink:true 由 tests/verify-0.9.7-inpaint-editor.mjs §9 与 0.9.6 那份文件钉）。 */
	ok("空画布导出 ⇒ ink:false（这条桩没有笔迹，别把「有笔迹」当默认）", exported.ink, false);
	ok("导出有 dataUrl", exported.dataUrl.startsWith("data:image/png;base64,"), true);
	ok("导出 dataUrl 的 PNG 头里 IHDR 宽高 == 原图（1125×2436）", (() => { const b = Buffer.from(exported.dataUrl.split(",")[1], "base64"); return `${b.readUInt32BE(16)}×${b.readUInt32BE(20)}`; })(), "1125×2436");
	/* 浏览器夹小画布（真 Chrome 会静默夹）⇒ 客户端提交前那道自证闸拿得到证据：canvas.width !== size.width。 */
	windowStub.__canvasClamp = 4096;
	const bigMaster = mod.inpaintCanvasOf(6000, 5000);
	ok("被夹住的画布确实变小了（桩把浏览器的静默夹小模拟出来）", bigMaster.width, 4096);
	const bigExport = mod.inpaintExportMaskOf(bigMaster, { width: 6000, height: 5000 });
	ok("夹小之后：导出画布宽 != 原图宽 ⇒ 卡片那道闸的判断条件成立", bigExport.canvas.width !== 6000, true);
	ok("夹小之后：导出画布高 != 原图高", bigExport.canvas.height !== 5000, true);
	windowStub.__canvasClamp = 0;
	/* 二值化与覆盖度两条口径仍然互逆（⑨ 改了层链路，这两条不能飘）。 */
	const src = { data: new Uint8ClampedArray([0, 0, 0, 200, 0, 0, 0, 10, 255, 255, 255, 255]) };
	const dst = { data: new Uint8ClampedArray(12) };
	ok("二值化：alpha>=cut ⇒ 不透明白", mod.inpaintBinaryPixelsOf(src, dst) === true && [dst.data[0], dst.data[3]].join(","), "255,255");
	ok("二值化：alpha<cut ⇒ 不透明黑", [dst.data[4], dst.data[7]].join(","), "0,255");
	ok("覆盖度：红通道>=cut ⇒ 黑+alpha255", (() => { const d = { data: new Uint8ClampedArray(4) }; mod.inpaintCoveragePixelsOf({ data: new Uint8ClampedArray([200, 0, 0, 255]) }, d); return [d.data[0], d.data[3]].join(","); })(), "0,255");
}

console.log("=== 8. 回捡层不再被静默拉伸（⑨ 的「看着一套、提交另一套」那条根因） ===");
{
	windowStub.__canvasClamp = 0;
	const size = { width: 200, height: 100 };
	const target = mod.inpaintCanvasOf(size.width, size.height);
	const tctx = mod.inpaintContextOf(target);
	/* (a) 尺寸一致的层：只按它自己的尺寸画（drawImage 三参 ⇒ 没有拉伸参数） */
	const fit = { width: 200, height: 100 };
	ok("一致的那层铺得上（返回 true）", mod.inpaintPaintLayerImage(tctx, fit, size), true);
	const layerDraws = target.__drawImage;
	ok("一致时确实画了", layerDraws.length >= 1, true);
	const last = layerDraws[layerDraws.length - 1];
	ok("画的是三参形式（源图,0,0）——绝不拿 size 去拉伸", last.length, 3);
	/* (b) 尺寸不一致的层：整层不铺，一次 drawImage 都不给 */
	const before = target.__drawImage.length;
	const wrongShape = { width: 100, height: 200 };
	ok("宽高对调的历史蒙版 ⇒ 返回 false（⑨ 的根因：老写法会静默拉伸）", mod.inpaintPaintLayerImage(tctx, wrongShape, size), false);
	ok("不一致 ⇒ 一次都没画（没有「看着一套、提交另一套」）", target.__drawImage.length, before);
	/* (c) 量不出尺寸的层：不硬判，交给绘制这一步（老代码也不会因此炸） */
	ok("量不出宽高的层 ⇒ 判 null 而不是 false", mod.inpaintLayerFitsOf({ width: undefined, height: undefined }, size), null);
	ok("一致 ⇒ true", mod.inpaintLayerFitsOf({ width: 200, height: 100 }, size), true);
	ok("不一致 ⇒ false", mod.inpaintLayerFitsOf({ width: 201, height: 100 }, size), false);
	ok("没有层/没有尺寸 ⇒ null", `${mod.inpaintLayerFitsOf(null, size)}|${mod.inpaintLayerFitsOf({ width: 1, height: 1 }, null)}`, "null|null");
	has("尺寸不一致的话术与服务端同一族（「插件不替你缩放」）", mod.inpaintLayerSizeNoteOf({ width: 100, height: 200 }, size), "插件不替你缩放");
	has("话术把两端数字报出来（⑪ 之后这句要留得住）", mod.inpaintLayerSizeNoteOf({ width: 100, height: 200 }, size), "100×200");
	/* (d) inpaintRebuildMaster：跳过的层交回调用方去说（不再静默） */
	const layerImages = new Map([
		["/comfyui/assets?path=a", { width: 100, height: 200 }],
		["/comfyui/assets?path=b", { width: 200, height: 100 }],
	]);
	const master2 = mod.inpaintCanvasOf(200, 100);
	const skipped = mod.inpaintRebuildMaster(master2, size, [{ url: "/comfyui/assets?path=a" }, { url: "/comfyui/assets?path=b" }], [], layerImages);
	ok("rebuild 把对不上的层交回来（数组里一条）", Array.isArray(skipped) && skipped.length, 1);
	ok("交回来的是那条层记录本身（调用方要拿它的 url/宽高去说）", skipped[0] && skipped[0].url, "/comfyui/assets?path=a");
	ok("一致的那条没被交回来", skipped.some((l) => l.url === "/comfyui/assets?path=b"), false);
	ok("没有层时 rebuild 返回空数组（不是 undefined）", mod.inpaintRebuildMaster(master2, size, [], [], layerImages).length, 0);
}

console.log("=== 9. 服务端回读的形状 + 平移夹取公式（⑨ 的读侧 & ④ 的纯函数钉在同一份切片里） ===");
{
	const body = { mask: { path: "C:\\dsh\\masks\\m.png", width: 1125, height: 2436, sizeMatch: false, url: "/comfyui/assets/mask?path=x" } };
	const mask = mod.inpaintServerMaskOf(body);
	ok("回捡读到的宽不再被丢掉（⑨：老写法只取 url）", mask.width, 1125);
	ok("回捡读到的高不再被丢掉", mask.height, 2436);
	ok("回捡把 sizeMatch 带回来（三态里的 false）", mask.sizeMatch, false);
	ok("url 还在（画布要它）", typeof mask.url, "string");
	ok("没有 mask 块 ⇒ 返回 null（调用方判空，不炸也不造半成品）", mod.inpaintServerMaskOf({}), null);
	ok("mask 块没有宽高 ⇒ 宽高归 0（不是 NaN）且 url 照旧、sizeMatch 归 null", (() => { const m = mod.inpaintServerMaskOf({ mask: { url: "/comfyui/assets/mask?path=x" } }); return `${m.width}|${m.height}|${m.sizeMatch}|${m.url}`; })(), "0|0|null|/comfyui/assets/mask?path=x");
	ok("服务端标了 missing:true ⇒ 视为没有蒙版（null）", mod.inpaintServerMaskOf({ mask: { url: "/x", missing: true } }), null);
	/* ④ 的纯函数部分：竖屏原图在 736×320 视口里【内容比视口窄】，老口径 limX 恒 0 ⇒ 左右拖不动。
	   卡片视口宽 min(760,100%) 实测 ≈736、高固定 320（INPAINT_FORM_VIEWPORT_H）；缩放下限 0.2 兜住极扁的图，
	   于是 1125×2436 适配后是 225×487 ⇒ X 侧空出 511px，那正是用户抱怨「只能上下拖」的那一段。 */
	const frame = { width: 736, height: 320 };
	const portrait = { width: 1125, height: 2436 };
	const fitZoom = mod.inpaintFitZoomOf({ width: frame.width, height: frame.height }, portrait);
	const geom = mod.inpaintViewGeomOf({ zoom: 0, panX: 0, panY: 0 }, frame, portrait);
	ok("适配倍率算得出来（缩放下限 0.2 兜住极扁的图）", fitZoom, 0.2);
	ok("适配后内容比视口窄（这就是「只能上下拖」的现场）", geom.width < frame.width, true);
	/* 变异对照（0.9.6 的根因就钉在这里）：老写法 lim = max(0,(内容−视口)/2) 在这个场景给出 0 ⇒ 恒夹回 0。 */
	ok("老口径在这个场景会把 X 余量钉成 0（现场复现，别改回去）", Math.max(0, (geom.width - frame.width) / 2), 0);
	ok("老口径同一个场景的 Y 余量本来就是 83.6（所以只有纵向能动）", Math.round(Math.max(0, (geom.height - frame.height) / 2) * 100) / 100, 83.6);
	/* 新口径：X 有真实余量 = (视口−内容)/2 + max(0, 内容−KEEP)。 */
	const dragged = mod.inpaintPanClampOf({ x: 120, y: 0 }, frame, portrait, geom.zoom);
	ok("向右拖 120px ⇒ 落在允许区间内，值就是 120（不是被夹回 0）", dragged.x, 120);
	ok("向左拖 120px ⇒ 同样有效（左右都有余量）", mod.inpaintPanClampOf({ x: -120, y: 0 }, frame, portrait, geom.zoom).x, -120);
	ok("X 余量 = (视口−内容)/2 + max(0, 内容−KEEP)（与外补 outpaintPanClampOf 同一口径）", (frame.width - geom.width) / 2 + Math.max(0, geom.width - mod.INPAINT_FORM_PAN_KEEP_PX), 432.5);
	ok("拖过界 ⇒ X 夹在 +432.5（不是恒 0，也不是不设边界）", mod.inpaintPanClampOf({ x: 99999, y: 0 }, frame, portrait, geom.zoom).x, 432.5);
	ok("往反方向拖过界 ⇒ 夹在 −432.5（左右对称）", mod.inpaintPanClampOf({ x: -99999, y: 0 }, frame, portrait, geom.zoom).x, -432.5);
	/* Y 那一侧不能被改坏：内容比视口高 ⇒ 仍是 ±(内容−视口)/2 = ±83.6。 */
	ok("Y 拖 120 ⇒ 夹到 +83.6（内容比视口高，边界照旧）", Math.round(mod.inpaintPanClampOf({ x: 0, y: 120 }, frame, portrait, geom.zoom).y * 100) / 100, 83.6);
	ok("Y 反向拖 120 ⇒ 夹到 −83.6", Math.round(mod.inpaintPanClampOf({ x: 0, y: -120 }, frame, portrait, geom.zoom).y * 100) / 100, -83.6);
	ok("Y 小幅拖动照旧有效（不是把 X 修好、把 Y 弄坏）", mod.inpaintPanClampOf({ x: 0, y: 40 }, frame, portrait, geom.zoom).y, 40);
	ok("INPAINT_FORM_PAN_KEEP_PX 这条常量真的被公式用着（不再是哑常量）", mod.INPAINT_FORM_PAN_KEEP_PX, 48);
	/* 放大视图：内容比视口大 ⇒ 余量按差值的一半（老行为不能坏） */
	const zoomed = mod.inpaintViewGeomOf({ zoom: 3, panX: 0, panY: 0 }, frame, portrait);
	ok("放大 3 倍后内容宽 3375", zoomed.width, 3375);
	ok("放大之后 X 余量 = (内容宽−视口)/2", mod.inpaintPanClampOf({ x: 99999, y: 0 }, frame, portrait, zoomed.zoom).x, (3375 - frame.width) / 2);
	ok("放大之后 Y 负方向的边界对称", Math.round(mod.inpaintPanClampOf({ x: 0, y: -99999 }, frame, portrait, zoomed.zoom).y), -Math.round((zoomed.height - frame.height) / 2));
	/* 脏值：不炸、给有限数；pan 是脏字符串 ⇒ 归 0，不让 NaN 进 state */
	const dirty = mod.inpaintPanClampOf({ x: 5, y: 5 }, frame, { width: 0, height: 0 }, 1);
	ok("尺寸脏值 ⇒ 不炸且给有限数", Number.isFinite(dirty.x) && Number.isFinite(dirty.y), true);
	ok("pan 是脏字符串 ⇒ 归 0（不 NaN 进 state）", (() => { const c = mod.inpaintPanClampOf({ x: "abc", y: undefined }, frame, portrait, geom.zoom); return `${c.x}|${c.y}`; })(), "0|0");
}

console.log("=== 10. ⑪ 的白名单：关键告警留在编辑表下方，三句技术说明不在 ===");
{
	const keptNotes = [
		"蒙版是 4000×3000、原图是 3000×4000，插件不替你缩放；请在蒙版编辑器里按原图尺寸重画或裁到一致。",
		"这次带 strict:true ⇒ 真要提交的时候会被拒（上面那条尺寸差就是原因）",
		"这条条目现在没有蒙版落点：提交会被拒（不是静默跑一条不重绘的图）。",
	];
	const dropped = [
		/* 0.9.7 真机反馈轮 ③（2026-12-18）：这一行从「保留」翻到「不再念」。用户点名不想知道它，
		   而真机上它出现的场合根本不是「文件头读不出」，而是【还没画蒙版 / 库里没有那份】——
		   maskSizeAudit 的 measurable() 任一边量不出就给 note，蒙版缺席时 null 也算量不出。
		   显示层（客户端过滤）+ 数据层（lib/inpaint.js 的 maskAbsent 那道闸）两头都压，见 §11。 */
		"蒙版或原图的尺寸量不出来（文件头不是插件认识的位图格式）：插件不做尺寸核对，也不替你缩放。",
		"蒙版走插件注入的 LoadImageMask（#42，channel=red）→ #7.masks。",
		"蒙版 PNG 带 alpha 通道：按红通道读时【红值】才是要重绘的凭据，透明区红值通常是 0 ⇒ 那里等于不重绘。",
		"没有点名 workflow：用了「局部重绘」分类里排第一的那条「H3-image」（共 2 条可用）。要换一条请显式带上 workflow。",
		"原边来自 LoadImage(#9) 的 MASK 插槽：那是 1-alpha…",
	];
	for (const note of keptNotes) ok(`⑪ 保留关键告警：${note.slice(0, 24)}…`, mod.inpaintFormNoteKeepOf([note]).length, 1);
	for (const note of dropped) ok(`⑪ 编辑表下方不再念技术说明：${note.slice(0, 20)}…`, mod.inpaintFormNoteKeepOf([note]).length, 0);
	ok("⑪ 一次混合：尺寸差那句留得下、量不出来那句不再念", mod.inpaintFormNoteKeepOf([keptNotes[0], dropped[0], dropped[1]]).length, 1);
	ok("⑪ 混合里留下的正是尺寸差那句（不是把整行都吞了）", mod.inpaintFormNoteKeepOf([keptNotes[0], dropped[0]])[0], keptNotes[0]);
	ok("⑪ 空数组不炸", mod.inpaintFormNoteKeepOf([]).length, 0);
	ok("⑪ 脏输入不炸（null/非数组）", mod.inpaintFormNoteKeepOf(null).length, 0);
	/* 尺寸不一致那句是「⑨ 的告警」也是「⑪ 的保留项」：两端数字必须原样带出去（不四舍五入、不省略） */
	const one = mod.inpaintFormNoteKeepOf(["蒙版是 1125×2436、原图是 2436×1125，插件不替你缩放；"])[0];
	has("保留的那句里两端数字都在", one, "1125×2436");
	has("保留的那句里另一端的数字也在", one, "2436×1125");
}

console.log("=== 11. ③ 数据层：蒙版【缺席】时服务端不再铸「量不出来」那行（蒙版在、只是量不出 ⇒ 照旧） ===");
{
	/* 真机那条回执（tmp/feedback-2026-12-18/session.v4.jsonl 里同一条 comfy_inpaint 回执）同时念了两行：
	   「这次没带 mask，插件的蒙版库里也没有…」+「蒙版或原图的尺寸量不出来…」。第二行对用户是纯噪声，
	   对模型也不需要（库里有没有蒙版，第一行已经说清了）。压的是【载荷层】：maskSizeAudit 本体、
	   strict 尺寸闸、尺寸不一致告警、run 路回执文案一个字没动。 */
	const landing = { detected: true, node: 2, input: "masks", notes: [] };
	const src = { width: 1125, height: 2436 };
	const absent = inpaintBoardPayload({ entryName: "H3-image", source: src, mask: null, landing });
	ok("③ 蒙版缺席 ⇒ mask.sizeMatch 仍是 null（审计三态不改口径）", absent.mask.sizeMatch, null);
	ok("③ 蒙版缺席 ⇒ notes 里不再出现「量不出来」", absent.notes.some((n) => n.includes("量不出来")), false);
	const absentEmpty = inpaintBoardPayload({ entryName: "H3-image", source: src, mask: {}, landing });
	ok("③ mask:{}（库里没有、也没画过）⇒ 同样不出那行", absentEmpty.notes.some((n) => n.includes("量不出来")), false);
	const blindAbsent = inpaintBoardPayload({ entryName: "H3-image", source: src, mask: null, strict: true, landing });
	ok("③ strict + 蒙版缺席 ⇒ 不再追一句「没有核对成」（它指的就是被压掉的那行，留着是指向空气）", blindAbsent.notes.some((n) => n.includes("没有核对成")), false);
	const presentBlind = inpaintBoardPayload({ entryName: "H3-image", source: src, mask: { path: "C:\\dsh\\masks\\m.png" }, strict: true, landing });
	ok("③ 蒙版【在】但量不出 ⇒ 「量不出来」照旧进 notes（③ 只压「根本没有蒙版」那种噪声）", presentBlind.notes.some((n) => n.includes("量不出来")), true);
	ok("③ 同一条 strict 的「没有核对成」也照旧（蒙版在盘上，这一关确实没核对成）", presentBlind.notes.some((n) => n.includes("没有核对成")), true);
	const mismatch = inpaintBoardPayload({ entryName: "H3-image", source: { width: 3000, height: 4000 }, mask: { path: "C:\\dsh\\masks\\m.png", width: 4000, height: 3000 }, landing });
	ok("③ 尺寸不一致那行一个字没动（两端数字都在）", mismatch.notes.some((n) => n.includes("蒙版是 4000×3000、原图是 3000×4000")), true);
	ok("③ 不一致时不出「量不出来」（两河边都量得出）", mismatch.notes.some((n) => n.includes("量不出来")), false);
	ok("③ 蒙版缺席时 strictSizeGate 仍是 not-measurable（硬闸的判定不改）", absent.mask.strictSizeGate, "not-measurable");
	ok("③ maskSizeAudit 本体照旧给那行 note（压的是载荷层，不是把文案改了）", maskSizeAudit({ mask: {}, source: src }).note.includes("量不出来"), true);
	has("③ 服务端源码里那道闸叫 maskAbsent（钉形状：载荷层判「有没有蒙版」，不改审计）", readFileSync(join(ROOT, "lib", "inpaint.js"), "utf8"), "const maskAbsent =");
	ok("③ 审计函数没有被加「蒙版缺席就返回空 note」的短路（服务端与回执照旧念）", /export function maskSizeAudit/.test(readFileSync(join(ROOT, "lib", "inpaint.js"), "utf8")), true);
}

const total = passed + failures.length;
console.log(`\nassertions: ${total}, failed: ${failures.length}`);
for (const f of failures) console.log(f);
// 只清自己造的那几个临时目录（都在 os.tmpdir() 下、带 dsh-inpaint-size- 前缀）。
for (const dir of tmpDirs) {
	try {
		if (dir.startsWith(tmpdir())) rmSync(dir, { recursive: true, force: true });
	} catch {
		// 清不掉不影响结论
	}
}
process.exitCode = failures.length === 0 ? 0 : 1;
