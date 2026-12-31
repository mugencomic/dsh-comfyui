#!/usr/bin/env node
/* tests/verify-1.0.2-fix-preview-gallery.mjs — dsh-comfyui 1.0.2 反馈轮 需求③（T3 前端/路由）
 *
 * 用户 m00511（两份真机会话日志 s1 / s2）：「在某些时候，局部重绘无法展示出蒙版图、画廊内没有出现产物」，
 * 并补一句「蒙版结果的持久化和记忆态仍有问题」；m00822 补充：「蒙版与每个预览表（预览卡）一一对应，
 * 记忆态应按预览表 id 直接复用」。这个文件钉六件事，全部离线（不连 ComfyUI、不写仓库、不碰真资产根：
 * 取图那一段的夹具在 os.tmpdir 里，跑完删）：
 *
 * §1 服务端取图闸（s1 底图/蒙版为什么整块空着）：那张原图实测 32,787,858 字节，上限 33,554,432（32 MiB）
 *    ⇒ 【不是】尺寸闸挡的。真正的根因是「这条路径按谁的目录 resolve」：工具回执上给的是插件数据目录那侧的
 *    相对串（assets\v1\sessions\session-…\image\x.png），board 路由按会话工作区 resolve
 *    （lib/routes/inpaint.js:259）、宿主那条 /comfyui/assets/raw 按进程工作目录 resolve
 *    （lib/routes/assets.js:963）⇒ 同一个相对串两边都拼不中：前者铸不出取图票（board 只留一句
 *    「这张原图不在盘上」，source.url 为空，底图和蒙版格就都空着），后者 400
 *    "path must be inside the plugin's tmp or sessions store"。这一节钉的是同一张图一旦【绝对】就通：
 *    铸票 + 读回对这张合规资产图必须通，并把「取不回时说什么」钉死 —— 越界 / 超尺寸 / 非位图 / 相对路径
 *    四种码各有一条中文（客户端 §2 念的就是这一份）。
 * §2 卡片底图的三条取法与失败可见：签名票第一路；image 本身就是资产回执那种相对串时（s1 正是这一形状），
 *    第二路走宿主那条只发受管资产根的 /comfyui/assets/raw；第三路 = 现读 /comfyui/client-config 的
 *    assetRoots（lib/asset-roots.js:347 摊平的三份绝对根），按相对串自己指的那一份拼成绝对路径，再交回
 *    同一条路由 —— s1 现场靠这一条救回底图。三条都失败 ⇒ 常驻行只留一枚短状态
 *    （0.9.6 那条「编辑表里没有一句引导文字」的钉要继续绿），原因与办法进可展开的「细节」层。
 * §3 卡片「提交修改」的产物进回合画廊：实时那一路按 cardRun 认回本卡的 callId（服务端那条作业行
 *    callId / toolName 都是空串，lib/runtime.js:5715），刷新那一路读本卡快照里的产物行；按 cardRun
 *    去重；同一张卡的几次提交仍是一轮；既有三路（在飞作业 / 产物带 / 持久账本）不回归。
 * §4 提交失败的真实原因：502 那种 failures 对象数组（服务端 join 出来是 [object Object]）、
 *    带 node_errors 的 400、只有 error 文本的 500 —— 三种形状都要出「一句人话 + 可展开明细」。
 * §5 cardId（1:1 蒙版记忆）：两份 body + 两份 query 都带本卡 id；id 形状与服务端 inpaintCardIdOf 同形；
 *    两份 body 的每个键都在服务端白名单里（validateInpaintRunBody / INPAINT_MASK_BODY_FIELDS /
 *    INPAINT_QUERY_FIELDS 都不报未知字段）；同一张卡换条目、换原图，id 不变 ⇒ 寻址的还是那一份蒙版。
 * §6 预览卡挂载不回归：只有 preview 真值那次 comfy_inpaint 调用挂编辑表，每个 callId 一张，
 *    失败那次丢掉，非 preview 的直跑根本不进这份 fold。
 *
 * 离线 + 自变异：
 *   node tests/verify-1.0.2-fix-preview-gallery.mjs                # 必须 exit 0
 *   node tests/verify-1.0.2-fix-preview-gallery.mjs --src=<副本>   # 副本缺了上面任一锚点时必须 exit 1
 */
import { readFileSync, mkdtempSync, mkdirSync, openSync, writeSync, ftruncateSync, closeSync, truncateSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
/* 服务端那三份只【读】：这一轮的 t1/t2 已经把 cardId 与失败明细的形状钉死了，这里做对账，一个字不改它们。 */
import { OUTPAINT_SOURCE_MAX_BYTES, outpaintSourceGuard, outpaintSourceTicket } from "../lib/routes/outpaint.js";
import { INPAINT_MASK_BODY_FIELDS, INPAINT_QUERY_FIELDS, inpaintQueryError } from "../lib/routes/inpaint.js";
import { INPAINT_CARD_ID_MAX_LEN, INPAINT_CARD_ID_MIN_LEN, INPAINT_RUN_FIELDS, inpaintCardIdOf, validateInpaintRunBody } from "../lib/inpaint.js";

const SRC_FLAG = "--src=";
const srcArg = process.argv.find((item) => item.startsWith(SRC_FLAG));
const CLIENT_PATH = srcArg ? srcArg.slice(SRC_FLAG.length) : join(import.meta.dirname, "..", "client", "index.js");
const CLIENT_SRC = readFileSync(CLIENT_PATH, "utf8");
console.log(`client source: ${CLIENT_PATH} (${CLIENT_SRC.length} chars)`);

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) =>
	ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const deepEq = (actual, expected, what) =>
	ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const match = (value, re, what) => ok(re.test(String(value)), `${what} —— 期望匹配 ${re}，实得 ${JSON.stringify(String(value))}`);
const nomatch = (value, re, what) => ok(!re.test(String(value)), `${what} —— 不该出现 ${re}，实得 ${JSON.stringify(String(value).slice(0, 200))}`);
const has = (value, needle, what) => ok(String(value).includes(needle), `${what} —— 该当包含「${needle}」，实得 ${JSON.stringify(String(value).slice(0, 240))}`);
/* 源码级钉走这一对：client/index.js 是 1.13 MB 的整份源码，失败时把整份打出来既读不动也把日志冲爆，
   所以只打匹配窗口前后各 160 字。 */
const srcWindow = (re) => {
	const found = re.exec(CLIENT_SRC);
	if (found === null) return "(没有匹配)";
	const from = Math.max(0, found.index - 160);
	return JSON.stringify(CLIENT_SRC.slice(from, found.index + found[0].length + 160));
};
const srcMatch = (re, what) => ok(re.test(CLIENT_SRC), `${what} —— 期望源码里出现 ${re}；匹配点上下文 ${srcWindow(re)}`);
const srcNomatch = (re, what) => ok(!re.test(CLIENT_SRC), `${what} —— 源码里不该出现 ${re}，却匹配到 ${srcWindow(re)}`);
const section = (title) => console.log(`\n--- ${title} ---`);
/* 切片锚点用源码里现成的字符串，不用行号（同 0.9.6 / 0.9.7 / 1.0.1 那批夹具的写法）：锚点找不到就是红。 */
const cut = (from, to, what, src = CLIENT_SRC) => {
	const i = src.indexOf(from);
	const j = src.indexOf(to, i + from.length);
	ok(i >= 0, `${what}：起始锚点在源码里找得到（「${from.slice(0, 40)}…」）`);
	ok(j > i, `${what}：结束锚点在起始锚点之后（「${to.slice(0, 40)}…」）`);
	return i >= 0 && j > i ? src.slice(i, j) : "";
};
const evaluate = (code, names, injections, what) => {
	try {
		const keys = Object.keys(injections);
		const factory = new Function(...keys, `${code}
		return { ${names.join(", ")} };`);
		return { made: true, out: factory(...keys.map((key) => injections[key])) };
	} catch (error) {
		ok(false, `${what}：切片求值失败 —— ${error && error.message}`);
		return { made: false, out: {} };
	}
};

