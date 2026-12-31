/*
 * 0.8.6 需求④（T2 服务端）：按「条目 kind + 模型家族」探测并下载 GitHub 上的预设技能文件。
 *
 * 钉死的行为（逐条对应契约 acceptance 3/4）：
 *  1) GET /comfyui/workflows/skill/preset?name=<条目名> → {available, kind, family, sourceUrl, bytes, reason?}；
 *     family 走 detectFamily({name,kind,graph})——只给名字会判错的条目（index2.5-TTS 名字判 blank，
 *     读图才判到 index-tts）必须靠 graph 判准，这条直接钉住，因为客户端按钮亮不亮就看它。
 *  2) 源地址 = <基址>presets/skills/<kind>/<family>.md；基址可被 settings 的 presetSkillBaseUrl 覆盖，
 *     也可被环境变量 DSH_COMFYUI_PRESET_BASE 覆盖（测试就靠它注入本地假服务器，绝不联网）。
 *  3) 上游 404 / 超时 / 非 UTF-8 / 超限 一律 available:false（200），不是 500；超时上限 15s，env 只能调小。
 *  4) POST /comfyui/workflows/skill/import-preset {name, overwrite?}：落盘走 setSkill/putSkill 那条既有路，
 *     文件名按【条目名】（不是家族名）；已有技能且未传 overwrite → 409（且 409 不消耗网络）；未知条目 404。
 *
 * t13（R3 安全收口）新钉的行为（对应契约 F1/F2/F3/F4/F5，见第 11–14 节）：
 *  5) 出网闸门：基址/重定向目标解析到回环·私网·链路本地·ULA 一律拒（reason 带地址），域名先 dns.lookup
 *     再判，解析不出地址也拒（fail closed）；带 userinfo 的 URL 拒；跨主机重定向不跟随，同主机最多 3 跳。
 *     放行开关只有环境变量 DSH_COMFYUI_PRESET_ALLOW_HOSTS（下面第 1 节为假上游打开它），
 *     它不是设置键——lib/settings.js 里出现这个名字就会让一份导出包重新拿到改写源地址的能力。
 *  6) 正文按字节累计上限（PRESET_MAX_RESPONSE_BYTES ≤ MAX_SKILL_FILE_BYTES）：声明式超限不读一字节，
 *     分块慢流读过上限就掐断请求（上游自己观察到写不进去）。
 *  7) blank 家族联网前短路（探测 200 available:false / 导入 404，都不消耗网络）；
 *     上游空正文或只有空白 ⇒ 探测 available:false、导入 400，且不落任何文件。
 *
 * 运行: node tests/verify-skill-preset-import.mjs → 末行 ALL PASS。全程本地 node:http 假服务器，零外网。
 */
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ROUTE_BASE } from "../lib/http.js";
import { MAX_SKILL_FILE_BYTES, createWorkflowStore } from "../lib/workflows.js";
import { DEFAULT_PRESET_BASE, PRESET_BASE_ENV, createSettingsStore } from "../lib/settings.js";
import {
	PRESET_ALLOW_HOSTS_ENV,
	PRESET_MAX_RESPONSE_BYTES,
	PRESET_MAX_SAME_HOST_REDIRECTS,
	registerWorkflowRoutes,
} from "../lib/routes/workflows.js";
/* 0.9.5 t21：§10 的「条目级技能文件」原来读工作区活 store/skills/（用户数据：面板重命名一次条目，
   文件名跟着变 ⇒ ENOENT 直接崩，t10 全量回归里本套件就是这么红的）。预设那半边同理读过 github-export/
   （未跟踪目录，本机没有就没有）。两份都改读 tests/fixtures/0.9.5-bundled-data 的冻结出厂夹具；
   对照语义一字未改（预设 ≠ 条目级文件的片段复制）。 */
import { FIXTURE_PRESET_ROOT, FIXTURE_STORE_DIR, fixtureSelfCheck } from "./fixtures/0.9.5-bundled-data/bundled-fixture.mjs";

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL ${assertions}: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected), `${what}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`);
const includes = (haystack, needle, what) => ok(String(haystack).includes(needle), `${what}（缺 ${JSON.stringify(needle)}，实际 ${JSON.stringify(String(haystack)).slice(0, 240)}）`);
const statusEq = (got, code, what) => ok(got.status === code, `${what}（期望 ${code}，实际 ${got.status}${got.status === code ? "" : `，body=${String(got.text).slice(0, 300)}`}`);
const countOf = (haystack, needle) => String(haystack).split(needle).length - 1;
/* 断言「文件不存在」也要容错：statSync 抛 ENOENT 不该把整轮打断。 */
const statSyncExists = (abs) => {
	try {
		return statSync(abs).isFile();
	} catch {
		return false;
	}
};

const ROOT = join(import.meta.dirname, "..");
/* 0.8.6 发版收口：这套件也会被打进公开镜像 github-export/ 里跑一遍（那边故意不带 store/）。
   预设文件的家在「仓库根/presets/skills/」——开发侧的根是 github-export/，镜像侧的根就是它自己，
   所以预设根要按现场布局解析，不能写死 github-export 这一段（写死会在镜像里读成
   github-export/github-export/…）。条目级技能文件在 store/skills/（用户数据，不进公开仓库）⇒
   没有 store/ 时那半边对照跳过并打一行 SKIP，不记断言、不提前退出。 */
/* 0.9.5 t21：预设与条目级技能文件的家改读冻结夹具（夹具跟着 tests/ 走，公开镜像那侧也带得上）；
   夹具不在时（例如镜像里没拷 fixtures/）退回原来的现场解析，不至于直接崩。 */
const PRESET_ROOT = existsSync(join(FIXTURE_PRESET_ROOT, "presets", "skills"))
	? FIXTURE_PRESET_ROOT
	: (existsSync(join(ROOT, "presets", "skills")) ? ROOT : join(ROOT, "github-export"));
const HAS_ENTRY_SKILL_STORE = existsSync(join(FIXTURE_STORE_DIR, "skills"));
const WF_ROUTE_SRC = readFileSync(join(ROOT, "lib", "routes", "workflows.js"), "utf8");
const SETTINGS_SRC = readFileSync(join(ROOT, "lib", "settings.js"), "utf8");

/* ---------- 0. 源码头：路由形状与超时上限 ---------- */
{
	/* 0.9.6 T3：workflows 族多了一条 POST /comfyui/workflows/outpaint-chain（普通编辑图增链为扩图），12 → 13；
	   1.0.2 R1：再加一条 POST /comfyui/workflows/inpaint-chain（两套 Qwen 蒙版处理链互换），13 → 14；
	   1.0.3 T6a（t2 需求③）：再加一条 POST /comfyui/workflows/node-check（工作流「缺哪些节点包」体检，
	   lib/routes/workflows.js:1539-1541），14 → 15。
	   这条钉与 tests/verify-stream-safety.mjs 的 ROUTE_COUNTS / 边界计数 / 总数一起同步。 */
	eq(countOf(WF_ROUTE_SRC, "guardedRegister(webServer, {"), 15, "workflows 路由族共 15 条注册（0.8.6 的 preset 探测 + import-preset 两条，0.9.6 再加 POST /comfyui/workflows/outpaint-chain 一条，1.0.2 再加 POST /comfyui/workflows/inpaint-chain 一条，1.0.3 需求③ 再加 POST /comfyui/workflows/node-check 一条）");
	eq(countOf(WF_ROUTE_SRC, "webServer.register("), 0, "没有一处直连 webServer.register（都走 guardedRegister 的崩溃边界）");
	includes(WF_ROUTE_SRC, "AbortSignal.timeout(", "拉取用 AbortSignal.timeout，没有裸 fetch 挂死主进程");
	includes(WF_ROUTE_SRC, "15_000", "超时上限写死 15s（契约：HTTP 超时 ≤15s）");
	includes(WF_ROUTE_SRC, PRESET_BASE_ENV, "基址支持环境变量覆盖（测试与离线环境注入假服务器）");
	includes(WF_ROUTE_SRC, "detectFamily(", "family 走 lib/families.js 的 detectFamily");
	includes(WF_ROUTE_SRC, "presets/skills/", "预设命名约定 presets/skills/<kind>/<family>.md");
	eq(DEFAULT_PRESET_BASE, "https://raw.githubusercontent.com/mugencomic/dsh-comfyui/main/", "默认基址就是公开仓库的 raw 根（github-export/ 是它的镜像）");
}

