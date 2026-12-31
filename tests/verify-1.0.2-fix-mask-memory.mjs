#!/usr/bin/env node
/* tests/verify-1.0.2-fix-mask-memory.mjs — 1.0.2 真机反馈修复轮 t2：蒙版记忆改以【预览表（预览卡）id】为主身份。
 *
 * 现场（用户 m00511 + m00822，会话日志 session-c606974c-384a-49da-b6f2-a80e1a9da48e）：
 *   同一张图、同一个会话，先在条目 H3-image---home 的预览卡上画好蒙版，随后改问条目
 *   Qwen-Image-2.1-goohai_home_broken「复用刚才画好的蒙版」⇒ comfy_inpaint 不带 mask 报「缺少 mask」；
 *   模型去 glob 蒙版库也找不到（文件名里连 "mask" 字样都没有），只能重新 preview 再画一遍。
 *   m00822 的裁定：跨会话隔离（0.9.11 R4）是对的，要留；但【同会话】捡回差、且捡回成本全压在模型身上 ——
 *   插件应该按之前的「预览表 id」直接复用：蒙版与每个预览表一一对应，记忆态据此就不会错位。
 * 根因是键选错了：0.9.11 把蒙版键做成「条目 × 原图 × 会话」，换条目 = 换格子，卡片刚画的那份自然捡不回来。
 * 修法（t2）：
 *   (a) 每张 preview:true 的局部重绘预览卡有稳定 id（与宿主工具调用的 exec.callId、卡片 DOM 上的
 *       data-comfyui-inpaint-card 同一枚），载荷与 notes 都写明它；蒙版落盘名尾段 `-c<id>` ⇒ 与预览表 1:1；
 *       同一张卡换条目 / 换链之后仍指向同一份文件。
 *   (b) 卡片侧（POST /comfyui/inpaint/mask、POST /comfyui/inpaint/run）接受 cardId；模型侧新增
 *       comfy_inpaint 的 mask_from_card（+ 别名 preview_card_id）；两者都不交时按【同会话 + 同原图】取最近保存那份。
 *   (c) 0.9.11 R4 的会话隔离一字不动：别的会话那份只在候选里【点名】（含绝对路径），绝不自动命中；不同原图也不命中。
 *   (d) 预览载荷 / board / 错误回执直接把「可复用蒙版的绝对路径 + 来源预览表 id + 条目」端出来，模型零成本捡回。
 * 手法：真 createWorkflowStore(临时 store) + 真路由打进会查重的假 webServer（同 verify-0.9.6-inpaint-upload.mjs）
 *   + 真 apply() 驱动的 comfy_inpaint 工具路（副本包，同 verify-0.9.6-inpaint-tool.mjs §0 的理由：apply() 一开机
 *   会清 <包目录>/tmp|sessions|preview，仓库里直接 apply() 会扫掉真机产物）。两条路共用【同一个 store 目录】，
 *   所以「卡片保存 → 模型捡回」是真串起来的，不是两边各自 mock。
 * 运行: node tests/verify-1.0.2-fix-mask-memory.mjs → 末行 ALL PASS
 */

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");

/* ---------------- 断言小搭子 ---------------- */
let assertions = 0;
const failures = [];
/* 全套调用口径是（断言名, 实得, 期望）：断言名放最前，失败输出读起来就是「哪一条、缺什么、实得什么」。 */
const ok = (what, cond, extra = "") => {
	assertions += 1;
	if (cond !== true) {
		failures.push(`FAIL: ${what}${extra === "" ? "" : ` —— ${extra}`}`);
		console.error(failures[failures.length - 1]);
	}
};
const eq = (what, actual, expected) => ok(what, Object.is(actual, expected), `期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
/* 数组/对象不能用 Object.is（两个 [] 永不相等），比的是序列化后的形状。 */
const eqJson = (what, actual, expected) => ok(what, JSON.stringify(actual) === JSON.stringify(expected), `期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const has = (what, haystack, needle) => ok(what, typeof haystack === "string" && haystack.includes(needle), `文案缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(haystack)).slice(0, 400)}`);
const notHas = (what, haystack, needle) => ok(what, typeof haystack === "string" && !haystack.includes(needle), `文案里不该有 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(haystack)).slice(0, 300)}`);
const allNotes = (list) => (Array.isArray(list) ? list.join("\n") : "");

const temps = [];
const mkTemp = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), `dsh-t2mem-${prefix}-`));
	temps.push(dir);
	return dir;
};

/* ---------------- 真 PNG（带真 crc，尺寸核对读的是文件头） ---------------- */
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
	let c = 0xffffffff;
	for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length, 0);
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body), 0);
	return Buffer.concat([len, body, crc]);
}
function makePng(width, height, paint) {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 2; // RGB，无 alpha：正是「按红通道读」那种形状
	const rows = [];
	for (let y = 0; y < height; y += 1) {
		const row = Buffer.alloc(1 + width * 3);
		for (let x = 0; x < width; x += 1) {
			const [r, g, b] = paint(x, y);
			row[1 + x * 3] = r;
			row[2 + x * 3] = g;
			row[3 + x * 3] = b;
		}
		rows.push(row);
	}
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(Buffer.concat(rows))),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}
const whiteBlock = (w, h) => (x, y) => (x >= 1 && x <= w - 2 && y >= 1 && y <= h - 2 ? [255, 255, 255] : [0, 0, 0]);

/* ---------------- 被测代码（lib 层 + 路由层直接从仓库引，工具路走副本包） ---------------- */
import {
	INPAINT_MASK_CARD_SEGMENT,
	INPAINT_CARD_ID_MAX_LEN,
	INPAINT_CARD_ID_MIN_LEN,
	findInpaintMaskByCardId,
	findSessionInpaintMasksForImage,
	inpaintCardIdOf,
	inpaintCardIdRejection,
	inpaintMaskCardFileName,
	inpaintMaskCardPathFor,
	inpaintMaskCandidateLines,
	inpaintMaskCardLines,
	inpaintMaskDir,
	inpaintMaskFileName,
	inpaintMaskPathFor,
	inpaintMaskSourceNote,
	listInpaintMaskCards,
	parseInpaintMaskFileName,
	readInpaintMask,
	writeInpaintMask,
} from "../lib/inpaint.js";
import { INPAINT_RUN_FIELDS, validateInpaintRunBody } from "../lib/inpaint.js";
import {
	INPAINT_BOARD_ROUTE_PATH,
	INPAINT_MASK_BODY_FIELDS,
	INPAINT_MASK_ROUTE_PATH,
	INPAINT_QUERY_FIELDS,
	INPAINT_RUN_ROUTE_PATH,
	registerInpaintRoutes,
} from "../lib/routes/inpaint.js";
import { createWorkflowStore } from "../lib/workflows.js";