/* ---- 三份切片：卡片区纯函数 / 回合画廊那一段 / fold 要复用的两条失败谓辞 + 资产取图那一条 ---- */
const ASSET_RAW_SRC = cut("const assetRawSrcOf = (file) =>", ";", "资产 raw 取图那一行");
const RAW_A = evaluate(ASSET_RAW_SRC, ["assetRawSrcOf"], {}, "assetRawSrcOf").out;
const EVT_SRC = cut("const galleryEventTurn = (event) => {", "const galleryChunkTool = (event) => {", "回合事件取 turn");
const EVT = evaluate(EVT_SRC, ["galleryEventTurn"], {}, "galleryEventTurn").out;
const RES_SRC = cut("const outpaintResultTextOf = (content) => {", "/* 0.9.2 ②（真机②）：这张可编辑预览表", "结果失败谓辞那一组");
const RES = evaluate(RES_SRC, ["outpaintResultTextOf", "outpaintPayloadFailedText", "outpaintResultFailedOf", "outpaintResultCallIdOf"], {}, "outpaintResult* 那一组").out;
/* 局部重绘那一段：从这张卡的 Definition 名字起，到 notes 过滤器止 —— 折叠态、本地快照、galleryRounds 行、
   请求载荷、1.0.2 新加的取图/失败明细函数全在这一段里（同一份源码，不抄副本）。 */
const INPAINT_SRC = cut("const INPAINT_FORM_NODE_KIND = \"comfyui-inpaint-form\";", "const inpaintBoardNotesOf = (payload) =>", "局部重绘卡片区");
const A = evaluate(INPAINT_SRC, [
	"INPAINT_FORM_TOOL_NAME",
	"INPAINT_CARD_RUN_PATTERN",
	"INPAINT_CARD_PREFS_PREFIX",
	"INPAINT_CARD_GALLERY_MAX",
	"inpaintFlagOf",
	"inpaintFormPreviewCallOf",
	"inpaintFormInit",
	"inpaintFormFold",
	"inpaintFormNodeValue",
	"inpaintReceiptCardIdOf",
	"INPAINT_ASSET_ROOTS_ROUTE",
	"INPAINT_ASSET_ROOT_KEYS",
	"INPAINT_ASSET_ROOT_SEGMENT_KEYS",
	"inpaintAssetRootsBox",
	"inpaintAssetRootsNotify",
	"inpaintAssetRootsFromConfigOf",
	"inpaintAssetRelativeTailOf",
	"inpaintAssetAbsolutePathOf",
	"inpaintCardRunOf",
	"inpaintPreviewCardIdOf",
	"inpaintCardPrefKeyOf",
	"inpaintCardPrefKeysOf",
	"inpaintCardPrefsReadOf",
	"inpaintCardPrefsWriteOf",
	"inpaintCardGalleryRowOf",
	"inpaintCardGalleryRowsOf",
	"inpaintCardGalleryMergeOf",
	"inpaintBoardQueryOf",
	"inpaintMaskQueryOf",
	"inpaintMaskSaveBodyOf",
	"inpaintRunBodyOf",
	"inpaintBoardSourceReasonOf",
	"inpaintBoardCardIdOf",
	"inpaintAssetServableImageOf",
	"inpaintCardSourceAttemptsOf",
	"inpaintCardSourceFailureNoteOf",
	"inpaintCardSourceFailureDetailOf",
	"inpaintRunFailureOf",
], {
	assetRawSrcOf: RAW_A.assetRawSrcOf,
	galleryEventTurn: EVT.galleryEventTurn,
	outpaintResultFailedOf: RES.outpaintResultFailedOf,
	outpaintResultCallIdOf: RES.outpaintResultCallIdOf,
	window: { URLSearchParams },
}, "局部重绘卡片区").out;

/* 回合画廊那一段（含这一轮新加的 cardRun 索引与「读快照产物行」那一路）。注入的是卡片区那几枚纯函数，
   于是一条产物行从【卡片快照】到【回合画廊那一格】走的是两段真源码，中间没有副本。 */
const GALLERY_SRC = cut("/* ---- 0.3.0 live-draw helpers", "/* ---- /live-draw helpers ---- */", "回合画廊那一段");

/* ================= §1 服务端取图：s1 那张 32,787,858 字节的资产原图 ================= */
section("§1 取图闸：s1 那张 PNG 铸得出票、guard 取得回；取不回的四种码各有中文");

const S1_BYTES = 32_787_858; // 用户日志里那份原图的真实字节数（assets\\v1\\sessions\\session-3eac85ce-…\\image\\qwen2.1---layerstyle-home-1_00007_.png）
const S1_SID = "session-3eac85ce-25f2-428a-95ff-979d518c3b2a"; // 同一份日志里【原图所属】那个会话目录名
ok(S1_BYTES < OUTPAINT_SOURCE_MAX_BYTES, `§1 s1 那张原图（${S1_BYTES} 字节）在 32 MiB 预览取图上限之内 ⇒ 「蒙版图不显示」不是尺寸闸挡的`);
eq(OUTPAINT_SOURCE_MAX_BYTES, 33_554_432, "§1 上限就是 32 MiB 那个数（33,554,432），别被四舍五入的说法糊过去");

