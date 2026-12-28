/* verify-assets-panel-ux.mjs — 0.7.0 t10（C1b 资产托盘）行为钉：需求 7 / 8 与「已删资产」的客户端容错。
   写法与 verify-inline-gallery.mjs / verify-gallery-actions.mjs 一致：读真源码 + 切片段 + 求值真实实现
   （桩 window.fetch / 桩 document / 桩媒体元素），断言的是顺序与状态流转，不是只 grep 单词。
   离线：零网络、零落盘。A1 滚动层 / A2 删除链路（先释放句柄再 fetch、失败自动重试一次）
   / A3 显眼错误行含 HTTP 状态 / A4 已删资产降级 / A5 灯箱自动关闭 / A7 不 polyfill window.confirm。 */
import fs from "node:fs";
import path from "node:path";
import url from "node:url";

const here = path.dirname(url.fileURLToPath(import.meta.url));
const clientSrc = fs.readFileSync(path.join(here, "..", "client", "index.js"), "utf8");

let pass = 0;
const failures = [];
const ok = (a, b) => {
	/* 容忍两种参数顺序：ok(cond, msg) 与 ok(msg, cond)（本项目两套写法都有） */
	const cond = typeof a === "string" ? b : a;
	const msg = typeof a === "string" ? a : b;
	if (cond === true) pass += 1;
	else failures.push(String(msg));
};
const eq = (actual, expected, msg) => ok(Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected), `${msg}（期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}）`);
const section = (title) => console.log(`\n--- ${title} ---`);

const sliceBetween = (startNeedle, endNeedle, from = 0) => {
	const a = clientSrc.indexOf(startNeedle, from);
	if (a < 0) throw new Error(`找不到起点：${startNeedle}`);
	const b = clientSrc.indexOf(endNeedle, a);
	if (b < 0) throw new Error(`找不到终点：${endNeedle}`);
	return clientSrc.slice(a, b);
};
// 切一个 3-tab 缩进的函数体：从 needle 起，到第一个 "\n\t\t\t};" 为止（函数内部的闭合都更深）
const sliceFn = (needle) => {
	const a = clientSrc.indexOf(needle);
	if (a < 0) throw new Error(`找不到函数：${needle}`);
	const b = clientSrc.indexOf("\n\t\t\t};", a);
	if (b < 0) throw new Error(`找不到函数结尾：${needle}`);
	return clientSrc.slice(a, b + "\n\t\t\t};".length);
};
const walk = (node, fn) => {
	if (!node || typeof node !== "object") return;
	if (typeof node.type === "string") fn(node);
	for (const child of node.children || []) walk(child, fn);
};

/* A1 的真断言要靠「求值 props」而不是 includes：0.7.0 现场出现过一次
   `{ style: { display:"flex", … } }` 被写成 `{ display:"flex", … }` —— 六条样式掉到 props 第一层，
   纯文本 includes('flex: "1 1 auto"') 照样绿，可 React（h = React.createElement）只认 style，
   根节点既不是 flex 列也不做高度分配，下面那层 overflowY:auto 就永远不会出滚动条。
   所以下面这几个 helper 把元素调用的 props 字面量切出来求值，断的是对象形状。 */
const matchPair = (text, openIdx) => {
	/* 从 openIdx（一个 ( { [ 上）走到它配对的闭符；跳过引号字符串与 // 行注释。 */
	const open = text[openIdx];
	const close = { "(": ")", "{": "}", "[": "]" }[open];
	if (!close) throw new Error(`起点不是开括号（第 ${openIdx} 字符是 ${JSON.stringify(open)}）`);
	let depth = 0;
	for (let i = openIdx; i < text.length; i += 1) {
		const c = text[i];
		if (c === '"' || c === "'" || c === "`") {
			i += 1;
			while (i < text.length && text[i] !== c) {
				if (text[i] === "\\") i += 1;
				i += 1;
			}
			continue;
		}
		if (c === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") i += 1;
			continue;
		}
		if (c === "/" && text[i + 1] === "*") {
			/* 根调用里横跨的整段块注释也要跳过（注释里可能有不配对的括号）。 */
			const end = text.indexOf("*/", i + 2);
			i = end < 0 ? text.length : end + 1;
			continue;
		}
		if (c === open) depth += 1;
		else if (c === close) {
			depth -= 1;
			if (depth === 0) return i;
		}
	}
	throw new Error("括号不配对");
};
const callRangeOf = (text, callHead, from = 0) => {
	/* 定位 `xxx(`（如 `return h(`），返回整个调用表达式的 [start, endInclusive]。
	   from 是搜索起点：要从某处往前找最近的调用时，给一个窗口起点（anchor-600 之类）。 */
	const at = text.indexOf(callHead, from);
	if (at < 0) throw new Error(`找不到调用：${callHead}`);
	const open = text.indexOf("(", at + callHead.length - 1);
	return [at, matchPair(text, open)];
};
const propsLiteralOf = (text, callStart, callEnd, argNeedle) => {
	/* 取调用第一个参数之后的那个对象字面量（元素调用的 props），要求 argNeedle（如 `"div",`）在它前面。 */
	const needleAt = text.indexOf(argNeedle, callStart);
	if (needleAt < 0 || needleAt > callEnd) throw new Error(`找不到参数锚点：${argNeedle}`);
	const open = text.indexOf("{", needleAt + argNeedle.length);
	if (open < 0 || open > callEnd) throw new Error(`${argNeedle} 后面没有 props 对象`);
	return { open, close: matchPair(text, open), literal: text.slice(open, matchPair(text, open) + 1) };
};
const evalProps = (literal, params = []) => {
	const argv = params.map((p) => p.value);
	return new Function(...params.map((p) => p.name), `return (${literal});`)(...argv);
};

