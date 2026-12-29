#!/usr/bin/env node
/* tests/verify-1.0.1-tray-lightbox.mjs — dsh-comfyui v1.0.1 需求④ 补齐：资产【托盘】那份灯箱的四视图控件
 *
 * 为什么单开一个文件：1.0.1 第一版（tests/verify-1.0.1-client.mjs 的 R4 段）只把四控件挂到共享的
 * assetLightbox 上（实时产物带 / 回合尾画廊 / dock / 预览浮层共用那份 markup）。队长复核 t6 时指出：
 * 用户说的「资产托盘里点开图片的那个预览灯箱」其实是 AssetsPanel 自己那份【复制】的灯箱（它自己写了
 * 一套 dialog + 媒体三叉 + 页脚），当时并没有四控件。这个文件就守这一面，并且守住「两面的口径不一样」：
 *
 *   ① 同一份组件服务两处灯箱，但两组的 data-* 锚点互不撞：共享那侧不传前缀 ⇒ 仍是 data-asset-lightbox-*
 *      （t3 的钉与 verify-gallery-actions.mjs 因此一字不改）；托盘传 viewPrefix="data-asset-tray-lightbox"。
 *   ② 托盘这一面从 1.0.0 t24 起整面停拖（媒体不自拖，见 tests/verify-asset-drag-resize.mjs §16），所以
 *      它【不恢复】原生拖出，也不在复位按钮的说明里宣称「拖得出」；共享那侧适配态仍可拖出（0.8.0 J1）。
 *      这是 fitDragOut 这个参数的全部用途：把文案跟着口径走，不改行为。
 *   ③ 只有 image 套层；video / audio 与坏媒体占位块都不套（播放器自带控件，占位块在更前面的分支）。
 *   ④ 视图状态是组件自己持有的 ⇒ 换一张图（key 按资产路径）或关掉灯箱（整个 dialog 交 null）都重挂 ⇒
 *      自动回适配态；「复位」也是回适配态（不是 100% 原始像素）。视口量不到（0×0 / 脏 rect）不崩。
 *
 * 做法照同仓夹具的老路子：把 client/index.js 里那一族（纯函数 + 组件）切出来 new Function 求值，
 * 用桩 React（useState/useRef/useEffect 落槽位、useEffect 真跑一次去量 stage）+ 假 h（把 ref 挂成
 * 一个带 getBoundingClientRect / setPointerCapture 的假 stage）把组件真跑一遍；托盘那半份是 markup
 * 接线，走 panelSlice 的字符串/正则钉（同 verify-assets-panel-ux.mjs 与 verify-asset-drag-resize.mjs）。
 * 离线：不连 ComfyUI、不写盘、不改仓库里的 client/index.js。
 *   node tests/verify-1.0.1-tray-lightbox.mjs              # 必须 exit 0
 *   node tests/verify-1.0.1-tray-lightbox.mjs --src=<副本> # 副本缺了挂载 / 改了锚点时必须 exit 1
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
const deepEq = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const match = (value, re, what) => ok(re.test(String(value)), `${what} —— 期望匹配 ${re}`);
const nomatch = (value, re, what) => ok(!re.test(String(value)), `${what} —— 不该出现 ${re}，实得 ${JSON.stringify(String(value).slice(0, 200))}`);
const section = (title) => console.log(`\n--- ${title} ---`);
/* 剥注释的状态机（同 verify-1.0.1-client.mjs）：计数钉要的是代码里的份数，注释里提到某个锚点名/旧写法
   不算数，也不能靠「这行看起来像注释」去猜。 */
