/* tests/live_strip_fixture_test.cjs — 0.3.0 实时产物带（live-draw strip）的离线回归网。
 *
 * 重建说明 (t4): 原 tmp/live_strip_fixture_test.cjs 被插件启动的 rmSync(TMP_ROOT) 洗掉
 * (index.js apply() → rmSync(TMP_ROOT))，按「测试一律放 tests/」的规矩重建，语义覆盖面不降。
 *
 * 手法与旧套件一致：不复制副本，直接从 client/index.js 源码切两块**真代码**求值——
 *   1) 「0.3.0 live-draw helpers」标记块（剥掉块注释后 new Function）→ 纯函数 + 常量
 *      （t4 需求 11 起还含 tileBoxOf 与 STRIP/GALLERY 窗格尺寸常量）；
 *   2) merge()（注入假 Date / isTerminal / jobKey / prune / seenRef / artifactRef /
 *      setJobs / setArtifacts，并把 (1) 切出来的真常量和真函数喂进去）
 *      → 窗口过滤、上限截断、新在前、重放不复活，全是真逻辑。
 * 再加三段（t4 需求 11）：
 *   3) tileBoxOf 的按分辨率定宽 + clamp（16:9 / 9:16 / 超宽 / 未知尺寸）；
 *   4) 实时状态共享：全插件只有一条 EventSource，ComfyProgress 与 ComfyTurnGallery
 *      都走 subscribeLive/useLiveSnapshot（禁止各开一条 SSE）；
 *   5) strip 的渲染形态：一个水平 flex 容器换行流动（不再每 job 一行）、按分辨率窗格、
 *      dialog 位置下产物窗格整体不渲染而进度 chip 照旧、点开走公共灯箱。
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

/** 从 openNeedle 所在行的第一个 `{` 起做括号配对，返回整个函数（含函数头）。 */
function braceBalance(openNeedle, label) {
	const start = lines.findIndex((line) => line.includes(openNeedle));
	if (start < 0) throw new Error(`anchor not found: ${openNeedle}`);
	let depth = 0;
	let opened = false;
	const collected = [];
	for (let index = start; index < lines.length; index += 1) {
		const line = lines[index];
		collected.push(line);
		for (const ch of line) {
			if (ch === "{") {
				depth += 1;
				opened = true;
			} else if (ch === "}") depth -= 1;
		}
		if (opened && depth === 0) return collected.join("\n");
	}
	throw new Error(`unbalanced braces for ${label || openNeedle}`);
}

/* ---- 1) 标记块：helpers + 常量 -------------------------------------------------- */
const markerStart = "0.3.0 live-draw helpers";
const markerEnd = "/* ---- /live-draw helpers ---- */";
ok(source.includes(markerStart), "live-draw 标记块起始注释仍在 client/index.js");
ok(source.includes(markerEnd), "live-draw 标记块结束注释仍在 client/index.js");

