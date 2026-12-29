/**
 * lib/inspect.js — the read-only capability answer behind the `comfy_inspect` tool.
 *
 * Why a tool for this at all: the model-facing catalogue prints at most
 * CATALOG_SLOTS_LIMIT slot names per entry and never prints an entry's `defaults`, so a
 * model that is not sure whether an entry binds `aspect_ratio` / `width` / `video1` has
 * nothing to consult. The real-device log this answers shows the cost of guessing: a call
 * with `aspectRatio` against an entry whose pixels are pinned, then a hand-picked `size`,
 * then an entry the user never named — three wrong guesses where one read-only query would
 * have settled it. So the rule the tool description and the parameter-discipline prompt
 * section state is: query before guessing.
 *
 * The derivation is not re-implemented here. `storeRow` (lib/routes/workflows.js) is the row
 * the panel already serves — it carries `family`, `slots` in authoring order, `defaults`,
 * `order`, `tags` and the two-pass badges, computed by exactly the code the run path uses —
 * and slotsLabel/slotNames (lib/slots.js) render the slot list. The catalogue and this tool
 * therefore cannot disagree about what an entry takes.
 *
 * Read-only by construction: no socket, no POST to ComfyUI, no artifact, no store write, no
 * tmp/ touch. The only IO is the graph read `storeRow` already does (the same read the
 * catalogue makes per entry, cached there but re-read here — this runs on one explicit call,
 * not on every prompt assemble).
 *
 * @module dsh-comfyui/lib/inspect
 */

import { join } from "node:path";

import { candidatesFor } from "./pick.js";
import { storeRow } from "./routes/workflows.js";
import { appendImageSlotNames, slotNames, slotsLabel } from "./slots.js";
import { languagesOfEntry } from "./voices.js";
import { GENERIC_IMAGE_NOTE, MASK_COLOR_NODE_CLASS, MULTI_IMAGE_NOTE, REWRITE_BYPASS_NOTE, RESIZE_MODE_NAMES, RESIZE_PH, RESIZE_TARGET_CLASSES, WORKFLOW_KINDS, classifyResizeNodes, maskColorAnswer, multiImageEntryFields } from "./workflows.js";

/** The same window the catalogue uses, so `slots` never reads wider than the catalogue's own
    `slots:` line. `slotNames` is deliberately NOT capped: this tool exists precisely to give
    the full truth the truncated catalogue label hides. */
export const INSPECT_SLOTS_LIMIT = 20;

/**
 * 0.9.11 质量词门控（t9，用户在 0.9.10 验收后复测里确认的方案）：质量词（`masterpiece` /
 * `high quality` 这一类）是 **flux 一族**的调法，不是通用调法。0.9.10 需求② 把这句话写死在
 * comfy_generate / comfy_edit / comfy_inpaint 的 `prompt` 参数描述里，于是 minimax-h3、qwen、krea2
 * 这些家族也被要求塞质量词（本机 store 里那几条 image/edit 条目恰恰都不是 flux）。现在静态描述里
 * 那句删了，改成【按条目】下发：只有 family === "flux" 且 kind ∈ PROMPT_QUALITY_KINDS 的条目带
 * `promptQualityNote`。outpaint / video / tts / upscale 一族都不给 —— 那几类的提示词另有自己的口径
 * （扩图按「外扩那块该出现什么」写、视频另有回执口径），加质量词只会污染它们。
 *
 * 这只是【提示】，不是改写：插件不动调用方交来的 prompt 一个字符（0.9.10 需求② 当初就是教模型自己
 * 写进去，0.9.11 只是把「教谁」收窄到真正吃这一套的家族）。family 来自 storeRow → detectFamily
 * （lib/families.js），所以 comfy_inspect、面板与选型不可能各说一套；复合名按 lib/families.js 的顺序
 * 归族（`flux-krea-distill` 归 krea2 ⇒ 不给这句）。
 */
export const PROMPT_QUALITY_NOTE = "flux 家族（flux.1 / flux2 / kontext 这一族）的提示词要带常见质量词，如 masterpiece、high quality。这句只对【本条目】生效；别的家族（minimax-h3 / qwen / krea2 …）不要自己加质量词。";
export const PROMPT_QUALITY_FAMILIES = Object.freeze(["flux"]);
export const PROMPT_QUALITY_KINDS = Object.freeze(["image", "edit", "inpaint"]);

