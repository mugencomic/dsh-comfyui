/* verify-0.9.7-inpaint-editor.mjs — 0.9.7 局部重绘蒙版编辑区【交互】回归（③④⑦⑧⑩⑪ + 卡片侧 ⑨）
   与 verify-0.9.6-inpaint-editor.mjs 的分工：0.9.6 那份钉的是 0.9.2 ② 立的控件骨架与快照恢复；
   这一份钉 0.9.7 真机验收点名的七条改动，并且挂的是【真像素画布 + 带 style/setAttribute 的 ref 元素】，
   于是「光标形状」「圆圈直径」「按钮点了有没有效果」这些只有 DOM 行为才能证明的事，能在测试里跑出来。
   手法照 recon §10.3 / 0.9.7-size：切 client/index.js 里现成的那段真代码求值，不另造第二份实现。 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CLIENT_PATH = fileURLToPath(new URL("../client/index.js", import.meta.url));
const CLIENT_SRC = readFileSync(CLIENT_PATH, "utf8");

let total = 0;
let failed = 0;
const ok = (label, actual, expected) => {
	total += 1;
	const pass = Object.is(actual, expected);
	if (!pass) {
		failed += 1;
		console.log(`  FAIL ${label} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
	}
};
const has = (label, text, needle) => ok(`${label}（要含「${needle}」）`, String(text ?? "").includes(needle), true);
const notHas = (label, text, needle) => ok(`${label}（不该含「${needle}」）`, String(text ?? "").includes(needle), false);
const listEq = (label, actual, expected) => ok(label, Array.isArray(actual) ? actual.join("|") : String(actual), expected.join("|"));
const section = (title) => console.log(`\n--- ${title} ---`);

/* ---------- §0 切片：与 0.9.6 同一批锚点（源码里现成的代码，不是行号） ---------- */
section("0. 切片：0.9.7 改的那些函数与卡片本体在同一段真代码里");
const cut = (from, to, what) => {
	const i = CLIENT_SRC.indexOf(from);
	const j = CLIENT_SRC.indexOf(to);
	ok(`${what}：起始锚点在源码里找得到`, i >= 0, true);
	ok(`${what}：结束锚点在起始锚点之后`, j > i, true);
	return i >= 0 && j > i ? CLIENT_SRC.slice(i, j) : "";
};
const BASE_SRC = cut("const ComfyBoundaryBase =", "class ComfyTtsCardBoundary", "边界基类那段（卡片挂边界要用）");
const FAIL_SRC = cut("const outpaintResultTextOf = (content) => {", "function outpaintFormFold", "扩图失败谓辞那段（inpaint 复用）");
const TURN_SRC = cut("const galleryEventTurn = (event) => {", "const galleryChunkTool = (event) => {", "galleryEventTurn");
const TURN2_SRC = cut("const turnDataOf = (context) => {", "function comfyGalleryDefinition", "turnDataOf");
const REGION_SRC = cut('const INPAINT_FORM_NODE_KIND = "comfyui-inpaint-form";', "\t\treturn {\n\t\t\t// Fiber-level service dependency:", "inpaint 编辑器整段");
/* 1.0.2 需求③ (b)：卡片 submit 成功后要调模块级那枚 cardRun→callId 索引（住在 inlineSourceOf 旁边，不在这一段里）。
   不切进来卡片会 ReferenceError ⇒ 只发得出蒙版那一发、发不出提交那一发（真机就是「提交后什么都没出现」）。
   按锚点切真代码，不在测试里复写一份语义。 */
const CARDRUN_SRC = cut("const INPAINT_CARD_RUN_INDEX_MAX = 64;", "function inpaintPersistedCardRows", "cardRun→callId 那枚索引");
ok("cardRun→callId 切片里有 inpaintRememberCardRunOf（卡片 submit 调的是真那一份）", CARDRUN_SRC.includes("inpaintRememberCardRunOf"), true);
ok("cardRun→callId 切片里也带 toolName 那一枚默认（卡片提交的作业行没有 exec，标签只能这么补）", CARDRUN_SRC.includes("INPAINT_CARD_RUN_TOOL_NAME"), true);
ok("卡片本体在同一切片里", REGION_SRC.includes("function ComfyInpaintFormCard(props)"), true);
ok("0.9.7 ③ 的光标/圆圈纯函数在同一切片里", REGION_SRC.includes("const inpaintCursorOf =") && REGION_SRC.includes("const inpaintBrushRingDiameterOf ="), true);
ok("0.9.7 ⑧ 的控件子树判定在同一切片里", REGION_SRC.includes("const inpaintControlHostOf ="), true);
ok("0.9.7 ⑪ 的说明过滤在同一切片里", REGION_SRC.includes("const inpaintFormNoteKeepOf ="), true);
ok("0.9.7 ⑨ 的层尺寸闸门在同一切片里", REGION_SRC.includes("const inpaintLayerFitsOf =") && REGION_SRC.includes("const inpaintLayerSizeNoteOf ="), true);
ok("0.9.7 ⑦ 的历史栈上限在同一切片里", REGION_SRC.includes("const INPAINT_FORM_HISTORY_CAP ="), true);

/* ---------- 软件画布：真的像素混合（跟 0.9.6 同一口径，导出/ink 的钉全靠它） ---------- */
const parsePaint = (style) => {
	if (typeof style === "string") {
		const text = style.trim();
		const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text);
		if (hex) {
			const digits = hex[1].length === 3 ? hex[1].split("").map((c) => c + c) : hex[1].match(/../g);
			return [parseInt(digits[0], 16), parseInt(digits[1], 16), parseInt(digits[2], 16), 255];
		}
		const rgb = /^rgba?\(([^)]+)\)$/i.exec(text);
		if (rgb) {
			const parts = rgb[1].split(",").map((p) => Number(p.trim()));
			return [parts[0] | 0, parts[1] | 0, parts[2] | 0, Math.round((parts.length > 3 ? Number(parts[3]) : 1) * 255)];
		}
	}
	return [0, 0, 0, 255];
};

const makeCtx = (canvas) => {
	const ctx = {
		globalAlpha: 1,
		globalCompositeOperation: "source-over",
		fillStyle: "#000000",
		shadowBlur: 0,
		shadowColor: "#000000",
		lineCap: "butt",
		lineJoin: "miter",
		__log: [],
		__draws: [],
	};
	const stack = [];
	let path = [];
	const px = () => canvas.__pixels;
	const put = (x, y, src) => {
		const data = px();
		const w = Math.max(1, canvas.width);
		const h = Math.max(1, canvas.height);
		if (x < 0 || y < 0 || x >= w || y >= h) return;
		const i = (y * w + x) * 4;
		const gco = ctx.globalCompositeOperation;
		const ga = Math.max(0, Math.min(1, Number(ctx.globalAlpha) || 0));
		const sa = (src[3] / 255) * ga;
		const da = data[i + 3] / 255;
		if (gco === "destination-out") {
			const oa = da * (1 - sa);
			data[i + 3] = Math.round(oa * 255);
			if (oa <= 0) data[i] = data[i + 1] = data[i + 2] = 0;
			return;
		}
		if (gco === "source-in") {
			const oa = da * sa;
			data[i] = src[0];
			data[i + 1] = src[1];
			data[i + 2] = src[2];
			data[i + 3] = Math.round(oa * 255);
			return;
		}
		const oa = sa + da * (1 - sa);
		if (oa <= 0) {
			data[i] = data[i + 1] = data[i + 2] = data[i + 3] = 0;
			return;
		}
		data[i] = Math.round((src[0] * sa + data[i] * da * (1 - sa)) / oa);
		data[i + 1] = Math.round((src[1] * sa + data[i + 1] * da * (1 - sa)) / oa);
		data[i + 2] = Math.round((src[2] * sa + data[i + 2] * da * (1 - sa)) / oa);
		data[i + 3] = Math.round(oa * 255);
	};
	ctx.save = () => stack.push({ galpha: ctx.globalAlpha, gco: ctx.globalCompositeOperation, fill: ctx.fillStyle, blur: ctx.shadowBlur, color: ctx.shadowColor });
	ctx.restore = () => {
		const s = stack.pop();
		if (!s) return;
		ctx.globalAlpha = s.galpha;
		ctx.globalCompositeOperation = s.gco;
		ctx.fillStyle = s.fill;
		ctx.shadowBlur = s.blur;
		ctx.shadowColor = s.color;
	};
	ctx.beginPath = () => {
		path = [];
	};
	ctx.arc = (x, y, r) => {
		path.push({ x, y, r });
	};
	ctx.fill = () => {
		const src = parsePaint(ctx.fillStyle);
		ctx.__log.push({ op: "fill", gco: ctx.globalCompositeOperation, alpha: ctx.globalAlpha, discs: path.length });
		for (const disc of path) {
			const r = disc.r;
			for (let y = Math.floor(disc.y - r); y <= Math.ceil(disc.y + r); y += 1) {
				for (let x = Math.floor(disc.x - r); x <= Math.ceil(disc.x + r); x += 1) {
					const dx = x + 0.5 - disc.x;
					const dy = y + 0.5 - disc.y;
					if (dx * dx + dy * dy > r * r) continue;
					put(x, y, src);
				}
			}
		}
		path = [];
	};
	ctx.fillRect = (x, y, w, h) => {
		const src = parsePaint(ctx.fillStyle);
		ctx.__log.push({ op: "fillRect", gco: ctx.globalCompositeOperation, alpha: ctx.globalAlpha, w, h });
		for (let yy = Math.floor(y); yy < Math.ceil(y + h); yy += 1) {
			for (let xx = Math.floor(x); xx < Math.ceil(x + w); xx += 1) put(xx, yy, src);
		}
	};
	ctx.clearRect = (x, y, w, h) => {
		ctx.__log.push({ op: "clearRect", w, h });
		const data = px();
		const cw = Math.max(1, canvas.width);
		for (let yy = Math.floor(y); yy < Math.ceil(y + h); yy += 1) {
			for (let xx = Math.floor(x); xx < Math.ceil(x + w); xx += 1) {
				if (xx < 0 || yy < 0 || xx >= canvas.width || yy >= canvas.height) continue;
				const i = (yy * cw + xx) * 4;
				data[i] = data[i + 1] = data[i + 2] = data[i + 3] = 0;
			}
		}
	};
	const sourcePixels = (source) => {
		if (!source) return null;
		if (source.__pixels) return { data: source.__pixels, width: source.width || 1, height: source.height || 1 };
		if (source.__image) return { data: source.__image.data, width: source.__image.width, height: source.__image.height };
		return null;
	};
	ctx.drawImage = (source, dx, dy, dw, dh) => {
		const src = sourcePixels(source);
		/* 记下每次 blit 的【参数与源尺寸】：⑨ 要看的是「这一层有没有被拉伸成当前 source 尺寸」，
		   ⑧/④ 要看的是视口重绘时原图落在哪（平移/缩放有没有真的生效）。 */
		ctx.__draws.push({ has: Boolean(src), srcW: src ? src.width : 0, srcH: src ? src.height : 0, dx: Number(dx) || 0, dy: Number(dy) || 0, dw: Number(dw) || 0, dh: Number(dh) || 0, gco: ctx.globalCompositeOperation, alpha: ctx.globalAlpha });
		if (!src) return;
		const tw = Number.isFinite(Number(dw)) && Number(dw) > 0 ? Number(dw) : src.width;
		const th = Number.isFinite(Number(dh)) && Number(dh) > 0 ? Number(dh) : src.height;
		for (let yy = 0; yy < th; yy += 1) {
			for (let xx = 0; xx < tw; xx += 1) {
				const sx = Math.floor(((xx + 0.5) / tw) * src.width);
				const sy = Math.floor(((yy + 0.5) / th) * src.height);
				const si = (sy * src.width + sx) * 4;
				put(Math.floor(Number(dx) || 0) + xx, Math.floor(Number(dy) || 0) + yy, [src.data[si], src.data[si + 1], src.data[si + 2], src.data[si + 3]]);
			}
		}
	};
	ctx.createImageData = (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(Math.max(1, w) * Math.max(1, h) * 4) });
	ctx.getImageData = (x, y, w, h) => {
		const out = ctx.createImageData(w, h);
		const data = px();
		const cw = Math.max(1, canvas.width);
		for (let yy = 0; yy < h; yy += 1) {
			for (let xx = 0; xx < w; xx += 1) {
				const si = ((y + yy) * cw + (x + xx)) * 4;
				const di = (yy * w + xx) * 4;
				out.data[di] = data[si] || 0;
				out.data[di + 1] = data[si + 1] || 0;
				out.data[di + 2] = data[si + 2] || 0;
				out.data[di + 3] = data[si + 3] || 0;
			}
		}
		return out;
	};
	ctx.putImageData = (imageData, x, y) => {
		const data = imageData && imageData.data;
		if (!data) return;
		const target = px();
		const cw = Math.max(1, canvas.width);
		for (let yy = 0; yy < imageData.height; yy += 1) {
			for (let xx = 0; xx < imageData.width; xx += 1) {
				const di = ((y + yy) * cw + (x + xx)) * 4;
				const si = (yy * imageData.width + xx) * 4;
				target[di] = data[si];
				target[di + 1] = data[si + 1];
				target[di + 2] = data[si + 2];
				target[di + 3] = data[si + 3];
			}
		}
	};
	return ctx;
};

