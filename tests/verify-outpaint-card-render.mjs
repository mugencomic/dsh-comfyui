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
		/* 0.9.6 t27（需求① 的「出路」那一半）：卡上那颗「增链为扩图」要能被 §14 打到，
		   所以这条链的路由常量与三枚纯 helper 也得从同一次求值里递出来 —— 不在测试里抄第二份。 */
		/* 0.9.11 复测④（backlog:47）：目标分辨率那三枚纯函数也要从【同一次求值】里递出来，
		   §3f 才拿得到真身（测试里不抄第二份口径）。 */
		`${BASE_SRC}\n${regionSrc}\nreturn { ComfyOutpaintFormCard, ComfyOutpaintFormCardSafe, ComfyOutpaintFormBoundary, ComfyOutpaintFormNode, OUTPAINT_FORM_BOARD_ROUTE, OUTPAINT_FORM_RUN_ROUTE, OUTPAINT_FORM_CHAIN_ROUTE, outpaintChainAddBodyOf, outpaintChainOutcomeOf, outpaintChainNoteOf, outpaintFormToolArgs, outpaintPreviewFlagOf, outpaintPreviewOf, getNoteStyle: () => OUTPAINT_FORM_NOTE_STYLE, outpaintResGuardIssueOf, outpaintResGuardBadOf, outpaintResGuardTextOf, outpaintResGuardLabels, outpaintBandWarnLinesOf };`,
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
	/* 0.9.3 t17 C（队长 m01702 + 截图红圈）改钉，旧→新：
	   旧钉：textOf(flag).includes("preview=true") —— 可见文案里点了 preview=true。
	   新钉：可见文案只剩最小提示「预览 · 确认参数后按「生成扩图」出图」（队长点名唯一保留句），
	   preview=true 这句【没丢】，挪进同一行的 title（悬停/读屏仍在）。这是产品需求变化，不是放宽：
	   信息位置从可见文本变到可访问属性，两处都钉住才算没丢。 */
	ok(textOf(second).includes("预览 · 确认参数后按「生成扩图」出图"), "t17 C 旗标行的可见文案就是那句最小提示（不写就没人知道这张表不出图）");
	ok(String(flag[0].props.title || "").includes("preview=true"), "t17 C preview=true 的机制说明挪进 title，没从界面上消失（读屏/悬停仍读得到）");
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
	for (const phrase of ["命中区在光标变成", "这些手柄不可见", "等比缩放原图大小（同步", "落点按「像素吸附」阈值贴边归零（四边比阈值还小就当贴在原图边上归 0，其余保留你拖到的整数，0.9.3 ⑩）"]) {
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
	ok(devExplainText.includes("「固定像素/固定比例」的画布 = 缩放后原图 + 四边"), "0.9.5 #5) 那句是现势口径，定义写在自己句子里（不靠版本标记撑腰）");
	eq(devExplainText.includes("0.9.1 起"), false, "0.9.5 #5) 口径说明里没有「0.9.1 起」这类陈旧版本标记（放回旧口径 ⇒ 这条与 fixture 那两条一起红）");
	eq(devHintText.includes("0.9.1 起"), false, "0.9.5 #5) 拖拽提示里那个陈旧版本标记也删了（下面 :654 那四条短语仍是原样 ⇒ 删的只有标记）");
	eq(/0\.9\.1\s*起/.test(textOf(dev.second)), false, "0.9.5 #5) 整张卡在开发模式下的可见文案里不再出现「0.9.1 起」（注释里留不留不管，用户看不到）");
	eq(/0\.9\.1\s*起/.test(textOf(plain.second)), false, "0.9.5 #5) 默认视图同样没有");
	eq(/t\d{1,2}\s*起/.test(textOf(dev.second)), false, "t17 F-07) 整张卡（开发模式）的可见文案里没有任何任务号字样");
	eq(/t\d{1,2}\s*起/.test(textOf(plain.second)), false, "t17 F-07) 默认视图同样没有");
	for (const phrase of ["命中区在光标变成", "这些手柄不可见", "等比缩放原图大小（同步", "落点按「像素吸附」阈值贴边归零（四边比阈值还小就当贴在原图边上归 0，其余保留你拖到的整数，0.9.3 ⑩）"]) {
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

/* ---------- §3g 0.9.11 复测①③④⑤（docs/0.9.x-backlog.md:44-48，2026-12-25 用户真机复测）----------
   ①「裁框挪动按钮 — 功能不明；激活态文字消失」⇒ 状态写进【字面】，样式不再改 color；
   ③「预览表信息过密 — 去掉重复的原图路径、四类外扩控件的有效范围提示；黄字…折叠进 debug；边距来源提示去掉」；
   ④「目标分辨率护栏 — 当前输入无 >0 护栏，期望最小 64」；
   ⑤「尺寸提示排序 — 一行集中：原图 / 缩放后 / 目标 / latent；下一行放扩图方向提示」。
   滚轮那一枚（②）在 tests/verify-0.9.10-inpaint-canvas.mjs 按源码钉（那是一处元素级注册，不是渲染态）。 */
section("3g. 0.9.11 复测①③④⑤：挪裁框状态写在字面上 / 预览表默认视图减负 / 目标分辨率护栏 / 尺寸一行集中");
{
	const plain = await renderBoardCard({ args: { ...FULL_ARGS }, response: { ok: true, status: 200, json: async () => BOARD_PAYLOAD } });
	const dev = await renderBoardCard({ args: { ...FULL_ARGS, debug: true }, response: { ok: true, status: 200, json: async () => BOARD_PAYLOAD } });
	eq(plain.instance.harness.errors.length, 0, "①③④⑤) 默认视图那一路没有错误落进边界");
	eq(dev.instance.harness.errors.length, 0, "①③④⑤) 开发模式那一路没有错误落进边界");

	/* —— ⑤) 尺寸一行集中（backlog:48）—— */
	const sizes = withAttr(plain.second, "data-outpaint-sizes");
	eq(sizes.length, 1, `⑤) 集中那一行尺寸的读数只有一枚（实得 ${sizes.length}）`);
	const sizesText = textOf(sizes[0] ?? null);
	ok(/^原图 \d+×\d+ · 缩放后 \d+×\d+ · 目标画布 \d+×\d+ · latent \d+×\d+/.test(sizesText), `⑤) 四个值按用户点名的顺序排在同一行：${sizesText}`);
	for (const pair of [["原图 ", "缩放后 "], ["缩放后 ", "目标画布 "], ["目标画布 ", "latent "]]) {
		ok(sizesText.indexOf(pair[0]) >= 0 && sizesText.indexOf(pair[0]) < sizesText.indexOf(pair[1]), `⑤) 「${pair[0].trim()}」排在「${pair[1].trim()}」之前（顺序不许再打乱）`);
	}
	ok(!sizesText.includes("方向："), "⑤) 扩图方向不在这一行里（用户要的是【下一行】单独给）");
	eq(withAttr(plain.second, "data-outpaint-direction").length, 1, "⑤) 方向提示单独一枚（data-outpaint-direction）");
	ok(/目标画布 \d+×\d+ · latent \d+×\d+/.test(textOf(plain.second)), "⑤) 「目标画布 … · latent …」这半句原样还在（§3 / §7 / probe 都按这个形状取数 ⇒ 重排没把旧读数拆散）");

	/* —— ③) 预览表减负（backlog:46）：默认视图收起来，debug 原样回来（收起 ≠ 删文案）—— */
	eq(withAttr(plain.second, "data-outpaint-src").length, 0, "③) 默认视图不再把原图路径常显（backlog:46「去掉重复的原图路径 … 折叠进 debug」）");
	eq(withAttr(dev.second, "data-outpaint-src").length, 1, "③) 同一枚路径行在开发模式原样回来");
	eq(withAttr(plain.second, "data-outpaint-pads-source").length, 0, "③) 默认视图没有「边距来源」（backlog:46「边距来源提示去掉（四类控件已共享一套来源）」）");
	eq(withAttr(dev.second, "data-outpaint-pads-source").length, 1, "③) 边距来源在开发模式仍然看得到（排查要看服务端那一份来源判定）");
	ok(!textOf(plain.second).includes("边距来源："), "③) 默认视图可见文案里没有「边距来源：」");
	ok(textOf(dev.second).includes("边距来源："), "③) 那句话在开发模式一字未改地回来");
	const padsLine = withAttr(plain.second, "data-outpaint-pads-line");
	eq(padsLine.length, 1, "③) 四边 / 方向 / 吸附那一行仍然常显（减负减的是重复信息与解释，不是把读数收走）");
	ok(textOf(padsLine[0] ?? null).includes("四边 L"), "③) 那一行的读数本身没被动过");
	ok(!textOf(padsLine[0] ?? null).includes("边距来源"), "③) 那一行末尾的「· 边距来源：…」已摘掉");
	eq(withAttr(plain.second, "data-outpaint-row-hint").length, 0, "③) 默认视图不常显四类控件的有效范围提示（backlog:46）");
	eq(withAttr(dev.second, "data-outpaint-row-hint").length, 3, "③) 三处范围提示在开发模式各回来一枚（像素 / 比例 / 分辨率）");
	ok(!textOf(plain.second).includes("px · 负数向内裁"), "③) 「px · 负数向内裁」不在默认视图");
	ok(textOf(dev.second).includes("px · 负数向内裁"), "③) 同一句在开发模式仍在（措辞一字未改，只是折叠）");
	ok(!textOf(plain.second).includes("px · 长边 ≤"), "③) 「px · 长边 ≤…」不在默认视图");
	ok(textOf(dev.second).includes("px · 长边 ≤"), "③) 同一句在开发模式仍在");

	/* —— ①) 挪裁框：状态写在字面上（backlog:44「功能不明；激活态文字消失」）—— */
	const rpNodes = withAttr(plain.second, "data-outpaint-reposition");
	eq(rpNodes.length, 1, "①) 视角工具条上有「挪裁框」那枚按钮（data-outpaint-reposition）");
	const rp = rpNodes[0];
	const rpText = textOf(rp ?? null);
	ok(rpText.includes("挪裁框"), `①) 文案点名它管的是什么（实得「${rpText}」）`);
	ok(/挪裁框\s*[开关]/.test(rpText), `①) 开/关写在【字面】上，不靠底色反色（旧样式把 color 换成宿主对比色 ⇒ 真机上那四个字看不见）：实得「${rpText}」`);
	eq(rp ? rp.props["aria-pressed"] : undefined, "true", "①) 默认打开（0.9.11 复测③ 起的默认态），aria-pressed 与字面一致");
	if (rp && typeof rp.props.onClick === "function") rp.props.onClick();
	const afterOff = plain.instance.harness.pass(cardRoot(plain.instance.api));
	const offNode = withAttr(afterOff, "data-outpaint-reposition")[0];
	ok(/挪裁框\s*关/.test(textOf(offNode ?? null)), `①) 点一下 ⇒ 字面翻到「关」（实得「${textOf(offNode ?? null)}」）`);
	eq((offNode ?? {}).props ? offNode.props["aria-pressed"] : undefined, "false", "①) aria-pressed 与字面同步（读屏器与眼睛看到的是同一件事）");
	/* 复测①「激活态文字消失」的根因就是旧写法把 color 换成 --dsw-alias-brand-contrast（带 inherit 兜底）。
	   这条钉的是【两态之差】只剩底色与加粗：谁往这两态之间塞回 color，谁就红。 */
	const onStyle = (rp.props ?? {}).style ?? {};
	const offStyle = (offNode ?? {}).props ? (offNode.props.style ?? {}) : {};
	const styleDiff = Object.keys({ ...onStyle, ...offStyle }).filter((key) => JSON.stringify(onStyle[key]) !== JSON.stringify(offStyle[key])).sort();
	/* 本套件没有 deepEq（那是 inpaint-editor 夹具那套的助手）⇒ 这里用 join 比字符串，口径一样。 */
	eq(styleDiff.join("|"), "background|fontWeight", "①) 两态样式只差 background / fontWeight（排序后比）—— 【不再差 color】：复测① 的根因结清，放回旧写法必红");
	ok(!JSON.stringify(onStyle).includes("brand-contrast") && !JSON.stringify(offStyle).includes("brand-contrast"), "①) 两态都不引用 --dsw-alias-brand-contrast（真机上那对变量会让文字与底色同色）");
	eq(onStyle.fontWeight, 700, "①) 打开态靠加粗 + 中性半透明底色区分（文字始终看得见）");
	ok(rp && "color" in onStyle && JSON.stringify(onStyle.color) === JSON.stringify(offStyle.color), "①) 按钮仍然有 color，但两态【同一个】color（继承按钮基样式 ⇒ 换态不闪字）");

	/* —— ④) 目标分辨率护栏（backlog:47）—— */
	const g = plain.instance.api;
	for (const name of ["outpaintResGuardIssueOf", "outpaintResGuardBadOf", "outpaintResGuardTextOf", "outpaintResGuardLabels"]) {
		ok(name in g, `④) ${name} 从同一次求值里递得出来（测试里不抄第二份口径）`);
	}
	if (typeof g.outpaintResGuardIssueOf === "function") {
		eq(g.outpaintResGuardIssueOf(""), "", "④) 留空 = 联动语义，不是非法（backlog:47 要的是 >0 护栏，不是把清空当错误）");
		ok(g.outpaintResGuardIssueOf("0").includes("大于 0"), `④) 0 判非法：${g.outpaintResGuardIssueOf("0")}`);
		ok(g.outpaintResGuardIssueOf("-300").includes("大于 0"), "④) 负数判非法");
		ok(g.outpaintResGuardIssueOf("abc").includes("不是数"), `④) 键入残值判「不是数」：${g.outpaintResGuardIssueOf("abc")}（这一路以前被静默夹成 64 交出去）`);
		eq(g.outpaintResGuardIssueOf("64"), "", "④) 用户要的那个下沿 64 本身合法");
		eq(g.outpaintResGuardIssueOf("4096"), "", "④) 上沿 4096 合法");
		eq(g.outpaintResGuardIssueOf("50"), "", "④) 1~63 不在这里拦：那一档走 t14 F-c 的可见回写（夹到 64 并回写框里），是规范化不是猜");
	}
	if (typeof g.outpaintResGuardBadOf === "function" && typeof g.outpaintResGuardTextOf === "function") {
		eq(g.outpaintResGuardBadOf("", "64").map((row) => row.side).join("|"), "", "④) 一空一合法 ⇒ 没有非法项（不误伤联动）");
		eq(g.outpaintResGuardBadOf("0", "abc").map((row) => row.side).join("|"), "width|height", "④) 两格都非法时两格都点名（不是只报第一格）");
		const guardText = g.outpaintResGuardTextOf(g.outpaintResGuardBadOf("0", "abc"));
		ok(guardText.includes("目标宽") && guardText.includes("目标高"), `④) 那句话点名是哪一格：${guardText}`);
		ok(guardText.includes("最小 64"), "④) 句子里给了用户要的下沿（最小 64）");
		ok(guardText.includes("不是替你猜"), "④) 句子把两条出路说清（填一个数 / 清空回联动）");
		eq(g.outpaintResGuardTextOf([]), "", "④) 没有非法项 ⇒ 那句是空串（卡片那一格因此不渲）");
	}
	/* 卡片读数与 submit 拦下那句共用同一份措辞；两处判的是【同一份】当下值（正在键入的那份优先）。 */
	eq((REGION_SRC.match(/outpaintResGuardTextOf\(/g) || []).length, 2, "④) 共用措辞：调用点两处（卡片那一行读数 + submit 拦下那句），定义处不再写第二份文案（自己写第二份 ⇒ 这条与下面那枚同源钉一起红）");
	ok(REGION_SRC.includes('outpaintResGuardBadOf(outpaintResTypedSideOf("width"), outpaintResTypedSideOf("height"))'), "④) 渲染那一格判的是用户当下这一格里的东西（含未结账的键入残值），不是被夹取后的 draft 值");
	ok(REGION_SRC.includes('const resGuard = outpaintResGuardBadOf(outpaintResTypedSideOf("width"), outpaintResTypedSideOf("height"));'), "④) submit 那一关与卡片读数是同一口径（同一枚 helper、同一份当下值）");

	/* 行为级：往「目标宽」里打 0 ⇒ 当场给护栏读数，点提交【不发】那一发；改回合法值 ⇒ 护栏消失、提交放行。 */
	const resInputs = nodes(plain.second).filter((node) => node.tag === "input" && String((node.props ?? {}).title ?? "").includes("复测④"));
	ok(resInputs.length >= 2, `④) 「目标宽 / 目标高」两格的 title 里都带护栏说明（实得 ${resInputs.length} 枚）`);
	if (resInputs[0] && typeof resInputs[0].props.onChange === "function") resInputs[0].props.onChange({ target: { value: "0" } });
	const badFrame = plain.instance.harness.pass(cardRoot(plain.instance.api));
	const guardNodes = withAttr(badFrame, "data-outpaint-res-guard");
	eq(guardNodes.length, 1, "④) 打 0 ⇒ 卡片当场给出护栏读数（不用等提交、也不用等失焦）");
	ok(textOf(guardNodes[0] ?? null).includes("必须大于 0"), `④) 读数点名为什么非法：${textOf(guardNodes[0] ?? null)}`);
	const submitBtn = withAttr(badFrame, "data-outpaint-submit")[0];
	ok(Boolean(submitBtn), "④) 这一帧提交按钮还在（护栏不是把整张卡拆掉）");
	if (submitBtn && typeof submitBtn.props.onClick === "function") submitBtn.props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 0));
	eq(plain.instance.postCalls.filter((call) => call.path === plain.instance.api.OUTPAINT_FORM_RUN_ROUTE).length, 0, "④) 非法值点提交 ⇒【一发都不发】（不开轮次、不挨服务端 400）");
	const afterBlocked = plain.instance.harness.pass(cardRoot(plain.instance.api));
	ok(textOf(afterBlocked).includes("这次没提交"), "④) 拦下那一刻在卡上看得见（那句 note 与护栏读数是同一份措辞）");
	const resInputs2 = nodes(afterBlocked).filter((node) => node.tag === "input" && String((node.props ?? {}).title ?? "").includes("复测④"));
	if (resInputs2[0] && typeof resInputs2[0].props.onChange === "function") resInputs2[0].props.onChange({ target: { value: "1024" } });
	const fixedFrame = plain.instance.harness.pass(cardRoot(plain.instance.api));
	eq(withAttr(fixedFrame, "data-outpaint-res-guard").length, 0, "④) 改回一个合法的数 ⇒ 护栏读数当场消失（不是常驻吓人的红字）");
	const submitBtn2 = withAttr(fixedFrame, "data-outpaint-submit")[0];
	if (submitBtn2 && typeof submitBtn2.props.onClick === "function") submitBtn2.props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 0));
	ok(plain.instance.postCalls.filter((call) => call.path === plain.instance.api.OUTPAINT_FORM_RUN_ROUTE).length >= 1, "④) 合法的数仍然照常提交（护栏不是把这条路堵死）");
}

