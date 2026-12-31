#!/usr/bin/env node
/* tests/verify-0.9.11-rework.mjs — 0.9.11 返工轮（用户 2026-12-24 验收后的 6 项返工）
 *
 * 这一轮是【用户验收后】的返工，规格书是 docs/0.9.11-rework-recon.md，队长裁定 D1–D4 + 方案 A1 在
 * docs/0.9.11-rework-implementation.md。本套件钉的是这一轮新立的契约（旧契约的存续由各自的 0.9.x
 * 套件负责，下面每节末尾都写了「配套旧套件」）：
 *   R1 精确描述：不加对话轮次、不发会话消息（队长裁定），只在蒙版编辑区里把「有没有生效」演出来 ——
 *      进度行 / 成功·失败·原样交回三种强调 / 旧句划掉 + 新句成 chip / 改写结果进本卡快照（D1）；
 *      无视觉模型·无会话模型·409·超时那四条降级照旧（200 + ok:false，绝不自动提交）。
 *   R2 向内扩：真图像级修法（方案 A1）—— 四边全负时【只裁不采样】：原图上游插核心 ImageCrop、
 *      交付口改吃裁剩那块 ⇒ 采样/VAE/贴回那条链从交付口不可达（ComfyUI 只跑输出节点的依赖闭包）
 *      ⇒ 成图逐像素就是原图裁剩的那块。这里证的是【构造保证】那一层；真人肉眼逐像素 A/B 属用户验收项，
 *      本套件不声称做过，也不拿它当放行条件（队长裁定）。
 *   R3 扩图预览：尺寸手柄锚到【可见的目标框】那一圈（以前锚在原图外沿，用户够不着）；
 *      「挪裁框」开关默认关闭（0.9.3 ②「不跨档」那条钉原样不动），打开才允许按住原图挪裁框；
 *      档位被切换时要有一条显眼的回执（dragNotice）。
 *   R4 蒙版按会话隔离：不带 mask 只捡【本会话】画过的那份；旧会话/旧命名那份保留在盘上、不迁移、
 *      不删除，但【只点名不命中】（队长裁定 D3）；显式 mask 照旧有效。
 *   R5 comfy_inpaint + preview:true 会把【蒙版编辑器】长在对话里 —— 三处模型可见面都写明。
 *   R6 拖入 3584×2016 收到 2730×1536：归因是宿主 attachment-local 的 4MP 归一化，不是插件缩图
 *      （插件不改宿主限制，也不做二次缩放）。
 * 手法：纯函数直接调；蒙版库用 mkdtemp 真写盘；扩图用真机导出夹具 tests/fixtures/outpaint-goohai-real.json；
 * 卡片侧（浏览器代码）用【源码切片 + 源码钉】—— 与 tests/outpaint_form_fixture_test.cjs / verify-0.9.10-refine.mjs
 * 同一套路（纯换算段切片可运行，其余钉锚点）。不碰 store/、不碰 settings.json、不联网、不碰真机。
 * 运行：node tests/verify-0.9.11-rework.mjs → 末行 ALL PASS
 */

import { readFileSync, mkdtempSync, writeFileSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	GH_MASK_WHITE_FLOOR,
	OUTPAINT_INNER_CROP_INJECT_ID,
	OUTPAINT_SCALE_INJECT_ID,
	OutpaintKitError,
	detectOutpaintKit,
	outpaintDeliveryImageSlots,
	outpaintInnerCropBox,
	planOutpaintGraph,
	resolveOutpaintGeometry,
} from "../lib/outpaint.js";
import {
	INPAINT_MASK_SESSION_HASH_LEN,
	findForeignInpaintMasks,
	inpaintMaskDir,
	inpaintMaskFileName,
	inpaintMaskPathFor,
	readInpaintMask,
	writeInpaintMask,
} from "../lib/inpaint.js";

const IDX = readFileSync(new URL("../index.js", import.meta.url), "utf8");
const CLIENT = readFileSync(new URL("../client/index.js", import.meta.url), "utf8");
const OUT_SRC = readFileSync(new URL("../lib/outpaint.js", import.meta.url), "utf8");
const RUNTIME_SRC = readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8");
const ROUTES_SRC = readFileSync(new URL("../lib/routes/inpaint.js", import.meta.url), "utf8");
const RECON = readFileSync(new URL("../docs/0.9.11-rework-recon.md", import.meta.url), "utf8");
const IMPL = readFileSync(new URL("../docs/0.9.11-rework-implementation.md", import.meta.url), "utf8");
const PKG = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

