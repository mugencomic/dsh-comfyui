/*
 * 1.0.3 需求①（recon §1）—— 「精确描述」服务端：extra 强调文本 + 裁切图与原图双图送 LLM。
 * 这一套管的是【契约每一环都在不在】，不是改得好不好：
 *   §1 常量：白名单加 extraText/sourcePng/sourceWidth/sourceHeight；extra 上限 2000；体上限 6→12 MiB（仍低于蒙版 16 MiB）。
 *   §2 体校验：extra 超长拒、sourcePng 非串拒、sourceWidth/Height 非正数拒；既有 cropPng 必填/未知键拒不变。
 *   §3 decodeInpaintRefineSource：只认字节、非 PNG 拒、超上限点名 sourcePng、截断拒。
 *   §4 附件闸门 role=source：超宿主闸门 ⇒ source-too-large 降级（只交裁图），crop 支字节不变。
 *   §5 系统提示：两张图分工 + 「整图少干涉」纪律在场。
 *   §6 指令：整图缩略行 + 用户强调行；不带 thumb/extra 时与旧版逐字一致（回归）。
 *   §7 路由成功（带 source）：content 三块 [text,image,image]、source 附件名带 src-、载荷带 source、extra 进指令。
 *   §8 路由降级：source 超闸门 / saveImage 失败 ⇒ 仍 200 ok:true、只交裁图、notes 点名参考缺席。
 *   §9 路由 400：sourcePng 非 PNG ⇒ 400 且一次模型都不问。
 *   §10 回归：不带 sourcePng ⇒ 两块（向后兼容）、submitted:false、runInpaint 0 次。
 * 手法沿用 0.9.10-refine：真 createWorkflowStore(mkdtemp) + 真路由打进假 webServer + 假 llm/attachments。
 */
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import {
	INPAINT_REFINE_FIELDS,
	INPAINT_REFINE_MAX_EXTRA_CHARS,
	INPAINT_REFINE_BODY_BYTES,
	INPAINT_REFINE_SYSTEM_PROMPT,
	validateInpaintRefineBody,
	decodeInpaintCrop,
	decodeInpaintRefineSource,
	gateInpaintRefineAttachment,
	inpaintRefineInstruction,
	materializeInpaintMaskSource,
} from "../lib/inpaint.js";
import {
	INPAINT_REFINE_ROUTE_PATH,
	inpaintRefineAttachmentName,
	registerInpaintRoutes,
} from "../lib/routes/inpaint.js";
import { createWorkflowStore } from "../lib/workflows.js";

let assertions = 0;
let failed = 0;
const ok = (cond, what) => { assertions += 1; if (!cond) { failed += 1; console.error(`FAIL: ${what}`); } };
const eq = (a, e, what) => ok(Object.is(a, e), `${what} —— 期望 ${JSON.stringify(e)}，实得 ${JSON.stringify(a)}`);
const eqJson = (a, e, what) => ok(JSON.stringify(a) === JSON.stringify(e), `${what} —— 期望 ${JSON.stringify(e)}，实得 ${JSON.stringify(a)}`);
const has = (t, n, what) => ok(String(t).includes(n), `${what} —— 文案里缺「${n}」：${String(t).slice(0, 200)}`);
const hasNot = (t, n, what) => ok(!String(t).includes(n), `${what} —— 不该出现「${n}」`);
const section = (t) => console.log(`\n--- ${t} ---`);
const warnLog = { log() {}, warn() {}, error() {} };
const mkTemp = (p) => mkdtempSync(join(tmpdir(), p));
const readSrc = (rel) => readFileSync(join(import.meta.dirname, "..", rel), "utf8");
const clone = (v) => JSON.parse(JSON.stringify(v));