const quiet = { log: () => {}, warn: () => {}, error: () => {}, info: () => {}, debug: () => {} };
const clone = (value) => JSON.parse(JSON.stringify(value));

/* 会查重的假 webServer（与宿主同语义：同 (kind,path) 第二次注册直接 throw）。 */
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
function resBox() {
	return {
		code: null,
		statusCode: null,
		body: "",
		json: null,
		headers: {},
		writeHead(c) {
			this.code = c;
		},
		setHeader(k, v) {
			this.headers[k] = v;
		},
		end(data) {
			this.body = data === undefined ? "" : String(data);
			try {
				this.json = JSON.parse(this.body);
			} catch {
				/* 不是 JSON 就没得解 */
			}
		},
	};
}

const FIXTURE = join(REPO, "tests", "fixtures", "inpaint-h3-real.json");

try {
	/* ================= §0 夹具：临时数据目录 + 两条 kind=inpaint 条目 + 两张原图 =================
	   仓库 store 里没有 inpaint 条目（任务契约写明），所以本测试用【独立临时数据目录】：
	   既不碰生产 settings/store，也让蒙版库落在可控的 <store>/masks 里。 */
	const dataDir = mkTemp("data");
	const storeDir = join(dataDir, "store");
	mkdirSync(storeDir, { recursive: true });
	const wfStore = createWorkflowStore(storeDir, { log: quiet });
	const fixtureGraph = JSON.parse(readFileSync(FIXTURE, "utf8"));
	const savedA = wfStore.save({ name: "mem-h3-home", kind: "inpaint", graph: clone(fixtureGraph), bindings: [] });
	const savedB = wfStore.save({ name: "mem-qwen-broken", kind: "inpaint", graph: clone(fixtureGraph), bindings: [] });
	ok("§0 存下两条 kind=inpaint 条目（真机那条坑就是「换了条目名」）", savedA?.ok !== false && savedB?.ok !== false, JSON.stringify({ savedA, savedB })?.slice(0, 200));

	const projDir = mkTemp("proj");
	const imgMain = join(projDir, "home-catalog.png");
	const imgOther = join(projDir, "another-photo.png");
	writeFileSync(imgMain, makePng(12, 8, () => [10, 20, 30]));
	writeFileSync(imgOther, makePng(10, 6, () => [10, 20, 30]));
	const maskPng = makePng(12, 8, whiteBlock(12, 8));
	const maskPngOther = makePng(10, 6, whiteBlock(10, 6));
	ok("§0 两张原图都量得出尺寸（12×8 与 10×6：尺寸不同，才钉得住「不同原图不命中」）", statSync(imgMain).size > 40 && statSync(imgOther).size > 40, "");

	/* 路由层：同一个 store 目录，卡片那三路 HTTP 全在这里。 */
	const routes = [];
	registerInpaintRoutes({ effect: (fn) => fn() }, hostLikeWebServer(routes), {
		wfStore,
		log: quiet,
		runInpaint: async (opts) => {
			capturedRun.push(opts);
			return { files: [{ absPath: join(projDir, "out.png") }], notes: [], promptId: "t2mem-run" };
		},
		entryNames: () => ["mem-h3-home", "mem-qwen-broken"],
	});
	const capturedRun = [];
	const boardRoute = routes.find((r) => r.path === INPAINT_BOARD_ROUTE_PATH);
	const maskRoute = routes.find((r) => r.path === INPAINT_MASK_ROUTE_PATH);
	const runRoute = routes.find((r) => r.path === INPAINT_RUN_ROUTE_PATH);
	ok("§0 局部重绘四条路由都注册上了（board / mask / refine / run）", [boardRoute, maskRoute, runRoute].every((r) => r !== undefined) && routes.length === 4, routes.map((r) => r.path).join(","));
	const hit = async (route, { query = "", body = undefined, method = "GET" } = {}) => {
		const res = resBox();
		await route.handler({ method, url: `${route.path}${query === "" ? "" : `?${query}`}`, headers: {}, async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(typeof body === "string" ? body : JSON.stringify(body)); } }, res);
		return { code: res.code ?? res.statusCode, json: res.json, body: res.body };
	};
	console.log("=== 1. 预览表 id 这枚身份：归一、落盘名、1:1、跨条目不换格 ===");
	{
		/* (a) id 的归一口径：写侧与读侧同一把（否则「同一枚 id」会在两层之间漂）。 */
eq("§1 一枚正常 callId 原样留着（回执要让模型原样交回，哈希过的名字它抄不回来）", inpaintCardIdOf("call-abc123"), "call-abc123");
eq("§1 连续非法字符塌成一枚短横、首尾剥掉", inpaintCardIdOf("  call/../x  "), "call-x");
eq("§1 点号与路径分隔符进不来（没有穿越面，也没有第二个 .png 尾巴）", inpaintCardIdOf("../../evilcard.png"), "evilcard-png");
ok("§1 归一结果里一个点号、一个分隔符都没有（拼进文件名不会穿越、不会造出第二个 .png）", !/[\\/.]/.test(inpaintCardIdOf("../../evilcard.png")), inpaintCardIdOf("../../evilcard.png"));
eq("§1 归一之后短于 INPAINT_CARD_ID_MIN_LEN ⇒ 整枚不认（碎片不能当身份，否则两张预览表并成一张）", inpaintCardIdOf("  ../..\\evil  "), "");
eq("§1 太短的一律不认（碎片不能当身份，否则两张预览表并成一张）", inpaintCardIdOf("yes"), "");
		eq("§1 太短的门是 INPAINT_CARD_ID_MIN_LEN", inpaintCardIdOf("a".repeat(INPAINT_CARD_ID_MIN_LEN)).length, INPAINT_CARD_ID_MIN_LEN);
		eq("§1 超长被截到 INPAINT_CARD_ID_MAX_LEN（文件名预算，别撞 Windows 260）", inpaintCardIdOf("c".repeat(200)).length, INPAINT_CARD_ID_MAX_LEN);
		ok("§1 带目录穿越意图的 id 归一之后不含分隔符", !/[\\/.]/.test(inpaintCardIdOf("..%2F..%2Fcard")), inpaintCardIdOf("..%2F..%2Fcard"));
		has("§1 脏 id 的中文回执点名字段与来路", inpaintCardIdRejection("1", "comfy_inpaint 的 mask_from_card 参数"), "预览表 id 形状不对");
		has("§1 脏 id 的中文回执告诉模型去哪儿拿这串", inpaintCardIdRejection("1"), "preview:true");
		eq("§1 干净 id 不产生 rejection", inpaintCardIdRejection("call-abc123"), null);

		/* 落盘名：带预览表段 ⇒ 尾段 -c<id>；不带 ⇒ 与 0.9.11 逐字节相同。 */
		const card1 = "call-t2-card-1";
		eq("§1 不带 cardId 的名字逐字节等于 0.9.11 那一格（旧测试/旧宿主的形状没被动过）", inpaintMaskCardFileName("mem-h3-home", imgMain, "sessA", ""), inpaintMaskFileName("mem-h3-home", imgMain, "sessA"));
		const cardName = inpaintMaskCardFileName("mem-h3-home", imgMain, "sessA", card1);
		has("§1 带 cardId 的名字尾段是 -c<id>", cardName, `${INPAINT_MASK_CARD_SEGMENT}${card1}.png`);
		ok("§1 预览表段接在 .png 之前（不是接在整名之后）", cardName.endsWith(`${INPAINT_MASK_CARD_SEGMENT}${card1}.png`), cardName);
		eq("§1 名字解析回预览表 id", parseInpaintMaskFileName(cardName)?.cardId, card1);
		eq("§1 名字解析回条目名（点名用）", parseInpaintMaskFileName(cardName)?.entryName, "mem-h3-home");
		eq("§1 名字解析回会话段（隔离仍是硬条件）", parseInpaintMaskFileName(cardName)?.sessionScoped, true);
		eq("§1 不带预览表段的名字解析出 cardId 为空", parseInpaintMaskFileName(inpaintMaskFileName("mem-h3-home", imgMain, "sessA"))?.cardId, "");
		eq("§1 认不出的名字不猜（null）", parseInpaintMaskFileName("随手存的一张.png"), null);

		/* 真落盘：卡片在条目 A 上画，换条目 B 再保存 ⇒ 同一份文件（1:1 的定义）。 */
		const dirA = mkTemp("libA");
		const w1 = await writeInpaintMask({ storeDir: dirA, entryName: "mem-h3-home", imagePath: imgMain, pngBase64: maskPng.toString("base64"), sessionId: "sessA", cardId: card1 });
		eq("§1 卡片保存（条目 A + cardId）没有 error", w1.error, undefined);
		eq("§1 落盘点就是「条目 A + 原图 + 会话 + 预览表」那一格", w1.path, inpaintMaskCardPathFor(dirA, "mem-h3-home", imgMain, "sessA", card1));
		eq("§1 回执端出这张卡的 id", w1.cardId, card1);
		eq("§1 第一次保存不是复用", w1.cardReused, false);
		has("§1 回执写明这枚 id 之后怎么复用（mask_from_card）", allNotes(w1.notes), "mask_from_card");
		const filesAfter1 = readdirSync(join(inpaintMaskDir(dirA))).filter((n) => n.endsWith(".png")).length;
		const w2 = await writeInpaintMask({ storeDir: dirA, entryName: "mem-qwen-broken", imagePath: imgMain, pngBase64: maskPng.toString("base64"), sessionId: "sessA", cardId: card1 });
		eq("§1 同一张预览表换条目再保存 ⇒ 落回【同一份文件】（蒙版与预览表 1:1，不与条目 1:1）", w2.path, w1.path);
		eq("§1 换条目那次标了复用", w2.cardReused, true);
		has("§1 换条目那次把「为什么是同一份」说清楚", allNotes(w2.notes), "蒙版与预览表 1:1，不是与条目 1:1");
		const filesAfter2 = readdirSync(join(inpaintMaskDir(dirA))).filter((n) => n.endsWith(".png")).length;
		eq("§1 蒙版库里仍只有一份（换条目没有另起一格）", filesAfter2, filesAfter1);

		/* 按 id 取回：同图同会话命中；换会话不命中；换原图不命中。 */
		const byCard = await findInpaintMaskByCardId({ storeDir: dirA, cardId: card1, imagePath: imgMain, sessionId: "sessA" });
		eq("§1 按预览表 id 1:1 取回那份", byCard?.path, w1.path);
		eq("§1 取回的这份带预览表 id", byCard?.cardId, card1);
		eq("§1 取回的这份带「落盘名挂的是哪条条目」", byCard?.entryNameOfName, "mem-h3-home");
		eq("§1 换会话按 id 也不命中（0.9.11 R4 的隔离一字未动）", await findInpaintMaskByCardId({ storeDir: dirA, cardId: card1, imagePath: imgMain, sessionId: "sessB" }), null);
		eq("§1 换原图按 id 也不命中", await findInpaintMaskByCardId({ storeDir: dirA, cardId: card1, imagePath: imgOther, sessionId: "sessA" }), null);
		eq("§1 不认识的 id 找不到", await findInpaintMaskByCardId({ storeDir: dirA, cardId: "card-no-such-thing", imagePath: imgMain, sessionId: "sessA" }), null);

		/* 同一枚 id 配另一张原图 ⇒ 另起一格 + 说清楚，两份互不覆盖。 */
		const w3 = await writeInpaintMask({ storeDir: dirA, entryName: "mem-h3-home", imagePath: imgOther, pngBase64: maskPngOther.toString("base64"), sessionId: "sessA", cardId: card1 });
		ok("§1 同一枚预览表配别的原图 ⇒ 另落一格，不覆盖原图那份", w3.path !== w1.path, `${w3.path} vs ${w1.path}`);
		has("§1 那次把「不同原图绝不互相命中」写进 notes", allNotes(w3.notes), "不同原图的蒙版绝不互相命中");
		eq("§1 原图那份还在", (await findInpaintMaskByCardId({ storeDir: dirA, cardId: card1, imagePath: imgMain, sessionId: "sessA" }))?.path, w1.path);
	}
	console.log("=== 2. 同会话同图自动回捡：跨条目、跨预览表、多份取最近 ===");
	{
		const dir = mkTemp("libB");
		const cardX = "call-t2-card-x";
		const cardY = "call-t2-card-y";
		const wx = await writeInpaintMask({ storeDir: dir, entryName: "mem-h3-home", imagePath: imgMain, pngBase64: maskPng.toString("base64"), sessionId: "sessA", cardId: cardX });
		const wy = await writeInpaintMask({ storeDir: dir, entryName: "mem-qwen-broken", imagePath: imgMain, pngBase64: maskPng.toString("base64"), sessionId: "sessA", cardId: cardY });
		ok("§2 同会话同图存了两份（两张预览表各一份）", wx.path !== wy.path, `${wx.path} | ${wy.path}`);
		utimesSync(wx.path, new Date("2026-12-01T00:00:00Z"), new Date("2026-12-01T00:00:00Z"));
		utimesSync(wy.path, new Date("2026-12-20T00:00:00Z"), new Date("2026-12-20T00:00:00Z"));
		const scan = await findSessionInpaintMasksForImage({ storeDir: dir, imagePath: imgMain, sessionId: "sessA" });
		eq("§2 本会话这张图上扫到两份", scan.length, 2);
		eq("§2 排第一的是【最近保存】那份（多份时最近优先）", scan[0]?.cardId, cardY);
		eq("§2 扫库跨条目：两份都带自己的条目名", [scan[0]?.entryNameOfName, scan[1]?.entryNameOfName].sort().join(","), "mem-h3-home,mem-qwen-broken");
		eqJson("§2 换一个会话扫，什么都没有（不会把别的会话那份升成缺省）", await findSessionInpaintMasksForImage({ storeDir: dir, imagePath: imgMain, sessionId: "sessZ" }), []);
		eqJson("§2 没有 sessionId 时这一档直接不开（R4：旧命名那一格不跨条目自动捡）", await findSessionInpaintMasksForImage({ storeDir: dir, imagePath: imgMain, sessionId: "" }), []);
		eqJson("§2 别的原图扫不进来", await findSessionInpaintMasksForImage({ storeDir: dir, imagePath: imgOther, sessionId: "sessA" }), []);
		const cards = await listInpaintMaskCards({ storeDir: dir, sessionId: "sessA" });
		eq("§2 本会话存过蒙版的预览表清单：两张、新在前", cards.map((c) => c.cardId).join(","), `${cardY},${cardX}`);
		ok("§2 清单里每项都带绝对路径（模型零成本点名，不用 glob）", cards.every((c) => typeof c.path === "string" && existsSync(c.path)), JSON.stringify(cards[0])?.slice(0, 220));

		/* 0.9.11 那一格（不带 cardId 的旧命名/无会话段）照旧存在、照旧不参与跨条目自动捡。 */
		const legacy = await writeInpaintMask({ storeDir: dir, entryName: "mem-h3-home", imagePath: imgMain, pngBase64: maskPng.toString("base64"), sessionId: "" });
		eq("§2 不带 sessionId/cardId 的落盘名与 0.9.11 逐字节一致", legacy.path, inpaintMaskPathFor(dir, "mem-h3-home", imgMain));
		ok("§2 旧命名那一格并存不覆盖带会话段那份", legacy.path !== wx.path, `${legacy.path} | ${wx.path}`);
		eq("§2 旧命名那份没有预览表 id（点名时会写明「0.9.11 那一格」）", parseInpaintMaskFileName(legacy.path.split(/[\\/]/).pop())?.cardId, "");
		eq("§2 旧命名那份按 readInpaintMask 仍读得回来（回落那一档没被拆）", (await readInpaintMask({ storeDir: dir, entryName: "mem-h3-home", imagePath: imgMain }))?.path, legacy.path);

		/* 来源那句话只有一份措辞（卡片载荷与工具回执共用）。 */
		has("§2 来源句（按预览表 1:1）写明 id 与绝对路径", inpaintMaskSourceNote({ via: "card", cardId: cardX, entryName: "mem-h3-home", path: wx.path }), wx.path);
		has("§2 来源句（同会话扫库）点名来源预览表与「跟本次条目不是同一个」", inpaintMaskSourceNote({ via: "session-scan", cardId: cardX, entryName: "mem-h3-home", path: wx.path }), "跟本次条目不是同一个");
		has("§2 来源句（显式路径）说明确式优先", inpaintMaskSourceNote({ via: "explicit", path: wx.path }), "显式 mask 路径");
	}
	console.log("=== 3. 卡片那三路 HTTP：save/run 认 cardId、GET 按卡 1:1、跨会话只点名 ===");
	{
		const cardHttp = "call-t2-http-card";
		const saved = await hit(maskRoute, { method: "POST", body: { workflow: "mem-h3-home", image: imgMain, pngBase64: maskPng.toString("base64"), sessionId: "sessA", cardId: cardHttp } });
		eq("§3 mask POST 认 cardId（200）", saved.code, 200);
		eq("§3 落盘回执端出这张卡的 id", saved.json?.cardId, cardHttp);
		has("§3 落盘名带预览表段", saved.json?.path ?? "", `${INPAINT_MASK_CARD_SEGMENT}${cardHttp}.png`);
		const getSameCard = await hit(maskRoute, { query: `workflow=mem-qwen-broken&image=${encodeURIComponent(imgMain)}&sessionId=sessA&cardId=${cardHttp}` });
		eq("§3 换条目 + 带本卡 id ⇒ 命中这张卡 1:1 那份", getSameCard.json?.mask?.path, saved.json?.path);
		eq("§3 命中方式写明是「按预览表 id」", getSameCard.json?.mask?.via, "card");
		eq("§3 命中那份的落盘条目名（换条目之后仍指向它）", getSameCard.json?.mask?.fromEntry, "mem-h3-home");
		eq("§3 载荷顶层 cardId = 本次这张预览表", getSameCard.json?.cardId, cardHttp);
		has("§3 GET 回执 notes 里直接写着绝对路径（模型不必读盘）", allNotes(getSameCard.json?.notes), saved.json?.path);

		/* 不带 cardId：本会话这张图上最近那份（跨条目自动回捡）——正是 m00822 那次捡不回来的那一档。 */
		const cardHttp2 = "call-t2-http-card2";
		const saved2 = await hit(maskRoute, { method: "POST", body: { workflow: "mem-qwen-broken", image: imgMain, pngBase64: maskPng.toString("base64"), sessionId: "sessA", cardId: cardHttp2 } });
		eq("§3 第二张卡（另一条条目）也存上了", saved2.json?.cardId, cardHttp2);
		/* 两份都压在同一个毫秒里 ⇒ 定序会退成「名字升序」，那样断言的是字典序不是「最近保存」。
		   这里把 mtime 钉开（同 verify-0.9.6-inpaint-upload.mjs:446 的手法），断言的才是时间序。 */
		utimesSync(saved.json?.path, new Date("2026-12-01T00:00:00Z"), new Date("2026-12-01T00:00:00Z"));
		utimesSync(saved2.json?.path, new Date("2026-12-20T00:00:00Z"), new Date("2026-12-20T00:00:00Z"));
		const getNoCard = await hit(maskRoute, { query: `workflow=mem-qwen-broken&image=${encodeURIComponent(imgMain)}&sessionId=sessA` });
		eq("§3 不带 cardId 时捡回的是最近那份", getNoCard.json?.mask?.path, saved2.json?.path);
		eq("§3 那份的来源预览表 id 直接端出来", getNoCard.json?.mask?.cardId, cardHttp2);
		eq("§3 捡回方式标成 session-scan", getNoCard.json?.mask?.via, "session-scan");
		has("§3 notes 点名来源预览表", allNotes(getNoCard.json?.notes), cardHttp2);
		ok("§3 候选清单把这张图上本会话存过的都端出来（含预览表 id + 绝对路径）", Array.isArray(getNoCard.json?.maskCandidates) && getNoCard.json.maskCandidates.length === 2 && getNoCard.json.maskCandidates.every((c) => typeof c.path === "string" && typeof c.cardId === "string"), JSON.stringify(getNoCard.json?.maskCandidates)?.slice(0, 300));

		/* 跨会话：绝不自动命中，只在 foreignMasks 里点名（含绝对路径）。 */
		const getForeign = await hit(maskRoute, { query: `workflow=mem-h3-home&image=${encodeURIComponent(imgMain)}&sessionId=sessOTHER` });
		eq("§3 别的会话同条目同图 ⇒ 不自动命中", getForeign.json?.mask, null);
		ok("§3 跨会话那份进 foreignMasks 点名", (getForeign.json?.foreignMasks ?? []).some((f) => f.name?.includes(`${INPAINT_MASK_CARD_SEGMENT}${cardHttp}`) || f.name?.includes(`${INPAINT_MASK_CARD_SEGMENT}${cardHttp2}`)), JSON.stringify(getForeign.json?.foreignMasks)?.slice(0, 300));
		has("§3 点名那条写了「不会自动」", allNotes(getForeign.json?.notes), "不会自动");
		has("§3 点名那条把绝对路径逐条列全（模型可以直接交回 mask）", allNotes(getForeign.json?.notes), saved.json?.path);

		/* 不同原图：按卡取回也不命中，并把「别的原图」说出来。 */
		const getOtherImage = await hit(maskRoute, { query: `workflow=mem-h3-home&image=${encodeURIComponent(imgOther)}&sessionId=sessA&cardId=${cardHttp}` });
		eq("§3 同一枚预览表配别的原图 ⇒ 不命中", getOtherImage.json?.mask, null);
		has("§3 那次点名「别的原图」那份并说不互相命中", allNotes(getOtherImage.json?.notes), "不同原图的蒙版绝不互相命中");

		/* 脏 cardId：不静默忽略，400 点名字段（写侧）；读侧则点名本会话有哪些卡。 */
		const badPost = await hit(maskRoute, { method: "POST", body: { workflow: "mem-h3-home", image: imgMain, pngBase64: maskPng.toString("base64"), sessionId: "sessA", cardId: "1" } });
		eq("§3 POST 带归一不成的 cardId ⇒ 400", badPost.code, 400);
		has("§3 那句 400 点名字段与形状", String(badPost.json?.error ?? badPost.body ?? ""), "预览表 id 形状不对");
		const badGet = await hit(maskRoute, { query: `workflow=mem-h3-home&image=${encodeURIComponent(imgMain)}&sessionId=sessA&cardId=%2E%2E` });
		has("§3 GET 带脏 id ⇒ 说出来，并端出本会话可用的预览表清单", allNotes(badGet.json?.notes), "mask_from_card");
		const unknownPost = await hit(maskRoute, { method: "POST", body: { workflow: "mem-h3-home", image: imgMain, pngBase64: maskPng.toString("base64"), sessionId: "sessA", cwd: projDir } });
		eq("§3 mask 体白名单没被放宽到 cwd（旧钉照旧 400）", unknownPost.code, 400);
		has("§3 那句还是「未知字段」口径", String(unknownPost.json?.error ?? unknownPost.body ?? ""), "未知字段");

		/* board GET：卡片一次性读数里把这张卡的 id 与可复用蒙版都端出来。 */
		const board = await hit(boardRoute, { query: `workflow=mem-qwen-broken&image=${encodeURIComponent(imgMain)}&sessionId=sessA&cardId=${cardHttp}` });
		eq("§3 board GET 200", board.code, 200);
		eq("§3 board 载荷带本卡预览表 id", board.json?.cardId, cardHttp);
		eq("§3 board 载荷的蒙版就是这张卡 1:1 那份", board.json?.mask?.path, saved.json?.path);
		ok("§3 board 载荷带候选（卡片上也能直接选另一张预览表那份）", Array.isArray(board.json?.mask?.candidates) && board.json.mask.candidates.length >= 1, JSON.stringify(board.json?.mask?.candidates)?.slice(0, 240));
		const boardNoMask = await hit(boardRoute, { query: `workflow=mem-qwen-broken&image=${encodeURIComponent(join(projDir, "never-painted.png"))}&sessionId=sessA` });
		ok("§3 没蒙版的卡片（面板初始态）不炸：mask 为空对象/空、payload 200", boardNoMask.code === 200 && (boardNoMask.json?.mask?.path ?? null) === null, JSON.stringify(boardNoMask.json?.mask)?.slice(0, 200));

		/* run POST：接受 cardId（不是「未知字段」），并把这次提交绑到哪张卡写回执里。 */
		const runBody = { sessionId: "sessA", cwd: projDir, workflow: "mem-qwen-broken", image: imgMain, mask: saved2.json?.path, prompt: "remove the lamp on the desk", cardId: cardHttp2 };
		const runRes = await hit(runRoute, { method: "POST", body: runBody });
		eq("§3 run 体接受 cardId（不再 400「未知字段」）", runRes.code, 200);
		eq("§3 run 回执端出绑定的预览表 id", runRes.json?.cardId, cardHttp2);
		eq("§3 run 回执把实际用的蒙版路径端出来", runRes.json?.maskUsed, saved2.json?.path);
		has("§3 run notes 写明这份按预览表 1:1", allNotes(runRes.json?.notes), `预览表 ${cardHttp2}`);
		eq("§3 run 只提交了一次（cardId 这一发没多提交、没多占槽）", capturedRun.length, 1);
		const badRun = await hit(runRoute, { method: "POST", body: { ...runBody, cardId: "1" } });
		eq("§3 run 体带归一不成的 cardId ⇒ 400（脏 id 不静默忽略）", badRun.code, 400);
		has("§3 那句 400 点名拦在哪一层", String(badRun.json?.error ?? badRun.body ?? ""), "POST /comfyui/inpaint/run 的提交前校验");
		eq("§3 脏 id 那一发【没有】提交（400 拦在 runInpaint 之前）", capturedRun.length, 1);
		/* 能归一的 sloppy 写法不拦（归一是插件的活），但回执写的是归一后的那枚 id。 */
		const sloppyRun = await hit(runRoute, { method: "POST", body: { ...runBody, cardId: "bad id!" } });
		eq("§3 能归一的脏写法照跑，回执端出归一后的 id", sloppyRun.json?.cardId, "bad-id");
		has("§3 那种情形点名「名下没有 1:1 那份」并说清走的是 body.mask", allNotes(sloppyRun.json?.notes), "名下在蒙版库里没有 1:1 那份");
		const badCardRun = await hit(runRoute, { method: "POST", body: { ...runBody, cardRun: "call-t2-card-run" } });
		eq("§3 cardRun 这个旧键还在（新增 cardId 没挤掉它）", badCardRun.code, 200);
		eq("§3 §3 全程真提交三次（runRes + sloppyRun + badCardRun；两次 400 都没提交）", capturedRun.length, 3);
	}
	console.log("=== 4. 提交体契约：cardId 在白名单末尾、旧键集合不破 ===");
	{
		ok("§4 INPAINT_QUERY_FIELDS 收了 cardId", INPAINT_QUERY_FIELDS.includes("cardId"), INPAINT_QUERY_FIELDS.join(","));
		ok("§4 INPAINT_MASK_BODY_FIELDS 收了 cardId", INPAINT_MASK_BODY_FIELDS.includes("cardId"), INPAINT_MASK_BODY_FIELDS.join(","));
		ok("§4 INPAINT_RUN_FIELDS 收了 cardId", INPAINT_RUN_FIELDS.includes("cardId"), INPAINT_RUN_FIELDS.join(","));
		eq("§4 cardId 加在 run 名单【末尾】（卡片契约那批 slice(3,11) 钉不动）", INPAINT_RUN_FIELDS.indexOf("cardId"), INPAINT_RUN_FIELDS.length - 1);
		const v = validateInpaintRunBody({ sessionId: "s", cwd: ".", workflow: "w", image: "a.png", mask: "m.png", prompt: "p", cardId: "call-abc123" });
		eq("§4 提交体校验放过干净的 cardId", v?.error, null);
		/* 这个校验函数的「通过」口径是 { error: null }（不是缺键），钉住免得以后改成缺键把路由的判定带跑。 */
		eqJson("§4 干净体的通过回执是 { error: null }（既有口径）", v, { error: null });
		const vBad = validateInpaintRunBody({ sessionId: "s", cwd: ".", workflow: "w", image: "a.png", mask: "m.png", prompt: "p", cardId: "1" });
		has("§4 提交体校验拦下脏 cardId", String(vBad?.error ?? ""), "预览表 id 形状不对");
		const vUnknown = validateInpaintRunBody({ sessionId: "s", cwd: ".", workflow: "w", image: "a.png", mask: "m.png", prompt: "p", mask_card: "x" });
		has("§4 自造键名（mask_card）仍被拒（模型不能猜参数名）", String(vUnknown?.error ?? ""), "未知字段");
	}
	console.log("=== 5. 工具路（真 apply + 真 execute）：预览表 id 铸在回执里、零成本捡回 ===");
	{
		/* 副本包：apply() 会清 <包目录>/tmp|sessions|preview，仓库里直接跑会扫掉真机产物（同 verify-0.9.6-inpaint-tool.mjs §0）。 */
		const scratchRoot = join(REPO, ".t2mem-scratch");
		mkdirSync(scratchRoot, { recursive: true });
		temps.push(scratchRoot);
		const countsBefore = (() => {
			const out = {};
			for (const name of ["tmp", "sessions", "preview"]) {
				const dir = join(REPO, name);
				if (!existsSync(dir)) {
					out[name] = -1;
					continue;
				}
				let n = 0;
				const walk = (d) => {
					for (const e of readdirSync(d, { withFileTypes: true })) {
						if (e.isDirectory()) walk(join(d, e.name));
						else n += 1;
					}
				};
				walk(dir);
				out[name] = n;
			}
			return out;
		})();
		const bundle = join(scratchRoot, `bundle-${process.pid}-${Date.now().toString(36)}`);
		mkdirSync(bundle, { recursive: true });
		const copyTree = (src, dest) => {
			mkdirSync(dest, { recursive: true });
			for (const e of readdirSync(src, { withFileTypes: true })) {
				if (e.isDirectory()) copyTree(join(src, e.name), join(dest, e.name));
				else copyFileSync(join(src, e.name), join(dest, e.name));
			}
		};
		copyFileSync(join(REPO, "index.js"), join(bundle, "index.js"));
		copyFileSync(join(REPO, "package.json"), join(bundle, "package.json"));
		copyTree(join(REPO, "lib"), join(bundle, "lib"));
		copyTree(join(REPO, "client"), join(bundle, "client"));
		ok("§5 副本包解得出 @deepseek-ai/schemastery（裸包名靠父目录向上找，落 %TEMP% 会解不到）", existsSync(join(REPO, "node_modules", "@deepseek-ai", "schemastery", "lib", "index.mjs")), "");

		process.env.DSH_COMFYUI_DATA_DIR = dataDir;
		/* 这一路会真走一次「有蒙版 ⇒ 提交」：绝不把真实 ComfyUI（本机 127.0.0.1:8188 是团队的半真机靶机）打进测试。
		   settings.json 读的是【包目录】那一份（lib/settings.js:778 join(bundleDir,"settings.json")），
		   所以在 apply() 之前把副本包那一份钉到一个立刻拒连的端口：失败点必然在连接那一段，不在蒙版闸门。 */
		writeFileSync(join(bundle, "settings.json"), JSON.stringify({ baseUrl: "http://127.0.0.1:1" }));
		const mod = await import(pathToFileURL(join(bundle, "index.js")).href);
		const registered = [];
		const hostCtx = {
			logger: quiet,
			tools: { guard: () => {}, register: (t) => registered.push(t) },
			on: () => {},
			inject: () => {},
			effect: (fn) => fn(),
		};
		mod.apply(hostCtx, {});
		const inpaint = registered.find((t) => t && t.name === "comfy_inpaint") ?? null;
		ok("§5 apply() 真注册出 comfy_inpaint", typeof inpaint?.execute === "function", "");
		const props = inpaint?.parameters?.properties ?? {};
		ok("§5 工具参数里有 mask_from_card（可选，不在必填里）", typeof props.mask_from_card?.description === "string", JSON.stringify(Object.keys(props)).slice(0, 400));
		ok("§5 别名 preview_card_id 也在参数表里", typeof props.preview_card_id?.description === "string", "");
		eq("§5 这两个都不是必填（不传照旧能跑）", (inpaint?.parameters?.required ?? []).includes("mask_from_card"), false);
		has("§5 mask_from_card 的说明写明「不必读目录或 glob」", props.mask_from_card?.description ?? "", "glob");
		has("§5 mask_from_card 的说明写明 1:1 与换条目不错位", props.mask_from_card?.description ?? "", "1:1");
		has("§5 comfy_inpaint 描述端出预览表 id 这套口径", inpaint?.description ?? "", "预览表（预览卡）id");
		has("§5 描述写明显式 mask 永远最高优先", inpaint?.description ?? "", "显式 mask 绝对路径永远最高优先");

		/* 会话 A：条目 A 的预览卡 ⇒ 铸出与 callId 同一枚 id。 */
		const execA = { agent: { session: { id: "t2mem-sessA" } }, callId: "call-t2-tool-cardA" };
		const prevA = await inpaint.execute({ image: imgMain, workflow: "mem-h3-home", preview: true }, execA);
		eq("§5 preview 回执的 cardId 就是宿主那枚 callId（与卡片 DOM 同一枚，不用翻译）", prevA?.cardId, "call-t2-tool-cardA");
		eq("§5 preview 载荷里也带 cardId（卡片表单读得到）", prevA?.preview?.cardId, "call-t2-tool-cardA");
		has("§5 preview summary 把这一串的用处写明", prevA?.summary ?? "", "本次预览表 id：call-t2-tool-cardA");
		has("§5 preview summary 写明蒙版与它 1:1", prevA?.summary ?? "", "1:1");

		/* 卡片保存（走真 HTTP 路由，cardId 用上面回执那串）⇒ 之后换条目捡回。 */
		const savedCard = await hit(maskRoute, { method: "POST", body: { workflow: "mem-h3-home", image: imgMain, pngBase64: maskPng.toString("base64"), sessionId: "t2mem-sessA", cardId: "call-t2-tool-cardA" } });
		eq("§5 卡片按回执里的 id 存上了蒙版", savedCard.json?.cardId, "call-t2-tool-cardA");

		/* 换条目 + 不带 mask：这就是 m00511 当时报「缺少 mask」的那一发。 */
		const prevB = await inpaint.execute({ image: imgMain, workflow: "mem-qwen-broken", preview: true }, { agent: { session: { id: "t2mem-sessA" } }, callId: "call-t2-tool-cardB" });
		ok("§5 换条目不带 mask ⇒ 捡回刚才那份（不再「缺少 mask」）", prevB?.preview?.mask?.path === savedCard.json?.path, JSON.stringify(prevB?.preview?.mask)?.slice(0, 220));
		eq("§5 回执写明来源预览表 id", prevB?.maskSource?.cardId, "call-t2-tool-cardA");
		eq("§5 回执写明捡回方式（同会话同图最近那份）", prevB?.maskSource?.via, "session-scan");
		has("§5 notes 里直接写着那份的绝对路径", allNotes(prevB?.notes), savedCard.json?.path);
		has("§5 notes 说出「跟本次条目不是同一个」（换条目不错位这件事）", allNotes(prevB?.notes), "跟本次条目不是同一个");
		ok("§5 回执带本会话这张图上的候选清单（要换一份就点名）", Array.isArray(prevB?.maskCandidates), JSON.stringify(prevB?.maskCandidates)?.slice(0, 200));

		/* 显式点名预览表 id：第三张卡交回第一张卡的 id。 */
		const prevC = await inpaint.execute({ image: imgMain, workflow: "mem-qwen-broken", preview: true, mask_from_card: "call-t2-tool-cardA" }, { agent: { session: { id: "t2mem-sessA" } }, callId: "call-t2-tool-cardC" });
		eq("§5 mask_from_card 按那张卡 1:1 命中", prevC?.preview?.mask?.path, savedCard.json?.path);
		eq("§5 命中方式标成 card", prevC?.maskSource?.via, "card");
		has("§5 别名 preview_card_id 同义", allNotes((await inpaint.execute({ image: imgMain, workflow: "mem-qwen-broken", preview: true, preview_card_id: "call-t2-tool-cardA" }, execA))?.notes), savedCard.json?.path);

		/* 点名不存在 / 太短：都点名可用清单，绝不静默换一份。 */
		const prevD = await inpaint.execute({ image: imgMain, workflow: "mem-qwen-broken", preview: true, mask_from_card: "card-not-exist-at-all" }, { agent: { session: { id: "t2mem-sessA" } }, callId: "call-t2-tool-cardD" });
		has("§5 点错了 id ⇒ 点名「找不到」并把本会话的卡清单端出来（模型零成本改对）", allNotes(prevD?.notes), "在这个会话的蒙版库里找不到");
		has("§5 那份清单把可交回的 id 一行行列出", allNotes(prevD?.notes), "mask_from_card: call-t2-tool-cardA");
		const prevE = await inpaint.execute({ image: imgMain, workflow: "mem-qwen-broken", preview: true, mask_from_card: "1" }, { agent: { session: { id: "t2mem-sessA" } }, callId: "call-t2-tool-cardE" });
		has("§5 太短的 id ⇒ 说形状不对，不猜", allNotes(prevE?.notes), "预览表 id 形状不对");

		/* 不同原图 / 不同会话：都不自动命中（R4 + 「不同原图绝不命中」）。 */
		const prevOther = await inpaint.execute({ image: imgOther, workflow: "mem-h3-home", preview: true }, { agent: { session: { id: "t2mem-sessA" } }, callId: "call-t2-tool-cardF" });
		ok("§5 别的原图不自动命中这张图上画的蒙版", prevOther?.preview?.mask?.path === undefined || prevOther?.preview?.mask?.path === null, JSON.stringify(prevOther?.preview?.mask)?.slice(0, 200));
		const execB = { agent: { session: { id: "t2mem-sessB" } }, callId: "call-t2-tool-cardB-sessB" };
		const prevSessB = await inpaint.execute({ image: imgMain, workflow: "mem-h3-home", preview: true }, execB);
		ok("§5 另一个会话同条目同图 ⇒ 不自动命中（0.9.11 R4）", prevSessB?.preview?.mask?.path === undefined || prevSessB?.preview?.mask?.path === null, JSON.stringify(prevSessB?.preview?.mask)?.slice(0, 200));
		has("§5 但把那份旧蒙版点名了（含绝对路径，可显式交回 mask）", allNotes(prevSessB?.notes), savedCard.json?.path);

		/* 显式 mask 路径最高优先：mask 与 mask_from_card 同时交 ⇒ 用 mask，并说出来。 */
		const explicitPath = join(projDir, "explicit-mask.png");
		writeFileSync(explicitPath, makePng(12, 8, whiteBlock(12, 8)));
		const prevF = await inpaint.execute({ image: imgMain, workflow: "mem-h3-home", preview: true, mask: explicitPath, mask_from_card: "call-t2-tool-cardA" }, execA);
		eq("§5 显式 mask 绝对路径优先于预览表 id", prevF?.preview?.mask?.path, explicitPath);
		has("§5 那次把「用的是显式 mask 路径」说清楚（来源写进 notes）", allNotes(prevF?.notes), "显式 mask 路径");
		has("§5 那次的 notes 直接写着那份的绝对路径", allNotes(prevF?.notes), explicitPath);
		eq("§5 显式那一发的来源标成 explicit", prevF?.maskSource?.via, "explicit");

		/* 提交那一路【没有】蒙版时：蒙版必填这条硬错没松，但两种情形分开钉 ——
		   ① 这个会话确实一份都没有 ⇒ 只教蒙版编辑器那条最快的路（没有可点名的东西，就不该凭空端清单）；
		   ② 同会话在【别的图/别的条目】上存过蒙版 ⇒ 硬错里当场点名那些预览表（id + 绝对路径），模型省掉 glob。 */
		const runMissing = async (sessionId, callId, imagePath) => {
			try {
				await inpaint.execute({ image: imagePath, workflow: "mem-h3-home", prompt: "remove the plant" }, { agent: { session: { id: sessionId } }, callId });
				return null;
			} catch (error) {
				return error;
			}
		};
		const emptyErr = await runMissing("t2mem-sessEMPTY", "call-t2-tool-empty", join(projDir, "brand-new-image.png"));
		has("§5 会话里一份蒙版都没有 ⇒ 提交仍硬拦「缺少 mask」（绝不无蒙版提交）", String(emptyErr?.message ?? ""), "缺少 mask");
		has("§5 那条硬错照样教 preview:true 的蒙版编辑器", String(emptyErr?.message ?? ""), "preview:true");
		const otherImageErr = await runMissing("t2mem-sessA", "call-t2-tool-otherimg", join(projDir, "brand-new-image.png"));
		has("§5 同会话别处存过蒙版 ⇒ 硬错里点名「预览表 id」这条路", String(otherImageErr?.message ?? ""), "mask_from_card: call-t2-tool-cardA");
		has("§5 点名那行把可复用的绝对路径写全", String(otherImageErr?.message ?? ""), savedCard.json?.path);
		ok("§5 但绝不会顺手把别的图那份顶上（硬错还是硬错）", String(otherImageErr?.message ?? "").includes("缺少 mask"), String(otherImageErr?.message ?? "").slice(0, 200));

		/* 提交那一路【有】蒙版时：闸门放行（跑到提交阶段才失败，说明不是卡在 mask 上）。
		   副本包的 settings.json 已把 baseUrl 钉到 127.0.0.1:1（立刻 ECONNREFUSED）⇒ 不碰真机靶机。 */
		ok("§5 副本包的地址确实钉在拒连端口（这条测试不会提交到真 ComfyUI）", readFileSync(join(bundle, "settings.json"), "utf8").includes("127.0.0.1:1"), "");
		let ranErr = null;
		const ran = inpaint.execute({ image: imgMain, workflow: "mem-qwen-broken", prompt: "remove the lamp" }, { agent: { session: { id: "t2mem-sessA" } }, callId: "call-t2-tool-run" });
		try {
			await Promise.race([ran, new Promise((_, rejectTimer) => setTimeout(() => rejectTimer(new Error("T2MEM_TIMEOUT_WATCHDOG")), 20000))]);
		} catch (error) {
			ranErr = error;
		}
		notHas("§5 提交带了库里那份蒙版 ⇒ 不再是「缺少 mask」", String(ranErr?.message ?? ""), "缺少 mask");
		ok("§5 提交确实往前走了（失败点在连接那一段或超时尾窗，不是蒙版闸门）", ranErr instanceof Error, String(ranErr));

		/* 拿不到 callId 的宿主（老宿主/测试桩）⇒ 现铸一枚，且一次 preview 一枚，不会把两张卡并成一张。 */
		const prevNoCallId1 = await inpaint.execute({ image: imgMain, workflow: "mem-h3-home", preview: true }, { agent: { session: { id: "t2mem-sessNOCALL" } } });
		const prevNoCallId2 = await inpaint.execute({ image: imgMain, workflow: "mem-h3-home", preview: true }, { agent: { session: { id: "t2mem-sessNOCALL" } } });
		has("§5 没有 callId 时也铸得出预览表 id（pc- 前缀）", String(prevNoCallId1?.cardId ?? ""), "pc-");
		ok("§5 同会话同图连开两张预览表 ⇒ 两枚 id（按调用铸，不按会话+图派生）", prevNoCallId1?.cardId !== prevNoCallId2?.cardId, `${prevNoCallId1?.cardId} | ${prevNoCallId2?.cardId}`);
		eq("§5 现铸的 id 形状过得了归一（能原样交回 mask_from_card）", inpaintCardIdOf(prevNoCallId1?.cardId), prevNoCallId1?.cardId);

		const countsAfter = (() => {
			const out = {};
			for (const name of ["tmp", "sessions", "preview"]) {
				const dir = join(REPO, name);
				if (!existsSync(dir)) {
					out[name] = -1;
					continue;
				}
				let n = 0;
				const walk = (d) => {
					for (const e of readdirSync(d, { withFileTypes: true })) {
						if (e.isDirectory()) walk(join(d, e.name));
						else n += 1;
					}
				};
				walk(dir);
				out[name] = n;
			}
			return out;
		})();
		eq("§5 本测试没扫到仓库三根（真机产物一位不少，副本包落在 .t2mem-scratch）", JSON.stringify(countsAfter), JSON.stringify(countsBefore));
	}
	console.log("=== 6. 库里那份「看不见」的名字不再是要害：回执端全路径 ===");
	{
		/* 真机那次模型 glob 失败，是因为库文件名里连 "mask" 字样都没有。修法不是教模型猜名字，
		   而是把绝对路径与预览表 id 直接端出来 —— 这一节钉「零成本」这件事本身。 */
		const dir = mkTemp("libC");
		const card = "call-t2-zero-cost";
		const w = await writeInpaintMask({ storeDir: dir, entryName: "mem-h3-home", imagePath: imgMain, pngBase64: maskPng.toString("base64"), sessionId: "sessA", cardId: card });
		const base = w.path.split(/[\\/]/).pop();
		ok("§6 库文件名里确实没有 " + '"mask" 字样（模型 glob 失败的那个事实仍在，只是不再需要 glob）', !/mask/i.test(base), base);
		has("§6 但预览表 id 就写在文件名里（人翻目录也认得出哪张卡）", base, card);
		const scan = await findSessionInpaintMasksForImage({ storeDir: dir, imagePath: imgMain, sessionId: "sessA" });
		const lines = inpaintMaskCandidateLines(scan, { width: 12, height: 8 });
		has("§6 候选行里有预览表 id", lines.join("\n"), card);
		has("§6 候选行里有绝对路径", lines.join("\n"), w.path);
		has("§6 候选行里有尺寸核对（与原图一致）", lines.join("\n"), "与原图一致");
		const mismatch = inpaintMaskCandidateLines(scan, { width: 999, height: 999 });
		has("§6 尺寸不一致时点名「strict 会拦」", mismatch.join("\n"), "strict 会拦");
	}
} catch (error) {
	failures.push(`THROW: ${error?.stack ?? error}`);
	console.error(error);
} finally {
	for (const dir of temps) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			/* 临时目录删不掉不影响结论 */
		}
	}
}

if (failures.length > 0) {
	console.error(`\n${failures.length} FAILED / ${assertions} assertions`);
	for (const line of failures.slice(0, 40)) console.error(line);
	process.exit(1);
}
console.log(`\nALL PASS — verify-1.0.2-fix-mask-memory: ${assertions} assertions, 0 failed`);
