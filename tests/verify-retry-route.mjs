/* 插件回执 (t22, corrected t24/F-38) — the retry snapshot store and the two routes.
 *
 * No child process is spawned: the routes are driven in-process through fake ctx /
 * webServer / res objects exactly like tests/verify-rebuilt-taskc-settings.mjs does, and the
 * dispatch dependency is a stub, so nothing here talks to ComfyUI. The point of these
 * assertions is the contract the client codes against: the status set (202/400/404/409), the
 * receipt field list, newest-first + keep-50 ordering, the seed being cleared on replay (that
 * is what "同参数新种子" means) — and, since t24 (F-38), that a settled replay produces a
 * RECEIPT AND NOTHING ELSE: it never touches the conversation channel.
 * CORRECTION of what this file used to claim: the old §4 pinned the exact wording of a line
 * the route pushed back into the conversation, on the theory that such a line would not show
 * up as a chat message. That theory was wrong. Real-machine session log f3f07704 (see the
 * 0.4.0 t24 notes in lib/routes/retry.js and lib/retry-store.js): the push appears as
 * agent/inbox/spliced at seq 34 and re-emerges as a user/message at seq 40, so the GUI drew a
 * user bubble the user never typed, and the model then obeyed that sentence and stopped
 * starting new runs. Those helpers are deleted and the guards below are their regression
 * locks: static bans on the route source, absence bans on the module namespaces, and a fake
 * agents channel that records every touch so we can prove the route never goes near it.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

import { ROUTE_BASE } from "../lib/http.js";
import {
	RECEIPT_KEEP,
	createRetryStore,
	retryKeyFor,
	summarizeParams,
} from "../lib/retry-store.js";
import { registerRetryRoutes } from "../lib/routes/retry.js";
import { activeRunCount, busJobAttribution, markReplayExec, publishLandedFiles } from "../lib/runtime.js";
import { createJobBus } from "../index.js";

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (cond) return;
	failed += 1;
	console.error(`FAIL: ${what}`);
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} — 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} — 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const quietLog = { warn: () => {}, log: () => {} };

const scratchDirs = [];
const freshDir = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
};

/* ---------- 1. 快照键:与会话目录同一个折叠规则 ---------- */
eq(retryKeyFor("s-1"), "s-1", "普通会话 id 原样成键");
eq(retryKeyFor("a/b\\c"), "a_b_c", "路径分隔符按 lib/assets.js 的同一规则折成 _(快照键=资产目录键)");
ok(!retryKeyFor("sess/../x").includes("/") && !retryKeyFor("sess/../x").includes("\\"), "快照键里不可能出现分隔符(遍历目录在构造上不可能)");
eq(retryKeyFor("..."), "_", "全是点 → 折成 _(不会成为 .. 或 .)");
eq(retryKeyFor(""), null, "空串不可用");
eq(retryKeyFor(null), null, "非字符串不可用");
eq(retryKeyFor("x".repeat(200)), "x".repeat(200), "键不截断:必须与 sessionIdOf 的折叠逐字一致(截断会让读侧找不到写侧落的档案)");

/* ---------- 2. 快照读写 ---------- */
const storeDir = freshDir("comfyui-retry-store-");
const store = createRetryStore(storeDir, { log: quietLog });
const execOf = (id) => ({ agent: { session: { id } } });
eq(store.noteLastCall(execOf("s-1"), "comfy_generate", { prompt: "一只猫", count: 2, seed: 12345, size: "1024x768" }, "D:\\work"), "s-1", "noteLastCall 返回它落的档案键(就是 sessionIdOf 的键)");
const fileForS1 = join(storeDir, "s-1.json");
ok(readFileSync(fileForS1, "utf8").includes("comfy_generate"), "快照落在 store/retry/<sessionId>.json(不在 tmp/、不在 sessions/)");
const snap = store.lastCall("s-1");
eq(snap?.tool, "comfy_generate", "last.tool");
eqJson(snap?.args, { prompt: "一只猫", count: 2, seed: 12345, size: "1024x768" }, "last.args 原样可回放(数字/中文不丢)");
eq(snap?.cwd, "D:\\work", "last.cwd 记下原调用的会话工作目录(二采的 sidecar 要找它)");
eq(snap?.sessionId, "s-1", "文件里存原始会话 id（回执查询按它归位，档案名用的是折叠键）");
ok(typeof snap?.at === "string" && !Number.isNaN(Date.parse(snap.at)), "last.at 是 ISO 时间");
// 脏字节:坏 JSON 不能把插件搞崩,也不能吞掉快照
writeFileSync(join(storeDir, "dirty.json"), "{not json", "utf8");
eq(store.lastCall("dirty"), null, "坏 JSON → lastCall 返回 null(读侧容错)");
eq(store.listReceipts("dirty").length, 0, "坏 JSON → receipts 视作空列表");
eq(store.noteLastCall(execOf("dirty"), "comfy_tts", { text: "hi" }, null), "dirty", "脏记录可以被覆盖回来");
// 不可 JSON 化的参数(循环引用)不崩、也不写坏文件
const circular = { prompt: "x" };
circular.self = circular;
eq(store.noteLastCall(execOf("cyc"), "comfy_generate", circular, null), null, "参数无法 JSON 化 → 不写、返回 null(带告警),不留半截文件");
ok(store.lastCall("cyc") === null, "拒写的快照不留残档");
// 拿不到会话 id:沿用 runtime 自己的回退名(它给这种会话落的目录也叫 unknown),不发明第二套命名
eq(store.noteLastCall({ agent: {} }, "comfy_generate", { prompt: "x" }, null), "unknown", "无会话 id → 落 unknown 档案(与 sessionIdOf 的回退逐字一致)");

