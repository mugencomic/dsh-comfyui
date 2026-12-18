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
import { GENERIC_IMAGE_NOTE, MULTI_IMAGE_NOTE, REWRITE_BYPASS_NOTE, WORKFLOW_KINDS, multiImageEntryFields } from "./workflows.js";

/** The same window the catalogue uses, so `slots` never reads wider than the catalogue's own
    `slots:` line. `slotNames` is deliberately NOT capped: this tool exists precisely to give
    the full truth the truncated catalogue label hides. */
export const INSPECT_SLOTS_LIMIT = 20;

/** Selection order per kind — smallest `order` first, name as tie-break: the exact rule
    workflowsCatalogSection prints and pickWorkflow resolves the ★ default from (lib/pick.js §3).
    Kept as its own helper so the tool cannot quietly disagree with the catalogue about which
    entry an omitted `workflow` resolves to. */
function orderedCandidates(store, kind) {
	return candidatesFor(store, kind).sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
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
 *   skill, skillPath, mainImageSized, settingsRaw, settingsEffective, rewriteBypass }.
 *   `skill` is the store-relative POSIX path of the entry's prompt-skill file (or null) and
 *   `skillPath` its absolute path — 0.5.0 真机 m03486: the model must be able to SEE that a
 *   workflow carries a skill, otherwise it cannot know it should read the file before drawing.
 *   `mainImageSized` (T3, 0.6.0) is the same boolean the catalogue's ` [基于主图尺寸]` marker and the
 *   panel row read — true means the entry's width/height come from the input image / a resize chain,
 *   so it cannot deliver a user-requested output size; `mainImageSizeNote` (the Chinese sentence)
 *   rides along only when true.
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
			const skill = typeof row.skill === "string" && row.skill !== "" ? row.skill : null;
			const mainImageSized = row.mainImageSized === true;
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
				// T3: straight from storeRow's graph read — one verdict per entry, three surfaces.
				mainImageSized,
				...(mainImageSized ? { mainImageSizeNote: row.mainImageSizeNote } : {}),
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
	const ttsEntries = new Map(candidatesFor(wfStore, "tts").map((candidate) => [candidate.name, candidate.entry]));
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
