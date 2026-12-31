/* tests/verify-1.0.2-fix-chain-sweep.mjs — 1.0.2 t1：换链双向残留清扫 + 远端字面量预检
 *
 * 真机反馈（用户 m00511）：换到 layerstyle 的图上还留着 Goohai 专属节点（远端缺那些节点 ⇒
 * /prompt 400）；且节点类齐全 ≠ 能跑 —— 模板固定枚举/加载器模型文件在远端 /object_info 里
 * 不可用时，check/apply 必须点名缺项（哪节点哪个输入哪个值），不能误报为可用。
 *
 * 覆盖：
 *   §1 干净样例双向换链：换后图按节点类扫描不含另一套专属器官；往返还原稳定帧一枚不动
 *   §2 脏图（layerstyle + 死支路 Goohai 残留）：重建/换向都把残留扫掉（双向）
 *   §3 活支路残留（用户自己接的分支吃着残留）⇒ problems 拒绝，图一个字节不改
 *   §4 chainKitAvailability：模板枚举字面量缺值 ⇒ available:false + missing/missingValues 点名；
 *      options.graph 的加载器模型字面量缺值同样点名；无规格（required:{}）不误报
 *   §5 swapInpaintChain options.objectInfo：缺类/缺模型/缺枚举 ⇒ applied:false + 中文缺项清单
 *   §6 probeInpaintChainKits options.graph 透传
 *   §7 本地 127.0.0.1:8188 半真机 check（不可达则跳过；可达则如实记录缺项）
 */

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
	INPAINT_CHAIN_KIT_CLASSES,
	INPAINT_CHAIN_SHARED_CLASSES,
	chainKitAvailability,
	graphLiteralGaps,
	literalGapSentence,
	missingKitSentence,
	probeInpaintChainKits,
	requiredForKit,
	swapInpaintChain,
} from "../lib/inpaint-chain.js";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
const GOOHAI = readJson("dev/workflows/inpaint/qwen21-inpaint-goohai.json");
const LAYERSTYLE = readJson("dev/workflows/inpaint/qwen21-inpaint-layerstyle.json");

let passed = 0;
const failures = [];
function ok(cond, label) {
	if (cond) passed += 1;
	else failures.push(label);
}
const classOf = (node) => (typeof node?.class_type === "string" ? node.class_type : "");
const classesIn = (graph) => new Set(Object.values(graph).map(classOf));
const isLink = (v) => Array.isArray(v) && v.length >= 2 && typeof v[0] === "string";
const clone = (v) => structuredClone(v);

const ALL_KIT = new Set([...INPAINT_CHAIN_KIT_CLASSES.goohai, ...INPAINT_CHAIN_KIT_CLASSES.layerstyle]);
const SHARED = new Set(INPAINT_CHAIN_SHARED_CLASSES);
const STABLE_CLASSES = ["LoadImage", "SaveImage", "CLIPLoader", "VAELoader", "UNETLoader", "PrimitiveStringMultiline"];
function stableFrames(graph) {
	const out = {};
	for (const [id, node] of Object.entries(graph)) {
		if (!STABLE_CLASSES.includes(classOf(node))) continue;
		const widgets = {};
		for (const [k, v] of Object.entries(node.inputs ?? {})) if (!isLink(v)) widgets[k] = v;
		out[id] = { class: classOf(node), widgets };
	}
	return out;
}
function stableFramesIntact(before, after) {
	const want = stableFrames(before);
	return Object.entries(want).every(([id, frame]) => classOf(after[id]) === frame.class && JSON.stringify(Object.fromEntries(Object.entries(after[id]?.inputs ?? {}).filter(([, v]) => !isLink(v)))) === JSON.stringify(frame.widgets));
}
function nodeIdByClass(graph, classType) {
	return Object.keys(graph).find((id) => classOf(graph[id]) === classType) ?? null;
}
/** 构造 /object_info：全部类在场、无输入规格（required:{}）—— 枚举校验对读不到的规格必须跳过。 */
function objectInfoNoSpecs() {
	const info = {};
	for (const cls of [...ALL_KIT, ...SHARED, "CheckpointLoaderSimple", "LoraLoader"]) info[cls] = { input: { required: {} } };
	return info;
}
const UNET_LITERAL = "qwen_image_2.1_turbo_int8_convrot.safetensors";