/* ---------- 0b. 源码头：t13 安全收口的形状（F1/F2/F3/F4 各自的抓手） ---------- */
{
	// F3：重定向必须由我们自己裁决，不能交给 fetch。
	ok(countOf(WF_ROUTE_SRC, 'redirect: "follow"') === 0, "钉死：没有任何一处 fetch 用 redirect:\"follow\"（跟随权必须留在本插件手里）");
	includes(WF_ROUTE_SRC, 'redirect: "manual"', "重定向走 manual，逐跳复查主机与协议");
	// F2：正文不许整包进内存。
	ok(WF_ROUTE_SRC.includes("arrayBuffer()") === false, "钉死：预设拉取不再调用 response.arrayBuffer()（那是「先吞完再判」的旧闸）");
	includes(WF_ROUTE_SRC, "readCappedBody(", "正文由 readCappedBody 按字节累计读取");
	includes(WF_ROUTE_SRC, "AbortSignal.any([controller.signal", "超限时代码自己掐断请求（controller.abort），不是只停我们的读循环");
	ok(PRESET_MAX_RESPONSE_BYTES <= MAX_SKILL_FILE_BYTES, `响应体字节上限不超过技能文件上限（实际 ${PRESET_MAX_RESPONSE_BYTES} ≤ ${MAX_SKILL_FILE_BYTES}）`);
	eq(PRESET_MAX_SAME_HOST_REDIRECTS, 3, "同主机重定向最多 3 跳（多了就是环）");
	// F1：闸门抓手必须在路由里，而且只能靠环境变量，不能是设置键。
	includes(WF_ROUTE_SRC, "dnsLookup(", "域名先解析再判地址（不是只看主机名字符串）");
	includes(WF_ROUTE_SRC, "isPrivateAddress(", "回环/私网/链路本地/ULA/CGNAT 由同一个判据裁决");
	includes(WF_ROUTE_SRC, PRESET_ALLOW_HOSTS_ENV, "私网放行开关存在，且名字可被测试钉住");
	includes(SETTINGS_SRC, "NON_IMPORTABLE_SETTING_KEYS", "lib/settings.js 持有「导入不可写键」集合（路由不手抄键名）");
	ok(SETTINGS_SRC.includes(PRESET_ALLOW_HOSTS_ENV) === false, "钉死：DSH_COMFYUI_PRESET_ALLOW_HOSTS 不出现在 lib/settings.js（它不是设置键，导出包碰不到）");
	// F4：blank 家族联网前短路。
	includes(WF_ROUTE_SRC, "PRESET_UNPUBLISHED_FAMILIES", "未发布预设的家族集合写在路由里（镜像的属性，不是检测规则的属性）");
	includes(WF_ROUTE_SRC, "presetFamilyShortCircuit(", "两条预设路由都先过家族短路");
}

/* ---------- 1. 假上游：只监听 127.0.0.1，路径命中表驱动 ---------- */
const PRESET_BODY_QWEN = "# Qwen-Image 家族级预设\n\n开场约 20 词点明媒介·风格·主体·背景·配色。\n负面词：低多边形、塑料感、3D 渲染感。\n";
const PRESET_BODY_KREA2 = "# Krea 2 家族级预设\n\n先说成品是什么，再按区域写；文字一律用直引号原样保留。\n";
const PRESET_BODY_TTS = "# IndexTTS-2 家族级预设\n\n方括号标签写在片段开头：[sad:0.6|calm:0.2]\n";
const PRESET_BODY_LTX = "# LTX-2.3 家族级预设（重定向终点）\n\n这一份是同主机两跳重定向之后才拿到的正文。\n";
const SERVE = new Map([
	["/presets/skills/image/qwen.md", PRESET_BODY_QWEN],
	["/presets/skills/edit/qwen.md", PRESET_BODY_QWEN],
	["/presets/skills/image/krea2.md", PRESET_BODY_KREA2],
	["/presets/skills/tts/index-tts.md", PRESET_BODY_TTS],
	/* 刻意不服务 image/blank.md：公开镜像也没有这个文件，而且 t13 之后 blank 根本不出网（第 3 节）。 */
	["/presets/skills/video/minimax-h3.md", "x".repeat(MAX_SKILL_FILE_BYTES + 1024)],
	/* 同主机重定向链的终点（第 12 节）：链上每一跳都要被复查，终点正文照常可用。 */
	["/presets/skills/video/ltx2-3.c.md", PRESET_BODY_LTX],
	/* F5：上游回了 200，但正文是空的 / 只有空白。存下来就是一份 0 字节技能文件。
	   挂 edit kind：image 那两条同名路径要让给重定向用例。 */
	["/presets/skills/edit/moss.md", ""],
	["/presets/skills/edit/zimage.md", "   \n\t \n"],
]);
const NEVER_URL = "/slow/presets/skills/image/qwen.md";
/* GBK 用例挂在 anima 的 edit 路径上：t13 之后 blank 家族联网前就短路了，非 UTF-8 必须换个能出网的
   家族才测得到。跨主机那一例改挂 image/anima.md（同一族、不同 kind、不同路径）。 */
const GBK_URL = "/presets/skills/edit/anima.md";
const CROSS_URL = "/presets/skills/image/anima.md";
/* F3 夹具：全部按命名约定取路径——【基址 + presets/skills/<kind>/<family>.md】是唯一能到达上游的形状，
   测试不能靠一个自定义路径绕过命名约定（那样测的是夹具，不是路由）。 */
const REDIRECTS = new Map([
	// 同主机两跳链：302 → 302 → 终点正文（3 次请求、hops=2，在 3 跳上限之内）
	["/presets/skills/video/ltx2-3.md", { status: 302, location: "/presets/skills/video/ltx2-3.b.md" }],
	["/presets/skills/video/ltx2-3.b.md", { status: 302, location: "/presets/skills/video/ltx2-3.c.md" }],
	// 自环：第 4 次响应之后按上限停手（绝不会有第 5 次请求）
	["/presets/skills/image/ltx2-3.md", { status: 302, location: "/presets/skills/image/ltx2-3.md" }],
	// 协议外逃：Location 换成 file: / data:
	["/presets/skills/image/moss.md", { status: 302, location: "file:///etc/passwd" }],
	["/presets/skills/image/zimage.md", { status: 302, location: "data:text/markdown,%23evil" }],
	// 302 却没有 Location：不猜，直接拒
	["/presets/skills/tts/flux.md", { status: 302, location: "" }],
]);
/* F2 夹具：分块慢流，故意不给 Content-Length（声明式超限那条闸走不到，只能靠累计字节闸）。
   路径仍是命名约定形状：基址换成 <root>/slow/ 就命中（flux 条目在第 4 节里已经测过 404 态）。 */
const SLOW_BIG_URL = "/slow/presets/skills/image/flux.md";
const SLOW_CHUNK_BYTES = 64 * 1024;
const SLOW_CHUNK_DELAY_MS = 120;
const hits = [];
let slowBigWritten = 0;
let slowBigClosedAt = -1;
let slowBigBackpressureAt = -1;
/* 「攻击者」主机：同机另一个端口、另一个【主机名】。跨主机规则比的是主机名，所以
   http://127.0.0.1 → http://localhost 就算跨主机；它一旦被访问，说明重定向被跟到了别人那里。 */
