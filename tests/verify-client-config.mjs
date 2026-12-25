#!/usr/bin/env node
/* tests/verify-client-config.mjs — 0.7.1 需求⑦ (t7)：GET /comfyui/client-config 必须把宿主自己的
 * 附件闸门原样下发给客户端（新键 imageLimits）。
 *
 * 为什么必须有这条键：composer 在收件闸门按宿主给的四元组拒超大图，其中 maxImageBytes /
 * maxMessageImageBytes 才是「多大算超限」的真值；插件客户端拿不到它就只能硬编一个字节数，
 * 宿主把上限改成 8 MiB 时插件会替宿主拒错人，宿主放宽到 50 MiB 时插件又白缩一遍。
 * 服务端唯一的读法与 lib/runtime.js 的 imagePreviewCap 同源：ctx.get("attachments").imageLimits。
 * 读不到一律 null ⇒ 客户端完全不启动预缩路径（宁可不缩，也不自己编一个上限）。
 *
 * 覆盖：readImageLimits 的每种宿主形状（喂真值 / 缺字段 / 脏值 / ctx 没有 get / get 抛异常）、
 * 真路由载荷（imageLimits 键在位、值随宿主变、非 GET 仍 405、既有键一个不少）、
 * 源码级禁硬编上限（lib/routes/status.js 与 client/index.js 都不许出现 20 MiB 那个字面量）、
 * §4 面板接线源码钉（客户端读 payload.imageLimits、prefetchBlob 里当场预缩、startDrag 从副本键取
 * 现成的预缩件并换 -preview 名）。接线本身的行为在 tests/verify-asset-drag-resize.mjs §11 真求值。
 *
 * 离线：真 createSettingsStore 落在 os.tmpdir()，零子进程，不连 ComfyUI，不碰用户 settings.json。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createSettingsStore } from "../lib/settings.js";
import { readImageLimits, readNormalizationPolicy, registerStatusRoutes, SSE_HEARTBEAT_MS } from "../lib/routes/status.js";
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
const STATUS_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "routes", "status.js"), "utf8");
const CLIENT_SRC = readFileSync(join(import.meta.dirname, "..", "client", "index.js"), "utf8");

/* ---------- 1. readImageLimits：宿主给什么就照什么，读不到就是 null ---------- */
eqJson(
	readImageLimits(() => ({ imageLimits: { maxImageBytes: 8388608, maxImagesPerMessage: 4, maxMessageImageBytes: 16777216 } })),
	{ maxImageBytes: 8388608, maxImagesPerMessage: 4, maxMessageImageBytes: 16777216, maxImagePixels: null, maxImageDimension: null, mediaTypes: null },
	"宿主三把字节闸门都给了 ⇒ 原样透传（像素/边长宿主没给 ⇒ null，客户端自己判）"
);
eqJson(
	readImageLimits(() => ({ imageLimits: { maxImageBytes: 20971520 } })),
	{ maxImageBytes: 20971520, maxImagesPerMessage: null, maxMessageImageBytes: null, maxImagePixels: null, maxImageDimension: null, mediaTypes: null },
	"只给单张上限时其余各把留 null（不是 0、不是 undefined，JSON 里不会出现 null 之外的缺值形状）"
);
eqJson(
	readImageLimits(() => ({ imageLimits: { maxMessageImageBytes: 1048576 } })),
	{ maxImageBytes: null, maxImagesPerMessage: null, maxMessageImageBytes: 1048576, maxImagePixels: null, maxImageDimension: null, mediaTypes: null },
	"只给整条消息总量时也能下发（宿主形状不固定，客户端要能只见到这一把）"
);
/* 0.7.2（需求⑦ 真机复测）：宿主 composer 是三道并列闸门 —— 20.8 MB 的原图被「单张图片不能超过
	20 MB」拦下，而 6 MB / 12000×9000 的图会被像素闸门拦下。所以像素与单边上限也必须透传，
	客户端才能在三项里任一项超限时都触发预缩。 */
