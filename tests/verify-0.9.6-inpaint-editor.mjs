#!/usr/bin/env node
/* tests/verify-0.9.6-inpaint-editor.mjs — 0.9.6 需求②：局部重绘蒙版编辑器（T7 客户端）
 *
 * 这个文件守三件事：
 * A. 编辑器真的能渲染并真的能画（0.9.0 那类「卡一渲染就 ReferenceError、被 ErrorBoundary 兜成一行中文、
 *    整张卡对用户和模型同时消失」的缺陷对纯字符串钉是隐形的 ⇒ 这里按字符串锚点把 client/index.js 里
 *    INPAINT_FORM_* 那一大段【求值】并真的挂一遍：桩 React（含 useCallback）+ 软件画布（真的像素混合）+
 *    桩 window（fetch / localStorage / Image / 定时器）。控件、默认值、画笔/橡皮/清空、平移缩放重置、
 *    提交链路、刷新恢复，全是跑出来的，不是 includes 出来的。
 * B. 蒙版物理口径（recon §3.3 / T1 最高风险点）：蒙版是【逐原图像素的黑白 PNG】，白=255=要重绘，
 *    按 LoadImageMask channel:"red" 读 ⇒ 提交那份不带 alpha（R=G=B=255 / alpha=255），回捡那份从 R 通道
 *    摊回覆盖度（与提交口径互逆）。两份不透明度【只影响显示、不参与提交】。空蒙版不提交（mask 必填）。
 * C. 载荷契约：POST /comfyui/inpaint/mask（pngBase64 落盘）→ 拿 path → POST /comfyui/inpaint/run
 *    （run 体只带 path，蒙版绝不进体，体上限 32 KiB）；裁定 3：image2..image8 参考槽随这条调用透传；
 *    裁定 2（0.9.6 旧口径，1.0.3 需求② 已【反转】）：当年 inpaint 不吃条目百万像素 ⇒ ENTRY_SETTINGS_KINDS
 *    不加 inpaint；1.0.3 起服务端 kindAcceptsEntrySettings / kindTakesEntryMp 含 inpaint（只放 mp 半侧，
 *    count 仍拒），那张表已加 inpaint —— 见本文件 §7 里那条更新钉与 tests/verify-per-entry-ui.mjs。
 *    客户端仍然只在【那次调用带了】seed/count/mp/width/height 时才带这些键。
 * 另外 §7/§8 钉需求③（卡面 kind 分类标签已删、tags chips / badges / aria-label 未误删）与词表名单。
 *
 * 离线：不连 ComfyUI、不写盘、不碰仓库里的 client/index.js（反向自变异只在内存里改切片）。
 *   node tests/verify-0.9.6-inpaint-editor.mjs                      # 必须 exit 0
 *   node tests/verify-0.9.6-inpaint-editor.mjs --src=<删掉某个样式常量的副本>   # 必须 exit 1
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
/* 词表对账用的内核真身（只读，不改 lib）：客户端那两张布尔词表必须与内核逐字一致，
   这条不能只写在注释里 —— 同 tests/verify-outpaint-card-render.mjs 拿 lib/outpaint.js 对账白名单的做法。 */
import { OUTPAINT_FLAG_TRUE_WORDS, OUTPAINT_FLAG_FALSE_WORDS } from "../lib/outpaint.js";

const SRC_FLAG = "--src=";
const srcArg = process.argv.find((item) => item.startsWith(SRC_FLAG));
const CLIENT_PATH = srcArg ? srcArg.slice(SRC_FLAG.length) : join(import.meta.dirname, "..", "client", "index.js");
const CLIENT_SRC = readFileSync(CLIENT_PATH, "utf8");
console.log(`client source: ${CLIENT_PATH} (${CLIENT_SRC.length} chars)`);

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) =>
	ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const deepEq = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const match = (value, re, what) => ok(re.test(String(value)), `${what} —— 期望匹配 ${re}，实得 ${JSON.stringify(String(value))}`);
