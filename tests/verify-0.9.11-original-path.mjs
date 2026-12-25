/*
 * 0.9.11 t5 · 原图路径引用（A 方案）—— 拖起手把【原图】绝对路径按宿主 @ 引用的写法备好 + 尝试写剪贴板
 * + 托盘那一行「待引用」可见可一键复制，粘贴那一下由用户完成。
 *
 * 为什么要这一格（用户痛点 + 归因）：宿主 attachment-local 有它自己的像素预算（4,194,304 px ≈ 4MP），
 * 从资产托盘/画廊拖进对话的那一张被宿主归一化过（本机实测 3584×2016 PNG → 2730×1536 JPEG），
 * 模型拿 comfy_* 的 image 只能拿到那张缩过的副本。取证与数字见 docs/0.9.11-rework-recon.md R6。
 *
 * 为什么不做「把引用自动写进正在编辑的消息」：宿主 composer 的文本态由编辑器自持（宿主 bundle 里
 * [data-composer-input] 那条注释写得很直白），全 bundle 扫 insertMention / setComposerDraft /
 * setDraftText / stageDroppedText 均 0 命中；插件唯一能写文本的通道 sendUserMessage 会【新增一轮对话】
 * —— 队长裁定不走。所以这一发只做「看得见 + 一次粘贴」，绝不 DOM 硬写宿主编辑器。
 *
 * 这份套件钉的是六条验收（t5 合同）：
 *   ① 引用格式：一律 @"绝对路径"，含空格/中文都对；带引号或换行的路径【不生成】引用（宁缺不假）；
 *   ② 只认插件自己服务的两条地址（raw 的 path= / thumb-src 的 path=）⇒ 普通 OS 图、别的插件的图、
 *      视频音频的拖动一律不加引用，dragstart 一律不 preventDefault、不碰 dataTransfer；
 *   ③ 缺失/不可读 ⇒ 可见退化说明，不交出一条失效引用；
 *   ④ 待引用那一行：整条路径可见 + 一键复制 + 粘贴提示；剪贴板写进去的是引用本身；写不进去时点名并留「复制」；
 *      dragstart 那一路【零 DOM 改动】（拖动中途改 DOM 有打断这一发拖动的风险）；DOM 兜底只在点击那一路；
 *   ⑤ 工具侧：image 参数写清优先级（消息里的原图路径优先，附件只是归一化副本，没有原图路径才用附件；两条都原样传）；
 *   ⑥ 托盘那一行渲染在滚动层之外（不靠滚到某处才看见），且没有把引用写进任何输入框、没有多发一条消息。
 *
 * 离线：不连 ComfyUI、不起 GUI。被验的判定与文案是从 client/index.js 里【切出真实现求值】的，
 * 连两条地址的拼法（assetRawSrcOf / assetThumbSrcOf / fileBaseOf）也是真的 —— 不是把字符串抄进测试。
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const CLIENT_SRC = readFileSync(resolve(ROOT, "client", "index.js"), "utf8");
const IDX_SRC = readFileSync(resolve(ROOT, "index.js"), "utf8");

let assertions = 0;
let failed = 0;
const ok = (label, cond) => {
	assertions += 1;
	if (cond !== true) {
		failed += 1;
		console.log(`  ✗ ${label} —— 条件不成立`);
	}
};
const eq = (label, got, want) => {
	assertions += 1;
	const a = JSON.stringify(got);
	const b = JSON.stringify(want);
	if (a !== b) {
		failed += 1;
		console.log(`  ✗ ${label} —— 实得 ${a}，应为 ${b}`);
	}
};
const has = (label, text, needle) => ok(label, typeof text === "string" && text.includes(needle));
const hasNot = (label, text, needle) => ok(label, typeof text === "string" && !text.includes(needle));
const countOf = (text, needle) => (typeof text === "string" ? text.split(needle).length - 1 : 0);
const section = (title) => console.log(`\n== ${title}`);

/* ================= 0) 切出真实现（不是抄字符串） ================= */
section("0. 从 client/index.js 切出 t5 那段真实现 + 两份真地址拼法");

const blockStart = CLIENT_SRC.indexOf("/* ---- 0.9.11 t5 原图路径引用（A 方案");
const blockEnd = CLIENT_SRC.indexOf("/* ---- /0.9.11 t5 原图路径引用 ---- */");
ok(`t5 那段有起止标记（实得 start=${blockStart} end=${blockEnd}）`, blockStart > 0 && blockEnd > blockStart);
const T5_BLOCK = CLIENT_SRC.slice(blockStart, blockEnd);

