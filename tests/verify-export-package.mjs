#!/usr/bin/env node
/* 0.9.0 需求③ (t4 / T6): the export package — a real zip.
 *
 * Three things are verified here, in this order:
 *   1. lib/export-package.js on its own, as a zip implementation: a minimal round-trip through
 *      zipWrite → zipRead, a CENTRAL DIRECTORY PARSED BY HAND (signatures, offsets, names, the
 *      UTF-8 flag bit 11) so the archive is proven to be a real zip and not merely readable by
 *      its own reader, and every refusal the import path relies on (unsafe names, zip64, caps,
 *      truncation, CRC).
 *   2. The export route: `?format=zip` answers application/zip with an attachment filename, the
 *      plain GET is STILL the 0.8.6 json envelope byte for byte, and the archive carries exactly
 *      one manifest + one `workflows/<name>.json` per stored workflow + one `skills/…` file each.
 *   3. The import route: that archive goes back in, restores settings + skills + workflows with an
 *      itemized report, and refuses a tampered/oversized/traversing archive without writing.
 *
 * The route harness mirrors verify-settings-export-import.mjs except for one detail that matters:
 * `fakeRes().end(chunk)` there only records a STRING, so a Buffer body would read back as "". A zip
 * response is a Buffer, so the stub below keeps `bytes` as well.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync, inflateRawSync } from "node:zlib";

import {
	ExportPackageError,
	MAX_PACKAGE_ENTRIES,
	MAX_PACKAGE_ENTRY_BYTES,
	MAX_PACKAGE_UNPACKED_TOTAL_BYTES,
	MAX_ZIP_ENTRY_COUNT,
	PACKAGE_MANIFEST_NAME,
	classifyPackageEntry,
	crc32,
	safeZipEntryName,
	workflowEntryName,
	workflowNameOfEntry,
	zipMagicOf,
	zipRead,
	zipWrite,
} from "../lib/export-package.js";
import { createSettingsStore } from "../lib/settings.js";
import { createWorkflowStore } from "../lib/workflows.js";
import { registerSettingsRoutes } from "../lib/routes/settings.js";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ROUTE_SRC = readFileSync(join(ROOT, "lib", "routes", "settings.js"), "utf8");
const PKG_VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;

let assertions = 0;
let failed = 0;
const failures = [];
function ok(cond, what) {
	assertions += 1;
	if (!cond) {
		failed += 1;
		failures.push(what);
		console.log(`FAIL  ${what}`);
	}
}
function eq(got, want, what) {
	assertions += 1;
	if (got !== want) {
		failed += 1;
		failures.push(`${what} — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
		console.log(`FAIL  ${what} — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
	}
}
function includes(haystack, needle, what) {
	assertions += 1;
	if (typeof haystack !== "string" || !haystack.includes(needle)) {
		failed += 1;
		failures.push(`${what} — ${JSON.stringify(needle)} not in ${JSON.stringify(String(haystack).slice(0, 300))}`);
		console.log(`FAIL  ${what} — ${JSON.stringify(needle)} not found`);
	}
}
function throwsCode(fn, code, what) {
	assertions += 1;
	try {
		fn();
	} catch (error) {
		if (error instanceof ExportPackageError && error.code === code) return;
		failed += 1;
		failures.push(`${what} — threw ${error?.code ?? error?.name}: ${error?.message}`);
		console.log(`FAIL  ${what} — wrong error ${error?.code}: ${error?.message}`);
		return;
	}
	failed += 1;
	failures.push(`${what} — did not throw`);
	console.log(`FAIL  ${what} — did not throw`);
}

/* ---------------------------------------------------------------- 1. the zip module ------- */

const utf8 = (text) => Buffer.from(text, "utf8");

/* crc32 against the classic check value: "123456789" → 0xCBF43926 (IEEE 802.3 test vector). */
eq(crc32(utf8("123456789")), 0xcbf43926, "crc32 命中 IEEE 标准测试向量（\"123456789\" → 0xCBF43926）");
eq(crc32(Buffer.alloc(0)), 0, "空 buffer 的 crc32 是 0");

{
	/* A minimal round-trip: one compressible entry + one tiny entry (which the writer must store,
	   not deflate, because deflating it would grow it). */
	const big = "扩图工作流 ".repeat(200);
	const tiny = "x";
	const archive = zipWrite([
		{ name: PACKAGE_MANIFEST_NAME, data: utf8(JSON.stringify({ plugin: "dsh-comfyui" })) },
		{ name: "workflows/qwen2.1.json", data: utf8(JSON.stringify({ "5": { class_type: "X", inputs: {} } })) },
		{ name: "skills/image/扩图.md", data: utf8(big) },
		{ name: "skills/image/tiny.md", data: utf8(tiny) },
	], { date: new Date(2026, 11, 3, 18, 5, 0) });
	ok(Buffer.isBuffer(archive), "zipWrite 返回 Buffer");
	eq(archive.readUInt32LE(0), 0x04034b50, "产物以 local file header 签名开头（PK\\x03\\x04）");
	eq(zipMagicOf(archive), true, "zipMagicOf 认出自家产物");

	const back = zipRead(archive);
	eq(back.entryCount, 4, "zipRead 读出 4 个条目");
	eq(back.entries.map((entry) => entry.name).join("|"),
		`${PACKAGE_MANIFEST_NAME}|workflows/qwen2.1.json|skills/image/扩图.md|skills/image/tiny.md`,
		"条目名（含中文）按写入顺序原样读回");
	eq(back.entries.find((entry) => entry.name === "skills/image/扩图.md").data.toString("utf8"), big,
		"可压缩条目的正文无损（deflate 路径）");
	eq(back.entries.find((entry) => entry.name === "skills/image/tiny.md").data.toString("utf8"), tiny,
		"小条目正文无损（stored 路径）");
	const methods = back.entries.map((entry) => entry.method);
	ok(methods.includes(8), "至少有一个条目走了 deflate（method 8）");
	ok(methods.includes(0), "小条目走 stored（method 0），不会为了压缩把体积撑大");
	eq(back.unpackedBytes, back.entries.reduce((sum, entry) => sum + entry.bytes, 0), "unpackedBytes 等于各条目字节之和");

	/* --- central directory parsed BY HAND: proof this is a zip other tools can read, not just a
	   format our own reader happens to understand. */
	const eocdAt = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
	ok(eocdAt > 0, "手工能找到 EOCD 记录（PK\\x05\\x06）");
	eq(archive.readUInt16LE(eocdAt + 4), 0, "EOCD.diskNumber 是 0");
	eq(archive.readUInt16LE(eocdAt + 6), 0, "EOCD.centralDirectoryDisk 是 0");
	eq(archive.readUInt16LE(eocdAt + 8), 4, "EOCD.entriesOnThisDisk = 4");
	eq(archive.readUInt16LE(eocdAt + 10), 4, "EOCD.totalEntries = 4");
	const cdSize = archive.readUInt32LE(eocdAt + 12);
	const cdOffset = archive.readUInt32LE(eocdAt + 16);
	eq(archive.readUInt16LE(eocdAt + 20), 0, "EOCD.commentLength = 0");
	eq(cdOffset + cdSize, eocdAt, "central directory 正好顶到 EOCD（偏移与长度自洽）");
	eq(archive.readUInt32LE(cdOffset), 0x02014b50, "central directory 首条签名正确（PK\\x01\\x02）");

	let cursor = cdOffset;
	const handNames = [];
	for (let index = 0; index < 4; index += 1) {
		eq(archive.readUInt32LE(cursor), 0x02014b50, `中央目录第 ${index} 条签名正确`);
		const flags = archive.readUInt16LE(cursor + 8);
		eq((flags & 0x0800) !== 0, true, `第 ${index} 条置了 UTF-8 名标志位（通用标志 bit 11）`);
		const method = archive.readUInt16LE(cursor + 10);
		ok(method === 0 || method === 8, `第 ${index} 条压缩方式合法（${method}）`);
		const crc = archive.readUInt32LE(cursor + 16);
		const compressedBytes = archive.readUInt32LE(cursor + 20);
		const bytes = archive.readUInt32LE(cursor + 24);
		const nameLength = archive.readUInt16LE(cursor + 28);
		const extraLength = archive.readUInt16LE(cursor + 30);
		const commentLength = archive.readUInt16LE(cursor + 32);
		const localOffset = archive.readUInt32LE(cursor + 42);
		const name = archive.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
		handNames.push(name);
		eq(archive.readUInt32LE(localOffset), 0x04034b50, `第 ${index} 条的 local header 偏移指向 PK\\x03\\x04`);
		eq(archive.readUInt16LE(localOffset + 6) & 0x0800, 0x0800, `第 ${index} 条 local header 同样置了 UTF-8 位`);
		const localNameLength = archive.readUInt16LE(localOffset + 26);
		const localExtraLength = archive.readUInt16LE(localOffset + 28);
		eq(localNameLength, nameLength, `第 ${index} 条 local/central 的文件名等长`);
		const payload = archive.subarray(localOffset + 30 + localNameLength + localExtraLength,
			localOffset + 30 + localNameLength + localExtraLength + compressedBytes);
		eq(payload.length, compressedBytes, `第 ${index} 条数据段长度与清单一致`);
		const data = method === 8 ? inflateRawSync(payload) : Buffer.from(payload);
		eq(data.length, bytes, `第 ${index} 条解压后长度与清单声明一致`);
		eq(crc32(data), crc, `第 ${index} 条 CRC32 与清单一致（手工重算）`);
		ok(extraLength === 0 && commentLength === 0, `第 ${index} 条没有多余 extra/comment 段`);
		cursor += 46 + nameLength + extraLength + commentLength;
	}
	eq(handNames.join("|"), back.entries.map((entry) => entry.name).join("|"),
		"手工解析出的条目名与 zipRead 一致");
}