const codeOnly = (text) => {
	let out = "";
	let state = "code";
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		const next = text[i + 1];
		if (state === "code") {
			if (ch === "/" && next === "/") { state = "line"; out += "  "; i += 1; continue; }
			if (ch === "/" && next === "*") { state = "block"; out += "  "; i += 1; continue; }
			if (ch === '"' || ch === "'" || ch === "`") { state = ch; out += ch; continue; }
			out += ch;
			continue;
		}
		if (state === "line") {
			if (ch === "\n") { state = "code"; out += ch; continue; }
			out += " ";
			continue;
		}
		if (state === "block") {
			if (ch === "*" && next === "/") { state = "code"; out += "  "; i += 1; continue; }
			out += ch === "\n" ? ch : " ";
			continue;
		}
		if (ch === "\\") { out += ch + (next === undefined ? "" : next); i += 1; continue; }
		if (ch === state) { state = "code"; out += ch; continue; }
		out += ch;
	}
	return out;
};
const CODE = codeOnly(CLIENT_SRC);
const cut = (from, to, what) => {
	const i = CLIENT_SRC.indexOf(from);
	const j = CLIENT_SRC.indexOf(to, i + from.length);
	ok(i >= 0, `${what}：起始锚点在源码里找得到`);
	ok(j > i, `${what}：结束锚点在起始锚点之后`);
	return i >= 0 && j > i ? CLIENT_SRC.slice(i, j) : "";
};
const evaluate = (code, names, injections, what) => {
	try {
		const keys = Object.keys(injections);
		const factory = new Function(...keys, `${code}

return { ${names.join(", ")} };`);
		return { out: factory(...keys.map((key) => injections[key])), error: null };
	} catch (error) {
		failed += 1;
		assertions += 1;
		console.error(`FAIL: 求值${what}失败：${error && error.message}`);
		return { out: {}, error };
	}
};

/* ================= 把那一族切出来求值（纯函数 + 组件，同 verify-1.0.1-client.mjs 的切法） ================= */
const VIEW_SRC = cut("const ASSET_LIGHTBOX_VIEW_ZOOM_STEP = 1.25;", "/* 灯箱：实时产物带与回合尾画廊共用同一份 markup", "灯箱视图控制那一族（纯函数 + 组件）");
const fakeStyle = { background: "var(--x)" };
let stageRect = { width: 800, height: 600 };
const makeStageEl = () => ({
	getBoundingClientRect: () => stageRect,
	setPointerCapture(id) {
		this.captured.push(id);
	},
	releasePointerCapture(id) {
		this.released.push(id);
	},
	captured: [],
	released: [],
});
const fakeH = (type, props, ...children) => {
	const p = props || {};
	if (p.ref && typeof p.ref === "object" && p.ref.current === null) p.ref.current = makeStageEl();
	return { type, props: p, children: children.flat(Infinity) };
};
const fakeWindow = { listeners: {}, addEventListener(kind, fn) { (this.listeners[kind] = this.listeners[kind] || []).push(fn); }, removeEventListener() {} };
let activeHarness = null;
const reactStub = {
	Fragment: "Fragment",
	useState: (init) => activeHarness.useState(init),
	useRef: (init) => activeHarness.useRef(init),
	useEffect: (run) => activeHarness.useEffect(run),
};
const V = evaluate(VIEW_SRC, ["assetLightboxViewAppliesOf", "assetLightboxFrameOf", "assetLightboxViewStepOf", "assetLightboxViewPanOf", "AssetLightboxView"], { React: reactStub, h: fakeH, window: fakeWindow, buttonStyle: fakeStyle }, "灯箱视图控制那一族").out;

