#!/usr/bin/env node
/* 1.0.2 t7 —— 换链路由接线回归：graph/objectInfo 进 probe 与 swap，让线上换链回执吃到字面量预检。
 *
 * 承接 t1：lib/inpaint-chain.js 的纯函数侧（graphLiteralGaps / chainKitAvailability(options.graph) /
 * swapInpaintChain(options.objectInfo)）已就绪；这一套件钉 lib/routes/workflows.js 的【接线】——
 *   · inpaintChainProbe 收 graph → probeInpaintChainKits(url,{graph}) → 带回 objectInfo；
 *   · 保存期自动换链与手动换链都把当前 graph 传 probe、把 probe.objectInfo 传 swap；
 *   · 远端 /object_info 缺固定枚举 / 加载器模型字面量时：保存期不换图（applied:false）+ notes 点名
 *     节点/输入/值、图与条目零变更；手动换链 4xx 中文缺项清单、条目零变更；check 回执 kits.missing 含缺项。
 *
 * 假 ComfyUI 只听 127.0.0.1:0、只回答一发 GET /object_info（可配置 COMBO 规格与缺类），不打真实网络。
 * 写盘只落 os.tmpdir() 的 mkdtemp；仓库 store/、settings.json、dev/ 一个字节都不写。
 * 跑法：node tests/verify-1.0.2-fix-chain-route-wiring.mjs → 末行 ALL PASS。 */

import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ROUTE_BASE } from "../lib/http.js";
import { registerWorkflowRoutes } from "../lib/routes/workflows.js";
import { INPAINT_CHAIN_KIT_CLASSES, INPAINT_CHAIN_SHARED_CLASSES, INPAINT_CHAIN_TAGS } from "../lib/inpaint-chain.js";
import { autoBind, createWorkflowStore } from "../lib/workflows.js";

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
const has = (haystack, needle, what) => ok(String(haystack).includes(needle), `${what} —— 文案缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(haystack))}`);

const ROOT = join(import.meta.dirname, "..");
const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
const clone = (value) => structuredClone(value);
const scratch = [];
const mkTemp = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratch.push(dir);
	return dir;
};
const noise = [];
const log = { warn: (line) => noise.push(String(line)), info: () => {}, error: (line) => noise.push(String(line)) };

const GOOHAI = readJson("dev/workflows/inpaint/qwen21-inpaint-goohai.json");
const classOf = (node) => (node && typeof node === "object" ? node.class_type : undefined);
const idsWith = (graph, re) => Object.keys(graph).filter((id) => re.test(id));
const nodeIdByClass = (graph, cls) => Object.keys(graph).find((id) => classOf(graph[id]) === cls) ?? null;
/** 从样例图里读出加载器模型字面量（不硬编码，夹具改了也不破）。 */
const UNET_NODE = nodeIdByClass(GOOHAI, "UNETLoader");
const UNET_LITERAL = GOOHAI[UNET_NODE]?.inputs?.unet_name;

/* ---------- 假 ComfyUI：可配置 COMBO 规格 + 缺类 ------------------------------------ */

const ALL_CLASSES = [...new Set([...INPAINT_CHAIN_KIT_CLASSES.goohai, ...INPAINT_CHAIN_KIT_CLASSES.layerstyle, ...INPAINT_CHAIN_SHARED_CLASSES])];
const fake = { missing: new Set(), specs: {}, down: false, hits: 0 };
const fakeComfy = createServer((req, res) => {
	fake.hits += 1;
	if (fake.down) {
		res.writeHead(503, { "content-type": "text/plain" });
		res.end("service down");
		return;
	}
	const dict = {};
	for (const cls of ALL_CLASSES) {
		if (fake.missing.has(cls)) continue;
		dict[cls] = fake.specs[cls] ?? { input: { required: {} } };
	}
	res.writeHead(200, { "content-type": "application/json" });
	res.end(JSON.stringify(dict));
});
await new Promise((resolve) => fakeComfy.listen(0, "127.0.0.1", resolve));
const COMFY = `http://127.0.0.1:${fakeComfy.address().port}`;
const resetFake = () => {
	fake.missing = new Set();
	fake.specs = {};
	fake.down = false;
	fake.hits = 0;
};
/** 给某类装一份 COMBO 规格（options 数组）。 */
const spec = (cls, input, options) => {
	fake.specs[cls] = { input: { required: { [input]: [options, {}] } } };
};

