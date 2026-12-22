#!/usr/bin/env node
/* tests/verify-card-art.mjs — t1 需求6:玻璃卡片图路由 GET /comfyui/card-art?family=<key>
 *
 * 真实现、真文件、零子进程:真 registerCardArtRoutes 打进假 webServer,响应走真 sendError /
 * 真 createReadStream 管道;图字节直接读仓库里 shipped 的 cards/<key>.webp(测试不改二进制)。
 * 期望文案一律切源码(切片自证),不手抄副本。写盘只落在 mkdtemp(用来测「打包漏了 cards/」
 * 这条 404 路径),仓库零改动。
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";

import { BUNDLE_DIR } from "../lib/assets.js";
import { FAMILIES, detectFamily } from "../lib/families.js";
import { ROUTE_BASE } from "../lib/http.js";
import { CARD_ART_CACHE_CONTROL, registerCardArtRoutes } from "../lib/routes/card-art.js";

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const sliceInner = (src, start, end, what) => {
	const a = src.indexOf(start);
	if (a === -1) throw new Error(`切片失败:${what} 找不到起点锚 ${JSON.stringify(start)}`);
	const b = src.indexOf(end, a + start.length);
	if (b === -1) throw new Error(`切片失败:${what} 找不到终点锚 ${JSON.stringify(end)}`);
	return src.slice(a + start.length, b);
};

const CA_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "routes", "card-art.js"), "utf8");
const scratchDirs = [];
const freshDir = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
};

/* ---------- 0. 切片自证:错误文案取自当前源码 ---------- */
const UNKNOWN_MSG = sliceInner(CA_SRC, 'sendError(res, 404, "', '")', "未知 family 文案");
const METHOD_MSG = sliceInner(CA_SRC, 'sendError(res, 405, "', '")', "非 GET 文案");
const MISSING_HEAD = sliceInner(CA_SRC, "sendError(res, 404, \u0060", "'", "缺文件文案首段"); // → card art missing for␠
eq(UNKNOWN_MSG, "unknown card family", "切片自证:未知 family 的 404 文案就是契约要求的这句");
eq(METHOD_MSG, "method not allowed", "切片自证:非 GET 走的是通用 405 文案");
ok(CA_SRC.includes("ctx.effect(") && CA_SRC.includes("webServer.register({"), "切片自证:注册手法与 lib/routes/assets.js 一致(ctx.effect + webServer.register)");
ok(CA_SRC.includes('kind: "exact"'), "切片自证:路由是 kind:\"exact\"(不是 prefix 路由)");
/* 0.7.0 t2 (11-25 crash sweep): 成功分支不再自己 createReadStream(...).pipe(res) —— 那个写法没有
   'error' 监听，Windows 上一个被播放器/杀软占住的 webp 会把 EPERM 甩成宿主未捕获异常。现在文件字节
   交给 lib/http.js 的 streamFileResponse（它挂 error、头未发时回 503 JSON），本路由只声明状态行与头。 */
ok(CA_SRC.includes("streamFileResponse(res, file, {"), "切片自证:成功分支交给 streamFileResponse 流式回文件(不整块读进内存)");
ok(!CA_SRC.includes("createReadStream"), "切片自证:card-art 里不存在裸的 createReadStream/pipe 手挂(错误监听在唯一那个 helper 里)");
ok(CA_SRC.includes("guardRoute((req, res) =>"), "切片自证:handler 被 guardRoute 包住(意外抛错只回 500 JSON,不会打到宿主进程)");

/* ---------- 1. 真注册:拿到路由对象 ---------- */
const routes = [];
registerCardArtRoutes({ effect: (fn) => { fn(); } }, { register: (route) => { routes.push(route); } });
eq(routes.length, 1, "card-art 只注册一条路由");
const route = routes[0];
eq(route.kind, "exact", '注册 kind === "exact"');
eq(route.path, `${ROUTE_BASE}/card-art`, `注册 path === ${ROUTE_BASE}/card-art`);

