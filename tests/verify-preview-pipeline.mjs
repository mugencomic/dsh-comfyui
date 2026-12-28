#!/usr/bin/env node
/* verify-preview-pipeline — 0.7.1 需求⑤「超大产物 read_image 读不到 → 插件自己出只读预览」离线验收
   （任务卡 t6；设计见 docs/0.7.1-design.md §3.1–§3.5）。
 
   钉的四件事：
   1. 家：PREVIEW_ROOT 是 tmp/sessions 的【兄弟】目录 —— 不在两根之下 ⇒ 托盘行（GET /comfyui/assets
      只扫那两根）与 isManaged 都不认它，所以预览件不进托盘、不进会话；载入时和 tmp 同族清空。
   2. 触发：只有「图像类 kind + 真拿到了宿主上限 + 字节确实超上限」才走预览；上限来自
      ctx.get("attachments").imageLimits 的 min(maxImageBytes, maxMessageImageBytes)，
      20 MiB 这个数一个字都没写进代码（宿主那两个值是可配的）。
   3. 链路：真打一台假 ComfyUI（127.0.0.1 随机端口），走真 uploadImage / submitPrompt /
      downloadView 与自己的 /history 轮询；成功写盘 + 五种降级（上传失败、图被拒、
      排队期内没出图、/view 失败、写盘失败）各有自己的文案；等待窗到点必须变成降级而不是吊死。
   4. 出口：预览件不进 files/artifacts（⇒ 实时带、托盘、回合尾画廊、seed sidecar 全看不见它），
      回执只在真做过/真失败时多一行，正常尺寸的回执字节不变；present 闸门认 PREVIEW_ROOT。
 
   全程离线：假 ComfyUI 是本机 node:http，不连 8188；写盘只写 os.tmpdir() 下的 mkdtemp 目录，
   插件 tmp/、sessions/、store/、workflows/ 一个字节都不写。 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";

let checks = 0;
const ok = (cond, msg) => { checks += 1; assert.ok(cond, msg); };
const eq = (a, b, msg) => { checks += 1; assert.equal(a, b, msg); };
const deepEq = (a, b, msg) => { checks += 1; assert.deepEqual(a, b, msg); };
const match = (value, re, msg) => { checks += 1; assert.match(String(value), re, msg); };
/* 源码切片一律用字面包含：改一个字符就红，比正则稳（本仓库的教训，见 verify-slots）。 */
const includes = (haystack, needle, msg) => { checks += 1; assert.ok(haystack.includes(needle), msg); };
const excludes = (haystack, needle, msg) => { checks += 1; assert.ok(!haystack.includes(needle), msg); };

const runtimeSrc = readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8");
const assetsSrc = readFileSync(new URL("../lib/assets.js", import.meta.url), "utf8");
const indexSrc = readFileSync(new URL("../index.js", import.meta.url), "utf8");
const routesSrc = readFileSync(new URL("../lib/routes/assets.js", import.meta.url), "utf8");
const clientSrc = readFileSync(new URL("../client/index.js", import.meta.url), "utf8");

const assets = await import("../lib/assets.js");
const runtime = await import("../lib/runtime.js");
const { receiptText, drawSummary } = await import("../index.js");
for (const [name, value] of Object.entries({
	PREVIEW_ROOT: assets.PREVIEW_ROOT,
	previewPathFor: assets.previewPathFor,
	sweepPreviewRoot: assets.sweepPreviewRoot,
	isPreviewPath: assets.isPreviewPath,
	makeImagePreview: runtime.makeImagePreview,
	imagePreviewCap: runtime.imagePreviewCap,
	shouldBuildImagePreview: runtime.shouldBuildImagePreview,
	previewTargetSize: runtime.previewTargetSize,
	previewGraph: runtime.previewGraph,
	pollPreviewHistory: runtime.pollPreviewHistory,
})) {
	checks += 1;
	ok(value !== undefined, `${name} 是导出的（契约点名的落点都在 lib/，不是测试自己抄的实现）`);
}

/* ------------------------------------------------------------------ */
/* §1 家：PREVIEW_ROOT 不在托盘的两根之下（需求⑤「别污染托盘」的判据）      */
/* ------------------------------------------------------------------ */
/* 1.0.0 长期目标 M1：三根从插件包里搬到【数据目录】下的 assets/v1（0.9.6 #2 那条的落点）。
   这条钉的原意没变——预览根必须与 tmp/sessions 同级、不在它们之下（需求⑤「别污染托盘」）——
   只是"同级"的父目录换了家。真正判红的是下面两条 insideRoot 与 isManaged。 */
ok(assets.PREVIEW_ROOT === join(assets.assetRoots().root, "preview"), "PREVIEW_ROOT = 资产根下的 preview（1.0.0 起父目录是数据目录里的 assets/v1，不再是插件包）");
ok(!assets.insideRoot(assets.TMP_ROOT, assets.PREVIEW_ROOT), "PREVIEW_ROOT 不在 TMP_ROOT 之下（否则预览件会变成托盘行）");
ok(!assets.insideRoot(assets.SESSIONS_ROOT, assets.PREVIEW_ROOT), "PREVIEW_ROOT 不在 SESSIONS_ROOT 之下（否则预览件会进会话资产）");
ok(!assets.isManaged(assets.PREVIEW_ROOT), "isManaged 不认预览根：present 走的是另一支闸门，托盘与资产判据都不认它");

