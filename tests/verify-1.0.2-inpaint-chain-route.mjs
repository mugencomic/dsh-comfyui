#!/usr/bin/env node
/* 1.0.2 R1/R2 —— 路由层：保存期【自动】换链、POST /comfyui/workflows/inpaint-chain【手动】换链、
 * 开发通道只读条目的【覆盖记录】。纯函数层（检测 / 替换 / 绑定 / 元数据 / 标签）钉在
 * tests/verify-1.0.2-inpaint-chain.mjs；这一套件只钉接线与落盘。
 *
 * 契约来源：docs/1.0.2-chain-replacement-design.md §3.2–§3.5、§4。要点：
 *   · 自动换链只对 edit/inpaint/outpaint 且【图签名命中两套链之一】生效；换不了 ⇒ 原样存 + notes，绝不 400；
 *     别的 kind 与不相关图 ⇒ 保存回执与 1.0.1 完全一致（连 inpaintChainResult 这个键都不加）。
 *   · 手动换链每条拒绝路径都条目零变更（先算完再写盘）；幂等；开发通道条目走 store/dev-overrides/。
 *
 * 只写盘到 os.tmpdir() 的 mkdtemp 目录：仓库 store/、settings.json、dev/ 原文件一个字节都不写，
 * 并且【断言】dev 夹具与 dev/channel.json 的字节在整轮跑完后没变。假 ComfyUI 只听 127.0.0.1:0，
 * 只回答一发 GET /object_info（§3.2：两套一次判完，不发两次请求）。
 * 跑法：node tests/verify-1.0.2-inpaint-chain-route.mjs → 末行 ALL PASS。 */

import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ROUTE_BASE } from "../lib/http.js";
import { registerWorkflowRoutes } from "../lib/routes/workflows.js";
import { INPAINT_CHAIN_KIT_CLASSES, INPAINT_CHAIN_TAGS } from "../lib/inpaint-chain.js";
import { INPAINT_MASK_NODE_ID } from "../lib/inpaint.js";
import { DEV_OVERRIDE_DIR_NAME, readDevChannel, withDevWorkflowStore } from "../lib/dev-channel.js";
import { autoBind, checkBindings, createWorkflowStore, detectRewriteChain } from "../lib/workflows.js";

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
const log = {
	warn: (line) => noise.push(String(line)),
	info: () => {},
	error: (line) => noise.push(String(line)),
};

/* ---------- 夹具：dev/ 的两条样例与通道配置（只读） -------------------------------- */

const GOOHAI = readJson("dev/workflows/inpaint/qwen21-inpaint-goohai.json");
const LAYERSTYLE = readJson("dev/workflows/inpaint/qwen21-inpaint-layerstyle.json");
const CHANNEL = readJson("dev/channel.json");
const GOOHAI_ROW = CHANNEL.entries.find((row) => row.name === "qwen21-inpaint-goohai") ?? null;
const DEV_BYTES_BEFORE = {
	channel: readFileSync(join(ROOT, "dev", "channel.json"), "utf8"),
	goohai: readFileSync(join(ROOT, "dev", "workflows", "inpaint", "qwen21-inpaint-goohai.json"), "utf8"),
	layerstyle: readFileSync(join(ROOT, "dev", "workflows", "inpaint", "qwen21-inpaint-layerstyle.json"), "utf8"),
};

const classOf = (node) => (node && typeof node === "object" ? node.class_type : undefined);
const idsWith = (graph, re) => Object.keys(graph).filter((id) => re.test(id));
/** 换链后绝不允许留下的失效绑定（点名的节点或输入已经不在图上）。 */
const brokenBindings = (graph, bindings) => (bindings ?? []).filter((row) => graph[String(row?.node)] === undefined || !(row?.input in (graph[String(row.node)].inputs ?? {})));
/** 换链后绝不允许留下的断线：某条边的生产者已经被摘掉。 */
const danglingEdges = (graph) => {
	const bad = [];
	for (const [id, node] of Object.entries(graph)) {
		for (const [input, value] of Object.entries(node?.inputs ?? {})) {
			if (Array.isArray(value) && value.length === 2 && typeof value[1] === "number" && graph[String(value[0])] === undefined) bad.push(`#${id}.${input} ← #${value[0]}`);
		}
	}
	return bad;
};
const STABLE_FRAME_CLASSES = new Set(["LoadImage", "SaveImage", "CLIPLoader", "VAELoader", "UNETLoader"]);
/** 稳定帧比的是【类名 + 字面 widget】。连线的输入按设计会被交接（SaveImage.images ← 回补链、
 *  VAEEncode.image ← 裁切链的出图），那些变化是成对换链的定义本身，不是丢用户的参数。
 *  所以这一比只看不是连线的输入 —— 与纯函数套件 tests/verify-1.0.2-inpaint-chain.mjs:123 同一口径。 */
const widgetsOf = (node) => Object.fromEntries(Object.entries(node?.inputs ?? {}).filter(([, value]) => !(Array.isArray(value) && value.length >= 2 && typeof value[1] === "number")));
const stableFrames = (graph) => Object.fromEntries(Object.entries(graph).filter(([, node]) => STABLE_FRAME_CLASSES.has(classOf(node))).map(([id, node]) => [id, { class_type: classOf(node), widgets: widgetsOf(node) }]));
/** 稳定帧对不上时点名是哪一位、怎么变的（失败回执要能直接看懂，不用二次调试）。 */
const stableFrameDiff = (before, after) => {
	for (const [id, frame] of Object.entries(before)) {
		const got = after[id];
		if (got === undefined) return `#${id}（${frame.class_type}）从图上消失了`;
		if (got.class_type !== frame.class_type) return `#${id} 的类名从 ${frame.class_type} 变成 ${got.class_type}`;
		if (JSON.stringify(got.widgets) !== JSON.stringify(frame.widgets)) return `#${id}（${frame.class_type}）的字面参数从 ${JSON.stringify(frame.widgets)} 变成 ${JSON.stringify(got.widgets)}`;
	}
	return null;
};
const sameStableFrames = (before, after) => stableFrameDiff(before, after) === null;
const framesComplaint = (before, after) => {
	const diff = stableFrameDiff(before, after);
	return diff === null ? "都原样" : diff;
};

/* ---------- 假 ComfyUI：一发 GET /object_info 回答全部类（§3.2 的口径） ------------- */

