#!/usr/bin/env node
/* tests/verify-edit-size-bindings.mjs — 0.9.8 需求① (t2): 图像编辑的强制宽高绑定 + edit 空参以图1为基准
 *
 * What this suite owns (and tests/verify-main-image-size.mjs deliberately does NOT repeat):
 *   §1 autoBind 注入 — a real multislot-shaped edit graph gets a `width` / `height` binding on the node
 *      that CONSUMES the size, even though that input arrives wired from GetImageSize.
 *   §2 real graphs — the frozen 0.9.5 bundle's edit preset (the multislot shape: #32.width ← #50
 *      GetImageSize) and the shipped workflows/minimax-h3-edit.json (#178.width ← #191 easy imageSize).
 *   §3 idempotence + the scalar rule — re-running autoBind never doubles a row; when R8/R9/R10 already
 *      claimed a scalar width/height, the forced pass injects nothing (既有候选优先, 不重复绑).
 *   §4 kind gating — image / video / outpaint / inpaint / tts never get an injected size row.
 *   §5 forcedEditSizeBindingOk — the narrow exception's own boundary: what it allows, what it still refuses.
 *   §6 checkBindings kind plumbing — an edit entry may bind a wired width/height; every OTHER wired
 *      binding is still refused, and the same rows are refused for a non-edit kind.
 *   §7 routes — analyze answers the forced rows for kind=edit; save persists them even when the client
 *      sent none; a wired non-size binding still answers 400.
 *   §8 applyBindings truncation — params.width / params.height land as NUMBER literals on a wired input;
 *      no params keeps the wire; other bindings still land.
 *   §9 resolveSizeDefaults — kind=edit with no size sizes off the BASE IMAGE (图1), snapped to `multiple`;
 *      unreadable picture falls back to the old mp behaviour; kind=image is untouched.
 *   §10 the deletion itself — no mainImageSized / MAIN_IMAGE_SIZE_* / mainImageSizeOf left in the lib,
 *      and the same is true of index.js + client/index.js (the other member's files; pinned here because
 *      acceptance says the mark is gone plugin-wide).
 *   §11 the runtime READ path — a store entry that carries NO width/height row (saved before 0.9.8) still
 *      obeys an explicit size: RUN_ATTEMPT_STEPS' apply-bindings step re-derives the forced rows, and with
 *      no size parameter the preset's own wire is left alone. The two source pins there also prove the real
 *      runAttempt hands `kind` to that chain, which no offline state can fake.
 *   §12 the runtime PREPARE path — the size-defaults step is the thing that feeds params.image_path
 *      (absolute, or a bare name against sessionCwd) to the 图1 rule, and it runs before the upload steps.
 *
 * Real data policy (the 0.9.5 lesson): entry NAMES and counts of the live store/ are never pinned — the
 * real-graph section reads the frozen bundle tests/fixtures/0.9.5-bundled-data/, which cannot drift.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

import { autoBind, applyBindings, checkBindings, createWorkflowStore, forcedEditSizeBindingOk, requiredEditSizeBindings, withRequiredEditSizeBindings } from "../lib/workflows.js";
import { registerWorkflowRoutes } from "../lib/routes/workflows.js";
import { readImageDimsHead, resolveSizeDefaults } from "../lib/pixels.js";
import { ROUTE_BASE } from "../lib/http.js";
/* 0.9.8 t10 (t4 review): §11/§12 run the real step lists, so the runtime is under test here too —
   prepare half (size-defaults) and attempt half (apply-bindings), both offline. */
import { RUN_ATTEMPT_STEPS, RUN_PREPARE_STEPS, runSteps, setSettingsStore } from "../lib/runtime.js";
import { createSettingsStore } from "../lib/settings.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const BUNDLE = join(HERE, "fixtures", "0.9.5-bundled-data");

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const rowsOf = (bindings) => bindings.map((binding) => `${binding.node}.${binding.input}->${binding.ph}`);
const sizeRows = (bindings) => bindings.filter((binding) => binding.ph === "width" || binding.ph === "height");

/* A 26-byte BMP header is all the pixel sniffer needs (lib/pixels.js reads the head bytes only), so the
   base-image fixtures need no PNG encoder. §9 and §12 build their pictures with it. */
const bmp = (width, height) => {
	const head = Buffer.alloc(26);
	head.write("BM", 0);
	head.writeUInt32LE(26, 2);
	head.writeUInt32LE(26, 10);
	head.writeInt32LE(width, 18);
	head.writeInt32LE(height, 22);
	return head;
};

/* ------------------------------------------------------------------ */
/* §1 autoBind injects the size binding a size chain used to own       */
/* ------------------------------------------------------------------ */

/* The multislot shape, minimized: the consumer's width/height arrive WIRED from GetImageSize, which
   itself reads the resized reference. Everything else is the minimum a graph needs to be an API graph. */
