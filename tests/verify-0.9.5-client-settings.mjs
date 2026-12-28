/* verify-0.9.5-client-settings.mjs — 0.9.5 #20 客户端那一半 + #8 fitLock useMemo 的离线判据（t5，队长裁的落点）
   判据全部离线：不发真实 HTTP、不开浏览器。两条腿：
   ① 把 client/index.js 里 0.9.5 #20 那一块（banner → GeneralPanel 之前）原样切出来，用假 React / 假 h /
      假 window.fetch 真实跑一遍两行组件；fetch 背后接的是【真的 lib/settings.js store】，
      所以「GET 回读一致」「越界被拒」「400 载荷 { error: 中文 }」都是服务端真实语义，不是我编的桩。
   ② 把 #8 的锁块（boardKey → geom）连同【真的】outpaintFrameGeomOf / outpaintFitOf / outpaintNumOf 切出来，
      用带依赖数组语义的假 useMemo 驱动，钉「同一张图换参数不重锁 / 换图重锁 / 复位重锁」。
   另有一组「与 lib/settings.js 现读常量逐一对账」的红钉：服务端那扇窗挪了而客户端镜像没跟上 ⇒ 这里翻红。
   注意本套件【不】断 client/index.js 的产品哈希（房屋规则禁止新增产品 sha 断言）。 */

import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const CLIENT = path.join(ROOT, "client", "index.js");

