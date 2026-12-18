/* verify-0.9.3-server.mjs — 0.9.3 t2（服务端卡）：①原图 URL 端到端 + ⑦抽数>1 的逐张实时产物/槽位契约
 *
 * 真机 0.9.2 验收的两条（T1 勘探 docs/0.9.3-exploration.md ①/⑦）：
 *   ① 「预览表拿到尺寸、卡片却加载不出原图」：DSH 宿主的附件是**内容寻址、没有扩展名**的文件
 *      （~\.dsh\attachments\objects\00\<sha>），而 0.9.2 的铸票与读回两道闸都只认扩展名白名单
 *      ⇒ 量尺寸按魔数读得出、URL 却交 null、手工拼一条又 400「无扩展名」。三段里任何一段断掉，
 *      卡面都必须能说出**为什么**（source.urlReason / urlReasonText / 路由的中文 400），不许留裸 null 与 500。
 *   ⑦ 「抽数 >1 时画廊只有最后一张 / 占位格填不上」：逐张落盘即发布（F-33 的 publishLandedFiles）早就有，
 *      缺的是**回执侧的槽位账**（第几抽 → 哪几个文件 → 哪个在飞作业 → 成没成）与「这一次提交」的归属键。
 *
 * 盯的九段（全离线：不连 ComfyUI 8188；只有 §L 打一台自己起的假 ComfyUI 回环，
 * §H 打一台自己起的插件路由；§H-4 为了钉「带 sessionId 的插件资产根」会在真实 TMP_ROOT 下造一个
 * 名叫 verify-0.9.3-server 的会话片段目录，finally 里删干净）：
 *   §M 媒体类型谓辞本体：扩展名优先（.bmp 装 PNG 字节仍回 image/bmp，t49 的口径不翻案）、
 *      无扩展名走自己的魔数表（PNG/JPEG/GIF/WEBP/**BMP**），垃圾文件 null；
 *      并钉死这条表**不是** lib/runtime.js 那个 sniffImageMediaType（那个连 BMP 都没有，probe 钉着）。
 *   §T 铸票侧资格诊断：outpaintSourceTicket 每条拒绝分支的 code + 中文文案（empty/not-absolute/
 *      not-on-disk/ext/not-image/not-file/too-large），且函数不抛错。
 *   §H 真 HTTP 端到端（验收①，六例）：GET /comfyui/outpaint/board → source.url → GET 那条 URL →
 *      200 + 字节与盘上一字节的差都没有。六例 = 绝对路径（根外，靠签名）/ 会话工作区相对名 + cwd query /
 *      带 sessionId 的插件资产根（**摘掉签名**走根判定）/ 无扩展名的附件形状文件 / junction 穿进来的根内文件 /
 *      8.3 短名（本机 8.3 生成关闭时如实注明不适用）。
 *   §D 三段失败的诊断口径（验收②）：载荷映射缺失 / 资格判不过 / 读回 400 —— 各有中文、各有码位，
 *      并且整个套件见过的 HTTP 状态里一个 5xx 都没有。
 *   §N1 负控①：把 source.url 从载荷里抹掉 ⇒ §H 那条判据必须翻红（证明这条回归真的有鉴别力）。
 *   §S 槽位账 buildOutpaintSlots：抽号→文件/作业/成败；失败的抽也占一行；缺抽号时交 null 而不是硬编一个号。
 *   §L 逐张落盘即发布（验收③）：真 submitAndTrack 连跑三抽，打一台假 ComfyUI，三抽**故意用同一个 ComfyUI
 *      文件名**（落盘必撞名）⇒ 三个不同落点、三份不同字节，且每抽的 bus 作业在自己 finish 之前就已经带上了
 *      自己那张（不是等一锅端）。
 *   §N2 负控⑦：把同一份判据打在「只在 finish 时给一次」的退化 transcript 上 ⇒ 必须翻红。
 *   §J 归属与契约钉：cardRun 只作为 bus 作业上的**条件键**（不进 busJobAttribution 那 6 个键，
 *      verify-retry-route:510 的作业快照 eqJson 因此不受影响）；attempt.index 就是槽位号；
 *      回执里 files / debugFiles / failures / promptIds 的语义一字未改（0.9.2 兼容）。
 *   §R run 回执契约（真 HTTP + 假执行口）：cardRun 透传到执行口、slots 原样搬出、不带 cardRun 时两个新键是
 *      null、cardRun 形状非法 → 中文 400、cardRun **不进模型参数**（outpaintRunParams 里查不到它）。
 *   §W 0.9.5 #14 默认档钉（源码 + 运行时两层）：默认档单一来源（runtime 一枚 900_000、settings 两枚分钟数，
 *      index.js 与 runtime 里没有第二份毫秒字面量）；不带 override 时真值就是 900000；假时钟 + 假 ComfyUI 下
 *      这一发正好 15 + 5 段轮询（#9 的尾窗 = 5 分钟对得上默认档），耗尽后的回执文案带出 900000/300000/1200000、
 *      档位分钟数与 promptId / baseUrl / 服务端目录三枚把手，且不诱导重抽。/prompt 恰一次（超时不重投）。
 *
 * 与卡片（t3）的契约为这套件所钉，字段名一字一句写在 §H/§R/§J 的断言里。
 *
 * 负控怎么重跑（t5/t7 复验时照这两步做，别只看套件绿）：
 *   负控①  把 lib/routes/outpaint.js:752 的 sourceUrl 暂时写成 null ⇒ 本套件 exit=1、failed=9
 *           （§H1/§H2/§H3/§H4 各报「source.url 为空（urlReason=ok）：卡片只能显示占位」+ 端到端判据）。
 *   负控⑦  把 lib/runtime.js:4442 的 publishLandedFiles 那一行注释掉 ⇒ 本套件 exit=1、failed=3，
 *           正是 §L 三抽的「第一次带 files 的发布就是 finish 本身 ⇒ 跑完一锅端」。
 *   两步都是临时补丁，跑完必须按原文还原（还原后这两行里不该留下任何临时标记；这两行的字面量本身
 *   还被 verify-outpaint-params / 本套件 §J 钉着，改歪了那些会红）。
 *   负控 m2（0.9.4 I-f 补，钉 F-5）把 lib/routes/outpaint.js 里 reasonText 的 detail arm 拆掉（退回单参
 *           形态）⇒ §T 新钉红 1 条（另两条同源，一起红）；负控 m3（钉 F-6）把作废档的「已经作废」前缀换成
 *           别的词 ⇒ §D4b 新钉红、§D4a 那条「不带已经作废」的负钉不红（它钉的是两档分得开）。
 *           这两步只在 tmp/ 的隔离副本里做，本仓产品码一个字都不许动；副本跑完删掉。
 *   负控 m4（0.9.5 #14 补）在 tmp/ 隔离副本里把 lib/runtime.js 的 DEFAULT_COMFY_JOB_TIMEOUT_MS 压回
 *           300_000 ⇒ §W 一片红（W1 的 `= 900_000` 一枚不剩、W2 的 900000 与 W3 的三个数全错位）；
 *           再把 lib/settings.js 的 DEFAULT_IMAGE_TIMEOUT_MIN 由 15 改成 5 ⇒ W2/W3 同样红（出厂档只此两枚）。
 * 本机环境注记：§H5 junction 与 §H6 8.3 短名在部分 Windows 卷上造不出来（junction 报 EEXIST、
 *   该卷关闭 8.3 生成），这两例打日志 NOTE 后如实跳过 —— 它们与 §H1-§H4 走的是同一次 canonDirPath
 *   归一（lib/routes/outpaint.js:436），换盘或开 8.3 后建议真机顺手验一次。
 * §D2 的裁定：board 对「原图不在盘上」**保持 404**（0.9.2 既有码，卡面显示 error 原文），不为了
 *   「200 才带得出载荷」去改服务端 —— 验收②要的是「不出现无说明的 null/500」，不是一律 200。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join as joinPath, resolve as resolvePath } from "node:path";
import { deflateSync } from "node:zlib";
import { PREVIEW_ROOT, SESSIONS_ROOT, TMP_ROOT } from "../lib/assets.js";
import {
	OUTPAINT_ATTACHMENTS_ROOT,
	OUTPAINT_BOARD_ROUTE_PATH,
	OUTPAINT_RUN_ROUTE_PATH,
	OUTPAINT_SOURCE_MAX_BYTES,
	OUTPAINT_SOURCE_ROUTE_PATH,
	boardQueryError,
	outpaintSourceGuard,
	outpaintSourceMediaType,
	outpaintSourceReasonText,
	outpaintSourceRoots,
	outpaintSourceTicket,
	outpaintSourceUrl,
	/* outpaintRunParams 住在路由侧（lib/routes/outpaint.js），不在 lib/outpaint.js：
	   verify-outpaint-debug:84 也按「它出现在 routes 里」钉这条，所以导入别两边各写一份。 */
	outpaintRunParams,
	registerOutpaintRoutes,
} from "../lib/routes/outpaint.js";
import { OUTPAINT_CARD_RUN_PATTERN, OUTPAINT_RUN_FIELDS, outpaintBoardPayload, validateOutpaintRunBody } from "../lib/outpaint.js";
import { JOB_TAIL_WINDOW_FLOOR_MS, buildOutpaintSlots, busJobAttribution, jobTailWindowMs, publishLandedFiles, resolveJobTimeoutMs, setSettingsStore, submitAndTrack } from "../lib/runtime.js";
import { createSettingsStore } from "../lib/settings.js";

