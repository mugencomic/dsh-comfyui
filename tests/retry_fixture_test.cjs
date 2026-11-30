/* tests/retry_fixture_test.cjs — 「再次重抽 / 改变提示词重抽」两枚按钮的离线回归网。
 *
 * 重建说明 (t4): 原 tmp/retry_fixture_test.cjs 被插件启动的 rmSync(TMP_ROOT) 洗掉
 * (index.js apply() → rmSync(TMP_ROOT))，按「测试一律放 tests/」的规矩重建。
 *
 * 手法与 live_strip_fixture_test.cjs 一致：把 client/index.js 里 ComfyRetryActions 的**真源码**
 * 切出来（大括号配对 + 剥注释），用 new Function 注入假 React / 假 useChat / 假 navigator 求值。
 * 测的是组件本身：文案、直发语义、按钮数量、非 comfy 回合隐身，全都由源码现势决定。
 * 不 spawn 子进程（DSH 沙箱里被捕获的管道 stdio 会 EPERM）。
 *
 * t21 改写说明（没有任何断言被删，只有下面标了 t21 的几条被【换写法】）:
 * 「再次重抽」不再往对话里发 RETRY_PRESET_SAME，改成直跑 POST /comfyui/retry（服务端 t22 重放
 * 上一次 comfy 调用，不过模型）；两枚按钮在挂起期一律 disabled + aria-disabled + title。
 * 于是：①「逐字指令确实送到模型」这条证明挪到没变的「改变提示词重抽」上；
 * ②原先「三次点击＝三次直发」改成「恰好一次 POST ＋ 第二次点击被模块 store 拦住」；
 * ③原先两枚按钮都走 dispatch(…) 的结构断言改成 1 个 dispatch + 1 个 retrySame，
 *   dispatch( 的调用点数 2 → 1；
 * ④剪贴板／发送失败／无剪贴板三条改用「改变提示词重抽」触发（只有 dispatch 会写剪贴板）。
 * 新增：挂起模块 store 的纯函数（key/comfyBusy/jobSessionId/readLatestTurnId）、jsonPostStatus 的
 * 状态码保真、以及 202/409/404/网络错/500 五个分支 + 实时作业占用 + 跨会话不误伤 + turnId 兜底。
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

let passed = 0;
const failures = [];
const ok = (cond, label) => {
	if (cond) {
		passed += 1;
		return true;
	}
	failures.push(label);
	return false;
};
const eq = (actual, expected, label) => ok(Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected), `${label} — got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);

const source = fs.readFileSync(path.join(__dirname, "..", "client", "index.js"), "utf8");
const lines = source.split(/\r?\n/);

function lineWith(needle) {
	const index = lines.findIndex((line) => line.includes(needle));
	if (index < 0) throw new Error(`anchor not found: ${needle}`);
	return index;
}

/** 从 needle 所在行起做括号配对，返回整个函数源码。 */
function braceBalance(needle, label = needle) {
	const start = lineWith(needle);
	let depth = 0;
	let opened = false;
	const collected = [];
	for (let index = start; index < lines.length; index += 1) {
		const line = lines[index];
		collected.push(line);
		for (const ch of line) {
			if (ch === "{") {
				depth += 1;
				opened = true;
			} else if (ch === "}") depth -= 1;
		}
		if (opened && depth === 0) return collected.join("\n");
	}
	throw new Error(`unbalanced braces for ${label}`);
}

const stripComments = (code) => code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/* ---- 1) 两条指令：常量存在 + 逐字不变（这是产品文案，改一个字就该在这里被钉住） ---- */
const presetSame = /const RETRY_PRESET_SAME = "([^"]+)";/.exec(lines[lineWith("const RETRY_PRESET_SAME =")] ?? "")?.[1];
const presetOptimize = /const RETRY_PRESET_OPTIMIZE = "([^"]+)";/.exec(lines[lineWith("const RETRY_PRESET_OPTIMIZE =")] ?? "")?.[1];

ok(typeof presetSame === "string" && presetSame.length > 0, "RETRY_PRESET_SAME 常量存在且非空");
eq(presetOptimize, "帮我优化一下提示词后再次生成", "RETRY_PRESET_OPTIMIZE 逐字 = 「帮我优化一下提示词后再次生成」（0.7.1 需求③：不带「你」、无尾标点）");
/* 0.7.1 需求③的动因：旧串末尾那种「重抽一次」的说法会被模型读成【再抽一张】，于是它自己加 count=1，
   把用户设的抽卡数覆盖掉。新串只用「再次生成」表达重跑，不提张数——这条断言就是防它被改回去。 */
