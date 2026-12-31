#!/usr/bin/env node
/* dsh-comfyui 1.0.2 R3/R4/R5 —— 对话框上方附件托盘：拖拽时保持显示 + 扩大接收区、发送当刻清空已发送项、去掉 debug 文案。
	   家法照旧：纯函数 + 源码切片 + 桩 React 驱动器；不碰真浏览器的拖拽，也不读仓库里的 store/、settings.json、tmp/ ——
	   落盘只在内存 Map 里（localStorage 桩），换会话、水位、清空都看得见，且跑完什么都不留下。
	   三段的根因与裁定都在 docs/1.0.2-chain-replacement-design.md §6（R3 边沿触发 + 接收面只有那行提示；
	   R4 清空只长在回合尾哨兵上，turnTail 只长在【已关闭】的回合上；R5 卡片上印的是机制话术）。
	   本文件只钉【1.0.2 新长出来的那三条】的机制；1.0.1 那一份契约（三类判定、入库、引用、落盘 LRU、清盘）在
	   tests/verify-1.0.1-attach.mjs 里一字未松，那份也必须照旧全绿。 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.join(HERE, "..", "client", "index.js");
const SRC = fs.readFileSync(CLIENT, "utf8");

let checks = 0;
let fails = 0;
const section = (t) => { console.log("\n\x1b[1;36m—— " + t + " ——\x1b[0m"); };
const ok = (cond, msg) => {
	checks += 1;
	if (cond === true) console.log("  \x1b[32m✔\x1b[0m " + msg);
	else { fails += 1; console.log("  \x1b[31m✗\x1b[0m " + msg); }
};
const eq = (got, want, msg) => ok(Object.is(got, want), msg + `（交 ${JSON.stringify(got)}${Object.is(got, want) ? "" : "，要 " + JSON.stringify(want)}）`);
const deepEq = (got, want, msg) => ok(JSON.stringify(got) === JSON.stringify(want), msg + (JSON.stringify(got) === JSON.stringify(want) ? "" : `（交 ${JSON.stringify(got)}，要 ${JSON.stringify(want)}）`));
const match = (hay, re, msg) => {
	const hit = typeof re === "string" ? String(hay).includes(re) : re.test(String(hay));
	ok(hit, msg + (hit ? "" : "（没找到 " + String(re) + "）"));
};
const nomatch = (hay, re, msg) => {
	if (!(re instanceof RegExp)) throw new TypeError("nomatch 要正则");
	const hit = re.test(String(hay));
	ok(!hit, msg + (hit ? "（出现了不该出现的 " + String(re) + "）" : ""));
};
const countOf = (hay, needle) => String(hay).split(needle).length - 1;
const cut = (from, to, label) => {
	const a = SRC.indexOf(from);
	const b = SRC.indexOf(to, a + from.length);
	if (a < 0 || b < 0) { console.error(`切片失败（${label}）：找不到锚点`); process.exit(2); }
	return SRC.slice(a, b);
};
const windowOf = (needle, back = 120, forth = 420) => {
	const i = SRC.indexOf(needle);
	if (i < 0) { console.error(`窗口失败：找不到 ${needle}`); process.exit(2); }
	return SRC.slice(Math.max(0, i - back), i + forth);
};
const evaluate = (src, names, injections = {}) => {
	const keys = Object.keys(injections);
	const body = `${src}\n\nreturn { ${names.join(", ")} };`;
	const fn = new Function(...keys, body);
	return fn(...keys.map((k) => injections[k]));
};

/* ============ 1. 切片：把 1.0.1 R6 那一段（含 1.0.2 就地长出来的 R3/R4/R5）真求值起来 ============ */
const R6 = cut('const ATTACH_TRAY_SURFACE = "composer";', "/* ---- /1.0.1 R6 附件托盘 ---- */", "R6");
const MEDIA = cut("const ASSET_MEDIA_BROKEN_NOTE =", "/* ---- /0.7.0 gallery-action builders ---- */", "MEDIA");
const RAW = (() => {
	const a = SRC.indexOf("const assetRawSrcOf = (file) =>");
	const b = SRC.indexOf("\n", a);
	if (a < 0 || b < 0) { console.error("切片失败：assetRawSrcOf"); process.exit(2); }
	return SRC.slice(a, b);
})();
const ICONS = (() => {
	const a = SRC.indexOf("const KIND_MEDIA_ICON = {");
	const b = SRC.indexOf("};", a);
	if (a < 0 || b < 0) { console.error("切片失败：KIND_MEDIA_ICON"); process.exit(2); }
	return SRC.slice(a, b + 2);
})();
const PATHREF = (() => {
	const a = SRC.indexOf("const assetPathReferenceOf = (path) => {");
	const b = SRC.indexOf("const ASSET_PATH_REF_RAW_NEEDLE =", a);
	if (a < 0 || b < 0) { console.error("切片失败：assetPathReferenceOf"); process.exit(2); }
	return SRC.slice(a, b);
})();
const NEIGHBOR = cut('const ASSET_INSERT_TRAILING = " ";', "function ComfyInputBridge(props) {", "NEIGHBOR");

// 桩 h：只要能把节点树搭出形状（tag / props / kids），够断言卡片与那句提示。
const h = (tag, props, ...kids) => ({ tag, props: props && typeof props === "object" ? props : {}, kids: kids.flat(Infinity) });
// 桩 React：钩子交给【当前这一次渲染】的驱动器（每段换夹具，先把 activeHarness 换掉）。
let activeHarness = null;
const ReactShim = {
	Fragment: "DSHFragment",
	useState: (init) => activeHarness.useState(init),
	useRef: (init) => activeHarness.useRef(init),
	useEffect: (run, deps) => activeHarness.useEffect(run, deps),
	useCallback: (fn) => fn,
};

const media = evaluate(MEDIA, ["ASSET_MEDIA_BROKEN_NOTE", "assetMediaBrokenOf", "assetMediaFallback"], { h, KIND_MEDIA_ICON: { video: "🎬", audio: "♪" } });
const raw = evaluate(RAW, ["assetRawSrcOf"]);
const iconTable = evaluate(ICONS, ["KIND_MEDIA_ICON"]);
const pathRef = evaluate(PATHREF, ["assetPathReferenceOf"]);
const NB = evaluate(NEIGHBOR, [
	"ASSET_INSERT_TRAILING", "assetInsertTextOf", "comfyInputBridgeBox", "comfyInputBridgeSetOf", "comfyInputBridgeGetOf", "comfyInputBridgeDropOf",
	"ASSET_INSERT_NOTE_OK", "assetPathRefInsertOf", "ASSET_INGEST_MAX_HINT_BYTES", "assetIngestMimeAcceptedOf", "assetIngestFilesOf",
	"assetIngestDropWantsOf", "ASSET_TRAY_DROP_SURFACE_ATTR", "trayRootStyleOf", "assetUploadFilterOf", "assetDropTargetInTrayOf", "assetDropHoverActiveOf", "installAssetTrayFileDropGuard",
], { console });