/** 真 handler → 真 res(Writable):状态/头/字节都从管道里取。 */
const callRoute = async (method, url, handler = route.handler) => {
	const chunks = [];
	const res = new Writable({ write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); } });
	res.statusCode = null;
	res.headers = null;
	res.writeHead = (status, headers) => {
		res.statusCode = status;
		res.headers = headers ?? {};
	};
	const finished = new Promise((resolve) => res.on("finish", () => resolve(true)));
	handler({ method, url }, res);
	const ended = await Promise.race([
		finished,
		new Promise((resolve) => {
			const t = setTimeout(() => resolve(false), 4000);
			if (typeof t.unref === "function") t.unref();
		}),
	]);
	ok(ended, `${method} ${url} 必须以 end()/pipe 收尾(否则连接挂死)`);
	const body = Buffer.concat(chunks);
	let json = null;
	if (/application\/json/.test((res.headers ?? {})["content-type"] ?? "")) {
		try {
			json = JSON.parse(body.toString("utf8"));
		} catch {
			json = null;
		}
	}
	return { status: res.statusCode, headers: res.headers ?? {}, body, json };
};

/* ---------- 2. 全部 family:200 + image/webp + 缓存头 + 真字节 ---------- */
const cardsDir = join(BUNDLE_DIR, "cards");
const onDisk = readdirSync(cardsDir).filter((f) => f.endsWith(".webp")).map((f) => f.slice(0, -".webp".length)).sort();
/* 0.9.9：加 seedvr（SeedVR 高清放大族，卡面 cards/seedvr.webp）⇒ 族数钉 10 → 11。
   下面两条双向 for 循环本来就把「FAMILIES ⇄ cards/」当集合双向对齐钉着，
   这条数字钉只是防「加了 key 忘了配图」与「配了图忘了加 key」之外的整表漂移。 */
eq(FAMILIES.length, 11, "FAMILIES 是十一枚 family(0.9.9 加了 seedvr；与 cards/ 一套图对齐)");
ok(onDisk.includes("seedvr") && FAMILIES.includes("seedvr"), "0.9.9：seedvr 族与 cards/seedvr.webp 同时存在（识别到 SeedVR 工作流就用这张图）");
for (const key of FAMILIES) ok(onDisk.includes(key), `family ${key} 在 cards/ 里有同名 .webp(路由才不会 404)`);
for (const key of onDisk) ok(FAMILIES.includes(key), `cards/${key}.webp 有对应 family(打包的图都能被取到)`);

for (const key of FAMILIES) {
	const got = await callRoute("GET", `${ROUTE_BASE}/card-art?family=${encodeURIComponent(key)}`);
	eq(got.status, 200, `family=${key} → 200`);
	eq(got.headers["content-type"], "image/webp", `family=${key} 的 content-type 是 image/webp`);
	eq(got.headers["cache-control"], CARD_ART_CACHE_CONTROL, `family=${key} 带 Cache-Control`);
	const size = Number(got.headers["content-length"]);
	eq(got.body.length, size, `family=${key} 的 content-length 与实际字节数一致`);
	const real = statSync(join(cardsDir, `${key}.webp`)).size;
	eq(size, real, `family=${key} 回的是仓库里那份真图(${real} 字节)`);
	ok(got.body.length > 1000, `family=${key} 的图不是占位小文件(${got.body.length} 字节)`);
	eq(got.body.subarray(0, 4).toString("latin1"), "RIFF", `family=${key} 的字节以 RIFF 开头(是真 webp)`);
	eq(got.body.subarray(8, 12).toString("latin1"), "WEBP", `family=${key} 的字节带 WEBP 标志`);
}
eq(CARD_ART_CACHE_CONTROL, "public, max-age=86400", "缓存头是契约里的 public, max-age=86400(只随重装 bundle 变)");

/* ---------- 3. allowlist:未知 family / 遍历 / 空值一律 404,且不漏字节 ---------- */
const hostile = [
	"", // 没带 family 参数
	"nope",
	"QWEN", // key 是小写;面板拿的就是 detectFamily 的小写 key
	"qwen.webp", // 不能靠后缀绕过 allowlist
	"qwen/",
	"..",
	"../",
	"../index.js",
	"..\\..\\package.json",
	"%2e%2e%2findex",
	"..%2F..%2Fpackage.json",
	"qwen%00.png",
	"blank;type=png",
];
for (const raw of hostile) {
	const got = await callRoute("GET", `${ROUTE_BASE}/card-art?family=${raw}`);
	eq(got.status, 404, `family=${JSON.stringify(raw)} → 404`);
	eq(got.json?.error, UNKNOWN_MSG, `family=${JSON.stringify(raw)} 的 404 体是 {"error":"${UNKNOWN_MSG}"}`);
	ok(!got.body.subarray(0, 4).equals(Buffer.from("RIFF")), `family=${JSON.stringify(raw)} 没有吐任何 webp 字节`);
	ok(got.body.length < 400, `family=${JSON.stringify(raw)} 的响应体只是错误信封`);
}
const noParam = await callRoute("GET", `${ROUTE_BASE}/card-art`);
eq(noParam.status, 404, "不带 family 参数 → 404");
eq(noParam.json?.error, UNKNOWN_MSG, "不带 family 参数的 404 体也是 unknown card family");

