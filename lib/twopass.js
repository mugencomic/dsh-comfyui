/*
 * lib/twopass.js — two-pass (stage-1 / stage-2) video workflow detection.
 *
 * Pure functions over a ComfyUI API-format graph (`{ id: { class_type, inputs } }`,
 * links are `[nodeId, slot]` arrays). No host, no fs, no network: the runtime
 * (SPEC-video-twopass.md §3–§4) feeds these a loaded graph and gets back the
 * stage-1 execution plan. See SPEC-video-twopass.md §2.
 */

/** Sampler entry points. Selectors/schedulers configure a sampler, they are not one. */
const SAMPLER_RE = /^(KSampler|KSamplerAdvanced|SamplerCustom|SamplerCustomAdvanced|H3TiledSampler)/;
const NOT_A_SAMPLER = /^(KSamplerSelect|SamplerSelect|SplitSigmas|BasicScheduler|SimpleScheduler|UNIPCanvas|ModelSampling|layers|RandomNoise)$/;

/** Latent-space upscalers — the marker that a graph refines its own first pass. */
const UPSCALER_RE = /(LatentUpscaler|LatentUpscale|UpscaleLatent)/;

/** Latent save/load classes (0.2.1). Matched as a substring because custom nodes ship
 *  prefixed variants (`LTXVSaveLatent`, `WanSaveLatent`, …) and a strict equality check
 *  silently reported `latentReserve: false` for them. */
const SAVE_LATENT_RE = /SaveLatent/i;
const LOAD_LATENT_RE = /LoadLatent/i;

/** Nodes that split/join the audio+video latent on the second pass. */
const AV_SPLIT_JOIN = new Set(["LTXVSeparateAVLatent", "LTXVConcatAVLatent"]);

/** Never swept by the orphan pass: these are outputs we deliberately keep in stage 1. */
const PROTECTED_CLASSES = new Set(["SaveLatent", "LoadLatent", "SaveImage", "SaveAnimatedWEBP", "PreviewImage", "SaveAudio", "VHS_VideoCombine", "VAEDecode", "VAEDecodeAudio", "ShowText", "easy saveImage", "easy saveText"]);

const classOf = (node) => (node && typeof node.class_type === "string" ? node.class_type : "");

/** Every input link of a node, as `{ key, from, slot }` (dotted keys stay whole). */
function inputLinks(node) {
	const out = [];
	const inputs = node && node.inputs;
	if (!inputs || typeof inputs !== "object") return out;
	for (const [key, value] of Object.entries(inputs)) {
		if (Array.isArray(value) && value.length >= 2 && (typeof value[0] === "string" || typeof value[0] === "number")) {
			out.push({ key, from: String(value[0]), slot: Number(value[1]) || 0 });
		}
	}
	return out;
}

/** adjacency: nodeId -> [{ to, key, slot }] for the whole graph. */
function buildGraph(graph) {
	const ids = [];
	const links = new Map();
	const consumers = new Map();
	for (const [rawId, node] of Object.entries(graph ?? {})) {
		if (!node || typeof node !== "object") continue;
		const id = String(rawId);
		ids.push(id);
		consumers.set(id, []);
	}
	for (const id of ids) {
		const list = [];
		for (const link of inputLinks(graph[id])) {
			if (!consumers.has(link.from)) continue;
			list.push(link);
			consumers.get(link.from).push({ to: id, key: link.key, slot: link.slot });
		}
		links.set(id, list);
	}
	return { ids, links, consumers };
}

/** Walk `start` through `adjacency` and collect everything reachable (excluding the seeds). */
function reachable(start, adjacency) {
	const seen = new Set(start);
	const queue = [...start];
	while (queue.length) {
		for (const next of adjacency.get(queue.shift()) ?? []) {
			const id = typeof next === "string" ? next : next.to ?? next.id;
			if (id === undefined || seen.has(id)) continue;
			seen.add(id);
			queue.push(id);
		}
	}
	seen.delete(undefined);
	return seen;
}

/** Numeric-first ordering so "the second sampler" is stable across node-id shapes. */
function byNodeId(a, b) {
	const na = Number(a);
	const nb = Number(b);
	if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
	return String(a) < String(b) ? -1 : 1;
}

