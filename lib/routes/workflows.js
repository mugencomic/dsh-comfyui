import { join } from "node:path";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { MAX_GRAPH_BODY_BYTES, ROUTE_BASE, guardedRegister, readJsonBody, sendError, sendJson } from "../http.js";
import {
	MAX_SKILL_BODY_BYTES,
	MAX_SKILL_FILE_BYTES,
	NAME_RE,
	ORDER_STEP,
	PARAM_OPTIONS,
	UPSCALE_MAX,
	UPSCALE_MIN,
	WORKFLOW_KINDS,
	WorkflowValidationError,
	autoBind,
	checkBindings,
	chainMetaMatchesGraph,
	detectRewriteChain,
	extractPlaceholders,
	findCandidates,
	inpaintChainMetaMatchesGraph,
	isApiGraph,
	isUtf8PlainText,
	multiImageEntryFields,
	normalizeSkillText,
	opaqueNodesOf,
	orderEntries,
	sanitizeChainMeta,
	sanitizeInpaintChainMeta,
	sanitizeInpaintMaskMeta,
	rewriteBypassEntryFields,
	rewriteSavePaths,
	withRequiredEditSizeBindings,
} from "../workflows.js";
import { detectTwoPass, twoPassBadges } from "../twopass.js";
import { detectFamily } from "../families.js";
import { deriveSlots } from "../slots.js";
/* 0.9.6 需求①（docs/0.9.6-recon.md §2）：把「没有外补链的普通编辑图」增链成可用的扩图条目。
   链的算法在 lib/outpaint.js（detectOutpaintKit 的同一模块，档位判定、注入、撤销、真机读数都在那儿），
   这条文件只做路由该做的事：什么时候去问 /object_info、怎么落盘、怎么回答。
   outpaint.js 已经 import workflows.js，所以这里 import outpaint.js 不成环（反过来才成）。 */
import {
	OUTPAINT_CHAIN_BOARD_CLASSES,
	analyzeOutpaintChain,
	chainStampCoherent,
	chainStampShape,
	materializeOutpaintChain,
	outpaintKitSummary,
	probeChainBoards,
	undoOutpaintChain,
} from "../outpaint.js";
/* 0.9.6 需求②（docs/0.9.6-recon.md §3.5）：局部重绘的「蒙版入口」也在保存期固化。
   注入 / 撤销 / 落点识别都在 lib/inpaint.js；这里只管什么时候写盘、怎么回答。
   与扩图不同，这里【不联网】：LoadImageMask 是 ComfyUI 核心节点（channel=red 的输入表在规范里写死），
   不像外补画板那样要先问本机有没有那一档。 */
import { INPAINT_MASK_CHANNEL, INPAINT_MASK_META_KEY, INPAINT_MASK_NODE_ID, detectMaskLanding, inpaintLandingReport, materializeInpaintMaskSource, withInpaintDenoiseBinding, withMaskColorBinding } from "../inpaint.js";
import { devChannelReadOnlyMessage, isDevChannelEntry } from "../dev-channel.js";
/* 1.0.2 R1/R2（docs/1.0.2-chain-replacement-design.md §3）：两套 Qwen 局部重绘「蒙版处理链」
   （Goohai / Layerstyle）的检测、成对替换（放大链 + 回补链必须成对换，§1.1）、绑定按 ph 重映射、
   链标签去旧加新、节点类可用性判定全在 lib/inpaint-chain.js（纯函数、不联网）。这条文件只做路由
   该做的事：什么时候去问 /object_info、结果往哪儿落盘（store 条目 vs 开发通道覆盖记录）、怎么回答。
   与 0.9.6 增链的口径差别是刻意的：那边缺画板 ⇒ 保存 400（不注入根本跑不动），这边缺节点 ⇒【不换】——
   用户存的是自己的图，换链只是顺手纠正，不能把一次本来可用的保存变成拒绝（§3.3）。 */
import {
	INPAINT_CHAIN_TAGS,
	INPAINT_CHAIN_VARIANTS,
	applyChainTags,
	chainMetaVariantMatchesGraph,
	chainStampFor,
	detectChainVariant,
	kitMissingText,
	missingKitSentence,
	outpaintClashSentence,
	probeInpaintChainKits,
	probeUnreachableSentence,
	swapInpaintChain,
	unrecognizedChainSentence,
	/* 1.0.3 需求③: 节点可用性检测的项目归类与安装指令（纯函数）。待①: 离线纯识别（不发网络）。 */
	identifyChainOffline,
	isLocalComfyHost,
	nodeCheckInstructionText,
	nodeKitProjectReport,
} from "../inpaint-chain.js";

/* 0.9.6 需求①: 能增链的条目 kind。语音（tts）没有图，视频（video）的图里没有「主图 → 消费节点」
   那条可换的边（它的输入是帧序列/参考视频），所以这两类直接拒 —— 与其接一个没接线的孤儿画板，
   不如把原因写清楚（纪律：不静默、也不假装成功）。 */
const CHAIN_SOURCE_KINDS = new Set(["image", "edit", "outpaint"]);
/* SPEC per-workflow megapixel / 重抽数 (0.6.0 需求⑦): the validator and the resolver both come
   from lib/settings.js — the panel row, comfy_inspect, the catalogue and the run time therefore
   answer a settings question with ONE rule set. SettingsValidationError is a route-level 400, just
   like WorkflowValidationError (an out-of-range number is refused, never quietly clamped). */
import { DEFAULT_PRESET_BASE, PRESET_BASE_ENV, SettingsValidationError, effectiveEntrySettings, sanitizePresetBase } from "../settings.js";

/* Workflow-tab routes: GET /comfyui/workflows, /analyze, /save, /delete, /graph,
   plus the tags/order/rename/skill routes of SPEC-workflow-tags.md (§2, §2a, §4). */

/**
 * SPEC-video-twopass.md §6: the panel badges an entry from its own graph — the same rule the
 * runtime applies (`detectTwoPass`), so a badge and the actual run can never disagree. Badges
 * come from t16's `twoPassBadges` (["二采"] / ["二采","latent保存"]). Defensive: an entry whose
 * graph cannot be read just reports the negative pair instead of breaking the list.
 */
export function twoPassEntryFields(graph) {
	try {
		const info = detectTwoPass(graph);
		return { twoPass: info.twoPass === true, latentReserve: info.latentReserve === true, badges: twoPassBadges(info) };
	} catch {
		return { twoPass: false, latentReserve: false, badges: [] };
	}
}

/**
 * F-04 (t10 repair): /workflows/save used to store `defaults` verbatim, so an out-of-range
 * `defaults.upscale` (the panel's own number input used to accept a hand-typed 99 or 0) landed in
 * the store and only blew up at run time — lib/workflows.js:618 throws
 * `upscale must be a number 1–4 (got …)` AFTER a generation was already wasted. Reject it at the
 * door with the same yardstick the run time uses (UPSCALE_MIN / UPSCALE_MAX from lib/workflows.js:88-89,
 * the same pair PARAM_OPTIONS.upscale publishes), naming the key and the range in the 400 body.
 * Number() coercion mirrors lib/workflows.js:617 so the door and the run time can never disagree
 * about what counts as a number.
 * Other defaults keys (steps / cfg / duration …) are deliberately NOT policed here: their legal
 * domain belongs to the specific node, and the plugin's opt-in step limits are a separate
 * tool-boundary concern (tests/verify-rebuilt-a-limits.mjs §10 pins that they do not touch defaults).
 */
const DEFAULTS_RANGE_KEYS = { upscale: [UPSCALE_MIN, UPSCALE_MAX] };

export function assertStorableDefaults(defaults) {
	if (defaults === undefined || defaults === null) return;
	if (typeof defaults !== "object" || Array.isArray(defaults)) throw new WorkflowValidationError('defaults must be a JSON object like {"steps": 25}');
	for (const [key, [min, max]] of Object.entries(DEFAULTS_RANGE_KEYS)) {
		const value = defaults[key];
		if (value === undefined) continue;
		const number = Number(value);
		if (!Number.isFinite(number) || number < min || number > max) {
			throw new WorkflowValidationError(`defaults.${key} must be a number ${min}–${max} (got ${JSON.stringify(value)})`);
		}
	}
}

/** The public row shape carries only the two persisted multi-image keys. `multiImageGeneric` is an
 * inspect-internal hint (it only chooses the wording of the note) and must never leak into a JSON
 * response: callers branch on documented fields, not on a transient implementation detail. */
function multiImagePublicFields(graph, kind) {
	const fields = multiImageEntryFields(graph, kind);
	return fields.multiImageInput === true ? { multiImageInput: true, imageSlotMax: fields.imageSlotMax } : {};
}

/* ---------------------------------------------------------------- 0.9.6 需求①：扩图增链（保存期固化）
   契约要点（captain 裁定 2 + recon §2）：
   · 增链发生在**写盘之前**：存进 store 的图就是插件能直接跑的图，运行期不再改图（RUN_ATTEMPT_STEPS 不变）。
   · 画板档位必须由真机 /object_info 说话（纪律：插件不凭印象注入节点类）。两档都不可用而且拿到了
     **确定答案**（这台 ComfyUI 报告它没有这些类）⇒ 400 中文拒绝；读数拿不到（ComfyUI 没开 / 超时 /
     没配地址）⇒ 不注入、按 0.9.5 的老路存下来，并在回执里点名为什么没增链（不静默）。
   · 已经有画板的图（用户自带外补链，或已经增过链）⇒ alreadyChained:true，一个字节都不改。
   · 面板明确说「这次别增链」（body.chainOutpaint === false）⇒ 不查、不改、不拒绝。 */

/** 这条路由所在那份 profile 的 ComfyUI 地址（settings 可能为 null：三参调用的老调用方）。 */
function chainBaseUrl(config, settings) {
	const raw = settings && typeof settings.resolveBaseUrl === "function" ? settings.resolveBaseUrl(config?.baseUrl) : config?.baseUrl;
	return typeof raw === "string" ? raw.trim() : "";
}

/** never throws：拿到的是 {ok, options, errors}（options 里出现过的类是确定答案）。 */
async function chainBoardReadout(config, settings) {
	const base = chainBaseUrl(config, settings);
	if (base === "") {
		return { ok: false, options: null, definitive: false, reason: "没有配置 ComfyUI 地址：插件不能凭印象注入画板节点类" };
	}
	const probe = await probeChainBoards(base);
	if (probe.ok !== true) return { ok: false, options: null, definitive: false, reason: probe.errors.join("；") || "读不到 ComfyUI /object_info" };
	return { ok: true, options: probe.options, definitive: true, reason: null };
}

/** analyze 的图上新增两个键（只读、不联网）。档位是否可用要 /object_info，那一步在保存/增链时。 */
function chainPreviewFor(graph) {
	const plan = analyzeOutpaintChain(graph);
	return {
		alreadyChained: plan.alreadyChained === true,
		chainable: plan.chainable === true && plan.problems.length === 0,
		level: plan.level,
		boardNode: plan.boardNode,
		edge: plan.edge
			? { node: plan.edge.node, input: plan.edge.input, from: `${plan.edge.src}.${plan.edge.slot}`, consumerClass: plan.edge.consumerClass }
			: null,
		carrier: plan.carrier ? plan.carrier.case : null,
		problems: plan.problems,
		notes: plan.notes,
	};
}

/** 回执里的画板行：id/class/level 三个键，不管来源是勘探（boardNode）还是注入（materialize 的
 *  {node,class,level}）。面板只需要一种形状，别让它去兼容两种拼法。 */
function chainBoardOut(board) {
	if (!board) return null;
	const id = board.id ?? board.node ?? null;
	if (id === null || id === undefined) return null;
	return { id: String(id), class: board.class ?? null, level: board.level ?? null };
}

/* ---- 增链与绑定的口径（F1 / F2 / F5，0.9.6 修复轮 2 · t4 审查）----------------------------------
   面板的 bindings 是按「增链前」的 analyze 算出来的。增链把一条边换掉、并把某些**字面 widget 改成连线**
   （尺寸载体情形 b 的 width/height 最典型），那些落点在增链后就成了连线 ⇒ checkBindings 会报
   `input "width" of node "21" is wired to another node`。那是插件自己造成的失效：拿它去 400 用户，等于
   把插件的副作用算成用户的错；让它落进 index.json，更是留下一条永远填不进值的绑定。所以先按增链元数据的
   改线记录把这些绑定摘掉（画布尺寸改由画板 / 扩图表单决定），摘掉的名单写进 notes 说清；剩下的绑定才交给
   checkBindings —— 那一份才是「用户自己写错」的违规，照旧 400。保存路与卡片 add 路共用这同一个 helper，
   两边都把修正后的 bindings **落盘**，不是只校验（captain 裁定 1）。 */
function chainBindingReconcile(chainedGraph, chain, bindings) {
	const list = Array.isArray(bindings) ? bindings.filter((binding) => binding !== null && typeof binding === "object") : [];
	const edges = chain && Array.isArray(chain.edges) ? chain.edges : [];
	if (edges.length === 0 || list.length === 0) return { bindings: list, dropped: [] };
	const landings = new Set();
	for (const edge of edges) {
		if (edge === null || typeof edge !== "object") continue;
		if (typeof edge.node !== "string" || typeof edge.input !== "string" || edge.input === "") continue;
		// 只有「这条输入在增链后的图上确实是连线」才会让占位符写不进去；没被改动的落点不参与。
		if (!Array.isArray(chainedGraph?.[edge.node]?.inputs?.[edge.input])) continue;
		landings.add(`${edge.node}\u0000${edge.input}`);
	}
	if (landings.size === 0) return { bindings: list, dropped: [] };
	const dropped = [];
	const kept = [];
	for (const binding of list) {
		const node = typeof binding.node === "string" ? binding.node : "";
		const input = typeof binding.input === "string" ? binding.input : "";
		if (landings.has(`${node}\u0000${input}`)) dropped.push(binding);
		else kept.push(binding);
	}
	return { bindings: kept, dropped };
}

