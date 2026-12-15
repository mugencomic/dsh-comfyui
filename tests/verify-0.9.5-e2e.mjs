/* verify-0.9.5-e2e.mjs — 0.9.5 t10（backlog §0.9.5 第 7 条：submitAndTrack 端到端行为回归）
 *
 * 这条老账从 0.9.3 挂到 0.9.5：`docs/0.9.x-backlog.md:263`（0.9.4 第 8 条 F-2）写得很直白 ——
 * 「失败抽没有端到端行为测试：失败抽只进 failures、不进 outcomes ⇒ 『数组下标 == 抽号』在失败病例下
 * 不成立，而 verify-0.9.3-server.mjs §L 的假 ComfyUI 三抽全成功 ⇒ 位置编号与盖章编号不可区分，
 * 删掉 `outcome.attemptIndex = attempt;` 只红一条源码文本钉」。0.9.4 的处置是「部分销账」：
 * probe-0.9.4-timeout.mjs 补了超时链，端到端仍没有 HTTP 回归（`docs/0.9.x-backlog.md:256`）。
 * 本套件补的就是那一半：**三抽里第 2 抽被服务端拒掉**，看槽位账到底是按抽号发还是按位置发。
 *
 * 为什么这条判据值钱：产品侧 lib/runtime.js:2494-2498 的注释已经把理由写死了（失败的抽不进
 * outcomes，一次 count=3 的提交里第 2 抽失败，outcomes 就是 [第1抽, 第3抽]，按位置发槽位会把第 3 抽
 * 的图填进第 2 格）。可 past 的夹具三抽全成功 ⇒ 那枚章盖没盖上、盖成几号，端到端无人看见。
 *
 * 形态（全离线，可复跑）：
 *   一台自己起的假 ComfyUI（node:http 真 listen、真 /prompt、真 /history、真 /view、真 /interrupt），
 *   真的 submitAndTrack / buildOutpaintSlots / 落盘链（真 tmp 目录、真字节写盘），
 *   不假时钟（本段不测超时：见下面「本套件刻意不覆盖」）。
 *
 * 六段：
 *   §A 提交 → 跟踪 → 收产物 → 落盘 四段真跑（三抽，第 2 抽被 400 拒）：/prompt 请求次数 == 抽数（3）、
 *      失败那次不许重投（不是 4 次）、失败的抽不带走后续抽（第 3 抽仍跑完）。
 *   §B 失败抽的槽位账（F-2 主证）：buildOutpaintSlots(outcomes, failures) 恰三行，slot = [1,2,3]、
 *      ok = [true,false,true]、失败行带 error（服务端那句原文）、成功行的 promptId/files 各归各。
 *   §C 请求腿清单：只碰 /prompt、/ws、/history/*、/view（+ §E 的 /interrupt）；/view 次数 == 真落盘张数；
 *      每抽各自的 prompt_id 互不相同（三抽没被混成一次跟踪）。
 *   §D 落盘与逐张发布：两份落点都在盘上、字节各归各（不串图）、每抽第一次发布里只有它自己那一张、
 *      两次 finish 都是 done；失败的抽那格以 error 收尾（不永远转圈）。
 *   §E #11 定向打断（真 HTTP + 真 AbortController）：/interrupt 恰 1 次、body 逐字 == {"prompt_id":"<这一发>"}；
 *      打断之后不再打 /history（不是只赢一次 race）；正常成功的跑图 0 次 /interrupt。
 *   §F 同源钉（F-2 的另一半）：盖章行 / failures 记账行 / buildOutpaintSlots 调用点 / sidecar 落盘行
 *      在 lib/runtime.js 里各恰 1 处；artifactSidecarPath 的命名规则就是 `<stem>.json`。
 *   §G 负控（当场自证有鉴别力）：把 outcomes 改成「按数组位置盖章」再喂同一个 buildOutpaintSlots ⇒
 *      槽位号必须撞车、必须缺第 3 行 —— 说明 §B 那组断言不是恒真。
 *
 * 本套件刻意不覆盖（写明白，别把「e2e 绿」读成「全链路都端到端测过」）：
 *   1) #9 观察尾窗 / #10 超时回执走真 HTTP 要烧 5 分钟墙钟（尾窗地板值是产品常量
 *      JOB_TAIL_WINDOW_FLOOR_MS = 300_000，夹具无权改它）⇒ 那两条由
 *      tests/verify-0.9.5-receipt-resume.mjs 用假时钟（每次 /history 推 1 分钟）覆盖，本套件只保证
 *      「不超时的那条链」在真 HTTP 上端到端成立。
 *   2) `<stem>.json` sidecar 的写入发生在上一层（lib/runtime.js:2501 writeArtifactSidecars，
 *      不在 submitAndTrack 里）⇒ 端到端落盘由 tests/verify-seed-sidecar.mjs 钉，本套件只钉命名规则与
 *      「写入点与落盘同层、await、无脱尾」的源码事实（§F）。
 *   3) 工具可见性门在 index.js，端到端由 tests/verify-tool-visibility.mjs 钉。
 *
 * 变异复验配方（只在 tmp/ 的隔离副本里做，本仓产品码一个字不许动；跑完删副本）：
 *   m1 删掉 lib/runtime.js:2498 的 `outcome.attemptIndex = attempt;` ⇒ §B 三条红（slot 变成 null、
 *      排序塌到 0 起、与 bus 的 attempt.index 不再同源）；现势只有 verify-0.9.3-server.mjs §J 的文本钉会红，
 *      本套件补上的是行为侧那一半。
 *   m2 把 :2506 的 `failures.push({ attempt, message })` 改成 `failures.push({ attempt: outcomes.length + 1, message })`
 *      （= 按位置记失败）⇒ §B 的 slot 序列红（第 2 行变成 3，第 3 行也是 3 ⇒ 撞车）。
 *   m3 把 submitAndTrack 里 onAbort 的 body 换成 `JSON.stringify({})`（退回 0.9.4 的全局打断）⇒ §E 的
 *      body 逐字钉红（tests/verify-0.9.5-interrupt.mjs 那侧同样会红，这里是真 HTTP 侧的第二证人）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { deflateSync } from "node:zlib";
import { createSettingsStore } from "../lib/settings.js";
import {
	artifactSidecarPath,
	buildOutpaintSlots,
	busJobAttribution,
	setSettingsStore,
	submitAndTrack,
} from "../lib/runtime.js";

/* 本套件刻意不假时钟（见头部「刻意不覆盖」），只留一个真 setTimeout 的别名给等待用。 */
const realSetTimeout = global.setTimeout;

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
const has = (haystack, needle, what) => ok(String(haystack).includes(needle), `${what} —— 应在「${needle}」处命中`, `实得「${String(haystack).replace(/\n/g, " ⏎ ").slice(0, 300)}」`);
const countOf = (hay, needle) => hay.split(needle).length - 1;

