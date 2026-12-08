#!/usr/bin/env node
/* tests/verify-outpaint-card-render.mjs — 0.9.0 根因 A2：把「扩图预览表」真的渲染一遍（t4 / 队长 m00093）
 *
 * 为什么要有这个文件：0.9.0 的 P0-A 是 client/index.js:10596 那行
 * `{ key:"preview-flag", "data-outpaint-preview-flag":"true", style:{ ...OUTPAINT_FORM_NOTE_STYLE, color:… } }`
 * 引用了一个全文件从未定义的常量 ⇒ 预览表一渲染就 ReferenceError，被卡片自带的 ErrorBoundary
 * 兜成「扩图预览表渲染失败（已隔离，不影响对话）」，整张卡对模型和用户同时消失。当时的回归网抓不到它：
 * tests/outpaint_form_fixture_test.cjs 只做「源码字符串钉 + 常量/纯换算段求值」，而且它的 marker 段
 * （client/index.js:9232 / :9932）里刻意不许出现 `h(` / `window.` / `React.`（见该夹具 :324），
 * 渲染路径从没被执行过 —— 「引用了一个未定义的标识符」这一整类缺陷对它是隐形的。本套件补的就是这一格。
 *
 * 做法（不是 src.includes）：把 client/index.js 里那一段【ComfyBoundaryBase + 扩图卡常量/换算/样式 +
 * outpaintFormRow + ComfyOutpaintFormCardSafe + ComfyOutpaintFormBoundary + ComfyOutpaintFormNode +
 * ComfyOutpaintFormCard 本体】按字符串锚点切出来（现势 :9183–:10831），用 new Function 求值，喂一份最小
 * React（vnode + hooks 游标 + 会真的跑 effect + 类组件边界的 catch/兜底语义）和桩 window（fetch /
 * URLSearchParams / rAF / __dshComfyOutpaintCardError），再把渲出来的 vnode 树走一遍做断言。这条切片刻意
 * 越过夹具那对 marker（要的就是里面的 `h(` 与 `window.`）：两套网各管一段，互不遮挡。
 *
 * 覆盖：§1 常量形状（真求值，不是文本）；§2 空 payload（argsRaw 空 → image="" → board 走 missing，一次请求都不发）；
 * §3 带 geometry + kit + limits + notes 的 payload（board 回填后的第二遍渲染：preview 旗标行 / 预览框三件套 /
 * 外补链行 / notes 行 / 原图 <img> 都在，且每处 style spread 都不含 undefined）；§4 边界捕获路径
 * （effect 里同步抛 ⇒ ErrorBoundary 兜底文案 + window.__dshComfyOutpaintCardError 存的是那个错误真身）；
 * §5 反向自变异：只把 NOTE_STYLE 的定义从【内存里的切片】删掉再求值 ⇒ 卡片必须抛 ReferenceError 并被边界接住
 * （这一节证明这套网抓得住这类缺陷，且【不碰】仓库里的 client/index.js）；§6 全文件 OUTPAINT_FORM_* 对账。
 *
 * 「删掉常量 ⇒ 套件必须红」的仓库级实证在测试外面跑一份改过的源码副本：
 *   node tests/verify-outpaint-card-render.mjs --src=<删掉那 7 行定义的副本>   # 必须 exit 1
 *   node tests/verify-outpaint-card-render.mjs                                # 必须 exit 0
 *
 * 离线：不连 ComfyUI、不写盘（只 readFileSync 被测源码）；桩出来的 fetch 只回内存里的 JSON。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/* 服务端内核【只读】（本套件不改 lib/）：§7 末那条「提交 body 的键集合 ⊆ 白名单」按这份核，
   不在测试里抄一份字段清单 —— 抄的那份会跟内核漂，那就等于没钉。 */
const KERNEL = await import(pathToFileURL(join(import.meta.dirname, "..", "lib", "outpaint.js")).href);
/* 服务端源码另外还按【文本】读一份（同样只读不改）：§9b 那条「步骤键连顺序都一致」要从这里切 key 列表，
   和客户端那份常量对照。tests/verify-outpaint-form-gallery.mjs:74 钉的是同一件事，但它那份客户端 key
   是把源码切片求值出来的 —— t7 F-04b 要求这条顺序别只有单点，所以这里用另一条读取路径再钉一遍。 */
const LIB_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "outpaint.js"), "utf8");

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
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const match = (value, re, what) => ok(re.test(String(value)), `${what} —— 期望匹配 ${re}，实得 ${JSON.stringify(String(value))}`);
const section = (title) => console.log(`\n--- ${title} ---`);

/* ---------- §0 切片：锚点是源码里现成的代码，不是行号 ---------- */
section("0. 切片：扩图卡这一段切得出来（含边界基类）");
const BASE_START = "const ComfyBoundaryBase =";
const BASE_END = "class ComfyTtsCardBoundary"; // TTS 那张卡的边界不在本套件范围（它读 TTS 自己的样式常量），整段跳过
const REGION_START = 'const OUTPAINT_FORM_RUN_ROUTE = "/comfyui/outpaint/run";';
const REGION_END = "function ComfyTtsFormCardSafe";
const cut = (from, to, what) => {
	const i = CLIENT_SRC.indexOf(from);
	const j = CLIENT_SRC.indexOf(to);
	ok(i >= 0, `${what}：起始锚点在源码里找得到`);
	ok(j > i, `${what}：结束锚点在起始锚点之后`);
	return i >= 0 && j > i ? CLIENT_SRC.slice(i, j) : "";
};
const BASE_SRC = cut(BASE_START, BASE_END, "ComfyBoundaryBase 那段");
const REGION_SRC = cut(REGION_START, REGION_END, "扩图卡段（常量 / 换算 / 样式 / 边界 / 卡片）");
ok(BASE_SRC.includes("const ComfyBoundaryBase =") && BASE_SRC.includes("setState"), "基类切片里有它自己的最小 setState（桩 React 没有 Component 时退到它，:9183-9195）");
ok(!BASE_SRC.includes("ComfyTtsCardBoundary"), "TTS 那张卡的边界没混进基类切片（它读 ttsFormTdStyle，本套件不注入）");
ok(REGION_SRC.includes("function ComfyOutpaintFormCard(props)"), "卡片本体在同一切片里（不是测试里另拼一份仿制品）");
ok(REGION_SRC.includes("class ComfyOutpaintFormBoundary extends ComfyBoundaryBase"), "卡片自带的 ErrorBoundary 在同一切片里");
ok(REGION_SRC.includes("...OUTPAINT_FORM_NOTE_STYLE"), "切片里含 preview 旗标那一行的 style spread（现势 :10596）");
ok(REGION_SRC.includes("function ComfyOutpaintFormNode"), "A2 渲染器（node.data → 一张卡）也在切片里");
/* 三处模块级依赖都在切片之外：按同一份源码切/读出来，不在测试里重写语义。 */
const assetMediaBrokenOfSrc = (CLIENT_SRC.match(/const assetMediaBrokenOf = [^\n]*/) || [""])[0];
ok(assetMediaBrokenOfSrc.startsWith("const assetMediaBrokenOf"), "assetMediaBrokenOf（:1827）按源码原样切出来（卡片那三处 srcBroken 判定用它）");
const ASSET_MEDIA_BROKEN_OF = new Function(`${assetMediaBrokenOfSrc}\nreturn assetMediaBrokenOf;`)();
ok(ASSET_MEDIA_BROKEN_OF({ "a.png": true }, "a.png") === true && ASSET_MEDIA_BROKEN_OF({}, "a.png") === false, "切出来的 assetMediaBrokenOf 行为正确（真身可用，不是空壳）");
const toolNameLine = /const OUTPAINT_FORM_TOOL_NAME = "([^"]*)";/.exec(CLIENT_SRC);
ok(Boolean(toolNameLine), "OUTPAINT_FORM_TOOL_NAME（:249）从源码里读，不在测试里硬钉字面量");
const TOOL_NAME = toolNameLine ? toolNameLine[1] : "";

/* ---------- 最小 React：vnode + hooks 游标 + 类组件边界的 catch/兜底 ---------- */
const h = (type, props, ...children) => ({ __el: true, type, props: props ?? null, children });
const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));

const makeHarness = (opts = {}) => {
	const fetchCalls = [];
	const windowStub = {
		URLSearchParams: globalThis.URLSearchParams,
		requestAnimationFrame: () => 1,
		cancelAnimationFrame: () => {},
		fetch: (url) => {
			fetchCalls.push(url);
			throw new Error("本用例没给 fetch 桩 ⇒ 卡片不该发 board 请求");
		},
	};
	if (opts.fetch) {
		windowStub.fetch = (url, init) => {
			fetchCalls.push(url);
			return opts.fetch(url, init);
		};
	}
	const errors = []; // 落进 ErrorBoundary 的错误（按捕获顺序）
	let cursor = 0;
	const slots = []; // 跨渲染存活的槽（真 React 按调用顺序对齐 fiber，这里同一思路）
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
		/* 刻意在组件调用【内部】就执行 effect（同 tests/retry_fixture_test.cjs:251）：真 React 里
		   passive effect 的同步抛错也会被最近的 ErrorBoundary 接住，这里把时点差简化掉，让
		   「effect 里同步炸」和真机一样落进边界，而不是从测试主线程漏出去。 */
		useEffect: (fn, deps) => {
			const index = cursor++;
			if (slots[index] && sameDeps(slots[index].deps, deps)) return undefined;
			if (slots[index] && typeof slots[index].cleanup === "function") {
				try {
					slots[index].cleanup();
				} catch {
					// 上一轮的清理失败不该打断本轮
				}
			}
			slots[index] = { deps, cleanup: undefined };
			const cleanup = fn();
			if (typeof cleanup === "function") slots[index].cleanup = cleanup;
			return undefined;
		},
	};
	/* 边界接住错误后，React 不会再执行那一批 children ⇒ 给经由 props.children 传下去的 vnode 打标，
	   兜底那一遍跳过它们（否则卡片被第二次执行、第二次照样炸，错误就漏出边界了）。 */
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
				if (secondError) throw secondError; // 兜底 UI 自己又炸：不许静默，让测试大声红
				return fallback;
			}
		}
		if (typeof node.type === "function") return walk(node.type({ ...(node.props || {}), children }));
		return null;
	};
	const pass = (rootEl) => {
		cursor = 0;
		return walk(rootEl);
	};
	return { windowStub, fetchCalls, errors, ReactStub, pass };
};

/* 画廊那两个模块级依赖也在切片之外：assetRawSrcOf 按源码原样切出来（不另拼一份 URL 口径），
   assetLightbox 是多行 helper 切不干净，这里给一份只记账的桩 —— 断言的是「卡片 handed 出去的
   那个 item / actions 长什么样」，灯箱内部语义由 verify-gallery-actions.mjs 守。 */
const assetRawSrcOfSrc = (CLIENT_SRC.match(/const assetRawSrcOf = [^\n]*/) || [""])[0];
ok(assetRawSrcOfSrc.startsWith("const assetRawSrcOf"), "assetRawSrcOf（:1136）按源码原样切出来（画廊缩略图用的就是这条既有签名 URL 机制）");
const ASSET_RAW_SRC_OF = new Function(`${assetRawSrcOfSrc}\nreturn assetRawSrcOf;`)();
ok(
	ASSET_RAW_SRC_OF("C:/w/out/a b.png") === "/comfyui/assets/raw?path=C%3A%2Fw%2Fout%2Fa%20b.png",
	`切出来的 assetRawSrcOf 行为正确（真身可用，不是空壳）：${ASSET_RAW_SRC_OF("C:/w/out/a b.png")}`,
);

/* 把一个源码切片求值成一个模块实例（每个用例一份，互不串味）。 */
const instantiate = (regionSrc, opts = {}) => {
	const harness = makeHarness(opts);
	const postCalls = [];
	/* 一张卡上连做两次提交时要按次序发不同回执（t7 F-05 要钉「本次产物」是一次提交一换，不是累加）：
	   opts.postResponses 是队列，越界就重复最后一条，这样只给 postResponse 的老用例行为不变。 */
	let postIndex = 0;
	const lightboxCalls = [];
	const lightboxStub = (item, close, actions) => {
		lightboxCalls.push({ item, close, actions });
		return h("div", { "data-stub-lightbox": "true" }, "灯箱桩");
	};
	const factory = new Function(
		"React",
		"h",
		"window",
		"assetMediaBrokenOf",
		"assetRawSrcOf",
		"assetLightbox",
		"jsonPostStatus",
		"OUTPAINT_FORM_TOOL_NAME",
		`${BASE_SRC}\n${regionSrc}\nreturn { ComfyOutpaintFormCard, ComfyOutpaintFormCardSafe, ComfyOutpaintFormBoundary, ComfyOutpaintFormNode, OUTPAINT_FORM_BOARD_ROUTE, OUTPAINT_FORM_RUN_ROUTE, outpaintFormToolArgs, outpaintPreviewFlagOf, outpaintPreviewOf, getNoteStyle: () => OUTPAINT_FORM_NOTE_STYLE };`,
	);
	const api = factory(
		harness.ReactStub,
		h,
		harness.windowStub,
		ASSET_MEDIA_BROKEN_OF,
		ASSET_RAW_SRC_OF,
		lightboxStub,
		async (path, body) => {
			postCalls.push({ path, body });
			if (opts.postThrows) throw new Error(opts.postThrows);
			// 真 harness 的 jsonPostStatus 返回的是 { ok, status, data }（卡片读的就是这三个键）。
			// opts.postResponses 是按提交次序发的队列（§9 要连做两次提交）；越界就重复最后一条，
			// 只给 opts.postResponse 的老用例行为一字不变。
			if (Array.isArray(opts.postResponses) && opts.postResponses.length > 0) {
				const response = opts.postResponses[Math.min(postIndex, opts.postResponses.length - 1)];
				postIndex += 1;
				return response;
			}
			postIndex += 1;
			return opts.postResponse ?? { ok: true, status: 200, data: {} };
		},
		TOOL_NAME,
	);
	return { api, harness, postCalls, lightboxCalls };
};

/* ---------- 树查询 ---------- */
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
const nodes = (tree) => flatten(tree).filter((node) => node.tag);
const withAttr = (tree, attr) => nodes(tree).filter((node) => node.props && attr in node.props);
const textOf = (tree) => flatten(tree).filter((node) => node.text).map((node) => node.text).join("|");
const hasImg = (tree) => nodes(tree).some((node) => node.tag === "img");
const styleOk = (style) => Boolean(style) && typeof style === "object" && !Object.values(style).some((value) => value === undefined);

/* ---------- §1 常量形状：真求值出来，不是文本比对 ---------- */
section("1. OUTPAINT_FORM_NOTE_STYLE 的真身（普通对象 / 键值合法）");
{
	const { api } = instantiate(REGION_SRC);
	let noteStyle = null;
	try {
		noteStyle = api.getNoteStyle();
	} catch (error) {
		ok(false, `getNoteStyle() 求值：${(error && error.message) || error}`);
	}
	ok(noteStyle !== null && typeof noteStyle === "object" && !Array.isArray(noteStyle), "它是个普通对象（不是数组、不是函数、不是 undefined）");
	ok(noteStyle && noteStyle.constructor === Object, "constructor 就是 Object（不是带原型的类实例 ⇒ 交给 React 的是可枚举 style）");
	ok(noteStyle && Object.keys(noteStyle).length >= 3, `至少三个键（不许用 {} 敷衍；实得 ${noteStyle ? Object.keys(noteStyle).length : 0} 个）`);
	for (const key of ["color", "fontSize", "lineHeight"]) ok(noteStyle && key in noteStyle, `含 ${key}（旗标行的排版不能因为这次修复被抹平）`);
	ok(noteStyle && Object.values(noteStyle).every((value) => value !== undefined), "没有任何一个键的值是 undefined");
	ok(noteStyle && Object.keys(noteStyle).every((key) => !key.includes("-")), "键一律 camelCase（本仓那条「style 里不许裸连字符键」的规矩由 verify-no-bare-style-props 守，这里再钉一次）");
	const roundTrip = noteStyle ? JSON.parse(JSON.stringify(noteStyle)) : null;
	ok(noteStyle && JSON.stringify(roundTrip) === JSON.stringify(noteStyle), `JSON 往返一致（说明值都是可序列化字面量）：${JSON.stringify(roundTrip)}`);
	ok(noteStyle && /^var\(--dsw-[a-z0-9-]+\)$/.test(String(noteStyle.color)), "color 走 --dsw- 别名变量（与同块其它 style 同一写法）");
}