const V = evaluate(R6, [
	"ATTACH_TRAY_SURFACE", "ATTACH_TRAY_ASSET_SURFACE", "ATTACH_TRAY_KINDS", "ATTACH_TRAY_ITEM_CAP", "ATTACH_TRAY_DRAG_DRIFT_MS",
	"ATTACH_TRAY_EMPTY_HINT", "ATTACH_TRAY_INTAKE_MIN_HEIGHT", "ATTACH_TRAY_LS_PREFIX", "ATTACH_TRAY_ROOT_BASE_STYLE",
	"attachTrayRootStyleOf", "attachTrayIntakeRootStyleOf", "attachTrayIntakeHintStyleOf", "attachTrayVisibleOf", "attachTrayDragFlightOf",
	"attachTrayKindOf", "attachTrayItemOf", "attachTrayStorageKeyOf", "attachTraySeqClampOf", "attachTrayLoadOf", "attachTrayMarkOf",
	"attachTrayIntakeOf", "attachTraySentSplitOf", "comfyUserSeqMaxInSnapshotOf", "comfyUserNodeOf", "comfyUserSeqOf",
	"comfySendWatchBox", "comfySendGetOf", "comfySendMarkOf", "comfySendSubscribeOf", "assetDropGuardBox",
	"ComfyAttachTray", "ComfySendWatchTurn",
], {
	console, React: ReactShim, h,
	assetRawSrcOf: raw.assetRawSrcOf,
	assetPathReferenceOf: pathRef.assetPathReferenceOf,
	assetMediaFallback: media.assetMediaFallback,
	assetMediaBrokenOf: media.assetMediaBrokenOf,
	ASSET_MEDIA_BROKEN_NOTE: media.ASSET_MEDIA_BROKEN_NOTE,
	KIND_MEDIA_ICON: iconTable.KIND_MEDIA_ICON,
	readTurnId: (turn) => (typeof turn === "number" ? turn : (turn && typeof turn.turn === "number" ? turn.turn : null)),
	assetPathRefInsertOf: NB.assetPathRefInsertOf,
	assetInsertTextOf: NB.assetInsertTextOf,
	ASSET_INSERT_TRAILING: NB.ASSET_INSERT_TRAILING,
	comfyInputBridgeBox: NB.comfyInputBridgeBox,
	comfyInputBridgeSetOf: NB.comfyInputBridgeSetOf,
	comfyInputBridgeGetOf: NB.comfyInputBridgeGetOf,
	comfyInputBridgeDropOf: NB.comfyInputBridgeDropOf,
	assetIngestFilesOf: NB.assetIngestFilesOf,
	assetIngestDropWantsOf: NB.assetIngestDropWantsOf,
	assetDropTargetInTrayOf: NB.assetDropTargetInTrayOf,
	assetDropHoverActiveOf: NB.assetDropHoverActiveOf,
	installAssetTrayFileDropGuard: NB.installAssetTrayFileDropGuard,
	ASSET_TRAY_DROP_SURFACE_ATTR: NB.ASSET_TRAY_DROP_SURFACE_ATTR,
});

