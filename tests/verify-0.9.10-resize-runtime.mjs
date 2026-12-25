// verify-0.9.10-resize-runtime.mjs — 0.9.10 需求①（R1）runtime 侧接线，T7。
//
// 这一套只干三件事，全都在离线可复现的层面上做：
//   ① 支持面透传：prepare 阶段的 `resize-bindings` 这一步把 classifyResizeNodes 的事实
//      （class / tier / bindable / supported / 每节点自己的算法序列与模式字面量 / 参数范围 /
//      工作流里的现值）收进 state.resize，回执投影成 result.resizeNodes / resizeBindings /
//      resizeNotes —— 不自己拼第二套缩放知识，只做投影。
//   ② 提交路径：generate / edit / inpaint / outpaint / upscale / video 六个 kind 都真的走一遍
//      绑定 → 注入 → applyBindings → POST /prompt（假 ComfyUI 记录器），断言落到 wire 上的
//      缩放值是【带类型的】：INT 输入收到 number、COMBO 输入收到该节点自己的字面量。
//   ③ 报错路径：非法枚举 / 越界 / 布尔 / 乱字符串 / 中性名在该节点没有对应档，一律在 prepare
//      阶段抛错 —— /prompt 一次都没被碰，交上去的图一个字节都没动；重抽走同一条 dispatch，
//      所以这条门对 工具路径 与 重抽路径 是同一条，不存在第二条实现。
//
// 纪律钉（R1 的设计核心是「只留一处出口」）：这一步只做支持面收集 + 别名对齐 + 提交前预演，
// 类型/取值校验的唯一实现在 lib/workflows.js 的 normalizeBindValue；因此本文件钉住
// 「这一步里没有数值窗口、没有枚举表、没有第二份校验」。
//
// 用法：node tests/verify-0.9.10-resize-runtime.mjs   （DSH_TEST_VERBOSE=1 打印每条断言）

import { readFileSync } from "node:fs";
import { createServer } from "node:http";

/* applyBindings 也在 import 之列（§7⑥）：门的落点判据必须与它那一格 `(input in target.inputs)` 同形，
   最硬的钉法是「同一条绑定行交给两边，两边给出同一个结论」，而不是各读一遍源码字符串。 */
import { applyBindings, autoBind, classifyResizeNodes, createWorkflowStore, RESIZE_MODE_NAMES, RESIZE_PH } from "../lib/workflows.js";
import { PLACEHOLDER_HINTS, RUN_ATTEMPT_STEPS, RUN_PREPARE_STEPS, runSteps, submitPrompt } from "../lib/runtime.js";
/* 0.9.10 需求①（R1.e，T17）：§6 钉的是「state.resize 这三段字段最终要落到模型眼前」那一跳——
   投影归 lib/runtime.js（本套 §1），渲染归 index.js 的 resizeFactNote（§6 这里）。两边都在本套，
   因为这条链断在哪一头，模型都等于看不见缩放支持面。 */
import { drawSummary, resizeFactNote } from "../index.js";
import { FIXTURE_STORE_DIR } from "./fixtures/0.9.5-bundled-data/bundled-fixture.mjs";

const VERBOSE = process.env.DSH_TEST_VERBOSE === "1";
let passed = 0;
let failed = 0;
const failures = [];

function say(line) {
	if (VERBOSE) console.log(line);
}

function ok(cond, label) {
	if (cond) {
		passed += 1;
		say(`  ok   ${label}`);
	} else {
		failed += 1;
		failures.push(label);
		console.log(`  FAIL ${label}`);
	}
}