/* ---------------- 桩环境 ---------------- */
/* 一台假 window：fetch 录音、定时器录音（并立刻放行，测试不靠真实时间）、rAF 开关、confirm 返回值。
   日志 log 是全局顺序表：媒体元素、setXxx、fetch、timer 都往同一张表里写，顺序断言才可信。 */
const mkEnv = ({ responses = [], confirmReturn = true, raf = true } = {}) => {
	const log = [];
	const timers = [];
	const env = {
		log,
		calls: [],
		responses,
		confirmReturn,
		confirmPaths: [],
		requestAnimationFrame: raf
			? (cb) => {
					log.push("raf");
					queueMicrotask(() => cb());
					return 1;
				}
			: undefined,
		setTimeout: (cb, ms) => {
			timers.push(ms);
			log.push(`timer:${ms}`);
			queueMicrotask(() => cb());
			return timers.length;
		},
		clearTimeout: () => {},
		confirm: (text) => {
			env.confirmPaths.push(text);
			log.push("confirm");
			return confirmReturn;
		},
		fetch: async (urlInit, init) => {
			env.calls.push({ url: urlInit, init });
			log.push(`fetch#${env.calls.length}`);
			const next = env.responses[env.calls.length - 1];
			if (next instanceof Error) throw next;
			if (next === undefined) return { ok: true, status: 200, json: async () => ({}) };
			return next;
		},
	};
	env.timers = timers;
	return env;
};
const resp = (status, payload) => ({ ok: status >= 200 && status < 300, status, json: async () => payload });
const mediaEl = (src, log, opts = {}) => {
	const el = {
		attr: { src },
		getAttribute: (k) => (k in el.attr ? el.attr[k] : null),
		removeAttribute: (k) => {
			log.push("clearSrc");
			delete el.attr[k];
		},
		setAttribute: (k, v) => {
			log.push("setSrc");
			el.attr[k] = v;
		},
		pause: () => {
			if (opts.pauseThrows) throw new Error("already detached");
			log.push("pause");
		},
		load: () => {
			log.push("load");
		},
		currentSrc: () => el.attr.src ?? null,
	};
	return el;
};
const firstIndexOf = (log, ...names) => {
	for (const n of names) {
		const i = log.indexOf(n);
		if (i >= 0) return i;
	}
	return -1;
};

