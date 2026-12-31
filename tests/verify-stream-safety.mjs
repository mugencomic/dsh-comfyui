/* 0.7.0 t2 — 流安全 / 崩溃边界 (verify-stream-safety.mjs)
 *
 * 真机崩溃 (crash-2026-11-25T08-06-09-261Z-host.log)：
 *   dsh: fatal uncaught exception: [Error: EPERM: operation not permitted,
 *   open '…\tmp\session-82095c4e-…\video\minimax-h3-video_00001-audio.mp4']
 *   → 宿主 exit 1。
 * 链路是 GET /comfyui/assets/raw 把一部被 Windows 占住的影片 `createReadStream(abs).pipe(res)`：
 * pipe() 只转发背压，从不处理来源的 error 事件；来源没有 'error' 监听时那个 EPERM 就是进程的
 * 未捕获异常。本套件两面夹住它：
 *   §1-§5 静态遍历 lib 下每个 .js —— 裸的 createReadStream / .pipe( 只能存在于 lib/http.js 里
 *        唯一那两个 helper 内；每个危险同步 fs 调用必须在 try 里；每条路由 handler 必须被
 *        guardRoute 或 guardedRegister 包住；全插件不得有进程级错误兜底；SSE 的 res.write 必须自己吞。
 *   §6-§8 桩件行为 —— 「文件打不开 / 流中途 error / 客户端断开」只会产生一个 503 JSON 或一次
 *        res.destroy()，绝不把异常抛回调用栈（抛回来这个 try/catch 就会抓到并判失败）。
 * 离线：零网络；落盘只在插件自己的 tmp/ 里造一个 12 字节的假 mp4，结束时删掉。
 */
import { readdirSync, readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, extname } from "node:path";
import { tmpdir } from "node:os";
import {
	guardRoute,
	guardedRegister,
	pipeToResponse,
	sendStreamFailure,
	streamFileResponse,
} from "../lib/http.js";
import { TMP_ROOT, ASSET_MIME_BY_EXT, isManaged } from "../lib/assets.js";
import { registerAssetRoutes } from "../lib/routes/assets.js";
// 0.9.2 T2（backlog 0.9.2 待办⑪）：§9 直接调 trackPrompt 的窄路径，验证 signal 缺省不再炸。
// lib/runtime.js 是纯模块（26 个套件已经这样 import 它），离线、无副作用。
import { trackPrompt, DEFAULT_PROMPT_TIMEOUT_MS, trackPromptTimeoutMs } from "../lib/runtime.js";

/* ---------- 0. 断言台 ---------- */
let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (cond) return;
	failed += 1;
	console.error(`FAIL: ${what}`);
};
const eq = (actual, expected, what) => ok(actual === expected, `${what} (期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)})`);

const ROOT = resolve(import.meta.dirname, "..");
const scratchDirs = [];
const freshDir = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
};

/* ---------- 1. 切片自证 ---------- */
const libFiles = [];
const walkLib = (dir) => {
	for (const ent of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, ent.name);
		if (ent.isDirectory()) walkLib(full);
		else if (ent.name.endsWith(".js")) libFiles.push(full);
	}
};
walkLib(join(ROOT, "lib"));
const rel = (file) => file.slice(ROOT.length + 1).replace(/\\/g, "/");
const SOURCES = new Map(libFiles.map((f) => [rel(f), readFileSync(f, "utf8")]));
SOURCES.set("index.js", readFileSync(join(ROOT, "index.js"), "utf8"));
const HTTP_SRC = SOURCES.get("lib/http.js");
ok(SOURCES.size >= 15, `静态遍历真的读到了 lib 下的模块（${SOURCES.size} 个文件）`);
ok(HTTP_SRC.includes("EPERM") && HTTP_SRC.includes("uncaught exception"), "切片自证:lib/http.js 里写着 11-25 那条 EPERM 崩溃与其定性");
ok(HTTP_SRC.includes("pipe()") && HTTP_SRC.includes("NEVER"), "切片自证:注释点明 pipe() 不处理来源 error（这就是根因）");

/* 抹平器：把注释换成等长空格（长度不变 → 行号与切片索引仍然对得上）。
   静态规则只针对真代码：注释里写着「当年这里 createReadStream(...).pipe(res)」，扫描器如果连
   注释一起读，就会把它当成一条真调用（这台分析机第一版就是这么误报的）。
   字符串保留原样：结构断言要按原文钉文案，而 `no such file: ${abs}` 这种插值里的东西本来就是代码。
   代价是字符串里若真写了 statSync( 会被误报一条 —— 违例清单会点名到行，看见就知道怎么改。 */
const uncommented = (src) => {
	const out = src.split("");
	let i = 0;
	const n = src.length;
	while (i < n) {
		if (src[i] === "/" && src[i + 1] === "/") {
			while (i < n && src[i] !== "\n") { out[i] = " "; i += 1; }
			continue;
		}
		if (src[i] === "/" && src[i + 1] === "*") {
			while (i < n && !(src[i] === "*" && src[i + 1] === "/")) { if (src[i] !== "\n") out[i] = " "; i += 1; }
			out[i] = " ";
			out[i + 1] = " ";
			i += 2;
			continue;
		}
		i += 1;
	}
	return out.join("");
};
const SCAN = new Map([...SOURCES].map(([name, src]) => [name, uncommented(src)]));
const countOf = (code, needle) => code.split(needle).length - 1;

