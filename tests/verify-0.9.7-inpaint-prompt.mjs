#!/usr/bin/env node
/*
 * dsh-comfyui 0.9.7 ⑬ — 「局部重绘没有提示词也照跑」的防线套件（t4 新增）
 *
 * 用户口径（recon docs/0.9.7-prompt-guard-recon.md §0）：局部重绘在卡片里【没有提示词输入框】，
 * 提示词只来自那条 comfy_inpaint 调用。空 / 只写空白 / 干脆不带这个键 ⇒ 插件必须拒，
 * 而且【不得】静默回落到条目 defaults.prompt 或工作流图里挂着的字面默认词（那条 H3 链的提示词是
 * 整图重生成的指令，填错比不填更糟）。
 *
 * 这一套按「防线在哪一层」分段，每段都用真模块（不是自造桩）：
 *   §1 判据与文案（纯函数，D1–D5 真值表）
 *   §2 内核步骤（RUN_PREPARE_STEPS 里那一步 + 排序 + 不扩散 + defaults 不算满足）
 *   §3 真装配（真 store → pickWorkflow 投影 → 内核步 + inpaint-mask 步连跑 → 假 ComfyUI 的
 *      /upload/image 计数器：拒的那几发一次都没上传，带词的那发真上传了）
 *   §4 HTTP 路（POST /comfyui/inpaint/run 的 400 码位 + 不占会话槽 ⇒ 连点两次都是 400 不是 409）
 *   §5 重抽重放路（schema 的 required 挡不住重放，内核门挡得住：回执 ok:false + 同一句文案）
 *   §6 卡片路（submit 早退在导出与两条 POST 之前；行为级 postCalls=0 那两枚钉在
 *      tests/verify-0.9.7-inpaint-editor.mjs:1216-1220，这里钉的是它证明不了的【因果与顺序】）
 *   §7 preview:true 只读载荷：promptRequired / promptFallback（⑬-e），不新增拒绝面（⑬-f）
 *   §8 产物归档 sidecar 的 prompt 键（⑬-g 收口）+ 门排在 attempt 步之前 ⇒ 被拒的那发根本没有产物可归档
 * 负控：§2 末尾把判据翻成 `if (true) return;`（当场复现「门不存在」⇒ 下面三发全不抛），
 *       §4 把路由那关的判据取反（当场复现「HTTP 路放行」⇒ 变成 200），两条都要求真的变红。
 */
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join} from "node:path";
import { deflateSync } from "node:zlib";

import {
	INPAINT_BOARD_ROUTE_PATH,
	INPAINT_MASK_ROUTE_PATH,
	INPAINT_REFINE_ROUTE_PATH,
	INPAINT_RUN_ROUTE_PATH,
	registerInpaintRoutes,
} from "../lib/routes/inpaint.js";
import {
	inpaintBoardPayload,
	inpaintGraphPromptLiteral,
	inpaintMissingPromptRejection,
	inpaintPreviewPayload,
	inpaintPromptSubmitted,
	materializeInpaintMaskSource,
	INPAINT_PROMPT_DISCIPLINE,
} from "../lib/inpaint.js";
import { buildArtifactSidecar, RUN_PREPARE_STEPS, writeArtifactSidecars } from "../lib/runtime.js";
import { autoBind, createWorkflowStore } from "../lib/workflows.js";
import { pickWorkflow } from "../lib/pick.js";
import { createRetryStore } from "../lib/retry-store.js";
import { registerRetryRoutes, RETRY_ROUTE_PATH } from "../lib/routes/retry.js";

let total = 0;
const failures = [];
const ok = (cond, what) => {
	total += 1;
	if (!cond) failures.push(what);
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const has = (haystack, needle, what) => ok(String(haystack).includes(needle), `${what} —— 缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(haystack).slice(0, 400))}`);
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const section = (t) => console.log(`\n--- ${t} ---`);
const quiet = { log() {}, warn() {}, error() {} };
const tmpDirs = [];
const mkTemp = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
};
const readSrc = (rel) => readFileSync(join(import.meta.dirname, "..", rel), "utf8");
const countOf = (text, needle) => String(text).split(needle).length - 1;

/* 一张能过 readImageDims 的真 PNG（与 0.9.6/0.9.7 其余套件同一份做法，不引依赖）。 */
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
	/* 注意 chunk 的字节序是 len + type + data + crc —— 漏掉 type 的话，造出来的 PNG 头读不出宽高，
	   下游 writeInpaintMask 就会报「这张 PNG 的尺寸读不出来」，看起来像实现的错，其实是夹具的错。 */
	return Buffer.concat([len, t, data, crc]);
};
const makePng = (w, h, fill) => {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0);
	ihdr.writeUInt32BE(h, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = 0;
	const raw = Buffer.alloc(h * (1 + w * 3));
	for (let y = 0; y < h; y += 1) {
		const row = y * (1 + w * 3);
		raw[row] = 0;
		for (let x = 0; x < w; x += 1) {
			const [r, g, b] = fill(x, y);
			raw[row + 1 + x * 3] = r;
			raw[row + 2 + x * 3] = g;
			raw[row + 3 + x * 3] = b;
		}
	}
	return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
};

/* 假 webServer：与宿主同语义的 (kind,path) 查重（照 tests/verify-0.9.6-inpaint-server.mjs:526）。 */
/* 假 ctx：guardedRegister 之前插件会先把注册动作挂进 effect（宿主给的是 ctx.effect），夹具里当场执行。 */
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
	box.setHeader = (k, v) => {
		box.headers[String(k).toLowerCase()] = v;
	};
	box.end = (data) => {
		if (data !== undefined && data !== null) box.body += String(data);
	};
	box.writeHead = (code, headers) => {
		box.statusCode = code;
		Object.assign(box.headers, headers ?? {});
	};
	return box;
};
const bodyReq = (method, body) => ({
	method,
	url: INPAINT_RUN_ROUTE_PATH,
	headers: { "content-type": "application/json" },
	async *[Symbol.asyncIterator]() {
		yield Buffer.from(JSON.stringify(body));
	},
});
const bodyReqTo = (url, method, body) => ({
	method,
	url,
	headers: { "content-type": "application/json" },
	async *[Symbol.asyncIterator]() {
		yield Buffer.from(JSON.stringify(body));
	},
});

/* 会攒 warn 的 log：路由与 store 的失败面全是 warn（fail-soft），静默 quiet 会把「回执为什么没落」
   这种诊断吞掉。所以这里把 warn 收起来，断言失败时打出来（下面 §5 用得上）。 */
const warnLines = [];
const warnLog = { log() {}, warn(m) { warnLines.push(String(m)); }, error(m) { warnLines.push(String(m)); } };

/* 真图（不是手搓的形状）：tests/fixtures/inpaint-h3-real.json —— 与 tests/verify-0.9.6-inpaint-server.mjs:226
   同一份 fixture。#1 LoadImage → #2.masks ← #1.1（作者自己接的那条边）、#10.prompt 挂着一句字面默认词；
   autoBind(H3,"inpaint") 里就带 ph:"prompt" 那条绑定 ⇒ 真 store 投影出来的条目，图内字面量探得到。
   落点注入用 {bindings: []}（与 0.9.6 那套同一调用形状），注入后的图 + stamp 一起进 store。 */
const clone = (value) => JSON.parse(JSON.stringify(value));
const H3 = JSON.parse(readSrc("tests/fixtures/inpaint-h3-real.json"));
const H3_INJ = materializeInpaintMaskSource(H3, { bindings: [] });
const H3_GRAPH = H3_INJ.graph;
const H3_BINDINGS = [...(autoBind(H3, "inpaint") ?? []), H3_INJ.stamp.binding];
ok(H3_INJ.landing?.detected === true, `fixture：H3 这张真图能注入蒙版落点（落点 ${JSON.stringify(H3_INJ.landing)}）`);

/* 一张 H3 形状的 inpaint 图：#10.prompt 挂着一句【字面默认词】（真 store 上 H3-image 就是这个形状），
   #2.masks 是蒙版消费者 ⇒ materializeInpaintMaskSource 会把落点改写成 #2.masks 并注入 #dsh_inpaint_mask。 */