function eq(label, got, want) {
	ok(JSON.stringify(got) === JSON.stringify(want), `${label} — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}

function has(label, hay, needle) {
	ok(String(hay).includes(needle), `${label} — 缺少片段 ${JSON.stringify(needle)}`);
}

function lacks(label, hay, needle) {
	ok(!String(hay).includes(needle), `${label} — 不该出现 ${JSON.stringify(needle)}`);
}

function countOf(hay, needle) {
	return String(hay).split(needle).length - 1;
}

function throwsWith(label, fn, ...subs) {
	try {
		const p = fn();
		if (p instanceof Promise) {
			return p.then(
				() => { ok(false, `${label} — 竟然没抛错`); },
				(error) => { checkError(label, error, subs); },
			);
		}
		ok(false, `${label} — 竟然没抛错`);
	} catch (error) {
		checkError(label, error, subs);
	}
	return undefined;
}

function checkError(label, error, subs) {
	const msg = error instanceof Error ? error.message : String(error);
	const missing = subs.filter((sub) => !msg.includes(sub));
	ok(missing.length === 0, `${label} — 报错文本 ${JSON.stringify(msg.slice(0, 400))} 没提到 ${JSON.stringify(missing)}`);
}

const clone = (value) => JSON.parse(JSON.stringify(value));
const shipped = (p) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), "utf8"));

/* ---------------------------------------------------------------- 图 fixture（照 docs/0.9.10-recon.md R1.b 的 widget 拼） */

const KJ = (over = {}) => ({
	"10": { class_type: "LoadImage", inputs: { image: "in.png" } },
	"11": { class_type: "ImageResizeKJv2", inputs: { width: 1024, height: 1024, upscale_method: "lanczos", keep_proportion: "stretch", pad_color: "0, 0, 0", crop_position: "center", divisible_by: 16, device: "cpu", image: ["10", 0] } },
	"20": { class_type: "CLIPTextEncode", inputs: { text: "a cat", clip: ["30", 1] } },
	"21": { class_type: "CLIPTextEncode", inputs: { text: "blurry", clip: ["30", 1] } },
	"30": { class_type: "ClipLoaderProbe", inputs: { clip_name1: "clip.safetensors" } },
	"40": { class_type: "KSampler", inputs: { seed: 7, steps: 30, cfg: 4.5, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["50", 0], positive: ["20", 0], negative: ["21", 0], latent_image: ["60", 0] } },
	"50": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "m.safetensors" } },
	"60": { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1024, batch_size: 1 } },
	"70": { class_type: "VAEDecode", inputs: { samples: ["40", 0], vae: ["50", 2] } },
	"80": { class_type: "SaveImage", inputs: { filename_prefix: "dsh-probe", images: ["70", 0] } },
	...over,
});

const CORE = {
	"10": { class_type: "LoadImage", inputs: { image: "in.png" } },
	"11": { class_type: "ImageScale", inputs: { upscale_method: "lanczos", crop: "disabled", width: 1024, height: 1024, image: ["10", 0] } },
	"40": { class_type: "KSampler", inputs: { seed: 7, steps: 20, cfg: 3.5, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["50", 0], positive: ["20", 0], negative: ["21", 0], latent_image: ["60", 0] } },
	"20": { class_type: "CLIPTextEncode", inputs: { text: "a", clip: ["30", 1] } },
	"21": { class_type: "CLIPTextEncode", inputs: { text: "b", clip: ["30", 1] } },
	"30": { class_type: "ClipLoaderProbe", inputs: { clip_name1: "c" } },
	"50": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "m" } },
	"60": { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1024, batch_size: 1 } },
	"80": { class_type: "SaveImage", inputs: { filename_prefix: "dsh-probe", images: ["40", 0] } },
};

const WAS = {
	"10": { class_type: "LoadImage", inputs: { image: "in.png" } },
	"11": { class_type: "ImageResize+", inputs: { width: 1024, height: 1024, interpolation: "lanczos", method: "stretch", condition: "always", multiple_of: 8, image: ["10", 0] } },
	"40": { class_type: "KSampler", inputs: { seed: 7, steps: 20, cfg: 3.5, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["50", 0], positive: ["20", 0], negative: ["21", 0], latent_image: ["60", 0] } },
	"20": { class_type: "CLIPTextEncode", inputs: { text: "a", clip: ["30", 1] } },
	"21": { class_type: "CLIPTextEncode", inputs: { text: "b", clip: ["30", 1] } },
	"30": { class_type: "ClipLoaderProbe", inputs: { clip_name1: "c" } },
	"50": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "m" } },
	"60": { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1024, batch_size: 1 } },
	"80": { class_type: "SaveImage", inputs: { filename_prefix: "dsh-probe", images: ["40", 0] } },
};

const ESSENTIALS = {
	"10": { class_type: "LoadImage", inputs: { image: "in.png" } },
	"11": { class_type: "Image Resize", inputs: { mode: "resize", supersample: "true", resampling: "lanczos", rescale_factor: 2.0, resize_width: 1024, resize_height: 1536, image: ["10", 0] } },
	"40": { class_type: "KSampler", inputs: { seed: 7, steps: 20, cfg: 3.5, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["50", 0], positive: ["20", 0], negative: ["21", 0], latent_image: ["60", 0] } },
	"20": { class_type: "CLIPTextEncode", inputs: { text: "a", clip: ["30", 1] } },
	"21": { class_type: "CLIPTextEncode", inputs: { text: "b", clip: ["30", 1] } },
	"30": { class_type: "ClipLoaderProbe", inputs: { clip_name1: "c" } },
	"50": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "m" } },
	"60": { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1024, batch_size: 1 } },
	"80": { class_type: "SaveImage", inputs: { filename_prefix: "dsh-probe", images: ["40", 0] } },
};

const LAYER = {
	"10": { class_type: "LoadImage", inputs: { image: "in.png" } },
	"11": { class_type: "LayerUtility: ImageScaleByAspectRatio V2", inputs: { aspect_ratio: "original", proportional_width: 16, proportional_height: 9, fit: "letterbox", method: "lanczos", round_to_multiple: "8", scale_to_side: "None", scale_to_length: 1024, background_color: "#000000", image: ["10", 0] } },
	"80": { class_type: "SaveImage", inputs: { filename_prefix: "dsh-probe", images: ["11", 0] } },
};

const PIXELS = {
	"10": { class_type: "LoadImage", inputs: { image: "in.png" } },
	"11": { class_type: "ImageScaleToTotalPixels", inputs: { upscale_method: "lanczos", megapixels: 1.0, resolution_steps: 1, image: ["10", 0] } },
	"80": { class_type: "SaveImage", inputs: { filename_prefix: "dsh-probe", images: ["11", 0] } },
};

const INPAINT_GRAPH = {
	"10": { class_type: "LoadImage", inputs: { image: "in.png" } },
	"12": { class_type: "LoadImageMask", inputs: { image: "mask.png", channel: "red" } },
	"11": { class_type: "ImageResizeKJv2", inputs: { width: 1024, height: 1024, upscale_method: "lanczos", keep_proportion: "stretch", pad_color: "0, 0, 0", crop_position: "center", divisible_by: 16, device: "cpu", image: ["10", 0] } },
	"40": { class_type: "KSampler", inputs: { seed: 7, steps: 20, cfg: 3.5, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["50", 0], positive: ["20", 0], negative: ["21", 0], latent_image: ["60", 0] } },
	"20": { class_type: "CLIPTextEncode", inputs: { text: "a", clip: ["30", 1] } },
	"21": { class_type: "CLIPTextEncode", inputs: { text: "b", clip: ["30", 1] } },
	"30": { class_type: "ClipLoaderProbe", inputs: { clip_name1: "c" } },
	"50": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "m" } },
	"60": { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1024, batch_size: 1 } },
	"80": { class_type: "SaveImage", inputs: { filename_prefix: "dsh-probe", images: ["40", 0] } },
};

const VIDEO_GRAPH = {
	"10": { class_type: "LoadImage", inputs: { image: "in.png" } },
	"11": { class_type: "ImageResizeKJv2", inputs: { width: 1024, height: 1024, upscale_method: "lanczos", keep_proportion: "stretch", pad_color: "0, 0, 0", crop_position: "center", divisible_by: 16, device: "cpu", image: ["10", 0] } },
	"120": { class_type: "MinimaxH3LatentUpscaler3D", inputs: { value: 1, samples: ["118", 0] } },
	"118": { class_type: "EmptyH3LatentVideo", inputs: { width: 1024, height: 1024, length: 121, batch_size: 1 } },
	"130": { class_type: "PrimitiveInt", inputs: { value: 8 } },
	"40": { class_type: "KSampler", inputs: { seed: 7, steps: 20, cfg: 3.5, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["50", 0], positive: ["20", 0], negative: ["21", 0], latent_image: ["120", 0] } },
	"20": { class_type: "CLIPTextEncode", inputs: { text: "a", clip: ["30", 1] } },
	"21": { class_type: "CLIPTextEncode", inputs: { text: "b", clip: ["30", 1] } },
	"30": { class_type: "ClipLoaderProbe", inputs: { clip_name1: "c" } },
	"50": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "m" } },
	"90": { class_type: "SaveVideo", inputs: { filename_prefix: "dsh-probe", video: ["40", 0] } },
};

const VENDOR = {
	"10": { class_type: "LoadImage", inputs: { image: "in.png" } },
	"11": { class_type: "VendorMysteryResizer", inputs: { width: 1024, height: 1024, method: "lanczos", image: ["10", 0] } },
	"80": { class_type: "SaveImage", inputs: { filename_prefix: "dsh-probe", images: ["11", 0] } },
};

const b = (node, input, ph) => ({ node: String(node), input, ph });
const phsOf = (bindings) => bindings.map((x) => x.ph);

/* ---------------------------------------------------------------- 假 ComfyUI：只记账，不执行 */

async function fakeComfy() {
	const requests = [];
	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => { raw += chunk; });
		req.on("end", () => {
			let body = {};
			try {
				body = raw === "" ? {} : JSON.parse(raw);
			} catch {
				body = { raw };
			}
			requests.push({ method: req.method, path: req.url, body });
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ prompt_id: `t7-${requests.length}` }));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	return {
		base: `http://127.0.0.1:${address.port}`,
		requests,
		promptHits: () => requests.filter((r) => r.method === "POST" && String(r.path).startsWith("/prompt")).length,
		lastGraph: () => requests.filter((r) => String(r.path).startsWith("/prompt")).slice(-1)[0]?.body?.prompt,
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

/* ---------------------------------------------------------------- 门（prepare 的 resize-bindings 这一步） */

const resizeStep = RUN_PREPARE_STEPS.find((step) => step.id === "resize-bindings");
const RT_SRC = readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8");
const PREPARE_SRC = RT_SRC.slice(RT_SRC.indexOf("export const RUN_PREPARE_STEPS = ["), RT_SRC.indexOf("export const RUN_ATTEMPT_STEPS = ["));

function stepSource(id) {
	const from = PREPARE_SRC.indexOf(`id: "${id}"`);
	if (from < 0) return "";
	const next = PREPARE_SRC.indexOf(`id: "`, from + 5);
	return PREPARE_SRC.slice(from, next < 0 ? PREPARE_SRC.length : next);
}

const GATE_SRC = stepSource("resize-bindings");

function gateState({ kind, graph, bindings, name = "t7-entry", baseParams = {}, params = {} }) {
	return {
		kind,
		graph,
		entry: { name, kind, bindings },
		baseParams: { ...baseParams },
		params: { ...params },
		sessionCwd: process.cwd(),
		cwd: process.cwd(),
	};
}

/** 只跑门：门的 run() 是同步的，抛错发生在任何网络动作之前。 */
function gate(spec) {
	const state = gateState(spec);
	resizeStep.run(state);
	return state;
}

/** 门 + 提交半边（inject-placeholders / bypass-selector / apply-bindings / leftover-check）+ 真 POST /prompt。 */
async function submitThrough(spec) {
	const server = await fakeComfy();
	try {
		const state = gateState(spec);
		resizeStep.run(state);
		const attemptState = {
			kind: spec.kind,
			entry: state.entry,
			graph: state.graph,
			fullParams: { ...spec.fullParams },
			explicitSize: false,
		};
		await runSteps([RUN_ATTEMPT_STEPS[0], RUN_ATTEMPT_STEPS[1], RUN_ATTEMPT_STEPS[2], RUN_ATTEMPT_STEPS[5]], attemptState);
		const promptId = await submitPrompt(server.base, attemptState.injected, "t7-client", undefined);
		return { state, attemptState, submitted: server.lastGraph(), promptId, server };
	} finally {
		await server.close();
	}
}

const w = (bindings) => bindings.map((x) => `${x.node}.${x.input}->${x.ph}`);

/* ================================================================ §0 这一步摆在哪、纪律对不对 */

console.log("§0 prepare 步的摆位 + 「只留一处出口」纪律");

ok(resizeStep !== undefined, "RUN_PREPARE_STEPS 里有 id 为 resize-bindings 的步");
eq("全插件只有这一步叫这个 id", countOf(RT_SRC, 'id: "resize-bindings"'), 1);
const stepIdx = RUN_PREPARE_STEPS.findIndex((step) => step.id === "resize-bindings");
const idxOf = (id) => RUN_PREPARE_STEPS.findIndex((step) => step.id === id);
ok(stepIdx > idxOf("upscale-target"), "它在 upscale-target 之后（target_* 已由那一步算成数值，门只校验、不重算窗口）");
ok(stepIdx < idxOf("outpaint-params"), "它在 outpaint-params 之前（外补的几何链在它之后才写画布，缩放档不被搅动）");
ok(stepIdx < idxOf("draw-count-and-landing"), "它在 draw-count-and-landing 之前（落盘名/计数与缩放无关，顺序不影响 R7）");
eq("步总数仍是 29（没多塞一步、也没塞进提交半边）", RUN_PREPARE_STEPS.length, 29);
has("它只在 prepare 半边", PREPARE_SRC, 'id: "resize-bindings"');
lacks("提交半边没有第二个缩放门", RT_SRC.slice(RT_SRC.indexOf("export const RUN_ATTEMPT_STEPS = [")), "resize-bindings");
ok(
	RT_SRC.indexOf("runSteps(RUN_PREPARE_STEPS, state)") < RT_SRC.indexOf("runSteps(RUN_ATTEMPT_STEPS, attemptState)"),
	"prepare 半跑在提交半之前 —— 门抛错时 submitPrompt 根本还没被走到",
);

console.log("  单点校验纪律（校验只住在 lib/workflows.js 的 normalizeBindValue）");
has("门里确实预演了 applyBindings", GATE_SRC, "applyBindings(");
has("预演作用在克隆上，真图不动", GATE_SRC, "structuredClone(graph)");
eq("门里只有一处 throw new Error（就是包装那处）", countOf(GATE_SRC, "throw new Error("), 1);
lacks("门里没有第二条 INT 窗口", GATE_SRC, "16384");
lacks("门里没有第二条枚举判定", GATE_SRC, "must be one of");
lacks("门里没有自己的数值窗口", GATE_SRC, "0.01");
lacks("门里没有 baseParams 的整体替换（0.9.8 ⑥ 的钉）", RT_SRC.slice(0, RT_SRC.indexOf("export const RUN_PREPARE_STEPS = [")).concat(GATE_SRC), "state.baseParams =");
has("门把 ph 支持面读自 RESIZE_PH（不是自己抄一份名单）", GATE_SRC, "RESIZE_PH");
has("门把节点事实读自 classifyResizeNodes（不是自己抄一份 class 表）", GATE_SRC, "classifyResizeNodes(");
lacks("门里不写死任何缩放 class 名", GATE_SRC, "ImageResizeKJv2");

console.log("  占位符语义（七枚 ph 的提示指向节点自己的取值域，不在插件里立全局枚举）");
for (const ph of RESIZE_PH) {
	ok(typeof PLACEHOLDER_HINTS[ph] === "string" && PLACEHOLDER_HINTS[ph] !== "", `PLACEHOLDER_HINTS[${ph}] 是一条说明`);
	has(`${ph} 的提示说明取值来自节点本身`, PLACEHOLDER_HINTS[ph], "node");
}
has("resize_mode 的提示给出中性名", PLACEHOLDER_HINTS.resize_mode, "keep_aspect");
has("resize_mode 的提示说清映射是按节点走的（插件不立全局枚举）", PLACEHOLDER_HINTS.resize_mode, "mapped per node");
for (const literal of ["lanczos", "pillarbox_blur", "nvidia_rtx_vsr"]) {
	lacks(`插件侧提示里没有 class 专属字面量 ${literal}`, RESIZE_PH.map((ph) => PLACEHOLDER_HINTS[ph]).join("|"), literal);
}

/* ================================================================ §1 支持面透传（真实 store 条目） */

console.log("§1 支持面：classifyResizeNodes 的事实原样进 state.resize，不另拼一套知识");

const fixtureStore = createWorkflowStore(FIXTURE_STORE_DIR, { log: () => {} });
const kjEntry = fixtureStore.get("qwen2.1");
const kjGraph = fixtureStore.graphOf("qwen2.1");
ok(kjEntry !== null && kjEntry !== undefined, "fixture store 里有 qwen2.1（kind=image，#490 是 ImageResizeKJv2）");
eq("fixture 条目 kind", kjEntry.kind, "image");
const kjGenerated = autoBind(kjGraph, "image");
const kjStoredKept = (kjEntry.bindings ?? []).every((stored) => kjGenerated.some((g) => g.node === stored.node && g.input === stored.input));
ok(kjStoredKept, "R23 之后 autoBind 出来的绑定表包含该条目存量的每一条绑定（旧绑定一条不丢）");

const kjState = gate({ kind: "image", graph: kjGraph, bindings: kjGenerated, baseParams: { prompt: "a tabby cat", resize_algorithm: "lanczos", resize_mode: "pad", resize_multiple_of: 8 }, params: {} });
const kjNode = kjState.resize.nodes.find((n) => n.class === "ImageResizeKJv2");
ok(kjNode !== undefined, "state.resize.nodes 里有 #490 ImageResizeKJv2 这一行");
eq("这一行的 node id", kjNode.node, "490");
eq("tier=known（白名单 class，不是按名猜的 family）", kjNode.tier, "known");
eq("bindable=true", kjNode.bindable, true);
eq("支持的 ph 就是 R23 能绑的那三枚（width/height 已被连线占掉）", kjNode.supported, ["resize_algorithm", "resize_mode", "resize_multiple_of"]);
eq("算法序列是这条 class 自己的六档", kjNode.algorithms, ["nearest-exact", "bilinear", "area", "bicubic", "lanczos", "nvidia_rtx_vsr"]);
eq("模式选项是这条 class 自己的八档字面量", kjNode.modeOptions, ["stretch", "resize", "pad", "pad_edge", "pad_edge_pixel", "crop", "pillarbox_blur", "total_pixels"]);
eq("中性模式名表随节点走：只列这条 class 真有的那几档", kjNode.modeNames, ["stretch", "keep_aspect", "pad", "crop", "total_pixels", "letterbox"]);
eq("插件侧的中性名全集是七档（KJv2 没有 fill，所以它那份少一档）", RESIZE_MODE_NAMES, ["stretch", "keep_aspect", "pad", "crop", "total_pixels", "letterbox", "fill"]);
ok(kjNode.modeNames.every((name) => RESIZE_MODE_NAMES.includes(name)), "节点那份中性名是全集的子集（不发明新中性名）");
const pByName = new Map(kjNode.params.map((p) => [p.name, p]));
ok(pByName.get("width")?.wired === true, "width 报成已连线（wired），所以不提供它的 ph");
ok(pByName.get("height")?.wired === true, "height 同上");
eq("divisible_by 的范围随节点报出（0..512，工作流里的现值 1）", [pByName.get("divisible_by")?.min, pByName.get("divisible_by")?.max, pByName.get("divisible_by")?.authored], [0, 512, 1]);
eq("keep_proportion 的现值也报出来（面板/模型能看到工作流里写的是什么）", pByName.get("keep_proportion")?.authored, "crop");
eq("bound 三行就是这次用到的 ph", phsOf(kjState.resize.bound), ["resize_algorithm", "resize_mode", "resize_multiple_of"]);
ok(kjState.resize.bound.every((r) => r.willWrite === true), "这一发供到了值的绑定行标 willWrite=true（透明地告诉模型这次会写）");
ok(kjState.resize.bound.every((r) => r.recognized === true), "已收录 class 的绑定行标 recognized=true");
const kjPartial = gate({ kind: "image", graph: kjGraph, bindings: kjGenerated, baseParams: { prompt: "a tabby cat", resize_algorithm: "lanczos" }, params: {} });
eq("只供到一枚时，其余两行如实标 willWrite=false（不猜值、不写默认）", kjPartial.resize.bound.map((r) => [r.ph, r.willWrite]), [["resize_algorithm", true], ["resize_mode", false], ["resize_multiple_of", false]]);
eq("这次没有多余提示", kjState.resize.notes, []);
eq("事实可 JSON 化（HTTP 路由/面板要能把它们原样带出去）", JSON.parse(JSON.stringify(kjState.resize)), kjState.resize);

const goohaiEntry = fixtureStore.get("Qwen-2.1");
ok(goohaiEntry !== null && goohaiEntry !== undefined, "fixture store 里有 Qwen-2.1（kind=outpaint）");
const goohaiGraph = fixtureStore.graphOf("Qwen-2.1");
const goohaiState = gate({ kind: "outpaint", graph: goohaiGraph, bindings: goohaiEntry.bindings ?? [], baseParams: { pad_left: 20, max_side: 5120, multiple: 32 }, params: {} });
const goohaiNode = goohaiState.resize.nodes[0];
eq("孤海缩放条也进支持面（模型看得见它存在）", goohaiNode.class, "图像缩放V2_孤海");
eq("tier=known", goohaiNode.tier, "known");
eq("但 bindable=false（外补几何链在运行期写它的缩放档）", goohaiNode.bindable, false);
has("bindNote 说清为什么不绑", goohaiNode.bindNote, "外补几何链");
eq("不绑的条 supported 为空（不给出绑不上的 ph）", goohaiNode.supported, []);
eq("这条的现有几何绑定仍在绑定表里，且没有被缩放 ph 抢走", w(goohaiEntry.bindings).filter((row) => row.startsWith("5.")), ["5.整除数->multiple"]);

console.log("  回执字段名（index.js 只要接上就有的那几枚，加法字段不动别人）");
const pickAnchorAt = RT_SRC.indexOf("F-37: same discipline for the selection note");
// 起点要用【最后一次】出现的标记：同一句 0.9.10 需求①（R1.e）注释在 PLACEHOLDER_HINTS（:148）、
// 支持面小工具（:3811）与步骤本体（:4447）里都出现过，第一次出现离回执块有十万多字符。
const resultSrc = RT_SRC.slice(RT_SRC.lastIndexOf("0.9.10 需求①（R1.e）", pickAnchorAt), pickAnchorAt);
ok(resultSrc.length > 100 && resultSrc.includes("result.resizeNodes"), "回执缩放块被切到（注释到下一条 F-37 为止）");
has("result.resizeNodes 来自 state.resize.nodes", resultSrc, "result.resizeNodes = resize.nodes");
has("result.resizeBindings 来自 state.resize.bound", resultSrc, "result.resizeBindings = resize.bound");
has("result.resizeNotes 来自 state.resize.notes", resultSrc, "result.resizeNotes = resize.notes");
has("result.resizeNote 是 notes 的合并串（和 upscaleNote / outpaintNote 同一个形状）", resultSrc, 'result.resizeNote = resize.notes.join("；")');
eq("缩放块只有一处 state.resize 判定（不会重复塞字段）", countOf(resultSrc, "state.resize !== undefined"), 1);
has("nodes 为空时不塞 resizeNodes", resultSrc, "resize.nodes.length > 0");
has("bound 为空时不塞 resizeBindings", resultSrc, "resize.bound.length > 0");
has("notes 为空时不塞 resizeNotes / resizeNote", resultSrc, "resize.notes.length > 0");
// F-M1（T20）在这一块里多投影一枚 result.resizeStaleBindings（落不下去的绑定行），
// 所以切块从 900 涨到 1100 这一格；上限仍然钉着，防的是「顺手往回执块里塞别的无关字段」。
has("stale 行投影成 result.resizeStaleBindings（F-M1：机器可读那份，不靠散文）", resultSrc, "result.resizeStaleBindings = resize.stale");
has("stale 为空时不塞这个字段（跟缩放无关的一发，回执逐字节不变）", resultSrc, "resize.stale.length > 0");
eq("落不下去的行不会被塞回 resizeBindings", countOf(resultSrc, "resizeBindings = resize.stale"), 0);
ok(resultSrc.length < 1100, `缩放块是被精确切出来的（${resultSrc.length} 字符）`);

/* ================================================================ §2 六个 kind 的提交路径 */

console.log("§2 提交路径：六个 kind 都真到 /prompt，落到 wire 上的缩放值带类型");

const cases = [
	{
		kind: "image",
		label: "generate（文生图）",
		graph: KJ(),
		bindings: [b(11, "upscale_method", "resize_algorithm"), b(11, "keep_proportion", "resize_mode"), b(11, "divisible_by", "resize_multiple_of"), b(40, "seed", "seed")],
		baseParams: { prompt: "a tabby cat", negative: "blurry", resize_algorithm: "lanczos", resize_mode: "pad", resize_multiple_of: 8 },
		fullParams: { prompt: "a tabby cat", negative: "blurry", seed: 7, resize_algorithm: "lanczos", resize_mode: "pad", resize_multiple_of: 8 },
		check(submitted) {
			eq("image：INT divisible_by 收到 number 8", submitted["11"].inputs.divisible_by, 8);
			eq("image：中性名 pad 已换成本条 class 的字面量", submitted["11"].inputs.keep_proportion, "pad");
			eq("image：算法是本条 class 的字面量", submitted["11"].inputs.upscale_method, "lanczos");
			eq("image：非缩放的 seed 仍是 number", submitted["40"].inputs.seed, 7);
		},
	},
	{
		kind: "edit",
		label: "edit（全图编辑）",
		graph: WAS,
		bindings: [b(11, "width", "resize_width"), b(11, "height", "resize_height"), b(11, "interpolation", "resize_algorithm"), b(11, "method", "resize_mode"), b(11, "multiple_of", "resize_multiple_of"), b(40, "denoise", "denoise")],
		baseParams: { prompt: "repaint the bench", resize_width: 1280, resize_height: 720, resize_algorithm: "lanczos", resize_mode: "keep_aspect", resize_multiple_of: 16 },
		fullParams: { prompt: "repaint the bench", denoise: 0.6, resize_width: 1280, resize_height: 720, resize_algorithm: "lanczos", resize_mode: "keep_aspect", resize_multiple_of: 16 },
		check(submitted) {
			eq("edit：width 是 number（不是字符串）", submitted["11"].inputs.width, 1280);
			eq("edit：height 是 number", submitted["11"].inputs.height, 720);
			eq("edit：keep_aspect → ImageResize+ 自己的 \"keep proportion\"", submitted["11"].inputs.method, "keep proportion");
			eq("edit：multiple_of 是 number 16", submitted["11"].inputs.multiple_of, 16);
			eq("edit：denoise 仍是 number，没被缩放链搅动", submitted["40"].inputs.denoise, 0.6);
		},
	},
	{
		kind: "inpaint",
		label: "inpaint（局部重绘）",
		graph: INPAINT_GRAPH,
		bindings: [b(11, "width", "resize_width"), b(11, "height", "resize_height"), b(11, "upscale_method", "resize_algorithm"), b(12, "image", "mask_name")],
		baseParams: { prompt: "a wooden bench", mask_name: "mask.png", resize_width: 1024, resize_height: 1024, resize_algorithm: "bicubic" },
		fullParams: { prompt: "a wooden bench", mask_name: "mask.png", resize_width: 1024, resize_height: 1024, resize_algorithm: "bicubic" },
		check(submitted) {
			eq("inpaint：缩放 width 是 number", submitted["11"].inputs.width, 1024);
			eq("inpaint：蒙版槽仍按 mask_name 绑着（缩放没抢蒙版输入）", submitted["12"].inputs.image, "mask.png");
			eq("inpaint：算法字面量落对", submitted["11"].inputs.upscale_method, "bicubic");
		},
	},
	{
		kind: "outpaint",
		label: "outpaint（外补）",
		graph: goohaiGraph,
		bindings: goohaiEntry.bindings ?? [],
		baseParams: { prompt: "extend the coastline", multiple: 64 },
		fullParams: { prompt: "extend the coastline", multiple: 64, pad_left: 20, pad_right: 20, pad_top: 42, pad_bottom: 28, pad_unit: "percent", max_side: 5120 },
		check(submitted) {
			eq("outpaint：孤海条的 整除数 收到 number（既有 multiple 绑定在 runtime 里真落对）", submitted["5"].inputs["整除数"], 64);
			eq("outpaint：孤海条没有被塞进任何 resize_* 档（几何链归 outpaint 步）", Object.keys(submitted["5"].inputs).filter((k) => /^resize_/.test(k)), []);
			eq("outpaint：画布档仍在 #49（外补语义不回归）", [submitted["49"].inputs["左"], submitted["49"].inputs["最大输出长边"]], [20, 5120]);
		},
	},
	{
		kind: "upscale",
		label: "upscale（高清放大）",
		graph: { ...PIXELS, "12": { class_type: "ImageScaleBy", inputs: { upscale_method: "area", image: ["10", 0], scale_by: 1.0 } } },
		bindings: [b(10, "image", "image_name"), b(12, "scale_by", "target_mult"), b(11, "megapixels", "target_mp"), b(12, "upscale_method", "resize_algorithm")],
		baseParams: { image_name: "in.png", target_mult: 2.5, target_mp: 8.2944, resize_algorithm: "area" },
		fullParams: { image_name: "in.png", target_mult: 2.5, target_mp: 8.2944, resize_algorithm: "area" },
		check(submitted) {
			eq("upscale：target_mult 落进 scale_by 时保持 number", submitted["12"].inputs.scale_by, 2.5);
			eq("upscale：target_mp 落进 megapixels（R22 的复用仍在）", submitted["11"].inputs.megapixels, 8.2944);
			eq("upscale：R23 的算法档也落进同一张图", submitted["12"].inputs.upscale_method, "area");
		},
	},
	{
		kind: "video",
		label: "video（生视频）",
		graph: VIDEO_GRAPH,
		bindings: [b(10, "image", "image_name"), b(11, "width", "resize_width"), b(11, "height", "resize_height"), b(11, "upscale_method", "resize_algorithm"), b(120, "value", "upscale"), b(130, "value", "stage1_steps")],
		baseParams: { prompt: "a cat walking", image_name: "in.png", resize_width: 1536, resize_height: 1024, resize_algorithm: "bilinear", upscale: 2, stage1_steps: 12 },
		fullParams: { prompt: "a cat walking", image_name: "in.png", resize_width: 1536, resize_height: 1024, resize_algorithm: "bilinear", upscale: 2, stage1_steps: 12 },
		check(submitted) {
			eq("video：缩放档落进 ImageResizeKJv2 且是 number", submitted["11"].inputs.width, 1536);
			eq("video：height 是 number", submitted["11"].inputs.height, 1024);
			eq("video：算法落对", submitted["11"].inputs.upscale_method, "bilinear");
			eq("video：一采 upscale 仍是 number（R16 的 stage 规则没被缩放链抢走）", submitted["120"].inputs.value, 2);
			eq("video：stage1_steps 仍是 number", submitted["130"].inputs.value, 12);
			lacks("video：没有任何 ph 被塞进隐式放大的输入名", Object.keys(submitted["120"].inputs).join(","), "resize_");
		},
	},
];

for (const testCase of cases) {
	let run = null;
	let error = null;
	try {
		run = await submitThrough(testCase);
	} catch (cause) {
		error = cause instanceof Error ? cause : new Error(String(cause));
	}
	ok(error === null, `${testCase.label}：门 + 提交半边 + POST /prompt 全程没抛错${error === null ? "" : ` —— ${error.message}`}`);
	if (error === null) {
		eq(`${testCase.label}：/prompt 被命中一次`, run.server.promptHits(), 1);
		eq(`${testCase.label}：拿到 prompt_id`, run.promptId, "t7-1");
		testCase.check(run.submitted);
		ok(run.state.resize !== undefined, `${testCase.label}：state.resize 存在（支持面已收集）`);
		lacks(`${testCase.label}：这次没有「参数没写进去」的杂音`, (run.state.resize?.notes ?? []).join("|"), "没有写进工作流");
	}
}

const videoNodes = gate({ kind: "video", graph: VIDEO_GRAPH, bindings: cases[5].bindings, baseParams: { resize_width: 1536 } });
ok(
	videoNodes.resize.nodes.every((n) => n.class !== "MinimaxH3LatentUpscaler3D"),
	"video：隐式 latent 放大族（MinimaxH3LatentUpscaler3D）不进缩放节点表 —— R16 的两段式语义与它自己的 upscale/stage1_steps 归旧规则",
);

console.log("  真实 shipped 视频图：与缩放无关的条目在 runtime 里一字不变");
const videoShipped = shipped("workflows/minimax-h3-video.json");
const videoShippedBindings = autoBind(videoShipped, "video");
const videoShippedState = gate({ kind: "video", graph: videoShipped, bindings: videoShippedBindings, baseParams: { prompt: "a cat walking", upscale: 2, stage1_steps: 8 } });
eq("shipped 视频图里没有任何 resize_* 绑定", phsOf(videoShippedBindings).filter((ph) => ph.startsWith("resize_")), []);
ok(videoShippedState.resize === undefined, "门对完全无关的条目提前退出：state.resize 根本不建（回执与 0.9.9 字节一字不变）");
eq("门没有改动这张图的一个字节", JSON.stringify(videoShippedState.graph), JSON.stringify(videoShipped));

/* ================================================================ §3 报错路径 */

console.log("§3 报错路径：非法值在 prepare 就抛，/prompt 一次没碰，真图一字未改");

async function rejected(label, spec, ...subs) {
	const server = await fakeComfy();
	const before = JSON.stringify(spec.graph);
	try {
		await submitThrough({ ...spec, fullParams: spec.baseParams });
		ok(false, `${label} —— 竟然提交成功了`);
	} catch (error) {
		checkError(label, error, subs);
	} finally {
		await server.close();
	}
	eq(`${label}：/prompt 命中数`, server.promptHits(), 0);
	eq(`${label}：交进去的图字节未变`, JSON.stringify(spec.graph), before);
}

await rejected(
	"非法枚举：essentials 只有四档，area 不在其中",
	{
		kind: "image",
		graph: ESSENTIALS,
		bindings: [b(11, "resampling", "resize_algorithm"), b(11, "resize_width", "resize_width")],
		baseParams: { resize_algorithm: "area", resize_width: 1024 },
	},
	"缩放参数被拒绝", "没有向 ComfyUI 交任何东西", "#11 Image Resize", "must be one of", "lanczos", "nearest", "bilinear", "bicubic",
);

await rejected(
	"越界：核心 ImageScale 的 width 上限 16384",
	{
		kind: "edit",
		graph: CORE,
		bindings: [b(11, "width", "resize_width")],
		baseParams: { resize_width: 20000 },
	},
	"缩放参数被拒绝", "16384", "#11 ImageScale",
);

await rejected(
	"布尔直塞 INT",
	{
		kind: "image",
		graph: CORE,
		bindings: [b(11, "width", "resize_width")],
		baseParams: { resize_width: true },
	},
	"must be a number, not the boolean",
);

await rejected(
	"乱字符串直塞 INT",
	{
		kind: "image",
		graph: CORE,
		bindings: [b(11, "width", "resize_width")],
		baseParams: { resize_width: "abc" },
	},
	"must be a number",
);

await rejected(
	"中性名在这条 class 没有对应档（核心 crop 只有 disabled/center）",
	{
		kind: "image",
		graph: CORE,
		bindings: [b(11, "crop", "resize_mode")],
		baseParams: { resize_mode: "keep_aspect" },
	},
	"keep_aspect", "must be one of", "disabled", "center",
);

await rejected(
	"算法串到别的 class 的词表上（nvidia_rtx_vsr 只有 KJv2 有）",
	{
		kind: "image",
		graph: CORE,
		bindings: [b(11, "upscale_method", "resize_algorithm")],
		baseParams: { resize_algorithm: "nvidia_rtx_vsr" },
	},
	"must be one of", "nearest-exact", "lanczos",
);

console.log("  但 COMBO 对齐档位不是报错，是贴到该节点自己的档");
const luGraph = clone(LAYER);
const luRun = await submitThrough({
	kind: "image",
	graph: luGraph,
	bindings: [b(11, "round_to_multiple", "resize_multiple_of"), b(11, "scale_to_side", "resize_scale_side"), b(11, "fit", "resize_mode")],
	baseParams: { resize_multiple_of: 7, resize_scale_side: "shortest", resize_mode: "keep_aspect" },
	fullParams: { resize_multiple_of: 7, resize_scale_side: "shortest", resize_mode: "keep_aspect" },
});
eq("LayerUtility round_to_multiple：7 被贴到 \"8\"（COMBO 里没有 7）", luRun.submitted["11"].inputs.round_to_multiple, "8");
eq("LayerUtility scale_to_side：shortest 是它自己的字面量", luRun.submitted["11"].inputs.scale_to_side, "shortest");
eq("LayerUtility fit：keep_aspect → letterbox", luRun.submitted["11"].inputs.fit, "letterbox");
eq("这一路 /prompt 只命中一次", luRun.server.promptHits(), 1);

console.log("  未收录的 class：只绑同名输入，枚举不猜、也不误抛");
const vendorRun = await submitThrough({
	kind: "image",
	graph: VENDOR,
	bindings: [b(11, "width", "resize_width"), b(11, "method", "resize_algorithm"), b(11, "unknown_widget", "resize_mode")],
	baseParams: { resize_width: 1280, resize_algorithm: "anything", resize_mode: "whatever" },
	fullParams: { resize_width: 1280, resize_algorithm: "anything", resize_mode: "whatever" },
});
eq("vendor：width 仍归一化成 number", vendorRun.submitted["11"].inputs.width, 1280);
eq("vendor：读不到取值域的 COMBO 原样透传（插件不发明取值）", vendorRun.submitted["11"].inputs.method, "anything");
eq("vendor：图里不存在的输入被 applyBindings 跳过（不凭空造 widget）", Object.keys(vendorRun.submitted["11"].inputs).sort(), ["height", "image", "method", "width"]);
ok(!Object.keys(vendorRun.submitted["11"].inputs).includes("unknown_widget"), "unknown_widget 这个不存在的输入没有被造出来");
eq("vendor：节点被报成 family/unknown（支持面诚实承认不认识）", [vendorRun.state.resize.nodes[0].tier, vendorRun.state.resize.nodes[0].family], ["family", "unknown"]);

console.log("  负控：target_* 的窗口归 upscale-target 那一步，门不重复判（只留一处出口）");
const targetRun = gate({
	kind: "upscale",
	graph: clone(PIXELS),
	bindings: [b(11, "megapixels", "target_mp")],
	baseParams: { target_mp: 99, target_mult: 99 },
});
ok(targetRun.resize.bound.some((row) => row.ph === "target_mp"), "target_mp 绑定行仍被门看见（透明）");
eq("门没有对 target_mp 抛错（它自己的窗口在 upscale-target）", targetRun.resize.notes.filter((n) => n.includes("target_mp")), []);

/* ================================================================ §4 重试路径 = 同一条门 */

console.log("§4 重抽（retry）走同一条门，不存在第二条实现");

const retrySrc = readFileSync(new URL("../lib/routes/retry.js", import.meta.url), "utf8");
has("重抽路由把请求交回工具自己的 execute 路径", retrySrc, "dispatch({");
lacks("重抽路由自己不碰 /prompt", retrySrc, "submitPrompt(");
lacks("重抽路由自己不碰 applyBindings", retrySrc, "applyBindings(");
lacks("重抽路由里没有第二处缩放校验", retrySrc, "resize_");

let firstShot = null;
let secondShot = null;
try {
	firstShot = gate({ kind: "image", graph: clone(CORE), bindings: [b(11, "width", "resize_width"), b(11, "upscale_method", "resize_algorithm")], baseParams: { resize_width: "1024", resize_algorithm: "area" } });
	secondShot = gate({ kind: "image", graph: clone(CORE), bindings: [b(11, "width", "resize_width"), b(11, "upscale_method", "resize_algorithm")], baseParams: { resize_width: "1024", resize_algorithm: "area" } });
} catch (error) {
	ok(false, `连跑两次门不应该抛错 —— ${error.message}`);
}
eq("同一发跑两遍，支持面逐字相同（重抽不会攒出第二行）", JSON.stringify(firstShot.resize), JSON.stringify(secondShot.resize));
eq("第二遍也不会重复追加提示", secondShot.resize.notes, []);
throwsWith(
	"非法值重抽照样在门里抛（第二次也一样拦下）",
	() => gate({ kind: "image", graph: clone(CORE), bindings: [b(11, "width", "resize_width")], baseParams: { resize_width: 20000 } }),
	"缩放参数被拒绝", "16384",
);

const perDrawGraph = clone(CORE);
const perDrawBindings = [b(11, "width", "resize_width")];
const perDrawState = gate({ kind: "image", graph: perDrawGraph, bindings: perDrawBindings, baseParams: { resize_width: 1024 } });
for (const draw of [1, 2]) {
	const attemptState = {
		kind: "image",
		entry: perDrawState.entry,
		graph: perDrawState.graph,
		fullParams: { resize_width: draw === 1 ? 1024 : "2048" },
		explicitSize: false,
	};
	await runSteps([RUN_ATTEMPT_STEPS[0], RUN_ATTEMPT_STEPS[2]], attemptState);
	eq(`每一抽都独立归一化（第 ${draw} 抽）`, attemptState.injected["11"].inputs.width, draw === 1 ? 1024 : 2048);
}
eq("门本身跑两遍不会把 state.resize 撑大", perDrawState.resize.bound.length, 1);

/* ================================================================ §5 与 R7（temp 落盘重命名）共存 */

console.log("§5 与 T5（R7 temp 落盘重命名）共存：两边互不越界");

has("R7 的落盘改名仍挂在四处", RT_SRC, "applyTempSinkLandedName(");
ok(countOf(RT_SRC, "applyTempSinkLandedName(") >= 5, "定义 + 四处调用点都还在（我没顺手改 R7）");
has("R7 的 temp sink 判定还在", RT_SRC, "isPluginTempSinkNode(");
const sinkGraph = {
	...PIXELS,
	"60": { class_type: "PreviewImage", inputs: { images: ["11", 0] }, properties: { dshTempSink: true, node_id: "60" } },
};
const sinkBefore = JSON.stringify(sinkGraph);
const sinkState = gate({ kind: "upscale", graph: sinkGraph, bindings: [b(11, "megapixels", "target_mp"), b(11, "upscale_method", "resize_algorithm")], baseParams: { target_mp: 8.2944, resize_algorithm: "lanczos" } });
eq("缩放门从不改真图：带 temp sink 的图字节一字不变", JSON.stringify(sinkState.graph), sinkBefore);
eq("upscale kind 下 megapixels 复用 target_mp（R22 的复用仍在，不新增第二枚总像素 ph）", sinkState.resize.nodes[0].supported, ["resize_algorithm", "target_mp"]);
eq("sink 节点的 properties 未被触碰", sinkState.graph["60"].properties.dshTempSink, true);

/* ============================================ §6 回执渲染：三段字段投影成一行散文（T17 收尾） */

console.log("§6 回执渲染：result.resize* 投影成一行「缩放事实」；无字段/脏字段的一发逐字节不变");

const IDX_SRC = readFileSync(new URL("../index.js", import.meta.url), "utf8");
has("渲染函数只有一处定义", IDX_SRC, "export function resizeFactNote(value) {");
eq("index.js 里 resizeFactNote 只出现三处（定义 + 那段注释 + extras 那一格 ⇒ 出口唯一）", countOf(IDX_SRC, "resizeFactNote"), 3);
has("extras 那一格的位置与五份段序钉同一份字面（upscaleFactNote 之后、note 之前）", IDX_SRC, "upscaleFactNote(value), resizeFactNote(value), note, delivery,");

for (const dirty of [undefined, null, "x", 7, [], {}, { resizeNodes: [], resizeBindings: [], resizeNotes: [] }, { resizeNodes: "x", resizeBindings: [null, 3], resizeNotes: [1, ""], resizeNote: {} }]) {
	eq(`空/脏字段不占段（${JSON.stringify(dirty) ?? String(dirty)}）`, resizeFactNote(dirty), "");
}

const factFields = {
	resizeNodes: [
		{ node: "11", class: "ImageResizeKJv2", tier: "known", bindable: true, supported: ["resize_algorithm", "resize_width"], algorithms: ["lanczos/bicubic", "nearest"], modeOptions: ["keep_size", "resize"], modeNames: ["keep_aspect", "stretch"], sideOptions: ["longest_edge"] },
		{ node: "49", class: "图像缩放V2_孤海", tier: "known", bindable: false, bindNote: "这条的缩放输入由外补那一步在运行期直插", supported: [] },
	],
	resizeBindings: [
		{ node: "11", input: "width", ph: "resize_width", class: "ImageResizeKJv2", value: 1024, willWrite: true, recognized: true },
		{ node: "11", input: "upscale_method", ph: "resize_algorithm", class: "ImageResizeKJv2", value: null, willWrite: false, recognized: true },
	],
	resizeNotes: ["这次的 resize_mode 没有写进工作流"],
};
const factLine = resizeFactNote(factFields);
ok(factLine.startsWith("缩放事实：") && factLine.endsWith("。"), "一行以「缩放事实：」起、句号收尾（与 C1/0.9.9 那两族事实段同一形态）");
ok(!factLine.includes("\n"), "整行单行（extras 是 join(\" \")，多行会把行数钉挤乱）");
ok(!/[/\\]/.test(factLine), `整行不含 / 或 \\（客户端 parseSavedPaths 会把带路径分隔符的散文读成伪产物；实得 ${factLine}）`);
has("会写值的绑定打印成 #节点.输入 ← {{ph}}=带类型的值", factLine, "#11.width ← {{resize_width}}=1024");
has("绑了但这次没给值的行单独一段（不误报成「这次写了」）", factLine, "绑了但这次没给值（工作流里保持条目现值）#11.upscale_method ← {{resize_algorithm}}");
has("节点支持面带着 class 与【该节点自己的】算法/模式/中性名/边清单", factLine, "缩放节点 #11 ImageResizeKJv2（可绑 resize_algorithm、resize_width；算法 lanczos、bicubic、nearest；模式 keep_size、resize；中性名 keep_aspect、stretch；边 longest_edge）");
has("bindable:false 的节点把 bindNote 端出来，而不是给一份可绑清单当承诺", factLine, "#49 图像缩放V2_孤海（可绑 无；这条的缩放输入由外补那一步在运行期直插）");
has("未绑走的 ph 以「缩放说明」点名（模型这才知道要在面板里绑）", factLine, "缩放说明 这次的 resize_mode 没有写进工作流");
ok(factLine.indexOf("这次写进图") < factLine.indexOf("绑了但这次没给值"), "段序：写进图 在 未给值 之前");
ok(factLine.indexOf("绑了但这次没给值") < factLine.indexOf("缩放节点"), "段序：绑定行 在 支持面之前");
ok(factLine.indexOf("缩放节点") < factLine.indexOf("缩放说明"), "段序：支持面 在 说明之前");
const onlyNote = resizeFactNote({ resizeNote: "只给了单数那一条说明" });
has("resizeNotes 缺席时退回 resizeNote（两个字段都认，不重复造）", onlyNote, "缩放说明 只给了单数那一条说明");
eq("只有说明字段时也只出一行", onlyNote, "缩放事实：缩放说明 只给了单数那一条说明。");

const bareReceipt = { workflow: "resize-probe", kind: "upscale", files: [], fileSeeds: [], attempts: 1, draws: 1, failures: [], attachments: [] };
const baseText = drawSummary(bareReceipt);
eq("三段字段是空数组 ⇒ 回执逐字节不变（与缩放无关的一发不受本次渲染改动影响）", drawSummary({ ...bareReceipt, resizeNodes: [], resizeBindings: [], resizeNotes: [] }), baseText);
eq("三段字段是脏值 ⇒ 回执逐字节不变（脏值不打印、不占段）", drawSummary({ ...bareReceipt, resizeNodes: "x", resizeBindings: [null, 3], resizeNotes: [1, ""], resizeNote: {} }), baseText);
const withFacts = drawSummary({ ...bareReceipt, ...factFields });
eq("有字段时整条回执只多出那一格 + 一个分隔空格（别处一字未动）", withFacts.replace(`${factLine} `, ""), baseText);
ok(withFacts !== baseText && withFacts.includes("缩放事实："), "确实多出来了（不是 replace 兜圈子的空验证）");

/* ============================================================ §7 F-M1：过期绑定行不冒充「这次写进图」（T20 修复） */

console.log("§7 F-M1：绑到不存在节点 / 拼错输入名的绑定行，不冒充写值并点名那条行");

/* T10 复核 F-M1（medium）：条目里那条 99.width→resize_width 在这张图里落不下去（applyBindings 到了
 * `(input in target.inputs)` 那格就 continue，什么都不写），而门当时把 willWrite 判成「值在手」，
 * 于是回执打印成「这次写进图 #99.width ← {{resize_width}}=1536」——一句假话。这一节钉三件事：
 *   ① 门的落点判据与 applyBindings 那一格同形（节点在图里 && 该行 input 在那节点的 inputs 里）；
 *   ② 落不下去的行不进 bound（index.js 两个分支对它都是假话），另存 stale 数组并出一条点名说明；
 *   ③ 落得下的行照旧会写值、脏图字节照旧不动、门照旧不抛。 */
{
	const staleGate = (spec) => {
		const before = JSON.stringify(spec.graph);
		let state = null;
		let thrown = null;
		try {
			state = gate(spec);
		} catch (error) {
			thrown = error;
		}
		ok(thrown === null, `过期绑定行不能让门抛错（跑图不受影响）：${thrown === null ? "" : thrown.message}`);
		eq("过期绑定行也不改这张图的字节", JSON.stringify(spec.graph), before);
		return state;
	};
	const rows = (list) => (Array.isArray(list) ? list : []).map((row) => `${row.node}.${row.input}->${row.ph}${row.willWrite === true ? "(写)" : "(不写)"}`);

	// ① 绑到一个这张图里不存在的节点（条目被重排 / 另存过）
	const gA = KJ();
	const sA = staleGate({ kind: "image", graph: gA, bindings: [b(99, "width", "resize_width")], baseParams: { resize_width: 1536 } });
	eq("① stale 那格把死行端出来", rows(sA.resize.stale), ["99.width->resize_width(不写)"]);
	eq("① 死行的落空原因：图里没有这个节点", sA.resize.stale[0].why, "node-missing");
	eq("① 图里没有 #99 ⇒ class 读不出来，也不冒充已识别", `${sA.resize.stale[0].class}/${sA.resize.stale[0].recognized}`, "null/false");
	eq("① 死行不进 bound（bound 里每一行都会被回执渲染成「这次写进图」或「绑了但没给值」，对它两句都是假话）", sA.resize.bound, []);
	eq("① 点名那条行：说清是哪一行、拦在哪一格", sA.resize.notes.length, 1);
	ok(
		sA.resize.notes[0].includes("#99.width ← {{resize_width}}") && sA.resize.notes[0].includes("过期绑定行") && sA.resize.notes[0].includes("这张图里没有 #99 这个节点"),
		`① 说明要点名行 + 拦在哪一格：${sA.resize.notes[0]}`,
	);
	ok(sA.resize.notes[0].includes("这次给的 1536 因此没有落到这张图的任何输入上"), "① 说明直说这次那个值没落到任何输入上");
	ok(sA.resize.notes[0].includes("这条图里的缩放节点：#11 ImageResizeKJv2"), "① 死行落在不存在的节点上 ⇒ 把这条图里真正的缩放节点端出来当修正方向");
	lacks("① 说明本身不得带「这次写进图」那几个字（否则回执又读出一句假话）", sA.resize.notes[0], "这次写进图");

	// ② 节点在，但输入名拼错（大小写 / 别名都不对）
	const gB = KJ();
	const sB = staleGate({ kind: "image", graph: gB, bindings: [b(11, "wide", "resize_width")], baseParams: { resize_width: 2048 } });
	eq("② stale 那格把死行端出来", rows(sB.resize.stale), ["11.wide->resize_width(不写)"]);
	eq("② 落空原因：该节点没有这个输入名", sB.resize.stale[0].why, "input-missing");
	eq("② 节点本身认得出来（class 仍带着，方便对身份）", `${sB.resize.stale[0].class}/${sB.resize.stale[0].recognized}`, "ImageResizeKJv2/true");
	eq("② 拼错的行同样不进 bound", sB.resize.bound, []);
	ok(sB.resize.notes[0].includes("#11 的输入里没有「wide」这个名字"), `② 说明点名那个不存在的输入名：${sB.resize.notes[0]}`);
	ok(sB.resize.notes[0].includes("它自己的输入名：width、height、upscale_method"), "② 修正方式端的是该节点自己的真实输入名（读的是投影，不是插件猜的清单）");
	ok(sB.resize.notes[0].includes("它能吃的 resize ph：resize_width"), "② 顺带端出该节点能绑哪些 resize ph");

	// ③ 同一个 ph 一条死行 + 一条活行 ⇒ 活行照旧写值，死行只被点名
	const gC = KJ();
	const sC = staleGate({ kind: "image", graph: gC, bindings: [b(99, "width", "resize_width"), b(11, "width", "resize_width")], baseParams: { resize_width: 512 } });
	eq("③ 落得下的那条仍在 bound 里、仍标 willWrite", rows(sC.resize.bound), ["11.width->resize_width(写)"]);
	eq("③ 死行仍单独点名", rows(sC.resize.stale), ["99.width->resize_width(不写)"]);
	ok(sC.resize.notes[0].includes("同一个 ph 这次有别的绑定行接住了"), "③ 说明要说清这个值其实由别的行接住了，别让人以为整条 ph 都失效");

	// ④ 死行 + 这次没有值 ⇒ 不影响跑图，但也要点名（条目里的死行不该无声积累）
	const gD = KJ();
	const sD = staleGate({ kind: "image", graph: gD, bindings: [b(11, "no_such_input", "resize_mode")], baseParams: {} });
	eq("④ 没值的死行也点名", rows(sD.resize.stale), ["11.no_such_input->resize_mode(不写)"]);
	ok(sD.resize.notes[0].includes("这一行这次没有值要写"), `④ 没值时说明要讲清跑图结果不受它影响：${sD.resize.notes[0]}`);

	// ⑤ 回执口径：有死行时【只出说明】，绝不出现「这次写进图」；死行信息经 notes 到模型眼前
	const staleFields = { resizeNodes: sA.resize.nodes, resizeBindings: sA.resize.bound, resizeStaleBindings: sA.resize.stale, resizeNotes: sA.resize.notes };
	const staleText = resizeFactNote(staleFields);
	ok(staleText.includes("缩放说明") && staleText.includes("过期绑定行"), `⑤ 回执把点名说明渲染进「缩放说明」段：${staleText}`);
	lacks("⑤ 这条回执不出现「这次写进图」", staleText, "这次写进图");
	lacks("⑤ 也不出现「绑了但这次没给值」（那是给活行的说法）", staleText, "绑了但这次没给值");
	const mixedText = resizeFactNote({ resizeNodes: sC.resize.nodes, resizeBindings: sC.resize.bound, resizeStaleBindings: sC.resize.stale, resizeNotes: sC.resize.notes });
	has("⑤ 混着活行时写值那格照常打印（真绑定行的口径没被这次修复削掉）", mixedText, "这次写进图 #11.width ← {{resize_width}}=512");
	has("⑤ 混着活行时死行仍被点名", mixedText, "过期绑定行");

	// ⑥ 落点判据同形：门认死的行，applyBindings 也确实一个字节都不写；门认活的行为真写值
	const gE = KJ();
	const written = applyBindings(structuredClone(gE), [b(11, "wide", "resize_width"), b(99, "height", "resize_height"), b(11, "height", "resize_height")], { resize_width: 777, resize_height: 333 });
	eq("⑥ applyBindings 对两条死行 continue（#11 没有 wide、图里没有 #99），只写落得下的那条", `${written["11"].inputs.width}/${written["11"].inputs.height}`, "1024/333");
	eq("⑥ 未绑的 ph 不会自己找出落点（resize_width=777 因为没有落得下的行而整个没写）", written["11"].inputs.width, 1024);
	const sF = staleGate({ kind: "image", graph: clone(KJ()), bindings: [b(11, "wide", "resize_width")], baseParams: { resize_width: 777 } });
	eq("⑥ 门判死的行，applyBindings 同样不写（两边同判据，不是各写一套）", sF.resize.stale.map((row) => `${row.node}.${row.input}`), ["11.wide"]);

	// ⑦ 源钉：判据写在 runtime 一处、字段名与 index.js 的读法同源，且不把死行塞回 bound
	// ⑧（先跑端到端，再回头钉源码）条目里带着死行的一发仍然照跑，且那个值一个字都没写进图
	const runG = KJ();
	const runBefore = JSON.stringify(runG);
	const ran = await submitThrough({
		kind: "image",
		graph: runG,
		bindings: [b(99, "width", "resize_width"), b(11, "height", "resize_height")],
		baseParams: { prompt: "a cat", resize_width: 1536, resize_height: 480 },
		fullParams: { prompt: "a cat", seed: 7, resize_width: 1536, resize_height: 480 },
	});
	eq("⑧ 死行不拦跑图：/prompt 照常交出去（F-M1 的修复不许把一条死行变成一次失败）", ran.promptId, "t7-1");
	eq("⑧ 落得下的行照常写值（验收③：真绑定行的口径没被削掉）", ran.submitted["11"].inputs.height, 480);
	eq("⑧ 死行那个 ph 没落地：#11.width 保持条目现值", ran.submitted["11"].inputs.width, 1024);
	ok(!JSON.stringify(ran.submitted).includes("1536"), "⑧ 整张交上去的图里找不到 1536（不是只断了某一格）");
	eq("⑧ 原图字节不变", JSON.stringify(ran.state.graph), runBefore);
	eq("⑧ 跑图成功不等于死行消失：它仍在 stale 里，也仍在 notes 里", ran.state.resize.stale.map((row) => `${row.node}.${row.input}`), ["99.width"]);
	ok(ran.state.resize.notes.some((line) => line.includes("过期绑定行")), "⑧ 这一发的说明里点名了那条死行");

	// ⑦ 源钉：判据写在 runtime 一处、字段名与 index.js 的读法同源，且不把死行塞回 bound
	has("落点判据住在 runtime 的一个具名函数里（不是步骤里现拼的一段条件）", RT_SRC, "function resizeStaleWhy(binding, graph) {");
	has("门的 bound 只由落得下的行组成", GATE_SRC, "relevant.filter((binding) => !staleWhy.has(binding))");
	has("死行另存一格（不进 bound）", GATE_SRC, "stale: relevant");
	has("那一格的成员就是判据认下来的行", GATE_SRC, ".filter((binding) => staleWhy.has(binding))");
	has("死行那一格的 willWrite 写死 false（判据落不下去就不可能写值，不靠值在不在手）", GATE_SRC, "why: staleWhy.get(binding),");
	has("结果里把死行投影成 result.resizeStaleBindings", RT_SRC, "result.resizeStaleBindings = resize.stale");
	has("点名函数在 runtime 一处", RT_SRC, "function resizeStaleNote(");
	lacks("点名函数不写「这次写进图」", RT_SRC.slice(RT_SRC.indexOf("function resizeStaleNote("), RT_SRC.indexOf("function resizeStaleNote(") + 2400), "这次写进图");
	eq("落点判据在 runtime 里只有一处定义", countOf(RT_SRC, "function resizeStaleWhy("), 1);
	eq("resize-bindings 那一步里只调用它一次（判据不复制成第二份）", countOf(GATE_SRC, "resizeStaleWhy(binding, graph)"), 1);
}

/* ================================================================ 汇总 */

console.log(`\nverify-0.9.10-resize-runtime: ${passed} 通过 / ${failed} 失败`);
if (failed > 0) {
	console.log(failures.map((f) => `  - ${f}`).join("\n"));
	process.exitCode = 1;
}