/* ============ 2. 源码级钉子：三条都长在既有的那一格子里，没有另起炉灶 ============ */
section("2. 源码级：新长出来的三枚都在 R6 那一格内，监听种类没有增加");
{
	ok(R6.includes("const attachTrayDragFlightOf ="), "R3 的在飞态折算是一枚【纯函数】（attachTrayDragFlightOf），不是散在 effect 里的 if");
	ok(R6.includes("const ATTACH_TRAY_INTAKE_MIN_HEIGHT ="), "R3 的接收条高度是枚具名常量（不是散在 JSX 里的裸串）");
	ok(R6.includes("const attachTrayIntakeRootStyleOf ="), "R3 的接收条样式是纯函数（样式一律装在 style: 里，家法）");
	ok(R6.includes("const attachTraySentSplitOf ="), "R4 的『哪些赶上这一发』折算是一枚【纯函数】");
	ok(R6.includes("const comfyUserSeqMaxInSnapshotOf ="), "R4 的『这一会话发到第几号』扫描是一枚【纯函数】");
	// 监听器种类是死的：document 捕获相只有 dragenter/dragover/dragleave/drop 四类（1.0.0 t24 起钉死，1.0.2 一枚都不许加）
	eq(countOf(SRC, "installAssetTrayFileDropGuard({"), 1, "全 client 只有【一处】装总闸（两家共用一份监听，1.0.2 没另装一份）");
	const guardWindow = windowOf("doc.addEventListener(kind, handler, true)", 420, 60);
	deepEq(["dragenter", "dragover", "dragleave", "drop"].filter((k) => guardWindow.includes(`"${k}"`)), ["dragenter", "dragover", "dragleave", "drop"], "总闸里就这四类事件（R3 靠的是把已有的信号当心跳，不是加监听）");
	nomatch(guardWindow, /dragend|dragstart|pointermove|pointerdown|mousemove|mouseover/, "总闸那四类旁边没多出 dragend／pointer*／mouse*（裁定：判断『手停没停』只用现成那四类的时间）");
	nomatch(R6, /addEventListener\(/, "附件托盘这一发自己不往 document 上加监听：R3 只吃总闸已有的那四类（新增种类 1.0.0 起就被别家测试钉死）");
	// 空态那行提示常驻渲染（接收面的提示文字与收文件的判点是同一块 DOM）
	ok(R6.includes('const intakeStrip = items.length === 0;'), "渲染层按【有没有卡片】分两态：空态是接收条，有卡片是常驻托盘（同一枚根，不是另加一块）");
	nomatch(R6, /\boutline\s*:/, "R6 整段里没有 outline（描边一律内侧 box-shadow，tests/verify-card-hover-ring.mjs 钉的是全文 0 命中）");
	nomatch(R6, /onDrop:|onDragOver:|onDragEnter:/, "组件里没有 React 系的 drop/dragover 属性：收面只有 document 捕获相那一份（不会有两套时序）");
	ok(R6.includes('settleSentThrough(storeSeq)'), "R4 的即时通道在组件里真接上了（不只是写了一枚没用的判点）");
	ok(R6.includes("comfySendSubscribeOf(comfySendWatchBox"), "R4 保留了回合尾哨兵那条退路（订阅还在，两条路互相当备份）");
	ok(R6.includes("const useConversation ="), "R4 读会话快照走的是 props.useConversation（拿不到就退回哨兵，不红屏）");
}

/* ============ 3. R3：在飞态怎么折算（纯函数，覆盖真机拖拽的六种信号顺序） ============ */
section("3. R3：拖拽在飞态的折算表（保持显示靠这张表，不再靠一次性超时）");
{
	const F = V.attachTrayDragFlightOf;
	const on = (prev) => F(prev, "files-drag-on");
	// 起手：拖起文件就浮现
	eq(on(false).inFlight, true, "拖起文件（files-drag-on）⇒ 在飞 = 空托盘浮现，有个能松手的地方");
	eq(on(false).renew, true, "起手要武装那枚鼠标静止帽");
	// 关键回归：中途帽到期过一次之后，onFilesDrag 不会再报 on（总闸里那个布尔是边沿触发的），
	// 只有收面逐发的 dragover 还在落地 —— 那时手又开始动，必须能重新在场。
	eq(F(F(false, "files-drag-on"), "drift-expired").inFlight, false, "帽到期（手真停了）⇒ 收起");
	eq(F(F(F(false, "files-drag-on"), "drift-expired"), "surface-hot").inFlight, true, "帽到期后【手又开始动】⇒ 重新在场（这一枚就是 1.0.1 中途收起的根因）");
	eq(F(F(F(false, "files-drag-on"), "drift-expired"), "surface-hot").renew, true, "重新在场要重新武装帽");
	// 保持：八发连续心跳期间绝不收起（§7.3 的判点）
	let st = false;
	let dropped = false;
	for (let i = 0; i < 8; i++) {
		const next = F(st, "surface-hot");
		if (next.inFlight !== true) dropped = true;
		st = next.inFlight;
	}
	eq(dropped, false, "连吃 8 发 dragover（真机频率就是这样）中途一次都没收起（R3：不再因超时收）");
	eq(st, true, "八发之后仍在场");
	// 指针在块内外来回穿越：cool 不单独收起，只续帽
	let s2 = on(false);
	s2 = F(s2.inFlight, "surface-cool");
	eq(s2.inFlight, true, "指针离开这一格（cool）≠ 拖拽结束：托盘保持显示");
	eq(s2.renew, true, "cool 也是一发心跳：帽往后推（不然横穿小块会被『手停了』误判）");
	s2 = F(s2.inFlight, "surface-hot");
	eq(s2.inFlight, true, "回到面上（hot）继续在场");
	// 收场：只有这三种能收起
	eq(F(true, "files-drag-off").inFlight, false, "drop / dragleave 且 relatedTarget 为空（带着文件离开整块）⇒ 收起");
	eq(F(true, "files-drag-off").renew, false, "收起不续帽");
	eq(F(true, "drift-expired").inFlight, false, "鼠标停止拖拽（帽到期）⇒ 收起");
	eq(F(true, "drift-expired").renew, false, "到期不续帽（不然永远收不掉）");
	// 脏输入不炸、不无中生有
	eq(F(undefined, "nonsense").inFlight, false, "prev 是 undefined + 认不出的信号 ⇒ 不显示（不无中生有）");
	eq(F(undefined, "nonsense").renew, false, "认不出的信号不续帽");
	eq(F(null, "surface-cool").inFlight, false, "prev 脏 ⇒ cool 也不拉起（只有 hot / on 能拉起）");
	eq(F(true, "surface-cool").inFlight, true, "prev=true 时 cool 保持在场（上面那条的正面）");
	// 超时帽的取值：换成鼠标静止档，且仍在裁定区间内
	ok(V.ATTACH_TRAY_DRAG_DRIFT_MS > 1200, `超时帽已换掉 1200（现值 ${V.ATTACH_TRAY_DRAG_DRIFT_MS}）：R3 根因就是中途收掉托盘`);
	ok(V.ATTACH_TRAY_DRAG_DRIFT_MS > 500 && V.ATTACH_TRAY_DRAG_DRIFT_MS < 5000, `帽仍在裁定区间 500~5000ms 内（现值 ${V.ATTACH_TRAY_DRAG_DRIFT_MS}：比浏览器 dragover 频率大一个量级 = 鼠标静止档）`);
	// 常驻语义没被改坏：有卡片时不看拖拽脸色
	eq(V.attachTrayVisibleOf([], false), false, "空 + 没在拖 ⇒ 不显示（不占布局）");
	eq(V.attachTrayVisibleOf([], true), true, "空 + 在拖 ⇒ 浮现");
	eq(V.attachTrayVisibleOf([{ id: "a" }], false), true, "有卡片 ⇒ 常驻（与 1.0.1 同判点，R3 没动它）");
}

/* ============ 4. R3：接收区真的变大了（算术钉死，且不改常态布局） ============ */
section("4. R3：接收面从『那一行提示』扩成一条能瞄的带（算术）");
{
	const base = V.attachTrayRootStyleOf(false);
	const intake = V.attachTrayIntakeRootStyleOf(false);
	eq(base.minHeight, 0, "常态（有卡片）的最小高度仍是 0：内容自适应，不给对话框上方硬撑一块");
	eq(intake.minHeight, V.ATTACH_TRAY_INTAKE_MIN_HEIGHT, "空托盘在拖时把最小高度抬到具名常量（那一整块都是收面 ⇒ 命中面跟着变大）");
	const px = Number.parseInt(String(V.ATTACH_TRAY_INTAKE_MIN_HEIGHT), 10);
	ok(Number.isFinite(px) && px >= 96 && px <= 220, `接收条高度在合理区间（现值 ${V.ATTACH_TRAY_INTAKE_MIN_HEIGHT}：比一行提示大得多，又不吃掉半屏对话）`);
	ok(px > 40, "接收条明显比『那一行提示』高（现势只有提示那一行能被命中）");
	// 只加不改：接收条 = 常驻样式 + 几处，共用的令牌一个字没动
	for (const k of Object.keys(base)) {
		if (["minHeight", "borderStyle", "justifyContent", "alignItems"].includes(k)) continue;
		eq(intake[k], base[k], `接收条沿用常态的 ${k}（扩大接收区不改布局外观的其余口径）`);
	}
	eq(intake.borderStyle, "dashed", "拖拽进行中才描虚线（与资产托盘空态同一套观感）");
	// 热态只多一层内描边：布局与命中面都不因高亮变化
	const hot = V.attachTrayIntakeRootStyleOf(true);
	const diff = Object.keys(hot).filter((k) => !Object.is(hot[k], intake[k]));
	deepEq(diff, ["boxShadow"], "接收条的热态只多内侧那一圈 box-shadow：尺寸/边框/排布都不动（改布局会跳，跳了命中面就飘）");
	ok(String(hot.boxShadow).includes("inset"), "高亮在【内侧】（外扩 box-shadow 会盖到邻居，1.0.0 t25 那条教训）");
	const hint = V.attachTrayIntakeHintStyleOf();
	eq(hint.textAlign, "center", "接收条里那句提示居中：看得出【这一整块】都能撒，不是只有顶边那行");
	nomatch(JSON.stringify(intake) + JSON.stringify(hint), /outline\s*:/, "接收条与提示都没有 outline（描边一律走 style: 里的 box-shadow）");
	ok(JSON.stringify(intake).includes("--dsh-composer-side-clearance"), "宽度仍用与对话框同源那枚令牌（接收区扩的是【高度/命中面】，不是另起一条宽度算式）");
}

/* ============ 5. 夹具：假 document（只那四类捕获相）+ 假收面根 + 内存 localStorage ============ */
const mkFile = (name, type, size = 8) => ({ name, type, size, arrayBuffer: async () => new Uint8Array(size).fill(7) });
const settle = async (ms = 0) => new Promise((r) => setTimeout(r, ms));

function componentHarness(component, props) {
	const state = [];
	const refs = [];
	const effects = [];
	let si = 0;
	let ri = 0;
	let ei = 0;
	const ctx = {
		useState: (init) => {
			const i = si++;
			if (state.length <= i) state.push({ v: typeof init === "function" ? init() : init });
			return [state[i].v, (next) => { state[i].v = typeof next === "function" ? next(state[i].v) : next; }];
		},
		useRef: (init) => {
			const i = ri++;
			if (refs.length <= i) refs.push({ current: init });
			return refs[i];
		},
		/* 钩子按【次序】配对（与 state/ref 同一档做法）：每一次渲染都在同一位上排一次，
		   所以 effect 不会被重复登记 —— 只有【没跑过】或【依赖变了】的那一枚会在这一轮重跑。
		   （每次渲染都重跑全部 effect 是错的：换会话那一格的复位会把拖拽态凭空抹掉，桩就会假阴性。） */
		useEffect: (run, deps) => {
			const i = ei++;
			if (effects.length <= i) { effects.push({ run, deps, done: false, disposer: null, last: undefined, pendingRun: null, pendingDeps: null }); return; }
			const e = effects[i];
			e.pendingRun = run;
			e.pendingDeps = deps;
		},
		useCallback: (fn) => fn,
	};
	const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
	const drive = (nextProps) => {
		si = 0;
		ri = 0;
		ei = 0;
		activeHarness = ctx;
		const out = component(nextProps === undefined ? props : nextProps);
		activeHarness = null;
		for (const e of effects) {
			if (e.done !== true) {
				e.done = true;
				e.last = e.deps;
				e.disposer = e.run();
				continue;
			}
			if (typeof e.pendingRun === "function" && !sameDeps(e.last, e.pendingDeps)) {
				try { if (e.disposer) e.disposer(); } catch {}
				e.last = e.pendingDeps;
				e.disposer = e.pendingRun();
			}
			e.pendingRun = null;
			e.pendingDeps = null;
		}
		return out;
	};
	const unmount = () => effects.forEach((e) => { try { if (e.disposer) e.disposer(); } catch {} });
	return { drive, state, refs, effects, unmount };
}

const cardsOf = (node) => {
	const acc = [];
	const walk = (n) => {
		if (!n) return;
		if (Array.isArray(n)) { n.forEach(walk); return; }
		if (typeof n !== "object") return;
		if (n.tag && n.props && n.props["data-attach-remove"] !== undefined) acc.push(n);
		(n.kids || []).forEach(walk);
	};
	walk(node);
	return acc;
};
/* 卡片【本体】那一层（挂 data-attach-card 的容器）：item 的 title 在它身上；
   cardsOf() 挑的是右上角那枚 × 按钮，它的 title 是「从托盘里移除这一项」，两者别混。 */
const cardRootsOf = (node) => {
	const acc = [];
	const walk = (n) => {
		if (!n) return;
		if (Array.isArray(n)) { n.forEach(walk); return; }
		if (typeof n !== "object") return;
		if (n.tag && n.props && n.props["data-attach-card"] !== undefined) acc.push(n);
		(n.kids || []).forEach(walk);
	};
	walk(node);
	return acc;
};
const textOf = (node) => {
	let t = "";
	const walk = (n) => {
		if (n === null || n === undefined) return;
		if (typeof n === "string" || typeof n === "number") { t += String(n); return; }
		if (Array.isArray(n)) { n.forEach(walk); return; }
		if (typeof n === "object" && Array.isArray(n.kids)) n.kids.forEach(walk);
	};
	walk(node);
	return t;
};

/* 一次夹具一具假 document：换夹具时组件的卸载会把主人摘掉、监听摘干净，下一夹具重装一份新的。 */
function makeFixture(sid, opts = {}) {
	const mem = new Map();
	/* 预置一份托盘记忆：R4 的「混合那一档」要看两张出生基准不同的卡片同时在盘上。 */
	if (opts.seed) for (const k of Object.keys(opts.seed)) mem.set(k, JSON.stringify(opts.seed[k]));
	const storage = {
		getItem: (k) => (mem.has(k) ? mem.get(k) : null),
		setItem: (k, v) => { mem.set(k, String(v)); },
		removeItem: (k) => { mem.delete(k); },
		key: (i) => { const ks = Array.from(mem.keys()); return i < ks.length ? ks[i] : null; },
		get length() { return mem.size; },
	};
	const log = { inserts: [], setDrafts: [], submits: 0, draft: "", revoked: [], posted: [] };
	const actions = {
		captureInsertion: () => ({ draftRev: 1, selectionStart: log.draft.length, selectionEnd: log.draft.length }),
		insertText: (text) => { log.inserts.push(text); log.draft += text; return true; },
		setDraft: (text) => { log.setDrafts.push(text); log.draft = text; return true; },
		submit: () => { log.submits += 1; return true; },
	};
	const rootComposer = {
		__self: true,
		contains: (t) => t === rootComposer || (t && t.__inside === rootComposer) === true,
		getAttribute: (n) => (n === "data-asset-drop-surface" ? "composer" : null),
		setAttribute: () => {},
	};
	const outside = { __inside: null, contains: () => false, getAttribute: () => null };
	const listeners = new Map();
	const doc = {
		addEventListener: (kind, fn, capture) => {
			if (!listeners.has(kind)) listeners.set(kind, []);
			listeners.get(kind).push({ fn, capture: capture === true });
		},
		removeEventListener: (kind, fn) => {
			const arr = listeners.get(kind) || [];
			const i = arr.findIndex((x) => x.fn === fn);
			if (i >= 0) arr.splice(i, 1);
			if (arr.length === 0) listeners.delete(kind);
		},
		querySelectorAll: (sel) => (sel === "[data-asset-drop-surface]" ? [rootComposer] : []),
		querySelector: (sel) => (sel === "[data-asset-drop-surface]" ? rootComposer : null),
	};
	const dispatch = (kind, ev) => (listeners.get(kind) || []).slice().forEach((x) => x.fn(ev));
	const ev = (kind, target, files, related) => ({
		type: kind,
		target,
		relatedTarget: related === undefined ? null : related,
		dataTransfer: { types: ["Files"], files: files || [], dropEffect: "copy", getData: () => "", setData: () => {} },
		preventDefault() {},
		stopPropagation() {},
	});
	const urlCreateOriginal = globalThis.URL.createObjectURL;
	const urlRevokeOriginal = globalThis.URL.revokeObjectURL;
	globalThis.window = { localStorage: storage };
	globalThis.document = doc;
	globalThis.__DSH_HOST_PATHS__ = { pathFor: (f) => `D:\\dl\\${f.name}` };
	globalThis.URL.createObjectURL = (f) => `blob:${f.name}`;
	globalThis.URL.revokeObjectURL = (u) => { log.revoked.push(u); };
	const fetchOriginal = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		log.posted.push(String(url));
		return { ok: true, status: 200, json: async () => ({ ok: true, path: "assets/v1/input/a.png", sha256: "0".repeat(64), note: "原图已收下（字节未改）" }) };
	};
	const props = (extra = {}) => ({
		sessionId: sid,
		inputActions: actions,
		input: { draft: log.draft, draftRev: 1 },
		...extra,
	});
	const dispose = () => {
		delete globalThis.window;
		delete globalThis.document;
		delete globalThis.__DSH_HOST_PATHS__;
		if (urlCreateOriginal) globalThis.URL.createObjectURL = urlCreateOriginal; else delete globalThis.URL.createObjectURL;
		if (urlRevokeOriginal) globalThis.URL.revokeObjectURL = urlRevokeOriginal; else delete globalThis.URL.revokeObjectURL;
		if (fetchOriginal) globalThis.fetch = fetchOriginal; else delete globalThis.fetch;
	};
	return { sid, mem, storage, log, actions, doc, dispatch, ev, rootComposer, outside, props, dispose, listeners };
}