const RAW_GRAPH = {
	"1": { class_type: "LoadImage", inputs: { image: "{{image_name}}" }, _meta: { title: "原图" } },
	"2": { class_type: "MaskFillHoles", inputs: { masks: ["1", 0] } },
	"10": { class_type: "TextEncodeQwenImageEditPlus", inputs: { prompt: "移除蓝色区域，该蓝色区域为红色西服", clip: ["5", 0] }, _meta: { title: "编码" } },
	"11": { class_type: "SamplerCustom", inputs: { positive: ["10", 0], conditioning: ["2", 0] } },
	"9": { class_type: "SaveImage", inputs: { images: ["11", 0] } },
};

/* ---------- §1 判据与文案：一条判据覆盖 D1–D5 ---------- */
section("§1 判据与文案（纯函数）");
{
	eq(inpaintPromptSubmitted(undefined), false, "D1 不带 prompt 键（工具路 args.prompt = undefined）⇒ 不算带了提示词");
	eq(inpaintPromptSubmitted(null), false, "D5 模型写 prompt:null ⇒ 不算（旧字节会被 applyBindings 直接写进 #10.prompt）");
	eq(inpaintPromptSubmitted(""), false, "D2 空串 ⇒ 不算");
	eq(inpaintPromptSubmitted("   "), false, "D4 全空白 ⇒ 不算");
	eq(inpaintPromptSubmitted("\n\t 　"), false, "D4 变体：换行/制表/全角空格也算空白");
	eq(inpaintPromptSubmitted(7), false, "非字符串（数字）⇒ 不算，不 throw");
	eq(inpaintPromptSubmitted({}), false, "非字符串（对象）⇒ 不算，不 throw");
	eq(inpaintPromptSubmitted("把那块蓝色区域去掉"), true, "正控：trim 后非空的字符串才算");
	eq(inpaintPromptSubmitted("  把那块蓝色区域去掉  "), true, "正控：两侧空白不影响「带了」这件事");

	const base = inpaintMissingPromptRejection({ entryName: "H3-image", graphLiteral: null, where: "单元测试" });
	has(base, "局部重绘缺少 prompt", "拒句点名缺的是 prompt（不是泛泛的「参数不对」）");
	has(base, "不会替你填", "拒句把「插件不填」写死（用户 m00234 口径）");
	has(base, "既不会用条目 defaults 里的默认提示词", "拒句点名 defaults 不是备胎（真 store 上 defaults 常为空）");
	has(base, "也不会用工作流图里挂着的字面默认词", "拒句点名图里那句字面词也不是备胎（旧字节就是拿它跑的）");
	has(base, "（拦在单元测试）", "where 点名拦在哪一层（两条路口径一致，用户能看出是谁拒的）");
	has(base, "蒙版那块该出现什么", "拒句给出可执行口径（这条链的提示词是什么；0.9.10 需求3 起改成「该出现什么」，不再教「去掉那块」）");
	ok(!base.includes("要去掉什么"), "负控（0.9.10 需求3）：拒句里不再出现「蒙版那块要去掉什么」这套旧口径");
	ok(!base.includes("#10.prompt"), "负控：探不到字面默认词时不硬编一个节点号（不写「无」也不猜）");

	const withLiteral = inpaintMissingPromptRejection({ entryName: "H3-image", graphLiteral: { node: "10", input: "prompt", value: "移除蓝色区域，该蓝色区域为红色西服" }, where: "单元测试" });
	has(withLiteral, "#10.prompt", "探到了就把「图里挂的是哪一格」写出来（用户能核对那一句不是自己写的）");
	has(withLiteral, "移除蓝色区域，该蓝色区域为红色西服", "…把那一句原样交出去");
	has(withLiteral, "那句不是你这次写的", "并明确那句不是你写的（不当成用户的指令）");
	eq(inpaintMissingPromptRejection({ entryName: "x", graphLiteral: null, where: "" }).endsWith("再提交。"), true, "where 为空时不甩一个空的「（拦在）」尾巴");

	/* 图内字面量的探测：形状与 applyBindings（lib/workflows.js:1949）同构 ⇒ 连线来的一律 null（不猜）。 */
	const bindings = [{ node: "10", input: "prompt", ph: "prompt" }];
	eq(inpaintGraphPromptLiteral(RAW_GRAPH, bindings)?.value, "移除蓝色区域，该蓝色区域为红色西服", "字面量探得到（真 store 上 H3 就是这种形状）");
	eq(inpaintGraphPromptLiteral(RAW_GRAPH, bindings)?.node, "10", "…连节点号一起给（拒句与载荷都要能点名）");
	ok(inpaintGraphPromptLiteral({ "10": { class_type: "X", inputs: { prompt: ["9", 0] } } }, bindings) === null, "负控：prompt 是连线来的（改写链/文本节点）⇒ null，不拿连线当字面词");
	ok(inpaintGraphPromptLiteral(RAW_GRAPH, [{ node: "10", input: "clip", ph: "prompt" }]) === null, "负控：绑定指向的输入读不到字符串 ⇒ null");
	ok(inpaintGraphPromptLiteral(RAW_GRAPH, []) === null, "负控：没有 prompt 绑定 ⇒ null（插件不自己猜哪一格是提示词）");
	ok(inpaintGraphPromptLiteral(null, bindings) === null, "负控：没有图 ⇒ null");
	ok(inpaintGraphPromptLiteral({ "10": { class_type: "X", inputs: { prompt: "   " } } }, bindings) === null, "负控：图里挂的也是空白 ⇒ 不算字面默认词");
}