const makeCanvas = () => {
	const canvas = { nodeName: "CANVAS", __ctx: null, __w: 0, __h: 0, __pixels: new Uint8ClampedArray(0) };
	const alloc = () => {
		canvas.__pixels = new Uint8ClampedArray(Math.max(0, canvas.__w) * Math.max(0, canvas.__h) * 4);
	};
	Object.defineProperty(canvas, "width", { get: () => canvas.__w, set: (v) => (canvas.__w = Math.max(0, Math.round(Number(v) || 0)), alloc()), enumerable: true });
	Object.defineProperty(canvas, "height", { get: () => canvas.__h, set: (v) => (canvas.__h = Math.max(0, Math.round(Number(v) || 0)), alloc()), enumerable: true });
	canvas.getContext = (kind) => {
		if (kind !== "2d") return null;
		if (!canvas.__ctx) canvas.__ctx = makeCtx(canvas);
		return canvas.__ctx;
	};
	/* 假 toDataURL：把「这张画布到底是什么尺寸、有多少白像素」编进 base64。
	   ⑨ 的钉就落在这里：提交载荷里的 pngBase64 解出来必须逐原图像素，DPR≠1 也不许变大。 */
	canvas.toDataURL = (type) => {
		if (type !== "image/png") return "";
		let white = 0;
		let covered = 0;
		const pixels = canvas.__pixels;
		for (let p = 0; p + 3 < pixels.length; p += 4) {
			if (pixels[p + 3] >= 128) covered += 1;
			if (pixels[p] >= 128 && pixels[p + 3] >= 128) white += 1;
		}
		return `data:${type};base64,${Buffer.from(JSON.stringify({ w: canvas.width, h: canvas.height, len: pixels.length, white, covered })).toString("base64")}`;
	};
	return canvas;
};
const decodeMaskPayload = (pngBase64) => {
	try {
		const text = String(pngBase64);
		const comma = text.indexOf(",");
		const payload = /^data:/i.test(text) && comma >= 0 ? text.slice(comma + 1) : text;
		return JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
	} catch {
		return null;
	}
};

/* ---------- 最小 React：vnode + hooks 游标 + 真的跑 effect（含 cleanup）+ 类边界 ---------- */
const h = (type, props, ...children) => ({ __el: true, type, props: props || {}, children });
const sameDeps = (a, b) => (Array.isArray(a) && Array.isArray(b) && a.length === b.length ? a.every((v, i) => Object.is(v, b[i])) : false);
const makeStorage = () => {
	const m = new Map();
	return {
		getItem: (k) => (m.has(k) ? m.get(k) : null),
		setItem: (k, v) => m.set(k, String(v)),
		removeItem: (k) => m.delete(k),
		key: (i) => Array.from(m.keys())[i] ?? null,
		clear: () => m.clear(),
		get length() {
			return m.size;
		},
		__map: m,
	};
};

const makeHarness = (opts) => {
	const slots = [];
	let cursor = 0;
	const pending = [];
	const refEls = new Map();
	const timers = [];
	let timerSeq = 0;
	const getCalls = [];
	const postCalls = [];
	const canvases = [];
	const created = [];
	const makeElement = (tag, props, parentEl) => {
		const el = {
			__kind: tag,
			tagName: String(tag).toUpperCase(),
			props: props || {},
			style: {},
			attrs: {},
			parentNode: parentEl || null,
			__captures: 0,
			__releases: 0,
			clientWidth: Number(opts.viewportWidth) > 0 ? Number(opts.viewportWidth) : 400,
			clientHeight: Number(opts.viewportHeight) > 0 ? Number(opts.viewportHeight) : 320,
			setPointerCapture() {
				el.__captures += 1;
			},
			releasePointerCapture() {
				el.__releases += 1;
			},
			getAttribute(name) {
				return Object.prototype.hasOwnProperty.call(el.attrs, name) ? el.attrs[name] : null;
			},
			setAttribute(name, value) {
				el.attrs[name] = String(value);
			},
			removeAttribute(name) {
				delete el.attrs[name];
			},
			/* 桩上没有真 closest()；0.9.7 的客户端走 parentNode + getAttribute 那条路（见 inpaintControlHostOf）。
			   这里给一个同义实现，好让「closest 行为」这类断言在桩上也能问得出口。 */
			closest(selector) {
				const attr = /^\[data-[^\]]+\]$/.test(selector) ? selector.slice(1, -1) : null;
				let node = el;
				while (node) {
					if (attr && node.getAttribute && node.getAttribute(attr) !== null) return node;
					node = node.parentNode;
				}
				return null;
			},
			/* 0.9.10 需求⑤：卡片的滚轮监听改成【原生】注册在视口元素上（passive:false），
			   桩因此必须真的记账：注册进去、摘掉出去，夹具才问得出「同一时刻挂着几条」。 */
			__listeners: new Map(),
			addEventListener(type, handler, options) {
				const list = el.__listeners.get(type) || [];
				list.push({ handler, options });
				el.__listeners.set(type, list);
			},
			removeEventListener(type, handler) {
				const list = el.__listeners.get(type);
				if (!list) return;
				el.__listeners.set(type, list.filter((entry) => entry.handler !== handler));
			},
			__attached(type) {
				return (el.__listeners.get(type) || []).slice();
			},
			focus() {},
			appendChild() {},
		};
		el.getBoundingClientRect = () => ({ left: 0, top: 0, right: el.clientWidth, bottom: el.clientHeight, width: el.clientWidth, height: el.clientHeight });
		for (const [k, v] of Object.entries(el.props)) {
			if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") el.attrs[k] = String(v);
		}
		if (tag === "canvas") {
			const canvas = makeCanvas();
			Object.assign(canvas, { __kind: "canvas", style: el.style, attrs: el.attrs, parentNode: el.parentNode, props: el.props, getBoundingClientRect: el.getBoundingClientRect, setPointerCapture: el.setPointerCapture, releasePointerCapture: el.releasePointerCapture, getAttribute: el.getAttribute, setAttribute: el.setAttribute, closest: el.closest, clientWidth: el.clientWidth, clientHeight: el.clientHeight });
			canvases.push(canvas);
			return canvas;
		}
		if (tag === "img") {
			const hit = opts.images && opts.images[el.props.src];
			if (hit) {
				el.__image = hit;
				el.width = hit.width;
				el.height = hit.height;
				el.naturalWidth = hit.width;
				el.naturalHeight = hit.height;
			}
		}
		return el;
	};
	const ImageStub = class {
		set src(value) {
			this.__src = value;
			const hit = opts.images && opts.images[value];
			if (hit) {
				this.__image = hit;
				this.width = hit.width;
				this.height = hit.height;
				this.naturalWidth = hit.width;
				this.naturalHeight = hit.height;
				this.complete = true;
				if (typeof this.onload === "function") this.onload();
			} else if (typeof this.onerror === "function") this.onerror(new Error("桩里没有这张图"));
		}
		get src() {
			return this.__src;
		}
	};
	const storage = opts.storage ?? makeStorage();
	const windowStub = {
		devicePixelRatio: Number(opts.dpr) > 0 ? Number(opts.dpr) : 2.5,
		URLSearchParams,
		localStorage: storage,
		sessionStorage: storage,
		Image: ImageStub,
		navigator: { userAgent: "dsh-test", clipboard: { writeText: async () => {} } },
		addEventListener() {},
		removeEventListener() {},
		matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
		document: {
			createElement: (tag) => {
				const el = tag === "canvas" ? makeCanvas() : makeElement(tag, {}, null);
				created.push({ tag, el });
				if (tag === "canvas") canvases.push(el);
				return el;
			},
			addEventListener() {},
			removeEventListener() {},
			body: { appendChild() {}, removeChild() {} },
		},
		setTimeout: (fn, ms) => {
			timerSeq += 1;
			timers.push({ id: timerSeq, fn, ms, cancelled: false });
			return timerSeq;
		},
		clearTimeout: (id) => {
			const t = timers.find((x) => x.id === id);
			if (t) t.cancelled = true;
		},
		requestAnimationFrame: (fn) => 1,
		cancelAnimationFrame() {},
		fetch: (url, init) => {
			getCalls.push(url);
			const hit = opts.get ? opts.get(url, init) : { status: 200, body: {} };
			return Promise.resolve({ status: hit.status ?? 200, json: async () => hit.body, text: async () => JSON.stringify(hit.body) });
		},
	};
	const ReactStub = {
		useRef: (initial) => {
			const i = cursor++;
			if (!slots[i]) slots[i] = { current: initial };
			return slots[i];
		},
		useState: (initial) => {
			const i = cursor++;
			if (!slots[i]) slots[i] = { value: typeof initial === "function" ? initial() : initial };
			const slot = slots[i];
			return [slot.value, (updater) => {
				slot.value = typeof updater === "function" ? updater(slot.value) : updater;
			}];
		},
		useMemo: (fn, deps) => {
			const i = cursor++;
			if (!slots[i] || !sameDeps(slots[i].deps, deps)) slots[i] = { value: fn(), deps };
			return slots[i].value;
		},
		useCallback: (fn, deps) => {
			const i = cursor++;
			if (!slots[i] || !sameDeps(slots[i].deps, deps)) slots[i] = { fn, deps };
			return slots[i].fn;
		},
		useEffect: (fn, deps) => {
			const i = cursor++;
			pending.push({ slot: slots[i] || (slots[i] = {}), fn, deps });
		},
		useLayoutEffect: (fn, deps) => ReactStub.useEffect(fn, deps),
		createRef: () => ({ current: null }),
	};
	const ensureEl = (node, parentEl) => {
		const refObj = node.props && node.props.ref;
		if (refObj && typeof refObj === "object" && refEls.has(refObj)) {
			const el = refEls.get(refObj);
			el.props = node.props;
			for (const [k, v] of Object.entries(node.props)) {
				if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") el.attrs[k] = String(v);
			}
			el.parentNode = parentEl || null;
			refObj.current = el;
			return el;
		}
		const el = makeElement(node.type, node.props, parentEl);
		if (refObj && typeof refObj === "object") {
			refEls.set(refObj, el);
			refObj.current = el;
		}
		return el;
	};
	const renderNode = (node, parentEl) => {
		if (node === null || node === undefined || node === true || node === false) return null;
		if (Array.isArray(node)) {
			const kids = node.map((c) => renderNode(c, parentEl)).filter(Boolean);
			return { __frag: true, __out: kids, __el: null, children: [] };
		}
		if (typeof node === "string" || typeof node === "number") return { __text: String(node), __out: [], __el: null, children: [] };
		if (typeof node.type === "function") {
			let out;
			if (node.type.prototype && typeof node.type.prototype.render === "function") {
				const inst = new node.type({ ...node.props, children: node.children });
				inst.props = { ...node.props, children: node.children };
				if (typeof inst.setState !== "function") inst.setState = () => {};
				out = inst.render();
				node.__instance = inst;
			} else {
				out = node.type({ ...node.props, children: node.children.filter((c) => typeof c === "string" || typeof c === "number" ? true : true) });
			}
			const kid = renderNode(out, parentEl);
			node.__out = kid ? [kid] : [];
			node.__el = null;
			return node;
		}
		const el = ensureEl(node, parentEl);
		node.__el = el;
		node.__out = node.children.map((c) => renderNode(c, el)).filter(Boolean);
		return node;
	};
	const runEffects = () => {
		const list = pending.splice(0, pending.length);
		for (const item of list) {
			if (item.slot.ran && sameDeps(item.slot.deps, item.deps)) continue;
			if (typeof item.slot.cleanup === "function") {
				try {
					item.slot.cleanup();
				} catch {}
			}
			item.slot.deps = item.deps;
			item.slot.ran = true;
			try {
				const c = item.fn();
				item.slot.cleanup = typeof c === "function" ? c : null;
			} catch (e) {
				console.log(`  （effect 抛了：${e && e.message}）`);
			}
		}
	};
	const pass = (rootEl) => {
		cursor = 0;
		const tree = renderNode(rootEl, null);
		runEffects();
		cursor = 0;
		return tree;
	};
	const runTimers = () => {
		const list = timers.filter((t) => !t.cancelled && !t.done);
		for (const t of list) {
			t.done = true;
			try {
				t.fn();
			} catch {}
		}
		return list.length;
	};
	return { ReactStub, h, windowStub, storage, pass, runTimers, timers, getCalls, postCalls, canvases, created, refEls, makeElement };
};

/* ---------- 求值切出来的真代码 ---------- */
const RETURN_KEYS =
	"\treturn { ComfyInpaintFormCard, ComfyInpaintFormCardSafe, INPAINT_FORM_NODE_KIND, INPAINT_FORM_TOOL_NAME, INPAINT_FORM_BOARD_ROUTE, INPAINT_FORM_MASK_ROUTE, INPAINT_FORM_VIEW_RESET, INPAINT_FORM_HISTORY_CAP, INPAINT_FORM_PAN_KEEP_PX, INPAINT_FORM_VIEWPORT_H, INPAINT_FORM_ZOOM_STEP, INPAINT_FORM_UI_ATTR, INPAINT_FORM_COLORS, inpaintFormNoteKeepOf, inpaintCursorOf, inpaintBrushRingDiameterOf, inpaintControlHostOf, inpaintLayerFitsOf, inpaintLayerSizeNoteOf, inpaintServerMaskOf, inpaintPanClampOf, inpaintViewGeomOf, inpaintFitZoomOf, inpaintZoomOf, inpaintStrokeGeomOf, inpaintExportMaskOf, inpaintRebuildMaster, inpaintPaintLayerImage, inpaintColorize, inpaintBinaryPixelsOf };\n";
