/* probe-0.9.4-timeout.mjs — I-a（0.9.4）作业超时 15 分钟的同源常量：静态同源 + 运行时生效。
   这不是验收套件（要不要转正为 tests/verify-0.9.4-timeout.mjs 由队长裁定，见 docs/0.9.4-exploration.md §C），
   它回答契约要的两条「经运行时验证」：
     1) 构造 Config 默认对象（schemastery：`Config({})` = 校验 + 填默认，没有 zod 的 .parse）读到的 timeoutMs === 0（0.9.5 #20：0 = 未设置，默认改由两档时间窗给）；显式值仍然压过一切。
     2) 不传 timeoutMs 时 submitAndTrack 走的是同一个兜底 —— 用一个只回空 history 的本地桩服务，
        把假时钟每次轮询推进 1500ms（真 setTimeout 夹到 1ms），于是 900000ms 的 deadline 在几秒内到点，
        trackPrompt 抛出的那句「job did not finish within <waitMs> ms」里的数字就是兜底真正吃进去的值。
   0.9.5 #9 / #10 之后这条探针的下半段跟着改了：工具路（submitAndTrack）交得出把手包，所以超时不再是
   一句裸文案，而是「主窗口 + 观察尾窗」都耗尽之后的那张回执（promptId / baseUrl / 服务端目录 / 档位）。
   两枚数字都仍然来自档位与推导（900000 = 图片档、300000 = max(5 分钟, 档位/3) 的地板），探针不写死它们。
   完整验收在 tests/verify-0.9.5-receipt-resume.mjs（尾窗内到终态走收产物链）与
   tests/verify-0.9.5-interrupt.mjs（定向打断）；这里只留「档位真的吃进去了」这一条同源钉。
   用法：node tests/probe-0.9.4-timeout.mjs   （退出码 0 = 全绿） */
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => readFileSync(join(ROOT, ...p), "utf8");
const RUNTIME = read("lib", "runtime.js");
const INDEX = read("index.js");
const GUIDE = read("docs", "GUIDE.md");
const DEV = read("docs", "DEV-README.md");
const README = read("README.md");
const CORDIS = read("cordis.patch.yml");

let pass = 0;
const fails = [];
const ok = (cond, label, extra = "") => {
	if (cond) { pass += 1; console.log(`  ✔ ${label}`); } else { fails.push(label); console.log(`  ✘ ${label}${extra ? ` — ${extra}` : ""}`); }
};
const countOf = (hay, needle) => hay.split(needle).length - 1;