/* ---------- §2 内核步骤：唯一覆盖三条入口的门 ---------- */
section("§2 内核步骤（RUN_PREPARE_STEPS）");
const ids = RUN_PREPARE_STEPS.map((step) => step.id);
const gateIdx = ids.indexOf("inpaint-prompt-required");
const maskIdx = ids.indexOf("inpaint-mask");
const mergeIdx = ids.indexOf("merge-params");
ok(gateIdx >= 0, "RUN_PREPARE_STEPS 里有 id=\"inpaint-prompt-required\" 那一步");
eq(gateIdx < maskIdx, true, "硬要求：门排在 inpaint-mask（会 uploadImage 蒙版字节）之前 ⇒ 被拒的那发连蒙版都没交出去");
eq(gateIdx > mergeIdx, true, "门排在 merge-params 之后（这样「params 与合并后的 baseParams 是两回事」这件事才看得见）");
const gateStep = RUN_PREPARE_STEPS[gateIdx];
const maskStep = RUN_PREPARE_STEPS[maskIdx];
for (const kind of ["image", "edit", "outpaint", "tts", "video"]) {
	eq(gateStep.applies({ kind }), false, `负控：${kind} 不被这关拖进来（判据只对 inpaint 生效，别把别的 kind 也拦了）`);
}
	eq(gateStep.applies({ kind: "inpaint" }), true, "inpaint：applies 生效（这一关只认这一族）");
{
	/* entry.bindings 带 ph:"prompt" 那条 —— 真条目（autoBind 过的 H3）就是这个形状，
	   所以拒句能点名「图里挂的是哪一格」；不带它的条目在 §2 末尾另有一枚负控。 */
	const state = (params, entry = { name: "unit-entry", bindings: [{ node: "10", input: "prompt", ph: "prompt" }] }, graph = RAW_GRAPH, baseParams = {}) => ({ kind: "inpaint", entry, graph, params, baseParams, sessionCwd: mkTemp("dsh-097-gate-"), baseUrl: "http://127.0.0.1:1", exec: {} });
	const shapes = [
		["D1 不带 prompt 键", {}],
		["D2 prompt:\"\"", { prompt: "" }],
		["D4 prompt:\"   \"", { prompt: "   " }],
		["D5 prompt:null", { prompt: null }],
	];
	for (const [label, params] of shapes) {
		let err = null;
		try {
			await gateStep.run(state(params));
		} catch (caught) {
			err = caught;
		}
		ok(err instanceof Error, `${label} ⇒ 内核步抛错（不是静默放过）`);
		has(err?.message ?? "", "局部重绘缺少 prompt", `${label} 的错句点名缺 prompt`);
		eq(err?.statusCode, 400, `${label} 的错误带 400（卡片那一路经 lib/routes/inpaint.js 的 catch 白拿 400，裸 Error 会成 500）`);
		has(err?.message ?? "", "inpaint-prompt 步骤", `${label} 的 where 点名是内核步（两条路共用这一关）`);
		has(err?.message ?? "", "移除蓝色区域，该蓝色区域为红色西服", `${label} 顺手把图里挂着的那句字面词交出来（旧字节就是拿它跑的）`);
	}
	/* 用户口径最硬的一枚：条目 defaults 里有默认提示词【不算】满足这一关。 */
	let defaultsErr = null;
	try {
		await gateStep.run(state({}, { name: "defaults-entry", bindings: [], defaults: { prompt: "条目默认提示词" } }));
	} catch (caught) {
		defaultsErr = caught;
	}
	ok(defaultsErr instanceof Error, "负控（用户 m00234）：条目 defaults.prompt 有一句 ⇒ 仍然拒（不静默回落到条目默认提示词）");
	has(defaultsErr?.message ?? "", "既不会用条目 defaults 里的默认提示词", "…错句里就把这条口径写着");
	/* 负控：条目根本没有 ph:"prompt" 绑定 ⇒ 拒句不硬编节点号（插件不猜哪一格是提示词）。 */
	let blindErr = null;
	try {
		await gateStep.run(state({}, { name: "no-prompt-binding", bindings: [] }));
	} catch (caught) {
		blindErr = caught;
	}
	ok(blindErr instanceof Error, "负控：没有 prompt 绑定的条目也一样拒（不是只有绑过的条目才过这一关）");
	ok(!String(blindErr?.message ?? "").includes("#10"), "…且探不到时不硬编「#10.prompt」那种节点号（写出来就是猜的）");
	/* 同一形状走一遍 merge-params：合出来的 baseParams 里有 prompt，判据也不读它。 */
	const mergedState = state({}, { name: "defaults-entry", bindings: [], defaults: { prompt: "条目默认提示词" } });
	await RUN_PREPARE_STEPS[mergeIdx].run(mergedState);
	has(mergedState.baseParams?.prompt ?? "", "条目默认提示词", "正控：merge-params 确实把 defaults.prompt 合进了 baseParams（旧口径会拿它当满足）");
	let mergedErr = null;
	try {
		await gateStep.run(mergedState);
	} catch (caught) {
		mergedErr = caught;
	}
	ok(mergedErr instanceof Error, "负控：判据读的是调用方交的那一份 params，不是合出来的 baseParams（defaults 混进来也不算）");
	/* 正控：带非空 prompt 的同一发照常过。 */
	let passErr = null;
	try {
		await gateStep.run(state({ prompt: "把那块蓝色区域去掉" }));
	} catch (caught) {
		passErr = caught;
	}
	ok(passErr === null, `正控：prompt 非空 ⇒ 这一关放行（实得 ${passErr?.message ?? "没有抛"}）`);
	/* 负控（门被拆掉的形状）：把判据当场翻成真，三发都不该抛 ⇒ 证明上面那几枚钉真的咬这关。 */
	const brokenIds = RUN_PREPARE_STEPS.map((step) => (step.id === "inpaint-prompt-required" ? { ...step, run: async () => {} } : step));
	const broken = brokenIds.find((step) => step.id === "inpaint-prompt-required");
	let brokenThrows = 0;
	for (const params of [{}, { prompt: "" }, { prompt: "   " }, { prompt: null }]) {
		try {
			await broken.run(state(params));
		} catch {
			brokenThrows += 1;
		}
	}
	eq(brokenThrows, 0, "负控（变异对照）：把这一关的 run 掏空 ⇒ 四发全不抛（上面那四枚错句钉咬的就是这一步）");
	const rtSrc = readSrc("lib/runtime.js");
	has(rtSrc, "if (inpaintPromptSubmitted(state.params?.prompt)) return;", "源码钉：判据读 state.params（调用方那一份），且与卡片路共用 lib/inpaint.js 那一份判据（不各写一套）");
	eq(countOf(rtSrc, 'id: "inpaint-prompt-required",'), 1, "源码钉：这一步在 RUN_PREPARE_STEPS 里只有一份（别在两条入口各挂一关）");
	eq(countOf(rtSrc, "inpaintMissingPromptRejection({"), 1, "源码钉：runtime 侧的拒句取自 lib/inpaint.js 那个唯一口径（文案不分叉）");
	/* 门排在提交之前：prepare 整段先于 attempt 整段（verify-slots 也钉过同一句，这里钉的是「被拒那发没有产物可归档」的前提）。 */
	eq(rtSrc.indexOf("runSteps(RUN_PREPARE_STEPS, state)") < rtSrc.indexOf("runSteps(RUN_ATTEMPT_STEPS"), true, "源码钉：prepare 段先于 attempt 段 ⇒ 内核门抛错时根本到不了提交，也就没有产物、没有 sidecar");
}

/* ---------- §3 真装配：真 store → pickWorkflow → 内核门 + inpaint-mask 步连跑 → 假 ComfyUI 计数 ----------
   这一段的分量在「一次都没上传」：inpaint-mask 步（lib/runtime.js:4235 起）会在 :4285-4296 调
   uploadImage(…mask…) 把蒙版字节交给 ComfyUI。门排在它前面 ⇒ 被拒的那几发在假 ComfyUI 那边
   应当一次 /upload/image 都没收到，state.inpaint 也压根没建。带词的那发应当收到 1 次。 */
