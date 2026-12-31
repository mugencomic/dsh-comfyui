/* tests/verify-1.0.2-fix-diagnostics.mjs — 1.0.2 t1：/prompt 400 诊断误报 + 无扩展名上传
 *
 * 真机反馈（用户 m00511）：akko.fun 远程缺部分孤海节点，换链后提交报 400 "Prompt outputs failed
 * validation"，旧 hint 把 node_errors JSON 里的 input_name/input_config 键撞进正则，把模型/枚举
 * 缺失误报成「固定 input/ 图片文件名」；DSH 附件对象无扩展名，上传成功却进不了 LoadImage 枚举。
 *
 * 覆盖：
 *   §1 uploadImage：无扩展名按魔数补 .jpg/.png/.webp/.gif（Blob mime 同步），有扩展名保持原名，
 *      非图像魔数不动；返回名取服务端回执（绑定值天然一致）
 *   §2 400 + node_errors（模型/枚举 value_not_in_list）：结构化原因（节点 id/class.input/收到值/
 *      errors[].message）+ 中文缺项描述；图里就算有 baked 文件名也不冒名顶替
 *   §3 图像文件缺失类 node_errors：仍给图片提示；本轮上传名（uploadedNames）不列为 baked；
 *      真正 baked 字面量仍被点名；错误全落在上传节点上 ⇒ 不提示
 *   §4 200 + node_errors 分支同样处理
 *   §5 无 node_errors 的文本兜底：窄正则（文件类字样才提示；裸 Value not in list 不提示）
 *   §6 submitAndTrack 第 13 参透传 uploadedNames（400 在 trackPrompt 之前抛出，最小桩即可）
 *   §7 接线自证（runAttempt 收集上传名、submitPrompt 第 5 参）
 *   §8 本地 127.0.0.1:8188 半真机（不可达则跳过）：无扩展名 PNG 上传名带 .png 且进 LoadImage 枚举
 */

import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { uploadImage, submitPrompt, submitAndTrack } from "../lib/runtime.js";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
let passed = 0;
const failures = [];
function ok(cond, label) {
	if (cond) passed += 1;
	else failures.push(label);
}

function stubFetch(handler) {
	const original = globalThis.fetch;
	globalThis.fetch = handler;
	return () => {
		globalThis.fetch = original;
	};
}
function jsonReply(payload, status = 200) {
	return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload) };
}
async function rejectionOf(fn) {
	try {
		await fn();
	} catch (error) {
		return String(error?.message ?? error);
	}
	return "";
}

/* ---------------- §1 uploadImage 扩展名嗅探 ---------------- */

const dir = mkdtempSync(join(tmpdir(), "dsh-t1-diag-"));
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(24, 7)]);
const WEBP = Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPVP8 fakefakefake");
const GIF = Buffer.from("GIF89afakefakefakefake");
const BIN = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
const files = {
	ab1101cafe: JPEG,
	noextpng: PNG,
	noextwebp: WEBP,
	noextgif: GIF,
	"photo.jpg": JPEG,
	"mask.png": PNG,
	noextbin: BIN,
};
for (const [name, bytes] of Object.entries(files)) writeFileSync(join(dir, name), bytes);

{
	let captured = null;
	const restore = stubFetch(async (url, init) => {
		const file = init.body.get("image");
		captured = { url: String(url), name: file.name, type: file.type, overwrite: init.body.get("overwrite"), kind: init.body.get("type") };
		return jsonReply({ name: file.name, subfolder: "", type: "input" });
	});
	try {
		const cases = [
			["ab1101cafe", "ab1101cafe.jpg", "image/jpeg", "无扩展名 JPEG 魔数 ⇒ 补 .jpg"],
			["noextpng", "noextpng.png", "image/png", "无扩展名 PNG 魔数 ⇒ 补 .png"],
			["noextwebp", "noextwebp.webp", "image/webp", "无扩展名 WEBP 魔数 ⇒ 补 .webp"],
			["noextgif", "noextgif.gif", "image/gif", "无扩展名 GIF 魔数 ⇒ 补 .gif"],
			["photo.jpg", "photo.jpg", "image/jpeg", "有扩展名保持原名（mime 照旧）"],
			["mask.png", "mask.png", "image/png", "有扩展名 PNG 保持原名"],
			["noextbin", "noextbin", "application/octet-stream", "非图像魔数无扩展名 ⇒ 不动（视频/音频/未知不猜）"],
		];
		for (const [file, wantName, wantMime, label] of cases) {
			const result = await uploadImage("http://127.0.0.1:9", join(dir, file), undefined, "image");
			ok(captured.name === wantName, `${label}：上传名 ${wantName}（实得 ${captured.name}）`);
			ok(captured.type === wantMime, `${label}：Blob mime ${wantMime}（实得 ${captured.type}）`);
			ok(result.name === wantName, `${label}：返回名取服务端回执，与上传名一致（绑定值同源）`);
			ok(captured.overwrite === "true" && captured.kind === "input", `${label}：overwrite/type 照旧`);
			ok(captured.url.endsWith("/upload/image"), `${label}：仍走 /upload/image`);
		}
	} finally {
		restore();
	}
}

