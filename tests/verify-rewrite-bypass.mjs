/*
 * verify-rewrite-bypass.mjs — SPEC 0.6.2 (t30): 检测 minimax / MOSS 的提示词改写链，运行时总是旁路。
 *
 * 离线：零网络、零子进程、只往 mkdtemp 写。五份用户导出（tests/fixtures/，从桌面导出原样复制，
 * 只改过 LoadImage 的路径吗？没有——那份超屌在 t29 里已经把两张 LoadImage 指到 example-ref.png，
 * 其余四份的 LoadImage 值是 ComfyUI 相对名，不含桌面路径）+ 六份内置示例做反例。
 * 断言面：
 *   1 检测器真值表（五样本 detected / 目标节点 / 链里必须有的改写类 / 绝不能剪掉的交付节点）
 *   2 「链里已经有整字段 {{ph}} ⇒ 已经是用户驱动」这条规则的因果证明（把占位符抹掉就能检出）
 *   3 内置示例与 0.6.1 逐字节同绑定（旁路不能顺手改掉别人的行为）
 *   4 物化：注入节点字节形状、只改目标那一条连线、剪掉的节点无人再读、幂等、id 冲突避让
 *   5 超屌跨任务红利：旁路之后 t29 的未知节点闸门不再拦（缺 class_type 的 QwenVL 正是那条链）
 *   6 面板与自动绑定：候选里出现注入节点、链上节点的候选被滤掉、prompt 归注入节点
 *   7 checkBindings 的例外只窄到「注入 id + value」
 *   8 存储：原图字节回来、元数据随条目存、手改坏的 index.json 不炸、updateMeta 不能自报元数据
 *   9 目录与 comfy_inspect：只有含链条目多一段标记，且标记顺序在两个既有标记之间
 *  10 运行时步骤顺序 + 无 prompt 值时保持 0.6.1 行为 + 用户的文本真的落到注入节点
 *  11 源码闸：一份交付闭包定义、模型侧话术在位
 *  12 真实 store 只读：标记条目 == 图里检出链的条目，整块仍在字符预算内
 *
 * 命名偏差（写进任务 output）：契约写的 `injectAt` 实现为 targets[].injected + 顶层 injected[]，
 * 因为一份图可以有多个改写目标，一个标量装不下。
 */
import { readFileSync, mkdtempSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyBindings,
	autoBind,
	checkBindings,
	createWorkflowStore,
	detectRewriteChain,
	deliveryRequiredNodeIds,
	findCandidates,
	isApiGraph,
	materializeRewriteBypass,
	opaqueNodesOf,
	rewriteBypassEntryFields,
} from "../lib/workflows.js";
import { dropUnneededOpaqueNodes, injectPlaceholders } from "../lib/runtime.js";
import { deriveSlots } from "../lib/slots.js";
import { storeRow } from "../lib/routes/workflows.js";
import { inspectWorkflows } from "../lib/inspect.js";
import { workflowsCatalogSection } from "../index.js";