/** 这条条目该不该带质量词提示。不带就返回 null ⇒ 调用方按条件展开，一个键都不加
    （没有该字段的条目，查询结果与 0.9.10 逐字节一致，既有 needle 钉不受影响）。
    family / kind 都做 trim + 小写归一（store 里本来就存小写，归一只是不让大小写把门漏掉）；
    缺值 / 近似名（flux.1、flux dev、krea2-flux）一律不放行 —— 宁可少发一句，不猜。 */
export function promptQualityNoteOf(family, kind) {
	const fam = typeof family === "string" ? family.trim().toLowerCase() : "";
	if (!PROMPT_QUALITY_FAMILIES.includes(fam)) return null;
	const kd = typeof kind === "string" ? kind.trim().toLowerCase() : "";
	if (!PROMPT_QUALITY_KINDS.includes(kd)) return null;
	return PROMPT_QUALITY_NOTE;
}

/**
 * v1.0.1 R2（t5 F-01..F-04 之后重写）：maskColor 那一句的文案。四件事缺一不可：
 *  ① 颜色写进哪一枚节点的哪一格 —— 绑定行【自己指的】那一枚，不是「排序第一枚」（F-04）；
 *  ② 这个值从哪一档读来（entry-defaults / graph-literal），或那一格为什么交不出颜色
 *    （cell-unusable + detail 说清真状态）；
 *  ③ 这一行绑定是作者存的还是插件读侧补的（bindingSource === "backfilled" ⇒ 明说面板要重绑/重存一次才看得见，
 *    不然卡片显示「没绑」、面板说「已绑」这类分裂又回来了）；
 *  ④ 要改色该动哪里，以及 mask_color 出现在 slots 里只代表【绑定】—— 没有任何 comfy_* 工具收这个参数。
 * F-03 的硬边界：任何一态都不得端出一个兜底颜色值。节点自带的 "0, 0, 0" 只在解释里提（那是节点自己的行为），
 * 绝不当作这条条目的读数；captain 的裁定是「默认值跟随工作流实际 color」，不是「没有就填黑」。
 * t18 (t10 F-1/F-2/F-3) 再加三条硬口径：⑤ 这一句按【条目自己的 kind】起头（自动绑只对 kind=inpaint 跑，别的
 *    kind 只有面板手绑才会有那一行，一律说成「局部重绘条目」就是又一句假话）；⑥ pinned-unparsable 那一态按插件
 *    【实际做的事】说：空串 / 非字符串的钉法插件挡在写值前，非空但不是颜色的字符串【原样写下去】，报错的是
 *    DrawMaskOnImage 那个节点本身（ComfyUI 侧 float() 解析）—— 只保留「不会退回图里原本那个颜色」这半句是真的；
 * ⑦ 那一格写的是数字 / 布尔时是 non-string 态（带它自己的拼法），绝不是「那一格是空的」。
 */
const MASK_COLOR_CELL_PROSE = {
	placeholder: "那一格现在写的是 {{...}} 占位符，不是颜色",
	blank: "那一格现在是空的",
	"non-string": "那一格写的不是字符串（数字 / 布尔这类），而那一格要的是字符串颜色",
	wired: "那一格由上游连线供给（颜色归连线那头，不由这一格决定）",
	"missing-node": "绑定指向的节点已经不在图里了",
	"class-mismatch": "绑定指向的节点已经不是画蒙版那一枚（class_type 变了）",
	"rewrite-cut": "那一枚节点落在插件会剪掉的提示词改写链里（提交前它会被删掉，它的颜色不是这一发的颜色）",
	"no-input": "绑定指向的节点上没有那一格",
	"graph-unreadable": "图读不出这一格",
	opaque: "那一格不是可写的标量",
};

