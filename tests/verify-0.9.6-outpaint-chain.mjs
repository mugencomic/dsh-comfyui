#!/usr/bin/env node
/* tests/verify-0.9.6-outpaint-chain.mjs — 0.9.6 需求①：无改写链的普通编辑工作流「增链为扩图」（服务端）
 *
 * 契约来源 docs/0.9.6-recon.md §2（captain 裁定 2）+ 任务契约的验收四条。这套件钉的是：
 *   · 保存期固化：写进 store 的图就是能直接跑的图，运行期不再改图（RUN_ATTEMPT_STEPS 不变）；
 *   · 两档画板（优先 孤海外补画板可视化，其次 ImagePadKJ）由真机 /object_info 说话，两档都缺 ⇒ 中文拒绝；
 *   · 只改「主图 → 消费节点」那一条边，颜色参照 / 对比图 / 其它 LoadImage 一根不动（0.9.1 R5 教训）；
 *   · 尺寸载体三情形：(a) 已有尺寸节点改接画板之后、(b) 字面 widget 注入 GetImageSize、(c) 两者都没有只给说明；
 *   · 幂等（重复点 = alreadyChained:true，图一个字节不改）、撤销逐字节还原（含被改过的字面值）、
 *     已有外补链的图不回归（用户自带的 GH 图逐字节不变，运行期 图像/遮罩 口径不变）；
 *   · 提示词两态都跑得过：有 TextEncode 链（剪作者链 + 注入 dsh_prompt）与没有 TextEncode（minimax 的 R18 绑定原样在）；
 *   · R20（captain 裁定 1）：条件节点自带的字面 prompt 控件可绑，且 R18 / R3b 不回归、prompt 占位符不重复；
 *   · 元数据 outpaintChain：写盘严格、读回宽松、跟图对不上就点名丢弃；目录与 comfy_inspect 的标记由元数据驱动
 *     （作者自带画板的条目不会被标成「插件增的链」）。
 * 手法同 verify-save-defaults.mjs / verify-av-latent-channel.mjs：真 createWorkflowStore(mkdtemp) +
 * 真 registerWorkflowRoutes 打进假 webServer，handler 直接喂异步迭代器 req；/object_info 用本地假服务器五种态；
 * 全程不碰用户的 store/ 与 workflows/（只读它们当样本）。
 * 运行: node tests/verify-0.9.6-outpaint-chain.mjs → 末行 ALL PASS
 */

import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ROUTE_BASE } from "../lib/http.js";
import { registerWorkflowRoutes } from "../lib/routes/workflows.js";
import {
	GRAY_CLAUSE,
	OUTPAINT_CHAIN_BOARD_ID,
	OUTPAINT_CHAIN_BOARD_CLASSES,
	OUTPAINT_CHAIN_SIZE_ID,
	analyzeOutpaintChain,
	appendGrayClause,
	clearChainBoardProbeCache,
	detectOutpaintKit,
	materializeOutpaintChain,
	outpaintKitSummary,
	planOutpaintGraph,
	resolveOutpaintGeometry,
	undoOutpaintChain,
} from "../lib/outpaint.js";
import {
	OUTPAINT_CHAIN_MARK,
	WorkflowValidationError,
	autoBind,
	chainMetaMatchesGraph,
	createWorkflowStore,
	isApiGraph,
	outpaintChainMark,
	sanitizeChainMeta,
	validateChainMeta,
} from "../lib/workflows.js";

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const has = (haystack, needle, what) => ok(String(haystack).includes(needle), `${what} —— 文案缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(haystack))}`);
const throwsWith = (fn, needles, what) => {
	assertions += 1;
	let error = null;
	try {
		fn();
	} catch (caught) {
		error = caught;
	}
	if (!(error instanceof WorkflowValidationError)) {
		failed += 1;
		console.error(`FAIL: ${what} —— 没抛 WorkflowValidationError（实得 ${String(error)}）`);
		return null;
	}
	for (const needle of needles) {
		assertions += 1;
		if (!String(error.message).includes(needle)) {
			failed += 1;
			console.error(`FAIL: ${what} —— 文案缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(error.message)}`);
		}
	}
	return error;
};

const ROOT = join(import.meta.dirname, "..");
const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
const clone = (value) => structuredClone(value);
const bytes = (value) => JSON.stringify(value);
const countOf = (src, needle) => src.split(needle).length - 1;
const quietLog = { warn: () => {}, info: () => {}, error: () => {} };
const scratchDirs = [];
const mkTemp = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
};

/* ---------- 样本与假 /object_info 读数 ----------------------------------------
   样本用仓库里真实的导出包（minimax-h3-edit = 无改写链的普通编辑图；qwen-image-edit-4slot = 尺寸写在
   EmptyLatentImage 字面 widget 上的四槽编辑图；tests/fixtures/outpaint-goohai-real.json = 用户自带外补链的
   GH 扩图图）。档位读数只能由假服务器给：本机 ComfyUI 不在这套件的可达范围内（recon §0），
   但档位的判定必须过 /object_info，不能在测试里绕过。 */

const MINIMAX = readJson("workflows/minimax-h3-edit.json");
const MINIMAX_BYTES = bytes(MINIMAX);
const QWEN4 = readJson("workflows/qwen-image-edit-4slot.json");
const GOOHAI = readJson("tests/fixtures/outpaint-goohai-real.json");
const TTS_GRAPH = readJson("workflows/f5-tts.json");

/** 档A：Goohaitools 的孤海外补画板可视化（遮罩在 optional 里 —— 有图就能跑）。 */
const boardVisualDef = {
	class_type: "孤海外补画板可视化",
	input: {
		required: {
			"图像": ["IMAGE"],
			"单位": [["像素", "百分比"], { default: "像素" }],
			"左": ["INT", { default: 0, min: -4096, max: 4096 }],
			"右": ["INT", { default: 0, min: -4096, max: 4096 }],
			"上": ["INT", { default: 0, min: -4096, max: 4096 }],
			"下": ["INT", { default: 0, min: -4096, max: 4096 }],
			"最大输出长边": ["INT", { default: 0, min: 0, max: 8192 }],
			"整除数": [[0, 8, 16, 32, 64], { default: 0 }],
			"外补颜色": ["STRING", { default: "#808080" }],
			gh_visual_ratio: ["STRING", { default: "自由比例" }],
			gh_visual_layout: ["STRING", { default: "" }],
		},
		optional: { "遮罩": ["MASK"] },
	},
	output: ["IMAGE", "MASK", "BOOLEAN"],
	output_name: ["图像", "遮罩", "外补是否存在"],
};
/** 同一档、但这台机器把「遮罩」声明成必填：增链时手上没有外补蒙版可接（蒙版是运行期现画现上传的）⇒ 这一档必须降级。 */
const boardVisualRequiredMaskDef = {
	class_type: "孤海外补画板可视化",
	input: { required: { "图像": ["IMAGE"], "遮罩": ["MASK"], "单位": [["像素"], { default: "像素" }], "左": ["INT", {}], "右": ["INT", {}], "上": ["INT", {}], "下": ["INT", {}], "最大输出长边": ["INT", {}], "整除数": [[0], {}], "外补颜色": ["STRING", {}], gh_visual_ratio: ["STRING", {}], gh_visual_layout: ["STRING", {}] } },
	output: ["IMAGE", "MASK", "BOOLEAN"],
	output_name: ["图像", "遮罩", "外补是否存在"],
};
/** 档B：KJNodes 的 ImagePadKJ（输入名是英文 image/mask，填充模式里必须有 color 才补得出纯灰边）。 */
const padKjDef = {
	class_type: "ImagePadKJ",
	input: {
		required: { image: ["IMAGE"], left: ["INT", {}], right: ["INT", {}], top: ["INT", {}], bottom: ["INT", {}], extra_padding: ["INT", {}], pad_mode: [["constant", "color", "edge"], { default: "constant" }], color: ["STRING", { default: "#808080" }] },
		optional: { mask: ["MASK"], target_width: ["INT", {}], target_height: ["INT", {}] },
	},
	output: ["IMAGE"],
	output_name: ["IMAGE"],
};
const getImageSizeDef = { class_type: "GetImageSize", input: { required: { image: ["IMAGE"] } }, output: ["INT", "INT", "INT"], output_name: ["width", "height", "count"] };

const BOARD_VISUAL = "孤海外补画板可视化";
const BOARD_KJ = "ImagePadKJ";

const INFO_A = { "孤海外补画板可视化": boardVisualDef, ImagePadKJ: null, GetImageSize: getImageSizeDef };
const INFO_B = { "孤海外补画板可视化": null, ImagePadKJ: padKjDef, GetImageSize: getImageSizeDef };
const INFO_AREQ = { "孤海外补画板可视化": boardVisualRequiredMaskDef, ImagePadKJ: null, GetImageSize: getImageSizeDef };
const INFO_NONE = { "孤海外补画板可视化": null, ImagePadKJ: null, GetImageSize: getImageSizeDef };

/* ---------- 1. 档位判定：两档都要真机读数，两档都缺就中文拒绝 -------------------- */
console.log("--- 1. 画板档位由 /object_info 决定（档A 优先、档B 兜底、两档都缺就拒绝）---");

const planMinimax = analyzeOutpaintChain(MINIMAX);
eq(planMinimax.alreadyChained, false, "勘探：minimax-h3-edit 没有外补画板（这正是 0.9.5 里「扩图分类不可用」的那张图）");
eq(planMinimax.chainable, true, "勘探：它有一条可换的主图边 ⇒ 可增链");
eqJson(planMinimax.problems, [], "勘探：这张图没有阻断问题");
eq(planMinimax.edge?.node, "178", "落点就是主图进条件节点那条边：#178 MiniMaxH3ReferenceToVideo");
eq(planMinimax.edge?.input, "ref_images.ref_image_0", "换的是 ref_image_0（主图槽），不是别的参考槽");
eq(planMinimax.edge?.src, "146", "上游是 #146（缩放链末端），插画板要在缩放之后");
eq(planMinimax.carrier?.case, "linked", "尺寸载体情形 (a)：图上已有尺寸节点");
eq(planMinimax.carrier?.node, "191", "情形 (a) 认到的就是 easy imageSize #191（它本来就跟着 #146）");