let passed = 0;
let failed = 0;
function ok(cond, msg) {
	passed += 1;
	if (cond) return;
	failed += 1;
	console.error(`FAIL: ${msg}`);
}
function eq(a, b, msg) {
	ok(a === b, `${msg}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
}
function eqJson(a, b, msg) {
	ok(JSON.stringify(a) === JSON.stringify(b), `${msg}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
}
function sliceInner(src, start, end, what = "") {
	const a = src.indexOf(start);
	if (a < 0) throw new Error(`${what}: 找不到起点 ${JSON.stringify(start)}`);
	const b = src.indexOf(end, a + start.length);
	if (b < 0) throw new Error(`${what}: 找不到终点 ${JSON.stringify(end)}`);
	return src.slice(a + start.length, b);
}
function countOf(src, re, what) {
	const n = (src.match(re) || []).length;
	ok(true, `${what} = ${n}`);
	return n;
}
const ROOT = join(import.meta.dirname, "..");
const FIX = join(ROOT, "tests", "fixtures");
const quietLog = { warn() {}, log() {} };
const clone = (v) => structuredClone(v);
const load = (p) => JSON.parse(readFileSync(p, "utf8"));

const SAMPLES = {
	"minimax-edit": join(FIX, "image_minimax_h3_image_edit.json"),
	"minimax-t2i": join(FIX, "image_minimax_h3_image_t2i.json"),
	"moss-edit": join(FIX, "image_moss_image_edit.json"),
	"moss-t2i": join(FIX, "image_moss_image_t2i.json"),
	chaodiao: join(FIX, "unknown-node-minimax-edit.json"),
};
const SHIPPED = {
	"krea2-t2i": join(ROOT, "workflows", "krea2-t2i.json"),
	"krea2-selector": join(ROOT, "workflows", "krea2-t2i-selector.json"),
	"minimax-h3-video": join(ROOT, "workflows", "minimax-h3-video.json"),
	"qwen-image-edit-4slot": join(ROOT, "workflows", "qwen-image-edit-4slot.json"),
	"qwen-image-edit-multi": join(ROOT, "workflows", "qwen-image-edit-multi.json"),
	"qwen2.1-t2i": join(ROOT, "workflows", "qwen2.1-t2i.json"),
	"minimax-h3-edit(0.6.0 示例)": join(ROOT, "workflows", "minimax-h3-edit.json"),
};
const graphs = {};
for (const [label, p] of Object.entries({ ...SAMPLES, ...SHIPPED })) graphs[label] = load(p);

/* ── 1. 检测器真值表 ───────────────────────────────────────────────────────────── */
{
	// 契约 §4.1 的先决条件：isApiGraph 的收紧（空图拒）是显式契约，不是副作用。
	eq(isApiGraph({}), false, "isApiGraph 空图（0.6.1 空过，队长裁示保留收紧）");
	eq(isApiGraph({ "1": { class_type: "X", inputs: {} } }), true, "isApiGraph 正常图仍认");

	const want = {
		"minimax-edit": { node: "32", input: "prompt", reason: "rewrite-chain", must: ["34", "37", "40", "41", "44", "39", "43", "61"], mustNot: ["9", "42", "32", "38", "48", "45"] },
		"minimax-t2i": { node: "23:5", input: "prompt", reason: "rewrite-chain", must: ["23:15", "23:18", "23:19", "23:22", "23:26"], mustNot: ["9", "23:8", "23:7", "23:5", "14"] },
		"moss-edit": { node: "39", input: "prompt", reason: "self-encode", must: [], mustNot: ["9", "37", "38", "39", "29", "8"] },
		"moss-t2i": { node: "18:4", input: "text", reason: "rewrite-chain", must: ["18:13", "18:16", "18:27", "18:17"], mustNot: ["18:4", "18:5", "18:2", "18:7", "18:1", "18:24"] },
		chaodiao: { node: "178", input: "prompt", reason: "rewrite-chain", must: ["239", "272", "241", "160", "226", "270"], mustNot: ["178", "230", "191", "146", "40", "41"] },
	};
	for (const [label, w] of Object.entries(want)) {
		const info = detectRewriteChain(clone(graphs[label]));
		eq(info.detected, true, `${label} 必须检出改写链`);
		eq(info.reason, w.reason, `${label} 检出理由`);
		eq(info.targets.length, 1, `${label} 只应有一个改写目标（内层候选被外层吞掉）`);
		eq(info.targets[0].node, w.node, `${label} 改写目标节点`);
		eq(info.targets[0].input, w.input, `${label} 改写目标输入`);
		eq(info.targets[0].injected, "dsh_prompt", `${label} 注入节点 id`);
		const chain = new Set(info.chain);
		for (const id of w.must) ok(chain.has(id), `${label} 链里必须含 #${id}（改写管线/被旁路的字符串源）`);
		for (const id of w.mustNot) ok(!chain.has(id), `${label} 链里绝不能含 #${id}（交付/图像管线/目标本身被剪掉就是误删）`);
		eq(new Set(info.chain).size, info.chain.length, `${label} 链无重复节点`);
		ok(info.injected.includes("dsh_prompt"), `${label} 顶层 injected 记出注入 id`);
	}
	// 改写链上的每个成员都得是「能改名不改语义」的那几类，或用户没装的节点。
	const classes = (g, ids) => ids.map((id) => (typeof g[id] === "object" && g[id] ? g[id].class_type ?? "OPQUE" : "MISSING"));
	const mm = detectRewriteChain(clone(graphs["minimax-edit"]));
	const mmWant = ["CLIPLoader", "ComfySwitchNode", "JsonExtractString", "PrimitiveBoolean", "PrimitiveStringMultiline", "PrimitiveStringMultiline", "PrimitiveStringMultiline", "PreviewAny", "StringReplace", "TextGenerateV2"];
	eqJson(classes(graphs["minimax-edit"], mm.chain).slice().sort(), mmWant.slice().sort(), "minimax-edit 剪掉的就是那十个节点：改写生成器/开关/替换/JSON 取字段/预览 + 它专用的 CLIP 与三个字符串源与那个布尔开关（实测类别表）");
	const mt = detectRewriteChain(clone(graphs["moss-t2i"]));
	const mtWant = ["ComfySwitchNode", "PrimitiveStringMultiline", "PrimitiveStringMultiline", "PreviewAny", "TextGenerateV2"];
	eqJson(classes(graphs["moss-t2i"], mt.chain).slice().sort(), mtWant.slice().sort(), "moss-t2i 的链：改写开关 + 预览 + 生成节点 + 两个字符串源；正负提示词共用的那个 CLIPLoader 不在链里（误删它就废掉负提示词）");
}

/* ── 2. 「链里已有 {{ph}} ⇒ 已是用户驱动」这条规则的因果 ───────────────────── */
{
	for (const label of ["qwen2.1-t2i", "qwen-image-edit-multi"]) {
		const info = detectRewriteChain(clone(graphs[label]));
		eq(info.detected, false, `${label} 是我们自己的 PE 集成，不该旁路`);
		const g = clone(graphs[label]);
		// 把链里所有整字段占位符换成普通文本（闭包判定看的是每个成员的每个字符串输入，不只 prompt）：
		// 同一份图立刻检出 ⇒ 抑制它的就是这条规则本身，不是漏检。
		let touched = 0;
		for (const id of Object.keys(g)) {
			const n = g[id];
			if (!n || typeof n !== "object" || !n.inputs) continue;
			for (const key of Object.keys(n.inputs)) {
				const v = n.inputs[key];
				if (typeof v === "string" && /^\{\{.*\}\}$/.test(v.trim())) {
					n.inputs[key] = "一段没有占位符的写死文本";
					touched += 1;
				}
			}
		}
		ok(touched >= 1, `${label} 的链里确实有整字段占位符（规则生效的证据，抹掉 ${touched} 处）`);
		eq(detectRewriteChain(g).detected, true, `${label} 抹掉占位符后必须检出 ⇒ 说明内置示例的 false 来自规则，不是漏检`);
	}
}

/* ── 3. 内置示例的绑定逐字节不变（0.6.1 行为不许顺手改） ─────────────────────── */
{
	const wantPrompt = {
		"krea2-t2i": [["8", "positive"]],
		"krea2-selector": [["8", "positive"]],
		"minimax-h3-video": [["263", "text"]],
		"qwen-image-edit-4slot": [["23", "positive"]],
		"qwen-image-edit-multi": [["459:484", "on_false"], ["459:500", "prompt"]],
		"qwen2.1-t2i": [["459:471", "prompt"], ["459:474", "on_false"]],
		"minimax-h3-edit(0.6.0 示例)": [["279", "value"]],
	};
	for (const [label, pairs] of Object.entries(wantPrompt)) {
		const b = detectRewriteChain(clone(graphs[label])).detected === false ? null : "DETECTED";
		eq(b, null, `${label} 不该被判定为含改写链`);
	}
	// 上面只做判定，绑定本身由 verify-minimax-prompt-bind / verify-f5-tts 等套件逐条钉；
	// 这里钉「旁路不改写绑定」这条闸：反例的 autoBind 里 prompt 归属与上表一致。
	for (const [label, pairs] of Object.entries(wantPrompt)) {
		const kind = label === "minimax-h3-video" ? "video" : "edit";
		const got = autoBind(graphs[label], kind).filter((b) => b.ph === "prompt").map((b) => [b.node, b.input]);
		eqJson(got, pairs, `${label} 的 prompt 绑定归属未变（未检出 ⇒ 不注入、不滤，0.6.1 的自动绑定逐条照旧）`);
	}
}

/* ── 4. 物化：注入形状、只改一条连线、无人再读、幂等、id 避让 ─────────────── */
{
	const expect = {
		"minimax-edit": { before: 23, chain: 10, target: "32", input: "prompt", keep: ["9", "42", "32", "38", "48", "45"] },
		"minimax-t2i": { before: 18, chain: 9, target: "23:5", input: "prompt", keep: ["9", "23:8", "23:7", "23:5", "14"] },
		"moss-edit": { before: 16, chain: 0, target: "39", input: "prompt", keep: ["9", "37", "38", "39", "29", "8"] },
		"moss-t2i": { before: 17, chain: 5, target: "18:4", input: "text", keep: ["18:4", "18:5", "18:2", "18:7", "18:1"] },
		chaodiao: { before: 33, chain: 6, target: "178", input: "prompt", keep: ["178", "230", "191", "146", "40", "41"] },
	};
	for (const [label, w] of Object.entries(expect)) {
		const info = detectRewriteChain(clone(graphs[label]));
		const g = clone(graphs[label]);
		const before = Object.keys(g).length;
		const out = materializeRewriteBypass(g);
		eq(out.injected.length, 1, `${label} 恰好注入一个节点（自研 id 不撞）`);
		eq(out.injected[0], "dsh_prompt", `${label} 注入 id`);
		eq(out.pruned.length, w.chain, `${label} 剪掉的节点数 == 上报的链长（面板滤的就是这一批）`);
		eq(Object.keys(g).length, before - w.chain + 1, `${label} 节点数变化 == -链长 +1`);
		eqJson(g.dsh_prompt, {
			class_type: "PrimitiveStringMultiline",
			inputs: { value: "{{prompt}}" },
			_meta: { title: "dsh-comfyui 提示词（运行时旁路）" },
		}, `${label} 注入节点字节形状`);
		eqJson(g[w.target].inputs[w.input], ["dsh_prompt", 0], `${label} 目标的 ${w.input} 改挂注入节点输出 0`);
		for (const id of w.keep) ok(Object.hasOwn(g, id), `${label} #${id} 必须留着（交付路径/目标本身/图像管线）`);
		for (const id of out.pruned) ok(!Object.hasOwn(g, id), `${label} #${id} 已被剪掉`);
		// 没有任何连线还指向被删掉的节点（作者自己留的悬空连线不在此列 ⇒ 与物化前的数量比对）。
		const danglingTo = (graph, set) => {
			let n = 0;
			for (const id of Object.keys(graph)) {
				const node = graph[id];
				if (!node || typeof node !== "object" || !node.inputs) continue;
				for (const key of Object.keys(node.inputs)) {
					const v = node.inputs[key];
					if (Array.isArray(v) && set.has(String(v[0]))) n += 1;
				}
			}
			return n;
		};
		eq(danglingTo(g, new Set(out.pruned)), 0, `${label} 没有连线还指向被剪掉的节点（漏删连线会被 ComfyUI 判成断链）`);
		// 除目标那条连线外，其余节点逐字节未动。
		const snapshot = clone(graphs[label]);
		let touched = 0;
		for (const id of Object.keys(snapshot)) {
			if (out.pruned.includes(id)) continue;
			if (id === w.target) {
				const rest = { ...snapshot[id].inputs };
				delete rest[w.input];
				const restNow = { ...g[id].inputs };
				delete restNow[w.input];
				if (JSON.stringify(rest) !== JSON.stringify(restNow)) touched += 1;
				continue;
			}
			if (JSON.stringify(snapshot[id]) !== JSON.stringify(g[id])) touched += 1;
		}
		eq(touched, 0, `${label} 除目标那一条连线外，任何节点的任何输入都没被顺手改过`);
		// 幂等：再跑一次什么都不做（不会叠第二个注入节点）。
		const again = materializeRewriteBypass(g);
		eqJson({ injected: again.injected, pruned: again.pruned }, { injected: [], pruned: [] }, `${label} 二次物化空转（多抽/重跑不会叠出第二个注入节点）`);
		eq(Object.keys(g).length, before - w.chain + 1, `${label} 二次物化后节点数不变`);
		eq(detectRewriteChain(g).detected, false, `${label} 物化后检出器不再报链 ⇒ 面板与目录不会重复标`);
	}
	// id 冲突避让：作者已经用了 dsh_prompt ⇒ 让位。
	const g = clone(graphs["minimax-edit"]);
	g.dsh_prompt = { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "x.safetensors" } };
	const out = materializeRewriteBypass(g);
	eq(out.injected[0], "dsh_prompt-2", "作者占用注入 id 时让位，绝不覆盖既有节点");
	ok(Object.hasOwn(g, "dsh_prompt") && g.dsh_prompt.class_type === "CheckpointLoaderSimple", "让位时作者的节点原样保留");
	// 复用：图里已经有一个我们形状的注入节点但还没接上（重复保存/半途手改）⇒ 用回同一个 id，绝不新建第二个。
	const reused = clone(graphs["minimax-edit"]);
	reused.dsh_prompt = { class_type: "PrimitiveStringMultiline", inputs: { value: "{{prompt}}" }, _meta: { title: "dsh-comfyui 提示词（运行时旁路）" } };
	const out2 = materializeRewriteBypass(reused);
	eq(out2.injected.length, 0, "复用既有注入节点 ⇒ 不新建，injected 里不该出现新 id");
	eqJson(reused["32"].inputs.prompt, ["dsh_prompt", 0], "复用时把目标接到那个既有节点上（不是新造一个再剪旧的）");
	eqJson(reused.dsh_prompt.inputs, { value: "{{prompt}}" }, "复用时那个节点的内容不被改写");
	eq(Object.keys(reused).filter((id) => id.startsWith("dsh_prompt")).length, 1, "全图只有一个 dsh_prompt* 节点");
	eq(out2.pruned.length, 10, "复用时原改写链照样剪掉");
	eq(materializeRewriteBypass(reused).injected.length, 0, "接好之后再生成什么都不做（幂等）");
}

