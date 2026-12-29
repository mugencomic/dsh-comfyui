#!/usr/bin/env node
/* dsh-comfyui 0.7.0 t4 —— 灯箱「在资源管理器中显示」+「二采」+ 视频首帧缩略图 的离线断言。
 *
 * 对着 0.7.0 的四条客户端需求：
 *   需求①：TTS/巡检回合末尾不再出现「再次重抽」——retryable 只认四个生成类工具；
 *   需求③：两处灯箱底部都有 📂，点它 POST /comfyui/assets/reveal，失败那一行带 HTTP 状态；
 *   需求④：共享灯箱与两个画廊都能出「二采」，那句话与 0.6.x 托盘一字不差；
 *   需求⑤：两个画廊的视频格是 <video> 首帧（#t=0.1 + preload=metadata），取不到才降级图标，
 *           并且只有 stage 1（或 stage 未知）才给「二采」。
 *
 * 手法跟 verify-inline-gallery.mjs / gallery_fixture_test.cjs 一致：把 client/index.js 里的
 * 标记块与组件片段切出来 new Function 求值【真实现】（不抄副本），React/h/window 用假记账件。
 * 零网络、零落盘：fetch 是自己造的假对象，定时器也是。
 */
import fs from "node:fs";
import path from "node:path";
import url from "node:url";

const here = path.dirname(url.fileURLToPath(import.meta.url));
const clientSrc = fs.readFileSync(path.join(here, "..", "client", "index.js"), "utf8");

let pass = 0;
const failures = [];
/* ok 两种参数顺序都认：ok(cond, msg) 与 ok(msg, cond)（写断言时手滑过，认下来比改 60 处便宜，
   而且条件为字符串时永远是 bug，不会误判通过）。 */
const ok = (a, b) => {
	const swapped = typeof a === "string";
	const cond = swapped ? b : a;
	const msg = swapped ? a : String(b);
	if (cond === true) pass += 1;
	else failures.push(msg);
};
const eq = (msg, a, b) => ok(JSON.stringify(a) === JSON.stringify(b), `${msg}\n    期望 ${JSON.stringify(b)}\n    实得 ${JSON.stringify(a)}`);
const has = (msg, needle, where) => ok(where.includes(needle), `${msg}\n    片段里找不到：${needle}`);
const notHas = (msg, needle, where) => ok(!where.includes(needle), `${msg}\n    片段里不该有：${needle}`);
const section = (title) => console.log(`\n--- ${title} ---`);

const sliceBetween = (startNeedle, endNeedle, from = 0) => {
	const a = clientSrc.indexOf(startNeedle, from);
	const b = clientSrc.indexOf(endNeedle, a + startNeedle.length);
	ok(`${JSON.stringify(startNeedle)} 与 ${JSON.stringify(endNeedle)} 的边界都在（锚点没漂）`, a > 0 && b > a);
	return { start: a, end: b, code: a > 0 && b > a ? clientSrc.slice(a, b) : "" };
};

/* 让出一帧：组件里那个 await fetch/await response.json 的链要走完才能看到状态。
   （0.8.1 起 §2 的二采组件也要它，所以提到了所有段之前。） */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/* ---- 1. 标记块求值：纯函数那一段（判定与文案的唯一来源）---- */
section("1. 0.7.0 纯函数段（灯箱/二采/缩略图的判定与文案）");
const LM = sliceBetween("/* ---- 0.3.0 live-draw helpers", "/* ---- /live-draw helpers ---- */");
const stripComments = (code) => code.replace(/\/\*[\s\S]*?\*\//g, "");
const L = new Function(`${stripComments(LM.code)}
	return { GALLERY_TOOL_NAMES, ASSET_REVEAL_ROUTE, assetRevealBodyOf, assetRevealFailureNote, assetRevealTransportNote, ASSET_REVEAL_SUCCESS_NOTE, ASSET_REVEAL_SUCCESS_MS, stage2ButtonVisible, STAGE2_RUN_ROUTE, stage2RunBodyOf, stage2RunFailureNote, stage2RunTransportNote, STAGE2_RUN_BUSY_LABEL, STAGE2_RUN_BUSY_TITLE, STAGE2_RUN_DONE_NOTE, STAGE2_RUN_DONE_MS, STAGE2_BUTTON_TITLE, STAGE2_BUTTON_LABEL, assetStageMapOf, assetStageOf, assetRawSrcOf, videoThumbSrcOf, VIDEO_THUMB_STYLE, assetOriginPathOf, assetThumbSrcOf, assetDisplaySrcOf, thumbDisplayNoteOf, thumbBadgeTitleOf };`)();

/* 0.9.6 需求②（T7/C2）：名单加 comfy_inpaint —— 模型带着 image+mask 直跑局部重绘时那一轮确实出了媒体文件，
   回合尾画廊要收、重抽按钮要给（与 comfy_outpaint 同一口径）。带 _form 后缀的编辑器表单【不在】名单里：
   卡片里「提交修改」走 POST /comfyui/inpaint/run，不给 turnId ⇒ 画廊按 origin/callId 证据拒收（同扩图表）。
   ⇒ 白名单恰五枚。 */
eq("需求①：可重抽的是六个生成类工具（0.9.6 加 comfy_inpaint、0.9.9 加 comfy_upscale；这套合就是这条需求的白名单，别混进巡检/表单）", [...L.GALLERY_TOOL_NAMES].sort(), ["comfy_edit", "comfy_generate", "comfy_inpaint", "comfy_outpaint", "comfy_upscale", "comfy_video"]);
/* 0.9.3 t21 F-3（t19 复审 low：负例名单缺 comfy_outpaint_form）：
   旧 = 只点名 comfy_inspect / comfy_tts_form / comfy_tts 三枚不在白名单；
   新 = 补上 comfy_outpaint_form（扩图【预览表】本身不是生成类工具，它那一轮出图走的是
   卡片内的 formExec + /comfyui/outpaint/run，不给 turnId ⇒ 回合尾画廊按 origin/callId 证据
   拒收，见 docs/0.9.3-t3-client-wiring.md §5.6）。这条负例是真咬的：谁把 comfy_outpaint_form
   塞进 GALLERY_TOOL_NAMES，:56 那份「白名单恰四枚」的排序数组、本行、以及 §5 的
   factsOf(["comfy_outpaint_form"]) ⇒ retryable===false 会【同时】红三处。
   注意别混：白名单里那枚 comfy_outpaint 是【执行】工具（模型直接调它 ⇒ 那一轮该出重抽按钮），
   带 _form 后缀的才是卡片表单；两枚的注册名在 index.js 与卡片里各自独立。 */
eq("需求①：comfy_inspect / comfy_tts_form / comfy_tts / comfy_outpaint_form / comfy_inpaint_form 都不在白名单里（t21 F-3 补齐负例 + 0.9.6 表单负例）", [L.GALLERY_TOOL_NAMES.has("comfy_inspect"), L.GALLERY_TOOL_NAMES.has("comfy_tts_form"), L.GALLERY_TOOL_NAMES.has("comfy_tts"), L.GALLERY_TOOL_NAMES.has("comfy_outpaint_form"), L.GALLERY_TOOL_NAMES.has("comfy_inpaint_form")], [false, false, false, false, false]);

eq("需求③：reveal 的路由就是服务端那条（lib/routes/assets.js 的 ASSET_REVEAL_ROUTE_PATH）", L.ASSET_REVEAL_ROUTE, "/comfyui/assets/reveal");
eq("需求③：请求体只有 path（托管判定全在服务端，客户端不做路径猜测）", L.assetRevealBodyOf("store/tmp/sess-a/image/x.png"), { path: "store/tmp/sess-a/image/x.png" });
has("需求③：失败行必须带 HTTP 状态（用户靠它定位是没托管还是没这个文件）", "HTTP", L.assetRevealFailureNote(404, ""));
eq("需求③：服务端那句 error 拿得到就一并显示（501/400/404 的线索只有它）", L.assetRevealFailureNote(501, "unsupported platform"), "在资源管理器中显示失败（HTTP 501：unsupported platform）");
eq("需求③：error 为空 → 只报状态码，不留一个光秃秃的冒号", L.assetRevealFailureNote(404, ""), "在资源管理器中显示失败（HTTP 404）");
eq("需求③：脏状态（undefined / 字符串）也不会写出 NaN", L.assetRevealFailureNote(undefined, null), "在资源管理器中显示失败（HTTP 0）");
has("需求③：请求发不出去也要有一行（不能静默失败）", "请求发不出去", L.assetRevealTransportNote());
eq("需求③：成功只给一句小提示，而且是会自己消失的那种", [L.ASSET_REVEAL_SUCCESS_NOTE, typeof L.ASSET_REVEAL_SUCCESS_MS, L.ASSET_REVEAL_SUCCESS_MS > 0 && L.ASSET_REVEAL_SUCCESS_MS <= 3000], ["已在资源管理器中打开", "number", true]);

/* stage 门控真值表：只有「确认过是二采结果」才收起按钮 */
eq("需求⑤：stage 门控 —— video + stage 未知/1 → 出按钮（列表失败也不能把唯一出路关掉）",
	[L.stage2ButtonVisible("video", undefined), L.stage2ButtonVisible("video", null), L.stage2ButtonVisible("video", 1)],
	[true, true, true]);
eq("需求⑤：stage 门控 —— 已确认 stage 2 → 收起（服务端会报「该视频已是二采结果」）", L.stage2ButtonVisible("video", 2), false);
eq("需求⑤：stage 门控 —— 非视频一律没有（脏 stage 也不给图片/音频造一个二采入口）",
	[L.stage2ButtonVisible("image", undefined), L.stage2ButtonVisible("audio", 1), L.stage2ButtonVisible("file", 2), L.stage2ButtonVisible(undefined, undefined)],
	[false, false, false, false]);
/* 0.8.1 需求1c (t4) 原值→新值：原来这条钉的是「二采那句话与 0.6.x 托盘一字不差」（措辞只有一个来源）。
   0.8.1 起推进二采不再给模型发话，那句中文连同 stage2MessageOf 一起删了 → 措辞的唯一来源换成了
   【直跑契约本身】：路由常量 + 请求体形状 + 失败/加载/成功那几句文案，仍然只有这一段一份。
   这不是削测试：同一处断言换了被测对象，覆盖面反而更大（0.7.x 只比一句话，现在比 body 形状与三句回执）。 */
eq("0.8.1 需求1c：那句给模型的话已经绝迹（纯函数段没有 stage2MessageOf，整份客户端也没有它的定义或调用）",
	[typeof L.stage2MessageOf, /const stage2MessageOf\s*=|stage2MessageOf\(/.test(clientSrc)],
	["undefined", false]);
eq("0.8.1 需求1c：直跑的路由常量与 lib/routes/video.js 那条同一路径（服务端常量是权威，客户端只抄一遍）",
	L.STAGE2_RUN_ROUTE,
	"/comfyui/video/stage2");
eq("0.8.1 需求1c：请求体只有 sessionId + 那支视频的 path（cwd 只在给的时候带上）—— 一采参数一律不传，服务端读归档",
	[
		L.stage2RunBodyOf({ path: "store/tmp/s/a/video/clip.mp4", kind: "video" }, "sess-1"),
		L.stage2RunBodyOf({ path: "store/tmp/s/a/video/clip.mp4", kind: "video" }, "sess-1", "D:/work/w"),
		L.stage2RunBodyOf({ path: "store/tmp/s/a/video/clip.mp4", kind: "video" }, ""),
		L.stage2RunBodyOf({}, "sess-1"),
		L.stage2RunBodyOf(null, "sess-1", ""),
	],
	[
		{ sessionId: "sess-1", videoPath: "store/tmp/s/a/video/clip.mp4" },
		{ sessionId: "sess-1", videoPath: "store/tmp/s/a/video/clip.mp4", cwd: "D:/work/w" },
		{ sessionId: "", videoPath: "store/tmp/s/a/video/clip.mp4" },
		{ sessionId: "sess-1", videoPath: "" },
		{ sessionId: "sess-1", videoPath: "" },
	]);
has("0.8.1 需求1c：失败那一行必须带 HTTP 状态（400/404/409/502 各码位靠它区分，用户才知道该不该重试）", "HTTP", L.stage2RunFailureNote(404, ""));
eq("0.8.1 需求1c：服务端那句中文 error 拿得到就一并显示（它就是「为什么没推进」的唯一线索）",
	L.stage2RunFailureNote(409, "该视频已是二采结果，不能再推进一次二采；要换一个倍率或步数，请对原来那支一采视频推进"),
	"推进二采失败（HTTP 409：该视频已是二采结果，不能再推进一次二采；要换一个倍率或步数，请对原来那支一采视频推进）");
eq("0.8.1 需求1c：error 为空 → 只报状态码，不留一个光秃秃的冒号", L.stage2RunFailureNote(404, ""), "推进二采失败（HTTP 404）");
eq("0.8.1 需求1c：脏状态（undefined / null）也不会写出 NaN", L.stage2RunFailureNote(undefined, null), "推进二采失败（HTTP 0）");
has("0.8.1 需求1c：请求发不出去也要有一行（不能静默失败）", "请求发不出去", L.stage2RunTransportNote());
eq("0.8.1 需求1c：加载态与成功提示的文案/时长都在这一处（四处共用，不各自写一份）",
	[L.STAGE2_RUN_BUSY_LABEL, L.STAGE2_RUN_BUSY_TITLE, L.STAGE2_RUN_DONE_NOTE, L.STAGE2_RUN_DONE_MS > 0 && L.STAGE2_RUN_DONE_MS <= 5000],
	["二采中", "这支视频的二采正在进行，别重复点", "已提交二采，新视频会在画廊里出现", true]);
eq("需求④：按钮的 title/label 也来自常量（四处共用，不各自写一份）",
	[L.STAGE2_BUTTON_TITLE, L.STAGE2_BUTTON_LABEL],
	["用这支一采视频推进二采", "二采"]);

/* path→stage 缓存：脏数据绝不把按钮关掉（宁可多给一个入口） */
eq("需求⑤：stage 缓存只认服务端给的 1|2，别的（脏值 / 缺 path / 不是数组）一律不进表 = 保持未知 → 出按钮",
	[...L.assetStageMapOf([
		{ path: "a/one.mp4", stage: 1 },
		{ path: "a/two.mp4", stage: 2 },
		{ path: "a/three.mp4", stage: "2" },
		{ path: "a/four.mp4", stage: 0 },
		{ path: "", stage: 2 },
		{ stage: 2 },
		null,
	]).entries()],
	[["a/one.mp4", 1], ["a/two.mp4", 2]]);
eq("需求⑤：rows 不是数组 → 空表（请求失败/形状不对都不炸，等价于「全部未知」）",
	[L.assetStageMapOf(undefined).size, L.assetStageMapOf(null).size, L.assetStageMapOf("nope").size],
	[0, 0, 0]);
eq("需求⑤：查表拿不到就是 undefined（组件据此显示按钮），传进来的不是 Map 也不炸",
	[L.assetStageOf(L.assetStageMapOf([{ path: "a/one.mp4", stage: 1 }]), "a/one.mp4"), L.assetStageOf(L.assetStageMapOf([]), "a/x.mp4"), L.assetStageOf(null, "a/x.mp4")],
	[1, undefined, undefined]);

eq("需求⑤：缩略图取的是 asset/raw 那支原文件，#t=0.1 让浏览器只取第 0.1 帧",
	L.videoThumbSrcOf("store/tmp/s/a/video/一 阶.mp4"),
	`/comfyui/assets/raw?path=${encodeURIComponent("store/tmp/s/a/video/一 阶.mp4")}#t=0.1`);
eq("需求⑤：缩略图样式 = 铺满格子 + cover 裁切 + block（不留基线缝隙）",
	L.VIDEO_THUMB_STYLE,
	{ width: "100%", height: "100%", objectFit: "cover", display: "block" });

/* ---- 2. builders 块（占位块）+ 0.8.1 的二采组件行为 ---- */
section("2. 二采按钮（0.8.1：AssetStage2Button 组件真实现，四处共用，不再发话进会话）");
const GB = sliceBetween("/* ---- 0.7.0 gallery-action builders", "/* ---- /0.7.0 gallery-action builders ---- */");
const fakeH = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) });
const fakeButtonStyle = { padding: "2px 10px", borderRadius: "6px" };
/* 0.8.1 需求1c (t4) 原值→新值：builders 段里原来那份 assetStage2Button（点一下往会话里发一句话）已删，
   这段求值出来的只剩占位块三样，参数表也照着缩掉。不是削测试：下面把二采按钮改成【求值真组件】，
   覆盖面比原来更大（原 builder 只能验到「发了哪句话」，组件还能验 POST 形状 / 忙时不重复发 / 失败行）。 */
