/* tests/assets_fixture_test.cjs — 0.4.0 资产托盘（需求 8/9/10）的离线回归网。
 *
 * 手法与其它 fixture 套件一致：不复制副本，直接从 client/index.js 源码切**真代码**求值。
 *   1) 「0.4.0 asset-tray helpers」标记块（剥掉块注释后 new Function）→ 纯函数 + 常量；
 *   2) AssetsPanel 的源码切片 + 全文 grep → 接线是否真的接上了（订阅 live store 而不是
 *      自己再开一条 SSE、卸载清定时器、滚动位置、高亮、× 的 class、滑块形状）。
 * 断言刻意盯住三条容易回退的点：
 *   需求 8：自动刷新不能闪 loading、不能叠发、隐藏页不发、可见后补一次、定时器要清；
 *   需求 9：× 的显隐只能来自 CSS（内联 style 会盖过 :hover / :focus-within / @media），
 *           触屏 hover:none 必须常显，灯箱只留「关闭」；
 *   需求 10：滑杆每一档都要肉眼换布局（1fr 轨道会吞掉行程），换行阈值降到 460~500，
 *           inline 时控件收紧，域和步长仍是 120~360 / 20。
 * 不 spawn 子进程（DSH 文件沙箱里被捕获的管道 stdio 会 EPERM），纯字符串 + 求值断言。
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

/** 取 startNeedle 所在行到 endNeedle 所在行之间的源码（end 默认不含）。 */
function sliceBetween(startNeedle, endNeedle, { includeEnd = false } = {}) {
	const start = lines.findIndex((line) => line.includes(startNeedle));
	if (start < 0) throw new Error(`anchor not found: ${startNeedle}`);
	const end = lines.findIndex((line, index) => index > start && line.includes(endNeedle));
	if (end < 0) throw new Error(`anchor not found after start: ${endNeedle}`);
	return lines.slice(start, includeEnd ? end + 1 : end).join("\n");
}

const countMatches = (re) => (source.match(re) || []).length;