console.log("— 静态：同源常量 —");
ok(countOf(RUNTIME, "export const DEFAULT_COMFY_JOB_TIMEOUT_MS = 900_000;") === 1, "runtime.js 里那枚导出恰 1 次");
ok(countOf(RUNTIME, "timeoutMs: resolveJobTimeoutMs(config, kind),") === 1, "submitAndTrack 的取档只有一行（0.9.5 #20：改由 resolveJobTimeoutMs 按 kind 取两档）");
ok(countOf(RUNTIME, "timeoutMs: config.timeoutMs ?? DEFAULT_COMFY_JOB_TIMEOUT_MS,") === 0, "旧的 `?? 那枚常量` 兜底链不在调用点复活（「谁赢」只在一处裁决，#20）");
ok(!RUNTIME.includes("?? 300000"), "runtime.js 里没有 `?? 300000` 残留");
ok(countOf(RUNTIME, "= 900_000") === 1, "runtime.js 里赋 900_000 的地方恰 1 处（注释里那句提及不算赋值）", `实得 ${countOf(RUNTIME, "= 900_000")}`);
ok(countOf(INDEX, ".default(DEFAULT_COMFY_JOB_TIMEOUT_MS)") === 0 && /timeoutMs:[\s\S]{0,240}?\.default\(0\)/.test(INDEX), "index.js 的 zod 默认不再是那枚毫秒常量（0.9.5 #20：默认 0 = 未设置，两档才是默认来源）");
ok(!INDEX.includes('import { DEFAULT_COMFY_JOB_TIMEOUT_MS } from "./lib/runtime.js";'), "index.js 不再 import 那枚常量（默认换了来源，#20；过去这条钉的是「同源靠这条 import」）");
ok(!INDEX.includes("900000") && !INDEX.includes("900_000"), "index.js 全文没有第二个 900000 字面量");
ok(!INDEX.includes("default(300000)") && !RUNTIME.includes("300000") && !INDEX.includes("300000"), "两文件里 300000 一处不剩（连注释都没有）");
ok(!RUNTIME.includes("timeoutMsByKind") && !INDEX.includes("timeoutMsByKind") && !RUNTIME.includes("JOB_TIMEOUT_BY_KIND"), "没有 per-kind 超时映射");
ok(countOf(RUNTIME, "submitAndTrack(") === 2, "submitAndTrack( 全文恰 2 次 = 1 定义 + 1 调用点 ⇒ 一发一次计时没有第二条路", `实得 ${countOf(RUNTIME, "submitAndTrack(")}`);
/* 0.9.5 #9：观察尾窗的推导与判点也得同源（跟上面「谁赢只裁决一处」是同一条纪律）。 */
ok(countOf(RUNTIME, "return Math.max(JOB_TAIL_WINDOW_FLOOR_MS, Math.floor(n / 3));") === 1, "#9 尾窗 = max(地板, 档位/3) 的推导只有一处（jobTailWindowMs），调用点不许自己再算一套", `实得 ${countOf(RUNTIME, "return Math.max(JOB_TAIL_WINDOW_FLOOR_MS, Math.floor(n / 3));")}`);
ok(countOf(RUNTIME, "Date.now() + tailWindowMs") === 1, "#9 尾窗只有一个截止判点（主窗口那条 deadline 之外不许再排第二个）", `实得 ${countOf(RUNTIME, "Date.now() + tailWindowMs")}`);
ok(countOf(RUNTIME, "for (let attempt = 1; attempt <= count; attempt += 1)") === 1, "多抽 = attempt 循环里 N 次顺序提交（每发各算一发）");

console.log("— 静态：文档与真机护栏 —");
ok(GUIDE.includes("900000") && !GUIDE.includes("| `timeoutMs` | `300000` |"), "GUIDE 配置表已换 900000");
ok(GUIDE.includes("一发一次计时") && GUIDE.includes("两段各算一发"), "GUIDE 写明一发一次计时 + 两段式两段各计时");
ok(DEV.includes("900000") && !DEV.includes("| `timeoutMs` | `300000` |"), "DEV-README 配置表已换 900000");
ok(DEV.includes("两段各自计时") && DEV.includes("DEFAULT_COMFY_JOB_TIMEOUT_MS"), "DEV-README 写明两段各计时并点名同源常量");
ok(!README.includes("| `timeoutMs` |"), "README 用户配置表仍然没有 timeoutMs 行");
ok(!/^[ \t]*timeoutMs:/m.test(CORDIS), "仓根 cordis.patch.yml 里【不得】再出现 timeoutMs（0.9.5 #20：它是 LEGACY 毫秒覆盖，出厂带着就把所有 kind 钉回 15 分钟、视频档 45 分钟直接失效；只有用户自己要硬覆盖才该在自己的补丁里写）");
ok(CORDIS.includes("imageTimeoutMin") && CORDIS.includes("videoTimeoutMin") && CORDIS.includes("LEGACY"), "cordis.patch.yml 原位留了一段说明：两档在设置里（imageTimeoutMin / videoTimeoutMin），timeoutMs 是 LEGACY 覆盖");
ok(GUIDE.includes("不是整次调用共用一个 15 分钟预算") && DEV.includes("不是整次调用共用一个 15 分钟预算"), "两份文档写清：count>1 每发各自起表，共用的是同一个【默认值】、不是整次调用的一个预算（代码事实：attempt 循环里每发一次 submitAndTrack）");
/* 真机护栏（#R-1）：配置文件里【显式】写过的 timeoutMs 压过代码默认 ⇒ 只改代码默认，本机仍吃旧值。
   仓根那份已收进 I-a 范围（上面那条是判据）；本机 profile 在工作区外、探针只能读，
   所以它仍然只做诊断、不做判据：跑探针的人会看到「这次到底能不能验到 15 分钟」。 */