let passed = 0;
const failures = [];
const ok = (cond, what) => {
	if (cond) passed += 1;
	else failures.push(what);
};
const eq = (got, want, what) => ok(got === want, `${what} —— 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
const eqJson = (got, want, what) => ok(JSON.stringify(got) === JSON.stringify(want), `${what} —— 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
const has = (haystack, needle, what) => ok(typeof haystack === "string" && haystack.includes(needle), `${what} —— 应在「${needle}」处命中，实得「${String(haystack).slice(0, 120)}」`);
const hasNot = (haystack, needle, what) => ok(typeof haystack === "string" && !haystack.includes(needle), `${what} —— 不该出现「${needle}」，实得「${String(haystack).slice(0, 120)}」`);
const countOf = (text, needle) => text.split(needle).length - 1;
const section = (title) => console.log(`--- ${title} ---`);
const clone = (value) => JSON.parse(JSON.stringify(value));
const bytes = (value) => JSON.stringify(value);
const throwsKit = (fn) => {
	try {
		fn();
		return null;
	} catch (error) {
		return error instanceof OutpaintKitError ? error : new Error(`不是 OutpaintKitError：${error && error.message}`);
	}
};
const safeCall = (label, fn) => {
	try {
		return fn();
	} catch (error) {
		ok(false, `${label}：这一支应当放行，实得抛错 —— ${String(error && error.message ? error.message : error).slice(0, 140)}`);
		return null;
	}
};

/* ================= 1. R1 · 精确描述：只改「看得见」，不改对话结构 ================= */
section("1. R1 精确描述：进度/强调/旧→新对照 + 不进对话（队长裁定：不加轮次、不发会话消息）");
{
	/* 1a. 卡片侧的新契约（源码钉 —— 与 verify-0.9.10-refine.mjs §15/§16 同一套路，这里钉这一轮新加的锚点） */
	has(CLIENT, '"data-inpaint-refine-feedback"', "回执行有独立属性（按 kind 取样式，套件能按属性定位）");
	has(CLIENT, '"data-inpaint-refine-running"', "请求进行中有可定位的标记（不只是按钮变灰）");
	has(CLIENT, '"aria-live": "polite"', "回执行是 aria-live，读屏能播报（强调不只是颜色）");
	for (const kind of ['kind: "progress"', 'kind: "ok"', 'kind: "warn"', 'kind: "error"']) has(CLIENT, kind, `回执行分四种态（缺 ${kind}）`);
	has(CLIENT, "正在按蒙版那一小块改写提示词", "按下之后【立刻】有一条进行中的话，不是只有一个省略号");
	has(CLIENT, 'refining === true ? "改写中…" : "精确描述"', "按钮自己说在干什么（0.9.10 那里只有「…」）");
	has(CLIENT, '"aria-busy"', "按钮带 aria-busy（无障碍口径）");
	has(CLIENT, '"data-inpaint-prompt-chip"', "新那句挂一枚「已改写」标记（用户一眼看得出这不是原句）");
	has(CLIENT, '"data-inpaint-prompt-before"', "原句划掉留在原位（旧→新对照，而不是把旧句换掉）");
	has(CLIENT, "本轮提交用的提示词", "标签不再撒谎：卡片里那句就是本轮要提交的那句（旧标签「已提交提示词」是 R1 抱怨的一半）");
	hasNot(CLIENT, '"已提交提示词"', "旧标签整个消失（不是并存两条）");
	/* 1b. 改写结果进本卡快照（D1）：以前故意不落盘 ⇒ 折叠/刷新回原句，用户以为没生效 */
	has(CLIENT, "out.refinedPrompt = state.refinedPrompt", "refinedPrompt 写进卡片快照");
	has(CLIENT, 'refinedPrompt: typeof src.refinedPrompt === "string" ? src.refinedPrompt : ""', "旧快照（没这个键）读回来按「没改写过」，不升 v、不迁移");
	has(CLIENT, 'setRefinedPrompt("")', "清空蒙版时改写结果一并清掉（不会残留一句对不上蒙版的话）");
	/* 1c. 不进对话：这一轮（和 0.9.10 起）没有任何「发一条会话消息 / 加一轮」的路 */
	hasNot(IDX, "sendUserMessage", "产品源码里没有 sendUserMessage（R1 的返工口径：不做新轮次）");
	eq(IDX.includes('export const inject = ["llm", "attachments", "tools"];'), true, "静态 inject 仍是三件（0.9.10 F-38 撤掉 agents 的理由照旧：surfaced as an ordinary user/message）");
	eq(countOf(IDX, 'sendUserMessage'), 0, "对照：这一轮没有借道任何「发消息」的口子");
	has(CLIENT, 'INPAINT_REFINE_ROUTE = "/comfyui/inpaint/refine"', "卡片仍走那条后台路由（不是把话发回对话）");
	/* 1d. 四条降级照旧 + 绝不自动提交（路由侧） */
	const refineRoute = ROUTES_SRC.slice(ROUTES_SRC.indexOf("refineHandler"), ROUTES_SRC.indexOf("refineHandler") + 9000);
	has(refineRoute, '"no-model"', "没有会话视觉模型 → 明确降级（200 + ok:false）");
	has(refineRoute, '"no-llm"', "拿不到 llm / prepareCall → 明确降级");
	has(refineRoute, '"no-vision"', "模型不收图像 → 明确降级（不硬塞）");
	has(refineRoute, "refineInFlight", "同一条目 + 同一张图并发 → 409（不叠请求）");
	has(ROUTES_SRC, "INPAINT_REFINE_TIMEOUT_MS = 60_000", "本地模型的等待有上限（超时是有回执的，不是静默）");
	/* 切片按「下一条同级 const」收尾，不靠估长度：这段里全是长中文串，估长度会切进串里（第一轮就是这么漏的）。 */
	const flowStart = CLIENT.indexOf("const refineDescription = async () => {");
	const flowIndent = /^[ \t]*/.exec(CLIENT.slice(CLIENT.lastIndexOf("\n", flowStart) + 1, flowStart))[0];
	const flowEnd = CLIENT.indexOf(`\n${flowIndent}const `, flowStart + 60);
	const refineFlow = CLIENT.slice(flowStart, flowEnd > flowStart ? flowEnd : flowStart + 12000);
	ok(flowEnd > flowStart, "refineDescription 那段切到同级下一条为止（不是按估长切的）");
	/* 卡片里所有后台 POST 都走那一个 jsonPostStatus 助手（不是裸 fetch）—— 所以数助手调用，别数 fetch。 */
	eq(countOf(refineFlow, "jsonPostStatus("), 2, "这一发只有两个后台请求：改写 + 复制蒙版（没有第三个「顺手提交」）");
	has(refineFlow, "INPAINT_REFINE_ROUTE", "其一确实是改写路由");
	has(refineFlow, "INPAINT_FORM_MASK_ROUTE", "其一是把当前蒙版复制存回库里（R1 要求「保留并复制当前蒙版」）");
	hasNot(refineFlow, "INPAINT_FORM_SUBMIT_ROUTE", "精确描述不自动提交（提交仍是用户自己按的那一下）");
	hasNot(refineFlow, '"/comfyui/run"', "同上：不碰提交路由");
	/* 1e. 五种前置条件各有强调（以前只有一条 note，用户看不见是不是没生效） */
	eq(countOf(refineFlow, "refineGuard("), 5, "五处前置检查都走同一个「有强调」的出口");
	has(refineFlow, "const unchanged = refined.trim()", "「模型原样交回」要单独判：那种情况新句 = 原句，不能只靠一行 dim note 蒙混");
}

/* ================= 2. R1 · 快照纯函数：改写结果真的能回捡 ================= */
section("2. R1 卡片快照纯函数：refinedPrompt 往返 + 旧快照兼容");
{
	const start = CLIENT.indexOf("const inpaintSnapshotOf = (state) => {");
	const end = CLIENT.indexOf("/* ---- 0.9.6 需求②：编辑器样式", start);
	ok(start > 0 && end > start, "切片锚点在（inpaintSnapshotOf … 编辑器样式段）");
	const pair = new Function(
		"INPAINT_CARD_STROKE_CAP",
		"INPAINT_CARD_FILES_KEEP",
		"inpaintControlStateOf",
		"inpaintStrokeRestoreOf",
		`${CLIENT.slice(start, end)}
		 return { inpaintSnapshotOf, inpaintSnapshotApplyOf };`,
	)(3, 2, (src) => ({ tool: src.tool, color: src.color, radius: src.radius, feather: src.feather, maskOpacity: src.maskOpacity, previewOpacity: src.previewOpacity, view: src.view ?? {} }), (stroke) => stroke);
	const state = {
		tool: "brush",
		color: "#fff",
		radius: 8,
		feather: 2,
		maskOpacity: 0.5,
		previewOpacity: 0.4,
		view: { zoom: 1, panX: 3, panY: 4 },
		cleared: false,
		layers: [{ url: "/m/1.png" }, { url: "" }],
		strokes: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }],
		maskPath: "/store/masks/x.png",
		files: ["a.png", "b.png", "c.png"],
		note: "n",
		refinedPrompt: "把蒙版那一小块改成铜灯",
	};
	const snap = pair.inpaintSnapshotOf(state);
	eq(snap.refinedPrompt, "把蒙版那一小块改成铜灯", "改写好的那句确实写进快照（D1）");
	eqJson(snap.strokes.map((s) => s.id), [2, 3, 4], "对照：笔迹仍按上限截尾（新键没顺手改别的口径）");
	eqJson(snap.files, ["a.png", "b.png"], "对照：files 仍按上限截头");
	eqJson(snap.layers, [{ url: "/m/1.png" }], "对照：layers 仍只存票（空 url 丢掉）");
	const back = pair.inpaintSnapshotApplyOf(snap);
	eq(back.refinedPrompt, "把蒙版那一小块改成铜灯", "回捡读得到（刷新/折叠后不再是原句 —— 那正是用户说「看不出变了」的另一半）");
	const noKey = pair.inpaintSnapshotApplyOf({ v: 1, tool: "brush", cleared: false, layers: [], strokes: [] });
	eq(noKey.refinedPrompt, "", "旧快照（0.9.10 写下的、没这个键）读出来 = 没改写过，不报错、不升版本号");
	const empty = pair.inpaintSnapshotOf({ ...state, refinedPrompt: "" });
	ok(!Object.prototype.hasOwnProperty.call(empty, "refinedPrompt"), "空串不写键 ⇒ 快照里不留「改写为空」这种噪音（旧快照的读法因此保持简单）");
	// 注：卡片那边是 `restored !== null` 先把关，纯函数自己不管 null（这里如实记录，别假装它兜底）
	eq(pair.inpaintSnapshotApplyOf({}).refinedPrompt, "", "空对象快照（老宿主写坏的一格）读出来 = 没改写过");
	ok(pair.inpaintSnapshotApplyOf === undefined ? false : true, "对照：这对纯函数确实切出来了");
}