/* ---- 1) 求值纯函数块 ---- */
const MARK_START = "/* ---- 0.4.0 asset-tray helpers";
const MARK_END = "/* ---- /asset-tray helpers ---- */";
const blockStart = lines.findIndex((line) => line.includes(MARK_START));
const blockEnd = lines.findIndex((line) => line.includes(MARK_END));
ok(blockStart >= 0 && blockEnd > blockStart, "纯函数块的两个标记都在（缺一个就没法离线求值）");
const blockSource = lines
	.slice(blockStart, blockEnd + 1)
	.join("\n")
	.replace(/\/\*[\s\S]*?\*\//g, "")
	.trim();
const make = new Function(
	`${blockSource}
	return { ASSET_TICK_MS, ASSET_POLL_MS, ASSET_RECONCILE_MS, ASSET_HIGHLIGHT_MS, ASSET_ROOMY_PX, ASSET_CARD_MIN, ASSET_CARD_MAX, ASSET_CARD_DEFAULT, ASSET_DELETE_STYLE_ID, ASSET_DELETE_CSS, isDocumentHidden, clampAssetCard, assetRoomy, assetGridTemplate, assetInlineBoxStyle, assetQuery, newAssetPaths, liveArtifactCount, assetPollDecision, assetPollIntervalMs, ensureAssetCardCss, findScrollParent };`,
);
const A = make();
ok(typeof A.assetGridTemplate === "function" && typeof A.assetPollDecision === "function", "纯函数块能求值出网格与轮询小件");

/* ---- 2) 常量就是需求的数值（4s 兜底 / 1s 高亮 / 阈值 460~500）---- */
eq(A.ASSET_POLL_MS, 4000, "需求 8：兜底轮询 4s");
ok(A.ASSET_RECONCILE_MS > A.ASSET_POLL_MS, "需求 8：SSE 通着时对账间隔比兜底轮询慢（事件才是主路）");
eq(A.ASSET_HIGHLIGHT_MS, 1000, "需求 8：新卡片高亮 1s");
ok(A.ASSET_TICK_MS > 0 && A.ASSET_TICK_MS <= 1000, `需求 8：决策 tick 不大于 1s（got ${A.ASSET_TICK_MS}）`);
ok(A.ASSET_ROOMY_PX >= 460 && A.ASSET_ROOMY_PX <= 500, `需求 10b：换行阈值落在 460~500（got ${A.ASSET_ROOMY_PX}）`);
eq(A.ASSET_CARD_MIN, 120, "卡片宽度域下限");
eq(A.ASSET_CARD_MAX, 360, "卡片宽度域上限");
eq(A.ASSET_CARD_DEFAULT, 200, "卡片宽度默认值");

/* ---- 3) 需求 10a：滑杆每一档都得换个布局（定宽轨道，1fr 已死）---- */
const sizeSlice = sliceBetween("const sizeControl = (inline) =>", "const ratioControl =");
const attrMatch = sizeSlice.match(/min:\s*"(\d+)",\s*max:\s*"(\d+)",\s*step:\s*"(\d+)"/);
ok(Boolean(attrMatch), "滑杆仍然写死了 min/max/step（不能被改成无约束）");
const [attrMin, attrMax, attrStep] = (attrMatch || ["0", "0", "0", "0"]).slice(1).map(Number);
eq(attrMin, A.ASSET_CARD_MIN, "滑杆下限 = ASSET_CARD_MIN");
eq(attrMax, A.ASSET_CARD_MAX, "滑杆上限 = ASSET_CARD_MAX");
eq(attrStep, 20, "滑杆步长仍是 20");
const stops = [];
for (let value = attrMin; value <= attrMax; value += attrStep) stops.push(value);
eq(stops.length, 13, "120…360 / 20 一共 13 档");
const templates = stops.map((value) => A.assetGridTemplate(value));
eq(new Set(templates).size, stops.length, "13 档 → 13 种不同轨道（每档都肉眼换排布）");
ok(templates.every((css) => /^repeat\(auto-fill, \d+px\)$/.test(css)), "轨道是定宽 repeat(auto-fill, Npx)");
ok(templates.every((css) => !css.includes("1fr") && !css.includes("minmax")), "轨道里没有 1fr / minmax（1fr 会把行程吞成同一个布局）");
ok(!source.includes("minmax(${cardSize}"), "资产网格不再有 minmax(cardSize, 1fr)");
eq(A.assetGridTemplate(999), `repeat(auto-fill, ${A.ASSET_CARD_MAX}px)`, "轨道对越界值也 clamp");

/* ---- 4) clampAssetCard / assetRoomy 边界 ---- */
eq(A.clampAssetCard(119), 120, "clamp：小于下限抬到 120");
eq(A.clampAssetCard(361), 360, "clamp：大于上限压到 360");
eq(A.clampAssetCard(207.6), 208, "clamp：四舍五入取整");
eq(A.clampAssetCard("240"), 240, "clamp：字符串数字可用");
eq(A.clampAssetCard(Number.NaN), A.ASSET_CARD_DEFAULT, "clamp：坏值退回默认 200");
eq(A.clampAssetCard(undefined), A.ASSET_CARD_DEFAULT, "clamp：缺省退回默认 200");
eq(A.assetRoomy(A.ASSET_ROOMY_PX - 1), false, "阈值前一行不算富余");
eq(A.assetRoomy(A.ASSET_ROOMY_PX), true, "阈值当行算富余（含边界）");
eq(A.assetRoomy(560), true, "面板常态 560 宽 → 控件并到同一行");
eq(A.assetRoomy(420), false, "窄面板 → 滑块换行占满");
ok(source.includes("const measure = () => setRoomy(assetRoomy(node.clientWidth));"), "资产托盘测宽走 assetRoomy，不再硬写 620");
ok(!/setRoomy\(node\.clientWidth >= 620\)/.test(source), "旧的 620 阈值绝迹");

/* ---- 5) 需求 10b：inline 时控件收紧，别挤别人 ---- */
const inlineBox = A.assetInlineBoxStyle(true);
const stackedBox = A.assetInlineBoxStyle(false);
eq(inlineBox.flex, "0 1 auto", "inline 时不再 0 1 210px 那种硬占位");
ok(inlineBox.maxWidth === "200px", "inline 时最宽 200px");
ok(Number.parseInt(inlineBox.minWidth, 10) >= 150, "inline 时下限 150px");
eq(stackedBox.flex, "1 1 100%", "换行时占满整行");
ok(sizeSlice.includes("...assetInlineBoxStyle(inline)"), "sizeControl 用的是共享的收紧样式");
ok(sizeSlice.includes("灯箱大小"), "滑块标签仍在");

/* ---- 6) 需求 9：× 的显隐只能来自 CSS ---- */
const css = A.ASSET_DELETE_CSS;
ok(css.includes(".dsh-comfyui-asset-del { opacity: 0; pointer-events: none;"), "默认 opacity:0 + pointer-events:none");
ok(css.includes(".dsh-comfyui-asset-card:hover .dsh-comfyui-asset-del"), "卡片 :hover 时出现");
ok(css.includes(".dsh-comfyui-asset-card:focus-within .dsh-comfyui-asset-del"), "键盘 Tab 到卡片内也出现（focus-within）");
ok(css.includes("opacity: 1; pointer-events: auto;"), "出现时把 opacity 和 pointer-events 一起打开，否则点不到");
ok(css.includes("@media (hover: none)"), "触屏（hover:none）常显，不然手机上删不掉");
ok(css.includes("#d92d20"), "危险色写在 CSS 里（内联已撤，别再靠 JS 上色）");
ok(css.includes("#b42318"), "悬停加深的颜色也在 CSS 里");
ok(css.indexOf(":disabled") > css.indexOf("@media (hover: none)"), ":disabled 放最后，才盖得住显隐规则");
eq(A.ASSET_DELETE_STYLE_ID, "dsh-comfyui-asset-del-css", "注入用的 style id 固定（幂等靠它）");

/* ---- 7) 查询串 / 新卡片 diff / live 计数 ---- */
eq(A.assetQuery("all", ""), "/comfyui/assets?scope=all&sessionId=", "scope=all 且没会话就不带值");
eq(A.assetQuery("session", "s 1"), "/comfyui/assets?scope=session&sessionId=s%201", "会话 id 要转义");
eq(A.newAssetPaths([{ path: "a" }, { path: "b" }], [{ path: "b" }, { path: "c", name: "c" }, { path: "c" }]), ["c"], "只挑新增的 path，重复的不算两条");
eq(A.newAssetPaths([], []), [], "两边都空 → 没有新增");
eq(A.newAssetPaths(null, [{ path: "x" }]), ["x"], "旧列表缺失也不炸");
eq(A.newAssetPaths([{ path: "a" }], [{ path: "a" }]), [], "内容没变就不高亮（别每次刷新都闪）");
eq(A.liveArtifactCount([{ files: ["a", "b"] }, { files: "nope" }, null]), 2, "live 产物计数只数真数组");
eq(A.liveArtifactCount(undefined), 0, "live 快照缺失 → 0");

/* ---- 8) 需求 8：轮询状态机 ---- */
const idle = { lastTickAt: 0, owed: false, inFlight: false };
eq(A.assetPollDecision(idle, 1000, true, 4000).action, "skip", "document.hidden 期间一律不刷");
eq(A.assetPollDecision(idle, 1000, true, 4000).next.owed, true, "隐藏期间记一笔欠账");
eq(A.assetPollDecision({ ...idle, owed: true }, 1500, false, 4000).action, "refresh", "回到前台马上补一次（不看计时器）");
eq(A.assetPollDecision(idle, 3999, false, 4000).action, "skip", "没到 4s 不刷");
eq(A.assetPollDecision(idle, 4000, false, 4000).action, "refresh", "到 4s 就刷");
eq(A.assetPollDecision({ ...idle, lastTickAt: 9000 }, 10000, false, 4000).action, "skip", "上一次刷新会重置计时");
eq(A.assetPollDecision({ ...idle, inFlight: true }, 99999, false, 4000).action, "skip", "正在飞的不叠第二发");
const stepped = A.assetPollDecision(idle, 4000, false, 4000);
eq(stepped.next.owed, false, "发出去就把欠账清掉");
eq(stepped.next.lastTickAt, 4000, "发出去就把时间记进状态");
eq(idle.lastTickAt, 0, "状态机不改入参（React ref 靠换对象才生效）");
eq(A.assetPollDecision(undefined, 4000, false, undefined).action, "refresh", "空状态 + 缺 pollMs 也不炸，按默认 4s");
ok(typeof A.isDocumentHidden === "function", "isDocumentHidden 是小件（Node 里不炸）");
eq(A.isDocumentHidden(), false, "Node 环境没有 document → 视为可见");

/* ---- 8b) 需求 8 收口：兜底节奏按页签定（全部资产态收不到别的会话的事件） ---- */
ok(typeof A.assetPollIntervalMs === "function", "兜底间隔是个纯小件（能在 Node 里逐条断言）");
eq(A.assetPollIntervalMs("all", true, 4000, 16000), 4000, "全部资产态：SSE 通着也按 4s，不会被拖到 16s");
eq(A.assetPollIntervalMs("all", false, 4000, 16000), 4000, "全部资产态：SSE 断了同样是 4s");
eq(A.assetPollIntervalMs("session", true, 4000, 16000), 16000, "当前会话态 + SSE 通着：事件是主路，慢对账 16s");
eq(A.assetPollIntervalMs("session", false, 4000, 16000), 4000, "当前会话态 + SSE 断了：退回 4s 兜底");
eq(A.assetPollIntervalMs(undefined, false, 4000, 16000), 4000, "scope 缺值按会话态处理，最坏也不会比 4s 慢");
eq(A.assetPollIntervalMs(undefined, true, undefined, undefined), A.ASSET_RECONCILE_MS, "参数缺失退模块常量（会话态 + 通着 = 16s）");
eq(A.assetPollIntervalMs("all", true, undefined, undefined), A.ASSET_POLL_MS, "参数缺失退模块常量（全部资产 = 4s）");
// 页签从「当前会话」切到「全部资产」：下一 tick 就按 4s 走，新文件最迟 4s 内出现。
const switched = { ...idle, lastTickAt: 40000 }; // 40s 时刚在会话态刷过一次
const switchedGap = A.assetPollIntervalMs("all", true, A.ASSET_POLL_MS, A.ASSET_RECONCILE_MS);
eq(A.assetPollDecision(switched, 41000, false, switchedGap).action, "skip", "切换后第一 tick（离上次 1s）还不刷");
eq(A.assetPollDecision(switched, 43000, false, switchedGap).action, "skip", "离上次 3s：仍不到 4s，不刷");
eq(A.assetPollDecision(switched, 44000, false, switchedGap).action, "refresh", "切到全部资产后按 4s 节奏刷（不是 16s）");
eq(A.assetPollDecision({ ...switched, lastTickAt: 44000 }, 60000, false, switchedGap).action, "refresh", "刷完重置计时：下一发 4s 后（48000）就该在 60000 之前发过");
// 同一时刻若还按旧的「只看 SSE」规则，会话态通着要 16s 才刷 → 两档差值就是收口的意义。
const sessionGap = A.assetPollIntervalMs("session", true, A.ASSET_POLL_MS, A.ASSET_RECONCILE_MS);
eq(A.assetPollDecision(switched, 44000, false, sessionGap).action, "skip", "对照：会话态 44s 还不该刷（16s 档）");
eq(A.assetPollDecision(switched, 56000, false, sessionGap).action, "refresh", "对照：会话态到 16s（56s）才刷");
let firedAt = 0;
for (let now = 41000; now <= 61000 && !firedAt; now += A.ASSET_TICK_MS) {
	const step = A.assetPollDecision(switched, now, false, A.assetPollIntervalMs("all", true, A.ASSET_POLL_MS, A.ASSET_RECONCILE_MS));
	switched.lastTickAt = step.next.lastTickAt;
	if (step.action === "refresh") firedAt = now;
}
eq(firedAt, 44000, "按 tick 模拟：切到全部资产后新文件最迟 4s + 一个 tick 内刷出来");
ok(A.ASSET_TICK_MS <= 1000, "决策 tick 不慢于 1s（4s 节奏的实际误差上限）");

/* ---- 9) findScrollParent：宿主是自定义滚动容器 ---- */
const scroller = { scrollHeight: 900, clientHeight: 300, parentElement: null };
const middle = { scrollHeight: 300, clientHeight: 300, parentElement: scroller };
const panel = { scrollHeight: 100, clientHeight: 100, parentElement: middle };
eq(A.findScrollParent(panel), scroller, "往上找到第一个真能滚的祖先");
eq(A.findScrollParent({ scrollHeight: 10, clientHeight: 10, parentElement: null }), null, "没有可滚祖先就返回 null（调用方退回 window）");
eq(A.findScrollParent(null), null, "节点缺失也不炸");
ok(A.findScrollParent({ scrollHeight: 305, clientHeight: 300, parentElement: null }) === null, "只多 5px 的溢出当作不能滚（要 +4 以上）");

/* ---- 10) 接线：自动刷新真的挂在 AssetsPanel 上 ---- */
const panelSlice = sliceBetween("function AssetsPanel({ sessionId, sendUser })", "function ComfyTurnGallery");
ok(panelSlice.includes("ensureAssetCardCss()"), "挂载时注入 × 的 CSS");
ok(panelSlice.includes("subscribeLive("), "自动刷新订阅 t4 的 live store（/comfyui/progress）");
ok(/subscribeLive\(\s*\(snapshot\)\s*=>\s*\{[\s\S]*?\},\s*sessionId,?\s*\);/.test(panelSlice), "t2-A：订阅时把本会话报给 store（资产面板也是「当前会话」的申报者之一）");
ok(!/new EventSource\(/.test(panelSlice), "AssetsPanel 绝不自己开第二条 SSE");
ok(panelSlice.includes("liveArtifactCount("), "产物计数一涨就刷（不是每 tick 盲刷）");
ok(panelSlice.includes("window.setInterval") && panelSlice.includes("ASSET_TICK_MS"), "兜底靠 1s 决策 tick");
ok(panelSlice.includes("assetPollDecision("), "tick 里走纯状态机");
ok(panelSlice.includes("assetPollIntervalMs(scope, liveFeedAlive(), ASSET_POLL_MS, ASSET_RECONCILE_MS)"), "需求 8：兜底节奏由 assetPollIntervalMs 按 scope 决定（全部资产恒 4s）");
ok(!panelSlice.includes("liveFeedAlive() ? ASSET_RECONCILE_MS : ASSET_POLL_MS"), "只看 SSE 通不通的旧三元已退役（会把全部资产态拖到 16s）");
ok(/const liveFeedAlive = \(\) => liveSource !== null;/.test(source), "需求 8：liveFeedAlive 就是看那条 SSE 在不在（onerror 置 null 即失效）");
ok(/const interval = assetPollIntervalMs\(scope,/.test(panelSlice), "tick 每轮都重新按 scope 取间隔（页签一切下一 tick 就换档）");
ok(/\}, \[silentRefresh, scope, sessionId\]\);/.test(panelSlice), "自动刷新 effect 把 scope 与 sessionId 挂进依赖：切页签或切会话会重建 ticker（闭包不会拿旧值，t2-A 也让 store 知道当前会话）");
ok(panelSlice.includes('document.addEventListener("visibilitychange"'), "监听可见性");
ok(panelSlice.includes('document.removeEventListener("visibilitychange"'), "卸载时摘掉可见性监听");
ok(panelSlice.includes("window.clearInterval("), "卸载时清掉 tick");
ok(panelSlice.includes("window.clearTimeout(") && panelSlice.includes("timersRef"), "卸载时清掉高亮定时器（不泄漏）");
ok(/unsubscribeLive\(\)/.test(panelSlice), "卸载时退订 live store");
const silentSlice = sliceBetween("const silentRefresh = useCallback(", "let unsubscribeLive = null;");
ok(silentSlice.includes('cache: "no-store"'), "后台刷新绕开缓存");
ok(!silentSlice.includes('setStatus("loading")'), "后台刷新不闪「读取资产列表…」");
ok(silentSlice.includes("newAssetPaths(itemsRef.current"), "只高亮真新增的卡片");
ok(silentSlice.includes("findScrollSelfOrParent(panelRef.current)"), "刷新前找回滚动容器（0.7.0 需求⑦ A1：panelRef 挂在内层滚动层上，先问这层自己能不能滚）");
ok(silentSlice.includes("scroller.scrollTop = scrollTop"), "刷新后把 scrollTop 原样写回");
ok(silentSlice.includes("pollRef.current.owed = true"), "刷新失败留旧列表 + 记欠账（不清空）");
ok(sliceBetween("const markHighlight = useCallback(", "const silentRefresh").includes("ASSET_HIGHLIGHT_MS"), "高亮 1s 后自动摘掉");
ok(panelSlice.includes("itemsRef.current = items"), "items 有镜像，diff 才拿得到旧列表");
ok(panelSlice.includes("ref: panelRef"), "面板根节点挂了 ref");

/* ---- 11) 接线：× / 卡片 class 与灯箱 ---- */
ok(panelSlice.includes('className: "dsh-comfyui-asset-card"'), "卡片带 class（CSS 靠它判显隐）");
ok(panelSlice.includes('className: "dsh-comfyui-asset-del"'), "× 带 class");
ok(!panelSlice.includes("onMouseEnter: () => setHoverDelete") && !panelSlice.includes("onMouseLeave: () => setHoverDelete"), "JS 里的 hover 状态机已删（CSS 才是显隐来源）");
eq(countMatches(/hoverDelete/g), 0, "全文件不再残留 hoverDelete");
const delStyle = sliceBetween("const cardDeleteStyle = (disabled) => ({", "const cardActionRowStyle");
ok(!delStyle.includes("opacity"), "cardDeleteStyle 里不再内联 opacity（会盖过 CSS 淡入）");
ok(!delStyle.includes("background") && !delStyle.includes("color:"), "cardDeleteStyle 里不再内联颜色（会盖过 :hover 加深）");
ok(delStyle.includes('cursor: disabled ? "default" : "pointer"'), "禁用态只留游标提示");
ok(panelSlice.includes("cardDeleteStyle(busy === item.path)"), "× 的 style 只传 disabled");
ok(panelSlice.includes("highlight.has(item.path)"), "新卡片描品牌色一圈");
const lightboxSlice = sliceBetween("const lightbox = open", "const glassBarStyle");
eq((lightboxSlice.match(/"关闭"/g) || []).length, 1, "灯箱只留「关闭」");
ok(!lightboxSlice.includes("remove(") && !lightboxSlice.includes("saveToSession("), "灯箱里没有删除/保存按钮（都在卡片上）");

/* ---- 12) 老规矩不能回潮 ---- */
eq(countMatches(/new EventSource\(/g), 1, "全插件仍然只有一条 SSE");
eq(countMatches(/accept: "\.md/g), 1, "仍然只有一个 .md 文件选择器");
ok(panelSlice.includes("prefetchBlob") && panelSlice.includes("startDrag"), "拖图进输入框的老能力还在");
ok(panelSlice.includes("ASSET_RATIOS.map"), "比例切换还在（这是资产预览比例，不是被删的 ASPECT_RATIOS）");
ok(panelSlice.includes("ASSET_PREFS_KEY") && /JSON\.stringify\(\{ scope, cardSize, ratioIdx, kindFilter \}\)/.test(panelSlice), "范围/大小/比例/筛选仍写进 localStorage");
for (const banned of ["改名", "workflows/rename", "graphText", "defaultsText", "ASPECT_RATIOS", "saveEntry(", "analyzeNow(", "onPickFile(", "parseDefaultsText(", "上传新工作流"]) {
	eq(source.includes(banned), false, `旧控件绝迹：${banned}`);
}

console.log(`${failures.length === 0 ? "ALL PASS" : "FAILED"} assets_fixture_test.cjs — ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
	for (const failure of failures) console.error(`  ✗ ${failure}`);
	process.exitCode = 1;
}
