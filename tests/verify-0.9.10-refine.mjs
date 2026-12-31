/*
 * 0.9.10 需求③④（recon R4）—— 局部重绘蒙版编辑预览里那颗「精确描述」。
 * 这一套管的是【这条链的每一环都在不在】，不是效果好不好：
 *   §1-§7  lib/inpaint.js ⑤：请求白名单、裁图解码、附件闸门、交给模型的纪律、回执清洗、载荷形状；
 *   §8     index.js 那份 sessionId → agent 的账本（路由只能读「这次会话正在用的那份模型」，绝不猜默认）；
 *   §9-§12 lib/routes/inpaint.js 的 POST /comfyui/inpaint/refine：注册形状、400 族（且 400 之前一次模型都不问）、
 *          成功载荷（submitted:false、runInpaint 一次都没被调）、降级族（全 200 + ok:false + 原因）、并发 409；
 *   §13-§15 client/index.js：外接矩形 + 四边外扩 20px 的算术（含贴边与空蒙版）、请求体白名单与服务端一字对齐、
 *          卡片那条流程的钉子（不 POST /run、失败保留原句、成功后写回并把蒙版复制进新编辑区）。
 * 手法沿用 0.9.6/0.9.7 那几套：真 createWorkflowStore(mkdtemp) + 真路由打进假 webServer + 假 llm/attachments；
 * 客户端那几枚纯函数按区域切片取源码、注入桩后当场执行（浏览器代码在 node 里跑不了 DOM）。
 */
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import {
	INPAINT_REFINE_FIELDS,
	INPAINT_REFINE_PAD_PX,
	INPAINT_REFINE_MAX_PROMPT_CHARS,
	INPAINT_REFINE_MAX_RESULT_CHARS,
	INPAINT_REFINE_BODY_BYTES,
	INPAINT_REFINE_SYSTEM_PROMPT,
	validateInpaintRefineBody,
	decodeInpaintCrop,
	gateInpaintRefineAttachment,
	inpaintRefineInstruction,
	cleanInpaintRefineResponse,
	inpaintRefineFailure,
	inpaintRefinePayload,
	materializeInpaintMaskSource,
} from "../lib/inpaint.js";
import {
	INPAINT_BOARD_ROUTE_PATH,
	INPAINT_MASK_ROUTE_PATH,
	INPAINT_REFINE_ROUTE_PATH,
	INPAINT_RUN_ROUTE_PATH,
	INPAINT_REFINE_TIMEOUT_MS,
	inpaintRefineAttachmentName,
	resolveInpaintEntry,
	registerInpaintRoutes,
} from "../lib/routes/inpaint.js";
import { createWorkflowStore } from "../lib/workflows.js";
import {
	REFINE_AGENT_LEDGER_CAP,
	refineAgentKeyOf,
	rememberRefineAgent,
	forgetRefineAgent,
	refineModelConfigOf,
} from "../index.js";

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
const has = (text, needle, what) => ok(String(text).includes(needle), `${what} —— 文案里缺「${needle}」：${String(text).slice(0, 200)}`);
const hasNot = (text, needle, what) => ok(!String(text).includes(needle), `${what} —— 不该出现「${needle}」`);
const section = (t) => console.log(`\n--- ${t} ---`);
const quiet = { log() {}, warn() {}, error() {} };
const warnLines = [];
const warnLog = { log() {}, warn(m) { warnLines.push(String(m)); }, error(m) { warnLines.push(String(m)); } };
const tmpDirs = [];
const mkTemp = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
};
const readSrc = (rel) => readFileSync(join(import.meta.dirname, "..", rel), "utf8");
const countOf = (text, needle) => String(text).split(needle).length - 1;
const clone = (value) => JSON.parse(JSON.stringify(value));

/* 一张能过 readImageSize 的真 PNG（与 0.9.6/0.9.7 其余套件同一份做法，不引依赖）。 */
const crcTable = [];
for (let n = 0; n < 256; n += 1) {
	let c = n;
	for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	crcTable.push(c);
}
const crc32 = (buf) => {
	let c = 0xffffffff;
	for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length);
	const t = Buffer.from(type, "ascii");
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
	return Buffer.concat([len, t, data, crc]);
};
const makePng = (w, h) => {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0);
	ihdr.writeUInt32BE(h, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	const raw = Buffer.alloc(h * (1 + w * 3));
	for (let y = 0; y < h; y += 1) raw[y * (1 + w * 3)] = 0;
	return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
};
const PNG_60x40 = makePng(60, 40);
const PNG_B64 = PNG_60x40.toString("base64");

/* 假 webServer / 假 res / 假 req：与宿主同语义（(kind,path) 查重会 throw）。 */
const fakeCtx = { effect: (fn) => { fn(); } };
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
const fakeRes = () => {
	const box = { statusCode: 0, body: "", headers: {} };
	box.setHeader = (k, v) => { box.headers[String(k).toLowerCase()] = v; };
	box.end = (data) => { if (data !== undefined && data !== null) box.body += String(data); };
	box.writeHead = (code, headers) => { box.statusCode = code; Object.assign(box.headers, headers ?? {}); };
	return box;
};
const refineReqTo = (method, body, url = INPAINT_REFINE_ROUTE_PATH) => ({
	method,
	url,
	headers: { "content-type": "application/json" },
	async *[Symbol.asyncIterator]() {
		if (body !== undefined) yield Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
	},
});
const callRefine = async (handler, body, method = "POST") => {
	const res = fakeRes();
	await handler(refineReqTo(method, body), res);
	return { status: res.statusCode, body: res.body === "" ? null : JSON.parse(res.body), raw: res.body };
};

/* ---------- §1 常量与白名单 ---------- */
section("§1 常量与白名单");
{
	/* 1.0.3 需求③（t3/t4）：白名单从 7 枚长到 11 枚 —— 多了 extraText（「精准描述补充」那格，单行 input）与
	   sourcePng/sourceWidth/sourceHeight（原图缩略来源三件，服务端据此自己按 bbox 重裁，客户端不再上传第二份 crop）。
	   「多一枚都算越界」的原意没变：下面 :165 那批负控（mask/prompt/seed/count/mp/width/height/aspectRatio/mode/padsPx）
	   一字未动 ⇒ 新增的四枚都是【只读描述性】字段，没有一枚是几何或生成参数。 */
	eqJson([...INPAINT_REFINE_FIELDS], ["sessionId", "workflow", "image", "cropPng", "bbox", "currentPrompt", "maskPath", "extraText", "sourcePng", "sourceWidth", "sourceHeight"], "refine 的字段白名单就是这 11 枚（多一枚都算越界）");
	eq(Object.isFrozen(INPAINT_REFINE_FIELDS), true, "白名单是 frozen（测试之外也别偷偷加键）");
	eq(INPAINT_REFINE_PAD_PX, 20, "外扩口径 = recon 需求③ 写的 20px（用户点名的那个数）");
	eq(INPAINT_REFINE_MAX_PROMPT_CHARS, 4_000, "带上去的原提示词上限");
	eq(INPAINT_REFINE_MAX_RESULT_CHARS, 1_200, "模型交回的提示词上限（面板与 comfy_inpaint 的 prompt 不被撑爆）");
	/* 1.0.3：体上限 6 MiB → 12 MiB。原因是这一发现在除了 cropPng 还要带 sourcePng（原图 base64），一发装两幅图。
	   下一枚负控照旧钉死「仍低于蒙版上传那一份 16 MiB」⇒ 「这条路不是上传口」的原意未松，只是别把两幅图的量算成一幅。 */
	eq(INPAINT_REFINE_BODY_BYTES, 12 * 1024 * 1024, "请求体上限 12 MiB（1.0.3 起一发带 cropPng + sourcePng 两幅）");
	ok(INPAINT_REFINE_BODY_BYTES < 16 * 1024 * 1024, "refine 的体上限【低于】蒙版那一份 16 MiB ⇒ 这条路不是上传口");
	has(readSrc("lib/inpaint.js"), "16 MiB", "源码里把「低于蒙版那一份 16 MiB」这件事写下来了（不是只靠数字碰巧小）");
	for (const banned of ["mask", "prompt", "seed", "count", "mp", "width", "height", "aspectRatio", "mode", "padsPx"]) {
		ok(!INPAINT_REFINE_FIELDS.includes(banned), `负控：白名单里没有 ${banned}（这条不提交、不跑图，也不收几何/生成参数）`);
	}
}

/* ---------- §2 体校验 ---------- */
section("§2 validateInpaintRefineBody（形状 + 白名单）");
{
	const good = { sessionId: "sess-1", workflow: "h3", image: "C:\\a\\b.png", cropPng: PNG_B64, bbox: { x: 10, y: 10, w: 40, h: 20 }, currentPrompt: "remove the cat", maskPath: "inpaint/m.png" };
	eq(validateInpaintRefineBody(good).error, null, "正控：七个允许字段都带、形状对 ⇒ 过");
	eq(validateInpaintRefineBody({ cropPng: PNG_B64 }).error, null, "正控：只带 cropPng 也过（其余字段是可选的）");
	eq(validateInpaintRefineBody(null).error, "请求体必须是 JSON 对象", "负控：null ⇒ 400 语义");
	eq(validateInpaintRefineBody("x").error, "请求体必须是 JSON 对象", "负控：字符串");
	eq(validateInpaintRefineBody([]).error, "请求体必须是 JSON 对象", "负控：数组");
	const unknown = validateInpaintRefineBody({ cropPng: PNG_B64, mask: "x", prompt: "y", seed: 7, count: 3, width: 512 });
	has(unknown.error, "未知字段", "负控：带外字段被点名");
	for (const key of ["mask", "prompt", "seed", "count", "width"]) has(unknown.error, key, `…并且逐个列出（${key}）`);
	has(unknown.error, "不提交也不跑图", "400 顺手解释为什么没有这些键（这条路只换一句提示词）");
	eq(validateInpaintRefineBody({ cropPng: 7 }).error, "cropPng 必须是字符串", "负控：cropPng 非字符串");
	has(validateInpaintRefineBody({}).error, "缺少 cropPng", "负控：没有裁图就没有可看的东西");
	has(validateInpaintRefineBody({ cropPng: "   " }).error, "缺少 cropPng", "负控：空白串也算没带");
	has(validateInpaintRefineBody({ cropPng: "" }).error, "插件服务端不做逐像素解码", "拒句把「这一刀只能浏览器来裁」写成理由（用户能看懂为什么）");
	eq(validateInpaintRefineBody({ cropPng: PNG_B64, sessionId: 7 }).error, "sessionId 必须是字符串", "负控：sessionId 非字符串");
	eq(validateInpaintRefineBody({ cropPng: PNG_B64, currentPrompt: 7 }).error, "currentPrompt 必须是字符串", "负控：currentPrompt 非字符串");
	const long = validateInpaintRefineBody({ cropPng: PNG_B64, currentPrompt: "a".repeat(INPAINT_REFINE_MAX_PROMPT_CHARS + 1) });
	has(long.error, `超过 ${INPAINT_REFINE_MAX_PROMPT_CHARS} 上限`, "负控：原提示词超长被拒并点名上限");
	eq(validateInpaintRefineBody({ cropPng: PNG_B64, currentPrompt: "a".repeat(INPAINT_REFINE_MAX_PROMPT_CHARS) }).error, null, "边界：正好到上限放行（别把边界钉成误拒）");
	eq(validateInpaintRefineBody({ cropPng: PNG_B64, bbox: "10,10" }).error, "bbox 必须是 {x,y,w,h} 对象（蒙版白色部分在【原图坐标系】里的最小外接矩形；不带也可以，插件只是不给模型交代位置）", "负控：bbox 是字符串");
	eq(validateInpaintRefineBody({ cropPng: PNG_B64, bbox: [1, 2, 3, 4] }).error.includes("bbox 必须是"), true, "负控：bbox 是数组");
	has(validateInpaintRefineBody({ cropPng: PNG_B64, bbox: { x: -1, y: 0, w: 4, h: 4 } }).error, "bbox.x 必须是非负数字", "负控：x 负数");
	has(validateInpaintRefineBody({ cropPng: PNG_B64, bbox: { x: 0, y: 0, w: 4, h: Number.NaN } }).error, "bbox.h 必须是非负数字", "负控：h 是 NaN");
	has(validateInpaintRefineBody({ cropPng: PNG_B64, bbox: { x: 0, y: 0 } }).error, "bbox.w 必须是非负数字", "负控：缺 w/h 也算形状不对（不默认成 0）");
	has(validateInpaintRefineBody({ cropPng: PNG_B64, bbox: { x: 0, y: 0, w: 0, h: 5 } }).error, "bbox.w / bbox.h 必须大于 0", "负控：0 宽高 ⇒ 白色蒙版没一个像素就不该按");
	eq(validateInpaintRefineBody({ cropPng: PNG_B64, bbox: null }).error, null, "正控：bbox 显式 null ⇒ 可以（插件只是不给模型交代位置）");
}

/* ---------- §3 裁图解码 ---------- */
section("§3 decodeInpaintCrop（服务端只认字节，不裁图）");
{
	const bare = decodeInpaintCrop(PNG_B64);
	eq(bare.width, 60, "正控：裸 base64 的 PNG 解出宽");
	eq(bare.height, 40, "…高也从文件头读（不解码像素）");
	eq(bare.mediaType, "image/png", "交出去的类型写死 image/png");
	eq(bare.buffer.length, PNG_60x40.length, "字节长度原样（附件闸门按这个数判）");
	const prefixed = decodeInpaintCrop(`data:image/png;base64,${PNG_B64}`);
	eq(prefixed.width, 60, "正控：data: 前缀也收（卡片两种写法都不炸）");
	eq(decodeInpaintCrop("").error.startsWith("缺少 cropPng"), true, "负控：空串");
	eq(decodeInpaintCrop("!!!!").error.includes("0 字节"), true, "负控：解出来 0 字节");
	const jpeg = Buffer.concat([Buffer.from([255, 216, 255, 219]), Buffer.alloc(32, 7)]);
	has(decodeInpaintCrop(jpeg.toString("base64")).error, "不是 PNG（文件头不对）", "负控：JPEG 字节被拒（点名 PNG 与文件头，用户知道是卡片的导出错了）");
	has(decodeInpaintCrop(Buffer.from("<svg xmlns=...").toString("base64")).error, "不是 PNG", "负控：SVG/文本混进来同样拒");
	const tiny = decodeInpaintCrop(PNG_B64, { maxBytes: 8 });
	has(tiny.error, "超过 8 字节上限", "正控：字节上限按调用方给的数判（夹具用小上限）");
	eq(tiny.field, "cropPng", "…并点名是哪个字段");
	has(tiny.error, "不该比整图还大", "上限的文案解释为什么（别把这条路当上传口）");
	const truncated = decodeInpaintCrop(PNG_60x40.subarray(0, 12).toString("base64"));
	has(truncated.error, "尺寸读不出来", "负控：文件头对但被截断 ⇒ 尺寸读不出来（不是当成 0×0 继续走）");
	eq(decodeInpaintCrop(null).error.startsWith("缺少 cropPng"), true, "负控：null 不 throw");
}