let checks = 0;
let failed = 0;
const ok = (cond, what) => {
	checks += 1;
	if (cond !== true) {
		failed += 1;
		console.log(`  FAIL ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what}（期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}）`);
const has = (haystack, needle, what) => ok(String(haystack).includes(needle), `${what}（缺片段 ${JSON.stringify(needle)}）`);
const countOf = (haystack, needle) => String(haystack).split(needle).length - 1;

const src = readFileSync(CLIENT, "utf8");

/* ---------- 切片工具：按标记切，标记找不到就当场炸（判据不能静默退化） ---------- */
const sliceBetween = (from, to, what, { includeEnd = false } = {}) => {
	const a = src.indexOf(from);
	if (a < 0) throw new Error(`切片标记缺失（起点）：${what} :: ${JSON.stringify(from)}`);
	const b = src.indexOf(to, a + from.length);
	if (b < 0) throw new Error(`切片标记缺失（终点）：${what} :: ${JSON.stringify(to)}`);
	return src.slice(a, includeEnd ? b + to.length : b);
};
// 取「从标记开始，到下一处 \n\t\t};」的完整函数体（客户端工厂内的模块级箭头函数都是这个收尾形状）
const sliceFn = (marker, what) => {
	const a = src.indexOf(marker);
	if (a < 0) throw new Error(`函数标记缺失：${what} :: ${JSON.stringify(marker)}`);
	const end = src.indexOf("\n\t\t};", a);
	if (end < 0) throw new Error(`函数收尾找不到：${what}`);
	return src.slice(a, end + 5);
};

/* ================= §A 结构钉：两处挂载 + 单一真源 + 不自造数值 ================= */
console.log("— §A 面板块的结构钉（两处挂载 / 单一真源 / 零算术）—");
const BAND_BANNER = "/* ---- 0.9.5 #20（用户 m00001）：通用设置里的【两档作业时间窗】";
const BAND_END = "\n\t\tfunction GeneralPanel({ state, save, changePosition, changeGalleryPosition, changeSaveCopies }) {";
const bandSlice = sliceBetween(BAND_BANNER, BAND_END, "0.9.5 #20 面板块");
ok(bandSlice.length > 3000, "§A1 面板块切得出且够长（切到的就是那一整节）");
eq(countOf(src, BAND_BANNER), 1, "§A2 面板块 banner 只出现一次（没有第二处实现）");
eq(countOf(src, 'const TIMEOUT_BAND_KEYS = { image: "imageTimeoutMin", video: "videoTimeoutMin" };'), 1, "§A3 两枚键名的表只有一处（单一真源）");
eq(countOf(src, "imageTimeoutMin"), 1, "§A4 imageTimeoutMin 字面量在全文件只出现一次（别处再写一遍就是第二个真源）");
eq(countOf(src, "videoTimeoutMin"), 1, "§A5 videoTimeoutMin 同上");
eq(countOf(src, '"settings.general.item"'), 1, "§A6 槽 key 字面量只有一处（具名常量 SETTINGS_GENERAL_ITEM_SLOT 承接）");
has(bandSlice, 'const SETTINGS_GENERAL_ITEM_SLOT = "settings.general.item";', "§A7 槽 key 走具名常量");
eq(countOf(src, '"comfyui.timeout.image"'), 1, "§A8 槽 id comfyui.timeout.image 恰一处");
eq(countOf(src, '"comfyui.timeout.video"'), 1, "§A9 槽 id comfyui.timeout.video 恰一处");
ok(!/id:\s*"(locale|ui-theme|ui-conversation)"/.test(src), "§A10 不复用出厂那几枚 id（复用就是把宿主那一格顶掉）");
eq(countOf(src, "h(ComfyTimeoutImageRow),"), 1, "§A11 设置卡「通用」分页里挂了图片档行（兜底路径）");
eq(countOf(src, "h(ComfyTimeoutVideoRow),"), 1, "§A12 同上，视频档行");
eq(countOf(src, "registerComfyuiTimeoutRows(slots)"), 1, "§A13 apply() 里接了槽注册（恰一次）");
has(src, 'ctx.effect(() => registerComfyuiTimeoutRows(slots), "comfyui: general-settings timeout band rows");', "§A14 注册走 ctx.effect（卸载时撤销，和别的注入同一形状）");
// 客户端不重复档位的算术（与 tests/verify-0.9.5-timeout-window.mjs §L 同一口径，这里是本套件自己的判据）
eq(countOf(bandSlice, "MINUTE_MS"), 0, "§A15 面板块不引用服务端的 MINUTE_MS（毫秒换算只在服务端一处）");
eq(countOf(bandSlice, "* 60"), 0, "§A16 面板块不做 * 60 之类的分钟→毫秒换算");
for (const ms of ["60000", "60_000", "900000", "900_000", "2700000", "2_700_000", "36000000", "36_000_000", "300_000", "1_500_000"]) {
	eq(countOf(bandSlice, ms), 0, `§A17 面板块不出现毫秒字面量 ${ms}`);
}
ok(!/(^|[^\d.])15([^\d.]|$)/.test(bandSlice) && !/(^|[^\d.])45([^\d.]|$)/.test(bandSlice), "§A18 面板块不复制 15 / 45 那两枚默认分钟数（默认值只从信封读）");
ok(!/max\s*\(|\/\s*3\b|jobTailWindowMs|JOB_TAIL/.test(bandSlice), "§A19 面板块不复述服务端尾窗算术（尾窗是 lib/runtime.js 的事实）");
/* §A20 原写法是 `!has(bandSlice, "timeoutMs") || countOf(...) === 0`：has() 没有返回值，
   所以 `!has(...)` 永远为真 ⇒ 那一枚【恒真】，从来没钉过任何东西（本轮发现并就地修好，
   判据意图不变：那一块切片不碰老参数）。改成按具名常量数，因为面板里要用到老键的
   只剩上面 0.9.6 #4 那一节，它不在 bandSlice 里。 */
eq(countOf(bandSlice, "TIMEOUT_LEGACY_KEY"), 0, "§A20 两档那一块不引用老的覆盖键（老参数归 0.9.6 #4 那一节管）");
// 文案自足：label / 单位 / 写路径都在行内；hint 里一个数字都没有；不给假承诺
has(bandSlice, 'image: "作业时间窗 · 图片档（生图 / 编辑 / 扩图 / 语音，单位：分钟）"', "§A21 图片档 label 自带「单位：分钟」（ownerProps 空，label 得自己画）");
has(bandSlice, 'video: "作业时间窗 · 视频档（生视频，单位：分钟）"', "§A22 视频档 label 同上");
const hintImage = bandSlice.slice(bandSlice.indexOf('image: "一发超过这一档'), bandSlice.indexOf('video: "视频动辄十几分钟'));
const hintVideo = bandSlice.slice(bandSlice.indexOf('video: "视频动辄十几分钟'), bandSlice.indexOf('};', bandSlice.indexOf('video: "视频动辄十几分钟')));
ok(!/[0-9]/.test(hintImage), "§A23 图片档 hint 零数字（写了数字就是第二个真源）");
ok(!/[0-9]/.test(hintVideo), "§A24 视频档 hint 零数字");
ok(!/需要重启|重启后生效|重启一次才/.test(bandSlice), "§A25 文案不写「重启生效」那种假承诺");
has(bandSlice, "下一次提交就按", "§A26 保存回执写「下一次提交」生效（服务端每次提交现读）");
// 五枚窗字面量没动（docs/0.9.5-window-family.md 的清单）。
// 注：那份文档把第一枚写成 `1_500_000`，现势其实写 `25 * 60 * 1000`（同值不同写法，0.9.4 前就这样），
// 所以这里按【现势写法】钉；7_320_000 全文出现 8 处 = 四枚声明 + 四处引用，改前改后同数（HEAD 也是 8）。
for (const win of ["const LIVE_ARTIFACT_WINDOW_MS = 25 * 60 * 1000;", "const INLINE_SCOPE_OPEN_MS = 7_320_000;", "const GALLERY_WINDOW_AFTER_MS = 7_320_000;", "const LIVE_NO_ANCHOR_SPAN_MS = 7_320_000;", "const GALLERY_FALLBACK_BEFORE_MS = 7_320_000;"]) {
	eq(countOf(src, win), 1, `§A27 窗字面量未动：${win}`);
}
eq(countOf(src, "7_320_000"), 8, "§A28 7_320_000 仍是八处（四枚声明 + 四处引用，与 HEAD 同数：没有新增，也没被档位文案抄走）");
eq(countOf(bandSlice, "7_320_000"), 0, "§A29 新块里一个窗字面量都没有");

/* ================= §B 与真源对账（现读 lib/settings.js） ================= */
console.log("— §B 与 lib/settings.js 现读常量逐一对账 —");
const S = await import(pathToFileUrl(path.join(ROOT, "lib", "settings.js")));
function pathToFileUrl(p) {
	return new URL(`file:///${p.replace(/\\/g, "/")}`);
}
const specImage = S.TIMEOUT_KEYS.find((spec) => spec.key === "imageTimeoutMin");
const specVideo = S.TIMEOUT_KEYS.find((spec) => spec.key === "videoTimeoutMin");
ok(!!(specImage && specVideo), "§B0 lib/settings.js 的 TIMEOUT_KEYS 里有两档（服务端那一半还在）");

const env = instantiateBandBlock();
eq(env.TIMEOUT_BAND_KEYS.image, S.IMAGE_TIMEOUT_KEY, "§B1 客户端键名 = 服务端 IMAGE_TIMEOUT_KEY");
eq(env.TIMEOUT_BAND_KEYS.video, S.VIDEO_TIMEOUT_KEY, "§B2 客户端键名 = 服务端 VIDEO_TIMEOUT_KEY");
eq(env.timeoutBandKeyOf("image"), S.IMAGE_TIMEOUT_KEY, "§B3 取键函数（图片档）");
eq(env.timeoutBandKeyOf("video"), S.VIDEO_TIMEOUT_KEY, "§B4 取键函数（视频档）");
eq(env.TIMEOUT_BAND_LIMITS.image.min, S.TIMEOUT_MIN_MIN, "§B5 图片档下限 = 服务端 TIMEOUT_MIN_MIN");
eq(env.TIMEOUT_BAND_LIMITS.image.min, specImage.min, "§B6 图片档下限 = TIMEOUT_KEYS[0].min");
eq(env.TIMEOUT_BAND_LIMITS.image.max, S.IMAGE_TIMEOUT_MAX, "§B7 图片档上限 = 服务端 IMAGE_TIMEOUT_MAX");
eq(env.TIMEOUT_BAND_LIMITS.image.max, specImage.max, "§B8 图片档上限 = TIMEOUT_KEYS[0].max");
eq(env.TIMEOUT_BAND_LIMITS.video.min, S.TIMEOUT_MIN_MIN, "§B9 视频档下限 = TIMEOUT_MIN_MIN");
eq(env.TIMEOUT_BAND_LIMITS.video.max, S.VIDEO_TIMEOUT_MAX, "§B10 视频档上限 = 服务端 VIDEO_TIMEOUT_MAX");
eq(env.TIMEOUT_BAND_LIMITS.video.max, specVideo.max, "§B11 视频档上限 = TIMEOUT_KEYS[1].max");
ok(!("fallback" in env.TIMEOUT_BAND_LIMITS.image) && !("fallback" in env.TIMEOUT_BAND_LIMITS.video), "§B12 镜像里不含 fallback（默认值不复制，信封给）");
eq(specImage.fallback, S.DEFAULT_IMAGE_TIMEOUT_MIN, "§B13 服务端自己那枚 fallback == DEFAULT_IMAGE_TIMEOUT_MIN（真源仍是一处）");
eq(specVideo.fallback, S.DEFAULT_VIDEO_TIMEOUT_MIN, "§B14 同上，视频档");

// 自查窗 vs 真 store：客户端放行的服务端必收；客户端拦下的服务端也必拒（不放过必拒的、也不误拦合法的）
const storeDir = mkdtempSync(path.join(tmpdir(), "dsh095-cset-"));
try {
	const store = S.createSettingsStore(storeDir);
	const probes = [
		{ band: "image", raw: "1", expect: "accept" },
		{ band: "image", raw: "240", expect: "accept" },
		{ band: "image", raw: "15", expect: "accept" },
		{ band: "image", raw: "0", expect: "reject" },
		{ band: "image", raw: "-3", expect: "reject" },
		{ band: "image", raw: "241", expect: "reject" },
		{ band: "image", raw: "7.5", expect: "reject" },
		{ band: "image", raw: "abc", expect: "reject-client" },
		{ band: "image", raw: "", expect: "reject-client" },
		{ band: "video", raw: "45", expect: "accept" },
		{ band: "video", raw: "600", expect: "accept" },
		{ band: "video", raw: "601", expect: "reject" },
		{ band: "video", raw: "0", expect: "reject" },
		{ band: "nope", raw: "10", expect: "accept" }, // 未知 band 退到图片档口径（不是崩溃）
	];
	for (const probe of probes) {
		const key = env.timeoutBandKeyOf(probe.band);
		const checked = env.timeoutBandDraftOf(probe.raw, probe.band);
		if (checked.ok === true) {
			let threw = null;
			try {
				store.applyPatch(store.parsePatch({ [key]: checked.value }));
			} catch (error) {
				threw = error;
			}
			ok(threw === null, `§B15 客户端放行 (${probe.band},${JSON.stringify(probe.raw)}) ⇒ 真 store 也必须接受${threw ? `（真 store 抛：${threw.message}）` : ""}`);
			if (probe.expect === "reject" || probe.expect === "reject-client") ok(false, `§B16 客户端不该放行 (${probe.band},${JSON.stringify(probe.raw)})`);
			continue;
		}
		ok(checked.message && checked.message.includes(probe.band === "video" ? "视频档" : "图片档"), `§B17 客户端拦下 (${probe.band},${JSON.stringify(probe.raw)}) 时文案点名是哪一档`);
		if (probe.expect === "reject") {
			let threw = null;
			try {
				store.applyPatch(store.parsePatch({ [key]: Number(probe.raw) }));
			} catch (error) {
				threw = error instanceof S.SettingsValidationError;
			}
			ok(threw === true, `§B18 客户端拦下 (${probe.band},${JSON.stringify(probe.raw)}) ⇒ 真 store 同一枚数也必拒（镜像不严于服务端）`);
		}
	}
	// 真 store 的 400 载荷文案（sendError 的形状 = { error: message }）：拿一条真实的 SettingsValidationError 供 §D 的转述判据用
	let realMessage = "";
	try {
		store.applyPatch(store.parsePatch({ imageTimeoutMin: 999 }));
	} catch (error) {
		realMessage = error instanceof S.SettingsValidationError ? error.message : "";
	}
	ok(realMessage.length > 0 && realMessage.includes("1–240"), `§B19 服务端越界的真实回执带扇窗数字（现读：${realMessage.slice(0, 40)}…）`);
	// 空 store 的默认信封：上面那串探针已经把 store 写脏了，所以这里另开一枚干净 store 读默认值
	// （面板显示的 15 / 45 就是从这种 effective 来的，客户端一个数字都没抄）。
	const cleanDir = mkdtempSync(path.join(tmpdir(), "dsh095-clean-"));
	try {
		const v0 = S.createSettingsStore(cleanDir).view({});
		eq(v0.effective.imageTimeoutMin, S.DEFAULT_IMAGE_TIMEOUT_MIN, "§B20 空 store 的 effective.imageTimeoutMin = 服务端默认（客户端显示的 15 从这里来）");
		eq(v0.effective.videoTimeoutMin, S.DEFAULT_VIDEO_TIMEOUT_MIN, "§B21 同上，视频档 45");
		eq(typeof v0.source, "string", "§B22 信封的 source 是字符串（客户端按字符串读，别按对象读）");
	} finally {
		rmSync(cleanDir, { recursive: true, force: true });
	}
} finally {
	rmSync(storeDir, { recursive: true, force: true });
}

/* ================= §C 槽注册：entriesOfSlot 里出现自己 + 不顶替出厂行 ================= */
console.log("— §C settings.general.item 槽注册（假 slots 服务）—");
const slots = makeFakeSlots();
// 先放三行出厂行（宿主自己那几格），看我们会不会把它们顶掉
for (const hostId of ["locale", "ui-theme", "ui-conversation"]) {
	slots.renderSlot();
	slots.register({ name: "settings.general.item", id: hostId, order: 10 }, () => hostId);
}
const hostBefore = slots.entriesOfSlot("settings.general.item").map((entry) => entry.id).join(",");
const disposeRows = env.registerComfyuiTimeoutRows(slots);
slots.renderSlot(); // 槽被渲染 ⇒ 工厂跑起来 ⇒ register 生效
const entries = slots.entriesOfSlot("settings.general.item");
const ours = entries.filter((entry) => String(entry.id).startsWith("comfyui.timeout."));
eq(ours.length, 2, "§C1 entriesOfSlot 里出现我们那两行（可达性推出来 ⇒ 首枚断言就是它自己）");
eq(ours.map((entry) => entry.id).join(","), "comfyui.timeout.image,comfyui.timeout.video", "§C2 两行的 id = comfyui.* 命名空间（不是出厂 id）");
eq(ours.map((entry) => entry.order).join(","), "40,41", "§C3 两行 order 相邻且图片档在前");
ok(ours.every((entry) => typeof entry.component === "function" && entry.component.length === 0), "§C4 注册的是组件本身、不接 props（ownerProps 空 ⇒ 行必须自持一切）");
eq(ours.filter((entry) => Object.keys(entry.options).sort().join(",") === "id,name,order").length, 2, "§C5 register 的 options 只有 {id,name,order}（没偷偷塞 props/key）");
eq(slots.injectCalls.filter((call) => call.name === "settings.general.item").length, 2, "§C6 两行各 inject 一次（同一个 slot key）");
eq(slots.entriesOfSlot("settings.general.item").filter((entry) => ["locale", "ui-theme", "ui-conversation"].includes(entry.id)).map((entry) => entry.id).join(","), hostBefore, "§C7 出厂那三行还在原位（没被顶替）");
disposeRows();
eq(slots.entriesOfSlot("settings.general.item").filter((entry) => String(entry.id).startsWith("comfyui.timeout.")).length, 0, "§C8 撤销函数把两行摘掉（ctx.effect 清理走这条）");
eq(slots.entriesOfSlot("settings.general.item").map((entry) => entry.id).join(","), hostBefore, "§C9 撤销后出厂行不受影响");

/* ================= §D 两行组件真实跑一遍（假 React + 真 store 当后端） ================= */
console.log("— §D 面板行行为（真 store 当后端：GET 回读 / POST 体 / 越界 / 400 转述）—");
const storeDir2 = mkdtempSync(path.join(tmpdir(), "dsh095-capi-"));
try {
	const store = S.createSettingsStore(storeDir2);
	const routes = makeFetchRouter(store);
	const view = renderRows(env, routes.calls, routes.fetch);
	// 挂载即各自 GET 一次，不带 body
	eq(routes.calls.filter((call) => call.method === undefined && call.path === "/comfyui/settings").length, 2, "§D1 两行挂载各发一次 GET /comfyui/settings");
	await settle();
	eq(view.draftOf("image"), "15", "§D2 默认显示 15（从服务端信封 effective 读，不是客户端抄的）");
	eq(view.draftOf("video"), "45", "§D3 默认显示 45（同上）");
	has(view.currentOf("image"), "当前生效：15 分钟", "§D4 当前生效行显示 15 分钟");
	has(view.currentOf("video"), "当前生效：45 分钟", "§D5 当前生效行显示 45 分钟");
	ok(!view.currentOf("image").includes("不猜值"), "§D6 信封带这一档时不出现「不猜值」");
	has(view.text(), "单位：分钟", "§D7 行内 label 自带单位（槽不给 props，label 得自己画）");
	has(view.text(), "分钟", "§D8 输入框后面有「分钟」单位");
	ok(view.noteOf("image") === "" || view.noteOf("image").startsWith("读取"), "§D9 读取完成后提示不是错误态");
	ok(env.timeoutBandNotePendingOf("读取中…") && env.timeoutBandNotePendingOf("保存中…") && env.timeoutBandNotePendingOf(""), "§D10 提示着色判据：读取中/保存中/空 不算错误");
	ok(!env.timeoutBandNoteErrorOf("已保存 ✓：下一次提交就按 20 分钟计时（不用重启，也不用改 profile）"), "§D11 「已保存…」不判成错误色");
	// 保存：POST 体恰 { imageTimeoutMin: 20 }
	view.type("image", "20");
	view.click("image");
	await settle();
	const posts = routes.calls.filter((call) => call.method === "POST");
	eq(posts.length, 1, "§D12 点保存 ⇒ 恰一次 POST /comfyui/settings");
	eq(posts[0].path, "/comfyui/settings", "§D13 POST 走 /comfyui/settings（同一个读写口）");
	eq(posts[0].body, JSON.stringify({ imageTimeoutMin: 20 }), "§D14 POST 体恰 {imageTimeoutMin:20}（只有分钟、没有毫秒、没有别的键）");
	has(view.noteOf("image"), "已保存 ✓", "§D15 保存回执「已保存 ✓」");
	has(view.noteOf("image"), "下一次提交就按 20 分钟计时", "§D16 回执说「下一次提交」生效（不是重启生效）");
	ok(!/需要重启|重启后生效/.test(view.noteOf("image")), "§D17 回执不写重启承诺");
	eq(store.view({}).effective.imageTimeoutMin, 20, "§D18 真 store 已落盘：effective.imageTimeoutMin = 20");
	// GET 回读一致：重新挂载一行，读到的还是 20，且说明来源
	const view2 = renderRows(env, routes.calls, routes.fetch, ["image"]);
	await settle();
	eq(view2.draftOf("image"), "20", "§D19 重新挂载 GET 回读一致（输入框回填 20）");
	has(view2.currentOf("image"), "当前生效：20 分钟", "§D20 当前生效行回读 20 分钟");
	has(view2.currentOf("image"), "界面保存的值", "§D21 来源标出「界面保存的值」（source=storage 时用户知道这是自己存的）");
	eq(view2.noteOf("image"), "", "§D22 重新挂载后提示清空（不留上一次的假回执）");
	// 视频档独立
	view.type("video", "90");
	view.click("video");
	await settle();
	const vPost = routes.calls.filter((call) => call.method === "POST").slice(-1)[0];
	eq(vPost.body, JSON.stringify({ videoTimeoutMin: 90 }), "§D23 视频档 POST 体恰 {videoTimeoutMin:90}（键不串档）");
	eq(store.view({}).effective.videoTimeoutMin, 90, "§D24 真 store：视频档 90");
	eq(store.view({}).effective.imageTimeoutMin, 20, "§D25 改视频档不动图片档（两档互不干扰）");
	// 越界 / 非整数 / 空：可读中文 + 不发 POST
	const postsBefore = routes.calls.filter((call) => call.method === "POST").length;
	for (const [band, raw, needle] of [
		["image", "0", "要在 1–240 分钟之间"],
		["image", "241", "要在 1–240 分钟之间"],
		["image", "7.5", "只收整数分钟"],
		["image", "", "空着不算设置"],
		["image", "abc", "只收整数分钟"],
		["video", "601", "要在 1–600 分钟之间"],
		["video", "0", "要在 1–600 分钟之间"],
	]) {
		view.type(band, raw);
		view.click(band);
		await settle();
		has(view.noteOf(band), needle, `§D27 (${band},${JSON.stringify(raw)}) 的可读中文含「${needle}」`);
		ok(env.timeoutBandNoteErrorOf(view.noteOf(band)), `§D28 (${band},${JSON.stringify(raw)}) 那条被判成错误态（着色才对得上「报错」）`);
		ok(!view.noteOf(band).includes("已保存"), `§D29 (${band},${JSON.stringify(raw)}) 没保存成功就不写「已保存」`);
	}
	eq(routes.calls.filter((call) => call.method === "POST").length, postsBefore, "§D30 上面七次越界/非法输入一次 POST 都没发出去（不发必拒的请求）");
	// 没改动就不发请求
	view.type("image", "20");
	view.click("image");
	await settle();
	has(view.noteOf("image"), "这一档没改动，没发送请求。", "§D31 值与当前生效值相同时不发请求，并明说");
	ok(!env.timeoutBandNoteErrorOf("这一档没改动，没发送请求。"), "§D31b 「这一档没改动」不判成错误态（没出错就不该涂红）");
	eq(routes.calls.filter((call) => call.method === "POST").length, postsBefore, "§D32 「没改动」那次也没有新增 POST（前面只有图片档 20 与视频档 90 两次）");
	// 服务端 400 的转述：fetch 桩把 POST 换成 { error: 真文案 }（文案来自 §B19 现读的真 SettingsValidationError）
	let serverMessage = "";
	try {
		store.applyPatch(store.parsePatch({ imageTimeoutMin: 999 }));
	} catch (error) {
		serverMessage = error.message;
	}
	const badRoutes = makeFetchRouter(store, { postStatus: 400, postError: serverMessage });
	const viewBad = renderRows(env, badRoutes.calls, badRoutes.fetch, ["image"]);
	await settle();
	viewBad.type("image", "77"); // 77 在客户端镜像里合法 ⇒ 真发出去，服务端（这里被替换成 400）拒绝
	viewBad.click("image");
	await settle();
	has(viewBad.noteOf("image"), serverMessage, "§D33 服务端 400 的 { error: 中文 } 被原样转述（不自己编原因）");
	ok(viewBad.noteOf("image").startsWith("没保存进去："), "§D34 转述前缀说明这没保存进去");
	ok(env.timeoutBandNoteErrorOf(viewBad.noteOf("image")), "§D35 这条按错误态着色");
	ok(String(viewBad.noteStyleOf("image").color || "").includes("state-error"), "§D35b 那条提示真的换成错误色（DOM 上可验，不只是判据函数自说自话）");
	ok(!String(view.noteStyleOf("image").color || "").includes("state-error"), "§D35c 「已保存 ✓」那条不换错误色");
	ok(!viewBad.noteOf("image").includes("请重试") && !viewBad.noteOf("image").includes("再试一次"), "§D36 失败回执不写「请重试」那种支开人的话");
	// GET 读不到：不造数
	const dead = makeFetchRouter(store, { getThrows: true });
	const viewDead = renderRows(env, dead.calls, dead.fetch, ["image"]);
	eq(viewDead.draftOf("image"), "", "§D37 GET 失败时输入框留空（不拿默认数冒充）");
	await settle();
	has(viewDead.noteOf("image"), "读不到当前值", "§D38 GET 失败的可读中文");
	has(viewDead.currentOf("image"), "读不到（服务端信封里没带这一档）", "§D39 当前生效行明说读不到");
	eq(viewDead.draftOf("image"), "", "§D40 读失败之后也不会被填上任何数");
	// 信封里没带这一档（旧信封 / 半截实现）：同样不猜值
	const thin = makeFetchRouter(store, { stripBands: true });
	const viewThin = renderRows(env, thin.calls, thin.fetch, ["image"]);
	await settle();
	eq(viewThin.draftOf("image"), "", "§D41 信封缺这一档 ⇒ 输入框不猜值");
	has(viewThin.noteOf("image"), "服务端信封里没带这一档：不猜值", "§D42 信封缺档的提示点名「不猜值」");
	has(viewThin.currentOf("image"), " · 不猜值", "§D43 当前生效行标出「不猜值」");
	// 保存但回显里缺这一档：保住用户刚提交的数，不抹成空
	const noEcho = makeFetchRouter(store, { stripBandsOnPost: true });
	const viewNoEcho = renderRows(env, noEcho.calls, noEcho.fetch, ["image"]);
	await settle();
	viewNoEcho.type("image", "33");
	viewNoEcho.click("image");
	await settle();
	eq(viewNoEcho.draftOf("image"), "33", "§D44 回显缺档时保住用户刚提交的 33（不被抹空）");
	has(viewNoEcho.noteOf("image"), "已保存 ✓：下一次提交就按 33 分钟计时", "§D45 回执也用用户那枚数（不显示成 undefined 分钟）");
	ok(!viewNoEcho.noteOf("image").includes("undefined"), "§D46 回执里不出现 undefined");
	eq(noEcho.calls.filter((call) => call.method === "POST").length, 1, "§D47 这一路也只有 POST 一次（不重试、不重发）");
} finally {
	rmSync(storeDir2, { recursive: true, force: true });
}

/* ================= §E #8：fitLock 的 useMemo 化（真 geom 函数 + 依赖数组语义） ================= */
console.log("— §E #8 fitLock useMemo：同图换参不重锁 / 换图重锁 / 复位重锁 —");
const PURE = [
	sliceFn("const outpaintNumOf = (value, fallback) => {", "outpaintNumOf"),
	sliceFn("const outpaintFitOf = (canvas, maxSide) => {", "outpaintFitOf"),
	sliceFn("const outpaintFrameGeomOf = (preview, maxSide, fitLock) => {", "outpaintFrameGeomOf"),
];
eq(PURE.length, 3, "§E0 三枚纯函数切得出（锁的算术走真源，不是副本）");
eq(countOf(PURE[2], "fit0 = outpaintFitOf(preview.canvas, maxSide)"), 1, "§E1 首算口径 fit0 在真 geom 函数里（锁的初值口径没被改动）");
const LOCK_START = "const boardKey = board.source && outpaintNumOf(board.source.width, 0) > 0";
const LOCK_END = "const geom = outpaintFrameGeomOf(preview, OUTPAINT_FORM_PREVIEW_MAX, fitLock);";
const lockSlice = sliceBetween(LOCK_START, LOCK_END, "#8 锁块", { includeEnd: true });
has(lockSlice, "const fitLock = useMemo(", "§E2 锁走 useMemo（不再在 render 阶段写 ref）");
has(lockSlice, "}, [boardKey, frameReady, fitReset.n]);", "§E3 依赖数组 = [boardKey, frameReady, fitReset.n]（只有三件事能重算锁）");
ok(!/useMemo\([\s\S]*?\}, \[[^\]]*preview[^\]]*\]\)/.test(lockSlice), "§E4 preview 不在依赖里（改四边/抽数不该重锁，那正是 0.9.5 #8 的病灶）");
has(lockSlice, "const frameReady = !!(preview && preview.canvas && preview.scaledSource && preview.pads);", "§E5 frameReady 就是旧代码那三个条件（不改变锁定时序的语义）");
eq(countOf(src, "const fitLockRef"), 0, "§E6 不再声明 fitLockRef（旧的两枚 ref 撤了）");
eq(countOf(src, "const fitLockKeyRef"), 0, "§E7 同上 fitLockKeyRef");
eq(countOf(src, "setFitReset((current) => ({ key: boardKey, n: current.n + 1 }));"), 2, "§E8 复位走 setFitReset（resetCardMemory + resetView 各一处）");
has(src, "{ zoom: view.zoom, panX: view.panX, panY: view.panY, fitLock },", "§E9 快照写的是 fitLock 本身（不再是 ref 的当前值）");
eq(countOf(src, "fitLock: fitLockRef.current"), 0, "§E10 没有任何地方写 fitLockRef.current 进快照");
has(lockSlice, "restored && restored.view.fitLock > 0 && fitReset.key !== boardKey", "§E11 记忆里的锁仍只在「第一次认出这块画板」那一趟套回去（旧顺序不变）");

