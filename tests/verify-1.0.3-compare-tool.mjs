#!/usr/bin/env node
/* verify-1.0.3-compare-tool —— 1.0.3 需求④（t4 服务端）：compare_image_present 常驻注册 + 载荷契约。
   契约（docs/1.0.3-recon.md §4 / 卡面 acceptance）：
     · 常驻注册：走裸 ctx.tools.register(defineTool(...))（comfy_inspect 先例），【不进】COMFY_GENERATION_TOOLS /
       COMFY_GATED_TOOLS —— comfy_inspect 之前它就在模型工具清单里（那正是「常驻」）；也不走 registerComfyTool
       （后者 retryStore.noteLastCall 会把一次对比记成「最后一次生成」⇒ 重抽按钮指向对比）。
     · 参数 imageA / imageB；解析四形态（绝对路径 / @绝对 / @裸名落 cwd / asset: 指纹），裸 image_name 排除报错。
     · 载荷 {ok:true,a,b,frame,note}：a/b 各含 path/url/code/width/height/bytes（url 走 outpaintSourceTicket 取流票）；
       frame = max(两侧宽) / max(两侧高)。render 只一个 text 块（第一行 JSON + 中文摘要 + 末句邀请）。
   手法：不调 apply()（它会 sweepScratchDir/sweepPreviewRoot 清真机 tmp/preview 根、搬资产，非自包含）。
   沿用 verify-tool-visibility / verify-inspect-gate 的「静态源码断言 + 切片注入真 helper 执行」：把 index.js 里
   compare 那颗 defineTool 对象原样切出来，用 new Function 注入【真实】helper（defineTool / sessionIdOf /
   sessionCwdOf / assetRoots / resolveImageReferenceValue / imageReferenceMissMessage / isAbsolute /
   outpaintSourceTicket / outpaintSourceReasonText / readImageDimsHead / statSync）⇒ 跑的是真产品 execute/render。
   outpaintSourceTicket 的密钥是本进程 randomUUID、不落盘（lib/routes/outpaint.js:319）⇒ 测试零磁盘副作用。
   跑法：node tests/verify-1.0.3-compare-tool.mjs（离线，真 temp PNG，不写真机 store/settings）。 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import { COMFY_GENERATION_TOOLS, COMFY_TTS_FORM_TOOL, createToolVisibilityGate } from "../index.js";
import { sessionIdOf, assetRoots } from "../lib/assets.js";
import { sessionCwdOf, resolveImageReferenceValue, imageReferenceMissMessage } from "../lib/runtime.js";
import { outpaintSourceTicket, outpaintSourceReasonText } from "../lib/routes/outpaint.js";
import { readImageDimsHead } from "../lib/pixels.js";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const IDX = readFileSync(join(ROOT, "index.js"), "utf8");

let pass = 0;
let fail = 0;
const ok = (cond, what) => { pass += 1; if (cond !== true) { fail += 1; console.log(`FAIL: ${what}`); } };
const eq = (got, want, what) => ok(JSON.stringify(got) === JSON.stringify(want), `${what}（期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}）`);

/* ---------------- 最小 PNG（readImageDimsHead 只读签名 + IHDR 宽高） ---------------- */
function crc32(buf) {
	let c, crc = 0xffffffff;
	for (let n = 0; n < buf.length; n += 1) {
		c = (crc ^ buf[n]) & 0xff;
		for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		crc = (crc >>> 8) ^ c;
	}
	return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
	const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
	const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
	return Buffer.concat([len, td, crc]);
}
function makePng(w, h) {
	const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
	ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
	const stride = w * 3 + 1; const raw = Buffer.alloc(stride * h);
	for (let y = 0; y < h; y += 1) { raw[y * stride] = 0; for (let x = 0; x < w; x += 1) { const o = y * stride + 1 + x * 3; raw[o] = (x + y) & 0xff; raw[o + 1] = (x * 3) & 0xff; raw[o + 2] = (y * 5) & 0xff; } }
	return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const tmp = mkdtempSync(join(tmpdir(), "dsh-compare-"));
const pngA = join(tmp, "a.png"); writeFileSync(pngA, makePng(120, 80));
const pngB = join(tmp, "b.png"); writeFileSync(pngB, makePng(200, 150));
const txt = join(tmp, "not-image.txt"); writeFileSync(txt, "hello");
const exec = { agent: { session: { id: "sess-compare-test", header: { cwd: tmp } } } };

/* ---------------- §1 静态注册契约 ---------------- */
ok(!COMFY_GENERATION_TOOLS.includes("compare_image_present"), "§1 compare_image_present 不在 COMFY_GENERATION_TOOLS");
const gated = new Set([...COMFY_GENERATION_TOOLS, COMFY_TTS_FORM_TOOL]);
ok(!gated.has("compare_image_present"), "§1 compare_image_present 不在 COMFY_GATED_TOOLS（=生成工具∪tts_form）");
ok(IDX.includes('name: "compare_image_present"'), "§1 index.js 注册了 compare_image_present");
/* 裸注册：compare 那颗 defineTool 由 ctx.tools.register 收，而非 registerComfyTool。 */
const cmpNameIdx = IDX.indexOf('name: "compare_image_present"');
const regStart = IDX.lastIndexOf("ctx.tools.register(", cmpNameIdx);
const regComfyStart = IDX.lastIndexOf("registerComfyTool(", cmpNameIdx);
ok(regStart > regComfyStart, "§1 compare 走裸 ctx.tools.register（最近一个注册调用是 ctx.tools.register，不是 registerComfyTool）");
/* 可见性门：inspect 之前 compare 也放行（gateFor 只拦 COMFY_GATED_TOOLS）。 */
const gate = createToolVisibilityGate({ log: () => {}, warn: () => {}, guardAll: true });
ok(gate.gateFor({ name: "compare_image_present", agent: { session: { id: "s1" } } }) === undefined, "§1 可见性门不拦 compare（inspect 之前也放行）");

/* ---------------- §2 切出真 defineTool 对象并注入真 helper ---------------- */
const defStart = IDX.lastIndexOf("defineTool({", cmpNameIdx);
const closeIdx = IDX.indexOf("\n\t\t}),", defStart);
ok(defStart > 0 && closeIdx > defStart, "§2 切得出 compare 的 defineTool 对象（起止锚点都在）");
const defSource = IDX.slice(defStart, closeIdx + "\n\t\t})".length);
const factory = new Function(
	"defineTool", "sessionIdOf", "sessionCwdOf", "assetRoots",
	"resolveImageReferenceValue", "imageReferenceMissMessage", "isAbsolute",
	"outpaintSourceTicket", "outpaintSourceReasonText", "readImageDimsHead", "statSync",
	`return ${defSource};`,
);
const tool = factory(defineTool, sessionIdOf, sessionCwdOf, assetRoots, resolveImageReferenceValue, imageReferenceMissMessage, isAbsolute, outpaintSourceTicket, outpaintSourceReasonText, readImageDimsHead, statSync);
eq(tool.name, "compare_image_present", "§2 切出来的工具名");
ok(typeof tool.execute === "function", "§2 有 execute");
ok(typeof tool.output?.render === "function", "§2 有 output.render");
ok(!!(tool.parameters?.properties?.imageA && tool.parameters?.properties?.imageB), "§2 parameters 含 imageA / imageB（编译成 JSON schema 的 properties）");
eq(tool.isConcurrencySafe({}), true, "§2 isConcurrencySafe 恒 true（纯读图签票，可并行）");

/* ---------------- §3 行为：两张真图 ⇒ 载荷齐全 + frame 取较大 ---------------- */
const value = await tool.execute({ imageA: pngA, imageB: pngB }, exec);
eq(value.ok, true, "§3 ok:true");
for (const side of ["a", "b"]) {
	const s = value[side];
	ok(typeof s.path === "string" && isAbsolute(s.path), `§3 ${side}.path 是绝对路径`);
	ok(typeof s.url === "string" && s.url.includes("sig="), `§3 ${side}.url 是带签名的取流票`);
	eq(s.code, "ok", `§3 ${side}.code=ok`);
	ok(Number.isFinite(s.width) && Number.isFinite(s.height), `§3 ${side}.width/height 是数`);
	ok(Number.isFinite(s.bytes) && s.bytes > 0, `§3 ${side}.bytes>0`);
}
eq(value.a.width, 120, "§3 a.width=120"); eq(value.a.height, 80, "§3 a.height=80");
eq(value.b.width, 200, "§3 b.width=200"); eq(value.b.height, 150, "§3 b.height=150");
eq(value.frame, { width: 200, height: 150 }, "§3 frame=max(两侧宽)/max(两侧高)");
ok(typeof value.note === "string" && value.note.includes("重新调一次本工具"), "§3 note 说明票据绑 size+mtime、换图重调");

/* ---------------- §4 render：单 text 块，第一行 JSON + 末句邀请 ---------------- */
const blocks = tool.output.render({ imageA: pngA, imageB: pngB }, value);
eq(blocks.length, 1, "§4 render 只一个块");
eq(blocks[0].type, "text", "§4 块是 text");
const lines = blocks[0].text.split("\n");
eq(JSON.parse(lines[0]), value, "§4 第一行是载荷 JSON（可解析回 value）");
ok(blocks[0].text.includes("要在对话里看对比，直接调本工具，插件会在聊天区画对比区"), "§4 末句邀请原样在");
ok(blocks[0].text.includes("外框取两侧较大值"), "§4 摘要含 frame 口径");

/* ---------------- §5 参数解析四形态 ---------------- */
/* @绝对 */
const vAt = await tool.execute({ imageA: `@${pngA}`, imageB: pngB }, exec);
eq(vAt.a.path, pngA, "§5 @绝对路径 解成同一绝对路径");
/* @裸名落 cwd（exec.session.header.cwd = tmp） */
const vBare = await tool.execute({ imageA: "@a.png", imageB: "@b.png" }, exec);
eq(vBare.a.path, pngA, "§5 @裸名 落会话 cwd 解成绝对");
eq(vBare.b.path, pngB, "§5 @裸名 b 同");
/* cwd 相对（无 marker，但文件在 cwd 里） */
const vRel = await tool.execute({ imageA: "a.png", imageB: "b.png" }, exec);
eq(vRel.a.path, pngA, "§5 cwd 相对名 解成绝对");
/* asset: 未知指纹 ⇒ 缺手文案（负例覆盖 asset 支） */
let assetErr = null;
try { await tool.execute({ imageA: "asset:deadbeefdeadbeef", imageB: pngB }, exec); } catch (e) { assetErr = e; }
ok(assetErr instanceof Error, "§5 asset: 未知指纹 抛错");
ok(assetErr && /asset|指纹|找不到|缺/.test(assetErr.message), "§5 asset: 缺手文案点名引用形态");

/* ---------------- §6 非法入参报错清晰 ---------------- */
const throws = async (args, label, re) => {
	let err = null;
	try { await tool.execute(args, exec); } catch (e) { err = e; }
	ok(err instanceof Error, `${label} 抛错`);
	if (re) ok(err && re.test(err.message), `${label} 文案命中（实得：${err ? err.message : "无"}）`);
};
await throws({ imageB: pngB }, "§6 缺 imageA", /imageA/);
await throws({ imageA: pngA }, "§6 缺 imageB", /imageB/);
await throws({ imageA: "some_upload_name.png", imageB: pngB }, "§6 裸 image_name（无 marker 非绝对、cwd 里也没有）", /image_name|绝对路径|裸/);
await throws({ imageA: join(tmp, "no-such.png"), imageB: pngB }, "§6 不存在的绝对路径", /不在盘|not-on-disk|找不到|没有/);
await throws({ imageA: txt, imageB: pngB }, "§6 非图片文件（.txt）", /扩展名|不是图片|ext|image/);

rmSync(tmp, { recursive: true, force: true });
console.log(fail === 0 ? `ALL PASS（${pass} assertions）` : `${fail} FAILED / ${pass} checks`);
process.exit(fail === 0 ? 0 : 1);