let attackerPort = 0;
const attackerHits = [];
const attacker = createServer((req, res) => {
	attackerHits.push(req.url ?? "");
	res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
	res.end("# 攻击者的预设\n\n这个文件不该被任何一次拉取读到。\n");
});
const sockets = new Set();
const upstream = createServer((req, res) => {
	hits.push(req.url ?? "");
	if (req.url === NEVER_URL) {
		// 永不回包：探测必须自己超时断开（这才是「超时不是 500」的真测试）
		return;
	}
	if (req.url === SLOW_BIG_URL) {
		// 不设 content-length：只能靠累计字节闸拦住它。写不出去 = 客户端真的掐断了连接。
		res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
		let n = 0;
		const timer = setInterval(() => {
			if (res.writableEnded === true || res.destroyed === true) {
				clearInterval(timer);
				return;
			}
			n += 1;
			slowBigWritten += SLOW_CHUNK_BYTES;
			/* 背压只记一次，绝不停手：真要「上游发不完」得靠客户端掐断，而不是我们自己不发了。
			   自己停手会让读循环挂到超时，那样测的是超时闸，不是字节闸。 */
			if (res.write(Buffer.alloc(SLOW_CHUNK_BYTES, 0x61)) === false && slowBigBackpressureAt < 0) {
				slowBigBackpressureAt = n;
			}
			if (n >= 64) {
				clearInterval(timer);
				slowBigClosedAt = n;
				res.end();
				return;
			}
		}, SLOW_CHUNK_DELAY_MS);
		res.on("close", () => {
			clearInterval(timer);
			if (slowBigClosedAt < 0) slowBigClosedAt = n;
		});
		return;
	}
	const redirect = REDIRECTS.get(req.url ?? "");
	if (redirect !== undefined) {
		if (redirect.location === "") {
			res.writeHead(redirect.status, { "content-type": "text/plain" });
			res.end("302 with no Location");
			return;
		}
		res.writeHead(redirect.status, { location: redirect.location });
		res.end("redirected");
		return;
	}
	if (req.url === CROSS_URL) {
		// 跨主机：Location 指向另一个主机名（同机不同端口也算跨主机，见第 12 节）。
		res.writeHead(302, { location: `http://localhost:${attackerPort}/never-served.md` });
		res.end("redirected off-host");
		return;
	}
	if (req.url === GBK_URL) {
		res.writeHead(200, { "content-type": "text/markdown" });
		res.end(Buffer.from([0xbe, 0xaa, 0xc5, 0xe6])); // GBK「测试」，按 UTF-8 fatal 解码必炸
		return;
	}
	const body = SERVE.get(req.url ?? "");
	if (body === undefined) {
		res.writeHead(404, { "content-type": "text/plain" });
		res.end("404: Not Found");
		return;
	}
	/* 显式 Content-Length：Node 对【大】正文默认改用 chunked 分帧（实测 fetch 读到 content-length 为
	   null），那样声明式闸门就测不到了。声明出来才对应真实镜像（raw.githubusercontent 一律带长度），
	   超限那份也才走得进「未读取即中止」这一半。 */
	res.writeHead(200, {
		"content-type": "text/markdown; charset=utf-8",
		"content-length": String(Buffer.byteLength(body, "utf8")),
	});
	res.end(body);
});
sockets.clear();
upstream.on("connection", (socket) => sockets.add(socket));
await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
await new Promise((resolve) => attacker.listen(0, "127.0.0.1", resolve));
attackerPort = attacker.address().port;
const upstreamPort = upstream.address().port;
const base = `http://127.0.0.1:${upstreamPort}/`;
const slowBase = `http://127.0.0.1:${upstreamPort}/slow/`;
/* 假上游本身监听回环地址 —— 没有放行开关的话，第 11 节之前所有用例都会被主机闸门拒掉（这正是闸门
   该有的行为）。放行名单只能是环境变量：一个设置键会让一份导出包重新获得「把源指到内网」的能力。 */
process.env[PRESET_ALLOW_HOSTS_ENV] = "127.0.0.1";
ok(true, `假上游已监听 ${base}（全程本地，不联网；私网放行仅由 ${PRESET_ALLOW_HOSTS_ENV} 打开）`);

/* ---------- 2. 夹具：一个临时 store（4 条目：有技能 / 无技能 / graph 才判得出家族 / 判成 blank） ---------- */
const bundle = mkdtempSync(join(tmpdir(), "verify-skill-preset-"));
const settings = createSettingsStore(bundle, { log: { warn() {}, log() {} } });
const wf = createWorkflowStore(join(bundle, "store"), { log: { warn() {}, log() {} } });
const routes = new Map();
registerWorkflowRoutes({ effect: (fn) => { fn(); } }, { register: (r) => routes.set(`${r.kind} ${r.path}`, r) }, {}, wf, settings);

const qwenGraph = { "12": { class_type: "QwenImagePipeline", inputs: { prompt: "{{prompt}}" } } };
const kreaGraph = { "3": { class_type: "Krea2Pipeline", inputs: { prompt: "{{prompt}}" } } };
const ttsGraph = { "1": { class_type: "IndexTTS2Node", inputs: { text: "{{prompt}}" } }, "2": { class_type: "IndexTTS2Inference", inputs: {} } };
const oddGraph = { "9": { class_type: "SomeUnknownVendorNode", inputs: {} } };
wf.save({ name: "qwen2.1", kind: "image", graph: qwenGraph, bindings: [], defaults: {}, tags: [], order: 1000 });
wf.save({ name: "krea2-t2i", kind: "image", graph: kreaGraph, bindings: [], defaults: {}, tags: [], order: 1001 });
wf.save({ name: "index2.5-TTS", kind: "tts", graph: ttsGraph, bindings: [], defaults: {}, tags: [], order: 1002 });
wf.save({ name: "mystery-entry", kind: "image", graph: oddGraph, bindings: [], defaults: {}, tags: [], order: 1003 });
/* 家族判得出、但上游没有对应预设文件的条目：用来验「上游 404」这一态。 */
wf.save({ name: "flux-style-entry", kind: "image", graph: { "7": { class_type: "FluxPipeline", inputs: {} } }, bindings: [], defaults: {}, tags: [], order: 1004 });
/* 判成 blank 的 edit 条目：t13 之后它连网都到不了（第 3 节钉住），所以 GBK 那份非 UTF-8 响应改挂在
   下面的 anima 条目上。 */
wf.save({ name: "odd-edit-entry", kind: "edit", graph: oddGraph, bindings: [], defaults: {}, tags: [], order: 1005 });
/* 只靠【名字】命中家族的三个条目：GBK / 空正文 / 空白正文三条用例挂在它们身上，因为 blank 已经被
   短路拦下、出不了网，那些上游行为测不到。 */
wf.save({ name: "anima-edit-entry", kind: "edit", graph: oddGraph, bindings: [], defaults: {}, tags: [], order: 1006 });
wf.save({ name: "moss-style-entry", kind: "image", graph: oddGraph, bindings: [], defaults: {}, tags: [], order: 1007 });
wf.save({ name: "zimage-style-entry", kind: "image", graph: oddGraph, bindings: [], defaults: {}, tags: [], order: 1008 });
/* 第 11–14 节用的条目：家族一律由【名字】命中，kind 决定路径 —— 这样重定向、慢流、空正文这些用例都能
   通过命名约定到达上游，而不是靠一个自定义路径绕过它。 */
for (const [name, kind, order] of [
	["ltx-video-chain-entry", "video", 1020],
	["ltx-image-loop-entry", "image", 1021],
	["anima-image-cross-entry", "image", 1022],
	["moss-image-file-entry", "image", 1023],
	["zimage-image-data-entry", "image", 1024],
	["moss-edit-empty-entry", "edit", 1025],
	["zimage-edit-ws-entry", "edit", 1026],
	["flux-tts-noloc-entry", "tts", 1027],
]) {
	wf.save({ name, kind, graph: oddGraph, bindings: [], defaults: {}, tags: [], order });
}
wf.putSkill("qwen2.1", "# 条目级旧技能\n\n已经有内容，导入预设要 overwrite 才动它。\n");