/** 摘掉的旋钮怎么在回执里说清：点名 ph 与落点、为什么摘、以及画布尺寸现在归谁。返回可直接 push 的数组。 */
function chainBindingDropNotes(dropped, boardClass) {
	if (!Array.isArray(dropped) || dropped.length === 0) return [];
	const names = dropped.map((binding) => `ph "${binding?.ph ?? "?"}"（→ #${binding?.node}.${binding?.input}）`).join(" / ");
	return [
		`增链把 ${names} 指向的控件改成了连线：连线的输入写不进占位符，这几条绑定已从条目里摘掉 —— 这是插件增链的副作用，不是你的绑定写错`,
		`画布尺寸现在由注入的${boardClass ? ` ${boardClass}` : "外补画板"}决定：原字面宽高已记进增链元数据，撤销会原样写回。要控画布请用扩图表单的外补四边 / 最大长边，或在 bindings 里绑 canvas_width / canvas_height`,
	];
}

/**
 * F5（recon §2.6 场景 G）：撤销要把 kind 还回「增链之前那张图跑得动的分类」。上传到扩图分类的普通编辑图
 * 记 edit；已存条目沿用它当前的分类（image / edit）。**绝不**记 outpaint：撤销会把画板删掉，留在扩图分类
 * 的图提交期会被 kitMissingError 拒掉，那等于把用户锁进一个跑不动的分类。保存路与卡片路同一个口径。
 */
function chainSourceKind(prevKind) {
	return typeof prevKind === "string" && prevKind !== "" && prevKind !== "outpaint" ? prevKind : "edit";
}

/**
 * T8 F2（修复轮 2）：注入蒙版入口时，stamp 里那份 binding（`#dsh_inpaint_mask.image → mask_name`）必须真的
 * 并进条目绑定，否则它只是一个「没人读的字段」：运行期 `{{mask_name}}` 没人填，leftover 检查会把这次提交
 * 拦下（lib/runtime.js 的 leftover-check），用户看到的是「占位符没填」而不是「插件注入过」。
 * 去重口径与 checkBindings 一致：同一个 node+input 已有就别加第二遍（客户端 analyze 过就会自带那条）。
 */
function mergeMaskBinding(bindings, binding) {
	const list = Array.isArray(bindings) ? bindings : [];
	if (binding === null || typeof binding !== "object") return { list, added: false };
	const node = typeof binding.node === "string" ? binding.node : "";
	const input = typeof binding.input === "string" ? binding.input : "";
	const ph = typeof binding.ph === "string" ? binding.ph : "";
	if (node === "" || input === "" || ph === "") return { list, added: false };
	if (list.some((row) => row !== null && typeof row === "object" && String(row.node) === node && String(row.input) === input)) return { list, added: false };
	return { list: [...list, { node, input, ph }], added: true };
}

/**
 * 0.9.6 需求②（recon §3.5）：局部重绘的「蒙版入口」也在保存期固化，与增链同一个时机（存下来的就是
 * 插件跑得动的图，运行期不再第二次改图）。返回 {graph, mask, result}：
 *   · bindings = 这份【要落盘】的绑定：注入成功时把 stamp.binding 去重并进去（T8 F2），别的分支原样交回。
 *   · mask 三态与 outpaintChain 完全同一套 —— undefined = 不动条目里已存的元数据键；null = 删键；
 *     对象 = 写这份新 stamp（stamp 只由插件自己算出来，客户端交进来的 inpaintMask 一概不信，
 *     否则等于让用户自己声明「插件注入过」）。
 *   · result = null（这条 kind 与局部重绘无关 ⇒ 响应里一个键都不加，0.9.5 形状逐字节不变）
 *     或 {applied, alreadyLanded, landing, notes, problems}。
 * 认不出落点【不在保存期拒】：那张图照样存（0.9.5 之前就是这个行为），但 run 与预览会点名
 * 「没有蒙版落点」，提交期 422 —— 静默跑一条其实不重绘的图才是需求②最贵的错（LoadImage 读 MASK
 * 读的是 1-alpha，没有 alpha 干脆退成 64×64 全 0，见 ComfyUI nodes.py:1772 / :1795-1799）。
 */
function inpaintOnSave(parsed, graph, prevMeta) {
	if (parsed.kind !== "inpaint") return { graph, mask: null, result: null, bindings: parsed.bindings };
	const prevStamp = sanitizeInpaintMaskMeta(prevMeta?.[INPAINT_MASK_META_KEY] ?? null);
	if (parsed.inpaintMask === false) {
		return { graph, mask: undefined, bindings: parsed.bindings, result: { applied: false, alreadyLanded: false, landing: { detected: false, node: null, input: null, channel: null, source: "none" }, notes: ["面板这次传了 inpaintMask:false：插件不注入蒙版入口，图按原样存（这张图要自己接好蒙版源、并在 bindings 里把 ph=mask_name 绑上，否则提交会被拒）"], problems: [] } };
	}
	const bindings = Array.isArray(parsed.bindings) ? parsed.bindings : [];
	const made = materializeInpaintMaskSource(graph, { bindings });
	const landing = made.landing ?? detectMaskLanding(graph, bindings);
	const result = {
		applied: made.changed === true,
		alreadyLanded: made.alreadyLanded === true,
		landing: { detected: landing.detected === true, node: landing.node ?? null, input: landing.input ?? null, channel: landing.channel ?? INPAINT_MASK_CHANNEL, source: landing.source ?? "none" },
		notes: [...made.notes],
		problems: [...made.problems],
	};
	if (made.changed === true) {
		/* T8 F2：stamp.binding 不是装饰 —— 把它并进落盘的 bindings，蒙版旋钮（{{mask_name}}）才真有人填。
		   并进之后仍然要过一遍 checkBindings（下面 maskViolations 那次会用这份），别把失效绑定写进 index.json。 */
		const knob = made.binding ?? made.stamp?.binding ?? null;
		const merged = mergeMaskBinding(bindings, knob);
		if (merged.added === true) {
			result.notes.push(`蒙版旋钮已经并进这条目的 bindings：#${knob.node}.${knob.input} → {{${knob.ph}}}（这份绑定来自插件注入的 ${knob.node === INPAINT_MASK_NODE_ID ? "那枚蒙版节点" : "蒙版入口"}，不并进去运行期就没人填 {{${knob.ph}}}，提交会在 leftover 检查那一步被拦下）。如果你先跑过一次 analyze，autoBind 的 R19 也会给出同一条，插件不会加第二遍。`);
		}
		return { graph: made.graph, mask: made.stamp, result, bindings: merged.list };
	}
	if (made.alreadyLanded === true) {
		/* 图上已经有插件注入的那枚 LoadImageMask ⇒ 边已经换过，图与元数据都不动（幂等）。
		   元数据丢了但节点还在（用户在编辑器里没删节点、只是条目被重存）：也不重算 stamp —— 按元数据删节点
		   的权力只属于「插件确实写过那一份」的时候。 */
		if (prevStamp !== null && graph[prevStamp.maskNodeId] !== undefined) return { graph, mask: undefined, bindings: parsed.bindings, result };
		if (prevStamp !== null) result.notes.push("条目里留着一份插件注入的蒙版入口元数据，可图上那个节点已经不在了（被删掉或改过名）：这次保存把那份元数据删掉，插件不照着它去动图。");
		return { graph, mask: prevStamp === null ? undefined : null, bindings: parsed.bindings, result };
	}
	/* 落点来自用户自己的绑定（source==="binding" 且没有注入节点）⇒ 插件没注入任何东西，
	   把可能过期的旧 stamp 删掉；实在没有落点也是同一个口径（这张图此后靠编辑器自己接）。 */
	if (landing.source === "none") result.notes.push("这次没有注入蒙版入口：这张图里没有插件认得出的蒙版落点（既没有 ph=mask_name 的绑定，也没有由 LoadImage 的 MASK 出口或 LoadImageMask 的原图出口喂着的蒙版输入）。条目照样存下了，但局部重绘提交会被拒（422）—— 插件不会替你猜一条边接上。");
	return { graph, mask: prevStamp === null ? undefined : null, bindings: parsed.bindings, result };
}

/**
 * 保存路径上的增链决策。返回 {graph, chain, result}：chain 交给 store（null = 不写这条键），
 * result 是回执里的 outpaintChainResult（applied / alreadyChained / notes / problems）。
 * 拒绝对外统一走 WorkflowValidationError ⇒ 路由那层的 400 分支，跟坏 defaults 同一个出口。
 */
async function chainOnSave(config, settings, parsed, graph, prevKind) {
	const result = { applied: false, alreadyChained: false, board: null, carrier: null, notes: [], problems: [] };
	if (parsed.kind !== "outpaint") return { graph, chain: null, result: null };
	if (parsed.chainOutpaint === false) {
		result.notes.push("面板这次传了 chainOutpaint:false：插件不增链，图按原样存（这张图没有外补画板，扩图表单跑起来会在提交前被 kitMissingError 拒掉，届时候选里会点名缺哪些节点类）");
		return { graph, chain: undefined, result };
	}
	const plan = analyzeOutpaintChain(graph);
	if (plan.alreadyChained) {
		result.alreadyChained = true;
		result.board = chainBoardOut({ id: plan.boardNode, class: graph?.[plan.boardNode]?.class_type ?? null, level: plan.level });
		result.notes.push("图里已经有外补画板（用户自带外补链或已经增过链）：这次一个字节都没改");
		return { graph, chain: undefined, result };
	}
	if (plan.problems.length > 0) {
		// 认不出落点的图不当场拒绝：存下来是 0.9.5 的行为，跑起来由运行时的中文明示拒掉。
		// 但「认不出」这件事必须在回执里说清（纪律：不静默吞掉异常图）。
		result.problems = [...plan.problems];
		result.notes.push("这张图认不出可增链的落点，插件没有注入任何节点，按原样存：扩图分类跑它仍然会在提交前被外补链检查拒掉");
		return { graph, chain: undefined, result };
	}
	const readout = await chainBoardReadout(config, settings);
	if (readout.ok !== true) {
		result.problems.push(`这次没有增链：${readout.reason}`);
		result.notes.push("没有真机 /object_info 读数就不注入节点类（0.9.4 的「别注入这台机器上没有的类」纪律）；ComfyUI 起来之后可以在工作流卡片上再点一次「增链为扩图」");
		return { graph, chain: undefined, result };
	}
	// F5（recon §2.6-G）：来路分类按 chainSourceKind 记，撤销才回得到一个没有画板也跑得动的分类。
	const made = materializeOutpaintChain(graph, { objectInfo: readout.options, boardClass: parsed.chainBoardClass, sourceKind: chainSourceKind(prevKind) });
	if (made.changed !== true) {
		// 两档都不可用且这是**确定答案**（options 里两档都是 null 或都缺关键输入）⇒ captain 裁定 2：400 中文拒绝。
		const definitive = OUTPAINT_CHAIN_BOARD_CLASSES.every((classType) => Object.prototype.hasOwnProperty.call(readout.options, classType));
		if (definitive) throw new WorkflowValidationError(made.problems.join("；"));
		result.problems = [...made.problems];
		result.notes.push("档位读数不完整（有一档没查到），插件没有注入任何节点，按原样存");
		return { graph, chain: undefined, result };
	}
	// 注入算出来的元数据必须跟要存盘的图互相对得上：撤销、目录标记、「这条链还在不在」都读它。
	// 自相矛盾的元数据比没有元数据更糟（撤销会删错节点），所以这种情况下宁可不写键。
	if (!chainStampShape(made.chain).ok || !chainStampCoherent(made.graph, made.chain).ok) {
		result.problems.push("这次注入算出来的增链元数据不自洽（注入节点或改线记录和图对不上）：图照存，但**没有**写 outpaintChain 元数据，卡片上也不会有「撤销增链」");
		return { graph: made.graph, chain: undefined, result };
	}
	result.applied = true;
	result.board = chainBoardOut(made.board);
	result.carrier = made.carrier;
	result.notes = made.notes;
	// F5：条目原来就在扩图分类、却没有画板（0.9.5 的离线保存就是这么留下的）⇒ 元数据按 edit 记来路，
	// 撤销会把它放回 edit。这件事必须在回执里说明，不然用户会以为撤销后还在扩图分类里。
	if (prevKind === "outpaint") {
		result.notes.push("这条目原本就在扩图分类、却没有外补画板：增链元数据把来路记成 edit，撤销会把它放回 edit 分类（workflows/edit/<name>.json）—— 没有画板的图留在扩图分类，提交期会被外补链检查拒掉");
	}
	return { graph: made.graph, chain: made.chain, result };
}

/* ---------------------------------------------------------------- 1.0.2 R1/R2：局部重绘蒙版处理链
   契约：docs/1.0.2-chain-replacement-design.md §3。两套链（标签精确串「Goohai蒙版处理」/
   「Layerstyle蒙版处理」）的判定与替换都在 lib/inpaint-chain.js；这里只有两段：
   · inpaintChainOnSave —— 保存期【自动】换链（§3.3）：只在图签名命中两套链之一时动东西，
     换不了就原样存 + 把原因写进回执，【绝不 400】。
   · POST /workflows/inpaint-chain —— 卡片上那颗按钮的【手动】换链（§3.4）：拒绝就用中文说清，
     且每一条拒绝路径都保证条目零变更（先算完再写盘）。 */

/** §3.5 的范围：图像编辑三类。image / video / tts / upscale 完全不进这段（连 notes 都不写）。 */
const INPAINT_CHAIN_SWAP_KINDS = new Set(["edit", "inpaint", "outpaint"]);

/** §3.2：一发 /object_info 判两套（不发两次请求）。base 复用 chainBaseUrl —— 那条口径保证 dev 通道
 *  优先、不拿 settings.json 之外的地址乱猜。永不抛：拿不到读数就 {ok:false, reason}。 */
async function inpaintChainProbe(config, settings, graph = null) {
	/* 1.0.2 t7：把当前图喂进 probe —— 节点类齐全不等于能跑，加载器模型字面量（unet_name/clip_name/
	   vae_name 等）在远端 /object_info 里不可用时，kits.available 必须如实判 false、missing 点名缺项。
	   objectInfo 一并带回，供换链 swapInpaintChain 对换后全图做同一套字面量预检（防御纵深）。 */
	const probe = await probeInpaintChainKits(chainBaseUrl(config, settings), { graph });
	if (probe.ok !== true) return { ok: false, kits: probe.kits ?? null, objectInfo: null, reason: probe.errors.join("；") || "读不到 ComfyUI 的 /object_info" };
	return { ok: true, kits: probe.kits ?? null, objectInfo: probe.objectInfo ?? null, reason: null };
}