eqJson(
	readImageLimits(() => ({ imageLimits: { maxImageBytes: 20971520, maxImagePixels: 64000000, maxImageDimension: 8192 } })),
	{ maxImageBytes: 20971520, maxImagesPerMessage: null, maxMessageImageBytes: null, maxImagePixels: 64000000, maxImageDimension: 8192, mediaTypes: null },
	"宿主给了像素/单边上限 ⇒ 一并透传（缺这两把，客户端就只能按字节判，真机上「字节合格但像素超」照样被拒）"
);
/* 0.7.4（需求⑦ 第三次真机复测）：宿主按 mediaTypes.includes(file.type) 决定落进「图片」还是「文件」
	桶，不在表里的类型只显示一枚文件名芯片 —— 0.7.3 的 -preview.webp 就是这么变成文件名芯片的。
	所以这张表也得透传，客户端才能挑一个宿主真收的编码族。 */
eqJson(
	readImageLimits(() => ({ imageLimits: { maxImageBytes: 20971520, mediaTypes: ["image/png", "image/jpeg"] } })),
	{ maxImageBytes: 20971520, maxImagesPerMessage: null, maxMessageImageBytes: null, maxImagePixels: null, maxImageDimension: null, mediaTypes: ["image/png", "image/jpeg"] },
	"宿主给了 mediaTypes ⇒ 原样透传（客户端据此避开宿主不收的编码族，别再把副本拖成文件名芯片）"
);
eqJson(
	readImageLimits(() => ({ imageLimits: { maxImageBytes: 20971520, mediaTypes: ["image/png", "", 7, null, "image/webp"] } })).mediaTypes,
	["image/png", "image/webp"],
	"表里夹着空串/非字符串 ⇒ 逐项剔掉，只留可用类型（脏项不能变成 includes 的意外命中）"
);
eq(readImageLimits(() => ({ imageLimits: { maxImageBytes: "20971520" } })), null, "上限是字符串 ⇒ 不猜（Number.isFinite 不收字符串，脏形状整体判 null）");
eq(readImageLimits(() => ({ imageLimits: { maxImageBytes: 0, maxImagesPerMessage: -1, maxMessageImageBytes: Number.NaN } })), null, "0 / 负数 / NaN 全不算上限：判 null，避免把「所有图都超限」当成宿主意图");
eqJson(readImageLimits(() => ({ imageLimits: { maxImageBytes: Number.MAX_VALUE, maxImagesPerMessage: 1 } })), { maxImageBytes: Number.MAX_VALUE, maxImagesPerMessage: 1, maxMessageImageBytes: null, maxImagePixels: null, maxImageDimension: null, mediaTypes: null }, "有限的大值照收（宿主真给了就别自己夹）");
eq(readImageLimits(() => ({ imageLimits: { maxImageBytes: 4294967296, maxImagesPerMessage: 1 } })).maxImageBytes, 4294967296, "4 GiB 这种大值原样透传（同上，换个 JSON 序列化不会打平的数再钉一次）");
eq(readImageLimits(() => ({ imageLimits: [8388608] })), null, "imageLimits 是数组 ⇒ 三个键都读不到 ⇒ null");
eq(readImageLimits(() => ({ imageLimits: "20971520" })), null, "imageLimits 是字符串 ⇒ null（typeof 判断不接受非对象）");
eq(readImageLimits(() => ({})), null, "宿主有 attachments 但没有 imageLimits ⇒ null");
eq(readImageLimits(() => undefined), null, "ctx.get(\"attachments\") 返回 undefined ⇒ null");
eq(readImageLimits(() => {
	throw new Error("host refuses attachments readback");
}), null, "ctx.get 抛异常 ⇒ 吞掉并给 null（载荷不能因为宿主读不到而 500）");
eq(readImageLimits(undefined), null, "宿主根本没给 get ⇒ null（老宿主形状，客户端因此完全不走预缩）");
eq(readImageLimits(() => ({ imageLimits: { maxImageBytes: Infinity } })), null, "Infinity 不是上限（Number.isFinite 挡掉，客户端会把它当没上限）");

/* ---------- 1b. 0.9.11 t7 F9：readNormalizationPolicy = 宿主的【归一化】预算 ---------- *
   这张表跟 imageLimits 是两码事，谁也不许拿它兜底谁：imageLimits 是准入闸门（超了连收都不收），
   normalizationPolicy 是「这张进对话会不会被重编码」。本机实证（只读扫打包好的宿主 app.asar 的
   LocalAttachmentStore）：准入闸门默认大得离谱（64e6 px / 65535 边 / 200MiB 级），归一化却是
   4194304 px / 8192 边 / 4MiB ⇒ 一张 6MP 的图在准入那侧 verdict 一直是「没超限」，但确实会被压 ——
   复测⑥ 的现场就是这么来的。这里钉的是服务端读法：只搬宿主给的数、读不到留 null、脏值整体 null、ctx 读法不炸。 */
