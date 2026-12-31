#!/usr/bin/env node
/* verify-1.0.3-ingest-nonimage —— 1.0.3 需求⑦（t4 服务端配套回归）：托盘「收下」非图像的服务端 backstop 仍在、无新字段。
   契约（docs/1.0.3-recon.md §7）：需求⑦ 的修复是【纯客户端】（t3/t5：outcomes 加 skipped + report.ok 只数真失败 +
   中性文案）。服务端的门是对的、【不动】：INGEST_ALLOWED_KINDS=Object.freeze(["image"])、sniffImageExt 认不出格式一律
   400、sanitizeIngestAssetName 拒非图像族。本套件确认这道 backstop 在 1.0.3 之后逐字仍在，且 ingest 200 载荷没有新增字段。
   跑法：node tests/verify-1.0.3-ingest-nonimage.mjs（离线，temp sessionsRoot，不写真机资产根）。 */
import { INGEST_ALLOWED_KINDS, ASSET_KIND_BY_EXT, sniffImageExt, sanitizeIngestAssetName } from "../lib/assets.js";
import { registerAssetRoutes, ASSET_INGEST_ROUTE_PATH } from "../lib/routes/assets.js";
import { ROUTE_BASE } from "../lib/http.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ASSETS_SRC = readFileSync(join(ROOT, "lib", "assets.js"), "utf8");
const ROUTES_SRC = readFileSync(join(ROOT, "lib", "routes", "assets.js"), "utf8");
const PNG_1PX = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

let pass = 0;
let fail = 0;
const ok = (cond, what) => { pass += 1; if (cond !== true) { fail += 1; console.log(`FAIL: ${what}`); } };
const eq = (got, want, what) => ok(JSON.stringify(got) === JSON.stringify(want), `${what}（期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}）`);

/* ---------------- §1 纯函数门：只收图像族（不动） ---------------- */
eq([...INGEST_ALLOWED_KINDS], ["image"], "§1 INGEST_ALLOWED_KINDS 仍恰 [\"image\"]");
ok(Object.isFrozen(INGEST_ALLOWED_KINDS), "§1 INGEST_ALLOWED_KINDS 仍冻结");
ok(ASSETS_SRC.includes('export const INGEST_ALLOWED_KINDS = Object.freeze(["image"]);'), "§1 源码逐字仍在（Object.freeze([\"image\"])）");

eq(sniffImageExt(PNG_1PX), ".png", "§1 sniff PNG 字节 ⇒ .png");
eq(sniffImageExt(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), ".jpg", "§1 sniff JPEG 签名 ⇒ .jpg");
eq(sniffImageExt(Buffer.from("GIF89a..............")), ".gif", "§1 sniff GIF 签名 ⇒ .gif");
eq(sniffImageExt(Buffer.from('{"hello":"world"} this is json not an image')), null, "§1 sniff JSON 文本 ⇒ null");
eq(sniffImageExt(Buffer.from("%PDF-1.4 fake pdf bytes here")), null, "§1 sniff PDF 字节 ⇒ null");
eq(sniffImageExt(Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32])), null, "§1 sniff MP4 字节 ⇒ null（非图像）");
eq(sniffImageExt(Buffer.from("short")), null, "§1 sniff 过短字节 ⇒ null");
eq(sniffImageExt(null), null, "§1 sniff null ⇒ null");

/* 名字消毒：图像族放行，音频/视频族按 kind 拒，未知扩展名按 ext-unknown 拒 */
eq(sanitizeIngestAssetName("photo.png").ok, true, "§1 photo.png 放行");
eq(sanitizeIngestAssetName("photo.png").kind, "image", "§1 photo.png kind=image");
for (const [name, kind] of [["clip.mp4", "video"], ["movie.webm", "video"], ["song.mp3", "audio"], ["voice.wav", "audio"]]) {
	const r = sanitizeIngestAssetName(name);
	eq(r.ok, false, `§1 ${name} 拒`);
	eq(r.reason, "kind", `§1 ${name} reason=kind`);
	eq(r.kind, kind, `§1 ${name} 点名 kind=${kind}`);
}
for (const name of ["data.json", "doc.pdf", "notes.txt", "archive.zip"]) {
	const r = sanitizeIngestAssetName(name);
	eq(r.ok, false, `§1 ${name} 拒`);
	eq(r.reason, "ext-unknown", `§1 ${name} reason=ext-unknown（不在图像/音频/视频白名单）`);
}