/* ---------------------------------------------------------------- 2. refusals --------------- */

eq(safeZipEntryName("workflows/x.json"), "workflows/x.json", "安全条目名原样返回");
for (const bad of ["../evil.md", "skills/../../evil.md", "/etc/passwd", "C:\\evil\\x.md", "skills\\image\\x.md", "", ".", "..", "a/../b", "a//b"]) {
	eq(safeZipEntryName(bad), null, `不安全的条目名被拒：${JSON.stringify(bad)}`);
}

/* Craft an archive by hand so an UNSAFE name can reach the reader (zipWrite refuses to produce
   one — that refusal is the point of the next block, so the reader's own rule needs its own proof). */
function rawZipStored(entries, { eocdEntries } = {}) {
	const locals = [];
	const centrals = [];
	let offset = 0;
	for (const entry of entries) {
		const nameBuf = utf8(entry.name);
		const data = Buffer.isBuffer(entry.data) ? entry.data : utf8(String(entry.data));
		const crc = crc32(data);
		const local = Buffer.alloc(30 + nameBuf.length);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6);
		local.writeUInt16LE(0, 8);
		local.writeUInt16LE(0, 10);
		local.writeUInt16LE(0, 12);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(data.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		local.writeUInt16LE(0, 28);
		nameBuf.copy(local, 30);
		const central = Buffer.alloc(46 + nameBuf.length);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0x0800, 8);
		central.writeUInt16LE(0, 10);
		central.writeUInt16LE(0, 12);
		central.writeUInt16LE(0, 14);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(entry.declaredBytes ?? data.length, 20);
		central.writeUInt32LE(entry.declaredBytes ?? data.length, 24);
		central.writeUInt16LE(nameBuf.length, 28);
		central.writeUInt16LE(0, 30);
		central.writeUInt16LE(0, 32);
		central.writeUInt32LE(0, 36);
		central.writeUInt32LE(offset, 42);
		nameBuf.copy(central, 46);
		locals.push(local, data);
		centrals.push(central);
		offset += local.length + data.length;
	}
	const cd = Buffer.concat(centrals);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(0, 4);
	eocd.writeUInt16LE(0, 6);
	eocd.writeUInt16LE(eocdEntries ?? entries.length, 8);
	eocd.writeUInt16LE(eocdEntries ?? entries.length, 10);
	eocd.writeUInt32LE(cd.length, 12);
	eocd.writeUInt32LE(offset, 16);
	eocd.writeUInt16LE(0, 20);
	return Buffer.concat([...locals, cd, eocd]);
}

throwsCode(
	() => zipWrite([{ name: "../evil.md", data: utf8("x") }]),
	"zip-name",
	"zipWrite 拒绝不安全条目名（写端第一道闸）",
);
throwsCode(
	() => zipWrite([{ name: "a.json", data: utf8("1") }, { name: "a.json", data: utf8("2") }]),
	"zip-name",
	"zipWrite 拒绝重复条目名",
);

throwsCode(
	() => zipRead(rawZipStored([{ name: "../evil.md", data: "x" }])),
	"zip-unsafe-name",
	"zipRead 拒绝中央目录里带 `..` 的条目（读端第二道闸，手工构造的包）",
);
throwsCode(
	() => zipRead(rawZipStored([{ name: "C:\\evil.md", data: "x" }])),
	"zip-unsafe-name",
	"zipRead 拒绝盘符条目",
);
throwsCode(
	() => zipRead(rawZipStored([{ name: "/etc/passwd", data: "x" }])),
	"zip-unsafe-name",
	"zipRead 拒绝绝对路径条目",
);
throwsCode(
	() => zipRead(rawZipStored([{ name: "skills/im\x00age/x.md", data: "x" }])),
	"zip-unsafe-name",
	"zipRead 拒绝含 NUL 的条目名",
);

throwsCode(() => zipRead(Buffer.alloc(0)), "zip-empty", "空包报「压缩包是空的」");
throwsCode(() => zipRead(utf8("not a zip at all")), "zip-truncated", "非 zip 体报截断/不是 zip");
throwsCode(
	() => zipRead(rawZipStored([{ name: "a.md", data: "x" }]).subarray(0, 40)),
	"zip-truncated",
	"截断的包被拒（EOCD 找不到）",
);

{
	const archive = rawZipStored([{ name: "a.md", data: "x".repeat(100) }]);
	const broken = Buffer.from(archive);
	broken[30 + 5] = 0x7a; // flip one payload byte: the CRC no longer matches
	throwsCode(() => zipRead(broken), "zip-crc", "正文被改过的条目被 CRC32 校验抓出");
}

{
	const tooMany = rawZipStored([{ name: "a.md", data: "x" }], { eocdEntries: MAX_PACKAGE_ENTRIES + 1 });
	throwsCode(() => zipRead(tooMany), "zip-too-many-entries", `条目数超过 ${MAX_PACKAGE_ENTRIES} 被拒（防条目洪泛）`);
}
{
	const huge = rawZipStored([{ name: "a.md", data: "x", declaredBytes: MAX_PACKAGE_ENTRY_BYTES + 1 }]);
	throwsCode(() => zipRead(huge), "zip-entry-too-large", "单条目声明尺寸超上限时，解压前就被拒（防 zip bomb）");
}
{
	const many = [];
	for (let index = 0; index < 7; index += 1) {
		many.push({ name: `f${index}.md`, data: "x", declaredBytes: Math.ceil(MAX_PACKAGE_UNPACKED_TOTAL_BYTES / 6) });
	}
	throwsCode(() => zipRead(rawZipStored(many)), "zip-unpacked-too-large", "解包后总量超上限时，也在解压前被拒");
}
{
	/* zip64: a locator record sitting right before the EOCD is the thing the reader must notice
	   and refuse loudly rather than mis-parse as a 32-bit archive. */
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	const locator = Buffer.alloc(20);
	locator.writeUInt32LE(0x07064b50, 0);
	throwsCode(() => zipRead(Buffer.concat([locator, eocd])), "zip64", "zip64 包给出明确「不支持」而不是乱解");
}