/* ---------- §4 附件闸门 ---------- */
section("§4 gateInpaintRefineAttachment（闸门数字只在宿主附件服务里）");
{
	eq(gateInpaintRefineAttachment(undefined, 100).reason, "no-attachments", "负控：宿主没给附件服务 ⇒ 不做");
	has(gateInpaintRefineAttachment(null, 100).note, 'ctx.get("attachments") 为空', "…文案点名是宿主那侧没交出来");
	has(gateInpaintRefineAttachment(null, 100).note, "原提示词一个字没改", "失败文案收尾钉死「没改」（recon 验收④）");
	const noPng = gateInpaintRefineAttachment({ imageLimits: { mediaTypes: ["image/jpeg", "image/webp"] } }, 100);
	eq(noPng.reason, "png-unsupported", "负控：类型表里没有 image/png ⇒ 不做");
	has(noPng.note, "image/jpeg / image/webp", "…把收到的类型表原样交出去（用户能看出宿主收什么）");
	const over = gateInpaintRefineAttachment({ imageLimits: { mediaTypes: ["image/png"], maxImageBytes: 1_000, maxMessageImageBytes: 500 } }, 501);
	eq(over.reason, "crop-too-large", "负控：超过 min(maxImageBytes, maxMessageImageBytes) ⇒ 不做");
	has(over.note, "（500 字节）", "…闸门用的是两边较小的那个数（不各报各的）");
	has(over.note, "收拢一点再按", "…给的是可执行指引（蒙版画太散了怎么办）");
	eq(gateInpaintRefineAttachment({ imageLimits: { mediaTypes: ["image/png"], maxImageBytes: 1_000, maxMessageImageBytes: 500 } }, 500).ok, true, "边界：正好等于闸门 ⇒ 放行");
	eq(gateInpaintRefineAttachment({ imageLimits: {} }, 999_999_999).ok, true, "正控：读不到闸门数字 ⇒ 不当成超限（插件不自己编上限）");
	eq(gateInpaintRefineAttachment({ get imageLimits() { throw new Error("宿主炸了"); } }, 100).ok, true, "负控：读闸门本身抛错 ⇒ 不设限继续走（fail-soft，不把宿主的小毛病变成拒服务）");
	eq(gateInpaintRefineAttachment({}, 100).ok, true, "正控：attachments 在但读不到 imageLimits ⇒ 放行");
}

console.log(`\n[进度] 已跑 ${assertions} 条断言，当前红 ${failed}`);

/* ---------- §5 交给模型的纪律 ---------- */
section("§5 交给模型的两段文本（与工具描述同一口径）");
{
	has(INPAINT_REFINE_SYSTEM_PROMPT, "只输出改写后的那一句提示词本身", "系统提示把输出格式钉成一行（卡片只吃一句）");
	has(INPAINT_REFINE_SYSTEM_PROMPT, "只描述这块区域里应当出现什么画面内容", "内容口径 = 0.9.10 需求③ 之后「描述该出现什么」（与 comfy_inpaint 的工具描述同源）");
	has(INPAINT_REFINE_SYSTEM_PROMPT, "要抹掉某个东西，就描述它不在场时的画面", "移除类的说法（不再教「去掉那个色块」）");
	has(INPAINT_REFINE_SYSTEM_PROMPT, "不要写「重绘 / 局部重绘 / 蒙版 / 色块 / 修复 / inpaint」这类流程词", "流程词禁令在（工作流把蒙版当条件，提示词里不需要）");
	has(INPAINT_REFINE_SYSTEM_PROMPT, "看不清就当看不清", "不许编造画面里没有的东西");
	hasNot(INPAINT_REFINE_SYSTEM_PROMPT, "去掉那个色块", "负控：不再出现 0.9.9 那套「色块」教学（t2 已把工具描述改掉，这里不能留一份）");
	ok(readSrc("index.js").split("色块").length - 1 === 0, "跨源对表：index.js 里「色块」0 命中（两端口径一致）");
	const ins = inpaintRefineInstruction({ currentPrompt: "remove the cat", bbox: { x: 10, y: 10, w: 40, h: 20 }, crop: { width: 60, height: 40 }, source: { width: 200, height: 100 }, entryName: "h3-inpaint" });
	has(ins, "裁图尺寸：60×40 像素", "指令交代裁块尺寸");
	has(ins, "x=10, y=10, 宽=40, 高=20", "…交代这块在原图坐标系里的位置（bbox 是原图坐标，不是画布坐标）");
	has(ins, "（原图 200×100）", "…原图尺寸也带上（模型能看出裁块在原图的哪一角）");
	has(ins, "工作流条目：h3-inpaint", "…条目名带上（同一会话里可能有好几条）");
	has(ins, "现在正在用的提示词是：remove the cat", "…当前提示词原样交给模型");
	eq(ins.trim().endsWith("只输出改写后的那一句。"), true, "…以「只输出那一句」收尾");
	const noCtx = inpaintRefineInstruction({ crop: null, bbox: null });
	hasNot(noCtx, "位置：", "负控：拿不到 bbox 就不写位置（不写「无」也不猜）");
	hasNot(noCtx, "裁图尺寸", "负控：拿不到尺寸就不写尺寸");
	has(noCtx, "现在这句提示词是空的", "负控：没带当前提示词 ⇒ 明确说空的（让模型照着图写一句）");
	eq(inpaintRefineInstruction.length >= 0, true, "指令函数可默认参数调用（不传任何东西也不 throw）");
}

/* ---------- §6 回执清洗（模型的输出不能原样进面板） ---------- */
section("§6 cleanInpaintRefineResponse（清洗 + 判空 + 判拒绝）");
{
	const empty = cleanInpaintRefineResponse("");
	eq(empty.refined, null, "负控：空响应 ⇒ refined null");
	eq(empty.reason, "empty", "…reason=empty（调用方据此保留原提示词）");
	has(empty.notes[0], "没交回任何文字", "…notes 给用户一句能读的话");
	eq(cleanInpaintRefineResponse(null).reason, "empty", "负控：null 不 throw");
	eq(cleanInpaintRefineResponse("   \n  ").reason, "empty", "负控：全空白");
	eq(cleanInpaintRefineResponse("```\n\n```").reason, "empty", "负控：只有代码壳 ⇒ 剥完为空也算空");
	eq(cleanInpaintRefineResponse("「」").reason, "empty", "负控：只有引号壳");
	const cleaned = cleanInpaintRefineResponse("```text\n提示词：a marble table beside a tall window\n```");
	eq(cleaned.refined, "a marble table beside a tall window", "正控：剥代码围栏 + 剥「提示词：」标签 + 剥包裹引号");
	eq(cleaned.reason, null, "…成功时 reason 为 null");
	eq(cleanInpaintRefineResponse("“a marble table”").refined, "a marble table", "正控：中文引号也剥");
	eq(cleanInpaintRefineResponse("a\n\nb   c").refined, "a b c", "正控：折成一行（卡片是一枚输入，多行会变成两句）");
	const refused = cleanInpaintRefineResponse("抱歉，我看不清这块区域");
	eq(refused.refined, null, "负控：模型说「看不清」⇒ 不当提示词用");
	eq(refused.reason, "refused", "…reason=refused");
	has(refused.notes[0], "把蒙版收拢", "…给的是下一步怎么办（收拢蒙版 / 裁块大一点）");
	const longMeta = "这块区域分辨率太低，我看不清里面具体是什么，只能看出桌上有杯子和桌布，窗口光线从左边进来，桌面是深色木质材料";
	ok(longMeta.length >= 48, `夹具：长句 ${longMeta.length} 字符（>=48 才测得到「只在短回答上判拒绝」这条规矩）`);
	eq(cleanInpaintRefineResponse(longMeta).refined !== null, true, "负控：长句里带「看不清」也放行（不误杀真含这些字的画面描述）");
	const longText = "a long marble tabletop beside a tall window with soft daylight and a linen runner and a ceramic cup";
	const truncated = cleanInpaintRefineResponse(longText, { maxChars: 20 });
	eq(truncated.refined.length, 20, "正控：超长在尾部截断到上限");
	has(truncated.notes.join("|"), "已在尾部截断到 20", "…并 note 说明截了（不静默丢字）");
	const capDefault = cleanInpaintRefineResponse("x".repeat(INPAINT_REFINE_MAX_RESULT_CHARS + 5));
	eq(capDefault.refined.length, INPAINT_REFINE_MAX_RESULT_CHARS, "默认上限就是 INPAINT_REFINE_MAX_RESULT_CHARS（不各写一套数字）");
	const pipeline = cleanInpaintRefineResponse("把这块蒙版里的猫去掉，露出后面的沙发");
	eq(pipeline.refined !== null, true, "正控：带流程词【报不修】（插件不替模型换词）");
	has(pipeline.notes.join("|"), "提交前你可以在卡片上改掉", "…但要把这类词的后果说出来");
	const same = cleanInpaintRefineResponse("remove the cat", { currentPrompt: "remove the cat" });
	eq(same.refined, "remove the cat", "正控：模型原样交回也照样可用（它认为已经对上了）");
	has(same.notes.join("|"), "模型原样交回了你这次写的提示词", "…并说明这次改写没改变任何东西");
	eq(cleanInpaintRefineResponse("remove the cat", { currentPrompt: "  remove the cat  " }).notes.join("|").includes("原样交回"), true, "当前提示词两侧空白不影响「相同」的判定");
	eq(cleanInpaintRefineResponse("remove the cat", { currentPrompt: "" }).refined, "remove the cat", "正控：当前提示词为空时不做「相同」判定（没得比）");
}

/* ---------- §7 载荷形状（成功/失败同一族，卡片只读这一族） ---------- */
section("§7 inpaintRefinePayload / inpaintRefineFailure");
{
	const good = inpaintRefinePayload({ refinedPrompt: "a marble table", model: { provider: "deepseek", model: "vision-x" }, crop: { width: 60, height: 40, bytes: 998 }, bbox: { x: 10, y: 10, w: 40, h: 20 }, notes: ["n1"] });
	eq(good.ok, true, "正控：有可用句子 ⇒ ok:true");
	eq(good.submitted, false, "硬钉：submitted 永远 false（这条路【不提交、不跑图】，卡片因此不会以为已经跑了）");
	eq(good.padPx, 20, "载荷把外扩口径回显（用户能核对裁块为什么比 bbox 大一圈）");
	eqJson(good.model, { provider: "deepseek", model: "vision-x" }, "…把「谁改的」说清楚（只带 provider/model 两格）");
	eqJson(good.crop, { width: 60, height: 40, bytes: 998 }, "…裁块尺寸与字节数回显");
	eqJson(good.bbox, { x: 10, y: 10, w: 40, h: 20 }, "…bbox 原样回显");
	eqJson(good.notes, ["n1"], "notes 是数组（卡片按条显示）");
	eq(inpaintRefinePayload({ refinedPrompt: "   " }).ok, false, "负控：空白句子 ⇒ ok:false");
	eq(inpaintRefinePayload({ refinedPrompt: null }).refinedPrompt, null, "负控：没有句子时 refinedPrompt 是 null（不是空串，卡片据此不动原句）");
	eq(inpaintRefinePayload({}).reason, null, "载荷里 reason 成功态为 null（失败族才填 reason）");
	eqJson(inpaintRefinePayload({ bbox: { x: "10", y: null, w: 40, h: 20 } }).bbox, { x: 10, y: 0, w: 40, h: 20 }, "bbox 数字归一（脏值不往外冒 undefined/NaN）");
	const bad = inpaintRefineFailure("no-vision", "这次会话用的模型收不到图片。原提示词一个字没改。", { where: "单元测试" });
	eq(bad.ok, false, "失败族：ok:false");
	eq(bad.refinedPrompt, null, "…refinedPrompt null ⇒ 卡片必须保留原句");
	eq(bad.reason, "no-vision", "…带稳定码（两条入口共用同一套码）");
	eq(bad.error, bad.notes[0].replace("（拦在单元测试）", ""), "…error 就是给用户的那句话");
	has(bad.notes[0], "（拦在单元测试）", "…where 点名拦在哪一层（与蒙版/run 那两条同一个口径）");
	eq(inpaintRefineFailure("x", "y").notes[0], "y", "where 为空时不甩空的「（拦在）」尾巴");
}

/* ---------- §8 会话 → 模型 的账本（index.js） ---------- */
section("§8 index.js 的 refineAgentLedger（路由只能读这次会话在用的模型）");
{
	const src = readSrc("index.js");
	eq(refineAgentKeyOf({ session: { id: "s1" } }), "session:s1", "键 = session:<会话 id>（与宿主会话目录同一条 id）");
	eq(refineAgentKeyOf({ sessionId: "s2" }), "session:s2", "…agent.sessionId 也算");
	eq(refineAgentKeyOf({ id: "s3" }), "session:s3", "…都没有时用 agent.id");
	const bareAgent = { options: { provider: "p", model: "m" } };
	eq(refineAgentKeyOf(bareAgent), bareAgent, "负控：一点会话 id 都没有 ⇒ 退回对象本身做键（不编一个假 id，也不 throw）");
	eq(refineAgentKeyOf(null), null, "负控：null agent ⇒ null 键");
	eq(rememberRefineAgent(null, new Map()), false, "…remember 对 null 交回 false（不记）");
	eq(forgetRefineAgent(undefined, new Map()), false, "…forget 同样安全");
	const ledger = new Map();
	eq(rememberRefineAgent({ session: { id: "a" } }, ledger), true, "remember 记下这一发");
	eq(rememberRefineAgent({ session: { id: "a" } }, ledger), true, "正控：重复记同一发不 throw");
	eq(ledger.size, 1, "…同一会话不会堆两份（工具守卫会反复经过）");
	eq(refineModelConfigOf("a", ledger), null, "负控：账本里有 agent 但读不到模型 ⇒ null（不猜）");
	eq(refineModelConfigOf("", ledger), null, "负控：空 sessionId ⇒ null");
	eq(refineModelConfigOf("nope", ledger), null, "负控：账本里没有这条会话 ⇒ null（不退回某个默认模型）");
	const withHeader = { session: { id: "b", requestHeader: () => ({ config: { provider: "p1", model: "m1" } }) }, options: { provider: "p2", model: "m2" } };
	rememberRefineAgent(withHeader, ledger);
	eqJson(refineModelConfigOf("b", ledger), { provider: "p1", model: "m1" }, "正控：requestHeader().config 优先（会话此刻真正在用的那一份）");
	const optionsOnly = { session: { id: "c" }, options: { provider: "p3", model: "m3" } };
	rememberRefineAgent(optionsOnly, ledger);
	eqJson(refineModelConfigOf("c", ledger), { provider: "p3", model: "m3" }, "正控：没有 requestHeader 时退回 agent.options（与 lib/runtime.js isImageCapableRoute 同一读取顺序）");
	const halfConfig = { session: { id: "d", requestHeader: () => ({ config: { provider: "p4" } }) }, options: { provider: "p5", model: "m5" } };
	rememberRefineAgent(halfConfig, ledger);
	eqJson(refineModelConfigOf("d", ledger), { provider: "p5", model: "m5" }, "负控：provider 有 model 没有 ⇒ 那份 config 不完整，退回 options（不把半份配置当成可用的）");
	eq(refineModelConfigOf("d", new Map([{ "session:d": { session: { id: "d" }, options: { provider: "p" } } }])), null, "负控：options 也只有一半 ⇒ null");
	eq(refineModelConfigOf("d", new Map([{ "session:d": { session: { id: "d", requestHeader: () => { throw new Error("链炸了"); } } } }])), null, "负控：requestHeader 抛错 ⇒ null，不 throw（读不到就不做，绝不因此换模型）");
	const big = new Map();
	for (let i = 0; i < REFINE_AGENT_LEDGER_CAP + 7; i += 1) rememberRefineAgent({ session: { id: `x${i}` }, options: { provider: "p", model: `m${i}` } }, big);
	eq(big.size, REFINE_AGENT_LEDGER_CAP, `账本封顶 ${REFINE_AGENT_LEDGER_CAP} 条（长跑的会话不无界增长）`);
	eq(refineModelConfigOf("x0", big), null, "…最旧那条被挤出去");
	eq(refineModelConfigOf(`x${REFINE_AGENT_LEDGER_CAP + 6}`, big)?.model, `m${REFINE_AGENT_LEDGER_CAP + 6}`, "…最新那条还在");
	eq(forgetRefineAgent({ session: { id: `x${REFINE_AGENT_LEDGER_CAP + 6}` } }, big), true, "forget 能摘掉（agent/disposed 那一路）");
	eq(refineModelConfigOf(`x${REFINE_AGENT_LEDGER_CAP + 6}`, big), null, "…摘掉之后读不到模型");
	eq(forgetRefineAgent({ session: { id: "never" } }, big), false, "负控：摘一条不存在的不 throw");
	/* 接线钉：守卫链上顺手记（第三条 guard）、agent/created 记、agent/disposed 摘、路由 deps 带读数函数。 */
	eq(countOf(src, "ctx.tools.guard("), 3, "index.js 里第三条 ctx.tools.guard（第三条只记账、不 gate）");
	ok(countOf(src, "rememberRefineAgent(payload?.agent)") + countOf(src, "rememberRefineAgent(exec?.agent)") >= 2, "守卫链与 agent/created 两处都会记（否则路由拿不到模型）");
	ok(countOf(src, "forgetRefineAgent(payload?.agent)") >= 1, "agent/disposed 里会摘（会话结束不留脏账）");
	has(src, "refineModelConfigOf,", "registerInpaintRoutes 的 deps 里把读数函数交给路由（路由自己不碰 agent）");
	eq(countOf(src, 'typeof ctx.inject === "function"'), 1, "负控：那句 late-inject 守卫全文件仍只出现一次（没为 refine 再开一枪）");
	/* 「借 sessions 反查」这件事在 index.js 里只许出现在【注释】里（那条说明为什么自建账本的注释引用了这句服务名）。
	   真去 ctx.get("sessions") 就是绕开那份钉死的 inject 名单，计数钉在这里替我们把住。 */
	eq(countOf(src, 'ctx.get("sessions")'), 1, "负控：ctx.get(\"sessions\") 全文件只出现 1 次，且那一次是注释（说明拿不到这枚服务）");
	has(src, "拿不到 ctx.get(\"sessions\")", "…那一次就是自证的注释（inject 名单钉死为 llm/attachments/tools）");
}