/* ---------------- §2 路由 backstop：非图像字节 400，图像 200，无新字段 ---------------- */
const scratch = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), "dsh-ingest-")); scratch.push(d); return d; };
const fakeRes = () => {
	const res = { statusCode: 0, json: null, text: "", writeHead(code) { res.statusCode = code; }, end(chunk) { res.text = String(chunk ?? ""); try { res.json = JSON.parse(res.text); } catch { res.json = null; } } };
	return res;
};
const postReq = (body) => ({ method: "POST", url: ASSET_INGEST_ROUTE_PATH, headers: { "content-type": "application/json" }, [Symbol.asyncIterator]: async function* () { yield Buffer.from(JSON.stringify(body)); } });
const getReq = () => ({ method: "GET", url: ASSET_INGEST_ROUTE_PATH, headers: {}, [Symbol.asyncIterator]: async function* () {} });
const mount = (sessionsRoot) => {
	const routes = new Map();
	registerAssetRoutes({ effect: (fn) => { fn(); }, get: () => undefined }, { register: (r) => routes.set(`${r.kind} ${r.path}`, r) }, { sessionsRoot });
	return routes;
};
const keyOf = (path) => `exact ${path}`;
const hit = async (routes, req) => { const res = fakeRes(); await routes.get(keyOf(ASSET_INGEST_ROUTE_PATH)).handler(req, res); return res; };

eq(ASSET_INGEST_ROUTE_PATH, `${ROUTE_BASE}/assets/ingest`, "§2 ingest 路由路径不变（1.0.3 不新增路由）");
const sessionsRoot = mk();
const routes = mount(sessionsRoot);
const sid = "sess-ingest-test";

/* 非图像字节（JSON 文本）⇒ 400 backstop，逐字文案 */
const badJson = await hit(routes, postReq({ sessionId: sid, name: "data.json", data: Buffer.from('{"not":"an image"}').toString("base64") }));
eq(badJson.statusCode, 400, "§2 非图像字节 ⇒ 400");
ok(badJson.text.includes("data is not a readable PNG/JPEG/WEBP/GIF/BMP image"), "§2 400 文案逐字仍在（backstop 没被 weaken）");
/* MP4 字节 ⇒ 400 */
const badMp4 = await hit(routes, postReq({ sessionId: sid, name: "clip.mp4", data: Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]).toString("base64") }));
eq(badMp4.statusCode, 400, "§2 MP4 字节 ⇒ 400");
/* 名字是 .png 但字节是文本 ⇒ 仍按字节拒（字节说了算） */
const liePng = await hit(routes, postReq({ sessionId: sid, name: "lie.png", data: Buffer.from("plain text, not png").toString("base64") }));
eq(liePng.statusCode, 400, "§2 名字 .png 但字节非图像 ⇒ 仍 400（字节说了算）");

/* 真 PNG ⇒ 200，载荷字段恰是契约集合（无 1.0.3 新增字段） */
const good = await hit(routes, postReq({ sessionId: sid, name: "ok.png", data: PNG_1PX.toString("base64") }));
eq(good.statusCode, 200, "§2 真 PNG ⇒ 200");
eq(good.json.ok, true, "§2 ok:true");
eq(good.json.deduped, false, "§2 首次 deduped:false");
eq(good.json.width, 1, "§2 width=1"); eq(good.json.height, 1, "§2 height=1");
eq(good.json.extAdjusted, false, "§2 名字与字节一致 ⇒ extAdjusted:false");
ok(typeof good.json.path === "string" && typeof good.json.sha256 === "string" && typeof good.json.sidecar === "string", "§2 path/sha256/sidecar 齐全");
const keys = Object.keys(good.json).sort();
eq(keys, ["bytes", "deduped", "extAdjusted", "height", "ok", "path", "sha256", "sidecar", "width"], "§2 200 载荷键集合恰是契约（无新增字段）");

/* GET ⇒ 405 */
const wrongMethod = await hit(routes, getReq());
eq(wrongMethod.statusCode, 405, "§2 GET ⇒ 405");

/* ---------------- §3 静态：backstop 源码仍在 ---------------- */
ok(ROUTES_SRC.includes("const sniffed = sniffImageExt(bytes);") && ROUTES_SRC.includes("data is not a readable PNG/JPEG/WEBP/GIF/BMP image"), "§3 路由 sniff backstop 源码仍在");

for (const d of scratch) rmSync(d, { recursive: true, force: true });
console.log(fail === 0 ? `ALL PASS（${pass} assertions）` : `${fail} FAILED / ${pass} checks`);
process.exit(fail === 0 ? 0 : 1);