const maxSideLine = src.slice(src.indexOf("const OUTPAINT_FORM_PREVIEW_MAX = "), src.indexOf("\n", src.indexOf("const OUTPAINT_FORM_PREVIEW_MAX = ")));
const PREVIEW_MAX = Number(/=\s*(\d+)/.exec(maxSideLine)[1]);
eq(PREVIEW_MAX, 260, "§E12 预览最长边 260（锁初值的口径，现读没动）");
const boardA = { source: { width: 1000, height: 800 } };
const boardB = { source: { width: 1500, height: 1000 } };
const previewOf = (sourceW, sourceH, pad) => {
	const canvas = { width: sourceW + pad * 2, height: sourceH + pad * 2 };
	return { canvas, scaledSource: { width: sourceW, height: sourceH }, pads: { left: pad, top: pad, right: pad, bottom: pad } };
};
const run = (react, preview, board, restored) => makeLockProbe(react.api, preview, board, restored, react.outpaintNumOf ?? undefined, undefined, undefined, PREVIEW_MAX);
// 上面那行只为把参数顺序写清楚；真调用用下面的 drive（参数逐个给，别靠 undefined 占位）
function makeHooks() {
	const state = { slots: [], memos: [], memoRuns: 0, cursor: 0, memoCursor: 0 };
	const begin = () => {
		state.cursor = 0;
		state.memoCursor = 0;
	};
	const api = {
		useState: (init) => {
			const i = state.cursor++;
			if (!(i in state.slots)) state.slots[i] = typeof init === "function" ? init() : init;
			return [
				state.slots[i],
				(next) => {
					state.slots[i] = typeof next === "function" ? next(state.slots[i]) : next;
				},
			];
		},
		useMemo: (fn, deps) => {
			const i = state.memoCursor++;
			const prev = state.memos[i];
			if (prev && prev.deps.length === deps.length && prev.deps.every((dep, k) => Object.is(dep, deps[k]))) return prev.value;
			state.memoRuns += 1;
			const value = fn();
			state.memos[i] = { deps: deps.slice(), value };
			return value;
		},
		useRef: (init) => ({ current: init }),
		useEffect: () => {},
		useCallback: (fn) => fn,
	};
	return { api, begin, runs: () => state.memoRuns, label: () => `useMemo 执行 ${state.memoRuns} 次` };
}
// 把纯函数 + 锁块编进【同一个函数作用域】：锁块里的 useMemo/useState 靠外层喂进来的 React 拿
// （真卡片在函数顶部有 `const { useEffect, useMemo, useRef, useState } = React;`，切片切不到那一行，
// 所以这里补同一行——补的是卡片的既有事实，不是新行为）。
function compileProbe(react) {
	const compile = new Function("React", "preview", "board", "restored", "OUTPAINT_FORM_PREVIEW_MAX", `${PURE.join("\n")}\nconst { useEffect, useMemo, useRef, useState } = React;\n${lockSlice}\nreturn { fitLock, geom, boardKey, frameReady, fireReset: () => setFitReset((current) => ({ key: boardKey, n: current.n + 1 })) };`);
	const render = (preview, board, restored) => {
		react.begin();
		return compile(react.api, preview, board, restored, PREVIEW_MAX);
	};
	return { render, react };
}
{
	const hooks = makeHooks();
	const { render } = compileProbe(hooks);
	const pA1 = previewOf(1000, 800, 64);
	const first = render(pA1, boardA, null);
	eq(first.boardKey, "1000x800", "§E13 boardKey = 原图长宽（换原图才变）");
	eq(first.frameReady, true, "§E14 几何就绪才允许锁");
	eq(first.fitLock, first.geom.fit0, "§E15 首趟锁 = 首算口径 fit0（与 0.9.1 的口径一致）");
	const runsAfterFirst = hooks.runs();
	const pA2 = previewOf(1000, 800, 800); // 同一张图、四边拉到 800 ⇒ 目标画布从 928x672 变 2600x1960
	const second = render(pA2, boardA, null);
	eq(second.boardKey, "1000x800", "§E16 改四边不换 boardKey");
	eq(second.fitLock, first.fitLock, "§E17 同一张图换参数 ⇒ 锁一个像素都不动（不重锁）");
	eq(hooks.runs(), runsAfterFirst, "§E18 依赖没变 ⇒ useMemo 一次都没重算（预览对象每趟换新也不重算 ⇒ preview 确实不在依赖里）");
	ok(second.geom.fit0 !== first.geom.fit0, "§E19 这一趟的首算口径其实变了（证明「不重锁」不是巧合）");
	eq(second.geom.fit, first.fitLock, "§E20 传给 geom 的仍是锁住那一档（画面尺度由锁决定）");
	const third = render(previewOf(1500, 1000, 64), boardB, null); // 换原图
	ok(third.boardKey !== second.boardKey, "§E21 换原图 ⇒ boardKey 变");
	ok(third.fitLock !== second.fitLock, "§E22 换原图 ⇒ 重锁到新基准");
	eq(third.fitLock, third.geom.fit0, "§E23 重锁就是按新几何现算 fit0");
	eq(hooks.runs(), runsAfterFirst + 1, "§E24 只有换图那一趟重算了 useMemo");
	// 记忆值 + 复位支路
	const hooks2 = makeHooks();
	const probe2 = compileProbe(hooks2);
	const restored = { view: { fitLock: 0.5 } };
	const m1 = probe2.render(previewOf(1000, 800, 64), boardA, restored);
	eq(m1.fitLock, 0.5, "§E25 快照里有记忆锁 ⇒ 第一次认出这块画板就套回去（旧行为不变）");
	const m2 = probe2.render(previewOf(1000, 800, 400), boardA, restored);
	eq(m2.fitLock, 0.5, "§E26 记忆锁不随四边变化漂移");
	m2.fireReset();
	const m3 = probe2.render(previewOf(1000, 800, 400), boardA, restored);
	ok(m3.fitLock !== 0.5, "§E27 复位 ⇒ 记忆锁作废，按当前几何重锁");
	eq(m3.fitLock, m3.geom.fit0, "§E28 复位后的锁 = 当前几何的 fit0（下一趟直接锁到新基准）");
	const m4 = probe2.render(previewOf(1500, 1000, 64), boardB, restored);
	eq(m4.fitLock, 0.5, "§E29 复位后再换原图 ⇒ 记忆锁照样套回去（与旧 boardKey 分支逐字等价）");
	m4.fireReset();
	m4.fireReset();
	const m5 = probe2.render(previewOf(1500, 1000, 64), boardB, restored);
	ok(m5.fitLock !== 0.5, "§E30 连点两次复位仍然重锁（fitReset.n 单调，第二次不该被 key 相等吃掉）");
	// 未就绪的画板不锁
	const hooks3 = makeHooks();
	const probe3 = compileProbe(hooks3);
	const noBoard = probe3.render(previewOf(1000, 800, 64), { source: null }, null);
	eq(noBoard.fitLock, 0, "§E31 画板还没认出原图 ⇒ 不锁（fitLock=0，走旧口径）");
	const noPreview = probe3.render(null, boardA, null);
	eq(noPreview.fitLock, 0, "§E32 预览还没成形 ⇒ 不锁");
	eq(noPreview.geom, null, "§E33 预览没成形时 geom 就是 null（旧行为）");
	// 并发渲染里被丢弃的那一趟不污染锁
	const hooks4 = makeHooks();
	const probe4 = compileProbe(hooks4);
	const kept1 = probe4.render(previewOf(1000, 800, 64), boardA, null);
	const discarded = probe4.render(previewOf(1000, 800, 300), boardA, null); // 被丢弃的那一趟（并发/StrictMode）
	const kept2 = probe4.render(previewOf(1000, 800, 64), boardA, null);
	ok(discarded.fitLock === kept1.fitLock && kept2.fitLock === kept1.fitLock, "§E34 被丢弃的那一趟也改不动锁（旧写法在这里会被污染 —— 这就是 #8 的病）");
	/* 0.9.6 待办 T9-FITRESET（1.0.0 清理轮补的行为钉）：复位是「这张画板从此不再吃记忆锁」，
	换走再换回也不吃 —— 这正是登记里那条「与 0.9.4 行为不同」的地方，之前只有机制钉（§E3/§E8/§E11），
	行为面一直没钉，所以谁改了复位语义都没人知道。这里把四步走一遍：吃锁 → 复位 → 换走仍吃 → 换回不再吃。 */
	const hooks5 = makeHooks();
	const probe5 = compileProbe(hooks5);
	const memory = { view: { fitLock: 0.5 } };
	const g1 = probe5.render(previewOf(1000, 800, 64), boardA, memory);
	eq(g1.fitLock, 0.5, "§E35 第一次认出 A ⇒ 记忆里的锁套回去（0.9.4 那条旧行为没退）");
	g1.fireReset();
	const g2 = probe5.render(previewOf(1000, 800, 64), boardA, memory);
	ok(g2.fitLock !== 0.5, "§E36 复位之后不换图也不吃记忆锁（重锁到当前几何）");
	const g3 = probe5.render(previewOf(1500, 1000, 64), boardB, memory);
	eq(g3.fitLock, 0.5, "§E37 换到没复位过的 B ⇒ 记忆锁照吃（复位只作废它那张，不作废别的画板）");
	const g4 = probe5.render(previewOf(1000, 800, 64), boardA, memory);
	ok(g4.fitLock !== 0.5, "§E38 换走再【换回 A】仍不吃记忆锁 —— T9-FITRESET 登记的正是这一条与 0.9.4 的差异，本轮起有钉");
	const g5 = probe5.render(previewOf(1000, 800, 64), boardA, null);
	eq(g5.fitLock, g5.geom.fit0, "§E39 没有记忆快照时锁就是当前 fit0（复位不影响这一条）");
}

