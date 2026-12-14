#!/usr/bin/env node
/* dsh-comfyui 0.7.1 需求① —— 画廊「串轮 / 容量被改写」的离线断言（t4）。
 *
 * 用户 m00809 报的现象（docs/0.7.1-design.md §1）：两次任务的产物数不一致时，后一次会把前一次的
 * 画廊【容量】改掉，被挤出的那张跑到上一回合的会话末尾。三条独立的账要一起对：
 *   A) 哪些产物属于这一轮（inlineSourceInTurn 的归属判定）；
 *   B) 这一轮的容量（round.total → 标签「N/M 张」的分母）与格子数（tileSlotsOf）；
 *   C) 回合尾去重清单（publishInlineGalleryShown）有没有把同一张图被两回合交叉认领。
 * 本套把设计文档 §1.2 的四组探针矩阵（P2 / P4 / 反向 P3 / P6）落成固定用例，
 * 外加 §1.5 前四条修复各自的不变量：上界不再是 +Infinity、时间带兜底窄化、
 * 容量 total >= files.length、去重清单先到先得、产物带 total 的两种字段形状都认。
 *
 * 手法与 tests/verify-inline-gallery.mjs 完全一致：把 client/index.js 里那段
 * 「0.3.0 live-draw helpers（pure, DOM-free）」整块 new Function 出来直接调纯函数；
 * liveFileSources 在标记块之后，另切一小段（groupAttr → liveGroupsOwned 之前）单独求值。
 * 全程离线、不写盘。
 */
import fs from "node:fs";
import path from "node:path";
import url from "node:url";

const here = path.dirname(url.fileURLToPath(import.meta.url));
const clientPath = path.join(here, "..", "client", "index.js");
const clientSrc = fs.readFileSync(clientPath, "utf8");