/** 给回执用的紧凑读数：两套各自 available / missing（面板要把「为什么没换」写在卡片上）。 */
function kitAvailabilityBrief(kits) {
	const brief = {};
	for (const variant of INPAINT_CHAIN_VARIANTS) {
		const kit = kits?.[variant];
		brief[variant] = kit ? { available: kit.available === true, missing: kit.missing ?? [] } : { available: false, missing: [] };
	}
	return brief;
}

/**
 * §3.3 保存期自动换链。返回 { graph, chain, bindings, tags, maskStamp, notes, result }：
 * chain / tags / bindings / maskStamp 都是【三态】—— undefined = 不动条目里那一份，null = 删键，
 * 对象 = 写这一份（口径与 0.9.6 的 outpaintChain / inpaintMask 完全一致，见 lib/workflows.js save()）。
 * 任何一支都不抛、不 400：换不了就把原因写进 notes，图按原样存。
 */
async function inpaintChainOnSave(config, settings, parsed, graph, meta, bindings) {
	const out = { graph, chain: undefined, bindings: undefined, tags: undefined, maskStamp: undefined, notes: [], result: null };
	if (INPAINT_CHAIN_SWAP_KINDS.has(parsed?.kind) !== true) return out;
	/* 补标签的基线 = 这一次保存真正会写进条目「tags」那一格的内容：body 带了 tags 就用 body 的
	   （save 的语义是 tags 给了就整格替换），没带才沿用条目现有的。少这一步，第一次保存会把用户
	   在面板上的其它标签丢掉（新条目 meta 还不存在，基线是空数组）。 */
	const tagBase = Array.isArray(parsed?.tags) ? parsed.tags : Array.isArray(meta?.tags) ? meta.tags : [];
	if (parsed?.inpaintChainSwap === false) {
		out.notes.push("面板这次传了 inpaintChainSwap:false：插件不动蒙版处理链，图按原样存（卡片上的链标签也不会补）。");
		out.result = { applied: false, swapped: false, identified: false, reason: "inpaintChainSwap=false", from: null, to: null, chain: null, tags: tagBase, notes: out.notes };
		return out;
	}
	const detected = detectChainVariant(graph);
	if (detected.mixed === true) {
		out.notes.push(...detected.notes, "插件没有换链，也没写链元数据：先在 ComfyUI 里把图理成一套链，再保存。");
		out.result = { applied: false, swapped: false, identified: false, reason: "mixed-chains", from: null, to: null, chain: null, tags: tagBase, notes: out.notes };
		return out;
	}
	const current = detected.variant;
	// §3.5：签名不命中的编辑图（H3 那类、纯 VAEEncode 那类）⇒ 零行为、零 notes、零键。
	if (current === null) return out;
	const other = current === "goohai" ? "layerstyle" : "goohai";
	const previous = sanitizeInpaintChainMeta(meta?.inpaintChain);
	const probe = await inpaintChainProbe(config, settings, graph);
	if (probe.ok !== true) {
		/* 1.0.3 待①: 「识别」与「可用」拆开 —— 读不到 /object_info 不等于认不出链。图是哪一套链由签名说了算
		   （与节点可用性无关），所以先写身份 stamp（identified:true, applied:false）+ 补链标签，让卡片有链标签
		   与换链入口（旧版这里 identified:false 不写键，缺节点机器上的链图因此永远没有换链按钮）。换链本身仍要
		   等读到 /object_info 确认目标套齐全才做 —— 点换链按钮那条路（POST /workflows/inpaint-chain）自己再探一次。 */
		const ident = identifyChainOffline(graph, { previous, tags: tagBase });
		out.notes.push(`这次读不到 ComfyUI 的 /object_info（${probe.reason}）：插件没有换链 —— 两套链在这台机器上谁可用都不知道，换错会毁图。但图是哪一套链已经认出（${INPAINT_CHAIN_TAGS[current]}），先写链身份与标签，卡片上能认出这套链、也能点换链（那一步会自己再探一次）。条目按原图存。`);
		if (ident.chain !== null) {
			out.chain = ident.chain;
			if (ident.problems.length === 0) {
				if (ident.tagsChanged === true) out.tags = ident.tags;
			} else {
				out.notes.push(`${ident.problems.join("；")}：链标签没补，链身份照写（卡片上要靠元数据认出这套链）。`);
			}
		}
		out.notes.push(...ident.notes);
		out.result = { applied: false, swapped: false, identified: true, reason: "probe-unreachable", from: current, to: current, chain: out.chain ?? previous, tags: out.tags ?? tagBase, kits: null, notes: out.notes };
		return out;
	}
	const kits = probe.kits;
	/* 裁定 N-2 + §3.3 第 3 步：当前套在这台机器上【完整】⇒ 不换图，只把「这条图属于哪套」写成 stamp，
	   并补该套标签（保存期识别成功就是「处理过」的证据，R2 的卡片标签读的就是这一格）。
	   幂等：条目上已有同套 stamp ⇒ 内容等价，不刷 addedAt（免得每次保存都动一遍元数据）。 */
	if (kits?.[current]?.available === true) {
		/* 幂等判据用「变体级」那一份（lib/inpaint-chain.js:1083）而不是严格的 nodes-in-graph：
		   用户自己接的链图上一个 dshic_ 节点都没有，严格核对每次保存都判「对不上」，
		   addedAt 就被反复刷（R2 卡片上那个换链时间会每次保存跳一次）。*/
		const same = previous !== null && chainMetaVariantMatchesGraph(previous, graph).ok === true;
		out.chain = same ? previous : chainStampFor(current, { switchedBy: "auto" });
		if (out.chain === null) {
			out.chain = undefined;
			out.notes.push("识别出这条图用的是哪套蒙版处理链，但算出来的链身份与图对不上（图上节点被改过）：没写 inpaintChain 元数据，标签也没补。");
		} else {
			const tagRow = applyChainTags(tagBase, current);
			out.notes.push(...tagRow.notes);
			if (tagRow.problems.length === 0) {
				if (tagRow.changed === true) out.tags = tagRow.tags;
				if (same === false) out.notes.push(`这条图被认出用的是 ${INPAINT_CHAIN_TAGS[current]} 链：已写链元数据并补上「${INPAINT_CHAIN_TAGS[current]}」标签（图一个字节没改）。`);
			} else {
				out.notes.push(`${tagRow.problems.join("；")}：链标签没补，链元数据照写（卡片上要靠元数据认出这套链）。`);
			}
		}
		out.result = { applied: out.chain !== undefined, swapped: false, identified: out.chain !== undefined, reason: null, from: current, to: current, chain: out.chain ?? previous, tags: out.tags ?? tagBase, kits: kitAvailabilityBrief(kits), notes: out.notes };
		return out;
	}
	if (kits?.[other]?.available !== true) {
		/* 1.0.3 待①: 两套都不全也先认链写身份 + 标签（identified:true, applied:false）—— 卡片才有链标签与换链入口；
		   缺哪些类写进 result.missing，换链要等机器上把缺的节点装上（点换链按钮那条路会再探一次，缺则中文拒绝）。 */
		const ident = identifyChainOffline(graph, { previous, tags: tagBase });
		out.notes.push(`这台 ComfyUI 上两套 Qwen 局部重绘链都不全：${kitMissingText(kits, current)}；${kitMissingText(kits, other)}。图按原样存，插件没有换链（要换链得先在机器上把缺的节点装上）；但图是哪一套链已经认出（${INPAINT_CHAIN_TAGS[current]}），先写链身份与标签，卡片上能认出这套链、也能点换链。`);
		if (ident.chain !== null) {
			out.chain = ident.chain;
			if (ident.problems.length === 0) {
				if (ident.tagsChanged === true) out.tags = ident.tags;
			} else {
				out.notes.push(`${ident.problems.join("；")}：链标签没补，链身份照写（卡片上要靠元数据认出这套链）。`);
			}
		}
		out.notes.push(...ident.notes);
		const missing = [...new Set([...(kits?.[current]?.missing ?? []), ...(kits?.[other]?.missing ?? [])])];
		out.result = { applied: false, swapped: false, identified: true, reason: "both-kits-incomplete", from: current, to: current, chain: out.chain ?? previous, tags: out.tags ?? tagBase, kits: kitAvailabilityBrief(kits), missing, notes: out.notes };
		return out;
	}
	// §3.3 第 2 步第三支：当前套缺节点、另一套齐全 ⇒ 成对替换（放大链 + 回补链一起换，§1.1）。
	// 标签基线同样要喂进换链（swapInpaintChain 按 meta.tags 做去旧加新），否则第一次保存会把用户的其它标签挤掉。
	// t7：probe.objectInfo 喂进换链 —— 换后全图再过一遍字面量预检（模板固定枚举 + 加载器模型名），
	// 缺项走 swapped.problems ⇒ 下面既有 swap-refused 分支（notes + applied:false，绝不 400）。
	const swapped = swapInpaintChain(graph, { to: other, kind: parsed.kind, bindings, meta: { ...(meta ?? {}), tags: tagBase }, switchedBy: "auto", fromVariant: current, objectInfo: probe.objectInfo });
	if (swapped.applied !== true) {
		out.notes.push(...swapped.notes, `自动换链放弃：${swapped.problems.join("；")}`);
		out.result = { applied: false, swapped: false, identified: false, reason: "swap-refused", from: current, to: other, chain: previous, tags: tagBase, kits: kitAvailabilityBrief(kits), notes: out.notes };
		return out;
	}
	const violations = checkBindings(swapped.graph, swapped.bindings, parsed.kind);
	if (violations.length > 0) {
		out.notes.push(...swapped.notes, `换链后的绑定过不了检查（${violations.join("；")}）：这次不换链，条目按原图存。`);
		out.result = { applied: false, swapped: false, identified: false, reason: "swap-bindings-invalid", from: current, to: other, chain: previous, tags: tagBase, kits: kitAvailabilityBrief(kits), notes: out.notes };
		return out;
	}
	out.notes.unshift(`原链在这台机器上缺 ${kits[current].missing.join("、")}，已自动换成 ${INPAINT_CHAIN_TAGS[other]} 链（放大链与回补链成对换）。`);
	out.graph = swapped.graph;
	out.chain = swapped.chain;
	out.bindings = swapped.bindings;
	out.tags = swapped.tagsChanged === true ? swapped.tags : undefined;
	out.maskStamp = swapped.maskStamp === undefined ? null : swapped.maskStamp;
	out.result = { applied: true, swapped: true, identified: true, reason: null, from: current, to: other, chain: out.chain, tags: out.tags ?? tagBase, notes: out.notes, kits: kitAvailabilityBrief(kits), droppedBindings: swapped.droppedBindings };
	return out;
}

