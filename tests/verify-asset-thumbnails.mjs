/*
 * 0.8.0 需求①：交付即生成可拖副本（原图一字节不动），托盘 / 画廊 / 灯箱的 src 走副本。
 *
 * 为什么需要这份副本（docs/0.8.0-thumb-design.md §1 的证据链）：Chromium 原生拖动带进
 * DataTransfer 的正是 <img> 的 src 指向的那份字节（0.7.2 的「一次拖动两份文件」是直接实证：
 * 我们只 add 了一份 -preview 副本，宿主却收到 21 MB 原图并按 maxImageBytes 拒收），而宿主收图
 * 有三道闸门（maxImageBytes / maxImagePixels / maxImageDimension，@deepseek-ai/dsh-attachment-local）。
 * 所以副本必须【同时】过三道闸门，原图继续当交付物与 read_image 的对象。
 *
 * 这个套件钉的是九条验收：
 *   ① 只有超过宿主任一闸门才生成（§4：6 MP / 4 MB 一个字节都不许多走）；副本长边 ≤2048 且
 *      像素 ≤2e6；副本自己达到 15 MiB 就按 2048→1600→1280 降档重缩（§6 用假 ComfyUI 实测 tries）；
 *   ② 副本住在原图所在目录的兄弟 thumb/（tmp 与 sessions 各半），托盘列表一行都不出现它（§2/§7）；
 *   ③ 命名 <去扩展>.png，撞名回退 <原文件名>.png；副本名【不能】反推原图，归属只读 .origin.json（§1/§2）；
 *   ④ 资产行的 originPath / displayPath / scaled / originBytes / displayBytes / display* 形状（§7）；
 *   ⑤ GET thumb-src/<名字>.png（有副本发副本、无副本自动降级发原图、Content-Disposition、Range）
 *      与 POST thumb-build（串行、幂等、门禁）（§7）；
 *   ⑥ 未超限不生成；present 闸门仍拒 thumb/；mediaTypes 不含 image/png ⇒ 不生成（§4/§8）；
 *   ⑦ 保存即双份：原图进 sessions/<sid>/<kind>/、副本进 sessions/<sid>/thumb/，副本名跟着
 *      最终 dest 走（含 -<i> 撞名）（§7）；
 *   ⑧ save / dedupe / delete / 清扫全考虑副本：删原图连带删副本、拒单独删副本、孤儿副本回收（§2/§3/§7）；
 *   ⑨ 就是本套件本身 + 既有 54 套件全绿。
 *
 * 离线：不起 GUI、不连真 ComfyUI（链路用 127.0.0.1 上的假 ComfyUI），只在 os.tmpdir() 与插件自己
 * store 的一次性会话目录里造文件，跑完删掉。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import http from "node:http";
import zlib from "node:zlib";

import {
	PREVIEW_SUBDIR,
	SESSIONS_ROOT,
	TMP_ROOT,
	THUMB_DIR_NAME,
	THUMB_EXT,
	THUMB_SIDECAR_SUFFIX,
	THUMB_SWEEP_DEPTH,
	isThumbPath,
	readThumbMeta,
	sweepOrphanThumbs,
	thumbCandidatesFor,
	thumbDirFor,
	thumbForOrigin,
	thumbMetaPayload,
	thumbPathFor,
	thumbSidecarFor,
	validSessionId,
	walkAssetFiles,
} from "../lib/assets.js";
import { ROUTE_BASE } from "../lib/http.js";
import {
	ASSET_THUMB_BUILD_ROUTE_PATH,
	ASSET_THUMB_SRC_ROUTE_PATH,
	attachThumbFacts,
	registerAssetRoutes,
	thumbDispositionName,
} from "../lib/routes/assets.js";
import {
	THUMB_MAX_PIXELS,
	THUMB_MAX_SIDE,
	THUMB_RETRY_BYTES,
	THUMB_SIDE_LADDER,
	THUMB_SUBDIR,
	THUMB_TIMEOUT_MS,
	buildImageThumbForFile,
	createThumbBuilder,
	imageGateLimits,
	imageThumbFailNote,
	makeImageThumb,
	previewTargetSize,
	setSettingsStore,
	shouldBuildImageThumb,
	thumbPngAllowed,
} from "../lib/runtime.js";
/* 0.9.5 t21（夹具化第 8 枚，根因与另外七枚同族：套件读的是活数据）：
   lib/runtime.js 的 settingsOf() 兜底实例在 #19 之后落在【宿主数据目录】（解析序见 lib/data-dir.js），
   那台机器上只要跑过一次真插件，那里就有一份用户 settings.json，里面带的是真 ComfyUI 的 baseUrl。
   本套件的 seam（createThumbBuilder）走的正是「settings 覆盖优先、profile config 兜底」那条与真实生成同源的
   resolveBaseUrl 规则，于是它会被静默指向真服务器：本机实测 seam 的 mini-run 打到用户那份
   baseUrl（https://…:47646），thumb/ 里自然一个字节都写不出来 ⇒ 584 号断言红。
   修法是走【产品自己的注入口】：setSettingsStore 就是 apply() 注入那枚用的口，这里注入随包出厂夹具
   （tests/fixtures/0.9.5-bundled-data/settings.json，它没有 baseUrl 覆盖）⇒ 「settings 覆盖优先」这条规则
   照旧被走一遍，只是覆盖来源从用户机器换成夹具。产品码一字未改，断言只多不少。 */