const MULTISLOT = {
	"1": { class_type: "LoadImage", inputs: { image: "seed.png" } },
	"2": { class_type: "ResizeImageMaskNode", inputs: { input: ["1", 0], resize_type: "scale to multiple", "resize_type.multiple": 32 } },
	"3": { class_type: "GetImageSize", inputs: { image: ["2", 0] } },
	"4": { class_type: "SomeImageConditioning", inputs: { images: ["2", 0], width: ["3", 0], height: ["3", 1], prompt: "keep the subject", clip: ["6", 0], vae: ["7", 0] } },
	"6": { class_type: "CLIPLoader", inputs: { clip_name: "clip.safetensors", type: "sd3" } },
	"7": { class_type: "VAELoader", inputs: { vae_name: "vae.safetensors" } },
	"8": { class_type: "KSampler", inputs: { seed: 42, steps: 20, cfg: 3.5, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["9", 0], positive: ["5", 0], negative: ["5", 0], latent: ["10", 0] } },
	"5": { class_type: "CLIPTextEncode", inputs: { text: "prompt text", clip: ["6", 0] } },
	"9": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "ckpt.safetensors" } },
	"10": { class_type: "VAEEncode", inputs: { pixels: ["2", 0], vae: ["7", 0] } },
	"11": { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "dsh-comfyui/tmp" } },
};

{
	const bindings = autoBind(MULTISLOT, "edit");
	assert.deepEqual(sizeRows(bindings), [
		{ node: "4", input: "width", ph: "width" },
		{ node: "4", input: "height", ph: "height" },
	], "§1 an edit graph whose width/height are wired from GetImageSize still gets a width/height binding");
	// the injected rows point at the CONSUMER, never at the size producer
	assert.equal(MULTISLOT["4"].class_type, "SomeImageConditioning");
	assert.ok(checkBindings(MULTISLOT, bindings, "edit").length === 0, "§1 the autoBound set passes the edit-kind check");
	assert.equal(requiredEditSizeBindings(MULTISLOT, "edit", bindings).length, 0, "§1 the forced pass is a no-op once the rows exist");
	console.log("§1 autoBind injects the forced width/height binding on the size consumer — ok");
}

/* ------------------------------------------------------------------ */
/* §2 real graphs (frozen bundle + shipped preset)                     */
/* ------------------------------------------------------------------ */

const bundleIndex = await readJson(join(BUNDLE, "store", "index.json"));
// the frozen bundle keys its entries by name, a live store answers an array — read both shapes.
const bundleEntries = (Array.isArray(bundleIndex.entries) ? bundleIndex.entries : Object.entries(bundleIndex.entries).map(([name, meta]) => ({ name, ...meta })));
const multislotEntry = bundleEntries.find((entry) => entry.kind === "edit" && Array.isArray(entry.bindings) && !entry.bindings.some((b) => b.ph === "width" || b.ph === "height"));
assert.ok(multislotEntry, "§2 the frozen bundle must keep one edit preset whose bindings carry no width/height row");
const multislotGraph = await readJson(join(BUNDLE, "store", "workflows", "edit", `${multislotEntry.name}.json`));

{
	const wired = Object.entries(multislotGraph).filter(([, node]) => Array.isArray(node.inputs?.width) && Array.isArray(node.inputs?.height));
	assert.ok(wired.length >= 1, "§2 the fixture really does have a node whose width/height are links");
	const forced = requiredEditSizeBindings(multislotGraph, multislotEntry.kind, multislotEntry.bindings);
	assert.equal(forced.length, 2, `§2 ${multislotEntry.name}: exactly one width row and one height row`);
	assert.deepEqual(rowsOf(forced), [`${forced[0].node}.${forced[0].input}->width`, `${forced[1].node}.${forced[1].input}->height`]);
	const consumer = multislotGraph[forced[0].node];
	assert.ok(!/image.*(?:size|resize|scale)|getimagesize/i.test(consumer.class_type), `§2 the row lands on a consumer (${consumer.class_type}), not on a size producer`);
	const merged = withRequiredEditSizeBindings(multislotGraph, multislotEntry.kind, multislotEntry.bindings);
	assert.equal(merged.length, multislotEntry.bindings.length + 2, "§2 the merge appends, it never rewrites a stored row");
	assert.ok(checkBindings(multislotGraph, merged, multislotEntry.kind).length === 0, "§2 the merged set saves clean under kind=edit");
	// identity: nothing to add ⇒ the SAME array object (the save route compares identities)
	assert.equal(withRequiredEditSizeBindings(multislotGraph, multislotEntry.kind, merged), merged, "§2 nothing to add ⇒ the same array comes back");

	const shipped = await readJson(join(ROOT, "workflows", "minimax-h3-edit.json"));
	const shippedRows = requiredEditSizeBindings(shipped, "edit", []);
	assert.equal(shippedRows.length, 2, "§2 workflows/minimax-h3-edit.json (#178 wired from #191 easy imageSize) gets both rows");
	assert.equal(shipped["178"].class_type, "MiniMaxH3ReferenceToVideo");
	assert.deepEqual(rowsOf(shippedRows), ["178.width->width", "178.height->height"]);
	assert.equal(shipped["178"].inputs.width[0], "191", "§2 the width input is a link up to the size node before anything runs");
	console.log(`§2 real graphs (${multislotEntry.name} → ${forced[0].node}.${forced[0].input}; minimax-h3-edit → 178.width/height) — ok`);
}

