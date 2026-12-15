/* verify-0.9.5-interrupt.mjs — 0.9.5 t3（#11 L1 定向打断 + 打断/超时两条路的文案分工）
 *
 * 老写法（0.9.4 及之前）：trackPrompt 的 abort 监听里 `void apiJson(baseUrl, "/interrupt", { method: "POST" })`
 * —— 不带任何 body。本机一手源码已核实（D:\ComfyUI_windows_portable\ComfyUI = 0.46.0，
 * git describe v0.46.0-46-gda8bd08e4）：不给 prompt_id 就是【无条件全局打断】，会停下队列里别人的作业；
 * 用户在一台共享 / 挂着别的长作业的 ComfyUI 上取消自己那一发，代价是别人的作业也停了。
 *
 * 本版只做 L1（队长裁定，写死在此）：请求体恰为 { "prompt_id": <本次 promptId> } —— 0.46.0
 * server.py:1262-1292 收到 prompt_id 时只在「这一发正在跑」才打断。L2 归属闸不做；
 * 更强的把手 POST /api/jobs/<job_id>/cancel（server.py:1063，_cancel_job_by_id:1036-1061 走
 * interrupt_if_running，原子、且能把还没开跑的作业出队）是 v0.26.0+ 才有的端点 ⇒ 本版只在注释里记账，不实现。
 * 也正因为两条分支最终调的是同一个【非原子】进程级标志 nodes.interrupt_processing()
 * （model_management.py:2227-2251；execution.py:1406-1423 那个原子版本另有人在写），「定向」只是服务器
 * 替你查了一眼 running 集合 ⇒ 取消文案与超时回执都不写「已经替你把它停了」这种话（§H 钉着）。
 *
 * 五段（全离线：一台自己起的假 ComfyUI 回环，把每条请求的 method / path / 原始 body / content-type 都记下来
 * ⇒ 判据打的是【请求体与请求序列】，不是数一下端点出现几次）：
 *   §A 源码钉：全仓带引号的调用点恰 1 处、只在 lib/runtime.js；那一处的 body 就是 prompt_id；
 *      L2 / /api/jobs 没有偷偷变成调用点（只在注释里记账）；注释留下了本机一手证据与竞态口径。
 *   §B 定向 body（§E.4 判据 1）：用户取消 ⇒ 恰一次打断请求，体恰为 {"prompt_id":"<本次那枚>"}；
 *      取消不是超时 ⇒ 不吃观察尾窗、不收产物。
 *   §C 超时路径不发打断（§E.4 判据 4）：假时钟跑到尾窗耗尽 ⇒ 整个序列里没有那条请求，错误文案里有 promptId。
 *   §D 错误映射分工（§E.4 判据 5）：自己发起的停止 → "aborted" →（attempt 循环）canceled /「ComfyUI job canceled」，
 *      不读成 ComfyUI execution failed；别人打断的（history 里 status_str:"error" + execution_interrupted）
 *      仍然如实读成 execution failed。
 *   §E 已 aborted 的 signal ⇒ 一条打断都不发（abort 前就取消的作业不该去戳服务器）。
 *   §F 连续两次取消各带自己的 promptId（不串上一发的旧 id）。
 *   §G §E.4 判据 6（真机日志不出现插件发起的 `Global interrupt (no prompt_id specified)`）离线落不了 ⇒ 如实 NOTE。
 *   §H 文案纪律：取消与超时都不承诺「已经停了」。
 *
 * 套件自身的 needle 纪律：本文件【不写】那枚带引号的端点字面量（拼出来），
 * 否则「全仓 `"/interrupt"` 恰 1 次」这条判据会被判据文件自己污染。
 *
 * 负控怎么重跑（复验照做，别只看绿）：
 *   m1 把 lib/runtime.js:4539-4543 的 body / headers 两行删掉（退回 0.9.4 的全局打断）
 *      ⇒ §A 的 body 正则红、§B 两条红（请求体是空的）、§F 两条红。
 *   m2 把 onAbort 从 trackPrompt 的调用点摘掉（lib/runtime.js:4538）
 *      ⇒ §B「恰一次打断请求」红、§F 全红；stream-safety §9 的 onAbort 计数钉同时红。
 *   m3 在 submitAndTrack 的超时路径里补一句打断（把 onAbort 也用在超时分支）
 *      ⇒ §C「序列里没有打断请求」当场红。
 *   三步都只在 tmp/ 的隔离副本里做，本仓产品码一个字都不许动；副本跑完删掉。
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { createSettingsStore } from "../lib/settings.js";
import { JOB_TAIL_STAGE_TEXT, busJobAttribution, setSettingsStore, submitAndTrack } from "../lib/runtime.js";

let checks = 0;
let failed = 0;
const fails = [];
const ok = (cond, what, note) => {
	checks += 1;
	if (cond !== true) {
		failed += 1;
		fails.push(what);
		console.error(`FAIL: ${what}${note ? ` —— ${note}` : ""}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const has = (haystack, needle, what) => ok(String(haystack).includes(needle), `${what} —— 应在「${needle}」处命中`, `实得「${String(haystack).slice(0, 300)}」`);
const countOf = (hay, needle) => hay.split(needle).length - 1;

/* 端点字面量【拼出来】：判据文件自己不能成为「全仓那一枚」的第二处出现（套件头写了这条纪律）。 */
const INTERRUPT_PATH = "/" + "interrupt";
const INTERRUPT_QUOTED = '"' + INTERRUPT_PATH + '"';