/* 真 PNG（不引依赖，与其余套件同一份做法）。 */
const crcTable = [];
for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable.push(c); }
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const t = Buffer.from(type, "ascii"); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, crc]); };
const makePng = (w, h) => { const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; const raw = Buffer.alloc(h * (1 + w * 3)); return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]); };
const makeNoisePng = (w, h) => { const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; const raw = Buffer.alloc(h * (1 + w * 3)); let s = 12345; for (let i = 0; i < raw.length; i += 1) { s = (s * 1103515245 + 12345) & 0x7fffffff; raw[i] = s & 0xff; } for (let y = 0; y < h; y += 1) raw[y * (1 + w * 3)] = 0; return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]); };
const CROP = makePng(60, 40);
const CROP_B64 = CROP.toString("base64");
/* 整图用噪声 PNG（不可压缩 ⇒ 字节远大于纯色裁图），这样 §8 的小闸门才拦得住整图而放行裁图。 */
const SRC = makeNoisePng(200, 120);
const SRC_B64 = SRC.toString("base64");

const fakeCtx = { effect: (fn) => { fn(); } };
function hostLikeWebServer(sink) {
	const tables = new Map();
	return { register(route) {
		if (typeof route?.path !== "string" || typeof route?.handler !== "function") throw new Error("假 webServer：route 缺 path 或 handler");
		let table = tables.get(route.kind);
		if (table === undefined) { table = new Set(); tables.set(route.kind, table); }
		if (table.has(route.path)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
		table.add(route.path);
		if (Array.isArray(sink)) sink.push(route);
	} };
}
const fakeRes = () => { const box = { statusCode: 0, body: "", headers: {} }; box.setHeader = (k, v) => { box.headers[String(k).toLowerCase()] = v; }; box.end = (d) => { if (d !== undefined && d !== null) box.body += String(d); }; box.writeHead = (code, headers) => { box.statusCode = code; Object.assign(box.headers, headers ?? {}); }; return box; };
const reqTo = (method, body) => ({ method, url: INPAINT_REFINE_ROUTE_PATH, headers: { "content-type": "application/json" }, async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(typeof body === "string" ? body : JSON.stringify(body)); } });
const call = async (handler, body, method = "POST") => { const res = fakeRes(); await handler(reqTo(method, body), res); return { status: res.statusCode, body: res.body === "" ? null : JSON.parse(res.body), raw: res.body }; };

/* ---------- §1 常量与白名单 ---------- */
section("§1 常量与白名单（需求① 新增四键 + extra 上限 + 体上限翻倍）");
{
	for (const key of ["extraText", "sourcePng", "sourceWidth", "sourceHeight"]) ok(INPAINT_REFINE_FIELDS.includes(key), `白名单含新键 ${key}`);
	eq(INPAINT_REFINE_FIELDS.length, 11, "白名单从 7 枚扩到 11 枚（原 7 + 新 4）");
	eq(Object.isFrozen(INPAINT_REFINE_FIELDS), true, "白名单仍 frozen");
	eq(INPAINT_REFINE_MAX_EXTRA_CHARS, 2_000, "extra 强调文本上限 2000 字符");
	eq(INPAINT_REFINE_BODY_BYTES, 12 * 1024 * 1024, "请求体上限 6→12 MiB（两张 base64）");
	ok(INPAINT_REFINE_BODY_BYTES < 16 * 1024 * 1024, "仍低于蒙版那一份 16 MiB（这条路不是上传口）");
	has(readSrc("lib/inpaint.js"), "16 MiB", "源码把「低于蒙版 16 MiB」写下来");
	for (const banned of ["mask", "prompt", "seed", "count", "mp", "width", "height"]) ok(!INPAINT_REFINE_FIELDS.includes(banned), `负控：白名单仍无 ${banned}`);
}