/* 对象对账不看键序（实现里的插入序和契约序是两回事），但【缺键 / 多键 / 值为 undefined】都要抓得出来。 */
const sameObj = (actual, expected) => {
	const a = actual && typeof actual === "object" ? actual : {};
	const b = expected && typeof expected === "object" ? expected : {};
	const keys = (o) => Object.keys(o).filter((key) => o[key] !== undefined).sort();
	if (keys(a).join(",") !== keys(b).join(",")) return false;
	return keys(b).every((key) => Object.is(a[key], b[key]));
};
const objEq = (actual, expected, what) => ok(sameObj(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const section = (title) => console.log(`\n--- ${title} ---`);

/* ---------- §0 切片：锚点是源码里现成的代码，不是行号 ---------- */
section("0. 切片：inpaint 编辑器这一段切得出来（含边界基类与被复用的失败谓辞）");
const BASE_START = "const ComfyBoundaryBase =";
const BASE_END = "class ComfyTtsCardBoundary";
const REGION_START = 'const INPAINT_FORM_NODE_KIND = "comfyui-inpaint-form";';
const REGION_END = "\t\treturn {\n\t\t\t// Fiber-level service dependency:";
const cut = (from, to, what) => {
	const i = CLIENT_SRC.indexOf(from);
	const j = CLIENT_SRC.indexOf(to);
	ok(i >= 0, `${what}：起始锚点在源码里找得到`);
	ok(j > i, `${what}：结束锚点在起始锚点之后`);
	return i >= 0 && j > i ? CLIENT_SRC.slice(i, j) : "";
};
const BASE_SRC = cut(BASE_START, BASE_END, "ComfyBoundaryBase 那段");
const REGION_SRC = cut(REGION_START, REGION_END, "inpaint 编辑器段（常量 / 纯函数 / A2 / 样式 / 边界 / 卡片）");
ok(REGION_SRC.includes("function ComfyInpaintFormCard(props)"), "卡片本体在同一切片里（不是测试里另拼一份仿制品）");
ok(REGION_SRC.includes("class ComfyInpaintFormBoundary extends ComfyBoundaryBase"), "卡片自带的 ErrorBoundary 在同一切片里");
ok(REGION_SRC.includes("function ComfyInpaintFormNode"), "A2 渲染器（node.data → 一张编辑器）也在切片里");
ok(REGION_SRC.includes("function comfyInpaintFormDefinition()"), "A2 回合折叠定义也在同一切片里");
ok(BASE_SRC.includes("setState"), "基类切片里有它自己的最小 setState（桩 React 没有 Component 时退到它）");

/* 被 inpaint 复用的扩图失败谓辞（同一形状的事件流，不另起一份判定）：按源码原样切出来求值。 */
const FAIL_SRC = cut("const outpaintResultTextOf = (content) => {", "function outpaintFormFold", "扩图失败谓辞那段");
ok(
	FAIL_SRC.includes("outpaintPayloadFailedText") && FAIL_SRC.includes("outpaintResultCallIdOf"),
	"失败谓辞切片含 outpaintPayloadFailedText 与 outpaintResultCallIdOf（inpaintFormFold 复用它们）",
);
/* A2 需要的两个模块级 helper：也按源码原样切（语义不在测试里重抄）。 */
const TURN_SRC = cut("const galleryEventTurn = (event) => {", "const galleryChunkTool = (event) => {", "galleryEventTurn");
const TURNSRC = cut("const turnDataOf = (context) => {", "function comfyGalleryDefinition", "turnDataOf");
/* 1.0.2 需求③ (b)：卡片提交成功后要把这一发的 cardRun→callId 记进那枚模块级索引（它住在 inlineSourceOf
   旁边，不在编辑器这段切片里）。不递进求值域，卡片在 submit 里会 ReferenceError，第二发 POST 根本发不出去
   —— 真机现象就是「提交只发了蒙版，产物什么都没出来」。这里同样按锚点切【真代码】进来，不复写一份。 */
const CARDRUN_SRC = cut("const INPAINT_CARD_RUN_INDEX_MAX = 64;", "function inpaintPersistedCardRows", "cardRun→callId 那枚索引");
ok(
	CARDRUN_SRC.includes("inpaintRememberCardRunOf") && CARDRUN_SRC.includes("inpaintCardRunCallIdOf"),
	"cardRun→callId 切片含 inpaintRememberCardRunOf 与 inpaintCardRunCallIdOf（卡片 submit 调的就是这一份）",
);

/* ---------- 软件画布：真的像素混合（source-over / destination-out / source-in）---------- */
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
			data[i] = oa > 0 ? data[i] : 0;
			data[i + 1] = oa > 0 ? data[i + 1] : 0;
			data[i + 2] = oa > 0 ? data[i + 2] : 0;
			data[i + 3] = Math.round(oa * 255);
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
		ctx.__log.push({ op: "fill", gco: ctx.globalCompositeOperation, alpha: ctx.globalAlpha, shadowBlur: ctx.shadowBlur, fill: ctx.fillStyle, discs: path.length });
		for (const disc of path) {
			const r = disc.r;
			const x0 = Math.floor(disc.x - r);
			const x1 = Math.ceil(disc.x + r);
			const y0 = Math.floor(disc.y - r);
			const y1 = Math.ceil(disc.y + r);
			for (let y = y0; y <= y1; y += 1) {
				for (let x = x0; x <= x1; x += 1) {
					const dx = x + 0.5 - disc.x;
					const dy = y + 0.5 - disc.y;
					if (dx * dx + dy * dy > r * r) continue;
					put(x, y, src);
				}
			}
		}
	};
	ctx.fillRect = (x, y, w, h) => {
		const src = parsePaint(ctx.fillStyle);
		ctx.__log.push({ op: "fillRect", gco: ctx.globalCompositeOperation, alpha: ctx.globalAlpha, w, h, fill: ctx.fillStyle });
		for (let yy = Math.floor(y); yy < Math.ceil(y + h); yy += 1) {
			for (let xx = Math.floor(x); xx < Math.ceil(x + w); xx += 1) put(xx, yy, src);
		}
	};
	ctx.clearRect = (x, y, w, h) => {
		ctx.__log.push({ op: "clearRect", w, h });
		for (let yy = Math.floor(y); yy < Math.ceil(y + h); yy += 1) {
			for (let xx = Math.floor(x); xx < Math.ceil(x + w); xx += 1) {
				const data = px();
				const cw = Math.max(1, canvas.width);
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
		ctx.__log.push({ op: "drawImage", has: Boolean(src), alpha: ctx.globalAlpha, gco: ctx.globalCompositeOperation });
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
	/* 假 toDataURL：把「这张画布到底长什么样」编码进 base64，于是提交载荷里的 pngBase64 在测试里
	   可以被解出尺寸与白像素数 —— 蒙版是不是逐原图像素、白=要重绘，就从这里钉，不看代码长相。 */
	canvas.toDataURL = (type) => {
		if (type !== "image/png") return "";
		let white = 0;
		let covered = 0;
		let translucent = 0;
		const pixels = canvas.__pixels;
		for (let p = 0; p + 3 < pixels.length; p += 4) {
			const r = pixels[p];
			const a = pixels[p + 3];
			if (a < 255) translucent += 1;
			if (a >= 128) covered += 1;
			if (r >= 128 && a >= 128) white += 1;
		}
		return `data:${type};base64,${Buffer.from(JSON.stringify({ w: canvas.width, h: canvas.height, len: pixels.length, white, covered, translucent })).toString("base64")}`;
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

/* ---------- 最小 React：vnode + hooks 游标 + 会真的跑 effect（含 useCallback）+ 类组件边界 ---------- */
const h = (type, props, ...children) => ({ __el: true, type, props: props ?? null, children });
const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));

/* 假 localStorage（Map 后备 + length/key()，因为 inpaintCardPrefKeysOf 按 index 扫）。 */
const makeStorage = () => {
	const map = new Map();
	const api = {
		getItem: (key) => (map.has(key) ? map.get(key) : null),
		setItem: (key, value) => map.set(key, String(value)),
		removeItem: (key) => map.delete(key),
		key: (i) => Array.from(map.keys())[i] ?? null,
		clear: () => map.clear(),
		__map: map,
	};
	Object.defineProperty(api, "length", { get: () => map.size });
	return api;
};

/* 一张卡的挂载环境：桩 window（document.createElement / localStorage / Image / 定时器 / fetch /
   URLSearchParams / ResizeObserver 不给 ⇒ 走 measure 一次的分支），effect 里那两处 fetch 用微任务回执。 */
const makeHarness = (opts = {}) => {
	const getCalls = [];
	const imageRequests = [];
	const images = [];
	const storage = opts.storage ?? makeStorage();
	const fakeImageClass = function FakeImage() {
		const self = this;
		self.width = 0;
		self.height = 0;
		let srcValue = "";
		Object.defineProperty(self, "src", {
			get: () => srcValue,
			set: (value) => {
				srcValue = String(value);
				imageRequests.push(srcValue);
				const payload = (opts.images && opts.images[srcValue]) || null;
				if (payload) {
					self.__image = { data: payload.data, width: payload.width, height: payload.height };
					self.width = payload.width;
					self.height = payload.height;
					if (typeof self.onload === "function") self.onload();
				} else if (typeof self.onerror === "function") {
					self.onerror();
				}
			},
			enumerable: true,
		});
		images.push(self);
	};
	const timers = [];
	/* 防抖落盘走 window.setTimeout(…, 400)。桩里不跑真时钟：记下来，测试自己按点钟 runTimers()，
	   clearTimeout 必须真取消（否则一次滑条拖动会把同一笔快照写 N 遍，也会把已取消的旧快照写回去）。 */
	const canvases = [];
	const madeCanvas = () => {
		const canvas = makeCanvas();
		canvases.push(canvas);
		return canvas;
	};
	const windowStub = {
		URLSearchParams: globalThis.URLSearchParams,
		localStorage: storage,
		Image: fakeImageClass,
		document: { createElement: (tag) => (String(tag) === "canvas" ? madeCanvas() : { nodeName: String(tag).toUpperCase() }) },
		setTimeout: (fn, ms) => {
			const slot = { fn, ms, cancelled: false };
			timers.push(slot);
			return slot;
		},
		clearTimeout: (handle) => {
			if (handle && typeof handle === "object") handle.cancelled = true;
		},
		requestAnimationFrame: () => 1,
		cancelAnimationFrame: () => {},
		fetch: (url, init) => {
			getCalls.push({ url: String(url), init });
			const resolver = opts.get ? opts.get(String(url), init) : null;
			return Promise.resolve({ status: resolver && resolver.status !== undefined ? resolver.status : 200, json: () => Promise.resolve(resolver ? resolver.body : {}) });
		},
	};
	const errors = [];
	let cursor = 0;
	const slots = [];
	let pending = null; // 本轮渲染登记的 effect：walk 完（ref 已挂上）再统一执行 —— 真 React 就是这个次序
	const ReactStub = {
		useRef: (initial) => {
			const index = cursor++;
			if (slots.length <= index) slots[index] = { current: initial };
			return slots[index];
		},
		useState: (initial) => {
			const index = cursor++;
			if (slots.length <= index) slots[index] = { value: typeof initial === "function" ? initial() : initial };
			const slot = index;
			return [
				slots[slot].value,
				(next) => {
					slots[slot].value = typeof next === "function" ? next(slots[slot].value) : next;
				},
			];
		},
		useMemo: (fn, deps) => {
			const index = cursor++;
			if (!(slots[index] && sameDeps(slots[index].deps, deps))) slots[index] = { value: fn(), deps };
			return slots[index].value;
		},
		/* useCallback：本卡的 writePrefs 走它（防抖 effect 的 deps 里就有它），桩必须按同一思路对齐槽位。 */
		useCallback: (fn, deps) => {
			const index = cursor++;
			if (!(slots[index] && sameDeps(slots[index].deps, deps))) slots[index] = { value: fn, deps };
			return slots[index].value;
		},
		useEffect: (fn, deps) => {
			const index = cursor++;
			if (pending) pending.push({ index, fn, deps });
			return undefined;
		},
	};
	let suppressed = null;
	const mounted = []; // 本轮挂上去的带 ref / data-* 的元素桩，按 attr 查得到
	const mountRefs = (vnode) => {
		if (!vnode || !vnode.__el || typeof vnode.type !== "string") return;
		const props = vnode.props || {};
		if (props.ref && typeof props.ref === "object" && "current" in props.ref) {
			if (props.ref.current === null || props.ref.current.__kind !== vnode.type) {
				if (vnode.type === "canvas") {
					const canvas = makeCanvas();
					canvas.__kind = "canvas";
					props.ref.current = canvas;
				} else {
					props.ref.current = {
						__kind: vnode.type,
						clientWidth: opts.viewportWidth ?? 400,
						clientHeight: opts.viewportHeight ?? 320,
						getBoundingClientRect: () => ({ left: 0, top: 0, width: opts.viewportWidth ?? 400, height: opts.viewportHeight ?? 320 }),
						setPointerCapture: () => {},
						releasePointerCapture: () => {},
						/* 0.9.10 需求⑤：滚轮监听是【原生】注册在元素上的（非 passive），桩因此要真的记账：
						   注册进去 / 摘掉出去，夹具才问得出「同一时刻挂着几条、注册选项是什么」。 */
						__listeners: new Map(),
						addEventListener(type, handler, options) {
							const list = this.__listeners.get(type) || [];
							list.push({ handler, options });
							this.__listeners.set(type, list);
						},
						removeEventListener(type, handler) {
							const list = this.__listeners.get(type);
							if (list) this.__listeners.set(type, list.filter((entry) => entry.handler !== handler));
						},
						__attached(type) {
							return (this.__listeners.get(type) || []).slice();
						},
					};
				}
			}
		}
	};
	const walk = (node) => {
		if (node === null || node === undefined || node === false || node === true) return null;
		if (typeof node === "string" || typeof node === "number") return { text: String(node) };
		if (Array.isArray(node)) return node.map(walk).filter(Boolean);
		if (!node.__el) return null;
		if (suppressed && suppressed.has(node)) return null;
		const children = node.children.flat(Infinity).filter(Boolean);
		if (typeof node.type === "string") {
			mountRefs(node);
			return { tag: node.type, props: node.props ?? {}, children: children.map(walk).filter(Boolean) };
		}
		if (typeof node.type === "function" && node.type.prototype && typeof node.type.prototype.render === "function") {
			const index = cursor++;
			const props = { ...(node.props || {}), children: children.length === 1 ? children[0] : children };
			if (!slots[index]) slots[index] = { inst: new node.type(props) };
			else slots[index].inst.props = props;
			const inst = slots[index].inst;
			const runSubtree = () => walk(inst.render());
			try {
				return runSubtree();
			} catch (error) {
				errors.push(error);
				const derived = typeof node.type.getDerivedStateFromError === "function" ? node.type.getDerivedStateFromError(error) : { error };
				inst.setState(derived);
				if (typeof inst.componentDidCatch === "function") inst.componentDidCatch(error);
				const outer = suppressed;
				suppressed = new WeakSet(children.filter((child) => child && typeof child === "object"));
				let fallback = null;
				let secondError = null;
				try {
					fallback = walk(inst.render());
				} catch (again) {
					secondError = again;
				} finally {
					suppressed = outer;
				}
				if (secondError) throw secondError;
				return fallback;
			}
		}
		if (typeof node.type === "function") return walk(node.type({ ...(node.props || {}), children }));
		return null;
	};
	const pass = (rootEl) => {
		cursor = 0;
		pending = [];
		const tree = walk(rootEl);
		const effects = pending;
		pending = null;
		for (const effect of effects) {
			const slot = slots[effect.index];
			if (slot && effect.deps !== undefined && sameDeps(slot.deps, effect.deps)) continue;
			if (slot && typeof slot.cleanup === "function") {
				try {
					slot.cleanup();
				} catch {
					// 上一轮的清理失败不该打断本轮
				}
			}
			slots[effect.index] = { deps: effect.deps, cleanup: undefined };
			const cleanup = effect.fn();
			if (typeof cleanup === "function") slots[effect.index].cleanup = cleanup;
		}
		return tree;
	};
	const runTimers = () => {
		const due = timers.filter((slot) => slot.cancelled === false && typeof slot.fn === "function");
		timers.length = 0;
		due.forEach((slot) => slot.fn());
		return due.length;
	};
	return { windowStub, storage, getCalls, imageRequests, images, timers, canvases, errors, ReactStub, pass, mounted, runTimers };
};

/* 把切出来的源码求值成「一份模块实例」（每个用例一份，互不串味）。 */
const RETURN_KEYS = `return {
	galleryEventTurn, turnDataOf, outpaintResultTextOf, outpaintPayloadFailedText, outpaintResultFailedOf, outpaintResultCallIdOf,
	ComfyInpaintFormCard, ComfyInpaintFormCardSafe, ComfyInpaintFormNode, ComfyBoundaryBase,
	ComfyInpaintFormBoundary,
	INPAINT_FORM_NODE_KIND, INPAINT_FORM_TOOL_NAME, INPAINT_FORM_ANCHOR_OFFSET, INPAINT_FORM_BOARD_ROUTE, INPAINT_FORM_MASK_ROUTE, INPAINT_FORM_RUN_ROUTE,
	INPAINT_FORM_TOOLS, INPAINT_FORM_TOOL_DEFAULT, INPAINT_FORM_COLORS, INPAINT_FORM_COLOR_DEFAULT,
	INPAINT_FORM_RADIUS_MIN, INPAINT_FORM_RADIUS_MAX, INPAINT_FORM_RADIUS_DEFAULT,
	INPAINT_FORM_FEATHER_MIN, INPAINT_FORM_FEATHER_MAX, INPAINT_FORM_FEATHER_DEFAULT,
	INPAINT_FORM_OPACITY_MIN, INPAINT_FORM_OPACITY_MAX, INPAINT_FORM_MASK_OPACITY_DEFAULT, INPAINT_FORM_PREVIEW_OPACITY_DEFAULT,
	INPAINT_FORM_ZOOM_MIN, INPAINT_FORM_ZOOM_MAX, INPAINT_FORM_ZOOM_STEP, INPAINT_FORM_VIEW_RESET, INPAINT_FORM_VIEWPORT_H,
	INPAINT_FORM_MULTI_SLOTS, INPAINT_MASK_ALPHA_CUT, INPAINT_CARD_PREFS_PREFIX, INPAINT_CARD_RUN_PATTERN,
	INPAINT_FORM_FLAG_TRUE_WORDS, INPAINT_FORM_FLAG_FALSE_WORDS,
	inpaintFlagOf, inpaintFormPreviewCallOf, inpaintFormInit, inpaintFormFold, inpaintFormNodeValue, comfyInpaintFormDefinition,
	inpaintToolArgsOf, inpaintTextArgOf, inpaintPromptEchoOf, inpaintIntArgOf, inpaintNumArgOf, inpaintRefSlotsOf, inpaintRefSlotKeysOf,
	inpaintCardRunOf, inpaintCardPrefKeyOf, inpaintCardPrefsReadOf, inpaintMaskSaveBodyOf, inpaintBoardQueryOf, inpaintMaskQueryOf,
	inpaintRunBodyOf, inpaintRunOptionalDraftOf, inpaintBinaryPixelsOf, inpaintCoveragePixelsOf, inpaintPixelsHaveInkOf,
	inpaintExportMaskOf, inpaintCanvasOf, inpaintControlStateOf, inpaintFitZoomOf, inpaintZoomOf, inpaintViewGeomOf,
	inpaintSourcePointOf, inpaintStrokePointsOf, inpaintStrokeOf, inpaintSnapshotOf, inpaintPaintStroke,
	/* 0.9.11 复测⑦：降噪三态的三枚纯函数（可见状态全部算得出来，不靠 CSS 脸色）。 */
	inpaintDenoiseViewOf, inpaintDenoiseSendOf, inpaintDenoiseReadoutOf,
};`;

const instantiate = (opts = {}, regionSrc = REGION_SRC) => {
	const harness = makeHarness(opts);
	const postCalls = [];
	const displayCalls = [];
	const jsonPostStatusStub = async (route, body) => {
		postCalls.push({ route, body });
		const responder = opts.post ? opts.post(route, body, postCalls.length - 1) : null;
		if (responder) return responder;
		const isMaskSave = /\/mask$/.test(String(route));
		return { ok: true, status: 200, data: isMaskSave ? { path: "C:/dsh/masks/m.png" } : { files: ["C:/dsh/out/1.png"], notes: [] } };
	};
	const assetDisplaySrcOfStub = (row) => {
		displayCalls.push(row);
		return `/comfyui/assets/thumb?path=${encodeURIComponent(String(row))}`;
	};
	/* 0.9.7 ⑤：内联画廊的缩略图改走 assetRawSrcOf（回执里的 files 只有路径、没有资产行），
	   桩照 client/index.js:1206 的原式给，不然卡片里那个自由变量会 ReferenceError。 */
	const rawCalls = [];
	const assetRawSrcOfStub = (file) => {
		rawCalls.push(file);
		return `/comfyui/assets/raw?path=${encodeURIComponent(String(file))}`;
	};
	const bodySrc = `${BASE_SRC}\n${FAIL_SRC}\n${TURN_SRC}\n${TURNSRC}\n${CARDRUN_SRC}\n${regionSrc}\n${RETURN_KEYS}`;
	const factory = new Function("React", "h", "window", "jsonPostStatus", "assetDisplaySrcOf", "assetRawSrcOf", `"use strict";\n${bodySrc}`);
	const mod = factory(harness.ReactStub, h, harness.windowStub, jsonPostStatusStub, assetDisplaySrcOfStub, assetRawSrcOfStub);
	return { mod, harness, postCalls, displayCalls, rawCalls };
};

/* vnode 树查询 */
const flatten = (node, out = []) => {
	if (!node) return out;
	if (Array.isArray(node)) {
		for (const item of node) flatten(item, out);
		return out;
	}
	out.push(node);
	if (Array.isArray(node.children)) flatten(node.children, out);
	return out;
};
const withAttr = (tree, attr) => flatten(tree).filter((node) => node.props && Object.prototype.hasOwnProperty.call(node.props, attr));
const attrOf = (node, attr) => (node && node.props ? node.props[attr] : undefined);
const textOf = (node) =>
	flatten(node)
		.filter((item) => typeof item === "string" || (item && item.text !== undefined))
		.map((item) => (typeof item === "string" ? item : String(item.text)));
const styleOk = (tree, what) => {
	const bad = flatten(tree).filter((node) => node.props && node.props.style).filter((node) => Object.values(node.props.style).some((value) => value === undefined)).map((node) => node.tag || "component");
	ok(bad.length === 0, `${what}：没有一处 style 里带 undefined 的值（0.9.0 那类拼错常量的形状）${bad.length ? ` ⇒ ${bad.join(",")}` : ""}`);
};

/* ---------- §1 用户规格的控件与默认值（真求值，不是 includes）---------- */
section("1. 控件与默认值按用户原文（画笔/橡皮擦、四色默认红、羽化0、蒙版100%、预览80%）");
{
	const { mod } = instantiate();
	eq(mod.INPAINT_FORM_TOOL_NAME, "comfy_inpaint", "工具名 = comfy_inpaint（与 T5 服务端注册的 name 一致）");
	eq(mod.INPAINT_FORM_NODE_KIND, "comfyui-inpaint-form", "A2 节点 kind");
	eq(mod.INPAINT_FORM_BOARD_ROUTE, "/comfyui/inpaint/board", "取数路由（recon §3.4）");
	eq(mod.INPAINT_FORM_RUN_ROUTE, "/comfyui/inpaint/run", "提交路由（recon §3.4）");
	eq(mod.INPAINT_FORM_MASK_ROUTE, "/comfyui/inpaint/mask", "蒙版落盘/回捡路由（recon §3.4：跨会话恢复靠它）");
	deepEq(mod.INPAINT_FORM_TOOLS, ["brush", "eraser"], "顶部只有画笔 / 橡皮擦两态（用户规格）");
	eq(mod.INPAINT_FORM_TOOL_DEFAULT, "brush", "默认落在画笔（先要能涂）");
	deepEq(
		mod.INPAINT_FORM_COLORS.map((c) => c.key),
		["red", "green", "blue", "yellow"],
		"四色顺序 = 红/绿/蓝/黄（用户规格）",
	);
	eq(mod.INPAINT_FORM_COLOR_DEFAULT, "red", "默认红色（用户规格「默认红」）");
	ok(mod.INPAINT_FORM_COLORS.every((c) => /^rgb\(/.test(c.css)), "四色都是不透明 rgb(...)：色相只用于显示，蒙版本身黑白");
	eq(mod.INPAINT_FORM_FEATHER_MIN, 0, "羽化下界 0");
	eq(mod.INPAINT_FORM_FEATHER_DEFAULT, 0, "画笔边缘羽化默认 0（用户规格）");
	eq(mod.INPAINT_FORM_MASK_OPACITY_DEFAULT, 100, "蒙版不透明度默认 100%（用户规格）");
	eq(mod.INPAINT_FORM_PREVIEW_OPACITY_DEFAULT, 80, "预览蒙版最大不透明度默认 80%（用户规格）");
	eq(mod.INPAINT_FORM_OPACITY_MIN, 1, "不透明度滑条下界 1%（0 会让编辑区看不到笔迹）");
	eq(mod.INPAINT_FORM_OPACITY_MAX, 100, "不透明度滑条上界 100%");
	ok(mod.INPAINT_FORM_RADIUS_MIN >= 1 && mod.INPAINT_FORM_RADIUS_DEFAULT >= mod.INPAINT_FORM_RADIUS_MIN && mod.INPAINT_FORM_RADIUS_DEFAULT <= mod.INPAINT_FORM_RADIUS_MAX, `画笔半径 ${mod.INPAINT_FORM_RADIUS_MIN}..${mod.INPAINT_FORM_RADIUS_MAX} 默认 ${mod.INPAINT_FORM_RADIUS_DEFAULT}（默认在区间内）`);
	deepEq(mod.INPAINT_FORM_MULTI_SLOTS, [2, 3, 4, 5, 6, 7, 8], "参考槽口径与服务端 MULTI_IMAGE_SLOT_RE（image_1..image_8）对齐：主图之外 2..8");
	eq(mod.INPAINT_MASK_ALPHA_CUT, 128, "覆盖度阈值 128（二值化与回捡共用同一个数）");
	eq(mod.INPAINT_FORM_VIEW_RESET.zoom, 0, "视图重置 = 适配窗口哨兵（zoom 0 不是真倍率，由 inpaintFitZoomOf 现算）");
	ok(mod.INPAINT_FORM_ZOOM_MIN < 1 && mod.INPAINT_FORM_ZOOM_MAX > 1 && mod.INPAINT_FORM_ZOOM_STEP > 1, "缩放区间覆盖 1 上下，倍率按钮能双向走");
	ok(/^[A-Za-z0-9_-]{8,64}$/.test(mod.inpaintCardRunOf("call-1", 1, 1700000000000)), "cardRun 幂等键满足服务端 OUTPAINT_CARD_RUN_PATTERN 同款形状");
	eq(mod.inpaintCardPrefKeyOf("s1", "c1"), `${mod.INPAINT_CARD_PREFS_PREFIX}s1.c1`, "本地快照按（会话, callId）分键 ⇒ 同一回合两张卡互不覆盖");
	eq(mod.inpaintCardPrefKeyOf("", "c1"), "", "缺 sessionId / callId 时不落盘（不写进一个所有人共用的空键）");
}

/* ---------- §2 蒙版物理口径：黑白 PNG、白=要重绘、不带 alpha、逐原图像素 ---------- */
section("2. 蒙版口径（提交二值化 / 回捡摊回覆盖度 / 空蒙版判否 / 软件画布真导出）");
const fakeImage = (pixels) => ({ width: 1, height: pixels.length / 4, data: Uint8ClampedArray.from(pixels) });
{
	const { mod } = instantiate();
	const src = fakeImage([0, 0, 0, 0, 0, 0, 0, 127, 0, 0, 0, 128, 9, 200, 40, 255]);
	const dst = { width: 1, height: 4, data: new Uint8ClampedArray(16) };
	eq(mod.inpaintBinaryPixelsOf(src, dst), true, "二值化：等长 ImageData 才干活");
	deepEq(Array.from(dst.data), [0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255], "alpha<128→黑、>=128→白；【每个像素 alpha=255】：提交那份不带半透明（recon §3.3：带 alpha 会撞 ComfyUI 的 1-alpha 语义，LoadImage 路径还会退成 64×64 全 0）");
	ok(Array.from(dst.data).every((v, i) => i % 4 === 3 ? v === 255 : v === 0 || v === 255), "黑白（R=G=B）⇒ 任何通道读都一样，channel:\"red\" 才保险");
	eq(mod.inpaintBinaryPixelsOf(src, { width: 1, height: 9, data: new Uint8ClampedArray(36) }), false, "长度不一致 ⇒ 拒绝干活（不静默改写）");
	const back = { width: 1, height: 4, data: new Uint8ClampedArray(16) };
	eq(mod.inpaintCoveragePixelsOf(dst, back), true, "回捡：黑白 → 覆盖度");
	deepEq(Array.from(back.data), [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 0, 0, 0, 255], "R>=128 → alpha=255，其余透明；RGB 归零（显示色随后由 source-in 染）⇒ 与提交口径【互逆】：黑白 PNG 不能被直接 drawImage（那不透明会盖满全图）");
	eq(mod.inpaintPixelsHaveInkOf({ data: new Uint8ClampedArray(16) }), false, "全透明 ⇒ 没笔迹");
	const tail = new Uint8ClampedArray(16);
	tail[15] = 200;
	eq(mod.inpaintPixelsHaveInkOf({ data: tail }), true, "最后一个像素有笔迹也判得出来（快扫漏了还有全扫兜）");
	eq(mod.inpaintPixelsHaveInkOf(null), false, "喂空 ⇒ 判否，不炸");
	/* 真画布：一笔 → 导出尺寸=原图尺寸、白像素>0、不带半透明；橡皮擦干净后 ink=false */
	const W = 200;
	const H = 100;
	const master = mod.inpaintCanvasOf(W, H);
	const ctx = master.getContext("2d");
	eq(mod.inpaintPixelsHaveInkOf(ctx.getImageData(0, 0, W, H)), false, "空画布：没有笔迹");
	const emptyExport = mod.inpaintExportMaskOf(master, { width: W, height: H });
	eq(emptyExport.ink, false, "⚠️ 空画布导出 ink=false（曾经喂的是二值化之后的那份，alpha 恒 255 ⇒ 空蒙版会被放行提交）");
	const emptyDecoded = decodeMaskPayload(emptyExport.dataUrl);
	ok(emptyDecoded && emptyDecoded.white === 0, "空蒙版即便导出也是全黑（white=0）⇒ 服务端收到也不会重绘整图");
	const stroke = mod.inpaintStrokeOf("brush", { radius: 6, feather: 0 }, [{ x: 40, y: 30 }]);
	mod.inpaintPaintStroke(ctx, stroke, { width: W, height: H });
	const painted = mod.inpaintExportMaskOf(master, { width: W, height: H });
	const decoded = decodeMaskPayload(painted.dataUrl);
	ok(painted.ink === true, "一笔之后判得出笔迹");
	ok(decoded && decoded.w === W && decoded.h === H, `导出 PNG 是【逐原图像素】${W}×${H}（蒙版尺寸必须等于原图，recon §3.3：尺寸不一致不静默缩放）⇒ 实得 ${JSON.stringify(decoded)}`);
	ok(decoded.white > 0, `白像素=要重绘的像素，数得出来：white=${decoded && decoded.white}`);
	ok(decoded.translucent === 0, "导出那份没有半透明像素（alpha 只有 0 / 255）");
	const eraser = mod.inpaintStrokeOf("eraser", { radius: 60, feather: 0 }, [{ x: 40, y: 30 }]);
	mod.inpaintPaintStroke(ctx, eraser, { width: W, height: H });
	const wiped = mod.inpaintExportMaskOf(master, { width: W, height: H });
	eq(wiped.ink, false, "橡皮擦（destination-out）把笔迹清干净 ⇒ 编辑区里擦掉就是真的擦掉，不是叠一层白");
	/* 羽化：ctx.shadowBlur 被设成羽化值（画布桩记录到），且不改黑白口径 */
	const feathered = mod.inpaintStrokeOf("brush", { radius: 8, feather: 12 }, [{ x: 120, y: 60 }]);
	mod.inpaintPaintStroke(ctx, feathered, { width: W, height: H });
	ok(ctx.__log.some((entry) => entry.shadowBlur === 12), "羽化>0 ⇒ 落笔时 ctx.shadowBlur 被设成那个值（不是只在滑条上好看）");
	const afterFeather = mod.inpaintExportMaskOf(master, { width: W, height: H });
	ok(afterFeather.ink === true && decodeMaskPayload(afterFeather.dataUrl).translucent === 0, "羽化也只影响覆盖形状，提交仍是黑白");
	/* 两份不透明度都不参与提交：笔的组成里没有它们 */
	eq(Object.keys(mod.inpaintStrokeOf("brush", { radius: 4, feather: 2, maskOpacity: 30, previewOpacity: 90 }, [{ x: 1, y: 1 }])).sort().join(","), "feather,points,radius,tool", "一笔只存 工具/半径/羽化/点列 ⇒ 调不透明度不改蒙版（纯显示口径，recon §3.3）");
}

/* ---------- §3 载荷契约：board / mask / run 三条路 ---------- */
section("3. 载荷契约（mask 必填、run 体不带蒙版字节、image2..8 随这条调用透传、不吃条目 mp）");
const onlyStrictFalse = (value) => JSON.stringify(value) === JSON.stringify({ strict: false });
{
	const { mod } = instantiate();
	const query = mod.inpaintBoardQueryOf({ sessionId: "s 1", cwd: "C:/w", workflow: "flux-edit", image: "C:/in/a.png", mask: "C:/m/a.png" });
	match(query, /workflow=flux-edit/, "board 带条目名");
	match(query, /image=C%3A%2Fin%2Fa\.png/, "board 带原图（绝对路径或已上传文件名都吃）");
	match(query, /mask=C%3A%2Fm%2Fa\.png/, "board 带盘上蒙版路径（编辑器的「这张图已有蒙版」）");
	match(query, /sessionId=s\+1&cwd=C%3A%2Fw/, "board 带会话与工作目录（服务端据此认条目和原图）");
	const bare = mod.inpaintBoardQueryOf({ sessionId: "", cwd: "", workflow: "", image: "C:/in/a.png", mask: "" });
	ok(!/workflow=/.test(bare) && !/mask=/.test(bare) && !/cwd=/.test(bare), "空值不塞进 query（服务端把空串当缺省会报错，不该由我们制造）");
	const maskQuery = mod.inpaintMaskQueryOf({ sessionId: "s1", workflow: "flux-edit", image: "C:/in/a.png" });
	ok(!/mask=/.test(maskQuery), "回捡蒙版的 query 里没有 mask 键（recon §3.4：GET /comfyui/inpaint/mask 只按 条目+原图 定位）");
	match(maskQuery, /workflow=flux-edit/, "回捡也要条目名（落盘粒度 = 条目 × 原图）");
	const saveBody = mod.inpaintMaskSaveBodyOf({ sessionId: "s1", workflow: "flux-edit", image: "C:/in/a.png" }, "data:image/png;base64,AAAA");
	deepEq(Object.keys(saveBody).sort(), ["image", "overwrite", "pngBase64", "sessionId", "workflow"], "POST /comfyui/inpaint/mask 的体键（recon §3.4：没有 cwd）");
	eq(saveBody.pngBase64, "AAAA", "pngBase64 已剥掉 data: 前缀（服务端按 base64 解 PNG）");
	eq(saveBody.overwrite, true, "显式 overwrite=true（编辑器里改就是改，不靠服务端撞冲突再回来）");
	const draft = { maskPath: "C:/m/a.png", prompt: "把天空改成黄昏", negative: "", seed: 7, count: 2, mp: undefined, width: undefined, height: undefined, strict: true };
	const runBody = mod.inpaintRunBodyOf({ sessionId: "s1", cwd: "C:/w", workflow: "flux-edit", image: "C:/in/a.png" }, draft, { image2: "C:/ref/b.png", image3: "", image8: "C:/ref/c.png" }, "run12345678");
	deepEq(
		Object.keys(runBody).sort(),
		["cardRun", "count", "cwd", "image", "image2", "image8", "mask", "prompt", "seed", "sessionId", "strict", "workflow"],
		"run 体键 = recon §3.4 的 INPAINT_RUN_FIELDS ∪ 裁定 3 的 image2..8；空值与没给的键一律不出现（服务端对未知字段 400「未知字段：<name>」）",
	);
	objEq({ mask: runBody.mask, image: runBody.image, workflow: runBody.workflow, image2: runBody.image2, image8: runBody.image8, seed: runBody.seed, count: runBody.count, strict: runBody.strict, cardRun: runBody.cardRun }, { mask: "C:/m/a.png", image: "C:/in/a.png", workflow: "flux-edit", image2: "C:/ref/b.png", image8: "C:/ref/c.png", seed: 7, count: 2, strict: true, cardRun: "run12345678" }, "run 体的值就是那次调用给的（客户端不改写、不补默认）");
	eq(runBody.mask, "C:/m/a.png", "run 里的 mask 是【落盘路径】不是 pngBase64 ⇒ run 体上限 32 KiB（蒙版绝不进体）");
	ok(runBody.pngBase64 === undefined && !JSON.stringify(runBody).includes("base64"), "run 体里没有任何蒙版字节");
	eq(runBody.image3, undefined, "那次调用没给的参考槽不出现（image3 传空串会被服务端当无效文件名）");
	ok(runBody.mp === undefined && runBody.width === undefined && runBody.height === undefined, "用户/模型没给尺寸与百万像素 ⇒ 不带（inpaint v1 不吃条目百万像素，客户端也不替用户测算）");
	ok(runBody.image2 === "C:/ref/b.png" && runBody.image8 === "C:/ref/c.png", "裁定 3：主图配蒙版，image2..image8 参考槽随这条调用原样透传");
	ok(onlyStrictFalse(mod.inpaintRunOptionalDraftOf({})), "那次调用什么都没给 ⇒ 可选段只剩口径默认的 strict=false（不自作主张加 seed/count/mp）");
	const optional = mod.inpaintRunOptionalDraftOf({ seed: "11", count: 3, negative: "糊", mp: 1.5, width: 1024, height: 512, strict: true });
	objEq(optional, { seed: 11, count: 3, mp: 1.5, width: 1024, height: 512, strict: true }, "给了就带上并夹紧类型（字符串 seed 也能读成数）；negative/prompt 不归这份可选段管，走 draft 自己那份");
	objEq(mod.inpaintRefSlotsOf({ image: "C:/in/a.png", image2: "C:/ref/b.png", image9: "C:/nope.png", image3: 5 }), { image2: "C:/ref/b.png" }, "参考槽只收 2..8 的非空字符串，主图不进 refs（它配的是蒙版）");
	deepEq(mod.inpaintRefSlotKeysOf({ image3: "x", image2: "y" }), [2, 3], "参考槽按序号排（回执里说清是哪几槽）");
	match(mod.inpaintCardRunOf("call/9", 2, 1700000000001), mod.INPAINT_CARD_RUN_PATTERN, "cardRun 过白名单形状");
	ok(mod.inpaintCardRunOf("a", 1, 2).length >= 8, "太短的 cardRun 会被补足（服务端按长度形状拒绝过）");
}

/* ---------- §4 A2 折叠：只有 preview 那一次才在对话里长出编辑器 ---------- */
section("4. 回合折叠：preview 才长卡、callId 去重、失败剔除、锚点落在第一条 call");
{
	const { mod } = instantiate();
	const callEvent = (seq, callId, args) => ({ type: "tool/call", seq, data: { turn: 7, name: mod.INPAINT_FORM_TOOL_NAME, callId, arguments: JSON.stringify(args) } });
	let state = mod.inpaintFormFold(mod.inpaintFormInit(), { type: "turn/start", seq: 1, data: { turn: 7 } });
	eq(state.turn, 7, "turn/start 就把回合认领下来（tool/call 是 step 级事件，不先认领 ⇒ location 不是 turn ⇒ 节点根本不 materialize）");
	eq(state.calls.length, 0, "turn/start 本身不产生编辑器");
	state = mod.inpaintFormFold(state, callEvent(12, "c1", { image: "a.png", mask: "m.png" }));
	eq(state.calls.length, 0, "preview 缺省的那次 comfy_inpaint 不长编辑器（走通用结果视图 + 画廊格）");
	eq(state.anchorSeq, null, "没长编辑器就不该有锚点");
	state = mod.inpaintFormFold(state, callEvent(13, "c2", { image: "a.png", mask: "m.png", preview: true }));
	eq(state.calls.length, 1, "preview:true 的那一次长出一张编辑器");
	eq(state.anchorSeq, 13, "锚点 = 第一条 comfy_inpaint 的 tool/call seq（用 turn/start 的 seq 会把编辑器顶到会话顶端）");
	state = mod.inpaintFormFold(state, callEvent(15, "c2", { preview: true }));
	eq(state.calls.length, 1, "同 callId 的重复 tool/call 不再建第二张卡");
	state = mod.inpaintFormFold(state, callEvent(16, "c3", { preview: "true" }));
	eq(state.calls.length, 2, "一个回合里调两次 ⇒ 两张独立编辑器（各自画蒙版、各自提交）");
	/* 布尔词表口径（T8/C1 找回的断言）：preview 的值只认内核那两张词表，表外一律 false。
	   「preview」这个词本身、以及任何未知拼写，都不能把一次直跑当成待填的表。 */
	state = mod.inpaintFormFold(state, callEvent(17, "c4", { preview: "preview" }));
	eq(state.calls.length, 2, "preview 的值写成「preview」这个词 ⇒ 不长卡（词表里没这一项，表外一律按 false）");
	state = mod.inpaintFormFold(state, callEvent(18, "c5", { preview: "maybe" }));
	eq(state.calls.length, 2, "preview 写成未知词「maybe」⇒ 同样不长卡（插件不替你猜布尔）");
	const trueWords = ["true", "1", "yes", "on", "TRUE", "  yes "];
	const falseWords = ["false", "0", "no", "off", "preview", "maybe", "y", "", "  "];
	eq(mod.INPAINT_FORM_FLAG_TRUE_WORDS.join(","), [...OUTPAINT_FLAG_TRUE_WORDS].join(","), "客户端真值词表 = 内核 OUTPAINT_FLAG_TRUE_WORDS（对账跑出来的，不是注释里说的）");
	eq(mod.INPAINT_FORM_FLAG_FALSE_WORDS.join(","), [...OUTPAINT_FLAG_FALSE_WORDS].join(","), "客户端假值词表 = 内核 OUTPAINT_FLAG_FALSE_WORDS（T8/C1：说「逐字一致」就得让机器量一遍）");
	eq(trueWords.every((word) => mod.inpaintFlagOf(word) === true), true, "真值词表逐字 = true/1/yes/on（trim + 大小写不敏感，与内核 lib/outpaint.js:94 同源）");
	eq(falseWords.every((word) => mod.inpaintFlagOf(word) === false), true, "假值/表外词表一律 false（内核 :95 的 false 表 + :135 那句「没有替你猜」）");
	eq(mod.inpaintFlagOf(true), true, "布尔 true 原样");
	eq(mod.inpaintFlagOf(false), false, "布尔 false 原样");
	eq(mod.inpaintFlagOf(null), false, "null ⇒ false");
	eq(mod.inpaintFlagOf(undefined), false, "缺省 ⇒ false（直跑那次就是这个）");
	eq(mod.inpaintFlagOf(1), true, "数字走 String 归一：1 ⇒ \"1\" ⇒ true（与内核 outpaintFlag:126 同一把尺子，卡片与服务端对 strict 的判断才不会分叉）");
	eq(mod.inpaintFlagOf(2), false, "但 2 ⇒ \"2\" ⇒ 表外 ⇒ false —— 不是「非零即真」");
	eq(mod.inpaintFormPreviewCallOf('{"preview":"maybe"}'), false, "argsRaw 能 parse 时：未知词同样不算预览");
	eq(mod.inpaintFormPreviewCallOf('{"preview":true, "image":"a'), true, "argsRaw 被截断（parse 不动）时退正则，仍认出 preview:true 那次");
	state = mod.inpaintFormFold(state, { type: "tool/result", seq: 17, data: { turn: 7, callId: "c2", error: "条目不存在：flux-editt" } });
	const value = mod.inpaintFormNodeValue(state);
	eq(value && value.calls.length, 1, "失败的那次从编辑器 list 里剔掉（结果视图已经说清它失败了）");
	eq(value && value.calls[0].callId, "c3", "留下的是没失败的那一次");
	const allFailed = mod.inpaintFormFold(mod.inpaintFormFold(mod.inpaintFormInit(), { type: "turn/start", seq: 1, data: { turn: 9 } }), callEvent(4, "z1", { preview: true }));
	eq(mod.inpaintFormNodeValue(mod.inpaintFormFold(allFailed, { type: "tool/result", seq: 5, data: { turn: 9, callId: "z1", error: "蒙版必填" } })), null, "整回合只剩失败的那次 ⇒ 节点值为 null（不留一张画了也提交不出去的编辑器）");
	const definition = mod.comfyInpaintFormDefinition();
	eq(definition.kind, mod.INPAINT_FORM_NODE_KIND, "定义 kind");
	eq(definition.match({ type: "tool/call", data: { turn: 3, name: "comfy_outpaint", callId: "x", arguments: "{}" } }), null, "别的工具不认领（各长各的卡）");
	eq(definition.match({ type: "assistant/live-chunk", data: { turn: 3, chunk: { type: "tool-call-delta", name: "comfy_inpaint" } } }), null, "流式增量不在这里认领（本卡只等真 tool/call）");
	deepEq(definition.match({ type: "turn/start", data: { turn: 3 } }), { id: "3", role: "start" }, "turn/start 认领整回合");
	eq(definition.match({ type: "turn/start", data: {} }), null, "读不出回合号就不认领（免得建出一个没有锚点的空节点）");
	const context = { key: "k1", id: "i1", start: { location: { kind: "turn", turn: { turn: 7, data: new Map() } } } };
	const hidden = definition.buildViewNode(context);
	eq(hidden, null, "还没 materialize 过、store 里又没有 ⇒ 不产出节点（不给会话凭空加一块空卡）");
	const store = context.start.location.turn.data;
	store.set(mod.INPAINT_FORM_NODE_KIND, { turn: 7, anchorSeq: 13, calls: [{ callId: "c2", argsRaw: "{}" }] });
	const visible = definition.buildViewNode(context);
	eq(visible && visible.visibility, "visible", "store 里有值 ⇒ 可见节点");
	eq(visible && visible.anchorSeq, 13 + mod.INPAINT_FORM_ANCHOR_OFFSET, "锚点 = call 的 seq + 偏移（挂在触发它的那条工具调用后面）");
	eq(visible && visible.groupTree, "turn", "按回合分组");
	const locationData = definition.buildLocationData({ state: { turn: 7, anchorSeq: 13, calls: [{ callId: "c2", argsRaw: "{}" }] } }, "turn");
	eq(locationData && locationData.key, mod.INPAINT_FORM_NODE_KIND, "scope=turn 才发布数据");
	eq(definition.buildLocationData({ state: { turn: 7, anchorSeq: 13, calls: [] } }, "step"), null, "scope 不是 turn ⇒ 不发布");
	ok(context.start.location.turn.data.get(mod.INPAINT_FORM_NODE_KIND), "发布把值写进回合 store（buildViewNode 只从那里读）");
	/* 同一个 context：先有值 ⇒ visible（并 materialize）；把值撤掉再构建 ⇒ hidden 占位。
	   0.9.2 ② 的老毛病就是节点凭空消失，把后面的对话顶得来回跳。 */
	const context2 = { key: "k2", id: "i2", start: { location: { kind: "turn", turn: { turn: 8, data: new Map() } } } };
	context2.start.location.turn.data.set(mod.INPAINT_FORM_NODE_KIND, { turn: 8, anchorSeq: 4, calls: [{ callId: "z1", argsRaw: "{}" }] });
	const firstBuild = definition.buildViewNode(context2);
	eq(firstBuild && firstBuild.visibility, "visible", "先正常发布一次（这一步把 context 记成已 materialize）");
	context2.start.location.turn.data.delete(mod.INPAINT_FORM_NODE_KIND);
	const faded = definition.buildViewNode(context2);
	eq(faded && faded.visibility, "hidden", "曾经 materialize、现在没值 ⇒ 产出 hidden 节点（不能凭空消失，得让位）");
	eq(faded && faded.data, null, "hidden 节点不带数据");
	eq(faded && faded.anchorSeq, mod.INPAINT_FORM_ANCHOR_OFFSET, "hidden 节点只带偏移，不占住原锚点");
}

/* ---------- §5 真的挂一张编辑器 ---------- */
section("5. 编辑器挂载：控件顺序 / 默认值 / 画笔橡皮清空 / 撤销重做 / 平移缩放重置 / 颜色 / 提交 / 恢复 / 无引导文字");
const SOURCE_W = 200;
const SOURCE_H = 100;
const grayPixels = (w, h) => {
	const data = new Uint8ClampedArray(w * h * 4);
	for (let i = 0; i < data.length; i += 4) {
		data[i] = 120;
		data[i + 1] = 130;
		data[i + 2] = 140;
		data[i + 3] = 255;
	}
	return { width: w, height: h, data };
};
const boardPayload = (over) => ({
	preview: true,
	workflow: "flux-edit",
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
	const storage = opts.storage ?? makeStorage();
	const board = opts.board === undefined ? boardPayload({}) : opts.board;
	const inst = instantiate({
		storage,
		images: { "http://x/src.png": grayPixels(SOURCE_W, SOURCE_H) },
		get: (url) => {
			if (url.startsWith("/comfyui/inpaint/board")) return { status: 200, body: board };
			if (url.startsWith("/comfyui/inpaint/mask")) return { status: 200, body: opts.maskGet === undefined ? { mask: null } : opts.maskGet };
			return { status: 200, body: {} };
		},
		post: opts.post,
	}, opts.region ?? REGION_SRC);
	const args = { workflow: "flux-edit", image: "C:/in/a.png", prompt: "把天空改成黄昏", preview: true, ...(opts.args ?? {}) };
	const block = { kind: "tool-result", call: { name: inst.mod.INPAINT_FORM_TOOL_NAME, id: "call-1", argsRaw: JSON.stringify(args) }, content: [] };
	const root = h(opts.safe === true ? inst.mod.ComfyInpaintFormCardSafe : inst.mod.ComfyInpaintFormCard, { callId: "call-1", phase: "result", block, sessionId: "s1", cwd: "C:/w" });
	let tree = inst.harness.pass(root);
	for (let round = 0; round < 4; round += 1) {
		await tick();
		tree = inst.harness.pass(root);
	}
	const repaint = async () => {
		await tick();
		return inst.harness.pass(root);
	};
	return { inst, mod: inst.mod, harness: inst.harness, storage, tree, repaint, pass: () => inst.harness.pass(root), root };
};
const findNode = (tree, attr) => withAttr(tree, attr)[0];
const fire = (node, handler, event) => {
	const fn = node && node.props ? node.props[handler] : undefined;
	ok(typeof fn === "function", `控件上有 ${handler}（不是禁用的死壳）`);
	if (typeof fn === "function") fn(event);
};
/* 0.9.10 需求⑤（R5）：滚轮不再走 React 合成属性，而是元素上的原生非 passive 监听 ⇒ 夹具按【监听】派发。
   真浏览器里合成 wheel 挂在文档根上、而且是 passive 的，preventDefault() 在那里无效 —— 那正是这条需求要修的洞，
   所以这里刻意【不】再用 fire(node, "onWheel")：那条路一断（改回合成属性）这些断言当场就红（负控）。
   「恰好一条」同时钉住 cleanup：effect 每轮先 remove 再 add，卸载走的就是这条 cleanup，漏摘就会涨到 N 条。 */
const elOfNode = (node) => (node && node.props && node.props.ref ? node.props.ref.current : null);
const wheelFire = (node, init) => {
	const el = elOfNode(node);
	const attached = el && el.__attached ? el.__attached("wheel") : [];
	ok(attached.length === 1, `视口元素上挂着【恰好一条】原生 wheel 监听（先摘再挂 / 卸载即摘；实得 ${attached.length} 条）`);
	const entry = attached[attached.length - 1];
	ok(entry && entry.options && entry.options.passive === false, "0.9.10 需求⑤：注册时带 { passive: false }（passive 里 preventDefault 无效）");
	const event = { clientX: 0, clientY: 0, __pd: 0, __sp: 0, preventDefault() { this.__pd += 1; }, stopPropagation() { this.__sp += 1; }, ...init };
	if (entry) entry.handler(event);
	ok(event.__pd === 1, "0.9.10 需求⑤：处理器调了 preventDefault ⇒ 画布里的滚轮不滚会话");
	ok(event.__sp === 1, "0.9.10 需求⑤：处理器调了 stopPropagation ⇒ 不往宿主冒泡（不与外层滚动叠加）");
	ok(node && node.props && node.props.onWheel === undefined, "0.9.10 需求⑤：视口上不再挂 React 合成 wheel 属性（单一来源，不会双缩放）");
	return event;
};
const pointerEvent = (x, y, extra = {}) => ({ clientX: x, clientY: y, pointerId: 1, button: 0, buttons: 1, isPrimary: true, preventDefault: () => {}, stopPropagation: () => {}, ...extra });
{
	const card = await mountEditor();
	const tree = card.tree;
	styleOk(tree, "编辑器整棵树");
	ok(withAttr(tree, "data-inpaint-row").length >= 6, `三行控件 + 降噪行 + 提交行 + 精准描述补充行都在（实得 ${withAttr(tree, "data-inpaint-row").map((n) => attrOf(n, "data-inpaint-row")).join("/")}）`);
	deepEq(
		withAttr(tree, "data-inpaint-row").map((node) => attrOf(node, "data-inpaint-row")),
		/* 1.0.3 T6a（t3 需求①）：尾部多一行 "precision" —— 「精准描述补充」那一行【刻意排在提交行之后】
		   （client/index.js:23745-23769，注释写明「紧挨在『精确描述』按钮所在那一行下面」）。
		   0.9.11 复测⑦ 那条用户规格一点没动：降噪滑杆仍在「提交修改」【上方】⇒ denoise 排在 submit 之前照旧。
		   新增的是提行之后的第 6 行，不是插进原来那五行中间。 */
		["tools", "brush", "color", "denoise", "submit", "precision"],
		"行序 = 图案切换行 → 画笔参数行 → 颜色行 → 降噪行 → 提交行 →（1.0.3 需求①）精准描述补充行；降噪滑杆仍在「提交修改」上方（0.9.11 复测⑦ 规格未动），precision 只接在 submit 之后",
	);
	ok(withAttr(tree, "data-inpaint-viewport").length === 1 && withAttr(tree, "data-inpaint-canvas").length === 1, "下方一枚网格画布视口（拖拽/缩放发生在里面）");
	/* 0.9.10 需求⑥（R6）：画布【上方】那一行提示 —— 文案按用户原文，全卡片只印一次，DOM 序排在视口之前。 */
	const hintNodes = withAttr(tree, "data-inpaint-hint");
	eq(hintNodes.length, 1, "0.9.10 需求⑥：提示节点有且只有一枚");
	eq(textOf(hintNodes[0]).join("").trim(), "按住鼠标右键拖拽画布", "0.9.10 需求⑥：提示文案就是用户点名的那句原文（一字不改）");
	eq(
		flatten(tree).findIndex((node) => node.props && node.props["data-inpaint-hint"]) < flatten(tree).findIndex((node) => node.props && node.props["data-inpaint-viewport"]),
		true,
		"0.9.10 需求⑥：提示排在视口上方（DOM 序在视口之前）",
	);
	eq(textOf(findNode(tree, "data-inpaint-viewport")).some((t) => String(t).includes("拖拽")), false, "0.9.10 需求⑥：那句提示不在视口内部（0.9.6「视口不印说明文字」的口径没破）");
	ok(
		flatten(tree).findIndex((node) => node.props && node.props["data-inpaint-viewport"]) < flatten(tree).findIndex((node) => node.props && node.props["data-inpaint-submit"]),
		"画布在提交按钮之前（用户规格：控件在上、画布在中、提交在底）",
	);
	/* 第一行：画笔 / 橡皮擦 图案滑块 + 清空蒙版 */
	const switchNode = findNode(tree, "data-inpaint-tool-switch");
	eq(attrOf(switchNode, "data-inpaint-tool-switch"), "brush", "默认工具 = 画笔");
	eq(attrOf(switchNode, "role"), "radiogroup", "画笔/橡皮擦是一组互斥单选（滑块只是它的视觉）");
	const toolButtons = withAttr(tree, "data-inpaint-tool");
	deepEq(toolButtons.map((node) => attrOf(node, "data-inpaint-tool")), ["brush", "eraser"], "两个图案按钮：画笔 / 橡皮擦");
	ok(toolButtons.every((node) => attrOf(node, "role") === "radio"), "两枚都是 radio（aria-checked 说清当前是哪把）");
	eq(attrOf(toolButtons[0], "aria-checked"), true, "默认 aria-checked 落在画笔");
	ok(withAttr(tree, "data-inpaint-clear").length === 1, "第一行有「清空蒙版」按钮");
	/* 第二行：半径 / 羽化 / 蒙版不透明度 */
	const row2 = withAttr(tree, "data-inpaint-slider").slice(0, 3).map((node) => attrOf(node, "data-inpaint-slider"));
	deepEq(row2, ["radius", "feather", "maskOpacity"], "第二行三个滑条的顺序 = 画笔半径、画笔边缘羽化、蒙版不透明度（用户原文）");
	const sliders = Object.fromEntries(withAttr(tree, "data-inpaint-slider").map((node) => [attrOf(node, "data-inpaint-slider"), node]));
	const sliderValue = (key) => String(attrOf(sliders[key], "value"));
	eq(sliderValue("radius"), "24", "画笔半径默认 24（按原图像素）");
	eq(sliderValue("feather"), "0", "画笔边缘羽化默认 0（用户原文）");
	eq(sliderValue("maskOpacity"), "100", "蒙版不透明度默认 100%（用户原文）");
	eq(sliderValue("previewOpacity"), "80", "预览蒙版最大不透明度默认 80%（用户原文）");
	eq(String(attrOf(sliders.feather, "min")), "0", "羽化滑条从 0 起（默认就在端点上，不是被夹上去的）");
	eq(String(attrOf(sliders.maskOpacity, "max")), "100", "蒙版不透明度上界 100%");
	ok(Object.values(sliders).every((node) => attrOf(node, "type") === "range"), "四枚都是 range 滑条（用户说的是滑条）");
	/* 第三行：四色圆钮 + 预览最大不透明度 */
	const colorButtons = withAttr(tree, "data-inpaint-color");
	deepEq(colorButtons.map((node) => attrOf(node, "data-inpaint-color")), ["red", "green", "blue", "yellow"], "第三行四色 = 红/绿/蓝/黄（用户原文）");
	eq(attrOf(colorButtons[0], "aria-checked"), true, "默认红色（用户原文）");
	ok(colorButtons.every((node) => (node.props.style || {}).borderRadius !== undefined), "四枚是圆形按钮（borderRadius 在）");
	/* mask 必填的拦截【不靠 disabled 骗人】：board 读到了按钮就是活的，空蒙版是在点击之后挡下的（见下面 a 步）。 */
	eq(attrOf(withAttr(tree, "data-inpaint-submit")[0], "disabled"), false, "原图信息读到了 ⇒ 提交按钮不是死壳");
	/* 编辑器不得有任何文字引导说明：可见文字只有两枚按钮名和数值读数 */
	const texts = textOf(tree).map((t) => t.trim()).filter((t) => t !== "");
	/* 0.9.7 ⑩ 把这条口径改了：行2/行3 各加【控件名】（画笔半径/羽化/蒙版不透明度/预览蒙版不透明度）。
	   控件名不是「引导句」——它给滑条起名字，正是用户点名要的东西；⑪ 反而把编辑表下面那三句技术说明删了。
	   所以白名单只把这些控件名放进去，别的一句话都不放过（引导/解释句仍然是违规）。 */
	/* 0.9.7 ⑥⑫ 又添了两类【读数】而不是句子：蒙版格的 caption「蒙版 W×H」、⑫ 的标签「已提交提示词」
	   和它空态的那句短标（状态标，不是引导长句）。⑫ 回显的是用户自己那句 prompt，内容由夹具决定 ⇒
	   单独把那个节点的内容排除在外，不混进「有没有多余文字」的判定。引导/解释句仍然是违规。
	   0.9.7 反馈轮 ②：白名单里的「取不到蒙版」删掉了 —— 蒙版格取不到现在【一个字都不打】（只留虚线占位
	   和属性标记）。谁把那句红字写回来，这条白名单当场就把它当 stray 报出来（负控，不是顺手清仓）。
	   产物格的「取不到这张」仍在名单里：那是用户要点开看的图，不报反而会让人对着空格子猜。 */
	/* 0.9.10 需求⑥（R6）：白名单里多进的不是「插件自己编的引导句」，而是【用户点名要的那一行】原文
	   （按住鼠标右键拖拽画布，只印一次、只印这一行）。名单仍然是逐条写死的：
	   滚轮/缩放这类解释句、任何别的说明长句照样落进 stray，这条不是给引导句开的后门。 */
	/* 0.9.10 需求③④（R4）：名单里多这一枚不是给引导句开口子 ——「精确描述」和「清空蒙版」「提交修改」
	   一样是【按钮名】（无障碍兜底），卡片上仍然一句引导文字都不许有。
	   0.9.11 R1（裁定 D1）改的正是这一行里的两枚：
	   · 标签「已提交提示词」→「本轮提交用的提示词」——前者读起来像「已经提交过了」，正是用户看不出
	     「精确描述」改动了什么的其中一环；换了名字，名单跟着换，不是新增引导文字。
	   · 「已改写」是一枚【状态标】（和「已撤销X/Y步」同类），只在改写成功后出现，不是解释句。
	   划掉的那句原句是【用户自己那句 prompt】的回显，跟 data-inpaint-prompt-text 一样排除在判定之外。 */
	/* 0.9.11 复测⑦（backlog:51-52）：新那一行进的同样是【控件名 + 状态读数】，不是一句引导：
	   · 「降噪」= 那一行的控件名（和「画笔半径」「羽化」同类，0.9.7 ⑩ 那一条口径）；
	   · 「未绑定」/「未预填」= 状态读数（和「已撤销X/Y步」「已改写」同类）；
	   · 「这条条目没接降噪」/「服务端没交降噪信息」= 未绑那一态的【短状态标】，说得出为什么滑杆是灰的，
	     完整解释（怎么办：面板重绑/重存那条条目）只在 title 里 —— 与 0.9.11 提示词那行
	     「（没有：提交会被挡下，插件不替你填）」是同一类写法，不是新开的引导长句；
	   · 「复位」= 那枚按钮的【按钮名】（和「清空蒙版」「精确描述」同类）。1.0.1 需求③（R3）把它的
	     可见文案从「不调」改成「复位」（行为一字未改：按下去这一发仍然不带 denoise 键，锚点
	     data-inpaint-denoise-reset 也没动）——名单跟着改名，不是新增引导文字。旧的「不调」因此
	     从名单里删掉：这一套的反证不用裸 `不调` grep（client/index.js 里「不调用」「不调整」同形串会
	     误伤），要证复位语义请看本文件下面那三枚按锚点 data-inpaint-denoise-reset 的钉。
	   引导/解释句仍然一律落进 stray：这条名单不是给长句开的后门。 */
	/* 1.0.1 需求①（R1，蒙版捡回 debug 降噪）：名单里再补一枚「细节」——它同样是一枚【按钮名】，
	   只在服务端真交了明细注记时才出现（点一下才展开那几行排查细节，默认不渲染），常驻的阻断句一行没挪。
	   本套现有的载荷没有一份会交明细 ⇒ 这一枚此刻是【空转的预 admit】：没有断言靠它变绿，也不是给哪句
	   长句开口子。「细节」的锚点与语义由 tests/verify-1.0.1-client.mjs 钉死（:192 钉可见文案恰好是
	   「细节」两个字，锚点 data-inpaint-note-detail-row / -toggle / -detail）。 */
	/* 1.0.2 需求③ (a)：名单里再补一枚【取图失败状态】「原图在这张卡里取不回来」——它跟「取不到这张」是同一类：
	   一句话说清有一张图没取到，不是解释怎么办的引导长句。真正的原因（board 那句 source.urlReasonText）、
	   试过哪两条取法、该怎么办，全进可展开的「细节」那层（默认不渲染 ⇒ 不进可见文字判定）。
	   长句写回常驻行的话，这条名单当场把它当 stray 报出来。 */
	/* 1.0.3 T6a（t3 需求①）：名单再补一枚【控件名】「精准描述补充」——它是那一行 <label> 里的名字
	   （client/index.js:23754，同一枚也作 aria-label :23762），与「画笔半径」「羽化」「降噪」同一类控件名，
	   不是引导长句。那一行的 placeholder（:23760）与 title（:23761）是【输入框自己的属性】，
	   不落在 textOf 的可见文字判定里 ⇒ 不需要、也没有为它们开口子；需求点名的这两句原文一个字没改，
	   由 tests/verify-1.0.3-client-precision.mjs 按锚点 data-inpaint-precision 钉死。 */
	const allowed = new Set(["清空蒙版", "提交修改", "精确描述", "画笔半径", "羽化", "蒙版不透明度", "预览蒙版不透明度", "本轮提交用的提示词", "已改写", "（没有：提交会被挡下，插件不替你填）", "取不到这张", "原图在这张卡里取不回来", "按住鼠标右键拖拽画布", "降噪", "未绑定", "未预填", "这条条目没接降噪", "服务端没交降噪信息", "复位", "细节", "精准描述补充"]);
	const promptEchoTexts = ["data-inpaint-prompt-text", "data-inpaint-prompt-before"]
		.map((attr) =>
			withAttr(tree, attr)
				.map((node) =>
					textOf(node)
						.map((t) => t.trim())
						.filter((t) => t !== ""),
				)
				.flat(),
		)
		.flat();
	/* 0.9.7 反馈轮 ④：撤销进度也是一枚【读数】而不是句子，格式钉死成「已撤销X/Y步」。
	   锚定的正则 = 只有这一种写法算合规：任何「已撤销一步（还能再撤 N 步；重做走 Ctrl+Y）」式的长句
	   仍然会落进 stray，这条白名单不是给长句开的后门。 */
	/* 「按 0.3」是 0.9.11 ⑦ 的默认读数（告诉你这一发不发键时插件按哪一份跑），同样是一枚读数而不是句子：
	   只认这一种写法，任何「默认降噪为 0.3，你可以调整」式长句照样落进 stray。 */
	const readoutish = (t) => /^[\d\s.%+/-]+$/.test(t) || /^蒙版( \d+×\d+)?$/.test(t) || /^已撤销\d+\/\d+步$/.test(t) || /^按 [\d.]+$/.test(t);
	const stray = texts.filter((t) => !allowed.has(t) && !readoutish(t) && !promptEchoTexts.includes(t));
	ok(stray.length === 0, `编辑器里没有一句引导文字（可见文字只有按钮名、控件名、蒙版/提示词读数与用户自己那句 prompt）${stray.length ? ` ⇒ 多出：${JSON.stringify(stray)}` : ""}`);
	/* 0.9.7 ⑩：四个控件名挂在 data-inpaint-label 上（不是裸文本），顺序 = 行2 三个 + 行3 一个；
	   滑条自己的 title / aria-label 仍然在（下面 :1020 那条四枚滑条的钉没动）。 */
	const labelNodes = withAttr(tree, "data-inpaint-label");
	deepEq(labelNodes.map((node) => attrOf(node, "data-inpaint-label")), ["radius", "feather", "maskOpacity", "previewOpacity"], "0.9.7 ⑩：四个控件名标签按行序挂在 data-inpaint-label 上");
	deepEq(labelNodes.map((node) => String(textOf(node).join("").trim())), ["画笔半径", "羽化", "蒙版不透明度", "预览蒙版不透明度"], "0.9.7 ⑩：标签文字按用户原文（行2 三个、行3 一个）");
	ok(texts.includes("清空蒙版") && texts.includes("提交修改"), "「清空蒙版」「提交修改」两枚按钮有可读名字（无障碍兜底）");
	/* 0.9.10 需求③④（R4）验收①：新按钮排在蒙版编辑预览的提交修改按钮【旁边】—— 同一个 submit 行里、
	   紧邻在前（flatten 是前序遍历，同一行的两枚按钮因此是相邻的两个下标）。行序钉本身（上面那条
	   tools/brush/color/submit）没动 ⇒ 没有为此新加第四行控件。 */
	ok(texts.includes("精确描述"), "「精确描述」这枚按钮有可读名字（无障碍兜底）");
	ok(withAttr(tree, "data-inpaint-refine").length === 1, "整张卡只有一枚「精确描述」按钮（不复制成两枚入口）");
	{
		const refineFlat = flatten(tree);
		const refineIdx = refineFlat.findIndex((node) => node.props && node.props["data-inpaint-refine"]);
		const submitIdx = refineFlat.findIndex((node) => node.props && node.props["data-inpaint-submit"]);
		ok(refineIdx >= 0 && submitIdx >= 0 && refineIdx < submitIdx, `「精确描述」就在「提交修改」旁边（前序下标 ${refineIdx} → ${submitIdx}）`);
		/* 0.9.7 ⑥ 同一条纪律：这一枚也不是永远灰着的死壳 —— 读 props 而不是 attr（桩上 attr 会把布尔 stringify）。 */
		eq(findNode(tree, "data-inpaint-refine").props.disabled, false, "空蒙版状态下「精确描述」也不是死壳（当场说明原因，不做成永远禁用）");
	}
	/* ---- 交互：落点算在原图里（几何自己算，避免硬编坐标），提交结果用回执 + POST 载荷验，不看 disabled 脸色 ---- */
	const frame = { width: 400, height: 320 };
	const geom = card.mod.inpaintViewGeomOf({ zoom: 0, panX: 0, panY: 0 }, frame, { width: SOURCE_W, height: SOURCE_H });
	ok(geom.zoom > 0, `适配窗口的倍率算得出来（zoom=${geom.zoom}）`);
	const center = { x: geom.x + geom.width / 2, y: geom.y + geom.height / 2 };
	const viewportNode = () => findNode(card.pass(), "data-inpaint-viewport");
	const paint = (from, to) => {
		fire(viewportNode(), "onPointerDown", pointerEvent(from.x, from.y));
		if (to) fire(viewportNode(), "onPointerMove", pointerEvent(to.x, to.y));
		const tail = to || from;
		fire(viewportNode(), "onPointerUp", pointerEvent(tail.x, tail.y, { buttons: 0 }));
		return card.pass();
	};
	const clickSubmit = async () => {
		fire(findNode(card.pass(), "data-inpaint-submit"), "onClick", {});
		await tick(14);
		return card.pass();
	};
	const latestNote = (t) => {
		const notes = withAttr(t, "data-inpaint-note");
		return notes.length ? textOf(notes[notes.length - 1]).join("") : "";
	};
	// a. 蒙版空着就点提交 ⇒ 挡下（mask 必填），一发都不发
	let t = await clickSubmit();
	eq(card.inst.postCalls.length, 0, "空蒙版点提交：什么都没往服务端发（不发缺 mask 的 run）");
	ok(latestNote(t).includes("没有笔迹"), `空蒙版的回执说清了原因：「${latestNote(t)}」`);
	// b. 在原图上涂一笔 → 提交链路真的通（两发：先落盘蒙版，再提交工作流）
	paint(center, { x: center.x + 12, y: center.y + 6 });
	t = await clickSubmit();
	deepEq([card.inst.postCalls.length, card.inst.postCalls.map((p) => p.route).join(",")], [2, card.mod.INPAINT_FORM_MASK_ROUTE + "," + card.mod.INPAINT_FORM_RUN_ROUTE], "涂了一笔后提交：两发 POST（POST /comfyui/inpaint/mask 落盘 + POST /comfyui/inpaint/run 提交）");
	const maskPost = card.inst.postCalls[0];
	const runPost = card.inst.postCalls[1];
	eq(maskPost.route, card.mod.INPAINT_FORM_MASK_ROUTE, "第一发是蒙版落盘");
	eq(runPost.route, card.mod.INPAINT_FORM_RUN_ROUTE, "第二发是提交工作流");
	const maskPayload = decodeMaskPayload(maskPost.body.pngBase64);
	ok(maskPayload !== null, "蒙版载荷解得开（假 toDataURL 把尺寸与白像素数编进 base64）");
	eq(maskPayload && maskPayload.w, SOURCE_W, "蒙版宽度 = 原图像素宽（不缩放）");
	eq(maskPayload && maskPayload.h, SOURCE_H, "蒙版高度 = 原图像素高（不缩放）");
	ok(maskPayload && maskPayload.white > 0, `蒙版上有白（要重绘）像素：${maskPayload && maskPayload.white} 个`);
	eq(maskPayload && maskPayload.translucent, 0, "提交那份不带半透明（recon §3.3：二值化到 255，不带 alpha 语义）");
	eq(runPost.body.mask, "C:/dsh/masks/m.png", "run 体的 mask = 上一发落盘返回的路径（不是 base64、不是本地猜测）");
	ok(!/base64/.test(JSON.stringify(runPost.body)), "run 体里绝不带蒙版字节（体上限 32 KiB）");
	eq(runPost.body.image, "C:/in/a.png", "run 体把原图路径带上（插件上传原图与蒙版到对应工作流）");
	eq(runPost.body.workflow, "flux-edit", "run 体带上这条调用指的条目");
	eq(runPost.body.prompt, "把天空改成黄昏", "提示词按这条调用原样带上（客户端不改写）");
	match(runPost.body.cardRun, card.mod.INPAINT_CARD_RUN_PATTERN, "cardRun 幂等键形状对服务端胃口");
	ok(latestNote(t).includes("已提交"), `提交成功的回执：「${latestNote(t)}」`);
	ok(latestNote(t).includes(`${SOURCE_W}×${SOURCE_H}`), "回执里报了蒙版尺寸（用户能核对是不是逐像素）");
	// c. 拖空白 = 平移预览，不涂蒙版（用户规格）
	const beforePanPosts = card.inst.postCalls.length;
	const beforePanWhite = decodeMaskPayload(card.inst.postCalls[0].body.pngBase64).white;
	const outside = { x: geom.x - 30, y: center.y };
	paint(outside, { x: outside.x + 40, y: outside.y + 20 });
	t = await clickSubmit();
	/* 提交【不清空】笔迹（用户要的是改完还能接着改），所以这里不能拿「没多发」当判据；
	   真正的判据是：空白处那一下没往蒙版上多落一个像素。 */
	const panPosts = card.inst.postCalls.slice(beforePanPosts);
	eq(panPosts.length, 2, "空白处拖完再提交：仍然提交得出去（笔迹还在，提交不清空蒙版）");
	const afterPanPayload = panPosts.length ? decodeMaskPayload(panPosts[0].body.pngBase64) : null;
	eq(afterPanPayload && afterPanPayload.white, beforePanWhite, "在空白处拖 = 只平移预览，没往蒙版上多涂一个像素");
	// d. 缩放 / 重置 / 滚轮
	const viewButtons = withAttr(t, "data-inpaint-view");
	deepEq(viewButtons.map((node) => attrOf(node, "data-inpaint-view")), ["out", "in", "reset"], "视角三键 = 缩小 / 放大 / 重置（图标按钮，无文字）");
	const readout = () => attrOf(findNode(card.pass(), "data-inpaint-view-readout"), "data-inpaint-view-readout");
	const startZoom = readout();
	ok(/^\d+%$/.test(String(startZoom)), `视角读数是个百分比：${startZoom}`);
	fire(withAttr(card.pass(), "data-inpaint-view").find((node) => attrOf(node, "data-inpaint-view") === "in"), "onClick", {});
	const zoomed = readout();
	ok(zoomed !== startZoom, `放大后视角读数变了（${startZoom} → ${zoomed}）`);
	fire(withAttr(card.pass(), "data-inpaint-view").find((node) => attrOf(node, "data-inpaint-view") === "reset"), "onClick", {});
	eq(readout(), startZoom, "「重置视图」回到挂载时的适配视角");
	wheelFire(viewportNode(), { deltaY: -120, clientX: center.x, clientY: center.y });
	ok(readout() !== startZoom, "滚轮也缩放（只靠按钮太累）");
	fire(withAttr(card.pass(), "data-inpaint-view").find((node) => attrOf(node, "data-inpaint-view") === "reset"), "onClick", {});
	eq(readout(), startZoom, "滚轮缩放后还能重置");
	// e. 颜色切换：编辑区蒙版颜色跟着换（提交不受影响）
	fire(withAttr(card.pass(), "data-inpaint-color").find((node) => attrOf(node, "data-inpaint-color") === "green"), "onClick", {});
	t = card.pass();
	eq(attrOf(withAttr(t, "data-inpaint-color").find((node) => attrOf(node, "data-inpaint-color") === "green"), "aria-checked"), true, "绿钮选中（aria-checked 搬家）");
	await card.repaint();
	const tints = card.inst.harness.canvases.flatMap((canvas) => (canvas.__ctx ? canvas.__ctx.__log : []).filter((entry) => entry.op === "fillRect" && entry.gco === "source-in").map((entry) => entry.fill));
	ok(tints.some((fill) => String(fill).replace(/\s+/g, "") === "rgb(56,190,110)"), `染色层换成绿色 rgb(56,190,110)（实得 ${JSON.stringify([...new Set(tints)])}）`);
	// f. 橡皮擦：把那一笔擦干净 ⇒ 提交被挡下（擦除是真擦除，不是叠白）
	fire(withAttr(card.pass(), "data-inpaint-tool").find((node) => attrOf(node, "data-inpaint-tool") === "eraser"), "onClick", {});
	eq(attrOf(withAttr(card.pass(), "data-inpaint-tool").find((node) => attrOf(node, "data-inpaint-tool") === "eraser"), "aria-checked"), true, "切到橡皮擦（画笔那枚 aria-checked 让位）");
	paint(center, { x: center.x + 12, y: center.y + 6 });
	const eraserLogs = card.inst.harness.canvases.flatMap((canvas) => (canvas.__ctx ? canvas.__ctx.__log : []).filter((entry) => entry.gco === "destination-out"));
	ok(eraserLogs.length > 0, `橡皮擦那一笔走 destination-out（把覆盖度擦掉，不是在蒙版上涂白）：${eraserLogs.length} 次落笔`);
	const beforeErasePosts = card.inst.postCalls.length;
	t = await clickSubmit();
	eq(card.inst.postCalls.length, beforeErasePosts, "擦干净之后再点提交：没发东西（蒙版又空了）");
	ok(latestNote(t).includes("没有笔迹"), `擦干净后的回执：「${latestNote(t)}」`);
	// g. 撤销 / 重做（键盘一直在；0.9.7 ⑦ 起撤销另有一枚图案按钮，重做【不】摆按钮）
	fire(withAttr(card.pass(), "data-inpaint-tool").find((node) => attrOf(node, "data-inpaint-tool") === "brush"), "onClick", {});
	const beforeUndoPosts = card.inst.postCalls.length;
	paint(center, { x: center.x + 12, y: center.y + 6 });
	t = await clickSubmit();
	eq(card.inst.postCalls.length, beforeUndoPosts + 2, "切回画笔涂一笔 ⇒ 又能提交（橡皮擦留下的空蒙版不是画笔的状态）");
	t = card.pass();
	/* 0.9.7 ⑦ 用户点名要撤销按钮（在「清空蒙版」之前），队长裁定不加撤销以外的按钮 ⇒ 重做仍走 Ctrl+Y。
	   这条钉按新口径重写：有且只有一枚撤销、它的点击位子在清空之前、重做仍然没有按钮。
	   栈深、清空↔撤销边界、按钮误触绘制这些新行为钉在 tests/verify-0.9.7-inpaint-editor.mjs。 */
	const undoNodes = withAttr(t, "data-inpaint-undo");
	eq(undoNodes.length, 1, "0.9.7 ⑦：撤销按钮只有一枚（不攒第二枚）");
	eq(withAttr(t, "data-inpaint-redo").length, 0, "0.9.7 ⑦：重做没有按钮（用户只点名撤销；Ctrl+Y 那条钉在下面）");
	const flatNow = flatten(t);
	ok(
		flatNow.indexOf(undoNodes[0]) < flatNow.indexOf(findNode(t, "data-inpaint-clear")),
		"0.9.7 ⑦：撤销按钮排在「清空蒙版」之前（用户原话的顺序）",
	);
	ok(String(attrOf(undoNodes[0], "data-inpaint-undo-depth")) !== "0", `刚涂过一笔 ⇒ 撤销栈不空（depth=${String(attrOf(undoNodes[0], "data-inpaint-undo-depth"))}）`);
	fire(viewportNode(), "onKeyDown", { key: "z", ctrlKey: true, metaKey: false, preventDefault: () => {} });
	t = await clickSubmit();
	eq(card.inst.postCalls.length, beforeUndoPosts + 2, "Ctrl+Z 撤掉刚涂的那笔 ⇒ 蒙版又空了，提交被挡下（没多发）");
	ok(latestNote(t).includes("没有笔迹"), `撤销后的回执：「${latestNote(t)}」`);
	fire(viewportNode(), "onKeyDown", { key: "y", ctrlKey: true, metaKey: false, preventDefault: () => {} });
	t = await clickSubmit();
	eq(card.inst.postCalls.length, beforeUndoPosts + 4, "Ctrl+Y 重做回来 ⇒ 那一笔又在蒙版上，提交又能发");
	// h. 清空蒙版
	fire(findNode(card.pass(), "data-inpaint-clear"), "onClick", {});
	t = await clickSubmit();
	ok(latestNote(t).includes("笔迹"), `「清空蒙版」之后再提交被挡下：「${latestNote(t)}」`);
	ok(withAttr(card.pass(), "data-inpaint-slider").length === 4, "全程没多出滑条、也没少滑条（四枚：半径/羽化/蒙版不透明/预览最大不透明）");
}
/* __TAIL_4__ */

/* ---------- 5b/5c/5d：跨会话恢复、多图插槽端到端、ErrorBoundary 隔离（共用一套挂载操作） ---------- */
const viewFrame = { width: 400, height: 320 };
const editorCenter = (card) => {
	const g = card.mod.inpaintViewGeomOf({ zoom: 0, panX: 0, panY: 0 }, viewFrame, { width: SOURCE_W, height: SOURCE_H });
	return { x: g.x + g.width / 2, y: g.y + g.height / 2 };
};
const sliderNode = (tree, key) => withAttr(tree, "data-inpaint-slider").find((node) => attrOf(node, "data-inpaint-slider") === key);
const pickNode = (tree, attr, value) => withAttr(tree, attr).find((node) => attrOf(node, attr) === value);
const paintOn = (card, from, to) => {
	const vp = () => findNode(card.pass(), "data-inpaint-viewport");
	fire(vp(), "onPointerDown", pointerEvent(from.x, from.y));
	if (to) fire(vp(), "onPointerMove", pointerEvent(to.x, to.y));
	const tail = to || from;
	fire(vp(), "onPointerUp", pointerEvent(tail.x, tail.y, { buttons: 0 }));
	return card.pass();
};
const submitOn = async (card) => {
	fire(findNode(card.pass(), "data-inpaint-submit"), "onClick", {});
	await tick(14);
	return card.pass();
};
{
	// 5b. 交互状态持久化：同一份 localStorage 再挂一次 = 刷新页面 / 切走再回这个会话
	const shared = makeStorage();
	const first = await mountEditor({ storage: shared });
	const center = editorCenter(first);
	fire(sliderNode(first.tree, "radius"), "onChange", { target: { value: "60" } });
	fire(sliderNode(first.pass(), "feather"), "onChange", { target: { value: "12" } });
	fire(sliderNode(first.pass(), "maskOpacity"), "onChange", { target: { value: "40" } });
	fire(sliderNode(first.pass(), "previewOpacity"), "onChange", { target: { value: "35" } });
	fire(pickNode(first.pass(), "data-inpaint-color", "blue"), "onClick", {});
	paintOn(first, center, { x: center.x + 20, y: center.y + 10 });
	fire(pickNode(first.pass(), "data-inpaint-tool", "eraser"), "onClick", {});
	fire(pickNode(first.pass(), "data-inpaint-view", "in"), "onClick", {});
	const firstReadout = String(attrOf(findNode(first.pass(), "data-inpaint-view-readout"), "data-inpaint-view-readout"));
	first.harness.runTimers(); // 防抖落盘到点（真浏览器里是 400ms）
	const prefKey = first.mod.inpaintCardPrefKeyOf("s1", "call-1");
	ok(prefKey.length > 0 && shared.getItem(prefKey) !== null, `交互快照落到盘上（键 ${JSON.stringify(prefKey)}）`);
	const snap = JSON.parse(shared.getItem(prefKey) || "{}");
	eq(snap.tool, "eraser", "快照里存着橡皮擦");
	eq(snap.color, "blue", "快照里存着蓝色");
	eq(snap.radius, 60, "快照里存着画笔半径");
	eq(snap.feather, 12, "快照里存着画笔边缘羽化");
	eq(snap.maskOpacity, 40, "快照里存着蒙版不透明度");
	eq(snap.previewOpacity, 35, "快照里存着预览蒙版最大不透明度");
	ok(Array.isArray(snap.strokes) && snap.strokes.length === 1, `笔迹本身也存了（实得 ${Array.isArray(snap.strokes) ? snap.strokes.length : "没有"} 笔）`);
	ok(snap.view && Number.isFinite(snap.view.zoom), "视图状态（缩放/平移）在快照里");
	const again = await mountEditor({ storage: shared });
	const t2 = again.pass();
	eq(String(attrOf(sliderNode(t2, "radius"), "value")), "60", "刷新后画笔半径回到 60");
	eq(String(attrOf(sliderNode(t2, "feather"), "value")), "12", "刷新后羽化回到 12");
	eq(String(attrOf(sliderNode(t2, "maskOpacity"), "value")), "40", "刷新后蒙版不透明度回到 40");
	eq(String(attrOf(sliderNode(t2, "previewOpacity"), "value")), "35", "刷新后预览最大不透明度回到 35");
	eq(attrOf(pickNode(t2, "data-inpaint-color", "blue"), "aria-checked"), true, "刷新后蒙版颜色还是蓝色（编辑区跟着用蓝色显示）");
	eq(attrOf(pickNode(t2, "data-inpaint-tool", "eraser"), "aria-checked"), true, "刷新后手里还是橡皮擦");
	const againReadout = String(attrOf(findNode(t2, "data-inpaint-view-readout"), "data-inpaint-view-readout"));
	eq(againReadout, firstReadout, "刷新后视角回到放大那一档（不是重新适配窗口）");
	await submitOn(again);
	eq(again.inst.postCalls.length, 2, "第二次挂载不用重画就能提交（笔迹从快照回来了）");
	const replayed = decodeMaskPayload(again.inst.postCalls[0] ? again.inst.postCalls[0].body.pngBase64 : "");
	ok(replayed && replayed.white > 0, `重放出来的蒙版上仍有白像素：${replayed && replayed.white} 个`);
	eq(replayed && replayed.w, SOURCE_W, "重放不改蒙版逐原图像素的尺寸");
	const fresh = await mountEditor();
	const freshReadout = String(attrOf(findNode(fresh.pass(), "data-inpaint-view-readout"), "data-inpaint-view-readout"));
	ok(freshReadout !== firstReadout, `换一份 storage 就回到适配档（${freshReadout} ≠ ${firstReadout}）：上一次的脏视角不会当默认值`);
	eq(String(attrOf(sliderNode(fresh.pass(), "radius"), "value")), "24", "换一份 storage ⇒ 半径回到默认 24");
	eq(attrOf(pickNode(fresh.pass(), "data-inpaint-color", "red"), "aria-checked"), true, "换一份 storage ⇒ 颜色回到默认红");
}
{
	// 5c. 多图插槽（captain 裁定 3）：这条调用自带的 image2..image8 要跟着提交走
	const withRefs = await mountEditor({ args: { image2: "C:/in/ref-b.png", image8: "C:/in/ref-c.png" } });
	const refMark = findNode(withRefs.tree, "data-inpaint-refs");
	eq(attrOf(refMark, "data-inpaint-refs"), "2", "带两张参考图 ⇒ 编辑器里有个计数标记");
	ok(textOf(refMark).length === 0, "计数标记不占可见文字（说明在 title 里，编辑器里不引导）");
	match(refMark && refMark.props ? refMark.props.title : "", /image2\.\.image8/, "标记的悬浮说明点明插槽范围");
	const center = editorCenter(withRefs);
	paintOn(withRefs, center, { x: center.x + 8, y: center.y + 4 });
	await submitOn(withRefs);
	const run = withRefs.inst.postCalls.find((call) => call.route === withRefs.mod.INPAINT_FORM_RUN_ROUTE);
	ok(!!run, "带参考图不影响提交链路（照样走到 run 路由）");
	if (run) {
		eq(run.body.image, "C:/in/a.png", "主图走 image（蒙版配在主图身上）");
		eq(run.body.image2, "C:/in/ref-b.png", "image2 原样透传（与服务端 comfy_edit 的插槽名同一套）");
		eq(run.body.image8, "C:/in/ref-c.png", "image8 也透传（插槽开到 8，不是只开到 4）");
		ok(!("image3" in run.body) && !("image7" in run.body), "这条调用没带的槽位一个都不发（不往白名单里塞空字段）");
	}
	const plain = await mountEditor();
	paintOn(plain, editorCenter(plain), null);
	await submitOn(plain);
	const plainRun = plain.inst.postCalls.find((call) => call.route === plain.mod.INPAINT_FORM_RUN_ROUTE);
	ok(!!plainRun && Object.keys(plainRun.body).every((key) => !/^image[2-8]$/.test(key)), "不带参考图的调用 ⇒ 载荷里一个 imageN 都没有");
	eq(flatten(plain.pass()).filter((node) => node.props && node.props.type === "file").length, 0, "没有额外的选图控件（用户原文钉死三行控件 ⇒ 参考槽只随这条调用走）");
}
{
	// 5d. ErrorBoundary：卡片里任何一处 ReferenceError 都被关在卡片内（0.9.1 ② 那类「整张卡连带消失」的事故）
	const healthy = await mountEditor({ safe: true });
	ok(!!findNode(healthy.pass(), "data-comfyui-inpaint-card"), "包了边界的卡片正常渲染（边界不抢戏）");
	ok(!flatten(healthy.tree).flatMap((node) => textOf(node)).some((txt) => txt.includes("渲染失败")), "正常路径里不出现兜底文案");
	const renamed = REGION_SRC.replace(/(?<!function )ComfyInpaintViewGlyph\(/g, "ComfyInpaintGlyphGone(");
	ok(renamed !== REGION_SRC, "自变异：只把图标函数的调用点改名（定义留着 ⇒ 求值不炸，渲染才炸）");
	const broken = await mountEditor({ safe: true, region: renamed });
	const brokenText = flatten(broken.tree).flatMap((node) => textOf(node)).join(" / ");
	ok(brokenText.includes("局部重绘编辑器渲染失败"), `渲染期的 ReferenceError 被卡片自己的边界接住（可见兜底：${JSON.stringify(brokenText.slice(0, 48))}）`);
	ok(broken.harness.windowStub.__dshComfyInpaintCardError instanceof Error, "堆栈写进 window.__dshComfyInpaintCardError（Console 里查得到）");
	let rawThrew = false;
	let rawMessage = "";
	try {
		await mountEditor({ region: renamed });
	} catch (error) {
		rawThrew = true;
		rawMessage = String(error && error.message);
	}
	ok(rawThrew && /ComfyInpaintGlyphGone is not defined/.test(rawMessage), `不包边界时这个 ReferenceError 会一路炸穿（${JSON.stringify(rawMessage)}）⇒ Safe 包装不是装饰`);
}
/* __TAIL_5__ */

/* ---------- 6. 标识符对账：切片必须自给自足（0.9.0 那类「卡一渲染就 ReferenceError」的防线） ---------- */
{
	/* 注释里会提到服务端那边的名字（INPAINT_RUN_FIELDS 之类），那不是要解析的标识符 ⇒ 先剥注释再对账。 */
	const codeOnly = (src) => src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:/])\/\/[^\n]*/g, "$1 ");
	const identSet = (src, re) => {
		const found = new Set();
		let m;
		re.lastIndex = 0;
		while ((m = re.exec(codeOnly(src))) !== null) found.add(m[1]);
		return found;
	};
	const USED_RE = /(?<![A-Za-z0-9_$.])(INPAINT_[A-Za-z0-9_]+|inpaint[A-Za-z0-9_]+)/g;
	const OUTPAINT_RE = /(?<![A-Za-z0-9_$.])(OUTPAINT_[A-Za-z0-9_]+|outpaint[A-Za-z0-9_]+)/g;
	const own = identSet(REGION_SRC, USED_RE);
	eq(own.size >= 45, true, `切片自带 ${own.size} 个 inpaint 标识符（规模够大，对账才有意义）`);
	const definedRe = (name, src) => new RegExp(`(?<![A-Za-z0-9_$.])(?:const|let|var|function|class)\\s+${name}\\b`).test(codeOnly(src));
	const definedInRegion = (name) => definedRe(name, REGION_SRC);
	/* 1.0.2 需求③ (b)：卡片 submit 成功后要调模块级那枚 cardRun→callId 索引（它住在 inlineSourceOf 旁边，
	   天生不在编辑器这段里）。对账因此照【下面 outpaint 借用那一条】的同口径：借用的名字必须由夹具按锚点切进来的
	   真代码提供，仍然不许「靠 factory 作用域里某个远处的名字」—— 少了 CARDRUN_SRC 这一段，当场报缺。 */
	const provided = `${BASE_SRC}\n${FAIL_SRC}\n${TURN_SRC}\n${TURNSRC}\n${CARDRUN_SRC}`;
	const undefinedOwn = [...own].filter((name) => definedInRegion(name) === false && definedRe(name, provided) === false);
	eq(undefinedOwn.length, 0, `每个 INPAINT_*/inpaint* 名字要么在切片里自己定义，要么由夹具切进来的那段真代码提供（cardRun→callId 索引）${undefinedOwn.length ? ` ⇒ 缺：${undefinedOwn.sort().join(", ")}` : ""}`);
	const borrowedOwn = [...own].filter((name) => definedInRegion(name) === false);
	deepEq(borrowedOwn.sort(), ["inpaintRememberCardRunOf"], "卡片向模块级借的 inpaint 名字只有 inpaintRememberCardRunOf 这一枚（再借一枚就得在这里点名）");
	// 反向自变异：把借来的那枚定义抹掉 ⇒ 上面那条对账当场报缺（证明放宽只看夹具真切的段，不是放水）。
	const amputatedCardRun = CARDRUN_SRC.replace("const inpaintRememberCardRunOf =", "// 自变异：抹掉这枚索引的定义");
	ok(amputatedCardRun !== CARDRUN_SRC, "自变异：能抹掉 inpaintRememberCardRunOf 的定义");
	deepEq([...own].filter((name) => definedInRegion(name) === false && definedRe(name, amputatedCardRun) === false).sort(), ["inpaintRememberCardRunOf"], "自变异：抹掉那枚定义后对账当场把它报出来（不是数名字糊过去）");
	const borrowed = [...identSet(REGION_SRC, OUTPAINT_RE)];
	const notProvided = borrowed.filter((name) => !new RegExp(`(?<![A-Za-z0-9_$.])(?:const|let|var|function|class)\\s+${name}\\b`).test(provided));
	eq(notProvided.length, 0, `切片借用的 outpaint 谓辞全部由夹具提供（借了 ${borrowed.length} 个：${borrowed.sort().join(", ")}）${notProvided.length ? ` ⇒ 夹具没给：${notProvided.sort().join(", ")}` : ""}`);
	// 反向自变异：抹掉一个定义 ⇒ 调用它时当场炸（说明上面那条断言真的在看定义，不是数名字）
	const amputated = REGION_SRC.replace("const INPAINT_MASK_ALPHA_CUT = 128;", "// 自变异：把这条定义抹掉");
	ok(amputated !== REGION_SRC, "自变异：抹掉 INPAINT_MASK_ALPHA_CUT 的定义");
	let amputatedThrew = "";
	try {
		const brokenInst = instantiate({}, amputated);
		const px = (fill) => ({ width: 1, height: 1, data: new Uint8ClampedArray(fill) });
		brokenInst.mod.inpaintBinaryPixelsOf(px([12, 34, 56, 200]), px([0, 0, 0, 0]));
	} catch (error) {
		amputatedThrew = String(error && error.message);
	}
	ok(/INPAINT_MASK_ALPHA_CUT is not defined/.test(amputatedThrew), `定义一抹掉，二值化当场炸（${JSON.stringify(amputatedThrew)}）`);
}
/* ---------- 7. 需求③：工作流卡片去掉 kind 分类标签，其余标签一枚都不能少 ---------- */
{
	const chipRowStart = CLIENT_SRC.indexOf("const chips = [];");
	ok(chipRowStart > 0, "卡片仍然有 chips 组装段（skill / 需要配置 / 缺占位符 / 尺寸 / tags）");
	ok(!CLIENT_SRC.includes('key: "kind"'), "卡面上那枚 kind 分类标签已删（需求③）");
	ok(!/chips\.push\([\s\S]{0,80}KIND_LABELS/.test(CLIENT_SRC), "kind 标签没被搬进 chips 里（换个位置等于没删）");
	const kindLabelHits = (CLIENT_SRC.match(/KIND_LABELS\[entry\.kind\]/g) || []).length;
	eq(kindLabelHits, 1, "KIND_LABELS[entry.kind] 只剩一处：卡片无障碍名（读屏还知道这是哪一类）");
	ok(/"aria-label": `\$\{entry\.name\}：\$\{KIND_LABELS\[entry\.kind\]/.test(CLIENT_SRC), "留下的那一处就是 aria-label（panel_zh 夹具钉的就是它）");
	ok(/title: `\$\{entry\.name\} · \$\{entry\.kind\}/.test(CLIENT_SRC), "悬浮标题仍带 kind（鼠标停在卡上还能分辨）");
	ok(CLIENT_SRC.includes("for (const tag of tags.slice(0, 3)) chips.push("), "tags chips 还在（用户要删的是分类标签，不是自己打的标签）");
	ok(CLIENT_SRC.includes("if (tags.length > 3) chips.push("), "tags 超过三枚时的 +N 折叠还在");
	ok(CLIENT_SRC.includes("...badges.map("), "badges（缺占位符 / 要 config / 带 skill）没被顺手删");
	ok(CLIENT_SRC.includes('const KIND_LABELS = {') && /const KIND_LABELS = \{[\s\S]*?inpaint: "局部重绘";?/.test(CLIENT_SRC), "KIND_LABELS 里加了 inpaint 词条（页签与 aria-label 要用）");
	ok(/const PH_VOCAB = \[[\s\S]*?"mask_name"/.test(CLIENT_SRC), "PH_VOCAB 加了 mask_name（蒙版绑定的占位符能在绑定行里选到）");
	/* 1.0.3 T6a（t2 需求②）：这条旧钉是 0.9.6 裁定 2 的形状，1.0.3 需求②【明面反转】它 ——
	   服务端 lib/settings.js:550-596 的 kindAcceptsEntrySettings / kindTakesEntryMp 现在含 inpaint
	   （条目档只有 { perWorkflow, mp }，带 count 直接 400「不设抽数」），客户端 ENTRY_SETTINGS_KINDS 同步加了 inpaint。
	   名单语义由 tests/verify-per-entry-ui.mjs（逐 kind 求值 + payload 不带 count）与
	   tests/verify-0.9.6-inpaint-server.mjs（服务端那两把门）钉；这里只留【形状】钉：那张表存在且只此一处。 */
	ok(/const ENTRY_SETTINGS_KINDS = \[[^\]]*\]/.test(CLIENT_SRC), "1.0.3 需求②（反转 0.9.6 裁定 2）：条目级设置那张表里含 inpaint（服务端 kindAcceptsEntrySettings / kindTakesEntryMp 已放开 mp 半侧；count 仍不吃，见 verify-per-entry-ui.mjs）");
	ok(CLIENT_SRC.includes('["inpaint", "局部重绘"]'), "设置页多出「局部重绘」页签");
	ok(CLIENT_SRC.includes('tab === "inpaint"'), "inpaint 页签先不渲染条数行（服务端还没有 inpaintCount 键）");
	ok(CLIENT_SRC.includes('comfy_inpaint: "局部重绘"'), "画廊工具标签表里认得 comfy_inpaint");
	ok(CLIENT_SRC.includes("const inpaintDefinition = comfyInpaintFormDefinition();") && CLIENT_SRC.includes("const disposeInpaintDefinition = uiConversation.events.register("), "A2 定义与渲染器在 activate 里注册");
	ok(CLIENT_SRC.indexOf("if (typeof disposeInpaintRenderer === \"function\") disposeInpaintRenderer();") < CLIENT_SRC.indexOf("if (typeof disposeOutpaintRenderer === \"function\") disposeOutpaintRenderer();"), "卸载按注册的逆序收尾（先卸 inpaint 再卸 outpaint）");
}
/* ---------- §6c 0.9.11 复测⑦：局部重绘降噪（backlog:51-52） ---------- */
section("6c. 0.9.11 复测⑦ 降噪：载荷三态 / 滑杆规格取载荷 / 只在调过时带那一键 / 非法值不发不夹");
{
	const { mod } = instantiate();
	const view = mod.inpaintDenoiseViewOf;
	const send = mod.inpaintDenoiseSendOf;
	const read = mod.inpaintDenoiseReadoutOf;
	const boundPayload = {
		denoise: {
			bound: true,
			node: "5",
			input: "denoise",
			value: 0.3,
			range: [0, 1],
			step: 0.01,
			source: "graph",
			note: "这条工作流自己写着 0.3",
			where: "「提交修改」上方",
		},
	};
	const b = view(boundPayload);
	eq(b.present, true, "⑦ 载荷里有 denoise ⇒ present 成立");
	eq(b.bound, true, "⑦ 服务端说绑上了 ⇒ bound 成立");
	eq(b.value, 0.3, "⑦ 默认值取「这条工作流自己那份」（服务端从图里读出来的字面值，不是插件猜的 0.7）");
	deepEq(b.range, [0, 1], "⑦ 范围按用户规格 0–1");
	eq(b.step, 0.01, "⑦ 步进按用户规格 0.01");
	/* 三态之一：没碰滑杆 ⇒ 不发这一键（服务端因此不写那个输入，按工作流那份跑） */
	deepEq(send(b, false, null), { send: null, error: null }, "⑦ 没调过滑杆 ⇒ 不发 denoise，也不报错");
	eq(read(b, false, null), "按 0.3", "⑦ 未调时读数说「按 <工作流那份>」，用户看得见默认到底是什么");
	/* 调过 ⇒ 带一个数（0 是合法值，不等于「没填」） */
	eq(send(b, true, "0.42").send, 0.42, "⑦ 调过滑杆 ⇒ 把那个数交出去（字符串也收成数）");
	eq(send(b, true, 0).send, 0, "⑦ 0 是合法降噪值 ⇒ 照发（不能拿「falsy 当没填」糊过去）");
	eq(read(b, true, "0.42"), "0.42", "⑦ 调过之后读数就是那个数");
	/* 非法值 ⇒ 不发、点名，绝不夹到边界 */
	const over = send(b, true, 1.4);
	eq(over.send, null, "⑦ 超出范围的数 ⇒ 不发（插件不替你夹到 1.0）");
	ok(over.error !== null && over.error.includes("1.4") && over.error.includes("超出"), `⑦ 越界那发把数与范围都点名：「${over.error}」`);
	const nan = send(b, true, "abc");
	eq(nan.send, null, "⑦ 不是一格的值 ⇒ 不发");
	ok(nan.error !== null && nan.error.includes("不是一个数"), `⑦ 「不是一个数」也说清不猜：「${nan.error}」`);
	/* 未绑那一态 ⇒ 不发、不报错、读数写「未绑定」 */
	const ub = view({});
	eq(ub.present, false, "⑦ 载荷里没有 denoise ⇒ present 不成立（旧服务端 / 没有这一输入）");
	eq(ub.bound, false, "⑦ 没 denoise ⇒ bound 不成立");
	deepEq(send(ub, true, 0.5), { send: null, error: null }, "⑦ 未绑定就算有人塞了值 ⇒ 也不发（不发出去挨 400）");
	eq(read(ub, false, null), "未绑定", "⑦ 未绑定的读数");
	/* 绑上了但读不出工作流那份数值 ⇒ 滑杆可用、读数「未预填」，不预填一个猜的数 */
	const nd = view({ denoise: { bound: true, node: "5", input: "denoise", value: null, range: [0, 1], step: 0.01 } });
	eq(nd.bound, true, "⑦ 绑了但没数值 ⇒ bound 仍成立（滑杆可用）");
	eq(nd.value, null, "⑦ 读不出数值 ⇒ value 为 null，不假装有默认");
	eq(read(nd, false, null), "未预填", "⑦ 「未预填」那一态看得见（不滑过去就当 0.7）");
	/* 载荷少给 range/step ⇒ 兜底成用户规格的那一套 */
	const sparse = view({ denoise: { bound: true, value: 0.5 } });
	deepEq(sparse.range, [0, 1], "⑦ 载荷没给范围 ⇒ 兜底 0–1（不是拿 undefined 去拼 min/max）");
	eq(sparse.step, 0.01, "⑦ 载荷没给步进 ⇒ 兜底 0.01");
	/* 载荷给了脏 range ⇒ 形状不对就退回规格值，不拼出 NaN 滑杆 */
	const junk = view({ denoise: { bound: true, value: 0.5, range: [0.2], step: 0 } });
	deepEq(junk.range, [0, 1], "⑦ 载荷的 range 形状不对 ⇒ 退回 0–1（滑杆不会变成 min=0 max=undefined）");
	eq(junk.step, 0.01, "⑦ 载荷步进 0 会让滑杆一步都拖不动 ⇒ 退回 0.01");
	/* run 体：带与不带（不带 = 让服务端按工作流那份跑） */
	const bodyArgs = { sessionId: "s1", cwd: "C:/w", workflow: "flux-edit", image: "C:/in/a.png" };
	const drafted = mod.inpaintRunBodyOf(bodyArgs, { maskPath: "C:/dsh/masks/m.png", prompt: "把天空改成黄昏", denoise: 0.42 }, {}, "run12345678");
	eq(drafted.denoise, 0.42, "⑦ 调过滑杆 ⇒ run 体带 denoise（数字原样，不做单位换算）");
	const plain = mod.inpaintRunBodyOf(bodyArgs, { maskPath: "C:/dsh/masks/m.png", prompt: "把天空改成黄昏" }, {}, "run12345678");
	ok(!("denoise" in plain), "⑦ 没调滑杆 ⇒ run 体【不带】这一键 ⇒ 服务端不写那个输入，按这条工作流自己那份跑");
	for (const junkValue of ["", null, "abc"]) {
		const janky = mod.inpaintRunBodyOf(bodyArgs, { maskPath: "C:/dsh/masks/m.png", prompt: "p", denoise: junkValue }, {}, "run1");
		ok(!("denoise" in janky), `⑦ 空值/非数（${JSON.stringify(junkValue)}）⇒ 不带这一键，不发出去挨 400`);
	}
}
{
	const { mod } = instantiate();
	/* 渲染层：三态 + 滑杆规格来自载荷 + 提交只带一次。读 props 而不是 attr（桩上 attr 会把布尔 stringify）。 */
	const denoiseBound = { bound: true, node: "5", input: "denoise", value: 0.3, range: [0, 1], step: 0.01, source: "graph", note: "这条工作流自己写着 0.3", where: "「提交修改」上方" };
	/* 那一行的锚点 = data-inpaint-row === "denoise"（跟 tools/brush/color/submit 同一个口径，
	   不给同一行造第二枚属性；findNode 拿不到时返回 undefined，所以下面用 row() !== undefined 判存在）。 */
	const rowOf = (tree) => withAttr(tree, "data-inpaint-row").find((node) => attrOf(node, "data-inpaint-row") === "denoise");
	const stateOf = (tree) => attrOf(rowOf(tree), "data-inpaint-denoise-state");
	const readoutOf = (tree) => textOf(findNode(tree, "data-inpaint-denoise-value")).join("");
	const sliderOf = (tree) => findNode(tree, "data-inpaint-denoise-slider");
	// 态一：绑上了并预填工作流那份
	let card = await mountEditor({ board: boardPayload({ denoise: denoiseBound }) });
	let tree = card.pass();
	ok(rowOf(tree) !== undefined, "⑦ 卡上有一行【降噪】控件（不是藏在别处的一张表）");
	eq(stateOf(tree), "workflow-default", "⑦ 已绑且未调 ⇒ 状态是「按工作流那份」");
	eq(readoutOf(tree), "按 0.3", "⑦ 读数把默认那一份写给用户看");
	eq(sliderOf(tree).props.disabled, false, "⑦ 已绑 ⇒ 滑杆可用（不是死壳）");
	deepEq([sliderOf(tree).props.min, sliderOf(tree).props.max, sliderOf(tree).props.step], ["0", "1", "0.01"], "⑦ 滑杆的 min/max/step 全部取自载荷 ⇒ 用户规格 0–1、步进 0.01");
	eq(sliderOf(tree).props.value, "0.3", "⑦ 滑杆停在「这条工作流自己那份」上，不是插件给的 0.7");
	// 态二：绑了但读不出数值
	const cardNoDefault = await mountEditor({
		board: boardPayload({ denoise: { bound: true, node: "5", input: "denoise", value: null, range: [0, 1], step: 0.01 } }),
	});
	eq(stateOf(cardNoDefault.pass()), "no-default", "⑦ 绑了但读不出工作流那份 ⇒ 状态「未预填」");
	eq(readoutOf(cardNoDefault.pass()), "未预填", "⑦ 「未预填」写在读数上（绝不预填一个猜的数让用户以为那是工作流的值）");
	// 态三：未绑
	const cardUnbound = await mountEditor({ board: boardPayload({}) });
	eq(stateOf(cardUnbound.pass()), "unbound", "⑦ 载荷没有 denoise ⇒ 状态「未绑定」");
	eq(sliderOf(cardUnbound.pass()).props.disabled, true, "⑦ 未绑定 ⇒ 滑杆禁用（这条条目没有那个输入，滑了也没有承接者）");
	eq(readoutOf(cardUnbound.pass()), "未绑定", "⑦ 未绑定的读数");
	ok(withAttr(cardUnbound.pass(), "data-inpaint-denoise-hint").length === 1, "⑦ 未绑定那一态要说得出【为什么】（一行内短句，整句解释在 title）");
	// 提交链路：调过 ⇒ 带那一键；没调 ⇒ 不带；按「复位」回到工作流那份 ⇒ 又不带（1.0.1 R3 改名后口径）
	const frame = { width: 400, height: 320 };
	const geom = mod.inpaintViewGeomOf({ zoom: 0, panX: 0, panY: 0 }, frame, { width: SOURCE_W, height: SOURCE_H });
	const center = { x: geom.x + geom.width / 2, y: geom.y + geom.height / 2 };
	const paintOne = (c) => {
		const vp = findNode(c.pass(), "data-inpaint-viewport");
		fire(vp, "onPointerDown", pointerEvent(center.x, center.y));
		fire(vp, "onPointerMove", pointerEvent(center.x + 12, center.y + 6));
		fire(vp, "onPointerUp", pointerEvent(center.x + 12, center.y + 6, { buttons: 0 }));
		return c.pass();
	};
	const clickSubmit = async (c) => {
		fire(findNode(c.pass(), "data-inpaint-submit"), "onClick", {});
		await tick(14);
		return c.pass();
	};
	paintOne(card);
	fire(sliderOf(card.pass()), "onChange", { target: { value: "0.42" } });
	await tick(4);
	let touched = card.pass();
	eq(stateOf(touched), "adjusted", "⑦ 拖过滑杆 ⇒ 状态立刻变「已调」");
	eq(readoutOf(touched), "0.42", "⑦ 拖过之后读数就是那个数（当场可见，不用等提交）");
	ok(findNode(touched, "data-inpaint-denoise-reset") !== null, "⑦ 调过之后给出「复位」那枚退路（不是回不去的单向门）");
	await clickSubmit(card);
	const runPost = card.inst.postCalls.find((call) => call.route === mod.INPAINT_FORM_RUN_ROUTE);
	ok(runPost !== undefined, "⑦ 提交确实发了 run 那一发");
	eq(runPost.body.denoise, 0.42, "⑦ 调过滑杆 ⇒ 这一发真的把 denoise 带进 run 体（提交后进运行图，不是只写在卡面上）");
	const card2 = await mountEditor({ board: boardPayload({ denoise: denoiseBound }) });
	paintOne(card2);
	await clickSubmit(card2);
	const runPost2 = card2.inst.postCalls.find((call) => call.route === mod.INPAINT_FORM_RUN_ROUTE);
	ok(runPost2 !== undefined && !("denoise" in runPost2.body), "⑦ 没调滑杆 ⇒ run 体不带这一键 ⇒ 插件不替你决定降噪，按工作流那份跑");
	const card3 = await mountEditor({ board: boardPayload({ denoise: denoiseBound }) });
	paintOne(card3);
	fire(sliderOf(card3.pass()), "onChange", { target: { value: "0.85" } });
	await tick(4);
	fire(findNode(card3.pass(), "data-inpaint-denoise-reset"), "onClick", {});
	await tick(4);
	const resetTree = card3.pass();
	eq(stateOf(resetTree), "workflow-default", "⑦ 按「复位」⇒ 回到「按工作流那份」，不是回到 0");
	eq(readoutOf(resetTree), "按 0.3", "⑦ 复位后的读数又写回那一份");
	await clickSubmit(card3);
	const runPost3 = card3.inst.postCalls.find((call) => call.route === mod.INPAINT_FORM_RUN_ROUTE);
	ok(runPost3 !== undefined && !("denoise" in runPost3.body), "⑦ 按「复位」之后 ⇒ 这一发不带 denoise（复位是真复位，不是把 0.85 夹在手里）");
	/* 这一行排在「提交修改」【上方】——用户规格逐字（前序下标：降噪行 < 提交行）。 */
	const flatOrder = flatten(card.pass());
	const denoiseIdx = flatOrder.findIndex((node) => node.props && node.props["data-inpaint-row"] === "denoise");
	const submitIdx = flatOrder.findIndex((node) => node.props && node.props["data-inpaint-submit"]);
	ok(denoiseIdx >= 0 && submitIdx >= 0 && denoiseIdx < submitIdx, `⑦ 降噪行就在「提交修改」上方（前序下标 ${denoiseIdx} → ${submitIdx}）`);
	/* 0.9.6 ⑥ 那条纪律没破：新增的这一行不含引导段落（只有标签 + 读数 + 一个短占位） */
	const denoiseText = textOf(findNode(card.pass(), "data-inpaint-row") && findNode(card.pass(), "data-inpaint-row"));
	ok(!/请|建议您|您可以|前往|面板里/.test(denoiseText), `⑦ 这一行不写操作指引：「${denoiseText}」`);
}

/* ---------- 汇总 ---------- */
console.log(`\nassertions: ${assertions}, failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
