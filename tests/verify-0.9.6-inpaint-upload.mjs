#!/usr/bin/env node
/*
 * verify-0.9.6-inpaint-upload.mjs — 0.9.6 需求②的第二条卡：蒙版【落盘】侧。
 *
 * 与 verify-0.9.6-inpaint-server.mjs 的分工：那条测的是识别/元数据/接线/路由形状（蒙版在这里只是一串字节）；
 * 这条测的是那串字节真的按「条目 + 原图」两把键落到 <store>/masks、跨会话与跨重启读得回来、
 * 落下的像素就是 ComfyUI 按 channel:"red" 要读的黑白（白=255=要重绘）、脏字节进不来、
 * 以及 store/masks 跟着 store/ 整体迁移（recon §3.4A 原想把 masks 单独列进 MIGRATABLE_ITEMS，
 * 实测那是 <dataDir>/masks 而非 <dataDir>/store/masks —— 见 §8 的偏离证据）。
 *
 * 跑：node tests/verify-0.9.6-inpaint-upload.mjs
 */
import { inflateSync } from "node:zlib";
import { deflateSync } from "node:zlib";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	INPAINT_MASK_ROUTE_PATH,
	registerInpaintRoutes,
} from "../lib/routes/inpaint.js";
import {
	imageHasAlpha,
	readImageSize,
} from "../lib/outpaint.js";
import {
	inpaintMaskDir,
	inpaintMaskFileName,
	inpaintMaskPathFor,
	inpaintStrictSizeRejection,
	maskNameSlug,
	maskSizeAudit,
	readInpaintMask,
	writeInpaintMask,
} from "../lib/inpaint.js";
import { MIGRATABLE_ITEMS, migrateFromBundle } from "../lib/data-dir.js";
import { OUTPAINT_MASK_BODY_BYTES } from "../lib/outpaint.js";
import { createWorkflowStore } from "../lib/workflows.js";
/* T9 V1（修复轮 4）的回归钉要跑【真装配】，所以这里引真的选型函数与真的运行期步骤，
   不再用桩自造落点字段 —— 见 §11 开头那段说明。 */
