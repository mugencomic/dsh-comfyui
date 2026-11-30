/* tests/verify-preset-input-hint.mjs — 0.8.3：远端 ComfyUI 抓不到的「写死 input/ 文件名」要说人话
 *
 * 真机场景（另一台电脑 + 远端 ComfyUI）：工作流里 4 个 LoadImage 的 `image` 是作者机器上的文件名，
 * 插件把图原样发给 /prompt，ComfyUI 只回一句 `Invalid image file: xxx.jpg` + 一堆 README 风格的
 * node_errors。用户看不出「这不是本次上传的图」。
 *
 * 覆盖：
 *   §1 presetImageInputs 的纯函数真值表（LoadImage/LoadImageMask/LoadImageBatch、VHS_LoadVideo；
 *      跳过 {{占位符}}、空串、None、非字符串、无关 class）
 *   §2 submitPrompt 的两条失败路径都把 hint 拼上去（HTTP !ok 与 200+node_errors）
 *   §3 负控：图里没有写死文件名 ⇒ 不拼；错误文本与图片无关 ⇒ 不拼
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { presetImageInputs } from "../lib/workflows.js";
import { submitPrompt } from "../lib/runtime.js";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
let passed = 0;
const failures = [];
function ok(cond, label) {
	if (cond) passed += 1;
	else failures.push(label);
}
function eq(actual, expected, label) {
	ok(JSON.stringify(actual) === JSON.stringify(expected), `${label}（实得 ${JSON.stringify(actual)}）`);
}

/* ---------------- §1 纯函数 ---------------- */

{
	const graph = {
		51: { class_type: "LoadImage", inputs: { image: "c715baaee3fa989a7a8c94643fb7945e36f943b91a5a28182e44c895c565eec3.jpg" } },
		52: { class_type: "LoadImage", inputs: { image: "{{image_name}}" } },
		53: { class_type: "LoadImage", inputs: { image: "None" } },
		54: { class_type: "LoadImage", inputs: { image: "" } },
		55: { class_type: "LoadImage", inputs: { image: "  padded.png  " } },
		56: { class_type: "LoadImageMask", inputs: { image: "mask.png", channel: "alpha" } },
		57: { class_type: "LoadImageBatch", inputs: { image: "batch.png" } },
		58: { class_type: "VHS_LoadVideo", inputs: { video: "clip.mp4", force_rate: 0 } },
		59: { class_type: "KSampler", inputs: { seed: 1 } },
		60: { class_type: "LoadImage", inputs: { image: 42 } },
		61: { class_type: "LoadImage", inputs: { image: "{{ image_name3 }}" } },
	};
	const found = presetImageInputs(graph);
	eq(found.map((item) => item.node), ["51", "55", "56", "57", "58"], "只点名写死的文件名，跳过占位符/None/空串/非字符串");
	eq(found.find((item) => item.node === "51")?.input, "image", "LoadImage 看 image 输入");
	eq(found.find((item) => item.node === "58")?.input, "video", "VHS_LoadVideo 看 video 输入");
	eq(found.find((item) => item.node === "55")?.value, "padded.png", "值两端空白被裁掉");
	eq(found.find((item) => item.node === "56")?.class, "LoadImageMask", "class 原样带出（供点名）");
	ok(found.every((item) => typeof item.node === "string"), "node 一律字符串（ComfyUI 的键是字符串）");
	eq(presetImageInputs({}), [], "空图 ⇒ 空结果");
	eq(presetImageInputs(null), [], "null ⇒ 空结果");
	eq(presetImageInputs([]), [], "数组不是图 ⇒ 空结果");
	eq(presetImageInputs({ 1: { class_type: "LoadImage" } }), [], "没有 inputs ⇒ 跳过");
}

/* ---------------- §2 submitPrompt 拼 hint ---------------- */

const PRESET_GRAPH = {
	51: { class_type: "LoadImage", inputs: { image: "c715baaee3fa989a7a8c94643fb7945e36f943b91a5a28182e44c895c565eec3.jpg" } },
	9: { class_type: "SaveImage", inputs: { images: ["51", 0], filename_prefix: "x" } },
};

function stubFetch(payload, status = 200) {
	const original = globalThis.fetch;
	globalThis.fetch = async () => ({
		ok: status >= 200 && status < 300,
		status,
		text: async () => (typeof payload === "string" ? payload : JSON.stringify(payload)),
	});
	return () => {
		globalThis.fetch = original;
	};
}