ok(!/重抽一次|再抽一次|再抽一张|重抽一遍/.test(presetOptimize), "直发指令里不出现会被读成张数的「重抽一次／再抽一次」字样");
ok(presetOptimize.includes("再次生成"), "直发指令用「再次生成」表达重跑");
ok(!/[。！？，,；;]$/.test(presetOptimize), "直发指令不带尾标点（逐字发出去，标点会被模型当句子去接续）");
ok(presetSame.includes("再抽一次") && presetSame.includes("不要询问我"), "RETRY_PRESET_SAME 含「再抽一次」与「不要询问我」（模型别再反问）");
ok(presetSame.includes("重新随机种子"), "RETRY_PRESET_SAME 明确要求换种子（同参数重抽的本义）");
ok(presetSame !== presetOptimize, "两条指令不是同一句话（一键复抽 vs 换提示词复抽，语义分开）");

/* ---- 2) 切出真组件求值 ---------------------------------------------------------- */
const componentCode = stripComments(braceBalance("function ComfyRetryActions({", "ComfyRetryActions"));

/* 0.7.1 需求③：直发文案只许有一份。组件里（含按钮 title）不得再出现第二份硬编的同一句话——
   title 只能走 ${RETRY_PRESET_OPTIMIZE} 插值，否则改常量时文案会各改各的。 */