/* PNG 夹具：真位图字节（落盘链按 /view 的字节写文件），不是「扩展名像 PNG」的空壳。 */
const crcTable = (() => {
	const t = [];
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		t[n] = c >>> 0;
	}
	return t;
})();
const crc32 = (buf) => {
	let c = 0xffffffff;
	for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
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
const makePng = (w, h, fill) => {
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
};

/* ---------------------------------------------------------------- 假 ComfyUI（真 listen）
   一台服务器两种剧本，靠 mode 切：
     "reject-second" —— 第 2 次 /prompt 回 400（服务端拒图），其余正常成功 ⇒ §A~§D
     "hang"          —— /history 永远回 {}，等测试自己 AbortController ⇒ §E 的打断链
   每次 /view 发「下一张」的字节，字节与抽号绑定 ⇒ 落点串图当场露馅。 */
const scratch = mkdtempSync(joinPath(tmpdir(), "dsh-095-e2e-"));
setSettingsStore(createSettingsStore(joinPath(scratch, "settings-empty"), { log: { warn() {} } })); // 空的 ⇒ 两档走出厂值，本段只用显式覆盖

const graph = { "9": { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "dsh-095-e2e" } } };

let server = null;
let baseUrl = "";
let mode = "reject-second";
let promptCount = 0;
let viewCount = 0;
let historyPolls = 0;
let interruptCount = 0;
let interruptBodies = [];
let calls = [];
let onFirstHistory = null;
const drawBytes = [makePng(6, 4, 201), makePng(6, 4, 202), makePng(6, 4, 203)];
const filenameForPrompt = new Map();