for (const [who, p] of [["仓根 cordis.patch.yml", join(ROOT, "cordis.patch.yml")], ["本机 profile cordis.patch.yml", "C:/Users/Administrator/.dsh/profiles/desktop/cordis.patch.yml"]]) {
	let src = "";
	try {
		src = readFileSync(p, "utf8");
	} catch {
		console.log(`  · ${who}：读不到（不算失败）`);
		continue;
	}
	const hits = src.split(/\r?\n/).map((line, i) => [i + 1, line]).filter(([, line]) => /^\s*timeoutMs:/.test(line));
	if (hits.length === 0) {
		console.log(`  · ${who}：没有显式 timeoutMs 行 ⇒ 吃两档时间窗（image 15min / video 45min，#20）`);
		continue;
	}
	for (const [n, line] of hits) {
		const v = Number(line.replace(/#.*$/, "").split(":").slice(1).join(":").trim());
		console.log(`  · ${who}:${n} 显式 timeoutMs: ${v} ⇒ LEGACY 覆盖【压过两档】：这台机器上所有 kind 一律钉在 ${v} ms（要按 kind 放宽就删掉这行，0.9.5 #20）`);
	}
}

console.log("— 运行时：Config 默认 —");
const { Config } = await import("../index.js");
const { DEFAULT_PROMPT_TIMEOUT_MS, setSettingsStore, trackPromptTimeoutMs, submitAndTrack, resolveJobTimeoutMs } = await import("../lib/runtime.js");
const { createSettingsStore } = await import("../lib/settings.js");
/* 0.9.5 #20：注入一枚【空的】临时 settings store ⇒ 探针验的是「什么都没配时窗口是多少」，
   不会被这台机器上用户改过的 imageTimeoutMin 带偏（环境耦合的钉不叫判据），也不去碰真数据目录。 */
const probeStoreDir = mkdtempSync(join(tmpdir(), "dsh-probe-timeout-"));
setSettingsStore(createSettingsStore(probeStoreDir, { log: { warn() {} } }));
/* schemastery（index.js:20 `import z from "@deepseek-ai/schemastery"`）：Config 本身就是一张 schema，
   调用它 = 校验 + 填默认；Config.dict[key] 是那一个字段的校验函数，meta.default 是面板读的那份默认。
   （没有 zod 的 .parse —— 之前按 zod 写探针就是这里炸的。） */
const cfgEmpty = Config({});
const cfgExplicit = Config({ timeoutMs: 45000 });
ok(cfgEmpty.timeoutMs === 0, "Config({}) ⇒ timeoutMs = 0（0.9.5 #20：0 = 未设置，默认改由两档时间窗给）", `实得 ${cfgEmpty.timeoutMs}`);
ok(cfgExplicit.timeoutMs === 45000, "显式 timeoutMs 仍然压过默认", `实得 ${cfgExplicit.timeoutMs}`);
ok(Config.dict.timeoutMs.meta.default === 0, "Config.dict.timeoutMs.meta.default = 0（宿主配置界面读的就是这份：0 = 未设置，#20）", `实得 ${Config.dict.timeoutMs.meta.default}`);
ok(Config.dict.timeoutMs(undefined) === 0, "字段级校验：没给 ⇒ 0（未设置，两档说话，#20）", `实得 ${Config.dict.timeoutMs(undefined)}`);
ok(Config.dict.timeoutMs(45000) === 45000, "字段级校验：给了就照给");
ok(DEFAULT_PROMPT_TIMEOUT_MS === 120000, "DEFAULT_PROMPT_TIMEOUT_MS 仍是 120000（失控保护没被顺手改）");
ok(trackPromptTimeoutMs(undefined) === 120000 && trackPromptTimeoutMs(0) === 0, "trackPrompt 的归一逻辑没动（没给→120s、显式 0 照 0）");

console.log("— 运行时：submitAndTrack 的兜底（假时钟 + 桩 ComfyUI）—");
const server = createServer((req, res) => {
	if (req.method === "POST" && req.url === "/prompt") {
		req.resume();
		req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ prompt_id: "probe-pid" })); });
		return;
	}
	if (req.url.startsWith("/history/")) { offset += 1500; res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); return; }
	res.writeHead(404, { "content-type": "application/json" }); res.end("{}");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const realNow = Date.now.bind(Date);