/**
 * Decide whether a graph is a two-pass workflow and which nodes belong to which pass.
 *
 * @param {Record<string, any>} graph ComfyUI API graph
 * @returns {{
 *   twoPass: boolean,
 *   stage1Sampler: string | null,
 *   stage1Samplers: string[],
 *   stage2Sampler: string | null,
 *   stage2Samplers: string[],
 *   upscalerNode: string | null,
 *   upscalerNodes: string[],
 *   hasSaveLatent: boolean,
 *   hasLoadLatent: boolean,
 *   latentReserve: boolean,
 *   bypassNodes: string[],
 *   latentChannel: { mode, reason, cut, slot },   // 0.8.1: see latentChannelPlan
 * }}
 */
export function detectTwoPass(graph) {
	const g = graph && typeof graph === "object" ? graph : {};
	const { ids, links, consumers } = buildGraph(g);

	const samplers = ids.filter((id) => {
		const cls = classOf(g[id]);
		return SAMPLER_RE.test(cls) && !NOT_A_SAMPLER.test(cls);
	});
	const upscalers = ids.filter((id) => UPSCALER_RE.test(classOf(g[id]))).sort(byNodeId);
	const saveLatents = ids.filter((id) => SAVE_LATENT_RE.test(classOf(g[id])));
	const loadLatents = ids.filter((id) => LOAD_LATENT_RE.test(classOf(g[id])));

	const empty = {
		twoPass: false,
		stage1Sampler: null,
		stage1Samplers: [],
		stage2Sampler: null,
		stage2Samplers: [],
		upscalerNode: null,
		upscalerNodes: upscalers,
		hasSaveLatent: saveLatents.length > 0,
		hasLoadLatent: loadLatents.length > 0,
		latentReserve: saveLatents.length > 0 && loadLatents.length > 0,
		bypassNodes: [],
		latentChannel: { mode: "none", reason: "该图没有二采结构（认不出两段采样链）", cut: null, slot: null },
	};
	if (samplers.length < 2 || upscalers.length === 0) return empty;

	/* SPEC §2 says "walk up from the upscaler's latent input". In the reference graph
	   (minimax-h3-video) that walk lands on the *first* sampler, because the second pass
	   is fed SaveLatent -> LTXVSeparateAVLatent -> upscaler. The reliable discriminator is
	   the other direction: a sampler that consumes the upscaler's output (directly or
	   through the AV join) is the second pass; everything else is the first pass. */
	const forward = new Map();
	for (const [id, list] of consumers) forward.set(id, list);
	const downFromUpscaler = reachable(upscalers, forward);
	const stage2Samplers = samplers.filter((id) => downFromUpscaler.has(id)).sort(byNodeId);
	const stage1Samplers = samplers.filter((id) => !downFromUpscaler.has(id)).sort(byNodeId);
	if (stage2Samplers.length === 0 || stage1Samplers.length === 0) return empty;

	/* stage 1 = the sampler that hands its latents to a decoder or to SaveLatent */
	const feedsOutput = (id) =>
		(consumers.get(id) ?? []).some((edge) => {
			const cls = classOf(g[edge.to]);
			return SAVE_LATENT_RE.test(cls) || /^(VAEDecode|VAEDecodeAudio|SaveImage|PreviewImage)/.test(cls) || cls === "VHS_VideoCombine";
		});
	const preferred = stage1Samplers.filter(feedsOutput);
	const stage1 = (preferred.length ? preferred : stage1Samplers)[0];

	/* seeds: the upscaler chain itself, everything downstream of it, and the AV split/join
	   that only exists to carry the first pass' latent into the second */
	const bypass = new Set([...upscalers, ...downFromUpscaler, ...stage2Samplers]);
	for (const id of ids) {
		if (AV_SPLIT_JOIN.has(classOf(g[id])) && !bypass.has(id)) {
			const edgeOut = consumers.get(id) ?? [];
			if (edgeOut.length > 0 && edgeOut.every((edge) => bypass.has(edge.to))) bypass.add(id);
		}
	}

	/* orphan pass: drop anything whose only consumers are already bypassed. Protected
	   classes stay (SaveLatent and the stage-1 preview must survive), and a node with no
	   inputs at all stays — a group/ignore helper is not our business. */
	let grew = true;
	while (grew) {
		grew = false;
		for (const id of ids) {
			if (bypass.has(id)) continue;
			const cls = classOf(g[id]);
			if (PROTECTED_CLASSES.has(cls) || SAVE_LATENT_RE.test(cls) || LOAD_LATENT_RE.test(cls)) continue;
			const incoming = links.get(id) ?? [];
			if (incoming.length === 0) continue;
			const edgeOut = consumers.get(id) ?? [];
			const orphaned = edgeOut.length === 0 ? false : edgeOut.every((edge) => bypass.has(edge.to));
			if (!orphaned) continue;
			bypass.add(id);
			grew = true;
		}
	}

	/* stage 1 must survive intact: nothing upstream of the first sampler may be removed */
	const upFromStage1 = reachable([stage1], links ? new Map([...links].map(([id, list]) => [id, list.map((l) => ({ to: l.from }))])) : new Map());
	for (const id of upFromStage1) bypass.delete(id);
	for (const id of saveLatents) bypass.delete(id);
	for (const id of loadLatents) bypass.delete(id);

	const info = {
		twoPass: true,
		stage1Sampler: stage1,
		stage1Samplers,
		stage2Sampler: stage2Samplers[0],
		stage2Samplers,
		upscalerNode: upscalers[0],
		upscalerNodes: upscalers,
		hasSaveLatent: saveLatents.length > 0,
		hasLoadLatent: loadLatents.length > 0,
		latentReserve: saveLatents.length > 0 && loadLatents.length > 0,
		bypassNodes: [...bypass].sort(byNodeId),
	};
	/* 0.8.1 需求1: the same scan also answers 「这支二采工作流的潜空间能不能被插件自己存下来、
	   读回去」, so any caller holding an info object (the workflow badge, the run plan) sees one
	   verdict instead of re-deriving the seam. */
	info.latentChannel = latentChannelPlan(g, info);
	return info;
}