let pass = 0;
const failures = [];
const ok = (cond, msg) => {
	if (cond === true) pass += 1;
	else failures.push(msg);
};
const eq = (got, want, msg) => ok(got === want, `${msg} — 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
const eqJson = (got, want, msg) => ok(JSON.stringify(got) === JSON.stringify(want), `${msg} — 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
const section = (title) => console.log(`\n--- ${title} ---`);
const countOf = (src, needle) => src.split(needle).length - 1;

/* ---------- 0. 取块 ---------- */
section("0. 取块 / 新增常量的档位");
const blockStart = clientSrc.indexOf("/* ---- 0.3.0 live-draw helpers");
const blockEnd = clientSrc.indexOf("/* ---- /live-draw helpers ---- */");
ok(blockStart >= 0 && blockEnd > blockStart, "live-draw helpers 块有起止标记（测试靠它取块）");
const block = clientSrc.slice(blockStart, blockEnd);
const H = new Function(
	`${block}
	return { INLINE_ROUND_GAP_MS, INLINE_SCOPE_SLACK_MS, INLINE_SCOPE_OPEN_MS, INLINE_CALL_NEAR_MS,
		PLACEHOLDER_MAX, tileSlotsOf, inlineSourceOf, inlineSourceInTurn, inlineCluster, inlineRoundsFor,
		inlineGalleryShownFiles, publishInlineGalleryShown, inlineGalleryRoundFiles, GALLERY_TOOL_LABELS };`,
)();

const T0 = 1_737_000_000_000;
/* 0.9.4 I-c（t4）+ I-e（t12 口径纠偏）：RUN_BAND 口径（docs/0.9.4-exploration.md §B 第 3/4 行）。
   作业上限【从 lib/runtime.js 现读】：服务端把 DEFAULT_COMFY_JOB_TIMEOUT_MS 一改，这几条钉立刻红，
   客户端的窗口不会悄悄落后于服务端。
   抽数基数【从 lib/settings.js 现读 COUNT_MAX】：0.9.4 I-e（R-c）发现旧推导用的 MAX_DRAWS = 4 是
   lib/outpaint.js 那张【扩图表单】的 countMax，而工具路（comfy_generate / comfy_edit / comfy_outpaint；
   comfy_video 不在名单里，它单抽 —— lib/runtime.js 对 kind === "video" 直接返回 VIDEO_DRAW_COUNT = 1）
   的抽数闸是 lib/settings.js 的 COUNT_MAX（经 lib/runtime.js 的 resolveDrawCount 生效，也是 index.js
   那四条 zod `.max(COUNT_MAX)` 的同一枚常量）。多抽是顺序提交（docs/0.9.x-backlog.md:254）
   ⇒ 单次调用的最坏跨度 = COUNT_MAX × 作业上限 + 收尾余量。 */
const runtimeSrc = fs.readFileSync(path.join(here, "..", "lib", "runtime.js"), "utf8");
const settingsSrc = fs.readFileSync(path.join(here, "..", "lib", "settings.js"), "utf8");
const jobCapMatch = /DEFAULT_COMFY_JOB_TIMEOUT_MS\s*=\s*([\d_]+)/.exec(runtimeSrc);
const countMaxMatch = /export const COUNT_MAX\s*=\s*([\d_]+)/.exec(settingsSrc);
ok(Boolean(jobCapMatch), "lib/runtime.js exports DEFAULT_COMFY_JOB_TIMEOUT_MS（RUN_BAND 的作业上限从这里现读）");
ok(Boolean(countMaxMatch), "lib/settings.js exports COUNT_MAX（0.9.4 I-e：RUN_BAND 的抽数基数从这里现读，不再从 lib/outpaint.js 的表单 countMax 推）");
const JOB_CAP_MS = jobCapMatch ? Number(jobCapMatch[1].replace(/_/g, "")) : 0;
const DRAW_CAP_TOOL_PATH = countMaxMatch ? Number(countMaxMatch[1].replace(/_/g, "")) : 0;
const RUN_BAND = DRAW_CAP_TOOL_PATH * JOB_CAP_MS + 120_000;
eq(JOB_CAP_MS, 900_000, "0.9.4 契约：服务端作业等待上限 = 15 分钟（同源钉在 tests/probe-0.9.4-timeout.mjs）");
eq(DRAW_CAP_TOOL_PATH, 8, "0.9.4 I-e：工具路抽数闸 = lib/settings.js 的 COUNT_MAX = 8（旧的推导值 4 是 lib/outpaint.js 扩图表单的 countMax，只约束表单那条路，不能拿来推工具路的 RUN_BAND）");
eq(RUN_BAND, 7_320_000, "RUN_BAND = 8 × 900_000 + 120_000 = 7_320_000（≈122 分钟，覆盖 COUNT_MAX 8 抽顺序落盘 + 收尾；旧口径 4 抽 = 3_720_000 ≈62 分钟，选 5–8 抽时早几抽会被剪出本回合）");
eq(H.INLINE_SCOPE_SLACK_MS, 15000, "时间带兜底的 slack 仍是 15s（0.9.4 I-c 裁定【不动】：它量的是时间戳抖动，不是作业时长；上界那一侧由 INLINE_SCOPE_OPEN_MS 管）");
eq(H.INLINE_SCOPE_OPEN_MS, RUN_BAND, "0.9.4 I-c：node.endedAt 缺失时的上界封顶 = RUN_BAND（旧值 120_000 的前提是「一次正常生成也在 120s 内」；服务端等待上限抬到 15 分钟后，endedAt 缺失的恰恰是【正在跑的这一回合】，120s 会把第 2 分钟之后的每一抽判成非本回合）");
eq(H.INLINE_CALL_NEAR_MS, 5000, "callId 反否决的窄带是 5s（0.9.4 I-c：【不动】—— 兜底带越宽，越需要这条只认 5s 调用证据的窄门防串轮）");
eq(H.INLINE_ROUND_GAP_MS, 20000, "同桶切轮的时间档仍是 20s（0.9.4 I-c：【不动】—— 0.9.3+ 每次作业都带 attempt.index ⇒ 走 index 切簇，这条按时刻成簇的兜底在现服务端上是死路径）");
/* 0.9.4 I-c（t4）：【拆开耦合】，改写旧的那条「同档」钉。
   旧口径（0.7.1 需求①）：INLINE_SCOPE_OPEN_MS 与 LIVE_ANCHOR_BEFORE_MS 都取 120_000，实现里另立一份、
   注释点名同源，「两边数值必须一起漂移」。
   新口径：两条窗方向相反，撞在 120_000 上是巧合不是设计 ——
   · LIVE_ANCHOR_BEFORE_MS 是回合尾那条实时行的【下界】余量（主路下界另有前一回合收尾时间，见 F-34）：
     放宽它只会把上一回合的产物挂进本轮，正是 t19 那条 finding 的场景 ⇒ 0.9.4 明确【不跟着抬】，仍 120_000。
   · INLINE_SCOPE_OPEN_MS 是缺 endedAt 时的【上界】封顶 ⇒ 抬到 RUN_BAND。
   于是下面两条钉的是「不同档」，并同时钉住 LIVE_ANCHOR_BEFORE_MS 没被顺手改大。 */
ok(clientSrc.includes("const LIVE_ANCHOR_BEFORE_MS = 120_000"), "回合尾时间链的下界余量仍是 LIVE_ANCHOR_BEFORE_MS = 120_000（0.9.4 I-c：不跟 RUN_BAND 一起抬）");
ok(H.INLINE_SCOPE_OPEN_MS !== H.INLINE_SCOPE_SLACK_MS && H.INLINE_SCOPE_OPEN_MS !== 120_000, "0.9.4 I-c：INLINE_SCOPE_OPEN_MS 已【脱离】与 LIVE_ANCHOR_BEFORE_MS 同档（旧钉要求两者相等）");
eq(H.INLINE_SCOPE_OPEN_MS, 7_320_000, "0.9.4 I-e：INLINE_SCOPE_OPEN_MS 字面档 = 7_320_000（= RUN_BAND，基数纠正为工具路 COUNT_MAX=8；同源见 client/index.js 那段注释与 tests/gallery_fixture_test.cjs 的公式钉。旧档 3_720_000 的基数是表单窗 4 抽）");

/* ---------- 1. 源码形状：+Infinity 没了、窄带与封顶都在 ---------- */
section("1. 源码形状（上界不再是 +Infinity）");
ok(block.includes("Number.POSITIVE_INFINITY") === false, "整块纯函数里不再出现 +Infinity（旧上界写法被彻底替换，不会哪天又漏一条）");
ok(block.includes(": from + INLINE_SCOPE_OPEN_MS") === true, "时间带上界用 from + INLINE_SCOPE_OPEN_MS 封顶");
ok(block.includes("? to : from + INLINE_SCOPE_OPEN_MS") === true, "1b 窄带上界：endedAt 缺失时同样封顶");
ok(countOf(block, "INLINE_SCOPE_OPEN_MS") >= 3, "INLINE_SCOPE_OPEN_MS 在块里至少三处（声明 + 时间带上界 + 1b 上界）");
ok(countOf(block, "INLINE_CALL_NEAR_MS") >= 3, "INLINE_CALL_NEAR_MS 至少三处（声明 + 下界 + 调用证据下界）");
ok(clientSrc.includes('const INLINE_SCOPE_OPEN_MS = 7_320_000;'), "常量字面值写在源码里（不留隐式魔数；0.9.4 I-c 从 120000 抬到旧的 3_720_000，I-e 再按工具路 COUNT_MAX 抬到 7_320_000）");
ok(clientSrc.includes("const INLINE_SCOPE_OPEN_MS = 120000") === false, "0.9.4 I-c：旧字面量 120000 不得残留在这一档上（同源靠公式钉，不靠旧值）");
ok(clientSrc.includes("const INLINE_SCOPE_OPEN_MS = 3_720_000") === false, "0.9.4 I-e：按表单窗 4 抽推的旧档 3_720_000 不得残留（负控腿：把这枚字面退回 3_720_000 ⇒ 本条与上面两条字面/取值钉必须一起红）");

/* ---------- 2. 探针矩阵 P1：两侧都有 callId ⇒ 本来就不复现（基线） ----------
   回合 7 = 一次 count=3 的生成（callId C7a：a1/a2/a3 逐张落盘）；
   回合 8 = 第二次任务只出一张（callId C8b：b1）。两条 bus job 清单对两个回合都可见（合流快照）。 */
section("2. P1 基线：宿主给了 callId ⇒ 两轮各画各的");
const jobOf = (over) => ({ id: `j${Math.random()}`, workflow: "wf", label: "wf", state: "done", files: [], startedAt: T0, sessionId: "s", turnId: "", origin: "tool", ...over });
const a1 = jobOf({ promptId: "p1", attempt: { index: 1, total: 3 }, callId: "C7a", toolName: "comfy_generate", files: ["a1.png"], startedAt: T0 + 1000, endedAt: T0 + 9000 });
const a2 = jobOf({ promptId: "p2", attempt: { index: 2, total: 3 }, callId: "C7a", toolName: "comfy_generate", files: ["a2.png"], startedAt: T0 + 10000, endedAt: T0 + 18000 });
const a3 = jobOf({ promptId: "p3", attempt: { index: 3, total: 3 }, callId: "C7a", toolName: "comfy_generate", files: ["a3.png"], startedAt: T0 + 19000, endedAt: T0 + 27000 });
const b1 = jobOf({ promptId: "p4", attempt: { index: 1, total: 1 }, callId: "C8b", toolName: "comfy_generate", files: ["b1.png"], startedAt: T0 + 34000, endedAt: T0 + 43000 });
const snap = { jobs: [a1, a2, a3, b1], artifacts: [] };
const P1_T7 = { turn: 7, anchorSeq: 100, startedAt: T0, endedAt: T0 + 30000, closed: true, comfy: [{ callId: "C7a", name: "comfy_generate", when: T0 + 1000 }] };
const P1_T8 = { turn: 8, anchorSeq: 200, startedAt: T0 + 33000, endedAt: T0 + 50000, closed: true, comfy: [{ callId: "C8b", name: "comfy_generate", when: T0 + 34000 }] };
const brief = (rounds) => rounds.map((round) => `${round.bucket} tot=${round.total} f=${round.files.length} [${round.files.join(",")}]`);
eqJson(brief(H.inlineRoundsFor(snap, P1_T7)), ["call:C7a tot=3 f=3 [a1.png,a2.png,a3.png]"], "P1：回合 7 只画自己那一轮 3/3");
eqJson(brief(H.inlineRoundsFor(snap, P1_T8)), ["call:C8b tot=1 f=1 [b1.png]"], "P1：回合 8 只画第二次那 1/1");

/* ---------- 3. 探针矩阵 P2：节点侧 callId 为空（宿主没给 / 回合事件被裁窗） ----------
   旧行为（文档 §1.2 逐字）：
     l7 turn8: call:C7a tot=3 f=1 slots=3 [a3]        ← 上一轮的轮跑进新回合
     l8 turn7: call:C7a …;; call:C8b tot=1 f=1 [b1]   ← 第二次那张挂到上一轮末尾
   修完之后 P2 必须与 P1 逐字相同（归属降级不再改写容量）。 */
section("3. P2 矩阵：节点侧 callId 空 ⇒ 归属降级，但两轮仍各画各的");
const P2_T7 = { ...P1_T7, comfy: [{ callId: "", name: "comfy_generate", when: T0 + 1000 }] };
const P2_T8 = { ...P1_T8, comfy: [{ callId: "", name: "comfy_generate", when: T0 + 34000 }] };
eqJson(brief(H.inlineRoundsFor(snap, P2_T7)), brief(H.inlineRoundsFor(snap, P1_T7)), "P2 收敛到 P1：回合 7 的画廊跟宿主给了 callId 时一模一样");
eqJson(brief(H.inlineRoundsFor(snap, P2_T8)), brief(H.inlineRoundsFor(snap, P1_T8)), "P2 收敛到 P1：回合 8 也不再从上一轮借一张");
eq(H.inlineRoundsFor(snap, P2_T8).length, 1, "P2 回归钉：回合 8 里不再出现「call:C7a f=1 slots=3」那种借来的轮");
eq(H.inlineRoundsFor(snap, P2_T7).length, 1, "P2 回归钉：回合 7 末尾不再多出第二次任务那一轮");
eq(H.inlineRoundsFor(snap, P2_T7).some((round) => round.files.includes("b1.png")), false, "被挤出的 b1 不再挂到上一回合会话末尾（用户报的第三条症状）");
const p2turn7 = H.inlineRoundsFor(snap, P2_T7)[0];
eq(H.inlineSourceInTurn(H.inlineSourceOf(a3, false), P2_T7), true, "1b 窄带不误伤自己这一轮：count=3 的第 3 张（开始得晚）仍归回合 7");
eq(H.inlineSourceInTurn(H.inlineSourceOf(b1, false), P2_T7), false, "1b 反否决：b1 开始于 turn/end 之后 ⇒ 不属于回合 7（不落宽时间带）");
eq(H.inlineSourceInTurn(H.inlineSourceOf(b1, false), P2_T8), true, "1b：b1 归它自己的回合 8（窗口内 + 离调用证据 0s）");
eq(H.inlineSourceInTurn(H.inlineSourceOf(a3, false), P2_T8), false, "1b：a3 开始得太早（早于回合 8 的窗口/调用证据）⇒ 不进回合 8");

/* ---------- 4. 窄带的四条边界（§1.5-1 的「±5s 比对」） ---------- */
section("4. 规则 1b 的四条边界（窄带 + 封顶）");
const srcOf = (job) => H.inlineSourceOf(job, false);
const bareNode = { turn: 9, startedAt: T0 + 30000, endedAt: T0 + 60000, closed: true, comfy: [{ callId: "", name: "comfy_generate", when: T0 + 40000 }] };
eq(H.inlineSourceInTurn(srcOf({ promptId: "n1", callId: "X", startedAt: T0 + 41000, endedAt: T0 + 50000, files: ["n.png"], origin: "tool" }), bareNode), true, "1b：抽张开始在本回合窗口内、离调用证据 1s ⇒ 归本回合");
eq(H.inlineSourceInTurn(srcOf({ promptId: "n2", callId: "X", startedAt: T0 + 61000, endedAt: T0 + 62000, files: ["n.png"], origin: "tool" }), bareNode), false, "1b：开始时间晚于 turn/end ⇒ 属于后一次任务，不再靠 +slack 挤进来");
eq(H.inlineSourceInTurn(srcOf({ promptId: "n3", callId: "X", startedAt: T0 + 24000, endedAt: T0 + 45000, files: ["n.png"], origin: "tool" }), bareNode), false, "1b：开始时间早于本回合窗口 6s ⇒ 上一轮的产物，不进本回合");
eq(H.inlineSourceInTurn(srcOf({ promptId: "n4", callId: "X", startedAt: T0 + 32000, endedAt: T0 + 45000, files: ["n.png"], origin: "tool" }), bareNode), false, "1b 的调用证据门：窗口很宽但本回合的 ComfyUI 调用在 40s，32s 开始的不是这一回合发起的");
eq(H.inlineSourceInTurn(srcOf({ promptId: "n5", callId: "X", startedAt: T0 + 35000, endedAt: T0 + 45000, files: ["n.png"], origin: "tool" }), bareNode), true, "1b 边界：刚好 firstCall - 5s ⇒ 仍在容差内（时钟抖动不误伤）");
eq(H.inlineSourceInTurn(srcOf({ promptId: "n6", callId: "X", startedAt: T0 + 34999, endedAt: T0 + 45000, files: ["n.png"], origin: "tool" }), bareNode), false, "1b 边界：越过 5s 容差一毫秒 ⇒ 判给别的回合");
eq(H.inlineSourceInTurn(srcOf({ promptId: "n7", callId: "X", startedAt: T0 + 45000, files: ["n.png"], origin: "tool" }), { ...bareNode, comfy: [] }), true, "1b：节点连 comfy 清单都没有 ⇒ 只用回合事件窗口判（没有调用证据可比）");
eq(H.inlineSourceInTurn(srcOf({ promptId: "n8", callId: "X", startedAt: 0, files: ["n.png"], origin: "tool" }), bareNode), false, "1b：没有开始时刻就不硬判（交 false，不猜时间）");
eq(H.inlineSourceInTurn(srcOf({ promptId: "n9", callId: "X", startedAt: T0 + 41000, endedAt: T0 + 50000, files: ["n.png"], origin: "tool" }), { ...bareNode, endedAt: null }), true, "1b：endedAt 缺失时上界用封顶值，不是一律拒（在飞的回合也要画自己这一轮）");
// 封顶本身：一条极晚的作业在「没有 turn/end」的回合里不再被无限吞。
eq(H.inlineSourceInTurn(srcOf({ promptId: "late1", callId: "X", startedAt: T0 + RUN_BAND + 280_000, endedAt: T0 + RUN_BAND + 281_000, files: ["late.png"], origin: "tool" }), { ...bareNode, endedAt: null }), false, "1b 封顶：比回合开始晚 RUN_BAND+280s 的作业不再算这一回合（旧写法这里是 +Infinity；0.9.4 I-c 前这条fixture 用的是 300_000，因为旧封顶只有 120_000）");
eq(H.inlineSourceInTurn(srcOf({ promptId: "open1", callId: "X", startedAt: T0 + 41000, endedAt: T0 + 50000, files: ["n.png"], origin: "retry", turnId: "" }), P1_T7), false, "retry 却没带 turnId ⇒ 不再落时间带（内联画廊本来就按 origin 把重抽整批挡住）");

/* ---------- 5. 上界不是 Infinity：规则 4 的时间带封顶（三件套全缺那条兜底） ---------- */
section("5. 规则 4 的兜底：窄化 + 封顶（不再有无限上界）");
const openNode = { turn: 11, startedAt: T0, endedAt: null, closed: false, comfy: [] };
const bandSrc = (over) => srcOf({ promptId: "b", startedAt: T0 + 5000, endedAt: T0 + 6000, files: ["x.png"], ...over });
eq(H.inlineSourceInTurn(bandSrc({}), openNode), true, "规则 4 仍在：三件套全缺 + 清单里没有任何 callId ⇒ 按时间带归本回合");
eq(H.inlineSourceInTurn(bandSrc({ startedAt: T0 + 14 * 60_000, endedAt: null }), openNode), true, "0.9.4 I-c 验收：endedAt 缺失（null ⇒ when 退回 startedAt）+ startedAt 在回合开始 14 分钟后（15 分钟级作业跑到一半）⇒ inlineSourceInTurn 仍判本回合。旧封顶 120_000 时这里是 false —— 内联画廊正是在这种回合里中途瞎掉");
eq(H.inlineSourceInTurn(bandSrc({ startedAt: T0 + DRAW_CAP_TOOL_PATH * JOB_CAP_MS, endedAt: null }), openNode), true, "0.9.4 I-e 验收（R-c 的 A5 方向）：工具路选满 COUNT_MAX=8 抽、顺序提交每发各 15 分钟 ⇒ 最后一抽到回合开始后 8×15 = 120 分钟才落盘，仍在这一回合的封顶档内（旧档 3_720_000 ≈62 分钟时这一条是 false，第 5 抽之后全被剪出本回合）");
eq(H.inlineSourceInTurn(bandSrc({ startedAt: T0 + DRAW_CAP_TOOL_PATH * JOB_CAP_MS + 120_000 + 1, endedAt: null }), openNode), false, "0.9.4 I-e 反例：再晚 1 毫秒就越过收尾余量 ⇒ 不算这一回合（封顶仍在，没有因为抬档变成无限）");
eq(H.inlineSourceInTurn(bandSrc({ startedAt: T0 + 1_000_000, endedAt: T0 + 1_001_000 }), openNode), true, "封顶档内（RUN_BAND ≈ 122 分钟之内）：这一回合的画廊仍然兜得住它（旧 120s 档会把这条甩到档外）");
eq(H.inlineSourceInTurn(bandSrc({ startedAt: T0 + RUN_BAND + 200_000, endedAt: T0 + RUN_BAND + 201_000 }), openNode), false, "上界不是 Infinity：没有 turn/end 的回合不再无限期吞后一次任务的产物（P2/T-b 的根因；档外沿从 120s 挪到 RUN_BAND，这条钉的是新外沿之外）");
eq(H.inlineSourceInTurn(bandSrc({ startedAt: T0 + RUN_BAND - 1000, endedAt: T0 + RUN_BAND }), openNode), true, "封顶边界内：endedAt 正好 = 回合开始 + RUN_BAND ⇒ 仍算本回合（闭区间）");
eq(H.inlineSourceInTurn(bandSrc({ startedAt: T0 + RUN_BAND, endedAt: T0 + RUN_BAND + 1 }), openNode), false, "封顶边界外 1ms ⇒ 不算（档位就是档位；旧口径这里是 120s±1ms）");
eq(H.inlineSourceInTurn(bandSrc({ startedAt: T0 + 11500, endedAt: T0 + 11600 }), { turn: 12, startedAt: T0, endedAt: T0, closed: true, comfy: [] }), true, "endedAt === 0（脏值）走封顶分支，不当成合法上界");
eq(H.inlineSourceInTurn(bandSrc({ origin: "tool" }), openNode), false, "兜底只留给真正没有归属键的形状：bus 作业带 origin 时不再走时间带（0.7.1 的窄化，代价见 §5.2 说明）");
// 带 callId 与不带 callId 的两条同时间来源，在同一个节点上分道扬镳：这就是「1b 走窄带、不走 ±15s 宽时间带」的证明。
const nearSplit = { turn: 14, startedAt: T0, endedAt: T0 + 30000, closed: true, comfy: [] };
eq(H.inlineSourceInTurn(bandSrc({ startedAt: T0 + 39000, endedAt: T0 + 40000 }), nearSplit), true, "三件套全缺 ⇒ 走 ±15s 宽时间带：turn/end 后 9s 落盘的仍算这一回合（SSE 常慢一点，那条老约束没动）");
eq(H.inlineSourceInTurn(bandSrc({ callId: "C9z", startedAt: T0 + 39000, endedAt: T0 + 40000 }), nearSplit), false, "同一条时间、但带 callId ⇒ 走 1b 窄带：开始于 turn/end 之后就不算这一回合（P2 那两道缝的正解）");
eq(H.inlineSourceInTurn(bandSrc({ turnId: "11" }), openNode), true, "带 turnId 的走规则 3（相等就算），不受时间带窄化影响");
eq(H.inlineSourceInTurn(bandSrc({}), P1_T7), false, "本回合清单里有 callId 证据 ⇒ 没有归属键的来源不再靠时间带挂进来（known 非空 ⇒ 兜底关闭）");

/* ---------- 6. 探针矩阵 P4：同回合两次调用 + 来源侧 callId/attempt 全缺 ----------
   旧行为（文档 §1.2 逐字）：l10 turn7: tool:comfy_generate tot=1 f=4 slots=4 [a1,a2,a3,b1]
   ⇒ 标签「4/1 张」配 4 格，正是用户看到的「容量 1、格子不变」。 */
section("6. P4 矩阵：容量不变量 total >= files.length（标签与格子同一口径）");
const bareJob = (n, startedAt, file) => jobOf({ promptId: `m${n}`, toolName: "comfy_generate", files: [file], startedAt, endedAt: startedAt + 6000, origin: "", turnId: "" });
const bareCallA = [bareJob(1, T0 + 1000, "a1.png"), bareJob(2, T0 + 10000, "a2.png"), bareJob(3, T0 + 19000, "a3.png")];
const bareCallB = [bareJob(4, T0 + 35000, "b1.png")];
const P4_T7 = { turn: 7, startedAt: T0, endedAt: T0 + 30000, closed: true, comfy: [{ callId: "", name: "comfy_generate", when: T0 + 1000 }] };
const p4rounds = H.inlineRoundsFor({ jobs: [...bareCallA, ...bareCallB], artifacts: [] }, P4_T7);
eqJson(brief(p4rounds), ["tool:comfy_generate tot=4 f=4 [a1.png,a2.png,a3.png,b1.png]"], "P4：桶键与旧行为相同（同一次桶、7s 间隔不切轮），但容量从 1 变成 4 —— 4/4 而不是 4/1");
for (const round of p4rounds) {
	ok(round.total >= round.files.length, `容量不变量：total(${round.total}) 不小于已落盘 ${round.files.length} 张`);
	const slots = H.tileSlotsOf({ total: round.total, files: round.files }, true);
	eq(slots.length, round.total, "容量不变量的落点：格子数与标签分母同一个数（total ≤ PLACEHOLDER_MAX 时恒等）");
	eqJson(slots.map((slot) => slot.file), round.files, "不变量不会凭空多出占位格：已落盘的那几张仍在原位，file:null 只剩补出来的格子");
}
eq(p4rounds[0].total, 4, "P4 的显式钉：分母 = 4（旧口径这里会是 1）");
eq(H.tileSlotsOf({ total: 1, files: ["a1.png", "a2.png", "a3.png", "b1.png"] }, true).length, 4, "格子那边从来不截断超额文件（旧写法为何必然「容量 1、格子 4」的依据）");
// 占位语义没被推平：total 大于已落盘时仍然补占位格。
const phRound = H.inlineRoundsFor({ jobs: [jobOf({ promptId: "ph1", attempt: { index: 1, total: 4 }, callId: "P9", toolName: "comfy_generate", files: ["only.png"], startedAt: T0 + 1000, endedAt: T0 + 2000 })], artifacts: [] }, { turn: 13, startedAt: T0, endedAt: T0 + 9000, closed: true, comfy: [{ callId: "P9", name: "comfy_generate", when: T0 + 500 }] });
eq(phRound[0].total, 4, "占位语义不变：服务端自报 count=4 仍是 4（不变量只抬分母，不改自报值）");
eq(H.tileSlotsOf({ total: phRound[0].total, files: phRound[0].files }, true).filter((slot) => slot.file === null).length, 3, "还差三张 ⇒ 三格占位（「一开始就有 N 格」那条需求② 没退化）");
eq(H.tileSlotsOf({ total: 99, files: ["x.png"] }, true).length, H.PLACEHOLDER_MAX, "格子数仍受 PLACEHOLDER_MAX 夹住（布局上限，另一条账）");
eq(countOf(block, "const total = Math.max(declared, files.length);"), 1, "容量不变量的实现就在源码里那一行（Math.max(declared, files.length)）");

/* ---------- 7. 探针矩阵 P5 / 反向 P3 ---------- */
section("7. P5（attempt 护栏仍在）与反向 P3（1 张 → 3 张）");
const p5jobs = [...bareCallA.map((job) => ({ ...job, attempt: { index: job.startedAt === T0 + 1000 ? 1 : job.startedAt === T0 + 10000 ? 2 : 3, total: 3 } })), ...bareCallB.map((job) => ({ ...job, attempt: { index: 1, total: 1 } }))];
const p5rounds = H.inlineRoundsFor({ jobs: p5jobs, artifacts: [] }, P4_T7);
eqJson(brief(p5rounds), ["tool:comfy_generate tot=3 f=3 [a1.png,a2.png,a3.png]", "tool:comfy_generate tot=1 f=1 [b1.png]"], "P5：来源带 attempt.index 时回绕切轮正确（index 是这条路上的护栏，仍然有效）");
const c1 = jobOf({ promptId: "q1", attempt: { index: 1, total: 1 }, callId: "C7a", toolName: "comfy_generate", files: ["x1.png"], startedAt: T0 + 1000, endedAt: T0 + 9000 });
const d1 = jobOf({ promptId: "q2", attempt: { index: 1, total: 3 }, callId: "C8b", toolName: "comfy_generate", files: ["y1.png"], startedAt: T0 + 34000, endedAt: T0 + 43000 });
const d2 = jobOf({ promptId: "q3", attempt: { index: 2, total: 3 }, callId: "C8b", toolName: "comfy_generate", files: ["y2.png"], startedAt: T0 + 44000, endedAt: T0 + 52000 });
const d3 = jobOf({ promptId: "q4", attempt: { index: 3, total: 3 }, callId: "C8b", toolName: "comfy_generate", files: ["y3.png"], startedAt: T0 + 53000, endedAt: T0 + 61000 });
const snapReverse = { jobs: [c1, d1, d2, d3], artifacts: [] };
const P3_T7 = { turn: 7, startedAt: T0, endedAt: T0 + 20000, closed: true, comfy: [{ callId: "", name: "comfy_generate", when: T0 + 1000 }] };
const P3_T8 = { turn: 8, startedAt: T0 + 33000, endedAt: T0 + 70000, closed: true, comfy: [{ callId: "", name: "comfy_generate", when: T0 + 34000 }] };
eqJson(brief(H.inlineRoundsFor(snapReverse, P3_T7)), ["call:C7a tot=1 f=1 [x1.png]"], "反向 P3：前一轮只出一张时，后一轮那三张不再整排挂到上一轮末尾");
eqJson(brief(H.inlineRoundsFor(snapReverse, P3_T8)), ["call:C8b tot=3 f=3 [y1.png,y2.png,y3.png]"], "反向 P3：那三张归它们自己的回合（3/3 配 3 格）");
ok(H.inlineRoundsFor(snapReverse, P3_T7).every((round) => round.files.some((file) => file.startsWith("y")) === false), "反向 P3 的逐字回归钉：回合 7 里一条 y* 都不许出现");

/* ---------- 8. 探针矩阵 P6：直跑重抽不进内联画廊 ---------- */
section("8. P6：重抽走回合尾，内联画廊一格不画");
const r1 = jobOf({ promptId: "k1", attempt: { index: 1, total: 2 }, state: "done", files: ["k1.png"], startedAt: T0 + 40000, endedAt: T0 + 45000, turnId: "7", origin: "retry" });
const r2 = jobOf({ promptId: "k2", attempt: { index: 2, total: 2 }, state: "done", files: ["k2.png"], startedAt: T0 + 46000, endedAt: T0 + 52000, turnId: "7", origin: "retry" });
eq(H.inlineRoundsFor({ jobs: [r1, r2], artifacts: [] }, P1_T7).length, 0, "P6：origin=retry 的批次不进内联画廊（0.5.0 真机第 49 轮那条过滤没退化）");
eq(H.inlineSourceInTurn(srcOf(r1), P1_T7), true, "P6 的口径：重抽作业【归属】仍按 turnId 认这一回合 —— 把它挡在画廊外的是桶过滤那一步，不是归属");
ok(clientSrc.includes('inlineSourceInTurn(row, node) && row.origin !== "retry"'), "P6 的落点：inlineRoundsFor 的来源过滤仍在（窄化归属没有把它顶掉）");
eq(H.inlineRoundsFor({ jobs: [r1, r2], artifacts: [] }, P2_T7).length, 0, "P6 在节点侧 callId 缺失时同样成立（归属降级也不影响重抽不进内联）");
eq(H.inlineRoundsFor({ jobs: [a1, a2, a3, r1, r2], artifacts: [] }, P1_T7).length, 1, "首轮 + 重抽同时在场：内联画廊只有首轮那一轮");

/* ---------- 9. 去重清单先到先得（§1.5-3） ---------- */
section("9. 回合尾去重清单：同一张图只归最早认领它的回合");
const SESSION = "gs-scope";
eq(H.publishInlineGalleryShown(SESSION, 7, ["a1.png", "a2.png", "a3.png"]), true, "回合 7 交出它的三张");
eq(H.publishInlineGalleryShown(SESSION, 8, ["a3.png", "b1.png"]), true, "回合 8 的清单里 a3 已被更早的回合认领 ⇒ 只剩 b1，仍算变化");
eqJson(H.inlineGalleryShownFiles(SESSION, 8), ["b1.png"], "先到先得：更晚的回合不再把 a3 计入自己的容量（P2 的交叉认领被掐掉）");
eqJson(H.inlineGalleryShownFiles(SESSION, 7), ["a1.png", "a2.png", "a3.png"], "更早的回合那份不动（去重不会把先认领那一份抠掉）");
eq(H.inlineGalleryShownFiles(SESSION, 7).some((file) => H.inlineGalleryShownFiles(SESSION, 8).includes(file)), false, "两份清单不再交叉（shown(turn7) ∩ shown(turn8) = ∅）");
eq(H.publishInlineGalleryShown(SESSION, 8, ["a3.png", "b1.png"]), false, "同一份清单再 publish 一遍仍 false（渲染环那条约束没动）");
eq(H.publishInlineGalleryShown("other-session", 8, ["a3.png"]), true, "别的会话不受影响（回合键带 sessionId）");
eqJson(H.inlineGalleryShownFiles("other-session", 8), ["a3.png"], "别的会话里同一张路径照常登记（跨会话不共享认领）");
eq(H.publishInlineGalleryShown(SESSION, 9, ["a9.png"]), true, "更晚的回合先登记自己那张");
eq(H.publishInlineGalleryShown(SESSION, 6, ["a9.png", "c6.png"]), true, "更早的回合反过来登记 ⇒ 不被「更早」挡（只有更早的【已有】认领才挡）");
eqJson(H.inlineGalleryShownFiles(SESSION, 6), ["a9.png", "c6.png"], "先到先得按回合号比，不按 publish 的先后顺序");
eqJson(H.inlineGalleryShownFiles(SESSION, 9), ["a9.png"], "晚回合那份保留原样（互不回滚）");
const dirtyTurnKey = SESSION;
eq(H.publishInlineGalleryShown(dirtyTurnKey, "7x", ["zz.png"]), true, "回合号不是数字也照常记账（旧约束：脏 turn 不炸）");
eqJson(H.inlineGalleryShownFiles(dirtyTurnKey, "7x"), ["zz.png"], "非数字回合号那份能读回");
eq(H.publishInlineGalleryShown(dirtyTurnKey, 8, ["zz.png"]), true, "非数字回合那份不参与「更早回合」比较 ⇒ 不会挡住数字回合（宁可多记一笔，也不因脏 turn 丢账）");
eqJson(H.inlineGalleryShownFiles(SESSION, 8), ["zz.png"], "publish 是「整份替换」语义（渲染端每次交的是该回合全部已展示路径），先到先得只做删除、不做追加");
eq(countOf(block, "inlineGalleryClaimedEarlier(sessionId, turn, file)"), 1, "先到先得的判定就在 publish 的清洗循环里（一处，不散落）");

/* ---------- 10. 字段形状统一：liveFileSources 读 total 两种形状都认 ---------- */
section("10. 产物带的 total：平铺字段与 attempt 对象都认（§1.5-4）");
const segStart = clientSrc.indexOf("const groupAttr = (value) =>");
const segEnd = clientSrc.indexOf("const liveGroupsOwned");
ok(segStart >= 0 && segEnd > segStart, "能按 groupAttr → liveGroupsOwned 切出 liveFileSources 那一小段（测试靠它求值）");
const G = new Function(`${clientSrc.slice(segStart, segEnd)}
	return { groupAttr, liveFileSources };`)();
ok(clientSrc.includes("Number(artifact.attempt?.total ?? artifact.total) || 0"), "实现用的就是契约里那个式子：Number(artifact.attempt?.total ?? artifact.total) || 0");
ok(clientSrc.includes("Number(artifact.attempt && artifact.attempt.total) || 0") === false, "旧的只读 attempt.total 写法已不在源码里（产物带来源永远 total=0 的根因）");
const bandFlat = G.liveFileSources([], [{ workflow: "wf", endedAt: T0, files: ["a.png"], total: 3, index: 2 }]);
eq(bandFlat[0].total, 3, "产物带的平铺 total 现在读得到（merge 写的是平铺字段，见 client/index.js merge 那段）");
eq(G.liveFileSources([], [{ workflow: "wf", endedAt: T0, files: ["a.png"], attempt: { index: 1, total: 2 } }])[0].total, 2, "带 attempt 对象的形状照常认（在飞/新形状不回归）");
eq(G.liveFileSources([], [{ workflow: "wf", endedAt: T0, files: ["a.png"], attempt: { index: 1, total: 2 }, total: 3 }])[0].total, 2, "两种都有时 attempt 优先（与作业那条同口径）");
eq(G.liveFileSources([], [{ workflow: "wf", endedAt: T0, files: ["a.png"] }])[0].total, 0, "两种都没有仍是 0（不猜张数，退回旧服务端语义）");
eq(G.liveFileSources([{ state: "done", endedAt: T0, workflow: "wf", files: ["a.png"], attempt: { index: 1, total: 4 } }], [])[0].total, 4, "作业分支不变：job.attempt.total 仍是那条来源");
const bandRetry = G.liveFileSources([], [{ workflow: "wf", endedAt: T0, files: ["r1.png"], origin: "retry", turnId: "7", total: 3, index: 1 }]);
eq(bandRetry[0].total, 3, "重抽走产物带时 total 也读得到 ⇒ 回合尾重抽行的占位格现在能预扩（slotCount = max(total, 已落盘, 1)）");
eq(Math.max(bandRetry[0].total, bandRetry[0].files.length, 1), 3, "回合尾那个块的 slotCount 口径：3 格（旧实现这里永远是 1，占位格永不预扩）");

/* ---------- 11. 端到端不变量：每一轮「标签分母 == 格子数」 ---------- */
section("11. 全矩阵扫描：容量与格子恒等");
const nodes = [["P1_T7", P1_T7], ["P1_T8", P1_T8], ["P2_T7", P2_T7], ["P2_T8", P2_T8], ["P3_T7", P3_T7], ["P3_T8", P3_T8], ["P4_T7", P4_T7], ["open", openNode]];
const snaps = [["A", snap], ["B", snapReverse], ["C", { jobs: [...bareCallA, ...bareCallB], artifacts: [] }], ["D", { jobs: [a1, a2, a3, r1, r2], artifacts: [] }]];
let scanned = 0;
for (const [tag, node] of nodes) {
	for (const [snapTag, snapshot] of snaps) {
		for (const round of H.inlineRoundsFor(snapshot, node)) {
			scanned += 1;
			ok(round.total >= round.files.length, `${tag}/${snapTag} 的轮 ${round.bucket}：total(${round.total}) >= files(${round.files.length})`);
			const slots = H.tileSlotsOf({ total: round.total, files: round.files }, true);
			ok(round.total === 0 || slots.length === Math.min(round.total, H.PLACEHOLDER_MAX), `${tag}/${snapTag} 的轮 ${round.bucket}：格子数(${slots.length}) 与标签分母(${round.total}) 同一口径`);
			ok(slots.length >= round.files.length, `${tag}/${snapTag} 的轮 ${round.bucket}：格子数不少于已落盘张数`);
		}
	}
}
ok(scanned >= 12, `扫描覆盖了 ${scanned} 个轮（矩阵真的跑到，不是空转）`);

/* ---------- 12. 渲染器那两条读法没有被绕过（源码级钉） ---------- */
section("12. 渲染器口径：标签分母与格子数都读 round.total");
ok(clientSrc.includes("const rawSlots = tileSlotsOf({ total: round.total, files: round.files }, true);"), "格子数读 round.total（不变量补在算 total 那一步，两边同时受益）");
ok(clientSrc.includes("${round.files.length}/${round.total} 张"), "标签的分母也读 round.total（同一口径，不需要再补第二处）");
ok(/pending: false,\s*total,\s*files,/.test(block), "rounds.push 直接用它算出的 total（标签与格子共用同一个变量，不在渲染端另算一遍）");
ok(/const declared = ordered\.reduce\(/.test(block), "自报容量改名 declared（不变量不会把服务端自报的值丢掉，只是抬到不低于已落盘张数）");

console.log(`\n断言 ${pass} 条全部通过。`);
if (failures.length > 0) {
	console.log(`\n失败 ${failures.length} 条：`);
	for (const line of failures) console.log(`  - ${line}`);
	process.exit(1);
}