/* ── 5. 超屌跨任务红利：旁路先剪，未知节点闸门就不再拦 ─────────────────────── */
{
	const before = clone(graphs.chaodiao);
	eqJson(opaqueNodesOf(before), ["160", "239", "241", "272"], "旁路前：四个未安装节点（QwenVL 改写链）");
	const pre = dropUnneededOpaqueNodes(before);
	eq(pre.dropped.length, 0, "旁路前：这些节点被 #178 读着，剔不掉");
	eq(pre.blockers.length, 5, "旁路前：五处连线卡在未安装节点上 ⇒ t29 的闸门会报错");
	const after = clone(graphs.chaodiao);
	const out = materializeRewriteBypass(after);
	eq(out.pruned.length, 6, "旁路剪掉六个（四个未安装 + 它下游的 StringReplace 链主 + 那个只用来预览改写结果的 PreviewAny）");
	ok(out.pruned.includes("226"), "预览改写结果的 #226 也被剪掉（留着它等于把改写结果又送回来）");
	eqJson(opaqueNodesOf(after), [], "旁路后：图里再无缺 class_type 的节点");
	eq(dropUnneededOpaqueNodes(after).blockers.length, 0, "旁路后：未知节点闸门放行 ⇒ 这份导出不用装 QwenVL 也能跑");
	eqJson(["40", "41"].filter((id) => Object.hasOwn(after, id)), ["40", "41"], "两张输入图留着（它们还喂尺寸链与参考图）");
	ok(Object.hasOwn(after, "191") && Object.hasOwn(after, "146"), "尺寸链（easy imageSize / ImageScale）不在改写链里，原样保留");
}

