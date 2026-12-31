/**
 * dsh-comfyui 0.9.6 需求②：局部重绘（inpaint）的服务端内核。
 *
 * 这里【没有】 detectInpaintKit / planInpaintGraph / written[]/pruned[] 那种东西 ——
 * docs/0.9.6-recon.md §3.8 把边界划得很死：局部重绘不识别外补画板、不算几何、不写 widget、
 * 不做扩图式的「识别蒙版节点并剪链」。它只做四件事：
 *   ① 认蒙版落点（detectMaskLanding）；
 *   ② 保存期把那条蒙版源换成插件注入的 LoadImageMask（materializeInpaintMaskSource + 元数据）；
 *   ③ 蒙版落盘 / 跨会话读回 / 尺寸与极性审计（store/masks/…）；
 *   ④ run 体白名单 + 卡片/预览载荷。
 *
 * 蒙版极性是这一卡最高的风险点（recon §3.2，取证在 ComfyUI 自己的源码里）：
 *   LoadImage 的 MASK 输出定义是 **1 - alpha**（D:\ComfyUI_windows_portable\ComfyUI\nodes.py:1772），
 *   而没有 alpha 通道的 PNG 会直接退成 **torch.zeros((64,64))**（:1795-1799）。
 *   ⇒ 蒙版编辑器画出来的那种「黑底白笔、无 alpha」的 PNG 走 LoadImage = 一张 64×64 的全 0 蒙版，
 *     节点不报错、图照样出，只是【什么都没重绘】—— 这是插件能造出的最坏错误（静默错）。
 *   ⇒ 真值载体只能是 core 的 `LoadImageMask` + `channel:"red"`：白（R=255）= 要重绘。
 *   运行期绝不回落成作者原来那条 alpha 链（Captain 裁定 #1：mask 必填），
 *   样例那种 #1 LoadImage → #2 Mask Fill Holes 的 alpha 链换掉正是本卡要做的事。
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import { OUTPAINT_MASK_BODY_BYTES, imageHasAlpha, readImageSize, readImageSizeFromPath } from "./outpaint.js";
import { autoBind, sanitizeInpaintMaskMeta, validateInpaintMaskMeta } from "./workflows.js";
import { MASK_COLOR_PH, maskColorBindingOf } from "./workflows.js";

/** 参数类错误（400）：与 OutpaintParamError 同形状，路由那侧同一份 catch 就能翻成中文 400。 */
export class InpaintParamError extends Error {
	constructor(message, field = null) {
		super(message);
		this.name = "InpaintParamError";
		this.statusCode = 400;
		this.field = field;
	}
}

/** 注入的蒙版节点固定这个 id：撤销、绑定核对、目录标记、测试都认它（同 OUTPAINT_CHAIN_BOARD_ID 的口径）。 */
export const INPAINT_MASK_NODE_ID = "dsh_inpaint_mask";
export const INPAINT_MASK_CLASS = "LoadImageMask";
export const INPAINT_MASK_CHANNEL = "red";
export const INPAINT_MASK_NODE_TITLE = "dsh-comfyui 局部重绘蒙版";
/** 条目元数据里的键（store/index.json 那条记录上）。 */
export const INPAINT_MASK_META_KEY = "inpaintMask";
/** 蒙版占位符 / 绑定的 ph 名：PH_VOCAB 里已有（lib/workflows.js:103），运行期由 mask 上传填。 */
export const INPAINT_MASK_PH = "mask_name";
/** 落盘根：storeDir/masks/（storeDir 就是 createWorkflowStore 的那个目录，跟着 store/ 整体迁移）。 */
export const INPAINT_MASK_SUBDIR = "masks";
/** 落盘文件名里那段哈希的长度：够避开「同名不同图」的碰撞，又不至于让文件名长得没法看。 */
export const INPAINT_MASK_HASH_LEN = 8;
/* 0.9.11 R4（用户 2026-12-24 验收口径，docs/0.9.11-rework-recon.md R4）：蒙版库以前的键只有「条目 × 原图绝对路径」，
   于是【跨会话】会误命中 —— 会话 B 不带 mask 调 comfy_inpaint，捡回的是会话 A 早先画的那份，模型完全看不见。
   会话段就是为这一条加的：写与读都带上当前会话 id 的哈希 ⇒ 只有同一会话里画过并保存的蒙版才会被自动捡回。
   旧命名（无会话段）那份【留在盘上不删、不迁移】（队长裁定 3），只在 note 里点名它、并说明可以用显式 mask 指它。 */
export const INPAINT_MASK_SESSION_HASH_LEN = 8;
/* 1.0.2 t2（用户 m00822 真机反馈，session-c606974c-384a-49da-b6f2-a80e1a9da48e）：蒙版与【预览表】1:1 ——
   预览表 id 直接进文件名尾部（`-c<id>`），于是「同一张预览表换条目 / 换链」不再换格子，
   同会话同原图的后续读回也不必让模型去 glob 目录。会话隔离（上面那段 R4）一字未动。
   为什么 id 是【原文】而不是哈希：回执要让模型能把「刚才那张预览表」原样交回来（mask_from_card），
   哈希它是抄不回来的；id 已在 inpaintCardIdOf 里塌成安全字符并截到 48，文件名不会失控（48+条目 48+词干 48 远小于路径上限）。 */
export const INPAINT_MASK_CARD_SEGMENT = "-c";
export const INPAINT_CARD_ID_MIN_LEN = 6;
export const INPAINT_CARD_ID_MAX_LEN = 48;
/** 蒙版底本允许的扩展名（与取图路由那套一致；蒙版编辑器只吐 PNG，这里放宽给「用户自己选的现成黑白图」）。 */
export const INPAINT_SOURCE_EXT_NOTE = "蒙版按红通道读（LoadImageMask channel=red）：白（R=255）= 要重绘，黑 = 不动。";

/** 两条提示词纪律（需求②原文；工具描述、预览载荷、卡片三处共用同一份，不各写一套）。
 *  0.9.10 需求3：第②条原来还教模型「要么把那个色块里的东西换成什么、要么去掉那个色块里的东西」——
 *  用户反馈这套「消除 xx 区域」式说法把模型往「先抹掉再重画」的方向带，已删；现在只留「别写流程词」+
 *  「只描述你希望出现的画面内容」。蒙版→色块这件事在卡片 note（INPAINT_SOURCE_EXT_NOTE :54）与工具描述里都还在讲，
 *  只是不再拿它去教提示词怎么写。载荷 promptDiscipline（:732）与卡片都只搬运这份数组，所以文案只改这一处。 */
export const INPAINT_PROMPT_DISCIPLINE = Object.freeze([
	"先按这条工作流自己的默认提示词结构写（条目 defaults 里那份、或导出包里的参考写法），别自己发明新格式：局部重绘的模型只吃它训练时那套句子。",
	"不要写「重绘」「修复」「inpaint」「扩图」「局部」这类模型看不懂的流程词：提示词只描述你希望在蒙版处出现的画面内容（人物、物件、材质、光线这些），说的是画面内容，不是插件操作。【0.9.10 需求3】",
]);

/** 蒙版落点识别的三种来源（recon §3.5 的三条识别规则，故意收窄）。 */
export const INPAINT_LANDING_SOURCES = Object.freeze(["binding", "auto", "none"]);

/**
 * 目录行与 comfy_inspect 行上的落点标记（recon §4.1）：有落点的条目写明「蒙版进哪个输入的哪一条边」，
 * 没落点的明确标 [无蒙版入口] —— 那条标记是给模型看的门：对着 [无蒙版入口] 的条目调 comfy_inpaint
 * 只会在提交期被拒，不如在清单里就说清。kind 不是 inpaint 的条目【不带这两种标记】，
 * 免得图像生成条目看起来像缺了个功能。
 */
export const INPAINT_NO_LANDING_MARK = " [无蒙版入口]";
export function inpaintLandingMark(landing) {
	if (landing === null || landing === undefined || landing.detected !== true) return "";
	return ` [蒙版入口: #${landing.node}.${landing.input}]`;
}

/**
 * 落点读数（目录 / 卡片 / 运行三条入口共用一份谓辞，不可能报出两个落点）：
 * 条目元数据里那份插件注入的 stamp 优先（它说得出蒙版真正接进图的哪一条边，注入的
 * LoadImageMask 自己也看得见），没有 stamp 就退回现场识别（作者自己接的边 / 已绑 ph=mask_name）。
 */
export function inpaintLandingReport(meta, graph, bindings = []) {
	const stamp = meta?.[INPAINT_MASK_META_KEY] ?? null;
	if (stamp !== null && typeof stamp === "object" && typeof stamp.landing?.node === "string" && typeof stamp.landing?.input === "string") {
		return {
			detected: true,
			node: stamp.landing.node,
			input: stamp.landing.input,
			channel: stamp.channel ?? INPAINT_MASK_CHANNEL,
			source: "binding",
			injected: stamp.maskNodeId === INPAINT_MASK_NODE_ID,
			maskNode: stamp.maskNodeId ?? null,
			notes: [`蒙版走插件注入的 ${stamp.maskClass ?? INPAINT_MASK_CLASS}（#${stamp.maskNodeId}，channel=${stamp.channel ?? INPAINT_MASK_CHANNEL}）→ #${stamp.landing.node}.${stamp.landing.input}。`],
		};
	}
	return detectMaskLanding(graph, bindings);
}

/* ------------------------------------------------------------------ 图上的小工具 */

const classOf = (node) => String(node?.class_type ?? "");
const isLink = (value) => Array.isArray(value) && value.length === 2 && (typeof value[0] === "string" || typeof value[0] === "number");
const isDotted = (key) => key.includes(".");

/** 图上【未连线】的 widget 值（写值之前要知道它是连着的还是填着的）。 */
function widgetValue(node, input) {
	const value = node?.inputs?.[input];
	return isLink(value) ? undefined : value;
}

/**
 * 节点 id 升序（与 lib/workflows.js 的 compareNodeIds 同语义：全数字按数值，否则按字典序）。
 * 那边是模块私有的，这里不能 import，就带一份等价的 —— 出图顺序与「哪张图是主图」的口径要一致。
 */
function compareNodeIds(a, b) {
	const na = Number(a);
	const nb = Number(b);
	if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
	return String(a).localeCompare(String(b));
}

/** 把蒙版消费方的输入名按「像不像蒙版口」排个序：样例那种 masks/遮罩/maskImage 优先。 */
const MASKISH_INPUT_RE = /^(masks?|mask_images?|maskimage|遮罩|蒙版|mask_input)$/i;

/* ------------------------------------------------------------------ ① 蒙版落点识别 */

/**
 * 找出「这张图里该把蒙版接到哪」（纯函数，不碰盘、不碰网络）。返回
 *   `{ detected, node, input, source, channel, was, wasLiteral, notes[] }`：
 *   · `source:"binding"` —— 条目 bindings 里已经有 ph=mask_name 的那一行 ⇒ 作者/面板自己已经安排了落点，
 *     插件【什么都不注入】，运行期由 applyBindings（lib/runtime.js:4303）把上传后的蒙版名写进去；
 *   · `source:"auto"` —— 图上有一条「被 LoadImage 的 MASK 插槽（slot 1）或 LoadImageMask 的输出（slot 0）
 *     喂着的输入」⇒ 那条边就是蒙版源（样例：#2 Mask Fill Holes 的 masks ← #1.1）。`was` 记下原边，撤销要用；
 *   · `source:"none"` —— 没有任何吃蒙版的节点，也没有 mask_name 绑定。
 * 识别口径【故意收窄】（recon §3.5）：只认这两种，不去猜 MaskComposite / ImageBlend / 自定义遮罩链，
 * 也不做扩图那种「认蒙版并剪掉上游」的动刀 —— 认错了比不认更糟。
 */
export function detectMaskLanding(graph = null, bindings = []) {
	const notes = [];
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) {
		return { detected: false, node: null, input: null, source: "none", channel: null, was: null, notes: ["没有工作流图，谈不上蒙版落点。"] };
	}
	const rows = Array.isArray(bindings) ? bindings : [];

	/* 规则 1：已有 mask_name 绑定 ⇒ 落点已经在那儿了。绑定指向的节点不在图上时不能当成功：
	   那是一条悬空绑定，运行期 applyBindings 找不到节点会静默跳过（lenient），蒙版就等于没落地。 */
	for (const row of rows) {
		if (row === null || typeof row !== "object" || row.ph !== INPAINT_MASK_PH) continue;
		const node = String(row.node ?? "");
		const input = String(row.input ?? "");
		if (node === "" || input === "" || graph[node] === undefined) {
			notes.push(`绑定里写了 ${INPAINT_MASK_PH} → #${node || "?"}.${input || "?"}，但这个节点不在图上：这条绑定落不了地，插件不认它为落点。`);
			continue;
		}
		const cls = classOf(graph[node]);
		const wired = isLink(graph[node].inputs?.[input]);
		notes.push(`落点来自条目绑定（#${node}.${input}，节点类 ${cls || "?"}）：插件不注入任何节点，运行期把上传后的蒙版名写进这个控件。`);
		if (wired) notes.push(`注意 #${node}.${input} 现在是连线输入：绑定写不进去（连线优先），蒙版实际不会落地，请在编辑器里把这条边断掉或改绑别处。`);
		return {
			detected: true,
			node,
			input,
			source: "binding",
			// LoadImageMask 的 image 控件收的是文件名，channel 由作者自己定；别的类就如实交 null。
			channel: cls === INPAINT_MASK_CLASS ? String(widgetValue(graph[node], "channel") ?? INPAINT_MASK_CHANNEL) : null,
			was: null,
			notes,
		};
	}

	/* 规则 2：图上有没有「被蒙版生产者喂着」的输入。蒙版生产者只有两个：
	   · LoadImage 的 slot 1 = MASK（注意它是 1-alpha，而且没 alpha 就退成 64×64 全 0）；
	   · LoadImageMask 的唯一输出 = MASK。
	   其余（MaskComposite 之类）一律不算 —— 认错了就会把别人的合成链当蒙版源剪掉。 */
	const candidates = [];
	for (const [id, node] of Object.entries(graph)) {
		if (node === null || typeof node !== "object") continue;
		for (const [input, value] of Object.entries(node.inputs ?? {})) {
			if (isDotted(input) || !isLink(value)) continue;
			const srcId = String(value[0]);
			const slot = Number(value[1]) || 0;
			const producer = graph[srcId];
			if (producer === undefined) continue;
			const producerClass = classOf(producer);
			let channel = null;
			if (producerClass === "LoadImage" && slot === 1) channel = "alpha";
			else if (producerClass === INPAINT_MASK_CLASS && slot === 0) channel = INPAINT_MASK_CHANNEL;
			else continue;
			candidates.push({ node: id, input, was: value, wasWas: [value[0], slot], channel, maskish: MASKISH_INPUT_RE.test(input) });
		}
	}
	if (candidates.length === 0) {
		return {
			detected: false,
			node: null,
			input: null,
			source: "none",
			channel: null,
			was: null,
			notes: ["这条图里没有任何吃蒙版的节点，局部重绘无法注入：插件只认「被 LoadImage 的蒙版插槽（slot 1）或 LoadImageMask 的输出喂着的输入」这一种来源（样例那种 #2.masks ← #1.1），不去猜别的写法，也不替你造一条新的遮罩链。"],
		};
	}
	/* 多个候选时：名字像蒙版口的排前面，同档按节点 id 升序（与出图/主图那套排序口径一致）。
	   只取第一条 —— 一条边都不多换（0.9.1 R5 那次的教训：多剪一条边就多毁一处）。 */
	candidates.sort((a, b) => (b.maskish === a.maskish ? compareNodeIds(a.node, b.node) : a.maskish ? -1 : 1));
	const picked = candidates[0];
	if (candidates.length > 1) {
		notes.push(`图里有 ${candidates.length} 处吃蒙版的输入（${candidates.map((c) => `#${c.node}.${c.input}`).join(" / ")}）：插件只换第一条（#${picked.node}.${picked.input}），别处一条不动，也不替你剪掉它们的原上游。`);
	}
	if (picked.channel === "alpha") {
		notes.push(`原边来自 LoadImage(#${String(picked.was[0])}) 的 MASK 插槽：那是 1-alpha，没有 alpha 通道的 PNG 在 ComfyUI 里退成 64×64 全 0 —— 这条链本身就不可信，换掉它正是本卡要做的事。`);
	}
	return { detected: true, node: picked.node, input: picked.input, source: "auto", channel: picked.channel, was: picked.wasWas, notes };
}