/* ------------------------------------------------------------------ */
/* §3 idempotence + the scalar-carrier rule                            */
/* ------------------------------------------------------------------ */

{
	const first = autoBind(MULTISLOT, "edit");
	/* t4 review: autoBind(graph, kind) takes NO prior-binding argument — the third argument an earlier
	   draft passed here was simply ignored, so that pair of assertions proved nothing about dedup. A second
	   autoBind call is the same pure pass; the dedup that actually matters is what the forced pass ADDS to
	   the bindings it just produced, and the two lines below pin that. */
	const again = autoBind(MULTISLOT, "edit");
	assert.deepEqual(rowsOf(again), rowsOf(first), "§3 autoBind is a pure pass: a second run over the same graph adds no duplicate size row");
	assert.equal(sizeRows(again).length, 2);
	assert.equal(requiredEditSizeBindings(MULTISLOT, "edit", first).length, 0, "§3 拿着已有绑定再算一遍 ⇒ 去重生效，不再补一行");
	assert.equal(withRequiredEditSizeBindings(MULTISLOT, "edit", first), first, "§3 the merge then hands back the very same array — no duplicate row");

	/* The scalar case: R8's EmptyLatentImage already owns width/height, so the forced pass claims nothing
	   and the wired consumer is left alone — 既有候选/优先级优先，不重复绑. */
	const scalarGraph = structuredClone(MULTISLOT);
	scalarGraph["10"] = { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1024, batch_size: 1 } };
	const bound = autoBind(scalarGraph, "edit");
	const sizeBound = sizeRows(bound);
	assert.equal(sizeBound.length, 2, "§3 a scalar carrier already claimed the placeholders ⇒ still exactly one row per ph");
	assert.deepEqual(rowsOf(sizeBound), ["10.width->width", "10.height->height"], "§3 the existing candidate keeps the row, the wired consumer does not get a second one");
	assert.equal(requiredEditSizeBindings(scalarGraph, "edit", bound).length, 0, "§3 no duplicate width/height binding is ever injected");
	console.log("§3 idempotent, and a scalar carrier keeps its own row — ok");
}

/* ------------------------------------------------------------------ */
/* §4 kind gating                                                      */
/* ------------------------------------------------------------------ */

{
	const shippedGraph = await readJson(join(ROOT, "workflows", "minimax-h3-edit.json"));
	for (const kind of ["image", "video", "outpaint", "inpaint", "tts"]) {
		assert.equal(requiredEditSizeBindings(MULTISLOT, kind, autoBind(MULTISLOT, kind)).length, 0, `§4 kind=${kind} gets no injected size row`);
		assert.equal(requiredEditSizeBindings(shippedGraph, kind, []).length, 0, `§4 the shipped minimax graph is untouched for kind=${kind}`);
	}
	assert.equal(sizeRows(autoBind(MULTISLOT, "video")).length, 0, "§4 a video entry keeps its own size chain — nothing is force-bound");
	console.log("§4 only kind=edit is force-bound — ok");
}

/* ------------------------------------------------------------------ */
/* §5 forcedEditSizeBindingOk — the exception's own boundary           */
/* ------------------------------------------------------------------ */

{
	const row = { node: "4", input: "width", ph: "width" };
	assert.equal(forcedEditSizeBindingOk(MULTISLOT, row, "edit"), true, "§5 the row autoBind injects is the row the check allows");
	assert.equal(forcedEditSizeBindingOk(MULTISLOT, row, "video"), false, "§5 not for another kind");
	assert.equal(forcedEditSizeBindingOk(MULTISLOT, row, undefined), false, "§5 a missing kind never opens the exception");
	assert.equal(forcedEditSizeBindingOk(MULTISLOT, { node: "4", input: "width", ph: "steps" }, "edit"), false, "§5 only the width/height placeholders");
	assert.equal(forcedEditSizeBindingOk(MULTISLOT, { node: "4", input: "prompt", ph: "width" }, "edit"), false, "§5 the input name has to be a size input");
	assert.equal(forcedEditSizeBindingOk(MULTISLOT, { node: "4", input: "images", ph: "width" }, "edit"), false, "§5 an image input is not a size input");
	assert.equal(forcedEditSizeBindingOk(MULTISLOT, { node: "999", input: "width", ph: "width" }, "edit"), false, "§5 a node outside the graph is refused");
	assert.equal(forcedEditSizeBindingOk(MULTISLOT, { node: "3", input: "image", ph: "width" }, "edit"), false, "§5 the size PRODUCER is never the target");
	const opaque = structuredClone(MULTISLOT);
	delete opaque["4"].class_type;
	assert.equal(forcedEditSizeBindingOk(opaque, row, "edit"), false, "§5 an opaque (class_type-less) node is never force-bound");
	const qualified = structuredClone(MULTISLOT);
	qualified["4"].inputs["target_width"] = ["3", 0];
	assert.equal(forcedEditSizeBindingOk(qualified, { node: "4", input: "target_width", ph: "width" }, "edit"), true, "§5 a qualified size input name counts");
	console.log("§5 the exception stays narrow — ok");
}