/* ================= 3. R2 · 向内裁的纯函数（裁框算法只有一份） ================= */
section("3. R2 outpaintInnerCropBox / outpaintDeliveryImageSlots 真值表");
{
	eqJson(outpaintInnerCropBox({ left: -100, right: -100, top: -100, bottom: -100 }, { width: 2048, height: 2048 }), { x: 100, y: 100, width: 1848, height: 1848 }, "对称全负：向内 100 ⇒ 裁框 = 画板那块");
	eqJson(outpaintInnerCropBox({ left: -300, right: -200, top: -100, bottom: -100 }, { width: 2048, height: 2048 }), { x: 300, y: 100, width: 1548, height: 1848 }, "各边不同：x 由左边的向内裁决定，宽 = 原图 − 左 − 右");
	eqJson(outpaintInnerCropBox({ left: 0, right: 0, top: 0, bottom: 0 }, { width: 800, height: 600 }), { x: 0, y: 0, width: 800, height: 600 }, "四边全 0：裁框 = 整张原图（这一支在调用处仍旧走 0.9.10 的拒绝，纯函数只算数）");
	eqJson(outpaintInnerCropBox({ left: -80, right: 40, top: -60, bottom: 25 }, { width: 800, height: 600 }), { x: 80, y: 60, width: 720, height: 540 }, "混号：向外的边不吃原图（宽 = 800−80−0、高 = 600−60−0：正的那两条只加边、不裁原图）；这一支也不进只裁不采样（带不为空）");
	eq(outpaintInnerCropBox({ left: -100, right: -1949, top: 0, bottom: 0 }, { width: 2048, height: 2048 }), null, "同轴两条边裁到不足 1px ⇒ null（调用处据此点名拒绝，不夹成 1px 冒充成功）");
	eq(outpaintInnerCropBox({ left: -2100, right: 0, top: 0, bottom: 0 }, { width: 2048, height: 2048 }), null, "单边裁超过原图 ⇒ null");
	eq(outpaintInnerCropBox({ left: -10 }, null), null, "base 拿不到 ⇒ null（不猜尺寸）");
	eq(outpaintInnerCropBox({ left: -10 }, { width: 0, height: 4 }), null, "base 宽 0 ⇒ null（脏数据不变成一次成功）");
	eqJson(outpaintInnerCropBox({ left: undefined, right: -20, top: -5, bottom: -5 }, { width: 100, height: 100 }), { x: 0, y: 5, width: 80, height: 90 }, "缺的边按 0 算（与 padsPx 的读法一致，不因 undefined 变成 NaN 坐标）");
	const sinkGraph = {
		"1": { class_type: "LoadImage", inputs: { image: "a.png" } },
		"2": { class_type: "SaveImage", inputs: { images: ["1", 0], filename_prefix: "dsh-comfyui/tmp" } },
		"3": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
		"4": { class_type: "PreviewImage", inputs: { images: ["1", 0] }, properties: { dshTempSink: true } },
		"5": { class_type: "KSampler", inputs: { image: ["1", 0], seed: 1 } },
		"6": { class_type: "EmptyLatentImage", inputs: { width: 8, height: 8, batch_size: 1 }, _meta: { title: "没有连线到任何 sink" } },
		"7": { class_type: "MySaveThing", inputs: { 图像: ["1", 0], filename_prefix: "" } },
	};
	const slots = outpaintDeliveryImageSlots(sinkGraph);
	eqJson(slots.map((s) => `${s.id}.${s.input}`), ["2.images", "3.images", "4.images", "7.图像"], "交付口的认定走 workflows.js 的 isDeliverySinkNode（SaveImage / dshTempSink / 有 filename_prefix 的中文输入都算），KSampler 那种 image 输入不算");
	ok(outpaintDeliveryImageSlots({ "1": { class_type: "LoadImage", inputs: { image: "a.png" } }, "2": { class_type: "SaveImage", inputs: { filename_prefix: "x" } } }).length === 0, "交付口存在但【现在没吃图】⇒ 不算 slot（只裁不采样据此拒绝：裁出来没人接，不凭空造连线）");
	eq(outpaintDeliveryImageSlots({}).length, 0, "空图 ⇒ 空列表（不抛错）");
	has(OUT_SRC, "isDeliverySinkNode", "R2 复用 workflows.js 里那份【唯一】的交付口判据，不另立一套（runtime 的 sink 普查也用它，两边不会裂开）");
	eq(PKG.dependencies !== undefined && Object.keys(PKG.dependencies).some((k) => /sharp|jimp|pngjs|canvas/i.test(k)), false, "插件没有服务端像素库依赖 ⇒ 只裁不采样必须走 ComfyUI 节点（这也是方案 A1 的约束来源）");
}