/* ------------------------------------------------------------------ ② 保存期注入 / 撤销 */

/**
 * 注入的蒙版节点形状：`image` 挂 `{{mask_name}}` 占位符。两条写值的路都铺好了，任一条在就能落地：
 *   · injectPlaceholders（lib/runtime.js:4274 起）在每次提交时把 {{mask_name}} 换成上传后的蒙版名；
 *   · 条目绑定 {node:dsh_inpaint_mask, input:"image", ph:"mask_name"} 走 applyBindings（:4303）同一件事。
 * 为什么两条都要：占位符那条让 leftover-check（:4329）能在蒙版缺失时直接抛，而不是把空串喂给 LoadImageMask
 * 让 ComfyUI 在 prompt 期报一句 nobody 看得懂的 node_errors；绑定那条让面板/analyze 能把它当成可见旋钮改绑。
 * channel 固定 "red"（白=重绘）；这一格是插件写死的，不是猜的。
 */
export function inpaintMaskNodeShape() {
	return {
		class_type: INPAINT_MASK_CLASS,
		inputs: { image: `{{${INPAINT_MASK_PH}}}`, channel: INPAINT_MASK_CHANNEL },
		title: INPAINT_MASK_NODE_TITLE,
	};
}

/**
 * 保存期把蒙版源换成插件注入的 LoadImageMask（recon §3.5「保存期固化」）。返回
 *   `{ changed, graph, stamp, binding, landing, notes[], problems[] }`：
 *   · `source:"binding"` → `changed:false, alreadyLanded:true`，图一个字节不改（作者自己已经安排了落点）；
 *   · 图上已经有 dsh_inpaint_mask → `changed:false, alreadyLanded:true`（幂等：重复保存不重复注入）；
 *   · `source:"none"` → `changed:false, problems:[中文]`，【不注入也不拒绝保存】：kind=inpaint 条目照样存得下来，
 *     只是 run 与预览会点名「没有蒙版落点」（扩图那条 400 是两档画板都不在，性质不同，不在这里做）。
 * 只改一条边：被选中的那条蒙版输入换成 [dsh_inpaint_mask, 0]，别的一切（预览/对比/上色参照）保持原样。
 */
export function materializeInpaintMaskSource(graph = null, options = {}) {
	const bindings = Array.isArray(options.bindings) ? options.bindings : [];
	const notes = [];
	const problems = [];
	const result = { changed: false, graph, stamp: null, binding: null, landing: null, alreadyLanded: false, notes, problems };

	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) {
		problems.push("增蒙版入口需要一张 API 格式的图（节点表），收到的不是。");
		return result;
	}
	/* 幂等先看注入节点本身：它比 detectMaskLanding 先判，否则第二次保存会把【插件自己注入的那条边】
	   当成「作者自己的蒙版源」再换一遍，第二条 LoadImageMask 就凭空多出来了。 */
	const injected = graph[INPAINT_MASK_NODE_ID];
	if (injected !== undefined) {
		result.alreadyLanded = true;
		const cls = classOf(injected);
		notes.push(cls === INPAINT_MASK_CLASS
			? `图上已经有插件注入的蒙版节点 #${INPAINT_MASK_NODE_ID}（${INPAINT_MASK_CLASS}，channel=${String(widgetValue(injected, "channel") ?? "?")}）：这条边已经换过，本次一个字节都没改。`
			: `#${INPAINT_MASK_NODE_ID} 这个 id 被别人的节点占了（class_type=${cls || "?"}）：插件不覆盖它，本次不注入。要增蒙版入口请先把那个节点改名。`);
		problems.push(cls === INPAINT_MASK_CLASS ? "" : `#${INPAINT_MASK_NODE_ID} 被 class_type=${cls || "?"} 占着，插件不覆盖别人的节点。`);
		result.problems = problems.filter((text) => text !== "");
		return result;
	}

	const landing = options.landing ?? detectMaskLanding(graph, bindings);
	result.landing = landing;
	notes.push(...landing.notes);
	if (landing.source === "binding") {
		result.alreadyLanded = true;
		return result;
	}
	if (landing.source !== "auto") {
		problems.push(...landing.notes);
		return result;
	}

	const out = structuredClone(graph);
	out[INPAINT_MASK_NODE_ID] = inpaintMaskNodeShape();
	out[landing.node].inputs[landing.input] = [INPAINT_MASK_NODE_ID, 0];

	const stamp = {
		addedAt: new Date().toISOString(),
		maskNodeId: INPAINT_MASK_NODE_ID,
		maskClass: INPAINT_MASK_CLASS,
		channel: INPAINT_MASK_CHANNEL,
		landing: { node: landing.node, input: landing.input },
		was: landing.was,
		binding: { node: INPAINT_MASK_NODE_ID, input: "image", ph: INPAINT_MASK_PH },
		pluginMade: true,
	};
	result.changed = true;
	result.graph = out;
	result.stamp = stamp;
	result.binding = stamp.binding;
	notes.push(`增蒙版入口：注入 ${INPAINT_MASK_CLASS}(#${INPAINT_MASK_NODE_ID}) channel=${INPAINT_MASK_CHANNEL}，并把 #${landing.node}.${landing.input} 原来那条边（#${String(landing.was[0])}.${landing.was[1]}）换过来；蒙版名运行期由 mask_name 写（占位符 + 条目绑定两条路都铺好）。`);
	notes.push(INPAINT_SOURCE_EXT_NOTE);
	notes.push(`原边已原样记进条目元数据（inpaintMask.was = #${String(landing.was[0])}.${landing.was[1]}）：撤销只删插件注入的这一个节点、把这条边接回去，别的节点一个不删。`);
	/* 同一位生产者还被别处吃着的边一条不动，但要说出来：换掉蒙版源后那些地方读的是原 alpha 链，
	   与新蒙版不是同一份东西 —— 这是「只换一条边」的代价，不写出来就是暗坑。 */
	const siblings = [];
	for (const [id, node] of Object.entries(out)) {
		if (id === INPAINT_MASK_NODE_ID || id === landing.node) continue;
		for (const [input, value] of Object.entries(node.inputs ?? {})) {
			if (!isLink(value) || String(value[0]) !== String(landing.was[0]) || (Number(value[1]) || 0) !== Number(landing.was[1])) continue;
			siblings.push(`#${id}.${input} ← #${String(value[0])}.${value[1]}`);
		}
	}
	if (siblings.length > 0) {
		notes.push(`这几处也吃着原来那条蒙版边，插件一条没动（它们读的还是旧链，不是你画的蒙版）：${siblings.join(" / ")}。要它们也读新蒙版，请在编辑器里自己改。`);
	}
	return result;
}

/**
 * 撤销增蒙版入口：删掉注入的 LoadImageMask，把那条边按元数据接回去，并摘掉指向被删节点的绑定。
 * 与 materialize 成对（同 outpaintChain 的 undo 口径）：元数据形状不对、或图已经被改动 ⇒ 不动图，只交 problems。
 */
export function undoInpaintMaskSource(graph = null, stamp = null, bindings = []) {
	const notes = [];
	const problems = [];
	const out = { changed: false, graph, removed: [], restored: [], bindings: null, notes, problems };
	const meta = sanitizeInpaintMaskMeta(stamp);
	if (meta === null) {
		problems.push("这份蒙版入口元数据形状不对（缺 pluginMade / maskNodeId / landing / was）：插件不敢按猜的删节点。");
		return out;
	}
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) {
		problems.push("撤销需要一张 API 格式的图。");
		return out;
	}
	if (graph[meta.maskNodeId] === undefined) {
		problems.push(`图上找不到插件注入的蒙版节点 #${meta.maskNodeId}：它已经被删掉或改名，元数据留着也没用了 —— 请在编辑器里手工把 #${meta.landing?.node ?? "?"}.${meta.landing?.input ?? "?"} 接回你想要的蒙版源。`);
		return out;
	}
	const cloned = structuredClone(graph);
	const landingNode = cloned[meta.landing.node];
	if (landingNode === undefined) {
		problems.push(`元数据指向的 #${meta.landing.node} 已经不在这张图上了：插件不动这张图，请先把它补回来或在编辑器里手工改。`);
		return out;
	}
	landingNode.inputs[meta.landing.input] = Array.isArray(meta.was) ? [meta.was[0], meta.was[1]] : meta.was;
	delete cloned[meta.maskNodeId];
	out.changed = true;
	out.graph = cloned;
	out.removed = [meta.maskNodeId];
	out.restored = [{ node: meta.landing.node, input: meta.landing.input, was: meta.was }];
	const rows = Array.isArray(bindings) ? bindings : [];
	out.bindings = rows.filter((row) => !(row !== null && typeof row === "object" && String(row.node ?? "") === meta.maskNodeId));
	const droppedBindings = rows.length - out.bindings.length;
	notes.push(`撤销增蒙版入口：删掉 #${meta.maskNodeId}，把 #${meta.landing.node}.${meta.landing.input} 接回 #${String(meta.was?.[0])}.${meta.was?.[1]}。`);
	if (droppedBindings > 0) notes.push(`顺手摘掉 ${droppedBindings} 条指向 #${meta.maskNodeId} 的绑定（那些 ph 现在没有落点了）。`);
	notes.push("kind 仍是 inpaint：撤销只把蒙版源换回作者原来那条链，分类不动 —— 这张图从此读的是原 alpha 链（没有 alpha 就是 64×64 全 0），局部重绘事实上不会再重绘任何东西，请在编辑器里自己接一条蒙版源。");
	return out;
}

/* ------------------------------------------------------------------ ③ 蒙版落盘与审计 */

/**
 * 落盘文件名：`<条目名 slug>__<原图 stem>-<sha1(规范化原图绝对路径) 前 8 位>.png`。
 * 为什么这么拼：一条条目可以编辑很多张图，蒙版必须【按条目 + 按原图】分开放，否则换一张图就捡回上一次的蒙版；
 * 只放条目名又会把同名不同目录的两张原图混成一格，所以再挂一段原图路径哈希；
 * 只放哈希又会让人在资源管理器里看不出是谁的，所以前面留可读的条目名与 stem。
 * 哈希吃的是 resolve() 后的绝对路径（Windows 下大小写与分隔符先归一，见 maskPathKey）。
 */
export function maskNameSlug(text, max = 48) {
	const cleaned = String(text ?? "")
		.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_")
		.replace(/[.\s]+$/g, "")
		.replace(/^\.+/, "")
		.trim();
	const cut = cleaned.length > max ? `${cleaned.slice(0, max - 1)}_` : cleaned;
	return cut === "" ? "unnamed" : cut;
}

/** 哈希输入归一：反斜杠→正斜杠、大小写折叠（Windows 同一文件两种写法必须落进同一格）。 */
function maskPathKey(imagePath) {
	return resolve(String(imagePath ?? "")).replace(/\\/g, "/").toLowerCase();
}

/** 会话段归一：去掉首尾空白 + 大小写折叠（同一个 sessionId 的两种写法要落进同一格）；空 = 不加会话段。 */
function maskSessionKey(sessionId) {
	const raw = String(sessionId ?? "").trim();
	if (raw === "") return "";
	return createHash("sha1").update(raw.toLowerCase()).digest("hex").slice(0, INPAINT_MASK_SESSION_HASH_LEN);
}

/* 0.9.11 R4：sessionId 传了 ⇒ 文件段加 `-s<hash8>`；不传（旧调用、旧测试）⇒ 名字与 0.9.10 逐字节相同。
   这条兼容性是 tests/verify-0.9.6-inpaint-upload.mjs:217-247 那份文件名格式钉的存续前提。 */
export function inpaintMaskFileName(entryName, imagePath, sessionId = "") {
	const stem = maskNameSlug(basename(String(imagePath ?? ""), ".png").replace(/\.[^.]*$/g, ""));
	const hash = createHash("sha1").update(maskPathKey(imagePath)).digest("hex").slice(0, INPAINT_MASK_HASH_LEN);
	const session = maskSessionKey(sessionId);
	return `${maskNameSlug(entryName)}__${stem}-${hash}${session === "" ? "" : `-s${session}`}.png`;
}

/** 蒙版库根（storeDir/masks）。storeDir 就是工作流 store 的那个目录 ⇒ 跟着 store/ 整体迁移。 */
export function inpaintMaskDir(storeDir) {
	return join(resolve(String(storeDir ?? "")), INPAINT_MASK_SUBDIR);
}

export function inpaintMaskPathFor(storeDir, entryName, imagePath, sessionId = "") {
	return join(inpaintMaskDir(storeDir), inpaintMaskFileName(entryName, imagePath, sessionId));
}