/* ------------------------------------------------------------------ */
/* §6 checkBindings kind plumbing                                      */
/* ------------------------------------------------------------------ */

{
	const bindings = autoBind(MULTISLOT, "edit");
	assert.equal(checkBindings(MULTISLOT, bindings, "edit").length, 0, "§6 edit + forced size rows ⇒ clean");
	const legacy = checkBindings(MULTISLOT, bindings);
	assert.equal(legacy.length, 2, "§6 the same rows are STILL violations when no kind is passed (the old refusal)");
	assert.match(legacy.join("\n"), /input "width" of node "4" is wired to another node/u);
	assert.equal(checkBindings(MULTISLOT, bindings, "image").length, 2, "§6 a non-edit kind refuses them too");

	/* The exception must not widen anything else: a wired IMAGE input is still refused. */
	const wide = [...bindings, { node: "2", input: "input", ph: "image_name" }];
	const v = checkBindings(MULTISLOT, wide, "edit");
	assert.equal(v.length, 1, "§6 only the new wired binding is refused, and the size rows stay accepted");
	assert.match(v[0], /input "input" of node "2" is wired to another node/u);

	/* An author who hand-writes a size row on the size PRODUCER (never a consumer) is still refused:
	   node "3" is GetImageSize and its `image` input is a link. */
	const bogus = [{ node: "3", input: "image", ph: "width" }];
	const bogusOut = checkBindings(MULTISLOT, bogus, "edit");
	assert.equal(bogusOut.length, 1, "§6 a size-shaped row on a size producer is refused even under kind=edit");
	assert.match(bogusOut[0], /input "image" of node "3" is wired to another node/u);
	console.log("§6 checkBindings(kind) opens exactly one wired case — ok");
}

/* ------------------------------------------------------------------ */
/* §7 routes: analyze answers the rows, save persists them             */
/* ------------------------------------------------------------------ */

{
	const storeDir = await mkdtemp(join(tmpdir(), "dsh-size-bind-store-"));
	const routes = new Map();
	registerWorkflowRoutes({ effect: (fn) => { fn(); } }, { register: (route) => { routes.set(route.path, route); } }, { baseUrl: "http://127.0.0.1:1" }, createWorkflowStore(storeDir));
	const call = async (path, body, method = "POST") => {
		const payload = Buffer.from(JSON.stringify(body));
		const res = {
			statusCode: 0,
			body: "",
			writeHead(status) { res.statusCode = status; },
			end(text) { res.body = typeof text === "string" ? text : JSON.stringify(text); },
		};
		const req = {
			method,
			url: `${ROUTE_BASE}${path}`,
			headers: { "content-type": "application/json", "content-length": String(payload.length) },
			async *[Symbol.asyncIterator]() { yield payload; },
		};
		await routes.get(`${ROUTE_BASE}${path}`).handler(req, res);
		return { status: res.statusCode, json: res.body === "" ? null : JSON.parse(res.body) };
	};

	const analyzed = await call("/workflows/analyze", { kind: "edit", graph: MULTISLOT });
	assert.equal(analyzed.status, 200, "§7 analyze answers");
	assert.deepEqual(sizeRows(analyzed.json.bindings), [
		{ node: "4", input: "width", ph: "width" },
		{ node: "4", input: "height", ph: "height" },
	], "§7 analyze hands the forced rows to the panel, so an uploaded preset already shows its size knob");
	const analyzedVideo = await call("/workflows/analyze", { kind: "video", graph: MULTISLOT });
	assert.equal(analyzedVideo.status, 200, `§7 analyze answers for kind=video too — ${analyzedVideo.json?.error ?? ""}`);
	assert.ok(Array.isArray(analyzedVideo.json.bindings), "§7 the video analyze answer carries a bindings array");
	assert.equal(sizeRows(analyzedVideo.json.bindings).length, 0, "§7 analyze for another kind injects nothing");

	/* save WITHOUT any width/height binding: the route must inject and persist them. */
	const saved = await call("/workflows/save", { name: "size-bind-edit", kind: "edit", graph: MULTISLOT, bindings: [], defaults: {} });
	assert.equal(saved.status, 200, `§7 save accepts an edit entry whose size inputs are wired — ${saved.json?.error ?? ""}`);
	const store = createWorkflowStore(storeDir);
	const stored = store.get("size-bind-edit");
	assert.deepEqual(rowsOf(sizeRows(stored.bindings)), ["4.width->width", "4.height->height"], "§7 the forced rows survive into index.json");

	/* The list row and the editor row no longer carry the 0.9.6 「主图定尺寸」 fields. */
	const listed = await call("/workflows", null, "GET");
	assert.equal(listed.status, 200, "§7 the list route answers");
	const row = listed.json.entries.find((entry) => entry.name === "size-bind-edit");
	assert.ok(row, "§7 the saved entry shows up in the list");
	for (const key of ["mainImageSized", "mainImageSizeNote"]) {
		assert.ok(!(key in row), `§7 the list row still carries ${key}`);
	}
	const editorRow = await call("/workflows/graph", { name: "size-bind-edit" });
	for (const key of ["mainImageSized", "mainImageSizeNote"]) {
		assert.ok(!(key in editorRow.json), `§7 the editor row still carries ${key}`);
	}

	/* save with the rows already present: still exactly one pair. */
	const again = await call("/workflows/save", { name: "size-bind-edit", kind: "edit", graph: MULTISLOT, bindings: stored.bindings, defaults: {} });
	assert.equal(again.status, 200);
	assert.equal(sizeRows(store.get("size-bind-edit").bindings).length, 2, "§7 re-saving does not duplicate the size rows");

	/* A wired NON-size binding is still refused — the exception did not widen the safety rule. */
	const refused = await call("/workflows/save", { name: "size-bind-wired", kind: "edit", graph: MULTISLOT, bindings: [{ node: "2", input: "input", ph: "image_name" }], defaults: {} });
	assert.equal(refused.status, 400, "§7 a wired image binding still answers 400");
	assert.match(refused.json.error, /input "input" of node "2" is wired to another node/u);
	assert.equal(store.get("size-bind-wired"), null, "§7 the refused entry was not stored");

	/* Another kind keeps the old refusal for the same rows. */
	const videoRows = await call("/workflows/save", { name: "size-bind-video", kind: "video", graph: MULTISLOT, bindings: sizeRows(autoBind(MULTISLOT, "edit")), defaults: {} });
	assert.equal(videoRows.status, 400, "§7 the size rows are not a free pass for a video entry");
	assert.match(videoRows.json.error, /is wired to another node/u);
	await rm(storeDir, { recursive: true, force: true });
	console.log("§7 analyze + save carry the forced binding, safety intact — ok");
}