ok(!componentCode.includes(presetOptimize), "组件源码内没有第二份硬编的直发文案（title 走常量插值）");
ok([...componentCode.matchAll(/title:\s*busy \? "已提交，生成中…" : `直接发送「\$\{RETRY_PRESET_OPTIMIZE\}」/g)].length === 1, "「改变提示词重抽」的 title 就是常量插值那一份（措辞跟着常量走）");

function collectButtons(node, found = []) {
	if (!node || typeof node !== "object") return found;
	if (Array.isArray(node)) {
		for (const item of node) collectButtons(item, found);
		return found;
	}
	if (node.tag === "button") found.push(node);
	for (const child of node.children || []) collectButtons(child, found);
	return found;
}

/* ---- 3) 挂起态模块 store：纯函数求值（t21） --------------------------------------
	* 契约：挂起来自【模块 store】而不是组件 state（重渲染不能丢），且不落盘（刷新后由 SSE 作业态接管）。
	* storeCode 是模块级那一整块：Map/Set 都在里面，所以每次 factory() 都是一份干净的 store；
	* 同一份 store 喂给两次 render() 就是「重渲染不丢状态」的证明。 */
const storeCode = lines.slice(lineWith("const RETRY_MODE_SAME ="), lineWith("const RETRY_PRESET_SAME =")).join("\n");
const storeFactory = new Function(
	`${storeCode}
	return { RETRY_MODE_SAME, RETRY_ARM_MIN_MS, retryPending, retryPendingSubs, retryKey, armRetry, releaseRetry, retryArmAt, subscribeRetryPending, publishRetryPending, jobSessionId, comfyBusy, readLatestTurnId };`,
);
const freshStore = () => storeFactory();

const pure = freshStore();
eq(pure.RETRY_MODE_SAME, "same", "直跑的 mode 逐字 = \"same\"（服务端 t22 按这个键查最近一次调用）");
eq(pure.RETRY_ARM_MIN_MS, 4000, "RETRY_ARM_MIN_MS = 4000：202 只代表收下，作业要等 runSteps 跑完才进实时表（lib/runtime.js runSteps→bus.start），这段空窗必须按住按钮");
eq(pure.retryKey("s-1", 7), "s-1|7", "挂起按 sessionId＋turnId 定位（同会话不同回合互不影响）");
eq(pure.retryKey("", null), "|", "缺标识时 key 退化成空串拼接，后面 armRetry 会直接拒");
eq(pure.retryArmAt("s-1|7"), null, "没按过的时候读到 null");
ok(pure.armRetry("s-1|7") === true, "armRetry 第一次按下成功");
ok(pure.armRetry("s-1|7") === false, "同一把 key 第二次 armRetry 返回 false ＝ 同一 tick 连点的闸门（不能只靠渲染期的 busy）");
ok(Number.isFinite(pure.retryArmAt("s-1|7")), "arm 之后 retryArmAt 给出时间戳");
ok(pure.armRetry("") === false, "key 为空串不 arm（回合都定位不了，谈何挂起）");
pure.releaseRetry("s-1|7");
eq(pure.retryArmAt("s-1|7"), null, "releaseRetry 之后闸门打开");
eq(pure.jobSessionId({ session: "a" }), "a", "jobSessionId 认 job.session");
eq(pure.jobSessionId({ sessionId: "b" }), "b", "jobSessionId 也认 job.sessionId（服务端将来补哪个都能对齐）");
eq(pure.jobSessionId({}), "", "没标会话的作业读成空串（后面按【保守】处理）");
eq(pure.comfyBusy([], "s-1"), false, "空表不忙");
eq(pure.comfyBusy([{ state: "running", workflow: "qwen2.1" }], "s-1"), true, "running＝忙");
eq(pure.comfyBusy([{ state: "queued", workflow: "qwen2.1" }], "s-1"), true, "queued 也算忙（排队中再点就是双跑）");
eq(pure.comfyBusy([{ state: "done", workflow: "qwen2.1" }], "s-1"), false, "done 不忙");
eq(pure.comfyBusy([{ state: "error", workflow: "qwen2.1" }], "s-1"), false, "error 不忙（错了也得让用户再点）");
eq(pure.comfyBusy([{ state: "canceled", workflow: "qwen2.1" }], "s-1"), false, "canceled 不忙");
eq(pure.comfyBusy([{ state: "running", session: "other", workflow: "qwen2.1" }], "s-1"), false, "别的会话的作业不误伤本回合（服务端一旦标 session，这里就精确起来）");
eq(pure.comfyBusy([{ state: "running", workflow: "qwen2.1" }], "s-1"), true, "没标 session 的作业按【宁滥勿缺】算忙（bus 记录里根本没有 session 字段）");
eq(pure.comfyBusy(null, "s-1"), false, "脏输入不炸");
eq(pure.comfyBusy([42, null], "s-1"), false, "表里混进脏元素不炸");
eq(pure.readLatestTurnId(null), null, "readLatestTurnId：没有 subscribeChat 就返回 null");
eq(pure.readLatestTurnId((selector) => selector({ timeline: { turnOrder: [1, 2, 5] } })), 5, "turnId 兜底＝取 turnOrder 最后一项（契约补的那条）");
eq(pure.readLatestTurnId((selector) => selector({ timeline: { turnOrder: [] } })), null, "turnOrder 空 → null（不瞎猜回合）");
eq(pure.readLatestTurnId(() => { throw new Error("chat not ready"); }), null, "读快照抛错也不炸，返回 null");

/* ---- 4) jsonPostStatus：状态码必须保住（t21：jsonPost 把状态码揉进 Error，直跑要按码分支） ----
 * .cjs 顶层不能 await（CommonJS），所以这段和 §9 起的场景一起挂在文件末尾那个 async 尾巴上。
 * 注意用的是真实现的源码切片：状态码怎么出来由 client/index.js 决定，不是我在这儿重写一遍。 */
const postSlice = braceBalance("const jsonPostStatus = async (path, body) => {", "jsonPostStatus");
// 形参名单里必须写 window：new Function 的最后一个参数才是函数体，前面的才是形参。
const buildPostHelper = (win) => new Function("window", `${postSlice}
	return jsonPostStatus;`)(win);

async function pureHttpPostChecks() {
	let captured = null;
	const purePost = await buildPostHelper({
		fetch: async (url, init) => {
			captured = { url, init };
			return { status: 409, ok: false, json: async () => ({ error: "busy" }) };
		},
	})(`/comfyui/retry`, { sessionId: "s-1", turnId: 7, mode: "same" }).catch((error) => ({ crashed: String(error) }));
	eq(purePost && purePost.status, 409, "jsonPostStatus 把 HTTP 码原样交出来（jsonPost 做不到，所以另开一个而不是改它）");
	eq(purePost && purePost.ok, false, "jsonPostStatus.ok 跟随 response.ok");
	eq(purePost && purePost.data, { error: "busy" }, "jsonPostStatus 把回执体交出来，供 409/404 文案用");
	eq(captured.url, "/comfyui/retry", "路径原样送出去（不拼前缀，路由就是这条）");
	eq(captured.init.method, "POST", "jsonPostStatus 发的是 POST");
	eq(JSON.parse(captured.init.body), { sessionId: "s-1", turnId: 7, mode: "same" }, "body 就是 JSON 化的那三件（服务端 t22 按 mode 取 key）");
	const purePost2 = await buildPostHelper({
		fetch: async () => ({ status: 500, ok: false, json: async () => { throw new Error("not json"); } }),
	})("/x", {});
	eq(purePost2.status, 500, "回执不是 JSON 也不炸，状态码还在");
	eq(purePost2.data, null, "回执不是 JSON → data 为 null");
	const rejected = await buildPostHelper({ fetch: async () => { throw new TypeError("network down"); } })("/x", {}).then(() => "resolved", () => "rejected");
	eq(rejected, "rejected", "fetch 本身失败时 jsonPostStatus 不吞异常（retrySame 的 catch 分支才说得出「没送出去」）");
}

/* ---- 5) 假环境：多槽 useState + 立刻执行的 useEffect + 活的 fetch ---- */
function harness(opts = {}) {
	const {
		comfy = true,
		retryable,
		sendUser,
		useChat = "default",
		clipboard = true,
		turnIdThrows = false,
		turnIdNull = false,
		factsThrows = false,
		sessionId = "s-1",
		turn = { id: "turn-1" },
		liveJobs = [],
		liveArtifacts = [],
		status = 202,
		postData = { accepted: true },
		fetchThrows = false,
		snapshot = null,
		store = freshStore(),
	} = opts;
	const clipboardWrites = [];
	const fakeNavigator = clipboard
		? { clipboard: { writeText: (text) => clipboardWrites.push(text) } }
		: {};
	const fakeReadTurnId = (candidate) => {
		if (turnIdThrows) throw new Error("no active turn");
		if (turnIdNull) return null;
		return candidate?.id ?? "turn-1";
	};
	const fakeExtractComfyTurn = (snap) => {
		if (factsThrows) throw new Error("transcript not ready");
		if (!snap || snap.comfy !== true) return null;
		// retryable：本轮有可回放的工具调用（m02190 起，纯 TTS 表单回合为 false，不渲染重抽按钮）。
		if (snap.retryable === false) return { comfy: true, retryable: false, kind: "tts", workflow: "index2.5-TTS", seed: 0 };
		return { comfy: true, retryable: true, kind: "image", workflow: "qwen2.1", seed: 42 };
	};
	const fakeUseChat = useChat === "missing" ? undefined : (selector) => selector(snapshot || { comfy, retryable });
	const fakeLive = { jobs: liveJobs, artifacts: liveArtifacts };
	const posts = [];
	const timers = { made: [], cleared: [] };
	const fakeWindow = {
		navigator: fakeNavigator,
		fetch: (url, init) => {
			// 直跑请求同步落在这儿（await 之前那半是同步的），所以点完就能查；只有文案要等 flush。
			posts.push({ path: url, body: JSON.parse(init.body), method: init.method });
			if (fetchThrows) return Promise.reject(new TypeError("network down"));
			return Promise.resolve({ status, ok: status >= 200 && status < 300, json: async () => postData });
		},
		setTimeout: (fn, ms) => {
			timers.made.push({ fn, ms });
			return timers.made.length;
		},
		clearTimeout: (id) => { timers.cleared.push(id); },
	};
	/* 真 React 的 state 跨渲染活着：stateValues 挂在 harness 闭包里，游标每次 render() 归零。
	 * notices 只记 0 号槽（提示语）的写入 —— bumpRetry 写的是数字，会把 lastNotice() 搅浑。 */
	const stateValues = [];
	const notices = [];
	const effectCleanups = [];
	let cursor = 0;
	const fakeReact = {
		useState: (initial) => {
			const index = cursor;
			cursor += 1;
			if (stateValues.length <= index) stateValues.push(initial);
			const slot = index;
			return [
				stateValues[slot],
				(next) => {
					stateValues[slot] = typeof next === "function" ? next(stateValues[slot]) : next;
					if (slot === 0) notices.push(stateValues[slot]);
				},
			];
		},
		useEffect: (fn) => {
			const cleanup = fn();
			if (typeof cleanup === "function") effectCleanups.push(cleanup);
		},
	};
	const factory = new Function(
		"React",
		"h",
		"buttonStyle",
		"labelStyle",
		"readTurnId",
		"extractComfyTurn",
		"window",
		"navigator",
		"useLiveSnapshot",
		"jsonPostStatus",
		"RETRY_MODE_SAME",
		"RETRY_ARM_MIN_MS",
		"retryPending",
		"retryPendingSubs",
		"retryKey",
		"armRetry",
		"releaseRetry",
		"retryArmAt",
		"subscribeRetryPending",
		"jobSessionId",
		"comfyBusy",
		"readLatestTurnId",
		`const RETRY_PRESET_SAME = ${JSON.stringify(presetSame)};
		const RETRY_PRESET_OPTIMIZE = ${JSON.stringify(presetOptimize)};
		${componentCode}
		return ComfyRetryActions;`,
	);
	const fakeH = (tag, props, ...children) => ({ tag, props: props || {}, children: children || [] });
	const ComfyRetryActions = factory(
		fakeReact,
		fakeH,
		{ fontSize: "13px" },
		{ fontSize: "12px" },
		fakeReadTurnId,
		fakeExtractComfyTurn,
		fakeWindow,
		fakeNavigator,
		() => fakeLive,
		// 真实现绑到这个假 window 上：状态码怎么出来由 client/index.js 说了算，不在这儿重写一份。
		buildPostHelper(fakeWindow),
		pure.RETRY_MODE_SAME,
		pure.RETRY_ARM_MIN_MS,
		store.retryPending,
		store.retryPendingSubs,
		store.retryKey,
		store.armRetry,
		store.releaseRetry,
		store.retryArmAt,
		store.subscribeRetryPending,
		store.jobSessionId,
		store.comfyBusy,
		store.readLatestTurnId,
	);
	const render = (props = {}) => {
		cursor = 0; // 新一轮渲染：游标复位，stateValues 保持
		const node = ComfyRetryActions({
			sessionId,
			sendUser,
			turn,
			useChat: fakeUseChat,
			...props,
		});
		return { node, buttons: collectButtons(node) };
	};
	const first = render();
	return {
		node: first.node,
		buttons: first.buttons,
		notices,
		posts,
		timers,
		clipboardWrites,
		store,
		render,
		lastNotice: () => (notices.length ? notices[notices.length - 1] : ""),
	};
}

const firstRender = harness({ comfy: true, sendUser: () => true });
const noComfy = harness({ comfy: false, sendUser: () => true });
const noSender = harness({ comfy: true });
const noTurn = harness({ comfy: true, sendUser: () => true, turnIdThrows: true });
const factsBoom = harness({ comfy: true, sendUser: () => true, factsThrows: true });
const noChat = harness({ comfy: true, sendUser: () => true, useChat: "missing" });
ok(noComfy.node === null, "非 comfy 回合整块不渲染（0.2.x 起就有，别回退）");
ok(noSender.node === null, "没有 conversation.send 时也不渲染（直跑之外还得留着换提示词那条路，缺通道就别摆按钮）");
ok(noTurn.node === null, "turnId 取不到（宿主没有活动回合）→ 整块不渲染：t21 的 turnOrder 兜底只是多救一层，不是放弃回合定位");
ok(factsBoom.node === null, "extractComfyTurn 抛错 → 整块不渲染（不闪半截 UI）");
ok(noChat.node === null, "没有 useChat → 判不了 comfy → 不渲染");

/* ---- 6) 真渲染：文案 + 两枚按钮 + 各自的去向（t21 换写法，见文件头第 4 条） ---- */
const sent = [];
const good = harness({
	comfy: true,
	sendUser: (text) => {
		sent.push(text);
		return true;
	},
});
ok(good.node !== null, "comfy 回合 + 有 conversation.send → 渲染");
eq(good.buttons.length, 2, "工具条里正好两枚按钮（多塞按钮＝偷偷加中间态，要拦）");
const again = good.buttons.find((button) => JSON.stringify(button.children).includes("再次重抽"));
const change = good.buttons.find((button) => JSON.stringify(button.children).includes("改变提示词重抽"));
ok(!!again && !!change, "两枚按钮的中文文案都在（用户看得懂的动词）");
const ttsOnly = harness({ comfy: true, retryable: false, sendUser: () => true });
ok(ttsOnly.node === null, "纯 TTS 表单回合（retryable=false）→ 整块不渲染（m02190：TTS 没有可回放调用，别放两枚无效按钮）");

/* 顺序要先直跑后换提示词：dispatch 成功也会挂起（模型那条路同样会起作业），反过来点会自己拦住自己。
 * 逐字指令送到模型的证明放在另一个干净实例 voice 里（§7 那三条也都改用「改变提示词重抽」触发）。 */
again.props.onClick();
eq(good.posts.length, 1, "「再次重抽」＝恰好一次 POST");
eq(good.posts[0].path, "/comfyui/retry", "直跑打的就是 /comfyui/retry（服务端 t22 的路由）");
eq(good.posts[0].method, "POST", "直跑是 POST");
eq(good.posts[0].body, { sessionId: "s-1", turnId: "turn-1", mode: "same" }, "请求体就是契约那三件（缺 turnId 回执就归不了位、画廊挂不上卡）");
eq(sent.length, 0, "「再次重抽」不再往对话里发任何文本（t21：直跑，不过模型）");
again.props.onClick();
eq(good.posts.length, 1, "同一轮渲染里再点一次被模块 store 拦住（渲染期的 busy 是旧闭包，不足以拦住连点）");
eq(good.clipboardWrites.length, 0, "正常路径不写剪贴板");
eq(good.lastNotice(), "", "提交本身不额外弹文案（提示语只在出错／兜底时出现）");
const voiceSent = [];
const voice = harness({ comfy: true, sendUser: (text) => { voiceSent.push(text); return true; } });
voice.buttons.find((button) => JSON.stringify(button.children).includes("改变提示词重抽")).props.onClick();
eq(voiceSent, [presetOptimize], "「改变提示词重抽」仍把逐字指令送进 conversation.send（这条没改，逐字文案由它证明）");
eq(voice.posts.length, 0, "「改变提示词重抽」不发直跑请求（它该走对话，好让模型有机会改提示词）");

/* ---- 7) 兜底路径：conversation.send 返回 false → 复制进剪贴板，不静默丢（改由「改变提示词重抽」触发） ---- */
const fallback = harness({ comfy: true, sendUser: () => false });
const fallbackChange = fallback.buttons.find((button) => JSON.stringify(button.children).includes("改变提示词重抽"));
fallbackChange.props.onClick();
ok(fallback.lastNotice().includes("剪贴板"), "sendUser 返回 false → 提示走剪贴板兜底（用户知道指令没丢）");
ok(fallback.lastNotice().includes("粘贴"), "提示里说清下一步动作（粘贴发送）");
eq(fallback.clipboardWrites, [presetOptimize], "t21：兜底复制的是「改变提示词重抽」那条指令（「再次重抽」已改成直跑，不该再进剪贴板；只有 dispatch 会写剪贴板）");

const thrown = harness({ comfy: true, sendUser: () => { throw new Error("boom"); } });
thrown.buttons.find((button) => JSON.stringify(button.children).includes("改变提示词重抽")).props.onClick();
ok(thrown.lastNotice().includes("发送失败"), "conversation.send 抛错 → 提示发送失败（不能当成功）");
eq(thrown.clipboardWrites.length, 0, "抛错路径不写剪贴板（抛在投递环节，指令本身没坏）");

const noClip = harness({ comfy: true, sendUser: () => false, clipboard: false });
noClip.buttons.find((button) => JSON.stringify(button.children).includes("改变提示词重抽")).props.onClick();
ok(noClip.node !== null, "navigator.clipboard 不存在也不炸（浏览器不保证有）");
ok(noClip.lastNotice().includes("剪贴板"), "没剪贴板时仍给出提示，而不是静默失败");
/* 配对保险：上面三条全靠注入的假 navigator 活着——漏注入形参就会读到 Node 自带的 globalThis.navigator，
 * 提示文案照样出，但写不进 clipboardWrites，红得毫无迹象（上一版就在这儿翻过车）。 */
ok(/navigator\.clipboard\.writeText\(/.test(componentCode), "兜底走的就是 navigator.clipboard.writeText（fixture 注入的正是这个形参名）");

/* ---- 8) 结构：没有输入框、没有弹窗、没有第三种点击路径；t21 的禁用态写法 ---- */
ok(!componentCode.includes("<input") && !componentCode.includes('"input"'), "组件里没有任何输入框（需求：不用输入任何东西）");
ok(!componentCode.includes("onChange"), "没有 onChange（无输入态就没有 onChange）");
ok(!componentCode.includes('}, "发送")') && !componentCode.includes('}, "取消")'), "没有「发送／取消」按钮＝没有确认弹窗");
const clickBindings = [...componentCode.matchAll(/onClick:\s*\(\)\s*=>\s*dispatch\(([^)]*)\)/g)].map((match) => match[1]);
eq(clickBindings.length, 1, "t21：只剩一枚按钮走 dispatch(...)（另一枚直跑走 retrySame），仍没有第三种点击路径");
eq(clickBindings, ["RETRY_PRESET_OPTIMIZE"], "dispatch 只挂「改变提示词重抽」，发的就是那条逐字指令");
eq([...componentCode.matchAll(/onClick:\s*\(\)\s*=>\s*void retrySame\(\)/g)].length, 1, "「再次重抽」的 onClick 只有 retrySame 一条路");
ok(/const dispatch = \(text\) => \{/.test(componentCode), "dispatch(text) 仍是那一条直发路径");
eq((componentCode.match(/dispatch\(/g) || []).length, 1, "t21：dispatch 调用点 2 → 1（同一枚按钮原来发文本，现在直跑）");
ok(componentCode.includes('jsonPostStatus("/comfyui/retry", { sessionId, turnId: String(turnId), mode: RETRY_MODE_SAME })'), "t23 改钉：直跑请求体逐字 = { sessionId, turnId: String(turnId), mode: RETRY_MODE_SAME } —— 服务端 lib/routes/retry.js 只保留字符串形态的 body.turnId（typeof === \"string\"），宿主给的是数字，不转字符串回执就归不了位");
ok(!componentCode.includes("new EventSource"), "组件里绝不新建 SSE 连接（实时作业表只有模块里那一条）");
ok(componentCode.includes("useLiveSnapshot(sessionId)"), "按钮的忙判读的是那份共享实时作业表");
ok(componentCode.includes("const live = useLiveSnapshot(sessionId);"), "t2-A：忙判按【本会话】取数——别的会话在跑不会把我的按钮点灰，本会话在跑才点灰");
eq([...componentCode.matchAll(/disabled: busy/g)].length, 2, "两枚按钮都挂 disabled: busy（挂起期谁都点不动）");
eq([...componentCode.matchAll(/"aria-disabled": busy \? "true" : "false"/g)].length, 2, "两枚按钮都镜像 aria-disabled（读屏软件读得到）");
eq([...componentCode.matchAll(/title: busy \? "已提交，生成中…" :/g)].length, 2, "两枚按钮禁用时 title 就是「已提交，生成中…」＝说明原因");
ok(componentCode.includes("if (!armRetry(key)) return;"), "retrySame 靠 armRetry 的返回值拦住同 tick 连点");
ok(componentCode.includes('if (key !== "" && retryArmAt(key) !== null) return;'), "dispatch 也直接读模块 store，不信渲染期的旧 busy");
ok(source.includes("const retryPending = new Map();"), "挂起态住在模块级 Map（重渲染不丢）");
ok(!/sessionStorage|localStorage/.test(stripComments(storeCode)), "挂起态不落盘：刷新后由 SSE 作业态接管（契约第 3 条）");

function finish() {
	console.log(`retry_fixture: ${passed} passed, ${failures.length} failed`);
	if (failures.length > 0) {
		for (const failure of failures) console.log(`FAIL: ${failure}`);
		process.exit(1);
	}
	console.log(`ALL PASS — ${passed} checks, client/index.js ComfyRetryActions`);
}

/** 把微任务排空：假 fetch 是 Promise，分支文案要等它 resolve。 */
const flush = async () => {
	for (let index = 0; index < 12; index += 1) await Promise.resolve();
};

const byText = (scenario, text) => scenario.buttons.find((button) => JSON.stringify(button.children).includes(text));
const disabledOf = (buttons) => buttons.map((button) => !!button.props.disabled);
const ariaOf = (buttons) => buttons.map((button) => button.props["aria-disabled"]);
const titleOf = (buttons) => buttons.map((button) => button.props.title);

void (async () => {
	/* §4 的异步片段在这儿补跑（见上面那段注释：.cjs 顶层不能 await）。 */
	await pureHttpPostChecks();

	/* ---- 9) 未挂起时的默认态 ---- */
	const idle = harness({ comfy: true, sendUser: () => true });
	eq(disabledOf(idle.buttons), [false, false], "没在生成时两枚按钮都可用");
	eq(ariaOf(idle.buttons), ["false", "false"], "可用态 aria-disabled = false");
	ok(String(byText(idle, "再次重抽").props.title).includes("不再经过模型"), "可用时 title 也说清直跑的含义（点之前就知道会不会过模型）");

	/* ---- 10) 202：挂起 → 两枚按钮禁用；释放后回来（绝不允许永久禁用） ---- */
	const accepted = harness({ comfy: true, sendUser: () => true, status: 202, postData: { accepted: true } });
	byText(accepted, "再次重抽").props.onClick();
	await flush();
	eq(accepted.posts.length, 1, "202 分支：恰好一次 POST");
	eq(accepted.lastNotice(), "已提交，生成中…", "202 之后提示语就是「已提交，生成中…」");
	eq(accepted.store.retryPending.size, 1, "202 不释放挂起（什么时候算完由实时作业表决定）");
	const afterArm = accepted.render();
	eq(disabledOf(afterArm.buttons), [true, true], "挂起期内两枚按钮都 disabled（含「改变提示词重抽」）");
	eq(ariaOf(afterArm.buttons), ["true", "true"], "挂起期 aria-disabled = true");
	eq(titleOf(afterArm.buttons), ["已提交，生成中…", "已提交，生成中…"], "禁用态的 title 说明原因（不是闷着禁用）");
	ok(!!afterArm.node && JSON.stringify(afterArm.node).includes("已提交，生成中…"), "挂起期界面里有「已提交，生成中…」这句话");
	eq(accepted.posts.length, 1, "挂起期再点也不会补发（按钮 disabled ＋ 处理器自守）");
	ok(accepted.timers.made.length >= 1, "挂起后登记了释放兜底定时器（组件卸载重挂也不靠 effect 漏跑）");
	const lastTimer = accepted.timers.made[accepted.timers.made.length - 1];
	ok(lastTimer.ms > 0 && lastTimer.ms <= pure.RETRY_ARM_MIN_MS, `释放窗口在 (0, ${pure.RETRY_ARM_MIN_MS}] — got ${lastTimer.ms}`);
	const armedKey = [...accepted.store.retryPending.keys()][0];
	eq(armedKey, "s-1|turn-1", "挂起键就是本会话＋本回合（别的回合不受影响）");
	accepted.store.releaseRetry(armedKey);
	const released = accepted.render();
	eq(disabledOf(released.buttons), [false, false], "作业结束 → 按钮回来（直跑不建新回合，同一回合的按钮必须能再点）");
	eq(titleOf(released.buttons)[0], byText(idle, "再次重抽").props.title, "释放后 title 回到可用说明（不是停在禁用文案）");

	/* ---- 11) 409 / 404 / 网络错 / 别的状态码：各自文案 + 放开按钮 ---- */
	const busy409 = harness({ comfy: true, sendUser: () => true, status: 409, postData: { error: "busy" } });
	byText(busy409, "再次重抽").props.onClick();
	await flush();
	ok(busy409.lastNotice().includes("已有任务在跑"), "409 文案含「已有任务在跑」（契约指定的措辞）");
	eq(busy409.store.retryPending.size, 0, "409 之后本地挂起释放（服务端没在跑我这一枪）");
	eq(disabledOf(busy409.render().buttons), [false, false], "409 之后按钮可用（没被永久禁死）");

	const gone404 = harness({ comfy: true, sendUser: () => true, status: 404, postData: { error: "no-last-call" } });
	byText(gone404, "再次重抽").props.onClick();
	await flush();
	ok(gone404.lastNotice().includes("本回合没有可重放的调用"), "404 文案含「本回合没有可重放的调用」（契约指定）");
	ok(gone404.lastNotice().includes("改变提示词重抽"), "404 文案把用户引向能用的那条路（不是只报错）");
	eq(gone404.store.retryPending.size, 0, "404 之后释放挂起");

	const netErr = harness({ comfy: true, sendUser: () => true, fetchThrows: true });
	byText(netErr, "再次重抽").props.onClick();
	await flush();
	ok(netErr.lastNotice().includes("重抽请求没送出去"), "网络错 → 明说没送出去（不是假装提交了）");
	eq(netErr.store.retryPending.size, 0, "网络错之后释放挂起，可以再点");
	eq(disabledOf(netErr.render().buttons), [false, false], "网络错之后按钮可用");

	const otherErr = harness({ comfy: true, sendUser: () => true, status: 500, postData: { error: "boom" } });
	byText(otherErr, "再次重抽").props.onClick();
	await flush();
	ok(otherErr.lastNotice().includes("重抽失败：boom"), "其它状态码把服务端的话原样显示（便于判断，不吞错误）");
	eq(otherErr.store.retryPending.size, 0, "其它错误之后释放挂起");
	const noBody = harness({ comfy: true, sendUser: () => true, status: 502, postData: null });
	byText(noBody, "再次重抽").props.onClick();
	await flush();
	ok(noBody.lastNotice().includes("HTTP 502"), "回执体为空也不空手，退化成 HTTP 状态码");

	/* ---- 12) 刷新后的世界：实时作业表说了算（挂起 Map 不落盘） ---- */
	const liveBusy = harness({ comfy: true, sendUser: () => true, liveJobs: [{ state: "running", workflow: "qwen2.1" }] });
	eq(disabledOf(liveBusy.buttons), [true, true], "刷新后没有挂起 Map，但 SSE 里有 running 作业 → 两枚按钮照样禁用（别开双跑）");
	byText(liveBusy, "再次重抽").props.onClick();
	byText(liveBusy, "改变提示词重抽").props.onClick();
	eq(liveBusy.posts.length, 0, "忙时点「再次重抽」不发请求");
	eq(liveBusy.clipboardWrites.length, 0, "忙时点「改变提示词重抽」不发消息（写剪贴板＝发出去的迹象）");
	const idleAgain = harness({ comfy: true, sendUser: () => true, liveJobs: [{ state: "done", workflow: "qwen2.1" }] });
	eq(disabledOf(idleAgain.buttons), [false, false], "作业 done → 按钮可用（生成结束必须恢复）");
	const queued = harness({ comfy: true, sendUser: () => true, liveJobs: [{ state: "queued", workflow: "qwen2.1" }] });
	eq(disabledOf(queued.buttons), [true, true], "排队中的作业也算忙");
	const otherSession = harness({ comfy: true, sendUser: () => true, liveJobs: [{ state: "running", session: "别的会话", workflow: "qwen2.1" }] });
	eq(disabledOf(otherSession.buttons), [false, false], "服务端一旦给作业标上 session，别的会话在跑就不该锁本回合（跨会话不误伤）");

	/* ---- 13) 标识缺失 / turnId 兜底 ---- */
	const noSession = harness({ comfy: true, sendUser: () => true, sessionId: null });
	byText(noSession, "再次重抽").props.onClick();
	await flush();
	ok(noSession.lastNotice().includes("没拿到会话"), "缺 sessionId → 说清楚走不通，并指向能用的那条路");
	eq(noSession.posts.length, 0, "缺 sessionId 时不发请求（不发一枪注定失败的回执）");
	ok(noSession.lastNotice().includes("改变提示词重抽"), "缺标识的提示也给出替代路径");

	const fallbackTurn = harness({
		comfy: true,
		sendUser: () => true,
		turn: null,
		turnIdNull: true,
		snapshot: { comfy: true, timeline: { turnOrder: [1, 2, 5] } },
		status: 202,
	});
	ok(fallbackTurn.node !== null, "props.turn 没带 id 时，靠 useChat 的 turnOrder 兜底仍能渲染");
	byText(fallbackTurn, "再次重抽").props.onClick();
	eq(fallbackTurn.posts[0].body.turnId, "5", "兜底取到的 turnId 进得了请求体（t23：送的是字符串形态，服务端只认字符串，回执要按它归位）");
	eq(fallbackTurn.posts[0].body.sessionId, "s-1", "sessionId 也照旧在请求体里");
	eq(fallbackTurn.posts[0].body.mode, "same", "mode 逐字 \"same\"");

	finish();
})().catch((error) => {
	console.error("retry_fixture crashed:", error);
	process.exit(1);
});