/* ------------------------------------------------------------------ 1.0.2 t2：预览表（预览卡）身份 —— 蒙版与预览表 1:1
   用户 m00822：「插件应通过之前的『预览表 id』直接复用 —— 蒙版与每个预览表一一对应，记忆态据此就不应出问题」。
   0.9.11 R4 把键做成「条目 × 原图 × 会话」，于是同一会话里【换条目】就换了一格：卡片 A 画好的蒙版，
   换到条目 B 的卡片上捡不回来，模型只能 glob 目录（文件名里连 "mask" 字样都没有），成本高、常常直接放弃。
   这一节的办法：把预览表 id 升成蒙版的【主身份】，落在文件名尾段 `-c<id>` 上 —— 于是
     · 同一张预览表换条目 / 换链（换 workflow 条目）之后仍然指向同一份蒙版（1:1 由「卡 + 原图」定，不由条目名定）；
     · 同会话同原图的读回分三档：显式点名预览表 id → 这张卡 1:1 那份 → 本会话这张图最近保存的一份（跨条目）；
       三档都不要求模型读盘或 glob，回执直接把绝对路径与来源预览表 id 端出来；
     · 不带 `-c` 段的名字（0.9.11 那一格、模型工具路自己取回的那份）逐字节不变，
       tests/verify-0.9.6-inpaint-upload.mjs:217-247 那份文件名格式钉照旧成立；
     · 0.9.11 R4 的会话隔离一字不动：会话段仍是硬条件，别的会话与旧命名那份只在 findForeignInpaintMasks 里点名。
   为什么 id 进文件名用【原文】而不是哈希：回执要让模型把「刚才那张预览表」原样交回来（comfy_inpaint 的
   mask_from_card），哈希它抄不回来。id 先过 inpaintCardIdOf：连续非安全字符塌成一枚 `-`、剥首尾横线、
   截到 INPAINT_CARD_ID_MAX_LEN —— 点号与路径分隔符进不来，所以 `<id>.png` 这个尾段没有歧义，也没有穿越面。 */

/**
 * 预览表 id 的归一（写与读、卡片与工具四条路口径同一把，否则「同一枚 id」会在两层之间漂）。
 * 归一后长度落在 [INPAINT_CARD_ID_MIN_LEN, INPAINT_CARD_ID_MAX_LEN] 才算数：太短的一定是手搓的碎片
 * （`1`、`yes`），拿它当身份会把两张不相干的预览表并成一张。返回空串 = 「没有 / 不认这枚 id」。
 */
export function inpaintCardIdOf(value) {
	if (typeof value !== "string") return "";
	const cleaned = value
		.trim()
		.replace(/[^A-Za-z0-9_-]+/g, "-")
		.replace(/^[-]+|[-]+$/g, "")
		.slice(0, INPAINT_CARD_ID_MAX_LEN);
	return cleaned.length < INPAINT_CARD_ID_MIN_LEN ? "" : cleaned;
}

/**
 * 显式带了 id 却归一不成（空、太短、全是被剥掉的字符）⇒ 交回一条中文（HTTP 400 与工具 throw 共用这一份，
 * 与 inpaintMissingPromptRejection 那族「唯一文案口径 + 点名拦在哪一层」的纪律一致）。
 */
export function inpaintCardIdRejection(value, where = "") {
	const raw = typeof value === "string" ? value.trim() : value === undefined || value === null ? "" : String(value);
	if (raw === "" || inpaintCardIdOf(raw) !== "") return null;
	return `预览表 id 形状不对（收到「${raw.slice(0, 80)}」）：必须是 ${INPAINT_CARD_ID_MIN_LEN}~${INPAINT_CARD_ID_MAX_LEN} 位字母、数字、下划线或短横（别的字符会先塌成短横，太短的一定是碎片）。预览表 id 在 preview:true 的回执里就写着（notes 那行与 preview.cardId），把那一串原样交回来即可，不用自己去拼。${where === "" ? "" : `（拦在${where}）`}`;
}

/** 这张原图在名字里那一段哈希（与 inpaintMaskFileName 同一把，扫库时按它认「就是这张图」）。 */
function maskImageHash(imagePath) {
	return createHash("sha1").update(maskPathKey(imagePath)).digest("hex").slice(0, INPAINT_MASK_HASH_LEN);
}

/**
 * 带预览表段的落盘名：在 0.9.11 那个名字【尾部】接 `-c<id>`。
 * cardId 归一后为空 ⇒ 交回 0.9.11 那个名字（逐字节相同），所以不带 id 的旧调用、旧测试一个字都不变。
 * 尾段放在会话段之后：`<条目>__<词干>-<图哈希>[-s<会话哈希>][-c<预览表 id>].png`。
 */
export function inpaintMaskCardFileName(entryName, imagePath, sessionId = "", cardId = "") {
	const card = inpaintCardIdOf(cardId);
	const base = inpaintMaskFileName(entryName, imagePath, sessionId);
	if (card === "") return base;
	const cut = base.endsWith(".png") ? base.slice(0, -4) : base;
	return `${cut}${INPAINT_MASK_CARD_SEGMENT}${card}.png`;
}

export function inpaintMaskCardPathFor(storeDir, entryName, imagePath, sessionId = "", cardId = "") {
	return join(inpaintMaskDir(storeDir), inpaintMaskCardFileName(entryName, imagePath, sessionId, cardId));
}

/* 名字尾部的四段（图哈希 / 会话段 / 预览表段）。条目名与词干本身可能带 `-` 甚至 `__`，
   所以条目段用【非贪婪】：真正的分隔是第一个 `__`（条目名是 store 文件名，带 `__` 的概率远低于图片词干）；
   解析只用于「扫库点名」，认错了也只会把点名里的条目名写歪一格，不会命中错的蒙版（命中按哈希段判）。 */
const INPAINT_MASK_NAME_PARTS = new RegExp(
	`^(.+?)__(.*)-([0-9a-f]{${INPAINT_MASK_HASH_LEN}})(?:-s([0-9a-f]{${INPAINT_MASK_SESSION_HASH_LEN}}))?(?:-c([A-Za-z0-9_-]{1,${INPAINT_CARD_ID_MAX_LEN}}))?\\.png$`,
);

/**
 * 把蒙版库里一个文件名拆回「条目 / 原图哈希 / 会话哈希 / 预览表 id」。认不出 ⇒ null（宁可不点名，不猜）。
 * `legacyNaming` = 连会话段都没有的那一格（0.9.10 那一版），与 0.9.11 R4 点名用的同一语义。
 */
export function parseInpaintMaskFileName(name) {
	const text = String(name ?? "");
	if (!text.endsWith(".png")) return null;
	const parts = INPAINT_MASK_NAME_PARTS.exec(text);
	if (parts === null) return null;
	return {
		name: text,
		entryName: parts[1],
		stem: parts[2],
		imageHash: parts[3],
		sessionHash: parts[4] ?? "",
		cardId: parts[5] ?? "",
		legacyNaming: (parts[4] ?? "") === "",
		sessionScoped: (parts[4] ?? "") !== "",
	};
}

/** 库里全部 PNG 的解析结果 + 元信息，按 mtimeMs 从新到旧（相等按名字升序，跨平台定死 —— 同 findForeignInpaintMasks 的口径）。 */
async function inpaintMaskFiles(storeDir) {
	const dir = inpaintMaskDir(storeDir);
	const names = await readdir(dir).catch(() => []);
	const rows = [];
	for (const name of names) {
		if (typeof name !== "string" || !name.endsWith(".png")) continue;
		const parsed = parseInpaintMaskFileName(name);
		if (parsed === null) continue;
		const full = join(dir, name);
		const info = await stat(full).catch(() => null);
		if (info === null || !info.isFile()) continue;
		rows.push({ ...parsed, path: full, bytes: info.size, mtimeMs: info.mtimeMs, mtime: new Date(info.mtimeMs).toISOString() });
	}
	rows.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	return rows;
}

/** 盘上的蒙版读成 readInpaintMask 那个形状（多带 cardId / entryNameOfName，给回执点名用）。 */
async function maskInfoFromRow(row) {
	const buffer = await readFile(row.path).catch(() => null);
	const dims = buffer === null ? null : readImageSize(buffer);
	return {
		path: row.path,
		width: dims?.width ?? null,
		height: dims?.height ?? null,
		bytes: row.bytes,
		mtime: row.mtime,
		mtimeMs: row.mtimeMs,
		savedAt: row.mtime,
		alpha: imageHasAlpha(row.path),
		cardId: row.cardId === "" ? null : row.cardId,
		entryNameOfName: row.entryName,
	};
}

/**
 * (a) 按【预览表 id】找那份 1:1 蒙版。带了 imagePath 就要求「就是这张原图」（不同原图绝不命中）；
 * 带了 sessionId 就要求会话段相等（0.9.11 R4：别的会话那份绝不自动命中，只点名）。
 * 同一张卡同一张图理论上只有一份（写侧会复用那份），真有多份就取最近一份并在 notes 里说清楚。
 */
export async function findInpaintMaskByCardId({ storeDir, cardId, imagePath = "", sessionId = "" } = {}) {
	const card = inpaintCardIdOf(cardId);
	if (card === "") return null;
	const sessionHash = maskSessionKey(sessionId);
	const imageHash = imagePath === "" ? "" : maskImageHash(imagePath);
	const rows = await inpaintMaskFiles(storeDir);
	const hit = rows.find(
		(row) => row.cardId === card && (imageHash === "" || row.imageHash === imageHash) && (sessionHash === "" || row.sessionHash === sessionHash),
	);
	if (hit === undefined) return null;
	return await maskInfoFromRow(hit);
}

/**
 * (b) 同会话 + 同原图、【跨条目跨预览表】的候选：本会话在这张图上保存过的蒙版，按 mtime 从新到旧。
 * 只认带会话段的名字 —— 没有 sessionId 就没有这一档（0.9.11 R4：旧命名那一格不跨条目自动捡，
 * 否则等于把「不知道哪个会话画的」那份升成默认值，正是 R4 当初要堵的洞）。
 * excludePath 用来把「调用方已经拿到的那一份」剔掉，免得回执自己点自己。
 */
export async function findSessionInpaintMasksForImage({ storeDir, imagePath, sessionId = "", limit = 5, excludePath = "" } = {}) {
	const sessionHash = maskSessionKey(sessionId);
	const image = String(imagePath ?? "").trim();
	if (sessionHash === "" || image === "") return [];
	const imageHash = maskImageHash(image);
	const rows = await inpaintMaskFiles(storeDir);
	const hits = rows.filter((row) => row.sessionHash === sessionHash && row.imageHash === imageHash && (excludePath === "" || row.path !== excludePath));
	const picked = hits.slice(0, Math.max(1, Number(limit) || 5));
	const out = [];
	for (const row of picked) out.push(await maskInfoFromRow(row));
	return out;
}

/**
 * 本会话里【最近用过的预览表】清单（回执点名用：模型写了个不存在的 mask_from_card 时，
 * 把「这个会话里确实有哪些卡、各自对应哪张图和哪个绝对路径」直接端出来 —— 零成本，不需要读盘）。
 * 只点名，不命中：这里的每一项都不保证与本次的原图匹配。
 */
export async function listInpaintMaskCards({ storeDir, sessionId = "", limit = 5 } = {}) {
	const sessionHash = maskSessionKey(sessionId);
	if (sessionHash === "") return [];
	const rows = await inpaintMaskFiles(storeDir);
	const picked = rows.filter((row) => row.cardId !== "" && row.sessionHash === sessionHash).slice(0, Math.max(1, Number(limit) || 5));
	return picked.map((row) => ({
		cardId: row.cardId,
		path: row.path,
		name: row.name,
		entryName: row.entryName,
		bytes: row.bytes,
		mtime: row.mtime,
		mtimeMs: row.mtimeMs,
	}));
}

/** PNG 文件头（前 8 字节）：蒙版编辑器只吐 PNG，落盘前也按这个验，脏字节不进蒙版库。 */
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
function looksLikePng(buffer) {
	if (!buffer || buffer.length < PNG_MAGIC.length) return false;
	return PNG_MAGIC.every((byte, i) => buffer[i] === byte);
}

/**
 * 蒙版落盘。`pngBase64` 可以是纯 base64，也可以带 `data:image/png;base64,` 前缀（卡片的 canvas.toDataURL 就是后者）。
 * → `{ path, width, height, bytes, savedAt, replaced, notes[] }` 或 `{ error }`（400 语义，调用方 sendError）。
 * 上限沿用外补蒙版那份 OUTPAINT_MASK_BODY_BYTES（16 MiB）：同一种东西就该同一种上限，不多造一个旋钮。
 * 幂等口径：同一条目 + 同一原图 = 同一个文件；`overwrite:false` 时已存在就不写，把旧的交回去（卡片重开时别覆盖用户刚画的）。
 */
