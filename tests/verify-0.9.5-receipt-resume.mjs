/* verify-0.9.5-receipt-resume.mjs — 0.9.5 t3（#9 观察尾窗 + #10 超时回执）
 *
 * 盯的是长作业的一条老失真（docs/0.9.5-analysis-video-and-interrupt.md §D-1 / §D-2 / §D-4）：
 * 真机上一发视频一采 858,136 ms 成功、二采跑到 914,810 ms 还在跑 —— 它只是【差一点】。老写法在
 * 900000 ms 那一刻 throw，插件从此不再看这一发，ComfyUI 那边却还在跑、还会把产物落进服务端目录，
 * 于是用户等到最后只拿到一句 `ComfyUI job did not finish within 300000 ms`：没有 promptId、没有
 * baseUrl、没有目录（§D-1），而且本来能收到的产物也丢了（§D-2：二采那次连一采的 sidecar 都没落下，
 * 重抽时locateVideoSidecar 找不到元数据，直接要求「请重新生成」= 诱导重抽）。
 *
 * 0.9.5 的契约（队长裁定，写死在此）：
 *   #9  主窗口到点【不是】终点：不 throw、不重投、不打断，按【同一枚 promptId】继续轮询 /history
 *       一段「观察尾窗」= max(JOB_TAIL_WINDOW_FLOOR_MS, 档位/3)；尾窗里到终态 ⇒ 走既有收产物链
 *       （collectOutputs → 落盘 → 逐张发布 → bus.finish done），一个字不改；尾窗也耗尽才 throw。
 *   #10 那张 throw 的文案必须交得出把手：promptId / baseUrl / 服务端目录 / 已等待时长与档位 /
 *       「ComfyUI 仍在渲染，别重抽」；【禁止】任何诱导重抽的说法。
 *
 * 六段（全离线：一台自己起的假 ComfyUI 回环 + 假时钟，每次 /history 把时钟推 60_000ms、真 setTimeout
 * 夹到 1ms ⇒ 15 分钟的图片档在几秒内跑完，档位与尾窗的数字全部来自产品代码，夹具不写死它们）：
 *   §A 源码钉：尾窗是具名常量 + 单一推导点 + 单一判点；把手包只从工具路递进来；回执文案的骨架在源码里。
 *   §B 推导（纯函数）：图片档 900000 → 尾窗 300000（总 1200000）、视频档 2700000 → 尾窗 900000（总 3600000）、
 *      短档吃地板值、地板值 == 5 分钟（与 lib/settings.js 的 MINUTE_MS 对表）。
 *   §C 主证（#9）：终态落在尾窗内 ⇒ 不报错、产物照旧落盘、bus 作业以 done 收尾、/prompt 恰 1 次、
 *      尾窗期间总线有可辨识的 stage、且总线补丁不出现新的键名。
 *   §D 尾窗耗尽（#10）：回执逐项（含两种目录口径）+ 逐条断掉诱导重抽的字样 + 轮询次数正好是档位/3 段。
 *   §E 视频档形态：45 + 15 分钟，回执念的是「视频档」。
 *   §F 窄调用方（不经工具路）不吃尾窗：文案逐字照旧、总线一次更新都不许发。
 *   §H 视频档主证（0.9.5 t13 补 §E 的另一半）：45 + 15 分钟的视频档，终态落在尾窗内 ⇒ 不报错、gifs + latents
 *      两条照常落盘、SPEC §3 的一采归档照常写（stem 命名 / stage="1" / promptId 与观察把手同一枚），自带两条负控。
 *   §G 负控（自证有鉴别力）：把 §C/§D 的判据打在退化夹具上必须红。
 *
 * 负控怎么重跑（复验的人照做，别只看套件绿）：
 *   m1 把 lib/runtime.js:560 的 `resume === null ? 0 : jobTailWindowMs(waitMs)` 改成 `0`
 *      ⇒ §C 三条红（没进尾窗 ⇒ 没 stage、没续轮询、当场 throw）、§D 两条红（回执压根没生成）。
 *   m2 把 lib/runtime.js:494 的地板值 300_000 压成 60_000
 *      ⇒ §B 第一条红（图片档尾窗变成 60000）、§D 的「观察尾窗 300000 ms」红。
 *   m3 把 lib/runtime.js:542 那句「ComfyUI 仍在渲染，别重抽」换成「请重新生成」
 *      ⇒ §D 的诱导语负钉与「仍在渲染」钉同时红。
 *   三步都只在 tmp/ 的隔离副本里做，本仓产品码一个字都不许动；副本跑完删掉。
 *
 * §E.4 六条里属于本套件的：1（请求次数恰 1）、2（尾窗具名 + 推导注释）、4（尾窗耗尽才 throw 且文案含
 * promptId）、5 的错误映射在 tests/verify-0.9.5-interrupt.mjs 那边钉；3（归属闸）队长裁定不做；
 * 6（真机日志不出现插件发起的全局打断）离线落不了，见那套件的 NOTE 段。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { deflateSync } from "node:zlib";
import { createSettingsStore, DEFAULT_IMAGE_TIMEOUT_MIN, DEFAULT_VIDEO_TIMEOUT_MIN, MINUTE_MS } from "../lib/settings.js";
import {
	DEFAULT_COMFY_JOB_TIMEOUT_MS,
	DEFAULT_COMFY_VIDEO_TIMEOUT_MS,
	JOB_TAIL_STAGE_TEXT,
	JOB_TAIL_WINDOW_FLOOR_MS,
	busJobAttribution,
	finalizeVideoRun,
	jobTailWindowMs,
	jobTimeoutReceiptText,
	resolveJobTimeoutMinutes,
	resolveJobTimeoutMs,
	setSettingsStore,
	submitAndTrack,
	trackPrompt,
} from "../lib/runtime.js";
/* latentChannelPlan 住在 lib/twopass.js（runtime 只是它的调用方之一）——§H 拿它做「归档承诺与通道判定同源」
   的同源对照，不自己编一个布尔。 */