const FIX = mkdtempSync(join(tmpdir(), "dsh-t3-"));
try {
	/* 夹具照 s1 的【真实形状】：资产根下 sessions/<会话>/image/<名字>.png。字节数用 truncate 撑出稀疏文件 ——
	   guard 只看扩展名/文件头/字节数，从不解码像素，所以稀疏文件与真图在这条路由上等价。 */
	const s1Dir = join(FIX, "assets", "v1", "sessions", S1_SID, "image");
	mkdirSync(s1Dir, { recursive: true });
	const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const sparsePng = (file, size) => {
		const fd = openSync(file, "w");
		try {
			writeSync(fd, PNG_MAGIC);
			ftruncateSync(fd, size);
		} finally {
			closeSync(fd);
		}
	};
	const s1File = join(s1Dir, "qwen2.1---layerstyle-home-1_00007_.png");
	sparsePng(s1File, S1_BYTES);
	eq(statSync(s1File).size, S1_BYTES, "§1 夹具字节数就是日志里那个 32,787,858");

	const ticket = outpaintSourceTicket({ image: s1File, sessionId: S1_SID, cwd: FIX });
	eq(ticket.code, "ok", "§1 board 给这张资产原图铸票 ⇒ code ok");
	has(ticket.url, "sig=", "§1 铸出来的取图 URL 带签名（能力票那条通道）");
	has(ticket.url, `sessionId=${S1_SID}`, "§1 取图 URL 带 sessionId（无签名时靠它认插件资产根）");
	const signedQ = new URLSearchParams(ticket.url.slice(ticket.url.indexOf("?") + 1));
	const got = outpaintSourceGuard({ image: signedQ.get("image"), sessionId: signedQ.get("sessionId"), sig: signedQ.get("sig"), roots: [] });
	eq(got.code, "ok", "§1 拿这张铸出来的票去读回 ⇒ 取得回（roots 传空数组都放行：票就是能力票）");
	eq(got.signed, true, "§1 这一发确实靠签名放行，不是靠根判定");
	eq(got.size, S1_BYTES, "§1 读回的字节数与原图一致");
	eq(got.mime, "image/png", "§1 读回的 media type = image/png（浏览器能内联，底图才画得出来）");

	/* 同一张图，不带票：落在给定根内放行；不在给定根内 ⇒ 必须给一条说得清原因的 400（客户端 §2 念的就是它）。 */
	const inRoots = outpaintSourceGuard({ image: s1File, roots: [FIX] });
	eq(inRoots.error, null, "§1 不带票但落在允许根内 ⇒ 放行（根判定这条通道没被票改动）");
	eq(inRoots.signed, false, "§1 上一条放行不是靠票（票判定与根判定两条独立通道）");
	const outRoots = outpaintSourceGuard({ image: s1File, roots: [] });
	eq(outRoots.code, "out-of-roots", "§1 不带票又不在根内 ⇒ 明确码位 out-of-roots");
	eq(outRoots.errorCode, 400, "§1 越界是 400，不是 404（不能变成「路径存不存在」的探测口）");
	has(outRoots.error, "原图不在允许的范围里", "§1 越界那句中文点名「不在允许的范围里」");

	/* s1 的另一半：回执上给的是【相对串】。相对路径铸不出票（也读不回）——这正是 §2 那条资产兜底取法存在的原因。 */
	const relTicket = outpaintSourceTicket({ image: join("assets", "v1", "sessions", S1_SID, "image", "qwen2.1---layerstyle-home-1_00007_.png"), sessionId: S1_SID, cwd: FIX, base: FIX });
	eq(relTicket.url, null, "§1 相对路径铸不出票（服务端不猜工作区）");
	eq(relTicket.code, "not-absolute", "§1 相对路径的码位 = not-absolute");
	has(relTicket.note, "会话工作区", "§1 相对路径那句 note 点名会话工作区（卡片把它转述给用户）");
	/* 客户端第三条腿要拼的就是这条绝对路径：拼中之所以有用，是因为【拼中之后的那张图本来就在那儿】——
	   同一条资格判定立刻铸得出票。§2 下面把「相对串 → 绝对路径」那一步单独钉，这里钉拼中之后的结果。 */
	const joinedFromRel = join(FIX, "assets", "v1", "sessions", S1_SID, "image", "qwen2.1---layerstyle-home-1_00007_.png");
	const joinedTicket = outpaintSourceTicket({ image: joinedFromRel, sessionId: S1_SID, cwd: FIX });
	eq(joinedTicket.code, "ok", "§1 相对串按资产根拼成绝对路径之后，同一条图铸得出票（s1 缺的就是这一步）");
	eq(outpaintSourceGuard({ image: joinedFromRel, roots: [FIX] }).code, "ok", "§1 拼出来的那条在受管资产根内 ⇒ 宿主那条资产路由发得动它");

	/* 超限 / 非位图 两条：铸侧与读侧同一口径，各有中文。 */
	const bigFile = join(s1Dir, "oversize.png");
	writeFileSync(bigFile, Buffer.alloc(1));
	truncateSync(bigFile, OUTPAINT_SOURCE_MAX_BYTES + 1);
	eq(outpaintSourceTicket({ image: bigFile, sessionId: S1_SID, cwd: FIX }).code, "too-large", "§1 超限的图铸侧给 too-large（不铸 URL）");
	const bigGuard = outpaintSourceGuard({ image: bigFile, roots: [FIX] });
	eq(bigGuard.code, "too-large", "§1 超限的图读侧同样给 too-large（铸与读同一套资格判定）");
	has(bigGuard.error, "超过预览取图上限", "§1 超限那句点名上限");
	const txt = join(s1Dir, "note.txt");
	writeFileSync(txt, "not an image");
	eq(outpaintSourceTicket({ image: txt, sessionId: S1_SID, cwd: FIX }).code, "ext", "§1 非位图扩展名铸侧给 ext");
	eq(outpaintSourceGuard({ image: txt, roots: [FIX] }).code, "ext", "§1 非位图扩展名读侧给 ext（同一口径）");

	/* s2 那个形状：宿主附件是【无扩展名】的内容寻址文件，文件头是 PNG ⇒ 铸与读都要放行，
	   否则「卡片提交前一切正常、提交后取不回原图」这类分叉又会各自出现。 */
	const bareDir = join(FIX, "attachments");
	mkdirSync(bareDir, { recursive: true });
	const bare = join(bareDir, "ab1101c0ffee");
	const bareFd = openSync(bare, "w");
	try {
		writeSync(bareFd, Buffer.concat([PNG_MAGIC, Buffer.from("IHDR")]));
		ftruncateSync(bareFd, 4096);
	} finally {
		closeSync(bareFd);
	}
	const bareTicket = outpaintSourceTicket({ image: bare, cwd: FIX });
	eq(bareTicket.code, "ok", "§1 无扩展名的附件原图（文件头是 PNG）铸得出票");
	eq(outpaintSourceGuard({ image: bare, roots: [bareDir] }).code, "ok", "§1 同一张无扩展名原图读得回（铸与读同进同退）");

	/* ================= §2 卡片底图的两条取法与失败可见 ================= */
	section("§2 卡片取图：签名票 + 受管资产路由 + 按资产根拼绝对路径三条腿；三条都失败时短状态常驻、原因进细节");

	// s1 回执上那个相对串（Windows 反斜杠形状）与正斜杠形状都要认；桌面绝对路径不许硬猜。
	const s1RelWin = "assets\\v1\\sessions\\session-3eac85ce-25f2-428a-95ff-979d518c3b2a\\image\\qwen2.1---layerstyle-home-1_00007_.png";
	const s1RelPos = "assets/v1/sessions/session-3eac85ce-25f2-428a-95ff-979d518c3b2a/image/qwen2.1---layerstyle-home-1_00007_.png";
	eq(A.inpaintAssetServableImageOf(s1RelWin), true, "§2 回执上那种 assets\\v1\\sessions\\… 相对串认得（s1 就是这个形状）");
	eq(A.inpaintAssetServableImageOf(s1RelPos), true, "§2 同一形状的 assets/v1/… 也认得");
	eq(A.inpaintAssetServableImageOf("C:\\Users\\me\\Desktop\\原图.png"), false, "§2 桌面绝对路径不当资产图硬猜（那条路由只发受管资产根）");
	eq(A.inpaintAssetServableImageOf(""), false, "§2 空 image 不认");

	// board 没给 source.url 时（s1 现场）：仍要有一条能试的取法，且只有那一条。
	const relAttempts = A.inpaintCardSourceAttemptsOf("", s1RelWin);
	deepEq(relAttempts, [RAW_A.assetRawSrcOf(s1RelWin)], "§2 board 铸不出票时，资产根那条兜底取法顶上（这就是「蒙版图仍能显示」的那一条腿）");
	has(relAttempts[0], "/comfyui/assets/raw?path=", "§2 兜底那条走宿主发受管资产根的那条路由");
	const bothAttempts = A.inpaintCardSourceAttemptsOf(ticket.url, s1RelWin);
	eq(bothAttempts.length, 2, "§2 有签名票时两条都排：票在前、资产兜底在后");
	eq(bothAttempts[0], ticket.url, "§2 排第一的仍是服务端铸的那张票（不改写、不重排）");
	deepEq(A.inpaintCardSourceAttemptsOf("", "C:\\Users\\me\\Desktop\\原图.png"), [], "§2 根外原图没有兜底取法 ⇒ 不硬猜，交给 §2 下面那条原因说明");
	eq(A.inpaintCardSourceAttemptsOf(ticket.url, ticket.url).length, 1, "§2 source.url 与兜底同一条时不去重成两条");

	/* 第三条腿（s1 现场真正救回底图的那一条）：两条现成的取法为什么都拼不中 ——
	   board 路由按【会话工作区】resolve（lib/routes/inpaint.js:259）、宿主资产路由按【进程工作目录】resolve
	   （lib/routes/assets.js:963），同一条 assets\v1\sessions\… 在两边都不是那张图真正所在的地方。
	   客户端的补救：现读 /comfyui/client-config 的 assetRoots（服务端摊平的三份绝对根），按相对串自己指的那一份
	   拼成绝对路径，再交回同一条 /comfyui/assets/raw。这一段钉的是这套换算不猜目录、不错拼、拿不到根就不拼。 */
	const rootsBoxPayload = { assetRoots: { tmpRoot: "D:\\dsh\\assets\\v1\\tmp", sessionsRoot: "D:\\dsh\\assets\\v1\\sessions", previewRoot: "" } };
	const roots = A.inpaintAssetRootsFromConfigOf(rootsBoxPayload);
	deepEq(Object.keys(roots).sort(), ["sessionsRoot", "tmpRoot"], "§2 资产根只收非空那几份（空的那份不进表，不拿它硬拼）");
	eq(A.inpaintAssetRootsFromConfigOf({}), null, "§2 载荷里没有 assetRoots ⇒ null（老宿主不编根）");
	eq(A.inpaintAssetRootsFromConfigOf(null), null, "§2 载荷整个读不到也不编根");
	const s1Tail = "sessions/session-3eac85ce-25f2-428a-95ff-979d518c3b2a/image/qwen2.1---layerstyle-home-1_00007_.png";
	eq(A.inpaintAssetRelativeTailOf(s1RelWin), s1Tail, "§2 反斜杠相对串交出 assets/v1/ 之后那一段（s1 就是这个形状）");
	eq(A.inpaintAssetRelativeTailOf(s1RelPos), s1Tail, "§2 正斜杠同一形状交出同一段");
	eq(A.inpaintAssetRelativeTailOf("C:\\Users\\me\\Desktop\\原图.png"), "", "§2 已经是绝对路径就不重拼（前两条腿够用，绝不二次加工用户给的绝对路径）");
	eq(A.inpaintAssetRelativeTailOf("uploads/notes.png"), "", "§2 不在 tmp/preview/sessions 三种根里的相对串不硬拼");
	// sessionsRoot 自己已经以 sessions 结尾 ⇒ 拼的是那段【之后】的剩余，不重复 sessions/。
	const s1AbsJoined = "D:\\dsh\\assets\\v1\\sessions/" + "session-3eac85ce-25f2-428a-95ff-979d518c3b2a/image/qwen2.1---layerstyle-home-1_00007_.png";
	eq(A.inpaintAssetAbsolutePathOf(s1RelWin, roots), s1AbsJoined, "§2 按 sessionsRoot 拼：根本身已含 sessions，剩余部分不再重复那一段");
	eq(A.inpaintAssetAbsolutePathOf(s1RelWin, null), "", "§2 资产根没到手时不拼（等到手再试，客户端不猜目录）");
	eq(A.inpaintAssetAbsolutePathOf("uploads/notes.png", roots), "", "§2 认不出的那份根不拼");
	/* 相对串里那段名字（tmp/preview/sessions）与 config 里的键名（tmpRoot/…）不同名 —— 这一枚映射表就是那层翻译。 */
	deepEq(Object.keys(A.INPAINT_ASSET_ROOT_SEGMENT_KEYS).sort(), ["preview", "sessions", "tmp"], "§2 三种根段各有自己的键名（不靠猜前缀、不做字符串拼接找键）");
	eq(A.inpaintAssetAbsolutePathOf("assets/v1/tmp/handoff/x.png", roots), "D:\\dsh\\assets\\v1\\tmp/handoff/x.png", "§2 tmp 那一段拼到 tmpRoot（换根不串行）");
	eq(A.inpaintAssetAbsolutePathOf("preview/session-3eac85ce-25f2-428a-95ff-979d518c3b2a/image/x.png", roots), "", "§2 preview 那份在载荷里是空串 ⇒ 不拼（空根不进表，也就拼不出半条路径）");
	const threeAttempts = A.inpaintCardSourceAttemptsOf(ticket.url, s1RelWin, roots);
	eq(threeAttempts.length, 3, "§2 资产根到手 ⇒ 第三条取法（拼成绝对路径走受管资产路由）排进队列");
	eq(threeAttempts[2], RAW_A.assetRawSrcOf(s1AbsJoined), "§2 第三条就是同一条受管资产路由，只是 path 换成拼好的绝对路径");
	eq(A.inpaintCardSourceAttemptsOf(ticket.url, s1RelWin, null).length, 2, "§2 根没到手时仍旧只试两条（不把没验证过的拼法塞进队列）");
	eq(A.INPAINT_ASSET_ROOTS_ROUTE, "/comfyui/client-config", "§2 资产根只从服务端那份 client-config 现读（客户端不写死任何目录）");
	deepEq(A.INPAINT_ASSET_ROOT_KEYS, ["tmpRoot", "sessionsRoot", "previewRoot"], "§2 认的三份根与服务端 assetRootsStatus 摊平的那三份同名（lib/asset-roots.js:347）");
	eq(A.inpaintAssetRootsBox.value, null, "§2 盒子初始为空：第一张要用的卡去问，问到的那份所有卡共用（不逐张请求）");
	eq(A.inpaintAssetRootsBox.asked, false, "§2 一份进程内只问一次的那道闸初始未问过");
	let notified = 0;
	A.inpaintAssetRootsBox.subs.add(() => {
		notified += 1;
	});
	A.inpaintAssetRootsBox.subs.add(() => {
		throw new Error("这张卡的订阅自己炸了");
	});
	A.inpaintAssetRootsNotify();
	eq(notified, 1, "§2 资产根到手时挨个叫醒订阅（s1 那一发连着两个 preview ⇒ 不能只叫醒问的那一张）");

	eq(A.inpaintBoardSourceReasonOf({ source: { url: null, urlReason: "not-absolute", urlReasonText: "原图路径必须是绝对路径（会话工作区是 D:\\…）" } }), "原图路径必须是绝对路径（会话工作区是 D:\\…）", "§2 服务端那份原因原文优先（客户端不自己编原因）");
	eq(A.inpaintBoardSourceReasonOf({ source: { urlReason: "too-large" } }), "取图失败（too-large）", "§2 服务端没给原文时退一条带码位的摘要");
	eq(A.inpaintBoardSourceReasonOf({ source: { url: "/comfyui/outpaint/source?x=1", urlReason: "ok" } }), "", "§2 铸票成功时不念任何原因（不给卡面添噪声）");
	eq(A.inpaintBoardSourceReasonOf({}), "", "§2 载荷里没有 source 这一段就不编原因");

	// 两条都失败：常驻行只留一枚短状态（0.9.6 :993 那份「名单逐条写死」的钉继续绿），原因/办法进细节层。
	const noteText = A.inpaintCardSourceFailureNoteOf();
	eq(noteText, "原图在这张卡里取不回来", "§2 常驻那行是一枚短状态，跟产物格的「取不到这张」同一类");
	nomatch(noteText, /[：(（]/, "§2 常驻那行不含引导长句（0.9.6 那条「编辑表里没有引导文字」的钉吃的是这种短状态）");
	const detailRel = A.inpaintCardSourceFailureDetailOf("原图路径必须是绝对路径", relAttempts, s1RelWin);
	ok(detailRel.some((row) => row.includes("原图取图原因：原图路径必须是绝对路径")), "§2 细节层第一行念服务端给的原因");
	ok(detailRel.some((row) => row.includes("这条卡试过的取法：") && row.includes("/comfyui/assets/raw")), "§2 细节层列出这条卡真的试过哪几条取法（用户能核对不是没试）");
	ok(detailRel.some((row) => row.includes("提交修改")), "§2 细节层说明后果：没有底图 ⇒ 「提交修改」一直禁用（尺寸核对要按原图像素）");
	ok(!detailRel.some((row) => row.includes("把 image 换成绝对路径")), "§2 资产根内的原图不念「换成绝对路径」那条（念了就误导）");
	// 措辞走「重命名」：tests/assets_fixture_test.cjs:244 与 tests/panel_zh_order_fixture_test.cjs:220 把那枚两字旧词
	// 钉成 client/index.js 里的绝迹词（0.7.x 面板删掉重命名入口那次的遗留闸），这里的正向钉要吃同一句文案。
	ok(detailRel.some((row) => row.includes("多半是这张文件已被清走或重命名")), "§2 资产根内的原图给的是另一条办法（文件被清走/重命名），按可试性分岔");
	const detailDesk = A.inpaintCardSourceFailureDetailOf("", [], "C:\\Users\\me\\Desktop\\原图.png");
	eq(detailRel.length, 4, "§2 资产根内那条失败固定四行（原因 / 试过的取法 / 后果 / 办法）");
	eq(detailDesk.length, 4, "§2 根外原图也是四行，但办法那一行不同");
	ok(detailDesk.every((row, i) => detailRel[i] !== undefined), "§2 两份细节行对齐可比（只差办法那一行）");
	ok(!detailDesk.some((row) => row.includes("多半是这张文件已被清走或重命名")), "§2 根外原图不念资产根那条办法");
	ok(detailDesk.some((row) => row.includes("把 image 换成绝对路径")), "§2 根外原图的办法点名「换成绝对路径 / 先上传一次」");
	ok(detailDesk.some((row) => row.includes("一种都没有")), "§2 一条取法都没试过时，细节层明说「一种都没有」而不是留空");

	/* ================= §3 卡片提交产物进回合画廊 ================= */
	section("§3 画廊：cardRun→callId 那一路 + 快照那一路；按 cardRun 去重；三路不回归");

	// 注入：这一枚存储桩就是「刷新之后还在」那一路的载体（localStorage 形状：length/key/getItem/setItem/removeItem）。
	const store = (() => {
		const map = new Map();
		return {
			get length() {
				return map.size;
			},
			key: (i) => [...map.keys()][i] ?? null,
			getItem: (key) => (map.has(key) ? map.get(key) : null),
			setItem: (key, value) => {
				map.set(key, String(value));
			},
			removeItem: (key) => {
				map.delete(key);
			},
			_raw: map,
		};
	})();
	const G = evaluate(GALLERY_SRC, [
		"inlineSourceOf",
		"inlineSourceInTurn",
		"inlineCluster",
		"inlineRoundsFor",
		"inpaintRememberCardRunOf",
		"inpaintCardRunEntryOf",
		"inpaintCardRunCallIdOf",
		"INPAINT_CARD_RUN_TOOL_NAME",
		"inpaintPersistedCardRows",
	], {
		inpaintCardPrefKeysOf: A.inpaintCardPrefKeysOf,
		inpaintCardPrefsReadOf: A.inpaintCardPrefsReadOf,
		inpaintCardGalleryRowsOf: A.inpaintCardGalleryRowsOf,
		INPAINT_CARD_PREFS_PREFIX: A.INPAINT_CARD_PREFS_PREFIX,
		inpaintCardStorageOf: () => store,
	}, "回合画廊那一段").out;

	const SID = "session-c606974c";
	const CALL = "call-inpaint-preview-1";
	const TURN = 7;
	const T0 = 1_760_000_000_000;
	const cardRun = A.inpaintCardRunOf(CALL, 1, T0);
	ok(A.INPAINT_CARD_RUN_PATTERN.test(cardRun), "§3 卡片那份幂等键的形状就是服务端认的那把尺子");
	G.inpaintRememberCardRunOf(cardRun, CALL, SID);
	eq(G.inpaintCardRunCallIdOf(cardRun), CALL, "§3 记过一次的 cardRun 能认回本卡的 callId");
	eq(G.inpaintCardRunEntryOf(cardRun).toolName, "comfy_inpaint", "§3 索引同时补标签（服务端那条作业行的 toolName 是空串）");

	const node = { turn: TURN, anchorSeq: 40, closed: true, startedAt: T0 - 60_000, endedAt: T0 + 60_000, comfy: [{ callId: CALL, name: "comfy_inpaint", when: T0 - 30_000 }] };

	/* 实时那一路：卡片提交走 POST /comfyui/inpaint/run ⇒ 服务端那条作业行 callId / turnId / toolName 全空，
	   只有 cardRun ⇒ 不补这一路，这一格在实时帧里根本归不了轮（用户看到的「画廊内没有出现产物」的前半）。 */
	const liveJob = { key: "prompt-1|qwen", promptId: "prompt-1", workflow: "qwen2.1-home", state: "done", total: 1, index: 1, startedAt: T0 - 5_000, endedAt: T0, origin: "live", callId: "", turnId: "", toolName: "", cardRun, files: ["assets/v1/sessions/sess/image/a_00001_.png"] };
	const liveSource = G.inlineSourceOf(liveJob, false);
	eq(liveSource.callId, CALL, "§3 只带 cardRun 的作业行按索引认回本卡 callId");
	eq(liveSource.toolName, "comfy_inpaint", "§3 同一枚索引把标签也补上（否则那一格标题是空串）");
	const liveRounds = G.inlineRoundsFor({ jobs: [liveJob], artifacts: [] }, node, [], () => []);
	eq(liveRounds.length, 1, "§3 实时帧里卡片产物成一格（回合画廊出现产物 = 用户要的那件事）");
	eq(liveRounds[0].bucket, `call:${CALL}`, "§3 那一格挂在【这张预览卡那次调用】的桶里，与工具调用那一路同一个桶");
	deepEq(liveRounds[0].files, liveJob.files, "§3 那一格的文件就是卡片提交那几发产物");
	eq(liveRounds[0].pending, false, "§3 有产物就不是「准备中」占位格");
	eq(liveRounds[0].total >= 1, true, "§3 格子数不小于产物数（0.7.1 那条 total>=files.length 不变量对第四路同样成立）");

	/* 刷新 / 重进会话那一路：/jobs 那份是插件进程内存里的，重启或过窗就没了 ⇒ 本卡快照里那几行产物是唯一持久通道。 */
	const rows = A.inpaintCardGalleryMergeOf([], { cardRun, callId: CALL, sessionId: SID, workflow: "qwen2.1-home", files: liveJob.files, endedAt: T0 });
	eq(rows.length, 1, "§3 快照里一行产物行");
	eq(rows[0].toolName, "comfy_inpaint", "§3 快照行自带标签（刷新之后那一格标题不空）");
	const cardKey = A.inpaintCardPrefKeyOf(SID, CALL);
	eq(A.inpaintCardPrefsWriteOf(store, cardKey, { galleryRounds: rows, maskPath: "m.png" }), true, "§3 快照写进存储桩");
	const persisted = G.inpaintPersistedCardRows(SID, TURN);
	eq(persisted.length, 1, "§3 刷新后能从存储里读回这一行（读的是同一份真源码）");
	eq(persisted[0].callId, CALL, "§3 读回那行认得本卡 callId ⇒ 归轮不用时间带");
	const refreshRounds = G.inlineRoundsFor({ jobs: [], artifacts: [] }, node, [], () => persisted);
	eq(refreshRounds.length, 1, "§3 刷新 / 重进会话后画廊仍有这一格（持久通道真的接上了）");
	deepEq(refreshRounds[0].files, liveJob.files, "§3 刷新后文件清单与原样一致");

	/* 去重：同一 cardRun 同时来自 /jobs 与本卡快照 ⇒ 只认一份（否则同一张产物在画廊里出现两遍）。 */
	const bothRounds = G.inlineRoundsFor({ jobs: [liveJob], artifacts: [] }, node, [], () => persisted);
	eq(bothRounds.length, 1, "§3 同一发卡片提交在两路来源下仍只有一格");
	eq(bothRounds[0].files.length, 1, "§3 去重按 cardRun 生效：文件数不翻倍（前一次实现这里是 2）");
	const resubmit = A.inpaintCardGalleryMergeOf(rows, { cardRun, callId: CALL, sessionId: SID, workflow: "qwen2.1-home", files: [...liveJob.files, "assets/v1/sessions/sess/image/a_00002_.png"], endedAt: T0 + 1000 });
	eq(resubmit.length, 1, "§3 同一 cardRun 重复提交不新增行（幂等键去重）");
	eq(resubmit[0].files.length, 2, "§3 重复提交把这一发的产物并进同一行，而不是丢掉新那张");
	const twoRows = A.inpaintCardGalleryMergeOf(resubmit, { cardRun: "another-run", callId: CALL, sessionId: SID, files: ["x.png"], endedAt: T0 + 2000 });
	eq(twoRows.length, 2, "§3 换了幂等键就是新的一行");
	eq(A.inpaintCardGalleryMergeOf(twoRows, { cardRun: "third-run", callId: CALL, sessionId: SID, files: ["y.png"], endedAt: T0 + 3000 }).length, 3, "§3 上限之内逐行累加");
	let capped = [];
	for (let i = 0; i < A.INPAINT_CARD_GALLERY_MAX + 4; i += 1) capped = A.inpaintCardGalleryMergeOf(capped, { cardRun: `run-${i}`, callId: CALL, sessionId: SID, files: [`f${i}.png`], endedAt: T0 + i });
	eq(capped.length, A.INPAINT_CARD_GALLERY_MAX, "§3 快照里的产物行数封顶（不给存储无限长）");

	/* 会话与回合不串：别的会话的行不能挂进本会话；别的回合的 callId 归不进本回合（规则 1 按 callId 硬命中）。 */
	const otherKey = A.inpaintCardPrefKeyOf("session-other", "call-other");
	A.inpaintCardPrefsWriteOf(store, otherKey, { galleryRounds: A.inpaintCardGalleryMergeOf([], { cardRun: "run-other", callId: "call-other", sessionId: "session-other", files: ["other.png"], endedAt: T0 }) });
	eq(G.inpaintPersistedCardRows(SID, TURN).length, 1, "§3 只读本会话那几张卡的产物行（跨会话不串）");
	const otherRound = G.inlineRoundsFor({ jobs: [], artifacts: [] }, node, [], () => G.inpaintPersistedCardRows(SID, TURN).concat(A.inpaintCardGalleryRowsOf({ galleryRounds: [{ cardRun: "run-other", callId: "call-other", sessionId: SID, files: ["other.png"], endedAt: T0 }] })));
	eq(otherRound.length, 1, "§3 本回合不认识的 callId 那条挂不进来（callId 硬命中，不是时间带）");
	deepEq(otherRound[0].files, liveJob.files, "§3 混进来的那条被挡掉后，本回合文件清单没被污染");

	/* 不回归：工具那一路（有 callId 的作业行）与直跑那一路（时间带）各按老规则走；第四路不传就是零影响。 */
	const genJob = { key: "prompt-2|wf", promptId: "prompt-2", workflow: "wf", state: "done", total: 2, index: 1, startedAt: T0 - 4_000, endedAt: T0 - 1_000, origin: "live", callId: "call-gen", turnId: "", toolName: "comfy_generate", files: ["g1.png"] };
	const genNode = { turn: TURN, anchorSeq: 41, closed: true, startedAt: T0 - 60_000, endedAt: T0 + 60_000, comfy: [{ callId: "call-gen", name: "comfy_generate", when: T0 - 30_000 }] };
	eq(G.inlineRoundsFor({ jobs: [genJob], artifacts: [] }, genNode, []).length, 1, "§3 三位参数的旧调用一字不变（第四路不传 ⇒ 旧行为）");
	eq(G.inlineRoundsFor({ jobs: [genJob], artifacts: [] }, genNode, [], () => []).length, 1, "§3 第四路给空数组时旧那一路结果不变");
	eq(G.inlineRoundsFor({ jobs: [], artifacts: [] }, genNode, [], () => persisted).length, 0, "§3 别的回合（callId 清单不同）拿不到本会话卡片那几行");
	// 占位格不能与真产物格并存：预览卡那次调用已经有产物 ⇒ 不再补「准备中」那一格。
	const openNode = { ...node, closed: false };
	const pendingRounds = G.inlineRoundsFor({ jobs: [liveJob], artifacts: [] }, openNode, [], () => persisted);
	eq(pendingRounds.length, 1, "§3 回合未关闭时已有真产物就不补占位格（同一 bucket 已认领）");
	eq(pendingRounds.filter((round) => round.pending === true).length, 0, "§3 占位格数为 0");
	// 卡片提交那一路不受「重抽不进画廊」影响（这条是既有规则，钉住它没被第四路绕开）。
	eq(G.inlineRoundsFor({ jobs: [{ ...liveJob, origin: "retry", turnId: String(TURN) }], artifacts: [] }, node, [], () => []).length, 0, "§3 origin=retry 仍不进回合画廊（旧规则没被第四路改写）");

	/* ================= §4 提交失败的真实原因 ================= */
	section("§4 卡片提交失败：failures 对象数组 / node_errors / 只有 error 三种形状都要出人话");

	const s502 = A.inpaintRunFailureOf(502, { error: "局部重绘跑完一张产物都没有：[object Object]。（蒙版落到 #31.mask，channel=red）", failures: [{ attempt: 1, message: "prompt 里点名的那个模型不在盘上：qwen2.1-home.safetensors" }, { attempt: 2, message: "Value not in display lower bound: 35 -> noise_weight: '10' less than min value 35" }] });
	has(s502.blocked, "提交失败（HTTP 502）", "§4 常驻那行仍是「提交失败（HTTP 状态）」这一枚状态");
	nomatch(`${s502.blocked}|${s502.detail.join("|")}`, /\[object Object\]/, "§4 摘要与明细里都不再出现 [object Object]（服务端 join 对象数组那份误报被收掉）");
	eq(s502.detail.some((row) => row.includes("第 1 抽：") && row.includes("模型不在盘上")), true, "§4 每抽一条按 attempt 编号念出来");
	eq(s502.detail.some((row) => row.includes("第 2 抽：") && row.includes("noise_weight")), true, "§4 ComfyUI 的 node_errors 那句（在 failures[].message 里）原样进明细");
	ok(s502.blocked.length < 400, "§4 常驻那行保持短（明细进可展开那层，不把卡面刷成一屏日志）");

	const s400 = A.inpaintRunFailureOf(400, { error: "参数在这一发被服务端拦下", node_errors: [{ node_id: "31", type: "KSampler", input: "noise_weight", message: "'10' less than min value 35" }] });
	has(s400.blocked, "参数在这一发被服务端拦下", "§4 有 error 时摘要用 error，不用状态码糊用户");
	eq(s400.detail.some((row) => row.includes("#31") && row.includes("noise_weight") && row.includes("less than min value")), true, "§4 直接的 node_errors 数组也展开成一行（节点号 / 输入名 / 原因）");

	const s500 = A.inpaintRunFailureOf(500, { error: "局部重绘提交失败：fetch failed" });
	has(s500.blocked, "fetch failed", "§4 只有 error 文本时念那句真原因（s2 现场：卡片此前只显示 HTTP 码）");
	const sEmpty = A.inpaintRunFailureOf(504, null);
	has(sEmpty.blocked, "服务端没给原因", "§4 载荷为空时老实说没给原因，不编");
	const sObjOnly = A.inpaintRunFailureOf(502, { failures: [{ attempt: 1, message: "[object Object]" }] });
	nomatch(`${sObjOnly.blocked}|${sObjOnly.detail.join("|")}`, /\[object Object\]/, "§4 服务端把对象塞进 message 时也清干净（这条是 s2 日志里那条误报的形状）");
	/* 清干净不等于编原因：message 里除了 [object Object] 什么都没有时退「服务端没给原因」，
	   绝不留一枚光秃秃的「第 1 抽：」冒充原因，也不塞空行凑数。 */
	has(sObjOnly.blocked, "服务端没给原因", "§4 只剩 [object Object] 时老实退到「服务端没给原因」");
	eq(sObjOnly.detail.length, 0, "§4 明细里没有可读条目就是空");
	eq(A.inpaintRunFailureOf(0, null).blocked.includes("HTTP ?"), true, "§4 拿不到状态码时打 HTTP ?（请求根本没回来，不能假装是 0 号错误）");

	/* ================= §5 cardId：两份 body + 两份 query 都按本卡寻址 ================= */
	section("§5 cardId：body/query 带本卡 id；形状与服务端同形；服务端白名单收这一键");

	const PAYLOAD_ID = "pc-3eac85ce-01"; // 服务端 preview.cardId（模型侧那次调用没有宿主 callId 时的形状）
	eq(A.inpaintPreviewCardIdOf(CALL, PAYLOAD_ID), PAYLOAD_ID, "§5 服务端发回的 id 优先（两边不各铸一枚）");
	eq(A.inpaintPreviewCardIdOf(CALL, ""), CALL, "§5 旧服务端没发 id 时退本卡 callId（宿主 callId 刷新后不变 ⇒ 记忆态稳定）");
	eq(A.inpaintPreviewCardIdOf("c1", "太短"), "", "§5 认不出可用 id 就交空串 ⇒ 不带这一键 ⇒ 服务端退回 0.9.11 那套，不报错");
	const CALL_LONG = "call-01badca3-9a7e-4d0a-9f1c-7b6d3e2a55aa-extra-tail-that-keeps-going";
	eq(A.inpaintPreviewCardIdOf(CALL_LONG, "").length, INPAINT_CARD_ID_MAX_LEN, "§5 超长 callId 截到服务端那把尺子的上限");
	for (const probe of [CALL, PAYLOAD_ID, "call-01badca3", "bad id!", "中文 卡 id", "", null, undefined]) {
		const clientSide = A.inpaintPreviewCardIdOf(probe, "");
		const serverSide = inpaintCardIdOf(probe);
		eq(clientSide, serverSide.length >= INPAINT_CARD_ID_MIN_LEN ? serverSide : "", `§5 客户端归一化与服务端 inpaintCardIdOf 同形（探针 ${JSON.stringify(probe)}）`);
	}
	const longClientId = A.inpaintPreviewCardIdOf(CALL_LONG, "");
	const longServerId = inpaintCardIdOf(longClientId);
	ok(longServerId.length >= INPAINT_CARD_ID_MIN_LEN, "§5 客户端截出来的超长 id 过服务端那一手之后不会塌成空（否则这一张卡的 1:1 记忆态整个没了）");
	eq(inpaintCardIdOf(longServerId), longServerId, "§5 服务端收完这一枚再归一一次不再变 ⇒ 蒙版文件名两边是同一枚（归一化幂等）");

	const maskBody = A.inpaintMaskSaveBodyOf({ sessionId: SID, workflow: "qwen2.1-home", image: s1RelPos, cardId: CALL }, "data:image/png;base64,AAAA");
	eq(maskBody.cardId, CALL, "§5 蒙版落盘 body 带本卡 id（保存按本卡寻址）");
	eq(maskBody.pngBase64, "AAAA", "§5 蒙版 body 形状没被改坏（前缀照旧剥掉）");
	for (const key of Object.keys(maskBody)) ok(INPAINT_MASK_BODY_FIELDS.includes(key), `§5 蒙版 body 的键「${key}」在服务端落盘白名单里（否则路由 400「未知字段」）`);
	ok(INPAINT_MASK_BODY_FIELDS.includes("cardId"), "§5 服务端落盘白名单确实收 cardId（与 t2 那份契约对账）");
	eq(A.inpaintMaskSaveBodyOf({ sessionId: SID, workflow: "w", image: "a.png" }, "data:image/png;base64,BB").cardId, undefined, "§5 没有 id 时【不带】这一键（旧服务端也不报错）");

	const runBody = A.inpaintRunBodyOf({ sessionId: SID, cwd: FIX, workflow: "qwen2.1-home", image: s1RelPos }, { maskPath: "m.png", prompt: "把沙发换成木头的", seed: 7, count: 2 }, { image2: "ref.png" }, cardRun, CALL);
	eq(runBody.cardId, CALL, "§5 run body 带本卡 id（提交也按本卡寻址）");
	eq(runBody.cardRun, cardRun, "§5 幂等键照旧带着（两份各有用途：cardRun 认这一发，cardId 认这张表）");
	eq(runBody.image2, "ref.png", "§5 参考图槽没被挤掉");
	const runCheck = validateInpaintRunBody(runBody);
	ok(runCheck.error === null || runCheck.error === undefined, `§5 服务端提交前校验对这份 body 不报「未知字段」（cardId 已在 INPAINT_RUN_FIELDS）—— 实得 ${JSON.stringify(runCheck.error)}`);
	ok(INPAINT_RUN_FIELDS.includes("cardId"), "§5 INPAINT_RUN_FIELDS 收 cardId");
	deepEq(INPAINT_RUN_FIELDS.slice(3, 11), ["image", "image2", "image3", "image4", "image5", "image6", "image7", "image8"], "§5 cardId 加在数组末尾，image..image8 那一段旧钉一字未动（与 t2 的说明对账）");

	const boardQ = new URLSearchParams(A.inpaintBoardQueryOf({ sessionId: SID, cwd: FIX, workflow: "qwen2.1-home", image: s1RelPos, cardId: CALL }));
	eq(boardQ.get("cardId"), CALL, "§5 board query 带本卡 id（回捡先按 cardId 命中）");
	eq(inpaintQueryError(boardQ), null, "§5 这份 query 过服务端那份查询校验（旧服务端不认识的键它也不报 ⇒ 换链不会 400）");
	ok(INPAINT_QUERY_FIELDS.includes("cardId"), "§5 服务端 query 白名单收 cardId");
	const maskQ = new URLSearchParams(A.inpaintMaskQueryOf({ sessionId: SID, cwd: FIX, workflow: "qwen2.1-home", image: s1RelPos, cardId: CALL }));
	eq(maskQ.get("cardId"), CALL, "§5 蒙版回捡 query 带本卡 id");
	eq(new URLSearchParams(A.inpaintMaskQueryOf({ sessionId: SID, cwd: FIX, workflow: "w", image: "a.png" })).get("cardId"), null, "§5 没有 id 时 query 不带这一键");

	/* m00822 的 1:1：同一张卡换条目 / 换原图，id 不变 ⇒ 保存与回捡寻址的还是那一份蒙版。 */
	const entryA = A.inpaintMaskQueryOf({ sessionId: SID, cwd: FIX, workflow: "qwen2.1---layerstyle-home-1", image: s1RelPos, cardId: CALL });
	const entryB = A.inpaintMaskQueryOf({ sessionId: SID, cwd: FIX, workflow: "Qwen-Image-2.1-goohai_home_broken", image: "assets/v1/sessions/other/image/b.png", cardId: CALL });
	eq(new URLSearchParams(entryB).get("cardId"), new URLSearchParams(entryA).get("cardId"), "§5 同一张卡换条目/换原图，cardId 不变 ⇒ 捡回的还是这张卡画的那一份");
	ok(entryA !== entryB, "§5 换条目确实换了 query（id 相同而条目不同 ⇒ 服务端按 cardId 命中，不靠条目名）");
	eq(A.inpaintBoardCardIdOf({ cardId: PAYLOAD_ID, mask: { cardId: "mask-card" } }), PAYLOAD_ID, "§5 载荷顶层 id 优先");
	eq(A.inpaintBoardCardIdOf({ mask: { cardId: PAYLOAD_ID } }), PAYLOAD_ID, "§5 顶层没有退回 mask.cardId（服务端两处都给）");
	eq(A.inpaintBoardCardIdOf({}), "", "§5 旧服务端没发 id ⇒ 空串，不硬造");

	/* ================= §6 预览卡挂载不回归 ================= */
	section("§6 挂载锚定：只有 preview 真值那次 comfy_inpaint 挂编辑表，每 callId 一张，失败丢掉");

	const callEvent = (seq, callId, argsRaw, name = "comfy_inpaint") => ({ type: "tool/call", seq, time: T0 + seq, data: { turn: TURN, callId, name, arguments: argsRaw } });
	let fold = A.inpaintFormInit();
	fold = A.inpaintFormFold(fold, { type: "turn/start", seq: 1, time: T0, data: { turn: TURN } });
	fold = A.inpaintFormFold(fold, callEvent(10, CALL, `{"preview":true,"image":"${s1RelPos}"}`));
	fold = A.inpaintFormFold(fold, callEvent(20, "call-direct", '{"image":"a.png","prompt":"直接跑"}'));
	fold = A.inpaintFormFold(fold, callEvent(30, "call-preview-2", '{"preview":"1"}'));
	fold = A.inpaintFormFold(fold, callEvent(40, CALL, '{"preview":true}')); // 同 callId 重复流式事件 ⇒ 不重复挂
	const nodeValue = A.inpaintFormNodeValue(fold);
	deepEq(nodeValue.calls.map((call) => call.callId), [CALL, "call-preview-2"], "§6 只有 preview 真值的调用挂编辑表，非 preview 的直跑根本不进这份 fold");
	eq(nodeValue.anchorSeq, 10, "§6 锚点是【第一条 preview 真值】那次调用的 seq（不是 turn/start，否则编辑表顶到会话顶端）");
	fold = A.inpaintFormFold(fold, { type: "tool/result", seq: 50, time: T0 + 50, data: { turn: TURN, callId: "call-preview-2", name: "comfy_inpaint", ok: false, error: "这条工作流没有蒙版落点" } });
	deepEq(A.inpaintFormNodeValue(A.inpaintFormFold(fold, { type: "turn/start", seq: 51, time: T0 + 51, data: { turn: TURN } })).calls.map((call) => call.callId), [CALL], "§6 失败那次丢掉（旧行为不回归）");
	let other = A.inpaintFormInit();
	other = A.inpaintFormFold(other, callEvent(10, "call-gen-preview", '{"preview":true}', "comfy_generate"));
	eq(A.inpaintFormNodeValue(other), null, "§6 别的工具名绝不挂局部重绘编辑表");
	eq(A.inpaintFormPreviewCallOf('{"preview":tr'), false, "§6 参数读不动（截断 JSON）时保守判非预览");
	eq(A.inpaintFormPreviewCallOf('{"preview":fal'), false, "§6 截断的 false 也不挂");
	eq(A.inpaintFormPreviewCallOf('{"preview":"yes"}'), true, "§6 词表内写法算预览");
	/* 1.0.2 (d)：服务端在 preview 回执里铸的 id 要能回流到这张卡 —— 旧折叠态在「没失败」那一行就 return，
	   那一枚 id 永远进不了卡片，两边只能各铸一枚（蒙版文件名就会两边各一份）。 */
	let receipt = A.inpaintFormInit();
	receipt = A.inpaintFormFold(receipt, { type: "turn/start", seq: 1, time: T0, data: { turn: TURN } });
	receipt = A.inpaintFormFold(receipt, callEvent(10, CALL, '{"preview":true,"image":"a.png"}'));
	eq(A.inpaintFormNodeValue(receipt).calls[0].cardId, "", "§6 tool/call 那一发先留空 id（回执里才有服务端铸的那一枚）");
	receipt = A.inpaintFormFold(receipt, { type: "tool/result", seq: 20, time: T0 + 20, data: { turn: TURN, callId: CALL, name: "comfy_inpaint", ok: true, content: [{ type: "text", text: `{"preview":true,"cardId":"${PAYLOAD_ID}"}` }] } });
	eq(A.inpaintFormNodeValue(receipt).calls[0].cardId, PAYLOAD_ID, "§6 成功回执里的 cardId 记到这一张卡上（Echo 服务端铸的，不自铸）");
	receipt = A.inpaintFormFold(receipt, { type: "tool/result", seq: 30, time: T0 + 30, data: { turn: TURN, callId: CALL, name: "comfy_inpaint", ok: true, content: [{ type: "text", text: '{"cardId":"another-card-id-99"}' }] } });
	eq(A.inpaintFormNodeValue(receipt).calls[0].cardId, PAYLOAD_ID, "§6 记过之后不再改（同一张卡不两枚 id；重复回执/别的 id 都不覆盖）");
	eq(A.inpaintReceiptCardIdOf({ data: { cardId: "pc-top-level-01" } }), "pc-top-level-01", "§6 载荷顶层直接给 id 的那种形状也认");
	eq(A.inpaintReceiptCardIdOf({ data: { callId: CALL, name: "comfy_inpaint", ok: true, content: [] } }), "", "§6 回执里没有 id ⇒ 交空串（旧服务端，卡片退回本卡 callId）");
	eq(A.inpaintReceiptCardIdOf(null), "", "§6 事件为空不炸");

	/* ================= §7 接线：卡片区 ↔ 画廊那一段（源码级钉，防「函数都在但没接起来」） ================= */
	section("§7 接线：渲染处给第四路、submit 记 cardRun、产物行写进快照、失败明细写进可展开层");

	srcMatch(/persistedCardProvider\(\)/, "§7 inlineRoundsFor 里真的调用第四路来源");
	const providerLine = /\(\s*\)\s*=>\s*inpaintPersistedCardRows\(\s*sessionId,\s*nodeData && nodeData\.turn\s*\),/;
	srcMatch(providerLine, "§7 渲染处把「读本卡快照产物行」这一路传进 inlineRoundsFor");
	eq([...CLIENT_SRC.matchAll(new RegExp(providerLine.source, "g"))].length, 1, "§7 把第四路接上渲染处的只有一处（不多接、不漏接；定义那一处不匹配这个形状 ⇒ 这条钉吃真话）");
	srcMatch(/inpaintRememberCardRunOf\(cardRun,\s*callId,\s*sessionId\)/, "§7 卡片提交前先把 cardRun→callId 记进索引（实时那一帧就能归轮）");
	srcMatch(/galleryRounds:\s*galleryRowsRef\.current,/, "§7 快照里带 galleryRounds（刷新后画廊仍有产物的持久来源）");
	srcMatch(/galleryRowsRef\.current = inpaintCardGalleryMergeOf\(/, "§7 提交成功后把产物行并进本卡那一份（按 cardRun 去重）");
	srcMatch(/setNoteDetail\(failure\.detail\)/, "§7 提交失败时明细写进可展开那一层");
	srcMatch(/setNoteDetailOpen\(true\)/, "§7 失败那一发的明细默认【展开】（用户最需要看见它的时候不藏着）");
	srcMatch(/inpaintCardSourceAttemptsOf\(sourceSrc, image, inpaintAssetRootsBox\.value\)/, "§7 底图取图走三条腿那一份（第三腿要吃现读到的资产根）");
	/* 第三条腿的接线：谁去问资产根、问到之后怎么叫醒正在等的卡片、重试的扳机挂在哪。 */
	srcMatch(/const \[assetRootsTick, setAssetRootsTick\] = useState\(0\);/, "§7 卡片有那枚重试扳机（资产根到手 ⇒ 再试一轮取图）");
	srcMatch(/\.fetch\(INPAINT_ASSET_ROOTS_ROUTE,\s*\{ cache: "no-store" \}\)/, "§7 资产根是现读 /comfyui/client-config（客户端不写死数据目录）");
	srcMatch(/inpaintAssetRootsBox\.value = inpaintAssetRootsFromConfigOf\(payload\);/, "§7 问到的那份存进共用盒子");
	srcMatch(/if \(inpaintAssetRootsBox\.value === null\) inpaintAssetRootsBox\.asked = false;/, "§7 老宿主没给 assetRoots ⇒ 不把闸钉死，下一张卡还能再问");
	srcMatch(/inpaintAssetRootsBox\.subs\.add\(notify\);/, "§7 每张卡把自己挂进订阅（同回合两张 preview 不能只叫醒问的那一张）");
	srcMatch(/inpaintAssetRootsBox\.subs\.delete\(notify\);/, "§7 卸载时摘掉订阅（不留失效的 setState）");
	srcMatch(/inpaintAssetRootsNotify\(\);/, "§7 到手之后挨个叫醒订阅");
	srcMatch(/\[sourceSrc, image, sourceReason, assetRootsTick\]/, "§7 取图那条 effect 的依赖里挂着扳机（不然重试不会发生）");
	srcMatch(/setNote\(\(prev\) => \(prev === inpaintCardSourceFailureNoteOf\(\) \? "" : prev\)\)/, "§7 后一条腿救回来后收掉自己那句短状态（不覆盖 board 已经说出的原因）");
	srcMatch(/cardId:\s*cardIdRef\.current/, "§7 卡片各处（board/mask/run/落盘）都带本卡 id");
	/* 1.0.3 T6a：第四处变第五处 —— t5 需求④ 的对比视图那一发也要按本卡寻址（client/index.js:22437 一带，
	   rehydrateMaskPreview 之外的第二枚 inpaintMaskQueryOf 调用：卡片重新拉蒙版预览给对比区）。
	   口径不变：带名处只多不少 ⇒ 少一处就是那条路还在按条目寻址；这里数的是现势五处，逐处点名。 */
	eq([...CLIENT_SRC.matchAll(/cardId:\s*cardIdRef\.current/g)].length, 5, "§7 带名的五处分明（board query / mask query / 重新拉蒙版预览（1.0.3 t5 对比区）/ submit 落盘 / 精确描述后重新落盘）—— 少一处就是那条路还在按条目寻址");
	srcMatch(/inpaintRunBodyOf\(\{[^}]*\},\s*draft,\s*refs,\s*cardRun,\s*cardIdRef\.current\)/, "§7 run body 也带本卡 id（这一枚是位置参数，不带键名）");
	srcMatch(/cardId:\s*typeof call\.cardId === "string" \? call\.cardId : ""/, "§7 渲染处把回执里那枚 id 交给这一张卡");
	srcMatch(/const cardIdRef = useRef\(inpaintPreviewCardIdOf\(callId,\s*typeof props\.cardId === "string" \? props\.cardId : ""\)\);/, "§7 卡片的 id 种子优先用服务端铸的那一枚");
	srcNomatch(/inpaintMaskTileAltSrcOf/, "§7 蒙版格的第二条取法已经撤掉（蒙版住在插件蒙版库，不在受管资产根内，那条腿必然 404，只是把 broken 推迟一帧）");

	/* ================= 收尾 ================= */
/* 夹具目录在这里删：不管上面哪一段抛错（夹具写不进去、路由行为变了），都不把 32 MiB 稀疏文件留在 os.tmpdir。 */
} finally {
	rmSync(FIX, { recursive: true, force: true });
}
	console.log(`\n[verify-1.0.2-fix-preview-gallery] assertions=${assertions} failed=${failed}`);
	process.exit(failed > 0 ? 1 : 0);