/* ---------------- §1 干净样例双向换链 + 往返 ---------------- */

{
	const toLayer = swapInpaintChain(clone(GOOHAI), { to: "layerstyle", kind: "inpaint" });
	ok(toLayer.applied === true && toLayer.problems.length === 0, "goohai→layerstyle applied");
	const layerClasses = classesIn(toLayer.graph);
	ok(INPAINT_CHAIN_KIT_CLASSES.goohai.every((cls) => !layerClasses.has(cls)), "换到 layerstyle 后不含任何 goohai 专属器官类");
	ok(stableFramesIntact(GOOHAI, toLayer.graph), "goohai→layerstyle 稳定帧 id/class/widget 一枚不动");

	const toGoohai = swapInpaintChain(clone(LAYERSTYLE), { to: "goohai", kind: "inpaint" });
	ok(toGoohai.applied === true && toGoohai.problems.length === 0, "layerstyle→goohai applied");
	const goohaiClasses = classesIn(toGoohai.graph);
	ok(INPAINT_CHAIN_KIT_CLASSES.layerstyle.every((cls) => !goohaiClasses.has(cls)), "换到 goohai 后不含任何 layerstyle 专属器官类");
	ok(stableFramesIntact(LAYERSTYLE, toGoohai.graph), "layerstyle→goohai 稳定帧一枚不动");

	const back = swapInpaintChain(toLayer.graph, { to: "goohai", kind: "inpaint", bindings: toLayer.bindings, meta: { tags: toLayer.tags, inpaintChain: toLayer.chain } });
	ok(back.applied === true && back.problems.length === 0, "往返：layerstyle 换回 goohai applied");
	ok(INPAINT_CHAIN_KIT_CLASSES.layerstyle.every((cls) => !classesIn(back.graph).has(cls)), "往返后不含 layerstyle 器官");
	ok(back.chain.nodes.every((id) => back.graph[id] !== undefined), "往返后 goohai 模板节点全在（旧变体按模板正确恢复）");
	ok(back.chain.fromVariant === "layerstyle", "往返 chain.fromVariant 记录来源");
	ok(stableFramesIntact(GOOHAI, back.graph), "往返稳定帧仍一枚不动");
}

/* ---------------- §2 脏图残留：双向清扫 ---------------- */

function dirtyLayerstyle() {
	const graph = clone(LAYERSTYLE);
	// 死支路 Goohai 残留（无连线消费者、不喂 SaveImage）：旧版只扫 from 套时会留下来。
	graph["901"] = { class_type: "GH_MaskCropV2", inputs: { 遮罩填充: true, 输出尺寸: "原像素" }, _meta: { title: "残留裁剪" } };
	graph["902"] = { class_type: "GoohaiDisplayAny", inputs: { 任意: "x" }, _meta: { title: "残留展示" } };
	graph["903"] = { class_type: "图像缩放V2_孤海", inputs: { 缩放方法: "自定义宽高", 将边缩放到: 1024 }, _meta: { title: "残留缩放" } };
	return graph;
}

{
	const dirty = dirtyLayerstyle();
	const rebuild = swapInpaintChain(clone(dirty), { to: "layerstyle", kind: "inpaint", fromVariant: "layerstyle" });
	ok(rebuild.applied === true && rebuild.problems.length === 0, "脏 layerstyle 重建 applied");
	const cls = classesIn(rebuild.graph);
	ok(INPAINT_CHAIN_KIT_CLASSES.goohai.every((c) => !cls.has(c)), "重建后 Goohai 残留被扫净（旧 bug：只扫 from 套时留下）");
	ok(["901", "902", "903"].every((id) => rebuild.graph[id] === undefined && rebuild.removed.includes(id)), "残留节点进 removed 点名");
	ok(rebuild.notes.some((n) => n.includes("双向清扫")), "清扫写进 notes（回执可见）");
	ok(stableFramesIntact(LAYERSTYLE, rebuild.graph), "重建稳定帧不动");

	const cross = swapInpaintChain(clone(dirty), { to: "goohai", kind: "inpaint" });
	ok(cross.applied === true && cross.problems.length === 0, "脏 layerstyle 换向 goohai applied");
	const crossCls = classesIn(cross.graph);
	ok(INPAINT_CHAIN_KIT_CLASSES.layerstyle.every((c) => !crossCls.has(c)), "换向后 layerstyle 器官扫净");
	ok(cross.graph["901"] === undefined && cross.graph["902"] === undefined && cross.graph["903"] === undefined, "换向后 Goohai 死残留也不留（两套都扫）");
	ok(cross.chain.nodes.every((id) => cross.graph[id] !== undefined), "换向后 goohai 模板齐全");
}

