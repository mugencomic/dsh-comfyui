import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createWorkflowStore } from "./workflows.js";
/* 0.9.6 T9 V1（修复轮 4）：投影要原样带出两份保存期凭据，键名只有一份出处，所以按常量引：
   inpaintMask（局部重绘「增蒙版入口」的落点凭据，lib/runtime.js:4244 的回执读它）与
   outpaintChain（扩图「增链」凭据）。两个模块都只依赖 lib/outpaint.js，不引 pick.js ⇒ 无环。 */
import { INPAINT_MASK_META_KEY, withInpaintDenoiseBinding, withMaskColorBinding } from "./inpaint.js";
import { OUTPAINT_CHAIN_META_KEY } from "./outpaint.js";
/* 0.9.5 #19：兜底 store 的落点从包目录搬到数据目录（apply() 注入的那枚仍是正主）。 */
import { resolveDataDir, storeDirFor } from "./data-dir.js";
import { isDevChannelEntry } from "./dev-channel.js";

/* Workflow selection: the GUI store (store/index.json) is the ONLY registry. The profile
   Config.workflows list was deprecated on 2026-11-18 (lib/workflow-migrate.js imports its
   entries once at startup); nothing in this module reads it any more.

   Two granularities, and the difference matters (SPEC-workflow-tags.md §3-3 vs §3-4): an entry NAME
   is matched as a substring of the prompt (filenames are not prose: "用 qwen2.1 出图" has to hit the
   entry literally called qwen2.1 even though the "." splits it), while a TAG is matched on word
   boundaries — tagsHit() splits prompt and tag into word tokens and requires an ASCII tag to equal a
   whole token or a run of consecutive tokens (Han-bearing tags stay containment, since Chinese has no
   spaces). The substring rule for tags is what the t4 contract asked for and what the field then
   punished: entry qwen2.1 is tagged ["UI","透明通道"], and "ui" is a substring of buildings /
   circuitry / circuit, so an unrelated prompt picked qwen2.1 over the ★ entry the user had put first.
   Do not "simplify" tagsHit back to includes().

    Division of labour (2026-11-19, t7): the model is told — in the catalogue footer, the WORKFLOW_PARAM
    description and the comfyui:parameters section — to compare the user's request with each entry's name and
    tags and PASS `workflow` when one of them fits in MEANING (a flat-icons request vs an entry tagged UI is a
    judgement only the model can make). This module's own name/tag matching is the backstop for the turns when
    the model stays silent, nothing more. Two consequences to keep: the explicit-name short circuit in
    pickWorkflow returns before any matching happens, so a named entry is never re-routed by a better tag
    score; and a name that does not exist throws with the available list instead of falling through to the ★
    default — a silent fallback would turn an invented name into invisible routing and make the selection
    unreproducible from the transcript. */

const BUNDLE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
let storeOverride = null;
/** apply() injects the shell's store instance; a direct caller gets an equivalent one. */
export function setWorkflowStore(store) {
	storeOverride = store ?? null;
}
let storeCache = null;
function storeOf() {
	/* 0.9.5 #19：兜底实例指数据目录（storeDirFor(resolveDataDir(...))），不再指包目录里的 store/ ——
	   包目录会被宿主更新整目录替换（真机 pnpm 装卸日志实证），写在那里的用户数据随升级蒸发。 */
	return storeOverride ?? (storeCache ??= createWorkflowStore(storeDirFor(resolveDataDir({ bundleDir: BUNDLE_DIR }).dir)));
}

export function resolveWorkflowFile(file, sessionCwd) {
	if (isAbsolute(file)) return file;
	const candidates = [resolve(sessionCwd, file), resolve(BUNDLE_DIR, file)];
	for (const candidate of candidates) if (existsSync(candidate)) return candidate;
	return candidates[0];
}


export async function loadWorkflow(entry, sessionCwd) {
	let text = entry.json ?? "";
	if (text === "") {
		const path = resolveWorkflowFile(entry.file ?? "", sessionCwd);
		try {
			text = await readFile(path, "utf8");
		} catch (cause) {
			throw new Error(`cannot read workflow file "${entry.file}" (resolved: ${path}): ${cause instanceof Error ? cause.message : cause}`);
		}
	}
	let graph;
	try {
		graph = JSON.parse(text);
	} catch (cause) {
		throw new Error(`workflow "${entry.name}" is not valid JSON: ${cause instanceof Error ? cause.message : cause}`);
	}
	if (graph === null || typeof graph !== "object" || Array.isArray(graph)) {
		throw new Error(`workflow "${entry.name}" must be a ComfyUI API-format object (node id -> {class_type, inputs})`);
	}
	return graph;
}