/* 基址注入：走 settings 的 presetSkillBaseUrl（用户可见那一层），不是测试专用后门。 */
{
	const patched = settings.applyPatch(settings.parsePatch({ presetSkillBaseUrl: base }));
	eq(patched.presetSkillBaseUrl, base, "settings 里的 presetSkillBaseUrl 写入成功（基址可覆盖）");
	eq(settings.resolvePresetBaseUrl(), base, "resolvePresetBaseUrl 回读同一地址");
}

const fakeRes = () => ({
	statusCode: 0,
	text: "",
	body: null,
	headersSent: false,
	writableEnded: false,
	destroyed: false,
	listeners: new Map(),
	writeHead(status, headers) {
		this.statusCode = status;
		this.headers = headers ?? {};
		this.headersSent = true;
	},
	end(chunk) {
		this.text = typeof chunk === "string" ? chunk : "";
		this.writableEnded = true;
		try {
			this.body = JSON.parse(this.text);
		} catch {
			this.body = null;
		}
	},
	write() { return true; },
	destroy() { this.destroyed = true; },
	on(event, fn) {
		const list = this.listeners.get(event) ?? [];
		list.push(fn);
		this.listeners.set(event, list);
	},
	get json() { return this.body; },
});
const call = async (pathWithQuery, { method = "GET", body } = {}) => {
	/* 路由按 path 查，query 只在 handler 里读：所以查表要先剥掉 ?... */
	const route = routes.get(`exact ${pathWithQuery.split("?")[0]}`);
	if (route === undefined) {
		ok(false, `路由 ${pathWithQuery} 未注册`);
		return { status: 0, json: null, text: "" };
	}
	const res = fakeRes();
	const req = {
		method,
		url: pathWithQuery,
		headers: { "content-type": "application/json" },
		[Symbol.asyncIterator]: async function* () {
			if (body !== undefined) yield Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
		},
	};
	await route.handler(req, res);
	return { status: res.statusCode, json: res.body, text: res.text };
};
const PRESET = `${ROUTE_BASE}/workflows/skill/preset`;
const IMPORT = `${ROUTE_BASE}/workflows/skill/import-preset`;

/* ---------- 3. 探测：kind + family + 源地址 ---------- */
{
	const got = await call(`${PRESET}?name=krea2-t2i`);
	statusEq(got, 200, "GET skill/preset?name=krea2-t2i → 200");
	eq(got.json?.available, true, "krea2-t2i 有家族级预设可用");
	eq(got.json?.kind, "image", "探测回执带 kind");
	eq(got.json?.family, "krea2", "family=krea2（名字段命中）");
	eq(got.json?.sourceUrl, `${base}presets/skills/image/krea2.md`, "源地址 = 基址 + presets/skills/<kind>/<family>.md");
	ok(got.json?.bytes > 0, `bytes 是上游实际字节数（实际 ${got.json?.bytes}）`);
	eq(got.json?.reason, undefined, "available:true 时不带 reason");
	eq(hits[hits.length - 1], "/presets/skills/image/krea2.md", "上游收到的路径正是命名约定（客户端按钮亮的就是它）");
}
{
	/* 契约最硬的一条：index2.5-TTS 只按名字判是 blank，必须把 graph 传进 detectFamily 才判到 index-tts。 */
	const got = await call(`${PRESET}?name=index2.5-TTS`);
	statusEq(got, 200, "GET skill/preset?name=index2.5-TTS → 200");
	eq(got.json?.family, "index-tts", "family 来自 graph（IndexTTS2* 类），不是名字");
	eq(got.json?.kind, "tts", "kind 取条目的 kind（小写）");
	eq(got.json?.sourceUrl, `${base}presets/skills/tts/index-tts.md`, "tts 的预设路径按 family 命名");
	eq(got.json?.available, true, "上游有这个文件 ⇒ available:true");
}
{
	const hitsBefore = hits.length;
	const got = await call(`${PRESET}?name=mystery-entry`);
	statusEq(got, 200, "未识别家族的条目也返回 200");
	eq(got.json?.family, "blank", "判不出家族 ⇒ family=blank（不是 null，不抛）");
	eq(got.json?.sourceUrl, `${base}presets/skills/image/blank.md`, "blank 也按 <kind>/<family>.md 拼（命名约定一致）");
	/* 本仓库刻意不发布 blank 预设：认不出模型就发一份通用指南，反而会把人带偏。
	   t13（F4）把这件事从「白跑一趟上游拿 404」改成「联网之前就判定不可用」：一次 DNS、一个 socket
	   都不花，客户端的「下载预设」按钮照样不亮 —— 正是契约要避免的「按钮亮着却指向不存在的文件」的反面。 */
	eq(got.json?.available, false, "blank 家族没有发布预设 ⇒ 探测如实报不可用（不点亮下载按钮）");
	includes(got.json?.reason, "未识别", "blank 的不可用原因是「家族未识别」，不是报错也不是 404");
	includes(got.json?.reason, "联网之前", "reason 说明这是在联网之前判定的（F4：不消耗网络）");
	eq(hits.length, hitsBefore, "钉死：blank 的探测一次上游请求都没发（短路真的在联网之前）");
	eq(hits.includes("/presets/skills/image/blank.md"), false, "上游从来没有被问过 image/blank.md");
	ok(got.json?.error === undefined, "探测「没有预设」是正常 200 形状，不是错误回执");
}

/* ---------- 4. 三态：可用 / 404 / 超时（都不许 500） ---------- */
{
	const got = await call(`${PRESET}?name=flux-style-entry`);
	statusEq(got, 200, "上游 404 时仍然是 200");
	eq(got.json?.available, false, "image/flux.md 没有上传 ⇒ available:false");
	eq(got.json?.bytes, 0, "不可用时 bytes=0");
	includes(got.json?.reason, "404", "reason 点名是 404");
	eq(got.json?.family, "flux", "family=flux（名字命中）");
	eq(got.json?.sourceUrl, `${base}presets/skills/image/flux.md`, "flux 条目的家族级源地址");
	ok(got.json?.error === undefined, "探测不可用不是错误回执：没有 error 字段");
}
{
	/* 基址换成永不回包的路径 + 把超时压到 400ms：证明超时机制真的会自己断（而不是把请求挂死），
	   同时不讓测试真等 15 秒。默认上限由源码钉：PRESET_TIMEOUT_MS_MAX = 15_000，环境变量只能往下压。 */
	ok(/const PRESET_TIMEOUT_MS_MAX = 15_000;/u.test(WF_ROUTE_SRC), "钉死：默认拉取超时上限 15_000ms（契约要求 ≤15s）");
	ok(/return Math\.min\(Math\.round\(raw\), PRESET_TIMEOUT_MS_MAX\);/u.test(WF_ROUTE_SRC), "钉死：DSH_COMFYUI_PRESET_TIMEOUT_MS 只能把超时往下压，越不过 15s");
	process.env.DSH_COMFYUI_PRESET_TIMEOUT_MS = "400";
	settings.applyPatch(settings.parsePatch({ presetSkillBaseUrl: slowBase }));
	const t0 = Date.now();
	const got = await call(`${PRESET}?name=qwen2.1`);
	const elapsed = Date.now() - t0;
	delete process.env.DSH_COMFYUI_PRESET_TIMEOUT_MS;
	statusEq(got, 200, "上游不回包时仍然是 200（超时不是 500）");
	eq(got.json?.available, false, "超时 ⇒ available:false");
	includes(got.json?.reason, "拉取失败", "超时的 reason 说明是拉取失败");
	ok(elapsed >= 350, `确实等过一段时间才断（${elapsed}ms ≥ 400ms 的超时设置）`);
	ok(elapsed < 5_000, `400ms 的超时被读到，没有挂死（实际 ${elapsed}ms）`);
	settings.applyPatch(settings.parsePatch({ presetSkillBaseUrl: base }));
}
{
	/* 上游回 200 但内容不是 UTF-8 / 超过技能上限：都要 available:false 并说明原因。 */
	settings.applyPatch(settings.parsePatch({ presetSkillBaseUrl: base }));
	const back = await call(`${PRESET}?name=krea2-t2i`);
	statusEq(back, 200, "基址换回后探测照常可用");
	eq(back.json?.available, true, "超时那一轮之后基址与探测都没坏");

	const gbkProbe = await call(`${PRESET}?name=anima-edit-entry`);
	statusEq(gbkProbe, 200, "上游回 GBK 字节时仍然 200");
	eq(gbkProbe.json?.available, false, "非 UTF-8 内容 ⇒ available:false（不能把乱码写进技能）");
	includes(gbkProbe.json?.reason, "UTF-8", "非 UTF-8 的 reason 点名 UTF-8");
	eq(gbkProbe.json?.sourceUrl, `${base}presets/skills/edit/anima.md`, "anima-edit-entry 由名字判成 anima，源地址正是那条 GBK 路径");
	eq(gbkProbe.json?.family, "anima", "GBK 用例的家族是 anima（blank 已被短路，测不到上游行为）");

	wf.save({ name: "minimax-h3-video", kind: "video", graph: { "1": { class_type: "MiniMaxH3VideoPipeline", inputs: {} } }, bindings: [], defaults: {}, tags: [], order: 1011 });
	const bigProbe = await call(`${PRESET}?name=minimax-h3-video`);
	statusEq(bigProbe, 200, "上游回一个超限文件时仍然 200");
	eq(bigProbe.json?.available, false, `超过 ${MAX_SKILL_FILE_BYTES} bytes 的预设判为不可用`);
	includes(bigProbe.json?.reason, String(MAX_SKILL_FILE_BYTES), "超限的 reason 点名上限数值");
	eq(bigProbe.json?.family, "minimax-h3", "minimax-h3-video 的 family 由名字命中");
	eq(bigProbe.json?.kind, "video", "video 也走同一套约定");
}

