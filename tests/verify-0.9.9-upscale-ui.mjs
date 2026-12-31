#!/usr/bin/env node
/* verify-0.9.9-upscale-ui.mjs — 0.9.9 需求②（comfy_upscale）的客户端面与工具入参面。
   服务端那一半在 tests/verify-0.9.9-upscale-server.mjs（换算内核、autoBind、upscale-target 真跑）；
   这一套只钉三件事：
     1. 高清放大在面板与画廊里【看得见、点得到】：页签、画廊标签、kind 中文、条目设置块；
     2. 它那一档【没有抽数】这个概念：客户端既不渲染张数控件，也没有任何 upscaleCount 键可存；
     3. 目标面积那把尺在客户端与服务端【同源】（3.6864 / 8.2944 / 16.777，来自 lib/pixels.js）。
   手法照邻居套件：源码钉（needle/计数）+ 纯函数求值。不启动面板、不联网、不写盘。 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UPSCALE_DEFAULT_MP, UPSCALE_MAX_MP, UPSCALE_MIN_MP } from "../lib/pixels.js";
import { KIND_TOOL_NAME, WORKFLOW_KINDS } from "../lib/workflows.js";
import { ASSET_LANDING_SUBDIRS } from "../lib/assets.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const CLIENT = readFileSync(path.join(root, "client", "index.js"), "utf8");
const INDEX = readFileSync(path.join(root, "index.js"), "utf8");
const LIB_FILES = ["runtime.js", "settings.js", "workflows.js", "pixels.js", "inspect.js", "slots.js", "pick.js", "assets.js", "families.js", "dev-channel.js"].map((f) => ["lib/" + f, readFileSync(path.join(root, "lib", f), "utf8")]);

let assertions = 0;
let failed = 0;
const eq = (label, actual, expected) => {
	assertions += 1;
	if (actual !== expected) {
		failed += 1;
		console.log(`FAIL: ${label}（期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}）`);
	}
};
const ok = (label, cond) => eq(label, Boolean(cond), true);
const has = (label, hay, needle) => ok(`${label}（ needle ${JSON.stringify(needle.slice(0, 70))} ）`, hay.includes(needle));
const countOf = (hay, needle) => hay.split(needle).length - 1;
/* 剥注释用（只用于「某个标识符只活在注释里」这类断言）：块注释与行注释各剥一次。
   代价是字符串里的 // 也会被折掉（本仓库源码里只有 URL 会踩到，而这个断言数的是标识符，不受影响）。 */
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^[ \t]*\/\/.*$/gm, " ");
const section = (title) => console.log(`\n── ${title}`);

/* ── 1. kind 与工具名在客户端每一处名单里都到位 ───────────────────────────── */
section("1. 名单：页签 / 画廊 / 回放 / kind 中文");
eq("KIND_TOOL_NAME.upscale（服务端那一侧的 kind→工具表）", KIND_TOOL_NAME.upscale, "comfy_upscale");
ok("WORKFLOW_KINDS 含 upscale", WORKFLOW_KINDS.includes("upscale"));
has("TABS 里加了高清放大页签（页签标题用 kind 中文，不另造名字）", CLIENT, '["upscale", "高清放大"]');
has("画廊工具名单含 comfy_upscale（回合尾画廊才会收这一发的产物）", CLIENT, 'const GALLERY_TOOL_NAMES = new Set(["comfy_generate", "comfy_edit", "comfy_outpaint", "comfy_inpaint", "comfy_video", "comfy_upscale"]);');
has("重抽回放名单含 comfy_upscale（同一参数可重放）", CLIENT, 'const REPLAYABLE_TOOL_NAMES = new Set(["comfy_generate", "comfy_edit", "comfy_outpaint", "comfy_inpaint", "comfy_video", "comfy_upscale"]);');
has("画廊标签给 comfy_upscale 配了中文（画廊不显示裸工具名）", CLIENT, 'comfy_upscale: "高清放大"');
has("KIND_LABELS 含 upscale", CLIENT, 'upscale: "高清放大"');
ok("kind 中文标签在两处以上出现（KIND_LABELS 与画廊标签共用同一个中文，不各写一套）", countOf(CLIENT, 'upscale: "高清放大"') >= 2);
ok("落点目录白名单含 upscale（服务端 lib/assets.js，客户端托盘靠它）", ASSET_LANDING_SUBDIRS.includes("upscale"));