/* ================= §Y 0.9.6 #4：老的 timeoutMs 覆盖的撤销入口（1.0.0 t7） ================= */
console.log("— §Y 老的显式毫秒覆盖：读信封、分层、撤销那一发（真 store 当后端）—");
const LEGACY_START = 'const TIMEOUT_LEGACY_KEY = "timeoutMs";';
const LEGACY_END = "\n\t\tfunction ComfyTimeoutLegacyRow() {";
const legacySlice = sliceBetween(LEGACY_START, LEGACY_END, "0.9.6 #4 撤销块");
ok(legacySlice.length > 1500, "§Y1 撤销块切得出且够长（它就是那一整节）");
eq(countOf(src, LEGACY_START), 1, "§Y2 老键的具名常量只有一处（单一真源）");
eq(countOf(src, "h(ComfyTimeoutLegacyRow),"), 1, "§Y3 设置卡「通用」分页里挂了这一行（恰一处，不给宿主槽多塞一格）");
eq(countOf(src, "return timeoutLegacyRowBody();"), 1, "§Y4 具名组件只是那一节的壳（没有第二处实现）");
eq(countOf(src, "body: JSON.stringify({ [TIMEOUT_LEGACY_KEY]: null })"), 1, "§Y5 撤销发出去的就是 {timeoutMs:null} 那一发（恰一处：界面发不出 null 才是 #4 的真缺口）");
has(src, '"data-comfyui-timeout-legacy-revoke"', "§Y6 撤销按钮有可钉的读数属性");
has(src, '"data-comfyui-timeout-legacy"', "§Y7 这一行本身有可钉的读数属性");
// 两层不混：这一节不碰分钟键、不做毫秒/分钟换算、不注册宿主槽
eq(countOf(legacySlice, "imageTimeoutMin"), 0, "§Y8 撤销块不出现分钟键（两档与老覆盖是两层，别在客户端搅）");
eq(countOf(legacySlice, "videoTimeoutMin"), 0, "§Y9 同上");
eq(countOf(legacySlice, "MINUTE_MS"), 0, "§Y10 撤销块不做分钟↔毫秒换算（换算只在 lib/settings.js 一处）");
eq(countOf(legacySlice, "* 60"), 0, "§Y11 同上（不出现 * 60 这类算术）");
eq(countOf(legacySlice, "settings.general.item"), 0, "§Y12 这一行不往宿主 settings.general.item 槽注册（只挂在插件自己那张设置卡里：没有覆盖时它渲染成空，宿主那一页凭空多不出格子）");
eq(countOf(legacySlice, "slots."), 0, "§Y13 同上，且这一节完全不碰 slots API");
// 判据本身（层级分不清就是假修：按钮按下去数值不变）
const LEGACY_KEY_LITERAL = "timeoutMs";
// 本套件没有 eqJson，这一节自带一枚（键序与 timeoutLegacyOverrideOf 的 return 顺序一致）
const eqJsonY = (got, want, what) => eq(JSON.stringify(got), JSON.stringify(want), what);
{
	const pure = new Function("TIMEOUT_LEGACY_KEY", `${sliceFn("const timeoutLegacyOverrideOf = (payload) => {", "timeoutLegacyOverrideOf")}\nreturn timeoutLegacyOverrideOf;`)(LEGACY_KEY_LITERAL);
	eqJsonY(pure({ stored: { timeoutMs: 45000 }, effective: { timeoutMs: 45000 } }), { present: true, revocable: true, from: "stored", ms: 45000 }, "§Y15 覆盖存在 ⇒ 出现这一行");
	eqJsonY(pure({ stored: {}, effective: { timeoutMs: 45000 } }), { present: true, revocable: false, from: "config", ms: 45000 }, "§Y16 只有 effective 有 ⇒ 那份来自 profile，界面不給撤销按钮");
	eqJsonY(pure({ stored: { timeoutMs: 12000 }, effective: { timeoutMs: 45000 } }), { present: true, revocable: true, from: "stored", ms: 12000 }, "§Y17 stored 那一份优先展示（裁决顺序不在客户端复制，但界面能清的就是这一份）");
	eqJsonY(pure({ stored: {}, effective: {} }), { present: false, revocable: false, from: null, ms: null }, "§Y18 没有覆盖 ⇒ 整行不出现（不凭空多一格）");
	eqJsonY(pure({ stored: { timeoutMs: 0 }, effective: { timeoutMs: 0 } }), { present: false, revocable: false, from: null, ms: null }, "§Y19 0 不算覆盖（服务端把「未设置」写成 null，不是 0）");
	eqJsonY(pure(null), { present: false, revocable: false, from: null, ms: null }, "§Y20 信封都没有时不炸、也不谎报有覆盖");
}
// 行为：真 store 当后端，走的就是服务端那条 null 分支
{
	const dirY = mkdtempSync(path.join(tmpdir(), "dsh096-legacy-"));
	const storeY = S.createSettingsStore(dirY);
	const routerY = makeFetchRouter(storeY);
	const row = renderLegacyRow(routerY.fetch);
	eq(row.attr(), "reading", "§Y21 挂载第一帧写「读取中…」（不先假设有没有覆盖）");
	await settle();
	eq(row.attr(), null, "§Y22 没有覆盖在生效 ⇒ 这一行渲染成空（页面上不多出一格）");
	ok(!row.text().includes("旧的显式毫秒上限"), "§Y23 同上：那句提示也不出现");
	storeY.applyPatch({ [S.TIMEOUT_OVERRIDE_KEY]: 45000 });
	const row2 = renderLegacyRow(routerY.fetch);
	await settle();
	eq(row2.attr(), "revocable", "§Y24 settings.json 里存着覆盖 ⇒ 这一行出现且标成可撤销");
	has(row2.text(), "45000 ms", "§Y25 提示里报出正在生效的毫秒数（用户能核对是哪一条）");
	has(row2.text(), "settings.json", "§Y26 提示点名这份来自 settings.json");
	row2.clickRevoke();
	const postsY = routerY.calls.filter((call) => call.method === "POST");
	eq(postsY.length, 1, "§Y27 点「撤销旧上限」⇒ 恰一次 POST");
	eq(postsY[0].body, JSON.stringify({ [S.TIMEOUT_OVERRIDE_KEY]: null }), "§Y28 POST 体就是 {timeoutMs:null}（界面终于发得出这一发了）");
	await settle();
	eq(storeY.view({}).effective[S.TIMEOUT_OVERRIDE_KEY], null, "§Y29 真 store 落盘：撤销之后没有显式覆盖了（effective 回到 null ⇒ 两档接手）");
	has(row2.text(), "已撤销", "§Y30 回执说「已撤销」");
	eq(row2.attr(), "revoked", "§Y31 撤销后不留按钮，只留一行回执（整行当帧消失等于把结果抹掉）");
	// profile 那一份：界面清不到 ⇒ 不给按钮，只点名去哪儿清
	const cfgFetch = async () => ({ ok: true, status: 200, json: async () => ({ stored: {}, effective: { [S.TIMEOUT_OVERRIDE_KEY]: 60000 }, source: "config" }) });
	const row3 = renderLegacyRow(cfgFetch);
	await settle();
	eq(row3.attr(), "config-only", "§Y32 覆盖只来自 profile ⇒ 这一行标成 config-only");
	eq(row3.hasRevoke(), false, "§Y33 这一支【没有】撤销按钮（按下去数值不变就是假修）");
	has(row3.text(), "cordis.patch.yml", "§Y34 文案点名去哪儿清那一份");
	// 读不到 ⇒ 说实话，不猜
	const badFetch = () => Promise.reject(new Error("network down"));
	const row4 = renderLegacyRow(badFetch);
	await settle();
	eq(row4.attr(), "unreadable", "§Y35 读不到信封 ⇒ 明说读不到（不在客户端造一个「没有覆盖」）");
	has(row4.text(), "读不到设置信封", "§Y36 那句读数写的是读不到，不是「没有旧上限」");
	rmSync(dirY, { recursive: true, force: true });
}