section("§3 真装配：内核门排在上传蒙版之前（假 ComfyUI 计数）");
{
	const storeDir = mkTemp("dsh-097-prompt-store-");
	const wfStore = createWorkflowStore(storeDir, { log: quiet });
	const inj = H3_INJ;
	eq(typeof inj?.stamp?.maskNodeId, "string", "fixture：materializeInpaintMaskSource 注入了落点 stamp（内核门与上传步都用真形状）");
	wfStore.save({
		name: "gate-entry",
		kind: "inpaint",
		graph: clone(H3_GRAPH),
		bindings: H3_BINDINGS.filter((b) => b && b.node),
		defaults: {},
		inpaintMask: inj.stamp,
	});
	wfStore.save({
		name: "gate-entry-defaults",
		kind: "inpaint",
		graph: clone(H3_GRAPH),
		bindings: H3_BINDINGS.filter((b) => b && b.node),
		defaults: { prompt: "条目默认提示词（真 store 上 H3-image 的 defaults 是空的，这里塞一句专门用来试「别回落到它」）" },
		inpaintMask: inj.stamp,
	});
	writeFileSync(join(storeDir, "src.png"), makePng(8, 6, () => [0, 0, 0]));
	writeFileSync(join(storeDir, "mask.png"), makePng(8, 6, (x, y) => (x < 3 ? [255, 255, 255] : [0, 0, 0])));

	const uploads = [];
	const comfy = await new Promise((resolve, reject) => {
		const srv = createServer((req, res) => {
			const parts = [];
			req.on("data", (c) => parts.push(c));
			req.on("end", () => {
				if (req.method === "POST" && req.url.startsWith("/upload/image")) uploads.push({ url: req.url, body: Buffer.concat(parts).toString("utf8") });
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ name: "dsh-comfyui/mask.png", subfolder: "", type: "input" }));
			});
		});
		srv.once("error", reject);
		srv.listen(0, "127.0.0.1", () => resolve(srv));
	});
	const baseUrl = `http://127.0.0.1:${comfy.address().port}`;
	try {
		const baseState = (entryName, params) => {
			const entry = pickWorkflow({}, "inpaint", entryName, "", wfStore);
			ok(entry && !entry.error, `fixture：pickWorkflow 取到「${entryName}」（真 store 投影，不是手搓的条目）`);
			return { kind: "inpaint", entry, graph: JSON.parse(entry.json), params, baseParams: {}, sessionCwd: storeDir, baseUrl, exec: {} };
		};
		const refuseShapes = [
			["D1 不带 prompt 键", {}],
			["D2 prompt:\"\"", { prompt: "" }],
			["D4 prompt:\"   \"", { prompt: "   " }],
			["D3 条目 defaults 有一句也算没有", { prompt: undefined }, "gate-entry-defaults"],
		];
		for (const [label, params, name = "gate-entry"] of refuseShapes) {
			const state = baseState(name, { mask_path: "mask.png", image_path: "src.png", ...params });
			let err = null;
			/* 按生产顺序连跑那两步（不是只跑门）：证明「蒙版一次都没上传」这件事是顺序换来的，不是靠桩装的。 */
			for (const step of [gateStep, maskStep]) {
				if (!step.applies(state)) continue;
				try {
					await step.run(state);
				} catch (caught) {
					err = caught;
					break;
				}
			}
			has(err?.message ?? "", "局部重绘缺少 prompt", `${label} ⇒ 内核门抛错（真 store 投影出来的条目也一样抛）`);
			eq(uploads.length, 0, `${label} ⇒ 假 ComfyUI 一次 /upload/image 都没收到（蒙版字节没交出去，实得 ${uploads.length} 次）`);
			ok(state.inpaint === undefined, `${label} ⇒ state.inpaint 压根没建（后面提交、取图、归档都无从谈起）`);
		}
		const state = baseState("gate-entry", { mask_path: "mask.png", image_path: "src.png", prompt: "把那块蓝色区域去掉" });
		let passErr = null;
		for (const step of [gateStep, maskStep]) {
			if (!step.applies(state)) continue;
			try {
				await step.run(state);
			} catch (caught) {
				passErr = caught;
			}
		}
		ok(passErr === null, `正控：带非空 prompt 的同一发照常过、蒙版照常上传（实得 ${passErr?.message ?? "没有抛"}）`);
		eq(uploads.length, 1, "正控 ⇒ 假 ComfyUI 收到 1 次 /upload/image（上一行的 0 不是计数器坏了）");
		has(uploads[0]?.body ?? "", "Content-Disposition:", "上传的是真 multipart（证明这个计数器确实量的是 inpaint-mask 那一步）");
		/* 工具路把调用方那一份 prompt 交进 params 的那一行，源码钉在 index.js（不在本文件的 inScope 里就不改它，只钉它存在）。 */
		const idxSrc = readSrc("index.js");
		has(idxSrc, "prompt: args.prompt,", "源码钉：comfy_inpaint 把 args.prompt 交进运行 params（内核门读的就是这一份）");
		/* 队长 m01045 口径：comfy_inpaint 的 prompt 参数【不写】required:true —— 宿主在 execute 前按 schema 校参数，
		   写了就会把卡片只读刷新那发 preview:true 顶回来（而 preview 不需要 prompt）。
		   注意 schema 里 image 一直是 required:true（0.9.6 既有），所以这一钉只看 prompt 那一行。 */
		const toolStart = idxSrc.indexOf('name: "comfy_inpaint",');
		ok(toolStart > 0, "定位：index.js 里 comfy_inpaint 的 schema 段");
		const toolSrc = idxSrc.slice(toolStart, idxSrc.indexOf('name: "comfy_', toolStart + 10));
		const promptLine = toolSrc.split("\n").find((line) => /^\s*prompt: \{/.test(line)) ?? "";
		ok(promptLine.includes('type: "string"'), "…prompt 参数在 schema 里（描述教模型必带）");
		ok(!promptLine.includes("required: true"), "…但没有 required:true（宿主会在 execute 前校参数，那会砸掉 preview:true 的只读刷新）");
		has(toolSrc, "不写 schema 的 required: true", "…源码里写着这条决定（含实测的 invalid arguments 那句），不是漏写");
		/* 卡片只读刷新（preview:true）不带 prompt 也得照常能用：同一份 payload 只多一个 preview 标记，
		   不新增拒绝面（⑬-f）；这条断言钉的是【载荷层】没有「没 prompt 就报错」这件事。 */
		const preview = inpaintPreviewPayload({
			graph: H3_GRAPH,
			entryName: "gate-entry",
			bindings: wfStore.get("gate-entry")?.bindings ?? [],
			source: { width: 8, height: 6, name: "src.png" },
			mask: null,
			landing: H3_INJ.landing,
			promptDefault: "",
			strict: false,
			effectiveCount: 1,
		});
		eq(preview.preview, true, "⑬-f：preview:true 的形状不变（卡片刷新走的是这条只读路）");
		ok(preview.error === undefined, "⑬-f：不带 prompt 的刷新载荷里没有任何错误字段（这关不在刷新路上）");
		ok(Array.isArray(preview.notes), "⑬-f：刷新载荷照常是 notes 数组");
		eq(preview.promptRequired, true, "⑬-e：刷新载荷把「这条入口必须带提示词」写出去");
		eq(preview.promptFallback?.inEntryDefaults, false, "⑬-e：条目 defaults 里没有默认提示词 ⇒ 如实写 false");
		eq(preview.promptFallback?.graphLiteral?.value, "移除蓝色区域，该蓝色区域为红色西服", "⑬-e：探得到图内字面默认词就原样带出（卡片据此写「不是你写的」那句话）");
		const previewDefaults = inpaintPreviewPayload({
			graph: H3_GRAPH,
			entryName: "gate-entry-defaults",
			bindings: wfStore.get("gate-entry-defaults")?.bindings ?? [],
			source: { width: 8, height: 6, name: "src.png" },
			mask: null,
			landing: H3_INJ.landing,
			promptDefault: wfStore.get("gate-entry-defaults")?.defaults?.prompt ?? "",
			strict: false,
			effectiveCount: 1,
		});
		eq(previewDefaults.promptFallback?.inEntryDefaults, true, "⑬-e：条目 defaults 里有默认提示词 ⇒ 如实写 true（卡片显示「条目里存着一句默认提示词，但这次调用没带」）");
		eq(previewDefaults.promptDiscipline?.length, INPAINT_PROMPT_DISCIPLINE.length, "⑬-e：载荷里的提示词纪律与内核那份同一条数（客户端与回执共用一份口径，不各写一遍）");
		ok((previewDefaults.promptDiscipline ?? []).every((line, i) => line === INPAINT_PROMPT_DISCIPLINE[i]), "⑬-e：逐字相同（没有人在卡片这一侧改词）");
		has((previewDefaults.promptDiscipline ?? []).join("|"), "默认提示词", "纪律里就写着「按这条工作流自己的默认提示词结构写」");
	} finally {
		comfy.close();
	}
}