eqJson(
	readNormalizationPolicy(() => ({ normalizationPolicy: { maxPixels: 4194304, maxDimension: 8192, maxBytes: 4194304 } })),
	{ maxPixels: 4194304, maxDimension: 8192, maxBytes: 4194304 },
	"宿主三把归一化阈值都给了 ⇒ 原样透传（键名与宿主那份一字不差）"
);
eqJson(
	readNormalizationPolicy(() => ({ normalizationPolicy: { maxPixels: 4194304 } })),
	{ maxPixels: 4194304, maxDimension: null, maxBytes: null },
	"只给像素那一把时其余留 null（不是 0、不是 undefined）—— 判不了的那一闸客户端不许猜"
);
eq(readNormalizationPolicy(() => ({ normalizationPolicy: { maxPixels: "4194304", maxBytes: 0, maxDimension: -5 } })), null, "字符串 / 0 / 负数 全不收 ⇒ 三把全 null ⇒ 整体 null（不把「全都超限」当成宿主意图）");
eq(readNormalizationPolicy(() => ({ normalizationPolicy: { maxPixels: Number.NaN } })), null, "NaN ⇒ null（Number.isFinite 挡掉）");
eq(readNormalizationPolicy(() => ({ normalizationPolicy: [4194304] })), null, "是数组 ⇒ 三个键都读不到 ⇒ null");
eq(readNormalizationPolicy(() => ({ normalizationPolicy: 4194304 })), null, "是数字 ⇒ null（typeof 不收非对象）");
eq(readNormalizationPolicy(() => { throw new Error("host refuses normalization readback"); }), null, "ctx.get 抛异常 ⇒ 吞掉给 null（配置出口不能因此 500）");
eq(readNormalizationPolicy(undefined), null, "宿主没给 get ⇒ null（老宿主形状：客户端因此一律不备引用、不动剪贴板）");
eq(readNormalizationPolicy(() => ({ imageLimits: { maxImageBytes: 8388608 } })), null, "只有 imageLimits、没有 normalizationPolicy ⇒ null（两张表各读各的，不互相兜底）");

/* ---------- 2. 真路由：载荷里必须有 imageLimits，且随宿主变 ---------- */
const store = createSettingsStore(freshDir("dsh-comfyui-client-config-"), { log: quietLog });
let attachmentsValue = { imageLimits: { maxImageBytes: 8388608, maxImagesPerMessage: 4, maxMessageImageBytes: 16777216 }, normalizationPolicy: { maxPixels: 4194304, maxDimension: 8192, maxBytes: 4194304 } };
const routes = [];
const fakeCtx = {
	effect: (fn) => {
		fn();
	},
	get: (key) => (key === "attachments" ? attachmentsValue : undefined),
};
const fakeServer = { register: (route) => routes.push(route) };
const fakeBus = { snapshot: () => [], subscribe: () => () => {}, publish() {} };
registerStatusRoutes(fakeCtx, fakeServer, { rewriteSavePath: true }, fakeBus, store);
const byPath = new Map(routes.map((route) => [route.path, route]));
const call = async (path, method) => {
	const res = { statusCode: null, headers: null, text: "", writeHead(status, headers) { res.statusCode = status; res.headers = headers ?? {}; }, end(data) { res.text = data === undefined ? "" : String(data); } };
	await byPath.get(path).handler({ method, url: path }, res);
	return { status: res.statusCode, text: res.text, json: JSON.parse(res.text) };
};
ok(byPath.has(`${ROUTE_BASE}/client-config`), "GET /comfyui/client-config 已注册（新键挂在既有条上，不是另开路由）");
eq(SSE_HEARTBEAT_MS, 15000, "顺带自证：本次改动没碰 status 路由的其它常量");

