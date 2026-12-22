/**
 * lib/families.js — card-family detection (t1 server half).
 *
 * WHY: the client workflow panel renders one glass card per workflow entry and
 * needs a picture that is guaranteed to exist. Guessing an image per entry is
 * hopeless, so every entry collapses onto exactly one family key and the
 * artwork is addressed by that key: GET /comfyui/card-art?family=<key> (see
 * lib/routes/card-art.js). `FAMILIES` is therefore the shared contract between
 * detectFamily(), the route's allowlist and the shipped cards/<key>.webp set —
 * add a family and you add the key here, its token rules below, and the file.
 *
 * Detection order is deliberate:
 *   1. the entry NAME first — it is what the user typed, it is the label the
 *      card has to match, and it costs nothing;
 *   2. the graph's node class_type prefixes second — the fallback for names that
 *      say nothing ("my-t2i-v3") but that plainly load a Flux / LTXV / MiniMax
 *      stack;
 *   3. "blank" otherwise — the neutral glass card, never a 404 and never a guess.
 *
 * `kind` is accepted and deliberately IGNORED: an image entry and an edit entry
 * of the same model get the same card. A caller that wants per-kind artwork asks
 * for a different route, not a different family.
 *
 * Two matching levels, because names are written both ways ("z-image" AND
 * "z image" AND "zimageturbo"):
 *   - SEGMENT level — the name split on non-alphanumerics. A token matches when
 *     the segment equals it, or is the token plus a DIGITS-ONLY tail ("qwen2",
 *     "qwen21", "krea2", "ltx2"). The digit-tail restriction is what keeps
 *     "animation-helper" out of the anima card.
 *   - JOINED level — the whole name with separators removed, matched as a
 *     prefix. Safe for compound tokens that are not English words ("zimage",
 *     "indextts", "minimax"), deliberately NOT enabled for "anima", and the only
 *     way "index-tts" (segments "index" + "tts") resolves without letting a bare
 *     "index" name claim the tts card.
 *
 * KNOWN BLIND SPOTS (documented, because they are cheap to live with and
 * expensive to fully eliminate):
 *   - a MISLEADING NAME wins over the graph: an entry named "anima-sketch" that
 *     actually runs Qwen gets the anima card (the name is checked first);
 *   - the first rule with any hit wins, so a compound name mentioning two
 *     families ("flux-krea-distill") takes the family that comes earlier in
 *     NAME_RULES — here krea2, not flux;
 *   - a mixed graph resolves by node count with ties in FAMILIES order, so a
 *     Krea workflow that happens to carry one Flux node is still krea2 — but a
 *     graph that wires half of Flux and half of Qwen picks whichever has more;
 *   - `zimage` never matches a name whose "z" is separated by more than nothing
 *     after joining is applied? No: joined removes separators, so "z image" and
 *     "z-image" both reach "zimage…". The real gap is a name like "turbo-z" that
 *     never contains the token at all → falls back to the graph, then blank.
 */

// 0.6.2 M1：moss ＝「MOSS 图像」家族（moss_image 模型 / LoRA，官方模板以
// TextEncodeMOSSImageEdit 为特征；家族 key 就是卡面文件名 cards/moss.webp）。
// moss 排在 qwen 之前：MOSS 的 CLIP 是 qwen3.5 系，按节点计数极易平手，
// 平手按本数组顺序裁决 ⇒ moss 必须在前，否则官方模板（1 枚 TextEncodeMOSSImageEdit
// ＋ qwen 系 CLIP）会被判成 qwen。不含 moss 节点的图，平手裁决逐字不变。
// 0.9.9：seedvr ＝「SeedVR 高清放大」家族（SeedVR2Preprocess / SeedVR2PostProcessing /
// SeedVR2VideoUpscaler 这一支；卡面 cards/seedvr.webp）。追加在 blank 之前，
// 其余各族的相对顺序一字未动 ⇒ 不含 seedvr 的平手裁决逐字不变。
export const FAMILIES = ["moss", "qwen", "flux", "krea2", "zimage", "anima", "minimax-h3", "ltx2-3", "index-tts", "seedvr", "blank"];

/**
 * Name rules in MATCH ORDER — the first family with any hit wins, so the
 * compound / most specific spellings come first ("indextts" before anything
 * that could trip on "tts", "zimage" before image-ish noise). `tokens` match a
 * whole name segment (digits-only tail allowed); `joinedPrefixes` match the
 * separator-free name as a prefix and are reserved for tokens that cannot be
 * mistaken for an English word.
 */
const NAME_RULES = [
	{ family: "index-tts", tokens: [], joinedPrefixes: ["indextts"] },
	{ family: "minimax-h3", tokens: ["minimax", "hailuo"], joinedPrefixes: ["minimax", "hailuo"] },
	{ family: "zimage", tokens: ["zimage"], joinedPrefixes: ["zimage"] },
	{ family: "krea2", tokens: ["krea"], joinedPrefixes: ["krea"] },
	{ family: "ltx2-3", tokens: ["ltx"], joinedPrefixes: ["ltx"] },
	{ family: "moss", tokens: ["moss"], joinedPrefixes: ["moss", "mossimage"] },
	{ family: "qwen", tokens: ["qwen"], joinedPrefixes: ["qwen"] },
	{ family: "flux", tokens: ["flux"], joinedPrefixes: ["flux"] },
	{ family: "anima", tokens: ["anima"], joinedPrefixes: [] },
	// 0.9.9：SeedVR 一族名字里几乎总带数字尾巴（seedvr2 / seedvr2_7b / seedvr2-video），
	// 靠 segmentHit 的「token＋纯数字尾巴」命中；joinedPrefixes 同值，是为了
	// 「seedvr2video」这种连写名也能配上卡面（seedvr 不是英文词，不会被误伤）。
	{ family: "seedvr", tokens: ["seedvr"], joinedPrefixes: ["seedvr"] },
];