/* ================= 1) 托盘纯小件：整块求值真实现 ================= */
section("1. 托盘纯小件（滚动层判定 / 句柄释放 / 失败文案）");
const trayBlock = sliceBetween("/* ---- 0.4.0 asset-tray helpers", "/* ---- /asset-tray helpers ---- */");
const T = new Function(
	"window",
	"document",
	`${trayBlock}
return { findScrollParent, findScrollSelfOrParent, ASSET_DELETE_RETRY_MS, assetRawNeedleOf, assetElementSrc, assetElementHoldsPath, releaseAssetMediaHandles, restoreAssetMediaHandles, assetWaitOneFrame, assetWaitMs, assetDeleteFailureNote, assetReadReason };`,
);
const mkTray = (env, doc) => T(env, doc);
{
	const env = mkEnv();
	const A = mkTray(env, undefined);
	/* A1：panelRef 现在挂在自己的内层滚动层上 —— 先问这层自己能不能滚，别再往祖先里找 */
	const scroller = { scrollHeight: 900, clientHeight: 300, parentElement: null };
	const selfLayer = { scrollHeight: 900, clientHeight: 300, parentElement: { scrollHeight: 400, clientHeight: 100 } };
	eq(A.findScrollSelfOrParent(selfLayer), selfLayer, "自己就能滚 → 返回自己（不写错对象）");
	const notScrollable = { scrollHeight: 100, clientHeight: 100, parentElement: scroller };
	eq(A.findScrollSelfOrParent(notScrollable), scroller, "自己不能滚 → 退回找祖先（0.4.x 的行为还在）");
	eq(A.findScrollSelfOrParent({ scrollHeight: 10, clientHeight: 10, parentElement: null }), null, "哪儿都不能滚 → null（调用方退回 window.scrollY）");
	eq(A.findScrollSelfOrParent(null), null, "节点缺失也不炸");
	eq(A.ASSET_DELETE_RETRY_MS, 150, "A2：自动重试的间隔就是合同写的 150ms");
	/* 句柄比对：只看 raw?path= 那一段 —— 首帧缩略图带 #t=0.1，宿主还可能把 src 解析成绝对地址 */
	const p = "store/tmp/s1/video/一 阶.mp4";
	eq(A.assetRawNeedleOf(p), `raw?path=${encodeURIComponent(p)}`, "raw 句柄比对的锚点");
	ok(A.assetElementHoldsPath({ getAttribute: () => `/comfyui/assets/raw?path=${encodeURIComponent(p)}` }, p), "面板/灯箱的裸地址算命中");
	ok(A.assetElementHoldsPath({ getAttribute: () => `/comfyui/assets/raw?path=${encodeURIComponent(p)}#t=0.1` }, p), "画廊首帧缩略图（带 #t=0.1）也算命中（t4 交接：聊天画廊里的缩略图同样锁文件）");
	ok(A.assetElementHoldsPath({ getAttribute: () => null, src: `http://127.0.0.1:51661/comfyui/assets/raw?path=${encodeURIComponent(p)}` }, p), "宿主把 src 解析成绝对地址也认（读 .src 兜底）");
	ok(!A.assetElementHoldsPath({ getAttribute: () => `/comfyui/assets/raw?path=${encodeURIComponent("store/tmp/s1/video/other.mp4")}` }, p), "别的文件不误伤");
	ok(!A.assetElementHoldsPath({ getAttribute: () => null }, p), "没有 src 的节点不算持有");
	ok(!A.assetElementHoldsPath(null, p), "null 节点不炸");
	/* A2/A3 失败文案 */
	eq(A.assetDeleteFailureNote(503, "file-in-use"), "文件被占用，请关闭预览后重试", "t12 的 503 file-in-use 走这句（合同指定文案）");
	ok(A.assetDeleteFailureNote(500, "").includes("HTTP 500"), "A3：其余失败必须把 HTTP 状态写进文案");
	ok(A.assetDeleteFailureNote(undefined, "").includes("HTTP 0"), "状态缺失也不留空文案");
	ok(A.assetDeleteFailureNote(403, "denied").includes("403"), "别的状态码原样带出");
	ok(A.assetDeleteFailureNote(503, "disk-full") !== "文件被占用，请关闭预览后重试", "reason 不是 file-in-use 就别套占用文案");
}
{
	/* A2：释放句柄 —— 扫的是整个 document，不是面板内 */
	const log = [];
	const target = "store/tmp/s1/video/clip.mp4";
	const hit = mediaEl(`/comfyui/assets/raw?path=${encodeURIComponent(target)}#t=0.1`, log);
	const hit2 = mediaEl(`/comfyui/assets/raw?path=${encodeURIComponent(target)}`, log);
	const miss = mediaEl(`/comfyui/assets/raw?path=${encodeURIComponent("other.mp4")}`, log);
	const broken = mediaEl(`/comfyui/assets/raw?path=${encodeURIComponent(target)}`, log, { pauseThrows: true });
	const seenSelectors = [];
	const doc = {
		querySelectorAll: (sel) => {
			seenSelectors.push(sel);
			return [hit, miss, hit2, broken];
		},
	};
	const A = mkTray(mkEnv(), doc);
	const released = A.releaseAssetMediaHandles(target);
	eq(seenSelectors, ["video,audio"], "选择器就是 video,audio：整份文档都扫，不只面板（队长 m00697 加严的那条）");
	eq(released.length, 3, "命中的三个（含 pause 抛错的那个）都进还原清单");
	eq(hit.currentSrc(), null, "命中元素的 src 被清掉了");
	eq(hit2.currentSrc(), null, "第二个命中也清了");
	eq(broken.currentSrc(), null, "pause 抛错也要继续清 src（一个坏节点不能中断整批）");
	eq(miss.currentSrc(), `/comfyui/assets/raw?path=${encodeURIComponent("other.mp4")}`, "没命中的元素不动它");
	ok(log[0] === "pause" && log[1] === "clearSrc" && log[2] === "load", "每个命中元素都是 pause → 清 src → load 的顺序");
	log.length = 0;
	A.restoreAssetMediaHandles(released);
	eq(hit.currentSrc(), `/comfyui/assets/raw?path=${encodeURIComponent(target)}#t=0.1`, "删失败 → src 原样填回（文件还在，预览得能继续看）");
	eq(hit2.currentSrc(), `/comfyui/assets/raw?path=${encodeURIComponent(target)}`, "第二个也填回原地址");
	eq(log.filter((x) => x === "setSrc").length, 3, "三个都重挂");
	const A2 = mkTray(mkEnv(), undefined);
	eq(A2.releaseAssetMediaHandles(target), [], "没有 document 的环境返回空表，不抛（测试/SSR 兜底）");
	A2.restoreAssetMediaHandles(null);
	ok(true, "restore(null) 不抛");
}
{
	/* A2：等一帧的实现真的等了一帧（rAF 优先，没有 rAF 退回定时器） */
	const env = mkEnv({ raf: true });
	const A = mkTray(env, undefined);
	await A.assetWaitOneFrame();
	ok(env.log.includes("raf"), "有 rAF 就用 requestAnimationFrame");
	eq(env.timers.length, 0, "有 rAF 时不多余安排定时器");
	const env2 = mkEnv({ raf: false });
	const B = mkTray(env2, undefined);
	await B.assetWaitOneFrame();
	ok(!env2.log.includes("raf") && env2.timers.length === 1, "没有 rAF 就退回 setTimeout（等待可以是 0，顺序不能变）");
	const env3 = mkEnv();
	await mkTray(env3, undefined).assetWaitMs(150);
	eq(env3.timers, [150], "assetWaitMs 用的就是传进来的毫秒数");
}
{
	const A = mkTray(mkEnv(), undefined);
	eq(await A.assetReadReason(resp(503, { ok: false, reason: "file-in-use" })), "file-in-use", "t12 的 reason 读得出来");
	eq(await A.assetReadReason(resp(500, { ok: false, error: "EPERM" })), "", "没有 reason 就返回空串（状态码仍在文案里）");
	eq(await A.assetReadReason({ status: 502, json: async () => { throw new Error("not json"); } }), "", "错误体不是 JSON 也不炸（A3：不能有未捕获 rejection）");
}

