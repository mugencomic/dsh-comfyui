/* verify-dev-channel.mjs —— 0.9.8 需求⑤「开发通道」(dev channel) 的离线套件（t6）。
 *
 * 通道的三条硬语义（用户 m00246 裁定，逐条对应用户验收）：
 *   ① 分类清单【显式写死】：edit 一条 image_minimax_h3_image_edit（用户上传的 minimaxH3 非 _home、
 *      可设宽高版）、upscale 一条 utility_seedvr2_7b_int8_upscale_image_home（用户真机跑通的 SeedVR2
 *      原生模板范例，0.9.9 发版轮从仓库根 workflows/ 移入）、1.0.2 增补 inpaint 两条（Qwen-Image-2.1
 *      局部重绘的 Goohai / Layerstyle 示例链），其余分类是【空数组 + kindNotes 写「待用户补充」】；
 *      不搜索工作区、不自造替代。
 *   ② 判据只有仓库里那一枚 dev/channel.json：生产包不带 dev/（package.json 的 files 白名单没它），
 *      ts 测试的临时复制包也只复制 index.js + lib/ + client/ ⇒ 两种形态下通道是关的，没有用户设置项。
 *   ③ 条目只读且【不写回 store】：读路径叠加（同名时开发通道优先），写路径一律拒（先拒后转发，一次盘都不写），
 *      所以「设置页把同名工作流删掉」删的只是用户 store 那一格。
 *   ④ dev 启用且用户没在 settings.json 里显式存 baseUrl ⇒ 默认 http://127.0.0.1:8188；显式存过的值优先。
 *
 * 全套件只在 mkdtemp 的临时目录里写盘，【绝不】碰仓库 store/、用户的 settings.json 或 dev/ 那份夹具
 * （§1 只读夹具，并在结尾比对夹具的 SHA —— 任何一条写路径漏网都会把它改掉）。
 * 运行: node tests/verify-dev-channel.mjs → 末行 ALL PASS
 */

import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { createSettingsStore } from "../lib/settings.js";
import { WORKFLOW_KINDS, createWorkflowStore, isApiGraph } from "../lib/workflows.js";
import {
	DEV_BASE_URL_DEFAULT,
	DEV_CHANNEL_FILENAME,
	DEV_DIR_NAME,
	DevChannelReadOnlyError,
	devChannelReadOnlyMessage,
	devChannelSummary,
	isDevChannelEntry,
	readDevChannel,
	withDevBaseUrl,
	withDevWorkflowStore,
} from "../lib/dev-channel.js";
import { registerWorkflowRoutes, storeRow } from "../lib/routes/workflows.js";
import { inspectWorkflows } from "../lib/inspect.js";
import { pickWorkflow } from "../lib/pick.js";

const ROOT = join(import.meta.dirname, "..");
const DEV_ENTRY = "image_minimax_h3_image_edit";
const UPSCALE_ENTRY = "utility_seedvr2_7b_int8_upscale_image_home";
const GOOHAI_ENTRY = "qwen21-inpaint-goohai";
const LAYERSTYLE_ENTRY = "qwen21-inpaint-layerstyle";
const INPAINT_ENTRIES = [GOOHAI_ENTRY, LAYERSTYLE_ENTRY];
const FIXTURE_GRAPH = join(ROOT, "dev", "workflows", "edit", `${DEV_ENTRY}.json`);
const FIXTURE_UPSCALE_GRAPH = join(ROOT, "dev", "workflows", "upscale", `${UPSCALE_ENTRY}.json`);
const FIXTURE_INPAINT_GOOHAI_GRAPH = join(ROOT, "dev", "workflows", "inpaint", `${GOOHAI_ENTRY}.json`);
const FIXTURE_INPAINT_LAYERSTYLE_GRAPH = join(ROOT, "dev", "workflows", "inpaint", `${LAYERSTYLE_ENTRY}.json`);
const GOOHAI_GRAPH_SHA = "480F5D1F81051BC12CAB84C40F8CE282142AEF4CB6889B1DB1095BEB7BDDCC05";
const LAYERSTYLE_GRAPH_SHA = "7C12A1A6886CBB8F7D00213AE46E2FDAEB10E7E6B0CD5D26386965255A59D017";
const FIXTURE_CHANNEL = join(ROOT, "dev", DEV_CHANNEL_FILENAME);

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)},实得 ${JSON.stringify(actual)}`);
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)},实得 ${JSON.stringify(actual)}`);
const silentLog = { log: () => {}, warn: () => {}, info: () => {}, error: () => {}, debug: () => {} };

const tempDirs = [];
/* §4 的复制包落在仓库内（见那里的注释），故单独记一笔、在外层 finally 里扫掉。 */
let bundleScratch = null;
const mkTemp = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex").toUpperCase();
/* Windows 上刚被 import() 过的复制包偶尔删不干净（apply() 还会在包内建 tmp/ 与 preview/ 两格），
   所以删除带几次重试；真删不掉就打印位置，不让它把套件的结论淹掉。 */