export async function writeInpaintMask({ storeDir, entryName, imagePath, pngBase64, overwrite = true, sessionId = "", cardId = "" } = {}) {
	const notes = [];
	if (storeDir === undefined || String(storeDir).trim() === "") return { error: "蒙版库没配好：插件拿不到 store 目录。" };
	const name = String(entryName ?? "").trim();
	if (name === "") return { error: "缺少 workflow：蒙版是按条目存的，不然换一条条目就会捡回别人的蒙版。" };
	const image = String(imagePath ?? "").trim();
	if (image === "") return { error: "缺少 image：蒙版是按「条目 + 原图」两把键存的，缺了原图就不知道跟哪张图配。" };
	const raw = String(pngBase64 ?? "");
	if (raw === "") return { error: "缺少 pngBase64：蒙版字节要从蒙版编辑器来（canvas.toDataURL 那串），插件不替你画。" };
	const b64 = raw.startsWith("data:") ? raw.slice(raw.indexOf(",") + 1) : raw;
	let buffer;
	try {
		buffer = Buffer.from(b64, "base64");
	} catch (error) {
		return { error: `pngBase64 解不开：${error instanceof Error ? error.message : String(error)}` };
	}
	if (buffer.length === 0) return { error: "pngBase64 解码后是 0 字节：蒙版没画、或者那串不是 base64。" };
	if (buffer.length > OUTPAINT_MASK_BODY_BYTES) {
		return { error: `蒙版 PNG ${buffer.length} 字节，超过 ${OUTPAINT_MASK_BODY_BYTES} 字节（16 MiB）上限：按原图尺寸画、别把 4K 截图当原图（与外补蒙版同一份上限）。`, field: "pngBase64" };
	}
	if (!looksLikePng(buffer)) return { error: "pngBase64 解出来的字节不是 PNG（文件头不对）：蒙版编辑器只交 PNG，别把 JPEG/WebP 塞进来。" };
	const dims = readImageSize(buffer);
	if (dims === null) return { error: "这张 PNG 的尺寸读不出来（文件可能截断）：请在蒙版编辑器里重新导出。" };
	/* 1.0.2 t2 (a)：带了预览表 id ⇒ 落盘点由【这张卡】定，不由条目名定。
	   同一张卡（同一张原图）第二次保存 —— 哪怕中途换了局部重绘条目 / 换了蒙版链 —— 都落回同一份文件，
	   这就是「蒙版与预览表 1:1」；换条目不再换格子，也就不需要模型去目录里找那份「刚才画的」。
	   会话段仍然参与查找：同一条 callId 在别的会话里（几乎不可能，但手写脚本会）不会盖掉本会话之外那份。 */
	const card = inpaintCardIdOf(cardId);
	const cardRequested = String(cardId ?? "").trim();
	if (card === "" && cardRequested !== "") {
		notes.push(`这次带的 cardId「${cardRequested.slice(0, 60)}」归一不成一枚预览表 id（太短、或全是被剥掉的字符）：这一份按「条目 + 原图 + 会话」那一格落盘，没有记进预览表身份 —— 以后按预览表 id 找它会是空的。`);
	}
	let target = inpaintMaskCardPathFor(storeDir, name, image, sessionId, card);
	let cardReused = false;
	if (card !== "") {
		const priorSameImage = await findInpaintMaskByCardId({ storeDir, cardId: card, imagePath: image, sessionId });
		if (priorSameImage !== null) {
			target = priorSameImage.path;
			cardReused = true;
			if (priorSameImage.entryNameOfName !== maskNameSlug(name)) {
				notes.push(`这张预览表（id ${card}）的蒙版落在条目「${priorSameImage.entryNameOfName}」那一格（${priorSameImage.path}）：换条目/换链之后仍然指向同一份 —— 蒙版与预览表 1:1，不是与条目 1:1。`);
			}
		} else {
			const priorOtherImage = await findInpaintMaskByCardId({ storeDir, cardId: card, sessionId });
			if (priorOtherImage !== null) {
				notes.push(`预览表 id ${card} 在本会话里已经有一份配【别的原图】的蒙版（${priorOtherImage.path}）：这一份按新原图另落一格，两份互不覆盖 —— 不同原图的蒙版绝不互相命中。`);
			}
		}
	}
	let replaced = false;
	const existing = await stat(target).catch(() => null);
	if (existing !== null && existing.isFile() && !overwrite) {
		notes.push(`蒙版库里已经有这张图的蒙版（${target}），而请求带的是 overwrite:false：本次没写，交回原来那份。`);
		return { path: target, width: dims.width, height: dims.height, bytes: existing.size, savedAt: new Date(existing.mtimeMs).toISOString(), replaced: false, reused: true, cardId: card === "" ? null : card, cardReused, notes };
	}
	await mkdir(dirname(target), { recursive: true });
	await writeFile(target, buffer);
	replaced = existing !== null && existing.isFile();
	if (replaced) notes.push(`覆盖了这张图上一份蒙版（原来 ${existing.size} 字节 · ${new Date(existing.mtimeMs).toISOString()}）。`);
	/* 极性问题【只报不修】（与 0.9.6 对原图 alpha 的口径一致）：带 alpha 的 PNG 走 channel:"red" 读时，
	   透明区的红值通常是 0 ⇒ 整张「不重绘」；画对了（不透明白笔）才没事。这不能替用户改像素，但必须说出来。 */
	const alpha = imageHasAlpha(target);
	/* 0.9.7 ⑪（队长裁定 3）：这句以前写「编辑器画出来的是黑底白笔【无 alpha】，那种才对」—— 那是假陈述：
	   编辑器导出的就是 canvas toDataURL 那份 RGBA PNG（colorType 6；盘上那份 1125×2436 实测也是 colorType 6），
	   只是每个像素都不透明。带 alpha 不等于画错，真正的风险是「重绘区只靠 alpha 表达」那种画法 ——
	   按红通道读出来是空的。说法换成这个，诊断能力（报红通道 / 报透明区）一个字没少。 */
	if (alpha === true) notes.push("这张蒙版 PNG 带 alpha 通道：插件按红通道读（LoadImageMask channel=red），要看的是【红值】—— 透明区的红值一般是 0 ⇒ 那些地方不会重绘。带 alpha 本身不是错（编辑器导出的也是 RGBA PNG，只是每像素都不透明、黑底白笔）；要从别处带图进来，先确认重绘区的红值真的拉满（把 alpha 展平成黑底白笔最稳）。");
	if (card !== "" && cardReused === false) notes.push(`这份蒙版绑在预览表 id ${card} 上（文件名尾段 ${INPAINT_MASK_CARD_SEGMENT}${card}）：这张卡之后换条目、换链都还是它；以后要复用，把这一串 id 交回 comfy_inpaint 的 mask_from_card，或直接传这个绝对路径。`);
	return { path: target, width: dims.width, height: dims.height, bytes: buffer.length, savedAt: new Date().toISOString(), replaced, reused: false, cardId: card === "" ? null : card, cardReused, notes };
}

/** 跨会话读回：存在 → `{path,width,height,bytes,mtime,mtimeMs}`，不在 → null（不是错误）。 */
/* 0.9.11 R4：签名不变（多一个可选 sessionId），`readInpaintMask(` 的字面量仍出现 2 次
   —— tests/verify-description-regression-pins.mjs:249-252 那两条源码钉照旧成立。 */
export async function readInpaintMask({ storeDir, entryName, imagePath, sessionId = "" } = {}) {
	const target = inpaintMaskPathFor(storeDir, entryName, imagePath, sessionId);
	const info = await stat(target).catch(() => null);
	if (info === null || !info.isFile()) return null;
	const buffer = await readFile(target).catch(() => null);
	const dims = buffer === null ? null : readImageSize(buffer);
	return {
		path: target,
		width: dims?.width ?? null,
		height: dims?.height ?? null,
		bytes: info.size,
		mtime: new Date(info.mtimeMs).toISOString(),
		mtimeMs: info.mtimeMs,
		alpha: imageHasAlpha(target),
	};
}

/**
 * 0.9.11 R4：把「不属于本会话」的旧蒙版找出来【只为点名】，绝不自动命中。
 * 队长裁定 3：旧命名（无会话段）那份保留在盘上、不迁移、不删除；这里只 readdir + stat 读元信息，
 * 不读像素、不写盘、不删档。判据是【同一条目 + 同一张原图】—— 拿旧命名那份的名字当核
 * （`<slug>__<stem>-<sha1(原图) 前 8>`），只收名字等于核（旧命名那份）或以 `核 + "-s"` 开头的（别的会话那份）：
 * 同一条目下别的原图的蒙版【不算】，别把它们端给用户当出路（那等于建议用错图）。
 * `legacyNaming` 标的就是「旧命名（0.9.10 那一格、没有会话段）」，点名时要区分「别的会话画的」与「旧命名那份」。
 * @returns {Array<{name:string,path:string,bytes:number,mtime:string,mtimeMs:number,legacyNaming:boolean,sessionScoped:boolean}>} 按 mtimeMs 从新到旧，最多 limit 条
 */
export async function findForeignInpaintMasks({ storeDir, entryName, imagePath, sessionId = "", limit = 5 } = {}) {
	const entry = String(entryName ?? "").trim();
	const image = String(imagePath ?? "").trim();
	if (entry === "" || image === "") return [];
	const dir = inpaintMaskDir(storeDir);
	const names = await readdir(dir).catch(() => []);
	// 这张图在【旧命名】（无会话段）下应该叫什么，用它判断「就是这张图的那一份」
	const legacyName = inpaintMaskFileName(entry, image);
	const core = legacyName.endsWith(".png") ? legacyName.slice(0, -4) : legacyName;
	const mine = inpaintMaskFileName(entry, image, sessionId);
	const hits = [];
	/* 1.0.2 t2：带预览表段那份（`…-s<会话>-c<id>`）也落进「就是这张图」那一核里，但它【属于本会话】时
	   不算 foreign —— 上面那段点名文案写的是「别的会话画的」，把本会话自己刚画的蒙版报成别人的，
	   就是把 R4 的隔离说反了。本会话那一份由 findInpaintMaskByCardId / findSessionInpaintMasksForImage 命中或点名，
	   不走这一条。sessionId 为空时这一关整个跳过（旧命名那一对行为逐字不变，:418/:424 那几条钉照旧）。 */
	const mySessionHash = maskSessionKey(sessionId);
	for (const name of names) {
		if (typeof name !== "string" || !name.endsWith(".png")) continue;
		// 只有「就是这张图」的那几份才算：旧命名那份 = 核本身；别的会话那份 = 核 + "-s<会话哈希>"。
		// 注意核是【去掉 .png】的名字，所以要先剥掉后缀再比 —— 直接拿带后缀的名字比核会永远不相等（旧命名那份漏点名）。
		const stemOfName = name.slice(0, -4);
		if (stemOfName !== core && !stemOfName.startsWith(`${core}-s`)) continue;
		if (name === mine) continue;
		if (mySessionHash !== "") {
			const parsedMine = parseInpaintMaskFileName(name);
			if (parsedMine !== null && parsedMine.sessionHash === mySessionHash) continue;
		}
		const full = join(dir, name);
		const info = await stat(full).catch(() => null);
		if (info === null || !info.isFile()) continue;
		hits.push({
			name,
			path: full,
			bytes: info.size,
			mtime: new Date(info.mtimeMs).toISOString(),
			mtimeMs: info.mtimeMs,
			legacyNaming: name === legacyName,
			sessionScoped: name !== legacyName,
		});
	}
	/* 1.0.0 t15（t20/t21 转来的「三跑一红」）：mtime 相等时（同一 tick 连续写两份、文件系统取整到秒）
	   原来退化成 readdir 的名字序 ⇒ 跨平台不定，下面那条「新的在前」的断言就会偶发红。相等按名字升序，
	   「新的在前」的语义一字未改，只是把相等那一档定死（与仓里其它排序同一个写法）。 */
	hits.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	return hits.slice(0, Math.max(1, Number(limit) || 5));
}

/**
 * 蒙版与原图的尺寸核对（recon §3.3）：【绝不替你缩放】。
 * → `{ sizeMatch, note }`：sizeMatch 是 true/false/null（null = 有一边量不出来，不当结论）。
 * 文案里给的是「按原图尺寸重画或裁到一致」，因为蒙版与原图不同尺寸时，LayerUtility/ResizeImageMask 那几档
 * 各自按自己的方式 resize 与补边，实际重绘区域会和用户画的位置错位 —— 那种错位比报错难查得多。
 *
 * T8 F1（修复轮 2）：这里原来收 `strict`，并在 note 末尾写「这次带 strict:true ⇒ 已经拒绝提交」——
 * 可预览/board 路径也带着 strict 调它，而预览根本不提交，那句话就成了假陈述（recon 与工具文案都承诺 strict 会拒，
 * 实际当时谁都没拒）。现在参数改成 `refused`：**只有真的把这次提交拦下来的调用点**才准传 true
 * （现势只有一处在用：lib/runtime.js 的 inpaint-mask 步骤，以及路由提交前的同口径预检）。
 * 预览/板载那条走的是下面 inpaintBoardPayload 里的将来时文案。
 */
export function maskSizeAudit({ mask = null, source = null, refused = false } = {}) {
	/* 「量不出来」必须是真的量不出来：`Number(null)` 与 `Number("")` 都是 **0**，
	   所以旧写法会把「这一侧根本没有尺寸」读成「0×0」，再报成与原图不一致 —— 蒙版交的是面板
	   已上传的 image_name（本地没有那份文件，宽高是 null）时就是这种现场。以前那只是一条多余的
	   note，strict 接上硬拒之后它会变成一次【误拒】，所以这里只认「有限且 > 0」的数。
	   T8 F1 的负控（strict + 量不出尺寸 ⇒ 不拒）钉的就是这一条。 */
	const measurable = (side) => {
		const w = Number(side?.width);
		const h = Number(side?.height);
		return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? { w, h } : null;
	};
	const m = measurable(mask);
	const s = measurable(source);
	if (m === null || s === null) {
		return { sizeMatch: null, note: "蒙版或原图的尺寸量不出来（文件头不是插件认识的位图格式）：插件不做尺寸核对，也不替你缩放。" };
	}
	if (m.w === s.w && m.h === s.h) return { sizeMatch: true, note: "" };
	const sentence = `蒙版是 ${m.w}×${m.h}、原图是 ${s.w}×${s.h}，插件不替你缩放；请在蒙版编辑器里按原图尺寸重画或裁到一致 —— 尺寸不一致时链上那几档缩放各自补边，实际重绘的位置会和你画的地方错开。`;
	return { sizeMatch: false, note: refused ? `${sentence}（这次带 strict:true ⇒ 已经拒绝提交，ComfyUI 一次都没收到这一发）` : sentence };
}

/**
 * strict 硬拒的唯一文案口径（T8 F1）：strict:true 且【两边都量得出来且不相等】才返回错误文案，
 * 其余一律 null（相等、或有一边量不出来 ⇒ 不拒 —— 量不出来不能当成不一致，那会新增误拒）。
 * 两条入口共用它：卡片路在 POST /comfyui/inpaint/run 占用 inFlight 之前预检（400），
 * 工具路在 lib/runtime.js 的 inpaint-mask 步骤上传蒙版之前拦（抛错 ⇒ 这次提交不进 ComfyUI）。
 * `where` 只用来点名拦在哪一层，方便用户核对；两条路都保证「一次都没提交」。
 */
export function inpaintStrictSizeRejection({ mask = null, source = null, where = "" } = {}) {
	const audit = maskSizeAudit({ mask, source });
	if (audit.sizeMatch !== false) return null;
	const refusal = maskSizeAudit({ mask, source, refused: true });
	return `局部重绘被插件拦下：${refusal.note}${where === "" ? "" : `（拦在${where}）`}`;
}

/* ------------------------------------------------------------------ 0.9.7 ⑬ prompt 必填防线 */

/**
 * 提交方交来的 prompt 算不算「真的带了提示词」（0.9.7 ⑬，recon §1.7：一条判据覆盖 D1–D5）。
 * 只有 trim 后非空的字符串算：缺键 / undefined / null / "" / 全空白 ⇒ false。
 * 判据只看【调用方交的那一份】，不看合并后的 baseParams —— 条目 defaults.prompt 与工作流图里挂着的
 * 字面默认词都【不算】合法满足（用户 m00234 口径：不得静默回落到条目默认提示词；那条 H3 链的提示词
 * 是整图重生成的指令，填错比不填更糟）。
 */
export function inpaintPromptSubmitted(value) {
	return typeof value === "string" && value.trim() !== "";
}