/* ---------- 3. 回执:顺序 + 只留最近 50 ---------- */
for (let i = 1; i <= RECEIPT_KEEP + 5; i += 1) {
	store.appendReceipt("s-1", { id: `r${i}`, sessionId: "s-1", turnId: `t${i}`, mode: "same", tool: "comfy_generate", workflow: "w", kind: "image", count: 1, paths: [`p${i}`], params: {}, seedUsed: i, startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:00:01.000Z", ok: true });
}
const kept = store.listReceipts("s-1");
eq(kept.length, RECEIPT_KEEP, `回执只保留最近 ${RECEIPT_KEEP} 条`);
eq(kept[0].id, `r${RECEIPT_KEEP + 5}`, "第 0 条是最新的一次(面板直接取第一条挂在本回合末尾)");
eq(kept[kept.length - 1].id, "r6", "最旧 5 条被丢弃");
/* t24（F-38）：这三条原本钉的是「注入句」里的耗时与无产物措辞。投递机制删掉之后，同一件事
   变成回执字段的事：意图逐条保留（耗时的十分之一秒粒度 / 坏时间戳不许写成 NaN / 0 张也要说
   清楚），只是断言对象从「一句拼好的话」换成「客户端算出那句话要的原料」。句子本身的断言搬
   到 tests/gallery_fixture_test.cjs 的 receiptLine / receiptClock——那里现在是它唯一的生成处。 */
eq(kept[0].startedAt, "2026-01-01T00:00:00.000Z", "回执把 startedAt 原样存成 ISO 串（耗时由客户端从 startedAt/endedAt 现算，0.1s 粒度靠的是原料没被服务端预格式化）");
ok(kept.every((row) => Array.isArray(row.paths) && row.paths.length === 1), "产物是 paths 数组，不是一段拼好的句子（「几张」是数出来的，不是从句子里读出来的）");
ok(kept.every((row) => typeof row.startedAt === "string" && typeof row.endedAt === "string"), "两个时间戳字段类型稳定：客户端据此把坏值渲染成 --:--，而不是显示 NaN");

/* ---------- 4. 回执字段就是回执卡要渲染的全部原料；服务端不再产出任何会话文案（t24/F-38） ---------- */
/* t22 这一节钉的是「注入句逐字措辞」。t24 的真机日志证明那条线一定会变成用户气泡（更正记录写在
   lib/routes/retry.js 与 lib/retry-store.js 的头部），所以措辞函数整个删掉。原来那四条的意图
   一条不丢：成功/失败两句话各自说什么 → 改成钉「算得出那两句话的字段」；两条共用一个纯函数 →
   改成钉「两个模块都不再有任何措辞函数」；共用的前缀 → 改成钉「那个前缀常量也不存在了」。
   句子本身的措辞断言搬去 tests/gallery_fixture_test.cjs 的 receiptLine / receiptClock。 */
const goodReceipt = {
	id: "r1", sessionId: "s-1", turnId: "t1", mode: "same", tool: "comfy_generate", workflow: "qwen2.1", kind: "image",
	count: 2, paths: ["C:\\tmp\\s-1\\image\\a.png", "C:\\tmp\\s-1\\image\\b.png"], params: { prompt: "一只猫" }, seedUsed: 777,
	startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:00:04.200Z", ok: true,
};
store.appendReceipt("s-word", { ...goodReceipt, sessionId: "s-word" });
const wordRt = store.listReceipts("s-word")[0];
eq(wordRt?.workflow, "qwen2.1", "回执原样带 workflow：回执卡那一行的主语（旧句子里的「工作流 X」现在由客户端渲染）");
eq(wordRt?.endedAt, "2026-01-01T00:00:04.200Z", "endedAt 原样回带：旧句子的「耗时 4.2s」是客户端从这两个字段现算的，服务端不预格式化");
eqJson(wordRt?.paths, goodReceipt.paths, "两张产物路径原样回带（旧句子把路径拼进文本，现在它们是画廊的图片锚点数组）");
eq(wordRt?.seedUsed, 777, "seedUsed 原样回带（回执卡写「seed 777」，不靠服务端那句话）");
store.appendReceipt("s-junkts", { ...goodReceipt, id: "j1", sessionId: "s-junkts", startedAt: "junk", endedAt: "junk" });
eq(store.listReceipts("s-junkts")[0]?.startedAt, "junk", "坏时间戳原样存、原样回带：旧句子在这里写「耗时 ?s」，现在由客户端渲染成 --:--，两边都不许伪造");
store.appendReceipt("s-nofile", { ...goodReceipt, id: "n1", sessionId: "s-nofile", count: 0, paths: [] });
eqJson(store.listReceipts("s-nofile")[0]?.paths, [], "0 产物时 paths 是空数组：卡片自己写「0 张」，不靠句尾兜底");
/* F-38 回归锁（一）：三个措辞导出必须从模块命名空间消失——谁加回来谁红。 */
const storeMod = await import("../lib/retry-store.js");
for (const gone of ["retrySuccessText", "retryFailureText", "RETRY_INJECT_PREFIX"]) {
	ok(!(gone in storeMod), `lib/retry-store.js 不再导出 ${gone}：会话文案的唯一来源是回执本身`);
}
const routeMod = await import("../lib/routes/retry.js");
ok(!("retryInjectText" in routeMod), "lib/routes/retry.js 不再导出措辞函数（结算时没有任何文案可拼）");
/* F-38 回归锁（二）：源码级禁令比运行期更硬——grep 不到就是没有。 */
const readSrc = (...parts) => readFileSync(join(import.meta.dirname, "..", ...parts), "utf8");
const RR_SRC = readSrc("lib", "routes", "retry.js");
const RS_SRC = readSrc("lib", "retry-store.js");
for (const banned of ["inject", "agents", "retrySuccessText", "retryFailureText", "RETRY_INJECT_PREFIX", "retryInjectText"]) {
	ok(!RR_SRC.includes(banned), `路由源码里连 "${banned}" 这个字面都不许出现（会话通道的入口整条不存在，注释里也不写，免得哪天被 grep 当成还在）`);
	ok(!RS_SRC.includes(banned), `lib/retry-store.js 源码里 "${banned}" 同样绝迹`);
}
ok(RR_SRC.includes("f3f07704") && RR_SRC.includes("F-38"), "路由源码里留着 F-38 的更正记录（带真机日志编号）：想把这个机制加回来的人得先读到它");
ok(RS_SRC.includes("f3f07704"), "lib/retry-store.js 里也留着同一条更正记录（t22 那句「不会以聊天消息出现」是错的，已就地更正）");

/* ---------- 5. 路由:状态码集合 + 回执形状 + 清种子 ---------- */
const routes = new Map();
const ctxOf = (agents) => ({ effect: (fn) => { fn(); }, get: (key) => (key === "agents" ? agents : undefined) });
const fakeRes = () => {
	const res = { statusCode: null, headers: null, text: "", writeHead(status, headers) { res.statusCode = status; res.headers = headers ?? {}; }, end(data) { res.text = data === undefined ? "" : String(data); } };
	return res;
};
const postReq = (body) => ({
	method: "POST",
	url: `${ROUTE_BASE}/retry`,
	[Symbol.asyncIterator]() {
		let sent = false;
		return {
			next: async () => {
				if (sent === true) return { done: true, value: undefined };
				sent = true;
				return { done: false, value: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)) };
			},
		};
	},
});