const startFake = async () => {
	const s = createServer((req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		const path = url.pathname;
		calls.push(`${req.method} ${path}`);
		if (req.method === "POST" && path === "/prompt") {
			let body = "";
			req.on("data", (c) => { body += c; });
			req.on("end", () => {
				promptCount += 1;
				if (mode === "reject-second" && promptCount === 2) {
					/* 真机形态：服务端校验失败回 400 + error.message（中文那句是给 §B 的 error 字段用的，
					   产品侧 submitPrompt:340-344 会把 status 与 detail 一起拼进 message）。 */
					res.writeHead(400, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: { message: "e2e 夹具：节点 9 的 inputs.images 指向一个不存在的输出" }, node_errors: {} }));
					return;
				}
				const pid = `pid-095-${promptCount}`;
				filenameForPrompt.set(pid, `dsh-095-e2e_${String(promptCount).padStart(5, "0")}_draw.png`);
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ prompt_id: pid }));
			});
			return;
		}
		if (req.method === "POST" && path === "/interrupt") {
			let body = "";
			req.on("data", (c) => { body += c; });
			req.on("end", () => {
				interruptCount += 1;
				interruptBodies.push(body);
				res.writeHead(200, { "content-type": "application/json" });
				res.end("{}");
			});
			return;
		}
		if (path.startsWith("/history/")) {
			const pid = decodeURIComponent(path.slice("/history/".length));
			historyPolls += 1;
			if (typeof onFirstHistory === "function") { const f = onFirstHistory; onFirstHistory = null; f(); }
			res.writeHead(200, { "content-type": "application/json" });
			if (mode === "hang" || !filenameForPrompt.has(pid)) {
				res.end("{}");
				return;
			}
			res.end(JSON.stringify({
				[pid]: {
					status: { status_str: "success", completed: true },
					/* 每次 /view 发哪张：按抽号排队（与 filenameForPrompt 的插入顺序一致）。 */
					outputs: { "9": { images: [{ filename: filenameForPrompt.get(pid), subfolder: "", type: "output" }] } },
				},
			}));
			return;
		}
		if (path === "/view") {
			const idx = Math.min(viewCount, drawBytes.length - 1);
			viewCount += 1;
			res.writeHead(200, { "content-type": "image/png" });
			res.end(Buffer.from(drawBytes[idx]));
			return;
		}
		res.writeHead(404, { "content-type": "application/json" });
		res.end("{}");
	});
	await new Promise((r) => s.listen(0, "127.0.0.1", r));
	server = s;
	baseUrl = `http://127.0.0.1:${s.address().port}`;
};
const resetFake = (nextMode) => {
	mode = nextMode;
	promptCount = 0;
	viewCount = 0;
	historyPolls = 0;
	interruptCount = 0;
	interruptBodies = [];
	calls = [];
	onFirstHistory = null;
	filenameForPrompt.clear();
};

/* 与产品同形的 bus 记账（lib/runtime.js 的 runAttempt 那份 busJob 同形：attempt 三处号同源）。 */
const transcript = [];
const busStub = {
	start: (job) => transcript.push({ type: "start", id: job.id, job: JSON.parse(JSON.stringify(job)) }),
	update: (id, patch) => transcript.push({ type: "update", id, patch: JSON.parse(JSON.stringify(patch)) }),
	finish: (id, patch) => transcript.push({ type: "finish", id, patch: JSON.parse(JSON.stringify(patch)) }),
};

const e2eJob = (attempt, total) => ({
	id: `e2e-job-${attempt}`,
	promptId: "",
	workflow: "e2e-095",
	kind: "outpaint",
	label: `e2e 抽 ${attempt}`,
	attempt: { index: attempt, total },
	value: 0,
	max: 1,
	...busJobAttribution({ name: "comfy_outpaint", agent: { session: { id: "verify-095-e2e" } } }),
});