eq(classifyPackageEntry(PACKAGE_MANIFEST_NAME), "manifest", "主清单条目分类正确");
eq(classifyPackageEntry("workflows/x.json"), "workflow", "工作流条目分类正确");
eq(classifyPackageEntry("skills/image/x.md"), "skill", "技能条目分类正确");
eq(classifyPackageEntry("notes/todo.txt"), "unknown", "陌生条目分类为 unknown");
eq(workflowEntryName("qwen2.1"), "workflows/qwen2.1.json", "工作流条目名规则");
eq(workflowNameOfEntry("workflows/qwen2.1.json"), "qwen2.1", "从条目名取回工作流名");
eq(workflowNameOfEntry("workflows/a/b.json"), null, "带子目录的工作流条目名不认");

/* ---- 2b. the two repairs R5-F4 / R5-F5 ---- */

/* R5-F4: a package past the UInt16 entry count must be REFUSED by name, not truncated into a
   corrupt archive (EOCD stores the count in 2 bytes; >65535 needs zip64, which this module does
   not write). The guard runs before anything is deflated, so the array is the only cost. */
{
	const tooMany = [];
	for (let index = 0; index <= MAX_ZIP_ENTRY_COUNT; index += 1) {
		tooMany.push({ name: `workflows/w${index}.json`, data: utf8("{}") });
	}
	throwsCode(() => zipWrite(tooMany), "package-too-many-entries",
		`条目数 ${MAX_ZIP_ENTRY_COUNT + 1} 被明确拒绝（不是写坏 EOCD）`);
}

/* R5-F5: local header and central directory each carry crc / compressed size / unpacked size.
   A reader that trusts one and ignores the other leaves half the archive unverified, so every
   field is cross-checked — this patches the LOCAL crc to prove the check exists. */
{
	const one = rawZipStored([{ name: PACKAGE_MANIFEST_NAME, data: "{}" }]);
	eq(zipRead(one).entries.length, 1, "手造单条目包能被读出来");
	const mismatched = Buffer.from(one);
	mismatched.writeUInt32LE((crc32(utf8("{}")) ^ 0x00000001) >>> 0, 14);
	throwsCode(() => zipRead(mismatched), "zip-header-mismatch",
		"local header 与 central directory 的 crc 不一致会被抓出来");
}

/* ---------------------------------------------------------------- 3. the routes ------------ */

const quietLog = { log() {}, warn() {}, error() {} };
const bundle = mkdtempSync(join(tmpdir(), "verify-export-package-"));
const storeDir = join(bundle, "store");
const settings = createSettingsStore(bundle, { log: quietLog });
const wf = createWorkflowStore(storeDir, { log: quietLog });
let cleanupBundle = bundle;

function routesOf(settingsStore) {
	const routes = new Map();
	registerSettingsRoutes(
		{ effect: (fn) => { fn(); } },
		{ register: (route) => routes.set(`${route.kind} ${route.path}`, route) },
		{},
		settingsStore,
	);
	return routes;
}

function fakeRes() {
	const res = {
		statusCode: 200,
		headers: {},
		text: "",
		bytes: null,
		body: null,
		headersSent: false,
		writableEnded: false,
		destroyed: false,
		writeHead(status, headers = {}) {
			res.statusCode = status;
			res.headers = headers;
			res.headersSent = true;
			return res;
		},
		end(chunk) {
			if (typeof chunk === "string") {
				res.text = chunk;
				try { res.body = JSON.parse(chunk); } catch { res.body = null; }
				res.bytes = Buffer.from(chunk, "utf8");
			} else if (Buffer.isBuffer(chunk)) {
				res.bytes = Buffer.from(chunk);
				res.text = "";
				try { res.body = JSON.parse(chunk.toString("utf8")); } catch { res.body = null; }
			}
			res.writableEnded = true;
			return res;
		},
		destroy() { res.destroyed = true; },
		on() { return res; },
		once() { return res; },
	};
	return res;
}

function reqOf(method, path, body, headers = { "content-type": "application/json" }) {
	const payload = body === undefined ? Buffer.alloc(0)
		: Buffer.isBuffer(body) ? body
			: Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8");
	return {
		method,
		url: path,
		headers,
		[Symbol.asyncIterator]: async function* iterator() {
			if (payload.length > 0) yield payload;
		},
	};
}

async function call(routes, method, path, body, headers) {
	const queryAt = path.indexOf("?");
	const routePath = queryAt < 0 ? path : path.slice(0, queryAt);
	const route = routes.get(`exact ${routePath}`);
	if (route === undefined) throw new Error(`no route for exact ${routePath}`);
	const res = fakeRes();
	await route.handler(reqOf(method, path, body, headers), res);
	return res;
}

const GRAPH = { "5": { class_type: "FluxPipeline", inputs: { prompt: "{{prompt}}" } } };

function seedStore(store, prefix) {
	/* R5-F7b: bindings / defaults / skill are seeded on purpose. Without them this whole suite was
	   green while the import path silently dropped all three — the assertion set had nothing to
	   compare against. Both placeholders below are in PH_VOCAB and both graphs carry the input the
	   binding names, so the seed is exactly what a real package looks like. */
	store.save({
		name: "qwen2.1",
		kind: "image",
		graph: GRAPH,
		tags: ["扩图"],
		order: 1,
		settings: { perWorkflow: true, mp: 2 },
		bindings: [{ node: "5", input: "prompt", ph: "prompt" }],
		defaults: { steps: 25 },
	});
	store.save({
		name: `${prefix}-edit`,
		kind: "edit",
		graph: { "3": { class_type: "ImageEdit", inputs: { image: "{{image_name}}" } } },
		order: 2,
		bindings: [{ node: "3", input: "image", ph: "image_name" }],
		defaults: { denoise: 0.5 },
	});
	store.putSkillFile("skills/image/qwen2.1.md", "# 技能\n扩图提示词。\n");
	store.putSkillFile("skills/edit/repair.md", "# skill\nrepair.\n");
	store.updateMeta("qwen2.1", { skill: "skills/image/qwen2.1.md" });
	store.updateMeta(`${prefix}-edit`, { skill: "skills/edit/repair.md" });
}

seedStore(wf, "minimax");
const routes = routesOf(settings);
await call(routes, "POST", "/comfyui/settings", {
	imageMp: 1.5,
	imageCount: 2,
	baseUrl: "http://127.0.0.1:8188",
	passthroughZhImage: true,
});

/* ---- export: plain GET is STILL the 0.8.6 json envelope ---- */
{
	const got = await call(routes, "GET", "/comfyui/settings/export");
	eq(got.statusCode, 200, "旧 json 导出仍然 200");
	includes(String(got.headers["content-type"]), "application/json", "旧 json 导出的 content-type 仍是 json");
	eq(got.body?.plugin, "dsh-comfyui", "json 信封 plugin 字段不变");
	eq(got.body?.schema, 1, "json 信封 schema 不变");
	eq(got.body?.version, PKG_VERSION, "json 信封 version 取自 package.json");
	eq(got.body?.skills?.length, 2, "json 信封仍带 2 个技能");
	eq(got.body?.settings?.imageMp, 1.5, "json 信封 settings 就是面板里那份（不可导入键也照常导出）");
}
{
	const got = await call(routes, "GET", "/comfyui/settings/export?format=json");
	eq(got.statusCode, 200, "显式 ?format=json 也走 json（兼容旧调用方）");
	eq(got.body?.plugin, "dsh-comfyui", "显式 json 的信封内容相同");
}