/* ---------- 两个共用的渲染现场 ---------- */
const FULL_ARGS = {
	image: "assets/in.png",
	workflow: "flux-outpaint",
	preview: true,
	mode: "pixels",
	padsPx: { left: 128, right: 128, top: 64, bottom: 64 },
	snap: 16,
	count: 2,
	prompt: "延展",
};
const BOARD_PAYLOAD = {
	workflow: "flux-outpaint",
	workflowDefaulted: false,
	source: { name: "in.png", width: 1024, height: 768, url: "/comfyui/assets/raw?path=assets/in.png&sig=abc" },
	kit: { detected: true, level: "goohai-board", boardNode: "12", cropNode: "13", restoreNode: "14", ratioSupport: true, classes: [{ node: "12", class: "孤海外补画板可视化", variant: "board" }] },
	padRule: { min: -3000, max: 3000 },
	limits: { marginAbs: 3000, maxSingleSideCrop: 4096 },
	notes: ["缺省挑中的条目：flux-outpaint"],
	padColor: "#7f7f7f",
};
const blockOf = (argsRaw) => ({ kind: "tool-result", call: { name: TOOL_NAME, argsRaw: typeof argsRaw === "string" ? argsRaw : JSON.stringify(argsRaw) }, content: [] });
const cardRoot = (api) => h(api.ComfyOutpaintFormCardSafe, { block: blockOf(FULL_ARGS), sessionId: "sess-1", cwd: "" });

/* 带 geometry + kit + limits 的那张卡：渲染两遍（第一遍 effect 发请求，等 promise 链走完后第二遍看回填）。 */
const renderFullCard = async (regionSrc) => {
	const instance = instantiate(regionSrc, {
		fetch: () => Promise.resolve({ ok: true, status: 200, json: async () => BOARD_PAYLOAD }),
	});
	const first = instance.harness.pass(cardRoot(instance.api));
	await new Promise((resolve) => setTimeout(resolve, 0));
	const second = instance.harness.pass(cardRoot(instance.api));
	return { instance, first, second };
};

/* ---------- §2 分支一：空 payload ---------- */
section("2. 分支一：argsRaw 为空（模型没给参数）→ 卡片仍然渲出来，且一次 board 请求都不发");
{
	const instance = instantiate(REGION_SRC);
	const tree = instance.harness.pass(h(instance.api.ComfyOutpaintFormCardSafe, { block: blockOf(""), sessionId: "sess-1", cwd: "" }));
	const cards = withAttr(tree, "data-comfyui-outpaint-card");
	eq(cards.length, 1, "卡片根节点渲出来了（空 payload 不是白屏）");
	eq(cards[0] ? cards[0].props["data-comfyui-outpaint-card"] : undefined, TOOL_NAME, "根节点的 data 属性就是 comfy_outpaint（:10578 与 :249 同源）");
	eq(withAttr(tree, "data-outpaint-mode").length, 4, "四档模式选择器都在（2x4 控件表的骨架完整）");
	eq(instance.harness.fetchCalls.length, 0, "image 为空 ⇒ effect 第一行就 return，不发 board 请求（:10219-10222）");
	eq(instance.harness.errors.length, 0, "没有错误落进边界");
	eq(instance.harness.windowStub.__dshComfyOutpaintCardError, undefined, "window.__dshComfyOutpaintCardError 没被写过（诊断槽干净）");
	ok(!textOf(tree).includes("扩图预览表渲染失败"), "空 payload 这一路不出现兜底文案");
	ok(hasImg(tree) === false, "没有原图 URL 就不挂 <img>（走带尺寸标注的占位框）");
	const nodeTree = instance.harness.pass(h(instance.api.ComfyOutpaintFormNode, { node: { data: { turn: 1, anchorSeq: 2, calls: [] } }, sessionId: "sess-1", cwd: "" }));
	eq(nodeTree, null, "A2 渲染器拿到空 calls 直接回 null（不渲一张空卡）");
}

/* ---------- §3 分支二：preview=true + 四边像素 + board 回填（kit / limits / notes） ---------- */
section("3. 分支二：preview=true + 四边像素 + board 回填 → preview 旗标行与预览框真渲出来");
{
	const { instance, first, second } = await renderFullCard(REGION_SRC);
	eq(instance.harness.fetchCalls.length, 1, "两遍渲染只发一次 board 请求（deps 没变就不该再取）");
	match(instance.harness.fetchCalls[0] ?? "", /^\/comfyui\/outpaint\/board\?/, "请求地址就是卡片段里那条 OUTPAINT_FORM_BOARD_ROUTE");
	match(instance.harness.fetchCalls[0] ?? "", /image=assets%2Fin\.png/, "query 带了原图路径（window.URLSearchParams 真拼出来的）");
	match(instance.harness.fetchCalls[0] ?? "", /workflow=flux-outpaint/, "query 带了模型预填的条目名");
	match(instance.harness.fetchCalls[0] ?? "", /sessionId=sess-1/, "query 带 sessionId（原图 URL 要按会话工作区根签）");
	ok(!/cwd=/.test(String(instance.harness.fetchCalls[0])), "cwd 为空就不带这个参数（:10238 那个 if）");
	eq(hasImg(first), false, "第一遍（board 还没回）预览区不挂真图，走占位框");
	eq(instance.harness.errors.length, 0, "两遍渲染都没有错误落进边界");
	eq(instance.harness.windowStub.__dshComfyOutpaintCardError, undefined, "诊断槽仍然干净");
	ok(!textOf(second).includes("扩图预览表渲染失败"), "不出现「扩图预览表渲染失败（已隔离）」—— 这正是 0.9.0 P0-A 现场的文案");
	eq(withAttr(second, "data-comfyui-outpaint-card").length, 1, "卡片根节点在");
	const flag = withAttr(second, "data-outpaint-preview-flag");
	eq(flag.length, 1, "preview=true ⇒ 旗标说明行渲出来了（:10593 那个三元取真）");
	const flagStyle = flag[0] ? flag[0].props.style : null;
	ok(styleOk(flagStyle), `旗标行的 style 里没有 undefined（spread 的确实是真常量）：${JSON.stringify(flagStyle)}`);
	for (const key of ["color", "fontSize", "lineHeight"]) ok(flagStyle && flagStyle[key] !== undefined, `旗标行 style 里有 ${key}（修复没把排版抹平）`);
	eq(flagStyle ? flagStyle.color : undefined, "var(--dsw-alias-label-secondary)", "旗标行最终 color 就是调用点那个字面量（spread 之后再覆盖，仍是 secondary）");
	ok(textOf(second).includes("preview=true"), "旗标行那句文案里点了 preview=true");
	ok(textOf(second).includes("flux-outpaint"), "标题右侧显示 board 解析出的条目名");
	eq(withAttr(second, "data-outpaint-frame").length, 1, "预览框（frame = stage ∪ source 外接框）渲出来了 ⇒ geom 非空");
	eq(withAttr(second, "data-outpaint-stage").length, 1, "stage 层在（画布那一片）");
	eq(withAttr(second, "data-outpaint-source-box").length, 1, "原图块在");
	const frameNode = withAttr(second, "data-outpaint-frame")[0];
	const frameStyle = frameNode ? frameNode.props.style : null;
	match(frameStyle ? frameStyle.width : undefined, /^-?\d+(\.\d+)?px$/, `frame 宽度是 px 数值（几何由 board.source + draft 真算出来）：${JSON.stringify(frameStyle && frameStyle.width)}`);
	match(frameStyle ? frameStyle.height : undefined, /^-?\d+(\.\d+)?px$/, `frame 高度是 px 数值：${JSON.stringify(frameStyle && frameStyle.height)}`);
	/* 拖把手的集合来自源码里那份 OUTPAINT_FORM_FRAME_EDGES（:9686 = right/bottom/corner），不硬钉个数。 */
	const edgesLine = /const OUTPAINT_FORM_FRAME_EDGES = \[([^\]]*)\];/.exec(CLIENT_SRC);
	const expectedEdges = edgesLine ? [...edgesLine[1].matchAll(/"([^"]+)"/g)].map((item) => item[1]) : [];
	ok(expectedEdges.length > 0, "从源码里读出 OUTPAINT_FORM_FRAME_EDGES（:9686）");
	eq(withAttr(second, "data-outpaint-frame-handle").length, expectedEdges.length, `尺寸框拖把手数量 = FRAME_EDGES 那份表的长度（${expectedEdges.join("/")}）`);
	eq(withAttr(second, "data-outpaint-frame-edge").map((node) => node.props["data-outpaint-frame-edge"]).join(","), expectedEdges.join(","), "拖把手各自带上自己的 edge 名（与源码那份表同一序列）");
	eq(withAttr(second, "data-outpaint-scale-handle").length, 1, "原图右下角的等比缩放把手一个");
	/* ===== 0.9.1 需求②-二/三/四/五：画布 / 视角层 / 视角按钮 / 不可见手柄 / 真原图 ===== */
	const canvasNodes = withAttr(second, "data-outpaint-canvas");
	eq(canvasNodes.length, 1, "②-二) 预览区里那块是画布（data-outpaint-canvas），不再是白底壳");
	const canvasStyle = canvasNodes[0] ? canvasNodes[0].props.style : null;
	ok(styleOk(canvasStyle), "②-二) 画布的 style 里没有 undefined（gridBackground 那两键也是真算出来的）");
	eq(canvasStyle ? canvasStyle.background : undefined, "rgb(52,52,52)", "②-二) 画布底色 = 恒定中性深灰（两套主题下都不是白底；这里不用主题别名，用了浅色主题就白回去）");
	ok(canvasStyle && String(canvasStyle.backgroundImage).includes("linear-gradient"), `②-二) 网格走 backgroundImage：${canvasStyle ? String(canvasStyle.backgroundImage).slice(0, 40) + "…" : "—"}`);
	eq(canvasStyle ? canvasStyle.backgroundSize : undefined, "20px 20px, 100px 100px", "②-二) 默认视角下格距 20px / 粗格 100px（网格随视角缩放 = §7 那条动态钉的起点）");
	eq(canvasStyle ? canvasStyle.overflow : undefined, "hidden", "②-二) 画布是固定高的窗口（超出靠平移看，不是把卡片拉长）");
	eq(canvasStyle ? canvasStyle.cursor : undefined, "grab", "②-三) 未拖时画布光标是 grab（拖空白 = 平移这一眼看得出来）");
	ok(canvasNodes[0] && typeof canvasNodes[0].props["aria-label"] === "string" && canvasNodes[0].props["aria-label"].length > 0, "②-三) 画布有 aria-label（说清四种拖各改什么）");
	const viewLayer = withAttr(second, "data-outpaint-view-layer");
	eq(viewLayer.length, 1, "②-二) 画布里面另有一层视角层（缩放/平移发生在那一层，画布本身只是窗口）");
	const layerStyle = viewLayer[0] ? viewLayer[0].props.style : null;
	ok(layerStyle && /^\d+(\.\d+)?px$/.test(String(layerStyle.width)) && /^\d+(\.\d+)?px$/.test(String(layerStyle.height)), `②-二) 视角层尺寸是 px 数值（由 vg 算出）：${layerStyle ? `${layerStyle.width}×${layerStyle.height}` : "—"}`);
	ok(layerStyle && String(layerStyle.transform).includes("translate(calc(-50% + 0px)"), "②-三) 默认视角 = 平移 0 + 50% 居中（复位视角不需要实测视口宽就能居中）");
	const toolbar = withAttr(second, "data-outpaint-view-toolbar");
	eq(toolbar.length, 1, "②-三) 画布上方那一行视角控件在");
	ok(styleOk(toolbar[0] ? toolbar[0].props.style : null), "②-三) 视角行的 style 就是 OUTPAINT_FORM_PREVIEW_ROW_STYLE（recon §7.3 说的那枚死常量现在真的挂上了，不再是零引用）");
	eq(withAttr(second, "data-outpaint-view").map((node) => node.props["data-outpaint-view"]).join(","), "out,in,reset", "②-三) 三枚视角按钮：缩小 / 放大 / 复位（顺序稳定，验收点得准）");
	for (const node of withAttr(second, "data-outpaint-view")) {
		eq(node.props.type, "button", `②-三) 视角按钮 ${node.props["data-outpaint-view"]} 是 type=button（不会被表单语义顺带提交）`);
		eq(typeof node.props.onClick, "function", `②-三) 视角按钮 ${node.props["data-outpaint-view"]} 挂了点击动作（§7 现点一次看效果）`);
		ok(typeof node.props["aria-label"] === "string" && node.props["aria-label"].includes("视角"), `②-三) 视角按钮 ${node.props["data-outpaint-view"]} 的 aria-label 写明只改视角`);
	}
	eq(textOf(withAttr(second, "data-outpaint-view-readout")[0] ?? null), "视角 100%", "②-三) 默认视角读数 100%（缩放不是隐形态态）");
	eq(withAttr(second, "data-outpaint-view-debug").length, 0, "②-①) 开发模式读数默认不渲");
	/* 需求②-五：尺寸框那三条不可见 —— 背景 transparent、命中区与 cursor/aria-label 原样在。 */
	for (const node of withAttr(second, "data-outpaint-frame-handle")) {
		const edge = node.props["data-outpaint-frame-edge"];
		const handleStyle = node.props.style;
		eq(handleStyle ? handleStyle.background : undefined, "transparent", `②-五) 尺寸框 ${edge} 这一条不再有半透明灰底（DOM 里没有可见灰条）`);
		ok(handleStyle && typeof handleStyle.cursor === "string" && handleStyle.cursor.includes("resize"), `②-五) ${edge} 命中区仍用 cursor 表达可拖方向：${handleStyle ? handleStyle.cursor : "—"}`);
		ok(typeof node.props["aria-label"] === "string" && node.props["aria-label"].length > 0, `②-五) ${edge} 命中区有 aria-label（不可见但读屏说得出拖它改什么）`);
		ok(handleStyle && /^\d+(\.\d+)?px$/.test(String(handleStyle.width)) && /^\d+(\.\d+)?px$/.test(String(handleStyle.height)), `②-五) ${edge} 的命中区尺寸还在（不可见 ≠ 不能拖）`);
	}
	const previewSubtree = canvasNodes.length ? JSON.stringify(canvasNodes[0]) : "";
	ok(!previewSubtree.includes("rgba(127,127,127"), "②-五) 整棵预览子树里再也没有 0.9.0 那条 rgba(127,127,127,…) 灰（scoped 到预览区：卡片其它行不在这一项范围内）");
	/* t6 F-01（②-五 缺的另一半）：原图块右下角那枚 scale 命中区与上面三条同口径。它 0.9.0 起就是常驻的
	   半透明白底方块，正压在用户点名的「右侧/底侧」交界上，所以默认视图里也必须看不见。这一组是正反钉：
	   §7 那一拖钉「真在拖时才亮」，这里钉「默认不亮」；把 rgba(255,255,255,0.3) 放回渲染处立刻红。 */
	const scaleNodes = withAttr(second, "data-outpaint-scale-handle");
	eq(scaleNodes.length, 1, "F-01) 原图右下角仍只有那一枚 scale 命中区（隐形 ≠ 删掉，②-二 的「拖右下角调 scale」还靠它）");
	const scaleStyle = scaleNodes[0] ? scaleNodes[0].props.style : null;
	eq(scaleStyle ? scaleStyle.background : undefined, "transparent", "F-01) scale 命中区默认没有半透明白底（样式常量与渲染处两处都改过，任一处放回去都红）");
	eq(scaleStyle ? scaleStyle.borderColor : undefined, "transparent", "F-01) 默认也没有那圈白描边（与三条尺寸框手柄同一时态写法：只有 dragging === scale 时才亮，见 §7）");
	ok(scaleStyle && scaleStyle.cursor === "nwse-resize", `F-01) cursor 仍是 nwse-resize ⇒ 不可见之后「这能拖、拖了改什么」靠光标 + aria-label 表达：${scaleStyle ? scaleStyle.cursor : "—"}`);
	ok(scaleNodes[0] && typeof scaleNodes[0].props["aria-label"] === "string" && scaleNodes[0].props["aria-label"].includes("等比缩放"), "F-01) scale 命中区有 aria-label，写明拖它改的是原图大小（读屏那边不靠可见性）");
	ok(scaleStyle && /^\d+(\.\d+)?px$/.test(String(scaleStyle.width)) && Number(String(scaleStyle.width).replace("px", "")) >= 16, `F-01) 命中区尺寸没缩水（${scaleStyle ? scaleStyle.width : "—"}：不可见但要打得到）`);
	eq(scaleStyle ? scaleStyle.position : undefined, "absolute", "F-01) 它仍贴在原图右下角那一层（坐标出自 vg.ghost ⇒ 跟着视角走，不会放大后错位）");
	eq(typeof (scaleNodes[0] ? scaleNodes[0].props.onPointerDown : undefined), "function", "F-01) 命中区仍挂了按下入口（②-二 的语义原样在，只是看不见了）");
	/* 需求②-三：board.sourceUrl 有效 ⇒ stage 里那块是真原图，ghost 层底下也是同一张（不再白色空块）。 */
	const sourceImgs = withAttr(second, "data-outpaint-source-img");
	eq(sourceImgs.length, 1, "②-三) 原图块里挂的是带 data-outpaint-source-img 标记的真 <img>");
	eq(sourceImgs[0] ? sourceImgs[0].props.src : undefined, BOARD_PAYLOAD.source.url, "②-三) src 就是 board.sourceUrl 那份签名 URL（不另签、不拼 /assets/raw）");
	const ghostImgs = withAttr(second, "data-outpaint-source-ghost-img");
	eq(ghostImgs.length, 1, "②-三) ghost 层底下也是真原图（原来那里是一块空白）");
	eq(ghostImgs[0] ? ghostImgs[0].props.src : undefined, BOARD_PAYLOAD.source.url, "②-三) ghost 与 stage 里那块用同一个 URL（同一张票，不签第二张）");
	eq(ghostImgs[0] ? ghostImgs[0].props.style.pointerEvents : undefined, "none", "②-三) ghost 的图不吃指针（t5 的拖拽手势不会被它抢走）");
	ok(nodes(canvasNodes[0] ?? second).some((node) => node.tag === "img"), "②-三) 预览子树里至少有一张真图（不是白块 + 文字标注凑数）");
	eq(withAttr(second, "data-outpaint-board-notes").length, 0, "②-①) 默认视图不渲服务端 notes（说明类文字收进开发模式）");
	ok(!textOf(second).includes("缺省挑中的条目：flux-outpaint"), "②-①) 那句 note 不在默认视图里（不是被改写，是默认不渲；§3d 钉开发模式下原样回来）");
	/* t7 F-02b：钉新句里一段稳定片段（旧句「非激活行的输入框置灰」已随取消切档作废，
	   拿已经不存在的字符串做负钉等于没钉）。 */
	ok(!textOf(second).includes("改哪一行就用那一行那一档"), "②-①) 那段档位口径的长解释句默认不显示（钉的是 0.9.1 新句里的稳定片段）");
	/* t6 F-02（②-① 漏掉的那一处常显）：预览区下面那条手势说明原本是 169 字的纯操作长句 —— 无 data- 标记、
	   无一条断言，把整句藏掉本套件照样全绿（t6 变异 E）。现在它带 data-outpaint-hint 且分两态：默认只留一句短的，
	   完整口径句挪进开发模式（§3d 钉它原样回来）。下面这组钉住「默认只有短句 + 长句的独有措辞默认 ×0」。 */
	const hintNodes = withAttr(second, "data-outpaint-hint");
	eq(hintNodes.length, 1, "F-02) 默认视图里说明句只有一枚带标记的元素（可数 = 可回归，以前那枚没有标记所以无从断言）");
	eq(hintNodes[0] ? hintNodes[0].props["data-outpaint-hint"] : undefined, "short", "F-02) 默认那一枚是压短过的（标记值 short；开发模式那枚是 full，见 §3d）");
	const hintText = textOf(hintNodes[0] ?? null);
	ok(hintText.length > 0 && hintText.length <= 80, `F-02) 这一句确实压到一句（原句 169 字，现 ${hintText.length} 字）：${hintText}`);
	for (const key of ["调四边", "缩放", "改尺寸", "平移视角"]) ok(hintText.includes(key), `F-02) 短句仍说得出四种手势各改什么（缺「${key}」就是漏了一条）`);
	for (const phrase of ["命中区在光标变成", "这些手柄不可见", "等比缩放原图大小（同步", "落点按「像素吸附」阈值对齐"]) {
		ok(!textOf(second).includes(phrase), `F-02) 长句的独有措辞默认 ×0：${phrase}（证明默认态不是把长句改个头，而是整句收进开发模式）`);
	}
	const kit = withAttr(second, "data-outpaint-kit");
	eq(kit.length, 1, "外补链那一行在（board.kit 回填之后）");
	eq(kit[0] ? kit[0].props["data-outpaint-kit"] : undefined, "detected", "kit.detected=true ⇒ 标成 detected");
	ok(styleOk(kit[0] ? kit[0].props.style : null), "kit 那行的 style spread 也不含 undefined（OUTPAINT_FORM_KIT_STYLE 是真常量）");
	ok(textOf(second).includes("孤海外补画板"), "kit.level 的中文标签查表查出来了（OUTPAINT_FORM_KIT_LEVEL_LABELS）");
	/* 这里原本是「board.notes 那一行在 + 文案原样显示」两条。0.9.1 需求②-① 把说明类文字默认收起来，
	   于是同样的证明搬到 §3d（开发模式）去钉 —— 【不是删掉证明】：那句服务端真话必须仍然能到达用户界面，
	   只是开关在开发模式那一侧。§3 上方钉的是默认视图里它确实不在。 */
	eq(withAttr(second, "data-outpaint-retry").length, 0, "board 成功 ⇒ 不给「重试」按钮");
	eq(withAttr(second, "data-outpaint-src-broken").length, 0, "srcBroken 判定走的是真 assetMediaBrokenOf ⇒ 这一路不该标记原图读不进");
}

 /* ---------- §3e t6 F-05：真原图读不进来（②-四 后半句「加载失败有兜底文字」的渲染级端到端） ----------
    纯函数层早就把 onError/onLoad 全生命周期钉过（夹具那组现切真 assetMediaBrokenOf），但渲染级只有反向钉
    （正常路径 src-broken ×0 / retry ×0）—— §3c 那一枚 retry 是 board 400 那一路给的，替不了这一路。
    这里把一次真实失败当场跑完：img 报错 ⇒ 原图换占位文字、状态行给真话、重试放行、ghost 那层也不留破图。 */