/* ================= §Z T9-TWOMOUNT：两处挂载的生效读数要互相跟得上（1.0.0 清理轮） ================= */
console.log("— §Z 两处挂载共享服务端读数（共享 store + 广播/订阅 + 两枚实例互跟）—");
/* 这一节钉的是 0.9.6 待办 T9-TWOMOUNT：一份组件、两处挂载（宿主通用设置页那一格 + 插件设置卡里那一行）。
   病灶：每枚实例只在挂载时 GET 一次、保存只更新自己 ⇒ A 里保存成功，B 那句「当前生效」不动。
   下面的双实例夹具刻意【只编译一次 bandSlice】——真页面里两处挂载共享同一份模块作用域；
   若每枚实例各编译一趟，模块级共享就是假的，测试会自己造出一个「共享成功」的假象。
   dispatcher 只决定 hook 喂进哪一套槽，因此两枚实例各自有 state，但共用那一枚 timeoutBandShared。 */
{
	const eqJsonZ = (got, want, what) => eq(JSON.stringify(got), JSON.stringify(want), what);
	// —— 先钉这一节自己的形状：广播/订阅各一处、身份是实例级的、自己那次不重放 ——
	eq(countOf(bandSlice, 'publishTimeoutBandReadback(band, got, selfToken, "read")'), 1, "§Z1 读到的生效值广播一次（kind=read，只在 GET 那一支）");
	eq(countOf(bandSlice, 'publishTimeoutBandReadback(band, got, selfToken, "write")'), 1, "§Z2 保存的回执广播一次（kind=write，只在 commit 那一支）");
	eq(countOf(bandSlice, "subscribeTimeoutBandReadback(band, refresh)"), 1, "§Z3 订阅只有一处：两处挂载靠同一份代码各自订阅，不是给某一页开小灶");
	eq(countOf(bandSlice, "if (from === selfToken) return;"), 1, "§Z4 自己那次读/写不重放给自己（守卫在订阅回调第一行）");
	eq(countOf(bandSlice, "const selfToken = {};"), 1, "§Z5 身份写在行组件本体里 ⇒ 每个实例一枚（写在外层就是全局一枚，认不出自己）");
	eq(countOf(bandSlice, "timeoutBandNoteCrossMountOf"), 2, "§Z6 跨挂载回执的白名单只定义一次、并被着色判据消费一次");
	eq(countOf(src, "function ComfyTimeoutImageRow"), 1, "§Z7 仍是一枚组件（两处挂载共用实现，没有第二份实现可以漂开）");

	const storeDirZ = mkdtempSync(path.join(tmpdir(), "dsh095-twin-"));
	try {
		const storeZ = S.createSettingsStore(storeDirZ);
		const routerZ = makeFetchRouter(storeZ);
		const holder = { current: null };
		const dispatcher = {
			useState: (...args) => holder.current.useState(...args),
			useEffect: (...args) => holder.current.useEffect(...args),
			useRef: (...args) => holder.current.useRef(...args),
			useMemo: (...args) => holder.current.useMemo(...args),
			useCallback: (...args) => holder.current.useCallback(...args),
		};
		const hZ = (tag, props, ...children) => ({ tag, props: props || {}, children: children.flat(Infinity) });
		const windowZ = { fetch: routerZ.fetch };
		const compileZ = new Function(
			"React",
			"h",
			"window",
			"labelStyle",
			"inputStyle",
			`${bandSlice}\nreturn { ComfyTimeoutImageRow, timeoutBandShared, publishTimeoutBandReadback, subscribeTimeoutBandReadback, timeoutBandNoteErrorOf, timeoutBandNoteCrossMountOf, timeoutBandDraftOf };`,
		);
		const rowsZ = compileZ(dispatcher, hZ, windowZ, { color: "var(--dsw-alias-label-secondary)", fontSize: "12px" }, { border: "1px solid" });
		eq(typeof rowsZ.publishTimeoutBandReadback, "function", "§Z8 广播口就在这一节里切得出（不是另一处实现）");
		const seenZ = [];
		const unsubscribeZ = rowsZ.subscribeTimeoutBandReadback("image", (from, kind) => seenZ.push({ from, kind }));
		rowsZ.publishTimeoutBandReadback("image", { value: 20, source: "stored", known: true }, "SENDER", "write");
		eqJsonZ(seenZ, [{ from: "SENDER", kind: "write" }], "§Z9 广播把发送者身份与 kind 原样交给订阅者（组件要靠它认出自己那次）");
		eqJsonZ(rowsZ.timeoutBandShared.image, { value: 20, source: "stored", known: true }, "§Z10 共享的是服务端信封里那三枚事实（值 / 来源 / 是否已知）");
		unsubscribeZ();
		rowsZ.publishTimeoutBandReadback("image", { value: 21, source: "effective", known: true }, "SENDER2", "read");
		eqJsonZ(seenZ, [{ from: "SENDER", kind: "write" }], "§Z11 退订之后不再收（挂载撤销要真摘掉，否则卸载掉的那处会被灌）");
		eqJsonZ(rowsZ.timeoutBandShared.image, { value: 21, source: "effective", known: true }, "§Z12 没人订阅时也记下最新事实（后挂载那一处读的是最近那份）");
		eq(rowsZ.timeoutBandShared.video, null, "§Z13 两档各管各的：图片档的广播不写视频档");
		eq(rowsZ.timeoutBandNoteErrorOf("另一处刚保存过这一档：这里的读数已跟着刷新（两处挂载是同一个值，不是两份设置）"), false, "§Z14 跨挂载那句回执不按错误着色（否则用户以为保存坏了）");
		eq(rowsZ.timeoutBandNoteCrossMountOf("另一处刚保存过这一档：x"), true, "§Z15 判据按前缀认这一句");
		ok(rowsZ.timeoutBandNoteErrorOf(rowsZ.timeoutBandDraftOf("", "image").message), "§Z16 真错误仍按错误着色（新加的白名单没顺手把错误放过）");

		const mount = () => {
			const react = makeSimpleReact();
			holder.current = react.api;
			react.begin();
			const entry = { react, tree: rowsZ.ComfyTimeoutImageRow(), effectsRun: 0 };
			for (const effect of react.state.effects) {
				if (Array.isArray(effect.deps) && effect.deps.length === 0) {
					void effect.fn();
					entry.effectsRun += 1;
				}
			}
			return entry;
		};
		const rerender = (entry) => {
			holder.current = entry.react.api;
			entry.react.begin();
			entry.tree = rowsZ.ComfyTimeoutImageRow();
			return entry;
		};
		const findZ = (entry, attr) => {
			rerender(entry);
			const found = [];
			const walk = (node) => {
				if (!node || typeof node !== "object") return;
				if (node.props && node.props[attr] === "image") found.push(node);
				for (const child of node.children || []) walk(child);
			};
			walk(entry.tree);
			return found[0];
		};
		const currentOfZ = (entry) => String(findZ(entry, "data-comfyui-timeout-current")?.children?.join("") ?? "");
		const noteOfZ = (entry) => String(findZ(entry, "data-comfyui-timeout-note")?.children?.join("") ?? "");
		const draftOfZ = (entry) => String(findZ(entry, "data-comfyui-timeout-input")?.props?.value ?? "");
		const typeZ = (entry, value) => {
			const input = findZ(entry, "data-comfyui-timeout-input");
			input.props.onChange({ target: { value } });
			rerender(entry);
		};
		const clickSaveZ = (entry) => {
			findZ(entry, "data-comfyui-timeout-save").props.onClick();
			rerender(entry);
		};

		const slotA = mount(); // 宿主通用设置页那一格
		const slotB = mount(); // 插件自己那张设置卡里那一行
		eq(slotA.effectsRun, 2, "§Z17 每一枚实例都订阅了（GET 一次 + 订阅一次），两处挂载形状相同");
		await settle();
		const beforeA = currentOfZ(slotA);
		const beforeB = currentOfZ(slotB);
		ok(beforeA.includes("当前生效：") && beforeB.includes("当前生效："), "§Z18 两处挂载开局各自都从服务端读数（谁都没自造默认值）");
		eq(beforeB, beforeA, "§Z19 两处的「当前生效」一致（另一处那次 GET 也把读数带过来了）");
		ok(!noteOfZ(slotB).startsWith("另一处"), "§Z20 对方那次【读】不写回执：kind=read 只同步数值，不刷一句提示");

		typeZ(slotB, "7"); // B 正在敲到一半
		typeZ(slotA, "20");
		clickSaveZ(slotA);
		await settle();
		eq(routerZ.calls.filter((call) => call.method === "POST").length, 1, "§Z21 A 那一次保存只发一发 POST");
		const afterA = currentOfZ(slotA);
		const afterB = currentOfZ(slotB);
		ok(afterA.includes("20 分钟"), "§Z22 A 自己按回显更新（既有行为没退）");
		ok(afterB.includes("20 分钟"), "§Z23 【B 那句跟着走】——这就是 T9-TWOMOUNT 登记的那条：A 保存后 B 的「当前生效」不再停在旧数");
		ok(afterB !== beforeB, "§Z24 B 的读数确实变了（不是恰好同值）");
		eq(noteOfZ(slotB).startsWith("另一处刚保存过这一档"), true, "§Z25 B 说明这句读数是另一处写进去的（不是它自己保存的）");
		eq(noteOfZ(slotA).startsWith("已保存"), true, "§Z26 A 自己那句「已保存 ✓」不被自己的广播盖掉（身份守卫生效）");
		eq(draftOfZ(slotB), "7", "§Z27 B 正在敲的数不被回填盖掉（共享的是服务端事实，不是输入框字符）");
		ok(rowsZ.timeoutBandShared.image.value === 20, "§Z28 共享里留下的就是服务端回显那一份（后续挂载读到同一份事实）");

		typeZ(slotB, "9");
		clickSaveZ(slotB);
		await settle();
		ok(currentOfZ(slotA).includes("9 分钟"), "§Z29 反向也通：B 保存后 A 的读数跟上（两处是同一个值，不是两份设置）");
		eq(noteOfZ(slotA).startsWith("另一处刚保存过这一档"), true, "§Z30 回执这句写在【没按保存键】的那一处");
		ok(rowsZ.timeoutBandShared.image.value === 9, "§Z31 共享值随后一次保存前进（不会退回第一次那份）");
	} finally {
		rmSync(storeDirZ, { recursive: true, force: true });
	}
}