/**
 * Copy the graph with every stage-2-only node removed — this is what stage 1 submits.
 * The input graph is never touched; the caller records `pruned` for audit
 * (SPEC-video-twopass.md §2 "结果里回 bypassed: [...]").
 *
 * @param {Record<string, any>} graph
 * @param {string[]} [bypassNodes] precomputed detection result, to avoid a second scan
 * @returns {{ graph: Record<string, any>, pruned: string[] }}
 */
export function pruneForStage1(graph, bypassNodes) {
	const g = graph && typeof graph === "object" ? graph : {};
	const drop = new Set((bypassNodes ?? detectTwoPass(g).bypassNodes).map(String));
	const out = {};
	const pruned = [];
	for (const [id, node] of Object.entries(g)) {
		if (drop.has(String(id))) {
			pruned.push(String(id));
			continue;
		}
		out[id] = structuredClone(node);
	}
	/* an input link pointing at a removed node would make ComfyUI reject the prompt */
	for (const node of Object.values(out)) {
		if (!node.inputs || typeof node.inputs !== "object") continue;
		for (const [key, value] of Object.entries(node.inputs)) {
			if (Array.isArray(value) && (typeof value[0] === "string" || typeof value[0] === "number") && drop.has(String(value[0]))) {
				delete node.inputs[key];
			}
		}
	}
	return { graph: out, pruned: pruned.sort(byNodeId) };
}

/** Human label for the badge the settings panel shows (SPEC-video-twopass.md §6). */
export function twoPassBadges(info) {
	const out = [];
	if (info?.twoPass) out.push("二采");
	// 0.2.1: 「latent保存」 meant the pair is in the graph. 0.8.1 需求1: the plugin can file the
	// pass-1 latent itself, so a two-pass entry whose seam is spliceable earns the badge too — it is
	// the user-facing answer to 「这支工作流能不能存潜空间」, and answering "no" for a workflow whose
	// latent the plugin will save anyway would be a stale claim.
	if (info?.latentReserve || latentChannelSpliceable(info)) out.push("latent保存");
	return out;
}

/** True when a two-pass graph's pass-1 latent can be filed and read back (0.8.1 需求1). */
function latentChannelSpliceable(info) {
	if (!info?.twoPass) return false;
	const plan = info.latentChannel ?? latentChannelPlan(info.graph ?? {}, info);
	return plan?.mode === "av" || plan?.mode === "plain" || plan?.mode === "authored";
}

/* ------------------------------------------------------------------ */
/* 0.8.1 需求1: the latent channel (插件自动 SaveLatent / LoadLatent)  */
/* ------------------------------------------------------------------ */