/* F-38 的陷阱假通道：路由要是再想去碰会话，这两条数组就会记下【每一次触碰】。
   get 记录「查过会话驱动」，deliver 记录「试图投递」。两条都必须一直是空的。 */
const attemptedDeliveries = [];
const channelTouches = [];
const agents = {
	get: (id) => {
		channelTouches.push(id);
		return { deliver: (msg) => { attemptedDeliveries.push({ id, msg }); } };
	},
};
let dispatched = [];
let busy = 0;
const routeStore = createRetryStore(freshDir("comfyui-retry-routes-"), { log: quietLog });
/* 回执是异步落地的(202 之后才跑完),所以这里排一个队列:等第 n 条落地再继续断言。
   先登记 waiter 再 POST,否则慢的 dispatch 会抢在等待者出现之前把回执丢掉。 */
const settledQueue = [];
let waiter = null;
const onSettled = (receipt) => {
	settledQueue.push(receipt);
	if (waiter !== null) {
		const wake = waiter;
		waiter = null;
		wake();
	}
};
const waitSettledCount = (n) => new Promise((resolve) => {
	const tick = () => {
		if (settledQueue.length >= n) {
			resolve(settledQueue[n - 1]);
			return;
		}
		waiter = tick;
	};
	tick();
});
registerRetryRoutes(
	ctxOf(agents),
	{ register: (r) => { routes.set(`${r.kind} ${r.path}`, r); } },
	{
		retryStore: routeStore,
		hasTool: (name) => name === "comfy_generate" || name === "comfy_video",
		busyRuns: () => busy,
		onSettled,
		dispatch: async ({ tool, args, sessionId, cwd, turnId, retryBatch }) => {
			dispatched.push({ tool, args, sessionId, cwd, turnId, retryBatch });
			if (gate !== null) await gate;
			if (args.prompt === "boom") throw new Error("上游炸了");
			return { workflow: "qwen2.1", kind: "image", files: ["C:\\tmp\\s-1\\image\\a.png", "C:\\tmp\\s-1\\image\\b.png"], fileSeeds: [777, 888] };
		},
	},
);
const retryRoute = routes.get(`exact ${ROUTE_BASE}/retry`);
const receiptsRoute = routes.get(`exact ${ROUTE_BASE}/receipts`);
ok(retryRoute !== undefined && retryRoute.kind === "exact", `注册了 exact ${ROUTE_BASE}/retry`);
ok(receiptsRoute !== undefined && receiptsRoute.kind === "exact", `注册了 exact ${ROUTE_BASE}/receipts`);

// 参数校验先于任何执行
const m405 = fakeRes();
await retryRoute.handler({ method: "GET", url: `${ROUTE_BASE}/retry` }, m405);
eq(m405.statusCode, 405, "GET /comfyui/retry → 405");
const mBadJson = fakeRes();
await retryRoute.handler(postReq("{ nope"), mBadJson);
eq(mBadJson.statusCode, 400, "坏 JSON → 400(readJsonBody 已作答)");
for (const bad of [{}, { sessionId: "" }, { sessionId: "s-9", mode: "nope" }, { sessionId: "s-9" }, { sessionId: "s-9", mode: 5 }, { sessionId: 7, mode: "same" }]) {
	const res = fakeRes();
	await retryRoute.handler(postReq(bad), res);
	eq(res.statusCode, 400, `POST ${JSON.stringify(bad)} → 400 bad-request(缺 sessionId / 未知 mode)`);
}
eq(JSON.parse(mBadJson.text).error !== undefined, true, "400 的响应体就是 { error } 形状(与其余路由同一族)");
const m404 = fakeRes();
await retryRoute.handler(postReq({ sessionId: "never-ran", turnId: "t1", mode: "same" }), m404);
eq(m404.statusCode, 404, "没有快照 → 404 no-last-call");
eq(JSON.parse(m404.text).error, "no-last-call", "404 的错误名逐字是 no-last-call");
const m404tool = fakeRes();
routeStore.noteLastCall(execOf("old-tool"), "comfy_removed", { prompt: "x" }, null);
await retryRoute.handler(postReq({ sessionId: "old-tool", turnId: "t1", mode: "same" }), m404tool);
eq(m404tool.statusCode, 404, "快照来自已被改名/下线的工具 → 也回 404(不猜工具名)");
/* m03265③：在飞计数不再把重抽挡成 409（嵌套重抽要能排队），所以这一击走到「有没有快照」那一步。 */
busy = 1;
const mBusy = fakeRes();
await retryRoute.handler(postReq({ sessionId: "s-2", turnId: "t1", mode: "same" }), mBusy);
eq(mBusy.statusCode, 404, "有在飞活儿也不再 409；没快照的会话仍 404（m03265③ 允许嵌套重抽排队）");
busy = 0;