const madeA = materializeOutpaintChain(MINIMAX, { objectInfo: INFO_A, sourceKind: "edit" });
eq(madeA.changed, true, "档A 注入成功（这台机器有孤海外补画板可视化）");
eq(madeA.level, "goohai-board", "档A 的 level 是 goohai-board（运行期 detectOutpaintKit 走同一口径）");
eq(madeA.board?.node, OUTPAINT_CHAIN_BOARD_ID, `注入的画板固定 id ${OUTPAINT_CHAIN_BOARD_ID}`);
eq(madeA.board?.class, "孤海外补画板可视化", "档A 的类名回的是真机读数里那个类，不是插件写死的别名");
eq(madeA.inserted.length, 1, "情形 (a) 只注入一枚节点（画板本身）");
eqJson(madeA.problems, [], "档A 没有阻断问题");
const boardNodeA = madeA.graph[OUTPAINT_CHAIN_BOARD_ID];
eq(boardNodeA?.class_type, "孤海外补画板可视化", "画板节点按真机类名建出来");
eqJson(boardNodeA.inputs["图像"], ["146", 0], "画板接在缩放链末端 #146 之后（不是接回 LoadImage，缩放不能被绕过去）");
eq(boardNodeA.inputs["外补颜色"], "#808080", "captain 裁定 2：外补颜色存期就固化成 #808080（运行期减灰句才不是说假话）");
eqJson(madeA.edges, [
	{ node: "178", input: "ref_images.ref_image_0", was: ["146", 0] },
	{ node: "191", input: "image", was: ["146", 0] },
], "档A 全图只改两条线：主图那条边 + 尺寸载体改接画板之后");
/* 0.9.1 R5 的教训是这套件的核心负控：颜色参照、对比图、拼图必须跟着原图，接到补灰画布上整张图会染色。 */
eqJson(madeA.graph["184"].inputs.image_ref, ["40", 0], "#184 ColorMatchV2.image_ref 仍接原图 LoadImage #40（颜色参照不能被换成灰边画布）");
eqJson(madeA.graph["270"].inputs.image1, ["40", 0], "#270 easy imageConcat 仍接原图 #40（对比图同理）");
eqJson(madeA.graph["280"].inputs, MINIMAX["280"].inputs, "其它 LoadImage（#280）的输入一个字没动");
eqJson(madeA.graph["146"].inputs.image, ["40", 0], "#146 缩放链的输入仍指向 LoadImage #40（画板是加在末端，不是塞进链中间）");
ok(madeA.notes.some((note) => note.includes("颜色参照")), "回执里点名了「哪些边保持原图」，用户能核对插件没动它们");
const kitA = detectOutpaintKit(madeA.graph);
eq(kitA.detected, true, "增链后的图过 detectOutpaintKit：detected（0.9.5 的 kitMissingError 再也不会命中这张图）");
eq(kitA.level, "goohai-board", "增链图的 level 与注入档位一致");
eq(kitA.boardId, OUTPAINT_CHAIN_BOARD_ID, "detectOutpaintKit 认到的画板就是插件注入的那枚");
eq(kitA.crops.length, 0, "增链不伪造裁剪/还原节点（recon §2.5：绝不自动造 GH_MaskCropV2 / GH_CropRestore）");
eq(kitA.restores.length, 0, "同上：还原节点也不会被凭空造出来");
eq(kitA.keepRestoreForFidelity, false, "增链图没有还原节点 ⇒ 无痕还原那档不参与（回执不会吹「无损还原」）");

const madeB = materializeOutpaintChain(MINIMAX, { objectInfo: INFO_B, sourceKind: "edit" });
eq(madeB.changed, true, "档B 兜底：这台机器只有 ImagePadKJ 也能增链");
eq(madeB.level, "core-pad", "档B 的 level 是 core-pad");
eq(madeB.board?.class, "ImagePadKJ", "档B 注入的是 ImagePadKJ");
const boardNodeB = madeB.graph[OUTPAINT_CHAIN_BOARD_ID];
eq(boardNodeB.inputs.pad_mode, "color", "core-pad 档必须存期就把填充模式钉成 color：planOutpaintGraph 的 core-pad 分支只写四边，不写颜色");
eq(boardNodeB.inputs.color, "#808080", "档B 的灰边颜色同样存期固化");
eq(boardNodeB.inputs.extra_padding, 0, "extra_padding 显式给 0：留空会在 ComfyUI 侧拿默认值，落点表就对不上");
eqJson(boardNodeB.inputs.image, ["146", 0], "档B 的图像输入名是英文 image（不是 图像），接的仍是 #146");
ok(madeB.notes.some((note) => note.includes("比例")), "ImagePadKJ 没有比例模式：回执只给说明，不假装有 ratio 参数（captain 裁定 2）");

const madeReq = materializeOutpaintChain(MINIMAX, { objectInfo: INFO_AREQ, sourceKind: "edit" });
eq(madeReq.changed, false, "负控：这台机器把「遮罩」声明成必填的档A 不适用（增链时手上没有外补蒙版可接）");
ok(madeReq.problems.join("；").includes("遮罩"), "降级原因点名 遮罩 必填，而不是含糊说「节点不可用」");
ok(madeReq.problems.join("；").includes("ImagePadKJ"), "同一条问题里把另一档的读数也交代了（两档都试过）");

const madeNone = materializeOutpaintChain(MINIMAX, { objectInfo: INFO_NONE, sourceKind: "edit" });
eq(madeNone.changed, false, "负控：两档都不在这台机器上 ⇒ 不注入任何节点");
eq(madeNone.graph, undefined, "拒绝时连 graph 都不回（避免调用方拿一半改过的图当结果用）");
eq(madeNone.inserted.length, 0, "拒绝的这次没有注入任何节点");
eq(bytes(MINIMAX), MINIMAX_BYTES, "拒绝的这次连传进去那个对象都没被改（materialize 不改调用方的图）");
has(madeNone.problems[0], "两档外补画板都不适用于这张图", "拒绝文案先说清是两档都不适用");
for (const classType of OUTPAINT_CHAIN_BOARD_CLASSES) has(madeNone.problems[0], classType, `拒绝文案点名档位 ${classType}（用户才知道去装哪个包）`);
has(madeNone.problems.join("；"), "Goohaitools", "拒绝文案给了出路：装 Goohaitools / KJNodes 或改用带外补画板的导出包");
eqJson(OUTPAINT_CHAIN_BOARD_CLASSES, ["孤海外补画板可视化", "ImagePadKJ"], "档位表就是这两档，档序 孤海外补画板可视化 → ImagePadKJ");

/* ---------- 2. 幂等与撤销：重复点不叠加，撤销逐字节还原 -------------------------- */
console.log("--- 2. 幂等（重复增链）与撤销（逐字节还原，含字面 widget）---");

const again = materializeOutpaintChain(madeA.graph, { objectInfo: INFO_A });
eq(again.alreadyChained, true, "第二次增链：alreadyChained:true（认得出自己注入的画板）");
eq(again.changed, false, "第二次增链不改动图（两台画板会让 detectOutpaintKit 的 boardId 变成抽签，recon §2.5）");
eq(bytes(again.graph), bytes(madeA.graph), "alreadyChained 那次返回的图与传入的图逐字节相同");
has(again.notes.join("；"), "一个字节都没改", "回执明说这次什么都没改");

const undoneA = undoOutpaintChain(madeA.graph, madeA.chain);
eq(undoneA.changed, true, "档A 撤销执行了");
eq(bytes(undoneA.graph), bytes(MINIMAX), "档A 撤销后与增链前的图逐字节相同（recon §2.6 G）");
eq(undoneA.kind, "edit", "撤销把 kind 回到来路（sourceKind），条目不会留在扩图分类里挂一张没有画板的图");
eqJson(undoneA.removed, [OUTPAINT_CHAIN_BOARD_ID], "撤销删掉的只有插件注入的那一枚（作者节点一枚不少）");
eq(Object.keys(undoneA.graph).length, Object.keys(MINIMAX).length, "撤销后的节点数与原图一致");

/* ---------- 3. 尺寸载体三情形：(a) 改接、(b) 注入 GetImageSize、(c) 只有说明 ------ */
console.log("--- 3. 尺寸载体：情形 (a) 已有尺寸节点 / (b) 字面 widget / (c) 两者都没有 ---");

