#!/usr/bin/env node
/*
 * tests/probe-0.9.3-recon.mjs — 0.9.3 勘探探针（T1 · docs/0.9.3-exploration.md 的证据半边）
 *
 * 这是什么：用户真机验收 0.9.2 后新报的十条里，最可疑的几条用**离线**手段实证。
 *   PANEL A（①）：原图 URL 到底为什么签不出来 —— 真模块 outpaintSourceUrl / outpaintSourceGuard /
 *                 readImageSizeFromPath 对同一份字节、只差扩展名的两个文件给出相反结论。
 *   PANEL B（④）：「固定像素」「固定比例」两族互不联动 —— 现势求值卡片纯换算段，改一条边的百分比
 *                 把另一族三条边静默丢掉；再用服务端 resolveOutpaintGeometry 证明「只发 padsPx」
 *                 与「发 ratios」在服务器上等价（⇒ 单一几何真源不需要动服务端）。
 *   PANEL C（⑧）：拖原图右下角改原画大小 → 目标分辨率跟着缩 —— 现势求值 outpaintScaleDragOf +
 *                 outpaintPreviewOf，并验证「scale 拖拽同时重算四边」这一裁定在现有原语下成立。
 *   PANEL D（⑩）：snap=5 时输入「100」被夹断 —— 按 patchPads 的调用形状逐字符模拟受控 input，
 *                 证明首字符被吸成 0 后用户再也打不进去；箭头步进同样被吞。
 *   PANEL E（②③⑤⑥⑦⑨）：这些条要的是**事实清单**（注入机制三处、画廊单槽、卡片 run 无 callId/turnId、
 *                 无 localStorage 记忆、行标签带激活态），用源码/模块的轻量断言钉住，不重抄既有套件。
 *
 * 纪律：
 *   · 离线：不起 HTTP、不连 8188、不 import 宿主、不写仓库（夹具落 os.tmpdir()，跑完删）。
 *   · 不改产品代码，也不改 tests/ 既有套件。这一段是新文件。
 *   · 求值卡片纯换算段的做法与 tests/outpaint_form_fixture_test.cjs:566-619 完全同源（同一对 marker、
 *     同一套「无 DOM 才能现势求值」的前提），这里只取本探针需要的子集。
 *   · 断言的口径是「0.9.2 现状 = 真机症状」，即这些断言在 0.9.3 修好后应当**翻面**；每条都写了
 *     修好后应当改成什么（见 docs/0.9.3-exploration.md），所以别把它们当成长期回归钉。
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname, extname, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

let passed = 0;
const failures = [];
const notes = [];
const ok = (cond, label) => {
	if (cond) {
		passed += 1;
		return true;
	}
	failures.push(label);
	return false;
};
const eq = (actual, expected, label) => ok(Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected), `${label} — got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
const note = (text) => {
	notes.push(text);
	console.log(`  · ${text}`);
};
const head = (title) => console.log(`\n=== ${title} ===`);

/* ---------------------------------------------------------------- 夹具字节（自己拼，不依赖任何外部图） */

/** 最小 PNG 头：签名 + IHDR（宽/高在 16/20）。readImageDims 与 sniffImageMediaType 都只认这些字节，不校 CRC。 */
const pngBytes = (width, height) => {
	const buf = Buffer.alloc(33);
	[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].forEach((b, i) => buf.writeUInt8(b, i));
	buf.writeUInt32BE(13, 8);
	buf.write("IHDR", 12, "ascii");
	buf.writeUInt32BE(width, 16);
	buf.writeUInt32BE(height, 20);
	buf.writeUInt8(8, 24);
	buf.writeUInt8(6, 25);
	return buf;
};
/** 最小 BMP：「BM」+ 宽度在 18、高度在 22（lib/pixels.js:94 那条分支）。 */
const bmpBytes = (width, height) => {
	const buf = Buffer.alloc(30);
	buf.write("BM", 0, "ascii");
	buf.writeUInt32LE(width, 18);
	buf.writeInt32LE(height, 22);
	return buf;
};
/** 最小 GIF87a：宽在 6、高在 8。 */
const gifBytes = (width, height) => {
	const buf = Buffer.alloc(13);
	buf.write("GIF87a", 0, "ascii");
	buf.writeUInt16LE(width, 6);
	buf.writeUInt16LE(height, 8);
	return buf;
};

/* ---------------------------------------------------------------- 服务端真模块（同一份规则，不是复刻） */

const routes = await import(pathToFileURL(join(ROOT, "lib", "routes", "outpaint.js")).href);
const outpaint = await import(pathToFileURL(join(ROOT, "lib", "outpaint.js")).href);
const runtime = await import(pathToFileURL(join(ROOT, "lib", "runtime.js")).href);
const {
	outpaintSourceUrl,
	outpaintSourceGuard,
	outpaintSourceRoots,
	outpaintRunParams,
	OUTPAINT_SOURCE_MIME_BY_EXT,
	OUTPAINT_ATTACHMENTS_ROOT,
} = routes;
const { readImageSizeFromPath, resolveOutpaintGeometry, ratioExpandToPixels } = outpaint;
const { sniffImageMediaType, busJobAttribution } = runtime;

/* ---------------------------------------------------------------- 卡片纯换算段：现势求值（同 outpaint_form_fixture_test 的做法） */