/* ---------------------------------------------------------------- §A~§D 三抽（第 2 抽被拒）
   调用侧循环刻意逐行照抄产品的 runComfyUIInner（lib/runtime.js:2456-2508）：
   成功 ⇒ 盖抽号章 + push outcomes；失败 ⇒ failures.push({ attempt, message })，循环继续。
   为什么照抄：runComfyUIInner 不是导出面，端到端可达的最深点就是 submitAndTrack（§F 把这两行的
   源码事实单独钉住，防的就是「夹具与产品各写一套、产品那套偷偷改了没人知道」）。 */
const outDir = joinPath(scratch, "out");
mkdirSync(outDir);
const outcomes = [];
const failures = [];
const drawErrors = new Map();
await startFake();
try {
	mode = "reject-second";
	const total = 3;
	for (let attempt = 1; attempt <= total; attempt += 1) {
		const busJob = e2eJob(attempt, total);
		busStub.start(busJob);
		try {
			const outcome = await submitAndTrack(
				{ get: () => undefined }, // 没有 attachments 服务 ⇒ 预览 / 副本 / 内联三条链路不触发，本段只盯提交→跟踪→收产物→落盘
				{ timeoutMs: 8000 },      // 显式覆盖（LEGACY 键），本段不测两档；不覆盖就会吃 15 分钟档，端到端没必要
				{ name: "e2e-095" },
				graph,
				"outpaint",
				baseUrl,
				`client-095-${attempt}`,
				busJob,
				{ signal: undefined, name: "comfy_outpaint", agent: { session: { id: "verify-095-e2e" } } },
				busStub,
				outDir,
				false,
			);
			outcome.attemptIndex = attempt; // 产品的落章点（lib/runtime.js:2498），这里同形复刻
			outcomes.push(outcome);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			failures.push({ attempt, message });
			drawErrors.set(attempt, message);
			// 产品的终态映射（runAttempt 收尾）：错误作业以 error 收，不留着一格永远转圈。
			busStub.finish(busJob.id, { state: "error", error: message });
		}
	}

	/* ---- §A 提交次数 == 抽数，失败那次不重投、也不带走后面的抽 */
	{
		const promptHits = calls.filter((line) => line === "POST /prompt").length;
		eq(promptHits, 3, "§A 三抽 ⇒ /prompt 恰 3 次（失败的那次没被重投，第 3 抽也没被跳过）");
		eq(outcomes.length, 2, "§A outcomes 只有两抽（失败的抽按产品口径不进 outcomes）");
		eq(failures.length, 1, "§A failures 恰一行");
		eq(failures[0]?.attempt, 2, "§A 失败记的是【抽号】2（不是 outcomes 的位置）");
		has(drawErrors.get(2), "ComfyUI /prompt rejected (400)", "§A 失败原因交得出（submitPrompt 把 status 拼进 message）");
		has(drawErrors.get(2), "节点 9 的 inputs.images 指向一个不存在的输出", "§A 服务端那句原文一路带到回执侧（不是被吞成「未知错误」）");
		eqJson(outcomes.map((o) => o.attemptIndex), [1, 3], "§A outcomes 的下标是 [0,1]、抽号是 [1,3] ⇒ 两者这次可区分（F-2 的病根）");
	}

	/* ---- §B 失败抽的槽位账（F-2 主证） */
	{
		const slots = buildOutpaintSlots(outcomes, failures);
		eq(slots.length, 3, "§B 槽位账恰三行（成功的两行 + 失败的一行，一格都不能少）");
		eqJson(slots.map((row) => row.slot), [1, 2, 3], "§B slot 序列 = [1,2,3]（第 3 抽的图不会填进第 2 格，第 2 格也不会空）");
		eqJson(slots.map((row) => row.ok), [true, false, true], "§B ok 标记 = [true,false,true]");
		eq(slots[1].error.includes("节点 9"), true, "§B 失败行带得出错误原文（卡片那一格不用转圈）");
		eq(slots[1].files.length, 0, "§B 失败行没有文件（不拿别抽的图充当）");
		eq(slots[1].promptId, null, "§B 失败行没有 promptId（那一发根本没被受理）");
		/* 逐抽核「三个号同源」：outcomes 的盖章抽号 == 槽位号 == bus 作业里的 attempt.index。
		   第 2 抽失败 ⇒ 这里只核 1 和 3，正因为中间那一格是失败格，位置与抽号才分得开。 */
		for (const want of [1, 3]) {
			const row = slots.find((r) => r.slot === want);
			ok(row !== undefined, `§B 槽位账里有第 ${want} 抽那一格`);
			eq(row?.attemptIndex, want, `§B 第 ${want} 抽那格的 attemptIndex == 抽号 ${want}（不是数组下标）`);
			eq(row?.slot, want, `§B 第 ${want} 抽那格的 slot == 抽号 ${want}`);
			const startRow = transcript.find((e) => e.type === "start" && e.id === `e2e-job-${want}`);
			eq(startRow?.job?.attempt?.index, want, `§B slot(${want}) 与 bus 作业的 attempt.index 同源（三个号一个来源）`);
		}
		eq(new Set(slots.map((row) => row.slot)).size, 3, "§B 三个槽位号互不相同（撞车就是编号错）");
		eq(outcomes.every((o) => typeof o.promptId === "string" && o.promptId.startsWith("pid-095-")), true, "§B 两抽各自的 promptId 都在（回执认得到是哪一发）");
		eq(new Set(outcomes.map((o) => o.promptId)).size, 2, "§B 两抽的 promptId 互不相同（三抽没被混成一次跟踪）");
	}

	/* ---- §C 请求腿清单（真机四腿，不多不少） */
	{
		const paths = [...new Set(calls.map((line) => line.split(" ")[1]))];
		ok(paths.includes("/prompt") && paths.includes("/view"), "§C /prompt 与 /view 都真被打了（落盘走的是真下载链，不是夹具短路）");
		const historyPaths = paths.filter((p) => p.startsWith("/history/"));
		eq(historyPaths.length, 2, "§C 两抽各命中自己的 /history/<pid>（失败那抽没有 history，因为它没 prompt_id）");
		eq(viewCount, 2, "§C /view 次数 == 真落盘张数（2 抽 2 张，没多下一次也没少一次）");
		const unexpected = paths.filter((p) => !(p === "/prompt" || p === "/view" || p === "/ws" || p === "/interrupt" || p.startsWith("/history/")));
		eqJson(unexpected, [], `§C 除了 /prompt、/ws、/history、/view、/interrupt 没碰别的端点（实得 ${paths.join(", ")}）`);
		ok(paths.includes("/ws"), "§C /ws 是 trackPrompt 先试的那条 WebSocket 腿（假服务器不接 upgrade ⇒ 回落轮询，这条出现是预期的）");
	}

	/* ---- §D 落盘字节 / 逐张发布 / 终态 */
	{
		const landed = outcomes.flatMap((o) => o.files);
		eq(landed.length, 2, "§D 两份落点（一个都不许多、一个都不许少）");
		ok(landed.every((p) => existsSync(p)), "§D 两份都在盘上");
		eq(new Set(landed).size, 2, "§D 两个落点互不相同");
		for (let i = 0; i < landed.length; i += 1) {
			ok(readFileSync(landed[i]).equals(Buffer.from(drawBytes[i])), `§D 第 ${i + 1} 张落的是它自己那一份字节（/view 的第 ${i + 1} 次响应 ⇒ 多抽不串图）`);
		}
		for (const attempt of [1, 3]) {
			const events = transcript.filter((e) => e.id === `e2e-job-${attempt}`);
			const first = events.find((e) => Array.isArray(e.patch?.files) && e.patch.files.length > 0);
			const own = outcomes.find((o) => o.attemptIndex === attempt)?.files ?? [];
			eqJson(first?.patch?.files ?? [], own, `§D 抽 ${attempt} 的第一次发布里只有它自己那一张（别抽的文件不混进来）`);
			const finish = events.filter((e) => e.type === "finish").pop();
			eq(finish?.patch?.state, "done", `§D 抽 ${attempt} 以 done 收尾`);
			ok(events.some((e) => e.type === "update" && typeof e.patch?.promptId === "string"), `§D 抽 ${attempt} 的作业带上了 promptId（卡片能把进度对上那一发）`);
		}
		const failFinish = transcript.filter((e) => e.id === "e2e-job-2").filter((e) => e.type === "finish").pop();
		eq(failFinish?.patch?.state, "error", "§D 失败抽那一格以 error 收尾（不是永远 running）");
		has(failFinish?.patch?.error, "400", "§D 失败格的 error 里带着状态码");
	}

	/* ---------------------------------------------------------------- §E #11 定向打断（真 HTTP + 真 AbortController） */
	{
		/* 成功路径的打断账要在切换场景之前结掉：正常完成的三抽一次打断都不该发（§A~§D 那段就是证人）。
		   放在这里而不是文件末尾，是因为 §E 会把同一个 calls 清零 —— 回头再读就读到空数组了。 */
		const interruptsOnSuccessPath = calls.filter((c) => c.method === "POST" && c.path === "/interrupt").length;
		eq(interruptsOnSuccessPath, 0, "§E 成功路径 0 次 /interrupt（三抽那段一次都没发 —— 打断只由用户取消触发）");
		resetFake("hang");
		transcript.length = 0;
		const ac = new AbortController();
		const busJob = e2eJob(1, 1);
		busStub.start(busJob);
		let caught = null;
		// 第一次 /history 到手就取消：这一刻这一发正在飞，正是 /interrupt 该带 prompt_id 的时刻。
		onFirstHistory = () => { realSetTimeout(() => ac.abort(), 5); };
		try {
			await submitAndTrack(
				{ get: () => undefined },
				{ timeoutMs: 60_000 },
				{ name: "e2e-095" },
				graph,
				"outpaint",
				baseUrl,
				"client-095-abort",
				busJob,
				{ signal: ac.signal, name: "comfy_outpaint", agent: { session: { id: "verify-095-e2e" } } },
				busStub,
				outDir,
				false,
			);
		} catch (error) {
			caught = error instanceof Error ? error.message : String(error);
		}
		/* /interrupt 是产品侧 fire-and-forget 的异步 POST：抛点回到这里时那一发可能还在飞，
		   先给它一点落地时间；等不来下面的 eq 就红 —— 那正是要判的事。 */
		await new Promise((r) => realSetTimeout(r, 150));
		eq(interruptCount, 1, "§E 取消 ⇒ /interrupt 恰 1 次（不多发、不漏发）");
		ok(interruptBodies.length === 1, `§E /interrupt 的 body 收得到且只有一份（实得 ${interruptBodies.length} 份）`);
		let parsed = null;
		try { parsed = JSON.parse(interruptBodies[0] ?? "null"); } catch { parsed = null; }
		eqJson(parsed, { prompt_id: "pid-095-1" }, "§E body 逐字 == {\"prompt_id\":\"这一发的 promptId\"}（#11 L1：不给 id 就是无条件全局打断）");
		eq(Object.keys(parsed ?? {}).length, 1, "§E body 只有 prompt_id 这一个键（不带别的键=服务端会走别的分支）");
		ok(caught === "aborted", `§E 取消在 submitAndTrack 这一层就是 "aborted"（产品上一层才映射成「ComfyUI job canceled」，那侧由 verify-0.9.5-interrupt.mjs 钉）—— 实得「${caught}」`);
		const pollsBefore = historyPolls;
		ok(pollsBefore >= 1, "§E 取消前确实轮询过 /history（不是没开跑就取消）");
		// 打断之后不许继续打 /history：Promise.race 不会取消输掉的那条轮询循环，这条短路与否在 t3 已修过一次。
		await new Promise((r) => realSetTimeout(r, 250));
		eq(historyPolls, pollsBefore, "§E 取消之后不再打 /history（轮询循环当场短路，不是只赢一次 race）");
		eq(interruptCount, 1, "§E 打断只发一次（之后每次轮询都不再补一发 /interrupt）");
	}
} finally {
	if (server) await new Promise((r) => server.close(r));
}