const samplePreview = assets.previewPathFor("sess-7", "comfy-shot_00001_.png");
ok(assets.insideRoot(assets.PREVIEW_ROOT, samplePreview), "previewPathFor 落在预览根里");
ok(assets.isPreviewPath(samplePreview), "isPreviewPath 认预览件");
ok(!assets.isPreviewPath(join(assets.TMP_ROOT, "sess-7", "image", "a.png")), "isPreviewPath 不认 tmp 里的产物");
ok(!assets.isPreviewPath(join(assets.SESSIONS_ROOT, "sess-7", "image", "a.png")), "isPreviewPath 不认 sessions 里的产物");
eq(samplePreview.replace(/\\/g, "/").split("/").slice(-2).join("/"), "sess-7/comfy-shot_00001_-preview.png", "按 sessionId 分目录，文件名是 <原图名去扩展>-preview.png");
eq(assets.previewPathFor("sess-7", "a.png"), assets.previewPathFor("sess-7", "a.png"), "同名同会话 ⇒ 同一路径（幂等，重复调用不堆 -1/-2）");
eq(assets.previewPathFor("sess-7", "a.png").toLowerCase(), assets.previewPathFor("sess-7", "a.jpg").toLowerCase(), "扩展名固定为 -preview.png（SaveImage 只写 PNG）");
eq(assets.previewPathFor("", "a.png").replace(/\\/g, "/").includes("/unknown/"), true, "没有 sessionId 就落 unknown 目录，不落根");
const traversal = assets.previewPathFor("../../evil", "../x/../../b.png");
ok(assets.insideRoot(assets.PREVIEW_ROOT, traversal), "sessionId 与文件名里的路径分隔符都被折叠，出不了预览根");
ok(traversal.split(/[\\/]/).every((segment) => segment !== ".." && segment !== "."), "路径里没有 .. 或 . 段（不是靠 join 的巧合，是名字先被清洗过）");
includes(assetsSrc, "export function previewPathFor(sessionId, originalName, root = PREVIEW_ROOT)", "previewPathFor 带可注入的 root 桩（测试能指到 os.tmpdir()）");
includes(assetsSrc, "export function isPreviewPath(abs)", "isPreviewPath 定义在 lib/assets.js");
includes(assetsSrc, "export const PREVIEW_SUBDIR", "ComfyUI output/ 下的预览子目录名钉在 lib/assets.js（PREVIEW_SUBDIR）");
eq(assets.PREVIEW_SUBDIR, "dsh-comfyui-preview", "预览子目录名与探针用的名字一致");

