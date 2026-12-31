#!/usr/bin/env node
/* 1.0.3 待① —— 上传/导入保存路径的链识别与换链：把「识别」与「节点可用性」拆开。
 *
 * 契约来源：docs/1.0.3-recon.md §8。要点：
 *   · identifyChainOffline(graph) 离线纯识别（不发网络）：认出是哪一套链就写身份 stamp
 *     （identified:true, applied:false）并补链标签，与节点可用性无关。
 *   · 保存路径 probe-unreachable / both-kits-incomplete 两支：不再「不写键」，而是 identified:true、
 *     applied:false、写 stamp+tag（卡片据此有链标签与换链入口）；probe 不可达绝不判缺。
 *   · 当前 kit 齐 ⇒ 只写 stamp+tag（既有行为，applied:true）；目标齐 ⇒ 自动换链（既有行为）。
 *   · 导入路径（POST /settings/import）store.save 前调离线识别，回执逐条带 chain/identified/applied:false/note。
 *
 * 只写盘到 os.tmpdir() 的 mkdtemp 目录；dev/ 夹具只读。假 ComfyUI 只听 127.0.0.1:0。
 * 跑法：node tests/verify-1.0.3-upload-chain.mjs → 末行 ALL PASS。 */

import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ROUTE_BASE } from "../lib/http.js";
import { registerWorkflowRoutes } from "../lib/routes/workflows.js";
import { registerSettingsRoutes } from "../lib/routes/settings.js";
import { createSettingsStore } from "../lib/settings.js";
import {
	INPAINT_CHAIN_KIT_CLASSES,
	INPAINT_CHAIN_TAGS,
	chainStampFor,
	detectChainVariant,
	identifyChainOffline,
} from "../lib/inpaint-chain.js";
import { autoBind, createWorkflowStore } from "../lib/workflows.js";
import { PACKAGE_MANIFEST_NAME, workflowEntryName, zipWrite } from "../lib/export-package.js";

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
const utf8 = (text) => Buffer.from(text, "utf8");
const scratch = [];
const mkTemp = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratch.push(dir);
	return dir;
};
const log = { warn: () => {}, info: () => {}, error: () => {} };

const GOOHAI = readJson("dev/workflows/inpaint/qwen21-inpaint-goohai.json");
const LAYERSTYLE = readJson("dev/workflows/inpaint/qwen21-inpaint-layerstyle.json");
const classOf = (node) => (node && typeof node === "object" ? node.class_type : undefined);
const idsWith = (graph, re) => Object.keys(graph).filter((id) => re.test(id));

/* ---------- 假 ComfyUI ---------- */
const ALL_KIT_CLASSES = [...new Set([...INPAINT_CHAIN_KIT_CLASSES.goohai, ...INPAINT_CHAIN_KIT_CLASSES.layerstyle])];
const fake = { missing: new Set(), down: false };
const fakeComfy = createServer((req, res) => {
	if (fake.down) {
		res.writeHead(503, { "content-type": "text/plain" });
		res.end("service down");
		return;
	}
	const dict = {};
	for (const cls of ALL_KIT_CLASSES) {
		if (fake.missing.has(cls)) continue;
		dict[cls] = { input: { required: {} } };
	}
	res.writeHead(200, { "content-type": "application/json" });
	res.end(JSON.stringify(dict));
});
await new Promise((resolve) => fakeComfy.listen(0, "127.0.0.1", resolve));
const COMFY = `http://127.0.0.1:${fakeComfy.address().port}`;
const resetFake = () => {
	fake.missing = new Set();
	fake.down = false;
};