/* ================= 2) remove：删除链路四步（真实现 + 桩） ================= */
section("2. remove 删除链路：先释放句柄 → 等一帧 → 再 fetch → 失败自动重试一次");
const removeSrc = sliceFn("const remove = async (item) => {");
ok(removeSrc.length < 4000, "remove 片段长度合理（切片没吞掉后面的函数）");
const evalRemove = () =>
	new Function(
		"window",
		"busy",
		"setBusy",
		"setActionError",
		"setOpen",
		"releaseAssetMediaHandles",
		"restoreAssetMediaHandles",
		"assetWaitOneFrame",
		"assetWaitMs",
		"ASSET_DELETE_RETRY_MS",
		"assetDeleteFailureNote",
		"assetReadReason",
		"setItems",
		"itemsRef",
		"blobCache",
		"dragShrunkKey",
		"setShrinkNote",
		"setBrokenMedia",
		"load",
		`${removeSrc}
return remove;`,
	);
const runRemove = async ({ responses = [], confirmReturn = true, busy = "", rows = [], broken = {} } = {}) => {
	const env = mkEnv({ responses, confirmReturn });
	const A = mkTray(env, undefined);
	const log = env.log;
	const state = { items: rows.slice(), broken: { ...broken }, actionError: null, open: "keep", busy: null, loads: 0, setItemsFns: [] };
	const fn = evalRemove();
	/* 0.7.1 需求⑦：remove 现在还会清预缩副本键与那一行失败提示（拖大图时用的），
	这里给同款桩：副本键后缀跟 client/index.js 的 dragShrunkKey 一致（单冒号，只进 blobCache）。 */
	const dragCache = new Map([["C:/gone", 1], ["store/tmp/s1/video/clip.mp4", 3], ["store/tmp/s1/video/clip.mp4:shrunk", 4]]);
	const shrinkNoteCalls = [];
	const releasedStub = [{ element: { setAttribute: () => log.push("setSrc") }, src: "x" }];
	const remove = fn(
		env,
		busy,
		(v) => {
			state.busy = v;
			log.push(`setBusy:${v}`);
		},
		(v) => {
			state.actionError = v;
			log.push("setActionError");
		},
		(v) => {
			state.open = v;
			log.push("setOpen");
		},
		() => {
			log.push("release");
			return releasedStub;
		},
		(r) => {
			log.push("restore");
		},
		A.assetWaitOneFrame,
		A.assetWaitMs,
		A.ASSET_DELETE_RETRY_MS,
		A.assetDeleteFailureNote,
		A.assetReadReason,
		(updater) => {
			log.push("setItems");
			state.setItemsFns.push(updater);
			state.items = updater(state.items);
		},
		{ current: rows.slice() },
		{ current: dragCache },
		(p) => `${p}:shrunk`,
		(p, note) => {
			shrinkNoteCalls.push([p, note]);
			log.push(note === "" ? "setShrinkNote:clear" : `setShrinkNote:${note}`);
		},
		(updater) => {
			state.broken = updater(state.broken);
		},
		() => {
			state.loads += 1;
			log.push("load");
		},
	);
	return { env, A, log, state, remove, dragCache, shrinkNoteCalls };
};
const ITEM = { path: "store/tmp/s1/video/clip.mp4", name: "clip.mp4", kind: "video" };