/* ---- export: ?format=zip is the archive ---- */
let archiveBuffer = null;
{
	const got = await call(routes, "GET", "/comfyui/settings/export?format=zip");
	eq(got.statusCode, 200, "zip 导出 200");
	eq(got.headers["content-type"], "application/zip", "zip 导出 content-type 是 application/zip");
	ok(/^attachment; filename="dsh-comfyui-export-\d{8}-\d{4}\.zip"$/.test(String(got.headers["content-disposition"])),
		`Content-Disposition 是附件且文件名带时间戳（实际 ${JSON.stringify(got.headers["content-disposition"])}）`);
	ok(Buffer.isBuffer(got.bytes) && got.bytes.length > 0, "zip 导出的响应体是 Buffer");
	eq(Number(got.headers["content-length"]), got.bytes.length, "content-length 与实际字节数一致");
	archiveBuffer = got.bytes;

	const read = zipRead(archiveBuffer);
	const names = read.entries.map((entry) => entry.name);
	eq(names.filter((name) => name === PACKAGE_MANIFEST_NAME).length, 1, "包内恰好一份主清单");
	eq(names.filter((name) => classifyPackageEntry(name) === "workflow").length, 2, "两个已存工作流各有一个 API 导出文件");
	eq(names.filter((name) => classifyPackageEntry(name) === "skill").length, 2, "两个技能文件都进包");
	ok(names.includes("workflows/qwen2.1.json"), "工作流条目名是 workflows/<名字>.json");
	ok(names.includes("workflows/minimax-edit.json"), "第二个工作流条目名正确");
	ok(names.includes("skills/image/qwen2.1.md"), "技能按 store 相对路径落包（目录结构保留）");
	ok(names.includes("skills/edit/repair.md"), "技能按原相对路径进包（edit 目录保留）");
	eq(names.filter((name) => classifyPackageEntry(name) === "unknown").length, 0, "包里没有陌生条目");

	const manifest = JSON.parse(read.entries.find((entry) => entry.name === PACKAGE_MANIFEST_NAME).data.toString("utf8"));
	eq(manifest.plugin, "dsh-comfyui", "主清单仍是导出包信封（plugin）");
	eq(manifest.schema, 1, "主清单 schema 不变");
	eq(manifest.version, PKG_VERSION, "主清单 version 不变");
	ok(typeof manifest.exportedAt === "string" && !Number.isNaN(Date.parse(manifest.exportedAt)), "主清单 exportedAt 是 ISO 时间");
	eq(manifest.settings?.imageMp, 1.5, "主清单带通用设置（与面板一致）");
	eq(manifest.skills?.length, 2, "主清单仍带技能清单（path+text）");
	eq(manifest.workflows?.length, 2, "主清单新增 workflows 清单（2 条）");
	const row = manifest.workflows.find((item) => item.name === "qwen2.1");
	eq(row?.kind, "image", "工作流清单行带 kind");
	eq(row?.path, "workflows/qwen2.1.json", "工作流清单行指向包内图文件");
	eq(row?.tags?.join(","), "扩图", "工作流清单行保留 tags");
	eq(row?.settings?.mp, 2, "工作流清单行保留条目级 mp");
	eq(manifest.workflows.find((item) => item.name === "minimax-edit")?.kind, "edit", "第二个工作流清单行 kind 正确");

	const graphEntry = read.entries.find((entry) => entry.name === "workflows/qwen2.1.json");
	eq(graphEntry.data.toString("utf8"), `${JSON.stringify(GRAPH, null, 2)}\n`,
		"图文件就是 store 里那份 API 格式 json（同样的缩进与结尾换行）");
	eq(manifest.skills.find((item) => item.path === "skills/image/qwen2.1.md")?.text, "# 技能\n扩图提示词。\n",
		"主清单里的技能正文与落盘一致");
	eq(read.entries.find((entry) => entry.name === "skills/image/qwen2.1.md").data.toString("utf8"),
		"# 技能\n扩图提示词。\n", "技能条目正文与清单一致");
}

/* ---- export: Accept: application/zip also selects the archive ---- */
{
	const got = await call(routes, "GET", "/comfyui/settings/export", undefined,
		{ "content-type": "application/json", accept: "application/zip" });
	eq(got.headers["content-type"], "application/zip", "Accept: application/zip 也拿到压缩包");
	eq(zipMagicOf(got.bytes), true, "那是真的 zip");
}
{
	const got = await call(routes, "POST", "/comfyui/settings/export", { a: 1 });
	eq(got.statusCode, 405, "POST 导出仍是 405");
}
{
	const got = await call(routes, "GET", "/comfyui/settings/import");
	eq(got.statusCode, 405, "GET 导入仍是 405");
}

/* ---- import: the archive round-trips into a poisoned store ---- */
{
	const otherBundle = mkdtempSync(join(tmpdir(), "verify-export-package-import-"));
	const other = createSettingsStore(otherBundle, { log: quietLog });
	const otherWf = createWorkflowStore(join(otherBundle, "store"), { log: quietLog });
	other.applyPatch(other.parsePatch({ imageMp: 4, imageCount: 1, baseUrl: "http://placeholder:1" }));
	otherWf.putSkillFile("skills/image/stale.md", "旧的，应该还在（包没有提它就没人删它）\n");
	const otherRoutes = routesOf(other);

	const res = await call(otherRoutes, "POST", "/comfyui/settings/import", archiveBuffer);
	eq(res.statusCode, 200, "zip 导入 200");
	eq(res.body?.ok, true, "zip 导入回执 ok:true");
	eq(res.body?.written?.workflows, 2, "回执 written.workflows = 2");
	eq(res.body?.written?.skills, 2, "回执 written.skills = 2");
	eq(res.body?.package?.format, "zip", "回执点明这次是 zip 包");
	eq(res.body?.package?.skipped, 0, "没有跳过项");
	ok((res.body?.written?.settings ?? 0) >= 2, "通用设置也写回（>=2 个键）");

	eq(res.body?.report?.workflows?.length, 2, "report.workflows 两条");
	for (const row of res.body.report.workflows) eq(row.action, "written", `report.workflows ${row.name} = written`);

	const after = other.readStored();
	eq(after.imageMp, 1.5, "settings 恢复成包里的 imageMp");
	eq(after.imageCount, 2, "settings 恢复成包里的 imageCount");
	eq(after.baseUrl, "http://127.0.0.1:8188", "settings 恢复成包里的 baseUrl");

	eq(otherWf.get("qwen2.1")?.kind, "image", "工作流按 name 重建（kind 正确）");
	eq(otherWf.get("qwen2.1")?.tags?.join(","), "扩图", "重建的条目保留 tags");
	eq(JSON.stringify(otherWf.graphOf("qwen2.1")), JSON.stringify(GRAPH), "重建的图与包内 API 图一致");
	eq(otherWf.get("minimax-edit")?.kind, "edit", "第二个工作流也重建");
	eq(otherWf.readSkillFile("skills/image/qwen2.1.md")?.text, "# 技能\n扩图提示词。\n", "技能从包内文件落回 store");
	eq(otherWf.readSkillFile("skills/edit/repair.md")?.text, "# skill\nrepair.\n", "第二个技能文件也落回 store");
	eq(existsSync(join(otherBundle, "store", "skills", "image", "stale.md")), true,
		"包里没提到旧技能不会被删（导入只写不删）");

	cleanupBundle = [cleanupBundle, otherBundle];
}

/* ---- import: the same archive twice is idempotent ---- */
{
	const beforeGraph = JSON.stringify(wf.graphOf("qwen2.1"));
	const res = await call(routes, "POST", "/comfyui/settings/import", archiveBuffer);
	eq(res.statusCode, 200, "同一个包导两次仍然 200（按 name 覆盖，不产生重名）");
	eq(JSON.stringify(wf.graphOf("qwen2.1")), beforeGraph, "第二次导入不改变图内容");
	eq(wf.list().filter((meta) => meta.name === "qwen2.1").length, 1, "名字仍是唯一的");
}