section("3e. 原图 <img> 报错 ⇒ 占位文字 + 状态行真话 + 重试放行 + ghost 不留破图");
{
	const live = await renderFullCard(REGION_SRC);
	const liveImg = withAttr(live.second, "data-outpaint-source-img")[0];
	ok(liveImg, "F-05 前置：正常路径下原图那块确实是 <img>（这一节才有东西可弄坏）");
	liveImg.props.onError({});
	const brokenFrame = live.instance.harness.pass(cardRoot(live.instance.api));
	eq(live.instance.harness.errors.length, 0, "F-05) 一次图片加载失败不该落进错误边界（卡片自己有兜底）");
	eq(withAttr(brokenFrame, "data-outpaint-source-img").length, 0, "F-05) 报错之后 stage 里那张 <img> 撤掉了（不是一张挂在页面上的破图）");
	const placeholder = flatten(withAttr(brokenFrame, "data-outpaint-source-box")[0] ?? brokenFrame).filter((node) => node.text === "原图");
	ok(placeholder.length >= 1, `F-05) 那块换成「原图」占位文字（②-四 要的兜底文字，不是白色空块）：${placeholder.length} 处`);
	eq(withAttr(brokenFrame, "data-outpaint-src-broken").length, 1, "F-05) 状态行出现「原图读不进」那句（srcBroken 走的是真 assetMediaBrokenOf，不是测试桩）");
	ok(textOf(brokenFrame).includes("原图在磁盘上已经变了或不在原位"), "F-05) 那句是真话：说清是文件变了/不在原位，而不是含糊的「加载失败」");
	eq(withAttr(brokenFrame, "data-outpaint-retry").length, 1, "F-05) 这一路给出「重试」入口（§3 钉的是成功路径下它不该出现，这里钉失败路径下必须在）");
	eq(withAttr(brokenFrame, "data-outpaint-source-ghost-img").length, 0, "F-05) ghost 层底下那张同源图也撤掉（同一张票读不回，不留两处破图）");
	eq(withAttr(brokenFrame, "data-outpaint-canvas").length, 1, "F-05) 预览画布本身还在（兜底是把那块换掉，不是把整个预览撤掉）");
	eq(withAttr(brokenFrame, "data-outpaint-source-box").length, 1, "F-05) 原图那块的位置/尺寸仍在（四边拖拽语义没因为图坏了就消失）");
	/* 兜底之后卡片仍要能用：重试按钮点得动，且点它会重新走一次 board 取数。
	   这里要 pass 两轮：点重试只是把 boardTick 推进，effect 是在【下一次渲染】里跑的
	   （它顺带把 srcBrokenMap 清掉并重取 board），那一帧里 board 还在 loading、旧账也还看得见
	   —— 真 React 也一样是这一帧读旧值，所以断言要看再下一帧。 */
	const retryBtn = withAttr(brokenFrame, "data-outpaint-retry")[0];
	eq(typeof (retryBtn ? retryBtn.props.onClick : undefined), "function", "F-05) 重试按钮挂了点击动作");
	retryBtn.props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 0));
	live.instance.harness.pass(cardRoot(live.instance.api));
	await new Promise((resolve) => setTimeout(resolve, 0));
	const retriedFrame = live.instance.harness.pass(cardRoot(live.instance.api));
	eq(live.instance.harness.fetchCalls.length, 2, "F-05) 点重试确实重新取了一次 board（不是只把文字擦掉装没事）");
	eq(withAttr(retriedFrame, "data-outpaint-source-img").length, 1, "F-05) 重新取回之后原图又渲出来了（effect 那一趟把旧账清了，不是一坏永坏）");
	eq(withAttr(retriedFrame, "data-outpaint-src-broken").length, 0, "F-05) 取回之后那句「读不进」也撤掉（状态不残留）");
	eq(live.instance.harness.errors.length, 0, "F-05) 整条失败—兜底—重试的路径上没有未捕获错误");
}

/* 通用现场：渲一遍 → 等 board 的 promise 链跑完 → 再渲一遍看回填（args 与 response 都由调用方给）。 */
const renderBoardCard = async (opts) => {
	const instance = instantiate(opts.regionSrc ?? REGION_SRC, {
		fetch: () => Promise.resolve(opts.response),
	});
	const props = { block: blockOf(opts.args), sessionId: "sess-1", cwd: "" };
	const first = instance.harness.pass(h(instance.api.ComfyOutpaintFormCardSafe, props));
	await new Promise((resolve) => setTimeout(resolve, 0));
	const second = instance.harness.pass(h(instance.api.ComfyOutpaintFormCardSafe, props));
	return { instance, first, second };
};

/* ---------- §3b 首帧占位表（t12 落地之后的新现实：board 路由也走 lenient） ---------- */
section("3b. 首帧占位表：模型只给 image、四边全空 → lenient board 回 200 + 空表占位，预览表照样立起来");
{
	/* 这正是 t12（lib/routes/outpaint.js:571 给 board 路由也传 lenient:true）之后的首帧：以前这里被内核
	   的严格校验打 400，预览表根本立不起来。占位表那句措辞归服务端所有（lib/outpaint.js:1437-1438，
	   现势写的是「按四边全 0（等于不扩）出一张空表占位…这不是建议参数…run 路仍要求显式四边」），
	   本套件【不钉那份措辞】—— 服务端改文案不该让客户端测试红；钉的是客户端这条契约：
	   开发模式下 board.notes 必须原样、按「；」拼给用户（用户什么都没填时，那张表要诚实，不装作给了建议参数）；
	   0.9.1 需求②-① 之后这一行默认收起，所以同一份 payload 另外渲一档不带 debug 的，钉它「只是收起、不是被删」。 */
	const notes = ["按四边全 0（等于不扩）出一张空表占位（SENTINEL-措辞归服务端拥有）", "缺省挑中的条目：flux-outpaint（SENTINEL-第二条）"];
	const placeholderPayload = {
		workflow: "flux-outpaint",
		workflowDefaulted: true,
		source: { name: "in.png", width: 1024, height: 768, url: "/comfyui/assets/raw?path=assets/in.png&sig=abc" },
		kit: { detected: false, level: "none" },
		padRule: { min: -3000, max: 3000 },
		limits: { marginAbs: 3000, maxSingleSideCrop: 4096 },
		notes,
		padColor: "#7f7f7f",
	};
	const { instance, second } = await renderBoardCard({
		// 模型只给了原图：preview / mode / 四边一概没给；debug 是为了让 notes 那一行渲出来（0.9.1 起它默认收起）。
		args: { image: "assets/in.png", workflow: "", debug: true },
		response: { ok: true, status: 200, json: async () => placeholderPayload },
	});
	eq(instance.harness.errors.length, 0, "占位表这一路没有任何错误落进边界");
	ok(!textOf(second).includes("扩图预览表渲染失败"), "首帧不出现边界兜底文案（t3 之前这里先 ReferenceError，t12 之前这里先 400）");
	ok(!textOf(second).includes("原图 / 画板读取失败"), "占位表里 source.width>0 ⇒ 走 ready，不该出现 error 兜底文本");
	eq(withAttr(second, "data-outpaint-retry").length, 0, "首帧占位表不给「重试」按钮（它不是错误态）");
	eq(withAttr(second, "data-outpaint-preview-flag").length, 0, "args 里没有 preview ⇒ 旗标行不渲（旗标只认 preview=true，:10593）");
	eq(withAttr(second, "data-outpaint-mode").length, 4, "四档模式选择器都在 ⇒ 那张表真的立起来了（首帧不再空白）");
	const notesNodes = withAttr(second, "data-outpaint-board-notes");
	eq(notesNodes.length, 1, "board.notes 那一行渲出来了（:10751-10752）");
	ok(textOf(second).includes(notes[0]), "服务端那句占位提示原样到达用户界面（客户端不改写、不吞）");
	ok(textOf(second).includes(notes[1]), "第二条 note 也在");
	ok(textOf(second).includes(`${notes[0]}；${notes[1]}`), "多条 notes 按「；」拼（join 是那句 join，钉住它别变成丢条目）");
	/* 0.9.1 需求②-① 之后，这一行默认不渲 ⇒ 上面那三条证明挂在 debug 那一档；这里补另一档：
	   同一份 payload、不带 debug ⇒ 一行都不出现。两档都钉住，才不至于把「默认隐藏」写成「偷偷删掉」。 */
	const devOff = await renderBoardCard({
		args: { image: "assets/in.png", workflow: "" },
		response: { ok: true, status: 200, json: async () => placeholderPayload },
	});
	eq(withAttr(devOff.second, "data-outpaint-board-notes").length, 0, "②-①) 不带 debug ⇒ 占位表那两句话不出现（默认视图只剩控件与预览）");
	ok(!textOf(devOff.second).includes(notes[0]), "②-①) 默认视图里那句占位提示不出现（t10 真机验收按这一条对照）");
	eq(devOff.instance.harness.errors.length, 0, "②-①) 默认那一档同样没有任何错误落进边界");
	ok(textOf(devOff.second).includes("flux-outpaint"), "②-①) 收起 notes 不影响标题那行的条目名（workflowDefaulted 那句真话还在原处说）");
	const kitNodes = withAttr(second, "data-outpaint-kit");
	eq(kitNodes.length ? kitNodes[0].props["data-outpaint-kit"] : undefined, "missing", "kit.detected=false ⇒ 那一行标 missing（首帧没画板就要说实话）");
	eq(withAttr(second, "data-outpaint-crop").length, 0, "四边全 0 ⇒ 没有裁剪（crop）行");
	ok(textOf(second).includes("flux-outpaint"), "标题右侧显示服务端缺省挑中的条目名（workflowDefaulted 那句真话有处可说）");
}