/* ============ 6. R3 组件层：浮现 → 保持 → 停手才收 → 再动又回来 → 收下后常驻 ============ */
section("6. R3 组件层：拖拽命中时托盘保持显示，直到离开接收区／拖拽结束／鼠标停止");
{
	const fx = makeFixture("sR3");
	const h3 = componentHarness(V.ComfyAttachTray, fx.props());
	let r = h3.drive();
	eq(r, null, "空托盘 + 没在拖 ⇒ 渲染 null（不占布局，1.0.1 那条照旧）");
	deepEq(Array.from(fx.listeners.keys()).sort(), ["dragenter", "dragleave", "dragover", "drop"], "R3 之后 document 上仍然【只有这四类】监听（没加 dragend／pointer*／mouse* 来判断手停没停）");
	deepEq(Array.from(fx.listeners.values()).map((arr) => arr.length).sort(), [1, 1, 1, 1], "每类各一枚：两家共用总闸，附件托盘这一发没有多装一份");
	eq(Array.from(fx.listeners.values()).every((arr) => arr.every((x) => x.capture === true)), true, "四类都在捕获相（先于宿主拦下文件，1.0.0 t24 语义）");
	// ① 拖起文件：落在接收面【外】也先浮现（得有个能松手的地方）
	fx.dispatch("dragenter", fx.ev("dragenter", fx.outside, []));
	r = h3.drive();
	ok(r !== null, "拖起文件那一刻托盘浮现（空壳也显示）");
	eq(r.props["data-attach-empty"], "true", "空态标记（那一格是接收条，不是卡片列表）");
	eq(r.props["data-attach-hot"], "false", "落在接收面外 ⇒ 不点亮高亮");
	eq(r.props.style.minHeight, V.ATTACH_TRAY_INTAKE_MIN_HEIGHT, "空态这一格就是那条加高的接收带（命中面不再只有提示那一行）");
	const coldStyle = r.props.style;
	// ② 八发连续 dragover 落在面上：中途绝不收起
	for (let i = 0; i < 8; i++) fx.dispatch("dragover", fx.ev("dragover", fx.rootComposer, []));
	r = h3.drive();
	ok(r !== null, "连吃 8 发 dragover 之后还在场（R3：不再因超时收掉）");
	eq(r.props["data-attach-hot"], "true", "落在面上 ⇒ 高亮");
	const hotStyle = r.props.style;
	deepEq(Object.keys(hotStyle).filter((k) => !(k in coldStyle)), ["boxShadow"], "热态只多一枚 boxShadow 键（不是换了一套布局键）");
	deepEq(Object.keys(coldStyle).filter((k) => !(k in hotStyle)), [], "冷态没有键在热态里消失：高亮是加法，不是替换");
	deepEq(Object.keys(hotStyle).filter((k) => !Object.is(hotStyle[k], coldStyle[k])), ["boxShadow"], "热态只多内侧一圈 box-shadow：布局一个字没改");
	// ③ 指针离开这一格（dragleave 但 relatedTarget 非空 = 只是离开这块 DOM）≠ 拖拽结束
	fx.dispatch("dragleave", fx.ev("dragleave", fx.rootComposer, [], fx.outside));
	r = h3.drive();
	ok(r !== null, "指针离开这一格不等于收起：手还拖着，托盘保持显示（行为变化，裁定 N-5 写明）");
	eq(r.props["data-attach-hot"], "false", "高亮熄了（提示还在，位置一个字没动）");
	eq(r.props.style.minHeight, V.ATTACH_TRAY_INTAKE_MIN_HEIGHT, "冷下来之后那一格还留着接收带（否则文件无处可撒）");
	// ④ 心跳续帽：跨过旧值 1200ms 的两半，中间再补一发 ⇒ 还在场
	await settle(Math.max(300, V.ATTACH_TRAY_DRAG_DRIFT_MS - 1300));
	fx.dispatch("dragover", fx.ev("dragover", fx.outside, []));
	await settle(Math.max(300, V.ATTACH_TRAY_DRAG_DRIFT_MS - 1300));
	r = h3.drive();
	ok(r !== null, `合计 ${2 * Math.max(300, V.ATTACH_TRAY_DRAG_DRIFT_MS - 1300)}ms 期间手还在动 ⇒ 不收起（旧实现早在 1200ms 就收掉了）`);
	// ⑤ 手停下来 ⇒ 静止帽到期才收起
	await settle(V.ATTACH_TRAY_DRAG_DRIFT_MS + 400);
	r = h3.drive();
	eq(r, null, "指针停止拖拽（静止帽到期）⇒ 空托盘收起（不常驻）");
	// ⑥ 帽到期之后手又开始动 ⇒ 重新在场（R3 的根因钉子：files-drag-on 是边沿触发，不会再来一次）
	fx.dispatch("dragover", fx.ev("dragover", fx.rootComposer, []));
	r = h3.drive();
	ok(r !== null, "帽到期后手又开始动 ⇒ 重新浮现（只有收面逐发的心跳能把它拉起）");
	// ⑦ 带着文件离开整块接收区（dragleave 且 relatedTarget 为空）⇒ 收起
	fx.dispatch("dragleave", fx.ev("dragleave", fx.rootComposer, [], null));
	r = h3.drive();
	eq(r, null, "带着文件离开整块接收区 ⇒ 收起（这一发才是真的『离开接收区』）");
	// ⑧ 松手收下文件 ⇒ 卡片常驻，之后任何拖拽脸色都不再决定显示
	fx.dispatch("drop", fx.ev("drop", fx.rootComposer, [mkFile("a.png", "image/png")]));
	await settle(60);
	r = h3.drive();
	ok(r !== null, "收下文件之后托盘常驻");
	eq(cardsOf(r).length, 1, "一张卡片");
	fx.dispatch("dragleave", fx.ev("dragleave", fx.rootComposer, [], null));
	r = h3.drive();
	ok(r !== null && cardsOf(r).length === 1, "有卡片时常驻：拖拽信号不再决定显示（1.0.1 那条常驻语义没被改坏）");
	deepEq(Array.from(fx.listeners.keys()).sort(), ["dragenter", "dragleave", "dragover", "drop"], "整段拖完监听种类仍是这四类（没有临时加、也没有漏摘）");
	h3.unmount();
	fx.dispose();
}