import { latentChannelPlan } from "../lib/twopass.js";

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
const has = (haystack, needle, what) => ok(String(haystack).includes(needle), `${what} —— 应在「${needle}」处命中`, `实得「${String(haystack).replace(/\n/g, " ⏎ ").slice(0, 400)}」`);
const countOf = (hay, needle) => hay.split(needle).length - 1;

/* #10 契约里点名禁止的说法（诱导重抽）。这套 needle 是【判据】，不是文案的一部分：
   改文案前先想清楚每一枚为什么在那儿 —— 这一发还在 ComfyUI 里跑，让用户重抽等于把同一份工作重交一遍。 */
const INDUCEMENT = ["重新生成", "请重新", "再试一次", "重试", "重新提交", "再来一次", "重新抽", "重跑一次"];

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
const makePng = (w, h, fill = 90) => {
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

/* ---------------------------------------------------------------- §A 源码钉 */
{
	const rt = readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8");
	/* 尾窗必须是【具名常量】且注释里写了推导（验收②），不是一个裸的 +300000。 */
	has(rt, "export const JOB_TAIL_WINDOW_FLOOR_MS = 300_000;", "§A 尾窗地板值是具名导出的常量（不是内联魔法数）");
	has(rt, "return Math.max(JOB_TAIL_WINDOW_FLOOR_MS, Math.floor(n / 3));", "§A 尾窗 = max(地板, 档位/3)：推导只写在一处（jobTailWindowMs）");
	eq(countOf(rt, "return Math.max(JOB_TAIL_WINDOW_FLOOR_MS, Math.floor(n / 3));"), 1, "§A 这条推导全仓只有一处（调用点不许自己再算一套）");
	has(rt, "const tailWindowMs = resume === null ? 0 : jobTailWindowMs(waitMs);", "§A 尾窗按【调用点算好的 waitMs】推 ⇒ 取档口径仍然只有 resolveJobTimeoutMs 一处（#20 的钉不破）");
	has(rt, "const tailDeadline = Date.now() + tailWindowMs;", "§A 尾窗只有一个截止判点（主窗口 deadline 之外的第二个，不排第三段）");
	eq(countOf(rt, "Date.now() + tailWindowMs"), 1, "§A 判点恰 1 次");
	has(rt, "export async function trackPrompt(baseUrl, promptId, clientId, graph, bus, jobId, { signal, timeoutMs, onAbort } = {}, resume = null)", "§A 把手包走第八参数 resume（窄调用方缺席 = 没有尾窗，stream-safety §9 那条 regex 也因此不受影响）");
	has(rt, "timeoutMin: resolveJobTimeoutMinutes(kind),", "§A 工具路把档位分钟数交给回执（换算不在回执里重做一遍）");
	has(rt, "serverDir: `temp|output/${SAVE_PREFIX_ROOT}/${kind}/`,", "§A 服务端目录的口径交给回执：temp / output 两条都给，落在哪一条由面板「ComfyUI 保存副本」决定");
	/* 首行必须逐字保留 0.9.4 及之前那句（既有日志与断言靠它 grep），把手接在后面。 */
	has(rt, "`ComfyUI job did not finish within ${waitMs} ms（观察尾窗 ${tailMs} ms 也已用尽：这一发总共等待 ${waitedMs} ms）`", "§A 回执首行保留 0.9.4 原文 + 总等待（老日志不断链）");
	has(rt, "`promptId=${promptId}`", "§A 回执交得出 promptId（§D-1 缺的第一件把手）");
	has(rt, "`baseUrl=${trimBase(baseUrl)}`", "§A 回执交得出 baseUrl（#18 远程场景取回也靠它）");
	has(rt, "`服务端目录=${serverDir}", "§A 回执交得出服务端目录（§D-2 找不回来的那件把手）");
	has(rt, "ComfyUI 仍在渲染，别重抽", "§A 契约要求的『仍在渲染，别重抽』在源码里（措辞本身也是判据）");
	/* 首行原文之外，窄调用方那条 throw 必须还在（tests/verify-stream-safety.mjs:647 钉着）。 */
	has(rt, "throw new Error(`ComfyUI job did not finish within ${waitMs} ms`);", "§A 无 resume 的窄调用方仍然是原来那句（尾窗不是全局开关）");
	/* 尾窗期间不许造新的 bus state / 新键名（verify-retry-route 的作业快照键集钉着）。 */
	has(rt, 'bus.update(jobId, { state: "running", stage: JOB_TAIL_STAGE_TEXT });', "§A 进尾窗只改写既有的 stage 字段（不新增 state、不新增键名）");
	eq(countOf(rt, "JOB_TAIL_STAGE_TEXT"), 2, "§A 尾窗 stage 恰两处 = 1 定义 + 1 使用点（别处不许再写一遍这句话）");
	/* #9 的纪律：尾窗里到终态走的是【同一条】轮询函数，判据不许分叉。 */
	eq(countOf(rt, "const entry = await pollOnce();"), 2, "§A 主窗口与尾窗共用同一条 pollOnce（两处调用点：忘了一处就会把失败作业当成功收）");
	has(rt, 'if (status?.completed === true || (successSeen && entry?.outputs !== undefined)) return entry;', "§A 终态判据一字未改（verify-preview-output:79 钉的就是这条）");
	/* runAttempt 的收尾映射：超时错误走 error，"aborted" 走 canceled（#9 之后仍然只有一处）。 */
	has(rt, 'bus.finish(busJob.id, { state: message === "aborted" ? "canceled" : "error", error: message === "aborted" ? "canceled by user" : message });', "§A 作业终态映射没被 #9 改歪：超时错误 → error、用户取消 → canceled");
	has(rt, 'if (message === "aborted") throw new Error("ComfyUI job canceled");', "§A 用户取消在 attempt 循环里映射成「ComfyUI job canceled」（§E.4 判据 5 的 (a) 走的就是这条，见 §D-note）");
}

/* ---------------------------------------------------------------- §B 推导 */
{
	eq(JOB_TAIL_WINDOW_FLOOR_MS, 5 * MINUTE_MS, "§B 地板值就是 5 分钟（跟 lib/settings.js 的 MINUTE_MS 对表，不是又造一个时间单位）");
	eq(jobTailWindowMs(DEFAULT_COMFY_JOB_TIMEOUT_MS), 300_000, "§B 图片档 900000ms → 尾窗 300000ms（900s + 300s）");
	eq(jobTailWindowMs(DEFAULT_COMFY_VIDEO_TIMEOUT_MS), 900_000, "§B 视频档 2700000ms → 尾窗 900000ms（2700s + 900s：真机二采 914,810ms 落在总等待之内）");
	eq(DEFAULT_COMFY_JOB_TIMEOUT_MS + jobTailWindowMs(DEFAULT_COMFY_JOB_TIMEOUT_MS), 1_200_000, "§B 图片档这一发的总等待 = 20 分钟");
	eq(DEFAULT_COMFY_VIDEO_TIMEOUT_MS + jobTailWindowMs(DEFAULT_COMFY_VIDEO_TIMEOUT_MS), 3_600_000, "§B 视频档这一发的总等待 = 60 分钟");
	eq(jobTailWindowMs(45_000), JOB_TAIL_WINDOW_FLOOR_MS, "§B LEGACY 覆盖把档位压短时（45s/3=15s 没有观察价值）⇒ 吃地板值");
	eq(jobTailWindowMs(0), JOB_TAIL_WINDOW_FLOOR_MS, "§B 档位算不出来（0）时也给地板值：没尾窗的前提是调用方不想要，不是档位缺失");
	eq(jobTailWindowMs(Number.NaN), JOB_TAIL_WINDOW_FLOOR_MS, "§B 非有限值同样落到地板值（不产生 NaN 截止点）");
	eq(resolveJobTimeoutMinutes("video"), DEFAULT_VIDEO_TIMEOUT_MIN, "§B 档位分钟数与 lib/settings.js 同源（回执不许自己印一个数）");
	eq(resolveJobTimeoutMinutes("image"), DEFAULT_IMAGE_TIMEOUT_MIN, "§B 图片档分钟数同源");
	/* 两档的标签按【档】写：tts / edit / outpaint 在 resolveJobTimeoutMs 里吃的就是图片档，
	   给它们印「语音档 / 编辑档」等于凭空造第三档。 */
	for (const k of ["image", "edit", "outpaint", "tts"]) {
		has(jobTimeoutReceiptText({ waitMs: 900_000, tailMs: 300_000, promptId: "p", baseUrl: "http://x", kind: k, timeoutMin: 15, serverDir: `temp|output/dsh-comfyui/${k}/` }), `档位：图片档 15 分钟 + 观察尾窗 5 分钟`, `§B kind=${k} 的回执念「图片档」（两档只有两档）`);
	}
	has(jobTimeoutReceiptText({ waitMs: 2_700_000, tailMs: 900_000, promptId: "p", baseUrl: "http://x", kind: "video", timeoutMin: 45, serverDir: "temp|output/dsh-comfyui/video/" }), "档位：视频档 45 分钟 + 观察尾窗 15 分钟", "§B video 念「视频档」");
	const legacy = jobTimeoutReceiptText({ waitMs: 45_000, tailMs: 300_000, promptId: "p", baseUrl: "http://x", kind: "image", timeoutMin: 15, serverDir: "temp|output/dsh-comfyui/image/" });
	has(legacy, "这一发实际按显式覆盖的 45000 ms 计时，不是上面那一档", "§B LEGACY 覆盖时如实点名「这不是图片档」（不能让用户以为 45000 是档位）");
}

/* ---------------------------------------------------------------- 假 ComfyUI + 假时钟
   每次 /history 把时钟推 POLL_STEP_MS（1 分钟）⇒ 图片档主窗口 = 15 次轮询、尾窗 = 5 次；
   视频档 = 45 + 15。这两个数是【代码里的档位】算出来的，夹具只负责推时钟。 */
const POLL_STEP_MS = 60_000;
const IMAGE_MAIN_POLLS = Math.floor(DEFAULT_COMFY_JOB_TIMEOUT_MS / POLL_STEP_MS);
const IMAGE_TAIL_POLLS = Math.floor(jobTailWindowMs(DEFAULT_COMFY_JOB_TIMEOUT_MS) / POLL_STEP_MS);
const VIDEO_MAIN_POLLS = Math.floor(DEFAULT_COMFY_VIDEO_TIMEOUT_MS / POLL_STEP_MS);
const VIDEO_TAIL_POLLS = Math.floor(jobTailWindowMs(DEFAULT_COMFY_VIDEO_TIMEOUT_MS) / POLL_STEP_MS);

const realNow = Date.now.bind(Date);
const realSetTimeout = global.setTimeout;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;
global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, Math.min(Number(ms) || 0, 1), ...rest);