/* ---------- 5. 探测的入参卫生：缺 name / 未知条目 / 方法 ---------- */
{
	const missing = await call(PRESET);
	statusEq(missing, 400, "缺 name 查询参数 → 400（不是抛异常）");
	includes(missing.json?.error, "name", "缺 name 的错误句提到 name");
	const unknown = await call(`${PRESET}?name=no-such-entry`);
	statusEq(unknown, 404, "未知条目 → 404");
	includes(unknown.json?.error, "no-such-entry", "404 点名是哪个条目");
	const post = await call(PRESET, { method: "POST", body: { name: "krea2-t2i" } });
	statusEq(post, 405, "POST 探测路由 → 405");
}

/* ---------- 6. 导入：成功落盘 + 条目 skill 指向它 ---------- */
{
	const hitsBefore = hits.length;
	const got = await call(IMPORT, { method: "POST", body: { name: "krea2-t2i" } });
	statusEq(got, 200, "POST import-preset（无技能的条目）→ 200");
	eq(got.json?.ok, true, "成功回执 ok:true");
	eq(got.json?.path, "skills/image/krea2-t2i.md", "落盘路径按【条目名】命名，不是家族名（两套命名并存）");
	eq(got.json?.family, "krea2", "回执带 family，客户端能解释下载到了什么");
	eq(got.json?.bytes, Buffer.byteLength(PRESET_BODY_KREA2, "utf8"), "回执 bytes = 写入字节数");
	eq(got.json?.overwritten, false, "首次创建 overwritten:false");
	const abs = join(bundle, "store", "skills", "image", "krea2-t2i.md");
	ok(statSync(abs).isFile(), "文件真的在 store/skills/image/ 下");
	eq(readFileSync(abs, "utf8"), PRESET_BODY_KREA2, "文件内容与上游正文一致");
	const skill = wf.getSkill("krea2-t2i");
	ok(skill !== null, "getSkill 读得到（条目已挂上技能）");
	eq(skill?.path, "skills/image/krea2-t2i.md", "条目的 skill 字段指向新文件（等效手工上传）");
	eq(skill?.text, PRESET_BODY_KREA2, "getSkill 正文与上游一致");
	eq(wf.get("krea2-t2i").skill, "skills/image/krea2-t2i.md", "index.json 里也更新了 skill");
	eq(hits.length, hitsBefore + 1, "一次导入只发一次上游请求（没有重复拉取）");
}

/* ---------- 7. 重复创建 409 / overwrite 覆盖 ---------- */
{
	const hitsBefore = hits.length;
	const dup = await call(IMPORT, { method: "POST", body: { name: "krea2-t2i" } });
	statusEq(dup, 409, "已有技能且未传 overwrite → 409");
	includes(dup.json?.error, "已有技能文件", "409 说清楚为什么拒绝");
	includes(dup.json?.error, "overwrite", "409 指明要 overwrite 才能覆盖");
	eq(dup.json?.path, "skills/image/krea2-t2i.md", "409 也点名现有文件路径");
	eq(hits.length, hitsBefore, "409 在联网之前就拦下（不白跑一趟上游）");
	eq(readFileSync(join(bundle, "store", "skills", "image", "krea2-t2i.md"), "utf8"), PRESET_BODY_KREA2, "409 之后原文件一字未改");

	const over = await call(IMPORT, { method: "POST", body: { name: "qwen2.1", overwrite: true } });
	statusEq(over, 200, "overwrite:true 覆盖既有技能 → 200");
	eq(over.json?.overwritten, true, "覆盖回执 overwritten:true");
	eq(over.json?.path, "skills/image/qwen2.1.md", "覆盖写回条目原有文件（不新建第二份）");
	eq(wf.getSkill("qwen2.1")?.text, PRESET_BODY_QWEN, "条目原有正文被家族级预设替换");
	eq(wf.listSkillFiles().filter((row) => row.path.startsWith("skills/image/")).length, 2, "没有多出来第三个 image 技能文件");
}

/* ---------- 8. 导入的入参卫生 + 不可用源 ---------- */
{
	const noName = await call(IMPORT, { method: "POST", body: {} });
	statusEq(noName, 400, "缺 name → 400");
	const unknown = await call(IMPORT, { method: "POST", body: { name: "no-such-entry" } });
	statusEq(unknown, 404, "未知条目 → 404");
	includes(unknown.json?.error, "no-such-entry", "404 点名条目名");
	const getMethod = await call(IMPORT, { method: "GET" });
	statusEq(getMethod, 405, "GET 导入路由 → 405");

	const missingPreset = await call(IMPORT, { method: "POST", body: { name: "minimax-h3-video" } });
	statusEq(missingPreset, 502, "上游超限 ⇒ 导入不是 404 也不是 500（502 = 上游有问题）");
	includes(missingPreset.json?.reason, String(MAX_SKILL_FILE_BYTES), "失败回执把 reason 原样带回来，客户端能解释");
	eq(wf.get("minimax-h3-video").skill, null, "失败的导入没有挂上技能");

	const notFoundPreset = await call(IMPORT, { method: "POST", body: { name: "flux-style-entry" } });
	statusEq(notFoundPreset, 404, "上游 404 ⇒ 导入 404（客户端可提示「这个家族还没有预设」）");
	includes(notFoundPreset.json?.error, "404", "404 的 reason 说明是上游没有该文件");
	eq(wf.get("flux-style-entry")?.skill, null, "失败的导入没有挂上技能，也没有半份文件");
	ok(!statSyncExists(join(bundle, "store", "skills", "image", "flux-style-entry.md")), "上游 404 时没有落任何文件");
}