{
	// 反向脏图：goohai 图上留着 layerstyle 死器官（KSampler/ResizeImageMaskNode）。
	const dirty = clone(GOOHAI);
	dirty["911"] = { class_type: "KSampler", inputs: { seed: 1, steps: 8, sampler_name: "euler" }, _meta: { title: "残留采样" } };
	dirty["912"] = { class_type: "ResizeImageMaskNode", inputs: { resize_type: "match size" }, _meta: { title: "残留缩放" } };
	const swap = swapInpaintChain(clone(dirty), { to: "layerstyle", kind: "inpaint" });
	ok(swap.applied === true && swap.problems.length === 0, "脏 goohai 换向 layerstyle applied");
	ok(swap.graph["911"] === undefined && swap.graph["912"] === undefined, "layerstyle 死残留也被扫掉（双向对称）");
	ok(INPAINT_CHAIN_KIT_CLASSES.goohai.every((c) => !classesIn(swap.graph).has(c)), "goohai 器官照旧扫净");
}

/* ---------------- §3 活支路残留 ⇒ 拒绝，图一个字节不改 ---------------- */

{
	const dirty = dirtyLayerstyle();
	const main = nodeIdByClass(dirty, "LoadImage");
	dirty["950"] = { class_type: "GH_CropRestore", inputs: { 接缝: [main, 0], 裁剪图像: [main, 0] }, _meta: { title: "用户自接回补" } };
	dirty["952"] = { class_type: "SaveImage", inputs: { images: ["950", 0], filename_prefix: "user/own" }, _meta: { title: "用户自接出图" } };
	const before = JSON.stringify(dirty);
	const swap = swapInpaintChain(clone(dirty), { to: "layerstyle", kind: "inpaint", fromVariant: "layerstyle" });
	ok(swap.applied === false, "活支路残留 ⇒ applied:false");
	ok(swap.problems.some((p) => p.includes("#950") && p.includes("残留")), "problems 点名活残留节点");
	ok(JSON.stringify(swap.graph) === before, "拒绝时图一个字节不改");
}

/* ---------------- §4 chainKitAvailability：枚举/模型字面量缺值 ---------------- */

{
	const info = objectInfoNoSpecs();
	const base = chainKitAvailability(info);
	ok(base.kits.goohai.available === true && base.kits.layerstyle.available === true, "无输入规格 ⇒ 不误报（既有行为保持）");
	ok(base.kits.goohai.missing.length === 0 && base.kits.layerstyle.missingValues.length === 0, "无规格 ⇒ 缺项为空");

	info.KSampler = { input: { required: { sampler_name: [["deis", "dpmpp_2m"], {}], scheduler: [["normal"], {}] } } };
	const verdict = chainKitAvailability(info);
	ok(verdict.kits.layerstyle.available === false, "节点类齐全但模板枚举缺值 ⇒ layerstyle 不可用（不误报为可用）");
	ok(verdict.kits.goohai.available === true, "goohai 模板不用 KSampler ⇒ 不受影响");
	const gaps = verdict.kits.layerstyle.missingValues;
	ok(gaps.some((g) => g.node === "dshic_l_ks" && g.classType === "KSampler" && g.input === "sampler_name" && g.value === "euler"), "missingValues 结构化点名 dshic_l_ks.sampler_name=euler");
	ok(gaps.some((g) => g.input === "scheduler" && g.value === "simple"), "scheduler=simple 缺值也点名");
	ok(verdict.kits.layerstyle.missing.some((m) => m.includes("#dshic_l_ks KSampler.sampler_name") && m.includes("euler")), "missing 描述串进现有回执通道（节点 id/输入/值）");
	ok(missingKitSentence("layerstyle", verdict.kits.layerstyle.missing).includes("euler"), "missingKitSentence 能把缺值说给用户");
	ok(verdict.kits.layerstyle.present === verdict.kits.layerstyle.total, "present/total 仍按节点类计（缺值不混进类计数）");
}

