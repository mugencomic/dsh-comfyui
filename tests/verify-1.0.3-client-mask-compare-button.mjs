#!/usr/bin/env node
/* tests/verify-1.0.3-client-mask-compare-button.mjs — 1.0.3 需求⑤：局部重绘蒙版编辑表里的「对比」按钮。
 *
 * 用户原话（1.0.3 需求⑤）：在「局部重绘蒙版编辑表」里加一个「对比」按钮，点击后把「原图」与「修改后的图」做对比。
 * recon §5 定案（docs/1.0.3-recon.md）：
 *   · 按钮在「提交修改」旁边；这张表【至少有一张修改后成果】时才出现（没成果 ⇒ 整个按钮不渲染，不是灰着）。
 *   · 桥接方式 = 客户端【直挂】对话里 compare_image_present 用的同一个共享组件 ComfyImageCompare
 *     （sendUserMessage 与「服务端合成一次 tool call」两条路都已被 recon 排除并记了理由）。
 *   · 左 = 这张表的原图（卡片底图 sourceSrc），右 = 最后一张成果（files 末项，走 assetRawSrcOf）。
 *   · 外框按两图长宽较大值（组件按真图加载后的原始尺寸补，卡片这里交 0×0）。
 * 本套只钉客户端源码与纯函数 / hook 桩行为（浏览器 DOM 跑不了），与 verify-1.0.3-client-compare-view.mjs 同手法。
 * 运行: node tests/verify-1.0.3-client-mask-compare-button.mjs → 末行 ALL PASS
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const CLIENT = readFileSync(join(REPO, "client/index.js"), "utf8");

/* ---------------- 断言小搭子（全套口径：断言名, 实得, 期望） ---------------- */
let assertions = 0;
const failures = [];
const callerLine = () => {
	const m = [...String(new Error().stack || "").matchAll(/verify-1\.0\.3-client-mask-compare-button\.mjs:(\d+)/g)][1];
	return m ? `L${m[1]}` : "L?";
};
const ok = (what, cond, extra = "") => {
	assertions += 1;
	if (cond !== true) {
		failures.push(`FAIL(${callerLine()}): ${what}${extra === "" ? "" : ` —— ${extra}`}`);
		console.error(failures[failures.length - 1]);
	}
};
const eq = (what, actual, expected) => ok(what, Object.is(actual, expected), `期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const has = (what, haystack, needle) => ok(what, typeof haystack === "string" && haystack.includes(needle), `文案缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(haystack)).slice(0, 300)}`);
const hasNot = (what, haystack, needle) => ok(what, typeof haystack === "string" && !haystack.includes(needle), `不该出现 ${JSON.stringify(needle)}`);
const section = (title) => console.log(`\n== ${title}`);
const slice = (src, startAnchor, endAnchor, what) => {
	const a = src.indexOf(startAnchor);
	const b = a > 0 ? src.indexOf(endAnchor, a + startAnchor.length) : -1;
	ok(`切片锚点在：${what}`, a > 0 && b > a, `a=${a} b=${b}`);
	return a > 0 && b > a ? src.slice(a, b) : "";
};
/* 只看代码（先剥掉注释）：注释里提到的名字不算接线。认字符串（"image/*" 这类字面量里的斜星不是注释）。 */
const codeOnly = (src) => {
	let out = "";
	let mode = "code";
	let i = 0;
	while (i < src.length) {
		const c = src[i];
		const d = src[i + 1];
		if (mode === "code") {
			if (c === "/" && d === "*") {
				mode = "block";
				i += 2;
			} else if (c === "/" && d === "/") {
				mode = "line";
				i += 2;
			} else if (c === '"' || c === "'" || c === "`") {
				mode = c;
				out += c;
				i += 1;
			} else {
				out += c;
				i += 1;
			}
		} else if (mode === "block") {
			if (c === "*" && d === "/") {
				mode = "code";
				i += 2;
			} else i += 1;
		} else if (mode === "line") {
			if (c === "\n") {
				mode = "code";
				out += c;
			}
			i += 1;
		} else {
			if (c === "\\") {
				out += c + (d === undefined ? "" : d);
				i += 2;
			} else {
				if (c === mode) mode = "code";
				out += c;
				i += 1;
			}
		}
	}
	return out;
};

/* ---------------- §1 源码钉：按钮在提交行、有成果才出现、直挂共享组件 ---------------- */
section("§1 蒙版编辑表卡片源码（按钮 / 显隐门 / 桥接）");
const CARD = slice(CLIENT, "function ComfyInpaintFormCard(", "\n\t\treturn {", "蒙版编辑表卡片");
const CARD_CODE = codeOnly(CARD);