export function maskColorNoteOf(maskColor = null, kind = "") {
	if (maskColor === null || typeof maskColor !== "object") return "";
	const cell = `#${maskColor.node ?? "?"}.${maskColor.input ?? "color"}`;
	/* t10 F-3：头部按条目自己的 kind 说。自动绑定只对 kind=inpaint 跑（lib/workflows.js 的 autoBind R19b），
	   词表却是同一份、面板对别的 kind 也允许【手绑】mask_color ⇒ kind=edit 手绑的条目被说成「局部重绘条目」
	   是把条目身份说错了。非 inpaint 有这一行 ⇒ 必然是手绑的（读侧回填只对 inpaint 跑），那一句也敢说。 */
	const kindName = typeof kind === "string" ? kind.trim().toLowerCase() : "";
	const head = kindName === "inpaint"
		? `这条局部重绘条目把画蒙版的标记颜色绑成了 ph=mask_color（${MASK_COLOR_NODE_CLASS} ${cell}；那一格收的是字符串，写法 "r, g, b" 或 "#RRGGBB"）。`
		: `这条 kind=${kindName === "" ? "?" : kindName} 条目把画蒙版节点（${MASK_COLOR_NODE_CLASS}）的标记颜色绑成了 ph=mask_color（${cell}；那一格收的是字符串，写法 "r, g, b" 或 "#RRGGBB"；自动绑只对 kind=inpaint 跑，这一行是面板上手绑的）。`;
	let body;
	if (maskColor.source === "entry-defaults") {
		body = `当前生效值 ${JSON.stringify(maskColor.value)}，来源 entry-defaults：面板「默认值」里钉的 mask_color —— 运行期插件经既有绑定通道原样写进 ${cell}，图里原来那个 color 会被它覆盖。要改色就在面板里改这条的 mask_color 默认值。`;
	} else if (maskColor.source === "graph-literal") {
		body = `当前生效值 ${JSON.stringify(maskColor.value)}，来源 graph-literal：面板没有钉 mask_color 默认值，这就是 ${cell} 自己写的字面值（值来自这条工作流自己，插件不挑颜色）。要改色：在面板给这条的「默认值」里钉 mask_color，运行期会经绑定通道覆盖它。`;
	} else {
		const detail = String(maskColor.detail ?? "unparsable");
		const why = detail === "unparsable"
			? `${cell} 现在写的是 ${JSON.stringify(maskColor.cellText ?? "")}，那不是那一格认得的写法（要 "r, g, b" 或 "#RRGGBB"）`
			: detail === "pinned-unparsable"
				? `面板「默认值」里钉的 mask_color 是 ${JSON.stringify(maskColor.cellText ?? "")}，那不是 ${cell} 认得的写法（要 "r, g, b" 或 "#RRGGBB"）：不会退回图里原本那个颜色（钉了值就轮不到它）。这一发【死在哪】按钉法分两种，别混成一句「插件会拒」：钉的是空串或非字符串 ⇒ 插件在写绑定值那一步就把它挡下；钉的是非空、但不是颜色的字符串 ⇒ 插件原样写进 ${cell}（它只挡空串/非字符串，不替节点验颜色），报错的是 ${MASK_COLOR_NODE_CLASS} 那个节点本身——它在 ComfyUI 侧按逗号分段做 float() 解析`
				: (`${MASK_COLOR_CELL_PROSE[detail] ?? `${cell} 现在交不出颜色`}${detail === "non-string" && maskColor.cellText !== undefined ? `（那一格现在写的是 ${maskColor.cellText}）` : ""}`);
		body = `绑定在，但这个字段【读数不是颜色，是状态】：${why}。这里不给你一个兜底色值（那个节点自带的默认色是它自己的行为，不是这条条目的读数，插件不替它兜底）：这一发要么在该节点上报错、要么按它自己的默认走。修法：在面板给这条工作流的「默认值」里钉 mask_color（按那一格的拼法写，如 "0, 0, 255" 或 "#FF0000"），或在编辑器里把颜色写进 ${cell}。`;
	}
	const backfill = maskColor.bindingSource === "backfilled"
		? "这一行绑定不在条目存下来的 bindings 里，是插件读侧按图补的（autoBind 只在保存/重绑时写盘）：要在面板绑定表里看见它、或直接改它，请把这条重新绑定 / 重存一次。"
		: "";
	return `${head}${body}${backfill}注意：slots 里出现 mask_color 只说明这一格有【绑定】，没有任何 comfy_* 工具收 mask_color 参数 —— 别在任何 comfy_* 调用里传它（comfy_inpaint 也不例外）。`;
}

/** Selection order per kind — smallest `order` first, name as tie-break: the exact rule
    workflowsCatalogSection prints and pickWorkflow resolves the ★ default from (lib/pick.js §3).
    Kept as its own helper so the tool cannot quietly disagree with the catalogue about which
    entry an omitted `workflow` resolves to. */