{
	const info = objectInfoNoSpecs();
	info.UNETLoader = { input: { required: { unet_name: [["other_model.safetensors"], {}] } } };
	const withoutGraph = chainKitAvailability(info);
	ok(withoutGraph.kits.goohai.available === true && withoutGraph.kits.layerstyle.available === true, "不给图 ⇒ 加载器字面量无从查（模板没有加载器），不误报");
	const withGraph = chainKitAvailability(info, { graph: GOOHAI });
	for (const variant of ["goohai", "layerstyle"]) {
		ok(withGraph.kits[variant].available === false, `options.graph：远端缺 UNET 模型 ⇒ ${variant} 不可用（稳定帧两套共用）`);
		const gap = withGraph.kits[variant].missingValues.find((g) => g.classType === "UNETLoader" && g.input === "unet_name");
		ok(gap !== undefined && gap.value === UNET_LITERAL, `${variant} missingValues 点名加载器模型字面量`);
		ok(withGraph.kits[variant].missing.some((m) => m.includes("模型文件") && m.includes(UNET_LITERAL)), `${variant} missing 描述说「模型文件」并带值`);
	}
}

{
	// graphLiteralGaps 纯函数：跳过占位符/连线/媒体文件输入/无规格；数字 COMBO 按串比。
	const info = objectInfoNoSpecs();
	info.UNETLoader = { input: { required: { unet_name: [["a.safetensors"], {}] } } };
	info["LayerUtility: CropByMask V2"] = { input: { required: { round_to_multiple: [["8", "16"], {}] } } };
	const graph = {
		8: { class_type: "UNETLoader", inputs: { unet_name: "b.safetensors" } },
		9: { class_type: "UNETLoader", inputs: { unet_name: "{{unet_name}}" } },
		310: { class_type: "LoadImage", inputs: { image: "not_uploaded_yet.png" } },
		c1: { class_type: "LayerUtility: CropByMask V2", inputs: { round_to_multiple: "8", image: ["310", 0] } },
		c2: { class_type: "LayerUtility: CropByMask V2", inputs: { round_to_multiple: "64" } },
	};
	const gaps = graphLiteralGaps(graph, info);
	ok(gaps.length === 2, "只报真缺项（占位符/媒体输入/连线/在列表里的值都跳过）");
	ok(gaps.some((g) => g.node === "8" && g.value === "b.safetensors"), "缺模型点名");
	ok(gaps.some((g) => g.node === "c2" && g.input === "round_to_multiple" && g.value === "64"), "缺枚举点名");
	ok(literalGapSentence(gaps.find((g) => g.node === "8")).includes("模型文件"), "模型缺项措辞");
	ok(graphLiteralGaps(graph, null).length === 0, "没有 /object_info ⇒ 不猜缺项");
}

/* ---------------- §5 swapInpaintChain options.objectInfo 预检 ---------------- */

{
	const info = objectInfoNoSpecs();
	const swap = swapInpaintChain(clone(GOOHAI), { to: "layerstyle", kind: "inpaint", objectInfo: info });
	ok(swap.applied === true && swap.missingLiterals.length === 0, "objectInfo 齐全（无规格）⇒ 照常换链");
}