const clientSource = readFileSync(join(ROOT, "client", "index.js"), "utf8");
const SECTION_START = "/* ---- 0.9.0 扩图卡 · 常量 + 纯换算段";
const SECTION_END = "/* ---- /0.9.0 扩图卡 · 常量 + 纯换算段";
const secStart = clientSource.indexOf(SECTION_START);
const secEnd = clientSource.indexOf(SECTION_END);
ok(secStart > 0 && secEnd > secStart, "卡片纯换算段有成对 marker（②④⑧⑨⑩ 的现势求值靠它）");
const WANTED = [
	"outpaintPreviewOf", "outpaintEquivalentOf", "outpaintDistributeOf", "outpaintCanvasFromPadsOf",
	"outpaintRatioPxOf", "outpaintPadIntOf", "outpaintSnapStepOf", "outpaintSnapCeilOf",
	"outpaintScaleDragOf", "outpaintBodyDragOf", "outpaintFrameDragOf", "outpaintFrameGeomOf",
	"outpaintInputPadOf", "outpaintInputSideOf", "outpaintPercentInputOf", "outpaintRatioPercentOf",
	"outpaintPercentEchoOf", "outpaintLinkedPadsOf", "outpaintLinkedCanvasOf", "outpaintRunBodyOf",
	"outpaintSourceIssueOf", "OUTPAINT_FORM_ROW_MODE", "OUTPAINT_FORM_VIEW_RESET", "OUTPAINT_FORM_GALLERY_MAX",
];
let api = null;
if (secStart > 0 && secEnd > secStart) {
	const section = clientSource.slice(secStart, secEnd);
	ok(!/\bh\(/.test(section) && !section.includes("window.") && !section.includes("React."), "该段无 DOM/React/window ⇒ 可离线现算");
	// eslint-disable-next-line no-new-func
	api = new Function(`${section}\nreturn { ${WANTED.join(", ")} };`)();
	ok(WANTED.every((name) => api[name] !== undefined), "探针要用的卡片纯函数全部可见");
}

const SOURCE_SIZE = { width: 800, height: 600, name: "src.png" };
const draftOf = (over) => ({
	mode: "pixels",
	pads: { left: 0, right: 0, top: 0, bottom: 0 },
	ratios: { left: 0, right: 0, top: 0, bottom: 0 },
	ratio: "1:1",
	mp: 1,
	width: null,
	height: null,
	scale: 1,
	snap: 0,
	count: 1,
	prompt: "p",
	...over,
});

const tmp = mkdtempSync(join(tmpdir(), "dsh-093-recon-"));

/* ================================================================ PANEL A · ① 原图 URL 链路 */

head("A · ① 预览表里原图渲染不出来：铸 URL 与读回都卡在【扩展名白名单】，不是载荷映射");

const pngAbs = join(tmp, "src.png");
const noExtAbs = join(tmp, "src-noext"); // 同一批字节，没有扩展名 —— DSH 附件对象就是这个形状（内容寻址、无扩展名）
const binAbs = join(tmp, "src.bmp");
writeFileSync(pngAbs, pngBytes(640, 480));
writeFileSync(noExtAbs, pngBytes(640, 480));
writeFileSync(binAbs, bmpBytes(640, 480));

// A1 尺寸半边：按魔数量尺寸，扩展名不参与 ⇒ 所以卡片能画尺寸框、能算 padRule。
const dimsNoExt = readImageSizeFromPath(noExtAbs);
ok(dimsNoExt !== null && dimsNoExt.width === 640 && dimsNoExt.height === 480,
	`A1 无扩展名的 PNG 仍然量得出尺寸（lib/outpaint.js:341 readImageSizeFromPath 按魔数）— got ${JSON.stringify(dimsNoExt)}`);

// A2 铸 URL 半边 —— 0.9.2 的病灶 + 0.9.3 ① 修复后的口径（t2 落地后本行按修复后断言）。
//   0.9.2 现状（勘探时钉的）：同一份字节、只少一个扩展名 ⇒ outpaintSourceUrl 直接交 null
//   （旧 outpaintSourceEligible 只问 extname，:246），这就是用户那句「原图URL签不出来」的上游。
//   修复后（0.9.3 t2）：铸与读共用 outpaintSourceMediaType —— 有扩展名只认白名单，无扩展名按文件头兜底，
//   所以这张无扩展名 PNG 必须铸得出票，而且这张票必须读得回来（下面 A3 那一半）。
const mintedNoExt = outpaintSourceUrl({ image: noExtAbs, sessionId: "s-093", cwd: tmp });
ok(typeof mintedNoExt === "string" && mintedNoExt.startsWith("/comfyui/outpaint/source?"), `A2(0.9.3 ① 修复后) 无扩展名的位图也铸得出取票 URL — got ${JSON.stringify(mintedNoExt)}`);
const mintedPng = outpaintSourceUrl({ image: pngAbs, sessionId: "s-093", cwd: tmp });
ok(typeof mintedPng === "string" && mintedPng.startsWith("/comfyui/outpaint/source?"), `A2b 有扩展名（.png）就铸得出 URL — got ${JSON.stringify(mintedPng)}`);

// A3 读回半边 —— 0.9.2 这里 400，文案自己承认是扩展名的事（「收到扩展名「无扩展名」」）。
//   修复后同一批字节必须放行，且 mime 按内容给出（不是 octet-stream，挂 <img> 才不会被 nosniff 拒掉）。
const guardNoExt = outpaintSourceGuard({ image: noExtAbs, roots: [tmp] });
eq(guardNoExt.error, null, `A3a(0.9.3 ① 修复后) 读回侧与铸票侧同一条谓辞：无扩展名的位图在根内放行 — ${guardNoExt.error}`);
eq(guardNoExt.mime, "image/png", "A3b(0.9.3 ① 修复后) 无扩展名的响应类型按文件头给 image/png");
eq(guardNoExt.code, "ok", "A3c 资格判定带码（ok），卡片对着码显示中文，不再对着 null 猜三因");
// 反面对照：无扩展名 + 内容也不是位图 ⇒ 仍然拒，而且必须说得出为什么（这条是 ① 的中文诊断闸）。
const junkNoExt = join(tmp, "src-noext-junk");
writeFileSync(junkNoExt, "this is not an image at all, just text");
const guardJunk = outpaintSourceGuard({ image: junkNoExt, roots: [tmp] });
eq(guardJunk.errorCode, 400, "A3d 无扩展名且不是位图 ⇒ 仍然 400（放开的是类型判定，不是范围）");
ok(typeof guardJunk.error === "string" && guardJunk.error.includes("没有扩展名"), `A3e 拒绝文案说得出为什么（不是「无扩展名」那种问懵用户的说法）— ${guardJunk.error}`);
eq(guardJunk.code, "not-image", "A3f 失败码 = not-image（board 载荷侧同一码同一份中文）");

// A4 控制组：同一批字节、加个 .png、放在同一个根里 ⇒ 放行。⇒ 「只有扩展名」这一条差异被隔离出来。
const ctrlAbs = join(tmp, "src-copy.png");
copyFileSync(noExtAbs, ctrlAbs);
const guardCtrl = outpaintSourceGuard({ image: ctrlAbs, roots: [tmp] });
eq(guardCtrl.error, null, `A4 控制组（字节相同、只是有 .png 扩展名）在同一个根下放行 — ${JSON.stringify(guardCtrl.error)}`);
eq(guardCtrl.mime, "image/png", "A4b 控制组拿到正确 mime");

// A5 签名能力票那条路本身是好的 ⇒ 卡住真机的只有扩展名闸，不是签名/根。
if (typeof mintedPng === "string") {
	const q = new URL(mintedPng, "http://127.0.0.1");
	const guardSigned = outpaintSourceGuard({
		image: q.searchParams.get("image"),
		sig: q.searchParams.get("sig"),
		sessionId: "s-093",
		cwd: tmp,
		roots: [], // 故意不给任何根：票验得过就不看根（:371 signed 短路）
	});
	eq(guardSigned.error, null, "A5 载荷自己铸的那条带 sig 的 URL 在【无根】条件下也能读通（能力票语义没坏）");
	eq(guardSigned.signed, true, "A5b signed=true");
}

// A6 修法可行性：lib/runtime.js 的 sniffImageMediaType 认这份 PNG，但它【不认 BMP】。
const sniffPng = sniffImageMediaType(readFileSync(noExtAbs));
eq(sniffPng, "image/png", "A6a sniffImageMediaType（lib/runtime.js:293）认无扩展名 PNG 的魔数 ⇒ 改成按内容判定有现成材料");
eq(sniffImageMediaType(readFileSync(binAbs)), undefined, "A6b 同一个 sniffer【不认 BMP】——而 OUTPAINT_SOURCE_MIME_BY_EXT 今天收 .bmp ⇒ 只换 sniffer 会回归 0.9.2 ④ 的 BMP 预览");
ok(OUTPAINT_SOURCE_MIME_BY_EXT.get(".bmp") === "image/bmp", "A6c 现状确实放行 .bmp（所以修复必须是「扩展名优先 + 魔数兜底」，不能只上魔数）");
const dimsBmp = readImageSizeFromPath(binAbs);
ok(dimsBmp !== null && dimsBmp.width === 640, "A6d BMP 的量尺寸半边也认魔数（lib/pixels.js:94）⇒ 三处口径应当统一到「按内容」");

// A7 真机形状（只读，缺就跳过）：宿主附件目录里的对象文件就是【无扩展名】的内容寻址文件。
const attachRoot = OUTPAINT_ATTACHMENTS_ROOT;
if (existsSync(join(attachRoot, "v1", "objects"))) {
	let hit = null;
	let scanned = 0;
	const zones = readdirSync(join(attachRoot, "v1", "objects")).sort();
	for (const zone of zones) {
		if (hit !== null) break;
		const dir = join(attachRoot, "v1", "objects", zone);
		if (!statSync(dir).isDirectory()) continue;
		for (const name of readdirSync(dir)) {
			scanned += 1;
			const abs = join(dir, name);
			if (extname(name) !== "") continue;
			const dims = readImageSizeFromPath(abs);
			if (dims === null) continue;
			hit = { abs, dims, minted: outpaintSourceUrl({ image: abs, sessionId: "s-093", cwd: tmp }) };
			break;
		}
		if (scanned > 400) break;
	}
	if (hit === null) {
		note(`A7 附件目录里前 ${scanned} 个对象没有可读图像（跳过，不影响结论）`);
	} else {
		eq(extname(hit.abs), "", `A7a 真机附件对象无扩展名：${basename(hit.abs).slice(0, 16)}…（${hit.dims.width}×${hit.dims.height}）`);
		// 0.9.2 病灶：这张真机图铸不出 URL（扩展名闸），读回 400 —— 用户因此看见「原图取不到」。
		// 0.9.3 ① 修复后：附件目录本来就在允许根里，类型按文件头认 ⇒ 必须铸得出、也读得回。
		ok(typeof hit.minted === "string" && hit.minted !== "", `A7b(0.9.3 ① 修复后) 宿主附件里那张内容寻址的真图铸得出取票 URL —— 用户那条「原图URL签不出来」就是这一格 — got ${JSON.stringify(hit.minted)}`);
		ok(outpaintSourceRoots({ sessionId: "s-093", cwd: tmp, signed: false }).includes(attachRoot), "A7c 附件目录本来就在允许根里（:314 永远放行）⇒ 根判定不是本次的 blocker");
		const guardReal = outpaintSourceGuard({ image: hit.abs, roots: outpaintSourceRoots({ sessionId: "s-093", cwd: tmp }) });
		eq(guardReal.error, null, `A7d(0.9.3 ① 修复后) 读回侧同一条谓辞：这张真机附件图放行（不是 400 扩展名，也不是根外）— ${guardReal.errorCode} ${guardReal.error}`);
		ok(typeof guardReal.mime === "string" && /^image\//.test(guardReal.mime), `A7e 响应类型按文件头认出来（附件对象是什么格式就给什么 mime，不是 octet-stream）— got ${guardReal.mime}`);
		note(`A7 真机样本：${hit.abs}（${hit.dims.width}×${hit.dims.height}）—— 0.9.2：铸 null / 读回 400；0.9.3 ①：铸票 ${hit.minted === null ? "null" : "OK"} / 读回 ${guardReal.error === null ? "放行" : guardReal.errorCode}`);
		note("A7 病灶（已修）：扩展名闸（旧 outpaintSourceEligible :246 / outpaintSourceGuard :351-355）；修复 = 一条共用谓辞 outpaintSourceMediaType（扩展名优先 + 无扩展名按文件头）");
	}
} else {
	note(`A7 未找到 ${join(attachRoot, "v1", "objects")} ⇒ 真机形状那几步跳过（tmp 夹具那几步已经证明同一条规则）`);
}

/* ================================================================ PANEL B · ④ 两行口径互不联动 */

head("B · ④ 固定像素 / 固定比例：两族各写各的，改一条百分比把另一族三条边静默丢掉");

if (api !== null) {
	const baseDraft = draftOf({ mode: "pixels", pads: { left: 60, right: 140, top: 50, bottom: 70 } });
	const pxBig = api.outpaintPreviewOf(SOURCE_SIZE, baseDraft);
	eq(pxBig && pxBig.canvas, { width: 1000, height: 720 }, "B1 固定像素档：800×600 + 60/140/50/70 ⇒ 画布 1000×720");
	eq(["left", "right", "top", "bottom"].map((edge) => api.outpaintPercentEchoOf(pxBig, edge)), [7.5, 17.5, 8.3, 11.7],
		"B2 这四条边换算成百分比读数就是 7.5 / 17.5 / 8.3 / 11.7（卡片占位显示的就是它）");

	// 用户在「固定比例」行把上边改成 20%（卡片形状：outpaintPercentInputOf ÷100 + mode 切到 ratio，见 :10886-10894）
	const ratioDraft = {
		...baseDraft,
		mode: api.OUTPAINT_FORM_ROW_MODE.ratios,
		ratios: { ...baseDraft.ratios, top: api.outpaintPercentInputOf(20, api.outpaintRatioPercentOf(baseDraft.ratios.top)) },
	};
	eq(ratioDraft.ratios.top, 0.2, "B3a 输入 20 ⇒ draft.ratios.top = 0.2（线上 ratios 口径，:10892）");
	const afterRatio = api.outpaintPreviewOf(SOURCE_SIZE, ratioDraft);
	// 【0.9.3 改钉（旧→新）】旧钉 B3b：改一条百分比 ⇒ 左右下三条像素边距当场作废，画布从 1000 掉回 800（④ 的病根）。
	// 0.9.3：比例行写回的也是同一份整数 pads（单一真源），draft.ratios 降级为派生显示 ⇒ 换行不再改画布。
	eq(afterRatio && afterRatio.canvas, { width: 1000, height: 720 }, "B3b（0.9.3）改比例行不再作废另一族：画布仍 1000×720");
	eq(afterRatio && afterRatio.pads, { left: 60, right: 140, top: 50, bottom: 70 }, "B3c（0.9.3）生效四边就是 pads 那一份（ratios 不再是第二真源；队长裁定 8）");
	// 【0.9.3 改钉（旧→新）】旧钉 B3d 是「框里 60/140/70、图里 0/0/0」两套数同屏的症状记录 ⇒ 同源之后这条病没了
	note("B3d（0.9.3）两行同源：像素行 value=draft.pads、比例行 value 由同一份 pads 现算 ⇒ 「框里一套、图里一套」不再同屏");

	// 反向：回到像素行改左边，比例行那 20% 也被忽略
	const backDraft = { ...ratioDraft, mode: api.OUTPAINT_FORM_ROW_MODE.pads, pads: { ...ratioDraft.pads, left: 100 } };
	const backP = api.outpaintPreviewOf(SOURCE_SIZE, backDraft);
	eq(backP && backP.canvas, { width: 1040, height: 720 }, "B4a 再回像素行改左边 100 ⇒ 画布整个按 pads 族重算（1040×720，上一轮那条 20% 当作没发生）");
	eq(api.outpaintPercentEchoOf(backP, "top"), 8.3, "B4b 此时上边的【生效】百分比是 8.3%，而比例行框里显示的还是 draft 的 20（:11412 用 draft.ratios） ⇒ 两行永远有一个是旧的");

	// 已存在但没接线的联动种子：outpaintLinkedPadsOf（今天只服务「目标分辨率」那一行）
	const linkedPx = api.outpaintLinkedPadsOf({ width: 800, height: 600 }, { mode: "ratio", ratios: { left: 0.075, right: 0.175, top: 0.2, bottom: 0.117 } });
	eq(linkedPx, { left: 60, right: 140, top: 120, bottom: 70 }, "B5a outpaintLinkedPadsOf（:9672）已经能把百分比按【缩放后的原边】折算成四边像素（联动数学现成，只是没接进 patchPads/patchRatios）");

	// 服务端等价性：单一几何真源（永远发 padsPx）不需要改服务端
	const viaRatios = resolveOutpaintGeometry({ sourceWidth: 800, sourceHeight: 600, mode: "pixels", ratios: { left: 0.075, right: 0.175, top: 0.2, bottom: 0.117 }, snap: 0, scale: 1 });
	const viaPads = resolveOutpaintGeometry({ sourceWidth: 800, sourceHeight: 600, mode: "pixels", padsPx: linkedPx, snap: 0, scale: 1 });
	eq(viaPads.geometry.canvas, viaRatios.geometry.canvas, `B5b 服务端 mode=pixels 下「发 ratios」与「发折算后的 padsPx」画布相同（${JSON.stringify(viaRatios.geometry.canvas)}）⇒ ④ 的单一真源只动客户端`);
	eq(viaPads.geometry.padsPx, linkedPx, "B5c 发 padsPx 时服务端原样采纳四边（lib/outpaint.js:535-547 先取显式 pads，缺一份才回落到 ratios）");
	eq(ratioExpandToPixels(800, 0.075), 60, "B5d ratioExpandToPixels(800, 0.075) = 60 ⇒ 卡片那条折算与服务端同一条口径");

	// 提交体现在发的是哪一族（④ 落地后要改成永远发 padsPx）
	const wireRatio = api.outpaintRunBodyOf({ sessionId: "s", cwd: tmp, workflow: "W", image: pngAbs }, ratioDraft, SOURCE_SIZE);
	const wirePx = api.outpaintRunBodyOf({ sessionId: "s", cwd: tmp, workflow: "W", image: pngAbs }, baseDraft, SOURCE_SIZE);
	eq(wireRatio.mode, "pixels", "B6a 固定比例行线上仍是 mode=pixels（:9702 wire 口径）");
	// 【0.9.3 改钉（旧→新）】旧钉 B6b：固定比例行发 ratios、不发 padsPx。
	// 0.9.3 ④（裁定 8）：两行一律发 padsPx（B5c 已证服务端等价），ratios 不上线。
	ok(Object.prototype.hasOwnProperty.call(wireRatio, "padsPx") && !Object.prototype.hasOwnProperty.call(wireRatio, "ratios"), "B6b（0.9.3）固定比例行也发 padsPx、不发 ratios");
	ok(Object.prototype.hasOwnProperty.call(wirePx, "padsPx"), "B6c 固定像素行发 padsPx");
	eq(wireRatio.snap, 0, "B6d 提交体带 snap（⑩ 改输入缓冲后仍要带上，服务端吸附语义不变）");
}

/* ================================================================ PANEL C · ⑧ 拖原图角把目标分辨率也拖小了 */

head("C · ⑧ 拖原图右下角缩放：scale 只改 scale ⇒ 固定像素/固定比例档的画布 = 原图×scale + 四边，跟着缩");

if (api !== null) {
	const padDraft = draftOf({ mode: "pixels", pads: { left: 60, right: 140, top: 50, bottom: 70 } });
	const before = api.outpaintPreviewOf(SOURCE_SIZE, padDraft);
	eq(before.canvas, { width: 1000, height: 720 }, "C1 拖之前：画布 1000×720");
	const drag = api.outpaintScaleDragOf(before, SOURCE_SIZE, 1, { x: -200, y: -150 }, 0);
	// 【0.9.3 改钉（旧→新）】旧钉 C2：patch 只有 scale 一个字段（0.9.2 夹具 :947-953 钉死的那颗）。
	// 0.9.3 ⑧：outpaintScaleDragOf 另捎 base（拖之前落点的原图边长，供卡片把四边按拖前相对比例摊回去）；
	// base 在 outpaintDragPatchOf 里被摘掉，绝不进 draft —— 目标分辨率档另外用 outpaintScaleFreezeCanvasOf 定格画布。
	eq(Object.keys(drag.patch), ["scale", "base"], "C2（0.9.3）scale 拖拽 patch = {scale, base}（base 由卡片摘，不进 draft）");
	note(`C2b 这次拖出来的 scale = ${drag.patch.scale}`);
	const after = api.outpaintPreviewOf(SOURCE_SIZE, { ...padDraft, ...drag.patch });
	eq(after.canvas, { width: 800, height: 570 }, "C3 松手后目标画布变成 800×570（= 600+60+140 / 450+50+70）—— 「目标分辨率也跟着缩小」=真机⑧，根因就是这条相加（这一组里高从 720 掉到 570；宽恰好仍是 800，因为本次缩掉的 200 恰等于横向边距之和）");
	eq(after.scaledSource, { width: 600, height: 450 }, "C3b 原图块确实按 scale 缩到 600×450（四边原样保留 ⇒ 画布只能跟着缩）");
	const linked = api.outpaintLinkedCanvasOf(SOURCE_SIZE, { ...padDraft, ...drag.patch });
	eq(linked, { width: 800, height: 570 }, "C4 「目标分辨率」那行的 placeholder / 提交联动值也一起缩（outpaintLinkedCanvasOf :9689）⇒ 第二个可见症状同源");

	// 裁定验证：拖角时同时把四边按【拖之前的画布】重算（outpaintDistributeOf 现成），目标分辨率就能守住
	const fixedPads = api.outpaintDistributeOf({ width: 1000, height: 720 }, after.scaledSource, []);
	note(`C5a 保住画布所需的四边（distributePads 逆算）= ${JSON.stringify(fixedPads)}`);
	const fixed = api.outpaintPreviewOf(SOURCE_SIZE, { ...padDraft, scale: drag.patch.scale, mode: "pixels", pads: fixedPads });
	eq(fixed.canvas, { width: 1000, height: 720 }, "C5b 同一份画布 + 重算的四边 ⇒ 目标分辨率不变（⑧ 的实现建议在现有原语下成立，纯客户端）");
	ok(fixed.scaledSource.width === 600, "C5c 原图块仍是缩放后的 600（用户要的「拖角只改原图大小」）");

	// 目标比例/目标分辨率档不受此影响（四边由 distribute 居中）：这条对照要留着，免得一刀切改错档
	const trDraft = draftOf({ mode: "targetRatio", ratio: "1:1", mp: 1, snap: 0 });
	const trBefore = api.outpaintPreviewOf(SOURCE_SIZE, trDraft);
	const trAfter = api.outpaintPreviewOf(SOURCE_SIZE, { ...trDraft, ...api.outpaintScaleDragOf(trBefore, SOURCE_SIZE, 1, { x: -200, y: -150 }, 0).patch });
	eq(trAfter.canvas, trBefore.canvas, "C6 目标比例/目标分辨率档的画布本来就不随 scale 变（四边由 distributePads 居中）⇒ ⑧ 的补丁只该打在 pixels/ratio 两档");

	// ② 的另一半事实：改四边的「拖原图本体」换算还在，但卡片不挂它
	const bodyDrag = api.outpaintBodyDragOf(before, "pixels", { x: 40, y: 0 }, 0);
	eq(bodyDrag.patch.pads, { left: 100, right: 100, top: 50, bottom: 70 }, "C7a outpaintBodyDragOf（:9872）仍会做「画布守恒 + 重分配四边」：拖 40px ⇒ 左 60→100、右 140→100");
	eq(bodyDrag.patch.canvas === undefined, true, "C7b 它的 patch 不动画布 ⇒ ② 要的「拖原图=同时调四边、视角不动」数学是现成的");
	// 【0.9.3 改钉（旧→新）】旧钉 C7c：`outpaintBodyDragOf(before,"targetRatio",...).switched === true`
	//（0.9.2 的换算会把目标比例档切成固定像素，那条副作用正是 0.9.2 摘掉挂载的理由）。
	// 队长裁定 6：② 重接时【不跨档】⇒ 非 pixels/ratio 档一律返回 null，卡片退回平移。
	eq(api.outpaintBodyDragOf(before, "targetRatio", { x: 40, y: 0 }, 0), null, "C7c（0.9.3）目标比例档下 body 换算返回 null（不跨档、不改 draft.mode）");
	// 【0.9.3 改钉（旧→新）】旧钉 C8：`!beginDrag("body")`（0.9.2 摘掉挂载）→ 新钉：必须挂上（语义＝同时改四边）。
	ok(/beginDrag\("body", ""\)/.test(clientSource), "C8（0.9.3）原图块重新挂上 body 拖（②：拖原图 = 同时改四边，不是平移）");
	const panHits = (clientSource.match(/onPointerDown: beginPan/g) || []).length;
	// 【0.9.3 改钉（旧→新）】旧钉 C8b：2 处 beginPan（画布 + 原图块）→ 新钉 1 处（只剩画布空白）
	eq(panHits, 1, "C8b（0.9.3）onPointerDown: beginPan 只剩画布空白一处（原图块改挂 beginSourceDrag ⇒ 拖空白仍平移）");
	const ghostAt = clientSource.indexOf('"data-outpaint-source-ghost": "true"');
	const scaleHandleAt = clientSource.indexOf('"data-outpaint-scale-handle": "true"');
	const frameHandleAt = clientSource.indexOf('"data-outpaint-frame-handle": "true"');
	ok(ghostAt > 0 && scaleHandleAt > ghostAt && frameHandleAt > ghostAt, "C9 渲染顺序：原图块在前、缩放柄/尺寸框手柄在后 ⇒ 同一条 DOM 序列里手柄赢过原图拖拽（② 要的是命中带，不是 z 序反转）");
}

/* ================================================================ PANEL D · ⑩ 像素吸附把输入夹断 */

head("D · ⑩ snap=5 输「100」：受控 input 每次按键都过一遍夹取+吸附 ⇒ 首字符被吸成 0，之后再也打不进");

if (api !== null) {
	const win = { min: -3000, max: 3000 };
	/** 受控 number input 的真实形状：value 来自 draft（:11358），onChange 每按键把【当前显示串 + 新字符】交给 patch（:11364），
	 *  patchPads 当场夹取+吸附写回（:10884）⇒ 下一键的起点是吸附后的显示值，不是用户心里那串。 */
	const typeSequence = (startValue, digits, snap) => {
		const trace = [];
		let display = String(startValue);
		for (const digit of digits) {
			const raw = display + digit;
			const next = api.outpaintInputPadOf(raw, snap, win, Number(display));
			trace.push({ raw, next });
			display = String(next);
		}
		return { display, trace };
	};
	const withSnap = typeSequence(0, "100", 5);
	note(`D1a snap=5 逐键轨迹：${withSnap.trace.map((t) => `${t.raw}→${t.next}`).join("  ")}`);
	eq(withSnap.display, "0", "D1 从 0 起敲「100」，snap=5 下最终停在 0 —— 首字符 1 被 outpaintSnapStepOf 吸成 0，之后每一键的起点又回到 0 ⇒ 永远打不进 100");
	const fromEmpty = typeSequence("", "100", 5);
	note(`D1b 先清空再敲「100」：${fromEmpty.trace.map((t) => `${t.raw}→${t.next}`).join("  ")}`);
	eq(fromEmpty.display, "0", "D2 清空后同样打不进（outpaintInputPadOf :10198 把空串回落到旧值，旧值就是 0）");
	const noSnap = typeSequence(0, "100", 0);
	eq(noSnap.display, "100", "D3 snap=0 时同样的按键序列能打出 100 ⇒ 症状由吸附造成，不是受控组件本身");

	// 箭头步进
	eq(api.outpaintInputPadOf(1, 5, win, 0), 0, "D4a 从 0 按↑（浏览器给 1）⇒ 又被吸回 0：「上下箭头也不生效」=同一条吸附");
	// 【0.9.3 改钉（旧→新）】旧钉 D4b：outpaintInputPadOf(101,5) 吸回 100（步进 1 在这档里无效）。
	// 0.9.3 ⑩（裁定 4）：提交只做「贴边归零」，其余保留用户整数 ⇒ 101 就给他 101，箭头步进 1 才有意义。
	eq(api.outpaintInputPadOf(101, 5, win, 100), 101, "D4b（0.9.3）101 不再被吸回 100（不做整除吸附，箭头步进 1 生效）");
	eq(api.outpaintInputPadOf(101, 0, win, 100), 101, "D4c snap=0 时箭头步进 1 正常 ⇒ 修复要让箭头这条路绕开吸附（用户方向二里的「步进 1」）");

	// 目标分辨率那行同样中招：先夹 64..4096 再吸格
	const resTrace = [];
	let resDisplay = "";
	for (const digit of "1024") {
		const raw = resDisplay + digit;
		const next = api.outpaintInputSideOf(raw, 5);
		resTrace.push(`${raw}→${next}`);
		resDisplay = String(next);
	}
	note(`D5a（0.9.2 那套「逐键夹+吸」的复现，0.9.3 已不按这条走）目标分辨率输「1024」snap=5：${resTrace.join("  ")}`);
	// 【0.9.3 改钉（旧→新）】旧钉 D5：resDisplay 卡在 "4095"（1024 在 snap=5 档根本进不去）。
	// 0.9.3 ⑩：键入途中走缓冲、框里原样保留；提交只走 64..4096 闸（outpaintInputSideOf ⇒ outpaintResIntOf），不吃整除吸附。
	eq(api.outpaintInputSideOf("1024", 5), 1024, "D5（0.9.3）目标宽高提交口径：1024 原样通过（旧钉卡在 4095 ⇒ 整除吸附已摘）");
	eq(api.outpaintInputSideOf(1024, 0), 1024, "D5b snap=0 时 1024 正常 ⇒ 同一味药");

	// 现成的缓冲先例：0.6.0 C3 入口的 mp/count「失焦或回车才存，打字途中不写入」
	const commitPrecedent = (clientSource.match(/失焦或回车才存/g) || []).length;
	ok(commitPrecedent >= 1, `D6 本文件已有「失焦或回车才存，打字途中不写入」的先例（命中 ${commitPrecedent} 处）⇒ ⑩ 的输入缓冲不是新发明，是接同一条纪律`);
	eq(api.outpaintSnapStepOf(1, 5), 0, "D7 夹断的那一步就是 outpaintSnapStepOf（:9793 Math.round(v/step)*step）：1 → 0");
}

/* ================================================================ PANEL E · ②③⑤⑥⑦⑨ 的事实清单（轻量钉） */

head("E · ⑤⑥⑦③⑨② 的机制事实：三处注入各走各的、卡片画廊只有一格、卡片 run 没有 callId/turnId");

/* E1 注入机制（回答 ⑥ 那句「是否复用统一方案注入在会话结尾」） */
const tailInjects = (clientSource.match(/slots\.inject\("conversation\.chat\.turnTail"/g) || []).length;
const nodeInjects = (clientSource.match(/slots\.inject\("conversation\.chat\.node"/g) || []).length;
eq(tailInjects, 2, "E1a 回合尾（turnTail）恰两处注入：comfyui.retry + comfyui.gallery");
// 【0.9.3 改钉（旧→新）】旧钉 E1b：chat.node 注入 3 处 → 新钉 4 处（0.9.3 在卡内注入链上新增一处渲染器；出处留给 t5/t7 复核）
// 【0.9.6 改钉（旧→新）】旧钉 4 处 → 新钉 5 处：0.9.6 需求②（T7/C2）新增第 5 处 chat.node 注入
// = disposeInpaintRenderer（client/index.js，与扩图/tts/工具结果卡同一条 keyed 子槽）。⚠️ 这条正则数的是
// 【字面量出现次数】，它另命中 client/index.js 注释里的字面量一处（那句「工具结果卡内联（slots.inject(
// "conversation.chat.node")，本卡就是它）」）⇒ 4 处真注入 + 1 处注释，计数钉按字面量口径来。
eq(nodeInjects, 5, "E1b（0.9.6）chat.node 注入 5 处（旧钉 4 处 ⇒ 局部重绘编辑器卡多一处渲染器；含注释里那处字面量）");
ok(/name: "conversation\.chat\.turnTail", id: "comfyui\.retry", order: 80/.test(clientSource), "E1c retry 按钮 = turnTail 注入（id comfyui.retry, order 80）");
ok(/name: "conversation\.chat\.turnTail", id: "comfyui\.gallery", order: 70/.test(clientSource), "E1d 回合尾画廊 = 另一处 turnTail 注入（id comfyui.gallery, order 70）");
ok(/disposeOutpaintRenderer = slots\.inject\("conversation\.chat\.node"/.test(clientSource), "E1e 扩图预览表卡 = chat.node keyed 子槽里的工具结果卡（不是回合尾）");
const liveSources = (clientSource.match(/new EventSource\(/g) || []).length;
eq(liveSources, 1, "E1f 全文件只有一条 EventSource（/comfyui/progress，:1617）⇒ 实时产物是第三条机制，不在会话流里");
ok(/const subscribeLive = \(listener, sessionId\) => \{/.test(clientSource) && /const useLiveSnapshot = \(sessionId\) => \{/.test(clientSource),
	"E1g 实时快照靠 subscribeLive/useLiveSnapshot 分发（按 sessionId 申报）⇒ 扩图卡要接实时，这条通道现成");
note("E1 结论：三条互不复用的注入 —— ①工具结果内联卡（chat.node）②回合尾（turnTail：重抽按钮 + 回合画廊）③实时产物 dock/live 流。没有「统一在会话结尾注入」这回事。");

/* E2 ⑤：卡片画廊只有一个槽，提交即取代 */
const cardStart = clientSource.indexOf("function ComfyOutpaintFormCard(");
const cardEnd = clientSource.indexOf("function ComfyTtsFormCardSafe(");
ok(cardStart > 0 && cardEnd > cardStart, "E2a 能切出扩图卡整段（画廊/按钮/占位的事实都在这段里读）");
const cardRegion = cardStart > 0 && cardEnd > cardStart ? clientSource.slice(cardStart, cardEnd) : "";
eq((cardRegion.match(/const \[gallery, setGallery\] = useState\(null\);/g) || []).length, 1, "E5a ⑤ 根因：卡片画廊只有一个 gallery state（无轮次数组）");
const setGalleryCalls = (cardRegion.match(/setGallery\(/g) || []).length;
ok(setGalleryCalls >= 3, `E5b ⑤：写它的地方恰是「提交成功覆盖 / 失败覆盖 / 网络错覆盖」三处（命中 ${setGalleryCalls}）⇒ 新轮次取代旧轮次是实现本身`);
// 【0.9.3 改钉（旧→新）】旧钉 E5c：卡片段里没有任何轮次概念（rounds 零命中）→ 新钉：⑤ 的轮次模型已在卡内
ok(/rounds/.test(cardRegion), "E5c（0.9.3）卡片段里有轮次模型（⑤：多轮保留 + 按 cardRun 归位）");
eq(cardRegion.includes("本次产物"), true, "E5d 画廊标题就是「本次产物 N 张」（语义上只留最近一轮）");

/* E3 ⑥：卡内没有重抽按钮；重抽在回合尾；而 /comfyui/retry 重放的是【上一次登记过的工具调用】，卡片自己那次不在登记里 */
// 【0.9.3 改钉（旧→新）】旧钉 E3a：卡段内不含「再次重抽 / 改变提示词重抽 / ComfyRetryActions / /comfyui/retry」（按钮只在回合尾）
// → 新钉（⑥）：两枚重抽按钮就在「生成扩图」同一行；/comfyui/retry 与 ComfyRetryActions 渲染仍必须在卡外。
for (const needle of ["再次重抽", "改变提示词重抽"]) {
	ok(cardRegion.includes(needle), `E3a（0.9.3）扩图卡段内含「${needle}」（⑥：重抽挪到生成旁，同一行）`);
}
eq(cardRegion.includes("/comfyui/retry"), false, "E3a2（保留原钉）卡内不得出现 /comfyui/retry（裁定 3：重抽走卡内 submitOutpaint，不走直跑重试路由）");
eq(/h\(\s*ComfyRetryActions/.test(cardRegion), false, "E3a3（保留原钉）卡内不渲染 ComfyRetryActions（那条会变成模型调用、进回合画廊）");
ok(clientSource.includes("再次重抽") && clientSource.includes("改变提示词重抽"), "E3b ⑥：两枚按钮在本文件别处（回合尾 ComfyRetryActions）");
const serverIndex = readFileSync(join(ROOT, "index.js"), "utf8");
ok(/if \(tool\.name === "comfy_outpaint" && outpaintFlag\(args\?\.preview\)\.value === true\) return run\(args, exec\);/.test(serverIndex),
	"E3c ⑥：preview:true 的 comfy_outpaint 不进重抽快照（index.js:2004）⇒ 回合尾「再次重抽」重放不了一张预览表");
ok(/retryStore\.noteLastCall\(exec, tool\.name, args, sessionCwdOf\(exec\)\);/.test(serverIndex),
	"E3d ⑥：登记点只有工具路 execute 包裹（index.js:2005）⇒ 卡片 POST /comfyui/outpaint/run 那次从没登记过");
const retryRoute = readFileSync(join(ROOT, "lib", "routes", "retry.js"), "utf8");
ok(/const last = retryStore\.lastCall\(sessionId\);/.test(retryRoute) && !/body\.callId/.test(retryRoute),
	"E3e ⑥：/comfyui/retry 只认 sessionId + turnId + mode（same），按会话取 lastCall，没有 callId 维度 ⇒ 卡内重抽只能走「卡片自己重新提交」，不能复用这条路由");
ok(/const RETRY_PRESET_OPTIMIZE = "帮我优化一下提示词后再次生成";/.test(clientSource), "E3f ⑥：「改变提示词重抽」就是把这句发进会话（sendUser 通道），卡内可复用同一句话与同一条通道");
ok(/onClick:[\s\S]{0,200}submitOutpaint\(/.test(cardRegion) && cardRegion.includes('"data-outpaint-redraw": "same"'), "E3g（0.9.3 改钉）旧：onClick: submitOutpaint（裸调用、卡内无重抽）→ 新：生成按钮包了一层（防把 click 事件当轮次说明）调的还是 submitOutpaint；同行有重抽按钮 data-outpaint-redraw");

/* E4 ⑦：卡片那次 run 的总线归属里没有 callId/turnId ⇒ 实时占位挂不回这张卡 */
const formExecShape = {
	signal: { abort: () => {} },
	agent: { session: { id: "s-093", header: { cwd: tmp }, requestHeader: () => undefined }, options: {} },
};
const attribution = busJobAttribution(formExecShape);
	eq(attribution.callId, "", "E4a ⑦：formExec（index.js:817-830）不带 callId ⇒ busJobAttribution（lib/runtime.js:4178）交出的 callId 是空串");
	eq(attribution.turnId, "", "E4b ⑦：turnId 也是空串 ⇒ 内联回合画廊按 callId/turnId 归位，这条作业归不到任何一张卡");
	eq(attribution.origin, "tool", "E4c ⑦：origin=tool（不是 retry）⇒ 它也不会落进回合尾那排「重抽 · 正在生成」行");
ok(!/callId/.test(Object.keys(outpaintRunParams({ sessionId: "s", image: "C:/a.png", prompt: "p", count: 3 })).join(",")),
	"E4d ⑦：outpaintRunParams（lib/routes/outpaint.js:413-445）的白名单里没有 callId/runId 任何标识位 ⇒ 提交侧想把标识带进去得先加字段");
ok(/attempt: \{/.test(readFileSync(join(ROOT, "lib", "runtime.js"), "utf8")) && /total: attemptTotal/.test(readFileSync(join(ROOT, "lib", "runtime.js"), "utf8")),
	"E4e ⑦：服务端每条 attempt 作业都带 attempt:{index,total}（lib/runtime.js:4221-4252）⇒ 占位格宽度所需的信息服务端已经在发");
// 【0.9.3 改钉（旧→新）】旧钉 E4f：卡段完全不读实时快照（subscribeLive/useLiveSnapshot/tileSlotsOf 零命中）
// → 新钉（⑦）：卡内订阅 live，按 job.cardRun 归位、按 attempt.index 逐格填占位
ok(/subscribeLive|useLiveSnapshot|tileSlotsOf/.test(cardRegion), "E4f（0.9.3）扩图卡已接实时快照（⑦：提交即占位、逐张落图）");
eq(api && api.OUTPAINT_FORM_GALLERY_MAX, 16, "E4g ⑦：卡片画廊上限 16（够放 count×轮次，不必为占位改上限）");

/* E5 ③：卡片没有任何持久化；本文件已有 localStorage 先例 */
const lsKeys = [...clientSource.matchAll(/const ([A-Z_]*LS_(?:KEY|PREFIX)[A-Z_]*) = "([^"]+)"/g)].map((m) => `${m[1]}="${m[2]}"`);
note(`E5-③a 本文件现有 localStorage 键：${lsKeys.join(" / ") || "（无）"}`);
ok(lsKeys.length >= 2, "E6a ③：宿主面板偏好 / TTS 次数 / TTS 结果 / TTS 已提交都落 localStorage ⇒ 持久化先例成串，且都按 callId 建键");
ok(!lsKeys.some((k) => /OUTPAINT/i.test(k)), "E6b ③：扩图卡一个持久化键都没有 ⇒ 切出会话再回来必然回到初始参数（真机③）");
// 【0.9.3 改钉（旧→新）】旧钉 E6c：卡片段内零 localStorage 调用 → 新钉（③）：按 sessionId+callId 落 localStorage 卡记忆
ok(cardRegion.includes("localStorage"), "E6c（0.9.3）卡片段用 localStorage 记卡（③：draft/视角/轮次按卡持久化）");
const dts = (() => {
	try {
		return readFileSync(join(ROOT, "node_modules", "@deepseek-ai", "dsh-tools", "lib", "types", "index.d.ts"), "utf8");
	} catch {
		return "";
	}
})();
eq(/(storage|Storage)\s*[:(]/.test(dts), false, "E6d ③：宿主 SDK 类型里没有 storage/persist API ⇒ ③ 的介质只能是浏览器 localStorage（或服务端 sessions 文件），不是宿主存储");

/* E6 ⑨：两行标签现在带激活态 */
ok(/"data-outpaint-row-active": state === "active" \? "true" : "false"/.test(clientSource), "E7a ⑨：行标签用 data-outpaint-row-active 表达激活态（⑨ 要摘掉的就是它，至少对这两行）");
// 【0.9.3 改钉（旧→新）】旧钉 E7b：ratios → "ratio"（两族各一档）→ 新钉（④）：pads/ratios 两行同写 pixels 一族
eq(api && api.OUTPAINT_FORM_ROW_MODE, { pads: "pixels", ratios: "pixels", ratio: "targetRatio", resolution: "resolution" }, "E7b（0.9.3）行键→档位：pads/ratios 都是 pixels（单一真源，④）");
/* 【0.9.3 t17 C 改钉（旧→新）】旧钉 E7c：这句可见 hint「改这里的值就切到本档」在源码里（当时记录的是
   ④/⑨ 要改掉的口径：生效档由「谁最后被改」决定，写在界面上）。
   新钉：队长 m01702 的文案删减把这类解释小字删掉了 ⇒ 这句必须【不在】；同一语义改写在可访问位置
   （行标签 aria-label「改这一行的值就用这一档，不必点标签」+ title 里的取值窗口），所以这里钉的是
   「可见解释删了、可访问说明还在」两面。删文案不是删信息，这条钉就是那本账。 */
eq(clientSource.includes("改这里的值就切到本档"), false, "E7c（t17 C）可见解释小字「改这里的值就切到本档」已删");
eq(clientSource.includes("改这一行的值就用这一档"), true, "E7c（t17 C）同语义仍在行标签 aria-label 里，读屏/悬停不丢");

/* E7 ① 的卡片半边（映射其实没问题） */
ok(/sourceUrl: source && typeof source\.url === "string" \? source\.url : ""/.test(clientSource), "E8a ①：卡片把载荷 source.url 映射成 board.sourceUrl —— 这一环没坏");
ok(/function outpaintSourceIssueOf|const outpaintSourceIssueOf =/.test(clientSource), "E8b ①：outpaintSourceIssueOf 在卡片段里（文案说「尺寸读到了但签不出 URL」= 与 PANEL A 完全对上）");
const issueText = api ? String(api.outpaintSourceIssueOf({ status: "ready", source: { width: 640, height: 480, name: "src-noext" }, sourceUrl: "" }, false)) : "";
// 【0.9.3 改钉（旧→新）】旧钉 E8c/E8d/E8e：卡自己编「原图尺寸读到了但 URL 签不出来」，还把「绝对路径 / 允许根 / 位图白名单 / 32MiB」三种可能并列写在脸上。
// 0.9.3（队长裁定 7）：卡片只转述服务端给的原因 —— 有 sourceReasonText 就原话上屏；没有也只报原因码，不再三因猜测。
const issueWithReason = api ? String(api.outpaintSourceIssueOf({ status: "ready", source: { width: 640, height: 480, name: "src-noext" }, sourceUrl: "", sourceReason: "not-absolute", sourceReasonText: "原图 objects/00/abc.png 不在盘上：/comfyui/outpaint/board 读不到这个文件" }, false)) : "";
ok(issueWithReason.includes("不在盘上"), `E8c（0.9.3）卡片原样转述服务端原因文本：${issueWithReason.slice(0, 120)}`);
ok(!issueText.includes("绝对路径") && !issueText.includes("32MiB"), "E8e（0.9.3）三因猜测文案已删（不再并列写绝对路径 / 允许根 / 位图白名单 / 32MiB）");
ok(issueText.includes("原因码"), "E8d（0.9.3 改钉）旧钉「文案点名原图名」→ 新钉：缺省时也只报「服务端给的原因码」，不自己编原因");

/* ================================================================ PANEL F · ⑦ 实时归属：服务端在发，归属判定把这条作业挡在门外 */

head("F · ⑦ 占位格/实时落盘：服务端逐张落盘并逐张发布，缺的是【卡片那次 run 没有归属键】");

const runtimeSrc = readFileSync(join(ROOT, "lib", "runtime.js"), "utf8");
/* F-A 服务端半边：逐张落盘 + 逐张发布（四类产图各一条），这是 0.4.x F-33 定的纪律。 */
const publishSites = (runtimeSrc.match(/publishLandedFiles\(bus, busJob\.id, files\)/g) || []).length;
eq(publishSites, 4, "F-A1 ⑦：runAttempt 里 images/videos/audios/latents 四条落盘循环各调一次 publishLandedFiles（:4368/:4440/:4447/:4455）⇒ 「分批写文件 + 逐步发布」在服务端【早已成立】（tests/verify-retry-route.mjs:460 把这四个调用点钉成纪律）");
ok(/saveUnique\(outDir, item\.filename, bytes\);\s*\n\s*files\.push\(savedPath\);/.test(runtimeSrc),
	"F-A2 ⑦：每张先 saveUnique 落盘、再挂进 job.files ⇒ 磁盘上早就有，卡上没有纯粹是渲染侧没接");
eq(/attempt: \{ index: attemptIndex, total: attemptTotal \}/.test(runtimeSrc), true, "F-A3 ⑦：每条 attempt 作业带 attempt:{index,total}（F-35，:4239）⇒ 提交即知本轮该出几格");
eq(Object.keys(attribution).join(","), "sessionId,turnId,origin,callId,toolName,retryBatch",
	"F-A4 ⑦：busJobAttribution（:4178）只有这六个归属键 ⇒ 想给「某一次卡片提交」一个精确键，必须往这里加一个字段（服务端改动，加法不是改法）");

/* F-B 客户端半边：内联回合画廊的归属判定（同 tests/verify-inline-gallery.mjs 的取块方式） */
const LM_START = clientSource.indexOf("/* ---- 0.3.0 live-draw helpers");
const LM_END = clientSource.indexOf("/* ---- /live-draw helpers ---- */");
ok(LM_START > 0 && LM_END > LM_START, "F-B0 live-draw helpers 段有起止标记（占位格与成轮的纯函数都在这一段）");
const LH = LM_START > 0 && LM_END > LM_START
	// eslint-disable-next-line no-new-func
	? new Function(`${clientSource.slice(LM_START, LM_END)}
		return { PLACEHOLDER_MAX, attemptTotalOf, tileSlotsOf, inFlightTileArtifacts, inlineSourceOf, inlineSourceInTurn, inlineCluster, inlineRoundsFor };`)()
	: null;
ok(LH !== null && LH.inlineRoundsFor !== undefined, "F-B1 能离线求值 inlineSourceOf / inlineSourceInTurn / inlineRoundsFor / tileSlotsOf / inFlightTileArtifacts");

if (LH !== null) {
	const T0 = 1_700_000_000_000;
	const cardNode = { turn: 7, startedAt: T0, endedAt: T0 + 9000, closed: true, comfy: [{ callId: "callAoutpaint1", name: "comfy_outpaint", when: T0 + 500 }] };
	const cardJob = (index, total, files, over) => ({
		key: `p${index}|FLUX.2 Full Outpaint`, promptId: `p${index}`, state: "done", sessionId: "s-093",
		callId: "", turnId: "", origin: "tool", toolName: "", attempt: { index, total }, files,
		startedAt: T0 + index * 1000, endedAt: T0 + index * 1000 + 900, ...(over ?? {}),
	});
	// 真机形态：count=N ⇒ N 条 attempt 作业，每条只带【自己那一张】（publishLandedFiles 挂的是这一 attempt 的 files；
	// 成轮时 inlineRoundsFor 按 attempt.index 把各条的 files 串起来 —— 见 :1028-1030）。
	const now = [cardJob(1, 3, ["a1.png"]), cardJob(2, 3, ["a2.png"]), cardJob(3, 3, ["a3.png"])];

	eq(LH.inlineSourceInTurn(LH.inlineSourceOf(now[0], false), cardNode), false,
		"F-B2 ⑦ 现状：卡片那次 run 的在飞作业【不归任何回合】—— callId/turnId 皆空 + origin 非空 ⇒ 规则4 的时间带兜底在 0.7.1 就被关掉（client/index.js:936）");
	eq(LH.inlineRoundsFor({ jobs: now, artifacts: [] }, cardNode).length, 0, "F-B3 ⑦ 现状：同一批作业在内联回合画廊里【一格都不出】，占位格自然也无从谈起");
	note("F-B4 这条窄化不是意外：tests/verify-inline-gallery.mjs:296 早把它钉死，并写下正解「服务端给直跑盖 turnId」——⑦ 的修法与那条记录同一条");

	const stamped = now.map((job) => ({ ...job, turnId: "7", toolName: "comfy_outpaint" }));
	const one = LH.inlineRoundsFor({ jobs: stamped, artifacts: [] }, cardNode);
	eq(one.length, 1, "F-B5 裁定 A 验证：给那次 run 盖上 turnId + toolName ⇒ 三次抽张【合成一轮】（attempt.index 严格递增，inlineCluster 不切）");
	eq(one[0] && one[0].total, 3, "F-B6 格子宽度直接来自 attempt.total ⇒ 提交即三格，不等文件");
	eq(one[0] && one[0].files, ["a1.png", "a2.png", "a3.png"], "F-B7 三张按 index 序原位填入（落一张顶一格）");
	eq(LH.tileSlotsOf({ total: 3, files: ["a1.png"] }, true), [{ file: "a1.png", index: 1 }, { file: null, index: 2 }, { file: null, index: 3 }],
		"F-B8 tileSlotsOf(total,files,true) 就是「首格填上、后两格灰底」⇒ ⑦ 要的占位格数学现成，一行调用");

	const second = [cardJob(1, 2, ["b1.png"], { turnId: "7", toolName: "comfy_outpaint", startedAt: T0 + 30000, endedAt: T0 + 31000, promptId: "q1", key: "q1|FLUX.2 Full Outpaint" }),
		cardJob(2, 2, ["b2.png"], { turnId: "7", toolName: "comfy_outpaint", startedAt: T0 + 31000, endedAt: T0 + 32000, promptId: "q2", key: "q2|FLUX.2 Full Outpaint" })];
	const two = LH.inlineRoundsFor({ jobs: [...stamped, ...second], artifacts: [] }, cardNode);
	eq(two.length, 2, "F-B9 ⑤ 的『每次提交一轮』在同一份模型里成立：attempt.index 回绕就是新一轮（第 2 次提交 index 从 1 重来 ⇒ 切两轮）");
	eq(two.map((round) => round.total), [3, 2], "F-B10 两轮各带自己的格数（3 与 2），旧轮不会被新轮改写");
	eq(two.map((round) => round.files.join("+")), ["a1.png+a2.png+a3.png", "b1.png+b2.png"], "F-B10b 每轮的清单只含本轮的文件（旧轮的文件不会混进新轮，新轮也不会顶掉旧轮）");

	const hijack = now.concat(second).map((job) => ({ ...job, callId: "callAoutpaint1", turnId: "", toolName: "comfy_outpaint" }));
	const merged = LH.inlineRoundsFor({ jobs: hijack, artifacts: [] }, cardNode);
	eq(merged.length, 1, "F-B11 反证（别拿卡片的 tool callId 当提交键）：两次提交共用同一个 callId ⇒ 按 callId 桶【不切簇】（:1026），两次并成一轮");
	eq(merged[0] && merged[0].files.length, 5, "F-B12 那一轮里塞了五次抽张的六…五张文件（第一轮 3 + 第二轮 2）——正是 0.7.1 修的『后一次挂到前一轮末尾』");
	eq(merged[0] && merged[0].total, 5, "F-B12b 格数被 total>=files.length 那条不变量（:1048）抬成 5 ⇒ 标签与格子一起失真：正在跑的第二轮没有任何占位格可言");
	note("F-B13 所以 ⑤+⑦ 需要的是【每次提交一个键】（卡片自造的 runId，服务端摊进 bus），而不是复用预览卡那次工具调用的 callId");

	const docked = LH.inFlightTileArtifacts([{ state: "running", attempt: { index: 1, total: 3 }, files: [], workflow: "FLUX.2 Full Outpaint", id: "job-1", startedAt: T0 }]);
	eq(docked.length, 1, "F-B14a dock 那条路（inFlightTileArtifacts）今天就能从在飞作业给出一条条目，且【完全不判回合归属】⇒ 卡片只要订阅 live 就能自己铺三格（0.9.3 客户端一侧的最短路径）");
	eq(docked[0] && docked[0].total, 3, "F-B14b 条目里的 total 直接来自 attempt.total（此时一张未落盘也出条目）");
	eq(LH.tileSlotsOf(docked[0], true).filter((slot) => slot.file === null).length, 3, "F-B15 一张没落盘时三格全是灰底占位（dock 里那套「生成中能看到还剩几张」正是这么实现的）");
	eq(LH.PLACEHOLDER_MAX, 16, "F-B16 占位格上限 16（与卡片画廊上限同一数值，⑦ 不必为多轮次改上限——但多轮次×count 会撞，实现卡要么按轮次分行、要么把上限提上去）");
}

/* ---------------------------------------------------------------- 收尾 */

rmSync(tmp, { recursive: true, force: true });

console.log(`\n=== 汇总 ===`);
console.log(`passed=${passed} failed=${failures.length}`);
for (const line of failures) console.log(`  FAIL ${line}`);
if (failures.length > 0) process.exitCode = 1;
console.log(JSON.stringify({
	ok: failures.length === 0,
	passed,
	failed: failures.length,
	panels: {
		A_url: "①：铸 URL 与读回都按扩展名（outpaintSourceEligible :246 / outpaintSourceGuard :351-355），量尺寸按魔数 ⇒ 无扩展名附件对象「尺寸正常、URL 签不出」",
		B_linkage: "④：两族互不联动（outpaintPreviewOf :9484-9496 只读一族），联动数学 outpaintLinkedPadsOf :9672 现成未接线；服务端 pixels 下 padsPx 与 ratios 等价",
		C_scale_target: "⑧：outpaintScaleDragOf :9915 只改 scale ⇒ pixels/ratio 两档画布=原图×scale+四边 跟着缩；distribute 重算四边可守住",
		D_input_snap: "⑩：受控 input 每键过 outpaintInputPadOf（夹取+吸附）⇒ 首字符被吸成 0，箭头步进也被吞；缓冲先例「失焦或回车才存」在同一个文件里",
		E_mechanisms: "②③⑤⑥⑦⑨：注入三处各走各的；卡片画廊单槽无轮次；卡片 run 的 bus 归属 callId/turnId 皆空；卡片无持久化；两行标签带激活态",
	},
}, null, 2));