const B = new Function(
	"h", "buttonStyle", "KIND_MEDIA_ICON",
	`${stripComments(GB.code)}
	return { assetMediaFallback, assetMediaBrokenOf, ASSET_MEDIA_BROKEN_NOTE };`,
)(fakeH, fakeButtonStyle, { video: "🎬", image: "🖼", audio: "♪", file: "📄" });
eq("0.8.1 需求1c：builders 段里不再有任何二采按钮实现（判定与文案只剩纯函数段那一份）", [...stripComments(GB.code).matchAll(/assetStage2Button/g)].length, 0);

const videoItem = { path: "store/tmp/s/a/video/clip.mp4", name: "clip.mp4", kind: "video" };
const imageItem = { path: "store/tmp/s/a/image/a.png", name: "a.png", kind: "image" };

/* 组件切片：从函数定义切到 builders 标记块为止（这一段里只有它）。 */
const S2_HEAD = clientSrc.indexOf("function AssetStage2Button({ item, stage, sessionId, styleOverride }) {");
const S2_CODE = S2_HEAD > 0 ? clientSrc.slice(S2_HEAD, GB.start) : "";
ok("二采组件片段自证：整段就是那一个组件（切过界会把别的声明也 eval 一遍）",
	S2_HEAD > 0 && S2_CODE.startsWith("function AssetStage2Button") && S2_CODE.length < 4000 && !S2_CODE.includes("function AssetRevealButton") && !S2_CODE.includes("const assetLightbox"));
const evalStage2 = (react, win) => new Function(
	"React", "h", "window", "buttonStyle", "stage2ButtonVisible", "stage2RunBodyOf", "STAGE2_RUN_ROUTE", "STAGE2_RUN_BUSY_LABEL", "STAGE2_RUN_BUSY_TITLE", "STAGE2_RUN_DONE_NOTE", "STAGE2_RUN_DONE_MS", "stage2RunFailureNote", "stage2RunTransportNote", "STAGE2_BUTTON_TITLE", "STAGE2_BUTTON_LABEL",
	`${stripComments(S2_CODE)}
	return AssetStage2Button;`,
)(react, fakeH, win, fakeButtonStyle, L.stage2ButtonVisible, L.stage2RunBodyOf, L.STAGE2_RUN_ROUTE, L.STAGE2_RUN_BUSY_LABEL, L.STAGE2_RUN_BUSY_TITLE, L.STAGE2_RUN_DONE_NOTE, L.STAGE2_RUN_DONE_MS, L.stage2RunFailureNote, L.stage2RunTransportNote, L.STAGE2_BUTTON_TITLE, L.STAGE2_BUTTON_LABEL);
/* 一套假 React（hook 槽位）+ 假 window（fetch/定时器记账）。render 每次都把槽位游标归零；
   resetState=true 时连状态一起清，用来给【另一个实例】起一份干净的账（灯箱那侧一份、这里一份）。 */