/*
 * SPEC-video-twopass §4 could only start pass 2 from a saved latent when the AUTHORED graph already
 * shipped a SaveLatent *and* a LoadLatent. A two-pass workflow that does not (bundled minimax-h3-video
 * has neither) had to replay the whole first pass on the same noise, so after several 抽卡 there was no
 * way to advance an older preview without paying for stage 1 again. The plugin now reserves that
 * channel itself: pass 1 hangs a save branch off the first sampler's latent hand-off, and pass 2
 * bypasses the first pass entirely and starts from a LoadLatent reading the filed `.latent`.
 *
 * `latentMode` semantics — the sidecar field the asset route (t4) and the gallery consume:
 *   "av"    — the stage-1 latent is an audio+video NestedTensor. Core SaveLatent cannot hold one
 *             (ComfyUI nodes.py:558 calls samples["samples"].contiguous(), which a NestedTensor has
 *             no such method for), so the plugin splits the stream with LTXVSeparateAVLatent
 *             (comfy_extras/nodes_lt.py:978 — its two outputs ARE plain tensors) and files TWO
 *             `.latent` next to the movie: `<stem>.latent` (video half) + `<stem>.audio.latent`
 *             (audio half). Pass 2 loads both and repacks them with LTXVConcatAVLatent
 *             (nodes_lt.py:973 re-wraps them into the NestedTensor the amplification chain expects).
 *   "plain" — an ordinary single LATENT: one SaveLatent in pass 1, one LoadLatent in pass 2,
 *             `<stem>.latent` only. Also what an authored graph that already ships its own SaveLatent
 *             reports, since that keeps exactly the one 0.2.1 file.
 * `latentFile` is always the video half (or the only file); for "av", `latentAudioFile` names the
 * other one. `latentNodeId` stays the node behind `latentFile`; `latentNodeIds`/`latentFiles` list
 * every save node of the branch so a cleanup can delete the whole set, not just the first file.
 */

/** The two halves of the audio+video latent round-trip (same pair as AV_SPLIT_JOIN above). */
const AV_SPLIT_CLASS = "LTXVSeparateAVLatent";
const AV_JOIN_CLASS = "LTXVConcatAVLatent";

/** Input names authors give a LATENT-carrying socket. Used to walk the seam, never guessed. `samples`
 *  is there because core LatentUpscale / LatentUpscaleBy name it that way, and those are the common
 *  single-latent upscale pair in a hand-built two-pass workflow; it is only ever consulted on the
 *  upscaler side of the seam, so a VAEDecode downstream cannot steer the walk. */
const LATENT_INPUT_RE = /^(latent|latent_image|latents|samples|av_latent|video_latent|audio_latent)$/i;

/** Fresh numeric ids for the nodes the plugin adds, so they never collide with the authored graph. */
function idAllocator(graph) {
	const taken = new Set(Object.keys(graph ?? {}).map(String));
	let n = 0;
	for (const id of taken) {
		const num = Number(id);
		if (Number.isFinite(num) && num > n) n = Math.floor(num);
	}
	return () => {
		do {
			n += 1;
		} while (taken.has(String(n)));
		taken.add(String(n));
		return String(n);
	};
}

/** First cycle in the consumer adjacency, as the node path that closes it (null when acyclic). */
function findCycle(graph) {
	const { consumers } = buildGraph(graph);
	const done = new Set();
	const stack = [];
	const marks = new Map();
	const walk = (id) => {
		if (done.has(id)) return null;
		if (marks.get(id) === 0) return stack.slice(stack.indexOf(id)).concat(id);
		marks.set(id, 0);
		stack.push(id);
		for (const edge of consumers.get(id) ?? []) {
			const cycle = walk(edge.to);
			if (cycle) return cycle;
		}
		stack.pop();
		marks.set(id, 1);
		done.add(id);
		return null;
	};
	for (const id of consumers.keys()) {
		const cycle = walk(id);
		if (cycle) return cycle;
	}
	return null;
}

/**
 * Locate the seam where the first pass hands its latent to the amplification chain, and decide how a
 * save/load pair can be spliced into it. The seam is judged STRUCTURALLY and only by the consumers
 * that SURVIVE into pass 2 — the first-pass preview/decoders also read that same output, and counting
 * them would call every real graph "multi-consumption": walk up from each latent upscaler along its
 * latent-carrying input while the link stays inside `bypassNodes` (the stage-2 chain); the first link
 * that leaves it is the only place a pass-1 latent still reaches the amplification chain.
 *
 * @param {Record<string, any>} graph the graph BEFORE stage-1 pruning (the seam lives in it)
 * @param {ReturnType<detectTwoPass>} [info]
 * @returns {{ mode: "av"|"plain"|"authored"|"none", reason: string|null, cut: { producer: string, slot: number, consumer: string, key: string }|null, slot: number|null }}
 *   `reason` is a Chinese, named cause whenever mode is "none" (the caller turns it into latentWarn):
 *   切点不唯一 / 消费端不是可拆流节点 / 该图没有二采结构.
 */