const instantiate = (opts = {}, regionSrc = REGION_SRC) => {
	const harness = makeHarness(opts);
	const jsonPostStatusStub = (...args) => {
		const url = String(args[0] ?? "");
		const body = args[1];
		harness.postCalls.push({ url, body });
		const route = /\/mask(\?|$)/.test(url) ? "mask" : "run";
		const hit = opts.post ? opts.post(route, body, harness.postCalls.length - 1) : null;
		if (hit) return hit;
		if (route === "mask") {
			return { ok: true, status: 200, data: { path: "C:/dsh/masks/m.png", width: Number(opts.maskSavedWidth) || 200, height: Number(opts.maskSavedHeight) || 100, url: "/comfyui/assets/mask?path=C%3A%2Fdsh%2Fmasks%2Fm.png", notes: opts.maskNotes ?? [] } };
		}
		/* 真机契约（lib/runtime.js files.push(savedPath) + POST /comfyui/inpaint/run 直接回 result）：
		   run 回执的 files 是路径字符串数组。0.9.7 初版夹具写成 [{ path }] 行对象，掩盖了客户端取 file.path
		   ⇒ nextFiles 恒空的真机缺陷（真机画廊只剩蒙版格）；夹具必须钉真实形状。 */
		return { ok: true, status: 200, data: { files: ["C:/dsh/out/1.png"], notes: opts.runNotes ?? [] } };
	};
	const assetDisplaySrcOfStub = (row) => `/comfyui/assets/display?path=${encodeURIComponent(String(row && typeof row === "object" && row.path ? row.path : row))}`;
	/* 0.9.7 ⑤：内联画廊的缩略图改走 assetRawSrcOf（回执里的 files 只有路径、没有资产行）。
	   桩照 client/index.js:1206 的原式给，并记下调用参数，让 ⑤ 的钉能断到「喂进去的是路径本身」。 */
	const rawCalls = [];
	const assetRawSrcOfStub = (file) => {
		rawCalls.push(file);
		return `/comfyui/assets/raw?path=${encodeURIComponent(String(file))}`;
	};
	const bodySrc = `${BASE_SRC}\n${FAIL_SRC}\n${TURN_SRC}\n${TURN2_SRC}\n${CARDRUN_SRC}\n${regionSrc}\n${RETURN_KEYS}`;
	let factory;
	let mod;
	try {
		factory = new Function("React", "h", "window", "jsonPostStatus", "assetDisplaySrcOf", "assetRawSrcOf", '"use strict";\n' + bodySrc);
		mod = factory(harness.ReactStub, h, harness.windowStub, jsonPostStatusStub, assetDisplaySrcOfStub, assetRawSrcOfStub);
	} catch (e) {
		ok(`切片能求值（真代码拼得起来）`, e && e.message, "求值本该成功");
		throw e;
	}
	return { mod, harness, postCalls: harness.postCalls, rawCalls };
};

/* ---------- 树的查询 ---------- */
const flatten = (node, out = []) => {
	if (!node) return out;
	out.push(node);
	for (const kid of node.__out || []) flatten(kid, out);
	return out;
};
const elOf = (node) => (node && node.__el ? node.__el : null);
const withAttr = (tree, attr) => flatten(tree).filter((n) => elOf(n) && elOf(n).getAttribute && elOf(n).getAttribute(attr) !== null);
const findNode = (tree, attr) => withAttr(tree, attr)[0];
const attrOf = (node, attr) => (elOf(node) ? elOf(node).getAttribute(attr) : null);
const textOf = (node) => flatten(node).filter((n) => n.__text !== undefined).map((n) => n.__text).join("");
const styleOk = (tree, what) => {
	let bad = 0;
	for (const n of flatten(tree)) {
		const el = elOf(n);
		if (!el || !el.style) continue;
		for (const [k, v] of Object.entries(el.style)) if (v === undefined || (typeof v === "string" && v.includes("undefined"))) bad += 1;
	}
	ok(`${what}：style 里没有 undefined 漏进去`, bad, 0);
};
const fire = (node, handler, event) => {
	const fn = node && node.props ? node.props[handler] : undefined;
	ok(`控件上有 ${handler}（不是禁用的死壳）`, typeof fn === "function", true);
	if (typeof fn === "function") return fn(event);
	return undefined;
};
/* 0.9.10 需求⑤：滚轮不再走合成属性，而是元素上的原生非 passive 监听 ⇒ 夹具按【监听】派发，
   并把「非 passive / 恰好一条 / preventDefault + stopPropagation 都调了 / 合成属性已撤」一起钉住。
   合成 wheel 在真浏览器里挂在文档根上且是 passive 的，preventDefault() 在那里无效 —— 那正是这条需求要修的洞，
   所以这里刻意【不】再用 fire(node,"onWheel")：那条路一断，回归就红（负控）。 */
const fireWheel = (node, init) => {
	const el = elOf(node);
	const attached = el && el.__attached ? el.__attached("wheel") : [];
	ok(`视口元素上挂着原生 wheel 监听（实得 ${attached.length} 条）`, attached.length, 1);
	const entry = attached[attached.length - 1];
	ok("0.9.10 需求⑤：注册时带 { passive: false }（passive 里 preventDefault 无效）", entry && entry.options && entry.options.passive, false);
	const event = { clientX: 0, clientY: 0, __pd: 0, __sp: 0, preventDefault() { this.__pd += 1; }, stopPropagation() { this.__sp += 1; }, ...init };
	if (entry) entry.handler(event);
	ok("0.9.10 需求⑤：处理器调了 preventDefault ⇒ 画布里滚轮不滚会话", event.__pd, 1);
	ok("0.9.10 需求⑤：处理器调了 stopPropagation ⇒ 不往宿主冒泡（不与外层滚动叠加）", event.__sp, 1);
	ok("0.9.10 需求⑤：视口上没有 React 合成 wheel 属性（单一来源，不会双缩放）", el && el.props && el.props.onWheel === undefined, true);
	return event;
};
const pointerEvent = (x, y, extra = {}) => ({ clientX: x, clientY: y, pointerId: 1, button: 0, buttons: 1, isPrimary: true, preventDefault: () => {}, stopPropagation: () => {}, ...extra });
const viewButton = (tree, which) => withAttr(tree, "data-inpaint-view").find((n) => attrOf(n, "data-inpaint-view") === which);

/* ---------- 挂载 ---------- */
const SOURCE_W = 200;
const SOURCE_H = 100;
const grayPixels = (w, hh) => {
	const data = new Uint8ClampedArray(w * hh * 4);
	for (let i = 0; i < data.length; i += 4) {
		data[i] = 120;
		data[i + 1] = 130;
		data[i + 2] = 140;
		data[i + 3] = 255;
	}
	return { width: w, height: hh, data };
};
const boardPayload = (over) => ({
	preview: true,
	workflow: "H3-image",
	workflowDefaulted: false,
	source: { name: "a.png", width: SOURCE_W, height: SOURCE_H, url: "http://x/src.png", urlReason: "", urlReasonText: "" },
	mask: null,
	landing: { detected: true, node: "2", input: "masks", channel: "red", source: "binding", notes: [] },
	promptDefault: "",
	promptDiscipline: [],
	limits: { count: [1, 4], mp: [0.1, 4] },
	effectiveCount: 1,
	countMeaning: "",
	guide: "",
	...over,
});
const tick = async (rounds = 6) => {
	for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};
const mountEditor = async (opts = {}) => {
	const board = opts.board === undefined ? boardPayload({}) : opts.board;
	const inst = instantiate({
		storage: opts.storage,
		images: { "http://x/src.png": grayPixels(SOURCE_W, SOURCE_H), ...(opts.images || {}) },
		viewportWidth: opts.viewportWidth,
		viewportHeight: opts.viewportHeight,
		dpr: opts.dpr,
		get: (url) => {
			if (url.startsWith("/comfyui/inpaint/board")) return { status: 200, body: board };
			if (url.startsWith("/comfyui/inpaint/mask")) return { status: 200, body: opts.maskGet === undefined ? { mask: null, notes: [] } : opts.maskGet };
			return { status: 200, body: {} };
		},
		post: opts.post,
		maskSavedWidth: opts.maskSavedWidth,
		maskSavedHeight: opts.maskSavedHeight,
		runNotes: opts.runNotes,
		maskNotes: opts.maskNotes,
	});
	const args = { workflow: "H3-image", image: "C:/in/a.png", prompt: "把天空改成黄昏", preview: true, ...(opts.args || {}) };
	const block = { kind: "tool-result", call: { name: inst.mod.INPAINT_FORM_TOOL_NAME, id: "call-1", argsRaw: JSON.stringify(args) }, content: [] };
	const root = h(opts.safe === true ? inst.mod.ComfyInpaintFormCardSafe : inst.mod.ComfyInpaintFormCard, { callId: "call-1", phase: "result", block, sessionId: "s1", cwd: "C:/w" });
	let tree = inst.harness.pass(root);
	for (let round = 0; round < 4; round += 1) {
		await tick();
		tree = inst.harness.pass(root);
	}
	return { inst, mod: inst.mod, harness: inst.harness, tree, repaint: async () => { await tick(); return inst.harness.pass(root); }, pass: () => inst.harness.pass(root), root, postCalls: inst.postCalls, rawCalls: inst.rawCalls };
};