const makeReact = () => {
	const slots = [];
	const effects = [];
	let cursor = 0;
	let dirty = false;
	const React = {
		Fragment: "Fragment",
		useState: (init) => {
			const i = cursor++;
			if (!(i in slots)) slots[i] = typeof init === "function" ? init() : init;
			return [slots[i], (next) => {
				slots[i] = typeof next === "function" ? next(slots[i]) : next;
				dirty = true;
			}];
		},
		useRef: (init) => {
			const i = cursor++;
			if (!(i in slots)) slots[i] = { current: init };
			return slots[i];
		},
		useEffect: (run) => effects.push(run),
	};
	const render = (passes = 4) => {
		let tree = null;
		activeHarness = React;
		for (let i = 0; i < passes; i += 1) {
			cursor = 0;
			dirty = false;
			tree = V.AssetLightboxView(React.__props);
			if (effects.length) {
				const pending = effects.splice(0, effects.length);
				for (const run of pending) {
					const cleanup = run();
					if (typeof cleanup === "function") React.__cleanups.push(cleanup);
				}
				cursor = 0;
				tree = V.AssetLightboxView(React.__props);
			}
			if (!dirty) break;
		}
		return tree;
	};
	React.__slots = slots;
	React.__cleanups = [];
	React.__render = render;
	return React;
};
const IMG_VNODE = { type: "img", props: { src: "/comfyui/assets/thumb-src/a.png", alt: "a.png", draggable: false, "data-marker": "media" }, children: [] };
const walk = (node, fn) => {
	if (!node || typeof node !== "object") return;
	if (Array.isArray(node)) {
		for (const one of node) walk(one, fn);
		return;
	}
	fn(node);
	for (const child of node.children || []) walk(child, fn);
};
const findBy = (tree, key, value) => {
	const hits = [];
	walk(tree, (node) => {
		if (node.props && node.props[key] !== undefined && (value === undefined || node.props[key] === value)) hits.push(node);
	});
	return hits;
};
const textOf = (node) => (node ? (node.children || []).flat(Infinity).filter((one) => typeof one === "string").join("") : "");
const TRAY = "data-asset-tray-lightbox";
const mountTray = (item) => {
	const React = makeReact();
	// 托盘挂载照 client/index.js 那一叉传的参数：前缀 + fitDragOut=false + 一个 img 孩子
	React.__props = { item, viewPrefix: TRAY, fitDragOut: false, children: [IMG_VNODE] };
	const tree = React.__render();
	return { React, tree, stage: findBy(tree, `${TRAY}-stage`)[0], layer: findBy(tree, `${TRAY}-view-layer`)[0], readout: findBy(tree, `${TRAY}-view-readout`)[0], buttons: findBy(tree, `${TRAY}-view`) };
};
const click = (React, tree, key) => {
	const node = findBy(React.__render(), `${TRAY}-view`, key)[0];
	node.props.onClick();
	return React.__render();
};
const TRAY_ITEM = { path: "C:/ComfyUI/output/dsh-comfyui/a.png", name: "a.png", kind: "image" };

/* ================= A. 托盘这一面：四控件真跑一遍 ================= */
section("A1 托盘参数下的挂载形状：stage / 视图层 / 按钮行 / 读数都在");
stageRect = { width: 800, height: 600 };
const a = mountTray(TRAY_ITEM);
eq(a.buttons.length, 3, "三枚按钮：放大 / 缩小 / 复位");
deepEq(a.buttons.map((node) => node.props[`${TRAY}-view`]), ["out", "in", "reset"], "锚点值与顺序（任务钉的 out / in / reset）");
deepEq(a.buttons.map((node) => textOf(node)), ["−", "+", "复位"], "可见文案：− / + / 复位");
for (const node of a.buttons) {
	ok(typeof node.props.title === "string" && node.props.title.length > 0, `按钮 ${node.props[`${TRAY}-view`]} 有 title`);
	ok(typeof node.props["aria-label"] === "string" && node.props["aria-label"].length > 0, `按钮 ${node.props[`${TRAY}-view`]} 有 aria-label`);
	eq(node.props.type, "button", `按钮 ${node.props[`${TRAY}-view`]} 是 type=button`);
	let stopped = false;
	node.props.onPointerDown({ stopPropagation() { stopped = true; } });
	eq(stopped, true, `按钮 ${node.props[`${TRAY}-view`]} 按下先 stopPropagation（不跟平移抢同一次指针）`);
}
eq(textOf(a.readout), "适配", "初始读数 = 适配");
eq(a.layer.props.style.transform, "none", "适配态那层不加 transform（刚打开灯箱的画面与改动前逐像素一致）");
ok(a.stage && a.stage.props.ref && a.stage.props.ref.current, "stage 挂了 ref（frame 才量得到）");
eq(findBy(a.tree, "data-marker").length, 1, "img 被包进视图层（没被丢掉、也没复制成两份）");
eq(findBy(a.tree, "data-marker")[0].props.draggable, false, "里面那枚 img 仍是显式禁拖（1.0.0 t24 的托盘口径没被我带回来）");
const rowNode = findBy(a.tree, `${TRAY}-view-row`)[0];
ok(rowNode && rowNode.props.style.justifyContent !== "flex-end", "按钮行不用 flex-end（托盘页脚靠它认，别抢）");

