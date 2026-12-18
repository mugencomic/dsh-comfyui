/* probe-0.9.2-trackprompt.mjs — 0.9.2 T1 勘探探针（不进闸门，别挂进 npm test）
   问题 ⑪（0.9.1 当时）：lib/runtime.js trackPrompt 直接读 opts.signal.aborted / signal.addEventListener，
   调用方不带 signal 就 TypeError；不带 timeoutMs 则 deadline = Date.now() + undefined，报错文案是「…within undefined ms」。
   〔0.9.2 已修（T2 + T3）〕signal 兜底：签名第 7 参 `= {}`（lib/runtime.js:401）+ abortSignal = signal ?? null，
   无 signal 直接不挂 abort 腿（:469-477）＝按「未取消」处理；timeoutMs 缺省：trackPromptTimeoutMs() 收口
   （同文件），不传 timeoutMs 走 DEFAULT_PROMPT_TIMEOUT_MS，调用点不再有裸的 `Date.now() + timeoutMs`
   （钉在 tests/verify-stream-safety.mjs §9：:635-647 写法静态钉 + :648-655 归一函数动态钉 + 其后真调 trackPrompt 的窄路径例）。
   下面四例跑的是【现字节】。
   跑法：& D:\DeepseekHarness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe tests/probe-0.9.2-trackprompt.mjs
   只读 lib/runtime.js，不改任何产品文件。baseUrl 指一个没人听的端口，让网络那一侧自己失败，
   这样露出来的就是 signal / timeoutMs 这两个坑本身。 */
import { trackPrompt } from "../lib/runtime.js";

const DEAD = "http://127.0.0.1:9/"; // 没有监听者：WS 与 /history 都会失败，走 lastError 分支
const bus = { emit() {} };
const graph = { 1: { class_type: "EmptyLatentImage" } };

function frameOf(error) {
	const line = String(error && error.stack ? error.stack : "").split("\n").find((l) => l.includes("runtime.js"));
	return line ? line.trim() : "(no runtime.js frame)";
}

async function attempt(label, run) {
	const started = Date.now();
	try {
		const value = await run();
		console.log(`${label}: 没抛错 → ${JSON.stringify(value && value.error ? { error: value.error } : value)}`);
	} catch (error) {
		console.log(
			`${label}: threw ${error && error.name} → ${error && error.message}\n    at ${frameOf(error)}  (${Date.now() - started}ms)`,
		);
	}
}

// A：连第 7 个参数都不给 —— 对应「任何忘了传 opts 的新调用方」
await attempt("A opts 省略", () => trackPrompt(DEAD, "probe-prompt-a", "probe-client-a", graph, bus, "job-a"));

// B：给了 opts 但没有 signal（例如想把 trackPrompt 单独借出去用的调用方）
await attempt("B opts 无 signal", () => trackPrompt(DEAD, "probe-prompt-b", "probe-client-b", graph, bus, "job-b", { timeoutMs: 200 }));

// C：带 signal、不带 timeoutMs —— 坑在 deadline = Date.now() + undefined
await attempt("C 有 signal 无 timeoutMs", () =>
	trackPrompt(DEAD, "probe-prompt-c", "probe-client-c", graph, bus, "job-c", { signal: AbortSignal.timeout(5_000) }),
);

// D：对照组 —— 两个都带（工具路的现状：submitAndTrack 传 exec.signal）
await attempt("D 都有（对照）", () =>
	trackPrompt(DEAD, "probe-prompt-d", "probe-client-d", graph, bus, "job-d", { signal: AbortSignal.timeout(5_000), timeoutMs: 300 }),
);

console.log("\n0.9.2 现字节口径：四例都不该再出现「Cannot read properties of undefined (reading 'aborted')」那种 TypeError，也不该再出现「within undefined ms / NaN ms」这种没法追的文案。");
console.log("  四例现在统一落在网络错（undici 抛的 TypeError: fetch failed，死端口上 0–2ms 就落定）——名字同样是 TypeError，但出处是 fetch，不是 lib/runtime.js 里那句读 undefined.aborted。");
console.log("  A（连 options 都不给）与 C（有 signal、无 timeoutMs）⇒ timeoutMs 落缺省 DEFAULT_PROMPT_TIMEOUT_MS=120s，deadline 是真数；死端口上先落定的是网络那一侧（fetch failed / WS 失败走 lastError）。");
console.log("  B 与 D 显式给了 timeoutMs ⇒ 显式值原样生效（含 0），到点报「within <那个数> ms」，或被先落定的网络错盖过。");
console.log("  signal 兜底口径：不带 signal = 没有取消源（lib/runtime.js:469-477 不装监听），带了则取消判法逐字不变。断言在 tests/verify-stream-safety.mjs §9，本探针只打印、不断言。");