/* ---- import: a tampered archive writes NOTHING ---- */
{
	const snapshot = () => wf.list().map((meta) => `${meta.name}:${meta.kind}:${meta.updatedAt}`).sort().join("|");
	const before = snapshot();
	const settingsBefore = JSON.stringify(settings.readStored());
	const broken = Buffer.from(archiveBuffer);
	/* Flip a byte in the first central-directory entry's CRC field: the header now claims a
	   different CRC than the payload actually has, so the reader must catch it (a byte inside the
	   local header's file name, by contrast, is not even consulted). */
	const eocdAt = broken.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
	const cdOffset = broken.readUInt32LE(eocdAt + 16);
	broken[cdOffset + 16] = broken[cdOffset + 16] ^ 0xff;
	const res = await call(routes, "POST", "/comfyui/settings/import", broken);
	eq(res.statusCode, 400, "被改过的压缩包 400");
	includes(res.body?.error, "导入包解不开", "被改过的压缩包给出可读中文原因");
	eq(snapshot(), before, "被拒的包没有写任何工作流");
	eq(JSON.stringify(settings.readStored()), settingsBefore, "被拒的包没有写任何设置");
}

/* ---- import: a traversing archive is refused before any write ---- */
{
	const escaped = rawZipStored([
		{ name: PACKAGE_MANIFEST_NAME, data: JSON.stringify({ plugin: "dsh-comfyui", schema: 1, skills: [] }) },
		{ name: "skills/../../escape.md", data: "pwn\n" },
	]);
	const settingsBefore = JSON.stringify(settings.readStored());
	const res = await call(routes, "POST", "/comfyui/settings/import", escaped);
	eq(res.statusCode, 400, "路径穿越的压缩包 400");
	includes(res.body?.error, "路径不安全", "穿越条目给出「路径不安全」");
	eq(existsSync(join(bundle, "escape.md")), false, "没有任何文件被写到 store 之外");
	eq(existsSync(join(bundle, "store", "escape.md")), false, "也没有被写到 store 根");
	eq(JSON.stringify(settings.readStored()), settingsBefore, "穿越包连设置都没写");
}

/* ---- import: an unknown entry is refused, not silently dropped ---- */
{
	const unknown = zipWrite([
		{ name: PACKAGE_MANIFEST_NAME, data: JSON.stringify({ plugin: "dsh-comfyui", schema: 1, skills: [] }) },
		{ name: "notes/readme.txt", data: "hello" },
	]);
	const res = await call(routes, "POST", "/comfyui/settings/import", unknown);
	eq(res.statusCode, 400, "陌生条目被拒（不是静默丢弃）");
	includes(res.body?.error, "不认识的条目", "陌生条目给出点名原因");
	includes(res.body?.error, "notes/readme.txt", "原因里带着那个条目名");
}

/* ---- import: an oversized archive body is refused with the existing wording ---- */
{
	const filler = Buffer.alloc(33 * 1024 * 1024, 0x50);
	filler.writeUInt32LE(0x04034b50, 0);
	const res = await call(routes, "POST", "/comfyui/settings/import", filler);
	eq(res.statusCode, 400, "超过包体上限的 zip 400");
	includes(res.body?.error, "body too large", "包体超限沿用既有 body too large 文案");
}

/* ---- import: manifest-only workflows are skipped, not invented ---- */
{
	const manifestOnly = JSON.parse(JSON.stringify(
		JSON.parse(zipRead(archiveBuffer).entries[0].data.toString("utf8")),
	));
	const pkg = { ...manifestOnly, skills: [] };
	delete pkg.workflows;
	const res = await call(routes, "POST", "/comfyui/settings/import", pkg);
	eq(res.statusCode, 200, "去掉 workflows 的旧式 json 包照常导入（向后兼容）");
	eq(res.body?.written?.workflows, 0, "旧式 json 包不写工作流");
}

/* ---- import: old json envelope behaviour is untouched ---- */
{
	const res = await call(routes, "POST", "/comfyui/settings/import", {
		plugin: "dsh-comfyui",
		schema: 1,
		settings: { imageCount: 4 },
		skills: [{ path: "skills/image/json-only.md", text: "# 只有 json\n" }],
	});
	eq(res.statusCode, 200, "纯 json 导入仍然 200");
	eq(res.body?.written?.settings, 1, "纯 json 导入 written.settings 语义不变");
	eq(res.body?.written?.skills, 1, "纯 json 导入 written.skills 语义不变");
	eq(res.body?.written?.workflows, 0, "纯 json 导入不碰工作流");
	eq(settings.readStored().imageCount, 4, "纯 json 导入写回了设置");
}
{
	const res = await call(routes, "POST", "/comfyui/settings/import", { nonsense: 1 });
	eq(res.statusCode, 400, "无关字段仍然 400");
	includes(res.body?.error, "至少要带 settings 或 skills", "无关字段的文案不变");
}
{
	const res = await call(routes, "POST", "/comfyui/settings/import", "{不是 json");
	eq(res.statusCode, 400, "非 JSON 体 400");
	includes(res.body?.error, "body is not valid JSON", "非 JSON 体的文案不变");
}

/* ---- K. the three keys that used to be dropped (R5-F1 / R5-F7b) ---------------------------- */

/* K1: a fresh machine gets bindings / defaults / skill back, field for field. This is the assertion
   set whose ABSENCE let the high-severity finding ship: before it, every test compared graphs and
   skill TEXT, neither of which the import path ever lost. */
{
	const freshBundle = mkdtempSync(join(tmpdir(), "verify-export-package-k1-"));
	const fresh = createSettingsStore(freshBundle, { log: quietLog });
	const freshWf = createWorkflowStore(join(freshBundle, "store"), { log: quietLog });
	const freshRoutes = routesOf(fresh);
	const res = await call(freshRoutes, "POST", "/comfyui/settings/import", archiveBuffer);
	eq(res.statusCode, 200, "K1 空库导入 200");

	/* The manifest as it left the exporting machine — the source of truth for the comparison. */
	const manifest = JSON.parse(zipRead(archiveBuffer).entries.find((entry) => entry.name === PACKAGE_MANIFEST_NAME).data.toString("utf8"));
	const sourceRow = manifest.workflows.find((item) => item.name === "qwen2.1");

	const imported = freshWf.get("qwen2.1");
	eq(JSON.stringify(imported?.bindings), JSON.stringify(sourceRow.bindings),
		"K1 导入后 bindings 与主清单逐字段一致（不是 []）");
	eq(JSON.stringify(imported?.defaults), JSON.stringify(sourceRow.defaults),
		"K1 导入后 defaults 与主清单逐字段一致（不是 {}）");
	eq(imported?.skill, "skills/image/qwen2.1.md", "K1 导入后 skill 绑定恢复（manifest row.skill）");
	ok(freshWf.getSkill("qwen2.1") !== null, "K1 getSkill(name) 能读到技能正文（技能不是孤儿文件）");
	eq(freshWf.getSkill("qwen2.1")?.text, "# 技能\n扩图提示词。\n", "K1 技能正文与包内一致");

	const second = manifest.workflows.find((item) => item.name === "minimax-edit");
	eq(JSON.stringify(freshWf.get("minimax-edit")?.bindings), JSON.stringify(second.bindings),
		"K1 第二个工作流的 bindings 也逐字段一致");
	eq(JSON.stringify(freshWf.get("minimax-edit")?.defaults), JSON.stringify(second.defaults),
		"K1 第二个工作流的 defaults 也逐字段一致");
	eq(freshWf.get("minimax-edit")?.skill, "skills/edit/repair.md", "K1 第二个工作流的 skill 绑定也恢复");

	for (const row of res.body?.report?.workflows ?? []) {
		eq(row.bindingsFrom, "package", `K1 report 行 ${row.name} 标明 bindings 来自包内`);
		eq(row.defaultsFrom, "package", `K1 report 行 ${row.name} 标明 defaults 来自包内`);
	}
	cleanupBundle = [].concat(cleanupBundle, freshBundle);
}