/* 载入清空：真盘（os.tmpdir）+ 注入失败的 rm，证明它清得干净、也证明它绝不抛。 */
const scratch = mkdtempSync(join(tmpdir(), "dsh-preview-sweep-"));
try {
	mkdirSync(join(scratch, "sess-7"), { recursive: true });
	writeFileSync(join(scratch, "sess-7", "old-preview.png"), "stale");
	const swept = assets.sweepPreviewRoot(scratch);
	checks += 1;
	ok(swept.cleared === true && swept.attempts === 1, `sweepPreviewRoot 一次就清干净（拿到 ${JSON.stringify(swept)}）`);
	eq(existsSync(join(scratch, "sess-7", "old-preview.png")), false, "上一次留下的预览件被清掉了");
	eq(existsSync(scratch), true, "清空后目录本身还在（写预览的那条路随时可用）");
	mkdirSync(join(scratch, "sess-9"), { recursive: true });
	writeFileSync(join(scratch, "sess-9", "b.png"), "b");
	const stubborn = assets.sweepPreviewRoot(scratch, { rm: () => { throw new Error("locked by another process"); }, sleep: () => {} });
	checks += 1;
	ok(stubborn.cleared === false && stubborn.attempts === assets.PREVIEW_SWEEP_ATTEMPTS, "rm 失败时只回答 { cleared:false, attempts }，不抛异常");
	match(stubborn.error.message, /locked by another process/, "失败原因带回来，apply() 才能 warn 一句");
	eq(existsSync(join(scratch, "sess-9", "b.png")), true, "清扫失败不会把目录炸掉，也不会假装清过");
	const missing = assets.sweepPreviewRoot(join(scratch, "nope"), { sleep: () => {} });
	checks += 1;
	ok(missing.cleared === true, "预览根还不存在时 sweep 也算成功（force 语义）");
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
includes(indexSrc, "const previewSweep = sweepPreviewRoot(PREVIEW_ROOT, { sleep: sleepSync });", "apply() 载入时清预览目录（与 tmp 同族，同一条 sleepSync 退避）");
includes(indexSrc, 'console.log("dsh-comfyui: cleared preview")', "清成功有一行日志");
includes(indexSrc, "could not clear ${PREVIEW_ROOT}", "清失败只 warn 一行，不影响加载");
includes(indexSrc, "const tmpSweep = sweepScratchDir(TMP_ROOT);", "tmp 的清扫入口没被改动（旧 pin 仍成立）");

/* 预览件不进托盘：托盘只有一条数据来源 = GET /comfyui/assets，它只扫两根。 */
/* 1.0.0 起这两行多带一个 root：dir 是【扫哪儿】、root 是落点闸判形状的【原点】。
   三段闸（<sessionId>/<kind>/<file>）若按遍历起点判，session 作用域下只剩两段 ⇒ 整片列表会空掉。
   原意不变：托盘只有这一条数据来源，扫的还是 tmp / sessions 两根。 */
includes(routesSrc, "{ dir: join(tmpRoot, sessionId), root: tmpRoot, saved: false, owner: sessionId }", "列根 1：tmp（t5 的桩名不变；1.0.0 起带 root）");
includes(routesSrc, "{ dir: join(sessionsRoot, sessionId), root: sessionsRoot, saved: true, owner: sessionId }", "列根 2：sessions（1.0.0 起带 root）");
/* 0.9.7 反馈轮 ⑥ F1：这唯一一条数据来源上多了一道落点闸 —— 别人塞进 tmp/ 的文件不再成行
   （本机实测：tmp/feedback-2026-12-18/media/sha256_ae8da824…de39a.jpg 曾是一行 kind=image 的资产卡）。
   旧 pin 钉的是「routes 里只有一处 walkAssetFiles(」；那一处现在换成 walkPluginAssets(，扫盘本体仍只有
   lib/assets.js 里 walkPluginAssets 委托 walkAssetFiles 这一份。三条一起钉：谁想绕开闸直连裸扫盘，这里就红。 */
eq((routesSrc.match(/walkPluginAssets\(/g) ?? []).length, 1, "列目录只有一处 walkPluginAssets，扫的还是那两个根（0.9.7 ⑥ F1 的落点闸）");
eq((routesSrc.match(/walkAssetFiles\(/g) ?? []).length, 0, "资产路由不再直连裸扫盘 ⇒ 要列东西就必须过落点闸");
includes(assetsSrc, "for (const abs of walkAssetFiles(dir)) {", "落点闸只是包一层：walkPluginAssets 委托 walkAssetFiles，没有第二份扫盘实现");
excludes(routesSrc, "PREVIEW_ROOT", "资产路由完全不认识预览根 ⇒ 预览件不可能成为托盘行");
excludes(clientSrc, "PREVIEW_ROOT", "客户端没有任何预览件入口（实时带/画廊只会拿到 tmp 产物）");
excludes(clientSrc, "previewPathFor", "客户端不知道预览路径这件事：契约第 5 条要求不动 client");

/* ------------------------------------------------------------------ */
/* §2 触发：字节与 kind 的判定，上限不许硬编码                            */
/* ------------------------------------------------------------------ */
eq(runtime.imagePreviewCap({ imageLimits: { maxImageBytes: 20971520, maxMessageImageBytes: 209715200 } }), 20971520, "cap = min(maxImageBytes, maxMessageImageBytes)");
eq(runtime.imagePreviewCap({ imageLimits: { maxImageBytes: 52428800, maxMessageImageBytes: 1048576 } }), 1048576, "单条消息总量更小时以它为准");
eq(Number.isFinite(runtime.imagePreviewCap(undefined)), false, "宿主没有 attachments 服务 ⇒ 上限未知 ⇒ 不触发预览");
eq(Number.isFinite(runtime.imagePreviewCap({ imageLimits: {} })), false, "两个字段都缺 ⇒ 上限未知 ⇒ 不触发");
eq(Number.isFinite(runtime.imagePreviewCap({ imageLimits: { maxImageBytes: 0 } })), false, "上限 0 不当成「所有图都超限」，按未知处理");
excludes(runtimeSrc, "20971520", "lib/runtime.js 里没有 20 MiB 这个魔数（上限只能从宿主读）");
excludes(assetsSrc, "20971520", "lib/assets.js 里也没有");
excludes(indexSrc, "20971520", "index.js 里也没有");
eq(runtime.shouldBuildImagePreview({ kind: "image", byteLength: 21799865, cap: 20971520 }), true, "超限图像 ⇒ 触发（用户报的那个数）");
eq(runtime.shouldBuildImagePreview({ kind: "edit", byteLength: 21799865, cap: 20971520 }), true, "comfy_edit 的产物同样触发");
eq(runtime.shouldBuildImagePreview({ kind: "outpaint", byteLength: 21799865, cap: 20971520 }), true, "comfy_outpaint 的产物同样触发");
eq(runtime.shouldBuildImagePreview({ kind: "image", byteLength: 20971520, cap: 20971520 }), false, "刚好等于上限不触发（闸门是 >，不是 ≥）");
eq(runtime.shouldBuildImagePreview({ kind: "image", byteLength: 20971520 - 1, cap: 20971520 }), false, "不超限不触发：正常产物一个字节都不多走");
eq(runtime.shouldBuildImagePreview({ kind: "video", byteLength: 999999999, cap: 20971520 }), false, "视频不在 read_image 射程里，不做预览");
eq(runtime.shouldBuildImagePreview({ kind: "tts", byteLength: 999999999, cap: 20971520 }), false, "音频同理");
eq(runtime.shouldBuildImagePreview({ kind: "image", byteLength: 21799865, cap: Number.POSITIVE_INFINITY }), false, "上限未知时即使很大也不触发（不瞎猜宿主配置）");
eq(runtime.shouldBuildImagePreview({ byteLength: 21799865, cap: 20971520 }), false, "kind 缺失不触发");
deepEq([...runtime.PREVIEW_IMAGE_KINDS], ["image", "edit", "outpaint"], "图像类 kind 名单就这三个");

/* 目标尺寸：等比、不超过 2MP、两边不超过节点的 INT 上限。 */
deepEq(runtime.previewTargetSize(4096, 2048), { width: 2000, height: 1000, scaled: true }, "8MP 16:9 ⇒ 2000×1000（等比，正好 2MP）");
deepEq(runtime.previewTargetSize(2048, 2048), { width: 1414, height: 1414, scaled: true }, "方图 ⇒ 边长 √2MP");
deepEq(runtime.previewTargetSize(800, 600), { width: 800, height: 600, scaled: false }, "本来就不大 ⇒ 不缩（等比 scale=1）");
deepEq(runtime.previewTargetSize(30000, 100), { width: 16384, height: 55, scaled: true }, "单边超节点上限 ⇒ 按 16384 夹（ImageScale 的 INT max）");
deepEq(runtime.previewTargetSize(0, 0), { width: 1414, height: 1414, scaled: false }, "拿不到宽高 ⇒ 退成 2MP 方图，不猜比例");
deepEq(runtime.previewTargetSize(undefined, undefined), { width: 1414, height: 1414, scaled: false }, "宽高缺失同上");
deepEq(runtime.previewTargetSize(1, 4096, 1000, 16384), { width: 1, height: 2024, scaled: true }, "极窄图（1×4096，预算 1000px）⇒ 宽度先钉在 1px，高度按等比给 2024：预算兜不住这种比例，但绝不越界、也不小于 1px");
eq(runtime.PREVIEW_MAX_PIXELS, 2_000_000, "预览预算 2MP（宿主解码后归一到 4MP，取一半）");
eq(runtime.PREVIEW_TIMEOUT_MS, 15_000, "整条链路的等待上限 15s（契约值）");

/* 迷你图：节点入参名字就是探针回读到的那套（core SaveImage 没有 subfolder，靠 filename_prefix 的斜杠）。 */
const graph = runtime.previewGraph({ imageName: "up.png", width: 1200.7, height: 700, prefix: "dsh-comfyui-preview/shot-preview" });
deepEq(Object.keys(graph), ["1", "2", "3"], "三节点：LoadImage → ImageScale → SaveImage");
eq(graph["1"].class_type, "LoadImage", "1 = LoadImage");
deepEq(graph["1"].inputs, { image: "up.png" }, "LoadImage 的入参名是 image（探针 /object_info 回读）");
eq(graph["2"].class_type, "ImageScale", "2 = ImageScale");
deepEq(graph["2"].inputs, { image: ["1", 0], upscale_method: "lanczos", width: 1201, height: 700, crop: "disabled" }, "ImageScale 入参名 image/upscale_method/width/height/crop 与探针一致；宽高取整");
eq(graph["3"].class_type, "SaveImage", "3 = SaveImage");
deepEq(graph["3"].inputs, { images: ["2", 0], filename_prefix: "dsh-comfyui-preview/shot-preview" }, "SaveImage 只有 images + filename_prefix：预览子目录靠 prefix 里的斜杠（0.40 实测会建目录，history//view 都按那个 subfolder 报）");
eq(Object.keys(graph["3"].inputs).includes("subfolder"), false, "不发明 subfolder 入参：core SaveImage 没有它");
eq(runtime.previewGraph({}).toString().length > 0, true, "空参数也不炸");

/* 文案：成功行必须把「超限事实 + 上限 + 预览绝对路径」讲全，失败行必须保住原图路径 + 可行动作。 */
const okNote = runtime.imagePreviewOkNote({ savedPath: "C:\\store\\tmp\\s\\image\\shot.png", previewPath: "C:\\store\\preview\\s\\shot-preview.png", bytes: 21799865, cap: 20971520, previewBytes: 960000, width: 2000, height: 1000 });
match(okNote, /^原图 20\.8 MB 超过宿主 read_image 上限（maxImageBytes=20971520 字节）/, "成功行的开头是契约要求的事实句");
ok(okNote.includes("C:\\store\\preview\\s\\shot-preview.png"), "成功行给出预览图绝对路径（模型 read_image 只看这一行）");
ok(okNote.includes("C:\\store\\tmp\\s\\image\\shot.png"), "成功行仍然带着原图路径");
match(okNote, /2000×1000/, "成功行带预览尺寸");
match(okNote, /不进托盘/, "成功行说明预览件不进托盘（用户关心的是别污染托盘）");
const failNote = runtime.imagePreviewFailNote({ savedPath: "C:\\store\\tmp\\s\\image\\shot.png", bytes: 21799865, cap: 20971520, reason: "ComfyUI /view failed (500) for shot-preview_00001_.png" });
match(failNote, /^原图 20\.8 MB 超过宿主 read_image 上限（maxImageBytes=20971520 字节），但预览图没生成/, "失败行同样先讲事实");
ok(failNote.includes("C:\\store\\tmp\\s\\image\\shot.png"), "失败行保留原图路径（绝不静默丢路径）");
ok(failNote.includes("/view failed (500)"), "失败行带上失败原因");
match(failNote, /别把副本写进会话目录或资产托盘/, "失败行给出可行动作并且明确禁止再污染托盘（就是用户报的那个次生问题）");
eq(runtime.previewMbText(21799865), "20.8", "MB 文本一位小数");
eq(runtime.previewMbText(Number.NaN), "?", "字节数拿不到也不会写出 NaN");

/* ------------------------------------------------------------------ */
/* §3 链路：假 ComfyUI + makeImagePreview 的成功与五种降级                */
/* ------------------------------------------------------------------ */
/* 一张真 PNG（合法 IHDR），这样 readImageDimsHead 能读出宽高，宽高再进 ImageScale 的目标值。 */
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
	const rows = [];
	for (let y = 0; y < height; y += 1) rows.push(Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, (y % 255) & 0xff)]));
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", zlib.deflateSync(Buffer.concat(rows))),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

