/* tests/verify-unsupplied-media-slots.mjs — 0.8.4：没传参数的媒体输入连节点一起摘
 *
 * 规则（用户 2026-11-30 定）：「当工作流有 image/audio/video 输入，但模型没有传递参数时，
 * 不管工作流默认是否带文件名，插件都应该把这些输入槽摘掉」。
 *
 * 关键背景：ComfyUI 的 /prompt 会校验**整张图里的每个节点**，所以 0.8.2/0.8.3 那种「只断下游
 * 连线、LoadImage 还留在图里」的做法挡不住 `Invalid image file: 作者机器上的文件名.jpg`。
 *
 * 覆盖：
 *   §1 纯函数真值表（占位符与字面文件名同路、只留用了参数的、audio/video 同样处理、无绑定的
 *      第 5 个 LoadImage 也删、消费端多引用只删对的那条、非数组引用不动、空图/无加载点原样返回）
 *   §2 真机形态：workflows/qwen-image-edit-4slot.json（4 个 LoadImage 全是字面文件名）
 *   §3 接线自证（runtime 引入 + 步骤里调用；workflows 导出；旧名字不再被调用）
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { autoBind, unlinkUnsuppliedMediaSlots } from "../lib/workflows.js";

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
const clone = (value) => JSON.parse(JSON.stringify(value));

function fourImageGraph() {
	return {
		3: { class_type: "LoadImage", inputs: { image: "old-1.png" } },
		4: { class_type: "LoadImage", inputs: { image: "old-2.png" } },
		5: { class_type: "LoadImage", inputs: { image: "old-3.png" } },
		6: { class_type: "LoadImage", inputs: { image: "old-4.png" } },
		1: {
			class_type: "TextEncodeFourSlot",
			inputs: {
				"images.image_1": ["3", 0],
				"images.image_2": ["4", 0],
				"images.image_3": ["5", 0],
				"images.image_4": ["6", 0],
				"prompt": "画一只猫",
			},
		},
	};
}
const BIND_4 = [
	{ node: "3", input: "image", ph: "image_name" },
	{ node: "4", input: "image", ph: "image_name2" },
	{ node: "5", input: "image", ph: "image_name3" },
	{ node: "6", input: "image", ph: "image_name4" },
];

/* ---------------- §1 纯函数 ---------------- */

{
	/* 只给第一张图：后三个节点连点带线一起消失，第一张保留。 */
	const graph = fourImageGraph();
	const result = unlinkUnsuppliedMediaSlots(graph, BIND_4, { image_name: "new.png" });
	eq(result, { links: 3, nodes: 3 }, "删掉 3 条连线和 3 个未被使用的加载点");
	eq(Object.keys(graph).sort(), ["1", "3"], "图里只剩编码器与第一张图");
	eq(graph["1"].inputs["images.image_1"], ["3", 0], "用到的那个槽保留连线");
	ok(!Object.hasOwn(graph["1"].inputs, "images.image_2"), "未用的槽连线被删");
	ok(!Object.hasOwn(graph["1"].inputs, "images.image_3") && !Object.hasOwn(graph["1"].inputs, "images.image_4"), "其余未用槽同样被删");
	eq(graph["1"].inputs.prompt, "画一只猫", "非媒体输入不被触碰");
	eq(graph["3"].inputs.image, "old-1.png", "保留下来的加载点保留它自己的值（随后由 applyBindings 覆盖）");
}

{
	/* 字面文件名同样会被摘：这条是用户那次真机现象的核心。 */
	const graph = fourImageGraph();
	unlinkUnsuppliedMediaSlots(graph, [], {});
	eq(Object.keys(graph).sort(), ["1"], "全都没传参数 ⇒ 4 个加载点全部摘掉，只剩编码器");
	ok(!Object.hasOwn(graph["1"].inputs, "images.image_1"), "没有任何残留连线");
}