/* 2.1 成功路径：顺序断言（A2 的核心：先释放句柄/关灯箱，再 fetch） */
{
	const rows = [ITEM, { path: "store/tmp/s1/image/a.png", name: "a.png", kind: "image" }];
	const { env, log, state, remove, dragCache, shrinkNoteCalls } = await runRemove({ responses: [resp(200, { deleted: true })], rows });
	await remove(ITEM);
	ok(log.includes("confirm"), "确认弹窗还在（A7：不 polyfill、不自己造确认 UI）");
	const iOpen = log.indexOf("setOpen");
	const iRel = log.indexOf("release");
	const iRaf = log.indexOf("raf");
	const iFetch = log.indexOf("fetch#1");
	ok(iOpen >= 0 && iOpen < iFetch, "A2①：先 setOpen(null) 关灯箱，再发 DELETE");
	ok(iRel >= 0 && iRel < iFetch, "A2①：先释放媒体句柄，再发 DELETE");
	ok(iRaf >= 0 && iRaf < iFetch, "A2①：等了一帧才发请求（句柄真正交出去要过一轮帧）");
	ok(log.indexOf("setBusy:store/tmp/s1/video/clip.mp4") < iFetch, "A3：busy 先置成这一行的 path（只锁这一行）");
	eq(env.calls.length, 1, "一次就删掉：只发一个请求（成功路径不重试）");
	eq(env.calls[0].url, "/comfyui/assets/delete", "POST 打到删除路由");
	eq(env.calls[0].init.method, "POST", "方法是 POST");
	eq(JSON.parse(env.calls[0].init.body), { path: ITEM.path }, "body 只带 path");
	ok(log.includes("setItems"), "A2③：成功后立刻乐观移除（不等 load 回来）");
	eq(state.items.map((r) => r.path), ["store/tmp/s1/image/a.png"], "乐观移除掉的正是这一行，其它行还在");
	ok(log.includes("load"), "A2③：乐观移除之后仍 load() 复核一次");
	eq(state.open, null, "灯箱保持关闭");
	eq(state.busy, "", "busy 清掉了");
	ok(!log.includes("restore"), "删成功就不回填 src");
	ok(state.actionError === "" || state.actionError === null, `成功路径不留错误行（开头清空、全程没写失败文案；实得「${state.actionError}」）`);
	ok(!String(state.actionError).includes("删除失败"), "成功路径没写过「删除失败」");
	eq(state.broken, {}, "这一行的坏图标记也清掉了（没标记时保持原对象，不无谓重渲染）");
	ok(!dragCache.has(ITEM.path), "0.7.0 语义仍在：删掉的资产把预取 blob 一起清（不会再拿旧图）");
	ok(!dragCache.has(`${ITEM.path}:shrunk`), "0.7.1 需求⑦：预缩副本键也一起清（同名文件回来不会带出上一份副本）");
	ok(dragCache.has("C:/gone"), "只清这一行的两个键：别的资产的 blob 缓存不动（接线没放宽删除范围）");
	ok(shrinkNoteCalls.some(([p, note]) => p === ITEM.path && note === ""), "0.7.1 需求⑦：那一行失败/未就绪提示一起清掉（不给下一份留红字）");
	eq(log.filter((x) => x === "load").length, 1, "只 load 一次（不重复刷）");
}
/* 2.2 第一次失败、重试成功：显眼错误行含 HTTP 状态 + 自动重试一次 */
{
	const { env, log, state, remove } = await runRemove({ responses: [resp(500, { ok: false, error: "EPERM: resource busy" }), resp(200, { deleted: true })] });
	await remove(ITEM);
	eq(env.calls.length, 2, "A2④：失败后自动重试一次（共两次，绝不多发）");
	ok(env.log.includes("timer:150"), "A2④：重试前等的就是 ASSET_DELETE_RETRY_MS=150ms（给锁释放留时间）");
	ok(state.actionError.includes("HTTP 500"), `A3：错误行含 HTTP 状态（实得「${state.actionError}」）`);
	ok(log.indexOf("setActionError") < log.indexOf("fetch#2"), "第一次失败当场就把错误行写出来（不是最后才补）");
	ok(log.includes("setItems") && log.includes("load"), "重试成功仍然乐观移除 + 刷新");
	eq(state.busy, "", "busy 清掉");
	ok(!log.includes("restore"), "最终删成功就不回填 src");
}
/* 2.3 两次都失败：定错、回填 src、不刷新、只重试一次 */
{
	const { env, log, state, remove, dragCache, shrinkNoteCalls } = await runRemove({ responses: [resp(500, { ok: false, error: "EPERM" }), resp(500, { ok: false, error: "EPERM" })] });
	await remove(ITEM);
	eq(env.calls.length, 2, "A2④：仍然只重试一次（不会无限重试）");
	ok(state.actionError.includes("HTTP 500"), `最终错误行含状态码：${state.actionError}`);
	ok(log.includes("restore"), "删不掉就把刚清掉的媒体 src 回填（文件还在，预览要继续能看）");
	ok(!log.includes("load") && !log.includes("setItems"), "删失败绝不做乐观移除，也不刷列表");
	eq(state.busy, "", "失败也要清 busy（否则这一行永远灰着）");
	eq(state.items.length, 0, "没删成 → 列表一个字没改");
	ok(dragCache.has(`${ITEM.path}:shrunk`), "0.7.1 需求⑦：删失败时副本键不动（文件还在，下次拖这张大图仍用现成的副本）");
	eq(shrinkNoteCalls.length, 0, "0.7.1 需求⑦：删失败时也不清提示（那张图的红字还要留着）");
}
/* 2.4 t12 的 503 file-in-use：文案就是合同那一句 */
{
	const { env, state, remove } = await runRemove({ responses: [resp(503, { ok: false, reason: "file-in-use" }), resp(503, { ok: false, reason: "file-in-use" })] });
	await remove(ITEM);
	eq(state.actionError, "文件被占用，请关闭预览后重试", "A2/A3：503 file-in-use 走「文件被占用，请关闭预览后重试」");
	eq(env.calls.length, 2, "503 也只重试一次");
}
/* 2.5 用户取消确认：什么都不做 */
{
	const { env, log, remove } = await runRemove({ confirmReturn: false });
	await remove(ITEM);
	eq(env.calls.length, 0, "确认框取消 → 一个请求都不发");
	eq(log.includes("release"), false, "取消也不去动任何媒体句柄");
	eq(log.filter((x) => x.startsWith("setBusy")).length, 0, "取消不置 busy");
}
/* 2.6 这一行已经在删：不并发第二次 */
{
	const { env, remove } = await runRemove({ busy: ITEM.path });
	await remove(ITEM);
	eq(env.calls.length, 0, "A3：同一行重复点不并发（busy 只影响这一行，不锁全面板）");
}
/* 2.7 请求发不出去：不抛未捕获 rejection，错误行说清楚 */
{
	const { env, log, state, remove } = await runRemove({ responses: [new Error("offline")] });
	await remove(ITEM);
	ok(state.actionError.startsWith("删除失败（请求发不出去"), `网络异常也走错误行：${state.actionError}`);
	ok(log.includes("restore"), "网络异常同样回填 src");
	eq(state.busy, "", "网络异常也要清 busy");
	eq(env.calls.length, 1, "transport 层异常不重试（不是文件锁问题）");
}
/* 2.8 setBusy 只写这一行的 path 或空串（A3：不锁死整个面板） */
{
	const { env, remove } = await runRemove({ responses: [resp(200, { deleted: true })] });
	await remove(ITEM);
	const busyVals = env.log.filter((x) => x.startsWith("setBusy:")).map((x) => x.slice("setBusy:".length));
	eq(busyVals, [ITEM.path, ""], "busy 只在「这一行的 path」与「空串」之间变化");
}