const scratch = mkdtempSync(joinPath(tmpdir(), "dsh-095-resume-"));
setSettingsStore(createSettingsStore(joinPath(scratch, "settings-empty"), { log: { warn() {} } })); // 空的 ⇒ 验的是出厂两档
const pngBytes = makePng(8, 6, 210);
const graph = { "9": { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "dsh-095-probe" } } };

let server = null;
let baseUrl = "";
let mode = "never";
let completesAtPoll = Number.POSITIVE_INFINITY;
let historyPolls = 0;
let promptCount = 0;
let viewCount = 0;
let calls = [];
let issuedPromptId = "";
/* 终态那一次 /history 回的是哪种产物通道：image = SaveImage 的 images；video = VHS_VideoCombine 的
   gifs + 作者自带 SaveLatent 的 latents（§H 的视频档主证要用，图片档各段仍是原那份 payload）。 */
let historyShape = "image";

const startFake = async () => {
	const s = createServer((req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		calls.push(`${req.method} ${url.pathname}`);
		if (req.method === "POST" && url.pathname === "/prompt") {
			req.resume();
			req.on("end", () => {
				promptCount += 1;
				issuedPromptId = `pid-095-${promptCount}`;
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ promptIdShapeGuard: "ok", prompt_id: issuedPromptId }));
			});
			return;
		}
		if (url.pathname.startsWith("/history/")) {
			const pid = decodeURIComponent(url.pathname.slice("/history/".length));
			historyPolls += 1;
			clockOffset += POLL_STEP_MS;
			res.writeHead(200, { "content-type": "application/json" });
			if (mode === "never" || historyPolls < completesAtPoll) {
				res.end("{}");
				return;
			}
			res.end(JSON.stringify({
				[pid]: {
					status: { status_str: "success", completed: true },
					outputs: historyShape === "video"
						? {
							/* 视频档的两条通道：VHS 的成片在 `gifs` 下（lib/runtime.js 的 OUTPUT_FIELD_BY_KEY.videos = "gifs"），
							   作者自带的 SaveLatent 在 `latents` 下；metadata 是节点报的真实时长 / 尺寸（sidecar 取它，不估）。 */
							"9": { gifs: [{ filename: "dsh-095-video_00001_.mp4", subfolder: "", type: "output", metadata: { duration: 15, width: 480, height: 832, fps: 24 } }] },
							"10": { latents: [{ filename: "dsh-095-video-latent_00001_.latent", subfolder: "", type: "output" }] },
						}
						: { "9": { images: [{ filename: "tail-resume.png", subfolder: "", type: "output" }] } },
				},
			}));
			return;
		}
		if (url.pathname === "/view") {
			viewCount += 1;
			res.writeHead(200, { "content-type": "image/png" });
			res.end(Buffer.from(pngBytes));
			return;
		}
		res.writeHead(404, { "content-type": "application/json" });
		res.end("{}");
	});
	await new Promise((r) => s.listen(0, "127.0.0.1", r));
	server = s;
	baseUrl = `http://127.0.0.1:${s.address().port}`;
};
const resetFake = (nextMode, at = Number.POSITIVE_INFINITY, shape = "image") => {
	mode = nextMode;
	completesAtPoll = at;
	historyShape = shape;
	historyPolls = 0;
	promptCount = 0;
	viewCount = 0;
	calls = [];
	issuedPromptId = "";
	clockOffset = 0;
};
const busStub = (transcript) => ({
	start: (job) => transcript.push({ type: "start", id: job.id, polls: historyPolls }),
	update: (id, patch) => transcript.push({ type: "update", id, patch: JSON.parse(JSON.stringify(patch)), polls: historyPolls }),
	finish: (id, patch) => transcript.push({ type: "finish", id, patch: JSON.parse(JSON.stringify(patch)), polls: historyPolls }),
});
const driveTool = async (kind, outDir, g = graph) => {
	const transcript = [];
	const bus = busStub(transcript);
	const busJob = {
		id: "job-095",
		promptId: "",
		workflow: "probe-095",
		kind,
		label: `095 ${kind}`,
		attempt: { index: 1, total: 1 },
		...busJobAttribution({ name: "comfy_generate", agent: { session: { id: "verify-095" } } }),
	};
	bus.start(busJob);
	try {
		const outcome = await submitAndTrack(
			{ get: () => undefined }, // 没有 attachments 服务 ⇒ 预览 / 副本 / 内联三条链路不触发，本段只盯跟踪与落盘
			{}, // 不传 LEGACY ⇒ 吃出厂两档
			{ name: "probe-095" },
			graph,
			kind,
			baseUrl,
			"client-095",
			busJob,
			{ signal: undefined, name: "comfy_generate", agent: { session: { id: "verify-095" } } },
			bus,
			outDir,
			false,
		);
		return { outcome, error: null, transcript };
	} catch (error) {
		return { outcome: null, error: error instanceof Error ? error.message : String(error), transcript };
	}
};