/* ---------------------------------------------------------------- §A 源码钉 */
{
	/* 产品码范围：index.js + lib/ 下所有 .js（不含 client/、tests/、docs/）。 */
	const productFiles = [];
	const walk = (dir) => {
		for (const ent of readdirSync(dir, { withFileTypes: true })) {
			const p = joinPath(dir, ent.name);
			if (ent.isDirectory()) walk(p);
			else if (ent.name.endsWith(".js")) productFiles.push(p);
		}
	};
	walk(joinPath(import.meta.dirname, "..", "lib"));
	const sources = new Map();
	for (const f of productFiles) sources.set(f.replace(/\\/g, "/"), readFileSync(f, "utf8"));
	sources.set("index.js", readFileSync(new URL("../index.js", import.meta.url), "utf8"));

	const quotedHits = [...sources.entries()].filter(([, src]) => countOf(src, INTERRUPT_QUOTED) > 0);
	let quotedTotal = 0;
	for (const [, src] of sources) quotedTotal += countOf(src, INTERRUPT_QUOTED);
	eq(quotedTotal, 1, `#11 全仓产品码里带引号的 ${INTERRUPT_QUOTED} 出现次数恰 1（打断只有一条路：没有第二处、也没有「超时也打断」的第二个调用点）`, `命中文件 ${quotedHits.map(([f, ]) => f).join(", ")}`);
	eq(quotedHits.length, 1, "#11 那一枚只在一个文件里");
	eq(quotedHits[0]?.[0].replace(/\\/g, "/").split("/").pop(), "runtime.js", "#11 那一枚就在 lib/runtime.js（别的模块不自己发打断）");

	const filesNamingIt = [...sources.entries()].filter(([, src]) => countOf(src, INTERRUPT_PATH) > 0).map(([f]) => f.split("/").pop());
	eqJson([...new Set(filesNamingIt)], ["runtime.js"], `#11 产品码里提到裸 ${INTERRUPT_PATH} 的文件只有 lib/runtime.js（别的模块不去碰打断，注释也只留在这条路上）`, `实得 ${filesNamingIt.join(", ")}`);

	const rt = sources.get([...sources.keys()].find((k) => k.endsWith("lib/runtime.js")));
	/* 那一处调用点必须【带着 body】—— 0.9.4 的形态（只有 method）必须消失。 */
	const directed = new RegExp(`apiJson\\(baseUrl,\\s*${INTERRUPT_QUOTED.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*,\\s*\\{[\\s\\S]{0,400}?body:\\s*JSON\\.stringify\\(\\{\\s*prompt_id:\\s*promptId\\s*\\}\\)`, "g");
	eq([...rt.matchAll(directed)].length, 1, `#11 那一处调用的请求体就是 { prompt_id: promptId }（L1 定向；0.9.4 的无 body 形态已不在）`);
	eq(countOf(rt, "body: JSON.stringify({ prompt_id: promptId }),"), 1, "#11 定向 body 只写一处（别处再写一份就会分叉）");
	eq(countOf(rt, "onAbort?.();"), 1, "#11 打断仍然只在 abort 监听里发一次（tests/verify-stream-safety.mjs §9 的 onAbort 计数钉同源）");
	/* L2 归属闸不做；/api/jobs/<id>/cancel 只记账、不变成调用点。 */
	eq([...rt.matchAll(/apiJson\([^)]*\/api\/jobs/g)].length, 0, "#11 更强的 cancel 端点【没有】变成调用点（本版只 L1，v0.26.0+ 的端点归注释记账）");
	eq([...rt.matchAll(/(apiJson|fetch)\([^)]*"\/queue/g)].length, 0, "#11 没有偷偷去戳 /queue（L2 归属闸不做，插件仍然只看自己的 /history）");
	has(rt, INTERRUPT_PATH, "#11 注释里留着这条端点（本机一手证据就在下面几行）");
	has(rt, "server.py:1262-1292", "#11 注释钉住本机一手证据（0.46.0 的 prompt_id 分支）");
	has(rt, "interrupt_processing", "#11 注释钉住两条分支调的是同一个标志 nodes.interrupt_processing()");
	has(rt, "非原子", "#11 注释钉住这个标志【非原子】⇒「定向」只是服务器替你查了一眼 running 集合，不保证停下的只是这一发");
	has(rt, "_cancel_job_by_id", "#11 更强的把手（POST /api/jobs/<id>/cancel）已在注释里记账，等版本门");
	/* 这枚判据打的是「有没有哪条 throw 用它」，不是「源码里有没有这五个字」：
	   runtime.js 的注释（§E.4 判据 5 的说明段）本来就要引用这句话才能解释为什么【故意】不实现它。 */
	eq([...rt.matchAll(/throw new Error\([\s\S]{0,120}?已按你的请求停止/g)].length, 0, "#11 附注：trackPrompt 的 history 分支【不加】「已按你的请求停止」—— 自己发起的停止在 race 里当场以 aborted 落定，那条分支读不到它，加了就是死代码（§D 钉真正的分工）");
	eq(countOf(rt, "execution_interrupted"), 0, "#11 附注：插件不去分「这一发是不是被打断的」（不读 messages 里的打断标记）⇒ 自己发起的停止走 abort 那条路，别人打断的如实读成 execution failed");
	has(rt, "§E.4 判据 5", "#11 附注：这个「故意不做」的口径在源码注释里留了出处（不是漏写）");
}

/* ---------------------------------------------------------------- 假 ComfyUI：记录每条请求 */
const scratch = mkdtempSync(joinPath(tmpdir(), "dsh-095-int-"));
setSettingsStore(createSettingsStore(joinPath(scratch, "settings-empty"), { log: { warn() {} } }));
const graph = { "9": { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "dsh-095-int" } } };

const realNow = Date.now.bind(Date);
const realSetTimeout = global.setTimeout;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;
global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, Math.min(Number(ms) || 0, 1), ...rest);

let server = null;
let baseUrl = "";
let seq = []; // 请求序列："METHOD path"，判据打的是序列
let interruptReqs = []; // 每条打断请求的 { method, path, body, contentType }
let historyPolls = 0;
let promptCount = 0; // 每发复位：判「这一路 /prompt 发了几次」
let globalPromptSeq = 0; // 永不复位：id 必须每发都不同，否则「两发各带自己的 id」那种判据会被假阳性蒙过去
let issuedPromptId = "";
let mode = "pending"; // pending | interrupted | never
let abortOnPoll = Number.POSITIVE_INFINITY;
let onPoll = null;
let ac = null;

const startFake = async () => {
	const s = createServer((req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		seq.push(`${req.method} ${url.pathname}`);
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			if (req.method === "POST" && url.pathname === "/prompt") {
				promptCount += 1;
				globalPromptSeq += 1;
				issuedPromptId = `pid-int-${globalPromptSeq}`;
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ prompt_id: issuedPromptId }));
				return;
			}
			if (req.method === "POST" && url.pathname === INTERRUPT_PATH) {
				interruptReqs.push({ method: req.method, path: url.pathname, body: raw, contentType: req.headers["content-type"] ?? null, pollsAtFire: historyPolls });
				res.writeHead(200, { "content-type": "application/json" });
				res.end('{"error":null}');
				return;
			}
			if (url.pathname.startsWith("/history/")) {
				const pid = decodeURIComponent(url.pathname.slice("/history/".length));
				historyPolls += 1;
				clockOffset += 60_000;
				res.writeHead(200, { "content-type": "application/json" });
				if (mode === "interrupted") {
					/* §D(b)：别人（或服务器自己）把这发打断了 —— 插件【没有】发过打断，
					   history 里读到的就是 execution_interrupted ⇒ 必须如实读成 execution failed。 */
					res.end(JSON.stringify({ [pid]: { status: { status_str: "error", messages: [["execution_interrupted", {}], ["prompt_execution", {}]] } } }));
					return;
				}
				if (mode === "never") {
					res.end("{}");
					if (onPoll) onPoll(historyPolls);
					return;
				}
				res.end("{}");
				if (historyPolls === abortOnPoll && ac) {
					/* 响应已经发完，下一拍再 abort ⇒ 不会让在飞的 /history 先以 AbortError 落定，
					   race 的胜者就是 abortPromise，判据看到的才是插件自己的取消语义（§D(a)）。 */
					realSetTimeout(() => ac.abort(), 0);
				}
				if (onPoll) onPoll(historyPolls);
				return;
			}
			res.writeHead(404, { "content-type": "application/json" });
			res.end("{}");
		});
	});
	await new Promise((r) => s.listen(0, "127.0.0.1", r));
	server = s;
	baseUrl = `http://127.0.0.1:${s.address().port}`;
};
const resetFake = (nextMode, at = Number.POSITIVE_INFINITY) => {
	mode = nextMode;
	abortOnPoll = at;
	historyPolls = 0;
	promptCount = 0;
	issuedPromptId = "";
	seq = [];
	interruptReqs = [];
	onPoll = null;
	clockOffset = 0;
	ac = new AbortController();
};
const settle = async (ms = 1500) => {
	const t0 = realNow();
	while (interruptReqs.length === 0 && realNow() - t0 < ms) await new Promise((r) => realSetTimeout(r, 10));
};
const driveTool = async (kind, config = {}) => {
	const transcript = [];
	const bus = { start: () => {}, update: (id, patch) => transcript.push({ type: "update", patch }), finish: (id, patch) => transcript.push({ type: "finish", patch }) };
	const busJob = {
		id: "job-int",
		promptId: "",
		workflow: "probe-int",
		kind,
		label: `int ${kind}`,
		attempt: { index: 1, total: 1 },
		...busJobAttribution({ name: "comfy_generate", agent: { session: { id: "verify-095-int" } } }),
	};
	bus.start(busJob);
	const outDir = joinPath(scratch, "out");
	mkdirSync(outDir, { recursive: true });
	try {
		const outcome = await submitAndTrack(
			{ get: () => undefined },
			config,
			{ name: "probe-int" },
			graph,
			kind,
			baseUrl,
			"client-int",
			busJob,
			{ signal: ac.signal, name: "comfy_generate", agent: { session: { id: "verify-095-int" } } },
			bus,
			outDir,
			false,
		);
		return { outcome, error: null, transcript };
	} catch (error) {
		await settle();
		return { outcome: null, error: error instanceof Error ? error.message : String(error), transcript };
	}
};