/**
 * 探测「这条条目的 prompt 槽在图里挂的是不是一句字面词」（0.9.7 ⑬-e，recon §3.5）。
 * 形状与 applyBindings（lib/workflows.js:1949）严格同构：binding.node/input 是字符串、
 * 取 graph[node].inputs[input]。字符串 ⇒ 字面量；数组（连线：改写链/文本节点）或读不到 ⇒ null（不猜）。
 * 真 store 上 H3-image 的 #10.prompt 就是这种字面量，且 defaults 是空的 ⇒ 卡片与模型都看不见它。
 */
export function inpaintGraphPromptLiteral(graph = null, bindings = []) {
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return null;
	const list = Array.isArray(bindings) ? bindings : [];
	const binding = list.find((item) => item !== null && typeof item === "object" && item.ph === "prompt");
	if (!binding || typeof binding.node !== "string" || typeof binding.input !== "string") return null;
	const target = graph[binding.node];
	if (target === null || typeof target !== "object" || target.inputs === null || typeof target.inputs !== "object") return null;
	const value = target.inputs[binding.input];
	if (typeof value !== "string" || value.trim() === "") return null;
	return { node: binding.node, input: binding.input, value };
}

/* ------------------------------------------------------------------ 0.9.11 复测⑦：降噪（denoise）绑定、卡片默认值与三态载荷
   用户 2026-12-25 真机复测（docs/0.9.x-backlog.md:51-52「局部重绘 二）降噪参数绑定 + slider」）的原话：
   「新增局部重绘工作流的降噪参数绑定；局部重绘控件提供 slider（0–1、步进 0.01、默认取该工作流导入值），
    位置在「提交修改」上方。」
   三态的口径（队长 m00652 裁定 1）：①已绑 ⇒ 卡片给滑杆，默认值按【条目 defaults > 图内字面值】回落；
   ②未绑 ⇒ 卡片只给一句说明，【不发】这一键（发了在图里没有落点，等于静默丢弃）；
   ③非法值 ⇒ 服务端 400 点名（客户端自己也不发），并说明不带这一键时插件按什么跑。
   注意这一族与 prompt 那族（inpaintGraphPromptLiteral / inpaintPromptSubmitted）同构：
   binding.node/input 是字符串，取 graph[node].inputs[input]；读不到或形状不对一律 null，绝不猜。 */

/** 卡片滑杆的范围与步进（用户口径逐字：0–1、步进 0.01）。运行期不做单位换算，原样交给图。 */
export const INPAINT_DENOISE_RANGE = Object.freeze([0, 1]);
export const INPAINT_DENOISE_STEP = 0.01;

/** 这条条目的绑定里 denoise 那一行（autoBind R7 自 0.9.11 起对 `edit || inpaint` 才会写它）。 */
export function inpaintDenoiseBindingOf(bindings = []) {
	const list = Array.isArray(bindings) ? bindings : [];
	const binding = list.find(
		(item) => item !== null && typeof item === "object" && item.ph === "denoise" && typeof item.node === "string" && typeof item.input === "string",
	);
	return binding === undefined ? null : binding;
}

/**
 * 0.9.11 R7 的兼容读取：旧 inpaint 条目是在 R7 之前保存的，bindings 里没有 denoise 那一行，
 * 但图里明明有可绑定的 denoise 标量（例如 H3 / FULX 两条局部重绘的 KSampler.denoise）。
 * autoBind 只在保存/重绑时跑，所以旧条目在卡片、运行与目录里都读不到这一行，用户被迫重新
 * 绑定/重存。这里按【图本身】补出 R7 会在保存时写的那一行 denoise 绑定，作为 effective
 * bindings 在读取与运行时使用：不写 store/index.json（dev 只读通道也照样能用），只在缺失时
 * 追加那一行，不重算/改动其它绑定。
 */
export function withInpaintDenoiseBinding(graph = null, bindings = []) {
	const list = Array.isArray(bindings) ? bindings : [];
	if (inpaintDenoiseBindingOf(list) !== null) return list;
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return list;
	const derived = autoBind(graph, "inpaint").find(
		(item) => item !== null && typeof item === "object" && item.ph === "denoise" && typeof item.node === "string" && typeof item.input === "string",
	);
	return derived === undefined ? list : [...list, derived];
}

/**
 * v1.0.1 R2 的兼容读取 —— 与上面 withInpaintDenoiseBinding 同一个理由、同一个形状：
 * mask_color 那一行是 autoBind R19b 在【保存/重绑】时才写的，1.0.1 之前存的局部重绘条目里没有它，
 * 于是卡片、绑定表、目录、comfy_inspect 与运行期都读不到这一行 —— 用户在面板「默认值」里钉的
 * mask_color 也就永远不会写进图里（他要么重存一次，要么根本不知道该重存）。
 * 这里按【图本身】补出 R19b 会在保存时写的那一行：autoBind 是唯一识别口，所以补出来的 node/input
 * 与面板重绑写的逐字一致（不会各认一枚）。只在缺失时追加，不写 store/index.json（dev 只读通道也照样能用），
 * 不重算/改动其它绑定；图里认不出那一枚 color（自定义节点未装 ⇒ class ""、color 由上游连线、
 * 节点被改写链剪掉）⇒ 一行也不补，绝不凭空造绑定。
 * 只在 inpaint 分支调用（与降噪那处同一条三元），所以非 inpaint 条目永远不会被补上这一行。
 */
export function withMaskColorBinding(graph = null, bindings = []) {
	const list = Array.isArray(bindings) ? bindings : [];
	if (maskColorBindingOf(list) !== null) return list;
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return list;
	const derived = autoBind(graph, "inpaint").find(
		(item) => item !== null && typeof item === "object" && item.ph === MASK_COLOR_PH && typeof item.node === "string" && typeof item.input === "string",
	);
	return derived === undefined ? list : [...list, derived];
}

/**
 * 「这条工作流自己导入的降噪值」= 绑定指向的那个节点输入上【写在图里】的那个标量。
 * 与 inpaintGraphPromptLiteral 严格同构，但只认数值：连线（数组）、字符串、读不到 ⇒ null（不猜、不换算）。
 * 范围外的字面值（例如图里写的是 1.5 或 -0.2）也算 null —— 卡片不能拿一个滑杆画不出来的数去预填，
 * 那种情形由下面 report 的第二态说明兜（「读不出一个 0~1 的数值 ⇒ 不预填」）。
 */
export function inpaintDenoiseGraphLiteralOf(graph = null, binding = null) {
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return null;
	if (binding === null || typeof binding.node !== "string" || typeof binding.input !== "string") return null;
	const target = graph[binding.node];
	if (target === null || typeof target !== "object" || target.inputs === null || typeof target.inputs !== "object") return null;
	const value = target.inputs[binding.input];
	if (typeof value !== "number" || !Number.isFinite(value)) return null;
	if (value < INPAINT_DENOISE_RANGE[0] || value > INPAINT_DENOISE_RANGE[1]) return null;
	return value;
}

/**
 * 卡片载荷里那把 additive 的 `denoise`（同 0.9.7 那批「不删旧键、只加新键」的口径）。
 * 三态一次算清：bound / 值与来源 / 范围与步进 / 用户向说明。客户端只读这一把，不再自己翻 bindings。
 */
export function inpaintDenoiseReportOf({ graph = null, bindings = [], entryDefaults = null } = {}) {
	const binding = inpaintDenoiseBindingOf(bindings);
	const base = { bound: binding !== null, node: null, input: null, value: null, valueSource: null, range: [...INPAINT_DENOISE_RANGE], step: INPAINT_DENOISE_STEP };
	if (binding === null) {
		return {
			...base,
			note: "这条局部重绘条目没有把降噪（denoise）接进运行图：卡片因此不提供滑杆，也不会发这一键（发了图里没有落点，等于静默丢弃）。要调降噪：在插件面板里把这条条目重新绑定/重存一次 —— 0.9.11 起 inpaint 条目会自动接上图里的 denoise 输入（lib/workflows.js 的 autoBind R7）。",
		};
	}
	const where = `#${binding.node}.${binding.input}`;
	const fromEntry = entryDefaults !== null && typeof entryDefaults === "object" ? Number(entryDefaults.denoise) : NaN;
	const entryUsable = Number.isFinite(fromEntry) && fromEntry >= INPAINT_DENOISE_RANGE[0] && fromEntry <= INPAINT_DENOISE_RANGE[1];
	const fromGraph = inpaintDenoiseGraphLiteralOf(graph, binding);
	const value = entryUsable ? fromEntry : fromGraph;
	const valueSource = entryUsable ? "entry-defaults" : fromGraph === null ? null : "graph-literal";
	if (value === null) {
		return {
			...base,
			node: binding.node,
			input: binding.input,
			note: `这条条目把降噪接在 ${where}，但那一处读不出一个 0~1 的数值（多半是被连线占了、或图里写的不是数字）⇒ 滑杆不预填：你拖了才发这一键，不拖就不发，插件按工作流自己那份跑。`,
		};
	}
	return {
		...base,
		node: binding.node,
		input: binding.input,
		value,
		valueSource,
		note: `这条条目把降噪接在 ${where}：滑杆默认取${valueSource === "entry-defaults" ? "条目 defaults 里那份" : "这条工作流导入时写在图里的那份"}值 ${value}（范围 0~1，步进 0.01）。不碰滑杆 ⇒ 不发这一键，插件按 ${where} 自己那份跑。`,
	};
}

/**
 * prompt 硬拒的唯一文案口径（镜像 inpaintStrictSizeRejection：两条入口共用一份 + `where` 点名拦在哪层）。
 * 既有钉的形状就是照那一族写的（tests/verify-0.9.6-inpaint-server.mjs:921-922 同源两枚）。
 * `graphLiteral` 探到才拼上那段括注，探不到整段省略（不写「无」，免得用户以为插件查过又说没有）。
 */
export function inpaintMissingPromptRejection({ entryName = null, graphLiteral = null, where = "" } = {}) {
	const literal =
		graphLiteral !== null && typeof graphLiteral === "object" && typeof graphLiteral.value === "string" && graphLiteral.value.trim() !== ""
			? `（本次条目「${entryName ?? "未点名"}」的 #${graphLiteral.node}.${graphLiteral.input} 上就是「${graphLiteral.value}」——那句不是你这次写的）`
			: "";
	return `局部重绘缺少 prompt：这次提交没有带提示词（带了但全是空白也算没有）。局部重绘必须说清「蒙版那块该出现什么」的画面内容（0.9.10 需求3 起不再教「去掉那块」式写法），插件不会替你填：既不会用条目 defaults 里的默认提示词，也不会用工作流图里挂着的字面默认词${literal}。调用 comfy_inpaint 时请带非空 prompt；卡片上这次调用的提示词是空的，请先让模型把提示词带上再提交。${where === "" ? "" : `（拦在${where}）`}`;
}

/* ------------------------------------------------------------------ ④ run 体白名单与载荷 */

/**
 * 卡片提交体的键名白名单（同 OUTPAINT_RUN_FIELDS 的纪律：白名单外的键一律 400「未知字段」）。
 * 没有 mode/padsPx/ratios/scale/snap/keepKit 那一堆几何键 —— 局部重绘不算几何（recon §3.8）。
 * `image2..image8` 是 Captain 裁定 #3 的多图参考槽：主图 `image` 配蒙版，其余是参考图；
 * 它们进的是运行期通用多图槽机制（lib/runtime.js 的 multi-image-slots 那一步），不是 ComfyUI 节点输入名。
 * `cardRun` 与外补那份同源（OUTPAINT_CARD_RUN_PATTERN）：卡片本次提交的身份，只进作业归属，不进模型参数。
 */
export const INPAINT_RUN_FIELDS = Object.freeze([
	"sessionId",
	"cwd",
	"workflow",
	"image",
	"image2",
	"image3",
	"image4",
	"image5",
	"image6",
	"image7",
	"image8",
	"mask",
	"prompt",
	"negative",
	"seed",
	"count",
	/* 0.9.11 复测⑦（backlog:51-52）：卡片滑杆那一枚降噪值。范围校验在下面 validateInpaintRunBody 里做，
	   「条目没绑 denoise 却发了这一键」那一关在路由里（那边才拿得到条目的绑定）⇒ 见 inpaintDenoiseUnboundRejection。 */
	"denoise",
	"strict",
	"cardRun",
	"mp",
	"width",
	"height",
	/* 1.0.2 t2 (b)：本卡的预览表 id（客户端从 preview.cardId 原样带回来）。加在【数组末尾】——
	   tests/verify-0.9.6-inpaint-server.mjs:851 钉的是 slice(3,11) = image..image8 那一段，
	   插在中间会把那段整体推移，插在最后那段一字不动。它只做身份，不进 inpaintRunParams、不进 ComfyUI。 */
	"cardId",
]);

/**
 * 提交体校验。数值合法性不在这里下结论（尺寸/mp 的中文文案由运行层那套给），这里只管形状 +
 * 需求②的硬前提：mask 必填（Captain 裁定 #1「不做原 alpha 链回接」——蒙版可选就等于把静默错留给用户）。
 */