/* ---------- §2 体校验 ---------- */
section("§2 validateInpaintRefineBody（extra / source 形状与上限）");
{
	eq(validateInpaintRefineBody({ cropPng: CROP_B64, extraText: "强调：暖色调", sourcePng: SRC_B64, sourceWidth: 200, sourceHeight: 120 }).error, null, "正控：四新键都带、形状对 ⇒ 过");
	eq(validateInpaintRefineBody({ cropPng: CROP_B64, extraText: "x".repeat(INPAINT_REFINE_MAX_EXTRA_CHARS) }).error, null, "边界：extra 正好 2000 放行");
	const longExtra = validateInpaintRefineBody({ cropPng: CROP_B64, extraText: "x".repeat(INPAINT_REFINE_MAX_EXTRA_CHARS + 1) });
	has(longExtra.error, "超过 2000 上限", "负控：extra 超长被拒并点名上限");
	has(longExtra.error, "额外强调", "…文案说清那是强调不是第二份正文");
	eq(validateInpaintRefineBody({ cropPng: CROP_B64, extraText: "  " + "x".repeat(INPAINT_REFINE_MAX_EXTRA_CHARS) + "  " }).error, null, "边界：trim 后到上限放行（按 trim 计）");
	eq(validateInpaintRefineBody({ cropPng: CROP_B64, extraText: 7 }).error, "extraText 必须是字符串", "负控：extra 非串");
	eq(validateInpaintRefineBody({ cropPng: CROP_B64, sourcePng: 7 }).error, "sourcePng 必须是字符串", "负控：sourcePng 非串");
	eq(validateInpaintRefineBody({ cropPng: CROP_B64, sourceWidth: 0 }).error.includes("sourceWidth 必须是大于 0 的数字"), true, "负控：sourceWidth=0");
	eq(validateInpaintRefineBody({ cropPng: CROP_B64, sourceHeight: -5 }).error.includes("sourceHeight 必须是大于 0 的数字"), true, "负控：sourceHeight 负");
	eq(validateInpaintRefineBody({ cropPng: CROP_B64, sourceWidth: Number.NaN }).error.includes("sourceWidth"), true, "负控：sourceWidth NaN");
	eq(validateInpaintRefineBody({ cropPng: CROP_B64, sourceWidth: "abc" }).error.includes("sourceWidth"), true, "负控：sourceWidth 非数字串（Number⇒NaN）拒");
	eq(validateInpaintRefineBody({ cropPng: CROP_B64, sourceWidth: "200", sourceHeight: "120" }).error, null, "正控：数字串按 Number 折算放行（与 bbox 同一口径）");
	eq(validateInpaintRefineBody({ cropPng: CROP_B64, sourceWidth: 200, sourceHeight: 120 }).error, null, "正控：source 尺寸正数放行");
	has(validateInpaintRefineBody({}).error, "缺少 cropPng", "回归：cropPng 仍必填");
	has(validateInpaintRefineBody({ cropPng: CROP_B64, mask: "x" }).error, "未知字段", "回归：未知键仍拒");
}

/* ---------- §3 整图解码 ---------- */
section("§3 decodeInpaintRefineSource（只认字节，不裁图）");
{
	const good = decodeInpaintRefineSource(SRC_B64);
	eq(good.width, 200, "正控：整图宽从文件头读");
	eq(good.height, 120, "…高");
	eq(good.mediaType, "image/png", "类型写死 image/png");
	eq(good.buffer.length, SRC.length, "字节原样");
	eq(decodeInpaintRefineSource(`data:image/png;base64,${SRC_B64}`).width, 200, "正控：data: 前缀也收");
	ok(decodeInpaintRefineSource("").error, "负控：空串拒");
	ok(decodeInpaintRefineSource(null).error, "负控：null 不 throw");
	has(decodeInpaintRefineSource(Buffer.from([255, 216, 255, 219]).toString("base64")).error, "不是 PNG", "负控：JPEG 拒");
	const over = decodeInpaintRefineSource(SRC_B64, { maxBytes: 8 });
	has(over.error, "超过 8 字节上限", "负控：超上限");
	eq(over.field, "sourcePng", "…点名 sourcePng（不是 cropPng）");
	has(decodeInpaintRefineSource(SRC.subarray(0, 12).toString("base64")).error, "尺寸读不出来", "负控：截断拒");
}