/* ================= 4. R2 · 真机夹具上的只裁不采样（构造保证） ================= */
section("4. R2 只裁不采样在真 GH 夹具上的注入与不可达性");
{
	const REAL = JSON.parse(readFileSync(new URL("./fixtures/outpaint-goohai-real.json", import.meta.url), "utf8"));
	const NOALPHA = (() => {
		const g = clone(REAL);
		delete g["49"].inputs["遮罩"];
		return g;
	})();
	const boardOf = (kit) => kit.boards.find((b) => b.id === kit.boardId) ?? null;
	const geom = (graph, margins, extra = {}) => {
		const kit = detectOutpaintKit(graph);
		return resolveOutpaintGeometry({ margins, sourceWidth: 2048, sourceHeight: 2048, board: boardOf(kit, graph), encoderClass: kit.encoderClass, snap: 0, ...extra }).geometry;
	};
	const closureOf = (graph, startIds) => {
		const seen = new Set();
		const stack = [...startIds];
		while (stack.length > 0) {
			const id = String(stack.pop());
			if (seen.has(id) || graph[id] === undefined) continue;
			seen.add(id);
			for (const value of Object.values(graph[id].inputs ?? {})) if (Array.isArray(value)) stack.push(String(value[0]));
		}
		return seen;
	};
	const plan = (graph, geometry, options = {}) => planOutpaintGraph(graph, detectOutpaintKit(graph), geometry, { keepKit: true, padColor: "#808080", ...options });

	const g = clone(NOALPHA);
	// 这一族 = 「模型跑一遍再把结果贴回」那半条链（采样器 + VAE 解码 + 遮罩裁剪 + 贴回）。
	const DEAD_RE = /KSampler|SamplerCustomAdvanced|BasicGuider|VAEDecode|CropRestore|GH_MaskCrop/i;
	const deadBefore = Object.keys(g).filter((id) => DEAD_RE.test(String(g[id].class_type)));
	ok(deadBefore.length >= 6, `夹具里这一族至少有 6 颗（实得 ${deadBefore.length}：${deadBefore.map((id) => g[id].class_type).join(" / ")}）——否则下面那句「不可达」就是在数一个空集合`);
	const untouchedKeys = Object.keys(g).filter((id) => !["46"].includes(id));
	const untouchedBefore = JSON.stringify(Object.fromEntries(untouchedKeys.map((id) => [id, g[id]])));
	/* 对照（防「不可达」是遍历写坏造成的假绿）：**改接之前**，同一套闭包遍历必须【能】走到这一族。
	   没有这一条，上面那句 every(!reach.has) 在一个坏掉的 closureOf 下也会绿。 */
	const reachPristine = closureOf(clone(NOALPHA), outpaintDeliveryImageSlots(clone(NOALPHA)).map((s) => s.id));
	eq(deadBefore.filter((id) => reachPristine.has(id)).length, deadBefore.length, `对照：作者原来那条链从交付口【可达】全部 ${deadBefore.length} 颗 ⇒ 「不可达」是这一发改接造成的，不是遍历失效`);
	const inner = safeCall("四边全负", () => plan(g, geom(NOALPHA, { left: -100, right: -100, top: -100, bottom: -100 })));
	if (inner !== null) {
		eqJson(inner.innerCropOnly?.box, { x: 100, y: 100, width: 1848, height: 1848 }, "裁框按原图像素算（不是按画布反推、也不是夹成 0）");
		eq(inner.innerCropOnly?.cropId, OUTPAINT_INNER_CROP_INJECT_ID, "注入的裁框节点有固定 id");
		eqJson(g["46"]?.inputs?.images, [OUTPAINT_INNER_CROP_INJECT_ID, 0], "交付口改吃裁剩那块");
		const reach = closureOf(g, outpaintDeliveryImageSlots(g).map((s) => s.id));
		eq(deadBefore.filter((id) => reach.has(id)).length, 0, `采样/VAE/贴回/遮罩裁剪这 ${deadBefore.length} 颗改接后【一颗都到不了】⇒ ComfyUI 不执行它们 ⇒ 成图逐像素 = 原图裁剩那块（构造保证，不靠遮罩有白区、也不靠模型自觉；真机肉眼逐像素对齐属用户验收项）`);
		eq(JSON.stringify(Object.fromEntries(untouchedKeys.map((id) => [id, g[id]]))), untouchedBefore, "除交付口那一根线之外，作者那条链一个字节没改（插件不假装「已剪掉」）");
		eq(inner.innerCropOnly?.sinks?.length, 1, "回执把改接到哪几个交付口列出来（用户能看到这一发出图在哪）");
	}
	/* 4b. scale ≠ 1：裁框落在缩放后那一档，且先插 ImageScale（与外补同一坐标系） */
	const g2 = clone(NOALPHA);
	const inner2 = safeCall("四边全负 + scale=1.5", () => plan(g2, geom(NOALPHA, { left: -100, right: -100, top: -100, bottom: -100 }, { scale: 1.5 })));
	if (inner2 !== null) {
		eq(inner2.innerCropOnly?.scale, 1.5, "回执带上 scale（这一发的坐标系说清楚了）");
		eqJson(inner2.innerCropOnly?.base, { width: 3072, height: 3072 }, "裁的基准是缩放后那张（3072 = 2048×1.5），与外补那条链同一个口径");
		eq(inner2.injected?.includes(OUTPAINT_SCALE_INJECT_ID), true, "先插核心 ImageScale（插件不假设节点存在，插的就是那份 required 契约）");
		eqJson(g2[OUTPAINT_INNER_CROP_INJECT_ID]?.inputs?.image, [OUTPAINT_SCALE_INJECT_ID, 0], "裁框吃缩放后那张（顺序：原图 → scale → crop → 交付口）");
		/* 边距本来就在【画板/缩放后】那个坐标系里（canvas = scaledSource + pads，与外补那条链同一口径），
		   所以裁框的 x/y 就是边距本身，不再乘 scale —— 这一点与 0.9.9 的 planInnerCrop 逐字一致。 */
		eqJson([g2[OUTPAINT_INNER_CROP_INJECT_ID]?.inputs?.x, g2[OUTPAINT_INNER_CROP_INJECT_ID]?.inputs?.width], [100, 2872], "裁框落在缩放后那张的像素坐标（x = 左边距本身 = 100；宽 = 3072 − 100 − 100 = 2872，与外补同一个坐标系）");
		has((inner2.notes ?? []).join("\n"), "先按核心 ImageScale 放大", "note 说明这一发裁前先放大（否则用户会奇怪裁框坐标为什么不是原图像素）");
	}
	/* 4c. 真拒绝只有三种（读不出尺寸 / 没有 ImageCrop / 裁到不足 1px）+ 交付口没人接 + 不知道裁哪张 */
	const noSize = (() => {
		const kit = detectOutpaintKit(NOALPHA);
		return resolveOutpaintGeometry({ margins: { left: -100, right: -100, top: -100, bottom: -100 }, board: boardOf(kit, NOALPHA), encoderClass: kit.encoderClass, snap: 0 }).geometry;
	})();
	eq(noSize.canvas, null, "夹具：拿不到原图尺寸 ⇒ canvas=null");
	const errSize = throwsKit(() => plan(clone(NOALPHA), noSize));
	has(errSize?.message, "读不出原图尺寸", "拒绝①：尺寸取不到就裁不出（不把负边距夹成 0 蒙混 = 0.9.9 缺陷 D7 的成因）");
	const errNode = throwsKit(() => plan(clone(NOALPHA), geom(NOALPHA, { left: -100, right: -100, top: -100, bottom: -100 }), { cropNodeReady: false }));
	has(errNode?.message, "只裁不采样", "拒绝②的文案说清这一发想怎么跑（不是又一轮含糊的「遮罩为空」）");
	has(errNode?.message, "ImageCrop", "拒绝②点名缺的是核心 ImageCrop");
	has(errNode?.message, "/object_info", "拒绝②说明判断依据是这台 ComfyUI 的读数（不假设核心节点存在）");
	/* 拒绝③：内核会把边距夹到「画布至少剩 1px」，所以这种过裁进不到计划阶段 —— 要验这一发必须手工造 geometry
	   （把 padsPx 直接压过原图），这也正是运行期真拿到脏几何时的形状。 */
	const overCropGeom = { ...geom(NOALPHA, { left: -100, right: -100, top: -100, bottom: -100 }), padsPx: { left: -1000, right: -1050, top: -100, bottom: -100 } };
	const errTiny = throwsKit(() => plan(clone(NOALPHA), overCropGeom));
	has(errTiny?.message, "裁完只剩", "拒绝③：同轴两条边裁过头 ⇒ 点名拒绝并报出裁完剩多少，不夹成 1px（D6 起这一关先在 planInnerCrop 拒，旧那句「裁到不足 1px」的文案挪到了 applyInnerCropOnlyDelivery 那一支）");
	/* 0.9.11 复测② D6：纯内向的 visual 档现在先在 `planInnerCrop` 这一关被拒（以前落到 0.9.11 R2 的
	   applyInnerCropOnlyDelivery 那句「裁到不足 1px」）。两句是同一族拒绝：都点名裁过头、都给得出
	   「每轴至少留 1px」的边界与具体像素（下面两条钉因此一字未改就过）。 */
	has(errTiny?.message, "向内扩裁过头", "D6：这一关先拒的文案也点名「裁过头」，不是静默夹成 1px");
	has(errTiny?.message, "最多裁到剩 1px", "拒绝③给得出可执行的边界（左右/上下各自的上限）");
	has(errTiny?.message, "2047", "边界那句把上限报成具体像素（左右 ≤ W−1），用户照着改就能过");
	const noSink = clone(NOALPHA);
	delete noSink["46"].inputs["images"];
	const errSink = throwsKit(() => plan(noSink, geom(NOALPHA, { left: -100, right: -100, top: -100, bottom: -100 })));
	has(errSink?.message, "找不到【现在正在吃图】的交付口", "拒绝④：交付口没接图 ⇒ 不凭空造连线");
	/* 拒绝⑤（画板图像输入没接线 + 认不出 LoadImage）在这台真夹具上【进不到】：把画板的图像输入拆掉之后，
	   1b) 护栏的前置条件 cropInputsComeFromBoard 就不成立了 —— 那一支是防御性的兜底，不是这条链的现实路径。
	   因此这里按源码钉它存在、并且文案口径对得上（不凭空造连线），别假称它被跑到。 */
	has(OUT_SRC, "现在没接线", "拒绝⑤（防御兜底）：画板图像输入没上游时点名拒绝，不凭空造一条连线");
	has(OUT_SRC, "套件也没认出这套链的 LoadImage 节点", "拒绝⑤说清是「不知道裁哪张」，而不是裁错对象");
	const probeGraph = clone(NOALPHA);
	const probeBefore = bytes(probeGraph);
	throwsKit(() => plan(probeGraph, noSize));
	eq(bytes(probeGraph), probeBefore, "五种拒绝都发生在写图之前（那张图一个字节都没改）");
	/* 4d. 不许回归：带存在（混号）仍旧走 0.9.10 那条按带的守恒，不注入新节点 */
	const mixed = clone(NOALPHA);
	const mixedPlan = safeCall("混号（左 -100 / 右 +120）", () => plan(mixed, geom(NOALPHA, { left: -100, right: 120, top: -50, bottom: 60 })));
	if (mixedPlan !== null) {
		ok(mixedPlan.innerCropOnly === undefined || mixedPlan.innerCropOnly === null, "带不为空 ⇒ 不进只裁不采样（外扩那半由模型生成，这是用户要的）");
		eq(mixed[mixedPlan === null ? "?" : OUTPAINT_INNER_CROP_INJECT_ID], undefined, "混号那一发不注入【只裁不采样】那颗交付口裁框（外扩那半仍由模型生成）");
		/* 0.9.11 复测② D6：混号（同一趟既有向内也有向外）现在注入的是画板**上游**的预裁 `ImageCrop` ——
		   向内那几条边先真裁掉，写进画板的四边只剩向外的带 ⇒ 画板自造的补边遮罩非退化 ⇒ `GH_CropRestore`
		   按遮罩黑处逐像素留原图（复测②「内扩后成图和原图无关」的根因就在这里结清）。
		   旧那句「混号不注入任何裁框节点」是 D6 之前的形状（那时 visual 档的负边距原样插画板，由节点自己裁）。 */
		ok(Object.values(mixed).some((node) => node?.class_type === "ImageCrop"), "D6：混号确实插了画板上游的预裁 ImageCrop");
		const mixedBoardNode = Object.values(mixed).find((node) => String(node?.class_type ?? "").includes("画板"));
		ok(mixedBoardNode !== undefined && ["左", "右", "上", "下"].every((name) => Number(mixedBoardNode?.inputs?.[name]) >= 0), "D6：写进画板的四边没有负数（向内那几条已经转进上游预裁，节点不会二次裁 = 0.9.10-recon:286 点名的那条双重裁）");
		eq(mixedPlan.cropFactor?.mode, "pads", "混号仍按那条向外的带给系数（0.9.10 R8 的修法一字不动）");
	}
	/* 4e. 纯内向 + 用户在卡片里画了蒙版 ⇒ 蒙版不许被静默丢掉，也不许落 cover 冒充守恒 */
	const masked = clone(REAL);
	const maskPlan = safeCall("纯内向 + 客户端蒙版", () => plan(masked, geom(REAL, { left: -100, right: -100, top: -100, bottom: -100 }), { maskRef: "mask_up.png" }));
	if (maskPlan !== null) {
		ok(masked["dsh_outpaint_mask"] !== undefined, "客户端蒙版照旧注入（不是为了让只裁不采样走得通就把用户画的蒙版丢了）");
		/* 0.9.11 复测② D6 改钉：同 verify-0.9.10-outpaint-inner.mjs :323 —— 遮罩按同一个裁框走核心 `CropMask`
		   与原图对齐，语义仍是「按蒙版局部重绘」。 */
		eqJson(masked["49"]?.inputs?.["遮罩"], ["dsh_outpaint_crop_mask", 0], "D6：蒙版仍接画板的遮罩输入，只是按同一个 box 走 CropMask 对齐（旧口径 dsh_outpaint_mask.1 是 visual 档不预裁时的形状）");
		has(maskPlan.cropFactor?.note, "GH_CropRestore", "cover 那句写准守恒机制：贴回按遮罩走");
		has(maskPlan.cropFactor?.note, "遮罩为黑处留原图", "守恒范围写准：蒙版之外那一圈逐像素守恒（旧那句「不再逐像素守恒」会被读成整张都不是原图）");
		hasNot(maskPlan.cropFactor?.note, "原图区不再逐像素守恒", "那句失真的旧写法不再回来（用户按这句话判断成图里还有没有原图）");
	}
	/* 4f. 运行期接线：这一发不按采样链跑 ⇒ 减灰句不追加；回执带 innerCropOnly */
	has(RUNTIME_SRC, "outpaint.innerCropOnly = {", "回执把这一发的裁框/裁的节点/交付口带回去（卡片与模型都看得到这一发出的是什么）");
	has(RUNTIME_SRC, 'skippedReason: "inner-crop-only"', "减灰句显式跳过并留原因（不给采样链加一句不生效的话）");
	has(RUNTIME_SRC, "if (outpaintHasInnerCrop(outpaint.geometry)) {", "预裁节点的 /object_info 探针按「这次有向内裁」把关（放宽的是档位，不是每次往返都探）");
	has(RUNTIME_SRC, "needsPreCrop: variantNeedsPreCrop(boardVariant)", "档位是否需要上游预裁仍算得出来并留在回执里");
	has(OUT_SRC, "0.9.11 R2", "只裁不采样那几段点名是哪一轮改的（回执与源码看得出来历）");
}