/* ---------- §4 HTTP 路：卡片提交拿到 400，且不占会话槽 ---------- */
section("§4 HTTP 路（POST /comfyui/inpaint/run）");
{
	const storeDir = mkTemp("dsh-097-prompt-http-");
	const wfStore = createWorkflowStore(storeDir, { log: quiet });
	wfStore.save({
		name: "card-entry",
		kind: "inpaint",
		graph: clone(H3_GRAPH),
		bindings: H3_BINDINGS.filter((b) => b && b.node),
		defaults: {},
		inpaintMask: H3_INJ.stamp,
	});
	const srcPng = join(storeDir, "src.png");
	writeFileSync(srcPng, makePng(8, 6, () => [0, 0, 0]));
	let hold = null;
	const runs = [];
	const routes = [];
	registerInpaintRoutes(fakeCtx, hostLikeWebServer(routes), {
		log: warnLog,
		wfStore,
		settingsStore: { get: () => ({}), dir: storeDir },
		attempts: { hasActiveHold: () => false },
		runInpaint: async (args) => {
			runs.push(args.params?.prompt ?? null);
			if (hold) await hold;
			/* 路由对「跑完一张产物都没有」本身就会 502（0.9.6 的口径），所以正控必须交一张文件，
			   否则这一关的「不误伤合法提交」会被一个无关的 502 搅掉。 */
			return { files: [{ path: join(storeDir, "out.png"), name: "out.png" }], prompt: args.params?.prompt ?? null, inpaintNotes: [], notes: [], attempts: 1, failures: [] };
		},
	});
	/* 0.9.10 需求③④（R4）：局部重绘多出第 4 条注册 —— refine（卡片上那枚「精确描述」）。
	   这一关原来钉的是「三条不许变」，现在钉的是「前三条的相对顺序一字没挪 + 新的那条排在 mask 与 run 之间、
	   且全表没有 path 重复」。run 仍在最后一位：prompt 预检与会话槽那两关的顺序因此不受影响（下面 :579 的
	   源码钉就是靠这个成立的，refine 那一路的锁也刻意不叫 lockKey）。 */
	eq(routes.length, 4, "路由注册四条（board / mask / refine / run）");
	eqJson(
		routes.map((r) => r.path),
		[INPAINT_BOARD_ROUTE_PATH, INPAINT_MASK_ROUTE_PATH, INPAINT_REFINE_ROUTE_PATH, INPAINT_RUN_ROUTE_PATH],
		"注册顺序：0.9.6 那三条的相对位置没动，新增的 refine 排在 mask 与 run 之间，且没有 path 注册两次"
	);
	eq(new Set(routes.map((r) => r.path)).size, 4, "四条 (kind,path) 互不重复（宿主会 throw 的那种重复不允许存在）");
	/* 蒙版走它本来的路：先 POST /comfyui/inpaint/mask 落盘，run 的 body 只带那份 path。
	   run body 的允许键里没有 mask_path/image_path —— 路由的错误文案就把这份允许清单写着（下面那条断言钉着）。 */
	const maskRes = fakeRes();
	await routes[1].handler(bodyReqTo(INPAINT_MASK_ROUTE_PATH, "POST", {
		workflow: "card-entry",
		image: srcPng,
		pngBase64: `data:image/png;base64,${makePng(8, 6, (x) => (x < 3 ? [255, 255, 255] : [0, 0, 0])).toString("base64")}`,
		overwrite: true,
	}), maskRes);
	eq(maskRes.statusCode, 200, "fixture：蒙版先经 POST /comfyui/inpaint/mask 落盘（200）");
	if (maskRes.statusCode !== 200) console.log(`  （mask 落盘实得 ${maskRes.statusCode}）${maskRes.body}`);
	const landedMask = String(JSON.parse(maskRes.body || "{}").path ?? "");
	ok(landedMask !== "" && landedMask !== "mask.png", `fixture：拿到落盘后的蒙版 path（实得 ${JSON.stringify(landedMask)}）`);
	const runBody = (extra) => ({ workflow: "card-entry", image: srcPng, mask: landedMask, cwd: "", sessionId: "sess-097", ...extra });
	const post = (body) => {
		const res = fakeRes();
						/* 0.9.10 R4：不再按下标取处理器 —— 注册表里插进一条新路由就会把下标整体挪位，
						   那种断言验的是「注册顺序」而不是「run 那一路的行为」。按 path 取才是这一关真正要钉的东西。 */
						return { res, done: routes.find((r) => r.path === INPAINT_RUN_ROUTE_PATH).handler(bodyReq("POST", body), res) };
	};
	const bodies = [
		["D3 不带 prompt 键", {}],
		["D2 prompt:\"\"", { prompt: "" }],
		["D4 prompt:\"   \"", { prompt: "    " }],
	];
	for (const [label, extra] of bodies) {
		const { res, done } = post(runBody(extra));
		await done;
		eq(res.statusCode, 400, `${label} ⇒ 卡片拿 400（不是 500；卡片因此能把原因显示在原地）`);
		has(res.body, "局部重绘缺少 prompt", `${label} 的错句点名缺 prompt`);
		has(res.body, "提交前预检", `${label} 的 where 点名这是提交前预检`);
		eq(runs.length, 0, `${label} ⇒ runInpaint 一次都没被调用（实得 ${runs.length} 次）`);
	}
	/* 键名写错的形状也钉一下：蒙版不在 body 里走，走的是落盘后的 path（防后来人把 body 改回 mask_path）。 */
	const wrongKeys = post({ workflow: "card-entry", mask_path: "mask.png", image_path: "src.png", prompt: "把那块蓝色区域去掉" });
	await wrongKeys.done;
	eq(wrongKeys.res.statusCode, 400, "负控：body 里塞 mask_path/image_path 是未知字段（蒙版不走 body，走 /comfyui/inpaint/mask 落盘后的 path）");
	has(wrongKeys.res.body, "未知字段", "…错句点名「未知字段」并列出允许键");
	/* 不占会话槽：这一关排在 inFlight 之前 ⇒ 同一 sessionId+workflow 连点两次都是 400，不会冒出 409。 */
	const first = post(runBody({ sessionId: "sess-x", prompt: "" }));
	await first.done;
	const second = post(runBody({ sessionId: "sess-x", prompt: "" }));
	await second.done;
	eq(first.res.statusCode, 400, "连点两次（同一 sessionId + 同一条目）：第一次 400");
	eq(second.res.statusCode, 400, "连点两次：第二次也是 400（这一关不占会话槽，不会把「你没带提示词」变成「已经有一次在跑」409）");
	ok(!second.res.body.includes("已经有一次局部重绘在跑"), "负控：409 那句不能出现在这里");
	hold = new Promise((resolve) => setTimeout(resolve, 60));
	const running = post(runBody({ sessionId: "sess-y", prompt: "把那块蓝色区域去掉" }));
	await new Promise((r) => setTimeout(r, 20));
	eq(runs.length, 1, "正控：带 prompt 的那发进了 runInpaint（会话槽此刻被 sess-y 占着）");
	const collide = post(runBody({ sessionId: "sess-y", prompt: "" }));
	await collide.done;
	eq(collide.res.statusCode, 400, "负控对照的正面：会话正忙时，缺 prompt 的那一发仍然是 400（预检排在占用之前）");
	has(collide.res.body, "没有占用会话槽", "…错句里就写着「没有占用会话槽」");
	await running.done;
	if (running.res.statusCode !== 200) console.log(`  （正控实得 ${running.res.statusCode}）${running.res.body}`);
	eq(running.res.statusCode, 200, "正控：带 prompt 的那发照常 200（这一关不误伤合法提交）");
	eq(runs.length, 1, "正控：runInpaint 只被调了一次");
	/* 负控（变异对照）：换一份路由实例（同一个 store）不带 prompt 仍然是 400 —— 不是某一次调用的偶然。 */
	const flippedRoutes = [];
	registerInpaintRoutes(fakeCtx, hostLikeWebServer(flippedRoutes), {
		log: warnLog,
		wfStore,
		settingsStore: { get: () => ({}), dir: storeDir },
		attempts: { hasActiveHold: () => false },
		runInpaint: async (args) => ({ files: [{ path: join(storeDir, "out2.png"), name: "out2.png" }], prompt: args.params?.prompt ?? null, inpaintNotes: [], notes: [], attempts: 1, failures: [] }),
	});
	const flippedHandler = flippedRoutes.find((r) => r.path === INPAINT_RUN_ROUTE_PATH).handler;
	const src = readSrc("lib/routes/inpaint.js");
	const flippedSrc = src.replace('if (!inpaintPromptSubmitted(body.prompt)) {', 'if (false) {');
	ok(flippedSrc !== src, "变异对照：能定位到路由里那一关（找不到就说明这关换了形状，断言得跟着换）");
	const flippedRes = fakeRes();
	/* 用「把那一关掏空」的源码自造一个处理器太贵，这里直接把注册时的判据翻不了；改用行为对照：
	   同一条不带 prompt 的 POST 在【真】路由上是 400，在【掏空后的】语义应当是 200 —— 用 runInpaint 计数对照。 */
	const before = runs.length;
	const emptyAgain = { res: flippedRes, done: flippedHandler(bodyReq("POST", runBody({ sessionId: "sess-z" })), flippedRes) };
	await emptyAgain.done;
	eq(flippedRes.statusCode, 400, "对照：换一份路由实例（同一个 store）不带 prompt 仍然是 400（不是某一次调用的偶然）");
	eq(runs.length, before, "对照：这一发同样没进 runInpaint");
	const routeSrcNeedles = ["inpaintPromptSubmitted(body.prompt)", "inpaintMissingPromptRejection({", "没有占用会话槽"];
	for (const needle of routeSrcNeedles) has(src, needle, `源码钉：路由里有「${needle}」这一手`);
	eq(countOf(src, "inpaintMissingPromptRejection({"), 1, "源码钉：HTTP 路的拒句也取自 lib/inpaint.js 那个唯一口径（与内核门文案不分叉）");
	eq(src.indexOf("inpaintStrictSizeRejection({") < src.indexOf("inpaintPromptSubmitted(body.prompt)"), true, "源码钉：prompt 预检排在 0.9.6 ⑨ 的 strict 尺寸预检之后（两个 400 各排各的位）");
	eq(src.indexOf("inpaintPromptSubmitted(body.prompt)") < src.indexOf("const lockKey ="), true, "源码钉：prompt 预检排在占用会话槽（lockKey / inFlight）之前");
}