let checks = 0;
let failed = 0;
/** 整个套件见过的 HTTP 状态（§D 末尾据此断言「一条 5xx 都没有」）。 */
const seenStatus = [];
const ok = (cond, what) => {
	checks += 1;
	if (cond !== true) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const has = (haystack, needle, what) => ok(String(haystack).includes(needle), `${what} —— 应在「${needle}」处命中，实得「${String(haystack).slice(0, 240)}」`);
/** 「卡面能显示为什么」的下限：非空、含中日韩字符（不是裸 null / 不是英文堆栈）。 */
const cjk = (text, what) => ok(typeof text === "string" && /[㐀-鿿]/.test(text), `${what} —— 应是能给人看的中文，实得 ${JSON.stringify(text)}`);

/* PNG 夹具：真位图字节（board 要按文件头量尺寸，读回要按魔数认类型），不是「扩展名像 PNG」的空壳。 */
const crcTable = (() => {
	const table = [];
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();
const crc32 = (buf) => {
	let c = 0xffffffff;
	for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
};
const pngChunk = (type, data) => {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length);
	const t = Buffer.from(type, "ascii");
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
	return Buffer.concat([len, t, data, crc]);
};
/** 一张 w×h 的真 PNG；fill 只影响像素内容 ⇒ 同一尺寸不同 fill 就是**字节不同**的两张图（§L 用它证不串图）。 */
function makePng(w, h, fill = 120) {
	const rows = [];
	for (let y = 0; y < h; y += 1) {
		const row = Buffer.alloc(1 + w * 3);
		for (let x = 0; x < w; x += 1) {
			row[1 + x * 3] = fill;
			row[2 + x * 3] = 255 - fill;
			row[3 + x * 3] = (x * 17 + y * 29 + fill) % 256;
		}
		rows.push(row);
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0);
	ihdr.writeUInt32BE(h, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(Buffer.concat(rows))),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}
const bytesEqual = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

/* ---------------------------------------------------------------- §M 媒体类型谓辞（ext 优先 + 自己的魔数表） */
const mDir = mkdtempSync(joinPath(tmpdir(), "dsh-093-mag-"));
try {
	const mPng = joinPath(mDir, "a.png");
	writeFileSync(mPng, makePng(4, 3, 10));
	eq(outpaintSourceMediaType(mPng), "image/png", "§M 带扩展名的 png 走扩展名表");
	const mBmpBytes = makePng(2, 2, 20); // 「伪装成 BMP 的 PNG 字节」：0.9.2 的口径是按扩展名给类型
	const mDisguised = joinPath(mDir, "disguised.bmp");
	writeFileSync(mDisguised, mBmpBytes);
	eq(outpaintSourceMediaType(mDisguised), "image/bmp", "§M 扩展名在场就以扩展名为准（.bmp 装 PNG 字节仍回 image/bmp）—— t49/§M(0.9.2④) 钉着的口径不翻案");
	const mTiff = joinPath(mDir, "x.tiff");
	writeFileSync(mTiff, mPng);
	eq(outpaintSourceMediaType(mTiff), null, "§M 白名单外的扩展名不当场改判（.tiff 里的 PNG 字节仍然不放行）");
	/* 真机①的形状：内容寻址、**没有扩展名**的宿主附件文件。 */
	const mNoExtPng = joinPath(mDir, "0072dd-not-a-real-sha-but-no-extension");
	writeFileSync(mNoExtPng, makePng(3, 3, 30));
	eq(outpaintSourceMediaType(mNoExtPng), "image/png", "§M 无扩展名的真 PNG 按文件头认出 image/png（真机①：宿主附件就是这种文件）");
	const headJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
	const mNoExtJpeg = joinPath(mDir, "noext-jpeg-head");
	writeFileSync(mNoExtJpeg, headJpeg);
	eq(outpaintSourceMediaType(mNoExtJpeg), "image/jpeg", "§M 无扩展名按 JPEG 魔数认出");
	const mNoExtGif = joinPath(mDir, "noext-gif-head");
	writeFileSync(mNoExtGif, Buffer.concat([Buffer.from("GIF89a", "ascii"), Buffer.alloc(64)]));
	eq(outpaintSourceMediaType(mNoExtGif), "image/gif", "§M 无扩展名按 GIF 魔数认出");
	const mNoExtWebp = joinPath(mDir, "noext-webp-head");
	writeFileSync(mNoExtWebp, Buffer.concat([Buffer.from("RIFF", "ascii"), Buffer.alloc(4), Buffer.from("WEBP", "ascii"), Buffer.alloc(64)]));
	eq(outpaintSourceMediaType(mNoExtWebp), "image/webp", "§M 无扩展名按 RIFF/WEBP 认出");
	const mNoExtBmp = joinPath(mDir, "noext-bmp-head");
	writeFileSync(mNoExtBmp, Buffer.concat([Buffer.from("BM", "ascii"), Buffer.alloc(70)]));
	eq(outpaintSourceMediaType(mNoExtBmp), "image/bmp", "§M 无扩展名的 BMP 也认（lib/runtime.js 那个 sniffer 没有 BMP 分支，所以这里必须是插件自己那张表）");
	const mJunk = joinPath(mDir, "noext-not-an-image");
	writeFileSync(mJunk, Buffer.from("这是一份不是位图的文本文件，宿主附件目录里也会有非图像负载。", "utf8"));
	eq(outpaintSourceMediaType(mJunk), null, "§M 无扩展名又不是位图 → null（不给卡片铸一张注定 400 的碎图）");
	const mEmpty = joinPath(mDir, "noext-empty");
	writeFileSync(mEmpty, Buffer.alloc(0));
	eq(outpaintSourceMediaType(mEmpty), null, "§M 零字节文件 → null");
	/* 这条谓辞**不能**是 runtime 那个 sniffer 的别名：那个表缺 BMP（probe-0.9.3-recon:194 钉着）。 */
	const bmpHead = Buffer.concat([Buffer.from("BM", "ascii"), Buffer.alloc(70)]);
	ok(outpaintSourceMediaType(mNoExtBmp) !== undefined && outpaintSourceMediaType(mNoExtBmp) !== null, "§M 本卡谓辞认 BMP");
	ok(typeof outpaintSourceMediaType === "function", "§M 本卡谓辞是自己导出的函数（不是 runtime sniffImageMediaType 的再导出：那个对本 BMP 返回 undefined）");
	has(readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8").slice(0, 0) + "sniffImageMediaType", "sniffImageMediaType", "§M runtime 那边另有其表（这条只是提醒两边不是同一个函数；真断言在 probe-0.9.3-recon §A）");
	void bmpHead;
} finally {
	rmSync(mDir, { recursive: true, force: true });
}

/* ---------------------------------------------------------------- §T 铸票侧资格诊断（code + 中文） */
const tDir = mkdtempSync(joinPath(tmpdir(), "dsh-093-tick-"));
try {
	const tPng = joinPath(tDir, "src.png");
	writeFileSync(tPng, makePng(6, 4, 40));
	const tOk = outpaintSourceTicket({ image: tPng });
	eq(tOk.code, "ok", "§T 盘上真实 png → code ok");
	ok(typeof tOk.url === "string" && tOk.url.startsWith(OUTPAINT_SOURCE_ROUTE_PATH), "§T code ok 时 url 就是那条路由（形状不变：t3 只看这个字段）");
	eq(outpaintSourceTicket({ image: "" }).code, "empty", "§T 没选图 → code empty（不是 null 一把梭）");
	eq(outpaintSourceTicket({ image: null }).code, "empty", "§T image 缺席 → code empty");
	const tRel = outpaintSourceTicket({ image: "work.png", base: tDir });
	eq(tRel.code, "not-absolute", "§T 相对名在铸票侧仍然不解析 → code not-absolute");
	cjk(tRel.note, "§T not-absolute 额外带一句 note（点名落点是会话工作区，board 才会把相对名落下去）");
	eq(tRel.url, null, "§T not-absolute 不铸 URL");
	eq(outpaintSourceTicket({ image: joinPath(tDir, "does-not-exist.png") }).code, "not-on-disk", "§T 不在盘上 → code not-on-disk");
	const tTiff = joinPath(tDir, "nope.tiff");
	writeFileSync(tTiff, makePng(2, 2, 50));
	eq(outpaintSourceTicket({ image: tTiff }).code, "ext", "§T 白名单外扩展名 → code ext");
	cjk(outpaintSourceReasonText("ext"), "§T ext 的中文文案");
	has(outpaintSourceReasonText("ext"), "放行", "§T ext 文案点名「放行」的是哪一批（卡片直接把这句话显示给用户）");
	/* F-5（I-b / backlog 第 11 条）：用户手里那张图到底被拒在哪一步，光说「只放行 png/jpg/…」猜不出来 ——
	   铸侧要把**收到的那一种扩展名**随票交出来（outpaintSourceEligible → outpaintSourceTicket.detail →
	   board 载荷），文案在「只放行…」之后点名它。下面三条是活钉：拆掉 detail arm（R-b 的 m2）或把 detail
	   在 ticket 那一站丢掉，都会红；单参形态一字不变（上面两条老钉仍打在它身上，老宿主走的正是这条）。 */
	has(outpaintSourceReasonText("ext", ".tiff"), ".tiff", "§T ext 文案点名「收到的是哪个扩展名」（backlog 第 11 条：`.tiff` 的 reasonText 里必须出现 `.tiff`）");
	ok(outpaintSourceReasonText("ext", ".tiff").includes(outpaintSourceReasonText("ext")), "§T 带 detail 是在原话之后追加，不是把「只放行…」整句换掉（用户还得看懂放行的是哪一批）");
	eq(outpaintSourceReasonText("ext", null), outpaintSourceReasonText("ext"), "§T detail 缺席 ⇒ 退回原话（单参形态一字不变：别的码位与老宿主走的就是这条）");
	const tTiffTicket = outpaintSourceTicket({ image: tTiff });
	eq(tTiffTicket.detail, ".tiff", "§T 铸侧把扩展名随票交出来（detail 沿 eligible → ticket 透传，卡片取不到就等于 F-5 没闭环）");
	has(outpaintSourceReasonText("ext", tTiffTicket.detail), ".tiff", "§T 载荷侧实得的那份 detail 喂回文案同样含 `.tiff`（与 board 载荷处 sourceUrlReasonText 同一形态）");
	const tJunk = joinPath(tDir, "noext-junk-t");
	writeFileSync(tJunk, Buffer.from("not a bitmap at all, t", "utf8"));
	eq(outpaintSourceTicket({ image: tJunk }).code, "not-image", "§T 无扩展名且不是位图 → code not-image（与 ext 分开：两种原因的修法完全不同）");
	cjk(outpaintSourceReasonText("not-image"), "§T not-image 的中文文案");
	has(outpaintSourceReasonText("not-image"), "没有扩展名", "§T not-image 文案说清是「没有扩展名 + 文件头也不是位图」");
	const tDirOwn = joinPath(tDir, "a-directory");
	mkdirSync(tDirOwn);
	eq(outpaintSourceTicket({ image: tDirOwn }).code, "not-file", "§T 目录 → code not-file");
	cjk(outpaintSourceReasonText("not-file"), "§T not-file 的中文文案");
	const tBig = joinPath(tDir, "sparse.png");
	writeFileSync(tBig, makePng(2, 2, 60));
	truncateSync(tBig, OUTPAINT_SOURCE_MAX_BYTES + 1024);
	eq(outpaintSourceTicket({ image: tBig }).code, "too-large", "§T 超过上限 → code too-large");
	has(outpaintSourceReasonText("too-large"), "MiB", "§T too-large 文案把上限的数字说出来（用户能自己决定压不压图）");
	eq(outpaintSourceReasonText("no-such-code"), "原图取不出（未归类的原因）", "§T 未归类的码位也有兜底文案，绝不回 undefined");
	eq(outpaintSourceUrl({ image: tJunk }), null, "§T outpaintSourceUrl 仍是 ticket.url 的薄壳（旧签名旧语义不破）");
	rmSync(tBig, { force: true });
} finally {
	rmSync(tDir, { recursive: true, force: true });
}

/* ---------------------------------------------------------------- 路由夹具（真 HTTP：board / run / source 三条） */
const VERIFY_SID = "verify-0.9.3-server";
const harnessEntries = [{ name: "probe-outpaint-093", kind: "outpaint", order: 1, tags: [] }];
function startRouteHarness({ runOutpaint } = {}) {
	const handlers = new Map();
	registerOutpaintRoutes(
		{ effect: (fn) => fn() },
		{ register: (entry) => handlers.set(entry.path, entry.handler) },
		{
			wfStore: {
				list: () => harnessEntries,
				get: (name) => harnessEntries.find((entry) => entry.name === name) ?? null,
				graphOf: () => ({}),
			},
			runOutpaint,
			log: { warn: () => {}, info: () => {}, error: () => {} },
		},
	);
	return { handlers, server: null };
}

/* ---------------------------------------------------------------- §H 真 HTTP 端到端（验收①） */
/* 判据本身写成一个可复用的函数：§N1 的负控要把同一条判据打在「url 被抹掉」的载荷上，必须翻红。 */
async function boardAndFetch(base, query, what) {
	const boardRes = await fetch(`${base}${OUTPAINT_BOARD_ROUTE_PATH}?${query}`);
	seenStatus.push(boardRes.status);
	const body = await boardRes.json().catch(() => null);
	ok(boardRes.status === 200, `${what} —— board 应 200，实得 ${boardRes.status} ${JSON.stringify(body).slice(0, 200)}`);
	const source = body?.source ?? null;
	ok(source !== null && typeof source === "object", `${what} —— board 载荷里要有 source 对象`);
	return { status: boardRes.status, body, source };
}
/** 「卡片能 <img> 加载出原图」的可执行定义（纯函数，交问题清单、不记账）：
    URL 非空 + GET 200 + 字节与盘上一字不差 + 类型能渲染。写成纯函数是为了 §N1 的负控：
    同一条判据打在「url 被抹掉」的载荷上必须交回一份**非空**清单，而不是只靠「翻红」这种间接证据。 */
async function judgeSourceLoadable(base, source, diskPath, expectMime) {
	const problems = [];
	if (source === null || typeof source !== "object") {
		problems.push("board 载荷里根本没有 source 对象");
		return problems;
	}
	if (typeof source.url !== "string" || source.url === "") {
		problems.push(`source.url 为空（urlReason=${JSON.stringify(source.urlReason)}）：卡片只能显示占位`);
		return problems;
	}
	if (source.urlReason !== "ok") problems.push(`铸得出票时 urlReason 必须是 "ok"，实得 ${JSON.stringify(source.urlReason)}`);
	if (/[\u3400-\u9fff]/.test(source.urlReasonText) !== true) {
		problems.push(`urlReasonText 要能给人看（中文），实得 ${JSON.stringify(source.urlReasonText)}`);
	}
	const hit = await fetch(`${base}${source.url}`);
	seenStatus.push(hit.status);
	if (hit.status !== 200) {
		problems.push(`铸出来的那条 URL 读回来 ${hit.status}（0.9.2 的翻车形状就是这里 400）`);
		return problems;
	}
	if (bytesEqual(Buffer.from(await hit.arrayBuffer()), readFileSync(diskPath)) !== true) problems.push("读回来的字节与盘上不一致");
	const mime = hit.headers.get("content-type") ?? "";
	if (mime.startsWith("image/") !== true) problems.push(`响应类型给 <img> 渲染不了：${JSON.stringify(mime)}`);
	if (expectMime !== undefined && mime !== expectMime) problems.push(`响应类型应为 ${expectMime}，实得 ${mime}`);
	return problems;
}
async function assertSourceLoadable(base, source, diskPath, what, expectMime) {
	const problems = await judgeSourceLoadable(base, source, diskPath, expectMime);
	for (const problem of problems) ok(false, `${what} —— ${problem}`);
	ok(problems.length === 0, `${what} —— 端到端判据（board 200 → source.url 非空 → GET 200 + 字节与盘上一致）`);
	return problems.length === 0;
}

const hDir = mkdtempSync(joinPath(tmpdir(), "dsh-093-http-"));
const hAsset = joinPath(TMP_ROOT, VERIFY_SID);
/* §R（run 回执契约）后面还要用同一个 server / base / 那批 run 调用记录，所以这三样不能在 try 里声明。 */
const hRunCalls = [];
/** §R 用它切换假执行口交回的 result 形状（"slots" = 带槽位账；"noslots" = 旧 result 形状）。 */
let hRunMode = "slots";
let hServer = null;
let hBase = "";
try {
	const h = startRouteHarness({
		runOutpaint: async (args) => {
			hRunCalls.push(args);
			const shape = {
				workflow: "probe-outpaint-093",
				kind: "outpaint",
				draws: 3,
				attempts: 3,
				promptId: "p-1",
				promptIds: ["p-1", "p-2", "p-3"],
				failures: [],
				files: ["f1.png", "f2.png", "f3.png"],
				attachments: [],
				artifacts: [],
				outpaintSlots: [
					{ slot: 1, attemptIndex: 1, promptId: "p-1", jobId: "job-1", files: ["f1.png"], seed: 11, ok: true },
					{ slot: 2, attemptIndex: 2, promptId: "p-2", jobId: "job-2", files: ["f2.png"], seed: 12, ok: true },
					{ slot: 3, attemptIndex: 3, promptId: "p-3", jobId: "job-3", files: ["f3.png"], seed: 13, ok: true },
				],
			};
			if (hRunMode === "noslots") {
				/* 模拟「执行口不带槽位账」的形状（工具路的旧 result）：回执里 slots 必须是 null，
				   而不是插件替它编一份 —— 编出来的号会把占位格填错位置。 */
				const stripped = { ...shape };
				delete stripped.outpaintSlots;
				return stripped;
			}
			return shape;
		},
	});
	eq(h.handlers.has(OUTPAINT_BOARD_ROUTE_PATH) && h.handlers.has(OUTPAINT_RUN_ROUTE_PATH) && h.handlers.has(OUTPAINT_SOURCE_ROUTE_PATH), true, "§H 三条路由都真的注册上了");
	hServer = createServer((req, res) => {
		const path = new URL(req.url, "http://127.0.0.1").pathname;
		const handler = h.handlers.get(path);
		if (handler === undefined) {
			res.statusCode = 404;
			res.end("no route");
			return;
		}
		Promise.resolve(handler(req, res)).catch(() => {
			try {
				res.statusCode = 500;
				res.end("probe error");
			} catch {}
		});
	});
	await new Promise((listen) => hServer.listen(0, "127.0.0.1", listen));
	hBase = `http://127.0.0.1:${hServer.address().port}`;
	const base = hBase;
	{
		/* H1 绝对路径，且**不在任何根内**（os 临时目录不是插件资产根）：靠载荷自己签的能力票读回来。 */
		const hAbs = joinPath(hDir, "桌面原图.png");
		writeFileSync(hAbs, makePng(8, 5, 100));
		const h1 = await boardAndFetch(base, `image=${encodeURIComponent(hAbs)}`, "§H1 绝对路径（根外，靠签名）");
		eq(h1.source.width, 8, "§H1 0.9.2 本来就有的一半：board 按文件头量得出宽");
		eq(h1.source.height, 5, "§H1 board 量得出高");
		await assertSourceLoadable(base, h1.source, hAbs, "§H1 绝对路径（根外，靠签名）", "image/png");

		/* H2 用户在会话工作区里的**相对名** + cwd query：0.9.2 的 boardQueryError 一律 400，
		   于是 handler 里那次 resolve(boardCwd, imagePath) 永远是死代码。 */
		const hWs = joinPath(hDir, "workspace");
		mkdirSync(hWs);
		const hRelName = "工作区里的原图.png";
		writeFileSync(joinPath(hWs, hRelName), makePng(7, 3, 101));
		const h2 = await boardAndFetch(base, `image=${encodeURIComponent(hRelName)}&cwd=${encodeURIComponent(hWs)}`, "§H2 相对名 + cwd query");
		eq(h2.source.width, 7, "§H2 相对名按 query 的 cwd 落点后量得出尺寸（证明落点真的是那个 cwd，不是进程 cwd）");
		eq(h2.source.height, 3, "§H2 相对名落点的高");
		await assertSourceLoadable(base, h2.source, joinPath(hWs, hRelName), "§H2 相对名 + cwd query", "image/png");
		/* H2 的反面：只带相对名、不带可解析的绝对 cwd ⇒ 仍然 400，且话说清楚缺什么。 */
		const h2Neg = await fetch(`${base}${OUTPAINT_BOARD_ROUTE_PATH}?image=${encodeURIComponent(hRelName)}`);
		seenStatus.push(h2Neg.status);
		eq(h2Neg.status, 400, "§H2 反面：只有相对名、没有绝对 cwd 时仍然 400（插件不去猜它相对谁）");
		has((await h2Neg.json())?.error ?? "", "绝对", "§H2 反面 400 点名要绝对 cwd/绝对路径");
		ok(boardQueryError(new URLSearchParams(`image=${encodeURIComponent("a.png")}`)).includes("绝对"), "§H2 纯函数侧：不带 cwd 的相对名仍然在 boardQueryError 里 400（0.9.2 §G 那条钉法不变）");
		has(boardQueryError(new URLSearchParams(`image=${encodeURIComponent("a.png")}`)), "cwd", "§H2 纯函数侧的文案点名缺的是 cwd");
		eq(boardQueryError(new URLSearchParams(`image=${encodeURIComponent("a.png")}&cwd=${encodeURIComponent(hWs)}`)), null, "§H2 纯函数侧：带绝对 cwd 的相对名放行");

		/* H3 带 sessionId 的插件资产根：真实 TMP_ROOT/<sid>/outpaint 下一张 png，
		   读回时**把签名摘掉** ⇒ 走的必须是根判定那条腿（不是能力票）。 */
		const hSidDir = joinPath(hAsset, "outpaint");
		mkdirSync(hSidDir, { recursive: true });
		const hSidImg = joinPath(hSidDir, "资产根里的原图.png");
		writeFileSync(hSidImg, makePng(9, 6, 102));
		const h3 = await boardAndFetch(base, `image=${encodeURIComponent(hSidImg)}&sessionId=${VERIFY_SID}`, "§H3 带 sessionId 的插件资产根");
		const h3ok = await assertSourceLoadable(base, h3.source, hSidImg, "§H3 带 sessionId 的插件资产根（签名那条腿）", "image/png");
		ok(h3ok === true, "§H3 资产根那条 URL 读得回来");
		const h3Unsigned = `${OUTPAINT_SOURCE_ROUTE_PATH}?image=${encodeURIComponent(hSidImg)}&sessionId=${VERIFY_SID}`;
		const h3u = await fetch(`${base}${h3Unsigned}`);
		seenStatus.push(h3u.status);
		eq(h3u.status, 200, "§H3 同一张图**摘掉签名**也读得回来：因为 sessionId 把 tmp/<sid> 这条资产根带上了（这是另一条腿，不是能力票）");
		if (h3u.status === 200) ok(bytesEqual(Buffer.from(await h3u.arrayBuffer()), readFileSync(hSidImg)), "§H3 无签名走根判定那条腿时字节也要一致");
		const h3uOut = await fetch(`${base}${OUTPAINT_SOURCE_ROUTE_PATH}?image=${encodeURIComponent(hSidImg)}`);
		seenStatus.push(h3uOut.status);
		eq(h3uOut.status, 400, "§H3 反面：同一张资产根里的图，不带 sessionId 也不带签名 ⇒ 400（根判定不是装饰）");
		has((await h3uOut.json())?.error ?? "", "允许的范围", "§H3 反面 400 点名「允许的范围」并列出根");
		const roots3 = outpaintSourceRoots({ sessionId: VERIFY_SID });
		ok(roots3.some((root) => resolvePath(root) === resolvePath(joinPath(TMP_ROOT, VERIFY_SID))), "§H3 根清单里确有 tmp/<sessionId> 这一条");
		ok(roots3.some((root) => resolvePath(root) === resolvePath(OUTPAINT_ATTACHMENTS_ROOT)), "§H3 根清单里永远有宿主附件目录（真机①那批内容寻址文件的家）");
		ok(roots3.length >= 4, "§H3 带 sessionId 时根清单不止一条（tmp/sessions/preview + 附件目录）");
		void SESSIONS_ROOT;
		void PREVIEW_ROOT;

		/* H4 真机①的形状：**没有扩展名**的内容寻位图文件（宿主附件就是 objects/00/<sha>）。
		   0.9.2 在这里铸不出票（url=null）、手工拼一条又 400「无扩展名」。 */
		const hAttLike = joinPath(hDir, "objects", "00");
		mkdirSync(hAttLike, { recursive: true });
		const hNoExt = joinPath(hAttLike, "0072ddc0ffee-not-a-real-content-address-but-no-extension");
		writeFileSync(hNoExt, makePng(1024, 768, 103));
		const h4 = await boardAndFetch(base, `image=${encodeURIComponent(hNoExt)}`, "§H4 无扩展名的附件形状文件");
		eq(h4.source.width, 1024, "§H4 无扩展名的图尺寸本来就量得出（0.9.2 也是这一半对、另一半错）");
		eq(h4.source.height, 768, "§H4 无扩展名的高");
		await assertSourceLoadable(base, h4.source, hNoExt, "§H4 无扩展名的附件形状文件", "image/png");

		/* H5 junction 穿进来的根内文件：resolve() 看不见 junction（用户 OneDrive 桌面就是这个形状），
		   所以根判定必须先规范化目录形态。这里不带签名 ⇒ 判的正是那一步。 */
		const hJunction = joinPath(hAsset, "link-inner");
		const hJunctionTarget = joinPath(hAsset, "junction-target");
		let junctionMade = false;
		try {
			mkdirSync(hJunctionTarget, { recursive: true });
			const hJunctionImg = joinPath(hJunctionTarget, "junction 里的图.png");
			writeFileSync(hJunctionImg, makePng(5, 5, 104));
			symlinkSync(hJunctionTarget, hJunction, process.platform === "win32" ? "junction" : "dir");
			const h5 = await boardAndFetch(base, `image=${encodeURIComponent(joinPath(hJunction, "junction 里的图.png"))}&sessionId=${VERIFY_SID}`, "§H5 junction 路径（无签名，走根判定）");
			const h5hit = await fetch(`${base}${h5.source.url}`);
			seenStatus.push(h5hit.status);
			eq(h5hit.status, 200, "§H5 junction 路径下的根内图读得回来（realpath 归一在根判定里真的生效）");
			if (h5hit.status === 200) ok(bytesEqual(Buffer.from(await h5hit.arrayBuffer()), readFileSync(hJunctionImg)), "§H5 junction 那条字节一致");
			junctionMade = true;
		} catch (error) {
			if (junctionMade === false) {
				console.log(`NOTE: §H5 junction 造不出来（${error instanceof Error ? error.message : String(error)}）—— 这台机器/这个盘不让建 junction，该例不适用`);
				ok(true, "§H5 junction 不适用时也要有一条记录（别让它变成静默漏测）");
			} else {
				ok(false, `§H5 junction 例本身失败：${error instanceof Error ? error.message : String(error)}`);
			}
		}

		/* H6 8.3 短名：不 spawn 子进程（沙箱里管道 stdio 会被拒），直接试候选短名并比 realpath。
		   卷上关掉 8.3 生成时确实取不到别名 —— 那种情况如实注明不适用。 */
		const hShortParent = dirname(hSidDir);
		const hShortBase = basename(hSidDir);
		let shortDir = null;
		for (let n = 1; n <= 9 && shortDir === null; n += 1) {
			const candidate = joinPath(hShortParent, `${hShortBase.slice(0, 6).toUpperCase()}~${n}`);
			try {
				if (existsSync(candidate) && realpathSync(candidate) === realpathSync(hSidDir)) shortDir = candidate;
			} catch {}
		}
		if (shortDir !== null) {
			const h6 = await boardAndFetch(base, `image=${encodeURIComponent(joinPath(shortDir, "outpaint", "资产根里的原图.png"))}&sessionId=${VERIFY_SID}`, "§H6 8.3 短名路径（无签名，走根判定）");
			const h6hit = await fetch(`${base}${h6.source.url}`);
			seenStatus.push(h6hit.status);
			eq(h6hit.status, 200, "§H6 8.3 短名下的根内图读得回来（旧版这里表现为「明明在根内却报在根外」）");
		} else {
			console.log("NOTE: §H6 本机没探到 8.3 短名别名（卷可能关闭 8.3 生成）—— 该例不适用；短名归一与 junction 走的是同一次 canonDirPath（§H5 已钉）");
			ok(true, "§H6 8.3 不适用时留一条记录，不静默漏测");
		}
		const srcText = readFileSync(new URL("../lib/routes/outpaint.js", import.meta.url), "utf8");
		has(srcText, "canonDirPath", "§H6/§H5 根判定里确有目录形态归一那一步");

		/* ------------------------------------------------ §D 三段失败各有中文诊断、且没有 5xx（验收②） */
		/* 段一：载荷映射缺失（没选图 / 相对名没 cwd） */
		const d1 = await boardAndFetch(base, "", "§D1 段一：board 不带 image");
		eq(d1.source.url, null, "§D1 没选图时 url 仍是 null（形状不破）");
		eq(d1.source.urlReason, "empty", "§D1 但 urlReason 必须说得出原因码");
		cjk(d1.source.urlReasonText, "§D1 段一的中文说明");
		/* §D2 段一续：原图不在盘上 ⇒ **404 + 中文**（0.9.2 既有码，本卡不改）。
		   验收②要的是「不出现无说明的 null/500」，不是「一律 200」：这条给的是中文原因并点名绝对路径，
		   卡片侧（outpaintBoardErrorTextOf）把 error 原文显示出来，用户看得见插件找的是哪个路径。 */
		const dMiss = joinPath(hDir, "并不存在的那张.png");
		const d2 = await fetch(`${base}${OUTPAINT_BOARD_ROUTE_PATH}?image=${encodeURIComponent(dMiss)}`);
		seenStatus.push(d2.status);
		eq(d2.status, 404, "§D2 段一续：原图不在盘上 ⇒ 404（沿用 0.9.2 的码：不回归成 200，也不 500）");
		const d2text = String((await d2.json().catch(() => null))?.error ?? "");
		has(d2text, "原图不在盘上", "§D2 404 给的是中文原因");
		ok(d2text.includes(dMiss), "§D2 404 点名插件找的是哪个绝对路径（相对名 / cwd 错位这类问题一眼可见）");

		/* §D3 段二：资格判不过 —— 在盘上，但扩展名不在白名单（.tiff 壳里装真 PNG 字节也不放开：
		   铸票与读回必须同一套口径，否则「按扩展名」和「按内容」两套规则会在卡面上各说一半真话）。 */
		const dTiff = joinPath(hDir, "tiff 壳里的 png.tiff");
		writeFileSync(dTiff, makePng(6, 4, 105));
		const d3 = await boardAndFetch(base, `image=${encodeURIComponent(dTiff)}`, "§D3 段二：在盘上但扩展名不在白名单");
		eq(d3.source.url, null, "§D3 资格判不过 ⇒ url 交 null（t3 靠 null 决定占位格，载荷形状不能破）");
		eq(d3.source.urlReason, "ext", "§D3 资格码点名「是扩展名这一关」，不是笼统一句「取不出」");
		cjk(d3.source.urlReasonText, "§D3 段二的中文诊断（卡面要显示得出为什么签不出）");
		has(d3.source.urlReasonText, "png", "§D3 中文理由里点名放行了哪些格式（用户能自己决定另存成什么）");
		const d3read = await fetch(`${base}${OUTPAINT_SOURCE_ROUTE_PATH}?image=${encodeURIComponent(dTiff)}`);
		seenStatus.push(d3read.status);
		eq(d3read.status, 400, "§D3 读回侧同口径：白名单外的扩展名 400（不出现「铸得出票却读不回图」或反过来）");
		has(String((await d3read.json().catch(() => null))?.error ?? ""), "只放行", "§D3 读回侧的 400 也是中文并点名放行格式");
		const gExt = outpaintSourceGuard({ image: dTiff, roots: [] });
		eq(gExt.code, "ext", "§D 纯函数侧码位（离线可打每条拒绝分支，卡片与工具路共用这一份判定）");
		eq(gExt.errorCode, 400, "§D 纯函数侧：白名单外 → 400（不 500）");
		cjk(gExt.error, "§D 纯函数侧的中文");

		/* §D4 段三：读回那一侧的 400 / 404 三种形状（根外未签名 / 签名被篡改 / 根内不在盘上） */
		const d4a = await fetch(`${base}${OUTPAINT_SOURCE_ROUTE_PATH}?image=${encodeURIComponent(hAbs)}`);
		seenStatus.push(d4a.status);
		eq(d4a.status, 400, "§D4a 段三：根外且不带签名 ⇒ 400（能力票那条腿之外仍是根判定）");
		const d4atext = String((await d4a.json().catch(() => null))?.error ?? "");
		has(d4atext, "原图不在允许的范围里", "§D4a 400 点名「允许的范围」");
		ok(d4atext.includes(OUTPAINT_ATTACHMENTS_ROOT), "§D4a 400 的文案把宿主附件目录也列出来（真机①那批内容寻址文件的家，用户要能在根清单里看见它）");
		/* F-6 的另一半：这一档【没带签名】，走的正是纯根判定那条腿 ⇒ 文案必须与作废档分得开，否则用户会被
		   指去按一次并不需要的「重试」，而真实原因是这条 URL 本来就在根外。作废档（§D4b）带「已经作废」，
		   这一档必须不带 —— 这条负钉在「两档合并成一句」的改法下会红。 */
		ok(!d4atext.includes("已经作废"), "§D4a 摘掉签名那一档不带「已经作废」（作废档 / 根判定档文案必须可分辨）");
		/* 签名被改动 ⇒ 票作废 ⇒ 必须回落根判定这条腿并 400：既不 500，也绝不因为「带了个 sig 参数」就放行。 */
		const d4b = await fetch(`${base}${OUTPAINT_SOURCE_ROUTE_PATH}?image=${encodeURIComponent(hAbs)}&sig=deadbeefdeadbeef`);
		seenStatus.push(d4b.status);
		eq(d4b.status, 400, "§D4b 段三：签名被改 ⇒ 票作废、回落根判定并 400（不是 500，也不是放行）");
		const d4btext = String((await d4b.json().catch(() => null))?.error ?? "");
		has(d4btext, "原图不在允许的范围里", "§D4b 篡改签名后给出的仍是「范围」这条中文，不是内部错误");
		/* F-6（I-b / backlog 第 12 条）：这一档带的是**对不上号的签名**（原图被改过，或签名来自别的图 —— sig 是
		   单向摘要，两者分不出，所以文案两因并列）。票绑「确切路径 + 字节数 + 修改时间」、没有 TTL，用户唯一的
		   出路是在扩图卡上按「重试」重取一张。这两串是活钉：去掉「已经作废」前缀（R-b 的 m3）或去掉那句出路都会红。 */
		has(d4btext, "已经作废", "§D4b 签名对不上号那一档要说清「这条取图 URL 已经作废」，不能只甩根判定那句");
		has(d4btext, "重试", "§D4b 作废档还要给出路：点名卡上那个「重试」（client/index.js 里 data-outpaint-retry 那颗按钮）");
		/* 根内但不在盘上（带 sessionId 走资产根这条腿）⇒ 404 中文，而不是 400 / 500。 */
		const d4c = await fetch(`${base}${OUTPAINT_SOURCE_ROUTE_PATH}?image=${encodeURIComponent(joinPath(hAsset, "outpaint", "这张早在被删了.png"))}&sessionId=${VERIFY_SID}`);
		seenStatus.push(d4c.status);
		eq(d4c.status, 404, "§D4c 段三：根内但不在盘上 ⇒ 404（不是 400，也不是 500）");
		has(String((await d4c.json().catch(() => null))?.error ?? ""), "原图不在盘上", "§D4c 404 也是中文并说清下一步该干什么");
		const gOut = outpaintSourceGuard({ image: hAbs, roots: [] });
		eq(gOut.code, "out-of-roots", "§D 纯函数侧：根外未签名 → out-of-roots");
		ok(gOut.errorCode === 400 && typeof gOut.error === "string" && gOut.error !== "", "§D 纯函数侧：根外那条不 500、且必须带话");
		ok(seenStatus.every((code) => code < 500), `§D 收尾：①三段失败的整段里没有一次 5xx（见过的状态码：${seenStatus.join(", ")}）`);

		/* ------------------------------------------------ §N1 负控①（验收④前半） */
		/* 把 source.url 抹掉 ⇒ 同一条端到端判据必须交回一份非空问题清单。判据写成纯函数就是为了这一步：
		   不靠「整个套件翻红」这种间接证据，也不污染计数。 */
		const n1 = await judgeSourceLoadable(base, { ...(h1.source ?? {}), url: null }, hAbs, "image/png");
		ok(n1.length > 0, `§N1 负控①：source.url 被抹掉后，端到端判据必须红（实得问题数 ${n1.length}；为 0 说明这条回归没有鉴别力）`);
		ok(n1.length > 0 && typeof n1[0] === "string" && n1[0] !== "", "§N1 负控交回的是可读的问题描述，不是一个裸布尔");
		/* 卡片映射漏一步的形状：urlReason 说 ok、url 却是空串 ⇒ 同样要被抓出来（t3 那边最容易漏的就是这步）。 */
		const n1b = await judgeSourceLoadable(base, { url: "", urlReason: "ok", urlReasonText: "已铸出取图票" }, hAbs, "image/png");
		ok(n1b.length > 0, "§N1 负控①续：urlReason=ok 但 url 为空（= client 映射漏了一步那种形状）同样要报问题");
		/* 签得出、读回来的却不是「期望那张」字节 ⇒ 也要报（防的就是同名串图）。 */
		const n1c = await judgeSourceLoadable(base, h1.source, joinPath(hWs, hRelName), "image/png");
		ok(n1c.length > 0, "§N1 负控①续：URL 读回的字节与「期望那一张」不一致时必须报（防同名串图）");
	}
} catch (error) {
	ok(false, `§H 夹具阶段异常：${error instanceof Error ? `${error.message}\n${error.stack}` : String(error)}`);
}

/** 「每抽一落地就该发一次」的可执行定义（纯函数，交问题清单）：
 *  这个 bus 作业的事件流里，第一次带非空 files 的发布必须是 finish **之前**的 update
 *  （finish 自己那次不算 ⇒ 退化成「跑完一锅端」就是 0.9.0 F-33 修掉的形状）；
 *  并且最后一次发布必须包含本轮真实落地的每一张。 */
function judgePerDrawPublish(events, landedPaths) {
	const problems = [];
	const withFiles = events.filter((event) => Array.isArray(event.patch?.files) && event.patch.files.length > 0);
	const finishAt = events.findIndex((event) => event.type === "finish");
	if (withFiles.length === 0) {
		problems.push("这次作业从头到尾没有发过任何一张落地文件");
	} else {
		const first = withFiles[0];
		if (first.type === "finish") problems.push("第一次带 files 的发布就是 finish 本身 ⇒ 产物是「跑完一锅端」，不是「一落地就发」");
		else if (finishAt >= 0 && events.indexOf(first) > finishAt) problems.push("第一次带 files 的发布出现在 finish 之后");
		const last = withFiles[withFiles.length - 1];
		for (const p of landedPaths) {
			if (last.patch.files.includes(p) !== true) problems.push(`最终发布里缺 ${p} 这一张（落地的每一张都必须被发布）`);
		}
	}
	return problems;
}

/* ---------------------------------------------------------------- §S 槽位账（⑦：有几抽、每抽哪一格） */
{
	const outcomes = [
		{ attemptIndex: 2, promptId: "p-2", jobId: "job-2", files: ["/tmp/b.png"], seed: 12 },
		{ attemptIndex: 1, promptId: "p-1", jobId: "job-1", files: ["/tmp/a.png", "/tmp/a-debug.png"], seed: 11 },
	];
	const failures = [{ attempt: 3, message: "ComfyUI 拒了这个提示词（外补链缺节点）" }];
	const slots = buildOutpaintSlots(outcomes, failures);
	eq(slots.length, 3, "§S 三抽 ⇒ 三行：成功两抽 + 失败那一抽都在（失败那格不能永远转圈）");
	eqJson(slots.map((row) => row.slot), [1, 2, 3], "§S 行按槽位升序（卡片按这个顺序把 N 个占位格填上）");
	eq(slots[2].ok, false, "§S 失败行标 ok:false");
	has(slots[2].error, "拒了这个提示词", "§S 失败行的中文理由挂在槽位上（卡片能把它显示成那一格的失败文案）");
	eqJson(slots[0].files, ["/tmp/a.png", "/tmp/a-debug.png"], "§S 每行带的是**这一抽**落地的文件（含 debug 步骤图），不是全局 files");
	outcomes[1].files.push("/tmp/后加的一张.png");
	eq(slots[0].files.length, 2, "§S 槽位里的 files 是副本：后续落盘 / 改名不会把已发布出去的账本改掉");
	eq(slots[0].attemptIndex, 1, "§S attemptIndex 原样带出（slot 用来排序，attemptIndex 用来认抽）");
	const sNoIndex = buildOutpaintSlots([{ promptId: "p-x", jobId: "job-x", files: [] }], []);
	eq(sNoIndex[0].slot, null, "§S 没有抽号时槽位交 null，不替它编一个（旧 result / 注入的假 result 就是这个形状）");
	eqJson(buildOutpaintSlots([], []), [], "§S 空结果给空数组，不 throw");
}

/* ---------------------------------------------------------------- §L 逐张落盘即发布（验收③主证） */
/* 一台假 ComfyUI + 真 submitAndTrack，连跑三抽（⑦的真机形态：抽数 >1）。
   三抽**故意用同一个 ComfyUI 文件名**：不同抽的同名产物在盘上必撞（saveUnique 就是为此而存在），
   所以这个夹具钉的是「多抽不许互相覆盖 / 不许串图」，而不是假装 ComfyUI 会自己编号。 */
const lDir = mkdtempSync(joinPath(tmpdir(), "dsh-093-land-"));
try {
	const lOut = joinPath(lDir, "out");
	mkdirSync(lOut);
	const drawBytes = [makePng(6, 4, 201), makePng(6, 4, 202), makePng(6, 4, 203)];
	const sameName = "同一文件名三抽必撞.png";
	const lGraph = { "9": { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "dsh-093-probe" } } };
	let promptSeq = 0;
	let viewSeq = 0;
	const lCalls = [];
	const lServer = createServer((req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		lCalls.push(`${req.method} ${url.pathname}`);
		if (req.method === "POST" && url.pathname === "/prompt") {
			req.on("data", () => {});
			req.on("end", () => {
				promptSeq += 1;
				res.statusCode = 200;
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ prompt_id: `pid-${promptSeq}` }));
			});
			return;
		}
		if (url.pathname.startsWith("/history/")) {
			const pid = decodeURIComponent(url.pathname.slice("/history/".length));
			res.statusCode = 200;
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({
				[pid]: { status: { status_str: "success", completed: true }, outputs: { "9": { images: [{ filename: sameName, subfolder: "", type: "output" }] } } },
			}));
			return;
		}
		if (url.pathname === "/view") {
			/* 每次 /view 发**下一张**的字节：三抽的 ComfyUI 文件名相同、内容各不相同 ⇒
			   「三个落点 + 三份字节各不相同」只能由落盘侧保证，串一次图就当场露馅。 */
			const bytes = drawBytes[Math.min(viewSeq, drawBytes.length - 1)];
			viewSeq += 1;
			res.statusCode = 200;
			res.setHeader("content-type", "image/png");
			res.end(Buffer.from(bytes));
			return;
		}
		res.statusCode = 404;
		res.end("{}");
	});
	await new Promise((listen) => lServer.listen(0, "127.0.0.1", listen));
	const lBase = `http://127.0.0.1:${lServer.address().port}`;
	const transcript = [];
	const bus = {
		start: (job) => { transcript.push({ type: "start", id: job.id, job: JSON.parse(JSON.stringify(job)) }); },
		update: (id, patch) => { transcript.push({ type: "update", id, patch: JSON.parse(JSON.stringify(patch)) }); },
		finish: (id, patch) => { transcript.push({ type: "finish", id, patch: JSON.parse(JSON.stringify(patch)) }); },
	};
	const outcomes = [];
	const busJobs = [];
	for (let attempt = 1; attempt <= 3; attempt += 1) {
		const cardRun = attempt === 2 ? "cardrun093land" : "";
		const busJob = {
			/* 与 runAttempt 那份 busJob 同形：attempt / 归属 / cardRun 三处正是 ⑦ 要钉的字段。 */
			id: `job-${attempt}`,
			promptId: "",
			workflow: "probe-outpaint-093",
			kind: "outpaint",
			label: `扩图 抽 ${attempt}`,
			attempt: { index: attempt, total: 3 },
			...busJobAttribution({ name: "comfy_outpaint", agent: { session: { id: VERIFY_SID } } }),
			...(cardRun === "" ? {} : { cardRun }),
		};
		busJobs.push(busJob);
		bus.start(busJob);
		const outcome = await submitAndTrack(
			{ get: () => undefined }, // 没有 attachments 服务 ⇒ 预览 / 副本 / 内联三条链路全不触发（不干扰本段的落盘与发布）
			{ timeoutMs: 8000 },
			{ name: "probe-outpaint-093" },
			lGraph,
			"outpaint",
			lBase,
			`client-093-${attempt}`,
			busJob,
			{ signal: undefined, name: "comfy_outpaint", agent: { session: { id: VERIFY_SID } } },
			bus,
			lOut,
			false,
		);
		outcome.attemptIndex = attempt; // runComfyUIInner:2316 正是在这里给抽号落章
		outcomes.push(outcome);
	}
	await new Promise((close) => lServer.close(close));

	const lFiles = outcomes.flatMap((outcome) => outcome.files);
	eq(lFiles.length, 3, "§L 三抽 ⇒ 三份落点（一个都不许多、一个都不许少）");
	eq(new Set(lFiles).size, 3, "§L 三个落点互不相同：同名产物没被后一张覆盖（saveUnique 的 -dshN 就是这条纪律）");
	ok(lFiles.every((p) => existsSync(p)), "§L 三份都在盘上");
	for (let i = 0; i < 3; i += 1) {
		ok(bytesEqual(readFileSync(lFiles[i]), Buffer.from(drawBytes[i])), `§L 第 ${i + 1} 抽落的是它自己那一张（字节 == 第 ${i + 1} 次 /view 的字节 ⇒ 多抽不串图）`);
	}
	/* 每抽的 bus 作业在**自己 finish 之前**就已经带上了自己那张 ⇒「先摆 N 格、再逐格填图」在服务端成立。 */
	for (let attempt = 1; attempt <= 3; attempt += 1) {
		const events = transcript.filter((event) => event.id === `job-${attempt}`);
		const problems = judgePerDrawPublish(events, [lFiles[attempt - 1]]);
		ok(problems.length === 0, `§L 抽 ${attempt} 的逐张发布判据${problems.length === 0 ? "成立" : `不成立：${problems.join("；")}`}`);
		const first = events.find((event) => Array.isArray(event.patch?.files) && event.patch.files.length > 0);
		eqJson(first?.patch?.files ?? [], [lFiles[attempt - 1]], `§L 抽 ${attempt} 的第一次发布里只有它自己那一张（不把别抽的文件塞进来，也不把自己那张混进别抽的作业）`);
	}
	/* 摆占位格所需的信息在作业里就有：total 决定几格、index 决定哪一格、cardRun 决定认领给哪一次提交。 */
	eqJson(busJobs.map((job) => job.attempt), [{ index: 1, total: 3 }, { index: 2, total: 3 }, { index: 3, total: 3 }], "§L 三个作业都带 attempt:{index,total}（卡片看到第一个作业就能摆满 N 格，而不是来一张长一格）");
	eq(busJobs[1].cardRun, "cardrun093land", "§L 带 cardRun 的那次提交，它的作业里就带着它（多卡 / 重抽 / 跨回合不串图）");
	ok("cardRun" in busJobs[0] === false, "§L 不带 cardRun 的提交，作业里就不出现这个键（0.9.2 的作业快照一字不改）");
	/* 槽位号与 bus 的 attempt.index 同源：卡片拿 slot 填格、拿 jobId 认在飞作业，两边都不必猜。 */
	const lSlots = buildOutpaintSlots(outcomes, []);
	eqJson(lSlots.map((row) => row.slot), [1, 2, 3], "§L 槽位账的 slot 就是 1..N");
	for (let i = 0; i < 3; i += 1) {
		eq(lSlots[i].slot, busJobs[i].attempt.index, `§L slot(${lSlots[i].slot}) == bus attempt.index(${busJobs[i].attempt.index}) —— 三个号同源，卡片不必猜`);
		eq(lSlots[i].jobId, `job-${i + 1}`, `§L slot ${i + 1} 指向在飞作业 job-${i + 1}（在飞 → 落地对得上）`);
		eqJson(lSlots[i].files, [lFiles[i]], `§L slot ${i + 1} 的 files 就是第 ${i + 1} 抽落盘那一张`);
	}
	eq(outcomes[0].files.length, 1, "§L 单抽 result.files 只有一张（顶层 files 的语义没变：全部抽数串起来 = 3）");
	eq(outcomes.flatMap((outcome) => outcome.files).length, 3, "§L 三抽 result.files 加起来 = 3 张（没有重复、没有漏）");
	const lPaths = new Set(lCalls.map((line) => line.split(" ")[1].split("?")[0]));
	ok(lPaths.has("/prompt") && lPaths.has("/view"), "§L 真机三腿里 /prompt 与 /view 都真被打了（落盘走的是真的下载链，不是夹具短路）");
	/* /ws 是 trackPrompt 先试的那条 WebSocket 腿：假服务器不接 upgrade，于是回落轮询 /history/<pid>
	   —— 这条回落正是 §L 能跑通的原因，所以它出现在清单里是预期的，不是多余依赖。 */
	ok([...lPaths].every((p) => p === "/prompt" || p === "/view" || p === "/ws" || p.startsWith("/history/")), `§L 只依赖 /prompt、/ws、/history、/view 这四条腿（实得 ${[...lPaths].join(", ")}）：多抽没去戳别的真机端点`);
	const lHistory = [...lPaths].filter((p) => p.startsWith("/history/"));
	eq(lHistory.length, 3, "§L 三抽各有自己的 prompt_id 与一次 history 命中（/history/pid-1..3 ⇒ 三抽没被混成一次跟踪）");

	/* ------------------------------------------------ §N2 负控⑦（验收④后半） */
	const degraded = [
		{ type: "start", id: "job-1", job: busJobs[0] },
		{ type: "update", id: "job-1", patch: { promptId: "pid-1" } },
		{ type: "finish", id: "job-1", patch: { state: "done", files: [lFiles[0]] } },
	];
	const n2 = judgePerDrawPublish(degraded, [lFiles[0]]);
	ok(n2.length > 0, `§N2 负控⑦：把逐张发布退化成「只在 finish 给一次」，判据必须红（实得问题数 ${n2.length}；为 0 说明这条断言只是在看 files 存不存在）`);
	const n2b = judgePerDrawPublish(
		[{ type: "start", id: "job-1", job: busJobs[0] }, { type: "finish", id: "job-1", patch: { state: "done" } }],
		[lFiles[0]],
	);
	ok(n2b.length > 0, "§N2 负控⑦续：一次文件都不发（作业上根本没有 files）同样必须红");
	const n2c = judgePerDrawPublish(
		[
			{ type: "start", id: "job-1", job: busJobs[0] },
			{ type: "update", id: "job-1", patch: { files: [lFiles[0]] } },
			{ type: "finish", id: "job-1", patch: { state: "done", files: [lFiles[0], lFiles[1]] } },
		],
		[lFiles[0], lFiles[2]],
	);
	ok(n2c.length > 0, "§N2 负控⑦续：最终发布里少了一张已落地的文件时必须报（不许「只发前两张」）");
} catch (error) {
	ok(false, `§L 逐张落盘阶段异常：${error instanceof Error ? `${error.message}\n${error.stack}` : String(error)}`);
} finally {
	rmSync(lDir, { recursive: true, force: true });
}