function orderedCandidates(store, kind) {
	/* 开发通道条目（source=dev）只给设置页/本地执行兜底看，不对模型曝光。 */
	return candidatesFor(store, kind, { includeDev: false }).sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * inspectWorkflows(store, config, { kind, workflow }) -> { kind, workflow, count, autoDefaults, entries }
 *
 * - `kind` narrows to one kind ("" / undefined = every kind); an unknown kind is an error
 *   rather than an empty result, because the caller is about to choose a tool from it.
 * - `workflow` narrows to one entry name (exact match).
 * - `entries` is in selection order per kind, so `entries[0]` of a kind is what an omitted
 *   `workflow` parameter resolves to — also mirrored in `autoDefaults` for the queried kinds.
 * - each entry: { name, kind, family, slots, slotNames, defaults, order, tags, twoPass,
 *   skill, skillPath, settingsRaw, settingsEffective, rewriteBypass }. Conditional fields ride
 *   with the entry the way `rewriteBypassNote` / `multiImageNote` / `inpaintLandingNote` do — an
 *   entry that gets no note gets no key at all. 0.9.11 t9 adds `promptQualityNote`, gated by
 *   promptQualityNoteOf: only a family "flux" entry of kind image/edit/inpaint carries it.
 *   `skill` is the store-relative POSIX path of the entry's prompt-skill file (or null) and
 *   `skillPath` its absolute path — 0.5.0 真机 m03486: the model must be able to SEE that a
 *   workflow carries a skill, otherwise it cannot know it should read the file before drawing.
 *   There is no `mainImageSized` field any more (0.9.8 需求①): an entry used to be REPORTED as
 *   size-uncontrollable when its width/height arrived from an image-size chain, which left the caller
 *   with nothing to do but pick another entry. That recognition is gone — such an entry now gets a
 *   forced `width`/`height` binding on the node consuming the size (lib/workflows.js
 *   `requiredEditSizeBindings`), so the size stays a knob the caller can turn.
 *   `settingsRaw` / `settingsEffective` (T4, 0.6.0) are the same two answers the panel row and the
 *   catalogue read: the entry's stored megapixel / 重抽数 override verbatim (`null` = absent = follow
 *   the global settings) and the resolved {mp, count, source} for this entry's kind. Pass
 *   `settingsStore` (the settings store) so the global half resolves through the same resolvers the
 *   run path uses; without it the numbers fall back to the raw config values, which is still the
 *   same precedence, just unclamped.
 *
 * @param {{kind?: string, workflow?: string, settingsStore?: object|null}} [options]
 */