{
	/* 传了第二张：第二个点保留，其余摘掉 —— 证明判据是「这个 ph 有没有参数」而不是「是不是第一个」。 */
	const graph = fourImageGraph();
	const result = unlinkUnsuppliedMediaSlots(graph, BIND_4, { image_name2: "second.png" });
	eq(result.nodes, 3, "三个未点名的点被摘");
	eq(Object.keys(graph).sort(), ["1", "4"], "只剩编码器与第二个加载点");
	ok(Object.hasOwn(graph["1"].inputs, "images.image_2"), "用到的槽保留");
	ok(!Object.hasOwn(graph["1"].inputs, "images.image_1"), "没传第一张 ⇒ 第一槽也被摘（规则不看槽位顺序）");
}

{
	/* 空字符串 / null / 纯空白视同没传。 */
	for (const value of ["", "   ", null, undefined]) {
		const graph = fourImageGraph();
		const result = unlinkUnsuppliedMediaSlots(graph, BIND_4, { image_name: value });
		eq(result.nodes, 4, `image_name=${JSON.stringify(value)} 视为没传 ⇒ 4 个点全摘`);
	}
}

{
	/* audio / video 与 image 同一套规则；VHS_LoadVideo 的 video 输入。 */
	const graph = {
		11: { class_type: "LoadAudio", inputs: { audio: "voice.wav" } },
		12: { class_type: "VHS_LoadVideo", inputs: { video: "clip.mp4", force_rate: 0 } },
		13: { class_type: "LoadImage", inputs: { image: "{{image_name}}" } },
		20: { class_type: "SomeSink", inputs: { a: ["11", 0], v: ["12", 0], i: ["13", 0] } },
	};
	const bindings = [
		{ node: "11", input: "audio", ph: "audio_name" },
		{ node: "12", input: "video", ph: "video_name" },
		{ node: "13", input: "image", ph: "image_name" },
	];
	const result = unlinkUnsuppliedMediaSlots(graph, bindings, { video_name: "given.mp4" });
	eq(result.nodes, 2, "audio 与 image 未传 ⇒ 两个点被摘");
	eq(Object.keys(graph).sort(), ["12", "20"], "只有传了 video 的那个点留下");
	ok(!Object.hasOwn(graph["20"].inputs, "a") && !Object.hasOwn(graph["20"].inputs, "i"), "对应两条连线被删");
	ok(Object.hasOwn(graph["20"].inputs, "v"), "video 连线保留");
}

{
	/* 没有绑定的第 5 个 LoadImage（超出 4 槽）也要摘：它只可能是作者机器的残留。 */
	const graph = {
		3: { class_type: "LoadImage", inputs: { image: "a.png" } },
		7: { class_type: "LoadImage", inputs: { image: "fifth.png" } },
		1: { class_type: "Sink", inputs: { x: ["3", 0], y: ["7", 0] } },
	};
	const result = unlinkUnsuppliedMediaSlots(graph, [{ node: "3", input: "image", ph: "image_name" }], { image_name: "new.png" });
	eq(result, { links: 1, nodes: 1 }, "只摘没有绑定/没有参数的那个点");
	eq(Object.keys(graph).sort(), ["1", "3"], "第 5 个加载点消失");
	ok(Object.hasOwn(graph["1"].inputs, "x") && !Object.hasOwn(graph["1"].inputs, "y"), "只删指向它的那条线");
}

{
	/* 没有 media 输入、或者没有加载点：原样返回，不做任何事。 */
	const graph = { 1: { class_type: "KSampler", inputs: { seed: 1 } }, 2: { class_type: "LoadImage", inputs: { image: "keep.png" } } };
	const bindings = [{ node: "2", input: "image", ph: "image_name" }];
	const result = unlinkUnsuppliedMediaSlots(graph, bindings, { image_name: "x.png" });
	eq(result, { links: 0, nodes: 0 }, "全部满足 ⇒ 什么都不动");
	eq(Object.keys(graph).sort(), ["1", "2"], "节点数不变");
	eq(unlinkUnsuppliedMediaSlots(null, [], {}), { links: 0, nodes: 0 }, "null 图 ⇒ 空结果");
	eq(unlinkUnsuppliedMediaSlots([], [], {}), { links: 0, nodes: 0 }, "数组不是图 ⇒ 空结果");
	eq(unlinkUnsuppliedMediaSlots({ 1: { class_type: "KSampler", inputs: {} } }, [], {}), { links: 0, nodes: 0 }, "没有加载点 ⇒ 空结果");

	const stringRef = { 3: { class_type: "LoadImage", inputs: { image: "a.png" } }, 1: { class_type: "Sink", inputs: { note: "a.png", link: ["3", 0] } } };
	unlinkUnsuppliedMediaSlots(stringRef, [], {});
	eq(stringRef["1"].inputs.note, "a.png", "字符串值不是连线，不被误删");
	ok(!Object.hasOwn(stringRef["1"].inputs, "link"), "只有数组形态的连线才删");
}