try {
	await startFake();

	/* ---------------------------------------------------------------- §B 定向 body（§E.4 判据 1） */
	resetFake("pending", 2); // 第二次轮询之后把这一发取消
	const b = await driveTool("image", { timeoutMs: 3_600_000 }); // LEGACY 显式给很大 ⇒ 不会被超时抢戏
	eq(interruptReqs.length, 1, "#11 用户取消 ⇒ 恰一次打断请求（不发两次、也不发成全局）", `序列 ${seq.join(" | ")}`);
	const bBody = interruptReqs[0]?.body ?? "";
	eq(interruptReqs[0]?.path, INTERRUPT_PATH, "#11 那条请求打的就是打断端点");
	eq(interruptReqs[0]?.method, "POST", "#11 method 是 POST");
	eq(bBody, JSON.stringify({ prompt_id: issuedPromptId }), `#11 请求体恰为 {"prompt_id":"<本次提交拿到的那枚>"}（不是空体、不是全局打断）；本次 promptId=${issuedPromptId}`);
	eqJson(Object.keys(JSON.parse(bBody || "{}")), ["prompt_id"], "#11 请求体里只有 prompt_id 这一个键（不塞别的字段去猜服务器的口味）");
	eq(JSON.parse(bBody || "{}").prompt_id, issuedPromptId, "#11 带的是【这一发】的 promptId（不是上一发的、也不是空串）");
	has(String(interruptReqs[0]?.contentType), "application/json", "#11 content-type 是 JSON（0.46.0 的 /interrupt 走 request.json()，裸 POST 带 body 会被拒）");
	eq(b.error, "aborted", "#11 取消在 trackPrompt 层落定为 aborted（不读成 execution failed；§D 钉映射）", `实得「${b.error}」`);
	eq(promptCount, 1, "#11 取消这一路 /prompt 也只发过一次（取消不等于重投）");
	ok(seq.indexOf(`POST ${INTERRUPT_PATH}`) > seq.indexOf("POST /prompt"), "#11 打断排在提交之后（拿得到 promptId 才谈得上定向）", `序列 ${seq.join(" | ")}`);
	ok(!transcriptHas(b.transcript, JOB_TAIL_STAGE_TEXT), "#11 取消【不是】超时：不吃观察尾窗（用户都按停了，没有再多看 5 分钟的道理）");
	ok(interruptReqs[0]?.pollsAtFire >= 2 && interruptReqs[0]?.pollsAtFire <= 3, "#11 打断发在取消的那一刻（跟着 abort 走，不是等作业结束补一发；abort 排在后一拍 ⇒ 允许多过一拍的在飞轮询）", `实得 pollsAtFire=${interruptReqs[0]?.pollsAtFire}`);
	/* 附带修复（队长批准）：pollOnce 首行 now checks abortSignal.aborted ⇒ 取消之后【不再有】白轮询。
	   0.9.4 起 Promise.race 不取消落败的一方，用户按停之后 while 还要空转到 deadline（视频档 45 分钟，
	   #9 之后再加 15 分钟）；现在循环当场停。这里测的是「取消之后计数不再增长」。 */
	const pollsAfterCancel = historyPolls;
	await new Promise((r) => realSetTimeout(r, 120));
	eq(historyPolls, pollsAfterCancel, "#11 附带修复：取消之后轮询链【当场停】，不再白戳服务器到窗口耗尽（0.9.4 是空转到 deadline）", `取消后 ${pollsAfterCancel} → 120ms 后 ${historyPolls}`);
	const bHistoryLines = seq.filter((line) => line.startsWith("GET /history/")).length;
	ok(bHistoryLines >= 2 && bHistoryLines <= 3, "#11 附带修复：那条链停在取消那一拍（0.9.4 会一直空转到 deadline，序列不可能只有这两三条）", `实得 ${bHistoryLines} 条 /history`);

	/* ---------------------------------------------------------------- §C 超时路径不发打断（§E.4 判据 4） */
	resetFake("never"); // 出厂两档 + 假时钟：每次轮询推 1 分钟 ⇒ 15 + 5 次耗尽
	const c = await driveTool("image");
	const cId = issuedPromptId; // 这一发自己拿到的 id（全局序号不复位 ⇒ 不会是上一发的复用）
	eq(interruptReqs.length, 0, "#9/#10/#11 超时路径【不发】打断（这一发还在跑，发打断就等于把本来能收到的产物打掉）", `序列 ${[...new Set(seq)].join(" | ")}`);
	ok(seq.every((line) => !line.includes("interrupt")), "#11 整个超时序列里没有一条打断请求（假时钟 + 假 fetch 断的是【请求序列】，不是端点计数）", `序列 ${seq.join(" | ")}`);
	has(String(c.error), `promptId=${cId}`, "#10 超时这一路的错误文案里有 promptId，且是【这一发】的（§E.4 判据 4 的后半句：错误文案带得出把手）", `本次 issued=${cId}`);
	ok(!String(c.error).includes("pid-int-1\n"), "#10 回执里的 id 不是上一发留下的串（每发的 id 都不同 ⇒ 抄错发的把手会当场红）");
	eq(promptCount, 1, "#9 超时不重投（尾窗里观察的是同一枚 promptId）");
	eq(historyPolls, 20, `#9 图片档的轮询段数 = 15 + 5（假时钟每次 /history 推 1 分钟）`, `实得 ${historyPolls}`);

	/* ---------------------------------------------------------------- §D 错误映射分工（§E.4 判据 5） */
	{
		/* (a) 插件自己发起的停止：race 当场以 aborted 落定 ⇒ 不该读成 execution failed。
		   attempt 循环（lib/runtime.js:2500 / :4510）再把它映射成 canceled /「ComfyUI job canceled」。
		   §E.4 判据 5(a) 写的是「文案含『已按你的请求停止』」：插件层现在交得出的是「ComfyUI job canceled」这句
		   （0.9.2 起就是它），语义同样是「是你让我停的」，所以本版不再造第三句措辞 —— 这条差异写在 §A 的
		   「不加死代码分支」钉与本段注释里，队长复核按此对齐。 */
		eq(b.error, "aborted", "§E.4-5(a) 自己发起的停止读出来是 aborted（不是 ComfyUI execution failed）");
		ok(!String(b.error).includes("execution failed"), "§E.4-5(a) 自己发起的停止【不出现】execution failed 字样");
		const rt = readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8");
		has(rt, 'if (message === "aborted") throw new Error("ComfyUI job canceled");', "§E.4-5(a) attempt 循环把 aborted 映射成「ComfyUI job canceled」（给用户看的就是这句，语义=你让我停的）");
		has(rt, 'state: message === "aborted" ? "canceled" : "error"', "§E.4-5(a) 作业终态也跟着分：自己取消 → canceled，不是 error");
		/* (b) 别人打断的：插件没发过打断 ⇒ 必须如实读成 execution failed（不能替服务器背一句「已停止」）。 */
		resetFake("interrupted");
		const d = await driveTool("image", { timeoutMs: 3_600_000 });
		has(String(d.error), "ComfyUI execution failed", "§E.4-5(b) 别人打断的（history status_str:error + execution_interrupted）仍然读成 ComfyUI execution failed");
		has(String(d.error), "execution_interrupted", "§E.4-5(b) 原文 messages 要带得出来（用户能看出是被打断的，不是插件停的）", `实得「${String(d.error)}」`);
		eq(interruptReqs.length, 0, "§E.4-5(b) 这一路插件自己【没有】发过打断 ⇒ 所以那句 execution failed 不是冤枉（判据打在请求序列上）");
		eq(d.transcript.some((ev) => ev.type === "finish" && ev.patch?.state === "done"), false, "§E.4-5(b) 被打断的作业不会被记成 done");
	}

	/* ---------------------------------------------------------------- §E 已 aborted 的 signal */
	{
		resetFake("pending");
		ac.abort(); // abort 之前就取消：作业压根没提交
		let error = "";
		try {
			await submitAndTrack({ get: () => undefined }, {}, { name: "probe-int" }, graph, "image", baseUrl, "client-int", { id: "job-int0", value: 0, max: 100, kind: "image", promptId: "" }, { signal: ac.signal, name: "comfy_generate" }, { start: () => {}, update: () => {}, finish: () => {} }, joinPath(scratch, "out"), false);
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		}
		await settle(300);
		eq(interruptReqs.length, 0, "#11 提交前就已取消 ⇒ 一条打断都不发（拿不到 promptId 就不该去戳服务器）", `序列 ${seq.join(" | ") || "（没有任何请求）"}`);
		ok(error.length > 0, "§E 已 aborted 的 signal 仍然如实报错（不是静默成功）", `实得「${error}」`);
	}

	/* ---------------------------------------------------------------- §F 两次取消各带自己的 promptId */
	{
		const ids = [];
		for (let round = 1; round <= 2; round += 1) {
			resetFake("pending", 1);
			await driveTool("image", { timeoutMs: 3_600_000 });
			ids.push({ issued: issuedPromptId, sent: JSON.parse(interruptReqs[0]?.body || "{}").prompt_id, count: interruptReqs.length });
		}
		eq(ids[0]?.count, 1, "#11 第一发取消 ⇒ 一条打断");
		eq(ids[1]?.count, 1, "#11 第二发取消 ⇒ 一条打断（不叠加上一发的）");
		eq(ids[0]?.sent, ids[0]?.issued, "#11 第一发的打断带的是第一发自己的 promptId");
		eq(ids[1]?.sent, ids[1]?.issued, "#11 第二发的打断带的是第二发自己的 promptId（不串旧 id：旧 id 那发早就结束了，打它等于白打）");
		ok(ids[0]?.issued !== ids[1]?.issued, "#11 两发的 promptId 确实不同（夹具没在原地复用同一个 id）");
	}

	/* ---------------------------------------------------------------- §G 落不了的判据（如实记） */
	console.log(`NOTE §E.4 判据 6：「真机日志不出现插件发起的 Global interrupt (no prompt_id specified)」要连真 ComfyUI 才验得到，离线落不下。
NOTE §A/§B 的替代口径：仓里只有一枚带引号的打断端点、且那一处的体恰为 {prompt_id} ⇒ 插件发不出无 id 的全局打断；
      真机复验时看 ComfyUI 控制台那一行有没有 prompt_id 就知道有没有生效（0.46.0 server.py:1262-1292 两条分支的日志不同）。`);

	/* ---------------------------------------------------------------- §H 文案不承诺「已经停了」 */
	{
		const non = ["已停止", "已经停止", "已经替你把它停", "已取消它", "已打断它"];
		for (const w of non) {
			ok(!String(c.error).includes(w), `#10 超时回执不承诺「${w}」（非原子标志 + running 集合可换人 ⇒ 给不出这个保证）`);
		}
		const rt = readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8");
		for (const w of non) ok(!rt.includes(`"${w}`), `#11 取消文案也不承诺「${w}」（同一条理由）`);
	}
} finally {
	Date.now = realNow;
	global.setTimeout = realSetTimeout;
	if (server) await new Promise((r) => server.close(r));
	setSettingsStore(null);
	rmSync(scratch, { recursive: true, force: true });
}

function transcriptHas(transcript, text) {
	return transcript.some((ev) => JSON.stringify(ev.patch ?? "").includes(text));
}

console.log(`\nverify-0.9.5-interrupt: passed=${checks - failed} failed=${failed} checks=${checks}`);
if (failed > 0) {
	for (const f of fails) console.error(`  FAILED: ${f}`);
	process.exitCode = 1;
} else {
	console.log("ALL PASS");
}