export function inspectWorkflows(store, config = {}, { kind, workflow, settingsStore = null } = {}) {
	const wantedKind = typeof kind === "string" && kind !== "" ? kind : null;
	if (wantedKind !== null && !WORKFLOW_KINDS.includes(wantedKind)) {
		throw new Error(`unknown kind "${wantedKind}" (expected one of: ${WORKFLOW_KINDS.join(" / ")})`);
	}
	const wantedName = typeof workflow === "string" && workflow !== "" ? workflow : null;
	const kinds = wantedKind === null ? [...WORKFLOW_KINDS] : [wantedKind];
	const entries = [];
	const autoDefaults = {};
	for (const kindOfQuery of kinds) {
		const candidates = orderedCandidates(store, kindOfQuery);
		if (candidates.length > 0) autoDefaults[kindOfQuery] = candidates[0].name;
		for (const candidate of candidates) {
			if (wantedName !== null && candidate.name !== wantedName) continue;
			if (candidate.entry === undefined || candidate.entry === null) continue;
			const row = storeRow(store, candidate.entry, config, settingsStore);
			/* `multiImageGeneric` is deliberately not part of the public row (storeRow strips it);
			 * inspect re-derives the one hint it needs from the same graph the row was built from. */
			const multiImageInfo = row.multiImageInput === true
				? multiImageEntryFields(store.graphOf(candidate.name), candidate.entry.kind ?? kindOfQuery)
				: { multiImageGeneric: false };
			/* 0.9.10 R1: 这条工作流【用哪个缩放档、那一档真的能收哪些参数】。读的是 storeRow 已经读过的那张
			   图（不额外 IO 语义，只是再解析一次），所以 comfy_inspect 与 autoBind 的 R23 不可能各说一套：
			   每一行的 `supported` / params 上的 `autoPh` 就是提交时真会写的东西。识别不到的节点根本不出现在
			   这个数组里（与 autoBindExcluded 的既有口径一致：识别失败 = 不绑，不是 throw）。只在非空时加这个
			   键 ⇒ 没有缩放节点的条目，查询结果与 0.9.9 逐字节一致。 */
			let resizeNodes = [];
			try {
				resizeNodes = classifyResizeNodes(store.graphOf(candidate.name) ?? {}, { kind: row.kind ?? kindOfQuery });
			} catch {
				resizeNodes = [];
			}
			/* v1.0.1 R2: 这条局部重绘条目【画蒙版用哪个颜色】。读的还是 storeRow 那张图（不新开 IO），判的也是
			   lib/workflows.js 那一处识别（autoBind R19b 绑的就是同一枚行），所以 comfy_inspect 与面板、运行期不可能
			   各说一套。t5 F-01/F-02 之后这个字段是【绑定门控】的：bindings 里没有 ph=mask_color 那一行、也补不出来
			   ⇒ 整字段不出，面板钉的 mask_color 默认值也不会被当成「在读的值」报出去（运行期靠绑定行才写值，没有
			   那一行就什么都不写）。bindings 交 storeRow 那份 effective（旧条目已由 withMaskColorBinding 补过一行），
			   storedBindings 另交 candidate.entry 那份【存进 store 的】原绑定 —— 两份一比就知道那一行是作者绑的还是
			   插件读侧补的（maskColor.bindingSource），note 里必须说出来，不然用户会以为面板绑定表里看得见。
			   F-03 之后没有「节点自带默认」那一档：那一格空着 / 写的是非法串 / 是 {{...}} 占位符 / 由上游连线供给，
			   一律 source="cell-unusable" + detail 说清真状态，绝不端一个兜底色值。条件展开 ⇒ 其余条目与 1.0.0 逐字节一致。 */
			const maskColor = maskColorAnswer(store.graphOf(candidate.name) ?? null, {
				kind: row.kind ?? kindOfQuery,
				bindings: row.bindings ?? [],
				storedBindings: candidate.entry?.bindings ?? [],
				defaults: row.defaults ?? {},
			});
			const skill = typeof row.skill === "string" && row.skill !== "" ? row.skill : null;
			/* 0.9.11 t9: 质量词按条目下发（门是 family==="flux" × kind ∈ image/edit/inpaint）。
			   family 就是 storeRow 那一枚，与面板/选型同源，所以这句不会跟 detectFamily 漂。 */
			const promptQualityNote = promptQualityNoteOf(row.family, row.kind);
			/* 0.8.6 R6: a marked multi-image entry accepts image_name5..8 on top of whatever the
			 * graph already bound. The existing slots keep their order — this only appends names. */
			const slotList = row.multiImageInput === true ? appendImageSlotNames(row.slots, row.imageSlotMax) : row.slots;
			entries.push({
				name: row.name,
				kind: row.kind,
				family: row.family,
				slots: slotsLabel(slotList, INSPECT_SLOTS_LIMIT),
				slotNames: slotNames(slotList),
				defaults: row.defaults ?? {},
				order: row.order,
				tags: row.tags ?? [],
				twoPass: row.twoPass === true,
				// T4 (0.6.0): same two answers as the panel row and the catalogue's [mp= count=]
				// fragment, so a model choosing an entry or predicting a draw sees exactly what the
				// run path will use. `settingsRaw` is verbatim (null = absent = follow the global
				// settings); `settingsEffective` is {mp, count, source:"entry"|"global"} for this kind.
				// A null mp is "this kind has no megapixel figure" (lib/settings.js kindTakesEntryMp:
				// outpaint sizes off the base image, tts has no pixels) — not "unset, so pick one".
				settingsRaw: row.settingsRaw ?? null,
				settingsEffective: row.settingsEffective ?? null,
				rewriteBypass: row.rewriteBypass ?? null,
				...(row.rewriteBypass ? { rewriteBypassNote: REWRITE_BYPASS_NOTE } : {}),
				/* 0.9.11 t9: 质量词只在该族该 kind 的条目上出现（条件展开 ⇒ 其余条目的查询结果与
				   0.9.10 逐字节一致）。comfy_inspect 的模型可见文本按条打印这一句（index.js 的
				   inspectEntryRenderText），非 flux 条目一个字符都不多。 */
				...(promptQualityNote === null ? {} : { promptQualityNote }),
				...(resizeNodes.length > 0
					? {
						resizeNodes,
						// 三句话把这张表读法端给模型：填哪几枚 ph、值从哪来、别自己编枚举。
						resizeNote: `这条工作流的像素缩放档见 resizeNodes：能自动绑的 ph 在每行的 supported 里（${RESIZE_PH.join(" / ")}，另加 kind=upscale 复用的 target_mp / target_mult / target_short）。算法与模式的合法取值【按这条图里那个节点自己】列在 params[].options（不同 class 拼法不同，别跨节点照抄）；模式也可以用中性名 ${RESIZE_MODE_NAMES.join(" / ")}，插件按该节点的表翻回它自己的字面值。七个通用缩放 class：${RESIZE_TARGET_CLASSES.join(" / ")}。`,
					}
					: {}),
				/* 0.8.6 R6 (t16 需求6): the marker rides with the entry so a model that omitted
				 * `workflow` still learns it may pass image_name/image_name2..8; the note says how
				 * many the plugin will wire and which numbering the family uses. */
				...(row.multiImageInput === true
					? {
						multiImageInput: true,
						imageSlotMax: row.imageSlotMax,
						multiImageNote: multiImageInfo.multiImageGeneric === true ? GENERIC_IMAGE_NOTE : MULTI_IMAGE_NOTE,
					}
					: {}),
				/* 0.9.6 需求①: 插件把这条普通编辑图增链成了扩图条目。两个键都是条件展开（没增链的条目
				 * 一个键都不加 ⇒ 查询结果与 0.9.5 逐字节一致）。note 是给模型的三句话：外补参数写进哪个
				 * 节点、撤销归谁、图上其它边没动。数据来自 index 记录（storeRow 透传），不重读图 ——
				 * 作者自带画板的条目没有这份元数据，也不会带 [已增链为扩图] 标记。 */
				...(row.outpaintChain
					? {
						outpaintChain: row.outpaintChain,
						outpaintChainNote: `这条扩图条目的画板链是插件在保存时注入的（画板 ${row.outpaintChain.boardClass} #${row.outpaintChain.boardId}，档位 ${row.outpaintChain.level}）：pad_* 与外补颜色写进的就是这个节点，画板之后才是条件/采样链。撤销只删插件注入的那几个节点、把改过的那条边原样接回去（元数据里的 edges 记着原接线）。颜色参照、对比图、拼图这类边仍接在原始主图上，没有被改。`,
					}
					: {}),
				/* 0.9.6 需求②: 局部重绘条目的蒙版落点（storeRow 算好，注入过的按元数据说、没注入的现认）。
				 * 条件展开：非 inpaint 条目或没有落点的条目不加 inpaintLandingNote ⇒ 查询结果与 0.9.5
				 * 逐字节一致。note 是给模型的三件事：蒙版进哪条边、按什么极性读、mask 参数该交什么。 */
				...(row.inpaintLanding
					? {
						inpaintLanding: row.inpaintLanding,
						...(row.inpaintLanding.detected === true
							? {
								inpaintLandingNote: `这条局部重绘条目的蒙版从 #${row.inpaintLanding.node}.${row.inpaintLanding.input} 进图，按 ${row.inpaintLanding.channel ?? "red"} 通道读：白（255）= 要重绘、黑 = 不动。蒙版必须是与原图同像素尺寸的 PNG（插件不替你缩放），comfy_inpaint 的 mask 参数交盘上的绝对路径或面板已上传图的 image_name。${row.inpaintLanding.injected === true ? "这枚 LoadImageMask 是插件在保存时注入的（#dsh_inpaint_mask）：面板与路由当前都没有撤销按钮，保存时的 inpaintMask:false 只表示「这次不注入」，不会移除图上已经注入的那一枚。要换落点请在面板的编辑器里自己接线——内核里有一对成文的撤销（只删插件注入的这一枚、把原来那条蒙版边按元数据接回去），但 0.9.6 没有任何入口会调它，别对用户许诺撤销。" : "这个落点是条目作者自己的接线（插件没有注入任何节点，也不识别蒙版链、不剪链）。"}`,
							}
							: {
								inpaintLandingNote: "这条局部重绘条目没有蒙版落点：既没有 ph=mask_name 的绑定，也没有由 LoadImage 的 MASK 出口或 LoadImageMask 的原图出口喂着的蒙版输入。不要对它调 comfy_inpaint（提交会被拒），请在面板的编辑器里把蒙版源接上，或重存一次让插件注入 LoadImageMask。",
							}),
						...(row.inpaintMask ? { inpaintMask: row.inpaintMask } : {}),
					}
					: {}),
				/* v1.0.1 R2: 这条局部重绘条目【画蒙版用哪个颜色】—— 只在它真有（或被读侧补出）那一行绑定时出现
				 * （条件展开 ⇒ 其余条目的查询结果与 1.0.0 逐字节一致）。文案在 maskColorNoteOf：绑定优先点那一格、
				 * 三态各自的说法、那一格交不出颜色时按真实状态说（F-03：绝不端兜底色）、backfilled 那一态也要披露。
				 * 值本身永远来自这条工作流自己，插件不挑颜色（m00002 裁定）。文案按【条目自己的 kind】起头（t10 F-3：别的 kind 手绑那一行时不得说成「局部重绘条目」），pinned-unparsable 按插件【实际做的事】说（t10 F-1：空串 / 非字符串才挡在写值前，非空但不是颜色的字符串原样写下去、由那个节点在 ComfyUI 上报错），那一格写的是数字 / 布尔走 non-string 态并带它自己的拼法（t10 F-2）。 */
				...(maskColor === null
					? {}
					: {
						maskColor,
						maskColorNote: maskColorNoteOf(maskColor, row.kind ?? kindOfQuery),
					}),
				// SPEC 0.6.2 (t30): `rewriteBypass` is the same answer the panel row and the catalogue's
				// ` [含改写链，运行时旁路]` marker read — null when this entry has no prompt-rewrite chain
				// (nothing is cut, the caller's prompt goes in as the author wired it), otherwise
				// { detected, reason, targets, chain, injected }: which node the run re-hangs `prompt` on,
				// which nodes it deletes, and the id of the node it hangs the text on. It answers from the
				// graph, exactly like the run time decides, so the tool and the generation can never
				// disagree about whether a chain is being bypassed.
				skill,
				skillPath: skill === null || typeof store?.dir !== "string" ? null : join(store.dir, skill),
			});
		}
	}
	const out = {
		kind: wantedKind ?? "all",
		workflow: wantedName ?? "",
		count: entries.length,
		autoDefaults,
		entries,
	};
	if (wantedName !== null && entries.length === 0) {
		const names = kinds.map((one) => orderedCandidates(store, one).map((candidate) => candidate.name)).flat();
		out.note = names.length === 0
			? `no stored workflow for ${wantedKind === null ? "any kind" : `kind=${wantedKind}`}: configure one in the ComfyUI 工作流 panel before drawing`
			: `no stored entry named "${wantedName}"${wantedKind === null ? "" : ` under kind=${wantedKind}`}; names in the store right now: ${names.join(", ")}`;
	}
	return out;
}