/* ------------------------------------------------------------------ */
/* §8 applyBindings truncates the size chain                           */
/* ------------------------------------------------------------------ */

{
	const bindings = autoBind(MULTISLOT, "edit");
	const graph = structuredClone(MULTISLOT);
	applyBindings(graph, bindings, { width: 1536, height: 2048, prompt: "a red taxi" });
	assert.equal(graph["4"].inputs.width, 1536, "§8 the wired width becomes a NUMBER literal");
	assert.equal(graph["4"].inputs.height, 2048, "§8 the wired height becomes a NUMBER literal");
	assert.equal(typeof graph["4"].inputs.width, "number");
	assert.equal(graph["4"].inputs.prompt, "a red taxi", "§8 the other bindings still land");
	assert.deepEqual(graph["3"].inputs, { image: ["2", 0] }, "§8 the upstream size node stays in the graph (inert, harmless)");

	const untouched = structuredClone(MULTISLOT);
	applyBindings(untouched, bindings, { prompt: "only a prompt" });
	assert.deepEqual(untouched["4"].inputs.width, ["3", 0], "§8 no width param ⇒ the wire is kept (the preset's own chain still drives the size)");

	// the same on the real shipped preset, which is the case the acceptance names
	const shipped = await readJson(join(ROOT, "workflows", "minimax-h3-edit.json"));
	const shippedBindings = requiredEditSizeBindings(shipped, "edit", []);
	const shippedGraph = structuredClone(shipped);
	applyBindings(shippedGraph, shippedBindings, { width: 1024, height: 1536 });
	assert.equal(shippedGraph["178"].inputs.width, 1024, "§8 minimax-h3-edit: the easy imageSize wire is cut by the binding");
	assert.equal(shippedGraph["178"].inputs.height, 1536, "§8 minimax-h3-edit: same for height");
	console.log("§8 applyBindings writes literals over the wire — ok");
}

/* ------------------------------------------------------------------ */
/* §9 resolveSizeDefaults: 空参以图1尺寸为基准                          */
/* ------------------------------------------------------------------ */