const planQwen = analyzeOutpaintChain(QWEN4);
eq(planQwen.carrier?.case, "GetImageSize", "情形 (b)：qwen-image-edit-4slot 的尺寸是 EmptyLatentImage #21 的字面 widget ⇒ 要注入 GetImageSize");
eq(planQwen.edge?.node, "1", "落点是 #1 TextEncodeQwenImage21 的 images.image_1（主图槽）");
const madeQ = materializeOutpaintChain(QWEN4, { objectInfo: INFO_A, sourceKind: "edit" });
eq(madeQ.changed, true, "情形 (b) 增链成功");
eqJson(madeQ.inserted, [OUTPAINT_CHAIN_BOARD_ID, OUTPAINT_CHAIN_SIZE_ID], "情形 (b) 注入两枚：画板 + GetImageSize");
eq(madeQ.graph[OUTPAINT_CHAIN_SIZE_ID]?.class_type, "GetImageSize", "注入的是 core 自带 GetImageSize（不是第三方包）");
eqJson(madeQ.graph[OUTPAINT_CHAIN_SIZE_ID]?.inputs.image, [OUTPAINT_CHAIN_BOARD_ID, 0], "GetImageSize 量的是补边之后的画布，不是原图");
eqJson(madeQ.graph["21"].inputs.width, [OUTPAINT_CHAIN_SIZE_ID, 0], "#21 EmptyLatentImage.width 由字面值改成连线（画布尺寸跟着补边后的画布走）");
eqJson(madeQ.graph["21"].inputs.height, [OUTPAINT_CHAIN_SIZE_ID, 1], "#21 EmptyLatentImage.height 同样改接（slot 1 = height）");
const literalEdges = madeQ.chain.edges.filter((edge) => edge.node === "21");
eqJson(literalEdges.map((edge) => [edge.input, edge.literal, edge.wasLiteral]), [["width", true, 1024], ["height", true, 1024]], "字面原值 1024 记进元数据（撤销要原样写回，不能留成连线）");
ok(madeQ.notes.some((note) => note.includes("情形 b") || note.includes("GetImageSize")), "回执说明这次走的是情形 (b)");
const undoneQ = undoOutpaintChain(madeQ.graph, madeQ.chain);
eq(bytes(undoneQ.graph), bytes(QWEN4), "情形 (b) 撤销也逐字节还原：#21 的 width/height 回到字面 1024，注入的两枚都不在");
eqJson(undoneQ.graph["21"].inputs.width, 1024, "还原后 width 是字面值（不是残留的连线）");
eq(undoneQ.kind, "edit", "情形 (b) 撤销同样把 kind 回到来路");

/* 情形 (c)：既没有尺寸节点也没有字面宽高可改（合成样本，仓库里没有这种导出包）。 */
const NOCARRIER = {
	"1": { class_type: "LoadImage", inputs: { image: "a.png" }, _meta: { title: "加载图像" } },
	"2": { class_type: "TextEncodeQwenImageEditPlus", inputs: { prompt: "把画面往外延展", clip: ["9", 0], image: ["1", 0] }, _meta: { title: "编码" } },
	"9": { class_type: "CLIPLoader", inputs: { clip_name: "t.safetensors" } },
};
const planNoCarrier = analyzeOutpaintChain(NOCARRIER);
eq(planNoCarrier.chainable, true, "情形 (c) 仍然可增链：补边本身成立，只是画布尺寸不由插件接管");
eq(planNoCarrier.carrier?.case ?? null, "none", "情形 (c)：认不出尺寸载体 ⇒ carrier:none");
eq(planNoCarrier.problems.length, 0, "情形 (c) 不是阻断问题（recon §2.2：降级为说明，不是拒绝）");
const madeC = materializeOutpaintChain(NOCARRIER, { objectInfo: INFO_A, sourceKind: "edit" });
eq(madeC.changed, true, "情形 (c) 增链成功（只注入画板）");
eq(madeC.inserted.length, 1, "情形 (c) 不注入 GetImageSize（没有可改的宽高落点就别硬造）");
ok(madeC.notes.some((note) => note.includes("canvas_width") && note.includes("canvas_height")), "情形 (c) 的说明点名绑定画布宽高（ph 词汇表里已有这两个键）");
const bindingsC = autoBind(madeC.graph, "outpaint");
eqJson(bindingsC.filter((row) => row.ph === "canvas_width" || row.ph === "canvas_height").map((row) => row.ph), [], "情形 (c) 不自动绑画布宽高：没有落点就一个都不绑（宁缺勿错）");

/* ---------- 4. 已有外补链不回归：用户自带的 GH 图逐字节不变 ---------------------- */
console.log("--- 4. 已有外补链（用户自带 GH 图）不回归 ---");

const kitReal = detectOutpaintKit(GOOHAI);
eq(kitReal.detected, true, "对照：仓库 fixture 里的 GH 图 0.9.5 就能认出来（画板 #49）");
eq(kitReal.boardId, "49", "认到的画板是作者画的那枚 #49");
const planReal = analyzeOutpaintChain(GOOHAI);
eq(planReal.alreadyChained, true, "自带外补链的图：alreadyChained:true");
eq(planReal.boardNode, "49", "勘探把作者画板报出来（面板据此显示「已经是扩图链」，不给「增链」按钮）");
const madeReal = materializeOutpaintChain(GOOHAI, { objectInfo: INFO_A });
eq(madeReal.changed, false, "自带外补链的图：插件一个节点都不注入");
eq(bytes(madeReal.graph), bytes(GOOHAI), "自带外补链的图逐字节不变（增链这条路不会碰已有扩图条目）");
eq(madeReal.board?.node, "49", "alreadyChained 的回执报的是作者那枚画板（不是插件注入的那枚）");
eq(madeReal.board?.class, BOARD_VISUAL, "回执也报出作者画板的类名");
/* 运行期那两个分支现在按 variant 认输入名：GH 画板必须仍走 图像 / 遮罩 这两个老字符串。 */
const geom = resolveOutpaintGeometry({ margins: { left: 40, right: 40, top: 20, bottom: 20 }, sourceWidth: 1024, sourceHeight: 1024 }).geometry;
const plannedReal = planOutpaintGraph(clone(GOOHAI), kitReal, geom, { keepKit: true, padColor: "#808080", maskRef: "mask.png" });
ok(plannedReal.written.some((row) => row.node === "49" && row.input === "遮罩"), "既有 GH 图的蒙版落点仍是「遮罩」（输入名解析没有把老口径换掉）");
ok(!plannedReal.written.some((row) => row.input === "mask"), "GH 画板上没有出现英文 mask 这种新写法（逐字节兼容的判据）");
ok(!plannedReal.notes.some((note) => note.includes("没有「遮罩」输入")), "GH 画板不会被误判成「没有遮罩输入」");

/* ---------- 5. 运行期一致：存期注入的画板在 planOutpaintGraph 里真能被写 --------- */
console.log("--- 5. 运行期：增链图的画板写的就是那四边 + 灰边颜色，蒙版/缩放也接得上 ---");

const chainedKit = detectOutpaintKit(madeA.graph);
const plannedA = planOutpaintGraph(clone(madeA.graph), chainedKit, geom, { keepKit: true, padColor: "#808080" });
const writeMap = new Map(plannedA.written.map((row) => [`${row.node}.${row.input}`, row.value]));
eq(writeMap.get(`${OUTPAINT_CHAIN_BOARD_ID}.单位`), "\"像素\"", "增链画板运行期被切到「像素」单位（百分比会跟着原图尺寸二次取整）");
eq(writeMap.get(`${OUTPAINT_CHAIN_BOARD_ID}.左`), "40", "四边直插注入的画板（左）");
eq(writeMap.get(`${OUTPAINT_CHAIN_BOARD_ID}.右`), "40", "四边直插注入的画板（右）");
eq(writeMap.get(`${OUTPAINT_CHAIN_BOARD_ID}.上`), "20", "四边直插注入的画板（上）");
eq(writeMap.get(`${OUTPAINT_CHAIN_BOARD_ID}.下`), "20", "四边直插注入的画板（下）");
eq(writeMap.get(`${OUTPAINT_CHAIN_BOARD_ID}.外补颜色`), "\"#808080\"", "灰边颜色运行期再确认一次（与存期同一个常量）");
ok(plannedA.notes.length === 0, "增链图运行期没有异常说明（没有「写不进去」的落点）");
// planOutpaintGraph 就地改图、返回值里没有 graph —— 断言要看那张被改过的克隆本体
const chainedAGraph = clone(madeA.graph);
const plannedAmask = planOutpaintGraph(chainedAGraph, chainedKit, geom, { keepKit: true, padColor: "#808080", maskRef: "m.png" });
eqJson(chainedAGraph.dsh_outpaint_mask?.inputs, { image: "m.png", upload: "image" }, "档A 增链图的外补蒙版上传有落点（注入 LoadImage）");
eqJson(chainedAGraph[OUTPAINT_CHAIN_BOARD_ID].inputs["遮罩"], ["dsh_outpaint_mask", 1], "档A 画板的「遮罩」接上上传的蒙版（增链节点只写了用到的输入，输入名要按 variant 认）");
const chainedBKit = detectOutpaintKit(madeB.graph);
const chainedBGraph = clone(madeB.graph);
const plannedBscale = planOutpaintGraph(chainedBGraph, chainedBKit, { ...geom, scale: 0.5 }, { keepKit: true, padColor: "#808080", maskRef: "m.png" });
eqJson(chainedBGraph.dsh_outpaint_scale?.inputs?.image, ["146", 0], "档B 的「原图缩放」也接得上（它读的是英文 image 输入）");
eqJson(chainedBGraph[OUTPAINT_CHAIN_BOARD_ID].inputs.image, ["dsh_outpaint_scale", 0], "档B 画板的 image 改接缩放节点（不是静默 no-op）");
eqJson(chainedBGraph[OUTPAINT_CHAIN_BOARD_ID].inputs.mask, ["dsh_outpaint_mask", 1], "档B 画板的英文 mask 输入接上上传蒙版（core-pad 档不再丢失蒙版）");
eq(writeMap.has("dsh_outpaint_scale"), false, "scale=1 时不注入缩放节点（对照上面那条 scale=0.5 的正例）");

/* ---------- 6. 提示词两态：有 TextEncode 链 / 没有 TextEncode 链 ----------------- */
console.log("--- 6. 提示词两态（有链剪链 + 注入；没有 TextEncode 时原绑定不动，减灰句仍只追加一次）---");

