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

/* 把一个源码切片求值成一个模块实例（每个用例一份，互不串味）。 */
const instantiate = (regionSrc, opts = {}) => {
	const harness = makeHarness(opts);
	const factory = new Function(
		"React",
		"h",
		"window",
		"assetMediaBrokenOf",
		"jsonPostStatus",
		"OUTPAINT_FORM_TOOL_NAME",
		`${BASE_SRC}\n${regionSrc}\nreturn { ComfyOutpaintFormCard, ComfyOutpaintFormCardSafe, ComfyOutpaintFormBoundary, ComfyOutpaintFormNode, OUTPAINT_FORM_BOARD_ROUTE, OUTPAINT_FORM_RUN_ROUTE, outpaintFormToolArgs, outpaintPreviewFlagOf, outpaintPreviewOf, getNoteStyle: () => OUTPAINT_FORM_NOTE_STYLE };`,
	);
	const api = factory(
		harness.ReactStub,
		h,
		harness.windowStub,
		ASSET_MEDIA_BROKEN_OF,
		async (path, body) => {
			return { status: 200, ok: true, payload: {} };
		},
		TOOL_NAME,
	);
	return { api, harness };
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
	ok(nodes(second).some((node) => node.tag === "img" && node.props.src === BOARD_PAYLOAD.source.url), "board 带回 source.url ⇒ 预览里挂的是那个签名 URL 的真 <img>");
	const kit = withAttr(second, "data-outpaint-kit");
	eq(kit.length, 1, "外补链那一行在（board.kit 回填之后）");
	eq(kit[0] ? kit[0].props["data-outpaint-kit"] : undefined, "detected", "kit.detected=true ⇒ 标成 detected");
	ok(styleOk(kit[0] ? kit[0].props.style : null), "kit 那行的 style spread 也不含 undefined（OUTPAINT_FORM_KIT_STYLE 是真常量）");
	ok(textOf(second).includes("孤海外补画板"), "kit.level 的中文标签查表查出来了（OUTPAINT_FORM_KIT_LEVEL_LABELS）");
	eq(withAttr(second, "data-outpaint-board-notes").length, 1, "board.notes 那一行在");
	ok(textOf(second).includes("缺省挑中的条目：flux-outpaint"), "notes 文案原样显示（服务端那句真话不被吞）");
	eq(withAttr(second, "data-outpaint-retry").length, 0, "board 成功 ⇒ 不给「重试」按钮");
	eq(withAttr(second, "data-outpaint-src-broken").length, 0, "srcBroken 判定走的是真 assetMediaBrokenOf ⇒ 这一路不该标记原图读不进");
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
	   board.notes 必须原样、按「；」拼给用户（用户什么都没填时，那张表要诚实，不装作给了建议参数）。 */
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
		args: { image: "assets/in.png", workflow: "" }, // 模型只给了原图：preview / mode / 四边一概没给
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
	ok(textOf(second).includes(`${notes[0]}；${notes[1]}`), "多条 notes 按「；」拼（join 是 :10752 那句，钉住它别变成丢条目）");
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
	/* 定义未用不是缺陷（t3 队长裁定保留），但点名，免得下一个人当漏网之鱼去猜。 */
	const unused = names.filter((name) => defined(name) && occurrences(name) === 1);
	ok(unused.every((name) => name === "OUTPAINT_FORM_PAD_LAYER_STYLE" || name === "OUTPAINT_FORM_PREVIEW_ROW_STYLE"), `定义未用的只有那两个历史遗留（实得：${unused.join(", ") || "无"}）`);
}

console.log(`\n${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