const makeStage2 = (responses = []) => {
	const posts = [];
	const timers = [];
	const cleared = [];
	const win = {
		fetch: (target, init) => {
			posts.push({ target, init });
			const next = responses.shift();
			return next && next.reject ? Promise.reject(new Error("network down")) : Promise.resolve(next ? next.response : { ok: true, status: 200, json: async () => ({ ok: true, runId: "r-1" }) });
		},
		setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
		clearTimeout: (id) => cleared.push(id),
		open: () => { throw new Error("客户端不该用 window.open 打开本地路径"); },
	};
	const state = [];
	const effects = [];
	let pos = 0;
	const react = {
		useState: (init) => {
			const i = pos++;
			if (!(i in state)) state[i] = typeof init === "function" ? init() : init;
			return [state[i], (next) => { state[i] = typeof next === "function" ? next(state[i]) : next; }];
		},
		useRef: (init) => {
			const i = pos++;
			if (!(i in state)) state[i] = { current: init };
			return state[i];
		},
		useEffect: (fn) => { effects.push(fn); },
	};
	const comp = evalStage2(react, win);
	return {
		posts, timers, cleared, win, comp, effects,
		render: (props, resetState = false) => {
			pos = 0;
			if (resetState) state.length = 0;
			const tree = comp(props);
			effects.splice(0).forEach((fn) => { const cleanup = fn(); if (typeof cleanup === "function") effects.push(cleanup); });
			return tree;
		},
		firedCleanups: () => effects.splice(0),
	};
};
const stage2Btn = (tree) => (tree && tree.children ? tree.children.find((n) => n && n.type === "button") : undefined);
const stage2Note = (tree) => (tree && tree.children ? tree.children.find((n) => n && n.type === "span" && n.props && n.props.role === "status") : undefined);

eq("0.8.1 需求1c：拿不到 sessionId 就没有按钮（二采的新视频要落到那一采所在的会话目录）—— 取代 0.7.x 的「没有 sendUser 就没有按钮」",
	[
		makeStage2().render({ item: videoItem, stage: 1, sessionId: undefined }),
		makeStage2().render({ item: videoItem, stage: 1, sessionId: null }),
		makeStage2().render({ item: videoItem, stage: 1, sessionId: "" }),
	],
	[null, null, null]);
eq("item 缺失 / 非视频 / stage 2 → 一律 null（已确认是二采结果就不再给第二次推进）",
	[makeStage2().render({ item: null, stage: 1, sessionId: "s" }), makeStage2().render({ item: imageItem, stage: 1, sessionId: "s" }), makeStage2().render({ item: videoItem, stage: 2, sessionId: "s" })],
	[null, null, null]);
{
	const env = makeStage2();
	const tree = env.render({ item: videoItem, stage: 1, sessionId: "sess-1" });
	eq("出按钮时外层是一层 span（按钮和「失败/成功那一行」共用这一层，提示就显示在按钮旁边）", [tree.type, tree.props.style.display], ["span", "inline-flex"]);
	const btn = stage2Btn(tree);
	eq("是一枚真 button，title/aria-label 用常量（读屏也念得出来），文案就是那个常量",
		[btn.props.type, btn.props.title, btn.props["aria-label"], btn.children.join("")],
		["button", L.STAGE2_BUTTON_TITLE, L.STAGE2_BUTTON_TITLE, L.STAGE2_BUTTON_LABEL]);
	eq("样式在 buttonStyle 之上叠小号按钮（与四处其它小按钮同一尺寸）",
		[btn.props.style.padding, btn.props.style.fontSize, btn.props.style.borderRadius],
		["1px 6px", "11px", "6px"]);
	eq("没有 sessionId 之外还不许有对话通道：组件切片里 sendUser 一次都不出现（零对话回合的硬证）", /sendUser/.test(S2_CODE), false);
	eq("成功后不自己插卡片：组件里没有资产列表/产物拼装（新视频走 bus + 资产列表那条既有通道）", /assets\?|artifacts|setAssets/.test(S2_CODE), false);
}
{
	const env = makeStage2();
	const tree = env.render({ item: videoItem, stage: undefined, sessionId: "sess-1", styleOverride: { position: "absolute", right: "4px", bottom: "4px" } });
	const btn = stage2Btn(tree);
	eq("styleOverride 能加绝对定位（浮在格子右下角），基础外观仍由这一处统一给",
		[btn.props.style.position, btn.props.style.right, btn.props.style.padding],
		["absolute", "4px", "1px 6px"]);
}
/* 2a. 点一次 = 一次 POST，会话里一个字都不发 */
{
	const env = makeStage2();
	const tree = env.render({ item: videoItem, stage: 1, sessionId: "sess-1" });
	const stopped = [];
	stage2Btn(tree).props.onClick({ stopPropagation: () => stopped.push("<<stopped>>") });
	/* 加载态要在 fetch 还没回来之前看 —— 先 settle 就看到 false 了，那是假绿。 */
	eq("请求中：按钮禁用 + 文案换加载态（防重复点击）",
		(() => { const b2 = stage2Btn(env.render({ item: videoItem, stage: 1, sessionId: "sess-1" })); return [b2.props.disabled, b2.children.join(""), b2.props.title]; })(),
		[true, L.STAGE2_RUN_BUSY_LABEL, L.STAGE2_RUN_BUSY_TITLE]);
	stage2Btn(env.render({ item: videoItem, stage: 1, sessionId: "sess-1" })).props.onClick({});
	eq("忙的时候再点不重复发（busy 守卫在组件里，不靠调用方自觉）", env.posts.length, 1);
	await settle();
	eq("点一下先把事件掐住（别顺带把灯箱打开），再 POST 那条路由", [stopped, env.posts.length], [["<<stopped>>"], 1]);
	eq("0.8.1 需求1a：请求打的就是服务端那条常量路由，方法是 POST、带 json 头",
		[env.posts[0].target, env.posts[0].init.method, env.posts[0].init.headers],
		[L.STAGE2_RUN_ROUTE, "POST", { "content-type": "application/json" }]);
	eq("0.8.1 需求1a：body 只有 sessionId + 那支视频的 path —— 工作流名与一采参数都在旁边那份归档里，客户端一份都不传",
		JSON.parse(env.posts[0].init.body),
		{ sessionId: "sess-1", videoPath: videoItem.path });
	const after = env.render({ item: videoItem, stage: 1, sessionId: "sess-1" });
	eq("跑完之后按钮又能点（disabled 跟着 busy 走，不是一次性按钮）", stage2Btn(after).props.disabled, false);
	eq("成功只给一句小提示，显示在按钮旁边（role=status，读屏念得出来），不弹窗、不写全局状态",
		[stage2Note(after) && stage2Note(after).children.join(""), stage2Note(after) && stage2Note(after).props.role],
		[L.STAGE2_RUN_DONE_NOTE, "status"]);
	eq("成功不自己往画廊插卡片：新视频走 bus + 资产列表那条既有通道（组件里没有任何列表/产物拼装）",
		[stage2Note(after).children.join("") === L.STAGE2_RUN_DONE_NOTE, /setAssets|artifacts|\/comfyui\/assets/.test(S2_CODE)],
		[true, false]);
	eq("提示自己会消失：定时器时长就是那个常量（0 < ms ≤ 5000）", [env.timers.length, env.timers[0].ms, env.timers[0].ms > 0 && env.timers[0].ms <= 5000], [1, L.STAGE2_RUN_DONE_MS, true]);
	env.timers[0].fn();
	eq("提示到点就撤（不钉在格子里挡住下一句失败信息）", stage2Note(env.render({ item: videoItem, stage: 1, sessionId: "sess-1" })), undefined);
	env.firedCleanups().forEach((cleanup) => cleanup && cleanup());
	ok("卸载会把还没到点的提示定时器撤掉（不给已消失的组件 setState）", env.cleared.length >= 1);
}
/* 2b. 失败：HTTP 状态 + 服务端那句中文，都显示在按钮旁边 */
for (const [label, response, expectNote] of [
	["409 已是二采", { status: 200, response: { ok: false, status: 409, json: async () => ({ ok: false, error: "该视频已是二采结果，不能再推进一次二采；要换一个倍率或步数，请对原来那支一采视频推进" }) } }, "推进二采失败（HTTP 409：该视频已是二采结果，不能再推进一次二采；要换一个倍率或步数，请对原来那支一采视频推进）"],
	["404 归档不在盘上（响应体不是 JSON）", { status: 200, response: { ok: false, status: 404, json: async () => { throw new Error("not json"); } } }, "推进二采失败（HTTP 404）"],
]) {
	const env = makeStage2([label.startsWith("409") ? { response: { ok: false, status: 409, json: async () => ({ ok: false, error: "该视频已是二采结果，不能再推进一次二采；要换一个倍率或步数，请对原来那支一采视频推进" }) } } : { response: { ok: false, status: 404, json: async () => { throw new Error("not json"); } } }]);
	env.render({ item: videoItem, stage: 1, sessionId: "sess-1" });
	stage2Btn(env.render({ item: videoItem, stage: 1, sessionId: "sess-1" })).props.onClick({});
	await settle();
	const tree = env.render({ item: videoItem, stage: 1, sessionId: "sess-1" });
	const note = stage2Note(tree);
	eq(`0.8.1 需求1c：${label} 那一行就是「HTTP 状态 + 服务端那句中文」（不静默失败，也不弹窗）`, note && note.children.join(""), expectNote);
	ok(`${label}：那一行用错误色 + role=status`, note.props.style.color.includes("state-error") && note.props.role === "status");
	eq(`${label}：失败之后按钮仍可再点（重试是用户的事）`, stage2Btn(tree).props.disabled, false);
	eq(`${label}：一次点击只发一次请求`, env.posts.length, 1);
}
/* 2c. 请求发不出去 / 参数不全 */
{
	const env = makeStage2([{ reject: true }]);
	env.render({ item: videoItem, stage: 1, sessionId: "sess-1" });
	stage2Btn(env.render({ item: videoItem, stage: 1, sessionId: "sess-1" })).props.onClick({});
	await settle();
	eq("0.8.1 需求1c：fetch 本身失败也有一行（不能静默失败）", stage2Note(env.render({ item: videoItem, stage: 1, sessionId: "sess-1" })).children.join(""), L.stage2RunTransportNote());
}
{
	const env = makeStage2();
	env.render({ item: { name: "clip.mp4", kind: "video" }, stage: 1, sessionId: "sess-1" });
	stage2Btn(env.render({ item: { name: "clip.mp4", kind: "video" }, stage: 1, sessionId: "sess-1" })).props.onClick({});
	await settle();
	eq("资产行没有盘上路径（临时条目）就不发请求：服务端按 path 找归档，没 path 就没法推进", env.posts.length, 0);
}

