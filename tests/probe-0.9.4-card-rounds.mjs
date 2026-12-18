#!/usr/bin/env node
/*
probe-0.9.4-card-rounds.mjs — T1 勘探探针（docs/0.9.4-exploration.md §D-#20）：
「多轮内联画廊真机只留最后一轮」的三条假设，在纯函数层离线判定；不碰产品码。

在测什么（backlog docs/0.9.x-backlog.md:278 登记的三条假设）：
  (a) outpaintRoundAppendOf 的「同 cardRun 原位替换」会不会把相邻两轮并成一行；
  (b) outpaintCardRoundsRestoreOf 的 5 轮保留窗 + 卡片记忆 LRU 8 会不会把旧轮丢掉；
  (c) 卡片记忆键 comfyui.outpaint.card.<sessionId>.<callId> 里的 callId 每次工具调用都是新的
      ⇒ 用户「连着两轮生成」= 两张卡，各自只存自己那一轮（口径之争，不是 bug）。

钉法照抄 tests/verify-0.9.3-client.mjs §0 的切片（同一对锚点，别自造边界）：
BASE_SRC = cut("const ComfyBoundaryBase =", "class ComfyTtsCardBoundary")，
REGION_SRC = cut('const OUTPAINT_FORM_RUN_ROUTE = "/comfyui/outpaint/run";', "function ComfyTtsFormCardSafe")，
再用同一组外部桩求值。这一段里没有真网络、没有真 localStorage（storage 我自己造），
所以每条读数都可复现，不依赖真机时序。

跑法：node tests/probe-0.9.4-card-rounds.mjs
*/

import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const CLIENT_SRC = readFileSync(join(ROOT, "client/index.js"), "utf8");