/* ================= §AB 0.9.6 #7：数据目录那一行（只读一行、不重拼路径、读不到就不说） ================= */
console.log("— §AB 数据目录行：摊平读数、退路那一轮、旧标记、读不到不渲染 —");
const DIR_START = "const comfyDataDirReadoutOf = (payload) => {";
const DIR_END = "\n\t\t/* ---- 0.9.5 #20（用户 m00001）";
const dirSliceAB = sliceBetween(DIR_START, DIR_END, "0.9.6 #7 数据目录行");
ok(dirSliceAB.length > 1200, "§AB1 那一节切得出且够长（读数函数 + 组件都在里面）");
eq(countOf(src, DIR_START), 1, "§AB2 摊平读数只有一处定义（口径不重复）");
eq(countOf(src, "function ComfyDataDirRow() {"), 1, "§AB3 组件只有一处实现");
eq(countOf(src, "h(ComfyDataDirRow),"), 1, "§AB4 插件设置卡里挂了这一行（恰一处）");
ok(!dirSliceAB.includes('"settings.general.item"'), "§AB5 这一行【不】注册宿主槽：宿主那一页不凭空多一格，§C1/§C6 那两枚「槽里恰两行 / inject 恰两次」的历史钉也不受影响");
ok(!dirSliceAB.includes("path.join") && !dirSliceAB.includes('"/store/"') && !dirSliceAB.includes("settings.json`"), "§AB6 客户端不重拼数据目录里的子路径（判据与拼法都在 lib/data-dir.js 一处）");
{
	// 纯函数层：摊平到什么程度、什么情况【不说】。
	const plane = {
		dir: "D:/data/dsh-comfyui",
		source: "env",
		fallback: { dir: "D:/bundle/data", present: true, pending: 3 },
		mark: { migratedAt: "2025-01-01T00:00:00.000Z", pluginVersion: "0.9.4", legacyMarker: true },
		activate: { ok: false, primaryDir: "D:/data", primaryError: "EPERM: 主目录不可写" },
	};
	const r1 = (await renderDirRowAB({ dataDir: plane })).attr();
	eq(r1, "fallback", "§AB7 主目录建不起来那一轮 ⇒ 读数标成 fallback（面板上就该看得见「写在退路」）");
	const t1 = (await renderDirRowAB({ dataDir: plane })).text();
	ok(t1.includes("D:/data/dsh-comfyui") && t1.includes("来源 env"), "§AB8 一行里有点名的目录与来源");
	ok(t1.includes("待收编 3"), "§AB9 退路里有多少没收编的文件要跟出来（#7 登记点名的就是面板看不见这个）");
	ok(t1.includes("旧格式"), "§AB10 迁移标记是旧格式也要跟出来（旧标记不能当版本证据）");
	eq((await renderDirRowAB({ dataDir: { ...plane, activate: { ok: true } } })).attr(), "ok", "§AB11 主目录可写 ⇒ 读数 ok（不渲染成警告）");
	eq((await renderDirRowAB({ dataDir: { ...plane, fallback: { dir: "D:/bundle/data", present: false, pending: 0 } } })).text().includes("退路无残留"), true, "§AB12 退路干净就说「无残留」，不要报 0 个待收编让人以为还有东西");
	eq((await renderDirRowAB({ dataDir: { dir: "D:/x", source: "env" } })).text().includes("退路未判"), true, "§AB13 服务端没给包目录 ⇒ 说「未判」，不猜退路在哪");
	eq((await renderDirRowAB({})).text(), "", "§AB14 载荷里没有这一枚 ⇒ 整行不渲染（服务端没注入 / 老服务端，宁可不说不猜）");
	eq((await renderDirRowAB({}, { rejects: true })).text(), "", "§AB15 读不到设置信封 ⇒ 也不渲染，只在 title 里留「不猜」的理由");
	const plain = (await renderDirRowAB({ dataDir: plane })).title();
	ok(plain.includes("EPERM: 主目录不可写"), "§AB16 「主目录为什么建不起来」挂在 title 上（登记点名的那枚 primaryError 到此可见）");
	ok(plain.includes("不移动数据"), "§AB17 title 要说清这一行只读（用户看见「退路」最容易误会成要搬数据）");
}