/* K2: a same-named local entry is rebuilt from the package — the package's values WIN, and the local
   ones are not merged in. This pins the chosen overwrite semantics so a later refactor cannot
   silently switch to "merge" or "keep local when the package has its own". */
{
	const overBundle = mkdtempSync(join(tmpdir(), "verify-export-package-k2-"));
	const over = createSettingsStore(overBundle, { log: quietLog });
	const overWf = createWorkflowStore(join(overBundle, "store"), { log: quietLog });
	overWf.save({
		name: "qwen2.1",
		kind: "image",
		graph: { "5": { class_type: "LocalOnly", inputs: { prompt: "{{negative}}" } } },
		bindings: [{ node: "5", input: "prompt", ph: "negative" }],
		defaults: { steps: 99 },
	});
	overWf.save({ name: "local-only", kind: "video", graph: { "7": { class_type: "Kept", inputs: { text: "x" } } } });
	const overRoutes = routesOf(over);

	const res = await call(overRoutes, "POST", "/comfyui/settings/import", archiveBuffer);
	eq(res.statusCode, 200, "K2 同名覆盖导入 200");
	eq(JSON.stringify(overWf.get("qwen2.1")?.bindings), JSON.stringify([{ node: "5", input: "prompt", ph: "prompt" }]),
		"K2 同名条目被包内版本重建：bindings 换成包里的（ph=prompt）");
	eq(JSON.stringify(overWf.get("qwen2.1")?.defaults), JSON.stringify({ steps: 25 }),
		"K2 同名条目的 defaults 换成包里的（steps=25，不是本机的 99）");
	eq(overWf.get("qwen2.1")?.skill, "skills/image/qwen2.1.md", "K2 同名条目的 skill 绑定指向包内技能");
	eq(JSON.stringify(overWf.graphOf("qwen2.1")), JSON.stringify(GRAPH), "K2 同名条目的图也换成包里的");
	ok(overWf.get("local-only") !== null, "K2 包里没有的本机条目原样保留");
	cleanupBundle = [].concat(cleanupBundle, overBundle);
}

/* K3: a manifest row WITHOUT bindings/defaults keeps the local ones. This is the other half of the
   overwrite rule (a field the package does not carry keeps the machine's value) and the case that
   used to blank a same-named entry, because store.save's parameter defaults are [] / {}. */
{
	const keepBundle = mkdtempSync(join(tmpdir(), "verify-export-package-k3-"));
	const keep = createSettingsStore(keepBundle, { log: quietLog });
	const keepWf = createWorkflowStore(join(keepBundle, "store"), { log: quietLog });
	keepWf.save({
		name: "qwen2.1",
		kind: "image",
		graph: GRAPH,
		bindings: [{ node: "5", input: "prompt", ph: "negative" }],
		defaults: { steps: 7 },
	});
	const keepRoutes = routesOf(keep);

	const sparse = zipWrite([
		{
			name: PACKAGE_MANIFEST_NAME,
			/* deliberately NO bindings / defaults / skill on the row */
			data: JSON.stringify({ plugin: "dsh-comfyui", schema: 1, workflows: [{ name: "qwen2.1", kind: "image", path: "workflows/qwen2.1.json" }] }),
		},
		{ name: "workflows/qwen2.1.json", data: `${JSON.stringify(GRAPH, null, 2)}\n` },
	]);
	const res = await call(keepRoutes, "POST", "/comfyui/settings/import", sparse);
	eq(res.statusCode, 200, "K3 包内不带 bindings/defaults 也能导入");
	eq(JSON.stringify(keepWf.get("qwen2.1")?.bindings), JSON.stringify([{ node: "5", input: "prompt", ph: "negative" }]),
		"K3 包内没带 bindings ⇒ 本机那一份保留（没被清成 []）");
	eq(JSON.stringify(keepWf.get("qwen2.1")?.defaults), JSON.stringify({ steps: 7 }),
		"K3 包内没带 defaults ⇒ 本机那一份保留（没被清成 {}）");
	const row = (res.body?.report?.workflows ?? []).find((item) => item.name === "qwen2.1");
	eq(row?.bindingsFrom, "local", "K3 report 行标明 bindings 来自本机");
	eq(row?.defaultsFrom, "local", "K3 report 行标明 defaults 来自本机");
	cleanupBundle = [].concat(cleanupBundle, keepBundle);
}

/* K4: bad bindings are a REJECTED row ⇒ whole package 400, zero writes — and the message names the
   workflow, the offending binding and the validator's own wording (Chinese lead + English tail). */
{
	const badBundle = mkdtempSync(join(tmpdir(), "verify-export-package-k4-"));
	const bad = createSettingsStore(badBundle, { log: quietLog });
	const badWf = createWorkflowStore(join(badBundle, "store"), { log: quietLog });
	const badRoutes = routesOf(bad);
	const badZip = zipWrite([
		{
			name: PACKAGE_MANIFEST_NAME,
			data: JSON.stringify({
				plugin: "dsh-comfyui",
				schema: 1,
				workflows: [{
					name: "bad-graph",
					kind: "edit",
					path: "workflows/bad-graph.json",
					bindings: [{ node: "9", input: "prompt", ph: "prompt" }],
				}],
			}),
		},
		{ name: "workflows/bad-graph.json", data: `${JSON.stringify(GRAPH, null, 2)}\n` },
	]);
	const res = await call(badRoutes, "POST", "/comfyui/settings/import", badZip);
	eq(res.statusCode, 400, "K4 坏 bindings ⇒ 整包 400");
	includes(res.body?.error, "未写入任何内容", "K4 400 说明什么都没写");
	const row = (res.body?.report?.workflows ?? []).find((item) => item.name === "bad-graph");
	eq(row?.action, "rejected", "K4 report 行是 rejected（不是 skipped，也不是 500）");
	includes(row?.reason, "bad-graph", "K4 中文原因点名那个工作流");
	includes(row?.reason, "bindings", "K4 原因点名 bindings");
	includes(row?.reason, "not in the graph", "K4 复用了面板校验器的英文原文作细节尾巴");
	eq(badWf.get("bad-graph"), null, "K4 被拒的包没有写工作流");

	/* The ph-usability half (t21): a valid PH_RE name that is neither in the vocabulary nor present as
	   `{{ph}}` in the imported graph is DROPPED as its own skipped row — the workflow still lands with
	   its other bindings. One unbound placeholder must not make a backup unrestorable. */
	const typoZip = zipWrite([
		{
			name: PACKAGE_MANIFEST_NAME,
			data: JSON.stringify({
				plugin: "dsh-comfyui",
				schema: 1,
				workflows: [{
					name: "typo-ph",
					kind: "image",
					path: "workflows/typo-ph.json",
					bindings: [
						{ node: "5", input: "prompt", ph: "prompt" },
						{ node: "5", input: "prompt", ph: "promt" },
					],
				}],
			}),
		},
		{ name: "workflows/typo-ph.json", data: `${JSON.stringify(GRAPH, null, 2)}\n` },
	]);
	const typo = await call(badRoutes, "POST", "/comfyui/settings/import", typoZip);
	eq(typo.statusCode, 200, "K4 词表外且图里也没有的 ph ⇒ 只丢那条绑定，不整包 400");
	eq(typo.body?.written?.workflows, 1, "K4 该工作流仍然写入");
	const wrote = badWf.get("typo-ph");
	eq(wrote?.bindings?.length, 1, "K4 只有可用的那条绑定写进去了");
	eq(wrote?.bindings?.[0]?.ph, "prompt", "K4 留下的是词表内/图内那条");
	const typoRow = (typo.body?.report?.workflows ?? []).find((item) => item.name === "typo-ph" && item.action === "skipped");
	includes(typoRow?.reason, "promt", "K4 跳过行点名那个拼错的占位符");
	includes(typoRow?.reason, "既不在占位符词表里", "K4 跳过行说明它既不在词表里");
	eq(typo.body?.package?.skipped, 1, "K4 被丢掉的绑定计入 package.skipped");

	/* A bad defaults value (nested object) is refused the same way. */
	const defaultsZip = zipWrite([
		{
			name: PACKAGE_MANIFEST_NAME,
			data: JSON.stringify({
				plugin: "dsh-comfyui",
				schema: 1,
				workflows: [{
					name: "nested-defaults",
					kind: "image",
					path: "workflows/nested-defaults.json",
					defaults: { steps: { too: "deep" } },
				}],
			}),
		},
		{ name: "workflows/nested-defaults.json", data: `${JSON.stringify(GRAPH, null, 2)}\n` },
	]);
	const nested = await call(badRoutes, "POST", "/comfyui/settings/import", defaultsZip);
	eq(nested.statusCode, 400, "K4 嵌套 defaults ⇒ 整包 400");
	includes((nested.body?.report?.workflows ?? [])[0]?.reason, "不是标量", "K4 嵌套 defaults 给出可读中文原因");
	cleanupBundle = [].concat(cleanupBundle, badBundle);
}