const first = await call(`${ROUTE_BASE}/client-config`, "GET");
eq(first.status, 200, "GET /comfyui/client-config → 200");
ok(Object.prototype.hasOwnProperty.call(first.json, "imageLimits"), "载荷里有 imageLimits 这个键（契约验收点：客户端就是靠它拿到上限）");
eqJson(first.json.imageLimits, { maxImageBytes: 8388608, maxImagesPerMessage: 4, maxMessageImageBytes: 16777216, maxImagePixels: null, maxImageDimension: null, mediaTypes: null }, "imageLimits 就是宿主给的那些值，键名一字不差（宿主没给像素/边长/媒体类型 ⇒ null）");
eqJson(Object.keys(first.json.imageLimits).sort(), ["maxImageBytes", "maxImageDimension", "maxImagePixels", "maxImagesPerMessage", "maxMessageImageBytes", "mediaTypes"], "imageLimits 就带这六把（0.7.2 起含像素/单边闸门，0.7.4 起含 mediaTypes；再多就不许了）");
eqJson(first.json.imageLimits, readImageLimits(fakeCtx.get), "路由里的值与 readImageLimits 同一份逻辑（没有在 handler 里再写一遍读法）");

/* 0.9.11 t7 F9：新增键 attachmentNormalization（加法契约：老键一个不少、缺失为 null、脏值不 500、逐请求重读） */
ok(Object.prototype.hasOwnProperty.call(first.json, "attachmentNormalization"), "载荷里有 attachmentNormalization 这个键（客户端就靠它判「这张会不会被宿主压」）");
eqJson(first.json.attachmentNormalization, { maxPixels: 4194304, maxDimension: 8192, maxBytes: 4194304 }, "宿主给了归一化阈值 ⇒ 原样下发（键名一字不差；插件不写死那三个默认值）");
eqJson(Object.keys(first.json.attachmentNormalization).sort(), ["maxBytes", "maxDimension", "maxPixels"], "归一化就带这三把（再多就不许，防止有人把准入闸门塞进来）");
eqJson(first.json.attachmentNormalization, readNormalizationPolicy(fakeCtx.get), "载荷里的值与 readNormalizationPolicy 同一份读法（handler 里没有第二份实现）");
ok(first.json.imageLimits.maxImageBytes === 8388608 && first.json.attachmentNormalization.maxBytes === 4194304, "同一条载荷里两张表【并存且不同值】（准入 8 MiB vs 归一化 4 MiB —— 混用就是复测⑥ 那个现场的根因）");

attachmentsValue = { imageLimits: { maxImageBytes: 524288 } };
eq((await call(`${ROUTE_BASE}/client-config`, "GET")).json.imageLimits.maxImageBytes, 524288, "宿主把上限改小 ⇒ 下一次 GET 立刻跟着变（不是注册时定稿）");
/* 上面那次同时把 normalizationPolicy 撤掉 ⇒ 这一句同时证两张表各自逐请求重读、互不牵连 */
eq((await call(`${ROUTE_BASE}/client-config`, "GET")).json.attachmentNormalization, null, "宿主没有归一化那把 ⇒ null（客户端据此一律不抄剪贴板，不拿默认值兜底）");
eq((await call(`${ROUTE_BASE}/client-config`, "GET")).json.imageLimits.maxImageBytes, 524288, "同一次载荷里 imageLimits 仍在（两张表互不清零、互不兜底）");
attachmentsValue = { normalizationPolicy: { maxPixels: 2097152 } };
eqJson((await call(`${ROUTE_BASE}/client-config`, "GET")).json.attachmentNormalization, { maxPixels: 2097152, maxDimension: null, maxBytes: null }, "宿主只给一把归一化阈值 ⇒ 那一把透传、其余 null，且下一次 GET 立刻跟着变");
eq((await call(`${ROUTE_BASE}/client-config`, "GET")).json.imageLimits, null, "这一发宿主没给 imageLimits ⇒ null（新键的存在不影响老键的 null 语义）");
attachmentsValue = { normalizationPolicy: { maxPixels: "nope", maxBytes: 0 } };
const dirtyNormal = await call(`${ROUTE_BASE}/client-config`, "GET");
eq(dirtyNormal.status, 200, "宿主给脏的归一化值（字符串 / 0）⇒ 出口仍是 200（脏形状不能让配置出口失败）");
eq(dirtyNormal.json.attachmentNormalization, null, "脏的归一化值整体当「读不到」⇒ null（不是半张表、不是 0）");
attachmentsValue = {};
eq((await call(`${ROUTE_BASE}/client-config`, "GET")).json.imageLimits, null, "宿主没有 imageLimits ⇒ 载荷里是 null（客户端据此完全不预缩）");
attachmentsValue = { imageLimits: { maxImageBytes: "nope" } };
eq((await call(`${ROUTE_BASE}/client-config`, "GET")).json.imageLimits, null, "宿主给脏值 ⇒ null，且 200 不变（脏形状不能让配置出口失败）");

