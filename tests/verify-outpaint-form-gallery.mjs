#!/usr/bin/env node
/* 0.9.1 需求③：扩图卡下方的【内联画廊】专项核对。
   这份只干四件事，刻意不重复 verify-outpaint-card-render.mjs §9 的渲染结构断言：
     1) 画廊那套纯函数离线求值（同 tests/outpaint_form_fixture_test.cjs 的切片办法）——
        回执各种奇形怪状的形状都得吃得下，清洗规则可查；
     2) 客户端钉的 debug 步骤键与服务端 lib/outpaint.js 那份【逐键逐序】对齐
        （步骤图能不能标对，全看这两份有没有漂）；
     3) 静态账：画廊只用既有 assetRawSrcOf / assetLightbox（不新造 URL、不另起灯箱、不轮询），
        位置在预览表【下方】、输入框之前；
     4) 提交 body 里不会被夹带进任何画廊 / 视角 / 步骤字段。
   不联网、不依赖 ComfyUI。 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT_SRC = fs.readFileSync(path.join(ROOT, "client", "index.js"), "utf8");
const LIB_SRC = fs.readFileSync(path.join(ROOT, "lib", "outpaint.js"), "utf8");

let assertions = 0;
let failed = 0;
const failures = [];
const section = (title) => console.log(`\n--- ${title} ---`);
const ok = (cond, label) => {
	assertions += 1;
	if (cond) return;
	failed += 1;
	failures.push(label);
	console.error(`FAIL: ${label}`);
};
const eq = (got, want, label) => ok(Object.is(got, want) || JSON.stringify(got) === JSON.stringify(want), `${label} —— 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
const has = (src, needle, label) => ok(src.includes(needle), `${label}（找 ${needle}）`);

/* ---------- §0 纯段切片：画廊逻辑必须能离线求值 ---------- */
section("0. 画廊那套纯函数在【可离线求值】那一段里（没有渲染调用、没有宿主全局量）");
const SECTION_START = "/* ---- 0.9.0 扩图卡 · 常量 + 纯换算段";
const SECTION_END = "/* ---- /0.9.0 扩图卡 · 常量 + 纯换算段";
const start = CLIENT_SRC.indexOf(SECTION_START);
const end = CLIENT_SRC.indexOf(SECTION_END);
ok(start > 0, "纯段起始锚点在（与夹具同一对锚点，不另起一套切片口径）");
ok(end > start, "纯段结束锚点在起始之后");
const PURE = start > 0 && end > start ? CLIENT_SRC.slice(start, end) : "";
ok(PURE.length > 4000, `纯段切出来够长（实得 ${PURE.length} 字符）`);
ok(!/\bh\(/.test(PURE) && !PURE.includes("window.") && !PURE.includes("React."), "纯段里没有渲染调用 / 宿主全局量 / 框架调用 ⇒ 画廊的清洗规则夹具与这份都能直接跑真身");
for (const name of [
	"OUTPAINT_FORM_GALLERY_MAX",
	"OUTPAINT_FORM_DEBUG_SUBDIR_MARK",
	"OUTPAINT_FORM_DEBUG_FILE_PREFIX",
	"OUTPAINT_FORM_DEBUG_STEP_KEYS",
	"outpaintGalleryFilesOf",
	"outpaintGalleryNameOf",
	"outpaintGalleryStepOf",
	"outpaintGalleryMissingStepsOf",
	"outpaintGalleryStateOf",
]) has(PURE, `const ${name} =`, `${name} 定义在纯段内（不是只在渲染里才存在）`);

const api = new Function(`${PURE}
return {
	OUTPAINT_FORM_GALLERY_MAX, OUTPAINT_FORM_DEBUG_SUBDIR_MARK, OUTPAINT_FORM_DEBUG_FILE_PREFIX, OUTPAINT_FORM_DEBUG_STEP_KEYS,
	outpaintGalleryFilesOf, outpaintGalleryNameOf, outpaintGalleryStepOf, outpaintGalleryMissingStepsOf, outpaintGalleryStateOf,
	outpaintRunBodyOf,
};`)();
for (const [name, value] of Object.entries(api)) ok(value !== undefined, `求值出来 ${name} 不是 undefined`);

/* ---------- §1 步骤键与服务端逐键逐序对齐 ---------- */
section("1. 客户端那几个步骤键 = 服务端 OUTPAINT_DEBUG_STEPS 的 key（逐键逐序，漂了就红）");
const libStart = LIB_SRC.indexOf("const OUTPAINT_DEBUG_STEPS = [");
ok(libStart > 0, "服务端步骤表在 lib/outpaint.js 里找得到（t2 那份，本测试只读不改）");
const libEnd = libStart > 0 ? LIB_SRC.indexOf("\n];", libStart) : -1;
ok(libEnd > libStart, "服务端步骤表的结尾在（切得出那一段）");
const libSteps = libStart > 0 && libEnd > libStart ? LIB_SRC.slice(libStart, libEnd) : "";
const serverKeys = [...libSteps.matchAll(/^\t\tkey:\s*"([A-Za-z][A-Za-z0-9_]*)",$/gm)].map((m) => m[1]);
ok(serverKeys.length >= 8, `服务端至少切出 8 个步骤 key（实得 ${serverKeys.length}：${serverKeys.join(",")}）`);
eq(api.OUTPAINT_FORM_DEBUG_STEP_KEYS, serverKeys, "客户端 OUTPAINT_FORM_DEBUG_STEP_KEYS 与服务端 key 列表【连顺序都一致】（顺序一致才不会把 ④ 标成 ⑤）");
eq(serverKeys.includes("modelRef"), true, "服务端确实有 modelRef 那一步（模型真正看到的输入）");
eq(serverKeys.includes("crop"), true, "服务端确实有 crop 那一步（recon §4-R1 病根就在那一层的输出）");
eq(api.OUTPAINT_FORM_DEBUG_SUBDIR_MARK, "outpaint-debug", "落盘临时子目录的名字与服务端那份一致（认步骤图的第二条路）");
eq(api.OUTPAINT_FORM_DEBUG_FILE_PREFIX, "dshdbg-", "落盘名前缀与服务端那份一致");

/* ---------- §2 回执清洗：真身跑一遍各种形状 ---------- */
section("2. 回执 → 画廊清单 / 步骤归属 / 取不回的步骤 / 状态（各种形状都要吃得下）");
{
	// 2.1 files 清洗：非字符串、空串、纯空白、重复都丢掉；两端空白 trim；顺序照回执。
	eq(api.outpaintGalleryFilesOf(["a.png", "", "   ", "a.png", null, 7, {}, " b.png "]), ["a.png", "b.png"], "脏 items 清干净且保序（重复只留第一份）");
	eq(api.outpaintGalleryFilesOf(["b.png", "a.png", "a.png"]), ["b.png", "a.png"], "顺序按回执，不排序（用户按第几张点的顺序看）");
	eq(api.outpaintGalleryFilesOf(["a.png", "a.png ", " a.png"]), ["a.png"], "trim 之后再比重复（差一个空白的同一路径不会显示两次）");
	eq(api.outpaintGalleryFilesOf(null), [], "null 回执 → []（渲染分支据此走空态，不是崩）");
	eq(api.outpaintGalleryFilesOf(undefined), [], "undefined 同样");
	eq(api.outpaintGalleryFilesOf("C:/w/a.png"), [], "files 不是数组（服务端字段跑形）→ []，不抛");
	eq(api.outpaintGalleryFilesOf({ 0: "a.png", length: 1 }), [], "类数组对象不算（不猜形状）");
	eq(api.outpaintGalleryFilesOf(Array.from({ length: 40 }, (_, i) => `f${i}.png`)).length, api.OUTPAINT_FORM_GALLERY_MAX, `默认截断 ${api.OUTPAINT_FORM_GALLERY_MAX} 张（一次抽几十张也不会把卡片撑爆）`);
	eq(api.outpaintGalleryFilesOf(Array.from({ length: 40 }, (_, i) => `f${i}.png`), 5).length, 5, "可指定更小上限");
	eq(api.outpaintGalleryFilesOf(Array.from({ length: 40 }, (_, i) => `f${i}.png`), 0).length, api.OUTPAINT_FORM_GALLERY_MAX, "上限 0 视为「没设」（不是清空整份）");
	eq(api.outpaintGalleryFilesOf(["a.png"], -3).length, 1, "负上限也当没设（不会被当成 0 清空）");
	eq(api.outpaintGalleryFilesOf(Array.from({ length: 40 }, (_, i) => `f${i}.png`))[0], "f0.png", "截断留的是【前面】那些（回执顺序就是落盘顺序，丢尾巴不丢头）");
	// 2.2 文件名：两种分隔符 + 怪名字。
	eq(api.outpaintGalleryNameOf("C:/w/out/ComfyUI_00001_.png"), "ComfyUI_00001_.png", "POSIX 风格 Windows 路径");
	eq(api.outpaintGalleryNameOf("C:\\w\\out\\ComfyUI_00002_.png"), "ComfyUI_00002_.png", "反斜杠也认（回执是服务端 path.join 出来的）");
	eq(api.outpaintGalleryNameOf("/tmp/a/b/我 的 图.png"), "我 的 图.png", "带空格与中文的文件名原样取（label 就是它）");
	eq(api.outpaintGalleryNameOf("a.png"), "a.png", "没分隔符就是它自己");
	eq(api.outpaintGalleryNameOf(""), "", "空串 → 空名（不返回 undefined）");
	eq(api.outpaintGalleryNameOf("   "), "", "纯空白 → 空名");
	eq(api.outpaintGalleryNameOf(null), "", "非字符串不抛");
	eq(api.outpaintGalleryNameOf("C:/w/out/"), "", "目录结尾不给一个假名字");
	// 2.3 步骤图归属：清单优先（用服务端中文标签），清单缺席从落盘名认，认不出不硬编。
	for (const step of api.OUTPAINT_FORM_DEBUG_STEP_KEYS) {
		const hit = api.outpaintGalleryStepOf(`/tmp/sess-1/${api.OUTPAINT_FORM_DEBUG_SUBDIR_MARK}/dshdbg-${step}-1-x.png`, []);
		eq(hit, { step, label: `步骤 ${step}`, note: "" }, `落盘名 dshdbg-${step}-… 认成步骤 ${step}（每个键都得认得出，不是只写了头几个）`);
	}
	eq(api.outpaintGalleryStepOf("C:/w/ComfyUI_00003_.png", []), null, "普通产物不算步骤图（不会被错标）");
	eq(api.outpaintGalleryStepOf("/x/out/ComfyUI_00004_.png", []), null, "路径里别的目录也不误标");
	eq(api.outpaintGalleryStepOf(`/tmp/${api.OUTPAINT_FORM_DEBUG_SUBDIR_MARK}/mystery.png`, []), { step: "", label: "步骤图", note: "" }, "在 debug 目录里但名字认不出 → 只说「步骤图」，不编一个假步骤键");
	eq(api.outpaintGalleryStepOf("/tmp/outpaint-debug/dshdbg-notAStep-1-x.png", []), { step: "", label: "步骤图", note: "" }, "前缀后面不在键表里那段（服务端以后加新步骤）→ 标步骤图但 step 留空，界面不会指着它说瞎话");
	eq(api.outpaintGalleryStepOf("/tmp/outpaint-debug/dshdbg--1-x.png", []), { step: "", label: "步骤图", note: "" }, "前缀后是空段也不误报");
	eq(api.outpaintGalleryStepOf("/tmp/s2/x.png", [{ step: "crop", label: "④ 裁剪框图像（模型真正看到的）", path: "/tmp/s2/x.png" }]), { step: "crop", label: "④ 裁剪框图像（模型真正看到的）", note: "" }, "有结构化清单就用服务端的中文标签（客户端不再抄一份标签表 ⇒ 只有服务端一份真相）");
	eq(api.outpaintGalleryStepOf("/tmp/s2/x.png", [{ step: "crop", label: "", path: "/tmp/s2/x.png" }]).label, "crop", "清单里 label 空 ⇒ 退到 step 名，不留空徽标");
	eq(api.outpaintGalleryStepOf("/tmp/s2/x.png", [{ step: "crop", label: "L", path: "/other/x.png" }]), null, "清单里 path 对不上就不张冠李戴");
	eq(api.outpaintGalleryStepOf("", [{ step: "crop", path: "" }]), null, "空路径不查（否则空串会跟空串配上）");
	eq(api.outpaintGalleryStepOf("/a/b.png", null), null, "debugFiles 不是数组也不抛");
	eq(api.outpaintGalleryStepOf("/a/b.png", [null, 7, "x", { path: 5 }]), null, "清单里混进垃圾行不影响判定（每行都先验形状）");
	// 2.4 取不回中间图的步骤：只有那几步进这份，note 原样带。
	eq(api.outpaintGalleryMissingStepsOf([
		{ step: "decoded", label: "⑧ 解码回像素", path: null, note: "这一步的中间图取回来失败：404" },
		{ step: "crop", label: "④", path: "/tmp/y.png" },
		{ step: "restored", label: "⑨", path: "   ", note: "空路径" },
	]), [
		{ step: "decoded", label: "⑧ 解码回像素", note: "这一步的中间图取回来失败：404" },
		{ step: "restored", label: "⑨", note: "空路径" },
	], "path 为 null / 纯空白的行进「取不回」这份，有图的行不进（不画破图，也不静默）");
	eq(api.outpaintGalleryMissingStepsOf(null), [], "没有清单 → 空数组（渲染分支据此不渲那一行）");
	eq(api.outpaintGalleryMissingStepsOf([{ step: "board", path: "/tmp/a.png" }]), [], "全都取得到就是空数组");
	eq(api.outpaintGalleryMissingStepsOf([null, 3, { path: null }]).length, 1, "垃圾行不算一步，缺图的那一行照收（step/label 退成空串而不是 undefined）");
	// 2.5 状态拼装（含只有步骤图落地的回执）。
	eq(api.outpaintGalleryStateOf({ files: ["a.png", "a.png", "b.png"], debugFiles: [{ step: "crop", path: "c.png" }] }), { files: ["a.png", "b.png"], debugFiles: [{ step: "crop", path: "c.png" }], error: "" }, "正常回执：files 清洗进来，debugFiles 原样留着（标徽标要用）");
	eq(api.outpaintGalleryStateOf({ files: [], debugFiles: [{ step: "crop", path: "c.png" }, { step: "decoded", path: null }] }).files, ["c.png"], "跑图失败但探针已落地 ⇒ 步骤图兜底进画廊（合同：debug 产物存在时能展示步骤图）");
	eq(api.outpaintGalleryStateOf({ files: null, debugFiles: [{ path: " d.png " }] }).files, ["d.png"], "files 缺失也走兜底，且兜底那份同样清洗");
	eq(api.outpaintGalleryStateOf({}), { files: [], debugFiles: [], error: "" }, "空回执 ⇒ 三份都空（空态由渲染分支说人话）");
	eq(api.outpaintGalleryStateOf(null), { files: [], debugFiles: [], error: "" }, "null 回执也不崩（提交失败路径喂的就是它）");
	eq(api.outpaintGalleryStateOf({ files: "nope", debugFiles: "nope" }), { files: [], debugFiles: [], error: "" }, "两个字段都跑形 ⇒ 退回空，不抛");
	eq(api.outpaintGalleryStateOf({ files: Array.from({ length: 40 }, (_, i) => `f${i}.png`) }).files.length, api.OUTPAINT_FORM_GALLERY_MAX, "状态里也受上限保护");
	eq(api.outpaintGalleryStateOf({ files: [], debugFiles: [] }).error, "", "成功路径 error 为空（失败态与空态是两回事，不混用一套文案）");
}

/* ---------- §3 取字节与放大：只用既有机制 ---------- */
section("3. 画廊只用既有 assetRawSrcOf / assetLightbox（不新造 URL、不另起灯箱、不轮询）");
const REGION_START = 'const OUTPAINT_FORM_RUN_ROUTE = "/comfyui/outpaint/run";';
const REGION_END = "function ComfyTtsFormCardSafe";
const regionStart = CLIENT_SRC.indexOf(REGION_START);
const regionEnd = CLIENT_SRC.indexOf(REGION_END);
ok(regionStart > 0 && regionEnd > regionStart, "扩图卡那一段切得出（与 verify-outpaint-card-render.mjs 同一对锚点）");
const REGION = regionStart > 0 && regionEnd > regionStart ? CLIENT_SRC.slice(regionStart, regionEnd) : "";
const galleryStart = REGION.indexOf('key: "outpaint-gallery"');
ok(galleryStart > 0, "画廊 JSX 就在这段里（渲染测试的切片能看见它）");
const textareaAt = REGION.indexOf('h("textarea"');
const galleryRegion = REGION.slice(galleryStart, textareaAt > galleryStart ? textareaAt : galleryStart + 4000);
/* 0.9.3 ⑤⑦（真机⑤⑦：重抽顶掉旧轮 / 抽 N 张只有最后一张）：画廊从【单槽一排】改成【按轮次多排 +
   每轮按抽数占位格】，格子构造器因此被提出来成为一个函数（galleryTileOf，渲染时按 slot 调它），
   不再内联在那段 JSX 里。切片跟着改：布局与段级挂点仍看 galleryRegion（顺序没动），
   【条目本身】的钉改看 tileRegion。逐条披露旧→新：
   · src 从 assetRawSrcOf(path) → assetRawSrcOf(slot.file)（格子持有的是【那一抽】的文件，不再是整排 files）
   · 段级 head 文案从「本次产物 N 张」→「内联画廊 · 卡内保留最近 5 轮（当前 M 轮）… · 本次产物 N 张」
     （0.9.1 那句读数原样保留在中间，只是多了轮次口径；本套件不钉文案，card-render 套件钉）
   · 新增每轮的 data-outpaint-round / -seq / -run / -closed 与格子的 data-outpaint-tile[-slot|-error]
     （断言在 tests/verify-0.9.3-client.mjs，本套件不重复钉） */
const tileStart = REGION.indexOf("const galleryTileOf =");
ok(tileStart > 0 && tileStart < textareaAt, "格子构造器 galleryTileOf 在这段里（0.9.3 ⑤⑦：条目从内联 JSX 提出成函数）");
const tileRegion = tileStart > 0 ? REGION.slice(tileStart, textareaAt > tileStart ? textareaAt : tileStart + 6000) : "";
has(tileRegion, "assetRawSrcOf(file)", "缩略图的 src 走既有 assetRawSrcOf（同一条托管取字节机制；0.9.3 起按【格子】给，一格 = 那一抽的整批文件）");
ok(!/\/comfyui\/assets\/raw\?/.test(galleryRegion), "画廊里没有自己拼的 raw URL 字面量（口径只有 helper 那一份）");
eq((CLIENT_SRC.match(/const assetRawSrcOf = /g) || []).length, 1, "assetRawSrcOf 全仓只有一处定义（画廊没复制第二份）");
has(REGION, "assetLightbox(galleryOpen", "放大走既有 assetLightbox（不另起一份灯箱）");
eq((REGION.match(/assetLightbox\(/g) || []).length, 1, "这一段里 assetLightbox 只调用一次（没有第二处灯箱入口）");
eq((galleryRegion.match(/EventSource\(|new WebSocket|setInterval\(|fetch\(/g) || []).length, 0, "画廊那段 JSX 不轮询、不自开连接、不自己 fetch（逐张填入靠卡片订阅的那一份 live 事件，格子只吃快照）");
eq((tileRegion.match(/EventSource\(|new WebSocket|setInterval\(|fetch\(/g) || []).length, 0, "格子构造器也不轮询、不自开连接、不自己 fetch（数据只来自这次提交回执 + 逐张 live 事件；零新连接）");
eq((galleryRegion.match(/\/comfyui\/assets\?/g) || []).length, 0, "画廊不查会话资产清单（那是会话流那份画廊的数据源，两边各走各的：recon §7.1）");
const canvasAt = REGION.indexOf('"data-outpaint-canvas": "true"');
ok(canvasAt > 0 && textareaAt > canvasAt, "先预览画布、后提示词输入框（定位锚点在）");
ok(galleryStart > canvasAt && galleryStart < textareaAt, "画廊在预览画布【之后】、提示词输入框【之前】= 预览表下方（肉眼顺序可核，不是只靠 CSS 顺序）");
has(tileRegion, '"data-outpaint-gallery-item": "true"', "每张缩略图是一个条目（可点名可断言）");
const itemAt = tileRegion.indexOf('"data-outpaint-gallery-item": "true"');
const itemHead = itemAt > 0 ? tileRegion.slice(tileRegion.lastIndexOf("h(", itemAt), itemAt + 400) : "";
has(itemHead, '"button"', "条目是 button（合同「可点开」含键盘：span + onClick 是 Tab 不到的）");
has(itemHead, 'type: "button"', "button 显式 type=button（不会被表单语义默认成 submit）");
has(tileRegion, '"aria-label": `放大 ', "条目有 aria-label（读屏能说出放大哪张）");
has(tileRegion, "onError: () => setGalleryBroken(", "缩略图挂了 onError（取不到时换成文字，不是破图图标）");
for (const attr of [
	'"data-outpaint-gallery": "true"',
	'"data-outpaint-gallery-error": "true"',
	'"data-outpaint-gallery-head": "true"',
	'"data-outpaint-gallery-empty": "true"',
	'"data-outpaint-gallery-strip": "true"',
	'"data-outpaint-gallery-missing": "true"',
]) has(galleryRegion, attr, `画廊有 ${attr} 这一处挂点（空态 / 失败态 / 步骤图都能单独断言）`);
for (const attr of [
	'"data-outpaint-gallery-thumb": "true"',
	'"data-outpaint-gallery-step"',
]) has(tileRegion, attr, `格子有 ${attr} 这一处挂点（0.9.3 ⑤⑦：条目构造器提出成函数，挂点跟着挪到 tileRegion）`);

/* ---------- §4 状态不进提交 ---------- */
section("4. 画廊状态一个字都不进提交 body（界面归界面，wire 归 wire）");
{
	const target = { sessionId: "s1", cwd: "C:/w", workflow: "W", image: "C:/w/a.png" };
	const draft = {
		mode: "pixels",
		pads: { left: 128, right: 128, top: 64, bottom: 64 },
		ratios: { left: 0, right: 0, top: 0, bottom: 0 },
		ratio: "9:16",
		mp: 1,
		width: 1024,
		height: 1024,
		scale: 1,
		snap: 16,
		count: 2,
		prompt: "p",
	};
	const body = api.outpaintRunBodyOf(target, draft, { width: 1024, height: 768, name: "a.png" });
	const keys = Object.keys(body);
	eq(keys.some((key) => /gallery|files|debug|view|zoom|pan|step/i.test(key)), false, `body 里没有任何画廊/视角/步骤类字段：${keys.sort().join(",")}`);
	has(keys.join(","), "padsPx", "画廊加完之后 pixels 档仍然发 padsPx（wire 语义没被动过）");
	eq(body.padsPx, { left: 128, right: 128, top: 64, bottom: 64 }, "四边的值也与画廊无关（同一份 draft 推出来的）");
}

console.log(`\noutpaint inline-gallery verify: ${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