/* 分析机自证：植一段违例，它必须抓出来（抓不出来下面的「0 违例」就是装饰）。 */
{
	const planted = uncommented('function a(p) {\n\tconst bad = statSync(p);\n\ttry {\n\t\tconst fine = statSync(p);\n	} catch { /* nope */ }\n}\n');
	const hits = [];
	for (const m of planted.matchAll(/\bstatSync\s*\(/g)) {
		const stack = [];
		for (let k = 0; k < m.index; k += 1) {
			if (planted[k] === "{") stack.push(k);
			else if (planted[k] === "}") stack.pop();
		}
		hits.push(stack.some((open) => /try\s*$/.test(planted.slice(Math.max(0, open - 12), open))));
	}
	eq(hits.length, 2, "自证:桩片段里两处 statSync 都被找到");
	eq(hits[0], false, "自证:try 外的调用判为违例");
	eq(hits[1], true, "自证:try 内的调用判为安全");
	const commentTrap = uncommented('/* 当年： createReadStream(p).pipe(res) */\nconst q = statSync(p);');
	eq(countOf(commentTrap, "createReadStream"), 0, "自证:注释里的旧写法不会被当成真调用（第一版就是在这儿误报的）");
	ok(countOf(commentTrap, "statSync") === 1, "自证:注释抹掉之后真调用仍然看得见");
}

/* ---------- 2. 裸 createReadStream 只能有一个落点 ---------- */
for (const [name, code] of SCAN) {
	if (name === "lib/http.js") continue;
	eq(countOf(code, "createReadStream"), 0, `${name} 里不得自己开文件流（只能走 streamFileResponse / pipeToResponse）`);
}
eq(countOf(SCAN.get("lib/http.js"), "createReadStream"), 2, "整个 lib 只剩两处 createReadStream：lib/http.js 的 import 与它的默认开流");
ok(SCAN.get("lib/http.js").includes("openStream = createReadStream"), "其中一处是 streamFileResponse 的 openStream 默认值（可注入的桩位）");
/* 每个路由模块都得从 http.js 取那个 helper，而不是自己想办法。 */
for (const routeFile of ["lib/routes/assets.js", "lib/routes/card-art.js", "lib/routes/tts.js"]) {
	ok(SCAN.get(routeFile).includes("streamFileResponse"), `${routeFile} 走的是 streamFileResponse`);
}
for (const routeFile of ["lib/routes/assets.js", "lib/routes/card-art.js", "lib/routes/tts.js", "lib/routes/status.js"]) {
	ok(SCAN.get(routeFile).includes("guardRoute"), `${routeFile} 用 guardRoute 包住 handler`);
}

/* ---------- 3. .pipe( 也只能有一个落点：pipeToResponse 内部 ---------- */
const HTTP_SCAN = SCAN.get("lib/http.js");
let pipeTotal = 0;
for (const [name, code] of SCAN) {
	const n = countOf(code, ".pipe(");
	pipeTotal += n;
	if (name !== "lib/http.js") eq(n, 0, `${name} 里不得有 .pipe(`);
}
eq(pipeTotal, 1, "整个 lib 只有一处 .pipe( —— 就是 pipeToResponse 里那一行");
ok(/source\.pipe\(res\)/.test(HTTP_SCAN), "那一处是 source.pipe(res)，且被 try 包住");
ok(/source\.on\("error", fail\)/.test(HTTP_SCAN), "pipeToResponse 在 pipe 之前给来源挂上 'error' 监听（pipe 不会替来源挂）");
ok(/res\.on\("close", \(\) => safeDestroy\(source\)\)/.test(HTTP_SCAN), "客户端断开（res close）时销毁来源，释放文件句柄");
ok(/res\.on\("error", \(\) => safeDestroy\(res\)\)/.test(HTTP_SCAN), "res 自己也必须有 'error' 监听（客户端 ECONNRESET/EPIPE 的另一半）");
/* 头未发 → 503 JSON；头已发 → destroy。两条分支都在，缺一条就等于把崩溃换了个位置。 */
ok(/sendJson\(res, 503, \{ ok: false, error: `cannot read \$\{label \|\| "file"\}: \$\{reason\}`, reason, code \}\)/.test(HTTP_SCAN), "sendStreamFailure 头未发时回 503 JSON（含 reason/code，客户端可提示重试）");
ok(/if \(res\?\.headersSent === true \|\| res\?\.writableEnded === true \|\| res\?\.destroyed === true\) \{\s*safeDestroy\(res\);/.test(HTTP_SCAN), "sendStreamFailure 头已发时不再写状态行，直接 destroy 响应");
{
	const start = HTTP_SCAN.indexOf("export function streamFileResponse(");
	const body = HTTP_SCAN.slice(start, HTTP_SCAN.indexOf("export function sendRouteFailure("));
	ok(body.indexOf("openStream(") < body.indexOf("res.writeHead("), "streamFileResponse 先开流再写状态行（否则 503 JSON 永远发不出去）");
	ok(/catch \(error\) \{\s*sendStreamFailure\(res, abs, error\);\s*return null;/.test(body), "开流失败走 503 JSON（EPERM 打不开文件时不再抛）");
	ok(/error\?\.code === "ENOENT"\) sendError\(res, 404, `no such file: \$\{abs\}`\)/.test(body), "stat 的 ENOENT 才是 404（被占用的文件不能说成不存在）");
	ok(body.includes("pipeToResponse(res, source, { label: abs })"), "文件字节最终交给 pipeToResponse（受保护的那一处 pipe）");
}

/* ---------- 4. 每个危险同步 fs 调用必须在 try 块里 ---------- */
const DANGEROUS = /\b(statSync|readFileSync|writeFileSync|readdirSync|rmSync|renameSync|mkdirSync|openSync|readSync|appendFileSync|unlinkSync|createReadStream)\s*\(/g;
const violations = [];
for (const [name, code] of SCAN) {
	for (const m of code.matchAll(DANGEROUS)) {
		const stack = [];
		for (let i = 0; i < m.index; i += 1) {
			if (code[i] === "{") stack.push(i);
			else if (code[i] === "}") stack.pop();
		}
		let inTry = false;
		for (const open of stack) {
			if (/try\s*$/.test(code.slice(Math.max(0, open - 12), open))) { inTry = true; break; }
		}
		if (!inTry) violations.push(`${name}:${code.slice(0, m.index).split("\n").length} ${m[1]}`);
	}
}
ok(violations.length === 0, `lib 里没有把 EPERM/ENOENT 抛成未捕获的裸同步 fs 调用${violations.length ? `（违例：${violations.join(" | ")}）` : ""}`);
/* retry-store 的 mkdir 曾经在调用方外面：那是一条「调用方忘 try 就崩」的暗坑，现在自己吞。 */
ok(/function ensureDir\(\) \{\s*try \{/.test(SCAN.get("lib/retry-store.js")), "retry-store 的 ensureDir 自己包 try（记账目录不可用不得冒到调用方）");

/* ---------- 5. 每条 handler 都被兜住；不得有进程级错误兜底 ---------- */
const ROUTE_COUNTS = {
	/* 1.0.0 长期目标 M3/M4：assets 族 7 → 10，多出的是三条【各自独立 path】的新注册
	   （POST /comfyui/assets/ingest 收下输入原图、GET /comfyui/assets/resolve 只读存在性、
	   GET /comfyui/assets/strays 只读列「根内非本插件文件」，docs/1.0.0-longterm-design.md §3.5）。
	   这条钉子拦的是【顺手增删】，不是新增能力：加了路由就在这里点名，
	   0.8.0（thumb-src/thumb-build）、0.9.10 R4（inpaint/refine）走的也是同一条路。 */
	"lib/routes/assets.js": 10, // GET 列表 / save / delete / raw / reveal + 0.8.0 thumb-src(prefix) / thumb-build + 1.0.0 ingest / resolve / strays
	// 0.9.6 需求①：POST /comfyui/workflows/outpaint-chain（普通编辑工作流「增链为扩图」的增/撤）= 第 13 条
	// 1.0.2 R1/R2：POST /comfyui/workflows/inpaint-chain（局部重绘两套 Qwen 蒙版处理链互换）= 第 14 条
	// 1.0.3 需求③（t2）：POST /comfyui/workflows/node-check（工作流缺节点包体检，lib/routes/workflows.js:1539-1541）= 第 15 条
	"lib/routes/workflows.js": 15,
	"lib/routes/tts.js": 3,
	"lib/routes/status.js": 4, // jobs / progress(SSE) / client-config / client-report(0.7.7 诊断)
	"lib/routes/retry.js": 2,
	"lib/routes/settings.js": 3,
	"lib/routes/card-art.js": 1,
	// 0.9.6 需求②：局部重绘路由族 —— /comfyui/inpaint/board（GET）、/comfyui/inpaint/mask（【一条】注册里按
	// method 分派：GET/HEAD 读持久化蒙版、POST 落盘）、/comfyui/inpaint/run（POST）。蒙版的字节只在 mask 那条
	// 注册的 POST 分支进盘，蒙版图片的回读一律走 GET /comfyui/outpaint/source 的能力票，绝不在这族路由里把
	// 盘上的字节写成响应体。条数是 3 不是 4：0.9.6 终验（docs/0.9.6-verification.md §4.2 的 B1）查明宿主的
	// WebServer.register 按 (kind,path) 查重、重复即 throw，当年把 mask 的 GET 与 POST 各注册一次会在插件启动
	// 时抛错并连累后面的路由 —— 同一 path 只许注册一次，动词在 handler 里分派（口径同 lib/routes/settings.js 的 /settings）。
	// 0.9.10 需求③④（R4）把这条变成 4：多出来的是一条【独立 path】 /comfyui/inpaint/refine（卡片上那枚「精确描述」：
	// 只把蒙版那一小块裁给这次会话的模型换一句提示词，不提交、不跑图），【不是】把 mask 的 GET/POST 拆成两条注册 —
	// B1 那把「同一 path 只注册一次」的尺子量的是 mask，它照旧只有一条注册，族里新增的第四条走的是自己的 path。
	"lib/routes/inpaint.js": 4,
};
const SITE = /(?:webServer\.register|guardedRegister)\(\s*(?:webServer,\s*)?\{/g;
let sites = 0;
let boundarySites = 0;
let directSites = 0;
const unguarded = [];
for (const name of Object.keys(ROUTE_COUNTS)) {
	const code = SCAN.get(name);
	ok(code !== undefined, `切片自证:读到 ${name}`);
	const found = [...code.matchAll(SITE)];
	eq(found.length, ROUTE_COUNTS[name], `${name} 的注册条数没变（钉住条数：加固不许顺手增删路由）`);
	for (const m of found) {
		sites += 1;
		const boundary = m[0].startsWith("guardedRegister");
		if (boundary) boundarySites += 1;
		else directSites += 1;
		const window = code.slice(m.index, m.index + 900);
		if (!boundary && !/handler:\s*guardRoute\(/.test(window)) unguarded.push(`${name}:${code.slice(0, m.index).split("\n").length}`);
	}
}
eq(sites, 42, "全插件路由注册总数（assets 10（含 0.8.0 的 thumb-src/thumb-build、1.0.0 的 ingest/resolve/strays）+ workflows 15（含 0.9.6 的 outpaint-chain、1.0.2 的 inpaint-chain、1.0.3 需求③ 的 node-check）+ tts 3 + status 4 + retry 2 + settings 3 + card-art 1 + inpaint 4（0.9.6 需求②：mask 的一条注册服务 GET/HEAD 与 POST 两个动词；0.9.10 R4 再加一条独立 path 的 refine））");
	eq(unguarded.length, 0, `每条注册的 handler 都在兜底之内（直写 guardRoute 或 guardedRegister 代包）${unguarded.length ? `：未兜 ${unguarded.join(" | ")}` : ""}`);
/* 需求⑥「崩溃不再复发」的验收面：0.6.x 里有 13 条 handler 完全裸着（workflows 10 + settings 1 +
   retry 2）—— 它们的同步抛错与 async rejection 一路冒到宿主进程。如今走 guardedRegister 的是 20 条
   （workflows 15 + settings 3 + retry 2；0.8.6 多出 workflows 的 preset 两条与 settings 的导出/导入两条，
    0.9.6 多出 workflows 的 POST /comfyui/workflows/outpaint-chain 一条，1.0.2 多出 POST /comfyui/workflows/inpaint-chain
    一条，1.0.3 需求③ 多出 POST /comfyui/workflows/node-check 一条），由注册边界代包；另外 22 条
    （assets 7（含 0.8.0 的 thumb-src/thumb-build）+ card-art 1 + tts 3 + status 4 + inpaint 3（0.9.6 需求②））
     在 handler 位直写 guardRoute，因为它们还要接 streamFileResponse 的桩位；两条路合计 42 条注册（0.9.10 R4 的
     inpaint/refine 走的是直写 guardRoute 那一侧；1.0.0 长期目标 M3/M4 在 assets 族再加三条（ingest/resolve/strays），
     同样直写 guardRoute，于是那一侧是 22 条）。两条路都必须存在，条数必须钉死。 */
 eq(boundarySites, 20, "曾经裸着的 handler 改走 guardedRegister，由注册边界代包（workflows 15（含 0.9.6 的 outpaint-chain、1.0.2 的 inpaint-chain、1.0.3 需求③ 的 node-check）+ settings 3 + retry 2 = 20）");
 	eq(directSites, 22, "另外 22 条在 handler 位直写 guardRoute（assets 10（含 0.8.0 的 thumb-src/thumb-build、1.0.0 的 ingest/resolve/strays）+ card-art 1 + tts 3 + status 4 + inpaint 4（0.9.6 需求② + 0.9.10 R4 的 refine））");
	for (const name of ["lib/routes/settings.js", "lib/routes/workflows.js", "lib/routes/retry.js"]) {
	ok(countOf(SCAN.get(name), "webServer.register(") === 0 && countOf(SCAN.get(name), "guardedRegister(webServer, {") > 0, `${name} 不再直连 webServer.register（改走 guardedRegister，handler 由边界代包）`);
}
for (const name of ["lib/routes/assets.js", "lib/routes/card-art.js", "lib/routes/tts.js", "lib/routes/status.js", "lib/routes/inpaint.js"]) {
	eq(countOf(SCAN.get(name), "webServer.register("), ROUTE_COUNTS[name], `${name} 仍自己 register（handler 直写 guardRoute）`);
}
/* 0.9.6 B1（0.9.6 终验 docs/0.9.6-verification.md §4.2）：宿主的 WebServer.register 按 (kind,path) 查重，
   `if (table.has(route.path)) throw new Error(\`webserver: duplicate ${route.kind} route "${route.path}"\`)`。
   上面那条条数钉只保证「注册次数没变」，不保证「没有两条注册落在同一条 path 上」—— B1 恰恰是后者：
   局部重绘的 /comfyui/inpaint/mask 被 GET、POST 各注册一次，总数仍是当年钉的 4，条数钉对此完全无感。
   这里补的就是这一格：同一个路由文件里，一条 path（字面量或全大写常量）只许出现一次；
   多动词靠 handler 内按 method 分派（口径同 lib/routes/settings.js 的 /settings）。
   行为面（同一条注册上 GET 与 POST 真的都服务得到、其余动词 405）钉在 tests/verify-0.9.6-inpaint-server.mjs
   与 tests/verify-0.9.6-inpaint-upload.mjs —— 那两套的假 webServer 已换成与宿主同语义的 (kind,path) 查重，
   重复注册直接 throw（修复前必红）。桩若只是 push，这类 bug 在测试面永远不会红（V3）。 */
const ROUTE_PATH_EXPR = /path:\s*("(?:\/[^"]|\\u)[^"]*"|[A-Z][A-Z0-9_]*ROUTE_PATH)/g;
const dupPathReports = (code) => {
	const seen = new Map();
	for (const m of code.matchAll(ROUTE_PATH_EXPR)) seen.set(m[1], (seen.get(m[1]) ?? 0) + 1);
	return [...seen].filter(([, times]) => times > 1).map(([pathExpr, times]) => `${pathExpr} 注册 ${times} 次`);
};
{
	const dupPaths = [];
	for (const name of Object.keys(ROUTE_COUNTS)) {
		for (const report of dupPathReports(SCAN.get(name))) dupPaths.push(`${name}: ${report}`);
	}
	eq(dupPaths.length, 0, `没有任何路由文件把同一条 path 注册两次（宿主会直接 throw；违例：${dupPaths.join(" | ") || "无"}）`);
	/* 自证这枚扫描不是空转 —— V3 的教训对刚加的钉本身同样成立：正则认不出 path 时，上面那条 eq 永远是绿的。
	   ① 现势 inpaint 文件里三条 path 常量必须都被认出来；② 修复前那种「同一 path 注册两次」的源码必须报违例。 */
	eq([...SCAN.get("lib/routes/inpaint.js").matchAll(ROUTE_PATH_EXPR)].map((m) => m[1]).join("|"), "INPAINT_BOARD_ROUTE_PATH|INPAINT_MASK_ROUTE_PATH|INPAINT_REFINE_ROUTE_PATH|INPAINT_RUN_ROUTE_PATH", "扫描确实认得 inpaint 的四条 path（否则上面那条 eq 就是空转）");
	eq(dupPathReports('register({ kind: "exact", path: INPAINT_MASK_ROUTE_PATH }); register({ kind: "exact", path: INPAINT_MASK_ROUTE_PATH });').join("|"), "INPAINT_MASK_ROUTE_PATH 注册 2 次", "负控：B1 那种「同一 path 两条注册」一定会被这枚扫描点名（修复前的源码在这里必红）");
}
let globalHandlers = 0;
for (const [name, src] of SOURCES) {
	for (const kind of ["uncaughtException", "unhandledRejection", "beforeExit"]) {
		if (src.includes(`process.on("${kind}"`) || src.includes(`process.on('${kind}'`)) {
			globalHandlers += 1;
			console.error(`  全局兜底出现在 ${name}: process.on("${kind}")`);
		}
	}
}
eq(globalHandlers, 0, "全插件没有任何进程级错误兜底（修在每个能失败的边界，不用全局兜底掩盖真 bug）");
/* SSE 的 res.write 是 bus 回调里跑的，落在 handler 的 try 之外：那是第二个真崩溃点。 */
{
	const statusText = SCAN.get("lib/routes/status.js");
	ok(statusText.includes("guardResponse(res)"), "status.js 的 SSE 先给 res 挂 'error' 监听（面板断开后总线的下一次事件不会把宿主打死）");
	ok(/const writeLine = \(payload\) => \{\s*try \{\s*res\.write\(/.test(statusText), "SSE 的每次 res.write 都在自己的 try 里（写不动就停订，不抛）");
	ok(/unsubscribe = bus\.subscribe\(send\)/.test(statusText) && /const stop = \(\) =>/.test(statusText), "SSE 的退订收在 stop() 一处（写失败 / close 都走它）");
	ok(SCAN.get("lib/routes/status.js").includes("req.on(\"close\", stop)"), "客户端断开只走 stop()：心跳与订阅一起收掉");
	const retryText = SCAN.get("lib/routes/retry.js");
	ok(retryText.includes("void settled.then((receipt) => {") && retryText.includes(".catch((error) => {"), "重抽结算链的尾巴自带 catch（fire-and-forget 链尾抛错就是 unhandled rejection）");
}

/* ---------- 6. 桩件：文件流 error 只产生 503 / destroy，绝不抛回调用栈 ---------- */
const eperm = () => Object.assign(new Error("EPERM: operation not permitted, open 'minimax-h3-video_00001-audio.mp4'"), { code: "EPERM" });
const fakeRes = () => {
	const listeners = new Map();
	return {
		statusCode: null,
		headers: null,
		body: null,
		headersSent: false,
		writableEnded: false,
		destroyed: false,
		writeHead(status, headers) { this.statusCode = status; this.headers = headers ?? {}; this.headersSent = true; },
		end(chunk) { this.body = chunk ?? ""; this.writableEnded = true; },
		write(chunk) { this.body = `${this.body ?? ""}${chunk}`; return true; },
		destroy() { this.destroyed = true; },
		on(event, fn) { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(fn); return this; },
		emit(event, arg) { for (const fn of listeners.get(event) ?? []) fn(arg); return true; },
		listenerCount(event) { return (listeners.get(event) ?? []).length; },
		json() { return this.body === null ? null : JSON.parse(this.body); },
	};
};
const stubStream = () => {
	const listeners = new Map();
	return {
		destroyed: false,
		pipedTo: null,
		on(event, fn) { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(fn); return this; },
		pipe(dest) { this.pipedTo = dest; return dest; },
		destroy() { this.destroyed = true; },
		emit(event, arg) { for (const fn of listeners.get(event) ?? []) fn(arg); return true; },
		listenerCount(event) { return (listeners.get(event) ?? []).length; },
	};
};
const fileStat = (size) => ({ isFile: () => true, isDirectory: () => false, size });

/* 6a. 头已发之后流才 error（11-25 的真形状）：只 destroy，不抛、不再写状态行。 */
{
	const res = fakeRes();
	const stream = stubStream();
	const got = streamFileResponse(res, "/tmp/whatever/minimax-h3-video_00001-audio.mp4", {
		status: 200,
		headers: { "content-type": "video/mp4" },
		stat: fileStat(9),
		openStream: () => stream,
	});
	eq(got, stream, "streamFileResponse 把来源交回（route 不做别的）");
	eq(res.statusCode, 200, "开流成功 → 状态行 200");
	eq(stream.pipedTo, res, "来源确实被 pipe 到 res");
	eq(stream.listenerCount("error"), 1, "pipe 之后来源有且只有一个 'error' 监听（崩溃的那一格补上了）");
	eq(res.listenerCount("error"), 1, "res 也有 'error' 监听");
	let threw = null;
	try {
		stream.emit("error", eperm());
	} catch (error) {
		threw = error;
	}
	ok(threw === null, `文件流 error 没有抛回调用栈${threw ? `（抛回来了：${threw.message}）` : ""}`);
	eq(stream.destroyed, true, "来源被销毁（句柄释放）");
	eq(res.destroyed, true, "头已发 → 半截响应直接 destroy，不装作还能回 JSON");
	eq(res.statusCode, 200, "状态行没有被改成 503（头已经发出去了）");
	eq(res.body, null, "没有再往半截 body 里塞 JSON");
}
/* 6b. 文件打不开（头未发）：503 JSON + reason + code。 */
{
	const res = fakeRes();
	let threw = null;
	try {
		const got = streamFileResponse(res, "/tmp/whatever/locked.mp4", { status: 200, stat: fileStat(9), openStream: () => { throw eperm(); } });
		eq(got, null, "开流失败时返回 null（路由不必再动 res）");
	} catch (error) {
		threw = error;
	}
	ok(threw === null, `开流失败不抛${threw ? `（抛回来了：${threw.message}）` : ""}`);
	eq(res.statusCode, 503, "文件被占用 → 503（临时状态，客户端可以重试/提示）");
	const payload = res.json();
	eq(payload?.ok, false, "503 body 带 ok:false");
	ok(String(payload?.error).includes("cannot read"), "503 error 是可读文案");
	ok(String(payload?.reason).includes("EPERM"), "503 里带 reason（原话）");
	eq(payload?.code, "EPERM", "503 里带 fs code");
}
/* 6c. 开流回来的不是流（哪天 helper 被改坏了）：也是 503，不是 TypeError。 */
{
	const res = fakeRes();
	let threw = null;
	try {
		streamFileResponse(res, "/tmp/whatever/x.mp4", { status: 200, stat: fileStat(1), openStream: () => ({}) });
	} catch (error) {
		threw = error;
	}
	ok(threw === null, `来源不是流时也不抛（${threw ? threw.message : "无异常"}）`);
	eq(res.statusCode, 503, "来源不是流 → 503 JSON");
	ok(String(res.json()?.reason).includes("could not be opened"), "文案说清是没打开成功");
}
/* 6d. stat 两步：不存在 → 404；是目录 → 400。都不抛。 */
{
	const missing = join(TMP_ROOT, "verify-stream-safety-none", "nope.mp4");
	const res = fakeRes();
	streamFileResponse(res, missing, { status: 200 });
	eq(res.statusCode, 404, "statSync ENOENT → 404（helper 自己包 try）");
	ok(String(res.json()?.error).startsWith("no such file:"), "404 文案是 no such file:");
	const dirRes = fakeRes();
	/* 这个分支要的是「传进来的路径本身不存在」与「是目录」两种情况的分界：TMP_ROOT 在 dev 侧早就
	   被插件跑出来了，但公开镜像（或任何全新克隆）里还没有 tmp/ —— 不先把它建出来，这条会走到
	   上面的 ENOENT→404 分支，只有第二次运行才「恰好」变绿。先建目录，让两种布局下都是确定的 400。 */
	mkdirSync(TMP_ROOT, { recursive: true });
	streamFileResponse(dirRes, TMP_ROOT, { status: 200 });
	eq(dirRes.statusCode, 400, "目录不能当文件回 → 400");
	ok(String(dirRes.json()?.error).includes("must be a file"), "400 文案说 path must be a file");
}
/* 6e. 客户端中途断开：res 'error'/'close' 都被接住。 */
{
	const res = fakeRes();
	const stream = stubStream();
	streamFileResponse(res, "/tmp/whatever/x.mp4", { status: 200, stat: fileStat(4), openStream: () => stream });
	let threw = null;
	try {
		res.emit("error", Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" }));
	} catch (error) {
		threw = error;
	}
	ok(threw === null, `res 'error'（对端断开）没有抛到进程${threw ? `：${threw.message}` : ""}`);
	eq(res.destroyed, true, "断开 → 响应被销毁");
	const res2 = fakeRes();
	const stream2 = stubStream();
	streamFileResponse(res2, "/tmp/whatever/y.mp4", { status: 200, stat: fileStat(4), openStream: () => stream2 });
	res2.emit("close");
	eq(stream2.destroyed, true, "res close → 来源文件句柄被释放（客户端关页不泄漏 fd）");
}
/* 6f. pipeToResponse：pipe() 自己抛（例如对端已 destroyed）→ 503，不抛。 */
{
	const res = fakeRes();
	const source = stubStream();
	source.pipe = () => { throw new Error("write after end"); };
	let threw = null;
	try {
		pipeToResponse(res, source, { label: "ComfyUI /view 样本音频" });
	} catch (error) {
		threw = error;
	}
	ok(threw === null, `pipe() 抛错被吞（${threw ? threw.message : "无异常"}）`);
	eq(res.statusCode, 503, "pipe 抛错 → 503 JSON");
	ok(String(res.json()?.error).includes("ComfyUI"), "label 进了文案（知道是哪一路流）");
}
/* 6g. guardRoute：handler 抛错 / reject → 500 JSON；头已发 → destroy。 */
{
	const boom = Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
	const resA = fakeRes();
	await guardRoute(() => { throw boom; }, "POST /comfyui/assets/save")(
		{ method: "POST", url: "/comfyui/assets/save", headers: {}, [Symbol.asyncIterator]: async function* () {} },
		resA,
	);
	eq(resA.statusCode, 500, "handler 同步抛错 → 500 JSON（不会冒到宿主 dispatch）");
	eq(resA.json()?.code, "EPERM", "500 body 带 code");
	ok(String(resA.json()?.error).includes("POST /comfyui/assets/save"), "500 里带是哪条路由");
	const resB = fakeRes();
	await guardRoute(async () => { await Promise.reject(boom); }, "GET /comfyui/workflows")({ method: "GET", url: "/", headers: {} }, resB);
	eq(resB.statusCode, 500, "handler 的 async rejection 同样只回 JSON（那条 dispatch 在 app.asar 里，没有 catch 可指望）");
	const resC = fakeRes();
	await guardRoute((req, res) => { res.writeHead(200, {}); res.emit("drain", null); throw boom; }, "GET /comfyui/assets/raw")(
		{ method: "GET", url: "/", headers: {} },
		resC,
	);
	eq(resC.statusCode, 200, "已经写出状态行的 handler 抛错时不改状态");
	eq(resC.destroyed, true, "半截响应只 destroy（回不去 JSON 了）");
	const resD = fakeRes();
	const returned = await guardRoute(() => "disposer", "GET /comfyui/jobs")({ method: "GET", url: "/", headers: {} }, resD);
	eq(returned, "disposer", "guardRoute 原样交回 handler 的返回值（宿主若依赖 disposer 不受影响）");
}
/* 6h. guardedRegister：注册边界代包，路由对象形状不变。 */
{
	let registered = null;
	guardedRegister({ register: (r) => { registered = r; } }, {
		kind: "exact",
		path: "/comfyui/workflows",
		handler: async () => { throw new Error("readdir EPERM"); },
	});
	eq(registered?.kind, "exact", "guardedRegister 不改 kind");
	eq(registered?.path, "/comfyui/workflows", "guardedRegister 不改 path");
	ok(typeof registered?.handler === "function", "guardedRegister 交出的仍是 handler");
	let threw = null;
	try {
		await registered.handler({ method: "GET", url: "/", headers: {} }, fakeRes());
	} catch (error) {
		threw = error;
	}
	const res = fakeRes();
	await registered.handler({ method: "GET", url: "/", headers: {} }, res);
	ok(threw === null, `注册边界的代包让 handler 抛错不再外泄（${threw ? threw.message : "无异常"}）`);
	eq(res.statusCode, 500, "代包的 handler 回 500 JSON");
	ok(String(res.json()?.error).includes("/comfyui/workflows"), "代包的 label 取自路由 path（错误能定位）");
}
/* 6i. sendStreamFailure 对裸假 res（没有事件方法）也要能用：现有路由测试里的替身就是这种。 */
{
	const bare = { headersSent: false, writableEnded: false, destroyed: false, code: null, text: null, writeHead(s) { this.code = s; }, end(t) { this.text = t; } };
	let threw = null;
	try {
		sendStreamFailure(bare, "x.mp4", eperm());
	} catch (error) {
		threw = error;
	}
	ok(threw === null, `sendStreamFailure 不要求替身有事件方法（${threw ? threw.message : "无异常"}）`);
	eq(bare.code, 503, "裸替身也收到 503");
}

/* ---------- 7. 真路由 e2e：GET /comfyui/assets/raw 就是 11-25 那条路 ---------- */
{
	const session = "verify-stream-safety";
	const videoDir = join(TMP_ROOT, session, "video");
	mkdirSync(videoDir, { recursive: true });
	const file = join(videoDir, "minimax-h3-video_00001-audio.mp4"); // 崩溃日志里那个名字
	writeFileSync(file, "0123456789ab");
	ok(isManaged(file), "假影片落在插件自己的 store 里（isManaged 认）");

	const routes = new Map();
	registerAssetRoutes({ effect: (fn) => { fn(); } }, { register: (r) => { routes.set(`${r.kind} ${r.path}`, r); } }, { openStream: undefined });
	const raw = routes.get('exact /comfyui/assets/raw');
	ok(raw !== undefined, "assets 注册了 GET /comfyui/assets/raw");
	eq(raw.path, "/comfyui/assets/raw", "raw 路由 path 未变（画廊的 img src 不受影响）");

	const res = fakeRes();
	const got = await raw.handler(
		{ method: "GET", url: `/comfyui/assets/raw?path=${encodeURIComponent(file)}`, headers: {} },
		res,
	);
	eq(got, undefined, "handler 不返回任何东西（guardRoute 的 await 语义不变）");
	eq(res.statusCode, 200, "真文件 → 200");
	eq(res.headers["content-length"], "12", "content-length 是真字节数（字符串）");
	eq(res.headers["content-type"], ASSET_MIME_BY_EXT.get(extname(file).toLowerCase()), "content-type 取自扩展名表");
	eq(res.headers["accept-ranges"], "bytes", "accept-ranges 仍在（进度条 seek 依赖它）");
	eq(res.headers["cache-control"], "no-store", "cache-control 仍是 no-store（tmp 会被洗）");

	const resRange = fakeRes();
	let openedWith = "none";
	const routes2 = new Map();
	registerAssetRoutes({ effect: (fn) => { fn(); } }, { register: (r) => { routes2.set(`${r.kind} ${r.path}`, r); } }, {
		openStream: (abs, opts) => { openedWith = opts ?? "none"; return stubStream(); },
	});
	await routes2.get('exact /comfyui/assets/raw').handler(
		{ method: "GET", url: `/comfyui/assets/raw?path=${encodeURIComponent(file)}`, headers: { range: "bytes=0-4" } },
		resRange,
	);
	eq(resRange.statusCode, 206, "Range 分支 → 206");
	eq(resRange.headers["content-range"], "bytes 0-4/12", "content-range 正确");
	eq(resRange.headers["content-length"], "5", "206 的 content-length 是片段长度");
	eq(JSON.stringify(openedWith), JSON.stringify({ start: 0, end: 4 }), "Range 分支把字节区间交给开流（同一处受保护）");

	const res416 = fakeRes();
	await routes2.get('exact /comfyui/assets/raw').handler(
		{ method: "GET", url: `/comfyui/assets/raw?path=${encodeURIComponent(file)}`, headers: { range: "bytes=99-120" } },
		res416,
	);
	eq(res416.statusCode, 416, "越界 Range → 416（未回归）");

	/* 崩溃复刻：Windows 占用 → 开流 EPERM。以前这行就是 `createReadStream(abs).pipe(res)`，宿主 exit 1。 */
	const routes3 = new Map();
	registerAssetRoutes({ effect: (fn) => { fn(); } }, { register: (r) => { routes3.set(`${r.kind} ${r.path}`, r); } }, {
		openStream: () => { throw eperm(); },
	});
	const resLocked = fakeRes();
	let threw = null;
	try {
		await routes3.get('exact /comfyui/assets/raw').handler(
			{ method: "GET", url: `/comfyui/assets/raw?path=${encodeURIComponent(file)}`, headers: {} },
			resLocked,
		);
	} catch (error) {
		threw = error;
	}
	ok(threw === null, `被占用的影片 → 不抛（11-25 的复刻：${threw ? threw.message : "无异常"}）`);
	eq(resLocked.statusCode, 503, "被占用 → 503 JSON 而不是崩进程");
	eq(resLocked.json()?.code, "EPERM", "503 里能看到 EPERM，客户端能提示「文件被占用，稍后重试」");

	/* 流半途死掉（真机上：播放器锁住文件 / 客户端关页）。 */
	const dying = stubStream();
	const routes4 = new Map();
	registerAssetRoutes({ effect: (fn) => { fn(); } }, { register: (r) => { routes4.set(`${r.kind} ${r.path}`, r); } }, { openStream: () => dying });
	const resDying = fakeRes();
	await routes4.get('exact /comfyui/assets/raw').handler(
		{ method: "GET", url: `/comfyui/assets/raw?path=${encodeURIComponent(file)}`, headers: {} },
		resDying,
	);
	eq(resDying.statusCode, 200, "先发了 200 才谈得上「中途」");
	threw = null;
	try {
		dying.emit("error", eperm());
	} catch (error) {
		threw = error;
	}
	ok(threw === null, "body 中途 error 也不抛到进程");
	eq(resDying.destroyed, true, "中途 error → 连接被断开");

	/* 越界路径与不存在的文件仍然按原语义拒绝（加固没把门禁挪位）。 */
	const resEscape = fakeRes();
	await routes2.get('exact /comfyui/assets/raw').handler(
		{ method: "GET", url: `/comfyui/assets/raw?path=${encodeURIComponent(join(ROOT, "package.json"))}`, headers: {} },
		resEscape,
	);
	eq(resEscape.statusCode, 400, "store 外的路径仍 400");
	const resGone = fakeRes();
	await routes2.get('exact /comfyui/assets/raw').handler(
		{ method: "GET", url: `/comfyui/assets/raw?path=${encodeURIComponent(join(TMP_ROOT, session, "video", "gone.mp4"))}`, headers: {} },
		resGone,
	);
	eq(resGone.statusCode, 404, "store 内但不存在 → 404");
	const resPost = fakeRes();
	await routes2.get('exact /comfyui/assets/raw').handler({ method: "POST", url: "/comfyui/assets/raw", headers: {} }, resPost);
	eq(resPost.statusCode, 405, "非 GET → 405（未回归）");

	rmSync(join(TMP_ROOT, session), { recursive: true, force: true });
}

/* ---------- 8. index.js 的 tmp 清扫：最多 3 次短退避，失败只 warn ---------- */
{
	const IDX = SOURCES.get("index.js");
	const IDX_CODE = SCAN.get("index.js");
	ok(/export const TMP_SWEEP_ATTEMPTS = 3;/.test(IDX_CODE), "清扫次数上限 3（写死，防「一直重试卡住启动」）");
	ok(/export const TMP_SWEEP_BACKOFF_MS = \[120, 240\];/.test(IDX_CODE), "两次退避 120/240ms（短，够锁自己松开）");
	ok(IDX.includes("const tmpSweep = sweepScratchDir(TMP_ROOT);"), "apply() 走的是带重试的 sweepScratchDir");
	ok(IDX.includes("could not clear ${TMP_ROOT} after ${tmpSweep.attempts} tries"), "最后一次仍失败只 console.warn（启动不因此中断）");
	const fnStart = IDX_CODE.indexOf("export function sweepScratchDir(");
	ok(fnStart > 0, "切片自证:sweepScratchDir 定义在 index.js 顶层");
	const fnEnd = IDX_CODE.indexOf("\n}\n", fnStart) + 3;
	const fnSrc = IDX.slice(fnStart, fnEnd).replace("export function", "function");
	ok(/try \{[\s\S]*?catch \(error\) \{[\s\S]*?lastError = error;/.test(fnSrc), "每一次尝试单独包 try：失败记进 lastError，不外抛");
	ok(!/\bthrow\b/.test(IDX_CODE.slice(fnStart, fnEnd)), "sweepScratchDir 里没有 throw（清扫失败只变成返回值）");
	const attempts = Number(IDX_CODE.match(/export const TMP_SWEEP_ATTEMPTS = (\d+);/)[1]);
	const backoff = JSON.parse(IDX_CODE.match(/export const TMP_SWEEP_BACKOFF_MS = (\[[^\]]*\]);/)[1]);
	eq(backoff.length + 1, attempts, "退避表比尝试次数少一次（第三次之前不必再等）");
	const sweep = new Function("rmSync", "mkdirSync", "sleepSync", "TMP_SWEEP_ATTEMPTS", "TMP_SWEEP_BACKOFF_MS", `${fnSrc}\nreturn sweepScratchDir;`)(rmSync, mkdirSync, () => {}, attempts, backoff);
	eq(typeof sweep, "function", "切片自证:sweepScratchDir 能单独求值（下面测的是真实现）");
	{
		let rmCalls = 0;
		const sleeps = [];
		const out = sweep(join(TMP_ROOT, "verify-sweep-none"), {
			rm: () => { rmCalls += 1; throw Object.assign(new Error("ENOTEMPTY: directory not empty"), { code: "ENOTEMPTY" }); },
			mkdir: () => {},
			sleep: (ms) => { sleeps.push(ms); },
		});
		eq(rmCalls, 3, "ENOTEMPTY（真机上 tmp 里被占用的文件）→ 一共试 3 次");
		eq(JSON.stringify(sleeps), JSON.stringify([120, 240]), "两次退避各按表来（第三次之前不再等）");
		eq(out.cleared, false, "仍失败 → cleared:false");
		eq(out.attempts, 3, "attempts 回报真次数（warn 文案里要用）");
		eq(out.error?.code, "ENOTEMPTY", "error 带回来的是最后一次的错误");
	}
	{
		let rmCalls = 0;
		const out = sweep(join(TMP_ROOT, "verify-sweep-recovers"), {
			rm: () => { rmCalls += 1; if (rmCalls < 2) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); },
			mkdir: () => {},
			sleep: () => {},
		});
		eq(out.cleared, true, "锁自己松开 → 第二次就成功（这就是加重试的意义）");
		eq(out.attempts, 2, "attempts=2（不多花第三次）");
		eq(out.error, null, "成功时 error 为 null");
	}
	{
		// 真落盘一次：确保默认 rm/mkdir 真能用（tmp 下造一个目录，扫掉它）。
		const probe = freshDir("comfyui-sweep-probe-");
		writeFileSync(join(probe, "a.txt"), "x");
		const out = sweep(probe, { sleep: () => {} });
		eq(out.cleared, true, "默认真 fs:清扫成功");
		ok(!readFileSyncExists(join(probe, "a.txt")), "里面的文件真被扫掉了");
	}
}
function readFileSyncExists(p) {
	try {
		readFileSync(p);
		return true;
	} catch {
		return false;
	}
}

/* ---------- 9. trackPrompt 的 signal 与 timeoutMs 都是可选项（0.9.2 T2 的⑪ + t3 的⑪b / backlog 0.9.2 待办⑪） ----------
 * HANDOFF-comfyui-plugin.md 记的「已知 low」：lib/runtime.js 的 trackPrompt 无条件读 `signal.aborted`。
 * opts.signal 缺省时那一行就是
 *   TypeError: Cannot read properties of undefined (reading 'aborted')
 * 而且炸点在 WS 已经建好之后（:419 new WebSocket 之后），所以调用方会先付一条 WS 再崩。
 * 工具路永远带 exec.signal ⇒ 真机走不到；但任何不经 exec 的窄调用方（测试、未来的内部复用）一调就炸。
 * 修法只补缺省语义：signal 缺省 = 没有取消源（不装监听、这条腿永不 reject），
 * 传了 signal 时取消判法逐字不变。本节两面夹：静态钉写法 + 真调 trackPrompt 的窄路径。
 * 0.9.2 t3 补齐另一半（⑪b）：timeoutMs 缺省时 `Date.now() + undefined = NaN`，`while (Date.now() < NaN)`
 * 一进门就是 false ⇒ 任何不传 timeoutMs 的调用都在第一 tick 抛「within undefined ms」——「没给超时」被实现成
 * 「立刻超时」，跟「没给 signal = 不取消」正相反。现在缺省 120s，deadline 永远是真数；显式值（含 0）原样生效。
 * 离线：假 WebSocket（lib/runtime.js:419 用的是全局 WebSocket）；(b) 那三例把全局 fetch 也换成假应答
 * （轮询腿只碰 /history/，不碰外网）；(a) 的 timeoutMs=0 在 while 条件就短路，一次 fetch 都不发；
 * 带 signal 的两例只往 127.0.0.1 的死端口发一次连接，取消腿必先落定。
 */
{
	const RUNTIME_CODE = SCAN.get("lib/runtime.js");
	ok(RUNTIME_CODE !== undefined, "切片自证:lib/runtime.js 在静态遍历里（§9 的静态钉不是空转）");
	ok(!/[^A-Za-z_$.]signal\.aborted/.test(RUNTIME_CODE), "⑪ lib/runtime.js 真代码里不再有无兜底的 signal.aborted（缺省 signal 就是 TypeError）");
	eq(countOf(RUNTIME_CODE, "const abortSignal = signal ?? null;"), 1, "⑪ 兜底写法恰好一处（两处 = 两套取消语义）");
	eq(countOf(RUNTIME_CODE, "if (abortSignal === null) return;"), 1, "⑪ 无 signal ⇒ 这条 Promise 不装监听（race 少一条腿，其余判法不变）");
	/* 0.9.5 #9（队长批准的改钉）：trackPrompt 挂了第 8 位参数 resume = null（#9 的观察尾窗把手包）。
	   第七参数的 `= {}` 兜底【一字未改】，只是解构后面多了 `, resume = null` ⇒ 正则跟着把新把手一起钉进签名，
	   含义没有放宽：兜底必须还在（窄调用方连 options 都能不传），尾窗把手也必须显式缺省为 null（不给 ⇒ 不进尾窗）。 */
	ok(/export async function trackPrompt\([\s\S]{0,220}?\{ signal, timeoutMs, onAbort \} = \{\}, resume = null\)/.test(RUNTIME_CODE), "⑪ 第七参数带 = {} 兜底：连 options 对象都能不传；0.9.5 #9 之后签名末尾钉着第 8 位的尾窗把手 resume = null（不给就不进尾窗）");
	/* 0.9.2 ⑪b（t3）：timeoutMs 也有缺省了。老写法 `const deadline = Date.now() + timeoutMs` 在不给
	   timeoutMs 时是 NaN ⇒ while 条件一进门就是 false ⇒ 当场抛「job did not finish within undefined ms」。
	   那等于把「没给超时」实现成「立刻超时」，与「没给 signal = 不取消」正好相反：窄调用方不传 options 就永远跑不完。
	   0.9.2 起缺省 120s（DEFAULT_PROMPT_TIMEOUT_MS），deadline 永远是真数；显式给的值原样生效（含 0），
	   读不出来的（负数 / NaN / null / 乱串）回落缺省。下面两面夹：写法静态钉 + 真调动态钉。 */
	eq(countOf(RUNTIME_CODE, "const waitMs = trackPromptTimeoutMs(timeoutMs);"), 1, "⑪b timeoutMs 先过一次归一（只此一处；两处 = 两套超时语义）");
	eq(countOf(RUNTIME_CODE, "const deadline = Date.now() + waitMs;"), 1, "⑪b 截止判点吃的是归一后的 waitMs（不是裸 timeoutMs —— 裸值缺省时就是那个 NaN）");
	eq(countOf(RUNTIME_CODE, "Date.now() + timeoutMs"), 0, "⑪b 不再有 `Date.now() + timeoutMs`：NaN 那条路焊死在写法上，不是靠在调用方记得传数");
	ok(/throw new Error\(`ComfyUI job did not finish within \$\{waitMs\} ms`\);/.test(RUNTIME_CODE), "⑪b 超时文案报的是归一后那个数（回执里不会再出现「within undefined ms」这种没法追的话）");
	eq(DEFAULT_PROMPT_TIMEOUT_MS, 120_000, "⑪b 缺省超时 120s 量级（扩图 / 视频这类长 job 的 ws 与 history 都在分钟量级，30s 只是本地小图的量级）");
	eq(trackPromptTimeoutMs(undefined), DEFAULT_PROMPT_TIMEOUT_MS, "⑪b 不给 timeoutMs ⇒ 落到缺省（老代码这里算出 NaN，while 一次都不进）");
	eq(trackPromptTimeoutMs(null), DEFAULT_PROMPT_TIMEOUT_MS, "⑪b null 也走缺省（读不出来的值不该变成 0 或 NaN）");
	eq(trackPromptTimeoutMs("abc"), DEFAULT_PROMPT_TIMEOUT_MS, "⑪b 乱串走缺省，不抛出、也不当场超时");
	eq(trackPromptTimeoutMs(-5), DEFAULT_PROMPT_TIMEOUT_MS, "⑪b 负数走缺省（负 deadline 等于立刻超时，那是把「没给超时」写成另一件事）");
	eq(trackPromptTimeoutMs(NaN), DEFAULT_PROMPT_TIMEOUT_MS, "⑪b 显式 NaN 也走缺省（NaN 比较全是 false，留着它就等于留了条永远跑不完的腿）");
	eq(trackPromptTimeoutMs(0), 0, "⑪b 显式 0 原样保留（下面 (a) 那条 within 0 ms 就是靠它：缺省不能把显式值吞掉）");
	eq(trackPromptTimeoutMs(250), 250, "⑪b 显式正数原样生效（缺省只填「没给」这一格）");

	const closedSockets = [];
	class FakeSocket {
		constructor(url) { this.url = url; }
		addEventListener() { /* 永不产生消息：本节只测取消与截止两条腿 */ }
		close() { closedSockets.push(this.url); }
	}
	const realWebSocket = globalThis.WebSocket;
	globalThis.WebSocket = FakeSocket;
	try {
		const bus = { update: () => { throw new Error("bus 不该被碰到：假 WebSocket 不会发消息进来"); } };
		const DEAD_BASE = "http://127.0.0.1:1";
		// a) 带 options 但不带 signal：应判「未取消」，由截止判点收尾，且绝不是 TypeError。
		const noSignal = await trackPrompt(DEAD_BASE, "p-t2-a", "c-t2-a", { 1: { class_type: "KSampler" } }, bus, "job-t2-a", { timeoutMs: 0 }).then(() => null, (e) => e);
		ok(noSignal instanceof Error, "⑪ 不带 signal：调用以错误收尾（不是卡死、更不是崩溃）");
		ok(!(noSignal instanceof TypeError), `⑪ 不带 signal 不再抛 TypeError —— 实得 ${noSignal?.name}: ${noSignal?.message}`);
		eq(noSignal?.message, "ComfyUI job did not finish within 0 ms", "⑪ 无 signal 视为未取消：走到的是截止判点，不是取消判点");
		// b) 连 options 都不传（走 = {} 兜底）：0.9.2 ⑪b 之后既不取消、也不再「立刻超时」—— 真的去轮询，跑完正常返回。
		//    老这里钉的是 "ComfyUI job did not finish within undefined ms"：那是把 NaN 截止当期望行为钉死了，
		//    正是这条钉让「没给超时 = 一进门就超时」在 0.9.1 里看起来像正常语义（契约 amend 明确要求换成新语义）。
		const realFetch = globalThis.fetch;
		let historyPolls = 0;
		globalThis.fetch = async (url) => {
			const want = String(url);
			if (want.includes("/history/")) {
				historyPolls += 1;
				const done = want.includes("p-t2-b") || want.includes("p-t2-nan");
				return {
					ok: true,
					status: 200,
					async text() {
						if (!done) return "{}";
						const id = want.includes("p-t2-b") ? "p-t2-b" : "p-t2-nan";
						return JSON.stringify({ [id]: { status: { status_str: "success", completed: true }, outputs: { images: [] } } });
					},
				};
			}
			return { ok: true, status: 200, async text() { return "{}"; } };
		};
		try {
			const noOpts = await trackPrompt(DEAD_BASE, "p-t2-b", "c-t2-b", {}, bus, "job-t2-b").then((value) => value, (error) => error);
			ok(!(noOpts instanceof Error), `⑪b 完全不传 options：正常返回，不再以错误收尾 —— 实得 ${noOpts instanceof Error ? `${noOpts.name}: ${noOpts.message}` : "history entry"}`);
			eq(noOpts?.status?.completed, true, "⑪b 没 signal、没 timeoutMs 也能跑完：轮询到 history 里 completed:true 就把 entry 交回去（老写法在第一个 tick 就抛 within undefined ms）");
			ok(historyPolls >= 1, `⑪b 缺省超时下真的发生了 history 轮询（一次都没轮询 = deadline 又是 NaN）—— 实得 ${historyPolls} 次`);
			// b2) 显式 NaN 不再等于「立刻超时」：走缺省，因此照样能跑完（这条钉的是 NaN 那半格）。
			const nanOpts = await trackPrompt(DEAD_BASE, "p-t2-nan", "c-t2-nan", {}, bus, "job-t2-nan", { timeoutMs: Number("abc") }).then((value) => value, (error) => error);
			ok(!(nanOpts instanceof Error), `⑪b timeoutMs 传成 NaN：走缺省而不是当场超时 —— 实得 ${nanOpts instanceof Error ? `${nanOpts.name}: ${nanOpts.message}` : "history entry"}`);
			eq(nanOpts?.status?.completed, true, "⑪b NaN → 缺省 120s ⇒ 这条腿真的在等结果（NaN 参与比较全是 false，老写法等于永不进循环）");
			// b3) 缺省之下也会截止：永远不 completed 的 history + 显式小超时，文案报的是那个显式数。
			const slowStarted = Date.now();
			const neverDone = await trackPrompt(DEAD_BASE, "p-t2-never", "c-t2-never", {}, bus, "job-t2-never", { timeoutMs: 300 }).then((value) => value, (error) => error);
			eq(neverDone?.message, "ComfyUI job did not finish within 300 ms", "⑪b 截止仍然会到：job 没跑完就按显式 timeoutMs 收尾，文案里是那个真数");
			ok(Date.now() - slowStarted >= 300, "⑪b 截止是真等到的（不是 NaN 那种一进门就假收尾）");
		} finally {
			globalThis.fetch = realFetch;
		}
		// c) 传了 signal 且进来就已 abort：取消判法逐字不变（修法不顺手加行为）。
		const acDone = new AbortController();
		acDone.abort();
		let earlyOnAbortCalls = 0;
		const abortedFirst = await trackPrompt(DEAD_BASE, "p-t2-c", "c-t2-c", {}, bus, "job-t2-c", { signal: acDone.signal, timeoutMs: 5000, onAbort: () => { earlyOnAbortCalls += 1; } }).then(() => null, (e) => e);
		eq(abortedFirst?.message, "aborted", "⑪ 已 abort 的 signal：仍然 reject \"aborted\"（传了 signal 时判法没变）");
		eq(earlyOnAbortCalls, 0, "⑪ 「进来就已 abort」这条既有分支不调 onAbort（与 0.9.1 行为逐字一致）");
		// d) 跑起来之后才 abort：取消腿先落定，onAbort 恰好一次（{ once: true } 仍在位）。
		const ac = new AbortController();
		let onAbortCalls = 0;
		const latePromise = trackPrompt(DEAD_BASE, "p-t2-d", "c-t2-d", {}, bus, "job-t2-d", { signal: ac.signal, timeoutMs: 5000, onAbort: () => { onAbortCalls += 1; } }).then(() => null, (e) => e);
		ac.abort(); // 同步：race 两条腿此刻已经搭好，取消腿在 I/O 之前落定
		const lateError = await latePromise;
		eq(lateError?.message, "aborted", "⑪ 中途 abort：仍是 \"aborted\"，与 0.9.1 一致");
		eq(onAbortCalls, 1, "⑪ onAbort 恰好一次（once 语义未回归）");
		ok(closedSockets.length >= 2, `⑪ 取消/截止两条路都走 finally 里的 finishWs()，WS 不外泄 —— 实得关过 ${closedSockets.length} 条`);
		ok(closedSockets.every((u) => u.startsWith("ws://127.0.0.1:1/ws?clientId=")), "⑪ 关掉的就是本次建的那条 /ws（URL 拼接未回归）");
	} finally {
		globalThis.WebSocket = realWebSocket;
	}
}

/* ---------- 10. 收尾 ---------- */
for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
rmSync(join(TMP_ROOT, "verify-stream-safety"), { recursive: true, force: true });
rmSync(join(TMP_ROOT, "verify-sweep-none"), { recursive: true, force: true });
rmSync(join(TMP_ROOT, "verify-sweep-recovers"), { recursive: true, force: true });
console.log(`${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
console.log("ALL PASS");
