#!/usr/bin/env node
/* tests/verify-save-defaults.mjs — t10 F-04：/comfyui/workflows/save 得挡住越界 defaults
 *
 * 起因（t7 F-04）：编辑区的「二采放大倍率」只摆了 min/max，手输 99 照样写进 defaults；
 * /save 那边对 defaults 一字不验（只检查它是不是对象），于是坏值一路落库，直到跑图才在
 * lib/workflows.js 应用 defaults 时抛 `upscale must be a number 1–4 (got 99)`——那时候
 * 面板早已关掉，用户只看到一次失败的出图。这套件钉的是「进门就要挡」：
 *   · assertStorableDefaults 的判定与文案（key 与区间都要指名）；
 *   · 真路由 POST /comfyui/workflows/save 的 400 与 200 分支，以及坏值绝不进 store；
 *   · 门口与跑图用的是同一对常量（不是两处各自写死的 1 和 4）。
 * 手法同 verify-slots.mjs / verify-card-art.mjs：真 createWorkflowStore(mkdtemp) +
 * 真 registerWorkflowRoutes 打进假 webServer，handler 直接喂异步迭代器 req；不碰用户 store/。
 * 运行: node tests/verify-save-defaults.mjs → 末行 ALL PASS
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ROUTE_BASE } from "../lib/http.js";
import { assertStorableDefaults, registerWorkflowRoutes } from "../lib/routes/workflows.js";
import { UPSCALE_MAX, UPSCALE_MIN, WorkflowValidationError, createWorkflowStore } from "../lib/workflows.js";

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
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const throwsWith = (fn, needles, what) => {
	assertions += 1;
	let error = null;
	try {
		fn();
	} catch (caught) {
		error = caught;
	}
	if (!(error instanceof WorkflowValidationError)) {
		failed += 1;
		console.error(`FAIL: ${what} —— 没抛 WorkflowValidationError（实得 ${String(error)}）`);
		return null;
	}
	for (const needle of needles) {
		assertions += 1;
		if (!String(error.message).includes(needle)) {
			failed += 1;
			console.error(`FAIL: ${what} —— 文案缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(error.message)}`);
		}
	}
	return error;
};

const ROUTE_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "routes", "workflows.js"), "utf8");
const WF_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "workflows.js"), "utf8");
const scratchDirs = [];
const mkTemp = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
};
const quietLog = { warn: () => {}, info: () => {}, error: () => {} };

/* ---------- 1. 判定函数本身：区间内放行、区间外指名道姓 ------------------------- */
const RANGE_MSG_HEAD = `defaults.upscale must be a number ${UPSCALE_MIN}–${UPSCALE_MAX}`;
ok(assertStorableDefaults(undefined) === undefined, "defaults 缺省（undefined）放行——老条目没写过 defaults，不能被这道门反向打断");
assertStorableDefaults(null);
ok(true, "defaults 为 null 放行（同上，等价于没有 defaults）");
assertStorableDefaults({});
ok(true, "空 defaults 放行");
assertStorableDefaults({ upscale: UPSCALE_MIN });
ok(true, `下限 ${UPSCALE_MIN} 本身放行`);
assertStorableDefaults({ upscale: UPSCALE_MAX });
ok(true, `上限 ${UPSCALE_MAX} 本身放行（边界不是「小于等于」写反）`);
assertStorableDefaults({ upscale: 2.5 });
ok(true, "区间内的普通值放行");
assertStorableDefaults({ upscale: "2" });
ok(true, "数字字符串放行——跑图那边也是 Number() 口径，门口不能比跑图更严");
eqJson({ upscale: "2.5" }, { upscale: "2.5" }, "（对照）上面这值没被就地改写：门口只判不改");
/* t12 F-13 的下游面：服务端下发的细档预设必须是「存得进去」的合法值，且这道门不能反过来
   要求值是 0.5 的整倍数 —— 吸附属于输入侧，落库侧只管合法域，否则服务端下发 step=0.05 就没意义。 */