/* ---------- 4. 非 GET → 405 ---------- */
for (const method of ["POST", "PUT", "DELETE", "HEAD", "OPTIONS"]) {
	const got = await callRoute(method, `${ROUTE_BASE}/card-art?family=qwen`);
	eq(got.status, 405, `${method} → 405`);
	eq(got.json?.error, METHOD_MSG, `${method} 的 405 体是 {"error":"${METHOD_MSG}"}`);
}

/* ---------- 5. 打包漏 cards/ 的冒烟测:cardsDir 覆写 → 404 指名期望路径 ---------- */
const emptyDir = freshDir("comfyui-cardart-empty-");
const emptyRoutes = [];
registerCardArtRoutes({ effect: (fn) => { fn(); } }, { register: (r) => { emptyRoutes.push(r); } }, { cardsDir: emptyDir });
eq(emptyRoutes.length, 1, "options.cardsDir 覆写仍然只注册一条路由");
const missing = await callRoute("GET", `${ROUTE_BASE}/card-art?family=qwen`, emptyRoutes[0].handler);
eq(missing.status, 404, "cards/ 目录缺失时 family=qwen → 404(不是 500)");
eq(missing.json?.error, `${MISSING_HEAD}'qwen' (expected ${join(emptyDir, "qwen.webp")})`, "缺文件的 404 文案 = 源码散文 + 实际 family + 期望路径(打包缺图一眼可定位)");
// statSync 成功但不是普通文件(目录顶名)也必须 404,不能把目录当图 stream 出去
const dirHijack = freshDir("comfyui-cardart-dir-");
mkdirSync(join(dirHijack, "blank"));
const hijackRoutes = [];
registerCardArtRoutes({ effect: (fn) => { fn(); } }, { register: (r) => { hijackRoutes.push(r); } }, { cardsDir: dirHijack });
const hijacked = await callRoute("GET", `${ROUTE_BASE}/card-art?family=blank`, hijackRoutes[0].handler);
eq(hijacked.status, 404, "cards/blank 是目录时也必须 404(isFile 分支,不是 200 空响应)");
ok((hijacked.json?.error ?? "").startsWith(MISSING_HEAD), "目录顶名走的是同一条缺文件文案");

/* ---------- 6. 打包契约:package.json files 必须含 "cards" ---------- */
const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"));
ok(Array.isArray(pkg.files) && pkg.files.includes("cards"), 'package.json 的 files 数组含 "cards"(否则重装 bundle 后这条路由对九个 key 全 404)');

/* ---------- 7. t10 F-10：家族规则两份手抄逐项相等，且判出的家族一致 ----------------
 * lib/families.js 的 NAME_RULES 没导出，client/index.js 的 FAMILY_RULES 是浏览器侧影子表
 * （面板要在服务端回话之前就把卡面图挑出来）。两边各自演化一次，卡面就会跟服务端选的模型
 * 分家，而这条 drift 当时没有任何测试会红。表的条目顺序也是契约（flux-krea-distill 归 krea2
 * 靠的就是 krea2 排在 flux 之前），所以整表按序比。服务端每条先测 tokens 再测 joinedPrefixes，
 * 客户端顺序相反——两个谓词命中同一条 rule 时返回的都是 rule.family，先后不影响结论，
 * 故下面用语料跑行为对齐来兜住这类差异，只有真的改表才会红。 */
const CLIENT_SRC = readFileSync(join(import.meta.dirname, "..", "client", "index.js"), "utf8");
const FAM_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "families.js"), "utf8");

