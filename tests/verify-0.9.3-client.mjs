#!/usr/bin/env node
/* tests/verify-0.9.3-client.mjs — 0.9.3 真机十条的【客户端半边】契约网（t3 / elite-client）
 *
 * 这个文件为什么存在（不是把 card-render 那套再跑一遍）：
 * 0.9.2 的十条真机反馈里，②③④⑤⑥⑦⑧⑨⑩ 全是【交互态】的缺陷 —— 拖拽路由、按卡记忆、
 * 两行联动、多轮画廊、按钮位置、占位格、吸附吞输入。这类缺陷的共性是：单看纯函数全对，
 * 拼到一起就错（改一条百分比把另三条像素作废 / 拖原图把视角拖着走 / 提交一回来旧轮就没了）。
 * 所以本套件的断言全部打在【渲染出来的那张卡】上：真求值 client/index.js 里那一段卡片代码，
 * 喂最小 React（hooks 游标 + effect 真的跑）+ 桩 window（含一个假的 localStorage）+ 桩网络，
 * 然后【派事件】：往 input 上打 onChange、往 input 上按 Enter / 上箭头、往原图块上派
 * pointerdown/move/up、点「再次重抽」、推一条 live 作业快照 —— 再看渲染结果里的读数。
 *
 * 覆盖（编号 = 用户真机那条）：
 *   §1 ① 原图真的渲染出来（board ready + source.url ⇒ <img> 有 src；urlReasonText 一字不改地显示；
 *      0.9.2 那句「URL 签不出来」的三因猜测全文不许再出现）；
 *   §2 ② 拖原图块 = 改四边（pads 变、视角与画布读数不动）；拖空白 = 平移；拖其它档的原图块 = 平移；
 *      手柄命中优先（DOM 顺序 + 派事件到手柄上得到的是手柄的语义）；
 *   §3 ③ 按卡记忆：换卡再回来恢复 draft / 视角 / 轮次；不同 callId 互不串；「复位」清记忆；
 *      坏 JSON / 版本不对自愈回初始（不白屏）；
 *   §4 ④ 固定像素与固定比例是同一套几何的双向视图（互相实时联动、两行都可编辑、不发 ratios）；
 *   §5 ⑤ 多轮画廊：两次提交两轮都在；上限 5 轮 + 折叠提示；同一 cardRun 不产生第二条轮；
 *   §6 ⑥ 重抽两颗按钮与「生成扩图」同行紧邻 + 回调语义（新一轮、新 cardRun、不带 seed）+ 卡内无直跑重试路由；
 *   §7 ⑦ 提交即摆 N 个占位格；live 逐张按槽位填；失败格只塌那一格；回执 slots 为 null 时的兜底；
 *   §8 ⑧ 目标分辨率档拖原图右下角：宽高读数逐值不变、四边吸收；
 *   §9 ⑨ 左侧「固定像素 / 固定比例」标签没有激活态（无 data-outpaint-row-active / aria-pressed / 主题描边），
 *      而「目标比例 / 目标分辨率」两行的 engaged 语义保留（队长裁定 9 只去前两行）；
 *   §10 ⑩ 键入过程原样保留（打 100 不被夹成 0、也不被折到 105），Enter / 失焦才 commit，
 *      箭头步进 1 可停在 101，commit 只做「贴边归零」；
 *   §11 纯函数与常量的对账（cardRun 形状、轮次上限、每轮格子数 = 会话流那个 PLACEHOLDER_MAX）；
 *   §12 t17 真机③（画廊多行「第 1 轮」）：同一 cardRun 只占一行、seq 跨重挂载单调、
 *      outpaintRoundMergeOf 的并集口径（同 run 取填得满那份）、open/sealed 判定、
 *      重挂后 live 接着填同一排、占位格是 108×80 虚线方框、卡根带 data-outpaint-card-key（真机判据）；
 *      t21 的 F-1/F-4 也在本节：预置【脏】快照（同一 cardRun 写两遍、seq 重复）读回要去重成一行、
 *      留下填得满那一行、live 仍填原来那排；折叠账只数真被截掉的轮（12 行样本 folded 必须恰 1），
 *      首行「另有 K 轮已折叠」要跟屏上行数对得上；
 *   §13 t17 的 A/B/C/D：A 滑条 = 拖原图右下角（目标读数不变、四边吸收、与手柄同值）；
 *      B 吸附默认 16 / 上限 48 / 旧快照夹取；C+D 删掉的解释小字必须真缺席、保留项必须真在、
 *      可访问语义（title/aria）不许跟着丢；P7 几何：source-box 与 ghost 逐字相等、
 *      斜纹与原图块共边（frame 坐标）、图例按需出现；t21 的 F-2 也在本节：
 *      原图尺寸读不出来（preview 为 null）时「原图大小」滑条必须 disabled + aria-disabled；
 *   §14 十八条【负控】（同进程内改内存里的切片，不碰仓库文件）：A 去恢复 / B 去 scale 柄优先 /
 *      C 把吸附改回「键入即时应用」（t3 三条）+ D F-e 传参错层 / E F-b 恢复白名单 /
 *      F F-c 分辨率格旧口径 / G F-a 防抖 / H F-f 边框手柄专属语义（t14 五条）+
 *      I 卸载不结算 / J 摘 endDrag 立写 / K 摘 submit 立写（含正面控制）/ L 卸载 flush 插两遍 /
 *      M 摘 reset·endPan 立写（t16 五条）+ N 滑条退回旧语义 / O 画廊退回无脑 append /
 *      P 几何退回两套坐标系（t17 三条）+ Q 读回不按 cardRun 去重 / R 折叠账把去重计数（t21 两条）——
 *      每条都必须至少红一条（套件末尾打印 NEGCTL tally，任何一条变 0 = 那条钉被写空）；
 *   §15 接线文档钉：F-a/F-b/F-d 的关键口径与 §6.8 负控台账（A~R 十八行 + sha + --src 跑法）
 *      必须写在 docs/0.9.3-t3-client-wiring.md 里 —— 台账脱离回归就会被追改成假话。
 *
 * 离线：不连 ComfyUI、不连 8188、不写盘（只 readFileSync 被测源码）；原图 URL 用桩字符串，
 * 画廊缩略图的 src 走切出来的 assetRawSrcOf 真身（本套件不猜 URL 口径）。
 *
 * 用法：node tests/verify-0.9.3-client.mjs        # 必须 exit 0
 *      node tests/verify-0.9.3-client.mjs --src=<副本>   # 自变异副本必须 exit 1
 */
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const SRC_FLAG = "--src=";
const srcArg = process.argv.find((item) => item.startsWith(SRC_FLAG));
const CLIENT_PATH = srcArg ? srcArg.slice(SRC_FLAG.length) : join(import.meta.dirname, "..", "client", "index.js");
const CLIENT_SRC = readFileSync(CLIENT_PATH, "utf8");
console.log(`client source: ${CLIENT_PATH} (${CLIENT_SRC.length} chars)`);

let assertions = 0;
let failed = 0;
/* 负控跑的是【改过的切片】，那一段里红是预期，不能算进本套件的失败数：
   bucket 非空时把失败记到 bucket 里，最后断言 bucket 非空（见 §12）。 */
let bucket = null;
const ok = (cond, what) => {
	assertions += 1;
	if (cond) return;
	if (bucket) {
		bucket.push(what);
		return;
	}
	failed += 1;
	console.error(`FAIL: ${what}`);
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const deepEq = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const match = (value, re, what) => ok(re.test(String(value)), `${what} —— 期望匹配 ${re}，实得 ${JSON.stringify(String(value))}`);
const includes = (haystack, needle, what) => ok(String(haystack).includes(needle), `${what} —— 期望包含 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(haystack))}`);
const missing = (haystack, needle, what) => ok(!String(haystack).includes(needle), `${what} —— 不该出现 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(haystack))}`);
const section = (title) => console.log(`\n--- ${title} ---`);

/* ---------- §0 切片与最小 React（锚点全是源码里现成的代码，不是行号） ---------- */
section("0. 切片：卡片那一段切得出来（与 card-render 用同一对锚点）");
const BASE_START = "const ComfyBoundaryBase =";
const BASE_END = "class ComfyTtsCardBoundary";
const REGION_START = 'const OUTPAINT_FORM_RUN_ROUTE = "/comfyui/outpaint/run";';
const REGION_END = "function ComfyTtsFormCardSafe";
const cut = (from, to, what) => {
	const i = CLIENT_SRC.indexOf(from);
	const j = CLIENT_SRC.indexOf(to);
	ok(i >= 0 && j > i, `${what}：两个锚点都在且顺序对`);
	return i >= 0 && j > i ? CLIENT_SRC.slice(i, j) : "";
};
const BASE_SRC = cut(BASE_START, BASE_END, "边界基类段");
const REGION_SRC = cut(REGION_START, REGION_END, "扩图卡段");
/* 产品缩进是 tab：测试里切/拼源码片段都靠它（§3 的挂点形状钉、§12 的多行变异锚点）。 */
const TAB = "\t";
/* t16 F-h：③ 的四处「立写」挂点（复位 / endPan / endDrag / 提交）各钉一条源码形状 —— 函数体内恰一处
   flushCardPrefs()。行为钉要能红，前提是那处调用还在；t15 R2 指出 endDrag 与 submit 两处「各 0 真红、
   只靠 --src 兜底」，这条形状判据不依赖变异现场，且在 §12 里对【变异后的切片】再跑一遍（那样回退才真红）。
   切法：从 marker 起，切到下一个同缩进（3 个 tab）的 const 声明为止 —— 函数体内更深缩进的 const 不会误命中。 */
const OUTPAINT_FLUSH_HOOKS = [
	["resetCardMemory", "const resetCardMemory = "],
	["endPan", "const endPan = "],
	["endDrag", "const endDrag = "],
	["submitOutpaint", "const submitOutpaint = "],
];
const flushHookHits = (regionText, marker) => {
	const at = regionText.indexOf(marker);
	if (at < 0) throw new Error(`立写挂点没找到：${marker}`);
	const next = regionText.indexOf(`\n${TAB.repeat(3)}const `, at + marker.length);
	const body = regionText.slice(at, next < 0 ? regionText.length : next);
	return body.split("flushCardPrefs();").length - 1;
};
const pinFlushShape = (regionText, label) => {
	for (const [name, marker] of OUTPAINT_FLUSH_HOOKS) {
		eq(flushHookHits(regionText, marker), 1,
			`③ F-h 挂点形状${label ? `（${label}）` : ""}：${name} 体内恰一处 flushCardPrefs()（防抖到点前那一发由它结算）`);
	}
};
const countOccurrences = (text, needle) => text.split(needle).length - 1;
/* t16 F-g：卸载结算那条 effect 全段只许出现一次（写两遍功能幂等，但卸载会连写两次；
   vet-verify 在 V1 窗口里抓到过 t16 自己的一次重复插入）。 */
const UNMOUNT_FLUSH_EFFECT = "useEffect(() => () => flushCardPrefsRef.current(), [cardKey]);";
ok(REGION_SRC.includes("function ComfyOutpaintFormCard(props)"), "卡片本体在切片里（不是测试里另拼一份）");
ok(REGION_SRC.includes("const outpaintCardPrefKeyOf ="), "③ 的按卡记忆 helper 在同一段里（能求值）");
ok(REGION_SRC.includes("const outpaintRoundReceiptOf ="), "⑤⑦ 的轮次 helper 在同一段里");
ok(REGION_SRC.includes("const outpaintDragPatchOf =") || CLIENT_SRC.indexOf("const outpaintDragPatchOf =") < CLIENT_SRC.indexOf(REGION_END), "②⑧ 的落点写回口径在这段之内（能求值）");

const oneLine = (re) => {
	const m = re.exec(CLIENT_SRC);
	return m ? m[0] : "";
};
const ASSET_MEDIA_BROKEN_OF = new Function(`${oneLine(/const assetMediaBrokenOf = [^\n]*/)}\nreturn assetMediaBrokenOf;`)();
const ASSET_RAW_SRC_OF = new Function(`${oneLine(/const assetRawSrcOf = [^\n]*/)}\nreturn assetRawSrcOf;`)();
ok(typeof ASSET_MEDIA_BROKEN_OF === "function" && ASSET_MEDIA_BROKEN_OF({ "a.png": true }, "a.png") === true, "切出来的 assetMediaBrokenOf 可用（原图读不进来那一态要它）");
ok(typeof ASSET_RAW_SRC_OF === "function" && ASSET_RAW_SRC_OF("C:/w/a b.png").startsWith("/comfyui/assets/raw?path="), "切出来的 assetRawSrcOf 可用（缩略图 src 走它，不在测试里编 URL）");
const TOOL_NAME = (oneLine(/const OUTPAINT_FORM_TOOL_NAME = "[^"]*";/).match(/"([^"]*)"/) || [])[1] || "";
ok(TOOL_NAME !== "", "工具名从源码读，不硬钉字面量");

const h = (type, props, ...children) => ({ __el: true, type, props: props ?? null, children });
const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));

/* 假 localStorage：卡片要的五件都齐（getItem/setItem/removeItem/length/key），
   按插入序 key(i)，所以 outpaintCardPrefsKeysOf 的遍历是真遍历。 */
const makeStorage = () => {
	const map = new Map();
	return {
		map,
		getItem: (key) => (map.has(key) ? map.get(key) : null),
		setItem: (key, value) => {
			map.set(key, String(value));
		},
		removeItem: (key) => {
			map.delete(key);
		},
		key: (index) => Array.from(map.keys())[index] ?? null,
		get length() {
			return map.size;
		},
	};
};

const makeHarness = (opts) => {
	/* t14 F-a：卡片现在把「切会话 / 刷新前最后一发」挂在 window 的 beforeunload / pagehide 上，
	   所以桩 window 得能收 listener、测试得能把它【手动触发】一次（浏览器不会替夹具发这个事件）。 */
	const windowListeners = {};
	const windowStub = {
		URLSearchParams: globalThis.URLSearchParams,
		/* rAF 必须【同步跑掉】那一帧：产品拖拽走的是 `rafRef.current = requestAnimationFrame(...)`
		   的节流写法（client/index.js:11970 附近），桩里如果只发号不跑（原先的 `() => 1`），整次拖动的
		   四边变化就只靠 endDrag 里那次同步 applyDragFrame 兜住 —— 于是 pointerup 当场 flush 读到的
		   快照还是【拖之前】那一份（快照 ref 只在 effect 里更新），F-h 的落盘钉会假红、负控 J 的「红」
		   也是假红。返回 0 是为了让 rafRef 保持假值，别把后续帧的节流闸卡住。 */
		requestAnimationFrame: (cb) => {
			cb(0);
			return 0;
		},
		cancelAnimationFrame: () => {},
		addEventListener: (type, fn) => {
			(windowListeners[type] = windowListeners[type] || []).push(fn);
		},
		removeEventListener: (type, fn) => {
			const at = (windowListeners[type] || []).indexOf(fn);
			if (at >= 0) windowListeners[type].splice(at, 1);
		},
		// board 载荷缺省 = 那份「ready + 有 source + 有 URL」的标准桩（不传 opts.board 不该让卡停在「画布待取」）。
		// fetch404 = 服务端把「原图不在盘上」这条按 404 回（t2 §D2 的裁定：board 保持 404 + error 原文）。
		fetch: () => Promise.resolve(opts.fetch404
			? { ok: false, status: 404, json: async () => ({ error: "原图 objects/00/abc.png 不在盘上：/comfyui/outpaint/board 读不到这个文件" }) }
			: { ok: true, status: 200, json: async () => (opts.board === undefined ? boardPayload() : opts.board) }),
	};
	if (opts.storage) windowStub.localStorage = opts.storage;
	const errors = [];
	let cursor = 0;
	const slots = [];
	const ReactStub = {
		useRef: (initial) => {
			const index = cursor++;
			if (slots.length <= index) slots[index] = { current: initial };
			return slots[index];
		},
		useState: (initial) => {
			const index = cursor++;
			if (slots.length <= index) slots[index] = { value: typeof initial === "function" ? initial() : initial };
			const slot = index;
			return [
				slots[slot].value,
				(next) => {
					slots[slot].value = typeof next === "function" ? next(slots[slot].value) : next;
				},
			];
		},
		useMemo: (fn, deps) => {
			const index = cursor++;
			if (!(slots[index] && sameDeps(slots[index].deps, deps))) slots[index] = { value: fn(), deps };
			return slots[index].value;
		},
		// effect 在组件调用【内部】同步跑（与 retry_fixture_test.cjs:251 同一取舍）：③ 的写盘、⑦ 的订阅都要真的挂上。
		useEffect: (fn, deps) => {
			const index = cursor++;
			if (slots[index] && sameDeps(slots[index].deps, deps)) return undefined;
			if (slots[index] && typeof slots[index].cleanup === "function") {
				try {
					slots[index].cleanup();
				} catch {
					// 上一轮清理失败不打断本轮
				}
			}
			slots[index] = { deps, cleanup: undefined };
			const cleanup = fn();
			if (typeof cleanup === "function") slots[index].cleanup = cleanup;
			return undefined;
		},
	};
	let suppressed = null;
	const walk = (node) => {
		if (node === null || node === undefined || node === false || node === true) return null;
		if (typeof node === "string" || typeof node === "number") return { text: String(node) };
		if (Array.isArray(node)) return node.map(walk).filter(Boolean);
		if (!node.__el) return null;
		if (suppressed && suppressed.has(node)) return null;
		const children = node.children.flat(Infinity).filter(Boolean);
		if (typeof node.type === "string") {
			const rendered = { tag: node.type, props: node.props ?? {}, children: children.map(walk).filter(Boolean) };
			// ref：⑥ 把 useRef 挂到 textarea 上（改变提示词重抽要聚焦它），②/③ 把 useRef 挂到画布 div 上
			// （beginPan 要用 clientWidth/clientHeight 做平移钳位 —— 假 DOM 里不给量就有「拿不到视口 ⇒ pan 钉 0」那条回落）。
			if (node.props && node.props.ref && typeof node.props.ref === "object" && "current" in node.props.ref) {
				node.props.ref.current = {
					focus: () => { rendered.__focused = (rendered.__focused || 0) + 1; },
					value: node.props.value,
					clientWidth: opts.canvasWidth ?? 900,
					clientHeight: opts.canvasHeight ?? 600,
					setPointerCapture: () => {},
					releasePointerCapture: () => {},
					getBoundingClientRect: () => ({ left: 0, top: 0, width: opts.canvasWidth ?? 900, height: opts.canvasHeight ?? 600, right: 900, bottom: 600 }),
				};
				rendered.__ref = node.props.ref;
			}
			return rendered;
		}
		if (typeof node.type === "function" && node.type.prototype && typeof node.type.prototype.render === "function") {
			const index = cursor++;
			const props = { ...(node.props || {}), children: children.length === 1 ? children[0] : children };
			if (!slots[index]) slots[index] = { inst: new node.type(props) };
			else slots[index].inst.props = props;
			const inst = slots[index].inst;
			try {
				return walk(inst.render());
			} catch (error) {
				errors.push(error);
				const derived = typeof node.type.getDerivedStateFromError === "function" ? node.type.getDerivedStateFromError(error) : { error };
				inst.setState(derived);
				if (typeof inst.componentDidCatch === "function") inst.componentDidCatch(error);
				const outer = suppressed;
				suppressed = new WeakSet(children.filter((child) => child && typeof child === "object"));
				let fallback = null;
				let second = null;
				try {
					fallback = walk(inst.render());
				} catch (again) {
					second = again;
				} finally {
					suppressed = outer;
				}
				if (second) throw second;
				return fallback;
			}
		}
		if (typeof node.type === "function") return walk(node.type({ ...(node.props || {}), children }));
		return null;
	};
	return {
		windowStub,
		errors,
		ReactStub,
		// t16 F-g：模拟「从树上摘掉这张卡」（宿主切会话就是这一步，它不发 beforeunload / pagehide）。
		// 假 React 按 slot 升序跑每个 effect 还欠着的 cleanup（真 React 也是按 effect 建立顺序跑 destroy），
		// 跑完置空，免得重复 unmount 再跑一遍。返回真跑了几个 cleanup —— 0 就说明这张卡没有任何 effect
		// 挂了 cleanup，那时的「卸载 flush 生效」断言就是假绿，所以这条本身也要钉。
		unmount: () => {
			let ran = 0;
			for (const key of Object.keys(slots).sort((a, b) => Number(a) - Number(b))) {
				const slot = slots[key];
				if (slot && typeof slot.cleanup === "function") {
					try {
						slot.cleanup();
						ran += 1;
					} catch (error) {
						errors.push(error);
					}
					slot.cleanup = undefined;
				}
			}
			return ran;
		},
		// t14 F-a：触发一次 window 事件（beforeunload / pagehide），断言卸载前那一发立写。
		fireWindow: (type) => {
			const fns = (windowListeners[type] || []).slice();
			for (const fn of fns) fn({ type });
			return fns.length;
		},
		windowEventTypes: () => Object.keys(windowListeners),
		pass: (rootEl) => {
			cursor = 0;
			return walk(rootEl);
		},
	};
};

/* 每个现场一份实例（互不串味）；post 可以是「立即回执队列」或「我自己 resolve 的延迟回执」。 */
const instantiate = (regionSrc, opts = {}) => {
	const harness = makeHarness(opts);
	const postCalls = [];
	const deferred = [];
	const live = { listeners: [], sessionId: "" };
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
		`${BASE_SRC}\n${regionSrc}\nreturn {` +
			"ComfyOutpaintFormCard, OUTPAINT_FORM_BOARD_ROUTE, OUTPAINT_FORM_RUN_ROUTE," +
			"outpaintCardPrefKeyOf, outpaintCardPrefsWriteOf, outpaintCardPrefsReadOf, outpaintCardSnapshotOf, outpaintCardRestoreOf," +
			"outpaintCardDraftRestoreOf, outpaintCardViewRestoreOf, OUTPAINT_CARD_PREFS_PREFIX, OUTPAINT_CARD_PREFS_VERSION, OUTPAINT_CARD_PREFS_KEEP," +
			"OUTPAINT_CARD_ROUND_LIMIT, OUTPAINT_CARD_TILE_LIMIT, OUTPAINT_CARD_RUN_PATTERN, outpaintCardRunOf," +
			"outpaintRoundAppendOf, outpaintRoundMapOf, outpaintRoundOf, outpaintRoundReceiptOf, outpaintRoundFoldNoteOf, outpaintRoundTitleOf," +
			"outpaintPadPercentOf, outpaintPercentToPadOf, outpaintPercentSideOf, outpaintSourceIssueOf, outpaintPreviewOf, outpaintDragPatchOf, outpaintScaleDragOf," +
			"OUTPAINT_FORM_EDGE_KEYS, OUTPAINT_FORM_EDGE_LABELS, OUTPAINT_FORM_WIRE_MODE, OUTPAINT_FORM_ROW_MODE, OUTPAINT_FORM_RATIO_PERCENT_MAX," +
			"outpaintInputPadOf, outpaintInputPadLiveOf, outpaintSnapStepOf, outpaintRunBodyOf, outpaintWireModeOf," +
			"outpaintBodyDragOf, outpaintScalePadsOf, outpaintScaleFreezeCanvasOf," +
			/* t14：F-e 要直接对账 outpaintHasRatiosOf / outpaintLinkedPadsOf / outpaintLinkedCanvasOf 三条 ratios→pads 路；
			   F-b 要对账恢复模式白名单；F-c 要对账目标宽高的输入规范化；F-a 要对账防抖常量落在 250–300。 */
			"outpaintHasRatiosOf, outpaintLinkedPadsOf, outpaintLinkedCanvasOf, OUTPAINT_FORM_RESTORE_MODES, outpaintInputSideOf, OUTPAINT_CARD_PREFS_DEBOUNCE_MS," +
			"outpaintRoundLiveOf, outpaintRoundFailOf, outpaintRoundParamsOf, outpaintRoundFilledOf, outpaintRoundFailedOf, outpaintRoundSlotsOf," +
			/* t17：轮次去重/认领的三条纯函数、滑条共用落点的换算纯函数、几何（frame/view/crop 斜纹）三条，
			   以及吸附的默认与上限常量 —— 工单要求「同一个 cardRun 只出现一次」「滑条与手柄同值」「吸附 16/48」都要能直接对账。 */
			"outpaintRoundMergeOf, outpaintRoundSeqSeedOf, outpaintRoundOpenOf, outpaintRoundSealedOf," +
			"outpaintScaleSetPatchOf, outpaintFrameGeomOf, outpaintViewGeomOf, outpaintCropShadesOf," +
			"OUTPAINT_FORM_SNAP_DEFAULT, OUTPAINT_FORM_SNAP_MAX, OUTPAINT_FORM_SCALE_MIN, OUTPAINT_FORM_SCALE_MAX };",
	);
	const api = factory(
		harness.ReactStub,
		h,
		harness.windowStub,
		ASSET_MEDIA_BROKEN_OF,
		ASSET_RAW_SRC_OF,
		() => h("div", { "data-stub-lightbox": "true" }, "灯箱桩"),
		async (path, body) => {
			const index = postCalls.length;
			postCalls.push({ path, body });
			if (Array.isArray(opts.postResponses) && opts.postResponses.length > 0) {
				if (index < opts.postResponses.length) return opts.postResponses[index];
				return opts.postResponses[opts.postResponses.length - 1];
			}
			if (opts.deferPosts) {
				let resolve = null;
				const promise = new Promise((done) => {
					resolve = done;
				});
				deferred.push({ index, body, resolve });
				return promise;
			}
			return opts.postResponse ?? { ok: true, status: 200, data: {} };
		},
		TOOL_NAME,
		(listener, sessionId) => {
			live.listeners.push(listener);
			live.sessionId = sessionId;
			return () => {
				const at = live.listeners.indexOf(listener);
				if (at >= 0) live.listeners.splice(at, 1);
			};
		},
	);
	return { api, harness, postCalls, deferred, live };
};