// 正常路径:先落快照,再重放。gate 让 dispatch 停住,好把「202 之后、跑完之前」这段时间真实地
// 摆在那里 —— 没有它,路由自己的在飞表早在下一次 await 就清空了,409 那条就成了空断言。
let gate = null;
let releaseGate = null;
routeStore.noteLastCall(execOf("s-1"), "comfy_generate", { prompt: "一只猫", count: 2, seed: 12345, size: "1024x768", negative: "模糊" }, "D:\\work");
gate = new Promise((resolve) => { releaseGate = resolve; });
const ok202 = fakeRes();
await retryRoute.handler(postReq({ sessionId: "s-1", turnId: "turn-7", mode: "same" }), ok202);
eq(ok202.statusCode, 202, "重放已受理 → 202(跑完之前就不阻塞请求)");
eq(typeof JSON.parse(ok202.text).receiptId, "string", "202 带 receiptId(面板可以先把卡片挂上)");
ok(JSON.parse(ok202.text).accepted === true, "202 的 accepted=true");
const dup = fakeRes();
await retryRoute.handler(postReq({ sessionId: "s-1", turnId: "turn-8", mode: "same" }), dup);
eq(dup.statusCode, 202, "上一轮还在跑时再次重抽也受理（m03265③：嵌套重抽各拿一条回执，不再 409）");
releaseGate();
await waitSettledCount(2);
eq(dispatched.length, 2, "两次点击各跑一次 dispatch（嵌套重抽不丢）");
eq(dispatched[1].turnId, "turn-8", "第二击的回执归到点它时的回合");
eq(typeof dispatched[0].retryBatch, "string", "dispatch 拿到本击的 retryBatch 回执 id（客户端按它合并这次重抽的多个 attempt）");
ok(dispatched[0].retryBatch !== "" && dispatched[0].retryBatch !== dispatched[1].retryBatch, "每一击的 retryBatch 各不相同（两次重抽不会被并成一行）");
eq(dispatched[0].tool, "comfy_generate", "重放走的是快照里那个工具本身");
eq(dispatched[0].sessionId, "s-1", "dispatch 拿到原始会话 id(产物要落回同一个 tmp/<sessionId>)");
eq(dispatched[0].cwd, "D:\\work", "dispatch 拿到快照里的会话工作目录");
// F-34:归位信息的另一端 —— 路由把 turnId 一起交给 dispatch,index.js 把它标在重放 exec 上,
// runtime 的 bus 作业于是带 origin="retry" + 这个 turnId(客户端据此把图归到按了重抽的回合)。
eq(dispatched[0].turnId, "turn-7", "dispatch 也拿到本次重抽的 turnId(否则重放产物只能落到「当前回合」)");
ok(!("seed" in dispatched[0].args), "重放的 args 里没有 seed —— 这就是「同参数新种子」：runtime 没有钉住 seed 时自己按次抽");
eqJson(dispatched[0].args, { prompt: "一只猫", count: 2, size: "1024x768", negative: "模糊" }, "除 seed 外每个参数原样重放(同参数)");

const afterOk = fakeRes();
await receiptsRoute.handler({ method: "GET", url: `${ROUTE_BASE}/receipts?sessionId=s-1` }, afterOk);
eq(afterOk.statusCode, 200, "GET /comfyui/receipts?sessionId=s-1 → 200");
const got = JSON.parse(afterOk.text).receipts;
eq(got.length, 2, "两次嵌套重抽各一条回执（不合并）");
const rec = got.find((row) => row.turnId === "turn-7");
eqJson(Object.keys(rec), ["id", "sessionId", "turnId", "mode", "tool", "workflow", "kind", "count", "paths", "params", "seedUsed", "startedAt", "endedAt", "ok"], "回执字段就是契约那 14 个(客户端按名取,不猜)");
eq(rec.mode, "same", "mode 只有 same(改 prompt 的重抽留在对话层)");
eq(rec.turnId, "turn-7", "turnId 原样回带(客户端把回执挂在本回合末尾)");
eq(rec.workflow, "qwen2.1", "workflow = 实际选中的条目");
eq(rec.kind, "image", "kind = comfy kind");
eq(rec.count, 2, "count = 产物张数");
eqJson(rec.paths, ["C:\\tmp\\s-1\\image\\a.png", "C:\\tmp\\s-1\\image\\b.png"], "paths 是绝对路径、按生成顺序(画廊直接用它做图片锚点)");
eq(rec.seedUsed, 777, "seedUsed = 实际用掉的种子(取第一个产物的 fileSeeds)");
eq(rec.ok, true, "ok=true");
ok(typeof rec.startedAt === "string" && typeof rec.endedAt === "string"
	&& !Number.isNaN(Date.parse(rec.startedAt)) && !Number.isNaN(Date.parse(rec.endedAt))
	&& Date.parse(rec.endedAt) >= Date.parse(rec.startedAt),
"startedAt/endedAt 都是可解析的 ISO 时间且后不小于前(桩里跑得比毫秒还快,所以不能要求两者不同)");
eqJson(rec.params, { prompt: "一只猫", count: 2, size: "1024x768", negative: "模糊" }, "params 摘要是重放实际用的参数(已无 seed)");
/* F-38：跑完【不往会话里放任何东西】。这两条就是这次修复的靶心 —— 真机上那次投递把用户从没发过的
   话画成了右侧用户气泡（session f3f07704：seq 34 的 agent/inbox/spliced 在 seq 40 变成 user/message），
   模型下一轮读到「不必再调工具」就只去读图、不再发起新生成。所以上面那个假通道必须一次都没被碰过。 */
eq(attemptedDeliveries.length, 0, "跑完不投递任何会话内容(F-38)");
eq(channelTouches.length, 0, "路由全程没去查会话驱动通道(F-38)");
/* 结果只从回执出来：下面这些字段就是回执卡要渲染的全部内容，会话里不需要再出现一句话。 */
eq(rec.tool, "comfy_generate", "工具名在回执里(重放与排查要用)");
eq(rec.workflow, "qwen2.1", "工作流名在回执里(回执卡正文的来源)");
eq(rec.count, 2, "张数在回执里");
ok(rec.paths.length === 2 && rec.paths[0].includes("image"), "产物路径在回执里(画廊拿它当锚点)");
ok(typeof rec.endedAt === "string", "结束时间在回执里(耗时由客户端自己算)");
ok(!Object.keys(rec).some((key) => typeof rec[key] === "string" && rec[key].includes("已自动交付")), "回执里没有预拼好的句子(措辞不在服务端)");

/* ---------- 6. 失败路径 + 注入不可用 ---------- */
routeStore.noteLastCall(execOf("s-3"), "comfy_generate", { prompt: "boom" }, null);
const failRes = fakeRes();
await retryRoute.handler(postReq({ sessionId: "s-3", turnId: "t9", mode: "same" }), failRes);
eq(failRes.statusCode, 202, "重抽已受理(失败是跑出来才知道的 → 进回执,不返回状态码)");
const failReceipt = await waitSettledCount(3);
eq(failReceipt.ok, false, "失败也落一条 ok=false 的回执(画廊要显示失败卡片)");
eq(failReceipt.error, "上游炸了", "回执里带错误文本");
eqJson(failReceipt.paths, [], "失败回执没有产物");
/* 失败也不往会话里放话（F-38）：用户看到的就是画廊里那张失败回执卡，不需要一条他没发过的气泡。 */
eq(attemptedDeliveries.length, 0, "失败路径同样不投递任何会话内容(F-38)");
eq(channelTouches.length, 0, "失败路径同样没查会话驱动通道(F-38)");
const failGet = fakeRes();
await receiptsRoute.handler({ method: "GET", url: `${ROUTE_BASE}/receipts?sessionId=s-3` }, failGet);
eq(JSON.parse(failGet.text).receipts.length, 1, "失败回执同样可查");