/* ---------- 工作流路由挂载 ---------- */
function mountWorkflows(wfStore, config = { baseUrl: COMFY, rewriteSavePath: false }) {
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
			const it = [utf8(JSON.stringify(body))][Symbol.iterator]();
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
const entryBindings = (graph, kind) => autoBind(clone(graph), kind);
const saveRows = (graph, kind) => entryBindings(graph, kind).filter((row) => graph[String(row.node)] !== undefined);

/* ---------- 设置/导入路由挂载（raw Buffer body） ---------- */
function mountSettings(settingsStore) {
	const routes = new Map();
	registerSettingsRoutes({ effect: (fn) => { fn(); } }, { register: (r) => routes.set(`${r.kind} ${r.path}`, r) }, {}, settingsStore);
	const fakeRes = () => {
		const res = {
			statusCode: 200,
			text: "",
			body: null,
			writeHead(status) { res.statusCode = status; return res; },
			end(chunk) {
				res.text = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : "";
				try { res.body = JSON.parse(res.text); } catch { res.body = null; }
				return res;
			},
			destroy() {},
			on() { return res; },
			once() { return res; },
		};
		return res;
	};
	const reqOf = (method, path, body) => {
		const payload = body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : utf8(typeof body === "string" ? body : JSON.stringify(body));
		return {
			method,
			url: path,
			headers: { "content-type": "application/json" },
			[Symbol.asyncIterator]: async function* iterator() {
				if (payload.length > 0) yield payload;
			},
		};
	};
	return async (method, path, body) => {
		const route = routes.get(`exact ${path}`);
		if (route === undefined) throw new Error(`no route for exact ${path}`);
		const res = fakeRes();
		await route.handler(reqOf(method, path, body), res);
		return res;
	};
}
const IMPORT = "/comfyui/settings/import";
function buildPackage(workflows) {
	const entries = [{
		name: PACKAGE_MANIFEST_NAME,
		data: utf8(JSON.stringify({
			plugin: "dsh-comfyui",
			schema: 1,
			workflows: workflows.map((w) => ({ name: w.name, kind: w.kind, path: workflowEntryName(w.name), tags: w.tags ?? [], settings: w.settings ?? null })),
		})),
	}];
	for (const w of workflows) entries.push({ name: workflowEntryName(w.name), data: utf8(JSON.stringify(w.graph)) });
	return zipWrite(entries);
}

/* ================================================================================
   A. identifyChainOffline 纯函数（识别 ≠ 可用）
   ================================================================================ */
console.log("--- A. identifyChainOffline 离线纯识别 ---");
{
	const g = identifyChainOffline(clone(GOOHAI), { tags: ["我的提示"] });
	eq(g.identified, true, "goohai 图认出 identified:true");
	eq(g.variant, "goohai", "variant=goohai");
	eq(g.reason, null, "认出 ⇒ reason:null");
	eq(g.chain?.identified, true, "身份 stamp identified:true");
	eq(g.chain?.applied, false, "身份 stamp applied:false（图没改）");
	eq(g.chain?.variant, "goohai", "stamp variant=goohai");
	eq(g.chain?.templateId, "dshic_g_v1", "stamp templateId=dshic_g_v1");
	ok(g.tags.includes(INPAINT_CHAIN_TAGS.goohai), "补上 Goohai 链标签");
	eq(g.tags[0], "我的提示", "用户标签保留在前");
	eq(g.tagsChanged, true, "tagsChanged:true");

	const l = identifyChainOffline(clone(LAYERSTYLE), { tags: [] });
	eq(l.identified, true, "layerstyle 图认出");
	eq(l.variant, "layerstyle", "variant=layerstyle");
	eq(l.chain?.applied, false, "layerstyle 身份 stamp applied:false");
	ok(l.tags.includes(INPAINT_CHAIN_TAGS.layerstyle), "补上 Layerstyle 链标签");

	// 非链图 ⇒ identified:false，不写 stamp
	const plain = { "1": { class_type: "LoadImage", inputs: { image: "a.png" } }, "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } } };
	const p = identifyChainOffline(plain, { tags: [] });
	eq(p.identified, false, "非链图 identified:false");
	eq(p.chain, null, "非链图不写 stamp");
	eq(p.variant, null, "非链图 variant:null");

	// previous 变体吻合 ⇒ 沿用旧 stamp（不刷 addedAt）
	const prev = chainStampFor("goohai", { switchedBy: "auto", applied: false });
	const again = identifyChainOffline(clone(GOOHAI), { previous: prev, tags: [INPAINT_CHAIN_TAGS.goohai] });
	eq(again.chain?.addedAt, prev.addedAt, "变体吻合 ⇒ 沿用旧 stamp 不刷 addedAt");
	eq(again.tagsChanged, false, "已有链标签 ⇒ tagsChanged:false");

	// chainStampFor applied:false 才带 identified/applied 键；普通 stamp 不带（既有字节不变）
	const normal = chainStampFor("goohai", { switchedBy: "auto" });
	eq(normal.applied, undefined, "普通 stamp 不带 applied 键");
	eq(normal.identified, undefined, "普通 stamp 不带 identified 键");
	eq(normal.variant, "goohai", "普通 stamp variant 仍在");
}

/* ================================================================================
   B. 保存路径：probe 不可达 / 两套都不齐 ⇒ 仍写身份 stamp+tag（待① 新行为）
   ================================================================================ */
console.log("--- B1. 探测不可达 ⇒ identified:true applied:false + 写 stamp+tag（不判缺） ---");
{
	fake.down = true;
	const wf = createWorkflowStore(mkTemp("dsh-103-up-probe-"), { log });
	const call = mountWorkflows(wf);
	const r = await call(SAVE, { name: "up-probe", kind: "inpaint", graph: clone(GOOHAI), bindings: saveRows(GOOHAI, "inpaint"), defaults: {}, tags: [] });
	eq(r.status, 200, "探测不可达保存仍 200");
	const res = r.body?.inpaintChainResult ?? null;
	eq(res?.reason, "probe-unreachable", "reason=probe-unreachable");
	eq(res?.identified, true, "待①：identified:true（认出了链）");
	eq(res?.applied, false, "待①：applied:false（没换图）");
	eq(res?.swapped, false, "没换链");
	has(res?.notes?.[0] ?? "", "读不到", "notes 说明读不到 /object_info");
	const row = wf.get("up-probe");
	ok(row?.inpaintChain !== undefined && row?.inpaintChain !== null, "待①：探测不可达也写链身份 stamp");
	eq(row?.inpaintChain?.variant, "goohai", "stamp variant=goohai");
	eq(row?.inpaintChain?.applied, false, "stamp applied:false");
	eq(row?.inpaintChain?.identified, true, "stamp identified:true");
	ok((row?.tags ?? []).includes(INPAINT_CHAIN_TAGS.goohai), "待①：探测不可达也补链标签（卡片有换链入口）");
	eq(idsWith(wf.graphOf("up-probe"), /^dshic_/).length, 0, "图按原样存（不注入模板节点）");
	fake.down = false;
}

console.log("--- B2. 两套都不齐 ⇒ identified:true applied:false + 写 stamp+tag + missing ---");
{
	fake.missing = new Set(["GH_MaskCropV2", "GrowMaskWithBlur"]);
	const wf = createWorkflowStore(mkTemp("dsh-103-up-both-"), { log });
	const call = mountWorkflows(wf);
	const r = await call(SAVE, { name: "up-both", kind: "inpaint", graph: clone(GOOHAI), bindings: saveRows(GOOHAI, "inpaint"), defaults: {}, tags: [] });
	eq(r.status, 200, "两套都不齐保存仍 200");
	const res = r.body?.inpaintChainResult ?? null;
	eq(res?.reason, "both-kits-incomplete", "reason=both-kits-incomplete");
	eq(res?.identified, true, "待①：identified:true");
	eq(res?.applied, false, "待①：applied:false");
	has(res?.notes?.[0] ?? "", "GH_MaskCropV2", "notes 点名 goohai 缺类");
	has(res?.notes?.[0] ?? "", "GrowMaskWithBlur", "notes 点名 layerstyle 缺类");
	ok(Array.isArray(res?.missing) && res.missing.includes("GH_MaskCropV2"), "回执 missing 数组含缺类");
	const row = wf.get("up-both");
	ok(row?.inpaintChain !== undefined && row?.inpaintChain !== null, "待①：两套都不齐也写链身份 stamp");
	eq(row?.inpaintChain?.applied, false, "stamp applied:false");
	ok((row?.tags ?? []).includes(INPAINT_CHAIN_TAGS.goohai), "待①：两套都不齐也补链标签");
	eq(idsWith(wf.graphOf("up-both"), /^dshic_/).length, 0, "图按原样存");
	resetFake();
}

console.log("--- B3. 当前 kit 齐 ⇒ 既有行为（applied:true swapped:false，回归） ---");
{
	resetFake();
	const wf = createWorkflowStore(mkTemp("dsh-103-up-avail-"), { log });
	const call = mountWorkflows(wf);
	const r = await call(SAVE, { name: "up-avail", kind: "inpaint", graph: clone(GOOHAI), bindings: entryBindings(GOOHAI, "inpaint"), defaults: {}, tags: ["我的提示"], inpaintMask: false });
	eq(r.status, 200, "当前 kit 齐保存 200");
	const res = r.body?.inpaintChainResult ?? null;
	eq(res?.applied, true, "当前 kit 齐 applied:true（写元数据也算处理）");
	eq(res?.swapped, false, "不换图");
	eq(res?.identified, true, "identified:true");
	eq(wf.get("up-avail")?.inpaintChain?.variant, "goohai", "stamp variant=goohai");
	eq(wf.get("up-avail")?.inpaintChain?.applied, undefined, "当前 kit 齐的 stamp 不带 applied:false（既有形状）");
	ok((wf.get("up-avail")?.tags ?? []).includes(INPAINT_CHAIN_TAGS.goohai), "补链标签");
}

console.log("--- B4. 目标 kit 齐 ⇒ 自动换链（既有行为，回归） ---");
{
	fake.missing = new Set(["GH_MaskCropV2"]);
	const wf = createWorkflowStore(mkTemp("dsh-103-up-swap-"), { log });
	const call = mountWorkflows(wf);
	const r = await call(SAVE, { name: "up-swap", kind: "inpaint", graph: clone(GOOHAI), bindings: saveRows(GOOHAI, "inpaint"), defaults: {}, tags: ["我的提示", INPAINT_CHAIN_TAGS.goohai] });
	eq(r.status, 200, "自动换链保存 200");
	const res = r.body?.inpaintChainResult ?? null;
	eq(res?.applied, true, "自动换链 applied:true");
	eq(res?.swapped, true, "swapped:true");
	eq(res?.from, "goohai", "from=goohai");
	eq(res?.to, "layerstyle", "to=layerstyle");
	eq(wf.get("up-swap")?.inpaintChain?.variant, "layerstyle", "落盘 stamp=layerstyle");
	ok(idsWith(wf.graphOf("up-swap"), /^dshic_l_/).length >= 10, "换链后图里有 layerstyle 模板节点");
	resetFake();
}

/* ================================================================================
   C. 导入路径：离线识别 + stamp + 回执字段（不发网络）
   ================================================================================ */
console.log("--- C1. 导入带 goohai 链图 ⇒ 离线识别写 stamp+tag + 回执 chain 字段 ---");
{
	// 导入不发网络：把假 ComfyUI 关掉，证明识别不依赖 probe
	fake.down = true;
	const bundle = mkTemp("dsh-103-up-import-");
	const settings = createSettingsStore(bundle, { log });
	const wf = createWorkflowStore(join(bundle, "store"), { log });
	const call = mountSettings(settings);
	const archive = buildPackage([{ name: "imp-goohai", kind: "inpaint", graph: clone(GOOHAI), tags: ["我的提示"] }]);
	const res = await call("POST", IMPORT, archive);
	eq(res.statusCode, 200, "zip 导入 200");
	eq(res.body?.ok, true, "导入 ok:true");
	eq(res.body?.written?.workflows, 1, "written.workflows=1");
	const row = (res.body?.report?.workflows ?? []).find((w) => w.name === "imp-goohai");
	ok(row !== undefined, "回执 report.workflows 有 imp-goohai 行");
	eq(row?.action, "written", "action=written");
	eq(row?.chain, "goohai", "待①：回执 chain=goohai");
	eq(row?.identified, true, "待①：回执 identified:true");
	eq(row?.applied, false, "待①：回执 applied:false");
	has(row?.note ?? "", "未判定节点可用性", "待①：回执 note=未判定节点可用性");
	const stored = wf.get("imp-goohai");
	eq(stored?.kind, "inpaint", "条目重建 kind=inpaint");
	ok(stored?.inpaintChain !== undefined && stored?.inpaintChain !== null, "待①：导入写链身份 stamp");
	eq(stored?.inpaintChain?.variant, "goohai", "stamp variant=goohai");
	eq(stored?.inpaintChain?.applied, false, "stamp applied:false");
	ok((stored?.tags ?? []).includes(INPAINT_CHAIN_TAGS.goohai), "待①：导入补链标签");
	ok((stored?.tags ?? []).includes("我的提示"), "用户标签保留");
	eq(idsWith(wf.graphOf("imp-goohai"), /^dshic_/).length, 0, "导入只识别不换图（无模板节点注入）");
	fake.down = false;
}

console.log("--- C2. 导入非链图 ⇒ 无 chain 字段、无 stamp（零行为） ---");
{
	const bundle = mkTemp("dsh-103-up-import-plain-");
	const settings = createSettingsStore(bundle, { log });
	const wf = createWorkflowStore(join(bundle, "store"), { log });
	const call = mountSettings(settings);
	const plain = { "1": { class_type: "LoadImage", inputs: { image: "a.png" } }, "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } } };
	const archive = buildPackage([{ name: "imp-plain", kind: "image", graph: plain, tags: [] }]);
	const res = await call("POST", IMPORT, archive);
	eq(res.statusCode, 200, "非链图导入 200");
	const row = (res.body?.report?.workflows ?? []).find((w) => w.name === "imp-plain");
	eq(row?.chain, undefined, "非链图回执无 chain 字段");
	eq(row?.identified, undefined, "非链图回执无 identified 字段");
	eq(wf.get("imp-plain")?.inpaintChain, undefined, "非链图不写 stamp");
	ok(!(wf.get("imp-plain")?.tags ?? []).includes(INPAINT_CHAIN_TAGS.goohai), "非链图不补链标签");
}

console.log("--- C3. 导入 layerstyle 链图 ⇒ 识别 layerstyle（与 goohai 同机制） ---");
{
	const bundle = mkTemp("dsh-103-up-import-layer-");
	const settings = createSettingsStore(bundle, { log });
	const wf = createWorkflowStore(join(bundle, "store"), { log });
	const call = mountSettings(settings);
	const archive = buildPackage([{ name: "imp-layer", kind: "inpaint", graph: clone(LAYERSTYLE), tags: [] }]);
	const res = await call("POST", IMPORT, archive);
	eq(res.statusCode, 200, "layerstyle 导入 200");
	const row = (res.body?.report?.workflows ?? []).find((w) => w.name === "imp-layer");
	eq(row?.chain, "layerstyle", "回执 chain=layerstyle");
	eq(row?.applied, false, "applied:false");
	eq(wf.get("imp-layer")?.inpaintChain?.variant, "layerstyle", "stamp variant=layerstyle");
	ok((wf.get("imp-layer")?.tags ?? []).includes(INPAINT_CHAIN_TAGS.layerstyle), "补 Layerstyle 链标签");
}

fakeComfy.close();
for (const dir of scratch) {
	try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
}
if (failed > 0) {
	console.error(`\n${failed} / ${assertions} assertions FAILED`);
	process.exit(1);
}
console.log(`\nALL PASS (${assertions} assertions)`);