section("A2 放大 / 缩小 / 复位：读数与 transform 跟着走");
let tree1 = click(a.React, a.tree, "in");
eq(textOf(findBy(tree1, `${TRAY}-view-readout`)[0]), "125%", "放大一档 → 读数 125%");
eq(findBy(tree1, `${TRAY}-view-layer`)[0].props.style.transform, "translate(0px, 0px) scale(1.25)", "放大落到 transform 上");
eq(findBy(tree1, `${TRAY}-view`, "reset")[0].props.disabled, undefined, "放大后「复位」可点");
let tree2 = click(a.React, tree1, "out");
eq(textOf(findBy(tree2, `${TRAY}-view-readout`)[0]), "适配", "再按一次「缩小」回到适配（×1.25 除回 1，读数自己写回「适配」）");
eq(findBy(tree2, `${TRAY}-view-layer`)[0].props.style.transform, "none", "回到适配那层重新不加 transform");
eq(findBy(tree2, `${TRAY}-view`, "reset")[0].props.disabled, true, "按回适配后「复位」自己禁用（不停在一份 zoom:1 的等价视图上）");
findBy(tree2, `${TRAY}-stage`)[0].props.onPointerDown({ pointerId: 4, button: 0, clientX: 0, clientY: 0 });
findBy(a.React.__render(), `${TRAY}-stage`)[0].props.onPointerMove({ pointerId: 4, clientX: 500, clientY: 0 });
eq(findBy(a.React.__render(), `${TRAY}-view-layer`)[0].props.style.transform, "none", "按回适配之后同一根指针不再被平移接管（画面归位 ⇒ 平移这条也跟着归位）");
click(a.React, tree2, "in");
const tree3 = click(a.React, a.React.__render(), "reset");
eq(textOf(findBy(tree3, `${TRAY}-view-readout`)[0]), "适配", "「复位」回适配态（口径④：不是 100% 原始像素）");
eq(findBy(tree3, `${TRAY}-view-layer`)[0].props.style.transform, "none", "复位后 transform 收回，不停在 1.25");
eq(findBy(tree3, `${TRAY}-view`, "reset")[0].props.disabled, true, "适配态「复位」不可点（按它没意义）");
for (let i = 0; i < 12; i += 1) click(a.React, a.React.__render(), "in");
eq(textOf(findBy(a.React.__render(), `${TRAY}-view-readout`)[0]), "800%", "连点放大停在 8×（不越界）");
eq(findBy(a.React.__render(), `${TRAY}-view`, "in")[0].props.disabled, true, "到端点「放大」禁用");
for (let i = 0; i < 20; i += 1) click(a.React, a.React.__render(), "out");
eq(textOf(findBy(a.React.__render(), `${TRAY}-view-readout`)[0]), "20%", "连点缩小停在 0.2×");
eq(findBy(a.React.__render(), `${TRAY}-view`, "out")[0].props.disabled, true, "到端点「缩小」禁用");
eq(findBy(a.React.__render(), `${TRAY}-view`, "reset")[0].props.disabled, undefined, "缩到端点仍留着「复位」这条出路");

