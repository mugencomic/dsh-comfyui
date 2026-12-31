#!/usr/bin/env node
/* tests/verify-1.0.1-attach.mjs — dsh-comfyui v1.0.1 需求⑥（T4）：对话框上方的附件托盘
   钉的是【客户端一侧】：挂载与接线（源码结构钉）+ 把模块级纯函数与组件真求值跑起来（桩宿主）。
   切片求值的家法同 tests/verify-1.0.1-client.mjs / verify-1.0.0-assets-followup.mjs：
   从 client/index.js 里切出连续一段源码，new Function 注入 React/h/邻域纯函数，真跑判点本体，
   不重写一份判点（重写就会漂）。

   这一发能证到的：
     · 席位注册：conversation.input.dock 上那条附件托盘席位、顺序落在桥接(5)与宿主排队区(20)之间；
       conversation.chat.turnTail 上那枚不出图的发送哨兵；资产托盘那侧改挂同一个计数盒子（document 上仍只一份监听）。
     · 收面分流：拖拽总闸按【被命中那一块】的 data-asset-drop-surface 值分发，两块收面不双收；
       「有文件正在被拖」是与块无关的第三路信号（空托盘靠它浮现）。
     · 收下这一批：只有 image 调既有 POST /comfyui/assets/ingest；audio/video 与非三类【不上传】，
       只把 @引用 写进对话框；引用写不进去 ⇒ 卡片留着 + 说清，绝不静默丢文件；任何一路都不 submit。
     · 记忆：按 sessionId 读写 localStorage，脏数据/版本不符/超长一律当没有；objectURL 绝不落盘。
     · 对话框里那条 @ 引用：只摘第一条命中，短路径不许咬长路径，顺手吃掉插入时带的尾随空格。
     · 组件真渲染（桩 React）：空态 null、文件正在被拖 ⇒ 浮现、接收后保持、最后一项没了 ⇒ 消隐；
       卡片预览按类型出 img / video / audio / 扩展名卡片，坏图兜底走资产托盘那一枚 assetMediaFallback；
       X 只删这一项并同步把对话框里那条引用摘掉（别的字不动）；发送信号到 ⇒ 清空且只清一次。

   这一发证不到的（必须真机看，写在末尾 OUTSTANDING 里，别当已验）：真宿主把 zone={session,input} 交给 dock 席位
   （props.input.draft 是否真到位）、真操作系统文件拖拽的进入/离开时序与 objectURL 的真缩略图、
   真浏览器里托盘与对话框卡片是否【像素级同宽】、真发送事件到达的那一刻与草稿的实际联动、Ctrl+Z 的实际行为。 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT_SRC = readFileSync(join(ROOT, "client", "index.js"), "utf8");

let checks = 0;
const fails = [];
const section = (title) => { console.log(`\n—— ${title}`); };
const ok = (cond, msg) => { checks += 1; if (cond !== true) fails.push(msg); };
const eq = (got, want, msg) => ok(got === want, `${msg}：期望 ${JSON.stringify(want)}，拿到 ${JSON.stringify(got)}`);
const deepEq = (got, want, msg) => ok(JSON.stringify(got) === JSON.stringify(want), `${msg}：${JSON.stringify(got)} ≠ ${JSON.stringify(want)}`);
const match = (hay, re, msg) => ok(typeof re === "string" ? String(hay).includes(re) : re.test(hay), `${msg}：没找到 ${re}`);
const nomatch = (hay, re, msg) => ok(!re.test(hay), `${msg}：出现了不该出现的 ${re}`);
const countOf = (hay, needle) => hay.split(needle).length - 1;
const cut = (from, to, label) => {
	const a = CLIENT_SRC.indexOf(from);
	if (a < 0) { console.error(`切片起点找不到：${label}`); process.exit(2); }
	const b = CLIENT_SRC.indexOf(to, a);
	if (b < 0) { console.error(`切片终点找不到：${label}`); process.exit(2); }
	return CLIENT_SRC.slice(a, b);
};
// 一枚单行 const（锚点起、到该行行尾）——只为把邻域那一行原样端进来，不重写。
const cutLine = (anchor, label) => {
	const a = CLIENT_SRC.indexOf(anchor);
	if (a < 0) { console.error(`单行切片找不到：${label}`); process.exit(2); }
	const nl = CLIENT_SRC.indexOf("\n", a);
	return CLIENT_SRC.slice(a, nl < 0 ? CLIENT_SRC.length : nl);
};
// 某个字面量前后各取一段的窗口：席位注册那种跨行对象字面量，用窗口 + 宽松空白正则钉，别钉死排版。
const windowOf = (needle, back = 120, forth = 420) => {
	const a = CLIENT_SRC.indexOf(needle);
	if (a < 0) return "";
	return CLIENT_SRC.slice(Math.max(0, a - back), a + forth);
};
const evaluate = (src, names, injections = {}) => {
	const keys = Object.keys(injections);
	// eslint-disable-next-line no-new-func
	const fn = new Function(...keys, `${src}\n\nreturn { ${names.join(", ")} };`);
	return fn(...keys.map((k) => injections[k]));
};

/* ============ 0. 挂载与接线（源码结构钉） ============ */
section("0. 席位注册：dock 上那条托盘、turnTail 上那枚哨兵、资产托盘改用同一份闸");
{
	// 注意：'id: "comfyui.attach-tray"' 在文件里【先】撞上组件自己向计数盒子登记那位主人（:8397），
	// 所以这条窗口要从席位注册独有的那枚 ctx.effect 标签往前取。
	const trayWin = windowOf('"comfyui: composer-top attachment tray (1.0.1 R6)"', 900, 40);
	ok(trayWin !== "", "客户端里能找到附件托盘那条席位注册");
	match(trayWin, /name:\s*"conversation\.input\.dock"/, "附件托盘挂在宿主对话框上方那个 dock 槽位上");
	match(trayWin, /order:\s*10\b/, "附件托盘的席位顺序写死了（在桥接与宿主排队区之间）");
	match(trayWin, /inject:\s*\(sessionId\)/, "附件托盘的 inject 交的是 sessionId（按会话记忆的前提）");
	match(trayWin, /ComfyAttachTray/, "那条席位端的组件就是 ComfyAttachTray");
	const bridgeWin = windowOf('id: "comfyui.input-bridge"');
	const orderOf = (win) => { const m = /order:\s*(\d+)/.exec(win); return m ? Number(m[1]) : -1; };
	const trayOrder = orderOf(trayWin), bridgeOrder = orderOf(bridgeWin);
	ok(trayOrder > 0 && bridgeOrder > 0, `两席位顺序都读到了（bridge=${bridgeOrder} tray=${trayOrder}）`);
	ok(trayOrder > bridgeOrder, `附件托盘排在输入桥接之后（${trayOrder} > ${bridgeOrder}）：桥接先把 inputActions 存进盒子`);
	ok(trayOrder < 20, `附件托盘排在宿主排队区（order 20）之前 ⇒ 落在「排队区之下、输入框之上」（${trayOrder}）`);

	const watchWin = windowOf('id: "comfyui.send-watch"');
	ok(watchWin !== "", "客户端里能找到发送哨兵那条席位注册");
	match(watchWin, /name:\s*"conversation\.chat\.turnTail"/, "发送哨兵挂在回合尾（它要从那一回合的节点里读 user 的 seq）");
	match(watchWin, /ComfySendWatchTurn/, "回合尾端的是那枚不出图的哨兵组件");

	// document 上的文件拖拽总闸：全场只装一份（两份会双收，1.0.0 需求2 那条取消宿主全屏接收就白做了）。
	eq(countOf(CLIENT_SRC, "installAssetTrayFileDropGuard({"), 1, "installAssetTrayFileDropGuard 的调用点全场只剩一处（计数盒子里那一处）");
	match(CLIENT_SRC, /id:\s*"comfyui\.assets-tray",\s*\n\s*surface:\s*ATTACH_TRAY_ASSET_SURFACE/, "资产托盘那一侧改成向计数盒子登记（surface=\"tray\"），不再自己装闸");
	match(CLIENT_SRC, /"data-asset-drop-surface":\s*ATTACH_TRAY_SURFACE/, "附件托盘那一块写上了自己的收面标记（composer）");
	eq(countOf(CLIENT_SRC, '"data-asset-drop-surface": "tray"'), 1, "资产托盘那一块的收面标记还是字面 \"tray\"（一处，没被抄成两份）");
	// 尺寸口径：托盘不自己拍宽度，用的是 composer 那几枚令牌 ⇒ 与对话框卡片【同源】。
	const trayStyleWin = windowOf("const ATTACH_TRAY_ROOT_BASE_STYLE = {", 40, 1000);
	ok(trayStyleWin !== "", "读到了托盘根那一枚样式常量");
	match(trayStyleWin, /width:\s*"calc\(100% - var\(--dsh-composer-side-clearance/, "宽度按宿主的 side-clearance 令牌算（对话框卡片两侧缩进就是这一发）");
	match(trayStyleWin, /maxWidth:\s*"var\(--dsh-composer-card-max-width/, "上限就是卡片那枚 max-width（同一枚令牌，不是另拍一个数）");
	match(trayStyleWin, /maxHeight:\s*"var\(--dsh-composer-text-max-height/, "高度上限对齐输入框文本区那枚令牌（内容自适应，到顶就滚，不与输入框抢高度）");
	match(trayStyleWin, /overflowY:\s*"auto"/, "到顶之内自己滚（卡片多了不会把对话框顶跑）");
	match(trayStyleWin, /borderBottom:\s*"none",[\s\S]{0,80}borderRadius:\s*"10px 10px 0px 0px"/, "下边框省掉、上圆角 ⇒ 与输入框接成同一张卡片的两截");
	nomatch(trayStyleWin, /position:\s*"(fixed|absolute)"/, "托盘不参与定位（就在 dock 那一格里跟着排，不悬浮不覆盖）");
}

const R6 = cut('const ATTACH_TRAY_SURFACE = "composer";', "/* ---- /1.0.1 R6 附件托盘 ---- */");
section("1. R6 那一段自己的边界（不该出现的东西）");
{
	nomatch(R6, /onDrop:|onDragOver:|onDragEnter:/, "R6 段里没有 React 合成事件的拖拽 handler（挂在容器上比 document 捕获相更靠后，挂了就是自欺）");
	nomatch(R6, /\.submit\s*\(/, "R6 段里一次都没按过发送（写引用不等于发送）");
	nomatch(R6, /assets\/delete|assets\/remove|method:\s*"DELETE"/, "R6 段里没有任何删除文件的请求（X 只删托盘里那一项）");
	nomatch(R6, /\boutline\s*:/, "R6 段里没有 outline（描边一律走内侧 box-shadow，全文钉成 0 命中）");
	nomatch(R6, /setInterval|setTimeout\(\s*\(\)\s*=>\s*\{\s*poll/, "R6 段里没有轮询定时器（发送信号靠回合尾哨兵，不靠定时器）");
	nomatch(R6, /const readTurnId\s*=/, "R6 段没有另起一份 readTurnId（用模块级那一枚，别复制一份会漂的）");
	nomatch(R6, /comfyui\/assets\/raw\?/, "R6 段没有自己拼 raw 路由（用 assetRawSrcOf 那一枚）");
	ok(R6.length > 20000, `R6 那一段切出来了（${R6.length} 字节）`);
}

/* 邻域那一枚 media 兜底：整段端进来（1912-1938），R6 的坏图兜底复用的就是它。 */
const MEDIA = cut("const ASSET_MEDIA_BROKEN_NOTE =", "/* ---- /0.7.0 gallery-action builders ---- */");
const RAW = cutLine("const assetRawSrcOf = (file) =>", "assetRawSrcOf");
const ICONS = cutLine("const KIND_MEDIA_ICON = {", "KIND_MEDIA_ICON");
// 输入桥接 + 上传 + 拖拽总闸 + 收面判点：这三十来枚是【邻域】，R6 全靠复用它们（另写一份就会漂）。
// 一整段切进来（插入桥那一段与上传/收面那一段本来就相邻），一次求值，别切两刀造成两套盒子。
const NEIGHBOR = cut('const ASSET_INSERT_TRAILING = " ";', "function ComfyInputBridge(props) {");
const PATHREF = cut("const assetPathReferenceOf = (path) => {", "const ASSET_PATH_REF_RAW_NEEDLE =", "assetPathReferenceOf");

/* ============ 2. 把 R6 那一段真求值起来 ============ */
// 桩 h：只要能把节点树搭出形状（tag / props / kids），够断言卡片与按钮。
const h = (tag, props, ...kids) => ({ tag, props: props && typeof props === "object" ? props : {}, kids: kids.flat(Infinity) });
// 桩 React：钩子交给【当前这一次渲染】的驱动器（§7 里换夹具），所以每次渲染前把 activeHarness 换掉。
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
	"ASSET_INSERT_TRAILING", "assetInsertTextOf", "comfyInputBridgeBox", "comfyInputBridgeNotify", "comfyInputBridgeSetOf", "comfyInputBridgeGetOf", "comfyInputBridgeDropOf",
	"ASSET_INSERT_NOTE_OK", "assetPathRefInsertOf", "ASSET_INGEST_MAX_HINT_BYTES", "assetIngestMimeAcceptedOf", "assetIngestFilesOf",
	"assetIngestDropWantsOf", "ASSET_TRAY_DROP_SURFACE_ATTR", "trayRootStyleOf", "assetUploadFilterOf", "assetDropTargetInTrayOf", "assetDropHoverActiveOf", "installAssetTrayFileDropGuard",
], { console });

section("2. 邻域那一套是真的（R6 复用，不是另写一份）");
{
	eq(media.ASSET_MEDIA_BROKEN_NOTE, "文件已不可读（可能已被删除）", "坏图那句兜底文案就是资产托盘那一份（同一枚常量，不是另写一句）");
	eq(media.assetMediaBrokenOf({ "a/b.png": true }, "a/b.png"), true, "坏图判点复用资产托盘那枚 assetMediaBrokenOf：记过这一格就算坏");
	eq(media.assetMediaBrokenOf({ "a/b.png": true }, "c/d.png"), false, "坏图只记那一格：别的卡片不受牵连");
	const fb = media.assetMediaFallback({ kind: "image", name: "x.png" }, media.ASSET_MEDIA_BROKEN_NOTE);
	eq(fb.tag, "div", "兜底格是个 div（资产托盘那一份的形状）");
	match(JSON.stringify(fb), /文件已不可读/, "兜底格里印的就是那句");
	eq(raw.assetRawSrcOf("input/a b.png"), "/comfyui/assets/raw?path=input%2Fa%20b.png", "图源仍走 assetRawSrcOf 那一枚（不自己拼路由）");
	eq(iconTable.KIND_MEDIA_ICON.video, "🎬", "KIND_MEDIA_ICON 这张图标表是模块级那一枚");
	eq(pathRef.assetPathReferenceOf("D:\\pics\\a.png"), '@"D:\\pics\\a.png"', "引用换算就是 1.0.0 t8 那一枚（带 @ 且一律引号形式）");
	eq(pathRef.assetPathReferenceOf('D:\\pics\\a"b.png'), null, "路径里带引号 ⇒ 不生成引用（宁可不给，不给会歧义的）");
	ok(typeof NB.assetPathRefInsertOf === "function", "写引用用的是既有那枚 assetPathRefInsertOf（不另起一条私路）");
	ok(typeof NB.assetIngestFilesOf === "function", "上传走的是既有那枚 assetIngestFilesOf（POST /comfyui/assets/ingest）");
	ok(typeof NB.installAssetTrayFileDropGuard === "function", "收面总闸就是既有那一枚（R6 只是让它认两块收面）");
	eq(NB.ASSET_TRAY_DROP_SURFACE_ATTR, "data-asset-drop-surface", "收面标记那枚属性名没换（1.0.0 资产托盘照旧能用）");
	eq(typeof NB.ASSET_INSERT_NOTE_OK, "string", "引用写好了那句回执还是 1.0.0 那一枚（托盘复用，不另写文案）");
	match(NB.assetInsertTextOf('D:\\a.png'), /D:\\a\.png/, "引用文本换算复用既有那枚（不改形态）");
}

const V = evaluate(R6, [
	"ATTACH_TRAY_SURFACE", "ATTACH_TRAY_ASSET_SURFACE", "ATTACH_TRAY_KINDS", "ATTACH_TRAY_REF_STATES", "ATTACH_TRAY_ITEM_CAP",
	"ATTACH_TRAY_DRAG_DRIFT_MS", "ATTACH_TRAY_EMPTY_HINT", "ATTACH_TRAY_EXT_KINDS", "attachTrayKindOf", "attachTrayIdOf",
	"ATTACH_TRAY_INTAKE_MIN_HEIGHT", "attachTrayDragFlightOf", "attachTrayIntakeRootStyleOf", "attachTraySentSplitOf", "comfyUserSeqMaxInSnapshotOf",
	"attachNoteJoin", "attachTrayItemOf", "attachTrayStoredShapeOf", "attachTrayStorageKeyOf", "attachTraySeqClampOf",
	"attachTraySerializeOf", "attachTrayLoadOf", "attachTraySaveOf", "attachTrayClearOf", "attachTrayVisibleOf",
	"ATTACH_TRAY_KEEP_SESSIONS", "attachTrayAtClampOf", "attachTrayKeysOf", "attachTrayAtOf", "attachTrayPruneOf", "attachTrayMarkOf",
	"attachHostPathOf", "attachTrayRefPickOf", "attachTrayIntakeOf", "attachTrayMediaSrcOf", "attachThumbSrcOf",
	"attachObjectUrlOf", "attachRevokeUrlsOf", "assetMentionCandidatesOf", "assetDraftRemoveMentionOf",
	"comfySendWatchBox", "comfyUserNodeOf", "comfyUserSeqOf", "comfyUserSeqInTurnOf", "comfySendMarkOf", "comfySendGetOf", "comfySendSubscribeOf",
	"assetDropGuardBox", "assetDropGuardRegisterOf", "assetDropGuardUnregisterOf", "assetDropGuardSurfaceOf", "assetDropGuardMountOf",
	"ATTACH_TRAY_ROOT_BASE_STYLE", "attachTrayRootStyleOf", "attachTrayRowStyleOf", "attachTrayCardStyleOf", "attachTrayCloseStyleOf",
	"attachTrayFallbackItemOf", "ComfyAttachTray", "ComfySendWatchTurn",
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
	comfyInputBridgeNotify: NB.comfyInputBridgeNotify,
	assetIngestFilesOf: NB.assetIngestFilesOf,
	assetIngestDropWantsOf: NB.assetIngestDropWantsOf,
	assetDropTargetInTrayOf: NB.assetDropTargetInTrayOf,
	assetDropHoverActiveOf: NB.assetDropHoverActiveOf,
	installAssetTrayFileDropGuard: NB.installAssetTrayFileDropGuard,
	ASSET_TRAY_DROP_SURFACE_ATTR: NB.ASSET_TRAY_DROP_SURFACE_ATTR,
});

section("3. 两类收面 + 三类判定 + 一项的形状");
{
	eq(V.ATTACH_TRAY_SURFACE, "composer", "附件托盘那一块的收面值");
	eq(V.ATTACH_TRAY_ASSET_SURFACE, "tray", "资产托盘那一块的收面值（与 1.0.0 一致，没改）");
	deepEq(V.ATTACH_TRAY_KINDS, ["image", "audio", "video"], "资产管理支持的三类就是这三类");
	eq(V.attachTrayKindOf({ name: "a.png", type: "image/png" }), "image", "MIME 写着 image/* ⇒ 图片");
	eq(V.attachTrayKindOf({ name: "a.mp4", type: "" }), "video", "MIME 空（Windows 上常见）才按扩展名兜：mp4 是视频");
	eq(V.attachTrayKindOf({ name: "a.mp3", type: "" }), "audio", "mp3 是音频");
	eq(V.attachTrayKindOf({ name: "notes.txt", type: "text/plain" }), "file", "别的类型就是一张文件卡片");
	eq(V.attachTrayKindOf({ name: "logo.svg", type: "image/svg+xml" }), "image", "MIME 写 image/* 的先当图片（服务端认不出会逐条回 400，卡片留着）");
	eq(V.attachTrayKindOf({ name: "a.svg", type: "" }), "file", "扩展名表里【没有】 svg：MIME 空时不去做那次注定 400 的上传");
	eq(V.attachTrayKindOf({ name: "noext", type: "" }), "file", "没扩展名 ⇒ 文件卡片，不猜");
	const one = V.attachTrayItemOf({ id: "x1", name: "n".repeat(300), kind: "video", storePath: "", originPath: "D:\\m.mp4", ref: '@"D:\\m.mp4"', refState: "inserted", note: "z".repeat(900), size: 12, addedSeq: 7, thumbObjectUrl: "blob:tmp/1" });
	eq(one.name.length, 120, "名字截到帽内（不给 localStorage 喂超长串）");
	eq(one.note.length, 320, "话术截到帽内");
	eq(one.addedSeq, 7, "出生基准 seq 存下来了（发送后要不要清就看它）");
	eq(one.thumbObjectUrl, "blob:tmp/1", "这一刻的 objectURL 留在内存里的那一份上");
	eq(V.attachTrayStoredShapeOf(one).thumbObjectUrl, "", "落盘的那一份【不带】objectURL（刷新后它必坏，存了就是埋雷）");
	eq(V.attachTrayItemOf({ kind: "exe", refState: "bogus" }).kind, "file", "认不出的 kind 落成 file");
	eq(V.attachTrayItemOf({ kind: "exe", refState: "bogus" }).refState, "none", "认不出的 refState 落成 none（三档之外不进）");
	eq(V.attachTrayVisibleOf([], false), false, "空托盘 + 没在拖 ⇒ 不显示（不占布局）");
	eq(V.attachTrayVisibleOf([], true), true, "空托盘 + 文件正在被拖 ⇒ 浮现（得有个能松手的地方）");
	eq(V.attachTrayVisibleOf([{ id: "a" }], false), true, "收到东西之后常驻（不再看拖拽脸色）");
	eq(V.attachTrayVisibleOf(null, undefined), false, "脏输入也不炸，判成不显示");
	eq(V.attachTrayMediaSrcOf({ thumbObjectUrl: "blob:x" }), "blob:x", "音视频的预览只用这一刻的 objectURL");
	eq(V.attachTrayMediaSrcOf({ storePath: "input/a.png" }), "", "音视频【不】回落到资产库路由（这一轮它们没入库）");
	eq(V.attachThumbSrcOf({ kind: "image", thumbObjectUrl: "blob:x" }), "blob:x", "图片优先用这一刻的本地把手");
	eq(V.attachThumbSrcOf({ kind: "image", storePath: "input/a.png" }), "/comfyui/assets/raw?path=input%2Fa.png", "刷新后读回来的图片：入过库就回落资产库那一路（缩略仍然有）");
	eq(V.attachThumbSrcOf({ kind: "video", storePath: "v.mp4" }), "", "非图片不出 <img>");
	eq(V.attachThumbSrcOf({ kind: "file" }), "", "文件卡片没图源");
	eq(V.attachObjectUrlOf({ name: "a.png" }, () => "blob:made"), "blob:made", "把手由注入的工厂造（真浏览器里就是 URL.createObjectURL）");
	eq(V.attachObjectUrlOf({ name: "a.png" }, () => { throw new Error("没有这个 API"); }), "", "造不出把手就交空串，不抛（卡片照留）");
	eq(V.attachRevokeUrlsOf([{ thumbObjectUrl: "blob:1" }, { thumbObjectUrl: "/comfyui/assets/raw?path=a" }, { thumbObjectUrl: "blob:2" }], () => {}), 2, "只释放 blob: 那两条（别人的 URL 不喂给 revoke）");
	eq(V.attachNoteJoin("甲", "乙"), "甲；乙", "两条话术拼一句");
	eq(V.attachNoteJoin("", "乙"), "乙", "空的那条不占位");
	ok(V.ATTACH_TRAY_DRAG_DRIFT_MS > 500 && V.ATTACH_TRAY_DRAG_DRIFT_MS < 5000, `拖拽漂移的收尾帽在合理区间（${V.ATTACH_TRAY_DRAG_DRIFT_MS}ms）：按 Esc 取消拖拽时托盘不会一直杵着`);
}

section("4. 引用取哪一条：宿主本地路径优先，入库那份兜底");
{
	const bridge = { pathFor: (f) => `D:\\pics\\${f.name}` };
	eq(V.attachHostPathOf({ name: "a.png" }, bridge), "D:\\pics\\a.png", "桌面端拿得到本地绝对路径（宿主自己加附件也是这一枚）");
	eq(V.attachHostPathOf({ name: "a.png" }, undefined), "", "Web 构建里没有那枚桥 ⇒ 交空串，绝不猜");
	eq(V.attachHostPathOf({ name: "a.png" }, { pathFor: () => { throw new Error("桥断了"); } }), "", "桥抛异常也交空串（不冒出去打断整拖）");
	const pick1 = V.attachTrayRefPickOf("assets/v1/input/a.png", "D:\\pics\\a.png", pathRef.assetPathReferenceOf);
	eq(pick1.source, "host-path", "两档都在 ⇒ 取【宿主原图】（1.0.0 t8 那条纪律：模型在原图上干活）");
	eq(pick1.ref, '@"D:\\pics\\a.png"', "引用就是那条原图路径（带 @ 引号形态），不是插件库里的副本");
	const pick2 = V.attachTrayRefPickOf("assets/v1/input/a.png", "", pathRef.assetPathReferenceOf);
	eq(pick2.source, "store-path", "拿不到宿主路径时，退到入库返回的那份");
	const pick3 = V.attachTrayRefPickOf("", "", pathRef.assetPathReferenceOf);
	eq(pick3.ref, "", "两档都没有 ⇒ 造不出引用（调用侧要留着卡片并把话说清）");
	eq(V.attachTrayRefPickOf('D:\\a"b.png', "", pathRef.assetPathReferenceOf).source, "", "带引号的路径造不出引用 ⇒ 不交出一条会歧义的假引用");
}

section("5. 删卡片时把对话框里那一条 @ 引用一起摘掉（只摘那一条）");
{
	const ref = '@"D:\\pics\\a.png"';
	const path = "D:\\pics\\a.png";
	const cands = V.assetMentionCandidatesOf(ref, path);
	ok(cands.includes(ref), "带引号那一条一定在候选里（我们写进去的就是这个形态）");
	ok(cands.length >= 2 && cands[0].length >= cands[cands.length - 1].length, "无引号形态也补上，且按长度从长到短试（先吃长的，不吃掉别人的引用）");
	eq(V.assetMentionCandidatesOf('', "").length, 0, "两样都没有 ⇒ 一个候选也不给（不去猜）");
	const r1 = V.assetDraftRemoveMentionOf(`看看 ${ref} 这张怎么样`, ref, path);
	eq(r1.changed, true, "命中了");
	eq(r1.draft, "看看 这张怎么样", "整条引用连带【紧跟的那一个空格】一起摘掉，别的字一格没动");
	eq(r1.removed, ref, "摘掉的到底是哪一条，回执里说清楚");
	const r2 = V.assetDraftRemoveMentionOf(`@${path}.backup 这条别动`, ref, path);
	eq(r2.changed, false, "无引号形态只有在其后是空白／结尾时才认：@D:\\pics\\a.png.backup 是【另一条】引用，不能顺手吃掉");
	eq(r2.draft, `@${path}.backup 这条别动`, "没命中就原样交回（对话框里的字一格不动）");
	const twice = V.assetDraftRemoveMentionOf(`${ref} 和 ${ref}`, ref, path);
	eq(twice.changed, true, "同一条写了两次 ⇒ 只摘第一次那一处");
	eq(countOf(twice.draft, ref), 1, "剩下那一处留着（不做超出「删这一项」的连带清理）");
	const tail = V.assetDraftRemoveMentionOf(`尾巴 ${ref}`, ref, path);
	eq(tail.draft, "尾巴 ", "引用写在结尾、后面没空格可吃 ⇒ 引用照样摘干净，前面那个空格留着（那是用户打的字，不去猜该不该删）");
	eq(V.assetDraftRemoveMentionOf(null, ref, path).changed, false, "草稿读不到（null）⇒ 判成没改，不抛");
	eq(V.assetDraftRemoveMentionOf("纯文本", ref, path).changed, false, "草稿里没有那条 ⇒ 不改一个字");
	const cn = V.assetDraftRemoveMentionOf(`看 @\"图 里 的.png\" 这张`, '@"图 里 的.png"', "图 里 的.png");
	eq(cn.changed, true, "带空格的路径走引号形态（无引号那条候选在这种路径下压根不给）");
}

section("6. 托盘状态按 sessionId 记忆：切会话不掉、也不串味");
{
	const mem = new Map();
	const storage = {
		getItem: (k) => (mem.has(k) ? mem.get(k) : null),
		setItem: (k, v) => { mem.set(k, String(v)); },
		removeItem: (k) => { mem.delete(k); },
	};
	eq(V.attachTrayStorageKeyOf(""), "", "没有会话 id ⇒ 交空键（键都不给，谈不上往 localStorage 里堆无名条目）");
	eq(V.attachTraySaveOf(storage, "", { items: [{ id: "q" }], baselineSeq: 0 }), false, "空会话 id 存不进去：组件那几枚效应在 sessionId 早退之前就跑，这一档正是那道闸");
	eq(V.attachTrayLoadOf(storage, ""), null, "空会话 id 读出来就是没有");
	eq(V.attachTrayClearOf(storage, ""), false, "空会话 id 删不掉任何键（也就不会误删别的会话的记忆）");
	ok(String(V.attachTrayStorageKeyOf("s1")).startsWith("dsh-comfyui.attach-tray.v1."), "键带前缀 + 版本（换代不会读到旧形状）");
	ok(V.attachTrayStorageKeyOf("s1") !== V.attachTrayStorageKeyOf("s2"), "两个会话两个键（记忆不串会话）");
	const items = [
		{ id: "i1", name: "a.png", kind: "image", storePath: "assets/v1/input/a.png", originPath: "D:\\dl\\a.png", ref: '@"D:\\dl\\a.png"', refState: "inserted", note: "原图已收下", size: 12, addedSeq: 3, thumbObjectUrl: "blob:now" },
		{ id: "i2", name: "b.mp3", kind: "audio", storePath: "", originPath: "D:\\dl\\b.mp3", ref: '@"D:\\dl\\b.mp3"', refState: "kept", note: "不入资产库", size: 5, addedSeq: 3, thumbObjectUrl: "blob:now2" },
	];
	eq(V.attachTraySaveOf(storage, "s1", { items, baselineSeq: 3 }), true, "存进去了");
	const back = V.attachTrayLoadOf(storage, "s1");
	eq(back.baselineSeq, 3, "基准 seq 跟着回来（切回来不会把刚发出去的那一发当成新发送）");
	eq(back.items.length, 2, "两张卡片都在");
	eq(back.items[0].storePath, "assets/v1/input/a.png", "入库路径回来了（图片的缩略因此还有源）");
	eq(back.items[0].ref, '@"D:\\dl\\a.png"', "引用映射回来了（X 删的就是这一条）");
	eq(back.items[1].kind, "audio", "音视频那张卡片也记得住（虽然这一轮它没入库）");
	eq(back.items[0].thumbObjectUrl, "", "落盘不带 objectURL：读回来是空把手（那一刻的 blob 早就坏了）");
	ok(!String(mem.get(V.attachTrayStorageKeyOf("s1"))).includes("blob:now"), "落盘那串里【没有】objectURL（存了就等着坏）");
	eq(V.attachTrayLoadOf(storage, "s2"), null, "另一个会话读不到 s1 的记忆");
	const big = [];
	for (let i = 0; i < 60; i++) big.push({ id: "b" + i, name: `f${i}.png`, kind: "image" });
	const serialized = JSON.parse(V.attachTraySerializeOf({ items: big, baselineSeq: 1 }));
	eq(serialized.items.length, V.ATTACH_TRAY_ITEM_CAP, "记忆有帽：超出的旧项不落盘（localStorage 不无限长）");
	eq(serialized.v, 1, "串里带版本号");
	storage.setItem(V.attachTrayStorageKeyOf("s3"), "{ not json");
	eq(V.attachTrayLoadOf(storage, "s3"), null, "串被写坏 ⇒ 交 null（当没有记忆，不半读）");
	storage.setItem(V.attachTrayStorageKeyOf("s4"), JSON.stringify({ v: 99, items: [] }));
	eq(V.attachTrayLoadOf(storage, "s4"), null, "版本号对不上 ⇒ 交 null");
	storage.setItem(V.attachTrayStorageKeyOf("s5"), JSON.stringify({ v: 1, items: "nope" }));
	eq(V.attachTrayLoadOf(storage, "s5"), null, "items 不是数组 ⇒ 交 null");
	eq(V.attachTrayLoadOf(null, "s1"), null, "没有 storage 也不抛");
	eq(V.attachTrayClearOf(storage, "s1"), true, "清空就是把这一会话的键删掉");
	eq(V.attachTrayLoadOf(storage, "s1"), null, "清过就读不到了（不留一个空数组的渣）");
	deepEq(V.attachTraySeqClampOf("7"), 7, "seq 存成串也能读回数字");
	eq(V.attachTraySeqClampOf(-3), 0, "负数 ⇒ 0（0 就是「没有基准」）");
	eq(V.attachTraySeqClampOf(Number.NaN), 0, "NaN ⇒ 0");
	eq(V.attachTraySeqClampOf(Number.POSITIVE_INFINITY), 0, "Infinity 判成 0：宁可是「没有基准」，也绝不往 JSON 里写非法数字");
}

section("6b. 跨会话存量帽（观察 OBS-01）：按记录自己的 at 排 LRU，只删自己前缀，当前会话那一格绝不挤掉");
{
	// 这份夹具带 key(i)/length（§6 那份不带，所以那边裁剪天然是空操作）：真 localStorage 就是这两个字段加三件事。
	const mem = new Map();
	const storage = {
		getItem: (k) => (mem.has(k) ? mem.get(k) : null),
		setItem: (k, v) => { mem.set(k, String(v)); },
		removeItem: (k) => { mem.delete(k); },
		key: (i) => { const ks = Array.from(mem.keys()); return i < ks.length ? ks[i] : null; },
		clear: () => { mem.clear(); },
	};
	Object.defineProperty(storage, "length", { get: () => mem.size });
	eq(V.ATTACH_TRAY_KEEP_SESSIONS, 8, "存量帽这一档 = 最近 8 个会话（与 readTtsResult 最近 8 条、扩图卡 OUTPAINT_CARD_PREFS_KEEP=8 同一口径）");
	match(CLIENT_SRC, "const OUTPAINT_CARD_PREFS_KEEP = 8;", "本机确有 keep-8 的先例（不是我给这一版新定的数）");
	match(R6, "key.startsWith(ATTACH_TRAY_LS_PREFIX)", "扫键只看【我们自己的前缀】：绝不清别人的 localStorage");
	nomatch(R6, /for \(const k of Object\.keys\(storage\)/, "没有「把整份 storage 当自己东西遍历」那种写法");
	// 别的插件／别的种类的键先塞进来：裁剪一根毛都不许碰
	storage.setItem("dsh-comfyui.tts-result.v1.aaaa", "{}");
	storage.setItem("somebody-else-keepme", "keep");
	for (let i = 0; i < 10; i++) {
		V.attachTraySaveOf(storage, `s${i}`, { items: [{ id: `i${i}`, name: `f${i}.png`, kind: "image" }], baselineSeq: i }, 1000 + i);
	}
	const left = V.attachTrayKeysOf(storage);
	eq(left.length, V.ATTACH_TRAY_KEEP_SESSIONS, "写了 10 格 ⇒ 只剩最近 8 格（宿主不回收会话，切过就算数）");
	ok(left.includes(V.attachTrayStorageKeyOf("s9")), "最新那一格留着");
	ok(left.includes(V.attachTrayStorageKeyOf("s2")), "刚好挤进后 8 名的那格留着");
	eq(V.attachTrayKeysOf(storage).includes(V.attachTrayStorageKeyOf("s0")), false, "最旧的 s0 被淘汰（LRU 按记录里的 at 排）");
	eq(V.attachTrayKeysOf(storage).includes(V.attachTrayStorageKeyOf("s1")), false, "次旧的 s1 也被淘汰");
	ok(mem.has("somebody-else-keepme") && mem.has("dsh-comfyui.tts-result.v1.aaaa"), "别的键一个没少：裁剪只认自己的前缀");
	// 落盘串里确实带了自己的时间戳
	const stamped = JSON.parse(mem.get(V.attachTrayStorageKeyOf("s9")));
	eq(stamped.at, 1009, "记录里带 at：LRU 就靠它，不靠【新加字段再补一轮清理】那种私路");
	// 旧版本（没有 at）的记录：照样读得出来，但排最旧 ⇒ 最先被剪
	storage.setItem(V.attachTrayStorageKeyOf("legacy"), JSON.stringify({ v: 1, baselineSeq: 4, items: [{ id: "L", name: "old.png", kind: "image" }] }));
	const legacy = V.attachTrayLoadOf(storage, "legacy");
	ok(legacy && legacy.items.length === 1, "换代前那种没有 at 的记录照旧能读（兼容不是重新保存一遍才生效）");
	eq(legacy.at, 0, "没有 at ⇒ 记 0（排最旧，下一发写入就被剪）");
	eq(V.attachTrayAtOf(storage, V.attachTrayStorageKeyOf("legacy")), 0, "读不出时间戳就是 0，不瞎猜");
	// 当前会话那一格：哪怕它全场最旧，也不许被挤掉（直接铺格子，不走 save，免得先把超出的剪完）
	storage.clear();
	const atOf = (sid, at) => JSON.stringify({ v: 1, baselineSeq: 1, at, items: [{ id: sid, name: `${sid}.png`, kind: "image" }] });
	storage.setItem(V.attachTrayStorageKeyOf("current"), atOf("current", 5));
	for (let i = 0; i < 12; i++) storage.setItem(V.attachTrayStorageKeyOf(`o${i}`), atOf(`o${i}`, 2000 + i));
	eq(V.attachTrayKeysOf(storage).length, 13, "先铺 13 格（其中 current 全场最旧）");
	const pruned = V.attachTrayPruneOf(storage, V.ATTACH_TRAY_KEEP_SESSIONS, V.attachTrayStorageKeyOf("current"));
	eq(pruned, 5, "超出的 5 格剪掉了（13 − 8）");
	eq(V.attachTrayKeysOf(storage).length, V.ATTACH_TRAY_KEEP_SESSIONS, "剪完正好剩帽内那么多格");
	ok(V.attachTrayKeysOf(storage).includes(V.attachTrayStorageKeyOf("current")), "正在用的那一格就算全场最旧也不删：它是【此刻这一发写入】那一格，被挤掉才是 bug");
	ok(!V.attachTrayKeysOf(storage).includes(V.attachTrayStorageKeyOf("o0")), "该被剪的是 o0…o4 那五格最旧的");
	eq(V.attachTrayPruneOf(storage, V.ATTACH_TRAY_KEEP_SESSIONS, V.attachTrayStorageKeyOf("current")), 0, "已在帽内 ⇒ 一发都不剪（不是每次写入都去动别人的记忆）");
	// 没有 storage / 没有 key() 的实现：不抛，只当没得剪
	eq(V.attachTrayPruneOf(null), 0, "没有 storage 也不抛");
	deepEq(V.attachTrayKeysOf({ getItem: () => null }), [], "读写桩没有 key/length ⇒ 当没有可剪的键（不瞎猜别人的键名）");
	eq(V.attachTrayAtClampOf(Number.POSITIVE_INFINITY), 0, "at 也过同一档校验：绝不往 JSON 里写非法数字");
	eq(V.attachTrayAtClampOf("123"), 123, "at 存成串也读回数字");
	// 写入路径自己会顺手剪（不靠「下一次启动再扫」）
	match(R6, "attachTrayPruneOf(storage, ATTACH_TRAY_KEEP_SESSIONS, key)", "存盘之后就地剪一次（同扩图卡 :14955 那发：写完再剪，自己那一格 at 最新不会被挤掉）");
	nomatch(R6, /setInterval|setTimeout\(\s*\(\) =>\s*attachTrayPruneOf/, "没有定时扫盘那种私路：剪只在写入那一刻发生");
}

const settle = async (n = 8) => {
	for (let i = 0; i < n; i++) await Promise.resolve();
	await new Promise((r) => setTimeout(r, 0));
};
const mkFile = (name, type, size = 8) => ({
	name, type, size,
	arrayBuffer: async () => new Uint8Array(size).fill(7),
});

section("7. 收下这一拖：图片入库、音视频只写引用、都不自动发");
{
	const mkActions = (log) => ({
		captureInsertion: () => ({ draftRev: 1, selectionStart: 0, selectionEnd: 0 }),
		insertText: (text) => { log.inserts.push(text); log.draft += text; return true; },
		setDraft: (text) => { log.setDrafts.push(text); log.draft = text; return true; },
		submit: () => { log.submits += 1; return true; },
	});
	// 7.1 三类各来一枚：桩上传 + 桩插入 + 宿主路径桥（看的是【谁被调用】）
	const ingestCalls = [];
	const ingestStub = async (files, deps) => {
		ingestCalls.push(files.map((f) => f.name));
		return { ok: true, outcomes: files.map(() => ({ ok: true, path: "assets/v1/input/a.png", note: "原图已收下（字节未改）" })), note: "" };
	};
	const insertCalls = [];
	const insertStub = (ref) => { insertCalls.push(ref); return { ok: true, reason: "ok", text: ref, note: "" }; };
	const log = { inserts: [], setDrafts: [], submits: 0, draft: "" };
	const actions = mkActions(log);
	const bridge = { pathFor: (f) => `D:\\dl\\${f.name}` };
	const files = [mkFile("a.png", "image/png"), mkFile("b.mp3", "audio/mpeg"), mkFile("c.txt", "text/plain")];
	const got = await V.attachTrayIntakeOf(files, { sessionId: "s1", actions, ingest: ingestStub, insertOf: insertStub, pathBridge: bridge, baselineSeq: 3, urlFactory: (f) => `blob:${f.name}` });
	eq(ingestCalls.length, 1, "上传路由只为【图片】跑了一次（音视频、其他类型都没去敲资产库的门）");
	deepEq(ingestCalls[0], ["a.png"], "那一次送的就是那张图片");
	eq(got.items.length, 3, "三张卡片都留下了（不论类型都要有卡片）");
	eq(got.items[0].kind, "image", "图片卡片");
	eq(got.items[0].storePath, "assets/v1/input/a.png", "入库返回的路径记在卡片上（缩略与后续都靠它）");
	eq(got.items[0].originPath, "D:\\dl\\a.png", "宿主原图路径也记下来了（1.0.0 那条：模型在原图上干活）");
	eq(got.items[0].refState, "inserted", "图片那条 @ 引用写进了对话框");
	eq(got.items[0].addedSeq, 3, "出生基准 = 当时的最大 seq（发送后要不要清就看它）");
	eq(got.items[0].thumbObjectUrl, "blob:a.png", "这一刻的预览把手挂上了（不存盘，只为当前这一屏）");
	eq(got.items[1].kind, "audio", "音频卡片在托盘里");
	eq(got.items[1].storePath, "", "音频【没有】入库路径");
	/* 1.0.2 R5 裁定 N-7：这两枚从 match(note,"不入资产库") 翻成【新串在场 + 旧 debug 串缺席】。
	   断言没有变弱：note 的整串内容照钉，只是钉的是用户看得懂的那一句；机制话术（服务端只认图片、
	   「不是图／音／视频」这种分类术语）不再出现在卡片上。失败路径那几枚（:447-451「没有入资产库」/none/造不出引用）一字未动。 */
	eq(got.items[1].note, "已放进对话框（这一项没有入库）。", "音频卡片端的是用户看得懂的那句（1.0.2 R5：不再印「不入资产库」那串机制话术）");
	nomatch(got.items[1].note, /不入资产库/, "音频卡片上不再出现「不入资产库」那串 debug 话术");
	eq(got.items[2].kind, "file", "非三类也是一张卡片");
	eq(got.items[2].storePath, "", "非三类不上传");
	eq(got.items[2].note, "已放进对话框的 @ 引用。", "非三类同样只端可读的那句（引用进了对话框这件事照说，不静默）");
	nomatch(got.items[2].note, /这一项不是图／音／视频/, "非三类的卡片不再印「不是图／音／视频」那句机制话术（R5）");
	nomatch(got.items[2].note, /不入资产库/, "非三类的卡片也不再印「不入资产库」（R5）");
	deepEq(insertCalls, ['@"D:\\dl\\a.png"', '@"D:\\dl\\b.mp3"', '@"D:\\dl\\c.txt"'], "三类都写 @ 引用：图片取宿主原图路径，音视频与非三类取宿主本地路径");
	eq(log.submits, 0, "整拖【一次都没 submit】：发送=写入引用，不自动提交（用户自己按发送）");
	match(got.summary, "托盘收下 3 项", "回执把收下几项、入库几项、写了几条引用印出来");
	match(got.summary, "都不自动发", "回执末尾就写着都不自动发");
	// 7.2 拿不到宿主路径、上传又坏：卡片留着 + 话说清，不静默丢文件
	const failIngest = async () => ({ ok: false, outcomes: [{ ok: false, reason: "不支持的类型" }], note: "这一发服务端没收" });
	const bad = await V.attachTrayIntakeOf([mkFile("x.png", "image/png")], { sessionId: "s1", actions: mkActions({ inserts: [], setDrafts: [], submits: 0, draft: "" }), ingest: failIngest, insertOf: insertStub, pathBridge: null, baselineSeq: 0 });
	eq(bad.items.length, 1, "上传失败 + 没有路径桥 ⇒ 卡片照留（绝不静默丢文件）");
	match(bad.items[0].note, "没有入资产库", "这张图片把「没入库」写在卡片上");
	eq(bad.items[0].refState, "none", "两档路径都没有 ⇒ 引用档位是 none（不是假称写好了）");
	match(bad.items[0].note, "造不出能用的路径引用", "并且把「造不出引用、请把文件本身当宿主附件加上」说清楚");
	// 7.3 引用写不进对话框（宿主那一发拒了）：卡片留着 + 把引用念给用户自己粘
	const reject = await V.attachTrayIntakeOf([mkFile("y.png", "image/png")], {
		sessionId: "s1", actions: mkActions({ inserts: [], setDrafts: [], submits: 0, draft: "" }),
		ingest: ingestStub, insertOf: () => ({ ok: false, reason: "rejected" }), pathBridge: bridge, baselineSeq: 0,
	});
	eq(reject.items[0].refState, "kept", "写引用被拒 ⇒ 档位是 kept（卡片留着，引用在卡片上可读）");
	match(reject.items[0].note, "没能自动写入", "并把「没能自动写入、自己粘就行」讲明白，不假装成功");
	// 7.4 没有会话 id：图片不上传（不知道该记到哪个会话下），但仍然给卡片与引用
	const noSession = await V.attachTrayIntakeOf([mkFile("z.png", "image/png")], {
		sessionId: "", actions: mkActions({ inserts: [], setDrafts: [], submits: 0, draft: "" }), ingest: ingestStub, insertOf: insertStub, pathBridge: bridge, baselineSeq: 0,
	});
	eq(noSession.items[0].storePath, "", "没有会话 id ⇒ 这一发不上传");
	match(noSession.items[0].note, "没有会话 id", "原因写在卡片上");
	eq(noSession.items[0].refState, "inserted", "引用照写（不因为不能入库就把卡片废掉）");
	// 7.5 真路由：不给桩上传，走既有 assetIngestFilesOf ⇒ 只有图片敲 /comfyui/assets/ingest
	const posted = [];
	const realFetch = async (url, init) => {
		posted.push({ url, method: init && init.method });
		return { ok: true, status: 200, json: async () => ({ ok: true, path: "assets/v1/input/a.png", sha256: "0".repeat(64) }) };
	};
	const realRoute = await V.attachTrayIntakeOf([mkFile("a.png", "image/png"), mkFile("b.mp3", "audio/mpeg"), mkFile("c.mp4", "video/mp4"), mkFile("d.txt", "text/plain")], {
		sessionId: "s1", actions: mkActions({ inserts: [], setDrafts: [], submits: 0, draft: "" }), fetchImpl: realFetch, pathBridge: bridge, baselineSeq: 0,
	});
	deepEq(posted.map((p) => p.url), ["/comfyui/assets/ingest"], "真跑的是既有那条 POST /comfyui/assets/ingest，而且【只此一发】（音视频与非三类一次都不敲）");
	deepEq(posted.map((p) => p.method), ["POST"], "是 POST（与资产托盘上传同一发，不是另起一条私路）");
	eq(realRoute.items[0].storePath, "assets/v1/input/a.png", "服务端回的路径落到卡片上");
	eq(realRoute.items.filter((it) => it.storePath !== "").length, 1, "四枚里只有图片有入库路径");
	deepEq(realRoute.items.map((it) => it.kind), ["image", "audio", "video", "file"], "四类各归各位");
	// 7.6 用真的插入通道（captureInsertion + insertText），仍然不碰 submit
	const log2 = { inserts: [], setDrafts: [], submits: 0, draft: "先有一段话 " };
	const act2 = mkActions(log2);
	const viaReal = await V.attachTrayIntakeOf([mkFile("a.png", "image/png")], { sessionId: "s1", actions: act2, ingest: ingestStub, pathBridge: bridge, baselineSeq: 0 });
	eq(viaReal.items[0].refState, "inserted", "真插入通道（captureInsertion→insertText）也能写进去");
	eq(log2.submits, 0, "真通道这一发同样一次 submit 都没按");
	eq(V.attachTrayVisibleOf(viaReal.items, false), true, "收下之后托盘常驻（不再看拖拽脸色）");
	const emptyDrag = await V.attachTrayIntakeOf([], { sessionId: "s1", actions: act2, ingest: ingestStub, insertOf: insertStub, pathBridge: bridge, baselineSeq: 0 });
	eq(emptyDrag.items.length, 0, "空的一拖：什么都不收");
	match(emptyDrag.summary, "没带文件", "并且把这一拖没带文件说出来");
}

section("8. 那份 document 总闸只有一个主人套，但两块收面各拿各的事件");
{
	const mkRoot = (value) => {
		const root = { __surface: value, contains: null };
		root.contains = (t) => t === root;
		root.getAttribute = (name) => (name === "data-asset-drop-surface" ? value : null);
		return root;
	};
	const rootComposer = mkRoot("composer");
	const rootTray = mkRoot("tray");
	const doc = {
		listeners: new Map(),
		addEventListener: (kind, fn, capture) => { const arr = doc.listeners.get(kind) ?? []; arr.push({ fn, capture }); doc.listeners.set(kind, arr); },
		removeEventListener: (kind, fn) => { const arr = doc.listeners.get(kind) ?? []; const i = arr.findIndex((x) => x.fn === fn); if (i >= 0) arr.splice(i, 1); },
		querySelectorAll: () => [rootComposer, rootTray],
		dispatch: (kind, event) => { for (const l of (doc.listeners.get(kind) ?? []).slice()) l.fn(event); },
	};
	const ev = (kind, target, files = [], types = ["Files"], relatedTarget = undefined) => ({
		type: kind, target, relatedTarget, dataTransfer: { types, files, dropEffect: "" }, preventDefault() {}, stopPropagation() {},
	});
	const seen = { cFiles: [], aFiles: [], cHot: [], aHot: [], cDrag: [], aDrag: [] };
	const box = V.assetDropGuardBox;
	box.owners.clear();
	box.dispose = null;
	const offComposer = V.assetDropGuardMountOf(box, {
		id: "comfyui.attach-tray", surface: V.ATTACH_TRAY_SURFACE, documentLike: doc,
		onFiles: (files) => seen.cFiles.push([files.map((f) => f.name)]),
		onSurfaceChange: (hot) => seen.cHot.push(hot),
		onFilesDrag: (on) => seen.cDrag.push(on),
	});
	const offAssets = V.assetDropGuardMountOf(box, {
		id: "comfyui.assets-tray", surface: V.ATTACH_TRAY_ASSET_SURFACE, documentLike: doc,
		onFiles: (files) => seen.aFiles.push([files.map((f) => f.name)]),
		onSurfaceChange: (hot) => seen.aHot.push(hot),
		onFilesDrag: (on) => seen.aDrag.push(on),
	});
	deepEq(Array.from(doc.listeners.keys()).sort(), ["dragenter", "dragleave", "dragover", "drop"], "document 上只有那四类捕获相监听（与 1.0.0 同一份名单，没加 dragend）");
	deepEq(Array.from(doc.listeners.values()).map((arr) => arr.length), [1, 1, 1, 1], "两个主人 ⇒ 每一类【仍然只装一发】（不是两份）");
	eq(Array.from(box.owners.keys()).sort().join(","), "comfyui.assets-tray,comfyui.attach-tray", "两个主人都登记在案");
	doc.dispatch("dragover", ev("dragover", rootComposer));
	ok(seen.cHot.some((hot) => hot === true), "文件拖到附件托盘上方 ⇒ 这一位收到热态（该浮现，描边该亮）");
	ok(seen.aHot.length > 0 && seen.aHot.every((hot) => hot === false), "另一块没被命中 ⇒ 资产托盘那一位的脸不亮（面值在盒子里就被滤掉，不会串到这块的描边）");
	deepEq(seen.cDrag, [true], "「这一刻有文件在拖」这一信号送到位（空托盘就是靠它浮现）");
	deepEq(seen.aDrag, [true], "这一信号对所有主人广播（两边都能让自己的空壳浮现）");
	doc.dispatch("drop", ev("drop", rootComposer, [mkFile("a.png", "image/png")]));
	eq(seen.cFiles.length, 1, "松手在附件托盘 ⇒ 只有附件这一位收到文件");
	eq(seen.aFiles.length, 0, "资产托盘这一位【没有】收到这一发（不会重复入库）");
	deepEq(seen.cFiles[0], [["a.png"]], "附件这一位收到的就是那一拖里的文件（面值由盒子用来分流，不再往下塞第二参）");
	ok(seen.cDrag[seen.cDrag.length - 1] === false, "松手之后「在拖」这枚信号落下");
	doc.dispatch("drop", ev("drop", rootTray, [mkFile("b.png", "image/png")]));
	eq(seen.aFiles.length, 1, "松手在资产托盘 ⇒ 只有资产那一位收到（1.0.0 那条路照旧）");
	eq(seen.cFiles.length, 1, "附件这一位不会把资产托盘那一发也捡走");
	doc.dispatch("dragover", ev("dragover", rootComposer, [], ["application/x-dsh-card"]));
	eq(seen.cDrag.filter((x) => x === true).length, 1, "插件内部的拖拽（application/x-dsh*）不算「有文件在拖」⇒ 不会替工作流卡片重排那种内部拖拽弹出托盘");
	eq(doc.listeners.get("drop").length, 1, "松手不会把监听拆掉或加装");
	offComposer();
	eq(doc.listeners.get("drop").length, 1, "只退掉一个主人 ⇒ 监听还在（另一块还要用）");
	offComposer();
	eq(box.owners.size, 1, "重复退订是幂等的（不重复计数）");
	offAssets();
	eq(box.owners.size, 0, "两个主人都退了");
	eq(doc.listeners.get("drop").length, 0, "最后一位退了才把 document 上的监听拆干净（不留孤儿监听）");
	deepEq(Array.from(doc.listeners.values()).map((arr) => arr.length), [0, 0, 0, 0], "四类监听一起归零");
	const offAgain = V.assetDropGuardMountOf(box, { id: "comfyui.attach-tray", surface: V.ATTACH_TRAY_SURFACE, documentLike: doc, onFiles: () => {} });
	eq(doc.listeners.get("drop").length, 1, "再挂一次会重新装上一份（会话切回来托盘不是哑的）");
	offAgain();
	eq(doc.listeners.get("drop").length, 0, "收尾干净");
	const noDoc = V.assetDropGuardMountOf(box, { id: "comfyui.attach-tray", surface: V.ATTACH_TRAY_SURFACE, documentLike: null });
	eq(typeof noDoc, "function", "没有 document（SSR）⇒ 交一个空 disposer，不抛");
	eq(box.owners.size, 0, "空 document 这一位也不留在册（不会把别人的监听挤掉）");
	const afterNoDoc = V.assetDropGuardMountOf(box, { id: "comfyui.attach-tray", surface: V.ATTACH_TRAY_SURFACE, documentLike: doc, onFiles: () => {} });
	eq(doc.listeners.get("drop").length, 1, "空 document 那一次没有把盒子污染：下一次真挂载照样装上闸（否则挂早了的会话里托盘永远是哑的）");
	afterNoDoc();
}

/* ============ 9. 组件真渲染：桩 React 的钩子夹具 ============ */
const walk = (node, pred, acc = []) => {
	if (!node) return acc;
	if (Array.isArray(node)) { for (const k of node) walk(k, pred, acc); return acc; }
	if (typeof node === "object" && node.tag) { if (pred(node)) acc.push(node); walk(node.kids, pred, acc); }
	return acc;
};
const textOf = (node) => {
	let s = "";
	const rec = (n) => {
		if (typeof n === "string" || typeof n === "number") s += String(n);
		else if (Array.isArray(n)) n.forEach(rec);
		else if (n && typeof n === "object") rec(n.kids);
	};
	rec(node);
	return s;
};
function componentHarness(component, props) {
	const state = [];
	const refs = [];
	const effects = [];
	let si = 0;
	let ri = 0;
	let pending = [];
	const api = {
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
		useEffect: (run, deps) => { pending.push({ run, deps }); },
	};
	const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
	const drive = (nextProps) => {
		si = 0;
		ri = 0;
		pending = [];
		activeHarness = api;
		const root = component(nextProps ?? props);
		pending.forEach((entry, i) => {
			const prev = effects[i];
			if (prev && sameDeps(prev.deps, entry.deps)) return;
			if (prev && typeof prev.dispose === "function") { try { prev.dispose(); } catch { /* 收尾炸了不影响下一屏 */ } }
			let dispose = null;
			try {
				const r = entry.run();
				if (typeof r === "function") dispose = r;
			} catch (err) {
				fails.push(`效应炸了：${err && err.message}`);
			}
			effects[i] = { deps: entry.deps, dispose };
		});
		pending = [];
		return root;
	};
	return { drive, state, refs, unmount: () => { for (const e of effects) { try { if (e.dispose) e.dispose(); } catch { /* 同上 */ } } effects.length = 0; } };
}

section("9. 组件跑通全周期：空态不显示 → 拖着浮现 → 收下保持 → X 同步删引用 → 消隐");
{
	const mkActions2 = (log) => ({
		captureInsertion: () => ({ draftRev: log.rev, selectionStart: log.draft.length, selectionEnd: log.draft.length }),
		insertText: (text) => { log.inserts.push(text); log.draft += text; return true; },
		setDraft: (text) => { log.setDrafts.push(text); log.draft = text; return true; },
		submit: () => { log.submits += 1; return true; },
	});
	const mem = new Map();
	const storage = {
		getItem: (k) => (mem.has(k) ? mem.get(k) : null),
		setItem: (k, v) => { mem.set(k, String(v)); },
		removeItem: (k) => { mem.delete(k); },
	};
	globalThis.window = { localStorage: storage };
	const rootComposer = { __surface: "composer", contains: null, getAttribute: (n) => (n === "data-asset-drop-surface" ? "composer" : null) };
	rootComposer.contains = (t) => t === rootComposer;
	const doc = {
		listeners: new Map(),
		addEventListener: (kind, fn) => { const arr = doc.listeners.get(kind) ?? []; arr.push(fn); doc.listeners.set(kind, arr); },
		removeEventListener: (kind, fn) => { const arr = doc.listeners.get(kind) ?? []; const i = arr.findIndex((x) => x === fn); if (i >= 0) arr.splice(i, 1); },
		querySelectorAll: () => [rootComposer],
		dispatch: (kind, event) => { for (const fn of (doc.listeners.get(kind) ?? []).slice()) fn(event); },
	};
	globalThis.document = doc;
	globalThis.__DSH_HOST_PATHS__ = { pathFor: (f) => `D:\\dl\\${f.name}` };
	// 真浏览器里缩略靠 URL.createObjectURL(file)；桩里把它端出来，好钉「本地把手优先」与「删卡片会释放把手」。
	const urlCreateOriginal = globalThis.URL.createObjectURL;
	const urlRevokeOriginal = globalThis.URL.revokeObjectURL;
	const revoked = [];
	globalThis.URL.createObjectURL = (f) => `blob:${f && f.name ? f.name : "x"}`;
	globalThis.URL.revokeObjectURL = (u) => { revoked.push(String(u)); };
	const posted = [];
	globalThis.fetch = async (url, init) => {
		posted.push({ url, method: init && init.method });
		return { ok: true, status: 200, json: async () => ({ ok: true, path: "assets/v1/input/a.png", sha256: "0".repeat(64) }) };
	};
	const log = { inserts: [], setDrafts: [], submits: 0, rev: 1, draft: "帮我看这两张 " };
	const actions = mkActions2(log);
	const props = (sessionId, draft) => ({ sessionId, inputActions: actions, input: { draft, draftRev: log.rev } });
	const cardsOf = (root) => walk(root, (n) => n.props && n.props["data-attach-remove"] !== undefined);

	const h = componentHarness(V.ComfyAttachTray, props("sA", log.draft));
	let root = h.drive();
	eq(root, null, "刚进来、还没拖也没内容 ⇒ 整个托盘交 null（空态不占布局）");
	eq(Array.from(doc.listeners.keys()).sort().join(","), "dragenter,dragleave,dragover,drop", "席位挂着那份总闸（四类捕获相，与 1.0.0 同一份名单）");
	eq(doc.listeners.get("drop").length, 1, "document 上仍然只装一发 drop");
	// ① 文件被拖起来经过这一带 ⇒ 空壳浮现
	doc.dispatch("dragover", { type: "dragover", target: rootComposer, dataTransfer: { types: ["Files"], files: [], dropEffect: "" }, preventDefault() {}, stopPropagation() {} });
	root = h.drive();
	ok(root !== null, "有文件正在被拖 ⇒ 空托盘浮现（有个能松手的地方）");
	eq(root && root.props["data-asset-drop-surface"], "composer", "这块就是那份收面（收面靠 DOM 属性；React 上没有 onDrop，钉住了）");
	ok(root && root.props["data-attach-hot"] === true || root && root.props["data-attach-hot"] === "true", "热态标记出来了（描边只在这一刻上）");
	match(textOf(root), V.ATTACH_TRAY_EMPTY_HINT, "空壳里只有一句提示，不装出有内容");
	eq(textOf(root).includes("×"), false, "空壳里没有卡片，也没有 ×");
	// ② 松手收下：图片入库 + 音视频只写引用 + 都不自动发
	const files = [mkFile("a.png", "image/png"), mkFile("b.mp3", "audio/mpeg")];
	doc.dispatch("drop", { type: "drop", target: rootComposer, dataTransfer: { types: ["Files"], files, dropEffect: "" }, preventDefault() {}, stopPropagation() {} });
	await settle(20);
	root = h.drive(props("sA", log.draft));
	eq(cardsOf(root).length, 2, "两张卡片都在托盘里（不论类型都有卡片）");
	deepEq(posted.map((p) => p.url), ["/comfyui/assets/ingest"], "组件真走的是既有 POST /comfyui/assets/ingest（图片一发，音视频零发）");
	eq(log.submits, 0, "接收完【没有】自动 submit：发送=写入引用，用户自己按发送");
	ok(log.draft.includes('@"D:\\dl\\a.png"'), "图片的 @ 引用写进了对话框");
	ok(log.draft.includes('@"D:\\dl\\b.mp3"'), "音频的 @ 引用也写进了对话框（这一轮它不入库）");
	const imgs = walk(root, (n) => n.tag === "img");
	const auds = walk(root, (n) => n.tag === "audio");
	const vids = walk(root, (n) => n.tag === "video");
	eq(imgs.length, 1, "只有图片那张出了缩略 <img>（音频那张不硬塞一张假图）");
	eq(imgs[0].props.src, "blob:a.png", "图片缩略优先用【这一刻的本地把手】（objectURL，不等入库回读）");
	eq(auds.length, 1, "音频卡片有它自己的媒体形态（<audio controls>），不是空图");
	eq(auds[0].props.src, "blob:b.mp3", "音频也吃本地把手（它这一轮没入库，没有别的源）");
	nomatch(auds[0].props.src, /^\/comfyui/, "音频没有假装能从资产库读回字节（没入库就没那条源）");
	eq(vids.length, 0, "这一拖没有视频文件 ⇒ 不该凭空冒出一个 <video>");
	match(textOf(root), "b.mp3", "卡片把文件名端出来（三类之外也是同样：名字 + 扩展名卡片）");
	// ③ X：只删这一项 + 同步摘掉对话框里那一条引用
	const ids = cardsOf(root).map((b) => b.props["data-attach-remove"]);
	eq(new Set(ids).size, 2, "两张卡片各有各的 ×（不会互相顶掉）");
	const draftBefore = log.draft;
	cardsOf(root)[1].props.onClick();
	eq(log.setDrafts.length, 1, "删卡片走的是宿主既有的 setDraft 一条通道（不是另起私路）");
	ok(revoked.includes("blob:b.mp3"), "删这一项顺手把它的 objectURL 释放了（缩略把手不留到死）");
	ok(!log.setDrafts[0].includes("b.mp3"), "对话框里那一条 @ 引用被摘掉了");
	ok(log.setDrafts[0].includes('@"D:\\dl\\a.png"'), "另一条引用（图片那张）原样留着：不误删别的卡片引用");
	ok(log.setDrafts[0].startsWith("帮我看这两张 "), "对话框里原有的字一格没动");
	ok(log.draft.length < draftBefore.length, "整段替换后确实短了一截");
	deepEq(posted.map((p) => p.url), ["/comfyui/assets/ingest"], "删卡片没有再敲任何路由：不删磁盘、不删资产库（也没有 DELETE 那条路）");
	root = h.drive(props("sA", log.draft));
	eq(cardsOf(root).length, 1, "托盘里只剩那一张图片卡片");
	// ④ 发送信号到 ⇒ 清空且只清一次
	V.comfySendMarkOf(V.comfySendWatchBox, "sA", 99);
	root = h.drive(props("sA", log.draft));
	eq(cardsOf(root).length, 0, "发送成功信号到 ⇒ 当前会话的托盘清空");
	ok(revoked.includes("blob:a.png"), "清空也把剩下那一项的 objectURL 释放了（不是只把数组抹掉）");
	eq(log.submits, 0, "清空这一路也不会替用户按发送（哨兵只是清理，不提交任何东西）");
	const stoneA = JSON.parse(String(storage.getItem(V.attachTrayStorageKeyOf("sA"))));
	deepEq(stoneA.items, [], "清空把这一格的卡片交空（已发的东西不会再留着等刷新）");
	eq(stoneA.baselineSeq, 99, "但这一格留着【水位】：这一发到第 99 号，刷新之后也认得（OBS-02，详见 §11）");
	ok(stoneA.at > 0, "顺手带上时间戳（跨会话 LRU 靠它，见 §6b）");
	eq(V.comfySendMarkOf(V.comfySendWatchBox, "sA", 98), false, "更小的 seq 不会再清一次（发送只清一次的底座：只认严格更大）");
	root = h.drive(props("sA", log.draft));
	eq(root, null, "清空之后托盘消隐（最后一项没了就收起，不占位）");
	// ⑤ 按 sessionId 记忆：切走的会话回来还在；别的会话不受牵连
	const hB = componentHarness(V.ComfyAttachTray, props("sB", "另一个会话 "));
	eq(hB.drive(), null, "切到没拖过文件的会话 ⇒ 不显示（记忆不串会话）");
	hB.unmount();
	const hC = componentHarness(V.ComfyAttachTray, props("sC", "第三会话 "));
	let rootC = hC.drive();
	doc.dispatch("drop", { type: "drop", target: rootComposer, dataTransfer: { types: ["Files"], files: [mkFile("keep.png", "image/png"), mkFile("clip.mp4", "video/mp4")], dropEffect: "" }, preventDefault() {}, stopPropagation() {} });
	await settle(20);
	rootC = hC.drive(props("sC", "第三会话 "));
	eq(cardsOf(rootC).length, 2, "第三个会话收下两枚");
	hC.unmount();
	const hC2 = componentHarness(V.ComfyAttachTray, props("sC", "第三会话 "));
	rootC = hC2.drive();
	rootC = hC2.drive(props("sC", "第三会话 "));
	eq(cardsOf(rootC).length, 2, "同一个会话切出去再回来：卡片还在（localStorage 按 sessionId 记忆）");
	match(JSON.stringify(rootC), "keep.png", "记忆带回了名字");
	match(JSON.stringify(rootC), "clip.mp4", "音视频那张也记得住");
	const backImgs = walk(rootC, (n) => n.tag === "img");
	eq(backImgs.length, 1, "切回来的会话里图片仍出缩略（记忆把入库路径带回来了）");
	match(backImgs[0].props.src, /\/comfyui\/assets\/raw\?path=/, "读回来的图片缩略回落资产库取源（那一刻的 objectURL 早就坏了，不能靠它）");
	nomatch(JSON.stringify(rootC), /blob:/, "读回来的一屏里没有残留的 objectURL（那种把手活不过一次刷新）");
	hC2.unmount();
	// ⑥ 没有会话 id：不渲染（宿主那槽位此刻没有 session）
	eq(h.drive({ sessionId: "" }) ?? null, null, "没有会话 id ⇒ 不渲染（不往 localStorage 堆无名条目）");
	h.unmount();
	eq(doc.listeners.get("drop").length, 0, "席位卸载把 document 上的监听拆干净（不留孤儿）");
	globalThis.URL.createObjectURL = urlCreateOriginal;
	globalThis.URL.revokeObjectURL = urlRevokeOriginal;
	delete globalThis.document;
	delete globalThis.window;
	delete globalThis.__DSH_HOST_PATHS__;
	delete globalThis.fetch;
}

section("10. 发送信号本身：只认 user/steering、只严格递增");
{
	const store = {
		k1: { kind: "user", data: { seq: 11 } },
		k2: { kind: "assistant", data: { seq: 12 } },
		k3: { kind: "steering", data: { seq: 9 } },
		k4: { kind: "context", data: { seq: 40 } },
	};
	const snapshot = { nodes: { get: (k) => store[k] }, locations: { getTurn: (t) => (t === 7 ? new Set(["k1", "k2", "k3", "k4"]) : null) } };
	eq(V.comfyUserNodeOf({ kind: "user" }), true, "用户发出去的那一发认");
	eq(V.comfyUserNodeOf({ kind: "steering" }), true, "转向（steering）也算用户发出去了");
	eq(V.comfyUserNodeOf({ kind: "assistant" }), false, "模型的回话不算发送");
	eq(V.comfyUserNodeOf({ kind: "context" }), false, "注入的上下文不算发送（否则一有上下文就误清空）");
	eq(V.comfyUserSeqOf({ data: { seq: 7 } }), 7, "seq 取 data.seq");
	eq(V.comfyUserSeqOf({ anchorSeq: 4 }), 4, "没有 data.seq 退到 anchorSeq");
	eq(V.comfyUserSeqOf({}), 0, "两个都没有 ⇒ 0（不猜）");
	eq(V.comfyUserSeqInTurnOf(snapshot, 7), 11, "只看这一回合的节点，取其中最大 seq（user=11 胜过 steering=9；assistant/context 不参与）");
	eq(V.comfyUserSeqInTurnOf(snapshot, 8), 0, "这一回合没有锚点 ⇒ 交 0（宁可不标记，也不去猜算哪一回合）");
	eq(V.comfyUserSeqInTurnOf(null, 7), 0, "读不到 store ⇒ 0");
	eq(V.comfyUserSeqInTurnOf(snapshot, "abc"), 0, "回合号不是数字 ⇒ 0");
	const box = { bySession: new Map(), subs: new Set() };
	const seen = [];
	const off = V.comfySendSubscribeOf(box, (id, seq) => seen.push([id, seq]));
	eq(V.comfySendMarkOf(box, "sX", 5), true, "第一发标记前进");
	eq(V.comfySendMarkOf(box, "sX", 5), false, "同一个 seq 再来一次不前进（只清一次的底座）");
	eq(V.comfySendMarkOf(box, "sX", 3), false, "更小的不前进（不会回退着重放）");
	eq(V.comfySendMarkOf(box, "sX", 9), true, "更大才前进");
	eq(V.comfySendGetOf(box, "sX"), 9, "盒子记住最大那发");
	deepEq(seen, [["sX", 5], ["sX", 9]], "订阅方只在前进时被通知（一次前进一次通知）");
	off();
	V.comfySendMarkOf(box, "sX", 12);
	eq(seen.length, 2, "退订之后不再被打扰（卸载不留订阅）");
	eq(V.comfySendMarkOf(box, "", 12), false, "没有会话 id ⇒ 不标记");
	eq(V.comfySendMarkOf(box, "sY", 0), false, "seq 0 ⇒ 不标记（0 是「没有基准」）");
	const hW = componentHarness(V.ComfySendWatchTurn, { sessionId: "sW", turn: 7, useChat: (sel) => sel(snapshot) });
	const outW = hW.drive();
	eq(outW, null, "哨兵不出图（它是监听器，不是界面）");
	eq(V.comfySendGetOf(V.comfySendWatchBox, "sW"), 11, "哨兵把这一回合最大的 user seq 记进了盒子（托盘清空就是吃这一路，不是监听输入变化）");
	hW.unmount();
	const hW2 = componentHarness(V.ComfySendWatchTurn, { sessionId: "sW2", turn: 8, useChat: (sel) => sel(snapshot) });
	hW2.drive();
	eq(V.comfySendGetOf(V.comfySendWatchBox, "sW2"), 0, "读不到回合锚点 ⇒ 不标记（不因为读不到就误清空）");
	hW2.unmount();
}

section("11. 刷新／重挂载之后，已发的卡片不复活（观察 OBS-02：水位落盘，不靠内存盒子）");
{
	const mem = new Map();
	const storage = {
		getItem: (k) => (mem.has(k) ? mem.get(k) : null),
		setItem: (k, v) => { mem.set(k, String(v)); },
		removeItem: (k) => { mem.delete(k); },
		key: (i) => { const ks = Array.from(mem.keys()); return i < ks.length ? ks[i] : null; },
	};
	Object.defineProperty(storage, "length", { get: () => mem.size });
	globalThis.window = { localStorage: storage };
	const rootZone = { __surface: "composer", contains: null, getAttribute: (n) => (n === "data-asset-drop-surface" ? "composer" : null) };
	rootZone.contains = (t) => t === rootZone;
	const doc = {
		listeners: new Map(),
		addEventListener: (kind, fn) => { const arr = doc.listeners.get(kind) ?? []; arr.push(fn); doc.listeners.set(kind, arr); },
		removeEventListener: (kind, fn) => { const arr = doc.listeners.get(kind) ?? []; const i = arr.findIndex((x) => x === fn); if (i >= 0) arr.splice(i, 1); },
		querySelectorAll: () => [rootZone],
		dispatch: (kind, event) => { for (const fn of (doc.listeners.get(kind) ?? []).slice()) fn(event); },
	};
	globalThis.document = doc;
	globalThis.__DSH_HOST_PATHS__ = { pathFor: (f) => `D:\\dl\\${f.name}` };
	const urlCreate = globalThis.URL.createObjectURL;
	const urlRevoke = globalThis.URL.revokeObjectURL;
	globalThis.URL.createObjectURL = (f) => `blob:${f && f.name ? f.name : "x"}`;
	globalThis.URL.revokeObjectURL = () => {};
	const posted = [];
	globalThis.fetch = async (url, init) => {
		posted.push({ url, method: init && init.method });
		return { ok: true, status: 200, json: async () => ({ ok: true, path: "assets/v1/input/r.png", sha256: "1".repeat(64) }) };
	};
	const log = { inserts: [], setDrafts: [], submits: 0, rev: 1, draft: "看图 " };
	const actions = {
		captureInsertion: () => ({ draftRev: log.rev, selectionStart: log.draft.length, selectionEnd: log.draft.length }),
		insertText: (text) => { log.inserts.push(text); log.draft += text; return true; },
		setDraft: (text) => { log.setDrafts.push(text); log.draft = text; return true; },
		submit: () => { log.submits += 1; return true; },
	};
	const props = (sessionId) => ({ sessionId, inputActions: actions, input: { draft: log.draft, draftRev: log.rev } });
	const cardsOf = (root) => walk(root, (n) => n.props && n.props["data-attach-remove"] !== undefined);
	const dropFile = (name, type) => doc.dispatch("drop", {
		type: "drop", target: rootZone, dataTransfer: { types: ["Files"], files: [mkFile(name, type)], dropEffect: "" }, preventDefault() {}, stopPropagation() {},
	});

	const h1 = componentHarness(V.ComfyAttachTray, props("sReload"));
	let root = h1.drive();
	dropFile("r.png", "image/png");
	await settle(20);
	root = h1.drive(props("sReload"));
	eq(cardsOf(root).length, 1, "先坐实：这一会话此刻确实有一张【待发】的卡片");
	eq(JSON.parse(String(storage.getItem(V.attachTrayStorageKeyOf("sReload")))).items.length, 1, "落盘的记录里此刻有一张卡片");
	// 用户按了发送：哨兵报上来 seq 12 ⇒ 托盘清空
	V.comfySendMarkOf(V.comfySendWatchBox, "sReload", 12);
	root = h1.drive(props("sReload"));
	eq(root, null, "发送之后托盘消隐（§9 已钉过，这里只当前置）");
	const stone = JSON.parse(String(storage.getItem(V.attachTrayStorageKeyOf("sReload"))));
	deepEq(stone.items, [], "清空＝把卡片交空，【不是】把这一格删掉（OBS-02 的落点就在这一格）");
	eq(stone.baselineSeq, 12, "水位（这一发到第 12 号）留在落盘记录里：刷新之后也认得这一发");
	ok(stone.at > 0, "留水位那一发也补了时间戳（OBS-01 的 LRU 就认这个字段）");
	h1.unmount();
	// 模拟刷新：内存里的发送水位整个清空，只剩 localStorage（用户看到「旧卡片复活」的那一刻就是这个状态）
	V.comfySendWatchBox.bySession.clear();
	eq(V.comfySendGetOf(V.comfySendWatchBox, "sReload"), 0, "此刻内存盒子确实是空的");
	const h2 = componentHarness(V.ComfyAttachTray, props("sReload"));
	let root2 = h2.drive();
	root2 = h2.drive(props("sReload"));
	eq(root2, null, "内存水位空了、哨兵也还没报 ⇒ 重新挂载【不复活】已发的卡片（OBS-02 要的就是这一发）");
	eq(log.inserts.length, 1, "重挂载没有自动再插一条 @ 引用：不会有『看起来没发』的旧卡片诱导第二次发送");
	deepEq(posted.map((p) => p.url), ["/comfyui/assets/ingest"], "重挂载也没有再敲一次资产入库（已发的那一发不重演）");
	// 托盘没死：之后再拖一张进来照样收下，而且水位不被吐回去
	dropFile("next.png", "image/png");
	await settle(20);
	root2 = h2.drive(props("sReload"));
	eq(cardsOf(root2).length, 1, "发送之后重新拖进来的卡片照常收下（清空不是把托盘打死）");
	const storedAfter = JSON.parse(String(storage.getItem(V.attachTrayStorageKeyOf("sReload"))));
	eq(storedAfter.baselineSeq, 12, "新的记录仍带着那道水位：下次刷新不会把 12 之前那批认成待发");
	eq(storedAfter.items.length, 1, "新的记录里只有这一张新卡片");
	eq(storedAfter.items[0].addedSeq, 12, "新卡片的出生基准＝当前水位（这才叫「在那一发之后加的」）");
	h2.unmount();
	// 兜底：这一别期间插件不在场（没人替我们抬水位）⇒ 哨兵补报之后旧卡片必须清掉，并把水位补落盘
	storage.setItem(V.attachTrayStorageKeyOf("sBlind"), JSON.stringify({ v: 1, baselineSeq: 3, items: [{ id: "b1", name: "sent.png", kind: "image", storePath: "assets/v1/input/sent.png", ref: '@"D:\\dl\\sent.png"', refState: "inserted" }] }));
	V.comfySendMarkOf(V.comfySendWatchBox, "sBlind", 21);
	const h3 = componentHarness(V.ComfyAttachTray, props("sBlind"));
	eq(h3.drive(), null, "第一屏还没读到记忆（读记忆是 effect 下一屏才落地），先把哨兵补报的水位摆好");
	eq(h3.drive(props("sBlind")), null, "这一别期间发掉了 ⇒ 读回来的旧卡片不显示（内存盒子还在，兜底走的是那条 staleBySend）");
	const blindStone = JSON.parse(String(storage.getItem(V.attachTrayStorageKeyOf("sBlind"))));
	deepEq(blindStone.items, [], "兜底也落同一份形状：卡片交空、键不删");
	eq(blindStone.baselineSeq, 21, "兜底顺手把补报的水位写回那一格：下次刷新无需再等哨兵");
	h3.unmount();
	// 兼容：上一版那种【没有 at】的记录，没发过就照旧读回卡片（OBS-01 只影响还剩几格，不影响这一格里有什么）
	storage.setItem(V.attachTrayStorageKeyOf("sLegacy"), JSON.stringify({ v: 1, baselineSeq: 0, items: [{ id: "L", name: "legacy.png", kind: "image", storePath: "assets/v1/input/L.png", ref: '@"D:\\dl\\legacy.png"', refState: "inserted" }] }));
	const h4 = componentHarness(V.ComfyAttachTray, props("sLegacy"));
	h4.drive();
	eq(cardsOf(h4.drive(props("sLegacy"))).length, 1, "没有 at 的旧记录、也没发过 ⇒ 卡片照旧读回（换代绝不弄丢用户还没发的东西）");
	eq(JSON.parse(String(storage.getItem(V.attachTrayStorageKeyOf("sLegacy")))).items.length, 1, "读回来这一趟也没把旧记录写成空壳（记忆原样在那儿）");
	h4.unmount();
	// 换会话的那一屏：sessionId 换了、items 还是上一会话那份 ⇒ 不许把它写进这一会话的键里（串会话就发生在这一刻）
	const propsOf = (sessionId) => ({ sessionId, inputActions: actions, input: { draft: log.draft, draftRev: log.rev } });
	const hX = componentHarness(V.ComfyAttachTray, propsOf("sX"));
	hX.drive();
	dropFile("owner.png", "image/png");
	await settle(20);
	eq(cardsOf(hX.drive(propsOf("sX"))).length, 1, "sX 里此刻有一张卡片");
	hX.drive(propsOf("sY"));
	const yRaw = mem.get(V.attachTrayStorageKeyOf("sY"));
	ok(yRaw === undefined || JSON.parse(String(yRaw)).items.length === 0, "换到 sY 的第一屏没有把 sX 的卡片写进 sY 的键里：写入只认「这份数组是我替哪一格造出来的」");
	hX.drive(propsOf("sY"));
	const xRaw = JSON.parse(String(mem.get(V.attachTrayStorageKeyOf("sX"))));
	eq(xRaw.items.length, 1, "sX 那一格仍然是它自己的那一张（没被换会话那一屏的写入掏空）");
	eq(xRaw.items[0].name, "owner.png", "内容也没串味：sX 记得的还是 sX 的文件");
	hX.unmount();
	// 从没装过附件的会话：发送／清空都不该在 localStorage 里凭空造一格
	V.attachTrayMarkOf(storage, "sNever", 0);
	eq(mem.has(V.attachTrayStorageKeyOf("sNever")), false, "两头都空 ⇒ 不造格子（水位只在真学到东西的那一格上）");
	V.comfySendMarkOf(V.comfySendWatchBox, "sNever2", 4);
	const h5 = componentHarness(V.ComfyAttachTray, props("sNever2"));
	h5.drive();
	h5.drive(props("sNever2"));
	eq(mem.has(V.attachTrayStorageKeyOf("sNever2")), false, "只是切进来又切走、什么也没拖 ⇒ 仍然不造格子（不然 OBS-01 那顶帽会被空壳喂满）");
	h5.unmount();
	globalThis.URL.createObjectURL = urlCreate;
	globalThis.URL.revokeObjectURL = urlRevoke;
	delete globalThis.document;
	delete globalThis.window;
	delete globalThis.__DSH_HOST_PATHS__;
	delete globalThis.fetch;
}

/* ============ 收尾 ============ */
console.log(`\n合计：${checks} 枚断言，失败 ${fails.length} 枚`);
if (fails.length > 0) {
	for (const f of fails) console.log(`  ✗ ${f}`);
	console.log("FAILED");
	process.exit(1);
}
console.log("ALL PASS — v1.0.1 R6 对话框上方附件托盘（客户端）钉住了");
console.log([
	"",
	"OUTSTANDING（这一发证不到，必须真机看）：",
	"  1) 真宿主是否把 zone={session,input} 交给 conversation.input.dock 席位：props.input.draft / draftRev 实际到位否；",
	"     不到位时组件会退到 ownerProps.input、useInput 两档，都读不到就只删卡片并把话说明白（桩里已跑过那条降级）。",
	"  2) 真操作系统的拖拽时序：dragenter/dragleave 在跨元素移动时的抖动；1.0.2 R3 起那枚计时器是【鼠标停了帽】" +
		"（" + V.ATTACH_TRAY_DRAG_DRIFT_MS + "ms，每来一发拖拽信号就重新武装），按 Esc 取消拖拽最迟这么多毫秒收掉托盘 —— " +
		"真拖拽里 dragover 的实际频率、以及手停多久算「停了」合不合手，只有真机能判（桩里钉的是信号序列与帽的取值范围）。",
	"     真浏览器里 URL.createObjectURL 的缩略图质量与释放时机（桩里只钉了「造把手/只释放 blob:」）。",
	"  3) 托盘与对话框卡片是否【像素级同宽】、以及「上限对齐输入框文本区」在真宿主令牌下的实际高度（桩只钉了样式字面量用同源令牌）。" +
		"1.0.2 R3 的空托盘接收条（minHeight " + V.ATTACH_TRAY_INTAKE_MIN_HEIGHT + "）只在【有文件正在被拖】时出现，" +
		"它把 composer 那一格顶高多少、与输入框接得顺不顺，也要真机看。",
	"  4) 真发送事件到达那一刻的清空时机（是否在同屏渲染前）、以及 Ctrl+Z 在真宿主草稿里的实际行为（setDraft 整段替换，已知不能单独撤销那次删除）。",
	"  5) 音视频这一轮【不进资产库】仍是产品口径（服务端「收下」那条路只认图片）；1.0.2 R5 起卡片上不再解释机制，" +
		"只印「已放进对话框（这一项没有入库）。」——真要把音视频也入库时另开需求，届时这条 note 与夹具里的字符串一起翻面。",
	"  6) 跨会话帽（OBS-01）= 最近 8 格：真机上切过 9 个会话再切回最旧那一格，那张【还没发】的卡片会被剪掉（本机的 TTS 结果、扩图卡都是同一档）。",
	"     够不够用、要不要给用户一条「清掉所有会话的附件托盘记忆」的出口，请在评审里判一句；桩里只钉了『只剪自己前缀、当前会话不挤掉、旧记录先淘汰』这三条机制。",
	"  7) 发送那一刻插件完全不在场（另一个窗口发的、或插件装载晚于那一发）：内存与落盘都没有水位，读回来会有一屏旧卡片，",
	"     直到回合尾哨兵补报才清（同一任务内的下一次 effect，用户点不到；桩里钉的是补报之后卡片清掉 + 水位补落盘）。真机确认这一屏不会闪到可被误点。",
	"  8) 1.0.2 R4 的【即时通道】假设这一格拿得到会话作用域的标准 props 里的 useConversation（docs/1.0.0-input-chain-recon.md:46 那份 SessionStandardProps），",
	"     并且那份快照里能枚举到 user 节点（本仓没有宿主源码，判点只按本机实测过的三档形状 duck-type：nodes 可枚举 / snapshot.order / timeline.turnOrder+locations.getTurn）。",
	"     两档都读不到 ⇒ 交 0、什么都不清，清空退回回合尾哨兵那条老路（回合关闭那一刻，晚于发送当刻）。真机要看的是：点发送的【同一屏】卡片就没了、",
	"     发送失败或取消那一发不误清、以及发送后又拖进来的那几项留在托盘里（这三条桩里都钉了，钉的是桩快照，不是宿主快照）。",
].join("\n"));