/** GET-row shape for a stored entry (also the save / meta reply). */
export function storeRow(wfStore, meta, config, settingsStore = null) {
	// `config` feeds settingsEffective below (the global half of the answer); the yaml tier is gone.
	const graph = wfStore.graphOf(meta.name);
	/* v1.0.1 R2: 同一处理由补 mask_color —— storeRow 是面板绑定表、目录与 comfy_inspect 共同的投影点，
	   旧局部重绘条目在这里补出 R19b 那一行之后，绑定表、slots、inspect 的 maskColor 与运行期才是同一套口径
	   （lib/pick.js 那份运行时投影补的是同一枚派生行，见那里的注释）。*/
	const bindings = meta.kind === "inpaint"
		? withMaskColorBinding(graph, withInpaintDenoiseBinding(graph, meta.bindings ?? []))
		: (meta.bindings ?? []);
	// t1 (requirement 12 root cause): the panel used to guess what an entry can
	// take from `placeholders` alone, which is empty for every store graph that
	// binds widgets directly (krea2-t2i, minimax-h3-video, qwen21-edit4slot) —
	// so the aspectRatio control stayed enabled and the value vanished. `slots`
	// is the union of both surfaces in authoring order and `family` picks the
	// glass card; both are computed here so no consumer re-derives them.
	const slots = deriveSlots(graph, bindings);
	/* SPEC 0.6.2 (t30) 改写链旁路: `rewriteBypass` is the metadata the editor needs (null = this entry
	   has no rewrite chain, i.e. 0.6.1 behaviour byte-for-byte). The row answers from the GRAPH — the
	   same input the run time decides from — so the panel can never be shown a chain the run will not
	   cut: an entry stored before 0.6.2 carries no stamped record, and its row would otherwise keep
	   offering a dead knob until the user re-saved it. The bindings are filtered here because a prompt
	   binding written under the 0.6.1 rules points at the chain's ROOT string (R18's back-trace
	   binding): that node is deleted when the run submits, so leaving the knob lit would promise the
	   user a control that silently stops existing at run time. The run time re-hangs `prompt` on the
	   plugin's own injected node, whose id is not in the stored graph. */
	const bypass = rewriteBypassEntryFields(graph).rewriteBypass;
	const bypassCut = new Set(bypass?.chain ?? []);
	/* 1.0.2 R1（§2.5）：蒙版处理链的身份元数据。这里只 sanitize（index.json 里一份坏数据不该让这条
	   路由 500）；条件展开 —— 没有这份元数据的条目一个键都不加，行与 1.0.1 逐字节一致。
	   R2 的卡片只读这一格 + tags，绝不自己按节点猜链。 */
	const maskChainRow = sanitizeInpaintChainMeta(meta.inpaintChain);
	return {
		name: meta.name,
		kind: meta.kind,
		source: isDevChannelEntry(wfStore, meta.name) ? "dev" : "store",
		family: detectFamily({ name: meta.name, kind: meta.kind, graph }),
		slots,
		defaults: meta.defaults,
		bindings: bypassCut.size === 0 ? bindings : bindings.filter((binding) => !bypassCut.has(String(binding?.node ?? ""))),
		rewriteBypass: bypass,
		placeholders: graph === null ? [] : extractPlaceholders(graph),
		updatedAt: meta.updatedAt,
		// SPEC-workflow-tags.md §1: the panel edits these three in place
		tags: meta.tags,
		order: meta.order,
		skill: meta.skill,
		/* SPEC per-workflow megapixel / 重抽数 (0.6.0 需求⑦) — the two answers C3 renders side by side:
		   `settingsRaw` is verbatimly what the entry stores (null = the key is absent = follow the
		   global settings, which is how every 0.5.0 entry behaves), and `settingsEffective` is the
		   resolved {mp, count, source} for THIS entry's kind — the very precedence the run time applies
		   (tool arg > entry > global, video count pinned at 1), so the panel can never show a number
		   the generation will not use. `defaults` keeps its 0.5.0 meaning (per-entry NODE defaults);
		   these two are a different thing and the names say so. `settingsStore` is optional so the
		   existing three-argument callers and tests keep working and simply get the global half from
		   the raw config values.
		   R2 C3-B (t16): a kind with no megapixel figure answers `mp: null` (lib/settings.js
		   kindTakesEntryMp — outpaint sizes off the base image, tts has no pixels), and it does so even
		   when that entry stores an mp: `settingsRaw` stays a faithful read-back of the stored key while
		   `settingsEffective.mp` says "not applicable". That null IS the field the edit page hides its mp
		   control behind; the panel must not re-derive applicability from the kind on its own. */
		settingsRaw: meta.settings ?? null,
		settingsEffective: effectiveEntrySettings(settingsStore, config ?? {}, meta),
		...twoPassEntryFields(graph),
		/* 0.9.8 需求①: the 「基于主图尺寸」 read that used to sit here is GONE — marking an entry as
		   size-uncontrollable only ever told the caller to pick another entry. An edit entry now gets a
		   forced width/height binding on the node that consumes the size (requiredEditSizeBindings in
		   lib/workflows.js), so no GET row needs a flag of its own and none is emitted. */
		/* 0.8.6 R6 (t16 需求6): derived from the graph on every read, like every other graph-derived field,
		   so an entry imported before the marker existed still advertises its extra image slots
		   without a migration. The public row only carries the two documented keys
		   (multiImageInput/imageSlotMax); inspect re-derives its transient generic hint from the
		   graph, so `multiImageGeneric` never reaches a panel/list/meta response or index.json. */
		...multiImagePublicFields(graph, meta.kind),
		/* 0.9.6 需求①: 插件注入的扩图链元数据（撤销增链、目录标记、卡片文案都读它）。条件展开：
		   没增过链的条目一个键都不加 ⇒ 面板拿到的行与 0.9.5 逐字节一致（作者自带画板也不加这条键：
		   那不是插件注入的，撤销权不属于插件）。这里再 sanitize 一遍：meta 来自 index.json，
		   一份坏数据不该让这条路由 500。 */
		...(meta.outpaintChain ? { outpaintChain: sanitizeChainMeta(meta.outpaintChain) } : {}),
		...(maskChainRow === null ? {} : { inpaintChain: maskChainRow }),
		/* 0.9.6 需求②: 蒙版入口的元数据 + 落点读数。两个键都【只对 kind==="inpaint" 出现】⇒ 别的 kind 的行
		   与 0.9.5 逐字节一致。落点按 stamp 优先（inpaintLandingReport：注入过就说得出注入节点与那条原边），
		   没 stamp 才现认（作者自己接的边 / 已绑 ph=mask_name）。目录标记、卡片、comfy_inspect 三处读同一份。 */
		...(meta.kind === "inpaint"
			? {
					inpaintMask: sanitizeInpaintMaskMeta(meta.inpaintMask),
					inpaintLanding: inpaintLandingReport(meta, graph, bindings),
				}
			: {}),
	};
}


/* ---- 0.8.6 需求④: the preset skill file, keyed by kind + model family ----------------------
 * A card without its own prompt-skill asks the public mirror (github-export/, published as
 * mugencomic/dsh-comfyui) for one written for its MODEL FAMILY. The file name is a fixed
 * convention — presets/skills/<kind>/<family>.md — so a preset needs no registry, no index and no
 * plugin release: dropping a file in github-export/presets/skills/ makes it appear on the matching
 * card. The base is overridable (settings.presetSkillBaseUrl, or DSH_COMFYUI_PRESET_BASE) because
 * an offline suite has to point this at a local fake server, and never at the network.
 */
const PRESET_TIMEOUT_MS_MAX = 15_000;
const PRESET_TIMEOUT_ENV = "DSH_COMFYUI_PRESET_TIMEOUT_MS";

/* ---- R3 安全收口 (0.8.6, t13): the OUTBOUND side of a preset fetch ---------------------------
 * A preset fetch is the one place this plugin opens a socket because a FILE told it to. Three of
 * the t12 review findings say the same thing in different words: the fetch trusted its base. The
 * rules below are the answer, and they re-run on EVERY hop:
 *   F1  the base can no longer come from an import package (NON_IMPORTABLE_SETTING_KEYS in
 *       lib/settings.js), and even an explicit base must name a host this plugin is allowed to
 *       reach: http(s) only, no userinfo, never an address that is loopback / RFC1918 / link-local
 *       (the cloud metadata endpoint 169.254.169.254 lives in that range) / ULA / CGNAT. A host
 *       NAME is resolved with dns.lookup first and judged by the addresses it answers with, so a
 *       name that points at 127.0.0.1 is refused; a name that resolves to NOTHING is refused too —
 *       a resolver failure is not evidence of a public host, so the gate fails closed.
 *   F3  a redirect is re-judged, never blindly followed: cross-host 301/302/307/308 stops right
 *       there, same-host hops are allowed at most 3, and every hop goes through the gate again
 *       (the address a name resolves to can change between hops — that IS DNS rebinding).
 *   F2  the response body is streamed against a BYTE ceiling, so an oversized answer costs the
 *       ceiling and not the machine's memory.
 * One escape hatch exists: DSH_COMFYUI_PRESET_ALLOW_HOSTS, a host-NAME list allowed to sit on a
 * private address (an offline suite's fake upstream, a LAN mirror). It is the same trusted tier as
 * DSH_COMFYUI_PRESET_BASE — an environment variable an import package cannot set — and it is empty
 * by default, which is what makes the production gate fully closed. */
const PRESET_RESPONSE_BYTES_NOMINAL = 512 * 1024;
/** Hard ceiling: a preset bigger than the skill-file cap can never be stored, so reading past that
 *  cap is pure cost. The 512 KiB nominal default therefore clamps down to MAX_SKILL_FILE_BYTES.
 *  Both constants are exported for the suite — a cap nobody can test is a cap nobody keeps — and
 *  PRESET_ALLOW_HOSTS_ENV is exported as a NAME so the test can pin that the hatch lives ONLY here,
 *  never as a settings key an import package can carry. */
export const PRESET_MAX_RESPONSE_BYTES = Math.min(PRESET_RESPONSE_BYTES_NOMINAL, MAX_SKILL_FILE_BYTES);
export const PRESET_MAX_SAME_HOST_REDIRECTS = 3;
export const PRESET_ALLOW_HOSTS_ENV = "DSH_COMFYUI_PRESET_ALLOW_HOSTS";

/** The fetch budget, capped at the contract's 15 s. The env tier only ever LOWERS it: a suite that
 *  wants to watch a timeout fire needs a 300 ms cliff, and no caller should ever wait longer here. */
function presetTimeoutMs() {
	const raw = Number(process.env[PRESET_TIMEOUT_ENV]);
	if (!Number.isFinite(raw) || raw <= 0) return PRESET_TIMEOUT_MS_MAX;
	return Math.min(Math.round(raw), PRESET_TIMEOUT_MS_MAX);
}

/** Base for every preset URL: settings store → environment → the public mirror. The settings tier is
 *  what the user edits (it exports and imports with the rest of the settings); the env tier is what
 *  makes an offline run possible. A settings store that is missing entirely (tests wire the workflow
 *  routes without one) still gets a working base. */
function presetBaseOf(settings) {
	if (settings !== null && typeof settings.resolvePresetBaseUrl === "function") {
		try {
			const resolved = settings.resolvePresetBaseUrl();
			if (typeof resolved === "string" && resolved !== "") return resolved;
		} catch {
			// a settings file that cannot be read must not cost the user their preset probe
		}
	}
	return sanitizePresetBase(process.env[PRESET_BASE_ENV] ?? "") ?? DEFAULT_PRESET_BASE;
}

/** Which preset file this card maps to: its own kind lower-cased for the path, and the family
 *  detectFamily reports for THAT entry's graph — the same call the panel badge and inspect make, so
 *  a probe and the badge the user can see can never disagree. */
function presetTargetOf(wfStore, settings, meta) {
	const kind = String(meta.kind).toLowerCase();
	let graph = null;
	try {
		graph = wfStore.graphOf(meta.name);
	} catch {
		graph = null;
	}
	const family = detectFamily({ name: meta.name, kind: meta.kind, graph });
	return { kind, family, sourceUrl: `${presetBaseOf(settings)}presets/skills/${kind}/${family}.md` };
}

/** FAMILIES entries the mirror deliberately publishes NOTHING for (F4). `blank` is not a model
 *  family at all — it is what detectFamily answers when it cannot name the model — so a probe for it
 *  would fire a request whose answer is known in advance. Declared here (not in families.js) because
 *  it is a property of the MIRROR, not of the detection rules. */
const PRESET_UNPUBLISHED_FAMILIES = Object.freeze(new Set(["blank"]));

/** Non-null when this family will never have a preset: the reason the drawer shows, already worded
 *  for the user. Both preset routes check it BEFORE any network work. */
function presetFamilyShortCircuit(family) {
	if (PRESET_UNPUBLISHED_FAMILIES.has(String(family)) !== true) return null;
	return `模型家族未识别（family=${family}）：预设镜像不发布这一族的文件，联网之前就已判定不可用`;
}

/** Host identity for the cross-host redirect rule: the URL hostname, lower-cased, IPv6 brackets
 *  stripped. Deliberately a string comparison — a redirect to a CNAME of the same host is still a
 *  different NAME, and the gate re-judges it, which is the safe reading of a hop. */
function hostKeyOf(url) {
	return String(url?.hostname ?? "").toLowerCase().replace(/[\[\]]/gu, "");
}

/** Operator-set list of host NAMES allowed to sit on a private address (see the block note above).
 *  Read per call, never cached: the list is a deployment switch, and a cached copy would outlive the
 *  operator's decision to tighten it. */
function presetAllowedHosts() {
	const out = new Set();
	for (const token of String(process.env[PRESET_ALLOW_HOSTS_ENV] ?? "").split(/[\s,;]+/u)) {
		const host = token.trim().toLowerCase();
		if (host !== "") out.add(host);
	}
	return out;
}

/**
 * True for every address this plugin must never open a socket to. Judged on the literal address,
 * after an IPv4-mapped IPv6 form is unwrapped (::ffff:127.0.0.1 is the classic filter bypass). An
 * address the parser does not understand answers TRUE as well: an unknown shape is not proof that a
 * host is public, and a gate that fails open is a gate nobody passes through.
 */
function isPrivateAddress(address) {
	const raw = String(address ?? "").trim();
	const version = isIP(raw);
	if (version === 4) {
		const parts = raw.split(".").map((part) => Number(part));
		const [a, b] = parts;
		if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return true;
		if (a === 0) return true;                          // 0.0.0.0/8 = "this host"
		if (a === 127) return true;                        // loopback
		if (a === 10) return true;                         // RFC1918
		if (a === 172 && b >= 16 && b <= 31) return true;  // RFC1918
		if (a === 192 && b === 168) return true;           // RFC1918
		if (a === 169 && b === 254) return true;           // link-local, incl. the 169.254.169.254 metadata endpoint
		if (a === 100 && b >= 64 && b <= 127) return true; // RFC6598 CGNAT, which carrier NAT shares with a home box
		return false;
	}
	if (version === 6) {
		const lower = raw.toLowerCase();
		const mapped = /^::ffff:((?:\d{1,3}\.){3}\d{1,3})$/u.exec(lower);
		if (mapped !== null) return isPrivateAddress(mapped[1]);
		if (lower === "::" || lower === "::1") return true;                       // unspecified + loopback
		const first = Number.parseInt(lower.split(":")[0] ?? "", 16);
		if (!Number.isFinite(first)) return true;
		if ((first & 0xfe00) === 0xfc00) return true;      // fc00::/7 unique-local
		if ((first & 0xffc0) === 0xfe80) return true;      // fe80::/10 link-local
		if (lower.startsWith("2001:0")) return true;       // Teredo (2001::/32) + documentation (2001:db8::/32)
		return false;
	}
	return true;
}

/**
 * Where may this URL land? Answers {ok:true, host} or {ok:false, reason} — a reason STRING, never a
 * throw, because a refused source is a drawer state the user reads, not a plugin fault. The order is
 * the order of cheapness: shape, then the operator's allow-list, then a literal IP, and only a NAME
 * that survived all of those costs a lookup. Every hop of a fetch calls this again, so a name that
 * answers differently the second time (DNS rebinding) is caught by the same code.
 */
async function assertPresetHostAllowed(rawUrl) {
	let url;
	try {
		url = new URL(String(rawUrl));
	} catch {
		return { ok: false, reason: `源地址不是合法 URL：${String(rawUrl).slice(0, 120)}` };
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return { ok: false, reason: `只允许 http/https，这里的协议是 ${url.protocol}` };
	}
	if (url.username !== "" || url.password !== "") {
		return { ok: false, reason: "源地址不能带用户名/密码（userinfo 常被用来伪装主机名）" };
	}
	const host = hostKeyOf(url);
	const hostLabel = url.hostname;
	if (host === "") return { ok: false, reason: "源地址没有主机名" };
	if (presetAllowedHosts().has(host) === true) return { ok: true, host };
	if (isIP(host) !== 0) {
		if (isPrivateAddress(host) === true) {
			return { ok: false, reason: `主机 ${hostLabel} 是回环/私网/链路本地地址（${host}）：预设源不能是本机或内网` };
		}
		return { ok: true, host };
	}
	let rows;
	try {
		rows = await dnsLookup(host, { all: true, verbatim: true });
	} catch (error) {
		const detail = error?.code ?? (error instanceof Error ? error.message : String(error));
		return { ok: false, reason: `主机 ${hostLabel} 解析失败（${detail}）：解析不出地址就不去联网` };
	}
	if (Array.isArray(rows) !== true || rows.length === 0) {
		return { ok: false, reason: `主机 ${hostLabel} 没有解析到任何地址：解析不出地址就不去联网` };
	}
	for (const row of rows) {
		const address = typeof row?.address === "string" ? row.address : "";
		if (isPrivateAddress(address) === true) {
			return { ok: false, reason: `主机 ${hostLabel} 解析到内网地址 ${address || "(空)"}：拒绝` };
		}
	}
	return { ok: true, host, address: rows[0]?.address ?? null };
}