// 会话通道【整个不存在】的版本：今天的正确行为是根本不去问
const closedTouches = [];
const closedRoutes = new Map();
let closedSettled = null;
let closedResolve = null;
const closedWait = new Promise((resolve) => { closedResolve = resolve; });
registerRetryRoutes(
	{ effect: (fn) => { fn(); }, get: (key) => { closedTouches.push(key); return undefined; } },
	{ register: (r) => { closedRoutes.set(r.path, r); } },
	{
		retryStore: (() => { const s = createRetryStore(freshDir("comfyui-retry-closed-"), { log: quietLog }); s.noteLastCall(execOf("gone"), "comfy_generate", { prompt: "hi" }, null); return s; })(),
		dispatch: async () => ({ workflow: "w", kind: "image", files: ["p1"], fileSeeds: [1] }),
		onSettled: (r) => { closedSettled = r; closedResolve(r); },
	},
);
await closedRoutes.get(`${ROUTE_BASE}/retry`).handler(postReq({ sessionId: "gone", turnId: "t", mode: "same" }), fakeRes());
await closedWait;
eq(closedSettled?.ok, true, "会话通道整个不存在 → 照样跑完并落回执(回执就是唯一输出)");
eq(closedTouches.length, 0, "路由连 ctx.get 都不问(F-38：「找不到会话驱动」这种事不可能再发生)");
// 会话通道就算坏掉（一查就抛）也不该被碰到：今天没有 try/catch，真去查就会让 settled reject、回执永远落不下来
const throwingRoutes = new Map();
let throwSettled = null;
let throwResolve = null;
const throwWait = new Promise((resolve) => { throwResolve = resolve; });
registerRetryRoutes(
	ctxOf({ get: () => ({ get: () => { throw new Error("宿主 inbox 不可用"); } }) }),
	{ register: (r) => { throwingRoutes.set(r.path, r); } },
	{
		retryStore: (() => { const s = createRetryStore(freshDir("comfyui-retry-throw-"), { log: quietLog }); s.noteLastCall(execOf("s-4"), "comfy_generate", { prompt: "hi" }, null); return s; })(),
		dispatch: async () => ({ workflow: "w", kind: "image", files: ["p1"], fileSeeds: [1] }),
		onSettled: (r) => { throwSettled = r; throwResolve(r); },
	},
);
await throwingRoutes.get(`${ROUTE_BASE}/retry`).handler(postReq({ sessionId: "s-4", turnId: "t", mode: "same" }), fakeRes());
await throwWait;
eq(throwSettled?.ok, true, "注入抛错 → 重抽仍是 ok=true(宿主不可用不算重抽失败)");