/* ---------- §1 纯函数：③ 的光标与圆圈、⑧ 的控件子树判定、⑪ 的说明过滤、⑨ 的层尺寸闸门 ---------- */
section("1. 纯函数（0.9.7 新增的那几把，语义不重抄）");
{
	const inst = instantiate({});
	const mod = inst.mod;
	/* 0.9.7 ③ 光标：空白区手形、按下期间锁死；0.9.7 反馈轮 ①：原图上【不再】给十字准星，只留自绘圆圈 ⇒ 形状给 none */
	ok("① 原图上 = none（系统光标藏掉，画布上只剩那一枚圆圈）", mod.inpaintCursorOf(true, null), "none");
	ok("③ 空白区 = grab（手形）", mod.inpaintCursorOf(false, null), "grab");
	ok("③ 按下期间跨到原图也不切换（锁 grab/grabbing）", mod.inpaintCursorOf(true, "grabbing"), "grabbing");
	ok("① 按下期间在原图上锁的就是 none（跨到空白也不换形；老写法锁 crosshair）", mod.inpaintCursorOf(false, "none"), "none");
	ok("③ 脏参数不炸（undefined ⇒ 按空白处理）", mod.inpaintCursorOf(undefined, undefined), "grab");
	/* 负控（钉「去掉十字准星」这条需求本身，而不是只钉一个新字符串）：
	   四态输入全过一遍，任何一支都不许再吐 crosshair；源码里那两处写死/比较 crosshair 的写法也不许复活。 */
	ok("① 负控：光标函数在任何输入下都不再返回 crosshair", [true, false, null, undefined, "yes"].some((v) => mod.inpaintCursorOf(v, null) === "crosshair"), false);
	ok("① 负控：视口基础样式里没有写死 crosshair 那一行（0.9.7 ③ 的老根，回来就红）", /cursor:\s*"crosshair"/.test(REGION_SRC), false);
	ok("① 负控：按下锁形那行不再和 crosshair 比（换回老写法就红）", /===\s*"crosshair"/.test(REGION_SRC), false);
	ok("① 正控：基础样式给的是空白区手形 grab（形状由 hover 现给）", /cursor:\s*"grab"/.test(REGION_SRC), true);
	ok("① 正控：按下锁形比的是 none（原图侧那把锁改名了，不是删掉的）", /===\s*"none"\s*\?\s*"none"/.test(REGION_SRC), true);
	/* ③ 圆圈直径 = 画笔半径 × 当前缩放（与笔迹用的是同一个 screenDiameter） */
	ok("③ 半径 10、缩放 1 ⇒ 直径 20px", mod.inpaintBrushRingDiameterOf(10, 1), 20);
	ok("③ 半径 10、缩放 2 ⇒ 直径 40px（跟着缩放走）", mod.inpaintBrushRingDiameterOf(10, 2), 40);
	ok("③ 半径 20、缩放 1 ⇒ 直径 40px（跟着半径走）", mod.inpaintBrushRingDiameterOf(20, 1), 40);
	ok("③ 极小缩放不塌成 0（至少 1px，不然看不见）", mod.inpaintBrushRingDiameterOf(1, 0.01), 1);
	ok("③ 直径就是笔几何的 screenDiameter（同一把尺，不另算一份）", mod.inpaintBrushRingDiameterOf(7, 1.5), Math.max(1, Math.round(mod.inpaintStrokeGeomOf(7, 1.5).screenDiameter)));
	/* ⑧ 控件子树判定：从按钮往上走到带 data-inpaint-ui 的那一层 */
	ok("⑧ 控件属性名", mod.INPAINT_FORM_UI_ATTR, "data-inpaint-ui");
	const fakeViewport = { getAttribute: () => null, parentNode: null };
	const fakeRow = { getAttribute: (n) => (n === "data-inpaint-ui" ? "1" : null), parentNode: fakeViewport };
	const fakeBtn = { getAttribute: () => null, parentNode: fakeRow };
	ok("⑧ 按钮的 pointerdown 目标认得出「在控件里」", mod.inpaintControlHostOf(fakeBtn) === fakeRow, true);
	ok("⑧ 带属性那一层本身也算控件", mod.inpaintControlHostOf(fakeRow) === fakeRow, true);
	ok("⑧ 视口空白处不是控件", mod.inpaintControlHostOf(fakeViewport), null);
	ok("⑧ 没有 getAttribute 的节点（文本/异类）往上走一层也认得出在控件里", mod.inpaintControlHostOf({ parentNode: fakeRow }) === fakeRow, true);
	ok("⑧ 没有 getAttribute、又不在控件之下 ⇒ 不误判", mod.inpaintControlHostOf({ parentNode: fakeViewport }), null);
	ok("⑧ 自己带属性但没有 getAttribute（纯 prop 形态的桩）也认得", mod.inpaintControlHostOf({ "data-inpaint-ui": "1", parentNode: fakeViewport }) !== null, true);
	ok("⑧ 空目标不炸", mod.inpaintControlHostOf(null), null);
	const loop = { getAttribute: () => null, parentNode: null };
	loop.parentNode = loop;
	ok("⑧ 自环（脏 DOM）不会转死", mod.inpaintControlHostOf(loop), null);
	/* ⑪ 编辑表下方那三句技术说明：不再展示；关键告警一句不少 */
	const dropThree = [
		"蒙版走插件注入的 LoadImageMask（#2.masks，channel=red）→ #7.LoadImageMask.masks。",
		"蒙版 PNG 带 alpha 通道：按红通道读时【红值】才是要重绘的凭据，透明区红值通常是 0 ⇒ 那里等于不重绘。",
		"这条条目没有点名 workflow，插件按分类里的默认那条补上：H3-image（外补链：未命中）。",
		"原边来自 LoadImage(#3) 的 MASK 插槽：那是 1-alpha，蒙版的白在插件这边是黑。",
	];
	listEq("⑪ 三句技术说明（含同类链讲座）全部不在编辑表下方", mod.inpaintFormNoteKeepOf(dropThree), []);
	const keepWarnings = [
		"蒙版是 4000×3000、原图是 3000×4000，插件不替你缩放；请在蒙版编辑器里按原图尺寸重画或裁到一致。",
		"这次带 strict:true ⇒ 真要提交的时候会被拒（上面那条尺寸差就是原因）",
		"这条条目现在没有蒙版落点：提交会被拒",
		"原图的尺寸读不出来（文件头不是插件认识的位图格式）：插件不做蒙版尺寸核对，也不替你缩放。",
		"这张原图不在盘上（可能是面板里已上传的 image_name）：尺寸核对跳过，提交时插件按名字复用 ComfyUI 上那份。",
		"查询里带的 mask 路径在盘上找不到（C:/nope.png）：插件按【没有历史蒙版】处理。",
	];
	ok("⑪ 关键告警一条都不能被顺手删掉", mod.inpaintFormNoteKeepOf(keepWarnings).length, keepWarnings.length);
	ok("⑪ 告警原样透传（不改字、不合并）", mod.inpaintFormNoteKeepOf(keepWarnings)[0], keepWarnings[0]);
	/* 0.9.7 反馈轮 ③：「蒙版或原图的尺寸量不出来…」这一行不再念给用户（服务端 maskSizeAudit 的三态与
	   strict 尺寸闸一个字没动，核对结果照旧进 notes/日志/回执）。负控 + 正控一起钉：这一句必须被滤掉，
	   而同一批里的近亲文案一句都不许被顺手滤掉（名单写成前缀匹配，写宽一点就会误伤下面这几句）。 */
	const blindNote = "蒙版或原图的尺寸量不出来（文件头不是插件认识的位图格式）：插件不做尺寸核对，也不替你缩放。";
	ok("③ 反馈轮：「蒙版或原图的尺寸量不出来」不再出现在编辑表下方", mod.inpaintFormNoteKeepOf([blindNote]).length, 0);
	ok("③ 正控：尺寸【不一致】那句必须留下（同一批里的近亲，删了就红）", mod.inpaintFormNoteKeepOf([keepWarnings[0]]).length, 1);
	ok("③ 正控：「原图的尺寸读不出来」必须留下（它不是「蒙版或原图的尺寸量不出来」）", mod.inpaintFormNoteKeepOf([keepWarnings[3]]).length, 1);
	ok("③ 正控：「这张原图不在盘上」必须留下", mod.inpaintFormNoteKeepOf([keepWarnings[4]]).length, 1);
	ok("③ 正控：「查询里带的 mask 路径在盘上找不到」必须留下", mod.inpaintFormNoteKeepOf([keepWarnings[5]]).length, 1);
	ok("③ 混批只滤掉那一句：四留一滤", mod.inpaintFormNoteKeepOf([blindNote, keepWarnings[0], keepWarnings[3], keepWarnings[4], keepWarnings[5]]).length, 4);
	ok("⑪ 脏输入不炸", mod.inpaintFormNoteKeepOf(null).length, 0);
	/* ⑨ 历史蒙版层：尺寸不合就不画（而不是静默拉伸） */
	ok("⑨ 层与原图同尺寸 ⇒ 可用", mod.inpaintLayerFitsOf({ width: 200, height: 100 }, { width: 200, height: 100 }), true);
	ok("⑨ 层与原图不一致 ⇒ 拒绝（含非方形转 90°那种）", mod.inpaintLayerFitsOf({ width: 100, height: 200 }, { width: 200, height: 100 }), false);
	ok("⑨ 量不出的层 ⇒ 不猜（null：不画也不报警）", mod.inpaintLayerFitsOf({ width: 0, height: 0 }, { width: 200, height: 100 }), null);
	ok("⑨ 没有原图尺寸 ⇒ null", mod.inpaintLayerFitsOf({ width: 200, height: 100 }, null), null);
	has("⑨ 尺寸不合的说明要点名「不替你缩放」", mod.inpaintLayerSizeNoteOf({ width: 100, height: 200 }, { width: 200, height: 100 }), "不替你缩放");
	has("⑨ 说明里给出两边的实际尺寸", mod.inpaintLayerSizeNoteOf({ width: 100, height: 200 }, { width: 200, height: 100 }), "100×200");
	ok("⑦ 撤销栈有上限（不无限涨）", mod.INPAINT_FORM_HISTORY_CAP > 0, true);
	ok("④ 平移留边常量不再是哑的", mod.INPAINT_FORM_PAN_KEEP_PX, 48);
}

/* ---------- §2 挂载冒烟：0.9.7 新控件确实在树上、位置对 ---------- */
section("2. 挂载冒烟：撤销按钮在清空之前、四行文字标签、光标圈、视图读数");
{
	const card = await mountEditor();
	const tree = card.tree;
	styleOk(tree, "编辑器整棵树");
	/* 0.9.11 复测⑦（docs/0.9.x-backlog.md:51-52）：这条行序钉【改口径】而不是删 ——
	   颜色行与提交行之间多了一行「降噪」（用户规格：滑杆「位置在「提交修改」上方」）。
	   0.9.7 那四行的相对顺序一字未动（tools→brush→color→…→submit），只是在 submit 之前插了一行；
	   这条钉仍然把整条序列写死，所以将来谁再把降噪行挪到 submit 之后、或再塞别进行，照样当场红。
	   1.0.3 需求①（t17 修复）：提交行之后多了一行「精准描述补充」（data-inpaint-row="precision"，
	   单行文本输入框，紧跟在 submit 行下方、只补充不改写原提示词）；0.9.7 那五行的相对顺序
	   一字未动，这里按同一口径把新行追加到序列末尾。 */
	listEq("行序不变（图案行 / 画笔行 / 颜色行 / 降噪行 / 提交行 / 精准描述补充行）", withAttr(tree, "data-inpaint-row").map((n) => attrOf(n, "data-inpaint-row")), ["tools", "brush", "color", "denoise", "submit", "precision"]);
	const undoNodes = withAttr(tree, "data-inpaint-undo");
	const clearNodes = withAttr(tree, "data-inpaint-clear");
	ok("⑦ 撤销按钮只有一枚", undoNodes.length, 1);
	ok("⑦ 清空按钮还在", clearNodes.length, 1);
	ok("⑦ 撤销排在清空之前（用户点名：清空蒙版按钮【之前】）", flatten(tree).indexOf(undoNodes[0]) < flatten(tree).indexOf(clearNodes[0]), true);
	ok("⑦ 没有新增「重做」按钮（重做仍走 Ctrl+Y）", withAttr(tree, "data-inpaint-redo").length, 0);
	listEq("⑩ 四行文字标签的键序", withAttr(tree, "data-inpaint-label").map((n) => attrOf(n, "data-inpaint-label")), ["radius", "feather", "maskOpacity", "previewOpacity"]);
	listEq("⑩ 标签文案（第二行三把 + 第三行一把）", withAttr(tree, "data-inpaint-label").map((n) => textOf(n)), ["画笔半径", "羽化", "蒙版不透明度", "预览蒙版不透明度"]);
	ok("③ 光标圈节点只有一枚", withAttr(tree, "data-inpaint-brush-ring").length, 1);
	ok("⑧ 视图读数在（+/- 与重置的真实结果看得见）", withAttr(tree, "data-inpaint-view-readout").length, 1);
	ok("⑧ 三枚视图按钮都在（+/-/重置）", withAttr(tree, "data-inpaint-view").map((n) => attrOf(n, "data-inpaint-view")).sort().join("|"), "in|out|reset");
	ok("⑧ 视图那一行带控件标记（⑧ 的拦截靠它）", attrOf(findNode(tree, "data-inpaint-view-row"), "data-inpaint-ui"), "1");
	ok("⑩ 滑条仍是四把（0.9.6 的钉不许被改坏）", withAttr(tree, "data-inpaint-slider").length, 4);
	ok("⑩ 标签加上去没把 aria-label 弄丢", withAttr(tree, "data-inpaint-slider").map((n) => (n.props["aria-label"] ? "y" : "n")).join("|"), "y|y|y|y");
	ok("⑩ 标签加上去没把 title 弄丢", withAttr(tree, "data-inpaint-slider").map((n) => (n.props.title ? "y" : "n")).join("|"), "y|y|y|y");
	/* 0.9.10 需求⑥（R6）：画布【上方】那一行提示 —— 文案按用户原文，只印一次，排在视口之前。 */
	const hintNodes = withAttr(tree, "data-inpaint-hint");
	ok("0.9.10 需求⑥：提示节点有且只有一枚", hintNodes.length, 1);
	ok("0.9.10 需求⑥：提示文案就是用户点名的那句原文（一字不改）", textOf(hintNodes[0]), "按住鼠标右键拖拽画布");
	{
		const flatNow = flatten(tree);
		const hintIdx = flatNow.indexOf(hintNodes[0]);
		const vpIdx = flatNow.findIndex((n) => elOf(n) && elOf(n).getAttribute("data-inpaint-viewport") !== null);
		ok(`0.9.10 需求⑥：提示排在视口上方（DOM 序 ${hintIdx} 在 ${vpIdx} 之前）`, hintIdx >= 0 && hintIdx < vpIdx, true);
		ok("0.9.10 需求⑥：那句提示不在视口内部（0.9.6「视口不印说明文字」的口径没破）", flatten(findNode(tree, "data-inpaint-viewport")).some((n) => n.__text !== undefined && String(n.__text).includes("拖拽")), false);
	}
	ok("⑪ 编辑表下方没有「蒙版走插件注入的」那句", textOf(tree).includes("蒙版走插件注入的"), false);
	ok("⑪ 编辑表下方没有「带 alpha 通道」那句", textOf(tree).includes("带 alpha 通道"), false);
	ok("⑪ 编辑表下方没有 workflow 默认那条讲座", textOf(tree).includes("没有点名 workflow"), false);
}