has("卡片里有「对比」展开态，默认收起", CARD_CODE, 'const [compareOpen, setCompareOpen] = useState(false);');
const rowSubmit = CARD_CODE.indexOf('"data-inpaint-row": "submit"');
const rowPrecision = CARD_CODE.indexOf('"data-inpaint-row": "precision"');
const btnCompare = CARD_CODE.indexOf('"data-inpaint-compare": "1"');
const btnSubmit = CARD_CODE.indexOf('"data-inpaint-submit": "1"');
ok("提交行 / 精准描述行 / 两枚按钮都在卡片里", rowSubmit > 0 && rowPrecision > rowSubmit && btnSubmit > 0 && btnCompare > 0, `submit=${rowSubmit} precision=${rowPrecision} cmpBtn=${btnCompare}`);
ok("「对比」按钮落在「提交修改」所在的提交行里（提交行之后、精准描述行之前）", btnCompare > btnSubmit && btnCompare < rowPrecision, `cmpBtn=${btnCompare} submit=${btnSubmit} precision=${rowPrecision}`);
eq("「对比」排在「提交修改」之后（同一行、紧挨着）", btnCompare > btnSubmit, true);

/* 显隐门：按钮前面紧挨着的条件就是 files.length > 0（不是 disabled，是整个不渲染）。 */
const gateBefore = CARD_CODE.slice(Math.max(0, btnCompare - 220), btnCompare);
has("按钮的显隐门 = 本卡至少一张成果（files.length > 0）", gateBefore, "files.length > 0");
has("…没成果 ⇒ 渲染 null（按钮不出现，不是灰着）", CARD_CODE.slice(btnCompare, btnCompare + 1400), ": null,");
hasNot("显隐门不看 note / busy / refining（那几个都不是「有没有成果」）", gateBefore.replace(/files\.length > 0/g, ""), "note ===");
has("点一下切换展开/收起（函数式更新，连点两次回到原态）", CARD_CODE, "onClick: () => setCompareOpen((open) => open !== true)");
has("按钮文案「对比」，展开后「收起对比」", CARD_CODE, 'compareOpen === true ? "收起对比" : "对比"');
has("aria-pressed 跟着展开态走", CARD_CODE, '"aria-pressed": compareOpen === true ? "true" : "false"');
const btnBlock = CARD_CODE.slice(btnCompare, CARD_CODE.indexOf(": null,", btnCompare));
has("按钮上的 onPointerDown 自己 stopPropagation（卡片挂着画笔处理器，不误起一笔）", btnBlock, "onPointerDown: (event) => event.stopPropagation()");