/* ---------------- §2 400 + 模型/枚举 node_errors：结构化原因，不冒名顶替 ---------------- */

const ENUM_GRAPH = {
	8: { class_type: "UNETLoader", inputs: { unet_name: "qwen_image_2.1_turbo_int8_convrot.safetensors", weight_dtype: "default" } },
	310: { class_type: "LoadImage", inputs: { image: "author_baked.jpg" } },
	dsh_inpaint_mask: { class_type: "LoadImageMask", inputs: { image: "{{mask_name}}", channel: "red" } },
	dshic_l_ks: { class_type: "KSampler", inputs: { seed: 1, steps: 8, sampler_name: "euler", scheduler: "simple" } },
	9: { class_type: "SaveImage", inputs: { images: ["310", 0], filename_prefix: "x" } },
};
const ENUM_ERRORS = {
	8: {
		class_type: "UNETLoader",
		errors: [{ type: "value_not_in_list", message: "Value not in list", details: "unet_name: 'qwen_image_2.1_turbo_int8_convrot.safetensors' not in []", extra_info: { input_name: "unet_name", input_config: [[]], received_value: "qwen_image_2.1_turbo_int8_convrot.safetensors" } }],
		dependent_outputs: [],
	},
	dshic_l_ks: {
		class_type: "KSampler",
		errors: [{ type: "value_not_in_list", message: "Value not in list", details: "sampler_name: 'euler' not in ['deis']", extra_info: { input_name: "sampler_name", input_config: [["deis"]], received_value: "euler" } }],
		dependent_outputs: [],
	},
};

{
	const restore = stubFetch(async () => jsonReply({ error: { message: "Prompt outputs failed validation" }, node_errors: ENUM_ERRORS }, 400));
	const message = await rejectionOf(() => submitPrompt("http://127.0.0.1:9", ENUM_GRAPH, "client"));
	restore();
	ok(message.includes("/prompt rejected (400)"), "400 状态码与短摘要保留");
	ok(message.includes("Prompt outputs failed validation"), "原 error.message 仍在");
	ok(message.includes("#8 UNETLoader.unet_name"), "结构化原因点名节点 id + class.input");
	ok(message.includes('"qwen_image_2.1_turbo_int8_convrot.safetensors"'), "收到值（received_value）在消息里");
	ok(message.includes("Value not in list"), "errors[].message 在消息里");
	ok(message.includes("#dshic_l_ks KSampler.sampler_name"), "第二枚出错节点也点名");
	ok(message.includes("远端缺模型/枚举值"), "非图像 value_not_in_list 给中文明确描述");
	ok(message.includes("远端可选"), "带上远端可选列表（input_config）");
	ok(!message.includes("fixed input/ filenames"), "图里就算有 baked 文件名，模型/枚举 400 也不冒名顶替（旧 bug 的核心反证）");
}

/* ---------------- §3 图像文件缺失：上传名不列为 baked，真正 baked 仍点名 ---------------- */

const IMAGE_GRAPH = {
	310: { class_type: "LoadImage", inputs: { image: "uploaded_run.png" } },
	51: { class_type: "LoadImage", inputs: { image: "baked_author.jpg" } },
	dsh_inpaint_mask: { class_type: "LoadImageMask", inputs: { image: "mask_run.png", channel: "red" } },
	9: { class_type: "SaveImage", inputs: { images: ["310", 0], filename_prefix: "x" } },
};
const IMAGE_ERRORS = {
	310: { class_type: "LoadImage", errors: [{ type: "value_not_in_list", message: "Value not in list", details: "image: 'uploaded_run.png' not in []", extra_info: { input_name: "image", input_config: [[]], received_value: "uploaded_run.png" } }], dependent_outputs: [] },
	51: { class_type: "LoadImage", errors: [{ type: "custom_validation_failed", message: "Custom validation failed for node", details: "Invalid image file: baked_author.jpg" }], dependent_outputs: [] },
	dsh_inpaint_mask: { class_type: "LoadImageMask", errors: [{ type: "value_not_in_list", message: "Value not in list", details: "image: 'mask_run.png' not in []", extra_info: { input_name: "image", input_config: [[]], received_value: "mask_run.png" } }], dependent_outputs: [] },
};