/* ---------- §7 视角动作（0.9.1 需求②-二/三）：现点一次、现拖一次，看画布与读数怎么变 ----------
   这套 React 桩的 useState 把值存进跨 pass 的槽里，所以「点一下 → 再 pass 一遍」就是真 React 里
   setState 之后的那一帧。这一节要证明的是：视角三值只动画布，不动扩图几何，也一次请求都不发。 */
/* ---------- §3i 0.9.6 §F-A4 卡片侧（1.0.0 t7）：预览那句「会不会被挡」进卡片 ---------- */
section("3i. F-A4：载荷里带 ⚠ 的那句进卡片（只搬运，绝不在客户端重算第二套判据）");
{
	/* 登记口径（docs/0.9.x-backlog.md §0.9.10 轮残留 F-A4）：0.9.10 把 alpha 取证做成了结构（result.outpaintMaskAlpha
	   + 回执一行），但【卡片】当时对 band/notes 零读取 ⇒ 用户在这张表上看不到「这一发提交时可能被空带护栏挡」那句
	   话，只在工具回执里看得见。这一节钉的就是搬运契约：卡片读载荷里带 ⚠ 的 note，原样显示；同时钉住卡片
	   【没有】自己读 band.refused / 重算空带 —— 那会变成第二套判据（F-A4 真正要防的是两套口径漂开）。 */
	const warnMarker = "⚠ SENTINEL-F-A4 这种四边【提交时会不会被挡，预览这里说不准】";
	const shapeOf = (notes) => ({
		workflow: "flux-outpaint",
		workflowDefaulted: true,
		source: { name: "in.png", width: 1024, height: 768, url: "/comfyui/assets/raw?path=assets/in.png&sig=abc" },
		kit: { detected: true, level: "board" },
		padRule: { min: -3000, max: 3000 },
		limits: { marginAbs: 3000, maxSingleSideCrop: 4096 },
		notes,
		padColor: "#7f7f7f",
	});
	const pureInst = instantiate(REGION_SRC, { fetch: () => Promise.resolve({ ok: true, status: 200, json: async () => ({}) }) });
	const warnOf = pureInst.api.outpaintBandWarnLinesOf;
	eq(warnOf(null).length, 0, "3i.1) 载荷还没到 ⇒ 空数组（不炸，也不谎报有一句）");
	eq(warnOf({ notes: "不是数组" }).length, 0, "3i.2) notes 不是数组 ⇒ 空数组（脏载荷不炸卡片）");
	eq(JSON.stringify(warnOf({ notes: [warnMarker, "这条不带警示符号，不进卡片", "", null, 7, {}] })), JSON.stringify([warnMarker]), "3i.3) 只挑带 ⚠ 的那几条，脏条目一条条兜住");
	eq(warnOf({ notes: [warnMarker, warnMarker, warnMarker, warnMarker] }).length, 3, "3i.4) 最多三条（不把整段日志灌进卡片）");
	eq(String(warnOf({ notes: [`⚠ ${"长".repeat(500)}`] })[0]).length, 421, "3i.5) 超长那句截到 420 字符 + 一枚省略号");
	eq(warnOf({ notes: [`   ${warnMarker}   `] })[0], warnMarker, "3i.6) 首尾空白抹掉再显示（不留一行看起来缩进的怪句子）");
	const withWarn = await renderBoardCard({
		args: { image: "assets/in.png", workflow: "" },
		response: { ok: true, status: 200, json: async () => shapeOf([warnMarker, "这条不带警示符号"]) } });
	eq(withWarn.instance.harness.errors.length, 0, "3i.7) 这一路零错误落进边界");
	eq(withAttr(withWarn.second, "data-outpaint-band-warn").length, 1, "3i.8) 卡片渲出那一句（不是只有工具回执里看得见）");
	ok(textOf(withWarn.second).includes(warnMarker), "3i.9) 原样搬运：卡片不改写、不缩写那句服务端话");
	ok(!textOf(withWarn.second).includes("这条不带警示符号"), "3i.10) 不带 ⚠ 的 note 不跟着一起进这一行（默认视图减负的口径不变）");
	const noWarn = await renderBoardCard({
		args: { image: "assets/in.png", workflow: "" },
		response: { ok: true, status: 200, json: async () => shapeOf(["普通 note，这一条不含那枚警示符号"]) } });
	eq(withAttr(noWarn.second, "data-outpaint-band-warn").length, 0, "3i.11) 没有带 ⚠ 的 note ⇒ 这一行不出现（不是常驻一行）");
	eq(noWarn.instance.harness.errors.length, 0, "3i.12) 干净载荷同样零错误");
	eq((REGION_SRC.match(/"data-outpaint-band-warn"/g) || []).length, 1, "3i.13) 这枚读数属性全段只此一处（不留第二处各写一遍）");
	ok(!REGION_SRC.includes("band.refused"), "3i.14) 卡片【不读】band.refused ⇒ 判据仍在服务端一处（F-A4 要防的是两套口径漂开）");
	ok(!REGION_SRC.includes("outpaintBandIsEmpty") && !REGION_SRC.includes("bandEmpty"), "3i.15) 卡片也不自己判空带（同上：不复制判据）");
	ok(REGION_SRC.includes("outpaintBandWarnLinesOf(board)"), "3i.16) 组件读的是【已经拿到的那份 board 载荷】，不是为这一行另发一次请求");
	ok(!REGION_SRC.includes("outpaintBandWarnLinesOf(preview)"), "3i.17) 组件【不读】那份本地重算的 preview：它由 outpaintPreviewOf 现算，里面根本没有 notes（读它就是永远为空）");
}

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
	/* 0.9.2 ③：beginPan 现在把「量视口 + 捕获指针」都钉在视口元素上（canvasRef.current），
	   因为拖内容区也走同一条平移路 —— 那时候事件目标是原图块，拿它当视口去钳位就是错的。
	   这套桩没有真实挂载，所以从渲染树里把 ref 接到假视口上（ref 对象是 useRef 的槽位，跨趟渲染同一个）。 */
	const canvasVNode = withAttr(reset, "data-outpaint-canvas")[0];
	ok(canvasVNode && canvasVNode.props && canvasVNode.props.ref, "0.9.2 ③ 前置：画布元素挂了 ref ⇒ 平移的钳位/捕获有确定的视口元素");
	canvasVNode.props.ref.current = fakeCanvas;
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
	/* 0.9.3 ⑦：body 里多了一个轮次键 cardRun（t2 白名单收的，^[A-Za-z0-9_-]{8,64}$）。
	   F-04 的原话【照旧成立】：视角三值既不直接进 body、也不绕道改模型字段 —— 所以这里把轮次键摘掉再逐键对拍，
	   同时把轮次键本身钉住：形状合法 + 两次提交各一份（t2 的 F-B11/B12：复用 callId 会把两张卡并成一轮）。 */
	const stripRun = (body) => {
		const rest = { ...body };
		delete rest.cardRun;
		return rest;
	};
	eq(JSON.stringify(stripRun(viewBody)), JSON.stringify(stripRun(control.postCalls[0].body)), "F-04) 动过视角的实例与没动视角的实例，除【轮次键 cardRun】外 body 逐键逐值一致 ⇒ 视角三值既没直接进 body，也没绕道改到任何模型字段");
	ok(/^[A-Za-z0-9_-]{8,64}$/.test(String(viewBody.cardRun)), `0.9.3 ⑦) 提交体带 cardRun，且是 t2 那条形状（实得「${viewBody.cardRun}」）`);
	ok(String(viewBody.cardRun) !== String(control.postCalls[0].body.cardRun), "0.9.3 ⑦) 两次提交的 cardRun 互不相同 ⇒ 卡内两轮不会被并成一轮");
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
	/* ---------- 8) 0.9.3 ②/#3 改写后的 F-03：按住原图块 = 改四边（视角不动），平移只走深灰空白 ----------
	   这条链路三段历史：0.9.1 有 body 拖（但会把档位从 targetRatio 翻成 pixels）；0.9.2 队长裁定 #3
	   整条摘掉、内容区改走平移（真机③「拖空白无效」那次）；0.9.3 真机② 用户明确要求加回来，
	   语义钉成【同时改四边】：每轴总量守恒、负 pad 保留符号、zoom/pan/锁住的 fit 一个值都不动，
	   并且【不改 draft.mode】（目标比例 / 目标分辨率档退回平移，见新夹具）。
	   0.9.2 那三条按在原图块上的读数因此全部反过来钉：画布光标不再变 grabbing、视图不再平移、
	   四边【必须】变（但画布尺寸守恒）。事件依旧由 chainTo/bubble 按渲染树层序模拟（这套桩没有 DOM）。 */
	const bodyChain = chainTo(recentered, "data-outpaint-source-box");
	ok(bodyChain.length >= 3, `③ 前置：从原图块往外数得出 ${bodyChain.length} 层（原图块 → 目标框 → 视角层 → 画布）⇒ 冒泡按这一串依次送`);
	ok(bodyChain.some((node) => "data-outpaint-canvas" in (node.props ?? {})), "③ 前置：这一串最外一层就是画布（平移的钳位/捕获挂在那层）");
	eq(withAttr(recentered, "data-outpaint-source-drag").map((node) => node.props["data-outpaint-source-drag"]).join(","), "body", "0.9.3 ② 前置：固定像素档里原图块那一层在【按下那一刻】走 body 拖（改四边），不是平移");
	const geoBeforeBodyDrag = geoText(recentered);
	const padVals = (tree) => ["左", "右", "上", "下"].map((k) => px(String(nodes(tree).find((node) => node.tag === "input" && node.props["aria-label"] === `${k}扩像素`).props.value))).join(",");
	const canvasOfText = (tree) => (/目标画布 [^·|]+ · latent [^·|]+/.exec(textOf(tree)) || [""])[0].trim();
	const padBeforeBodyDrag = padVals(recentered);
	const downEvent = bubEvent(300, 300);
	eq(bubble(bodyChain, "onPointerDown", downEvent), true, "②) 原图块那次按下在内容层被截住（beginDrag 里 stopPropagation 仍在，不会一层送两遍）");
	const bodyDown = pass();
	eq(styleOf(bodyDown, "data-outpaint-canvas").cursor, "grab", "0.9.3 ②) 按在原图块上【不再】走平移 ⇒ 画布光标保持 grab（0.9.2 这里是 grabbing，那一版把内容区当平移层）");
	eq(withAttr(bodyDown, "data-outpaint-source-box").length, 1, "0.9.3 ②) 原图块自己的光标同时跟着变（下面那条读它的 style.cursor）");
	eq(styleOf(bodyDown, "data-outpaint-source-box").cursor, "grabbing", "0.9.3 ②) 手型在内容块上变 grabbing ⇒ 用户一眼知道这一拖会改四边，而不是把画面拖走");
	const movedEvent = bubEvent(420, 300);
	eq(bubble(bodyChain, "onPointerMove", movedEvent), true, "②) 每一次 move 同样只被内容层接住一次（不会既平移又改四边）");
	const bodyMoved = pass();
	const panPair = (tree) => {
		const bg = String(styleOf(tree, "data-outpaint-canvas").backgroundPosition);
		const m = String(styleOf(tree, "data-outpaint-view-layer").transform).match(/calc\(-50% \+ (-?[0-9.]+)px\), calc\(-50% \+ (-?[0-9.]+)px\)/u);
		return { bg, tf: m ? `${m[1]}px ${m[2]}px` : "?" };
	};
	const movedPan = panPair(bodyMoved);
	eq(movedPan.bg, "0px 0px", `0.9.3 ②) 在原图块上横拖 120px ⇒ 视角【一点没动】（backgroundPosition=${movedPan.bg}；0.9.2 这里跟着平移 120px，正是真机②「我要改边距它却把画面拖走」的表现）`);
	eq(movedPan.tf, "0px 0px", "0.9.3 ②) 视角层 transform 也没有位移 ⇒ 这一拖只写四边，zoom/pan 两个通道都没被碰");
	const bodyUpEvent = bubEvent(420, 300);
	eq(bubble(bodyChain, "onPointerUp", bodyUpEvent), true, "0.9.3 ②) 抬手也被内容层截住（endDrag 只跑一次，不会既在内容层又在画布层清一遍状态）");
	const bodyUp = pass();
	eq(styleOf(bodyUp, "data-outpaint-canvas").cursor, "grab", "0.9.3 ②) 抬手光标仍是 grab（body 拖生命周期干净：dragRef 与 dragging 都放手了）");
	/* 这一拖到底改到了什么：四边【必须】变，但每轴的总和不变 ⇒ 画布/latent 读数逐值不变
	   （outpaintBodyDragOf 的守恒式，T1 §2 C7a-c；摘掉守恒 ⇒ 这里红）。 */
	ok(padVals(bodyUp) !== padBeforeBodyDrag, `0.9.3 ②) 按住原图块横拖真的改了四边：「${padBeforeBodyDrag}」→「${padVals(bodyUp)}」（0.9.2 这条链路整条不存在，四边一动不动）`);
	eq(canvasOfText(bodyUp), canvasOfText(recentered), `0.9.3 ②) 但画布与 latent 读数逐值不变（拖动量在左右两边之间转移，不放大目标）：「${canvasOfText(bodyUp)}」`);
	const padPairSum = (tree, a, b) => px(String(nodes(tree).find((node) => node.tag === "input" && node.props["aria-label"] === `${a}扩像素`).props.value)) + px(String(nodes(tree).find((node) => node.tag === "input" && node.props["aria-label"] === `${b}扩像素`).props.value));
	eq(padPairSum(bodyUp, "左", "右"), padPairSum(recentered, "左", "右"), "0.9.3 ②) 左右两边之和守恒（每轴总量不变 ⇒ 目标宽度不动）");
	eq(padPairSum(bodyUp, "上", "下"), padPairSum(recentered, "上", "下"), "0.9.3 ②) 上下两边之和守恒（横向拖动不该碰另一条轴）");
	eq(withAttr(bodyUp, "data-outpaint-source-drag").map((node) => node.props["data-outpaint-source-drag"]).join(","), "body", "0.9.3 ②) 拖完也没有把档位翻走：这一层仍按固定像素档的 body 拖对待（0.9.1 那种「顺手切到 pixels」不再发生）");
	eq(instance.postCalls.length, 1, "0.9.2 ③) 这一串拖动没有偷偷再发 run 请求（上面 F-04 那一次仍是唯一一次）");
	/* 手柄命中优先：这套桩没有 DOM，不会靠层叠自己决定谁先收到事件，那就把【顺序】钉死——
	   原图块必须渲染在六枚尺寸框边手柄与原图右下角缩放柄【之前】，
	   于是同一落点上后渲染的手柄在上层、先吃掉 pointerdown（T1 §2 C9 的现场结论）。 */
	{
		const flat = nodes(bodyUp);
		const idxOf = (attr) => flat.findIndex((node) => node.props && attr in node.props);
		const srcIdx = idxOf("data-outpaint-source-box");
		const scaleIdx = idxOf("data-outpaint-scale-handle");
		const edgeIdxs = flat.filter((node) => node.props && "data-outpaint-frame-edge" in node.props).map((node) => flat.indexOf(node));
		ok(srcIdx >= 0 && scaleIdx > srcIdx && edgeIdxs.length === 6 && edgeIdxs.every((i) => i > srcIdx), `0.9.3 ②) 手柄在原图块【之后】渲染（原图块 #${srcIdx} · 六枚边手柄 #${edgeIdxs.join("#")} · 缩放柄 #${scaleIdx}）⇒ 同一落点上手柄先吃 pointerdown（优先级按 DOM 顺序，不靠 z-index 猜）`);
	}
	/* 反方向：右边手柄拖一把 ⇒ 只改几何，视图不平移。这一条以前是「拖原图本体改四边」，
	   新语义下改尺寸的入口只有六条边/角手柄，所以入口本身必须在现场被跑一遍。 */
	withAttr(bodyUp, "data-outpaint-view").find((node) => node.props["data-outpaint-view"] === "reset").props.onClick();
	const recentered2 = pass();
	eq(styleOf(recentered2, "data-outpaint-canvas").backgroundPosition, "0px 0px", "0.9.2 ⑥ 前置：复位把平移归零 ⇒ 下面手柄那一拖才有「视图不许动」的基准");
	const chainWhere = (tree, predicate) => {
		let found = null;
		const walk = (node, ancestors) => {
			if (found || !node) return;
			if (Array.isArray(node)) {
				for (const child of node) walk(child, ancestors);
				return;
			}
			const here = node.tag ? ancestors.concat([node]) : ancestors;
			if (node.props && predicate(node)) {
				found = here.slice().reverse();
				return;
			}
			if (node.children) for (const child of node.children) walk(child, here);
		};
		walk(tree, []);
		return found ?? [];
	};
	const rightChain = chainWhere(recentered2, (node) => node.props && node.props["data-outpaint-frame-edge"] === "right");
	ok(rightChain.length >= 3, `0.9.2 ⑥ 前置：右边手柄在渲染树里有自己的层（数得出 ${rightChain.length} 层）`);
	eq(withAttr(recentered2, "data-outpaint-frame-edge").map((node) => node.props["data-outpaint-frame-edge"]).join(","), ["left", "top", "right", "bottom", "corner", "cornerTL"].join(","), "0.9.2 ⑥) 六条边/角手柄都挂在卡上（左 / 上 / 右 / 下 / 右下角 / 左上角 —— 0.9.1 只有右、下、右下角三枚，左边距不对就只能去输入框改）");
	const geoBeforeHandle = geoText(recentered2);
	eq(bubble(rightChain, "onPointerDown", bubEvent(600, 300, 13)), true, "0.9.2 ⑥) 按在右边手柄上也被截住（六枚同一口径，不会漏给画布去平移）");
	const handleChainMove = chainWhere(pass(), (node) => node.props && node.props["data-outpaint-frame-edge"] === "right");
	eq(bubble(handleChainMove, "onPointerMove", bubEvent(700, 300, 13)), true, "0.9.2 ⑥) 手柄拖动过程中的 move 也只被手柄那层接住");
	const handleMoved = pass();
	eq(styleOf(handleMoved, "data-outpaint-canvas").backgroundPosition, "0px 0px", "0.9.2 ⑥) 拖手柄没有把视图带跑（两路互不串：这一拖只改尺寸）");
	const handleUpChain = chainWhere(handleMoved, (node) => node.props && node.props["data-outpaint-frame-edge"] === "right");
	eq(bubble(handleUpChain, "onPointerUp", bubEvent(700, 300, 13)), true, "0.9.2 ⑥) 抬手同样被手柄层截住");
	const handleUp = pass();
	ok(geoText(handleUp) !== geoBeforeHandle, `0.9.2 ⑥) 拖右边手柄确实改了目标画布/四边（改尺寸的入口在手柄上）：「${geoBeforeHandle}」→「${geoText(handleUp)}」`);
	/* 0.9.3 ② 之后同一张卡的 pads 在这节里已经被上面那一拖改过（不再是开局那份 128/128/64/64），
	   所以「只拖一条边」这句要按【相对基准】来钉：这一拖之前抓一份四边，之后只有 right 变，
	   对面（left）与另两条轴（top/bottom）逐值不动。0.9.2 那版写死 L128 是拿开局读数当基准的。 */
	const padsBeforeHandle = padVals(recentered2);
	const padsAfterHandle = padVals(handleUp);
	ok(padsBeforeHandle !== padsAfterHandle, `0.9.3 ⑥) 手柄那一拖确实改到了四边：「${padsBeforeHandle}」→「${padsAfterHandle}」`);
	const padAt = (vals, i) => Number(String(vals).split(",")[i]);
	eq(padAt(padsAfterHandle, 0), padAt(padsBeforeHandle, 0), "0.9.3 ⑥) 拖右边 ⇒ 对面（左）不动（0.9.2 这条基准是开局 128；现在基准是这一拖之前的读数，结论不变）");
	eq(padAt(padsAfterHandle, 2), padAt(padsBeforeHandle, 2), "0.9.3 ⑥) 拖右边 ⇒ 上边不动");
	eq(padAt(padsAfterHandle, 3), padAt(padsBeforeHandle, 3), "0.9.3 ⑥) 拖右边 ⇒ 下边不动");
	ok(padAt(padsAfterHandle, 1) !== padAt(padsBeforeHandle, 1), "0.9.3 ⑥) 只有被拖那一条（右）变了");
	/* F-01 的时态钉：默认 invisible（§3 钉默认态），拖时才亮，抬手再回去。 */
	eq(styleOf(handleUp, "data-outpaint-scale-handle").background, "transparent", "F-01 时态：没在拖 scale 时它是 transparent（§3 钉了默认态，这里钉「拖完回到默认态」）");
	const scaleChain = chainTo(handleUp, "data-outpaint-scale-handle");
	ok(scaleChain.some((node) => "data-outpaint-canvas" in (node.props ?? {})), "F-01) scale 命中区也在画布那一串里面（它跟着视角走：style 的 left/top 出自 vg.ghost）");
	eq(bubble(scaleChain, "onPointerDown", bubEvent(500, 500, 12)), true, "F-01/③) 按在 scale 命中区上同样不外泄给画布（六枚手柄 + scale 同一口径）");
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
	/* t17 C 改钉（旧→新）：旧正则要求旗标行紧跟 style，现在 title 夹在中间（preview=true 那段挪进 title）。
	   改成正则允许属性之间隔着 title —— 这条钉的原意是「那处 style spread 挂在旗标行上、引用与用途没被挪走」，
	   与中间有没有 title 无关；这是产品文案位置变化，不是放宽（spread 与常量的对应关系一字未松）。 */
	ok(/"data-outpaint-preview-flag":\s*"true",[\s\S]{0,600}?style:\s*\{\s*\.\.\.OUTPAINT_FORM_NOTE_STYLE/.test(CLIENT_SRC), "那一处 spread 确实挂在 preview 旗标行上（引用与用途没被挪走；t17 C 之后 title 夹在中间）");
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
	/* 0.9.2 ⑦：固定比例行改成百分比口径，label 上写明了 %（两行同口径不同单位的毛病就这么拆的）。
	   查找这里用 startsWith，免得 0.9.1 的旧名一出现就找不到人、把后面一整串联动断言炸成 TypeError。 */
	const ratioLabelOf = (node) => String(node.props["aria-label"] ?? "");
	const rtLeft = nodes(second).find((node) => node.tag === "input" && ratioLabelOf(node).startsWith("左扩比例"));
	ok(Boolean(leftInput && resW && rtLeft), "三行各取一个输入框做联动对照（左扩像素 / 目标宽 / 左扩比例）");
	eq(ratioLabelOf(rtLeft), "左扩比例 %", "0.9.2 ⑦) 固定比例行的 aria-label 上直接带 % ⇒ 两行不再看着同口径、其实一个像素一个倍数");
	const canvasBefore = (/目标画布 [^·]+ · latent [^·]+/.exec(textOf(second)) || [""])[0];
	const resPlaceholderBefore = resW ? String(resW.props.placeholder) : "";
	const rtPlaceholderBefore = rtLeft ? String(rtLeft.props.placeholder) : "";
	ok(canvasBefore !== "", "改之前先抓到画布/latent 那行读数（后面要比它变没变）");
	ok(resPlaceholderBefore !== "" && rtPlaceholderBefore !== "", "改之前两行的占位都有数（占位不是空串敷衍）");
	leftInput.props.onChange({ target: { value: "300" } });
	const third = instance.harness.pass(cardRoot(instance.api));
	const canvasAfter = (/目标画布 [^·]+ · latent [^·]+/.exec(textOf(third)) || [""])[0];
	const resPlaceholderAfter = String(nodes(third).find((node) => node.tag === "input" && node.props["aria-label"] === "目标宽").props.placeholder);
	const rtPlaceholderAfter = String(nodes(third).find((node) => node.tag === "input" && String(node.props["aria-label"] ?? "").startsWith("左扩比例")).props.placeholder);
	ok(canvasAfter !== canvasBefore, `改一个数，画布/latent 读数当场变：「${canvasBefore}」→「${canvasAfter}」`);
	// 原图 1024×768，左键入 300：0.9.3 ⑩ 起【不再】把像素吸到能整除 snap=16 的格上（那是 0.9.2 吞输入的一半病根），
	// 提交时机只做「贴边归零 + 取整」⇒ 300 原样留下，右仍 128 ⇒ 画布宽 1024 + 300 + 128 = 1452。
	ok(canvasAfter.includes("1452"), "0.9.3 ⑩) 画布宽就是 1024 + 300 + 128 = 1452（键入的 300 不被折到 snap=16 的格点：0.9.2 这里是 304/1456）");
	eq(resPlaceholderAfter, "1452", "0.9.3 ⑩) 目标分辨率行的占位跟着变成 1452（联动照旧，只是四边不再被吸附折过）");
	ok(rtPlaceholderAfter !== rtPlaceholderBefore, `固定比例行的占位也跟着变：「${rtPlaceholderBefore}」→「${rtPlaceholderAfter}」`);
	eq(String(nodes(third).find((node) => node.tag === "input" && node.props["aria-label"] === "左扩像素").props.value), "300", "0.9.3 ⑩/④) 输入框显示的就是用户打进去的 300（框里/读数/body 同一份；0.9.2 这里显示折过的 304）");
	/* 0.9.2 ⑦：两行的口径就此拆开 —— 比例行是百分比（label 带 %、值也是百分比数），像素行是整数像素，
	   占位则统一报「等效补边百分比」（这一边 ÷ 该边原图边长 ×100，一位小数）。0.9.1 的比例行占位放的是
	   等效像素，两行看着同单位其实不同单位，用户按占位抄数必然抄错。 */
	ok(/%$/.test(rtPlaceholderBefore), `0.9.2 ⑦) 固定比例行的占位是百分比口径（实得「${rtPlaceholderBefore}」；0.9.1 这里放的是等效像素）`);
	ok(/%$/.test(String(leftInput.props.placeholder)), `0.9.2 ⑦) 固定像素行的占位也换成百分比（实得「${leftInput.props.placeholder}」；以前放的是等效倍数 0.125 那种没人看得懂的数）`);
	eq(String(rtLeft.props.value), "12.5", "0.9.3 ④) 没被改过的比例格【不再是空的】：它显示的是从那份 pads 派生的百分比（128 ÷ 1024 ×100 = 12.5）。0.9.2 这里框里空着、只有占位能给联动值 —— 两族各存一套数的结果就是框里看不见另一行的数（T1 §4 B3d/B4b：框里与图里两套数同屏）");
	eq(String(resW.props.value), "", "0.9.2 ⑨) 目标分辨率两个框默认留空（0.9.1 常驻 1024/1024，既盖住联动占位，又让「清空」根本做不到）");
	ok(/^\d+$/.test(String(leftInput.props.value)), `0.9.2 ⑦) 像素行显示的是整数像素（实得「${leftInput.props.value}」）`);
	/* 7) 0.9.3 ⑨（真机⑨）：固定像素 / 固定比例这两行【不再有激活态】—— 它们不是两个档，
	   而是同一套几何的两个显示（④），所以「哪一行是生效档」这个问题对它们不存在：
	   既不渲染 data-outpaint-row-active（属性缺席，不是 false），也不给激活样式（那圈主题描边）。
	   另外两行（目标比例 / 目标分辨率）的 engaged 语义在 §8 第 8) 段与 §8b/§8c 各自钉住，没被顺手抹掉。 */
	const labelsAfter = withAttr(third, "data-outpaint-mode");
	const pixelsLabel = labelsAfter.find((node) => node && node.props["data-outpaint-mode"] === "pixels");
	const ratioLabel = labelsAfter.find((node) => node && node.props["data-outpaint-mode"] === "ratio");
	eq(pixelsLabel.props["data-outpaint-row-active"], undefined, "0.9.3 ⑨) 用户改过固定像素行 ⇒ 这一行【也没有】激活态属性（0.9.2 这里是 \"true\"）");
	eq(ratioLabel.props["data-outpaint-row-active"], undefined, "0.9.3 ⑨) 固定比例行同样没有激活态属性（0.9.2 这里是 \"false\"：留着 false 等于还留着那套「谁生效」的概念）");
	eq(pixelsLabel.props.style.background, "transparent", "0.9.3 ⑨) 两行的行名都是透明底（不再有实心主题描边），仅作行名");
	eq(ratioLabel.props.style.background, "transparent", "0.9.3 ⑨) 固定比例行的行名同样透明底");
	/* 行标签仍【不是开关】：cursor 还是 default，这条合同在 0.9.3 之后照旧（取消切档 ≠ 把它变回按钮）。 */
	eq(pixelsLabel.props.style.cursor, "default", "…固定像素行的标签 cursor 还是 default（去激活态没有把它变成可点）");
	eq(ratioLabel.props.style.cursor, "default", "…固定比例行的标签 cursor 还是 default");
	noOutlineDiff(pixelsLabel, ratioLabel, "三态·行标签（0.9.3 ⑨：两行样式一致，都是行名）");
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
	/* 0.9.3 ⑨/④：点过 chip（生效档在目标比例）再去改四边 ⇒ 生效档【视觉上】不再跟着跑：
	   四边两行没有激活态，而「目标比例」那一行因为用户改回了 pads，也不再自称生效档 ⇒ 整帧零激活。
	   实质仍要钉住（下面 pxBody.mode=pixels 那条），这里钉的是「界面不再靠谁最后被改而亮一行」。 */
	eq(withAttr(fifth, "data-outpaint-row-active").filter((node) => node.props["data-outpaint-row-active"] === "true").map((node) => node.props["data-outpaint-mode"]).join(","), "", "0.9.3 ⑨) 点过 chip 再改四边 ⇒ 没有任何一行标自己是生效档（0.9.2 这里会亮 \"pixels\"，正是「靠谁最后被决定档」的界面表现）");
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
	/* 0.9.11 retest 复测③（队长裁定 D3/D4）：这一条以前钉的是【点过 chip 之后四边一动不动】
	   （128/64 那份是 chip 之前的旧值）。现在 chip 会收养当前生效面积重算画布、把四边当场摊平
	   —— 用户复测③ 抱怨的「四组数值联动基准错开」正是旧写法（chip 只写 ratio/mp，四边留着旧数）。
	   所以这里不再钉那三个旧数，钉的是统一几何的两条真不变量（数值本身随 chip 的派生走）：
	   ① 用户刚打的那一边原样上线（0.9.3 ⑩ 不回退：像素行打 200 就是 200，不折 snap 格点）；
	   ② 四边之和 == 「目标分辨率」那两格显示的画布 − 缩放后原图（1024×768，scale=1）
	      ⇒ 四行读数是同一份几何，改一边另三边与那两格一起跟着动。 */
	eq(pxBody.padsPx.left, 200, "0.9.3 ⑩) 界面上打进去的那一边原样上线（200 不被折到 snap=16 的格点：0.9.2 这里是 208）");
	{
		const resWNode = nodes(fifth).find((node) => node.tag === "input" && node.props["aria-label"] === "目标宽");
		const resHNode = nodes(fifth).find((node) => node.tag === "input" && node.props["aria-label"] === "目标高");
		const resWNum = Number(resWNode ? resWNode.props.value : NaN);
		const resHNum = Number(resHNode ? resHNode.props.value : NaN);
		eq(pxBody.padsPx.left + pxBody.padsPx.right, resWNum - 1024, "复测③ 统一几何) 左右两条边距之和 == 生效画布宽 − 缩放后原图宽（chip 那一下把四边与「目标宽」当场联动，不再是各存各的）");
		eq(pxBody.padsPx.top + pxBody.padsPx.bottom, resHNum - 768, "复测③ 统一几何) 上下两条边距之和 == 生效画布高 − 缩放后原图高（同一份几何的另一轴）");
		ok(resWNum === pxBody.padsPx.left + pxBody.padsPx.right + 1024 && Number.isInteger(pxBody.padsPx.right), `复测③) chip 派生出来的另外三条边是整数、并与那两格自洽：${JSON.stringify(pxBody.padsPx)} / 画布 ${resWNum}×${resHNum}`);
	}
	eq(String(nodes(fifth).find((node) => node.tag === "input" && node.props["aria-label"] === "左扩像素").props.value), "200", "0.9.3 ⑩) 框里也是 200（键入缓冲不被吸附反写；提交那一步 clamp+贴边归零之后仍是 200）");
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
	/* 0.9.2 ⑨：这一格用户没输入过 ⇒ 框里【就该是空的】，联动等效值走占位；提交时这一格交的就是占位那个数。
	   （0.9.1 反过来：框里常驻 1024，占位看不见，清空也做不到 —— 于是 body 里那个 1024 是谁选的没人说得清。） */
	const resHeightNode = nodes(resEdited).find((node) => node.tag === "input" && node.props["aria-label"] === "目标高");
	eq(String(resHeightNode ? resHeightNode.props.value : "?"), "", "0.9.2 ⑨) 只改了目标宽 ⇒ 目标高框里仍留空（没输入过就不该有值）");
	const linkedHeightPlaceholder = String(resHeightNode ? resHeightNode.props.placeholder : "");
	ok(/^\d+$/.test(linkedHeightPlaceholder), `0.9.2 ⑨) 空着的这一格靠占位把联动等效值报出来（实得「${linkedHeightPlaceholder}」）`);
	const shownHeight = Number(linkedHeightPlaceholder);
	ok(Number.isFinite(shownHeight) && shownHeight > 0, `改完宽之后目标高仍有可读的联动值（实得 ${linkedHeightPlaceholder}）`);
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

/* ---------- §8c t16 F-06 + 0.9.3 ④/⑩：固定比例行 = 同一套几何的另一张脸；百万像素滑条仍是一档 ----------
   t16 探针：摘掉 patchMp（旧 client/index.js:11105）的 mode 字面量，三套当场全绿。0.9.2 时
   patchRatios 也写 mode（改比例行 ⇒ 档位切 "ratio"）；0.9.3 ④ 之后【固定像素与固定比例是同一份整数
   pads 的两个显示】（队长裁定 8：ratios 降级为派生显示，线上永远发 padsPx），所以这一节的方向换了：
   改比例行不再「切档」，而是【把同一份 pads 从百分比那一侧写进去】—— 上线的仍是 mode=pixels + padsPx，
   并且像素行的读数【当场】跟着变。MP 滑条那一档语义不变（它仍是独立档）。 */
section("8c. 固定比例行：改百分比就是改同一份 pads（上线 padsPx）；百万像素滑条仍切到目标比例档");
{
	/* 各自一份实例，理由同 §8b：不污染 §8/§8b 的 postCalls 计数与档位状态。 */
	const rtInstance = instantiate(REGION_SRC, { fetch: () => Promise.resolve({ ok: true, status: 200, json: async () => BOARD_PAYLOAD }) });
	rtInstance.harness.pass(cardRoot(rtInstance.api));
	await new Promise((resolve) => setTimeout(resolve, 0));
	const rtFirst = rtInstance.harness.pass(cardRoot(rtInstance.api));
	const rtLeft = nodes(rtFirst).find((node) => node.tag === "input" && String(node.props["aria-label"] ?? "").startsWith("左扩比例"));
	ok(Boolean(rtLeft), "t17 F-06 前置：固定比例行的「左扩比例」输入框在（patchRatios 的入口）");
	const pxLeftBefore = nodes(rtFirst).find((node) => node.tag === "input" && node.props["aria-label"] === "左扩像素");
	eq(String(pxLeftBefore.props.value), "128", "0.9.3 ④ 前置：改之前像素行左边的读数就是那份 pads（128）");
	rtLeft.props.onChange({ target: { value: "1.5" } });
	const rtEdited = rtInstance.harness.pass(cardRoot(rtInstance.api));
	/* 0.9.3 ⑨：这两行连「生效档」这个概念都不渲染 ⇒ 整帧里【没有任何】行标签带激活属性
	   （另外两行的 engaged 语义在 §8/§8b/下面 MP 那一段各自钉着，这里不重复）。 */
	eq(withAttr(rtEdited, "data-outpaint-row-active").filter((node) => node.props["data-outpaint-row-active"] === "true").map((node) => node.props["data-outpaint-mode"]).join(","), "", "0.9.3 ⑨) 改固定比例行【不切档】：没有任何一行标自己是生效档（0.9.2 这里是 \"ratio\"）");
	eq(withAttr(rtEdited, "data-outpaint-mode").filter((node) => node.props["data-outpaint-mode"] === "pixels" || node.props["data-outpaint-mode"] === "ratio").map((node) => String(node.props["data-outpaint-row-active"])).join(","), "undefined,undefined", "0.9.3 ⑨) 固定像素 / 固定比例两行【连属性都不出现】（不是把 true 改成 false 留着）");
	/* 0.9.3 ⑩：键入期框里就是用户打的那串字符（缓冲），写进 draft 的换算走 live 那条（只夹不吸）。 */
	eq(String(nodes(rtEdited).find((node) => node.tag === "input" && String(node.props["aria-label"] ?? "").startsWith("左扩比例")).props.value), "1.5", "0.9.3 ⑩) 框里就是刚打的 1.5（键入缓冲，不被换算结果反写）");
	/* 0.9.3 ④ 的正题：改百分比 ⇒ 像素那一行【当场】跟着变（不是只改占位）。
	   1.5% × 该边缩放后边长 1024 = 15.36 ⇒ 取整规则钉死 Math.round ⇒ 15。 */
	const pxLeftAfter = String(nodes(rtEdited).find((node) => node.tag === "input" && node.props["aria-label"] === "左扩像素").props.value);
	eq(pxLeftAfter, "15", "0.9.3 ④) 改比例行的 1.5 ⇒ 像素行左边的读数当场变成 15（1.5% × 1024 = 15.36，取整 Math.round；0.9.2 这里两族互不写穿，T1 §4 的 B3b/B3c 就是这么作废另三条的）");
	eq(String(nodes(rtEdited).find((node) => node.tag === "input" && node.props["aria-label"] === "右扩像素").props.value), "128", "0.9.3 ④) 只联动这一条边，其余三边原样");
	const rtSubmit = nodes(rtEdited).find((node) => node.tag === "button" && /生成扩图|扩图执行中/.test(textOf(node)));
	eq(rtSubmit ? rtSubmit.props.disabled : undefined, false, "t17 F-06 前置：固定比例这一路的提交按钮可点");
	await rtSubmit.props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 0));
	rtInstance.harness.pass(cardRoot(rtInstance.api));
	eq(rtInstance.postCalls.length, 1, "t17 F-06) 这一路只发一个 run 请求");
	const rtBody = rtInstance.postCalls[0].body;
	const rtKeys = Object.keys(rtBody).sort();
	ok(rtKeys.every((key) => KERNEL.OUTPAINT_RUN_FIELDS.includes(key)), `t17 F-06) 固定比例这一路的 body 键集合 ⊆ 服务端白名单：${rtKeys.join(",")}`);
	/* 线上词表里【没有】 "ratios" 这个档名；0.9.3 ④ 之后连 ratios 字段都不发：
	   四边永远以整数 padsPx 上线（服务端 B5c 已证 padsPx 与 ratios 等价，少一条换算路径就少一套数）。 */
	eq(rtBody.mode, "pixels", "t17 F-06) wire 语义没被发明出来：固定比例行上线仍是 mode=pixels（线上词表只有 pixels/ratio/resolution）");
	eq(JSON.stringify(rtBody.padsPx), JSON.stringify({ left: 15, right: 128, top: 64, bottom: 64 }), "0.9.3 ④) 这一路发的是 padsPx，左边就是框里联动出来的那一份（15）");
	ok(!("ratios" in rtBody), "0.9.3 ④) 上线不再有 ratios 这份平行的边距表达（0.9.2 这里是 ratios.left=0.015，两族互不写穿的病根之一）");
	for (const key of ["ratio", "mp", "width", "height"]) ok(!(key in rtBody), `t17 F-06) 固定比例这一路不带 ${key}`);
	eq(rtInstance.harness.errors.length, 0, "t17 F-06) 固定比例这一路没有错误落进边界");

	/* ---------- 0.9.2 ⑧ + 0.9.3 ⑩：真机「比例框里输 1.2 出来变成 1」这条链，两头都要真 ----------
	   现场是用户在「固定比例」四格里敲 1.2。走【真 input 事件路径】（onChange 收到的是字符串），
	   链上任何一层截断都会红：
	   ① step:0.1 ⇒ 浏览器 stepMismatch；
	   ② 换算里任何 Math.trunc ⇒ 12 变 0 或 11；
	   ③ 键入即时写回 ⇒ 框里的 1.2 被换算结果反写成 1.171875 那种没人看得懂的数（0.9.3 ⑩ 的缓冲就是为了这个）。
	   另两行（固定像素 / 目标分辨率）本来就该是整数，它们仍走 step:1/32，这次不放宽。 */
	const decInstance = instantiate(REGION_SRC, { fetch: () => Promise.resolve({ ok: true, status: 200, json: async () => BOARD_PAYLOAD }) });
	decInstance.harness.pass(cardRoot(decInstance.api));
	await new Promise((resolve) => setTimeout(resolve, 0));
	const decFirst = decInstance.harness.pass(cardRoot(decInstance.api));
	const decLeft = nodes(decFirst).find((node) => node.tag === "input" && String(node.props["aria-label"] ?? "").startsWith("左扩比例"));
	ok(Boolean(decLeft), "0.9.2 ⑧ 前置：左扩比例输入框在");
	eq(String(decLeft.props.step), "any", "0.9.2 ⑧) 比例行的 step 是 any ⇒ 1.2 不会被浏览器的 step 校验打回（0.9.1 的 step:0.1 只放行一位小数，真机那一步的截断就从这里开始）");
	eq(String(nodes(decFirst).find((node) => node.tag === "input" && node.props["aria-label"] === "左扩像素").props.step), "1", "0.9.2 ⑧ 对照：固定像素行仍是 step:1（那一行本来就该整数，这次没有顺手放宽）");
	decLeft.props.onChange({ target: { value: "1" } });
	const decHalf = decInstance.harness.pass(cardRoot(decInstance.api));
	eq(String(nodes(decHalf).find((node) => node.tag === "input" && String(node.props["aria-label"] ?? "").startsWith("左扩比例")).props.value), "1", "0.9.3 ⑩) 键入过程中【逐字符不被改写】：打 1 就显示 1（下一步打 .2 才有 1.2；0.9.2 的即时吸附会把中间态吞掉）");
	decLeft.props.onChange({ target: { value: "1.2" } });
	const decEdited = decInstance.harness.pass(cardRoot(decInstance.api));
	const decLeftShown = nodes(decEdited).find((node) => node.tag === "input" && String(node.props["aria-label"] ?? "").startsWith("左扩比例"));
	eq(String(decLeftShown.props.value), "1.2", "0.9.2 ⑧) 输进去的 1.2 在框里还是 1.2（不是 1、不是 1.2000000000000002、也不是被吸成 1.5）");
	const pxEcho = String(nodes(decEdited).find((node) => node.tag === "input" && node.props["aria-label"] === "左扩像素").props.placeholder);
	eq(pxEcho, "1.2%", "0.9.2 ⑧) 这一路 draft(12px) → 占位再回读，小数没被吞：像素行占位报回的就是 1.2%（12 ÷ 1024 ×100 = 1.171875 → 一位小数 1.2）");
	const decSubmit = nodes(decEdited).find((node) => node.tag === "button" && /生成扩图|扩图执行中/.test(textOf(node)));
	eq(decSubmit ? decSubmit.props.disabled : undefined, false, "0.9.2 ⑧ 前置：这一路提交按钮可点");
	await decSubmit.props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 0));
	decInstance.harness.pass(cardRoot(decInstance.api));
	eq(decInstance.postCalls.length, 1, "0.9.2 ⑧) 这一路只发一个 run 请求");
	const decBody = decInstance.postCalls[0].body;
	eq(decBody.padsPx.left, 12, "0.9.2 ⑧/0.9.3 ④) 上线的四边就是 12（1.2% × 1024 = 12.288：任意一层截断都会在这里红，trunc ⇒ 12 也一样但换口径就露馅；0.9.2 这里发的是 ratios.left=0.012）");
	eq(String(decBody.padsPx.left), "12", "0.9.2 ⑧/0.9.3 ④) 序列化上线的就是整数 12，没有 12.288000000000001 那种尾巴（服务端 JSON.parse 之后仍是 12）");
	eq(decInstance.harness.errors.length, 0, "0.9.2 ⑧) 这一路没有错误落进边界");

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
	/* 0.9.3 ⑦：这份 0.9.1 桩的回执【没有】 t2 那圈 slots（t2 之前 run 回执不带槽位）。
	   卡片的兜底口径钉死：不猜哪张属于哪一抽 ⇒ 能显示的文件全落第 1 格，其余格留 pending；
	   带 slots 的真实回执（slot==attemptIndex==第几格）在新夹具 tests/verify-0.9.3-client.mjs 里逐格钉。 */
	eq(withAttr(third, "data-outpaint-tile-slot").map((node) => node.props["data-outpaint-tile-slot"]).join(","), "1,2", "0.9.3 ⑦) 抽数 2 ⇒ 两格按抽号排（槽位号就是 t2 的 attemptIndex）");
	eq(withAttr(third, "data-outpaint-tile").map((node) => node.props["data-outpaint-tile"]).join(","), "filled,pending", "0.9.3 ⑦ 兜底：无 slots 的旧回执不猜归属 ⇒ 第 1 格 filled、第 2 格仍 pending（不装作两抽都成了）");
	eq(withAttr(third, "data-outpaint-tile")[0].props["data-outpaint-tile-files"], "2", "0.9.3 ⑦ 兜底：那一格里装的就是回执那两张（一张都不少）");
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
	/* 0.9.3 ⑤/⑦：这一遍 FULL_ARGS 的抽数是 2 ⇒ 轮里两格；空回执（零文件）既不落图也不删格，
	   两格都停在 pending + 上面那句空态 —— 不假装落地，也不把整排塌掉。 */
	eq(withAttr(third, "data-outpaint-tile").length, 2, "0.9.3 ⑦) 抽数 2 ⇒ 两格【按槽位】渲染（不是把回执摊平成一条）");
	eq(withAttr(third, "data-outpaint-tile").map((node) => node.props["data-outpaint-tile"]).join(","), "pending,pending", "0.9.3 ⑦) 零文件回执 ⇒ 两格都还是 pending（不假装落地），整排不塌");
}
{
	/* 8) t7 F-05 + 0.9.3 ⑤：这一节的方向【反过来了】。
	   0.9.1/0.9.2 钉的是「一次提交换一批，旧批不留」；0.9.3 真机⑤ 用户要的正是
	   「再次生成之后上一轮就没了」的反面 —— 每次提交 append 一轮，旧轮原样保留（上限 5 轮，
	   超出折最早的轮并给可见提示）。所以同一张卡连做两次提交 ⇒ 两轮的图【都要在】，
	   而且能数出两轮、各自带轮次标题。摘掉轮次模型（退回单槽覆盖）下面三枚必红。 */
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
	eq(withAttr(beforeAny, "data-outpaint-round").length, 0, "⑤ 前置：还没提交 ⇒ 一轮都没有（不是凭空摆一排空占位）");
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
	eq(thumbsSecond.length, 3, "0.9.3 ⑤) 第二帧的缩略图数 = 两轮之和（2 + 1）：旧轮不被新轮取代（0.9.2 这里是 1，正是真机⑤「再抽一次上一轮就没了」）");
	const srcsOfSecond = thumbsSecond.map((node) => decodeURIComponent(String(node.props.src))).join("|");
	ok(srcsOfSecond.includes("first_A_.png") && srcsOfSecond.includes("first_B_.png"), "0.9.3 ⑤) 第一次那两张【还在】同一帧里（旧轮保留，不是只靠记忆）");
	ok(srcsOfSecond.includes("second_only_.png"), "0.9.3 ⑤) 第二次那一批也在（新一轮 append 而不是把整段换成新的）");
	eq(withAttr(afterSecond, "data-outpaint-round").length, 2, "0.9.3 ⑤) 数得出两轮（每轮一段，不是一段里混着两批）");
	eq(withAttr(afterSecond, "data-outpaint-round-seq").map((node) => node.props["data-outpaint-round-seq"]).join(","), "1,2", "0.9.3 ⑤) 轮次序号按提交顺序递增（第 1 轮在前、第 2 轮在后）");
	ok(textOf(afterSecond).includes("第 1 轮") && textOf(afterSecond).includes("第 2 轮"), "0.9.3 ⑤) 每轮都有人看得懂的轮次标题");
	eq(withAttr(afterSecond, "data-outpaint-gallery").length, 1, "F-05) 还是那一段画廊，没有叠出第二段（多轮在同一栏里分段）");
	ok(textOf(withAttr(afterSecond, "data-outpaint-gallery-head")[0]).includes("本次产物 1 张"), "F-05) 首行报的就是这一批的张数（「本次」= 最近这一次提交）");
	/* 0.9.3 t17 D（队长 m01702）改钉，旧→新：
	   旧钉：head 含「最近 5 轮」—— 0.9.3 ⑤ 把上限常驻写在首行。
	   新钉：head = 「内联画廊 · N 轮」，上限只在【真折叠过】时才写出来（「另有 N 轮已折叠（卡内只保留最近 5 轮）」），
	   没折叠就不占一行。轮数信息仍在（这是 D 要求保留的那条），上限文案改由折叠注承担。
	   折叠场景的正面钉在 tests/verify-0.9.3-client.mjs §5（连开 6 轮 ⇒ 「另有 1 轮已折叠」+ rounds-note=5），
	   这里钉的是【没折叠就别常驻】这一半。信息没丢，只是不再对没到上限的用户唠叨。 */
	ok(textOf(withAttr(afterSecond, "data-outpaint-gallery-head")[0]).includes("2 轮"), "t17 D 首行仍报轮数（旧轮不被取代这件事用户看得见）");
	ok(!textOf(withAttr(afterSecond, "data-outpaint-gallery-head")[0]).includes("保留最近"), "t17 D 没折叠过就不在首行写上限（折叠注才写，见 verify-0.9.3-client.mjs §5）");
	ok(!textOf(withAttr(afterSecond, "data-outpaint-gallery-head")[0]).includes("点缩略图放大"), "t17 D 删掉「点缩略图放大」这类操作解释（缩略图点开是常规交互，不需要一行字教）");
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

/* ---------- §11 0.9.2 真机③⑤⑩：视角尺度锁 / 原图不被整块裁没 / 真机视口下拖多少动多少 ----------
   这一节全部在 DOM 层取证，不去重算口径（口径在 tests/outpaint_form_fixture_test.cjs 的纯函数那节钉）：
   ⑤ 真机现象 = 改一个参数画面就自己缩放一次（fit=min(1,260/目标画布长边) 每趟重算）；
   ⑩ 真机现象 = 点「目标比例」那行的 chip 之后原图整块消失（居中分配产生负四边 → stage overflow:hidden 裁掉）；
   ③ 真机现象 = 在深灰网格空白处按下拖动毫无反应（内容 260px 小于视口 ~720×320 → 旧的 panClamp 把位移钉回 0）。
   §7 那套假视口是 100×100，比内容还小，所以它天生测不到 ③ —— 这里补一个真机量级的视口。 */
section("11. 0.9.2 ③⑤⑩：改四边不换尺度（fit 只在首屏/复位定一次）、档位切换不吞原图、720×320 视口下拖 120px 就动 120px");
{
	/* 本段自带一份 styleOf（§7 那个是块内的，够不到这里），口径一样：取带这个属性的第一个节点的 style。 */
	const styleOf = (tree, attr) => {
		const node = withAttr(tree, attr)[0];
		return node && node.props && node.props.style ? node.props.style : {};
	};
	/* 客户端这些尺寸是带单位的字符串（"208px"），先剥成数再比，免得 NaN 一路假红。 */
	const numPx = (value) => Number(String(value).replace("px", "").trim());
	const layerPan = (tree) => {
		const m = String(styleOf(tree, "data-outpaint-view-layer").transform).match(/calc\(-50% \+ (-?[0-9.]+)px\),\s*calc\(-50% \+ (-?[0-9.]+)px\)/u);
		return m ? { x: Number(m[1]), y: Number(m[2]) } : { x: null, y: null };
	};
	const imgStyleOf = (tree) => {
		const box = withAttr(tree, "data-outpaint-source-box")[0];
		const img = box ? nodes(box).find((node) => node.tag === "img") : null;
		return img && img.props.style ? img.props.style : null;
	};
	/* ---- ⑤ 尺度锁：右边距 128 → 800，目标画布 1280 → 1952，原图块在屏幕上该保持同一个像素尺度 ---- */
	const lock = await renderFullCard(REGION_SRC);
	const srcBefore = imgStyleOf(lock.second);
	const stageBefore = styleOf(lock.second, "data-outpaint-stage");
	ok(srcBefore && numPx(srcBefore.width) > 0 && numPx(srcBefore.height) > 0, `⑤ 前置：首屏真的挂了原图 <img>（${srcBefore ? `${srcBefore.width}×${srcBefore.height}` : "无"}），不是「原图」两个字顶替（真机④的另一种表现）`);
	const rightPx = nodes(lock.second).find((node) => node.tag === "input" && node.props["aria-label"] === "右扩像素");
	ok(Boolean(rightPx), "⑤ 前置：右扩像素输入框在");
	rightPx.props.onChange({ target: { value: "800" } });
	const widened = lock.instance.harness.pass(cardRoot(lock.instance.api));
	ok(textOf(widened).includes("1952"), `⑤ 前置：目标画布确实被推到 1952（1024 + 左 128 + 右 800）：「${(/目标画布 [^·]+/.exec(textOf(widened)) || [""])[0]}」`);
	const srcAfter = imgStyleOf(widened);
	ok(srcAfter && numPx(srcAfter.width) > 0, "0.9.2 ⑤) 推到 1952 之后原图 <img> 还在场，没有换成占位");
	eq(String(srcAfter.width), String(srcBefore.width), "0.9.2 ⑤) 目标画布从 1280 涨到 1952，肉眼看到的原图像素尺度【一点没变】⇒ fit 只在首屏定一次，不再随几何重算（0.9.1 这里会从 0.203 掉到 0.133，原图块 208px→136px）");
	eq(String(srcAfter.height), String(srcBefore.height), "0.9.2 ⑤) 竖向同理不变");
	const stageAfter = styleOf(widened, "data-outpaint-stage");
	ok(numPx(stageAfter.width) > numPx(stageBefore.width), `0.9.2 ⑤) 变的是内容区本身（舞台宽度 ${stageBefore.width} → ${stageAfter.width}），不是整块视图被缩放 —— 「只有画布变大、看到的原图还是那么大」`);
	/* 只有用户主动复位才重算尺度：按「复位」之后原图块才跟着新的 260 上限缩一次。 */
	withAttr(widened, "data-outpaint-view").find((node) => node.props["data-outpaint-view"] === "reset").props.onClick();
	const rearmed = lock.instance.harness.pass(cardRoot(lock.instance.api));
	const srcReset = imgStyleOf(rearmed);
	ok(numPx(srcReset.width) < numPx(srcBefore.width), `0.9.2 ⑤) 「复位」这一按才把尺度重新贴到 260 上限：原图块 ${srcBefore.width} → ${srcReset.width} ⇒ 改视角的入口只有首屏 / 缩放 / 复位这三个（真机⑤要的正是这个）`);
	eq(lock.instance.postCalls.length, 0, "0.9.2 ⑤) 这一串调参与复位都没有偷偷提交（视角是界面状态，不上线）");

	/* ---- ⑩ 档位切换不吞原图：9:16 chip → 居中分配必然出负四边（0.9.1 由 stage overflow:hidden 整块裁掉） ---- */
	const chipCase = await renderFullCard(REGION_SRC);
	const sixteen = nodes(chipCase.second).find((node) => node.tag === "button" && textOf(node) === "9:16");
	ok(Boolean(sixteen), "⑩ 前置：目标比例行那枚 9:16 chip 在");
	sixteen.props.onClick();
	const tilted = chipCase.instance.harness.pass(cardRoot(chipCase.instance.api));
	eq(withAttr(tilted, "data-outpaint-crop-shade").length > 0, true, `0.9.2 ⑩) 负四边那一侧改用斜纹遮挡标出来（实得 ${withAttr(tilted, "data-outpaint-crop-shade").length} 块），而不是把原图整块裁进隐藏框里`);
	eq(styleOf(tilted, "data-outpaint-stage").overflow, "visible", "0.9.2 ⑩) 舞台不再 overflow:hidden ⇒ 切档位/点 chip 不会再「把原图变没」（真机⑩：原图消失、再点画布才回来）");
	const tiltedImg = imgStyleOf(tilted);
	ok(tiltedImg && numPx(tiltedImg.width) > 0 && numPx(tiltedImg.height) > 0, `0.9.2 ⑩) 点完 chip 原图 <img> 仍在 DOM 且尺寸没被压成 0（实得 ${tiltedImg ? `${tiltedImg.width}×${tiltedImg.height}` : "无"}）`);
	const tiltedShadeEdges = withAttr(tilted, "data-outpaint-crop-shade").map((node) => node.props["data-outpaint-crop-shade"]).join(",");
	ok(/left|right|top|bottom/.test(tiltedShadeEdges), `0.9.2 ⑩) 遮挡块标得出是哪一侧被裁（实得「${tiltedShadeEdges}」）`);
	eq(chipCase.instance.postCalls.length, 0, "0.9.2 ⑩) 点 chip 只是换档，不提交、也不动四边的值（0.9.1 那一步在别的交互里会把负四边夹回 0 并翻档，见 §7/F-03）");
	/* 被裁的读数也要说实话：crop 行在这一档必须出现（以前原图被裁而界面一个字不说）。 */
	ok(/被裁|超出|crop/i.test(textOf(tilted)) || withAttr(tilted, "data-outpaint-crop").length > 0, `0.9.2 ⑩) 界面上说得出「这一档原图会被裁」（读数或 crop 行至少占一样）`);

	/* ---- ③ 真机视口：内容 260×182 小于视口 720×320，拖 120/−80 必须真位移 120/−80 ---- */
	const realCase = await renderFullCard(REGION_SRC);
	const realCanvas = withAttr(realCase.second, "data-outpaint-canvas")[0];
	ok(Boolean(realCanvas && realCanvas.props.ref), "③ 前置：画布挂了 ref ⇒ 视口尺寸有确定来源（0.9.2 起 beginPan 量的是这一层，不是事件目标）");
	realCanvas.props.ref.current = { clientWidth: 720, clientHeight: 320, setPointerCapture: () => {}, releasePointerCapture: () => {} };
	const realPan = (x, y) => ({ clientX: x, clientY: y, pointerId: 11, currentTarget: realCanvas, stopPropagation: () => {}, preventDefault: () => {} });
	const downNode = withAttr(realCase.second, "data-outpaint-canvas")[0];
	downNode.props.onPointerDown(realPan(300, 300));
	const realMoved = realCase.instance.harness.pass(cardRoot(realCase.instance.api));
	withAttr(realMoved, "data-outpaint-canvas")[0].props.onPointerMove(realPan(420, 220));
	const realMoved2 = realCase.instance.harness.pass(cardRoot(realCase.instance.api));
	const realBg = String(styleOf(realMoved2, "data-outpaint-canvas").backgroundPosition);
	eq(realBg, "120px -80px", "0.9.2 ③) 真机量级的视口（720×320）里内容只有 260×182 ⇒ 在空白处拖 +120/−80 就真的平移 120/−80（0.9.1 的钳位是 free=(内容−视口)/2<0 ⇒ 钉回 0，实得 0px 0px，就是真机③「拖空白无效」）");
	const realLayer = layerPan(realMoved2);
	eq(realLayer.x, 120, `0.9.2 ③) 视角层与网格同一趟平移（transform「${styleOf(realMoved2, "data-outpaint-view-layer").transform}」的横向位移就是 120）⇒ 拖动中内容真的跟着走，不是网格动内容不动`);
	eq(realLayer.y, -80, "0.9.2 ③) 竖向同理（内容跟着走，不是只换背景）");
	withAttr(realMoved2, "data-outpaint-canvas")[0].props.onPointerUp(realPan(420, 220));
	const realHeld = realCase.instance.harness.pass(cardRoot(realCase.instance.api));
	eq(String(styleOf(realHeld, "data-outpaint-canvas").backgroundPosition), "120px -80px", "0.9.2 ③) 松手之后位置保持（不是抬手弹回居中）");
	/* 缩放之后按新视口重钳，但不跳变：放大 1.25 趟里位移仍在钳位窗口内 ⇒ 数值不变。 */
	withAttr(realHeld, "data-outpaint-view").find((node) => node.props["data-outpaint-view"] === "in").props.onClick();
	const realZoomed = realCase.instance.harness.pass(cardRoot(realCase.instance.api));
	eq(String(styleOf(realZoomed, "data-outpaint-canvas").backgroundPosition), "120px -80px", "0.9.2 ③) 点「放大」之后平移值不跳变（内容涨到 325×228 仍小于这个视口 ⇒ 钳位窗口跟着变但不把已有位移抹掉；0.9.1 这里会被弹回 0）");
	const zoomedImg = imgStyleOf(realZoomed);
	ok(zoomedImg && Math.abs(numPx(zoomedImg.width) - numPx(srcBefore.width) * 1.25) < 1.01, `0.9.2 ③) 缩放这一趟【用户主动】改的才是尺度：原图块 ${srcBefore.width} → ${zoomedImg ? zoomedImg.width : "?"}（×1.25）`);
	eq(realCase.instance.harness.errors.length, 0, "0.9.2 ③) 这一路没有错误落进边界");
}

/* ---------- §12 0.9.2 ④ → 0.9.3 ①：board 给了尺寸但签不出 URL —— 卡片只【转述】服务端给的那句话 ---------- */
section("12. 0.9.2 ④/0.9.3 ①：source 有尺寸但 url 空 ⇒ 原样转述 source.urlReasonText（不再三因猜测）+ 给重试");
{
	/* 0.9.3 ①：t2 把原因做成稳定码 + 中文原话（lib/routes/outpaint.js:133-145，八个码
	   ok/empty/not-absolute/not-on-disk/ext/not-image/not-file/too-large），随 payload.source 给出
	   {url,urlReason,urlReasonText}。卡片【只转述】，不再自己猜（0.9.2 那句「URL 签不出来」是猜的，
	   真凶——按扩展名铸 URL、DSH 附件对象没有扩展名——差了一层）。
	   所以这份桩按 t2 契约补上两个字段，钉的是「原话逐字到达界面」。 */
	const nullUrlPayload = {
		workflow: "flux-outpaint",
		workflowDefaulted: true,
		source: {
			name: "pics/a.png",
			width: 1024,
			height: 768,
			url: null,
			urlReason: "not-absolute",
			urlReasonText: "原图 pics/a.png 是相对名，服务端不肯为它签 URL（要给绝对路径，或改用会话附件）",
		},
		kit: { detected: false, level: "none" },
		padRule: { min: -3000, max: 3000 },
		limits: { marginAbs: 3000, maxSingleSideCrop: 4096 },
		notes: [],
		padColor: "#7f7f7f",
	};
	const nulled = await renderBoardCard({
		args: { image: "pics/a.png", workflow: "", preview: true },
		response: { ok: true, status: 200, json: async () => nullUrlPayload },
	});
	eq(nulled.instance.harness.errors.length, 0, "④ 这一路没有错误落进边界");
	const issueNodes = withAttr(nulled.second, "data-outpaint-src-issue");
	eq(issueNodes.length, 1, "0.9.2 ④) 多出一行「原图取不进来」的原因说明（0.9.1 这里只有画布上一个「原图」占位，用户完全不知道为什么没图）");
	ok(textOf(issueNodes[0]).includes(nullUrlPayload.source.urlReasonText), `0.9.3 ①) 状态行【逐字】转述服务端那句原话（实得「${textOf(issueNodes[0])}」）`);
	ok(textOf(issueNodes[0]).includes("pics/a.png"), "0.9.2 ④/0.9.3 ①) 原因里带着原图名 ⇒ 用户知道要换成绝对路径的是哪一个（真机④「尺寸正常但 source.url=null」的现场）");
	eq(withAttr(nulled.second, "data-outpaint-source-reason-code").map((node) => node.props["data-outpaint-source-reason-code"]).join(","), "not-absolute", "0.9.3 ①) 占位框上那枚小徽把【稳定原因码】也写在 DOM 上（界面文案之外还能对齐服务端码表）");
	ok(!textOf(nulled.second).includes("URL 签不出来"), "0.9.3 ①) 0.9.2 那三因猜测的措辞【整句消失】（卡片不再替服务端猜原因）");
	ok(withAttr(nulled.second, "data-outpaint-retry").length >= 1, "0.9.2 ④) 这一态给「重试」按钮（0.9.1 只在 board 整体报错时给，这一态连重试都没有）");
	const issueBoxImg = nodes(withAttr(nulled.second, "data-outpaint-source-box")[0] ?? nulled.second).filter((node) => node.tag === "img");
	eq(issueBoxImg.length, 0, "0.9.2 ④ 对照：URL 签不出来时不挂 <img>（不装成加载成功），失败态由上面那行 + 占位说清楚");
	ok(textOf(withAttr(nulled.second, "data-outpaint-source-box")[0] ?? nulled.second).includes("原图"), "画布上那块占位的字面还是「原图」（F-05 那枚文本节点口径不变）");
}

/* ---------- §13 0.9.2 ⑥：六枚边/角手柄都真在框上、命中区不零尺寸、光标与标签跟着边 ---- */
section("13. 0.9.2 ⑥：左/上/左上角与右/下/右下角一样可拖（DOM 上六枚都要有确定的命中区、方向光标与中文标签）");
{
	/* 本段自带 helper（§7 / §11 的都是块内的，够不到这里）。口径与它们一致。 */
	const styleOf = (tree, attr) => {
		const node = withAttr(tree, attr)[0];
		return node && node.props && node.props.style ? node.props.style : {};
	};
	const numPx = (value) => Number(String(value).replace("px", "").trim());
	const handles = await renderFullCard(REGION_SRC);
	const tree = handles.second;
	const byEdge = new Map();
	for (const node of withAttr(tree, "data-outpaint-frame-edge")) byEdge.set(String(node.props["data-outpaint-frame-edge"]), node);
	const frameStyle = styleOf(tree, "data-outpaint-frame");
	const frameW = numPx(frameStyle.width);
	const frameH = numPx(frameStyle.height);
	ok(frameW > 0 && frameH > 0, `⑥ 前置：尺寸框有实测尺寸（${frameStyle.width} × ${frameStyle.height}），下面的落位钉才是有根据的`);
	const hit = numPx(byEdge.get("corner").props.style.width);
	ok(hit > 0 && hit <= 24, `⑥ 前置：角手柄的命中区是 ${hit}px（太细拖不到，太粗会盖住两条边）`);
	for (const edge of ["left", "top", "right", "bottom", "corner", "cornerTL"]) {
		const node = byEdge.get(edge);
		ok(Boolean(node), `0.9.2 ⑥) 尺寸框上渲染出 ${edge} 这一枚手柄（0.9.1 只有 right/bottom/corner 三枚 ⇒ 左、上根本拖不动）`);
		const style = node.props.style ?? {};
		const w = numPx(style.width);
		const h = numPx(style.height);
		ok(w > 0 && h > 0, `0.9.2 ⑥) ${edge} 的命中区不是零尺寸（${style.width} × ${style.height}；零尺寸等于挂上了但拖不到）`);
		ok(typeof node.props["aria-label"] === "string" && node.props["aria-label"] !== "", `0.9.2 ⑥) ${edge} 有 aria-label（读屏与键盘用户也要知道这一枚改的是哪条边）`);
		ok(String(style.cursor).endsWith("-resize"), `0.9.2 ⑥) ${edge} 的cursor 是方向性 resize（实得「${style.cursor}」），不是 0.9.1 那种统一 move`);
	}
	/* 落位：左/上/左上角贴在框的两端零点，右/下贴在对侧末端 —— 各边互不重合（重合会互相偷走拖动）。 */
	eq(numPx(byEdge.get("left").props.style.left), 0, "0.9.2 ⑥) 左侧手柄贴在框的左端（left:0）");
	ok(numPx(byEdge.get("left").props.style.height) >= frameH - hit, `0.9.2 ⑥) 左侧手柄铺满这一条边（高 ${byEdge.get("left").props.style.height}），中段也能拖，不只是角上一小块`);
	eq(numPx(byEdge.get("top").props.style.top), 0, "0.9.2 ⑥) 上侧手柄贴在框的上端（top:0）");
	ok(numPx(byEdge.get("top").props.style.width) >= frameW - hit * 2, `0.9.2 ⑥) 上侧手柄铺满这一条边（宽 ${byEdge.get("top").props.style.width}）`);
	eq(numPx(byEdge.get("right").props.style.left), frameW - hit, `0.9.2 ⑥) 右侧手柄贴在框的右端（left = 框宽 ${frameW} − 命中 ${hit}）`);
	eq(numPx(byEdge.get("bottom").props.style.top), frameH - hit, `0.9.2 ⑥) 下侧手柄贴在框的下端（top = 框高 ${frameH} − 命中 ${hit}）`);
	eq(numPx(byEdge.get("cornerTL").props.style.left), 0, "0.9.2 ⑥) 左上角手柄贴在左端（left:0）");
	eq(numPx(byEdge.get("cornerTL").props.style.top), 0, "0.9.2 ⑥) 左上角手柄贴在上端（top:0）—— 这一枚 0.9.1 完全没有");
	eq(numPx(byEdge.get("corner").props.style.left), frameW - hit, "0.9.2 ⑥) 右下角手柄仍在右端（0.9.1 的落位没被顺手挪走）");
	eq(numPx(byEdge.get("corner").props.style.top), frameH - hit, "0.9.2 ⑥) 右下角手柄仍在下端");
	/* 六枚互不「同形同位」：位置加尺寸的四元组必须各不相同。角与它相邻的两条边共享同一个锚点是故意的
	   （0.9.1 右下角就这么干），所以这里比的是完整命中块，而不是锚点；共享锚点时谁压在上方由 DOM 顺序决定，
	   下面单独钉「角必须在两条邻边之后」。 */
	const blocks = new Set(["left", "top", "right", "bottom", "corner", "cornerTL"].map((edge) => {
		const s = byEdge.get(edge).props.style;
		return `${numPx(s.left)},${numPx(s.top)},${numPx(s.width)},${numPx(s.height)}`;
	}));
	eq(blocks.size, 6, `0.9.2 ⑥) 六枚手柄的命中块两两不同（实得 ${blocks.size} 种；完全重叠的两枚会互相偷走拖动，看起来就像某一拖没反应）`);
	const order = withAttr(tree, "data-outpaint-frame-edge").map((node) => String(node.props["data-outpaint-frame-edge"]));
	const at = (edge) => order.indexOf(edge);
	ok(at("corner") > at("right") && at("corner") > at("bottom"), "0.9.2 ⑥) 右下角画在右、下两条边之后 ⇒ 共享的那一小块归角（与 0.9.1 同一处理）");
	ok(at("cornerTL") > at("left") && at("cornerTL") > at("top"), "0.9.2 ⑥) 左上角同理画在左、上两条边之后 ⇒ 拖左上角不会误改左边距或上边距");
	/* 光标与边的方向一致：横边 ew、竖边 ns、两个角各按自己那条对角线。 */
	for (const edge of ["left", "right"]) eq(byEdge.get(edge).props.style.cursor, "ew-resize", `0.9.2 ⑥) ${edge} 是竖向的一条边 ⇒ 光标 ew-resize`);
	for (const edge of ["top", "bottom"]) eq(byEdge.get(edge).props.style.cursor, "ns-resize", `0.9.2 ⑥) ${edge} 是横向的一条边 ⇒ 光标 ns-resize`);
	eq(byEdge.get("corner").props.style.cursor, "nwse-resize", "0.9.2 ⑥) 右下角沿 nw→se 那条对角线");
	eq(byEdge.get("cornerTL").props.style.cursor, "nesw-resize", "0.9.2 ⑥) 左上角沿 ne→sw 那条对角线（与右下角相反的一条，不是复制过来的 nwse）");
	/* 中文标签点名每一条边：用户不看光标也知道这一枚拖的是左边距还是右边距（0.9.1 三枚共用的那句不够用）。 */
	const labelWord = { left: "左", top: "上", right: "右", bottom: "下", cornerTL: "左上角", corner: "右下角" };
	for (const [edge, word] of Object.entries(labelWord)) {
		const label = `${byEdge.get(edge).props["aria-label"] ?? ""}|${byEdge.get(edge).props.title ?? ""}`;
		ok(label.includes(word), `0.9.2 ⑥) ${edge} 的标签里点得出「${word}」（实得「${label}」）`);
	}
	eq(handles.instance.postCalls.length, 0, "0.9.2 ⑥) 只是渲染一遍就把六枚都挂上了，没有任何一次提交");
	eq(handles.instance.harness.errors.length, 0, "0.9.2 ⑥) 这一路没有错误落进边界");
}

/* ---------- §14 0.9.6 t27（需求① 的出路）：缺链的预览表上那颗「增链为扩图」 ----------------
   这条测试要回答的是 t27 的原始抱怨：0.9.5 及以前，一条没有外补链的 kind=outpaint 条目打开预览表，
   界面只说「外补链：未命中 …（请换一条带外补画板的工作流）」—— 用户既换不了（条目已经存下了）、也没有别的地方能补链。
   现在同一张卡上就地给一颗按钮，点了发 POST /comfyui/workflows/outpaint-chain {name, action:"add"}。
   这里全部是【行为】断言：真求值那段切片、真点 onClick、真看 postCalls 里那一发的体和重渲出来的回执。 */
section("14. 0.9.6 t27：kit.detected=false 的预览表就地给「增链为扩图」；点一次一发 add；busy 防重；回执说实话；命中态不给按钮");
{
	/* 现场：一条「待在扩图分类里但没有外补画板」的旧条目（board 读到 kit.detected=false）。
	   这份 payload 与 §3b 那份的区别只有 workflow 名字与 notes：这里故意不带 notes，
	   免得回执文案与 board notes 混在一句话里难以分辨。 */
	const MISSING_BOARD = {
		...BOARD_PAYLOAD,
		workflow: "legacy-outpaint",
		kit: { detected: false, level: "none" },
		notes: [],
	};
	const CHAIN_ARGS = { image: "assets/in.png", workflow: "legacy-outpaint", preview: true, mode: "pixels", padsPx: { left: 128, right: 128, top: 64, bottom: 64 } };
	const chainProps = { block: blockOf(CHAIN_ARGS), sessionId: "sess-1", cwd: "" };
	const mountChainCard = async (opts) => {
		const instance = instantiate(opts.regionSrc ?? REGION_SRC, {
			fetch: () => Promise.resolve({ ok: true, status: 200, json: async () => MISSING_BOARD }),
			postResponses: opts.postResponses,
		});
		const first = instance.harness.pass(h(instance.api.ComfyOutpaintFormCardSafe, chainProps));
		await new Promise((resolve) => setTimeout(resolve, 0));
		const second = instance.harness.pass(h(instance.api.ComfyOutpaintFormCardSafe, chainProps));
		const again = () => instance.harness.pass(h(instance.api.ComfyOutpaintFormCardSafe, chainProps));
		return { instance, first, second, again };
	};

	/* ---- 14.1 缺链现场：按钮在、事实文案在、旧那句死路文案没了 ---- */
	const scene = await mountChainCard({
		postResponses: [{ ok: true, status: 200, data: { alreadyChained: false, outpaintChain: { addedAt: "2026-12-17T02:00:00.000Z", board: { kind: "goohai-board" } }, board: { kind: "goohai-board", class: "OutpaintBoard", node: "12" }, notes: ["已把 #7 的 four corners 改接到 #12 的 four corners"] } }],
	});
	const chainButtons = withAttr(scene.second, "data-outpaint-add-chain");
	eq(chainButtons.length, 1, "14.1) 缺链的预览表上【恰有一枚】「增链为扩图」（多了就是重复入口，少了就是 t27 之前那个死局）");
	eq(chainButtons[0] ? chainButtons[0].props["data-outpaint-add-chain"] : undefined, "idle", "14.1) 按钮初始是 idle 态（还没点过）");
	eq(chainButtons[0] ? chainButtons[0].props.disabled : undefined, false, "14.1) 初始不 disabled（否则用户点了没反应，等于没有入口）");
	ok(textOf(scene.second).includes("外补链：未命中"), "14.1) 「外补链：未命中」那句事实文案原样保留（acceptance 要求保留事实）");
	/* 0.9.7 ②（backlog 375-378）：缺链那句收成「当前工作流无外补蒙版节点组，点击卡片下方【增链】按钮以正常使用」，
	   按钮可见文字也跟着收成「增链」。⇒ 这条钉改成【文案点到那枚按钮 + 那枚按钮确实叫增链】两半，
	   「文案可操作，不是一句判决」这个语义一个字没松。 */
	ok(textOf(scene.second).includes("【增链】"), "14.1) 缺链文案本身点名下面那颗按钮 ⇒ 文案可操作，不是一句判决");
	ok(chainButtons.length === 1 && textOf(chainButtons[0]).includes("增链"), `14.1) 那枚按钮的可见文字就是「增链」（② 之后不再拖长）：${chainButtons.length === 1 ? textOf(chainButtons[0]) : "（没有按钮）"}`);
	ok(textOf(scene.second).includes("当前工作流无外补蒙版节点组"), "14.1) 缺链那句用的是 backlog 点名的措辞（不是我们自造的第二套话）");
	ok(!textOf(scene.second).includes("请换一条"), "14.1) 0.9.5 那句「请换一条带外补画板的工作流」不再出现（条目已经存下了，换不了 ⇒ 那句话是死路）");
	eq(withAttr(scene.second, "data-outpaint-chain-note").length, 0, "14.1) 没点之前不凭空渲一行回执");
	ok(chainButtons[0] && styleOk(chainButtons[0].props.style), "14.1) 按钮 style 合法（没有 undefined 值混进去）");
	eq(scene.instance.harness.errors.length, 0, "14.1) 这一路没有任何错误落进边界");

	/* 路由对账：客户端那条常量必须等于服务端注册的那条（读 lib/http.js:11 的 ROUTE_BASE 与
	   lib/routes/workflows.js:1004 的路径后缀，两边都在【服务端现势源码】里，测试不抄第二份）。 */
	const HTTP_MODULE = await import(pathToFileURL(join(import.meta.dirname, "..", "lib", "http.js")).href);
	const libWorkflowsSrc = readFileSync(join(import.meta.dirname, "..", "lib", "routes", "workflows.js"), "utf8");
	ok(/path:\s*`\$\{ROUTE_BASE\}\/workflows\/outpaint-chain`/.test(libWorkflowsSrc), "14.1) 服务端确实注册了 ${ROUTE_BASE}/workflows/outpaint-chain 这一条（lib/routes/workflows.js:1004）");
	eq(scene.instance.api.OUTPAINT_FORM_CHAIN_ROUTE, `${HTTP_MODULE.ROUTE_BASE}/workflows/outpaint-chain`, `14.1) 卡片打的路由与服务端同源：${scene.instance.api.OUTPAINT_FORM_CHAIN_ROUTE}`);

	/* ---- 14.2 点一次：一发、体是 {name, action:"add"}、busy 挡住连点、成功回执 + 重拉 board ---- */
	chainButtons[0].props.onClick();
	eq(scene.instance.postCalls.length, 1, "14.2) 点一次只发一发请求");
	eq(scene.instance.postCalls[0].path, scene.instance.api.OUTPAINT_FORM_CHAIN_ROUTE, "14.2) 打的就是那条增链路由（不是 run、不是 save）");
	eq(JSON.stringify(scene.instance.postCalls[0].body), JSON.stringify({ name: "legacy-outpaint", action: "add" }), `14.2) 请求体就是 {name, action:"add"}：${JSON.stringify(scene.instance.postCalls[0].body)}`);
	const busyTree = scene.again();
	const busyButtons = withAttr(busyTree, "data-outpaint-add-chain");
	eq(busyButtons.length, 1, "14.2) 请求在途时按钮还在（不是点完就整枚消失）");
	eq(busyButtons[0].props["data-outpaint-add-chain"], "busy", `14.2) 在途标成 busy（实得 ${busyButtons[0].props["data-outpaint-add-chain"]}）`);
	eq(busyButtons[0].props.disabled, true, "14.2) 在途 disabled（连点两下＝两次写盘，服务端那条路幂等但也多刷一次图）");
	ok(textOf(busyButtons[0]).includes("增链中"), `14.2) 在途时按钮上的字换成进行态：${textOf(busyButtons[0])}`);
	busyButtons[0].props.onClick();
	eq(scene.instance.postCalls.length, 1, "14.2) busy 期间再点【不发第二发】（防重入这条不只是 disabled 属性，处理器自己也得挡住）");
	await new Promise((resolve) => setTimeout(resolve, 0));
	const doneTree = scene.again();
	const noteNodes = withAttr(doneTree, "data-outpaint-chain-note");
	eq(noteNodes.length, 1, "14.2) 点完之后渲出一行回执");
	ok(textOf(doneTree).includes("已完成补链"), `14.2) 成功回执（0.9.7 ② 收敛后的那句）：${textOf(noteNodes[0])}`);
	/* 档位与服务端 notes 没有消失，只是从主句挪到这一行的 title（鼠标停上去就读得到；同一份内容也进诊断）。
	   两条钉照原语义读 title，不再读可见文本 —— 读错位置会让 ② 的收敛看起来像「把信息删了」。 */
	ok(String(noteNodes[0].props.title).includes("孤海外补画板"), "14.2) 画板档仍在回执上（服务端 board.kind 走 KIT_LEVEL_LABELS 换人话）—— 现在写在 title");
	ok(String(noteNodes[0].props.title).includes("已把 #7 的 four corners 改接到 #12 的 four corners"), "14.2) 服务端 notes 原样在回执上（改的是哪条边，用户能核对）—— 现在写在 title");
	ok(!textOf(noteNodes[0]).includes("孤海外补画板"), "14.2) 可见那一行不再念档位（② 的收敛本身，另一侧也钉住）");
	eq(scene.instance.harness.fetchCalls.length, 2, "14.2) 成功之后重拉一次 board（预览表刷新，不然用户看到的还是那张没链的表）");
	const doneButtons = withAttr(doneTree, "data-outpaint-add-chain");
	eq(doneButtons.length ? doneButtons[0].props["data-outpaint-add-chain"] : undefined, "idle", "14.2) 回执落定后按钮回到 idle（桩那份 board 仍然缺链 ⇒ 入口不消失，可以再点）");
	ok(textOf(doneTree).includes("延展") || withAttr(doneTree, "data-outpaint-mode").length === 4, "14.2) 回执没把表单本身挤掉（四档模式还在）");
	eq(scene.instance.harness.errors.length, 0, "14.2) 成功这一路没有任何错误落进边界");

	/* ---- 14.3 服务端 400：回执落「增链失败：<原因>」，不谎报成功、不刷 board ---- */
	const failReason = "这条 API 图里认不出可以换成外补画板的落点（没有任何 MASK/画板输入接着上游图像）";
	const failScene = await mountChainCard({ postResponses: [{ ok: false, status: 400, data: { problems: [failReason] } }] });
	withAttr(failScene.second, "data-outpaint-add-chain")[0].props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 0));
	const failTree = failScene.again();
	eq(withAttr(failTree, "data-outpaint-chain-note").length, 1, "14.3) 失败也渲一行回执（不是静默失败）");
	ok(textOf(failTree).includes(failReason), `14.3) 服务端那句中文原因原样到达：${textOf(withAttr(failTree, "data-outpaint-chain-note")[0])}`);
	ok(/增链失败/.test(textOf(withAttr(failTree, "data-outpaint-chain-note")[0])), "14.3) 回执开头是「增链失败」⇒ 颜色走 error（用户不会以为已经补上了）");
	ok(!textOf(withAttr(failTree, "data-outpaint-chain-note")[0]).includes("已完成补链"), "14.3) 失败回执里不出现成功措辞（0.9.7 ② 换了措辞，这条护栏一个字没松）");
	eq(failScene.instance.harness.fetchCalls.length, 1, "14.3) 失败不重拉 board（没改成就装作改过 ⇒ 刷新只会误导）");
	eq(failScene.instance.postCalls.length, 1, "14.3) 失败也只发那一发（不自动重试）");

	/* ---- 14.4 幂等分支：服务端说「本来就有」⇒ 回执不能声称改动 ---- */
	const alreadyScene = await mountChainCard({ postResponses: [{ ok: true, status: 200, data: { alreadyChained: true, outpaintChain: null, notes: ["这条图自带外补画板，插件没有改动"] } }] });
	withAttr(alreadyScene.second, "data-outpaint-add-chain")[0].props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 0));
	const alreadyTree = alreadyScene.again();
	const alreadyNote = textOf(withAttr(alreadyTree, "data-outpaint-chain-note")[0] ?? null);
	ok(alreadyNote.includes("本来就有"), `14.4) 幂等分支说清「本来就有」：${alreadyNote}`);
	ok(!alreadyNote.includes("已完成补链"), "14.4) 本来就有的那条【不】说「已完成补链」（服务端一个字节都没改 ⇒ 客户端不能冒领）");
	eq(alreadyScene.instance.postCalls.length, 1, "14.4) 幂等也只发一发");

	/* ---- 14.5 命中态（已增链 / 作者自带链条）：不给按钮，也不凭空渲回执（需求④） ---- */
	const detectedScene = await renderFullCard(REGION_SRC); // BOARD_PAYLOAD：kit.detected=true
	eq(withAttr(detectedScene.second, "data-outpaint-kit")[0].props["data-outpaint-kit"], "detected", "14.5) 这条卡的 board 是命中态");
	eq(withAttr(detectedScene.second, "data-outpaint-add-chain").length, 0, "14.5) 命中态【不给】增链按钮（已增链/自带链的条目不误导）");
	eq(withAttr(detectedScene.second, "data-outpaint-chain-note").length, 0, "14.5) 命中态也不渲回执行");
	eq(detectedScene.instance.postCalls.length, 0, "14.5) 只是打开表单就把链写盘：一次请求都没有（acceptance：不自动打开表单即写盘）");
	eq(detectedScene.instance.harness.errors.length, 0, "14.5) 命中态这一路没有任何错误落进边界");
}

console.log(`\n${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