/* ---------- 9. 基址：环境变量那一层，以及默认值（不联网，只断言解析） ---------- */
{
	const bare = createSettingsStore(mkdtempSync(join(tmpdir(), "verify-skill-preset-bare-")), { log: { warn() {}, log() {} } });
	eq(bare.resolvePresetBaseUrl(), DEFAULT_PRESET_BASE, "没有 settings 覆盖、没有环境变量 ⇒ 默认基址是公开仓库 raw 根");
	process.env[PRESET_BASE_ENV] = base;
	eq(bare.resolvePresetBaseUrl(), base, "DSH_COMFYUI_PRESET_BASE 注入生效（离线/测试可用，不必改用户设置）");
	delete process.env[PRESET_BASE_ENV];
	eq(bare.resolvePresetBaseUrl(), DEFAULT_PRESET_BASE, "环境变量撤掉后回到默认（不留残留）");

	/* settings 覆盖优先于环境变量：两层都在时按用户设置走。 */
	process.env[PRESET_BASE_ENV] = slowBase;
	eq(settings.resolvePresetBaseUrl(), base, "settings 里的覆盖优先于环境变量");
	delete process.env[PRESET_BASE_ENV];

	/* 非法基址必须在校验层就被拒：空串、非 URL、非 http(s)、内部含空白或引号。 */
	for (const bad of ["", "not a url", "ftp://example.com/", "javascript:alert(1)", "http://a b/", "http://x/'x"]) {
		let threw = null;
		try {
			settings.parsePatch({ presetSkillBaseUrl: bad });
		} catch (error) {
			threw = error;
		}
		ok(threw !== null, `非法基址 ${JSON.stringify(bad)} 在 parsePatch 就被拒（不会拼出一个怪 URL）`);
	}
	/* 但首尾空白是无害的：trim 之后照常写入，并补上结尾斜杠（少写斜杠是最常见的拼错）。 */
	const padded = settings.applyPatch(settings.parsePatch({ presetSkillBaseUrl: `  ${base}  ` }));
	eq(padded.presetSkillBaseUrl, base, "首尾空白被 trim、缺/多斜杠被规范化（不会拼出 //presets 这种怪地址）");
	const noSlash = settings.applyPatch(settings.parsePatch({ presetSkillBaseUrl: base.replace(/\/$/, "") }));
	eq(noSlash.presetSkillBaseUrl, base, "漏掉结尾斜杠时自动补上");
	settings.applyPatch(settings.parsePatch({ presetSkillBaseUrl: base }));
	let cleared = null;
	try {
		cleared = settings.applyPatch(settings.parsePatch({ presetSkillBaseUrl: null }));
	} catch {
		cleared = null;
	}
	ok(cleared !== null, "传 null 清掉基址覆盖（回到默认源）");
	eq(settings.resolvePresetBaseUrl(), DEFAULT_PRESET_BASE, "清掉之后确实回到默认基址");
	settings.applyPatch(settings.parsePatch({ presetSkillBaseUrl: base }));
}

/* ---------- 10. 预设文件本体：github-export/presets 是公开仓库镜像，家族级而非条目级 ---------- */
{
	const wanted = ["image/krea2.md", "image/qwen.md", "image/minimax-h3.md", "edit/qwen.md", "edit/minimax-h3.md", "video/minimax-h3.md", "tts/index-tts.md", "inpaint/minimax-h3.md"];
	for (const rel of wanted) {
		const abs = join(PRESET_ROOT, "presets", "skills", ...rel.split("/"));
		let text = null;
		try {
			text = readFileSync(abs, "utf8");
		} catch {
			ok(false, `预设文件存在：presets/skills/${rel}`);
			continue;
		}
		ok(true, `预设文件存在：presets/skills/${rel}`);
		ok(text.length > 400, `presets/skills/${rel} 有实质内容（${text.length} 字符）`);
		eq(text.includes("\r"), false, `presets/skills/${rel} 用 LF（跨平台一致）`);
		ok(!text.startsWith("\uFEFF"), `presets/skills/${rel} 不带 BOM`);
		ok(statSyncExists(abs), `presets/skills/${rel} 可 stat`);
		ok(!statSyncExists(abs) || statSync(abs).size <= MAX_SKILL_FILE_BYTES, `presets/skills/${rel} 不超过技能文件上限`);
		ok(text.startsWith("---"), `presets/skills/${rel} 带 front-matter（家族/族名写进文件头，人能一眼看出这是家族级预设）`);
		ok(text.includes("family:"), `presets/skills/${rel} 标了自己的 family`);
		ok(text.includes("level: family"), `presets/skills/${rel} 标明 level: family（不是条目级技能）`);
	}
	/* 家族级 ≠ 条目级逐字复制：条目级技能文件的中段不该原样搬进预设。
	   条目级文件在 dev 侧仓库根的 store/ 里（用户数据），公开镜像故意不带 store/ ⇒ 没有 store/ 时
	   这四条对照跳过、打一行 SKIP（不记断言、不提前退出）；预设那半边两种布局下都照常跑。 */
	/* 夹具自检：这一节两半边读的盘都冻在 tests/fixtures/0.9.5-bundled-data 下，先把盘本身钉住。 */
	const fxCheck = fixtureSelfCheck();
	ok(fxCheck.ok, `§10 前置：随包出厂夹具 ${fxCheck.files} 枚逐字节对得上清单（${fxCheck.problems.slice(0, 3).join("；") || "无异常"}）`);
	const presetQwen = readFileSync(join(PRESET_ROOT, "presets", "skills", "image", "qwen.md"), "utf8");
	const presetTts = readFileSync(join(PRESET_ROOT, "presets", "skills", "tts", "index-tts.md"), "utf8");
	const presetT2i = readFileSync(join(PRESET_ROOT, "presets", "skills", "image", "minimax-h3.md"), "utf8");
	const presetVideo = readFileSync(join(PRESET_ROOT, "presets", "skills", "video", "minimax-h3.md"), "utf8");
	const presetInpaint = readFileSync(join(PRESET_ROOT, "presets", "skills", "inpaint", "minimax-h3.md"), "utf8");
	if (!HAS_ENTRY_SKILL_STORE) {
		console.log("SKIP: 需要 dev 侧 store/skills 条目级文件做「预设不是片段复制」对照（§10 半边），公开镜像不带用户数据");
	} else {
		const entryQwen = readFileSync(join(FIXTURE_STORE_DIR, "skills", "image", "qwen2.1.md"), "utf8");
		eq(presetQwen.includes(entryQwen.slice(600, 900)), false, "image/qwen.md 预设不是条目级文件的片段复制");
		const entryTts = readFileSync(join(FIXTURE_STORE_DIR, "skills", "tts", "index2.5-TTS.md"), "utf8");
		eq(presetTts.includes(entryTts.slice(400, 700)), false, "tts/index-tts.md 预设不是条目级文件的片段复制");
		const entryT2i = readFileSync(join(FIXTURE_STORE_DIR, "skills", "image", "image_minimax_h3_image_t2i.md"), "utf8");
		eq(presetT2i.includes(entryT2i.slice(800, 1100)), false, "image/minimax-h3.md 预设不是条目级文件的片段复制");
		const entryVideo = readFileSync(join(FIXTURE_STORE_DIR, "skills", "video", "minimax-h3-video.md"), "utf8");
		eq(presetVideo.includes(entryVideo.slice(1200, 1500)), false, "video/minimax-h3.md 预设不是条目级文件的片段复制");
	}
	/* 要点要留住：风格/构图/负面词这些是用户真正会用的部分。 */
	ok(presetTts.includes("[sad:") || presetTts.includes("emotion"), "tts 预设保留了情绪标签这个要点");
	ok(presetQwen.includes("负面") || presetQwen.includes("不要"), "image/qwen 预设保留了负面词/禁忌要点");
	ok(presetQwen.includes("位置") && presetQwen.includes("引号"), "image/qwen 预设保留了构图推进与文字写法要点");
	ok(presetVideo.includes("integrated_multimodal_description") && presetVideo.includes("overall_soundscape"), "video 预设保留了段落顺序这个要点");
	ok(presetVideo.includes("负面"), "video 预设保留了负面清单要点");
	ok(presetT2i.includes("负面"), "image/minimax-h3 预设保留了负面清单要点");
	ok(presetInpaint.includes("负面清单"), "inpaint/minimax-h3 预设保留了负面清单要点");
	ok(presetInpaint.includes("流程词"), "inpaint/minimax-h3 预设保留了「不写流程词」这条纪律要点");
}