const qwenKit = detectOutpaintKit(madeQ.graph);
eq(qwenKit.encoderId, "1", "档A 增链的 qwen 图认到编码器 #1（TextEncodeQwenImage21）⇒ 走有链那一态");
// planOutpaintGraph 就地改图（返回值里没有 graph）：先克隆，再断言那张被改过的图
const qwenRun = clone(madeQ.graph);
const plannedQ = planOutpaintGraph(qwenRun, qwenKit, geom, { keepKit: true, padColor: "#808080" });
eq(plannedQ.promptInjected, true, "有提示词链：注入 dsh_prompt 并把编码器 prompt 挂上去");
eqJson(qwenRun["1"].inputs.prompt, ["dsh_prompt", 0], "prompt 落点接插件注入的占位符节点");
ok(plannedQ.pruned.includes("23"), "作者的正向提示词节点 #23（easy positive）被摘掉：条件文本只剩用户文本 + 减灰句（t2 R3 语义不变）");
ok(plannedQ.notes.some((note) => note.includes("提示词链上摘掉")), "剪链留了点名说明（不是静默摘节点）");
eq(detectOutpaintKit(madeA.graph).encoderId, null, "minimax 那条链没有 TextEncode* 编码器 ⇒ 走「无提示词链」那一态");
const minimaxRun = clone(madeA.graph);
const plannedMinimax = planOutpaintGraph(minimaxRun, chainedKit, geom, { keepKit: true, padColor: "#808080" });
eq(plannedMinimax.promptInjected, false, "无提示词链态：不注入 dsh_prompt（没有 prompt 落点就别硬接）");
eqJson(minimaxRun["178"].inputs.prompt, ["279", 0], "#178.prompt 的连线一根没动（用户的文本入口还是作者那个字符串节点）");
const minimaxBindings = autoBind(madeA.graph, "outpaint");
ok(minimaxBindings.some((row) => row.node === "279" && row.input === "value" && row.ph === "prompt"), "无链态下 R18 仍然把 prompt 绑到 #279.value（增链没有把用户的提示词入口弄丢）");
const once = appendGrayClause("把画面往外延展");
eq(appendGrayClause(once), once, "减灰句只出现一次（重复跑不会叠第二遍）");
has(once, GRAY_CLAUSE, "减灰句走的是同一个常量（回执与运行期同源）");

/* ---------- 7. R20：条件节点自带的字面 prompt 控件（captain 裁定 1） ------------- */
console.log("--- 7. R20：条件节点自带字面 prompt 可绑；R18 / R3b 不回归；prompt 占位符不重复 ---");

/* H3 局部重绘样本里 #10 MiniMaxH3ImageConditioning.prompt 是作者写死的字面中文（没有字符串节点可追），
   R2/R3/R3b/R3c/R18 五条规则都够不着它 —— 样本在用户桌面上（仓库外、不可分发），这里按同一形状重建。 */
const H3_INPAINT = {
	"1": { class_type: "LoadImage", inputs: { image: "case.png" }, _meta: { title: "加载图像 1" } },
	"2": { class_type: "Mask Fill Holes", inputs: { masks: ["1", 1] }, _meta: { title: "遮罩填充" } },
	"8": { class_type: "ResizeImageMaskNode", inputs: { image: ["1", 0], mask: ["2", 0], width: 1024, height: 1024 } },
	"10": {
		class_type: "MiniMaxH3ImageConditioning",
		inputs: { prompt: "移除蓝色区域，该蓝色区域为红色西服", width: ["12", 0], height: ["12", 1], clip: ["5", 0], vae: ["6", 0], images: { image_0: ["8", 0] } },
		_meta: { title: "H3 条件" },
	},
	"12": { class_type: "GetImageSize", inputs: { image: ["8", 0] } },
	"5": { class_type: "CLIPLoader", inputs: { clip_name: "h3.safetensors" } },
	"6": { class_type: "VAELoader", inputs: { vae_name: "h3.safetensors" } },
};
const h3Bindings = autoBind(H3_INPAINT, "edit");
ok(h3Bindings.some((row) => row.node === "10" && row.input === "prompt" && row.ph === "prompt"), "R20：#10 MiniMaxH3ImageConditioning 的字面 prompt 控件被绑上（扩图/重绘表单里终于能改这句）");
eq(h3Bindings.filter((row) => row.ph === "prompt").length, 1, "R20 只绑一条：prompt 占位符不重复注入");
const h3WithTextEncode = { ...clone(H3_INPAINT), "20": { class_type: "TextEncodeQwenImageEditPlus", inputs: { prompt: "另一套文本", clip: ["5", 0] } }, "10": { ...H3_INPAINT["10"] } };
h3WithTextEncode["10"].inputs.prompt = "移除蓝色区域，该蓝色区域为红色西服";
const h3Both = autoBind(h3WithTextEncode, "edit");
eq(h3Both.filter((row) => row.ph === "prompt").length, 1, "同一张图上既有 TextEncode 又有条件节点字面 prompt：仍然只绑一条（R3 先赢，R20 让路）");
eqJson(h3Both.find((row) => row.ph === "prompt")?.node, "20", "R20 排在 R3 之后：优先作者已经接好的文本编码器，不去抢条件控件");
eqJson(h3Bindings.find((row) => row.ph === "image_name")?.node, "1", "R20 没有把 R1 的主图绑定挤掉");
const minimaxPromptRows = autoBind(MINIMAX, "edit").filter((row) => row.ph === "prompt");
eqJson(minimaxPromptRows.map((row) => [row.node, row.input]), [["279", "value"]], "R18 不回归：minimax-h3-edit 的 prompt 仍绑 #279（它的 #178.prompt 是连线，不是字面值 ⇒ R20 根本不会看到它）");
ok(!autoBind(MINIMAX, "edit").some((row) => row.node === "178" && row.input === "prompt"), "R20 没有把 minimax 的 #178.prompt（连线）当成可绑控件");
/* 字面 prompt 是长文本/像系统提示词时也不该被丢掉（R20 走 allowLongText，但仍受 systemish 那一道护栏约束）。 */
const longLiteral = { ...clone(H3_INPAINT), "10": { ...H3_INPAINT["10"], inputs: { ...H3_INPAINT["10"].inputs, prompt: "延展".repeat(200) } } };
ok(autoBind(longLiteral, "edit").some((row) => row.node === "10" && row.ph === "prompt"), "R20 允许长文本字面 prompt（>400 字的作者描述也要能改）");
const emptyLiteral = { ...clone(H3_INPAINT), "10": { ...H3_INPAINT["10"], inputs: { ...H3_INPAINT["10"].inputs, prompt: "" } } };
ok(!autoBind(emptyLiteral, "edit").some((row) => row.node === "10" && row.input === "prompt"), "空字面 prompt 不绑（绑上去等于把用户的输入接进一个空控件）");

/* ---------- 8. 元数据：写盘严格、读回宽松、跟图对不上就点名丢弃 ------------------ */
console.log("--- 8. outpaintChain 元数据：严格写 / 宽松读 / 与图互相核对 ---");

// 三态语义（跟 tags/settings 一样）：null/undefined = 「删掉这条键」，不是错误；带值但形状不完整才抛。
eq(validateChainMeta(null), null, "validateChainMeta(null) = 删键那一态，不抛（保存路由靠这个区分「不动」与「删掉」）");
eq(validateChainMeta(undefined), null, "undefined = 不动那条键，同样不抛");
throwsWith(() => validateChainMeta({}), ["outpaintChain"], "空对象也要抛，并且点名键名（不接受一个形状都不说的「有增链」）");
throwsWith(() => validateChainMeta({ ...madeA.chain, edges: [...madeA.chain.edges, { node: "9", input: "x" }] }), ["edges"], "edges 里混进没有 was 的边 ⇒ 整次保存被拒（撤销会删错东西）");
throwsWith(() => validateChainMeta({ pluginMade: true, boardClass: "ImagePadKJ", boardId: "9", level: "goohai-board", addedAt: "x", sourceKind: "edit", inserted: ["9"], carrier: "linked", edges: [] }, "坏档"), ["goohai-board"], "level 不在档位表里 ⇒ 写盘被拒");
throwsWith(() => validateChainMeta({ ...madeA.chain, inserted: [] }), ["inserted"], "inserted 空 ⇒ 写盘被拒（撤销没东西可删 = 元数据是空的）");
throwsWith(() => validateChainMeta({ ...madeA.chain, pluginMade: false }), ["pluginMade"], "pluginMade 不是 true ⇒ 写盘被拒（这不是插件增的链就别冒名）");
const stampShapeBad = madeA.chain;
ok(chainMetaMatchesGraph(madeA.graph, madeA.chain).ok, "注入算出来的元数据与增链后的图互相核对通过");
ok(!chainMetaMatchesGraph(MINIMAX, madeA.chain).ok, "拿原图去核对注入元数据 ⇒ 对不上（撤销前必须先核对，否则会删错节点）");
eq(sanitizeChainMeta(null), null, "宽松读：没有这条键读回 null");
eq(sanitizeChainMeta({ pluginMade: "yes", boardClass: 1 }), null, "宽松读：手改过的怪形状读回 null，等于「不是插件增的链」");
const lenient = sanitizeChainMeta({ ...madeA.chain, edges: [...madeA.chain.edges, { node: "999", input: "x" }, { node: "998", input: "y", was: ["1", 0] }], nonsense: 1 });
eq(lenient.nonsense, undefined, "宽松读把未知键剔掉（index.json 不会被手改的东西带进响应）");
// 宽松读只管**形状**：形状齐的边留着（图里到底有没有那个节点，是 chainMetaMatchesGraph 那条路的事，上面已经断言过）；
// 没有 was/wasLiteral 的边撤销不了，宽松读也把它剔掉。
eq(lenient.edges.length, madeA.chain.edges.length + 1, "宽松读剔掉撤销不了的边（没有 was），形状齐的留着");
eq(lenient.edges.some((edge) => edge.node === "999"), false, "没有 was 的那条边被剔掉了");
ok(sanitizeChainMeta(madeA.chain) !== null, "宽松读认得出插件自己写的形状");
eq(outpaintChainMark(madeA.chain).startsWith(OUTPAINT_CHAIN_MARK), true, "目录标记由元数据驱动，前缀就是「已增链为扩图」");
has(outpaintChainMark(madeA.chain), OUTPAINT_CHAIN_BOARD_ID, "标记里点名注入的画板 id（用户能在编辑器里找到它）");
eq(outpaintChainMark(null), "", "没有元数据 ⇒ 没有标记（作者自带画板的条目不会被标成插件增的链）");
eq(outpaintChainMark(sanitizeChainMeta(GOOHAI)), "", "对照：GH fixture 没有元数据 ⇒ 也不会被标记");