/* ================= 收尾 ================= */
console.log(`\n[verify-0.9.5-client-settings] 断言 ${checks}，失败 ${failed}`);
if (failed > 0) {
	console.log("FAIL");
	process.exitCode = 1;
} else {
	console.log("ALL PASS");
}

/* ---------- 假 React / 假 h / 假 fetch / 假 slots：都在判据之后定义，靠 hoisting 拿函数声明 ---------- */
function settle() {
	// 让 fetch 链上的 then 跑完（两层 Promise + setState）
	return new Promise((resolve) => setTimeout(resolve, 8));
}
function instantiateBandBlock() {
	const React = makeSimpleReact();
	const h = (tag, props, ...children) => ({ tag, props: props || {}, children: children.flat(Infinity) });
	const window = { fetch: () => Promise.reject(new Error("instantiate 阶段不该发请求")) };
	const body = `${bandSlice}\nreturn { TIMEOUT_BAND_KEYS, TIMEOUT_BAND_SLOT_IDS, TIMEOUT_BAND_ORDERS, TIMEOUT_BAND_LIMITS, TIMEOUT_BAND_LABELS, TIMEOUT_BAND_HINTS, TIMEOUT_BAND_COMPONENTS, TIMEOUT_BANDS, SETTINGS_GENERAL_ITEM_SLOT, timeoutBandKeyOf, timeoutBandLimitsOf, timeoutBandValueOf, timeoutBandDraftOf, timeoutBandNoteErrorOf, timeoutBandNotePendingOf, registerComfyuiTimeoutRows, ComfyTimeoutImageRow, ComfyTimeoutVideoRow };`;
	return new Function("React", "h", "window", "labelStyle", "inputStyle", body)(React.api, h, window, { color: "var(--dsw-alias-label-secondary)", fontSize: "12px" }, { border: "1px solid" });
}
function makeSimpleReact() {
	const state = { slots: [], cursor: 0, effects: [] };
	const api = {
		useState: (init) => {
			const i = state.cursor++;
			if (!(i in state.slots)) state.slots[i] = typeof init === "function" ? init() : init;
			return [
				state.slots[i],
				(next) => {
					state.slots[i] = typeof next === "function" ? next(state.slots[i]) : next;
				},
			];
		},
		useEffect: (fn, deps) => {
			state.effects.push({ fn, deps });
		},
		useRef: (init) => ({ current: init }),
		useMemo: (fn) => fn(),
		useCallback: (fn) => fn,
	};
	return { api, state, begin: () => (state.cursor = 0) };
}
function makeFetchRouter(store, options = {}) {
	const calls = [];
	const envelope = (stripBands) => {
		const view = store.view({});
		if (stripBands) {
			for (const key of [S.IMAGE_TIMEOUT_KEY, S.VIDEO_TIMEOUT_KEY]) {
				if (view.effective) delete view.effective[key];
				if (view.stored) delete view.stored[key];
			}
		}
		return view;
	};
	const fetch = (url, init) => {
		const method = init && init.method ? init.method : undefined;
		const body = init && init.body ? String(init.body) : undefined;
		calls.push({ path: String(url), method, body });
		if (options.getThrows && method === undefined) return Promise.reject(new Error("network down"));
		if (method === undefined) {
			if (options.get404) return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
			return Promise.resolve({ ok: true, status: 200, json: async () => envelope(options.stripBands) });
		}
		if (method === "POST") {
			if (options.postStatus && options.postStatus !== 200) {
				return Promise.resolve({ ok: false, status: options.postStatus, json: async () => ({ error: options.postError }) });
			}
			try {
				store.applyPatch(store.parsePatch(JSON.parse(body)));
			} catch (error) {
				// 逐字照抄 lib/routes/settings.js:1050 + lib/http.js sendError 的形状
				return Promise.resolve({ ok: false, status: 400, json: async () => ({ error: error instanceof S.SettingsValidationError ? error.message : error.message }) });
			}
			return Promise.resolve({ ok: true, status: 200, json: async () => envelope(options.stripBandsOnPost) });
		}
		return Promise.reject(new Error(`不该发 ${method} ${url}`));
	};
	return { calls, fetch };
}
function makeFakeSlots() {
	const entries = [];
	const factories = [];
	const injectCalls = [];
	return {
		injectCalls,
		entriesOfSlot: (name) => entries.filter((entry) => entry.name === name),
		inject: (name, factory) => {
			injectCalls.push({ name });
			const item = { name, factory, ran: false, registered: [] };
			factories.push(item);
			return () => {
				const i = factories.findIndex((entry) => entry.factory === factory);
				if (i >= 0) factories.splice(i, 1);
				// 宿主语义：inject 返回的撤销函数收尾的是【整次注入】，工厂里 register 的东西一起摘掉。
				for (const record of item.registered) {
					const at = entries.indexOf(record);
					if (at >= 0) entries.splice(at, 1);
				}
				item.registered = [];
			};
		},
		renderSlot: () => {
			for (const item of factories) {
				if (item.ran) continue;
				item.ran = true;
				const before = entries.length;
				item.factory();
				item.registered.push(...entries.slice(before));
			}
		},
		register: (options, component) => {
			const record = { name: options.name, id: options.id, order: options.order, options, component };
			entries.push(record);
			return () => {
				const i = entries.indexOf(record);
				if (i >= 0) entries.splice(i, 1);
			};
		},
	};
}
function renderRows(env, calls, fetch, bands = ["image", "video"]) {
	const h = (tag, props, ...children) => ({ tag, props: props || {}, children: children.flat(Infinity) });
	const window = { fetch };
	const body = `${bandSlice}\nreturn { ComfyTimeoutImageRow, ComfyTimeoutVideoRow };`;
	const make = (band) => {
		// 每一档一套独立的 hook 状态（真页面里它们是同页的两个组件，各自有各自的 state；
		// 共用一枚假 React 会让两行串状态，读到的值就没法信）。
		const React = makeSimpleReact();
		const rows = new Function("React", "h", "window", "labelStyle", "inputStyle", body)(React.api, h, window, { color: "x", fontSize: "12px" }, { border: "1px" });
		const comp = band === "image" ? rows.ComfyTimeoutImageRow : rows.ComfyTimeoutVideoRow;
		React.begin();
		const entry = { band, React, comp, tree: comp() };
		for (const effect of React.state.effects) {
			if (Array.isArray(effect.deps) && effect.deps.length === 0) void effect.fn();
		}
		return entry;
	};
	const trees = bands.map((band) => make(band));
	const findNode = (band, attr) => {
		// 假 React 的 setState 不会自己触发重渲染 ⇒ 每次读之前先补一趟，
		// 读到的永远是「状态更新之后」的那棵树（真 React 里这一步是渲染器做的）。
		rerender(band);
		const found = [];
		const walk = (node) => {
			if (!node || typeof node !== "object") return;
			if (node.props && node.props[attr] === band) found.push(node);
			for (const child of node.children || []) walk(child);
		};
		for (const entry of trees) walk(entry.tree);
		return found[0];
	};
	const noteOf = (band) => String(findNode(band, "data-comfyui-timeout-note")?.children?.join("") ?? "");
	const currentOf = (band) => String(findNode(band, "data-comfyui-timeout-current")?.children?.join("") ?? "");
	const draftOf = (band) => String(findNode(band, "data-comfyui-timeout-input")?.props?.value ?? "");
	const styleOf = (band) => findNode(band, "data-comfyui-timeout-note")?.props?.style ?? {};
	return {
		noteOf,
		currentOf,
		draftOf,
		noteStyleOf: styleOf,
		text: () => trees.map((entry) => flattenText(entry.tree)).join("\n"),
		type: (band, value) => {
			const input = findNode(band, "data-comfyui-timeout-input");
			input.props.onChange({ target: { value } });
			rerender(band);
		},
		click: (band) => {
			const button = findNode(band, "data-comfyui-timeout-save");
			button.props.onClick();
			rerender(band);
		},
		rerender: (band) => rerender(band),
	};
	function rerender(band) {
		const entry = trees.find((item) => item.band === band);
		if (!entry) return;
		entry.React.begin();
		entry.tree = entry.comp();
	}
}
/* 0.9.6 #4 那一行的渲染壳：与 renderRows 同一套假 React / 假 h，只挂这一行。
   切片在 bandSlice 之外（它不属于 0.9.5 #20 那一节），所以自己 compile 一次。 */