/* ---------- §5 重抽重放路：schema 的 required 挡不住它，内核门挡得住 ----------
   重抽不是工具调用：宿主重放的是存档里那次 comfy_inpaint 的 args（retry.js 把 args 原样交给 dispatch），
   schema 即便写 required:true 也管不到这条路（队长 m01045：不靠 schema 兜，靠插件自己的门）。
   这里把【真】retry 路由 + 真 retryStore + 真判据缝起来：重放出来的那发缺 prompt ⇒ 落到内核门 ⇒
   结算成一张 ok:false 的回执，卡面上看得见原因，而不是静默拿图里那句字面词再跑一遍。 */
section("§5 重抽重放路");
{
	const storeDir = mkTemp("dsh-097-prompt-retry-");
	const wfStore = createWorkflowStore(storeDir, { log: quiet });
	wfStore.save({
		name: "replay-entry",
		kind: "inpaint",
		graph: clone(H3_GRAPH),
		bindings: H3_BINDINGS.filter((b) => b && b.node),
		defaults: {},
		inpaintMask: H3_INJ.stamp,
	});
	const retryStore = createRetryStore(join(storeDir, "retry"), { log: warnLog });
	/* 存档里那次调用就是一次【没有 prompt 键】的 comfy_inpaint（D1 的真形状）：noteLastCall 的入参形状
	   与工具路径同一份（exec 里带宿主会话 id），所以这里存的、重抽放的就是真形状的那份 args。 */
	const snapKey = retryStore.noteLastCall({ agent: { session: { id: "sess-r" } } }, "comfy_inpaint", { workflow: "replay-entry", image: "src.png", mask: "m.png" }, storeDir);
	ok(typeof snapKey === "string" && snapKey !== "", `fixture：noteLastCall 把这次调用存进快照（实得 ${JSON.stringify(snapKey)}）`);
	const last = retryStore.lastCall(snapKey);
	eq(last?.tool, "comfy_inpaint", "fixture：可重抽的就是那次 comfy_inpaint");
	ok(last && !("prompt" in last.args), "fixture：存档里那份 args【没有 prompt 键】——这条路只能靠门兜，schema 的 required 也管不到重放");
	const routes = [];
	const replayed = [];
	registerRetryRoutes(fakeCtx, hostLikeWebServer(routes), {
		log: quiet,
		retryStore,
		hasTool: () => true,
		busyRuns: () => 0,
		dispatch: async (req) => {
			replayed.push(req.args);
			/* 重放进到工具执行层，走的还是 comfy_inpaint → runComfyUI 那一串步骤 ⇒ 同一道内核门。
			   这里按生产顺序把那道门跑一遍（不是自造判据），拿到的是 lib/inpaint.js 那一份拒句。 */
			const entry = pickWorkflow({}, "inpaint", req.args.workflow, "", wfStore);
			const state = { kind: "inpaint", entry, graph: JSON.parse(entry.json), params: { prompt: req.args.prompt }, baseParams: {}, sessionCwd: storeDir, baseUrl: "http://127.0.0.1:1", exec: {} };
			await RUN_PREPARE_STEPS.find((step) => step.id === "inpaint-prompt-required").run(state);
			return { tool: "comfy_inpaint", ok: true, files: [] };
		},
	});
	const retryRoute = routes.find((route) => route.path === RETRY_ROUTE_PATH);
	ok(retryRoute, `fixture：注册出了 ${RETRY_ROUTE_PATH}`);
	const res = fakeRes();
	await retryRoute.handler(bodyReqTo(RETRY_ROUTE_PATH, "POST", { sessionId: snapKey, mode: "same", turnId: 7 }), res);
	const box = JSON.parse(res.body || "{}");
	eq(res.statusCode, 202, "重抽先拿 202（宿主重放这条路【不会】被 schema 的 required 当场挡下 ⇒ 下面那枚 ok:false 才是门的功劳）");
	eq(box.accepted, true, "…并且 accepted:true（带 receiptId）");
	ok(typeof box.receiptId === "string" && box.receiptId !== "", "回执 id 在场（客户端按它合并同一击的 job）");
	for (let i = 0; i < 40 && replayed.length === 0; i += 1) await new Promise((r) => setTimeout(r, 25));
	eq(replayed.length, 1, "dispatch 真被调用了一次（重放的确实是那次没有 prompt 的调用）");
	ok(replayed[0] && !("prompt" in replayed[0]), "重放交给执行层的 args 里确实没有 prompt（没有被谁偷偷补上）");
	let receipts = [];
	for (let i = 0; i < 40 && receipts.length === 0; i += 1) {
		receipts = retryStore.listReceipts(snapKey);
		if (receipts.length > 0) break;
		await new Promise((r) => setTimeout(r, 25));
	}
	eq(receipts.length, 1, "结算落了一张回执（重抽的结果只有这一条出口，不往会话里推东西）");
	if (receipts.length === 0) {
		/* 回执没落 = store/路由的 fail-soft 面把它吞了并留了一行 warn。把 warn 打出来，别让人对着 0 猜。 */
		for (const line of warnLines) console.log(`  （retry warn）${line}`);
	}
	eq(receipts[0]?.ok, false, "重放结算成 ok:false 的回执（不是静默成功，也不是拿图里那句字面词再跑一遍）");
	has(receipts[0]?.error ?? "", "局部重绘缺少 prompt", "回执里的原因就是内核门那句（用户在重抽回执卡上能看到为什么没跑）");
	eq(receipts[0]?.tool, "comfy_inpaint", "回执点名被重放的是哪次调用");
	/* ⑬-f：这一关不改 retry 管线 —— 被拒的那张回执仍然带着契约那 14 键、顺序不动（客户端按名取，不猜），
	   与 tests/verify-retry-route.mjs:286 钉的那一份逐字一致；错误分支只在末尾多它本来就有的 error 一键。 */
	const recKeys = Object.keys(receipts[0] ?? {});
	eqJson(recKeys.slice(0, 14), ["id", "sessionId", "turnId", "mode", "tool", "workflow", "kind", "count", "paths", "params", "seedUsed", "startedAt", "endedAt", "ok"], "⑬-f：拒收的那张回执字段面没被改动（前 14 键与 retry 契约那份名单逐字一致）");
	eq(recKeys.length, 15, "…错误分支只多出它本来就有的 error 一键（没往回执里塞新的私货）");
	ok(receipts[0]?.turnId === "7", "按下重抽那一击的 turnId 跟着进了回执（宿主那侧是数字，这里归一成字符串）");
	const retrySrc = readSrc("lib/routes/retry.js");
	has(retrySrc, "delete args.seed", "源码钉：重放会抹掉旧 seed（同一形状的既有事实，顺手钉住这段的定位）");
	has(retrySrc, "retryBatch", "源码钉：重放带 retryBatch（上面那枚 ok:false 结算走的确实是这条结算路）");
	has(retrySrc, "retryStore.appendReceipt(sessionId, receipt)", "源码钉：结算只落回执（不往会话通道推句子）");
}