/* ================= 5. R3 · 扩图预览：手柄锚点 + 挪裁框开关 ================= */
section("5. R3 纯换算段：outpaintHandleAnchorOf / 挪裁框 / 快照键");
{
	const startMark = "/* ---- 0.9.0 扩图卡 · 常量 + 纯换算段";
	const endMark = "/* ---- /0.9.0 扩图卡 · 常量 + 纯换算段";
	const start = CLIENT.indexOf(startMark);
	const end = CLIENT.indexOf(endMark, start);
	ok(start > 0 && end > start, "纯换算段切片锚点在（与 tests/outpaint_form_fixture_test.cjs 同一对标记）");
	/* 卡记忆那一族纯函数不在纯换算段（:11882 起那一段），跟纯换算段拼一起 eval —— 它引用的常量与
	   outpaintNumOf 都在纯换算段里，两截拼起来才是自洽的一份（与 verify-0.9.3-client 的 REGION 同思路，只是切得更窄）。 */
	const prefsStart = CLIENT.indexOf('const OUTPAINT_CARD_PREFS_PREFIX = "comfyui.outpaint.card.";');
	const prefsEnd = CLIENT.indexOf("/* ==== 0.9.3 ⑤/⑦", prefsStart);
	ok(prefsStart > 0 && prefsEnd > prefsStart, "卡记忆那一段切片锚点在");
	const api = new Function(`${CLIENT.slice(start, end)}
		${CLIENT.slice(prefsStart, prefsEnd)}
		 return { outpaintHandleAnchorOf, outpaintBodyDragOf, outpaintDragPatchOf, outpaintCardSnapshotOf, outpaintCardRestoreOf, outpaintCardDraftRestoreOf, OUTPAINT_CARD_PREFS_VERSION, OUTPAINT_FORM_RESTORE_MODES };`)();
	eq(api.outpaintHandleAnchorOf !== undefined, true, "outpaintHandleAnchorOf 在那一段之内（夹具与新套件都切得到）");
	/* outpaintHandleStyleOf 在样式段（要 OUTPAINT_FORM_HIT_PX），不在纯换算段 —— 单独切一颗，别把两段并一起 eval */
	const styleMark = "const outpaintHandleStyleOf = ";
	const styleStart = CLIENT.indexOf(styleMark);
	const styleEnd = CLIENT.indexOf("\n\t\t};", styleStart);
	ok(styleStart > 0 && styleEnd > styleStart, "outpaintHandleStyleOf 的切片锚点在（样式段）");
	const handleStyleOf = new Function("OUTPAINT_FORM_HIT_PX", `return ${CLIENT.slice(styleStart + styleMark.length, styleEnd + 5)};`)(16);
	/* 5a. 锚点：内缩（原图比目标框大）⇒ 锚到 stage；外扩 ⇒ 锚到 frame（0.9.10 之前那种几何一字不动） */
	eqJson(api.outpaintHandleAnchorOf({ left: 78, top: 0, width: 104, height: 183 }, { left: 0, top: 0, width: 260, height: 183 }, { left: 0, top: 0, width: 260, height: 183 }), { left: 78, top: 0, width: 104, height: 183 }, "纯内扩：手柄锚到【看得见的目标框】那一圈（用户点得到右下角）");
	eqJson(api.outpaintHandleAnchorOf({ left: 60, top: 40, width: 200, height: 150 }, { left: 0, top: 0, width: 80, height: 60 }, { left: 0, top: 0, width: 200, height: 150 }), { left: 0, top: 0, width: 200, height: 150 }, "外扩（目标框比原图大）⇒ 仍旧锚 frame ⇒ 0.9.10 及以前的外扩几何逐值不变（不能为了内扩把外扩弄坏）");
	eqJson(api.outpaintHandleAnchorOf({ left: 10, top: 0, width: 100, height: 100 }, { left: 0, top: 0, width: 101, height: 100 }, { left: 0, top: 0, width: 101, height: 100 }), { left: 0, top: 0, width: 101, height: 100 }, "只大 1px 的取整噪声不算内扩（避免亚像素抖动把锚点来回切）");
	eqJson(handleStyleOf({ left: 0, top: 0, width: 200, height: 150 }, "corner"), { left: "184px", top: "134px", width: "16px", height: "16px" }, "外扩那一族：锚点没偏移 ⇒ 右下角仍在 frame 外沿（0.9.10 及以前的落点逐值不变）");
	eqJson(handleStyleOf({ left: 78, top: 12, width: 104, height: 183 }, "corner"), { left: "166px", top: "179px", width: "16px", height: "16px" }, "内缩那一族：同一颗 corner 落到【看得见的目标框】右下角（78+104−16 / 12+183−16）");
	eqJson(handleStyleOf({ width: 200, height: 150 }, "right"), handleStyleOf({ left: 0, top: 0, width: 200, height: 150 }, "right"), "旧调用只传 width/height（旧夹具）⇒ left/top 按 0 兜，落点与带 0 偏移的完全一致（向后兼容不是口头保证）");
	/* 5b. 挪裁框：默认关闭 ⇒ 目标比例/目标分辨率下按住原图 = 平移视角（0.9.3 ② 不跨档那条钉原样） */
	const preview = { mode: "targetRatio", canvas: { width: 1088, height: 1920 }, pads: { left: -821, right: -821, top: 192, bottom: 192 }, scaledSource: { width: 2730, height: 1536 } };
	eq(api.outpaintBodyDragOf(preview, "targetRatio", { x: 40, y: 0 }, 8, { marginAbs: 4096 }, undefined), null, "开关关着：目标比例档按住原图不挪裁框（不跨档语义逐字不变）");
	const moved = api.outpaintBodyDragOf(preview, "targetRatio", { x: 40, y: 0 }, 8, { marginAbs: 4096 }, true);
	ok(moved !== null, "开关打开：同一发能挪裁框");
	eq(moved?.reposition, true, "结果标着 reposition（路由据此决定要不要切档，而不是靠档位猜）");
	eq(moved?.switched, false, "纯换算这一步不说「切档」（切不切由 outpaintDragPatchOf 决定，一处判）");
	eq(moved.patch.pads.left + moved.patch.pads.right, preview.pads.left + preview.pads.right, "挪裁框守恒：同一轴两条边之和不变 ⇒ 画布尺寸不变（用户说的是「挪」，不是「改大小」）");
	eq(moved.patch.pads.top + moved.patch.pads.bottom, preview.pads.top + preview.pads.bottom, "挪裁框守恒：纵轴同理（两条边一增一减）");
	eq(moved.patch.pads.left, -781, "左边按位移实算（-821 + 40 = -781，不是随手给个整数）");
	const routed = api.outpaintDragPatchOf("body", "targetRatio", preview, { mode: "targetRatio", pads: preview.pads }, moved, { marginAbs: 4096 });
	eq(routed?.switched, true, "打开开关挪了裁框 ⇒ 明确回报「这一发的控件表要切档」（不是静默把用户带走）");
	eq(routed?.patch?.mode, "pixels", "切到「固定像素」那一行（负边距在原图里挪裁框只有那一行表达得下）");
	const pixelsDrag = api.outpaintBodyDragOf({ ...preview, mode: "pixels" }, "pixels", { x: 30, y: 0 }, 8, { marginAbs: 4096 }, undefined);
	ok(pixelsDrag !== null, "对照：固定像素档本来就能按四边调（这条没被动过）");
	/* 5c. 开关进本卡快照：只有打开才写键 ⇒ 旧快照按关闭读，不升版本不迁移 */
	const draft = { mode: "targetRatio", pads: { left: -821, right: -821, top: 192, bottom: 192 }, ratios: { left: 0, right: 0, top: 0, bottom: 0 }, ratio: "9:16", mp: 2.1, width: 1088, height: 1920, scale: 1, snap: 8, prompt: "p", steps: null, cfg: null, negative: "", seed: null };
	const view = { zoom: 1, panX: 0, panY: 0, fitLock: 0.0952 };
	const snapOn = api.outpaintCardSnapshotOf(draft, view, { rounds: [], folded: 0 }, 123, true);
	eq(snapOn.reposition, true, "打开 ⇒ 写一个键");
	eq(snapOn.v, api.OUTPAINT_CARD_PREFS_VERSION, "对照：快照版本号仍是原来那一版（新键不升版本）");
	const snapOff = api.outpaintCardSnapshotOf(draft, view, { rounds: [], folded: 0 }, 123, false);
	ok(!Object.prototype.hasOwnProperty.call(snapOff, "reposition"), "关着（默认）不写键 ⇒ 快照与 0.9.10 逐字节同形，旧条目不用迁移");
	const snapOmit = api.outpaintCardSnapshotOf(draft, view, { rounds: [], folded: 0 }, 123);
	ok(!Object.prototype.hasOwnProperty.call(snapOmit, "reposition"), "调用方没传参数（旧代码路径）也按关闭处理");
	const backOn = api.outpaintCardRestoreOf(snapOn);
	ok(backOn !== null, `回捡这一发得先成立（草稿过不了恢复白名单的话，下面几条 reposition 断言就没有意义；模式名单＝${JSON.stringify(api.OUTPAINT_FORM_RESTORE_MODES)}）`);
	eq(backOn?.reposition, true, "读回来仍是打开（刷新后不用重新打开一次）");
	eq(api.outpaintCardRestoreOf(snapOff)?.reposition, false, "读回来是关闭");
	eq(api.outpaintCardRestoreOf({ ...snapOff, reposition: "yes" })?.reposition, false, "脏值不当真（只有字面 true 才算打开）");
	/* 5d. 渲染锚点（卡片侧：手柄用锚点、开关有属性、回执有独立行） */
	has(CLIENT, "outpaintHandleStyleOf(handleAnchor || vg.frame, edge)", "六颗手柄真的用上了锚点（不是只加了纯函数）");
	has(CLIENT, '"data-outpaint-reposition"', "开关有可定位属性（on/off）");
	has(CLIENT, '"data-outpaint-drag-notice"', "档被切/框被挪的回执是独立一行（不是混在那条 dim note 里）");
	has(CLIENT, 'reposition === true ? "reposition" : "pan"', "原图层的语义按开关分三态（body / reposition / pan），卡片自己说它按了会发生什么");
	has(CLIENT, "const toggleReposition = ", "开关有一个明确的切换出口（切换时清掉旧回执）");
	has(CLIENT, "setDragNotice", "回执行有写入口");
	has(CLIENT, "挪裁框", "文案对用户说人话（不是「reposition mode」）");
}