/* ---------- §9-§12 路由 POST /comfyui/inpaint/refine ---------- */
section("§9 注册形状");
const storeDir = mkTemp("dsh-0910-refine-store-");
const wfStore = createWorkflowStore(storeDir, { log: warnLog });
const PLAIN_GRAPH = {
	"1": { class_type: "LoadImage", inputs: { image: "{{image_name}}" }, _meta: { title: "原图" } },
	"2": { class_type: "MaskFillHoles", inputs: { masks: ["1", 1] } },
	"9": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
};
const INJ = materializeInpaintMaskSource(clone(PLAIN_GRAPH), { bindings: [] });
ok(INJ.landing?.detected === true, `夹具：这张图有蒙版落点（${JSON.stringify(INJ.landing)}）`);
wfStore.save({ name: "refine-h3", kind: "inpaint", graph: INJ.graph, bindings: [], defaults: {}, inpaintMask: INJ.stamp });
wfStore.save({ name: "plain-image", kind: "image", graph: clone(PLAIN_GRAPH), bindings: [], defaults: {} });
const routes = [];
const runCalls = [];
const deps = {
	wfStore,
	log: warnLog,
	runInpaint: async (state) => {
		runCalls.push(state);
		return { files: [], failures: [], attempts: 1 };
	},
};
registerInpaintRoutes(fakeCtx, hostLikeWebServer(routes), deps);
eqJson(routes.map((r) => r.path), [INPAINT_BOARD_ROUTE_PATH, INPAINT_MASK_ROUTE_PATH, INPAINT_REFINE_ROUTE_PATH, INPAINT_RUN_ROUTE_PATH], "四条路由（board/mask/refine/run），refine 排在 run 之前");
eq(routes.length, 4, "不多注册一条（宿主对同一 (kind,path) 会 throw，重复注册就是自杀）");
ok(routes.every((r) => r.kind === "exact"), "四条都是 exact");
eq(INPAINT_REFINE_ROUTE_PATH, "/comfyui/inpaint/refine", "路由路径就是卡片与 recon 写死的那一条");
{
	let dup = null;
	try {
		registerInpaintRoutes(fakeCtx, hostLikeWebServer([]), deps);
		registerInpaintRoutes(fakeCtx, hostLikeWebServer([]), deps);
	} catch (error) {
		dup = error;
	}
	ok(dup === null, "假 webServer 各自注册一次不撞名（每发都用新的 sink，别把「撞名」当成实现的错）");
	const shared = hostLikeWebServer([]);
	registerInpaintRoutes(fakeCtx, shared, deps);
	let thrown = null;
	try {
		registerInpaintRoutes(fakeCtx, shared, deps);
	} catch (error) {
		thrown = error;
	}
	ok(thrown !== null, "正控：同一个 webServer 上注册两次 ⇒ 宿主语义就是 throw（这条路的注册点全文件只有一处）");
	eq(countOf(readSrc("lib/routes/inpaint.js"), "path: INPAINT_REFINE_ROUTE_PATH"), 1, "refine 在源码里只注册一处（不重复挂）");
}
const refineRoute = routes.find((r) => r.path === INPAINT_REFINE_ROUTE_PATH);
eq(typeof refineRoute?.handler, "function", "拿得到 refine 的 handler（后面全部按路径取，不按位置取）");
{
	const get = await callRefine(refineRoute.handler, undefined, "GET");
	eq(get.status, 405, "负控：GET /comfyui/inpaint/refine ⇒ 405（这条只问模型，GET 没有意义）");
	has(get.raw, "method not allowed", "…405 带原因（不是裸状态码）");
	const refineBody = readSrc("lib/routes/inpaint.js");
	ok(refineBody.indexOf('req.method !== "POST"') > 0, "源码里 405 那道门在 refine 的注册处（不是只靠 handler 自觉）");
	eq(runCalls.length, 0, "405 与提交完全无关：runInpaint 一次都没被调");
}

section("§10 请求形状族：400 之前一次模型都不问");
{
	const modelCalls = [];
	const llmCalls = [];
	deps.refineModelConfigOf = async (sid) => { modelCalls.push(sid); return { provider: "deepseek", model: "vision-x" }; };
	deps.refineLlm = { prepareCall: async () => { llmCalls.push(1); return { inputModalities: ["text", "image"], stream: async function* () {} }; }, resolveModelInfo: async () => ({ inputModalities: ["text", "image"] }) };
	deps.refineAttachments = { imageLimits: { mediaTypes: ["image/png"], maxImageBytes: 10_000_000, maxMessageImageBytes: 10_000_000 }, saveImage: async () => ({ attachmentId: "att-1" }) };
	const cases = [
		["缺 cropPng", { workflow: "refine-h3" }, 400],
		["带 prompt 键", { workflow: "refine-h3", cropPng: PNG_B64, prompt: "去掉那块" }, 400],
		["bbox 负数", { workflow: "refine-h3", cropPng: PNG_B64, bbox: { x: -5, y: 0, w: 40, h: 20 } }, 400],
		["sessionId 形状不对", { workflow: "refine-h3", cropPng: PNG_B64, sessionId: "../etc" }, 400],
		["裁图不是 PNG", { workflow: "refine-h3", cropPng: Buffer.from([255, 216, 255, 219]).toString("base64") }, 400],
		["条目查无此名", { workflow: "no-such-entry", cropPng: PNG_B64 }, 404],
		["条目不是 inpaint", { workflow: "plain-image", cropPng: PNG_B64 }, 400],
	];
	for (const [label, body, want] of cases) {
		const res = await callRefine(refineRoute.handler, body);
		eq(res.status, want, `负控：${label} ⇒ ${want}`);
		ok(typeof res.body?.error === "string" && res.body.error !== "", `${label} 的 4xx 带非空中文原因（不是裸状态码）`);
		if (label === "条目查无此名") has(res.body?.error ?? "", "不在插件的工作流列表里", "…并把可用的局部重绘条目列出来");
		if (label === "条目不是 inpaint") has(res.body?.error ?? "", "只认 kind=inpaint", "…选错 kind 时不替你换一条");
	}
	eq(llmCalls.length, 0, "硬钉：这一整批 4xx 之前 llm.prepareCall 一次都没被调（形状不对就不该烧模型）");
	eq(runCalls.length, 0, "…runInpaint 也没被调（这条路与提交无关）");
	const oversized = await callRefine(refineRoute.handler, { workflow: "refine-h3", cropPng: "A".repeat(9 * 1024 * 1024) });
	ok(oversized.status === 413 || oversized.status === 400, `负控：请求体超过 6 MiB ⇒ ${oversized.status}（413/400 都算拦下，绝不能进模型）`);
	eq(llmCalls.length, 0, "…超长体同样一次模型都不问");
	const noWorkflow = await callRefine(refineRoute.handler, { cropPng: PNG_B64 });
	eq(noWorkflow.status, 200, "正控：不带 workflow ⇒ 用「局部重绘」分类里排第一的那条（与 board/run 同一口径），不是 400");
	hasNot(JSON.stringify(noWorkflow.body ?? ""), "不在插件的工作流列表里", "…没点名就不会误报「查无此条目」");
	eq(typeof modelCalls[0], "string", "…这条一路走到了模型读数（sessionId 为空 ⇒ 下一步就是 no-model，见 §12）");
	{
		/* 条目回退这件事在 resolveInpaintEntry 那一层钉（路由把它的 note 接进 notes 是源码钉，
		   失败载荷刻意只带一条原因，不把条目回退的话挤进 notes —— 别把这里的断言写成假阳性）。 */
		const picked = resolveInpaintEntry(wfStore, "");
		eq(picked.defaulted, true, "…不带 workflow 时解析器标了 defaulted:true");
		has(picked.note ?? "", "没有点名 workflow", "…note 写清「替你选了哪条、怎么换一条」");
		eq(picked.name, "refine-h3", "…选的就是「局部重绘」分类里排第一的那条");
		has(readSrc("lib/routes/inpaint.js"), "picked.defaulted === true && picked.note", "…路由确实在成功载荷里把这行 note 带出去（见 §11 的无 workflow 成功发）");
	}
}