const blockRaw = sliceBetween(markerStart, markerEnd);
const blockCode = blockRaw.replace(/\/\*[\s\S]*?\*\//g, "");
const helpers = new Function(`${blockCode}
	return { LIVE_ARTIFACT_WINDOW_MS, LIVE_ARTIFACT_CAP, IMAGE_EXT_RE, VIDEO_EXT_RE, AUDIO_EXT_RE, artifactFilesOf, artifactStampOf, fileBaseOf, fileIconOf, STRIP_TILE_H, STRIP_W_MIN, STRIP_W_MAX, STRIP_FILES_PER_JOB, GALLERY_TILE_H, GALLERY_W_MIN, GALLERY_W_MAX, tileBoxOf, liveScopeMatches, PLACEHOLDER_MAX, attemptTotalOf, tileSlotsOf, inFlightTileArtifacts, assetRawSrcOf, assetDisplaySrcOf, assetOriginPathOf };`)();

eq(helpers.LIVE_ARTIFACT_WINDOW_MS, 1_500_000, "LIVE_ARTIFACT_WINDOW_MS = 25 分钟 = SINGLE_BAND（0.9.4 I-c：旧值 10 分钟 ⇒ 新值 25 分钟；锚是 artifact.endedAt，跟作业跑多久无关，只决定跑完之后这张图还在流动带里躺多久。服务端等待上限抬到 15 分钟 ⇒ 尾巴至少跟一次作业同一量级；§F #R-3 裁定用单抽档 SINGLE_BAND = 15min + 10min，不用 RUN_BAND，因为多抽各带自己的 endedAt）");
eq(helpers.LIVE_ARTIFACT_CAP, 16, "LIVE_ARTIFACT_CAP = 16");

/* artifactFilesOf：只有 done 抽的 files 进带，脏值一律剔除 */
eq(helpers.artifactFilesOf({ state: "done", files: ["a.png", "b.mp3"] }), ["a.png", "b.mp3"], "artifactFilesOf: done + files 原样保留");
eq(helpers.artifactFilesOf({ state: "done", files: ["a.png", "", "  ", 7, null, "b.png"] }), ["a.png", "b.png"], "artifactFilesOf: 非字符串与空白项被剔除");
eq(helpers.artifactFilesOf({ state: "error", files: ["a.png"] }), [], "artifactFilesOf: error 抽不出图");
eq(helpers.artifactFilesOf({ state: "canceled", files: ["a.png"] }), [], "artifactFilesOf: canceled 抽不出图");
eq(helpers.artifactFilesOf({ state: "running", files: ["a.png"] }), [], "artifactFilesOf: running 抽还没落盘，不出图");
eq(helpers.artifactFilesOf({ state: "done" }), [], "artifactFilesOf: 缺 files 字段 → 空");
eq(helpers.artifactFilesOf({ state: "done", files: "a.png" }), [], "artifactFilesOf: files 不是数组 → 空");
eq(helpers.artifactFilesOf(null), [], "artifactFilesOf: 空 job → 空");

/* artifactStampOf */
eq(helpers.artifactStampOf({ endedAt: 1234 }), 1234, "artifactStampOf: 数字 endedAt 直接用");
eq(helpers.artifactStampOf({ endedAt: "1234" }), 1234, "artifactStampOf: 字符串 endedAt 被转成数");
eq(helpers.artifactStampOf({}), 0, "artifactStampOf: 缺 endedAt → 0（merge 里 0 会退回 now）");
eq(helpers.artifactStampOf(null), 0, "artifactStampOf: 空 job → 0");

/* fileBaseOf */
eq(helpers.fileBaseOf("tmp\\sess-1\\image\\cat.png"), "cat.png", "fileBaseOf: Windows 反斜杠");
eq(helpers.fileBaseOf("tmp/sess-1/image/cat.png"), "cat.png", "fileBaseOf: POSIX 斜杠");
eq(helpers.fileBaseOf("cat.png"), "cat.png", "fileBaseOf: 裸文件名");
eq(helpers.fileBaseOf("tmp/x/"), "tmp/x/", "fileBaseOf: 尾斜杠取不到名字 → 原样回吐（不编造名字）");

/* fileIconOf：四类互不串门，gif 归图 */
const pngIcon = helpers.fileIconOf("a.png");
ok(pngIcon !== "🎬 " && pngIcon !== "🔊 " && pngIcon !== "📄 ", "fileIconOf: 图像不吃到别的图标");
eq(helpers.fileIconOf("a.jpg"), pngIcon, "fileIconOf: jpg 与 png 同类");
eq(helpers.fileIconOf("a.jpeg"), pngIcon, "fileIconOf: jpeg 与 png 同类");
eq(helpers.fileIconOf("a.webp"), pngIcon, "fileIconOf: webp 与 png 同类");
eq(helpers.fileIconOf("a.GIF"), pngIcon, "fileIconOf: gif（大小写混合）归图像类");
eq(helpers.fileIconOf("a.mp4"), "🎬 ", "fileIconOf: mp4 → 视频图标");
eq(helpers.fileIconOf("a.mov"), "🎬 ", "fileIconOf: mov → 视频图标");
eq(helpers.fileIconOf("voice.mp3"), "🔊 ", "fileIconOf: mp3 → 音频图标（tts 产物）");
eq(helpers.fileIconOf("notes.txt"), "📄 ", "fileIconOf: 其它扩展名 → 文件图标");

/* ---- 2) 组件里的 merge()：真代码，假环境 --------------------------------------- */
const mergeCode = braceBalance("const merge = (incoming) => {", "ComfyProgress.merge");
ok(mergeCode.includes("LIVE_ARTIFACT_WINDOW_MS") && mergeCode.includes("LIVE_ARTIFACT_CAP"), "merge 自己引用窗口/上限常量（不是另写一套数）");
ok(mergeCode.includes("artifactFilesOf(job)") && mergeCode.includes("artifactStampOf(job)"), "merge 走的是标记块里的真 helper");

const isTerminal = (job) => job.state === "done" || job.state === "error" || job.state === "canceled";
const jobKey = (job) => `${job.promptId || job.id}|${job.workflow}`;
let prunedIn = []; // t2：留住 merge 喂给 prune 的那一份（归一后的作业表），§7 用它验归属归一
const prune = (jobs) => {
	prunedIn = jobs;
	return jobs;
}; // 进度行的衰减不在本套件范围（KEEP_DONE_MS 由 gallery/a-limits 套件钉）

function runMerge(runs, now, inlineReady = true) {
	const fakeDate = { now: () => now };
	const seenRef = { current: new Map() };
	const artifactRef = { current: new Map() };
	let artifacts = [];
	const fn = new Function(
		"Date",
		"isTerminal",
		"prune",
		"seenRef",
		"jobKey",
		"setJobs",
		"artifactRef",
		"setArtifacts",
		"LIVE_ARTIFACT_WINDOW_MS",
		"LIVE_ARTIFACT_CAP",
		"artifactFilesOf",
		"artifactStampOf",
		"inlineGalleryReady",
		`${mergeCode}
		return merge;`,
	);
	const merge = fn(
		fakeDate,
		isTerminal,
		prune,
		seenRef,
		jobKey,
		() => {},
		artifactRef,
		(value) => {
			artifacts = value;
		},
		helpers.LIVE_ARTIFACT_WINDOW_MS,
		helpers.LIVE_ARTIFACT_CAP,
		helpers.artifactFilesOf,
		helpers.artifactStampOf,
		() => inlineReady,
	);
	merge(runs);
	return { artifacts, artifactRef };
}

const NOW = Date.UTC(2026, 10, 18, 9, 0, 0);
const job = (id, workflow, state, endedAt, files, label) => ({ promptId: id, workflow, state, endedAt, files, label });

/* 窗口内两抽：新在前 */
const two = runMerge(
	[
		job("j1", "qwen2.1", "done", NOW - 30_000, ["tmp/s/image/old.png"]),
		job("j2", "qwen2.1", "done", NOW - 5_000, ["tmp/s/image/new.png"]),
	],
	NOW,
);
eq(two.artifacts.length, 2, "merge: 窗口内两抽都进产物带");
eq(two.artifacts[0].files, ["tmp/s/image/new.png"], "merge: 新抽排在前面");
eq(two.artifacts[1].files, ["tmp/s/image/old.png"], "merge: 旧抽排在后面");
eq(two.artifacts[0].key, "j2|qwen2.1", "merge: 条目 key = jobKey（重放靠它去重）");
eq(two.artifacts[0].endedAt, NOW - 5_000, "merge: 条目记住自己的 endedAt");
eq(two.artifacts[0].workflow, "qwen2.1", "merge: 条目带 workflow 名");

/* 窗口外旧抽 / 失败抽 / 未来抽 / 无产物抽 一律出局 */
const gated = runMerge(
	[
		job("old", "qwen2.1", "done", NOW - (helpers.LIVE_ARTIFACT_WINDOW_MS + 60_000), ["tmp/s/image/ancient.png"]),
		job("bad", "qwen2.1", "error", NOW - 1_000, ["tmp/s/image/partial.png"]),
		job("future", "qwen2.1", "done", NOW + 120_000, ["tmp/s/image/from-future.png"]),
		job("empty", "qwen2.1", "done", NOW - 2_000, []),
		job("ok", "qwen2.1", "done", NOW - 3_000, ["tmp/s/image/good.png"]),
	],
	NOW,
);
eq(gated.artifacts.length, 1, "merge: 只有窗口内的成功抽出图（旧抽/失败抽/未来抽/无产物抽都出局）");
eq(gated.artifacts[0].key, "ok|qwen2.1", "merge: 活下来的正是那个窗口内成功抽");

/* 0.9.4 I-c（t4）：产物带尾巴复算。这里【故意写死字面量】而不是用 helpers.LIVE_ARTIFACT_WINDOW_MS，
   为的是把「SINGLE_BAND = 作业上限 15min + 10min 尾巴 = 25 分钟」这个验收档位本身钉住：
   24 分钟前落盘的抽仍进带、26 分钟前的出局。旧值 10 分钟时两条都在带外 ⇒ 跑完一次 15 分钟级作业、
   刷一次新就没图（这就是 §B-1 说的「跑完之后还在流动带里躺多久」，跟作业跑多久无关）。 */
const longRun = runMerge(
	[
		job("m24", "wan2.2", "done", NOW - 24 * 60_000, ["tmp/s/image/m24.png"]),
		job("m26", "wan2.2", "done", NOW - 26 * 60_000, ["tmp/s/image/m26.png"]),
	],
	NOW,
);
eq(longRun.artifacts.map((item) => item.files[0]), ["tmp/s/image/m24.png"], "0.9.4 I-c：endedAt 在 24 分钟前仍进带、26 分钟前出局（旧值 10 分钟时两条都被剪掉）");
eq(helpers.LIVE_ARTIFACT_WINDOW_MS, 25 * 60_000, "0.9.4 I-c 验收档位：产物带窗口 = SINGLE_BAND 25 分钟（= 作业等待上限 15min + 10min 尾巴；§F #R-3 裁定的单抽口径，不用 RUN_BAND，因为多抽各带自己的 endedAt）");

/* 快照重放不复活旧产物：同一份快照 merge 两次不会翻倍 */
const replay = runMerge(
	[job("j1", "qwen2.1", "done", NOW - 30_000, ["tmp/s/image/old.png"]), job("j2", "qwen2.1", "done", NOW - 5_000, ["tmp/s/image/new.png"])],
	NOW,
);
runMerge(
	[job("j1", "qwen2.1", "done", NOW - 30_000, ["tmp/s/image/old.png"]), job("j2", "qwen2.1", "done", NOW - 5_000, ["tmp/s/image/new.png"])],
	NOW,
);
eq(replay.artifacts.length, 2, "merge: 单趟快照的两抽（重放语义由 key 去重保证）");
{
	/* 同一个 Map 连做两趟（组件真实形态：artifactRef 是 useRef，跨快照存活） */
	const artifactRef = { current: new Map() };
	const seenRef = { current: new Map() };
	let artifacts = [];
	const merge = new Function(
		"Date",
		"isTerminal",
		"prune",
		"seenRef",
		"jobKey",
		"setJobs",
		"artifactRef",
		"setArtifacts",
		"LIVE_ARTIFACT_WINDOW_MS",
		"LIVE_ARTIFACT_CAP",
		"artifactFilesOf",
		"artifactStampOf",
		"inlineGalleryReady",
		`${mergeCode}
		return merge;`,
	)(
		{ now: () => NOW },
		isTerminal,
		prune,
		seenRef,
		jobKey,
		() => {},
		artifactRef,
		(value) => {
			artifacts = value;
		},
		helpers.LIVE_ARTIFACT_WINDOW_MS,
		helpers.LIVE_ARTIFACT_CAP,
		helpers.artifactFilesOf,
		helpers.artifactStampOf,
		() => true,
	);
	const snapshot = [job("j1", "qwen2.1", "done", NOW - 30_000, ["tmp/s/image/old.png"])];
	merge(snapshot);
	merge(snapshot);
	merge(snapshot);
	eq(artifactRef.current.size, 1, "merge: 同一抽被 SSE 快照重放三次，产物带里只有一份");
	eq(artifacts.length, 1, "merge: 重放不会把产物带撑大");
	merge([job("j1", "qwen2.1", "error", NOW - 20_000, [])]);
	eq(artifactRef.current.size, 1, "merge: 同一抽后来的 error 状态不会新增条目（key 相同）");
}

/* 上限截断：20 抽只留最新 16 */
const many = runMerge(
	Array.from({ length: 20 }, (_unused, index) => job(`m${index}`, "qwen2.1", "done", NOW - index * 1_000, [`tmp/s/image/m${index}.png`])),
	NOW,
);
eq(many.artifacts.length, helpers.LIVE_ARTIFACT_CAP, "merge: 20 抽按 CAP 截到 16");
eq(many.artifacts[0].key, "m0|qwen2.1", "merge: 截断留下的是最新那一抽");
eq(many.artifacts[15].key, "m15|qwen2.1", "merge: 丢掉的是最旧的 4 抽");

/* workflow 名缺失时的兜底链：workflow → label → "ComfyUI" */
const fallback = runMerge([job("l1", "", "done", NOW - 4_000, ["tmp/s/image/x.png"], "comfy_generate")], NOW);
eq(fallback.artifacts[0].workflow, "comfy_generate", "merge: 没 workflow 名就退到 label");

/* ---- 3) 窗格尺寸：tileBoxOf（t4 需求 11）--------------------------------------- */
eq(helpers.STRIP_TILE_H, 96, "STRIP_TILE_H = 96（strip 窗格固定高）");
eq(helpers.STRIP_W_MIN, 64, "STRIP_W_MIN = 64（strip 宽下限）");
eq(helpers.STRIP_W_MAX, 240, "STRIP_W_MAX = 240（strip 宽上限）");
eq(helpers.STRIP_FILES_PER_JOB, 8, "STRIP_FILES_PER_JOB = 8（每抽最多几个窗格，其余走 +n）");
eq(helpers.GALLERY_TILE_H, 132, "GALLERY_TILE_H = 132（回合尾画廊固定高）");
eq(helpers.GALLERY_W_MIN, 80, "GALLERY_W_MIN = 80（画廊宽下限）");
eq(helpers.GALLERY_W_MAX, 320, "GALLERY_W_MAX = 320（画廊宽上限）");

const stripBox = (w, h) => helpers.tileBoxOf(w, h, helpers.STRIP_TILE_H, helpers.STRIP_W_MIN, helpers.STRIP_W_MAX);
const galleryBox = (w, h) => helpers.tileBoxOf(w, h, helpers.GALLERY_TILE_H, helpers.GALLERY_W_MIN, helpers.GALLERY_W_MAX);
eq(stripBox(1920, 1080).width, "171px", "tileBoxOf: 16:9 横图 → 96×(16/9)=171px");
eq(stripBox(1920, 1080).height, "96px", "tileBoxOf: 高度永远是基准高");
eq(Object.keys(stripBox(1920, 1080)).sort(), ["height", "width"], "tileBoxOf 只回 width/height（多回的键会漏进 React style）");
eq(stripBox(1080, 1920).width, "64px", "tileBoxOf: 9:16 竖图算出 54px → clamp 到下限 64px");
eq(stripBox(4000, 1000).width, "240px", "tileBoxOf: 4:1 超宽全景算出 384px → clamp 到上限 240px");
eq(stripBox(undefined, undefined).width, "96px", "tileBoxOf: 尺寸未知按 1:1（宽＝高，不猜比例）");
eq(stripBox(0, 0).width, "96px", "tileBoxOf: 0×0 脏值也按 1:1");
eq(stripBox("1920", "1080").width, "171px", "tileBoxOf: 字符串宽高也吃（assetRow 有时给字符串）");
eq(galleryBox(1600, 900).width, "235px", "tileBoxOf: 画廊 132 高 + 16:9 → 235px");
eq(galleryBox(900, 1600).width, "80px", "tileBoxOf: 画廊竖图 clamp 到 80px");
eq(galleryBox(8000, 1000).width, "320px", "tileBoxOf: 画廊超宽 clamp 到 320px");
eq(galleryBox(null, null).height, "132px", "tileBoxOf: 画廊窗格高度固定 132");

/* ---- 4) 实时状态共享：全插件只有一条 SSE（t4 需求 11）--------------------------- */
const progressCode = braceBalance("function ComfyProgress(props) {", "ComfyProgress");
const galleryCode = sliceBetween("function ComfyTurnGallery(", "function ComfySettings() {"); // 0.7.0：签名多了 sendUser ⇒ 锚点收成前缀
eq([...source.matchAll(/new EventSource\(/g)].length, 1, "整个 client 只有一条 /comfyui/progress SSE（模块级 store 是唯一持有者）");
ok(source.includes("const subscribeLive = (listener, sessionId) => {"), "subscribeLive(listener, sessionId)：订阅入口在模块级 store，第二实参是消费者的会话（t2-A）");
ok(source.includes("const useLiveSnapshot = (sessionId) => {"), "useLiveSnapshot() 是组件侧唯一取数口");
ok(source.includes("liveFeedStarted"), "startLiveFeed 有 liveFeedStarted 幂等闩（重复订阅不重复拉 /comfyui/jobs、不重复挂 interval）");
ok(source.includes("if (liveSource !== null) return;"), "connectLiveFeed 有 liveSource 复用闩（不会两条 EventSource 并存）");
ok(progressCode.includes("useLiveSnapshot(") && !progressCode.includes("EventSource"), "ComfyProgress 只订阅 store，不再自己连 SSE");
ok(galleryCode.includes("useLiveSnapshot(sessionId)") && !galleryCode.includes("EventSource"), "ComfyTurnGallery 订阅同一份 store，并申报自己的会话（t2-A）");
ok(progressCode.includes("subscribeGalleryPosition") && galleryCode.includes("subscribeGalleryPosition"), "两个组件都订阅画廊位置：改设置立刻换位置，不用刷新");

/* ---- 5) strip 的渲染形态：水平单行流动 + 按分辨率 + dialog 下不出图（t4 需求 11）--- */
ok(progressCode.includes('const showTiles = position !== "dialog";'), "dialog 位置下 strip 侧 showTiles=false");
ok(progressCode.includes("if (jobs.length === 0 && tileSources.length === 0) return null;"), "dialog 且没有作业在跑时整个进度装饰条不渲染（跑完的产物只在回合尾出现一次）");
/* 0.5.0 内联画廊（t4）：窗格来源从两分支变三分支 —— strip 仍走产物带但要显式剔掉 retry（带现在
   收终态重抽），dialog 在内联画廊注册成功时一条都不出（图长在会话流里那一格），注册失败才退回
   0.4.x 的「dock 出在飞图」。三条各钉一遍，免得日后有人顺手把兜底删了。 */
ok(progressCode.includes('? artifacts.filter((artifact) => artifact.origin !== "retry")'), "0.5.0 strip：产物带里显式滤掉 origin=retry 那几条（带收进终态重抽是为内联画廊，strip 行为不能跟着变）");
const tileSourcesChain = progressCode.replace(/\s+/g, " ");
ok(tileSourcesChain.includes("inlineGalleryReady() === true ? [] : inFlightTileArtifacts(jobs)"), "0.5.0 dialog：内联画廊已注册 → dock 的窗格来源是空表（验收①：composer.dock 里不再有图片/视频窗格）；没注册才退回在飞那支");
ok(progressCode.includes(": inFlightTileArtifacts(jobs);"), "0.5.0 降级：内联画廊没挂上的宿主 → dock 退回 0.4.x 的在飞出图（画面上彻底没图比多一圈窗格更糟）");
ok(progressCode.includes("for (const artifact of tileSources) {") && !progressCode.includes("for (const artifact of artifacts) {"), "窗格只从 tileSources 造 —— dialog 永不遍历产物带（旧产物不会在 dock 重复出图）");
	ok(progressCode.includes('useLiveSnapshot(typeof props?.sessionId === "string" ? props.sessionId : "")') && galleryCode.includes("const live = useLiveSnapshot(sessionId);"), "dock 尽力申报会话（宿主给就申报），拿不到就留空串继承模块 scope；turnTail 上的画廊一定申报");
	ok(source.includes('inject: (sessionId) => (typeof sessionId === "string" && sessionId !== "" ? { layout, sessionId } : { layout })'), "t2-A：composer.dock 的注册把宿主给的 sessionId 转给组件，没给就原样注册（两条路都不清空实时行）");
ok(progressCode.includes("const rows = jobs.slice(0, 4).map"), "dialog 位置下进度 chip 行照旧渲染（只留进度）");
eq([...progressCode.matchAll(/flexWrap: "wrap"/g)].length, 1, "产物窗格只有一个 flex 容器：水平多行流动，不是每 job 一行");
ok(progressCode.includes("...tiles"), "所有 job 的窗格铺进同一个容器（跨 job 连续排）");
ok(!progressCode.includes("liveRows"), "旧的 per-job 行容器（liveRows）已删");
ok(!progressCode.includes('key: `live-${artifact.key}`'), "每抽一行的包裹结构绝迹");
ok(progressCode.includes("`+${rest}`"), "每抽超出上限的文件仍折叠成 +n");
ok(progressCode.includes("STRIP_FILES_PER_JOB"), "每抽窗格数走常量上限（8），不是硬编码");
ok(progressCode.includes("naturalWidth") && progressCode.includes("onLoad: (event) => noteDims(file, event.currentTarget)"), "SSE 不带宽高 → 从 img onLoad 的 naturalWidth/Height 补");
ok(progressCode.includes("tileBoxOf(known && known.width, known && known.height, STRIP_TILE_H, STRIP_W_MIN, STRIP_W_MAX)"), "窗格定宽按来图分辨率（高 96、clamp 64–240）");
ok(progressCode.includes('borderRadius: "8px"') && progressCode.includes('objectFit: "cover"'), "窗格圆角 8 + cover 裁切");
ok(!progressCode.includes('"56px"'), "旧的固定 56×56 方格绝迹");
ok(progressCode.includes("assetLightbox(preview"), "strip 窗格点开走公共灯箱（与画廊同一份行为）");
ok(progressCode.includes("${artifact.workflow} · ${fileBaseOf(file)}"), "workflow 名挪进窗格 title，不再占一整列");

/* ---- 6) t2：merge 归一作业归属（sessionId/turnId/origin）+ 0.5.0 重抽进产物带 ------ */
const attributed = runMerge(
	[
		{ promptId: "a1", workflow: "wf", state: "done", endedAt: NOW, files: ["tmp/s1/image/a1.png"], sessionId: "s1", turnId: 3, origin: "tool", callId: "call-1", toolName: "comfy_generate", startedAt: NOW - 9_000, attempt: { index: 1, total: 3 } },
		{ promptId: "a2", workflow: "wf", state: "done", endedAt: NOW - 1000, files: ["tmp/s1/image/a2.png"], sessionId: "s1", turnId: "3", origin: "retry", startedAt: NOW - 8_000, attempt: { index: 2, total: 4 } },
		{ promptId: "a3", workflow: "wf", state: "running", endedAt: 0, files: ["tmp/s1/image/a3-1.png"], session: "s1", origin: "tool" },
		{ promptId: "a4", workflow: "wf", state: "done", endedAt: NOW - 2000, files: ["tmp/s2/image/a4.png"], sessionId: "s2", origin: "tool" },
		{ promptId: "a5", workflow: "wf", state: "done", endedAt: NOW - 3000, files: ["tmp/legacy/image/a5.png"] },
	],
	NOW,
);
/* 0.5.0 内联画廊（t4）改了这条老语义：终态重抽作业现在【进】产物带。理由——作业表只活 KEEP_DONE_MS
   （6 秒），重抽那一轮跑完就连同它的 turnId/origin 一起被 prune 掉，会话流里那一轮的重抽画廊当场
   散架，只剩一张回执文本（真机截图②要的就是那一轮有自己的画廊）。产物带这条记录有 25 分钟窗口（0.9.4 I-c 前是 10 分钟），
   就是重抽那一轮的存档。「别串到别的界面」从入站一刀切挪到消费端按 origin 显式过滤：strip 实时带与
   回合尾未归档行各自跳过 retry（下面 renderProgress 与 gallery 套件分别钉）。 */
eq(attributed.artifacts.length, 4, "0.5.0：终态重抽也进产物带（内联重抽画廊在作业被 prune 之后还要能画那一轮）");
ok(attributed.artifacts.some((item) => item.key === "a2|wf"), "0.5.0：重抽那一抽现在留在带里（带 origin=retry，由消费端过滤）");
eq(attributed.artifacts.find((item) => item.key === "a2|wf")?.origin, "retry", "0.5.0：条目上的 origin 原样保留 —— 消费端靠它过滤，不是靠 merge 删");
eq(attributed.artifacts.find((item) => item.key === "a2|wf")?.turnId, "3", "0.5.0：重抽条目的 turnId 就是按重抽那一刻的回合（内联画廊按它归轮）");
/* 降级路：内联画廊没注册成功（宿主拿不到 uiConversation 之类）→ 退回 0.4.x 的入站一刀切，
   retry 不进带，strip 与回合尾的旧行为一字不差。（放在下面 prunedIn 那两条之后 —— 这个 harness 的
   prune 桩会把最后一次调用的作业表记在 prunedIn 上，插在中间会把上一次的覆盖掉。） */
/* 内联画廊的归属键：作业被 prune 之后，带里这条就是它的全部身份。 */
const stampedAttrs = attributed.artifacts.find((item) => item.key === "a1|wf");
eq([stampedAttrs?.callId, stampedAttrs?.toolName, stampedAttrs?.total, stampedAttrs?.index], ["call-1", "comfy_generate", 3, 1], "0.5.0：条目带 callId/toolName/attempt.total（内联画廊按 callId 归卡、按 total 铺占位格）");
eq(stampedAttrs?.startedAt, NOW - 9_000, "0.5.0：条目带 startedAt —— 重抽轮按时间聚类要有先后锚点");
const legacyAttrs = attributed.artifacts.find((item) => item.key === "a5|wf");
eq([legacyAttrs?.callId, legacyAttrs?.toolName, legacyAttrs?.total, legacyAttrs?.startedAt], ["", "", 0, 0], "0.5.0：旧服务端没这些字段 → 空串/0，不编造（内联画廊据此退回时间带兜底）");
eq(attributed.artifacts[0].sessionId, "s1", "merge: 产物条目带上自己的会话（回合尾画廊按它判归属）");
eq(attributed.artifacts[0].turnId, "3", "merge: 数字 turnId 归一成字符串（宿主 turn 是数字，直跑重抽 POST 的是字符串）");
eq(attributed.artifacts.find((item) => item.key === "a5|wf")?.turnId, "", "merge: 旧服务端没有归属字段 → 空串，下游按「未知」放行，不当成别人会话的");
eq(prunedIn.find((item) => item.promptId === "a3")?.sessionId, "s1", "merge: 旧字段名 job.session 也认，并归一成 sessionId");
eq(prunedIn.find((item) => item.promptId === "a4")?.sessionId, "s2", "merge: 别的会话的作业仍留在作业表里 —— 会话过滤发生在快照层，入站不扔（切回会话才能当场恢复）");
eq(prunedIn.find((item) => item.promptId === "a2")?.origin, "retry", "merge: 重抽作业本身留在作业表里（进度装饰条要显示重抽的进度）");
const degraded = runMerge(
	[
		{ promptId: "a1", workflow: "wf", state: "done", endedAt: NOW, files: ["tmp/s1/image/a1.png"], sessionId: "s1", origin: "tool" },
		{ promptId: "a2", workflow: "wf", state: "done", endedAt: NOW - 1000, files: ["tmp/s1/image/a2.png"], sessionId: "s1", turnId: "3", origin: "retry" },
	],
	NOW,
	false,
);
eq(degraded.artifacts.length, 1, "降级：内联画廊未注册 → merge 照旧把 retry 挡在产物带外（0.4.x 语义完整保留）");
eq(degraded.artifacts[0]?.key, "a1|wf", "降级：挡掉的正是重抽那一抽，普通那一抽照常进带");

/* ---- 7) t2-A：会话隔离（真 store 代码：merge → liveScopedFor → subscribeLive） ---- */
const storeCode = sliceBetween("const liveSubscribers = new Map();", "灯箱：实时产物带与回合尾画廊共用同一份 markup");
ok(storeCode.includes("let liveSessionScope"), "store 里有 liveSessionScope：当前会话的落点");
ok(storeCode.includes("listener(liveScopedFor(sessionId))"), "publishLive 按每个订阅者自己的会话发快照（一份 SSE，多个会话视图）");
ok(storeCode.includes("liveSubscribers.set(listener, typeof sessionId === \"string\" ? sessionId : \"\")"), "订阅时把消费者的会话记进 liveSubscribers（Map：listener → sessionId）");

function makeStore() {
	const fn = new Function(
		"liveScopeMatches",
		"artifactFilesOf",
		"artifactStampOf",
		"isTerminal",
		"jobKey",
		"prune",
		"LIVE_ARTIFACT_WINDOW_MS",
		"LIVE_ARTIFACT_CAP",
		"RESYNC_MS",
		"Date",
		"React",
		"fetch",
		"setInterval",
		"setTimeout",
		"EventSource",
		`${storeCode}
		return { merge, liveSnapshot, liveScopedFor, claimLiveScope, subscribeLive, publishLive };`,
	);
	return fn(
		helpers.liveScopeMatches,
		helpers.artifactFilesOf,
		helpers.artifactStampOf,
		isTerminal,
		jobKey,
		prune,
		helpers.LIVE_ARTIFACT_WINDOW_MS,
		helpers.LIVE_ARTIFACT_CAP,
		8000,
		{ now: () => NOW },
		{ useState: (init) => [typeof init === "function" ? init() : init, () => {}], useEffect: () => {} },
		() => Promise.resolve({ ok: false }),
		() => 0,
		() => 0,
		function FakeEventSource() {
			this.close = () => {};
		},
	);
}

const liveJob = (promptId, state, sessionId, origin, files, ago) => ({
	promptId,
	workflow: "wf",
	state,
	endedAt: NOW - ago,
	files,
	sessionId,
	turnId: "",
	origin,
});
const store = makeStore();
store.merge([
	liveJob("own", "done", "sess-a", "tool", ["tmp/a/image/own.png"], 1000),
	liveJob("other", "done", "sess-b", "tool", ["tmp/b/image/other.png"], 2000),
	liveJob("legacy", "done", "", "", ["tmp/legacy/image/old.png"], 3000),
]);
eq(store.liveSnapshot().jobs.length, 3, "没有消费者申报会话（旧宿主 / 旧服务端）→ 全部放行：这就是降级，不藏任何东西");
eq(store.liveSnapshot().artifacts.length, 3, "降级同样不藏产物带条目");
const offA = store.subscribeLive(() => {}, "sess-a");
eq(store.liveSnapshot().jobs.map((item) => item.promptId), ["own", "legacy"], "申报 sess-a：别的会话的作业不进快照；缺 sessionId 的作业仍放行（旧服务端降级）");
eq(store.liveSnapshot().artifacts.map((item) => item.key), ["own|wf", "legacy|wf"], "产物条目同样按会话过滤（0.9.4 起产物带是 25 分钟窗，别的会话那条一样藏得掉）");
offA();
eq(store.liveSnapshot().jobs.length, 2, "退订不撤销会话申报：切走一个组件不会闪回未过滤的快照");
store.subscribeLive(() => {}, "sess-b");
eq(store.liveSnapshot().jobs.map((item) => item.promptId), ["other", "legacy"], "切会话＝后申报者成为当前会话：旧会话的「临时」图当场消失");
store.subscribeLive(() => {}, "sess-a");
eq(store.liveSnapshot().jobs.map((item) => item.promptId), ["own", "legacy"], "切回原会话当场恢复：raw 队列原样保留，不用等下一帧 SSE");
const seenA = [];
const seenB = [];
store.subscribeLive((snapshot) => seenA.push(snapshot), "sess-a");
store.subscribeLive((snapshot) => seenB.push(snapshot), "sess-b");
ok(seenA[0].jobs.every((item) => item.sessionId !== "sess-b"), "订阅者 A 的视图里没有 sess-b 的作业");
ok(seenB[0].jobs.some((item) => item.promptId === "other"), "同一时刻订阅者 B 拿到的是自己会话的视图（同一条 SSE 喂两个视图）");

/* ---- 8) t2-C：dialog 生成中由 dock 逐张出图（单元 + 真组件渲染） ----------------- */
const inflight = helpers.inFlightTileArtifacts;
eq(inflight([{ promptId: "p1", state: "running", startedAt: 10, files: ["tmp/s/image/one.png"] }]).length, 1, "inFlightTileArtifacts: 在飞作业已落盘的文件进 dock 窗格（生成中可见）");
eq(inflight([{ promptId: "p1", state: "running", startedAt: 10, files: ["a.png", "b.png", "c.png"] }])[0]?.files?.length, 3, "inFlightTileArtifacts: 落几张出几张（逐张，不是等整批）");
eq(inflight([{ promptId: "p1", state: "running", startedAt: 10, files: ["a.png"] }])[0]?.key, "inflight|p1", "inFlightTileArtifacts: key 带 inflight 前缀（不与产物带条目撞 React key）");
eq(inflight([{ promptId: "p1", state: "done", files: ["a.png"] }]).length, 0, "inFlightTileArtifacts: done 作业不出窗格 —— 跑完 dock 让位给回合尾画廊");
eq(inflight([{ promptId: "p1", state: "error", files: ["a.png"] }]).length, 0, "inFlightTileArtifacts: error 不出窗格");
eq(inflight([{ promptId: "p1", state: "canceled", files: ["a.png"] }]).length, 0, "inFlightTileArtifacts: canceled 不出窗格");
eq(inflight([{ promptId: "p1", state: "running", files: [] }]).length, 0, "inFlightTileArtifacts: 一张都没落地 → 不造空窗格");
eq(inflight([{ promptId: "p1", state: "running", origin: "retry", files: ["a.png"] }]).length, 1, "在飞的重抽照样出窗格：回执卡要跑完才有，跑着时 dock 是唯一出口");
eq(inflight([{ label: "图生视频", state: "running", files: ["a.mp4"] }])[0]?.workflow, "图生视频", "inFlightTileArtifacts: 没有 workflow 时用 label 兜窗格 title");
eq(inflight([null, undefined, "x", {}]).length, 0, "inFlightTileArtifacts: 脏条目不吃");

let dockScope = null;
function renderProgress({ position, jobs, artifacts, sessionId, inlineReady = true }) {
	const slots = [];
	let slot = 0;
	const React = {
		useState: (init) => {
			const index = slot;
			slot += 1;
			if (!(index in slots)) slots[index] = typeof init === "function" ? init() : init;
			return [slots[index], () => {}];
		},
		useEffect: () => {},
	};
	const fn = new Function(
		"React",
		"useLiveSnapshot",
		"getGalleryPosition",
		"subscribeGalleryPosition",
		"inFlightTileArtifacts",
		"tileSlotsOf",
		"tileBoxOf",
		"STRIP_TILE_H",
		"STRIP_W_MIN",
		"STRIP_W_MAX",
		"STRIP_FILES_PER_JOB",
		"IMAGE_EXT_RE",
		"VIDEO_EXT_RE",
		"AUDIO_EXT_RE",
		"fileBaseOf",
		"fileIconOf",
		"KIND_MEDIA_ICON",
		"buttonStyle",
		"percentOf",
		"jobKey",
		"assetLightbox",
		// 0.8.0：dock 那一格的 img 也走 helper（assetRawSrcOf）——dock 的数据源是 SSE 的 files 列表，
		// 只有路径没有资产行，所以拿不到副本事实、按契约回退原图；但地址不许再自己拼。
		"assetRawSrcOf",
		"inlineGalleryReady",
		"h",
		`${progressCode}
		return ComfyProgress;`,
	);
	const component = fn(
		React,
		(scope) => {
			dockScope = scope === undefined ? "" : scope;
			return { jobs, artifacts };
		},
		() => position,
		() => () => {},
		inflight,
		helpers.tileSlotsOf,
		helpers.tileBoxOf,
		helpers.STRIP_TILE_H,
		helpers.STRIP_W_MIN,
		helpers.STRIP_W_MAX,
		helpers.STRIP_FILES_PER_JOB,
		helpers.IMAGE_EXT_RE,
		helpers.VIDEO_EXT_RE,
		helpers.AUDIO_EXT_RE,
		helpers.fileBaseOf,
		helpers.fileIconOf,
		{ image: "🖼 ", video: "🎬 ", audio: "🔊 " },
		{},
		(job) => (job.max > 0 ? Math.round((job.value / job.max) * 100) : 0),
		(job) => `${job.promptId || job.id}|${job.workflow}`,
		() => null,
		helpers.assetRawSrcOf,
		() => inlineReady,
		(type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
	);
	return component(typeof sessionId === "string" && sessionId !== "" ? { layout: "below", sessionId } : { layout: "below" });
}

const tilesOf = (root) => {
	if (!root) return [];
	const found = [];
	const walk = (node) => {
		if (!node || typeof node !== "object") return;
		if (node.props && node.props.key === "live-tiles") found.push(node);
		for (const child of node.children || []) walk(child);
	};
	walk(root);
	if (found.length === 0) return [];
	return found[0].children.filter((child) => child && typeof child === "object");
};

const runningJob = { promptId: "d1", workflow: "wf", state: "running", startedAt: NOW - 2000, value: 1, max: 4, files: ["tmp/s/image/one.png", "tmp/s/image/two.png"] };
const bandOnly = [{ key: "d1|wf", endedAt: NOW, workflow: "wf", sessionId: "sess-a", turnId: "", files: ["tmp/s/image/one.png", "tmp/s/image/two.png", "tmp/s/image/three.png"] }];
/* 0.5.0（t4）默认 inlineReady=true：dialog 位置下 composer dock 一条窗格都不出，图长在会话流那一格
   内联画廊里（验收①）。原来那三条「dialog 生成中 dock 逐张出图」现在钉的是注册失败的回退路
   （inlineReady:false），语义是「宿主没给能力时退回 0.4.x」，不是 dialog 的正常形态。 */
const dialogInline = renderProgress({ position: "dialog", jobs: [runningJob], artifacts: [] });
eq(tilesOf(dialogInline).length, 0, "0.5.0 验收①：dialog + 内联画廊在位 → composer dock 里一条产物窗格都没有（只剩进度/状态行）");
ok(dialogInline !== null, "0.5.0：dock 只是不出窗格，装饰条本身还在（进度/状态行照旧，用户仍然看得见跑到第几张）");
const dialogRunning = renderProgress({ position: "dialog", jobs: [runningJob], artifacts: [], inlineReady: false });
eq(tilesOf(dialogRunning).length, 2, "0.5.0 降级：内联画廊没挂上的宿主 → dialog 生成中仍由 dock 逐张出图（两张已落盘＝两个窗格，不能彻底没图）");
ok(tilesOf(dialogRunning).every((tile) => tile.type === "img"), "0.5.0 降级：兜底窗格是真 <img>，不是占位文字");
ok(String(tilesOf(dialogRunning)[0]?.props?.src ?? "").startsWith("/comfyui/assets/raw?path="), "窗格直连资产 raw 端点：显示的就是那张已落盘的文件");
const dialogFinished = renderProgress({ position: "dialog", jobs: [{ ...runningJob, state: "done", endedAt: NOW }], artifacts: bandOnly });
eq(tilesOf(dialogFinished).length, 0, "run 结束后 dock 不再显示这些产物（会话流那一格/回合尾接管，产物只出现一次）");
const stripFinished = renderProgress({ position: "strip", jobs: [], artifacts: bandOnly });
eq(tilesOf(stripFinished).length, 3, "strip 语义不变：没有作业、只有产物带时照常出窗格");
/* 0.5.0：产物带现在收终态重抽（给内联重抽画廊存档），strip 必须在消费端把 retry 那几条滤掉。 */
const stripRetryBand = renderProgress({
	position: "strip",
	jobs: [],
	artifacts: [
		{ key: "r1|wf", endedAt: NOW, workflow: "wf", sessionId: "sess-a", turnId: "3", origin: "retry", callId: "", toolName: "", files: ["tmp/s/image/retry.png"] },
		...bandOnly,
	],
});
eq(tilesOf(stripRetryBand).length, 3, "0.5.0：strip 实时带把 origin=retry 那几条滤掉（上一轮重抽的图不会又冒到输入框上方）");
eq(tilesOf(stripRetryBand).map((tile) => String(tile.props?.src ?? "")).some((src) => src.includes("retry.png")), false, "0.5.0：被滤掉的正是重抽那张文件");
const stripRunning = renderProgress({ position: "strip", jobs: [runningJob], artifacts: [] });
eq(tilesOf(stripRunning).length, 0, "strip 语义不变：生成中不出窗格（只留进度 chip 行）");
eq(renderProgress({ position: "dialog", jobs: [], artifacts: bandOnly }), null, "dialog 且没有作业在跑 → 整个装饰条不渲染（旧语义，产物只在回合尾出现）");
eq(renderProgress({ position: "strip", jobs: [], artifacts: [] }), null, "strip 且什么都没有 → 不渲染");
renderProgress({ position: "dialog", jobs: [runningJob], artifacts: [], sessionId: "sess-a" });
eq(dockScope, "sess-a", "t2-A：宿主把 sessionId 递进 composer.dock 的 inject → dock 也申报会话（新会话里不会看见别的会话在飞的窗格）");
renderProgress({ position: "dialog", jobs: [runningJob], artifacts: [] });
eq(dockScope, "", "t2-A 降级：宿主没给 sessionId（该槽形态未在真机证实）→ dock 不申报，继承模块 scope；两条路都不清空实时行");

/* ---- 9) t6-C：dialog 按 attempt.total 铺占位格，已落盘的原位替换 ------------------ */
const attemptTotalOf = helpers.attemptTotalOf;
eq(attemptTotalOf({ attempt: { index: 1, total: 4 } }), 4, "t6-C：attempt.total 就是本轮张数（服务端 t5 挂在 bus 作业上的字段）");
eq([attemptTotalOf({}), attemptTotalOf(null), attemptTotalOf({ attempt: null }), attemptTotalOf({ attempt: { total: "x" } }), attemptTotalOf({ attempt: { total: -3 } })], [0, 0, 0, 0, 0], "t6-C：缺字段/脏值 → 0（旧服务端降级：不猜张数，也就一张占位都不铺）");
eq(attemptTotalOf({ attempt: { total: 999 } }), helpers.PLACEHOLDER_MAX, "t6-C：离谱的 total 被 PLACEHOLDER_MAX 兜住（不能把 dock 撑成几百格，多出来的走行末 +n）");
const slotsOf = helpers.tileSlotsOf;
eq(slotsOf({ files: ["a.png", "b.png"] }, false).map((slot) => slot.file), ["a.png", "b.png"], "t6-C：strip（withPlaceholders=false）的格子清单＝已落盘那几张，一个占位都不加");
eq(slotsOf({ files: ["a.png"], total: 3 }, true).map((slot) => `${slot.index}:${slot.file === null ? "·" : slot.file}`), ["1:a.png", "2:·", "3:·"], "t6-C：dialog 按 total 补足格子，已落盘那张就在第 1 格（files[i] 与 attempt.index 同号 ⇒ 原位替换）");
eq(slotsOf({ files: ["a.png", "b.png", "c.png"], total: 2 }, true).length, 3, "t6-C：total 比已落盘数小也不能少格（字段丢了不能把已经出来的图藏起来）");
eq(slotsOf({ files: ["a.png"] }, true).length, 1, "t6-C：没有 total（旧服务端）→ 只出已落盘那一张，降级不铺");
eq(slotsOf(null, true).length, 0, "t6-C：脏 artifact 不吃");
eq(inflight([{ promptId: "p9", state: "running", startedAt: 10, files: [], attempt: { index: 0, total: 4 } }])[0]?.total, 4, "t6-C：一张都没落盘但报了张数 → 照样出条目（这批格子全是占位格）");
eq(inflight([{ promptId: "p9", state: "running", startedAt: 10, files: ["a.png"], attempt: { index: 1, total: 4 } }])[0]?.total, 4, "t6-C：total 随条目带走，dock 才知道要补几格");
eq(inflight([{ promptId: "p9", state: "running", startedAt: 10, files: [], attempt: { index: 0, total: 0 } }]).length, 0, "t6-C：既没落盘也没张数 → 不造空条目（t2 的老语义保留）");
ok(progressCode.includes("tileSlotsOf(artifact, !showTiles)"), "t6-C：占位格只在 dialog 那侧打开（strip 传 false）—— 同一段渲染、两种格子清单，strip 行为不变");
ok(progressCode.includes("if (slot.file === null)") && progressCode.includes('"生成中"'), "t6-C：占位格分支在，画的文案就是「生成中」");
ok(!progressCode.includes("for (const file of artifact.files)"), "t6-C：窗格只有一条渲染路径（都过 tileSlotsOf），没有绕过它的第二条循环");

const attemptJob = { promptId: "d9", workflow: "wf", state: "running", startedAt: NOW - 1500, value: 1, max: 4, files: ["tmp/s/image/one.png"], attempt: { index: 1, total: 4 } };
/* 0.5.0：dialog 正常形态下 dock 不出窗格，这套「按 attempt.total 铺占位格」的渲染只在注册失败的兜底
   路里跑（inlineReady:false）。同一套格子语义在会话流那一格由 tileSlotsOf 复用，那边由
   tests/verify-inline-gallery.mjs 钉（占位格被产物原位替换）。 */
const dockFallback = (opts) => renderProgress({ ...opts, inlineReady: false });
const attemptTiles = tilesOf(dockFallback({ position: "dialog", jobs: [attemptJob], artifacts: [] }));
eq(attemptTiles.length, 4, "t6-C 兜底路：dialog 生成中就看得见格数 —— 本轮 4 张先铺 4 格（真机反馈①「结束才蹦出 4 张」）");
eq(attemptTiles.filter((tile) => tile.type === "img").length, 1, "t6-C 兜底路：已落盘那一张是真 <img>，不是占位");
eq(attemptTiles.filter((tile) => tile.type === "div" && tile.children.flat(Infinity).join("").includes("生成中")).length, 3, "t6-C 兜底路：其余三格是灰底「生成中」占位格");
eq(attemptTiles.map((tile) => String(tile.props?.key ?? "")), ["inflight|d9|tmp/s/image/one.png", "inflight|d9|pending|2", "inflight|d9|pending|3", "inflight|d9|pending|4"], "t6-C 兜底路：落盘那张占第 1 格、占位格按序号跟在后面 —— 逐张落盘就是原位替换，已出的格子不会换位跳动");
eq(tilesOf(renderProgress({ position: "dialog", jobs: [attemptJob], artifacts: [] })).length, 0, "0.5.0 验收②：dialog + 内联画廊在位 → dock 一条占位格也不铺（占位格长在会话流那一格，见 verify-inline-gallery）");
eq(tilesOf(renderProgress({ position: "strip", jobs: [attemptJob], artifacts: [] })).length, 0, "t6-C：strip 位置不铺占位格（生成中仍只有进度 chip 行，strip 行为不变）");
eq(tilesOf(renderProgress({ position: "dialog", jobs: [{ ...attemptJob, state: "done", endedAt: NOW }], artifacts: bandOnly })).length, 0, "t6-C：作业终态后占位格连同已出那几张一起消失，交回合尾画廊");
eq(tilesOf(dockFallback({ position: "dialog", jobs: [{ ...attemptJob, files: ["tmp/s/image/a.png", "tmp/s/image/b.png", "tmp/s/image/c.png", "tmp/s/image/d.png"] }] })).filter((tile) => tile.type === "div").length, 0, "t6-C 兜底路：四张都落了盘 → 占位格一张不剩");

console.log(`live_strip_fixture: ${passed} passed, ${failures.length} failed`);
for (const failure of failures) console.error(`FAIL: ${failure}`);
if (failures.length > 0) process.exit(1);
console.log(`ALL PASS — ${passed} checks, client/index.js live-draw strip（单条 SSE 共享 store + 按分辨率窗格 + 水平流动 + 画廊位置）`);