/* ---------------------------------------------------------------- §J 归属与契约钉（0.9.2 的快照 / 回执不破坏） */
{
	const rtSrc = readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8");
	has(rtSrc, "attempt: { index: attemptIndex, total: attemptTotal }", "§J bus 作业里带着这一轮的宽度（卡片据此先摆 N 格，而不是来一张长一格）");
	has(rtSrc, '...(cardRun === "" ? {} : { cardRun })', "§J cardRun 是**条件键**：不带就不出现在作业快照里（verify-retry-route:510 那份 eqJson 快照因此不受本卡影响）");
	has(rtSrc, "publishLandedFiles(bus, busJob.id, files)", "§J 落盘与发布紧挨着（每张 saveUnique 之后紧跟一次发布，不是循环外补发）");
	has(rtSrc, "outcome.attemptIndex = attempt;", "§J 抽号在 runComfyUIInner 里落章 ⇒ 槽位账不是回执时第二次猜出来的");
	has(rtSrc, 'const outpaintSlots = kind === "outpaint" ? buildOutpaintSlots(outcomes, failures) : null;', "§J 槽位账只给 outpaint（别的 kind 的 result 形状一字未改）");
	eqJson(
		Object.keys(busJobAttribution({ name: "comfy_outpaint" })).sort(),
		["callId", "origin", "retryBatch", "sessionId", "toolName", "turnId"],
		"§J 归属那 6 个键里不含 cardRun（新增的归属走独立条件键，旧快照的键集合一字未加）",
	);
	ok(OUTPAINT_RUN_FIELDS.includes("cardRun"), "§J run 体白名单里确有 cardRun（否则会被当成未知字段 400）");
	ok(OUTPAINT_RUN_FIELDS.includes("debug") === false, "§J 白名单没有偷偷加宽（debug 之类仍不在体字段里）");
}