section("§11 成功载荷：只换一句提示词，不提交、不跑图");
{
	const saved = [];
	const streamArgs = [];
	const prepareArgs = [];
	/* 0.9.10 t22（补 T11 审查 F1 的缺口）：这一发 prepared.stream(options) 的载荷此前只有一句
	   `const streamArgs = [];` 声明、全文既没人 push 也没人断言 ⇒ R4 最吃契约的那一发
	   （system / 那条 {type:"image",attachment} / sessionId / signal / 复制来的 callFields）
	   全裸奔：将来谁把图片块挪走、把 system 丢掉、把 sessionId 漏掉，全套断言照样绿，而生产上模型在盲写。
	   下面把「流收到的参数」「prepareCall 拿到的 signal」「saveImage 交回的那个引用」原样收下来，
	   断言写在 §11 末尾（只加断言与捕获，产品码一行未动）。 */
	let prepareSignal = null;
	let savedRef = null;
	deps.refineModelConfigOf = async (sid) => { lastSid = sid; return { provider: "deepseek", model: "vision-x" }; };
	let lastSid = null;
	deps.refineLlm = {
		prepareCall: async (config, signal) => {
			prepareArgs.push({ config, isSignal: typeof signal?.aborted === "boolean" });
			prepareSignal = signal ?? null;
			return {
				inputModalities: ["text", "image"],
				stream: async function* (opts) {
					streamArgs.push(opts);
					yield { type: "text-delta", text: "```text\n" };
					yield { type: "text-delta", text: "精炼后的提示词：" };
					yield { type: "text-delta", text: "a marble tabletop beside a tall window with soft daylight" };
					yield { type: "finish", reason: "done" };
				},
			};
		},
	};
	deps.refineAttachments = {
		imageLimits: { mediaTypes: ["image/png"], maxImageBytes: 10_000_000, maxMessageImageBytes: 10_000_000 },
		saveImage: async (arg) => {
			saved.push(arg);
			savedRef = { attachmentId: "att-42" };
			return savedRef;
		},
	};
	const body = { sessionId: "sess-42", workflow: "refine-h3", image: "C:\\pics\\room.png", cropPng: PNG_B64, bbox: { x: 10, y: 10, w: 40, h: 20 }, currentPrompt: "remove the cat", maskPath: "inpaint/m.png" };
	const res = await callRefine(refineRoute.handler, body);
	eq(res.status, 200, "正控：成功 ⇒ 200");
	eq(res.body?.ok, true, "…ok:true");
	eq(res.body?.refinedPrompt, "a marble tabletop beside a tall window with soft daylight", "…交回的是清洗过的那一句（围栏与标签前缀都剥掉）");
	eq(res.body?.submitted, false, "硬钉：submitted:false（这条路不提交、不跑图）");
	eq(res.body?.padPx, 20, "…外扩口径回显 20");
	eqJson(res.body?.model, { provider: "deepseek", model: "vision-x" }, "…点名是哪份模型改的（不匿名的改用户的句子）");
	eqJson(res.body?.crop, { width: 60, height: 40, bytes: PNG_60x40.length }, "…裁块尺寸与字节回显（客户端算错在这里露脸）");
	eqJson(res.body?.bbox, { x: 10, y: 10, w: 40, h: 20 }, "…bbox 原样回显");
	eq(res.body?.maskPath, "inpaint/m.png", "…带回来的 maskPath 原样回显（卡片拿去重开预览）");
	has((res.body?.notes ?? []).join("|"), "没有提交、也没有跑图", "…notes 明确「要跑仍然按提交修改」");
	eq((res.body?.notes ?? []).join("|").includes("两边对不上"), false, "正控：60×40 落在 bbox+2×20 推出的区间里 ⇒ 不误报");
	eq(runCalls.length, 0, "硬钉：成功这一发 runInpaint 依然 0 次调用（改提示词≠跑图）");
	eq(prepareArgs.length, 1, "只问了一次模型");
	eqJson(prepareArgs[0].config, { provider: "deepseek", model: "vision-x" }, "…prepareCall 拿的是这次会话那份 config（不是插件自己挑的）");
	eq(prepareArgs[0].isSignal, true, "…带 AbortSignal（超时能真断）");
	eq(lastSid, "sess-42", "…模型读数是按 body.sessionId 去查的");
	eq(saved.length, 1, "裁图存了一次附件");
	eq(saved[0]?.mediaType, "image/png", "…类型是 image/png");
	eq(Buffer.isBuffer(saved[0]?.data) && saved[0].data.length === PNG_60x40.length, true, "…交出去的就是那块裁图的字节");
	eq(saved[0]?.name, "dsh-inpaint-refine-refine-h3-60x40.png", "…附件名带条目名与裁块尺寸（宿主附件库里可追溯）");
	eq(inpaintRefineAttachmentName("海达 H3 局部重绘", { width: 60, height: 40 }), "dsh-inpaint-refine-H3-60x40.png", "中文条目名塌成安全字符（只是缓存键，给用户看的仍是条目名）");
	eq(inpaintRefineAttachmentName(null, null), "dsh-inpaint-refine-entry-0x0.png", "负控：条目名/尺寸缺失不 throw、不写出 undefined");
	/* 这一发流载荷本体（T11 F1 要求的那 7 条 + 顺带把 callFields 的缺席钉住）。 */
	eq(streamArgs.length, 1, "硬钉：成功这一发只调了一次 prepared.stream，且参数被收进 streamArgs（此前那个声明从未被 push）");
	ok(streamArgs.length === 1, "…下面这些断言都有真实载荷可查（不是对着 undefined 空转）");
	const opts = streamArgs[0] ?? {};
	ok(typeof opts === "object" && opts !== null && !Array.isArray(opts), "…stream 收到的是一个对象（宿主 GenerateOptions 的形状，不是位置参数列表）");
	eq(opts.provider, "deepseek", "…provider 取自这次会话那份 config（插件不自己挑模型）");
	eq(opts.model, "vision-x", "…model 同样取自会话 config（与 §11 上面 prepareArgs 拿的是同一份）");
	eqJson(["reasoningEffort", "temperature", "maxTokens", "stop"].filter((key) => key in opts), [], "负控：会话 config 没带那四个可选参数 ⇒ callFields 一个都不塞（不凭空给用户造采样参数）");
	ok(typeof opts.system === "string" && opts.system !== "", "…带 system（改写纪律不是塞在用户消息里说的）");
	eq(opts.system, INPAINT_REFINE_SYSTEM_PROMPT, "…system 就是 lib/inpaint.js 那份唯一口径（两端同字，面板与卡片不教出两种东西）");
	has(opts.system, "只输出改写后的那一句提示词本身", "…system 里那条硬格式要求在场（模型多吐一句解释，清洗层就按它剥）");
	has(opts.system, "这类流程词", "…system 里那条「不许写流程词」的纪律在场");
	eq(opts.messages?.length, 1, "…messages 只有一条用户消息（system 不在 messages 里重复一遍）");
	eq(opts.messages?.[0]?.role, "user", "…那一条是 user 角色");
	const blocks = opts.messages?.[0]?.content;
	ok(Array.isArray(blocks), "…content 是内容块数组（不是裸字符串——图片块没有落脚点的形状就是这里）");
	eq(blocks?.length, 2, "…正好两块：一句指令 + 一块裁图");
	eqJson((blocks ?? []).map((b) => b?.type), ["text", "image"], "硬钉顺序与种类：先 text 后 image（图片块被挪走、被换序、被换成别的类型，这里就红）");
	eq(blocks?.[0]?.type, "text", "…第一块是 text");
	eqJson(blocks?.[0], { type: "text", text: inpaintRefineInstruction({ currentPrompt: body.currentPrompt, bbox: res.body?.bbox, crop: { width: res.body?.crop?.width, height: res.body?.crop?.height }, entryName: "refine-h3" }) }, "…text 块是 inpaintRefineInstruction 按【服务端解出的裁块尺寸 + 回显的 bbox + 这次那条条目名】现算的那一句（不是把客户端原话直接转手）");
	has(blocks?.[0]?.text, "现在正在用的提示词是：remove the cat", "…原句被原样交代给模型（改写要对着它改，不是重新编一句）");
	has(blocks?.[0]?.text, `裁图尺寸：${res.body?.crop?.width}×${res.body?.crop?.height} 像素。`, "…指令里写的尺寸是服务端解出来的那块（客户端把尺寸报歪会在这里露脸）");
	has(blocks?.[0]?.text, "这次用的工作流条目：refine-h3。", "…条目名也交代了（模型知道这套工作流是局部重绘，别再问「哪块要重绘」）");
	hasNot(blocks?.[0]?.text ?? "", "（原图 ", "负控：路由今天不把 source 尺寸传进指令 ⇒ 那段「（原图 WxH）」不在（将来要传，得先把这段重新钉过再传）");
	eq(blocks?.[1]?.type, "image", "…第二块是 image");
	eqJson(Object.keys(blocks?.[1] ?? {}).sort(), ["attachment", "type"], "…image 块只有 type + attachment 两格（不塞 base64、不塞宿主绝对路径、不塞附件盘路径）");
	ok(Object.is(blocks?.[1]?.attachment, savedRef), "硬钉：attachment 就是 attachments.saveImage 交回的【那个对象本身】（插件不自己拼引用、不改写它的字段、不换成本地路径）");
	eq(blocks?.[1]?.attachment?.attachmentId, "att-42", "…引用里的 attachmentId 原样透传");
	hasNot(JSON.stringify(blocks?.[1] ?? ""), PNG_B64.slice(0, 32), "…消息里没有裸裁图字节（那块 PNG 的 base64 只走 saveImage 那一步，不随消息体走）");
	eq(opts.sessionId, "sess-42", "…sessionId 透传给宿主（会话模型账本与附件都按它落）");
	ok(opts.signal !== null && typeof opts.signal === "object" && typeof opts.signal?.aborted === "boolean", "…signal 是 AbortSignal 形状（有 aborted 这个布尔）");
	ok(Object.is(opts.signal, prepareSignal), "硬钉：stream 收到的 signal 与 prepareCall 拿到的是同一个对象 ⇒ prepare 与这一发流共用同一个超时钟（定时器一断，两边一起断）");
	has(readSrc("lib/routes/inpaint.js"), "signal: controller.signal", "…源码确实把那个 controller.signal 挂进流载荷（60s 的钟见 §12 的 INPAINT_REFINE_TIMEOUT_MS 钉）");
	const mismatch = await callRefine(refineRoute.handler, { sessionId: "sess-42", workflow: "refine-h3", image: "C:\\pics\\room.png", cropPng: PNG_B64, bbox: { x: 0, y: 0, w: 200, h: 200 } });
	eq(mismatch.status, 200, "正控：bbox 与裁块对不上 ⇒ 仍然 200（服务端不解码像素，只报不拦）");
	eq(mismatch.body?.ok, true, "…不因此拒掉这次改写");
	has((mismatch.body?.notes ?? []).join("|"), "两边对不上", "…但把对不上的事写进 notes（客户端算歪了会在这里露出来）");
	has((mismatch.body?.notes ?? []).join("|"), "服务端不解码像素", "…并说清插件不据此下结论（不假装自己能验）");
	/* 不带 sessionId 的那一支：源码写的是 `...(sessionId === "" ? {} : { sessionId })`。
	   没有这两条，退化成「永远往载荷里写一个空串 sessionId」也不会被发现的。 */
	{
		const SAVE = { refineModelConfigOf: deps.refineModelConfigOf, refineLlm: deps.refineLlm, refineAttachments: deps.refineAttachments };
		const before = streamArgs.length;
		const noSid = await callRefine(refineRoute.handler, { workflow: "refine-h3", image: "C:\\pics\\room.png", cropPng: PNG_B64, bbox: { x: 10, y: 10, w: 40, h: 20 }, currentPrompt: "remove the cat" });
		eq(noSid.status, 200, "正控：不带 sessionId 也能跑通（模型读数走注入的 seam；会话为空只影响载荷里那一格）");
		eq(noSid.body?.ok, true, "…这一发确实走到了模型，不是提前降级");
		eq(streamArgs.length, before + 1, "…这一发也真进了 stream（否则下面是对旧载荷空转）");
		const opts2 = streamArgs[streamArgs.length - 1] ?? {};
		eq("sessionId" in opts2, false, "…这一发载荷里根本没有 sessionId 键（不写空串 ⇒ 宿主不会以为有个 id 为空的会话）");
		eq(opts2.system, INPAINT_REFINE_SYSTEM_PROMPT, "…system 与 sessionId 无关，照样带上");
		eq(opts2.messages?.[0]?.content?.[1]?.type, "image", "…sessionId 缺失不影响图片块（模型仍然看得见那块裁图）");
		Object.assign(deps, SAVE);
	}
	/* callFields 那一圈复制（lib/routes/inpaint.js 里 prepared.config 优先于会话 config）此前也没人钉。 */
	{
		const SAVE = { refineModelConfigOf: deps.refineModelConfigOf, refineLlm: deps.refineLlm, refineAttachments: deps.refineAttachments };
		const before = streamArgs.length;
		deps.refineModelConfigOf = async () => ({ provider: "deepseek", model: "vision-x", reasoningEffort: "medium", temperature: 0.2, maxTokens: 300, stop: ["\n"] });
		deps.refineLlm = {
			prepareCall: async () => ({
				config: { temperature: 0.9 },
				inputModalities: ["text", "image"],
				stream: async function* (o) {
					streamArgs.push(o);
					yield { type: "text-delta", text: "a marble tabletop beside a tall window with soft daylight" };
					yield { type: "finish", reason: "done" };
				},
			}),
		};
		const cf = await callRefine(refineRoute.handler, { sessionId: "sess-42b", workflow: "refine-h3", image: "C:\\pics\\room.png", cropPng: PNG_B64, bbox: { x: 10, y: 10, w: 40, h: 20 }, currentPrompt: "remove the cat" });
		eq(cf.status, 200, "正控：会话 config 带四个可选参数 ⇒ 这一发照样跑通");
		eq(cf.body?.ok, true, "…可选参数不改变成功/降级判定");
		eq(streamArgs.length, before + 1, "…这一发也真进了 stream");
		const opts3 = streamArgs[streamArgs.length - 1] ?? {};
		eq(opts3.reasoningEffort, "medium", "…reasoningEffort 从会话 config 复制进流载荷（不复制就等于丢掉会话里设的推理档）");
		eq(opts3.maxTokens, 300, "…maxTokens 同样复制");
		eqJson(opts3.stop, ["\n"], "…stop 序列原样复制（不吞成字符串、不丢数组）");
		eq(opts3.temperature, 0.9, "硬钉：prepared.config 里的值压过会话 config 的 0.2（与 lib/runtime.js 那份 prepared.config ?? options 同一条优先级）");
		eq(opts3.model, "vision-x", "…复制圈不改模型指向：provider/model 仍是会话那一份");
		Object.assign(deps, SAVE);
	}
}

section("§12 降级族：全部 200 + ok:false，原提示词一个字都不动");
{
	const BASE = { sessionId: "sess-9", workflow: "refine-h3", image: "C:\\pics\\room.png", cropPng: PNG_B64, bbox: { x: 10, y: 10, w: 40, h: 20 }, currentPrompt: "remove the cat" };
	const okLlm = (extra = {}) => ({
		prepareCall: async () => ({ inputModalities: ["text", "image"], stream: async function* () { yield { type: "text-delta", text: "a marble tabletop beside a tall window with soft daylight" }; yield { type: "finish", reason: "done" }; }, ...extra }),
		resolveModelInfo: async () => ({ inputModalities: ["text", "image"] }),
	});
	const okAttachments = { imageLimits: { mediaTypes: ["image/png"], maxImageBytes: 10_000_000, maxMessageImageBytes: 10_000_000 }, saveImage: async () => ({ attachmentId: "att-1" }) };
	const GOOD_CONFIG = { provider: "deepseek", model: "vision-x" };
	let resolveInfoCalls = 0;
	const spyResolve = (llm) => {
		const inner = llm.resolveModelInfo;
		llm.resolveModelInfo = async (...args) => { resolveInfoCalls += 1; return inner ? inner(...args) : undefined; };
		return llm;
	};
	const cases = [
		["会话读不到模型", { refineModelConfigOf: async () => null, refineLlm: okLlm(), refineAttachments: okAttachments }, "no-model", (b) => has(b.error, "绝不替用户挑模型", "…文案把「为什么不猜一份默认模型」写出来（recon R4 的硬约束）")],
		["没带 sessionId", { refineModelConfigOf: async () => null, refineLlm: okLlm(), refineAttachments: okAttachments }, "no-model", null, { body: { ...BASE, sessionId: undefined } }],
		["模型读数只有一半", { refineModelConfigOf: async () => ({ provider: "deepseek" }), refineLlm: okLlm(), refineAttachments: okAttachments }, "no-model", null],
		["模型读数抛错", { refineModelConfigOf: async () => { throw new Error("账本炸了"); }, refineLlm: okLlm(), refineAttachments: okAttachments }, "no-model", (b) => has(b.error, "原提示词一个字没改", "…读失败也照样把「没改」说死")],
		["宿主没给 llm", { refineModelConfigOf: async () => GOOD_CONFIG, refineLlm: undefined, refineAttachments: okAttachments }, "no-llm", (b) => has(b.error, "prepareCall", "…点名缺的是 llm 服务的哪一样")],
		["llm 没有 prepareCall", { refineModelConfigOf: async () => GOOD_CONFIG, refineLlm: {}, refineAttachments: okAttachments }, "no-llm", null],
		["prepareCall 抛错", { refineModelConfigOf: async () => GOOD_CONFIG, refineLlm: { prepareCall: async () => { throw new Error("没有 api key"); } }, refineAttachments: okAttachments }, "llm-prepare-failed", (b) => has(b.error, "多半是这份模型配置", "…给出可执行的下一步（去会话里配好那份模型）")],
		["模型收不到图片", { refineModelConfigOf: async () => GOOD_CONFIG, refineLlm: spyResolve({ prepareCall: async () => ({ inputModalities: ["text"], stream: async function* () {} }) }), refineAttachments: okAttachments }, "no-vision", (b) => { has(b.error, "deepseek/vision-x", "…点名是哪份模型看不见"); has(b.error, "inputModalities = text", "…把模态读数原样交出去（用户能核对）"); }],
		["resolveModelInfo 说没有 image", { refineModelConfigOf: async () => GOOD_CONFIG, refineLlm: spyResolve({ prepareCall: async () => ({ stream: async function* () {} }) , resolveModelInfo: async () => ({ inputModalities: ["text"] }) }), refineAttachments: okAttachments }, "no-vision", null],
		["附件服务没给", { refineModelConfigOf: async () => GOOD_CONFIG, refineLlm: okLlm(), refineAttachments: undefined }, "no-attachments", null],
		["宿主不收 image/png", { refineModelConfigOf: async () => GOOD_CONFIG, refineLlm: okLlm(), refineAttachments: { imageLimits: { mediaTypes: ["image/jpeg"] } } }, "png-unsupported", null],
		["裁块超过消息图片闸门", { refineModelConfigOf: async () => GOOD_CONFIG, refineLlm: okLlm(), refineAttachments: { imageLimits: { mediaTypes: ["image/png"], maxImageBytes: 40, maxMessageImageBytes: 10_000 }, saveImage: async () => ({ attachmentId: "att-1" }) } }, "crop-too-large", (b) => { has(b.error, "收拢一点再按", "…给的是下一步（蒙版画太散）"); has(b.error, "或者把原图缩一档再开这张卡", "…另一条下一步也端出来"); }],
		["saveImage 抛错", { refineModelConfigOf: async () => GOOD_CONFIG, refineLlm: okLlm(), refineAttachments: { imageLimits: { mediaTypes: ["image/png"] }, saveImage: async () => { throw new Error("附件盘写不进去"); } } }, "attachment-failed", (b) => has(b.error, "模型看不到那块东西", "…失败时不做「盲改」（看不见图就不改写）")],
		["saveImage 交回空引用", { refineModelConfigOf: async () => GOOD_CONFIG, refineLlm: okLlm(), refineAttachments: { imageLimits: { mediaTypes: ["image/png"] }, saveImage: async () => ({}) } }, "attachment-failed", (b) => has(b.error, "attachmentId", "…点名缺的是引用里的哪一格")],
		["stream 抛错", { refineModelConfigOf: async () => GOOD_CONFIG, refineLlm: okLlm({ stream: async function* () { throw new Error("网络断了"); } }), refineAttachments: okAttachments }, "llm-stream-failed", null],
		["finish(error) 且零字", { refineModelConfigOf: async () => GOOD_CONFIG, refineLlm: okLlm({ stream: async function* () { yield { type: "finish", reason: "error" }; } }), refineAttachments: okAttachments }, "llm-error", (b) => has(b.error, "一个字都没交回来", "…说清这次没拿到任何字")],
		["finish(aborted) 且零字", { refineModelConfigOf: async () => GOOD_CONFIG, refineLlm: okLlm({ stream: async function* () { yield { type: "finish", reason: "aborted" }; } }), refineAttachments: okAttachments }, "llm-aborted", null],
		["模型交回空字", { refineModelConfigOf: async () => GOOD_CONFIG, refineLlm: okLlm({ stream: async function* () { yield { type: "text-delta", text: "   " }; yield { type: "finish", reason: "done" }; } }), refineAttachments: okAttachments }, "empty", null],
		["模型说看不清", { refineModelConfigOf: async () => GOOD_CONFIG, refineLlm: okLlm({ stream: async function* () { yield { type: "text-delta", text: "抱歉，这块我看不清" }; yield { type: "finish", reason: "done" }; } }), refineAttachments: okAttachments }, "refused", (b) => has((b.notes ?? []).join("|") + b.error, "把蒙版收拢", "…下一步建议一路带下来")],
	];
	for (const [label, seams, reason, extra] of cases) {
		Object.assign(deps, seams);
		const res = await callRefine(refineRoute.handler, seams === undefined ? BASE : (cases.find((c) => c[0] === label)?.[4]?.body ?? BASE));
		eq(res.status, 200, `${label} ⇒ 200（降级不是 4xx/5xx：卡片据此保留原句并把原因显示给用户）`);
		eq(res.body?.ok, false, `${label} ⇒ ok:false`);
		eq(res.body?.refinedPrompt, null, `${label} ⇒ refinedPrompt null（不是空串，卡片不能拿它覆盖输入）`);
		eq(res.body?.reason, reason, `${label} ⇒ 稳定码 ${reason}`);
		ok(typeof res.body?.error === "string" && res.body.error.includes("原提示词一个字没改"), `${label} ⇒ 回执把「原提示词一个字没改」写给用户（recon 验收④）`);
		if (extra !== null && extra !== undefined) extra(res.body);
	}
	eq(runCalls.length, 0, "整批降级族里 runInpaint 依然 0 次调用");
	/* 拿不到模态：按「收得到图片」试一次，并把这份不确定写进 notes。 */
	Object.assign(deps, { refineModelConfigOf: async () => GOOD_CONFIG, refineLlm: spyResolve({ prepareCall: async () => ({ stream: async function* () { yield { type: "text-delta", text: "a marble tabletop beside a tall window with soft daylight" }; yield { type: "finish", reason: "done" }; } }), resolveModelInfo: async () => { throw new Error("模型信息读不出"); } }), refineAttachments: okAttachments });
	{
		const before = resolveInfoCalls;
		const res = await callRefine(refineRoute.handler, { ...BASE, sessionId: "sess-9b" });
		eq(res.status, 200, "正控：模态问不到 ⇒ 不硬拒");
		eq(res.body?.ok, true, "…按「收得到图片」试了一次并成功");
		eq(resolveInfoCalls, before + 1, "…prepared 里没有模态时才去 resolveModelInfo（不重复问）");
		has((res.body?.notes ?? []).join("|"), "按「收得到图片」试了一次", "…并把这份不确定明说（提交前请核对）");
	}
	{
		/* prepared 自己带模态时不该再问 resolveModelInfo（一次调用就够）。 */
		Object.assign(deps, { refineModelConfigOf: async () => GOOD_CONFIG, refineLlm: spyResolve({ prepareCall: async () => ({ inputModalities: ["text", "image"], stream: async function* () { yield { type: "text-delta", text: "a marble tabletop beside a tall window with soft daylight" }; yield { type: "finish", reason: "done" }; } }), resolveModelInfo: async () => ({ inputModalities: ["text", "image"] }) }), refineAttachments: okAttachments });
		const before = resolveInfoCalls;
		const res = await callRefine(refineRoute.handler, { ...BASE, sessionId: "sess-9c" });
		eq(res.body?.ok, true, "正控：prepared 自带模态 ⇒ 直接放行");
		eq(resolveInfoCalls, before, "…没有多问一次 resolveModelInfo（少一次网络往返）");
	}
	{
		/* 半句也算数：finish(error) 但已经吐了字 ⇒ 用那半句，而不是丢掉。 */
		Object.assign(deps, { refineModelConfigOf: async () => GOOD_CONFIG, refineLlm: okLlm({ stream: async function* () { yield { type: "text-delta", text: "a marble tabletop beside a tall window with soft daylight" }; yield { type: "finish", reason: "error" }; } }), refineAttachments: okAttachments });
		const res = await callRefine(refineRoute.handler, { ...BASE, sessionId: "sess-9d" });
		eq(res.body?.ok, true, "正控：以 error 收尾但已经吐了字 ⇒ 用那半句（别把已经拿到的东西丢掉）");
	}
	eq(INPAINT_REFINE_TIMEOUT_MS, 60_000, "这一发的超时口径是 60s（一次改写就是一次真实调用，不能挂着不放手）");
	has(readSrc("lib/routes/inpaint.js"), "setTimeout(() => controller.abort(), INPAINT_REFINE_TIMEOUT_MS)", "源码里确实把 signal 挂在定时器上（llm-timeout 那条文案在 §12 之外，60 秒的钟不在测试里烧）");
	has(readSrc("lib/routes/inpaint.js"), "插件主动把它断了", "断掉的文案写给用户（会话模型排队时用户知道发生了什么）");
	deps.refineModelConfigOf = async () => GOOD_CONFIG;
	deps.refineLlm = okLlm();
	deps.refineAttachments = okAttachments;
}