/* ================= 3) A5：列表刷新后 open 指向的资产没了 → 灯箱自动关 ================= */
section("3. A5 灯箱自动关闭（列表刷新后 open 已不在 items 里）");
{
	/* 注意两步：外层函数负责绑 open/items/setOpen，返回的才是那个 0 参的 closeLightboxIfMissing。
	   一步 fn(open, items, setOpen) 只是绑参，箭头函数根本没跑（跟 §7 那条 inject 求值同一个坑）。 */
	const makeClose = new Function("open", "items", "setOpen", `${sliceFn("const closeLightboxIfMissing = () => {")}
return closeLightboxIfMissing;`);
	const calls = [];
	makeClose({ path: "a.mp4" }, [{ path: "b.png" }], (v) => calls.push(v))();
	eq(calls, [null], "A5：open 那条已不在列表里 → 自动 setOpen(null)");
	const calls2 = [];
	makeClose({ path: "a.mp4" }, [{ path: "a.mp4" }, { path: "b.png" }], (v) => calls2.push(v))();
	eq(calls2, [], "还在列表里 → 灯箱保持开着");
	const calls3 = [];
	makeClose(null, [], (v) => calls3.push(v))();
	eq(calls3, [], "本来就没开 → 什么都不做（setOpen(null) 这条路不会报错）");
	const calls4 = [];
	makeClose({ path: "a.mp4" }, [null, { path: "a.mp4" }], (v) => calls4.push(v))();
	eq(calls4, [], "脏行（null）不能把还开着的灯箱误关掉");
}