{
	const work = await mkdtemp(join(tmpdir(), "dsh-size-base-"));
	await mkdir(join(work, "in"), { recursive: true });
	const exact = join(work, "in", "exact.bmp");
	const odd = join(work, "in", "odd.bmp");
	const tiny = join(work, "in", "tiny.bmp");
	await writeFile(exact, bmp(1536, 1024));
	await writeFile(odd, bmp(1000, 1500));
	await writeFile(tiny, bmp(20, 12));
	assert.deepEqual(readImageDimsHead(exact), { width: 1536, height: 1024 }, "§9 the fixture images are readable by the same sniffer runtime uses");

	assert.deepEqual(
		resolveSizeDefaults({ kind: "edit", mp: 1.2, multiple: 32, sizeProvided: false, entryHasWH: false, basePath: exact }),
		{ width: 1536, height: 1024 },
		"§9 no size + no defaults ⇒ 图1's own pixels, already aligned",
	);
	assert.deepEqual(
		resolveSizeDefaults({ kind: "edit", mp: 1.2, multiple: 32, sizeProvided: false, entryHasWH: false, basePath: odd }),
		{ width: 992, height: 1504 },
		"§9 an unaligned picture is snapped to the nearest multiple of 32 (1000→992, 1500→1504) — never below one step",
	);
	assert.deepEqual(
		resolveSizeDefaults({ kind: "edit", mp: 1.2, multiple: 32, sizeProvided: false, entryHasWH: false, basePath: tiny }),
		{ width: 32, height: 32 },
		"§9 a picture smaller than one step still gets one whole step, not 0",
	);
	assert.deepEqual(
		resolveSizeDefaults({ kind: "edit", mp: 1.2, multiple: 1, sizeProvided: false, entryHasWH: false, basePath: odd }),
		{ width: 1000, height: 1500 },
		"§9 multiple=1 passes the picture through untouched",
	);
	/* The fallback keeps the old behaviour — a missing or unreadable base image is not an error. */
	const missing = resolveSizeDefaults({ kind: "edit", mp: 1.2, multiple: 32, sizeProvided: false, entryHasWH: false, basePath: join(work, "in", "nope.bmp") });
	assert.ok(missing !== null && missing.width % 32 === 0 && missing.height % 32 === 0, "§9 unreadable base ⇒ a multiple-aligned fallback size");
	assert.ok(Math.abs((missing.width * missing.height) / 1e6 - 1.2) < 0.02, `§9 the fallback is the old editMp-sized square window (got ${missing.width}×${missing.height})`);
	const noBase = resolveSizeDefaults({ kind: "edit", mp: 1.2, multiple: 32, sizeProvided: false, entryHasWH: false });
	assert.deepEqual(noBase, missing, "§9 no basePath at all ⇒ the same fallback as before 0.9.8");
	/* Precedence untouched: an explicit size or an entry default still wins. */
	assert.equal(resolveSizeDefaults({ kind: "edit", mp: 1.2, multiple: 32, sizeProvided: true, entryHasWH: false, basePath: exact }), null, "§9 sizeProvided ⇒ no defaults written");
	assert.equal(resolveSizeDefaults({ kind: "edit", mp: 1.2, multiple: 32, sizeProvided: false, entryHasWH: true, basePath: exact }), null, "§9 the entry's own defaults win over 图1");
	/* kind=image keeps the old 1:1-at-mp rule — the base-image rule is edit-only. dimsOf: the mp fallback
	   comes from defaultWH, which also reports its fit errors (ratioError / areaError); the 图1 branch has
	   nothing to fit, so only the two numbers are compared here. */
	const dimsOf = (result) => (result === null ? null : { width: result.width, height: result.height });
	assert.deepEqual(dimsOf(resolveSizeDefaults({ kind: "image", mp: 0.9, multiple: 32, sizeProvided: false, entryHasWH: false, basePath: exact })), { width: 960, height: 960 }, "§9 image kind is unchanged (it has no 图1 to follow)");
	assert.equal(resolveSizeDefaults({ kind: "outpaint", mp: 1, multiple: 32, sizeProvided: false, entryHasWH: false, basePath: exact }), null, "§9 outpaint answers null as before");
	await rm(work, { recursive: true, force: true });
	console.log("§9 edit 空参 sizes off 图1, fallback intact — ok");
}

/* ------------------------------------------------------------------ */
/* §10 the 「基于主图尺寸」 recognition is gone                         */
/* ------------------------------------------------------------------ */

{
	/* The lib side is where the mark and the recognition could still be EMITTED, so the literal is banned
	   outright there. index.js / client/index.js belong to another member and may carry a migration comment
	   that NAMES the retired mark, so those two are checked for what they can wire up: an import of a
	   removed symbol, a call to the removed recognizer, and (asserted in §7 on real route rows) the fields
	   themselves. docs/0.7.1-incident/ and tmp-review/ hold historical copies and are not the plugin. */
	const emitFiles = ["lib/workflows.js", "lib/inspect.js", "lib/routes/workflows.js", "lib/routes/settings.js", "lib/runtime.js", "lib/pixels.js"];
	const wireFiles = ["index.js", "client/index.js"];
	for (const file of emitFiles) {
		const source = await readFile(join(ROOT, file), "utf8");
		assert.ok(!source.includes("[基于主图尺寸]"), `§10 ${file} still carries the 「基于主图尺寸」 catalog mark`);
		assert.ok(!/mainImageSizeOf\s*\(/u.test(source), `§10 ${file} still calls the removed recognizer`);
	}
	for (const file of [...emitFiles, ...wireFiles]) {
		const source = await readFile(join(ROOT, file), "utf8");
		assert.ok(!/import\s*\{[^}]*\b(?:mainImageSizeOf|MAIN_IMAGE_SIZE_MARK|MAIN_IMAGE_SIZE_NOTE|mainImageSizeEntryFields)\b[^}]*\}\s*from\s*"[^"]*workflows\.js"/su.test(source), `§10 ${file} still imports a removed symbol`);
	}
	const wfModule = await import("../lib/workflows.js");
	for (const name of ["mainImageSizeOf", "MAIN_IMAGE_SIZE_MARK", "MAIN_IMAGE_SIZE_NOTE", "mainImageSizeEntryFields"]) {
		assert.equal(name in wfModule, false, `§10 ${name} is no longer exported from lib/workflows.js`);
	}
	// the replacement is documented where the deletion happened
	const routesSource = await readFile(join(ROOT, "lib", "routes", "workflows.js"), "utf8");
	assert.match(routesSource, /forced width\/height binding/u, "§10 the save route says what replaced the read");
	console.log("§10 no 基于主图尺寸 recognition left in the plugin — ok");
}