const PREVIEW_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("stub-preview-body")]);
const state = { scenario: "ok", polls: 0, lateLeft: 0, requests: 0, promptBody: null, uploadLength: 0 };
const server = http.createServer((req, res) => {
	const url = new URL(req.url, "http://127.0.0.1");
	const chunks = [];
	req.on("data", (c) => chunks.push(c));
	req.on("end", () => {
		state.requests += 1;
		const send = (status, body, type = "application/json") => {
			const data = type === "application/json" ? Buffer.from(JSON.stringify(body)) : Buffer.from(body);
			res.writeHead(status, { "content-type": type, "content-length": data.length });
			res.end(data);
		};
		if (req.method === "POST" && url.pathname === "/upload/image") {
			state.uploadLength = Buffer.concat(chunks).length;
			if (state.scenario === "upload-fail") return send(500, { error: "input dir is read-only" });
			return send(200, { name: "dsh-preview-src.png", subfolder: "", type: "input" });
		}
		if (req.method === "POST" && url.pathname === "/prompt") {
			state.promptBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			if (state.scenario === "prompt-reject") return send(200, { prompt_id: "pid-1", node_errors: { "2": { errors: [{ type: "bad_input", details: "width must be an int", message: "Value not in list: width" }] } } });
			if (state.scenario === "prompt-400") return send(400, { error: { message: "invalid graph" } });
			return send(200, { prompt_id: "pid-1" });
		}
		if (req.method === "GET" && url.pathname === "/history/pid-1") {
			state.polls += 1;
			if (state.scenario === "history-error") return send(200, { "pid-1": { status: { status_str: "error", completed: true }, outputs: {} } });
			if (state.scenario === "history-never") return send(200, {});
			if (state.scenario === "history-late" && state.lateLeft > 0) {
				state.lateLeft -= 1;
				return send(200, {});
			}
			return send(200, {
				"pid-1": {
					status: { status_str: "success", completed: true },
					outputs: { 3: { images: [{ filename: "shot-preview_00001_.png", subfolder: "dsh-comfyui-preview", type: "output", metadata: { kind: "image", width: 2000, height: 1000 } }] } },
				},
			});
		}
		if (req.method === "GET" && url.pathname === "/view") {
			/* 断言不在这里做：handler 里抛异常会把响应吊住，整套件挂死。记下观察值，出到外面断言。 */
			state.viewQuery = { filename: url.searchParams.get("filename"), subfolder: url.searchParams.get("subfolder"), type: url.searchParams.get("type") };
			if (state.scenario === "view-fail") return send(500, { error: "gone" });
			return send(200, PREVIEW_BYTES, "image/png");
		}
		return send(404, { error: `unexpected ${req.method} ${url.pathname}` });
	});
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

const sandbox = mkdtempSync(join(tmpdir(), "dsh-preview-run-"));
const artifactDir = join(sandbox, "tmp-store", "sess-7", "image");
const previewRoot = join(sandbox, "preview");
mkdirSync(artifactDir, { recursive: true });
const sourcePng = join(artifactDir, "shot.png");
writeFileSync(sourcePng, makePng(4096, 2048));
const exec = { agent: { session: { id: "sess-7" } } };
const cap = 20971520;

try {
	/* --- 成功：写盘到预览根，尺寸来自原图宽高，ComfyUI 收到的图就是探针那套 --- */
	state.scenario = "ok";
	const win = makeImagePreviewCall({ baseUrl, clientId: "client-1", exec, kind: "image", savedPath: sourcePng, bytes: statSync(sourcePng).size, cap, previewRoot });
	const good = await win;
	checks += 1;
	ok(good.ok === true, `超限产物换出了预览（拿到 ${JSON.stringify(good)}）`);
	eq(good.previewPath, assets.previewPathFor("sess-7", "shot.png", previewRoot), "预览路径就是 previewPathFor 的结果：按会话分目录、名字跟着原图走（ComfyUI 自己加的 _00001_ 不带进本地文件名）");
	ok(assets.insideRoot(previewRoot, good.previewPath), "预览写在注入的预览根下（测试只碰 os.tmpdir）");
	eq(readFileSync(good.previewPath).equals(PREVIEW_BYTES), true, "写进去的就是 /view 拿到的那批字节");
	eq(good.previewBytes, PREVIEW_BYTES.length, "回执用的预览字节数是真的");
	deepEq({ width: good.width, height: good.height }, { width: 2000, height: 1000 }, "ImageScale 的目标尺寸是按原图宽高算出来的（4096×2048 → 2000×1000）");
	eq(existsSync(join(previewRoot, "sess-7", "shot-preview.png.bak")), false, "不顺手写别的文件");
	eq(existsSync(sourcePng), true, "原图还在原地：预览是副本，不动产物（需求⑥ 之后 save=复制，tmp 原件更要留）");
	ok(state.uploadLength > 0, "原图确实上传给了 ComfyUI（/upload/image 收到了字节）");
	eq(state.promptBody.prompt["2"].inputs.width, 2000, "假 ComfyUI 收到的 width 是 2000：原图宽高经过 previewTargetSize 进了图");
	eq(state.promptBody.prompt["2"].inputs.height, 1000, "同理 height=1000");
	eq(state.promptBody.prompt["3"].inputs.filename_prefix, "dsh-comfyui-preview/shot-preview", "filename_prefix 里带预览子目录（Q6 裁决：用户 ComfyUI 的 output/dsh-comfyui-preview 会留副本）");
	eq(state.promptBody.client_id, "client-1", "预览也带上 client_id，进度与主任务同一身份");
	deepEq(state.viewQuery, { filename: "shot-preview_00001_.png", subfolder: "dsh-comfyui-preview", type: "output" }, "取字节那步照 history 报的 filename/subfolder/type 打 /view（探针结论：预览在 ComfyUI 的 output 子目录里）");
	const goodNote = runtime.imagePreviewOkNote({ savedPath: sourcePng, previewPath: good.previewPath, bytes: statSync(sourcePng).size, cap, previewBytes: good.previewBytes, width: good.width, height: good.height });
	ok(goodNote.includes(good.previewPath), "回执行里的路径与实际写盘路径一致");

	/* --- 幂等：同一产物再来一次，还是同一个文件，不堆副本 --- */
	const again = await makeImagePreviewCall({ baseUrl, clientId: "client-1", exec, kind: "image", savedPath: sourcePng, bytes: statSync(sourcePng).size, cap, previewRoot });
	eq(again.previewPath, good.previewPath, "同一产物重复做预览 ⇒ 覆盖同名文件（幂等）");
	eq(statSync(previewRoot).isDirectory(), true, "预览根还在");
	eq(listPreviewFiles(previewRoot).length, 1, `预览目录里始终只有 1 个文件（实际 ${listPreviewFiles(previewRoot).join(",")}）`);

	/* --- 降级 1：上传失败 --- */
	state.scenario = "upload-fail";
	const upFail = await makeImagePreviewCall({ baseUrl, clientId: "client-1", exec, kind: "image", savedPath: sourcePng, bytes: 21799865, cap, previewRoot });
	eq(upFail.ok, false, "上传失败 ⇒ 降级，不抛");
	match(upFail.reason, /\/upload\/image failed \(500\)/, "降级原因点名是上传这一步（附带的 400 响应体也带回来）");

	/* --- 降级 2：图被拒（node_errors 与 HTTP 400 两种形状） --- */
	state.scenario = "prompt-reject";
	const rej = await makeImagePreviewCall({ baseUrl, clientId: "client-1", exec, kind: "image", savedPath: sourcePng, bytes: 21799865, cap, previewRoot });
	eq(rej.ok, false, "node_errors 非空 ⇒ 降级（ComfyUI 会 200 + 静默剪枝，预览不能信这种「成功」）");
	match(rej.reason, /rejected part of the graph/, "原因走 submitPrompt 那条同源文案");
	state.scenario = "prompt-400";
	const rej2 = await makeImagePreviewCall({ baseUrl, clientId: "client-1", exec, kind: "image", savedPath: sourcePng, bytes: 21799865, cap, previewRoot });
	eq(rej2.ok, false, "HTTP 400 ⇒ 同样降级");
	match(rej2.reason, /\/prompt rejected \(400\)/, "400 的形状也点名");

	/* --- 降级 3：排队期内没出图（等待窗到点；这里用 150ms 的小窗跑同一段逻辑） --- */
	state.scenario = "history-never";
	const slow = await makeImagePreviewCall({ baseUrl, clientId: "client-1", exec, kind: "image", savedPath: sourcePng, bytes: 21799865, cap, previewRoot, timeoutMs: 150, intervalMs: 20 });
	eq(slow.ok, false, "ComfyUI 一直不返回 history ⇒ 降级");
	match(slow.reason, /预览窗口 150ms 到点/, "到点就停，并说是窗口到点（契约的 15s 上限是同一段代码，只是数不同）");
	ok(state.polls >= 3, `等待窗里真的轮询过多次（polls=${state.polls}），不是查一次就放弃`);

	/* --- 降级 4：history 报执行失败 --- */
	state.scenario = "history-error";
	const bad = await makeImagePreviewCall({ baseUrl, clientId: "client-1", exec, kind: "image", savedPath: sourcePng, bytes: 21799865, cap, previewRoot });
	eq(bad.ok, false, "history 里 status_str=error ⇒ 降级");
	match(bad.reason, /执行预览图时失败/, "原因说清是 ComfyUI 执行失败，而不是插件没做");

	/* --- 降级 5：/view 失败 --- */
	state.scenario = "view-fail";
	const viewFail = await makeImagePreviewCall({ baseUrl, clientId: "client-1", exec, kind: "image", savedPath: sourcePng, bytes: 21799865, cap, previewRoot });
	eq(viewFail.ok, false, "/view 失败 ⇒ 降级");
	match(viewFail.reason, /\/view failed \(500\)/, "原因点名取字节这一步");

	/* --- 降级 6：写盘失败（预览根是个已存在的文件 ⇒ mkdir 必失败） --- */
	state.scenario = "ok";
	const blocked = join(sandbox, "blocked-as-file");
	writeFileSync(blocked, "not a directory");
	const writeFail = await makeImagePreviewCall({ baseUrl, clientId: "client-1", exec, kind: "image", savedPath: sourcePng, bytes: 21799865, cap, previewRoot: blocked });
	eq(writeFail.ok, false, "写盘失败 ⇒ 降级（前四步都成功也不能算成功）");
	match(writeFail.reason, /ENOTDIR|EEXIST|EINVAL|EPERM/, "降级原因带 errno，便于用户看出是预览目录坏了");

	/* --- 上层取消：预览不能吊住生成，也不能发一个请求（Node 24 的 fetch 带已 abort 的 signal + 请求体，
	   会在 fetch 的 reject 之外再炸一次 ReadableStream is already closed，那种抛错没人接得住） --- */
	const reqBefore = state.requests;
	const ac = new AbortController();
	ac.abort(new Error("canceled by user"));
	const cancelled = await makeImagePreviewCall({ baseUrl, clientId: "client-1", exec, kind: "image", savedPath: sourcePng, bytes: 21799865, cap, previewRoot, signal: ac.signal });
	eq(cancelled.ok, false, "上层 signal 已 abort ⇒ 预览直接降级，不抛");
	eq(state.requests, reqBefore, "取消之后一个请求都没发（每一步之前都先问窗口还在不在）");
	ok(cancelled.reason.includes("canceled by user"), `取消的理由原样带回（${cancelled.reason}）`);

	/* --- 成功但 history 迟到：证明轮询会等到出图 --- */
	state.scenario = "history-late";
	state.lateLeft = 2;
	const late = await makeImagePreviewCall({ baseUrl, clientId: "client-1", exec, kind: "image", savedPath: sourcePng, bytes: statSync(sourcePng).size, cap, previewRoot, timeoutMs: 4000, intervalMs: 10 });
	checks += 1;
	ok(late.ok === true && state.lateLeft === 0, `history 前两轮空、第三轮才出图，轮询等到了（ok=${late.ok}, lateLeft=${state.lateLeft}）`);

	/* --- 预览件的「不是交付物」性质：makeImagePreview 不产出 files/artifacts 形状 --- */
	for (const key of ["files", "artifacts", "attachments"]) {
		eq(good[key], undefined, `预览结果里没有 ${key} 字段 ⇒ 它进不了实时带/托盘/内联附件`);
	}
	eq(Object.prototype.hasOwnProperty.call(good, "previewPath"), true, "预览只以 previewPath 一个字段存在");

	/* --- pollPreviewHistory 自己可测（404 与畸形 JSON 都不该吊死） --- */
	const gone = await runtime.pollPreviewHistory(baseUrl, "pid-nope", { timeoutMs: 120, intervalMs: 20 }).then(() => null, (error) => error);
	ok(gone instanceof Error, "未知 promptId ⇒ 抛错（不静默返回 undefined）");
	ok(existsSync(sourcePng), "全程跑完，原图仍完好");
} finally {
	server.close();
	rmSync(sandbox, { recursive: true, force: true });
}
function makeImagePreviewCall(options) {
	return runtime.makeImagePreview(options);
}
function listPreviewFiles(root) {
	const out = [];
	const walk = (dir) => {
		let names;
		try {
			names = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of names) {
			const abs = join(dir, entry.name);
			if (entry.isDirectory()) walk(abs);
			else out.push(abs.replace(/\\/g, "/").slice(root.replace(/\\/g, "/").length + 1));
		}
	};
	walk(root);
	return out;
}

/* ------------------------------------------------------------------ */
/* §4 出口：产物循环里的挂载点 + 回执只在有预览时多一行                    */
/* ------------------------------------------------------------------ */
const loopStart = runtimeSrc.indexOf("for (const item of found.images) {");
const loopEnd = runtimeSrc.indexOf("\n\t}\n", loopStart);
checkSliced(loopStart, loopEnd, "found.images 的产物循环");
const loopSlice = runtimeSrc.slice(loopStart, loopEnd);
includes(loopSlice, "const savedPath = await saveUnique(outDir, item.filename, bytes);", "产物先落盘（saveUnique）——预览挂在它后面");
includes(loopSlice, "if (shouldBuildImagePreview({ kind, byteLength: bytes.byteLength, cap: previewCap }))", "触发判定用字节与 kind，不硬编码尺寸");
includes(loopSlice, "const preview = await makeImagePreview({", "超限才调预览链路");
ok(loopSlice.indexOf("saveUnique") < loopSlice.indexOf("makeImagePreview"), "预览发生在产物落盘【之后】");
ok(loopSlice.indexOf("makeImagePreview") < loopSlice.indexOf("trySaveImageAttachment"), "预览发生在送 attachment【之前】（契约顺序）");
includes(loopSlice, "const ref = await trySaveImageAttachment(ctx, exec, bytes, item.filename, inlineCapable);", "原有的内联附件闸门原样保留（不超限的图照常内联）");
includes(runtimeSrc, 'const previewCap = imagePreviewCap(ctx.get("attachments"));', "上限从宿主服务读一次，不每张图读一次");
ok(loopSlice.includes("imagePreviewNotes.push(imagePreviewOkNote("), "成功追加一行成功文案");
ok(loopSlice.includes("imagePreviewFailNote("), "失败追加一行降级文案");
eq((loopSlice.match(/artifacts\.push\(/g) ?? []).length, 1, "产物循环里只有一处 artifacts.push —— 预览件没被塞进 artifacts");
excludes(loopSlice, "artifacts.push({ path: preview", "预览路径不进 artifacts（⇒ 实时带/托盘/画廊/seed sidecar 都看不见它）");
excludes(loopSlice, "files.push(preview", "预览路径不进 files（同上）");
const innerStart = runtimeSrc.indexOf("async function runComfyUIInner(");
const innerEnd = runtimeSrc.indexOf("\n}\n", innerStart);
checkSliced(innerStart, innerEnd, "runComfyUIInner 的聚合层");
const innerSlice = runtimeSrc.slice(innerStart, innerEnd);
includes(innerSlice, "const imagePreviewNotes = outcomes.flatMap((outcome) => outcome.imagePreviewNotes ?? []);", "跨抽汇总预览事实（多次抽卡各有自己的降级行）");
includes(innerSlice, "if (imagePreviewNotes.length > 0) {", "只在真有预览事实时才挂字段");
includes(innerSlice, "result.imagePreviewNote = imagePreviewNotes.join(\"\\n\");", "汇总成一行到多行的 imagePreviewNote");
const previewFnStart = runtimeSrc.indexOf("export async function makeImagePreview(");
const previewFnEnd = runtimeSrc.indexOf("\n}\n", previewFnStart);
checkSliced(previewFnStart, previewFnEnd, "makeImagePreview 函数体");
const previewFn = runtimeSrc.slice(previewFnStart, previewFnEnd);
ok(!/^\tthrow /m.test(previewFn), "函数体顶层没有 throw：里面的 throw 全被自己的 catch 接走，变成 { ok:false, reason }（不外抛给宿主）");
includes(previewFn, "const stopped = () => {", "取消/到点先看窗口状态，再决定发不发下一个请求");
eq((previewFn.match(/if \(stop !== null\) throw new Error\(stop\);/g) ?? []).length, 5, "上传→提交→轮询→取字节→写盘，五步之前各问一次「窗口还在吗」");
ok(previewFn.includes("ReadableStream is already closed"), "留了这段原因：Node 24 的 fetch 拿着已 abort 的 signal  yet 有请求体，会在 reject 之外再炸一次，那种抛错没人接得住");
includes(previewFn, "return { ok: false, reason", "失败形状是 { ok:false, reason }");
includes(previewFn, "uploadImage(baseUrl, String(savedPath ?? \"\")", "第一步是上传原图（探针与契约同一条路）");
includes(previewFn, "previewGraph({ imageName: uploaded.name", "第二步提交三节点迷你图");
includes(previewFn, "pollPreviewHistory(baseUrl, promptId", "第三步轮询 history（不拉 WS/bus 那条重链）");
includes(previewFn, "downloadView(baseUrl, item, window.signal)", "第四步走既有的 /view 下载");
includes(previewFn, "await writeFile(dest, data)", "第五步写 PREVIEW_ROOT");
includes(previewFn, "window.close()", "等待窗一定关掉（不泄漏 timer）");
includes(runtimeSrc, "export async function pollPreviewHistory(", "轮询助手是导出的（单测直接钉超时分支）");

/* present 闸门认预览根：预览件明天就被 sweep 清掉，present 出去等于交付一个会消失的文件。 */
const guardStart = indexSrc.indexOf("ctx.tools.guard((exec) => {");
const guardEnd = indexSrc.indexOf("\n\t});", guardStart);
checkSliced(guardStart, guardEnd, "index.js 的 present 闸门");
const guardSlice = indexSrc.slice(guardStart, guardEnd);
includes(guardSlice, 'if (exec.name !== "present") return undefined;', "闸门仍然只管 present");
includes(guardSlice, "if (isManaged(abs)) return", "原有资产闸门不变");
includes(guardSlice, "if (isPreviewPath(abs)) return", "预览根也进闸门（PREVIEW_ROOT 不在 isManaged 里，所以要单独一支）");
includes(guardSlice, "if (isThumbPath(abs)) return", "0.8.0 的可拖副本也进 present 闸门（副本不是交付物，要交付请走同一行的 originPath）");
match(guardSlice, /不能作为交付物 present|不是交付物|不能作为交付物/, "拒绝理由说清预览件不能 present");
includes(indexSrc, "import { PREVIEW_ROOT, SESSIONS_ROOT, TMP_ROOT, isManaged, isPreviewPath, isThumbPath, sweepOrphanThumbs, sweepPreviewRoot } from \"./lib/assets.js\";", "index.js 从 lib/assets.js 拿预览根与 0.8.0 副本根的判据（不另立一份路径算式）");

/* 回执：正常尺寸一字节不变；有预览时多一行，位置在附件计数之后。 */
const bare = { workflow: "krea2-t2i", kind: "image", files: ["tmp/s/image/a.png"], fileSeeds: [7], attempts: 1, draws: 1, failures: [], attachments: [] };
const withPreview = { ...bare, imagePreviewNote: "原图 20.8 MB 超过宿主 read_image 上限（maxImageBytes=20971520 字节）：插件已用 ComfyUI 缩出一张只读预览 C:\\p\\a-preview.png" };
const bareText = receiptText(bare);
const sameText = receiptText({ ...bare, imagePreviewNote: "" }, undefined, "");
eq(bareText, sameText, "没有预览事实（字段为空串）⇒ 回执与原来逐字节相同（receiptText 过滤空段）");
const previewText = receiptText(withPreview, undefined, withPreview.imagePreviewNote);
ok(previewText.startsWith(bareText), "有预览事实时，原有回执整体不变，只是往后加一行");
match(previewText, /\n原图 20\.8 MB 超过宿主 read_image 上限/, "预览那一行是独立一行，不挤进 Saved: 行");
ok(previewText.endsWith(withPreview.imagePreviewNote), "预览行落在回执最后（模型 read_image 只要看最后一行）");
includes(indexSrc, 'typeof value.imagePreviewNote === "string" ? value.imagePreviewNote : ""', "generationResultRender 里这一段只在字段是字符串时才非空");
excludes(drawSummary(withPreview), "超过宿主 read_image 上限", "预览行不进 drawSummary（那里 extras 顺序被别的套件钉着，交付计数也不该被预览影响）");

function checkSliced(start, end, what) {
	checks += 1;
	ok(start > 0 && end > start, `${what} 的源码切片取到了（这一节的断言不是空跑）`);
}

console.log(`verify-preview-pipeline: ${checks} checks passed, 0 FAILED`);