/**
 * Name stems an unqualified prompt is matched against (SPEC-workflow-tags.md §3: "用 qwen 画猫"
 * must hit the entry literally named `qwen2.1`). A stored name is a filename, so the human word
 * inside it is what the prompt actually contains: the whole name, its first path-ish token, and
 * that token's alphabetic prefix. Stems shorter than MIN_NAME_STEM ("1", "v2") are dropped —
 * they would match almost every prompt.
 */
const MIN_NAME_STEM = 3;
function nameStems(name) {
	const raw = String(name ?? "").toLowerCase();
	const first = raw.split(/[^a-z0-9]+/).find((token) => token !== "") ?? "";
	const alpha = /^[a-z]+/.exec(first)?.[0] ?? "";
	const stems = /* @__PURE__ */ new Set();
	if (raw.length >= MIN_NAME_STEM) stems.add(raw);
	for (const token of raw.split(/[^a-z0-9]+/)) {
		if (token.length >= MIN_NAME_STEM) stems.add(token);
	}
	if (alpha.length >= MIN_NAME_STEM) stems.add(alpha);
	return [...stems];
}

/** Word tokens of one lowercased string, in document order: each Han ideograph is its own token (so
    a Chinese phrase is a contiguous run) and Latin letters/digits/"_" stay together. Exported: the
    tests and the panel want to see the exact granularity the matcher uses rather than guess at it. */
const TOKEN_RE = /[\u4e00-\u9fff\u3400-\u4dbf]|[a-z0-9_]+/g;
export function tokensOf(text) {
	return String(text ?? "").toLowerCase().match(TOKEN_RE) ?? [];
}

/**
 * 【0.8.1 需求 2.3 起 DEPRECATED：不参与选型，禁止接回 pickWorkflow】
 *
 * 这个纯函数本体保留（连同 tests/ 里它的真值表），但 pickWorkflow 已经不再调用它 —— 0.8.1 用户原话:
 * 「这套命中机制早就该舍弃，不稳定也无法判语义」。历史上它是 SPEC-workflow-tags.md §3-4 的 tag 档:
 * 契约原本写的是「tag 小写后是 promptText 小写的子串即命中」，真机为此付过代价 —— 条目 qwen2.1 带
 * tags ["UI","透明通道"]，两个字母的 "ui" 是 `buildings`、`circuitry`、`circuit` 的子串，提示词
 * "cyberpunk buildings and glowing circuitry, neon UI design" 因此给 qwen2.1 记了一分、压掉了用户摆在
 * 面板第一位的 krea2-t2i；同一条提示词两次跑出两个条目（session-e12b670e：seq24 选 qwen2.1、seq40 选
 * krea2-t2i）。SPEC 在 2026-11-19 改成下面这条词边界规则来止血，0.8.1 则把整条决策路径删掉：
 * 未显式点名 workflow 时一律走 ★（最小 order），提示词文本不参与任何条目选择。
 *
 * 为什么留函数不留调用：词边界/中文按出现比这套粒度本身是自洽的（面板的标签字段、以后的语义工具都用
 * 得上），坏的是「拿用户自由文本去猜他要哪个条目」这个决策。tests/ 只增不减也要求真值表继续跑得动，
 * 所以这里保持导出。**任何人要把 tagsHit 重新接回选型，等于把上面那次真机事故重新装回去，不许。**
 *
 * 规则本身（现在只由测试与外部工具消费）：ASCII tag 必须等于一个完整词元（"ui" 命中 "neon UI design"，
 * 永不命中 `buildings`），多词 tag 必须是连续词元序列（"cinematic lighting" 命中 "…a cinematic lighting
 * portrait…"，词都在但顺序反了不算）；带汉字的 tag 保留纯包含（汉字没有词分隔，这是唯一可行的口径），
 * 代价是单字 tag（「通」）会计分，所以标签字段不该填单字。刻意不用「3 个字符以上才允许子串匹配」那种
 * 按长度的规则：标签字段是自由文本，同一条目可以同时带 "UI"、"透明通道"、"cinematic lighting"，
 * 长度分不出词组和短语，词元形状才能。
 */