let checks = 0;
let failed = 0;
const ok = (cond, label) => {
	checks += 1;
	if (!cond) {
		failed += 1;
		console.log(`FAIL: ${label}`);
	}
};
const eq = (actual, expected, label) => ok(Object.is(actual, expected), `${label} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);

const cut = (from, to, what) => {
	const i = CLIENT_SRC.indexOf(from);
	const j = CLIENT_SRC.indexOf(to);
	ok(i >= 0 && j > i, `切片锚点 ${what}：start=${i} end=${j}`);
	return i >= 0 && j > i ? CLIENT_SRC.slice(i, j) : "";
};

const BASE_SRC = cut("const ComfyBoundaryBase =", "class ComfyTtsCardBoundary", "边界基类段");
const REGION_SRC = cut('const OUTPAINT_FORM_RUN_ROUTE = "/comfyui/outpaint/run";', "function ComfyTtsFormCardSafe", "扩图卡段");
ok(REGION_SRC.includes("const outpaintRoundAppendOf ="), "(a) 的被试函数在这段里");
ok(REGION_SRC.includes("const outpaintCardRoundsRestoreOf ="), "(b) 的被试函数在这段里");
ok(REGION_SRC.includes("const outpaintCardPrefKeyOf ="), "(c) 的键生成在这段里");

const oneLine = (re) => {
	const m = CLIENT_SRC.match(re);
	return m ? m[0] : "";
};
const ASSET_MEDIA_BROKEN_OF = new Function(`${oneLine(/const assetMediaBrokenOf = [^\n]*/)}\nreturn assetMediaBrokenOf;`)();
const ASSET_RAW_SRC_OF = new Function(`${oneLine(/const assetRawSrcOf = [^\n]*/)}\nreturn assetRawSrcOf;`)();

const h = (tag, props, ...kids) => ({ tag, props: props || {}, children: kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false) });
const ReactStub = {
	createElement: h,
	isValidElement: (n) => !!n && typeof n === "object" && n.tag,
	useState: (init) => [typeof init === "function" ? init() : init, () => {}],
	useRef: (init) => ({ current: init }),
	useMemo: (fn) => fn(),
	useCallback: (fn) => fn,
	useEffect: () => {},
	useLayoutEffect: () => {},
	useImperativeHandle: () => {},
	forwardRef: (fn) => fn,
	memo: (fn) => fn,
	createContext: (def) => ({ _c: def }),
	useContext: (ctx) => ctx._c,
	useReducer: (fn, init) => [init, () => {}],
	useSyncExternalStore: (sub, get) => get(),
	Component: class {
		constructor(p) {
			this.props = p;
		}
	},
};
const WINDOW_STUB = {
	addEventListener: () => {},
	removeEventListener: () => {},
	matchMedia: () => ({ matches: false, addEventListener: () => {}, addListener: () => {} }),
	requestAnimationFrame: (fn) => 1,
	cancelAnimationFrame: () => {},
	innerWidth: 1200,
	innerHeight: 800,
	devicePixelRatio: 1,
	navigator: { clipboard: { writeText: async () => {} } },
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
	"subscribeLive",
	`${BASE_SRC}\n${REGION_SRC}\nreturn {` +
		"OUTPAINT_CARD_PREFS_PREFIX, OUTPAINT_CARD_PREFS_VERSION, OUTPAINT_CARD_PREFS_KEEP, OUTPAINT_CARD_ROUND_LIMIT, OUTPAINT_CARD_TILE_LIMIT, OUTPAINT_CARD_RUN_PATTERN, OUTPAINT_CARD_PREFS_DEBOUNCE_MS," +
		"outpaintCardRunOf, outpaintCardPrefKeyOf, outpaintCardPrefsReadOf, outpaintCardPrefsWriteOf, outpaintCardPrefsPruneOf, outpaintCardSnapshotOf, outpaintCardRestoreOf," +
		"outpaintRoundOf, outpaintRoundAppendOf, outpaintRoundMergeOf, outpaintRoundMapOf, outpaintRoundFoldNoteOf, outpaintRoundSeqSeedOf };",
);
const api = factory(
	ReactStub,
	h,
	WINDOW_STUB,
	ASSET_MEDIA_BROKEN_OF,
	ASSET_RAW_SRC_OF,
	() => h("div", { "data-stub-lightbox": "true" }, "灯箱桩"),
	async () => 0,
	"comfy_outpaint",
	() => () => {},
);

/* 我自己造的 localStorage：只需要 key(i)/length/getItem/setItem/removeItem。 */
const fakeStorage = () => {
	const map = new Map();
	return {
		map,
		get length() {
			return map.size;
		},
		key: (i) => [...map.keys()][i] ?? null,
		getItem: (k) => (map.has(k) ? map.get(k) : null),
		setItem: (k, v) => void map.set(k, String(v)),
		removeItem: (k) => void map.delete(k),
	};
};

const DRAFT = { mode: "pixels", pads: { left: 16, right: 16, top: 16, bottom: 16 }, ratios: {}, ratio: "9:16", mp: 1, width: null, height: null, scale: 1, snap: 16, count: 2, prompt: "" };
const VIEW = { zoom: 1, panX: 0, panY: 0, fitLock: 0 };

/* 一轮 = cardRun + total 格（格子号从 1 起，与服务端 attempt.index / 回执 slots 同源）。
   filled 控制「几格落了文件」，用来模拟跑完 vs 半途。 */
const round = (cardRun, seq, total = 2, filled = total) => {
	const r = api.outpaintRoundOf(cardRun, seq, `pixels · 抽 ${total} 张`, total);
	for (let i = 0; i < filled; i += 1) {
		r.slots[i] = { slot: i + 1, files: [`tmp/s/x/out-${cardRun}-${i + 1}.png`], ok: true, error: "" };
	}
	return r;
};

console.log("=== 0.9.4 #20：卡内轮次留存 —— 三条假设的离线读数 ===");
console.log(`常量：ROUND_LIMIT=${api.OUTPAINT_CARD_ROUND_LIMIT} TILE_LIMIT=${api.OUTPAINT_CARD_TILE_LIMIT} PREFS_KEEP=${api.OUTPAINT_CARD_PREFS_KEEP} DEBOUNCE=${api.OUTPAINT_CARD_PREFS_DEBOUNCE_MS}ms PREFIX="${api.OUTPAINT_CARD_PREFS_PREFIX}"`);

/* ---------- T1 (a)：同一张卡里连点 6 次「生成扩图」会不会被并成一行 ----------
   cardRun 由 outpaintCardRunOf(callId, seq, Date.now()) 造（现势 client/index.js:12269-12270：seq 每次提交 +1）
   ⇒ 同一张卡内 cardRun 必不相同，(a) 的前提根本不成立。 */
{
	const callId = "call-7f3a91c2";
	const runs = [];
	for (let seq = 1; seq <= 6; seq += 1) runs.push(api.outpaintCardRunOf(callId, seq, 1_765_000_000_000 + seq * 1000));
	ok(new Set(runs).size === runs.length, "T1 同一 callId + seq 递增 ⇒ 六个 cardRun 互不相同（(a) 的前提不成立）");
	ok(runs.every((run) => api.OUTPAINT_CARD_RUN_PATTERN.test(run)), "T1 造出的 run 都过服务端同款正则（不是畸形输入）");
	let st = { rounds: [], folded: 0 };
	for (let i = 0; i < runs.length; i += 1) st = api.outpaintRoundAppendOf(st, round(runs[i], i + 1), api.OUTPAINT_CARD_ROUND_LIMIT);
	eq(st.rounds.length, api.OUTPAINT_CARD_ROUND_LIMIT, "T1 卡内连点 6 次 ⇒ 屏上留 5 行（= ROUND_LIMIT），不是「只剩 1 行」");
	eq(st.folded, 1, "T1 真被截掉的只有第 1 轮 ⇒ folded 恰 1");
	eq(st.rounds.at(-1).seq, 6, "T1 最后一行是最新那一轮（seq 单调）");
	eq(api.outpaintRoundFoldNoteOf(st.folded), `另有 1 轮已折叠（卡内只保留最近 ${api.OUTPAINT_CARD_ROUND_LIMIT} 轮）`, "T1 折叠注口径（数字 = 真被截掉的轮数）");
	console.log(`T1 (a) 同一张卡连点 6 次 → 行数 ${st.rounds.length}、folded ${st.folded} ⇒ 「同 cardRun 原位替换」不会跨轮吞行`);
}

/* ---------- T2 (a) 成立【唯一】前提的反证：cardRun 真相同时会怎样 ---------- */
{
	let st = { rounds: [], folded: 0 };
	st = api.outpaintRoundAppendOf(st, round("run-same-000001", 1, 2, 2), api.OUTPAINT_CARD_ROUND_LIMIT);
	st = api.outpaintRoundAppendOf(st, round("run-same-000001", 1, 2, 1), api.OUTPAINT_CARD_ROUND_LIMIT);
	eq(st.rounds.length, 1, "T2 同一个 cardRun 两次 ⇒ 原位替换成一行（t17④ 立它的目的：重抽填回原行，不多出一行）");
	ok(st.rounds[0].slots.some((slot) => Array.isArray(slot.files) && slot.files.length > 0), "T2 替换保留的是先填上的那些文件（append 命中即替换整行，见 :11279 起）");
	console.log("T2 (a) 只有在 cardRun 相同时才吞行 ⇒ 而 cardRun = callId+seq+时间戳，同一张卡内不可能相同（T1）");
}

/* ---------- T3 (a) 的另一前提：cardRun 是空串（老路径 / 没走 submitOutpaint） ---------- */
{
	let st = { rounds: [], folded: 0 };
	st = api.outpaintRoundAppendOf(st, round("", 1), api.OUTPAINT_CARD_ROUND_LIMIT);
	st = api.outpaintRoundAppendOf(st, round("", 2), api.OUTPAINT_CARD_ROUND_LIMIT);
	eq(st.rounds.length, 2, "T3 cardRun 全是空串 ⇒ append 只 push、从不原位替换 ⇒ (a) 在这个前提下也不成立");
	const mapped = api.outpaintRoundMapOf({ rounds: [round("", 1)], folded: 0 }, "", () => ({ closed: true }));
	eq(mapped.rounds[0].closed, false, "T3 outpaintRoundMapOf 对空 cardRun 是 no-op（不会把两轮的槽混成一行）");
	console.log("T3 (a) 空 cardRun 也不会覆盖上一行 ⇒ 假设 (a) 在三种前提下都不成立");
}

/* ---------- T4 (c)：两次【不同的工具调用】= 两个 callId = 两个存储键 = 各自只存自己那一轮 ----------
   这正是真机「内联画廊 · 1 轮」的形状：submitOutpaint 提交前只读【自己那张卡】的键
   （outpaintCardPrefsReadOf(cardStorage(), cardKey) → outpaintRoundMergeOf，现势 client/index.js:12262-12268）。 */
{
	const storage = fakeStorage();
	const sessionId = "sess-0.9.4";
	const cardA = "call-AAAAAAAA";
	const cardB = "call-BBBBBBBB";
	const keyA = api.outpaintCardPrefKeyOf(sessionId, cardA);
	const keyB = api.outpaintCardPrefKeyOf(sessionId, cardB);
	ok(keyA !== "" && keyB !== "" && keyA !== keyB, "T4 两个 callId ⇒ 两个不同的存储键（键里带 callId）");
	// 卡 A：同一张卡里连点两次
	let stA = { rounds: [], folded: 0 };
	stA = api.outpaintRoundAppendOf(stA, round(api.outpaintCardRunOf(cardA, 1, 1_765_000_000_000), 1), api.OUTPAINT_CARD_ROUND_LIMIT);
	stA = api.outpaintRoundAppendOf(stA, round(api.outpaintCardRunOf(cardA, 2, 1_765_000_001_000), 2), api.OUTPAINT_CARD_ROUND_LIMIT);
	eq(api.outpaintCardPrefsWriteOf(storage, keyA, api.outpaintCardSnapshotOf(DRAFT, VIEW, stA, 1_765_000_002_000)), true, "T4 卡 A 的快照写盘成功");
	// 卡 B：自己那一轮
	let stB = { rounds: [], folded: 0 };
	stB = api.outpaintRoundAppendOf(stB, round(api.outpaintCardRunOf(cardB, 1, 1_765_000_005_000), 1), api.OUTPAINT_CARD_ROUND_LIMIT);
	api.outpaintCardPrefsWriteOf(storage, keyB, api.outpaintCardSnapshotOf(DRAFT, VIEW, stB, 1_765_000_006_000));
	const restoredA = api.outpaintCardRestoreOf(api.outpaintCardPrefsReadOf(storage, keyA));
	const restoredB = api.outpaintCardRestoreOf(api.outpaintCardPrefsReadOf(storage, keyB));
	ok(restoredA !== null && restoredB !== null, "T4 两张卡的快照都读得回来（版本戳/草稿消毒没把整份丢掉）");
	eq(restoredA.rounds.rounds.length, 2, "T4 卡 A 留存 2 轮 ⇒ 同卡多提交存得下来，留存机制本身没坏");
	eq(restoredB.rounds.rounds.length, 1, "T4 卡 B 只有 1 轮 ⇒ 真机那句「内联画廊 · 1 轮」就是这个形状");
	const merged = api.outpaintRoundMergeOf({ rounds: restoredB.rounds.rounds, folded: restoredB.rounds.folded }, { rounds: [], folded: 0 }, api.OUTPAINT_CARD_ROUND_LIMIT);
	eq(merged.rounds.length, 1, "T4 B 卡那次 merge（磁盘∪内存）拿不到 A 卡的两轮 ⇒ 跨 callId 聚合在今天的代码里做不到");
	ok(restoredA.rounds.rounds.every((r) => r.cardRun.startsWith(`${cardA}-`)), "T4 A 卡的 run 里嵌的是 A 的 callId ⇒ 换卡也不会撞键");
	console.log(`T4 (c) 两个 callId ⇒ 键 A ${restoredA.rounds.rounds.length} 轮 / 键 B ${restoredB.rounds.rounds.length} 轮 ⇒ 真机症状被「两轮 = 两张卡」完全解释`);
}

/* ---------- T5 (b)：卡片记忆 LRU —— 只有卡片数 > KEEP 才可能丢【整张卡】 ---------- */
{
	const storage = fakeStorage();
	for (let i = 1; i <= 11; i += 1) {
		const key = api.outpaintCardPrefKeyOf("sess-lru", `call-${String(i).padStart(4, "0")}`);
		api.outpaintCardPrefsWriteOf(storage, key, api.outpaintCardSnapshotOf(DRAFT, VIEW, { rounds: [round(`run-${i}-00000001`, 1)], folded: 0 }, 1_765_000_000_000 + i));
	}
	eq(storage.length, api.OUTPAINT_CARD_PREFS_KEEP, `T5 写 11 张卡 ⇒ 盘上只留 ${api.OUTPAINT_CARD_PREFS_KEEP} 条（LRU 按快照 savedAt 淘汰最旧）`);
	const keys = [];
	for (let i = 0; i < storage.length; i += 1) keys.push(storage.key(i));
	ok(keys.some((k) => k.endsWith(".call-0011")), "T5 最新那张卡（call-0011）不会被自己挤掉");
	ok(!keys.some((k) => k.endsWith(".call-0001")), "T5 最旧那张卡（call-0001）确实被淘汰了");
	console.log(`T5 (b) LRU 只在卡片数 > ${api.OUTPAINT_CARD_PREFS_KEEP} 时丢整张卡；用户那次的「两轮」远不到 8 张 ⇒ (b) 不是「只剩最后一轮」的成因`);
}

/* ---------- T6 (b) 的另一半：restore 的 5 轮保留窗（跨刷新读回） ---------- */
{
	const storage = fakeStorage();
	const key = api.outpaintCardPrefKeyOf("sess-restore", "call-RRRRRRRR");
	let st = { rounds: [], folded: 0 };
	for (let seq = 1; seq <= 9; seq += 1) st = api.outpaintRoundAppendOf(st, round(api.outpaintCardRunOf("call-RRRRRRRR", seq, 1_765_000_100_000 + seq), seq), api.OUTPAINT_CARD_ROUND_LIMIT);
	api.outpaintCardPrefsWriteOf(storage, key, api.outpaintCardSnapshotOf(DRAFT, VIEW, st, 1_765_000_110_000));
	const back = api.outpaintCardRestoreOf(api.outpaintCardPrefsReadOf(storage, key));
	eq(back.rounds.rounds.length, api.OUTPAINT_CARD_ROUND_LIMIT, `T6 9 轮写回再读回 ⇒ ${api.OUTPAINT_CARD_ROUND_LIMIT} 行（保留窗按设计工作）`);
	eq(back.rounds.folded, 4, "T6 折叠账 4 = 真被截掉的轮数（9-5）");
	ok(back.rounds.rounds.every((r) => api.OUTPAINT_CARD_RUN_PATTERN.test(r.cardRun)), "T6 读回的 run 全部通过服务端同款正则（不会因消毒被清成空串）");
	console.log(`T6 (b) 保留窗确实只留 ${api.OUTPAINT_CARD_ROUND_LIMIT} 行，但「只剩最后一轮」要 5→1 ⇒ 保留窗不是成因`);
}

/* ---------- T7 (c) 的变体：拿不到 sessionId / callId ⇒ 记忆通道整条静默关闭 ---------- */
{
	eq(api.outpaintCardPrefKeyOf("sess-x", ""), "", "T7 callId 缺失 ⇒ 键是空串（prefsReadOf 对空键返回 null ⇒ 不读不写）");
	eq(api.outpaintCardPrefKeyOf("", "call-AAAAAAAA"), "", "T7 sessionId 缺失 ⇒ 同上");
	const storage = fakeStorage();
	eq(api.outpaintCardPrefsWriteOf(storage, "", api.outpaintCardSnapshotOf(DRAFT, VIEW, { rounds: [round("run-z-00000001", 1)], folded: 0 }, 1_765_000_200_000)), false, "T7 空键写入被拒");
	eq(storage.length, 0, "T7 盘上零条 ⇒ 没有 callId 的那一轮连自己那一轮都留不住（刷新即失）");
	console.log("T7 没有 callId ⇒ 卡片记忆整条通道静默关闭（真机判定要看卡片节点的 callId 与 localStorage 里有没有那枚键）");
}

console.log("\n=== 真机最小复现判定法（写进 docs/0.9.4-exploration.md §D-#20）===");
console.log("P1 同一张扩图卡里连点两次「生成扩图」（或卡内两枚重抽之一）⇒ 首行应写「内联画廊 · 2 轮」。");
console.log("   读到 2 轮 ⇒ 留存机制没坏，(a)(b) 出局，剩下的就是 (c) 口径问题：用户那两次是【两轮对话】= 两张卡。");
console.log("   读到 1 轮 ⇒ 才需要查 (a)：Console 里读 comfyui.outpaint.card.* 的 rounds[].cardRun 是否相同。");
console.log("P2 在 Chat 里再要一轮扩图（新一次 comfy_outpaint 调用）⇒ 会话里出现【第二张卡】，两张各写「1 轮」。");
console.log("   这是 (c) 的正面证据：卡片节点按回合 materialize（kind=comfyui-outpaint-form，每回合一份，client/index.js:800-847），记忆键带 callId。");
console.log("P3 Console：Object.keys(localStorage).filter(k => k.startsWith('comfyui.outpaint.card.')) ⇒ 一次调用一枚键；");
console.log("   若做了两轮对话却只有一枚键 ⇒ 那一轮没拿到 callId（T7 那条路），根因换到宿主事件侧，不再是轮次留存。");

console.log(`\n${failed === 0 ? "ALL PASS" : "FAILED"} ${checks - failed}/${checks}`);
process.exit(failed === 0 ? 0 : 1);