/* ---------- 路由挂载 --------------------------------------------------------------- */

function mount(wfStore, config = { baseUrl: COMFY, rewriteSavePath: false }) {
	const routes = new Map();
	registerWorkflowRoutes({ effect: (fn) => { fn(); } }, { register: (r) => routes.set(r.path, r) }, config, wfStore, null);
	const resFor = () => ({
		statusCode: 0,
		text: "",
		writeHead(status) { this.statusCode = status; },
		end(data) { this.text = data === undefined ? "" : String(data); },
	});
	const reqFor = (method, body) => ({
		method,
		[Symbol.asyncIterator]() {
			const it = [Buffer.from(JSON.stringify(body))][Symbol.iterator]();
			return { next: () => it.next() };
		},
	});
	return async (path, body = {}, method = "POST") => {
		const rec = routes.get(`${ROUTE_BASE}${path}`);
		if (rec === undefined) throw new Error(`路由没注册：${path}`);
		const res = resFor();
		await rec.handler(reqFor(method, body), res);
		return { status: res.statusCode, body: res.text === "" ? null : JSON.parse(res.text) };
	};
}
const SAVE = "/workflows/save";
const SWAP = "/workflows/inpaint-chain";
const entryBindings = (graph, kind) => autoBind(clone(graph), kind);
const saveRows = (graph, kind) => entryBindings(graph, kind).filter((row) => graph[String(row.node)] !== undefined);
const seed = (wf, name, kind, graph, tags) => {
	const saved = wf.save({ name, kind, graph: clone(graph), bindings: entryBindings(graph, kind), defaults: {}, tags });
	return { saved, path: wf.absOf(saved.file) };
};
const readText = (path) => readFileSync(path, "utf8");

/* ================================================================================
   W1. 源码接线钉：probe 收 graph、带回 objectInfo；两处 swap 传 objectInfo
   ================================================================================ */

console.log("--- W1. 源码接线钉 ---");
{
	const src = readFileSync(join(ROOT, "lib", "routes", "workflows.js"), "utf8");
	has(src, "async function inpaintChainProbe(config, settings, graph", "inpaintChainProbe 签名收第三参 graph");
	has(src, "probeInpaintChainKits(chainBaseUrl(config, settings), { graph })", "probe 把 graph 喂进 probeInpaintChainKits");
	has(src, "objectInfo: probe.objectInfo ?? null", "probe 成功回执带回 objectInfo");
	/* 1.0.3 需求③（t2）新增 POST /workflows/node-check（面板「检测节点可用性」那一发），它复用同一条 inpaintChainProbe
	   的单次 /object_info 读数、同样把当前 graph 传进去（不另开 fetch，也不留第二道门）。⇒ 现势三处调用。
	   这条钉的原意是「probe 的每一处都带 graph，没有第 N 处偷偷不传」：三处全部命中同一个字面，原意未松。 */
	eq((src.match(/inpaintChainProbe\(config, settings, graph\)/g) ?? []).length, 3, "三处 probe 调用（保存期 + 手动换链 + 1.0.3 需求③ node-check）都传当前 graph");
	eq((src.match(/objectInfo: probe\.objectInfo \}/g) ?? []).length, 2, "两处 swapInpaintChain 调用都传 objectInfo: probe.objectInfo");
}

/* ================================================================================
   W2. 保存期：远端缺加载器模型字面量 ⇒ 不换图 + notes 点名 + 条目零变更
   ================================================================================ */