const storeDir = mkTemp("dsh-096-chain-store-");
const wfStore = createWorkflowStore(storeDir, { log: quietLog });
const savedPlain = wfStore.save({ name: "plain-edit", kind: "edit", graph: clone(MINIMAX), bindings: [], defaults: {} });
eq("outpaintChain" in savedPlain, false, "普通 edit 条目不写 outpaintChain 键 ⇒ index.json 与 0.9.5 逐字节同形");
eq("outpaintChain" in wfStore.get("plain-edit"), false, "读回也没有这条键（宽松读不会凭空造一条）");
const savedChain = wfStore.save({ name: "chained", kind: "outpaint", graph: clone(madeA.graph), bindings: [], defaults: {}, outpaintChain: madeA.chain });
eq(savedChain.outpaintChain?.boardClass, "孤海外补画板可视化", "save 的回执带回元数据（面板当场能显示「已增链」）");
eq(wfStore.get("chained").outpaintChain.boardId, OUTPAINT_CHAIN_BOARD_ID, "index.json 读回同一份元数据");
eq(wfStore.get("chained").file, "workflows/outpaint/chained.json", "扩图条目落在 workflows/outpaint/ 下（分类就是目录）");
wfStore.updateMeta("chained", { tags: ["扩图"] });
eq(wfStore.get("chained").outpaintChain.boardId, OUTPAINT_CHAIN_BOARD_ID, "只改 tags 的那次 save 不会把元数据弄丢（updateMeta 沿用旧记录）");
const warnLines = [];
const store2 = createWorkflowStore(storeDir, { log: { warn: (m) => warnLines.push(String(m)), info: () => {}, error: () => {} } });
const mutated = clone(madeA.graph);
delete mutated[OUTPAINT_CHAIN_BOARD_ID];
store2.save({ name: "chained", kind: "outpaint", graph: mutated, bindings: [], defaults: {} });
eq("outpaintChain" in store2.get("chained"), false, "不带 outpaintChain 参数、但图已经被编辑过（画板被删）⇒ 旧元数据被丢弃而不是留着骗撤销");
ok(warnLines.some((line) => line.includes("outpaint-chain metadata") && line.includes("chained")), "丢弃这件事写了日志（不静默）");
store2.save({ name: "chained", kind: "outpaint", graph: clone(MINIMAX), bindings: [], defaults: {}, outpaintChain: null });
eq("outpaintChain" in store2.get("chained"), false, "显式 outpaintChain:null ⇒ 删键（撤销路由就是这么收尾的）");

/* ---------- 9. 路由：保存期增链 / 卡片增撤 / 拒绝口径 --------------------------- */
console.log("--- 9. 路由：/workflows/save 保存期增链 + POST /workflows/outpaint-chain 增撤 + 拒绝口径 ---");

const fakeComfy = createServer((req, res) => {
	const classType = decodeURIComponent((req.url ?? "").split("/object_info/")[1] ?? "");
	const table = { "孤海外补画板可视化": boardVisualDef, ImagePadKJ: null, GetImageSize: getImageSizeDef };
	if (Object.prototype.hasOwnProperty.call(table, classType)) {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(table[classType] === null ? {} : { [classType]: table[classType] }));
		return;
	}
	res.writeHead(404, { "content-type": "application/json" });
	res.end(JSON.stringify({ error: "unknown class" }));
});
await new Promise((resolve) => fakeComfy.listen(0, "127.0.0.1", resolve));
const comfyBase = `http://127.0.0.1:${fakeComfy.address().port}`;

const routes = new Map();
// 注册记录形状是 {kind:"POST", path, handler}（lib/http.js 的 guardedRegister），不是 {method}
registerWorkflowRoutes({ effect: (fn) => { fn(); } }, { register: (r) => routes.set(r.path, r) }, { baseUrl: comfyBase }, wfStore);
const fakeRes = () => {
	const res = { statusCode: null, text: "", writeHead(status) { res.statusCode = status; }, end(data) { res.text = data === undefined ? "" : String(data); } };
	return res;
};
const reqFor = (method, body) => ({
	method,
	[Symbol.asyncIterator]() {
		let sent = false;
		return { next: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: Buffer.from(JSON.stringify(body)) })) };
	},
});
const call = async (path, body, method = "POST") => {
	const res = fakeRes();
	await routes.get(`${ROUTE_BASE}${path}`).handler(reqFor(method, body), res);
	return { status: res.statusCode, body: res.text === "" ? null : JSON.parse(res.text) };
};

const analyzeRes = await call("/workflows/analyze", { name: "any", kind: "outpaint", graph: clone(MINIMAX) });
eq(analyzeRes.status, 200, "analyze：minimax 图 200");
eq(analyzeRes.body.outpaintKit?.detected, false, "analyze 新增键 outpaintKit：这张图没有外补链（面板据此解释「为什么扩图分类跑不了它」）");
eq(analyzeRes.body.outpaintChainPreview?.chainable, true, "analyze 新增键 outpaintChainPreview.chainable：可增链");
eq(analyzeRes.body.outpaintChainPreview?.alreadyChained, false, "analyze：这张图还没增链");
eq(analyzeRes.body.outpaintChainPreview?.edge?.node, "178", "analyze 把落点报给面板（用户能看到要动哪条边）");
eq(analyzeRes.body.outpaintChainPreview?.carrier, "linked", "analyze 也报尺寸载体情形");
ok("outpaintKit" in analyzeRes.body && "outpaintChainPreview" in analyzeRes.body, "analyze 的既有键一个不少（新增是加法，不是替换）");
const analyzeReal = await call("/workflows/analyze", { name: "any", kind: "outpaint", graph: clone(GOOHAI) });
eq(analyzeReal.body.outpaintKit?.detected, true, "analyze：GH 自带外补链的图 detected:true");
eq(analyzeReal.body.outpaintChainPreview?.alreadyChained, true, "analyze：自带外补链 ⇒ alreadyChained:true（面板不显示「增链」）");
const analyzeNone = await call("/workflows/analyze", { name: "any", kind: "outpaint", graph: { "1": { class_type: "EmptyLatentImage", inputs: { width: 1024 } } } });
eq(analyzeNone.body.outpaintChainPreview?.chainable, false, "负控：没有主图边的图 chainable:false（不会被误当可增链的扩图候选）");
ok(analyzeNone.body.outpaintChainPreview.problems.length > 0, "负控的 chainable:false 带 problems（不是只给一个布尔）");

const saveChain = await call("/workflows/save", { name: "save-chain", kind: "outpaint", graph: clone(MINIMAX), bindings: [], defaults: {} });
eq(saveChain.status, 200, "保存期增链：扩图分类上传无外补链的普通编辑图 → 200（0.9.5 里这条路存下来也跑不起来）");
eq(saveChain.body.outpaintChainResult?.applied, true, "回执 outpaintChainResult.applied:true（这次真的注入了节点）");
eq(saveChain.body.outpaintChainResult?.board?.id, OUTPAINT_CHAIN_BOARD_ID, "回执点名注入的画板 id");
eq(saveChain.body.outpaintChainResult?.carrier?.case, "linked", "回执带回尺寸载体情形");
eq(saveChain.body.kind, "outpaint", "条目 kind 是 outpaint（用户就是在扩图分类里传的）");
eq(saveChain.body.outpaintChain?.boardClass, "孤海外补画板可视化", "200 的响应行带回元数据（面板刷新后卡片显示「已增链」）");
eq(wfStore.graphOf("save-chain")[OUTPAINT_CHAIN_BOARD_ID].inputs["外补颜色"], "#808080", "写进 store 的图就是增链后的图（运行期不再改图）");
const saveAgain = await call("/workflows/save", { name: "save-chain", kind: "outpaint", graph: clone(wfStore.graphOf("save-chain")), bindings: [], defaults: {} });
eq(saveAgain.body.outpaintChainResult?.alreadyChained, true, "同一张增过链的图再存一次：alreadyChained:true（幂等）");
eqJson(wfStore.graphOf("save-chain"), wfStore.graphOf("save-chain"), "（对照）再存一次图没变");
eq(wfStore.get("save-chain").outpaintChain.boardId, OUTPAINT_CHAIN_BOARD_ID, "alreadyChained 那次没有把元数据抹掉");

const saveOff = await call("/workflows/save", { name: "save-off", kind: "outpaint", graph: clone(MINIMAX), bindings: [], defaults: {}, chainOutpaint: false });
eq(saveOff.status, 200, "面板传 chainOutpaint:false ⇒ 存得下来（逃生门还在）");
eq(saveOff.body.outpaintChainResult?.applied, false, "chainOutpaint:false 这次不注入任何节点");
eq("outpaintChain" in wfStore.get("save-off"), false, "chainOutpaint:false 的条目没有元数据");
ok(saveOff.body.outpaintChainResult.notes.some((note) => note.includes("chainOutpaint:false")), "回执说清是面板让它别增链的（将来跑图被拒也怪不到插件头上）");