export function latentChannelPlan(graph, info) {
	const g = graph && typeof graph === "object" ? graph : {};
	const source = info && info.twoPass ? info : detectTwoPass(g);
	const none = (reason) => ({ mode: "none", reason, cut: null, slot: null });
	if (!source.twoPass) return none("该图没有二采结构（认不出两段采样链）");
	const stage1 = (source.stage1Samplers?.length ? source.stage1Samplers : source.stage1Sampler ? [source.stage1Sampler] : []).map(String);
	if (stage1.length === 0) return none("该图没有二采结构（找不到一采采样器节点）");
	const upscalers = source.upscalerNodes?.length ? source.upscalerNodes : source.upscalerNode ? [source.upscalerNode] : [];
	if (upscalers.length === 0) return none("该图没有二采结构（没有潜空间放大节点）");

	const bypass = new Set((source.bypassNodes ?? []).map(String));
	const seams = [];
	const deadEnds = [];
	for (const up of upscalers) {
		let current = String(up);
		for (let hop = 0; hop < 40; hop += 1) {
			const node = g[current];
			if (!node) {
				deadEnds.push(`#${current} 不在图里`);
				break;
			}
			const latentIn = inputLinks(node).filter((link) => LATENT_INPUT_RE.test(link.key));
			if (latentIn.length !== 1) {
				if (latentIn.length > 1 && classOf(node) === AV_JOIN_CLASS) {
					/* the vocabulary the receipt promises: an audio+video packer has two upstream halves,
					   so there is no single pass-1 latent the plugin could hand it — say that, in those words. */
					deadEnds.push(`消费端不是可拆流节点（#${current} 是 ${classOf(node)}，它的 ${latentIn.map((link) => link.key).join(" / ")} 各自接上游，插件对不上一路拆流点）`);
				} else {
					deadEnds.push(`#${current}（${classOf(node)}）${latentIn.length === 0 ? "没有 latent 输入" : `同时接 ${latentIn.map((link) => link.key).join(" / ")} 两路 latent`}`);
				}
				break;
			}
			const link = latentIn[0];
			if (!bypass.has(link.from)) {
				seams.push({ producer: link.from, slot: link.slot, consumer: current, key: link.key });
				break;
			}
			current = link.from;
			if (hop === 39) deadEnds.push(`从 #${up} 往回走 40 步还没离开二采链`);
		}
	}
	const unique = new Map();
	for (const seam of seams) unique.set(`${seam.consumer}.${seam.key}`, seam);
	if (unique.size === 0) {
		return none(`该图没有二采结构（二采链的 latent 来源读不通：${deadEnds.join("；") || "没有一路能走到一采采样器"}）`);
	}
	if (unique.size > 1) {
		return none(`切点不唯一（二采链在 ${[...unique.values()].map((seam) => `#${seam.consumer}.${seam.key}`).join(" / ")} 多处接一采 latent）`);
	}
	const cut = [...unique.values()][0];
	/* multi-consumption of that very output on the stage-2 side would mean several seams, and only one
	   of them could be fed by a single LoadLatent — refuse rather than wire an arbitrary one. */
	const stage2Side = (buildGraph(g).consumers.get(cut.producer) ?? []).filter((edge) => bypass.has(edge.to));
	if (stage2Side.length > 1) {
		return none(`切点不唯一（#${cut.producer} 的一采 latent 同时接到 ${stage2Side.map((edge) => `#${edge.to}.${edge.key}`).join(" / ")}）`);
	}
	const producerClass = classOf(g[cut.producer]);
	if (LOAD_LATENT_RE.test(producerClass)) {
		// 0.2.1 path A: the author already wired their own LoadLatent into that socket. Reuse it — the
		// plugin only files the pass-1 latent and re-points its widget, it adds no node and rewires nothing.
		return { mode: "authored", reason: null, cut, slot: cut.slot };
	}
	if (!stage1.includes(String(cut.producer))) {
		return none(`该图没有二采结构（一采 latent 先到 #${cut.producer}（${producerClass}）才进二采链，插件不猜这一跳怎么改接）`);
	}
	const consumerClass = classOf(g[cut.consumer]);
	if (consumerClass === AV_JOIN_CLASS) {
		return none(`消费端不是可拆流节点（#${cut.consumer} 是 ${consumerClass}，它收的是已经拆开的音、视频两路，插件补一路对不上）`);
	}
	const mode = consumerClass === AV_SPLIT_CLASS ? "av" : "plain";
	return { mode, reason: null, cut, slot: cut.slot };
}

/**
 * Pass 1 (SPEC §3 + 0.8.1 需求1a): hang the save branch off the seam, WITHOUT touching the delivery
 * chain. The first-pass movie still comes from the sampler's own output exactly as authored; the
 * branch only taps it. The nodes this adds are stage-1-only by construction — pass 2 rebuilds its own
 * half (applyStageTwoLatentGraph) from the filed files, so nothing here survives into that graph.
 *
 * @param {Record<string, any>} graph the stage-1 (pruned) graph; never mutated
 * @param {ReturnType<latentChannelPlan>} plan
 * @param {{ prefix?: string }} [opts] ComfyUI filename_prefix root for the filed latents
 * @returns {{ graph: Record<string, any>, branch: { mode: string, sampler: string, slot: number, splitNode: string|null, saveNodes: { id: string, role: "video"|"audio" }[] }|null, skipped: string|null, alreadySaved?: boolean }}
 */
export function addStageOneLatentBranch(graph, plan, opts = {}) {
	const g = graph && typeof graph === "object" ? graph : {};
	const out = {};
	for (const [id, node] of Object.entries(g)) out[id] = structuredClone(node);
	if (!plan || (plan.mode !== "av" && plan.mode !== "plain") || !plan.cut) {
		return { graph: out, branch: null, skipped: plan?.reason ?? "这个图没有可自动预留的潜空间切点", alreadySaved: false };
	}
	const cut = plan.cut;
	const onSeam = (link) => link.from === String(cut.producer) && link.slot === Number(cut.slot);
	/* An "av" branch hangs its two SaveLatent off the split node this very function added, so the seam
	   test has to look one hop further — otherwise re-preparing the same run would file the latent twice
	   and the sidecar's latentFile would become a coin flip. */
	const splitIds = new Set(Object.entries(out)
		.filter(([, node]) => classOf(node) === AV_SPLIT_CLASS && inputLinks(node).some(onSeam))
		.map(([id]) => id));
	const alreadySaving = Object.values(out).some((node) =>
		SAVE_LATENT_RE.test(classOf(node)) && inputLinks(node).some((link) => onSeam(link) || splitIds.has(link.from)),
	);
	if (alreadySaving) {
		// The author already saves exactly that output; adding a second copy would file two latents
		// per run and make the sidecar's latentFile a coin flip. `alreadySaved` tells the caller the
		// channel still works — it is just the author's node doing the filing, not ours.
		return { graph: out, branch: null, skipped: "图里已有 SaveLatent 接在一采潜空间切点上，不重复添加", alreadySaved: true };
	}
	const prefix = String(opts.prefix ?? "dsh-comfyui/video/workflow");
	const nextId = idAllocator(out);
	const branch = { mode: plan.mode, sampler: String(cut.producer), slot: Number(cut.slot) || 0, splitNode: null, saveNodes: [] };
	const saveNode = (samples, filenamePrefix) => {
		const id = nextId();
		out[id] = {
			class_type: "SaveLatent",
			inputs: { samples, filename_prefix: filenamePrefix },
			_meta: { title: "dsh-comfyui 自动潜空间预留" },
		};
		return id;
	};
	if (plan.mode === "av") {
		const split = nextId();
		out[split] = {
			class_type: AV_SPLIT_CLASS,
			inputs: { av_latent: [String(cut.producer), branch.slot] },
			_meta: { title: "dsh-comfyui 拆音画潜空间（存两路）" },
		};
		const video = saveNode([split, 0], `${prefix}-latent-video`);
		const audio = saveNode([split, 1], `${prefix}-latent-audio`);
		branch.splitNode = split;
		branch.saveNodes = [{ id: video, role: "video" }, { id: audio, role: "audio" }];
	} else {
		const video = saveNode([String(cut.producer), branch.slot], `${prefix}-latent`);
		branch.saveNodes = [{ id: video, role: "video" }];
	}
	return { graph: out, branch, skipped: null };
}

/**
 * Everything the first pass produced that must NOT run in a latent-channel pass 2: the stage-1
 * samplers themselves plus, by cascade, anything that only fed them or only consumed them. Cascade
 * matters in both directions — a node fed by a removed one would make ComfyUI reject the prompt, and
 * a node whose only consumer was a removed one would burn minutes of GPU for a movie this pass is not
 * allowed to re-make (no 「既留一采 sampler 又塞 latent」 mixed graph). Shared upstream (guider, noise,
 * scheduler, conditioning, reference encoders) survives: it still feeds the amplification chain.
 */
function stageOneBypassDropSet(graph, info) {
	const { links, consumers } = buildGraph(graph);
	const keep = new Set((info.bypassNodes ?? []).map(String));
	const drop = new Set((info.stage1Samplers?.length ? info.stage1Samplers : info.stage1Sampler ? [info.stage1Sampler] : []).map(String).filter((id) => graph[id] !== undefined));
	let grew = true;
	while (grew) {
		grew = false;
		for (const id of links.keys()) {
			if (drop.has(id) || keep.has(id)) continue;
			if ((links.get(id) ?? []).some((link) => drop.has(link.from))) {
				drop.add(id);
				grew = true;
				continue;
			}
			const outs = consumers.get(id) ?? [];
			if (outs.length > 0 && outs.every((edge) => drop.has(edge.to))) {
				drop.add(id);
				grew = true;
			}
		}
	}
	return drop;
}

/**
 * Pass 2 (0.8.1 需求1b): rebuild the graph so the amplification chain starts from the filed pass-1
 * latent. For "av" that is two LoadLatent + one LTXVConcatAVLatent wired back into the seam socket the
 * plan named; for "plain" one LoadLatent into that socket; for "authored" the author's own LoadLatent
 * keeps its wiring and only its widget is re-pointed — and that is exactly one node, the seam the plan
 * named (plan.cut.producer): a graph may carry other LoadLatent nodes that have nothing to do with the
 * seam, and their widgets are left alone. Then the whole first pass is cut out.
 *
 * Refuses (Chinese, named) rather than half-wiring: a missing seam node, a missing audio half, a link
 * left pointing at a deleted node, a cycle, or a stage-1 sampler that survived the bypass — each is a
 * graph that would silently re-run pass 1 or corrupt the pass-2 result.
 *
 * @param {Record<string, any>} graph the stage-2 graph; never mutated
 * @param {ReturnType<detectTwoPass>} info
 * @param {ReturnType<latentChannelPlan>} plan
 * @param {{ videoLatent: string, audioLatent?: string }} opts ComfyUI input combo values
 * @returns {{ graph: Record<string, any>, pruned: string[], branch: { mode: string, loadNodes: string[], joinNode: string|null, wiredTo: {node:string,key:string}|null } }}
 */
export function applyStageTwoLatentGraph(graph, info, plan, opts = {}) {
	const g = graph && typeof graph === "object" ? graph : {};
	const out = {};
	for (const [id, node] of Object.entries(g)) out[id] = structuredClone(node);
	const mode = plan?.mode;
	if (mode !== "av" && mode !== "plain" && mode !== "authored") {
		throw new Error(`无法从潜空间推进二采：${plan?.reason ?? "这个图没有可改接的潜空间切点"}`);
	}
	const videoLatent = String(opts.videoLatent ?? "").trim();
	const audioLatent = String(opts.audioLatent ?? "").trim();
	if (!videoLatent) throw new Error("无法从潜空间推进二采：没有拿到一采视频潜空间文件名");
	if (mode === "av" && !audioLatent) throw new Error("无法从潜空间推进二采：av 通道缺一路音频潜空间文件");

	const branch = { mode, loadNodes: [], joinNode: null, wiredTo: null };
	const nextId = idAllocator(out);
	const loadNode = (latent) => {
		const id = nextId();
		out[id] = {
			class_type: "LoadLatent",
			inputs: { latent },
			_meta: { title: "dsh-comfyui 二采从潜空间起跑" },
		};
		return id;
	};
	if (mode === "authored") {
		/* 0.8.1 缺陷修复（t7 审查 F1）：作者自带的图里 LoadLatent 未必只有一路。旧实现把图里**每一个**
		   LoadLatent 都写成同一支一采潜空间文件，于是作者另一路无关的 LoadLatent（另一段素材、另一条
		   音轨、一条与切点无关的旁路）也被换掉——二采拿错潜空间，而且一声不响。
		   latentChannelPlan 判成 authored 档的前提就是「切点的上游本身是一个 LoadLatent」，plan.cut.producer
		   正是那一个节点，所以这里只改写它，其余 LoadLatent 的 inputs.latent 逐字节不动。
		   切点定位不到图里的 LoadLatent（0 路、或 plan 与图不同步）时不许静默择一：点名报错，让调用方
		   （runtime 的 two-pass-latent-inject 步，那里明确写了「改不动就要点名，不能悄悄变成第二次一采渲染」）
		   把结构问题浮面。 */
		const authoredIds = Object.entries(out)
			.filter(([, node]) => LOAD_LATENT_RE.test(classOf(node)))
			.map(([id]) => id);
		if (authoredIds.length === 0) throw new Error("无法从潜空间推进二采：图里没有 LoadLatent 节点可以吃下一采潜空间文件");
		const seamId = String(plan?.cut?.producer ?? "");
		if (seamId === "" || !authoredIds.includes(seamId)) {
			throw new Error(
				`无法从潜空间推进二采：潜空间切点 #${seamId || "?"} 不是图里可接一采潜空间文件的 LoadLatent（图里的 LoadLatent：${authoredIds.map((id) => `#${id}`).join("、")}），插件不猜该改哪一路`,
			);
		}
		const seam = out[seamId];
		seam.inputs = seam.inputs ?? {};
		seam.inputs.latent = videoLatent;
		branch.loadNodes = [seamId];
	} else {
		const cut = plan.cut;
		const consumer = out[String(cut.consumer)];
		if (!consumer) throw new Error(`无法从潜空间推进二采：二采链的切入节点 #${cut.consumer} 不在图里`);
		if (mode === "av") {
			const video = loadNode(videoLatent);
			const audio = loadNode(audioLatent);
			const join = nextId();
			out[join] = {
				class_type: AV_JOIN_CLASS,
				inputs: { video_latent: [video, 0], audio_latent: [audio, 0] },
				_meta: { title: "dsh-comfyui 装回音画潜空间" },
			};
			consumer.inputs = consumer.inputs ?? {};
			consumer.inputs[String(cut.key)] = [join, 0];
			branch.loadNodes = [video, audio];
			branch.joinNode = join;
		} else {
			const video = loadNode(videoLatent);
			consumer.inputs = consumer.inputs ?? {};
			consumer.inputs[String(cut.key)] = [video, 0];
			branch.loadNodes = [video];
		}
		branch.wiredTo = { node: String(cut.consumer), key: String(cut.key) };
	}

	const drop = stageOneBypassDropSet(out, info);
	for (const id of drop) delete out[id];
	/* an input link pointing at a removed node would make ComfyUI reject the prompt (same rule as
	   pruneForStage1) — and after a pass-2 bypass that is the normal case, not an edge case. */
	for (const node of Object.values(out)) {
		if (!node.inputs || typeof node.inputs !== "object") continue;
		for (const [key, value] of Object.entries(node.inputs)) {
			if (Array.isArray(value) && (typeof value[0] === "string" || typeof value[0] === "number") && drop.has(String(value[0]))) {
				delete node.inputs[key];
			}
		}
	}
	const dangling = [];
	for (const [id, node] of Object.entries(out)) {
		for (const link of inputLinks(node)) if (!out[link.from]) dangling.push(`#${id}.${link.key} ← #${link.from}`);
	}
	if (dangling.length > 0) throw new Error(`二采潜空间改接后仍有悬空连线：${dangling.join("、")}`);
	const cycle = findCycle(out);
	if (cycle) throw new Error(`二采潜空间改接后图里有环：#${cycle.join(" → #")}`);
	const survivors = (info.stage1Samplers?.length ? info.stage1Samplers : info.stage1Sampler ? [info.stage1Sampler] : [])
		.map(String)
		.filter((id) => out[id] !== undefined);
	if (survivors.length > 0) {
		throw new Error(`二采图里残留一采采样器：${survivors.map((id) => `#${id}`).join("、")}（插件拒绝既跑一采又从 latent 起跑的混合图）`);
	}
	return { graph: out, pruned: [...drop].sort(byNodeId), branch };
}