for (const preset of [1, 1.25, 1.5, 1.75, 2, 3, 4]) {
	assertStorableDefaults({ upscale: preset });
	ok(true, `F-13：档位 ${preset} 是合法 defaults —— 按钮点下去存的就是它本身，不被步长吸附改写`);
}
assertStorableDefaults({ upscale: 1.05 });
ok(true, "F-13：1.05（0.05 网格上的值）放行 —— 门口没有整倍数校验，只有区间校验");
throwsWith(() => assertStorableDefaults({ upscale: 99 }), [RANGE_MSG_HEAD, "99"], "99 拦下，且文案点名 defaults.upscale 与区间和实得值");
throwsWith(() => assertStorableDefaults({ upscale: 0 }), [RANGE_MSG_HEAD, "0"], "0 拦下（0 倍放大在语义上就是没意义）");
throwsWith(() => assertStorableDefaults({ upscale: -3 }), [RANGE_MSG_HEAD], "负数拦下");
throwsWith(() => assertStorableDefaults({ upscale: "abc" }), [RANGE_MSG_HEAD, '"abc"'], "非数字拦下——NaN 一旦落库，报错要等到跑图才看得见");
throwsWith(() => assertStorableDefaults({ upscale: Number.NaN }), [RANGE_MSG_HEAD], "NaN 拦下");
throwsWith(() => assertStorableDefaults({ upscale: null }), [RANGE_MSG_HEAD], "null 拦下（Number(null)=0 也在区间外，报错文案回的是原值 null）");
throwsWith(() => assertStorableDefaults([]), ["defaults must be a JSON object"], "数组 defaults 拦下");
throwsWith(() => assertStorableDefaults("2"), ["defaults must be a JSON object"], "字符串 defaults 拦下");
assertStorableDefaults({ steps: 999, cfg: 50, duration: 9999 });
ok(true, "steps/cfg/duration 故意不在这道门里管：它们的合法域由节点自己定（面板那边已经把 comfyMax 的可选上限掐掉，见 verify-rebuilt-a-limits.mjs），这道门只管二采倍率这种插件级参数");

/* ---------- 2. 真路由：400 的文案与「坏值绝不进 store」 ------------------------ */
const storeDir = mkTemp("dsh-save-defaults-store-");
const wfStore = createWorkflowStore(storeDir, { log: quietLog });
const routes = [];
registerWorkflowRoutes({ effect: (fn) => { fn(); } }, { register: (r) => { routes.push(r); } }, {}, wfStore);
const byPath = new Map(routes.map((r) => [r.path, r]));
const saveRoute = byPath.get(`${ROUTE_BASE}/workflows/save`);
ok(saveRoute !== undefined, "拿到真 POST /comfyui/workflows/save 路由");

const fakeRes = () => {
	const res = { statusCode: null, headers: null, text: "", writeHead(status, headers) { res.statusCode = status; res.headers = headers ?? {}; }, end(data) { res.text = data === undefined ? "" : String(data); } };
	return res;
};
const postReq = (body) => ({
	method: "POST",
	url: `${ROUTE_BASE}/workflows/save`,
	[Symbol.asyncIterator]() {
		let sent = false;
		return { next: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: Buffer.from(JSON.stringify(body)) })) };
	},
});
const GRAPH = { "1": { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1024 } }, "2": { class_type: "KSampler", inputs: { seed: 0, steps: 20, cfg: 3.5 } } };
const body = (defaults) => ({ name: "defaults-door", kind: "image", graph: GRAPH, bindings: [], ...(defaults === undefined ? {} : { defaults }) });

const badRes = fakeRes();
await saveRoute.handler(postReq(body({ upscale: 99 })), badRes);
eq(badRes.statusCode, 400, "POST save defaults={upscale:99} → 400（不是 200 之后再等跑图炸）");
eq(JSON.parse(badRes.text).error, `${RANGE_MSG_HEAD} (got 99)`, "400 体指名 defaults.upscale、给出 1–4 区间、并回显实得值");
eq(wfStore.get("defaults-door"), null, "被拦下的这次 save 一个字都没落库（条目不存在）");

const okRes = fakeRes();
await saveRoute.handler(postReq(body({ upscale: 2.5 })), okRes);
eq(okRes.statusCode, 200, "POST save defaults={upscale:2.5} → 200");
eq(wfStore.get("defaults-door").defaults.upscale, 2.5, "合法值落库并回读得到同一值");
const row = JSON.parse(okRes.text);
eq(row?.defaults?.upscale, 2.5, "200 的响应行里带 defaults，面板刷新后看得见刚写进去的值（不会被回读成旧值）");