/* ---------- §3c 服务端 400（坏四边值）→ 卡片自己的 error 分支 ---------- */
section("3c. 坏四边值 → board 回 400：卡片走【自己的】error 分支，并把服务端那句真话显示出来");
{
	const serverReason = "四边必须给齐（left / right / top / bottom），这次 left 不是数";
	const { instance, second } = await renderBoardCard({
		args: { image: "assets/in.png", mode: "pixels", padsPx: { left: "abc", right: 128, top: 128, bottom: 128 } },
		response: { ok: false, status: 400, json: async () => ({ error: serverReason }) },
	});
	/* 分工要说清：路由 400 走的是卡片自己的 error 分支（board.status="error" + 重试按钮，:10259-10265 / :10737-10750），
	   【不是】ErrorBoundary；__dshComfyOutpaintCardError 只在渲染本身抛错时才写（§4 与 §5 测那条）。 */
	eq(instance.harness.errors.length, 0, "400 不是渲染异常 ⇒ 没有东西落进 ErrorBoundary");
	eq(instance.harness.windowStub.__dshComfyOutpaintCardError, undefined, "诊断槽 __dshComfyOutpaintCardError 保持干净（400 归 error 分支管，不归边界管）");
	ok(!textOf(second).includes("扩图预览表渲染失败"), "400 这一路不出现边界兜底文案");
	eq(withAttr(second, "data-outpaint-retry").length, 1, "错误态给一个「重试」按钮（:10744 那个条件）");
	ok(textOf(second).includes(serverReason), "服务端 sendError 的中文原因原样显示（:10242-10251 那段「非 2xx 也读 body」）");
	eq(withAttr(second, "data-outpaint-board-notes").length, 0, "400 的 body 里没有 notes ⇒ 不凭空渲一行空 note");
	eq(instance.harness.fetchCalls.length, 1, "两遍渲染只发一次请求（错误态不自动刷屏重试）");
}

/* ---------- §3d 开发模式（0.9.1 需求②-① 的另一半）：notes / 长解释句 / 视角读数回来，几何一个字都不变 ---------- */
section("3d. 开发模式：debug=true 时那些说明文字原样回来，且渲染出来的几何与默认视图逐像素一致");
{
	const dev = await renderBoardCard({
		args: { ...FULL_ARGS, debug: true }, // debug 与 preview 是两枚独立旗标（outpaintFormDevModeOf 只认 debug）
		response: { ok: true, status: 200, json: async () => BOARD_PAYLOAD },
	});
	const plain = await renderBoardCard({
		args: { ...FULL_ARGS },
		response: { ok: true, status: 200, json: async () => BOARD_PAYLOAD },
	});
	eq(dev.instance.harness.errors.length, 0, "开发模式那一路没有错误落进边界");
	eq(withAttr(dev.second, "data-outpaint-board-notes").length, 1, "②-①) 开发模式下 board.notes 那一行回来了（§3 钉默认不渲，这里钉它只是被收起来、不是被删）");
	ok(textOf(dev.second).includes("缺省挑中的条目：flux-outpaint"), "②-①) 服务端那句真话在开发模式下一字不改地到达用户界面");
	ok(textOf(dev.second).includes("改哪一行就用那一行那一档"), "②-①) 那段档位口径的长解释句也只在开发模式下出现（t7 F-02b：钉新句里的稳定片段，旧句「置灰」那半句已随取消切档作废）");
	eq(withAttr(dev.second, "data-outpaint-view-debug").length, 1, "②-①) 视角 debug 读数（内容尺寸 / fit / 平移）只在开发模式下出现");
	eq(withAttr(plain.second, "data-outpaint-view-debug").length, 0, "②-①) 同一次渲染里，不带 debug 就没有这条读数");
	/* t6 F-02 的另一半：开发模式下那条长句【原样】回来，而且两种模式下这一行都只有一枚元素
	   （摘掉 devMode 判断 ⇒ 要么两枚都渲、要么 full 那枚拿不到 ⇒ 下面必红，就是 captain 要的反向变异）。 */
	const devHints = withAttr(dev.second, "data-outpaint-hint");
	eq(devHints.length, 1, "F-02) 开发模式下这一行仍然只有一枚说明元素（不是长短两句并排）");
	eq(devHints[0] ? devHints[0].props["data-outpaint-hint"] : undefined, "full", "F-02) 开发模式那一枚是完整版（值 full，与 §3 的 short 成对；把 devMode 判断摘掉这一条就红）");
	const devHintText = textOf(devHints[0] ?? null);
	ok(devHintText.length > 100, `F-02) 完整口径句在开发模式下确实回来了（${devHintText.length} 字，比默认那句长得多）`);
	/* t7 F-02c：防漂移的负钉。「置灰」在 0.9.1 是假话 —— 取消切档之后没有任何一行输入被 disabled，
	   而开发模式恰恰是第一眼读到它的地方（真机验收会开 debug）。把那句改回去 ⇒ 这三枚一起红。 */
	ok(!devHintText.includes("置灰"), "F-02c) 开发模式那段解释里不许出现「置灰」（四行输入同时可改，这个词就是假话）");
	ok(!textOf(dev.second).includes("置灰"), "F-02c) 整张卡在开发模式下也不出现「置灰」（说明句以外的位置也不行）");
	ok(!textOf(plain.second).includes("置灰"), "F-02c) 默认视图同样不出现「置灰」");
	/* t17 F-07：这句是给人读的，里头不该出现我们内部的任务号。上一版写着「t16 起…」，用户在 GUI 里
	   看不出那是什么（卡片其它地方一律写「0.9.1 起」）。注意口径说明那枚的元素标记是
	   data-outpaint-dev-hint，跟 §3/§3d 一直在测的拖拽提示（data-outpaint-hint）是两枚不同的东西——
	   第一版我把这两枚钉挂到了拖拽提示上，结果把 t16 放回口径说明，card-render 照样全绿（实测到的
	   空转，跟 t15/t17 那两条同类）。所以这里既钉那一枚本身，也整卡兜一遍。 */
	const devExplains = withAttr(dev.second, "data-outpaint-dev-hint");
	eq(devExplains.length, 1, "t17 F-07) 开发模式下那段「四行都能改 + 服务端怎么算」的口径说明有一枚（data-outpaint-dev-hint）");
	const devExplainText = textOf(devExplains[0] ?? null);
	ok(devExplainText.includes("改哪一行就用那一行那一档"), "t17 F-07) 钉对了那枚：它的开头就是 t15 F-02 改写后的那句（不是拖拽提示）");
	eq(/t\d{1,2}\s*起/.test(devExplainText), false, "t17 F-07) 口径说明里没有内部任务号（把「t16 起」放回去 ⇒ 这条与 fixture 那两条一起红）");
	ok(devExplainText.includes("0.9.1 起"), "t17 F-07) 版本口径统一写「0.9.1 起」（与卡片其它处一致）");
	eq(/t\d{1,2}\s*起/.test(textOf(dev.second)), false, "t17 F-07) 整张卡（开发模式）的可见文案里没有任何任务号字样");
	eq(/t\d{1,2}\s*起/.test(textOf(plain.second)), false, "t17 F-07) 默认视图同样没有");
	for (const phrase of ["命中区在光标变成", "这些手柄不可见", "等比缩放原图大小（同步", "落点按「像素吸附」阈值对齐"]) {
		ok(devHintText.includes(phrase), `F-02) 长句里那句在开发模式下原样在：${phrase}（默认态收起 ≠ 文案被删）`);
	}
	ok(!textOf(plain.second).includes("命中区在光标变成"), "F-02) 对照组：同一份 payload、不带 debug ⇒ 长句措辞仍然 ×0（开关确实只管说不说）");
	/* 开关只管「说不说」，不许管「怎么画」：两遍的预览几何必须逐像素一致。 */
	for (const attr of ["data-outpaint-frame", "data-outpaint-stage", "data-outpaint-source-box", "data-outpaint-view-layer", "data-outpaint-canvas"]) {
		const a = JSON.stringify((withAttr(dev.second, attr)[0] ?? {}).style ?? null);
		const b = JSON.stringify((withAttr(plain.second, attr)[0] ?? {}).style ?? null);
		eq(a, b, `②-①) ${attr} 的 style 在两种模式下完全一致（隐藏解释句不许改变任何一层画布的尺寸）`);
	}
	eq(dev.instance.harness.fetchCalls.length, 1, "②-①) 开发模式不多要一次 board 数据（同一份 payload，一次请求）");
}

/* ---------- §7 视角动作（0.9.1 需求②-二/三）：现点一次、现拖一次，看画布与读数怎么变 ----------
   这套 React 桩的 useState 把值存进跨 pass 的槽里，所以「点一下 → 再 pass 一遍」就是真 React 里
   setState 之后的那一帧。这一节要证明的是：视角三值只动画布，不动扩图几何，也一次请求都不发。 */