/**
 * 0.5.0 真机 m02125: for every kind=tts entry, attach the languages its engine node can speak
 * (`languages` = human labels, `languageCodes` = stable codes). The graph read and the /object_info
 * parse are lib/voices.js's, so the catalogue answer and the form's refusal cannot disagree about
 * what a workflow supports. Read-only, and a failure only adds `languagesNote` — it never fails the
 * whole query (a comfy_inspect that answers nothing because ComfyUI is down would be worse).
 */
export async function attachTtsLanguages(result, { wfStore, baseUrl, opts = {} } = {}) {
	if (result === null || typeof result !== "object" || !Array.isArray(result.entries)) return result;
	if (wfStore === undefined || wfStore === null) return result;
	const ttsEntries = new Map(candidatesFor(wfStore, "tts", { includeDev: false }).map((candidate) => [candidate.name, candidate.entry]));
	for (const entry of result.entries) {
		if (entry === null || typeof entry !== "object" || entry.kind !== "tts") continue;
		const meta = ttsEntries.get(entry.name);
		if (meta === undefined) continue;
		const info = await languagesOfEntry(wfStore, meta, baseUrl, opts);
		entry.languages = (info.languages ?? []).map((row) => row.label);
		entry.languageCodes = (info.languages ?? []).map((row) => row.code);
		if (info.ok === false) entry.languagesNote = info.error ?? "读不到语种清单";
	}
	return result;
}