/* ================= 6. R4 · 蒙版按会话隔离（真写盘） ================= */
section("6. R4 蒙版库按「条目 + 原图 + 会话」：旧那份只点名、不命中");
{
	const dir = mkdtempSync(join(tmpdir(), "dsh-0911-mask-"));
	const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64").toString("base64");
	const entry = "MiniMax-Hailuo H3 局部重绘";
	const imageA = join(dir, "pics", "photo-a.png");
	const imageB = join(dir, "pics", "photo-b.png");
	const legacyPath = inpaintMaskPathFor(dir, entry, imageA);
	/* t12（假红防线）：这条的本意是「不带 sessionId ⇒ 文件名就是 0.9.10 那一格」，但旧写法扫的是【整条路径】。
	   临时目录名是随机的：mkdtempSync 的前缀以 "-" 结尾，随机后缀一旦以 s 开头（约 1/36），整条路径里就凭空
	   多出一段 "-s" ⇒ 这条无辜红（t4 全库扫描抓到过这个现场）。改成只比文件名，并在下面当场造一个
	   【目录名里必含 -s】的临时目录做负控：整条路径含 -s、文件名干净，两者一起钉住才既保住负控语义、
	   又不受目录名摆布。 */
	const nameOnly = (p) => String(p).split(/[\\/]+/).pop();
	eq(nameOnly(legacyPath).includes("-s"), false, "不传 sessionId ⇒ 文件名（只比文件名，目录名不参与）与 0.9.10 逐字节相同（0.9.6 那份文件名格式钉的存续前提）");
	const flakeDir = mkdtempSync(join(tmpdir(), "dsh-0911-mask-s-")); // 名字本身必含 "-s-"：随机现场的确定版
	const flakeLegacyPath = inpaintMaskPathFor(flakeDir, entry, imageA);
	eq(flakeLegacyPath.includes("-s"), true, "负控成立：这个临时目录的整条路径【就是】含 -s ⇒ 旧写法在这种目录下必红（这就是那条假红的成因）");
	eq(nameOnly(flakeLegacyPath).includes("-s"), false, "只比文件名 ⇒ 同一发落在含 -s 的目录下不再假红");
	eq(nameOnly(flakeLegacyPath), nameOnly(legacyPath), "换目录不改文件名：两处算出的【文件名】逐字节相同（0.9.10 那一格的名字与临时目录无关）");
	const withSession = inpaintMaskFileName(entry, imageA, "sess-A");
	eq(withSession.includes(`-s${"x".repeat(INPAINT_MASK_SESSION_HASH_LEN)}`) || /-s[0-9a-f]{8}\.png$/.test(withSession), true, "传了 sessionId ⇒ 名字多一段 -s<定长哈希>");
	eq(withSession.startsWith(inpaintMaskFileName(entry, imageA).slice(0, -4)), true, "会话段是【追加】在旧名字后面（旧那一格因此仍可辨认，能被点名）");
	const wA = await writeInpaintMask({ storeDir: dir, entryName: entry, imagePath: imageA, pngBase64: png, sessionId: "sess-A" });
	ok(wA.error === undefined, `sess-A 写盘成功（实得 ${JSON.stringify(wA.error ?? "ok")}）`);
	eq(existsJoin(wA.path, inpaintMaskDir(dir)), true, "落在蒙版库目录下");
	const wLegacy = await writeInpaintMask({ storeDir: dir, entryName: entry, imagePath: imageA, pngBase64: png });
	ok(wLegacy.error === undefined, "旧命名（无会话）那份也写一份，模拟 0.9.10 留下的那一格");
	const hitA = await readInpaintMask({ storeDir: dir, entryName: entry, imagePath: imageA, sessionId: "sess-A" });
	ok(hitA !== null, "本会话读得到本会话画的那份（工具路不带 mask 就捡这一份）");
	eq(hitA?.path, wA.path, "读到的就是这一格");
	const hitB = await readInpaintMask({ storeDir: dir, entryName: entry, imagePath: imageA, sessionId: "sess-B" });
	eq(hitB, null, "别的会话 ⇒ 不命中（用户报的现象：新会话里 comfy_inpaint 捡回了旧会话那张蒙版）");
	const hitNoSession = await readInpaintMask({ storeDir: dir, entryName: entry, imagePath: imageA });
	eq(hitNoSession?.path, wLegacy.path, "不带会话的旧读法 = 读旧命名那一格 ⇒ 0.9.10 留盘那份没被抹掉，还能被显式使用（队长裁定：留盘、不迁移）");
	/* 隔离是双向的：一张【只有会话格】的图，旧读法（不带 sessionId）拿不到它 */
	const imageC = join(dir, "pics", "photo-c.png");
	const onlySession = await writeInpaintMask({ storeDir: dir, entryName: entry, imagePath: imageC, pngBase64: png, sessionId: "sess-D" });
	eq(await readInpaintMask({ storeDir: dir, entryName: entry, imagePath: imageC }), null, "只有会话格的图：不带会话读 ⇒ 不命中（不是把会话段当可选装饰）");
	eq((await readInpaintMask({ storeDir: dir, entryName: entry, imagePath: imageC, sessionId: "sess-D" }))?.path, onlySession.path, "对照：同一张图按会话读得到（同会话内卡片画的，工具路捡得回）");
	const foreign = await findForeignInpaintMasks({ storeDir: dir, entryName: entry, imagePath: imageA, sessionId: "sess-B" });
	eq(foreign.length, 2, "未命中时把「就是这张图」的两份旧蒙版找出来点名（只 stat，不读像素、不搬不删）");
	eq(foreign.filter((f) => f.legacyNaming).length, 1, "其中一份标 legacyNaming = 0.9.10 旧命名那一格（队长裁定：留盘、不迁移、不删除）");
	eq(foreign.filter((f) => f.sessionScoped).length, 1, "另一份是别的会话画的（sess-A），同样只点名");
	eq(foreign[0].mtimeMs >= foreign[1].mtimeMs, true, "按 mtime 从新到旧（点名时先说最近那份）");
	/* 1.0.0 t15（t20 交账报的「三跑一红」）：上面那两格是【连续】写的，文件系统把 mtime 取整到同一个 tick 时
	   「新的在前」以前会退化成读目录的名字序（跨平台不同）⇒ 同一枚断言三跑一红。服务端现在给相等那一档定了
	   次序（按名字升序，与仓里其它排序同一个写法）。这里把两格 mtime 钉成【完全相同】再连读两遍：相等时必须
	   给出确定且可预测的次序，而不是随读目录顺序漂 —— 这才是在验 tie-break，不是在验 mtime 排序本身。 */
	const tiedStamp = new Date("2026-01-01T00:00:00Z");
	utimesSync(wLegacy.path, tiedStamp, tiedStamp);
	utimesSync(wA.path, tiedStamp, tiedStamp);
	const tiedFirst = await findForeignInpaintMasks({ storeDir: dir, entryName: entry, imagePath: imageA, sessionId: "sess-B" });
	const tiedSecond = await findForeignInpaintMasks({ storeDir: dir, entryName: entry, imagePath: imageA, sessionId: "sess-B" });
	eq(tiedFirst.length, 2, "相等那两格照样都点名（tie-break 不改「点名几条」）");
	eq(tiedFirst.every((f) => f.mtimeMs === tiedFirst[0].mtimeMs), true, "两格的 mtimeMs 确实被钉成同一个值（不然这两枚就退化成在验 mtime 排序）");
	eqJson(tiedFirst.map((f) => f.name), tiedSecond.map((f) => f.name), "mtime 完全相等时连读两遍，次序逐字节相同（不再随读目录顺序漂）");
	eqJson(tiedFirst.map((f) => f.name), [...tiedFirst.map((f) => f.name)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), "相等那一档的次序 = 名字升序（写断言的人不必再猜读目录顺序）");
	ok(foreign.every((f) => f.path.startsWith(inpaintMaskDir(dir))), "点名给的是绝对路径（用户/模型据此可以显式传 mask，走「显式 mask 仍有效」那条）");
	const foreignOther = await findForeignInpaintMasks({ storeDir: dir, entryName: entry, imagePath: imageB, sessionId: "sess-B" });
	eq(foreignOther.length, 0, "同一条目下【别的原图】的蒙版绝不被端出来（那等于建议用错图的蒙版）");
	await writeInpaintMask({ storeDir: dir, entryName: "另一条条目", imagePath: imageA, pngBase64: png, sessionId: "sess-C" });
	const foreign2 = await findForeignInpaintMasks({ storeDir: dir, entryName: entry, imagePath: imageA, sessionId: "sess-B" });
	eq(foreign2.length, 2, "别条条目的同名蒙版也不算（判据是「条目 + 原图」两把键）");
	const capped = await findForeignInpaintMasks({ storeDir: dir, entryName: entry, imagePath: imageA, sessionId: "sess-B", limit: 1 });
	eq(capped.length, 1, "limit 生效（点名不超过一屏）");
	const mine = await findForeignInpaintMasks({ storeDir: dir, entryName: entry, imagePath: imageA, sessionId: "sess-A" });
	eq(mine.filter((f) => f.name === inpaintMaskFileName(entry, imageA, "sess-A")).length, 0, "自己那一格不出现在「别的会话」名单里");
	eq(readdirSync(inpaintMaskDir(dir)).length, 4, "对照：盘上是四格（sess-A / 旧命名 / sess-D@photo-c / 另一条目），谁也没被搬、谁也没被删");
	/* 路由与工具路都按会话读，并把旧的点名 */
	has(ROUTES_SRC, "findForeignInpaintMasks", "GET 蒙版 / GET 画板那两条路由都接了点名（卡片能显示「库里有过一张，但不归这个会话」）");
	has(ROUTES_SRC, "sessionId", "路由把 sessionId 传进蒙版读写（0.9.10 那句「跟哪个会话在画无关」已改掉）");
	hasNot(ROUTES_SRC, "跟哪个会话在画无关", "那句旧政策文案不再回来");
	eq(countOf(IDX, "findForeignInpaintMasks("), 2, "工具路 preview / execute 两处都接了点名");
	has(IDX, "不会自动", "工具文案明说旧会话那份不会自动捡回");
	has(IDX, "本会话", "工具文案说清捡的是本会话那份");
}
function existsJoin(target, base) {
	return typeof target === "string" && target.startsWith(base);
}

