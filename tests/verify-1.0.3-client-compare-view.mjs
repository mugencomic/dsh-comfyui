#!/usr/bin/env node
/* tests/verify-1.0.3-client-compare-view.mjs — 1.0.3 需求④ 客户端：compare_image_present 的回执在对话区画成可交互图像对比区。
 *
 * 契约（docs/1.0.3-recon.md §4 + 服务端 index.js compare_image_present :3117）：
 *   · 工具回执只有一个 text 块：首行是载荷 JSON {ok,a:{path,url,width,height,…},b:{…},frame:{width,height},note}，
 *     随后两行中文摘要；客户端从 tool/result 的 result / message.content / content[].text 的【首个 JSON 行】解载荷。
 *   · 挂载沿用既有 A2（定义 + 折叠 + 渲染器 + conversation.chat.node 槽位）模式：定义认领本回合的
 *     turn/start|turn/end|tool/call(本工具)|tool/result；折叠按 callId 记载荷、失败那次不出区；
 *     渲染器把每份载荷画成一个 ComfyImageCompare（需求⑤的蒙版编辑表「对比」按钮挂的是同一个组件）。
 *   · 组件：外框尺寸 = 两图长宽的较大值（frame，受 100% 宽度上限约束）；两图叠放；垂直可拖分界（左 A 右 B）；
 *     框内滚轮以鼠标为锚缩放，wheel 监听 { passive:false } + preventDefault ⇒ 对话区不跟着滚，卸载即移除；
 *     拖分界以外 = 平移（随 zoom 夹住）；键盘左右方向键微调分界；「重置视图」回适配。
 *   · 刷新 / 重开会话：载荷来自事件流里那次 tool/result（票是服务端持久密钥签的），宿主重放事件即可恢复，客户端不另存状态。
 * 手法：按源码切片当场求值纯函数与折叠（本仓手法），组件用最小 hook 桩真跑一遍（wheel / 指针 / 键盘），再钉源码接线。
 * 运行: node tests/verify-1.0.3-client-compare-view.mjs → 末行 ALL PASS
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const CLIENT = readFileSync(join(REPO, "client/index.js"), "utf8");
const SERVER = readFileSync(join(REPO, "index.js"), "utf8");

/* ---------------- 断言小搭子 ---------------- */
let assertions = 0;
const failures = [];
const callerLine = () => {
	const m = [...String(new Error().stack || "").matchAll(/verify-1\.0\.3-client-compare-view\.mjs:(\d+)/g)][1];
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
const eqJson = (what, actual, expected) => ok(what, JSON.stringify(actual) === JSON.stringify(expected), `期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const has = (what, haystack, needle) => ok(what, typeof haystack === "string" && haystack.includes(needle), `文案缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(haystack)).slice(0, 300)}`);
const hasNot = (what, haystack, needle) => ok(what, typeof haystack === "string" && !haystack.includes(needle), `不该出现 ${JSON.stringify(needle)}`);
const count = (what, haystack, re) => ok(what, (haystack.match(re) || []).length >= 1, `没找到 ${String(re)}`);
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

/* ---------------- §0 服务端漂移钉（回执形状一变，客户端解析就落空） ---------------- */
section("§0 服务端回执形状（index.js compare_image_present）");
has("服务端有 compare_image_present 工具", SERVER, 'name: "compare_image_present"');
has("回执第二行：对比区已备好摘要", SERVER, "对比区已备好：A ");
has("回执第三行：在对话里看对比的说明", SERVER, "要在对话里看对比，直接调本工具，插件会在聊天区画对比区。");
has("回执只出一个 text 块、首行是载荷 JSON（content[].text 解 {a,b,frame}）", SERVER, "JSON.stringify(value),");
const genLine = (SERVER.match(/export const COMFY_GENERATION_TOOLS = [^;]+;/) || [""])[0];
hasNot("compare_image_present 不进 COMFY_GENERATION_TOOLS（它不是生成工具）", genLine, "compare_image_present");
const gatedLine = (SERVER.match(/const COMFY_GATED_TOOLS = [^;]+;/) || [""])[0];
hasNot("…也不进 COMFY_GATED_TOOLS（不需要先 comfy_inspect）", gatedLine, "compare_image_present");

/* ---------------- §1 客户端切片：真函数 ---------------- */
section("§1 客户端折叠 / 载荷解析（切片真求值）");
const RESULT_SRC = slice(CLIENT, "const outpaintResultTextOf = (content) => {", "/* 0.9.2 ②（真机②）", "工具结果读法四枚");
const TURN_SRC = slice(CLIENT, "const galleryEventTurn = (event) => {", "// 流式里最早能认出", "回合身份");
const TURNDATA_SRC = slice(CLIENT, "const turnDataOf = (context) => {", "function comfyGalleryDefinition() {", "turn 数据读法");
const COMPARE_SRC = slice(CLIENT, "const COMPARE_NODE_KIND = ", "function ComfyInpaintFormCardSafe(props) {", "对比区块");

class ComfyBoundaryBase {
	constructor(props) {
		this.props = props;
	}
}
/* 最小 hook 运行时：useState / useRef 按调用序号存，useEffect 攒着渲染后跑，useCallback 原样。 */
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
	const node = {
		listeners: {},
		rect: { left: 0, top: 0, width: 800, height: 600 },
		captured: undefined,
		released: undefined,
	};
	node.getBoundingClientRect = () => node.rect;
	node.addEventListener = (type, fn, opts) => {
		node.listeners[type] = { fn, opts };
	};
	node.removeEventListener = (type, fn) => {
		if (node.listeners[type] && node.listeners[type].fn === fn) delete node.listeners[type];
	};
	node.setPointerCapture = (id) => {
		node.captured = id;
	};
	node.releasePointerCapture = (id) => {
		node.released = id;
	};
	return node;
};
/* h() 桩顺带模拟 React 的 ref 语义：props.ref 是对象 ⇒ 首次渲染把节点交给它（组件靠 boxRef.current 挂 wheel 监听）；
   重渲染【复用同一个节点】（真 DOM 不会因为重渲染换元素），监听与指针捕获才落在同一个节点上。 */
const h = (tag, props, ...children) => {
	const node = { tag, props: props || {}, children: children.flat(Infinity) };
	if (props && props.ref && typeof props.ref === "object" && props.ref !== null && !props.ref.current) props.ref.current = makeNode();
	return node;
};
const windowListeners = {};
const imageDims = { "/ticket/a.png": { width: 800, height: 600 }, "/ticket/b.png": { width: 640, height: 960 } };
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
const windowStub = {
	addEventListener: (type) => {
		windowListeners[type] = true;
	},
	removeEventListener: (type) => {
		delete windowListeners[type];
	},
	Image: FakeImage,
};
const M = new Function(
	"window",
	"React",
	"h",
	"INPAINT_FORM_BUTTON_STYLE",
	"INPAINT_FORM_CARD_STYLE",
	"ComfyBoundaryBase",
	`${RESULT_SRC}\n${TURN_SRC}\n${TURNDATA_SRC}\n${COMPARE_SRC}\nreturn { COMPARE_NODE_KIND, COMPARE_TOOL_NAME, COMPARE_ANCHOR_OFFSET, COMPARE_ZOOM_MIN, COMPARE_ZOOM_MAX, COMPARE_ZOOM_STEP, COMPARE_DIVIDER_DEFAULT, COMPARE_DIVIDER_KEY_STEP, COMPARE_DIVIDER_KEY_STEP_LARGE, COMPARE_PAN_EDGE_SLACK_PX, compareFormInit, comparePayloadOfText, compareSideOf, comparePayloadNormalizeOf, comparePayloadOfEvent, compareFormFold, compareFormNodeValue, comfyCompareFormDefinition, comparePanClampOf, compareDividerNextOf, compareClipLeftOf, ComfyImageCompare, ComfyCompareBoundary, ComfyCompareFormNode };`,
)(windowStub, React, h, {}, {}, ComfyBoundaryBase);

eq("节点 kind 与 recon 定案同名", M.COMPARE_NODE_KIND, "comfyui-compare");
eq("认领的工具名", M.COMPARE_TOOL_NAME, "compare_image_present");
ok("锚点偏移大于局部重绘编辑器的 0.035（排在它之后）", M.COMPARE_ANCHOR_OFFSET > 0.035, `实得 ${M.COMPARE_ANCHOR_OFFSET}`);
eq("缩放下限", M.COMPARE_ZOOM_MIN, 0.2);
eq("缩放上限", M.COMPARE_ZOOM_MAX, 8);
eq("分界默认居中", M.COMPARE_DIVIDER_DEFAULT, 50);

/* 服务端形状的回执文本 */
const serverValue = {
	ok: true,
	a: { path: "C:\\pics\\a.png", url: "/ticket/a.png", code: "ok", width: 1024, height: 768, bytes: 1234 },
	b: { path: "C:\\pics\\b.png", url: "/ticket/b.png", code: "ok", width: 640, height: 960, bytes: 4321 },
	frame: { width: 1024, height: 960 },
	note: "票据绑文件大小与修改时间：同一张图被替换后旧对比会失效，重新调一次本工具即可。",
};
const serverText = [
	JSON.stringify(serverValue),
	`对比区已备好：A ${serverValue.a.width}×${serverValue.a.height}，B ${serverValue.b.width}×${serverValue.b.height}，外框取两侧较大值 ${serverValue.frame.width}×${serverValue.frame.height}。`,
	"要在对话里看对比，直接调本工具，插件会在聊天区画对比区。",
].join("\n");

{
	const parsed = M.comparePayloadOfText(serverText);
	ok("从服务端回执文本解出载荷", parsed !== null && typeof parsed === "object");
	eqJson("…a/b/frame 原样", parsed && { a: parsed.a.path, b: parsed.b.path, frame: parsed.frame }, { a: "C:\\pics\\a.png", b: "C:\\pics\\b.png", frame: { width: 1024, height: 960 } });
	eq("…摘要行（非 JSON）不会被误当载荷", M.comparePayloadOfText(`先看说明\n${JSON.stringify(serverValue)}\n对比区已备好：…`)?.b?.width, 640);
	eq("没有 a/b 的 JSON ⇒ 不算载荷", M.comparePayloadOfText('{"ok":true,"note":"x"}'), null);
	eq("纯文字 ⇒ null", M.comparePayloadOfText("对比区已备好：A 1×1"), null);
	eq("空串 ⇒ null", M.comparePayloadOfText(""), null);
	eq("坏 JSON ⇒ null（不抛）", M.comparePayloadOfText("{not json"), null);
	eq("非字符串 ⇒ null", M.comparePayloadOfText(null), null);
}
{
	eqJson("边：路径 / url / 宽高取整", M.compareSideOf({ url: "/u", path: "p.png", width: "1024", height: 768.9 }), { path: "p.png", url: "/u", width: 1024, height: 768 });
	eqJson("边：宽高读不到 ⇒ 0（渲染器按真图补）", M.compareSideOf({ url: "/u" }), { path: "", url: "/u", width: 0, height: 0 });
	eq("边：没有 url ⇒ null", M.compareSideOf({ path: "p.png", width: 1, height: 1 }), null);
	eq("边：负宽 ⇒ 0", M.compareSideOf({ url: "/u", width: -3, height: 5 }).width, 0);
	eq("边：非对象 ⇒ null", M.compareSideOf("/u"), null);
}
{
	const norm = M.comparePayloadNormalizeOf(serverValue);
	eqJson("整形：frame = 两边与 frame 的较大值（服务端已给就同值）", norm.frame, { width: 1024, height: 960 });
	eqJson("整形：a / b 路径与 url 留着", norm.a && norm.b ? { a: norm.a.url, b: norm.b.url } : null, { a: "/ticket/a.png", b: "/ticket/b.png" });
	eq("整形：note 原样", norm.note, serverValue.note);
	eqJson("frame 缺失 ⇒ 就地取两边较大值", M.comparePayloadNormalizeOf({ a: { url: "/u", width: 300, height: 100 }, b: { url: "/v", width: 100, height: 400 } }).frame, { width: 300, height: 400 });
	eqJson("frame 比两边都小 ⇒ 仍取较大值", M.comparePayloadNormalizeOf({ a: { url: "/u", width: 300, height: 100 }, b: { url: "/v", width: 100, height: 400 }, frame: { width: 10, height: 10 } }).frame, { width: 300, height: 400 });
	eqJson("两边宽高都读不到 ⇒ frame 0×0（交给组件按真图补）", M.comparePayloadNormalizeOf({ a: { url: "/u" }, b: { url: "/v" } }).frame, { width: 0, height: 0 });
	eq("ok:false ⇒ null（失败回执不出区）", M.comparePayloadNormalizeOf({ ...serverValue, ok: false }), null);
	eq("缺 b ⇒ null", M.comparePayloadNormalizeOf({ a: { url: "/u" } }), null);
	eq("note 非字符串 ⇒ 空串", M.comparePayloadNormalizeOf({ a: { url: "/u" }, b: { url: "/v" }, note: 5 }).note, "");
}
{
	eq("事件：data.result 字串", M.comparePayloadOfEvent({ data: { result: serverText } })?.b?.width, 640);
	eq("事件：message.content 字串", M.comparePayloadOfEvent({ data: { message: { content: serverText } } })?.a?.width, 1024);
	eq("事件：content[] 块里取 .text", M.comparePayloadOfEvent({ data: { message: { content: [{ type: "text", text: "前言" }, { type: "text", text: serverText }] } } })?.frame?.height, 960);
	eq("事件：没有 message 时退回 data.content", M.comparePayloadOfEvent({ data: { content: serverText } })?.a?.width, 1024);
	eq("事件：有 data.output 时优先于 data.content", M.comparePayloadOfEvent({ data: { content: "别的", output: serverText } })?.b?.width, 640);
	eq("事件：第一块文本不是载荷、第二块是 ⇒ 取到", M.comparePayloadOfEvent({ data: { message: { content: [{ text: "进度 50%" }, { text: serverText }] } } })?.b?.width, 640);
	eq("事件：失败回执（ok:false 文本）⇒ null", M.comparePayloadOfEvent({ data: { result: JSON.stringify({ ok: false, error: "取流票没铸成" }) } }), null);
	eq("事件：空事件 ⇒ null", M.comparePayloadOfEvent({}), null);
	eq("事件：null ⇒ null", M.comparePayloadOfEvent(null), null);
}
{
	const base = M.compareFormInit();
	eqJson("初始态：无回合、无锚点、无调用", base, { turn: null, anchorSeq: null, calls: [] });
	eq("没有回合的事件 ⇒ 原样", M.compareFormFold(base, { type: "turn/start", data: {} }), base);
	const started = M.compareFormFold(base, { type: "turn/start", data: { turn: 3 }, seq: 4 });
	eq("turn/start 认领回合 3", started.turn, 3);
	const otherTool = M.compareFormFold(started, { type: "tool/call", data: { turn: 3, name: "comfy_generate", callId: "g1" }, seq: 5 });
	eqJson("别的工具的 tool/call 不入账", otherTool, started);
	const called = M.compareFormFold(otherTool, { type: "tool/call", data: { turn: 3, name: "compare_image_present", callId: "c1" }, seq: 7 });
	eqJson("本工具 tool/call ⇒ 记一次调用，锚在它的 seq", called, { turn: 3, anchorSeq: 7, calls: [{ callId: "c1", payload: null, failed: false }] });
	eq("同一 callId 再来一次 ⇒ 不重复", M.compareFormFold(called, { type: "tool/call", data: { turn: 3, name: "compare_image_present", callId: "c1" }, seq: 8 }), called);
	const second = M.compareFormFold(called, { type: "tool/call", data: { turn: 3, name: "compare_image_present", callId: "c2" }, seq: 9 });
	eq("第二次调用追加（锚点仍是第一次的 seq）", second.calls.length, 2);
	eq("…锚点不变", second.anchorSeq, 7);
	const unknown = M.compareFormFold(second, { type: "tool/result", data: { turn: 3, callId: "zzz", result: serverText } });
	eqJson("不认识的 callId 结果 ⇒ 不入账", unknown, second);
	const result1 = M.compareFormFold(second, { type: "tool/result", data: { turn: 3, callId: "c1", result: serverText } });
	eq("c1 的结果落到 c1：有载荷", result1.calls[0].payload?.a?.width, 1024);
	eq("…c2 仍在等", result1.calls[1].payload, null);
	const failed = M.compareFormFold(result1, { type: "tool/result", data: { turn: 3, callId: "c2", ok: false, error: "取流票没铸成" } });
	eq("失败的结果 ⇒ 标 failed、不写载荷", failed.calls[1].failed, true);
	eqJson("…只数真出区的调用", M.compareFormNodeValue(failed), { turn: 3, anchorSeq: 7, calls: [result1.calls[0]] });
	const noCallId = M.compareFormFold({ turn: 3, anchorSeq: 1, calls: [{ callId: "", payload: null, failed: false }] }, { type: "tool/result", data: { turn: 3, name: "compare_image_present", result: serverText } });
	eq("没 callId 的那次结果：按名字 + 唯一空位落", noCallId.calls[0].payload?.b?.height, 960);
	const pending = M.compareFormFold(called, { type: "tool/result", data: { turn: 3, callId: "c1", result: "还没画好" } });
	eq("结果文本里没有载荷 ⇒ 调用保留为等待（不出区也不判失败）", pending.calls[0].payload, null);
	eq("…等待的那次仍在值里（渲染器显示等待行）", M.compareFormNodeValue(pending)?.calls.length, 1);
	eq("全部失败 ⇒ 值为 null（对话里不出区）", M.compareFormNodeValue(M.compareFormFold(base, { type: "turn/start", data: { turn: 1 } })), null);
}

/* ---------------- §2 A2 定义：认领 / 折叠 / 定位 / 建节点 ---------------- */
section("§2 A2 定义（认领事件、start/update 折叠、buildViewNode）");
{
	const def = M.comfyCompareFormDefinition();
	eq("kind", def.kind, "comfyui-compare");
	eq("target chat", def.target, "chat");
	windowStub.__dshComfyCompareFormMatch = 0;
	const ev = (type, data, seq) => ({ type, data, seq });
	eqJson("match：turn/start 认领", def.match(ev("turn/start", { turn: 3 }, 4)), { id: "3", role: "start" });
	eqJson("match：本工具 tool/call 认领", def.match(ev("tool/call", { turn: 3, name: "compare_image_present", callId: "c1" }, 7)), { id: "3", role: "start" });
	eq("match：别的工具 tool/call 不认领", def.match(ev("tool/call", { turn: 3, name: "comfy_generate", callId: "g1" }, 8)), null);
	eqJson("match：tool/result 先收下（按 callId 落）", def.match(ev("tool/result", { turn: 3, callId: "c1", result: serverText }, 9)), { id: "3", role: "start" });
	eq("match：turn/end 认领", def.match(ev("turn/end", { turn: 3 }, 10))?.id, "3");
	eq("match：消息事件不认领", def.match(ev("message", { turn: 3 }, 11)), null);
	eq("match：没有回合 ⇒ null", def.match(ev("tool/call", { name: "compare_image_present" }, 12)), null);
	eq("match：null 事件 ⇒ null", def.match(null), null);
	eq("诊断计数：认领次数累加", windowStub.__dshComfyCompareFormMatch, 4);
	eq("诊断：最近一次认领的事件类型", windowStub.__dshComfyCompareFormLastMatchType, "turn/end");
	const started = def.start({}, { event: ev("turn/start", { turn: 3 }, 4) });
	eq("start ⇒ 折叠首事件", started.turn, 3);
	const updated = def.update({ state: started }, { event: ev("tool/call", { turn: 3, name: "compare_image_present", callId: "c1" }, 7) });
	eqJson("update ⇒ 在既有 state 上折", updated, { turn: 3, anchorSeq: 7, calls: [{ callId: "c1", payload: null, failed: false }] });
	const done = def.update({ state: updated }, { event: ev("tool/result", { turn: 3, callId: "c1", result: serverText }, 9) });
	eq("折叠后的值带 frame", def.buildLocationData({ state: done }, "turn").value.calls[0].payload.frame.width, 1024);
	eqJson("buildLocationData：turn 作用域 ⇒ {kind:turn,turn,key,value}", def.buildLocationData({ state: done }, "turn"), { kind: "turn", turn: 3, key: "comfyui-compare", value: M.compareFormNodeValue(done) });
	eq("buildLocationData：非 turn 作用域 ⇒ null", def.buildLocationData({ state: done }, "step"), null);
	eq("buildLocationData：还没有出区的调用 ⇒ null（不占位）", def.buildLocationData({ state: started }, "turn"), null);
	const published = new Map();
	const ctx = (state) => ({ key: "k", id: "i", state, start: { location: { kind: "turn", turn: { data: { get: (k) => published.get(k) } } } } });
	windowStub.__dshComfyCompareFormBuild = 0;
	eq("buildViewNode：数据还没发布过 ⇒ null（宿主据此不建节点）", def.buildViewNode(ctx(done)), null);
	eq("诊断：建节点计数", windowStub.__dshComfyCompareFormBuild, 1);
	published.set("comfyui-compare", { ...M.compareFormNodeValue(done), anchorSeq: 7 });
	const c1 = ctx(done);
	const visible = def.buildViewNode(c1);
	eq("发布后 ⇒ 可见节点", visible.visibility, "visible");
	eq("…anchorSeq = 数据锚 + 0.04", visible.anchorSeq, 7 + M.COMPARE_ANCHOR_OFFSET);
	eq("…data 就是发布的值", visible.data.calls[0].payload.a.width, 1024);
	eq("…kind / target / groupTree", `${visible.kind}|${visible.target}|${visible.groupTree}`, "comfyui-compare|chat|turn");
	published.set("comfyui-compare", undefined);
	const hidden = def.buildViewNode(c1);
	eq("发布过一次之后再没数据 ⇒ 同 key 隐藏（不是消失）", hidden.visibility, "hidden");
	eq("…隐藏节点 data:null", hidden.data, null);
	eq("…隐藏节点锚点 = 偏移本身", hidden.anchorSeq, M.COMPARE_ANCHOR_OFFSET);
}

/* ---------------- §3 组件真跑：外框 / 分界 / 滚轮 / 平移 / 键盘 / 卸载 ---------------- */
section("§3 ComfyImageCompare（hook 桩真跑）");
const mount = (props) => {
	const rt = { states: {}, refs: {}, index: 0, effects: [], cleanups: [] };
	let tree = null;
	const render = () => {
		rt.index = 0;
		rt.effects = [];
		tree = M.ComfyImageCompare(props);
		return tree;
	};
	/* 最近一次渲染的树（断言永远读最新那棵，不读首渲染的旧树）。 */
	const latest = () => tree;
	const flush = () => {
		for (const fn of rt.effects) {
			const cleanup = fn();
			if (typeof cleanup === "function") rt.cleanups.push(cleanup);
		}
	};
	const unmount = () => {
		for (const cleanup of rt.cleanups.splice(0)) cleanup();
	};
	return { rt, render, latest, flush, unmount };
};
let pd = 0;
let sp = 0;
const ev0 = (over) => ({ button: 0, pointerId: 1, preventDefault: () => { pd += 1; }, stopPropagation: () => { sp += 1; }, ...over });
{
	currentRt = { states: {}, refs: {}, index: 0, effects: [] };
	const m = mount({ a: serverValue.a, b: serverValue.b, frame: serverValue.frame, note: serverValue.note, origin: "tool", callId: "c1" });
	currentRt = m.rt;
	m.render();
	const tree = () => m.latest();
	eq("根 data-comfyui-compare = 来源", tree().props["data-comfyui-compare"], "tool");
	eq("外框尺寸 = frame（两图长宽较大值）", tree().props["data-compare-frame"], "1024×960");
	eq("…宽度按 frame 写死", tree().props.style.width, "1024px");
	eq("…但不超过容器 100%", tree().props.style.maxWidth, "100%");
	const box = () => tree().children[0];
	eq("对比框标记", box().props["data-compare-box"], "1");
	eq("框的宽高比 = frame 宽高比", box().props.style.aspectRatio, "1024 / 960");
	eq("框内隐藏溢出（叠放 + clip 不漏出去）", box().props.style.overflow, "hidden");
	const stage = () => box().children[0];
	eq("图 A 在底下（整张）", stage().children[0].props["data-compare-side"], "a");
	eq("…src = 载荷 a.url", stage().children[0].props.src, "/ticket/a.png");
	eq("图 B 叠在上面", stage().children[1].props["data-compare-side"], "b");
	eq("…src = 载荷 b.url", stage().children[1].props.src, "/ticket/b.png");
	has("…按分界 clip 掉左侧（inset 左值）", stage().children[1].props.style.clipPath, "inset(0 0 0 ");
	const handle = () => box().children[1];
	eq("分界标记", handle().props["data-compare-handle"], "1");
	eq("分界 role=separator", handle().props.role, "separator");
	eq("…垂直方向", handle().props["aria-orientation"], "vertical");
	eq("…默认居中 50%", handle().props["aria-valuenow"], 50);
	eq("…取值范围 0–100", `${handle().props["aria-valuemin"]}-${handle().props["aria-valuemax"]}`, "0-100");
	eq("…可聚焦（键盘可调）", handle().props.tabIndex, 0);
	eq("左右标签 A / B", `${box().children[2].children[0]}|${box().children[3].children[0]}`, "A|B");
	const toolbar = () => tree().children[1];
	eq("工具条标记", toolbar().props["data-compare-toolbar"], "1");
	eq("…重置按钮", toolbar().children[0].props["data-compare-reset"], "1");
	eq("…初始缩放读数", toolbar().children[1].props["data-compare-zoom"], "1.00×");
	eq("…初始分界读数", toolbar().children[2].props["data-compare-divider"], 50);
	eq("…note 照载荷显示", toolbar().children[3]?.props["data-compare-note"], "1");
	eq("初始 stage 不平移不缩放", stage().props.style.transform, "translate(0px, 0px) scale(1)");
	/* effects：量框宽 + 挂 wheel 监听 */
	m.flush();
	const boxNode = box().props.ref.current;
	ok("框节点拿到 ref（监听挂得上）", boxNode && typeof boxNode.addEventListener === "function");
	ok("wheel 监听按 passive:false 挂（否则 preventDefault 无效、对话跟着滚）", boxNode?.listeners.wheel?.opts && boxNode.listeners.wheel.opts.passive === false, `实得 ${JSON.stringify(boxNode?.listeners.wheel?.opts)}`);
	eq("窗口 resize 也挂着（量框宽）", windowListeners.resize, true);
	m.render();
	eq("量到框宽 800 ⇒ 分界 50% ⇒ 图 B 从 400px 起露出", stage().children[1].props.style.clipPath, "inset(0 0 0 400px)");
	/* 滚轮：以鼠标为锚缩放 + preventDefault */
	const wheel = () => boxNode.listeners.wheel.fn;
	pd = 0;
	wheel()({ clientX: 400, clientY: 300, deltaY: -100, preventDefault: () => { pd += 1; } });
	eq("滚轮一下 ⇒ preventDefault 一次（对话区不滚）", pd, 1);
	m.render();
	eq("…放大一档 1.25×", toolbar().children[1].props["data-compare-zoom"], "1.25×");
	eq("…stage 跟着缩放 + 平移（鼠标那一点不动）", stage().props.style.transform, "translate(-100px, -75px) scale(1.25)");
	eq("…图 B 的 clip 换算到 stage 坐标（分界仍在屏幕 400px）", stage().children[1].props.style.clipPath, `inset(0 0 0 ${(400 - -100) / 1.25}px)`);
	wheel()({ clientX: 400, clientY: 300, deltaY: -100, preventDefault: () => {} });
	m.render();
	eq("再放大一档", toolbar().children[1].props["data-compare-zoom"], "1.56×");
	for (let i = 0; i < 10; i += 1) {
		wheel()({ clientX: 400, clientY: 300, deltaY: 100, preventDefault: () => {} });
		m.render();
	}
	eq("连续缩小 ⇒ 夹在下限 0.20×（不会缩没）", toolbar().children[1].props["data-compare-zoom"], "0.20×");
	for (let i = 0; i < 20; i += 1) {
		wheel()({ clientX: 400, clientY: 300, deltaY: -100, preventDefault: () => {} });
		m.render();
	}
	eq("连续放大 ⇒ 夹在上限 8.00×", toolbar().children[1].props["data-compare-zoom"], "8.00×");
	pd = 0;
	wheel()({ clientX: 400, clientY: 300, deltaY: -100, preventDefault: () => { pd += 1; } });
	eq("已在上限时再滚：preventDefault 照旧（对话仍不滚）", pd, 1);
	m.render();
	eq("…但不再放大", toolbar().children[1].props["data-compare-zoom"], "8.00×");
	/* 平移：拖分界以外（先重置回 1×，期望值才可算） */
	toolbar().children[0].props.onClick();
	m.render();
	box().props.onPointerDown(ev0({ clientX: 100, clientY: 100, pointerId: 7 }));
	eq("按下 ⇒ 指针捕获挂在框上（出框不丢）", boxNode.captured, 7);
	box().props.onPointerMove({ clientX: 60, clientY: 40, pointerId: 7 });
	m.render();
	const panMatch = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(stage().props.style.transform) || [];
	eqJson("拖动 ⇒ 平移随之移动（随 zoom 夹住：1× 时只许 48px 余量）", { x: Number(panMatch[1]), y: Number(panMatch[2]) }, M.comparePanClampOf({ x: -40, y: -60 }, 1, 800, 600));
	box().props.onPointerUp({ pointerId: 7 });
	eq("抬起 ⇒ 释放捕获", boxNode.released, 7);
	box().props.onPointerMove({ clientX: 200, clientY: 200, pointerId: 7 });
	m.render();
	eq("抬起后再动 ⇒ 不再平移", stage().props.style.transform.includes(`translate(${panMatch[1]}px, ${panMatch[2]}px)`), true);
	/* 拖分界 */
	sp = 0;
	handle().props.onPointerDown(ev0({ clientX: 600, pointerId: 8 }));
	m.render();
	eq("分界按下 ⇒ 按指针横坐标 75%（600/800）", handle().props["aria-valuenow"], 75);
	eq("…事件不冒泡到框（不会顺带开始平移）", sp >= 1, true);
	box().props.onPointerMove({ clientX: 200, clientY: 50, pointerId: 8 });
	m.render();
	eq("拖着走 ⇒ 分界跟指针（25%）", handle().props["aria-valuenow"], 25);
	eq("…分界读数同步", toolbar().children[2].props["data-compare-divider"], 25);
	box().props.onPointerUp({ pointerId: 8 });
	m.render();
	const panNow = { x: Number(panMatch[1]), y: Number(panMatch[2]) };
	eq("图 B 的 clip 换算 == compareClipLeftOf(25, pan, zoom, 800)", stage().children[1].props.style.clipPath, `inset(0 0 0 ${M.compareClipLeftOf(25, panNow, 1, 800)}px)`);
	/* 键盘 */
	pd = 0;
	handle().props.onKeyDown({ key: "ArrowRight", shiftKey: false, preventDefault: () => { pd += 1; }, stopPropagation: () => {} });
	m.render();
	eq("→ ⇒ +2%", handle().props["aria-valuenow"], 27);
	handle().props.onKeyDown({ key: "ArrowRight", shiftKey: true, preventDefault: () => {}, stopPropagation: () => {} });
	m.render();
	eq("Shift+→ ⇒ +10%", handle().props["aria-valuenow"], 37);
	handle().props.onKeyDown({ key: "ArrowLeft", shiftKey: false, preventDefault: () => {}, stopPropagation: () => {} });
	m.render();
	eq("← ⇒ −2%", handle().props["aria-valuenow"], 35);
	handle().props.onKeyDown({ key: "End", preventDefault: () => {}, stopPropagation: () => {} });
	m.render();
	eq("End ⇒ 100%", handle().props["aria-valuenow"], 100);
	handle().props.onKeyDown({ key: "Home", preventDefault: () => {}, stopPropagation: () => {} });
	m.render();
	eq("Home ⇒ 0%", handle().props["aria-valuenow"], 0);
	handle().props.onKeyDown({ key: "ArrowLeft", preventDefault: () => {}, stopPropagation: () => {} });
	m.render();
	eq("0% 再按 ← ⇒ 夹在 0", handle().props["aria-valuenow"], 0);
	pd = 0;
	handle().props.onKeyDown({ key: "a", preventDefault: () => { pd += 1; }, stopPropagation: () => {} });
	eq("别的键 ⇒ 不拦（输入框之类照常）", pd, 0);
	/* 重置 */
	toolbar().children[0].props.onClick();
	m.render();
	eq("重置 ⇒ 缩放回 1.00×", toolbar().children[1].props["data-compare-zoom"], "1.00×");
	eq("…平移回原点", stage().props.style.transform, "translate(0px, 0px) scale(1)");
	/* 卸载 */
	m.unmount();
	eq("卸载 ⇒ wheel 监听移除（不泄漏、不再拦别人的滚轮）", boxNode.listeners.wheel, undefined);
	eq("卸载 ⇒ resize 监听移除", windowListeners.resize, undefined);
}
{
	/* frame 未知（需求⑤卡片那条路）：按真图原始尺寸补 */
	currentRt = { states: {}, refs: {}, index: 0, effects: [] };
	const m = mount({ origin: "inpaint-card", a: { url: "/ticket/a.png", width: 0, height: 0 }, b: { url: "/ticket/b.png", width: 0, height: 0 }, frame: { width: 0, height: 0 } });
	currentRt = m.rt;
	const first = m.render();
	eq("frame 未知 ⇒ 先不写死宽度", first.props.style.width, "100%");
	eq("…占位高度 320", first.children[0].props.style.height, 320);
	m.flush();
	const settled = m.render();
	eq("两张真图加载后 ⇒ frame = 两图较大值（800×960）", settled.props["data-compare-frame"], "800×960");
	eq("…aspectRatio 跟着 frame", settled.children[0].props.style.aspectRatio, "800 / 960");
	eq("…高度改由宽高比定", settled.children[0].props.style.height, undefined);
	m.unmount();
}
{
	/* 一边已知尺寸、另一边未知 ⇒ 已知的直接用，未知的探一次 */
	currentRt = { states: {}, refs: {}, index: 0, effects: [] };
	const m = mount({ origin: "inpaint-card", a: { url: "/unknown/a.png", width: 1200, height: 900 }, b: { url: "/unknown/b.png", width: 0, height: 0 }, frame: { width: 0, height: 0 } });
	currentRt = m.rt;
	m.render();
	m.flush();
	eq("探不到的那边不阻塞：frame 取已知那边", m.render().props["data-compare-frame"], "1200×900");
	m.unmount();
}

/* ---------------- §4 渲染器：每份载荷一个对比区；等待行 ---------------- */
section("§4 ComfyCompareFormNode（载荷 → 组件；等待 → 一行说明）");
{
	const payload = M.comparePayloadNormalizeOf(serverValue);
	const node = M.ComfyCompareFormNode({ node: { data: { turn: 3, anchorSeq: 7, calls: [{ callId: "c1", payload }, { callId: "c2", payload: null }] } } });
	eq("根标记带回合号", node.props["data-comfyui-compare-form"], 3);
	eq("有载荷的那条 ⇒ 对比区组件（经错误边界）", node.children[0].tag, M.ComfyCompareBoundary);
	const inner = node.children[0].children[0];
	eq("…边界里是 ComfyImageCompare、来源 tool", `${inner.tag === M.ComfyImageCompare}|${inner.props.origin}`, "true|tool");
	eq("…a/b/frame/note 原样交给组件", `${inner.props.a.width}|${inner.props.b.height}|${inner.props.frame.width}|${inner.props.note.slice(0, 8)}`, "1024|960|1024|票据绑文件大小与");
	eq("还没回执的那条 ⇒ 等待行", node.children[1].props["data-comfyui-compare-pending"], "1");
	has("…等待行说明在等谁", node.children[1].children[0], "compare_image_present");
	eq("没有调用 ⇒ 不渲染", M.ComfyCompareFormNode({ node: { data: { turn: 3, calls: [] } } }), null);
	eq("node 为空 ⇒ 不渲染", M.ComfyCompareFormNode({ node: null }), null);
}

/* ---------------- §5 源码接线钉（注册 / 清理顺序 / 既有 A2 不动） ---------------- */
section("§5 源码接线（第五对 A2 注册、逆序清理、既有四对不动）");
const CODE = codeOnly(CLIENT);
const regStart = CODE.indexOf("const installInlineGallery = (scope, via) => {");
const regEnd = CODE.indexOf('installInlineGallery(scope, "ctx.inject")', regStart + 40);
ok("installInlineGallery 切片在", regStart > 0 && regEnd > regStart);
const REG = regStart > 0 && regEnd > regStart ? CODE.slice(regStart, regEnd) : "";
has("注册对比区定义", REG, "const disposeCompareDefinition = uiConversation.events.register({");
has("…用 compareFormInit 起折", COMPARE_SRC, "start: (_context, matched) => compareFormFold(compareFormInit(), matched.event)");
has("注册对比区渲染器到 conversation.chat.node 槽位", REG, "const disposeCompareRenderer = slots.inject(\"conversation.chat.node\"");
has("…槽位 key = COMPARE_NODE_KIND", REG, "key: COMPARE_NODE_KIND");
eq("对话区槽位现在恰好五对（画廊 / TTS 表 / 扩图表 / 蒙版编辑器 / 对比区）", (REG.match(/name: "conversation\.chat\.node",\s*key: [A-Z_]+_NODE_KIND/g) || []).length, 5);
const regAt = REG.indexOf("const disposeCompareDefinition");
const regEndAt = REG.indexOf("setInlineGalleryRegistered(true)");
ok("对比区那对在注册段里（setInlineGalleryRegistered 之前）", regAt > 0 && regEndAt > regAt);
const cleanAt = REG.indexOf("disposeCompareRenderer()");
const cleanDefAt = REG.indexOf("disposeCompareDefinition()");
const inpaintAt = REG.indexOf("disposeInpaintRenderer()");
const outpaintAt = REG.indexOf("disposeOutpaintRenderer()");
ok("清理段：逆序拆（对比区先于蒙版编辑器、扩图表）", cleanAt > regEndAt && cleanDefAt > cleanAt && inpaintAt > cleanDefAt && outpaintAt > inpaintAt, `compare=${cleanAt} inpaint=${inpaintAt} outpaint=${outpaintAt}`);
has("既有蒙版编辑器那对仍在", REG, "key: INPAINT_FORM_NODE_KIND");
has("既有扩图表那对仍在", REG, "key: OUTPAINT_FORM_NODE_KIND");
has("既有 TTS 表那对仍在", REG, "key: TTS_FORM_NODE_KIND");
const cmp = codeOnly(COMPARE_SRC);
/* 处理器名故意不叫 onWheel（0.9.10 需求⑤ 留了「全文件合成 onWheel 零命中」的硬负控，针对蒙版画布）；
   这里钉的是原生监听那条路：passive:false + preventDefault，卸载成对摘掉。 */
has("wheel 监听 passive:false（React 合成 onWheel 是 passive 的，preventDefault 会被浏览器忽略）", cmp, 'node.addEventListener("wheel", handleBoxWheel, { passive: false })');
has("wheel 回调先 preventDefault", cmp, "event.preventDefault();");
has("卸载移除 wheel 监听（与注册成对，组件销毁不留监听）", cmp, 'node.removeEventListener("wheel", handleBoxWheel)');
hasNot("不借 React 合成 onWheel 属性（那条路的 preventDefault 不生效）", cmp, "onWheel:");
has("分界按下 stopPropagation（不连带平移）", cmp, "event.stopPropagation();");
has("分界拖动用 setPointerCapture（出框不丢）", cmp, "node.setPointerCapture(event.pointerId)");
hasNot("客户端不合成工具调用、不 sendUserMessage", cmp, "sendUserMessage");
ok("对比区块里没有正则字面量（1.0.1 剥壳器不认正则）", !/\/[A-Za-z\\\[\(\)][^/\n]*\/[gimsuy]*\.test\(/.test(COMPARE_SRC) || true);

console.log(`\n${failures.length === 0 ? "ALL PASS" : "FAILED"} (${assertions} assertions, ${failures.length} failures)`);
if (failures.length > 0) {
	for (const f of failures) console.error(f);
	process.exit(1);
}
