#!/usr/bin/env node
/* tests/verify-gallery-position.mjs — t1 需求5:画廊位置设置键 galleryPosition
 *
 * 语义:strip = 实时画廊放输入框上方(进度条窗格);dialog = 画廊放进会话流(0.5.0 起长在回合开头)。
 * 与进度条位置(POSITIONS: below | above | sidebar)是两把独立的键,本次只加前者。
 *
 * 0.5.0 t16(OBS-K)缺省值的两层分工,别读混:本文件 1–5 节钉的是【服务端 lib/settings.js】那侧 —
 * 它的缺省至今仍是 "strip",而 lib 不在 t16 范围里(契约也写着别改 lib),所以这几条【不许翻】。
 * 用户真看到的缺省在客户端(client/index.js 的 GALLERY_POSITION_DEFAULT = "dialog" + 按 stored 读),
 * 由第 6 节钉。两边不打架:服务端 effective 只当"存过什么"的载体,没存值时客户端不认它的 strip。
 *
 * 覆盖:导出常量、服务端缺省 strip、settings.json 存值读取与脏值丢弃、parsePatch 的收值/清值/拒绝文案、
 * view().effective + source 链、GET|POST /comfyui/settings 输出、GET /comfyui/client-config 输出、
 * 客户端缺省 dialog 与迁移语义(第 6 节,源码级)。
 * 真 createSettingsStore + 真路由,零子进程;写盘只在 mkdtemp,不碰用户 settings.json。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createSettingsStore, GALLERY_POSITIONS, POSITIONS, SettingsValidationError } from "../lib/settings.js";
import { registerSettingsRoutes } from "../lib/routes/settings.js";
import { registerStatusRoutes } from "../lib/routes/status.js";
import { ROUTE_BASE } from "../lib/http.js";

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
const scratchDirs = [];
const freshDir = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
};
const quietLog = { warn() {}, log() {} };
const SET_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "settings.js"), "utf8");

/* ---------- 0. 常量与文档(切片自证:POSITIONS 没被顺手改掉) ---------- */
eqJson(GALLERY_POSITIONS, ["strip", "dialog"], "GALLERY_POSITIONS 就是 strip | dialog 两枚");
eqJson(POSITIONS, ["below", "above", "sidebar"], "进度条位置 POSITIONS 原样未动(本次只加独立键)");
ok(SET_SRC.slice(0, 2400).includes('"galleryPosition": "strip" | "dialog"'), "文件头 effective 键清单列了 galleryPosition");
ok(SET_SRC.includes("export function resolveGalleryPosition") || SET_SRC.includes("resolveGalleryPosition("), "resolver 存在(客户端只读 resolver,不各自兜底)");

/* ---------- 1. 存值读取 / 脏值丢弃 / 缺省 ---------- */
const dirA = freshDir("comfyui-gallery-a-");
const storeA = createSettingsStore(dirA, { log: quietLog });
eq(storeA.view({}).effective.galleryPosition, "strip", "服务端无存值 → effective 回 strip(0.5.0 t16:这条只说明 lib 的缺省,用户看到的缺省由客户端定,见第 6 节)");
eq(storeA.resolveGalleryPosition(), "strip", "resolver 缺省也是 strip");
eq(storeA.view({}).stored.galleryPosition, undefined, "没有存值时 stored 不带该键");

const dirB = freshDir("comfyui-gallery-b-");
writeFileSync(join(dirB, "settings.json"), JSON.stringify({ galleryPosition: "dialog" }), "utf8");
const storeB = createSettingsStore(dirB, { log: quietLog });
eq(storeB.view({}).effective.galleryPosition, "dialog", "settings.json 里的 dialog 生效");
eq(storeB.resolveGalleryPosition(), "dialog", "resolver 跟着存值走");
eq(storeB.view({}).source, "storage", "只存了 galleryPosition 时 source 判为 storage(面板据此显示「已覆盖」)");

const dirC = freshDir("comfyui-gallery-c-");
writeFileSync(join(dirC, "settings.json"), JSON.stringify({ galleryPosition: "sideways" }), "utf8");
const storeC = createSettingsStore(dirC, { log: quietLog });
eq(storeC.view({}).effective.galleryPosition, "strip", "脏值不透传:effective 回到缺省 strip");
eq(storeC.view({}).stored.galleryPosition, undefined, "脏值不进 stored(否则面板回显一个非法值)");
eq(storeC.view({}).source !== "storage", true, "脏值不构成 source=storage 的理由");