/** Release a body we are not going to read (a redirect's stub page) without ever throwing from a
 *  stream the upstream already closed. */
async function drainBody(response) {
	try {
		if (typeof response?.body?.cancel === "function") await response.body.cancel();
	} catch { /* the upstream closed under us: nothing to release */ }
}

/** Cancel a reader without ever throwing from a stream that is already gone. */
async function cancelReader(reader) {
	try {
		await reader.cancel();
	} catch { /* the upstream closed under us */ }
}

/**
 * F2: pull a response body under a BYTE ceiling. The old code handed the whole answer to the
 * platform's body reader and only then compared, so the ceiling bounded the DECISION and not the
 * COST — a 24 MiB body was fully resident in memory before anything refused it. Here the stream is
 * read chunk by chunk and cancelled the instant the running total passes the ceiling, so an
 * oversized upstream costs the ceiling and a few milliseconds, not the machine's memory.
 */
async function readCappedBody(response, capBytes) {
	const stream = response?.body;
	if (stream === null || stream === undefined) return { ok: true, buffer: Buffer.alloc(0) };
	if (typeof stream.getReader !== "function") {
		return { ok: false, reason: "上游响应体形状不认识（不是可读流）" };
	}
	const reader = stream.getReader();
	const chunks = [];
	let total = 0;
	for (;;) {
		let item;
		try {
			item = await reader.read();
		} catch (error) {
			await cancelReader(reader);
			return { ok: false, reason: `读取响应失败：${error instanceof Error ? error.message : String(error)}` };
		}
		if (item?.done === true) break;
		const piece = Buffer.isBuffer(item?.value) ? item.value : Buffer.from(item?.value ?? new Uint8Array());
		total += piece.length;
		if (total > capBytes) {
			await cancelReader(reader);
			return {
				ok: false,
				oversize: true,
				bytesRead: total,
				reason: `预设文件超过 ${capBytes} bytes（技能文件上限），已在第 ${total} 字节处中止读取`,
			};
		}
		chunks.push(piece);
	}
	return { ok: true, buffer: Buffer.concat(chunks) };
}

/**
 * Fetch one preset file. Every failure — a base this plugin refuses to reach, an HTTP 404, an
 * unreachable host, a timeout, an oversize body, a non-UTF-8 body, an EMPTY body — comes back as
 * {ok:false, reason, routeStatus} and never throws, because the caller renders a failed probe as
 * available:false (a drawer state, not a plugin fault) and a failed import as a named 4xx/502
 * (契约③: 404 / 网络失败 / 超时都返回 available:false，不是 500). routeStatus is the status the import
 * route should answer with: 404 for an upstream miss, 400 for a body that is not a preset at all,
 * 502 for everything network-shaped. The encoding check is a FATAL TextDecoder rather than
 * Buffer.toString("utf8"), which silently turns a GBK file into U+FFFD: a skill full of replacement
 * characters is exactly what must not reach the model.
 */
async function fetchPresetFile(sourceUrl) {
	const timeoutMs = presetTimeoutMs();
	// F2, the second half: a BYTE cap that only exists in our accounting is a promise we cannot keep
	// against a slow-drip upstream. The controller is ours, so when the running total passes the cap
	// we abort the REQUEST, not just our read loop — the upstream then sees the connection close.
	const controller = new AbortController();
	// ONE budget for the whole walk, not one per hop: a redirect chain must not buy itself 3 × 15 s.
	// AbortSignal.any keeps the timeout tier (the contract's 15 s cliff the suites pin) and adds ours.
	const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
	let current = String(sourceUrl);
	let hops = 0;
	for (;;) {
		const gate = await assertPresetHostAllowed(current);
		if (gate.ok !== true) {
			return { ok: false, routeStatus: 502, reason: `预设源被拒：${gate.reason}` };
		}
		let response;
		try {
			response = await fetch(current, {
				method: "GET",
				// F3: manual, so WE decide whether a hop is followable. "follow" handed that decision to
				// whatever the first answer said, including a hop to a different host and to a private IP.
				redirect: "manual",
				signal,
				headers: { accept: "text/markdown, text/plain;q=0.9, */*;q=0.5" },
			});
		} catch (error) {
			return { ok: false, routeStatus: 502, reason: `拉取失败（${timeoutMs}ms 超时上限，已走 ${hops} 跳）：${error instanceof Error ? error.message : String(error)}` };
		}
		if (response.status >= 300 && response.status < 400) {
			const location = response.headers.get("location");
			await drainBody(response);
			const from = hostKeyOf(new URL(current));
			if (typeof location !== "string" || location === "") {
				return { ok: false, routeStatus: 502, reason: `上游回 HTTP ${response.status} 但没有 Location 头，无法跟随` };
			}
			let next;
			try {
				next = new URL(location, current);
			} catch {
				return { ok: false, routeStatus: 502, reason: `Location 头不是可用 URL：${String(location).slice(0, 120)}` };
			}
			if (next.protocol !== "http:" && next.protocol !== "https:") {
				return { ok: false, routeStatus: 502, reason: `重定向指向 ${next.protocol}：只走 http/https，不跟随` };
			}
			const to = hostKeyOf(next);
			if (to !== from) {
				return { ok: false, routeStatus: 502, reason: `跨主机重定向不跟随（${from} → ${to}，HTTP ${response.status}）` };
			}
			hops += 1;
			if (hops > PRESET_MAX_SAME_HOST_REDIRECTS) {
				return { ok: false, routeStatus: 502, reason: `同主机重定向超过 ${PRESET_MAX_SAME_HOST_REDIRECTS} 跳（重定向环？），已停手` };
			}
			current = next.toString();
			continue;
		}
		if (response.status === 404) return { ok: false, httpStatus: 404, routeStatus: 404, reason: "上游没有这个家族级预设（HTTP 404）" };
		if (response.ok !== true) return { ok: false, httpStatus: response.status, routeStatus: 502, reason: `上游返回 HTTP ${response.status}` };
		// F2, the cheap half: a declared Content-Length over the ceiling refuses an unbounded response
		// before a single byte of it is read (a chunked answer declares nothing, so the byte cap below
		// is the one that catches those — both halves are needed, neither one alone is the gate).
		const declared = Number(response.headers.get("content-length"));
		if (Number.isFinite(declared) === true && declared > PRESET_MAX_RESPONSE_BYTES) {
			await drainBody(response);
			controller.abort();
			return {
				ok: false,
				routeStatus: 502,
				oversize: true,
				reason: `上游声明的正文有 ${declared} bytes，超过 ${PRESET_MAX_RESPONSE_BYTES} bytes（技能文件上限），未读取即中止`,
			};
		}
		const read = await readCappedBody(response, PRESET_MAX_RESPONSE_BYTES);
		if (read.ok !== true) {
			if (read.oversize === true) controller.abort();
			return { ok: false, routeStatus: 502, reason: read.reason, oversize: read.oversize === true };
		}
		let decoded;
		try {
			decoded = new TextDecoder("utf-8", { fatal: true }).decode(read.buffer);
		} catch {
			return { ok: false, routeStatus: 502, reason: "预设文件不是合法 UTF-8 文本" };
		}
		const text = normalizeSkillText(decoded);
		if (!isUtf8PlainText(text)) return { ok: false, routeStatus: 502, reason: "预设正文含 NUL 字节或落单的代理对" };
		/* F5: an empty (or whitespace-only) answer is not a preset. Storing it would leave the card
		   looking "configured" with a 0-byte file that reads as nothing at all to the model — a silent
		   downgrade the user cannot see from the drawer. 400 names the upstream's fault; nothing is
		   written. (This is the one failure whose status is NOT 502: an empty file is a shape error in
		   the payload, not a network fault, and the client should not retry it.) */
		if (text.trim() === "") {
			return { ok: false, empty: true, routeStatus: 400, reason: "上游回的是空正文（或只有空白字符），不落成一份空技能文件" };
		}
		return { ok: true, bytes: Buffer.byteLength(text, "utf8"), text };
	}
}


/**
 * Register the five /comfyui/workflows* routes. Each register() call is wrapped in a
 * thunk inside ctx.effect — register() returns a disposer, so handing it over bare
 * would revoke the route immediately (see the note in the progress-routes block).
 *
 * `settings` (0.6.0 需求⑦) is the settings store, so every row this API answers can carry the
 * entry's effective megapixel / 重抽数 next to its raw override. It is optional only so a bare
 * store (tests, partial wiring) still serves rows — the global half then comes from `config`.
 */