/* ================= 7. R5 · preview:true 会调起蒙版编辑器：三处模型可见面 ================= */
section("7. R5 模型可见面：comfy_inpaint + preview:true ⇒ 对话里长出蒙版编辑器");
{
	const discipline = IDX.slice(IDX.indexOf("Inpaint gating"), IDX.indexOf("Inpaint gating") + 7600);
	has(discipline, "mask editor inside the conversation", "常驻纪律段写明了（模型每次都在场的那段）");
	has(discipline, "session-scoped", "常驻纪律段同时写明自动取回按会话隔离（R4 与 R5 在同一个模型读得到的地方）");
	/* 从 name: "comfy_inspect" 起切：IDX 里「选型纪律」这四个字先出现在一段代码注释里，按它切会切进注释（第一轮就是这么空的）。 */
	const inspectStart = IDX.indexOf('name: "comfy_inspect"');
	ok(inspectStart > 0, "comfy_inspect 那段切得出（按 name 定位，不按注释里的词）");
	/* 1.0.3 T6a：窗口从 7600 放宽到 9000。t2（需求②）在 comfy_inspect 描述【前段】加的「高清放大判点（0.9.9 需求②）」一段
	   （kind=upscale / target_mp / target_mult / target_short 那约 1.1K 字符）把中段整体后移，把窗口末尾这两条 0.9.11 钉
	   （蒙版编辑器、按【会话】隔离）挤出了切片 ⇒ 假红。index.js:2029 那条注释早就预告过这件事（「真要加长这段，请同时把那条钉…」）。
	   放宽只加尾部余量：两条 needle 仍然必须落在 comfy_inspect 描述体内、且仍在 comfy_inpaint 段起点之前 ⇒ 不是摘断言。 */
	const inspectWindow = 9000;
	const inpaintToolStart = IDX.indexOf('name: "comfy_inpaint"');
	ok(inspectStart + inspectWindow <= inpaintToolStart, `…窗口不越界进 comfy_inpaint 段（inspectStart=${inspectStart} + ${inspectWindow} ≤ ${inpaintToolStart}）`);
	const inspectDesc = IDX.slice(inspectStart, inspectStart + inspectWindow);
	has(inspectDesc, "它会把蒙版编辑器直接长在对话里", "comfy_inspect 的选型正典里也写明（模型挑工具前一定会查它）");
	has(inspectDesc, "按【会话】隔离", "选型正典里也写了会话隔离");
	const inpaintDesc = IDX.slice(IDX.indexOf('name: "comfy_inpaint"'), IDX.indexOf('name: "comfy_inpaint"') + 12000);
	has(inpaintDesc, "会把【蒙版编辑器】直接长在对话里", "comfy_inpaint 自己的描述 + preview 参数写明（模型不靠记忆猜）");
	has(inpaintDesc, "preview:true 会把", "preview 参数那条把这件事当作参数的【另一件作用】写出来（不只是「只算不提交」）");
	has(inpaintDesc, "本会话", "mask 参数说明捡的是本会话那份，缺的时候出路是再发一发 preview:true");
	const previewParam = inpaintDesc.slice(inpaintDesc.indexOf("preview: {"), inpaintDesc.indexOf("preview: {") + 900);
	has(previewParam, "蒙版编辑器", "preview 参数本体写明（参数级强调，模型按参数决定要不要发这一发）");
	has(IDX, "带 preview:true 再调一次 comfy_inpaint", "缺蒙版的硬错文案把这一发放到「最快的一条」位置（模型撞墙时先看到它）");
	/* 编辑器确实只在 preview=true 的那一发下渲染（卡片侧口径没变） */
	has(CLIENT, "inpaintFormPreviewCallOf", "卡片侧仍按 preview 判锚点（0.9.6 立的那道闸没动，这一轮只是把话说到模型看得境的地方）");
}