/* ------------------------------------------------------------------ */
/* §11 the runtime READ path: an entry with no size row still obeys size */
/* ------------------------------------------------------------------ */

{
	/* t10 (t4 review 读链路): analyze and save inject the rows, but the submit half used to apply
	   entry.bindings exactly as stored. An entry that predates 0.9.8 — its index.json row has no width/height
	   binding, and the panel never re-saved it — therefore dropped params.width / params.height silently:
	   the preset's own GetImageSize chain kept driving the graph. The apply-bindings step re-derives the
	   forced rows now. This runs the graph half of a REAL attempt (inject → §6 bypass → bind), offline. */
	const legacyBindings = autoBind(MULTISLOT, "edit").filter((binding) => binding.ph !== "width" && binding.ph !== "height");
	assert.equal(sizeRows(legacyBindings).length, 0, "§11 the fixture entry carries no size row at all (that IS the pre-0.9.8 store row)");
	const legacyEntry = () => ({ name: "legacy-edit", kind: "edit", bindings: structuredClone(legacyBindings), defaults: {} });
	const attemptStep = (id) => {
		const found = RUN_ATTEMPT_STEPS.find((candidate) => candidate.id === id);
		assert.ok(found !== undefined, `§11 RUN_ATTEMPT_STEPS 里有 id="${id}"`);
		return found;
	};
	const graphSteps = [attemptStep("inject-placeholders"), attemptStep("bypass-selector"), attemptStep("apply-bindings")];

	const sized = { kind: "edit", entry: legacyEntry(), graph: structuredClone(MULTISLOT), fullParams: { prompt: "keep the subject", width: 1536, height: 1024 }, explicitSize: true };
	await runSteps(graphSteps, sized);
	assert.equal(sized.injected["4"].inputs.width, 1536, "§11 旧条目 + 显式宽高 ⇒ 消费节点那一格变成数字字面量，size 真的生效");
	assert.equal(sized.injected["4"].inputs.height, 1024, "§11 同样作用于 height");
	assert.ok(!Array.isArray(sized.injected["4"].inputs.width), "§11 提交图里那条 GetImageSize 连线被真实截断");
	assert.deepEqual(sized.injected["3"].inputs, { image: ["2", 0] }, "§11 尺寸生产者仍留在图里（惰性，无害）");
	assert.equal(sizeRows(sized.entry.bindings).length, 0, "§11 现算不回填：存储里的条目档一个字没改");

	/* The other half of the safety argument: no size parameter ⇒ the row is never applied ⇒ the preset's own
	   chain drives the size. That is why a ResolutionSelector / megapixel entry cannot be harmed here. */
	const idle = { kind: "edit", entry: legacyEntry(), graph: structuredClone(MULTISLOT), fullParams: { prompt: "keep the subject" }, explicitSize: false };
	await runSteps(graphSteps, idle);
	assert.deepEqual(idle.injected["4"].inputs.width, ["3", 0], "§11 没有宽高参数 ⇒ 连线原样保留（不误伤自带尺寸链的条目）");
	assert.deepEqual(idle.injected["4"].inputs.height, ["3", 1], "§11 height 同理");
	/* What no offline harness can reach: runAttempt has to hand `kind` to the attempt chain, otherwise the
	   rule above is dead code that only this suite's hand-built state would ever trigger. Both halves are
	   pinned against the source for exactly that reason. */
	const runtimeSource = await readFile(join(ROOT, "lib", "runtime.js"), "utf8");
	assert.match(runtimeSource, /applyBindings\(injected, withRequiredEditSizeBindings\(injected, kind, entry\.bindings \?\? \[\]\), fullParams\)/u, "§11 源码钉：attempt 链那一棒确实现算了强制宽高（不是只有本套件手工拼 state 才走到这条）");
	assert.match(runtimeSource, /const attemptState = \{[^}]*\bkind\b[^}]*\};/u, "§11 源码钉：runAttempt 把 kind 交给 attempt 链 —— 少了 kind，上面那条规则会静默失效");
	console.log("§11 the runtime read path honours an explicit size even for an entry that stores no size binding — ok");
}

/* ------------------------------------------------------------------ */
/* §12 the runtime PREPARE path: 空参 sizes off 图1 through the steps    */
/* ------------------------------------------------------------------ */