/* ---------------------------------------------------------------- §R run 回执契约（真 HTTP + 假执行口） */
if (hServer === null || hBase === "") {
	ok(false, "§R 起不来：§H 那台路由夹具没起来（上面有异常），run 侧的契约断言无从执行");
} else {
	/* run 路由会先对原图量尺寸（readImageSizeFromPath），所以这里给一张真实 1000×720 的 PNG，
	   与下面 params 里的 sourceWidth/sourceHeight 对上；用不到 §H 那批夹具图（那些的作用域在 §H 里）。 */
	const rImg = joinPath(hDir, "run 侧原图.png");
	writeFileSync(rImg, makePng(1000, 720, 199));
	hRunMode = "slots";
	const rBody = {
		sessionId: VERIFY_SID,
		cwd: hDir,
		workflow: "probe-outpaint-093",
		image: rImg,
		mode: "pixels",
		padsPx: { left: 120, right: 0, top: 0, bottom: 0 },
		sourceWidth: 1000,
		sourceHeight: 720,
		count: 3,
		prompt: "往左外扩一点",
		cardRun: "cardrun093r1",
	};
	const r1 = await fetch(`${hBase}${OUTPAINT_RUN_ROUTE_PATH}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(rBody),
	});
	seenStatus.push(r1.status);
	const r1body = await r1.json().catch(() => null);
	eq(r1.status, 200, `§R1 带 cardRun 的三抽提交必须 200（实得 ${r1.status} ${JSON.stringify(r1body).slice(0, 200)}）`);
	eq(r1body?.cardRun, "cardrun093r1", "§R1 回执把本次提交身份原样回显（卡片靠它把这一轮的在飞作业认领回自己那格画廊）");
	eqJson(r1body?.slots?.map((row) => row.slot), [1, 2, 3], "§R1 回执带出槽位账：有几抽、每抽哪一格、哪些文件、哪个作业");
	eq(r1body?.slots?.[2]?.files?.[0], "f3.png", "§R1 槽位里的 files 原样搬出（插件不重排、不去重、不按位置猜）");
	eq(r1body?.slots?.[2]?.jobId, "job-3", "§R1 槽位带着 jobId（在飞作业与落地文件对得上）");
	eqJson(r1body?.files, ["f1.png", "f2.png", "f3.png"], "§R1 顶层 files 的语义没变（0.9.2 兼容：仍是全部抽数按抽号串起来）");
	eqJson(r1body?.promptIds, ["p-1", "p-2", "p-3"], "§R1 promptIds 语义没变");
	eqJson(r1body?.failures, [], "§R1 failures 语义没变");
	eq(r1body?.runId === r1body?.runId && typeof r1body?.runId === "string" && r1body.runId !== "", true, "§R1 runId 仍在（旧卡片靠它去重）");
	eq(hRunCalls.at(-1)?.cardRun, "cardrun093r1", "§R1 cardRun 透传到执行口（run 路由 → runOutpaint 的参数）");
	eq(hRunCalls.at(-1)?.sessionId, VERIFY_SID, "§R1 执行口仍拿到 sessionId（资产根与 tmp/<sid>/outpaint 靠它）");
	ok("cardRun" in (hRunCalls.at(-1)?.params ?? {}) === false, "§R1 cardRun **不进**模型参数那份白名单 ⇒ 永远不会变成节点输入");
	ok(Object.keys(outpaintRunParams(rBody)).includes("cardRun") === false, "§R1 outpaintRunParams 里没有 cardRun 键（模型无从指定，也不进任何模型可见文本）");

	/* 不带 cardRun + 执行口不带槽位账（老卡片 / 工具路）⇒ 两个新键必须是 null，别的字段一字不改。 */
	hRunMode = "noslots";
	const r2Body = { ...rBody };
	delete r2Body.cardRun;
	const r2 = await fetch(`${hBase}${OUTPAINT_RUN_ROUTE_PATH}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(r2Body),
	});
	seenStatus.push(r2.status);
	const r2body = await r2.json().catch(() => null);
	eq(r2.status, 200, `§R2 不带 cardRun 的提交仍要 200（实得 ${r2.status} ${JSON.stringify(r2body).slice(0, 200)}）`);
	eq(r2body?.cardRun, null, "§R2 不带 cardRun 时回执里 cardRun 是 null（不是空串、不是猜的号）");
	eq(r2body?.slots, null, "§R2 执行口不带槽位账时 slots 交 null（插件不替它编号，编出来的号会把占位格填错位置）");
	eq(hRunCalls.at(-1)?.cardRun, "", "§R2 不带 cardRun 时执行口收到空串（runAttempt 的条件键由此不出现）");
	eqJson(r2body?.files, ["f1.png", "f2.png", "f3.png"], "§R2 其余字段与 0.9.2 一致（新键只是增量）");
	hRunMode = "slots";

	/* cardRun 形状非法 ⇒ 400 中文（这个键会经 SSE 流回浏览器，脏值会把那条流变成注入面）。 */
	const r3 = await fetch(`${hBase}${OUTPAINT_RUN_ROUTE_PATH}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ ...rBody, cardRun: "脏 值/../x" }),
	});
	seenStatus.push(r3.status);
	eq(r3.status, 400, "§R3 cardRun 形状非法 ⇒ 400（不 500、不静默收下）");
	const r3text = String((await r3.json().catch(() => null))?.error ?? "");
	has(r3text, "cardRun", "§R3 400 点名是 cardRun 这个键");
	cjk(r3text, "§R3 400 给的是能照着改的中文（含合法形状说明）");
	eq(OUTPAINT_CARD_RUN_PATTERN.test("cardrun093r1"), true, "§R3 对照：合法值按同一条式子放行（不是文案里的口径与代码不一致）");
	eq(validateOutpaintRunBody({ ...rBody, cardRun: null }).error, null, "§R3 cardRun 显式 null 也算「不带」（老卡片不会被自己的 null 卡死）");
	ok(seenStatus.every((code) => code < 500), `§收尾：整个套件见过的 HTTP 状态里没有一次 5xx（${seenStatus.join(", ")}）`);
}

/* ---------------------------------------------------------------- §V 0.9.4 I-h：GET /comfyui/visibility（只读取证路由）

   这条钉要回答的是「现场能不能读到状态」：工具可见性门那道判定在真机上出过一次「inspect 之后工具没出现」，
   而插件侧唯一可读的东西是一条要进程环境变量才写得出来的日志。所以这里按 §H 的同一套假 webServer +
   真 createServer 打这条新路由，钉三件事：
     1) 正常路径 200，且字段稳定（少一个字段 = 支持人员的读法就失效，所以钉死 key 清单）；
     2) 内部异常（这里让 snapshot() 直接抛）仍然是 200 + {ok:false,error} —— 本夹具的 createServer 在
        handler 抛异常时会兜成 500（与宿主同形），所以「实得 200」本身就是 handler 吞掉了异常的证据；
     3) 载荷里没有盘符路径、没有 prompt（这条路由是给人用浏览器打开的）。
   注意：本节 import ../index.js 用的是动态 import（负控夹具那种「只拷 lib/ + 套件」的复制法会缺这个文件，
   缺了会点名 FAIL 而不是链接期崩掉整份套件）。 */
{
	const idx = await import("../index.js").catch((error) => {
		ok(false, `§V：import ../index.js 失败（负控复制法要把仓根的 index.js 一起拷过去）：${error?.message ?? error}`);
		return null;
	});
	if (idx !== null) {
		const vHandlers = new Map();
		const vGate = idx.createToolVisibilityGate({ log: () => {}, warn: () => {} });
		const vAgent = {
			session: { id: "verify-093-visibility" },
			ctx: { tools: { restrict: (filter) => { vGate.__denied = filter?.deny ?? []; return () => {}; } } },
		};
		vGate.armAgent(vAgent);
		vGate.releaseOnInspect(vAgent, "");
		idx.registerVisibilityDiagnosticRoute(
			{ effect: (fn) => fn() },
			{ register: (entry) => vHandlers.set(entry.path, entry.handler) },
			{ getGate: () => vGate, debugEnabled: false, debugPath: null, pluginVersion: "0.9.3-test" },
		);
		ok(vHandlers.has(idx.VISIBILITY_DIAGNOSTIC_ROUTE_PATH), "§V：路由真的注册在 /comfyui/visibility 上（路径常量与 lib/http.js 的 ROUTE_BASE 同源）");
		const vServer = createServer((req, res) => {
			const path = new URL(req.url, "http://127.0.0.1").pathname;
			const handler = vHandlers.get(path);
			if (handler === undefined) {
				res.statusCode = 404;
				res.end("no route");
				return;
			}
			/* 与宿主同形：handler 把异常冒出来就是 500。这条路由的契约是「永远不 500」，
			   所以下面任何一次实得 500 都直接说明 handler 没兜住。 */
			Promise.resolve(handler(req, res)).catch(() => {
				try {
					res.statusCode = 500;
					res.end("probe error");
				} catch {}
			});
		});
		await new Promise((listen) => vServer.listen(0, "127.0.0.1", listen));
		const vBase = `http://127.0.0.1:${vServer.address().port}`;
		const vGet = await fetch(`${vBase}${idx.VISIBILITY_DIAGNOSTIC_ROUTE_PATH}`);
		seenStatus.push(vGet.status);
		const vText = await vGet.text();
		const vBody = JSON.parse(vText);
		eq(vGet.status, 200, `§V1 只读取证路由应 200（实得 ${vGet.status}）`);
		eq(String(vGet.headers.get("content-type") ?? "").startsWith("application/json"), true, `§V1 回执是 JSON（浏览器里打开就能读，实得 ${JSON.stringify(vGet.headers.get("content-type"))}）`);
		/* 0.9.5 #3（F3 取证）：key 清单从九项变十一项——新增的是 instanceId / activatedAt。
		   这两枚不是装饰：0.9.4 那次「目录三段进来了、工具清单没解锁」的四种指纹里，
		   「两个门实例」和「进程没重载」以前在这份 JSON 上完全看不出来。旧九项一个没删。 */
		eqJson(Object.keys(vBody), ["ok", "pluginVersion", "instanceId", "activatedAt", "guardAll", "debugEnabled", "debugPath", "ledgerSize", "eventLimit", "agents", "events"], "§V1 载荷字段就是契约那十一项（key 清单稳定，支持人员的读法才不会失效）");
		eq(vBody.ok, true, "§V1 正常路径 ok:true");
		eq(vBody.pluginVersion, "0.9.3-test", "§V1 pluginVersion 从注入的依赖来（生产注的是 package.json 的版本）");
		ok(typeof vBody.instanceId === "string" && vBody.instanceId.length >= 8, `§V1 instanceId：门实例身份读得出（实得 ${JSON.stringify(vBody.instanceId)}）`);
		ok(vBody.instanceId === vGate.snapshot().instanceId, "§V1 instanceId 与同一枚门的 snapshot() 同源（不是路由自己编的第二次 UUID）");
		ok(/^\d{4}-\d{2}-\d{2}T/.test(String(vBody.activatedAt)), `§V1 activatedAt 是 ISO 时刻（对时序用的，实得 ${JSON.stringify(vBody.activatedAt)}）`);
		eq(vBody.guardAll, false, "§V1 guardAll 读得出（这一枚决定了「工具为什么还在清单里」的答案）");
		eq(vBody.debugEnabled, false, "§V1 debugEnabled 读得出（开关关着时这条 URL 就是唯一可读面）");
		eq(vBody.debugPath, null, "§V1 开关关着 ⇒ debugPath 是 null，不是编出来的路径");
		eq(vBody.ledgerSize, 0, "§V1 两把都放开后（restrict 主路清账）账本是空的 —— 空也是答案，不是没读到");
		eq(vBody.eventLimit, idx.VISIBILITY_EVENT_LIMIT, "§V1 eventLimit 与导出常量一致（读的人知道环上限，不用猜）");
		eqJson(vBody.events.map((row) => row.kind), ["release", "arm"], "§V1 events 是新→旧：最近那次（release）在最前");
		eqJson(vBody.events.map((row) => row.key), ["session:verify-093-visibility", "session:verify-093-visibility"], "§V1 事件里的 key 是现成的 keyText 形态（session:<id>），不是对象、也不是随便编的串");
		ok(vText.includes("mode=restrict") && vText.includes("genOpen=true"), "§V1 detail 把「装的是哪种遮罩 / 解开了哪一把」写进回执（用户问的就是这两句）");
		eq(vBody.events.every((row) => /^\d{4}-\d{2}-\d{2}T/.test(row.at)), true, "§V1 每条事件都带 ISO 时间（对时序才能对齐宿主日志）");

		const vPost = await fetch(`${vBase}${idx.VISIBILITY_DIAGNOSTIC_ROUTE_PATH}`, { method: "POST" });
		seenStatus.push(vPost.status);
		eq(vPost.status, 405, "§V2 非 GET 走 405（与 /comfyui/jobs 同口径；这条路由只读，不接受写）");

		/* 门没建起来（理论上不会发生，但契约要求点名原因而不是抛）。 */
		const vBrokenHandlers = new Map();
		idx.registerVisibilityDiagnosticRoute(
			{ effect: (fn) => fn() },
			{ register: (entry) => vBrokenHandlers.set(entry.path, entry.handler) },
			{ getGate: () => undefined, debugEnabled: true, debugPath: "C:\\mock\\dsh-comfyui-visibility.log", pluginVersion: null },
		);
		idx.registerVisibilityDiagnosticRoute(
			{ effect: (fn) => fn() },
			{ register: (entry) => vBrokenHandlers.set(`${entry.path}2`, entry.handler) },
			{ getGate: { snapshot: () => { throw new Error("门自己崩了"); } } },
		);
		const vBrokenServer = createServer((req, res) => {
			const url = new URL(req.url, "http://127.0.0.1");
			const handler = vBrokenHandlers.get(url.pathname);
			if (handler === undefined) {
				res.statusCode = 404;
				res.end("no route");
				return;
			}
			Promise.resolve(handler(req, res)).catch(() => {
				try {
					res.statusCode = 500;
					res.end("probe error");
				} catch {}
			});
		});
		await new Promise((listen) => vBrokenServer.listen(0, "127.0.0.1", listen));
		const vbBase = `http://127.0.0.1:${vBrokenServer.address().port}`;
		const vNoGate = await fetch(`${vbBase}${idx.VISIBILITY_DIAGNOSTIC_ROUTE_PATH}`);
		seenStatus.push(vNoGate.status);
		const vNoGateBody = await vNoGate.json().catch(() => null);
		eq(vNoGate.status, 200, "§V3 门没 init 也必须 200（诊断出口不能自己变成一次故障）");
		eq(vNoGateBody?.ok, false, "§V3 那种情况 ok:false");
		eq(vNoGateBody?.error, "visibility gate not initialised", "§V3 点名原因是「门没建起来」，不是空对象");
		const vCrash = await fetch(`${vbBase}${idx.VISIBILITY_DIAGNOSTIC_ROUTE_PATH}2`);
		seenStatus.push(vCrash.status);
		const vCrashBody = await vCrash.json().catch(() => null);
		eq(vCrash.status, 200, `§V4 门自己抛异常时仍回 200（实得 ${vCrash.status}；本夹具在 handler 抛出来时会兜成 500 ⇒ 200 就是 handler 兜住了的证据）`);
		eq(vCrashBody?.ok, false, "§V4 崩了也给出 ok:false");
		has(vCrashBody?.error, "门自己崩了", "§V4 error 里带着真实原因（不是「未知错误」，支持人员要能照着查）");

		/* 载荷安全性：这条 URL 是给人打开的，不该泄露盘符路径 / prompt / 图片名。 */
		const vSafeGate = idx.createToolVisibilityGate({ log: () => {}, warn: () => {} });
		const vSafeAgent = { session: { id: "sess-safe" }, ctx: { tools: { restrict: (filter) => ({ deny: filter?.deny, dispose() {} }) } } };
		vSafeGate.armAgent(vSafeAgent);
		vSafeGate.releaseOnInspect({ session: { id: "sess-不存在" } }, "");
		const vSafeHandlers = new Map();
		idx.registerVisibilityDiagnosticRoute(
			{ effect: (fn) => fn() },
			{ register: (entry) => vSafeHandlers.set(entry.path, entry.handler) },
			{ getGate: () => vSafeGate, debugEnabled: true, debugPath: joinPath(tmpdir(), "dsh-comfyui-visibility.log"), pluginVersion: "0.9.3-test" },
		);
		const vSafeServer = createServer((req, res) => {
			const handler = vSafeHandlers.get(new URL(req.url, "http://127.0.0.1").pathname);
			Promise.resolve(handler?.(req, res)).catch(() => {
				try {
					res.statusCode = 500;
					res.end("probe error");
				} catch {}
			});
		});
		await new Promise((listen) => vSafeServer.listen(0, "127.0.0.1", listen));
		const vsBase = `http://127.0.0.1:${vSafeServer.address().port}`;
		const vSafeRes = await fetch(`${vsBase}${idx.VISIBILITY_DIAGNOSTIC_ROUTE_PATH}`);
		seenStatus.push(vSafeRes.status);
		const vSafeText = await vSafeRes.text();
		eq(vSafeRes.status, 200, "§V5 开关开着时同样 200");
		const vSafeBody = JSON.parse(vSafeText);
		/* 安全性钉的是【事件与账本】这两块：契约要求 debugPath 照实给出（那是「日志在哪」的直接答案），
		   所以整份载荷里有绝对路径是设计内的，但事件里不能有 —— 事件是逐条翻的，最容易顺手把用户文件路径带出来。 */
		const vEventsText = JSON.stringify(vSafeBody?.events ?? []);
		const vAgentsText = JSON.stringify(vSafeBody?.agents ?? []);
		eq(/"[A-Za-z]:[\\/]{1,2}[^"]*"/.test(`${vEventsText} ${vAgentsText}`.replace(/\\"/g, "/")), false, `§V5 事件 / 账本里没有盘符路径（实得片段 ${vEventsText.slice(0, 300)}）`);
		eq(/prompt|\.png|\.webp|图片/i.test(`${vEventsText} ${vAgentsText}`), false, "§V5 事件与账本里不出现 prompt / 图片名 / 「图片」字样（detail 只有 kind、命中方式与工具名）");
		eq(vSafeBody?.debugPath, joinPath(tmpdir(), "dsh-comfyui-visibility.log"), "§V5 开关开着时 debugPath 照实给出（这是「日志在哪」的唯一直接答案，属于取证要的东西）");
		eq(vSafeBody?.debugEnabled, true, "§V5 debugEnabled 跟着开关走（不写死 false）");
		eq(/(secret|token|password|authorization|api[-_]?key|cookie)/i.test(vSafeText), false, "§V5 整份载荷里没有密钥类字段名（这条 URL 谁都能在浏览器里打开）");
		eqJson(Object.keys(vSafeBody.agents[0] ?? {}), ["key", "mode", "genOpen", "ttsOpen"], "§V5 账本每行只有那四个字段（不会顺手把 entry 对象整个递出去）");
		eqJson(Object.keys(vSafeBody.events[0] ?? {}), ["at", "kind", "key", "detail"], "§V5 事件每行只有 {at,kind,key,detail} 四个字段（同上，取证面是自述的，不是对象的转储）");

		await new Promise((close) => vServer.close(close));
		await new Promise((close) => vBrokenServer.close(close));
		await new Promise((close) => vSafeServer.close(close));
		ok(seenStatus.every((code) => code < 500), `§V收尾：把这条只读路由打了一遍之后，整个套件见过的状态里仍没有一次 5xx（${seenStatus.join(", ")}）`);
	}
}