/* ---------------------------------------------------------------- §F 同源钉（F-2 的另一半） */
{
	const rt = readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8");
	const idx = readFileSync(new URL("../index.js", import.meta.url), "utf8");
	eq(countOf(rt, "outcome.attemptIndex = attempt;"), 1, "§F 抽号落章在 lib/runtime.js 恰一处（盖章与槽位账同源）");
	eq(countOf(rt, "failures.push({ attempt, message });"), 1, "§F 失败记账恰一处（按抽号记，不是按位置）");
	/* 「定义 + 唯一调用点」= 恰 2 处：槽位账只有一个构造点，别处不许再拼一套编号。 */
	eq(countOf(rt, "buildOutpaintSlots(outcomes, failures)"), 2, "§F buildOutpaintSlots 只有一处定义 + 一处调用");
	eq(countOf(rt, "outcome.seedSidecars = await writeArtifactSidecars("), 1, "§F sidecar 与落盘同层、await、无脱尾（SPEC §3 的那条纪律在源码里只写一次）");
	eq(artifactSidecarPath(joinPath(outDir, "whatever.png")), `${joinPath(outDir, "whatever")}.json`, "§F sidecar 命名规则就是 `<stem>.json`（与落盘同层同名）");
	/* 文案向模型承诺「别重投同一发」，行为面必须真这么跑：§A 的三抽 3 次 /prompt、失败那次不重投就是它的证人。
	   这句话在工具描述里（index.js），不在 lib/runtime.js —— 钉错文件会永远绿，所以这里明确读 index.js。 */
	has(idx, "never re-submit the same prompt", "§F 工具描述里的『别重投同一发』仍在（#13 的文本钉由 verify-description-regression-pins.mjs 管，这里做端到端侧的同源核对）");
}