const rmRetry = (path, tries = 5) => {
	for (let attempt = 1; attempt <= tries; attempt += 1) {
		try {
			rmSync(path, { recursive: true, force: true });
			return true;
		} catch (error) {
			if (attempt === tries) {
				console.log(`note: 清不掉 ${path} (${error instanceof Error ? error.message : error})`);
				return false;
			}
		}
	}
	return false;
};
const thrower = (fn) => {
	try {
		fn();
		return null;
	} catch (error) {
		return error;
	}
};

const fixtureChannelShaBefore = sha256(FIXTURE_CHANNEL);
const fixtureGraphShaBefore = sha256(FIXTURE_GRAPH);
/* 仓库自己的 store/index.json（0.9.5 #19 之前的老位置，本机这份早就不是权威数据源了）：
   套件只看它【有没有被改动】—— 那里本来就存在同名的历史条目，所以不能拿「名字不在里面」当判据。 */
const repoStoreIndex = join(ROOT, "store", "index.json");
const repoStoreBefore = existsSync(repoStoreIndex) ? readFileSync(repoStoreIndex, "utf8") : null;

try {
	/* ── §1 仓库夹具本身：edit + upscale 各一条、inpaint 两条，其余分类显式留空 ────────── */
	ok(existsSync(FIXTURE_CHANNEL), `dev/${DEV_CHANNEL_FILENAME} 在仓库里（这条通道的唯一开关）`);
	const raw = JSON.parse(readFileSync(FIXTURE_CHANNEL, "utf8"));
	eq(raw.schema, 1, "夹具 schema 标记 = 1");
	eq(raw.baseUrl, DEV_BASE_URL_DEFAULT, `夹具 baseUrl = ${DEV_BASE_URL_DEFAULT}`);
	eqJson(Object.keys(raw.kinds), [...WORKFLOW_KINDS], "kinds 把六个分类【逐个显式写出来】（不是省略）");
	for (const kind of WORKFLOW_KINDS) {
		ok(Array.isArray(raw.kinds[kind]), `kinds.${kind} 是数组（空分类也要写成 []）`);
		if (kind === "edit") eqJson(raw.kinds[kind], [DEV_ENTRY], `kinds.edit 只有 ${DEV_ENTRY} 这一条`);
		else if (kind === "upscale") eqJson(raw.kinds[kind], [UPSCALE_ENTRY], `kinds.upscale 只有 ${UPSCALE_ENTRY} 这一条`);
		else if (kind === "inpaint") eqJson(raw.kinds[kind], INPAINT_ENTRIES, `kinds.inpaint 恰是 1.0.2 的两条示例链（${INPAINT_ENTRIES.join("、")}）`);
		else eq(raw.kinds[kind].length, 0, `kinds.${kind} 是【空数组】（本轮没这一类，也不去工作区找替代）`);
	}
	for (const kind of WORKFLOW_KINDS) ok(typeof raw.kindNotes[kind] === "string" && raw.kindNotes[kind] !== "", `kindNotes.${kind} 写了话`);
	for (const kind of WORKFLOW_KINDS.filter((k) => k !== "edit" && k !== "upscale" && k !== "inpaint")) ok(/待用户补充/.test(raw.kindNotes[kind]), `kindNotes.${kind} 注明「待用户补充」`);
	eq(raw.entries.length, 4, "entries 恰四条（edit、upscale 与 1.0.2 的 inpaint 两条，别的分类没被偷偷补上）");
	eq(raw.entries[0].name, DEV_ENTRY, "edit 条目的名字");
	ok(raw.entries[0].skill === null || raw.entries[0].skill === "" || raw.entries[0].skill === undefined, "夹具条目不带 skill 路径（技能文件属于用户 store，不属于 dev 夹具）");
	ok(/store\/index\.json/.test(raw.provenance ?? "") && /store\/workflows\/edit\//.test(raw.provenance ?? ""), "provenance 写明元数据与图副本取自本机 store");
	eq(raw.entries[1].name, UPSCALE_ENTRY, "upscale 条目的名字");
	eq(raw.entries[1].kind, "upscale", "upscale 条目 kind = upscale");
	eq(raw.entries[1].file, `workflows/upscale/${UPSCALE_ENTRY}.json`, "upscale 条目的 file 是 dev/ 下的相对路径");
	eq(raw.entries[1].settings, null, "upscale 条目不钉条目级 settings（走全局 upscaleMp）");
	ok(raw.entries[1].skill === null || raw.entries[1].skill === "" || raw.entries[1].skill === undefined, "upscale 条目也不带 skill 路径");
	ok(raw.entries[1].bindings.some((b) => b.node === "66:57" && b.input === "resize_type.multiplier" && b.ph === "target_mult"), "upscale 条目把目标绑在 ResizeImageMaskNode.resize_type.multiplier");
	ok(/3B639791294DBC8545EB6431119758AB801BCEE0E2ED947A15D91B14B8150A0F/.test(raw.provenance ?? ""), "provenance 写明 upscale 图副本的 SHA256");
	for (const [index, name, tag, file] of [
		[2, GOOHAI_ENTRY, "Goohai蒙版处理", `workflows/inpaint/${GOOHAI_ENTRY}.json`],
		[3, LAYERSTYLE_ENTRY, "Layerstyle蒙版处理", `workflows/inpaint/${LAYERSTYLE_ENTRY}.json`],
	]) {
		const row = raw.entries[index];
		eq(row.name, name, `raw.entries[${index}] 是 inpaint 示例条目 ${name}`);
		eq(row.kind, "inpaint", `${name} 的 kind = inpaint`);
		eq(row.file, file, `${name} 的 file 是 dev/ 下的相对路径`);
		ok(Array.isArray(row.tags) && row.tags.includes(tag), `${name} 的 tags 含「${tag}」`);
		ok(row.settings === null, `${name} 不钉条目级 settings`);
		ok(row.skill === null || row.skill === "" || row.skill === undefined, `${name} 不带 skill 路径`);
	}
	ok(raw.provenance.includes(GOOHAI_GRAPH_SHA) && raw.provenance.includes(LAYERSTYLE_GRAPH_SHA), "provenance 写明两条 inpaint 图副本的 SHA256");

	const channel = readDevChannel(ROOT, { log: silentLog });
	eq(channel.enabled, true, "readDevChannel(仓库) → enabled");
	eq(channel.source, "file", "readDevChannel(仓库) 的 source = file");
	eqJson(channel.warnings, [], "真夹具读下来【零告警】（ kinds / kindNotes / entries 互相对得上）");
	eq(channel.names.length, 4, "通道条目四条");
	const meta = channel.entries[0];
	eq(meta.kind, "edit", "那条条目 kind = edit（不是 image：可设宽高的 minimaxH3 是编辑条目）");
	eq(meta.file, `workflows/edit/${DEV_ENTRY}.json`, "夹具条目的 file 是 dev/ 下的相对路径");
	eq(meta.skill, null, "通道条目的 skill 归一为 null");
	eq(meta.imageSlotMax, 8, "多槽 edit 的 imageSlotMax 随元数据带过来（=8）");
	eq(meta.multiImageInput, true, "multiImageInput 标记随元数据带过来");
	ok(meta.rewriteBypass && meta.rewriteBypass.detected === true, "rewriteBypass 元数据保留（这条 minimaxH3 图自带改写链，插件在提交时旁路）");
	const phSet = new Set((meta.bindings ?? []).map((b) => b.ph));
	for (const ph of ["prompt", "image_name", "seed", "steps", "cfg", "denoise", "width", "height"]) ok(phSet.has(ph), `bindings 保留了 ${ph} 槽（逐字取自本机条目）`);
	ok((meta.bindings ?? []).some((b) => b.node === "32" && b.input === "width") && (meta.bindings ?? []).some((b) => b.node === "32" && b.input === "height"), "width/height 绑在 #32 ⇒ 0.9.8 需求1 的强制宽高注入在这条夹具上可用");

	const graph = JSON.parse(readFileSync(FIXTURE_GRAPH, "utf8"));
	ok(isApiGraph(graph), "图副本是 ComfyUI API 格式");
	ok(graph["32"] && graph["32"].inputs && graph["32"].inputs.width !== undefined && graph["32"].inputs.height !== undefined, "图里 #32 真有 width/height 两个输入（绑定不是空话）");
	eq(/5F00AAC2CA5F4BC48EE5F8232EBD76B606D27F13821E787550B2423429A59879/.test(raw.provenance) && sha256(FIXTURE_GRAPH) === "5F00AAC2CA5F4BC48EE5F8232EBD76B606D27F13821E787550B2423429A59879", true, "图副本与 provenance 里登记的 SHA256 一致（= 本机 store 那份的字节级复制）");
	ok(readFileSync(FIXTURE_CHANNEL, "utf8").includes(DEV_ENTRY) && readFileSync(FIXTURE_CHANNEL, "utf8").includes(UPSCALE_ENTRY), "夹具里出现的两个条目名就是那两条");
	const upscaleMeta = channel.entries[1];
	eq(upscaleMeta.kind, "upscale", "第二条通道条目 kind = upscale");
	eq(upscaleMeta.file, `workflows/upscale/${UPSCALE_ENTRY}.json`, "upscale 条目的 file 是 dev/ 下的相对路径");
	eq(upscaleMeta.skill, null, "upscale 通道条目的 skill 归一为 null");
	eqJson((upscaleMeta.bindings ?? []).map((b) => b.ph).sort(), ["image_name", "seed", "target_mult"].sort(), "upscale 条目的 bindings = 原图 + 种子 + 目标倍率");
	const upscaleGraph = JSON.parse(readFileSync(FIXTURE_UPSCALE_GRAPH, "utf8"));
	ok(isApiGraph(upscaleGraph), "upscale 图副本是 ComfyUI API 格式");
	eq(sha256(FIXTURE_UPSCALE_GRAPH), "3B639791294DBC8545EB6431119758AB801BCEE0E2ED947A15D91B14B8150A0F", "upscale 图副本 SHA256 与 provenance 一致（= 原根 workflows/ 那份的原样移动）");
	const goohaiMeta = channel.entries[2];
	eq(goohaiMeta.name, GOOHAI_ENTRY, "第三条通道条目 = Goohai 局部重绘链");
	eq(goohaiMeta.kind, "inpaint", "Goohai 条目 kind = inpaint");
	eq(goohaiMeta.file, `workflows/inpaint/${GOOHAI_ENTRY}.json`, "Goohai 条目的 file 是 dev/ 下的相对路径");
	eqJson(goohaiMeta.tags, ["Goohai蒙版处理"], "Goohai 条目的链标签随元数据带过来");
	eq(goohaiMeta.skill, null, "Goohai 通道条目的 skill 归一为 null");
	ok(goohaiMeta.rewriteBypass && goohaiMeta.rewriteBypass.detected === true && goohaiMeta.rewriteBypass.reason === "rewrite-chain", "Goohai 条目保留 rewriteBypass（#255.prompt 的改写链在提交时旁路）");
	ok((goohaiMeta.bindings ?? []).some((b) => b.node === "dsh_prompt" && b.input === "value" && b.ph === "prompt"), "Goohai 的 prompt 绑在旁路注入节点 dsh_prompt.value");
	ok((goohaiMeta.bindings ?? []).some((b) => b.node === "310" && b.input === "image" && b.ph === "image_name"), "Goohai 的 image_name 绑在 #310 LoadImage.image");
	ok((goohaiMeta.bindings ?? []).some((b) => b.node === "267" && b.input === "noise_seed" && b.ph === "seed"), "Goohai 的 seed 绑在 #267 RandomNoise.noise_seed");
	const goohaiGraph = JSON.parse(readFileSync(FIXTURE_INPAINT_GOOHAI_GRAPH, "utf8"));
	ok(isApiGraph(goohaiGraph), "Goohai 图副本是 ComfyUI API 格式");
	eq(sha256(FIXTURE_INPAINT_GOOHAI_GRAPH), GOOHAI_GRAPH_SHA, "Goohai 图副本 SHA256 与 provenance 一致（= 源文件原样字节复制）");
	const layerstyleMeta = channel.entries[3];
	eq(layerstyleMeta.name, LAYERSTYLE_ENTRY, "第四条通道条目 = Layerstyle 局部重绘链");
	eq(layerstyleMeta.kind, "inpaint", "Layerstyle 条目 kind = inpaint");
	eq(layerstyleMeta.file, `workflows/inpaint/${LAYERSTYLE_ENTRY}.json`, "Layerstyle 条目的 file 是 dev/ 下的相对路径");
	eqJson(layerstyleMeta.tags, ["Layerstyle蒙版处理"], "Layerstyle 条目的链标签随元数据带过来");
	eq(layerstyleMeta.skill, null, "Layerstyle 通道条目的 skill 归一为 null");
	ok(layerstyleMeta.rewriteBypass && layerstyleMeta.rewriteBypass.detected === true && layerstyleMeta.rewriteBypass.reason === "self-encode", "Layerstyle 条目保留 rewriteBypass（#17.prompt 的自编码提示词在提交时旁路）");
	ok((layerstyleMeta.bindings ?? []).some((b) => b.node === "3" && b.input === "image" && b.ph === "image_name"), "Layerstyle 的 image_name 绑在 #3 LoadImage.image");
	ok((layerstyleMeta.bindings ?? []).some((b) => b.node === "20" && b.input === "seed" && b.ph === "seed"), "Layerstyle 的 seed 绑在 #20 KSampler.seed");
	eq(layerstyleMeta.multiImageInput, true, "Layerstyle 图是多图编辑入口（multiImageInput 随图带过来）");
	eq(layerstyleMeta.imageSlotMax, 8, "Layerstyle 多图槽上限 = 8");
	const layerstyleGraph = JSON.parse(readFileSync(FIXTURE_INPAINT_LAYERSTYLE_GRAPH, "utf8"));
	ok(isApiGraph(layerstyleGraph), "Layerstyle 图副本是 ComfyUI API 格式");
	eq(sha256(FIXTURE_INPAINT_LAYERSTYLE_GRAPH), LAYERSTYLE_GRAPH_SHA, "Layerstyle 图副本 SHA256 与 provenance 一致（= 源文件原样字节复制）");

	/* ── §2 只读叠加：读得到、写不进去、store 其余照常 ───────────────────────── */
	const storeDir = mkTemp("dsh-devchan-store-");
	const store = createWorkflowStore(storeDir, { log: silentLog });
	// 同名的一条【用户 store 条目】：用来证明遮蔽方向（dev 赢）与「删掉它不影响开发通道条目」
	const shadowGraph = { 10: { class_type: "TextEncodeQwenImageEditPlus", inputs: { prompt: "{{prompt}}" } }, 11: { class_type: "LoadImage", inputs: { image: "{{image_name}}" } } };
	store.save({ name: DEV_ENTRY, kind: "edit", graph: shadowGraph, defaults: { steps: 7 }, bindings: [{ node: "10", input: "prompt", ph: "prompt" }] });
	store.save({ name: "user-own-edit", kind: "edit", graph: shadowGraph, bindings: [] });
	const overlay = withDevWorkflowStore(store, channel, { log: silentLog });

	eq(overlay.list().filter((row) => row.name === DEV_ENTRY).length, 1, "list() 里同名条目只出现一次（不会被 dev + store 各列一份）");
	ok(overlay.list().some((row) => row.name === "user-own-edit"), "store 自己的条目照常可见（叠加而非替换）");
	eq(overlay.get(DEV_ENTRY).updatedAt, meta.updatedAt, "同名时 get() 读到的是开发通道那份（dev 优先）");
	eqJson(overlay.get(DEV_ENTRY).defaults, meta.defaults, "读到的是 dev 条目的 defaults，而不是 store 同名条目的 defaults");
	eq(overlay.get("user-own-edit").name, "user-own-edit", "非 dev 名字仍走 store");
	eq(Object.keys(overlay.graphOf(DEV_ENTRY) ?? {}).length, Object.keys(graph).length, "graphOf(dev 条目) 读的是 dev/ 那份图（节点数与夹具一致）");
	ok(JSON.stringify(overlay.graphOf(DEV_ENTRY)) === JSON.stringify(graph), "graphOf(dev 条目) 与夹具图逐字一致");
	eq(overlay.dir, store.dir, "overlay.dir 仍指用户 store（开发通道不改「数据在哪」）");
	eq(overlay.indexPath, store.indexPath, "overlay.indexPath 仍指用户 store 的 index.json");
	eq(overlay.getSkill(DEV_ENTRY), null, "getSkill(dev 条目) = null（夹具没有技能）");
	eq(isDevChannelEntry(overlay, DEV_ENTRY), true, "overlay 里开发通道条目被认作 dev 条目");
	eq(isDevChannelEntry(overlay, "user-own-edit"), false, "overlay 里用户 store 条目不是 dev 条目");
	eq(isDevChannelEntry(store, DEV_ENTRY), false, "底层普通 store 没有 devChannel 键 ⇒ 恒非 dev 条目（生产形态零变化）");
	eq(storeRow(overlay, overlay.get(DEV_ENTRY), {}).source, "dev", "面板行把开发通道条目标为 source=dev（只读夹具，不是用户 store 条目）");
	eq(storeRow(overlay, overlay.get("user-own-edit"), {}).source, "store", "叠加视图里用户自己的条目仍是 source=store");
	eq(storeRow(store, store.get(DEV_ENTRY), {}).source, "store", "底层被遮住的同名用户条目本身仍是 source=store");
	/* 模型可见性：comfy_inspect 过滤 dev 条目；自动选型在用户 store 有条目时不选 dev；空 store 才兜底 */
	const overlayInspect = inspectWorkflows(overlay, {}, { kind: "edit" });
	eq((overlayInspect.entries ?? []).some((row) => row.name === DEV_ENTRY), false, "comfy_inspect 过滤掉 source=dev 的开发通道条目");
	ok((overlayInspect.entries ?? []).some((row) => row.name === "user-own-edit"), "comfy_inspect 仍列出用户 store 自己的条目");
	eq(overlayInspect.autoDefaults?.edit, "user-own-edit", "autoDefaults 只从用户条目里取 ★，不被 dev 的 order 20 抢走");
	eq(pickWorkflow({}, "edit", undefined, "", overlay).name, "user-own-edit", "省略 workflow 的自动选型在用户 store 有条目时不选 dev");
	eq(pickWorkflow({}, "edit", DEV_ENTRY, "", overlay).name, DEV_ENTRY, "显式传入开发通道条目名仍可执行（本地执行兜底）");
	const emptyStore = createWorkflowStore(mkTemp("dsh-devchan-empty-store-"), { log: silentLog });
	const emptyOverlay = withDevWorkflowStore(emptyStore, channel, { log: silentLog });
	eq(pickWorkflow({}, "edit", undefined, "", emptyOverlay).name, DEV_ENTRY, "用户 store 该分类为空时，自动选型回退到开发通道条目（本地执行兜底）");
	eq((inspectWorkflows(emptyOverlay, {}, { kind: "edit" }).entries ?? []).some((row) => row.name === DEV_ENTRY), false, "即使 store 为空，comfy_inspect 也不向模型曝光开发通道条目");
	/* 设置页删除开发通道条目：不是 404 no stored workflow，而是 400 + 只读说明 */
	const devRoutes = new Map();
	registerWorkflowRoutes({ effect: (fn) => { fn(); } }, { register: (route) => { devRoutes.set(route.path, route); } }, {}, overlay);
	const fakeRes = () => {
		const res = { statusCode: null, text: "", writeHead(status) { res.statusCode = status; }, end(data) { res.text = data === undefined ? "" : String(data); } };
		return res;
	};
	const bodyReq = (method, body) => ({
		method,
		[Symbol.asyncIterator]() {
			let sent = false;
			return { next: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: Buffer.from(JSON.stringify(body)) })) };
		},
	});
	const callDelete = async (name) => {
		const res = fakeRes();
		await devRoutes.get("/comfyui/workflows/delete").handler(bodyReq("POST", { name }), res);
		return { status: res.statusCode, body: res.text === "" ? null : JSON.parse(res.text) };
	};
	const deleteDev = await callDelete(DEV_ENTRY);
	eq(deleteDev.status, 400, "设置页删除开发通道条目 ⇒ 400（不再回 404 no stored workflow）");
	ok(/只读副本/.test(deleteDev.body?.error ?? "") && (deleteDev.body?.error ?? "").includes(DEV_ENTRY), "400 文案说清是只读副本并点名条目");
	eq(deleteDev.body?.error, devChannelReadOnlyMessage(overlay, DEV_ENTRY, "删除"), "400 文案与 devChannelReadOnlyMessage 同源");
	eq((await callDelete("not-there")).status, 404, "对照：真不存在的名字仍回 404");

	const indexBefore = readFileSync(join(storeDir, "index.json"), "utf8");
	const rw = thrower(() => overlay.save({ name: DEV_ENTRY, kind: "edit", graph: shadowGraph, defaults: { steps: 1 } }));
	ok(rw instanceof DevChannelReadOnlyError, "save(dev 条目) 抛 DevChannelReadOnlyError");
	ok(/只读副本/.test(rw?.message ?? ""), "save 的拒绝理由说清是「只读副本」");
	ok(/renameEntry/.test(thrower(() => overlay.renameEntry(DEV_ENTRY, "renamed"))?.message ?? ""), "renameEntry(从 dev 条目改名) 被拒");
	ok(/renameEntry/.test(thrower(() => overlay.renameEntry("user-own-edit", DEV_ENTRY))?.message ?? ""), "renameEntry(改名成 dev 条目名) 也被拒（两头都守）");
	ok(thrower(() => overlay.putSkill(DEV_ENTRY, "text")) instanceof DevChannelReadOnlyError, "putSkill(dev 条目) 被拒");
	eq(overlay.remove(DEV_ENTRY), false, "remove(dev 条目) 回 store 的「没这东西」哨兵 false（delete 路由先认 dev 条目 ⇒ 400 只读）");
	eq(overlay.updateMeta(DEV_ENTRY, { order: 1, tags: ["x"] }), null, "updateMeta(dev 条目) 回 null（/workflows/order 把这一行记进 ignored，不炸整次批量排序）");
	eqJson(overlay.delSkill(DEV_ENTRY), { found: true, deleted: false }, "delSkill(dev 条目) 照 store 的形状回话：条目在、没有技能可删");
	eq(readFileSync(join(storeDir, "index.json"), "utf8"), indexBefore, "上面那六次被拒的写【一个字节都没落盘】（index.json 逐字不变）");
	ok(existsSync(join(storeDir, "workflows", "edit", "renamed.json")) === false, "被拒的改名没在 store 里留下新文件");

	// 用户 store 自己的写路径照常工作（守卫只认 dev 条目的名字）
	ok(overlay.save({ name: "third-edit", kind: "edit", graph: shadowGraph, bindings: [] }).name === "third-edit", "save(非 dev 名字) 照常工作");
	eq(overlay.remove("third-edit"), true, "remove(非 dev 名字) 照常工作");
	eq(overlay.updateMeta("user-own-edit", { order: 5 })?.order, 5, "updateMeta(非 dev 名字) 照常工作");
	eq(overlay.renameEntry("user-own-edit", "renamed-own") !== undefined, true, "renameEntry(非 dev 名字) 照常工作");
	eq(overlay.get("renamed-own")?.name, "renamed-own", "改名后的 store 条目读得到");

	// 验收③：把 store 里的同名条目删掉，开发通道那份照旧可用
	eq(store.remove(DEV_ENTRY), true, "先把 store 里那条同名条目真删掉（走真 store，不经守卫）");
	ok(overlay.get(DEV_ENTRY) !== null, "删掉 store 同名条目后，开发通道条目仍读得到（get）");
	ok(overlay.list().some((row) => row.name === DEV_ENTRY), "删掉 store 同名条目后，list() 里还在");
	ok(overlay.graphOf(DEV_ENTRY) !== null, "删掉 store 同名条目后，graphOf 还在");

	/* ── §3 baseUrl 的默认层 ─────────────────────────────────────────────── */
	const settingsDir = mkTemp("dsh-devchan-settings-");
	const plainSettings = createSettingsStore(settingsDir, { log: silentLog });
	eq(plainSettings.resolveBaseUrl(undefined), "", "对照：没有开发通道时，空 settings + 无 profile 值 ⇒ baseUrl 是空串");
	const devSettings = withDevBaseUrl(plainSettings, channel);
	eq(devSettings.resolveBaseUrl(undefined), DEV_BASE_URL_DEFAULT, `dev 启用 + 用户没显式存 baseUrl ⇒ ${DEV_BASE_URL_DEFAULT}`);
	eq(devSettings.resolveBaseUrl("http://profile.invalid/"), DEV_BASE_URL_DEFAULT, "dev 默认排在 profile Config 之前（用户裁定：开发通道启用就默认打本机 8188）");
	writeFileSync(join(settingsDir, "settings.json"), JSON.stringify({ baseUrl: "http://stored.invalid:9/" }));
	const storedSettings = withDevBaseUrl(createSettingsStore(settingsDir, { log: silentLog }), channel);
	eq(storedSettings.resolveBaseUrl(undefined), "http://stored.invalid:9/", "用户在 settings.json 里显式存过的 baseUrl【优先于】开发通道默认（不回归）");
	eq(typeof storedSettings.readStored, "function", "包装后的 settings store 照常给出 readStored");
	eq(typeof storedSettings.applyPatch, "function", "包装后的 settings store 照常给出 applyPatch（设置页写入路径没被动过）");
	eq(typeof storedSettings.resolveTimeoutMsForKind, "function", "其它 resolver（时间窗档）原样可达");
	eq(storedSettings.filePath, plainSettings.filePath, "filePath 不变（还是同一份 settings.json）");
	eq(withDevBaseUrl(plainSettings, readDevChannel(mkTemp("dsh-devchan-off-"))), plainSettings, "通道关 ⇒ withDevBaseUrl 原对象返回（identity）");

	/* ── §4 装配：真 apply()，带 dev/ 与不带 dev/ 两种形态 ─────────────────── */
	/* 复制包必须落在【仓库内】：index.js 里 import 的 @deepseek-ai/* 只有沿父目录向上找到仓库的
	   node_modules 才解得到（%TEMP% 下的复制包会 ERR_MODULE_NOT_FOUND —— 同一枚坑在 verify-yaml-migration §4
	   已经踩过一次）。数据目录仍然在 %TEMP%，那一头是插件自己写盘，不参与模块解析。 */
	bundleScratch = join(ROOT, ".tdev-scratch");
	const quiet = silentLog;
	const fakeHost = () => {
		const registered = [];
		const infos = [];
		return {
			ctx: {
				logger: { log: () => {}, warn: () => {}, error: () => {}, debug: () => {}, info: (line) => infos.push(String(line)) },
				tools: { guard: (fn) => registered.push(fn), register: (tool) => registered.push(tool) },
				on: () => {},
				inject: () => {},
				effect: (fn) => fn(),
			},
			registered,
			infos,
		};
	};
	const bundleWith = join(bundleScratch, "bundle-with-dev");
	const bundleWithout = join(bundleScratch, "bundle-no-dev");
	for (const bundle of [bundleWith, bundleWithout]) {
		mkdirSync(bundle, { recursive: true });
		copyFileSync(join(ROOT, "index.js"), join(bundle, "index.js"));
		copyFileSync(join(ROOT, "package.json"), join(bundle, "package.json"));
		cpSync(join(ROOT, "lib"), join(bundle, "lib"), { recursive: true });
		cpSync(join(ROOT, "client"), join(bundle, "client"), { recursive: true });
	}
	cpSync(join(ROOT, "dev"), join(bundleWith, "dev"), { recursive: true });
	ok(existsSync(join(bundleWith, "dev", "channel.json")) && !existsSync(join(bundleWithout, "dev")), "两份复制包：一份带 dev/，一份不带（后者就是 ts 测试复制包的形状）");
	ok(existsSync(join(ROOT, "node_modules", "@deepseek-ai", "schemastery", "lib", "index.mjs")), "复制包在仓库内 ⇒ 解得到 @deepseek-ai/* 依赖");

	const toolOf = (list, name) => list.find((row) => row && row.name === name);
	const runApply = async (bundle, config = {}) => {
		const dataDir = mkTemp("dsh-devchan-data-");
		process.env.DSH_COMFYUI_DATA_DIR = dataDir;
		const mod = await import(pathToFileURL(join(bundle, "index.js")).href);
		const host = fakeHost();
		mod.apply(host.ctx, config);
		return { host, dataDir, mod };
	};

	const off = await runApply(bundleWithout);
	eq(off.host.infos.filter((line) => line.includes("开发通道")).length, 0, "不带 dev/ 的复制包：apply() 不打开发通道日志（通道关，正式形态安静）");
	eq(toolOf(off.host.registered, "comfy_edit") !== undefined, true, "不带 dev/ 的复制包照常注册 comfy_edit（装配没被这个特性碰坏）");
	const offInspect = await toolOf(off.host.registered, "comfy_inspect").execute({ kind: "edit" }, {});
	eq((offInspect.entries ?? []).some((row) => row.name === DEV_ENTRY), false, "不带 dev/ ⇒ comfy_inspect 看不见开发通道条目");

	const on = await runApply(bundleWith);
	eq(on.host.infos.filter((line) => line.includes("开发通道")).length, 1, "带 dev/ 的复制包：apply() 打【恰好一行】开发通道日志");
	ok(on.host.infos.some((line) => line.includes("开发通道") && line.includes(`条目 ${channel.entries.length}`)), "日志里报出条目数（devChannelSummary 走的就是这条）");
	const onInspect = await toolOf(on.host.registered, "comfy_inspect").execute({ kind: "edit" }, {});
	eq((onInspect.entries ?? []).some((row) => row.name === DEV_ENTRY), false, "带 dev/ ⇒ comfy_inspect 仍过滤开发通道条目（不向模型曝光）");
	eq(onInspect.autoDefaults?.edit, undefined, "带 dev/ 且目录无用户条目 ⇒ autoDefaults 不出现 dev 条目");
	const { storeDirFor } = await import(pathToFileURL(join(bundleWith, "lib", "data-dir.js")).href);
	const onStoreRoot = storeDirFor(on.dataDir);
	eq(existsSync(join(onStoreRoot, "index.json")), false, "开发通道【不写回 store】：启用它的这次 apply() 连 store/index.json 都没生成");
	eq(existsSync(join(onStoreRoot, "edit", `${DEV_ENTRY}.json`)), false, "图副本也没被复制进 store");
	eq(readDevChannel(bundleWith, { log: silentLog }).enabled, true, "带 dev/ 的复制包 ⇒ 通道开");
	eq(readDevChannel(bundleWithout, { log: silentLog }).enabled, false, "不带 dev/ 的复制包 ⇒ 通道关（source=absent）");
	eq(readDevChannel(bundleWithout, { log: silentLog }).source, "absent", "通道关时的 source = absent");
	eq(withDevWorkflowStore(store, readDevChannel(bundleWithout, { log: silentLog })), store, "通道关 ⇒ withDevWorkflowStore 原对象返回（identity ⇒ 生产形态行为一字不变）");

	/* ── §5 静态与打包面：判据在 BUNDLE_DIR、生产包不带夹具 ──────────────── */
	const indexSrc = readFileSync(join(ROOT, "index.js"), "utf8");
	ok(indexSrc.includes('readDevChannel(BUNDLE_DIR, { log })'), "index.js 的判据读在 BUNDLE_DIR（复制包只带 index.js+lib+client ⇒ 看不到 dev/）");
	ok(indexSrc.includes("withDevBaseUrl(createSettingsStore(dataPlan.dir), devChannel)"), "settings store 外面包的是 withDevBaseUrl（原调用串仍在，0.9.5-datadir 的字面钉不红）");
	ok(indexSrc.includes("withDevWorkflowStore(createWorkflowStore(storeDirFor(dataPlan.dir)), devChannel, { log })"), "workflow store 外面包的是 withDevWorkflowStore（在唯一装配点包一层）");
	ok(indexSrc.includes('candidatesFor(store, kind, { includeDev: false })'), "常驻目录段过滤 dev 条目（candidatesFor includeDev:false）");
	ok(indexSrc.includes('from "./lib/dev-channel.js"'), "index.js 只 import 这一枚新模块");
	const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
	ok(Array.isArray(pkg.files) && pkg.files.length > 0, "package.json 有 files 白名单");
	ok(pkg.files.some((f) => f === "lib" || f === "lib/"), "files 白名单带 lib/（dev-channel.js 随包发出去，但它没有夹具就不会启用）");
	ok(!pkg.files.includes("dev") && !pkg.files.some((f) => String(f).startsWith("dev/")), "files 白名单【不含】dev ⇒ 生产包里没有那份夹具");
	const clientSrc = readFileSync(join(ROOT, "client", "index.js"), "utf8");
	ok(clientSrc.includes('entry.source === "dev"') && clientSrc.includes('"开发通道"'), "面板把 dev 条目渲染为「开发通道」徽标");
	ok(clientSrc.includes('entry.source === "store" ? h("button", { type: "button", "aria-label": `编辑 ${entry.name}`'), "编辑按钮也只对 source=store 条目渲染（开发通道条目纯只读）");

	/* 夹具没被这个套件写过（任何一条写路径漏网都会改掉它） */
	eq(sha256(FIXTURE_CHANNEL), fixtureChannelShaBefore, "dev/channel.json 在整个套件里逐字未变");
	eq(sha256(FIXTURE_GRAPH), fixtureGraphShaBefore, "dev/ 下的图副本逐字未变");
	eq(sha256(FIXTURE_UPSCALE_GRAPH), "3B639791294DBC8545EB6431119758AB801BCEE0E2ED947A15D91B14B8150A0F", "dev/ 下的 upscale 图副本逐字未变");
	eq(existsSync(repoStoreIndex) ? readFileSync(repoStoreIndex, "utf8") : null, repoStoreBefore, "仓库自己的 store/index.json 在整个套件里逐字未变（这条通道不往 store 写东西）");

	console.log(`verify-dev-channel: ${assertions} assertions, ${failed} failed`);
	if (failed > 0) process.exit(1);
	console.log("ALL PASS — 开发通道：只读叠加 + 显式空分类 + baseUrl 默认层 + 生产形态零变化");
} catch (error) {
	console.error(`verify-dev-channel: 套件异常 —— ${error instanceof Error ? error.stack : error}`);
	process.exit(1);
} finally {
	delete process.env.DSH_COMFYUI_DATA_DIR;
	if (bundleScratch !== null) rmRetry(bundleScratch);
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
}