/* 判据函数：§C 的判据抽出来，§G 才能打在退化夹具上（证明这套断言真的有鉴别力，不是在看夹具本身）。 */
function judgeResume(transcript, opts) {
	const problems = [];
	const tailUpdates = transcript.filter((e) => e.type === "update" && e.patch?.stage === JOB_TAIL_STAGE_TEXT);
	if (tailUpdates.length !== 1) problems.push(`尾窗 stage 更新数 = ${tailUpdates.length}（应恰 1：总线要说得出「进尾窗了」）`);
	for (const u of tailUpdates) {
		if (u.polls < opts.mainPolls) problems.push(`尾窗 stage 出现在第 ${u.polls} 次轮询，早于主窗口耗尽（${opts.mainPolls} 次）⇒ 那不是尾窗`);
		if (!Object.keys(u.patch).every((k) => opts.allowedKeys.includes(k))) problems.push(`尾窗补丁出现新键名：${Object.keys(u.patch).join(",")}`);
	}
	if (!transcript.some((e) => e.type === "finish" && e.patch?.state === "done")) problems.push("作业没有以 done 收尾");
	if (transcript.some((e) => e.patch?.state === "error" || e.patch?.state === "canceled")) problems.push("作业被记成 error / canceled（尾窗内到终态不该这样）");
	if (transcript.some((e) => e.type === "update" && typeof e.patch?.files === "number")) problems.push("files 不是数组（快照形状变了）");
	return problems;
}
const judgePromptOnce = (list) => (list.filter((line) => line === "POST /prompt").length === 1 ? [] : [`/prompt 次数 = ${list.filter((line) => line === "POST /prompt").length}（超时之后不许重投，必须恰 1）`]);