import { materializeInpaintMaskSource } from "../lib/inpaint.js";
import { pickWorkflow } from "../lib/pick.js";
import { RUN_PREPARE_STEPS } from "../lib/runtime.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const tmpDirs = [];
const mkTemp = (tag) => {
	const dir = mkdtempSync(join(tmpdir(), `dsh-inpaint-up-${tag}-`));
	tmpDirs.push(dir);
	return dir;
};
let passed = 0;
let failed = 0;
const failures = [];
function ok(label, got, want) {
	if (got === want) { passed += 1; return; }
	failed += 1;
	failures.push(`FAIL: ${label} —— 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
}
function has(label, text, needle) { ok(label, String(text).includes(needle), true); }
const clone = (value) => structuredClone(value);

/* ---------------- PNG 夹具：真字节，因为 readImageSize/imageHasAlpha 读的是文件头 ---------------- */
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
function pngChunk(type, data) {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length, 0);
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body), 0);
	return Buffer.concat([len, body, crc]);
}
/** 造一张真 PNG：paint(x,y) 返回 [r,g,b] 或 [r,g,b,a]（给了 a 就走 colorType 6）。 */
function makePng(width, height, paint, { alpha = false } = {}) {
	const channels = alpha ? 4 : 3;
	const rows = Buffer.alloc(height * (1 + width * channels));
	let p = 0;
	for (let y = 0; y < height; y += 1) {
		rows[p++] = 0;
		for (let x = 0; x < width; x += 1) {
			const rgb = paint(x, y) ?? [0, 0, 0];
			for (let c = 0; c < channels; c += 1) rows[p++] = rgb[c] ?? (c === 3 ? 255 : 0);
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = alpha ? 6 : 2;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(rows, { level: 9 })),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}
/** 把 PNG 里的 IDAT 解回像素行（自证极性用：白笔必须是 R=255）。 */
function pngPixels(buffer) {
	const channels = buffer[25] === 6 ? 4 : 3;
	const width = buffer.readUInt32BE(16);
	const height = buffer.readUInt32BE(20);
	let idat = [];
	let off = 8;
	while (off + 8 <= buffer.length) {
		const len = buffer.readUInt32BE(off);
		const type = buffer.toString("ascii", off + 4, off + 8);
		if (type === "IDAT") idat.push(buffer.subarray(off + 8, off + 8 + len));
		off += 12 + len;
	}
	const raw = inflateSync(Buffer.concat(idat));
	const out = [];
	const stride = width * channels;
	for (let y = 0; y < height; y += 1) {
		// filter 0（上面造的时候每行前缀 0 且没做差分），解出来就是原值
		out.push(raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride));
	}
	return { width, height, channels, rows: out };
}

/* ---------------- 路由桩（只为了测落盘那条路的 HTTP 形状） ---------------- */
/* 与宿主【同语义】的假 webServer：宿主的 WebServer.register 按 (kind,path) 查重，重复即 throw
   （`if (table.has(route.path)) throw new Error(\`webserver: duplicate ${route.kind} route "${route.path}"\`)`）。
   以前的桩是 `{ register: (r) => routes.push(r) }`：同 path 注册两条照样收，后一份把前一份挤掉，
   于是 0.9.6 的 B1（/comfyui/inpaint/mask 被 GET 与 POST 各注册一次）在全插件 99 套里从没红过（T9 终验 §4.2 的 V3）。
   换成会 throw 的桩之后：修复前 registerInpaintRoutes 在这里当场炸红，修复后三条 path 全部注册成功。 */
function hostLikeWebServer(sink) {
	const tables = new Map();
	return {
		register(route) {
			if (typeof route?.path !== "string" || typeof route?.handler !== "function") throw new Error("假 webServer：route 缺 path 或 handler");
			let table = tables.get(route.kind);
			if (table === undefined) {
				table = new Set();
				tables.set(route.kind, table);
			}
			if (table.has(route.path)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
			table.add(route.path);
			if (Array.isArray(sink)) sink.push(route);
		},
	};
}
/* 负控：先证明这枚桩真的会咬人 —— 否则「修复后全绿」说明不了任何事。 */
{
	const biter = hostLikeWebServer([]);
	biter.register({ kind: "exact", path: "/comfyui/dup-probe", handler: () => {} });
	let biteError = null;
	try {
		biter.register({ kind: "exact", path: "/comfyui/dup-probe", handler: () => {} });
	} catch (error) {
		biteError = error;
	}
	ok("桩与宿主同语义：同 (kind,path) 第二次注册直接 throw（B1 以前正是被 push 型桩静默吃掉的）", biteError?.message, 'webserver: duplicate exact route "/comfyui/dup-probe"');
	let crossKind = true;
	try {
		biter.register({ kind: "prefix", path: "/comfyui/dup-probe", handler: () => {} });
	} catch {
		crossKind = false;
	}
	ok("查重按 (kind,path)：换 kind 的同 path 不算重复（桩不许做得比宿主还严）", crossKind, true);
}
const routes = [];
const webServer = hostLikeWebServer(routes);
const ctx = { effect: (fn) => { fn(); } };
const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const storeDir = mkTemp("store");
const wfStore = createWorkflowStore(storeDir, { log: quiet });
const INPAINT_GRAPH = {
	1: { class_type: "LoadImage", inputs: { image: "photo.png" }, title: "原图" },
	2: { class_type: "Mask Fill Holes", inputs: { masks: ["1", 1] } },
};
wfStore.save({ name: "up-entry", kind: "inpaint", graph: clone(INPAINT_GRAPH), bindings: [], defaults: {} });
registerInpaintRoutes(ctx, webServer, { wfStore, runInpaint: async () => ({ files: [{ absPath: "x.png" }] }), log: quiet });
/* B1 修复后 mask 只有一条注册（GET/HEAD 读回与 POST 落盘在同一条 handler 里按 method 分派），
   所以桩位从四个变三个：board、mask、run。这里断言条数与 path 唯一性 —— 谁要是再把 GET/POST 拆成两条注册，
   上面那台 hostLikeWebServer 会先 throw，这条 eq 只是把失败原因写成中文。
   0.9.10 需求③④（R4）再加一条：refine（卡片上那枚「精确描述」），于是桩位是四条。B1 那个形状没松 ——
   mask 的 path 照旧只注册一次，下面那条「同一条 path 上没有第二条」就是钉这个的。 */
ok("局部重绘注册四条：board、mask（GET/HEAD + POST 合一条）、refine（0.9.10 R4）、run —— mask 的 path 只注册一次（B1 的形状）", routes.length, 4);
ok("同一条 path 上没有第二条注册：mask 在路由表里只出现一次", routes.filter((r) => r.path === INPAINT_MASK_ROUTE_PATH).length, 1);
ok("四条的 (kind,path) 互不重复（宿主会 throw 的那种重复不允许存在）", new Set(routes.map((r) => `${r.kind} ${r.path}`)).size, 4);
const boardGet = routes.find((r) => r.path.includes("/board"));
const maskRoute = routes.find((r) => r.path === INPAINT_MASK_ROUTE_PATH);
const runPost = routes.find((r) => r.path.includes("/run"));
const ordered = [boardGet, maskRoute, runPost];
/* 每个桩位的默认动词：hit() 按这个发，省得把 POST 打成 GET 然后被 405 骗一场；
   mask 那一槽默认 GET（读回），要打落盘就显式传 method:"POST"。 */
const METHODS = ["GET", "GET", "POST"];
function resBox() {
	const box = { code: null, body: "", json: null, headers: {}, end(data) { this.body = data === undefined ? "" : String(data); try { this.json = JSON.parse(this.body); } catch { /* 不是 JSON 就没得解 */ } }, setHeader(k, v) { this.headers[k] = v; }, writeHead(c) { this.code = c; }, statusCode: null };
	return box;
}
async function hit(index, { query = "", body = undefined, method = null } = {}) {
	const verb = method ?? METHODS[index];
	const res = resBox();
	await ordered[index].handler({ method: verb, url: `${ordered[index].path}${query === "" ? "" : `?${query}`}`, headers: {}, async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(typeof body === "string" ? body : JSON.stringify(body)); } }, res);
	return { code: res.code ?? res.statusCode, json: res.json, body: res.body };
}
console.log("=== 1. 落盘文件名的两把键（条目 + 原图），以及路径安全 ===");
{
	const a = inpaintMaskFileName("up-entry", "D:\\pics\\a.png");
	ok("同一条目同一张图 = 同一个文件名（幂等）", a, inpaintMaskFileName("up-entry", "D:\\pics\\a.png"));
	ok("名字里带条目名（人在资源管理器里认得出是谁的）", a.startsWith("up-entry__"), true);
	ok("名字里带原图 stem", a.includes("__a-"), true);
	has("名字落在 .png", a, ".png");
	ok("正斜杠与反斜杠是同一条路（Windows 两种写法不能落进两格）", inpaintMaskFileName("up-entry", "D:/pics/a.png"), a);
	ok("大小写同一路径的 stem 一致时文件名一致", inpaintMaskFileName("up-entry", "D:\\PICS\\a.png"), inpaintMaskFileName("up-entry", "d:\\pics\\a.png"));
	ok("同名不同目录的两张原图不会混成一格（哈希吃的是绝对路径）", inpaintMaskFileName("up-entry", "D:\\pics\\a.png") === inpaintMaskFileName("up-entry", "D:\\other\\a.png"), false);
	ok("换条目就换一格（换条目捡不回别人的蒙版）", inpaintMaskFileName("other-entry", "D:\\pics\\a.png") === a, false);
	// 路径安全：条目名与原图路径里塞穿越，也不能跳出 masks/
	const evil = inpaintMaskPathFor(storeDir, "..\\..\\evil", "..\\..\\whoa.png");
	ok("恶意条目名不会跑出 masks/ 根", evil.startsWith(inpaintMaskDir(storeDir)), true);
	ok("恶意条目名里没有分隔符", /[\\/]/.test(maskNameSlug("..\\..\\evil")), false);
	has("哈希段确实是原图路径 sha1 的前 8 位（口径写死在测试里，换算法就会被发现）", inpaintMaskFileName("up-entry", "D:\\pics\\a.png"), `up-entry__a-${createHash("sha1").update("d:/pics/a.png").digest("hex").slice(0, 8)}.png`);
	/* 分隔符被换成下划线（不是删掉）⇒ "///" 落成一串下划线而不是空串；只有【整串都被剥光】的那种
	   （全是点）才走 unnamed 兜底。两条分开钉，别把实现的实际口径按想象中的口径写死。 */
	ok("全斜杠条目名不会落成空串", maskNameSlug("///"), "_");
	ok("全点条目名兜底成 unnamed（不是空串 ⇒ 不会落成一个没有名字的 png）", maskNameSlug("..."), "unnamed");
	ok("穿越式条目名里没有分隔符也没有前导点", /^[.]/.test(maskNameSlug("..\\..\\evil")) || /[\\/]/.test(maskNameSlug("..\\..\\evil")), false);
	has("超长条目名被截断（不撞 Windows 260 字符路径）", maskNameSlug("x".repeat(200)).length <= 48, true);
}

console.log("=== 2. 落盘：字节原样、按两把键回到同一格、幂等与覆盖语义 ===");
{
	const dir = mkTemp("write");
	const image = "D:\\pics\\portrait.png";
	const png = makePng(8, 6, (x, y) => (x >= 2 && x <= 5 && y >= 1 && y <= 4 ? [255, 255, 255] : [0, 0, 0]));
	const b64 = png.toString("base64");
	const first = await writeInpaintMask({ storeDir: dir, entryName: "up-entry", imagePath: image, pngBase64: b64 });
	ok("写成功没有 error", first.error, undefined);
	ok("落盘路径就在 <store>/masks 下", first.path, inpaintMaskPathFor(dir, "up-entry", image));
	ok("落在 masks 子目录", first.path.startsWith(join(resolve(dir), "masks") + "\\"), true);
	ok("宽", first.width, 8);
	ok("高", first.height, 6);
	ok("字节数就是 PNG 的长度", first.bytes, png.length);
	ok("第一次写不算覆盖", first.replaced, false);
	ok("第一次写不算复用", first.reused, false);
	has("savedAt 是 ISO 时间", typeof first.savedAt === "string" && !Number.isNaN(Date.parse(first.savedAt)), true);
	ok("盘上的字节与递进去的字节逐字节相同（插件不转码、不重压、不缩尺寸）", readFileSync(first.path).equals(png), true);
	// 带 data: 前缀（canvas.toDataURL 就是这种）也收，且落下来字节一样
	const withPrefix = await writeInpaintMask({ storeDir: dir, entryName: "up-entry", imagePath: image, pngBase64: `data:image/png;base64,${b64}` });
	ok("data: 前缀收下（卡片交的就是这串）", withPrefix.error, undefined);
	ok("前缀那串落下来字节一样", readFileSync(withPrefix.path).equals(png), true);
	has("覆盖时点名了旧那份", withPrefix.notes.join("；"), "覆盖了这张图上一份蒙版");
	ok("覆盖标记", withPrefix.replaced, true);
	// overwrite:false = 卡片重开时别把用户刚画的盖掉
	const secondPng = makePng(8, 6, () => [128, 128, 128]);
	const kept = await writeInpaintMask({ storeDir: dir, entryName: "up-entry", imagePath: image, pngBase64: secondPng.toString("base64"), overwrite: false });
	ok("overwrite:false 不写但不算错", kept.error, undefined);
	ok("overwrite:false 报 reused", kept.reused, true);
	ok("overwrite:false 报的字节还是旧那份", kept.bytes, png.length);
	ok("盘上仍是旧那份", readFileSync(kept.path).equals(png), true);
	has("overwrite:false 的说明点名了没写", kept.notes.join("；"), "本次没写");
	// 换一张原图 ⇒ 换一格
	const other = await writeInpaintMask({ storeDir: dir, entryName: "up-entry", imagePath: "D:\\pics\\other.png", pngBase64: secondPng.toString("base64") });
	ok("换原图就换一格", other.path !== first.path, true);
	ok("两把键互不串门（旧那张还在）", readFileSync(first.path).equals(png), true);
	// 读回
	const read = await readInpaintMask({ storeDir: dir, entryName: "up-entry", imagePath: image });
	ok("读回的宽", read.width, 8);
	ok("读回的高", read.height, 6);
	ok("读回的字节", read.bytes, png.length);
	ok("无 alpha 的黑白蒙版：alpha 是 false", read.alpha, false);
	ok("mtimeMs 是数（卡片要能判断谁新）", Number.isFinite(read.mtimeMs), true);
	ok("没写过的条目+原图读回 null（不是抛错）", await readInpaintMask({ storeDir: dir, entryName: "nope", imagePath: image }), null);
}

console.log("=== 3. 极性的物理自证：落下的就是 ComfyUI 按 channel=red 要读的黑白 ===");
{
	// 这一步不测插件的代码，测的是【插件存进盘的东西】的物理口径 —— 蒙版错极性是整条需求②最大的坑，
	// 所以这里把 IDAT 解开看红通道：白笔处 R=255（LoadImageMask channel:"red" ⇒ 1 = 要重绘），背景 R=0。
	const dir = mkTemp("polarity");
	const png = makePng(4, 3, (x, y) => (x === 1 && y === 1 ? [255, 255, 255] : [0, 0, 0]));
	const wrote = await writeInpaintMask({ storeDir: dir, entryName: "p", imagePath: "D:\\p.png", pngBase64: png.toString("base64") });
	const onDisk = readFileSync(wrote.path);
	const px = pngPixels(onDisk);
	ok("色表就是 RGB（colorType 2 ⇒ 没有 alpha 可被误读）", onDisk[25], 2);
	ok("白笔处红通道 255", px.rows[1][1 * px.channels], 255);
	ok("白笔处绿蓝也 255（纯白，不是红笔）", px.rows[1][1 * px.channels + 1] === 255 && px.rows[1][1 * px.channels + 2] === 255, true);
	ok("背景红通道 0（= 不重绘）", px.rows[0][0], 0);
	ok("插件读尺寸与 ComfyUI 同口径（PNG IHDR）", `${readImageSize(onDisk)?.width}×${readImageSize(onDisk)?.height}`, "4×3");
	// 带 alpha 的 PNG：插件【只报不修】（与 0.9.6 对原图 alpha 的口径一致）
	const rgba = makePng(3, 3, () => [255, 255, 255, 0], { alpha: true });
	const rgbaWrite = await writeInpaintMask({ storeDir: dir, entryName: "p", imagePath: "D:\\rgba.png", pngBase64: rgba.toString("base64") });
	ok("RGBA 也收下（不替用户改像素）", rgbaWrite.error, undefined);
	has("但点名 alpha 的风险", rgbaWrite.notes.join("；"), "alpha 通道");
	/* 0.9.7 ⑪（队长裁定 3）：这句 alpha 文案以前断言「编辑器画出来的是黑底白笔【无 alpha】，那种才对」——
	   假陈述：编辑器导出走 canvas toDataURL，PNG 是 colorType 6（RGBA），本机盘上那份 1125×2436 实测也是 6，
	   只是每个像素都不透明。文案换成「带 alpha 不是错，红值才是要重绘的凭据」；旧那半句必须不再出现（防回潮）。
	   只改文案钉：上面 :291-295 的 colorType / 红通道物理自证一个字没动。 */
	has("说明里给出正确的画法（黑底白笔最稳）", rgbaWrite.notes.join("；"), "黑底白笔");
	ok("⑪ 修正：不再谎称编辑器那份「无 alpha」", rgbaWrite.notes.join("；").includes("黑底白笔无 alpha"), false);
	has("⑪ 新文案点出编辑器那份也是 RGBA（alpha 本身不是错）", rgbaWrite.notes.join("；"), "RGBA");
	has("⑪ 新文案仍把「按红通道读」这层讲清楚（诊断能力没丢）", rgbaWrite.notes.join("；"), "红值");
	ok("读回时 alpha 标出来", (await readInpaintMask({ storeDir: dir, entryName: "p", imagePath: "D:\\rgba.png" })).alpha, true);
	ok("imageHasAlpha 对无 alpha 的那张是 false", imageHasAlpha(wrote.path), false);
}

console.log("=== 4. 脏字节进不来：形状/上限/文件头各有自己的中文文案 ===");
{
	const dir = mkTemp("dirty");
	const good = makePng(2, 2, () => [255, 255, 255]).toString("base64");
	const cases = [
		[{ storeDir: "", entryName: "e", imagePath: "D:\\a.png", pngBase64: good }, "store 目录"],
		[{ storeDir: dir, entryName: "", imagePath: "D:\\a.png", pngBase64: good }, "缺少 workflow"],
		[{ storeDir: dir, entryName: "e", imagePath: "", pngBase64: good }, "缺少 image"],
		[{ storeDir: dir, entryName: "e", imagePath: "D:\\a.png", pngBase64: "" }, "缺少 pngBase64"],
		[{ storeDir: dir, entryName: "e", imagePath: "D:\\a.png", pngBase64: "=" }, "0 字节"],
		[{ storeDir: dir, entryName: "e", imagePath: "D:\\a.png", pngBase64: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 1, 2, 3, 4]).toString("base64") }, "不是 PNG"],
		[{ storeDir: dir, entryName: "e", imagePath: "D:\\a.png", pngBase64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]).toString("base64") }, "尺寸读不出来"],
	];
	for (const [input, needle] of cases) {
		const out = await writeInpaintMask(input);
		has(`脏输入「${needle}」被点名（而不是落个坏文件）：${String(out.error ?? "").slice(0, 40)}`, String(out.error ?? ""), needle);
	}
	// 上限：沿用外补蒙版那份，不多造一个旋钮
	const fat = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(OUTPAINT_MASK_BODY_BYTES - 8 + 1, 0x41)]);
	const fatOut = await writeInpaintMask({ storeDir: dir, entryName: "e", imagePath: "D:\\fat.png", pngBase64: fat.toString("base64") });
	has("超上限被拒（16 MiB）", String(fatOut.error), "16 MiB");
	ok("上限就是外补那份常量（同一份上限，不新造旋钮）", fat.length, OUTPAINT_MASK_BODY_BYTES + 1);
	ok("超上限时不落半个文件在盘上", (() => { try { return readFileSync(inpaintMaskPathFor(dir, "e", "D:\\fat.png")).length > 0; } catch { return false; } })(), false);
	has("字段名也带出来（卡片要能标红）", String(fatOut.field), "pngBase64");
}