{
	const restore = stubFetch(async () => jsonReply({ error: { message: "Prompt outputs failed validation" }, node_errors: IMAGE_ERRORS }, 400));
	const message = await rejectionOf(() => submitPrompt("http://127.0.0.1:9", IMAGE_GRAPH, "client", undefined, ["uploaded_run.png", "mask_run.png"]));
	restore();
	ok(message.includes("fixed input/ filenames baked into the workflow"), "图像文件缺失仍给图片提示");
	const hint = message.slice(message.indexOf("These are fixed input/"));
	ok(hint.includes("#51 LoadImage.image = baked_author.jpg"), "真正 baked 字面量仍被点名");
	ok(!hint.includes("uploaded_run.png"), "本轮 image_name 上传值不列为 baked");
	ok(!hint.includes("mask_run.png"), "本轮 mask_name 上传值不列为 baked");
	ok(message.includes("#310") && message.includes('"uploaded_run.png"'), "结构化原因仍如实报出上传节点的错（那不是 hint 的事）");
}

{
	// 错误全落在本轮上传的节点上（没有别的 baked 出错节点）⇒ 整个 hint 不出现。
	const onlyUploaded = { 310: IMAGE_ERRORS[310], dsh_inpaint_mask: IMAGE_ERRORS.dsh_inpaint_mask };
	const restore = stubFetch(async () => jsonReply({ error: { message: "Prompt outputs failed validation" }, node_errors: onlyUploaded }, 400));
	const message = await rejectionOf(() => submitPrompt("http://127.0.0.1:9", IMAGE_GRAPH, "client", undefined, ["uploaded_run.png", "mask_run.png"]));
	restore();
	ok(message.includes("/prompt rejected (400)"), "失败本身仍上报");
	ok(!message.includes("fixed input/ filenames"), "出错节点全是本轮上传值 ⇒ 不提示 baked（#51 没出错也不被拉进来）");
}

{
	// subfolder 折进 name 的上传值（image2… slots 形态）：裸名也要被排除。
	const graph = { 52: { class_type: "LoadImage", inputs: { image: "slot2.png" } }, 9: { class_type: "SaveImage", inputs: { images: ["52", 0], filename_prefix: "x" } } };
	const errors = { 52: { class_type: "LoadImage", errors: [{ type: "value_not_in_list", message: "Value not in list", details: "image: 'slot2.png' not in []", extra_info: { input_name: "image", received_value: "slot2.png" } }] } };
	const restore = stubFetch(async () => jsonReply({ error: { message: "x" }, node_errors: errors }, 400));
	const message = await rejectionOf(() => submitPrompt("http://127.0.0.1:9", graph, "client", undefined, ["dsh-comfyui/slot2.png"]));
	restore();
	ok(!message.includes("fixed input/ filenames"), "subfolder/name 形态的上传值也按裸名排除");
}

/* ---------------- §4 200 + node_errors 分支 ---------------- */

{
	const restore = stubFetch(async () => jsonReply({ prompt_id: "abc-123", node_errors: ENUM_ERRORS }, 200));
	const message = await rejectionOf(() => submitPrompt("http://127.0.0.1:9", ENUM_GRAPH, "client"));
	restore();
	ok(message.includes("queued the prompt but rejected part of the graph"), "200+node_errors 仍判失败");
	ok(message.includes("#8 UNETLoader.unet_name") && message.includes("远端缺模型/枚举值"), "该分支同样给结构化原因与中文缺项");
	ok(!message.includes("fixed input/ filenames"), "该分支也不冒名顶替");
}

/* ---------------- §5 无 node_errors 的文本兜底（窄正则） ---------------- */

{
	const restore = stubFetch(async () => jsonReply({ error: { message: "Invalid image file: baked_author.jpg" } }, 400));
	const message = await rejectionOf(() => submitPrompt("http://127.0.0.1:9", IMAGE_GRAPH, "client"));
	restore();
	ok(message.includes("fixed input/ filenames"), "纯文本文件类错误仍触发提示（兜底保留）");
}
{
	const restore = stubFetch(async () => jsonReply({ error: { message: "Value not in list" }, node_errors: {} }, 400));
	const message = await rejectionOf(() => submitPrompt("http://127.0.0.1:9", IMAGE_GRAPH, "client"));
	restore();
	ok(!message.includes("fixed input/ filenames"), "裸 Value not in list（无节点细节）不再撞正则误报");
}

/* ---------------- §6 submitAndTrack 透传 uploadedNames ---------------- */