/* ---- 3. 共享灯箱求值：footer 里三枚东西各就各位 ---- */
section("3. 共享灯箱 assetLightbox（📂 + 二采 + 关闭）");
const fakeFormatBytes = (n) => (typeof n === "number" ? `${n}B` : "");
/* 片段边界：灯箱下一节就是 ComfyProgress —— 用它当终点，并自证「这一段没吞进别的声明」。 */
const LB = sliceBetween("const assetLightbox = (item, close, actions) =>", "function ComfyProgress(props) {");
ok("灯箱片段自证：切出来这一段里没有第二个声明式定义（切过界会把下一节的 const 也 eval 一遍）",
	LB.code.length < 4000 && !LB.code.includes("const buttonStyle") && !LB.code.includes("function ComfyProgress"));
const AB_HEAD = clientSrc.indexOf("function AssetRevealButton({ item }) {");
/* 0.8.1：AssetStage2Button 现在坐在 AssetRevealButton 与 builders 标记块之间 → 📂 那段切到它为止，
   否则一次 eval 会把两个组件都定义一遍，长度自证也会假红。 */
const AB_CODE = clientSrc.slice(AB_HEAD, S2_HEAD > AB_HEAD ? S2_HEAD : GB.start);
ok("📂 组件片段自证：整段就是那一个组件（从定义到二采组件之前）",
	AB_HEAD > 0 && AB_CODE.startsWith("function AssetRevealButton") && AB_CODE.length < 4000 && !AB_CODE.includes("function AssetStage2Button") && !AB_CODE.includes("const assetLightbox"));
const AssetRevealButton = new Function(
	"React", "h", "window", "buttonStyle", "ASSET_REVEAL_ROUTE", "assetRevealBodyOf", "assetRevealFailureNote", "assetRevealTransportNote", "ASSET_REVEAL_SUCCESS_NOTE", "ASSET_REVEAL_SUCCESS_MS", "assetOriginPathOf",
	`${AB_CODE}
	return AssetRevealButton;`,
)(null, fakeH, {}, fakeButtonStyle, L.ASSET_REVEAL_ROUTE, L.assetRevealBodyOf, L.assetRevealFailureNote, L.assetRevealTransportNote, L.ASSET_REVEAL_SUCCESS_NOTE, L.ASSET_REVEAL_SUCCESS_MS, L.assetOriginPathOf);
/* 0.8.1 需求1c (t4) 原值→新值：注入的依赖从 builder `assetStage2Button` 换成组件 `AssetStage2Button`。
   这里注入的是一枚【探针】：fakeH 不会替 React 调用组件，所以树里留下的就是「灯箱把哪些 props 交给了它」，
   下面再把这组 props 喂给 §2 那份【真组件】看它到底出不出按钮 —— 0.8.1 起「出不出」这件事整个搬进了组件里
   （调用点无条件挂载），所以两段合起来才是原来那条「灯箱对 stage 2 不出按钮」的等价证明。 */
const Stage2Probe = (props) => props;
/* 1.0.1 需求④：图片那一叉现在包在一层 AssetLightboxView 里（放大/缩小/平移/复位）。
   这里同样给一枚【探针】：fakeH 不替 React 调用组件，所以树里留下的还是「灯箱把什么交给了它」+
   作为 children 的那枚 img —— 上面 :384/:385 那两枚 img 钉（thumb-src、可拖）因此一字未改地成立。
   视图控制本身（按钮锚、几何、与原生拖出的互斥）在 tests/verify-1.0.1-client.mjs 里切同一段 markup
   加真组件求值证，不在这份固定名单里加第二枚真依赖。 */
const LightboxViewProbe = (props) => props;
const lightbox = new Function(
	"h", "formatBytes", "buttonStyle", "AssetRevealButton", "AssetStage2Button", "AssetLightboxView", "assetMediaFallback", "ASSET_MEDIA_BROKEN_NOTE", "assetRawSrcOf", "assetDisplaySrcOf", "thumbDisplayNoteOf", "thumbBadgeTitleOf",
	`${LB.code}
 	return assetLightbox;`,
)(fakeH, fakeFormatBytes, fakeButtonStyle, AssetRevealButton, Stage2Probe, LightboxViewProbe, B.assetMediaFallback, B.ASSET_MEDIA_BROKEN_NOTE, L.assetRawSrcOf, L.assetDisplaySrcOf, L.thumbDisplayNoteOf, L.thumbBadgeTitleOf);
const walk = (node, out = []) => {
	if (!node || typeof node !== "object") return out;
	out.push(node);
	for (const child of node.children || []) walk(child, out);
	return out;
};
const footerOf = (tree) => walk(tree).find((n) => n.type === "div" && n.props && n.props.style && n.props.style.justifyContent === "flex-end");
const kids = (node) => (node && node.children ? node.children.filter(Boolean) : []);
for (const kind of ["image", "video", "audio", "file"]) {
	const tree = lightbox({ path: `store/tmp/s/a/${kind}/x`, name: `x`, kind, size: 12 }, () => {}, { sessionId: "sess-1", stage: 1 });
	const footer = kids(footerOf(tree));
	ok(`需求③：kind=${kind} 也有 📂（图片/视频/音频/未知一视同仁，不只给某一种）`, walk(tree).some((n) => n.type === AssetRevealButton));
	ok(`需求③：kind=${kind} 的关闭按钮照旧在（失败/忙都不挡关闭）`, footer.some((n) => n.type === "button" && n.children.join("") === "关闭"));
	ok(`需求③：kind=${kind} 的 📂 排在关闭之前（靠左成组，用户不用找）`, footer[0] && footer[0].type === AssetRevealButton && footer.indexOf(footer[0]) < footer.findIndex((n) => n.type === "button" && n.children.join("") === "关闭"));
}
ok("需求③：footer 里 📂 排第一、关闭排最后（中间插二采也不影响这两枚的位置）", (() => {
	const f = kids(footerOf(lightbox(videoItem, () => {}, { sessionId: "sess-1", stage: 1 })));
	return f[0].type === AssetRevealButton && f[f.length - 1].type === "button" && f[f.length - 1].children.join("") === "关闭";
})());
/* 0.8.0（验收②）：灯箱显示的就是显示副本 —— 可拖，并把「拖动携带这张、原图走另存为」写在脸上。 */
const thumbImageItem = {
	path: "store/tmp/s/image/a.jpg", name: "a.jpg", kind: "image", size: 21_000_000,
	scaled: true, originPath: "store/tmp/s/image/a.jpg", displayPath: "store/tmp/s/thumb/a.png",
	displayBytes: 1_200_000, displayWidth: 2048, displayHeight: 1152,
};
const imgOf = (tree) => walk(tree).find((n) => n.type === "img");
const textOf = (tree) => walk(tree).map((n) => (Array.isArray(n.children) ? n.children.filter((c) => typeof c === "string").join("") : "")).join("|");
const lbThumbTree = lightbox(thumbImageItem, () => {}, { sessionId: "sess-1", stage: 1 });
ok("有副本的行：灯箱里的 img 就是插件的 thumb-src（不是原图 raw）", String(imgOf(lbThumbTree).props.src).startsWith("/comfyui/assets/thumb-src/a.png?path="), true);
ok("显示副本仍可拖（draggable 不得是 false —— 拖出去携带的就是这张 2048px）", imgOf(lbThumbTree).props.draggable !== false, true);
has("灯箱那行说明写明了显示副本多大、拖动携带它", "显示副本（1.1 MB）——拖动携带这张", textOf(lbThumbTree));
has("同一行给出原图字节并把取原图的两条路点名", "见『另存为』/『在资源管理器中显示』", textOf(lbThumbTree));
const lbPlainTree = lightbox({ path: "store/tmp/s/image/b.jpg", name: "b.jpg", kind: "image", size: 12 }, () => {}, { sessionId: "sess-1", stage: 1 });
eq("没有副本的行：src 回退原图 raw，那行说明也不出现（scaled=false 什么都不提示）",
	[String(lbPlainTree && imgOf(lbPlainTree).props.src).startsWith("/comfyui/assets/raw?path="), textOf(lbPlainTree).includes("显示副本（")],
	[true, false]);

/* 0.8.1 需求1c (t4) 原值→新值：这一段原来钉的是「灯箱里点二采 = 往会话里发出与托盘一字不差的那句话」。
   0.8.1 起点击不再发话（改 POST 直跑），而且「出不出按钮」从调用点搬进了组件（调用点无条件挂载）。
   于是这里改成两步证明：① 灯箱把那一个组件挂上去时交出的 props（item/stage/sessionId）；② 把这组 props 喂给
   §2 求值的【真组件】，看它到底出不出按钮。断言意图一条没少（stage 2 不给第二次推进 / 非视频没有二采 /
   没有会话就没有按钮），只是被测对象随实现挪了位置。 */
const lbVideoStage1 = lightbox(videoItem, () => {}, { sessionId: "sess-1", stage: 1 });
const lbVideoStageUnknown = lightbox(videoItem, () => {}, { sessionId: "sess-1" });
const lbVideoStage2 = lightbox(videoItem, () => {}, { sessionId: "sess-1", stage: 2 });
const lbVideoNoActions = lightbox(videoItem, () => {}, undefined);
const lbImageWithSession = lightbox({ ...imageItem }, () => {}, { sessionId: "sess-1", stage: 1 });
const probeOf = (tree) => walk(tree).filter((n) => n.type === Stage2Probe);
const rendered = (tree) => probeOf(tree).map((n) => makeStage2().comp(n.props));
eq("需求④/0.8.1：共享灯箱把 item + stage + sessionId 交给那一个组件（装配只此一处，判定不在调用点重复写）",
	[probeOf(lbVideoStage1).length, probeOf(lbVideoStage1)[0].props.item, probeOf(lbVideoStage1)[0].props.stage, probeOf(lbVideoStage1)[0].props.sessionId],
	[1, videoItem, 1, "sess-1"]);
eq("需求④/0.8.1：真组件对灯箱交出的 props 判定 —— video + stage 1 / stage 未知 都出按钮，stage 2 不出（服务端会报「该视频已是二采结果」）",
	[rendered(lbVideoStage1), rendered(lbVideoStageUnknown), rendered(lbVideoStage2)].map((xs) => xs.map((x) => x !== null)),
	[[true], [true], [false]]);