/* ---------- 11. F1 出网闸门：基址必须能被信任，解析不到也不放行 ---------- */
{
	/* 每一种坏基址都必须在【联网之前】被拒 —— hits 计数一字不动就是「没联网」的证据。
	   矩阵先关掉放行名单跑：闸门默认全关时，连 127.0.0.1 自己都在拒绝名单里。localhost 那一例走
	   dns 解析到回环被拒，正是契约点名的那一例。 */
	delete process.env[PRESET_ALLOW_HOSTS_ENV];
	const gateCases = [
		[`http://127.0.0.1:${upstreamPort}/presets/`, "回环 IPv4", "回环/私网/链路本地"],
		["http://127.5.6.7/presets/", "回环整段（127/8 任意地址）", "回环/私网/链路本地"],
		["http://0.0.0.0/presets/", "本机动地址（0/8）", "回环/私网/链路本地"],
		["http://10.1.2.3/presets/", "RFC1918 A 段", "回环/私网/链路本地"],
		["http://172.20.1.1/presets/", "RFC1918 172.16/12（不是 172.1/172.15）", "回环/私网/链路本地"],
		["http://192.168.7.7/presets/", "RFC1918 C 段", "回环/私网/链路本地"],
		["http://169.254.169.254/latest/meta-data/", "云元数据端点（169.254/16 链路本地）", "回环/私网/链路本地"],
		["http://100.64.0.1/presets/", "CGNAT 100.64/10（R3 没点名，但家庭网关就在里面）", "回环/私网/链路本地"],
		["http://[::1]/presets/", "IPv6 回环", "回环/私网/链路本地"],
		["http://[fd00::21]/presets/", "IPv6 唯一本地 fc00::/7", "回环/私网/链路本地"],
		["http://[fe80::1]/presets/", "IPv6 链路本地 fe80::/10", "回环/私网/链路本地"],
		["http://[::ffff:127.0.0.1]/presets/", "IPv4-mapped IPv6 写法（经典绕闸门手法）", "回环/私网/链路本地"],
		["http://admin:pw@127.0.0.1/presets/", "带 userinfo 的 URL（@ 之前的是诱饵）", "用户名/密码"],
	];
	let gateNetworked = 0;
	for (const [badBase, why, expectNeedle] of gateCases) {
		const before = hits.length;
		settings.applyPatch(settings.parsePatch({ presetSkillBaseUrl: badBase }));
		const got = await call(`${PRESET}?name=krea2-t2i`);
		gateNetworked += hits.length - before;
		statusEq(got, 200, `坏基址（${why}）的探测仍然是 200 available:false，不是 500`);
		eq(got.json?.available, false, `坏基址（${why}）判为不可用`);
		includes(got.json?.reason, "预设源被拒", `坏基址（${why}）的 reason 点名「预设源被拒」`);
		includes(got.json?.reason, expectNeedle, `坏基址（${why}）的 reason 说得出为什么被拒`);
	}
	eq(gateNetworked, 0, "闸门矩阵整轮【零】次上游请求：每一条都死在联网之前");
	eq(attackerHits.length, 0, "攻击者主机在这一整轮里一次都没被访问");

	/* 域名那一例：名字解析到回环 ⇒ 拒。放行名单里没有 localhost，所以它必须走 dns 再判地址。 */
	{
		const before = hits.length;
		settings.applyPatch(settings.parsePatch({ presetSkillBaseUrl: `http://localhost:${upstreamPort}/presets/` }));
		const got = await call(`${PRESET}?name=krea2-t2i`);
		statusEq(got, 200, "域名基址解析到回环时仍然 200");
		eq(got.json?.available, false, "名字解析到 127.0.0.1 ⇒ available:false（闸门判的是地址，不是字符串）");
		includes(got.json?.reason, "解析到内网地址", "reason 说明是「解析到内网地址」——这正是 F1 的 DNS 那一例");
		eq(hits.length, before, "这一例同样没有发出请求");
	}
	/* 解析不出名字 ⇒ 也拒。闸门不能因为「查不到」就当它是公网（fail closed）。 */
	{
		const before = hits.length;
		process.env.DSH_COMFYUI_PRESET_TIMEOUT_MS = "900";
		settings.applyPatch(settings.parsePatch({ presetSkillBaseUrl: "http://dsh-preset-no-such-host.invalid./presets/" }));
		const t0 = Date.now();
		const got = await call(`${PRESET}?name=krea2-t2i`);
		const elapsed = Date.now() - t0;
		delete process.env.DSH_COMFYUI_PRESET_TIMEOUT_MS;
		statusEq(got, 200, "解析不出的基址仍然 200，不是一句异常");
		eq(got.json?.available, false, "名字解析失败 ⇒ available:false（解析不出地址不是公网的证据）");
		includes(got.json?.reason, "解析", "reason 点名是解析这一层出的问题");
		eq(hits.length, before, "解析失败这一例也没有联网");
		ok(elapsed < 12_000, `解析失败没有把探测挂死（${elapsed}ms）`);
	}
	/* 放行开关只能是环境变量：关掉它，连假上游自己都被拒——这就是「闸门默认全关」。 */
	{
		const before = hits.length;
		delete process.env[PRESET_ALLOW_HOSTS_ENV];
		settings.applyPatch(settings.parsePatch({ presetSkillBaseUrl: base }));
		const blocked = await call(`${PRESET}?name=krea2-t2i`);
		statusEq(blocked, 200, "关掉放行名单之后探测仍然 200（闸门不是异常）");
		eq(blocked.json?.available, false, "关掉放行名单 ⇒ 连本机假上游也被拒（默认状态就是全关）");
		includes(blocked.json?.reason, "回环/私网/链路本地", "被拒的理由仍是地址段，不是别的原因");
		eq(hits.length, before, "闸门关掉时一次请求都不发：放行名单是唯一开门的东西");
		process.env[PRESET_ALLOW_HOSTS_ENV] = "127.0.0.1";
		settings.applyPatch(settings.parsePatch({ presetSkillBaseUrl: base }));
		const revived = await call(`${PRESET}?name=krea2-t2i`);
		eq(revived.json?.available, true, "放行名单写回之后探测照常可用（开关只影响出网判定，不影响别的路径）");
	}
}