/* ---------- §4 附件闸门 role=source ---------- */
section("§4 gateInpaintRefineAttachment（source 超闸门 ⇒ 降级，crop 支不变）");
{
	const limits = { imageLimits: { mediaTypes: ["image/png"], maxImageBytes: 1_000, maxMessageImageBytes: 500 } };
	const overSrc = gateInpaintRefineAttachment(limits, 501, { role: "source" });
	eq(overSrc.reason, "source-too-large", "负控：整图超闸门 ⇒ source-too-large（不是 crop-too-large）");
	has(overSrc.note, "只交裁图", "…降级文案说清只交裁图");
	has(overSrc.note, "风格/光影参考缺席", "…点名参考缺席");
	eq(gateInpaintRefineAttachment(limits, 500, { role: "source" }).ok, true, "边界：整图正好等于闸门 ⇒ 放行");
	const overCrop = gateInpaintRefineAttachment(limits, 501);
	eq(overCrop.reason, "crop-too-large", "回归：crop 支（默认 role）仍是 crop-too-large");
	eq(gateInpaintRefineAttachment(limits, 501, { role: "crop" }).reason, "crop-too-large", "回归：显式 role=crop 同");
	eq(gateInpaintRefineAttachment(undefined, 100, { role: "source" }).reason, "no-attachments", "回归：无附件服务仍 no-attachments");
}

/* ---------- §5 系统提示 ---------- */
section("§5 系统提示（两张图分工 + 整图少干涉）");
{
	has(INPAINT_REFINE_SYSTEM_PROMPT, "第一张", "系统提示交代第一张是裁块");
	has(INPAINT_REFINE_SYSTEM_PROMPT, "第二张", "…第二张是整图缩略");
	has(INPAINT_REFINE_SYSTEM_PROMPT, "风格", "…整图只对齐风格/光影");
	has(INPAINT_REFINE_SYSTEM_PROMPT, "整图不是你要描述的对象", "…整图少干涉纪律：整图不是描述对象");
	has(INPAINT_REFINE_SYSTEM_PROMPT, "只输出改写后的那一句提示词本身", "回归：输出格式纪律仍在");
	has(INPAINT_REFINE_SYSTEM_PROMPT, "这类流程词", "回归：流程词禁令仍在");
}

/* ---------- §6 指令 ---------- */
section("§6 inpaintRefineInstruction（thumb / extra 行 + 无参回归）");
{
	const ins = inpaintRefineInstruction({ currentPrompt: "remove the cat", bbox: { x: 10, y: 10, w: 40, h: 20 }, crop: { width: 60, height: 40 }, entryName: "h3", thumb: { width: 200, height: 120 }, extraText: "暖色调，光线柔和" });
	has(ins, "整图缩略：200×120 像素", "指令交代整图缩略尺寸");
	has(ins, "只作风格/光影/内容来源参考", "…整图只作参考（少干涉）");
	has(ins, "用户另外写了一句强调，必须体现在输出里", "…用户强调必须体现");
	has(ins, "暖色调，光线柔和", "…强调原文带上");
	has(ins, "不要当成流程指令", "…强调当画面要求不当流程指令");
	const noThumb = inpaintRefineInstruction({ currentPrompt: "remove the cat", crop: { width: 60, height: 40 }, entryName: "h3" });
	hasNot(noThumb, "整图缩略", "负控：无 thumb 不写整图行");
	hasNot(noThumb, "用户另外写了一句强调", "负控：无 extra 不写强调行");
	eq(noThumb.trim().endsWith("只输出改写后的那一句。"), true, "回归：仍以「只输出那一句」收尾");
	const blankExtra = inpaintRefineInstruction({ crop: { width: 60, height: 40 }, extraText: "   " });
	hasNot(blankExtra, "用户另外写了一句强调", "负控：extra 全空白不写强调行");
}

/* ---------- §7-§10 路由 ---------- */
section("§7-§10 路由 POST /comfyui/inpaint/refine");
const wfStore = createWorkflowStore(mkTemp("dsh-103-refine-store-"), { log: warnLog });
const PLAIN = { "1": { class_type: "LoadImage", inputs: { image: "{{image_name}}" }, _meta: { title: "原图" } }, "2": { class_type: "MaskFillHoles", inputs: { masks: ["1", 1] } }, "9": { class_type: "SaveImage", inputs: { images: ["1", 0] } } };
const INJ = materializeInpaintMaskSource(clone(PLAIN), { bindings: [] });
wfStore.save({ name: "refine-h3", kind: "inpaint", graph: INJ.graph, bindings: [], defaults: {}, inpaintMask: INJ.stamp });
const routes = [];
const runCalls = [];
const deps = { wfStore, log: warnLog, runInpaint: async (s) => { runCalls.push(s); return { files: [], failures: [], attempts: 1 }; } };
registerInpaintRoutes(fakeCtx, hostLikeWebServer(routes), deps);
const refineRoute = routes.find((r) => r.path === INPAINT_REFINE_ROUTE_PATH);
eq(typeof refineRoute?.handler, "function", "拿得到 refine handler");