import { createSettingsStore } from "../lib/settings.js";
import { FIXTURE_SETTINGS_DIR, fixtureLiveDriftNote } from "./fixtures/0.9.5-bundled-data/bundled-fixture.mjs";

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL ${assertions}: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected), `${what}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`);
const deepEq = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`);
const match = (text, re, what) => ok(typeof text === "string" && re.test(text), `${what}（对 ${JSON.stringify(text)} 没命中 ${re}）`);
const readSrc = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

/* ---------- 0. 假 webServer / req / res（手法照 verify-stream-safety.mjs 与 verify-assets-save-semantics.mjs） ---------- */
const register = (options = {}) => {
	const routes = new Map();
	registerAssetRoutes({ effect: (fn) => { fn(); } }, { register: (r) => routes.set(`${r.kind} ${r.path}`, r) }, options);
	return routes;
};

const fakeRes = () => {
	const listeners = new Map();
	return {
		statusCode: 0,
		headers: null,
		body: null,
		headersSent: false,
		writableEnded: false,
		destroyed: false,
		writeHead(status, headers) { this.statusCode = status; this.headers = headers ?? {}; this.headersSent = true; },
		end(chunk) { this.body = chunk ?? ""; this.writableEnded = true; },
		write(chunk) { this.body = `${this.body ?? ""}${chunk}`; return true; },
		destroy() { this.destroyed = true; },
		on(event, fn) { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(fn); return this; },
		emit(event, arg) { for (const fn of listeners.get(event) ?? []) fn(arg); return true; },
		get json() { return this.body === null || this.body === "" ? null : JSON.parse(String(this.body)); },
	};
};
const stubStream = () => {
	const listeners = new Map();
	return {
		destroyed: false,
		pipedTo: null,
		on(event, fn) { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(fn); return this; },
		pipe(dest) { this.pipedTo = dest; return dest; },
		destroy() { this.destroyed = true; },
		emit(event, arg) { for (const fn of listeners.get(event) ?? []) fn(arg); return true; },
	};
};

const postReq = (url, body) => ({
	method: "POST",
	url,
	headers: { "content-type": "application/json" },
	[Symbol.asyncIterator]: async function* () {
		yield Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
	},
});
const getReq = (url, headers = {}) => ({
	method: "GET",
	url,
	headers,
	[Symbol.asyncIterator]: async function* () {},
});
const call = async (routes, key, req) => {
	const res = fakeRes();
	await routes.get(key).handler(req, res);
	return res;
};

/* ---------- 1. 命名与目录算式（纯函数，零 fs）：契约②③ ---------- */
{
	eq(THUMB_DIR_NAME, "thumb", "副本目录名钉死是 thumb（walkAssetFiles 的剪枝与 isThumbPath 共用它）");
	eq(THUMB_EXT, ".png", "副本扩展名钉死 .png：ComfyUI 的 SaveImage 只写 PNG，名字撒谎（内容 png 名 jpg）正是 0.7.6 只剩文件名芯片的成因之一");
	eq(THUMB_SIDECAR_SUFFIX, ".origin.json", "归属记录后缀钉死");
	eq(THUMB_SWEEP_DEPTH, 4, "孤儿回收的扫描深度与会话树同档");

	const tmpOrigin = resolve(join("C:", "store", "tmp", "sess-1", "image", "shot.png"));
	eq(thumbDirFor(tmpOrigin), join(resolve(join("C:", "store", "tmp", "sess-1")), "thumb"), "tmp 侧：<tmp>/<sid>/image/a.png → <tmp>/<sid>/thumb/（契约②的第一个例子）");
	const sesOrigin = resolve(join("C:", "store", "sessions", "sess-1", "image", "shot.png"));
	eq(thumbDirFor(sesOrigin), join(resolve(join("C:", "store", "sessions", "sess-1")), "thumb"), "sessions 侧：<sessions>/<sid>/image/a.png → <sessions>/<sid>/thumb/（契约②的第二个例子）");
	ok(dirname(thumbDirFor(tmpOrigin)) === dirname(dirname(tmpOrigin)), "副本目录与原图目录是【兄弟】（同一个会话根下面），不嵌在原图目录里（原图旁边不许多出一个 thumb/）");
	ok(thumbDirFor(tmpOrigin) !== dirname(tmpOrigin), "副本不在原图所在目录内（否则资产行会自己撞上自己的副本）");

	eq(thumbCandidatesFor(join("C:", "store", "tmp", "s", "image", "shot.png")).length, 2, "两个候选：先 <去扩展>.png，撞了再 <原文件名>.png");
	eq(thumbCandidatesFor(join("C:", "store", "tmp", "s", "image", "shot.jpg"))[0], join(thumbDirFor(join("C:", "store", "tmp", "s", "image", "shot.jpg")), "shot.png"), "第一候选去扩展：a.jpg → a.png");
	eq(thumbCandidatesFor(join("C:", "store", "tmp", "s", "image", "shot.jpg"))[1], join(thumbDirFor(join("C:", "store", "tmp", "s", "image", "shot.jpg")), "shot.jpg.png"), "第二候选带原扩展名：a.jpg → a.jpg.png（a.jpg 与 a.png 去扩展会撞成同一个 a.png，D3 的撞名回退）");
	eq(thumbCandidatesFor(join("C:", "store", "tmp", "s", "image", "noext")).length, 1, "无扩展名的原图只有一个候选（去扩展与原名相同 ⇒ 不排两遍）");
	eq(thumbSidecarFor(join("C:", "store", "tmp", "s", "thumb", "shot.png")), join("C:", "store", "tmp", "s", "thumb", "shot.origin.json"), "归属记录与副本同目录同 stem，只换后缀（basename 去掉 .png 再拼 .origin.json）");

	const payload = thumbMetaPayload({ filePath: join("C:", "store", "tmp", "s", "image", "shot.png"), thumbPath: join("C:", "store", "tmp", "s", "thumb", "shot.png"), bytes: 424242, width: 2000, height: 1000, side: 2048 });
	eq(payload.thumbName, "shot.png", "归属记录里带副本名");
	eq(payload.originPath, resolve(join("C:", "store", "tmp", "s", "image", "shot.png")), "originPath 是绝对路径（回收与查找都按 resolve 比）");
	deepEq({ bytes: payload.bytes, width: payload.width, height: payload.height, side: payload.side }, { bytes: 424242, width: 2000, height: 1000, side: 2048 }, "归属记录里带字节与目标宽高（列表行的 display* 就取这几个）");
	ok(Number.isFinite(payload.createdMs) && payload.createdMs > 0, "createdMs 是有限毫秒数");
	const junk = thumbMetaPayload({ filePath: "C:\\a\\b.png", thumbPath: "C:\\a\\thumb\\b.png", bytes: Number.NaN, width: undefined, height: "abc", side: null });
	deepEq({ bytes: junk.bytes, width: junk.width, height: junk.height, side: junk.side }, { bytes: null, width: null, height: null, side: null }, "读不到的数字写 null，不写 NaN（坏 JSON 与 NaN 之后都按「这条事实不知道」处理）");

	eq(thumbPathFor(tmpOrigin, { exists: () => false }), join(thumbDirFor(tmpOrigin), "shot.png"), "第一候选没人占 ⇒ 就用它");
	const occupied = thumbPathFor(tmpOrigin, { exists: () => true });
	eq(occupied, join(thumbDirFor(tmpOrigin), "shot.png.png"), "第一候选已被占且归属记录读不出（读不出＝不能认）⇒ 退第二候选，绝不覆盖别人的副本（契约③）");
	eq(thumbPathFor(tmpOrigin, { exists: () => false }), thumbPathFor(tmpOrigin, { exists: () => false }), "同一原图重复算 ⇒ 同一个路径（幂等，不堆 -1/-2）");
	ok(isAbsoluteish(thumbDirFor("store/tmp/s/image/a.png")), "相对路径也先 resolve（副本目录必须是绝对路径）");
}
function isAbsoluteish(p) {
	return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("/");
}

/* ---------- 2. 真 store 里的归属与门禁：契约②③⑧ ---------- */
const SID = `thumbverify-${Date.now().toString(36)}`;
ok(validSessionId(SID), `测试会话 id ${SID} 是合法单段（列表与会话根都只认这种）`);
const TMP_SID = join(TMP_ROOT, SID);
const SES_SID = join(SESSIONS_ROOT, SID);
const mk = (p, bytes) => {
	mkdirSync(join(p, ".."), { recursive: true });
	writeFileSync(p, typeof bytes === "string" ? Buffer.from(bytes) : bytes);
	return p;
};
const writeSidecar = (thumbPath, meta) => mk(thumbSidecarFor(thumbPath), `${JSON.stringify(meta, null, 2)}\n`);

/* 一张只带合法 IHDR 的 PNG（readImageDimsHead 只读文件头，所以零行像素也够） */
const CRC_TABLE = (() => {
	const table = new Int32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c;
	}
	return table;
})();
function crc32(buf) {
	let c = 0 ^ -1;
	for (let i = 0; i < buf.length; i += 1) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff];
	return (c ^ -1) >>> 0;
}
function pngChunk(type, data) {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body));
	return Buffer.concat([len, body, crc]);
}
function makePng(width, height) {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", zlib.deflateSync(Buffer.alloc(0))),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

try {
	const originA = mk(join(TMP_SID, "image", "shot.png"), makePng(4000, 2000));
	const thumbA = join(TMP_SID, "thumb", "shot.png");
	mkdirSync(join(TMP_SID, "thumb"), { recursive: true });
	mk(thumbA, Buffer.alloc(2048, 7));
	writeSidecar(thumbA, thumbMetaPayload({ filePath: originA, thumbPath: thumbA, bytes: 2048, width: 2000, height: 1000, side: 2048 }));

	eq(readThumbMeta(thumbA)?.originPath, resolve(originA), "归属记录读得出 originPath（副本唯一的归属证据）");
	const originNoMeta = mk(join(TMP_SID, "image", "nometa.png"), makePng(64, 64));
	mk(join(TMP_SID, "thumb", "nometa.png"), Buffer.alloc(10, 1));
	eq(readThumbMeta(join(TMP_SID, "thumb", "nometa.png")), null, "没有归属记录的副本读不出（名字不能反推原图：契约③）");
	const originBad = mk(join(TMP_SID, "image", "bad.png"), makePng(64, 64));
	mk(join(TMP_SID, "thumb", "bad.png"), Buffer.alloc(10, 1));
	mk(thumbSidecarFor(join(TMP_SID, "thumb", "bad.png")), "{ not json");
	eq(readThumbMeta(join(TMP_SID, "thumb", "bad.png")), null, "坏 JSON 的归属记录 ⇒ null（按「这不是这张原图的副本」处理）");
	mk(thumbSidecarFor(join(TMP_SID, "thumb", "bad.png")), JSON.stringify({ bytes: 1 }));
	eq(readThumbMeta(join(TMP_SID, "thumb", "bad.png")), null, "缺 originPath 的归属记录 ⇒ null");
	const originWrong = mk(join(TMP_SID, "image", "wrong.png"), makePng(64, 64));
	mk(join(TMP_SID, "thumb", "wrong.png"), Buffer.alloc(10, 1));
	writeSidecar(join(TMP_SID, "thumb", "wrong.png"), { originPath: resolve(join(TMP_SID, "image", "shot.png")) });
	eq(thumbForOrigin(originWrong), null, "归属记录指着别的原图 ⇒ 这张没有副本（不能靠名字认领）");
	eq(thumbForOrigin(originNoMeta), null, "副本在但没有归属 ⇒ 不算这张的副本");

	const found = thumbForOrigin(originA);
	eq(found?.path, thumbA, "thumbForOrigin 找到的就是那份副本");
	eq(found?.bytes, statSync(thumbA).size, "归属查找顺带带回副本字节（列表行的 displayBytes 用它）");
	eq(found?.meta?.width, 2000, "归属记录里的目标宽跟着回来（列表行 displayWidth 的来源）");

	/* 撞名：先落地的 a.png 占了第一候选，另一张 a.jpg 只能退第二候选（契约③的实测版） */
	const originCng = mk(join(TMP_SID, "image", "conflict.png"), makePng(800, 600));
	const conflictThumb = thumbPathFor(originCng);
	eq(conflictThumb, join(TMP_SID, "thumb", "conflict.png"), "没人占时第一候选就是它");
	const originCngJpg = mk(join(TMP_SID, "image", "conflict.jpg"), makePng(800, 600));
	/* 撞名回退只在【第一候选真的在盘上、且归属记录不指回自己】时发生（thumbPathFor 的实现事实）：
	   所以下面先把 conflict.png 那份副本真的落盘，再看 .jpg 退到哪。 */
	const conflictThumbFile = mk(conflictThumb, makePng(800, 600));
	writeSidecar(conflictThumb, thumbMetaPayload({ filePath: originCng, thumbPath: conflictThumb, bytes: statSync(conflictThumbFile).size, width: 800, height: 600, side: 2048 }));
	eq(thumbPathFor(originCngJpg), join(TMP_SID, "thumb", "conflict.jpg.png"), "第一候选已被【别的原图】占 ⇒ 退 <原文件名>.png（不覆盖别人的副本）");
	eq(thumbPathFor(originCng), join(TMP_SID, "thumb", "conflict.png"), "先落地那张仍然幂等指向自己的第一候选（sidecar 指回自己）");
	const conflictJpgThumb = join(TMP_SID, "thumb", "conflict.jpg.png");
	mk(conflictJpgThumb, makePng(800, 600));
	writeSidecar(conflictJpgThumb, thumbMetaPayload({ filePath: originCngJpg, thumbPath: conflictJpgThumb, bytes: 1, width: 800, height: 600, side: 2048 }));
	eq(thumbForOrigin(originCngJpg)?.path, conflictJpgThumb, "两张同名不同扩展的原图各自认自己的副本（第二候选也认）");
	eq(thumbForOrigin(originCng)?.path, join(TMP_SID, "thumb", "conflict.png"), "第一候选那张不受第二候选影响");

	/* present 闸门的判据：thumb/ 里【一律】是副本（按目录名判，不给半截文件留后门） */
	ok(isThumbPath(thumbA), "thumb/ 里的副本是副本");
	ok(isThumbPath(thumbSidecarFor(thumbA)), "归属记录也算副本侧（present 不许拿它当交付物）");
	ok(isThumbPath(`${thumbA}.tmp`), "没换名完的临时名也算副本侧（半截文件没有 present 的后门）");
	ok(isThumbPath(join(TMP_SID, "thumb")), "thumb 目录自己也在闸门里");
	ok(!isThumbPath(originA), "原图不是副本（present 照旧能用原图路径）");
	ok(!isThumbPath(join(tmpdir(), "thumb", "x.png")), "两根 store 之外的 thumb/ 不算（isManaged 先闸）");
	ok(isThumbPath(join(SES_SID, "thumb", "x.png")), "会话侧的副本同样进闸门");

	/* 契约②：托盘列表一行都不出现 thumb/（不剪就连带 sidecar 一起进列表，行数和采集帽翻倍） */
	const walked = [...walkAssetFiles(TMP_SID)];
	ok(walked.some((p) => p === originA), "walkAssetFiles 仍收原图（剪枝没有把正常资产剪掉）");
	eq(walked.filter((p) => dirname(p) === join(TMP_SID, "thumb")).length, 0, `thumb/ 里一个文件都不进列表（实际进了 ${walked.filter((p) => dirname(p) === join(TMP_SID, "thumb")).join(", ") || "无"}）`);
	eq(walked.filter((p) => p.includes(`${join(TMP_SID, "thumb")}`)).length, 0, "列表里没有 thumb 目录下的任何路径（含 .origin.json）");

	/* 契约⑧：孤儿回收的真盘版 —— 邻居原图不存在就删（Q3 裁决） */
	const orphanOrigin = join(TMP_SID, "image", "gone.png");
	const orphanThumb = mk(join(TMP_SID, "thumb", "gone.png"), Buffer.alloc(9, 3));
	writeSidecar(orphanThumb, thumbMetaPayload({ filePath: orphanOrigin, thumbPath: orphanThumb, bytes: 9, width: 8, height: 8, side: 2048 }));
	rmSync(orphanOrigin, { force: true });
	const noSidecarThumb = mk(join(TMP_SID, "thumb", "lostandfound.png"), Buffer.alloc(9, 3));
	const halfWritten = mk(join(TMP_SID, "thumb", "half.png.tmp"), Buffer.alloc(9, 3));
	const swept = sweepOrphanThumbs(SESSIONS_ROOT);
	ok(swept.checked >= 0 && swept.scannedRoots >= 0, "sweepOrphanThumbs 回计数（不抛）");
	const sweptTmp = sweepOrphanThumbs(TMP_SID, {});
	ok(sweptTmp.scannedRoots === 1, `扫到 1 个 thumb 目录（实际 ${sweptTmp.scannedRoots}）`);
	eq(existsSync(orphanThumb), false, "邻居原图已经不在了 ⇒ 副本回收（会话侧的孤儿不会永远堆着）");
	eq(existsSync(thumbSidecarFor(orphanThumb)), false, "回收连带删归属记录");
	eq(existsSync(noSidecarThumb), false, "归属记录读不出的副本按孤儿处理（刻意不做 hash）");
	eq(existsSync(halfWritten), false, "写一半被清扫打断留下的 .tmp 也回收");
	eq(existsSync(thumbA), true, "邻居原图还在的副本【不】回收（这次扫的是 tmp 会话根，shot.png 还活着）");
	eq(existsSync(join(TMP_SID, "thumb", "conflict.jpg.png")), true, "归属正常的第二候选副本也不误删");
	ok(sweptTmp.removed >= 3 && sweptTmp.kept >= 3, `计数对得上（removed ${sweptTmp.removed} / kept ${sweptTmp.kept}）`);

	/* ---------- 3. sweepOrphanThumbs 的注入版：深度、目录形状、绝不抛 ---------- */
	{
		const calls = [];
		const fakeEntry = (name, type) => ({ name, isDirectory: () => type === "dir", isFile: () => type === "file" });
		const tree = {
			root: [fakeEntry("sess-x", "dir")],
			"root/sess-x": [fakeEntry("image", "dir"), fakeEntry("thumb", "dir")],
			"root/sess-x/thumb": [fakeEntry("a.png", "file"), fakeEntry("a.origin.json", "file"), fakeEntry("b.png", "file"), fakeEntry("c.png.tmp", "file")],
		};
		const removed = [];
		const BASE = resolve("root");
		const key = (p) => {
			const flat = String(p).replace(/\\/g, "/");
			const base = BASE.replace(/\\/g, "/");
			return flat === base ? "root" : flat.replace(base, "root");
		};
		const injected = sweepOrphanThumbs("root", {
			readdir: (dir) => {
				const k = key(String(dir));
				calls.push(k);
				if (k === "root/deep") throw new Error("EACCES");
				return tree[k] ?? [];
			},
			exists: (p) => key(String(p)) === "root/sess-x/image/a.png",
			rm: (p) => { removed.push(key(String(p))); },
			read: (p) => (key(String(p)) === "root/sess-x/thumb/a.png" ? { originPath: resolve(join("root", "sess-x", "image", "a.png")) } : null),
		});
		eq(injected.scannedRoots, 1, "注入版扫到那个 thumb 目录");
		eq(injected.kept, 1, "归属指着活着的原图 ⇒ kept，不删");
		eq(injected.removed, 2, `无归属的 b.png 与半截的 .tmp 各计一次（归属记录跟着删但不另计）：实际 ${injected.removed}`);
		ok(removed.some((p) => p.endsWith("b.origin.json")), "删副本连带删它的归属记录（不然下次扫描白读一遍）");
		ok(removed.some((p) => p.endsWith("c.png.tmp")), ".tmp 直接删（落盘顺序是 temp→sidecar→rename，半截只可能删）");
		ok(removed.some((p) => p.endsWith("b.png")), "读不出归属的副本删掉");
		eq(injected.error, null, "注入版没有异常 ⇒ error 为 null");

		const throwing = sweepOrphanThumbs(join(SESSIONS_ROOT, "definitely-not-here"), { readdir: () => { throw new Error("EPERM"); } });
		ok(throwing !== null && typeof throwing === "object", "readdir 炸也不抛回调用方（载入路径上一次清扫绝不能搞失败插件）");
		eq(throwing.scannedRoots, 0, "根读不到 ⇒ 扫 0 个目录，静默");

		const deep = sweepOrphanThumbs(join(SESSIONS_ROOT, "nope-deep"), {
			readdir: (dir) => {
				const k = key(String(dir));
				if (k.endsWith("nope-deep")) return [fakeEntry("a", "dir")];
				if (k.endsWith("/a")) return [fakeEntry("b", "dir")];
				if (k.endsWith("/b")) return [fakeEntry("c", "dir")];
				if (k.endsWith("/c")) return [fakeEntry("d", "dir")];
				if (k.endsWith("/d")) return [fakeEntry("e", "dir")];
				if (k.endsWith("/e")) return [fakeEntry("thumb", "dir")];
				return [];
			},
			exists: () => false,
			rm: () => {},
			read: () => null,
		});
		eq(deep.scannedRoots, 0, `超过 THUMB_SWEEP_DEPTH(${THUMB_SWEEP_DEPTH}) 的 thumb 目录不扫（会话树实际只到 <sid>/<kind>）`);

		let firstRootSeen = "";
		sweepOrphanThumbs(undefined, { readdir: (dir) => { if (firstRootSeen === "") firstRootSeen = String(dir); return []; } });
		eq(resolve(firstRootSeen), resolve(SESSIONS_ROOT), "缺省根就是 SESSIONS_ROOT（会话侧才需要孤儿回收，tmp 侧随整根清扫走）");
	}

	/* ---------- 4. 三闸门与生成判据：契约①⑥ + 队长裁决 J2/J4 ---------- */
	{
		const gates = imageGateLimits({ imageLimits: { maxImageBytes: 20971520, maxImagePixels: 64e6, maxImageDimension: 8192, mediaTypes: ["image/png", "image/jpeg"] } });
		eq(gates.maxImageBytes, 20971520, "字节闸门读到了");
		eq(gates.maxImagePixels, 64e6, "像素闸门读到了");
		eq(gates.maxImageDimension, 8192, "单边闸门读到了");
		deepEq(gates.mediaTypes, ["image/png", "image/jpeg"], "收图类型表跟着读数走（副本钉 PNG，就必须查这张表）");
		const empty = imageGateLimits(undefined);
		deepEq([empty.maxImageBytes, empty.maxImagePixels, empty.maxImageDimension, empty.mediaTypes], [null, null, null, []], "拿不到宿主上限 ⇒ 三个 null（调用方由此知道「判不了」，而不是当成 0 或当成通过）");
		const junky = imageGateLimits({ imageLimits: { maxImageBytes: 0, maxImagePixels: "abc", maxImageDimension: -5, mediaTypes: ["image/png", 7, null] } });
		deepEq([junky.maxImageBytes, junky.maxImagePixels, junky.maxImageDimension], [null, null, null], "非正数与非数字一律 null（不拿 0 当闸门，那等于「全都超限」）");
		deepEq(junky.mediaTypes, ["image/png"], "类型表里的非字符串剔掉");

		eq(thumbPngAllowed({ imageLimits: { mediaTypes: ["image/png", "image/jpeg"] } }), true, "表里有 image/png ⇒ 可以生成 PNG 副本");
		eq(thumbPngAllowed({ imageLimits: { mediaTypes: ["image/jpeg", "image/webp"] } }), false, "表里没有 image/png ⇒ 不生成（J4 的退路：四处回退原图、不显徽标）");
		eq(thumbPngAllowed({ imageLimits: { mediaTypes: [] } }), true, "表拿不到（空）⇒ 按允许处理，与 trySaveImageAttachment 的宽容侧一致");

		const limits = { maxImageBytes: 20971520, maxImagePixels: 64e6, maxImageDimension: 8192, mediaTypes: ["image/png"] };
		eq(shouldBuildImageThumb({ filePath: "C:\\s\\image\\a.png", kind: "image", byteLength: 21799865, width: 4000, height: 2000, limits }), true, "字节超 maxImageBytes ⇒ 生成（0.7.2 那张 20.8 MB 的原图就是这一档）");
		eq(shouldBuildImageThumb({ filePath: "C:\\s\\image\\a.png", kind: "image", byteLength: 4 * 1024 * 1024, width: 6000, height: 1000, limits }), false, "6 MP / 4 MB ⇒【不】生成：拖原图本来就能过三道闸门，一字节都不许多走（J2 取代 D6）");
		eq(shouldBuildImageThumb({ filePath: "C:\\s\\image\\a.png", kind: "image", byteLength: 5 * 1024 * 1024, width: 9000, height: 8000, limits }), true, "字节没超但像素超（72e6 > 64e6）⇒ 生成：任一道闸门超了就得换副本");
		eq(shouldBuildImageThumb({ filePath: "C:\\s\\image\\a.png", kind: "image", byteLength: 2 * 1024 * 1024, width: 9000, height: 100, limits }), true, "像素没超但单边超（9000 > 8192）⇒ 生成：宿主按 maxImageDimension 拒收的那一档");
		eq(shouldBuildImageThumb({ filePath: "C:\\s\\image\\a.png", kind: "image", byteLength: 2 * 1024 * 1024, width: undefined, height: undefined, limits }), false, "宽高读不到且字节不超 ⇒ 不生成（判不了就不猜）");
		eq(shouldBuildImageThumb({ filePath: "C:\\s\\image\\a.gif", kind: "image", byteLength: 30 * 1024 * 1024, width: 100, height: 100, limits }), false, "gif 一律不生成（ImageScale 会把它抽成静帧，§5 R12：宁可回退原图也不毁动画）");
		eq(shouldBuildImageThumb({ filePath: "C:\\s\\image\\a.png", kind: "image", byteLength: 30 * 1024 * 1024, width: 4000, height: 2000, limits, pngAllowed: false }), false, "PNG 不在宿主类型表里 ⇒ 不生成（J4）");
		eq(shouldBuildImageThumb({ filePath: "C:\\s\\image\\a.png", kind: "image", byteLength: 30 * 1024 * 1024, width: 4000, height: 2000, limits: null }), false, "宿主上限拿不到 ⇒ 不生成（判不了就不生成，客户端的 canvas 预缩兜底还在）");
		eq(shouldBuildImageThumb({ filePath: "C:\\s\\video\\a.png", kind: "video", byteLength: 30 * 1024 * 1024, width: 4000, height: 2000, limits }), false, "非图像类不生成");
		eq(shouldBuildImageThumb({ filePath: "C:\\s\\a.mp3", kind: "tts", byteLength: 30 * 1024 * 1024, limits }), false, "音频类不生成");
		eq(shouldBuildImageThumb({ filePath: "C:\\s\\image\\a.png", kind: "outpaint", byteLength: 21799865, width: 4000, height: 2000, limits }), true, "outpaint/edit 与 image 同族（PREVIEW_IMAGE_KINDS）");

		const note = imageThumbFailNote({ savedPath: "C:\\store\\tmp\\s\\image\\shot.png", reason: "副本窗口 15000ms 到点", tries: 2 });
		ok(note.includes("C:\\store\\tmp\\s\\image\\shot.png"), "失败行点名原图路径");
		ok(note.includes("已试 2 档"), "失败行带试过几档（一次 mini-run ≈3.75 s，用户得知道代价）");
		ok(note.includes("副本窗口 15000ms 到点"), "失败行带原因");
		ok(!imageThumbFailNote({ savedPath: "C:\\x.png", reason: "上传失败" }).includes("已试"), "没给 tries 就不写「已试」，也不写 NaN");
	}

	/* ---------- 5. 尺寸目标与阶梯：契约① ---------- */
	{
		eq(THUMB_MAX_SIDE, 2048, "副本长边目标 2048（够在托盘里看清，又远在宿主归一化之前）");
		eq(THUMB_MAX_PIXELS, 2_000_000, "副本像素预算 2 MP（离 64e6 有两个数量级余量）");
		eq(THUMB_RETRY_BYTES, 15 * 1024 * 1024, "副本自己的降档线 15 MiB（贴着 20 MiB 赌是 0.7.2 的翻车姿势）");
		deepEq([...THUMB_SIDE_LADDER], [2048, 1600, 1280], "降档阶梯 2048→1600→1280（契约①）");
		eq(THUMB_SIDE_LADDER[0], THUMB_MAX_SIDE, "阶梯第一档就是长边目标（单一出处，不会两处漂移）");
		ok(Object.isFrozen(THUMB_SIDE_LADDER), "阶梯冻结（没人能在运行时改它）");
		eq(THUMB_SUBDIR, "dsh-comfyui-thumb", "ComfyUI output/ 下的副本子目录名（那份远端副本不清理：§5 R11）");
		ok(THUMB_SUBDIR !== PREVIEW_SUBDIR, "副本与只读预览【不合并】（J3）：两套前缀、两套生命周期，preview 载入即清而副本要跨清扫活");
		ok(THUMB_TIMEOUT_MS >= 15_000, "一档 mini-run 的等待窗不小于 15 s（0.7.1 探针实测 3.75 s，留四倍余量）");
		const t1 = previewTargetSize(4000, 2000, THUMB_MAX_PIXELS, THUMB_MAX_SIDE);
		ok(Math.max(t1.width, t1.height) <= THUMB_MAX_SIDE, `副本目标长边 ≤2048（实际 ${t1.width}×${t1.height}）`);
		ok(t1.width * t1.height <= THUMB_MAX_PIXELS, `副本目标像素 ≤2e6（实际 ${t1.width * t1.height}）`);
		const t2 = previewTargetSize(9000, 100, THUMB_MAX_PIXELS, THUMB_MAX_SIDE);
		ok(Math.max(t2.width, t2.height) <= 8192, `极扁图的长边也收进 8192 以内（实际 ${t2.width}×${t2.height}）`);
		ok(t2.width >= 1 && t2.height >= 1, "窄边不会被缩成 0（ImageScale 要的是正整数）");
		const t3 = previewTargetSize(undefined, undefined, THUMB_MAX_PIXELS, THUMB_MAX_SIDE);
		eq(t3.scaled, false, "宽高读不到时标 scaled:false（退成正方图而不是猜比例）");
	}

	/* ---------- 6. 生成链路：假 ComfyUI 上的成功 / 降档 / 五种失败 ---------- */
	const state = { scenario: "ok", viewSizes: [1024], viewIndex: 0, promptBodies: [], uploadLength: 0, requests: 0, stem: "shot" };
	const server = http.createServer((req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			state.requests += 1;
			const send = (status, body, type = "application/json") => {
				const data = type === "application/json" ? Buffer.from(JSON.stringify(body)) : Buffer.from(body);
				res.writeHead(status, { "content-type": type, "content-length": String(data.length) });
				res.end(data);
			};
			if (req.method === "POST" && url.pathname === "/upload/image") {
				state.uploadLength = Buffer.concat(chunks).length;
				if (state.scenario === "upload-fail") return send(500, { error: "input dir is read-only" });
				return send(200, { name: "dsh-thumb-src.png", subfolder: "", type: "input" });
			}
			if (req.method === "POST" && url.pathname === "/prompt") {
				state.promptBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
				if (state.scenario === "prompt-400") return send(400, { error: { message: "invalid graph" } });
				return send(200, { prompt_id: "pid-thumb" });
			}
			if (req.method === "GET" && url.pathname === "/history/pid-thumb") {
				return send(200, {
					"pid-thumb": {
						status: { status_str: "success", completed: true },
						outputs: { 3: { images: [{ filename: `${state.stem}-thumb_00001_.png`, subfolder: THUMB_SUBDIR, type: "output" }] } },
					},
				});
			}
			if (req.method === "GET" && url.pathname === "/view") {
				state.viewQuery = { filename: url.searchParams.get("filename"), subfolder: url.searchParams.get("subfolder"), type: url.searchParams.get("type") };
				if (state.scenario === "view-fail") return send(500, { error: "gone" });
				const size = state.viewSizes[Math.min(state.viewIndex, state.viewSizes.length - 1)];
				state.viewIndex += 1;
				return send(200, Buffer.alloc(size, 7), "image/png");
			}
			return send(404, { error: `unexpected ${req.method} ${url.pathname}` });
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const baseUrl = `http://127.0.0.1:${server.address().port}`;

	/* seam 段的设置实例钉到夹具（见上面 import 处的说明）：finally 里还原成 null，
	   后面的路由段一块儿都不经过这枚实例。 */
	const seamSettings = createSettingsStore(FIXTURE_SETTINGS_DIR, { log: { warn: () => {}, info: () => {}, error: () => {} } });
	ok(typeof seamSettings.resolveBaseUrl === "function", "注入的是 lib/settings.js 真产的设置实例（不是手搓的假对象）");
	eq(seamSettings.resolveBaseUrl(baseUrl), baseUrl, "夹具 settings.json 里没有 baseUrl 覆盖 ⇒ resolveBaseUrl 按 profile config 兜底，seam 指的就是这台假 ComfyUI");
	/* 关键一步：把这枚夹具实例【装进产品】。0.9.5 #19 之后 lib/runtime.js 的 settingsOf() 兜底
	   走宿主数据目录，那本真机 settings.json 里有一条 baseUrl 覆盖 ⇒ createThumbBuilder 里的
	   resolveBaseUrl 会指到真机 ComfyUI，seam 这一段 45s 拿不到产物（本机实测 legs=[]、三档各 15s 到点）。
	   不装就是一次【真·失败】，装了以后这一段才走这台假 ComfyUI。 */
	setSettingsStore(seamSettings);
	for (const note of fixtureLiveDriftNote(process.cwd())) console.log(`NOTE: ${note}`);

	try {
		/* 成功：副本落在 thumb/、写 sidecar、尺寸按原图算、prefix 带副本子目录 */
		state.scenario = "ok";
		state.viewSizes = [1024];
		state.viewIndex = 0;
		state.promptBodies = [];
		const bigOrigin = mk(join(TMP_SID, "image", "bigshot.png"), makePng(4000, 2000));
		state.stem = "bigshot";
		const built = await makeImageThumb({ baseUrl, clientId: "client-thumb", savedPath: bigOrigin, intervalMs: 1 });
		eq(built.ok, true, `超限产物换出了可拖副本（结果 ${JSON.stringify(built)}）`);
		eq(built.thumbPath, join(TMP_SID, "thumb", "bigshot.png"), "副本写在原图的兄弟 thumb/ 里、名字是去扩展 + .png（契约②③）");
		eq(existsSync(built.thumbPath), true, "副本真的在盘上");
		eq(built.thumbBytes, 1024, "回执用的副本字节就是 /view 拿到的那批");
		eq(readFileSync(built.thumbPath).length, 1024, "写进去的就是 /view 的字节");
		eq(readThumbMeta(built.thumbPath)?.originPath, resolve(bigOrigin), "sidecar 写成功，归属指回原图（契约③：归属只读 sidecar）");
		eq(existsSync(`${built.thumbPath}.tmp`), false, "换名完成 ⇒ 不留 .tmp（落盘顺序 temp→sidecar→rename）");
		eq(built.tries, 1, "副本 1 KiB 远低于降档线 ⇒ 只跑一档（典型批次一次 mini-run ≈3.75 s）");
		eq(state.promptBodies.length, 1, "只提交了一次 /prompt");
		eq(state.promptBodies[0].prompt["2"].inputs.width, 2000, "ImageScale 的宽按原图宽高与 2 MP 预算算出（4000×2000 → 2000）");
		eq(state.promptBodies[0].prompt["2"].inputs.height, 1000, "高跟着等比走 → 1000");
		ok(Math.max(state.promptBodies[0].prompt["2"].inputs.width, state.promptBodies[0].prompt["2"].inputs.height) <= 2048, "送进 ImageScale 的长边不超过 2048");
		eq(state.promptBodies[0].prompt["3"].inputs.filename_prefix, `${THUMB_SUBDIR}/bigshot-thumb`, "filename_prefix 带副本自己的子目录（与 preview 的两套前缀之一，J3 不合并）");
		eq(state.viewQuery.subfolder, THUMB_SUBDIR, "取字节按 history 报的 subfolder 打 /view");
		ok(state.uploadLength > 0, "原图确实上传给了 ComfyUI");
		eq(existsSync(bigOrigin), true, "原图一字节没动、还在原地（需求：原图保留）");
		eq(built.side, 2048, "回执带这一档的长边（列表行的 display* 与徽标用它）");

		/* 降档：副本自己撞上 15 MiB 线 ⇒ 退到 1600 重缩一次 */
		state.scenario = "ok";
		state.viewSizes = [16 * 1024 * 1024, 3 * 1024 * 1024];
		state.viewIndex = 0;
		state.promptBodies = [];
		const hugeOrigin = mk(join(TMP_SID, "image", "huge.png"), makePng(4000, 2000));
		state.stem = "huge";
		const ladder = await makeImageThumb({ baseUrl, clientId: "client-thumb", savedPath: hugeOrigin, intervalMs: 1 });
		eq(ladder.ok, true, `第一档太胖、第二档合格 ⇒ 整体成功（结果 ${JSON.stringify(ladder)}）`);
		eq(ladder.tries, 2, "达到 15 MiB 降档线 ⇒ 试了两档（契约①）");
		eq(ladder.thumbBytes, 3 * 1024 * 1024, "留下的是缩过的那一份（后一档覆盖前一档，不堆两份）");
		eq(state.promptBodies.length, 2, "两档 = 两次 /prompt（一次 ≈3.75 s，代价要说清）");
		eq(state.promptBodies[0].prompt["2"].inputs.width, 2000, "第一档按 2048 长边算");
		eq(state.promptBodies[1].prompt["2"].inputs.width, 1600, "第二档退到 1600 长边（阶梯 2048→1600→1280）");
		eq(existsSync(join(TMP_SID, "thumb", "huge.png")), true, "降档后盘上只有一份同名副本（幂等覆盖）");
		eq(statSync(join(TMP_SID, "thumb", "huge.png")).size, 3 * 1024 * 1024, "盘上那份就是第二档的字节");

		/* 阶梯用尽仍超线：算成功（那份副本仍在，只是没缩到理想值）+ 说清 */
		state.viewSizes = [16 * 1024 * 1024, 16 * 1024 * 1024, 16 * 1024 * 1024];
		state.viewIndex = 0;
		state.promptBodies = [];
		const stubbornOrigin = mk(join(TMP_SID, "image", "stubborn.png"), makePng(4000, 2000));
		state.stem = "stubborn";
		const exhausted = await makeImageThumb({ baseUrl, clientId: "client-thumb", savedPath: stubbornOrigin, intervalMs: 1 });
		eq(exhausted.ok, true, "三档都超线仍回 ok:true（那份副本确实存在，只是可能过不了 20 MiB —— 徽标与失败行由上层一起给）");
		eq(exhausted.tries, 3, "阶梯走完 = 三档");
		ok(exhausted.overRetryLine === true && /降档线/.test(String(exhausted.reason)), "结果里点名「达到降档线」，上层据此补一行说明");

		/* 失败：上传炸 ⇒ 不写副本、原因点名、绝不抛 */
		state.scenario = "upload-fail";
		state.viewSizes = [1024];
		state.viewIndex = 0;
		const failOrigin = mk(join(TMP_SID, "image", "nofile.png"), makePng(4000, 2000));
		const upFail = await makeImageThumb({ baseUrl, clientId: "client-thumb", savedPath: failOrigin, intervalMs: 1 });
		eq(upFail.ok, false, "上传失败 ⇒ 降级（一次成功的生成绝不因为副本而变失败）");
		match(upFail.reason, /\/upload\/image failed \(500\)/, "失败原因点名是上传这一步");
		eq(existsSync(join(TMP_SID, "thumb", "nofile.png")), false, "失败不留半份副本");
		state.scenario = "prompt-400";
		const promptFail = await makeImageThumb({ baseUrl, clientId: "client-thumb", savedPath: failOrigin, intervalMs: 1 });
		eq(promptFail.ok, false, "/prompt 400 ⇒ 降级");
		state.scenario = "view-fail";
		const viewFail = await makeImageThumb({ baseUrl, clientId: "client-thumb", savedPath: failOrigin, intervalMs: 1 });
		eq(viewFail.ok, false, "/view 失败 ⇒ 降级");
		match(viewFail.reason, /\/view failed \(500\)/, "原因点名取字节这一步");
		state.scenario = "ok";
		const ctrl = new AbortController();
		ctrl.abort("测试取消");
		const requestsBefore = state.requests;
		const aborted = await makeImageThumb({ baseUrl, clientId: "client-thumb", savedPath: failOrigin, signal: ctrl.signal, intervalMs: 1 });
		eq(aborted.ok, false, "上层取消 ⇒ 降级，不抛（0.7.1 的 Node-24 ERR_INVALID_STATE 护栏在阶梯每一档之前都问一次）");
		eq(state.requests, requestsBefore, "已 abort 的窗口里一个请求都不发（护栏是五处而不是形状）");

		/* 懒生成入口 buildImageThumbForFile：未超限不生成 / 幂等 reused / 原图不存在 */
		const small = mk(join(TMP_SID, "image", "small.png"), makePng(64, 64));
		const within = await buildImageThumbForFile({ filePath: small, baseUrl, limits: { maxImageBytes: 20971520, maxImagePixels: 64e6, maxImageDimension: 8192, mediaTypes: ["image/png"] } });
		eq([within.ok, within.reason], [false, "within-limits"], "未超限 ⇒ 不生成且 reason=within-limits（不是错误：契约⑥/J2）");
		eq(existsSync(join(TMP_SID, "thumb", "small.png")), false, "未超限真的没生成（一字节都不许多走）");
		const requestsBeforeReused = state.requests;
		const again = await buildImageThumbForFile({ filePath: bigOrigin, baseUrl, limits: { maxImageBytes: 20971520, maxImagePixels: 64e6, maxImageDimension: 8192, mediaTypes: ["image/png"] } });
		eq(again.ok, true, "已有限额内的副本 ⇒ ok:true");
		eq(again.reused, true, "已有可用副本 ⇒ reused:true，不重跑 mini-run（幂等）");
		eq(again.displayPath, join(TMP_SID, "thumb", "bigshot.png"), "reused 也带回 displayPath（客户端据此换 src）");
		eq(state.requests, requestsBeforeReused, "reused 一次请求都没发");
		const missing = await buildImageThumbForFile({ filePath: join(TMP_SID, "image", "does-not-exist.png"), baseUrl });
		eq(missing.ok, false, "原图不存在 ⇒ 失败而不是抛");
		match(missing.reason, /原图不存在/, "原因说清是原图不在");
		const viaAttachments = await buildImageThumbForFile({ filePath: join(TMP_SID, "image", "nofile.png"), baseUrl, attachments: { imageLimits: { maxImageBytes: 10, maxImagePixels: 100, maxImageDimension: 10, mediaTypes: ["image/png"] } }, intervalMs: 1 });
		eq(viaAttachments.ok, true, "上限从 attachments 现读（懒生成与真实生成同一道闸门判据，不是第二份硬编码）");

		/* createThumbBuilder：index.js 接进资产路由的那条 seam */
		const builder = createThumbBuilder({
			ctx: { get: (name) => (name === "attachments" ? { imageLimits: { maxImageBytes: 10, maxImagePixels: 100, maxImageDimension: 10, mediaTypes: ["image/png"] } } : undefined) },
			config: { baseUrl },
			logger: { warn: () => {} },
		});
		eq(typeof builder, "function", "createThumbBuilder 回一个 (originAbs) => Promise 的 seam");
		mk(join(TMP_SID, "image", "seam.png"), makePng(4000, 2000));
		const builtVia = await builder(join(TMP_SID, "image", "seam.png"));
		ok(builtVia && typeof builtVia === "object", "seam 回的是判定对象（路由据此决定状态码）");
		eq(existsSync(join(TMP_SID, "thumb", "seam.png")), true, "seam 真的把副本写进了 thumb/（假 baseUrl 走 config.baseUrl，与真实生成同一套 resolveBaseUrl 规则）");
	} finally {
		setSettingsStore(null);
		server.close();
	}

	/* ---------- 7. 路由：注册形状 / 列表 display* / save 双份 / delete 连带 / thumb-src / thumb-build ---------- */
	const LIST = `${ROUTE_BASE}/assets`;
	const SAVE = `${ROUTE_BASE}/assets/save`;
	const DELETE = `${ROUTE_BASE}/assets/delete`;
	const SRC = `prefix ${ASSET_THUMB_SRC_ROUTE_PATH}`;
	const BUILD = `exact ${ASSET_THUMB_BUILD_ROUTE_PATH}`;
	{
		const routes = register();
		// 1.0.0 M3 添三条 ⇒ 7 变 10（列表/save/delete/raw/reveal + thumb-src/thumb-build + input 三条）。
		eq(routes.size, 10, "路由现势十条（列表/save/delete/raw/reveal + thumb-src/thumb-build + 1.0.0 的 ingest/resolve/strays）");
		ok(routes.has(SRC), "thumb-src 注册成【prefix】：URL 里要带一个真文件名段（契约⑤，Q1；宿主 match() 先 exact 再最长 prefix 命中，11-27 实测）");
		ok(routes.has(BUILD), "thumb-build 是 exact（POST 不需要文件名段）");
		eq(ASSET_THUMB_SRC_ROUTE_PATH, `${ROUTE_BASE}/assets/thumb-src`, "thumb-src 的路径就是契约里那条");
		eq(ASSET_THUMB_BUILD_ROUTE_PATH, `${ROUTE_BASE}/assets/thumb-build`, "thumb-build 的路径就是契约里那条");
		ok(ASSET_THUMB_SRC_ROUTE_PATH !== ASSET_THUMB_BUILD_ROUTE_PATH, "两条不撞（exact/prefix 表也不会互相遮）");

		/* thumbDispositionName：文件名段是【表现】，非法字符一律去掉 */
		eq(thumbDispositionName("shot.png"), "shot.png", "正常文件名原样进 Content-Disposition");
		eq(thumbDispositionName('a"b\\c/d.png'), "a_b_c_d.png", "引号、反斜杠与斜杠一律换成下划线（否则能撕开 Content-Disposition 或塞进路径）");
		eq(thumbDispositionName(""), "thumb.png", "空文件名退回 thumb.png（不给宿主一个空 filename 的芯片）");
		eq(thumbDispositionName("x".repeat(300)).length, 140, "超长文件名截到 140（宿主 UI 与 DataTransfer 都不该被一个文件名撑爆）");

		/* attachThumbFacts：契约④的加法形状 */
		const withCopy = { path: join(TMP_SID, "image", "bigshot.png"), name: "bigshot.png", kind: "image", size: 30 * 1024 * 1024, mtime: 1, width: 4000, height: 2000 };
		attachThumbFacts(withCopy);
		eq(withCopy.scaled, true, "有副本 ⇒ scaled:true（托盘徽标的判据）");
		eq(withCopy.originPath, withCopy.path, "originPath 就是原图（reveal / 另存为 / read_image 仍用它）");
		eq(withCopy.displayPath, join(TMP_SID, "thumb", "bigshot.png"), "displayPath 指向副本（四处 src 用它）");
		eq(withCopy.originBytes, 30 * 1024 * 1024, "originBytes 是原图字节（客户端 dragItemTooLarge 的判据不用改）");
		eq(withCopy.displayBytes, statSync(join(TMP_SID, "thumb", "bigshot.png")).size, "displayBytes 取副本真实字节");
		eq([withCopy.displayWidth, withCopy.displayHeight], [2000, 1000], "display* 宽高取副本的（灯箱按显示件算像素闸门）");
		eq(withCopy.width, 4000, "原有 width/height（原图）不动：别的消费方不受影响");
		const plain = { path: join(TMP_SID, "image", "small.png"), name: "small.png", kind: "image", size: 4096, mtime: 1, width: 64, height: 64 };
		attachThumbFacts(plain);
		eq(plain.scaled, false, "没副本 ⇒ scaled:false（未超限的图一字节不许多走）");
		eq(plain.displayPath, null, "没副本 ⇒ displayPath:null（客户端回退原图 src，契约④）");
		eq([plain.displayBytes, plain.displayWidth, plain.displayHeight], [4096, 64, 64], "没副本时 display* 镜像原图事实（客户端只读 display*，不用分两种情况）");
		const vid = { path: join(TMP_SID, "video", "v.mp4"), name: "v.mp4", kind: "video", size: 40 * 1024 * 1024, mtime: 1 };
		attachThumbFacts(vid);
		eq(vid.displayPath, undefined, "视频类不设 display*（gif 与视频一律不做副本：§5 R12）");
		eq(vid.scaled, undefined, "视频类连 scaled 都不设（不新增无关键，列表契约只加不改）");
	}

	/* 列表：thumb/ 一行都不出现，且改写过的会话行按【最终 path】找副本 */
	{
		const scratch = mkdtempSync(join(tmpdir(), "dsh-thumb-list-"));
		const TMP_STUB = join(scratch, "tmp");
		const SES_STUB = join(scratch, "sessions");
		const SID2 = "thumblist1";
		const tmpOrigin = mk(join(TMP_STUB, SID2, "image", "shot.png"), makePng(4000, 2000));
		const tmpThumb = mk(join(TMP_STUB, SID2, "thumb", "shot.png"), Buffer.alloc(1500, 5));
		writeSidecar(tmpThumb, thumbMetaPayload({ filePath: tmpOrigin, thumbPath: tmpThumb, bytes: 1500, width: 2000, height: 1000, side: 2048 }));
		const sesThumb = mk(join(SES_STUB, SID2, "thumb", "shot.png"), Buffer.alloc(1800, 6));
		writeSidecar(sesThumb, thumbMetaPayload({ filePath: join(SES_STUB, SID2, "image", "shot.png"), thumbPath: sesThumb, bytes: 1800, width: 2000, height: 1000, side: 2048 }));
		const sesOrigin = mk(join(SES_STUB, SID2, "image", "shot.png"), makePng(4000, 2000));
		const routes = register({ tmpRoot: TMP_STUB, sessionsRoot: SES_STUB });
		const res = await call(routes, `exact ${LIST}`, getReq(`${LIST}?sessionId=${SID2}`));
		eq(res.statusCode, 200, "列表 200");
		const items = res.json?.items ?? [];
		eq(items.length, 1, `会话里 tmp 与 sessions 各一份原图 ⇒ 合成一行（实际 ${items.length} 行：${items.map((r) => r.path).join(" | ")}）`);
		eq(items.filter((r) => String(r.path).includes(`${join(TMP_STUB, SID2, "thumb")}`) || String(r.path).includes(`${join(SES_STUB, SID2, "thumb")}`)).length, 0, "thumb/ 里的文件与归属记录一行都不进列表（契约②；不剪就行数与采集帽全部翻倍）");
		eq(items[0]?.path, sesOrigin, "那一行改写成会话侧（0.7.1 需求⑥ 的去重不变）");
		eq(items[0]?.displayPath, sesThumb, "改写过后的行按【最终 path】找副本 ⇒ 显示件是会话那份（tmp 原件下次载入被清掉也不会裂图）");
		eq(items[0]?.displayBytes, 1800, "displayBytes 是会话副本的字节");
		eq(items[0]?.scaled, true, "合成行也带 scaled:true（徽标不会因去重而丢）");
		rmSync(scratch, { recursive: true, force: true });
	}

	/* save：原图进 kind 目录、副本进 thumb 目录，副本名跟着最终 dest 走（契约⑦） */
	{
		const scratch = mkdtempSync(join(tmpdir(), "dsh-thumb-save-"));
		const TMP_STUB = join(scratch, "tmp");
		const SES_STUB = join(scratch, "sessions");
		const SID3 = "thumbsave1";
		const tmpOrigin = mk(join(TMP_STUB, SID3, "image", "shot.png"), makePng(4000, 2000));
		const tmpThumb = mk(join(TMP_STUB, SID3, "thumb", "shot.png"), Buffer.alloc(2500, 5));
		writeSidecar(tmpThumb, thumbMetaPayload({ filePath: tmpOrigin, thumbPath: tmpThumb, bytes: 2500, width: 2000, height: 1000, side: 2048 }));
		const routes = register({ tmpRoot: TMP_STUB, sessionsRoot: SES_STUB });
		const res = await call(routes, `exact ${SAVE}`, postReq(SAVE, { path: tmpOrigin, sessionId: SID3 }));
		eq(res.statusCode, 200, "save 200");
		const dest = res.json?.path;
		eq(dest, join(SES_STUB, SID3, "image", "shot.png"), "原图复制进会话 kind 目录（0.7.1 需求⑥ 的复制语义不动）");
		eq(res.json?.displayPath, join(SES_STUB, SID3, "thumb", "shot.png"), "save 顺带把副本也带进会话（契约⑦：tmp 原件清扫之后这一行照样有显示件）");
		eq(existsSync(dest), true, "会话里的原图在");
		eq(existsSync(join(SES_STUB, SID3, "thumb", "shot.png")), true, "会话 thumb/ 里的副本在");
		eq(existsSync(join(SES_STUB, SID3, "thumb", "shot.origin.json")), true, "副本的归属记录也带过来了（不带来就是孤儿，会被回收）");
		eq(readThumbMeta(join(SES_STUB, SID3, "thumb", "shot.png"))?.originPath, resolve(dest), "会话侧 sidecar 重写成指【会话原图】（不是还指着将被清掉的 tmp 原件）");
		eq(existsSync(tmpOrigin), true, "tmp 原件仍在原地（保存＝复制，副本也不能改变这一点）");
		eq(statSync(join(SES_STUB, SID3, "thumb", "shot.png")).size, 2500, "复制的是那份副本的字节");
		eq(existsSync(join(SES_STUB, SID3, "thumb", "shot.png.tmp")), false, "副本落盘用临时名换名 ⇒ 会话里不留 .tmp（下次载入的回收也不会白跑）");

		/* 撞名：dest 变成 shot-1.png ⇒ 副本名必须跟着变（§5 R7） */
		mkdirSync(join(SES_STUB, SID3, "image"), { recursive: true });
		mk(join(SES_STUB, SID3, "image", "shot.png"), makePng(10, 10));
		const tmpOrigin2 = mk(join(TMP_STUB, SID3, "image", "shot2.png"), makePng(4000, 2000));
		const tmpThumb2 = mk(join(TMP_STUB, SID3, "thumb", "shot2.png"), Buffer.alloc(1200, 4));
		writeSidecar(tmpThumb2, thumbMetaPayload({ filePath: tmpOrigin2, thumbPath: tmpThumb2, bytes: 1200, width: 2000, height: 1000, side: 2048 }));
		const res2 = await call(routes, `exact ${SAVE}`, postReq(SAVE, { path: tmpOrigin2, sessionId: SID3 }));
		eq(res2.statusCode, 200, "第二张 save 200");
		eq(res2.json?.path, join(SES_STUB, SID3, "image", "shot2.png"), "这张没撞名，落在自己名下");
		const res3 = await call(routes, `exact ${SAVE}`, postReq(SAVE, { path: tmpOrigin, sessionId: SID3 }));
		const dest3 = res3.json?.path;
		match(String(dest3), /shot-\d+\.png$/, "同名的会话兄弟已在 ⇒ 本次 dest 退到 -<i>（0.7.1 的撞名规则）");
		eq(res3.json?.displayPath, join(SES_STUB, SID3, "thumb", `${String(dest3).split(/[\\/]/).pop()}`), "副本名跟着【最终 dest】走（shot-1.png 的副本叫 shot-1.png，不留在 shot.png 上）");
		eq(readThumbMeta(String(res3.json?.displayPath))?.originPath, resolve(String(dest3)), "副本的归属指向那张 -<i> 的原图（否则两行会抢同一份显示件）");
		eq(existsSync(join(SES_STUB, SID3, "thumb", "shot.png")), true, "先前那份会话副本没被动掉");
		rmSync(scratch, { recursive: true, force: true });
	}

	/* delete：删原图连带删副本；单独删副本被拒（契约⑧） */
	{
		const victim = mk(join(TMP_SID, "image", "victim.png"), makePng(4000, 2000));
		const victimThumb = mk(join(TMP_SID, "thumb", "victim.png"), Buffer.alloc(900, 2));
		writeSidecar(victimThumb, thumbMetaPayload({ filePath: victim, thumbPath: victimThumb, bytes: 900, width: 2000, height: 1000, side: 2048 }));
		const routes = register();
		const res = await call(routes, `exact ${DELETE}`, postReq(DELETE, { path: victim }));
		eq(res.statusCode, 200, "删原图 200");
		eq(existsSync(victim), false, "原图删掉了");
		eq(existsSync(victimThumb), false, "连带删掉它的可拖副本（会话里不留孤儿副本）");
		eq(existsSync(thumbSidecarFor(victimThumb)), false, "连带删掉归属记录");
		const solo = mk(join(TMP_SID, "thumb", "solo.png"), Buffer.alloc(50, 1));
		writeSidecar(solo, thumbMetaPayload({ filePath: join(TMP_SID, "image", "nobody.png"), thumbPath: solo, bytes: 50, width: 8, height: 8, side: 2048 }));
		const res2 = await call(routes, `exact ${DELETE}`, postReq(DELETE, { path: solo }));
		eq(res2.statusCode, 400, "单独删副本被拒（400）：托盘里删原图那一行就够了，副本没有独立生命周期");
		match(String(res2.json?.error ?? res2.body), /不能单独删除|原图/, "拒绝理由说清该删哪一行");
		eq(existsSync(solo), true, "被拒之后副本还在（不是静默成功）");
		rmSync(solo, { force: true });
		rmSync(thumbSidecarFor(solo), { force: true });
	}

	/* thumb-src：有副本发副本 / 无副本降级发原图 / Range / 四种拒绝 */
	{
		const routes = register({ openStream: () => stubStream() });
		const origin = join(TMP_SID, "image", "bigshot.png");
		const thumb = join(TMP_SID, "thumb", "bigshot.png");
		const srcUrl = `${ASSET_THUMB_SRC_ROUTE_PATH}/bigshot.png?path=${encodeURIComponent(origin)}`;
		const res = await call(routes, SRC, getReq(srcUrl));
		eq(res.statusCode, 200, "thumb-src 200（有副本）");
		eq(res.headers["content-type"], "image/png", "Content-Type 按【实际发出去的字节】给（名字与类型不一致正是 0.7.6 芯片化的成因之一）");
		eq(res.headers["content-disposition"], `inline; filename="bigshot.png"`, "Content-Disposition 用 URL 里那个文件名段（契约⑤：宿主落点靠它认文件名）");
		eq(res.headers["content-length"], String(statSync(thumb).size), "content-length 是副本字节，不是原图字节（20 MiB 闸门看的就是这个数）");
		eq(res.headers["cache-control"], "no-store", "不缓存（副本会被降档覆盖）");
		eq(res.headers["accept-ranges"], "bytes", "支持 Range（与 raw 同一族）");
		const rangeRes = await call(routes, SRC, getReq(srcUrl, { range: "bytes=0-99" }));
		eq(rangeRes.statusCode, 206, "Range ⇒ 206");
		eq(rangeRes.headers["content-range"], `bytes 0-99/${statSync(thumb).size}`, "content-range 按副本大小算");
		const tooFar = await call(routes, SRC, getReq(srcUrl, { range: "bytes=999999999-" }));
		eq(tooFar.statusCode, 416, "越界 Range ⇒ 416（与 raw 一样，不炸流）");
		ok(String(tooFar.headers?.["content-disposition"] ?? "").includes("filename="), "416 也带上文件名（同一套表现层，别让宿主拿到无名响应）");

		/* 降级：没有副本 ⇒ 发原图，且文件名段改用原图自己的名字 */
		const plainOrigin = mk(join(TMP_SID, "image", "plain.jpg"), makePng(64, 64));
		const fallback = await call(routes, SRC, getReq(`${ASSET_THUMB_SRC_ROUTE_PATH}/plain.png?path=${encodeURIComponent(plainOrigin)}`));
		eq(fallback.statusCode, 200, "没副本也 200：自动降级发原图（未超限的资产一字节不许多生成，显示不受影响）");
		eq(fallback.headers["content-disposition"], `inline; filename="plain.jpg"`, "降级时文件名段退回原图自己的名字（URL 段写着 .png 而字节是 jpeg ⇒ 更容易被宿主分错桶，0.7.4/0.7.5 的教训）");
		ok(fallback.headers["content-type"] !== "image/png", "降级时 Content-Type 按原图扩展名给（不撒谎）");

		eq((await call(routes, SRC, getReq(`${ASSET_THUMB_SRC_ROUTE_PATH}/x.png`))).statusCode, 400, "缺 path 参数 ⇒ 400");
		const outside = join(tmpdir(), `dsh-thumb-outside-${Date.now()}.png`);
		mk(outside, makePng(64, 64));
		const outsideRes = await call(routes, SRC, getReq(`${ASSET_THUMB_SRC_ROUTE_PATH}/x.png?path=${encodeURIComponent(outside)}`));
		eq(outsideRes.statusCode, 400, "store 之外的路径 ⇒ 400（与 raw 同一道 isManaged 门禁，一根都不许多读）");
		rmSync(outside, { force: true });
		const selfRes = await call(routes, SRC, getReq(`${ASSET_THUMB_SRC_ROUTE_PATH}/bigshot.png?path=${encodeURIComponent(thumb)}`));
		eq(selfRes.statusCode, 400, "把副本自己当 path 传进来 ⇒ 拒（契约是「按原图找显示件」，接受副本等于给「副本的副本」留了路）");
		const ghost = await call(routes, SRC, getReq(`${ASSET_THUMB_SRC_ROUTE_PATH}/nope.png?path=${encodeURIComponent(join(TMP_SID, "image", "nope-not-here.png"))}`));
		eq(ghost.statusCode, 404, "原图不存在 ⇒ 404（不是 500）");
		const method = await call(routes, SRC, { method: "POST", url: srcUrl, headers: {}, [Symbol.asyncIterator]: async function* () {} });
		eq(method.statusCode, 405, "非 GET ⇒ 405（与其余路由同一形状）");
	}

	/* thumb-build：门禁 / 幂等 / 串行 / 状态码 */
	{
		const routesNoSeam = register();
		const over = mk(join(TMP_SID, "image", "tolazy.png"), makePng(4000, 2000));
		const noSeam = await call(routesNoSeam, BUILD, postReq(ASSET_THUMB_BUILD_ROUTE_PATH, { path: over }));
		eq(noSeam.statusCode, 503, "没接 builder ⇒ 503（客户端退回原图显示，不炸托盘）");
		eq(noSeam.json?.reason, "thumb-builder-unavailable", "503 的 reason 点名是没接 seam");

		let live = 0;
		let peak = 0;
		let calls = 0;
		const seen = [];
		const routes = register({
			buildThumb: async (abs) => {
				calls += 1;
				live += 1;
				peak = Math.max(peak, live);
				seen.push(abs);
				await new Promise((r) => setTimeout(r, 20));
				live -= 1;
				return { ok: true, displayPath: join(TMP_SID, "thumb", "lazy.png"), displayBytes: 1234, width: 2000, height: 1000, side: 2048 };
			},
		});
		/* 这三张原图必须【真的在盘上】：路由先 existsSync 才进队列（不存在是 404，不是 502） */
		mk(join(TMP_SID, "image", "one.png"), makePng(4000, 2000));
		mk(join(TMP_SID, "image", "two.png"), makePng(4000, 2000));
		mk(join(TMP_SID, "image", "treble.png"), makePng(4000, 2000));
		const two = await Promise.all([
			call(routes, BUILD, postReq(ASSET_THUMB_BUILD_ROUTE_PATH, { path: join(TMP_SID, "image", "one.png") })),
			call(routes, BUILD, postReq(ASSET_THUMB_BUILD_ROUTE_PATH, { path: join(TMP_SID, "image", "two.png") })),
		]);
		eq(two.every((r) => r.statusCode === 200 && r.json?.ok === true), true, "两次懒生成都 200（响应带 displayPath，客户端据此换 src）");
		eq(calls, 2, "两条各跑一次（不同原图）");
		eq(peak, 1, "【串行】：一次 mini-run ≈3.75 s，点五张也只排队跑，绝不并发写同一个 thumb/ 目录");
		eq(new Set(seen).size, 2, "两条路径都进了队列");
		const same = await Promise.all([
			call(routes, BUILD, postReq(ASSET_THUMB_BUILD_ROUTE_PATH, { path: join(TMP_SID, "image", "treble.png") })),
			call(routes, BUILD, postReq(ASSET_THUMB_BUILD_ROUTE_PATH, { path: join(TMP_SID, "image", "treble.png") })),
		]);
		eq(same.every((r) => r.statusCode === 200), true, "同一路径并发都 200");
		eq(calls, 3, "同一路径的并发共用同一个 promise ⇒ 只多跑一次（幂等）");
		eq(existsSync(join(TMP_SID, "thumb", "lazy.png")), false, "路由自己不写盘，只转达 builder 的判定（不在 GET 里同步生成，也不在路由里造第二套落盘）");

		const badKind = await call(routes, BUILD, postReq(ASSET_THUMB_BUILD_ROUTE_PATH, { path: join(TMP_SID, "video", "clip.mp4") }));
		eq(badKind.statusCode, 400, "非图片类 ⇒ 400（gif/视频一律不做副本：§5 R12）");
		const outsidePath = join(tmpdir(), "dsh-thumb-build-outside.png");
		eq((await call(routes, BUILD, postReq(ASSET_THUMB_BUILD_ROUTE_PATH, { path: outsidePath }))).statusCode, 400, "store 之外 ⇒ 400");
		const missingPath = await call(routes, BUILD, postReq(ASSET_THUMB_BUILD_ROUTE_PATH, { path: join(TMP_SID, "image", "ghost-not-here.png") }));
		eq(missingPath.statusCode, 404, "原图不存在 ⇒ 404（不是 502：根本没去生成）");
		const thumbSelf = await call(routes, BUILD, postReq(ASSET_THUMB_BUILD_ROUTE_PATH, { path: join(TMP_SID, "thumb", "shot.png") }));
		eq(thumbSelf.statusCode, 400, "把副本当原图送进来 ⇒ 400（不给「副本的副本」留路）");
		const failRoutes = register({ buildThumb: async () => ({ ok: false, reason: "副本窗口 15000ms 到点", tries: 3 }) });
		const failedRes = await call(failRoutes, BUILD, postReq(ASSET_THUMB_BUILD_ROUTE_PATH, { path: join(TMP_SID, "image", "one.png") }));
		eq(failedRes.statusCode, 502, "真去生成而 ComfyUI 失败 ⇒ 502（客户端退回原图显示 + 一行说明）");
		eq(failedRes.json?.ok, false, "502 的响应体带 ok:false");
		eq(failedRes.json?.reason, "副本窗口 15000ms 到点", "失败原因原样带回（用户能看懂是超时还是上传炸）");
		const withinRoutes = register({ buildThumb: async () => ({ ok: false, reason: "within-limits" }) });
		const withinRes = await call(withinRoutes, BUILD, postReq(ASSET_THUMB_BUILD_ROUTE_PATH, { path: join(TMP_SID, "image", "small.png") }));
		eq(withinRes.statusCode, 200, "within-limits ⇒ 200（未超限不需要副本，这不是错误）");
		eq(withinRes.json?.ok, false, "within-limits 仍回 ok:false（客户端不显徽标、src 保持原图）");
		const reuseRoutes = register({ buildThumb: async () => ({ ok: true, displayPath: join(TMP_SID, "thumb", "bigshot.png"), reused: true }) });
		const reuseRes = await call(reuseRoutes, BUILD, postReq(ASSET_THUMB_BUILD_ROUTE_PATH, { path: join(TMP_SID, "image", "bigshot.png") }));
		eq(reuseRes.statusCode, 200, "已有副本走路由也 200");
		ok(reuseRes.json?.reused === true, "reused 是 additive 键（幂等答案原样透传给客户端，客户端读不读都能渲染）");
		const methodBuild = await call(routes, BUILD, getReq(ASSET_THUMB_BUILD_ROUTE_PATH));
		eq(methodBuild.statusCode, 405, "GET thumb-build ⇒ 405（懒生成必须显式按 POST，绝不在取图路由里同步生成）");
	}

	/* ---------- 8. 源码 pin：漂移就红（§2.4 硬约束 + 契约⑥⑨） ---------- */
	{
		const IDX = readSrc("index.js");
		const RT = readSrc("lib/runtime.js");
		const AS = readSrc("lib/assets.js");
		const RT_ROUTES = readSrc("lib/routes/assets.js");
		eq(IDX.includes("20971520"), false, "index.js 里没有 20971520 字面量（宿主上限只从 attachments.imageLimits 读，硬编码就是 0.7.2 的翻车姿势）");
		eq(RT.includes("20971520"), false, "lib/runtime.js 里没有 20971520 字面量（同上，套件钉）");
		eq(AS.includes("20971520"), false, "lib/assets.js 里没有 20971520 字面量");
		eq(RT_ROUTES.includes("20971520"), false, "lib/routes/assets.js 里也没有（新代码不例外）");
		ok(/if \(entry\.name !== THUMB_DIR_NAME\) yield\* walkAssetFiles\(abs, depth \+ 1\);/.test(AS), "walkAssetFiles 里剪掉 thumb 目录那一行在（契约②的实现只有一处）");
		eq((AS.match(/THUMB_DIR_NAME/g) ?? []).length >= 6, true, "目录名只有 THUMB_DIR_NAME 一个出处（剪枝 / isThumbPath / 回收共用同一个常量）");
		ok(IDX.includes("if (isThumbPath(abs)) return"), "present 闸门里有一支 isThumbPath（契约⑥：副本不是交付物）");
		ok(IDX.includes("sweepOrphanThumbs(SESSIONS_ROOT)"), "载入时跑一次会话侧孤儿副本回收（契约⑧的寿命规则）");
		ok(IDX.includes("createThumbBuilder({"), "index.js 用 createThumbBuilder 接 thumb-build 的 seam（懒生成与真实生成同一套地址解析）");
		ok(IDX.includes("registerAssetRoutes(ctx, webServer, {"), "资产路由带 options 注册（seam 注入口在）");
		ok(IDX.includes('Saved: ${value.files.join(", ")}'), "回执的 Saved: 仍然只 join(files)（原图清单，GALLERY CONTRACT 的 parseSavedPaths 锚点不变）");
		eq((IDX.match(/displayPath/g) ?? []).length, 0, "index.js 完全不认识 displayPath：回执 / Seeds: / artifacts 一概保持原图路径（§4.9）");
		const loopStart = RT.indexOf("for (const item of found.images)");
		const loopEnd = RT.indexOf("for (const item of found.videos");
		ok(loopStart > 0 && loopEnd > loopStart, "切得到 images 交付循环");
		const loopSlice = RT.slice(loopStart, loopEnd);
		eq((loopSlice.match(/files\.push\(savedPath\);/g) ?? []).length, 1, "files 里 push 的仍是【原图】路径（契约①「原图保留」+ §4.9）");
		ok(!/files\.push\((?:.*thumb)/.test(loopSlice), "没有任何一份副本被 push 进 files（副本不进产物清单、不进回执）");
		ok(loopSlice.indexOf("publishLandedFiles(bus") < loopSlice.indexOf("makeImageThumb({"), "副本生成挂在产物落盘与 publishLandedFiles【之后】（§5 R10：失败不回滚产物）");
		ok(loopSlice.indexOf("makeImageThumb({") < loopSlice.indexOf("trySaveImageAttachment("), "副本生成在内联附件之前（一次交付里两条通道各判各的）");
		ok(loopSlice.includes("shouldBuildImageThumb({"), "触发判据在交付循环里（判据只有一处实现）");
		ok(loopSlice.includes("imageThumbNotes.push(imageThumbFailNote("), "生成失败补一行降级文案");
		ok(loopSlice.includes("thumbPngWarned"), "PNG 不在宿主类型表里只 warn 一次（J4，不刷屏）");
		const fnStart = RT.indexOf("export async function makeImageThumb(");
		const fnEnd = RT.indexOf("export async function buildImageThumbForFile(");
		const fnSlice = RT.slice(fnStart, fnEnd);
		eq((fnSlice.match(/= stopped\(\);/g) ?? []).length, 5, "阶梯里每一发请求之前都问一次 stop（0.7.1 的 Node-24 ERR_INVALID_STATE 护栏，五处一个不少）");
		eq((fnSlice.match(/if \(data\.byteLength < THUMB_RETRY_BYTES\)/g) ?? []).length, 1, "降档判据只有一处（两处各写一份就会漂移）");
		ok(fnSlice.includes("await rename(temp, dest);"), "落盘顺序 temp → sidecar → rename（final 名一出现，归属必然已经在）");
		ok(fnSlice.includes("uploadImage(baseUrl, filePath"), "上传的是原图自己（不是先本地降采样的第二套图 —— 服务端零图像依赖：§2.4-1）");
		ok(RT.includes("export function createThumbBuilder("), "seam 工厂在 lib/runtime.js（资产路由不自己连 ComfyUI）");
		/* 只量真代码：raw 路由那条 11-25 的注释里就写着 createReadStream(...).pipe(res) */
		const routesCode = RT_ROUTES.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
		eq((routesCode.match(/createReadStream/g) ?? []).length, 0, "新路由不引入 createReadStream（11-25 崩溃的形状，流一律走 streamFileResponse）");
		ok(RT_ROUTES.includes('kind: "prefix"') && RT_ROUTES.includes("ASSET_THUMB_SRC_ROUTE_PATH"), "thumb-src 是 prefix 注册（文件名段那条契约）");
	}

	rmSync(TMP_SID, { recursive: true, force: true });
	eq(existsSync(TMP_SID), false, "跑完把插件 store 里那个一次性会话删干净");
	eq(existsSync(SES_SID), false, "会话侧也没留东西（测试没往真 sessions 里写盘）");
} finally {
	rmSync(TMP_SID, { recursive: true, force: true });
}

console.log(failed === 0 ? `verify-asset-thumbnails: ${assertions} assertions passed, 0 failed` : `verify-asset-thumbnails: ${assertions} assertions, ${failed} FAILED`);
process.exitCode = failed === 0 ? 0 : 1;
