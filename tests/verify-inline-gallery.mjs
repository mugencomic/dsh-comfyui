#!/usr/bin/env node
/* dsh-comfyui 0.5.0 t4 —— 内联画廊（A2）的离线断言。
 *
 * 覆盖三件事，正好对着用户 m00003 需求② 的三个症状：
 *   1) 回合【一开始】就在会话流里出现那一格（占位格先长出来，SSE 到了逐张顶格）；
 *   2) composer dock 在 dialog 下不再出产物窗格（源码级钉，因为这里没有 DOM）；
 *   3) 重抽那一轮只看得到本轮的文件，上一轮的图不混进来（截图 2 那个 bug）。
 *
 * 手法跟 tests/live_strip_fixture_test.cjs 一致：把 client/index.js 里那段
 * 「0.3.0 live-draw helpers（pure, DOM-free）」整块 new Function 出来直接调纯函数；
 * 涉及 React/DOM 的部分（渲染器、注册）只能钉源码形状，真机呈现归 T6（docs §5 的选择器清单）。
 * 宿主契约的每条雷区（docs/0.5.0-host-contract.md §3.3 L1-L8）都在这里钉一遍，
 * 因为它们全是「跑起来才炸、且炸掉整个会话渲染」的那种。
 *
 * 0.8.6 t5（用户 m00001 需求② + ④ 的客户端这一半）加的是 §5.7 那一节：
 *   · 这一格的格子来源升成【三路】——实时作业 + 实时产物带 + 这一回合的持久事实账本（inlineArtifactLedger），
 *     于是产物带窗口到点不再逐张出局（旧窗口 10 分钟，0.9.4 I-c 起 25 分钟；症状：生成时在格子里、十几分钟后一张一张「掉到会话底部」）；
 *     实时带/托盘那侧仍旧按 LIVE_ARTIFACT_WINDOW_MS 活衰减，merge 本体一字未改（对照断言钉着）。
 *   · 事实表（path→副本事实）从前每会话只取一次 ⇒ 本页刚出的文件查不到副本 ⇒ 显示与拖拽都落到原图；
 *     现在跟着「这一轮的文件集合」重取（带去抖，仍旧只有一处请求），并钉死「副本没就绪就不许拖」。
 *   · 去重契约（同一路径归最早认领的回合）与回合尾那条「本回合产物」行不变，原样钉住。
 */
import fs from "node:fs";
import path from "node:path";
import url from "node:url";

const here = path.dirname(url.fileURLToPath(import.meta.url));
const clientPath = path.join(here, "..", "client", "index.js");
const clientSrc = fs.readFileSync(clientPath, "utf8");
const lines = clientSrc.split(/\r?\n/);