// 真地址拼法：raw 与 thumb-src 各切一份真实现（thumb 那份还要 fileBaseOf 与路由常量，都是真身）。
const rawOfLine = CLIENT_SRC.match(/\n\t+const assetRawSrcOf = \(file\) =>[^\n]*\n/);
const thumbRouteLine = CLIENT_SRC.match(/\n\t+const ASSET_THUMB_SRC_ROUTE = "[^"]*";[^\n]*\n/);
const thumbSrcStart = CLIENT_SRC.search(/\n\t+const assetThumbSrcOf = \(row\) => \{/);
const thumbSrcSliceStart = thumbSrcStart;
const thumbSrcSliceEnd = CLIENT_SRC.search(/\n\t+const assetDisplaySrcOf =/);
ok("切到了 assetRawSrcOf 真实现", rawOfLine !== null);
ok("切到了 ASSET_THUMB_SRC_ROUTE 常量", thumbRouteLine !== null);
ok("切到了 assetThumbSrcOf 真实现", thumbSrcSliceStart > 0 && thumbSrcSliceEnd > thumbSrcSliceStart);
const FILE_BASE_LINE = CLIENT_SRC.match(/\n\t+const fileBaseOf = \(path\) =>[^\n]*\n/);
ok("切到了 fileBaseOf 真实现", FILE_BASE_LINE !== null);
// assetThumbSrcOf 里要用 assetOriginPathOf 认原图 —— 那也是真身，一并切进来。
const ORIGIN_FN = CLIENT_SRC.match(/\n\t+const assetOriginPathOf = \(row\) => \{[\s\S]*?\n\t+\};\n/);
ok("切到了 assetOriginPathOf 真实现", ORIGIN_FN !== null);

const buildT5 = (overrider) => {
	const consoleFake = { warn: [], log: [], error: [] };
	const fakeConsole = { warn: (m) => consoleFake.warn.push(String(m)), log: (m) => consoleFake.log.push(String(m)), error: (m) => consoleFake.error.push(String(m)) };
	const doc = overrider.doc === undefined ? null : overrider.doc;
	const navigator = overrider.navigator === undefined ? null : overrider.navigator;
	const factory = new Function(
		"console",
		"document",
		"navigator",
		`${FILE_BASE_LINE[0]}${rawOfLine === null ? "" : rawOfLine[0]}${thumbRouteLine === null ? "" : thumbRouteLine[0]}${ORIGIN_FN === null ? "" : ORIGIN_FN[0]}${CLIENT_SRC.slice(thumbSrcSliceStart, thumbSrcSliceEnd)}
${T5_BLOCK}
return { assetPathReferenceOf, assetPathRefOriginFromSrcOf, assetPathRefAbsoluteOf, assetPathRefArmOf, assetPathRefCopyOf, assetPathRefCopyClickOf, assetPathRefBox, assetPathRefPublish, assetPathRefSubscribe, assetPathRefClear, assetPathRefDragStartOf, installAssetPathRefDragWatch, assetPathRefFactsOf, assetPathRefCopyDecisionOf, assetPathRefPolicyReadOf, assetPathRefPolicyBox, assetPathRefShownOf, assetPathRefRowTextOf, ASSET_PATH_REF_RAW_NEEDLE, ASSET_PATH_REF_THUMB_NEEDLE, ASSET_PATH_REF_NOTE_ARMING, ASSET_PATH_REF_NOTE_COPIED, ASSET_PATH_REF_NOTE_FAILED, ASSET_PATH_REF_NOTE_UNSAFE, ASSET_PATH_REF_NOTE_MISSING, ASSET_PATH_REF_NOTE_UNKNOWN, ASSET_PATH_REF_ROW_ARMING, ASSET_PATH_REF_ROW_COPIED, ASSET_PATH_REF_ROW_FAILED, ASSET_PATH_REF_ROW_UNKNOWN, ASSET_PATH_REF_ROW_MS, assetRawSrcOf, assetThumbSrcOf, fileBaseOf };`,
	);
	return { api: factory(fakeConsole, doc, navigator), consoleFake };
};

/* ================= 1) 引用格式 ================= */
section("1. 引用格式：一律 @\"绝对路径\"；带引号/换行不生成引用");
{
	const { api } = buildT5({});
	eq("普通 Windows 路径 → 引号形式", api.assetPathReferenceOf("D:\\pics\\a.png"), '@"D:\\pics\\a.png"');
	eq("含空格的路径必须整条引起来（否则宿主会按空格切成两段）", api.assetPathReferenceOf("D:\\My Pics\\holiday shot.png"), '@"D:\\My Pics\\holiday shot.png"');
	eq("中文路径原样保留", api.assetPathReferenceOf("D:\\照片\\春节 全家福.png"), '@"D:\\照片\\春节 全家福.png"');
	eq("UNC 路径原样保留", api.assetPathReferenceOf("\\\\nas\\share\\a.png"), '@"\\\\nas\\share\\a.png"');
	eq("首尾空白先 trim", api.assetPathReferenceOf("  D:\\pics\\a.png  "), '@"D:\\pics\\a.png"');
	// 负控：含空格那条如果没引号，宿主就会把它当两个 token —— 引号必须在最外层，内层正好是路径本身。
	const quoted = api.assetPathReferenceOf("D:\\My Pics\\holiday shot.png");
	ok("负控：未加引号的同一路径会被空格切开（这就是必须引号的原因）", "D:\\My Pics\\holiday shot.png".split(" ").length === 3);
	ok("引号在最外层、内层正好是路径本身", quoted.startsWith('@"') && quoted.endsWith('"') && quoted.slice(2, -1) === "D:\\My Pics\\holiday shot.png");
	// 交不出去的路径：宁可不生成，也不交出一条会歧义的假引用。
	eq("路径里带双引号 → null（不生成）", api.assetPathReferenceOf('D:\\pics\\a"b.png'), null);
	eq("路径里带换行 → null", api.assetPathReferenceOf("D:\\pics\\a\nb.png"), null);
	eq("路径里带中文弯引号 → null", api.assetPathReferenceOf("D:\\照片\\“春节”.png"), null);
	eq("路径里带 ASCII 撇号 → null（宿主 @ 引用的边界会歧义）", api.assetPathReferenceOf("D:\\pics\\it's.png"), null);
	eq("空串 → null", api.assetPathReferenceOf(""), null);
	eq("只有空白 → null", api.assetPathReferenceOf("   "), null);
	eq("非串（null）→ null", api.assetPathReferenceOf(null), null);
	eq("非串（对象）→ null", api.assetPathReferenceOf({ path: "D:\\a.png" }), null);
}

/* ================= 2) 只认插件自己服务的两条地址 ================= */
section("2. 从 <img> 的 src 反解原图：真地址拼法同源；别的地址一条都不认");
{
	const { api } = buildT5({});
	const origin = "D:\\ComfyUI\\output\\会话 12\\image\\春节 全家福.png";
	const rawSrc = api.assetRawSrcOf(origin);
	has("真 assetRawSrcOf 拼出来的地址带 raw needle", rawSrc, api.ASSET_PATH_REF_RAW_NEEDLE);
	eq("raw 地址反解回原图（逐字符相等）", api.assetPathRefOriginFromSrcOf(rawSrc), origin);
	const row = { path: "D:\\ComfyUI\\output\\thumb\\春节 全家福.png", originPath: origin, scaled: true, displayPath: "D:\\ComfyUI\\output\\thumb\\春节 全家福.png" };
	const thumbSrc = api.assetThumbSrcOf(row);
	ok("真 assetThumbSrcOf 拼出来的地址带 thumb needle（且不是 raw 那条）", thumbSrc.includes(api.ASSET_PATH_REF_THUMB_NEEDLE) && !thumbSrc.includes(api.ASSET_PATH_REF_RAW_NEEDLE));
	eq("thumb-src 地址反解回的是【原图】(originPath)，不是副本", api.assetPathRefOriginFromSrcOf(thumbSrc), origin);
	eq("副本名不会被当成原图（fileBaseOf 只吃 basename）", api.assetPathRefOriginFromSrcOf(thumbSrc).includes("\\thumb\\"), false);
	// 负控：needle 换错就认不出 —— 证明认的是那两条地址，不是「任何带 path= 的串」。
	eq("负控：needle 写错 ⇒ 认不出（这条认址是机制，不是约定）", api.assetPathRefOriginFromSrcOf(rawSrc, "comfyui/assets/WRONG?path=", "comfyui/assets/thumb-src/"), "");
	// 普通拖拽 / 别的来源：一律不认。
	for (const [label, src] of [
		["OS 里拖进来的图（https）", "https://cdn.example.com/img/a.png"],
		["本地 blob（编辑过的图）", "blob:https://app.example/6f1b-2"],
		["内联 data 图", "data:image/png;base64,iVBORw0KGgo="],
		["扩图卡的预览输出地址", "/comfyui/preview-output?name=board.png&ts=1700000000"],
		["别的插件的 raw", "/other-plugin/raw?path=D:\\a.png"],
		["宿主附件地址", "attachment://image/1234"],
		["raw 但没有 path=", "/comfyui/assets/raw"],
		["坏百分号编码（decode 抛）", "/comfyui/assets/raw?path=D%:\\a.png"],
		["空串", ""],
		["非串", null],
	]) {
		eq(`不认：${label}`, api.assetPathRefOriginFromSrcOf(src), "");
	}
	eq("raw 地址上再挂别的查询参数也照样只取 path= 那一段", api.assetPathRefOriginFromSrcOf(`${rawSrc}&cache=no-store`), origin);
}

/* ================= 3) armOf 三态 ================= */
section("3. armOf：none（不是插件资产）/ degraded（引用交不出去）/ armed（备好）");
{
	const { api } = buildT5({});
	const good = api.assetRawSrcOf("D:\\pics\\a.png");
	eq("armed：kind + ref + path 三样都对", api.assetPathRefArmOf(good), { kind: "armed", ref: '@"D:\\pics\\a.png"', path: "D:\\pics\\a.png", note: "" });
	eq("none：根本不是插件资产（连说明都不该有）", api.assetPathRefArmOf("https://cdn.example.com/a.png"), { kind: "none", ref: null, path: "", note: "" });
	const degraded = api.assetPathRefArmOf(api.assetRawSrcOf('D:\\pics\\a"b.png'));
	eq("degraded：kind 与 path 在、ref 为 null", { kind: degraded.kind, ref: degraded.ref, path: degraded.path }, { kind: "degraded", ref: null, path: 'D:\\pics\\a"b.png' });
	has("degraded 的说明点明了「没有生成引用」", degraded.note, "没有生成引用");
	has("degraded 的说明点明了「拖拽本身不受影响」", degraded.note, "拖拽本身不受影响");
	has("degraded 的说明点出了原因（带引号或换行）", degraded.note, "带引号或换行");
	// 认得出但不是绝对路径 ⇒ 也降级：@ 引用要的是能直接打开那一条，相对路径对 comfy_* 的 image 没用。
	eq("相对路径 ⇒ degraded（不交出一条打不开的引用）", api.assetPathRefArmOf("/comfyui/assets/raw?path=a.png"), { kind: "degraded", ref: null, path: "a.png", note: api.ASSET_PATH_REF_NOTE_MISSING });
	has("缺绝对路径这一条的说明也写着「认不出原图绝对路径」", api.ASSET_PATH_REF_NOTE_MISSING, "认不出原图绝对路径");
	eq("绝对性判点：盘符 / UNC / POSIX 都算绝对", [api.assetPathRefAbsoluteOf("D:\\a.png"), api.assetPathRefAbsoluteOf("C:/x/a.png"), api.assetPathRefAbsoluteOf("\\\\nas\\share\\a.png"), api.assetPathRefAbsoluteOf("/srv/a.png")], [true, true, true, true]);
	eq("绝对性判点：相对/盘符不带斜杠/空 都不算", [api.assetPathRefAbsoluteOf("a.png"), api.assetPathRefAbsoluteOf("D:a.png"), api.assetPathRefAbsoluteOf("./a.png"), api.assetPathRefAbsoluteOf("")], [false, false, false, false]);
}

/* ================= 4) dragstart 真驱动 ================= */
section("4. dragstart 真驱动：不拦拖、不碰 dataTransfer、盒子先 armed 后 copied/failed、零 DOM 改动");
{
	const written = [];
	const clipOk = { writeText: async (text) => void written.push(text) };
	const docSpy = { createElementCount: 0, execCommands: [], addEventListener: () => {}, removeEventListener: () => {} };
	const fakeDoc = {
		addEventListener: docSpy.addEventListener,
		removeEventListener: docSpy.removeEventListener,
		createElement: () => {
			docSpy.createElementCount += 1;
			return { value: "", setAttribute: () => {}, style: {}, select: () => {}, setSelectionRange: () => {}, remove: () => {} };
		},
		body: { appendChild: () => {} },
		execCommand: (name) => {
			docSpy.execCommands.push(name);
			return true;
		},
	};
	const { api, consoleFake } = buildT5({ navigator: { clipboard: clipOk }, doc: fakeDoc });
	const box = api.assetPathRefBox;
	api.assetPathRefClear(box);

	const prevented = [];
	const dataTransferTouched = [];
	const imgSrc = api.assetRawSrcOf("D:\\pics\\大图.png");
	/* 0.9.11 t7 F9：这一节的三格要走的正是【会被宿主压】那一发 —— 所以元素带得上报事实、deps 带得上宿主的归一化表。
	   这里故意用宿主那三个已知默认（4 MP / 8192 / 4 MiB）当 deps 的值：夹具里的 deps 是喂进去的假装载结果，
	   不是在插件里写死（写死那条由 tests/verify-client-config.mjs §3 的「代码里没有 4194304」钉住）。 */
	const hostPolicy = { maxPixels: 4194304, maxDimension: 8192, maxBytes: 4194304 };
	const copyDeps = { policy: hostPolicy, limits: null };
	const event = {
		// 2600×1900 = 4.94 MP ⇒ 超 4 MP 的归一化像素闸 ⇒ 这一发确实会被压 ⇒ 该抄。
		target: { tagName: "IMG", naturalWidth: 2600, naturalHeight: 1900, getAttribute: (name) => (name === "src" ? imgSrc : name === "data-asset-bytes" ? "6000000" : null) },
		preventDefault: () => prevented.push(true),
		dataTransfer: { setData: (k, v) => dataTransferTouched.push([k, v]), setDragImage: () => dataTransferTouched.push(["setDragImage"]) },
	};
	const handled = api.assetPathRefDragStartOf(event, box, undefined, copyDeps);
	eq("这一发被认下（返回 true）", handled, true);
	eq("会被压的那一发先写 armed（照旧，不是 ready）", box.value.kind, "armed");
	eq("绝不 preventDefault（0.8.0 起浏览器带副本字节，一个字没动）", prevented.length, 0);
	eq("绝不碰 dataTransfer（不改 setData / setDragImage）", dataTransferTouched.length, 0);
	eq("起手先写 armed", box.value.kind, "armed");
	has("armed 那一行说「正在写剪贴板」", box.value.note, "正在写剪贴板");
	eq("armed 里 ref 就是引用本身", box.value.ref, '@"D:\\pics\\大图.png"');
	eq("armed 里 path 是原图不是副本", box.value.path, "D:\\pics\\大图.png");
	eq("dragstart 那一路【零 DOM 改动】（不建临时 textarea、不 execCommand）", `${docSpy.createElementCount}/${docSpy.execCommands.length}`, "0/0");

	await new Promise((r) => setTimeout(r, 0));
	eq("异步剪贴板写完后改成 copied", box.value.kind, "copied");
	eq("写进剪贴板的就是那条引用（含引号形式）", written, ['@"D:\\pics\\大图.png"']);
	has("copied 的文案教用户怎么带进消息（Ctrl+V）", box.value.note, "Ctrl+V");
	has("copied 的文案点名拖进去的那张是副本", box.value.note, "副本");
	has("copied 的文案给出「删掉副本」这条出路", box.value.note, "把它从输入框删掉");
	eq("没有 warn（这一路是顺的）", consoleFake.warn.length, 0);

	// 剪贴板拒接（Chromium 在拖动里给 NotAllowedError 是常态）：不静默、留「复制」那条路。
	const clipDenied = { writeText: async () => { const e = new Error("denied"); e.name = "NotAllowedError"; throw e; } };
	const denied = buildT5({ navigator: { clipboard: clipDenied }, doc: fakeDoc });
	const box2 = denied.api.assetPathRefBox;
	denied.api.assetPathRefClear(box2);
	denied.api.assetPathRefDragStartOf({ target: { tagName: "IMG", naturalWidth: 2600, naturalHeight: 1900, getAttribute: () => api.assetRawSrcOf("D:\\pics\\b.png") } }, box2, undefined, copyDeps);
	eq("拒接前先 armed（引用已经在屏上，不藏）", box2.value.kind, "armed");
	await new Promise((r) => setTimeout(r, 0));
	eq("拒接后改成 failed", box2.value.kind, "failed");
	eq("把浏览器的原因留着（排查用）", box2.value.copyReason, "NotAllowedError");
	has("failed 的文案说明引用没丢", box2.value.note, "引用没丢");
	has("failed 的文案给出「复制」按钮这条出路", box2.value.note, "复制");
	eq("failed 时 ref 仍在（那一行还有可复制的东西）", box2.value.ref, '@"D:\\pics\\b.png"');

	// 没有剪贴板 API：也不炸，直接 failed（no-clipboard）。
	const noClip = buildT5({ navigator: {}, doc: null });
	const box3 = noClip.api.assetPathRefBox;
	noClip.api.assetPathRefDragStartOf({ target: { tagName: "IMG", naturalWidth: 3000, naturalHeight: 2000, getAttribute: () => api.assetRawSrcOf("D:\\pics\\c.png") } }, box3, undefined, copyDeps);
	await new Promise((r) => setTimeout(r, 0));
	eq("没有剪贴板 API → failed(no-clipboard)，不抛", { kind: box3.value.kind, reason: box3.value.copyReason }, { kind: "failed", reason: "no-clipboard" });

	// 普通拖拽的负例：非资产的 img / 非 img 元素 / 没有 target —— 一行状态都不写，也不写剪贴板。
	const negClip = [];
	const neg = buildT5({ navigator: { clipboard: { writeText: async (t) => void negClip.push(t) } }, doc: null });
	const negBox = neg.api.assetPathRefBox;
	neg.api.assetPathRefClear(negBox);
	for (const [label, ev] of [
		["别的网站上的图", { target: { tagName: "IMG", getAttribute: () => "https://cdn.example.com/a.png" } }],
		["扩图卡里那张预览输出", { target: { tagName: "IMG", getAttribute: () => "/comfyui/preview-output?name=board.png" } }],
		["视频那一格", { target: { tagName: "VIDEO", getAttribute: () => api.assetRawSrcOf("D:\\pics\\clip.mp4") } }],
		["音频/文本那一格", { target: { tagName: "DIV", getAttribute: () => api.assetRawSrcOf("D:\\pics\\voice.mp3") } }],
		["img 但 src 属性缺失", { target: { tagName: "IMG", getAttribute: () => null } }],
		["没有 target", {}],
		["event 本身缺失", null],
	]) {
		eq(`普通拖拽不误加引用：${label}`, neg.api.assetPathRefDragStartOf(ev, negBox, undefined), false);
	}
	eq("上面这些一行状态都没写（盒子还是 null）", negBox.value, null);
	eq("也一次都没动剪贴板", negClip.length, 0);

	// degraded 也要可见（是资产但引用交不出去）：写盒子、给说明，不写剪贴板。
	const degBox = { value: null, seq: 0, subs: new Set() };
	const degHandled = neg.api.assetPathRefDragStartOf({ target: { tagName: "IMG", getAttribute: () => api.assetRawSrcOf('D:\\pics\\a"b.png') } }, degBox, undefined);
	eq("degraded 这一发认下（要让用户看见为什么没有引用）", degHandled, true);
	eq("degraded 写进盒子", degBox.value.kind, "degraded");
	eq("degraded 不写剪贴板", negClip.length, 0);
	eq("degraded 里没有可复制的 ref", degBox.value.ref, null);
}

/* ================= 4b) 0.9.11 t7 F9：抄不抄，只看宿主那两张表（复测⑥ 的「别打断我」） ================= *
   用户原话（0.9.11 复测⑥ 的追问）：拖一张正常大小的图不该动他剪贴板。而上一版是「凡拖必抄」。
   这一节钉的是新口径：只有【会被宿主归一化】或【命中准入闸门】的那一发才写剪贴板；
   阈值一律吃下发的两张表（normalizationPolicy / imageLimits），两张表读不出、或这张图的尺寸读不出 ⇒ 不抄。
   注意与准入那条的区别：本机准入默认大得离谱（64e6 px / 200MiB 级），归一化才是 4 MP / 8192 / 4 MiB，
   所以「6 MP·3 MiB」这一格在准入那侧 verdict 是「没超限」、按新规仍要抄 —— 这条边界写进实现文档，免得复测时被当成 bug。 */
section("4b. 小图不动剪贴板 / 会被压的才抄 / 读不出也不抄（F9）");
{
	// 纯判定真值表：阈值全是从外面喂进去的（插件自己一个默认数都不写，硬编那条由 verify-client-config §3 钉）。
	const policy = { maxPixels: 4194304, maxDimension: 8192, maxBytes: 4194304 };
	const { api } = buildT5({});
	eq("2048×2048·2MiB ⇒ 不抄（within-limits）", api.assetPathRefCopyDecisionOf({ bytes: 2097152, width: 2048, height: 2048 }, policy, null), { copy: false, reason: "within-limits" });
	eq("2100×2000 = 4.2MP ⇒ 抄（normalization-pixels）", api.assetPathRefCopyDecisionOf({ bytes: 2097152, width: 2100, height: 2000 }, policy, null), { copy: true, reason: "normalization-pixels" });
	eq("8193×500（4.09MP 没超、单边 8193 超）⇒ 抄（normalization-dimension）", api.assetPathRefCopyDecisionOf({ bytes: 100000, width: 8193, height: 500 }, policy, null), { copy: true, reason: "normalization-dimension" });
	eq("字节超 4MiB（像素小）⇒ 抄（normalization-bytes）", api.assetPathRefCopyDecisionOf({ bytes: 5 * 1024 * 1024, width: 512, height: 512 }, policy, null), { copy: true, reason: "normalization-bytes" });
	// 用户那张 6MP·3MiB：像素超归一化、字节没超准入 —— 按新规【仍要抄】（原图路径是这类图的救命绳）。
	eq("6MP·3MiB + 准入很宽 ⇒ 仍抄（复测⑥ 点名的那格）", api.assetPathRefCopyDecisionOf({ bytes: 3 * 1024 * 1024, width: 3000, height: 2000 }, policy, { maxImageBytes: 209715200, maxMessageImageBytes: 209715200, maxImagePixels: 64000000, maxImageDimension: 65535 }), { copy: true, reason: "normalization-pixels" });
	eq("只有准入命中（没有归一化表）⇒ 抄（admission-bytes）", api.assetPathRefCopyDecisionOf({ bytes: 2 * 1024 * 1024, width: 800, height: 600 }, null, { maxImageBytes: 1048576 }), { copy: true, reason: "admission-bytes" });
	eq("字节那闸有两把时取更严的一条（整条消息的上限先到）", api.assetPathRefCopyDecisionOf({ bytes: 2 * 1024 * 1024, width: 800, height: 600 }, null, { maxImageBytes: 8388608, maxMessageImageBytes: 1048576 }), { copy: true, reason: "admission-bytes" });
	eq("尺寸读得出、字节读不出 ⇒ 不硬判字节那一闸，但像素超了照样抄", api.assetPathRefCopyDecisionOf({ bytes: null, width: 3000, height: 2000 }, policy, null), { copy: true, reason: "normalization-pixels" });
	eq("两张表都在、尺寸读得出、字节读不出且都不超 ⇒ 只能存疑 ⇒ 不抄（unknown-facts）", api.assetPathRefCopyDecisionOf({ bytes: null, width: 1024, height: 768 }, policy, { maxImageBytes: 8388608 }), { copy: false, reason: "unknown-facts" });
	eq("这张图三项事实全读不出 ⇒ 不抄（unknown-facts）", api.assetPathRefCopyDecisionOf(null, policy, null), { copy: false, reason: "unknown-facts" });
	eq("两张表都读不出 ⇒ 不抄（unknown-policy，老宿主就长这样）", api.assetPathRefCopyDecisionOf({ bytes: 9 * 1024 * 1024, width: 4000, height: 3000 }, null, null), { copy: false, reason: "unknown-policy" });
	eq("宿主只给一把阈值 ⇒ 那一把照判、另一闸不猜", api.assetPathRefCopyDecisionOf({ bytes: 5 * 1024 * 1024, width: 640, height: 480 }, { maxBytes: 4194304 }, null), { copy: true, reason: "normalization-bytes" });
	eq("宿主只给像素一把、这张图字节超但像素不超 ⇒ 不抄（不给的那闸不替宿主猜）", api.assetPathRefCopyDecisionOf({ bytes: 40 * 1024 * 1024, width: 640, height: 480 }, { maxPixels: 4194304 }, null), { copy: false, reason: "within-limits" });

	// 行为侧：正常小图静默（不发布提示行）、会被压的才抄、读不出仍可见。
	const wrote = [];
	const beh = buildT5({ navigator: { clipboard: { writeText: async (t) => void wrote.push(t) } }, doc: null });
	const b = beh.api.assetPathRefBox;
	beh.api.assetPathRefClear(b);
	const tile = (name, w, h, bytes) => ({
		tagName: "IMG",
		naturalWidth: w,
		naturalHeight: h,
		getAttribute: (attr) => (attr === "src" ? beh.api.assetRawSrcOf(`D:\\pics\\${name}.png`) : attr === "data-asset-bytes" ? String(bytes) : null),
	});
	// 先摆一行旧提示：正常小图拖起手时应把它清掉，且不发布新提示行。
	beh.api.assetPathRefPublish(b, { kind: "ready", ref: '@"D:\\pics\\之前.png"', path: "D:\\pics\\之前.png", note: "旧行", copyReason: "unknown-policy", stamp: Date.now() }, 7000);
	eq("准备：上一张图的提示行还在", b.value && b.value.kind, "ready");
	beh.api.assetPathRefDragStartOf({ target: tile("小图", 2048, 2048, 2097152) }, b, undefined, { policy, limits: null });
	await new Promise((r) => setTimeout(r, 0));
	eq("正常小图（within-limits）不发布提示行，拖拽完全静默", b.value, null);
	eq("小图【没有】写剪贴板（复测⑥ 要的就是这个）", wrote.length, 0);

	beh.api.assetPathRefDragStartOf({ target: tile("大图", 3000, 2000, 3145728) }, b, undefined, { policy, limits: null });
	eq("会被压的那一发先 armed", b.value.kind, "armed");
	await new Promise((r) => setTimeout(r, 0));
	eq("会被压的那一发抄完了（copied）", b.value.kind, "copied");
	eq("确实写了一次、写的是引用", wrote, ['@"D:\\pics\\大图.png"']);
	eq("copied 的行内短句照旧教 Ctrl+V", beh.api.assetPathRefRowTextOf(b.value), beh.api.ASSET_PATH_REF_ROW_COPIED);

	beh.api.assetPathRefDragStartOf({ target: tile("没解码", 0, 0, 0) }, b, undefined, { policy, limits: null });
	await new Promise((r) => setTimeout(r, 0));
	eq("这张连事实都读不出 ⇒ ready/unknown-facts", { kind: b.value.kind, reason: b.value.copyReason }, { kind: "ready", reason: "unknown-facts" });
	eq("也没写剪贴板（前面那次之外没有第二次）", wrote.length, 1);
	eq("unknown 的行内短句把原因摊开", beh.api.assetPathRefRowTextOf(b.value), beh.api.ASSET_PATH_REF_ROW_UNKNOWN);
	beh.api.assetPathRefDragStartOf({ target: tile("老宿主", 3000, 2000, 3145728) }, b, undefined, { policy: null, limits: null });
	await new Promise((r) => setTimeout(r, 0));
	eq("老宿主两张表都没有 ⇒ 明明会被压也不抄（unknown-policy，宁缺不猜）", { kind: b.value.kind, reason: b.value.copyReason }, { kind: "ready", reason: "unknown-policy" });
	eq("依旧只有那一次写入", wrote.length, 1);

	// 阈值读取那段：装载时打一次、失败不记账（下一次拖再补），值只吃 attachmentNormalization 那个键。
	const pbox = { value: null, loaded: false, promise: null };
	let calls = 0;
	const fakeFetch = async (route) => {
		calls += 1;
		if (route !== "/comfyui/client-config") throw new Error(`只该打那条出口，实得 ${route}`);
		return { ok: true, json: async () => ({ attachmentNormalization: { maxPixels: 123, maxDimension: null, maxBytes: 456 } }) };
	};
	await api.assetPathRefPolicyReadOf(pbox, fakeFetch, "/comfyui/client-config");
	eq("读回来的就是那张表（原样，不补默认值）", pbox.value, { maxPixels: 123, maxDimension: null, maxBytes: 456 });
	eq("读到之后 loaded = true（不再重复打）", pbox.loaded, true);
	void api.assetPathRefPolicyReadOf(pbox, fakeFetch, "/comfyui/client-config");
	eq("已 loaded ⇒ 第二次调用不发请求", calls, 1);
	const pbox2 = { value: null, loaded: false, promise: null };
	await api.assetPathRefPolicyReadOf(pbox2, async () => { throw new Error("network down"); }, "/comfyui/client-config");
	eq("网络失败 ⇒ 值留 null", pbox2.value, null);
	eq("失败不记账（loaded 仍 false，下一次拖起手会补打）", pbox2.loaded, false);
	ok("失败的 promise 已清空，可以重试", pbox2.promise === null);
	const pbox3 = { value: null, loaded: false, promise: null };
	await api.assetPathRefPolicyReadOf(pbox3, async () => ({ ok: true, json: async () => ({ imageLimits: { maxImageBytes: 8388608 } }) }), "/comfyui/client-config");
	eq("载荷里没有归一化那个键 ⇒ null（不拿 imageLimits 冒充）", pbox3.value, null);
	eq("而且没写死阈值：判定里那张 null 表 ⇒ unknown-policy", api.assetPathRefCopyDecisionOf({ bytes: 9000000, width: 4000, height: 3000 }, pbox3.value, null), { copy: false, reason: "unknown-policy" });

	// 元素事实那一段：优先吃 <img> 自己的 natural*（被拖走的就是这一张正在显示的字节），属性只作兜底。
	eq("natural 读不到时退回行里的 data-asset-w / data-asset-h", api.assetPathRefFactsOf({ getAttribute: (n) => (n === "data-asset-bytes" ? "123" : n === "data-asset-w" ? "640" : n === "data-asset-h" ? "480" : null) }), { bytes: 123, width: 640, height: 480 });
	eq("三项都没有 ⇒ null（后面一律不抄）", api.assetPathRefFactsOf({ getAttribute: () => null }), null);
	eq("没有 getAttribute（不是元素）⇒ null", api.assetPathRefFactsOf({}), null);
	eq("属性里写 0 不算事实（0 px 的图不配当证据）", api.assetPathRefFactsOf({ getAttribute: (n) => (n === "data-asset-bytes" ? "0" : n === "data-asset-w" ? "0" : null) }), null);
}

/* ================= 5) 监听挂载/退订 + 没有 document 的退化 ================= */
section("5. document 捕获相监听：装得上、退得掉；没有 document 只 warn 不炸");
{
	const { api, consoleFake } = buildT5({ navigator: { clipboard: { writeText: async () => {} } }, doc: null });
	const hooked = [];
	const doc = { addEventListener: (kind, fn, capture) => hooked.push([kind, fn, capture]), removeEventListener: (kind, fn, capture) => hooked.push(["off", kind, fn, capture]) };
	const dispose = api.installAssetPathRefDragWatch(api.assetPathRefBox, doc, undefined);
	eq("挂的就是 dragstart、捕获相（捕获相才收得到内层 img 的那一发）", [hooked[0][0], hooked[0][2]], ["dragstart", true]);
	eq("挂上来的这一枚是函数", typeof hooked[0][1], "function");
	dispose();
	// 夹具的 removeEventListener 多推了一枚 "off" 标记，所以这里下标整体后移一位。
	eq("退订把【同一个】函数摘掉（不泄漏）", [hooked[1][0], hooked[1][1], hooked[1][2] === hooked[0][1], hooked[1][3]], ["off", "dragstart", true, true]);

	const noDoc = api.installAssetPathRefDragWatch(api.assetPathRefBox, null, undefined);
	eq("没有 document ⇒ 返回一个空 disposer（不炸）", typeof noDoc, "function");
	noDoc();
	ok("没有 document 时留了一条 warn（少一个能力要说得出口）", consoleFake.warn.some((m) => m.includes("没有 document")));

	// 订阅者抛了不能把这一发拖动带崩（盒子已经写值，是订阅者自己的问题）。
	const throwerBox = { value: null, seq: 0, subs: new Set([(v) => { throw new Error("订阅者炸了"); }]) };
	const warnedBefore = consoleFake.warn.length;
	api.assetPathRefPublish(throwerBox, { kind: "armed", ref: '@"D:\\a.png"', path: "D:\\a.png", note: "", stamp: 1 });
	eq("订阅者抛了 ⇒ 值照样写进盒子", throwerBox.value.kind, "armed");
	ok("并且 warn 了一句（不是静默）", consoleFake.warn.length > warnedBefore && consoleFake.warn[consoleFake.warn.length - 1].includes("订阅者"));
}

/* ================= 6) 「复制」按钮那一路：DOM 兜底只在点击时 ================= */
section("6. 点击复制：异步 API 不行才走 execCommand 兜底（宿主自己那份助手的写法）");
{
	const mkDoc = (execResult) => {
		const nodes = [];
		const doc = {
			createElement: () => {
				const node = { value: "", setAttribute: () => {}, style: {}, select: () => nodes.push(["select"]), setSelectionRange: (a, b) => nodes.push(["setSelectionRange", a, b]), remove: () => nodes.push(["remove"]) };
				nodes.push(["createElement"]);
				return node;
			},
			body: { appendChild: () => nodes.push(["appendChild"]) },
			execCommand: (name) => {
				nodes.push(["execCommand", name]);
				return execResult;
			},
		};
		return { doc, nodes };
	};
	{
		const { api } = buildT5({ navigator: { clipboard: { writeText: async () => {} } }, doc: null });
		const r = await api.assetPathRefCopyClickOf('@"D:\\a.png"', {});
		eq("异步 API 成功就用它，不碰 DOM", { ok: r.ok, reason: r.reason }, { ok: true, reason: "" });
	}
	{
		const { api } = buildT5({ navigator: {}, doc: null });
		const { doc, nodes } = mkDoc(true);
		const r = await api.assetPathRefCopyClickOf('@"D:\\a.png"', { doc });
		eq("没有异步 API ⇒ 走 execCommand 兜底成功", { ok: r.ok, reason: r.reason }, { ok: true, reason: "fallback" });
		eq("兜底那一路的动作序列", nodes.map((n) => n[0]), ["createElement", "appendChild", "select", "setSelectionRange", "execCommand", "remove"]);
	}
	{
		const { api } = buildT5({ navigator: { clipboard: { writeText: async () => { throw new Error("nope"); } } }, doc: null });
		const { doc } = mkDoc(false);
		const r = await api.assetPathRefCopyClickOf('@"D:\\a.png"', { doc });
		eq("execCommand 返回 false ⇒ failed(fallback-failed)", { ok: r.ok, reason: r.reason }, { ok: false, reason: "fallback-failed" });
	}
	{
		const { api } = buildT5({ navigator: {}, doc: null });
		const r = await api.assetPathRefCopyClickOf('@"D:\\a.png"', { doc: { createElement: () => { throw new Error("造不出来"); }, body: {}, execCommand: () => true } });
		eq("兜底过程抛了 ⇒ failed(fallback-threw)，不外抛", { ok: r.ok, reason: r.reason }, { ok: false, reason: "fallback-threw" });
	}
	{
		const { api } = buildT5({});
		const r0 = await api.assetPathRefCopyOf("", {});
		eq("空引用不写剪贴板", { ok: r0.ok, reason: r0.reason }, { ok: false, reason: "empty" });
	}
}

/* ================= 7) 盒子/订阅：托盘后开也读得到同一份 ================= */
section("7. 模块级盒子：留值、递增 seq、订阅/退订（两个组件之间唯一的通道）");
{
	const { api } = buildT5({});
	const box = { value: null, seq: 0, subs: new Set() };
	const got = [];
	const off = api.assetPathRefSubscribe(box, (v) => got.push(v && v.kind));
	api.assetPathRefPublish(box, { kind: "armed", ref: '@"D:\\a.png"', path: "D:\\a.png", note: "", stamp: 1 });
	api.assetPathRefPublish(box, { kind: "copied", ref: '@"D:\\a.png"', path: "D:\\a.png", note: "", stamp: 2 });
	eq("订阅者按序收到", got, ["armed", "copied"]);
	eq("seq 递增（谁写谁不写一眼看得出来）", box.seq, 2);
	eq("值留在盒子里 ⇒ 托盘那会儿还没打开，打开这一刻读到同一份", box.value.kind, "copied");
	off();
	api.assetPathRefPublish(box, { kind: "failed", ref: null, path: "", note: "", stamp: 3 });
	eq("退订之后不再收（卸载不泄漏）", got.length, 2);
	api.assetPathRefClear(box);
	eq("assetPathRefClear 把这一行关掉", box.value, null);
	eq("非函数的订阅者不挂（也不会炸）", api.assetPathRefSubscribe(box, null)(), undefined);
}

/* ================= 8) 托盘那一行的接线（渲染层结构断言） ================= */
section("8. 托盘「待引用」行：在滚动层之外、可复制可关掉、没写宿主输入框、没多发消息");
{
	const panelStart = CLIENT_SRC.indexOf("function AssetsPanel({ sessionId, sendUser })");
	const panelEnd = CLIENT_SRC.indexOf("function ComfyTurnGallery");
	ok("切到了 AssetsPanel 整段", panelStart > 0 && panelEnd > panelStart);
	const panel = CLIENT_SRC.slice(panelStart, panelEnd);
	const stripAt = panel.indexOf('"data-asset-path-ref"');
	ok("这一行真的渲染在面板里（data-asset-path-ref 标着 kind）", stripAt > 0);
	has("kind 取自状态", panel, '"data-asset-path-ref": pathRef.kind');
	ok("这一行在滚动层【之前】（跟 A3 那条错误行同一个理由：不靠滚到某处才看见）", stripAt > 0 && stripAt < panel.indexOf("{ ref: panelRef,"));
	const alertAt = panel.indexOf('role: "alert"');
	ok("也在那条操作错误行之后（两条各占一行，不互相盖）", alertAt > 0 && stripAt > alertAt);
	has("带 role/aria-live（读屏也能知道这一行出现了）", panel.slice(stripAt, stripAt + 700), 'role: "status"');
	has("aria-live: polite（不打断用户正在读的东西）", panel.slice(stripAt, stripAt + 700), '"aria-live": "polite"');
	has("整条路径原样可见（code 元素，不截断）", panel, '"data-asset-path-ref-value"');
	has("一键复制那颗按钮", panel, '"data-asset-path-ref-copy"');
	has("复制走点击那一路的 CopyClickOf（dragstart 那一路不许碰 DOM）", panel, "assetPathRefCopyClickOf(pathRef.ref, {})");
	has("还有一颗「知道了」关掉这一行", panel, '"data-asset-path-ref-clear"');
	has("关掉就是清盒子", panel, "assetPathRefClear(assetPathRefBox)");
	// 三样可点/可读的东西（整条路径、复制、知道了）都挂在 pathRef.ref 之后不远处 ⇒ degraded 时只剩说明。
	for (const attr of ['"data-asset-path-ref-value"', '"data-asset-path-ref-copy"', '"data-asset-path-ref-clear"']) {
		const at = panel.indexOf(attr);
		const guardAt = panel.lastIndexOf("pathRef.ref", at);
		ok(`degraded 时不画 ${attr}（它挂在 pathRef.ref 那条件之后）`, at > 0 && guardAt > 0 && at - guardAt < 220);
	}
	has("这一行整体也挂在 pathRef 非空那条件之后（没状态时一行都不占）", panel.slice(Math.max(0, stripAt - 260), stripAt), "pathRef");
	has("degraded / failed 两种状态把边框改成警示色", panel, 'pathRef.kind === "degraded" || pathRef.kind === "failed"');
	// 状态镜像：订阅挂挂载期、卸载退订；初始值取盒子现值。
	has("状态镜像的初始值就是盒子现值（托盘后开也看得到）", panel, "useState(() => assetPathRefBox.value)");
	has("订阅挂在 useEffect，返回的就是退订", panel, "return assetPathRefSubscribe(assetPathRefBox, setPathRef)");
	// 硬边界：这一发绝不写宿主输入框、绝不多发一条消息。
	hasNot("面板这一段里没有 data-composer（不碰宿主编辑器）", panel, "data-composer");
	hasNot("面板这一段里没有 data-composer-input 那种选择器", panel, "[data-composer-input]");
	eq("这一发没有 sendUser( 调用（不新增对话轮次）", countOf(panel, "sendUser("), 1);
	ok("那唯一一处 sendUser 是 0.8.x 的「保存/另存」旧路，不是 t5 的引用（t5 的三处接线都不带 sendUser）", panel.includes("sendUser") && !panel.includes("sendUser(assetPathRef") && !panel.includes("sendUser(pathRef"));
	has("引用只在 t5 那段与面板接线里（没散到别处）", CLIENT_SRC, "installAssetPathRefDragWatch");
	eq("document 监听只在激活期挂【一】次（定义那一处不算调用）", countOf(CLIENT_SRC, "installAssetPathRefDragWatch("), 1);
	ok("定义确实存在（上一句才是调用）", /const installAssetPathRefDragWatch = \(box, doc, copyOptions, deps\)/.test(CLIENT_SRC));
	/* 0.9.11 t7 F9：抄不抄要先过判定，判定不过就直接 return —— 源码里这条闸门必须在（行为在 §4b 真求值）。 */
	has("拖起手先过阈值判定，不放行就当场 return（不写剪贴板）", CLIENT_SRC, "if (decision.copy !== true)");
	has("判定吃的是【两张表】：归一化那张 + 准入那张（不许混成一张）", CLIENT_SRC, "assetPathRefCopyDecisionOf(assetPathRefFactsOf(target), policy, limits)");
	has("归一化那张表在客户端只从下发的 payload.attachmentNormalization 来（不写默认值）", CLIENT_SRC, "payload.attachmentNormalization");
	has("阈值那条出口的取数在装载时打一次（失败下次拖再补）", CLIENT_SRC, "assetPathRefPolicyReadOf(liveDeps.policyBox, liveDeps.fetch, liveDeps.route)");
	has("激活期挂监听的那句带着 0.9.11 t5 的标签", CLIENT_SRC, '"comfyui: 0.9.11 t5 拖起手备好原图路径引用"');
	// 证据留痕：宿主没有草稿写入通道这件事，注释里点名扫过的 needle（真取证在 docs/0.9.11-rework-*.md）。
	has("注释记录了扫过的宿主 needle（为什么不能自动写进消息）", CLIENT_SRC, "insertMention");
	has("注释也记了唯一那条文本通道走不通的原因", CLIENT_SRC, "sendUserMessage 会【新增一轮对话】");
	has("注释写死了这条方案的边界（不自动发送、不自动调工具、不碰宿主编辑器）", CLIENT_SRC, "不自动发送、不自动调工具、不碰宿主编辑器");
}

/* ================= 9) 工具侧优先级指引 ================= */
section("9. image 参数的优先级指引：原图路径 > 聊天附件；两条都原样传");
{
	const hintAt = IDX_SRC.indexOf("const IMAGE_PATH_PICK_HINT =");
	const quoteStart = IDX_SRC.indexOf('"', hintAt);
	const quoteEnd = IDX_SRC.indexOf('";', quoteStart);
	ok("切到了 IMAGE_PATH_PICK_HINT 的字符串字面量（不是抄进测试）", hintAt > 0 && quoteStart > hintAt && quoteEnd > quoteStart);
	const hint = JSON.parse(IDX_SRC.slice(quoteStart, quoteEnd + 1));
	has("点名「消息里写出的原图路径优先」", hint, "pass THAT absolute path");
	has("点名聊天附件只是归一化副本", hint, "normalized preview copy");
	has("给了宿主归一化的数字（4,194,304 px）", hint, "4,194,304");
	has("中文同句也在（模型两边都要看懂）", hint, "消息里写出的原图路径");
	has("只有消息里没有原图路径时才用附件路径（现有规则不被改掉）", hint, "消息里没有原图路径时才用附件路径");
	has("两条路径都原样传的纪律还在（不复制/不改名/不重编码）", hint, "两条路径都原样传，不复制、不改名、不重新编码");
	eq("宿主那侧的键名不在这份描述里（我们不写也不改宿主配置）", hint.includes("normalizedImageMax"), false);
	has("这条 hint 拼进了共享的 image 参数", IDX_SRC, "${IMAGE_PATH_PICK_HINT}");
	eq("三条工具直用 IMAGE_PATH_PARAM（edit / outpaint / video）", countOf(IDX_SRC, "image: IMAGE_PATH_PARAM,"), 3);
	eq("两条在它后面续自己的话（inpaint 主图 / upscale 要放大的那张）", countOf(IDX_SRC, "image: { ...IMAGE_PATH_PARAM, required: true, description: `${IMAGE_PATH_PARAM.description}"), 2);
	const genStart = IDX_SRC.indexOf('name: "comfy_generate"');
	const genSeg = IDX_SRC.slice(genStart, IDX_SRC.indexOf("async execute", genStart));
	eq("comfy_generate 没有 image 参数（合同里那条对它不适用，不是漏做）", genSeg.includes("image:"), false);
	// 多图参考位（image2-8）不吃这条 hint：那是次要参考图，主图的判点已经写清；记下不瞒着。
	eq("image2-8 各自续了自己的话（不冒充带 hint）", countOf(IDX_SRC, "IMAGE_PATH_PARAM, description: \"第"), 7);
}

/* ================= 10) 负控：改坏实现必须判红 ================= */
section("10. 负控：把关键处改坏，上面那几条必须判红（不是永真钉）");
{
	const { api } = buildT5({});
	// ① 认址不是「看见 ?path= 就信」：另一条插件的 raw 不认（第 2 节证过），这里证第二层——
	//    真认出了地址但里面装的是相对路径，也不交出一条打不开的引用（这一层挡的是被改坏/伪造的 src）。
	const forged = api.assetPathRefArmOf("/comfyui/assets/thumb-src/x.png?path=evil.png");
	eq("负控：认址成功但路径不绝对 ⇒ 降级，不出引用", { kind: forged.kind, ref: forged.ref }, { kind: "degraded", ref: null });
	eq("负控：把两条 needle 弄反也不影响「另一条插件的地址不认」这条", api.assetPathRefOriginFromSrcOf("/other-plugin/raw?path=D%3A%5Ca.png", "comfyui/assets/thumb-src/", "comfyui/assets/raw?path="), "");
	// ② 去掉引号形式 ⇒ 含空格路径就废了（证第 1 节那条引号断言不是装饰）
	const unquoted = `@${"D:\\My Pics\\a.png"}`;
	eq("负控：不加引号的这一条会被宿主按空格切两段（引用就散了）", unquoted.split(" "), ["@D:\\My", "Pics\\a.png"]);
	eq("加了引号的那一条正好落在宿主那枚引用形状里（@\"…\" 整枚一个 token，空格在引号里面不算切口）", /^@"[^"\r\n]+"$/.test(String(api.assetPathReferenceOf("D:\\My Pics\\a.png"))), true);
	// ③ 忘记 preventDefault 与「不该认」的区别 ⇒ 用真函数证它确实没拦（第 4 节），这里证反方向：闸门那一发仍归 assetDragGuardPropsOf
	hasNot("t5 这段里没有 preventDefault 调用（拦 dragstart 的是 0.8.6 t6 那枚闸门，不混在一起）", T5_BLOCK, "preventDefault(");
	// ④ 把订阅漏掉 ⇒ 面板不会重渲染：证 publish 只认 Set 里的函数
	const box = { value: null, seq: 0, subs: new Set() };
	api.assetPathRefPublish(box, { kind: "armed" });
	eq("没有订阅者时 publish 也不炸（值还是写了）", box.value.kind, "armed");
	eq("seq 仍递增", box.seq, 1);
}

console.log(`\n${failed === 0 ? "ALL PASS" : "FAILED"} — ${assertions} assertions, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