section("A3 指针平移：捕获、一比一、夹边界、松手不再拖");
click(a.React, a.React.__render(), "reset");
click(a.React, a.React.__render(), "in"); // 回到 1.25，平移才有意义
let stage = findBy(a.React.__render(), `${TRAY}-stage`)[0];
const pointerDown = { pointerId: 7, button: 0, clientX: 100, clientY: 100 };
stage.props.onPointerDown(pointerDown);
eq(JSON.stringify(stage.props.ref.current.captured), "[7]", "按下时对 stage 做指针捕获（指针滑出盒子也接着拖）");
stage = findBy(a.React.__render(), `${TRAY}-stage`)[0];
stage.props.onPointerMove({ pointerId: 7, clientX: 160, clientY: 130 });
eq(findBy(a.React.__render(), `${TRAY}-view-layer`)[0].props.style.transform, "translate(60px, 30px) scale(1.25)", "指针位移一比一落到 transform（800×600 的 stage）");
stage = findBy(a.React.__render(), `${TRAY}-stage`)[0];
stage.props.onPointerMove({ pointerId: 7, clientX: 4000, clientY: 0 });
eq(findBy(a.React.__render(), `${TRAY}-view-layer`)[0].props.style.transform, "translate(100px, -75px) scale(1.25)", "过界夹在 ±(内容−视口)/2（横 +100 / 纵 −75，不是无限拖）");
stage = findBy(a.React.__render(), `${TRAY}-stage`)[0];
stage.props.onPointerUp({ pointerId: 7 });
eq(JSON.stringify(stage.props.ref.current.released), "[7]", "松手释放捕获");
const idleTransform = findBy(a.React.__render(), `${TRAY}-view-layer`)[0].props.style.transform;
stage = findBy(a.React.__render(), `${TRAY}-stage`)[0];
stage.props.onPointerMove({ pointerId: 7, clientX: 999, clientY: 999 });
eq(findBy(a.React.__render(), `${TRAY}-view-layer`)[0].props.style.transform, idleTransform, "松手之后的移动不再拖着画面走");
// 适配态按下：既不该平移（共享那侧这时要留给原生拖出；托盘这侧要保持「点开就是看」的原样）
click(a.React, a.React.__render(), "reset");
stage = findBy(a.React.__render(), `${TRAY}-stage`)[0];
stage.props.onPointerDown({ pointerId: 8, button: 0, clientX: 10, clientY: 10 });
stage = findBy(a.React.__render(), `${TRAY}-stage`)[0];
stage.props.onPointerMove({ pointerId: 8, clientX: 400, clientY: 400 });
eq(findBy(a.React.__render(), `${TRAY}-view-layer`)[0].props.style.transform, "none", "适配态按下不平移（否则「看这张」跟「挪这张」永远撞车）");
eq(textOf(findBy(a.React.__render(), `${TRAY}-view-readout`)[0]), "适配", "适配态按下之后读数仍是适配（视图没被动过）");
// 非左键 / 别的指针不接管
stage = findBy(a.React.__render(), `${TRAY}-stage`)[0];
stage.props.onPointerDown({ pointerId: 9, button: 2, clientX: 0, clientY: 0 });
stage = findBy(a.React.__render(), `${TRAY}-stage`)[0];
stage.props.onPointerMove({ pointerId: 9, clientX: 300, clientY: 300 });
eq(findBy(a.React.__render(), `${TRAY}-view-layer`)[0].props.style.transform, "none", "右键按下不接管平移");

section("A4 视口量不到时不崩（0×0 / 脏 rect）");
stageRect = { width: 0, height: 0 };
const z = mountTray(TRAY_ITEM);
eq(textOf(z.readout), "适配", "量不到也照样是适配态");
const zTree1 = click(z.React, z.tree, "in");
eq(findBy(zTree1, `${TRAY}-view-readout`)[0] && textOf(findBy(zTree1, `${TRAY}-view-readout`)[0]), "125%", "量不到也能放大（缩放不依赖尺寸）");
eq(findBy(zTree1, `${TRAY}-view-layer`)[0].props.style.transform, "translate(0px, 0px) scale(1.25)", "平移在这一发里被夹成 0：transform 里没有 NaN");
const zs = findBy(zTree1, `${TRAY}-stage`)[0];
zs.props.onPointerDown({ pointerId: 3, button: 0, clientX: 0, clientY: 0 });
zs.props.onPointerMove({ pointerId: 3, clientX: 777, clientY: -777 });
eq(findBy(z.React.__render(), `${TRAY}-view-layer`)[0].props.style.transform, "translate(0px, 0px) scale(1.25)", "没有 frame 就不平移（不攒一次「以后再说」，也不写 NaN）");
stageRect = { width: Number.NaN, height: -5 };
const dirtyMount = mountTray(TRAY_ITEM);
eq(findBy(dirtyMount.tree, `${TRAY}-stage`).length, 1, "脏 rect 也不炸（挂载本身成立）");
eq(dirtyMount.layer.props.style.transform, "none", "脏 rect 收敛为 0×0 ⇒ 仍是适配态，不加 transform");
stageRect = { width: 800, height: 600 };