/* ============ 7. R4 纯函数：哪些赶上这一发 + 快照里扫到第几号 ============ */
section("7. R4：『只清赶上这一发的』与『这一会话发到第几号』两张判点");
{
	const split = V.attachTraySentSplitOf;
	// addedSeq 是【出生基准】：入库那批记的是收下那一刻的 max(baseline, 已知水位)。
	// ⇒ 出生基准 >= 这一发 ⇒ 之后才拖进来的，必须留着；< 这一发 ⇒ 赶上这一发了，清。
	deepEq(split([{ addedSeq: 0 }, { addedSeq: 9 }], 9).pending.map((i) => i.addedSeq), [9], "seq 0 那批是『没见过发送』⇒ 赶上第 9 发，清掉；第 9 发之后拖进来的留着");
	eq(split([{ addedSeq: 0 }], 9).sent.length, 1, "seq 0 那一批被这次清掉（1.0.1 的无条件清空语义仍成立）");
	deepEq(split([{ addedSeq: 12 }], 9), { sent: [], pending: [{ addedSeq: 12 }] }, "全部都在这一发之后 ⇒ 一张都不清（发送后又拖进来的那几项留着）");
	deepEq(split([{ addedSeq: 3 }, { addedSeq: 5 }], 9).pending, [], "全部赶上这一发 ⇒ pending 空（走『托盘清空』那句回执，与 1.0.1 同款）");
	deepEq(split([], 9), { sent: [], pending: [] }, "空托盘 ⇒ 两头都空（不报错、不空写一次）");
	deepEq(split([{ addedSeq: 3 }, null, undefined, { addedSeq: "7x" }, { addedSeq: -5 }], 9).pending, [], "脏项按 seq 0（=没见过发送）处理：归进 sent 一起清掉（顺带从托盘里消失），不抛也不留成隐患");
	eq(split([{ addedSeq: 3 }, null, { addedSeq: "7x" }], 9).sent.length, 3, "脏项照样进 sent：读盘读回来的旧记忆里可能有这种形状，绝不因为脏项卡住清空");
	eq(split(null, 9).sent.length, 0, "items 交 null ⇒ 不抛");
	eq(split([{ addedSeq: 3 }], null).sent.length, 0, "seq 交非数字 ⇒ 什么都不清（宁可不判，也不误删卡片）");
	eq(split([{ addedSeq: 3, thumbObjectUrl: "blob:a" }], 9).sent.length, 1, "带把手的那张也被算进 sent（撤销只对这批发，见组件层）");
	// 扫描：宿主源码拿不到，只按本机实测过的四档形状 duck-type；读不到一律交 0（0 = 不标记 = 不清）
	const max = V.comfyUserSeqMaxInSnapshotOf;
	const snapMap = { nodes: new Map([["k1", { kind: "user", data: { seq: 11 } }], ["k2", { kind: "assistant", data: { seq: 99 } }], ["k3", { kind: "steering", data: { seq: 9 } }], ["k4", { kind: "context", data: { seq: 40 } }]]) };
	eq(max(snapMap, "sA"), 11, "形状①nodes 可枚值：只认 user/steering，取最大（assistant/context 再大也不算发送）");
	const snapKeys = { nodes: { keys: () => ["k1", "k2"], get: (k) => (k === "k1" ? { kind: "user", data: { seq: 7 } } : { kind: "assistant", data: { seq: 8 } }) } };
	eq(max(snapKeys, "sA"), 7, "形状②nodes 只给 keys()+get()：照样扫得到");
	const snapOrder = { order: ["k1", "k2"], nodes: { get: (k) => (k === "k1" ? { kind: "steering", data: { seq: 5 } } : { kind: "user", data: { seq: 6 } }) } };
	eq(max(snapOrder, "sA"), 6, "形状③snapshot.order + nodes.get()：扫得到");
	const snapTurns = { timeline: { turnOrder: [3, 4] }, locations: { getTurn: (t) => (t === 4 ? ["k1", "k2"] : []) }, nodes: { get: (k) => (k === "k1" ? { kind: "user", data: { seq: 21 } } : { kind: "assistant", data: { seq: 22 } }) } };
	eq(max(snapTurns, "sA"), 21, "形状④timeline.turnOrder + locations.getTurn()：扫得到（这一档看不见正飞的那一回合，是退路里的退路）");
	const snapNested = { chat: snapMap };
	eq(max(snapNested, "sA"), 11, "形状⑤快照套在 snapshot.chat 里：往里再钻一层（只一层，不无界递归）");
	const snapOwned = { nodes: new Map([["a", { kind: "user", data: { seq: 30 }, sessionId: "sB" }], ["b", { kind: "user", data: { seq: 12 }, sessionId: "sA" }], ["c", { kind: "user", data: { seq: 40, sessionId: "sB" } }]]) };
	eq(max(snapOwned, "sA"), 12, "节点自己声明了别的会话 ⇒ 跳过（切会话的那几秒里不被邻居的发送误清）");
	eq(max(snapMap, ""), 11, "会话 id 为空 ⇒ 不过滤（组件在 sessionId===\"\" 时本来就不跑这一路）");
	eq(max(null, "sA"), 0, "交 null ⇒ 0（读不到 ⇒ 什么都不清）");
	eq(max({}, "sA"), 0, "形状认不出 ⇒ 0（绝不拿 0 之外的数去猜）");
	eq(max({ nodes: { get: () => null } }, "sA"), 0, "nodes 只有 get()、不能枚举 ⇒ 0（不猜）");
	eq(max(snapMap, "sA") > 0, true, "扫描真能拿到发送号（R4 即时通道的地基：不等回合关掉）");
}