export function registerWorkflowRoutes(ctx, webServer, config, wfStore, settings = null) {
	const kindOrError = (value) => (WORKFLOW_KINDS.includes(value) ? value : null);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows`,
			handler: async (req, res) => {
				if (req.method !== "GET") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const entries = [];
				for (const meta of wfStore.list()) {
					entries.push(storeRow(wfStore, meta, config, settings));
				}
				sendJson(res, 200, { entries: orderEntries(entries) });
			},
		}),
	);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/analyze`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res, MAX_GRAPH_BODY_BYTES);
				if (parsed === null) return;
				const kind = kindOrError(parsed?.kind);
				if (kind === null) {
					sendError(res, 400, `kind must be one of ${WORKFLOW_KINDS.join(" | ")}`);
					return;
				}
				let graph = parsed.graph;
				if (typeof graph === "string") {
					try {
						graph = JSON.parse(graph);
					} catch (error) {
						sendError(res, 400, `graph is not valid JSON: ${error instanceof Error ? error.message : error}`);
						return;
					}
				}
				if (!isApiGraph(graph)) {
					sendError(res, 400, "graph must be a ComfyUI API-format object — export it with ComfyUI's \"Save (API format)\", and give every node an inputs object. A node may omit class_type: that is how ComfyUI exports a custom node this install does not have, and the plugin keeps it and refuses to run it. An empty graph ({}) is not a workflow.");
					return;
				}
				// §3 (SPEC-assets.md): report what loading this graph through the plugin would
				// rewrite, so the panel can show it before the user commits to storing it.
				const rewrites = config.rewriteSavePath === false ? [] : rewriteSavePaths(structuredClone(graph)).rewrites;
				// t29: the ids of the nodes ComfyUI exported without class_type (custom nodes this
				// install is missing). Importing is allowed on purpose — the user can open the entry and
				// delete or fix them — but the answer says out loud which nodes will never run, so a
				// future panel pass can flag them instead of leaving it to devtools.
				const opaqueNodes = opaqueNodesOf(graph);
				// SPEC 0.6.2 (t30): the analysis route also answers the bypass question for a graph that
				// is still being edited (not yet stored), so the panel can say 「这条改写链会在运行时被
				// 旁路」 before the user commits. findCandidates / autoBind above already act on the same
				// detection, so the candidate list and this field can never disagree about who owns
				// `prompt`. null = no chain, i.e. 0.6.1 behaviour byte-for-byte.
				const bypassInfo = detectRewriteChain(graph);
				// 0.2.1: the panel's preset controls (aspect ratio select, multiplier/step
				// number inputs) need the node's own value ranges — ship them with the analysis.
				sendJson(res, 200, {
					candidates: findCandidates(graph, kind), bindings: autoBind(graph, kind), rewrites, opaqueNodes, rewriteBypass: bypassInfo.detected ? bypassInfo : null, options: PARAM_OPTIONS,
					...multiImagePublicFields(graph, kind),
					/* 0.9.6 需求① (recon §2.4): 「这张图有没有外补链 / 能不能增链 / 增在哪条边」。
					   两个键都是图上的只读推导，**不联网**：档位能不能用要 /object_info，那一步在
					   保存或点「增链为扩图」时才做（outpaintKit.chainBoardClasses 给出插件认的两档，
					   具体哪台机器上有哪档由保存回执 outpaintChainResult 说）。偏离 T1 §2.4 的
					   「analyze 里给 missingBoardClasses」：analyze 每次面板改图都要跑，把一个 5 秒超时
					   的联网判定塞进去会让上传流程卡住，而那个结论只有在保存那一步才有意义。 */
					outpaintKit: outpaintKitSummary(graph),
					outpaintChainPreview: chainPreviewFor(graph),
					/* 0.9.6 需求②（recon §3.5）：局部重绘的「蒙版落点」读数，同样只是图上的只读推导、不联网。
					   识别规则故意收窄成三条（有 ph=mask_name 的绑定 / 由 LoadImage 的 MASK 出口或 LoadImageMask
					   的原图出口喂着的蒙版输入 / 否则 null），不做「找蒙版节点再剪链」那种识别 —— recon §3.8
					   把那种字段划成越界。analyze 带 bindings 时按绑定读（source:"binding"），面板据此就能说
					   「这条图已经能收蒙版」而不是等保存之后才发现没有落点。 */
					inpaintLanding: detectMaskLanding(graph, Array.isArray(parsed.bindings) ? parsed.bindings : []),
				});
			},
		}),
	);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/save`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res, MAX_GRAPH_BODY_BYTES);
				if (parsed === null) return;
				try {
					if (!isApiGraph(parsed.graph)) {
						throw new WorkflowValidationError("graph must be a ComfyUI API-format object — export it with ComfyUI's \"Save (API format)\", and give every node an inputs object. A node may omit class_type: that is how ComfyUI exports a custom node this install does not have, and the plugin keeps it and refuses to run it. An empty graph ({}) is not a workflow.");
					}
					// §3 (SPEC-assets.md): store the graph the plugin will actually run, i.e. with
					// its save prefix already redirected into the asset store (opt-out: profile
					// rewriteSavePath=false). The client's copy is left untouched.
					// 0.9.6 需求②：下面蒙版入口注入会把这份局部变量换成「注入之后的图」，所以是 let。
					let graph = config.rewriteSavePath === false ? parsed.graph : rewriteSavePaths(structuredClone(parsed.graph)).graph;
					/* 0.9.8 需求①: an edit entry's width/height binding is not optional. It is merged in
					   BEFORE the first checkBindings — with kind passed, so a size input still arriving from
					   a GetImageSize / easy imageSize chain is accepted rather than refused — and re-merged
					   after every graph-changing injection below, because a stage may legitimately drop a row
					   the new graph no longer supports (F1 chain reconcile). The last merge is what lands in
					   index.json. Other kinds: requiredEditSizeBindings answers [], nothing changes. */
					const sizeBound = withRequiredEditSizeBindings(graph, parsed.kind, parsed.bindings);
					const violations = checkBindings(graph, sizeBound, parsed.kind);
					if (violations.length > 0) throw new WorkflowValidationError(`bindings are not applicable to this graph: ${violations.join("; ")}`);
					assertStorableDefaults(parsed.defaults);
					/* 0.9.6 需求②：局部重绘的「蒙版入口」也在写盘**之前**固化（LoadImageMask 是核心节点，
					   不联网，也不需要 /object_info）。它只改一条边 + 加一个节点，所以绑定要按注入后的图
					   再核一遍 —— 与下面增链同一个口径，绝不把失效绑定写进 index.json。stamp 只由插件算，
					   客户端交来的 inpaintMask 一概不信。两个保存期注入按 kind 天然互斥（inpaint 不增链、
					   outpaint 不注蒙版），先后不影响各自看到的图；这里蒙版在前、增链在后，是为了让 F1 那条
					   「按增链结果修正绑定并落盘」的链路（fixed → wfStore.save）与 T11 通过时逐字节一致。 */
					const masked = inpaintOnSave(parsed, graph, wfStore.get(parsed.name));
					const maskedBindings = withRequiredEditSizeBindings(masked.graph, parsed.kind, masked.bindings);
					const maskViolations = masked.graph === graph ? [] : checkBindings(masked.graph, maskedBindings, parsed.kind);
					if (maskViolations.length > 0) throw new WorkflowValidationError(`注入蒙版入口之后这些绑定在这张图上不成立（插件注入的 LoadImageMask 只改蒙版那一条边，这些落点不是注入改的，是绑定本身跟最终的图对不上）：${maskViolations.join("；")}`);
					graph = masked.graph;
					/* 0.9.6 需求①（captain 裁定 2）：没有外补画板的普通编辑图，在写盘**之前**就把画板链
					   固化进图里 —— 存下来的就是插件跑得动的图，运行期不再第二次改图。
					   chainOnSave 决定注入哪个档位（真机 /object_info）、拒不拒（两档都缺 → 400 中文）、
					   以及回执里怎么说（不静默）。 */
					// F5：增链元数据要把 kind 还回「增链之前那张图跑得动的分类」⇒ 保存路得先知道这条目现在在哪个分类。
					// （let：1.0.2 的蒙版链换链会把换好的图并回这个名字，见下面 chainSwap 那段——写盘仍然只有一处。）
					let chained = await chainOnSave(config, settings, parsed, graph, wfStore.get(parsed.name)?.kind);
					// 增链会改一条边、注入节点：绑定按最终存盘的图再校验一遍，别把失效绑定写进 index.json。
					/* F1（修复轮 2）：先分清两种失效 —— 插件增链造成的（那些落点被改成连线）由插件摘掉并落盘，
					   用户自己写错的（增链没碰过它们）才继续 400。摘掉的名单进 outpaintChainResult.notes，
					   不静默。checkBindings 的明细留原文，方便照着节点号去编辑器里核对。 */
					const fixed = chained.result?.applied === true ? chainBindingReconcile(chained.graph, chained.chain, maskedBindings) : { bindings: maskedBindings, dropped: [] };
					if (fixed.dropped.length > 0) chained.result.notes.push(...chainBindingDropNotes(fixed.dropped, chained.result.board?.class ?? null));
					/* 0.9.8 需求①: the forced size rows are merged into THE SAME list that goes to disk (not a
					   second variable) — chainBindingReconcile's result is a fresh object owned by this handler,
					   so writing back `fixed.bindings` keeps 「修正后的绑定就是落盘的那一份」 a single readable
					   data flow (T11 pins that shape). `reconciled` is kept only to tell "nothing was added"
					   apart from "the graph changed", exactly like the previous identity check did. */
					const reconciled = fixed.bindings;
					fixed.bindings = withRequiredEditSizeBindings(chained.graph, parsed.kind, reconciled);
					const chainViolations = chained.graph === graph && fixed.bindings === reconciled ? [] : checkBindings(chained.graph, fixed.bindings, parsed.kind);
					if (chainViolations.length > 0) throw new WorkflowValidationError(`增链之后这些绑定在这张图上不成立（这些落点不是增链改的，是绑定本身跟最终的图对不上）：${chainViolations.join("；")}`);
					/* 1.0.2 R1（§3.3）：两套 Qwen 局部重绘链的保存期自动换链，接在 chainOnSave 之后（那条只管
					   kind==="outpaint"，两条互不干扰）。它只在【这张图签名命中两套链之一】时才动东西：别的分类、
					   签名不命中的编辑图零行为（连 notes 都不写）。换不了 ⇒ 原样存 + 把原因写进 inpaintChainResult，
					   绝不 400（0.9.6「problems ⇒ 原样存 + notes」同一口径）。 */
					const chainSwap = await inpaintChainOnSave(config, settings, parsed, chained.graph, wfStore.get(parsed.name), fixed.bindings ?? []);
					/* 换链的产物并回 chained / fixed 这两个名字：写盘只有下面【一处】，落盘的图与绑定就是两套决策
					   之后的那一份（0.9.6 §14 的源码钉也钉这一处 —— 增链与换链都在 save 之前决定，绝不在运行期再改图）。
					   蒙版链只碰蒙版链的节点，不会改 outpaintChain 那份元数据，所以 chained.chain 照原样交下去。 */
					if (chainSwap.graph !== chained.graph) chained = { ...chained, graph: chainSwap.graph };
					if (chainSwap.bindings !== undefined) fixed.bindings = chainSwap.bindings;
					// SPEC per-workflow megapixel / 重抽数 (0.6.0 需求⑦): an OMITTED `settings` keeps
					// whatever the entry already stores — re-saving a graph (the panel's save button)
					// must not silently reset an override the user set in the workflow editor. A
					// supplied value is validated by lib/settings.js and an invalid one answers 400
					// rather than being clamped; the store runs that check before it touches any file,
					// so a rejected save leaves the entry exactly as it was.
					// 换链会把蒙版注入的 landing 挪到新链的蒙版入口（maskStamp 三态：对象=改过落点、null=图上没有注入节点所以删键）；
					// 没换链时 maskStamp 是 undefined ⇒ 照旧用注入那一步的 stamp。tags 同理：undefined ⇒ save() 保留条目原有标签，
					// 换链/识别补标签时才交这一格（§2.6：去旧加新、用户别的标签一位不动）。
					const saved = wfStore.save({ name: parsed.name, kind: parsed.kind, graph: chained.graph, bindings: fixed.bindings ?? [], defaults: parsed.defaults ?? {}, settings: parsed.settings, outpaintChain: chained.chain, inpaintMask: chainSwap.maskStamp === undefined ? masked.mask : chainSwap.maskStamp, inpaintChain: chainSwap.chain, tags: chainSwap.tags });
					sendJson(res, 200, {
						...storeRow(wfStore, saved, config, settings),
						// 只有扩图分类（kind==="outpaint"）才有这份回执；别的 kind 一个键都不加。
						...(chained.result === null ? {} : { outpaintChainResult: chained.result }),
						// 0.9.6 需求②：同理，只有局部重绘分类才有这份回执（applied / alreadyLanded / 落点 / notes）。
						...(masked.result === null ? {} : { inpaintMaskResult: masked.result }),
						// 1.0.2 R1：只有「图像编辑三类 + 图签名命中两套链之一」才有这份回执（applied / swapped /
						// from→to / 两套可用性 / notes）。别的 kind 与不相关图一个键都不加 ⇒ 保存回执与 1.0.1 一致。
						...(chainSwap.result === null ? {} : { inpaintChainResult: chainSwap.result }),
					});
				} catch (error) {
					// both validators are client-correctable: a bad binding, a bad defaults range or an
					// out-of-window megapixel / 重抽数 all answer 400 with the offending value named.
					if (error instanceof WorkflowValidationError || error instanceof SettingsValidationError) sendError(res, 400, error.message);
					else sendError(res, 500, error instanceof Error ? error.message : String(error));
				}
			},
		}),
	);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/delete`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res);
				if (parsed === null) return;
				const name = parsed?.name;
				if (typeof name !== "string" || name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				if (!wfStore.remove(name)) {
					if (isDevChannelEntry(wfStore, name)) {
						sendError(res, 400, devChannelReadOnlyMessage(wfStore, name, "删除"));
						return;
					}
					sendError(res, 404, `no stored workflow '${name}'`);
					return;
				}
				sendJson(res, 200, { deleted: name });
			},
		}),
	);

	/* ---- 0.9.6 需求①：卡片上的「增链为扩图 / 撤销增链」--------------------------------------------
	 * 保存路径（上面那条 save）已经会在写盘前自动增链；这条路由管另外两件事：
	 *   action:"add"    —— 把**已经存着**的 image/edit/outpaint 条目就地增链，用户不用重新上传导出图
	 *                      （0.9.6 的主用例：H3 局部重绘那种普通编辑图，传到扩图分类后一键变可用）。
	 *   action:"remove" —— 撤销插件注入的那份链：删掉注入的节点、把改过的边按元数据原样接回去、
	 *                      kind 回到增链之前那份（元数据里的 sourceKind）。
	 * 只清插件自己注入的东西：作者自带画板的条目没有这份元数据，撤销直接拒（不碰别人的图）。
	 * body {name, action?, boardClass?}；boardClass 只能是 OUTPAINT_CHAIN_BOARD_CLASSES 里那两档，
	 * 传别的类名一律 400 —— 档位由真机 /object_info 决定，不接受调用方指定的类名。 */
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/outpaint-chain`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res, MAX_GRAPH_BODY_BYTES);
				if (parsed === null) return;
				const name = parsed?.name;
				const action = parsed?.action === undefined ? "add" : parsed.action;
				if (typeof name !== "string" || name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				if (action !== "add" && action !== "remove") {
					sendError(res, 400, `action 只能是 "add" 或 "remove"，收到 ${JSON.stringify(action)}`);
					return;
				}
				if (parsed.boardClass !== undefined
					&& (typeof parsed.boardClass !== "string" || !OUTPAINT_CHAIN_BOARD_CLASSES.includes(parsed.boardClass))) {
					sendError(res, 400, `boardClass 只能是 ${OUTPAINT_CHAIN_BOARD_CLASSES.join(" / ")} 之一：插件只认这两档画板（优先孤海外补画板可视化，其次 ImagePadKJ），具体用哪档由这台 ComfyUI 的 /object_info 决定，不接受其它类名`);
					return;
				}
				const meta = wfStore.get(name);
				if (meta === null) {
					sendError(res, 404, `no stored workflow '${name}'`);
					return;
				}
				if (!CHAIN_SOURCE_KINDS.has(meta.kind)) {
					sendError(res, 400, `'${name}' 是 ${meta.kind} 条目：增链只处理图像类（image / edit / outpaint）。语音和视频的图里没有「主图 → 消费节点」那条边可换，硬接一个画板只会多出一个没接线的孤儿节点`);
					return;
				}
				const graph = wfStore.graphOf(name);
				// 存着的图读不出 API 形状（多半是 index.json 被手改过）：这条路由不动它，500 说清是插件读不出。
				// 拼写特意用 `=== false`：tests/verify-unknown-node-tolerance.mjs:371 钉的是「analyze 那处
				// 守卫在全文件里只有一份」，这里换一种写法就不冒充第二处守卫（连注释里都不写那个原文）。
				if (isApiGraph(graph) === false) {
					sendError(res, 500, `stored graph for '${name}' is not an API-format graph`);
					return;
				}
				try {
					if (action === "remove") {
						const stamp = sanitizeChainMeta(meta.outpaintChain);
						if (stamp === null) {
							throw new WorkflowValidationError(`'${name}' 没有插件注入的扩图链：要么这条工作流的画板是作者自己画的（插件不撤销别人画的链），要么它根本没增过链。没有元数据 = 没有可撤销的记录，图一个字节都没动`);
						}
						// 元数据形状没问题但跟图对不上（用户在编辑器里删了注入的画板 / 改过接线）⇒ 明说，别硬拆。
						if (!chainMetaMatchesGraph(graph, stamp).ok) {
							throw new WorkflowValidationError(`'${name}' 的增链元数据跟现在存着的图对不上（注入的画板或改过的边被编辑过）：插件不动这张图，避免把撤销做成破坏。要人工核对，元数据在 index.json 的 outpaintChain 里`);
						}
						const undone = undoOutpaintChain(graph, stamp);
						if (undone.changed !== true) {
							throw new WorkflowValidationError(`撤销失败：${(undone.problems ?? []).join("；") || "图里找不到元数据点名的那些注入节点"}`);
						}
						// 绑定里若指点过被删掉的注入节点，一并摘掉，别留悬空绑定。
						const removed = new Set(undone.removed);
						const bindings = (meta.bindings ?? []).filter((binding) => !(binding && removed.has(String(binding.node))));
						const saved = wfStore.save({ name, kind: undone.kind, graph: undone.graph, bindings, defaults: meta.defaults ?? {}, outpaintChain: null });
						sendJson(res, 200, {
							name,
							kind: saved.kind,
							action,
							alreadyChained: false,
							outpaintChain: null,
							removed: undone.removed,
							restored: undone.restored,
							notes: undone.notes ?? [],
							problems: undone.problems ?? [],
							graphFile: saved.file,
						});
						return;
					}
					const readout = await chainBoardReadout(config, settings);
					if (readout.ok !== true) {
						// 增链是用户按下的动作，不是保存的顺路行为：读不到档位就是这次做不成，502 + 原因。
						sendError(res, 502, `增链要先读 ComfyUI 的 /object_info 确认画板节点类在这台机器上存在，这次读不到：${readout.reason}`);
						return;
					}
					// F5：来路分类按 chainSourceKind 记 —— 条目本来在扩图分类却没有画板时记 edit，
					// 撤销才不会把一条没有画板的图留在扩图分类里（那种图提交期直接被外补链检查拒掉）。
					const made = materializeOutpaintChain(graph, { objectInfo: readout.options, boardClass: parsed.boardClass, sourceKind: chainSourceKind(meta.kind) });
					if (made.changed !== true) {
						const already = made.alreadyChained === true;
						const verdict = {
							name,
							kind: meta.kind,
							action,
							alreadyChained: already,
							// F4（captain 裁定 13 / rulings #13）：回执里这条键恒在 —— 已经增过链的条目带回存着的
							// 元数据，作者自带画板的条目给 null。面板不用去猜「这次响应到底有没有这个键」。
							// 字段名按现势走（carrier 回执是对象、元数据里 carrier 是字符串），不为对齐 recon 改名。
							outpaintChain: sanitizeChainMeta(meta.outpaintChain),
							board: chainBoardOut(made.board),
							carrier: made.carrier,
							notes: made.notes,
							problems: made.problems,
							graphFile: meta.file ?? null,
						};
						// 已经是一条外补链（用户自带或已经增过）⇒ 200 + alreadyChained:true，幂等，什么都没改。
						if (already) {
							sendJson(res, 200, verdict);
							return;
						}
						sendError(res, 400, made.problems.join("；") || "这张图无法增链");
						return;
					}
					if (!chainStampShape(made.chain).ok || !chainStampCoherent(made.graph, made.chain).ok) {
						throw new WorkflowValidationError("这次注入算出来的增链元数据不自洽（注入节点或改线记录和图对不上）：宁可不写元数据，也不留一条撤销不了的链。图没有存，什么都没改");
					}
					/* F2：卡片 add 路跟保存路用同一个 helper —— 增链把字面控件改成连线之后，那些绑定必须摘掉并
					   **落盘**（只校验不写盘等于把一条填不进值的绑定留在 index.json），回执点名摘了哪几条。 */
					const fixed = chainBindingReconcile(made.graph, made.chain, meta.bindings);
					const cardNotes = [...made.notes, ...chainBindingDropNotes(fixed.dropped, made.board?.class ?? null)];
					if (meta.kind === "outpaint") {
						cardNotes.push("这条目原本就在扩图分类、却没有外补画板：增链元数据把来路记成 edit，撤销会把它放回 edit 分类（workflows/edit/<name>.json）—— 没有画板的图留在扩图分类，提交期会被外补链检查拒掉");
					}
					const saved = wfStore.save({ name, kind: "outpaint", graph: made.graph, bindings: fixed.bindings ?? [], defaults: meta.defaults ?? {}, outpaintChain: made.chain });
					sendJson(res, 200, {
						name,
						kind: saved.kind,
						action,
						alreadyChained: false,
						outpaintChain: saved.outpaintChain ?? null,
						board: chainBoardOut(made.board),
						carrier: made.carrier,
						notes: cardNotes,
						problems: made.problems,
						graphFile: saved.file,
					});
				} catch (error) {
					// 客户端可修正的一律 400（坏 action/boardClass、kind 不支持、两档画板都缺、元数据不自洽），
					// 其它算 500 —— 与 save / meta 那两个 catch 同一口径。括号写法是刻意的：那条
					// 「两处 catch」的源码计数钉的是原有那两处，这条 0.9.6 的新 catch 不掺进它的统计。
					const status = (error instanceof WorkflowValidationError) || (error instanceof SettingsValidationError) ? 400 : 500;
					sendError(res, status, error instanceof Error ? error.message : String(error));
				}
			},
		}),
	);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/inpaint-chain`,
			/* 1.0.2 R1/R2（§3.4）：卡片上「换链」那颗按钮的后端。body {name, target?, action?:"reset"}，
			   target 省略 ⇒ 在两套之间切（当前 goohai ⇒ 目标 layerstyle）。
			   拒绝口径全中文，且【每一条拒绝路径都保证条目零变更】（先算完再落盘）：
			   404 条目不存在 / 400 坏 name、坏 target、kind 不支持、认不出链、目标套缺节点、混链、标签满、
			   非 dev 条目要 reset / 502 探测不可达 / 500 覆盖记录写不进盘、stored 图不是 API 格式。
			   dev 通道条目只读 ⇒ 换链结果写进 store/dev-overrides/（§4，dev/ 夹具字节零改动），
			   list / get / graphOf 按覆盖生效，再点一次在覆盖上继续迭代，action:"reset" 撤销覆盖回到原图。 */
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res);
				if (parsed === null) return;
				try {
					const name = parsed?.name;
					if (typeof name !== "string" || name === "" || NAME_RE.test(name) !== true) {
						throw new WorkflowValidationError(`条目名不合法：${JSON.stringify(name)}（换链要用条目名：字母或数字开头，可含 - _ .，最长 64 个字符）`);
					}
					const action = parsed?.action;
					if (action !== undefined && action !== "reset") throw new WorkflowValidationError('换链请求里的 action 只能是 "reset"（撤销开发通道条目上的换链覆盖）。');
					/* target 的取值先判：拼错一个词（"gooha"）不该被后面「认不出链」之类的理由盖掉，
					   用户看不出自己是写错了目标还是这条图本来就没链。 */
					const target = parsed?.target;
					if (target !== undefined && target !== null && INPAINT_CHAIN_VARIANTS.includes(target) !== true) {
						throw new WorkflowValidationError("换链目标只能是 goohai 或 layerstyle。");
					}
					const meta = wfStore.get(name);
					if (meta === null) {
						sendError(res, 404, `找不到工作流条目「${name}」。`);
						return;
					}
					if (INPAINT_CHAIN_SWAP_KINDS.has(meta.kind) !== true) {
						throw new WorkflowValidationError(`只有图像编辑类（编辑 / 局部重绘 / 扩图）的工作流能换蒙版处理链，这条是 ${meta.kind}。`);
					}
					const graph = wfStore.graphOf(name);
					if (isApiGraph(graph) !== true) throw new Error(`stored graph for '${name}' is not an API-format graph`);
					// §3.5：带着外补画板链的条目（0.9.6 增链）先把画板上下游拆了才能换 ⇒ 不互相拆台，直接拒。
					if (sanitizeChainMeta(meta.outpaintChain) !== null) throw new WorkflowValidationError(outpaintClashSentence());
					const detected = detectChainVariant(graph);
					if (detected.mixed === true) throw new WorkflowValidationError(`${detected.notes.join("；")}：换链会毁掉它，已放弃。`);
					if (detected.variant === null) throw new WorkflowValidationError(unrecognizedChainSentence());
					const devEntry = isDevChannelEntry(wfStore, name) === true;
					const overrideInEffect = devEntry === true && typeof wfStore.chainOverrideOf === "function" && wfStore.chainOverrideOf(name) !== null;
					/* §4.3 的撤销出口【只对 dev 条目存在】：dev 条目本身永远不变，覆盖记录才是那层改动；
					   store 条目换过就是它自己那张图，要换回去再点一次换链就行，没有「撤销」这一说。 */
					if (action === "reset") {
						if (devEntry !== true) throw new WorkflowValidationError("撤销换链只对开发通道条目有效：用户数据区里那条目改的就是它自己那张图，要换回去请再点一次换链。");
						const cleared = typeof wfStore.clearChainOverride === "function" ? wfStore.clearChainOverride(name) : false;
						const row = wfStore.get(name) ?? meta;
						sendJson(res, 200, {
							name,
							kind: row.kind,
							switched: false,
							reset: true,
							overridden: cleared === true,
							tags: row.tags ?? [],
							notes: [cleared === true ? "已撤销这条开发通道条目的换链覆盖：图回到通道里那份原图（dev/ 下的夹具本来就没动过）。" : "这条目上没有换链覆盖，没做改动。"],
						});
						return;
					}
					const to = target === undefined || target === null ? (detected.variant === "goohai" ? "layerstyle" : "goohai") : target;
					const stamp = sanitizeInpaintChainMeta(meta.inpaintChain);
					// 幂等（§3.4）：图上就是那一套、元数据也对得上 ⇒ 200 alreadyChained，一个字节都不写。
					// 这里【故意】用严格的 nodes-in-graph 核对，不用保存期那个变体级宽判据：用户自己接的链
					// 图上一个 dshic_ 节点都没有，stamp 只是身份登记；这种条目点「换成同一套」要走完换链，
					// 也就是设计文档 §1.6 处置2 的归一化出口，不能被幂等挡掉。
					if (to === detected.variant && stamp !== null && inpaintChainMetaMatchesGraph(graph, stamp).ok === true) {
						sendJson(res, 200, {
							name,
							kind: meta.kind,
							switched: false,
							alreadyChained: true,
							from: detected.variant,
							to,
							chain: stamp,
							tags: meta.tags ?? [],
							notes: [`这条图已经是 ${INPAINT_CHAIN_TAGS[to]}链，没有改动。`],
							bindings: meta.bindings ?? [],
							overridden: overrideInEffect,
							graphFile: overrideInEffect === true ? wfStore.devOverrideFile(name) : meta.file,
						});
						return;
					}
					// §3.2：目标套的节点类必须由真机 /object_info 说话（每次换链都现探，不缓存可用性结论）。
					// t7：带上当前图 —— 加载器模型字面量缺项也让 kits.missing 点名（check 回执同一条通道）。
					const probe = await inpaintChainProbe(config, settings, graph);
					if (probe.ok !== true) {
						sendError(res, 502, probeUnreachableSentence(probe.reason));
						return;
					}
					if (probe.kits?.[to]?.available !== true) throw new WorkflowValidationError(missingKitSentence(to, probe.kits?.[to]?.missing ?? []));
					// t7：换后全图字面量预检（防御纵深）—— 缺项走既有 WorkflowValidationError 通道，条目零变更。
					const swapped = swapInpaintChain(graph, { to, kind: meta.kind, bindings: meta.bindings, meta, switchedBy: "manual", fromVariant: detected.variant, objectInfo: probe.objectInfo });
					if (swapped.applied !== true) throw new WorkflowValidationError(swapped.problems.join("；"));
					const overridden = devEntry === true;
					let graphFile = null;
					let outTags = swapped.tags;
					let outBindings = swapped.bindings;
					if (overridden === true) {
						/* dev 条目只读：图与绑定落进用户数据区的覆盖记录（store/dev-overrides/<name>.json），
						   dev/ 里那份夹具一个字节不动；list / get / graphOf 从此按覆盖回答，再点一次换链
						   就在覆盖上继续迭代，action:"reset" 撤销。defaults / settings / order 原样继承 dev 行。 */
						try {
							const written = wfStore.setChainOverride(name, {
								kind: meta.kind,
								graph: swapped.graph,
								bindings: swapped.bindings,
								defaults: meta.defaults ?? {},
								tags: swapped.tags,
								inpaintChain: swapped.chain,
								inpaintMask: swapped.maskStamp === undefined ? null : swapped.maskStamp,
								settings: meta.settings ?? null,
								order: meta.order,
								baseUpdatedAt: meta.updatedAt ?? null,
							});
							graphFile = written.file;
							outTags = written.record.tags;
							outBindings = written.record.bindings;
						} catch (error) {
							throw new Error(`换链结果写不进开发通道覆盖记录：${error instanceof Error ? error.message : String(error)}`);
						}
					} else {
						// 用户数据区那条目：照旧走 store 的 save（它自己会再跑一遍校验，坏绑定进不了盘）。
						const saved = wfStore.save({
							name,
							kind: meta.kind,
							graph: swapped.graph,
							bindings: swapped.bindings ?? [],
							defaults: meta.defaults ?? {},
							tags: swapped.tags,
							inpaintChain: swapped.chain,
							inpaintMask: swapped.maskStamp === undefined ? undefined : swapped.maskStamp,
						});
						graphFile = saved.file;
						outTags = saved.tags;
						outBindings = saved.bindings;
					}
					sendJson(res, 200, {
						name,
						kind: meta.kind,
						switched: true,
						from: detected.variant,
						to,
						chain: swapped.chain,
						tags: outTags,
						notes: swapped.notes,
						bindings: outBindings,
						overridden,
						graphFile,
					});
				} catch (error) {
					// 与 save / outpaint-chain 那两个 catch 同一口径：客户端可修正的 400，其余 500。
					const status = (error instanceof WorkflowValidationError) || (error instanceof SettingsValidationError) ? 400 : 500;
					sendError(res, status, error instanceof Error ? error.message : String(error));
				}
			},
		}),
	);

	/* 1.0.3 需求③: 检测这台 ComfyUI 上局部重绘两套蒙版处理链所需节点的可用性，并拼好可复制的安装指令。
	   body 可空（可选 {graph} 仅用来对照字面量缺口；项目归类只看 /object_info 里类在不在场）。复用
	   inpaintChainProbe 的单次 /object_info 读数（不另开 fetch）：不可达 ⇒ 502 + definitive:false（绝不判缺，
	   读不到不等于没装）；可达 ⇒ 200 + 三项目各缺哪些类 + comfy-core 缺哪些类。非本机地址附「服务不在本地」提示。 */
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/node-check`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res);
				if (parsed === null) return;
				const graph = parsed?.graph !== null && typeof parsed?.graph === "object" && !Array.isArray(parsed.graph) ? parsed.graph : null;
				const baseUrl = chainBaseUrl(config, settings);
				const probe = await inpaintChainProbe(config, settings, graph);
				const report = nodeKitProjectReport(probe.objectInfo);
				const instructionText = nodeCheckInstructionText(baseUrl);
				if (probe.ok !== true) {
					sendJson(res, 502, {
						ok: false,
						definitive: false,
						baseUrl,
						kits: probe.kits ?? null,
						projects: report.projects,
						coreMissing: [],
						instructionText,
						note: probeUnreachableSentence(probe.reason),
					});
					return;
				}
				const note = report.coreMissing.length > 0
					? `这几类是 ComfyUI 自带节点，缺失请升级 ComfyUI：${report.coreMissing.join("、")}。`
					: null;
				sendJson(res, 200, {
					ok: true,
					definitive: report.definitive,
					baseUrl,
					kits: probe.kits,
					projects: report.projects,
					coreMissing: report.coreMissing,
					instructionText,
					note,
				});
			},
		}),
	);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/graph`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res);
				if (parsed === null) return;
				const name = parsed?.name;
				if (typeof name !== "string" || name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				const stored = wfStore.get(name);
				if (stored !== null) {
					const graph = wfStore.graphOf(name);
					if (graph === null) {
						sendError(res, 404, `stored workflow '${name}' has no readable graph file (expected ${join(wfStore.dir, stored.file)})`);
						return;
					}
					// The panel opens this route when it edits one entry, so it gets the
					// same family/slots the list route publishes — one derivation, no
					// second place that can disagree about what an entry can take.
					sendJson(res, 200, {
						name: stored.name,
						kind: stored.kind,
						source: isDevChannelEntry(wfStore, stored.name) ? "dev" : "store",
						family: detectFamily({ name: stored.name, kind: stored.kind, graph }),
						slots: deriveSlots(graph, stored.bindings),
						// SPEC per-workflow megapixel / 重抽数 (0.6.0 需求⑦): the editor opens THIS route
						// for one entry, so it gets the same two settings answers the list route publishes
						// (raw override + effective {mp,count,source}) instead of re-deriving them — the
						// checkbox can then show the stored state and the current number in one fetch.
						settingsRaw: stored.settings ?? null,
						settingsEffective: effectiveEntrySettings(settings, config ?? {}, stored),
						// SPEC 0.6.2 (t30): the editor route carries the same bypass answer the list route
						// publishes — derived from this graph, so the panel can grey out the chain's knobs
						// while the user is looking at this one entry (null = no rewrite chain).
						rewriteBypass: rewriteBypassEntryFields(graph).rewriteBypass,
						graph,
					});
					return;
				}
				sendError(res, 404, `no stored workflow named '${name}'`);
			},
		}),
	);

	/* ---- SPEC-workflow-tags.md §2: drag/reorder writes order = (index + 1) * 10 ---------- */
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/order`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res);
				if (parsed === null) return;
				const kind = kindOrError(parsed?.kind);
				if (kind === null) {
					sendError(res, 400, `kind must be one of ${WORKFLOW_KINDS.join(" | ")}`);
					return;
				}
				if (!Array.isArray(parsed?.names)) {
					sendError(res, 400, "names must be an array of workflow names");
					return;
				}
				const updated = [];
				const ignored = [];
				parsed.names.forEach((name, index) => {
					const meta = typeof name === "string" ? wfStore.get(name) : null;
					if (meta !== null && meta.kind === kind) {
						const next = wfStore.updateMeta(name, { order: (index + 1) * ORDER_STEP });
						if (next === null) ignored.push(name);
						else updated.push({ name, order: next.order });
						return;
					}
					if (typeof name !== "string" || meta === null || meta.kind !== kind) {
						// unknown name, or a stored entry of ANOTHER kind — never drag it into this kind page
						ignored.push(typeof name === "string" ? name : String(name));
						return;
					}
				});
				sendJson(res, 200, { kind, updated, ignored });
			},
		}),
	);

	/* ---- SPEC-workflow-tags.md §2a: rename (graph + skill follow) ----------------------- */
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/rename`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res); // §2a: the payload is tiny → MAX_BODY_BYTES
				if (parsed === null) return;
				const from = parsed?.from;
				const to = parsed?.to;
				if (typeof from !== "string" || from === "" || typeof to !== "string" || to === "") {
					sendError(res, 400, "from and to are required");
					return;
				}
				if (!NAME_RE.test(to)) {
					sendError(res, 400, `to must match ${NAME_RE} (letters/digits start, then letters/digits/._-, max 64)`);
					return;
				}
				try {
					const renamed = wfStore.renameEntry(from, to);
					if (renamed === null) {
						if (wfStore.get(to) !== null) sendError(res, 409, `workflow '${to}' already exists`);
						else sendError(res, 404, `no stored workflow '${from}'`);
						return;
					}
					sendJson(res, 200, renamed);
				} catch (error) {
					sendError(res, 500, error instanceof Error ? error.message : String(error));
				}
			},
		}),
	);

	/* ---- SPEC-workflow-tags.md §2a: tags / order without touching the graph ------------- */
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/meta`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res);
				if (parsed === null) return;
				const name = parsed?.name;
				if (typeof name !== "string" || name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				try {
					// SPEC per-workflow megapixel / 重抽数 (0.6.0 需求⑦): `settings` is the third
					// partial-patch field of this route — the body may carry tags / order / settings and
					// any field it omits keeps its stored value. `settings: null` clears the override
					// (the entry goes back to following the global settings); an out-of-window or
					// malformed one is refused by lib/settings.js and answers 400 naming the value, and
					// a `tts` entry can never acquire an override here at all.
					const meta = wfStore.updateMeta(name, { tags: parsed?.tags, order: parsed?.order, settings: parsed?.settings });
					if (meta === null) {
						sendError(res, 404, `no stored workflow '${name}'`);
						return;
					}
					sendJson(res, 200, storeRow(wfStore, meta, config, settings));
				} catch (error) {
					if (error instanceof WorkflowValidationError || error instanceof SettingsValidationError) sendError(res, 400, error.message);
					else sendError(res, 500, error instanceof Error ? error.message : String(error));
				}
			},
		}),
	);

	/* ---- SPEC-workflow-tags.md §4: prompt-skill file (GET / POST / POST delete) --------- */
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/skill`,
			handler: async (req, res) => {
				if (req.method === "GET") {
					const query = new URL(req.url ?? "", "http://localhost");
					const name = query.searchParams.get("name") ?? "";
					if (name === "") {
						sendError(res, 400, "name is required");
						return;
					}
					const skill = wfStore.getSkill(name);
					if (skill === null) {
						sendError(res, 404, `no skill for workflow '${name}'`);
						return;
					}
					// `content` is the assignment's field name, `text` the SPEC's — answer both
					sendJson(res, 200, { name: skill.name, kind: skill.kind, path: skill.path, text: skill.text, content: skill.text });
					return;
				}
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				// §4: a skill body can outgrow the graph cap, so it gets its own one
				const parsed = await readJsonBody(req, res, MAX_SKILL_BODY_BYTES);
				if (parsed === null) return;
				const name = parsed?.name;
				if (typeof name !== "string" || name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				const kind = parsed?.kind === undefined ? null : kindOrError(parsed.kind);
				if (parsed?.kind !== undefined && kind === null) {
					sendError(res, 400, `kind must be one of ${WORKFLOW_KINDS.join(" | ")}`);
					return;
				}
				const text = parsed?.text ?? parsed?.content;
				if (typeof text !== "string") {
					sendError(res, 400, "text must be a string");
					return;
				}
				try {
					const meta = wfStore.get(name);
					if (meta === null) {
						sendError(res, 404, `no stored workflow '${name}'`);
						return;
					}
					if (kind !== null && kind !== meta.kind) {
						sendError(res, 400, `工作流 "${name}" 是 kind=${meta.kind}，请求要 kind=${kind}`);
						return;
					}
					const written = wfStore.putSkill(name, text);
					if (written === null) {
						sendError(res, 404, `no stored workflow '${name}'`);
						return;
					}
					sendJson(res, 200, { name: written.name, kind: written.kind, path: written.path, bytes: written.bytes });
				} catch (error) {
					if (error instanceof WorkflowValidationError) sendError(res, 400, error.message);
					else sendError(res, 500, error instanceof Error ? error.message : String(error));
				}
			},
		}),
	);

	/* ---- 0.8.6 需求④: preset skill file probe (GET) and import (POST) --------------------
	 * A card with no skill of its own asks the public mirror for one written for its MODEL FAMILY
	 * (kind + family, the family field the panel already shows), so the user gets the guidance
	 * without hand-uploading a file. Naming convention (fixed):
	 *     <base>presets/skills/<kind>/<family>.md
	 * The base comes from settings (presetSkillBaseUrl) or DSH_COMFYUI_PRESET_BASE and defaults to
	 * the public mirror — overridable because the offline test suite injects a local fake server
	 * and must never reach the network.
	 * Failure policy is deliberate: a 404, an unreachable host and a timeout are all the SAME kind
	 * of answer ("no preset for this card"), never a 500. A probe that errors is a normal state of
	 * the drawer, not a plugin fault.
	 * t13 (R3) adds refusals BEFORE any socket opens: a family the mirror publishes nothing for
	 * (blank) short-circuits, and a base pointing at loopback / private / link-local / a userinfo URL
	 * / a non-http scheme is refused with a reason. Nothing here changed the shape of a SUCCESS: the
	 * success reply still carries {available:true, kind, family, sourceUrl, bytes}. */
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/skill/preset`,
			handler: async (req, res) => {
				if (req.method !== "GET" && req.method !== "HEAD") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const query = new URL(req.url ?? "", "http://localhost");
				const name = query.searchParams.get("name") ?? "";
				if (name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				const meta = wfStore.get(name);
				if (meta === null) {
					sendError(res, 404, `no stored workflow '${name}'`);
					return;
				}
				const target = presetTargetOf(wfStore, settings, meta);
				/* F4: an unidentified family never reaches the network. The mirror publishes nothing for
				   `blank`, so the honest answer is available:false — decided before a DNS lookup and
				   before a socket, and in the SAME reply shape as any other "no preset" so the client
				   still renders one template. */
				const unpublished = presetFamilyShortCircuit(target.family);
				if (unpublished !== null) {
					sendJson(res, 200, {
						available: false,
						kind: target.kind,
						family: target.family,
						sourceUrl: target.sourceUrl,
						bytes: 0,
						reason: unpublished,
					});
					return;
				}
				const fetched = await fetchPresetFile(target.sourceUrl);
				if (fetched.ok !== true) {
					// `bytes: 0` keeps the reply shape identical on both branches (the client renders one template)
					sendJson(res, 200, {
						available: false,
						kind: target.kind,
						family: target.family,
						sourceUrl: target.sourceUrl,
						bytes: 0,
						reason: fetched.reason,
					});
					return;
				}
				sendJson(res, 200, {
					available: true,
					kind: target.kind,
					family: target.family,
					sourceUrl: target.sourceUrl,
					bytes: fetched.bytes,
				});
			},
		}),
	);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/skill/import-preset`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res, MAX_SKILL_BODY_BYTES);
				if (parsed === null) return;
				const name = parsed?.name;
				if (typeof name !== "string" || name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				const overwrite = parsed?.overwrite === true;
				const meta = wfStore.get(name);
				if (meta === null) {
					sendError(res, 404, `no stored workflow '${name}'`);
					return;
				}
				/* 409 BEFORE the network: an entry that already has a skill is a decision the user has
				   to make, and refusing early also means a refused call never spends a round-trip. */
				if (meta.skill !== null && overwrite !== true) {
					sendJson(res, 409, {
						error: `工作流 "${name}" 已有技能文件 ${meta.skill}（要覆盖请传 overwrite:true）`,
						path: meta.skill,
						kind: meta.kind,
					});
					return;
				}
				const target = presetTargetOf(wfStore, settings, meta);
				const unpublished = presetFamilyShortCircuit(target.family);
				if (unpublished !== null) {
					/* F4, import side: same rule as the probe, answered with the status this route already
					   uses for "there is no preset for this family" (404), so the client keeps rendering
					   one failure template instead of learning a new one. */
					sendJson(res, 404, {
						error: `预设技能导入失败：${unpublished}`,
						available: false,
						kind: target.kind,
						family: target.family,
						sourceUrl: target.sourceUrl,
						reason: unpublished,
					});
					return;
				}
				const fetched = await fetchPresetFile(target.sourceUrl);
				if (fetched.ok !== true) {
					/* The failure carries its own status now: upstream 404 ⇒ 404, a body that is not a
					   preset at all (F5: empty / whitespace-only) ⇒ 400, and everything network-shaped —
					   unreachable, timed out, a source the host gate refused, an oversize answer ⇒ 502.
					   The old code answered 502 for everything but a 404; the 400 branch is NEW and only
					   fires on the new refusal, so no existing caller's status changes. */
					sendJson(res, fetched.routeStatus ?? 502, {
						error: `预设技能导入失败：${fetched.reason}`,
						available: false,
						kind: target.kind,
						family: target.family,
						sourceUrl: target.sourceUrl,
						reason: fetched.reason,
					});
					return;
				}
				try {
					/* setSkill is the ONLY write path here: it re-runs the UTF-8 and size refusals, applies
					   the store's own normalization, creates skills/<kind>/<name>.md when the entry has no
					   skill yet, and points the entry's `skill` field at it (index.json update). */
					const written = wfStore.putSkill(name, fetched.text);
					if (written === null) {
						sendError(res, 404, `no stored workflow '${name}'`);
						return;
					}
					sendJson(res, 200, {
						ok: true,
						name: written.name,
						kind: written.kind,
						path: written.path,
						bytes: written.bytes,
						family: target.family,
						sourceUrl: target.sourceUrl,
						overwritten: overwrite && meta.skill !== null,
					});
				} catch (error) {
					if (error instanceof WorkflowValidationError) sendError(res, 400, error.message);
					else sendError(res, 500, error instanceof Error ? error.message : String(error));
				}
			},
		}),
	);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/skill/delete`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res);
				if (parsed === null) return;
				const name = parsed?.name;
				if (typeof name !== "string" || name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				const { found, deleted } = wfStore.delSkill(name);
				if (!found) {
					sendError(res, 404, `no skill for workflow '${name}'`);
					return;
				}
				// §4 + the t6 contract: deleting twice is not an error, it just reports nothing left
				sendJson(res, 200, { deleted: name, removed: deleted });
			},
		}),
	);
}

/* ------------------------------------------------------------------ */
/* asset store routes (SPEC-assets.md §5)                              */
/* ------------------------------------------------------------------ */