/* ================= B. 两套锚点互不撞 + 文案跟着各自的拖拽口径 ================= */
section("B1 同一份组件：托盘传前缀、共享不传 ⇒ 两组选择器各自独立");
const sharedReact = makeReact();
sharedReact.__props = { item: TRAY_ITEM, children: [IMG_VNODE] };
const sharedTree = sharedReact.__render();
eq(findBy(sharedTree, "data-asset-lightbox-stage").length, 1, "共享那侧（不传前缀）仍是 data-asset-lightbox-stage");
eq(findBy(sharedTree, `${TRAY}-stage`).length, 0, "共享那侧不出现托盘那组锚点");
eq(findBy(a.tree, "data-asset-lightbox-stage").length, 0, "托盘那侧不出现共享那组锚点（两条夹具因此互不误伤）");
/* 放大 / 归位时的 dragstart 判点：共享那一面靠它把原生拖出掐掉再放开（0.8.0 J1）；托盘这一面媒体本来
   就不自拖，所以这两枚在托盘上只是「同一份判点、两处共用」的护栏，真正咬人的那一面钉在
   tests/verify-1.0.1-client.mjs 的 R4-2（那边才谈拖出）。 */
click(a.React, a.React.__render(), "in");
let trayDragBlocked = false;
findBy(a.React.__render(), `${TRAY}-stage`)[0].props.onDragStart({ preventDefault() { trayDragBlocked = true; } });
eq(trayDragBlocked, true, "放大之后 stage 拦下 dragstart（判点只有一份，两处灯箱共用）");
click(a.React, a.React.__render(), "out");
let trayDragReleased = false;
findBy(a.React.__render(), `${TRAY}-stage`)[0].props.onDragStart({ preventDefault() { trayDragReleased = true; } });
eq(trayDragReleased, false, "按回适配后判点自己松开（视图归位 ⇒ 拦 dragstart 这条也跟着归位）");
deepEq(findBy(sharedTree, "data-asset-lightbox-view").map((node) => node.props["data-asset-lightbox-view"]), ["out", "in", "reset"], "共享侧三枚按钮照旧（t3 的钉一字未改）");
const trayResetTitle = findBy(a.tree, `${TRAY}-view`, "reset")[0].props.title;
const sharedResetTitle = findBy(sharedTree, "data-asset-lightbox-view", "reset")[0].props.title;
nomatch(trayResetTitle, /拖出/, "托盘那枚「复位」不宣称「拖得出」（这一面从 1.0.0 t24 起整面停拖）");
match(sharedResetTitle, /仍可直接拖出/, "共享那枚「复位」仍说明适配态可直接拖出（0.8.0 J1 的口径没被抹平）");
eq(a.stage.props.style.overflow, "hidden", "stage 自己 overflow:hidden：放大后的画面不外溢到灯箱边框外");
ok(a.stage.props.style.cursor === "default" && a.stage.props.style.touchAction === "auto", "适配态游标与触摸行为保持原样（不预先冒充「可以拖」）");

section("B2 非图片不出四控件（托盘三叉：video / audio / kind 未知）");
for (const kind of ["video", "audio", "file", "", undefined]) {
	const child = { type: kind === "video" ? "video" : "audio", props: { controls: true, "data-marker": "media" }, children: [] };
	const React = makeReact();
	React.__props = { item: { path: "/x/a.webm", name: "a.webm", kind }, viewPrefix: TRAY, fitDragOut: false, children: child };
	const out = React.__render();
	ok(out === child, `kind=${JSON.stringify(kind)}：交回的就是那枚媒体节点本身（没被套层）`);
	eq(findBy(out, `${TRAY}-stage`).length, 0, `kind=${JSON.stringify(kind)}：没有 stage`);
	eq(findBy(out, `${TRAY}-view`).length, 0, `kind=${JSON.stringify(kind)}：没有视图控制按钮（播放器控件不被挤没）`);
	ok(out.props.controls === true, `kind=${JSON.stringify(kind)}：controls 原样保留`);
}