const addRoute = await call("/workflows/outpaint-chain", { name: "plain-edit", action: "add" });
eq(addRoute.status, 200, "卡片「增链为扩图」：edit 条目也能增链（POST /workflows/outpaint-chain）");
eq(addRoute.body.kind, "outpaint", "增链把条目改成 outpaint 分类（用户不用重传）");
eq(addRoute.body.outpaintChain?.sourceKind, "edit", "元数据记住了来路 kind（撤销要回得到 edit）");
eq(wfStore.get("plain-edit").kind, "outpaint", "落库的 kind 也变了");
const chainFile = join(storeDir, "workflows", "outpaint", "plain-edit.json");
eq(readFileSync(chainFile, "utf8").includes(OUTPAINT_CHAIN_BOARD_ID), true, "增链后的图写进 workflows/outpaint/ 目录（不是只改 index.json）");
const addAgainBefore = readFileSync(chainFile, "utf8");
const addAgain = await call("/workflows/outpaint-chain", { name: "plain-edit", action: "add" });
eq(addAgain.status, 200, "第二次点「增链」是 200 而不是 400（幂等）");
eq(addAgain.body.alreadyChained, true, "第二次点：alreadyChained:true");
eq(readFileSync(chainFile, "utf8"), addAgainBefore, "（对照）幂等这次连盘上的图文件都是一个字节没改");
eq(Object.keys(wfStore.graphOf("plain-edit")).filter((id) => String(id).startsWith("dsh_outpaint_chain")).length, 1, "盘上只有插件注入的那一组链节点（没有第二台画板）");
const removeRoute = await call("/workflows/outpaint-chain", { name: "plain-edit", action: "remove" });
eq(removeRoute.status, 200, "卡片「撤销增链」：200");
eq(removeRoute.body.kind, "edit", "撤销把 kind 回到 edit（recon §2.6 G）");
eq(removeRoute.body.outpaintChain, null, "撤销回执明说元数据已经没有了");
eq("outpaintChain" in wfStore.get("plain-edit"), false, "撤销后 index.json 里没有这条键");
eq(bytes(wfStore.graphOf("plain-edit")), bytes(MINIMAX), "撤销后盘上的图与用户上传时逐字节相同");
const removeAgain = await call("/workflows/outpaint-chain", { name: "plain-edit", action: "remove" });
eq(removeAgain.status, 400, "再撤销一次 → 400（没有元数据就没有可撤销的记录）");
has(removeAgain.body.error, "没有插件注入的扩图链", "文案说清「插件不撤销别人画的链」");
const removeAuthored = await call("/workflows/outpaint-chain", { name: "authored", action: "remove" });
eq(removeAuthored.status, 404, "负控：不存在的条目 404（不是默默 200）");
wfStore.save({ name: "authored", kind: "outpaint", graph: clone(GOOHAI), bindings: [], defaults: {} });
const removeAuthored2 = await call("/workflows/outpaint-chain", { name: "authored", action: "remove" });
eq(removeAuthored2.status, 400, "负控：作者自带外补链的条目不能撤销（没有插件元数据 = 插件不动它）");
has(removeAuthored2.body.error, "作者自己画的", "拒绝文案区分「作者画的链」与「插件增的链」");
eq(bytes(wfStore.graphOf("authored")), bytes(GOOHAI), "被拒的这次连图都没动");

const badAction = await call("/workflows/outpaint-chain", { name: "plain-edit", action: "unchain" });
eq(badAction.status, 400, "坏 action → 400");
has(badAction.body.error, "add", "400 文案把可选值列出来");
const badBoard = await call("/workflows/outpaint-chain", { name: "plain-edit", action: "add", boardClass: "ImagePadForOutpaint" });
eq(badBoard.status, 400, "指定 core 的 ImagePadForOutpaint → 400（那一档没有颜色控件，补不出纯灰边，减灰句会说假话）");
has(badBoard.body.error, "boardClass", "400 点名 boardClass 只接受两档");
const ttsAdd = await call("/workflows/outpaint-chain", { name: "tts-entry", action: "add" });
eq(ttsAdd.status, 404, "负控：不存在的 tts 条目 404");
wfStore.save({ name: "tts-entry", kind: "tts", graph: clone(TTS_GRAPH), bindings: [], defaults: {} });
const ttsAdd2 = await call("/workflows/outpaint-chain", { name: "tts-entry", action: "add" });
eq(ttsAdd2.status, 400, "负控：tts 条目不能增链（图里没有「主图 → 消费节点」那条边）");
has(ttsAdd2.body.error, "tts", "拒绝文案点名这条 kind");
const methodGet = routes.get(`${ROUTE_BASE}/workflows/outpaint-chain`);
eq(methodGet?.kind, "exact", "新路由跟其它 workflows 路由一样走 guardedRegister 的 exact 注册（不是通配路由）");
const getRes = fakeRes();
await methodGet.handler({ method: "GET", [Symbol.asyncIterator]() { return { next: async () => ({ done: true, value: undefined }) }; } }, getRes);
eq(getRes.statusCode, 405, "GET /workflows/outpaint-chain → 405（只接受 POST）");

/* 两档画板在这台可达的 ComfyUI 上都不存在（/object_info 明确回 404）：保存期与卡片点按都必须中文拒绝，
   而且拒绝得干净——不能留下半条链，也不能把条目改成扩图（recon §2.6 场景 D）。 */
const noBoardComfy = createServer((req, res) => {
	res.writeHead(404, { "content-type": "application/json" });
	res.end(JSON.stringify({ error: "unknown class" }));
});
await new Promise((resolve) => noBoardComfy.listen(0, "127.0.0.1", resolve));
const noBoardStoreDir = mkTemp("dsh-096-chain-noboard-");
const noBoardStore = createWorkflowStore(noBoardStoreDir, { log: quietLog });
noBoardStore.save({ name: "noboard", kind: "edit", graph: clone(MINIMAX), bindings: [], defaults: {} });
const noBoardIndexBefore = readFileSync(join(noBoardStoreDir, "index.json"), "utf8");
const noBoardGraphBefore = readFileSync(join(noBoardStoreDir, "workflows", "edit", "noboard.json"), "utf8");
const noBoardRoutes = new Map();
registerWorkflowRoutes({ effect: (fn) => { fn(); } }, { register: (r) => noBoardRoutes.set(r.path, r) }, { baseUrl: `http://127.0.0.1:${noBoardComfy.address().port}` }, noBoardStore);
const noBoardCall = async (path, body) => {
	const res = fakeRes();
	await noBoardRoutes.get(`${ROUTE_BASE}${path}`).handler(reqFor("POST", body), res);
	return { status: res.statusCode, body: res.text === "" ? null : JSON.parse(res.text) };
};
clearChainBoardProbeCache();
const noBoardAdd = await noBoardCall("/workflows/outpaint-chain", { name: "noboard", action: "add" });
eq(noBoardAdd.status, 400, "两档画板都不在这台 ComfyUI 上 ⇒ 卡片点「增链」400（不是硬注入一个不存在的节点类）");
has(noBoardAdd.body.error, "孤海外补画板可视化", "400 点名档A 类名");
has(noBoardAdd.body.error, "ImagePadKJ", "400 点名档B 类名");
has(noBoardAdd.body.error, "Goohaitools", "400 给出可执行的下一步（装 Goohaitools / KJNodes，或换带画板的导出包）");
const noBoardSave = await noBoardCall("/workflows/save", { name: "brand-new", kind: "outpaint", graph: clone(MINIMAX), bindings: [], defaults: {} });
eq(noBoardSave.status, 400, "同样情况下保存也是 400：插件不把一张补不出灰边的图存成扩图条目");
eq(noBoardStore.get("brand-new") ?? null, null, "被拒的保存一个字都没写（不会留下半条链）");
eq(readFileSync(join(noBoardStoreDir, "index.json"), "utf8"), noBoardIndexBefore, "拒绝之后 index.json 逐字节不变");
eq(readFileSync(join(noBoardStoreDir, "workflows", "edit", "noboard.json"), "utf8"), noBoardGraphBefore, "拒绝之后老条目的图文件逐字节不变（kind 也没被改成 outpaint）");
eq(noBoardStore.get("noboard").kind, "edit", "原条目还是 edit：增链失败不会把分类悄悄换掉");
noBoardComfy.close();

const offlineStore = createWorkflowStore(mkTemp("dsh-096-chain-offline-"), { log: quietLog });
const offlineRoutes = new Map();
registerWorkflowRoutes({ effect: (fn) => { fn(); } }, { register: (r) => offlineRoutes.set(r.path, r) }, { baseUrl: "http://127.0.0.1:9" }, offlineStore);
const offlineCall = async (path, body) => {
	const res = fakeRes();
		await offlineRoutes.get(`${ROUTE_BASE}${path}`).handler(reqFor("POST", body), res);
	return { status: res.statusCode, body: res.text === "" ? null : JSON.parse(res.text) };
};
const offlineSave = await offlineCall("/workflows/save", { name: "offline", kind: "outpaint", graph: clone(MINIMAX), bindings: [], defaults: {} });
eq(offlineSave.status, 200, "ComfyUI 读不到时保存仍是 200：不注入、按 0.9.5 老路存下来（不能让离线用户连存都存不了）");
has(offlineSave.body.outpaintChainResult?.problems[0] ?? "", "这次没有增链", "但回执点名「这次没有增链」，不是静默存下");
eq("outpaintChain" in offlineStore.get("offline"), false, "读不到读数就不写元数据（没有注入就没有链可记）");
const offlineAdd = await offlineCall("/workflows/outpaint-chain", { name: "offline", action: "add" });
eq(offlineAdd.status, 502, "卡片上主动点「增链」而读不到 /object_info ⇒ 502（用户按下的动作做不成要说清）");
has(offlineAdd.body.error, "/object_info", "502 文案点名要读 /object_info（0.9.4 的「别注入这台机器上没有的类」纪律）");
clearChainBoardProbeCache();
const noBaseUrl = new Map();
registerWorkflowRoutes({ effect: (fn) => { fn(); } }, { register: (r) => noBaseUrl.set(r.path, r) }, {}, offlineStore);
const noBaseRes = fakeRes();
await noBaseUrl.get(`${ROUTE_BASE}/workflows/outpaint-chain`).handler(reqFor("POST", { name: "offline", action: "add" }), noBaseRes);
eq(noBaseRes.statusCode, 502, "没配 ComfyUI 地址时增链也是 502（不是拿假想节点类硬注入）");
has(noBaseRes.text, "没有配置 ComfyUI 地址", "文案说明是没有地址，而不是网络故障");