section("7. 视角动作：＋/－/复位 只改视角（图与网格一起缩放）、拖空白平移、全程零扩图请求");
{
	const instance = instantiate(REGION_SRC, {
		fetch: () => Promise.resolve({ ok: true, status: 200, json: async () => BOARD_PAYLOAD }),
	});
	const pass = () => instance.harness.pass(cardRoot(instance.api));
	pass();
	await new Promise((resolve) => setTimeout(resolve, 0));
	const base = pass();
	await new Promise((resolve) => setTimeout(resolve, 0));
	const styleOf = (tree, attr) => {
		const node = withAttr(tree, attr)[0];
		return node ? node.props.style : null;
	};
	const px = (value) => Number(String(value).replace("px", ""));
	const readout = (tree) => textOf(withAttr(tree, "data-outpaint-view-readout")[0] ?? null);
	/* 预览里的模型几何读数（目标画布 / latent / 四边）：这一串不变 ⇒ 扩图参数一个都没被动过。 */
	const geoText = (tree) => {
		const hit = /目标画布 [^·]+ · latent [^·]+/.exec(textOf(tree));
		return hit ? hit[0] : "";
	};
	const baseGeo = geoText(base);
	ok(baseGeo.includes("目标画布"), `基线：从卡上读出几何读数行（${baseGeo}）`);
	eq(readout(base), "视角 100%", "基线：默认视角 100%");
	// 1) 放大一档
	const inBtn = withAttr(base, "data-outpaint-view").find((node) => node.props["data-outpaint-view"] === "in");
	inBtn.props.onClick();
	const zoomed = pass();
	eq(readout(zoomed), "视角 125%", "②-三) 点 ＋ ⇒ 视角 125%（单步 ×1.25）");
	eq(styleOf(zoomed, "data-outpaint-canvas").backgroundSize, "25px 25px, 125px 125px", "②-二) 网格格距同步 ×1.25 ⇒ 网格随视角缩放，不是钉在壳上的背景");
	eq(px(styleOf(zoomed, "data-outpaint-view-layer").width), Math.round(px(styleOf(base, "data-outpaint-view-layer").width) * 1.25), "②-二) 视角层同步放大（层里每一块都跟着走）");
	eq(px(styleOf(zoomed, "data-outpaint-stage").width), Math.round(px(styleOf(base, "data-outpaint-stage").width) * 1.25), "②-二) 目标框等比放大");
	eq(px(styleOf(zoomed, "data-outpaint-source-box").width), Math.round(px(styleOf(base, "data-outpaint-source-box").width) * 1.25), "②-二) 原图块等比放大（与目标框同一系数，不成椭圆）");
	/* 「等比缩放画布内图像」这一句要看的是 <img> 本身，不是它的容器：两块真图都得跟着视角走。 */
	const imgStyle = (tree, attr) => {
		const node = withAttr(tree, attr)[0];
		return node ? node.props.style : null;
	};
	eq(px(imgStyle(zoomed, "data-outpaint-source-img").width), Math.round(px(imgStyle(base, "data-outpaint-source-img").width) * 1.25), "②-二) stage 里那张原图本身也 ×1.25（图不是钉在容器里的定尺寸位图）");
	eq(px(imgStyle(zoomed, "data-outpaint-source-ghost-img").width), Math.round(px(imgStyle(base, "data-outpaint-source-ghost-img").width) * 1.25), "②-二/四) ghost 里那张原图同步缩放（两层不会zoom 之后错开）");
	eq(imgStyle(zoomed, "data-outpaint-source-img").objectFit, imgStyle(base, "data-outpaint-source-img").objectFit, "②-二) 缩放不改 objectFit（fill 一直是 fill，别在放大时偷偷变成 contain 留白）");
	eq(geoText(zoomed), baseGeo, "②-三) 放大后卡上的扩图读数一字不变（目标画布 / latent 都没动 ⇒ ＋ 只改视角）");
	// 2) 缩小一档回到 100%
	const outBtn = withAttr(zoomed, "data-outpaint-view").find((node) => node.props["data-outpaint-view"] === "out");
	outBtn.props.onClick();
	const shrunk = pass();
	eq(readout(shrunk), "视角 100%", "②-三) 点 － ⇒ 回到 100%（×1.25 与 ÷1.25 严格互逆，不靠累计误差）");
	eq(styleOf(shrunk, "data-outpaint-canvas").backgroundSize, "20px 20px, 100px 100px", "②-二) 网格格距也回到 20px");
	// 3) 放大两档再复位
	withAttr(shrunk, "data-outpaint-view").find((node) => node.props["data-outpaint-view"] === "in").props.onClick();
	const z2a = pass();
	withAttr(z2a, "data-outpaint-view").find((node) => node.props["data-outpaint-view"] === "in").props.onClick();
	const z2b = pass();
	eq(readout(z2b), "视角 156%", "②-三) 连点两次 ⇒ 1.25²≈1.5625 → 156%（读数按整数百分比走）");
	withAttr(z2b, "data-outpaint-view").find((node) => node.props["data-outpaint-view"] === "reset").props.onClick();
	const reset = pass();
	eq(readout(reset), "视角 100%", "②-三) 「复位视角」回到默认缩放");
	eq(styleOf(reset, "data-outpaint-canvas").backgroundSize, "20px 20px, 100px 100px", "②-三) 复位后网格回到基准格距");
	ok(String(styleOf(reset, "data-outpaint-view-layer").transform).includes("calc(-50% + 0px)"), "②-三) 复位把平移也归零 ⇒ 配合 50% 就是居中，不需要实测视口宽");
	eq(geoText(reset), baseGeo, "②-三) 复位视角同样不改任何扩图读数");
	// 4) 拖画布空白 = 平移视角
	const fakeCanvas = { clientWidth: 100, clientHeight: 100, setPointerCapture: () => {}, releasePointerCapture: () => {} };
	const panEvent = (x, y) => ({ clientX: x, clientY: y, pointerId: 7, currentTarget: fakeCanvas, stopPropagation: () => {}, preventDefault: () => {} });
	withAttr(reset, "data-outpaint-canvas")[0].props.onPointerDown(panEvent(200, 200));
	const panDown = pass();
	eq(styleOf(panDown, "data-outpaint-canvas").cursor, "grabbing", "②-三) 按下画布时光标变 grabbing（拖的就是画布自己，不是里面某块）");
	withAttr(panDown, "data-outpaint-canvas")[0].props.onPointerMove(panEvent(230, 190));
	const panMoved = pass();
	eq(styleOf(panMoved, "data-outpaint-canvas").backgroundPosition, "30px -10px", "②-二/三) 拖 30/−10 ⇒ 网格跟着平移（backgroundPosition 就是平移量，网格与内容不会脱开）");
	const movedTransform = String(styleOf(panMoved, "data-outpaint-view-layer").transform);
	ok(movedTransform.includes("30px") && movedTransform.includes("-10px"), `②-三) 视角层同一趟平移：${movedTransform}`);
	eq(geoText(panMoved), baseGeo, "②-三) 平移也不改任何扩图读数（拖空白不是拖内容）");
	// 5) 平移钳位：内容比视口大才允许拖，且不许把内容整块拖出视野
	const layerBox = styleOf(panMoved, "data-outpaint-view-layer");
	const limitX = (px(layerBox.width) - 100) / 2;
	const limitY = (px(layerBox.height) - 100) / 2;
	ok(limitX > 0 && limitY > 0, `这一张的内容（${layerBox.width}×${layerBox.height}）比假视口 100×100 大 ⇒ 允许平移的范围 ${limitX}×${limitY}px`);
	withAttr(panMoved, "data-outpaint-canvas")[0].props.onPointerDown(panEvent(0, 0));
	const panAgain = pass();
	withAttr(panAgain, "data-outpaint-canvas")[0].props.onPointerMove(panEvent(9999, -9999));
	const panClamped = pass();
	eq(styleOf(panClamped, "data-outpaint-canvas").backgroundPosition, `${limitX}px ${-limitY}px`, "②-三) 往死里拖也只到 (内容−视口)/2 ⇒ 内容不会被整块推出视野（outpaintPanClampOf 现算的边界）");
	withAttr(panClamped, "data-outpaint-canvas")[0].props.onPointerUp(panEvent(9999, -9999));
	const panUp = pass();
	eq(styleOf(panUp, "data-outpaint-canvas").cursor, "grab", "②-三) 抬手后光标回到 grab（pan 生命周期干净，没有悬挂状态）");
	// 6) 全程：一次 board 请求，零次 run 请求
	eq(instance.harness.fetchCalls.length, 1, "②-三) 这一整段（点三次视角按钮 + 两次拖动）只发过最初那一次 board 请求");
	ok(!instance.harness.fetchCalls.some((url) => String(url).includes("/comfyui/outpaint/run")), "②-三) 视角动作一次都没打 /comfyui/outpaint/run（不发扩图参数，机器可查）");
	eq(instance.harness.errors.length, 0, "视角这一路没有任何错误落进边界");
	/* ---------- 7) t6 F-04：动过视角再提交，body 里既不能有视角三值、也不能间接漏进去 ----------
	   这条以前只有字符串钉（夹具那组「没有 setDraft/patch 带 zoom/panX/panY」）。t6 的变异 A 证明它不承重：
	   在提交那行把 {zoom,panX,panY} 拼进 body，本套件照样 317/317 绿 ⇒ 必须在现场把提交本身跑一遍。
	   顺序要紧：这一步之前本实例只点过视角按钮 + 拖过画布空白（没拖过内容），draft 与对照组应当完全一致。 */
	const submitBtn = nodes(panUp).find((node) => node.tag === "button" && /生成扩图|扩图执行中/.test(textOf(node)));
	ok(submitBtn, "F-04 前置：卡上有那颗提交按钮");
	eq(submitBtn ? submitBtn.props.disabled : undefined, false, "F-04 前置：提交按钮此刻是可点的（disabled 由 submitting/blocked 决定，这里两者都不成立）");
	await submitBtn.props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 0));
	pass();
	eq(instance.postCalls.length, 1, "F-04) 这一次提交只发一个 run 请求");
	const viewBody = instance.postCalls[0].body;
	const viewKeys = Object.keys(viewBody).sort();
	ok(viewKeys.every((key) => KERNEL.OUTPAINT_RUN_FIELDS.includes(key)), `F-04) 拖过视角再提交，body 的键集合仍 ⊆ 服务端白名单 OUTPAINT_RUN_FIELDS（实得 ${viewKeys.join(",")}）`);
	ok(!/zoom|panX|panY|view|viewport/i.test(viewKeys.join("|")), `F-04) body 里找不到视角的任何痕迹（变异 A —— 把视角拼进 body —— 就是被这一条拦下）：${viewKeys.join(",")}`);
	/* 对照组：另一份实例，从头到尾没碰过视角 ⇒ 同一份参数提交出的 body 必须逐键逐值相同。
	   只查键名堵不住「视角值绕道 draft 漏进去」，所以这里比的是整个 body 的序列化结果。 */
	const control = instantiate(REGION_SRC, { fetch: () => Promise.resolve({ ok: true, status: 200, json: async () => BOARD_PAYLOAD }) });
	const controlPass = () => control.harness.pass(cardRoot(control.api));
	controlPass();
	await new Promise((resolve) => setTimeout(resolve, 0));
	const controlFrame = controlPass();
	const controlSubmit = nodes(controlFrame).find((node) => node.tag === "button" && /生成扩图|扩图执行中/.test(textOf(node)));
	ok(controlSubmit, "F-04 对照组：这份实例上也有提交按钮");
	await controlSubmit.props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 0));
	controlPass();
	eq(control.postCalls.length, 1, "F-04 对照组：它也只发一个 run 请求");
	eq(JSON.stringify(viewBody), JSON.stringify(control.postCalls[0].body), "F-04) 动过视角的实例与没动视角的实例，提交的 body 逐键逐值一致 ⇒ 视角三值既没直接进 body，也没绕道改到任何模型字段");
	eq(JSON.stringify(viewBody.padsPx), JSON.stringify(FULL_ARGS.padsPx), `F-04) 四边像素原样是卡上带进来的那份（${JSON.stringify(viewBody.padsPx)}）`);
	for (const key of ["scale", "snap", "count", "mode"]) ok(key in viewBody, `F-04) body 里 ${key} 仍在（视角动作没把既有字段挤掉）`);
	eq(instance.harness.fetchCalls.length, 1, "F-04) 提交走的是 jsonPostStatus，没有多出第二个取数通道（board 仍只有那一次）");
	/* ---------- 8) t6 F-03：两种拖互不打架（摘掉 beginDrag 里的 stopPropagation 必须红） ----------
	   t6 的变异 H：删掉那 24 字节（event.stopPropagation()）⇒ 317/317 全绿。这一节没有 DOM，事件不会自己冒泡，
	   所以「冒泡」由测试模拟：chainTo 从渲染树里数出从命中块往外的层序，bubble 按这一串依次送同一个事件，
	   谁的 stopPropagation 喊了停就不再往外送。摘掉那一行 ⇒ 画布的 beginPan 也接到同一次按下 ⇒ 下面全红。 */
	withAttr(panUp, "data-outpaint-view").find((node) => node.props["data-outpaint-view"] === "reset").props.onClick();
	const recentered = pass();
	eq(styleOf(recentered, "data-outpaint-canvas").backgroundPosition, "0px 0px", "F-03 前置：复位把平移归零，下一步才有「不许再动」的基准");
	const chainTo = (tree, attr) => {
		let found = null;
		const walk = (node, ancestors) => {
			if (found || !node) return;
			if (Array.isArray(node)) {
				for (const child of node) walk(child, ancestors);
				return;
			}
			const here = node.tag ? ancestors.concat([node]) : ancestors;
			if (node.props && attr in node.props) {
				found = here.slice().reverse();
				return;
			}
			if (node.children) for (const child of node.children) walk(child, here);
		};
		walk(tree, []);
		return found ?? [];
	};
	const bubEvent = (x, y, id) => {
		const event = { clientX: x, clientY: y, pointerId: id === undefined ? 11 : id, currentTarget: fakeCanvas, preventDefault: () => {}, stopped: false };
		event.stopPropagation = () => {
			event.stopped = true;
		};
		return event;
	};
	const bubble = (chain, handler, event) => {
		for (const node of chain) {
			const fn = node && node.props ? node.props[handler] : undefined;
			if (typeof fn === "function") fn(event);
			if (event.stopped) return true;
		}
		return false;
	};
	const bodyChain = chainTo(recentered, "data-outpaint-source-box");
	ok(bodyChain.length >= 3, `F-03 前置：从原图块往外数得出 ${bodyChain.length} 层（原图块 → 目标框 → 视角层 → 画布）⇒ 冒泡按这一串依次送`);
	ok(bodyChain.some((node) => "data-outpaint-canvas" in (node.props ?? {})), "F-03 前置：这一串最外一层就是画布（beginPan 挂在那层，接住了就会平移）");
	const geoBeforeBodyDrag = geoText(recentered);
	const downEvent = bubEvent(300, 300);
	eq(bubble(bodyChain, "onPointerDown", downEvent), true, "F-03) 原图块那次按下在途中被截住，事件到不了画布那层");
	const bodyDown = pass();
	eq(styleOf(bodyDown, "data-outpaint-canvas").cursor, "grab", "F-03) 按在原图块上时画布光标不变 grabbing ⇒ beginPan 没接到这次按下（摘掉 stopPropagation 这一条立刻红）");
	const movedEvent = bubEvent(420, 300);
	eq(bubble(bodyChain, "onPointerMove", movedEvent), true, "F-03) 拖动过程中每一次 move 同样只被内容那层接住");
	const bodyMoved = pass();
	eq(styleOf(bodyMoved, "data-outpaint-canvas").backgroundPosition, "0px 0px", "F-03) 横拖原图 120px ⇒ 画布 backgroundPosition 仍是 0px 0px（平移那位没记账：两种拖各管各的）");
	/* 这套 React 桩的 requestAnimationFrame 只发号不回调 ⇒ 中途帧只记 dx/dy、不写模型，
	   模型落在 endDrag 那一帧（真浏览器同理：rAF 合并中途帧，落地的也是抬手那一帧）。这条先钉住，
	   免得下面的「中途帧没改读数」被误读成拖拽没生效。 */
	eq(geoText(bodyMoved), geoBeforeBodyDrag, "F-03 前置：中途帧确实还没改模型（rAF 桩不回调 ⇒ 落地看抬手那一帧）");
	const upEvent = bubEvent(420, 300);
	eq(bubble(bodyChain, "onPointerUp", upEvent), true, "F-03) 抬手也被内容层截住（endDrag 之后模型才落地）");
	const bodyUp = pass();
	eq(styleOf(bodyUp, "data-outpaint-canvas").backgroundPosition, "0px 0px", "F-03) 抬手之后视图仍然没有平移（拖内容的整个生命周期都没漏给画布那边）");
	ok(geoText(bodyUp) !== geoBeforeBodyDrag, `F-03) 同一次拖动确实改了扩图读数，不是两边都没动：「${geoBeforeBodyDrag}」→「${geoText(bodyUp)}」`);
	/* F-01 的时态钉：默认 invisible（§3 钉默认态），拖时才亮，抬手再回去。 */
	eq(styleOf(bodyUp, "data-outpaint-scale-handle").background, "transparent", "F-01 时态：没在拖 scale 时它是 transparent（§3 钉了默认态，这里钉「拖完回到默认态」）");
	const scaleChain = chainTo(bodyUp, "data-outpaint-scale-handle");
	ok(scaleChain.some((node) => "data-outpaint-canvas" in (node.props ?? {})), "F-01) scale 命中区也在画布那一串里面（它跟着视角走：style 的 left/top 出自 vg.ghost）");
	eq(bubble(scaleChain, "onPointerDown", bubEvent(500, 500, 12)), true, "F-01/F-03) 按在 scale 命中区上同样不外泄给画布（四种命中区同一口径）");
	const scaleDown = pass();
	eq(styleOf(scaleDown, "data-outpaint-scale-handle").background, "rgba(255,255,255,0.55)", "F-01) 真在拖 scale 时才临时亮起来（不可见 ≠ 没有反馈：命中区/光标/aria-label 见 §3）");
	eq(styleOf(scaleDown, "data-outpaint-scale-handle").borderColor, "rgba(255,255,255,0.75)", "F-01) 描边同样只在拖的时候出现（与三条尺寸框手柄同一时态写法）");
	eq(styleOf(scaleDown, "data-outpaint-canvas").backgroundPosition, "0px 0px", "F-01/F-03) 拖 scale 也没带动视图平移（同一层里第三种拖互不串）");
	eq(bubble(chainTo(scaleDown, "data-outpaint-scale-handle"), "onPointerUp", bubEvent(500, 500, 12)), true, "F-01) 抬手同样被截住");
	const scaleUp = pass();
	eq(styleOf(scaleUp, "data-outpaint-scale-handle").background, "transparent", "F-01) 抬手后又回到 transparent（不是常驻白块）");
	eq(instance.postCalls.length, 1, "F-03/F-01) 这一串拖动没有偷偷再发一次 run 请求");
	eq(instance.harness.errors.length, 0, "F-03/F-04 这一路没有任何错误落进边界");
}

/* ---------- §4 分支三：错误边界捕获路径 ---------- */
section("4. 分支三：卡片里同步炸 → ErrorBoundary 兜底 + window.__dshComfyOutpaintCardError");
{
	const boom = new Error("故意同步抛：board 请求没走通（测边界捕获）");
	const instance = instantiate(REGION_SRC, {
		fetch: () => {
			throw boom;
		},
	});
	const tree = instance.harness.pass(cardRoot(instance.api));
	const texts = textOf(tree);
	ok(texts.includes("扩图预览表渲染失败（已隔离，不影响对话）"), "兜底文案来自卡片自己的边界（:10109），不是别处的");
	ok(texts.includes("完整堆栈见 Console：__dshComfyOutpaintCardError"), "兜底 UI 给了诊断入口（:10111）");
	ok(texts.includes(boom.message), "兜底 UI 里显示的是真实错误文本");
	eq(instance.harness.errors.length, 1, "只接住一次（边界不重试、不刷屏）");
	eq(instance.harness.windowStub.__dshComfyOutpaintCardError, boom, "window.__dshComfyOutpaintCardError 存的就是那个错误真身（双下划线那个名字；postmortem 里写成单下划线是笔误）");
	eq(withAttr(tree, "data-comfyui-outpaint-card").length, 0, "卡片本体被隔离掉了（不是半张卡挂在页面上）");
	eq(withAttr(tree, "data-outpaint-preview-flag").length, 0, "旗标行随之消失（整棵子树不再执行）");
}

/* ---------- §5 反向自变异：证明这套网抓得住这一类缺陷 ---------- */
section("5. 反向自变异：只删掉 NOTE_STYLE 的定义（改内存里的切片，不动仓库文件）");
{
	const MUT = /const OUTPAINT_FORM_NOTE_STYLE\s*=\s*\{[^}]*\};/;
	/* 传 --src=<已删定义的副本> 时，源码里本就没有定义：这一节不用再变异，直接照原样求值。 */
	const alreadyMutated = !MUT.test(REGION_SRC);
	const mutatedSrc = alreadyMutated ? REGION_SRC : REGION_SRC.replace(MUT, "const OUTPAINT_FORM_NOTE_STYLE__REMOVED_BY_TEST = 1;");
	ok(alreadyMutated || mutatedSrc !== REGION_SRC, "变异锚点在切片里命中（锚点失效时这一节必须红，不许静默通过）");
	ok(!/const OUTPAINT_FORM_NOTE_STYLE\s*=/.test(mutatedSrc), "变异后切片里不再有 NOTE_STYLE 的定义");
	ok(/\.\.\.OUTPAINT_FORM_NOTE_STYLE/.test(mutatedSrc), "调用点保持原样（要留的就是「引用一个未定义标识符」那个现场）");
	/* 这里的 fetch 桩必须【不抛】：effect 在 return 之前跑，若它也抛，落进边界的第一个错误就不是
	   ReferenceError 了（§4 才是专门测「effect 里同步抛」的那一路）。 */
	const instance = instantiate(mutatedSrc, {
		fetch: () => Promise.resolve({ ok: true, status: 200, json: async () => BOARD_PAYLOAD }),
	});
	eq(typeof instance.api.ComfyOutpaintFormCard, "function", "变异后整段仍能求值 ⇒ 这不是语法错，是运行期 ReferenceError（夹具那种字符串钉正是看不见它）");
	let thrown = null;
	try {
		instance.api.getNoteStyle();
	} catch (error) {
		thrown = error;
	}
	ok(thrown instanceof ReferenceError, `直接取它就抛 ReferenceError（实得 ${thrown && thrown.constructor ? thrown.constructor.name : String(thrown)}）`);
	ok(/OUTPAINT_FORM_NOTE_STYLE/.test(String(thrown && thrown.message)), "错误文本点名那个常量（人一眼能定位）");
	const tree = instance.harness.pass(cardRoot(instance.api));
	const texts = textOf(tree);
	ok(texts.includes("扩图预览表渲染失败（已隔离，不影响对话）"), "删掉定义 ⇒ 渲染路径真的炸并被边界兜住（就是 0.9.0 P0-A 的现场）");
	eq(instance.harness.errors.length, 1, "这次渲染只落一个错误");
	ok(/OUTPAINT_FORM_NOTE_STYLE/.test(String(instance.harness.errors[0] && instance.harness.errors[0].message)), "落进边界的错误就是那个 ReferenceError");
	ok(instance.harness.windowStub.__dshComfyOutpaintCardError instanceof ReferenceError, "window.__dshComfyOutpaintCardError 里存的也是它");
	eq(withAttr(tree, "data-outpaint-preview-flag").length, 0, "变异之后旗标行渲不出来（对照 §3：真实源码里它必须渲出来）");
	/* 控制组：同一份 payload、【未被本节改动】的源码。未变异跑时它是「红只由删定义引起」的证据；
	   --src 传的就是已删定义的副本时，它必然同样落错（那时它退化成同一份源码的重复确认）。 */
	const control = await renderFullCard(REGION_SRC);
	if (alreadyMutated) {
		ok(control.instance.harness.errors.length > 0, "--src 传进来的就是删掉定义的副本 ⇒ 同一份源码的普通渲染也落错");
	} else {
		eq(control.instance.harness.errors.length, 0, "控制组（未变异）同一 payload 零错误 ⇒ §5 的红只由删定义引起");
		eq(withAttr(control.second, "data-outpaint-preview-flag").length, 1, "控制组旗标行在（变异是唯一变量）");
	}
}