{
	const restore = stubFetch(async () => jsonReply({ error: { message: "Prompt outputs failed validation" }, node_errors: IMAGE_ERRORS }, 400));
	const message = await rejectionOf(() => submitAndTrack({}, {}, { name: "x" }, IMAGE_GRAPH, "inpaint", "http://127.0.0.1:9", "client", { id: "j" }, {}, { update() {} }, "", false, ["uploaded_run.png", "mask_run.png"]));
	restore();
	ok(message.includes("/prompt rejected (400)"), "submitAndTrack 第 13 参可达（400 在跟踪之前抛出）");
	const hint = message.slice(message.indexOf("These are fixed input/"));
	ok(hint.includes("baked_author.jpg") && !hint.includes("uploaded_run.png") && !hint.includes("mask_run.png"), "透传的上传名在 hint 里生效");
}

/* ---------------- §7 接线自证 ---------------- */

{
	const rt = readFileSync(join(ROOT, "lib/runtime.js"), "utf8");
	ok(rt.includes("submitAndTrack(ctx, config, entry, injected, kind, baseUrl, clientId, busJob, exec, bus, outDir, inlineCapable, uploadedNames)"), "runAttempt 把收集到的上传名传给 submitAndTrack");
	ok(rt.includes("submitPrompt(baseUrl, graph, clientId, exec.signal, uploadedNames)"), "submitAndTrack 把上传名传给 submitPrompt");
	ok((rt.match(/submitAndTrack\(/g) ?? []).length === 2, "submitAndTrack 仍是一定义一调用（probe-0.9.4 钉点）");
	for (const key of ["image_name2", "image_name8", "mask_name", "video_name2", "audio_name2"]) {
		ok(rt.includes(`"${key}"`), `runAttempt 收集表含 ${key}`);
	}
	ok((rt.match(/\$\{presetInputHint\(graph, /g) ?? []).length === 2, "两条失败路径各拼一次 hint（preset-input-hint §4 钉点）");
}

/* ---------------- §7½ t9 接线钉：run 路由 502 载荷带 failures 数组 ---------------- */
/* 卡片提交失败的真实原因由插件念（宿主不给工具回执）。t1 把 /prompt 400 的 node_errors 结构化进
   failures[].message 后，最后一关在 run 路由：旧 failures.join("；") 把对象串成 [object Object]。
   这里钉路由已改用 sendJson 结构化载荷（行为级覆盖在 tests/verify-1.0.2-fix-502-diagnostics.mjs）。 */
{
	const route = readFileSync(join(ROOT, "lib/routes/inpaint.js"), "utf8");
	ok(route.includes("return sendJson(res, 502, {"), "run 路由零产物 502 改用 sendJson 结构化载荷");
	ok(/failures,\n/.test(route), "502 载荷带 failures 原样数组（客户端 inpaintRunFailureOf 读它）");
	ok(!route.includes('failures.join("；")'), "旧的 failures.join(\"；\") 已移除（[object Object] 的根）");
}

/* ---------------- §8 本地半真机（不可达则跳过） ---------------- */

{
	const base = "http://127.0.0.1:8188";
	let reachable = true;
	try {
		const probe = await fetch(`${base}/object_info/LoadImage`, { signal: AbortSignal.timeout(2500) });
		if (!probe.ok) reachable = false;
		else await probe.text();
	} catch {
		reachable = false;
	}
	if (!reachable) {
		console.log("§8 SKIP：本地 127.0.0.1:8188 不可达（半真机段跳过，不影响离线断言）");
	} else {
		// 真 1×1 PNG（魔数嗅探 + 服务端内容校验都过得去）。
		const png1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
		const stem = `t1probe_noext_${Date.now().toString(36)}`;
		const src = join(dir, stem);
		writeFileSync(src, png1x1);
		const uploaded = await uploadImage(base, src, undefined, "image");
		ok(uploaded.name === `${stem}.png`, `真机：无扩展名 PNG 上传名补 .png（实得 ${uploaded.name}）`);
		const info = await (await fetch(`${base}/object_info/LoadImage`, { signal: AbortSignal.timeout(4000) })).json();
		const list = info?.LoadImage?.input?.required?.image?.[0] ?? [];
		ok(Array.isArray(list) && list.includes(uploaded.name), "真机：补了扩展名的上传名进入 LoadImage 枚举（旧无扩展名上传进不去）");
	}
}

rmSync(dir, { recursive: true, force: true });
const total = passed + failures.length;
if (failures.length) {
	console.log(`verify-1.0.2-fix-diagnostics: ${passed}/${total} 条断言通过，${failures.length} 条失败`);
	for (const failure of failures) console.log(`FAIL: ${failure}`);
	process.exit(1);
}
console.log(`verify-1.0.2-fix-diagnostics: ${passed} checks passed（400 结构化诊断、hint 收窄、上传名排除、扩展名嗅探）`);