/* ============ 8. R4 组件层：点发送的那一刻清空，之后拖进来的留着，失败不误清 ============ */
section("8. R4 组件层：发送当刻清空已发送项（未发送的留着、失败不误清、幂等）");
{
	const fx = makeFixture("sR4");
	// 会话快照桩：宿主把会话作用域的标准 props（useConversation）端给 dock；这里用同一枚选择器口径。
	let snap = { nodes: new Map() };
	/* 真实 React：effect 里 setState ⇒ 紧接着再来一屏。桩里补这一屏（第一屏让 effect 落地，第二屏读落地后的状态），
	   否则「发送当刻」那一条会读到 effect 之前的旧状态，假阴性。 */
	const driveSend = (snapshotNow) => {
		const p = { ...fx.props(), useConversation: (selector) => selector(snapshotNow) };
		h4.drive(p);
		return h4.drive(p);
	};
	const h4 = componentHarness(V.ComfyAttachTray, fx.props({ useConversation: (selector) => selector(snap) }));
	let r = h4.drive();
	eq(r, null, "起手空托盘");
	// ① 拖进一张图片（此刻还没发过任何东西 ⇒ 出生基准 0）
	fx.dispatch("drop", fx.ev("drop", fx.rootComposer, [mkFile("a.png", "image/png")]));
	await settle(80);
	r = h4.drive();
	eq(cardsOf(r).length, 1, "拖进来一张卡片（出生基准 = 当时已知水位 0）");
	deepEq(fx.log.posted, ["/comfyui/assets/ingest"], "图片走的是既有那条入库路由（R4 没另起上传路）");
	// ② 点发送：chat 里出现更大的一条 user 节点 —— 卡片在【同一屏】就没了，不等回合关掉
	snap = { nodes: new Map([["k1", { kind: "user", data: { seq: 11 } }]]) };
	r = driveSend(snap);
	eq(cardsOf(r).length, 0, "发送当刻卡片就没了（回合还开着、turnTail 哨兵还没长出来 —— 这就是 R4 要修的）");
	eq(fx.log.submits, 0, "托盘自己从不 submit：发送是宿主那一条路，我们只是看见了它（eq(log.submits,0) 的 1.0.1 契约照旧）");
	deepEq(fx.log.revoked, ["blob:a.png"], "被清那张的 objectURL 撤销了（不泄把手）");
	const written = JSON.parse(fx.mem.get(V.attachTrayStorageKeyOf("sR4")) || "{}");
	eq(written.baselineSeq, 11, "水位【先落地】再清卡片（OBS-02：刷新后不会把已发的读成没发）");
	// ③ 发送之后又拖进来的一项：留着
	fx.dispatch("drop", fx.ev("drop", fx.rootComposer, [mkFile("b.mp3", "audio/mpeg")]));
	await settle(80);
	r = driveSend(snap);
	eq(cardsOf(r).length, 1, "发送之后拖进来的那一项留在托盘里（现势是无条件清空，把这一项也抹了）");
	eq(textOf(r).includes("托盘收下 1 项"), true, "这一屏端的是入库那一条回执（1.0.1 语义：入库那一下会换掉回执行，不是 R4 改的）");
	// ④ 快照没变（= 那一发没真发出去／被取消／重复投递）⇒ 什么都不清
	r = driveSend(snap);
	eq(cardsOf(r).length, 1, "同一发重复投递 ⇒ 幂等：不再清、不再写（seq 不超过已知基准就早退）");
	// ⑤ 发送失败／取消（chat 里没有更大的一条 user 节点）⇒ 不误清
	const failed = { nodes: new Map([["k1", { kind: "user", data: { seq: 11 } }], ["k2", { kind: "assistant", data: { seq: 12 } }], ["k3", { kind: "context", data: { seq: 13 } }]]) };
	r = driveSend(failed);
	eq(cardsOf(r).length, 1, "回话/上下文不算发送 ⇒ 卡片留着（发送失败或被取消时不误清）");
	// ⑥ 真又发了一发 ⇒ 这一发之后出生那张也清掉
	const snap2 = { nodes: new Map([["k1", { kind: "user", data: { seq: 11 } }], ["k2", { kind: "user", data: { seq: 30 } }]]) };
	r = driveSend(snap2);
	eq(cardsOf(r).length, 0, "又发了一发 ⇒ 上一发之后拖进来的那一张也赶上这一发，清掉");
	eq(JSON.parse(fx.mem.get(V.attachTrayStorageKeyOf("sR4")) || "{}").baselineSeq, 30, "水位跟着推到 30");
	deepEq(fx.log.revoked, ["blob:a.png", "blob:b.mp3"], "两次各自只撤销真被清的那几张");
	// 先把这一具夹具摘干净：总闸盒子（assetDropGuardBox）是这一格共用的，上一具没卸载就不会重装到新 document 上
	h4.unmount();
	fx.dispose();
	// ⑦ 退路：宿主没把 useConversation 端给这一格时，回合尾哨兵那条老路照旧能清
	const fx2 = makeFixture("sR4fb");
	const h4b = componentHarness(V.ComfyAttachTray, fx2.props());
	let r2 = h4b.drive();
	fx2.dispatch("drop", fx2.ev("drop", fx2.rootComposer, [mkFile("c.png", "image/png")]));
	await settle(80);
	r2 = h4b.drive();
	eq(cardsOf(r2).length, 1, "退路夹具：卡片在场（这一发没有 useConversation）");
	const turnSnap = { nodes: { get: (k) => ({ k1: { kind: "user", data: { seq: 12 } } }[k]) }, locations: { getTurn: (t) => (t === 7 ? ["k1"] : null) } };
	const watch = componentHarness(V.ComfySendWatchTurn, { sessionId: "sR4fb", turn: 7, useChat: (sel) => sel(turnSnap) });
	eq(watch.drive(), null, "哨兵不出图（它是监听器）");
	eq(V.comfySendGetOf(V.comfySendWatchBox, "sR4fb"), 12, "哨兵把回合尾的 user seq 记进盒子（1.0.1 那条路一个字没改）");
	r2 = h4b.drive();
	eq(cardsOf(r2).length, 0, "没有 useConversation ⇒ 清空退回回合尾哨兵那条老路（回合关掉那一刻，晚于发送当刻）");
	eq(JSON.parse(fx2.mem.get(V.attachTrayStorageKeyOf("sR4fb"))).baselineSeq, 12, "老路也写水位（两条路共用同一段落地）");
	watch.unmount();
	h4b.unmount();
	fx2.dispose();
	// ⑧ 会话快照读不出形状 ⇒ 交 0 ⇒ 什么都不清（宁可不判，也不误删）
	const fx3 = makeFixture("sR4junk");
	const h4c = componentHarness(V.ComfyAttachTray, fx3.props({ useConversation: (selector) => selector({ mystery: 1 }) }));
	let r3 = h4c.drive();
	fx3.dispatch("drop", fx3.ev("drop", fx3.rootComposer, [mkFile("d.png", "image/png")]));
	await settle(80);
	r3 = h4c.drive({ ...fx3.props(), useConversation: (selector) => selector({ mystery: 1 }) });
	eq(cardsOf(r3).length, 1, "快照形状认不出 ⇒ 交 0、什么都不清（不猜发送号）");
	h4c.unmount();
	fx3.dispose();

	// ⑨ 混合那一档：同一次发送只清【出生基准更早】的那批，另一张留着（R4 不是「整盘清空」的另一种写法）
	//    预置记忆：两张卡片分别出生在第 5 号、第 30 号那次发送之后，那份记忆没记下发送号（baselineSeq: 0）。
	const mixKey = V.attachTrayStorageKeyOf("sR4mix");
	const mixSeed = {
		v: 1, baselineSeq: 0, at: Date.now(),
		items: [
			{ id: "old5", name: "old.png", kind: "image", storePath: "assets/v1/input/old.png", originPath: "D:\\dl\\old.png", ref: '@"D:\\dl\\old.png"', refState: "inserted", note: "", size: 3, addedSeq: 5, thumbObjectUrl: "" },
			{ id: "new30", name: "new.png", kind: "image", storePath: "assets/v1/input/new.png", originPath: "D:\\dl\\new.png", ref: '@"D:\\dl\\new.png"', refState: "inserted", note: "", size: 3, addedSeq: 30, thumbObjectUrl: "" },
		],
	};
	const fx5 = makeFixture("sR4mix", { seed: { [mixKey]: mixSeed } });
	const mixProps = { ...fx5.props(), useConversation: (selector) => selector({ nodes: new Map([["k", { kind: "user", data: { seq: 30 } }]]) }) };
	const h5b = componentHarness(V.ComfyAttachTray, mixProps);
	h5b.drive();
	let r5 = h5b.drive(mixProps);
	eq(cardsOf(r5).length, 1, "同一发只清得了该清的那一张：两张在盘上、清掉的是一张");
	const keptCards = cardRootsOf(r5);
	eq(keptCards.length, 1, "卡片层也只剩一张");
	eq(keptCards[0] && keptCards[0].props["data-attach-card"], "new30", "留下的正是出生基准不比这一发旧的那一张（清掉的是 old5）");
	eq(textOf(r5).includes("已发送：这 1 项已发出，后面拖进来的仍留在托盘里"), true, "混合那档的回执两头都说清：清了 1 项、留下那张为什么留");
	const storedMix = JSON.parse(fx5.mem.get(mixKey) || "{}");
	eq(storedMix.baselineSeq, 30, "水位照样推到这一发（先落地再清卡片）");
	eq(storedMix.items && storedMix.items.length, 1, "记忆里也只剩那一张：清掉那张不留在盘上等刷新");
	h5b.unmount();
	fx5.dispose();
	fx.dispose();
}