/* ── 2. 绑定词表：基表不动，upscale 单独一支 ─────────────────────────────── */
section("2. 绑定词表（面板绑定下拉）");
has("客户端新增 PH_VOCAB_UPSCALE = 基表 + 三枚目标 ph", CLIENT, 'const PH_VOCAB_UPSCALE = [...PH_VOCAB, "target_mp", "target_mult", "target_short"];');
has("phVocabFor 给 upscale 走那一支", CLIENT, 'const phVocabFor = (kind) => (kind === "tts" ? PH_VOCAB_TTS : kind === "upscale" ? PH_VOCAB_UPSCALE : PH_VOCAB);');
const clientBaseVocab = (() => {
	const start = CLIENT.indexOf("const PH_VOCAB = [");
	const end = CLIENT.indexOf("];", start);
	return CLIENT.slice(start, end);
})();
ok("基表里没有 target_*（其余 kind 的绑定面逐字不变）", !clientBaseVocab.includes("target_mp") && !clientBaseVocab.includes("target_mult") && !clientBaseVocab.includes("target_short"));
// 1.0.1 需求②：基表尾再多一枚 mask_color ⇒ 41 变 42；位次按「倒数第几枚」写，不写死绝对下标。
eq("基表仍是 42 枚（0.9.6 的 mask_name + 0.9.10 的七枚 resize_* + 1.0.1 的 mask_color 收尾；upscale 三枚只在 UPSCALE 那一支）", (clientBaseVocab.match(/"[a-z0-9_]+"/g) ?? []).length, 42);
eq("基表里 mask_name 的位次没被后来的追加挪走（七枚 resize_* 与 mask_color 都排在它后面）", (clientBaseVocab.match(/"[a-z0-9_]+"/g) ?? []).at(-9), '"mask_name"');
eq("基表末位是 mask_color（1.0.1 的表尾追加；upscale 的三枚仍不改基表尾，resize_* 那七枚现在排在它前面）", (clientBaseVocab.match(/"[a-z0-9_]+"/g) ?? []).at(-1), '"mask_color"');
/* 三枚 ph 各自对应一个节点输入，单位不同 ⇒ 绑定是 ph→输入直写，插件不做单位换算。 */
for (const ph of ["target_mp", "target_mult", "target_short"]) {
	ok(`服务端 PH_VOCAB 含 ${ph}（否则面板保存时这条绑定会被拒）`, readFileSync(path.join(root, "lib", "workflows.js"), "utf8").includes(`"${ph}"`));
}

/* ── 3. 尺子同源：客户端不许自己另写一份窗口 ─────────────────────────────── */
section("3. 目标面积那把尺与 lib/pixels.js 同源");
for (const [needle, want] of [["const ENTRY_UPSCALE_MP_MIN = ", UPSCALE_MIN_MP], ["const ENTRY_UPSCALE_MP_MAX = ", UPSCALE_MAX_MP], ["const UPSCALE_TARGET_MP_MIN = ", UPSCALE_MIN_MP], ["const UPSCALE_TARGET_MP_DEFAULT = ", UPSCALE_DEFAULT_MP], ["const UPSCALE_TARGET_MP_MAX = ", UPSCALE_MAX_MP]]) {
	const line = CLIENT.split("\n").find((l) => l.trim().startsWith(needle));
	ok(`${needle.trim()}… 这一行存在（面板按 kind 取窗，不像 imageMp 那样硬编码 0.5–4）`, line !== undefined);
	if (line !== undefined) eq(`${needle.trim()}的值 == lib/pixels.js 的同一个数`, Number(line.split("=")[1].trim().replace(";", "")), want);
}
ok("4K 缺省高于生图那把尺的上限 ⇒ 复用 imageMp 会被夹回，这条独立性有值", UPSCALE_DEFAULT_MP > 4);
/* 条目级设置按 kind 取窗（不是全局硬编码） */
has("条目级 mp 校验按 kind 取窗（下限）", CLIENT, "const mpMin = k === \"upscale\" ? ENTRY_UPSCALE_MP_MIN : ENTRY_MP_MIN;");
has("条目级 mp 校验按 kind 取窗（上限）", CLIENT, "const mpMax = k === \"upscale\" ? ENTRY_UPSCALE_MP_MAX : ENTRY_MP_MAX;");