/* T8 F1（修复轮 2）：核对函数本身【不做拒】—— 它只报事实；把「软 note」变成「硬拒」的是两条提交路
   （lib/runtime.js 的 inpaint-mask 步骤 + POST /comfyui/inpaint/run 的预检，见 server 套 §10/§13）。
   所以这里的形参从 strict 改名为 refused：只有真拦下提交的调用点准传 true，
   预览/卡片那种「还没提交」的场合一概不传，免得写出「已经拒绝提交」这种假陈述。 */
console.log("=== 5. 尺寸核对：不替你缩放；硬拒由两条提交路负责（refused 只改语气）===");
{
	const same = maskSizeAudit({ mask: { width: 400, height: 300 }, source: { width: 400, height: 300 } });
	ok("一致 ⇒ sizeMatch true 且不啰嗦", same.sizeMatch, true);
	ok("一致时不给 note", same.note, "");
	const miss = maskSizeAudit({ mask: { width: 512, height: 512 }, source: { width: 400, height: 300 } });
	ok("不一致 ⇒ false", miss.sizeMatch, false);
	has("不一致的文案把两个尺寸都写出来", miss.note, "蒙版是 512×512、原图是 400×300");
	has("并且说不替你缩放", miss.note, "不替你缩放");
	has("并且给了可操作的路（按原图尺寸重画或裁到一致）", miss.note, "重画或裁到一致");
	has("并且说清后果（链上各自补边 ⇒ 和你画的地方错开）", miss.note, "错开");
	const refusedAudit = maskSizeAudit({ mask: { width: 512, height: 512 }, source: { width: 400, height: 300 }, refused: true });
	has("只有真拦下提交的调用点才写「已经拒绝提交」", refusedAudit.note, "strict:true ⇒ 已经拒绝提交");
	has("…并且点名 ComfyUI 一次都没收到这一发", refusedAudit.note, "ComfyUI 一次都没收到");
	ok("默认（没传 refused）不提拒（预览/卡片只报事实）", miss.note.includes("已经拒绝提交"), false);
	/* 真正的硬拒判据在 inpaintStrictSizeRejection：只拒「两边都量得出来且不相等」，
	   相等与量不出都必须返回 null —— 这条是 vet-review 的「不能新增误拒」口径。 */
	const rej = inpaintStrictSizeRejection({ mask: { width: 512, height: 512 }, source: { width: 400, height: 300 }, where: "单元测试" });
	has("拒的文案带两个尺寸", rej, "512×512");
	has("…带可执行指引", rej, "重画");
	has("…点名拦在哪（两条路各自报自己的位置）", rej, "单元测试");
	has("…语气是「已经拦下」", rej, "已经拒绝提交");
	ok("相等 ⇒ 不拒", inpaintStrictSizeRejection({ mask: { width: 400, height: 300 }, source: { width: 400, height: 300 }, where: "u" }), null);
	ok("蒙版量不出 ⇒ 不拒", inpaintStrictSizeRejection({ mask: { width: null, height: null }, source: { width: 400, height: 300 }, where: "u" }), null);
	ok("原图量不出 ⇒ 不拒", inpaintStrictSizeRejection({ mask: { width: 512, height: 512 }, source: {}, where: "u" }), null);
	ok("两边都量不出 ⇒ 不拒", inpaintStrictSizeRejection({ mask: {}, source: {}, where: "u" }), null);
	/* 落盘这一步【不因尺寸不一致硬错】：蒙版编辑器允许先存一张草稿尺寸的蒙版，
	   硬拒只在提交那两条路上（vet-review 的 m02439 口径）。
	   这里备一张真在盘上、量得出 12×8 的「原图」，审计才会走「不一致」而不是「量不出来」。
	   注意 POST 的回执里没有 sizeMatch 这个键（落盘不做结论），核对结论在 GET 读回那一趟。 */
	const srcDir = mkTemp("src");
	const srcAbs = join(srcDir, "photo.png");
	writeFileSync(srcAbs, makePng(12, 8, () => [10, 20, 30]));
	const draft = await hit(1, { method: "POST", body: { workflow: "up-entry", image: srcAbs, pngBase64: makePng(37, 11, (i) => (i >= 20 ? [255, 255, 255] : [0, 0, 0])).toString("base64"), overwrite: true } });
	ok("落盘 37×11 的草稿尺寸也照样 200（编辑器可以先存草稿，硬拒只在提交那两条路上）", draft.code, 200);
	ok("落盘回执里不提「已经拒绝提交」（这一路根本没在提交）", (draft.json.notes ?? []).join("；").includes("已经拒绝提交"), false);
	ok("落盘回执也不假装给尺寸结论（没有 sizeMatch 键）", "sizeMatch" in draft.json, false);
	const draftBack = await hit(1, { query: `workflow=up-entry&image=${encodeURIComponent(srcAbs)}` });
	ok("但 GET 读回时审计把尺寸差如实报出来（sizeMatch:false）", draftBack.json.mask?.sizeMatch, false);
	has("…note 点名两个尺寸", (draftBack.json.notes ?? []).join("；"), "37×11");
	has("…note 说不替你缩放", (draftBack.json.notes ?? []).join("；"), "不替你缩放");
	ok("量不出来 ⇒ null（不当结论也不假装通过）", maskSizeAudit({ mask: { width: null }, source: { width: 400, height: 300 } }).sizeMatch, null);
	has("量不出来时也只报不猜", maskSizeAudit({ mask: {}, source: {} }).note, "量不出来");
	/* T8 F1 顺手挖出来的老坑：`Number(null)` 是 0，旧写法把「这一侧没有尺寸」读成 0×0 再报不一致。
	   以前那只是条多余的 note，strict 接上硬拒之后它会变成一次【误拒】—— 蒙版交的是面板已上传的
	   image_name（本地没有文件、宽高是 null）正是这种现场，所以现在只认「有限且 > 0」。 */
	const nullDims = maskSizeAudit({ mask: { width: null, height: null }, source: { width: 400, height: 300 } });
	ok("null 尺寸不得被读成 0×0（必须是「量不出来」）", nullDims.sizeMatch, null);
	has("…走的还是「量不出来」那条 note", nullDims.note, "量不出来");
	ok("…而且不写「已经拒绝提交」（量不出来时无所谓拒不拒）", nullDims.note.includes("已经拒绝提交"), false);
	ok("宽高有一个缺也算量不出来（不拿半边猜）", maskSizeAudit({ mask: { width: 400, height: null }, source: { width: 400, height: 300 } }).sizeMatch, null);
	ok("0 不是一种真实尺寸 ⇒ 同样算量不出来", maskSizeAudit({ mask: { width: 0, height: 0 }, source: { width: 400, height: 300 } }).sizeMatch, null);
}