/* ============ 9. R5：卡片上不再印机制话术（引用进对话框的行为一个字没动） ============ */
section("9. R5：非图/音/视频卡片不再显示 debug 文案；音/视频的真实 note 不误删");
{
	const DEBUG_OTHER = "这一项不是图／音／视频，【不入资产库】：这里只把引用放进对话框。";
	const DEBUG_AV = "【不入资产库】（服务端「收下」那条路只认图片；入库另开版本）";
	nomatch(SRC, /这一项不是图／音／视频/, "R5 那句 debug 文案在 client/index.js 里【一处都不剩】");
	eq(countOf(SRC, DEBUG_OTHER), 0, "整串 debug 文案（非三类那枚）计数为 0");
	eq(countOf(SRC, DEBUG_AV), 0, "音视频那枚机制话术（服务端只认图片）也从卡片上撤掉了");
	eq(countOf(SRC, "不入资产库"), 1, "「不入资产库」这串在 client/index.js 里只剩一处");
	ok(SRC.includes("卡片上不再印「不是图／音／视频」「不入资产库」"), "那唯一一处是解释 R5 撤掉了什么的【代码注释】，不是卡片上的串");
	// note 构造：三类各一枚，引用照写
	const ingestStub = async (files) => ({ ok: true, outcomes: files.map(() => ({ ok: true, path: "assets/v1/input/a.png", note: "原图已收下（字节未改）" })), note: "" });
	const insertCalls = [];
	const ins = (ref) => { insertCalls.push(ref); return { ok: true, reason: "ok", text: ref, note: "" }; };
	const acts = { captureInsertion: () => ({ draftRev: 1, selectionStart: 0, selectionEnd: 0 }), insertText: () => true, setDraft: () => true, submit: () => true };
	const got = await V.attachTrayIntakeOf([mkFile("a.png", "image/png"), mkFile("b.mp3", "audio/mpeg"), mkFile("c.mp4", "video/mp4"), mkFile("d.txt", "text/plain"), mkFile("e.pdf", "application/pdf")], {
		sessionId: "s5", actions: acts, ingest: ingestStub, insertOf: ins, pathBridge: { pathFor: (f) => `D:\\dl\\${f.name}` }, baselineSeq: 4, urlFactory: (f) => `blob:${f.name}`,
	});
	eq(got.items.length, 5, "五类都有卡片（R5 只改文案，不改『要不要收』）");
	deepEq(insertCalls, ['@"D:\\dl\\a.png"', '@"D:\\dl\\b.mp3"', '@"D:\\dl\\c.mp4"', '@"D:\\dl\\d.txt"', '@"D:\\dl\\e.pdf"'], "引用进对话框的行为一个字没动：五类各写一条 @ 引用");
	eq(got.items[0].note, "", "图片入库成功 ⇒ 不啰嗦（这一句与 1.0.1 相同）");
	eq(got.items[1].note, "已放进对话框（这一项没有入库）。", "音频：留下的是用户看得懂的那句（裁定 N-7：留一句事实，不留机制话术）");
	eq(got.items[2].note, "已放进对话框（这一项没有入库）。", "视频：同一句（音视频同一条路，不误删真实 note）");
	eq(got.items[3].note, "已放进对话框的 @ 引用。", "非三类：只说引用进了对话框这件事");
	eq(got.items[4].note, "已放进对话框的 @ 引用。", "另一种非三类：同一句（不按扩展名分叉，卡片上不摆分类术语）");
	ok(got.items[1].note.length > 0 && got.items[3].note.length > 0, "两处都不是空串：卡片上仍有一行可读的话（不静默）");
	ok(got.items[1].note.length <= 320 && got.items[3].note.length <= 320, "新话术仍在 note 帽（320）内");
	nomatch(got.items[1].note, /不入资产库|不是图／音／视频|服务端/, "音视频那句里没有机制词（不入资产库／分类术语／服务端）");
	nomatch(got.items[3].note, /不入资产库|不是图／音／视频|服务端/, "非三类那句里没有机制词");
	eq(got.items[1].refState, "inserted", "引用档位照旧 inserted（R5 没碰引用链路）");
	eq(got.items[3].kind, "file", "非三类的 kind 判定不变（R5 只动文案）");
	match(got.summary, "托盘收下 5 项", "总回执不变（入库几项、写了几条引用都说）");
	// 失败路径的话术一个字没动：那几枚是「把没做成的事说清」，不是 debug 文案
	const failActs = { captureInsertion: () => ({ draftRev: 1, selectionStart: 0, selectionEnd: 0 }), insertText: () => true, setDraft: () => true, submit: () => true };
	const bad = await V.attachTrayIntakeOf([mkFile("x.png", "image/png")], { sessionId: "s5", actions: failActs, ingest: async () => ({ ok: false, outcomes: [{ ok: false, reason: "不支持的类型" }], note: "这一发服务端没收" }), insertOf: ins, pathBridge: null, baselineSeq: 4 });
	match(bad.items[0].note, "没有入资产库", "图片上传失败那句【保留】（它说的是没做成的事，不是机制话术）");
	eq(bad.items[0].refState, "none", "失败时引用档位仍是 none（不假称写好了）");
	match(bad.items[0].note, "造不出能用的路径引用", "失败那句照样把下一步说清");
	// 组件层：渲染出来的卡片上看不见 debug 串，新那句在
	const fx = makeFixture("sR5");
	const h5 = componentHarness(V.ComfyAttachTray, fx.props());
	let r = h5.drive();
	fx.dispatch("drop", fx.ev("drop", fx.rootComposer, [mkFile("song.mp3", "audio/mpeg"), mkFile("notes.txt", "text/plain"), mkFile("clip.mp4", "video/mp4")]));
	await settle(80);
	r = h5.drive();
	const cards = cardRootsOf(r);
	eq(cards.length, 3, "音/视频/文本三张卡片都在（R5 不移除卡片，只换文案）");
	const body = textOf(r);
	nomatch(body, /这一项不是图／音／视频/, "渲染出的卡片文字里没有那句 debug 文案（R5 的验收判点）");
	eq(countOf(body, "不入资产库"), 0, "整屏卡片文字里一次都不出现「不入资产库」");
	eq(countOf(body, "已放进对话框（这一项没有入库）。"), 2, "音与视频各端那一句（真实 note 未被误删）");
	eq(countOf(body, "已放进对话框的 @ 引用。"), 1, "文本卡片端引用那句");
	ok(cards.every((c) => String(c.props.title).includes("已放进对话框")), "卡片 title（悬停可读）里也是同一句，不藏 debug 串：" + JSON.stringify(cards.map((c) => c && c.props.title)));
	nomatch(cards.map((c) => String(c.props.title)).join("|"), /这一项不是图／音／视频|不入资产库/, "title 里也不塞机制话术（悬停看得见，同样算用户可见面）");
	deepEq(fx.log.posted, [], "音视频与非三类仍不入库：这一拖一次资产库都没敲（R5 只换文案，没顺手加上传）");
	h5.unmount();
	fx.dispose();
}