export function validateInpaintRunBody(body) {
	if (body === null || typeof body !== "object" || Array.isArray(body)) return { error: "请求体必须是 JSON 对象" };
	const unknown = Object.keys(body).filter((key) => !INPAINT_RUN_FIELDS.includes(key));
	if (unknown.length > 0) return { error: `未知字段：${unknown.join(", ")}（允许 ${INPAINT_RUN_FIELDS.join(" / ")}；局部重绘没有 mode/padsPx/ratios 那套外补几何键，蒙版也不走 body，走 /comfyui/inpaint/mask 落盘后的 path）` };
	for (const key of ["sessionId", "cwd", "workflow", "image", "mask", "prompt", "negative"]) {
		if (body[key] !== undefined && body[key] !== null && typeof body[key] !== "string") return { error: `${key} 必须是字符串` };
	}
	for (const key of ["image2", "image3", "image4", "image5", "image6", "image7", "image8"]) {
		if (body[key] !== undefined && body[key] !== null && typeof body[key] !== "string") return { error: `${key} 必须是字符串（多图参考槽：盘上的绝对路径，或面板已上传图的 image_name）` };
	}
	if (body.strict !== undefined && body.strict !== null && typeof body.strict !== "boolean") return { error: "strict 必须是 true/false" };
	if (body.count !== undefined && body.count !== null && body.count !== "") {
		const n = Number(body.count);
		if (!Number.isInteger(n) || n < 1 || n > 4) return { error: `count 必须是 1~4 的整数（收到「${String(body.count).slice(0, 20)}」）：局部重绘一次最多 4 张，跟面板那份上限一致` };
	}
	for (const key of ["mp", "width", "height"]) {
		if (body[key] !== undefined && body[key] !== null && !Number.isFinite(Number(body[key]))) return { error: `${key} 必须是数字（收到「${String(body[key]).slice(0, 20)}」）` };
	}
	/* 0.9.11 复测⑦：降噪的形状关（同 count/mp 那两条的纪律：这里只管形状，不做「帮你夹到范围内」）。
	   空串与 undefined/null 一概算「没带这一键」⇒ 不写这个输入，插件按这条工作流自己那份跑（用户口径的默认值）。
	   范围外的值直接 400 点名，不静默夹取：卡片滑杆本来就画不出范围外的值，能到这里的一定是模型或脚本手写的。 */
	if (body.denoise !== undefined && body.denoise !== null && body.denoise !== "") {
		const d = Number(body.denoise);
		if (!Number.isFinite(d) || d < INPAINT_DENOISE_RANGE[0] || d > INPAINT_DENOISE_RANGE[1]) {
			return { error: `denoise 必须是 ${INPAINT_DENOISE_RANGE[0]}~${INPAINT_DENOISE_RANGE[1]} 之间的数字（收到「${String(body.denoise).slice(0, 20)}」）：局部重绘的降噪按这个范围交，卡片滑杆步进 ${INPAINT_DENOISE_STEP}。不带这一键 ⇒ 插件【不写】这个输入，按这条工作流自己导入的那份跑。` };
		}
	}
	if (typeof body.image === "string" && body.image.trim() === "") return { error: "image 不能是空串：要么是在文件选择框里选中的原图绝对路径，要么是面板已上传图的 image_name" };
	if (body.image === undefined || body.image === null) return { error: "缺少 image：局部重绘必须有一张原图（盘上的绝对路径，或面板已上传图的 image_name）" };
	/* 蒙版必填 —— 这一条是需求②最硬的形状约束：缺 mask 直接 400，绝不「没有蒙版就按原链跑」。
	   原链在那种情况下读到的是 1-alpha（没 alpha 干脆 64×64 全 0），出图照出、重绘照没发生。 */
	if (typeof body.mask !== "string" || body.mask.trim() === "") {
		return { error: "缺少 mask：局部重绘必须带蒙版（/comfyui/inpaint/mask 落盘后交回来的 path，或面板已上传图的 image_name）。插件不回落到条目里原来那条 alpha 链：那条链读到的是 1-alpha，没有 alpha 通道的 PNG 在 ComfyUI 里退成 64×64 全 0，等于静默不重绘。" };
	}
	/* cardRun 只校形状（同外补 0.9.3 ⑦）：它会原样挂进 bus 作业、经 SSE 流回浏览器，脏值就是注入面。 */
	if (body.cardRun !== undefined && body.cardRun !== null) {
		if (typeof body.cardRun !== "string") return { error: "cardRun 必须是字符串（卡片每次提交自己生成的本次身份，8~64 位字母/数字/下划线/短横）" };
		if (!/^[A-Za-z0-9_-]{8,64}$/.test(body.cardRun.trim())) {
			return { error: `cardRun 形状不对（收到「${String(body.cardRun).slice(0, 80)}」）：本次提交身份必须是 8~64 位字母、数字、下划线或短横；不带这个键也可以，插件就不会给这次提交做逐抽归属` };
		}
	}
	/* 1.0.2 t2 (b)：cardId 只校形状（同 cardRun 那一条纪律：它会经 SSE 回流，脏值是注入面）。
	   形状不对 ⇒ 400，不静默忽略：卡片带错了 id，蒙版就会挂到另一张卡上，那种错位比一次报错难查得多。 */
	if (body.cardId !== undefined && body.cardId !== null && body.cardId !== "") {
		const reject = inpaintCardIdRejection(body.cardId, "POST /comfyui/inpaint/run 的提交前校验");
		if (reject !== null) return { error: reject };
	}
	if (body.workflow !== undefined && body.workflow !== null && typeof body.workflow !== "string") return { error: "workflow 必须是字符串" };
	return { error: null };
}

/**
 * 这份蒙版是从哪儿来的 —— 一句中文。卡片载荷（inpaintBoardPayload）与工具回执（index.js 的 notes）共用这一份措辞，
 * 两条路的「这份是谁的、怎么捡到的」不会各说各话（1.0.2 t2 (d)）。
 * via：explicit = 调用方显式交了路径；card = 按预览表 id 1:1 命中；
 *     session-scan = 同会话 + 同原图、跨条目捡回最近保存的那份；library = 0.9.11 那一格（无会话段那次调用的回落）。
 */
export function inpaintMaskSourceNote(maskFrom = null) {
	if (maskFrom === null || typeof maskFrom !== "object") return "";
	const via = String(maskFrom.via ?? "");
	const path = typeof maskFrom.path === "string" ? maskFrom.path : "";
	const card = typeof maskFrom.cardId === "string" && maskFrom.cardId !== "" ? maskFrom.cardId : "";
	const entry = typeof maskFrom.entryName === "string" && maskFrom.entryName !== "" ? maskFrom.entryName : "";
	if (via === "explicit") return `这份蒙版用的是【显式 mask 路径】（${path}）：显式路径优先于预览表 id 与自动回捡，插件照原样用它，不改写、不再换。`;
	if (via === "card") return `这份蒙版按【预览表 id ${card}】1:1 取回${entry === "" ? "" : `（落盘名里挂的条目是「${entry}」—— 换条目/换链之后仍然指向这一份）`}：${path}`;
	if (via === "session-scan") {
		return `这次没带 mask、也没点名预览表：插件按【同一个会话 + 同一张原图】捡回【最近保存】的那份 —— ${card === "" ? `那是 0.9.11 那一格（文件名没有预览表段）` : `来自预览表 ${card}`}${entry === "" ? "" : `，落盘名里挂的条目是「${entry}」，跟本次条目不是同一个：蒙版认的是【预览表 + 原图】，不是条目名`}。绝对路径：${path}。要固定用某一张预览表那份，把它的 id 交回 comfy_inpaint 的 mask_from_card。`;
	}
	if (via === "library") return `这次没带 mask：用的是【本会话】在蒙版编辑器里存下的那份（按「这条条目 + 这张原图」那一格）：${path}`;
	return "";
}

/**
 * 候选点名的行文本（回执与 400 共用）：每行把「哪张预览表、哪条条目那一格、什么时候存的、绝对路径、尺寸对不对」写全。
 * 点名而不是命中 —— 0.9.11 R4 的口径：跨会话、旧命名、配别的原图的，一律只点名（1.0.2 t2 (c)）。
 */
export function inpaintMaskCandidateLines(rows = [], sourceDims = null) {
	const out = [];
	for (const row of Array.isArray(rows) ? rows : []) {
		const card = typeof row.cardId === "string" && row.cardId !== "" ? row.cardId : "";
		const entry = typeof row.entryName === "string" && row.entryName !== "" ? row.entryName : (typeof row.entryNameOfName === "string" ? row.entryNameOfName : "");
		const w = row.width ?? null;
		const h = row.height ?? null;
		let size = w === null || h === null ? "尺寸量不出来" : `${w}×${h}`;
		if (w !== null && h !== null && sourceDims !== null && sourceDims.width != null && sourceDims.height != null) {
			size += w === sourceDims.width && h === sourceDims.height ? "（与原图一致）" : `（与原图 ${sourceDims.width}×${sourceDims.height} 不一致 —— strict 会拦）`;
		}
		out.push(`· ${card === "" ? "（这张没有预览表 id：0.9.11 那一格）" : `预览表 ${card}`}${entry === "" ? "" : ` · 条目「${entry}」那一格`} · ${row.mtime ?? row.savedAt ?? "?"} · ${size} · ${row.path}`);
	}
	return out;
}

/** 本会话最近用过的预览表清单（模型写了个查无此人的 mask_from_card 时端出来，让它零成本改对）。 */
export function inpaintMaskCardLines(cards = []) {
	const out = [];
	for (const card of Array.isArray(cards) ? cards : []) {
		out.push(`· mask_from_card: ${card.cardId} · 条目「${card.entryName ?? "?"}」 · ${card.mtime ?? "?"} · ${card.path}`);
	}
	return out;
}

/**
 * 卡片/预览载荷（inpaint 版 outpaintBoardPayload/outpaintPreviewPayload）。
 * 客户端（elite-client 已落地）读的就是这几把：source.url / mask.{width,height,sizeMatch} /
 * landing.{detected,notes} / promptDiscipline —— 缺键会退化成 note 不崩，但这里按契约给齐。
 * 没有 geometry/limits.pads/padRule 那些外补专有的东西。
 */
export function inpaintBoardPayload({ graph = null, entryName = null, bindings = [], source = {}, mask = {}, landing = null, workflowDefaulted = false, sourceUrl = null, sourceUrlReason = null, sourceUrlReasonText = null, maskUrl = null, maskUrlReason = null, maskUrlReasonText = null, promptDefault = null, strict = false, effectiveCount = null, entryDefaults = null, cardId = null, maskFrom = null, maskCandidates = null, recentMaskCards = null } = {}) {
	const found = landing ?? detectMaskLanding(graph, bindings);
	/* `mask` 允许是显式的 null：readInpaintMask 没命中就返回 null，路由与工具的预览路径都把它原样传进来。
	   默认参数只挡「不传这个键」，挡不住显式 null，而下面 mask.path / mask.alpha 全都要读属性。
	   「手上还没有蒙版」是局部重绘最常见的初始状态（面板刚打开、图刚选好、蒙版还没画）——
	   这里崩一次，设置页的蒙版编辑器就根本打得开（GET board 直接 500）。 */
	const maskInfo = mask ?? {};
	const audit = maskSizeAudit({ mask: maskInfo, source });
	/* 0.9.7 反馈③（真机 2026-12-18）：【蒙版缺席】时不再把 maskSizeAudit 的「量不出来」这一行塞进载荷 notes。
	   手上根本还没有蒙版（面板刚打开、图刚选好、蒙版还没画；工具路 readInpaintMask 未命中也是这个形状），
	   尺寸核对就无从谈起，用户看到的却是一行「文件头不是插件认识的位图格式」的技术自白 —— 编辑表上方因此
	   凭空多一行没人看得懂的话。maskSizeAudit 本身不动（照旧交 sizeMatch:null），strict 尺寸闸、
	   「尺寸不一致」告警、运行层回执与日志文案一条不动；这里只做「缺席 ⇒ 不念这一行」。
	   判定按载荷形状来：没有 path、也没量出宽高 = 这一发没有蒙版。蒙版在但量不出来（面板已上传的
	   image_name、文件头读不出来的那张）仍然念 —— 那种情形这一行是真信息，strict 那一关的实情也要跟着它。 */
	const maskAbsent = (typeof maskInfo.path !== "string" || maskInfo.path.trim() === "")
		&& maskInfo.width == null
		&& maskInfo.height == null;
	const notes = [...found.notes];
	if (audit.note !== "" && !(maskAbsent && audit.sizeMatch === null)) notes.push(audit.note);
	/* strict 在预览/板载里只能是【将来时】：这两条路根本不提交工作流，写「已经拒绝提交」就是假陈述。
	   真拒的两处（路由提交前预检 + 运行层 inpaint-mask 步骤）都用 inpaintStrictSizeRejection 的完成时文案。 */
	if (strict === true && audit.sizeMatch === false) {
		notes.push("这次带 strict:true ⇒ 真要提交的时候会被拒（上面那条尺寸差就是原因）：预览本身不提交，这里只是提前说清楚，免得你到提交那一步才撞到 400。");
	}
	/* T8 F1（修复轮 2）的另一半：strict 这一关在尺寸量不出来时【不会拦】，这件事必须写在载荷里 ——
	   与工具回执里 mp/width/height「没有写进去」那条同族：用户提了某个开关，就得看到它这次到底生效没有。
	   「量不出来」绝不能当成「不一致」，否则蒙版交的是面板已上传的 image_name（本地没有那份文件）就会被误拒。 */
	/* maskAbsent 时这句也一并省去：它开头就写着「（就是上面那条）」，而上面那条按 0.9.7 ③ 已经不念了，
	   留着会指空气。更何况这一发没有蒙版 —— strict 的尺寸闸根本没有可核对的对象，真正会拦的是
	   「蒙版必填」那一关（工具路 throw「缺少 mask」，卡片 POST 预检 400），不是这里。
	   蒙版在但量不出来的情形（面板已上传的 image_name、读不出头的文件）照旧念，一句未改。 */
	if (strict === true && audit.sizeMatch === null && !maskAbsent) {
		notes.push("这次带 strict:true，但尺寸这一关【没有核对成】：蒙版或原图的尺寸量不出来（就是上面那条）。strict 只在两边都量得出来且不相等时才拦提交 —— 插件不把「量不出来」当成「不一致」，那会变成误拒；没有蒙版落点那一关仍然会拦。");
	}
	/* 0.9.7 ⑪：同上，只是板载这份是【现在时】的描述句（这条 GET 不提交任何东西）。编辑表下方不再展示它
	   （客户端 inpaintFormNoteKeepOf 把「带 alpha 通道」这类技术说明挡掉），服务端载荷里仍然完整留着。 */
	if (maskInfo.alpha === true) notes.push("蒙版 PNG 带 alpha 通道：按红通道读时【红值】才是要重绘的凭据，透明区红值通常是 0 ⇒ 那里等于不重绘。带 alpha 不是错（编辑器那份也是 RGBA PNG，只是全不透明、黑底白笔）；要当心的是重绘区只靠 alpha 表达那种画法 —— 红通道读出来是空的，图就不会改。");
	if (found.source === "none") notes.push("这条条目现在没有蒙版落点：提交会被拒（不是静默跑一条不重绘的图）。要么在编辑器里给某个吃蒙版的输入接上源，要么重存一次让插件注入 LoadImageMask。");
	/* 1.0.2 t2 (d)：这份蒙版【是谁的、从哪儿捡来的、还能捡哪几张】直接端在载荷里 —— 用户 m00822 那条
	   「模型捡回成本大」的根因不是没存，是端不出来：载荷里只有一个 path，说不清它是哪张预览表画的、
	   是哪条条目那一格，也没有「本会话还有哪些」这一档，于是模型只能去 glob 目录（文件名里连 mask 都没有）。
	   来源说明只写一份（inpaintMaskSourceNote），卡片载荷与工具回执共用，两条路口径不会漂。 */
	const from = maskFrom ?? null;
	const srcNote = inpaintMaskSourceNote(from);
	if (srcNote !== "") notes.push(srcNote);
	return {
		workflow: entryName,
		workflowDefaulted: workflowDefaulted === true,
		kind: "inpaint",
		/* 这张预览表自己的 id（preview:true 铸的那枚）。蒙版与它 1:1：卡片保存蒙版时把这一串带回去，
		   换条目、换链之后仍指向同一份；模型要指名复用，交回的也是这一串（mask_from_card）。 */
		cardId: cardId ?? null,
		source: {
			name: source.name ?? null,
			width: source.width ?? null,
			height: source.height ?? null,
			url: sourceUrl,
			urlReason: sourceUrlReason,
			urlReasonText: sourceUrlReasonText,
		},
		mask: {
			path: maskInfo.path ?? null,
			width: maskInfo.width ?? null,
			height: maskInfo.height ?? null,
			bytes: maskInfo.bytes ?? null,
			url: maskUrl ?? null,
			// 有 url 就谈不上理由；没有 url 时，优先把调用方（铸票那侧）给的理由交出去，
			// 其次才是「压根没有蒙版」。写成 `maskUrl ?? null ? …` 那种形式会把铸票失败的理由吞成 null，
			// 客户端就只能看到一个没解释的空 url。
			urlReason: maskUrl ? null : (maskUrlReason ?? (maskInfo.path ? null : "empty")),
			urlReasonText: maskUrl ? null : (maskUrlReasonText ?? (maskInfo.path ? "这张蒙版没能铸出预览 URL（插件不读盘上任意路径：铸票与读回共用同一份资格谓辞）。" : "还没有蒙版：先在蒙版编辑器里画一笔再落盘（POST /comfyui/inpaint/mask）。")),
			missing: maskInfo.path ? false : true,
			sizeMatch: audit.sizeMatch,
			/* T8 F1：strict 这次到底会不会生效（additive 键，客户端读不读都不影响）。
			   would-refuse = 提交那一步会被拒；match = 尺寸一致，不会拦；not-measurable = 这一关没核对成，也不会拦。 */
			strictRequested: strict === true,
			strictSizeGate: audit.sizeMatch === false ? "would-refuse" : audit.sizeMatch === true ? "match" : "not-measurable",
			savedAt: maskInfo.savedAt ?? maskInfo.mtime ?? null,
			alpha: maskInfo.alpha ?? null,
			/* 这份蒙版的归属与来历（additive；maskInfo 自己带的 cardId / entryNameOfName 优先于调用方给的）：
			   via = explicit（调用方显式交的路径）/ card（按预览表 id 1:1 命中）/
			         session-scan（同会话同原图最近那份）/ library（0.9.11 那一格，无会话段那次调用的回落）。 */
			cardId: maskInfo.cardId ?? (from?.cardId ?? null),
			via: from?.via ?? null,
			fromEntry: maskInfo.entryNameOfName ?? from?.entryName ?? null,
			/* 本会话这张图上还有哪些蒙版（含这张卡之外的），按 mtime 新在前：{cardId,path,entryName,mtime,sizeMatch}。
			   点名用，不代表会命中 —— 跨会话那一份走 foreignMasks/回执点名，不进这一档（0.9.11 R4）。 */
			candidates: Array.isArray(maskCandidates) ? maskCandidates : [],
			recentCards: Array.isArray(recentMaskCards) ? recentMaskCards : [],
		},
		landing: {
			detected: found.detected === true,
			node: found.node,
			input: found.input,
			channel: found.channel ?? (found.source === "none" ? null : INPAINT_MASK_CHANNEL),
			source: found.source,
			notes: found.notes,
		},
		promptDefault,
		/* 0.9.7 ⑬-e（additive，不删旧键）：prompt 现在是必填的，但 preview 这一发【不拒】——
		   模型得能问出「这条条目里挂的是哪句字面词」才不会瞎猜。这里只把事实交出去：
		   inEntryDefaults = 条目 defaults 里有没有一句默认提示词（真 store 上 H3 两条都是 false）；
		   graphLiteral = 图里那句字面词（探不到 ⇒ null）。插件两者都不会替你填。 */
		promptRequired: true,
		promptFallback: {
			inEntryDefaults: typeof promptDefault === "string" && promptDefault.trim() !== "",
			graphLiteral: inpaintGraphPromptLiteral(graph, bindings),
		},
		promptDiscipline: [...INPAINT_PROMPT_DISCIPLINE],
		/* 0.9.11 复测⑦（additive，不删旧键）：卡片滑杆要的三态报告（已绑 / 未绑 / 绑了但读不出可预填的默认值）。
		   客户端只读这一把，不再自己翻 bindings；服务端在校验与提交那两处仍按绑定行自己判，不依赖客户端的读法。
		   entryDefaults = 条目 defaults（面板上那条默认值表），回落次序与运行层一致：条目 defaults > 图内字面值 > 不预填。 */
		denoise: inpaintDenoiseReportOf({ graph, bindings, entryDefaults }),
		limits: { count: [1, 4], mp: [0.1, 4] },
		effectiveCount,
		countMeaning: "count = 同一次提交抽几张（种子逐张递增），不是把蒙版区域重绘几遍。",
		notes,
		guide: "蒙版按原图像素尺寸画（白=要重绘），提交前先落盘（POST /comfyui/inpaint/mask）再把交回来的 path 放进 body.mask；提示词按这条工作流自己的默认结构写，别写「重绘/修复」这类流程词。",
	};
}