{
	/* §9 pins the resolver; this pins the PLUMBING around it: the size-defaults step is what turns
	   params.image_path — absolute, or a bare name against sessionCwd — into the basePath the 图1 rule reads,
	   it must not touch the run when the caller named a size or the entry pinned one, and it runs before the
	   upload steps (an upload can never change the size decision). */
	const work = await mkdtemp(join(tmpdir(), "dsh-size-runtime-"));
	const QUIET = { warn() {}, log() {}, error() {} };
	await mkdir(join(work, "settings"), { recursive: true });
	await mkdir(join(work, "in"), { recursive: true });
	/* 全局档故意只给 editMp/editMultiple 有意义：拿错 kind 的值就会算错数，断言不可能是巧合。 */
	await writeFile(join(work, "settings", "settings.json"), JSON.stringify({ imageMp: 0.9, imageMultiple: 8, editMp: 1.2, editMultiple: 32, imageSizeMode: "auto", editSizeMode: "auto", imageCount: 1, editCount: 1, outpaintCount: 1, ttsCount: 1, videoMp: 0.7, videoMultiple: 32 }));
	setSettingsStore(createSettingsStore(join(work, "settings"), { log: QUIET }));
	await writeFile(join(work, "in", "exact.bmp"), bmp(1536, 1024));
	await writeFile(join(work, "in", "odd.bmp"), bmp(1000, 1500));

	const prepareStep = (id) => {
		const found = RUN_PREPARE_STEPS.find((candidate) => candidate.id === id);
		assert.ok(found !== undefined, `§12 RUN_PREPARE_STEPS 里有 id="${id}"`);
		return found;
	};
	const sizeSteps = [prepareStep("size-context"), prepareStep("stop-gate"), prepareStep("size-defaults")];
	const runSize = async (params, entry = { name: "legacy-edit", kind: "edit", bindings: [], defaults: {} }) => {
		const state = { kind: "edit", config: {}, entry, params, sessionCwd: work, baseParams: {}, graph: structuredClone(MULTISLOT) };
		await runSteps(sizeSteps, state);
		return state.baseParams;
	};
	const dims = (base) => ({ width: base.width, height: base.height });

	assert.deepEqual(dims(await runSize({ image_path: join(work, "in", "odd.bmp") })), { width: 992, height: 1504 }, "§12 空参 + 绝对 image_path ⇒ baseParams = 图1 按 multiple 对齐（1000×1500 → 992×1504）");
	assert.deepEqual(dims(await runSize({ image_path: join("in", "odd.bmp") })), { width: 992, height: 1504 }, "§12 只给文件名 ⇒ 走 sessionCwd，同一个尺寸（image2..8 永不参与）");
	assert.deepEqual(dims(await runSize({ image_path: join(work, "in", "exact.bmp"), image2: join(work, "in", "odd.bmp") })), { width: 1536, height: 1024 }, "§12 多图条目仍以图1（image_path）为准");
	const fallback = await runSize({ image_path: join(work, "in", "nope.bmp") });
	assert.ok(fallback.width % 32 === 0 && fallback.height % 32 === 0 && Math.abs((fallback.width * fallback.height) / 1e6 - 1.2) < 0.02, `§12 图读不到 ⇒ 回退 0.9.7 的 editMp 方窗（实得 ${fallback.width}×${fallback.height}）`);
	assert.deepEqual(dims(await runSize({})), dims(fallback), "§12 完全没有 image_path 的 edit 条目维持原行为");
	/* Precedence, through the same steps: the caller's size, the entry's own defaults and a selector-driven
	   entry all keep the runtime from inventing a size off 图1. */
	const explicit = await runSize({ image_path: join(work, "in", "exact.bmp"), width: 1024, height: 1024 });
	assert.equal(explicit.width === undefined && explicit.height === undefined, true, "§12 调用方给了 size ⇒ 运行期不写默认，图1 不驱动尺寸");
	const pinned = await runSize({ image_path: join(work, "in", "exact.bmp") }, { name: "pinned", kind: "edit", bindings: [], defaults: { width: 640, height: 480 } });
	assert.equal(pinned.width === undefined && pinned.height === undefined, true, "§12 条目自带 defaults 命中 ⇒ size-defaults 什么都不写（entryHasWH 语义未被 0.9.8 改变）");
	const selector = await runSize({ image_path: join(work, "in", "exact.bmp") }, { name: "selector-edit", kind: "edit", bindings: [{ node: "20", input: "megapixel", ph: "megapixel" }], defaults: {} });
	assert.equal(selector.width === undefined && selector.height === undefined, true, "§12 走 ResolutionSelector 的条目不适用 图1 规则（entryHasSelector 照旧短路）");

	/* Step order: the size decision is made off the file on disk, never off an upload result. */
	const ids = RUN_PREPARE_STEPS.map((candidate) => candidate.id);
	assert.ok(ids.indexOf("size-context") < ids.indexOf("size-defaults"), "§12 size-context 必须先跑（sizeProvided / entryHasSelector / sizeMode 是它的输出）");
	assert.ok(ids.indexOf("size-defaults") < ids.indexOf("upload-image-path"), "§12 size-defaults 先于 upload-image-path ⇒ 尺寸判定不看上传结果");
	assert.ok(ids.indexOf("size-defaults") < ids.indexOf("upload-image-slots"), "§12 size-defaults 先于 upload-image-slots ⇒ 多图槽同理");
	await rm(work, { recursive: true, force: true });
	console.log("§12 the prepare half feeds 图1 into the size defaults and keeps the old precedence — ok");
}

console.log("verify-edit-size-bindings: all assertions passed");