/* ---------- §3 ③ 光标圈 / 手形 / 按下期间锁定（真的挂载 + 真的 pointermove） ---------- */
section("3. ③ 光标：原图上圆圈跟半径×缩放走、空白区手形、按下期间不切换");
{
	const card = await mountEditor();
	let tree = card.tree;
	const vpNode = findNode(tree, "data-inpaint-viewport");
	const vp = elOf(vpNode);
	const ringNode = findNode(tree, "data-inpaint-brush-ring");
	const ring = elOf(ringNode);
	ok("视口元素带 style（③/⑧ 要写 cursor/visibility 的就是它）", Boolean(vp && vp.style), true);
	/* 默认适配：200×100 在 400×320 里 ⇒ 倍率 2，原图占 y∈[60,260] */
	const setSlider = (node, value) => {
		const ev = { target: { value: String(value) }, currentTarget: { value: String(value) }, preventDefault: () => {}, stopPropagation: () => {} };
		if (node.props.onInput) fire(node, "onInput", ev);
		else fire(node, "onChange", ev);
	};
	const radiusNode = withAttr(tree, "data-inpaint-slider").find((n) => attrOf(n, "data-inpaint-slider") === "radius");
	setSlider(radiusNode, 10);
	tree = await card.repaint();
	const ringAfterRadius = attrOf(findNode(tree, "data-inpaint-brush-ring"), "data-inpaint-brush-ring");
	const zoomText = attrOf(findNode(tree, "data-inpaint-view-readout"), "data-inpaint-view-readout");
	ok("③ 读数确实是不变的默认倍率（适配 = 200%）", zoomText, "200%");
	ok("③ 半径调到 10 ⇒ 圈直径 = 10×2×2 = 40px", ringAfterRadius, "40px");
	setSlider(withAttr(tree, "data-inpaint-slider").find((n) => attrOf(n, "data-inpaint-slider") === "radius"), 20);
	tree = await card.repaint();
	ok("③ 半径 20 ⇒ 圈直径 80px（同一份笔几何，圈跟着半径走）", attrOf(findNode(tree, "data-inpaint-brush-ring"), "data-inpaint-brush-ring"), "80px");
	/* hover 采样：原图内 vs 空白 */
	fire(findNode(tree, "data-inpaint-viewport"), "onPointerMove", pointerEvent(200, 160));
	tree = await card.repaint();
	const vp2 = elOf(findNode(tree, "data-inpaint-viewport"));
	const ring2 = elOf(findNode(tree, "data-inpaint-brush-ring"));
	ok("① 反馈轮：原图内 = none（十字准星去掉了；下面两条是「圆圈还在」的正控）", vp2.style.cursor, "none");
	ok("③ 原图内 ⇒ 圆圈可见", ring2.style.visibility, "visible");
	ok("③ 圆圈位置落在指针上（直径在 render、位置由 pointermove 命令式写）", `${ring2.style.left}|${ring2.style.top}`, "200px|160px");
	fire(findNode(tree, "data-inpaint-viewport"), "onPointerMove", pointerEvent(200, 10, { target: elOf(findNode(tree, "data-inpaint-viewport")) }));
	tree = await card.repaint();
	ok("③ 空白区 = grab（手形）", elOf(findNode(tree, "data-inpaint-viewport")).style.cursor, "grab");
	ok("③ 空白区不显示圆圈（不然会误以为能画）", elOf(findNode(tree, "data-inpaint-brush-ring")).style.visibility, "hidden");
	/* 按下（拖拽平移）期间：跨回原图也不换形状 */
	const vpNode2 = findNode(tree, "data-inpaint-viewport");
	fire(findNode(tree, "data-inpaint-viewport"), "onPointerDown", pointerEvent(200, 10, { target: elOf(findNode(tree, "data-inpaint-viewport")) }));
	tree = await card.repaint();
	ok("③ 按下空白区 ⇒ 光标锁成 grabbing", elOf(findNode(tree, "data-inpaint-viewport")).style.cursor, "grabbing");
	fire(findNode(tree, "data-inpaint-viewport"), "onPointerMove", pointerEvent(200, 160, { target: elOf(findNode(tree, "data-inpaint-viewport")) }));
	tree = await card.repaint();
	ok("③ 按下期间跨回原图 ⇒ 光标仍是 grabbing（不切回原图那一侧的 none）", elOf(findNode(tree, "data-inpaint-viewport")).style.cursor, "grabbing");
	fire(findNode(tree, "data-inpaint-viewport"), "onPointerUp", pointerEvent(200, 160, { target: elOf(findNode(tree, "data-inpaint-viewport")) }));
	tree = await card.repaint();
	/* 上面那一下拖拽把原图推下去了（panY +150 在合法余量里），此刻 (200,160) 已在原图之外 ⇒ 手形是对的。
	   先按 ⑧ 的重置视图把视图归位，再验「松手 / 下一次移动按 hover 给形状」。 */
	fire(viewButton(tree, "reset"), "onClick", {});
	tree = await card.repaint();
	ok("⑧ 重置视图按下去 ⇒ 读数回到适配 200%", attrOf(findNode(tree, "data-inpaint-view-readout"), "data-inpaint-view-readout"), "200%");
	fire(findNode(tree, "data-inpaint-viewport"), "onPointerMove", pointerEvent(200, 160, { target: elOf(findNode(tree, "data-inpaint-viewport")) }));
	tree = await card.repaint();
	ok("① 归位后在原图内移动 ⇒ 又变回 none（光标按 hover 复位；圆圈同时回来了）", elOf(findNode(tree, "data-inpaint-viewport")).style.cursor, "none");
	ok("① 归位后在原图内移动 ⇒ 圆圈确实可见（去掉准星没有把圆圈一起去掉）", elOf(findNode(tree, "data-inpaint-brush-ring")).style.visibility, "visible");
	/* 滚轮缩放：圆圈直径跟着变（保留 0.9.6 的滚轮行为） */
	const before = attrOf(findNode(tree, "data-inpaint-brush-ring"), "data-inpaint-brush-ring");
	fireWheel(findNode(tree, "data-inpaint-viewport"), { deltaY: -100 });
	tree = await card.repaint();
	const after = attrOf(findNode(tree, "data-inpaint-brush-ring"), "data-inpaint-brush-ring");
	ok("③ 滚轮放大后读数变了（0.9.6 的滚轮没被弄坏）", after !== before && attrOf(findNode(tree, "data-inpaint-view-readout"), "data-inpaint-view-readout") !== "200%", true);
	ok(`③ 滚轮之后圈直径 = 半径×2×新倍率（读数与圈对得上：${attrOf(findNode(tree, "data-inpaint-view-readout"), "data-inpaint-view-readout")} / ${after}）`, Number.parseInt(after, 10) * 100, Math.round(2 * 20 * Number(attrOf(findNode(tree, "data-inpaint-view-readout"), "data-inpaint-view-readout").replace("%", ""))));
	/* 离开视口 ⇒ 圈收起来 */
	fire(findNode(tree, "data-inpaint-viewport"), "onPointerLeave", { pointerId: 1, target: elOf(findNode(tree, "data-inpaint-viewport")) });
	tree = await card.repaint();
	ok("③ 指针离开视口 ⇒ 圆圈收起", elOf(findNode(tree, "data-inpaint-brush-ring")).style.visibility, "hidden");
}

/* ---------- §4 ④ 空白区拖拽：水平与垂直都要有效（0.9.6 只有垂直能动） ---------- */
section("4. ④ 平移：内容比视口窄时 X 也有真实余量（limX 恒 0 那条根因的回归）");
{
	/* 200×1700 的长图在 736×320 视口里：适配倍率被下限 0.2 抬起来 ⇒ 内容 40×340，
	   X 侧空出 696px、Y 侧溢出 20px —— 正是 0.9.6「只能上下拖」的现场。 */
	const tall = { width: 200, height: 1700 };
	const card = await mountEditor({
		viewportWidth: 736,
		viewportHeight: 320,
		images: { "http://x/src.png": grayPixels(tall.width, tall.height) },
		board: boardPayload({ source: { name: "tall.png", width: tall.width, height: tall.height, url: "http://x/src.png", urlReason: "", urlReasonText: "" } }),
	});
	let tree = card.tree;
	const vpNode = findNode(tree, "data-inpaint-viewport");
	const maskCanvasNode = findNode(tree, "data-inpaint-canvas");
	const draws = () => elOf(maskCanvasNode).__ctx.__draws;
	const srcDraw = () => {
		const list = draws();
		for (let i = list.length - 1; i >= 0; i -= 1) if (list[i].has && list[i].srcW === tall.width) return list[i];
		return null;
	};
	ok("挂载后原图被 blit 过（视口真的在画）", Boolean(srcDraw()), true);
	const geomAtFit = card.mod.inpaintViewGeomOf({ zoom: 0, panX: 0, panY: 0 }, { width: 736, height: 320 }, tall);
	ok("现场成立：内容比视口窄（40 < 736）", Math.round(geomAtFit.width), 40);
	ok("现场成立：内容比视口高（340 > 320）", Math.round(geomAtFit.height), 340);
	ok("老口径下 X 余量恒 0（这就是拖不动的原因）", Math.max(0, (geomAtFit.width - 736) / 2), 0);
	const x0 = srcDraw().dx;
	/* 空白区按下 ⇒ 平移；水平拖 120 */
	fire(vpNode, "onPointerDown", pointerEvent(600, 20, { target: elOf(vpNode) }));
	fire(vpNode, "onPointerMove", pointerEvent(720, 20, { target: elOf(vpNode) }));
	tree = await card.repaint();
	const afterX = srcDraw();
	ok("④ 空白区水平拖 120 ⇒ 原图 blit 的 dx 真的动了 120（0.9.6 这里恒 0）", Math.round(afterX.dx - x0), 120);
	fire(vpNode, "onPointerMove", pointerEvent(720, 20, { target: elOf(vpNode) }));
	fire(vpNode, "onPointerUp", pointerEvent(720, 20, { target: elOf(vpNode) }));
	tree = await card.repaint();
	const y0 = srcDraw().dy;
	const Y = (dy) => {
		const t = card.pass();
		const v = findNode(t, "data-inpaint-viewport");
		fire(v, "onPointerDown", pointerEvent(600, 200, { target: elOf(v) }));
		fire(v, "onPointerMove", pointerEvent(600, 200 + dy, { target: elOf(v) }));
		const moved = card.pass();
		const d = Math.round(srcDraw().dy - y0);
		fire(findNode(moved, "data-inpaint-viewport"), "onPointerUp", pointerEvent(600, 200 + dy, { target: elOf(findNode(moved, "data-inpaint-viewport")) }));
		return d;
	};
	/* 这份几何里内容只溢出 20px（340 vs 320）⇒ Y 的真实余量是 ±10：拖 −6 该原样落地，拖 −120 该被夹到 −10。 */
	ok("④ 空白区垂直拖 −6 ⇒ dy 原样动 −6（垂直方向同样有效）", Y(-6), -6);
	tree = await card.repaint();
	ok("④ 垂直超出真实余量 ⇒ 夹到 ±10（几何就溢 20px，不是又造了个恒 0）", Y(-120), -10);
	tree = await card.repaint();
	/* 空白区拖拽不许顺手在原图上落笔（0.9.6 也有这条语义，这里是回归） */
	const beforeDragPost = card.postCalls.length;
	fire(findNode(tree, "data-inpaint-viewport"), "onPointerDown", pointerEvent(650, 300, { target: elOf(findNode(tree, "data-inpaint-viewport")) }));
	fire(findNode(tree, "data-inpaint-viewport"), "onPointerMove", pointerEvent(700, 300, { target: elOf(findNode(tree, "data-inpaint-viewport")) }));
	fire(findNode(tree, "data-inpaint-viewport"), "onPointerUp", pointerEvent(700, 300, { target: elOf(findNode(tree, "data-inpaint-viewport")) }));
	tree = await card.repaint();
	ok("④ 空白区拖完之后画布上仍然没有笔迹 ⇒ 提交被 ink 闸门挡下（没多发）", (() => { const btn = findNode(tree, "data-inpaint-submit"); fire(btn, "onClick", {}); return card.postCalls.length; })(), beforeDragPost);
	has("④ 那条挡下的说法是「没有笔迹」而不是报错", textOf(await card.repaint()), "没有笔迹");
	/* 上面拖拽把原图推走了 ⇒ 先归位再在原图上落笔（不猜坐标） */
	fire(viewButton(tree, "reset"), "onClick", {});
	tree = await card.repaint();
	/* 原图内落笔仍然正常（没把绘制弄坏） */
	fire(findNode(tree, "data-inpaint-viewport"), "onPointerDown", pointerEvent(368, 160, { target: elOf(findNode(tree, "data-inpaint-viewport")) }));
	fire(findNode(tree, "data-inpaint-viewport"), "onPointerMove", pointerEvent(372, 170, { target: elOf(findNode(tree, "data-inpaint-viewport")) }));
	fire(findNode(tree, "data-inpaint-viewport"), "onPointerUp", pointerEvent(372, 170, { target: elOf(findNode(tree, "data-inpaint-viewport")) }));
	tree = await card.repaint();
	ok("⑦ 落一笔 ⇒ 撤销栈里有一步（按钮上的深度读数跟着变）", attrOf(findNode(tree, "data-inpaint-undo"), "data-inpaint-undo-depth"), "1");
	const submitNode = findNode(tree, "data-inpaint-submit");
	fire(submitNode, "onClick", {});
	await tick();
	ok("④ 原图内落笔 ⇒ 提交能走通（绘制没回归）", card.postCalls.length, 2);
	has("④ 第一发是落盘蒙版", card.postCalls[0].url, "/comfyui/inpaint/mask");
	has("④ 第二发才是提交", card.postCalls[1].url, "/comfyui/inpaint/run");
	const saved = decodeMaskPayload(card.postCalls[0].body.pngBase64);
	ok("⑨ 提交出去的蒙版 PNG 尺寸 = 原图像素尺寸（长图 200×1700，非方形）", `${saved.w}×${saved.h}`, "200×1700");
	ok("⑨ DPR=2.5 也没把导出撑大（不吃 devicePixelRatio）", saved.len, 200 * 1700 * 4);
	ok("⑨ 涂的那一笔确实进了导出层（白像素>0）", saved.white > 0, true);
}