/* ---------- 7. 快照与运行侧的接缝(源码切片,防止哪天改散了) ---------- */
/* §4 已经定义了 readSrc / RR_SRC / RS_SRC：同一个模块里不能重复声明 const，这里只补剩下两份切片。 */
const RT_SRC = readSrc("lib", "runtime.js");
const IDX_SRC = readSrc("index.js");
ok(/export async function runComfyUI\(/.test(RT_SRC) && RT_SRC.includes("activeRunCount"), "runtime 暴露 activeRunCount(409 的第一道数据来源)");
ok(RT_SRC.includes("activeRuns.set(key") && RT_SRC.includes("finally"), "runtime 的在跑计数在 finally 里递减(抛错也不会漏计数,否则会话永远 409)");
ok(RR_SRC.includes("activeRunCount(retryKeyFor(sessionId)"), "路由默认 busyRuns 用同一个折叠键去问 runtime(会话 id 带分隔符时也能对上)");
eq(activeRunCount("no-such-session"), 0, "没在跑 → 0");
ok(IDX_SRC.includes("retryStore.noteLastCall(exec"), "index.js 在工具 execute 里落快照(每次 comfy_* 调用前)");
ok(IDX_SRC.includes("toolExecutors.set(tool.name, tool)") && IDX_SRC.includes("executor.execute(args, retryExec(sessionId, cwd, turnId, retryBatch))"), "重放复用同一个 tool.execute(没有第二套执行逻辑),且归位信息(turnId/retryBatch)随 exec 一起进去(F-34/m03265)");
ok(/function retryExec\(sessionId, cwd, turnId, retryBatch\)/.test(IDX_SRC) && IDX_SRC.includes("\t\tretryBatch,\n\t);"), "retryExec 把 turnId / retryBatch 转交 markReplayExec(归位标记只在 runtime 一处定义)");
/* 0.4.0 t24 (F-38)：注入通道已弃用 —— 宿主把 inject 的内容渲染成普通 user/message
   （宿主日志 session-f3f07704 seq 41 实证），用户会看到「自己发了一条消息」，且那句
   「不必再调工具」还把模型劝退过。所以 inject 清单必须回到三项；上面 §5 的假 agents
   通道保留，用于证明路由即使拿到 ctx.agents 也不再碰它。 */
ok(IDX_SRC.includes("export const inject = [\"llm\", \"attachments\", \"tools\"]"), "插件静态注入声明不再含 agents(直跑重抽改成纯回执,不碰会话通道)");
ok(!IDX_SRC.includes("\"agents\"]"), "inject 清单里不许残留 agents(t24 起零会话注入)");
ok(IDX_SRC.includes("createRetryStore(join(storeDirFor(dataPlan.dir), RETRY_DIR_NAME))"), "快照落在数据目录的 store/retry/ 下（0.9.5 #19 的新落点）");
/* 这条钉原先写的是「快照落在 bundle 的 store/ 下」——那正是 #19 要修掉的落点：包目录会被宿主更新整目录替换
   （真机 profile 的 pnpm 装卸日志实证），写在那里的用户数据随升级蒸发。「不在 tmp/、不在 sessions/」这半条意图原样保留。 */
ok(!IDX_SRC.includes("createRetryStore(join(BUNDLE_DIR") && !IDX_SRC.includes("createRetryStore(join(TMP_ROOT") && !IDX_SRC.includes("createRetryStore(join(SESSIONS_ROOT"), "快照不指包目录、不指 tmp/、不指 sessions/（tmp/ 每次重载整根清空、sessions/ 会被资产扫描扫成画廊行）");
const RT_IMPORT = RR_SRC.includes("from \"../runtime.js\"");
ok(RT_IMPORT, "路由直接依赖 runtime 的计数(不是自己数 SSE 事件)");

/* ---------- 8. receipts 路由的入参容错 ---------- */
const r400 = fakeRes();
await receiptsRoute.handler({ method: "GET", url: `${ROUTE_BASE}/receipts` }, r400);
eq(r400.statusCode, 400, "GET /comfyui/receipts 缺 sessionId → 400");
const rEmpty = fakeRes();
await receiptsRoute.handler({ method: "GET", url: `${ROUTE_BASE}/receipts?sessionId=nobody` }, rEmpty);
eq(rEmpty.statusCode, 200, "没有档案的会话 → 200 空列表(面板每次渲染都要问,不该 404)");
eqJson(JSON.parse(rEmpty.text), { receipts: [] }, "空档案的形状是 { receipts: [] }");
const r405 = fakeRes();
await receiptsRoute.handler({ method: "POST", url: `${ROUTE_BASE}/receipts` }, r405);
eq(r405.statusCode, 405, "POST /comfyui/receipts → 405(回执只能由插件写)");
// 折叠键相同的两个写法读到同一份档案
routeStore.noteLastCall(execOf("weird/id"), "comfy_generate", { prompt: "x" }, null);
const w1 = fakeRes();
await receiptsRoute.handler({ method: "GET", url: `${ROUTE_BASE}/receipts?sessionId=weird%2Fid` }, w1);
eq(w1.statusCode, 200, "带分隔符的会话 id 查询不 500");
eqJson(JSON.parse(w1.text), { receipts: [] }, "同一个会话的两种写法指向同一份档案(键折叠一致)");
ok(readFileSync(join(routeStore.dir, "weird_id.json"), "utf8").includes("weird/id"), "档案名是折叠后的键,内容里存原始 id(读回注入用得上)");

mkdirSync(join(storeDir, "nested-check"), { recursive: true });
eq(store.listReceipts("../../etc").length, 0, "拿 ../../etc 当 sessionId 也只会去读折叠后的名字,不会越出 store/retry/");

/* ---------- 9. turnId 数字也收:宿主回合 id 是数字,归位信息不能被静默丢掉 ---------- */
routeStore.noteLastCall(execOf("s-num"), "comfy_generate", { prompt: "数字回合" }, null);
const numRes = fakeRes();
await retryRoute.handler(postReq({ sessionId: "s-num", turnId: 42, mode: "same" }), numRes);
eq(numRes.statusCode, 202, "数字 turnId 也受理(不因类型不符而丢掉归位信息)");
let numReceipt = null;
for (let i = 0; i < 500 && numReceipt === null; i += 1) {
	const listed = routeStore.listReceipts("s-num");
	if (listed.length > 0) numReceipt = listed[0];
	else await new Promise((resolve) => setTimeout(resolve, 2));
}
eq(numReceipt?.turnId, "42", "数字 turnId 归一成字符串回带(客户端两侧都按字符串比对)");
const numDispatch = dispatched.find((d) => d.sessionId === "s-num");
eq(numDispatch?.turnId, "42", "归一后的字符串 turnId 也交给 dispatch(回执与 bus 作业用的是同一个值)");

/* ---------- 10. F-34 作业归属 + F-33 逐张落盘(runtime 侧接缝) ---------- */
// 归属字段:工具路径没有 turnId(宿主不给),重放路径有 —— origin 就是这两条路径的分界。
// 0.5.0 (t4) 同一折叠里多两个键:callId / toolName —— 工具路径既然拿不到 turnId,客户端就只能靠
// callId 把作业挂回会话流里那张工具卡(聊天事件里同一条 callId 旁边就带着 turn)。
eqJson(busJobAttribution(execOf("s-1")), { sessionId: "s-1", turnId: "", origin: "tool", callId: "", toolName: "", retryBatch: "" }, "普通工具 exec → sessionId 有值、turnId 空串、origin=tool、callId/toolName/retryBatch 空串(不编造)");
eqJson(busJobAttribution(markReplayExec(execOf("s-1"), "turn-7")), { sessionId: "s-1", turnId: "turn-7", origin: "retry", callId: "", toolName: "", retryBatch: "" }, "被 markReplayExec 标记的 exec → origin=retry 且带那个 turnId");
eqJson(busJobAttribution(markReplayExec(execOf("s-1"), null)), { sessionId: "s-1", turnId: "", origin: "retry", callId: "", toolName: "", retryBatch: "" }, "重抽但没带 turnId → 仍然 origin=retry,turnId 退回空串(归位信息缺一样也不能编)");
eqJson(busJobAttribution(execOf("weird/id")), { sessionId: "weird_id", turnId: "", origin: "tool", callId: "", toolName: "", retryBatch: "" }, "sessionId 用 lib/assets.js 同一个折叠规则(作业能对上 tmp/<sessionId> 目录)");
eqJson(busJobAttribution(undefined), { sessionId: "unknown", turnId: "", origin: "tool", callId: "", toolName: "", retryBatch: "" }, "exec 缺失也不抛:归属退化成 unknown/tool(进度流不能因归位失败而断)");
/* 0.5.0 新增两键的正身:工具 exec 带 callId/name 就得原样出来(数字 callId 归一成字符串,客户端按字符串比)。 */
eqJson(busJobAttribution({ ...execOf("s-1"), callId: 907, name: "comfy_generate" }), { sessionId: "s-1", turnId: "", origin: "tool", callId: "907", toolName: "comfy_generate", retryBatch: "" }, "0.5.0:工具 exec 的 callId/name 进归属(内联画廊按 callId 把作业挂回那张工具卡)");
eq(busJobAttribution({ agent: { session: { id: "s-1" } }, rootCallId: "root-3", name: "comfy_edit" }).callId, "root-3", "0.5.0:没有 callId 就退到 rootCallId —— 嵌套跑出来的作业仍归到用户看得见的那张根工具卡");
eqJson(busJobAttribution({ agent: { session: { id: "s-1" } }, callId: "c-1", rootCallId: "root-3" }).callId, "c-1", "0.5.0:callId 优先自己的、其次根");
eqJson(busJobAttribution({ agent: { session: { id: "s-1" } }, name: 42 }).toolName, "", "0.5.0:name 非字符串 → toolName 空串(不拿脏值当名字画)");
// 重放那条路【不带】callId/toolName(index.js 的 retryExec 是站出来的替身 exec,没有工具调用身份):
// 所以内联画廊对重抽轮只能按 turnId + 时间聚类归轮。这两条钉的是「不能假装 callId 覆盖重抽」。
const replayAttribution = busJobAttribution(markReplayExec(execOf("s-1"), "turn-7"));
eqJson(replayAttribution.callId, "", "0.5.0:重放的站出 exec 不带 callId → 空串");
eqJson(replayAttribution.toolName, "", "0.5.0:也不带 toolName → 空串,重抽轮归轮只能靠 turnId(不能假装 callId 覆盖重抽)");
ok(busJobAttribution(execOf("s-1")) !== undefined && JSON.stringify(busJobAttribution(execOf("s-2"))).includes("\"origin\""), "归属对象一定带 origin 键(SSE 消费方可以无条件读它)");
ok(JSON.stringify(busJobAttribution(execOf("s-2"))).includes("\"callId\"") && JSON.stringify(busJobAttribution(execOf("s-2"))).includes("\"toolName\""), "0.5.0:callId/toolName 与 origin 一样是无条件存在的键(客户端不用判有没有)");
// 源码接缝:三个字段真的进的是那条 bus 记录,并且 SSE 载荷原样带出去
ok(RT_SRC.includes("...busJobAttribution(exec),"), "busJob 字面量里展开 busJobAttribution(exec)(id/workflow/kind/label 之外就是归属那组键)");
// 0.5.0:函数体里多了一段裁决注释(§3.4 为什么是 callId 而不是 turnId),把 sessionIdOf 离签名的距离
// 拉长了。这条钉的是「sessionId 必须取 sessionIdOf(exec)」这层语义,不是注释长度 —— 窗口跟着放宽,
// 语义不变(仍然要求签名之后不远处就是 sessionIdOf)。
ok(/export function busJobAttribution\(exec\)[\s\S]{0,1400}sessionId: sessionIdOf\(exec\)/.test(RT_SRC), "sessionId 取 sessionIdOf(exec)(与会话目录同一个来源)");
ok(/origin: replay === undefined \? "tool" : "retry"/.test(RT_SRC), "origin 只有 tool/retry 两个取值,判据就是重放标记");
ok(RT_SRC.includes("turnId: typeof turnId === \"string\" ? turnId : \"\"") && RT_SRC.includes("retryBatch: typeof retryBatch === \"string\" ? retryBatch : \"\""), "markReplayExec 把 turnId / retryBatch 归一成字符串再挂上(数字回合 id 不会带进 SSE)");
ok(RT_SRC.includes("export const REPLAY_MARKER = "), "标记键由 runtime 导出,index.js 不自定义字段名");
ok(IDX_SRC.includes("retryExec(sessionId, cwd, turnId, retryBatch)") && IDX_SRC.includes("markReplayExec("), "index.js 的 retryExec 用 runtime 的标记函数带上路由给的 turnId / retryBatch");
ok(RR_SRC.includes("turnId: turnId ?? \"\"") && RR_SRC.includes("retryBatch: receiptId"), "路由把已解析的 turnId 与本击回执 id（retryBatch）交给 dispatch");
const statusSrc = readSrc("lib", "routes", "status.js");
ok(statusSrc.includes("bus.snapshot()"), "SSE/快照路由直接吐 bus.snapshot()(新增字段无需改路由就能读到)");
ok(statusSrc.includes(`${ROUTE_BASE}/jobs`) || statusSrc.includes("/jobs"), "GET /comfyui/jobs 存在(一次性快照同一份载荷)");
// F-33:每张产物落盘即发布,不等 bus.finish
const publishCalls = (RT_SRC.match(/publishLandedFiles\(bus, busJob\.id, files\)/g) ?? []).length;
eq(publishCalls, 4, "四类产物(image/video/audio/latent)每条落地循环都调 publishLandedFiles —— 运行中就有图");
ok(/export function publishLandedFiles\(bus, jobId, files\)[\s\S]{0,220}files: files\.slice\(\)/.test(RT_SRC), "publishLandedFiles 发布的是数组副本(客户端按引用比对也能看到增长)");
ok(RT_SRC.includes('bus.finish(busJob.id, { state: "done"') && /bus\.finish\(busJob\.id, \{ state: "done"[\s\S]{0,200}files \}/.test(RT_SRC), "bus.finish 仍然带完整 files 与原 state/value/max 语义(收尾不变)");
ok(/bus\.update\(jobId, \{\s*state: "running",\s*value:/.test(RT_SRC), "progress 事件的 state/value/max/stage 补丁仍在(F-33 加的是 files,没有替换掉进度)")
ok(RT_SRC.includes('bus.update(jobId, { state: "running", stage:'), "executing 事件的 stage 补丁仍在")
ok(RT_SRC.includes("bus.update(busJob.id, { promptId })"), "promptId 仍然上报(取消按钮靠它,不能被本次改动挤掉)")
const busUpdates = (RT_SRC.match(/bus\.update\(/g) ?? []).length;
ok(busUpdates >= 4, `运行中进度更新至少 4 处(实测 ${busUpdates}:progress/executing/promptId + publishLandedFiles)`);
// 发布函数本身:没有 bus.update 时静默跳过,有则只发 files(不夹带别的字段)
let busPatches = [];
publishLandedFiles({ update: (id, patch) => busPatches.push([id, patch]) }, "job-1", ["a.png", "b.png"]);
eqJson(busPatches, [["job-1", { files: ["a.png", "b.png"] }]], "publishLandedFiles 只发 { files } 补丁(不覆盖 state/value)");
eq(busPatches[0][1].files === undefined, false, "补丁里就是 files 键");
const srcArr = ["x.png"];
publishLandedFiles({ update: (_id, patch) => ok(patch.files !== srcArr, "发布的是副本,不是原数组引用") }, "job-2", srcArr);
publishLandedFiles(null, "job-3", ["y.png"]);
publishLandedFiles({}, "job-4", ["z.png"]);
ok(true, "bus 缺失/没有 update 时 publishLandedFiles 不抛(落盘成功不该被进度通道拖垮)");

// F-35:本轮第几张 / 共几张 —— 客户端要在生成中按格数铺骨架,而不是等作业一条条冒出来
ok(RT_SRC.includes("attempt: { index: attemptIndex, total: attemptTotal },"), "busJob 字面量里带 attempt{index,total}(与归属三件套并列的轮次元数据)");
ok(/attemptIndex\s*=\s*1,\s*attemptTotal\s*=\s*1/.test(RT_SRC), "runAttempt 的两个入参有默认值(单抽卡路径不必改调用方)");
ok(RT_SRC.includes("attemptIndex: attempt,") && RT_SRC.includes("attemptTotal: count,"), "调度处把 1-based 的 attempt 与本轮 count 线程化进去(index 从 1 起,total = 本轮 count)");
eq((RT_SRC.match(/attempt: \{ index:/g) ?? []).length, 1, "attempt{index,total} 只在作业创建处写一次(不在补丁里重复)");
// 骨架语义:index 与 seed sidecar 的「第 N 张」同一个 1-based 序号,客户端的第 N 格与第 N 张产物对得上
ok(RT_SRC.includes("writeArtifactSidecars(state, outcome, attempt, fullParams)") && RT_SRC.includes("attemptIndex: attempt,"), "同一个 attempt 序号既进 sidecar 也进作业(格子与归档同一套编号)");

// 端到端:把 index.js 的真 bus 与 runtime 的归属/落盘/轮次函数接起来,断言 SSE 订阅者真的读到这些
const liveBus = createJobBus();
const seenSnaps = [];
const unsubscribe = liveBus.subscribe((snap) => seenSnaps.push(snap.map((job) => ({ id: job.id, sessionId: job.sessionId, turnId: job.turnId, origin: job.origin, attempt: job.attempt, state: job.state, value: job.value, max: job.max, files: job.files }))));
const jobShape = (id, exec, startedAt, attemptIndex = 1, attemptTotal = 1) => ({
	id,
	promptId: "",
	workflow: "krea2-t2i",
	kind: "image",
	label: "一只猫",
	attempt: { index: attemptIndex, total: attemptTotal },
	...busJobAttribution(exec),
	state: "queued",
	value: 0,
	max: 0,
	stage: "",
	startedAt,
	endedAt: 0,
	files: [],
	error: "",
});
liveBus.start(jobShape("job-replay", markReplayExec(execOf("s-live"), "turn-3"), 1_000, 1, 3));
eqJson(seenSnaps.at(-1)[0], { id: "job-replay", sessionId: "s-live", turnId: "turn-3", origin: "retry", attempt: { index: 1, total: 3 }, state: "queued", value: 0, max: 0, files: [] }, "重放作业的载荷里就带 sessionId/turnId/origin 与本轮第几张(SSE 消费方不用猜)");
liveBus.start(jobShape("job-tool", execOf("s-live"), 1_001));
eqJson([seenSnaps.at(-1)[1].origin, seenSnaps.at(-1)[1].turnId], ["tool", ""], "同会话的工具路径作业:origin=tool、turnId 空串(宿主没给就是空,不编)");
eqJson(seenSnaps.at(-1)[1].attempt, { index: 1, total: 1 }, "单抽卡轮次就是 1/1(count 缺省时也有一对可读的数,客户端不必判空)");
liveBus.start(jobShape("job-other", execOf("s-B"), 1_002, 2, 3));
eqJson(liveBus.snapshot().map((job) => `${job.sessionId}:${job.origin}:${job.attempt.index}/${job.attempt.total}`), ["s-live:retry:1/3", "s-live:tool:1/1", "s-B:tool:2/3"], "同一条流上不同会话、不同轮次的作业能分清 —— 跨会话串图与骨架错位都源于载荷里没有这些信息");
publishLandedFiles(liveBus, "job-replay", ["C:\\tmp\\s-live\\image\\a.png"]);
publishLandedFiles(liveBus, "job-replay", ["C:\\tmp\\s-live\\image\\a.png", "C:\\tmp\\s-live\\image\\b.png"]);
const midSnap = seenSnaps.at(-1).find((job) => job.id === "job-replay");
eqJson(midSnap.files, ["C:\\tmp\\s-live\\image\\a.png", "C:\\tmp\\s-live\\image\\b.png"], "作业没结束就有了两张落盘图可推(F-33:生成中就能看到图)");
eq(midSnap.state, "queued", "逐张 files 发布不碰 state");
eqJson(midSnap.attempt, { index: 1, total: 3 }, "逐张发布也不碰轮次字段(客户端据此知道这一轮共 3 格,先铺骨架再填图)");
liveBus.update("job-replay", { state: "running", value: 3, max: 10 });
publishLandedFiles(liveBus, "job-replay", ["C:\\tmp\\s-live\\image\\a.png", "C:\\tmp\\s-live\\image\\b.png", "C:\\tmp\\s-live\\image\\c.png"]);
const runningSnap = seenSnaps.at(-1).find((job) => job.id === "job-replay");
eqJson([runningSnap.state, runningSnap.value, runningSnap.max, runningSnap.files.length], ["running", 3, 10, 3], "进度与文件列表各自独立增长:运行中的补丁互不覆盖");
liveBus.finish("job-replay", { state: "done", value: 10, max: 10, files: ["C:\\tmp\\s-live\\image\\a.png", "C:\\tmp\\s-live\\image\\b.png", "C:\\tmp\\s-live\\image\\c.png"] });
const doneSnap = seenSnaps.at(-1).find((job) => job.id === "job-replay");
eqJson([doneSnap.state, doneSnap.value, doneSnap.max, doneSnap.files.length], ["done", 10, 10, 3], "bus.finish 的完整 files 与原 state/value/max 语义不变");
eqJson([doneSnap.sessionId, doneSnap.turnId, doneSnap.origin], ["s-live", "turn-3", "retry"], "finish 之后归属三件套仍在(回合归位信息不会在收尾时丢)");
eqJson(doneSnap.attempt, { index: 1, total: 3 }, "finish 之后轮次字段仍在(F-35:客户端按 total 铺的格子在收尾时不会突然失去依据)");
eqJson(liveBus.snapshot().map((job) => job.id), ["job-replay", "job-tool", "job-other"], "snapshot 仍按 startedAt 排序且带着全部在档作业(finish 后也还在 12s 保留窗口内)");
unsubscribe();

for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
console.log(`${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
console.log("ALL PASS");