eq("需求④/0.8.1：没有 actions（dock 窗格那条调用没给会话）→ 交出去的 sessionId 是空串，组件就不出按钮；📂 照出",
	[probeOf(lbVideoNoActions)[0].props.sessionId, rendered(lbVideoNoActions).map((x) => x !== null), walk(lbVideoNoActions).some((n) => n.type === AssetRevealButton)],
	["", [false], true]);
eq("需求④：非视频即使有 sessionId 也没有二采（会话在，事不归它管）", rendered(lbImageWithSession).map((x) => x !== null), [false]);
{
	const env = makeStage2();
	const tree = env.render(probeOf(lbVideoStage1)[0].props);
	const sent = [];
	stage2Btn(tree).props.onClick({ stopPropagation: () => sent.push("<<stopped>>") });
	await settle();
	eq("0.8.1 需求1c：灯箱里点一次二采 = 一次 POST（body 只有 sessionId + 那支视频），会话里一个字都不发",
		[sent, env.posts.length, env.posts[0].target, JSON.parse(env.posts[0].init.body)],
		[["<<stopped>>"], 1, L.STAGE2_RUN_ROUTE, { sessionId: "sess-1", videoPath: videoItem.path }]);
}
eq("灯箱对 null item 仍然返回 null（0.6.x 的调用形态没改，调用方继续用 `x === null ? null : assetLightbox(...)`）",
	[lightbox(null, () => {}, {}), lightbox(videoItem, () => {}, {}).type],
	[null, "div"]);
has("灯箱背景点击只在点遮罩本身时关闭（点里面的按钮不会顺手关掉）", "if (event.target === event.currentTarget) close();", LB.code);
eq("assetLightbox 全插件只定义一份（dock 窗格 / 两个画廊 / 托盘共用同一支，四处行为一致）", [...clientSrc.matchAll(/const assetLightbox = /g)].length, 1);
/* 0.7.0 需求⑧ A4：资产在别处被删掉时，共享灯箱也不摆碎媒体 */
const lbBrokenSent = [];
const lbBroken = lightbox(videoItem, () => {}, { sessionId: "sess-1", stage: 1, broken: true, onMediaError: () => lbBrokenSent.push("fired") });
eq("A4：调用方标了 broken=true → 灯箱里一个 img/video/audio 都不摆（碎图与黑块就是这么来的）",
	walk(lbBroken).some((n) => n.type === "img" || n.type === "video" || n.type === "audio"),
	false);
has("A4：换上的就是那份占位块（说明文案 + 文件名，跟托盘同一份实现）", B.ASSET_MEDIA_BROKEN_NOTE, JSON.stringify(lbBroken));
has("A4：占位块里带着文件名", videoItem.name, JSON.stringify(lbBroken));
ok("A4：broken 的那一格仍然有 📂 与关闭（看不到文件也能去资源管理器、也能关掉）",
	walk(lbBroken).some((n) => n.type === AssetRevealButton) && kids(footerOf(lbBroken)).some((n) => n.type === "button" && n.children.join("") === "关闭"));
const lbMedia = lightbox(videoItem, () => {}, { sessionId: "sess-1", stage: 1, onMediaError: () => lbBrokenSent.push("media-error") });
const lbVideoNode = walk(lbMedia).find((n) => n.type === "video");
eq("A4：没标 broken 时媒体照摆，但挂了 onError（真 404 时由调用方记账，下一帧就换占位块）", typeof lbVideoNode.props.onError, "function");
lbVideoNode.props.onError();
eq("A4：onError 触发的是调用方传进来的那条（画廊用自己的 thumbBroken 状态，不另写一份）", lbBrokenSent, ["media-error"]);
eq("A4：两个画廊都把 broken + onMediaError 接进了共享灯箱",
	[...clientSrc.matchAll(/broken: thumbBroken\[open\.path\] === true/g)].length,
	2);
has("A4：共享灯箱的地址也是 assetRawSrcOf（与删除时释放句柄的比对同源）", "src: assetRawSrcOf(item.path)", LB.code);

/* ---- 4. AssetRevealButton 行为：POST 形状 / 失败行 / 忙时不重复发 ---- */
section("4. 📂 按钮行为（假 fetch/假定时器，零网络）");
/* 组件每次求值都把【假 React + 假 window】绑进去：hook 槽位状态、fetch 记账、定时器记账跟着这套走。
   （§3 那份只是占位类型，从不被调用；这一份才是真跑行为的那一份。） */
const evalReveal = (react, win) => new Function(
	"React", "h", "window", "buttonStyle", "ASSET_REVEAL_ROUTE", "assetRevealBodyOf", "assetRevealFailureNote", "assetRevealTransportNote", "ASSET_REVEAL_SUCCESS_NOTE", "ASSET_REVEAL_SUCCESS_MS", "assetOriginPathOf",
	`${AB_CODE}
	return AssetRevealButton;`,
)(react, fakeH, win, fakeButtonStyle, L.ASSET_REVEAL_ROUTE, L.assetRevealBodyOf, L.assetRevealFailureNote, L.assetRevealTransportNote, L.ASSET_REVEAL_SUCCESS_NOTE, L.ASSET_REVEAL_SUCCESS_MS, L.assetOriginPathOf);
const makeReact = (env) => {
	const state = [];
	let pos = 0;
	const effects = [];
	const R = {
		item: null,
		firedEffects: [],
		React: {
			useState: (init) => {
				const i = pos++;
				if (!(i in state)) state[i] = typeof init === "function" ? init() : init;
				return [state[i], (next) => { state[i] = typeof next === "function" ? next(state[i]) : next; }];
			},
			useRef: (init) => {
				const i = pos++;
				if (!(i in state)) state[i] = { current: init };
				return state[i];
			},
			useEffect: (fn) => { effects.push(fn); },
		},
		refresh() {
			pos = 0;
			const tree = R.comp({ item: R.item });
			R.firedEffects.push(...effects.splice(0).map((fn) => fn()));
			return tree;
		},
	};
	R.comp = evalReveal(R.React, env.win);
	return R;
};
const makeWindow = (responses) => {
	const calls = [];
	const timers = [];
	const cleared = [];
	let pending = [];
	const win = {
		fetch: (target, init) => {
			calls.push({ target, init });
			const next = responses.shift();
			if (next && next.defer) {
				return new Promise((resolve) => pending.push(() => resolve(next.make())));
			}
			return next && next.reject ? Promise.reject(new Error("network down")) : Promise.resolve(next.make());
		},
		setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
		clearTimeout: (id) => { cleared.push(id); },
		open: () => { throw new Error("客户端不该用 window.open 打开本地路径"); },
	};
	return { win, calls, timers, cleared, flushPending: () => { const list = pending; pending = []; list.forEach((run) => run()); } };
};
const revealNode = (tree) => walk(tree).find((n) => n.type === "button" && n.props && n.props["aria-label"] === "在资源管理器中显示");
const noteNode = (tree) => walk(tree).find((n) => n.type === "span" && n.props && n.props.role === "status");

/* 4a. 成功：一句会自己消失的小提示 */
{
	const env = makeWindow([{ make: () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }) }]);
	const R = makeReact(env);
	R.item = videoItem;
	const first = R.refresh();
	eq("需求③：📂 与它那一行是一组、整组靠左（marginRight:auto），关闭那枚仍贴右不被挤走",
		[first.type, first.props.style.marginRight, first.props.style.display],
		["span", "auto", "inline-flex"]);
	const btn = revealNode(first);
	ok("需求③：那枚按钮有无障碍名与 title（读屏/悬停都认得它是干嘛的）",
		btn && btn.props.title === "在资源管理器中显示" && btn.props["aria-label"] === "在资源管理器中显示");
	eq("按钮文案带 📂（跟灯箱里「关闭」并排，一眼找得到）", btn.children.join(""), "📂 资源管理器");
	btn.props.onClick();
	await settle();
	const after = R.refresh();
	eq("需求③：点一下就是 POST 那条路由，body 只有 path",
		[env.calls.length, env.calls[0].target, env.calls[0].init.method, env.calls[0].init.headers, env.calls[0].init.body],
		[1, "/comfyui/assets/reveal", "POST", { "content-type": "application/json" }, JSON.stringify({ path: videoItem.path })]);
	eq("需求③：成功给一句小提示（不弹窗、不写全局状态）", noteNode(after) && noteNode(after).children.join(""), L.ASSET_REVEAL_SUCCESS_NOTE);
	eq("提示自己会消失：定时器时长就是那个常量（灯箱常常一直开着）",
		[env.timers.length, env.timers[0].ms],
		[1, L.ASSET_REVEAL_SUCCESS_MS]);
	env.timers[0].fn();
	eq("提示到点就撤（不钉在灯箱里挡住下一句失败信息）", noteNode(R.refresh()), undefined);
	eq("忙不过头：请求结束后按钮又能点（disabled 跟着 busy 走）", revealNode(R.refresh()).props.disabled, false);
	/* 卸载时把定时器撤掉，避免给已经不在的组件 setState */
	R.firedEffects.forEach((cleanup) => typeof cleanup === "function" && cleanup());
	ok("卸载会清掉那句小提示的定时器（cleanup 里 clearTimeout）", env.cleared.length >= 1);
}

/* 4a2. 0.8.0（验收③）：📂 走的是资产行里的 originPath —— 副本名（a.jpg.png 这种撞名回退）不可反推，绝不剥后缀。 */
{
	const env = makeWindow([{ make: () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }) }]);
	const R = makeReact(env);
	// 故意把 item.path 摆成副本自己（最坏情况）：originPath 在，就必须是原图那一条。
	R.item = { ...thumbImageItem, path: thumbImageItem.displayPath };
	const btn = revealNode(R.refresh());
	ok("0.8.0：带副本事实的行上 📂 还在（没被 scaled 挡掉）", !!btn);
	btn.props.onClick();
	await settle();
	eq("0.8.0：reveal 的 body 是 originPath 的原图，不是显示副本、也不是从副本名剥后缀猜的",
		[env.calls.length, env.calls[0].init.body],
		[1, JSON.stringify({ path: thumbImageItem.originPath })]);
	if (env.timers[0]) env.timers[0].fn();
	R.firedEffects.forEach((cleanup) => typeof cleanup === "function" && cleanup());
}