/* K5: an archive entry the unpacker cannot place (`workflows/sub/deep.json`) is VISIBLE in the
   receipt and counted in package.skipped — it used to vanish between unpack and report, so a 200
   silently ignored part of the package (R5-F2). */
{
	const skippedZip = zipWrite([
		{ name: PACKAGE_MANIFEST_NAME, data: JSON.stringify({ plugin: "dsh-comfyui", schema: 1, workflows: [] }) },
		{ name: "workflows/sub/deep.json", data: "{}" },
	]);
	const res = await call(routes, "POST", "/comfyui/settings/import", skippedZip);
	eq(res.statusCode, 200, "K5 无法归位的条目是 skipped，不阻断开整包");
	eq(res.body?.package?.skipped, 1, "K5 package.skipped 计数 1");
	const row = (res.body?.report?.workflows ?? []).find((item) => item.entry === "workflows/sub/deep.json");
	eq(row?.action, "skipped", "K5 回执里有一行 skipped");
	includes(row?.reason, "工作流条目名不合规", "K5 该行给出可读中文原因");
	eq(row?.name, null, "K5 这一行没有工作流名（条目名本身就不合规）");
}

/* K6: an unreadable graph file on the EXPORT side is a named skip, not a silent console.warn
   (R5-F3): metadata row kept, manifest gets exportSkipped, response gets x-dsh-export-skipped. */
{
	const skipBundle = mkdtempSync(join(tmpdir(), "verify-export-package-k6-"));
	const skipSettings = createSettingsStore(skipBundle, { log: quietLog });
	const skipWf = createWorkflowStore(join(skipBundle, "store"), { log: quietLog });
	seedStore(skipWf, "skip");
	const meta = skipWf.get("qwen2.1");
	rmSync(join(skipBundle, "store", ...String(meta.file).split("/")));
	const skipRoutes = routesOf(skipSettings);

	const got = await call(skipRoutes, "GET", "/comfyui/settings/export?format=zip");
	eq(got.statusCode, 200, "K6 缺图文件时导出仍是 200（不因一个条目整包失败）");
	eq(got.headers["x-dsh-export-skipped"], "1", "K6 响应头 x-dsh-export-skipped 点名 1 个跳过项");
	const read = zipRead(got.bytes);
	const manifest = JSON.parse(read.entries.find((entry) => entry.name === PACKAGE_MANIFEST_NAME).data.toString("utf8"));
	eq(manifest.exportSkipped?.length, 1, "K6 主清单带 exportSkipped 一条");
	eq(manifest.exportSkipped?.[0]?.name, "qwen2.1", "K6 exportSkipped 点名那个工作流");
	includes(manifest.exportSkipped?.[0]?.reason, "图文件读不出", "K6 exportSkipped 给出可读中文原因");
	ok(manifest.workflows.some((item) => item.name === "qwen2.1"), "K6 元数据行仍保留（配对导入端的 skipped 语义）");
	ok(!read.entries.some((entry) => entry.name === "workflows/qwen2.1.json"), "K6 缺的图文件没有被凭空造出来");
	cleanupBundle = [].concat(cleanupBundle, skipBundle);
}

/* K7: HEAD answers metadata only — no archive is built, no body, no content-length (R5-F7). */
{
	const head = await call(routes, "HEAD", "/comfyui/settings/export?format=zip");
	eq(head.statusCode, 200, "K7 HEAD zip 200");
	eq(head.headers["content-type"], "application/zip", "K7 HEAD 的 content-type 与 GET 一致");
	ok(/^attachment; filename="dsh-comfyui-export-\d{8}-\d{4}\.zip"$/.test(String(head.headers["content-disposition"])),
		"K7 HEAD 也带附件文件名");
	eq(head.headers["content-length"], undefined, "K7 HEAD 不承诺 content-length（没有建包）");
	eq(head.bytes, null, "K7 HEAD 没有响应体（也就没有白建整包）");
	const headJson = await call(routes, "HEAD", "/comfyui/settings/export");
	includes(String(headJson.headers["content-type"]), "application/json", "K7 HEAD json 也说清是 json");
}

/* ---- Vocab (t21): every ph name the PANEL offers must pass the import gate ----------------
   The import gate used to be `ph ∈ PH_VOCAB ∪ TTS_PARAM_AUTOBIND`, which refused
   `narrator_voice` — a name the panel's own TTS dropdown offers (client PH_VOCAB_TTS[2]) — so the
   plugin refused to read back its own export (T19-F1). The gate is now a union of the two server
   tables + narrator_voice, OR the ph appearing as `{{ph}}` in the imported graph. Both halves are
   asserted here, and the client's tables are read out of client/index.js as text (they are not
   importable from the server side) so this stays honest when the panel grows a name. */