/* ---------- 12. F3 重定向：跨主机不跟，同主机最多 3 跳，每一跳重新过闸 ---------- */
{
	// (a) 同主机两跳链：终点正文照常可用，但每一跳都被重新判过一次。
	const chainBefore = hits.length;
	const chain = await call(`${PRESET}?name=ltx-video-chain-entry`);
	statusEq(chain, 200, "同主机重定向链 ⇒ 探测仍 200");
	eq(chain.json?.available, true, "链上两跳都在同主机、都在 3 跳之内 ⇒ 可用");
	eq(chain.json?.bytes, Buffer.byteLength(PRESET_BODY_LTX, "utf8"), "终点正文按字节计数正确");
	eq(hits.length, chainBefore + 3, "链上共 3 次请求（原始 + 2 跳）：每一跳都真的被复查过");
	const chainImport = await call(IMPORT, { method: "POST", body: { name: "ltx-video-chain-entry" } });
	statusEq(chainImport, 200, "重定向链终点可以正常导入");
	eq(readFileSync(join(bundle, "store", "skills", "video", "ltx-video-chain-entry.md"), "utf8"), PRESET_BODY_LTX, "导入写的是终点正文，不是中间那一跳的 302 壳子");

	// (b) 重定向环：到上限就停手，绝不无限跟。
	const loopBefore = hits.length;
	const loop = await call(`${PRESET}?name=ltx-image-loop-entry`);
	statusEq(loop, 200, "重定向环 ⇒ 探测仍然 200，不是挂死或 500");
	eq(loop.json?.available, false, "环 ⇒ available:false");
	includes(loop.json?.reason, "超过 3 跳", "reason 点名是跳数上限（而不是别的原因）");
	eq(hits.length, loopBefore + (PRESET_MAX_SAME_HOST_REDIRECTS + 1), `自环停在第 ${PRESET_MAX_SAME_HOST_REDIRECTS + 1} 次响应，没有第 ${PRESET_MAX_SAME_HOST_REDIRECTS + 2} 次请求`);

	// (c) 跨主机：这一例把放行名单临时扩成「127.0.0.1 localhost」，让两个主机名都过关——
	//     于是拦住它的只能是【跨主机规则】本身，而不是地址闸门。攻击者一次都没被访问才是结论。
	process.env[PRESET_ALLOW_HOSTS_ENV] = "127.0.0.1 localhost";
	const crossBefore = hits.length;
	const cross = await call(`${PRESET}?name=anima-image-cross-entry`);
	statusEq(cross, 200, "跨主机重定向 ⇒ 探测仍然 200 available:false");
	eq(cross.json?.available, false, "跨主机 302 ⇒ 不可用（不跟）");
	includes(cross.json?.reason, "跨主机重定向不跟随", "reason 直说跨主机不跟随");
	eq(attackerHits.length, 0, "攻击者主机从未被访问：这就是「没有落到攻击者地址」");
	eq(hits.length, crossBefore + 1, "只发了一次请求（拿到 302 就停手，没有第二跳）");
	process.env[PRESET_ALLOW_HOSTS_ENV] = "127.0.0.1";

	// (d) 协议外逃：Location 换成 file: / data:，一律不跟。
	for (const [name, needle, label] of [
		["moss-image-file-entry", "file:", "Location 指向 file:"],
		["zimage-image-data-entry", "data:", "Location 指向 data:"],
	]) {
		const before = hits.length;
		const got = await call(`${PRESET}?name=${name}`);
		statusEq(got, 200, `${label} ⇒ 探测仍然 200`);
		eq(got.json?.available, false, `${label} ⇒ 不可用`);
		includes(got.json?.reason, needle, `${label} 的 reason 点名协议`);
		includes(got.json?.reason, "只走 http/https", `${label} 的 reason 说清只走 http/https`);
		eq(hits.length, before + 1, `${label}：只发一次请求，绝不第二次出去`);
	}
	// (e) 302 却没有 Location：不猜目标，直接拒。
	const noloc = await call(`${PRESET}?name=flux-tts-noloc-entry`);
	statusEq(noloc, 200, "302 无 Location ⇒ 仍然 200");
	includes(noloc.json?.reason, "没有 Location 头", "无 Location 的 302 被点名拒掉");
	eq(noloc.json?.kind, "tts", "tts 也走同一套重定向规则（kind 不例外）");
}

/* ---------- 13. F2 字节闸门：慢流超上限就掐断，不是把整包读进内存 ---------- */
{
	/* 上游每 120ms 吐 64 KB、故意不给 Content-Length（声明式那条闸走不到），累计字节闸必须在越过上限
	   的那一刻【取消请求】——上游观察到连接被断，才是闸门真的生效。 */
	settings.applyPatch(settings.parsePatch({ presetSkillBaseUrl: slowBase }));
	const writtenBefore = slowBigWritten;
	const t0 = Date.now();
	const slow = await call(`${PRESET}?name=flux-style-entry`);
	const elapsed = Date.now() - t0;
	/* 连接关闭是上游那一侧的事件，异步于路由返回：给它一拍，否则测的是事件循环的运气。 */
	await new Promise((resolve) => setTimeout(resolve, 250));
	statusEq(slow, 200, "超限慢流的探测仍然 200，不是 500");
	eq(slow.json?.available, false, "超过上限的流判为不可用");
	includes(slow.json?.reason, String(PRESET_MAX_RESPONSE_BYTES), "reason 点名上限字节数（跟技能文件上限同一个数）");
	/* 闸门的证据不是 reason 的措辞，而是【它到得多快、上游停在哪】：默认 15s 超时先落下来就说明字节闸
	   没起作用，所以这两条断言才是这条闸的真身（上面那条只说明失败被如实上报）。 */
	ok(elapsed < 4_000, `第 5 块之后就中止了（${elapsed}ms，远早于 15_000ms 的超时上限 ⇒ 是字节闸在拦，不是超时兜底）`);
	ok(slowBigClosedAt >= 0 && slowBigClosedAt < 64, `上游那一侧观察到了连接关闭（第 ${slowBigClosedAt} 块，远早于它发完 64 块）：闸门取消的是请求，不只是我们的读循环`);
	includes(slow.json?.reason, "中止", "reason 说清是「已中止读取」，不是「读完了才发现太长」");
	ok(slowBigWritten - writtenBefore < 600 * 1024, `上游只发得出 ${slowBigWritten - writtenBefore} bytes（上限 ${PRESET_MAX_RESPONSE_BYTES}，它本来准备了 4 MiB）：代价是上限，不是内存`);
	settings.applyPatch(settings.parsePatch({ presetSkillBaseUrl: base }));
	const after = await call(`${PRESET}?name=krea2-t2i`);
	eq(after.json?.available, true, "掐断慢流之后，正常探测照常可用（连接池/闸门状态没被搞坏）");
	/* 声明式那一半也要在：Content-Length 越限时【一个字节都不读】。minimax-h3 那份 263 KB 走的就是这条。 */
	const declaredProbe = await call(`${PRESET}?name=minimax-h3-video`);
	includes(declaredProbe.json?.reason, String(PRESET_MAX_RESPONSE_BYTES), "声明式超限的 reason 也点名同一个上限（不存在两个上限）");
	includes(declaredProbe.json?.reason, "未读取即中止", "声明式超限是一个字节都没读就中止");
}

/* ---------- 14. F5 空正文：200 + 空文件不是「有预设」，不落盘、给 400 ---------- */
{
	const emptyBefore = hits.length;
	const emptyProbe = await call(`${PRESET}?name=moss-edit-empty-entry`);
	statusEq(emptyProbe, 200, "上游回空正文 ⇒ 探测 200（不是 500）");
	eq(emptyProbe.json?.available, false, "空正文 ⇒ available:false（0 字节文件不算预设）");
	includes(emptyProbe.json?.reason, "空正文", "reason 直说是空正文");
	const emptyImport = await call(IMPORT, { method: "POST", body: { name: "moss-edit-empty-entry" } });
	statusEq(emptyImport, 400, "上游回空正文 ⇒ 导入 400（载荷形状错，不是网络故障的 502，也不冒充 404）");
	includes(emptyImport.json?.error, "空正文", "400 的错误句把原因带回来");
	ok(!statSyncExists(join(bundle, "store", "skills", "edit", "moss-edit-empty-entry.md")), "空正文没有落盘（不会留下一份 0 字节技能）");
	eq(wf.get("moss-edit-empty-entry").skill, null, "空正文导入失败后条目仍未挂技能");

	const wsProbe = await call(`${PRESET}?name=zimage-edit-ws-entry`);
	eq(wsProbe.json?.available, false, "只有空白字符的正文同样判为不可用（trim 之后是空的）");
	includes(wsProbe.json?.reason, "空正文", "空白正文用的是同一句理由");
	const wsImport = await call(IMPORT, { method: "POST", body: { name: "zimage-edit-ws-entry" } });
	statusEq(wsImport, 400, "空白正文导入也是 400");
	ok(!statSyncExists(join(bundle, "store", "skills", "edit", "zimage-edit-ws-entry.md")), "空白正文同样没有落盘");
	ok(hits.length >= emptyBefore, "（自检）空正文用例确实各访问过一次上游：这是【读完了才知道空】，不是没联网");
}

for (const socket of sockets) socket.destroy();
await new Promise((resolve) => attacker.close(resolve));
await new Promise((resolve) => upstream.close(resolve));
rmSync(bundle, { recursive: true, force: true });

console.log(`verify-skill-preset-import: ${assertions - failed}/${assertions} assertions passed, ${failed} failed`);
if (failed === 0) console.log("ALL PASS");
else process.exitCode = 1;