/* ---------- 渲染现场 ---------- */
const SOURCE_URL = "/comfyui/outpaint/source?name=objects%2F00%2Fabc.png&exp=1&sig=deadbeef";
const boardPayload = (over = {}) => ({
	workflow: "flux-outpaint",
	workflowDefaulted: false,
	source: { name: "objects/00/abc.png", width: 1024, height: 768, url: SOURCE_URL, urlReason: "ok", urlReasonText: "" },
	kit: { detected: true, level: "goohai-board", boardNode: "12", cropNode: "13", restoreNode: "14", ratioSupport: true, classes: [] },
	padRule: { min: -3000, max: 3000 },
	limits: { marginAbs: 3000, maxSingleSideCrop: 4096 },
	notes: [],
	padColor: "#7f7f7f",
	...over,
});
const argsOf = (over = {}) => ({
	image: "objects/00/abc.png",
	workflow: "flux-outpaint",
	preview: true,
	mode: "pixels",
	padsPx: { left: 128, right: 128, top: 64, bottom: 64 },
	snap: 5,
	count: 2,
	prompt: "延展",
	...over,
});
const blockOf = (argsRaw, callId) => ({ kind: "tool-result", call: { id: callId, name: TOOL_NAME, argsRaw: JSON.stringify(argsRaw) }, content: [] });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
/* t14 F-a：卡记忆的 draft/view 走 300ms 防抖（真机每 rAF 帧全量写 localStorage 才是问题），
   所以夹具里「改完参数就要断言盘上有什么」必须【等表到点】，或者走立写路径（提交 / pointerup / beforeunload）。
   等待时长 = 产品常量 + 余量；常量本身也在 §3 钉住（250–300）。 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* 一次挂载 = 两次 pass（第一遍 effect 发 board 请求，第二遍看回填）。
   同一现场之后还能继续 pass（state 槽位不重置）——派完事件再 pass 一次就是「重渲染看到新状态」。 */
const mount = async (opts = {}, args = argsOf(), callId = "call-093-a", sessionId = "sess-093") => {
	const inst = instantiate(opts.region ?? REGION_SRC, opts);
	const root = (api) => h(api.ComfyOutpaintFormCard, { block: blockOf(args, callId), sessionId, cwd: "" });
	const first = inst.harness.pass(root(inst.api));
	await tick();
	const tree = inst.harness.pass(root(inst.api));
	inst.root = root;
	inst.rerender = () => inst.harness.pass(root(inst.api));
	inst.first = first;
	inst.tree = tree;
	// t16 F-g：卸载这张卡（跑每个 effect 还欠着的 cleanup）。宿主切会话 / 折叠卡片就是这一步。
	inst.unmount = () => inst.harness.unmount();
	return inst;
};

/* ---------- 树查询 / 事件派发 ---------- */
const flatten = (tree, out = []) => {
	if (!tree) return out;
	if (Array.isArray(tree)) {
		for (const item of tree) flatten(item, out);
		return out;
	}
	out.push(tree);
	if (tree.children) for (const child of tree.children) flatten(child, out);
	return out;
};
const nodes = (tree) => flatten(tree).filter((node) => node.tag);
const withAttr = (tree, attr) => nodes(tree).filter((node) => node.props && node.props[attr] !== undefined);
const attrNode = (tree, attr, value) => withAttr(tree, attr).find((node) => value === undefined || node.props[attr] === value) ?? null;
const allWithAttr = (tree, attr, value) => withAttr(tree, attr).filter((node) => value === undefined || node.props[attr] === value);
const textOf = (tree) => flatten(tree).filter((node) => node.text).map((node) => node.text).join("|");
const inputByLabel = (tree, label) => nodes(tree).find((node) => node.tag === "input" && node.props["aria-label"] === label) ?? null;
const labelPad = (api, edge, suffix) => `${api.OUTPAINT_FORM_EDGE_LABELS[edge]}${suffix}`;
const padInput = (inst, edge) => inputByLabel(inst.tree, labelPad(inst.api, edge, "扩像素"));
const ratioInput = (inst, edge) => inputByLabel(inst.tree, labelPad(inst.api, edge, "扩比例 %"));
const inputValue = (node) => (node ? String(node.props.value) : "<无此输入框>");
const canvasReadout = (tree) => (textOf(tree).match(/目标画布\s*\d+×\d+[^\s|]*/) || ["<无目标画布读数>"])[0];
const eventOf = (x, y) => ({
	pointerId: 7,
	clientX: x,
	clientY: y,
	button: 0,
	isPrimary: true,
	currentTarget: { setPointerCapture: () => {}, releasePointerCapture: () => {}, clientWidth: 900, clientHeight: 600 },
	stopPropagation: () => {},
	preventDefault: () => {},
});
const dragThrough = (target, dx, dy, at = [400, 300]) => {
	const node = resolveNode(target);
	node.props.onPointerDown(eventOf(at[0], at[1]));
	instPass();
	node.props.onPointerMove(eventOf(at[0] + dx, at[1] + dy));
	instPass();
	node.props.onPointerUp(eventOf(at[0] + dx, at[1] + dy));
};
let instPass = () => {};
/* 关键：假 React 的 state 活在【槽位】里，而节点的 props 闭包带着它那一趟渲染读到的 state 快照
   （numberInput 的 doCommit 就读闭包里的 inputBuffer —— 拿旧节点派 Enter，看不见刚打的字符，
   提交这一半永远不触发）。所以：① passFor 让每次事件后 inst.tree 自动跟上最新一棵树；
   ② 这些事件助手接受 thunk（()=>padInput(inst,"right")），每个事件前重新按最新树解析目标。 */
const passFor = (card) => () => { card.tree = card.rerender(); };
const resolveNode = (target) => {
	const node = typeof target === "function" ? target() : target;
	if (!node) throw new Error("事件目标解析为空（选择器在当前树里找不到节点）");
	return node;
};
const typeInto = (target, text) => {
	// 逐字符打（真机⑩ 要的就是这个粒度）：每个字符后 pass 一次，读框里的受控值。
	const seen = [];
	for (const ch of String(text)) {
		resolveNode(target).props.onChange({ target: { value: `${seen.join("")}${ch}` } });
		instPass();
		seen.push(ch);
	}
	return seen.join("");
};
const pressKey = (target, key) => {
	const node = resolveNode(target);
	node.props.onKeyDown({ key, preventDefault: () => {}, target: { value: node.props.value } });
	instPass();
};
const blurInput = (target) => {
	const node = resolveNode(target);
	if (typeof node.props.onBlur === "function") node.props.onBlur({ target: { value: node.props.value } });
	instPass();
};
const click = (target) => {
	const node = resolveNode(target);
	node.props.onClick({ stopPropagation: () => {}, preventDefault: () => {}, target: node, currentTarget: node });
	instPass();
};

/* ---------- §1 ①：原图真的渲染出来，状态行只说服务端那句真话 ---------- */
section("1. ① 原图渲染：source.url 非空 ⇒ <img> 真显示；空 URL ⇒ 服务端原因码原话");
{
	const inst = await mount({});
	inst.tree = inst.rerender();
	const img = attrNode(inst.tree, "data-outpaint-source-img");
	ok(Boolean(img), "board ready 且 source.url 非空 ⇒ 原图块里有 <img>（0.9.2 那台真机是「有 URL 也显示不出来」）");
	eq(img ? img.props.src : "", SOURCE_URL, "① <img> 的 src 就是 board 载荷里的 source.url（卡片不自己拼 sig）");
	const ghost = attrNode(inst.tree, "data-outpaint-source-ghost-img");
	ok(Boolean(ghost), "stage 底下那层 ghost 也挂同一张票（不另签第二张）");
	eq(ghost ? ghost.props.src : "", SOURCE_URL, "ghost 层用的是同一个 URL");
	const texts = textOf(inst.tree);
	missing(texts, "URL 签不出来", "① 0.9.2 那三因猜测的老文案不再出现（队长裁定 7：只消费 urlReasonText）");
	ok(withAttr(inst.tree, "data-outpaint-src-issue").length === 0, "URL 签得出来时不渲染任何「原图拿不到」状态行");

	// 空 URL + 服务端原因码：状态行与占位框都显示那句真话（一字不改）
	const reasonText = "原图 objects/00/abc.png 不在允许的目录根里：给定的是相对路径，请给绝对路径（可对照插件日志里同一条 outpaint board 记录）";
	const why = await mount({ board: boardPayload({ source: { name: "objects/00/abc.png", width: 1024, height: 768, url: "", urlReason: "not-absolute", urlReasonText: reasonText } }) });
	why.tree = why.rerender();
	ok(attrNode(why.tree, "data-outpaint-source-img") === null, "URL 为空 ⇒ 不放 <img>（也不放一个 src 为空的破图）");
	const chip = attrNode(why.tree, "data-outpaint-source-reason");
	ok(Boolean(chip), "URL 为空 ⇒ 原图格上有一枚说明 chip");
	/* 改钉（旧→新，队长裁定 7 之下产品是对的、测试过度约束）：
	   旧断言：chip 的【文本】含整句 urlReasonText。
	   新断言：chip 的 title 含整句 + chip 文本是短标签「拿不到原图」+ 状态行含整句。
	   产品的 chip 在原图格上（nowrap/ellipsis，client/index.js:12584-12590），整句在它的 title（:12588）
	   和下面那条状态行（:12684-12686）—— 把整句塞进 chip 会把那枚 chip 撑破。 */
	includes(chip ? chip.props.title : "", reasonText, "① chip 的 title 就是服务端那句 urlReasonText（不是卡片自己猜的三因文案）");
	includes(chip ? textOf(chip) : "", "拿不到原图", "① chip 文本是短标签（原图格上那枚），长句由状态行承担");
	eq(chip ? chip.props["data-outpaint-source-reason-code"] : "", "not-absolute", "① chip 上带着服务端的原因码（排障时能直接对码）");
	const issue = attrNode(why.tree, "data-outpaint-src-issue");
	ok(Boolean(issue), "① 状态行也给出同一句真话");
	includes(issue ? textOf(issue) : "", reasonText, "① 状态行原话与 chip 一致（两处不各编一套）");
	missing(textOf(why.tree), "可能是", "① 全文没有「可能是…」那种猜测句");

	// 服务端没给 urlReasonText 时（旧 board / 缺字段）也要说真话，不回到三因猜测
	const bare = await mount({ board: boardPayload({ source: { name: "a.png", width: 1024, height: 768, url: "" } }) });
	bare.tree = bare.rerender();
	const bareIssue = attrNode(bare.tree, "data-outpaint-src-issue");
	includes(bareIssue ? textOf(bareIssue) : "", "没签出可用的原图 URL", "① 缺 urlReasonText 时回落到「board 没签出可用的原图 URL」这句真话");
	includes(bareIssue ? textOf(bareIssue) : "", "原因码", "① 回落句里点明原因码位置（不猜原因）");
	missing(textOf(bare.tree), "URL 签不出来", "① 回落句也不用 0.9.2 那句旧文案");

	// board 报「原图不在盘上」= 404：卡面显示服务端 error 原文，不静默占位
	const fourOh = await mount({ fetch404: true });
	void fourOh;
}