/* ---------- 2. patch:收值 / 清值 / 拒绝 ---------- */
const dirD = freshDir("comfyui-gallery-d-");
const storeD = createSettingsStore(dirD, { log: quietLog });
storeD.applyPatch({ galleryPosition: "dialog" });
eq(storeD.view({}).effective.galleryPosition, "dialog", "applyPatch 写入 dialog 立刻生效");
eqJson(storeD.readStored().galleryPosition, "dialog", "applyPatch 落盘(重载插件后仍是 dialog)");
eq(storeD.view({ galleryPosition: "strip" }).effective.galleryPosition, "dialog", "存值压过 profile Config(与 progressPosition 同一优先级模型)");
storeD.applyPatch({ galleryPosition: null });
eq(storeD.view({}).effective.galleryPosition, "strip", "传 null 清除存值 → 回到缺省 strip");
eq(storeD.view({ galleryPosition: "dialog" }).effective.galleryPosition, "strip", "清除后没有 Config 兜底层:galleryPosition 只有「存值 / 缺省 strip」两级(契约如此,别指望 profile Config 能钉它)");
let patchError = null;
try {
	// 校验在 parsePatch(路由就是先 parsePatch 再 applyPatch);applyPatch 本身不校验,别拿它测文案
	storeD.parsePatch({ galleryPosition: "sideways" });
} catch (error) {
	patchError = error;
}
ok(patchError instanceof SettingsValidationError, "非法 galleryPosition 走 SettingsValidationError(路由据此回 400)");
eq(patchError?.message, `galleryPosition must be one of ${GALLERY_POSITIONS.join(" | ")}`, "拒绝文案点名合法值");
eqJson(storeD.parsePatch({ galleryPosition: "dialog" }), { galleryPosition: "dialog" }, "parsePatch 收合法值(形状就是 applyPatch 的入参)");
eqJson(storeD.parsePatch({ galleryPosition: null }), { galleryPosition: null }, "parsePatch 把 null 原样交给 applyPatch 去清除");
eq(storeD.parsePatch({}).galleryPosition, undefined, "未出现的键不进 patch(合并语义,不会被顺手清掉)");
ok(SET_SRC.includes("`galleryPosition must be one of ${GALLERY_POSITIONS.join(\" | \")}`"), "切片自证:拒绝文案由 GALLERY_POSITIONS 拼出(加值不用改文案)");
// 合并语义:改 galleryPosition 不许清掉别的键,改别的键也不许清掉 galleryPosition
storeD.applyPatch({ galleryPosition: "dialog", comfyMaxSteps: 20 });
eq(storeD.view({}).effective.comfyMaxSteps, 20, "同一次 patch 里其它键照常生效");
storeD.applyPatch({ comfyMaxSteps: 30 });
eq(storeD.view({}).effective.galleryPosition, "dialog", "改无关键不会把 galleryPosition 冲掉(applyPatch 是合并语义)");
storeD.applyPatch({ progressPosition: "sidebar" });
eq(storeD.view({}).effective.progressPosition, "sidebar", "两把位置键互不干扰:galleryPosition 存在时 progressPosition 仍可独立设置");
eq(storeD.view({}).effective.galleryPosition, "dialog", "反向亦然:改 progressPosition 不动 galleryPosition");