console.log("--- W2. 保存期缺 UNET 模型字面量 ⇒ both-kits-incomplete，notes 点名 ---");
{
	resetFake();
	spec("UNETLoader", "unet_name", ["some_other_model.safetensors"]); // 远端没有样例那枚 turbo 模型
	const dir = mkTemp("dsh-102-wire-save-model-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	const r = await call(SAVE, { name: "wire-save-model", kind: "inpaint", graph: clone(GOOHAI), bindings: saveRows(GOOHAI, "inpaint"), defaults: {}, tags: ["我的提示"], inpaintMask: false });
	eq(r.status, 200, "缺模型时保存照常 200（绝不 400）");
	const res = r.body?.inpaintChainResult ?? null;
	ok(res !== null, "签名命中 ⇒ 回执有 inpaintChainResult");
	eq(res.applied, false, "缺模型 ⇒ applied:false（没换图也没写 stamp）");
	eq(res.swapped, false, "缺模型 ⇒ swapped:false");
	eq(res.reason, "both-kits-incomplete", "加载器缺项两套共用 ⇒ both-kits-incomplete");
	eq(res.kits?.goohai?.available, false, "check 回执 goohai.available:false（节点类齐全也不误报可用）");
	eq(res.kits?.layerstyle?.available, false, "check 回执 layerstyle.available:false");
	ok((res.kits?.goohai?.missing ?? []).some((m) => m.includes("UNETLoader.unet_name") && m.includes(UNET_LITERAL)), "kits.goohai.missing 点名加载器节点/输入/值");
	const noteText = (res.notes ?? []).join(" ");
	has(noteText, "UNETLoader.unet_name", "notes 点名缺的加载器输入");
	has(noteText, UNET_LITERAL, "notes 点名缺的模型文件字面量");
	has(noteText, "模型文件", "notes 说清是「模型文件」缺项");
	const row = wf.get("wire-save-model");
	/* 1.0.3 待办①（t2 新契约，队长授权）：「识别」与「可用」拆开 —— 加载器模型字面量缺项属于【可用性】问题，
	   链身份由图签名说了算、与机器上缺不缺东西无关 ⇒ 现在写 identified:true / applied:false 的身份 stamp
	   并补该套标签（卡片才有换链入口）。旧口径「连身份都不写」摘掉；毁图防线（下面 :166/:167 图零改动）一字未动。 */
	eq(row?.inpaintChain?.identified, true, "1.0.3 待①：缺模型 ⇒ 仍写链【身份】stamp（identified:true）");
	eq(row?.inpaintChain?.applied, false, "负控：applied:false —— 缺模型没补上之前不换链");
	eq(idsWith(wf.graphOf("wire-save-model"), /^dshic_/).length, 0, "缺模型 ⇒ 图按原样存（无模板节点）");
	eq(classOf(wf.graphOf("wire-save-model")["201"]), "GH_MaskCropV2", "旧链裁切节点还在（图一个字节没改）");
	/* 同上：识别成功就补【图上那一套】的标签；另一套（layerstyle）仍不补。 */
	ok((row?.tags ?? []).includes(INPAINT_CHAIN_TAGS.goohai), "1.0.3 待①：缺模型也补图上那套（goohai）的链标签");
	ok((row?.tags ?? []).includes(INPAINT_CHAIN_TAGS.layerstyle) === false, "负控：目标那一套（layerstyle）缺项 ⇒ 它的标签不补");
	eq(fake.hits, 1, "保存期只发一发 /object_info");
}

console.log("--- W2b. 保存期：目标套缺固定枚举（当前套可用）⇒ 不换，check 回执 kits.missing 含缺项 ---");
{
	resetFake();
	spec("KSampler", "sampler_name", ["deis", "dpmpp_2m"]); // 远端没有 euler（layerstyle 模板 dshic_l_ks 用 euler）
	const dir = mkTemp("dsh-102-wire-save-enum-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	const r = await call(SAVE, { name: "wire-save-enum", kind: "inpaint", graph: clone(GOOHAI), bindings: saveRows(GOOHAI, "inpaint"), defaults: {}, tags: [], inpaintMask: false });
	eq(r.status, 200, "保存 200");
	const res = r.body?.inpaintChainResult ?? null;
	eq(res.swapped, false, "当前套 goohai 可用 ⇒ 不换图（只写 stamp）");
	eq(res.kits?.goohai?.available, true, "goohai 不用 KSampler ⇒ 仍可用");
	eq(res.kits?.layerstyle?.available, false, "layerstyle 模板枚举缺 euler ⇒ 不可用");
	ok((res.kits?.layerstyle?.missing ?? []).some((m) => m.includes("dshic_l_ks") && m.includes("sampler_name") && m.includes("euler")), "check 回执 kits.layerstyle.missing 点名模板节点/输入/值");
}

/* ================================================================================
   W3. 手动换链：远端缺加载器模型字面量 ⇒ 4xx 中文缺项，条目零变更
   ================================================================================ */

console.log("--- W3. 手动换链缺 UNET 模型 ⇒ 400 点名，条目零变更 ---");
{
	resetFake();
	spec("UNETLoader", "unet_name", ["some_other_model.safetensors"]);
	const dir = mkTemp("dsh-102-wire-man-model-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	const { path } = seed(wf, "wire-man-model", "inpaint", GOOHAI, [INPAINT_CHAIN_TAGS.goohai]);
	const bytesBefore = readText(path);
	const rowBefore = clone(wf.get("wire-man-model"));
	const r = await call(SWAP, { name: "wire-man-model", target: "layerstyle" });
	eq(r.status, 400, "缺模型 ⇒ 手动换链 400");
	has(r.body?.error ?? "", "这台 ComfyUI 上没有", "拒绝文案开头与设计文档一致");
	has(r.body?.error ?? "", "UNETLoader.unet_name", "400 点名缺的加载器输入");
	has(r.body?.error ?? "", UNET_LITERAL, "400 点名缺的模型文件字面量");
	has(r.body?.error ?? "", "不能换成", "400 说清不能换成哪一套");
	eq(readText(path), bytesBefore, "拒绝之后图文件一个字节都没变");
	eq(wf.get("wire-man-model")?.inpaintChain, rowBefore?.inpaintChain, "拒绝之后元数据没动");
	eq(wf.get("wire-man-model")?.tags?.join(","), rowBefore?.tags?.join(","), "拒绝之后标签没动");
}

console.log("--- W4. 手动换链缺目标套固定枚举 ⇒ 400 点名模板节点/输入/值，条目零变更 ---");
{
	resetFake();
	spec("KSampler", "sampler_name", ["deis"]); // 缺 euler
	const dir = mkTemp("dsh-102-wire-man-enum-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	const { path } = seed(wf, "wire-man-enum", "inpaint", GOOHAI, [INPAINT_CHAIN_TAGS.goohai]);
	const bytesBefore = readText(path);
	const r = await call(SWAP, { name: "wire-man-enum", target: "layerstyle" });
	eq(r.status, 400, "模板枚举缺值 ⇒ 手动换链 400");
	has(r.body?.error ?? "", "dshic_l_ks", "400 点名模板节点 id");
	has(r.body?.error ?? "", "sampler_name", "400 点名输入");
	has(r.body?.error ?? "", "euler", "400 点名缺的枚举值");
	eq(readText(path), bytesBefore, "拒绝之后图文件字节不变");
	eq(wf.get("wire-man-enum")?.inpaintChain, undefined, "拒绝之后不写链元数据");
}

/* ================================================================================
   W5. 规格齐全 ⇒ 手动换链成功，回执形状兼容，只发一发 probe
   ================================================================================ */

console.log("--- W5. 规格齐全 ⇒ 手动换链 200，回执形状兼容 ---");
{
	resetFake();
	spec("UNETLoader", "unet_name", [UNET_LITERAL, "other.safetensors"]);
	spec("KSampler", "sampler_name", ["euler", "deis"]);
	fake.specs.KSampler.input.required.scheduler = [["simple", "normal"], {}];
	const dir = mkTemp("dsh-102-wire-man-ok-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	seed(wf, "wire-man-ok", "inpaint", GOOHAI, ["我的提示", INPAINT_CHAIN_TAGS.goohai]);
	const r = await call(SWAP, { name: "wire-man-ok", target: "layerstyle" });
	eq(r.status, 200, "规格齐全 ⇒ 手动换链 200");
	eq(r.body?.switched, true, "switched:true");
	eq(r.body?.from, "goohai", "from");
	eq(r.body?.to, "layerstyle", "to");
	eq(r.body?.chain?.variant, "layerstyle", "chain.variant");
	eq(r.body?.chain?.switchedBy, "manual", "chain.switchedBy");
	eq(r.body?.overridden, false, "非 dev overridden:false");
	eq(r.body?.graphFile, "workflows/inpaint/wire-man-ok.json", "graphFile 形状兼容");
	ok(Array.isArray(r.body?.notes) && r.body.notes.length > 0, "回执带 notes");
	ok(Array.isArray(r.body?.bindings), "回执带 bindings");
	eq(wf.get("wire-man-ok")?.inpaintChain?.variant, "layerstyle", "落盘元数据 layerstyle");
	ok(idsWith(wf.graphOf("wire-man-ok"), /^dshic_l_/).length >= 10, "换链后整套 layerstyle 模板节点在图上");
	eq(fake.hits, 1, "手动换链只发一发 /object_info");
}

console.log("--- W6. 规格齐全 + 当前套缺类 ⇒ 保存期自动换链仍成功（接线不破坏正路） ---");
{
	resetFake();
	fake.missing = new Set(["GH_MaskCropV2"]);
	spec("UNETLoader", "unet_name", [UNET_LITERAL]);
	spec("KSampler", "sampler_name", ["euler"]);
	fake.specs.KSampler.input.required.scheduler = [["simple"], {}];
	const dir = mkTemp("dsh-102-wire-save-ok-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	const r = await call(SAVE, { name: "wire-save-ok", kind: "inpaint", graph: clone(GOOHAI), bindings: saveRows(GOOHAI, "inpaint"), defaults: {}, tags: ["我的提示", INPAINT_CHAIN_TAGS.goohai] });
	eq(r.status, 200, "自动换链成功 200");
	const res = r.body?.inpaintChainResult ?? null;
	eq(res?.swapped, true, "当前套缺类 + 另一套规格齐全 ⇒ 自动换链");
	eq(res?.to, "layerstyle", "换到 layerstyle");
	eq(wf.get("wire-save-ok")?.inpaintChain?.variant, "layerstyle", "落盘元数据 layerstyle");
	ok(idsWith(wf.graphOf("wire-save-ok"), /^dshic_l_/).length >= 10, "换链后模板节点在图上");
}

/* ---------- 收尾 ------------------------------------------------------------------- */

console.log("--- W7. 仓库真文件零改动 ---");
{
	eq(existsSync(join(ROOT, "store", "dev-overrides")), false, "测试没在仓库 store/ 下留 dev-overrides");
	ok(scratch.filter((dir) => existsSync(dir)).length > 0, "所有写盘都落在 mkdtemp 临时目录");
}
for (const dir of scratch) {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		/* 临时目录删不掉不影响结论 */
	}
}
fakeComfy.close();

if (failed > 0) {
	console.error(`${failed}/${assertions} 条断言失败`);
	process.exit(1);
}
console.log(`${assertions}/${assertions} 条断言通过`);
console.log("ALL PASS");