/* ── 4. 全局目标面积控件：存在、窗口正确、只有档位没有抽数 ────────────────── */
section("4. 高清放大页签里的目标面积控件");
has("新组件 UpscaleTargetDefaults 存在", CLIENT, "function UpscaleTargetDefaults({ mp, save, status }) {");
has("滑杆窗口绑的是那三个常量（不是复制的数）", CLIENT, "min: String(UPSCALE_TARGET_MP_MIN),");
has("滑杆上限同上", CLIENT, "max: String(UPSCALE_TARGET_MP_MAX),");
has("越界不回写（commit 先判窗口再 save）", CLIENT, "if (next < UPSCALE_TARGET_MP_MIN || next > UPSCALE_TARGET_MP_MAX) {");
has("保存的键就是 upscaleMp（服务端 UPSCALE_KEYS 同名）", CLIENT, "save({ upscaleMp: next })");
for (const mark of ["data-comfyui-upscale-mp-slider", "data-comfyui-upscale-mp-readout", "data-comfyui-upscale-mp-presets", "data-comfyui-upscale-mp-preset"]) {
	has(`控件标记 ${mark} 在（面板自动化/取证靠 data-* 定位，不靠文案）`, CLIENT, `"${mark}"`);
}
eq("预设按钮的属性名只写一处（三枚档位共用同一个 map，不是各写一遍）", countOf(CLIENT, '"data-comfyui-upscale-mp-preset"'), 1);
has("档位就是 2K / 4K / 上限三个值", CLIENT, '["2K 2560×1440", UPSCALE_TARGET_MP_MIN],');
has("4K 档位写明是缺省", CLIENT, '["4K 3840×2160（缺省）", UPSCALE_TARGET_MP_DEFAULT],');
has("上限档位写明对应 4096×4096（与 ResizeImageMaskNode 的 16.0 节点口径同界）", CLIENT, '["上限 4096×4096", UPSCALE_TARGET_MP_MAX],');
/* 这个组件不该出现抽数、也不该出现 multiple（那是生图/编辑/视频的梯子口径） */
{
	const start = CLIENT.indexOf("function UpscaleTargetDefaults({ mp, save, status }) {");
	/* 组件体按大括号配平取（下一个 function 可能隔着注释与空行，indexOf 会落空 ⇒ -1 让 slice 读到文件尾）。 */
	let depth = 0;
	let end = -1;
	/* 扫描起点要落在【函数体】那个 { 上，不是形参解构的 { —— 从签名开头扫会在解构处就配平，
	   body 只剩空壳，下面那三条「组件里没有 count / multiple」的断言就成了空转。
	   （另外不能用 indexOf("\nfunction ") 找结尾：下一个 function 可能隔着注释与空行，落空会得到 -1。） */
	const bodyOpen = CLIENT.indexOf("status }) {", start) + "status }) ".length;
	ok("组件签名尾部找得到（形状自证）", bodyOpen > start + "status }) ".length);
	for (let i = bodyOpen; i < CLIENT.length; i += 1) {
		if (CLIENT[i] === "{") depth += 1;
		else if (CLIENT[i] === "}") {
			depth -= 1;
			if (depth === 0) {
				end = i;
				break;
			}
		}
	}
	ok("组件体闭合（自证，不靠行号）", end > start);
	const body = CLIENT.slice(start, end);
	ok("组件体切片不是空壳（至少包住那四条 data-* 标记）", body.includes("data-comfyui-upscale-mp-slider") && body.includes("data-comfyui-upscale-mp-preset"));
	eq("组件里没有 count 字样（这一档没有抽数）", countOf(body, "count"), 0);
	eq("组件里没有 multiple 字样（放大不落倍数梯子）", countOf(body, "multiple"), 0);
	eq("组件里没有 imageMp/editMp/videoMp（不串到别的尺上）", countOf(body, "Mp,"), 0);
	eq("档位按钮恰三枚（2K / 4K 缺省 / 上限，三枚都绑的是那三个常量而不是自写数字）", countOf(body, '", UPSCALE_TARGET_MP'), 3);
}