section("§12b 并发：同一条「精确描述」在跑时第二次 409");
{
	let release = null;
	let holdLeft = 1;
	Object.assign(deps, {
		refineModelConfigOf: async () => ({ provider: "deepseek", model: "vision-x" }),
		refineLlm: {
			prepareCall: async () => ({
				inputModalities: ["text", "image"],
				stream: async function* () {
					yield { type: "text-delta", text: "a marble tabletop beside a tall window with soft daylight" };
					/* 只卡第一发：后面的发要能自己跑完，否则测试自己吊住（不是实现的错）。 */
					if (holdLeft > 0) {
						holdLeft -= 1;
						await new Promise((r) => { release = r; });
					}
					yield { type: "finish", reason: "done" };
				},
			}),
		},
		refineAttachments: { imageLimits: { mediaTypes: ["image/png"] }, saveImage: async () => ({ attachmentId: "att-1" }) },
	});
	const held = { sessionId: "sess-lock", workflow: "refine-h3", image: "C:\\pics\\room.png", cropPng: PNG_B64, bbox: { x: 10, y: 10, w: 40, h: 20 } };
	const first = callRefine(refineRoute.handler, held);
	for (let i = 0; i < 40 && release === null; i += 1) await new Promise((r) => setTimeout(r, 5));
	ok(release !== null, "夹具：第一发确实卡在模型流里（锁被占住）");
	const second = await callRefine(refineRoute.handler, held);
	eq(second.status, 409, "正控：同一会话+条目+原图并发第二发 ⇒ 409（一次改写烧一次真实调用，不重复花钱）");
	has(second.body?.error ?? "", "已经有一次「精确描述」在跑", "…409 说清为什么（不是泛泛的冲突）");
	release();
	const firstRes = await first;
	eq(firstRes.status, 200, "第一发正常跑完");
	eq(firstRes.body?.ok, true, "…拿到改写");
	const third = await callRefine(refineRoute.handler, held);
	eq(third.status, 200, "正控：跑完之后锁已放开（finally 里清的是这一次那把，不是永久拉闸）");
	eq(third.body?.ok, true, "…第三发拿到了自己的改写");
	const otherImage = await Promise.all([callRefine(refineRoute.handler, { ...held, image: "C:\\pics\\other.png" }), callRefine(refineRoute.handler, { ...held, sessionId: "sess-lock-2" })]);
	eq(otherImage.filter((r) => r.status === 200).length, 2, "负控：换原图 / 换会话就是另一把锁（并发不该互相挡）");
	eq(runCalls.length, 0, "并发这一整段 runInpaint 仍然 0 次调用");
}

/* ---------- §13 卡片算术层：按源码切片当场执行（浏览器代码在 node 里跑不了 DOM，这几枚是纯函数） ---------- */
section("§13 卡片算术层（外接矩形 + 四边外扩 20px 的算术）");
const CLIENT = readSrc("client/index.js");
const clientCutLine = CLIENT.match(/^\t*const INPAINT_MASK_ALPHA_CUT = [^;]+;/m)?.[0];
const clientPadLine = CLIENT.match(/^\t*const INPAINT_REFINE_PAD_PX = [^;]+;/m)?.[0];
ok(typeof clientCutLine === "string", "夹到 client 的 INPAINT_MASK_ALPHA_CUT 声明行");
ok(typeof clientPadLine === "string", "夹到 client 的 INPAINT_REFINE_PAD_PX 声明行");
	const arithStart = CLIENT.indexOf("const inpaintMaskBBoxOf =");
	const arithEnd = CLIENT.indexOf("const inpaintFitZoomOf =");
	ok(arithStart > 0 && arithEnd > arithStart, "夹到 R4 的算术层区域（五枚纯函数连成一段）");
	/* 1.0.3 T6a：§15b 的桩件要跑【卡片里那同一份】refineDescription，而那段现在多调两个自由名
	   （inpaintRefineSourceThumbOf @client/index.js:21356、inpaintSeedLayerOf @:21209）。with(env) 里给不出名字
	   ⇒ ReferenceError 被 try/catch 吞掉 ⇒ 下面 §15b 那十几枚行为钉一起假红。所以把这两枚纯函数也从源码切片取进来：
	   它们都不在原那段算术层窗口里（:21209 / :21356），各自单独切一段，并钉死「切得出」以免锚漂了静默降级成桩。 */
	const seedLayerStart = CLIENT.indexOf("const inpaintSeedLayerOf =");
	const seedLayerEnd = CLIENT.indexOf("const inpaintPaintLayerImage =");
	ok(seedLayerStart > 0 && seedLayerEnd > seedLayerStart, "夹到 client 的 inpaintSeedLayerOf（1.0.3 起 §15b 桩件要用真函数，不是在这儿重写一套）");
	const sourceThumbStart = CLIENT.indexOf("const inpaintRefineSourceThumbOf =");
	const sourceThumbEnd = CLIENT.indexOf("const ComfyInpaintToolGlyph =");
	/* 1.0.3 T6a：整图缩略那枚真函数体内侧的两枚画布助手（client/index.js:20578 / :20594 一带，char 1053317 / 1053548）
	   以前这一节用不到，现在它是【§15b 全流程】的自由名 ⇒ 也从源码切片切进来（同一份实现，桩件不重写）。
	   两枚都在 inpaintRefineSourceThumbOf 之前、inpaintSeedLayerOf 之后 ⇒ 单独一段窗口，不与上面几段重叠。 */
	const canvasHelpersStart = CLIENT.indexOf("const inpaintCanvasOf =");
	const canvasHelpersEnd = CLIENT.indexOf("const inpaintSeedLayerOf =");
	ok(canvasHelpersStart > 0 && canvasHelpersEnd > canvasHelpersStart, "切片锚：两枚画布助手（inpaintCanvasOf / inpaintContextOf）切得出（整图缩略的真函数体要用它们）");
	ok(sourceThumbStart > 0 && sourceThumbEnd > sourceThumbStart, "夹到 client 的 inpaintRefineSourceThumbOf（同上）");
	/* 这一行【不用单独再喂一遍】：INPAINT_REFINE_SOURCE_MAX_EDGE 本来就落在 arithStart..arithEnd 那段窗口里
	   （client/index.js:20642，在 inpaintMaskBBoxOf 与 inpaintFitZoomOf 之间），再声明一次就是 SyntaxError。
	   只钉它确实在窗口内 ⇒ 缩略上限那枚数跟着源码走。 */
	ok(CLIENT.slice(arithStart, arithEnd).includes("const INPAINT_REFINE_SOURCE_MAX_EDGE ="), "夹到 INPAINT_REFINE_SOURCE_MAX_EDGE（在算术层窗口里，1.0.3 需求① 的整图缩略上限）");
const A = new Function(
	`${clientCutLine}\n${clientPadLine}\n${CLIENT.slice(arithStart, arithEnd)}\n${CLIENT.slice(seedLayerStart, seedLayerEnd)}\n${CLIENT.slice(canvasHelpersStart, canvasHelpersEnd)}\n${CLIENT.slice(sourceThumbStart, sourceThumbEnd)}\nreturn { inpaintMaskBBoxOf, inpaintRefineRectOf, inpaintRefineBodyOf, inpaintRefinePromptOf, inpaintRefineNoteOf, inpaintSeedLayerOf, inpaintRefineSourceThumbOf, inpaintCanvasOf, inpaintContextOf, INPAINT_MASK_ALPHA_CUT, INPAINT_REFINE_PAD_PX };`,
)();
eq(A.INPAINT_REFINE_PAD_PX, INPAINT_REFINE_PAD_PX, "漂移钉：卡片那枚外扩口径 == 服务端 INPAINT_REFINE_PAD_PX（两边写歪一点，指令里给模型的位置就跟着歪）");
/* 切片本身的两枚行为证据（node 里没有 DOM）：取不到源图 ⇒ 走 error:"empty" 那一支、不抛错；
   inpaintSeedLayerOf 拿服务端回执 + 同尺寸 ⇒ 出层。这两枚只证明「切进来的是能跑的真函数」，
   完整语义钉在 tests/verify-1.0.2-fix-preview-gallery.mjs（inpaintSeedLayerOf）与 §15b 全流程（sourceThumb）。 */