/**
 * Graph class_type prefixes, most specific first. The graph is only scanned when
 * the name says nothing, so a false positive here is a wrong card rather than a
 * wrong answer to the user — but the order still decides a mixed graph's tie.
 */
const CLASS_PREFIXES = [
	// 0.6.2 M1：MOSS 官方模板的文本编码器类名自带 MOSS，必须排在 qwenimage 之前——
	// 同一张图里的 CLIP 是 qwen3.5 系，谁先命中就谁拿票。
	["textencodemossimage", "moss"],
	["moss", "moss"],
	["qwenimage", "qwen"],
	["indextts", "index-tts"],
	["minimax", "minimax-h3"],
	["zimage", "zimage"],
	["krea", "krea2"],
	["ltxv", "ltx2-3"],
	["flux", "flux"],
	["anima", "anima"],
	// 0.9.9：SeedVR 全家桶的类名都以 SeedVR 开头（SeedVR2Preprocess /
	// SeedVR2PostProcessing / SeedVR2VideoUpscaler / SeedVR2 *）。放在末尾：
	// 这条前缀与上面任何一条都不重叠，所以既有图的类名判定逐字不变。
	["seedvr", "seedvr"],
];

/**
 * 0.6.2 M1：「签名类名」——图里出现就直接定性，不参与投票。MOSS 的官方模板以
 * TextEncodeMOSSImageEdit 为特征，而它的骨干是 qwen3.5 系：同一张 MOSS 图里带
 * qwen 前缀的节点常常比 MOSS 节点多，只按票数会把 MOSS 判成 qwen。这份名单只有
 * MOSS 一条，其余各族（含 0.9.9 新加的 seedvr）的判定路径逐字不变
 * （tests/verify-moss-family.mjs 冻结这条）。
 * 名单若加长，按 FAMILIES 的顺序排（平手由 FAMILIES 裁决，不依赖 graph 的键序）。
 */
const DECISIVE_CLASS_PREFIXES = [["textencodemossimage", "moss"]];

/** Lowercase name split on every non-alphanumeric run (["qwen2.1"] -> ["qwen2","1"]). */
function nameSegments(name) {
	return String(name ?? "")
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean);
}

/** Segment hit: exact token, or token + a digits-only tail ("qwen2", "krea2", "ltx2"). */
function segmentHit(segment, tokens) {
	for (const token of tokens) {
		if (segment === token) return true;
		if (segment.startsWith(token) && /^[0-9]+$/.test(segment.slice(token.length))) return true;
	}
	return false;
}

/** Family of one node class_type, or null. */
function familyOfClassType(classType) {
	const cls = String(classType ?? "").toLowerCase();
	for (const [token, family] of CLASS_PREFIXES) {
		if (cls.startsWith(token)) return family;
	}
	return null;
}

/** Tally every graph node's family and return the winner (or null when nothing matches). */
function familyFromGraph(graph) {
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) return null;
	const decided = new Set();
	for (const node of Object.values(graph)) {
		const cls = String(node !== null && typeof node === "object" ? node.class_type : "").toLowerCase();
		for (const [token, family] of DECISIVE_CLASS_PREFIXES) {
			if (cls.startsWith(token)) decided.add(family);
		}
	}
	for (const family of FAMILIES) {
		if (decided.has(family)) return family;
	}
	const counts = new Map();
	for (const node of Object.values(graph)) {
		const family = node !== null && typeof node === "object" ? familyOfClassType(node.class_type) : null;
		if (family === null) continue;
		counts.set(family, (counts.get(family) ?? 0) + 1);
	}
	if (counts.size === 0) return null;
	// Highest node count wins; ties follow FAMILIES order, so the answer never
	// depends on how the graph object happened to be keyed.
	let best = null;
	let bestCount = 0;
	for (const family of FAMILIES) {
		const count = counts.get(family) ?? 0;
		if (count > bestCount) {
			best = family;
			bestCount = count;
		}
	}
	return best;
}

/**
 * detectFamily({ name, kind, graph }) -> a key of FAMILIES.
 * `kind` is ignored on purpose (see the header). Never throws, never returns
 * null: an unrecognised workflow is "blank", which still ships an artwork file.
 */
export function detectFamily({ name, kind, graph } = {}) {
	void kind;
	const segments = nameSegments(name);
	const joined = segments.join("");
	for (const rule of NAME_RULES) {
		if (rule.tokens.length > 0 && segments.some((segment) => segmentHit(segment, rule.tokens))) return rule.family;
		if (joined !== "" && rule.joinedPrefixes.some((prefix) => joined.startsWith(prefix))) return rule.family;
	}
	return familyFromGraph(graph) ?? "blank";
}