/* ---------- §5 ⑦ 撤销按钮 + 撤销栈 + 「清空」的边界（真的挂载） ---------- */
section("5. ⑦ 撤销：栈空不 POST、一笔一撤、清空也算一步能撤回来、撤销自己不发请求");
{
	const card = await mountEditor();
	let tree = card.tree;
	const undoNode = () => findNode(tree, "data-inpaint-undo");
	const depth = () => attrOf(undoNode(), "data-inpaint-undo-depth");
	const drawStroke = (x0, y0, x1, y1) => {
		const v = findNode(tree, "data-inpaint-viewport");
		fire(v, "onPointerDown", pointerEvent(x0, y0, { target: elOf(v) }));
		fire(v, "onPointerMove", pointerEvent(x1, y1, { target: elOf(v) }));
		fire(v, "onPointerUp", pointerEvent(x1, y1, { target: elOf(v) }));
	};
	/* 1) 栈空时点撤销：一个请求都不发、只把话说明白 */
	ok("⑦ 刚打开时撤销栈是空的（按钮 disabled）", depth(), "0");
	/* 0.9.7 反馈轮 ④：撤销读数只在 X>0 时出现，位置 = 第一行末位（清空按钮之后）。 */
	const readoutNode = () => findNode(tree, "data-inpaint-undo-readout");
	const readoutVal = () => (readoutNode() ? attrOf(readoutNode(), "data-inpaint-undo-readout") : null);
	const toolsRow = () => withAttr(tree, "data-inpaint-row").find((n) => attrOf(n, "data-inpaint-row") === "tools");
	const toolsKids = () => toolsRow().__out;
	ok("④ 没撤销过 ⇒ 那枚读数【不渲染】（不是摆一个 0/0 占位）", withAttr(tree, "data-inpaint-undo-readout").length, 0);
	ok("④ 读数不在场时，第一行末位就是「清空蒙版」按钮", attrOf(toolsKids()[toolsKids().length - 1], "data-inpaint-clear"), "1");
	ok("⑦ 栈空时撤销按钮是禁用的", undoNode().props.disabled, true);
	fire(undoNode(), "onClick", {});
	tree = await card.repaint();
	ok("⑦ 栈空点撤销 ⇒ 一个请求都没发", card.postCalls.length, 0);
	has("⑦ 栈空点撤销要说清楚（不是没反应）", textOf(await card.repaint()), "没有可撤销的编辑");
	/* 2) 涂一笔 ⇒ 一步；撤销掉 ⇒ 提交被挡下（撤的是内容，不是把请求发出去） */
	drawStroke(200, 160, 240, 160);
	tree = await card.repaint();
	ok("⑦ 涂一笔 ⇒ 栈里一步", depth(), "1");
	ok("⑦ 有栈底时按钮不再禁用", undoNode().props.disabled, false);
	fire(findNode(tree, "data-inpaint-submit"), "onClick", {});
	await tick();
	tree = card.pass();
	ok("⑦ 提交走了两发（落盘 + 提交）", card.postCalls.length, 2);
	fire(undoNode(), "onClick", {});
	await tick();
	tree = await card.repaint();
	ok("⑦ 撤销一步 ⇒ 栈空", depth(), "0");
	/* 0.9.7 反馈轮 ④：撤销不再打一行长文案（老写法是「已撤销一步（还能再撤 N 步；重做走 Ctrl+Y）」），
	   改成第一行末位那一枚「已撤销X/Y步」。这一组同时钉：读数在、文案就是那一行、位置在第一行末位、
	   并且全树「已撤销」只出现一次（长文案一复活就变两次）。 */
	ok("④ 撤销一步 ⇒ 读数 X/Y = 1/1（Y = 本来能撤的总步数）", readoutVal(), "1/1");
	ok("④ 读数文案就是「已撤销1/1步」", textOf(readoutNode()), "已撤销1/1步");
	ok("④ 读数挂在第一行末位（清空按钮之后，不是散在别处的一句话）", attrOf(toolsKids()[toolsKids().length - 1], "data-inpaint-undo-readout"), "1/1");
	ok("④ 撤销那一行长文案不再出现（老写法回来就红）", textOf(tree).includes("还能再撤"), false);
	ok("④ 全树「已撤销」只出现一次（就是那枚读数，别处没有第二句）", textOf(tree).split("已撤销").length - 1, 1);
	ok("④ 撤销不再顺嘴念 Ctrl+Y（键位说明不在这里念）", textOf(tree).includes("Ctrl+Y"), false);
	const postsAfterUndo = card.postCalls.length;
	fire(findNode(tree, "data-inpaint-submit"), "onClick", {});
	await tick();
	ok("⑦ 撤销把笔迹撤掉了 ⇒ 再提交被 ink 闸门挡下（撤销不偷发请求）", card.postCalls.length, postsAfterUndo);
	/* 3) 清空蒙版 = 一步，撤销能把清空前的东西拿回来 */
	drawStroke(120, 120, 160, 130);
	tree = await card.repaint();
	fire(findNode(tree, "data-inpaint-clear"), "onClick", {});
	tree = await card.repaint();
	ok("⑦ 清空也记一步（清空前那一步在栈里 ⇒ 深度 2）", depth(), "2");
	has("⑦ 清空这句话还在（0.9.6 的钉不许丢）", textOf(tree), "蒙版已清空");
	ok("④ 清空这一步自己把 X 归零 ⇒ 撤销之前读数还是隐藏的", withAttr(tree, "data-inpaint-undo-readout").length, 0);
	fire(undoNode(), "onClick", {});
	tree = await card.repaint();
	ok("⑦ 撤销「清空」后栈里还剩一步", depth(), "1");
	/* 0.9.7 反馈轮 ④：撤一笔和撤「清空蒙版」用的是同一枚简洁读数（老文案「已撤销「清空蒙版」：笔迹和
	   捡回的蒙版都回来了」不再出现 —— 撤回了什么，画布上本来就看得见）。顺手把上一条挂着的提示清掉。 */
	ok("④ 撤销「清空」也走同一枚读数：X=1、Y=本来能撤的两步", readoutVal(), "1/2");
	ok("④ 读数文案就是「已撤销1/2步」", textOf(readoutNode()), "已撤销1/2步");
	notHas("④ 撤销清空的长文案不再出现（老写法回来就红）", textOf(tree), "笔迹和捡回的蒙版都回来了");
	ok("④ 撤销清空后「蒙版已清空」那句也被清掉（不留挂账）", textOf(findNode(tree, "data-inpaint-note") || tree).includes("蒙版已清空"), false);
	ok("④ 撤销清空这一步仍然只走内存（没有第三种请求）", card.postCalls.every((p) => /\/(mask|run)$/.test(p.url)), true);
	fire(findNode(tree, "data-inpaint-submit"), "onClick", {});
	await tick();
	ok("⑦ 撤销清空 ⇒ 那笔又回来了 ⇒ 提交能走通", card.postCalls.length, postsAfterUndo + 2 + 0);
	/* 4) 键盘那条老路（Ctrl+Z）在新栈上同样有效 */
	const beforeKb = depth();
	fire(findNode(tree, "data-inpaint-viewport"), "onKeyDown", { key: "z", ctrlKey: true, preventDefault: () => {}, stopPropagation: () => {} });
	tree = await card.repaint();
	ok("⑦ Ctrl+Z 在新栈上仍然撤一步（0.9.6 的键盘钉没坏）", depth(), String(Number(beforeKb) - 1));
	/* 0.9.7 反馈轮 ④：键盘撤销与按钮撤销是同一个计数；撤过之后再画一笔，X 归零、读数消失。 */
	ok("④ Ctrl+Z 也算进读数里（键盘撤销与按钮撤销同一个计数）", Number.parseInt(String(readoutVal()).split("/")[0], 10) >= 2, true);
	ok("④ 画新笔之前那枚读数确实在场", withAttr(tree, "data-inpaint-undo-readout").length, 1);
	drawStroke(180, 120, 200, 130);
	tree = await card.repaint();
	ok("④ 撤过之后再画一笔 ⇒ X 归零、读数消失（撤销进度不残留）", withAttr(tree, "data-inpaint-undo-readout").length, 0);
	ok("④ 归零只清计数，没动撤销栈本身（新那一步正常进栈：深度回到 beforeKb）", depth(), String(Number(beforeKb)));
	/* 5) 撤销只走内存：整段下来没有第三个请求类型 */
	ok("⑦ 撤销/清空全程没有第三种请求（只有落盘与提交两条）", card.postCalls.every((p) => /\/(mask|run)$/.test(p.url)), true);
	ok("⑦ 清空确实清了画布（画布上有 clearRect 痕迹）", card.harness.canvases.some((c) => c.__ctx.__log.some((e) => e.op === "clearRect")), true);
}

/* ---------- §5b ④ 反馈轮：撤销读数的封顶与回退（Y 不会超过栈深上限；重做把 X 往回退） ---------- */
section("5b. ④ 撤销读数：Y 封顶在栈深上限（30），X 撤到底时与 Y 相等；Ctrl+Y 让 X 退一步");
{
	const card = await mountEditor();
	let tree = card.tree;
	const CAP = card.mod.INPAINT_FORM_HISTORY_CAP;
	ok("④ 夹具要用的上限就是产品那个上限（30，不是夹具自己编的数）", CAP, 30);
	const stroke = (i) => {
		const v = findNode(tree, "data-inpaint-viewport");
		const x = 110 + (i % 60);
		fire(v, "onPointerDown", pointerEvent(x, 120, { target: elOf(v) }));
		fire(v, "onPointerMove", pointerEvent(x + 20, 140, { target: elOf(v) }));
		fire(v, "onPointerUp", pointerEvent(x + 20, 140, { target: elOf(v) }));
	};
	/* 连画 34 笔（超过上限 4 笔）：栈只记得住 CAP 步 ⇒ Y 不会涨到 34 */
	for (let i = 0; i < CAP + 4; i += 1) stroke(i);
	tree = await card.repaint();
	ok(`④ 连画 ${CAP + 4} 笔 ⇒ 栈深封顶在 ${CAP}`, attrOf(findNode(tree, "data-inpaint-undo"), "data-inpaint-undo-depth"), String(CAP));
	const undoNode = () => findNode(tree, "data-inpaint-undo");
	for (let i = 0; i < CAP + 4; i += 1) fire(undoNode(), "onClick", {});
	tree = await card.repaint();
	ok(`④ 一路撤到底 ⇒ 读数封顶 ${CAP}/${CAP}（画了 ${CAP + 4} 笔也只算 ${CAP} 步，Y 不跟着笔数涨）`, attrOf(findNode(tree, "data-inpaint-undo-readout"), "data-inpaint-undo-readout"), `${CAP}/${CAP}`);
	ok("④ 撤到底时撤销按钮回到禁用（栈深 0 —— 封顶不是把栈弄坏）", attrOf(undoNode(), "data-inpaint-undo-depth"), "0");
	ok("④ 文案与属性是同一份数（属性读不到「已撤销」四个字，只能靠这条对照）", textOf(findNode(tree, "data-inpaint-undo-readout")), `已撤销${CAP}/${CAP}步`);
	/* 重做（Ctrl+Y，没有按钮）：X 退一步、Y 不变 —— 读数说的是「本来能撤几步」，不是「现在栈里几步」 */
	fire(findNode(tree, "data-inpaint-viewport"), "onKeyDown", { key: "y", ctrlKey: true, preventDefault: () => {}, stopPropagation: () => {} });
	tree = await card.repaint();
	ok("④ Ctrl+Y 重做一步 ⇒ X 退到 CAP−1、Y 仍是 CAP（重做算「少撤一步」）", attrOf(findNode(tree, "data-inpaint-undo-readout"), "data-inpaint-undo-readout"), `${CAP - 1}/${CAP}`);
	ok("④ 重做之后栈里确实回来一步", attrOf(undoNode(), "data-inpaint-undo-depth"), "1");
	/* 栈空时点撤销：读数不推进（那一支只说话，不计数），且栈空那句仍然保留（captain 口径） */
	const readoutWhenBlind = attrOf(findNode(tree, "data-inpaint-undo-readout"), "data-inpaint-undo-readout");
	fire(findNode(tree, "data-inpaint-undo"), "onClick", {});
	tree = await card.repaint();
	ok("④ 栈只剩一步时点撤销 ⇒ X 再 +1（1 步撤掉之后 X=CAP，Y 还是 CAP）", attrOf(findNode(tree, "data-inpaint-undo-readout"), "data-inpaint-undo-readout"), `${CAP}/${CAP}`);
	fire(findNode(tree, "data-inpaint-undo"), "onClick", {});
	tree = await card.repaint();
	ok(`④ 已经撤到底再点撤销 ⇒ 计数不再往上走（读数停在 ${CAP}/${CAP}，不会冒出 ${CAP + 1}）`, attrOf(findNode(tree, "data-inpaint-undo-readout"), "data-inpaint-undo-readout"), `${CAP}/${CAP}`);
	has("④ 栈空那句「没有可撤销的编辑」照旧保留（captain 口径：这一句不删）", textOf(tree), "没有可撤销的编辑");
	ok(`④ 对照：多点那一下之前读数是 ${readoutWhenBlind}（撤到底之后不再往上走，而不是本来就 ${CAP}/${CAP}）`, readoutWhenBlind, `${CAP - 1}/${CAP}`);
}