{
	const info = objectInfoNoSpecs();
	info.UNETLoader = { input: { required: { unet_name: [["other_model.safetensors"], {}] } } };
	const before = JSON.stringify(GOOHAI);
	const swap = swapInpaintChain(clone(GOOHAI), { to: "layerstyle", kind: "inpaint", objectInfo: info });
	ok(swap.applied === false, "远端缺 UNET 模型 ⇒ apply 拒绝（不把类齐全当能跑）");
	ok(swap.problems.some((p) => p.includes("UNETLoader.unet_name") && p.includes(UNET_LITERAL) && p.includes("不在这台 ComfyUI")), "problems 中文缺项清单：节点/输入/值");
	ok(swap.missingLiterals.some((g) => g.classType === "UNETLoader" && g.value === UNET_LITERAL), "missingLiterals 结构化带出");
	ok(JSON.stringify(swap.graph) === before, "拒绝时图一个字节不改");
}

{
	const info = objectInfoNoSpecs();
	delete info.GrowMaskWithBlur;
	const swap = swapInpaintChain(clone(GOOHAI), { to: "layerstyle", kind: "inpaint", objectInfo: info });
	ok(swap.applied === false, "objectInfo 缺目标套节点类 ⇒ 拒绝");
	ok(swap.problems.some((p) => p === missingKitSentence("layerstyle", ["GrowMaskWithBlur"])), "缺类话术与 §3.1 钉死句一致");
}

{
	const info = objectInfoNoSpecs();
	info.KSampler = { input: { required: { sampler_name: [["deis"], {}] } } };
	const swap = swapInpaintChain(clone(GOOHAI), { to: "layerstyle", kind: "inpaint", objectInfo: info });
	ok(swap.applied === false, "模板固定枚举在远端不可用 ⇒ apply 拒绝");
	ok(swap.problems.some((p) => p.includes("dshic_l_ks") && p.includes("sampler_name") && p.includes("euler")), "problems 点名模板节点/输入/值");
}

/* ---------------- §6 probeInpaintChainKits options.graph 透传 ---------------- */

{
	const info = objectInfoNoSpecs();
	info.UNETLoader = { input: { required: { unet_name: [["other_model.safetensors"], {}] } } };
	const fetchImpl = async () => ({ ok: true, status: 200, json: async () => info });
	const withGraph = await probeInpaintChainKits("http://127.0.0.1:9", { fetchImpl, graph: GOOHAI });
	ok(withGraph.ok === true, "probe ok");
	ok(withGraph.kits.goohai.available === false && withGraph.kits.layerstyle.available === false, "probe 带图 ⇒ 缺模型两套都不可用");
	ok(withGraph.kits.layerstyle.missingValues.some((g) => g.input === "unet_name"), "probe missingValues 点名加载器输入");
	const noGraph = await probeInpaintChainKits("http://127.0.0.1:9", { fetchImpl });
	ok(noGraph.kits.goohai.available === true && noGraph.kits.layerstyle.available === true, "probe 不带图 ⇒ 既有行为保持");
}

/* ---------------- §7 本地半真机 check（不可达则跳过） ---------------- */

{
	const live = await probeInpaintChainKits("http://127.0.0.1:8188", { timeoutMs: 4000 });
	if (live.ok !== true) {
		console.log(`§7 SKIP：本地 127.0.0.1:8188 读不到 /object_info（${live.errors.join("；")}）`);
	} else {
		for (const variant of ["goohai", "layerstyle"]) {
			const kit = live.kits[variant];
			ok(typeof kit.available === "boolean" && Array.isArray(kit.missing) && Array.isArray(kit.missingValues), `真机 ${variant} 回执形状齐全`);
			ok(kit.available === (kit.missing.length === 0), `真机 ${variant} available 与缺项清单自洽`);
			console.log(`§7 真机 ${variant}: available=${kit.available} present=${kit.present}/${kit.total} missing=${JSON.stringify(kit.missing)}`);
		}
	}
}

const total = passed + failures.length;
if (failures.length) {
	console.log(`verify-1.0.2-fix-chain-sweep: ${passed}/${total} 条断言通过，${failures.length} 条失败`);
	for (const failure of failures) console.log(`FAIL: ${failure}`);
	process.exit(1);
}
console.log(`verify-1.0.2-fix-chain-sweep: ${passed} checks passed（双向残留清扫、活支路护栏、枚举/模型字面量预检）`);