/* ---------- §6 全文件 OUTPAINT_FORM_* 对账（引用 / 定义 一比一） ---------- */
section("6. 全文件 OUTPAINT_FORM_* 对账：被引用但未定义必须为 0");
{
	const names = [...new Set(CLIENT_SRC.match(/OUTPAINT_FORM_[A-Z0-9_]+/g) || [])];
	ok(names.length > 40, `全文件至少 40 个 OUTPAINT_FORM_* 标识符（实得 ${names.length}）`);
	const defined = (name) => new RegExp(`(?:const|let|var)\\s+${name}\\b`).test(CLIENT_SRC);
	const occurrences = (name) => CLIENT_SRC.split(name).length - 1;
	const undefinedRefs = names.filter((name) => occurrences(name) > 0 && !defined(name));
	eq(undefinedRefs.join(", "), "", "没有任何一个 OUTPAINT_FORM_* 是「被引用但未定义」（0.9.0 根因 A 的机器可查版，红一次就抓一次）");
	eq((CLIENT_SRC.match(/const OUTPAINT_FORM_NOTE_STYLE\s*=/g) || []).length, 1, "NOTE_STYLE 的定义恰好一处");
	eq((CLIENT_SRC.match(/\.\.\.OUTPAINT_FORM_NOTE_STYLE/g) || []).length, 1, "NOTE_STYLE 的 spread 恰好一处（就是 preview 旗标那一行）");
	ok(/"data-outpaint-preview-flag":\s*"true",\s*style:\s*\{\s*\.\.\.OUTPAINT_FORM_NOTE_STYLE/.test(CLIENT_SRC), "那一处 spread 确实挂在 preview 旗标行上（引用与用途没被挪走）");
	/* 0.9.0 那两枚「定义了但一次都没挂上」的死常量（recon §7.3 / backlog P3）在 0.9.1 里清了账：
	   画布壳那枚直接改建成 OUTPAINT_FORM_CANVAS_STYLE（同名变体只会再多一枚死的），
	   另一枚挂到了视角工具行上。所以从这一版起【不允许再有任何 OUTPAINT_FORM_* 是零引用的】——
	   这一条比原来的白名单严，也正是 recon §8.2 :511 想要的语义。 */
	const unused = names.filter((name) => defined(name) && occurrences(name) === 1);
	eq(unused.join(", "), "", "没有任何一个 OUTPAINT_FORM_* 是「定义了却没挂上」（0.9.0 的两枚历史遗留已清账）");
	eq(/OUTPAINT_FORM_PAD_LAYER_STYLE/.test(CLIENT_SRC), false, "PAD_LAYER_STYLE 整枚消失（改建为 CANVAS_STYLE；留个同名死常量等于没清账）");
	ok((CLIENT_SRC.match(/const OUTPAINT_FORM_PREVIEW_ROW_STYLE\s*=/g) || []).length === 1 && (CLIENT_SRC.match(/\.\.\.OUTPAINT_FORM_PREVIEW_ROW_STYLE|\bOUTPAINT_FORM_PREVIEW_ROW_STYLE\s*\}/g) || []).length > 0 && occurrences("OUTPAINT_FORM_PREVIEW_ROW_STYLE") > 1, "PREVIEW_ROW_STYLE 现在有引用点（视角工具行），不再是摆设");
}

/* ---------- §8 0.9.1 需求②-六/七/八/九：2x4 控件表（取消切档 / 三态 / 边标识 / 抽数一行 / 联动） ---------- */
section("8. 控件表：行标签不是控件、四行同时可用、三态只在被点之后、八个边标识按 wire 顺序、抽数单独一行");
{
	const { instance, second } = await renderFullCard(REGION_SRC);
	const ACTIVE = "var(--dsw-alias-brand-primary)";
	/* 两份 style 的【差异集合】口径：只列出不相同的键。合同第 3 条要求「初始态与非激活态一致、
	   激活态只把填充换掉」，所以合法差异最多 {background, color, fontWeight} 三项 —— 别只用
	   style.border 那一枚简写做对照（t7 F-03：往激活态加回 borderColor 时，只比 border 抓不到）。 */
	const ALLOWED_ACTIVE_DIFF = ["background", "color", "fontWeight"];
	const styleDiff = (a, b) => {
		const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
		return [...keys].filter((key) => String(a ? a[key] : undefined) !== String(b ? b[key] : undefined)).sort();
	};
	const noOutlineDiff = (active, idle, what) => {
		for (const key of ["border", "borderColor", "borderWidth", "borderStyle"]) {
			eq(String(active ? active.props.style[key] : undefined), String(idle ? idle.props.style[key] : undefined), `${what}：两态的计算后样式里【${key}】同值（往激活态加回描边差 ⇒ 这条红）`);
		}
		const diff = styleDiff(active ? active.props.style : null, idle ? idle.props.style : null);
		ok(diff.every((key) => ALLOWED_ACTIVE_DIFF.includes(key)), `${what}：两态 style 的差异只剩 ${ALLOWED_ACTIVE_DIFF.join("/")}，实得「${diff.join(",") || "（无差异）"}」`);
	};
	/* 1) 取消切档（合同第 1 条）：四个行标签既不是 button，也没有 onClick，还带 aria-disabled。 */
	const labels = withAttr(second, "data-outpaint-mode");
	eq(labels.length, 4, "四行标签都在（0.9.0 那条 ×4 的结构不变）");
	eq(labels.map((node) => (node ? node.props["data-outpaint-mode"] : "?")).join(","), "pixels,ratio,targetRatio,resolution", "四行顺序与 0.9.0 一致（两列的位置没被重排掉）");
	for (const node of labels) {
		const mode = node ? node.props["data-outpaint-mode"] : "?";
		eq(node.tag, "span", `行标签「${mode}」渲出来是 span：不是控件就是最硬的「点不动」（合同 1：无 button 语义）`);
		eq(node.props.onClick, undefined, `行标签「${mode}」没有 onClick：切档这个动作从界面上消失了，不用 disabled 去补救`);
		eq(node.props["aria-disabled"], "true", `行标签「${mode}」带 aria-disabled（读屏也知道它是标签不是开关）`);
		ok(styleOk(node.props.style), `行标签「${mode}」的 style 里没有 undefined`);
		/* t7 F-04a：span + 无 onClick + aria-disabled 之外，光标也得说真话。客户端 RADIO_STYLE 的
		   cursor 在 0.9.1 从 pointer 改成 default（client/index.js 的 OUTPAINT_FORM_RADIO_STYLE）——
		   这是「点不动」的第二条表达：鼠标移上去不会装成可点。 */
		eq(node.props.style.cursor, "default", `行标签「${mode}」的 cursor 是 default ⇒ 「点不动」在光标这一层也成立（0.9.0 那枚 pointer 是骗人的）`);
	}
	/* 2) 四行控件同时可用（合同第 1 条后半句）：整张卡里没有任何一个 input 被 disabled。 */
	const inputs = nodes(second).filter((node) => node.tag === "input");
	ok(inputs.length >= 13, `卡里至少 13 个 input（四边×2 + 宽高 + MP/scale/snap/count 滑条）：实得 ${inputs.length}`);
	eq(inputs.filter((node) => node.props.disabled === true).length, 0, "没有任何一个 input 是 disabled ⇒ 四行同时可用，不必先切档");
	/* 3) 三态（合同第 3 条）：开局整张卡里，控件类没有任何一格带实心 —— 默认那格也不亮。
	   唯一的例外是「生成扩图」那颗主行动按钮：它 0.9.0 起就一直实心（不是这次改的三态对象），
	   所以按文案把它排除，别把主按钮误当回归。 */
	const isSubmitButton = (node) => /生成扩图|扩图执行中/.test(textOf(node));
	const filledNodes = (tree) => nodes(tree).filter((node) => node.props && node.props.style && node.props.style.background === ACTIVE && !isSubmitButton(node));
	eq(filledNodes(second).length, 0, "初始渲染：除主行动按钮外零个实心格（初始态与非激活态同一份样式，没有开局的黑描边/黑底）");
	/* 4) 八个边标识（合同第 5 条）：两行各四个，DOM 顺序 = 线上 padsPx / ratios 的键序。 */
	const edgeTags = withAttr(second, "data-outpaint-edge");
	eq(edgeTags.length, 8, "固定像素行与固定比例行各有四个边标识（4+4，不是只给一行加）");
	eq(edgeTags.map((node) => node.props["data-outpaint-edge"]).join(","), "left,right,top,bottom,left,right,top,bottom", "边标识顺序 = padsPx / ratios 的键序（左→右→上→下，两行都是）");
	eq(edgeTags.map((node) => textOf(node)).join(""), "左右上下左右上下", "标识就是中文方位（用户不用去猜 L/R/T/B）");
	for (const node of edgeTags) eq(node.props["aria-hidden"], "true", "标识本身不让读屏重复念（输入框的 aria-label 已经带了方位）");
	/* 5) 抽数单独一行（合同第 4 条）：label、滑条、读数同一行，行本身 nowrap，滑条定宽。 */
	const countRow = withAttr(second, "data-outpaint-count-row");
	eq(countRow.length, 1, "抽数那一行单独存在（不再挤在会换行的那条 flex 里）");
	ok(styleOk(countRow[0] ? countRow[0].props.style : null) && countRow[0].props.style.flexWrap === "nowrap", "这一行 flexWrap:nowrap ⇒ 窄窗口也不会把 label 甩到上一行");
	ok(textOf(countRow[0]).includes("抽数"), "label 就在这一行里");
	const countInput = nodes(countRow[0] ? countRow[0] : second).find((node) => node.tag === "input" && node.props["aria-label"] === "抽数");
	ok(Boolean(countInput), "滑条也在这一行里（label 与滑条同一行 = 同一个 flex 容器）");
	ok(countInput && countInput.props.style && countInput.props.style.width === "76px", "滑条定宽 76px（只有 4 档，弹性宽反而挤走 label）");
	eq(withAttr(second, "data-outpaint-count-readout").length, 1, "读数同样在这一行里（三样东西一行放完）");
	/* 6) 联动（合同第 2 条）：改固定像素行的一个数，目标分辨率行与固定比例行的占位、以及画布读数当场跟着变。
	   全卡只有 outpaintPreviewOf 一份几何，所以这里不让测试自己算第二遍口径，只钉「跟着变」+ 一个可核算的数。 */
	const leftInput = nodes(second).find((node) => node.tag === "input" && node.props["aria-label"] === "左扩像素");
	const resW = nodes(second).find((node) => node.tag === "input" && node.props["aria-label"] === "目标宽");
	const rtLeft = nodes(second).find((node) => node.tag === "input" && node.props["aria-label"] === "左扩比例");
	ok(Boolean(leftInput && resW && rtLeft), "三行各取一个输入框做联动对照（左扩像素 / 目标宽 / 左扩比例）");
	const canvasBefore = (/目标画布 [^·]+ · latent [^·]+/.exec(textOf(second)) || [""])[0];
	const resPlaceholderBefore = resW ? String(resW.props.placeholder) : "";
	const rtPlaceholderBefore = rtLeft ? String(rtLeft.props.placeholder) : "";
	ok(canvasBefore !== "", "改之前先抓到画布/latent 那行读数（后面要比它变没变）");
	ok(resPlaceholderBefore !== "" && rtPlaceholderBefore !== "", "改之前两行的占位都有数（占位不是空串敷衍）");
	leftInput.props.onChange({ target: { value: "300" } });
	const third = instance.harness.pass(cardRoot(instance.api));
	const canvasAfter = (/目标画布 [^·]+ · latent [^·]+/.exec(textOf(third)) || [""])[0];
	const resPlaceholderAfter = String(nodes(third).find((node) => node.tag === "input" && node.props["aria-label"] === "目标宽").props.placeholder);
	const rtPlaceholderAfter = String(nodes(third).find((node) => node.tag === "input" && node.props["aria-label"] === "左扩比例").props.placeholder);
	ok(canvasAfter !== canvasBefore, `改一个数，画布/latent 读数当场变：「${canvasBefore}」→「${canvasAfter}」`);
	// 原图 1024×768，左 300 经 snap=16 吸到 304，右仍是 128 ⇒ 画布宽 1024 + 304 + 128 = 1456。
	ok(canvasAfter.includes("1456"), "画布宽就是 1024 + 吸附后左 304 + 右 128 = 1456（吸附口径没变：吸的是四边，不是画布）");
	eq(resPlaceholderAfter, "1456", "目标分辨率行的占位跟着变成 1456（不是它自己那档的旧值）");
	ok(rtPlaceholderAfter !== rtPlaceholderBefore, `固定比例行的占位也跟着变：「${rtPlaceholderBefore}」→「${rtPlaceholderAfter}」`);
	eq(String(nodes(third).find((node) => node.tag === "input" && node.props["aria-label"] === "左扩像素").props.value), "304", "回到固定像素行看输入框本身：显示的就是落在格上的 304（框里/读数/body 同一份）");
	/* 7) 三态的另一半：被改过的那一行这才亮起来，没被改的行仍不亮；两态的 border 一字不差。 */
	const labelsAfter = withAttr(third, "data-outpaint-mode");
	const activeLabel = labelsAfter.find((node) => node && node.props["data-outpaint-mode"] === "pixels");
	const idleLabel = labelsAfter.find((node) => node && node.props["data-outpaint-mode"] === "ratio");
	eq(activeLabel.props["data-outpaint-row-active"], "true", "用户改过固定像素行 ⇒ 这一行标签才是激活态");
	eq(activeLabel.props.style.background, ACTIVE, "激活态 = 实心（合同「激活态保持全黑」这句落在填充上）");
	/* 被点亮的那一行标签 cursor 仍是 default：点亮只表示「现在生效的是这一档」，
	   没有把它变回开关（合同 1 与合同 3 的交点，t7 F-04a 要求钉住）。 */
	eq(activeLabel.props.style.cursor, "default", "…被点亮的那一行标签 cursor 还是 default（点亮 ≠ 可点，它依旧不是开关）");
	eq(idleLabel.props["data-outpaint-row-active"], "false", "没被改过的行仍是非激活态（不是「当前 mode 对应那行」就亮）");
	eq(idleLabel.props.style.background, "transparent", "…非激活态仍是透明底");
	noOutlineDiff(activeLabel, idleLabel, "三态·行标签");
	/* 8) 比例 chip 同样按三态走，且点 chip 不发任何请求。 */
	const chips = (tree) => nodes(tree).filter((node) => node.tag === "button" && /^\d+:\d+$/.test(textOf(node)));
	ok(chips(second).length >= 5, `比例 chip 至少 5 个：实得 ${chips(second).length}`);
	eq(chips(second).filter((node) => node.props.style.background === ACTIVE).length, 0, "开局没有一个 chip 是实心（默认那格也不亮 ⇒ 初始态=非激活态）");
	chips(second).find((node) => textOf(node) === "4:5").props.onClick();
	const fourth = instance.harness.pass(cardRoot(instance.api));
	const activeChips = chips(fourth).filter((node) => node.props.style.background === ACTIVE);
	eq(activeChips.length, 1, "点过之后只有被选中那一格实心（不是所有 chip 一起变）");
	eq(textOf(activeChips[0]), "4:5", "实心的就是刚点的那一格");
	noOutlineDiff(activeChips[0], chips(fourth).find((node) => textOf(node) === "1:1"), "三态·比例 chip");
	eq(withAttr(fourth, "data-outpaint-row-active").filter((node) => node.props["data-outpaint-row-active"] === "true").map((node) => node.props["data-outpaint-mode"]).join(","), "targetRatio", "点 chip 之后生效档切到「目标比例」，行标签跟着只亮那一行（改哪行=哪行生效，不需要点标签）");
	eq(instance.harness.fetchCalls.length, 1, "改控件与点 chip 都不重发 board 请求");
	eq(instance.postCalls.length, 0, "改控件与点 chip 一次 run 请求都不发（合同 2/3：这些是界面动作，不是提交）");
	eq(instance.harness.errors.length, 0, "这一路没有错误落进边界");
	/* 9) t7 F-01：上面只钉到「改一行 ⇒ 那一行亮」，没钉「改回去 ⇒ 生效档真的跟着回去」，也没把提交本身
	   跑一遍 —— 审查员实测「把客户端三处 mode 字面量删掉仍然全绿」，缺的就是这一段。这里按真顺序走一遍：
	   点 chip（切到 targetRatio）→ 再去改固定像素行的一个数 → 行标签回到 pixels → 点提交 →
	   读 postCalls[0].body：mode=pixels、带 padsPx、不带 ratio/mp/ratios/width/height。
	   body 的对拍口径整段沿用 §7.7 那份：白名单读服务端导出的 OUTPAINT_RUN_FIELDS，测试不写第二套字段表。 */
	const leftBack = nodes(fourth).find((node) => node.tag === "input" && node.props["aria-label"] === "左扩像素");
	ok(Boolean(leftBack), "F-01 前置：点过 chip 之后固定像素行的输入框还在（四行同时可用 ≠ 只有生效那一行可改）");
	leftBack.props.onChange({ target: { value: "200" } });
	const fifth = instance.harness.pass(cardRoot(instance.api));
	eq(withAttr(fifth, "data-outpaint-row-active").filter((node) => node.props["data-outpaint-row-active"] === "true").map((node) => node.props["data-outpaint-mode"]).join(","), "pixels", "F-01) 点过 chip 再去改四边输入 ⇒ 生效档真的回到 pixels（客户端那三处 mode 字面量少任何一处，这里就回不去）");
	eq(nodes(fifth).filter((node) => node.tag === "button" && /^\d+:\d+$/.test(textOf(node)) && node.props.style.background === ACTIVE).map((node) => textOf(node)).join(","), "4:5", "F-01) 已经选中的比例值照旧留着（取消切档 ≠ 把别的档的值抹掉，那才是「四行同时可用」的本意）");
	const submitPx = nodes(fifth).find((node) => node.tag === "button" && /生成扩图|扩图执行中/.test(textOf(node)));
	eq(submitPx ? submitPx.props.disabled : undefined, false, "F-01 前置：这条路径上提交按钮可点");
	await submitPx.props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 0));
	instance.harness.pass(cardRoot(instance.api));
	eq(instance.postCalls.length, 1, "F-01) 这一整串界面动作里只发一个 run 请求（改控件不算提交，提交只算一次）");
	const pxBody = instance.postCalls[0].body;
	const pxKeys = Object.keys(pxBody).sort();
	ok(pxKeys.every((key) => KERNEL.OUTPAINT_RUN_FIELDS.includes(key)), `F-01) body 键集合仍 ⊆ 服务端白名单：${pxKeys.join(",")}`);
	eq(pxBody.mode, "pixels", "F-01) wire 语义：最后动过的是四边输入 ⇒ 发 mode=pixels，不是停在 targetRatio");
	ok("padsPx" in pxBody, "F-01) pixels 档发的是它那一档的参数族 padsPx");
	eq(JSON.stringify(pxBody.padsPx), JSON.stringify({ left: 208, right: 128, top: 64, bottom: 64 }), "F-01) 四边就是界面上落在格上的那四个数（200 按 snap=16 吸到 208，其余三边没动）");
	for (const key of ["ratio", "mp", "ratios", "width", "height"]) {
		ok(!(key in pxBody), `F-01) pixels 档的 body 里不带 ${key}（另两档的参数不会跟着漏上线）`);
	}
	ok(!/zoom|panX|panY|view|viewport/i.test(pxKeys.join("|")), "F-01) 这一路仍然没有视角类字段（§7.7 那条红线在来回改档之后照样成立）");
}