/* ================= C. 换图 / 关闭 ⇒ 视图复位 ================= */
section("C1 视图状态挂在实例上：重挂即回适配");
const c1 = mountTray(TRAY_ITEM);
click(c1.React, c1.tree, "in");
click(c1.React, c1.React.__render(), "in");
eq(textOf(findBy(c1.React.__render(), `${TRAY}-view-readout`)[0]), "156%", "第一张放大到 1.56×");
const c2 = mountTray({ ...TRAY_ITEM, path: "C:/ComfyUI/output/dsh-comfyui/b.png", name: "b.png" });
eq(textOf(findBy(c2.tree, `${TRAY}-view-readout`)[0]), "适配", "换一张 ⇒ 新挂载从适配态开始（上一张的放大不攒过来）");
eq(findBy(c2.tree, `${TRAY}-view-layer`)[0].props.style.transform, "none", "换一张 ⇒ transform 也从无开始");
const trayMountCall = cut("? h(AssetLightboxView, { key: open.path", "fitDragOut: false }", "托盘那支挂载调用");
match(trayMountCall, /key: open\.path/, "挂载按这条资产路径挂 key ⇒ React 在换图时重挂（上面的复位因此不是巧合）");
ok(CODE.includes("const lightbox = open") && CLIENT_SRC.includes("if (event.target === event.currentTarget) setOpen(null);"), "关掉灯箱整个 dialog 交回 null ⇒ 也重挂（关闭后再开必定是适配态）");
const panelForEffect = cut("function AssetsPanel({ sessionId, sendUser })", "function ComfyTurnGallery", "AssetsPanel 那一段");
match(panelForEffect, /useEffect\(closeLightboxIfMissing, \[items, open\]\);/, "资产被删掉时自动关灯箱的那条 effect 还在（我没碰它的接线）");

section("C2 复位回适配、清理不掉（卸载时摘监听 / 断观察器）");
const c3 = mountTray(TRAY_ITEM);
ok(c3.React.__cleanups.length >= 1, "挂载跑过 effect 并留下清理函数（ResizeObserver + window resize）");
let threw = null;
try {
	for (const cleanup of c3.React.__cleanups) cleanup();
} catch (error) {
	threw = error && error.message;
}
eq(threw, null, "卸载清理不抛（卸载路径不崩）");