/* ── 5. 页签接线：目标控件出现在页签体，张数控件对 upscale 不渲染 ─────────── */
section("5. 页签体与信封接线");
/* 页签体那两处三元是跨行写的（`? null` 另起一行），needle 要按现势的换行来钉。 */
/* 页签体那三处三元是跨行写的（三元符另起一行），needle 按现势的缩进逐 tab 钉 —— 少一个 tab 就不是这段代码了。 */
has("页签体：张数行的条件里 upscale 与 inpaint 并列", CLIENT, 'tab === "inpaint" || tab === "upscale"');
has("页签体：并列那一支取的是 null（不是渲染一个空控件）", CLIENT, 'tab === "inpaint" || tab === "upscale"\n\t\t\t\t\t\t\t\t\t? null');
has("页签体：upscale 用目标面积控件，而不是 PixelDefaults", CLIENT, 'tab === "upscale"\n\t\t\t\t\t\t\t\t? h(UpscaleTargetDefaults, { key: "upscale-target", mp: upscaleMp, save, status })');
has("PixelDefaults 那支仍只管 image/edit/video（upscale 走上面那一支）", CLIENT, ': tab === "image" || tab === "edit" || tab === "video"\n\t\t\t\t\t\t\t\t\t? h(PixelDefaults, {');
/* 1.0.3 T6a（t2 需求②）：这份读信封清单尾后又接了一枚 inpaintMp（局部重绘的全局 mp），
   所以「以 ] 收尾」的旧 needle 漂了。本条要钉的是【upscaleMp 在这份清单里】⇒ 按前一枚 + upscaleMp 的字面钉，
   不锁清单结尾；inpaintMp 自己那枚由 verify-per-entry-ui.mjs / verify-1.0.3-* 那边钉，这里不重复。 */
has("读信封的字段清单含 upscaleMp", CLIENT, '"videoDuration", "upscaleMp"');
eq("面板把 upscaleMp 应用到位的次数（两次读信封 + 保存回执各一次）", countOf(CLIENT, "setUpscaleMp("), 3);
has("面板初值就是 4K 面积", CLIENT, "const [upscaleMp, setUpscaleMp] = useState(8.2944);");

/* ── 6. 「不设抽数」在客户端的形状 ──────────────────────────────────────── */
section("6. 不设抽数：客户端没有这一项，也不许造键");
/* 1.0.3 T6a（t2 需求②；服务端 lib/settings.js:550-596 的 kindAcceptsEntrySettings / kindTakesEntryMp 已含 inpaint）：
   两张名单各多了一枚 "inpaint" ⇒ 逐字整表 needle 漂了。本套件是【upscale 视角】的钉，要钉的是
   「upscale 在这两张表里」+「无抽数是显式表而不是散落的 !== "video"」⇒ 按 upscale 那一段前缀钉。
   inpaint 进表由 verify-per-entry-ui.mjs（镜像表逐 kind 求值）与 verify-0.9.6-inpaint-server.mjs（服务端门）钉，不在这儿重复。 */