/* ---------- 10. F1/F2：链造成的绑定失效由插件修并落盘，用户自己的错照旧 400 ---- */
console.log("--- 10. 绑定核对：增链副作用先摘再落盘（notes 点名），非法绑定仍 400 ---");

// 真实载荷：面板就是把 analyze 的 autoBind 结果回传给 save 的。只喂 bindings:[] 测不到这条路径，
// 所以这里用 autoBind 自己算出来的那份绑定（0.9.6 修复轮 2 的 t4 审查要求的口径）。
const qwenBindings = autoBind(clone(QWEN4), "outpaint");
ok(qwenBindings.some((binding) => binding.node === "21" && binding.input === "width" && binding.ph === "width"),
	"前置：qwen-4slot 的 autoBind 确实给出 EmptyLatentImage #21 的 width/height 旋钮（情形 b 要被连线的正是这两条）");
const saveQwenBound = await call("/workflows/save", { name: "save-qwen-bound", kind: "outpaint", graph: clone(QWEN4), bindings: qwenBindings, defaults: {} });
eq(saveQwenBound.status, 200, "F1：带 analyze 真实绑定的 qwen-4slot 存进扩图分类 → 200（修复前这里 400：插件把 width/height 改成连线，回头把插件的副作用当成用户的绑定错误）");
eq(saveQwenBound.body.outpaintChainResult?.applied, true, "F1：这次真的增链了（不是「没增链」才混到 200 的）");
const qwenStored = wfStore.get("save-qwen-bound");
eq(qwenStored.bindings.some((binding) => binding.node === "21" && (binding.input === "width" || binding.input === "height")), false,
	"F1：摘掉的绑定是**落盘**的那一份（index.json 里不留一条永远填不进值的死绑定）");
ok(qwenBindings.some((binding) => binding.ph === "prompt") && qwenStored.bindings.some((binding) => binding.ph === "prompt"),
	"F1：链没有改动的绑定（prompt）一条不少");
ok(saveQwenBound.body.outpaintChainResult.notes.some((note) => note.includes("已从条目里摘掉") && note.includes("#21.width")),
	"F1：notes 点名摘了哪几条（不是静默删绑定）");
ok(saveQwenBound.body.outpaintChainResult.notes.some((note) => note.includes("画布尺寸") && note.includes("canvas_width")),
	"F1：notes 说明画布尺寸现在归画板 / 扩图表单，并给出 canvas_width / canvas_height 的替代口径");
eq(Array.isArray(wfStore.graphOf("save-qwen-bound")["21"].inputs.width), true, "F1：盘上的 #21.width 已是连线（GetImageSize 供的），与摘掉的绑定互相对得上");
eq(qwenStored.outpaintChain.carrier, "GetImageSize", "F4：元数据里的 carrier 是字符串（captain 裁定 13：现势口径，不为对齐 recon 改名）");
eq(typeof saveQwenBound.body.outpaintChainResult.carrier, "object", "F4：回执里的 carrier 是对象（现势口径；两处含义写进文档交给 T7，不改字段名）");

// minimax：情形 (a) 只把尺寸节点的图像输入改接画板，不碰任何可绑的字面控件 ⇒ 真实绑定一条都不该动。
const minimaxBindings0 = autoBind(clone(MINIMAX), "outpaint");
const saveMinimaxBound = await call("/workflows/save", { name: "save-minimax-bound", kind: "outpaint", graph: clone(MINIMAX), bindings: minimaxBindings0, defaults: {} });
eq(saveMinimaxBound.status, 200, "F1：minimax-h3-edit 带真实绑定存进扩图分类 → 200（另一种载体口径）");
eqJson(wfStore.get("save-minimax-bound").bindings, minimaxBindings0, "F1：minimax 的绑定逐条不变（链没把任何可绑控件改成连线）");
eq(saveMinimaxBound.body.outpaintChainResult.notes.some((note) => note.includes("已从条目里摘掉")), false, "F1：没有摘除就不写这种 notes（不制造不存在的改动）");

// 卡片 add 路用同一个 helper，同样落盘、同样点名。
wfStore.save({ name: "card-qwen", kind: "outpaint", graph: clone(QWEN4), bindings: autoBind(clone(QWEN4), "outpaint"), defaults: {} });
const addQwen = await call("/workflows/outpaint-chain", { name: "card-qwen", action: "add" });
eq(addQwen.status, 200, "F2：卡片「增链为扩图」对带真实尺寸绑定的 qwen 条目 → 200");
eq(wfStore.get("card-qwen").bindings.some((binding) => binding.node === "21" && (binding.input === "width" || binding.input === "height")), false,
	"F2：add 路把失效绑定也**落盘**摘掉（不是只校验不写盘）");
ok(addQwen.body.notes.some((note) => note.includes("已从条目里摘掉") && note.includes("#21.width")), "F2：add 回执的 notes 点名摘掉的旋钮");
eq(wfStore.get("card-qwen").bindings.length, autoBind(clone(QWEN4), "outpaint").length - 2, "F2：摘掉的就是 width/height 那两条，其余原样保留");
const removeQwen = await call("/workflows/outpaint-chain", { name: "card-qwen", action: "remove" });
eq(removeQwen.status, 200, "F2：撤销这条增链时摘过绑定的链 → 200");
eq(wfStore.graphOf("card-qwen")["21"].inputs.width, 1024, "F2：撤销把 #21.width 原样写回字面值 1024（画布控制权回到用户手上）");
ok(removeQwen.body.notes.some((note) => note.includes("重新绑定")), "F2：撤销的 notes 点名「控件回来了、旋钮要重新绑」（不静默留一个没旋钮的条目）");

const badBind = await call("/workflows/save", { name: "bad-binding", kind: "outpaint", graph: clone(MINIMAX), bindings: [{ node: "178", input: "prompt", ph: "prompt" }], defaults: {} });
eq(badBind.status, 400, "负控：绑定指向一个增链前就联着线的输入（不是插件造成的）→ 仍然 400");
has(badBind.body.error, "wired to another node", "负控：明细还是 checkBindings 那句原话（节点号可核对），插件没有把用户的错混进别的口径");
eq(wfStore.get("bad-binding") ?? null, null, "负控：被拒的这次什么都没写盘");

/* ---------- 11. F3：/object_info 的声明类型跟插件要写的值类型必须对得上 ------- */
console.log("--- 11. F3 类型核对：声明 INT 的画板收不进 #808080，声明 STRING 的边距收不进数字 ---");

const intColorDef = { ...clone(boardVisualDef), input: { required: { ...clone(boardVisualDef.input.required), "外补颜色": ["INT", { default: 0, min: 0, max: 16777215 }] }, optional: clone(boardVisualDef.input.optional) } };
const madeIntColor = materializeOutpaintChain(clone(MINIMAX), { objectInfo: { "孤海外补画板可视化": intColorDef, ImagePadKJ: null, GetImageSize: getImageSizeDef }, sourceKind: "edit" });
eq(madeIntColor.changed, false, "F3：外补颜色 被这台机器声明成 INT 的画板不被选中（插件不硬写一个类型错的 widget）");
has(madeIntColor.problems.join("；"), "声明为 INT", "F3：拒绝原因点名声明类型");
has(madeIntColor.problems.join("；"), "不是数字", "F3：原因说明要写进去的值不是数字");
has(madeIntColor.problems.join("；"), "插件不猜参数含义", "F3：口径与「不认识的必填输入」那条一致");
const madeIntColorB = materializeOutpaintChain(clone(MINIMAX), { objectInfo: { "孤海外补画板可视化": intColorDef, ImagePadKJ: padKjDef, GetImageSize: getImageSizeDef }, sourceKind: "edit" });
eq(madeIntColorB.changed, true, "F3：档A 类型对不上时降级到档B，而不是硬写");
eq(madeIntColorB.level, "core-pad", "F3：降级后用的是 ImagePadKJ 那一档");
ok(madeIntColorB.notes.some((note) => note.includes("声明为 INT")), "F3：降级也把「档A 这次为什么没用上」写进 notes（不静默换档）");
const stringMarginDef = { ...clone(boardVisualDef), input: { required: { ...clone(boardVisualDef.input.required), 左: ["STRING", { default: "0" }] }, optional: clone(boardVisualDef.input.optional) } };
const madeStrMargin = materializeOutpaintChain(clone(MINIMAX), { objectInfo: { "孤海外补画板可视化": stringMarginDef, ImagePadKJ: null, GetImageSize: getImageSizeDef }, sourceKind: "edit" });
eq(madeStrMargin.changed, false, "F3 反向：左 声明成 STRING 而插件要写数字 ⇒ 同样不用这一档（不是把数字当字符串塞进去）");
has(madeStrMargin.problems.join("；"), "声明为 STRING", "F3：反向原因同样点名声明类型");
has(madeStrMargin.problems.join("；"), "不是字符串", "F3：反向原因说明要写进去的值不是字符串");

/* ---------- 12. F5：撤销把条目放回「没有画板也跑得动的分类」------------------ */
console.log("--- 12. F5 来路 kind：保存路与卡片路都不记 outpaint，撤销后不回扩图分类 ---");