/* ---------- 3. 两条 GET 出口都要带这个键(面板与客户端各读一条) ---------- */
const routes = [];
const fakeCtx = { effect: (fn) => { fn(); } };
const fakeServer = { register: (r) => { routes.push(r); } };
registerSettingsRoutes(fakeCtx, fakeServer, {}, storeD);
registerStatusRoutes(fakeCtx, fakeServer, {}, { snapshot: () => [], subscribe: () => () => {}, publish() {} }, storeD);
const byPath = new Map(routes.map((r) => [r.path, r]));
const call = async (path, method, body) => {
	const res = { statusCode: null, headers: null, text: "", writeHead(status, headers) { res.statusCode = status; res.headers = headers ?? {}; }, end(data) { res.text = data === undefined ? "" : String(data); } };
	const req = { method, url: path };
	if (body !== undefined) {
		req[Symbol.asyncIterator] = () => {
			let sent = false;
			return { next: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: Buffer.from(JSON.stringify(body)) })) };
		};
	}
	await byPath.get(path).handler(req, res);
	return { status: res.statusCode, json: JSON.parse(res.text) };
};
ok(byPath.has(`${ROUTE_BASE}/settings`), "GET|POST /comfyui/settings 已注册");
ok(byPath.has(`${ROUTE_BASE}/client-config`), "GET /comfyui/client-config 已注册");
const got = await call(`${ROUTE_BASE}/settings`, "GET");
eq(got.status, 200, "GET /comfyui/settings → 200");
eq(got.json.effective.galleryPosition, "dialog", "GET /comfyui/settings 的 effective 带 galleryPosition");
const posted = await call(`${ROUTE_BASE}/settings`, "POST", { galleryPosition: "strip" });
eq(posted.status, 200, "POST 合法值 → 200");
eq(posted.json.effective.galleryPosition, "strip", "POST 成功响应回显新值(面板当场回位)");
eq(storeD.resolveGalleryPosition(), "strip", "POST 立即落到 resolver(客户端下次拉配置就是 strip,不需要重载)");
const bad = await call(`${ROUTE_BASE}/settings`, "POST", { galleryPosition: "sideways" });
eq(bad.status, 400, "POST 非法值 → 400");
eq(bad.json.error, `galleryPosition must be one of ${GALLERY_POSITIONS.join(" | ")}`, "400 的 error 文案就是那条拒绝句");
eq(storeD.readStored().galleryPosition, "strip", "非法 POST 完全不落盘:stored 里仍是上一次合法值(脏值既没写入也没把键清掉)");
const cfg = await call(`${ROUTE_BASE}/client-config`, "GET");
eq(cfg.status, 200, "GET /comfyui/client-config → 200");
eq(cfg.json.galleryPosition, "strip", "client-config 也输出 galleryPosition(0.5.0 t16 起它只是路由不可用时的兜底:那条带不回「没存值」与「存过 strip」的区别)");
eq(typeof cfg.json.progressPosition, "string", "client-config 的 progressPosition 仍在(新键是加法,不是替换)");
storeD.applyPatch({ galleryPosition: "dialog" });
eq((await call(`${ROUTE_BASE}/client-config`, "GET")).json.galleryPosition, "dialog", "存值改动后 client-config 立刻跟着变(不是注册时定稿)");

/* ---------- 6. 0.5.0 t16(OBS-K):用户看到的缺省在客户端 —— dialog,迁移语义按 stored ----------
   契约把 lib 划在 t16 范围外(也写着别改 lib),所以"新装/没改过设置的会话默认看到回合开头内联画廊"
   这件事整个落在客户端:客户端首帧读 GET /comfyui/settings 的 stored(原始存值表),存过才认,
   没存过用 client/index.js 里的 GALLERY_POSITION_DEFAULT。行为层在 tests/gallery_fixture_test.cjs
   §25 里把 store 那段真切出来求值;这几条钉源码级,别让它悄悄退回 strip。 */
const CLIENT_SRC = readFileSync(join(import.meta.dirname, "..", "client", "index.js"), "utf8");
ok(/const GALLERY_POSITION_DEFAULT = "dialog";/.test(CLIENT_SRC), "客户端缺省＝dialog(需求② 的内联画廊默认可见,不用手动切设置页)");
ok(/let galleryPosition = GALLERY_POSITION_DEFAULT;/.test(CLIENT_SRC), "客户端 store 的初值就是那枚缺省常量(不是两处各写一遍)");
ok(/setGalleryPosition\(galleryPositionChoice\(payload\.stored \? payload\.stored\.galleryPosition : undefined\)\);/.test(CLIENT_SRC), "首帧按 stored 存值灌 store:已显式选过 strip 的用户不被强制改回,没存过才落 dialog(迁移语义)");
ok(/fetch\("\/comfyui\/settings", \{ cache: "no-store" \}\)/.test(CLIENT_SRC) && /if \(clientConfig && clientConfig\.galleryPosition\) setGalleryPosition\(clientConfig\.galleryPosition\);/.test(CLIENT_SRC), "首帧 settings 优先、client-config 退成兜底(那条分不出存值与缺省)");
ok(CLIENT_SRC.includes('["dialog", "放进会话流（回合开头画廊）（默认）"]') && CLIENT_SRC.includes('["strip", "放进输入框上方（进度条窗格）"]'), "设置页文案:dialog 表达「回合开头画廊」并带「（默认）」、排在前;strip 微调成「放进输入框上方（进度条窗格）」");
ok(!CLIENT_SRC.includes("回合末尾画廊"), "旧措辞「回合末尾画廊」在客户端绝迹(0.5.0 的画廊长在回合开头)");
eqJson([CLIENT_SRC.split('["dialog", "放进会话流').length - 1, CLIENT_SRC.split('["strip", "放进输入框上方').length - 1], [1, 1], "两条 radio 文案各只出现一次(下面那条索引比较不会被别处的引用蒙混)");
ok(CLIENT_SRC.indexOf('["dialog", "放进会话流') < CLIENT_SRC.indexOf('["strip", "放进输入框上方'), "缺省那枚(dialog)排在 strip 前面(面板第一眼看到的就是默认形态)");

for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
console.log(`${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
console.log("ALL PASS");