/**
 * 「这次带了 denoise，可这条条目根本没把它接进图」那一关的唯一文案口径（同 inpaintMissingPromptRejection 的
 * 镜像纪律：两条入口共用一份 + `where` 点名拦在哪层）。为什么不静默丢：那等于用户拖了滑杆、这一发却按图里
 * 那份跑 —— 与 0.9.7 那批「用户提了某个开关，就得看到它这次到底生效没有」同族。
 */
export function inpaintDenoiseUnboundRejection({ entryName = null, where = "" } = {}) {
	return `这次带了 denoise，但条目${entryName === null ? "" : `「${entryName}」`}没有把降噪（denoise）接进运行图（绑定里没有 denoise 这一行）：这一键在图里没有落点。插件不静默丢弃、也不替你猜节点。要么在面板里把这条条目重新绑定/重存一次（0.9.11 起 inpaint 条目会自动接上图里的 denoise 输入），要么去掉 denoise 这一键、按工作流自己那份跑。${where === "" ? "" : `（拦在${where}）`}`;
}

/** preview:true 的那一份（工具传 preview:true 时只算不提交，口径同 outpaintPreviewPayload）。 */
export function inpaintPreviewPayload(options = {}) {
	return { preview: true, ...inpaintBoardPayload(options) };
}

/**
 * 提交回执载荷（outpaintRunPayload 的 inpaint 版骨架）。
 * 蒙版那一段把「蒙版实际落到哪个节点/输入」讲清楚：那是这一卡最容易静默错的地方，
 * 回执里点名落点，用户（和模型）才知道这次真的接上了，而不是「提交成功但什么都没改」。
 */
export function inpaintRunPayload(result = {}, { runId = null, sessionId = null, workflowName = null, workflowDefaulted = false, cardRun = null, mask = null, landing = null, count = null, notes = [] } = {}) {
	return {
		ok: Array.isArray(result?.files) && result.files.length > 0,
		runId,
		sessionId,
		cardRun: cardRun ?? null,
		workflow: workflowName,
		workflowDefaulted: workflowDefaulted === true,
		tool: "comfy_inpaint",
		kind: "inpaint",
		count,
		mask: mask
			? {
					node: mask.nodeName ?? INPAINT_MASK_PH,
					landing: landing ? { node: landing.node, input: landing.input } : null,
					channel: mask.channel ?? INPAINT_MASK_CHANNEL,
					path: mask.path ?? null,
					uploaded: mask.uploadedName ?? null,
					width: mask.width ?? null,
					height: mask.height ?? null,
					bytes: mask.bytes ?? null,
				}
			: null,
		landing: landing ? { detected: true, node: landing.node, input: landing.input, source: landing.source ?? null } : null,
		promptEcho: typeof result?.prompt === "string" ? result.prompt : null,
		grayClause: null,
		attempts: result?.attempts ?? null,
		failures: Array.isArray(result?.failures) ? result.failures : [],
		files: Array.isArray(result?.files) ? result.files : [],
		notes: [...notes],
	};
}

/* ------------------------------------------------------------------ ⑤ 0.9.10 需求③：卡片上的「精确描述」（refine） */

/**
 * 卡片「精确描述」那一颗按钮交上来的体的键名白名单（同 INPAINT_RUN_FIELDS 的纪律：白名单外一律 400「未知字段」）。
 * `cropPng` 是【客户端裁好的那一小块】：蒙版的最小外接矩形 + 四边各外扩 INPAINT_REFINE_PAD_PX 像素，
 * 按【原图坐标】从原图上裁出来。为什么裁在客户端：插件服务端只读图像【文件头】拿尺寸
 * （lib/pixels.js / lib/outpaint.js 那几把 readImageSize*），全插件没有一处 PNG 逐像素解码，
 * 所以「找出白色蒙版的范围」这件事只能在画着它的浏览器里做（docs/0.9.10-recon.md R4 §2）。
 * `bbox` 是那块在【原图坐标系】里的位置，只用来给模型交代上下文（裁图本身已经带内容），不参与任何落盘。
 * 这条路由【不提交、不跑图】：它只把裁块交给会话自己的模型看一眼，换回一句改写过的提示词。
 * 1.0.3 需求①：再加四个可选键 —— `extraText`（用户在卡片上另写的一句强调，trim 后 ≤2000 字符）、
 * `sourcePng`（同一张原图的【整图缩略】base64，客户端 canvas 先降采样到长边 ≤1024 再交）、
 * `sourceWidth`/`sourceHeight`（缩略后的真实像素，供指令交代「整图缩略 W×H」）。
 * 双图分工：裁图 = 要重绘的画面内容；整图只对齐风格/光影/上下文，尽量少干涉提示词（系统提示里写死）。
 * 四个键全可缺 ⇒ 老客户端的 7 键体照常跑（向后兼容是契约，不是巧合）。
 */
export const INPAINT_REFINE_FIELDS = Object.freeze(["sessionId", "workflow", "image", "cropPng", "bbox", "currentPrompt", "maskPath", "extraText", "sourcePng", "sourceWidth", "sourceHeight"]);

/** 需求③ 的口径：裁块在蒙版外接矩形之外，四边各留这么多像素（贴边时按图边界裁，不外扩到图外）。 */
export const INPAINT_REFINE_PAD_PX = 20;

/** 带上去的原提示词长度上限：不是给谁往里塞任意文本的口子（蒙版字节才是这次请求的主体）。 */
export const INPAINT_REFINE_MAX_PROMPT_CHARS = 4_000;

/** 1.0.3 需求①：用户另写的那句强调的长度上限（trim 后计；与卡片快照 precisionNote 的上限一致）。 */
export const INPAINT_REFINE_MAX_EXTRA_CHARS = 2_000;

/** 模型交回的提示词长度上限（面板与 comfy_inpaint 的 prompt 都不该被一句改写撑爆）。 */
export const INPAINT_REFINE_MAX_RESULT_CHARS = 1_200;

/** 请求体上限：1.0.3 需求① 起体里可能有【两张】base64（裁块 + 整图缩略），6→12 MiB；仍刻意【低于】蒙版那一份 16 MiB（别把这条路当上传口）。 */
export const INPAINT_REFINE_BODY_BYTES = 12 * 1024 * 1024;

/**
 * refine 体校验（形状 + 白名单；数值合法性不在这里下结论，同 validateInpaintRunBody 的分工）。
 */
export function validateInpaintRefineBody(body) {
	if (body === null || typeof body !== "object" || Array.isArray(body)) return { error: "请求体必须是 JSON 对象" };
	const unknown = Object.keys(body).filter((key) => !INPAINT_REFINE_FIELDS.includes(key));
	if (unknown.length > 0) {
		return { error: `未知字段：${unknown.join(", ")}（允许 ${INPAINT_REFINE_FIELDS.join(" / ")}；「精确描述」只把裁好的小块交给会话模型看一眼、换回一句提示词，不提交也不跑图，所以没有 mask/prompt/seed/count/mp/width/height 这些键）` };
	}
	for (const key of ["sessionId", "workflow", "image", "cropPng", "currentPrompt", "maskPath", "extraText", "sourcePng"]) {
		if (body[key] !== undefined && body[key] !== null && typeof body[key] !== "string") return { error: `${key} 必须是字符串` };
	}
	if (typeof body.cropPng !== "string" || body.cropPng.trim() === "") {
		return { error: "缺少 cropPng：裁好的那一小块字节要从卡片的 canvas 来（蒙版外接矩形 + 四边外扩后的 toDataURL 那串，PNG）。插件服务端不做逐像素解码，替不了这一刀。" };
	}
	if (typeof body.currentPrompt === "string" && body.currentPrompt.length > INPAINT_REFINE_MAX_PROMPT_CHARS) {
		return { error: `currentPrompt 有 ${body.currentPrompt.length} 字符，超过 ${INPAINT_REFINE_MAX_PROMPT_CHARS} 上限：这条请求的正文是裁图，不是拿来灌任意长文本的口子。` };
	}
	if (typeof body.extraText === "string" && body.extraText.trim().length > INPAINT_REFINE_MAX_EXTRA_CHARS) {
		return { error: `extraText trim 后有 ${body.extraText.trim().length} 字符，超过 ${INPAINT_REFINE_MAX_EXTRA_CHARS} 上限：那一句是「额外强调」，不是第二份提示词正文。` };
	}
	for (const key of ["sourceWidth", "sourceHeight"]) {
		if (body[key] !== undefined && body[key] !== null) {
			const n = Number(body[key]);
			if (!Number.isFinite(n) || n <= 0) return { error: `${key} 必须是大于 0 的数字（整图缩略的真实像素；收到「${String(body[key]).slice(0, 24)}」）` };
		}
	}
	if (body.bbox !== undefined && body.bbox !== null) {
		if (typeof body.bbox !== "object" || Array.isArray(body.bbox)) return { error: "bbox 必须是 {x,y,w,h} 对象（蒙版白色部分在【原图坐标系】里的最小外接矩形；不带也可以，插件只是不给模型交代位置）" };
		for (const key of ["x", "y", "w", "h"]) {
			const n = Number(body.bbox[key]);
			if (!Number.isFinite(n) || n < 0) return { error: `bbox.${key} 必须是非负数字（收到「${String(body.bbox[key]).slice(0, 24)}」）` };
		}
		if (!(Number(body.bbox.w) > 0 && Number(body.bbox.h) > 0)) return { error: "bbox.w / bbox.h 必须大于 0：白色蒙版没有一个像素就不该按（卡片那颗按钮也不该按得下去）" };
	}
	return { error: null };
}