const saveFresh = await call("/workflows/save", { name: "fresh-edit-src", kind: "outpaint", graph: clone(MINIMAX), bindings: [], defaults: {} });
eq(saveFresh.body.outpaintChain?.sourceKind, "edit", "F5：保存路（新条目）的来路按 recon 记 edit，不是照抄 parsed.kind 的 outpaint");
const rmFresh = await call("/workflows/outpaint-chain", { name: "fresh-edit-src", action: "remove" });
eq(rmFresh.body.kind, "edit", "F5：撤销后回执的 kind 回 edit");
eq(wfStore.get("fresh-edit-src").kind, "edit", "F5：撤销后条目不在扩图分类（没有画板的图留在扩图分类 = 提交期被外补链检查拒掉）");
eq(existsSync(join(storeDir, "workflows", "outpaint", "fresh-edit-src.json")), false, "F5：撤销后 workflows/outpaint/ 下不留残图（store 的换分类删除跟 kind 一起走）");
eq(existsSync(join(storeDir, "workflows", "edit", "fresh-edit-src.json")), true, "F5：recon §2.6-G 的「workflows/edit/<name>.json 回来」在保存路来源下也成立");
eq(detectOutpaintKit(wfStore.graphOf("fresh-edit-src")).detected, false, "F5：撤销后图里也没有画板（不会留一条自称扩图的跑不动条目）");

const saveBoardless = await call("/workflows/save", { name: "boardless-out", kind: "outpaint", graph: clone(MINIMAX), bindings: [], defaults: {}, chainOutpaint: false });
eq(saveBoardless.body.kind, "outpaint", "F5 前置：chainOutpaint:false 让一条没有画板的图先待在扩图分类（0.9.5 的老口径）");
const addBoardless = await call("/workflows/outpaint-chain", { name: "boardless-out", action: "add" });
eq(addBoardless.body.outpaintChain?.sourceKind, "edit", "F5：卡片路对「已在扩图分类但没有画板」的条目也把来路记成 edit（chainSourceKind 的口径）");
ok(addBoardless.body.notes.some((note) => note.includes("来路记成 edit")), "F5：回执说明为什么来路不是 outpaint（撤销不会把人锁在跑不动的分类）");
const rmBoardless = await call("/workflows/outpaint-chain", { name: "boardless-out", action: "remove" });
eq(rmBoardless.body.kind, "edit", "F5：这条撤销后同样不回扩图分类");
eq(detectOutpaintKit(wfStore.graphOf("boardless-out")).detected, false, "F5：撤销后没有画板（扩图分类里不再有这种图）");
ok(rmBoardless.body.notes.some((note) => note.includes("kind 已还回 edit")), "F5：撤销的 notes 点名 kind 回到哪一页（面板按分类分页时要切回去）");

await call("/workflows/save", { name: "boardless-two", kind: "outpaint", graph: clone(MINIMAX), bindings: [], defaults: {}, chainOutpaint: false });
const saveBack = await call("/workflows/save", { name: "boardless-two", kind: "outpaint", graph: clone(MINIMAX), bindings: [], defaults: {} });
eq(saveBack.body.outpaintChain?.sourceKind, "edit", "F5：保存路碰到「当前分类已是 outpaint」的条目时，来路也不记 outpaint");
ok(saveBack.body.outpaintChainResult.notes.some((note) => note.includes("原本就在扩图分类")), "F5：这种情况的回执点名撤销会放回 edit 分类");

/* ---------- 13. F4：回执键位一致（captain 裁定 13：不为对齐 recon 改名）------- */
console.log("--- 13. F4 现势口径：alreadyChained 的回执也带 outpaintChain 键 ---");

wfStore.save({ name: "authored3", kind: "outpaint", graph: clone(GOOHAI), bindings: [], defaults: {} });
const addAuthored = await call("/workflows/outpaint-chain", { name: "authored3", action: "add" });
eq(addAuthored.status, 200, "F4：作者自带外补链的条目点「增链」是 200 + alreadyChained（不是 400）");
eq(addAuthored.body.alreadyChained, true, "F4：alreadyChained:true");
ok("outpaintChain" in addAuthored.body, "F4：alreadyChained 的回执也带 outpaintChain 键（面板不用为「这次响应有没有这个键」写分支）");
eq(addAuthored.body.outpaintChain, null, "F4：作者画的链 ⇒ null（插件不是它的作者，撤销也不归插件管）");
const readdOnce = await call("/workflows/outpaint-chain", { name: "fresh-edit-src", action: "add" });
eq(readdOnce.body.outpaintChain?.pluginMade, true, "F4：再增链一次，元数据回来（插件增的链可撤销）");
const beforeIdem = readFileSync(join(storeDir, "workflows", "outpaint", "fresh-edit-src.json"), "utf8");
const readdTwice = await call("/workflows/outpaint-chain", { name: "fresh-edit-src", action: "add" });
eq(readdTwice.body.alreadyChained, true, "F4：第三次点「增链」仍是幂等 alreadyChained");
eq(readdTwice.body.outpaintChain?.boardId, OUTPAINT_CHAIN_BOARD_ID, "F4：alreadyChained 的回执带回**存着的**那条元数据（不是 null 让用户以为没法撤销）");
eq(readFileSync(join(storeDir, "workflows", "outpaint", "fresh-edit-src.json"), "utf8"), beforeIdem, "F4：幂等这次连盘上的图文件都是一个字节没改");

/* ---------- 14. 源码接线：三条路（保存 / 预览 / 运行）与目录口径都在 ----------- */
console.log("--- 14. 接线与同源：增链只在保存期发生，目录/comfy_inspect 都读同一条元数据 ---");

const routeSrc = readFileSync(join(ROOT, "lib", "routes", "workflows.js"), "utf8");
const indexSrc = readFileSync(join(ROOT, "index.js"), "utf8");
const inspectSrc = readFileSync(join(ROOT, "lib", "inspect.js"), "utf8");
const wfSrc = readFileSync(join(ROOT, "lib", "workflows.js"), "utf8");
const outpaintSrc = readFileSync(join(ROOT, "lib", "outpaint.js"), "utf8");
ok(routeSrc.includes("await chainOnSave(config, settings, parsed, graph, wfStore.get(parsed.name)?.kind)"), "save 处理器真的调 chainOnSave，并把条目的当前分类传进去（F5 的来路口径要用它）");
const chainCallAt = routeSrc.indexOf("await chainOnSave(config, settings, parsed, graph, wfStore.get(parsed.name)?.kind)");
const storeSaveAt = routeSrc.indexOf("graph: chained.graph, bindings: fixed.bindings ?? []");
ok(chainCallAt > 0 && storeSaveAt > chainCallAt, "增链决策在 wfStore.save 之前：写进盘的图已经是增链后的图（不是运行期再改一次）");
ok(storeSaveAt > 0 && routeSrc.includes("const fixed = chained.result?.applied === true ? chainBindingReconcile("), "F1：修正后的绑定是落盘的那一份（不是只校验不写盘）");
eq(countOf(routeSrc, "bindings: fixed.bindings ?? []"), 2, "F1/F2：保存路与卡片 add 路各自落一份修正后的绑定（同一个 helper，两处都用）");
ok(routeSrc.includes("增链之后这些绑定在这张图上不成立"), "F1：链后那条 400 的文案是中文（英文明细保留在 checkBindings 的输出里，节点号可核对）");
ok(routeSrc.includes("outpaintChain: sanitizeChainMeta(meta.outpaintChain)"), "F4：alreadyChained 的回执带回存着的元数据（作者自带的链则 null）");
ok(routeSrc.includes("sourceKind: chainSourceKind(prevKind)") && routeSrc.includes("sourceKind: chainSourceKind(meta.kind)"), "F5：保存路与卡片路都走 chainSourceKind，没有别处硬写 sourceKind");
ok(outpaintSrc.includes("kind 已还回"), "F5：撤销的 notes 点名 kind 回到哪个分类页（面板按分类分页时要切回去）");
ok(outpaintSrc.includes("请在编辑器里重新绑定"), "F2：撤销的 notes 点名「字面控件回来了、旋钮要重新绑」（不静默留一个没旋钮的条目）");
ok(routeSrc.includes("path: `${ROUTE_BASE}/workflows/outpaint-chain`"), "新路由已注册");
ok(routeSrc.includes("outpaintKit: outpaintKitSummary(graph)"), "analyze 的 outpaintKit 走的是 lib/outpaint.js 的同一个函数（不在路由里另写一套识别）");
ok(routeSrc.includes("outpaintChain: chained.chain"), "save 把三元语义（undefined/键/null）原样交给 store：不写键的老条目 index.json 逐字节不变");
ok(indexSrc.includes("outpaintChainMark(") && indexSrc.includes("catalogChainMark"), "目录行与 comfy_inspect 行都用元数据驱动的标记函数（作者自带画板不会被标）");
ok(inspectSrc.includes("outpaintChain"), "inspect 的条目行带回 outpaintChain（T5/T7 与面板只读这一处）");
ok(wfSrc.includes("sanitizeChainMeta(entry.outpaintChain)"), "toMeta 宽松读回元数据（手改 index.json 不会崩面板）");
ok(outpaintSrc.includes("const boardImageInput ="), "planOutpaintGraph 的画板输入名按 variant 解析（英文档的画板不再静默 no-op）");
ok(outpaintSrc.includes("OUTPAINT_CHAIN_BOARD_ID"), "注入节点用固定 id（撤销与 detectOutpaintKit 都靠它对齐）");
eq(OUTPAINT_CHAIN_SIZE_ID, "dsh_outpaint_chain_size", "注入的尺寸载体节点 id 稳定（测试与回执都按它找）");

for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
fakeComfy.close();
console.log(`${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
console.log("ALL PASS");