console.log("=== 6. 落盘读回的【会话】口径（0.9.11 R4 改的就是这一节：同会话不丢、跨会话点名不命中）=== 走 HTTP 路由，不是只走库函数");
{
	const png = makePng(6, 4, (x) => (x % 2 === 0 ? [255, 255, 255] : [0, 0, 0]));
	const imgAbs = resolve("workflows/minimax-h3-edit.json"); // 只是个绝对路径夹具：蒙版库不要求原图在盘上
	const posted = await hit(1, { method: "POST", body: { workflow: "up-entry", image: imgAbs, pngBase64: png.toString("base64"), overwrite: true, sessionId: "sessA" } });
	ok("POST mask 200", posted.code, 200);
	const storedPath = posted.json.path;
	/* 0.9.11 R4（用户 2026-12-24 验收④ + 队长裁定 3）：body 带了 sessionId ⇒ 落点带会话段。
	   旧的两把键（条目 + 原图）一字未动，多出的是第三把【会话】—— 卡片画的那张只归画它的那个会话。 */
	ok("回执给的 path 就是落盘位置（带会话段那一格）", storedPath, inpaintMaskPathFor(storeDir, "up-entry", imgAbs, "sessA"));
	has("落盘文件名里看得见会话段（-s<8hex>，不是藏在别的索引里）", storedPath, "-s");
	has("回执带尺寸", `${posted.json.width}×${posted.json.height}`, "6×4");
	ok("回执带字节", posted.json.bytes, png.length);
	/* 换一个 sessionId 读回：以前这一条钉的是「换会话读到的是同一份」（0.9.6 需求② 的「跨会话不丢」），
	   而那条口径正是 R4 要拆的东西 —— B 会话静默捡走 A 会话画的蒙版 = 用户看着一张没关联的图被改了一块。
	   现在：不命中 + 点名 + 给出路（显式 mask），旧文件不迁移不删除。 */
	const again = await hit(1, { query: `workflow=up-entry&image=${encodeURIComponent(imgAbs)}&sessionId=sessB` });
	ok("换会话 GET 读回仍是 200（没蒙版不是错误）", again.code, 200);
	ok("R4：换会话不再读到那一格", again.json.mask ?? null, null);
	ok("R4：但库里那份被点名（foreignMasks 一条，名字就是 sessA 那份）", JSON.stringify((again.json.foreignMasks ?? []).map((item) => item.name)), JSON.stringify([posted.json.path.split(/[\\/]/).pop()]));
	has("R4：note 明说「不会自动」用别的会话那份", (again.json.notes ?? []).join("；"), "不会自动");
	has("R4：note 同时给出可执行出路（绝对路径当 mask 交回来）", (again.json.notes ?? []).join("；"), "绝对路径");
	// 不带 sessionId 的调用点（旧宿主 / 直调路由）：读的是【旧命名】那一格，这里没写过 ⇒ 没有命中，也只点名
	const noSession = await hit(1, { query: `workflow=up-entry&image=${encodeURIComponent(imgAbs)}` });
	ok("无 sessionId 时读旧命名那一格（这一格本来没写过 ⇒ 不命中）", noSession.json.mask ?? null, null);
	ok("无 sessionId 也把带会话那份额外点名（不静默、不假装库里干净）", (noSession.json.foreignMasks ?? []).length, 1);
	ok("R4：点名那份标 legacyNaming:false（它不是旧命名那份，是带会话段那份）", noSession.json.foreignMasks?.[0]?.legacyNaming, false);
	ok("R4：同一份标 sessionScoped:true", noSession.json.foreignMasks?.[0]?.sessionScoped, true);
	// 假装重启：换一个 store 对象、同一个目录 —— 这才是要「不丢」的那件事：【同一会话】跨重启
	const reopened = createWorkflowStore(storeDir, { log: quiet });
	const routes2 = [];
	registerInpaintRoutes(ctx, hostLikeWebServer(routes2), { wfStore: reopened, runInpaint: async () => ({ files: [] }), log: quiet });
	const maskGet2 = routes2.filter((r) => r.path === INPAINT_MASK_ROUTE_PATH)[0];
	ok("换 store 重开一次，mask 仍然只注册一条（合并后的路由表不靠注册顺序）", routes2.filter((r) => r.path === INPAINT_MASK_ROUTE_PATH).length, 1);
	const res2 = resBox();
	await maskGet2.handler({ method: "GET", url: `${INPAINT_MASK_ROUTE_PATH}?workflow=up-entry&image=${encodeURIComponent(imgAbs)}&sessionId=sessA`, headers: {}, async *[Symbol.asyncIterator]() {} }, res2);
	const back2 = JSON.parse(res2.body);
	ok("重开 store 后，同一会话同一张图照常捡回同一份蒙版（不靠内存）", back2.mask?.path, storedPath);
	ok("重启后字节还在", back2.mask?.bytes, png.length);
	// 旧命名那一格（不带 sessionId 写的）与带会话那一格并存：0.9.10 的字节口径不被改写
	const legacy = await writeInpaintMask({ storeDir, entryName: "up-entry", imagePath: imgAbs, pngBase64: png.toString("base64"), overwrite: true });
	ok("R4：不带 sessionId 直调库函数 = 落回旧命名那一格", legacy.path, inpaintMaskPathFor(storeDir, "up-entry", imgAbs));
	ok("R4：并存不覆盖（带会话那份字节还在）", readFileSync(storedPath).equals(png), true);
	/* 1.0.0 t15（t20 交账报的「三跑一红」）：上面那两格是【连续】写的，文件系统把 mtime 取整到同一个 tick 时
	   「新的在前」就退化成读目录的名字序（跨平台不同）⇒ 下面那条次序断言以前三跑一红。这里给两格钉死明确的
	   时间戳（旧命名那格晚于 sessA 那格），次序从此确定；服务端也补了「相等按名字升序」的 tie-break
	   （那一半钉在 tests/verify-0.9.11-rework.mjs 里，用 mtime 完全相等的两格验）。 */
	utimesSync(storedPath, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
	utimesSync(legacy.path, new Date("2026-01-01T00:10:00Z"), new Date("2026-01-01T00:10:00Z"));
	const legacyBack = await hit(1, { query: `workflow=up-entry&image=${encodeURIComponent(imgAbs)}` });
	ok("R4：此后无 sessionId 的读回命中旧命名那份（旧宿主的卡片刷新照旧不丢）", legacyBack.json.mask?.path, legacy.path);
	ok("R4：命中了就不再端 foreignMasks（命中就是命中，不夹带别的会话那一格）", JSON.stringify(legacyBack.json.foreignMasks ?? []), "[]");
	/* 换一个谁都没画过的会话来读：两格都要点名，且要能分清「旧命名那份」与「别的会话画的」——
	   点名是给用户/模型当出路用的，标错就会让人以为那是同一次作业的东西。 */
	const bothForeign = await hit(1, { query: `workflow=up-entry&image=${encodeURIComponent(imgAbs)}&sessionId=sessZ` });
	ok("R4：陌生会话这一格看不见东西（mask:null）", bothForeign.json.mask ?? null, null);
	ok("R4：两格都点名（按 mtime 新在前：后写的旧命名那份在前，sessA 那份在后）", JSON.stringify((bothForeign.json.foreignMasks ?? []).map((item) => item.name)), JSON.stringify([legacy.path.split(/[\\/]/).pop(), storedPath.split(/[\\/]/).pop()]));
	ok("R4：其中旧命名那份标 legacyNaming:true / sessionScoped:false", (() => { const hitLegacy = (bothForeign.json.foreignMasks ?? []).find((item) => item.name === legacy.path.split(/[\\/]/).pop()); return hitLegacy?.legacyNaming === true && hitLegacy?.sessionScoped === false; })(), true);
	ok("R4：sessA 那份标 legacyNaming:false / sessionScoped:true", (() => { const hitSess = (bothForeign.json.foreignMasks ?? []).find((item) => item.name === storedPath.split(/[\\/]/).pop()); return hitSess?.legacyNaming === false && hitSess?.sessionScoped === true; })(), true);
	ok("R4：同一条目下【别的原图】的蒙版不端出来当出路（foreignMasks 只含这张图那几格）", (bothForeign.json.foreignMasks ?? []).every((item) => /minimax-h3-edit-[0-9a-f]{8}/.test(item.name)), true);
	// 蒙版字节绝不进 index.json（条目索引不装像素）
	const indexRaw = readFileSync(join(resolve(storeDir), "index.json"), "utf8");
	has("index.json 里没有 base64 也没有 png 像素引用", indexRaw.includes("iVBOR"), false);
	ok("蒙版文件确实在 store/masks 下", storedPath.startsWith(join(resolve(storeDir), "masks")), true);
}

console.log("=== 7. 落盘路由的形状负控（脏请求不会写盘）+ 没点名 workflow 时落到 ★ 条目、回执点名是哪条 ===");
{
	const negPaths = ["1", "2", "3", "4", "5"].map((n) => inpaintMaskPathFor(storeDir, "up-entry", `D:\\neg-${n}.png`));
	const anyExists = () => negPaths.some((p) => { try { readFileSync(p); return true; } catch { return false; } });
	ok("开测前这些格子都是空的", anyExists(), false);
	const good64 = makePng(2, 2, () => [255, 255, 255]).toString("base64");
	const bad = [
		[{ workflow: "up-entry", image: "D:\\neg-1.png", pngBase64: good64, cwd: process.cwd() }, "未知字段", "体里带 cwd（卡片裁定：蒙版落盘不需要 cwd）", 400],
		[{ workflow: "up-entry", image: "D:\\neg-2.png", pngBase64: 42 }, "pngBase64", "pngBase64 不是字符串", 400],
		[{ workflow: "nope-entry", image: "D:\\neg-3.png", pngBase64: good64 }, "不在插件的工作流列表里", "条目不存在", 404],
		[{ workflow: "up-entry", pngBase64: good64 }, "缺少 image", "缺 image", 400],
		[{ workflow: "up-entry", image: "D:\\neg-5.png", pngBase64: "not base64 at all \u0001\u0002", overwrite: "yes" }, "不是 PNG", "字节不是 PNG", 400],
	];
	for (const [body, needle, label, code] of bad) {
		const out = await hit(1, { method: "POST", body });
		ok(`${label} ⇒ ${code}（不是 500）`, out.code, code);
		has(`${label} 的文案点名问题`, String(out.json?.error ?? ""), needle);
	}
	ok("脏请求一个都没写成文件", anyExists(), false);
	/* 没点名 workflow：三条 inpaint 路由同一套口径 —— 空 workflow = 分类里排第一的那条（★），
	   回执必须点名落到了谁头上（客户端永远点名，这条是给手搓请求的人看的）。 */
	const defaulted = await hit(1, { method: "POST", body: { image: "D:\\neg-default.png", pngBase64: good64, overwrite: true } });
	ok("空 workflow 不报错（沿用 ★ 条目）", defaulted.code, 200);
	ok("回执点名真正写进去的条目", defaulted.json?.workflow, "up-entry");
	ok("回执标出这是默认挑的条目", defaulted.json?.workflowDefaulted, true);
	has("回执的 notes 点名了默认口径与条目名（不是只回一个 path 让人猜）", (defaulted.json?.notes ?? []).join("；"), "没有点名 workflow");
	has("note 里把条目名写全了", (defaulted.json?.notes ?? []).join("；"), "up-entry");
	ok("落点仍按两把键（不是随手扔进 masks 根）", defaulted.json?.path, inpaintMaskPathFor(storeDir, "up-entry", "D:\\neg-default.png"));
	ok("★ 条目没名字时不会误伤别的条目：换条目点名后落点就换", (await hit(1, { method: "POST", body: { workflow: "up-entry", image: "D:\\neg-default.png", pngBase64: good64, overwrite: false } })).json?.reused, true);
	const method405 = await hit(1, { method: "PUT", body: { workflow: "up-entry" } });
	ok("★ mask 这一条注册按 method 分派：既不是 POST 也不是 GET/HEAD 的动词 ⇒ 405（合并的是【注册】，不是把 405 这一关合并掉）", method405.code, 405);
}

console.log("=== 8. store/masks 跟着 store/ 整体迁移（对 recon §3.4A 的偏离证据）===");
{
	// recon §3.4A 原本要把 "masks" 单独列进 MIGRATABLE_ITEMS。实测那两项是 <dataDir>/settings.json 与
	// <dataDir>/store 两条【相对 dataDir】的路径，而蒙版住在 <dataDir>/store/masks —— 加一项 "masks"
	// 会指到一个根本不存在的位置，还会撞 verify-0.9.5-datadir.mjs 钉死的清单。所以本卡让蒙版住在 store 里，
	// 由现成的 store 递归拷贝带过去。这一节就是那条偏离的证明：一次迁移真的把蒙版字节搬走了。
	const bundle = mkTemp("bundle");
	const data = mkTemp("data");
	mkdirSync(join(bundle, "store", "workflows", "inpaint"), { recursive: true });
	mkdirSync(join(bundle, "store", "masks"), { recursive: true });
	const maskBytes = makePng(5, 5, (x, y) => (x + y === 4 ? [255, 255, 255] : [0, 0, 0]));
	writeFileSync(join(bundle, "settings.json"), JSON.stringify({ baseUrl: "http://127.0.0.1:8188" }));
	writeFileSync(join(bundle, "store", "index.json"), JSON.stringify({ "old-entry": { kind: "inpaint", file: "workflows/inpaint/old-entry.json" } }));
	writeFileSync(join(bundle, "store", "workflows", "inpaint", "old-entry.json"), JSON.stringify(INPAINT_GRAPH));
	writeFileSync(join(bundle, "store", "masks", "up-entry__a-deadbeef.png"), maskBytes);
	const moved = migrateFromBundle({ dataDir: data, bundleDir: bundle, version: "0.9.6-up-test", log: quiet });
	ok("迁移真的执行了（不是「已经迁过所以跳过」）", moved.performed, true);
	const storeItem = (moved.items ?? []).find((item) => item.path === "store") ?? null;
	ok("store 这一项被搬了", storeItem?.action, "copied");
	ok("store 里搬过去的文件数把 masks/ 那份也算进去了（index.json + 条目 + 蒙版 = 3 个文件）", storeItem?.files, 3);
	ok("迁移没有报错", (moved.errors ?? []).length, 0);
	let arrived = null;
	try { arrived = readFileSync(join(data, "store", "masks", "up-entry__a-deadbeef.png")); } catch { /* 没搬过来 */ }
	ok("蒙版 PNG 跟着 store/ 一起搬过来了（迁移清单不用加第三项）", arrived !== null && arrived.equals(maskBytes), true);
	ok("迁移清单仍是两项（没有多塞一个 <dataDir>/masks）", MIGRATABLE_ITEMS.map((item) => item.path).join(","), "settings.json,store");
	ok("迁移后新 dataDir 里的蒙版住在新 store 下（位置跟着 storeDirFor 走）", existsFile(join(data, "store", "masks", "up-entry__a-deadbeef.png")), true);
	ok("条目副本也搬了（蒙版与条目同进同出，不会出现「条目在、蒙版没了」）", existsFile(join(data, "store", "workflows", "inpaint", "old-entry.json")), true);
}
function existsFile(p) { try { return statSync(p).isFile(); } catch { return false; } }

console.log("=== 9. 蒙版像素只有一个出盘口：outpaint 的能力票（不许开第二条读盘路由）===");
{
	const src = readFileSync(join(ROOT, "lib", "routes", "inpaint.js"), "utf8");
	ok("局部重绘路由里没有自己 streaming 文件（streamFileResponse 仍是扩图那唯一的出口）", src.includes("streamFileResponse"), false);
	ok("也没有 createReadStream / fs.createReadStream", src.includes("createReadStream"), false);
	ok("也没有 res.end(buffer) 之类的裸吐字节", /res\.end\(\s*(buffer|buf|bytes)/.test(src), false);
	ok("它给的是 outpaint 那套能力票", src.includes("outpaintSourceTicket"), true);
	const posted = await hit(1, { method: "POST", body: { workflow: "up-entry", image: resolve("workflows/qwen-image-edit-4slot.json"), pngBase64: makePng(3, 3, () => [255, 255, 255]).toString("base64"), overwrite: true } });
	const gotBoard = await hit(0, { query: `workflow=up-entry&image=${encodeURIComponent(resolve("workflows/qwen-image-edit-4slot.json"))}` });
	ok("board 里的 mask.url 走的是 /comfyui/outpaint/source", String(gotBoard.json?.mask?.url ?? "").includes("/comfyui/outpaint/source"), true);
	ok("票上绑的是那份蒙版的身份（sig 存在就说明铸票成功）", String(gotBoard.json?.mask?.url ?? "").includes("sig="), true);
	ok("落盘回执与 board 读到的是同一个文件", gotBoard.json?.mask?.path, posted.json.path);
}

console.log("=== 10. 落盘 ↔ 提交 的接缝：POST mask 的 path 直接喂 run 的 mask ===");
{
	const imgAbs = resolve("workflows/minimax-h3-edit.json");
	const posted = await hit(1, { method: "POST", body: { workflow: "up-entry", image: imgAbs, pngBase64: makePng(6, 6, () => [255, 255, 255]).toString("base64"), overwrite: true } });
	let received = null;
	const routes3 = [];
	registerInpaintRoutes(ctx, hostLikeWebServer(routes3), {
		wfStore,
		log: quiet,
		runInpaint: async ({ params }) => { received = params; return { files: [{ absPath: join(storeDir, "x.png") }], inpaintMask: { path: params.mask_path, name: "dsh_mask_up.png", channel: "red" }, inpaintLanding: { detected: true, node: "dsh_inpaint_mask", input: "image", source: "binding", hostLanding: { node: "2", input: "masks" } } }; },
	});
	const runRoute = routes3.find((r) => r.path.includes("/run"));
	const res3 = resBox();
	await runRoute.handler({ method: "POST", url: `${runRoute.path}`, headers: {}, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ sessionId: "sessC", cwd: "", workflow: "up-entry", image: imgAbs, mask: posted.json.path, prompt: "把蓝色块改成红色西服", count: 1 })); } }, res3);
	const out3 = JSON.parse(res3.body);
	ok("提交 200", res3.code, 200);
	ok("落盘那份 path 原样成了运行参数 mask_path（没有被改写成正斜杠或相对路径）", received?.mask_path, posted.json.path);
	ok("运行参数里带上了蒙版所在目录的绝对性（运行期据此决定上传而不是复用 image_name）", /:\\/.test(String(received?.mask_path)), true);
	/* 这一枚只证明【路由把 run 结果原样透传】，不证明生产装配读得出落点：这个 inpaintLanding 是上面那个桩
	   runInpaint 自造的。T9 真机读数 hostLanding=null（docs/0.9.6-verification.md §4.2 V1）就是被这种自证骗过去的，
	   所以标签按它能证明的范围重写；生产真相见 §11。 */
	ok("路由把 run 结果里的落点原样透传（自造桩，只证明透传；生产真相见 §11）", out3.inpaintLanding?.hostLanding?.node, "2");
	ok("回执里的 kind 是 inpaint", out3.kind ?? "inpaint", "inpaint");
}