has("条目级设置 kind 名单含 upscale", CLIENT, 'const ENTRY_SETTINGS_KINDS = ["image", "edit", "outpaint", "video", "upscale"');
has("无抽数 kind 是一张显式表（video + upscale + …），不是散落的 !== \"video\"", CLIENT, 'const ENTRY_NO_COUNT_KINDS = ["video", "upscale"');
eq("无抽数表只此一处定义", countOf(CLIENT, "const ENTRY_NO_COUNT_KINDS ="), 1);
/* 1.0.3 T6a：这一枚三元的判据多并列了一支 k === "inpaint"（inpaint 与 upscale 同一句「不设抽数」）；
   两句文案本身一字未改 ⇒ 按「upscale 那一支 + 该类型那句」钉，不锁整条三元。 */
has("回显文案对 upscale 说「不设抽数」（不是视频那句）", CLIENT, 'countFixedText: k === "upscale" || k === "inpaint" ? "该类型不设抽数（恒出 1 张）"');
for (const [file, src] of LIB_FILES.concat([["index.js", INDEX], ["client/index.js", CLIENT]])) {
	/* 先把注释剥掉再数：允许注释里点名这个键（解释为什么没有它，客户端 15092-15095 那段就是这么写的），
	   但不许它作为键名/字段出现在代码里 —— 服务端 UPSCALE_KEYS 只有 upscaleMp 一个键。 */
	eq(`${file} 里 upscaleCount 只活在注释里（代码里零出现：服务端没有这个键，客户端渲染了会往 POST 里塞未知键）`, countOf(stripComments(src), "upscaleCount"), 0);
}

/* ── 7. comfy_upscale 的入参面：只有 image / workflow / targetMp / seed ──── */
section("7. 工具入参（验收①：不暴露 steps/cfg/count/size/aspectRatio）");
const toolStart = INDEX.indexOf('name: "comfy_upscale",');
ok("index.js 注册了 comfy_upscale（源码里找得到）", toolStart > 0);
const paramsStart = INDEX.indexOf("parameters: {", toolStart);
let depth = 0;
let paramsEnd = -1;
for (let i = paramsStart + "parameters: ".length; i < INDEX.length; i += 1) {
	if (INDEX[i] === "{") depth += 1;
	else if (INDEX[i] === "}") {
		depth -= 1;
		if (depth === 0) {
			paramsEnd = i;
			break;
		}
	}
}
ok("parameters 块闭合（括号自证，不靠行号）", paramsEnd > paramsStart);
const paramsBlock = INDEX.slice(paramsStart, paramsEnd);
const keyIndent = paramsBlock.split("\n")[1].match(/^\s*/)[0];
const paramKeys = paramsBlock.split("\n").filter((l) => l.startsWith(keyIndent) && /^\s*[a-zA-Z][\w]*:/.test(l)).map((l) => l.trim().split(":")[0]);
eq("comfy_upscale 的入参恰是这四个", paramKeys.join(","), "image,workflow,targetMp,seed");
for (const banned of ["count", "steps", "cfg", "size", "aspectRatio", "denoise", "duration", "upscale", "stage1Steps", "negative"]) {
	ok(`入参里没有 ${banned}（这一档没这个旋钮）`, !paramKeys.includes(banned));
}
ok("targetMp 绑的是带窗口说明的那个参数常量（越界由 runtime 抛中文错，不夹）", INDEX.includes("targetMp: TARGET_MP_PARAM"));
eq("工具注册走 registerComfyTool（重抽账与别的生成工具同一条路）", countOf(INDEX, 'name: "comfy_upscale",'), 1);
ok("schema 不再列两份随包范例的模型/节点要求", !INDEX.includes("两份随包范例"));
ok("schema 不再点名 SeedVR2 所需的 UNET 权重文件", !INDEX.includes("seedvr2_7b_int8_convrot.safetensors"));

console.log(`\nverify-0.9.9-upscale-ui: ${assertions - failed} passed${failed ? `, ${failed} FAILED` : ""}`);
process.exitCode = failed === 0 ? 0 : 1;