let pass = 0;
const failures = [];
const ok = (cond, msg) => {
	if (cond === true) pass += 1;
	else failures.push(msg);
};
const eq = (got, want, msg) => ok(got === want, `${msg} — 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
const eqJson = (got, want, msg) => ok(JSON.stringify(got) === JSON.stringify(want), `${msg} — 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
const section = (title) => console.log(`\n--- ${title} ---`);

/* ---------- 0. 把那段纯函数块取出来 ---------- */
const blockStart = clientSrc.indexOf("/* ---- 0.3.0 live-draw helpers");
const blockEnd = clientSrc.indexOf("/* ---- /live-draw helpers ---- */");
ok(blockStart >= 0 && blockEnd > blockStart, "client/index.js 里那段 live-draw helpers 块有起止标记（测试靠它取块）");
const block = clientSrc.slice(blockStart, blockEnd);
const H = new Function(
	`${block}
	return { GALLERY_NODE_KIND, GALLERY_TOOL_NAMES, GALLERY_TOOL_LABELS, GALLERY_ANCHOR_OFFSET, INLINE_ROUND_GAP_MS, INLINE_SCOPE_SLACK_MS,
		PLACEHOLDER_MAX, tileSlotsOf, galleryInit, galleryEventTurn, galleryChunkTool, galleryFold, galleryNodeValue, comfyGalleryDefinition,
		inlineSourceOf, inlineSourceInTurn, inlineCluster, inlineRoundsFor,
		claimInlineGalleryTurn, releaseInlineGalleryTurn, hasInlineGalleryTurn, subscribeInlineGalleryTurns, inlineGalleryVersionOf,
		inlineGalleryShownFiles, publishInlineGalleryShown, inlineGalleryRoundFiles,
		setInlineGalleryRegistered, inlineGalleryReady,
		// 0.8.6 t5（需求②/④）：回合的持久事实账本 + 副本就绪才可拖 —— 同块里的新纯函数，本套件真求值。
		INLINE_LEDGER_CAP, INLINE_LEDGER_ROWS_MAX, INLINE_FACTS_DEBOUNCE_MS, INLINE_THUMB_PENDING_NOTE,
		inlineLedgerRowOf, inlineLedgerApply, inlineLedgerRowsFor, inlineTileDragBlockOf,
		assetThumbFactsMapOf, assetThumbFactsOf, assetItemWithThumbFacts, assetThumbSrcOf, assetDisplaySrcOf };`,
)();

/* ---------- 1. Definition 的宿主契约（备忘录 §3.3 的雷区，一条条钉） ---------- */
section("1. Definition 契约 / 雷区 L1-L8");
const def = H.comfyGalleryDefinition();
eq(def.kind, "comfyui-gallery", "Definition kind 就是裁决里那个（docs/0.5.0-host-contract.md §3）");
eq(def.target, "chat", "L6：target 必须是 chat —— 挂到会话流而不是别的 target");
ok(typeof def.match === "function" && typeof def.start === "function" && typeof def.update === "function", "match/start/update 都在");
ok(typeof def.buildLocationData === "function" && typeof def.buildViewNode === "function", "buildLocationData/buildViewNode 都在");

const T0 = 1_737_000_000_000;
const ev = (type, data, seq, time) => ({ type, data, seq, time });
const turnStart = ev("turn/start", { turn: 7 }, 100, T0);
const turnEnd = ev("turn/end", { turn: 7 }, 130, T0 + 9000);
const chunkGen = ev("assistant/live-chunk", { turn: 7, chunk: { type: "tool-call-delta", name: "comfy_generate" } }, 103, T0 + 500);
const callGen = ev("tool/call", { turn: 7, callId: 907, name: "comfy_generate", arguments: '{"prompt":"a cat"}', step: 1 }, 104, T0 + 800);
const callVid = ev("tool/call", { turn: 7, callId: 911, name: "comfy_video", arguments: "{}" }, 105, T0 + 900);
const callOther = ev("tool/call", { turn: 7, callId: 912, name: "web_search", arguments: "{}" }, 106, T0 + 950);
const chunkOther = ev("assistant/live-chunk", { turn: 7, chunk: { type: "tool-call-delta", name: "web_search" } }, 107, T0 + 960);
const assistantMsg = ev("assistant/message", { turn: 7, content: "hi" }, 108, T0 + 970);

// L2：能匹配的 Match 一律 role:"start"。历史窗口会从回合中间开始喂事件，首条 Match 若不是 start，
// 之后真的 turn/start 会撞 `received an update before its start Match`（CONV:2877/2961）。
for (const e of [turnStart, turnEnd, callGen, callVid, chunkGen]) {
	const m = def.match(e);
	ok(m !== null && typeof m === "object", `match 认得 ${e.type}（数据齐全时）`);
	if (m !== null && typeof m === "object") {
		eq(m.role, "start", `L2：${e.type} 的 Match 只能是 role:"start"（不认 update）`);
		eq(m.id, "7", `Match.id 用回合号做 Context id（同一回合的 ComfyUI 事件折叠成同一个 Context）`);
	}
}
// 回合的 Context 会为任何 turn/start 存在（否则后来的生成事件无处挂靠），但【不产媒体的工具】不会
// 往里塞 comfy 条目 ⇒ 折叠后 nodeValue 仍是 null ⇒ 纯文本 / 别的插件的回合不多一块容器。
ok(def.match(callOther) !== null, "tool/call 这一类事件本身要匹配（回合 Context 得先存在，后来的生成事件才挂得上）");
eqJson(H.galleryFold(H.galleryFold(H.galleryInit(), turnStart), callOther).comfy, [], "不产媒体的工具（web_search）折叠不进 comfy 清单");
eq(H.galleryNodeValue(H.galleryFold(H.galleryFold(H.galleryInit(), turnStart), callOther)), null, "只有 web_search 的回合不出节点 —— 纯文本/别的插件的回合不多一块容器");
eq(def.match(chunkOther), null, "流式里非 ComfyUI 的 tool-call-delta 不匹配（不认名字的 chunk 不为它花 Context）");
eq(def.match(assistantMsg), null, "assistant/message 不匹配（不在那四类里）");
eq(def.match(ev("tool/call", { callId: 5, name: "comfy_generate" }, 110, T0)), null, "没有回合号的事件不匹配（buildLocationData 要非负整数 turn，L8）");
eq(def.match(ev("turn/start", { turn: -1 }, 111, T0)), null, "负回合号不匹配");
eq(def.match(ev("turn/start", {}, 112, T0)), null, "turn 缺失不匹配");
eq(def.match(ev("assistant/live-chunk", { turn: 7, chunk: { type: "text-delta", text: "x" } }, 113, T0)), null, "非 tool-call-delta 的 chunk 不匹配");

// L4：start/update 必须返回对象（requireState 拿到非对象直接抛）。
const ctx = { key: "ctx-1", id: "7", state: undefined, start: undefined, matches: [] };
const s0 = def.start(ctx, { event: turnStart });
ok(s0 !== null && typeof s0 === "object", "L4：start 返回对象");
const sJunk = def.start(ctx, { event: { type: "weird", data: null } });
ok(sJunk !== null && typeof sJunk === "object", "L4：连喂进一个不像样的事件也不抛、仍返回对象（会话渲染不能被 Definition 打死）");
eqJson(sJunk, H.galleryInit(), "脏事件折叠回初始状态（不编造 turn）");

// 折叠：先流式认出工具名，再 tool/call 升级成带 callId 的同一条（不追加第二条 ⇒ 不会出两个标题）。
const folded = H.galleryFold(H.galleryFold(H.galleryInit(), chunkGen), callGen);
const comfyBrief = (rows) => rows.map(({ callId, name }) => ({ callId, name }));
eqJson(comfyBrief(folded.comfy), [{ callId: "907", name: "comfy_generate" }], "tool-call-delta 先落名字、真 tool/call 落地就原地升级（同一次生成只有一个标题）");
ok(folded.comfy.every((row) => Number.isFinite(row.when) && row.when > 0), "每条 comfy 条目都带 when（m03265①：失败调用被后一轮取代的判据）");
const foldedDup = H.galleryFold(folded, callGen);
eq(foldedDup.comfy.length, 1, "同一 callId 重复投不会追加第二条（宿主重放/断线重连同一事件会再来一次）");
const foldedSecond = H.galleryFold(folded, callVid);
eqJson(foldedSecond.comfy.map((row) => row.callId), ["907", "911"], "同回合里两次生成 = 两条 comfy（一轮一格，各自成轮）");
const foldedClosed = H.galleryFold(folded, turnEnd);
eq(foldedClosed.closed, true, "turn/end 把回合标成已关闭");
eq(foldedClosed.endedAt, T0 + 9000, "turn/end 带上收尾时间（时间带兜底要用）");
// 「回合一开始就有画廊」：只有 tool-call-delta（连 callId 都还没有）就该出 comfy 条目。
const earliest = H.galleryFold(H.galleryInit(), chunkGen);
eqJson(comfyBrief(earliest.comfy), [{ callId: "", name: "comfy_generate" }], "最早信号（tool-call-delta 带 chunk.name）就能建轮 —— 不用等参数流完");
eq(H.galleryNodeValue(earliest) === null ? "无" : "有", "有", "只有占位工具名、连产物都没有时也要出节点（这就是需求② 的『一开始就生成』）");
eq(H.galleryNodeValue(H.galleryInit()), null, "没有 ComfyUI 生成工具的回合：不出节点");
ok(H.galleryNodeValue({ turn: 7, anchorSeq: 100, startedAt: T0, endedAt: null, closed: false, comfy: [] }) === null, "comfy 空 ⇒ 交 null（纯文本回合不多一块）");

// 回放确定性：宿主重放一个 Context 是先 start(matches[0]) 再逐条 update（CONV:2965/2971），
// 同一串事件必须折叠出同一个 state，否则历史窗口里的画廊会跟当时的不一致。
const seqAll = [turnStart, chunkGen, callGen, callVid, turnEnd];
const foldViaStart = seqAll.reduce((state, event) => H.galleryFold(state, event), H.galleryInit());
const viaStartThenUpdate = seqAll
	.slice(1)
	.reduce((state, event) => def.update({ state }, { event }), def.start({ state: undefined }, { event: seqAll[0] }));
eqJson(viaStartThenUpdate, foldViaStart, "start+update 折叠 == 直接折叠（宿主重放 Context 时状态不会漂移）");
// 从回合中间开始喂（历史窗口）也必须能折叠 —— 因为每条 Match 都是 start（L2 的意义就在这）。
const midWindow = seqAll.slice(2).reduce((state, event) => def.update({ state }, { event }), def.start({ state: undefined }, { event: seqAll[2] }));
eq(midWindow.turn, 7, "历史窗口从回合中间开始喂：turn 仍取自事件（不会因为没有 turn/start 而丢回合）");
eq(midWindow.comfy.length, 2, "历史窗口里两次生成都在（tool/call 直接建条目）");

// L8：buildLocationData 的 key 必须等于 Definition kind、kind 必须等于 scope、turn 非负整数。
const loc = def.buildLocationData({ state: foldViaStart }, "turn");
eq(loc === null ? "null" : "obj", "obj", "有 ComfyUI 生成的回合要交 turn location 数据");
eqJson({ kind: loc.kind, key: loc.key, turn: loc.turn }, { kind: "turn", key: H.GALLERY_NODE_KIND, turn: 7 }, "L8：kind=scope(turn)、key=Definition kind、turn 是非负整数");
eq(def.buildLocationData({ state: foldViaStart }, "exchange"), null, "只申报 turn scope（别的 scope 交 null）");
eq(def.buildLocationData({ state: H.galleryInit() }, "turn"), null, "没有生成工具的回合交 null location 数据");
eq(loc.value.anchorSeq, 103, "anchor 基准 = 第一条 comfy 证据（tool-call-delta，seq 103）的 seq —— 一定在 user/message 之后");
eq(loc.value.turn, 7, "location 数据带回合号（渲染器按它归轮）");

// L1/L5：buildViewNode。location 用宿主真实形状：{kind:"turn", turn:{turn, data: MutableLocationDataStore}}，
// 数据表挂在 location.turn.data 上，data.get(kind) 直接返回发布时的 value（CONV:1941-1998 / CHAT:10666）。
const turnLoc = (value) => ({ kind: "turn", turn: { turn: 7, data: new Map(value ? [[H.GALLERY_NODE_KIND, value]] : []) } });
const vctx = (value) => ({ key: "ctx-1", id: "7", start: { location: turnLoc(value) }, matches: [{ location: turnLoc(value) }] });
const node = def.buildViewNode(vctx(loc.value));
eq(node.key, "ctx-1", "L1：node.key 必须等于 context.key（宿主 CONV:3139 直接比对，不等就抛）");
eq(node.target, "chat", "节点 target=chat");
eq(node.kind, H.GALLERY_NODE_KIND, "节点 kind 就是 Definition kind（会话流按它分派 data-chat-flow-kind）");
eq(node.groupTree, "turn", "groupTree:\"turn\" —— 这一行不进过程组，回合结束后不会被 foldCompletedTurns 折走（A1 做不到的那件事）");
eq(node.anchorSeq, 103 + H.GALLERY_ANCHOR_OFFSET, "anchorSeq = 首条 comfy 证据 seq + 0.025（落在用户发言下方，而不是 turn/start 那一行的上方）");
eq(H.GALLERY_ANCHOR_OFFSET, 0.025, "锚点偏移用备忘录 §3 那个合成值（宿主保留的合成分区间里都没被占用的那一档）");
eq(node.visibility, "visible", "有数据时 visible");
eq(node.data.turn, 7, "节点 data 带回合号（渲染器据此归轮）");
eqJson(comfyBrief(node.data.comfy), [{ callId: "907", name: "comfy_generate" }, { callId: "911", name: "comfy_video" }], "节点 data 把这一回合的 ComfyUI 调用清单交给渲染器（callId 是归轮权威键）");
// 没有数据的回合：没交过节点就 null；交过之后必须改交 hidden（L5：收回已具现的 target 会抛 withdrew materialized target）。
const freshEmpty = def.buildViewNode(vctx(null));
eq(freshEmpty, null, "从没具现过、这轮又没数据 ⇒ null（不出空壳）");
// WeakMap 认的是 Context 对象本身 ⇒ 同一个对象先具现、再喂空数据，就只能改交 hidden（不能收回）。
const ctxLive = { key: "ctx-9", id: "9", start: { location: turnLoc(loc.value) }, matches: [{ location: turnLoc(loc.value) }] };
eq(def.buildViewNode(ctxLive) === null ? "null" : "node", "node", "同一个 Context 先具现一次（有数据那一帧）");
const emptyLoc = turnLoc(null);
ctxLive.start = { location: emptyLoc };
ctxLive.matches = [{ location: emptyLoc }];
const afterWithdraw = def.buildViewNode(ctxLive);
ok(afterWithdraw !== null, "L5：已具现过的 Context 之后再没数据也不能收回（CONV:3204 会抛 withdrew materialized target … use hidden visibility）");
ok(afterWithdraw !== null && afterWithdraw.visibility === "hidden" && afterWithdraw.key === "ctx-9", "L5：改交的是同一个 key 的 visibility:\"hidden\" 节点（会话流里那块位置不闪、不塌）");
ok(def.buildViewNode(vctx(null)) === null, "另一个从没具现过的 Context ⇒ 可以 null（不白占一块）");

/* ---------- 2. 归属判定（docs §3.4 的四条规则） ---------- */
section("2. 归属：callId 权威、retry 认 turnId、都没有才退时间带");
const nodeData = { turn: 7, anchorSeq: 100, startedAt: T0, endedAt: T0 + 9000, closed: true, comfy: [{ callId: "907", name: "comfy_generate" }] };
const src = (over) => H.inlineSourceOf({ key: "p1|wf", promptId: "p1", workflow: "wf", state: "done", files: ["a.png"], startedAt: T0 + 1000, endedAt: T0 + 2000, ...over }, true);
eq(src({ callId: 907 }).callId, "907", "callId 数字归一成字符串（服务端 exec.callId 是数字，客户端一律按字符串比）");
eq(src({ turnId: 7 }).turnId, "7", "turnId 数字也归一成字符串（0.4.x F-34 同一套）");
eq(src({ name: undefined }).toolName, "", "缺字段归一成空串（不 undefined 满天飞）");
eqJson(src({ files: ["a.png", "", 5, "b.png"] }).files, ["a.png", "b.png"], "files 只留非空字符串（脏值不会画出坏格子）");
eq(src({}).promptId, "p1", "归一出 promptId：作业侧直接有（去重比对键用它，产物带侧只有 jobKey）");
eq(src({ promptId: undefined, key: "p9|wf" }).promptId, "p9", "产物带那条只有 jobKey(`promptId|workflow`) ⇒ 切前半段当比对键");
eq(src({ promptId: undefined, key: "" }).promptId, "", "两个都没有 ⇒ 空串（去重退回 key，不误伤）");
eq(H.inlineSourceOf(null, false).key, "", "null 来源也不抛");
eq(H.inlineSourceOf({ attempt: { index: 2, total: 4 } }, false).total, 4, "job.attempt.total 走 attempt 那条（SSE 在飞作业的形状）");

ok(H.inlineSourceInTurn(src({ callId: "907" }), nodeData) === true, "规则1：callId 命中本回合那几次调用 ⇒ 归本回合");
ok(H.inlineSourceInTurn(src({ callId: "999" }), nodeData) === false, "规则1 的狠：callId 不在本回合清单里 ⇒ 不算（别的回合/别的工具的产物一条都混不进来）");
ok(H.inlineSourceInTurn(src({ callId: "999", turnId: "7", origin: "tool" }), nodeData) === false, "两边都有 callId 时 turnId 靠边站 —— 同回合里另一条 callId 的作业不会误挂到这一格");
ok(H.inlineSourceInTurn(src({ origin: "retry", turnId: "7" }), { ...nodeData, comfy: [] }) === true, "规则2：直跑重抽（origin=retry）认服务端盖的 turnId");
ok(H.inlineSourceInTurn(src({ origin: "retry", turnId: "6" }), { ...nodeData, comfy: [] }) === false, "规则2 的隔离：上一轮/别回合的重抽批次 turnId 不同 ⇒ 进不来（截图 2 那个混图的正解）");
// 0.7.1 需求①（t4）把这条兜底收窄了：origin 非空的来源【不再】落时间带。旧写法让「retry 却没带 turnId」
// 那批作业按 ±15s 窗口蹭进别的回合，而 inlineRoundsFor 本来就按 origin 把重抽整批挡在内联画廊外（重抽走
// 回合尾）—— 这条兜底只会造成串轮，一次正确显示都换不来，所以直接关掉。
ok(H.inlineSourceInTurn(src({ origin: "retry", turnId: "" }), { ...nodeData, comfy: [] }) === false, "规则2 退无可退（retry 又没 turnId）⇒ 0.7.1 起不再落时间带（重抽另有回合尾那条路）");
ok(H.inlineSourceInTurn(src({ turnId: "7" }), { ...nodeData, comfy: [] }) === true, "规则3：带 turnId 的普通作业认相等");
ok(H.inlineSourceInTurn(src({ turnId: "8" }), { ...nodeData, comfy: [] }) === false, "规则3：turnId 不等 ⇒ 不是本回合");
ok(H.inlineSourceInTurn(src({}), { ...nodeData, comfy: [] }) === true, "规则4：三件套全缺 + 清单里没有任何 callId（真·旧服务端形状）⇒ 落时间带，落在本回合窗口内算");
ok(H.inlineSourceInTurn(src({}), nodeData) === false, "0.7.1 的门：本回合清单里有 callId 证据 ⇒ 没有归属键的来源不再靠 ±15s 蹭进来（P2 串轮的第一道缝）");
ok(H.inlineSourceInTurn(src({ startedAt: T0 - 600000, endedAt: T0 - 599000 }), { ...nodeData, comfy: [] }) === false, "规则4 的边界：远在窗口之外（差 10 分钟）不算，兜底不是无底线");
ok(H.inlineSourceInTurn(src({ startedAt: T0 + 40000, endedAt: T0 + 41000 }), { ...nodeData, comfy: [], endedAt: T0 + 9000 }) === false, "规则4：回合已结束后超过 slack（15s）的作业不再挂进来");
ok(H.inlineSourceInTurn(src({ startedAt: T0 + 20000, endedAt: T0 + 21000 }), { ...nodeData, comfy: [], endedAt: T0 + 9000 }) === true, "规则4：回合结束后 15s 内落盘的作业仍然算这一回合（SSE 常比 turn/end 慢一点）");
ok(H.inlineSourceInTurn(src({ startedAt: T0 + 14 * 60_000, endedAt: null }), { turn: 7, comfy: [], startedAt: T0, endedAt: null }) === true, "0.9.4 I-c：封顶档内的长作业仍算本回合 —— endedAt 缺失、startedAt 在回合开始 14 分钟后（15 分钟级作业跑到一半）。旧封顶 120_000 时这条是 false ⇒ 内联画廊在这种回合里中途瞎掉");
ok(H.inlineSourceInTurn(src({ startedAt: T0 + 7_400_000, endedAt: T0 + 7_401_000 }), { turn: 7, comfy: [], startedAt: T0, endedAt: null }) === false, "规则4 的上界不再是没有 turn/end 就 +Infinity：没有 endedAt 也用 startedAt + INLINE_SCOPE_OPEN_MS 封顶（P2/T-b 无限吞图的根因）。0.9.4 I-e：这条【反例】偏移从 +4_000_000 挪到 +7_400_000 —— 封顶档按工具路 COUNT_MAX(8) 抬到 7_320_000 后，旧的 +4_000_000 落进档内、不再是档外反例（语义仍是 === false，没有为了绿把它翻成 true）");
ok(H.inlineSourceInTurn(src({ startedAt: T0 + 7_200_000, endedAt: null }), { turn: 7, comfy: [], startedAt: T0, endedAt: null }) === true, "0.9.4 I-e 正例：工具路满 8 抽顺序提交（8×15min = 120 分钟 = 7_200_000）最后一抽落盘仍在这一回合的档内；旧的 3_720_000（表单窗 4 抽 ≈62 分钟）会把第 5 抽之后全判成非本回合");
ok(H.inlineSourceInTurn(src({ startedAt: T0 + 900, when: T0 + 900 }), { turn: 7, comfy: [], startedAt: null, endedAt: null }) === false, "规则4 需要锚点：没有 startedAt 就交 false（不猜时间，宁可不画）");

/* ---------- 3. 成轮：需求② 的两条硬要求 ---------- */
section("3. 成轮：占位格逐张填充 + 重抽轮只看本轮");
const jobOf = (over) => ({ id: `j${Math.random()}`, workflow: "wf", label: "wf", state: "running", files: [], startedAt: T0 + 1000, ...over });

// 3.1 一次工具调用抽 4 张：同 callId 永远一轮，attempt.total 决定格子数。
const nodeCall = { turn: 7, anchorSeq: 100, startedAt: T0, endedAt: null, closed: false, comfy: [{ callId: "907", name: "comfy_generate" }] };
const snapCall = {
	jobs: [
		jobOf({ promptId: "p1", attempt: { index: 1, total: 4 }, callId: "907", toolName: "comfy_generate", state: "done", files: ["a.png"], endedAt: T0 + 2000, sessionId: "s", turnId: "", origin: "tool" }),
		jobOf({ promptId: "p2", attempt: { index: 2, total: 4 }, callId: "907", toolName: "comfy_generate", state: "running", files: [], sessionId: "s", turnId: "", origin: "tool" }),
	],
	artifacts: [],
};
const roundsCall = H.inlineRoundsFor(snapCall, nodeCall);
eq(roundsCall.length, 1, "一次工具调用（同 callId 两次抽张）= 一轮，不是两轮");
eqJson(roundsCall[0].files, ["a.png"], "本轮文件清单只有本轮的");
eq(roundsCall[0].total, 4, "格子数 = attempt.total（占位格按它铺）");
eq(roundsCall[0].running, true, "还有一张在跑 ⇒ 这一轮 running");
eq(roundsCall[0].label, "生成", "工具轮按工具名贴中文标签（comfy_generate ⇒ 生成）");
const slotsHalf = H.tileSlotsOf({ total: roundsCall[0].total, files: roundsCall[0].files }, true);
eq(slotsHalf.length, 4, "tileSlotsOf(…, true)：按 total 出格子 —— 这就是「回合一开始就有 N 格」");
eq(slotsHalf[0].file, "a.png", "落一张顶一格（第 1 格是产物本体）");
eqJson(slotsHalf.slice(1).map((slot) => slot.file), [null, null, null], "其余格子 file:null = 占位格；已落的那张不会换位跳动");
eq(H.tileSlotsOf({ total: 99, files: ["x.png"] }, true).length, H.PLACEHOLDER_MAX, "占位格受 PLACEHOLDER_MAX 夹住（不给一张撑爆布局的巨网格）");
eq(H.PLACEHOLDER_MAX, 16, "PLACEHOLDER_MAX 是那个 16（服务端 TTS_RUN_MAX_ROWS 也是 16，两边同一档位）");

// 3.2 重抽：第二轮只看得到第二轮的文件（m00003 截图 2 的回归钉）。
const snapRetry = {
	jobs: [
		// 首轮：工具调用 907 的两张（已终态）
		jobOf({ promptId: "p1", attempt: { index: 1, total: 2 }, callId: "907", toolName: "comfy_generate", state: "done", files: ["a.png"], startedAt: T0 + 1000, endedAt: T0 + 2000, sessionId: "s", origin: "tool" }),
		jobOf({ promptId: "p2", attempt: { index: 2, total: 2 }, callId: "907", toolName: "comfy_generate", state: "done", files: ["b.png"], startedAt: T0 + 3000, endedAt: T0 + 6000, sessionId: "s", origin: "tool" }),
		// 重抽第一次点「再来」：插件直跑，站出 exec ⇒ 没有 callId/toolName，服务端盖了 origin+turnId
		jobOf({ promptId: "p3", attempt: { index: 1, total: 2 }, state: "done", files: ["c.png"], startedAt: T0 + 40000, endedAt: T0 + 45000, sessionId: "s", turnId: "7", origin: "retry" }),
		jobOf({ promptId: "p4", attempt: { index: 2, total: 2 }, state: "done", files: ["d.png"], startedAt: T0 + 46000, endedAt: T0 + 52000, sessionId: "s", turnId: "7", origin: "retry" }),
		// 重抽第二次点「再来」：attempt.index 回到 1 ⇒ 新一轮（同 origin/turnId 也要切开）
		jobOf({ promptId: "p5", attempt: { index: 1, total: 1 }, state: "done", files: ["e.png"], startedAt: T0 + 80000, endedAt: T0 + 84000, sessionId: "s", turnId: "7", origin: "retry" }),
	],
	artifacts: [
		{ key: "p1|wf", workflow: "wf", files: ["a.png"], endedAt: T0 + 2000, sessionId: "s", turnId: "", origin: "tool" },
		{ key: "p3|wf", workflow: "wf", files: ["c.png"], endedAt: T0 + 45000, sessionId: "s", turnId: "7", origin: "retry" },
	],
};
const roundsRetry = H.inlineRoundsFor(snapRetry, { ...nodeCall, closed: true, endedAt: T0 + 90000 });
// 0.5.0 真机第 49 轮：直跑重抽不再进内联画廊 —— 它们由回合尾的重抽结果块（turnTail）按
// receipt / live 卡片渲染，位置在本轮下方。内联画廊里只留本轮工具调用那一轮。
eq(roundsRetry.length, 1, "内联画廊只画工具调用那一轮：重抽（origin:retry）不再挤进来");
eqJson(roundsRetry[0].files, ["a.png", "b.png"], "首轮清单里只有首轮的文件");
eq(roundsRetry[0].retry, false, "首轮不标重抽");
eq(roundsRetry.some((round) => round.retry === true), false, "内联画廊里没有任何一轮被标成重抽");
eq(H.inlineRoundsFor({ jobs: snapRetry.jobs.filter((job) => job.origin === "retry"), artifacts: [] }, { ...nodeCall, closed: true, endedAt: T0 + 90000 }).length, 0, "只有重抽作业的回合：内联画廊不画任何一格（交给回合尾）");

// 3.2b 重抽轮的分轮语义仍由 inlineCluster 的 index 回绕决定（turnTail 侧复用）。
{
	const retrySources = snapRetry.jobs
		.filter((job) => job.origin === "retry")
		.map((job) => H.inlineSourceOf(job, false));
	const clusters = H.inlineCluster(retrySources, true);
	eq(clusters.length, 2, "重抽：index 回绕切轮（第一次 1,2；第二次 1）—— 不靠时间切");
	eqJson(clusters.map((rows) => rows.map((row) => row.promptId)), [["p3", "p4"], ["p5"]], "同一轮的抽张留在同一簇");
}

// 3.3 一次重抽 count=3：三张同属一轮（attempt.index 递增 ⇒ 不切）—— 这条给 turnTail 的重抽分组用。
const snapOneRetryMany = {
	jobs: [1, 2, 3].map((index) => jobOf({ promptId: `q${index}`, attempt: { index, total: 3 }, state: "done", files: [`r${index}.png`], startedAt: T0 + 40000 + index * 3000, endedAt: T0 + 42000 + index * 3000, sessionId: "s", turnId: "7", origin: "retry" })),
	artifacts: [],
};
const retryClustersMany = H.inlineCluster(snapOneRetryMany.jobs.map((job) => H.inlineSourceOf(job, false)), true);
eq(retryClustersMany.length, 1, "一次重抽 count=3 ⇒ 一轮三格（attempt.index 递增不切轮，别把一轮拆成三轮）");
eqJson(retryClustersMany[0].map((row) => row.files[0]), ["r1.png", "r2.png", "r3.png"], "同一轮的三张按 attempt.index 顺序");

// 3.4 旧服务端没有 attempt 字段、也没盖 origin/turnId：只能按时间切，超过 INLINE_ROUND_GAP_MS 就另起一轮。
const snapOldServer = {
	jobs: [
		jobOf({ promptId: "o1", state: "done", files: ["o1.png"], startedAt: T0 + 1000, endedAt: T0 + 3000, sessionId: "s", total: 1, index: 1 }),
		jobOf({ promptId: "o2", state: "done", files: ["o2.png"], startedAt: T0 + 90000, endedAt: T0 + 92000, sessionId: "s", total: 1, index: 1 }),
	],
	artifacts: [],
};
eq(H.inlineRoundsFor(snapOldServer, { turn: 7, startedAt: T0, endedAt: T0 + 95000, closed: true, comfy: [] }).length, 2, "没有 attempt 字段时按时间带切轮（间隔 > 20s ⇒ 两轮）");
eq(H.inlineRoundsFor(snapOldServer, { turn: 7, startedAt: T0, endedAt: T0 + 95000, closed: true, comfy: [] })[0].files.length, 1, "切开的两轮各拿自己的文件（旧服务端也不混图）");
// 0.7.1 需求① 的代价，写死在这里：bus 形状（origin 非空却没带 callId/turnId）不再走时间带兜底。
// 这类作业在 0.5.0+ 的服务端上必然带 callId（走规则 1），真走这条路的只有没盖归属键的直跑；
// 它们仍然会出现在回合尾那条实时行（liveGroupsOwned 按 turnId 认，不看时间带），内联画廊宁可少挂也不串轮。
eq(H.inlineRoundsFor({ jobs: [jobOf({ promptId: "o3", state: "done", files: ["o3.png"], startedAt: T0 + 1000, endedAt: T0 + 3000, sessionId: "s", turnId: "", origin: "tool", total: 1, index: 1 })], artifacts: [] }, { turn: 7, startedAt: T0, endedAt: T0 + 95000, closed: true, comfy: [] }).length, 0, "origin 非空 + 无 callId/turnId ⇒ 不再落时间带（兜底窄化，正解是服务端给直跑盖 turnId）");
eq(H.INLINE_ROUND_GAP_MS, 20000, "那个时间档是 20s（写死在纯函数里，测试对着它，不留隐式魔数）");
eq(H.INLINE_SCOPE_SLACK_MS, 15000, "时间带兜底的 slack 是 15s");

// 3.5 「回合一开始就有格子」：tool/call 到了、SSE 一帧还没到 ⇒ 也要有一格占位。
const roundsPending = H.inlineRoundsFor({ jobs: [], artifacts: [] }, { turn: 7, startedAt: T0, endedAt: null, closed: false, comfy: [{ callId: "907", name: "comfy_generate" }] });
eq(roundsPending.length, 1, "还没有任何作业也要有一轮 —— 这就是需求② 的『回合一开始就生成画廊』");
eq(roundsPending[0].pending, true, "这一轮是占位轮（pending 标记，渲染器写『准备中』而不是『生成中』）");
eq(roundsPending[0].running, true, "占位轮算在飞（不会被当成失败轮画成红字）");
eqJson(roundsPending[0].files, [], "占位轮没有文件");
const slotsPending = H.tileSlotsOf({ total: roundsPending[0].total, files: roundsPending[0].files }, true);
ok(slotsPending.length >= 1 && slotsPending.every((slot) => slot.file === null), "占位轮至少一格，且全是占位格（工具报错、被取消的回合不留永远填不上的格子 —— 见下一行）");
eq(H.inlineRoundsFor({ jobs: [], artifacts: [] }, { turn: 7, startedAt: T0, endedAt: T0 + 5000, closed: true, comfy: [{ callId: "907", name: "comfy_generate" }] }).length, 0, "回合已关闭还不曾开跑（工具报错/被取消）⇒ 不补占位轮，免得留一张永远填不上的空卡");
// m03265①：失败的那次调用（call 907，没有任何作业）后面已经有新一轮在跑（call 911）⇒ 它是被取代的，
// 不再补「准备中」那一层；首轮就不会出现上下两层画廊。
const roundsGhost = H.inlineRoundsFor(
	{
		jobs: [jobOf({ promptId: "late", attempt: { index: 1, total: 1 }, callId: "911", toolName: "comfy_generate", state: "running", files: [], startedAt: T0 + 60000, sessionId: "s", origin: "tool" })],
		artifacts: [],
	},
	{
		turn: 7,
		startedAt: T0,
		endedAt: null,
		closed: false,
		comfy: [
			{ callId: "907", name: "comfy_generate", when: T0 + 1000 },
			{ callId: "911", name: "comfy_generate", when: T0 + 55000 },
		],
	},
);
eq(roundsGhost.length, 1, "失败调用被后一轮取代后不再补占位轮（m03265①：首轮不叠两层画廊）");
eq(roundsGhost[0].bucket, "call:911", "留下的是真在跑的那一轮");

// 3.6 在飞作业 + 产物带同一条只认一次（否则文件数翻倍、格子也翻倍）。
const snapBoth = {
	jobs: [jobOf({ promptId: "z1", attempt: { index: 1, total: 1 }, callId: "907", toolName: "comfy_generate", state: "done", files: ["z.png"], startedAt: T0 + 1000, endedAt: T0 + 2000, sessionId: "s", origin: "tool" })],
	artifacts: [{ key: "z1|wf", workflow: "wf", files: ["z.png"], endedAt: T0 + 2000, sessionId: "s", turnId: "", origin: "tool" }],
};
const roundsBoth = H.inlineRoundsFor(snapBoth, nodeCall);
eq(roundsBoth.length, 1, "在飞作业与产物带是同一次抽张 ⇒ 认成同一轮（比对键是 promptId：产物带只有 jobKey `p|wf`，靠 jobKey 整串比会认不出、多画一轮）");
eqJson(roundsBoth[0].files, ["z.png"], "同一条抽张（在飞作业 + 产物带）只认一次，不翻倍");

// 3.7 跨回合隔离：本回合的格子只吃本回合的工具调用。
const nodeOther = { turn: 8, anchorSeq: 200, startedAt: T0 + 120000, endedAt: T0 + 130000, closed: true, comfy: [{ callId: "777", name: "comfy_generate" }] };
ok(H.inlineRoundsFor(snapBoth, nodeOther).length === 0 || H.inlineRoundsFor(snapBoth, nodeOther).every((round) => round.files.length === 0), "换到另一回合（同 callId 不在那回合的清单里）就不再挂这批文件 —— callId 是权威键，不是时间");
eq(H.inlineRoundsFor({ jobs: [], artifacts: [] }, { turn: -1, comfy: [{ callId: "1", name: "comfy_generate" }] }).length, 0, "脏回合号（-1）不画轮");
eq(H.inlineRoundsFor({ jobs: [], artifacts: [] }, null).length, 0, "节点数据缺失（宿主没交 data）也不抛");

// 3.8 TTS 勾选卡那批直跑：节点清单里一条 callId 都没有（表单直跑不进 tool/call 那两条事件），
// 所以它只能靠时间带兜底 —— 0.7.1 之后这条兜底只留给「连 origin 都没有」的形状。
const nodeTtsTurn = { turn: 7, startedAt: T0, endedAt: T0 + 30000, closed: true, comfy: [{ callId: "", name: "comfy_tts_form" }] };
const snapTtsRun = {
	jobs: [jobOf({ promptId: "t1", attempt: { index: 1, total: 2 }, state: "done", files: ["v1.mp3", "v2.mp3"], startedAt: T0 + 5000, endedAt: T0 + 8000, sessionId: "s" })],
	artifacts: [],
};
const roundsTts = H.inlineRoundsFor(snapTtsRun, nodeTtsTurn);
eq(roundsTts.length, 1, "TTS 直跑矩阵（没有 callId/turnId/origin）按时间带归进这一回合 —— 兜底路，不是主路");
eqJson(roundsTts[0].files, ["v1.mp3", "v2.mp3"], "那一轮的音频都在（一次矩阵一条 job 也行）");
const snapTtsBus = { jobs: [{ ...snapTtsRun.jobs[0], origin: "tool" }], artifacts: [] };
eq(H.inlineRoundsFor(snapTtsBus, nodeTtsTurn).length, 0, "同一批音频一旦带上 bus 的 origin（服务端 runtime 给每条作业都盖 origin）⇒ 0.7.1 起内联画廊不画它：宁可少挂也不串轮");
ok(H.inlineSourceInTurn(H.inlineSourceOf(snapTtsBus.jobs[0], false), { ...nodeTtsTurn, comfy: [] }) === false, "窄化是归属层面的，不靠渲染端补救（同一来源换个节点也一样不再蹭时间带）");

/* ---------- 4. 回合认领：内联画廊画出来了，回合尾那条实时行就收起 ---------- */
section("4. 回合认领（同一批图不能在一屏出现两次）");
eq(H.hasInlineGalleryTurn("s-1", 7), false, "没认领之前 hasInlineGalleryTurn 假（回合尾画廊照旧挂实时行）");
const seen = [];
const dispose = H.subscribeInlineGalleryTurns(() => seen.push(H.inlineGalleryVersionOf()));
const v0 = H.inlineGalleryVersionOf();
H.claimInlineGalleryTurn("s-1", 7);
eq(H.hasInlineGalleryTurn("s-1", 7), true, "渲染器挂载时认领 ⇒ 这一回合的实时行交给内联画廊");
eq(H.hasInlineGalleryTurn("s-2", 7), false, "认领按 (会话, 回合) 记，别的会话不受影响");
eq(H.hasInlineGalleryTurn("s-1", 8), false, "别的回合不受影响");
ok(H.inlineGalleryVersionOf() > v0, "认领后版本号递增（订阅方据此重渲染）");
eq(seen.length >= 1, true, "订阅者收到通知（回合尾那块不用轮询）");
dispose();
const vAfterDispose = H.inlineGalleryVersionOf();
H.claimInlineGalleryTurn("s-1", 9);
eq(seen.length, 1, "dispose 之后不再收通知（不留悬挂订阅）");
H.releaseInlineGalleryTurn("s-1", 7);
eq(H.hasInlineGalleryTurn("s-1", 7), false, "历史窗口把这一格挤掉时 release ⇒ 回合尾画廊退回 0.4.x 形态（宁可退回旧布局，也不给出一片空白）");
eq(H.inlineGalleryReady(), false, "默认（没注册成功）内联画廊位置假 ⇒ ComfyProgress 在 dialog 下退回在飞窗格");
H.setInlineGalleryRegistered(true);
eq(H.inlineGalleryReady(), true, "注册成功后位置真 ⇒ dock 不再出窗格");
H.setInlineGalleryRegistered(false);

/* ---------- 4b. 0.5.0 t14：这一屏画了哪几个文件 —— 回合尾交付行按这份清单去重 ---------- */
section("4b. 回合尾去重的清单（内联画廊画过的文件不再在回合尾重复出格）");
eq(H.inlineGalleryShownFiles("s-1", 12).length, 0, "没 publish 之前清单为空 ⇒ 回合尾交付行原样（0.4.x 语义是回退路）");
eq(H.inlineGalleryShownFiles("s-1", 12) === H.inlineGalleryShownFiles("s-1", 12), true, "空清单回同一个引用（订阅方 setState 不会白渲染一轮）");
let notify14 = 0;
const dispose14 = H.subscribeInlineGalleryTurns(() => {
	notify14 += 1;
});
eq(H.publishInlineGalleryShown("s-1", 12, []), false, "本来就没清单、又publish 空 ⇒ 直接 false，不 notify（免得每帧刷订阅者）");
eq(notify14, 0, "上一条确实没惊动订阅者");
eq(H.publishInlineGalleryShown("s-1", 12, ["a.png", "", null, 7, "a.png", "b.png"]), true, "publish 收下干净的那些（非字符串/空串剔掉、重复去掉）");
eqJson(H.inlineGalleryShownFiles("s-1", 12), ["a.png", "b.png"], "清单顺序＝渲染器交出去的顺序（回合尾只按这份去重，不再自己算一遍规则）");
eq(notify14, 1, "清单真的变了 ⇒ notify 一次");
const v14 = H.inlineGalleryVersionOf();
eq(H.publishInlineGalleryShown("s-1", 12, ["a.png", "b.png"]), false, "同一份清单再 publish 一遍返回 false（渲染器每帧都算，不能每帧刷订阅者 → 渲染环）");
eq(H.inlineGalleryVersionOf(), v14, "清单没变 ⇒ 版本号不动");
eq(H.publishInlineGalleryShown("s-1", 12, ["a.png", "b.png", "c.png"]), true, "多出一张新产物 ⇒ 清单跟着变");
eqJson(H.inlineGalleryShownFiles("s-1", 12), ["a.png", "b.png", "c.png"], "新增的排在后面（按 attempt 序，不影响已画的）");
eq(H.publishInlineGalleryShown("s-1", 12, []), true, "清空返回 true 并把这一项删掉（产物带过期/格子被挤掉 ⇒ 回合尾那一行要原样回来）");
eq(H.inlineGalleryShownFiles("s-1", 12).length, 0, "清空之后读回空清单");
H.claimInlineGalleryTurn("s-1", 12);
H.publishInlineGalleryShown("s-1", 12, ["a.png"]);
H.releaseInlineGalleryTurn("s-1", 12);
eqJson([H.hasInlineGalleryTurn("s-1", 12), H.inlineGalleryShownFiles("s-1", 12).length], [false, 0], "release 连清单带认领一起清（清单不泄漏给之后的渲染，回合尾交付行退回原样）");
eq(H.publishInlineGalleryShown("s-1", null, ["a.png"]), false, "回合号缺失不记账（脏 node.data 不炸也不留脏键）");
eqJson(H.inlineGalleryRoundFiles([{ key: "a", files: ["a.png", "a.png"] }, { key: "b", files: null }, null, { key: "c", files: ["b.png"] }]), ["a.png", "a.png", "b.png"], "一轮的文件按轮序摊平（脏 round 跳过；去重是 publish 的事，渲染器只交原始顺序）");
dispose14();

/* ---------- 5. 源码级钉：dock 不再出 tiles、回合尾实时行收起、注册两半齐 ---------- */
section("5. 源码级：dialog dock 无 tiles / 两半注册 / 不碰 T3 那张卡");
const stripGate = /const tileSources = showTiles\s*\?\s*artifacts\.filter\(\(artifact\) => artifact\.origin !== "retry"\)\s*:\s*inlineGalleryReady\(\) === true\s*\?\s*\[\]\s*:\s*inFlightTileArtifacts\(jobs\);/.test(clientSrc);
ok(stripGate, "ComfyProgress 的窗格来源分岔：strip = 产物带（剔掉 retry）；dialog + 内联画廊已注册 ⇒ []（dock 不再出图片/视频 tiles）");
const tileLines = lines.findIndex((line) => line.includes("const tileSources = showTiles"));
ok(tileLines >= 0 && lines.slice(tileLines, tileLines + 6).some((line) => line.trim() === "? []"), `dialog 那一支直接交空数组（从 ${tileLines + 1} 行起：inlineGalleryReady() 真 ⇒ tileSources=[]）`);
ok(/if \(jobs\.length === 0 && tileSources\.length === 0\) return null;/.test(clientSrc), "空来源 + 没作业 ⇒ 整块 return null（dialog 下 dock 里连壳都不留，只剩有作业时的那几行进度）");
ok(/const rows = jobs\.slice\(0, 4\)/.test(clientSrc), "进度/状态行照旧渲染（dialog 下只留这一部分）");
ok(clientSrc.includes('if (job.origin === "retry" && inlineGalleryReady() === false) continue;'), "产物带收进 retry 终态作业（内联重抽画廊要在作业被 prune 之后还能画那一轮）");
ok(!/if \(job\.origin === "retry"\) continue;/.test(clientSrc), "0.4.x 那条「retry 一律不进产物带」的一刀切已经拆掉（拆了才有重抽轮的实时格）");
ok(/const liveGroupVisible = \(galleryPos, lastTurn, hasResult, inlineTurn\) =>\s*\n?\s*galleryPos === "dialog" && inlineTurn !== true && \(lastTurn === true \|\| hasResult === false\);/.test(clientSrc), "回合尾实时行的门多一个实参：这一回合有内联画廊 ⇒ 收起（同一批图不出现两次）");
ok(clientSrc.includes("liveGroupVisible(galleryPos, facts.lastTurn, facts.hasResult, inlineTurn)"), "回合尾那块真的把第四个实参传进去了（不是只改了签名）");
ok(/const \[inlineTurn, setInlineTurn\] = useState\(\(\) => hasInlineGalleryTurn\(sessionId, turnId\)\);/.test(clientSrc) && clientSrc.includes("subscribeInlineGalleryTurns(refresh)"), "回合尾那块订阅认领集合（内联画廊出现/消失立刻换位，不轮询）");

const regIdx = clientSrc.indexOf('"assistant/live-chunk": definition.match,');
ok(regIdx >= 0, "Definition 注册进 uiConversation.events.register 的 match 表（宿主只跑表里那四类，CONV:3398-3435）");
ok(clientSrc.includes('"turn/start": definition.match,') && clientSrc.includes('"turn/end": definition.match,') && clientSrc.includes('"tool/call": definition.match,'), "match 表就是四类：turn/start、turn/end、tool/call、assistant/live-chunk");
const registerSlice = clientSrc.slice(clientSrc.indexOf("uiConversation.events.register({"), clientSrc.indexOf('"comfyui: inline chat gallery"'));
ok(registerSlice.length > 200, "取到那段 events.register 的注册体（下面的钉都落在它里面，不是全文）");
ok(!/^\s*exclusive\s*:/m.test(registerSlice), "注册体里没有 exclusive:（会把别人的 Definition 挤掉；注释里那句「别用」不算）");
ok(clientSrc.includes('slots.inject("conversation.chat.node"') && clientSrc.includes('name: "conversation.chat.node"') && clientSrc.includes(`key: GALLERY_NODE_KIND`), "渲染器挂在宿主那条 keyed 子槽 conversation.chat.node（CHAT:13207-13221），key 与 Definition kind 同名");
ok(/,\s*\n\s*ComfyInlineGallery,\s*\n\s*\);/.test(clientSrc), "注册的组件就是 ComfyInlineGallery");
ok(clientSrc.includes('ctx.inject(["uiConversation"]'), "uiConversation 走 cordis 迟到注入 ctx.inject（ctx.get 在插件 fiber 里恒 undefined —— 0.5.0 真机：宿主未提供 uiConversation 服务）");
ok(clientSrc.includes("const installInlineGallery = (scope, via) =>") && /scope\.uiConversation \?\?/.test(clientSrc), "installInlineGallery 从注入 scope 取 uiConversation（scope.uiConversation 优先、scope.get 兜底）");
ok(/ctx\.inject\(\["uiConversation"\], \(scope\) => \{\s*\n\s*installInlineGallery\(scope, "ctx\.inject"\)/.test(clientSrc), "ctx.inject 的回调把注入 scope 交给 installInlineGallery（不是继续用外层 ctx.get）");
const injectLine = lines.find((line) => line.includes("inject: [") && line.includes("slots"));
ok(injectLine !== undefined && !injectLine.includes("uiConversation"), `apply 的 inject 数组里没有 uiConversation（宿主不给也不能整个插件不启动）：${(injectLine ?? "").trim()}`);
ok(clientSrc.includes("宿主未提供 uiConversation 服务"), "拿不到服务时 console.warn 一句并退回旧布局（不静默、也不白屏）");
ok(/setInlineGalleryRegistered\(true\)/.test(clientSrc) && /setInlineGalleryRegistered\(false\)/.test(clientSrc), "注册成功/卸载都会翻转位置（effect 的 disposer 里翻回去）");

// 渲染器（React，没法在这里跑）：钉它的结构就是「占位与产物同一作用域 + 灯箱 + 不写 dock」。
const gStart = clientSrc.indexOf("function ComfyInlineGallery(props) {");
// 0.7.0 需求⑤：回合尾画廊的签名多了 sendUser ⇒ 锚点收成前缀（再多加参数也不会让这条锚点断）。
const gEnd = clientSrc.indexOf("function ComfyTurnGallery(");
ok(gStart >= 0 && gEnd > gStart, "渲染器 ComfyInlineGallery 在 ComfyTurnGallery 之前（同一块区域，测试能切片）");
const galleryCode = clientSrc.slice(gStart, gEnd);
/* 1.0.2 需求③ (b)：来源从【三路】升到【四路】——第四路是本会话各张局部重绘卡快照里「提交修改」的产物行
   （卡片提交走 POST /comfyui/inpaint/run，宿主不给它记 tool 事件，刷新/重进会话后只有这一路能把产物带回回合画廊）。
   这条钉同时保留 0.8.6 t5 那两件事：账本那一路还在（产物带到点不逐张出局）、滤掉「失败且 0 张」的空轮（m03038①）。 */
ok(/const rounds = inlineRoundsFor\(\s*live,\s*nodeData,\s*inlineLedgerRowsFor\(inlineArtifactLedger, sessionId, nodeData && nodeData\.turn\),[\s\S]{0,700}?\(\) => inpaintPersistedCardRows\(sessionId, nodeData && nodeData\.turn\),\s*\)\.filter\(\(round\) => !\(round\.failed === true && round\.files\.length === 0\)\);/.test(galleryCode), "1.0.2 需求③ (b)：渲染器每帧现算轮，来源是【四路】——实时作业 + 实时产物带 + 这一回合的持久事实账本 + 局部重绘卡快照里「提交修改」的产物行（inpaintPersistedCardRows），并仍滤掉「失败且 0 张」的空轮（m03038① 那条没动）");
ok(/inlineLedgerRowsFor\(inlineArtifactLedger, sessionId, nodeData && nodeData\.turn\)/.test(galleryCode), "0.8.6 t5 那一路（持久事实账本）没被第四路顶掉，仍是第三个实参");
ok(/inlineArtifactLedger = new Map\(\)/.test(clientSrc), "0.8.6 t5：账本是模块级一份（不随渲染器重建而丢，切会话也不会把别的会话的行读进来——按会话/回合过滤在 inlineLedgerRowsFor）");
eq((galleryCode.match(/inlineLedgerRowsFor\(inlineArtifactLedger/g) || []).length, 1, "0.8.6 t5：只有会话流这一格读账本 ⇒ 输入框上方那条实时带与托盘仍旧按产物带窗口活衰减（那一档 0.9.4 I-c 从 10 分钟抬到 25 分钟 = SINGLE_BAND，但实时语义没放宽到永久）");
ok(galleryCode.includes("tileSlotsOf({ total: round.total, files: round.files }, true)"), "格子来自 tileSlotsOf(..., true) —— 占位与产物同一 attempt 作用域（就是那条修复）");
ok(/round\.pending \? "准备中" : "生成中"/.test(galleryCode), "占位格文案分『准备中』（tool call 刚到）与『生成中』（作业已开）");
ok(/title: `\$\{round\.label\} · 第 \$\{index \+ 1\} 张还在生成`/.test(galleryCode), "占位格 title 说清是第几张（用户数得出来）");
ok(galleryCode.includes("assetLightbox(open"), "格子点开走共用 assetLightbox（与 dock/回合尾同一套灯箱）");
ok(galleryCode.includes("assetDisplaySrcOf(item)"), "0.8.0：图源走 assetDisplaySrcOf —— 有显示副本就是插件的 thumb-src，没有才回退插件自己的 raw 路由（仍是同一条 URL 规矩，谁都不许自己拼）");
ok(galleryCode.includes("assetItemWithThumbFacts(") && galleryCode.includes("thumbFactsOf(file)"), "0.8.0：这一格的 item 先并上资产账本里的副本事实（path→七个键），另存为/reveal 因此知道原图在哪");
ok(clientSrc.includes("/comfyui/assets/raw?path="), "raw 回退仍是插件自己那条路由（helper 块里唯一一份，dock 与画廊同源）");
const effectIdx = galleryCode.indexOf("claimInlineGalleryTurn(sessionId, claimedTurn)");
const nullIdx = galleryCode.indexOf("return null;");
ok(effectIdx > 0 && nullIdx > 0 && effectIdx < nullIdx, "认领的 effect 在 return null 之前（钩子数量每次渲染必须一致，否则 React 直接抛）");
ok(galleryCode.includes('"data-comfyui-inline-gallery"'), "根元素带 data-comfyui-inline-gallery（真机 §5 的选择器清单能查到它）");
ok(!/conversation\.composer|SLOT_BELOW|slots\.register|composer\.dock/.test(galleryCode), "渲染器里没有任何 composer dock 注册（卡片只经 conversation.chat.node 长在会话流里；注释里的「对话框」字样不算）");
ok(/if \(galleryPos !== "dialog" \|\| nodeData === null \|\| rounds\.length === 0\) return null;/.test(galleryCode), "没数据就整块 null（空的边框/间隔不会留在会话里）");
// 0.5.0 t16（OBS-K）：画廊位置缺省翻成 dialog ⇒ 这格默认就画；strip 只有用户显式选过才走这条。
ok(/const \[galleryPos, setGalleryPos\] = useState\(getGalleryPosition\);/.test(galleryCode) && /subscribeGalleryPosition\(setGalleryPos\)/.test(galleryCode), "渲染器订阅画廊位置（设置页切 strip/dialog 立刻生效，不用刷新）");
ok(/strip 模式（0\.5\.0 t16 起是【非】默认，用户显式选才走这条）：产物窗格归 composer dock/.test(galleryCode), "strip 下这格整块不画的理由写在代码里（画两处＝同一批图出现两次；Definition 照样登记，切回 dialog 不用等下一回合）");
/* 0.5.0 t16（OBS-K）：契约要的两条 —— 缺省值＝dialog、显式 strip 仍生效。行为那层在
   tests/gallery_fixture_test.cjs §25 里真切 store 求值证过；这里钉源码级，别让它悄悄退回。 */
ok(/const GALLERY_POSITION_DEFAULT = "dialog";/.test(clientSrc) && /let galleryPosition = GALLERY_POSITION_DEFAULT;/.test(clientSrc), "缺省＝dialog：缺省常量与 store 初值同源（需求② 的内联画廊默认可见，不用手动切设置）");
/* 1.0.1 需求⑤：这一组翻面 —— 「画廊位置」不再是可设置项，位置固定 dialog（放进会话流）。
   旧钉的两条（面板那枚 state 的初值、changeGalleryPosition 里那条 dialog|strip 收敛）现在钉的是
   反面：面板那枚 state 与那条 handler 都撤了，位置只剩模块 store 一处真值；认值函数本身留着
   （tests/gallery_fixture_test.cjs §25 直接求值它），但 store 的 setter 是空操作 —— 行为层
   （喂 strip 仍是 dialog）也在那一节真切 store 证过。 */
ok(!/const \[galleryPosition, setGalleryPositionValue\]/.test(clientSrc), "1.0.1 需求⑤：设置页不再有那枚位置 state（面板不再自己存一份，双默认就此消失）");
ok(/value === "strip" \|\| value === "dialog" \? value : fallback/.test(clientSrc) && /const setGalleryPosition = \(\) => \{\};/.test(clientSrc) && !/const changeGalleryPosition = /.test(clientSrc), "1.0.1 需求⑤：认值函数还在，但 setter 退成空操作、changeGalleryPosition 整条撤走 ⇒ 旧 settings 里存过的 strip 切不动布局");
ok(/setGalleryPosition\(galleryPositionChoice\(payload\.stored \? payload\.stored\.galleryPosition : undefined\)\);/.test(clientSrc), "首帧仍按 settings 信封的 stored 调 store（1.0.1 起那一步落进空操作 setter ⇒ 值进不来，位置恒为 dialog：见 gallery_fixture §25 的真求值）");
ok(/if \(galleryPos !== "dialog" \|\| claimedTurn === null/.test(galleryCode), "strip 模式不认领回合 ⇒ 回合尾那条实时行照旧出现（两套布局各管各的）");ok(/重抽第 \$\{\(retryRound \+= 1\)\} 轮/.test(clientSrc), "重抽轮标签由纯函数生成（渲染器只贴文案，编号不会跟真机状态脱节）");
ok(/rawSlots\.length === 0 && \(round\.pending === true \|\| round\.running === true\)/.test(galleryCode), "拿不到 attempt.total 的在飞轮也保证有一格（不会画成只有标题的空行）");
/* 0.5.0 t14：渲染器交出清单（与回合尾去重同一份），回合尾按清单剔图块 */
ok(/publishInlineGalleryShown\(sessionId, claimedTurn, inlineGalleryRoundFiles\(rounds\)\)/.test(galleryCode), "t14：渲染器认领的同一刻把「这一屏画了哪些文件」交给回合尾（同一个守卫下 ⇒ strip / 空轮都不 publish）");
const publishIdx = galleryCode.indexOf("publishInlineGalleryShown(sessionId, claimedTurn");
ok(publishIdx > effectIdx && publishIdx < nullIdx, "t14：交清单紧跟认领（在同一枚 effect 里，也在 return null 之前）");
ok(/, inlineGalleryRoundFiles\(rounds\)\.join\("\|"\)\]\);/.test(galleryCode), "t14：effect 依赖里带清单签名（产物落一张才重 publish，不是每帧都交）");
eq((galleryCode.match(/inlineGalleryRoundFiles\(rounds\)/g) || []).length, 2, "t14：本轮文件只经 inlineGalleryRoundFiles(rounds) 这一处口径交出（publish 一次 + effect 依赖一次），格子读的是同一份 rounds");
ok(clientSrc.includes("const deliveredItems = excludePaths(knownItems, [...retryItems.map((row) => row.path), ...retryAllPaths, ...inlineShown]);"), "t14：回合尾交付行的剔除表＝重抽行 + 内联画廊画过的那些（retryItems 那段原样保留）");
ok(/const \[inlineShown, setInlineShown\] = useState\(\(\) => inlineGalleryShownFiles\(sessionId, turnId\)\);/.test(clientSrc) && clientSrc.includes("setInlineShown(inlineGalleryShownFiles(sessionId, turnId))"), "t14：回合尾订阅那份清单（订阅式，不是挂载时算一次定死）");
ok(!/const \[retryItems, setRetryItems\]|retryItems = excludePaths/.test(clientSrc), "t14：retry-items 的来源没被动过（重抽分轮与它的标签按契约保持原样）");

// TTS 勾选表也升了 A2（真机第 44 轮：A1 的 tool-call 行被 groupTree=process 折走，用户看不到表）。
// 于是 tool.call.toolview 上现在一处注册都没有，两套 conversation Definition + 两个 chat.node 渲染器。
const toolviewRegistrations = [...clientSrc.matchAll(/name: "tool\.call\.toolview"/g)].length;
eq(toolviewRegistrations, 0, "tool.call.toolview 上零注册 ⇒ 画廊与 TTS 表都没走 A1（A1 会被 foldCompletedTurns 折走，见裁决）");
ok(clientSrc.includes("kind: TTS_FORM_NODE_KIND"), "TTS 表单的 conversation Definition 在（kind=comfyui-tts-form）");
ok(clientSrc.includes("function comfyTtsFormDefinition()") && clientSrc.includes("function ComfyTtsFormNode(props)"), "TTS 表单的 Definition 与 conversation.chat.node 渲染器两半都在");
ok(clientSrc.includes("const disposeTtsDefinition = uiConversation.events.register(") && clientSrc.includes("key: TTS_FORM_NODE_KIND"), "两半都注册进宿主：events.register + keyed chat.node 同 key");
ok(/if \(type !== "turn\/start" && type !== "turn\/end" && type !== "tool\/call" && type !== "assistant\/live-chunk"\) return null;/.test(clientSrc) && clientSrc.includes("return { id: String(turn), role: \"start\" };"), "TTS 表的 Match 必须从 turn/start 认领（否则 start.location 落在 step，buildViewNode 取不到 turn 数据）且一律 role:\"start\"");
ok(clientSrc.includes("phase: \"result\"") && clientSrc.includes("argsRaw: call.argsRaw"), "渲染器把 tool/call 的参数拼成卡片认识的 block.call.argsRaw（复用 T3 的卡，不另写一套）");
ok(clientSrc.includes("ttsFormMaterialized") && clientSrc.includes("visibility: \"hidden\""), "materialize 后不返回 null（收回改隐藏，CONV:3204）");
// 真机第 46 轮：location 形状读错（读 location.data 而不是 location.turn.data，还把 get() 返回值当 {value} 信封），
// 两套 Definition 都永远拿不到数据 ⇒ 内联画廊与 TTS 表都不出现。钉死正确读法，防止再退回旧写法。
ok(clientSrc.includes("const turnDataOf = (context) =>") && /const \{ location, store \} = turnDataOf\(context\);/.test(clientSrc), "两个 Definition 都经 turnDataOf 读 turn 数据（location.turn.data）");
ok(!/location\.data\.get\(/.test(clientSrc), "不许再读 location.data（turn location 上没有 data，宿主把数据表挂在 location.turn.data）");
ok(/const published = store \? store\.get\(GALLERY_NODE_KIND\) : undefined;/.test(clientSrc) && /const published = store \? store\.get\(TTS_FORM_NODE_KIND\) : undefined;/.test(clientSrc), "store.get(kind) 直接返回发布值，不再解 {value} 信封（CONV:1949-1951 get 返回 entry.value）");
ok(clientSrc.includes('id: "comfyui.progress"') || clientSrc.includes("comfyui.progress"), "composer dock 那处进度注册还在（dialog 下只留进度行，不是整块撤掉）");

// 真机第 49 轮：锚点不能再用 turn/start（4.025 排在 user/message 8 之前，画廊顶到会话最上面）。
// 现在两个 fold 都在「第一条 comfy 证据」那一刻取 seq 当 anchor：画廊用 tool-call-delta / tool/call，
// TTS 表用 comfy_tts_form 的 tool/call —— 必然晚于 user/message。
ok(/const anchorAt = \(state\) =>\s*\n?\s*state\.anchorSeq === null && Number\.isFinite\(Number\(event\.seq\)\)/.test(clientSrc), "galleryFold 的 anchorAt 只在 anchorSeq 还是 null 时认第一条证据的 seq");
ok(/anchorSeq: Number\(event\.seq\)/.test(clientSrc), "TTS 表 likewise 在第一条 comfy_tts_form tool/call 时定锚");
// 重抽直跑不进内联画廊（由回合尾的「重抽结果」块在本轮下方渲染）；count=3 一轮三抽只按 attempt.index 分轮。
ok(/inlineSourceInTurn\(row, node\) && row\.origin !== "retry"/.test(clientSrc), "内联画廊来源过滤掉 origin:retry");
ok(/const everyIndexed = sorted\.every\(\(source\) => source\.index > 0\);/.test(clientSrc) && /everyIndexed !== true && stamp\(source\) - stamp\(previous\) > INLINE_ROUND_GAP_MS/.test(clientSrc), "分轮：全部带 attempt.index 时只认 index 回绕，时间切只在混合来源时兜底");
// TTS 卡片：筛选切换 / 试听 / 音色×抽的音频结果与保存（第 49 轮新增改进项）。
ok(clientSrc.includes('const TTS_FORM_SAMPLE_ROUTE = "/comfyui/tts/sample"'), "样本试听走插件代理路由，而不是直连 ComfyUI");
ok(clientSrc.includes("const TTS_RESULT_LS_PREFIX"), "矩阵结果落 localStorage（刷新/折叠后结果区还在）");
ok(clientSrc.includes("const canShowAll = allVoices.length > matchedVoices.length") && clientSrc.includes("显示全部（"), "服务端筛过的表可以一键「显示全部」");
ok(clientSrc.includes("ttsVoiceDisplayName(group.voice)") && clientSrc.includes("第 ${row.round} 抽 · seed ${row.seed}"), "结果区按「克隆源 → 第 N 抽」分组，带 seed");
ok(clientSrc.includes("key: `a:${file}`") && clientSrc.includes("controls: true"), "每一段产物给的是可播的 <audio>（不再是画廊格）");
ok(clientSrc.includes("saveResultToSession") && clientSrc.includes("saveResultAs") && clientSrc.includes("/comfyui/assets/save"), "结果区自带 保存（到会话）/ 另存为，跟资产边栏同源");

// 真机第 49 轮修正（用户 m01879 四条）：comfy_tts 仍在名单之外（模型若无视表单自己跑，音频不再以画廊格顶在表格上方）。
// 0.9.6 需求②（T7/C2）：名单加 comfy_inpaint —— 模型带着 image+mask 直跑局部重绘那一轮出了媒体文件，画廊要收；
// 局部重绘【编辑器】表单（comfy_inpaint_form）不在名单里：卡片内「提交修改」走 POST /comfyui/inpaint/run，不给 turnId。
ok(/const GALLERY_TOOL_NAMES = new Set\(\["comfy_generate", "comfy_edit", "comfy_outpaint", "comfy_inpaint", "comfy_video", "comfy_upscale"\]\);/.test(clientSrc), "名单是四枚生成类工具 + 0.9.6 的 comfy_inpaint + 0.9.9 的 comfy_upscale，comfy_tts 仍在名单之外");
ok(/return namedVoice !== "" && pathSet\.has\(namedVoice\) \? \[namedVoice\] : \[\];/.test(clientSrc) && !/const pool = wanted\.length > 0 \? wanted : voicePaths\.slice\(0, 3\)/.test(clientSrc), "表单不再预勾选：suggested / 前 3 个都不自动勾（只有用户点名 voice 时勾那一个）");
ok(clientSrc.includes("new window.Audio(ttsSampleSrc(path))") && !clientSrc.includes("src: ttsSampleSrc(row.path)"), "试听改为点一下播一遍（Audio() 一次性），表里不再挂常驻 <audio controls> 抽屉");
ok(clientSrc.includes("Array.isArray(parsed.runs)") && clientSrc.includes("...prevRuns].slice(0, 12)") && clientSrc.includes("第 ${batchCount - runIndex} 批"), "同一张表多次开始生成：结果区按「第 N 批」追加，不覆盖上一批");
// 真机第 50/52 轮（m02125 / m02851②）：语种不支持时整张卡不渲染 —— 模型硬撞工具时用户不该
// 看到一张永远提交不了的表；结论由工具行与模型转述。
ok(/if \(languageRefused\) \{[\s\S]{0,320}return null;/.test(clientSrc) && clientSrc.includes("window.__dshComfyTtsRefused = payload.language"), "语种不支持 → 整卡 return null（不出表单），只留 __dshComfyTtsRefused 诊断值");
ok(!clientSrc.includes('"data-comfyui-tts-unsupported": "1"'), "…旧的红字结论块已随整卡一起移除，不再有半张表");
ok(clientSrc.includes("script-warn") && clientSrc.includes("payload.warn"), "文本语种不符时卡片显示 warn（琥珀色提醒，不拦提交）");
// 真机第 51 轮（m02644）：①inspect 文本要带 languages（模型此前完全不知道 TTS 支持什么语种）；
// ②卡片表头也要标可读语种；③重抽块点完立刻出现（第一张落盘前先出「正在等待第一张落盘…」）。
const indexSrc = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
ok(/languages=\$\{row\.languages\.length > 0 \? row\.languages\.join\(","\) : "\(none declared\)"\}/.test(indexSrc), "comfy_inspect 渲染行带 languages=（模型能直接读到每个 TTS 条目支持哪些语种）");
ok(clientSrc.includes("可读语种 ${payload.supportedLanguages.join(\"/\")}"), "卡片表头显示「可读语种 …」");
ok(clientSrc.includes("keepEmptyRunning === true && group.running === true") && clientSrc.includes("pending: true"), "重抽实时行允许 0 张时先出行（keepEmptyRunning + pending）");
ok(clientSrc.includes("const retryLiveGroups = (() =>") && clientSrc.includes("byBatch") && clientSrc.includes("retryBatch") && clientSrc.includes("重抽 · 正在生成"), "重抽组按 retryBatch 合并成一行（m03265②：一次重抽的 N 个 attempt 不叠成两层），并按时间升序");
ok(clientSrc.includes("retry-live-${index}-ph-${slotIndex}") && clientSrc.includes("galleryCard(item, { badge: false })"), "重抽实时块先铺占位格、且不带「临时」徽标（m03038②：与首轮画廊同形）");
ok(clientSrc.includes("retryReceiptBlocks") && clientSrc.includes("重抽结果 · ${block.items.length} 张"), "每条重抽回执各成一块（m03038③：跑完不并成同一画廊）");
ok(indexSrc.includes("YOU own translation") && indexSrc.includes("⚠ ${value.warn}"), "comfy_tts_form 描述声明模型负责翻译，渲染行也带上 warn");

/* ---------- 5.7 0.8.6 t5（需求②/④）：格子读「这一回合已落盘的事实」，副本没就绪就不拖 ---------- */
section("5.7 0.8.6 t5：内联画廊不再每过产物带窗口就逐张掉到会话底部（旧 10 分钟 / 0.9.4 I-c 起 25 分钟；用户 m00001 需求②）");
const NOW5 = Date.UTC(2026, 10, 18, 9, 0, 0);
// 一轮已经关闭的回合（closed:true ⇒ 不补「准备中」占位轮，格子数只由来源决定，好比对）
const node7 = {
	turn: 7,
	startedAt: NOW5 - 60_000,
	endedAt: NOW5 - 20_000,
	closed: true,
	comfy: [{ name: "comfy_generate", callId: "", when: NOW5 - 58_000, failed: false }],
};
const doneJob = (id, endedAt, file, extra) => ({
	state: "done",
	promptId: id,
	workflow: "qwen2.1",
	endedAt,
	files: [file],
	session: "s1",
	turnId: 7,
	toolName: "comfy_generate",
	callId: "",
	startedAt: endedAt - 8_000,
	attempt: { index: 1, total: 1 },
	...(extra || {}),
});

/* 11 分钟前与 60 分钟前落盘的两张：这是用户当年看到的现场（旧产物带 10 分钟 ⇒ 两条都在带外）。
   0.9.4 I-c 把那一档抬到 25 分钟之后，11 分钟那条【已经在产物带里】、60 分钟那条仍在带外 ——
   账本这一路不按时窗剪，所以两条照样保底（下面两条钉的就是这个差别）。 */
const ledger5 = new Map();
eq(H.inlineLedgerApply(ledger5, [doneJob("p-11", NOW5 - 11 * 60_000, "tmp/s1/image/a11.png"), doneJob("p-60", NOW5 - 60 * 60_000, "tmp/s1/image/a60.png")], NOW5), 2, "inlineLedgerApply：两条已落盘事实进账（11 分钟前与 60 分钟前各一条）");
const rowsLate = H.inlineLedgerRowsFor(ledger5, "s1", 7);
eq(H.inlineGalleryRoundFiles(H.inlineRoundsFor({ jobs: [], artifacts: [] }, node7, rowsLate)).length, 2, "11 分钟前与 60 分钟前的已落盘产物照旧在这回合的内联格子里（不再「生成时在、过一会儿就消失」；产物带那一路 0.9.4 起留 25 分钟，账本这一路永远保底）");
eq(H.inlineGalleryRoundFiles(H.inlineRoundsFor({ jobs: [], artifacts: [] }, node7)).length, 0, "对照组：既不喂产物带也不喂账本就是 0 张 —— 「掉到会话底部」的前半段就出在实时那侧（产物带按 LIVE_ARTIFACT_WINDOW_MS 剪，那一档的数值钉在 tests/live_strip_fixture_test.cjs：0.9.4 I-c 起 25 分钟 = SINGLE_BAND）");
/* 同一抽在产物带与账本里各有一份：按行 key 只认产物带那条（它的状态更新），不翻倍成两格 */
const dupRounds = H.inlineRoundsFor(
	{ jobs: [], artifacts: [{ key: "p-11|qwen2.1", endedAt: NOW5 - 30_000, files: ["tmp/s1/image/a11-fresh.png"], turnId: 7, toolName: "comfy_generate" }] },
	node7,
	rowsLate,
);
const dupFiles5 = H.inlineGalleryRoundFiles(dupRounds);
eqJson(dupFiles5, ["tmp/s1/image/a60.png", "tmp/s1/image/a11-fresh.png"], "两路来源合成一格时：产物带那份在场（状态更新）、账本里另一抽 a60 也在场 —— 不翻倍成两格");
ok(!dupFiles5.includes("tmp/s1/image/a11.png"), "账本里同一抽的旧那份被丢掉（按行 key 去重，产物带优先）—— 同一张不会画两格、也不会显示成旧状态");
/* 1 分钟内的在飞作业仍旧走实时带那一格，账本不替它伪造 done */
const running5 = { state: "running", promptId: "p-run", workflow: "qwen2.1", startedAt: NOW5 - 40_000, endedAt: null, files: [], session: "s1", turnId: 7, toolName: "comfy_generate", callId: "", attempt: { index: 1, total: 3 } };
const ledger6 = new Map();
eq(H.inlineLedgerApply(ledger6, [running5], NOW5), 0, "账本不替在飞作业伪造事实（state 不是 done 就不进账）");
const roundsRun = H.inlineRoundsFor({ jobs: [running5], artifacts: [] }, node7, H.inlineLedgerRowsFor(ledger6, "s1", 7));
eq(roundsRun.length, 1, "1 分钟内的在飞作业仍构成实时那一格（占位/生成中语义原样，账本没有插一脚）");
eq(roundsRun[0].running, true, "那一轮仍标 running（实时语义不变）");
eq(H.inlineGalleryRoundFiles(roundsRun).length, 0, "在飞作业没落盘就不交文件（publish 给回合尾的清单不会被它污染）");
/* 归属边界：账本不是「把谁的图都塞进这一轮」的口子 */
eq(H.inlineLedgerRowsFor(ledger5, "other-session", 7).length, 0, "账本按会话隔离：别的会话查不到这一会话落盘的事实");
eq(H.inlineLedgerRowsFor(ledger5, "s1", 8).length, 0, "账本按回合隔离：turn8 不会把 turn7 的落盘图挂到自己那一轮");
const ledger7 = new Map();
H.inlineLedgerApply(ledger7, [{ state: "done", promptId: "p-old", workflow: "w", endedAt: NOW5 - 30 * 60_000, startedAt: NOW5 - 31 * 60_000, files: ["tmp/s1/image/legacy.png"], session: "s1" }], NOW5);
eq(H.inlineLedgerRowsFor(ledger7, "s1", 7).length, 1, "旧载荷不带 turnId 的行不在这里被误杀（归属留给 inlineSourceInTurn 的 callId/时间带兜底，0.3.0 那套不变）");
eq(H.inlineGalleryRoundFiles(H.inlineRoundsFor({ jobs: [], artifacts: [] }, node7, H.inlineLedgerRowsFor(ledger7, "s1", 7))).length, 0, "但兜底不等于放行：三件套全缺、时刻又落在本回合窗口之外的，仍不会被硬塞进这一轮");
/* 上限与查询夹逼：长会话不涨、一屏不读爆 */
const ledger8 = new Map();
const many5 = [];
for (let i = 0; i < H.INLINE_LEDGER_CAP + 12; i += 1) many5.push(doneJob(`p-${i}`, NOW5 - i * 1_000, `tmp/s1/image/m${i}.png`));
H.inlineLedgerApply(ledger8, many5, NOW5);
eq(ledger8.size, H.INLINE_LEDGER_CAP, `账本有上限（INLINE_LEDGER_CAP=${H.INLINE_LEDGER_CAP}）：SSE 长跑不会无限攒行`);
eq(H.inlineLedgerRowsFor(ledger8, "s1", 7).length, H.INLINE_LEDGER_ROWS_MAX, `单次查询夹到 INLINE_LEDGER_ROWS_MAX=${H.INLINE_LEDGER_ROWS_MAX}（一屏用不到 96 行，也不该为它排 96 次）`);
/* 去重契约不变：同一路径仍按「最早认领的回合」归属，内联格与回合尾不重复显示 */
const turnKeyS = "t5-dedup-session";
H.publishInlineGalleryShown(turnKeyS, 7, ["tmp/s1/image/shared.png", "tmp/s1/image/a11.png"]);
H.publishInlineGalleryShown(turnKeyS, 8, ["tmp/s1/image/shared.png", "tmp/s1/image/new8.png"]);
eqJson(H.inlineGalleryShownFiles(turnKeyS, 8), ["tmp/s1/image/new8.png"], "同一路径不会在内联格与回合尾各出现一次：turn7 先认领 shared.png，turn8 的清单里就没有它（先到先得那条没动）");
eqJson(H.inlineGalleryShownFiles(turnKeyS, 7), ["tmp/s1/image/shared.png", "tmp/s1/image/a11.png"], "先认领那一轮照旧完整持有（回合尾按这份清单剔图块）");

/* 副本事实：SSE 落地新文件 → 重取一次事实表 → 这一行带着 scaled 出现（从前每会话只取一次，刚出的文件永远查不到） */
const items5 = [{ path: "tmp/s1/image/cat.png", kind: "image", originPath: "tmp/s1/image/cat.png", size: 31_000_000, scaled: true, displayPath: "tmp/s1/image/.thumbs/cat.png", displayBytes: 240_000 }];
const FM5 = H.assetThumbFactsMapOf(items5);
eq(FM5.get("tmp/s1/image/cat.png").scaled, true, "重取后的事实表里这一行 scaled===true（副本就绪）");
ok(String(FM5.get("tmp/s1/image/cat.png").displayPath).includes(".thumbs/"), "displayPath 指向副本那一份（不在原图目录里）");
const withCopy5 = H.assetItemWithThumbFacts({ path: "tmp/s1/image/cat.png", name: "cat.png", kind: "image", live: true }, H.assetThumbFactsOf(FM5, "tmp/s1/image/cat.png"));
ok(String(H.assetDisplaySrcOf(withCopy5)).startsWith("/comfyui/assets/thumb-src/"), "有副本 → 这一格的 src 就是 thumb-src（拖出去携带的是副本字节，不是原图）");
eq(H.inlineTileDragBlockOf(withCopy5), "", "有副本 → 这一格照旧可拖（不去拦它，拖出去携带的就是副本字节）");
const noCopy5 = H.assetItemWithThumbFacts({ path: "tmp/s1/image/cat.png", name: "cat.png", kind: "image", live: true }, undefined);
ok(String(H.assetDisplaySrcOf(noCopy5)).startsWith("/comfyui/assets/raw?path="), "确实没副本时显示仍回退原图（看不见比拖错更糟，这一条没改）");
eq(H.inlineTileDragBlockOf(noCopy5), H.INLINE_THUMB_PENDING_NOTE, "但没副本就要拦下这一次拖拽：几十 MB 的原图不进宿主剪贴板（0.8.5「temp 出图后拖动大图触发客户端报错」那一半）");
ok(H.inlineTileDragBlockOf(noCopy5).includes("副本未就绪"), "拦下的理由本身就是可观察的文案（渲染器把它拼进这一格的 title，hover 看得到为什么暂时拖不动）");
eq(H.inlineTileDragBlockOf(null), H.INLINE_THUMB_PENDING_NOTE, "脏 item / 查不到事实也照样拦（闸门默认成立，不默认放行）");
{
	/* 1.0.0 t24 需求2 之后，「全文件不许出现 draggable:false」这条老规矩的作用面收窄了：
	   托盘那一面整块停拖、显式写 false（见 verify-thumb-display §9 与 verify-asset-drag-resize §16）；
	   【仍在拖的这一面】—— 内联画廊 / 回合尾画廊 —— 照旧不靠关属性，靠拦 dragstart。
	   0.7.3 那轮「关掉可拖属性换来图片变文件名芯片」的教训在这一面一字不改。 */
	const tileAt = clientSrc.indexOf('h("img", { src: assetDisplaySrcOf(item), alt: name, loading: "lazy"');
	const tileWindow = tileAt > 0 ? clientSrc.slice(tileAt, tileAt + 400) : "";
	ok(tileWindow.length >= 400 && !tileWindow.includes("draggable: false"), "内联画廊那一格仍然不写 draggable:false（现势全文件有 draggable:false，但都在已停拖的托盘那一面）：这一面靠拦 dragstart，0.7.3 那轮教训照旧生效");
}
ok(/h\("img", \{ src: assetDisplaySrcOf\(item\), alt: name, loading: "lazy"/.test(clientSrc), "内联画廊那张 <img> 的属性顺序保住那两份套件的片段钉（新增的 onDragStart 排在 loading 之后，不挤进它们钉住的那一段）");

/* 接线形状：账本从两个入口喂、事实表跟着这一轮的文件集合走、还是那一处请求 */
ok(clientSrc.includes("inlineLedgerApply(inlineArtifactLedger, jobs, Date.now())") && /const ingestLiveBatch = \(jobs\) => \{/.test(clientSrc), "账本由 ingestLiveBatch 喂（写在 merge 的调用点，不掺进实时那条链）");
eq((clientSrc.match(/ingestLiveBatch\(payload\.jobs\)/g) || []).length, 2, "SSE 帧与首帧 /comfyui/jobs 两处都走包装（刷新页面后首帧也要把已落盘的补回这一格）");
ok(!/merge\(payload\.jobs\)/.test(clientSrc), "没有第三处绕过包装的 merge(payload.jobs)（漏一个入口就会刷新后先空一阵）");
const mergeBody5 = clientSrc.slice(clientSrc.indexOf("const merge = (incoming) => {"), clientSrc.indexOf("const inlineArtifactLedger"));
ok(mergeBody5.length > 400 && !mergeBody5.includes("inlineArtifactLedger"), "merge 本体一字未改：实时带的时窗/上限/purge 语义原样，live_strip 那 13 枚注入名也不受牵连");
ok(/, roundFileSig\]\);/.test(galleryCode) && galleryCode.includes("const roundFileSig ="), "事实表的 effect 跟着「这一轮的文件集合」走（落地才重取，不是每帧都发）");
eq((galleryCode.match(/inlineGalleryRoundFiles\(rounds\)/g) || []).length, 2, "0.8.6 t5：新签名自己另算，没去复用 inlineGalleryRoundFiles 那枚口径 ⇒ 渲染器里它仍旧只出现两处（认领 + 它自己的依赖）");
ok(galleryCode.includes("roundFileSig"), "这一轮的文件集合签名在渲染器里算出来，交给事实表那枚 effect 当触发条件");
eq((galleryCode.match(/\/comfyui\/assets\?/g) || []).length, 1, "重取用的是同一处请求（不逐格一发，跟 verify-gallery-actions 那条计数钉同源）");
ok(H.INLINE_FACTS_DEBOUNCE_MS > 0 && galleryCode.includes("INLINE_FACTS_DEBOUNCE_MS") && galleryCode.includes("clearTimeout(timer)"), "重取带去抖 + 卸载清定时器（SSE 一帧一渲染，不节流就连发好几发同样的列表请求）");
ok(galleryCode.includes("const dragBlock = inlineTileDragBlockOf(item);") && galleryCode.includes("onDragStart:") && galleryCode.includes("event.preventDefault()") && galleryCode.includes('dragBlock === "" ? "" : '), "闸门接在线上：判定出自纯函数，组件只接线（title 拼上理由 + dragstart 拦下这一次）");
ok(galleryCode.includes("拖拽已拦下") && galleryCode.includes("console.warn("), "拦下的那一刻在控制台留一行说明（真机上看得到这一张为什么暂时拖不动，不是静默失败）");

/* ---------- 5.8 0.8.7 BUG①：thumbTick 的 TDZ（会话流里那一格整块不再渲染） ---------- */
/* 0.8.6 t6 把 thumbTick 塞进两张 effect 的依赖数组，却把那枚 useState 留在依赖数组【后面】
   （旧 client/index.js:7871，而首个依赖数组在旧 :7860）：组件函数体自上而下求值 ⇒ 求值第一个
   依赖数组时 thumbTick 还在 TDZ ⇒ 每次渲染都抛 ReferenceError: Cannot access 'thumbTick'
   before initialization ⇒ React 的渲染边界吞掉错误 ⇒ 这一格永远 return 不了内容（用户报的
   「实时内联画廊再也不出现」）。所以钉三层：源码顺序（声明先于首个依赖数组、也先于第二张）
   ＋ 一份不依赖 React 的最小复现（坏顺序必抛、修好的顺序不抛）。只钉源码顺序不够 —— 依赖写法
   不变、只是把 useState 挪回后面时，只有真跑起来才炸，而这正是 0.8.6 漏掉的那一步。 */
const thumbDeclAt = galleryCode.indexOf("const [thumbTick, setThumbTick] = useState(0);");
const thumbDepAt = galleryCode.indexOf("[sessionId, thumbTick, roundFileSig]");
const thumbDepLastAt = galleryCode.lastIndexOf("[sessionId, thumbTick, roundFileSig]");
ok(thumbDeclAt >= 0 && thumbDepAt >= 0, "0.8.7 BUG①：thumbTick 的 useState 与那两张依赖数组都在 ComfyInlineGallery 的切片里（gStart..gEnd 取得到，钉的不是空切片）");
ok(thumbDeclAt < thumbDepAt, `0.8.7 BUG①：thumbTick 的 useState 必须先于依赖数组声明（TDZ 回归）— 声明 @${thumbDeclAt}，首个依赖数组 @${thumbDepAt}`);
ok(thumbDeclAt >= 0 && thumbDeclAt < thumbDepLastAt, "0.8.7 BUG①：两张依赖数组（事实表重取 + 副本排队）都在声明之后 —— 两处都读 thumbTick，任一处先于声明就整格崩");
const tdzBad = () => new Function("useEffect", "useEffect(function () {}, [thumbTick]); const [thumbTick] = [0];");
let tdzError = null;
try {
	tdzBad()(() => undefined);
} catch (error) {
	tdzError = error;
}
ok(tdzError instanceof ReferenceError, `0.8.7 BUG① 最小复现（坏顺序＝0.8.6 的写法）：依赖数组先引用 thumbTick、const 声明在后 ⇒ 必须抛 ReferenceError，实得 ${tdzError === null ? "没抛错" : tdzError.constructor.name}`);
ok(tdzError instanceof ReferenceError && /thumbTick/.test(String(tdzError.message)), `0.8.7 BUG① 最小复现（坏顺序）：抛的就是 thumbTick 那枚 TDZ（message 命中 /thumbTick/），实得 ${tdzError === null ? "—" : String(tdzError.message)}`);
let tdzFixedError = null;
try {
	new Function("useEffect", "const [thumbTick] = [0]; useEffect(function () {}, [thumbTick]);")(() => undefined);
} catch (error) {
	tdzFixedError = error;
}
ok(tdzFixedError === null, `0.8.7 BUG① 最小复现（好顺序＝本次修复的写法）：const 声明在前、依赖数组在后 ⇒ 不抛错，实得 ${tdzFixedError === null ? "no throw" : String(tdzFixedError.message)}`);

/* ---------- 6. 收尾 ---------- */
console.log(`\n${pass}/${pass + failures.length} assertions passed`);
if (failures.length > 0) {
	for (const line of failures) console.log("FAIL: " + line);
	console.log(`${failures.length} FAILURES`);
	process.exit(1);
}
console.log("ALL PASS");