function renderLegacyRow(fetch) {
	const React = makeSimpleReact();
	const h = (tag, props, ...children) => ({ tag, props: props || {}, children: children.flat(Infinity) });
	const body = `${legacySlice}\nfunction ComfyTimeoutLegacyRow() { return timeoutLegacyRowBody(); }\nreturn { ComfyTimeoutLegacyRow, timeoutLegacyOverrideOf, TIMEOUT_LEGACY_KEY };`;
	const made = new Function("React", "h", "window", "labelStyle", body)(React.api, h, { fetch }, { color: "x", fontSize: "12px" });
	React.begin();
	let tree = made.ComfyTimeoutLegacyRow();
	for (const effect of React.state.effects) {
		if (Array.isArray(effect.deps) && effect.deps.length === 0) void effect.fn();
	}
	const rerender = () => {
		React.begin();
		tree = made.ComfyTimeoutLegacyRow();
	};
	const find = (attr) => {
		rerender();
		const found = [];
		const walk = (node) => {
			if (!node || typeof node !== "object") return;
			if (node.props && attr in node.props) found.push(node);
			for (const child of node.children || []) walk(child);
		};
		walk(tree);
		return found[0];
	};
	return {
		attr: () => find("data-comfyui-timeout-legacy")?.props?.["data-comfyui-timeout-legacy"] ?? null,
		hasRevoke: () => find("data-comfyui-timeout-legacy-revoke") !== undefined,
		clickRevoke: () => {
			const button = find("data-comfyui-timeout-legacy-revoke");
			button?.props?.onClick?.();
			rerender();
		},
		text: () => {
			rerender();
			return flattenText(tree);
		},
	};
}
function flattenText(node) {
	if (node == null) return "";
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (typeof node !== "object") return "";
	return [node.props && node.props["data-comfyui-timeout-band"] ? "" : "", ...(node.children || []).map(flattenText)].join(" ");
}
/* §AB 的夹具：单独编译那一节（它不在 bandSlice 里，也就不跟着 §A 的计数面走）。
   每次调用一套假 React + 一发假 fetch ⇒ 三种载荷（有 dataDir / 没有 / 读失败）各测一遍互不串台。 */
async function renderDirRowAB(payload, options = {}) {
	const React = makeSimpleReact();
	const h = (tag, props, ...children) => ({ tag, props: props || {}, children: children.flat(Infinity) });
	const fetch = () => (options.rejects ? Promise.reject(new Error("network down")) : Promise.resolve({ ok: true, status: 200, json: async () => payload }));
	const body = `${dirSliceAB}\nreturn { ComfyDataDirRow, comfyDataDirReadoutOf };`;
	const made = new Function("React", "h", "window", body)(React.api, h, { fetch });
	React.begin();
	let tree = made.ComfyDataDirRow();
	for (const effect of React.state.effects) {
		if (Array.isArray(effect.deps) && effect.deps.length === 0) void effect.fn();
	}
	await settle();
	const rerender = () => {
		React.begin();
		tree = made.ComfyDataDirRow();
	};
	const find = (attr) => {
		rerender();
		const found = [];
		const walk = (node) => {
			if (!node || typeof node !== "object") return;
			if (node.props && attr in node.props) found.push(node);
			for (const child of node.children || []) walk(child);
		};
		walk(tree);
		return found[0];
	};
	return {
		made,
		attr: () => find("data-comfyui-datadir")?.props?.["data-comfyui-datadir"] ?? null,
		title: () => find("data-comfyui-datadir")?.props?.title ?? "",
		text: () => {
			rerender();
			return flattenText(tree);
		},
	};
}