const noGetRoutes = [];
registerStatusRoutes({ effect: (fn) => { fn(); } }, { register: (route) => noGetRoutes.push(route) }, {}, fakeBus, store);
const noGetCall = async () => {
	const res = { statusCode: null, text: "", writeHead(status) { res.statusCode = status; }, end(data) { res.text = data === undefined ? "" : String(data); } };
	await noGetRoutes.find((route) => route.path === `${ROUTE_BASE}/client-config`).handler({ method: "GET", url: `${ROUTE_BASE}/client-config` }, res);
	return JSON.parse(res.text);
};
const legacy = await noGetCall();
eq(legacy.imageLimits, null, "ctx 没有 get（老宿主/老 ctx 形状）⇒ imageLimits 为 null，出口不炸");
eq(typeof legacy.galleryPosition, "string", "同一条载荷仍带 galleryPosition（新键是加法，不是替换）");
eq(typeof legacy.progressPosition, "string", "progressPosition 仍在");
eq(typeof legacy.baseUrl, "string", "baseUrl 仍在");
eq(typeof legacy.imageMp, "number", "imageMp 仍在（设置项没被这次改动挤掉）");
eq(typeof legacy.videoMp, "number", "videoMp 仍在");
eq(legacy.rewriteSavePath, true, "config.rewriteSavePath 仍照 config 回显");
ok(Object.keys(first.json).length >= Object.keys(legacy).length, "有 attachments 的载荷键数不少于没有 attachments 的（只多不少）");
eq(legacy.attachmentNormalization, null, "老 ctx 形状（连 get 都没有）⇒ attachmentNormalization 也是 null，出口不炸（客户端据此一律不动剪贴板）");
eqJson(Object.keys(legacy).sort(), Object.keys(await noGetCall()).sort(), "没有 get 的那条载荷键集合稳定（新键是加法：这一发也在，值为 null；不是条件性塞键）");
const notFound = await call(`${ROUTE_BASE}/client-config`, "POST");
eq(notFound.status, 405, "非 GET 仍 405（本次只加字段，没改方法闸门）");

/* ---------- 3. 源码级：上限不许硬编，也不许在插件里出现宿主那个字节数 ---------- */
const MIB_LITERAL = "20" + "971520"; // 拆开写：本文件自己也要能被下面这两条断言扫过
/* 注释里提这个数字是允许的（drag-shrink 块正是靠它讲清「上限不许自己定」），所以判硬编之前先剥注释。
   行注释只认行首/空白后面的 //，免得把字符串里的 https:// 后面整行当成注释剥掉、反而放过真正的硬编。 */
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|\s)\/\/[^\n]*/g, " ");
ok(!stripComments(STATUS_SRC).includes(MIB_LITERAL), "lib/routes/status.js 的代码里没有 20 MiB 那个字面量（上限只能从宿主读，注释里提它是为了说明为什么）");
ok(!stripComments(CLIENT_SRC).includes(MIB_LITERAL), "client/index.js 的代码里没有 20 MiB 那个字面量（预缩阈值只能来自 client-config 下发的 imageLimits）");
ok(STATUS_SRC.includes('readImageLimits((key) => ctx.get(key))'), "载荷用的就是那次同源读法（handler 每次请求现读）");
ok(STATUS_SRC.includes('attachmentNormalization: readNormalizationPolicy((key) => ctx.get(key))'), "归一化那张表也是每次请求现读、同一个读法出口（0.9.11 t7 F9）");
/* 拆开写：本文件自己也要能被这两条扫过。归一化那三个数是宿主的默认，不是插件的常量 —— */
const NORM_PIXELS_LITERAL = "419" + "4304";
const NORM_BYTES_LITERAL = "4 * 1024 * 1024";
ok(!stripComments(STATUS_SRC).includes(NORM_PIXELS_LITERAL), "lib/routes/status.js 的代码里没有 4 MP 那个字面量（归一化阈值只能从 ctx.attachments.normalizationPolicy 读，绝不把宿主的默认抄进插件）");
ok(!stripComments(CLIENT_SRC).includes(NORM_PIXELS_LITERAL), "client/index.js 的代码里没有 4 MP 那个字面量（客户端只用下发的表；读不到就不抄剪贴板）");