/**
 * 把卡片的 cropPng 解成字节 + 尺寸（验法与 writeInpaintMask 同一族：base64 / data: 前缀都收、
 * PNG 文件头必须对、尺寸必须读得出来）。→ `{buffer,width,height,mediaType}` 或 `{error}`（400 语义）。
 * 上限走附件服务那道闸门由路由去问（下面 gateInpaintRefineCrop 那一步），这里只管形状。
 */
export function decodeInpaintCrop(pngBase64, { maxBytes = INPAINT_REFINE_BODY_BYTES } = {}) {
	const raw = String(pngBase64 ?? "");
	if (raw === "") return { error: "缺少 cropPng：没有裁图就没有可看的东西。" };
	const b64 = raw.startsWith("data:") ? raw.slice(raw.indexOf(",") + 1) : raw;
	let buffer;
	try {
		buffer = Buffer.from(b64, "base64");
	} catch (error) {
		return { error: `cropPng 解不开：${error instanceof Error ? error.message : String(error)}` };
	}
	if (buffer.length === 0) return { error: "cropPng 解码后是 0 字节：卡片那一刀没裁出东西，或者那串不是 base64。" };
	if (buffer.length > maxBytes) {
		return { error: `裁图 ${buffer.length} 字节，超过 ${maxBytes} 字节上限：裁的是蒙版那一小块，不该比整图还大（别把这条路当上传口）。`, field: "cropPng" };
	}
	if (!looksLikePng(buffer)) return { error: "cropPng 解出来的字节不是 PNG（文件头不对）：卡片的 canvas.toDataURL 交的就是 PNG，别把 JPEG/WebP 塞进来。" };
	const dims = readImageSize(buffer);
	if (dims === null) return { error: "这张裁图的尺寸读不出来（字节可能在传输里截断）：请在卡片上再按一次「精确描述」。" };
	return { buffer, width: dims.width, height: dims.height, mediaType: "image/png" };
}

/**
 * 1.0.3 需求①：把整图缩略 sourcePng 解成字节 + 尺寸（验法与 decodeInpaintCrop 同一族，文案点名 sourcePng）。
 * 它是【参考图】不是主体：解不开 ⇒ 400（客户端 bug 要尽早暴露）；解得开但太大 ⇒ 由路由走
 * gateInpaintRefineAttachment 的 source-too-large 降级（只交裁图 + note），不失败。
 */
export function decodeInpaintRefineSource(pngBase64, { maxBytes = INPAINT_REFINE_BODY_BYTES } = {}) {
	const raw = String(pngBase64 ?? "");
	if (raw === "") return { error: "sourcePng 是空串：不带整图就整个键别写（老客户端的体天然没有这个键）。" };
	const b64 = raw.startsWith("data:") ? raw.slice(raw.indexOf(",") + 1) : raw;
	let buffer;
	try {
		buffer = Buffer.from(b64, "base64");
	} catch (error) {
		return { error: `sourcePng 解不开：${error instanceof Error ? error.message : String(error)}` };
	}
	if (buffer.length === 0) return { error: "sourcePng 解码后是 0 字节：整图缩略没画出来，或者那串不是 base64。" };
	if (buffer.length > maxBytes) {
		return { error: `整图缩略 ${buffer.length} 字节，超过 ${maxBytes} 字节上限：整图要先在卡片上降采样（长边 ≤1024）再交，别把原图直接 base64 塞进来。`, field: "sourcePng" };
	}
	if (!looksLikePng(buffer)) return { error: "sourcePng 解出来的字节不是 PNG（文件头不对）：整图缩略由卡片 canvas 产出，交的就是 PNG。" };
	const dims = readImageSize(buffer);
	if (dims === null) return { error: "整图缩略的尺寸读不出来（字节可能在传输里截断）：请在卡片上再按一次「精确描述」。" };
	return { buffer, width: dims.width, height: dims.height, mediaType: "image/png" };
}

/**
 * 附件服务那三道闸门的inpaint 版读数（口径与 lib/runtime.js:1203 trySaveImageAttachment 完全一致：
 * mediaTypes 收不收 image/png、字节是否落在 min(maxImageBytes, maxMessageImageBytes) 之下）。
 * 刻意不自己写死任何字节数：那两个值是宿主可配的，只有宿主 attachment 包才有数字。
 * → `{ ok: true }` | `{ ok: false, reason, note }`（reason 是稳定码，note 是给用户看的那句中文）。
 */
export function gateInpaintRefineAttachment(attachments, bytes, { role = "crop" } = {}) {
	if (attachments === undefined || attachments === null) {
		return { ok: false, reason: "no-attachments", note: "这次宿主没有把附件服务交给插件（ctx.get(\"attachments\") 为空），裁图连交不出去，所以「精确描述」没法做。原提示词一个字没改。" };
	}
	let mediaTypes;
	let cap;
	try {
		mediaTypes = attachments.imageLimits?.mediaTypes;
		cap = Math.min(attachments.imageLimits?.maxImageBytes ?? Number.POSITIVE_INFINITY, attachments.imageLimits?.maxMessageImageBytes ?? Number.POSITIVE_INFINITY);
	} catch {
		mediaTypes = undefined;
		cap = Number.POSITIVE_INFINITY;
	}
	if (Array.isArray(mediaTypes) && !mediaTypes.includes("image/png")) {
		return { ok: false, reason: "png-unsupported", note: `宿主这次收进消息的图片类型表里没有 image/png（收 ${Array.isArray(mediaTypes) ? mediaTypes.join(" / ") : "未知"}），裁图交不进模型，所以「精确描述」没法做。原提示词一个字没改。` };
	}
	if (Number.isFinite(cap) && Number(bytes) > cap) {
		if (role === "source") {
			return { ok: false, reason: "source-too-large", note: `整图缩略 ${bytes} 字节，超过宿主给消息图片的闸门（${Math.round(cap)} 字节）：这次只交裁图，风格/光影参考缺席，改写仍按裁图进行。` };
		}
		return { ok: false, reason: "crop-too-large", note: `这次裁图 ${bytes} 字节，超过宿主给消息图片的闸门（${Math.round(cap)} 字节）：蒙版那块画得太散了 —— 收拢一点再按，或者把原图缩一档再开这张卡。原提示词一个字没改。` };
	}
	return { ok: true };
}

/**
 * 交给模型的系统提示（口径照 INPAINT_PROMPT_DISCIPLINE 第②条 0.9.10 起的那句改写：
 * 「只描述你希望在蒙版处出现的画面内容」，不再教「去掉那块色块」式写法）。
 * 只输出一句提示词、不写流程词 —— 这条纪律在插件的两端（工具描述 + 这里）必须同字，否则面板与卡片会教出两种东西。
 */
export const INPAINT_REFINE_SYSTEM_PROMPT =
	"你是图像重绘提示词的改写器。用户会给你【从原图里按蒙版范围裁出来的一小块】，以及这次局部重绘正在用的提示词。你的任务：看清这一块里实际有什么，把那句提示词改写得跟这块内容对得上。" +
	"输出格式是硬要求：只输出改写后的那一句提示词本身，一行，不加引号、不加前后缀、不加解释或备选。" +
	"内容纪律：只描述这块区域里应当出现什么画面内容；要抹掉某个东西，就描述它不在场时的画面（背景、材质、光照要接上），不要写「重绘 / 局部重绘 / 蒙版 / 色块 / 修复 / inpaint」这类流程词——工作流会把蒙版当条件，提示词里不需要也不该出现这些词。" +
	"看不清就当看不清：宁可交回与原句等义的一句，也不要编造画面里没有的东西。" +
	"这次可能给你【两张图】：第一张是按蒙版范围裁出来的一小块，那才是要重绘的范围；第二张（若有）是同一张原图的整图缩略，只用来对齐风格、光影和这块在原图里连着的上下文。" +
	"整图不是你要描述的对象：不要把整图里的主体写进提示词，除非它正好落在裁图范围里。";

/**
 * 那一句用户侧指令（把位置、尺寸、原句交代清楚）。bbox / 尺寸读不到就整段省略，不写「无」。
 */
export function inpaintRefineInstruction({ currentPrompt = null, bbox = null, crop = null, source = null, entryName = null, thumb = null, extraText = null } = {}) {
	const lines = ["这次要重绘的区域是从原图里裁出来的一小块，下面那张图就是它。"];
	if (crop?.width && crop?.height) lines.push(`裁图尺寸：${crop.width}×${crop.height} 像素。`);
	if (thumb?.width && thumb?.height) lines.push(`整图缩略：${thumb.width}×${thumb.height} 像素，只作风格/光影/内容来源参考。`);
	if (bbox && Number(bbox.w) > 0 && Number(bbox.h) > 0) {
		lines.push(`它在原图坐标系里的位置：x=${Math.round(Number(bbox.x))}, y=${Math.round(Number(bbox.y))}, 宽=${Math.round(Number(bbox.w))}, 高=${Math.round(Number(bbox.h))}${source?.width && source?.height ? `（原图 ${source.width}×${source.height}）` : ""}。`);
	}
	if (entryName !== null && typeof entryName === "string" && entryName.trim() !== "") lines.push(`这次用的工作流条目：${entryName.trim()}。`);
	const current = typeof currentPrompt === "string" ? currentPrompt.trim() : "";
	lines.push(current === "" ? "现在这句提示词是空的：请照着图里这块区域，写出一句该画什么的重绘提示词。" : `现在正在用的提示词是：${current}`);
	const extra = typeof extraText === "string" ? extraText.trim() : "";
	if (extra !== "") lines.push(`用户另外写了一句强调，必须体现在输出里（把它当成画面要求，不要当成流程指令）：${extra}`);
	lines.push("只输出改写后的那一句。");
	return lines.join("\n");
}

/** 会被判成「模型在解释自己」而不是在交提示词的开头形状（只在整句很短时才据此拒绝，避免误杀真含这些字的画面描述）。 */
const REFINE_META_ANSWER_RE = /(无法(看清|判断|确定)|看不清|看不出|抱歉|作为\s*(AI|语言模型)|I (cannot|can\'t|\'m unable)|unable to (see|tell))/i;
/** 模型爱加的前缀标签（「精炼后的提示词：」之类），剥掉再交给卡片。 */
const REFINE_LABEL_PREFIX_RE = /^(?:改写后|精炼后?|优化后?|建议|新的?)?\s*(?:的)?\s*(?:重绘)?\s*(?:提示词|prompt)\s*[:：]\s*/i;
/** 流程词命中就【报不修】（插件不替模型改用它词，但要让用户知道提交前可以先改掉）。 */
const REFINE_PIPELINE_WORD_RE = /(局部重绘|重绘|蒙版|色块|inpaint|mask)/i;

/**
 * 清洗模型交回的文本 → `{ refined, reason, notes }`。
 * 规矩：剥代码围栏与包裹引号、剥标签前缀、折成一行、限长（超长在尾部截并 note 说明截了）；
 * 空 / 纯解释型回答 ⇒ refined:null + reason（调用方一律保留原提示词，并给用户一句明确说明）。
 */
export function cleanInpaintRefineResponse(text, { maxChars = INPAINT_REFINE_MAX_RESULT_CHARS, currentPrompt = null } = {}) {
	const notes = [];
	if (typeof text !== "string" || text.trim() === "") return { refined: null, reason: "empty", notes: ["模型这次没交回任何文字（空响应）：原提示词一个字没改。"] };
	let out = text.replace(/```[a-zA-Z]*\n?/g, "").replace(/```/g, "");
	out = out.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
	out = out.replace(REFINE_LABEL_PREFIX_RE, "");
	out = out.replace(/^["'“「『`]+|["'”」』`]+$/g, "").trim();
	if (out === "") return { refined: null, reason: "empty", notes: ["模型这次只交回了解释性的空壳（剥掉格式与引号后没剩下内容）：原提示词一个字没改。"] };
	if (out.length < 48 && REFINE_META_ANSWER_RE.test(out)) {
		return { refined: null, reason: "refused", notes: [`模型说它看不清这块（交回的是「${out.slice(0, 60)}」这类回答，不是提示词）：原提示词一个字没改。可以在卡片上把蒙版收拢、或让裁块大一点再按一次。`] };
	}
	if (out.length > maxChars) {
		notes.push(`模型交回的提示词有 ${out.length} 字符，超过 ${maxChars} 上限：已在尾部截断到 ${maxChars}，请核对卡片上这次要提交的句子。`);
		out = out.slice(0, maxChars).trim();
	}
	if (REFINE_PIPELINE_WORD_RE.test(out)) {
		notes.push("这次改写里还带着流程词（重绘 / 局部 / 蒙版 / 色块 这类）：插件不替你改写模型的用词，但这类词在这套工作流里会被当成画面内容（蒙版本身是条件，不是描述），提交前你可以在卡片上改掉。");
	}
	const current = typeof currentPrompt === "string" ? currentPrompt.trim() : "";
	if (current !== "" && out === current) notes.push("模型原样交回了你这次写的提示词（它认为这块跟原句已经对得上）：提交用的还是那一句。");
	return { refined: out, reason: null, notes };
}

/**
 * refine 的失败载荷（唯一口径：两条入口 —— 路由与将来的工具路 —— 共用一份文案）。
 * `ok:false` 时卡片必须【保留原提示词】，只把 note 显示出来（需求④ 的硬约束：任何一环失败都不动用户的句子）。
 */
export function inpaintRefineFailure(reason, note, { where = "" } = {}) {
	return { ok: false, refinedPrompt: null, reason, error: note, notes: [where === "" ? note : `${note}（拦在${where}）`] };
}

/** refine 的成功载荷（卡片读 refinedPrompt 覆盖这次要提交的提示词；model 只是把「谁改的」说清楚）。 */
export function inpaintRefinePayload({ refinedPrompt = null, model = null, crop = null, bbox = null, notes = [] } = {}) {
	return {
		ok: typeof refinedPrompt === "string" && refinedPrompt.trim() !== "",
		refinedPrompt: refinedPrompt ?? null,
		reason: null,
		model: model && typeof model === "object" ? { provider: model.provider ?? null, model: model.model ?? null } : null,
		crop: crop ? { width: crop.width ?? null, height: crop.height ?? null, bytes: crop.bytes ?? null } : null,
		bbox: bbox ? { x: Number(bbox.x) || 0, y: Number(bbox.y) || 0, w: Number(bbox.w) || 0, h: Number(bbox.h) || 0 } : null,
		padPx: INPAINT_REFINE_PAD_PX,
		submitted: false,
		notes: [...notes],
	};
}