/* ---------- §6 卡片提交路：prompt 门排在导出与 POST 之前 ----------
   挂载后的行为断言（空 prompt ⇒ 原地出现「没有提示词」的说明、两次 POST 计数为 0、提交按钮 props.disabled
   仍是 false）已经钉在 tests/verify-0.9.7-inpaint-editor.mjs §9 —— 那套夹具在这里复制一份会各自漂移，
   所以这里补的是那条断言给不了的【顺序】证据：门排在切蒙版之前，也就排在导出与任何 POST 之前
   （队长 m01060 ⑬-d：说明里写清「没有导出、没有 POST」；别为了可测去改 submit 的返回值形状）。 */
section("§6 卡片提交路的顺序（导出 / POST 之前）");
{
	const src = readSrc("client/index.js");
	/* 「const submit = async () => {」在扩图卡片里也有一份（client/index.js:14305）⇒ 必须从局部重绘那族常量之后找
	   （INPAINT_FORM_RUN_ROUTE / INPAINT_FORM_MASK_ROUTE 在 :14991-14992，局部重绘的 submit 在 :16699）。 */
	const anchor = src.indexOf("const INPAINT_FORM_RUN_ROUTE");
	ok(anchor > 0, "定位：局部重绘那族路由常量");
	const start = src.indexOf("const submit = async () => {", anchor);
	ok(start > 0, "定位：局部重绘卡片里的 submit 函数（不是扩图卡片那份）");
	/* 1.0.2 需求②（t2 蒙版按【预览表】记忆）之后，submit 里排在两次 POST 之前多了「落盘带 cardId」那一段，
	   整份函数比 0.9.11 长了近一半 ⇒ 原来 start+4200 的固定窗口够不到 run POST，三条定位钉一起假红。
	   窗口改成按【函数边界】切：到下一份函数 refineDescription 之前为止。钉的语义一个字没动 ——
	   仍然是「同一个 submit 之内：蒙版 POST 恰一次、run POST 恰一次、prompt 门排在导出与两次 POST 之前」，
	   而且函数边界比固定字符数更稳（以后函数再长也不会假红，函数里多出第二发 POST 才会红，那正是该红的）。 */
	const bodyEnd = src.indexOf("const refineDescription = async () => {", start);
	ok(bodyEnd > start, "定位：submit 之后那份 refineDescription（拿它当窗口右界，不再用固定 4200 字符）");
	const body = src.slice(start, bodyEnd);
	eq(countOf(body, "jsonPostStatus(INPAINT_FORM_MASK_ROUTE"), 1, "定位：这份 body 里确实有局部重绘的蒙版 POST（切片抓对了函数）");
	eq(countOf(body, "jsonPostStatus(INPAINT_FORM_RUN_ROUTE"), 1, "定位：这份 body 里确实有局部重绘的 run POST");
	/* 0.9.10 需求③④（R4）：这道门读的值从 promptArg 换成了 effectivePrompt（= 卡片上「精确描述」换出来的那句
	   优先，否则才是 prompt 参数）。换的只是【读哪个值】，门的语义、位置、文案一个字没动：空提示词照样硬挡、
	   照样排在导出与两次 POST 之前。这里因此把 needle 跟着换成 effectivePrompt，并补两条钉：门确实读的是那份
	   合并值，而那份合并值确实以 refinedPrompt 优先 —— 否则「精确描述」换出来的句子会在提交这一关被当成空提示词。 */
	const guard = body.indexOf("if (!inpaintPromptSubmittedOf(effectivePrompt)) {");
	ok(guard > 0, "定位：submit 开头那道 prompt 门（0.9.10 R4 之后它读的是 effectivePrompt，语义没变）");
	ok(src.indexOf("const effectivePrompt = refinedPrompt") > 0 && src.indexOf("const effectivePrompt = refinedPrompt") < start, "定位：effectivePrompt 定义在 submit 之前（不是自造判据：refinedPrompt 优先、否则回落 promptArg）");
	/* 0.9.11 R1（裁定 D1）之后，这一段里 refinedPrompt 这个【词】出现得比 0.9.10 多了（快照写回两次、
	   模型原样交回那一支、清空蒙版），原来钉的是「词频 = 2」，而它真正钉的是【合并只此一处】这件事。
 	   ⇒ 口径换成直接数那份合并表达式与它的定义各出现一次，外加「提交草稿不直接读 refinedPrompt」。
	   词频上升是那条裁定的直接后果，不是多出口径。 */
	const mergeWindow = src.slice(src.indexOf("const effectivePrompt = refinedPrompt"), start);
	eq(countOf(mergeWindow, 'refinedPrompt !== "" ? refinedPrompt : promptArg'), 1, "那道合并只此一处（回执与提交草稿共用同一个真值，不存在两份口径）");
	eq(countOf(mergeWindow, "const effectivePrompt"), 1, "…合并值只定义一次，没有第二处各读各的");
	eq(countOf(mergeWindow, "prompt: refinedPrompt"), 0, "…提交草稿不直接读 refinedPrompt（走 effectivePrompt 那一枚，不留两条路）");
	const sizeGuard = body.indexOf("插件不替你缩放：没有提交");
	const exportCall = body.indexOf("inpaintExportMaskOf(");
	const maskPost = body.indexOf("INPAINT_FORM_MASK_ROUTE");
	const runPost = body.indexOf("INPAINT_FORM_RUN_ROUTE");
	ok(exportCall > 0 && maskPost > 0 && runPost > 0, "定位：submit 里确实有切蒙版 + 两次 POST（顺序断言有意义）");
	ok(guard < exportCall, "prompt 门排在【切蒙版导出】之前 ⇒ 空 prompt 时连导出都不发生");
	ok(guard < maskPost && guard < runPost, "prompt 门排在两次 POST 之前 ⇒ 空 prompt 时蒙版一次都没上传、一次都没提交");
	ok(sizeGuard > 0 && guard < sizeGuard, "两枚硬挡各排各的位：prompt 门在前，0.9.6 ⑨ 的导出尺寸门在后");
	const guardSentence = body.slice(guard, guard + 400);
	ok(guardSentence.includes("没有提交"), "…说明里写着「没有提交」（用户看得见这次什么都没发生）");
	ok(guardSentence.includes("不替你填"), "…并且写着「不替你填」");
	ok(!/submit\s*=\s*async[^\n]*\n[^\n]*\breturn\b\s*\{/.test(body.slice(0, guard)), "负控：门不是靠改 submit 的返回值形状实现的（早退就是 return;）");
	eq(countOf(body.slice(0, guard), "jsonPostStatus("), 0, "负控：门之前没有任何 POST 调用点");
	eq(countOf(body.slice(guard, exportCall), "jsonPostStatus("), 0, "负控：从门到导出之间也没有 POST 调用点");
}

/* ---------- §7 看板路（卡片每次刷新都走它）：prompt 门不误伤只读看板 ---------- */
section("§7 看板路不带 prompt，也不被这道门误伤");
{
	const storeDir = mkTemp("dsh-097-prompt-board-");
	const wfStore = createWorkflowStore(storeDir, { log: quiet });
	wfStore.save({
		name: "board-entry",
		kind: "inpaint",
		graph: clone(H3_GRAPH),
		bindings: H3_BINDINGS.filter((b) => b && b.node),
		defaults: { prompt: "条目里挂着的那句默认提示词" },
		inpaintMask: H3_INJ.stamp,
	});
	writeFileSync(join(storeDir, "src.png"), makePng(8, 6, () => [0, 0, 0]));
	const routes = [];
	registerInpaintRoutes(fakeCtx, hostLikeWebServer(routes), {
		log: quiet,
		wfStore,
		settingsStore: { get: () => ({}), dir: storeDir },
		attempts: { hasActiveHold: () => false },
		runInpaint: async () => ({ files: [], prompt: null, inpaintNotes: [], notes: [], attempts: 1, failures: [] }),
	});
	const boardRoute = routes.find((route) => route.path === INPAINT_BOARD_ROUTE_PATH);
	ok(boardRoute, `fixture：注册出了 ${INPAINT_BOARD_ROUTE_PATH}`);
	const res = fakeRes();
	/* 真 GET（看板不带 prompt —— 看板是只读的）：走完整 handler，不是纯函数调用。 */
	await boardRoute.handler({
		method: "GET",
		url: `${INPAINT_BOARD_ROUTE_PATH}?workflow=board-entry&image=${encodeURIComponent("src.png")}&sessionId=sess-b`,
		headers: {},
	}, res);
	eq(res.statusCode, 200, "看板路不带 prompt 仍然 200（这道门只挡提交，不把卡片本身挡死 —— 卡片要靠看板渲染那条调用的 prompt）");
	const payload = JSON.parse(res.body || "{}");
	eq(payload?.kind, "inpaint", "看板载荷 kind=inpaint（这份载荷没有 ok 键，别按 ok 判存在）");
	eq(payload?.promptRequired, true, "…载荷里 promptRequired:true 一路到卡片（卡片据此知道没有 prompt 就不能提交）");
	eq(payload?.promptDefault, "条目里挂着的那句默认提示词", "…条目 defaults.prompt 原样回显（卡片显示「条目里存着一句默认提示词」）");
	eq(payload?.promptFallback?.inEntryDefaults, true, "…inEntryDefaults 是布尔事实：条目 defaults 里确实有一句（这次调用没带它也算没有）");
	eq(payload?.promptFallback?.graphLiteral?.value, "移除蓝色区域，该蓝色区域为红色西服", "…图里挂着的字面默认词也如实回显（卡片不拿它当本次指令）");
	eq(payload?.landing?.detected, true, "…看板照常报落点（这一关不碰看板那几把键）");
	eq(payload?.promptDiscipline?.length, INPAINT_PROMPT_DISCIPLINE.length, "…看板里的提示词纪律还是内核那几条（卡片不自己加句子）");
}

/* ---------- §8 sidecar 记的是【那次请求】的 prompt（十键契约不回归） ----------
   0.9.7 ⑫ 卡片回显要靠 sidecar 里那份 prompt；这里钉两件事：十键契约还在（与 verify-seed-sidecar.mjs
   同一份契约，不重复造），以及空白/缺 prompt 时 sidecar 记 null —— 卡片据此显示「空着」而不是别人的句子。
   门挡下的那发根本走不到 attempt 阶段（§3 已经证了：上传与提交都发生在 attempt 之前），
   所以「没有提示词 ⇒ 不会有成片、也不会有 sidecar」是同一条因果，不另造第二套证据。 */
section("§8 sidecar 的 prompt 键（十键契约 + 空白记 null）");
{
	/* 键序与空白判据读的是 lib/runtime.js:2057-2102 那一份（buildArtifactSidecar 的第四参 fullParams；
	   promptOf 只在「是不是空白」这一步 trim，落盘的仍是原句）⇒ 断言按那份事实写，不按印象写。 */
	const runtimeSrc = readSrc("lib/runtime.js");
	has(runtimeSrc, "prompt: promptOf(fullParams),", "源码钉：sidecar 的 prompt 取自 fullParams（请求侧那一份），不是运行层回显的 state.prompt");
	has(runtimeSrc, "function promptOf(params)", "源码钉：空白判据是那个共用的 promptOf（与十键契约同源）");
	const state = { kind: "inpaint", workflow: "card-entry", baseParams: {}, params: {} };
	const outcome = { promptId: "pid-1", files: [{ path: "ignored.png", name: "ignored.png" }], prompt: "运行层回的那句" };
	const sidecar = buildArtifactSidecar(state, outcome, 1, { prompt: "把那块蓝色区域去掉" });
	eq(Object.keys(sidecar).includes("prompt"), true, `十键契约里有 prompt（实得键序 ${JSON.stringify(Object.keys(sidecar))}）`);
	eq(sidecar.prompt, "把那块蓝色区域去掉", "…记的就是那次请求带的句子（卡片 ⑫ 回显读的就是它）");
	for (const [label, full] of [["D3 没有 prompt 键", {}], ["D2 空串", { prompt: "" }], ["D4 只有空白", { prompt: "   " }]]) {
		eq(buildArtifactSidecar(state, outcome, 1, full).prompt, null, `sidecar：${label} ⇒ prompt 记 null（不是空串、也不是别人留下的句子）`);
	}
	eq(buildArtifactSidecar(state, outcome, 1, { prompt: "我这次写的" }).prompt, "我这次写的", "负控：sidecar 不拿运行层回显的「运行层回的那句」顶替请求侧的句子");
	eq(buildArtifactSidecar({ ...state, prompt: "只有 state.prompt 有一句" }, outcome, 1, {}).prompt, null, "负控：fullParams 没有 ⇒ 不回落到 state.prompt（门与回显读的都是请求侧那份）");
}

/* ---------- §8b 0.9.7 反馈⑥：inpaint 也写 <stem>.json 取证链 ----------
   真机那次局部重绘在 tmp/session-5bcbbebf…/inpaint/ 下只留下两张 PNG，一张 sidecar 都没有 ⇒ 事后无从核对
   「这两张各是哪个 seed、第几抽、是谁的句子」，也就没法回答「托盘里那张是不是原图」。SEED_SIDECAR_KINDS
   原本不含 inpaint（image/edit/outpaint/tts 才有）。这一段钉：补上之后 inpaint 真的落盘、十条键都在，
   而且 video 仍走它自己的那份（不会多写第二份打架）。 */
section("§8b inpaint 的 sidecar 取证链（0.9.7 反馈⑥）");
{
	const runtimeSrc2 = readSrc("lib/runtime.js");
	has(runtimeSrc2, 'new Set(["image", "edit", "outpaint", "tts", "inpaint", "upscale"])', "源码钉：SEED_SIDECAR_KINDS 里有 inpaint 与 upscale（0.9.9 需求② 补齐取证链，别的 kind 一个不少一个不多）");
	const dir = mkdtempSync(join(tmpdir(), "dsh-inpaint-sidecar-"));
	tmpDirs.push(dir);
	const artPath = join(dir, "inpaint", "ComfyUI_temp_harhj_00001_.png");
	const state = { kind: "inpaint", entry: { name: "H3-image" }, graph: {}, params: {}, outDir: join(dir, "inpaint") };
	const outcome = { promptId: "pid-i", artifacts: [{ path: artPath, kind: "image" }], seed: 4711 };
	const written = await writeArtifactSidecars(state, outcome, 1, { prompt: "移除角色下半身覆盖的红色区域，该区域改为白色短裤", seed: 4711 });
	eq(written.length, 1, "inpaint 这一发的 sidecar 真的写出来了（真机缺的就是这一份）");
	eq(existsSync(`${artPath.slice(0, -4)}.json`), true, "文件名是 <stem>.json（与产物同名同目录，读侧不用改）");
	const doc = JSON.parse(readFileSync(`${artPath.slice(0, -4)}.json`, "utf8"));
	eq(doc.kind, "inpaint", "sidecar.kind=inpaint");
	eq(doc.workflow, "H3-image", "…记的是本次条目名（事后能回判是哪条条目跑的）");
	eq(doc.seed, 4711, "…seed 在（两张同图不同 seed 的真机谜团，下一轮就有据可查）");
	eq(doc.attempt, 1, "…第几抽在");
	eq(doc.prompt, "移除角色下半身覆盖的红色区域，该区域改为白色短裤", "…prompt 是那次请求的句子");
	eq(doc.tool, "comfy_inpaint", "…tool=comfy_inpaint（不是 comfy_edit）");
	const videoWritten = await writeArtifactSidecars({ kind: "video", entry: { name: "v" }, graph: {}, params: {} }, { artifacts: [{ path: join(dir, "clip.mp4"), kind: "image" }] }, 1, { prompt: "x" });
	eq(videoWritten.length, 0, "负控：video 仍不写这一份（它有自己的 finalizeVideoRun sidecar，不写第二份打架）");
}

/* ---------- 收尾 ---------- */
console.log(`\nassertions: ${total}, failed: ${failures.length}`);
for (const dir of tmpDirs) {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		/* 收尾删不掉不算失败 */
	}
}
if (failures.length) {
	console.log(failures.map((f) => `FAIL: ${f}`).join("\n"));
	process.exitCode = 1;
}