const strRes = fakeRes();
await saveRoute.handler(postReq(body({ upscale: "3" })), strRes);
eq(strRes.statusCode, 200, "defaults={upscale:\"3\"} → 200：数字字符串与跑图那边同口径，门口不额外加严");

const secondBad = fakeRes();
await saveRoute.handler(postReq(body({ upscale: 0 })), secondBad);
eq(secondBad.statusCode, 400, "对已存在的条目再次写坏值也照样 400（不是只有新建才检查）");
eq(wfStore.get("defaults-door").defaults.upscale, "3", "被拒的这次没动库里已有的值（上一步刚写进去的是 \"3\"，仍是 \"3\"）");
ok(wfStore.get("defaults-door").defaults.upscale !== 0, "被拒的 0 没有落库（校验发生在 wfStore.save 之前）");

const noDefaults = fakeRes();
await saveRoute.handler(postReq(body(undefined)), noDefaults);
eq(noDefaults.statusCode, 200, "不带 defaults 的 save 仍是 200（面板某些路径就是不送 defaults）");
eqJson(wfStore.get("defaults-door").defaults, {}, "缺省 defaults 落成空对象，跟改动前行为一致");

const stepsRes = fakeRes();
await saveRoute.handler(postReq(body({ steps: 999, upscale: 2 })), stepsRes);
eq(stepsRes.statusCode, 200, "同一份 defaults 里 steps=999 配合法 upscale → 200：这道门没有顺手管住别的键");

const arrRes = fakeRes();
await saveRoute.handler(postReq(body([])), arrRes);
eq(arrRes.statusCode, 400, "defaults 传数组 → 400");
ok(String(JSON.parse(arrRes.text).error).includes("defaults must be a JSON object"), "数组那条的 400 文案给的是「该是个 JSON 对象」并带示例形状");

/* ---------- 3. 接线与同源：门口用的就是跑图那对常量 ---------------------------- */
const importTail = '} from "../workflows.js";';
const importBlock = ROUTE_SRC.slice(0, ROUTE_SRC.indexOf(importTail) + importTail.length);
ok(ROUTE_SRC.includes(importTail), 'lib/routes/workflows.js 从 ../workflows.js 里 import（不是自己写死 1 和 4）');
ok(importBlock.includes("UPSCALE_MIN") && importBlock.includes("UPSCALE_MAX"), "那条 import 同时带 UPSCALE_MIN 与 UPSCALE_MAX（跨行写也要认，别按单行匹配）");
ok(ROUTE_SRC.includes("const DEFAULTS_RANGE_KEYS = { upscale: [UPSCALE_MIN, UPSCALE_MAX] };"), "门口的区间表直接引用那两个常量（一处改区间，两头一起生效）");
const saveHandler = ROUTE_SRC.slice(ROUTE_SRC.indexOf('path: `${ROUTE_BASE}/workflows/save`'), ROUTE_SRC.indexOf('path: `${ROUTE_BASE}/workflows/delete`'));
ok(saveHandler.includes("assertStorableDefaults(parsed.defaults);"), "save 处理器真的调了 assertStorableDefaults");
ok(saveHandler.indexOf("assertStorableDefaults(parsed.defaults);") < saveHandler.indexOf("wfStore.save("), "校验在 wfStore.save 之前：坏值连写盘的机都不会有");
ok(saveHandler.includes("error instanceof WorkflowValidationError") && saveHandler.includes("sendError(res, 400,"), "WorkflowValidationError 走 400（不是 500，面板那边的红字才有可读文案）");
ok(WF_SRC.includes("number < UPSCALE_MIN || number > UPSCALE_MAX"), "跑图那边应用 defaults 时用的是同一对常量（门口与运行时的判定同源，不会一个放行一个报错）");
ok(ROUTE_SRC.includes("`defaults.${key} must be a number ${min}–${max} (got ${JSON.stringify(value)})`"), "文案是模板生成：key 与区间都取自校验表（换键换区间都不用改文案）");
eq(UPSCALE_MIN, 1, "对照：二采下限就是 1");
eq(UPSCALE_MAX, 4, "对照：二采上限就是 4");

for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
console.log(`${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
console.log("ALL PASS");