eqJson(A.inpaintRefineSourceThumbOf(null, { width: 8, height: 4 }), { error: "empty", dataUrl: "", width: 0, height: 0 }, "切片钉：inpaintRefineSourceThumbOf 切得出可跑的真函数（没有源图 ⇒ empty，不抛）");
eqJson(A.inpaintSeedLayerOf({ url: "https://x/m.png", width: 8, height: 4 }, { dataUrl: "" }, { width: 8, height: 4 }), { url: "https://x/m.png", width: 8, height: 4, sizeMatch: true }, "切片钉：inpaintSeedLayerOf 切得出可跑的真函数（回执同尺寸 ⇒ 出层）");
eq(A.INPAINT_MASK_ALPHA_CUT, 128, "外接矩形与提交那侧 inpaintBinaryPixelsOf 同一把阈值（同一份蒙版，两处读数不能打架）");
const W = 200;
const H = 100;
const rgbaPaint = (block) => {
	const data = new Uint8ClampedArray(W * H * 4);
	for (const [x0, y0, x1, y1, a] of block) {
		for (let y = y0; y <= y1; y += 1) {
			for (let x = x0; x <= x1; x += 1) {
				const i = (y * W + x) * 4;
				data[i] = 255;
				data[i + 1] = 255;
				data[i + 2] = 255;
				data[i + 3] = a;
			}
		}
	}
	return data;
};
{
	eqJson(A.inpaintMaskBBoxOf(rgbaPaint([[10, 10, 49, 29, 255]]), W, H), { x: 10, y: 10, w: 40, h: 20 }, "外接矩形：左上角含、宽高按像素数，坐标是【原图像素】（不是屏上、不是画布内缩）");
	eqJson(A.inpaintMaskBBoxOf(rgbaPaint([[5, 5, 5, 5, 128]]), W, H), { x: 5, y: 5, w: 1, h: 1 }, "阈值含等号：alpha 正好 128 算蒙版（与提交那侧同一条边界）");
	eq(A.inpaintMaskBBoxOf(rgbaPaint([[5, 5, 5, 5, 127]]), W, H), null, "负控：alpha 127 不算 ⇒ 空蒙版（软边擦到的那圈不会假装是覆盖）");
	eq(A.inpaintMaskBBoxOf(rgbaPaint([[5, 5, 9, 9, 0]]), W, H), null, "负控：RGB 全白但 alpha=0 ⇒ null（读的是 alpha 通道，不是颜色）");
	eqJson(A.inpaintMaskBBoxOf(rgbaPaint([[0, 0, 3, 3, 255], [190, 90, 199, 99, 255]]), W, H), { x: 0, y: 0, w: 200, h: 100 }, "两处笔迹分散在贴边两端 ⇒ 矩形拉到整图（下一步会夹住不出界）");
	eq(A.inpaintMaskBBoxOf(rgbaPaint([]), W, H), null, "负控：空蒙版 ⇒ null（卡片据此说「蒙版是空的」，不问模型）");
	eq(A.inpaintMaskBBoxOf(null, W, H), null, "负控：拿不到像素 ⇒ null，不抛错");
	eq(A.inpaintMaskBBoxOf(rgbaPaint([[1, 1, 2, 2, 255]]), 0, H), null, "负控：尺寸读不回来 ⇒ null（不拿 0 尺寸去扫）");
}
{
	eqJson(A.inpaintRefineRectOf({ x: 10, y: 10, w: 40, h: 20 }, { width: W, height: H }), { x: 0, y: 0, width: 70, height: 50 }, "左上贴边：外扩 20 夹回原图，只少扩、不裁出界（用户点名的「贴边也不出错」）");
	eqJson(A.inpaintRefineRectOf({ x: 50, y: 40, w: 60, h: 30 }, { width: W, height: H }), { x: 30, y: 20, width: 100, height: 70 }, "中间那块：四边各满扩 20");
	eqJson(A.inpaintRefineRectOf({ x: 150, y: 80, w: 40, h: 15 }, { width: W, height: H }), { x: 130, y: 60, width: 70, height: 40 }, "右下贴边：x1 夹到 200、y1 夹到 100（不会裁到图外）");
	eqJson(A.inpaintRefineRectOf({ x: 0, y: 0, w: 200, h: 100 }, { width: W, height: H }), { x: 0, y: 0, width: 200, height: 100 }, "整图蒙版 ⇒ 就是整图，不会扩成 240×140 的假图");
	eqJson(A.inpaintRefineRectOf({ x: 10, y: 10, w: 40, h: 20 }, { width: W, height: H }, 0), { x: 10, y: 10, width: 40, height: 20 }, "padPx=0 是合法值（不扩），不被当成假值回落成 20");
	eqJson(A.inpaintRefineRectOf({ x: 10, y: 10, w: 40, h: 20 }, { width: W, height: H }, NaN), { x: 0, y: 0, width: 70, height: 50 }, "padPx 是 NaN ⇒ 回落到 20，绝不把 NaN 写进坐标（那会让裁块整块消失）");
	eqJson(A.inpaintRefineRectOf({ x: 10, y: 10, w: 40, h: 20 }, { width: W, height: H }, -5), { x: 0, y: 0, width: 70, height: 50 }, "负外扩 ⇒ 同样回落（往里缩不是用户按这枚按钮要的东西）");
	eq(A.inpaintRefineRectOf(null, { width: W, height: H }), null, "负控：没有 bbox ⇒ null");
	eq(A.inpaintRefineRectOf({ x: 10, y: 10, w: 0, h: 20 }, { width: W, height: H }), null, "负控：0 宽 ⇒ null（不裁出 0 宽的那块）");
	eq(A.inpaintRefineRectOf({ x: 10, y: 10, w: 40, h: 20 }, { width: 0, height: 0 }), null, "负控：尺寸未知 ⇒ null");
}
{
	const ctxBox = { sessionId: "sess-7", workflow: "refine-h3", image: "C:\\pics\\room.png" };
	const crop = { bbox: { x: 10, y: 10, w: 40, h: 20 }, dataUrl: `data:image/png;base64,${PNG_B64}` };
	const body = A.inpaintRefineBodyOf(ctxBox, crop, "remove the cat", "inpaint/m.png");
	eq(body.cropPng.startsWith("data:"), false, "cropPng 交裸 base64（服务端两种形状都剥，裸的省一截长度）");
	eq(body.cropPng.length, PNG_B64.length, "…剥完就是那 60×40 的 PNG");
	eqJson(body.bbox, { x: 10, y: 10, w: 40, h: 20 }, "bbox 交的是【不带外扩】的外接矩形（外扩只体现在裁块上，服务端在指令里说明）");
	eq(validateInpaintRefineBody(body)?.error ?? null, null, "硬漂移钉：卡片拼出来的请求体过服务端白名单 ⇒ 不会一按就 400");
	/* 1.0.3 T6a：白名单长了 extraText / sourcePng / sourceWidth / sourceHeight 四枚，而这一发只交四个位置参数 ⇒
	   客户端那几枚【条件键】（client/index.js:20650-20673：没传就不带）不会被带出来。旧口径「与白名单一字不差」
	   把条件键当成必填键，是钉的口径过时、不是实现漂移。拆成两枚更准的：这一发的实际键集 + 客户端每一枚都在服务端白名单内。 */
	eq(Object.keys(body).sort().join(","), "bbox,cropPng,currentPrompt,image,maskPath,sessionId,workflow", "…四参调用形状下拼出的就是这七枚（extraText/source* 是条件键，没交就不带）");
	ok(Object.keys(body).every((key) => INPAINT_REFINE_FIELDS.includes(key)), "…客户端拼出的每一枚都在服务端白名单里（多一枚就 400 的那道防线仍在）");
	eq(body.currentPrompt, "remove the cat", "…带上去的是那条工具调用原来的句子（不是上一次改写后的，免得 refine 套 refine 越描越偏）");
	eq(body.maskPath, "inpaint/m.png", "…带回卡片现在挂着的那张蒙版");
	const bare = A.inpaintRefineBodyOf({ workflow: "w", image: "i" }, { bbox: null, dataUrl: "" }, "", "");
	eq(bare.sessionId, undefined, "没有 sessionId ⇒ 不带这个键（服务端据此走「没带 sessionId」那条更准的文案）");
	eq(bare.currentPrompt, undefined, "…空提示词不交空串（服务端会把「现在这句是空的」写进指令）");
	eq(bare.maskPath, undefined, "…卡片还没存过蒙版 ⇒ 不带 maskPath");
	eqJson(bare.bbox, { x: 0, y: 0, w: 0, h: 0 }, "…crop 没有 bbox 时交全 0，而不是 undefined（JSON 里 undefined 会整键丢掉）");
	has(validateInpaintRefineBody(bare)?.error ?? "", "缺少 cropPng", "负控：空 dataUrl 服务端会 400 ⇒ 卡片那侧 refineDescription 必须先挡（§15 钉住）");
	/* 1.0.3 T6a：上面 :807 那一发只交四个位置参数 ⇒ 客户端的条件键（extraText / sourcePng+sourceWidth+sourceHeight，
	   client/index.js:20650-20673）根本不会被带出来。旧口径「键集合与白名单一字不差」因此变成假红——不是实现漂移。
	   拆成两枚更准的钉：① 这一发的实际键集（按 :807 的调用形状）；② 客户端拼出的键必须是服务端白名单的【子集】
	   （多一枚就 400 的那道防线仍在）。条件键本身由 §15b 的 refineDescription 全流程行为钉覆盖。 */
	eq(Object.keys(body).sort().join(","), "bbox,cropPng,currentPrompt,image,maskPath,sessionId,workflow", "…四参调用形状下拼出的就是这七枚（extraText/source* 是条件键，没传就不带）");
	ok(Object.keys(body).every((key) => INPAINT_REFINE_FIELDS.includes(key)), "…客户端拼出的每一枚都在服务端白名单里（多一枚就 400 的那道防线）");
}
{
	eq(A.inpaintRefinePromptOf({ ok: true, refinedPrompt: "  a cat sleeping on a sofa  " }), "a cat sleeping on a sofa", "成功读数顺手 trim（前后空格不进输入框）");
	eq(A.inpaintRefinePromptOf({ ok: false, refinedPrompt: null }), "", "失败 ⇒ 空串，调用方据此【保留原句】");
	eq(A.inpaintRefinePromptOf({ ok: true }), "", "负控：ok:true 但没有句子 ⇒ 空串（不把 undefined 写进输入框）");
	eq(A.inpaintRefinePromptOf(null), "", "负控：回执形状不对 ⇒ 空串，不抛错");
	has(A.inpaintRefineNoteOf({ error: "模型收不到图片", notes: ["inputModalities = text"] }, 200), "模型收不到图片（inputModalities = text）", "失败原因把 error 与 notes 拼成一行给用户看");
	/* 「原提示词一个字没改」这句话是服务端每条失败 note 的收尾（§12 逐条钉过）；卡片只负责把它原样递出去，
	   自己补的两条兜底也必须以同一句收尾 —— 这里钉的就是卡片那两条兜底。 */
	eq(A.inpaintRefineNoteOf({}, 200).endsWith("原提示词一个字没改"), true, "卡片兜底一（200 空手而归）也以「原提示词一个字没改」收尾");
	eq(A.inpaintRefineNoteOf({}, 503).endsWith("原提示词一个字没改"), true, "卡片兜底二（非 2xx）同样收尾");
	eq(A.inpaintRefineNoteOf(null, undefined).endsWith("原提示词一个字没改"), true, "卡片兜底（回执完全不成形）同样收尾");
	has(A.inpaintRefineNoteOf({ error: "宿主这次没把附件服务交给插件。原提示词一个字没改。" }, 200), "原提示词一个字没改", "服务端那句原样递出去（卡片不稀释原因）");
	has(A.inpaintRefineNoteOf({}, 500), "精确描述失败（HTTP 500）：原提示词一个字没改", "HTTP 层失败也给一行话，不静默");
	has(A.inpaintRefineNoteOf({}, 200), "精确描述没拿到可用的改写：原提示词一个字没改", "200 但空手而归也说清");
	has(A.inpaintRefineNoteOf(null, 0), "原提示词一个字没改", "最坏形状（null 回执）也不空转");
}

section("§14 卡片裁图层：从【原图】上按原图坐标裁那块");
{
	const cropStart = CLIENT.indexOf("const inpaintRefineCropOf =");
	const cropEnd = CLIENT.indexOf("/* ---- 图标（SVG");
	ok(cropStart > 0 && cropEnd > cropStart, "夹到 inpaintRefineCropOf 那一段");
	const cropSlice = CLIENT.slice(cropStart, cropEnd);
	has(cropSlice, "drawImage(sourceImage,", "drawImage 的第一源是【原图】（模型要看的是那块画面长什么样，黑白蒙版看不出「要去掉的是哪样东西」）");
	hasNot(cropSlice, "drawImage(master", "负控：不从 master（黑+alpha 合成图）上裁（那只会交给模型一块黑白）");
	const MASTER = { __master: true };
	const SOURCE = { __source: true };
	const made = [];
	const drawn = [];
	const alphaBlock = rgbaPaint([[10, 10, 49, 29, 255]]);
	const cropRun = ({ masterCtx, outCtx, outCanvas, touch = true }) => {
		made.length = 0;
		drawn.length = 0;
		const fn = new Function(
			"inpaintContextOf",
			"inpaintCanvasOf",
			"inpaintMaskBBoxOf",
			"inpaintRefineRectOf",
			"INPAINT_REFINE_PAD_PX",
			`${cropSlice}\nreturn inpaintRefineCropOf;`,
		);
		return fn(
			(canvas) => (canvas === MASTER ? masterCtx : outCtx),
			(w, h) => {
				made.push({ width: w, height: h });
				return outCanvas ?? { toDataURL: () => "data:image/png;base64,AAAA" };
			},
			A.inpaintMaskBBoxOf,
			A.inpaintRefineRectOf,
			A.INPAINT_REFINE_PAD_PX,
		)(MASTER, SOURCE, { width: W, height: H }, touch ? undefined : 0);
	};
	const readOk = { getImageData: () => ({ data: alphaBlock }) };
	const drawOk = { drawImage: (...args) => { drawn.push(args); } };
	{
		const r = cropRun({ masterCtx: readOk, outCtx: drawOk });
		eq(r.error, null, "正控：有笔迹 ⇒ 裁出来了");
		eqJson(r.bbox, { x: 10, y: 10, w: 40, h: 20 }, "…bbox 是那块蒙版的外接矩形");
		eqJson(r.rect, { x: 0, y: 0, width: 70, height: 50 }, "…rect 是四边外扩 20 并夹回原图后的裁块（原图坐标）");
		eqJson(made, [{ width: 70, height: 50 }], "…新建的离屏画布就是裁块尺寸（不是整图，省一次大位图）");
		eqJson(drawn[0], [SOURCE, 0, 0, 70, 50, 0, 0, 70, 50], "…drawImage 的源是原图、源矩形用的是【原图坐标】的 rect.x/rect.y（这就是「按原图坐标裁」的硬证）");
		eq(r.dataUrl, "data:image/png;base64,AAAA", "…dataUrl 就是那块画布的导出结果");
	}
	{
		const r = cropRun({ masterCtx: { getImageData: () => ({ data: rgbaPaint([]) }) }, outCtx: drawOk });
		eq(r.error, "empty", "负控：空蒙版 ⇒ error=\"empty\"（卡片当场说「蒙版是空的」，一次模型都不问）");
		eq(r.dataUrl, "", "…不带 dataUrl");
		eq(made.length, 0, "…连离屏画布都不建（不白建一张 70×50）");
	}
	{
		const r = cropRun({ masterCtx: null, outCtx: drawOk });
		eq(r.error, "pixels", "负控：拿不到 master 的 2D 上下文 ⇒ error=\"pixels\"");
	}
	{
		const r = cropRun({ masterCtx: { getImageData: () => { throw new Error("跨源被挡"); } }, outCtx: drawOk });
		eq(r.error, "pixels", "负控：getImageData 抛错（跨源图被浏览器挡） ⇒ error=\"pixels\"，不把异常甩到点击上");
	}
	{
		const r = cropRun({ masterCtx: readOk, outCtx: { drawImage: () => { throw new Error("drawImage 被拒"); } } });
		eq(r.error, "pixels", "负控：drawImage 抛错 ⇒ error=\"pixels\"");
		eq(r.bbox !== null && r.rect !== null, true, "…但把已经算出的 bbox/rect 交回去（诊断时看得出算对了、栽在画布上）");
	}
	{
		const r = cropRun({ masterCtx: readOk, outCtx: drawOk, outCanvas: { toDataURL: () => { throw new Error("画布太大导不出"); } } });
		eq(r.error, null, "负控：toDataURL 抛错不当成裁图失败");
		eq(r.dataUrl, "", "…但 dataUrl 是空串（卡片据此说「导出成 PNG 失败」，绝不发一个空 body 给服务端）");
	}
	{
		const r = cropRun({ masterCtx: readOk, outCtx: drawOk, touch: false });
		eqJson(r.rect, { x: 10, y: 10, width: 40, height: 20 }, "外扩口径可以从外面传（padPx=0 ⇒ 不扩），卡片默认用 20");
	}
	const cropSrc = CLIENT.slice(CLIENT.indexOf("const inpaintRefineCropOf ="), CLIENT.indexOf("/* ---- 图标（SVG"));
	hasNot(cropSrc, "toBlob", "负控：不用 toBlob（异步且各家支持不一），toDataURL 同步拿到字节");
}