/* ---------- 4. 源码钉：客户端确实按下发的那把上限走（接线三段；行为在 verify-asset-drag-resize §11 真求值） ---------- */
const panelAt = CLIENT_SRC.indexOf("function AssetsPanel(");
const panelSlice = panelAt > 0 ? CLIENT_SRC.slice(panelAt, CLIENT_SRC.indexOf("\nfunction ", panelAt + 20)) : "";
ok(panelAt > 0 && panelSlice.length > 1000, "能切出资产面板那一段（下面三段接线要钉住，别日后被改回硬编阈值还没人发现）");
ok(panelSlice.includes('"/comfyui/client-config"'), "资产面板自己去读 §2 那条出口（上限不是编译期定死的数）");
ok(panelSlice.includes("payload.imageLimits"), "读的就是 imageLimits 这个键（键名跟服务端一字不差）");
ok(/payload && payload\.imageLimits \? payload\.imageLimits : null/.test(panelSlice), "读不到就留 null（不猜一个数兜底，跟 §1/§2 的 null 语义接得上）");
ok(/void prepareDragShrink\(item, blob\)/.test(panelSlice), "prefetchBlob 拿到原件当场预缩，且不挂进 prefetch 的 promise 链（void：预缩失败不能变成原件的失败）");
ok(panelSlice.includes("shrinkBlobForDrag("), "面板走的是那段纯函数（阈值判定与四档降级只有一份实现，不在面板里再写一遍）");
ok(/blobCache\.current\.get\(dragShrunkKey\(item\.path\)\)/.test(panelSlice), "startDrag 从副本键取现成的预缩件（dragstart 里不现场编、不 await）");
ok(/dragPreviewName\(item\.name, shrunk\.type\)/.test(panelSlice), "只有真缩过才换 -preview 名，扩展名跟实际编码走");
ok(/new File\(\[payload\], fileName/.test(panelSlice), "塞进 DataTransfer 的是选定的那份 payload（有副本用副本，没副本就是原图）");
ok(!stripComments(panelSlice).includes(MIB_LITERAL), "资产面板的代码里没有宿主那个字节数（客户端不自定阈值）");

/* ---------- 4b. 0.9.11 t7 F9：客户端确实按【两张表】分开判，且阈值不硬编 ---------- */
const t5At = CLIENT_SRC.indexOf("/* ---- 0.9.11 t5 原图路径引用");
const t5Slice = t5At > 0 ? CLIENT_SRC.slice(t5At, CLIENT_SRC.indexOf("/* ---- /0.9.11 t5 原图路径引用", t5At)) : "";
ok(t5At > 0 && t5Slice.length > 4000, "能切出原图路径引用那一段（F9 的判定与阈值读取都住在里面）");
ok(t5Slice.includes("attachmentNormalization"), "读的是下发的 attachmentNormalization 那个键（跟 §2 服务端一字不差；不是去读 imageLimits 冒充）");
ok(t5Slice.includes("assetPathRefCopyDecisionOf(") && t5Slice.includes("assetPathRefFactsOf("), "拖起手前先过纯判定（复制与否只有一份实现，行为在 verify-0.9.11-original-path §4b 真求值）");
ok(/if \(decision\.copy !== true\)/.test(t5Slice), "判定不放行就直接 return —— 不写剪贴板、不假装复制中（复测⑥ 抱怨的小图不再被打断）");
ok(!stripComments(t5Slice).includes("8192"), "原图路径引用那段里没有 8192 那个单边长默认（同上一条：宿主的默认不是插件的常量）");
ok(/policyBox:\s*assetPathRefPolicyBox/.test(CLIENT_SRC), "挂载处把阈值盒子交给观察器（装载时打一次、拖起手没打到再补一次）");
const bytesAttrCount = (CLIENT_SRC.match(/"data-asset-bytes":/g) ?? []).length;
ok(bytesAttrCount >= 4, `带拖拽闸门的那些 <img> 上带了 data-asset-bytes（现 ${bytesAttrCount} 处）—— 没有它就没法判「按字节会被压」，只能退回 unknown 不抄`);

for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
console.log(`${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