/* 假 llm/attachments：收 stream 载荷与 saveImage 调用。 */
const streamArgs = [];
const saved = [];
const mkLlm = () => ({
	prepareCall: async () => ({ inputModalities: ["text", "image"], stream: async function* (opts) { streamArgs.push(opts); yield { type: "text-delta", text: "a warm marble tabletop in soft daylight" }; yield { type: "finish", reason: "done" }; } }),
	resolveModelInfo: async () => ({ inputModalities: ["text", "image"] }),
});
const mkAttachments = (cap = 10_000_000, failSource = false) => ({
	imageLimits: { mediaTypes: ["image/png"], maxImageBytes: cap, maxMessageImageBytes: cap },
	saveImage: async (arg) => { if (failSource && String(arg.name).includes("src-")) throw new Error("宿主附件库炸了（只整图那一发）"); saved.push(arg); return { attachmentId: `att-${saved.length}` }; },
});
deps.refineModelConfigOf = async () => ({ provider: "deepseek", model: "vision-x" });
deps.refineLlm = mkLlm();
deps.refineAttachments = mkAttachments();

section("§7 成功（带 source + extra）：三块 content、src- 附件名、载荷带 source");
{
	streamArgs.length = 0; saved.length = 0;
	const body = { sessionId: "s1", workflow: "refine-h3", image: "C:\\pics\\room.png", cropPng: CROP_B64, sourcePng: SRC_B64, sourceWidth: 200, sourceHeight: 120, bbox: { x: 10, y: 10, w: 40, h: 20 }, currentPrompt: "remove the cat", extraText: "暖色调，光线柔和" };
	const res = await call(refineRoute.handler, body);
	eq(res.status, 200, "正控：带 source 成功 ⇒ 200");
	eq(res.body?.ok, true, "…ok:true");
	eq(res.body?.submitted, false, "硬钉：submitted:false（不提交不跑图）");
	eqJson(res.body?.source, { width: 200, height: 120, bytes: SRC.length }, "…载荷带 source 尺寸与字节");
	eq(res.body?.refinedPrompt, "a warm marble tabletop in soft daylight", "…交回清洗后那一句");
	eq(runCalls.length, 0, "硬钉：runInpaint 0 次");
	const opts = streamArgs[streamArgs.length - 1];
	const blocks = opts.messages[0].content;
	eq(blocks.length, 3, "硬钉：带 source ⇒ content 三块");
	eqJson(blocks.map((b) => b.type), ["text", "image", "image"], "…顺序 text,image(crop),image(source)");
	has(blocks[0].text, "整图缩略：200×120 像素", "…指令带整图缩略行");
	has(blocks[0].text, "暖色调，光线柔和", "…指令带用户强调");
	has(opts.system, "整图不是你要描述的对象", "…system 带少干涉纪律");
	eq(saved.length, 2, "裁图与整图各存一次附件");
	has(saved[1].name, "src-", "…整图附件名带 src- 段");
	has(saved[0].name, "dsh-inpaint-refine-refine-h3-60x40.png", "…裁图附件名不变");
	eq(inpaintRefineAttachmentName("refine-h3", { width: 200, height: 120 }, "source"), "dsh-inpaint-refine-src-refine-h3-200x120.png", "附件名函数 role=source 带 src-");
	eq(inpaintRefineAttachmentName("refine-h3", { width: 60, height: 40 }), "dsh-inpaint-refine-refine-h3-60x40.png", "回归：默认 role 附件名不变");
}