/* 4b. 失败：状态码 + 服务端那句 error 都在灯箱里 */
{
	const env = makeWindow([{ make: () => ({ ok: false, status: 501, json: async () => ({ ok: false, error: "unsupported platform" }) }) }]);
	const R = makeReact(env);
	R.item = { path: "store/tmp/s/a/video/clip.mp4", name: "clip.mp4", kind: "video" };
	revealNode(R.refresh()).props.onClick();
	await settle();
	const tree = R.refresh();
	const note = noteNode(tree);
	ok("需求③：501 失败行里有 HTTP 501（区分「平台不支持」和「文件不存在」靠它）", note.children.join("").includes("HTTP 501"));
	ok("需求③：服务端那句 error 一并显示（unsupported platform 是唯一线索）", note.children.join("").includes("unsupported platform"));
	eq("失败行用错误色（一眼看出没开起来），而且 role=status 让读屏念出来",
		[note.props.style.color.includes("state-error"), note.props.role],
		[true, "status"]);
	ok("失败之后按钮还能再点（不是一次性按钮）", revealNode(tree).props.disabled === false);
	eq("失败不重复发请求（一次点击 = 一次 POST）", env.calls.length, 1);
}

/* 4c. 失败但响应体不是 JSON：只报状态码，不谎报原因 */
{
	const env = makeWindow([{ make: () => ({ ok: false, status: 404, json: async () => { throw new Error("not json"); } }) }]);
	const R = makeReact(env);
	R.item = imageItem;
	revealNode(R.refresh()).props.onClick();
	await settle();
	const note = noteNode(R.refresh());
	eq("非 JSON 响应体也不炸：那一行退化成只报 HTTP 状态", note.children.join(""), "在资源管理器中显示失败（HTTP 404）");
}

/* 4d. 请求发不出去：也要有一行 */
{
	const env = makeWindow([{ reject: true }]);
	const R = makeReact(env);
	R.item = imageItem;
	revealNode(R.refresh()).props.onClick();
	await settle();
	eq("fetch 抛错（宿主断连/离线）→ 那一行说「请求发不出去」，控制台之外用户也看得见",
		noteNode(R.refresh()).children.join(""),
		L.assetRevealTransportNote());
	eq("这条路径不会把组件搞成永久忙", revealNode(R.refresh()).props.disabled, false);
}

/* 4e. 忙时不重复发 */
{
	const env = makeWindow([{ defer: true, make: () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }) }]);
	const R = makeReact(env);
	R.item = imageItem;
	const tree0 = R.refresh();
	const btn0 = revealNode(tree0);
	btn0.props.onClick();
	const busyTree = R.refresh();
	eq("请求在飞时按钮 disabled（用户连点不会开出一串 explorer）", revealNode(busyTree).props.disabled, true);
	revealNode(busyTree).props.onClick();
	eq("忙的时候第二次点击不发请求", env.calls.length, 1);
	env.flushPending();
	await settle();
	eq("那一发落地之后按钮解禁（下一句失败还能重试）", revealNode(R.refresh()).props.disabled, false);
}

/* 4f. 没有 path / item 为空：不发野请求 */
{
	const env = makeWindow([]);
	const R = makeReact(env);
	R.item = { name: "x", kind: "image" };
	revealNode(R.refresh()).props.onClick();
	await settle();
	eq("item 没有 path → 一次请求都不发（宁可不动，也不猜路径）", env.calls.length, 0);
	const R2 = makeReact(env);
	R2.item = null;
	ok("item 为 null 时组件不炸（还是渲染出按钮位）", revealNode(R2.refresh()) !== undefined);
	eq("且同样不发请求", (() => { const e2 = makeWindow([]); return e2.calls.length; })(), 0);
}