const realSetTimeout = global.setTimeout;
let offset = 0;
Date.now = () => realNow() + offset;
global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, Math.min(Number(ms) || 0, 1), ...rest);
const busStub = { start: () => {}, update: () => {}, finish: () => {} };
const drive = async (config) => {
	offset = 0;
	const t0 = realNow();
	try {
		await submitAndTrack({}, config, {}, { "1": { class_type: "SaveImage", inputs: {} } }, "image", baseUrl, "probe-client", { id: "job-1" }, { signal: undefined }, busStub, "tmp/probe", false);
		return { error: null, ms: realNow() - t0 };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error), ms: realNow() - t0 };
	}
};
const bare = await drive({});
/* 0.9.5 #9 / #10：submitAndTrack 交得出把手包 ⇒ 工具路的超时现在是「主窗口 + 观察尾窗」耗尽后的那张回执。
   首行仍是 0.9.4 那句原文（日志与断言靠它 grep），后面几行才是把手。900000 + 300000 这两个数就是
   图片档与它的尾窗（max(5 分钟, 档位/3)），不是探针写死的：桩服务只回空 history，
   假时钟每次轮询推进 1500ms，所以这里的数字全部来自代码里的档位与推导。 */
ok(String(bare.error).startsWith("ComfyUI job did not finish within 900000 ms"), `不传 timeoutMs ⇒ 主窗口吃图片档 900000（桩服务实得「${String(bare.error).split("\n")[0]}」，墙钟 ${bare.ms}ms）`);
ok(String(bare.error).includes("观察尾窗 300000 ms 也已用尽：这一发总共等待 1200000 ms"), "#9 到点不是终点：还观察了尾窗 300000ms（max(5 分钟, 900000/3)），回执把总等待写出来", `实得「${String(bare.error).split("\n")[0]}」`);
ok(String(bare.error).includes("promptId=probe-pid") && String(bare.error).includes("baseUrl=" + baseUrl), "#10 回执交得出把手：promptId 与 baseUrl 都在（老文案这两样一个都没有）");
const explicit = await drive({ timeoutMs: 45000 });
/* LEGACY 显式覆盖仍然压过两档（主窗口 = 45000），但尾窗按地板值给（45000/3 只有 15s，没有观察价值）。 */
ok(String(explicit.error).startsWith("ComfyUI job did not finish within 45000 ms"), `config.timeoutMs=45000 ⇒ 显式值仍然生效（实得「${String(explicit.error).split("\n")[0]}」）`);
ok(String(explicit.error).includes("观察尾窗 300000 ms") && String(explicit.error).includes("这一发实际按显式覆盖的 45000 ms 计时"), "LEGACY 覆盖时尾窗落到地板值 300000，且回执如实点名「这不是图片档」", `实得「${String(explicit.error).split("\n").slice(0, 1).join("")}」`);
Date.now = realNow;
global.setTimeout = realSetTimeout;
server.close();

console.log(`\nprobe-0.9.4-timeout: passed=${pass} failed=${fails.length}`);
if (fails.length > 0) { for (const f of fails) console.log(`  FAILED: ${f}`); process.exit(1); }
console.log("ALL PASS");