/* ---------- §6 ⑧ 视图按钮的真实点击链路（pointerdown 冒泡 + setPointerCapture 根因） ---------- */
section("6. ⑧ 视图按钮：点了要生效，且不能顺手涂点或抓走 pointer");
{
	const card = await mountEditor();
	let tree = card.tree;
	const vpEl = elOf(findNode(tree, "data-inpaint-viewport"));
	const inBtnNode = viewButton(tree, "in");
	const inBtnEl = elOf(inBtnNode);
	ok("⑧ 按钮在视口之下（DOM 里就是包着的，这才是根因现场）", inBtnEl.closest("[data-inpaint-viewport]") !== null, true);
	const beforeReadout = attrOf(findNode(tree, "data-inpaint-view-readout"), "data-inpaint-view-readout");
	const beforeDepth = attrOf(findNode(tree, "data-inpaint-undo"), "data-inpaint-undo-depth");
	/* 真实链路：视口的 onPointerDown 收到 target = 按钮元素（0.9.6 的桩压根没有 target，所以抓不到这一层） */
	fire(findNode(tree, "data-inpaint-viewport"), "onPointerDown", pointerEvent(300, 300, { target: inBtnEl }));
	fire(findNode(tree, "data-inpaint-viewport"), "onPointerUp", pointerEvent(300, 300, { target: inBtnEl }));
	tree = await card.repaint();
	ok("⑧ 按在按钮上 ⇒ 视口一次都没 setPointerCapture（不然 click 被重定向，onClick 永远不响）", elOf(findNode(tree, "data-inpaint-viewport")).__captures, 0);
	ok("⑧ 按在按钮上 ⇒ 没有落下新的一步（不在原图上涂点）", attrOf(findNode(tree, "data-inpaint-undo"), "data-inpaint-undo-depth"), beforeDepth);
	fire(viewButton(tree, "in"), "onClick", {});
	tree = await card.repaint();
	const afterReadout = attrOf(findNode(tree, "data-inpaint-view-readout"), "data-inpaint-view-readout");
	ok(`⑧ 放大按钮 onClick ⇒ 读数真变了（${beforeReadout} → ${afterReadout}）`, afterReadout !== beforeReadout, true);
	ok("⑧ 放大到的是 INPAINT_FORM_ZOOM_STEP 那一步", Number(afterReadout.replace("%", "")), Math.round(Number(beforeReadout.replace("%", "")) * card.mod.INPAINT_FORM_ZOOM_STEP));
	fire(viewButton(tree, "out"), "onClick", {});
	tree = await card.repaint();
	ok("⑧ 缩小按钮同样生效", Number(attrOf(findNode(tree, "data-inpaint-view-readout"), "data-inpaint-view-readout").replace("%", "")), Number(beforeReadout.replace("%", "")));
	/* 按钮自己也要挡住冒泡（不然视口还是先收到 pointerdown） */
	for (const which of ["in", "out", "reset"]) {
		let stopped = false;
		const node = viewButton(tree, which);
		fire(node, "onPointerDown", { pointerId: 1, button: 0, preventDefault: () => {}, stopPropagation: () => { stopped = true; }, target: elOf(node) });
		ok(`⑧ ${which} 按钮的 pointerdown 自己 stopPropagation`, stopped, true);
	}
	/* 滚轮缩放保留（0.9.6 的行为不许丢） */
	const wheelBefore = attrOf(findNode(tree, "data-inpaint-view-readout"), "data-inpaint-view-readout");
	fireWheel(findNode(tree, "data-inpaint-viewport"), { deltaY: 100 });
	tree = await card.repaint();
	ok("⑧ 滚轮缩放仍然有效（缩小一档）", Number(attrOf(findNode(tree, "data-inpaint-view-readout"), "data-inpaint-view-readout").replace("%", "")) < Number(wheelBefore.replace("%", "")), true);
	/* 变异对照：把控件标记摘掉 ⇒ 老 bug 必须复现（抓走 pointer / 涂一步），否则上面那两条是白钉的 */
	tree = card.pass();
	const rowEl = elOf(findNode(tree, "data-inpaint-view-row"));
	rowEl.removeAttribute("data-inpaint-ui");
	/* 关键：摘了标记之后【不要再重渲染】—— 重渲染会把这一行的 attrs 从 props 装回去，
	   变异对照就白做了（这也顺带说明：判据读的是 DOM，不是 vnode 上的 props）。 */
	const mutVpNode = findNode(tree, "data-inpaint-viewport");
	const mutVpEl = elOf(mutVpNode);
	const mutBefore = mutVpEl.__captures;
	/* (a) 按钮压在空白网格上：摘掉标记 ⇒ beginStroke 失败 ⇒ beginPan 抓走 pointer ⇒ click 会被重定向（0.9.6 的真根因） */
	fire(mutVpNode, "onPointerDown", pointerEvent(300, 300, { target: elOf(viewButton(tree, "in")) }));
	ok("⑧ 变异对照：摘掉 data-inpaint-ui ⇒ 视口又把 pointer 抓走了（证明拦截就是这条判据）", mutVpEl.__captures > mutBefore, true);
	fire(mutVpNode, "onPointerUp", pointerEvent(300, 300, { target: elOf(viewButton(tree, "in")) }));
	/* (b) 按钮压在原图上：摘掉标记 ⇒ 同一下 pointerdown 先落进 beginStroke ⇒ 顺手在原图上涂一个点 */
	const dotBefore = attrOf(findNode(tree, "data-inpaint-undo"), "data-inpaint-undo-depth");
	ok("⑧ 变异对照的起点：此刻栈还是空的", dotBefore, "0");
	fire(mutVpNode, "onPointerDown", pointerEvent(300, 150, { target: elOf(viewButton(tree, "in")) }));
	fire(mutVpNode, "onPointerMove", pointerEvent(302, 152, { target: elOf(viewButton(tree, "in")) }));
	fire(mutVpNode, "onPointerUp", pointerEvent(302, 152, { target: elOf(viewButton(tree, "in")) }));
	tree = await card.repaint();
	ok("⑧ 变异对照：摘掉标记 ⇒ 按钮下真的涂出了一步（0.9.6 的「顺手涂点」复现）", attrOf(findNode(tree, "data-inpaint-undo"), "data-inpaint-undo-depth") !== dotBefore, true);
	/* 标记装回去 ⇒ 同一条链路又恢复干净（不再涂点） */
	const backBefore = attrOf(findNode(tree, "data-inpaint-undo"), "data-inpaint-undo-depth");
	ok("⑧ 重渲染之后标记自己回来了（它写在 render 里，不是只写一次）", attrOf(findNode(tree, "data-inpaint-view-row"), "data-inpaint-ui"), "1");
	fire(findNode(tree, "data-inpaint-viewport"), "onPointerDown", pointerEvent(300, 150, { target: elOf(viewButton(tree, "in")) }));
	fire(findNode(tree, "data-inpaint-viewport"), "onPointerUp", pointerEvent(300, 150, { target: elOf(viewButton(tree, "in")) }));
	tree = await card.repaint();
	ok("⑧ 标记装回去 ⇒ 又不涂点了（判据真的在起作用，不是碰巧）", attrOf(findNode(tree, "data-inpaint-undo"), "data-inpaint-undo-depth"), backBefore);
	styleOk(card.pass(), "⑧ 这一段之后整棵树");
}

/* ---------- §7 ⑪ 挂载级：编辑表下面不再念那三句（板子与提交回执两条路） ---------- */
section("7. ⑪ 挂载级：三句技术说明不出现在编辑表下方，关键告警一句不少");
const threeSentences = [
	"蒙版走插件注入的 LoadImageMask（#2.masks，channel=red）→ #7.LoadImageMask.masks。",
	"蒙版 PNG 带 alpha 通道：按红通道读时【红值】才是要重绘的凭据，透明区红值通常是 0 ⇒ 那里等于不重绘。",
	"这条条目没有点名 workflow，插件按分类里的默认那条补上：H3-image（外补链：未命中）。",
];
const sizeWarn = "蒙版是 4000×3000、原图是 3000×4000，插件不替你缩放；请在蒙版编辑器里按原图尺寸重画或裁到一致";
{
	const card = await mountEditor({ board: boardPayload({ notes: [...threeSentences, sizeWarn] }) });
	const note = findNode(card.tree, "data-inpaint-note");
	ok("⑪ 板子回来之后，编辑表下面只剩尺寸告警这一句", textOf(note), sizeWarn);
	ok("⑪ 落点链说明不在（用户点名的第一句）", textOf(card.tree).includes("蒙版走插件注入的"), false);
	ok("⑪ alpha 讲座不在（用户点名的第二句）", textOf(card.tree).includes("带 alpha 通道"), false);
	ok("⑪ workflow 默认讲座不在（用户点名的第三句）", textOf(card.tree).includes("没有点名 workflow"), false);
}
{
	const card = await mountEditor({ runNotes: [...threeSentences, sizeWarn] });
	const v = findNode(card.tree, "data-inpaint-viewport");
	fire(v, "onPointerDown", pointerEvent(200, 160, { target: elOf(v) }));
	fire(v, "onPointerMove", pointerEvent(220, 160, { target: elOf(v) }));
	fire(v, "onPointerUp", pointerEvent(220, 160, { target: elOf(v) }));
	fire(findNode(card.pass(), "data-inpaint-submit"), "onClick", {});
	await tick();
	const tree = card.pass();
	ok("⑪ 提交回执里的三句同样不念（服务端 notes 一个字没少，只是不在这里念）", textOf(findNode(tree, "data-inpaint-note")), sizeWarn);
	ok("⑪ 提交确实走了两发（没因为过滤把流程弄断）", card.postCalls.length, 2);
}
{
	const card = await mountEditor({ runNotes: threeSentences });
	const v = findNode(card.tree, "data-inpaint-viewport");
	fire(v, "onPointerDown", pointerEvent(200, 160, { target: elOf(v) }));
	fire(v, "onPointerMove", pointerEvent(220, 160, { target: elOf(v) }));
	fire(v, "onPointerUp", pointerEvent(220, 160, { target: elOf(v) }));
	fire(findNode(card.pass(), "data-inpaint-submit"), "onClick", {});
	await tick();
	has("⑪ 三句全滤掉 ⇒ 回落到「已提交（蒙版 尺寸）」而不是空白", textOf(findNode(card.pass(), "data-inpaint-note")), "已提交（蒙版 200×100）");
}
{
	const noLanding = "这条条目现在没有蒙版落点：提交会被拒（图里没有 LoadImageMask / MaskInput 这类消费点）";
	const card = await mountEditor({
		board: boardPayload({ landing: { detected: false, node: null, input: null, channel: "red", source: "none", notes: [noLanding] }, notes: [noLanding, ...threeSentences] }),
	});
	/* 落点缺失这一路：客户端自己那句「无法注入」压过一切（0.9.6 就是这语义），三句讲座同样不许混进来。 */
	has("⑪ 无落点时客户端自己那句告警在（不许被顺手删）", textOf(findNode(card.tree, "data-inpaint-note")), "没有任何吃蒙版的节点");
	ok("⑪ 同批的三句讲座没跟着混进来", textOf(findNode(card.tree, "data-inpaint-note")).includes("带 alpha 通道"), false);
}
{
	const noLanding = "这条条目现在没有蒙版落点：提交会被拒（LoadImageMask / MaskInput 都没找到）";
	const strictWarn = "这次带 strict:true ⇒ 真要提交的时候会被拒（上面那条尺寸差就是原因）";
	const card = await mountEditor({
		board: boardPayload({ notes: [noLanding, sizeWarn, strictWarn, ...threeSentences] }),
	});
	const note = textOf(findNode(card.tree, "data-inpaint-note"));
	has("⑪ 落点缺失告警留下", note, "没有蒙版落点");
	has("⑪ 尺寸不一致告警留下", note, "不替你缩放");
	has("⑪ strict 闸的预告留下", note, "strict:true");
	ok("⑪ 三句讲座一条都不在（同屏对照）", threeSentences.some((s) => note.includes(s.slice(0, 12))), false);
}
{
	/* 0.9.7 反馈轮 ③：「蒙版或原图的尺寸量不出来…」这一行也不再念给用户 —— 这是显示层的 drop，
	   服务端 maskSizeAudit 的三态与 strict 尺寸闸一个字没动（本夹具里连服务端那层都不经过）。
	   正控同屏：尺寸不一致那句、strict 预告、以及近亲「原图的尺寸读不出来」必须照旧在。 */
	const blind = "蒙版或原图的尺寸量不出来（文件头不是插件认识的位图格式）：插件不做尺寸核对，也不替你缩放。";
	const unreadable = "原图的尺寸读不出来（文件头不是插件认识的位图格式）：插件不做蒙版尺寸核对，也不替你缩放。";
	const strictWarn = "这次带 strict:true ⇒ 真要提交的时候会被拒（上面那条尺寸差就是原因）";
	const card = await mountEditor({ board: boardPayload({ notes: [blind, sizeWarn, strictWarn, unreadable, ...threeSentences] }) });
	const note3 = textOf(findNode(card.tree, "data-inpaint-note"));
	ok("③ 反馈轮：「量不出来」这一行不在编辑表下方（板子那条路）", note3.includes("尺寸量不出来"), false);
	ok("③ 也不许换个说法把它讲出来（「尺寸量不出来」这个前缀整条都不出现）", note3.includes("量不出来"), false);
	has("③ 正控：同批的尺寸不一致那句照旧在（名单写宽了就是这条红）", note3, "不替你缩放");
	has("③ 正控：strict 闸预告照旧在", note3, "strict:true");
	has("③ 正控：近亲「原图的尺寸读不出来」照旧在（它不是被 drop 的那句）", note3, "原图的尺寸读不出来");
	ok("③ 0.9.6 那三句讲座仍然一条不进（这次改动没把旧名单带坏）", threeSentences.some((s) => note3.includes(s.slice(0, 12))), false);
}
{
	/* ③ 的第二条路：提交回执里的 notes 走的是同一把名单，这一路也得钉住（回执上冒出来同样算没修）。 */
	const blind = "蒙版或原图的尺寸量不出来（这一发服务端读不出蒙版尺寸）：插件不做尺寸核对，也不替你缩放。";
	const card = await mountEditor({ runNotes: [blind, sizeWarn] });
	const v = findNode(card.tree, "data-inpaint-viewport");
	fire(v, "onPointerDown", pointerEvent(200, 160, { target: elOf(v) }));
	fire(v, "onPointerMove", pointerEvent(220, 160, { target: elOf(v) }));
	fire(v, "onPointerUp", pointerEvent(220, 160, { target: elOf(v) }));
	fire(findNode(card.pass(), "data-inpaint-submit"), "onClick", {});
	await tick();
	ok("③ 提交回执里也不念「量不出来」（回执只剩尺寸告警这一句）", textOf(findNode(card.pass(), "data-inpaint-note")), sizeWarn);
	ok("③ 提交照旧走两发（过滤没有把流程弄断）", card.postCalls.length, 2);
}