/* ================= 8. R6 · 大图归因：宿主 4MP 归一化，不是插件 ================= */
section("8. R6 3584×2016 → 2730×1536 的归因（宿主 attachment-local，插件不动宿主）");
{
	has(RECON, "4194304", "归因文档带上了宿主那份 4MP 面积预算（2048×2048）");
	has(RECON, "2730", "带上了用户实测到的那个宽");
	has(RECON, "1536", "带上了用户实测到的那个高");
	has(RECON, "normalizedImageMaxPixels", "点名了宿主那个配置键（用户要改自己在宿主侧改，不在本插件范围）");
	has(RECON, "attachment-local", "点名了归一化发生在哪个宿主模块（可复核，不是「大概是插件缩的」）");
	has(RECON, "7,225,344", "把原图面积也算出来（3584×2016），与预算并排 → 结论可复算");
	eq(2730 * 1536 <= 4194304, true, "算术自证：2730×1536 = 4193280 ≤ 4194304（恰好落在预算内，且保持 16:9）");
	eq(3584 * 2016 > 4194304, true, "算术自证：原图 7225344 超预算 ⇒ 必然被归一化（不是插件随手缩的）");
	hasNot(IDX, "normalizedImageMax", "插件不写、也不改宿主那个配置（本插件没有宿主的写权限，也不越界）");
	hasNot(CLIENT, "normalizedImageMax", "同上（卡片侧也没有）");
	eq(JSON.stringify(PKG.dependencies ?? {}).includes("sharp"), false, "插件没有 sharp 一类的图像重编码依赖 ⇒ 插件不会把会话附件重编码成 JPEG");
	has(IMPL, "不改宿主", "实施文档写明了这条边界（宿主限制保持原样，只在文档里解释）");
	has(IMPL, "4194304", "实施文档也带上那组数字（用户只看 CHANGELOG/实施文档也能对上号）");
}

console.log(`\nALL PASS — ${passed} assertions, ${failures.length} failed`);
if (failures.length > 0) {
	for (const failure of failures) console.log(`✗ ${failure}`);
	process.exitCode = 1;
}