export function tagsHit(tags, promptText) {
	const haystack = tokensOf(promptText);
	const rawPrompt = String(promptText ?? "").toLowerCase();
	// does `needles` appear as a contiguous run inside the prompt's token list?
	const tokenRun = (needles) => {
		for (let i = 0; i + needles.length <= haystack.length; i += 1) {
			let okRun = true;
			for (let k = 0; k < needles.length; k += 1) {
				if (haystack[i + k] !== needles[k]) {
					okRun = false;
					break;
				}
			}
			if (okRun) return true;
		}
		return false;
	};
	const matched = [];
	for (const tag of tags ?? []) {
		const norm = String(tag ?? "").trim().toLowerCase();
		if (norm === "") continue;
		const needles = tokensOf(norm);
		if (needles.length === 0) continue;
		if (needles.some((token) => /[^\x00-\x7f]/.test(token))) {
			// Han-bearing tag: containment on the raw text, and the reverse direction too — a prompt
			// that names only part of the phrase (「透明」 for tag 「透明通道」) still scores it.
			if (rawPrompt.includes(norm) || (norm.includes(rawPrompt) && rawPrompt.length >= 2)) matched.push(norm);
			continue;
		}
		// ASCII tag → one token or a consecutive token run. Punctuation splits tokens on both sides,
		// exactly alike, so the tag "photoreal-v2" scores on the prompt "photoreal v2".
		if (tokenRun(needles)) matched.push(norm);
	}
	return matched;
}

/**
 * Selection for one kind: the stored catalogue (with tags / order / skill) — the store is the
 * whole registry since the profile `workflows:` list was deprecated (2026-11-18). Exported:
 * index.js renders the model-facing catalogue section from exactly these candidates, so what
 * the model reads is what selection actually uses.
 */
export function candidatesFor(wfStore, kind, { includeDev = true } = {}) {
	const out = [];
	for (const entry of wfStore.list()) {
		if (entry.kind !== kind) continue;
		if (!includeDev && isDevChannelEntry(wfStore, entry.name)) continue;
		out.push({ name: entry.name, order: entry.order, tags: entry.tags, source: "store", entry });
	}
	return out;
}

/**
 * @hook:pick-score — the selection rule lives here. Priority (0.8.1 需求 2.3 起只有三档):
 *   1. an explicit `workflow` name (error when unknown),
 *   2. prompt contains the entry's name stem  → smallest `order` among the hits,
 *   3. otherwise the entry with the smallest `order` — i.e. the top of the panel's list (★).
 * `promptText` 现在只用于第 2 档（用户在提示词里报出条目名），**不参与任何 tag/语义打分**：0.8.1 删掉了
 * 原来的 tag 档（SPEC-workflow-tags.md §3-4），因为「拿自由提示词猜条目」既不稳定也无法判语义，真机证据见
 * tagsHit 上方那段（同一条提示词两次跑出不同条目）。第 2 档刻意用 substring：条目名是文件名，文件名没有词
 * 边界，精确词元规则会拒掉「用 qwen2.1 出图」。
 *
 * 选型标记（F-37，真机 F-9d / t9 复核）照旧打在决策点上：`pickVia: "requested" | "name" | "default"`。
 * tag 档没了 ⇒ `pickTag` 这个键不再产生（lib/runtime.js 的 pickTagNote 因此恒不触发，留作 0.8.2 清理项，
 * 本卡不动 runtime.js）。标记仍打在决策点本身，不从错误文案反推；返回对象的其余字段
 * （name/kind/json/defaults/bindings/settings/tags/order/source）一个不动。0.9.6 T9 V1（修复轮 4）起，
 * 条目【带着】保存期凭据时额外原样带出 inpaintMask / outpaintChain 两个键（条件展开：没有凭据的条目根本不出现
 * 这两个键，上面那句「一个不动」对它们仍然成立，三套钉 pick 结果形状的测试因此不变红）。
 */