console.log("=== 11. 真装配：store 里的凭据 → pick 投影 → runtime 的 inpaint-mask 步 → 回执（T9 V1）===");
{
	/* 为什么这一节必须存在：§10 那枚落点钉用的是桩 runInpaint 自造的 inpaintLanding，它咬不住 V1。
	   生产链路是：wfStore 的 index.json 里存 inpaintMask 凭据 → lib/pick.js 的 storedEntry 投影 →
	   lib/runtime.js:2430/2445 把投影直接当 state.entry → :4244 读 state.entry.inpaintMask.landing →
	   :4304 写进 state.inpaint.landing.hostLanding → :2694 result.inpaintLanding → 路由与工具回执。
	   下面这条中间一处自造字段都没有：真 store、真 pickWorkflow、真 RUN_PREPARE_STEPS 那一步。
	   提交/轮询那一圈（runComfyUI 的外层）不在这里跑，它不产出 hostLanding；:2694 的交接另钉源码一句。 */
	const countOf = (text, needle) => String(text).split(needle).length - 1;
	const store11 = createWorkflowStore(mkTemp("v1store"), { log: quiet });
	const bareGraph = {
		1: { class_type: "LoadImage", inputs: { image: "{{image_name}}" }, title: "原图" },
		2: { class_type: "Mask Fill Holes", inputs: { masks: ["1", 1] } },
	};
	const inj = materializeInpaintMaskSource(bareGraph, { bindings: [] });
	ok("先走真内核增蒙版入口（stamp 不是手写的，landing 也就不是手写的）", inj.changed, true);
	store11.save({ name: "v1-entry", kind: "inpaint", graph: inj.graph, bindings: inj.binding ? [inj.binding] : [], defaults: {}, inpaintMask: inj.stamp });
	ok("凭据真的落到盘上（直接读 store/index.json 的 entries，不是内存里的临时对象）", JSON.parse(readFileSync(store11.indexPath, "utf8")).entries?.["v1-entry"]?.inpaintMask?.landing?.input, inj.stamp.landing.input);
	const pickedReq = pickWorkflow({}, "inpaint", "v1-entry", "", store11);
	const pickedStar = pickWorkflow({}, "inpaint", "", "把这块色块去掉", store11);
	ok("显式点名那条路的投影带出了凭据（V1 的正解：投影必须把 store 那份原样交出去）", pickedReq.inpaintMask?.landing?.node, inj.stamp.landing.node);
	ok("★ 默认那条路同样带出（漏一条路就是换个用法又 null）", pickedStar.inpaintMask?.landing?.input, inj.stamp.landing.input);
	ok("被改写的那条边就是 H3 那种口径：#2.masks（不是插件注入节点自己）", `${inj.stamp.landing.node}.${inj.stamp.landing.input}`, "2.masks");
	const step = RUN_PREPARE_STEPS.find((s) => s.id === "inpaint-mask");
	ok("runtime 里确实有 inpaint-mask 这一步（把步骤换成自造对象就又假绿了）", typeof step?.run, "function");
	ok("这一步只对 inpaint 生效（别的 kind 不会被拖进来）", step.applies({ kind: "edit" }), false);
	const runState = (entry) => ({ kind: "inpaint", entry, graph: JSON.parse(entry.json), params: { mask_path: "已上传的蒙版.png", image_path: "已上传的原图.png" }, baseParams: {}, sessionCwd: store11.dir, baseUrl: "http://127.0.0.1:1", exec: {} });
	const v1 = runState(pickedReq);
	await step.run(v1);
	ok("真装配下 hostLanding 不再恒 null（这一枚就是 T9 那枚假绿的替代）", JSON.stringify(v1.inpaint?.landing?.hostLanding ?? null), JSON.stringify({ node: "2", input: "masks" }));
	ok("绑定那侧的落点照旧报插件注入的节点（两种口径都要给）", `${v1.inpaint?.landing?.node}.${v1.inpaint?.landing?.input}`, "dsh_inpaint_mask.image");
	ok("两种口径确实是两回事（同一条边就失去了 hostLanding 的意义）", v1.inpaint?.landing?.hostLanding?.node !== v1.inpaint?.landing?.node, true);
	ok("落点是真的探到的（不是靠凭据硬说 detected）", v1.inpaint?.landing?.detected, true);
	/* 负控（旧字节的形状）：entry 退回修复前那份投影（不含凭据键）⇒ hostLanding 必 null。
	   这就是 T9 在生产里看到的读数，也证明「修复前这枚钉会红」：不需要谁自造 hostLanding。 */
	const oldShape = { ...pickedReq };
	delete oldShape.inpaintMask;
	const v0 = runState(oldShape);
	await step.run(v0);
	ok("负控：旧投影形状（不带凭据）下 hostLanding 就是 null —— 与 T9 真机读数一致", v0.inpaint?.landing?.hostLanding ?? null, null);
	ok("负控：同一张图落点仍然探得到（缺的只是【当初改的是哪条边】，不是这一步罢工）", `${v0.inpaint?.landing?.node}.${v0.inpaint?.landing?.input}`, "dsh_inpaint_mask.image");
	/* 负控 2：作者自己接线、插件没注入的条目 ⇒ 凭据本就不存在，hostLanding 按既有口径为 null。 */
	store11.save({
		name: "v1-authored",
		kind: "inpaint",
		graph: { 1: { class_type: "LoadImageMask", inputs: { image: "m.png", channel: "red" } }, 2: { class_type: "Mask Fill Holes", inputs: { masks: ["1", 0] } } },
		bindings: [],
		defaults: {},
	});
	const authored = pickWorkflow({}, "inpaint", "v1-authored", "", store11);
	ok("作者接线的条目：投影里根本不出现凭据键（条件展开，不凭空造键）", "inpaintMask" in authored, false);
	const av = runState(authored);
	await step.run(av);
	ok("作者接线的条目：hostLanding 仍是 null（既有口径，没有『补一个』）", av.inpaint?.landing?.hostLanding ?? null, null);
	ok("作者接线的条目：落点照样报作者那条边", `${av.inpaint?.landing?.node}.${av.inpaint?.landing?.input}`, "2.masks");
	/* 交接那一跳在 lib/runtime.js（本卡的 inScope 文件），钉源码一句：state.inpaint.landing 真的进了回执。 */
	const rtSrc = readFileSync(join(ROOT, "lib", "runtime.js"), "utf8");
	has("runtime 把 state.inpaint.landing 交给回执（result.inpaintLanding，:2694）", rtSrc, "result.inpaintLanding = inpaint.landing ?? null;");
	has("runtime 读的就是条目上的凭据（:4244，读不到就 null，不猜）", rtSrc, "const hostLanding = state.entry?.[INPAINT_MASK_META_KEY]?.landing ?? null;");
	const pickSrc = readFileSync(join(ROOT, "lib", "pick.js"), "utf8");
	ok("pick 的投影带出两份保存期凭据（条件展开各一处）", countOf(pickSrc, "if (stored[INPAINT_MASK_META_KEY] !== undefined)"), 1);
	ok("扩图那份凭据同一处带上（同一类缺陷一起堵住，别让下一个读它的回执再 null）", countOf(pickSrc, "if (stored[OUTPAINT_CHAIN_META_KEY] !== undefined)"), 1);
	ok("投影不再直接 return 字面对象（换成命名 projection + 条件展开，形状钉仍靠『不带就不出现』继续绿）", countOf(pickSrc, "return projection;"), 1);
	ok("pick 不再把凭据整层丢掉的反证：旧那句 return 字面投影已不在", countOf(pickSrc, 'return { name: stored.name, kind: stored.kind, json: JSON.stringify(graph)'), 0);
}

rmSyncAll();
console.log(`\n${passed}/${passed + failed} assertions passed`);
if (failed > 0) {
	console.log(failures.join("\n"));
	console.log(`${failed} FAILED`);
	process.exit(1);
}
console.log("ALL PASS");
process.exit(0);

function rmSyncAll() {
	for (const dir of tmpDirs) {
		try { rmSync(dir, { recursive: true, maxRetries: 3 }); } catch { /* 临时目录留着也不影响判定 */ }
	}
}