/** 从「const X = [」这类锚点起做括号配对，切出完整的数组/函数字面量。 */
const sliceBalanced = (src, anchor, what) => {
	const at = src.indexOf(anchor);
	if (at === -1) throw new Error(`切片失败:${what} 找不到锚 ${JSON.stringify(anchor)}`);
	const open = src.indexOf("[", at);
	if (open === -1) throw new Error(`切片失败:${what} 锚点后没有 [`);
	let depth = 0;
	for (let i = open; i < src.length; i += 1) {
		if (src[i] === "[") depth += 1;
		else if (src[i] === "]") {
			depth -= 1;
			if (depth === 0) return src.slice(open, i + 1);
		}
	}
	throw new Error(`切片失败:${what} 括号没闭合`);
};
const serverRules = new Function(`return ${sliceBalanced(FAM_SRC, "const NAME_RULES = ", "lib/families.js NAME_RULES")};`)();
const clientRules = new Function(`return ${sliceBalanced(CLIENT_SRC, "const FAMILY_RULES = ", "client/index.js FAMILY_RULES")};`)();
ok(Array.isArray(serverRules) && serverRules.length >= 8, `lib/families.js 的 NAME_RULES 切出来是 ${serverRules?.length} 条规则`);
eq(clientRules.length, serverRules.length, "F-10：客户端 FAMILY_RULES 跟服务端 NAME_RULES 条数一致");
eq(JSON.stringify(clientRules.map((rule) => rule.family)), JSON.stringify(serverRules.map((rule) => rule.family)), "F-10：family 顺序逐条一致（先 index-tts…最后 seedvr；顺序变了 flux-krea-distill 这类名字就会换个家族）");
eq(JSON.stringify(clientRules.map((rule) => rule.tokens)), JSON.stringify(serverRules.map((rule) => rule.tokens)), "F-10：tokens 逐条一致");
eq(JSON.stringify(clientRules.map((rule) => rule.joinedPrefixes ?? null)), JSON.stringify(serverRules.map((rule) => rule.joinedPrefixes ?? null)), "F-10：joinedPrefixes 逐条一致");
for (const rule of serverRules) ok(FAMILIES.includes(rule.family), `规则里的家族 ${rule.family} 在 FAMILIES 白名单里（否则卡面路由会 404）`);

/* 客户端那条 familyOfName 也是切真源码求值，不抄第二份实现。 */
const clientFnAnchor = "const familyOfName = (text) => {";
const clientFnAt = CLIENT_SRC.indexOf(clientFnAnchor);
if (clientFnAt === -1) throw new Error("切片失败:找不到 client 的 familyOfName");
let fnDepth = 0;
let fnEnd = -1;
for (let i = CLIENT_SRC.indexOf("{", clientFnAt); i < CLIENT_SRC.length; i += 1) {
	if (CLIENT_SRC[i] === "{") fnDepth += 1;
	else if (CLIENT_SRC[i] === "}") {
		fnDepth -= 1;
		if (fnDepth === 0) {
			fnEnd = i + 1;
			break;
		}
	}
}
const clientFamilyOfName = new Function("FAMILY_RULES", `${CLIENT_SRC.slice(clientFnAt, fnEnd)};
	return familyOfName;`)(clientRules);
const corpus = [
	"flux-krea-distill", // 两个家族都能命中，靠表顺序归 krea2
	"animation-helper", // joinedPrefix 不误伤英文词：不该判成 anima
	"anima-styles",
	"z-image-turbo",
	"Z Image Turbo",
	"zimagexl",
	"qwen2.1-max",
	"krea2-mix",
	"KREA 2",
	"minimax-h3-video",
	"hailuo-x",
	"ltx2-3-t2v",
	"index-tts-1",
	"indextts-v2",
	"seedvr2-postprocess",
	// 0.9.9：SeedVR 高清放大族的名字形状（随包两份范例名 + 连写名）
	"utility_seedvr2_7b_int8_upscale_image_home",
	"seedvr2_videoupscaler_4k_home",
	"seedvr2video",
	"moss-image-qwen", // 0.6.2 M1：复合名里 moss 排在 qwen 之前，两边都该判 moss
	"MOSS 图像编辑", // 中文名段落切出 moss 段，两边同源
	"",
];
for (const name of corpus) {
	const serverFamily = detectFamily({ name, kind: "image", graph: null });
	const clientFamily = clientFamilyOfName(name) || "blank";
	eq(clientFamily, serverFamily, `F-10：名字 ${JSON.stringify(name)} 两边判到同一个家族（面板的卡面图跟服务端选的模型同源）`);
}