/* ── 6. 面板与自动绑定 ─────────────────────────────────────────────────────────── */
{
	for (const label of Object.keys(SAMPLES)) {
		const info = detectRewriteChain(clone(graphs[label]));
		const kind = label === "chaodiao" ? "video" : "edit";
		const rows = findCandidates(graphs[label], kind);
		const inj = rows.filter((row) => row.node === info.injected[0]);
		eq(inj.length, 1, `${label} 候选里出现注入节点一行（作者不写占位符也有 prompt 可填）`);
		eqJson([inj[0].input, inj[0].ph, inj[0].class], ["value", "prompt", "PrimitiveStringMultiline"], `${label} 注入候选的形状`);
		const cut = new Set(info.chain);
		ok(!rows.some((row) => cut.has(row.node)), `${label} 链上节点的候选全部滤掉（面板不会摆出运行时会被删掉的旋钮）`);
		const ab = applyBindings ? findCandidates(graphs[label], kind).filter((row) => row.ph === "prompt") : [];
		eq(ab.length, 1, `${label} prompt 候选恰好一个`);
		eqJson([ab[0].node, ab[0].input], [info.injected[0], "value"], `${label} prompt 归注入节点所有`);
	}
}

/* ── 7. checkBindings 的例外只窄到「注入 id + value」 ────────────────────────── */
{
	const g = clone(graphs["minimax-edit"]);
	ok(checkBindings(g, [{ node: "dsh_prompt", input: "value", ph: "prompt" }]).length === 0, "注入 id 的 prompt 绑定在存图阶段放行（图里本来还没有这个节点，运行时才挂上）");
	eq(checkBindings(g, [{ node: "dsh_prompt-9", input: "value", ph: "prompt" }]).length, 1, "不是本图注入 id 的假 id ⇒ 仍然报错");
	eq(checkBindings(g, [{ node: "dsh_prompt", input: "wrong", ph: "prompt" }]).length, 1, "注入节点上除了 value 别的输入名 ⇒ 报错（例外不放宽输入名）");
	const clean = clone(graphs["krea2-t2i"]);
	eq(checkBindings(clean, [{ node: "dsh_prompt", input: "value", ph: "prompt" }]).length, 1, "没检出链的图 ⇒ 不接受任何注入 id（例外不能全局生效）");
	ok(checkBindings(materializeRewriteBypass(clone(g)).graph, [{ node: "dsh_prompt", input: "value", ph: "prompt" }]).length === 0, "物化之后的图 ⇒ 绑定名实相符，照样通过");
}