const CLIENT_SRC = readFileSync(join(ROOT, "client", "index.js"), "utf8");
function clientVocabBlock(marker) {
	const at = CLIENT_SRC.indexOf(marker);
	if (at < 0) return new Set();
	const end = CLIENT_SRC.indexOf("];", at);
	if (end < 0) return new Set();
	return new Set([...CLIENT_SRC.slice(at, end).matchAll(/^\s*"([^"]+)",\s*$/gm)].map((match) => match[1]));
}
const clientVocab = clientVocabBlock("const PH_VOCAB = [");
const clientVocabTts = clientVocabBlock("const PH_VOCAB_TTS = [");
{
	ok(clientVocab.size >= 30, `§Vocab 从 client/index.js 读到 PH_VOCAB（${clientVocab.size} 项）`);
	ok(clientVocabTts.size >= 15, `§Vocab 从 client/index.js 读到 PH_VOCAB_TTS（${clientVocabTts.size} 项）`);
	ok(clientVocabTts.has("narrator_voice"), "§Vocab 客户端 TTS 词表里确实有 narrator_voice（这条就是 T19-F1 的反例）");
	/* The gate is exercised through the real route: one workflow carries one binding per panel
	   name, all on an input that exists in the graph, and the import must write all of them. */
	const vocabBundle = mkdtempSync(join(tmpdir(), "verify-export-package-vocab-"));
	const vocabSettings = createSettingsStore(vocabBundle, { log: quietLog });
	const vocabWf = createWorkflowStore(join(vocabBundle, "store"), { log: quietLog });
	const vocabRoutes = routesOf(vocabSettings);
	const union = [...new Set([...clientVocab, ...clientVocabTts])].sort();
	const vocabZip = zipWrite([
		{
			name: PACKAGE_MANIFEST_NAME,
			data: JSON.stringify({
				plugin: "dsh-comfyui",
				schema: 1,
				workflows: [
					{
						name: "vocab-all",
						kind: "image",
						path: "workflows/vocab-all.json",
						bindings: union.map((ph) => ({ node: "5", input: "prompt", ph })),
					},
					{
						name: "custom-ph",
						kind: "image",
						path: "workflows/custom-ph.json",
						bindings: [{ node: "5", input: "prompt", ph: "my_style" }],
					},
				],
			}),
		},
		{ name: "workflows/vocab-all.json", data: `${JSON.stringify(GRAPH, null, 2)}\n` },
		{
			name: "workflows/custom-ph.json",
			data: `${JSON.stringify({ "5": { class_type: "FluxPipeline", inputs: { prompt: "{{my_style}}" } } }, null, 2)}\n`,
		},
	]);
	const res = await call(vocabRoutes, "POST", "/comfyui/settings/import", vocabZip);
	eq(res.statusCode, 200, "§Vocab 面板词表里的每个名字都能过导入闸（含 narrator_voice），不再整包 400");
	eq(res.body?.written?.workflows, 2, "§Vocab 两个工作流都写入了");
	eq(res.body?.package?.skipped, 0, "§Vocab 没有绑定被丢弃");
	const written = vocabWf.get("vocab-all");
	eq(written?.bindings?.length, union.length, "§Vocab 每条词表绑定都落了盘（一条不少）");
	eq(new Set((written?.bindings ?? []).map((row) => row.ph)).size, union.length, "§Vocab 落的盘就是词表全集");
	ok((written?.bindings ?? []).some((row) => row.ph === "narrator_voice"), "§Vocab narrator_voice 端到端往返成功");
	const custom = vocabWf.get("custom-ph");
	eq(custom?.bindings?.[0]?.ph, "my_style", "§Vocab 图里有 {{my_style}} 的自定义名也接受（词表不是唯一判据）");
	cleanupBundle = [].concat(cleanupBundle, vocabBundle);
}

/* ---- Limit (t21, T19-F2): export and import must run the SAME entry policy ----------------
   MAX_PACKAGE_ENTRIES is the importer's policy cap. The exporter used to ignore it, so a store
   with a few thousand skills exported fine (a 200, a real zip) and then could not be imported
   back — a backup its own plugin refuses. The route now refuses to BUILD such a package (400 with
   a message naming the counts), so ±1 is asserted here: 4096 round-trips, 4097 is refused with a
   readable reason on BOTH sides. The 4096-entry store is built from one module-sized skill file
   each (per the captain's note: don't stuff 4097 graphs). */
{
	const limitBundle = mkdtempSync(join(tmpdir(), "verify-export-package-limit-"));
	const limitSettings = createSettingsStore(limitBundle, { log: quietLog });
	const limitWf = createWorkflowStore(join(limitBundle, "store"), { log: quietLog });
	const skillDir = join(limitBundle, "store", "skills", "image");
	mkdirSync(skillDir, { recursive: true });
	const skillCount = MAX_PACKAGE_ENTRIES - 2; // + 1 workflow + 1 manifest = 4096
	for (let index = 0; index < skillCount; index += 1) {
		writeFileSync(join(skillDir, `s${String(index).padStart(4, "0")}.md`), "#\n", "utf8");
	}
	limitWf.save({ name: "limit-wf", kind: "image", graph: GRAPH });
	const limitRoutes = routesOf(limitSettings);
	const atLimit = await call(limitRoutes, "GET", "/comfyui/settings/export?format=zip");
	eq(atLimit.statusCode, 200, `§Limit 正好 ${MAX_PACKAGE_ENTRIES} 个条目仍能导出`);
	eq(atLimit.headers["x-dsh-export-entries"], `${MAX_PACKAGE_ENTRIES}/${MAX_PACKAGE_ENTRIES}`,
		"§Limit 响应头点名条目数与上限");
	eq(zipRead(atLimit.bytes).entryCount, MAX_PACKAGE_ENTRIES, "§Limit 导出的包条目数就是 4096");

	const importBundle = mkdtempSync(join(tmpdir(), "verify-export-package-limit-in-"));
	const importSettings = createSettingsStore(importBundle, { log: quietLog });
	const importRoutes = routesOf(importSettings);
	const back = await call(importRoutes, "POST", "/comfyui/settings/import", atLimit.bytes);
	eq(back.statusCode, 200, "§Limit 4096 条的包能原样导回来（导出/导入同一上限）");
	eq(back.body?.package?.entries, MAX_PACKAGE_ENTRIES, "§Limit 回执点名解出来的条目数");
	eq(back.body?.written?.skills, skillCount, "§Limit 技能全部落盘");
	eq(back.body?.written?.workflows, 1, "§Limit 工作流也落盘");

	writeFileSync(join(skillDir, "one-too-many.md"), "#\n", "utf8");
	const over = await call(limitRoutes, "GET", "/comfyui/settings/export?format=zip");
	eq(over.statusCode, 400, "§Limit 4097 个条目在导出侧就被拒绝（不产出一份导不回来的备份）");
	includes(over.body?.error, "超过导入上限", "§Limit 400 点名它超过的是导入上限");
	includes(over.body?.error, "4096", "§Limit 400 点名上限数值");
	includes(over.body?.error, "请在设置页删掉", "§Limit 400 给出可执行动作");
	eq(over.headers["x-dsh-export-entries"], undefined, "§Limit 被拒绝时不发条目数头（没建包）");
	includes(String(over.headers["content-type"]), "application/json", "§Limit 被拒绝时响应是 json 信封，不是 zip");
	eq(over.body?.ok, undefined, "§Limit 被拒绝时响应体是 {error} 信封，不是包回执");
	cleanupBundle = [].concat(cleanupBundle, limitBundle, importBundle);
}
{
	/* The import side of the same policy, without touching the disk: a hand-built 4097-entry
	   archive must fail with a message that says what to do (T19-F2 wording). */
	const overEntries = [{ name: PACKAGE_MANIFEST_NAME, data: JSON.stringify({ plugin: "dsh-comfyui", schema: 1 }) }];
	for (let index = 0; index < MAX_PACKAGE_ENTRIES; index += 1) {
		overEntries.push({ name: `skills/image/b${index}.md`, data: "#" });
	}
	const res = await call(routes, "POST", "/comfyui/settings/import", zipWrite(overEntries));
	eq(res.statusCode, 400, "§Limit 4097 条的包在导入侧被拒绝");
	includes(res.body?.error, "导入包解不开", "§Limit 导入 400 沿用可读中文前缀");
	includes(res.body?.error, `最多装 ${MAX_PACKAGE_ENTRIES}`, "§Limit 导入 400 点名上限");
	includes(res.body?.error, "技能", "§Limit 导入 400 点名最多的一类是技能");
}

/* ---- source-shape pins ---- */
eq((ROUTE_SRC.match(/guardedRegister\(webServer, \{/g) ?? []).length, 3,
	"路由注册数仍是 3（zip 是既有路由内的分派，没有新增注册）");
eq((ROUTE_SRC.match(/webServer\.register\(/g) ?? []).length, 0, "没有绕过 guardedRegister");
ok(ROUTE_SRC.indexOf("settings/export") < ROUTE_SRC.indexOf("`${ROUTE_BASE}/settings`,"),
	"导出路由仍注册在 /settings 之前");
ok(ROUTE_SRC.indexOf("settings/import") < ROUTE_SRC.indexOf("`${ROUTE_BASE}/settings`,"),
	"导入路由仍注册在 /settings 之前");
eq(ROUTE_SRC.includes("presetSkillBaseUrl"), false, "路由源码里没有硬编码 presetSkillBaseUrl");
ok(ROUTE_SRC.includes("nonImportableSettingReason("), "导入仍走 nonImportableSettingReason");
ok(ROUTE_SRC.includes("zipRead(") && ROUTE_SRC.includes("zipWrite("), "路由确实调用了自研 zip 读写");
ok(ROUTE_SRC.includes("readImportBody("), "导入体读的是带 zip 嗅探的 readImportBody");

/* ---------------------------------------------------------------- wrap up ------------------ */

for (const dir of [].concat(cleanupBundle)) {
	try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp cleanup only */ }
}
console.log(`verify-export-package: ${assertions - failed}/${assertions} assertions passed, ${failed} failed`);
if (failed > 0) {
	console.log(`FAILURES:\n- ${failures.join("\n- ")}`);
	process.exitCode = 1;
} else {
	console.log("ALL PASS");
}