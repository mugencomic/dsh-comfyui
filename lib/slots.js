/**
 * lib/slots.js — the one place that answers "what can this workflow actually
 * take?" (root cause of requirement 12).
 *
 * A stored entry exposes its parameters in two independent ways, and they do
 * not agree:
 *   - `bindings`  ({ node, input, ph }) write params[ph] straight into a node
 *     widget. Most store graphs carry NO {{placeholders}} at all (krea2-t2i,
 *     minimax-h3-video, qwen21-edit4slot) — bindings are their whole surface.
 *   - `{{placeholders}}` in the graph, discovered by extractPlaceholders().
 *     injectPlaceholders() replaces them, and applyBindings() then overwrites
 *     any widget a binding also points at — so a ph bound AND templated is one
 *     slot, not two.
 *
 * Anything the tool passes that is not in that union is dropped in total
 * silence: applyBindings() skips unbound ph, and the leftover check in
 * lib/runtime.js only reports ph that the graph templated but the call did not
 * supply (the opposite direction). So `aspectRatio: "16:9"` against a krea2
 * entry today reaches ComfyUI as a no-op and the user gets the pinned 1:1
 * pixel values with no warning. Slots + the aspectRatio pre-flight in
 * lib/runtime.js turn that silence into an error.
 *
 * Slot order is the author-facing order: bound ph in bindings order (first
 * binding per ph wins), then templated-but-unbound ph in discovery order. That
 * is what the panel highlights, what the catalogue prints, and what the error
 * message names — one list, three consumers.
 *
 * NOT COVERED (deliberate, so the fix stays cheap): a value hard-typed into a
 * widget with neither a binding nor a placeholder is invisible here. That is a
 * per-entry authoring problem, not something the server can read reliably.
 */

import { extractPlaceholders } from "./workflows.js";

/**
 * deriveSlots(graph, bindings) -> [{ ph, node, input }]
 * Bound entries carry the node id / input name they write to; templated-but-
 * unbound ph keep their place at the tail with node/input = null, so a caller
 * can tell "this slot exists but nothing is wired to it" from "no such slot".
 *
 * `graph` may be the parsed object OR the serialized JSON text: pick.js hands the
 * runtime a JSON string (and injectPlaceholders works on that text too), while
 * the store routes hold the parsed object. extractPlaceholders walks either, so
 * both give the same slot list.
 */
export function deriveSlots(graph, bindings) {
	const slots = [];
	const seen = new Set();
	for (const b of Array.isArray(bindings) ? bindings : []) {
		const ph = typeof b?.ph === "string" ? b.ph : "";
		if (!ph || seen.has(ph)) continue;
		seen.add(ph);
		slots.push({ ph, node: b.node ?? null, input: b.input ?? null });
	}
	if (typeof graph === "string" || (graph !== null && typeof graph === "object")) {
		for (const ph of extractPlaceholders(graph)) {
			if (seen.has(ph)) continue;
			seen.add(ph);
			slots.push({ ph, node: null, input: null });
		}
	}
	return slots;
}

/** Just the ph names, in slot order. */
export function slotNames(slots) {
	return (Array.isArray(slots) ? slots : []).map((slot) => slot?.ph).filter(Boolean);
}

/**
 * slotsLabel(slots, limit) -> "prompt, width, height, …"
 * Used by the system-prompt catalogue (kept short: prompt cost is per request)
 * and by the aspectRatio error (where the limit is generous, because the user
 * needs the full truth). `…` marks truncation, never a guessed name.
 */
export function slotsLabel(slots, limit = 8) {
	const names = slotNames(slots);
	if (!names.length) return "(no slots)";
	if (names.length <= limit) return names.join(", ");
	return `${names.slice(0, limit).join(", ")}…`;
}

/**
 * 0.8.6 R6 (t16 需求6): append the multi-image ladder — `image_name5` … `image_name8` —
 * to the slots a marked edit entry already has. The existing entries are copied in their
 * current order (manual bindings first, then template discovery), so a legacy entry that
 * only wired image_1..4 keeps those four exactly where the panel showed them and simply
 * gains the names the marked node can now accept. Names already present are never repeated.
 */
export function appendImageSlotNames(slots, max) {
	const out = (Array.isArray(slots) ? slots : []).map((slot) => ({ ...slot }));
	const have = new Set(out.map((slot) => slot?.ph).filter(Boolean));
	const limit = Number.isInteger(max) ? Math.max(0, Math.min(max, 8)) : 0;
	for (let n = 1; n <= limit; n += 1) {
		const ph = n === 1 ? "image_name" : `image_name${n}`;
		if (have.has(ph)) continue;
		have.add(ph);
		out.push({ ph, node: null, input: null });
	}
	return out;
}
