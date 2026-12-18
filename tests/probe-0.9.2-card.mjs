/* probe-0.9.2-card.mjs — 0.9.2 T1 勘探探针（不进闸门，别挂进 npm test）
   目的：把 0.9.2 那十条真机反馈里「画布 + 四行输入」这一坨（③④⑤⑥⑦⑧⑨⑩）在假 DOM 里真的渲一遍，
   把真实取值打出来，别停在读代码。切法与 tests/verify-outpaint-card-render.mjs 同一对锚点
   （现势 client/index.js :9183–:10831 那段），求值后喂最小 React + 桩 window.fetch。
   跑法：& D:\DeepseekHarness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe tests/probe-0.9.2-card.mjs
   只读 client/index.js / lib/outpaint.js，不改任何产品文件。样例数字取自用户截图那一场：
   1024×1024 的 Cat_00100_clean.png（见 docs/0.9.2-exploration.md）。
   〔0.9.2 收口（I1，2026-12-08）〕把 label 串同步到客户端新文案：比例行现在叫「X扩比例 %」（client/index.js:11412），
   不改这里 V1 全量里这支探针就取不到节点、在 :303 崩（docs/0.9.2-verify.md §3.1 那唯一一条红）。
   下面各节打印的都是【现字节】读数；结论行按 0.9.2 改口，只把 0.9.1 当时的旧读数留成一句指针。探针仍零断言、不写盘。 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = join(import.meta.dirname, "..");
const CLIENT_SRC = readFileSync(join(ROOT, "client", "index.js"), "utf8");
const KERNEL = await import(pathToFileURL(join(ROOT, "lib", "outpaint.js")).href);

const cut = (from, to) => {
	const i = CLIENT_SRC.indexOf(from);
	const j = CLIENT_SRC.indexOf(to);
	if (i < 0 || j <= i) throw new Error(`锚点没命中：${from} / ${to}`);
	return CLIENT_SRC.slice(i, j);
};
const BASE_SRC = cut("const ComfyBoundaryBase =", "class ComfyTtsCardBoundary");
const REGION_SRC = cut('const OUTPAINT_FORM_RUN_ROUTE = "/comfyui/outpaint/run";', "function ComfyTtsFormCardSafe");
const ASSET_MEDIA_BROKEN_OF = new Function(`${(CLIENT_SRC.match(/const assetMediaBrokenOf = [^\n]*/) || [""])[0]}\nreturn assetMediaBrokenOf;`)();
const ASSET_RAW_SRC_OF = new Function(`${(CLIENT_SRC.match(/const assetRawSrcOf = [^\n]*/) || [""])[0]}\nreturn assetRawSrcOf;`)();
const TOOL_NAME = (/const OUTPAINT_FORM_TOOL_NAME = "([^"]*)";/.exec(CLIENT_SRC) || [])[1];

/* ---------- 最小 React（同一思路：vnode + hooks 游标 + effect 当场跑） ---------- */
const h = (type, props, ...children) => ({ __el: true, type, props: props ?? null, children });
const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

const makeHarness = (opts = {}) => {
	const fetchCalls = [];
	const windowStub = {
		URLSearchParams: globalThis.URLSearchParams,
		requestAnimationFrame: () => 1,
		cancelAnimationFrame: () => {},
		fetch: (url) => {
			fetchCalls.push(url);
			throw new Error("没给 fetch 桩");
		},
	};
	if (opts.fetch) windowStub.fetch = (url, init) => (fetchCalls.push(url), opts.fetch(url, init));
	const errors = [];
	let cursor = 0;
	const slots = [];
	const ReactStub = {
		useRef: (initial) => {
			const i = cursor++;
			if (slots.length <= i) slots[i] = { current: initial };
			return slots[i];
		},
		useState: (initial) => {
			const i = cursor++;
			if (slots.length <= i) slots[i] = { value: typeof initial === "function" ? initial() : initial };
			return [
				slots[i].value,
				(next) => {
					slots[i].value = typeof next === "function" ? next(slots[i].value) : next;
				},
			];
		},
		useMemo: (fn, deps) => {
			const i = cursor++;
			if (!(slots[i] && sameDeps(slots[i].deps, deps))) slots[i] = { value: fn(), deps };
			return slots[i].value;
		},
		useEffect: (fn, deps) => {
			const i = cursor++;
			if (slots[i] && sameDeps(slots[i].deps, deps)) return undefined;
			if (slots[i] && typeof slots[i].cleanup === "function") {
				try {
					slots[i].cleanup();
				} catch {}
			}
			slots[i] = { deps, cleanup: undefined };
			const cleanup = fn();
			if (typeof cleanup === "function") slots[i].cleanup = cleanup;
			return undefined;
		},
	};
	let suppressed = null;
	const walk = (node) => {
		if (node === null || node === undefined || node === false || node === true) return null;
		if (typeof node === "string" || typeof node === "number") return { text: String(node) };
		if (Array.isArray(node)) return node.map(walk).filter(Boolean);
		if (!node.__el) return null;
		if (suppressed && suppressed.has(node)) return null;
		const children = node.children.flat(Infinity).filter(Boolean);
		if (typeof node.type === "string") return { tag: node.type, props: node.props ?? {}, children: children.map(walk).filter(Boolean) };
		if (typeof node.type === "function" && node.type.prototype && typeof node.type.prototype.render === "function") {
			const i = cursor++;
			const props = { ...(node.props || {}), children: children.length === 1 ? children[0] : children };
			if (!slots[i]) slots[i] = { inst: new node.type(props) };
			else slots[i].inst.props = props;
			const inst = slots[i].inst;
			try {
				return walk(inst.render());
			} catch (error) {
				errors.push(error);
				inst.setState({ error });
				const outer = suppressed;
				suppressed = new WeakSet(children.filter((c) => c && typeof c === "object"));
				const fallback = walk(inst.render());
				suppressed = outer;
				return fallback;
			}
		}
		if (typeof node.type === "function") return walk(node.type({ ...(node.props || {}), children }));
		return null;
	};
	return { windowStub, fetchCalls, errors, ReactStub, pass: (root) => ((cursor = 0), walk(root)) };
};

const instantiate = (opts = {}) => {
	const harness = makeHarness(opts);
	const postCalls = [];
	const factory = new Function(
		"React",
		"h",
		"window",
		"assetMediaBrokenOf",
		"assetRawSrcOf",
		"assetLightbox",
		"jsonPostStatus",
		"OUTPAINT_FORM_TOOL_NAME",
		[
			BASE_SRC,
			REGION_SRC,
			"return { ComfyOutpaintFormCardSafe, ComfyOutpaintFormNode, outpaintPreviewOf, outpaintEquivalentOf, outpaintFrameGeomOf, outpaintViewGeomOf, outpaintPanClampOf, outpaintFrameDragOf, outpaintRunBodyOf, outpaintInputPadOf, OUTPAINT_FORM_FRAME_EDGES, OUTPAINT_FORM_PREVIEW_MAX, OUTPAINT_FORM_RATIO_TOKENS, OUTPAINT_FORM_EDGE_LABELS, OUTPAINT_FORM_EDGE_KEYS, OUTPAINT_FORM_VIEWPORT_H };",
		].join("\n"),
	);
	const api = factory(
		harness.ReactStub,
		h,
		harness.windowStub,
		ASSET_MEDIA_BROKEN_OF,
		ASSET_RAW_SRC_OF,
		() => h("div", { "data-stub-lightbox": "true" }, "灯箱桩"),
		async (path, body) => {
			postCalls.push({ path, body });
			return { ok: true, status: 200, data: { runId: "probe-run", files: [] } };
		},
		TOOL_NAME,
	);
	return { api, harness, postCalls };
};

const flatten = (tree, out = []) => {
	if (!tree) return out;
	if (Array.isArray(tree)) {
		for (const item of tree) flatten(item, out);
		return out;
	}
	out.push(tree);
	if (tree.children) for (const child of tree.children) flatten(child, out);
	return out;
};
const nodes = (tree) => flatten(tree).filter((n) => n.tag);
const withAttr = (tree, attr) => nodes(tree).filter((n) => n.props && attr in n.props);
const textOf = (tree) => flatten(tree).filter((n) => n.text).map((n) => n.text).join(" | ");
const geoOf = (tree) => {
	const hit = /目标画布 [^·]+ · latent [^·]+/.exec(textOf(tree));
	return hit ? hit[0] : "";
};
const styleOf = (tree, attr) => {
	const n = withAttr(tree, attr)[0];
	return n ? n.props.style ?? {} : {};
};
const px = (v) => Number(String(v).replace("px", ""));
const inputs = (tree) => nodes(tree).filter((n) => n.tag === "input");
const inputByLabel = (tree, label) => inputs(tree).find((n) => n.props["aria-label"] === label);
const btnByText = (tree, re) => nodes(tree).find((n) => n.tag === "button" && re.test(textOf(n)));
const blockOf = (args) => ({ kind: "tool-result", call: { name: TOOL_NAME, argsRaw: JSON.stringify(args) }, content: [] });
const line = (s) => console.log(`    ${s}`);
const head = (s) => console.log(`\n===== ${s} =====`);

/* ---------- 现场夹具（用户截图那一场：1024×1024 的 Cat_00100_clean.png） ---------- */
const SRC_URL = "/comfyui/outpaint/source?image=C%3A%5Cpics%5CCat_00100_clean.png&sig=beefcafe&sessionId=sess-1";
const boardPayload = (over = {}) => ({
	workflow: "qwen-gh-outpaint",
	workflowDefaulted: false,
	source: { name: "Cat_00100_clean.png", width: 1024, height: 1024, url: SRC_URL },
	kit: { detected: true, level: "goohai-board", boardNode: "12", cropNode: "13", restoreNode: "14", ratioSupport: true, classes: [] },
	padRule: { min: -3000, max: 3000 },
	limits: { marginAbs: 3000, maxSingleSideCrop: 4096 },
	notes: [],
	padColor: "#808080",
	...over,
});
const cardArgs = (over = {}) => ({
	image: "C:\\pics\\Cat_00100_clean.png",
	workflow: "qwen-gh-outpaint",
	mode: "pixels",
	padsPx: { left: 128, right: 128, top: 64, bottom: 64 },
	snap: 16,
	count: 2,
	prompt: "延展",
	debug: true, // 只要那行 data-outpaint-view-debug（内容/fit/平移 现算值）
	...over,
});

async function render(argsOver = {}, payloadOver = {}) {
	const inst = instantiate({ fetch: () => Promise.resolve({ ok: true, status: 200, json: async () => boardPayload(payloadOver) }) });
	const root = () => h(inst.api.ComfyOutpaintFormCardSafe, { block: blockOf(cardArgs(argsOver)), sessionId: "sess-1", cwd: ROOT });
	inst.harness.pass(root());
	await new Promise((r) => setTimeout(r, 0));
	const tree = inst.harness.pass(root());
	return { ...inst, root, tree, rerender: () => inst.harness.pass(root()) };
}

/* ================= ②：不带 preview 的 comfy_outpaint 调用照样出表 ================= */
head("② 表门控：args 里没有任何 preview 键");
{
	const r = await render();
	line(`卡片渲出来了？ ${withAttr(r.tree, "data-comfyui-outpaint-card").length ? "是（一张表）" : "否"}`);
	line(`data-outpaint-preview-flag 旗标行：${withAttr(r.tree, "data-outpaint-preview-flag").length} 处（旗标行只在 preview=true 时出现）`);
	line(`board 请求：${r.harness.fetchCalls.length} 次 → ${String(r.harness.fetchCalls[0]).slice(0, 96)}…`);
	line(`落进边界的错误：${r.harness.errors.length}`);
	line("→ 0.9.2 结论：服务端仍只有 preview===true 才早退（index.js:2400-2401），客户端 fold 现在也看旗标（client/index.js:718-727 的 outpaintFormPreviewCallOf ⇒ 非 preview 的调用不立这张卡）。本探针直接挂 ComfyOutpaintFormCardSafe、绕过 fold，所以这里照样渲出一张表；fold 那两层由 tests/outpaint_form_fixture_test.cjs 的 runOnly / mixed2 夹具钉住。");
}

/* ================= ③：拖深灰网格空白区没反应 ================= */
head("③ 画布平移：现场量级视口 vs 回归网那口 100×100 假视口");
{
	for (const box of [
		{ w: 720, h: 320, tag: "现场量级（卡片宽 ≈720，canvas 高 = OUTPAINT_FORM_VIEWPORT_H）" },
		{ w: 100, h: 100, tag: "tests/verify-outpaint-card-render.mjs:725 的假视口" },
	]) {
		const r = await render();
		const fake = { clientWidth: box.w, clientHeight: box.h, setPointerCapture: () => {}, releasePointerCapture: () => {} };
		const ev = (x, y) => ({ clientX: x, clientY: y, pointerId: 7, currentTarget: fake, stopPropagation: () => {}, preventDefault: () => {} });
		const layer = styleOf(r.tree, "data-outpaint-view-layer");
		line(`${box.tag}：视口 ${box.w}×${box.h} · 内容 ${layer.width}×${layer.height} ⇒ 可拖余量 ${[(px(layer.width) - box.w) / 2, (px(layer.height) - box.h) / 2].join(" / ")}`);
		withAttr(r.tree, "data-outpaint-canvas")[0].props.onPointerDown(ev(300, 200));
		r.rerender();
		withAttr(r.tree, "data-outpaint-canvas")[0].props.onPointerMove(ev(420, 120));
		const moved = r.rerender();
		line(`  拖 +120/−80 之后：backgroundPosition=${styleOf(moved, "data-outpaint-canvas").backgroundPosition} · transform=${styleOf(moved, "data-outpaint-view-layer").transform}`);
		const dbg = withAttr(moved, "data-outpaint-view-debug")[0];
		line(`  view-debug：${dbg ? textOf(dbg) : "(无)"}`);
	}
	const r = await render();
	const fake = { clientWidth: 720, clientHeight: 320, setPointerCapture: () => {}, releasePointerCapture: () => {} };
	const ev = (x, y) => ({ clientX: x, clientY: y, pointerId: 7, currentTarget: fake, stopPropagation: () => {}, preventDefault: () => {} });
	for (let i = 0; i < 8; i += 1) {
		const t = r.rerender();
		withAttr(t, "data-outpaint-view").find((n) => n.props["data-outpaint-view"] === "in").props.onClick();
	}
	const zoomed = r.rerender();
	line(`放大 8 档（视角 ${textOf(withAttr(zoomed, "data-outpaint-view-readout")[0])}）后再拖：内容 ${styleOf(zoomed, "data-outpaint-view-layer").width}×${styleOf(zoomed, "data-outpaint-view-layer").height}`);
	withAttr(zoomed, "data-outpaint-canvas")[0].props.onPointerDown(ev(300, 200));
	const downTree = r.rerender();
	withAttr(downTree, "data-outpaint-canvas")[0].props.onPointerMove(ev(420, 120));
	const moved2 = r.rerender();
	line(`  ⇒ backgroundPosition=${styleOf(moved2, "data-outpaint-canvas").backgroundPosition}（内容比视口大了才允许平移）`);
	line("→ 0.9.2 结论：outpaintPanClampOf（client/index.js:10144-10171，新常量 OUTPAINT_FORM_PAN_KEEP_PX=48 :9788）在内容比视口小时给出真实余量，beginPan 改从 canvasRef.current 量视口 ⇒ 现场也能拖。");
	line("→ 注意：本探针从不填 canvasRef.current（只把假视口塞进 ev().currentTarget）⇒ 走 client/index.js:10152-10156「量不到就钳 0」的兜底，所以 backgroundPosition 打成 0px 0px，这一行不能当 ③ 的反证。真接上 ref 的 720×320 实测是 \"120px -80px\"，钉在 tests/verify-outpaint-card-render.mjs:1563。0.9.1 当时的旧口径（free=(extent−viewport)/2 取负钉 0 ⇒ 现场永远钉死、100×100 假视口才测得到「能拖」）留在 docs/0.9.2-exploration.md ③。");
}

/* ================= ⑤：改一边 ⇒ 原图块自己缩小 ================= */
head("⑤ 视图自适应：把右边距从 128 改成 800，原图块跟着缩");
{
	const r = await render();
	const before = styleOf(r.tree, "data-outpaint-source-img");
	const dbg0 = withAttr(r.tree, "data-outpaint-view-debug")[0];
	const box = styleOf(r.tree, "data-outpaint-source-box");
	line(`改前：原图 img ${before.width}×${before.height} · 原图块 ${box.width}×${box.height} · ${dbg0 ? textOf(dbg0) : ""}`);
	const right = inputByLabel(r.tree, "右扩像素");
	line(`右扩像素 input：value=${JSON.stringify(right.props.value)} placeholder=${JSON.stringify(right.props.placeholder)} step=${right.props.step}`);
	right.props.onChange({ target: { value: "800" } });
	const after = r.rerender();
	const img2 = styleOf(after, "data-outpaint-source-img");
	const dbg1 = withAttr(after, "data-outpaint-view-debug")[0];
	line(`改后：原图 img ${img2.width}×${img2.height}（${Math.round((px(img2.width) / px(before.width)) * 100)}% 于改前）· ${dbg1 ? textOf(dbg1) : ""}`);
	line(`  卡上读数：${geoOf(after)}`);
	line("→ 0.9.2 结论：fit 只在首趟按原图长边锁一次（client/index.js:10981 fitLockRef = useRef(0) + :10990-10991；resetView :11084-11087 才重算）⇒ 上面「改后」那行应显示 100% 于改前，视图不再随参数缩放。0.9.1 当时的旧口径（fit=outpaintFitOf(preview.canvas,260) 按目标画布长边算，右边距 128→800 时原图块 208px→136px）留在 docs/0.9.2-exploration.md ⑤。");
}

/* ================= ⑥：只能拖右/下 ================= */
head("⑥ 目标图手柄：边集合 + 假想的 left/top 拖拽");
{
	const r = await render();
	const api = r.api;
	line(`OUTPAINT_FORM_FRAME_EDGES = ${JSON.stringify(api.OUTPAINT_FORM_FRAME_EDGES)}（:9686）`);
	line(`渲出的手柄：${withAttr(r.tree, "data-outpaint-frame-handle").map((n) => n.props["data-outpaint-frame-edge"]).join(",")} · 缩放手柄 ${withAttr(r.tree, "data-outpaint-scale-handle").length} 个`);
	const preview = api.outpaintPreviewOf(boardPayload().source, { mode: "pixels", pads: { left: 128, right: 128, top: 64, bottom: 64 }, ratios: { left: 0, right: 0, top: 0, bottom: 0 }, ratio: "1:1", mp: 1, width: 1024, height: 1024, scale: 1, snap: 16 }, { padRule: boardPayload().padRule, limits: boardPayload().limits });
	for (const edge of ["left", "top", "right", "bottom"]) {
		const out = api.outpaintFrameDragOf(preview, "pixels", edge, { x: -120, y: 0 }, 16);
		line(`  outpaintFrameDragOf(preview,"frame",${JSON.stringify(edge)},Δx=−120,snap=16) → ${out === null ? "null（这一边不存在拖拽语义）" : JSON.stringify(out.patch)}`);
	}
	line(`  0.9.1 当时 right 那支的换算锚在左/上（right = round(snapStep(canvas.w − base.w − pads.left))）；0.9.2 已按那句镜像实现：左边锚 pads.right、上边锚 pads.bottom（outpaintFrameDragOf :9929-9989）`);
	line("→ 0.9.2 结论：六枚边缘手柄无条件挂载（OUTPAINT_FORM_FRAME_EDGES = left/top/right/bottom/corner/cornerTL，:9786；渲染 :11645-11651）⇒ 上面四行都应给出 patch，不再是 null；0.9.1 当时只有 right/bottom 可拖（硬编码边集合，与命中区大小无关，HIT_PX=16 本来就够）。");
}

/* ================= ⑦⑨：placeholder 到底显不显示、口径是什么 ================= */
head("⑦⑨ 四行输入：value / placeholder 实况（placeholder 在有值的受控 input 上永远不会画出来）");
{
	const r = await render();
	const E = r.api.OUTPAINT_FORM_EDGE_LABELS;
	for (const edge of r.api.OUTPAINT_FORM_EDGE_KEYS) {
		for (const kind of ["扩像素", "扩比例 %"]) {
			const n = inputByLabel(r.tree, `${E[edge]}${kind}`);
			line(`${E[edge]}${kind}: value=${JSON.stringify(n.props.value)} type=${n.props.type} step=${n.props.step} placeholder=${JSON.stringify(n.props.placeholder)}`);
		}
	}
	for (const label of ["目标宽", "目标高"]) {
		const n = inputByLabel(r.tree, label);
		line(`${label}: value=${JSON.stringify(n.props.value)} step=${n.props.step} placeholder=${JSON.stringify(n.props.placeholder)}`);
	}
	const eq0 = r.api.outpaintEquivalentOf(
		r.api.outpaintPreviewOf(boardPayload().source, { mode: "pixels", pads: { left: 128, right: 128, top: 64, bottom: 64 }, ratios: { left: 0, right: 0, top: 0, bottom: 0 }, ratio: "1:1", mp: 1, width: 1024, height: 1024, scale: 1, snap: 16 }, { padRule: boardPayload().padRule, limits: boardPayload().limits }),
		{ mode: "pixels", pads: { left: 128, right: 128, top: 64, bottom: 64 }, ratios: { left: 0, right: 0, top: 0, bottom: 0 }, ratio: "1:1", mp: 1, width: 1024, height: 1024, scale: 1, snap: 16 },
	);
	line(`equivalent.ratios（现在的「比例」口径 = pad/side 两位小数）= ${JSON.stringify(eq0.ratios)} · pads=${JSON.stringify(eq0.pads)} · canvas=${eq0.canvas.width}×${eq0.canvas.height} · ratioToken=${eq0.ratioToken} · mp=${eq0.mp}`);
	line(`换成百分比口径就是：${Object.entries(eq0.ratios).map(([k, v]) => `${k} ${Math.round(v * 1000) / 10}%`).join(" · ")}`);
	line("→ 0.9.2 结论：比例行改成百分比口径（label「X扩比例 %」、step=any、placeholder 是联动出来的百分比，client/index.js:11410-11412，上限 OUTPAINT_FORM_RATIO_PERCENT_MAX=300 :9654 ⇒ 输入 20 = 20%，默认 0%）；目标宽高两框默认留空、placeholder 就是联动等效宽高（:11451 / :11453，0.9.2 ⑨）⇒ 这两格现在真会画出 placeholder。0.9.1 当时的旧读数（四边默认 0 + 目标宽高常驻 1024 ⇒ 受控 value 恒非空、浏览器永不画 placeholder）留在 docs/0.9.2-exploration.md ⑦⑨。");
}

/* ================= ⑧：固定比例输入 1.2 会不会被截断 ================= */
head("⑧ 「固定比例」输入 1.2：客户端到哪一层还带着小数");
{
	const r = await render();
	const left = inputByLabel(r.tree, "左扩比例 %");
	left.props.onChange({ target: { value: "1.2" } });
	const t1 = r.rerender();
	line(`改后 input value=${JSON.stringify(inputByLabel(t1, "左扩比例 %").props.value)}（客户端 draft 保住了小数）`);
	line(`  卡上读数：${geoOf(t1)}`);
	const submit = btnByText(t1, /生成扩图|扩图执行中/);
	await submit.props.onClick();
	await new Promise((r2) => setTimeout(r2, 0));
	line(`  提交 body = ${JSON.stringify(r.postCalls[0] && r.postCalls[0].body)}`);
	const ratioExpandOf = KERNEL.ratioExpandToPixels;
	if (typeof ratioExpandOf === "function") {
		line(`  服务端 ratioExpandToPixels(1024, 1.2) = ${ratioExpandOf(1024, 1.2)}（lib/outpaint.js:221 的 Math.trunc 只截像素，不截比例）`);
	} else {
		line("  （KERNEL 未导出 ratioExpandToPixels，改读源码 lib/outpaint.js:221 的 Math.trunc）");
	}
	line("→ 0.9.2 结论：比例行 step 已是 any（钉在 tests/verify-outpaint-card-render.mjs:1245），框里输入 1.2 ⇒ 占位显示 1.2%、提交体 ratios.left=0.012（百分比 ÷100，:1260-1261），小数一路不丢；0.9.1 那枚 step=0.1 的浏览器校正就是 ⑧ 真机截断的归因（docs/0.9.2-exploration.md §8）。像素行仍 step=1，作对照未放宽。");
}

/* ================= ⑩：点目标比例档 ⇒ 原图块被灰底盖住/裁光 ================= */
head("⑩ 点「目标比例」那颗 chip：原图块在画布里的实际位置与尺寸");
{
	for (const token of ["16:9", "9:16", "1:1"]) {
		const r = await render();
		const chip = nodes(r.tree).find((n) => n.tag === "button" && textOf(n) === token);
		if (!chip) {
			line(`${token}: 卡上没有这颗 chip`);
			continue;
		}
		chip.props.onClick();
		const t = r.rerender();
		const stage = styleOf(t, "data-outpaint-stage");
		const box = styleOf(t, "data-outpaint-source-box");
		const img = styleOf(t, "data-outpaint-source-img");
		const ghost = styleOf(t, "data-outpaint-source-ghost");
		const inStageLeft = px(box.left) - px(stage.left);
		const inStageTop = px(box.top) - px(stage.top);
		const visibleW = Math.max(0, Math.min(inStageLeft + px(box.width), px(stage.width)) - Math.max(inStageLeft, 0));
		const visibleH = Math.max(0, Math.min(inStageTop + px(box.height), px(stage.height)) - Math.max(inStageTop, 0));
		line(`${token}: stage ${stage.width}×${stage.height} · 原图块 ${box.width}×${box.height} @(${box.left},${box.top}) · ghost ${ghost.width}×${ghost.height} @(${ghost.left},${ghost.top})`);
		line(`    原图在灰底内的可见面积 ${visibleW}×${visibleH}（占原图块 ${Math.round((visibleW * visibleH) / (px(box.width) * px(box.height)) * 100)}%）· img 节点 ${withAttr(t, "data-outpaint-source-img").length} 个 · 读数 ${geoOf(t)}`);
	}
	/* ⑩ 的下半句：用户说「再点画布区域，原图才回来」。假设是手指按在【原图块】上挪了一点点
	   ⇒ beginDrag("body","")(:10863) → outpaintBodyDragOf(:9734) 把每条 pad 夹进 [0,3000]
	   ⇒ chip 带来的负 pad（裁切）被抹平成 ≥0 ⇒ 裁切撤销 ⇒ 原图块完整可见（并且 mode 被 switched 成 pixels）。 */
	for (const token of ["16:9", "9:16"]) {
		const r = await render();
		const chip = nodes(r.tree).find((n) => n.tag === "button" && textOf(n) === token);
		chip.props.onClick();
		const before = r.rerender();
		const padVals = (tree) => r.api.OUTPAINT_FORM_EDGE_KEYS.map((k) => inputByLabel(tree, `${r.api.OUTPAINT_FORM_EDGE_LABELS[k]}扩像素`).props.value).join("/");
		const snap = (tree) => {
			const st = styleOf(tree, "data-outpaint-stage");
			const bx = styleOf(tree, "data-outpaint-source-box");
			const il = px(bx.left) - px(st.left);
			const it = px(bx.top) - px(st.top);
			const vw = Math.max(0, Math.min(il + px(bx.width), px(st.width)) - Math.max(il, 0));
			const vh = Math.max(0, Math.min(it + px(bx.height), px(st.height)) - Math.max(it, 0));
			return `stage ${st.width}×${st.height} · 原图块 ${bx.width}×${bx.height} @(${bx.left},${bx.top}) · 可见 ${vw}×${vh} · ${(/四边 [^·|]+/.exec(textOf(tree)) || [""])[0]}`;
		};
		line(`  ${token} 按下原图块前：四边 input=${padVals(before)} · ${snap(before)} · 档位 ${withAttr(before, "data-outpaint-mode").map((n) => `${n.props["data-outpaint-mode"]}=${n.props["data-outpaint-row-active"]}`).join(" ")}`);
		const ev = (x, y) => ({ clientX: x, clientY: y, pointerId: 21, currentTarget: { clientWidth: 720, clientHeight: 320 }, preventDefault: () => {}, stopPropagation: () => {} });
		withAttr(before, "data-outpaint-source-box")[0].props.onPointerDown(ev(300, 300));
		const d1 = r.rerender();
		withAttr(d1, "data-outpaint-source-box")[0].props.onPointerMove(ev(310, 300));
		const d2 = r.rerender();
		withAttr(d2, "data-outpaint-source-box")[0].props.onPointerUp(ev(310, 300));
		const after = r.rerender();
		line(`  ${token} 在原图块上拖 10px 抬手后：四边 input=${padVals(after)} · ${snap(after)}`);
		line(`  ${token} 四行档位（data-outpaint-row-active）：${withAttr(after, "data-outpaint-mode").map((n) => `${n.props["data-outpaint-mode"]}=${n.props["data-outpaint-row-active"]}`).join(" ")}`);
	}
	line("→ 0.9.2 结论：chip 切档仍会算出负 pad，但不透明灰 stage 不再裁原图——stage 的 overflow 改成 visible，被裁的几块换成斜纹标记（client/index.js:10498 起、:11633-11634）⇒ 原图常驻。上面「可见面积」那行是按 stage 矩形算的几何交集，小于原图块不等于被遮住。");
	line("→ 0.9.2「再点画布原图才回来」这条已经不存在：原图块的按下改走 beginPan（:11607-11609），body 档位拖拽在生产路径没有调用点（beginDrag 只挂 frame :11651 / scale :11667）⇒ 上面两行应看到四边 input 一字不变、只有视角位移。outpaintBodyDragOf（:9867-9872）与 applyDragFrame 的 body 分支（:11129-11130）因此成死代码，已记进 docs/0.9.x-backlog.md 的 0.9.3 待清理。");
}

/* ================= ④：source.url 为 null 时画布里是什么 ================= */
head("④ board 载荷 source.url=null（服务端不铸票）时，画布里只剩占位");
{
	const noUrl = await render({}, { source: { name: "Cat_00100_clean.png", width: 1024, height: 1024, url: null } });
	line(`source-img 节点：${withAttr(noUrl.tree, "data-outpaint-source-img").length} · ghost img 节点：${withAttr(noUrl.tree, "data-outpaint-source-ghost-img").length}`);
	line(`原图占位 span：${withAttr(noUrl.tree, "data-outpaint-source-box").length} 个块，块内文案「${textOf(withAttr(noUrl.tree, "data-outpaint-source-box")[0] ?? null)}」`);
	line(`读数里的原图行：${textOf(noUrl.tree).split("|").filter((s) => /原图/.test(s)).join(" ;; ").slice(0, 240)}`);
	const broken = await render();
	const imgNode = withAttr(broken.tree, "data-outpaint-source-img")[0];
	imgNode.props.onError({});
	const t2 = broken.rerender();
	line(`对照（url 有值但字节取不到 → onError）：source-img ${withAttr(t2, "data-outpaint-source-img").length} 个 · ghost ${withAttr(t2, "data-outpaint-source-ghost-img").length} 个 · 块内文案「${textOf(withAttr(t2, "data-outpaint-source-box")[0] ?? null)}」 · retry 按钮 ${withAttr(t2, "data-outpaint-retry").length} 个`);
	line("→ 0.9.2 结论：board 路由把 imagePath 先 resolve 成绝对路径再铸票，同一颗绝对路径用于 existsSync / readImageSizeFromPath / 404 文案与 sourceUrl（lib/routes/outpaint.js:558 / :560-563 / :598）⇒ 相对名不再一路 null；铸票器本身口径未动（probe-0.9.2-sourceurl.mjs 是刻意保留的对照）。取不到字节时客户端给中文点名原因（client/index.js:10361 / :11717-11723）。纯几何仍不会让 img 消失。");
}

console.log(`\nfetch 总数（所有实例）与错误落边界数：见各节；本次探针不写盘、不改产品文件。`);