/* ---------- 8. t10 F-11：卡图 URL 带素材版本，换图不会被 24h 缓存黏住 --------------
 * 那边 Cache-Control: public, max-age=86400 是 t1 钉住的契约（上面 :115 一条照旧），
 * 所以不能靠改缓存头解决；改成 URL 上带版本号，且版本号必须等于插件版本，免得「发版忘了 bump」。 */
const lineWith = (needle) => {
	const line = CLIENT_SRC.split("\n").find((row) => row.trim().startsWith(needle));
	if (!line) throw new Error(`切片失败:client 里找不到 ${JSON.stringify(needle)}`);
	return line.trim();
};
const clientRev = lineWith("const CARD_ART_ASSET_REV =");
eq(clientRev, `const CARD_ART_ASSET_REV = "${pkg.version}";`, `F-11：客户端的卡图版本号就是 package.json 的 version(${pkg.version})——发版即换 URL，不靠人记着 bump`);
const cardArtSrcBuild = new Function(`${lineWith("const CARD_ART_ROUTE =")}
${clientRev}
${lineWith("const cardArtSrc =")}
	return cardArtSrc;`)();
eq(cardArtSrcBuild("krea2"), `/comfyui/card-art?family=krea2&v=${pkg.version}`, "F-11：面板拼出的卡图 URL 带 family 与 v 两个参数");
eq(cardArtSrcBuild("blank"), `/comfyui/card-art?family=blank&v=${pkg.version}`, "F-11：blank 也带版本参数（每张卡都换，不只某一家）");
ok(CARD_ART_CACHE_CONTROL === "public, max-age=86400", "F-11：改的是 URL 版本，没去动 t1 钉住的长缓存头");
const revQuery = await callRoute("GET", `${ROUTE_BASE}/card-art?family=qwen&v=9999.0.0`);
eq(revQuery.status, 200, "F-11：路由对多出来的 v 参数透明（那边一字没改，也不会因新版本号 404）");
eq(revQuery.headers["cache-control"], CARD_ART_CACHE_CONTROL, "F-11：带版本参数的响应仍是那条缓存头");

/* ---------- 8b. t33 L1：真机诊断入口的版本也是同一个版本 --------------------------
 * 发版要 bump 三处版本：package.json 的 version、客户端 CARD_ART_ASSET_REV（上面 F-11 钉着）、
 * 还有 DevTools 里 __dshComfyDiag() 报的 version——0.6.1 发版时只有这第三处没套件钉，
 * 只能靠人记得同改。补上它：从源码切片读那一行，三处版本同源，少改一处直接红。 */
const clientLines = CLIENT_SRC.split("\n");
const diagAt = clientLines.findIndex((row) => row.includes("window.__dshComfyDiag = () => ({"));
if (diagAt < 0) throw new Error("切片失败:client/index.js 里找不到 window.__dshComfyDiag = () => ({");
const diagVersionLine = clientLines.slice(diagAt + 1, diagAt + 12).find((row) => row.trim().startsWith("version:"));
if (!diagVersionLine) throw new Error("切片失败:__dshComfyDiag 的返回对象里没找到 version: 那一行");
/* 0.7.7：版本号收进一个常量（CLIENT_DIAG_VERSION），诊断入口与「客户端自报」共用它，
   免得改三处。这一处钉「诊断入口引用的就是这个常量」，而常量与 package.json 同源由
   tests/verify-client-report.mjs 钉。 */
eq(
	diagVersionLine.trim(),
	"version: CLIENT_DIAG_VERSION,",
	`L1：__dshComfyDiag() 报的 version 走 CLIENT_DIAG_VERSION 常量（与 package.json ${pkg.version} 同源，见 verify-client-report）`,
);
eq(
	(clientLines.find((row) => row.includes("const CLIENT_DIAG_VERSION =")) ?? "").trim(),
	`const CLIENT_DIAG_VERSION = "${pkg.version}";`,
	`L1：CLIENT_DIAG_VERSION 就是 package.json 的 version(${pkg.version})——发版仍只有两处字面量要同改`,
);
const diagBlock = clientLines.slice(diagAt + 1, diagAt + 12).join("\n");
eq((diagBlock.match(/^\s*version:/gm) || []).length, 1, "L1：诊断返回对象里只有一处 version，钉的就是它本身");

for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
console.log(`${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
console.log("ALL PASS");