/* ============ 10. 结果 ============ */
console.log(`\n合计：${checks} 枚断言，失败 ${fails} 枚`);
if (fails > 0) {
	console.log("\n\x1b[31mFAILED —— 1.0.2 R3/R4/R5 附件托盘有没钉住的改动。\x1b[0m");
	process.exit(1);
}
console.log("\x1b[32mALL PASS — 1.0.2 R3/R4/R5 钉住了：拖拽时托盘保持显示且接收区扩成一条带、发送当刻只清赶上这一发的、卡片上不再印机制话术。\x1b[0m");
console.log([
	"",
	"这套桩钉得住的：在飞态那张折算表（含『中途帽到期后手又开始动』那一格 = 1.0.1 的根因）、接收带的高度算术与热态只多 box-shadow、",
	"发送号扫描认四档快照形状 + 会话过滤、只清 addedSeq < 这一发的那批、幂等早退、失败不误清、水位先落地、把手只撤真被清的、",
	"debug 文案在源码/构造/渲染三处都绝迹而失败话术照留。",
	"桩钉不住、要真机确认的：",
	"  1) 真浏览器的拖拽频率与「鼠标静止」合不合手（帽是 2500ms 那档，每发信号续一次；桩里钉的是信号序列与帽区间）。",
	"  2) 接收带真把 composer 那一格顶高多少、与输入框接得顺不顺（桩只钉样式字面量与同源令牌）。",
	"  3) 宿主是否真把 useConversation 端给 conversation.input.dock 这一格、那份快照里能否枚举到 user 节点（两档都读不到 ⇒ 交 0，清空退回回合尾哨兵那条老路）。",
	"  4) 发送当刻【同一屏】卡片是否就没了（宿主渲染时机），以及发送失败/取消时那一发是否真的不产生更大的 user 节点。",
].join("\n"));