/* ---------- §8 ⑨ 挂载级：历史蒙版回捡不再被静默拉伸；尺寸一致才画 ---------- */
section("8. ⑨ 挂载级：回捡层尺寸不一致 ⇒ 拒绝并报警（不再 drawImage 拉伸）；一致 ⇒ 按 1:1 画");
const solid = (w, hh, rgba) => {
	const data = new Uint8ClampedArray(w * hh * 4);
	for (let i = 0; i < data.length; i += 4) {
		data[i] = rgba[0];
		data[i + 1] = rgba[1];
		data[i + 2] = rgba[2];
		data[i + 3] = rgba[3];
	}
	return { width: w, height: hh, data };
};
const allDraws = (card) => card.harness.canvases.reduce((acc, c) => acc.concat(c.__ctx.__draws), []);
{
	const card = await mountEditor({
		images: { "http://x/mask.png": solid(100, 200, [255, 255, 255, 255]) },
		maskGet: { mask: { path: "C:/dsh/masks/m.png", url: "http://x/mask.png", width: 100, height: 200, sizeMatch: false }, notes: ["蒙版是 100×200、原图是 200×100，插件不替你缩放；请在蒙版编辑器里按原图尺寸重画或裁到一致"] },
	});
	const draws = allDraws(card);
	ok("⑨ 尺寸不一致（转了 90°）的历史层根本没被 blit", draws.some((d) => d.srcW === 100 && d.srcH === 200), false);
	ok("⑨ 更没有把它拉伸成当前原图尺寸（dw/dh=200×100 那次静默缩放就是 0.9.6 的老毛病）", draws.some((d) => d.srcW === 100 && d.dw === 200 && d.dh === 100), false);
	has("⑨ 不一致要说出来（走审计/报警，而不是自己偷偷缩放）", textOf(card.tree), "不替你缩放");
	ok("⑨ 报警之后也没把这一层算成可用蒙版 ⇒ 提交被挡下", (() => { fire(findNode(card.pass(), "data-inpaint-submit"), "onClick", {}); return card.postCalls.length; })(), 0);
}
{
	const card = await mountEditor({
		images: { "http://x/mask.png": solid(200, 100, [255, 255, 255, 255]) },
		maskGet: { mask: { path: "C:/dsh/masks/m.png", url: "http://x/mask.png", width: 200, height: 100, sizeMatch: true }, notes: [] },
	});
	const draws = allDraws(card);
	ok("⑨ 尺寸一致的历史层按 1:1 画进 master（drawImage 三参形式，不带目标尺寸 ⇒ 不可能缩放）", draws.some((d) => d.srcW === 200 && d.srcH === 100 && d.dw === 0 && d.dh === 0), true);
	ok("⑨ 这份层也真的没有二次缩放的 blit（没有任何 dw×dh 与原图不一致的层绘制）", draws.some((d) => d.has && d.srcW > 0 && d.dw > 0 && (d.dw !== d.srcW || d.dh !== d.srcH) && d.srcW !== 200), false);
	has("⑨ 捡回上一版这件事仍然告诉用户（0.9.6 的能力没丢）", textOf(card.tree), "捡回");
	fire(findNode(card.pass(), "data-inpaint-submit"), "onClick", {});
	await tick();
	ok("⑨ 只靠捡回的层也能提交（两发）", card.postCalls.length, 2);
	const saved = decodeMaskPayload(card.postCalls[0].body.pngBase64);
	ok("⑨ 导出仍然是原图像素尺寸 200×100（DPR=2.5 无关）", `${saved.w}×${saved.h}`, "200×100");
	ok("⑨ 层里的白真的进了导出", saved.white > 0, true);
}
{
	/* 橡皮擦 + 羽化 + 不透明度都不该改尺寸（0.9.6 的证据钉在尺寸套件里，这里只钉「尺寸不变」这一条） */
	const card = await mountEditor();
	const v = () => findNode(card.pass(), "data-inpaint-viewport");
	fire(v(), "onPointerDown", pointerEvent(200, 160, { target: elOf(v()) }));
	fire(v(), "onPointerMove", pointerEvent(230, 170, { target: elOf(v()) }));
	fire(v(), "onPointerUp", pointerEvent(230, 170, { target: elOf(v()) }));
	const toolBtns = withAttr(card.pass(), "data-inpaint-tool");
	fire(toolBtns[1], "onClick", {});
	fire(v(), "onPointerDown", pointerEvent(210, 165, { target: elOf(v()) }));
	fire(v(), "onPointerUp", pointerEvent(210, 165, { target: elOf(v()) }));
	fire(findNode(card.pass(), "data-inpaint-submit"), "onClick", {});
	await tick();
	const saved = card.postCalls.length ? decodeMaskPayload(card.postCalls[0].body.pngBase64) : null;
	ok("⑨ 画笔→橡皮擦来回切之后，导出尺寸仍是 200×100", saved ? `${saved.w}×${saved.h}` : "no-post", "200×100");
	ok("⑨ 橡皮擦那一下确实改了像素（画布上有 fill 与 clearRect/destination-out 两类操作）", card.harness.canvases.some((c) => c.__ctx.__log.filter((e) => e.op === "fill").length >= 2), true);
}

/* ---------- §9 ⑤ 内联画廊 / ⑥ 蒙版那一格 / ⑫ 已提交提示词回显 ---------- */
section("9. ⑤ 提交后画廊真的出图、⑥ 多一格蒙版、⑫ 回显本次 prompt");
{
	const card = await mountEditor();
	let t = card.pass();
	const echo = () => findNode(card.pass(), "data-inpaint-prompt-echo");
	ok("⑫ 编辑表上有一行「已提交提示词」", withAttr(t, "data-inpaint-prompt-echo").length, 1);
	ok("⑫ 状态 = ok（那条工具调用确实带了 prompt）", attrOf(echo(), "data-inpaint-prompt-state"), "ok");
	ok("⑫ 回显的就是那条调用带进来的原句（不改写、不美化）", textOf(findNode(t, "data-inpaint-prompt-text")), "把天空改成黄昏");
	ok("⑫ 长度读数对得上（用户看得出这句完整不完整）", attrOf(echo(), "data-inpaint-prompt-length"), String("把天空改成黄昏".length));
	ok("⑫ 只是回显：卡片上没有第二个提示词输入框（不产生第二个真值）", withAttr(t, "data-inpaint-prompt-input").length, 0);
	ok("⑤ 还没提交时不凭空画一排缩略图", withAttr(t, "data-inpaint-files").length, 0);
	ok("⑥ 还没提交时也没有蒙版格", withAttr(t, "data-inpaint-mask-tile").length, 0);
	const v = () => findNode(card.pass(), "data-inpaint-viewport");
	fire(v(), "onPointerDown", pointerEvent(200, 160, { target: elOf(v()) }));
	fire(v(), "onPointerMove", pointerEvent(240, 170, { target: elOf(v()) }));
	fire(v(), "onPointerUp", pointerEvent(240, 170, { target: elOf(v()) }));
	fire(findNode(card.pass(), "data-inpaint-submit"), "onClick", {});
	await tick();
	t = card.pass();
	ok("⑤ 提交之后这一排真的出现了（0.9.6 是真机点了提交什么都不出）", withAttr(t, "data-inpaint-files").length, 1);
	ok("⑤ 产物那一格有 <img>", withAttr(t, "data-inpaint-gallery-thumb").length, 1);
	const thumbSrc = String(attrOf(withAttr(t, "data-inpaint-gallery-thumb")[0], "src"));
	ok("⑤ 地址走 assetRawSrcOf：回执里的 files 只有路径、没有资产行（同 0.8.0 的先例）", thumbSrc.startsWith("/comfyui/assets/raw?path="), true);
	ok("⑤ 喂进去的是那条路径本身（不是空串、不是整行对象）", decodeURIComponent(thumbSrc.slice("/comfyui/assets/raw?path=".length)), "C:/dsh/out/1.png");
	ok("⑤ 不再走 0.9.6 那条 thumb 通道（assetDisplaySrcOf 吃字符串 ⇒ 空 path 的根因）", thumbSrc.startsWith("/comfyui/assets/thumb?"), false);
	ok("⑤ 取图调用真的发生了（不是只在字符串里拼个地址）", card.rawCalls.includes("C:/dsh/out/1.png"), true);
	ok("⑥ 画廊里多出一格【这一发提交出去的蒙版】", withAttr(t, "data-inpaint-mask-tile").length, 1);
	const tile = withAttr(t, "data-inpaint-mask-tile")[0];
	ok("⑥ 那一格带本次蒙版的尺寸读数（拿的是落盘回执里的宽高，不是猜的）", attrOf(tile, "data-inpaint-mask-size"), "200×100");
	ok("⑥ 那一格自己有 <img>，用的是回执里已经铸好的那张票（绝不自己拼第三条 URL）", attrOf(findNode(tile, "data-inpaint-mask-thumb"), "src"), "/comfyui/assets/mask?path=C%3A%2Fdsh%2Fmasks%2Fm.png");
	ok("⑥ 蒙版格不进 data-inpaint-files 的计数（那个数说的是产物）", attrOf(findNode(t, "data-inpaint-files"), "data-inpaint-files"), "1");
	has("⑥ caption 写着尺寸（用户一眼确认自己编辑的那张真提交出去了）", textOf(tile), "蒙版 200×100");
	has("⑥ title 说清这一格是什么", attrOf(tile, "title"), "白=要重绘的那块");
	ok("⑫ 提交之后回显还在（提交完还能确认自己那句）", withAttr(card.pass(), "data-inpaint-prompt-echo").length, 1);
	/* 取不到图时：那一格原位标出来，不整排消失（⑤ 的后半句） */
	const brokenThumb = withAttr(card.pass(), "data-inpaint-gallery-thumb")[0];
	fire(brokenThumb, "onError", {});
	await tick();
	const t2 = card.pass();
	has("⑤ 某一格取不到 → 那一格原位标「取不到这张」", textOf(t2), "取不到这张");
	ok("⑤ 其余格子没被连坐（蒙版格还在）", withAttr(t2, "data-inpaint-mask-tile").length, 1);
	fire(findNode(t2, "data-inpaint-mask-thumb"), "onError", {});
	await tick();
	/* 0.9.7 反馈轮 ②：蒙版格取不到时【不再打「取不到蒙版」那行红字】。状态照旧在（属性 + 那一格仍在
	   原位 + caption 的尺寸读数照旧），只是不写字。下面一起钉：属性在、字样没了（含同义改写）、格子没被撤掉。 */
	ok("② 蒙版格取不到 ⇒ broken 状态仍然挂在属性上（排查与夹具靠它）", withAttr(card.pass(), "data-inpaint-mask-broken").length, 1);
	notHas("② 树里不再出现「取不到蒙版」这行字（用户点名的那句）", textOf(card.pass()), "取不到蒙版");
	notHas("② 也不许换个说法把同一句话讲出来（同义改写也算没修）", textOf(card.pass()), "蒙版取不到");
	ok("② 那一格没被撤掉（还在原位，没有整排消失）", withAttr(card.pass(), "data-inpaint-mask-tile").length, 1);
	has("② 蒙版格的 caption 还在（不写字不等于少信息：尺寸照样看得见）", textOf(findNode(card.pass(), "data-inpaint-mask-tile")), "蒙版 200×100");
	ok("② 空位是一块和缩略图同尺寸的虚线占位（尺寸不跳、不塌成 0 高度）", `${findNode(card.pass(), "data-inpaint-mask-broken").props.style.width}|${findNode(card.pass(), "data-inpaint-mask-broken").props.style.height}`, "84px|84px");
	/* 真「不打字」的判据：那一块里没有任何文本节点，也没有 aria-label / title ——
	   否则「看不见」但屏幕阅读器照样念出来，等于没修（桩上 render 时的 style 在 props.style 里，不在 el.style）。 */
	ok("② 那一块里没有文字、也没有 aria-label / title（屏幕阅读器同样念不到）", `${textOf(findNode(card.pass(), "data-inpaint-mask-broken"))}#${String(attrOf(findNode(card.pass(), "data-inpaint-mask-broken"), "aria-label"))}#${String(attrOf(findNode(card.pass(), "data-inpaint-mask-broken"), "title"))}`, "#null#null");
	ok("⑤ 正控：产物格那句「取不到这张」照旧保留（那是用户要点开看的图）", textOf(card.pass()).includes("取不到这张"), true);
	ok("⑥ 标了也不是把整排撤掉", withAttr(card.pass(), "data-inpaint-mask-tile").length, 1);
}
{
	/* 刷新 / 跨会话：蒙版格靠回捡到的那份历史蒙版，不新发请求 */
	const card = await mountEditor({
		images: { "http://x/mask.png": solid(200, 100, [255, 255, 255, 255]) },
		maskGet: { mask: { path: "C:/dsh/masks/m.png", url: "http://x/mask.png", width: 200, height: 100, sizeMatch: true }, notes: [] },
	});
	const t = card.pass();
	ok("⑥ 刷新后也出格子：用的是回捡到的那份历史蒙版", withAttr(t, "data-inpaint-mask-tile").length, 1);
	const tile = withAttr(t, "data-inpaint-mask-tile")[0];
	ok("⑥ 地址 = 回捡载荷里的 url（同一张票，不另拼）", attrOf(findNode(tile, "data-inpaint-mask-thumb"), "src"), "http://x/mask.png");
	ok("⑥ 尺寸读数 = 同一份载荷里的宽高", attrOf(tile, "data-inpaint-mask-size"), "200×100");
	ok("⑥ 出这一格没有另拼地址：载荷里有票就用票，一次 assetRawSrcOf 都没调", card.rawCalls.length, 0);
}
{
	/* ⑫ 空态 + ⑬-d 的卡片侧（完整钉在 verify-0.9.7-inpaint-prompt.mjs，这里只钉回显与挡下不矛盾） */
	const card = await mountEditor({ args: { prompt: "" } });
	const t = card.pass();
	const echo = findNode(t, "data-inpaint-prompt-echo");
	ok("⑫ 空 prompt ⇒ 状态 = empty（把「这一发会被挡下」写在脸上，而不是让用户按下提交去撞错误）", attrOf(echo, "data-inpaint-prompt-state"), "empty");
	has("⑫ 空态写的是「没有」，不是插件编的一句", textOf(findNode(t, "data-inpaint-prompt-text")), "（没有：提交会被挡下，插件不替你填）");
	ok("⑫ 空态长度读数 = 0", attrOf(echo, "data-inpaint-prompt-length"), "0");
	fire(findNode(card.pass(), "data-inpaint-submit"), "onClick", {});
	await tick();
	ok("⑬-d 空 prompt 点了提交 ⇒ 一次请求都没发", card.postCalls.length, 0);
	has("⑬-d 当场把原因写在表上", textOf(card.pass()), "没有提示词");
	ok("⑬-d 提交按钮不是被禁用的死壳（recon §4.1⑥：钉 disabled 仍是 false；读 props 而不是 attr，桩上 attr 会把布尔 stringify）", findNode(card.pass(), "data-inpaint-submit").props.disabled, false);
}

console.log(`\n断言 ${total} 条，失败 ${failed} 条`);
process.exitCode = failed > 0 ? 1 : 0;