/* ================= D. 托盘 markup：只多一层视图壳，别的一个字不少 ================= */
section("D1 挂载点：只有图片那一叉被包");
match(CODE, /h\(AssetLightboxView, \{ key: open\.path, item: open, viewPrefix: "data-asset-tray-lightbox", fitDragOut: false \}, h\("img", \{ src: assetDisplaySrcOf\(open\), alt: open\.name, draggable: false/, "托盘灯箱图片那一叉：套壳 + img 那段原文一字未改（含禁拖声明，1.0.0 t24 口径）");
eq((panelForEffect.match(/h\(AssetLightboxView,/g) || []).length, 1, "托盘里只包一次（video / audio 两叉没有被包）");
match(panelForEffect, /h\("video", \{ src: assetRawSrcOf\(open\.path\), draggable: false, controls: true/, "video 那一叉仍是直接渲染（不被视图层缩放）");
match(panelForEffect, /h\("audio", \{ src: assetRawSrcOf\(open\.path\), draggable: false, controls: true/, "audio 那一叉仍是直接渲染");
const brokenIdx = panelForEffect.indexOf("assetMediaBrokenOf(brokenMedia, open.path)");
const fallbackIdx = panelForEffect.indexOf("assetMediaFallback(open, ASSET_MEDIA_BROKEN_NOTE)");
const mountIdx = panelForEffect.indexOf("h(AssetLightboxView,");
ok(brokenIdx >= 0 && fallbackIdx > brokenIdx && mountIdx > fallbackIdx, "坏媒体占位块判在套壳之前 ⇒ 占位块不会被视图层包进去");

section("D2 灯箱其余部分不受影响（背景关闭 / 说明行 / 徽标 / 闸门 / 页脚 / 滚动容器）");
match(panelForEffect, /role: "dialog",\s*\n?\s*"aria-modal": "true"/, "灯箱还是 role=dialog + aria-modal（键盘/读屏口径没变）");
match(panelForEffect, /if \(event\.target === event\.currentTarget\) setOpen\(null\);/, "点背景仍关闭（新增的两层 div 不是 currentTarget，不会误关也不会拦住关闭）");
match(panelForEffect, /style: \{ position: "relative", overflow: "auto", background: "var\(--dsw-alias-bg-layer-2\)", borderRadius: "8px" \}/, "外面那层滚动容器原样保留（现有滚动条口径不坏）");
match(panelForEffect, /"data-asset-oversize-note": "lightbox"/, "超限那一行仍在灯箱里");
match(panelForEffect, /thumbDisplayNoteOf\(open\) !== ""/, "「现在显示的就是会被带走的那张」那行说明仍在");
match(panelForEffect, /lightboxGate\.block\s*\n?\s*\?\s*h\("span"/, "闸门阻断理由那行仍在");
match(panelForEffect, /const lightboxGate = assetDragGateOf\(open, dragLimitsRef\.current\.value, thumbTryRef\.current\);/, "复制/缩放的闸门仍按这张判（我没把它的判点挪走）");
match(panelForEffect, /h\(AssetRevealButton, \{ item: open \}\)/, "页脚 📂 仍在");
match(panelForEffect, /h\("button", \{ type: "button", onClick: \(\) => setOpen\(null\), style: buttonStyle \}, "关闭"\)/, "页脚「关闭」仍在");
match(panelForEffect, /!open\.saved/, "「临时」徽标那一支仍在");

section("D3 全文件护栏：一套实现、两组锚点、没有第二份复制");
eq((CODE.match(/function AssetLightboxView\(/g) || []).length, 1, "AssetLightboxView 全插件只定义一次（托盘不另写一份四控件，两份口径不会漂）");
eq((CODE.match(/\[attrOf\(/g) || []).length, 5, "锚点全是现拼的 computed key：stage / view / view-layer / view-row / view-readout 五处");
eq((CODE.match(/"data-asset-tray-lightbox-/g) || []).length, 0, "没有人手拼第二组托盘锚点字面：锚点只由前缀参数现拼出来");
/* 这一枚按【行】数，不按 codeOnly 数：codeOnly 那台状态机不认正则字面量，源码里少数带引号的正则会把它
    temporarily 带偏（同仓几份夹具因此只拿它数「注释里不可能出现」的那类字样）。按行数反而说得清：
   前缀只许出现在「一次挂载传参 + 两处注释」这三行里，多一行就是有人另接了一份。 */
const prefixLines = CLIENT_SRC.split("\n").filter((line) => line.includes("data-asset-tray-lightbox"));
eq(prefixLines.length, 3, `托盘前缀在全文件里只出现三行（一次传参 + 两处说明），实得 ${prefixLines.length} 行`);
eq(prefixLines.filter((line) => line.includes('viewPrefix: "data-asset-tray-lightbox"')).length, 1, "其中只有一行是代码（那次挂载传参），其余都是注释");
eq((CODE.match(/onWheel/g) || []).length, 0, "没有为托盘加合成滚轮缩放（与 verify-0.9.10-inpaint-canvas 那条硬负控同口径）");
const rawFalse = (CLIENT_SRC.match(/draggable: false/g) || []).length;
const codeFalse = (CODE.match(/draggable: false/g) || []).length;
ok(rawFalse >= 7 && rawFalse === codeFalse, `禁拖声明计数仍是代码里那几处（实得 ${rawFalse}，注释里没有偷加）`);
eq((CLIENT_SRC.match(/draggable: true/g) || []).length, 0, "没有任何显式「可拖」声明回来（0.7.x 那种正向声明不复活）");

section("D4 共享灯箱没被这次补齐带偏");
const LB = cut("const assetLightbox = (item, close, actions) =>", "function ComfyProgress(props) {", "共享灯箱那段 markup");
eq((LB.match(/h\(AssetLightboxView, \{ item \}/g) || []).length, 1, "共享灯箱仍只包一次，且不传任何前缀参数");
nomatch(LB, /viewPrefix/, "共享挂载不传 viewPrefix ⇒ 它落在默认那组锚点上（t3 / gallery-actions 的钉继续有效）");
nomatch(LB, /fitDragOut/, "共享挂载不传 fitDragOut ⇒ 复位文案仍讲「适配态可直接拖出」");
ok(LB.length < 4000, `共享那段仍短于它自己的长度自证钉（实得 ${LB.length} < 4000）`);

console.log(`\n${failed === 0 ? "ALL PASS" : "FAILED"}: ${assertions - failed}/${assertions} assertions`);
process.exit(failed === 0 ? 0 : 1);