{
	/* 一个加载点同时带 image 与 audio 输入时，只要有一个被满足就整点保留（保守）。 */
	const graph = {
		3: { class_type: "LoadImage", inputs: { image: "a.png", audio: "a.wav" } },
		1: { class_type: "Sink", inputs: { x: ["3", 0] } },
	};
	const bindings = [{ node: "3", input: "image", ph: "image_name" }, { node: "3", input: "audio", ph: "audio_name" }];
	eq(unlinkUnsuppliedMediaSlots(graph, bindings, { image_name: "new.png" }).nodes, 0, "同一节点有一个输入被满足 ⇒ 保留");
}

/* ---------------- §2 真机形态：4slot 工作流 ---------------- */

{
	const raw = JSON.parse(readFileSync(join(ROOT, "workflows", "qwen-image-edit-4slot.json"), "utf8"));
	const graph = clone(raw);
	const bindings = autoBind(graph, "edit");
	const imageBindings = bindings.filter((binding) => binding.input === "image");
	eq(imageBindings.map((binding) => binding.ph), ["image_name", "image_name2", "image_name3", "image_name4"], "4slot 工作流自动绑定出四张图的槽位");
	const result = unlinkUnsuppliedMediaSlots(graph, bindings, { image_name: "new.png", prompt: "画船" });
	eq(result.nodes, 3, "只传一张 ⇒ 另外三个加载点被摘");
	const left = Object.entries(graph).filter(([, node]) => node?.class_type === "LoadImage").map(([id]) => id);
	eq(left.length, 1, "图里只剩一个 LoadImage");
	const encoder = Object.entries(graph).find(([, node]) => String(node?.class_type ?? "").startsWith("TextEncodeQwenImage"))?.[1];
	ok(encoder !== undefined, "编码器节点仍在");
	eq(Object.keys(encoder.inputs).filter((key) => key.startsWith("images.")).length, 1, "编码器只剩一个 images.* 槽");
}

/* ---------------- §3 接线自证 ---------------- */

{
	const rt = readFileSync(join(ROOT, "lib", "runtime.js"), "utf8");
	ok(rt.includes("unlinkUnsuppliedMediaSlots"), "runtime 引入了新函数");
	ok(rt.includes("unlinkUnsuppliedMediaSlots(injected, entry.bindings ?? [], fullParams);"), "prepare 步调用它（参数顺序与原实现一致）");
	ok(!rt.includes("unlinkOrphanImageSlots"), "旧函数名不再出现在 runtime 里");
	const wf = readFileSync(join(ROOT, "lib", "workflows.js"), "utf8");
	ok(wf.includes("export function unlinkUnsuppliedMediaSlots"), "workflows 导出新函数");
	ok(wf.includes('"loadimagemask"') && wf.includes('"vhs_loadvideo"'), "加载点类表覆盖 mask 与视频");
}

const total = passed + failures.length;
if (failures.length) {
	console.log(`verify-unsupplied-media-slots: ${passed}/${total} 条断言通过，${failures.length} 条失败`);
	for (const failure of failures) console.log(`FAIL: ${failure}`);
	process.exit(1);
}
console.log(`verify-unsupplied-media-slots: ${passed} checks passed（未传参数的媒体输入连节点一起摘）`);