const NODE_ERRORS = {
	51: {
		errors: [{ type: "custom_validation_failed", message: "Custom validation failed for node", details: "Invalid image file: c715baaee3fa989a7a8c94643fb7945e36f943b91a5a28182e44c895c565eec3.jpg" }],
		class_type: "LoadImage",
		dependent_outputs: [],
	},
};

{
	const restore = stubFetch({ error: { message: "Prompt outputs failed validation" }, node_errors: NODE_ERRORS }, 400);
	let message = "";
	try {
		await submitPrompt("http://127.0.0.1:9", PRESET_GRAPH, "client");
	} catch (error) {
		message = String(error?.message ?? error);
	} finally {
		restore();
	}
	ok(message.includes("/prompt rejected (400)"), "HTTP 400 分支仍保留原文与状态码");
	ok(message.includes("fixed input/ filenames baked into the workflow"), "HTTP 400 分支拼上 hint");
	ok(message.includes("#51 LoadImage.image = c715baaee3fa"), "hint 里点名节点、class.input 与文件名");
	ok(message.includes("{{image_name}}"), "hint 给出改成占位符这条出路");
	ok(message.includes("image2"), "hint 给出传参考图这条出路");
}

{
	const restore = stubFetch({ prompt_id: "abc-123", node_errors: NODE_ERRORS }, 200);
	let message = "";
	try {
		await submitPrompt("http://127.0.0.1:9", PRESET_GRAPH, "client");
	} catch (error) {
		message = String(error?.message ?? error);
	} finally {
		restore();
	}
	ok(message.includes("queued the prompt but rejected part of the graph"), "200+node_errors 分支仍然判失败");
	ok(message.includes("#51"), "该分支的原文点名了出错节点");
	ok(message.includes("fixed input/ filenames baked into the workflow"), "该分支也拼上 hint");
}

/* ---------------- §3 负控 ---------------- */

{
	const restore = stubFetch({ error: { message: "Prompt outputs failed validation" }, node_errors: { 9: { errors: [{ message: "Value not in list: sampler: euler not in [...]" }] } } }, 400);
	let message = "";
	try {
		await submitPrompt("http://127.0.0.1:9", { 9: { class_type: "KSampler", inputs: { sampler: "euler" } } }, "client");
	} catch (error) {
		message = String(error?.message ?? error);
	} finally {
		restore();
	}
	ok(!message.includes("fixed input/ filenames"), "负控一：错误与图片无关 ⇒ 不拼 hint");
}

{
	const cleanGraph = { 51: { class_type: "LoadImage", inputs: { image: "{{image_name}}" } } };
	const restore = stubFetch({ prompt_id: "abc-123", node_errors: NODE_ERRORS }, 200);
	let message = "";
	try {
		await submitPrompt("http://127.0.0.1:9", cleanGraph, "client");
	} catch (error) {
		message = String(error?.message ?? error);
	} finally {
		restore();
	}
	ok(message.includes("rejected part of the graph"), "负控二的失败本身仍然上报");
	ok(!message.includes("fixed input/ filenames"), "负控二：图里没有写死文件名 ⇒ 不拼 hint（占位符不算）");
}

/* ---------------- §4 接线自证 ---------------- */

{
	const rt = readFileSync(join(ROOT, "lib/runtime.js"), "utf8");
	eq((rt.match(/\$\{presetInputHint\(graph, /g) ?? []).length, 2, "两条失败路径各拼一次 hint（按模板插值计数，不含函数定义）");
	ok(rt.includes('from "./workflows.js"') && rt.includes("presetImageInputs"), "runtime 从 workflows 引入 presetImageInputs");
	const wf = readFileSync(join(ROOT, "lib/workflows.js"), "utf8");
	ok(wf.includes("export function presetImageInputs"), "workflows 导出 presetImageInputs");
	ok(/const PRESET_IMAGE_CLASSES = new Set\(\["loadimage", "loadimagemask", "loadimagebatch"\]\)/.test(wf), "图像类节点表按小写 class 比对");
}

const total = passed + failures.length;
if (failures.length) {
	console.log(`verify-preset-input-hint: ${passed}/${total} 条断言通过，${failures.length} 条失败`);
	for (const failure of failures) console.log(`FAIL: ${failure}`);
	process.exit(1);
}
console.log(`verify-preset-input-hint: ${passed} checks passed（写死 input/ 文件名的识别与两条失败路径的提示拼装）`);