/* 桥接：对比区直接挂对话里那个共享组件 ComfyImageCompare，不合成工具调用、不发消息。 */
const regionAt = CARD_CODE.indexOf('"data-inpaint-compare-region": "1"');
ok("卡片里有对比区容器（data-inpaint-compare-region）", regionAt > 0);
const regionGate = CARD_CODE.slice(Math.max(0, regionAt - 120), regionAt);
has("对比区只在展开且仍有成果时渲染", regionGate, "compareOpen === true && files.length > 0");
const regionBlock = CARD_CODE.slice(regionAt, regionAt + 900);
has("…边界：同一个错误边界 ComfyCompareBoundary", regionBlock, "h(ComfyCompareBoundary, { key: \"inpaint-compare\" }");
has("…里面是【同一个】共享组件 ComfyImageCompare（直挂，不是另一套实现）", regionBlock, "h(ComfyImageCompare, {");
has("…来源标记 inpaint-card（与对话里 tool 来源区分）", regionBlock, 'origin: "inpaint-card"');
has("左 = 这张表的原图（卡片底图 sourceSrc，带尺寸）", regionBlock, "a: { url: sourceSrc, path: image, width: size ? size.width : 0, height: size ? size.height : 0 }");
has("右 = 本卡【最后一张】成果（files 末项，走 assetRawSrcOf）", regionBlock, "b: { url: assetRawSrcOf(files[files.length - 1]), path: files[files.length - 1], width: 0, height: 0 }");
has("两边尺寸卡片不知道 ⇒ frame 交 0×0（组件按真图原始尺寸补，外框取两侧较大值）", regionBlock, "frame: { width: 0, height: 0 }");
has("容器 onPointerDown 先 stopPropagation", regionBlock, 'onPointerDown: (event) => event.stopPropagation()');
hasNot("桥接不走 sendUserMessage（recon 排除的那条路）", CARD_CODE, "sendUserMessage");
hasNot("…也不合成一次 compare_image_present 工具调用（recon 排除的另一条路）", CARD_CODE, "compare_image_present");
hasNot("…更没有自己拼的对比路由请求", CARD_CODE, "/comfyui/compare");
eq("卡片里 ComfyImageCompare 只挂这一处（没有第二套对比 UI）", (CARD_CODE.match(/h\(ComfyImageCompare, \{/g) || []).length, 1);
/* 提交成功后 files 追加 ⇒ 最后一张 = 末项；对比按钮据此出现。 */
has("提交成功后把这一发的产物追加进 files（顺序 = 产出顺序）", CARD_CODE, "setFiles(nextFiles)");

/* ---------------- §2 组件真跑：卡片给的 0×0 外框由真图尺寸补齐，取两侧较大值 ---------------- */
section("§2 ComfyImageCompare 吃卡片形状的 props（hook 桩真跑）");
const COMPARE_SRC = slice(CLIENT, "const COMPARE_NODE_KIND = ", "function ComfyInpaintFormCardSafe(props) {", "对比区块");
const RAW_LINE = (CLIENT.match(/^\t*const assetRawSrcOf = [^;]+;/m) || [""])[0];
ok("夹到 assetRawSrcOf 声明行", RAW_LINE !== "");

class ComfyBoundaryBase {
	constructor(props) {
		this.props = props;
	}
}
let currentRt = null;
const React = {
	useState: (init) => {
		const rt = currentRt;
		const i = rt.index++;
		if (!(i in rt.states)) rt.states[i] = typeof init === "function" ? init() : init;
		return [rt.states[i], (next) => {
			rt.states[i] = typeof next === "function" ? next(rt.states[i]) : next;
		}];
	},
	useRef: (init) => {
		const rt = currentRt;
		const i = rt.index++;
		if (!(i in rt.refs)) rt.refs[i] = { current: init };
		return rt.refs[i];
	},
	useEffect: (fn) => {
		currentRt.index += 1;
		currentRt.effects.push(fn);
	},
	useCallback: (fn) => fn,
};
const makeNode = () => {
	const node = { listeners: {}, rect: { left: 0, top: 0, width: 800, height: 600 } };
	node.getBoundingClientRect = () => node.rect;
	node.addEventListener = (type, fn, opts) => {
		node.listeners[type] = { fn, opts };
	};
	node.removeEventListener = (type, fn) => {
		if (node.listeners[type] && node.listeners[type].fn === fn) delete node.listeners[type];
	};
	return node;
};
const h = (tag, props, ...children) => {
	const node = { tag, props: props || {}, children: children.flat(Infinity) };
	if (props && props.ref && typeof props.ref === "object" && props.ref !== null && !props.ref.current) props.ref.current = makeNode();
	return node;
};
const imageDims = {};
class FakeImage {
	constructor() {
		this.onload = null;
		this.naturalWidth = 0;
		this.naturalHeight = 0;
		this._src = "";
	}
	set src(value) {
		this._src = value;
		const dims = imageDims[value];
		if (dims && typeof this.onload === "function") {
			this.naturalWidth = dims.width;
			this.naturalHeight = dims.height;
			this.onload();
		}
	}
	get src() {
		return this._src;
	}
}
const windowStub = { addEventListener: () => {}, removeEventListener: () => {}, Image: FakeImage };
const M = new Function("window", "React", "h", "INPAINT_FORM_BUTTON_STYLE", "INPAINT_FORM_CARD_STYLE", "ComfyBoundaryBase", `${COMPARE_SRC}\nreturn { ComfyImageCompare, ComfyCompareBoundary };`)(
	windowStub,
	React,
	h,
	{},
	{},
	ComfyBoundaryBase,
);
const assetRawSrcOf = new Function(`${RAW_LINE}\nreturn assetRawSrcOf;`)();
eq("产物路径 → raw 地址（右图走这条路，不自己拼）", assetRawSrcOf("assets/v1/sessions/s1/out/1.png"), "/comfyui/assets/raw?path=assets%2Fv1%2Fsessions%2Fs1%2Fout%2F1.png");
eq("…中文与空格也按同一规则编码", assetRawSrcOf("D:/pics/成果 2.png"), `/comfyui/assets/raw?path=${encodeURIComponent("D:/pics/成果 2.png")}`);

const mount = (props) => {
	const rt = { states: {}, refs: {}, index: 0, effects: [], cleanups: [] };
	let tree = null;
	const render = () => {
		rt.index = 0;
		rt.effects = [];
		tree = M.ComfyImageCompare(props);
		return tree;
	};
	const flush = () => {
		for (const fn of rt.effects) {
			const cleanup = fn();
			if (typeof cleanup === "function") rt.cleanups.push(cleanup);
		}
	};
	const unmount = () => {
		for (const cleanup of rt.cleanups.splice(0)) cleanup();
	};
	return { rt, render, latest: () => tree, flush, unmount };
};
{
	/* 卡片给的 props：原图 1125×2436（竖图），成果 2048×1024（横图），frame 交 0×0。 */
	imageDims["/raw/source.png"] = { width: 1125, height: 2436 };
	imageDims["/raw/last.png"] = { width: 2048, height: 1024 };
	const m = mount({ origin: "inpaint-card", a: { url: "/raw/source.png", path: "C:/pics/source.png", width: 0, height: 0 }, b: { url: "/raw/last.png", path: "assets/v1/s1/out/1.png", width: 0, height: 0 }, frame: { width: 0, height: 0 } });
	currentRt = m.rt;
	m.render();
	eq("根 data-comfyui-compare = 卡片来源", m.latest().props["data-comfyui-compare"], "inpaint-card");
	m.flush();
	m.render();
	eq("外框由两张真图补齐：取两侧【较大值】（宽 2048 > 1125，高 2436 > 1024）", m.latest().props["data-compare-frame"], "2048×2436");
	eq("…外框宽度按补齐后的值写死", m.latest().props.style.width, "2048px");
	const find = (tree, pred) => {
		if (!tree || typeof tree !== "object") return null;
		if (pred(tree)) return tree;
		for (const child of tree.children || []) {
			const hit = find(child, pred);
			if (hit) return hit;
		}
		return null;
	};
	eq("图 A 用卡片底图地址", find(m.latest(), (n) => n.props && n.props["data-compare-side"] === "a").props.src, "/raw/source.png");
	eq("图 B 用最后一张成果的地址", find(m.latest(), (n) => n.props && n.props["data-compare-side"] === "b").props.src, "/raw/last.png");
	const boxNode = m.rt.refs[0] && m.rt.refs[0].current ? m.rt.refs[0].current : null;
	const boxRefNode = Object.values(m.rt.refs).map((r) => r.current).find((n) => n && typeof n.getBoundingClientRect === "function");
	ok("框节点拿到了（wheel 监听挂在它上面）", Boolean(boxRefNode));
	if (boxRefNode) {
		eq("…滚轮监听 passive:false（对话区不被滚走）", boxRefNode.listeners.wheel ? boxRefNode.listeners.wheel.opts.passive : undefined, false);
		m.unmount();
		eq("…卸载时监听拆掉", boxRefNode.listeners.wheel, undefined);
	}
}
{
	/* 只有一边知道尺寸（成果还没加载完）⇒ 外框至少按知道的那一边。 */
	imageDims["/raw/a2.png"] = { width: 640, height: 480 };
	const m = mount({ origin: "inpaint-card", a: { url: "/raw/a2.png" }, b: { url: "/raw/b2.png" }, frame: { width: 0, height: 0 } });
	currentRt = m.rt;
	m.render();
	m.flush();
	m.render();
	eq("只有原图有尺寸 ⇒ 外框按原图", m.latest().props["data-compare-frame"], "640×480");
	m.unmount();
}
{
	/* 卡片显隐门的纯逻辑复述：files 为空 ⇒ 不渲染；有一张 ⇒ 渲染。 */
	const filesOf = (n) => Array.from({ length: n }, (_, i) => `assets/v1/s1/out/${i + 1}.png`);
	const gate = (files) => files.length > 0;
	eq("没成果 ⇒ 对比按钮不出现", gate(filesOf(0)), false);
	eq("有一张成果 ⇒ 出现", gate(filesOf(1)), true);
	eq("…右图 = 最后一张（末项）", filesOf(3)[filesOf(3).length - 1], "assets/v1/s1/out/3.png");
}

/* ---------------- 收尾 ---------------- */
console.log(`\n${failures.length === 0 ? "ALL PASS" : "FAILED"} (${assertions} assertions, ${failures.length} failures)`);
for (const line of failures) console.error(line);
process.exit(failures.length === 0 ? 0 : 1);