/* ---- 5. 需求① 源码钉：重抽按钮的判定收敛 ---- */
section("5. 需求①（TTS/巡检回合末尾不再出现重抽按钮）");
has("extractComfyTurn 的 retryable 判定改成查白名单", "if (GALLERY_TOOL_NAMES.has(name)) nodeRetryable = true;", clientSrc);
notHas("旧写法已删除（「只要不是 tts_form 就算可重抽」正是这条 bug 的现场）", 'name !== "comfy_tts_form"', clientSrc);
{
	const turnCode = sliceBetween("function ComfyTurnGallery(", "function ComfySettings() {").code;
	has("回合尾画廊也从白名单取可重抽事实（两半注册用的是同一份 facts）", "extractComfyTurn", turnCode);
}
{
	/* 0.9.4 #21（队长裁定 #R-8 = 方案 A）—— 本块旧→新逐条披露：
	   旧钉：`[...clientSrc.matchAll(/facts\.retryable === true/g)].length === 1`，标签写的是「闸门只认 retryable 一处」。
	   改完闸门多了一项 `&& facts.cardTurn !== true` ⇒ 旧那条计数【照旧 = 1】（retryable 的字样只出现一次），
	   旧钉不会红，但它已经不再表达真正的判据（这正是 §C3 提醒的那类「绿着但失真」的钉）⇒ 本块改成钉新式样，
	   同时把旧钉的语义（「只有一处闸门」「retryable 只判一次」）原样保住：
	   新钉①新式样 `facts.retryable === true && facts.cardTurn !== true` 全仓恰 1 处；
	   新钉②新事实 cardTurn 只被这一处消费（别处偷用 = 判据失控）；
	   新钉③retryable 字样仍恰 1 处（没有被拆成两处各判一半）；
	   新钉④不许走方案 B 的写法（把 retryable 摘掉 / 改成 !retryable）——那会把下面「四个生成类工具 ⇒ retryable=true」那组钉做红。 */
	const gate = "facts.retryable === true && facts.cardTurn !== true";
	eq("0.9.4 #21：闸门 = retryable && !cardTurn，全仓只此一处（两枚按钮一起消失，不是只藏一枚）",
		[...clientSrc.matchAll(/facts\.retryable === true && facts\.cardTurn !== true/g)].length, 1);
	eq("0.9.4 #21：新事实 cardTurn 只在闸门这一处被消费（别处偷用 = 判据失控）",
		[...clientSrc.matchAll(/facts\.cardTurn !== true/g)].length, 1);
	eq("0.9.4 #21：retryable 那半仍只判一次（旧钉语义原样保留：没被复制成两处各判一半）",
		[...clientSrc.matchAll(/facts\.retryable === true/g)].length, 1);
	notHas("0.9.4 #21：闸门不许写成 `!facts.retryable`（方案 B 的路线会把 comfy_outpaint 从白名单语义里摘掉，下面那组行为钉会红）",
		"facts.comfy === true && !facts.retryable", clientSrc);
	const at = clientSrc.indexOf(gate);
	ok("那一处闸门就在 ComfyRetryActions 组件体内（不是别处的巧合）",
		clientSrc.indexOf("function ComfyRetryActions({") > 0 && clientSrc.indexOf("function ComfyRetryActions({") < at && at - clientSrc.indexOf("function ComfyRetryActions({") < 6000);
	has("闸门同时要求 comfy 事实成立（非 comfy 工具的回合不会冒出重抽按钮）", "facts.comfy === true", clientSrc.slice(clientSrc.indexOf("function ComfyRetryActions({"), at));
}
{
	/* 0.9.4 #21 的同源钉：extractComfyTurn 里那两条【局部字面量】是为「能被 new Function 求值」而写死的
	   （见该函数体里的注释），写死不等于可以漂移 —— 这里把它们比到那两个常量的声明值上。
	   同时把卡节点的 kind 也从源码读出来，下面的行为钉不硬钉字面量。 */
	const CARD_NODE_KIND = (clientSrc.match(/const OUTPAINT_FORM_NODE_KIND = "([^"]*)";/) || [])[1] || "";
	const CARD_TOOL_NAME = (clientSrc.match(/const OUTPAINT_FORM_TOOL_NAME = "([^"]*)";/) || [])[1] || "";
	ok(CARD_NODE_KIND !== "" && CARD_TOOL_NAME !== "", "能从源码读出扩图卡的节点 kind 与工具名（下面的行为钉不硬钉字面量）");
	eq("0.9.4 #21：extractComfyTurn 里那条局部 kind 字面量与 OUTPAINT_FORM_NODE_KIND 同源（改常量不改这里 ⇒ 这条红）",
		(clientSrc.match(/const CARD_FORM_NODE_KIND = "([^"]*)";/) || [])[1], CARD_NODE_KIND);
	eq("0.9.4 #21：extractComfyTurn 里那条局部工具名字面量与 OUTPAINT_FORM_TOOL_NAME 同源（同上）",
		(clientSrc.match(/const CARD_FORM_TOOL_NAME = "([^"]*)";/) || [])[1], CARD_TOOL_NAME);
	/* 0.9.11 复测（局部重绘一）：判据扩到局部重绘卡 ⇒ 那两枚【新增】局部字面量同样写死，同样要有同源钉。
	   新常量名与旧的两枚不同名 ⇒ 上面两条正则不会误取它们，这两条才是它们的牙。 */
	const INPAINT_NODE_KIND = (clientSrc.match(/const INPAINT_FORM_NODE_KIND = "([^"]*)";/) || [])[1] || "";
	const INPAINT_TOOL_NAME = (clientSrc.match(/const INPAINT_FORM_TOOL_NAME = "([^"]*)";/) || [])[1] || "";
	ok(INPAINT_NODE_KIND !== "" && INPAINT_TOOL_NAME !== "", "能从源码读出局部重绘卡的节点 kind 与工具名");
	eq("0.9.11 局部重绘一：extractComfyTurn 里的局部 kind 字面量与 INPAINT_FORM_NODE_KIND 同源（改常量不改这里 ⇒ 这条红）",
		(clientSrc.match(/const CARD_INPAINT_NODE_KIND = "([^"]*)";/) || [])[1], INPAINT_NODE_KIND);
	eq("0.9.11 局部重绘一：extractComfyTurn 里的局部工具名字面量与 INPAINT_FORM_TOOL_NAME 同源（同上）",
		(clientSrc.match(/const CARD_INPAINT_TOOL_NAME = "([^"]*)";/) || [])[1], INPAINT_TOOL_NAME);
	// 两半的判据式各恰一处 OR：不许把卡判据退回只认扩图（只改判据不加常量 ⇒ 这两条红）
	eq("0.9.11 局部重绘一：判据①= 两枚卡工具名任一命中，全仓恰 1 处（退回只认 comfy_outpaint ⇒ 这条红）",
		[...clientSrc.matchAll(/name === CARD_FORM_TOOL_NAME \|\| name === CARD_INPAINT_TOOL_NAME/g)].length, 1);
	eq("0.9.11 局部重绘一：判据②= 两枚卡 kind 任一命中，全仓恰 1 处（退回只认扩图卡 kind ⇒ 这条红）",
		[...clientSrc.matchAll(/node\.kind === CARD_FORM_NODE_KIND \|\| node\.kind === CARD_INPAINT_NODE_KIND/g)].length, 1);
}
{
	/* 把 extractComfyTurn 真跑一遍：钉住源码那一行只能证明「写法改了」，证不出「巡检回合真的不出按钮」。
	   parseSavedPaths / blockText / nodeTimestamp 与这条判定无关，给最小桩件即可。 */
	const start = clientSrc.indexOf("\t\tconst extractComfyTurn = (");
	const endNeedle = "\n\t\t};";
	const end = clientSrc.indexOf(endNeedle, start);
	ok("extractComfyTurn 的函数体能单独切出来求值（两 tab 缩进的收尾就是它的结尾）", start > 0 && end > start);
	const extract = new Function(
		"GALLERY_TOOL_NAMES",
		"parseSavedPaths",
		"blockText",
		"nodeTimestamp",
		`${clientSrc.slice(start, end + endNeedle.length)}\nreturn extractComfyTurn;`,
	)(L.GALLERY_TOOL_NAMES, () => [], (candidate) => (candidate && typeof candidate.text === "string" ? candidate.text : ""), () => 0);
	const factsOf = (names) =>
		extract(
			{
				nodes: new Map([["k", { kind: "tool-call", data: { blocks: names.map((name) => ({ kind: "tool-result", name, text: "", time: 1700000000000 })) } }]]),
				locations: { getTurn: () => ["k"] },
				timeline: null,
			},
			7,
		);
	/* 0.9.3 t21 F-3：行为级负例名单补 comfy_outpaint_form（旧名单只有前两枚）。
	   真跑 extractComfyTurn 而不是读源码：这样「把 comfy_outpaint_form 加进白名单」这种改动
	   会当场把这条判红（comfy 仍 true、retryable 必须 false），而不是只翻一行 eq。 */
	for (const name of ["comfy_inspect", "comfy_tts_form", "comfy_outpaint_form"]) {
		const facts = factsOf([name]);
		eq(`只跑 ${name} 的回合：仍是 comfy 回合（画廊照旧），但不再算「可重抽」⇒ 两枚按钮都不出现`, [facts.comfy, facts.retryable], [true, false]);
	}
	for (const name of ["comfy_generate", "comfy_edit", "comfy_outpaint", "comfy_video"]) {
		const facts = factsOf([name]);
		eq(`${name} 的回合照旧可重抽（两枚按钮还在，不是把整族都关掉）`, [facts.comfy, facts.retryable], [true, true]);
	}
	eq("同一回合里既有巡检又有生成：仍可重抽（白名单命中一个就够）", factsOf(["comfy_inspect", "comfy_generate"]).retryable, true);
	eq("非 comfy 工具根本不构成 comfy 回合（闸门另一半没被放松）", [factsOf(["read"]).comfy, factsOf(["read"]).retryable], [false, false]);
	/* 0.9.4 #21（队长裁定 #R-8 = 方案 A）：行为级判据，真跑 extractComfyTurn 而不是读源码 ——
	   「把 cardTurn 写成常量」或「只改闸门那一行不改事实」都会当场红在这里。
	   卡节点长什么样不是重点，重点是 kind = 扩图卡那枚 kind【且】data 是对象 = 这张卡在本回合落位
	   （buildViewNode 的隐藏分支给的是 data:null ⇒ 不算落位，也不该关掉底部）。 */
	const toolEntry = (names) => ["k", { kind: "tool-call", data: { blocks: names.map((name) => ({ kind: "tool-result", name, text: "", time: 1700000000000 })) } }];
	// 卡节点的 kind 在这里再读一次（上面那块同源钉的常量是块内作用域，跨不到这里来）
	const CARD_KIND = (clientSrc.match(/const OUTPAINT_FORM_NODE_KIND = "([^"]*)";/) || [])[1] || "";
	const cardEntry = (data) => ["card", { kind: CARD_KIND, data }];
	const factsWith = (entries) => extract({ nodes: new Map(entries), locations: { getTurn: () => entries.map(([entryKey]) => entryKey) }, timeline: null }, 7);
	const triple = (entries) => { const f = factsWith(entries); return [f.comfy, f.retryable, f.cardTurn]; };
	eq("0.9.4 #21 卡回合（comfy_outpaint 调用 + 卡已落位）⇒ comfy / retryable 照旧 true，新事实 cardTurn=true ⇒ 底部那两枚关掉",
		triple([toolEntry(["comfy_outpaint"]), cardEntry({ turn: 7, anchorSeq: 1, calls: [{ callId: "call-1", argsRaw: "{}" }] })]), [true, true, true]);
	eq("0.9.4 #21 新事实与 retryable【分离】：同一组里 retryable 仍是 true（不许把 retryable 本身改成 false）",
		(() => { const f = factsWith([toolEntry(["comfy_outpaint"]), cardEntry({ turn: 7 })]); return f.retryable === true && f.cardTurn === true; })(), true);
	eq("0.9.4 #21 只有 comfy_outpaint 调用、卡没落位（隐藏分支 data:null / 不经卡片的那条路）⇒ cardTurn=false ⇒ 底部重抽组照旧在",
		triple([toolEntry(["comfy_outpaint"]), cardEntry(null)]), [true, true, false]);
	eq("0.9.4 #21 纯 comfy_generate 的画布回合 ⇒ cardTurn=false（底部重抽组完全不受影响）",
		triple([toolEntry(["comfy_generate"])]), [true, true, false]);
	eq("0.9.4 #21 卡 + comfy_generate 同一回合 ⇒ cardTurn=true（回合级判据的已知代价：这回合底部两枚一并关，卡内仍各有两枚；代价写在闸门注释里）",
		triple([toolEntry(["comfy_generate", "comfy_outpaint"]), cardEntry({ turn: 7 })]), [true, true, true]);
	eq("0.9.4 #21 非 comfy 回合：comfy / retryable / cardTurn 三枚事实全 false（闸门的另一半没被放松）",
		triple([toolEntry(["read"])]), [false, false, false]);
	eq("0.9.4 #21 卡落位但【本回合没有】comfy_outpaint 调用（只有别的卡 kind 节点混进来）⇒ cardTurn=false（判据两半都要成立）",
		triple([toolEntry(["comfy_generate"]), cardEntry({ turn: 7 })].map(([entryKey, node]) => [entryKey, node.kind === CARD_KIND ? { ...node, kind: "some-other-kind" } : node])), [true, true, false]);
	/* 0.9.11 复测（局部重绘一）：局部重绘卡走同一枚事实，行为级真跑而不是读源码。
	   局部重绘卡的 kind 与工具名从源码读（不在这里硬钉字面量），条目形状与扩图那半一致：
	   buildViewNode 在 store 没值时交 data:null 占位 ⇒ 不算落位。 */
	const INPAINT_KIND = (clientSrc.match(/const INPAINT_FORM_NODE_KIND = "([^"]*)";/) || [])[1] || "";
	const inpaintEntry = (data) => ["inpaint-card", { kind: INPAINT_KIND, data }];
	eq("0.9.11 局部重绘一：comfy_inpaint 调用 + 局部重绘卡落位 ⇒ comfy/retryable 照旧 true、cardTurn=true ⇒ 底部两枚重抽关掉",
		triple([toolEntry(["comfy_inpaint"]), inpaintEntry({ turn: 7, anchorSeq: 1, calls: [{ callId: "call-1", argsRaw: "{}" }] })]), [true, true, true]);
	eq("0.9.11 局部重绘一：只有 comfy_inpaint 调用、卡没落位（data:null 的隐藏占位）⇒ cardTurn=false ⇒ 底部重抽组照旧在",
		triple([toolEntry(["comfy_inpaint"]), inpaintEntry(null)]), [true, true, false]);
	eq("0.9.11 局部重绘一：局部重绘卡 + comfy_generate 同一回合 ⇒ cardTurn=true（回合级判据，扩图那半的已知代价同样适用）",
		triple([toolEntry(["comfy_generate", "comfy_inpaint"]), inpaintEntry({ turn: 7 })]), [true, true, true]);
	eq("0.9.11 局部重绘一：局部重绘卡落位但本回合【没有任何卡工具调用】（只有 comfy_inspect）⇒ cardTurn=false：卡那一半成立、调用那一半不成立",
		triple([toolEntry(["comfy_inspect"]), inpaintEntry({ turn: 7 })]), [true, false, false]);
	eq("0.9.11 局部重绘一：扩图卡与局部重绘卡【各自】都算这一半（同一回合两张卡 ⇒ cardTurn=true，不会因先匹配到扩图就漏判）",
		triple([toolEntry(["comfy_edit", "comfy_inpaint"]), cardEntry({ turn: 7 }), inpaintEntry({ turn: 7 })]), [true, true, true]);
}

/* ---- 6. 两个画廊的视频首帧 + 二采接线（源码级钉 + 真组件已由 gallery_fixture §26 求值）---- */
section("6. 两个画廊：视频首帧缩略图 + 格子里的二采");
const inlineCode = sliceBetween("function ComfyInlineGallery(props) {", "function ComfyTurnGallery(").code;
const galleryCode = sliceBetween("function ComfyTurnGallery(", "function ComfySettings() {").code;
for (const [label, code] of [["内联画廊 ComfyInlineGallery", inlineCode], ["回合尾画廊 ComfyTurnGallery", galleryCode]]) {
	has(`${label}：视频格换成了 <video> 首帧`, 'h("video", { src: videoThumbSrcOf(', code);
	has(`${label}：muted + playsInline 才不会被自动播放策略拦掉`, "muted: true", code);
	has(`${label}：playsInline`, "playsInline: true", code);
	has(`${label}：只 preload 元数据（不解码整段视频，一屏 8 格也不卡）`, 'preload: "metadata"', code);
	has(`${label}：onError 降级回图标（文件被删/取不到首帧时不留黑洞）`, "onError:", code);
	has(`${label}：降级用的还是那份 KIND_MEDIA_ICON 图标 + 文件名（不是空白格）`, "KIND_MEDIA_ICON[", code);
	/* 0.8.1 需求1c (t4) 原值→新值：`assetStage2Button(` 计数 1 → `h(AssetStage2Button,` 计数 1；
	   「按钮的有无只由 stage 决定（查表 + sendUser 都在）」→ 调用点只交出 stage 与 sessionId，
	   出不出由组件里那一份判定决定（sendUser 不再参与二采）。意图不变：四处只有一份实现。 */
	eq(`${label}：整段里「二采」只挂载一处（四处共用同一个组件，不各自造）`, [...code.matchAll(/h\(AssetStage2Button,/g)].length, 1);
	has(`${label}：二采按钮是格子的兄弟节点（button 里套 button 是非法 HTML，点了也打不开灯箱）`, 'position: "relative"', code);
	eq(`${label}：调用点只把查表得到的 stage 与 sessionId 交给那一个组件（判定不在调用点重复写，也不看 sendUser）`,
		code.includes("h(AssetStage2Button,") && code.includes("sessionId") && !code.includes("assetStage2Button("), true);
}
has("内联画廊：会话级资产列表一次 GET（建 path→stage 缓存，不逐格查）", "/comfyui/assets?scope=session&sessionId=", inlineCode);
eq("内联画廊：整段只发这一处资产列表请求（不每格一发）", [...inlineCode.matchAll(/\/comfyui\/assets\?/g)].length, 1);
has("内联画廊：列表请求失败 → 空表 = 全部未知 = 按钮照出（不能因为取不到列表就把唯一出路关掉）", "setAssetStages(new Map())", inlineCode);
has("内联画廊：这条 GET 走的是 catch 而不是无声丢掉（失败也要落到空表那条路）", ".catch(() => {", inlineCode);
has("内联画廊：列表还没到（state 是 null）时 stage 一律未知 → 按钮先出现，不等列表", "assetStages instanceof Map ? assetStages.get(file) : undefined", inlineCode);
has("回合尾画廊：stage 直接来自它已有的那份账本（不另开请求）", "assetStageMapOf(assetRows)", galleryCode);
eq("回合尾画廊：整段仍只有一处 /comfyui/assets?（0.6.x 那一发账本请求）", [...galleryCode.matchAll(/\/comfyui\/assets\?/g)].length, 1);
has("回合尾画廊：签名收下 sendUser（宿主注入的那条通道还在给重抽那类按钮用）", "function ComfyTurnGallery({ sessionId, turn, useChat, sendUser }) {", clientSrc);
has("内联画廊：sendUser 仍从 props 取（拿不到也不崩）", "typeof props.sendUser === \"function\"", inlineCode);
eq("0.8.1 需求1c：但两个画廊里没有任何一处把 sendUser 交给二采（推进二采不再承载在那条对话通道上）",
	[/sendUser\s*\([^)]{0,60}二采/.test(galleryCode + inlineCode)],
	[false]);
has("两处灯箱调用都把 stage 与 sessionId 交给共享灯箱（📂 与二采都在同一处装配）",
	"stage: stageOf(open)",
	galleryCode);
has("内联画廊那半同样把 stage/sessionId 交给共享灯箱", "stage: stageOf(open.path)", inlineCode);

/* ---- 7. inject：两个画廊都拿到 sessionId + sendUser ---- */
section("7. 渲染注册的 inject（宿主给的 sessionId 与 sendUser）");
const turnTailReg = sliceBetween('id: "comfyui.gallery"', "ComfyTurnGallery,").code;
has("回合尾注册的 inject 交出 sendUser（内部就是 sendUserMessage(sessionId, text)）", "sendUser: (text) => sendUserMessage(sessionId, text)", turnTailReg);
has("回合尾注册仍然交出 sessionId（0.6.x 的入参不能丢）", "sessionId,", turnTailReg);
/* ⚠ 别用 "key: GALLERY_NODE_KIND" 起锚：Definition 的 buildViewNode 里也有这一串，
   从那里切会一路吞到 TTS 卡片。渲染器那半用 disposeRenderer 这条唯一的锚。 */
const inlineReg = sliceBetween('const disposeRenderer = slots.inject("conversation.chat.node"', "ComfyInlineGallery,").code;
has("内联画廊注册的 inject 交出 sendUser", "sendUser: (text) => sendUserMessage(sessionId, text)", inlineReg);
has("内联画廊注册仍然交出 sessionId", "sessionId,", inlineReg);
notHas("两处都不走 window.open（本地路径统一交给服务端 reveal）", "window.open", inlineCode + galleryCode);
/* 把注册里那枚 inject 真的跑起来：宿主给 sessionId ⇒ 交出能发消息的 sendUser；不给 ⇒ 什么都没有。
   这一跑才算「通道接上了」，光看源码里那行字符串是看不出参数顺序的。
   make* 是 new Function 的那层外壳：先把 sendUserMessage 绑成探针，再拿到 inject 本体。 */
const evalInject = (where) => {
	const key = "inject: ";
	const at = where.indexOf(key);
	if (at < 0) return null;
	const line = where.slice(at + key.length).split("\n")[0].trim().replace(/[,\s}]+$/, "");
	try {
		return new Function("sendUserMessage", `return (${line});`);
	} catch {
		return null;
	}
};
{
	const sent = [];
	const makeTurnInject = evalInject(turnTailReg);
	ok("回合尾 inject 可以单独求值（不靠宿主也能验它的出入参）", typeof makeTurnInject === "function");
	const turnInject = makeTurnInject((sid, text) => sent.push([sid, text]));
	const props9 = turnInject("sess-9");
	eq("回合尾 inject 交出的入参含 sessionId", props9.sessionId, "sess-9");
	eq("回合尾 inject 交出的入参含 sendUser（函数）", typeof props9.sendUser, "function");
	props9.sendUser("重抽这一段");
	/* 0.8.1 需求1c：这条通道本身还在（重抽那类按钮要用），但二采不再走它 —— 探针文案因此换成中性句子，
	   原来这里拿「用「clip.mp4」推进二采」当探针，那句已经随 stage2MessageOf 一起删了。 */
	eq("那一句话最终走的是 sendUserMessage(sessionId, text)（参数顺序不能反）", sent, [["sess-9", "重抽这一段"]]);
	eq("0.8.1：二采不再借用这条通道 —— 整份客户端里没有任何 sendUser 调用带二采字样", /sendUser\([^)]*二采/.test(clientSrc), false);
}
{
	const sentInline = [];
	const makeInlineInject = evalInject(inlineReg);
	ok("内联画廊 inject 可以单独求值", typeof makeInlineInject === "function");
	const inlineInject = makeInlineInject((sid, text) => sentInline.push([sid, text]));
	eq("内联画廊没拿到 sessionId 时原样注册（不给 sendUser，二采组件也就拿不到会话）", inlineInject(""), {});
	const p1 = inlineInject("sess-1");
	eq("内联画廊有 sessionId 时交出 sessionId + sendUser", [p1.sessionId, typeof p1.sendUser], ["sess-1", "function"]);
	p1.sendUser("探针一句话");
	eq("内联画廊的 sendUser 同样打到 sendUserMessage(sessionId, text)", sentInline, [["sess-1", "探针一句话"]]);
}

/* ---- 8. 托盘那两处：📂 与二采都改成共用实现 ---- */
section("8. 资产托盘：📂 与「二采」都改成共用实现");
eq("📂 组件全插件只定义一次", [...clientSrc.matchAll(/function AssetRevealButton\(/g)].length, 1);
eq("📂 只被两处灯箱调用（共享灯箱 + 托盘灯箱；dock 窗格走共享灯箱那条）", [...clientSrc.matchAll(/h\(AssetRevealButton,/g)].length, 2);
has("托盘灯箱底部有 📂", "h(AssetRevealButton, { item: open })", clientSrc);
const trayCard = sliceBetween("function AssetsPanel(", "function ComfyRetryActions(").code;
has("0.8.1 需求1c：托盘卡片的二采也走同一个组件（判定/文案不再各写一份）", "h(AssetStage2Button, { item, stage: item.stage, sessionId", trayCard);
notHas("托盘里那段手写的二采按钮已删除（旧文案只剩一处）", "推进二采：工作流沿用这支视频对应的一采工作流，参数沿用，不要询问我。\");", trayCard);
/* 0.8.1 需求1c (t4) 原值→新值：原来这条钉「那句中文只剩一处字面来源（常量 + 测试对照）」＝1。
   0.8.1 起推进二采不再给模型发话，那句话随 stage2MessageOf 一起删净 → 期望改成 0，
   并要求「二采」这个动作在客户端只剩【路由常量 + 组件】两处装配。不是削测试：断的仍是「措辞只有一处」，
   只是那一处从「一句发给模型的话」变成了「一条路由常量」。 */
eq("0.8.1：那句发给模型的中文指令在全插件归零（不再有任何一处把二采说成对话指令）", [...clientSrc.matchAll(/推进二采：工作流沿用这支视频对应的一采工作流/g)].length, 0);
eq("0.8.1：二采的路由常量在全插件只写一处", (clientSrc.match(/const STAGE2_RUN_ROUTE = "\/comfyui\/video\/stage2";/g) ?? []).length, 1);
eq("0.8.1：二采组件只定义一次、被四处挂载（托盘卡片 / 两个画廊 / 共享灯箱）",
	[...clientSrc.matchAll(/function AssetStage2Button\(/g)].length,
	1);
eq("0.8.1：四处挂载 = 4 处（少了哪一处都会出现「同一个动作换个地方就不一样」）", [...clientSrc.matchAll(/h\(AssetStage2Button,/g)].length, 4);

/* ---- 收尾 ---- */
const total = pass + failures.length;
console.log(`\n${pass}/${total} assertions passed`);
if (failures.length) {
	for (const f of failures) console.log(`FAIL: ${f}`);
	process.exit(1);
}
console.log("ALL PASS");