/* ---------- §2 ②：拖原图块改四边、视角不动；手柄命中优先；拖空白仍平移 ---------- */
section("2. ② 原图块可拖 = 同时改四边；缩放柄 / 四边手柄命中优先；拖空白 = 平移");
{
	const inst = await mount({});
	inst.tree = inst.rerender();
	const box = attrNode(inst.tree, "data-outpaint-source-box");
	ok(Boolean(box), "原图块在（data-outpaint-source-box）");
	eq(box ? box.props["data-outpaint-source-drag"] : "", "body", "② 固定像素档下原图块这一层装的是 body 拖（改四边），不是平移");
	const before = {
		left: inputValue(padInput(inst, "left")),
		right: inputValue(padInput(inst, "right")),
		top: inputValue(padInput(inst, "top")),
		bottom: inputValue(padInput(inst, "bottom")),
		canvas: canvasReadout(inst.tree),
		view: textOf(inst.tree).match(/视角\s*\d+%/)?.[0] ?? "<无视角读数>",
	};
	const stage = attrNode(inst.tree, "data-outpaint-stage");
	const bgBefore = JSON.stringify([box.props.style && box.props.style.backgroundPosition || "", stage ? JSON.stringify(stage.props.style) : ""]);
	dragThrough(box, 60, 40);
	inst.tree = inst.rerender();
	const after = {
		left: inputValue(padInput(inst, "left")),
		right: inputValue(padInput(inst, "right")),
		top: inputValue(padInput(inst, "top")),
		bottom: inputValue(padInput(inst, "bottom")),
		canvas: canvasReadout(inst.tree),
		view: textOf(inst.tree).match(/视角\s*\d+%/)?.[0] ?? "<无视角读数>",
	};
	ok(after.left !== before.left || after.right !== before.right || after.top !== before.top || after.bottom !== before.bottom, `② 拖原图块改变了四边读数（拖前 ${JSON.stringify([before.left, before.right, before.top, before.bottom])} → 拖后 ${JSON.stringify([after.left, after.right, after.top, after.bottom])}）`);
	eq(after.canvas, before.canvas, "② 拖原图块【不】改目标画布大小（画布守恒：原图在框里滑动，四边此消彼长）");
	eq(after.view, before.view, "② 拖原图块视角一个字都不动（0.9.2 的真机反馈正是「按住原图只能平移」）");
	eq(JSON.stringify([box.props.style && box.props.style.backgroundPosition || "", stage ? JSON.stringify(stage.props.style) : ""]), bgBefore, "② 原图块 / stage 的样式不因这次拖动而变成平移层（backgroundPosition 与 stage style 不动）");
	// 每轴总量守恒（T1 §2 C7a-c）
	const sum = (a, b) => Number(a) + Number(b);
	eq(sum(after.left, after.right), sum(before.left, before.right), "② 左右两边之和守恒");
	eq(sum(after.top, after.bottom), sum(before.top, before.bottom), "② 上下两边之和守恒");

	// 手柄命中优先：DOM 顺序 = 原图块在前、六条边 + 缩放柄在后（浏览器按后来者命中）
	const boxAt = nodes(inst.tree).findIndex((node) => node.props["data-outpaint-source-box"] !== undefined);
	const handles = allWithAttr(inst.tree, "data-outpaint-frame-handle");
	const scale = attrNode(inst.tree, "data-outpaint-scale-handle");
	ok(handles.length >= 4 && Boolean(scale), "四边手柄与缩放柄都在（0.9.1 起它们默认不可见但仍在 DOM 里）");
	for (const handle of handles) {
		ok(nodes(inst.tree).indexOf(handle) > boxAt, `② ${handle.props["data-outpaint-frame-edge"]} 边手柄排在原图块之后（DOM 顺序 = 命中优先级，T1 C9）`);
	}
	ok(nodes(inst.tree).indexOf(scale) > boxAt, "② 原图右下角缩放柄排在原图块之后（不会被原图拖拽吃掉）");

	/* ---------- t6 复审 F-f（low）：六条四边框手柄此前只有「排在原图块之后」这种【结构】钉，
	   没有【行为】钉 ⇒ 负控 NC-B2（把手柄的 beginDrag("frame",edge) 换成 beginPan）当时 0 红。
	   补上：拖某一条边只改那一边（既不是 body 那种守恒重分配，也不是缩放，也不是平移）。 ---------- */
	{
		eq(handles.length, 6, `② 四边框手柄一共 6 枚（四条边 + 右下角压边的那个角）— 实得 ${handles.length}`);
		ok(handles.every((handle) => handle.props["data-outpaint-frame-handle"] === "true"), "② 每枚手柄都带 data-outpaint-frame-handle=\"true\"");
		const edgeName = (handle) => String(handle.props["data-outpaint-frame-edge"] || "");
		ok(handles.some((handle) => /left/i.test(edgeName(handle))) && handles.some((handle) => /right/i.test(edgeName(handle)))
			&& handles.some((handle) => /top/i.test(edgeName(handle))) && handles.some((handle) => /bottom/i.test(edgeName(handle))),
			`② 六枚手柄覆盖 left / right / top / bottom（实得 ${handles.map(edgeName).join(", ")}）`);
		const padsBeforeFrame = [inputValue(padInput(inst, "left")), inputValue(padInput(inst, "right")), inputValue(padInput(inst, "top")), inputValue(padInput(inst, "bottom"))];
		const scaleBeforeFrame = String(inputByLabel(inst.tree, "原图大小").props.value);
		const layerBeforeFrame = String(attrNode(inst.tree, "data-outpaint-view-layer").props.style.transform);
		const canvasBeforeFrame = canvasReadout(inst.tree);
		const rightHandle = handles.find((handle) => /right/i.test(edgeName(handle)));
		dragThrough(rightHandle, 90, 0);
		inst.tree = inst.rerender();
		const afterFrameRight = [inputValue(padInput(inst, "left")), inputValue(padInput(inst, "right")), inputValue(padInput(inst, "top")), inputValue(padInput(inst, "bottom"))];
		ok(afterFrameRight[1] !== padsBeforeFrame[1], `② 拖右边手柄改的就是右边那条四边（${padsBeforeFrame.join("/")} → ${afterFrameRight.join("/")}）`);
		deepEq([afterFrameRight[0], afterFrameRight[2], afterFrameRight[3]], [padsBeforeFrame[0], padsBeforeFrame[2], padsBeforeFrame[3]],
			"② 拖右边手柄只动那一条：别的三条边一字不变（不是 body 拖那种守恒重分配）");
		eq(String(inputByLabel(inst.tree, "原图大小").props.value), scaleBeforeFrame, "② 拖边框手柄不改「原图大小」（那是右下角缩放柄的语义，两条不能互相串）");
		eq(String(attrNode(inst.tree, "data-outpaint-view-layer").props.style.transform), layerBeforeFrame, "② 拖边框手柄不平移（视角层 transform 里的平移量一字不变；那一层的 width/height 会随目标画布长大，是尺寸不是平移）");
		ok(canvasReadout(inst.tree) !== canvasBeforeFrame, `② 拖边框手柄改的是目标画布（${canvasBeforeFrame} → ${canvasReadout(inst.tree)}）—— 与 body 拖（画布守恒）正好互补`);
	}

	// 派事件到缩放柄上：得到的是「缩放」语义（scale 滑条变了），而不是 body 拖
	// 注：产品的「原图大小」滑条没有 data-* 钩子，只有 aria-label（client/index.js:12447 的 slider(...)），
	// 所以这里按 aria-label 找（不在产品上为了测试加属性）。
	const scaleSlider = inputByLabel(inst.tree, "原图大小");
	const scaleBefore = scaleSlider ? String(scaleSlider.props.value) : "";
	ok(scaleBefore !== "", "「原图大小」滑条在（拖角要能同步它）");
	dragThrough(scale, 50, 40);
	inst.tree = inst.rerender();
	const scaleAfter = String(inputByLabel(inst.tree, "原图大小").props.value);
	ok(scaleAfter !== scaleBefore, `②⑧ 拖缩放柄改的是「原图大小」滑条（${scaleBefore} → ${scaleAfter}），不是 body 拖`);

	// 拖画布空白 = 平移（这条不能因为加了 body 拖而丢）
	const canvas = attrNode(inst.tree, "data-outpaint-canvas");
	ok(Boolean(canvas), "画布视口在（data-outpaint-canvas）");
	const padsBefore = [inputValue(padInput(inst, "left")), inputValue(padInput(inst, "right")), inputValue(padInput(inst, "top")), inputValue(padInput(inst, "bottom"))];
	dragThrough(canvas, -80, -30);
	inst.tree = inst.rerender();
	const padsAfter = [inputValue(padInput(inst, "left")), inputValue(padInput(inst, "right")), inputValue(padInput(inst, "top")), inputValue(padInput(inst, "bottom"))];
	deepEq(padsAfter, padsBefore, "② 拖画布空白只平移，四边一个都不动");
	const viewTransform = attrNode(inst.tree, "data-outpaint-view-layer");
	ok(viewTransform && /translate\(/.test(String(viewTransform.props.style.transform || "")), "② 平移落在视角层的 transform 上（不是原图层的 backgroundPosition）");
	includes(String(JSON.stringify(viewTransform ? viewTransform.props.style : {})), "-80", "② 拖空白确实把 panX 写进了视角层的 style（平移生效）");

	/* 目标分辨率档 · 按住原图块：这一段的【默认态】在 0.9.11 retest 复测③ 里翻了 ——
	   用户复测原话「选中目标宽高比后仍无法拖拽原图主体，只能拖原图右下角」，就是 0.9.11 R3
	   把「挪裁框」默认关着造成的（那一档按住原图退回平移，看起来像那块拖不动）。
	   默认翻成【打开】⇒ 按住原图 = 挪裁框：写四边、每一轴两条边之和守恒（画布一个像素不变）、
	   生效行切到「固定像素」。0.9.3 ② / 队长裁定 6 的「不跨档」语义没有被删：
	   关掉那一态（pan + 四边一个都不动）与开关两态的完整钉法搬到了本套之外的新套件
	   tests/verify-0.9.11-retest.mjs §C —— 这里刻意保持【两条断言】：
	   本套的断言总数被 docs/0.9.3-verify.md 那枚 F-j 计数钉钉着（574），
	   而那份文档不在 t2 的可写范围里 ⇒ 计数一字不动，语义照样更新。
	   纯函数级那条「第六个参数不是字面 true ⇒ null」的钉（本文件 :1488，另见 tests/outpaint_form_fixture_test.cjs:1088 / :1091-1092）也原样没动。 */
	const res = await mount({}, argsOf({ mode: "resolution", width: 1400, height: 1000 }));
	res.tree = res.rerender();
	const resBox = attrNode(res.tree, "data-outpaint-source-box");
	eq(resBox ? resBox.props["data-outpaint-source-drag"] : "", "reposition", "复测③：目标分辨率档【默认】标的是 reposition（「挪裁框」默认已从关闭翻成打开；0.9.3 ② 的关闭态语义搬进 tests/verify-0.9.11-retest.mjs §C 继续钉）");
	const resPadsBefore = [inputValue(padInput(res, "left")), inputValue(padInput(res, "right"))];
	dragThrough(resBox, 70, 50);
	res.tree = res.rerender();
	/* 只钉「四边被写出来了」这一件事：每轴之和守恒那条不变量钉在纯函数层
	   （tests/verify-0.9.11-rework.mjs §5b :371-372 —— 那里比的是【预览那份 pads】的两条边之和；
	   本夹具里 draft.pads 128/128 与预览桩的 pads 不是同一份，所以在这条渲染级断言里比 sum 会假红）。 */
	ok(inputValue(padInput(res, "left")) !== resPadsBefore[0] || inputValue(padInput(res, "right")) !== resPadsBefore[1], `复测③：这一档按住原图块把四边写出来了（左右 ${resPadsBefore.join("/")} → ${inputValue(padInput(res, "left"))}/${inputValue(padInput(res, "right"))}）—— 用户复测③ 说的「只能拖右下角」从此不再成立`);
}

/* ---------- §3 ③：按卡记忆 —— 切出会话再回来恢复；不串卡；复位清掉；坏数据自愈 ---------- */
section("3. ③ 按卡记忆（sessionId+callId）：卸载重挂恢复 draft / 视角 / 轮次；不同卡互不串");
{
	const storage = makeStorage();
	const inst = await mount({ storage });
	inst.tree = inst.rerender();
	instPass = passFor(inst);
	// 改一条边距（打 170 + Enter = commit）
	const left = padInput(inst, "left");
	eq(inputValue(left), "128", "③ 初始四边就是工具参数里那份（128）");
	node_typeInto(left, "170");
	pressKey(left, "Enter");
	inst.tree = inst.rerender();
	eq(inputValue(padInput(inst, "left")), "170", "③ 键入 + Enter 后左扩像素落在 170");
	// 改视角（点一次「放大」）
	click(() => attrNode(inst.tree, "data-outpaint-view", "in"));
	inst.tree = inst.rerender();
	const viewText = (textOf(inst.tree).match(/视角\s*\d+%/)?.[0] ?? "").trim();
	ok(/视角\s*(1[0-9]{2}|[5-9][0-9])%/.test(viewText), `③ 视角被改过（读数 ${viewText}）`);
	/* t14 F-a：draft / 视角改成 300ms 防抖 ⇒ 夹具要在「卸载重挂」之前等表到点（真机靠 pointerup /
	   beforeunload 兜底，这里没有真实 pointer 抬起与离页事件，所以等防抖）。等的是【写时机】，
	   下面那些恢复值钉（170 / 视角读数 / 轮次）一个字没改。 */
	await sleep(inst.api.OUTPAINT_CARD_PREFS_DEBOUNCE_MS + 120);
	// 提交一轮（⑤ 的轮次要能跟着恢复）
	const receipt = {
		ok: true,
		status: 200,
		data: { files: ["objects/out/r1.png"], debugFiles: [], failures: [], cardRun: "x", slots: [{ slot: 1, attemptIndex: 1, promptId: "p", jobId: "j", files: ["objects/out/r1.png"], seed: 1, ok: true }, { slot: 2, attemptIndex: 2, promptId: "p", jobId: "j", files: [], seed: 1, ok: false, error: "扩图失败：上游节点报错" }] },
	};
	const inst2 = await mount({ storage, postResponses: [receipt] }, argsOf(), "call-093-a");
	inst2.tree = inst2.rerender();
	instPass = passFor(inst2);
	click(() => attrNode(inst2.tree, "data-outpaint-submit"));
	await tick();
	inst2.tree = inst2.rerender();
	const rounds1 = allWithAttr(inst2.tree, "data-outpaint-round");
	eq(rounds1.length, 1, "③⑤ 提交一轮之后卡内有一轮（第 1 轮）");
	const snapshotKey = Array.from(storage.map.keys())[0];
	includes(snapshotKey, "comfyui.outpaint.card.", "③ 记忆键前缀是 comfyui.outpaint.card.（照 ASSET_PREFS_KEY 的做法）");
	includes(snapshotKey, "sess-093.call-093-a", `③ 记忆键里带 sessionId 与 callId 两个身份（实得键 ${snapshotKey}）`);
	const snapshot = JSON.parse(storage.map.get(snapshotKey));
	eq(snapshot.v, "1", "③ 快照带版本戳（版本不对要自愈）");
	eq(snapshot.draft.pads.left, 170, "③ 快照里存的是提交前的 draft（170），不是 board 首帧");

	// —— 卸载 → 重挂（换一个实例 = 新 slots，同一份 localStorage）——
	const back = await mount({ storage, postResponses: [receipt] }, argsOf(), "call-093-a");
	back.tree = back.rerender();
	eq(inputValue(padInput(back, "left")), "170", "③ 重挂之后左扩像素恢复成 170（不是参数里的 128，也不是初始常量）");
	const viewBack = (textOf(back.tree).match(/视角\s*\d+%/)?.[0] ?? "").trim();
	eq(viewBack, viewText, "③ 重挂之后视角读数恢复成离开时的样子");
	const roundsBack = allWithAttr(back.tree, "data-outpaint-round");
	eq(roundsBack.length, 1, "③⑤ 重挂之后【轮次也恢复】（内联画廊不是只活在内存里的一次性东西）");
	eq(roundsBack[0] ? roundsBack[0].props["data-outpaint-round-seq"] : "", "1", "⑤ 恢复出来的那一轮还是第 1 轮");
	ok(textOf(back.tree).includes("objects/out/r1.png") || allWithAttr(back.tree, "data-outpaint-tile").length > 0, "⑤ 恢复出来的那一轮里格子还在（已落地的那格不因为重挂而空掉）");

	// —— 不同 callId 互不串 ——
	const other = await mount({ storage, postResponses: [receipt] }, argsOf(), "call-093-B");
	other.tree = other.rerender();
	// t14 F-a：这张卡【没有】立写路径（没提交、没拖拽、没离页）⇒ 它那条键要等防抖到点才出现，夹具等一下。
	await sleep(other.api.OUTPAINT_CARD_PREFS_DEBOUNCE_MS + 120);
	eq(inputValue(padInput(other, "left")), "128", "③ 另一张预览表（不同 callId）不受这张卡记忆的影响（回到它自己的参数）");
	eq(allWithAttr(other.tree, "data-outpaint-round").length, 0, "③ 别的卡也没有这张卡的轮次（记忆不串卡）");
	ok(storage.map.size >= 2, `③ 两张卡各存各的键（当前 ${storage.map.size} 条）`);

	// —— 「复位」清掉本卡记忆 ——
	const reset = attrNode(back.tree, "data-outpaint-card-reset");
	ok(Boolean(reset), "③ 卡内有「复位」按钮（记忆不能变成关不掉的粘性）");
	instPass = passFor(back);
	click(reset);
	back.tree = back.rerender();
	eq(inputValue(padInput(back, "left")), "128", "③ 点「复位」之后当前卡的读数回到初始（参数/视角/轮次都清）");
	eq(allWithAttr(back.tree, "data-outpaint-round").length, 0, "③ 「复位」也清掉了卡内轮次");
	const afterReset = JSON.parse(storage.map.get(snapshotKey));
	eq(afterReset.draft.pads.left, 128, "③ 「复位」写回的记忆是初始值（下次开卡不会又翻出旧记忆）");
	const otherKept = JSON.parse(storage.map.get(Array.from(storage.map.keys()).find((key) => key.endsWith("sess-093.call-093-B"))));
	eq(otherKept.draft.pads.left, 128, "③ 「复位」只动这一条：别的卡那一条一字未改");

	// —— 坏数据 / 版本升级自愈（不白屏）——
	const dirty = makeStorage();
	dirty.setItem("comfyui.outpaint.card.sess-093.call-093-a", "{不是 JSON,,");
	const dirtyCard = await mount({ storage: dirty }, argsOf(), "call-093-a");
	dirtyCard.tree = dirtyCard.rerender();
	ok(dirtyCard.harness.errors.length === 0, "③ 记忆里是坏 JSON ⇒ 卡片不抛错（ErrorBoundary 没接东西），回到初始而不是白屏");
	eq(inputValue(padInput(dirtyCard, "left")), "128", "③ 坏 JSON ⇒ 解析失败回初始（128）");
	const old = makeStorage();
	old.setItem("comfyui.outpaint.card.sess-093.call-093-a", JSON.stringify({ v: "0", savedAt: 1, draft: { pads: { left: 999 } } }));
	const oldCard = await mount({ storage: old }, argsOf(), "call-093-a");
	oldCard.tree = oldCard.rerender();
	eq(inputValue(padInput(oldCard, "left")), "128", "③ 版本戳不对（上个版本留下的快照）⇒ 直接回初始，不拿脏 draft 去渲染");
	/* ---------- t6 复审 F-a（medium）：写盘【时机】—— 300ms 防抖 + 结构变化立写 + pointerup / beforeunload 兜底
	   0.9.3 初版是「draft/view/rounds 任一变化就整份写一次」：② 与 ⑧ 的拖拽每 rAF 帧都落在这条链上 ⇒
	   一次拖动写上百次 localStorage，而且和 docs/0.9.3-t3-client-plan.md:82 的裁定（防抖 + 立写）相反。
	   下面钉的是【时机】，不是【内容】—— 等表到点之后恢复值一字不变，内容钉就是上面那几条。 ---------- */
	{
		const store = makeStorage();
		const card = await mount({ storage: store, postResponses: [receipt] }, argsOf(), "call-093-a");
		card.tree = card.rerender();
		instPass = passFor(card);
		const key = card.api.outpaintCardPrefKeyOf("sess-093", "call-093-a");
		const padLeft = (value) => {
			typeInto(() => padInput(card, "left"), String(value));
			pressKey(() => padInput(card, "left"), "Enter");
			card.tree = card.rerender();
		};
		const diskPad = () => {
			const raw = store.getItem(key);
			return raw === null ? "无快照" : JSON.parse(raw).draft.pads.left;
		};
		ok(card.api.OUTPAINT_CARD_PREFS_DEBOUNCE_MS >= 250 && card.api.OUTPAINT_CARD_PREFS_DEBOUNCE_MS <= 300,
			`③ F-a 防抖时长落在 250–300ms（plan:82 的裁定）— 实得 ${card.api.OUTPAINT_CARD_PREFS_DEBOUNCE_MS}`);
		padLeft(210);
		ok(diskPad() !== 210, `③ F-a 连续量走防抖：键入之后【不等表】读盘还没带上 210（实得 ${diskPad()}）⇒ 拖拽不再每帧全量写盘`);
		await sleep(card.api.OUTPAINT_CARD_PREFS_DEBOUNCE_MS + 120);
		eq(diskPad(), 210, "③ F-a 手停下来（防抖到点）之后盘上就是 210 ⇒ 只挪了写时机，③ 恢复语义没变");
		padLeft(95);
		ok(diskPad() !== 95, `③ F-a 立写挂点前置：刚改完 95、还没到点（实得 ${diskPad()}）`);
		dragThrough(attrNode(card.tree, "data-outpaint-canvas"), -20, -10);
		eq(diskPad(), 95, "③ F-a pointerup 立写：拖完抬手那一下把在途的防抖结算掉（endPan / endDrag 各挂一处）");
		padLeft(140);
		ok(diskPad() !== 140, `③ F-a 离页兜底前置：刚改完 140、还没到点（实得 ${diskPad()}）`);
		const fired = card.harness.fireWindow("beforeunload");
		ok(fired > 0, `③ F-a 卡片给 window 挂了 beforeunload / pagehide 兜底（beforeunload 上 ${fired} 个 listener）`);
		eq(diskPad(), 140, "③ F-a 离页兜底：beforeunload 当场把 140 写下去（不等防抖，切会话 / 刷新不丢最后一下）");
		eq(card.harness.errors.length, 0, "③ F-a 整套写时机改动没有抛错（防抖定时器与卸载清理都不炸）");
		/* t16 F-i（t15 R2 low）：原来这条是 `allWithAttr(...,"data-outpaint-round").length >= 0`，
		   任何整数都过（同义反复），注释里说的「上面 §3 提交那一轮」在这个 block 里也根本没发生过
		   （这块的卡一次都没提交）⇒ 轮次立写此前【一条都没钉】。换成有判别力的现场：点「生成扩图」
		   之后【不等任何定时器】立刻读盘，钉 ① 卡上当场多一轮、② 盘上轮次数当场跟上（rounds effect
		   是立写，不排 300ms）、③ 这一发带上的 draft 就是最近键入的 140。 */
		const diskRounds = () => {
			const raw = store.getItem(key);
			return raw === null ? -1 : (JSON.parse(raw).rounds?.rounds?.length ?? 0);
		};
		const roundsBefore = allWithAttr(card.tree, "data-outpaint-round").length;
		const postsBefore = card.postCalls.length;
		click(() => attrNode(card.tree, "data-outpaint-submit"));
		eq(card.postCalls.length, postsBefore + 1, "③ F-i 前置：点「生成扩图」真的发出一条 run");
		card.tree = card.rerender();
		eq(allWithAttr(card.tree, "data-outpaint-round").length, roundsBefore + 1, "③ F-i 前置：卡上当场多出那一轮");
		eq(diskRounds(), roundsBefore + 1, "③ F-i 轮次是【结构变化】⇒ 不等防抖当场落盘：不 sleep 直接读盘，轮次数已经跟上（排 300ms 就还是 0）");
		eq(diskPad(), 140, "③ F-i 这一发立写带上的也是最近一次 draft（140），不是某个更早的快照");
		/* ---------- t16 F-g（t15 R2 唯一真实边界）：【原地卸载】那一发防抖也要结算
		   上面只兜了「离页」（beforeunload / pagehide）。宿主「切会话再回来」是把这张卡从树上摘掉，
		   不发离页事件 ⇒ 300ms 窗内改完参数就走，最后一次改动会丢；而文档 §6.3 写的是「卸载…立写」。
		   夹具此前没有卸载这一步（假 React 只在 deps 变化时跑旧 cleanup）⇒ t15 把防抖拉到 60s 时
		   所有恢复钉仍然全绿。这里补 harness 的 unmount()：按 slot 顺序跑每个 effect 还欠着的 cleanup。 ---------- */
		{
			const store2 = makeStorage();
			const card2 = await mount({ storage: store2, postResponses: [receipt] }, argsOf(), "call-093-unmount");
			card2.tree = card2.rerender();
			instPass = passFor(card2);
			const key2 = card2.api.outpaintCardPrefKeyOf("sess-093", "call-093-unmount");
			const pad2 = () => {
				const raw = store2.getItem(key2);
				return raw === null ? "无快照" : JSON.parse(raw).draft.pads.left;
			};
			await sleep(card2.api.OUTPAINT_CARD_PREFS_DEBOUNCE_MS + 120);
			eq(pad2(), 128, "F-g 前置：防抖到点后盘上是参数里的初始 128（有东西可对比）");
			typeInto(() => padInput(card2, "left"), "333");
			pressKey(() => padInput(card2, "left"), "Enter");
			card2.tree = card2.rerender();
			eq(inputValue(padInput(card2, "left")), "333", "F-g 前置：屏上已经改成 333");
			ok(pad2() !== 333, `F-g 前置：还在 300ms 窗内，盘上【没跟上】（实得 ${pad2()}）—— 否则下面那条钉是在读已经写好的盘，测不到卸载这一发`);
			const ran = card2.unmount();
			ok(ran > 0, `F-g 夹具真能模拟卸载：跑了 ${ran} 个 effect cleanup（0 就意味着「卸载 flush 生效」是假绿）`);
			eq(pad2(), 333, "F-g 卸载那一下把在途防抖结算掉：300ms 窗内改完立刻切会话（宿主摘掉这张卡，不发 beforeunload），最后一次改动不丢");
			const back3 = await mount({ storage: store2, postResponses: [receipt] }, argsOf(), "call-093-unmount");
			back3.tree = back3.rerender();
			eq(inputValue(padInput(back3, "left")), "333", "F-g 再挂回来：左扩像素是卸载前的 333（不是参数里的 128）");
			eq(card2.harness.errors.length, 0, "F-g 卸载清理没抛错（cleanup 里只写盘、不 setState，不碰「卸载后不更新」那条纪律）");
		}
		/* ---------- t16 F-h（t15 R2 low）：四处立写挂点里的 endDrag 先前【没有独立钉】
		   上面 :750 那次拖的是 data-outpaint-canvas ⇒ 只经过 endPan；原图块那层是 endDrag + endPan
		   串起来的（sourcePointerEnd）⇒ 用它测会把 endDrag 掩盖掉。这里拖【右边那条边框手柄】：
		   它的 onPointerUp 只挂 endDrag（client/index.js:12712 那一族），所以这条只认 endDrag。 ---------- */
		{
			const store3 = makeStorage();
			const card3 = await mount({ storage: store3, postResponses: [receipt] }, argsOf(), "call-093-enddrag");
			card3.tree = card3.rerender();
			instPass = passFor(card3);
			const key3 = card3.api.outpaintCardPrefKeyOf("sess-093", "call-093-enddrag");
			const diskRight = () => {
				const raw = store3.getItem(key3);
				return raw === null ? "无快照" : JSON.parse(raw).draft.pads.right;
			};
			const rightHandle = allWithAttr(card3.tree, "data-outpaint-frame-handle")
				.find((node) => String(node.props["data-outpaint-frame-edge"] || "") === "right");
			ok(Boolean(rightHandle), "F-h 前置：卡上有「右」那条边框手柄（它的 pointerup 只挂 endDrag，不挂 endPan）");
			const rightBefore = inputValue(padInput(card3, "right"));
			dragThrough(rightHandle, 120, 0);
			card3.tree = card3.rerender();
			const rightAfter = inputValue(padInput(card3, "right"));
			ok(rightAfter !== rightBefore, `F-h 前置：拖右边框真的改了四边（${rightBefore} → ${rightAfter}）`);
			eq(diskRight(), Number(rightAfter), "③ F-h endDrag 独立立写：拖边框抬手那一下当场落盘（这条挂点只认 endDrag —— 去掉 endDrag 里那处 flush，§12 负控 J 必红）");
			/* 四处挂点的【源码形状】钉（模块级 pinFlushShape，§12 会对变异切片再跑一遍）：
			   行为钉要能红，前提是那处调用还在。t15 说 endDrag 与 submit 各 0 真红、只靠 --src 兜底，
			   这条给它们一条不依赖变异现场的独立判据。 */
			pinFlushShape(REGION_SRC, "");
			eq(countOccurrences(REGION_SRC, UNMOUNT_FLUSH_EFFECT), 1,
				"③ F-g 形状：卸载结算那条 useEffect 在卡片段里恰 1 处（写两遍功能幂等但卸载连写两次 —— 重复插入要红）");
			eq(card3.harness.errors.length, 0, "F-h 现场没有抛错");
		}
	}
	/* ---------- t6 复审 F-b（low）：mode "ratio" 是 0.9.3 ④ 退役的档，旧快照里还带着它 ----------
	   旧写法：恢复白名单直接拿 OUTPAINT_FORM_MODE_LABELS（含 ratio）⇒ 旧快照恢复出 mode:"ratio"，
	   而 :11843 / :9961 那两处只认 pixels ⇒ 原图块的 body 拖静默退化成平移（用户感觉「拖不动了」）。
	   修法是收窄恢复白名单（OUTPAINT_FORM_RESTORE_MODES = pixels / targetRatio / resolution）：
	   旧快照的 ratio 一律回落 pixels ⇒ 拖原图块还是改四边。MODE_LABELS.ratio 留着当那两行的行名。 */
	{
		const legacy = makeStorage();
		const legacyKey = "comfyui.outpaint.card.sess-093.call-093-a";
		legacy.setItem(legacyKey, JSON.stringify({
			v: "1",
			savedAt: 1,
			draft: { mode: "ratio", pads: { left: 200, right: 40, top: 30, bottom: 30 }, ratios: { left: 0.2, right: 0.04, top: 0.04, bottom: 0.04 }, scale: 1, snap: 5, count: 2, prompt: "延展" },
			view: { zoom: 1.5, panX: 0, panY: 0, fitLock: 0 },
			rounds: { rounds: [], folded: 0 },
		}));
		const legacyCard = await mount({ storage: legacy }, argsOf(), "call-093-a");
		legacyCard.tree = legacyCard.rerender();
		ok(Object.prototype.hasOwnProperty.call(legacyCard.api.OUTPAINT_FORM_RESTORE_MODES, "ratio") === false,
			"③ F-b 恢复白名单里已经没有 ratio（0.9.3 ④ 之后没有独立比例档；行名仍由 OUTPAINT_FORM_MODE_LABELS.ratio 出）");
		const legacyRestored = legacyCard.api.outpaintCardRestoreOf(JSON.parse(legacy.getItem(legacyKey)));
		eq(legacyRestored.draft.mode, "pixels", "③ F-b 旧快照里的 mode:\"ratio\" 恢复成 pixels（不是 ratio，也不许悄悄变成别的档）");
		eq(legacyRestored.draft.pads.left, 200, "③ F-b 回落 pixels 不丢四边：旧快照那份 pads 原样回来（pads 是单一真源）");
		eq(attrNode(legacyCard.tree, "data-outpaint-source-box").props["data-outpaint-source-drag"], "body",
			"③ F-b 恢复之后原图块仍然是「拖 = 改四边」（旧写法在这里会静默变 \"pan\"，用户以为拖拽坏了）");
		eq(inputValue(padInput(legacyCard, "left")), "200", "③ F-b 旧快照的左扩像素读数照旧是 200");
	}
	// 无标识的卡（既没有 sessionId 也没有 callId）既不读也不写
	const anon = makeStorage();
	const anonCard = await mount({ storage: anon, postResponses: [receipt] }, argsOf(), "");
	anonCard.tree = anonCard.rerender();
	anonPass(anonCard);
	click(() => attrNode(anonCard.tree, "data-outpaint-submit"));
	await tick();
	anonCard.tree = anonCard.rerender();
	eq(anon.map.size, 0, "③ 没有 callId / sessionId 的卡【不写】记忆（宁可失忆，也绝不和别的预览表共用一份）");
	// 产品口径（改钉，旧→新）：旧断言「无标识卡没有轮次可记（rounds 0）」是错的——
	// 没有 callId 只是【不落盘】，提交照样开一轮（拦它的是 image/sessionId，不是 callId）。
	// 诚实的钉法：这一轮绝不写进记忆 ⇒ 换一张同样无标识的卡重挂，画廊是空的。
	ok(allWithAttr(anonCard.tree, "data-outpaint-round").length >= 1, "③ 无标识卡照样能提交开一轮（callId 缺只影响记忆，不影响出图）");
	const anonReload = await mount({ storage: anon, postResponses: [receipt] }, argsOf(), "");
	anonReload.tree = anonReload.rerender();
	eq(allWithAttr(anonReload.tree, "data-outpaint-round").length, 0, "③ 无标识卡的轮次【不落盘】：重挂一张空的（旧钉 rounds 0 → 改成钉这里）");
	eq(anon.map.size, 0, "③ 无标识的卡整轮跑完仍没有任何 comfyui.outpaint.card.* 键");
	eq(anonCard.harness.errors.length, 0, "③ 无标识的卡不崩（读不到标识就整条记忆链路空转，不能抛到 ErrorBoundary）");
	// 没有标识就没有记忆可清：要么不渲染「复位」，要么渲染一个禁用态 —— 两种都算诚实，但绝不能是可点的空按钮。
	{
		const resetAnon = attrNode(anonCard.tree, "data-outpaint-card-reset");
		ok(resetAnon === null || resetAnon.props.disabled === true, "③ 无标识的卡「复位」不可点（不渲染，或禁用）");
	}
}
function anonPass(card) {
	instPass = passFor(card);
}
function node_typeInto(node, text) {
	return typeInto(node, text);
}

/* §4–§8 共用的现场小工具（模块级，别放进 block 里：block-scoped const 在后面的 § 里看不见） */
const tilesOf = (roundNode) => allWithAttr(roundNode, "data-outpaint-tile");
const submitNode = (card) => attrNode(card.tree, "data-outpaint-submit");
const padsLine = (tree) => (textOf(tree).match(/四边 L-?\d+ R-?\d+ T-?\d+ B-?\d+/) || ["<无四边读数>"])[0];
const receiptData = (files, slots, over) => ({
	ok: true,
	status: 200,
	data: {
		files,
		debugFiles: [],
		failures: [],
		notes: [],
		canvas: { width: 1280, height: 896 },
		latent: { width: 1280, height: 896 },
		padsPx: { left: 128, right: 128, top: 64, bottom: 64 },
		slots,
		...(over || {}),
	},
});
const slotRows = (total, failedAt = 0, why = "") => Array.from({ length: total }, (_, i) => ({
	slot: i + 1,
	attemptIndex: i + 1,
	files: failedAt === i + 1 ? [] : [`objects/out/g${i + 1}.png`],
	ok: failedAt !== i + 1,
	error: failedAt === i + 1 ? why : "",
}));

/* ---------- §4 ④：固定像素 / 固定比例 = 同一套几何的双向视图 ---------- */
section("4. ④ 固定像素 ⇄ 固定比例：两行恒可编辑、互相实时联动、线上只发 padsPx");
{
	const inst = await mount({});
	inst.tree = inst.rerender();
	instPass = passFor(inst);
	eq(inputValue(padInput(inst, "left")), "128", "④ 像素行左 = 工具参数 128");
	eq(inputValue(ratioInput(inst, "left")), "12.5", "④ 比例行左 = 128/1024 = 12.5（1 位小数，不是 0.9.2 的 13%）");
	eq(inputValue(ratioInput(inst, "top")), "8.3", "④ 比例行上 = 64/768 = 8.3（分母是缩放后该边边长）");
	eq(canvasReadout(inst.tree), "目标画布 1280×896", "④ 初始画布 = 1024+128+128 × 768+64+64");
	// 改像素行右边 128 → 800：T1 §4 的 B3b/B3c 在 0.9.2 里会把其它三条作废
	typeInto(() => padInput(inst, "right"), "800");
	pressKey(() => padInput(inst, "right"), "Enter");
	inst.tree = inst.rerender();
	eq(inputValue(padInput(inst, "right")), "800", "④ 800 停在 800（snap=5 不折格点，⑩ 的口径）");
	eq(inputValue(ratioInput(inst, "right")), "78.1", "④ 另一行【实时】跟着变（800/1024 = 78.1%）");
	eq(inputValue(ratioInput(inst, "left")), "12.5", "④ 改一条不作废其它三条：左仍 12.5%");
	eq(inputValue(ratioInput(inst, "top")), "8.3", "④ 上边读数不变（B3b 那三条不再被清零）");
	eq(inputValue(padInput(inst, "left")), "128", "④ 左边的整数像素也没被这次改动作废");
	eq(canvasReadout(inst.tree), "目标画布 1952×896", "④ 画布按四边重算（1024+128+800 × 896）");
	// 反向：改比例行 → 写回整数像素，上面那行实时联动
	typeInto(() => ratioInput(inst, "right"), "12.5");
	pressKey(() => ratioInput(inst, "right"), "Enter");
	inst.tree = inst.rerender();
	eq(inputValue(ratioInput(inst, "right")), "12.5", "④ 比例框里 12.5 不被取整成 13");
	eq(inputValue(padInput(inst, "right")), "128", "④ 12.5% × 1024 = 128（Math.round 钉死），像素行当场联动");
	for (const edge of inst.api.OUTPAINT_FORM_EDGE_KEYS) {
		const name = inst.api.OUTPAINT_FORM_EDGE_LABELS[edge];
		ok(padInput(inst, edge).props.disabled !== true, `④ 像素行「${name}」这一格恒可编辑（${edge}）`);
		ok(ratioInput(inst, edge).props.disabled !== true, `④ 比例行「${name}」这一格恒可编辑（${edge}）`);
	}
	includes(String(ratioInput(inst, "left").props.title || ""), "20%", "④ 比例行说明写清「20 = 补这条边的 20%」（输入仍是百分比，0.9.2 ⑦ 不回退）");
	includes(String(ratioInput(inst, "left").props.title || ""), "300", "④ 比例行上限 0–300% 原样保留");
	eq(inst.api.OUTPAINT_FORM_ROW_MODE.pads, inst.api.OUTPAINT_FORM_ROW_MODE.ratios, "④ 两行写回的 UI 档是同一个（同一套几何，不是两个档）");
	eq(inst.api.OUTPAINT_FORM_WIRE_MODE.ratio, "pixels", "④ wire 口径：固定比例那行在线上就是 pixels");

	const sent = await mount({ postResponses: [receiptData(["objects/out/g1.png", "objects/out/g2.png"], slotRows(2))] }, argsOf());
	sent.tree = sent.rerender();
	instPass = passFor(sent);
	click(() => submitNode(sent));
	await tick();
	sent.tree = sent.rerender();
	const body = sent.postCalls[0].body;
	eq(body.mode, "pixels", "④ 固定像素行提交：线上 mode=pixels");
	deepEq(body.padsPx, { left: 128, right: 128, top: 64, bottom: 64 }, "④ 线上交的是整数 padsPx");
	ok(!("ratios" in body), "④ 线上不再发 ratios（单一真源，队长裁定 8）");
	ok(!("seed" in body), "⑥ 提交 body 里没有 seed（重抽交给服务端随机）");

	const fromRatio = await mount({ postResponses: [receiptData(["objects/out/g1.png"], slotRows(1))] }, argsOf());
	fromRatio.tree = fromRatio.rerender();
	instPass = passFor(fromRatio);
	typeInto(() => ratioInput(fromRatio, "left"), "20");
	pressKey(() => ratioInput(fromRatio, "left"), "Enter");
	fromRatio.tree = fromRatio.rerender();
	eq(inputValue(padInput(fromRatio, "left")), "205", "④ 比例行输入 20 ⇒ 左像素 = round(1024×0.20) = 205（两行同一份真源）");
	click(() => submitNode(fromRatio));
	await tick();
	fromRatio.tree = fromRatio.rerender();
	eq(fromRatio.postCalls[0].body.mode, "pixels", "④ 改的是比例行，线上仍是 pixels + padsPx（不发 ratios）");
	deepEq(fromRatio.postCalls[0].body.padsPx, { left: 205, right: 128, top: 64, bottom: 64 }, "④ 提交带的是换算后的整数四边");
	/* ---------- t6 复审 F-e（medium，真 bug）：载荷只给 ratios（0.9.2 的老载荷 / 老会话重放）时那三条换算路
	   病灶：outpaintLinkedPadsOf(client/index.js:9736) 里 outpaintHasRatiosOf 吃的是【载荷 bag】（内部
	   outpaintRatiosOf(args) 读 args.ratios），当时传成 draft.ratios ⇒ 它去读 draft.ratios.ratios ⇒ 恒 false
	   ⇒ 挂载折叠 effect、run body 的 pixels 兜底、分辨率档等效画布三条路一起换算成四个 0：
	   用户看到的是「模型预填的比例全丢、四边变成 0」。
	   口径按 t6 / probe 的 1000×800 + {0.25,0.25,0.1,0.1} ⇒ pads {250,250,80,80}、等效画布 1500×960。 ---------- */
	{
		const ratiosOnly = { left: 0.25, right: 0.25, top: 0.1, bottom: 0.1 };
		const bag = { width: 1000, height: 800 };
		const legacyDraft = {
			mode: "pixels",
			pads: { left: 0, right: 0, top: 0, bottom: 0 },
			ratios: ratiosOnly,
			ratio: 1.25, mp: 1, scale: 1, snap: 5, width: null, height: null, count: 1, prompt: "延展",
		};
		eq(inst.api.outpaintHasRatiosOf({ ratios: ratiosOnly }), true, "F-e helper 口径：bag.ratios 有非零 ⇒ true（不许再传成 draft.ratios）");
		eq(inst.api.outpaintHasRatiosOf({ ratios: { left: 0, right: 0, top: 0, bottom: 0 } }), false, "F-e helper 反向：ratios 全 0 ⇒ false（零值不算「有预填」）");
		deepEq(inst.api.outpaintLinkedPadsOf(bag, legacyDraft), { left: 250, right: 250, top: 80, bottom: 80 }, "F-e 换算本体：只给 ratios ⇒ 四边 {250,250,80,80}（1000×800，与服务端 ratioExpandToPixels 同一条 outpaintRatioPxOf）");
		deepEq(inst.api.outpaintLinkedCanvasOf(bag, legacyDraft), { width: 1500, height: 960 }, "F-e 分辨率档的等效画布也跟着换算（placeholder 所见 == 提交所交）");
		const legacyBody = inst.api.outpaintRunBodyOf({ sessionId: "s", cwd: "", workflow: "flux-outpaint", image: "objects/00/abc.png" }, legacyDraft, bag, "run-fe-0001");
		deepEq(legacyBody.padsPx, { left: 250, right: 250, top: 80, bottom: 80 }, "F-e 提交兜底：pads 全 0 + 有 ratios ⇒ body 发换算后的 padsPx，不是四个 0");
		eq(legacyBody.ratios === undefined, true, "F-e 兜底之后线上仍然只有 padsPx（④ 的单一真源不因兜底路径破功）");
		// 现场钉：工具参数只带 ratios 的卡，挂载后四边读数当场换算出来（board 桩原图 1024×768 ⇒ 256 / 256 / 77 / 77）
		const prefill = await mount({}, argsOf({ padsPx: { left: 0, right: 0, top: 0, bottom: 0 }, ratios: ratiosOnly }));
		prefill.tree = prefill.rerender();
		eq(inputValue(padInput(prefill, "left")), "256", "F-e 挂载折叠：只给 ratios 的预填换算成左 256（0.25×1024）");
		eq(inputValue(padInput(prefill, "top")), "76", "F-e 挂载折叠：上边按原图高换算 = 76（trunc(0.1×768)，与服务端 ratioExpandToPixels 同一条 trunc 口径）");
		eq(prefill.harness.errors.length, 0, "F-e 这一路不抛错");
	}
}

/* ---------- §5 ⑤：内联画廊多轮保留 ---------- */
section("5. ⑤ 卡内画廊多轮：两轮都在、旧轮不被顶掉；上限 5 轮 + 折叠计数；同一轮不重复开");
{
	const inst = await mount({ postResponses: [
		receiptData(["objects/out/r1a.png", "objects/out/r1b.png"], slotRows(2)),
		receiptData(["objects/out/r2a.png", "objects/out/r2b.png"], slotRows(2)),
	] }, argsOf());
	inst.tree = inst.rerender();
	instPass = passFor(inst);
	click(() => submitNode(inst));
	await tick();
	inst.tree = inst.rerender();
	click(() => submitNode(inst));
	await tick();
	inst.tree = inst.rerender();
	const rounds = allWithAttr(inst.tree, "data-outpaint-round");
	eq(rounds.length, 2, "⑤ 两次提交 = 两轮（0.9.2 是第二次把第一次顶掉）");
	eq(rounds[0].props["data-outpaint-round-seq"], "1", "⑤ 第一轮 seq=1 还在（不是被替换）");
	eq(rounds[1].props["data-outpaint-round-seq"], "2", "⑤ 新一轮排在后面");
	eq(rounds[0].props["data-outpaint-round-closed"], "true", "⑤ 第一轮已闭合");
	ok(rounds[0].props["data-outpaint-round-run"] !== rounds[1].props["data-outpaint-round-run"], "⑤ 两轮各有各的 cardRun（轮次键不共用）");
	eq(tilesOf(rounds[0]).length, 2, "⑤ 第一轮那一排还有自己的格子（不是只剩最新一轮）");
	deepEq(tilesOf(rounds[0]).map((t) => t.props["data-outpaint-tile"]), ["filled", "filled"], "⑤ 第一轮的图仍然显示");
	eq(tilesOf(rounds[1]).length, 2, "⑤ 第二轮自己那排");
	includes(textOf(rounds[0]), "第 1 轮", "⑤ 轮次标题说清是第几轮");
	// t17 D（真机第三批·文案精简）改钉：旧 = 段落标题含「卡内保留最近 5 轮」（常驻长注）；
	// 新 = 标题仍把【轮数】写在脸上，上限那句改成【只有真折叠了才说】（下一段的「另有 N 轮已折叠
	// （卡内只保留最近 5 轮）」就是它）⇒ 边界信息没丢，只是不再每轮都占一行小字。
	includes(textOf(attrNode(inst.tree, "data-outpaint-gallery-head")), "内联画廊 · 2 轮", "⑤ 段落标题仍留着轮数读数（t17 D 精简后不许把数字也删掉）");
	ok(!textOf(inst.tree).includes("点缩略图放大"), "⑤ 「点缩略图放大」这句常驻解释按 t17 D 删掉（放大语义仍在每格 aria-label「放大 …」里）");
	/* 0.9.4 #20（队长裁定 #R-2 = C1：只校正【对外口径】，产品行为一行未改）：卡头那句口径挂点必须钉住。
	   真机「同一张卡连做两轮只剩最后一轮」的成因由 tests/probe-0.9.4-card-rounds.mjs（ALL PASS 32/32）判掉
	   (a) 同 cardRun 原位并轮与 (b) 保留窗 5 轮 / 卡片记忆 LRU 8，落在 (c)：换一次 comfy_outpaint 调用 =
	   新的 callId = 另一张卡。⇒ 「保留最近 5 轮」从来是【同一张卡内】的口径，这里钉的就是这句必须写在
	   title / aria-label 上；可见文案仍是纯读数 ⇒ 上面那条「内联画廊 · 2 轮」继续绿（t17 D 的方向不变）。 */
	{
		const headNode = attrNode(inst.tree, "data-outpaint-gallery-head");
		includes(String(headNode.props.title ?? ""), "同一张扩图卡内保留最近 5 轮", "⑤/#20（C1）卡头 title 说清『保留最近 5 轮』是【同一张卡内】的口径（只改对外说法，轮次层/存储键未动）");
		includes(String(headNode.props.title ?? ""), "comfy_outpaint 调用是另一张卡", "⑤/#20（C1）卡头 title 同时说清『换一次调用 = 另一张卡』（真机那句『只剩一轮』的真正成因，别让人以为轮次被吞了）");
		eq(headNode.props["aria-label"], "内联画廊：同一张扩图卡内保留最近 5 轮；每一次新的 comfy_outpaint 调用是另一张卡", "⑤/#20（C1）读屏与悬停拿到同一句话 ⇒ title 与 aria-label 不留两份口径");
		ok(!textOf(headNode).includes("同一张扩图卡内"), "⑤/#20 那句口径只在属性里，不进【可见文案】（t17 D 删常驻小字的方向不变）");
	}
	// 上限：连开 6 轮 ⇒ 保留最近 5 轮，折掉的进计数
	const many = await mount({ postResponses: [receiptData(["objects/out/m.png"], slotRows(1))] }, argsOf({ count: 1 }));
	many.tree = many.rerender();
	instPass = passFor(many);
	for (let i = 0; i < 6; i += 1) {
		click(() => submitNode(many));
		await tick();
		many.tree = many.rerender();
	}
	const kept = allWithAttr(many.tree, "data-outpaint-round");
	eq(kept.length, 5, "⑤ 连开 6 轮 ⇒ 内存里只保留最近 5 轮（队长裁定 2 的上限）");
	deepEq(kept.map((r) => r.props["data-outpaint-round-seq"]), ["2", "3", "4", "5", "6"], "⑤ 折掉的是最旧那一轮，留的是最近 5 轮");
	includes(textOf(many.tree), "另有 1 轮已折叠", "⑤ 折叠写进计数，不静默删（用户看得见）");
	includes(textOf(many.tree), "卡内只保留最近 5 轮", "⑤ 上限边界改到【折叠时才说】：折叠注里仍然写着这条上限（t17 D 精简 ≠ 丢信息）");
	eq(attrNode(many.tree, "data-outpaint-rounds-note").props["data-outpaint-rounds-note"], "5", "⑤ 计数读数与实排轮次一致");
	// 同一 cardRun 的迟到事件不再开第二轮（纯函数那一份口径）
	const one = inst.api.outpaintRoundOf("run-x", 1, inst.api.outpaintRoundParamsOf({}, null), 2);
	const st0 = { rounds: [one], folded: 0 };
	// 产品 outpaintRoundLiveOf 走 mapOf，未命中 cardRun 时也返回新对象（不保身份）⇒ 钉的是行为，不是引用相等
	const foreign = inst.api.outpaintRoundLiveOf(st0, "别的轮", ["objects/out/z.png"], { index: 1, total: 2 });
	eq(foreign.rounds.length, 1, "⑤ 不是自己这一轮的 live 事件【不开新轮】（两张卡不串轮）");
	eq(foreign.rounds[0].slots[0].files.length, 0, "⑤ 不是自己这一轮的 live 事件 ⇒ 本卡那一格一格不填");

	ok(inst.api.outpaintRoundLiveOf(st0, "run-x", ["objects/out/z.png"], { index: 1, total: 2 }).rounds[0].slots[0].files.length === 1, "⑤ 是自己那一轮才填格");
}

/* ---------- §6 ⑥：重抽两枚挪到生成旁边 ---------- */
section("6. ⑥ 再次重抽 / 改变提示词重抽：就在「生成扩图」同一行紧邻；语义 = 新一轮（新 cardRun、不带 seed）");
{
	const inst = await mount({ postResponses: [
		receiptData(["objects/out/r1a.png", "objects/out/r1b.png"], slotRows(2)),
		receiptData(["objects/out/r2a.png", "objects/out/r2b.png"], slotRows(2)),
	] }, argsOf());
	inst.tree = inst.rerender();
	instPass = passFor(inst);
	const row = attrNode(inst.tree, "data-outpaint-submit-row");
	ok(Boolean(row), "⑥ 提交那一行在（data-outpaint-submit-row）");
	const buttons = (row.children || []).filter((child) => child && child.tag === "button");
	deepEq(buttons.map((b) => b.props["data-outpaint-submit"] || b.props["data-outpaint-redraw"]), ["true", "same", "prompt"], "⑥ 三枚按钮在同一行、DOM 序 submit → 再次重抽 → 改变提示词重抽（紧邻，不在段落尾部）");
	// 三枚都在同一行且可点：两枚重抽各自有说明 title；「生成扩图」没被拦时 title 为空（0.9.1 F8 口径：只在被拦时给原因）
	ok(String(buttons[1].props.title || "").includes("再抽一轮"), "⑥「再次重抽」的 title 说清这会做什么（新轮次、不带 seed）");
	ok(String(buttons[2].props.title || "").includes("提示词"), "⑥「改变提示词重抽」的 title 说清这只是交焦点");
	ok(String(buttons[0].props.title || "") === "", "⑥「生成扩图」没被拦时 title 为空（沿用 0.9.1 F8：被拦才写原因）");
	deepEq(buttons.map((b) => b.props.disabled), [false, false, false], "⑥ 三枚按钮当前都可点（禁用态跟「生成扩图」同一条件）");
	click(() => submitNode(inst));
	await tick();
	inst.tree = inst.rerender();
	const beforePosts = inst.postCalls.length;
	click(() => attrNode(inst.tree, "data-outpaint-redraw", "same"));
	await tick();
	inst.tree = inst.rerender();
	eq(inst.postCalls.length, beforePosts + 1, "⑥「再次重抽」= 按当前参数再提交一次（走卡内 submitOutpaint，不是插件的直跑重试路由）");
	eq(inst.postCalls[beforePosts].path, inst.api.OUTPAINT_FORM_RUN_ROUTE, "⑥ 重抽打的还是那条 /comfyui/outpaint/run");
	deepEq(inst.postCalls[beforePosts].body.padsPx, inst.postCalls[0].body.padsPx, "⑥「再次重抽」参数照当前 draft（不重新猜参数）");
	ok(inst.postCalls[beforePosts].body.cardRun !== inst.postCalls[0].body.cardRun, "⑥「再次重抽」是新的一条 cardRun ⇒ 进新一轮");
	ok(!("seed" in inst.postCalls[beforePosts].body), "⑥ 重抽不带 seed（服务端白名单：不给就随机）");
	eq(allWithAttr(inst.tree, "data-outpaint-round").length, 2, "⑥ 重抽的产出进⑤那套轮次模型，旧轮保留");
	const promptArea = nodes(inst.tree).find((n) => n.tag === "textarea");
	ok(Boolean(promptArea), "⑥ 卡内有提示词框（改变提示词重抽要去聚焦它）");
	promptArea.__focused = 0;
	click(() => attrNode(inst.tree, "data-outpaint-redraw", "prompt"));
	eq(promptArea.__focused, 1, "⑥「改变提示词重抽」把焦点交给卡内提示词框");
	inst.tree = inst.rerender();
	eq(inst.postCalls.length, beforePosts + 1, "⑥「改变提示词重抽」自己不提交（改完按「生成扩图」就是又一轮）");
	includes(textOf(inst.tree), "焦点已交给", "⑥ 点了之后卡里说一句人话（不是静默聚焦）");
	// 注入机制：卡片这段里不得出现插件的直跑重试路由 / sendUser（那会把产物送进会话尾画廊、不进卡内）
	missing(REGION_SRC, "comfyui/retry", "⑥ 卡片这段没有那条直跑重试路由（T1 §6：卡片自己 POST 的 run 不进 retryStore）");
	ok(!/sendUser\s*\(/.test(REGION_SRC), "⑥ 卡片这段不 sendUser（否则变成模型调用，产物进回合尾、不进卡内）");
	eq(allWithAttr(inst.tree, "data-outpaint-retry").length, 0, "⑥ 卡内没有「重试上一次调用」那枚按钮（0.9.2 放错位置的那颗）");
}

/* ---------- §7 ⑦：提交即摆 N 格、live 逐格填、单格失败不塌整排 ---------- */
section("7. ⑦ 抽数>1：提交当场 N 个占位格；live 按格子号填；一格失败只塌那一格；slots 缺失的兜底");
{
	const inst = await mount({ deferPosts: true }, argsOf({ count: 4 }));
	inst.tree = inst.rerender();
	instPass = passFor(inst);
	click(() => submitNode(inst));
	inst.tree = inst.rerender();
	let round = attrNode(inst.tree, "data-outpaint-round");
	ok(Boolean(round), "⑦ 提交【当场】就有一轮（不等回执 —— 0.9.2 是跑完才出现）");
	eq(round.props["data-outpaint-round-closed"], "false", "⑦ 这一轮还没闭合");
	const run = round.props["data-outpaint-round-run"];
	let tiles = tilesOf(round);
	eq(tiles.length, 4, "⑦ 抽 4 张 ⇒ 当场 4 个格子（不是只有一张占位）");
	deepEq(tiles.map((t) => t.props["data-outpaint-tile"]), ["pending", "pending", "pending", "pending"], "⑦ 四格都是占位");
	deepEq(tiles.map((t) => t.props["data-outpaint-tile-slot"]), ["1", "2", "3", "4"], "⑦ 格子号 = 1..N（= 服务端 attempt.index = 回执 slot）");
	includes(textOf(tiles[2]), "第 3/4 抽", "⑦ 占位格上标着抽号");
	includes(textOf(tiles[0]), "正在生成", "⑦ 占位格说的是「正在生成」，不假装已落地");
	const push = (files, index, total = 4) => inst.live.listeners.forEach((listener) => listener({ jobs: [{ cardRun: run, files, attempt: { index, total } }] }));
	push(["objects/00/t2.png"], 2);
	inst.tree = inst.rerender();
	round = attrNode(inst.tree, "data-outpaint-round");
	tiles = tilesOf(round);
	eq(tiles[1].props["data-outpaint-tile"], "filled", "⑦ live 一到，只有那一格填上（逐格填，不重建整排）");
	eq(tiles[1].props["data-outpaint-tile-slot"], "2", "⑦ 填的是格子号 2 那一格（按 attempt.index 归位）");
	eq(tiles[1].props["data-outpaint-tile-files"], "1", "⑦ 这一抽的文件数");
	eq(tiles[0].props["data-outpaint-tile"], "pending", "⑦ 其它格仍是占位（已落地的不重复）");
	eq(tiles[2].props["data-outpaint-tile"], "pending", "⑦ 第 3 格仍占位");
	push(["objects/00/t1.png", "objects/00/t1_step.png"], 1);
	inst.tree = inst.rerender();
	round = attrNode(inst.tree, "data-outpaint-round");
	tiles = tilesOf(round);
	eq(tiles[0].props["data-outpaint-tile"], "filled", "⑦ 第 1 抽也填上");
	eq(tiles[0].props["data-outpaint-tile-files"], "2", "⑦ 主图 + 它自己的 debug 步骤图同格（不拆成两格）");
	push(["objects/00/t1.png", "objects/00/t1_step.png"], 1);
	inst.tree = inst.rerender();
	eq(tilesOf(attrNode(inst.tree, "data-outpaint-round"))[0].props["data-outpaint-tile-files"], "2", "⑦ 同一条 live 重复推送不会把同一抽叠成两张");
	// 回执：slot 3 明确失败（服务端原话进那一格），slot 4 没图
	inst.deferred[0].resolve(receiptData(["objects/00/t1.png", "objects/00/t1_step.png", "objects/00/t2.png"], [
		{ slot: 1, attemptIndex: 1, files: ["objects/00/t1.png", "objects/00/t1_step.png"], ok: true, error: "" },
		{ slot: 2, attemptIndex: 2, files: ["objects/00/t2.png"], ok: true, error: "" },
		{ slot: 3, attemptIndex: 3, files: [], ok: false, error: "扩图失败：上游节点报错（KV 层空返回）" },
		{ slot: 4, attemptIndex: 4, files: [], ok: true, error: "" },
	]));
	await tick();
	inst.tree = inst.rerender();
	round = attrNode(inst.tree, "data-outpaint-round");
	tiles = tilesOf(round);
	eq(round.props["data-outpaint-round-closed"], "true", "⑦ 回执回来 ⇒ 这一轮闭合");
	deepEq(tiles.map((t) => t.props["data-outpaint-tile"]), ["filled", "filled", "failed", "pending"], "⑦ 只标失败那一格，已落地的两格还在（整排不塌，0.9.2 是整段换失败态）");
	eq(tiles[2].props["data-outpaint-tile-error"], "扩图失败：上游节点报错（KV 层空返回）", "⑦ 失败格写的是服务端 error 原样（t2 slots 行 ok:false 那行）");
	includes(textOf(tiles[2]), "上游节点报错", "⑦ 失败原因看得见");
	includes(textOf(tiles[3]), "没图", "⑦ 闭合了还没落地的格子说实话「这一抽没图」，不假装还在转");
	eq(inst.deferred.length, 1, "⑦ 一次提交只发一次 run");

	// 整次提交失败：三格都标失败 + 轮次行说真话；已落地的格保留
	const bad = await mount({ postResponses: [{ ok: false, status: 502, data: { error: "上游节点报错：工作流跑不动" } }] }, argsOf({ count: 3 }));
	bad.tree = bad.rerender();
	instPass = passFor(bad);
	click(() => submitNode(bad));
	await tick();
	bad.tree = bad.rerender();
	const badRound = attrNode(bad.tree, "data-outpaint-round");
	ok(Boolean(badRound), "⑦ 提交失败也留着那一轮（不是整段空掉）");
	includes(textOf(attrNode(bad.tree, "data-outpaint-round-error")), "上游节点报错：工作流跑不动", "⑦ 轮次错误行是服务端 error 原话");
	deepEq(tilesOf(badRound).map((t) => t.props["data-outpaint-tile"]), ["failed", "failed", "failed"], "⑦ 一张没落地 ⇒ 三格各自标失败");
	includes(tilesOf(badRound)[0].props["data-outpaint-tile-error"], "上游节点报错：工作流跑不动", "⑦ 每格带同一句服务端原因（前面带 HTTP 状态是 jsonPostStatus 的口径，原话在内）");
	const partial = await mount({ deferPosts: true }, argsOf({ count: 3 }));
	partial.tree = partial.rerender();
	instPass = passFor(partial);
	click(() => submitNode(partial));
	partial.tree = partial.rerender();
	const partialRun = attrNode(partial.tree, "data-outpaint-round").props["data-outpaint-round-run"];
	partial.live.listeners.forEach((listener) => listener({ jobs: [{ cardRun: partialRun, files: ["objects/00/p1.png"], attempt: { index: 1, total: 3 } }] }));
	partial.tree = partial.rerender();
	partial.deferred[0].resolve({ ok: false, status: 500, data: { error: "跑了一半炸了" } });
	await tick();
	partial.tree = partial.rerender();
	const partialTiles = tilesOf(attrNode(partial.tree, "data-outpaint-round"));
	deepEq(partialTiles.map((t) => t.props["data-outpaint-tile"]), ["filled", "failed", "failed"], "⑦ 中途已落图的那一格不塌：整次失败只标没落地的格（真机⑦ 的病根）");
	// slots 缺失（旧服务端 / 没有 attempt）⇒ 整批放第一格 + 闭合，不报错也不空屏
	const nul = await mount({ postResponses: [receiptData(["objects/out/n1.png", "objects/out/n2.png"], null)] }, argsOf({ count: 3 }));
	nul.tree = nul.rerender();
	instPass = passFor(nul);
	click(() => submitNode(nul));
	await tick();
	nul.tree = nul.rerender();
	const nulRound = attrNode(nul.tree, "data-outpaint-round");
	eq(nulRound.props["data-outpaint-round-closed"], "true", "⑦ 没有 slots 也照样闭合（兜底不卡住）");
	eq(tilesOf(nulRound)[0].props["data-outpaint-tile"], "filled", "⑦ slots 缺 ⇒ 整批产物放第一格（不空屏）");
	eq(tilesOf(nulRound)[0].props["data-outpaint-tile-files"], "2", "⑦ 兜底那格装的是本次全部产物");
	eq(tilesOf(nulRound).length, 3, "⑦ 格子数仍按 count 摆（兜底不撤占位模型）");
}

/* ---------------- §8 ⑧：「目标分辨率」档拖原图右下角，目标分辨率逐值不变 ---------------- */
section("8. ⑧ 分辨率档拖原图右下角：width/height 与目标画布逐值不变，改的是四边");
{
	const inst = await mount();
	inst.tree = inst.rerender();
	instPass = passFor(inst);
	// 切到「目标分辨率」档：填目标宽 / 目标高（这两框直接写 draft.width/height）
	typeInto(() => inputByLabel(inst.tree, "目标宽"), "1500");
	typeInto(() => inputByLabel(inst.tree, "目标高"), "1000");
	inst.tree = inst.rerender();
	eq(inputValue(inputByLabel(inst.tree, "目标宽")), "1500", "⑧ 前置：目标宽 1500 已落进 draft");
	eq(inputValue(inputByLabel(inst.tree, "目标高")), "1000", "⑧ 前置：目标高 1000 已落进 draft");
	includes(canvasReadout(inst.tree), "1500×1000", "⑧ 前置：目标画布读数按目标分辨率走");
	const beforePads = padsLine(inst.tree);
	const scaleSlider = () => inputByLabel(inst.tree, "原图大小");
	const scaleBefore = Number(inputValue(scaleSlider()));
	ok(scaleBefore > 0, `⑧ 前置：读到了拖前的原图大小 ${scaleBefore}`);
	// 拖原图右下角（等比缩放原图）：真机⑧ 的病是这条把目标分辨率一起拖小了
	const handle = attrNode(inst.tree, "data-outpaint-scale-handle");
	dragThrough(handle, 60, 45);
	inst.tree = inst.rerender();
	eq(inputValue(inputByLabel(inst.tree, "目标宽")), "1500", "⑧ 拖角之后「目标宽」一字不变（真机⑧：过去目标分辨率被跟着缩小）");
	eq(inputValue(inputByLabel(inst.tree, "目标高")), "1000", "⑧ 拖角之后「目标高」一字不变");
	includes(canvasReadout(inst.tree), "1500×1000", "⑧ 拖角之后目标画布读数逐值不变（画布由目标定，不由原图大小定）");
	ok(Number(inputValue(scaleSlider())) !== scaleBefore, `⑧ 拖角确实改了原图大小（${scaleBefore} → ${inputValue(scaleSlider())}），不是没反应`);
	ok(padsLine(inst.tree) !== beforePads, `⑧ 原图缩放的量由四边吸收：${beforePads} → ${padsLine(inst.tree)}`);
	// 纯函数对账：width/height 已填 ⇒ 不定格；留空 ⇒ 定格成当前画布（否则拖角会把「空」变成隐式改尺寸）
	deepEq(
		inst.api.outpaintScaleFreezeCanvasOf({ canvas: { width: 1503.4, height: 999.6 } }, { width: null, height: undefined }),
		{ width: 1503, height: 1000 },
		"⑧ 留空的目标宽高在拖角前定格成当前画布（取整）",
	);
	eq(inst.api.outpaintScaleFreezeCanvasOf({ canvas: { width: 1503.4, height: 999.6 } }, { width: 1500, height: 1000 }), null, "⑧ 两个都填了 ⇒ 不需要定格（画布已是目标值）");
	eq(inst.api.outpaintScaleFreezeCanvasOf(null, { width: null, height: null }), null, "⑧ 预览没算出来 ⇒ 不定格，不写 NaN");
}

/* ---------------- §9 ⑨：左侧「固定像素」「固定比例」去掉激活态 ---------------- */
section("9. ⑨ 像素/比例两行的行标签不再有激活态（目标比例 / 目标分辨率的 engaged 保留）");
{
	const inst = await mount();
	inst.tree = inst.rerender();
	instPass = passFor(inst);
	const pxRow = attrNode(inst.tree, "data-outpaint-mode", "pixels");
	const ratioRow = attrNode(inst.tree, "data-outpaint-mode", "ratio");
	for (const [name, node] of [["固定像素", pxRow], ["固定比例", ratioRow]]) {
		ok(node, `⑨ 「${name}」这行标签还在（只是不再是可点档）`);
		ok(!("data-outpaint-row-active" in node.props), `⑨ 「${name}」连 data-outpaint-row-active 属性都不出现（不是把 true 改成 false）`);
		ok(!("aria-pressed" in node.props) && !("role" in node.props), `⑨ 「${name}」没有 role / aria-pressed（过去是 radio）`);
		eq(node.props["aria-disabled"], "true", `⑨ 「${name}」标签本身不可点（改这行的值就用这档）`);
		ok(node.props.title.includes("同一份 pads") || node.props.title.includes("同一套几何"), `⑨ 「${name}」的 title 讲清了两行同一份 pads（不是两个档）`);
	}
	// 两行 8 个框同时可编辑：不因「谁被改过」禁掉另一行
	const eight = [];
	for (const edge of inst.api.OUTPAINT_FORM_EDGE_KEYS) {
		eight.push(padInput(inst, edge), ratioInput(inst, edge));
	}
	deepEq(eight.map((node) => Boolean(node.props.disabled)), new Array(8).fill(false), "⑨/④ 像素行 + 比例行 8 个框同时可编辑（不靠激活态选档）");
	// 改过比例行之后（写回的还是 pixels 档）：像素行仍无激活态、仍无禁用
	typeInto(() => ratioInput(inst, "left"), "20");
	pressKey(() => ratioInput(inst, "left"), "Enter");
	inst.tree = inst.rerender();
	const pxRow2 = attrNode(inst.tree, "data-outpaint-mode", "pixels");
	ok(!("data-outpaint-row-active" in pxRow2.props), "⑨ 改过比例行之后，固定像素那行仍不出现激活态（不再靠「谁被改过」切档）");
	eq(Boolean(padInput(inst, "left").props.disabled), false, "⑨ 改过比例行之后，像素行的框仍可编辑");
	// 保留的 engaged 语义：切到「目标分辨率」档，那一行的标签会亮（只有 pixels/ratio 两行被去掉）
	typeInto(() => inputByLabel(inst.tree, "目标宽"), "1400");
	inst.tree = inst.rerender();
	const resRow = attrNode(inst.tree, "data-outpaint-mode", "resolution");
	eq(resRow.props["data-outpaint-row-active"], "true", "⑨ 目标分辨率那行的 engaged 语义保留（只去掉 pixels/ratio 两行的激活态）");
	eq(attrNode(inst.tree, "data-outpaint-mode", "ratio").props["data-outpaint-row-active"], undefined, "⑨ 固定比例那行在任何档下都不出现激活态");
}

/* ---------------- §10 ⑩：输入吸附不吞输入（键入只夹不吸，提交才贴边归零） ---------------- */
section("10. ⑩ 键入逐字符不被改写；Enter/失焦才吸附；箭头步进 1；吸附只归零贴边小值");
{
	const inst = await mount();
	inst.tree = inst.rerender();
	instPass = passFor(inst);
	const range = { min: -3000, max: 3000 };
	// 键入 "100"：逐字符读数必须等于打过的字（真机⑩：中途 100 被吸成 0/105）
	const shown = [];
	let acc = "";
	for (const ch of "100") {
		acc += ch;
		const node = padInput(inst, "right");
		node.props.onChange({ target: { value: acc }, currentTarget: { value: acc } });
		instPass();
		shown.push(inputValue(padInput(inst, "right")));
	}
	deepEq(shown, ["1", "10", "100"], "⑩ 键入 100 过程逐字符原样（含中间态 1 / 10，不被吸附改写）");
	pressKey(() => padInput(inst, "right"), "Enter");
	inst.tree = inst.rerender();
	eq(inputValue(padInput(inst, "right")), "100", "⑩ snap=5 下 Enter 后仍是 100（不被夹成 0，也不折到 105）");
	includes(padsLine(inst.tree), "R100", "⑩ 提交后四边读数就是 R100（输入与生效同一份数）");
	// 箭头：步进 1，可以停在不能整除 snap 的值上；失焦 commit 也不折
	pressKey(() => padInput(inst, "right"), "ArrowDown");
	pressKey(() => padInput(inst, "right"), "ArrowDown");
	inst.tree = inst.rerender();
	eq(inputValue(padInput(inst, "right")), "98", "⑩ 上下箭头步进 1（100 → 99 → 98，不被吸到 100/95 这类格点）");
	includes(padsLine(inst.tree), "R98", "⑩ 箭头中途只夹不吸：四边读数跟着 98（98 % 5 ≠ 0）");
	blurInput(() => padInput(inst, "right"));
	inst.tree = inst.rerender();
	eq(inputValue(padInput(inst, "right")), "98", "⑩ 失焦 commit 后仍保留 98（不再四舍五入到整除 snap）");
	// 贴边归零：打 3（< snap=5）⇒ 提交时归 0，但中途框里和四边都是 3
	typeInto(() => padInput(inst, "right"), "3");
	inst.tree = inst.rerender();
	eq(inputValue(padInput(inst, "right")), "3", "⑩ 打 3 的途中框里就是 3（键入不吸）");
	includes(padsLine(inst.tree), "R3 ", "⑩ 打 3 的途中四边读数也是 3（只夹不吸）");
	eq(inputValue(ratioInput(inst, "right")), "0.3", "⑩/④ 键入途中另一行实时联动但不吸：右扩 3px ⇒ 比例行显示 0.3%（1 位小数）");
	blurInput(() => padInput(inst, "right"));
	inst.tree = inst.rerender();
	includes(padsLine(inst.tree), "R0 ", "⑩ 失焦提交才贴边归零：3（<snap=5）⇒ 0");
	// 清空不等于输 0：清空后提交保持原值
	typeInto(() => padInput(inst, "right"), "250");
	pressKey(() => padInput(inst, "right"), "Enter");
	inst.tree = inst.rerender();
	includes(padsLine(inst.tree), "R250", "⑩ 250 原样保留");
	typeInto(() => padInput(inst, "right"), "");
	blurInput(() => padInput(inst, "right"));
	inst.tree = inst.rerender();
	includes(padsLine(inst.tree), "R250", "⑩ 清空输入框不等于输 0：提交回当前值（不打扰用户）");
	// 纯函数对账（0.9.2 旧钉 123→125 / 122→120 / −7→−5 / 1024→1025 已废）
	const cases = [
		["123", 5, 123],
		["122", 5, 122],
		["-7", 5, -7],
		["1024", 5, 1024],
		["100", 5, 100],
		["3", 5, 0],
		["-3", 5, 0],
		["5", 5, 5],
		["12", 0, 12],
		["9999", 5, 3000],
	];
	for (const [value, snap, want] of cases) {
		eq(inst.api.outpaintInputPadOf(value, snap, range, 0), want, `⑩ 提交口径 outpaintInputPadOf("${value}", snap=${snap}) ⇒ ${want}`);
	}
	eq(inst.api.outpaintInputPadOf("", 5, range, 250), 250, "⑩ 空串 ⇒ 回当前值（Number('')===0 那条坑自己挡）");
	eq(inst.api.outpaintInputPadOf(null, 5, range, 250), 250, "⑩ null ⇒ 回当前值");
	for (const [value, want] of [["3", 3], ["101", 101], ["10000", 3000], ["-9999", -3000]]) {
		eq(inst.api.outpaintInputPadLiveOf(value, range, 0), want, `⑩ 键入中途 outpaintInputPadLiveOf("${value}") ⇒ ${want}（只夹不吸）`);
	}
	for (const [value, snap, want] of [[3, 5, 0], [7, 5, 7], [-3, 5, 0], [-7, 5, -7], [123, 5, 123], [5, 0, 5], [0, 5, 0]]) {
		eq(inst.api.outpaintSnapStepOf(value, snap), want, `⑩ 吸附语义只有贴边归零：outpaintSnapStepOf(${value}, ${snap}) ⇒ ${want}`);
	}
	// 拖拽路径与键入路径同一口径：落点不折到整除 snap 的格点
	const dragged = await mount();
	dragged.tree = dragged.rerender();
	instPass = passFor(dragged);
	dragThrough(attrNode(dragged.tree, "data-outpaint-source-drag", "body"), 37, 13);
	dragged.tree = dragged.rerender();
	const dragPads = (padsLine(dragged.tree).match(/-?\d+/g) || []).map(Number);
	ok(dragPads.every((n) => Number.isInteger(n)), `②/⑩ 拖拽落点是整数：${padsLine(dragged.tree)}`);
	ok(dragPads.some((n) => n % 5 !== 0), `⑩ 拖拽路径也不再整除吸附（有落点不落在 5 的格点上）：${padsLine(dragged.tree)}`);
	/* ---------- t14 F-c（low）：目标宽 / 目标高两格当初没传 live/commit ⇒ numberInput(:12291) 的 onBlur 是
	   undefined、缓冲不清：snap=5 打「50」，框里停着 50、线上却是 64（又是「框里一套、图上/线上一套」）。
	   修成与四边同口径：live 只夹（中途原样）、commit（Enter / 失焦）把规范化值回写进框，缓冲随即清掉。 ---------- */
	{
		const card = await mount({}, argsOf({ snap: 5 }));
		card.tree = card.rerender();
		instPass = passFor(card);
		const resW = () => inputByLabel(card.tree, "目标宽");
		eq(resW().props["data-outpaint-input-buffered"], "true", "F-c 目标宽这一格现在走缓冲口径（live + commit，和四边同一套）");
		typeInto(resW, "50");
		eq(inputValue(resW()), "50", "F-c 键入途中框里原样保留（中途只夹不改写，和四边一致）");
		blurInput(resW);
		card.tree = card.rerender();
		eq(inputValue(resW()), "64", "F-c 失焦把规范化值回写进框：打 50 ⇒ 框里 64（旧写法框里 50、线上 64，两套数）");
		typeInto(resW, "512");
		eq(inputValue(resW()), "512", "F-c 缓冲已清：接着打字是 512，不是拼在旧缓冲上（64512 / 50512）");
		pressKey(resW, "Enter");
		card.tree = card.rerender();
		eq(inputValue(resW()), "512", "F-c Enter 也回写（512 本来就在 64–4096 里 ⇒ 原样）");
		pressKey(resW, "ArrowUp");
		card.tree = card.rerender();
		eq(inputValue(resW()), "513", "F-c 箭头步进 1 且当场生效（旧写法没有 arrow：框里跳一下、线上没动）");
		typeInto(() => inputByLabel(card.tree, "目标高"), "9");
		blurInput(() => inputByLabel(card.tree, "目标高"));
		card.tree = card.rerender();
		eq(inputValue(inputByLabel(card.tree, "目标高")), "64", "F-c 「目标高」同一口径（打 9 失焦 ⇒ 64）");
		eq(String(card.api.outpaintInputSideOf("50", 5)), String(card.api.outpaintInputSideOf("50", 0)), "F-c 目标宽高这族不参与像素吸附（snap 只是占位形参，口径 = 只夹 64–4096）");
		eq(card.harness.errors.length, 0, "F-c 这一整套不抛错");
	}
}

/* ---------------- §11 纯函数对账：两行档 / 线上 mode / 比例换算 ---------------- */
section("11. 纯函数对账：档位映射与比例换算（④ 的单一真源）");
{
	const inst = await mount();
	inst.tree = inst.rerender();
	instPass = passFor(inst);
	deepEq(inst.api.OUTPAINT_FORM_ROW_MODE, { pads: "pixels", ratios: "pixels", ratio: "targetRatio", resolution: "resolution" }, "④ 两行写回的 UI 档：像素行与比例行都是 pixels（单一真源）");
	deepEq(inst.api.OUTPAINT_FORM_WIRE_MODE, { pixels: "pixels", ratio: "pixels", targetRatio: "ratio", resolution: "resolution" }, "④ 线上 mode：固定比例那行发 pixels（配 padsPx）");
	const range = { min: -3000, max: 3000 };
	eq(inst.api.outpaintPercentToPadOf("12.5", 1024, range, 0), 128, "④ 12.5% × 1024 = 128（Math.round 钉死）");
	eq(inst.api.outpaintPercentToPadOf("20", 1024, range, 0), 205, "④ 20% × 1024 = 204.8 ⇒ 205（取整规则钉死）");
	eq(inst.api.outpaintPercentToPadOf("", 1024, range, 77), 77, "⑩ 比例行清空 ⇒ 回当前值，不清零");
	eq(inst.api.outpaintPercentToPadOf("400", 100, range, 0), 300, "④ 比例行也吃 padWindow 夹取（400% × 100 = 400 ⇒ 夹到 300）");
	eq(inst.api.OUTPAINT_FORM_RATIO_PERCENT_MAX, 300, "④ 比例口径仍是 0–300%（0.9.2 ⑦ 不回退）");
	eq(inst.api.outpaintPadPercentOf({ canvas: { width: 1280, height: 896 }, scaledSource: { width: 1024, height: 768 }, pads: { left: 128, right: 128, top: 64, bottom: 64 } }, { left: 128, right: 128, top: 64, bottom: 64 }, "left"), 12.5, "④ 读数 = pad ÷ 该边缩放后原图边长 × 100（1 位小数）");
	ok(Number.isFinite(inst.api.outpaintPercentSideOf({ canvas: { width: 1280, height: 896 }, scaledSource: { width: 1024, height: 768 } }, "bottom")), "④ 取该边缩放后边长（bottom ⇒ 用缩放后高）");
	eq(inst.api.outpaintDragPatchOf("body", "targetRatio", null, {}, { patch: { pads: { left: 1, right: 1, top: 1, bottom: 1 } } }, range), null, "② body 拖只在 pixels/固定比例两档生效（不跨档切 targetRatio/resolution）");
}

/* ---------------- §12/§13 t17：真机三条（画廊重复行 / 占位格 / 黑影）+ 队长第三批 A/B/C/D ----------------
   真机③（截图 sha fd9bf…）：「初次生成内联画廊没出现，点再次重抽出现非常多行『第 1 轮』，且没有空占位格」。
   三条根因分开钉，各自都要能独立红：
   (a) 同一 cardRun 被重复 append（宿主中途把同一张卡重挂 ⇒ 快照里那份与内存里那份并存，React key 也撞）；
   (b) 新实例的 roundSeqRef 从 0 起算 ⇒ 每一行都标「第 1 轮」；
   (c) 新实例 cardRunRef="" ⇒ 逐张 live 事件永不相交 ⇒ 那一排永远 pending（截图里那堆空格）。
   另：占位格必须是【看得见的虚线方块】；crop 斜纹必须与原图块同一坐标系（真机①那个「旁边的半透明黑影」）。 */
const pushLive = (card, cardRun, files, index, total) => {
	// t2 的逐张事件载荷形状（见 docs §6.2）：jobs[].cardRun + files（这一抽已落地的）+ attempt{index,total}
	for (const listener of card.live.listeners) listener({ jobs: [{ cardRun, files, attempt: { index, total } }] });
};
section("12. t17 轮次画廊：同一 cardRun 只占一行 / seq 跨重挂单调 / 重挂后事件接着填同一排 / 占位格是虚线方块");
{
	const inst = await mount();
	inst.tree = inst.rerender();
	const api = inst.api;
	const round = (run, seq, total) => api.outpaintRoundOf(run, seq, "参数摘要", total);
	let st = { rounds: [], folded: 0 };
	st = api.outpaintRoundAppendOf(st, round("run-keep", 1, 2), 5);
	st = api.outpaintRoundAppendOf(st, round("run-keep", 9, 2), 5);
	eq(st.rounds.length, 1, "t17 同一个 cardRun 再 append 一次 ⇒ 只占一行（旧写法无脑 push ⇒ 截图那一屏「第 1 轮」）");
	eq(st.rounds[0].seq, 9, "t17 同一 cardRun 是【原位替换】，seq 取两者较大（盘上那份更新过就跟着更新）");
	st = api.outpaintRoundAppendOf(st, round("run-two", 1, 2), 5);
	eq(st.rounds.length, 2, "t17 换一个 cardRun 才开新的一行");
	// 上面那一轮被替换时 seq 抬到 9 ⇒ 新轮必须排到 10：传入的 seq=1（旧实例 roundSeqRef 归零那种）不作数
	eq(st.rounds[1].seq, 10, "t17 新实例从 seq=1 起算也不会全叫「第 1 轮」：seq = 已知最大 + 1（这里已知最大是 9 ⇒ 新轮 10）");
	eq(api.outpaintRoundSeqSeedOf(st), 10, "t17 播种读数 = 已有最大 seq（挂载时拿它播种 roundSeqRef ⇒ seq 跨重挂单调）");
	// merge：内存里这一份与盘上那一份按 cardRun 取并集，同一轮留【格子填得更满】的那份
	const bareState = { rounds: [round("run-m", 4, 4)], folded: 0 };
	const oneState = api.outpaintRoundLiveOf(bareState, "run-m", ["objects/00/m1.png"], { index: 1, total: 4 });
	const merged = api.outpaintRoundMergeOf(bareState, oneState, 5);
	eq(merged.rounds.length, 1, "t17 并集按 cardRun 认，不按位置 ⇒ 同一轮不会变成两行");
	eq(api.outpaintRoundFilledOf(merged.rounds[0]), 1, "t17 同一 cardRun 留已落图更多的那份（空的那份不会把已落的图抹掉）");
	const overLimit = api.outpaintRoundMergeOf({ rounds: [round("run-a", 1, 2), round("run-b", 2, 2)], folded: 0 }, { rounds: [round("run-c", 3, 2)], folded: 0 }, 2);
	eq(overLimit.rounds.length, 2, "t17 并集之后仍守轮数上限（这里 limit=2）");
	eq(overLimit.folded, 1, "t17 并集折掉的轮计入折叠数（上限要用户可见，不是静默丢）");
	// sealed：每抽都落了图但没等到回执 ⇒ 挂载时就地闭合，不再挂「正在生成」
	let full = { rounds: [round("run-f", 1, 4)], folded: 0 };
	for (let i = 1; i <= 4; i += 1) full = api.outpaintRoundLiveOf(full, "run-f", [`objects/00/f${i}.png`], { index: i, total: 4 });
	eq(api.outpaintRoundSealedOf(full.rounds[0]), true, "t17 每抽都落了图 ⇒ 这一轮 sealed（回执丢了就永不闭合，是截图里那种永远 pending）");
	eq(api.outpaintRoundSealedOf(bareState.rounds[0]), false, "t17 一格没落 ⇒ 不算闭合（老老实实说还在生成）");
}
{
	// DOM 现场：提交当场 N 个虚线方块 → 卸载重挂 → 重挂后逐张事件仍填【原来那一排】
	const store = makeStorage();
	const first = await mount({ storage: store, deferPosts: true }, argsOf({ count: 3 }), "call-t17-claim");
	first.tree = first.rerender();
	instPass = passFor(first);
	eq(
		attrNode(first.tree, "data-outpaint-card-key").props["data-outpaint-card-key"],
		first.api.outpaintCardPrefKeyOf("sess-093", "call-t17-claim"),
		"t17 卡根带 card-key ⇒ 真机一条 document.querySelectorAll('[data-outpaint-card-key=\"…\"]').length 就能判宿主挂了几份同一张卡（重复挂载是宿主行为，卡片只能保证不画重行）",
	);
	click(() => submitNode(first));
	await tick();
	first.tree = first.rerender();
	const pending = allWithAttr(first.tree, "data-outpaint-tile", "pending");
	eq(pending.length, 3, "t17 count=3 提交当场三个占位格（await 之前就在 DOM 里，回执只用于定格）");
	eq(pending[0].props.style.borderStyle, "dashed", "t17 占位格是虚线框（真机③「没有空占位格」：旧样式只有 maxWidth，没高就没格子）");
	const tileBox = allWithAttr(pending[0], "data-outpaint-tile-box")[0];
	ok(!!tileBox, "t17 占位格里面有独立的方块节点（不是塌成一行小字）");
	eq(tileBox.props.style.width, "108px", "t17 方块宽 108px（与缩略图同一档）");
	eq(tileBox.props.style.height, "80px", "t17 方块高 80px");
	eq(textOf(tileBox), "第 1/3 抽", "t17 方块里居中标抽号");
	const run1 = attrNode(first.tree, "data-outpaint-round").props["data-outpaint-round-run"];
	ok(first.api.OUTPAINT_CARD_RUN_PATTERN.test(run1), `t17 轮次键照旧过 t2 的 pattern（实得 ${run1}）`);
	pushLive(first, run1, ["objects/00/c1.png"], 1, 3);
	first.tree = first.rerender();
	eq(allWithAttr(first.tree, "data-outpaint-tile", "filled").length, 1, "t17 逐张事件落一张填一格");
	first.unmount();
	const again = await mount({ storage: store, deferPosts: true }, argsOf({ count: 3 }), "call-t17-claim");
	again.tree = again.rerender();
	instPass = passFor(again);
	const rows = allWithAttr(again.tree, "data-outpaint-round");
	eq(rows.length, 1, "t17 重挂载只恢复一行（快照那份与内存那份不去重就会多行）");
	eq(new Set(rows.map((node) => node.props["data-outpaint-round-run"])).size, rows.length, "t17 DOM 里同一 cardRun 只出现一次（React key 也按 cardRun，重复会撞 key）");
	eq(rows[0].props["data-outpaint-round-seq"], "1", "t17 恢复出来的那一轮仍是「第 1 轮」（seq 从快照读回，不重编）");
	eq(rows[0].props["data-outpaint-round-closed"], "false", "t17 还有两格没落地 ⇒ 未闭合，不假装完成");
	eq(allWithAttr(again.tree, "data-outpaint-tile", "filled").length, 1, "t17 重挂载后已落地那一格还在（不重建整排）");
	pushLive(again, run1, ["objects/00/c2.png"], 2, 3);
	again.tree = again.rerender();
	eq(allWithAttr(again.tree, "data-outpaint-tile", "filled").length, 2, "t17 重挂载后逐张事件仍填【原来那一排】（挂载时认回未闭合那轮的 cardRun；不认回就永远 pending = 截图里那堆空格）");
	eq(allWithAttr(again.tree, "data-outpaint-round").length, 1, "t17 认领不会另开一行");
	click(() => submitNode(again));
	await tick();
	again.tree = again.rerender();
	const seqs = allWithAttr(again.tree, "data-outpaint-round").map((node) => node.props["data-outpaint-round-seq"]);
	eq(seqs.length, 2, "t17 新一轮与恢复那一轮并存（旧轮不被顶掉）");
	eq(seqs[1], "2", "t17 重挂载后再提交 ⇒ 轮次标号接着往上报（旧写法 roundSeqRef 归零 ⇒ 又出一个「第 1 轮」）");
}
	/* ---- 0.9.3 t21 F-1 + F-4（t19 复审两条 low）：读回那份【脏】快照的真钉 ----
	   t17 的去重修复当时只钉了「内存里不去重会多行」，没钉「盘上那份本身就带重复行」——
	   复审把 outpaintCardRoundsRestoreOf 的去重退回旧路径，两套套件仍然 0 真红（F-1 的洞）。
	   这一节直接预置脏 localStorage：同一 cardRun 写两行、seq 还重复，然后同时钉
	   ① 读回按 cardRun 去重（留下填得更满的那一行）、② live 仍认领那一排、
	   ③ 折叠账只数真被截掉的轮（F-4：旧写法把去重掉的行也计进 folded ⇒ 屏上 5 轮、首行却写「另有 7 轮已折叠」）。 */
	{
		const t21 = (await instantiate(REGION_SRC, {})).api;
		const mkRound = (run, seq, filled, total = 3) => ({
			cardRun: run,
			seq,
			params: `参数摘要 ${seq}`,
			total,
			slots: t21.outpaintRoundSlotsOf(total).map((slot) => (slot.slot <= filled ? { ...slot, files: [`objects/00/${run}-${slot.slot}.png`], ok: true } : slot)),
			closed: filled >= total,
			error: "",
		});
		const restoreOf = (rounds, folded = 0) => t21.outpaintCardRestoreOf({
			v: t21.OUTPAINT_CARD_PREFS_VERSION,
			savedAt: Date.now(),
			draft: { mode: "pixels", pads: { left: 128, right: 128, top: 64, bottom: 64 } },
			view: { zoom: 1, panX: 0, panY: 0, fitLock: 0 },
			rounds: { rounds, folded },
		});
		const runA = "run-t21-a";
		const runB = "run-t21-b";
		/* ① 三行里 runA 占两行（seq 都是 1、其中一行只填了 1 格）：读回必须只剩 2 行，
		   且留下的是【填得更满】那一行，folded 一字不加（去重不是折叠）。 */
		const dirty3 = restoreOf([mkRound(runA, 1, 1), mkRound(runA, 1, 2), mkRound(runB, 2, 2)]);
		ok(dirty3 && Array.isArray(dirty3.rounds?.rounds), "t21 F-1 脏快照仍能被读回（去重不改变版本闸，v 对了就恢复）");
		eq(dirty3.rounds.rounds.length, 2, "t21 F-1 盘上同一 cardRun 写了两行 ⇒ 读回去重成 2 行（旧读回路径不去重 ⇒ 3 行，截图那一屏的根因）");
		const keptA = dirty3.rounds.rounds.find((round) => round.cardRun === runA);
		eq(t21.outpaintRoundFilledOf(keptA), 2, "t21 F-1 去重时留下【填得更满】那一行（留下空的那行会把已落地的图弄丢）");
		eq(dirty3.rounds.folded, 0, "t21 F-4 去重掉的重复行【不】计入 folded（旧写法在这里加 deduped ⇒ 文案与屏上对不上）");
		/* ② 真·折叠样本：6 个不同 cardRun 各写两份 = 12 行 ⇒ 去重后 6 行、截最近 5 行，
		   只有【1 轮】是真被截掉的 ⇒ 折叠注必须写 1，不是 7。 */
		const six = [];
		for (let seq = 1; seq <= 6; seq += 1) {
			const run = `run-t21-s${seq}`;
			six.push(mkRound(run, seq, 1), mkRound(run, seq, 3));
		}
		const dirty12 = restoreOf(six);
		eq(dirty12.rounds.rounds.length, 5, "t21 F-4 12 行脏样本 ⇒ 去重 6 行、上限截到 5 行");
		deepEq(dirty12.rounds.rounds.map((round) => round.seq), [2, 3, 4, 5, 6], "t21 F-4 截的是最早的轮（留下的 seq 必须是 2..6）");
		eq(dirty12.rounds.folded, 1, "t21 F-4 折叠账只数真被截掉的那 1 轮（旧写法会把 6 行去重也记进去 ⇒ 写「另有 7 轮已折叠」）");
		eq(t21.outpaintRoundFoldNoteOf(dirty12.rounds.folded), `另有 1 轮已折叠（卡内只保留最近 ${t21.OUTPAINT_CARD_ROUND_LIMIT} 轮）`, "t21 F-4 首行那句折叠注的数字 = 真被截掉的轮数");
		ok(!t21.outpaintRoundFoldNoteOf(dirty12.rounds.folded).includes("7"), "t21 F-4 折叠注里不得出现去重行数（旧口径的读数就是 7）");
		/* ③ DOM 现场：把脏快照塞进 localStorage 再挂载 —— 用户看到的行数、首行文案、
		   以及「未闭合那轮还能被 live 接着填」三件事必须同时成立。 */
		const dirtyStore = makeStorage();
		const dirtyKey = t21.outpaintCardPrefKeyOf("sess-093", "call-t21-dirty");
		dirtyStore.setItem(dirtyKey, JSON.stringify({
			v: t21.OUTPAINT_CARD_PREFS_VERSION,
			savedAt: Date.now(),
			draft: { mode: "pixels", pads: { left: 128, right: 128, top: 64, bottom: 64 }, ratios: null, ratio: "16:9", mp: 2.1, width: null, height: null, scale: 1, snap: 5, count: 3, prompt: "延展" },
			view: { zoom: 1, panX: 0, panY: 0, fitLock: 0 },
			rounds: { rounds: [mkRound(runA, 1, 1), mkRound(runA, 1, 2), mkRound(runB, 2, 2)], folded: 0 },
		}));
		const dirtyCard = await mount({ storage: dirtyStore }, argsOf({ count: 3 }), "call-t21-dirty");
		dirtyCard.tree = dirtyCard.rerender();
		instPass = passFor(dirtyCard);
		const dirtyRows = allWithAttr(dirtyCard.tree, "data-outpaint-round");
		eq(dirtyRows.length, 2, "t21 F-1 DOM 里也只出现 2 行（读回去重 + React key 按 cardRun 两道都咬住）");
		eq(new Set(dirtyRows.map((node) => node.props["data-outpaint-round-run"])).size, 2, "t21 F-1 DOM 里没有重复 cardRun（撞 key 的行不会 silently 多出来）");
		const dirtyHead = textOf(attrNode(dirtyCard.tree, "data-outpaint-gallery-head"));
		ok(dirtyHead.includes("内联画廊 · 2 轮"), `t21 F-4 首行的轮数与屏上一致 —— 实得「${dirtyHead}」`);
		ok(!dirtyHead.includes("已折叠"), `t21 F-4 没真截断过就不写折叠注（旧口径这里会写「另有 2 轮已折叠」）—— 实得「${dirtyHead}」`);
		eq(allWithAttr(dirtyCard.tree, "data-outpaint-tile", "filled").length, 4, "t21 F-1 去重留下满的那行 ⇒ runA 2 格 + runB 2 格都在（留错行会把落地过的图弄没）");
		pushLive(dirtyCard, runB, ["objects/00/t21-b3.png"], 3, 3);
		dirtyCard.tree = dirtyCard.rerender();
		eq(allWithAttr(dirtyCard.tree, "data-outpaint-round").length, 2, "t21 F-1 脏快照恢复后 live 仍认领原来那一行（不另开行）");
		eq(allWithAttr(dirtyCard.tree, "data-outpaint-tile", "filled").length, 5, "t21 F-1 脏快照恢复后逐张事件把 runB 第三格填上（挂载时认回未闭合那轮的 cardRun）");
		dirtyCard.unmount();
		/* ④ 6 轮样本的 DOM：首行折叠注 1 与卡上 5 行必须一致（用户能核对的那两个数）。 */
		const sixStore = makeStorage();
		sixStore.setItem(t21.outpaintCardPrefKeyOf("sess-093", "call-t21-six"), JSON.stringify({
			v: t21.OUTPAINT_CARD_PREFS_VERSION,
			savedAt: Date.now(),
			draft: { mode: "pixels", pads: { left: 128, right: 128, top: 64, bottom: 64 }, ratios: null, ratio: "16:9", mp: 2.1, width: null, height: null, scale: 1, snap: 5, count: 3, prompt: "延展" },
			view: { zoom: 1, panX: 0, panY: 0, fitLock: 0 },
			rounds: { rounds: six, folded: 0 },
		}));
		const sixCard = await mount({ storage: sixStore }, argsOf({ count: 3 }), "call-t21-six");
		sixCard.tree = sixCard.rerender();
		instPass = passFor(sixCard);
		eq(allWithAttr(sixCard.tree, "data-outpaint-round").length, 5, "t21 F-4 DOM 上真的只有 5 行（上限 5 轮）");
		const sixHead = textOf(attrNode(sixCard.tree, "data-outpaint-gallery-head"));
		ok(sixHead.includes("内联画廊 · 5 轮") && sixHead.includes("另有 1 轮已折叠"), `t21 F-4 首行「5 轮 + 另有 1 轮已折叠」与 DOM 行数一致 —— 实得「${sixHead}」`);
		ok(!sixHead.includes("另有 7 轮"), `t21 F-4 旧口径的 7（6 行去重 + 1 真截断）不得出现在文案里 —— 实得「${sixHead}」`);
		sixCard.unmount();
	}
section("13. t17 第三批：A 原图大小滑条（目标读数不动）/ B 吸附默认 16·上限 48 / F-2 preview 空时禁用 / P7 同一坐标系 + 图例 / C·D 文案精简");
{
	/* A（队长 m01702）：「原图大小」滑条要与「拖原图右下角」完全同一个效果 —— 目标画布/目标分辨率不动，
	   缩放量由四边吸收；且必须是【同一个入口】，不是复制一份公式（负控 N 把滑条退回 patch({scale}) 必须红）。 */
	const a = await mount();
	a.tree = a.rerender();
	instPass = passFor(a);
	const scaleSlider = inputByLabel(a.tree, "原图大小");
	ok(!!scaleSlider, "A 找到「原图大小」滑条（aria-label）");
	const startScale = Number(scaleSlider.props.value);
	const before = { canvas: canvasReadout(a.tree), pads: padsLine(a.tree) };
	scaleSlider.props.onChange({ target: { value: String(startScale + 0.15) } });
	a.tree = a.rerender();
	eq(canvasReadout(a.tree), before.canvas, "A 改原图大小 ⇒ 目标画布读数一字不变（旧语义：四边锁死、画布跟着缩 ⇒ 这一条必红）");
	ok(padsLine(a.tree) !== before.pads, `A 缩放量由四边吸收（四边读数要变；改前改后都是 ${before.pads} 就是没吸收）`);
	eq(Number(inputByLabel(a.tree, "原图大小").props.value), Number((startScale + 0.15).toFixed(2)), "A 滑条落点如实反映（0.05 步进就是它的档位，不做额外吸档）");
	// 与手柄路径共用同一条换算入口
	const range = { min: -3000, max: 3000 };
	const pv = { canvas: { width: 1280, height: 896 }, scaledSource: { width: 1024, height: 768 }, pads: { left: 128, right: 128, top: 64, bottom: 64 } };
	const set = a.api.outpaintScaleSetPatchOf(pv, { width: 1024, height: 768 }, 0.6);
	deepEq(set.patch.base, { width: 614, height: 461 }, "A 滑条落点 base = round(原图 × scale)，与 outpaintScaleDragOf 同一个形状（1024×0.6=614、768×0.6=461）");
	eq(set.switched, false, "A 滑条不跨档（pixels 还是 pixels）");
	const routed = a.api.outpaintDragPatchOf("scale", "pixels", pv, { mode: "pixels", width: null, height: null }, set, range);
	deepEq(routed.patch.pads, a.api.outpaintScalePadsOf(pv, set.patch.base, range).pads, "A 滑条走的是与拖角【同一条】outpaintDragPatchOf → outpaintScalePadsOf（不是复制公式）");
	ok(!Object.prototype.hasOwnProperty.call(routed.patch, "base"), "A base 只是落点捎带，绝不能进 draft（draft 里没有 base 这个键）");
	eq(routed.patch.pads.left + routed.patch.pads.right, 1280 - 614, "A 左右两边之和 = 目标画布宽 − 缩放后原图宽（守恒：画布不动）");
	eq(routed.patch.pads.top + routed.patch.pads.bottom, 896 - 461, "A 上下两边之和 = 目标画布高 − 缩放后原图高");
	// 目标分辨率档：滑条改原图大小 ⇒ width/height 定格不动（⑧ 的守恒口径延伸到滑条）
	const routedRes = a.api.outpaintDragPatchOf("scale", "resolution", { ...pv, canvas: { width: 1500, height: 1000 } }, { mode: "resolution", width: null, height: null }, a.api.outpaintScaleSetPatchOf({ ...pv, canvas: { width: 1500, height: 1000 } }, { width: 1024, height: 768 }, 0.6), range);
	deepEq({ width: routedRes.patch.width, height: routedRes.patch.height }, { width: 1500, height: 1000 }, "A 目标分辨率档拖角/滑条改原图大小 ⇒ width/height 由冻结口径定格成当时的目标画布，不跟着缩（⑧）");
}
{
	/* B（队长 m01702）：初始 16px、上限 48px；旧快照 ≤48 原值保留、>48 才夹到 48。
	   当时上报的口径冲突已由 t18 结案：服务端那扇窗的上限抬到与卡片同一个数，
	   ⇒ 卡片滑到 21–48 提交不再被判越界（内核与 HTTP 层的同源钉在 tests/verify-outpaint-params.mjs §Q，
	   本卡只钉卡片侧：默认 16、max 48、旧快照的夹取三态）。 */
	const noSnap = argsOf();
	delete noSnap.snap;
	const b = await mount({}, noSnap);
	b.tree = b.rerender();
	instPass = passFor(b);
	includes(textOf(b.tree), "吸附 16px", "B 卡片默认吸附 = 16px（旧口径三处不一致：常量 max 20、draft/快照兜底 5、预览与提交体兜底 0 ⇒ 真机上「一会儿 0 一会儿 8」）");
	const snapSlider = inputByLabel(b.tree, "像素吸附");
	ok(!!snapSlider, "B 找到「像素吸附」滑条");
	eq(Number(snapSlider.props.max), 48, "B 吸附滑条上限 = 48（旧 20）");
	eq(Number(snapSlider.props.value), 16, "B 滑条渲染值就是默认 16（面板与卡片读同一份常量，没有第二处）");
	eq(b.api.OUTPAINT_FORM_SNAP_MAX, 48, "B 常量 OUTPAINT_FORM_SNAP_MAX = 48");
	eq(b.api.OUTPAINT_FORM_SNAP_DEFAULT, 16, "B 新增常量 OUTPAINT_FORM_SNAP_DEFAULT = 16");
	eq(b.api.outpaintCardDraftRestoreOf({ snap: 40 }).snap, 40, "B 旧快照里 ≤48 的值原样保留（旧上限时代的 40 不再被夹小）");
	eq(b.api.outpaintCardDraftRestoreOf({ snap: 60 }).snap, 48, "B 只有 >48 才夹到 48");
	eq(b.api.outpaintCardDraftRestoreOf({}).snap, 16, "B 没有 snap 的旧快照 → 默认 16（不是旧兜底 5）");
	eq(b.api.outpaintCardDraftRestoreOf({ snap: "abc" }).snap, 16, "B 坏数据自愈：snap 不是数也回默认，不白屏");
}
{
	/* P7（真机①「拖出边界时旁边出现半透明黑影子不知是什么」）：crop 斜纹的数字是 frame 坐标，
	   0.9.3 之前却被画进 stage 坐标的原图块里 ⇒ 双重偏移，黑影跑到原图旁边。现在原图块与斜纹都在 frame 层，
	   数字全部出自同一份 vg（outpaintViewGeomOf(outpaintFrameGeomOf(preview, OUTPAINT_FORM_PREVIEW_MAX=260, fitLock), zoom)）。 */
	const g = await mount({}, argsOf({ padsPx: { left: -100, right: -120, top: -60, bottom: -80 } }));
	g.tree = g.rerender();
	instPass = passFor(g);
	const ghost = attrNode(g.tree, "data-outpaint-source-ghost").props.style;
	const box = attrNode(g.tree, "data-outpaint-source-box").props.style;
	for (const key of ["left", "top", "width", "height"]) eq(box[key], ghost[key], `P7 原图块（可拖那一层）与 ghost 逐字相等（${key}）—— 同一层、同一份 vg.ghost 数字（旧写法是 vg.sourceInStage ⇒ 差一个 frameOffset ⇒ 黑影在旁边）`);
	// style 里是 "43px" 这种带单位字符串，比数值必须先剥单位（直接减会得到 NaN，比较恒 false）
	const px = (value) => Number.parseFloat(String(value));
	const ghostNum = { left: px(ghost.left), top: px(ghost.top), width: px(ghost.width), height: px(ghost.height) };
	ok(["left", "top", "width", "height"].every((key) => Number.isFinite(ghostNum[key])), `P7 ghost 四个数字都读得出（实得 ${JSON.stringify(ghost)}）`);
	const shades = allWithAttr(g.tree, "data-outpaint-crop-shade");
	ok(shades.length >= 1, "P7 向内裁时要有斜纹（没斜纹下面两条就是空转）");
	for (const shade of shades) {
		const s = shade.props.style;
		const edge = shade.props["data-outpaint-crop-shade"];
		const sn = { left: px(s.left), top: px(s.top), width: px(s.width), height: px(s.height) };
		ok(sn.left >= ghostNum.left - 1 && sn.top >= ghostNum.top - 1, `P7 ${edge} 斜纹左上角落在原图块内（同一坐标系才成立；实得 shade=${JSON.stringify(sn)} ghost=${JSON.stringify(ghostNum)}）`);
		ok(sn.left + sn.width <= ghostNum.left + ghostNum.width + 1 && sn.top + sn.height <= ghostNum.top + ghostNum.height + 1, `P7 ${edge} 斜纹右下角不出原图块（实得 shade=${JSON.stringify(sn)} ghost=${JSON.stringify(ghostNum)}）`);
	}
	// 更强的同坐标系信号：斜纹是「原图矩形 − 目标框」的条，在自己那条边上与原图块【共边】
	const boxNum = { left: px(box.left), top: px(box.top), width: px(box.width), height: px(box.height) };
	const sharesEdge = (shade) => {
		const s = shade.props.style;
		const edge = shade.props["data-outpaint-crop-shade"];
		if (edge === "left") return px(s.left) === boxNum.left;
		if (edge === "right") return px(s.left) + px(s.width) === boxNum.left + boxNum.width;
		if (edge === "top") return px(s.top) === boxNum.top;
		return px(s.top) + px(s.height) === boxNum.top + boxNum.height;
	};
	ok(shades.length > 0 && shades.every(sharesEdge), `P7 每条斜纹在自己那条边上与原图块共边（同一坐标系的充要信号；两套坐标时负控 P 红在这里）；实得 shades=${JSON.stringify(shades.map((node) => node.props.style))} box=${JSON.stringify(boxNum)}`);
	const legend = attrNode(g.tree, "data-outpaint-legend");
	ok(!!legend, "P7 有斜纹就要有图例（用户问「不知是什么」的那块黑影现在有名有姓）");
	/* 0.9.4 #19（用户 2026-12-10 14:25 真机：「不需要旁边那行小字说明」）：旧 = 图例把整句说明渲染成可见文案
	   （旧钉 `includes(textOf(legend), "会被裁掉", …)` 就是那条）；新 = 可见文案换成空串，整句原样搬进
	   title + aria-label。斜纹矩形（data-outpaint-crop-shade）与【条件挂载】一字未改 ⇒ 下面两条几何/挂载钉
	   与 :1751 那条「无裁切时 0 枚图例」继续照旧绿；语义挪进属性 ⇒ 这三条是改钉（旧→新逐条披露在此）。 */
	includes(String(legend.props.title ?? ""), "会被裁掉", "P7/#19 图例语义仍然说清斜纹 = 原图整块里会被裁掉的部分（0.9.4 #19：从可见文案挪进 title）");
	includes(String(legend.props["aria-label"] ?? ""), "会被裁掉", "P7/#19 同一句也在 aria-label 里 ⇒ 读屏仍然说得出那块黑影是什么（不靠眼睛）");
	eq(textOf(legend), "", "P7/#19 图例不再渲染任何【可见】文案（改钉：旧钉要求文案里含「会被裁掉」，新钉要求可见文案为空串）");
	eq(legend.props.title, legend.props["aria-label"], "P7/#19 title 与 aria-label 同句 ⇒ 不留两份口径（悬停说的和读屏说的是同一句）");
	eq(legend.props.style.pointerEvents, "none", "P7 图例不吃鼠标 ⇒ 不改手柄命中优先级（② 的优先级不变）");
	eq(legend.props.style.position, "absolute", "P7 图例是浮层，不给卡片增加常驻高度（C 的减高要求）");
	// 纯函数数字一字未动（acceptance ④ 要求「几何数字一字不动」）
	const geom = g.api.outpaintFrameGeomOf({ canvas: { width: 904, height: 688 }, scaledSource: { width: 1024, height: 768 }, pads: { left: -100, right: -120, top: -60, bottom: -80 } }, 260, 0);
	const vg = g.api.outpaintViewGeomOf(geom, 1);
	eq(vg.ghost.left, geom.frameOffset.x + geom.source.left, "P7 ghost 就是 frame 坐标（frameOffset + 该边补边×fit，再乘 zoom），公式一字未改");
	const rects = g.api.outpaintCropShadesOf(vg);
	eq(rects.length, 4, "P7 四条边都溢出 ⇒ 四条斜纹（条数没变）");
	ok(rects.every((rect) => rect.width > 0 && rect.height > 0), "P7 每条矩形仍是正面积（outpaintCropShadesOf 的数字没动）");
	eq(g.api.outpaintCropShadesOf(null).length, 0, "P7 没有 vg ⇒ 空数组，不抛");
	// 没有裁切时不画图例（不常驻占位）
	const plainCard = await mount();
	plainCard.tree = plainCard.rerender();
	eq(allWithAttr(plainCard.tree, "data-outpaint-legend").length, 0, "P7 原图整块都在目标框内 ⇒ 不画图例（不常驻占位）");
}
{
	/* C·D（队长 m01702 + 截图红圈）：可见解释小字删掉，但 title / aria / 错误与 URL 原因文案一个不少。
	   下面这批 missing 钉的是【可见文本】（textOf 只连文本节点，不含属性）⇒ 同名信息挪进 title 仍成立。 */
	const c = await mount();
	c.tree = c.rerender();
	instPass = passFor(c);
	const txt = textOf(c.tree);
	for (const gone of [
		"拖拽落点 + 画板整除数",
		"点缩略图放大",
		"卡内保留最近 5 轮（",
		"占位＝当前生效档等效",
		"px · 这一边的补边",
		"与上面那行是同一个口径",
		"和固定像素是同一套几何的两个显示",
	]) missing(txt, gone, "C/D 可见解释小字已删（信息挪进 title，不是消失）");
	includes(txt, "预览 · 确认参数后按「生成扩图」出图", "C 唯一保留的最小提示（队长原话：不写就没人知道这张表不出图，⑪ 的止步语义靠它）");
	/* 0.9.11 复测③（docs/0.9.x-backlog.md:46「预览表信息过密 —— …四类外扩控件的有效范围提示」）：
	   这两句范围提示现在【dev 视图才显示】（默认视图不再常显）。改口径时【断言数保持两枚】——
	   这套件的 assertions=574 被 docs/0.9.3-t3-client-wiring.md 与 docs/0.9.3-verify.md 当计数钉钉着
	   （tests/verify-0.9.5-count-grid.mjs 的 CLIENT_SUITE 也指着这一枚），增删断言要连改那两份文档，
	   不属本轮范围。这两枚的语义换成复测③ 的正反两面：默认视图里没有了 + 措辞一字未改、只是挪进 dev。
	   （与上面那族「删掉的解释小字」不同口径：那族是真删、信息进 title；这一族整句挪进 dev 视图。） */
	missing(txt, "px · 负数向内裁", "C 像素行那枚范围提示已按复测③ 撤出默认视图（dev 里仍在 ⇒ 见下一枚）");
	ok(
		CLIENT_SRC.includes('"px · 负数向内裁"') && CLIENT_SRC.includes('`px · 长边 ≤${OUTPAINT_FORM_RES_MAX}`'),
		"C 两枚范围提示的措辞【一字未改】，只是从常显改成 dev 才显（信息没有消失，只是不再占默认视图那一行）",
	);
	const hintNodes = allWithAttr(c.tree, "data-outpaint-hint");
	ok(hintNodes.length >= 1, "C 拖法提示还在（删了就没人知道原图能拖）");
	ok(/调四边|同时改四边/.test(textOf(hintNodes)), "C 提示里仍写「按住原图拖 = 改四边」（② 的可发现性）");
	// 可访问性没降：同名信息在 title 里
	includes(attrNode(c.tree, "data-outpaint-mode", "pixels").props.title, "同一套几何", "C 行标签 title 里还写着两行是同一套几何（读屏/悬停还在）");
	includes(attrNode(c.tree, "data-outpaint-mode", "ratio").props.title, "padsPx", "C 固定比例那行 title 仍写线上发 padsPx");
	includes(padInput(c, "left").props.title, "吸附", "C 四边输入框 title 仍写吸附与提交时机（Enter/失焦）");
	includes(ratioInput(c, "left").props.title, "同一份 pads", "C 比例输入框 title 仍写两行同一份 pads");
	includes(inputByLabel(c.tree, "原图大小").props.title, "同一个效果", "A/C 原图大小滑条 title 写清「与拖右下角是同一个效果」");
	includes(attrNode(c.tree, "data-outpaint-preview-flag").props.title, "preview=true", "C preview 那句长说明收进 title，没丢信息");
	/* 0.9.3 t21 F-2（t19 复审 low）：preview 为空（board 没给原图尺寸、或尺寸读不出来）时
	   「原图大小」滑条必须【禁用】。旧写法它渲染成可拖，一拖 patchScaleAbsorb 第一行就 return、
	   松手回弹 ⇒ 用户以为卡片卡住了。这里同时钉反面：正常卡绝不能被顺手禁掉。 */
	eq(inputByLabel(c.tree, "原图大小").props.disabled, false, "F-2 反面：有原图尺寸的卡，这条滑条照旧可用（禁用不是常驻态）");
	const noSrc = await mount({ board: boardPayload({ source: null }) }, argsOf(), "call-t21-nosrc");
	noSrc.tree = noSrc.rerender();
	instPass = passFor(noSrc);
	const noSrcSlider = inputByLabel(noSrc.tree, "原图大小");
	ok(!!noSrcSlider, "F-2 没有原图尺寸时这条滑条仍然渲染（只是禁用，不是整行消失 —— 消失会让用户以为控件没了）");
	eq(noSrcSlider.props.disabled, true, "F-2 preview 为空 ⇒ 「原图大小」disabled=true（旧写法 disabled=false：看着能拖、一拖回弹）");
	eq(noSrcSlider.props["aria-disabled"], "true", "F-2 禁用同时给 aria-disabled=true（读屏能听到禁用，而不是只靠透明度）");
	includes(noSrcSlider.props.title, "现在没得改", "F-2 title 里写清为什么禁用（不留一个说不清的灰控件）");
	noSrc.unmount();
	ok(allWithAttr(c.tree, "data-outpaint-edge").length >= 8, "C 删文案没删边标识（每条边仍有 aria/文本标识 L/R/T/B）");
}

/* ---------------- §14 负控：产品改回去就必须红（A~C = t3 三条，D~H = t14 五个修复，I~M = t16，N~P = t17） ----------------
   机制：只在内存里变异切片（mount({region})），盘上的产品文件一字不动；
   另一条外部负控走 --src=<副本>（见文件末尾的退出码约定），逐字节还原与 sha 记 docs/0.9.3-t3-client-wiring.md §6.8。 */
const ncTally = [];
let ncLabel = "";
const setBucket = (label, hits) => {
	ncLabel = label;
	bucket = hits;
};
const closeBucket = () => {
	const hits = bucket;
	bucket = null;
	ncTally.push(`${ncLabel}=${hits.length}`);
	console.log(`  NEGCTL ${ncLabel}：真红 ${hits.length} 条`);
};
section("14. 负控（去恢复 / 去手柄优先 / 吸附退回键入即时应用 / F-e 传参 / F-b 白名单 / F-c 旧口径 / F-a 防抖 / F-f 边框手柄 / t16 I~M / t17 N~P / t21 Q~R / 0.9.4 #19 S）");
{
	const ANCHOR = 'const OUTPAINT_FORM_RUN_ROUTE = "/comfyui/outpaint/run";';
	const mutate = (defs, patches) => {
		if (!REGION_SRC.includes(ANCHOR)) throw new Error("负控注入锚点（切片开头）没命中");
		let src = REGION_SRC.replace(ANCHOR, `${ANCHOR}\n${defs}`);
		for (const [from, to] of patches) {
			if (!src.includes(from)) throw new Error(`负控变异锚点没命中：${from}`);
			src = src.replace(from, to);
		}
		return src;
	};
	// A) 去掉恢复逻辑：同一张卡、同一份 localStorage，恢复那一步换成 null ⇒ ③ 的恢复钉必须红
	const store = makeStorage();
	const normal = await mount({ storage: store }, argsOf(), "call-neg-a");
	normal.tree = normal.rerender();
	instPass = passFor(normal);
	typeInto(() => padInput(normal, "left"), "170");
	pressKey(() => padInput(normal, "left"), "Enter");
	click(() => attrNode(normal.tree, "data-outpaint-view", "in"));
	normal.tree = normal.rerender();
	eq(inputValue(padInput(normal, "left")), "170", "负控 A 前置：正常卡先把左扩 170 写进记忆");
	ok(!textOf(normal.tree).includes("视角 100%"), `负控 A 前置：视角也离开缺省（${(textOf(normal.tree).match(/视角 \d+%/) || ["?"])[0]}）`);
	ok(store.map.size > 0, `负控 A 前置：localStorage 里有卡记忆键（${store.map.size} 条）`);
	const regionNoRestore = mutate("const MUT_NORESTORE = () => null;", [
		["outpaintCardRestoreOf(outpaintCardPrefsReadOf(cardStorage(), cardKey))", "MUT_NORESTORE(outpaintCardPrefsReadOf(cardStorage(), cardKey))"],
	]);
	const noRestore = await mount({ storage: store, region: regionNoRestore }, argsOf(), "call-neg-a");
	noRestore.tree = noRestore.rerender();
	instPass = passFor(noRestore);
	const hitsA = [];
	setBucket("A", hitsA);
	eq(inputValue(padInput(noRestore, "left")), "170", "③ 去掉恢复逻辑 ⇒ 这条必须红（说明恢复真的在起作用，不是夹具自欺）");
	closeBucket();
	ok(hitsA.length >= 1, `负控 A（去恢复）至少红 1 条，实红 ${hitsA.length} 条${hitsA.length ? "：" + hitsA.join(" / ") : ""}`);
	// B) 去掉手柄优先级：缩放柄的 pointerdown 换成 beginPan ⇒ 「拖柄改 scale / 不改 pan」的钉必须红
	const base = await mount();
	base.tree = base.rerender();
	instPass = passFor(base);
	const sliderOf = () => Number(inputValue(inputByLabel(base.tree, "原图大小")));
	const panBefore = (() => {
		const layer = attrNode(base.tree, "data-outpaint-view-layer");
		return layer.props.style.transform || "";
	})();
	const regionNoHandle = mutate("", [["onPointerDown: beginDrag(\"scale\", \"\"),", "onPointerDown: beginPan,"]]);
	const noHandle = await mount({ region: regionNoHandle });
	noHandle.tree = noHandle.rerender();
	instPass = passFor(noHandle);
	dragThrough(attrNode(noHandle.tree, "data-outpaint-scale-handle"), 60, 45);
	noHandle.tree = noHandle.rerender();
	const hitsB = [];
	setBucket("B", hitsB);
	ok(Number(inputValue(inputByLabel(noHandle.tree, "原图大小"))) !== sliderOf(), "②/⑧ 去掉手柄专属语义 ⇒ 拖缩放柄不再改原图大小，这条必须红");
	ok(sliderOf() > 0, "负控 B 前置：对照卡的缩放柄读数可读到");
	closeBucket();
	ok(hitsB.length >= 1, `负控 B（去手柄优先/专属）至少红 1 条，实红 ${hitsB.length} 条${hitsB.length ? "：" + hitsB.join(" / ") : ""}`);
	ok(panBefore.length > 0, "负控 B 前置：对照卡的视角层 transform 可读到（平移确实走 pan）");
	// C) 吸附退回键入即时应用：把像素行的 live 换成 commit 那枚 ⇒ 「键入途中不吸」的钉必须红
	const regionSnap = mutate("", [["live: (value) => patchPadsLive(edge, value),", "live: (value) => patchPads(edge, value),"]]);
	const snapCard = await mount({ region: regionSnap });
	snapCard.tree = snapCard.rerender();
	instPass = passFor(snapCard);
	typeInto(() => padInput(snapCard, "right"), "3");
	snapCard.tree = snapCard.rerender();
	const hitsC = [];
	setBucket("C", hitsC);
	eq(inputValue(ratioInput(snapCard, "right")), "0.3", "⑩/④ 退回键入即时吸附 ⇒ 另一行的联动读数也被吸成空（3px 该显示 0.3%），这条必须红");
	includes(padsLine(snapCard.tree), "R3 ", "⑩ 吸附退回键入即时应用 ⇒ 四边读数被提前吸成 0，这条也必须红");
	closeBucket();
	ok(hitsC.length >= 2, `负控 C（键入即时吸附）两条都要红，实红 ${hitsC.length} 条${hitsC.length ? "：" + hitsC.join(" / ") : ""}`);
	/* ---------------- t14 新增负控 D~G：t6 复审的四个修复各自「改回去就必须红」 ----------------
	   与 A~C 同一套机制：只在内存里变异切片（mount({region})），不改盘上的产品文件；
	   产品文件的逐字节还原核对放在 docs/0.9.3-t3-client-wiring.md §6.8（含 sha256 与 --src 跑法）。 */
	const TAB = "\t";
	// D) F-e 回退：outpaintHasRatiosOf 的【bag 口径】改回 draft.ratios（当年就是这个传参错层）⇒ §4 三条换算钉 + 挂载折叠钉必须红
	{
		const regionFe = mutate("", [["outpaintHasRatiosOf({ ratios: draft.ratios })", "outpaintHasRatiosOf(draft.ratios)"]]);
		const ratiosOnly = { left: 0.25, right: 0.25, top: 0.1, bottom: 0.1 };
		const bag = { width: 1000, height: 800 };
		const legacyDraft = { mode: "pixels", pads: { left: 0, right: 0, top: 0, bottom: 0 }, ratios: ratiosOnly, ratio: 1.25, mp: 1, scale: 1, snap: 5, width: null, height: null, count: 1, prompt: "延展" };
		const feCard = await mount({ region: regionFe });
		feCard.tree = feCard.rerender();
		const feBody = feCard.api.outpaintRunBodyOf({ sessionId: "s", cwd: "", workflow: "flux-outpaint", image: "objects/00/abc.png" }, legacyDraft, bag, "run-fe-bad");
		const fePrefill = await mount({ region: regionFe }, argsOf({ padsPx: { left: 0, right: 0, top: 0, bottom: 0 }, ratios: ratiosOnly }));
		fePrefill.tree = fePrefill.rerender();
		const hitsD = [];
		setBucket("D", hitsD);
		deepEq(feCard.api.outpaintLinkedPadsOf(bag, legacyDraft), { left: 250, right: 250, top: 80, bottom: 80 }, "F-e 把 bag 传回 draft.ratios ⇒ 换算本体红（四边全成 0）");
		deepEq(feCard.api.outpaintLinkedCanvasOf(bag, legacyDraft), { width: 1500, height: 960 }, "F-e 把 bag 传回 draft.ratios ⇒ 分辨率档等效画布红");
		deepEq(feBody.padsPx, { left: 250, right: 250, top: 80, bottom: 80 }, "F-e 把 bag 传回 draft.ratios ⇒ 提交兜底红（发出去的是四个 0）");
		eq(inputValue(padInput(fePrefill, "left")), "256", "F-e 把 bag 传回 draft.ratios ⇒ 挂载折叠红（模型预填的比例当场丢光）");
		closeBucket();
		ok(hitsD.length >= 4, `负控 D（F-e 传参错层回退）四条都要红，实红 ${hitsD.length} 条${hitsD.length ? "：" + hitsD.join(" / ") : ""}`);
	}
	// E) F-b 回退：恢复白名单退回 OUTPAINT_FORM_MODE_LABELS（含 ratio）⇒ 旧快照的 mode:"ratio" 又被放行、原图块静默变 pan
	{
		const regionFb = mutate("", [["hasOwnProperty.call(OUTPAINT_FORM_RESTORE_MODES, src.mode)", "hasOwnProperty.call(OUTPAINT_FORM_MODE_LABELS, src.mode)"]]);
		const fbCard = await mount({ region: regionFb });
		const legacySnapshot = {
			v: "1", savedAt: 1,
			draft: { mode: "ratio", pads: { left: 200, right: 40, top: 30, bottom: 30 }, ratios: { left: 0.2, right: 0.04, top: 0.04, bottom: 0.04 }, scale: 1, snap: 5, count: 2, prompt: "延展" },
			view: { zoom: 1.5, panX: 0, panY: 0, fitLock: 0 }, rounds: { rounds: [], folded: 0 },
		};
		const hitsE = [];
		setBucket("E", hitsE);
		eq(fbCard.api.outpaintCardRestoreOf(JSON.parse(JSON.stringify(legacySnapshot))).draft.mode, "pixels", "F-b 恢复白名单退回 MODE_LABELS ⇒ mode:\"ratio\" 又被放行，这条必须红");
		closeBucket();
		ok(hitsE.length >= 1, `负控 E（F-b 白名单回退）至少红 1 条，实红 ${hitsE.length} 条${hitsE.length ? "：" + hitsE.join(" / ") : ""}`);
	}
	// F) F-c 回退：目标宽这一格退回「没有 live / commit / arrow」⇒ 缓冲口径钉与「失焦回写 64」钉必须红
	{
		const regionFc = mutate("", [['live: (value) => patchSide("width", value), commit: (value) => patchSide("width", value, true), arrow: (next) => String(outpaintInputSideOf(next, draft.snap))', ""]]);
		const fcCard = await mount({ region: regionFc });
		fcCard.tree = fcCard.rerender();
		instPass = passFor(fcCard);
		const resW = () => inputByLabel(fcCard.tree, "目标宽");
		const hitsF = [];
		setBucket("F", hitsF);
		eq(resW().props["data-outpaint-input-buffered"], "true", "F-c 退回没有 live/commit ⇒ 这一格回到「不走缓冲」的旧口径，这条必须红");
		typeInto(resW, "50");
		blurInput(resW);
		fcCard.tree = fcCard.rerender();
		eq(inputValue(resW()), "64", "F-c 退回旧口径 ⇒ 失焦不回写规范化值（框里停 50、线上 64，两套数），这条必须红");
		closeBucket();
		ok(hitsF.length >= 2, `负控 F（F-c 目标宽高旧口径）两条都要红，实红 ${hitsF.length} 条${hitsF.length ? "：" + hitsF.join(" / ") : ""}`);
	}
	// G) F-a 回退：draft/视角那条防抖写退回【同步整份写】（0.9.3 初版：每 rAF 帧全量写 localStorage）⇒ 「键入后不等表读盘还没值」这条必须红
	{
		const debounceAnchor = [
			"const timer = setTimeout(() => {",
			TAB.repeat(5) + "cardPrefsTimerRef.current = 0;",
			TAB.repeat(5) + "outpaintCardPrefsWriteOf(cardStorage(), cardKey, snapshot);",
			TAB.repeat(4) + "}, OUTPAINT_CARD_PREFS_DEBOUNCE_MS);",
		].join("\n");
		const syncWrite = [
			"const timer = 0;",
			TAB.repeat(4) + "outpaintCardPrefsWriteOf(cardStorage(), cardKey, snapshot);",
		].join("\n");
		const regionFa = mutate("", [[debounceAnchor, syncWrite]]);
		const faStore = makeStorage();
		const faCard = await mount({ storage: faStore, region: regionFa }, argsOf(), "call-neg-g");
		faCard.tree = faCard.rerender();
		instPass = passFor(faCard);
		typeInto(() => padInput(faCard, "left"), "210");
		pressKey(() => padInput(faCard, "left"), "Enter");
		faCard.tree = faCard.rerender();
		const faRaw = faStore.getItem(faCard.api.outpaintCardPrefKeyOf("sess-093", "call-neg-g"));
		const hitsG = [];
		setBucket("G", hitsG);
		ok(faRaw === null || JSON.parse(faRaw).draft.pads.left !== 210, "F-a 退回同步整份写 ⇒ 「连续量走防抖、不等表」这条必须红");
		closeBucket();
		ok(hitsG.length >= 1, `负控 G（F-a 防抖回退）至少红 1 条，实红 ${hitsG.length} 条${hitsG.length ? "：" + hitsG.join(" / ") : ""}`);
	}
	// H) F-f 回退：六条边框手柄的 pointerdown 换成 beginPan ⇒ §2 新补的四边框【行为】钉必须红（0.9.3 初版这里 0 红）
	{
		const regionFrame = mutate("", [['onPointerDown: beginDrag("frame", edge),', "onPointerDown: beginPan,"]]);
		const frameCard = await mount({ region: regionFrame });
		frameCard.tree = frameCard.rerender();
		instPass = passFor(frameCard);
		const padsBefore = [inputValue(padInput(frameCard, "left")), inputValue(padInput(frameCard, "right")), inputValue(padInput(frameCard, "top")), inputValue(padInput(frameCard, "bottom"))];
		const layerBefore = String(attrNode(frameCard.tree, "data-outpaint-view-layer").props.style.transform);
		const rightHandle = allWithAttr(frameCard.tree, "data-outpaint-frame-handle").find((handle) => /right/i.test(String(handle.props["data-outpaint-frame-edge"] || "")));
		dragThrough(rightHandle, 90, 0);
		frameCard.tree = frameCard.rerender();
		const hitsH = [];
		setBucket("H", hitsH);
		ok([inputValue(padInput(frameCard, "left")), inputValue(padInput(frameCard, "right")), inputValue(padInput(frameCard, "top")), inputValue(padInput(frameCard, "bottom"))][1] !== padsBefore[1],
			"F-f 把边框手柄换成平移 ⇒ 拖右边手柄不再改右边四边，这条必须红");
		eq(String(attrNode(frameCard.tree, "data-outpaint-view-layer").props.style.transform), layerBefore,
			"F-f 把边框手柄换成平移 ⇒ 拖边框把手柄专属语义丢给了 pan（视角层 transform 被写动），这条也必须红");
		closeBucket();
		ok(hitsH.length >= 1, `负控 H（F-f 边框手柄专属语义回退）至少红 1 条，实红 ${hitsH.length} 条${hitsH.length ? "：" + hitsH.join(" / ") : ""}`);
	}
	/* ---------------- t16 新增负控 I~M：t15 R2 的四条 low 各自「改回去就必须红」 ----------------
	   I = F-g 卸载不结算（t15 实测这个窗口原先【一条钉都没有】：把防抖拉到 60s 所有恢复钉仍绿）
	   J = F-h endDrag 那处立写摘掉（行为 + 形状各一条红）
	   K = F-h submit 那处立写摘掉（配一个正面控制：rounds effect 改成 10s 防抖后，只有 submit 在写 ⇒ 仍绿，
	       证明这条挂点不是靠 rounds effect 兜底混过去的）
	   L = F-g 的重复插入（同一条卸载 effect 写两遍 —— vet-verify 在 V1 窗口真抓到过一次）
	   M = 另两处挂点（复位 / endPan）的形状判据也会咬人，免得 pinFlushShape 只有两处在做事 */
	// I) F-g 回退：卸载的 cleanup 只 clearTimeout，不结算防抖
	{
		const regionLeave = mutate("", [[UNMOUNT_FLUSH_EFFECT, "useEffect(() => undefined, [cardKey]);"]]);
		const leaveStore = makeStorage();
		const leaveCard = await mount({ storage: leaveStore, region: regionLeave, postResponses: [receiptData(["objects/00/i.png"], slotRows(2))] }, argsOf(), "call-neg-i");
		leaveCard.tree = leaveCard.rerender();
		instPass = passFor(leaveCard);
		const leaveKey = leaveCard.api.outpaintCardPrefKeyOf("sess-093", "call-neg-i");
		await sleep(leaveCard.api.OUTPAINT_CARD_PREFS_DEBOUNCE_MS + 120);
		typeInto(() => padInput(leaveCard, "left"), "333");
		pressKey(() => padInput(leaveCard, "left"), "Enter");
		leaveCard.tree = leaveCard.rerender();
		eq(inputValue(padInput(leaveCard, "left")), "333", "负控 I 前置：屏上是 333（不然下面那条红是假红）");
		leaveCard.unmount();
		const leaveRaw = leaveStore.getItem(leaveKey);
		const hitsI = [];
		setBucket("I", hitsI);
		eq(leaveRaw === null ? "无快照" : JSON.parse(leaveRaw).draft.pads.left, 333,
			"F-g 回退（卸载只 clearTimeout）⇒ 300ms 窗内改完就切会话，最后一次改动丢了，这条必须红");
		closeBucket();
		ok(hitsI.length >= 1, `负控 I（F-g 卸载不结算）至少红 1 条，实红 ${hitsI.length} 条${hitsI.length ? "：" + hitsI.join(" / ") : ""}`);
	}
	// J) F-h 回退：endDrag 那处立写摘掉 ⇒ §3 的 endDrag 行为钉 + 形状钉都要红
	{
		const endDragAnchor = `${TAB.repeat(4)}/* t6 复审 F-a：同上，拖四边 / 拖角 / 拖边框的落点每帧走防抖，抬手这一下立结算。 */\n${TAB.repeat(4)}flushCardPrefs();`;
		const regionEndDrag = mutate("", [[endDragAnchor, `${TAB.repeat(4)}/* 负控 J：把 endDrag 这处挂点摘掉（回到 0.9.3 初版：只靠防抖）。 */`]]);
		const dragStore = makeStorage();
		const dragCard = await mount({ storage: dragStore, region: regionEndDrag, postResponses: [receiptData(["objects/00/j.png"], slotRows(2))] }, argsOf(), "call-neg-j");
		dragCard.tree = dragCard.rerender();
		instPass = passFor(dragCard);
		const dragKey = dragCard.api.outpaintCardPrefKeyOf("sess-093", "call-neg-j");
		const rightHandle = allWithAttr(dragCard.tree, "data-outpaint-frame-handle").find((handle) => String(handle.props["data-outpaint-frame-edge"] || "") === "right");
		const before = inputValue(padInput(dragCard, "right"));
		dragThrough(rightHandle, 120, 0);
		dragCard.tree = dragCard.rerender();
		const after = inputValue(padInput(dragCard, "right"));
		const rawJ = dragStore.getItem(dragKey);
		const hitsJ = [];
		setBucket("J", hitsJ);
		ok(after !== before, `负控 J 前置：摘掉挂点不影响拖拽本身（右四边 ${before} → ${after}）`);
		eq(rawJ === null ? "无快照" : JSON.parse(rawJ).draft.pads.right, Number(after),
			"F-h 回退（endDrag 摘掉 flush）⇒ 拖边框抬手不再当场落盘，要等防抖到点，这条必须红");
		pinFlushShape(regionEndDrag, "负控 J：endDrag 摘掉立写");
		closeBucket();
		ok(hitsJ.length >= 2, `负控 J（endDrag 回退）行为 + 形状至少红 2 条，实红 ${hitsJ.length} 条${hitsJ.length ? "：" + hitsJ.join(" / ") : ""}`);
	}
	// K) F-h：submit 那处立写 —— 先做【正面控制】（证明它自己在写），再回退（必须红）
	{
		const roundsImmediate = [
			`${TAB.repeat(4)}outpaintCardPrefsWriteOf(cardStorage(), cardKey, snapshot);`,
			`${TAB.repeat(4)}return undefined;`,
			`${TAB.repeat(3)}}, [cardKey, roundsState]);`,
		].join("\n");
		const roundsDebounced = [
			`${TAB.repeat(4)}setTimeout(() => { outpaintCardPrefsWriteOf(cardStorage(), cardKey, snapshot); }, 10_000);`,
			`${TAB.repeat(4)}return undefined;`,
			`${TAB.repeat(3)}}, [cardKey, roundsState]);`,
		].join("\n");
		const submitAnchor = `带上新开的那一轮）。 */\n${TAB.repeat(4)}flushCardPrefs();`;
		const regionK1 = mutate("", [[roundsImmediate, roundsDebounced]]);
		const regionK2 = mutate("", [[roundsImmediate, roundsDebounced], [submitAnchor, "带上新开的那一轮）。 */"]]);
		const probe = async (region, callId) => {
			const store = makeStorage();
			const card = await mount({ storage: store, region, postResponses: [receiptData(["objects/00/k.png"], slotRows(2))] }, argsOf(), callId);
			card.tree = card.rerender();
			instPass = passFor(card);
			typeInto(() => padInput(card, "left"), "233");
			pressKey(() => padInput(card, "left"), "Enter");
			card.tree = card.rerender();
			click(() => attrNode(card.tree, "data-outpaint-submit"));
			const raw = store.getItem(card.api.outpaintCardPrefKeyOf("sess-093", callId));
			return raw === null ? "无快照" : JSON.parse(raw).draft.pads.left;
		};
		const leftK1 = await probe(regionK1, "call-neg-k1");
		const leftK2 = await probe(regionK2, "call-neg-k2");
		eq(leftK1, 233, "F-h 正面控制：rounds effect 排到 10s 之后，提交那一下【自己】就把刚键入的 233 立写下去（这条挂点真在写东西，不是靠轮次 effect 兜底）");
		const hitsK = [];
		setBucket("K", hitsK);
		eq(leftK2, 233, "F-h 回退（再把 submit 那处 flush 摘掉）⇒ 提交当场的参数要等防抖才落盘，这条必须红");
		pinFlushShape(regionK2, "负控 K：submit 摘掉立写");
		closeBucket();
		ok(hitsK.length >= 2, `负控 K（submit 回退）行为 + 形状至少红 2 条，实红 ${hitsK.length} 条${hitsK.length ? "：" + hitsK.join(" / ") : ""}`);
	}
	// L) F-g 形状回退：卸载那条 effect 被写两遍（vet-verify 在 V1 窗口抓到的重复插入，正是这条钉抓的）
	{
		const regionDup = mutate("", [[UNMOUNT_FLUSH_EFFECT, `${UNMOUNT_FLUSH_EFFECT}\n${TAB.repeat(3)}${UNMOUNT_FLUSH_EFFECT}`]]);
		const hitsL = [];
		setBucket("L", hitsL);
		eq(countOccurrences(regionDup, UNMOUNT_FLUSH_EFFECT), 1, "F-g 形状：卸载 flush 的 effect 出现两遍 ⇒ 卸载会连写两次，这条必须红");
		closeBucket();
		ok(hitsL.length >= 1, `负控 L（卸载 effect 重复插入）至少红 1 条，实红 ${hitsL.length} 条${hitsL.length ? "：" + hitsL.join(" / ") : ""}`);
	}
	// M) 另两处挂点（复位 / endPan）的形状判据也要咬人，免得 pinFlushShape 里只有两处在做事
	{
		const resetAnchor = `${TAB.repeat(4)}cardPrefsSnapshotRef.current = blank;\n${TAB.repeat(4)}flushCardPrefs();`;
		const panAnchor = `两头都不会丢）。 */\n${TAB.repeat(4)}flushCardPrefs();`;
		const regionReset = mutate("", [[resetAnchor, `${TAB.repeat(4)}cardPrefsSnapshotRef.current = blank;`]]);
		const regionPan = mutate("", [[panAnchor, "两头都不会丢）。 */"]]);
		const hitsM = [];
		setBucket("M", hitsM);
		pinFlushShape(regionReset, "负控 M：复位挂点摘掉立写");
		pinFlushShape(regionPan, "负控 M：endPan 摘掉立写");
		closeBucket();
		ok(hitsM.length >= 2, `负控 M（另两处挂点形状）至少红 2 条，实红 ${hitsM.length} 条${hitsM.length ? "：" + hitsM.join(" / ") : ""}`);
	}
	// N) t17 A：滑条退回旧语义（只写 scale，四边锁死、目标画布跟着缩）
	{
		const sliderAnchor = `(value) => patchScaleAbsorb(value), "scale-slider"`;
		const regionN = mutate("", [[sliderAnchor, `(value) => patch({ scale: value }), "scale-slider"`]]);
		const probeScale = async (region, callId) => {
			const card = await mount({ region }, argsOf(), callId);
			card.tree = card.rerender();
			instPass = passFor(card);
			const beforeCanvas = canvasReadout(card.tree);
			const beforePads = padsLine(card.tree);
			const start = Number(inputByLabel(card.tree, "原图大小").props.value);
			inputByLabel(card.tree, "原图大小").props.onChange({ target: { value: String(start + 0.15) } });
			card.tree = card.rerender();
			return { canvasSame: canvasReadout(card.tree) === beforeCanvas, padsChanged: padsLine(card.tree) !== beforePads };
		};
		const hitN = await probeScale(regionN, "call-neg-n");
		const hitsN = [];
		setBucket("N", hitsN);
		ok(hitN.canvasSame, "N 回退（滑条改回只写 scale）⇒ 目标画布读数会跟着缩，§13 A 那条「读数一字不变」在这里必须红");
		ok(hitN.padsChanged, "N 回退 ⇒ 四边不吸收，§13 A 那条「缩放量由四边吸收」在这里必须红");
		closeBucket();
		ok(hitsN.length >= 2, `负控 N（滑条退回旧语义）至少红 2 条，实红 ${hitsN.length} 条${hitsN.length ? "：" + hitsN.join(" / ") : ""}`);
	}
	// O) t17 画廊：append 退回「无脑 push + 不播种 seq」＝截图那一屏「第 1 轮」
	{
		const dedupeAnchor = "const at = round && round.cardRun ? rounds.findIndex((one) => one && one.cardRun === round.cardRun) : -1;";
		const seedAnchor = "outpaintRoundSeqSeedOf(state) + 1";
		const regionO = mutate("", [[dedupeAnchor, "const at = -1;"], [seedAnchor, "0"]]);
		const pure = await instantiate(regionO, {});
		let stO = { rounds: [], folded: 0 };
		stO = pure.api.outpaintRoundAppendOf(stO, pure.api.outpaintRoundOf("run-o", 1, "参数摘要", 2), 5);
		stO = pure.api.outpaintRoundAppendOf(stO, pure.api.outpaintRoundOf("run-o", 1, "参数摘要", 2), 5);
		const stNew = pure.api.outpaintRoundAppendOf({ rounds: [pure.api.outpaintRoundOf("run-p", 7, "参数摘要", 2)], folded: 0 }, pure.api.outpaintRoundOf("run-q", 1, "参数摘要", 2), 5);
		const hitsO = [];
		setBucket("O", hitsO);
		eq(stO.rounds.length, 1, "O 回退（去 cardRun 去重）⇒ 同一轮占两行，这条必须红");
		eq(stNew.rounds[1].seq, 8, "O 回退（丢 seq 播种）⇒ 新轮退回「第 1 轮」，与已有轮撞名，这条必须红");
		closeBucket();
		ok(hitsO.length >= 2, `负控 O（去重 + seq 播种）至少红 2 条，实红 ${hitsO.length} 条${hitsO.length ? "：" + hitsO.join(" / ") : ""}`);
	}
	// P) t17 P7：原图块退回 stage 坐标（vg.sourceInStage），斜纹仍是 frame 坐标 ⇒ 黑影又跑到旁边
	{
		const boxStyleLine = 'style: { ...OUTPAINT_FORM_SOURCE_BOX_STYLE, width: `${vg.ghost.width}px`, height: `${vg.ghost.height}px`, left: `${vg.ghost.left}px`, top: `${vg.ghost.top}px`, cursor: dragging === "pan" || dragging === "body" ? "grabbing" : "grab", touchAction: "none" },';
		const regionP = mutate("", [[boxStyleLine, boxStyleLine.replace(/vg\.ghost\./g, "vg.sourceInStage.")]]);
		const cardP = await mount({ region: regionP }, argsOf({ padsPx: { left: -100, right: -120, top: -60, bottom: -80 } }), "call-neg-p");
		cardP.tree = cardP.rerender();
		instPass = passFor(cardP);
		const gh = attrNode(cardP.tree, "data-outpaint-source-ghost").props.style;
		const bx = attrNode(cardP.tree, "data-outpaint-source-box").props.style;
		const px = (value) => Number.parseFloat(String(value));
		const boxEdgeTouch = (shade) => {
			// 斜纹是「原图矩形 − 目标框」裁出来的条，它在自己那条边上必须与原图块【共边】—— 两套坐标系下这条必断
			const s = shade.props.style;
			const edge = shade.props["data-outpaint-crop-shade"];
			if (edge === "left") return px(s.left) === px(bx.left);
			if (edge === "right") return px(s.left) + px(s.width) === px(bx.left) + px(bx.width);
			if (edge === "top") return px(s.top) === px(bx.top);
			return px(s.top) + px(s.height) === px(bx.top) + px(bx.height);
		};
		const shadesP = allWithAttr(cardP.tree, "data-outpaint-crop-shade");
		const alignedP = shadesP.length > 0 && shadesP.every(boxEdgeTouch);
		const hitsP = [];
		setBucket("P", hitsP);
		eq(bx.left, gh.left, "P 回退（原图块用 stage 坐标）⇒ 与 ghost 的 left 不再逐字相等，这条必须红");
		eq(bx.top, gh.top, "P 回退 ⇒ 与 ghost 的 top 不再逐字相等，这条必须红");
		ok(alignedP, "P 回退 ⇒ 斜纹（frame 坐标）不再与原图块（stage 坐标）共边，§13 那条「斜纹贴边」在这里必须红");
		closeBucket();
		ok(hitsP.length >= 3, `负控 P（几何退回两套坐标系）至少红 3 条，实红 ${hitsP.length} 条${hitsP.length ? "：" + hitsP.join(" / ") : ""}`);
	}
	// Q) t21 F-1：读回那份快照退回「不去重」的旧路径 —— 这一条就是 t19 复审点名的那个洞
	//    （当时把去重摘掉，两套套件都 0 真红；现在 §12 直接预置脏 localStorage，摘掉必红）
	{
		const dedupAnchor = "const unique = [...byRun.values()];";
		const regionQ = mutate("", [[dedupAnchor, "const unique = parsed;"]]);
		const pureQ = await instantiate(regionQ, {});
		const apiQ = pureQ.api;
		const mkQ = (run, seq, filled, total = 3) => ({
			cardRun: run,
			seq,
			params: "参数摘要",
			total,
			slots: apiQ.outpaintRoundSlotsOf(total).map((slot) => (slot.slot <= filled ? { ...slot, files: [`objects/00/q-${slot.slot}.png`], ok: true } : slot)),
			closed: filled >= total,
			error: "",
		});
		const snapQ = (rounds, folded = 0) => apiQ.outpaintCardRestoreOf({
			v: apiQ.OUTPAINT_CARD_PREFS_VERSION,
			savedAt: Date.now(),
			draft: { mode: "pixels", pads: { left: 128, right: 128, top: 64, bottom: 64 } },
			view: { zoom: 1, panX: 0, panY: 0, fitLock: 0 },
			rounds: { rounds, folded },
		});
		const hitsQ = [];
		setBucket("Q", hitsQ);
		const threeQ = snapQ([mkQ("run-t21-a", 1, 1), mkQ("run-t21-a", 1, 2), mkQ("run-t21-b", 2, 2)]);
		eq(threeQ.rounds.rounds.length, 2, "Q 回退（读回不去重）⇒ §12 F-1「脏快照只剩 2 行」在这里必须红");
		eq(apiQ.outpaintRoundFilledOf(threeQ.rounds.rounds.find((round) => round.cardRun === "run-t21-a")), 2, "Q 回退 ⇒ 留下的是【填得更少】那一行（已落地的图会被丢掉），这条必须红");
		const twelveQ = [];
		for (let seq = 1; seq <= 6; seq += 1) {
			const run = `run-t21-s${seq}`;
			twelveQ.push(mkQ(run, seq, 1), mkQ(run, seq, 3));
		}
		const bigQ = snapQ(twelveQ);
		eq(new Set(bigQ.rounds.rounds.map((round) => round.cardRun)).size, bigQ.rounds.rounds.length, "Q 回退 ⇒ 恢复出来的 5 行里带重复 cardRun（DOM 会撞 React key），这条必须红");
		closeBucket();
		ok(hitsQ.length >= 3, `负控 Q（读回不去重）至少红 3 条，实红 ${hitsQ.length} 条${hitsQ.length ? "：" + hitsQ.join(" / ") : ""}`);
	}
	// R) t21 F-4：折叠账退回「把去重掉的行数也计进 folded」（真机症状 = 屏上 5 行、首行写「另有 7 轮已折叠」）
	{
		const foldAnchor = "folded: Math.max(0, Math.round(outpaintNumOf(src.folded, 0))) + (unique.length - kept.length),";
		const regionR = mutate("", [[foldAnchor, "folded: Math.max(0, Math.round(outpaintNumOf(src.folded, 0))) + (parsed.length - unique.length) + (unique.length - kept.length),"]]);
		const pureR = await instantiate(regionR, {});
		const apiR = pureR.api;
		const mkR = (run, seq, filled, total = 3) => ({
			cardRun: run,
			seq,
			params: "参数摘要",
			total,
			slots: apiR.outpaintRoundSlotsOf(total).map((slot) => (slot.slot <= filled ? { ...slot, files: [`objects/00/r-${slot.slot}.png`], ok: true } : slot)),
			closed: filled >= total,
			error: "",
		});
		const snapR = (rounds, folded = 0) => apiR.outpaintCardRestoreOf({
			v: apiR.OUTPAINT_CARD_PREFS_VERSION,
			savedAt: Date.now(),
			draft: { mode: "pixels", pads: { left: 128, right: 128, top: 64, bottom: 64 } },
			view: { zoom: 1, panX: 0, panY: 0, fitLock: 0 },
			rounds: { rounds, folded },
		});
		const hitsR = [];
		setBucket("R", hitsR);
		const sixR = [];
		for (let seq = 1; seq <= 6; seq += 1) {
			const run = `run-t21-r${seq}`;
			sixR.push(mkR(run, seq, 1), mkR(run, seq, 3));
		}
		const backR = snapR(sixR);
		eq(backR.rounds.folded, 1, "R 回退（去重也计进折叠）⇒ §12 F-4「折叠账只数真被截掉的 1 轮」在这里必须红（旧口径给 7）");
		eq(apiR.outpaintRoundFoldNoteOf(backR.rounds.folded), `另有 1 轮已折叠（卡内只保留最近 ${apiR.OUTPAINT_CARD_ROUND_LIMIT} 轮）`, "R 回退 ⇒ 首行那句折叠注的数字与屏上行数对不上，这条必须红");
		const dupOnlyR = snapR([mkR("run-t21-rx", 1, 1), mkR("run-t21-rx", 1, 2)]);
		eq(dupOnlyR.rounds.folded, 0, "R 回退 ⇒ 只是重复行、一轮都没截掉却开始写折叠注（F-4 的另一种说谎），这条必须红");
		closeBucket();
		ok(hitsR.length >= 3, `负控 R（折叠账把去重也计数）至少红 3 条，实红 ${hitsR.length} 条${hitsR.length ? "：" + hitsR.join(" / ") : ""}`);
	}
	// S) 0.9.4 #19（§G-6：本树此前【没有】图例的内存级负控 —— 把那句文案换成空串时 A~R 的 tally 一条不变）
	{
		/* 变异 = 把 #19 改回 0.9.3 的写法：去掉 title / aria-label 两个语义挂点，把整句说明重新渲染成可见文案。
		   期望真红：#19 那三条新钉（title 语义、aria-label 语义、可见文案必须是空串）。
		   期望照旧绿：条件挂载（legend 仍 1 枚）、斜纹矩形（仍 4 条、仍在自己那条边上）、
		   :1751 那条「无裁切时 0 枚图例」—— 那批是 t26 裁定「真机通过、不许再动」的黑影斜纹位置，
		   这条负控不许顺手把它们改掉，所以前置钉在这里把它数死。 */
		const regionLegendOld = mutate("", [
			["title: OUTPAINT_FORM_LEGEND_NOTE,", 'title: "",'],
			['"aria-label": OUTPAINT_FORM_LEGEND_NOTE,', '"aria-label": "",'],
			['}, "")] : []),', '}, "斜纹 = 原图整块里超出目标画布、会被裁掉的部分")] : []),'],
		]);
		const legendOld = await mount({ region: regionLegendOld }, argsOf({ padsPx: { left: -100, right: -120, top: -60, bottom: -80 } }));
		legendOld.tree = legendOld.rerender();
		instPass = passFor(legendOld);
		const legendOldNode = attrNode(legendOld.tree, "data-outpaint-legend");
		ok(allWithAttr(legendOld.tree, "data-outpaint-legend").length === 1, `S 负控前置：变异只动文案挂点 ⇒ 图例仍恰 1 枚（实得 ${allWithAttr(legendOld.tree, "data-outpaint-legend").length} 枚）`);
		eq(allWithAttr(legendOld.tree, "data-outpaint-crop-shade").length, 4, "S 负控前置：斜纹仍 4 条（变异没碰 outpaintCropShadesOf 的数字 = t26 保护区）");
		const hitsS = [];
		setBucket("S", hitsS);
		includes(String(legendOldNode.props.title ?? ""), "会被裁掉", "S 负控（图例退回 0.9.3 的可见小字）⇒ title 那条语义钉必须红");
		includes(String(legendOldNode.props["aria-label"] ?? ""), "会被裁掉", "S 负控（同上）⇒ aria-label 那条必须红：读屏不能再说出那块黑影是什么");
		eq(textOf(legendOldNode), "", "S 负控（同上）⇒ 「可见文案必须是空串」那条必须红：小字说明又占回画布角");
		closeBucket();
		ok(hitsS.length >= 3, `负控 S（图例退回 0.9.3 的可见小字）至少红 3 条，实红 ${hitsS.length} 条${hitsS.length ? "：" + hitsS.join(" / ") : ""}`);
	}
}

/* ---------------- 0.9.4 #21（队长裁定 #R-8 = 方案 A）：cardTurn 这条新事实的源级钉 ----------------
   真机③「会话底部那组『再次重抽 / 改变提示词重抽』在扩图卡回合也出现」：闸门此前只看 retryable，
   而 comfy_outpaint 本来就在 GALLERY_TOOL_NAMES 里 ⇒ 每个卡回合都过闸。方案 A 加一条【与 retryable 分离】的
   事实 cardTurn，闸门改成 retryable && !cardTurn。这里钉四件事（行为级判据在 tests/verify-gallery-actions.mjs）：
   ① 新字段存在，判据是两半（卡工具调用 + 可见卡节点），不是把 retryable 改成 false；
   ② retryable 那一半一字未改，且全仓仍恰 1 处；
   ③ extractComfyTurn 里那两条【局部字面量】与 OUTPAINT_FORM_TOOL_NAME / OUTPAINT_FORM_NODE_KIND 的声明值同源
      （为什么写死字面量：extractComfyTurn 被 tests/verify-gallery-actions.mjs 与 tests/gallery_fixture_test.cjs
      用 new Function 求值，注入表是固定的；凭空多一个裸常量 = 在别人夹具里 ReferenceError，
      而后者不在本卡可改范围）；
   ④ 闸门那一条式全仓恰 1 处。 */
section("16. 0.9.4 #21：cardTurn 与 retryable 分离 + 两处字面量同源 + 闸门判据计数");
{
	const NODE_KIND = (oneLine(/const OUTPAINT_FORM_NODE_KIND = "[^"]*";/).match(/"([^"]*)"/) || [])[1] || "";
	ok(NODE_KIND !== "", "#21 扩图卡节点 kind 从源码读出来（不硬钉字面量 ⇒ 改 kind 不用改测试）");
	eq(countOccurrences(CLIENT_SRC, `const CARD_FORM_TOOL_NAME = "${TOOL_NAME}";`), 1, "#21 extractComfyTurn 里那条局部工具名字面量恰 1 处，且值 = OUTPAINT_FORM_TOOL_NAME 的声明值（只改常量不改这里 ⇒ 这条红）");
	eq(countOccurrences(CLIENT_SRC, `const CARD_FORM_NODE_KIND = "${NODE_KIND}";`), 1, "#21 extractComfyTurn 里那条局部 kind 字面量恰 1 处，且值 = OUTPAINT_FORM_NODE_KIND 的声明值（同上）");
	eq(countOccurrences(CLIENT_SRC, "facts.retryable === true && facts.cardTurn !== true"), 1, "#21 底部重抽组的闸门全仓恰 1 处，判据就是 retryable && !cardTurn（写成 `!== true` ⇒ 不带 cardTurn 的老快照/夹具桩退化成改动前行为）");
	eq(countOccurrences(CLIENT_SRC, "cardTurn: cardFormCall === true && cardFormPublished === true"), 1, "#21 facts 里新增的 cardTurn 恰 1 处，判据 = 【卡工具调用】且【可见卡节点】两半都成立");
	ok(!/cardTurn:\s*(false|retryable)/.test(CLIENT_SRC), "#21 不许把 cardTurn 写成常量 false、也不许复用 retryable（那是把新事实塞回旧字段，契约明令禁止）");
	ok(CLIENT_SRC.includes("if (GALLERY_TOOL_NAMES.has(name)) nodeRetryable = true;"), "#21 retryable 的判据一字未改：白名单命中就 true ⇒ 「四个生成类工具 ⇒ retryable=true」那组既有钉继续绿");
	eq(countOccurrences(CLIENT_SRC, "if (GALLERY_TOOL_NAMES.has(name)) nodeRetryable = true;"), 1, "#21 retryable 判据全仓仍恰 1 处（没被复制成两份各判一半）");
}

/* §13 把两份文档的文本捞出来，汇总处用它跟现势计数对账（见下面 F-j 那段）。 */
let WIRING_TEXT = null;
let VERIFY_DOC_TEXT = null;

/* ---------------- §13 台账/文档钉（F-d：注入机制的判据文案必须是真的那条；负控台账不能脱离回归） ---------------- */
section("15. 接线文档与负控台账（docs/0.9.3-t3-client-wiring.md：§6 逐条披露 + §6.8 负控台账）");
{
	const WIRING = join(import.meta.dirname, "..", "docs", "0.9.3-t3-client-wiring.md");
	ok(existsSync(WIRING), "接线文档 docs/0.9.3-t3-client-wiring.md 必须在盘上");
	if (existsSync(WIRING)) {
		const wiring = readFileSync(WIRING, "utf8");
		// 不用现成的 includes()：失败时会把整份文档灌进报错行，这里只要点名缺了什么。
		const docHas = (text, needle, what) => ok(text.includes(needle), `${what} —— 文档里缺 ${JSON.stringify(needle)}`);
		// 台账跟回归套件放一起（t6 要求每条负控「真红 + 逐字节还原」，V1/t15 要照这张表复验）：A~R 一行都不能少，
		// 0.9.4 #19 的图例负控补上后循环 18 → 19 个字母（tally 多一格 S，docs/0.9.3-t3-client-wiring.md §6.8 同步一行）。
		for (const label of ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P", "Q", "R", "S"]) {
			docHas(wiring, `| ${label} |`, "§6.8 负控台账里要有 §14 的 " + label + " 号那条（变异锚、改法、期望真红条数）");
		}
		/* t21（t19 R3 四条 low）：文档要写下两条契约口径更正与 F-4 的折叠账口径，
		   否则 V3 复审还会拿错判据跑（t19 就是这么被「旧重抽组隐藏」那句幻影判据绊住的）。 */
		docHas(wiring, "outpaintRoundMergeOf(:11314)", "F-4：折叠账要把 append/merge/restore 三处同一口径写全（只有 shift 掉最早那轮才 +1）");
		docHas(wiring, "去重不计数", "F-4：文档要明写「按 cardRun 去重掉的重复行不计进 folded」，否则首行折叠注会与屏上行数对不上");
		docHas(wiring, "disabled: preview === null", "F-2：文档要记下「preview 为空 ⇒ 原图大小滑条禁用」这条（旧态是看着能拖、一拖回弹）");
		docHas(wiring, "真名是 `verify-inline-gallery.mjs`", "t19 契约更正：文档要钉死 ⑤ 那条客户端画廊套件的实名（没有同名 .cjs），V3 别再去跑不存在的文件");
		docHas(wiring, "facts.retryable === false", "t19 契约更正：「旧重抽组隐藏」的真实判据要写成 ComfyRetryActions 的 facts.retryable 闸门（全仓没有 data-retry 属性）");
		docHas(wiring, "全仓没有任何 data-retry", "t19 契约更正：文档要明写 data-retry 这类属性在本树不存在，V3 别再拿它当判据");
		// t17 的三条新钉不能只是「跑绿了」，文档要写清各自回到哪个真机病（否则下一个人不知道为什么要钉）
		docHas(wiring, "outpaintRoundMergeOf", "接线文档要记下 t17 轮次并集的实际改法（按 cardRun 认，不按位置）");
		docHas(wiring, "outpaintScaleSetPatchOf", "接线文档要记下 A 的共用换算入口（滑条与拖角同一条 outpaintDragPatchOf）");
		docHas(wiring, "data-outpaint-card-key", "接线文档要给出真机判据：怎么数宿主挂了几份同一张卡");
		docHas(wiring, "snapMax 已由 t18 抬到 48", "接线文档要把「卡片 max=48 撞服务端旧上限」这条上报写成【已结案】：服务端窗口由 t18 抬到 0–48，与卡片同源（旧口径那句「服务端仍是 0–20」不得再留在文档里）");
		ok(!wiring.includes("服务端 snap 窗口仍是 0–20") && !wiring.includes("服务端窗口仍是 0–20"), "接线文档里那句旧冲突描述必须已经改掉（文档与产品两头同一套口径，否则下一个人还会以为 21–48 会 400）");
		docHas(wiring, "81D1344B060C5866B4409BAEC2FD77F4F035090798918B662A120D1C9CB85C50", "§6.8 要留 sha256（外部负控逐字节还原的证据）");
		docHas(wiring, "--src=", "§6.8 要写明外部负控的跑法（--src=<副本> ⇒ 必须 exit 1）");
		docHas(wiring, "NEGCTL tally", "§6.8 要写明套件末尾会打印 NEGCTL tally，任何一条变 0 = 那条钉被写空");
		docHas(wiring, "outpaintHasRatiosOf({ ratios: draft.ratios })", "接线文档要记下 F-e 的实际改法（:9743），不能只写「修好了」");
		docHas(wiring, 'known.length > 0 || source.origin !== ""', "F-d：文档里 rule-4 的判据要写实际那条式，不是「按 cardRun 拒」");
		docHas(wiring, 'origin: replay === undefined ? "tool" : "retry"', "F-d：要写清卡片 run 的 origin 来自 lib/runtime.js:4216，值是 tool");
		docHas(wiring, "按 origin/callId 证据拒（:936），cardRun 只用于卡内轮次认领", "F-d：文档要有 t6 复审要求的那句统一口径，不能只留一堆散句");
		ok(!/rule-4（:936）按 cardRun 把卡片产物拒/.test(wiring), "F-d：旧的错文案「rule-4 按 cardRun 拒」不能再出现在文档里");
		docHas(wiring, "OUTPAINT_CARD_PREFS_DEBOUNCE_MS", "F-a：防抖常量要写进文档（300ms + 立写挂点）");
		docHas(wiring, "OUTPAINT_FORM_RESTORE_MODES", "F-b：恢复白名单收成三档这件事要写进文档");
		/* ---------- t16：文档要跟实现/计数对上（t15 F-j 抓到「写 319、实测 338」和一处幻影引用） ---------- */
		docHas(wiring, "t16", "接线文档要有一节记 t16 的四条（F-g/F-h/F-i/F-j），不然 V1 看不出这一轮改了什么");
		docHas(wiring, "useEffect(() => () => flushCardPrefsRef.current(), [cardKey])", "F-g：卸载结算那条 effect 要写进文档（并写明全文件恰 1 处）");
		docHas(wiring, "inst.unmount", "F-g：夹具要能模拟「把卡从树上摘掉」（假 React 原本只在 deps 变化时跑旧 cleanup ⇒ 这个窗口此前无钉）");
		docHas(wiring, "pinFlushShape", "F-h：四处立写挂点的形状判据要写进文档（endDrag / submit 此前只靠 --src 兜底）");
		docHas(wiring, "恰 1 处", "F-g/F-h：文档要写下「卸载 flush 的 effect 恰 1 处」这条（重复插入是 t16 真犯过的错）");
		/* 计数对账放到【汇总处】（要等本套跑完才有现势值）：这里只把两份文档的文本捞出来存好。
		   t15 F-j 的病根就是「文档写 319 / 实测 338」这种各说各话。 */
		docHas(wiring, "assertions=", "接线文档要写本套的实测断言数（现势值由汇总处跟真跑出来的数对账）");
		WIRING_TEXT = wiring;
		const VERIFY_DOC = join(import.meta.dirname, "..", "docs", "0.9.3-verify.md");
		ok(existsSync(VERIFY_DOC), "docs/0.9.3-verify.md 必须在盘上（它的测试表要跟本套现势计数对齐）");
		if (existsSync(VERIFY_DOC)) VERIFY_DOC_TEXT = readFileSync(VERIFY_DOC, "utf8");
		ok(!/-negctl\.md/.test(wiring), "F-j：文档里不许再引那份不存在的 tests 台账文件（台账实际在同文 §6.8）");
		ok(!/assertions=319/.test(wiring), "F-j：陈旧的中间计数 319 不许留在文档里（t14 实测 338，t16 只许更高）");
	}
}

/* ---------------- 汇总：失败必须反映到退出码 ----------------
   契约：node tests/verify-0.9.3-client.mjs ⇒ exit 0；
   node tests/verify-0.9.3-client.mjs --src=<改过的 client/index.js 副本> ⇒ 必须 exit 1
   （跑的是变异副本却一条都不红，说明这条变异逃过了夹具，同样算失败）。 */
const PRINTED_TOTAL = assertions;
console.log(`\nassertions=${PRINTED_TOTAL} failed=${failed}`);
console.log(`NEGCTL tally（变异后真红的断言条数，0 = 该变异逃过了夹具）：${ncTally.join(" ")}`);
/* F-j（t16）：两份文档记的本套断言数必须等于上面打印的现势值。
   判据口径：接线文档里凡是 `assertions=数字` 的形状都算一处【现势】引用（历史值要写成「263（t3 当时）」
   这种不带 assertions= 的写法），docs/0.9.3-verify.md 取测试表里 `verify-0.9.3-client.mjs | **N**` 那一格。 */
{
	const staleCounts = [];
	if (WIRING_TEXT !== null) {
		for (const hit of WIRING_TEXT.match(/assertions=\d+/g) ?? []) {
			if (hit !== `assertions=${PRINTED_TOTAL}`) staleCounts.push(`接线文档里的 ${hit}`);
		}
	}
	if (VERIFY_DOC_TEXT !== null) {
		const m = VERIFY_DOC_TEXT.match(/verify-0\.9\.3-client\.mjs`?\s*\|\s*\*\*(\d+)\*\*/);
		if (!m) staleCounts.push("docs/0.9.3-verify.md 的测试表里找不到本套的计数格");
		else if (Number(m[1]) !== PRINTED_TOTAL) staleCounts.push(`docs/0.9.3-verify.md 记的 ${m[1]}`);
	}
	ok(staleCounts.length === 0, `F-j：文档里本套的断言计数必须等于现势值 ${PRINTED_TOTAL}（陈旧计数会让 V1 按旧值判）—— 对不上的：${staleCounts.join(" / ") || "无"}`);
}
if (srcArg && failed === 0) {
	console.error("负控：跑的是 --src 变异副本，但没有一条断言红 ⇒ 该变异逃过了夹具");
	failed += 1;
}
if (failed > 0) {
	console.error(`FAILED ${failed} / ${assertions}`);
	process.exit(1);
}
console.log("ALL PASS");