section("§15 卡片那条流程（源码钉：不提交、失败保原句、成功后把蒙版复制进新编辑区）");
{
	const flowStart = CLIENT.indexOf("const refineDescription = async () => {");
	const flowEnd = CLIENT.indexOf("const shownZoom = inpaintZoomOf");
	ok(flowStart > 0 && flowEnd > flowStart, "夹到 refineDescription 那一段");
	const flow = CLIENT.slice(flowStart, flowEnd);
	has(flow, "if (busy === true || refining === true) return;", "防重复：正在跑或提交在跑 ⇒ 当场返回（按钮同刻也 disabled，两处都设）");
	eq(countOf(flow, "jsonPostStatus(INPAINT_REFINE_ROUTE"), 1, "整条流程只 POST 一次 refine（不自作主张跑第二发）");
	for (const banned of [INPAINT_RUN_ROUTE_PATH, "/comfyui/inpaint/run", "/comfyui/inpaint/board", "/comfyui/inpaint/mask/upload"]) {
		hasNot(flow, banned, `负控：refine 这条里【不】出现 ${banned}（recon R4 的命门：改提示词绝不顺手提交跑图）`);
	}
	for (const note of ["原图信息还没读回来", "原图取不回来", "蒙版是空的（没有笔迹）", "画布取不到像素", "导出成 PNG 失败"]) {
		has(flow, note, `前置条件不满足时当场说明：「${note}」`);
	}
	/* 五条前置说明里有四条用整句「没有做精确描述」，第五条（原图取不回来）用的是「……没有做」收尾：
	   钉法改成「五条都在 + 每条都明说没做」，不去数一个措辞的频次（那只会把文案钉死，不钉住事实）。 */
	eq(flow.match(/没有做精确描述|裁那一小块，没有做/g)?.length, 5, "这五条前置说明都明说了「没做」（不含糊、不静默）");
	has(flow, "精确描述要按原图像素裁那一小块，没有做", "…第五条也说清没做，并给出原因（取图票过期）");
	has(flow, "const seq = (refineSeqRef.current += 1);", "…每次按都占一个序号");
	has(flow, "setRefining(true);", "…按下去就置 refining（按钮变「…」并 disabled = 规格里的 loading 防重复）");
	has(flow, "if (seq !== refineSeqRef.current) return;", "…回来时先对序号：过期那一发的结果不覆盖后来的（连点两下不会写出旧句子）");
	const noteFail = flow.indexOf("const failNote = inpaintRefineNoteOf(");
	const setRefined = flow.indexOf("setRefinedPrompt(");
	ok(noteFail > 0 && setRefined > noteFail, "失败先写原因再返回 ⇒ setRefinedPrompt 排在失败分支【之后】（拿不到改写就一个字不改）");
	has(flow.slice(noteFail, noteFail + 320), "return;", "…失败分支立刻 return，不往下走蒙版那一步");
	has(flow, "inpaintRefinePromptOf(payload)", "…读数走纯函数（空串就是「没拿到」）");
	const maskPost = flow.indexOf("jsonPostStatus(INPAINT_FORM_MASK_ROUTE");
	const clearBlock = flow.indexOf("if (copied === true) {");
	ok(maskPost > 0 && clearBlock > maskPost, "成功之后先按提交口径落一次蒙版，再清本地笔迹（顺序错了就是「复制到新编辑区」没真复制）");
	/* 窗口口径从「clearBlock + 260 字符」改成「到这一格的收尾那行为止」：0.9.11 复测轮在这里补了一段说明注释
	   （F2 为什么改），把 260 那扇窗撑破了 ⇒ 老口径会把合法的改动判红。收紧到块边界，语义不变：
	   清笔迹/层只能发生在 copied===true 那一格里，跑到格外面去就是错的。 */
	has(flow.slice(clearBlock, flow.indexOf("setHistoryTick((n) => n + 1);", clearBlock)), "strokesRef.current = [];", "…清笔迹/层只发生在 copied===true 那一格里（蒙版落盘失败就【不动】用户的笔迹）");
	/* 0.9.10 轮登记的真机观感 F2（CHANGELOG.md 0.9.10 段：这一发之后「撤销」按钮变灰）在 1.0.0 的收口形状：
	   不再有「整栈清空」那行，入栈仍然排在换层之前。1.0.0 t7（收 t9 复核的 (c)）又把入栈再往前挪一格：
	   它落在【蒙版落盘成功那一格里、换 maskPathRef 之前】—— pushHistory 存的正是「改动之前」那四件套
	   （笔迹 / 层 / 清空标记 / 蒙版路径），入栈晚于那一次赋值，快照里的蒙版路径就已是刚落盘的新那份，
	   撤销只能回笔迹与图层、回不去蒙版指针（当时那句注释因此与代码不符）。行为级证据在 §15b ③。 */
	const pushAt = flow.indexOf('pushHistory("refine");');
	const maskAssignAt = flow.indexOf("maskPathRef.current = maskSaved.data.path;");
	ok(pushAt > maskPost && pushAt < maskAssignAt, "t7 收 t9-(c)：入栈排在落盘 POST 之后、换 maskPathRef 之前 ⇒ 快照里那份蒙版路径是【改写前】的（撤销回得去）");
	ok(pushAt < flow.indexOf("strokesRef.current = [];"), "F2 收口：入栈仍然排在换层【之前】（先存改动前那份，再换上刚落盘那一份）");
	ok(!flow.slice(clearBlock, flow.indexOf("} finally {")).includes('pushHistory("refine");'), "…入栈不在 copied===true 那一格里（在那里入栈，快照里的蒙版路径已经是新那份）");
	ok(!flow.slice(clearBlock, flow.indexOf("} finally {")).includes("historyRef.current = [];"), "F2 收口：这一格不再有「整栈清空」那行（清空正是撤销按钮变灰的成因）");
	has(flow, "蒙版没复制成功：编辑区里还是你原本那份笔迹", "…落盘不成功把这件事说出来（不拿「复制失败」当借口把画弄没）");
	has(flow, "没有提交，要跑仍然按「提交修改」", "…成功那行也写死「没有提交」（用户一眼知道这发没跑图）");
	has(flow, "if (seq === refineSeqRef.current) setRefining(false);", "…收尾按序号解 refining（过期那一发不会把正在跑的那发的转圈关掉）");
	/* 0.9.11 R7（t3 F1，high）：上面那枚钉在【有缺陷的实现】上也照样绿 —— 那一句当时挂在 try/catch 之后，
	   而 try 里有两个早退的 return（过期那一发、「没改成」那一支）会直接跳过它。于是降级那一发（没有视觉模型 /
	   没有 llm / no-vision / 409 / 超时）把 refining 永久留成 true：按钮点不动、running 永久 "1"。
	   下面两枚钉的是修好的形状（收尾在 finally 里），真正的行为验证在 §15b（把同一段真跑一遍）。 */
	has(flow, "} finally {", "…收尾写在 finally 里 ⇒ 任何一条早退的路都过它（0.9.10 那一版挂在 try/catch 之后，两个 return 跳过它）");
	ok(flow.indexOf("} finally {") > flow.indexOf("const seq = (refineSeqRef.current += 1);"), "…finally 排在【占号】之后 ⇒ 连按两下时那一发也各有自己的收尾");
	eq(countOf(flow, "setRefining(false)"), 1, "…收尾全篇只有一处（一处 + finally，不是每个 return 前各补一份 —— 补三份迟早漏一份）");
	/* 0.9.11 R1（用户 2026-12-24 验收① + 队长裁定 D1）把 0.9.10 那条负控翻了过来：
	   「改写后的句子不进持久化草稿」正是缺陷的一半 —— 用户按完按钮过了一会儿回来看，
	   预览又变回原句，于是判定「点了没反应」。现在改写成功【当场】写进本卡快照（空串不写键，
	   旧快照照旧读成「没改写过」），并且这一发要有看得见的四态回执：正在跑 / 已改写 / 模型没改写 / 失败。
	   下面这几枚新钉钉的就是这四态与那句写回，不再钉「不落盘」。 */
	has(flow, "writePrefs({ refinedPrompt", "改写好的句子当场进本卡快照（刷新 / 折叠回来仍是这一句，不再回原句）");
	eq(countOf(flow, "writePrefs({ refinedPrompt"), 2, "…成功那一发写两次：拿到句子一次、蒙版复制成功再补一次（后者还要带 maskPath，两处都显式带句子，不读旧闭包）");
	has(flow, "const refineGuard = (text) => {", "…五条前置挡下的分支共用那一枚「note + 强调回执」的写法（0.9.10 只有一行灰字）");
	eq(countOf(flow, "refineGuard("), 5, "…定义之外正好五条前置各调一次（尺寸不符 / 取不到这张图 / 没有可用的会话模型 / 裁块失败或过大 / 网络抛错；一条都不许退回只写 note）");
	has(flow, 'kind: "progress"', "…按下去立刻有一行「正在跑」（本地模型几十秒，这一点正是用户验收① 断的地方）");
	has(flow, "正在按蒙版那一小块改写提示词（裁块", "…那一行说清在等什么、要不要跑图");
	has(flow, 'kind: "warn"', "…模型原样交回时明说「没有改写」，而不是让用户对着一行灰字猜");
	has(flow, "const unchanged = refined.trim()", "…原样交回的判据在卡片这一侧（trim 比对原句）");
	has(flow, 'kind: "ok"', "…改成了有一行强调回执，指到提示词那一行的旧→新对照");
	has(flow, 'kind: "error"', "…失败（含网络抛错）也是强调回执，并写明提示词与蒙版都没动、可以重试");
	hasNot(flow, "inpaintRunDraftOf", "负控：refine 不碰提交草稿（跑图那条路一个字不变）");
}
section("§15b 卡片这一发【真跑一遍】（0.9.11 R7 · t3 F1：转圈必须无条件收尾）");
{
	const flowStart = CLIENT.indexOf("const refineDescription = async () => {");
	const flowEnd = CLIENT.indexOf("const shownZoom = inpaintZoomOf");
	const flowBody = CLIENT.slice(flowStart, flowEnd);
	ok(flowStart > 0 && flowEnd > flowStart, "…夹到与 §15 同一整段（源码钉之外，这一节把同一份代码当函数跑）");
	/* 为什么要有这一节：§15 那枚「收尾」钉在【有缺陷的实现】上也照样绿（那一行当时就在文件里，只是挂在
	   try/catch 之后，try 里的 return 会跳过它）—— 纯文案钉看不见「谁在什么时候真的把转圈解掉」。
	   这里把卡片里那【同一份】refineDescription 装进桩件跑（with(env) 喂闭包里的自由变量），
	   断的是状态收尾：refining 有没有回 false、按钮还能不能再按、再按有没有真的发出第二发 POST。
	   桩件用真函数 A.inpaintRefineBodyOf / inpaintRefinePromptOf / inpaintRefineNoteOf（§13 那份），
	   所以「降级载荷读成空串 ⇒ 走失败分支」这条链是通的，不是我在这里另写一套判定。 */
	const okPayload = (prompt, model) => ({ status: 200, ok: true, data: { ok: true, refinedPrompt: prompt, model: model ? { model } : null, crop: { width: 44, height: 34 }, bbox: { x: 3, y: 4, w: 4, h: 2 } } });
	const DEGRADED = { status: 200, ok: true, data: { ok: false, note: "这次会话没有可用的视觉模型（no-model）：精确描述要看得懂图像的那一个" } };
	/* 1.0.3 T6a（夹具补齐，非摘断言）：卡片那一发在 POST 之前多算一枚【整图缩略】（flow 第 41 行），紧接着第 43 行
	   无条件把它的读数喂进 inpaintRefineBodyOf。这一枚自由名以前不存在于 flow ⇒ env 里没有它；t3 加上之后
	   with(env) 认不出 ⇒ ReferenceError 从 refineDescription 抛出（那一行在 try 之外）⇒ §15b 十几枚行为钉一起假红
	   （降级那发 posts=0、成功支的入栈/落盘/writePrefs/loadMaskLayer 全归零）。桩件怎么接、为什么不能直接接真实现，
	   写在下面 env 里那一枚的注释上（要点：浏览器主路已由 tests/verify-1.0.3-client-refine-extra.mjs 钉住，
	   这一节跑的是「整图缩略没取到 ⇒ 只按裁图改，这一发照发」那一支）。 */
	const makeCard = (post) => {
		const st = { refining: false, busy: false };
		const seqRef = { current: 0 };
		const calls = [];
		const posts = [];
		/* 1.0.2 需求②（t2：蒙版按【预览表】记忆）：顺手记下每一发的 body，
		   §15b ③ 拿它在「复制蒙版」那一发上钉 cardId 有没有带上本卡那枚（落盘按卡寻址）。 */
		const bodies = [];
		const push = (name, value) => calls.push([name, value]);
		const env = {
			get refining() { return st.refining; },
			get busy() { return st.busy; },
			setRefining: (v) => { st.refining = v; push("setRefining", v); },
			setNote: (v) => push("setNote", v),
			setRefineFeedback: (v) => push("setRefineFeedback", v),
			setRefinedPrompt: (v) => push("setRefinedPrompt", v),
			setMaskTile: (v) => push("setMaskTile", v),
			setGalleryBroken: (v) => push("setGalleryBroken", v),
			setHistoryTick: () => push("setHistoryTick"), setBoardTick: () => push("setBoardTick"),
			/* 0.9.10 F2（1.0.0 T5 收口）+ t7 收 t9-(c)：入栈现在发生在【蒙版落盘成功、换 maskPathRef 之前】，
			   所以这一段流会调 pushHistory。桩件因此得给它一个名字，否则 with(env) 里 ReferenceError；
			   顺手记下【入栈那一刻】具里的 maskPath —— 这是 t9-(c) 的行为级证据：那一句必须还是【改写前】
			   那份（"" 起步），不能是刚落盘的新路径。记进 calls 之后，下面 ③ 按值断。 */
			pushHistory: (label) => {
				push("pushHistory", label);
				push("maskPathAtPush", env.maskPathRef.current);
			},
			setMasterBuild: () => push("setMasterBuild"), setDisplayTick: () => push("setDisplayTick"),
			size: { width: 8, height: 4 },
			masterRef: { current: { canvas: "master" } },
			sourceReady: true,
			sourceImageRef: { current: { img: "source", width: 8, height: 4 } },
			strokesRef: { current: [] }, layersRef: { current: [] }, redoRef: { current: [] }, historyRef: { current: [] }, clearedRef: { current: false },
			refineSeqRef: seqRef,
			maskPathRef: { current: "" },
			/* 1.0.2 需求②：refineDescription 成功后落盘那一发现在读这一枚 —— client/index.js:22011 的
			   inpaintMaskSaveBodyOf meta 带 cardId: cardIdRef.current（与提交那发 :21864 同口径）。
			   with(env) 里缺这个名字 ⇒ ReferenceError ⇒ 蒙版复制那一发整段被吞 ⇒ 下面 ③ 那六枚钉一起假红
			   （复制蒙版 1→0、pushHistory 1→0、label undefined、入栈快照 undefined、新路径 ""、writePrefs 2→1）。
			   这里给固定占位值：只验「发不发、带不带 cardId」，id 的归一口径钉在 lib/inpaint.js 与
			   tests/verify-1.0.2-fix-preview-gallery.mjs §5 那侧，不在这重复一套。 */
			cardIdRef: { current: "pc-refine-01" },
			sessionId: "sess-T", workflowArg: "h3-inpaint", image: "D:/pics/a.png", promptArg: "把背景改成砖墙",
			INPAINT_REFINE_ROUTE: INPAINT_REFINE_ROUTE_PATH,
			INPAINT_FORM_MASK_ROUTE: "/comfyui/inpaint/mask",
			inpaintRefineBodyOf: A.inpaintRefineBodyOf,
			inpaintRefinePromptOf: A.inpaintRefinePromptOf,
			inpaintRefineNoteOf: A.inpaintRefineNoteOf,
			/* 1.0.3 T6a（t3 需求①）：卡片那一发在 POST 之前多算一枚【整图缩略】（client/index.js:23045，flow 内第 41 行），
			   紧接着 :23047 无条件把它的读数喂进 inpaintRefineBodyOf。这一枚自由名以前【不存在】于 flow ⇒ 这一节的
			   env 里没有它；t3 加上之后 with(env) 认不出 ⇒ ReferenceError 从 refineDescription 抛出（那一行在 try 之外，
			   挂在 await 上）⇒ §15b 十几枚行为钉一起假红（降级那发 posts=0、成功支的入栈/落盘/writePrefs/loadMaskLayer
			   全归零）。下面那一枚桩件说明为什么这一枚【不能】接 §13 的真实现。 */
			/* 裁块那一枚仍是桩件（1.0.2 起就是）：这一节要钉的是【收尾与落盘】，不是裁图算术 ——
			   裁块的语义钉在 §13/§14（切片真函数）。补一枚远小于任何上界的字节数即可：夹具补齐，不是摘断言——
			   「裁块失败或过大 ⇒ refineGuard 五条前置各调一次」那条源码钉（本文件 :1020 countOf=5）一字未动。 */
			inpaintRefineCropOf: () => ({ error: null, bbox: { x: 10, y: 10, w: 40, h: 20 }, rect: { x: 6, y: 6, width: 44, height: 34 }, dataUrl: "data:image/png;base64,AAAA" }),
			inpaintSeedLayerOf: A.inpaintSeedLayerOf,
			/* ——为什么这一枚【不是】接 §13 那份真实现（t14 披露）：真 inpaintRefineSourceThumbOf 体内侧调的是卡片
			   作用域的 inpaintCanvasOf → window.document.createElement；with(env) 只能盖住 flow 里写出的名字，
			   node 也没有 document ⇒ 那份真实现在 node 里【必然】抛 ReferenceError。浏览器主路（画得出 ⇒ error:null、
			   sourcePng 三键一起带）已经由 tests/verify-1.0.3-client-refine-extra.mjs 那侧钉住；这一节要跑的是卡片注释里
			   那条「整图缩略没取到：裁图仍在，这一发照发」的行为路径 ⇒ 桩件交 error:"pixels"（正是真函数在拿不到画布时
			   【自己交回】的那一枚值，见它源码里 `if (!ctx) return { error: "pixels", … }`），于是卡片走 flow 第 42 行
			   那句降级进度话、随后照常发这一发 ⇒ 下面「降级文案」与全部收尾钉都跑在真机那条路上。
			   「没有源图 / 尺寸读不回来 ⇒ error:"empty"」那一支仍由上面 §13 的切片钉（:793 A.inpaintRefineSourceThumbOf(null, …)）
			   用【真实现】守着：两条合起来才是这一枚函数的完整覆盖面，没有摘断言。 */
			inpaintRefineSourceThumbOf: (img, size) => (img && size && Number(size.width) > 0 && Number(size.height) > 0
				? { error: "pixels", dataUrl: "", width: 0, height: 0 }
				: { error: "empty", dataUrl: "", width: 0, height: 0 }),
			/* 1.0.3 T6a（t3 需求①，同 §7 :812 那枚拆口径的披露）：卡片第 43 行现在多交两枚 ——
			   precisionNoteRef.current（「精准描述补充」那一句）与整图缩略读数。桩件这一节【没有】DOM 画布 ⇒
			   缩略必然取不到 ⇒ inpaintRefineBodyOf 交回的键集只有七枚（不带 extraText / sourcePng / sourceWidth /
			   sourceHeight）。这不是断言松掉：那四枚条件键的存在性与上限钉在【服务端】§4/§5（未知字段族、12MiB 上界）
			   与浏览器侧 tests/verify-1.0.3-client-refine-extra.mjs；这一节要跑的是收尾链，缩略取不到不拦那一发。 */
			/* 1.0.3 需求①：那一发还多读一枚「精准描述补充」的具（precisionNoteRef，卡片上那行单行 input）。
			   with(env) 里认不出它 ⇒ ReferenceError 被 try/catch 吞 ⇒ §15b 整节假红。桩件给空串 = 用户没补充，
			   走「不带 extraText 键」那一支（卡片 :23047 交的是 precisionNoteRef.current）；带补充那一条的行为钉
			   在 tests/verify-1.0.3-client-refine-extra.mjs 那侧，不在这儿重复一套。 */
			precisionNoteRef: { current: "" },
			/* :23119 的就地换层链（0.9.11 D1）：seedLayer 出层后调 loadMaskLayer(url)。桩件里没有画布可铺，
			   只记「调没调到、交的是哪一层的 url」—— 该不该出层由上面那枚真 inpaintSeedLayerOf 决定，不在这儿判定。 */
			loadMaskLayer: (url) => push("loadMaskLayer", url),
			inpaintExportMaskOf: () => ({ ink: true, dataUrl: "data:image/png;base64,BBBB" }),
			inpaintMaskSaveBodyOf: (meta, url) => ({ ...meta, pngBase64: url }),
			flushPrefs: () => push("flushPrefs"),
			writePrefs: (patch) => push("writePrefs", patch),
			jsonPostStatus: async (path, body) => { posts.push(path); bodies.push({ path, body }); return post(path, body, seqRef); },
		};
		const run = new Function("env", `with (env) {\n${flowBody}\nreturn refineDescription;\n}`)(env);
		return {
			run, st, posts, bodies, seqRef, env,
			last: (name) => { for (let i = calls.length - 1; i >= 0; i -= 1) if (calls[i][0] === name) return calls[i][1]; return undefined; },
			count: (name) => calls.filter((row) => row[0] === name).length,
			postsTo: (path) => posts.filter((p) => p === path).length,
		};
	};
	/* ① 降级载荷（没有视觉模型 / 没有 llm / no-vision / 409 / 超时都落在这里：卡片只认 refinedPrompt 读成空串）
	   ⇒ 转圈必须停、按钮必须恢复可用、再按一次必须真的发出第二发。F1 报的正是这一发以前永久卡住。 */
	{
		const card = makeCard(() => DEGRADED);
		await card.run();
		eq(card.st.refining, false, "F1 现场①：降级那一发跑完，refining 必须回 false（转圈停）");
		eq(card.last("setRefining"), false, "…收尾真的调到了 setRefining(false)（不是「语句在文件里但这一发没走到」）");
		eq(card.last("setRefineFeedback")?.kind, "error", "…同时有一行强调回执说清为什么没改成");
		eq(card.last("setRefinedPrompt"), undefined, "…没拿到的那一句话都不写（失败不写回，也不清空原句）");
		eq(card.postsTo("/comfyui/inpaint/mask"), 0, "…降级那一发不发蒙版复制那一发 POST");
		await card.run();
		eq(card.postsTo(INPAINT_REFINE_ROUTE_PATH), 2, "F1 的验收点：降级之后同一枚按钮还能再按，第二发 POST 真的发出去了（以前 refining 卡住 ⇒ 这一发压根没出去）");
	}
	/* ② 反证：把收尾挪回 0.9.10 的写法（try/catch 之后），同一节桩件就必须红 —— 证明上面这几枚钉【会咬】，
	   不是恰好绿的源码钉。这一段跑的是拼装出来的旧形状，不碰工作区任何文件。 */
	{
		const finAt = flowBody.indexOf("} finally {");
		ok(finAt > 0, "反证的前提：当前实现确实走 finally 收尾");
		const oldShape = `${flowBody.slice(0, finAt + 1)}\n\t\t\t\tif (seq === refineSeqRef.current) setRefining(false);\n\t\t\t};\n`;
		ok(!oldShape.includes("finally"), "…反证那份就是把 finally 换回 try/catch 之后的裸收尾（0.9.10 的形状）");
		const card = makeCard(() => DEGRADED);
		const runOld = new Function("env", `with (env) {\n${oldShape}\nreturn refineDescription;\n}`)(card.env);
		await runOld();
		eq(card.st.refining, true, "…旧形状下降级那一发把 refining 永久留成 true ⇒ 上面①那枚钉在旧实现上必红（这不是 vacuous）");
		await runOld();
		eq(card.postsTo(INPAINT_REFINE_ROUTE_PATH), 1, "…旧形状下再按一次也发不出去（if (refining) return 把它挡死）⇒ 用户只能刷新卡片，正是 F1 的现场");
	}
	/* ③ 成功：写回那句 + 蒙版复制那一发 + 收尾；④ 原样交回：不算改写（refinedPrompt 置空）+ 收尾；
	   ⑤ 抛错：也是强调回执 + 收尾。三档都必须把转圈解掉。 */
	{
		const card = makeCard((path) => (path === INPAINT_REFINE_ROUTE_PATH ? okPayload("砖墙背景，夜里侧光打上去", "local-vision") : { status: 200, ok: true, data: { path: "D:/store/masks/x-sdeadbeef.png", url: "/comfyui/outpaint/source?ticket=1", width: 8, height: 4 } }));
		await card.run();
		eq(card.last("setRefinedPrompt"), "砖墙背景，夜里侧光打上去", "成功：改写好的那句写回当前编辑区");
		eq(card.last("setRefineFeedback")?.kind, "ok", "…成功有一行强调回执（旧→新对照在那一行里）");
		eq(card.postsTo("/comfyui/inpaint/mask"), 1, "…成功后按提交口径复制一次蒙版");
		/* 1.0.2 需求②（t2）：这一发按【本张预览表】寻址 —— body 里得带 cardId，且就是卡片那枚（这里是桩值）。
		   少了它，服务端只能退回「条目 + 原图 + 会话」那一格，模型侧「复用刚才画好的蒙版」就接不上（用户 m00511）。
		   第二条钉的是 cardId 是【加】上去的，旧的寻址三件一件没少（会话隔离与按图寻址都还在那儿）。 */
		const maskSaveBody = card.bodies.find((row) => row.path === "/comfyui/inpaint/mask")?.body;
		eq(maskSaveBody?.cardId, "pc-refine-01", "…复制蒙版那一发带的是本卡那枚预览表 id（落盘按卡寻址，不是按条目）");
		ok(
			maskSaveBody?.workflow === "h3-inpaint" && maskSaveBody?.image === "D:/pics/a.png" && maskSaveBody?.sessionId === "sess-T",
			`…那一发的 body 旧的寻址三件（workflow/image/sessionId）一件没少，cardId 是加上去的：${JSON.stringify(maskSaveBody ?? null)}`
		);
		/* 0.9.10 轮 F2（真机：「复制到新编辑区」之后「撤销」按钮变灰）在 1.0.0 的收口口径：
		   蒙版复制成功 ⇒ 换层【之前】必须先 pushHistory 一次，撤销栈不为空 ⇒ 那枚按钮不会变灰，
		   用户刚画的几笔撤得回来。以前这里是 historyRef.current = []（整栈清掉）。
		   失败与降级那两支一笔都不动画布 ⇒ 一次都不能入栈（免得栈里出现「什么都没改」的假步）。 */
		eq(card.count("pushHistory"), 1, "F2 收口：成功那一支在换层之前入栈一次（撤销栈不为空 ⇒ 按钮不变灰）");
		eq(card.last("pushHistory"), "refine", "…入的那一步标的是这次改写的名字（撤销读数与 0.9.7 ⑦ 那套 label 口径同族）");
		eq(card.env.historyRef.current.length, 0, "…桩件里的 historyRef 本身不再被这段代码清空（清空那行已删；入栈走的是 pushHistory 那枚桩）");
		/* t9 复核的 (c)：入栈时机。快照里的蒙版路径必须是【改写前】那一份 —— 桩件在 pushHistory 被调到的
		   那一刻读 env.maskPathRef.current，读到 "" 才算对（这里夹具起步是 ""，落盘返回的是 x-sdeadbeef.png）。
		   旧时机（在 copied===true 那一格里入栈）会读到新路径 ⇒ 撤销只回笔迹与图层，蒙版指针回不去。 */
		eq(card.last("maskPathAtPush"), "", "t7 收 t9-(c)：入栈那一刻快照里的蒙版路径还是【改写前】那份（撤销一步连蒙版指针一起回）");
		eq(card.env.maskPathRef.current, "D:/store/masks/x-sdeadbeef.png", "…落盘之后才换成新那一份（新路径本身要留下，提交用的就是它）");
		eq(card.st.refining, false, "…成功也要收尾（成功那一支以前不卡，这里防的是改动把它带歪）");
		eq(card.count("writePrefs"), 2, "…成功那一发写两次快照（句子一次、蒙版复制成功再补 maskPath 一次）");
		const card2 = makeCard(() => okPayload("把背景改成砖墙", "local-vision"));
		await card2.run();
		eq(card2.last("setRefinedPrompt"), "", "…模型原样交回 ⇒ 不算改写：refinedPrompt 置空，提交仍用原句");
		eq(card2.last("setRefineFeedback")?.kind, "warn", "…原样交回走 warn（「没有改写」明说，不是让用户猜）");
		eq(card2.st.refining, false, "…这一支也收尾");
		const card3 = makeCard(() => { throw new Error("network down"); });
		await card3.run();
		eq(card3.last("setRefineFeedback")?.kind, "error", "…抛错也是强调回执");
		eq(card3.st.refining, false, "…抛错也收尾（catch 之后进 finally）");
	}
	/* ⑥ 连按两下：迟到的旧响应【不能】把新那一发的转圈关掉 —— seq 护栏在 finally 里照样生效。 */
	{
		const card = makeCard((_path, _body, seqRef) => { seqRef.current += 1; return DEGRADED; });
		await card.run();
		eq(card.seqRef.current, 2, "…桩件在 await 里占了新号（模拟等待期间又按了一次）");
		eq(card.st.refining, true, "…旧那一发的收尾被 seq 护栏挡住 ⇒ 转圈留着归新那一发（这是裁定要保留的语义，不是漏）");
		eq(card.last("setRefineFeedback")?.kind, "progress", "…迟到的旧响应也不把回执改写成失败（用户看到的还是「正在跑」）");
		eq(card.last("setRefinedPrompt"), undefined, "…旧那一发更不写句子");
	}
}
{
	eq(CLIENT.includes('const INPAINT_REFINE_ROUTE = "/comfyui/inpaint/refine";'), true, `漂移钉：卡片里的路由字符串 == 服务端 ${INPAINT_REFINE_ROUTE_PATH}`);
	eq(INPAINT_REFINE_ROUTE_PATH, "/comfyui/inpaint/refine", "…服务端那一条同字");
	has(CLIENT, '"data-inpaint-refine": "1"', "卡片上确实有这颗按钮的标记（夹具靠它找）");
	has(CLIENT, 'refining === true ? "改写中…" : "精确描述"', "…按下去 label 变「改写中…」= 规格要的 loading（0.9.11 R1：光一个「…」传达不了在等什么）");
	/* 0.9.11 R1：这一组钉的是「看得见的那一下」——四态回执那一行 + 旧→新对照 + 「已改写」标 + 句子写回本卡。
	   用户验收① 断的不是插件内部有没有记状态，而是卡上有没有多出可读的东西。 */
	has(CLIENT, '"aria-busy": refining === true ? "true" : "false"', "…同一时刻 aria-busy 也跟上（读屏与自动化都看得见这一发在跑）");
	/* 0.9.11 R7（t3 F1）：这一枚把 §15b 断的【状态】与卡上那个【属性】接起来 —— 审查要的是
	   「降级后 data-inpaint-refine-running 回到 "0"、按钮 disabled === false」。这一行钉死属性读的就是
	   同一枚 refining（加上 :disabled 那枚钉），于是 §15b 里 eq(st.refining, false) 就是那条验收的等价形式。 */
	has(CLIENT, '"data-inpaint-refine-running": refining === true ? "1" : "0"', "…running 属性读的就是这一枚 refining ⇒ §15b 断 refining 收尾回 false，等价于卡上 running 回 \"0\"（不是两处各存一份状态）");
	has(CLIENT, '"data-inpaint-refine-feedback"', "…四态回执那一行带状态标记（kind 直接写在属性上，夹具读属性不读文案）");
	has(CLIENT, '"data-inpaint-prompt-chip"', "…改写成功时回显行挂一枚「已改写」标");
	has(CLIENT, '"data-inpaint-prompt-before"', "…旧句划掉留在旁边（旧→新对照，不是把新句悄悄换上去）");
	has(CLIENT, '"本轮提交用的提示词"', "…回显标签不再写「已提交提示词」（裁定 D1：那句读起来像已经跑过了）");
	hasNot(CLIENT, '"已提交提示词"', "…旧标签一个字都不留");
	has(CLIENT, "out.refinedPrompt = state.refinedPrompt", "…改写句进本卡快照（裁定 D1：刷新 / 折叠回来仍是这一句）");
	has(CLIENT, 'refinedPrompt: typeof src.refinedPrompt === "string" ? src.refinedPrompt : ""', "…旧快照没这个键 ⇒ 读成「没改写过」（不升 v、不迁移旧快照）");
	has(CLIENT, 'setRefinedPrompt("")', "…按下「清空蒙版」时改写句一并清掉（那块没了，句子就没有对应的块了）");
	ok(CLIENT.indexOf('"data-inpaint-refine"') < CLIENT.indexOf('"data-inpaint-submit"'), "…它排在「提交修改」旁边（用户点名的位置）");
	has(CLIENT, 'disabled: refining === true || busy === true', "…正在改写或正在提交 ⇒ disabled（双重防重复）");
	has(CLIENT, '"data-inpaint-prompt-source"', "…回声行带来源标记（用户看得出输入框里现在是原句还是改写句）");
	has(CLIENT, 'const effectivePrompt = refinedPrompt !== "" ? refinedPrompt : promptArg;', "…回声与提交草稿读同一枚合并值（不出现「显示一句、跑图另一句」）");
	eq(countOf(CLIENT, "const effectivePrompt"), 1, "…合并只做一次（只有一处定义）");
	has(CLIENT, "蒙版与原图的画布取不到像素（跨源被挡）", "…跨源失败那条写给用户（recon R4 §7 的第一号技术风险）");
	hasNot(CLIENT, "prompt: refinedPrompt", "负控：提交草稿不直接读 refinedPrompt（走 effectivePrompt 那一枚，别留两条路）");
	/* 0.9.11 R7（t3 F3）：上面那枚负控只说「别走另一条路」，从没钉过「那条路真的读到了合并值」。
	   光有 hasNot 的话，把 prompt: effectivePrompt 改成 prompt: promptArg 也照样全绿 —— 那正是
	   「显示一句、跑图另一句」的翻身路。这里把两处读数各钉一枚正面钉。 */
	has(CLIENT, "prompt: effectivePrompt", "…提交草稿读的是改写后的那句（精确描述成功后，跑图用的就是预览那一行的句子）");
	has(CLIENT, "inpaintPromptSubmittedOf(effectivePrompt)", "…空提示词护栏读的是同一枚真值（护栏与草稿判的不是两份东西，否则会出现「护栏放行但草稿为空」）");
}

/* ---------- 收尾 ---------- */
console.log(`\nassertions: ${assertions}, failed: ${failed}`);
for (const dir of tmpDirs) {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		/* 收尾删不掉不算失败 */
	}
}
if (failed > 0) {
	process.exitCode = 1;
}