/* ================= 4) A1/A3/A4 在 AssetsPanel 里的接线 ================= */
section("4. 托盘接线：滚动层、错误行位置、降级、confirm");
const panelSlice = sliceBetween("function AssetsPanel({ sessionId, sendUser })", "function ComfyTurnGallery");
{
	/* A1：断的是「求值出来的 props 对象」，不是源码文本。
	   0.7.0 现场（t10 复核抓到、队长 m01180 裁成真阻断）这一行写成
	   `{ display:"flex", …, flex:"1 1 auto" }` —— `style:` 包装键掉了，六条样式落在 props 第一层。
	   React（client/index.js:28 `const h = React.createElement`）只把 style 交给 CSS，所以根节点变成普通块级 div：
	   不做高度分配，下面那层 overflowY:auto 就没有可绑的高度，永远不出滚动条 —— A1 的现场症状原样还在。
	   而旧的 includes('flex: "1 1 auto"') 文本断言对这种失效完全无感，所以换成结构断言 + 负控。 */
	const rootAnchor = panelSlice.indexOf("根只负责高度分配");
	ok(rootAnchor > 0, "A1：根那一行带着「根只负责高度分配」的注释（不是随便找个 return h( 当根）");
	const [rootStart, rootEnd] = callRangeOf(panelSlice, "return h(", Math.max(0, rootAnchor - 600));
	ok(rootStart > 0 && rootEnd > rootAnchor, "A1：注释所属的元素调用切出来了（根 = 这个 return h( 的返回值）");
	const rootLit = propsLiteralOf(panelSlice, rootStart, rootEnd, '"div",');
	/* 1.0.0 t24 需求2：根的 props 第一层多了一枚 data-asset-drop-surface（整块托盘的收图命中测试标记），
	   样式也从写死那一份改成 trayRootStyleOf(hot) 这枚纯函数（高亮只是多一圈 outline）。
	   下面那六条样式断言一格没松：它们读的是从产品源码里切出来、真求值的 trayRootStyleOf，
	   不是夹具里另写的假样式。 */
	const helperSlice = sliceBetween("const ASSET_TRAY_BASE_STYLE = {", "const assetDropTargetInTrayOf = (eventLike, rootEl) => {");
	const realTrayRootStyleOf = new Function(`${helperSlice}\nreturn trayRootStyleOf;`)();
	ok(typeof realTrayRootStyleOf === "function", "A1：根的样式是一枚可独立求值的纯函数 trayRootStyleOf（不是长在 JSX 里的三元 ⇒ 高亮态能被单独钉住）");
	const rootProps = evalProps(rootLit.literal, [{ name: "trayRootStyleOf", value: realTrayRootStyleOf }, { name: "trayDropHot", value: false }]);
	eq(Object.keys(rootProps), ["data-asset-drop-surface", "style"], "A1：根节点的 props 第一层只有那枚收图面标记 + style —— 样式必须装在 style 里，掉出来就只是 DOM prop、不进 CSS（1.0.0 t24 起多这一枚 data-* 标记）");
	/* 掉了 style: 的形态下 style 是 undefined：先立一条 ok，再用兜底对象读样式，
	   这样回归表现为 FAIL 行（有名字、可定位），不是半路 TypeError 把整个套件打断。 */
	ok(rootProps.style !== undefined, "A1：根节点确实有 style 这个 prop（缺它下面六条断言都无从谈起）");
	const rootStyle = rootProps.style || {};
	eq(rootStyle.display, "flex", "A1：根是 flex 容器");
	eq(rootStyle.flexDirection, "column", "A1：根是列向（卡片往下排）");
	eq(rootStyle.gap, "10px", "A1：根保留 10px 间距");
	eq(rootStyle.padding, "10px", "A1：根保留 10px 内边距");
	eq(rootStyle.minHeight, 0, "A1：根 minHeight:0（不写这个 flex 子项不会真的收缩，滚动层就顶不出去）");
	eq(rootStyle.flex, "1 1 auto", "A1：根 flex:1 1 auto（它才做高度分配）");
	ok(!("ref" in rootProps), "A1：根节点不再挂 panelRef（它改挂滚动层）");
	ok(!("display" in rootProps) && !("flex" in rootProps) && !("minHeight" in rootProps), "A1 自证：这三条样式没有在 props 第一层裸着（那就是 0.7.0 现场的坏形态）");
	/* 负控：把 style: 包装键删掉的形态必须被上面那组断言判红，同时证明旧的文本断言对它无感。 */
	const buggyLiteral = '{ display: "flex", flexDirection: "column", gap: "10px", padding: "10px", minHeight: 0, flex: "1 1 auto" }';
	const buggyProps = evalProps(buggyLiteral);
	ok(buggyProps.style === undefined, "负控：掉了 style: 键 → props.style 没了，结构断言必然红");
	ok(JSON.stringify(Object.keys(buggyProps)) !== JSON.stringify(["style"]), "负控：坏形态的第一层键不是 [style]（这才是能判红的那条）");
	ok(buggyLiteral.includes('flex: "1 1 auto"') && buggyLiteral.includes("minHeight: 0"), "负控：旧的纯文本断言对坏形态照样绿 —— 记下这次漏检的根因，别再写回文本断言");
	/* 滚动层：panelRef 必须挂在这一层，四条样式也必须真的在 style 里。 */
	const layerOpen = panelSlice.indexOf("{ ref: panelRef,");
	ok(layerOpen > 0, "A1：滚动层就是那个 { ref: panelRef, style: { … } } 元素");
	ok(layerOpen > rootStart && layerOpen < rootEnd, "A1：滚动层在根调用的括号范围内（真挂在根里面，不是根外头的兄弟节点）");
	const panelRefStub = { __panelRef: true };
	const layerProps = evalProps(panelSlice.slice(layerOpen, matchPair(panelSlice, layerOpen) + 1), [{ name: "panelRef", value: panelRefStub }]);
	eq(Object.keys(layerProps), ["ref", "style"], "A1：滚动层的 props 只有 ref + style");
	ok(layerProps.ref === panelRefStub, "A1：panelRef 挂在滚动层元素上（刷新前后 scrollTop 读写的就是它）");
	eq(layerProps.style.overflowY, "auto", "A1：滚动层自己 overflowY:auto");
	eq(layerProps.style.overflowX, "hidden", "A1：滚动层横向不出轨");
	eq(layerProps.style.minHeight, 0, "A1：滚动层 minHeight:0");
	eq(layerProps.style.flex, "1 1 auto", "A1：滚动层 flex:1 1 auto（跟根的高度分配配套，凑齐才有滚动条）");
	ok(layerOpen > panelSlice.indexOf('role: "alert"'), "A3：显眼错误行渲染在滚动层之前（不靠滚到某处才看得见）");
	ok(panelSlice.indexOf("actionError") > 0 && panelSlice.includes("刷新列表"), "A3：错误行带一条「刷新列表」的出路");
	ok(panelSlice.includes("findScrollSelfOrParent(panelRef.current)") && panelSlice.includes("scroller.scrollTop = scrollTop"), "A1：刷新前后在同一层读写 scrollTop");
	ok(panelSlice.includes("assetMediaBrokenOf(brokenMedia, item.path)") && panelSlice.includes("assetMediaFallback(item, ASSET_MEDIA_BROKEN_NOTE)"), "A4：卡片预览先判坏，再换占位块");
	ok(panelSlice.includes("assetMediaBrokenOf(brokenMedia, open.path)") && panelSlice.includes("assetMediaFallback(open, ASSET_MEDIA_BROKEN_NOTE)"), "A4：灯箱同样走那份占位块（不是另写一套）");
	ok(panelSlice.includes('if (assetMediaBrokenOf(brokenMedia, item.path)) return assetMediaFallback(item, ASSET_MEDIA_BROKEN_NOTE);'), "A4：判定在 preview 入口第一件事（三种 kind 都被兜住）");
	const onErrorCount = (panelSlice.match(/onError: markMediaBroken\(/g) || []).length;
	ok(onErrorCount >= 6, `A4：卡片 img/video/hidden-audio + 灯箱 img/video/audio 都挂了 onError（实得 ${onErrorCount} 处）`);
	ok(!panelSlice.includes("onError: () => setError"), "A4：onError 不再把坏媒体写成列表级 error（那会误导成「列表读不出来」）");
	ok(panelSlice.includes("window.confirm(`永久删除"), "A7：原生确认弹窗保留（用户 m00347 实证它是工作的）");
	ok(panelSlice.includes("void remove(item);"), "× 走 void（remove 内部全程 try/catch，不留未捕获 rejection）");
	ok(panelSlice.includes("closeLightboxIfMissing") && /useEffect\(closeLightboxIfMissing, \[items, open\]\);/.test(panelSlice), "A5：自动关灯箱的 effect 挂在 items/open 上");
	ok(panelSlice.includes("setActionError(\"\"),") || panelSlice.includes("setActionError(\"\");"), "A3：load() 会清掉操作错误行（刷新后不留旧错）");
	ok(panelSlice.includes("blobCache.current.delete(item.path)"), "删掉的资产把预取 blob 一起清（不会再拿旧图）");
	ok(/\.catch\(\(\) => \{?\s*blobCache\.current\.delete/.test(panelSlice), "A4：raw 404 的 blob 预取有 catch（无未捕获 rejection；0.7.2 起 catch 会先清占位再 return null）");
}
ok(!clientSrc.includes("window.confirm ="), "A7：全文件没有给 window.confirm 赋值（不 polyfill）");
ok((clientSrc.match(/assetMediaFallback/g) || []).length >= 3, "A4：占位块只有一份实现，多处复用");
ok((clientSrc.match(/const assetMediaFallback = /g) || []).length === 1, "A4：assetMediaFallback 全插件只定义一次");
ok((clientSrc.match(/assetRawSrcOf\(/g) || []).length >= 8, "src 统一走 assetRawSrcOf（托盘卡片/灯箱/保存另存都同一条地址）");
ok(panelSlice.includes("assetRawSrcOf(item.path)") && panelSlice.includes("assetRawSrcOf(open.path)"), "A2：卡片与灯箱的 src 就是 assetRawSrcOf —— 跟释放句柄的比对同源");

/* ================= 5) 占位块本体（builders 段求值真实现） ================= */
section("5. 已删资产的图标占位块");
const builders = sliceBetween("/* ---- 0.7.0 gallery-action builders", "/* ---- /0.7.0 gallery-action builders ---- */");
/* 0.8.1 需求1c：这一段里原来的 assetStage2Button 已删（二采不再往会话里发话，那个按钮要 useState 管 busy，
   纯 builder 装不下）→ 这段求值出来的只剩占位块那三样，参数表也照着缩掉。 */
const B = new Function("h", "buttonStyle", "KIND_MEDIA_ICON", `${builders}
return { assetMediaFallback, assetMediaBrokenOf, ASSET_MEDIA_BROKEN_NOTE };`);
{
	const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) });
	const BB = B(h, { padding: "2px 10px" }, { video: "🎬", image: "🖼", audio: "♪", file: "📄" });
	eq(BB.assetMediaBrokenOf({ "a.mp4": true }, "a.mp4"), true, "标记命中 → 降级");
	eq(BB.assetMediaBrokenOf({}, "a.mp4"), false, "没标记 → 正常渲染");
	eq(BB.assetMediaBrokenOf({ "a.mp4": true }, ""), false, "没有 path 就不判（别把整格都降级）");
	eq(BB.assetMediaBrokenOf(null, "a.mp4"), false, "state 还没建好也不炸");
	const node = BB.assetMediaFallback({ path: "a.mp4", name: "clip.mp4", kind: "video" }, BB.ASSET_MEDIA_BROKEN_NOTE);
	const types = [];
	walk(node, (n) => types.push(n.type));
	eq(types[0], "div", "占位块是 div（不是 <img>，碎图就是这么来的）");
	ok(!types.includes("img") && !types.includes("video"), "A4：占位块里没有 img/video 节点 → 不会再露碎图标/黑块");
	const texts = [];
	walk(node, (n) => {
		for (const c of n.children) if (typeof c === "string") texts.push(c);
	});
	ok(texts.includes("🎬"), "占位块用的是 KIND_MEDIA_ICON 的图标（与画廊那两处同一风格）");
	ok(texts.includes("clip.mp4"), "占位块带文件名，用户知道少的是哪个");
	ok(texts.includes(BB.ASSET_MEDIA_BROKEN_NOTE), "占位块带一句说明");
	ok(node.props.title === BB.ASSET_MEDIA_BROKEN_NOTE, "悬停也能看到说明");
}

/* ================= 6) 两个聊天画廊的视频缩略图也有 onError（A4 覆盖面） ================= */
section("6. 画廊视频缩略图的降级（t4 那份，不复写）");
ok((clientSrc.match(/onError: \(\) => setThumbBroken\(/g) || []).length === 2, "内联画廊与回合尾画廊的 <video> 都挂了 onError → 图标降级");
/* 0.8.1 需求1c：原值 → 新值。原来钉的是「回合尾那句二采按钮走共用 builder assetStage2Button(item,
   stageOf(item), sendUser)」；builder 已经删掉（它靠往会话里发一句话工作），四处调用点现在共用同一个
   AssetStage2Button 组件 —— 这条断言的意图（二采按钮只有一份实现，不各写一份）没变，只是实现换成了组件，
   所以把「共用 builder」改成「共用组件」，并补一条【恰好四处】的计数，覆盖面比原来更严。 */
ok(clientSrc.includes("const stage2 = h(AssetStage2Button, { item, stage: stageOf(item), sessionId"), "回合尾画廊的二采按钮走的还是共用组件");
ok((clientSrc.match(/h\(AssetStage2Button,/g) || []).length === 4, "二采按钮只有【一份】实现：托盘卡片 / 共享灯箱 / 内联画廊 / 回合尾画廊四处都调同一个组件");
ok(!/assetStage2Button\(/.test(clientSrc), "0.7.x 那份「发一句话进会话」的 builder 在本插件里绝迹（零对话回合）");

/* ---- 结果 ---- */
console.log(`\n${pass}/${pass + failures.length} assertions passed`);
if (failures.length > 0) {
	for (const f of failures) console.log(`  ✗ ${f}`);
	console.log(`FAILED ${failures.length}`);
	process.exit(1);
}
console.log("ALL PASS");