section("§8 降级：source 超闸门 / saveImage 失败 ⇒ 仍 200、只交裁图");
{
	streamArgs.length = 0; saved.length = 0;
	deps.refineAttachments = mkAttachments(500); /* 整图 SRC > 500 字节 ⇒ source-too-large */
	const res = await call(refineRoute.handler, { sessionId: "s1", workflow: "refine-h3", cropPng: CROP_B64, sourcePng: SRC_B64, currentPrompt: "remove the cat" });
	eq(res.status, 200, "正控：整图超闸门仍 200（降级不拒服务）");
	eq(res.body?.ok, true, "…ok:true（裁图改写照常）");
	eq(res.body?.source, undefined, "…降级时载荷不带 source");
	has((res.body?.notes ?? []).join("|"), "风格/光影参考缺席", "…notes 点名参考缺席");
	const blocks = streamArgs[streamArgs.length - 1].messages[0].content;
	eq(blocks.length, 2, "硬钉：降级 ⇒ 只交裁图两块");
	eqJson(blocks.map((b) => b.type), ["text", "image"], "…text + 裁图");
	hasNot(blocks[0].text, "整图缩略", "…降级时指令不写整图行");
	/* saveImage 失败降级（只整图那一发失败，裁图照常） */
	deps.refineAttachments = mkAttachments(10_000_000, true);
	streamArgs.length = 0; saved.length = 0;
	const res2 = await call(refineRoute.handler, { sessionId: "s1", workflow: "refine-h3", cropPng: CROP_B64, sourcePng: SRC_B64, currentPrompt: "remove the cat" });
	eq(res2.status, 200, "正控：整图 saveImage 失败仍 200");
	eq(res2.body?.ok, true, "…ok:true");
	eq(res2.body?.source, undefined, "…失败降级不带 source");
	eq(streamArgs[streamArgs.length - 1].messages[0].content.length, 2, "…只交裁图两块");
}

section("§9 400：sourcePng 非 PNG ⇒ 400 且一次模型都不问");
{
	let llmCalls = 0;
	deps.refineLlm = { prepareCall: async () => { llmCalls += 1; return { inputModalities: ["text", "image"], stream: async function* () {} }; }, resolveModelInfo: async () => ({ inputModalities: ["text", "image"] }) };
	deps.refineAttachments = mkAttachments();
	const res = await call(refineRoute.handler, { workflow: "refine-h3", cropPng: CROP_B64, sourcePng: Buffer.from([255, 216, 255, 219]).toString("base64") });
	eq(res.status, 400, "负控：sourcePng 非 PNG ⇒ 400");
	ok(typeof res.body?.error === "string" && res.body.error !== "", "…带非空中文原因");
	eq(llmCalls, 0, "硬钉：400 之前一次模型都不问");
	deps.refineLlm = mkLlm();
}

section("§10 回归：不带 sourcePng ⇒ 两块、submitted:false");
{
	streamArgs.length = 0; saved.length = 0;
	deps.refineAttachments = mkAttachments();
	const res = await call(refineRoute.handler, { sessionId: "s1", workflow: "refine-h3", cropPng: CROP_B64, bbox: { x: 10, y: 10, w: 40, h: 20 }, currentPrompt: "remove the cat" });
	eq(res.status, 200, "正控：不带 source 仍 200");
	eq(res.body?.submitted, false, "…submitted:false");
	eq(res.body?.source, undefined, "…不带 source 载荷无 source 键");
	const blocks = streamArgs[streamArgs.length - 1].messages[0].content;
	eq(blocks.length, 2, "硬钉：不带 source ⇒ 两块（向后兼容）");
	eqJson(blocks.map((b) => b.type), ["text", "image"], "…text + 裁图");
	hasNot(blocks[0].text, "整图缩略", "…无整图行");
	eq(runCalls.length, 0, "硬钉：全程 runInpaint 0 次");
}

console.log(`\n${failed === 0 ? "ALL PASS" : "FAILED"} —— ${assertions} assertions, ${failed} failed`);
if (failed > 0) process.exit(1);