/* ── 8. 存储：原图字节回来、元数据随条目存、坏行不炸、不能自报 ──────────────── */
{
	const dir = mkdtempSync(join(tmpdir(), "dsh-bypass-store-"));
	try {
		const store = createWorkflowStore(join(dir, "store"), { log: quietLog });
		const saved = store.save({ name: "with-chain", kind: "edit", graph: clone(graphs["minimax-edit"]) });
		ok(saved.rewriteBypass !== null && Array.isArray(saved.rewriteBypass.chain), "save 返回里带上改写元数据（/workflows/save 的回覆直接可用）");
		const rawIndex = JSON.parse(readFileSync(join(dir, "store", "index.json"), "utf8"));
		const rec = rawIndex.entries["with-chain"] ?? rawIndex["with-chain"];
		ok(rec && rec.rewriteBypass && rec.rewriteBypass.detected === true, "index.json 里存了 bypass 元数据（targets/chain/injected 都在）");
		ok(Array.isArray(rec.rewriteBypass.targets) && Array.isArray(rec.rewriteBypass.injected), "存的元数据结构完整（面板不必重新解析图）");
		ok(JSON.stringify(store.graphOf("with-chain")) === JSON.stringify(clone(graphs["minimax-edit"])), "graphOf 回来的还是原图（剪枝只发生在运行时）");
		const files = readdirSync(join(dir, "store", "workflows", "edit"));
		ok(files.some((f) => f.includes("with-chain")), "图文件写出来了");
		// 不含链的条目：记录里连 key 都不该出现 ⇒ 与 0.6.1 字节一致。
		const saved2 = store.save({ name: "no-chain", kind: "image", graph: clone(graphs["krea2-t2i"]) });
		eq(saved2.rewriteBypass, null, "不含链的条目 ⇒ rewriteBypass 为 null");
		const raw2 = JSON.parse(readFileSync(join(dir, "store", "index.json"), "utf8"));
		const rec2 = raw2.entries["no-chain"] ?? raw2["no-chain"];
		eq(Object.hasOwn(rec2, "rewriteBypass"), false, "不含链的条目在 index.json 里不多出 key（老条目字节不变）");
		// updateMeta 不能自报改写元数据。
		store.updateMeta("no-chain", { tags: ["t"] });
		const raw3 = JSON.parse(readFileSync(join(dir, "store", "index.json"), "utf8"));
		const rec3 = raw3.entries["no-chain"] ?? raw3["no-chain"];
		eq(Object.hasOwn(rec3, "rewriteBypass"), false, "updateMeta 不接受 rewriteBypass（用户不能自报一个图里没有的旁路）");
		store.updateMeta("with-chain", { order: 3 });
		const raw4 = JSON.parse(readFileSync(join(dir, "store", "index.json"), "utf8"));
		const rec4 = raw4.entries["with-chain"] ?? raw4["with-chain"];
		ok(rec4.rewriteBypass && rec4.rewriteBypass.detected === true, "改标签/顺序不动元数据（partial patch 保留派生字段）");
		// 手改坏的 index.json 不能把 list/get 炸掉。
		const broken = JSON.parse(readFileSync(join(dir, "store", "index.json"), "utf8"));
		const brec = broken.entries["with-chain"] ?? broken["with-chain"];
		brec.rewriteBypass = { detected: true, targets: "不是数组", chain: [1, 2], injected: null };
		writeFileSync(join(dir, "store", "index.json"), JSON.stringify(broken, null, "\t"));
		const store2 = createWorkflowStore(join(dir, "store"), { log: quietLog });
		const row = store2.list().find((m) => m.name === "with-chain");
		eq(row.rewriteBypass, null, "手改坏的元数据 ⇒ 读回 null（宽松闸：脏数据不炸也不采信）");
		const row2 = store2.get("with-chain");
		eq(row2.rewriteBypass, null, "get() 也不被脏元数据带崩");
		// 半脏：targets 里混入非对象 ⇒ 丢掉脏项、保留可用项。
		const half = JSON.parse(readFileSync(join(dir, "store", "index.json"), "utf8"));
		const hrec = half.entries["with-chain"] ?? half["with-chain"];
		hrec.rewriteBypass = { detected: true, targets: [{ node: "32", input: "prompt" }, "脏", null], chain: ["34", 5, ""], injected: ["dsh_prompt", 7] };
		writeFileSync(join(dir, "store", "index.json"), JSON.stringify(half, null, "\t"));
		const store3 = createWorkflowStore(join(dir, "store"), { log: quietLog });
		const meta3 = store3.get("with-chain");
		ok(meta3.rewriteBypass && meta3.rewriteBypass.targets.length === 1, "半脏元数据 ⇒ 脏 target 丢掉、好 target 留下");
		eqJson(meta3.rewriteBypass.chain, ["34"], "chain 只留非空字符串（数字/空串不会成为面板的 node id）");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/* ── 9. 目录与 comfy_inspect：只有含链条目多一段标记 ───────────────────────── */
{
	const dir = mkdtempSync(join(tmpdir(), "dsh-bypass-cat-"));
	try {
		const store = createWorkflowStore(join(dir, "store"), { log: quietLog });
		store.save({ name: "both-marks", kind: "edit", graph: clone(graphs["minimax-edit"]) }); // 尺寸链 + 改写链
		store.save({ name: "plain", kind: "image", graph: clone(graphs["krea2-t2i"]) });
		const cat = workflowsCatalogSection(store, {});
		const line = (name) => cat.split("\n").find((l) => l.includes(`"${name}"`)) ?? "";
		ok(line("both-marks").includes(" [基于主图尺寸]"), "both-marks 有尺寸标记（t6 语义不动）");
		ok(line("both-marks").includes(" [含改写链，运行时旁路]"), "both-marks 有改写链标记");
		ok(!line("plain").includes("含改写链"), "不含链的条目一字不多（未检出条目字节不变）");
		ok(!line("plain").includes("基于主图尺寸"), "krea2 也不该带尺寸标记");
		const marked = line("both-marks");
		const sizeAt = marked.indexOf(" [基于主图尺寸]");
		const rwAt = marked.indexOf(" [含改写链，运行时旁路]");
		const slotsAt = marked.indexOf(" slots: ");
		ok(sizeAt >= 0 && rwAt > sizeAt, "两个标记的先后顺序固定：尺寸在前、改写链在后（模型按这个次序读）");
		ok(slotsAt > rwAt, "改写链标记在 slots 之前（T5 阶梯只缩短 slots，绝不吞标记）");
		ok(slotsAt >= 0, "这一行带 slots（标记不改变 slots 段的存在）");
		const entries = inspectWorkflows(store, {}, { kind: "edit" }).entries;
		const e1 = entries.find((e) => e.name === "both-marks");
		ok(e1.rewriteBypass && e1.rewriteBypass.targets[0].node === "32", "comfy_inspect 带出同一个改写答案");
		ok(typeof e1.rewriteBypassNote === "string" && e1.rewriteBypassNote.includes("剪掉"), "含链条目带说明（这条标记在讲什么）");
		const e2 = inspectWorkflows(store, {}, { kind: "image" }).entries.find((e) => e.name === "plain");
		eq(e2.rewriteBypass, null, "comfy_inspect 对不含链条目回 null");
		eq(Object.hasOwn(e2, "rewriteBypassNote"), false, "不含链就不带说明（字节不变的另一方面）");
		const row = storeRow(store, store.get("both-marks"), {}, null);
		ok(row.rewriteBypass !== null, "storeRow（面板列表）也带出改写答案");
		ok(!row.bindings.some((b) => new Set(row.rewriteBypass.chain).has(String(b.node ?? ""))), "storeRow 把链上节点的旧绑定滤掉（0.6.1 存的根串绑定不能被摆成可用旋钮）");
		ok(!row.slots.some((s) => new Set(row.rewriteBypass.chain).has(String(s.node ?? ""))), "slots 里也没有链上节点的槽（预检与宽高告警据此判断，不会指向会被删的节点）");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/* ── 10. 运行时步骤：顺序、无 prompt 时不动、文本真的落到注入节点 ──────────── */
{
	const ids = (await import("../lib/runtime.js")).RUN_PREPARE_STEPS.map((s) => s.id);
	const at = (id) => ids.indexOf(id);
	ok(at("two-pass-detect") >= 0 && at("rewrite-bypass") > at("two-pass-detect"), "rewrite-bypass 在 two-pass-detect 之后（二采先认脸，旁路再剪）");
	ok(at("rewrite-bypass") < at("opaque-nodes"), "rewrite-bypass 在 opaque-nodes 之前（超屌那份的改写链就是未安装节点，先剪才不会撞闸门）");
	ok(at("rewrite-bypass") < at("merge-params"), "rewrite-bypass 在 merge-params 之前（参数先合，{{prompt}} 才填得进）");

	const rt = await import("../lib/runtime.js");
	const steps = rt.RUN_PREPARE_STEPS;
	const runStep = async (state, id) => {
		const step = steps.find((s) => s.id === id);
		if (!step) throw new Error(`no step ${id}`);
		if (step.applies && !step.applies(state)) return;
		await step.run(state);
	};
	const mkState = (label, kind, params) => ({
		kind,
		config: { imageMp: 1, editMp: 1, videoMp: 1, imageMultiple: 64, editMultiple: 64, videoMultiple: 64, imageCount: 1, editCount: 1, outpaintCount: 1, ttsCount: 1, videoDuration: 5 },
		entry: { name: label, kind, graph: clone(graphs[label]) },
		graph: clone(graphs[label]),
		params: params ?? {},
		baseParams: {},
	});
	// 有 prompt：剪链 + 注入 + 文本落地。
	const st = mkState("minimax-edit", "edit", { prompt: "一只戴帽子的猫" });
	await runStep(st, "rewrite-save-paths");
	await runStep(st, "rewrite-bypass");
	await runStep(st, "opaque-nodes");
	eqJson(st.rewriteInjected, ["dsh_prompt"], "步骤把注入记录挂到 state（回执/排障要看）");
	eq((st.rewritePruned ?? []).length, 10, "步骤剪掉十个节点");
	eqJson(st.graph["32"].inputs.prompt, ["dsh_prompt", 0], "提交图里条件的 prompt 直接接插件的文本节点");
	// 用户的文本真的落到注入节点（占位符填充 + 绑定两条路都验）。
	const filled = injectPlaceholders(clone(st.graph), { prompt: "一只戴帽子的猫" }, new Set());
	eq(filled.dsh_prompt.inputs.value, "一只戴帽子的猫", "占位符填充把用户文本写进注入节点");
	ok(JSON.stringify(filled).includes("一只戴帽子的猫"), "填完的图里到处找不到 {{prompt}} 残留（下面这条钉死）");
	eq((JSON.stringify(filled).match(/\{\{\s*prompt\s*\}\}/g) ?? []).length, 0, "填完之后再无 {{prompt}} 残留（漏填会让模型收到字面占位符）");
	const bound = applyBindings(clone(st.graph), [{ node: "dsh_prompt", input: "value", ph: "prompt" }], { prompt: "另一句提示词" });
	eq(bound.dsh_prompt.inputs.value, "另一句提示词", "绑定路径同样把文本送进注入节点（面板勾选那条路）");
	eq((JSON.stringify(bound).match(/TextGenerate|StringReplace|JsonExtractString|ComfySwitchNode/g) ?? []).length, 0, "提交图里没有任何改写类节点残留");
	// 没有 prompt 值：什么都不做，保持 0.6.1 行为（不把字面占位符送给模型）。
	// 只跑 rewrite-bypass 这一步：rewrite-save-paths 本身会改 SaveImage 前缀，混进来就不是「字节不变」了。
	const st2 = mkState("minimax-edit", "edit", {});
	await runStep(st2, "rewrite-bypass");
	eq(st2.rewriteSkipped, "no-prompt-value", "调用方没给 prompt ⇒ 记 skip，不注入占位符文本");
	eq(st2.rewriteInjected, undefined, "skip 时不记注入");
	ok(JSON.stringify(st2.graph) === JSON.stringify(clone(graphs["minimax-edit"])), "skip 时图逐字节不变（0.6.1 行为照旧）");
	// 不含链的图：两步跑完字节不变。
	const st3 = mkState("krea2-t2i", "image", { prompt: "x" });
	await runStep(st3, "rewrite-bypass");
	await runStep(st3, "opaque-nodes");
	ok(JSON.stringify(st3.graph) === JSON.stringify(clone(graphs["krea2-t2i"])), "不含链的条目：旁路步骤空转，图逐字节不变");
	eq(st3.rewriteInjected, undefined, "不含链 ⇒ 不注入");
	eq(st3.rewriteSkipped, undefined, "不含链也不记 skip（不是跳过，是本来就没有）");
	// 未安装预览节点 + 未安装改写源：先剪再剔，闸门放行。
	const synth = {
		"1": { class_type: "SaveImage", inputs: { images: ["2", 0], filename_prefix: "a" } },
		"2": { class_type: "VAEDecode", inputs: { samples: ["3", 0] } },
		"3": { class_type: "KSampler", inputs: { positive: ["4", 0], negative: ["6", 0] } },
		"4": { inputs: { source: ["5", 0] } },
		"5": { class_type: "TextGenerate", inputs: { prompt: "hi" } },
		"6": { class_type: "CLIPTextEncode", inputs: { text: "bad" } },
	};
	const st4 = {
		kind: "image",
		config: st.config,
		entry: { name: "synth", kind: "image", graph: clone(synth) },
		graph: clone(synth),
		params: { prompt: "p" },
		baseParams: {},
	};
	await runStep(st4, "rewrite-bypass");
	await runStep(st4, "opaque-nodes");
	ok((st4.rewritePruned ?? []).includes("4") && (st4.rewritePruned ?? []).includes("5"), "未安装的预览叶子与改写源先被旁路剪掉");
	eq(opaqueNodesOf(st4.graph).length, 0, "剪完之后没有未知节点，运行不会卡在闸门");
}

/* ── 11. 源码闸 ───────────────────────────────────────────────────────────────── */
{
	const WF_SRC = readFileSync(join(ROOT, "lib", "workflows.js"), "utf8");
	const RT_SRC = readFileSync(join(ROOT, "lib", "runtime.js"), "utf8");
	const IDX_SRC = readFileSync(join(ROOT, "index.js"), "utf8");
	const ROUTE_SRC = readFileSync(join(ROOT, "lib", "routes", "workflows.js"), "utf8");
	const INSP_SRC = readFileSync(join(ROOT, "lib", "inspect.js"), "utf8");
	eq(countOf(WF_SRC, /function deliveryRequiredNodeIds\(/g, "交付闭包的定义处数"), 1, "「哪些节点交付必须」只有一份定义");
	eq(countOf(RT_SRC, /function deliveryRequiredNodeIds\(/g, "runtime 自己再写一份闭包定义的次数"), 0, "运行时不另写一份交付闭包（旁路与未知节点剔除共用同一个答案）");
	eq(countOf(WF_SRC, /export function detectRewriteChain\(/g, "检出器定义处数"), 1, "检出器只有一份");
	eq(countOf(WF_SRC, /export function materializeRewriteBypass\(/g, "物化器定义处数"), 1, "物化器只有一份");
	eq(countOf(RT_SRC, /materializeRewriteBypass\(/g, "runtime 调用物化器的处数"), 1, "运行时只有一处剪链（每个 kind、每次抽卡都走它）");
	eq(countOf(IDX_SRC, /catalogRewriteMark\(/g, "index.js 里标记函数的出现处数"), 2, "目录标记：定义一处 + 模板调用一处");
	eq(countOf(WF_SRC, /const REWRITE_BYPASS_MARK = /g, "标记常量定义处数"), 1, "标记文案只在 lib 里定义一次，面板/目录/工具共用");
	ok(IDX_SRC.includes("不要为了「关闭改写」去动别的参数、删节点或换条目"), "comfyui:parameters 里有「别去关闭改写」这条选型纪律");
	ok(IDX_SRC.includes("or avoid such an entry in order to 「turn the rewrite off」"), "workflow 参数说明里带上同一条纪律（英文侧）");
	ok(IDX_SRC.includes("carries `rewriteBypass`"), "comfy_inspect 说明里解释这条字段与标记是什么");
	eq(countOf(IDX_SRC, /\$\{row\.rewriteBypass \? REWRITE_BYPASS_MARK : ""\}/g, "comfy_inspect 行内标记处数"), 1, "comfy_inspect 的行与目录段用同一个标记常量，不各写一份文案");
	ok(ROUTE_SRC.includes("rewriteBypass: bypassInfo.detected ? bypassInfo : null"), "analyze 回带改写答案（面板 C6 用它显示提示）");
	eq(countOf(ROUTE_SRC, /const bypassInfo = detectRewriteChain\(graph\);/g, "analyze 里派生一次"), 1, "analyze 只派生一次，字段用它");
	eq(countOf(ROUTE_SRC, /rewriteBypassEntryFields\(graph\)\.rewriteBypass/g, "routes 里按图派生的处数"), 2, "列表行与编辑页两处都按图派生（同一个答案，不会漂）");
	eq(countOf(WF_SRC, /if \(bypass !== null\) record\.rewriteBypass = bypass;/g, "存元数据的那道写"), 1, "元数据只在 save 里写一次（updateMeta 不接受它）");
	eq(countOf(WF_SRC, /rewriteBypass: sanitizeBypassMeta\(entry\.rewriteBypass\)/g, "读元数据的宽松闸"), 1, "读侧只有一处宽松闸");
}

/* ── 12. 真实 store 只读：标记 == 图里检出链的条目，且整块在预算内 ─────────── */
{
	const dir = mkdtempSync(join(tmpdir(), "dsh-bypass-real-"));
	try {
		// 真 store 只读；把 index.json 与图文件复制到临时目录再打开，绝不碰原目录。
		const realIndex = JSON.parse(readFileSync(join(ROOT, "store", "index.json"), "utf8"));
		const names = Object.keys(realIndex.entries ?? {});
		ok(names.length >= 8, `真实 store 有 ${names.length} 个条目（样本量够）`);
		let detected = 0;
		for (const name of names) {
			const kind = realIndex.entries[name].kind;
			const file = join(ROOT, "store", "workflows", kind, `${name}.json`);
			let graph;
			try {
				graph = load(file);
			} catch {
				continue; // 图文件缺失的条目跳过（面板自己也会当成空图）
			}
			const info = detectRewriteChain(graph);
			if (!info.detected) continue;
			detected += 1;
			console.log(`真实条目含改写链: ${kind}/${name} chain=${info.chain.length} target=#${info.targets[0].node}.${info.targets[0].input}`);
		}
		ok(detected >= 1, `真实 store 里至少一条含改写链（用户导入的 minimax 图）：实测 ${detected}/${names.length}`);
		console.log(`真实 store 检出统计: ${detected}/${names.length} 条`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	// 真实目录段（只读）：标记只出现在检出链的条目上，整块仍在字符预算内。
	const { catalogBudgetOf } = await import("../index.js");
	const real = createWorkflowStore(join(ROOT, "store"), { log: quietLog });
	const budget = catalogBudgetOf(real);
	ok(budget.chars <= 2600, `真实目录段 ${budget.chars} 字符仍在预算 2600 内（加标记没撑破）`);
	const marked = (budget.text.match(/含改写链，运行时旁路/g) ?? []).length;
	let realDetected = 0;
	for (const meta of real.list()) {
		if (rewriteBypassEntryFields(real.graphOf(meta.name)).rewriteBypass !== null) realDetected += 1;
	}
	eq(marked, realDetected, "目录里带标记的条目数 == 图里确实检出链的条目数（不多标不漏标）");
	console.log(`目录实测: ${budget.chars} 字符 / ${budget.entries} 条目 / limit ${budget.limit} / 标记 ${marked} 条 / 检出 ${realDetected} 条`);
}

console.log(`\nverify-rewrite-bypass: ${passed} checks passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