/* ---------- §8b t7 F-01 第二枚：resolution 行同一条链 ---------- */
section("8b. resolution 行改一个数：生效档到 resolution，body 发 width/height 且不带 padsPx");
{
	/* 单独一份实例：免得跟 §8 那串界面动作互相污染，也免得 §8 的 postCalls 计数被搅浑。 */
	const resInstance = instantiate(REGION_SRC, { fetch: () => Promise.resolve({ ok: true, status: 200, json: async () => BOARD_PAYLOAD }) });
	resInstance.harness.pass(cardRoot(resInstance.api));
	await new Promise((resolve) => setTimeout(resolve, 0));
	const resFirst = resInstance.harness.pass(cardRoot(resInstance.api));
	const resWidth = nodes(resFirst).find((node) => node.tag === "input" && node.props["aria-label"] === "目标宽");
	ok(Boolean(nodes(resFirst).find((node) => node.tag === "input" && node.props["aria-label"] === "目标高")), "resolution 行的两个输入框都在（目标宽 / 目标高）");
	ok(Boolean(resWidth), "F-01 前置：目标宽输入框在");
	resWidth.props.onChange({ target: { value: "1200" } });
	const resEdited = resInstance.harness.pass(cardRoot(resInstance.api));
	eq(withAttr(resEdited, "data-outpaint-row-active").filter((node) => node.props["data-outpaint-row-active"] === "true").map((node) => node.props["data-outpaint-mode"]).join(","), "resolution", "F-01) 改目标宽 ⇒ 生效档到 resolution（同一套「改哪行=哪行」的机制，不是只给 pixels 行接过线）");
	/* 目标高不写死数字：读界面上显示的那一个，再核 body 与它一字不差。
	   （等效值只进占位符，不该进提交 —— 这条正是 resolution 档最容易写错的地方。） */
	const shownHeight = Number(nodes(resEdited).find((node) => node.tag === "input" && node.props["aria-label"] === "目标高").props.value);
	ok(Number.isFinite(shownHeight) && shownHeight > 0, `改完宽之后目标高仍有可读值（实得 ${shownHeight}）`);
	const resSubmit = nodes(resEdited).find((node) => node.tag === "button" && /生成扩图|扩图执行中/.test(textOf(node)));
	eq(resSubmit ? resSubmit.props.disabled : undefined, false, "F-01 前置：resolution 这一路的提交按钮也可点");
	await resSubmit.props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 0));
	resInstance.harness.pass(cardRoot(resInstance.api));
	eq(resInstance.postCalls.length, 1, "F-01) resolution 这一路也只发一个 run 请求");
	const resBody = resInstance.postCalls[0].body;
	const resKeys = Object.keys(resBody).sort();
	ok(resKeys.every((key) => KERNEL.OUTPAINT_RUN_FIELDS.includes(key)), `F-01) resolution 的 body 键集合也 ⊆ 白名单：${resKeys.join(",")}`);
	eq(resBody.mode, "resolution", "F-01) body 的 mode 就是 resolution");
	ok("width" in resBody && "height" in resBody, "F-01) resolution 档发的是它那一档的参数族 width/height");
	eq(resBody.width, 1200, "F-01) 目标宽原样上线（1200 本来就落在 snap=16 的格上）");
	eq(resBody.height, shownHeight, "F-01) 目标高就是界面上显示的那一个（等效值只进占位，不进提交）");
	ok(!("padsPx" in resBody), "F-01) resolution 档的 body 不带 padsPx");
	eq(resInstance.harness.errors.length, 0, "F-01) resolution 这一路没有错误落进边界");
}

/* ---------- §8c t16 F-06：剩下两行（固定比例行 / 百万像素滑条）的切档此前零护栏 ----------
   t16 探针：摘掉 patchMp（client/index.js:11105）的 mode 字面量，三套当场全绿 —— 而 MP 滑条
   那句「拖它就把生效档切到本行」正是靠这个字面量兑现的；patchRatios（:10646）也只被一枚
   前缀假钉盖着。这里两条链各跑一遍：改这一行 ⇒ 生效档就是这一行 ⇒ body 就发这一档的参数。 */
section("8c. 固定比例行与百万像素滑条：改哪行也切哪档，body 发对应参数族");
{
	/* 各自一份实例，理由同 §8b：不污染 §8/§8b 的 postCalls 计数与档位状态。 */
	const rtInstance = instantiate(REGION_SRC, { fetch: () => Promise.resolve({ ok: true, status: 200, json: async () => BOARD_PAYLOAD }) });
	rtInstance.harness.pass(cardRoot(rtInstance.api));
	await new Promise((resolve) => setTimeout(resolve, 0));
	const rtFirst = rtInstance.harness.pass(cardRoot(rtInstance.api));
	const rtLeft = nodes(rtFirst).find((node) => node.tag === "input" && node.props["aria-label"] === "左扩比例");
	ok(Boolean(rtLeft), "t17 F-06 前置：固定比例行的「左扩比例」输入框在（patchRatios 的入口）");
	rtLeft.props.onChange({ target: { value: "1.5" } });
	const rtEdited = rtInstance.harness.pass(cardRoot(rtInstance.api));
	eq(withAttr(rtEdited, "data-outpaint-row-active").filter((node) => node.props["data-outpaint-row-active"] === "true").map((node) => node.props["data-outpaint-mode"]).join(","), "ratio", "t17 F-06) 改固定比例行 ⇒ 生效档到这一行（data-outpaint-mode=\"ratio\"），不是还停在别的档上");
	eq(nodes(rtEdited).find((node) => node.tag === "input" && node.props["aria-label"] === "左扩比例").props.value, 1.5, "t17 F-06) 输入框里的读数就是写进 draft 的那一个（框里/提交里两套数那种毛病在比例行也一样不能有）");
	const rtSubmit = nodes(rtEdited).find((node) => node.tag === "button" && /生成扩图|扩图执行中/.test(textOf(node)));
	eq(rtSubmit ? rtSubmit.props.disabled : undefined, false, "t17 F-06 前置：固定比例这一路的提交按钮可点");
	await rtSubmit.props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 0));
	rtInstance.harness.pass(cardRoot(rtInstance.api));
	eq(rtInstance.postCalls.length, 1, "t17 F-06) 这一路只发一个 run 请求");
	const rtBody = rtInstance.postCalls[0].body;
	const rtKeys = Object.keys(rtBody).sort();
	ok(rtKeys.every((key) => KERNEL.OUTPAINT_RUN_FIELDS.includes(key)), `t17 F-06) 固定比例这一路的 body 键集合 ⊆ 服务端白名单：${rtKeys.join(",")}`);
	/* 线上词表里【没有】 "ratios" 这个档名：固定比例行仍然走 mode=pixels，只是把四边换成 ratios 表达
	   （卡片 :11132 那句 hint 「线上仍是 mode=pixels，只换发 ratios」就是在说这件事）。
	   所以这里钉的是「档位标签切到本行 + 参数族换成 ratios」，而不是发明一个线上不存在的 mode。 */
	eq(rtBody.mode, "pixels", "t17 F-06) wire 语义没被发明出来：固定比例行上线仍是 mode=pixels（线上词表只有 pixels/ratio/resolution）");
	ok("ratios" in rtBody, "t17 F-06) 参数族换成了 ratios（摘掉 patchRatios 的切档写入，这里就会退回发 padsPx）");
	eq(rtBody.ratios ? rtBody.ratios.left : undefined, 1.5, "t17 F-06) ratios.left 就是界面上那个 1.5（0–3 窗口内不夹紧）");
	ok(!("padsPx" in rtBody), "t17 F-06) 这一路不再发 padsPx（同一档只发一种边距表达，服务端才不会两套数打架）");
	for (const key of ["ratio", "mp", "width", "height"]) ok(!(key in rtBody), `t17 F-06) 固定比例这一路不带 ${key}`);
	eq(rtInstance.harness.errors.length, 0, "t17 F-06) 固定比例这一路没有错误落进边界");

	/* 百万像素滑条：MP 只在「目标比例」这一行有意义，拖它 = 把生效档切到那一行。 */
	const mpInstance = instantiate(REGION_SRC, { fetch: () => Promise.resolve({ ok: true, status: 200, json: async () => BOARD_PAYLOAD }) });
	mpInstance.harness.pass(cardRoot(mpInstance.api));
	await new Promise((resolve) => setTimeout(resolve, 0));
	const mpFirst = mpInstance.harness.pass(cardRoot(mpInstance.api));
	const mpSlider = nodes(mpFirst).find((node) => node.tag === "input" && node.props["aria-label"] === "百万像素");
	ok(Boolean(mpSlider), "t17 F-06 前置：百万像素滑条在（patchMp 的入口）");
	ok(String(mpSlider.props.title).includes("拖它就把生效档切到本行"), "t17 F-06) 滑条上的提示语还在（这句以前只活在一枚没钉的字面量上，等于空头支票）");
	mpSlider.props.onChange({ target: { value: "3" } });
	const mpEdited = mpInstance.harness.pass(cardRoot(mpInstance.api));
	eq(Number(nodes(mpEdited).find((node) => node.tag === "input" && node.props["aria-label"] === "百万像素").props.value), 3, "t17 F-06) 滑条读数写进了 draft（1–4 窗口内不夹紧）");
	eq(withAttr(mpEdited, "data-outpaint-row-active").filter((node) => node.props["data-outpaint-row-active"] === "true").map((node) => node.props["data-outpaint-mode"]).join(","), "targetRatio", "t17 F-06) 拖 MP ⇒ 生效档真的切到「目标比例」行（摘掉 patchMp 的 mode 字面量，这一条与 fixture 那组计数一起红）");
	const mpSubmit = nodes(mpEdited).find((node) => node.tag === "button" && /生成扩图|扩图执行中/.test(textOf(node)));
	eq(mpSubmit ? mpSubmit.props.disabled : undefined, false, "t17 F-06 前置：MP 这一路的提交按钮也可点");
	await mpSubmit.props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 0));
	mpInstance.harness.pass(cardRoot(mpInstance.api));
	eq(mpInstance.postCalls.length, 1, "t17 F-06) MP 这一路也只发一个 run 请求");
	const mpBody = mpInstance.postCalls[0].body;
	const mpKeys = Object.keys(mpBody).sort();
	ok(mpKeys.every((key) => KERNEL.OUTPAINT_RUN_FIELDS.includes(key)), `t17 F-06) MP 这一路的 body 键集合 ⊆ 服务端白名单：${mpKeys.join(",")}`);
	/* 这一档的线上词是 ratio（卡片档名叫 targetRatio，上线换成 ratio + mp）——两件事分开钉，
	   免得后来人把 UI 档名当成线上词表里的东西。 */
	eq(mpBody.mode, "ratio", "t17 F-06) wire 语义：UI 档 targetRatio 上线就是 mode=ratio（2×4 表里那行 hint 说的「提交发 ratio + mp」）");
	ok("ratio" in mpBody && "mp" in mpBody, "t17 F-06) ratio + mp 这一族都在（patchMp 被摘要掉 ⇒ 这里会退回上一档的参数族）");
	eq(mpBody.mp, 3, "t17 F-06) mp 就是滑条上那个 3");
	/* 上线的比例必须是界面上那枚「当前比例」chip，不是另算一套。用 title 里的标记找它：
	   三态之后 aria-pressed 只跟「被点过」走，没点过的开局档不会亮，拿它找会找空。 */
	const currentChip = nodes(mpEdited).find((node) => node.tag === "button" && String(node.props.title || "").includes("· 当前比例"));
	ok(Boolean(currentChip), "t17 F-06 前置：界面上标得出「当前比例」那枚 chip（ratioButton 的 title 末尾带这个标记）");
	eq(String(mpBody.ratio), textOf(currentChip), "t17 F-06) 上线的比例就是界面上那枚当前 chip（拖 MP 只换面积，不换比例）");
	ok(/^\d+:\d+$/.test(String(mpBody.ratio)), `t17 F-06) 上线比例是 w:h 形态（实得 ${mpBody.ratio}）`);
	for (const key of ["padsPx", "ratios", "width", "height"]) ok(!(key in mpBody), `t17 F-06) MP 这一路不带 ${key}`);
	ok(!/zoom|panX|panY|view|viewport/i.test(mpKeys.join("|")), "t17 F-06) MP 这一路也没有视角类字段（红线在第四档上同样成立）");
	eq(mpInstance.harness.errors.length, 0, "t17 F-06) MP 这一路没有错误落进边界");
}