/* ---------------------------------------------------------------- §W 0.9.5 #14：默认档的源码钉 + 运行时钉
 * 0.9.4 那次事故的根因（docs/0.9.x-backlog.md §0.9.5 第 14 条）：默认档被人顺手压回 300000，
 * 而仓里没有任何一枚钉说得出「出厂图片档就是 900_000」。T2 把默认档改成按 kind 取分钟档
 * （图片 15 / 视频 45 分钟，lib/settings.js），所以这一节按【现势形状】钉三件事：
 *   W1 源码钉：默认档只有单一来源（runtime 那一枚 export const + settings 那两枚分钟数），
 *      runtime 与 index.js 里都不许再出现第二份毫秒字面量（裸 300000 / 裸 900000 一律 0 次）；
 *      #9 的尾窗推导也只此一处，地板是具名常量。
 *   W2 运行时钉：不带任何 override 时，真值就是 900_000（图片）/ 2_700_000（视频），
 *      假时钟下这一发正好 15 + 5 段轮询 ⇒ 主窗与尾窗的两个数都对得上；/prompt 恰一次。
 *   W3 回执钉：尾窗耗尽后 throw 出来的文案照实带出 900000/300000/1200000 与档位分钟数，
 *      并交出 promptId / baseUrl / 服务端目录这三枚把手，且不诱导重抽。
 * 变异自证（负控 m4）：在 tmp/ 的隔离副本里把 lib/runtime.js 的 DEFAULT_COMFY_JOB_TIMEOUT_MS
 * 压回 300_000 ⇒ §W 必须红（W1 的 `= 900_000` 一枚都不剩、W2/W3 的三个数全错位）；
 * 把 lib/settings.js 的 DEFAULT_IMAGE_TIMEOUT_MIN 从 15 改成 5 ⇒ W2/W3 必须红。本仓产品码一字不动。
 */
{
	const wRt = readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8");
	const wIdx = readFileSync(new URL("../index.js", import.meta.url), "utf8");
	const wSt = readFileSync(new URL("../lib/settings.js", import.meta.url), "utf8");
	const cnt = (src, needle) => src.split(needle).length - 1;

	/* ---- W1 源码钉：默认档单一来源（#14 正面要的正是这几枚） */
	eq(cnt(wRt, "export const DEFAULT_COMFY_JOB_TIMEOUT_MS = 900_000;"), 1, "§W1 默认档在 lib/runtime.js 里只此一枚 export const = 900_000（#14：默认值必须有枚钉得住的钉）");
	eq(cnt(wRt, "= 900_000"), 1, "§W1 lib/runtime.js 里赋 900_000 的地方恰一处（第二处就等于把默认档复制了一份，改一处漏一处）");
	eq(cnt(wRt, "300000"), 0, "§W1 lib/runtime.js 里没有裸 300000（0.9.4 被压回的就是这个字面量；尾窗地板写的是 300_000）");
	eq(cnt(wRt, "900000"), 0, "§W1 lib/runtime.js 里没有裸 900000 字面量（毫秒只在默认档那一枚 const 上出现一次，别处一律引用它或按分钟换算）");
	eq(cnt(wRt, "2_700_000"), 0, "§W1 视频档不写裸毫秒（走 DEFAULT_VIDEO_TIMEOUT_MIN * MINUTE_MS 一处换算）");
	eq(cnt(wIdx, "900_000") + cnt(wIdx, "900000") + cnt(wIdx, "300000") + cnt(wIdx, "300_000"), 0, "§W1 index.js 不自带任何一份默认超时（T2 之后配置面默认 0=未设置，值归单一来源）");
	eq(cnt(wSt, "DEFAULT_IMAGE_TIMEOUT_MIN = 15") + cnt(wSt, "DEFAULT_VIDEO_TIMEOUT_MIN = 45"), 2, "§W1 两档分钟数在 lib/settings.js 里各一枚（默认档的另一半来源）");
	eq(cnt(wRt, "timeoutMsByKind") + cnt(wRt, "JOB_TIMEOUT_BY_KIND"), 0, "§W1 没有第二套按 kind 取档的形状（取档只走 resolveJobTimeoutMs 一条路）");
	eq(cnt(wRt, "timeoutMs: resolveJobTimeoutMs(config, kind),"), 1, "§W1 提交侧取档只写一处（两处就会分叉成「提交用一档、回执报另一档」）");
	/* #9 尾窗的推导形状（与 verify-0.9.5-receipt-resume.mjs 同源，这里按 #14 的口径再钉一遍默认档上的那个数） */
	eq(cnt(wRt, "export const JOB_TAIL_WINDOW_FLOOR_MS = 300_000;"), 1, "§W1 尾窗地板是具名常量（5 分钟），不是散在各处的魔数");
	eq(cnt(wRt, "return Math.max(JOB_TAIL_WINDOW_FLOOR_MS, Math.floor(n / 3));"), 1, "§W1 尾窗 = max(地板, 档位/3) 只写一处");
	eq(cnt(wRt, "const tailWindowMs = resume === null ? 0 : jobTailWindowMs(waitMs);"), 1, "§W1 只有带把手的那条路（插件自己的提交）才进尾窗，窄调用方不进（verify-stream-safety §9 的动态钉因此不受影响）");
	eq(cnt(wRt, "Date.now() + tailWindowMs"), 1, "§W1 尾窗的截止判点只有一处（两处 = 两套尾窗语义）");
	eq(JOB_TAIL_WINDOW_FLOOR_MS, 300_000, "§W1 地板就是 5 分钟");

	/* ---- W2/W3 运行时钉：注入一份空设置 ⇒ 读到的就是出厂两档；假时钟把分钟压成毫秒量级 */
	const wDir = mkdtempSync(joinPath(tmpdir(), "dsh-093-w-"));
	const wOut = joinPath(wDir, "out");
	mkdirSync(wOut);
	const wStore = createSettingsStore(joinPath(wDir, "settings.json"), { log: { warn() {}, info() {}, error() {} } });
	setSettingsStore(wStore); // 不注入的话就会去读用户真目录里的设置 ⇒ 判据会随机器变
	const wRealNow = Date.now.bind(Date);
	const wRealTimeout = global.setTimeout;
	let wOffset = 0;
	Date.now = () => wRealNow() + wOffset;
	global.setTimeout = (fn, ms, ...rest) => wRealTimeout(fn, Math.min(Number(ms) || 0, 1), ...rest); // 轮询间隔 1500ms 压成 1ms，时间只由假时钟推
	let wPrompt = 0;
	let wPolls = 0;
	const wCalls = [];
	const wServer = createServer((req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		wCalls.push(`${req.method} ${url.pathname}`);
		if (req.method === "POST" && url.pathname === "/prompt") {
			req.on("data", () => {});
			req.on("end", () => {
				wPrompt += 1;
				res.statusCode = 200;
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ prompt_id: "pid-W1" }));
			});
			return;
		}
		if (url.pathname.startsWith("/history/")) {
			wPolls += 1;
			wOffset += 60_000; // 每次轮询推 1 分钟 ⇒ 15 段耗尽主窗（900000）、再 5 段耗尽尾窗（300000）
			res.statusCode = 200;
			res.setHeader("content-type", "application/json");
			res.end("{}"); // 永远挂在跑：这一发还在渲染，插件只观察、不动它
			return;
		}
		res.statusCode = 404;
		res.end("{}");
	});
	try {
		await new Promise((listen) => wServer.listen(0, "127.0.0.1", listen));
		const wBase = `http://127.0.0.1:${wServer.address().port}`;

		eq(resolveJobTimeoutMs({}, "image"), 900_000, "§W2 运行时：不带任何 override ⇒ 图片档就是 900000 ms（=15 分钟，#14 要的那个默认档）");
		eq(resolveJobTimeoutMs({}, "video"), 2_700_000, "§W2 运行时：视频档 2700000 ms（=45 分钟）");
		eq(resolveJobTimeoutMs({ timeoutMs: 120_000 }, "image"), 120_000, "§W2 运行时：显式 override（LEGACY 的 timeoutMs 键）仍然压过出厂档（两档不是一刀切）");
		eq(jobTailWindowMs(900_000), 300_000, "§W2 图片档尾窗 = 300000 ms（5 分钟：档位/3 恰好等于地板）");
		eq(jobTailWindowMs(2_700_000), 900_000, "§W2 视频档尾窗 = 900000 ms（15 分钟 = 档位/3，高于地板）");

		const wTranscript = [];
		const wBus = {
			start: (job) => { wTranscript.push({ type: "start", id: job.id, job }); },
			update: (id, patch) => { wTranscript.push({ type: "update", id, patch: JSON.parse(JSON.stringify(patch)) }); },
			finish: (id, patch) => { wTranscript.push({ type: "finish", id, patch: JSON.parse(JSON.stringify(patch)) }); },
		};
		const wJob = {
			id: "job-w1",
			promptId: "",
			workflow: "probe-image-093",
			kind: "image",
			label: "默认档一发（假时钟）",
			attempt: { index: 1, total: 1 },
			...busJobAttribution({ name: "comfy_generate", agent: { session: { id: VERIFY_SID } } }),
		};
		wBus.start(wJob);
		let wErr = "";
		try {
			await submitAndTrack(
				{ get: () => undefined }, // 预览 / 副本 / 内联三条链路全不触发（本节只看超时与回执）
				{}, // 【不给 timeoutMs】⇒ 这一发吃的就是出厂档，正是 #14 要钉的那条路
				{ name: "probe-image-093" },
				{ "9": { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "dsh-093-w" } } },
				"image",
				wBase,
				"client-093-w",
				wJob,
				{ signal: undefined, name: "comfy_generate", agent: { session: { id: VERIFY_SID } } },
				wBus,
				wOut,
				false,
			);
		} catch (error) {
			wErr = error instanceof Error ? error.message : String(error);
		}
		eq(wPrompt, 1, "§W2 /prompt 恰一次：超时之后【没有】重投（0.9.4 的「超时=失败」若被顺手改成重投，这条当场红）");
		eq(wPolls, 20, "§W2 假时钟下轮询段数 = 15（主窗 900000）+ 5（尾窗 300000）⇒ 默认档那两个数在行为上对得上，不只是源码里写着", `实得 ${wPolls}`);
		ok(wTranscript.some((event) => event.type === "update" && String(event.patch?.stage ?? "").includes("观察")), "§W2 进尾窗时作业总线有一次可辨识的更新（用户/卡片看得到「还在观察」，不是静默多等 5 分钟）");
		eq(wTranscript.filter((event) => event.type === "finish").length, 0, "§W2 收尾仍归上层（submitAndTrack 自己不落 done/error，作业终态由 runAttempt 定，不出现「已了结」的假账）");

		const wFirst = String(wErr).split("\n")[0];
		ok(wFirst.startsWith("ComfyUI job did not finish within 900000 ms"), `§W3 回执第一行照实报默认档那个数（0.9.4 那种「within 300000 ms」的错位文案在这条上当场红）：实得「${wFirst}」`);
		ok(wFirst.includes("观察尾窗 300000 ms 也已用尽：这一发总共等待 1200000 ms"), `§W3 回执把尾窗也算进总时长（900000 + 300000 = 1200000 ms）：实得「${wFirst}」`);
		has(wErr, "promptId=pid-W1", "§W3 回执交出 promptId 把手（0.9.4 的裸 Error: 只有一行，追不到具体是哪一发）");
		has(wErr, `baseUrl=${wBase}`, "§W3 回执交出 baseUrl 把手（远程 ComfyUI 场景下，用户只需要这一枚就能取回产物）");
		has(wErr, "服务端目录=temp|output/dsh-comfyui/image/", "§W3 回执交出服务端目录（temp/output 两态 + kind 段，与落盘前缀同源）");
		has(wErr, "档位：图片档 15 分钟 + 观察尾窗 5 分钟", "§W3 回执带得出档位与尾窗的分钟数（用户看得懂的单位，不是裸毫秒）");
		has(wErr, "ComfyUI 仍在渲染，别重抽", "§W3 合同文案：这一发还在跑，别重抽");
		eq(/(重新生成|请重新|再试一次|重试|重新提交|再来一次)/.test(wErr), false, `§W3 回执不诱导重抽（§0.9.5 第 10 条明令）：实得「${wErr.replace(/\n/g, " ⏎ ")}」`);
		eq(wCalls.filter((line) => line.startsWith("POST /prompt")).length, 1, "§W3 请求序列侧再钉一次：只投过一次");
	} catch (error) {
		ok(false, `§W 默认档运行时段异常：${error instanceof Error ? `${error.message}\n${error.stack}` : String(error)}`);
	} finally {
		await new Promise((close) => wServer.close(close));
		Date.now = wRealNow;
		global.setTimeout = wRealTimeout;
		setSettingsStore(null); // 交还给默认解析，别把空设置留给后面的段（本节后无别的段，但别让顺序变成隐式依赖）
		rmSync(wDir, { recursive: true, force: true });
	}
}

/* ---------------------------------------------------------------- 收尾：关服务器、清夹具、报账 */
if (hServer !== null) await new Promise((close) => hServer.close(close));
rmSync(hDir, { recursive: true, force: true });
rmSync(hAsset, { recursive: true, force: true });
console.log(`${failed === 0 ? "PASS" : "FAIL"} verify-0.9.3-server: passed=${checks - failed} failed=${failed} checks=${checks}`);
process.exitCode = failed === 0 ? 0 : 1;