/* ---------------------------------------------------------------- §G 负控（当场自证） */
{
	/* 把两抽改成「按数组位置盖章」——正是 0.9.4 F-2 说的那种退化：第 3 抽被编号成 2。
	   同一个 buildOutpaintSlots 喂进去必须撞车，说明 §B 那组断言不是恒真。 */
	const degenerate = outcomes.map((o, i) => ({ ...o, attemptIndex: i + 1 }));
	const degSlots = buildOutpaintSlots(degenerate, failures);
	const degSeq = degSlots.map((row) => row.slot);
	eqJson(degSeq, [1, 2, 2], "§G 按位置盖章 ⇒ 槽位号当场撞车（两行 slot=2、没有第 3 行）= §B 的判据真咬");
	eq(new Set(degSeq).size, 2, "§G 退化形态只剩两个不同槽位号（三格变两格，卡片那一格永远填不上）");
	/* 退化形态的 ok 序列不是「看着没错」，而是把成功那抽挪进了第 2 格、失败格被挤到后面：
	   排序按 slot ⇒ [1✓, 2✓(其实是被误编号的第 3 抽), 2✗]，第 3 格彻底空掉。
	   这里钉的就是这个形状：它证明「按位置盖章」在端到端面是看得见的病，不是只红一条源码文本钉。 */
	eqJson(degSlots.map((row) => row.ok), [true, true, false], "§G 按位置盖章 ⇒ ok 序列变形（真形态是 [true,false,true]）= §B 的判据真咬");
	/* 失败按位置记（m2 那枚变异）也必须红。 */
	const posFail = buildOutpaintSlots(outcomes, [{ attempt: outcomes.length + 1, message: "按位置记的失败" }]);
	eq(new Set(posFail.map((row) => row.slot)).size, 2, "§G 失败按位置记 ⇒ 同样撞车（第 3 行与第 2 抽同号）");
}

rmSync(scratch, { recursive: true, force: true });

console.log(`verify-0.9.5-e2e: ${checks} checks, ${failed} failed`);
if (failed > 0) {
	console.error(`FAILED ${failed} / ${checks}`);
	for (const f of fails) console.error(`  - ${f}`);
	process.exitCode = 1;
}