export function pickWorkflow(config, kind, requestedName, promptText = "", wfStore = storeOf()) {
	void config; // deprecated profile workflows list: kept in the signature for call-site stability only
	// available-workflow listing for error messages (kind annotated)
	const modelVisibleEntries = () => wfStore.list().filter((entry) => !isDevChannelEntry(wfStore, entry.name));
	const available = () => modelVisibleEntries().map((entry) => `${entry.name}:${entry.kind}(stored)`).join(", ") || "none";
	/* 0.8.1 需求 2.4 (真机: store 里 image_minimax_h3_image_t2i 存着 settings
	   {perWorkflow:true,mp:4,count:2}，跑出来仍是全局 0.6MP): 这里曾经只搬
	   name/kind/json/defaults/bindings/source 六个字段，把条目记录上的 settings 整层丢掉，于是
	   lib/runtime.js:1769 拿到的 entry 永远没有 settings —— sizeDefaultsOf(:2010) 把它交给
	   effectiveEntrySettings，后者的 entrySizeCountOverride(entry?.settings ?? null, kind) 读到 null，
	   条目级 mp/count 恒回退全局。settings 必须【原样】带上：store 的 list()/get() 已经按 kind 复核过它
	   (sanitizeEntrySettings：脏行读成 null 并 warn)，这里不再归一化、不丢字段，否则面板/inspect/运行时
	   三处读到的就不是同一份。tags/order 一并透传（同样是最小改动）：目录段与回执本来就展示它们，
	   选型阶段之外的人（twopass、回执、以后的调试）不必再去 store 里捞一遍。 */
	const storedEntry = (stored) => {
		const graph = wfStore.graphOf(stored.name);
		if (graph === null) throw new Error(`stored workflow "${stored.name}" has no readable graph file (expected ${join(wfStore.dir, stored.file)})`);
		/* v1.0.1 R2: 局部重绘那条链上，旧条目的 bindings 里也没有 mask_color 那一行（autoBind R19b 只在保存/重绑时写）。
		   面板「默认值」里钉的 mask_color 是靠绑定行才写进图的，所以运行侧的这份 effective bindings 必须照样补 ——
		   与 denoise 那处同一个理由、同一处补法（withMaskColorBinding 只补缺失那一行，不写盘；图里认不出那枚 color
		   就一行也不补）。补出来的 node/input 走的是 autoBind 那唯一一处识别口，与 comfy_inspect 读到的是同一枚节点。 */
		const bindings = stored.kind === "inpaint"
			? withMaskColorBinding(graph, withInpaintDenoiseBinding(graph, stored.bindings))
			: stored.bindings;
		// loadWorkflow's json-first path expects a JSON string, so the graph travels inline
		const projection = { name: stored.name, kind: stored.kind, json: JSON.stringify(graph), defaults: stored.defaults, bindings, settings: stored.settings ?? null, tags: stored.tags, order: stored.order, source: "store" };
		/* 0.9.6 T9 V1（2026-12-16，修复轮 4）：这两份保存期凭据以前和 0.8.1 需求 2.4 那次 settings 一样被投影整层丢掉。
		   后果是实打实的：lib/runtime.js:4244 生成回执里的 hostLanding（插件当初【改写的是哪条边】，H3 样例即 #2.masks）
		   读的就是 state.entry.inpaintMask.landing，投影不带这个键 ⇒ 生产路径恒 null，只有测试里自造 entry 才看得见
		   （T9 真机读数就是 null，见 docs/0.9.6-verification.md §4.2 V1）。outpaintChain 是同一形状的扩图凭据：
		   运行时目前还没读它，但「投影不带保存期凭据」这一类缺陷必须在这里一次性堵住，否则下一个读它的回执又静默 null。
		   为什么是【条件展开】而不是写 `?? null`：store 自己就是这份口径（lib/workflows.js:2578-2579 的
		   `...(chain === null ? {} : { outpaintChain: chain })`），没凭据的条目不该凭空多出这两个键；三套钉死 pick 结果
		   形状（键名清单）的测试也正是靠「不带就不出现」才继续绿。 */
		if (stored[INPAINT_MASK_META_KEY] !== undefined) projection[INPAINT_MASK_META_KEY] = stored[INPAINT_MASK_META_KEY];
		if (stored[OUTPAINT_CHAIN_META_KEY] !== undefined) projection[OUTPAINT_CHAIN_META_KEY] = stored[OUTPAINT_CHAIN_META_KEY];
		return projection;
	};
	/* F-37: additive marker — same object, one extra key. 0.8.1 需求 2.3 之后 tag 档不存在，
	   所以 pickTag 这个键彻底不再产生（不是「置空」，是根本不写），"没有 pickTag" 本身就是回执读的事实。 */
	const mark = (picked, via) => (picked === null ? null : { ...picked, pickVia: via });
	const take = (candidate) => {
		try {
			return storedEntry(candidate.entry);
		} catch (error) {
			console.warn(`[comfyui] ${error instanceof Error ? error.message : error}; falling back to the next match`);
			return null;
		}
	};
	if (requestedName !== undefined && requestedName !== "") {
		const stored = wfStore.get(requestedName);
		if (stored === null) throw new Error(`no stored workflow named "${requestedName}" (available: ${available()})`);
		if (stored.kind !== kind) throw new Error(`工作流 "${requestedName}" 是 kind=${stored.kind}，本工具要 kind=${kind}（可用: ${available()}）`);
		return mark(storedEntry(stored), "requested");
	}
	const haystack = String(promptText ?? "").toLowerCase();
	/* 开发通道条目（source=dev）不参与模型的自动选型，也不进入 comfy_inspect / 目录段：
	   用户 store 里只要还有该分类的条目，就只在用户条目里按 order/名字选；store 里这一分类完全为空时
	   才把开发通道条目当作本地执行兜底。显式 requestedName 不走这里（上面 wfStore.get 仍可命中 dev 条目）。 */
	const visibleCandidates = candidatesFor(wfStore, kind, { includeDev: false });
	const candidates = visibleCandidates.length > 0 ? visibleCandidates : candidatesFor(wfStore, kind);
	// SPEC §3-3: prompt names the entry (by its name or a stem of it) → topmost hit wins. Substring
	// on purpose here: an entry name is a filename, and a filename carries no word boundaries.
	const nameHits = candidates
		.map((candidate) => {
			const stems = nameStems(candidate.name).filter((stem) => haystack.includes(stem));
			return stems.length === 0 ? null : { candidate, longest: Math.max(...stems.map((stem) => stem.length)) };
		})
		.filter(Boolean)
		.sort((a, b) => a.candidate.order - b.candidate.order || b.longest - a.longest || (a.candidate.name < b.candidate.name ? -1 : 1));
	for (const hit of nameHits) {
		const picked = take(hit.candidate);
		if (picked !== null) return mark(picked, "name");
	}
	/* 0.8.1 需求 2.3（2026-11-27）：这里原来是一段按条目标签给提示词打分的档位（对每个候选逐条判标签是否
	   命中 promptText，再按命中标签总长排序，并列取最小 order）。整条删除，不是降权、不是兜底：用户明确要求
	   「这套命中机制早就该舍弃，不稳定也无法判语义」，真机反例是同一条提示词两次跑出不同条目
	   （session-e12b670e: seq24 选了带标签「UI」的 qwen2.1，seq40 选了面板第一位的 krea2-t2i），以及
	   「画面中不要带有UI」这类否定句被当成正向选型信号（0.8.1 勘探日志第 31 行:因此选了 qwen2.1，
	   而该条目不吃 aspectRatio，直接报错）。删除后的口径:未显式点名、提示词里也没报出条目名 ⇒ 一律取
	   最小 order 的 ★ 条目（用户在面板里亲手摆的顺序），pickVia="default"，且任何情况下都不再产出选型标签标记。
	   tagsHit/tokensOf 两个纯函数保留在上方（DEPRECATED 标注），tests 的真值表继续钉着它们的行为；
	   把它们重新接回选型 = 把上面那次真机事故装回去，不许。 */
	// SPEC §3-5: nothing matched — the top of the panel's list
	for (const candidate of [...candidates].sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
		const picked = take(candidate);
		if (picked !== null) return mark(picked, "default");
	}
	throw new Error(
		`no stored workflow of kind "${kind}" exists. Upload or save one in the ComfyUI 面板的工作流页签, or pass an existing \`workflow\` name. Available: ${available()}`,
	);
}