/* ---------- §9 0.9.1 需求③：预览表下方的内联画廊 ---------- */
const RUN_OK = {
	ok: true,
	status: 200,
	data: {
		canvas: { width: 1456, height: 896 },
		latent: { width: 182, height: 112 },
		padsPx: { left: 304, right: 128, top: 64, bottom: 64 },
		files: ["C:/w/ComfyUI/output/ComfyUI_00001_.png", "C:/w/ComfyUI/output/ComfyUI_00002_.png"],
		notes: [],
	},
};
/* 渲染两遍（board 回填）→ 点「生成扩图」→ 等 promise 链 → 再渲一遍看提交后的那一帧。 */
const renderAndSubmit = async (regionSrc, postResponse, opts = {}) => {
	const instance = instantiate(regionSrc, {
		fetch: () => Promise.resolve({ ok: true, status: 200, json: async () => BOARD_PAYLOAD }),
		postResponse,
		...opts,
	});
	instance.harness.pass(cardRoot(instance.api));
	await new Promise((resolve) => setTimeout(resolve, 0));
	const second = instance.harness.pass(cardRoot(instance.api));
	const submit = nodes(second).find((node) => node.tag === "button" && textOf(node).includes("生成扩图"));
	if (!submit) {
		ok(false, "找到「生成扩图」按钮（找不到就没法模拟提交）");
		return { instance, second, third: second, submitted: false };
	}
	eq(submit.props.disabled, false, "提交按钮可点（blockedReason 为空才走到这一步：disabled:false 而不是 true）");
	await submit.props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 0));
	return { instance, second, submitted: true, third: instance.harness.pass(cardRoot(instance.api)) };
};
section("9. 内联画廊：提交成功当场进图、点开走既有灯箱、空态与破图都不崩（0.9.1 需求③）");
{
	/* 1) 提交成功 → 画廊立刻出现在预览表下面（不刷新、不重开这张卡）。 */
	const { instance, second, third } = await renderAndSubmit(REGION_SRC, RUN_OK);
	ok(third !== undefined, "提交后卡片还能正常渲下一帧");
	eq(withAttr(second, "data-outpaint-gallery").length, 0, "还没提交时整段画廊不渲（不是先摆一个空框）");
	eq(withAttr(third, "data-outpaint-gallery").length, 1, "提交成功那一刻画廊当场渲出来（数据来自这次回执，不等会话流那份、也不重开卡）");
	const thumbs = withAttr(third, "data-outpaint-gallery-thumb");
	eq(thumbs.length, 2, "本次两张产物都进来了（回执 files 几张就几张）");
	ok(thumbs.every((node) => String(node.props.src).startsWith("/comfyui/assets/raw?path=")), "缩略图的 src 走既有 assetRawSrcOf（同一条托管/签名机制，没有新路由、没有新依赖）");
	ok(decodeURIComponent(String(thumbs[0].props.src)).includes("C:/w/ComfyUI/output/ComfyUI_00001_.png"), "src 里就是回执那条路径（数据源=回执 files，不是猜出来的文件名）");
	ok(textOf(withAttr(third, "data-outpaint-gallery-head")[0]).includes("本次产物 2 张"), "第一行说清这是本次几张（用户不用数）");
	eq(withAttr(third, "data-outpaint-gallery-empty").length, 0, "有图就不渲空态文案");
	eq(withAttr(third, "data-outpaint-gallery-error").length, 0, "成功就不渲失败态文案");
	eq(instance.lightboxCalls.length, 0, "没点缩略图之前不挂灯箱");
	/* 2) 点缩略图 → 交给既有 assetLightbox（不另起一份灯箱）。 */
	const items = withAttr(third, "data-outpaint-gallery-item");
	eq(items.length, 2, "两张各是一个可点的条目（不是整段共享一个点击区）");
	items[0].props.onClick();
	const fourth = instance.harness.pass(cardRoot(instance.api));
	eq(instance.lightboxCalls.length, 1, "点缩略图 ⇒ 下一帧调用的就是既有 assetLightbox（复用，不重复实现一份灯箱）");
	eq(instance.lightboxCalls[0].item.kind, "image", "交给灯箱的是 image 条目（走图片那条分支：显示链 + 下载 + 在原图里打开）");
	ok(String(instance.lightboxCalls[0].item.path).includes("ComfyUI_00001_.png"), "灯箱拿到的 path 就是回执那条（点开看的是这张，不是第一张的替身）");
	eq(String(instance.lightboxCalls[0].item.name), "ComfyUI_00001_.png", "灯箱拿到的是从路径里取出的文件名（Windows 分隔符也认得）");
	eq(instance.lightboxCalls[0].actions.sessionId, "sess-1", "actions 里带 sessionId（灯箱的下载/在原图里打开要用它）");
	eq(typeof instance.lightboxCalls[0].close, "function", "close 是个函数（关掉灯箱的路子 handed 出去了）");
	eq(withAttr(fourth, "data-stub-lightbox").length, 1, "open 之后卡片这一帧真的把灯箱挂上了（不是只存了个 state）");
	/* 3) 某张取不到 → 只把那张换成文字，另一张与整段都还在。 */
	withAttr(fourth, "data-outpaint-gallery-thumb")[0].props.onError();
	const fifth = instance.harness.pass(cardRoot(instance.api));
	eq(withAttr(fifth, "data-outpaint-gallery-thumb").length, 1, "坏掉那张不再挂 <img>，另一张照旧（不整段消失）");
	ok(textOf(fifth).includes("取不到这张"), "坏图给的是可读文案，不是破图图标");
	eq(withAttr(fifth, "data-outpaint-gallery-item").length, 2, "两个条目还在（一张坏不影响另一张的可点性）");
	eq(instance.harness.errors.length, 0, "整条画廊一路没有错误落进边界");
}
{
	/* 4) 空态：回执一张都没落地（服务端那种零文件 502 的近亲）→ 说人话，不白框不崩。 */
	const emptyRun = { ok: true, status: 200, data: { canvas: { width: 1456, height: 896 }, latent: { width: 182, height: 112 }, files: [], notes: ["产物目录里没找到文件"] } };
	const { third } = await renderAndSubmit(REGION_SRC, emptyRun);
	eq(withAttr(third, "data-outpaint-gallery").length, 1, "空回执也渲出画廊段（失败也要有地方说话）");
	eq(withAttr(third, "data-outpaint-gallery-thumb").length, 0, "没有文件就不挂缩略图");
	eq(withAttr(third, "data-outpaint-gallery-empty").length, 1, "空态文案在（不是静默）");
	ok(textOf(third).includes("没有可显示的文件"), "空态说的是「这次回执里没有可显示的文件」这种可行动的话");
	eq(withAttr(third, "data-outpaint-gallery-error").length, 0, "零文件不等于失败态：没报错就不挂失败文案（两种情况各说各的）");
}
{
	/* 8) t7 F-05：「本次产物」的语义 = 一次提交换一批，不是累加。走 t15 给的 (a) 路：只补行为钉，
	   不改首行文案（真机上「本次」本来就是最近那次提交的意思）。同一张卡连做两次提交 ⇒ 第二帧的
	   缩略图数 === 第二次回执的张数，且第一次那批一条都不留 —— 画廊改成累加式，下面两枚必红。 */
	const twice = instantiate(REGION_SRC, {
		fetch: () => Promise.resolve({ ok: true, status: 200, json: async () => BOARD_PAYLOAD }),
		postResponses: [
			{ ok: true, status: 200, data: { canvas: { width: 1456, height: 896 }, latent: { width: 182, height: 112 }, files: ["C:/w/ComfyUI/output/first_A_.png", "C:/w/ComfyUI/output/first_B_.png"], notes: [] } },
			{ ok: true, status: 200, data: { canvas: { width: 1456, height: 896 }, latent: { width: 182, height: 112 }, files: ["C:/w/ComfyUI/output/second_only_.png"], notes: [] } },
		],
	});
	twice.harness.pass(cardRoot(twice.api));
	await new Promise((resolve) => setTimeout(resolve, 0));
	const beforeAny = twice.harness.pass(cardRoot(twice.api));
	const submitFirst = nodes(beforeAny).find((node) => node.tag === "button" && textOf(node).includes("生成扩图"));
	ok(Boolean(submitFirst), "F-05 前置：第一次提交前找得到那颗提交按钮");
	await submitFirst.props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 0));
	const afterFirst = twice.harness.pass(cardRoot(twice.api));
	eq(withAttr(afterFirst, "data-outpaint-gallery-thumb").length, 2, "F-05) 第一次回执两张 ⇒ 框里两张（实时进画，不用刷新或重开）");
	const submitSecond = nodes(afterFirst).find((node) => node.tag === "button" && textOf(node).includes("生成扩图"));
	ok(Boolean(submitSecond), "F-05 前置：提交之后那颗按钮还在（同一张卡上再审一次就行）");
	await submitSecond.props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 0));
	const afterSecond = twice.harness.pass(cardRoot(twice.api));
	eq(twice.postCalls.length, 2, "F-05) 两次提交各发一个 run 请求（没有合并，也没拿旧回执敷衍）");
	const thumbsSecond = withAttr(afterSecond, "data-outpaint-gallery-thumb");
	eq(thumbsSecond.length, 1, "F-05) 第二帧的缩略图数 = 第二次回执的张数（一次提交换一批，不是累加）");
	ok(thumbsSecond.every((node) => decodeURIComponent(String(node.props.src)).includes("second_only_.png")), "F-05) 框里只剩第二次那批");
	ok(!textOf(afterSecond).includes("first_A_.png"), "F-05) 第一次那条路径整帧搜不到（缩略图、alt、文件名都不留）");
	eq(withAttr(afterSecond, "data-outpaint-gallery").length, 1, "F-05) 还是那一段画廊，没有叠出第二段");
	ok(textOf(withAttr(afterSecond, "data-outpaint-gallery-head")[0]).includes("本次产物 1 张"), "F-05) 首行报的就是这一批的张数（「本次」= 最近这一次提交）");
	eq(twice.harness.errors.length, 0, "F-05) 连做两次提交一路没有错误落进边界");
}
section("9b. 内联画廊：失败态、网络异常、debug 步骤图");
{
	/* 5) 失败态：HTTP 非 2xx 也要把话说完，并且画廊段不吞掉（用户看得见「这次没图 + 为什么」）。 */
	const failRun = { ok: false, status: 500, data: { error: "工作流跑挂了：CUDA out of memory" } };
	const failed = await renderAndSubmit(REGION_SRC, failRun);
	eq(withAttr(failed.third, "data-outpaint-gallery").length, 1, "提交失败也渲出画廊段（失败态不是静默）");
	eq(withAttr(failed.third, "data-outpaint-gallery-error").length, 1, "失败态那一行在");
	ok(textOf(failed.third).includes("CUDA out of memory"), "服务端的 error 原样到达界面（客户端不改写、不吞）");
	eq(withAttr(failed.third, "data-outpaint-gallery-thumb").length, 0, "失败态不挂任何缩略图");
	eq(failed.instance.harness.errors.length, 0, "失败路径不抛异常（是数据，不是崩溃）");
	/* 6) 网络层直接炸：卡片自己那层 catch 兜住，画廊段给出失败态。 */
	const network = await renderAndSubmit(REGION_SRC, undefined, { postThrows: "fetch 连接被重置" });
	eq(withAttr(network.third, "data-outpaint-gallery-error").length, 1, "网络异常也有失败态（不是白屏）");
	ok(textOf(network.third).includes("fetch 连接被重置"), "异常文案原样说得出（用户知道是连接问题）");
	eq(network.instance.harness.errors.length, 0, "异常被卡片的 try/catch 接住，没有落进渲染边界");
	/* 7) debug 产物存在时：步骤图进画廊、带步骤徽标，取不回的步骤单独说。 */
	const debugRun = {
		ok: true,
		status: 200,
		data: {
			canvas: { width: 1184, height: 192 },
			latent: { width: 148, height: 24 },
			files: [
				"C:/w/ComfyUI/output/ComfyUI_00003_.png",
				"C:/Users/me/AppData/Local/Temp/sess-1/outpaint-debug/dshdbg-board-1-board.png",
				"C:/Users/me/AppData/Local/Temp/sess-1/outpaint-debug/dshdbg-crop-2-crop.png",
			],
			debugFiles: [
				{ step: "board", label: "② 补画板后的整块画布", path: "C:/Users/me/AppData/Local/Temp/sess-1/outpaint-debug/dshdbg-board-1-board.png" },
				{ step: "crop", label: "③ 画板遮罩裁剪出的模型输入框", path: "C:/Users/me/AppData/Local/Temp/sess-1/outpaint-debug/dshdbg-crop-2-crop.png" },
				{ step: "decoded", label: "⑦ 解码回像素", path: null, note: "这一步的中间图取回来失败：404 Not Found" },
			],
			notes: [],
		},
	};
	const dbg = await renderAndSubmit(REGION_SRC, debugRun);
	const steps = withAttr(dbg.third, "data-outpaint-gallery-item");
	eq(steps.length, 3, "产物 + 两张步骤图一起进画廊（不用去翻临时目录）");
	eq(steps.map((node) => node.props["data-outpaint-gallery-step"]).join(","), ",board,crop", "哪张是步骤图、是哪一步，是结构化标记（可查可测，不是只有肉眼）");
	ok(textOf(withAttr(dbg.third, "data-outpaint-gallery-head")[0]).includes("debug 步骤图 2 张"), "第一行把步骤图计数说出来");
	const badges = nodes(dbg.third).filter((node) => node.tag === "span" && /^(②|③)/.test(textOf(node)));
	eq(badges.length, 2, "步骤徽标用的是服务端给的中文标签（客户端不另抄一份标签表）");
	/* t7 F-04b：步骤键的【顺序】以前只有 tests/verify-outpaint-form-gallery.mjs:74 那一枚单点。
	   这里补两枚独立口径把单点消掉：一枚在现场按回执核渲染顺序（顺序错了就是把 ④ 标成 ⑤），
	   一枚换一条读取路径 —— 客户端那份常量从源码文本用正则读，服务端那份从 lib/outpaint.js 的源码文本读，
	   两边连顺序比一次（gallery 那枚是把客户端切片求值拿常量；两条路都断才红）。 */
	const receiptStepOrder = debugRun.data.files.map((path) => {
		const row = debugRun.data.debugFiles.find((item) => typeof item.path === "string" && item.path.trim() === String(path).trim());
		return row ? row.step : "";
	});
	eq(steps.map((node) => node.props["data-outpaint-gallery-step"]).join(","), receiptStepOrder.join(","), "F-04b) 渲染出来的步骤顺序 = 回执里文件的先后（现场这一遍；不是测试自己排出来的序）");
	const receiptLabelOrder = debugRun.data.debugFiles.filter((row) => typeof row.path === "string" && row.path.trim() !== "").map((row) => row.label).join("|");
	eq(badges.map((node) => textOf(node)).join("|"), receiptLabelOrder, "F-04b) 徽标的文案与顺序都取自回执 debugFiles（客户端没抄标签表，也没把步骤重排）");
	const clientStepKeys = (() => {
		const hit = /const OUTPAINT_FORM_DEBUG_STEP_KEYS\s*=\s*\[([\s\S]*?)\];/.exec(CLIENT_SRC);
		return hit ? [...hit[1].matchAll(/"([A-Za-z][A-Za-z0-9_]*)"/g)].map((item) => item[1]) : [];
	})();
	const libStepKeys = (() => {
		const from = LIB_SRC.indexOf("const OUTPAINT_DEBUG_STEPS = [");
		const to = from < 0 ? -1 : LIB_SRC.indexOf("\n];", from);
		return from < 0 || to < 0 ? [] : [...LIB_SRC.slice(from, to).matchAll(/^\t\tkey:\s*"([A-Za-z][A-Za-z0-9_]*)",$/gm)].map((item) => item[1]);
	})();
	ok(libStepKeys.length > 0, `F-04b) 从 lib/outpaint.js 的源码文本里读出服务端那份步骤 key 列表（实得 ${libStepKeys.length} 个：${libStepKeys.join(",")}）`);
	ok(clientStepKeys.length > 0, `F-04b) 从客户端源码文本里读出那份步骤常量（实得 ${clientStepKeys.length} 个：${clientStepKeys.join(",")}）`);
	eq(clientStepKeys.join(","), libStepKeys.join(","), "F-04b) 客户端步骤常量与服务端 key 列表【连顺序】一致（换一条读取路径再钉一遍，消掉 gallery:74 那个单点）");
	eq(steps.map((node) => node.props["data-outpaint-gallery-step"]).filter((step) => step && libStepKeys.indexOf(step) < 0).join(","), "", "F-04b) 渲出来的步骤名都在服务端那份 key 表里（没有客户端自己编出来的步骤）");
	eq(withAttr(dbg.third, "data-outpaint-gallery-missing").length, 1, "取不回中间图的那一步单独有一行");
	ok(textOf(withAttr(dbg.third, "data-outpaint-gallery-missing")[0]).includes("404 Not Found"), "那行带着服务端原话（说得清是哪步、为什么没图）");
	eq(dbg.instance.lightboxCalls.length, 0, "步骤图同样是点开设灯箱：没点就不挂（与产物同一套手）");
	steps[1].props.onClick();
	dbg.instance.harness.pass(cardRoot(dbg.instance.api));
	eq(dbg.instance.lightboxCalls.length, 1, "步骤图点开走的是同一个既有灯箱");
	ok(String(dbg.instance.lightboxCalls[0].item.path).includes("dshdbg-board-1-board.png"), "灯箱拿到的就是那张步骤图的落盘路径（临时目录在托管根内，按同一条 raw 路由取字节）");
	eq(dbg.instance.harness.errors.length, 0, "debug 这一路也没有错误");
}

console.log(`\n${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