const ALL_KIT_CLASSES = [...new Set([...INPAINT_CHAIN_KIT_CLASSES.goohai, ...INPAINT_CHAIN_KIT_CLASSES.layerstyle])];
const fake = { missing: new Set(), down: false, hits: 0, urls: [] };
const fakeComfy = createServer((req, res) => {
	fake.hits += 1;
	fake.urls.push(req.url ?? "");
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
	fake.hits = 0;
	fake.urls = [];
};
const missing = (list) => {
	fake.missing = new Set(list);
};

/* ---------- 路由挂载：拿到 call(path, body) --------------------------------------- */

function mount(wfStore, config = { baseUrl: COMFY, rewriteSavePath: false }) {
	const routes = new Map();
	registerWorkflowRoutes({ effect: (fn) => { fn(); } }, { register: (r) => routes.set(r.path, r) }, config, wfStore, null);
	const resFor = () => ({
		statusCode: 0,
		text: "",
		writeHead(status) {
			this.statusCode = status;
		},
		end(data) {
			this.text = data === undefined ? "" : String(data);
		},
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
/** 面板保存时交来的绑定（现势口径）。注意一枚现势细节：autoBind 对【带改写链】的图会交一枚
 *  `dsh_prompt.value → prompt`，那一行在图上没有对应节点，只有当 detectRewriteChain 还说 detected:true
 *  时才是合法绑定（lib/workflows.js:3150 injectionBindingOk → :3186 的例外）。goohai 样例的改写链闭包里
 *  含 #201，而 0.9.6 的蒙版注入会把 {{mask_name}} 放到 #201 的上游 ⇒ 注入之后那条链被当成「已由用户驱动」
 *  ⇒ 那一行变失效绑定 ⇒ 保存 400。这是 1.0.1 现势（不是这轮接出来的），A7 专门钉它并演示换链就是归一化出口。
 *  所以走【保存路】的夹具一律用这份过滤后的绑定：只保留图上真有落点的行。 */
const saveRows = (graph, kind) => entryBindings(graph, kind).filter((row) => graph[String(row.node)] !== undefined);

/* ================================================================================
   A. 保存期自动换链（POST /workflows/save）
   ================================================================================ */

console.log("--- A1. 两套都齐 ⇒ 不换图，只写 stamp + 补标签（裁定 N-2），幂等 ---");
{
	resetFake();
	const dir = mkTemp("dsh-102-save-both-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	const bindings = entryBindings(GOOHAI, "inpaint");
	// inpaintMask:false ⇒ 这一支不做蒙版注入，图与绑定原样进换链那段（A4 才演示注入 + 换链同时发生）
	const first = await call(SAVE, { name: "save-both", kind: "inpaint", graph: clone(GOOHAI), bindings, defaults: {}, tags: ["我的提示"], inpaintMask: false });
	eq(first.status, 200, "两套都齐时保存返回 200");
	const r1 = first.body?.inpaintChainResult ?? null;
	ok(r1 !== null, "签名命中两套链 ⇒ 保存回执里有 inpaintChainResult");
	eq(r1.applied, true, "A1 applied：这一轮处理过（写元数据也算处理）");
	eq(r1.swapped, false, "A1 swapped:false —— 当前套在这台机器上完整，图一张都不换");
	eq(r1.identified, true, "A1 identified:true —— 认出了这套链");
	eq(r1.from, "goohai", "A1 from = 认出的套");
	eq(r1.to, "goohai", "A1 to = 同一套（没换）");
	eq(r1.reason, null, "A1 没有放弃原因");
	eq(r1.kits?.goohai?.available, true, "回执带两套的可用性读数（goohai 可用）");
	eq(r1.kits?.layerstyle?.available, true, "回执带两套的可用性读数（layerstyle 也可用）");
	const row1 = wf.get("save-both");
	eq(row1?.inpaintChain?.variant, "goohai", "条目元数据 inpaintChain.variant = goohai");
	eq(row1?.inpaintChain?.switchedBy, "auto", "保存期写的 stamp 是 switchedBy:\"auto\"");
	eq(row1?.inpaintChain?.templateId, "dshic_g_v1", "stamp 的模板 id 与设计文档一致");
	ok((row1?.tags ?? []).includes(INPAINT_CHAIN_TAGS.goohai), "保存期补上了精确标签「Goohai蒙版处理」");
	eq(row1?.tags?.[0], "我的提示", "用户自己的标签排在前面，没被动过");
	const graph1 = wf.graphOf("save-both");
	eq(idsWith(graph1, /^dshic_/).length, 0, "识别成功这一支【不注入模板节点】：图上没有 dshic_ 开头的新节点");
	eq(graph1["201"] !== undefined && classOf(graph1["201"]) === "GH_MaskCropV2", true, "旧链的裁切节点还在（图一个字节没改）");
	const addedAt = row1?.inpaintChain?.addedAt;
	ok(typeof addedAt === "string" && addedAt !== "", "stamp 带 addedAt 时间戳");
	const second = await call(SAVE, { name: "save-both", kind: "inpaint", graph: clone(graph1), bindings: row1?.bindings ?? [], defaults: {}, tags: row1?.tags, inpaintMask: false });
	eq(second.status, 200, "第二次保存仍 200");
	eq(second.body?.inpaintChainResult?.swapped, false, "第二次保存也不换链");
	eq(wf.get("save-both")?.inpaintChain?.addedAt, addedAt, "幂等：已有同套 stamp ⇒ 不刷 addedAt（不每次保存都动元数据）");
	eq(wf.get("save-both")?.tags?.filter((tag) => tag === INPAINT_CHAIN_TAGS.goohai).length, 1, "幂等：链标签不重复追加");
}

console.log("--- A2. body 旗标 inpaintChainSwap:false ⇒ 整段跳过 ---");
{
	resetFake();
	const dir = mkTemp("dsh-102-save-flag-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	const r = await call(SAVE, { name: "save-flag", kind: "inpaint", graph: clone(GOOHAI), bindings: saveRows(GOOHAI, "inpaint"), defaults: {}, tags: [], inpaintChainSwap: false });
	eq(r.status, 200, "旗标 false 时保存仍 200");
	eq(r.body?.inpaintChainResult?.reason, "inpaintChainSwap=false", "回执点名是用户旗标让它跳过的");
	eq(wf.get("save-flag")?.inpaintChain, undefined, "旗标 false ⇒ 不写 inpaintChain 元数据");
	ok((wf.get("save-flag")?.tags ?? []).includes(INPAINT_CHAIN_TAGS.goohai) === false, "旗标 false ⇒ 也不补链标签");
	eq(idsWith(wf.graphOf("save-flag"), /^dshic_/).length, 0, "旗标 false ⇒ 图没被动过");
}

console.log("--- A3. 探测不可达 ⇒ 不换、不写键、notes 说明（绝不 400） ---");
{
	fake.down = true;
	const dir = mkTemp("dsh-102-save-probe-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	const r = await call(SAVE, { name: "save-probe", kind: "inpaint", graph: clone(GOOHAI), bindings: saveRows(GOOHAI, "inpaint"), defaults: {}, tags: [] });
	eq(r.status, 200, "读不到 /object_info 时保存【不】报错，照常 200");
	eq(r.body?.inpaintChainResult?.reason, "probe-unreachable", "回执写明探测不可达");
	has(r.body?.inpaintChainResult?.notes?.[0] ?? r.body?.notes?.[0] ?? JSON.stringify(r.body), "读不到", "notes 里能看到「读不到」的理由");
	/* 1.0.3 待办①（t2，队长授权的新契约）：「识别」与「可用」拆开 —— 读不到 /object_info 不等于认不出链。
	   旧口径是这里整支不写键（缺节点机器上的链图永远没有换链按钮）；新口径先写【身份 stamp】
	   （identified:true, applied:false, swapped:false）并补链标签，换链本身仍要等目标套齐全才做。
	   所以「不换、图按原样存」这两条（下面 :246 与 §A5 的图核对）一字未动 —— 毁图的防线仍在，
	   摘掉的只是「连身份都不写」那一半。 */
	eq(wf.get("save-probe")?.inpaintChain?.identified, true, "1.0.3 待①：探测不可达 ⇒ 仍写链【身份】stamp（identified:true），卡片才有这套链的标签与换链入口");
	eq(wf.get("save-probe")?.inpaintChain?.applied, false, "负控：身份写了但 applied:false —— 换链这一步仍然没做（缺节点时换错会毁图）");
	eq(idsWith(wf.graphOf("save-probe"), /^dshic_/).length, 0, "探测不可达 ⇒ 图按原样存");
	fake.down = false;
}

console.log("--- A4. 当前套缺节点 + 另一套齐全 ⇒ 自动换链（放大链+回补链成对换） ---");
{
	missing(["GH_MaskCropV2"]);
	const dir = mkTemp("dsh-102-save-swap-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	const bindings = saveRows(GOOHAI, "inpaint");
	const before = stableFrames(GOOHAI);
	const r = await call(SAVE, { name: "save-swap", kind: "inpaint", graph: clone(GOOHAI), bindings, defaults: {}, tags: ["我的提示", INPAINT_CHAIN_TAGS.goohai] });
	eq(r.status, 200, "自动换链成功时保存 200");
	const res = r.body?.inpaintChainResult ?? null;
	eq(res?.applied, true, "A4 applied");
	eq(res?.swapped, true, "A4 swapped:true —— 真的换了一套");
	eq(res?.from, "goohai", "A4 from = goohai");
	eq(res?.to, "layerstyle", "A4 to = layerstyle");
	has(res?.notes?.[0] ?? "", "已自动换成", "自动换链的 note 点名「已自动换成」");
	has(res?.notes?.[0] ?? "", INPAINT_CHAIN_TAGS.layerstyle, "自动换链的 note 点名换到哪一套");
	const row = wf.get("save-swap");
	eq(row?.inpaintChain?.variant, "layerstyle", "落盘元数据是 layerstyle 链");
	eq(row?.inpaintChain?.fromVariant, "goohai", "元数据记下换链前的那一套");
	eq(row?.inpaintChain?.templateId, "dshic_l_v1", "落盘元数据的模板 id 是 dshic_l_v1");
	eqJson(row?.tags, ["我的提示", INPAINT_CHAIN_TAGS.layerstyle], "标签去旧加新：用户标签保留、旧链标签摘掉、新链标签排在尾");
	const after = wf.graphOf("save-swap");
	ok(idsWith(after, /^dshic_l_/).length >= 10, "换链后的图里有整套 layerstyle 模板节点");
	eq(after["201"], undefined, "旧链的 GH_MaskCropV2 已从图上摘掉（放大链整段换）");
	eq(after["252"], undefined, "旧链的 GH_CropRestore 也已摘掉（回补链整段换）");
	eq(after["347"] !== undefined && classOf(after["347"]) === "SaveImage", true, "用户的 SaveImage 还在原位");
	ok(Array.isArray(after["347"]?.inputs?.images) && after["347"].inputs.images[0] === "dshic_l_restore", "出图口接到新链的回补节点 dshic_l_restore");
	// 注意第二参数要的是【稳定帧表】，不是整张图：直接喂图会把 widgets 比成 undefined。
	eq(sameStableFrames(before, stableFrames(after)), true, `LoadImage / SaveImage / 三个加载器与它们的字面参数一位都没动 —— 实得：${framesComplaint(before, stableFrames(after))}`);
	eq(danglingEdges(after).length, 0, `换链后没有断线残留：${danglingEdges(after).join(" / ")}`);
	eq(brokenBindings(after, row?.bindings).length, 0, `换链后没有失效绑定：${JSON.stringify(brokenBindings(after, row?.bindings))}`);
	eq(checkBindings(after, row?.bindings ?? [], "inpaint").length, 0, "落盘绑定过 checkBindings（零违规）");
	ok((row?.bindings ?? []).some((row2) => row2.ph === "prompt"), "prompt 绑定还在（重映射到新链的文本源）");
	ok((row?.bindings ?? []).some((row2) => row2.node === INPAINT_MASK_NODE_ID && row2.ph === "mask_name"), "蒙版绑定跟着挪到 #dsh_inpaint_mask");
	eq(after[INPAINT_MASK_NODE_ID] !== undefined && classOf(after[INPAINT_MASK_NODE_ID]) === "LoadImageMask", true, "0.9.6 注入的蒙版入口节点保留");
	ok(Array.isArray(after["dshic_l_grow"]?.inputs?.mask) && after["dshic_l_grow"].inputs.mask[0] === INPAINT_MASK_NODE_ID, "蒙版入口接上新链的蒙版口 dshic_l_grow.mask");
	eq(row?.inpaintMask?.landing?.node, "dshic_l_grow", "蒙版 stamp 的 landing 改写成新链的落点（node）");
	eq(row?.inpaintMask?.landing?.input, "mask", "蒙版 stamp 的 landing 改写成新链的落点（input）");
	ok(res?.droppedBindings === undefined || Array.isArray(res.droppedBindings), "回执里的 droppedBindings 是数组（目标套没有的旋钮）");
	// 再保存一次：已经是 layerstyle 且这台机器上 layerstyle 完整 ⇒ 不再换，stamp 不刷。
	fake.missing = new Set();
	const again = await call(SAVE, { name: "save-swap", kind: "inpaint", graph: clone(wf.graphOf("save-swap")), bindings: wf.get("save-swap")?.bindings ?? [], defaults: {}, tags: wf.get("save-swap")?.tags });
	eq(again.body?.inpaintChainResult?.swapped, false, "换过一次之后再保存不再换（当前套已完整）");
	eq(again.body?.inpaintChainResult?.from, "layerstyle", "再保存时认出的是 layerstyle 链");
	eq(wf.get("save-swap")?.inpaintChain?.addedAt, row?.inpaintChain?.addedAt, "再保存不刷 stamp 的时间戳");
	eq(wf.get("save-swap")?.tags?.filter((tag) => tag === INPAINT_CHAIN_TAGS.layerstyle).length, 1, "再保存不重复追加链标签");
}

console.log("--- A5. 两套都不齐 ⇒ 不换、不写键、notes 点名两边缺什么 ---");
{
	missing(["GH_MaskCropV2", "GrowMaskWithBlur"]);
	const dir = mkTemp("dsh-102-save-both-miss-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	const r = await call(SAVE, { name: "save-both-miss", kind: "inpaint", graph: clone(GOOHAI), bindings: saveRows(GOOHAI, "inpaint"), defaults: {}, tags: [] });
	eq(r.status, 200, "两套都不齐时保存【不】400，照常存图");
	eq(r.body?.inpaintChainResult?.reason, "both-kits-incomplete", "回执 reason = both-kits-incomplete");
	has(r.body?.inpaintChainResult?.notes?.[0] ?? "", "GH_MaskCropV2", "notes 点名 goohai 这边缺的类");
	has(r.body?.inpaintChainResult?.notes?.[0] ?? "", "GrowMaskWithBlur", "notes 点名 layerstyle 那边缺的类");
	/* 1.0.3 待①：同一支拆开——两套都不齐也先写身份 stamp（identified:true / applied:false），卡片才有链标签与换链入口。 */
	eq(wf.get("save-both-miss")?.inpaintChain?.identified, true, "1.0.3 待①：两套都不齐 ⇒ 仍写链【身份】stamp（identified:true）");
	eq(wf.get("save-both-miss")?.inpaintChain?.applied, false, "负控：applied:false —— 缺节点没装上之前不换链");
	eq(idsWith(wf.graphOf("save-both-miss"), /^dshic_/).length, 0, "两套都不齐 ⇒ 图按原样存");
	ok((wf.get("save-both-miss")?.tags ?? []).includes(INPAINT_CHAIN_TAGS.goohai), "1.0.3 待①：识别成功就补该套链标签（R2 卡片读的就是这一格）；另一套的标签仍不补");
	ok((wf.get("save-both-miss")?.tags ?? []).includes(INPAINT_CHAIN_TAGS.layerstyle) === false, "负控：只补图上那一套（goohai）的标签，缺的另一套不补");
}

console.log("--- A6. 签名不命中的编辑图 / 别的 kind ⇒ 零行为、连键都不加 ---");
{
	resetFake();
	const dir = mkTemp("dsh-102-save-quiet-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	const plain = {
		"1": { class_type: "LoadImage", inputs: { image: "a.png" }, _meta: { title: "加载图像" } },
		"2": { class_type: "VAEEncode", inputs: { pixels: ["1", 0], vae: ["3", 0] }, _meta: { title: "VAE 编码" } },
		"3": { class_type: "VAELoader", inputs: { vae_name: "vae.safetensors" }, _meta: { title: "VAE" } },
		"4": { class_type: "KSampler", inputs: { model: ["5", 0], latent_image: ["2", 0], seed: 1, steps: 20, cfg: 4, denoise: 0.7, sampler_name: "euler", scheduler: "normal" }, _meta: { title: "采样" } },
		"5": { class_type: "UNETLoader", inputs: { unet_name: "model.safetensors", weight_dtype: "default" }, _meta: { title: "UNet" } },
		"6": { class_type: "VAEDecode", inputs: { samples: ["4", 0], vae: ["3", 0] }, _meta: { title: "VAE 解码" } },
		"7": { class_type: "SaveImage", inputs: { images: ["6", 0], filename_prefix: "dsh" }, _meta: { title: "保存" } },
	};
	const rPlain = await call(SAVE, { name: "save-plain", kind: "inpaint", graph: clone(plain), bindings: entryBindings(plain, "inpaint"), defaults: {}, tags: [] });
	eq(rPlain.status, 200, "普通 inpaint 图保存 200");
	ok(Object.hasOwn(rPlain.body ?? {}, "inpaintChainResult") === false, "签名不命中的 inpaint 图 ⇒ 保存回执里【没有】 inpaintChainResult 键");
	eq(wf.get("save-plain")?.inpaintChain, undefined, "签名不命中 ⇒ 不写 inpaintChain 元数据");
	const rImage = await call(SAVE, { name: "save-image-kind", kind: "image", graph: clone(GOOHAI), bindings: entryBindings(GOOHAI, "image"), defaults: {}, tags: [] });
	eq(rImage.status, 200, "kind=image 存这张链图也 200（保存本身不管链）");
	ok(Object.hasOwn(rImage.body ?? {}, "inpaintChainResult") === false, "kind=image ⇒ 完全不进换链这段（连回执键都不加）");
	eq(wf.get("save-image-kind")?.inpaintChain, undefined, "kind=image ⇒ 不写链元数据");
	eq(wf.get("save-image-kind")?.kind, "image", "kind=image 条目按 image 存着");
}

console.log("--- A7. 现势钉：改写链占位绑定 + 蒙版注入 = 400（1.0.1 现势），换链是归一化出口 ---");
{
	resetFake();
	const dir = mkTemp("dsh-102-bypass-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	const rows = entryBindings(GOOHAI, "inpaint");
	ok(rows.some((row) => row.node === "dsh_prompt" && row.ph === "prompt"), "autoBind 对带改写链的图交一枚 dsh_prompt.value→prompt（运行期注入的占位落点）");
	const r400 = await call(SAVE, { name: "bypass-400", kind: "inpaint", graph: clone(GOOHAI), bindings: rows, defaults: {}, tags: [] });
	eq(r400.status, 400, "现势钉：蒙版注入之后那枚占位绑定失效 ⇒ 保存 400（1.0.1 就有这条检查，不是这轮换链接出来的）");
	has(r400.body?.error ?? "", "注入蒙版入口之后这些绑定在这张图上不成立", "400 来自 0.9.6 蒙版注入之后的 checkBindings");
	eq(wf.get("bypass-400"), null, "400 之前不写盘：条目根本不存在");
	// 归一化出口（设计文档 §1.6 处置2）：手动换一次链，图变成 N-1 归一化模板，同一张图的保存就成立了。
	const seeded = wf.save({ name: "bypass-ok", kind: "inpaint", graph: clone(GOOHAI), bindings: rows, defaults: {}, tags: [INPAINT_CHAIN_TAGS.goohai] });
	ok(seeded?.rewriteBypass !== undefined && seeded?.rewriteBypass !== null, "直接 store.save 写盘的条目带着 rewriteBypass（改写链在场）");
	const swapped = await call(SWAP, { name: "bypass-ok", target: "layerstyle" });
	eq(swapped.status, 200, "手动换链不经过蒙版注入，不受那条现势影响");
	eq(detectRewriteChain(wf.graphOf("bypass-ok")).detected, false, "换链之后的图里没有改写链了");
	ok((wf.get("bypass-ok")?.bindings ?? []).some((row) => row.node === "dshic_l_prompt" && row.ph === "prompt"), "prompt 绑定落到真实文本节点 dshic_l_prompt.value（不再是注入占位）");
	const resave = await call(SAVE, { name: "bypass-ok", kind: "inpaint", graph: clone(wf.graphOf("bypass-ok")), bindings: wf.get("bypass-ok")?.bindings ?? [], defaults: {}, tags: wf.get("bypass-ok")?.tags });
	eq(resave.status, 200, "归一化之后同一张图（含蒙版注入）保存不再 400 ⇒ 换链正是那条归一化出口");
	eq(resave.body?.inpaintChainResult?.swapped, false, "归一化之后再保存也不换链（当前套完整）");
}

/* ================================================================================
   B. 手动换链路由 POST /comfyui/workflows/inpaint-chain
   ================================================================================ */

const seed = (wf, name, kind, graph, tags) => {
	const saved = wf.save({ name, kind, graph: clone(graph), bindings: entryBindings(graph, kind), defaults: {}, tags });
	return { saved, path: wf.absOf(saved.file) };
};
const readText = (path) => readFileSync(path, "utf8");

console.log("--- B1. 成功换链：回执形状、图/标签/元数据/绑定落盘 ---");
{
	resetFake();
	const dir = mkTemp("dsh-102-manual-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	const { saved, path } = seed(wf, "man-g", "inpaint", GOOHAI, ["我的提示", INPAINT_CHAIN_TAGS.goohai]);
	const beforeGraph = clone(wf.graphOf("man-g"));
	const beforeFrames = stableFrames(beforeGraph);
	const beforeBytes = readText(path);
	ok(beforeBytes.includes("GH_MaskCropV2"), "换链前条目图里是 goohai 链");
	const r = await call(SWAP, { name: "man-g" });
	eq(r.status, 200, "换链路由返回 200");
	eq(r.body?.switched, true, "switched:true");
	eq(r.body?.from, "goohai", "回执 from = 换链前那一套");
	eq(r.body?.to, "layerstyle", "target 省略 ⇒ 在两套之间翻，换到 layerstyle");
	eq(r.body?.chain?.variant, "layerstyle", "回执 chain.variant");
	eq(r.body?.chain?.fromVariant, "goohai", "回执 chain.fromVariant");
	eq(r.body?.chain?.templateId, "dshic_l_v1", "回执 chain.templateId");
	eq(r.body?.chain?.tag, INPAINT_CHAIN_TAGS.layerstyle, "回执 chain.tag 是精确串「Layerstyle蒙版处理」");
	eq(r.body?.chain?.switchedBy, "manual", "手动换链写 switchedBy:\"manual\"");
	ok(Array.isArray(r.body?.chain?.nodes) && r.body.chain.nodes.length > 0 && r.body.chain.nodes.every((id) => String(id).startsWith("dshic_")), "回执 chain.nodes 全是 dshic_ 模板节点");
	eqJson(r.body?.tags, ["我的提示", INPAINT_CHAIN_TAGS.layerstyle], "回执 tags：去旧加新，用户标签保留");
	ok(Array.isArray(r.body?.notes) && r.body.notes.length > 0, "回执带 notes（都干了什么、摘了哪些旋钮）");
	eq(r.body?.overridden, false, "非 dev 条目 overridden:false");
	eq(r.body?.graphFile, "workflows/inpaint/man-g.json", "回执 graphFile 指向 store 里的图文件");
	eq(r.body?.kind, "inpaint", "回执 kind 保持条目原 kind（换链不改分类）");
	const row = wf.get("man-g");
	eq(row?.inpaintChain?.variant, "layerstyle", "条目元数据写进 layerstyle");
	eqJson(row?.tags, ["我的提示", INPAINT_CHAIN_TAGS.layerstyle], "落盘标签与回执一致");
	const after = wf.graphOf("man-g");
	eq(readText(path) !== beforeBytes, true, "store 里的图文件真的被改写");
	ok(readText(path).includes("dshic_l_restore"), "落盘图里有新链的回补节点");
	eq(sameStableFrames(beforeFrames, stableFrames(after)), true, `换链保住用户的 LoadImage / SaveImage / 加载器与参数 —— 实得：${framesComplaint(beforeFrames, stableFrames(after))}`);
	eq(danglingEdges(after).length, 0, "落盘图没有断线");
	eq(brokenBindings(after, row?.bindings).length, 0, "落盘绑定没有失效行");
	eq(checkBindings(after, row?.bindings ?? [], "inpaint").length, 0, "落盘绑定过 checkBindings");
	const bypassAfter = wf.get("man-g")?.rewriteBypass;
	ok(bypassAfter === undefined || bypassAfter === null || bypassAfter.detected !== true, `换到归一化模板之后 rewriteBypass 不再是「检测到」（§2.4），实得 ${JSON.stringify(bypassAfter)}`);
	ok(detectRewriteChain(after).detected === false, "换链之后的图里不再有可检测的改写链（rewriteBypass 归 absent 的根据）");
	// 再换回去：翻面 + 标签回到 goohai
	const back = await call(SWAP, { name: "man-g" });
	eq(back.status, 200, "再换一次（翻回 goohai）也 200");
	eq(back.body?.to, "goohai", "省略 target 就在两套之间翻");
	eq(back.body?.chain?.templateId, "dshic_g_v1", "换回 goohai 用的是 goohai 模板");
	eqJson(wf.get("man-g")?.tags, ["我的提示", INPAINT_CHAIN_TAGS.goohai], "标签跟着翻回「Goohai蒙版处理」");
	const backGraph = wf.graphOf("man-g");
	// 换链铺的是 dshic_* 模板节点（幂等重插靠这套固定 id），不是样例图上的 #201 —— 换回去也一样用模板 id。
	ok(backGraph["dshic_g_crop"] !== undefined && classOf(backGraph["dshic_g_crop"]) === "GH_MaskCropV2", "换回去之后图上又是 goohai 链的裁切节点（dshic_g_crop）");
	ok(backGraph["dshic_g_restore"] !== undefined && classOf(backGraph["dshic_g_restore"]) === "GH_CropRestore", "换回去之后回补节点也是 goohai 模板那一套（dshic_g_restore）");
	eq(danglingEdges(backGraph).length, 0, "换回去也没有断线");
	ok(sameStableFrames(beforeFrames, stableFrames(backGraph)), `往返两轮之后用户的稳定帧仍然没动 —— 实得：${framesComplaint(beforeFrames, stableFrames(backGraph))}`);
}

console.log("--- B2. 幂等：同套再换一次 ⇒ switched:false + alreadyChained，条目字节不动 ---");
{
	resetFake();
	const dir = mkTemp("dsh-102-idem-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	const { path } = seed(wf, "idem-g", "inpaint", GOOHAI, [INPAINT_CHAIN_TAGS.goohai]);
	const first = await call(SWAP, { name: "idem-g", target: "layerstyle" });
	eq(first.body?.switched, true, "第一次换链 switched:true");
	const bytesAfter = readText(path);
	const rowAfter = clone(wf.get("idem-g"));
	const again = await call(SWAP, { name: "idem-g", target: "layerstyle" });
	eq(again.status, 200, "第二次（已是目标套）仍 200，不是错误");
	eq(again.body?.switched, false, "幂等：switched:false");
	eq(again.body?.alreadyChained, true, "幂等：alreadyChained:true");
	eq(again.body?.to, again.body?.from, "幂等：to === from");
	has(JSON.stringify(again.body?.notes ?? []), "已经是", "幂等回执的 note 说明「已经是…链，没有改动」");
	eq(readText(path), bytesAfter, "幂等这一支不重写图文件（字节完全一致）");
	eqJson(wf.get("idem-g")?.tags, rowAfter?.tags, "幂等这一支不动标签");
	eq(wf.get("idem-g")?.inpaintChain?.addedAt, rowAfter?.inpaintChain?.addedAt, "幂等这一支不刷 stamp 时间戳");
	// resetFake() 在 B 段开头把计数归零：这一节里只有一发真探测（第一次换链），幂等那一支连探测都不发。
	eq(fake.hits, 1, `换链只发【一发】 /object_info（§3.2），幂等那一支连这一发也省了 —— 实得 ${fake.hits} 次：${fake.urls.join(" , ")}`);
}

console.log("--- B3. 目标套缺节点 ⇒ 400 中文点名缺哪几个类，条目零变更 ---");
{
	resetFake();
	const dir = mkTemp("dsh-102-miss-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	const { path } = seed(wf, "miss-g", "inpaint", GOOHAI, [INPAINT_CHAIN_TAGS.goohai]);
	const bytesBefore = readText(path);
	const rowBefore = clone(wf.get("miss-g"));
	missing(["GrowMaskWithBlur", "LayerUtility: RestoreCropBox"]);
	const r = await call(SWAP, { name: "miss-g", target: "layerstyle" });
	eq(r.status, 400, "目标套缺节点 ⇒ 400");
	has(r.body?.error ?? "", "这台 ComfyUI 上没有", "拒绝文案开头与设计文档一致");
	has(r.body?.error ?? "", "GrowMaskWithBlur", "拒绝文案点名缺的类之一");
	has(r.body?.error ?? "", "LayerUtility: RestoreCropBox", "拒绝文案点名缺的类之二");
	has(r.body?.error ?? "", "不能换成", "拒绝文案说清不能换成哪一套");
	eq(readText(path), bytesBefore, "拒绝之后图文件一个字节都没变");
	eqJson(wf.get("miss-g")?.tags, rowBefore?.tags, "拒绝之后标签没动");
	eq(wf.get("miss-g")?.inpaintChain, rowBefore?.inpaintChain, "拒绝之后元数据没动");
	ok(existsSync(join(dir, DEV_OVERRIDE_DIR_NAME)) === false, "拒绝也不会往 store 里留 dev 覆盖目录");
}

console.log("--- B4. 探测失败 ⇒ 502 中文理由，条目零变更 ---");
{
	resetFake();
	fake.down = true;
	const dir = mkTemp("dsh-102-probe-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	const { path } = seed(wf, "probe-g", "inpaint", GOOHAI, [INPAINT_CHAIN_TAGS.goohai]);
	const bytesBefore = readText(path);
	const r = await call(SWAP, { name: "probe-g", target: "layerstyle" });
	eq(r.status, 502, "读不到 /object_info ⇒ 502（不是 400，不是静默换）");
	has(r.body?.error ?? "", "换链要先读 ComfyUI 的 /object_info", "502 文案与设计文档一致");
	eq(readText(path), bytesBefore, "502 之后条目零变更");
	eq(wf.get("probe-g")?.inpaintChain, undefined, "502 之后也没写链元数据");
	fake.down = false;
}

console.log("--- B5. 认不出链 / kind 不对 / 参数不对 ⇒ 按设计文档拒绝 ---");
{
	resetFake();
	const dir = mkTemp("dsh-102-reject-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	const plain = {
		"10": { class_type: "LoadImage", inputs: { image: "a.png" }, _meta: { title: "加载图像" } },
		"11": { class_type: "LoadImageMask", inputs: { image: "m.png", channel: "red" }, _meta: { title: "蒙版" } },
		"12": { class_type: "VAEEncode", inputs: { pixels: ["10", 0], vae: ["13", 0] }, _meta: { title: "VAE 编码" } },
		"13": { class_type: "VAELoader", inputs: { vae_name: "vae.safetensors" }, _meta: { title: "VAE" } },
		"14": { class_type: "KSampler", inputs: { model: ["15", 0], latent_image: ["12", 0], mask: ["11", 0], seed: 1, steps: 20, cfg: 4, denoise: 0.7, sampler_name: "euler", scheduler: "normal" }, _meta: { title: "采样" } },
		"15": { class_type: "UNETLoader", inputs: { unet_name: "model.safetensors", weight_dtype: "default" }, _meta: { title: "UNet" } },
		"16": { class_type: "VAEDecode", inputs: { samples: ["14", 0], vae: ["13", 0] }, _meta: { title: "VAE 解码" } },
		"17": { class_type: "SaveImage", inputs: { images: ["16", 0], filename_prefix: "dsh" }, _meta: { title: "保存" } },
	};
	seed(wf, "plain-e", "inpaint", plain, []);
	const rPlain = await call(SWAP, { name: "plain-e", target: "layerstyle" });
	eq(rPlain.status, 400, "认不出两套链之一的图 ⇒ 400（换链会毁掉它）");
	has(rPlain.body?.error ?? "", "没有可识别的放大链/回补链", "拒绝文案与设计文档一致");
	eq(wf.get("plain-e")?.inpaintChain, undefined, "认不出链 ⇒ 不写元数据");

	seed(wf, "image-e", "image", GOOHAI, []);
	const rKind = await call(SWAP, { name: "image-e", target: "layerstyle" });
	eq(rKind.status, 400, "kind=image 的条目 ⇒ 400");
	has(rKind.body?.error ?? "", "只有图像编辑类", "kind 拒绝文案与设计文档一致");
	has(rKind.body?.error ?? "", "image", "kind 拒绝文案点名这条目的分类");

	const rMissing = await call(SWAP, { name: "no-such-entry", target: "layerstyle" });
	eq(rMissing.status, 404, "条目不存在 ⇒ 404");
	has(rMissing.body?.error ?? "", "找不到工作流条目", "404 文案与设计文档一致");

	const rName = await call(SWAP, { name: "bad name!", target: "layerstyle" });
	eq(rName.status, 400, "条目名非法 ⇒ 400");
	has(rName.body?.error ?? "", "条目名不合法：", "非法条目名的话术沿用现势前缀");

	const rTarget = await call(SWAP, { name: "plain-e", target: "nope" });
	eq(rTarget.status, 400, "target 不在词表 ⇒ 400");
	has(rTarget.body?.error ?? "", "换链目标只能是 goohai 或 layerstyle。", "target 拒绝文案与设计文档一致");

	const rAction = await call(SWAP, { name: "plain-e", action: "undo" });
	eq(rAction.status, 400, "action 只认 reset ⇒ 400");
	has(rAction.body?.error ?? "", "reset", "action 拒绝文案点名 reset");

	const rGet = await call(SWAP, { name: "plain-e" }, "GET");
	eq(rGet.status, 405, "非 POST ⇒ 405");
}

console.log("--- B6. 已增过外补画板链的条目 ⇒ 400 先撤销增链（§3.5） ---");
{
	resetFake();
	const dir = mkTemp("dsh-102-clash-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	const graph = clone(GOOHAI);
	graph["900"] = { class_type: "GH_FakeBoard", inputs: { image: ["310", 0] }, _meta: { title: "外补画板（夹具）" } };
	const stamp = {
		pluginMade: true,
		addedAt: "2026-01-01T00:00:00.000Z",
		boardClass: "GH_FakeBoard",
		boardId: "900",
		sourceKind: "edit",
		level: "goohai-board",
		inserted: ["900"],
		carrier: "none",
		edges: [{ node: "347", input: "images", was: ["310", 0] }],
	};
	const saved = wf.save({ name: "clash-o", kind: "outpaint", graph, bindings: entryBindings(graph, "outpaint"), defaults: {}, tags: [INPAINT_CHAIN_TAGS.goohai], outpaintChain: stamp });
	ok(saved?.outpaintChain !== undefined, "夹具条目带上了 outpaintChain 元数据（0.9.6 那套口径）");
	const r = await call(SWAP, { name: "clash-o", target: "layerstyle" });
	eq(r.status, 400, "带着增链元数据的条目 ⇒ 400，不硬换");
	has(r.body?.error ?? "", "这条图已经增过外补画板链", "冲突文案与设计文档一致");
	has(r.body?.error ?? "", "请先撤销增链", "冲突文案给出下一步");
	eq(wf.get("clash-o")?.inpaintChain, undefined, "冲突这一支不写蒙版链元数据");
}

console.log("--- B7. store 里的图被改成非 API 格式 ⇒ 500（沿用现势文案） ---");
{
	resetFake();
	const dir = mkTemp("dsh-102-badgraph-");
	const wf = createWorkflowStore(dir, { log });
	const call = mount(wf);
	const { path } = seed(wf, "bad-g", "inpaint", GOOHAI, [INPAINT_CHAIN_TAGS.goohai]);
	writeFileSync(path, '{"nonsense":1}', "utf8");
	const r = await call(SWAP, { name: "bad-g", target: "layerstyle" });
	eq(r.status, 500, "图不是 API 格式 ⇒ 500（这是插件侧的坏状态，不是用户写坏的 body）");
	has(r.body?.error ?? "", "is not an API-format graph", "500 文案沿用 0.9.6 增链那条的现势话术");
}

/* ================================================================================
   C. 开发通道条目：换链走用户数据区覆盖记录，dev/ 字节零变化
   ================================================================================ */

console.log("--- C1/C2. dev 条目换链 ⇒ store/dev-overrides 生效；list/get/graphOf 按覆盖读 ---");
{
	resetFake();
	const noiseBefore = noise.length;
	const bundle = mkTemp("dsh-102-devbundle-");
	mkdirSync(join(bundle, "dev", "workflows", "inpaint"), { recursive: true });
	const graphRel = "workflows/inpaint/dev-goohai.json";
	const graphAbs = join(bundle, "dev", graphRel);
	const fixtureText = `${JSON.stringify(GOOHAI, null, "\t")}\n`;
	writeFileSync(graphAbs, fixtureText, "utf8");
	const channelText = JSON.stringify(
		{
			schema: 1,
			baseUrl: COMFY,
			note: "测试用的临时开发通道包（只在 mkdtemp 里，仓库 dev/ 不参与写）",
			entries: [
				{
					name: "dev-goohai",
					kind: "inpaint",
					file: graphRel,
					order: 40,
					tags: [INPAINT_CHAIN_TAGS.goohai, "样例"],
					bindings: [
						{ node: "310", input: "image", ph: "image_name" },
						{ node: "255", input: "negative_prompt", ph: "negative" },
						{ node: "267", input: "noise_seed", ph: "seed" },
						{ node: "311", input: "width", ph: "width" },
						{ node: "311", input: "height", ph: "height" },
					],
					rewriteBypass: GOOHAI_ROW?.rewriteBypass ?? { detected: true, reason: "rewrite-chain", targets: [{ node: "255", input: "prompt" }], chain: ["179", "277", "308", "332"], injected: "dsh_prompt" },
				},
			],
			kinds: { image: [], edit: [], inpaint: ["dev-goohai"], outpaint: [], video: [], tts: [], upscale: [] },
			kindNotes: { image: "本临时包没有", edit: "本临时包没有", inpaint: "两套 Qwen 局部重绘链样例", outpaint: "本临时包没有", video: "本临时包没有", tts: "本临时包没有", upscale: "本临时包没有" },
		},
		null,
		"\t",
	) + "\n";
	const channelAbs = join(bundle, "dev", "channel.json");
	writeFileSync(channelAbs, channelText, "utf8");
	const storeDir = mkTemp("dsh-102-devstore-");
	const channel = readDevChannel(bundle, { log });
	eq(channel.enabled, true, "临时开发通道包读起来了（条目在册）");
	const wf = withDevWorkflowStore(createWorkflowStore(storeDir, { log }), channel, { log });
	const call = mount(wf);
	const row0 = wf.get("dev-goohai");
	ok(row0 !== null && row0 !== undefined, "dev 条目在 list/get 里在册");
	eq(row0?.tags?.includes(INPAINT_CHAIN_TAGS.goohai), true, "换链前 dev 条目的标签来自 dev 行");
	ok(row0?.rewriteBypass !== undefined && row0?.rewriteBypass !== null, "换链前 dev 条目带着通道里那份 rewriteBypass（下面要用它证明换链会摘掉）");
	eq(noise.length - noiseBefore, 0, "没写过覆盖记录时【不】刷「覆盖记录读不出来」这类日志（缺文件是正常态）");

	const r = await call(SWAP, { name: "dev-goohai" });
	eq(r.status, 200, "dev 条目手动换链 200");
	eq(r.body?.switched, true, "dev 条目 switched:true");
	eq(r.body?.overridden, true, "回执 overridden:true —— 这份改动落在覆盖记录里");
	has(r.body?.graphFile ?? "", `${DEV_OVERRIDE_DIR_NAME}/dev-goohai.json`, "回执 graphFile 指向覆盖记录文件");
	eq(existsSync(join(storeDir, DEV_OVERRIDE_DIR_NAME, "index.json")), true, "store/dev-overrides/index.json 已写（设计文档 §4.2 的路径）");
	eq(existsSync(join(storeDir, DEV_OVERRIDE_DIR_NAME, "dev-goohai.json")), true, "store/dev-overrides/dev-goohai.json 已写");
	eq(readText(graphAbs), fixtureText, "dev/ 里那张图【字节零变化】（换链只写用户数据区）");
	eq(readText(channelAbs), channelText, "dev/channel.json 也字节零变化");
	eq(existsSync(join(storeDir, "index.json")) === false || readText(join(storeDir, "index.json")).includes("dev-goohai") === false, true, "覆盖记录【不】混进 store/index.json（createWorkflowStore 从来看不到它）");

	const row1 = wf.get("dev-goohai");
	eq(row1?.inpaintChain?.variant, "layerstyle", "get() 投影出覆盖记录里的链元数据");
	eq(row1?.inpaintChain?.switchedBy, "manual", "覆盖记录里的 stamp 是 manual");
	// 去旧加新（§2.6）：旧链标签摘掉、新链标签排到尾部，用户自己的「样例」保留在原位。
	eqJson(row1?.tags, ["样例", INPAINT_CHAIN_TAGS.layerstyle], "list/get 投影的标签：去旧加新之后那一格");
	eq(row1?.updatedAt === row0?.updatedAt, false, "get() 的 updatedAt 跟着覆盖记录走（面板要能看出这条被改过）");
	eq(row1?.rewriteBypass ?? null, null, "换到归一化模板后 rewriteBypass 不再挂着（投影按覆盖记录里的图重算）");
	const g1 = wf.graphOf("dev-goohai");
	ok(idsWith(g1, /^dshic_l_/).length >= 10, "graphOf() 返回的是覆盖记录里的新图");
	eq(g1["201"], undefined, "覆盖生效时旧链节点不再出现");
	eq(danglingEdges(g1).length, 0, "覆盖里的图没有断线");
	eq(brokenBindings(g1, row1?.bindings).length, 0, "覆盖里的绑定没有失效行");
	ok((row1?.bindings ?? []).some((row2) => row2.ph === "width") === false, "dev 行那对有害的 #311.width/#311.height 绑定被换链清掉了（§1.5 处置1）");
	ok((row1?.bindings ?? []).some((row2) => row2.node === "dshic_l_enc" && row2.ph === "negative"), "负面提示词绑定重映射到新链编码器");
	ok((row1?.bindings ?? []).some((row2) => row2.node === "dshic_l_ks" && row2.ph === "steps"), "换到 layerstyle 之后补上了 steps 旋钮（目标套支持）");
	ok((wf.list() ?? []).some((row2) => row2.name === "dev-goohai" && row2.inpaintChain?.variant === "layerstyle"), "list() 也投影出链元数据（R2 卡片读这一格）");
	ok((wf.list() ?? []).some((row2) => row2.name === "dev-goohai" && (row2.tags ?? []).includes(INPAINT_CHAIN_TAGS.layerstyle)), "list() 投影出链标签");
	/* F2：覆盖记录是在【某一版夹具】上换出来的，索引行因此记着当时的夹具时间戳（baseUpdatedAt）。
	   作者之后又改了夹具 ⇒ 覆盖【照旧生效】（换链是用户动的手，作者改夹具不该悄悄抹掉用户的换链结果），
	   但行上要带得出中文过期提示、并留着「撤销」这条路。 */
	eq(row1?.devChainOverride?.stale, false, "刚换完那刻不过期：baseUpdatedAt 就是 dev 行当时的时间戳");
	eq(row1?.devChainOverride?.note ?? "", "", "不过期时 note 是空串（面板只在过期时说话）");
	has(row1?.devChainOverride?.file ?? "", `${DEV_OVERRIDE_DIR_NAME}/dev-goohai.json`, "过期判定那一格也点名覆盖记录文件（面板不用自己拼路径）");
	eq(row1?.devChainOverride?.overridden, true, "那一格同时把「已被覆盖」说清楚（dev 行自己不带这个事实）");
	const bumped = JSON.parse(channelText);
	bumped.entries[0].updatedAt = "2031-01-01T00:00:00.000Z"; // 等价于作者改过夹具之后、通道行上的现值
	writeFileSync(channelAbs, `${JSON.stringify(bumped, null, "\t")}\n`, "utf8");
	// 重新读一遍通道包：真机上这就是「作者改了 dev/，下一次进程读到新字节」的等价场景（storeDir 不动 ⇒ 覆盖还在）。
	const wfAfter = withDevWorkflowStore(createWorkflowStore(storeDir, { log }), readDevChannel(bundle, { log }), { log });
	const staleRow = wfAfter.get("dev-goohai");
	eq(staleRow?.devChainOverride?.stale, true, "作者改夹具之后 ⇒ 覆盖被判过期（baseUpdatedAt ≠ 行现值）");
	has(staleRow?.devChainOverride?.note ?? "", "又被作者更新过", "过期提示是中文，并说清是作者改的、不是插件自己改的");
	has(staleRow?.devChainOverride?.note ?? "", "撤销", "过期提示把可撤销这条路端出来");
	eq(staleRow?.inpaintChain?.variant, "layerstyle", "过期【不】让覆盖失效：读的仍是换链那一份");
	ok(idsWith(wfAfter.graphOf("dev-goohai"), /^dshic_/).length >= 10, "过期时 graphOf() 仍返回覆盖图（不静默退回夹具）");
	ok((wfAfter.list() ?? []).some((x) => x.name === "dev-goohai" && x.devChainOverride?.stale === true), "list() 也带过期标记（卡片要说这一格）");
	/* F4：graphOf() 每次给一份【私有副本】—— 与 createWorkflowStore.graphOf (lib/workflows.js:3633) 同一个口径。
	   缓存同一份引用时，面板 / 换链路由就地改过的图会串进下一次读，覆盖记录跟着脏。 */
	const gCopyA = wfAfter.graphOf("dev-goohai");
	const gCopyB = wfAfter.graphOf("dev-goohai");
	eq(gCopyA === gCopyB, false, "连着两次 graphOf() 不是同一个对象引用");
	gCopyA["9998"] = { class_type: "SaveImage", inputs: {} };
	eq(wfAfter.graphOf("dev-goohai")["9998"], undefined, "改上一次拿到的那张图，不会污染下一次读到的图");

	// 在覆盖上再换一次（迭代），然后 reset 撤销覆盖
	const r2 = await call(SWAP, { name: "dev-goohai", target: "goohai" });
	eq(r2.status, 200, "在覆盖记录上再换一次也 200（迭代不是新建）");
	eq(r2.body?.from, "layerstyle", "第二轮从 layerstyle 出发");
	eq(r2.body?.to, "goohai", "第二轮换回 goohai");
	ok(readText(join(storeDir, DEV_OVERRIDE_DIR_NAME, "dev-goohai.json")).includes("dshic_g_restore"), "第二轮换链写进同一份覆盖记录（图上出现 goohai 模板的回补节点）");
	eq(wf.get("dev-goohai")?.inpaintChain?.fromVariant, "layerstyle", "覆盖记录里的 fromVariant 跟着第二轮更新");
	const reset = await call(SWAP, { name: "dev-goohai", action: "reset" });
	eq(reset.status, 200, "action:\"reset\" 撤销覆盖 200");
	eq(reset.body?.reset, true, "回执 reset:true");
	eq(reset.body?.overridden, true, "撤销前确实有覆盖（overridden:true）");
	eq(existsSync(join(storeDir, DEV_OVERRIDE_DIR_NAME, "dev-goohai.json")), false, "撤销之后覆盖记录文件被删掉");
	eq(wf.get("dev-goohai")?.inpaintChain, undefined, "撤销之后 get() 回到 dev 行的读法（没有链元数据）");
	eqJson(wf.get("dev-goohai")?.tags, [INPAINT_CHAIN_TAGS.goohai, "样例"], "撤销之后标签回到 dev 行那一份");
	eq(JSON.stringify(wf.graphOf("dev-goohai")) === JSON.stringify(GOOHAI), true, "撤销之后 graphOf() 又是 dev/ 里那张原图");
	eq(readText(graphAbs), fixtureText, "整轮 dev 测试结束，dev/ 夹具仍然字节零变化");

	// dev 条目上探测失败 ⇒ 502，且不留半套覆盖
	fake.down = true;
	const rFail = await call(SWAP, { name: "dev-goohai", target: "layerstyle" });
	eq(rFail.status, 502, "dev 条目探测失败也 502");
	eq(existsSync(join(storeDir, DEV_OVERRIDE_DIR_NAME, "dev-goohai.json")), false, "探测失败【不】写覆盖记录");
	eq(wf.get("dev-goohai")?.inpaintChain, undefined, "探测失败之后 dev 条目保持原读法");
	fake.down = false;
	// 非 dev 条目不认 reset
	const plainDir = mkTemp("dsh-102-reset-guard-");
	const plainWf = createWorkflowStore(plainDir, { log });
	const plainCall = mount(plainWf);
	seed(plainWf, "store-entry", "inpaint", GOOHAI, [INPAINT_CHAIN_TAGS.goohai]);
	const badReset = await plainCall(SWAP, { name: "store-entry", action: "reset" });
	eq(badReset.status, 400, "非 dev 条目用 action:\"reset\" ⇒ 400（撤销覆盖只对 dev 条目有意义）");
	has(badReset.body?.error ?? "", "开发通道", "400 文案说明这是开发通道专用");
}

/* ---------- 收尾：仓库真文件与临时目录 ------------------------------------------- */

console.log("--- D. 仓库真文件零改动 ---");
{
	eq(readFileSync(join(ROOT, "dev", "channel.json"), "utf8"), DEV_BYTES_BEFORE.channel, "仓库 dev/channel.json 在这轮测试里没被写过");
	eq(readFileSync(join(ROOT, "dev", "workflows", "inpaint", "qwen21-inpaint-goohai.json"), "utf8"), DEV_BYTES_BEFORE.goohai, "仓库 dev/ 的 goohai 夹具没被写过");
	eq(readFileSync(join(ROOT, "dev", "workflows", "inpaint", "qwen21-inpaint-layerstyle.json"), "utf8"), DEV_BYTES_BEFORE.layerstyle, "仓库 dev/ 的 layerstyle 夹具没被写过");
	eq(existsSync(join(ROOT, "store", "dev-overrides")), false, "这轮测试没在仓库 store/ 下留下 dev-overrides 目录");
	const touched = scratch.filter((dir) => existsSync(dir));
	ok(touched.length > 0, `所有写盘都落在 ${touched.length} 个 mkdtemp 临时目录里`);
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