try {
	await startFake();

	/* ---------------------------------------------------------------- §C 主证：尾窗内到终态（#9） */
	const outC = joinPath(scratch, "out-c");
	mkdirSync(outC);
	resetFake("complete", IMAGE_MAIN_POLLS + 2); // 终态落在主窗口之后的第 2 次轮询 = 落在尾窗内
	const c = await driveTool("image", outC);
	eq(c.error, null, "#9 终态落在尾窗内 ⇒ 这一发不该报错（老写法在这里 throw，产物就丢了）", `实得「${String(c.error).split("\n")[0]}」`);
	ok(c.outcome !== null, "#9 交回的是产物（不是异常）");
	eq(promptCount, 1, "#9 /prompt 请求次数恰 1（超时之后【没有】重新提交、没有换 promptId）");
	ok(historyPolls > IMAGE_MAIN_POLLS, `#9 主窗口（${IMAGE_MAIN_POLLS} 次轮询 = 900000ms）之后还在按同一枚 promptId 轮询 /history（实得 ${historyPolls} 次）`);
	eq(historyPolls, IMAGE_MAIN_POLLS + 2, "#9 续轮询的段数就是「差一点」那一截（不多不少：终态一到就收，不空转到尾窗耗尽）");
	ok(c.outcome?.promptId === issuedPromptId, `#9 收产物用的还是【同一枚】 promptId（${issuedPromptId}）`);
	eq(c.outcome?.files?.length, 1, "#9 走的是既有收产物链：一份落盘产物");
	ok(c.outcome?.files?.[0] && existsSync(c.outcome.files[0]), "#9 产物真的在盘上（不是只回了个名字）");
	eq(viewCount, 1, "#9 取回走的是 baseUrl 的 /view（真下载链，不是本地目录可见性 ⇒ #18 远程场景同理）");
	const problemsC = judgeResume(c.transcript, { mainPolls: IMAGE_MAIN_POLLS, allowedKeys: ["state", "value", "max", "stage", "promptId", "files"] });
	ok(problemsC.length === 0, `#9 尾窗期间的作业总线判据${problemsC.length === 0 ? "成立" : "不成立"}`, problemsC.join("；"));
	const cTail = c.transcript.filter((e) => e.type === "update" && e.patch?.stage === JOB_TAIL_STAGE_TEXT);
	eqJson(cTail[0]?.patch ?? {}, { state: "running", stage: JOB_TAIL_STAGE_TEXT }, "#9 尾窗的可见状态只改写既有的 state/stage 两个键（不新增事件 kind / 键名，verify-retry-route 的快照契约不破）");
	eq(cTail[0]?.polls, IMAGE_MAIN_POLLS, `#9 尾窗状态写在主窗口耗尽的那一刻（第 ${IMAGE_MAIN_POLLS} 次轮询之后），不是提前、也不是补发`);
	ok(String(cTail[0]?.patch?.stage).includes("promptId") && String(cTail[0]?.patch?.stage).includes("没有重投"), "#9 这句话本身要能让人看出「还在看这一发、没有重投」（客户端 stage 是给人读的）");
	const finishC = c.transcript.find((e) => e.type === "finish");
	eqJson(Object.keys(finishC?.patch ?? {}).sort(), ["files", "max", "state", "value"], "#9 finish 补丁的键集一字未改（多了尾窗专属键就会撞 SSE 快照的 eqJson）");
	ok(!JSON.stringify(c.outcome).includes("did not finish within"), "#9 成功回执里不出现超时字样（超时没被当成失败塞进结果）");

	/* 对照组：终态落在主窗口【之内】⇒ 压根不该进尾窗（证明 §C 的红不是夹具常绿）。 */
	const outCtl = joinPath(scratch, "out-ctl");
	mkdirSync(outCtl);
	resetFake("complete", IMAGE_MAIN_POLLS);
	const ctl = await driveTool("image", outCtl);
	eq(ctl.error, null, "对照组 主窗口内完成 ⇒ 正常成功（这条绿说明 §C 的红不是夹具本身坏了）");
	eq(ctl.transcript.filter((e) => e.type === "update" && e.patch?.stage === JOB_TAIL_STAGE_TEXT).length, 0, "对照组 没进尾窗就没有尾窗状态（尾窗不是每次作业都发的例行更新）");
	eq(historyPolls, IMAGE_MAIN_POLLS, `对照组 主窗口内就收（实得 ${historyPolls} 次轮询）`);

	/* ---------------------------------------------------------------- §D 尾窗耗尽（#10） */
	resetFake("never");
	const d = await driveTool("image", joinPath(scratch, "out-d"));
	const msg = String(d.error ?? "");
	const lines = msg.split("\n");
	has(msg, "ComfyUI job did not finish within 900000 ms", "#10 首行保留 0.9.4 那句原文（日志 / 断言不断链）", `实得首行「${lines[0]}」`);
	has(msg, "观察尾窗 300000 ms 也已用尽：这一发总共等待 1200000 ms", "#10 说清「已经多看了 5 分钟、总共等了 20 分钟」（档位 + 尾窗都在，不让人以为 900000 就是全部）");
	has(msg, "promptId=pid-095-1", "#10 交出 promptId（可以拿去 History 面板接着看）");
	has(msg, "baseUrl=" + baseUrl, "#10 交出 baseUrl（远程机器上取回产物就靠它）");
	has(msg, "服务端目录=temp|output/dsh-comfyui/image/", "#10 交出服务端目录 temp|output/dsh-comfyui/<kind>/（§D-2 找不回来的那件把手）");
	has(msg, "默认落在 ComfyUI 的 temp 下", "#10 目录两口径要说清：没勾「ComfyUI 保存副本」落在 temp");
	has(msg, "才落在 output 下", "#10 勾了才落在 output（README / GUIDE 的口径一致）");
	has(msg, "取回一律走上面那个 baseUrl 的 /view", "#10 取回不依赖那台机器的目录可见性（#18 远程场景）");
	has(msg, "档位：图片档 15 分钟 + 观察尾窗 5 分钟", "#10 已等待档位写成人话（分钟数与 lib/settings.js 同源）");
	has(msg, "ComfyUI 仍在渲染，别重抽", "#10 契约点名的那句『ComfyUI 仍在渲染，别重抽』");
	has(msg, "也没有第二次提交（/prompt 只发过一次）", "#10 明确没有重投（用户才不会以为要多抽一次）");
	for (const w of INDUCEMENT) {
		ok(!msg.includes(w), `#10 回执【不许】出现诱导重抽的说法「${w}」`, `实得「${msg.replace(/\n/g, " ⏎ ").slice(0, 400)}」`);
	}
	eq(promptCount, 1, "#10 尾窗耗尽这一路 /prompt 也只发过一次（观察 ≠ 重投）");
	eq(historyPolls, IMAGE_MAIN_POLLS + IMAGE_TAIL_POLLS, `#10 尾窗耗尽 = 主窗口 ${IMAGE_MAIN_POLLS} 次 + 尾窗 ${IMAGE_TAIL_POLLS} 次轮询（不多不少：不会无限轮询）`, `实得 ${historyPolls}`);
	const dTail = d.transcript.filter((e) => e.type === "update" && e.patch?.stage === JOB_TAIL_STAGE_TEXT);
	eq(dTail.length, 1, "#10 耗尽这一路也只有一个尾窗状态点（不是每次轮询刷一行刷屏）");
	ok(!calls.some((line) => line.includes("interrupt")), "#9/#10 超时路径【不发】打断（作业还在跑，发打断就等于把能收到的产物打掉）", `实得请求序列 ${calls.join(" | ")}`);
	ok(calls.every((line) => line === "POST /prompt" || line === "GET /ws" || line.startsWith("GET /history/") || line === "GET /view"), "#10 观察尾窗只多打了 /history 这一条腿（没有去戳别的端点）", `实得 ${[...new Set(calls)].join(", ")}`);
	const dCalls = [...calls]; // §G 的负控要打在「工具路超时这一路」的序列上（§F 之后 calls 会被换掉）

	/* ---------------------------------------------------------------- §E 视频档形态 */
	resetFake("never");
	const e = await driveTool("video", joinPath(scratch, "out-e"));
	const emsg = String(e.error ?? "");
	has(emsg, "ComfyUI job did not finish within 2700000 ms", "#20/#10 视频档主窗口 = 45 分钟（回执念的是这一发的档位，不是图片档）");
	has(emsg, "观察尾窗 900000 ms 也已用尽：这一发总共等待 3600000 ms", "#10 视频档尾窗 15 分钟、总等待 60 分钟（真机二采 914,810ms 落在这个窗口之内）");
	has(emsg, "档位：视频档 45 分钟 + 观察尾窗 15 分钟", "#10 视频档标签按【档】写");
	has(emsg, "服务端目录=temp|output/dsh-comfyui/video/", "#10 目录里的 <kind> 就是 video（跟落盘前缀同源，不是文案里编的路径）");
	eq(historyPolls, VIDEO_MAIN_POLLS + VIDEO_TAIL_POLLS, `#9 视频档的轮询段数 = ${VIDEO_MAIN_POLLS} + ${VIDEO_TAIL_POLLS}`, `实得 ${historyPolls}`);
	eq(promptCount, 1, "#9 视频档超时后同样不重投（长作业最容易误重投的那条路）");
	for (const w of INDUCEMENT) ok(!emsg.includes(w), `#10 视频档回执也不出现「${w}」（诱导语禁令对两档都成立）`);

	/* ---------------------------------------------------------------- §H 视频档「差一点」落在尾窗内
	   （0.9.5 t13 补 §E 的另一半。§E 只跑了视频档【尾窗耗尽】那一半；这一半才是 #9 存在的理由：
	   真机那发二采跑到 914,810 ms 还在跑，离 2,700,000 + 900,000 = 3,600,000 的总等待远得很 —— 它只是
	   差一点（docs/0.9.5-analysis-video-and-interrupt.md §D-2）。老写法在 45 分钟那一刻 throw，用户最后
	   既拿不到成片、也拿不到一采归档：sidecar 没落下 ⇒ locateVideoSidecar 读不到元数据，只能要求
	   「请重新生成」= 诱导重抽。所以这一段把「尾窗内到终态」打在【视频档 + 既有收产物链】上：VHS 的
	   gifs 与作者自带 SaveLatent 的 latents 两条都要照常落盘，SPEC §3 的一采归档也要照常写，
	   命名与主窗口内交付的那一发一字不差。夹具不写死档位：轮询段数仍由代码里的 45 + 15 算出来。） */
	{
		const videoGraph = {
			"9": { class_type: "VHS_VideoCombine", inputs: { images: ["8", 0], format: "auto", filename_prefix: "dsh-095-video" } },
			"10": { class_type: "SaveLatent", inputs: { samples: ["7", 0], filename_prefix: "dsh-095-video-latent" } },
			"8": { class_type: "CreateVideo", inputs: { images: ["7", 0] } },
		};
		const outH = joinPath(scratch, "out-h");
		mkdirSync(outH);
		resetFake("complete", VIDEO_MAIN_POLLS + 2, "video"); // 终态落在 45 分钟主窗口之后的第 2 次轮询 = 落在 15 分钟尾窗之内
		const h = await driveTool("video", outH, videoGraph);
		eq(h.error, null, "#9 视频档的终态落在尾窗内 ⇒ 这一发不该报错（老写法在 2700000 ms 那一刻 throw，产物就丢了）", `实得「${String(h.error).split("\n")[0]}」`);
		ok(h.outcome !== null, "#9 视频档交回的是产物，不是异常");
		eq(promptCount, 1, "#9 视频档尾窗内成功这一路 /prompt 也恰 1 次（观察不是重投）");
		eq(historyPolls, VIDEO_MAIN_POLLS + 2, `#9 视频档续轮询的段数就是「差一点」那一截（主窗 ${VIDEO_MAIN_POLLS} 次 + 尾窗里 2 次，终态一到就收）`, `实得 ${historyPolls}`);
		ok(h.outcome?.promptId === issuedPromptId, `#9 收产物用的还是【同一枚】 promptId（${issuedPromptId}）`);
		eq(h.outcome?.files?.length, 2, "#9 视频档的收产物链收两条：VHS 的成片（gifs 通道）+ SaveLatent 落的 .latent");
		for (const f of h.outcome?.files ?? []) ok(existsSync(f), `#9 视频产物真的在盘上（${f}），不是只回了个名字`);
		eq(viewCount, 2, "#9 两条产物都是走 baseUrl 的 /view 真下载下来的（不依赖那台机器的目录可见性 ⇒ #18 远程场景同理）");
		eqJson((h.outcome?.artifacts ?? []).map((item) => item.kind), ["video", "latent"], "#9 artifacts 的 kind 是 video + latent（SPEC §3 的归档归属只认这两个 kind + nodeId）");
		const problemsH = judgeResume(h.transcript, { mainPolls: VIDEO_MAIN_POLLS, allowedKeys: ["state", "value", "max", "stage", "promptId", "files"] });
		ok(problemsH.length === 0, "#9 视频档尾窗期间的作业总线判据成立", problemsH.join("；"));
		const hTail = h.transcript.filter((ev) => ev.type === "update" && ev.patch?.stage === JOB_TAIL_STAGE_TEXT);
		eq(hTail.length, 1, "#9 视频档也只有一个尾窗状态点（45 分钟那一档不该按轮询刷 15 行）");
		eq(hTail[0]?.polls, VIDEO_MAIN_POLLS, `#9 视频档的尾窗状态写在 45 分钟主窗口耗尽的那一刻（第 ${VIDEO_MAIN_POLLS} 次轮询之后）`);
		const finishH = h.transcript.find((ev) => ev.type === "finish");
		eqJson(Object.keys(finishH?.patch ?? {}).sort(), ["files", "max", "state", "value"], "#9 视频档 finish 的键集与图片档一字不差（SSE 快照契约不破）");
		eq(finishH?.patch?.state, "done", "#9 视频档作业以 done 收尾（尾窗内到终态既不是 error 也不是 canceled）");
		ok(!JSON.stringify(h.outcome).includes("did not finish within"), "#9 尾窗内成功的视频回执里不出现超时字样（#10 那张回执只在连尾窗也用尽时才生成）");
		/* SPEC §3 的一采归档：submitAndTrack 自己【不写】sidecar（写者是 lib/runtime.js:2502 的高层 run），
		   所以这里照产品那样显式走一次 finalizeVideoRun —— 断的是「尾窗内交付的这一发，归档与 latent 命名
		   跟主窗口内交付的那一发完全同一套」，不是重断 finalizeVideoRun 的字段语义（那由
		   tests/verify-seed-sidecar.mjs / verify-av-latent-channel.mjs 钉）。 */
		const hState = {
			kind: "video",
			entry: { name: "probe-095-video" },
			graph: videoGraph,
			twoPassInfo: { twoPass: true, latentReserve: false, hasSaveLatent: true, hasLoadLatent: false },
			params: { seed: 4242, duration: 15, prompt: "一只跑动的狗" },
			baseParams: { prompt: "一只跑动的狗" },
			ctx: { logger: { warn() {}, info() {}, error() {} } },
		};
		const finalized = await finalizeVideoRun(hState, h.outcome, { signal: undefined, name: "comfy_video", agent: { session: { id: "verify-095" } } }, false);
		const mp4 = (finalized.files ?? []).find((f) => String(f).endsWith(".mp4"));
		ok(typeof mp4 === "string" && existsSync(mp4), "#9 成片在 files 里、也在盘上（归档与二采都按它找）");
		eqJson(finalized.sidecars, [`${String(mp4).slice(0, String(mp4).length - 4)}.json`], "SPEC §3：一采归档写在成片同一个 stem 旁（推进二采靠它）");
		ok(finalized.sidecars?.[0] && existsSync(finalized.sidecars[0]), "归档真的落盘了（§D-2 那次没落下 sidecar，二采读不到元数据，才逼出「请重新生成」那句诱导语）");
		const arc = JSON.parse(readFileSync(finalized.sidecars[0], "utf8"));
		eq(arc.stage, "1", "尾窗内交付的这一发，归档仍标 stage=\"1\"（尾窗不改归档语义）");
		eq(arc.promptId, issuedPromptId, "归档里的 promptId == 观察尾窗一路盯的那一发 == #10 超时把手要交出去的那枚 id（三处同一枚，不会各记一枚）");
		eq(arc.videoFile, "dsh-095-video_00001_.mp4", "videoFile 存 stem 相对名（tmp → sessions 晋升之后仍找得回）");
		eq(arc.latentFile, "dsh-095-video_00001_.latent", "SPEC §3/§4：latent 改名成成片同 stem（0.2.1 的布局，旧归档不需要迁移）");
		ok(existsSync(joinPath(outH, "dsh-095-video_00001_.latent")), "改名后的 .latent 在盘上、就在成片旁边（二采从它起跑，不重跑一采）");
		ok(!existsSync(joinPath(outH, "dsh-095-video-latent_00001_.latent")), "ComfyUI 的原名不留档（两份名字 = 二采要猜读哪一份）");
		eq(arc.latentNodeId, "10", "归档记下 latent 是哪个节点写的（两遍图里这是归属的唯一根据）");
		eq(finalized.latentMode, "plain", "单路 latent 归档记 latentMode=plain（t4 删伴生 .latent 按它认那一路）");
		eq(arc.latentReserve, latentChannelPlan(videoGraph, hState.twoPassInfo).mode !== "none", "归档承诺的 latent 通道与这次的通道判定同源（不在归档里另编一个布尔）");
		/* 自证有鉴别力（沿用 §G 的打法，判据本身一字不动）：
		   n1 抹掉视频档的尾窗 stage ⇒ 同一条 judgeResume 必须红；
		   n2 把同一条判据打在 §E 那一发（视频档耗尽）上也必须红（绿就说明它在常绿）。 */
		const degradedH = h.transcript.filter((ev) => !(ev.type === "update" && ev.patch?.stage === JOB_TAIL_STAGE_TEXT));
		const pH = judgeResume(degradedH, { mainPolls: VIDEO_MAIN_POLLS, allowedKeys: ["state", "value", "max", "stage", "promptId", "files"] });
		ok(pH.length > 0, "§H 负控 n1：抹掉视频档的尾窗 stage，判据必须红（绿就说明它只是在看产物存不存在）", `实得问题数 ${pH.length}`);
		const pE = judgeResume(e.transcript, { mainPolls: VIDEO_MAIN_POLLS, allowedKeys: ["state", "value", "max", "stage", "promptId", "files"] });
		ok(pE.length > 0, "§H 负控 n2：同一条判据打在 §E 那一发（连尾窗也用尽）必须红（绿 = 判据没有鉴别力）", `实得问题数 ${pE.length}`);
	}

	/* ---------------------------------------------------------------- §F 窄调用方不吃尾窗 */
	{
		resetFake("never");
		const throwingBus = {
			start: () => {},
			update: () => {
				throw new Error("窄调用方（没有 resume）不该吃到尾窗的总线更新");
			},
			finish: () => {},
		};
		let narrowError = "";
		try {
			// 不交把手包 ⇒ 行为逐字照旧（tests/verify-stream-safety.mjs §9 那条 bus 打 update 就 throw 的桩同一条口径）
			await trackPrompt(baseUrl, "pid-narrow", "client-narrow", graph, throwingBus, "job-narrow", { timeoutMs: 2 * POLL_STEP_MS });
		} catch (error) {
			narrowError = error instanceof Error ? error.message : String(error);
		}
		eq(narrowError, `ComfyUI job did not finish within ${2 * POLL_STEP_MS} ms`, "§F 不经工具路的窄调用方：文案逐字照旧（尾窗不是全局开关，工具路才交把手包）");
		eq(historyPolls, 2, "§F 窄调用方不续尾窗（轮询段数就是 timeoutMs 那段）");
	}

	/* ---------------------------------------------------------------- §G 负控（自证有鉴别力） */
	{
		const degraded1 = c.transcript.filter((ev) => !(ev.type === "update" && ev.patch?.stage === JOB_TAIL_STAGE_TEXT));
		const p1 = judgeResume(degraded1, { mainPolls: IMAGE_MAIN_POLLS, allowedKeys: ["state", "value", "max", "stage", "promptId", "files"] });
		ok(p1.length > 0, "§G 负控 m1a：抹掉尾窗 stage 更新，§C 的总线判据必须红（绿就说明那条断言只是在看产物存不存在）", `实得问题数 ${p1.length}`);
		const degraded2 = [...dCalls, "POST /prompt"];
		const p2 = judgePromptOnce(degraded2);
		ok(p2.length > 0, "§G 负控 m1b：多投一次 /prompt，「恰 1 次」判据必须红", `实得问题数 ${p2.length}`);
		ok(judgePromptOnce(dCalls).length === 0, "§G 负控对照：真跑出来的超时序列在同一个判据下是干净的（红不是判据写歪）", `实得序列 ${dCalls.filter((l) => l === "POST /prompt").length} 次 /prompt`);
		const degraded3 = "ComfyUI job did not finish within 900000 ms（请重新生成）";
		const p3 = INDUCEMENT.filter((w) => degraded3.includes(w));
		ok(p3.length > 0 && !msg.includes("请重新"), "§G 负控 m3：把那句换成「请重新生成」，诱导语判据必须红而现文案不命中", `实得命中 ${p3.join(",")}`);
		ok(jobTailWindowMs(900_000) !== 60_000, "§G 负控 m2 的口径：地板值压成 60000 时 §B 第一条必红（现值 300000 不是巧合）", `实得 ${jobTailWindowMs(900_000)}`);
	}

	/* §D-note：§E.4 判据 5 的 (a) 为什么不在这里断「已按你的请求停止」。
	   插件自己发起的停止在 race 里当场以 "aborted" 落定（abortPromise），history 那条 error 分支读不到它；
	   attempt 循环把它映射成 canceled /「ComfyUI job canceled」（源码钉见 §A）。
	   所以 (a) 的「不是 ComfyUI execution failed」落在 tests/verify-0.9.5-interrupt.mjs §D；
	   在 trackPrompt 里加一条「已按你的请求停止」分支只会是永远走不到的死代码。 */
} finally {
	Date.now = realNow;
	global.setTimeout = realSetTimeout;
	if (server) await new Promise((r) => server.close(r));
	setSettingsStore(null);
	rmSync(scratch, { recursive: true, force: true });
}

console.log(`\nverify-0.9.5-receipt-resume: passed=${checks - failed} failed=${failed} checks=${checks}`);
if (failed > 0) {
	for (const f of fails) console.error(`  FAILED: ${f}`);
	process.exitCode = 1;
} else {
	console.log("ALL PASS");
}
