/* verify-unknown-node-tolerance.mjs — t29 (0.6.2) 缺 class_type 的「未安装三方节点」容忍
 *
 * 需求（用户场景）：从 ComfyUI 导出的 API 图里，这台机器没装的自定义节点会被导出成「只有 inputs、
 * 没有 class_type」的节点。0.6.1 之前 isApiGraph 直接判这种图不合法 ⇒ 导入失败、连看都看不了。
 * 0.6.2 改成「存得下、打得开、列得出，但绝不拿去跑」。本套件全程离线：零网络、零子进程，
 * 写盘只进 os.tmpdir() 的 mkdtemp；夹具是 tests/fixtures/unknown-node-minimax-edit.json
 * （从用户导出图逐字复制，只把两张 LoadImage 的名字换成 example-ref.png/example-ref2.png）。
 *
 * 盯的八件事：
 *  §1 夹具自证：33 个节点、opaque 恰为 160/239/241/272、UNKNOWN 输入与原节点 id 都还在、
 *     夹具里不含桌面绝对路径（测试不许依赖用户机器路径）。
 *  §2 isApiGraph 放宽口径：缺 class_type 合法；null / 数组 / 节点缺 inputs / 空图 {} 仍然拒绝；
 *     两段新文案都点名「可以缺 class_type，但插件不会跑它」（save() 与两个 route 守卫）。
 *  §3 opaqueNodesOf / isOpaqueNode 边界：脏图不炸、非图输入返回 []、id 按 compareNodeIds 排序。
 *  §4 扫描器不吃 opaque：findCandidates 不产 class:"" 候选、autoBind 不往 opaque 节点里写 ph，
 *     也不穿过 opaque 源（夹具的 178.prompt ← 239(opaque) 必须绑不上；随包 minimax-h3-edit 的
 *     279.value → prompt 回溯绑定必须还在 —— 放宽不许顺手吃掉 0.6.0 的 R18）。
 *  §5 ph 发现口径：写在 opaque 节点里的 {{ghost}} 不成槽位（deriveSlots / routes 的 placeholders /
 *     目录段 slots 共用 extractPlaceholders 这一个咽喉，lib/slots.js 与 index.js 一行没改）；
 *     但 JSON 字符串与混合对象仍走旧的整文档扫描（那是面板导入的路径，不能凭结构猜）。
 *  §6 判定与改写：mainImageSizeOf 遇到 opaque 就停（链上有跑不了的节点 ⇒ 保守不标），夹具那条
 *     全 class-typed 的 178←191←146←40 仍为 true；rewriteSavePaths 不认领 opaque 节点上的
 *     filename_prefix，真 SaveImage 228/229/230 照旧改写；isDeliverySinkNode 一处定义两处用。
 *  §7 store 与面板：save/graphOf 逐字节等价（不"修好"缺的 class_type）、storeRow 与 inspectWorkflows
 *     不崩、字段齐全；/workflows/analyze 多带的 opaqueNodes 字段只加不减。
 *  §8 运行时：dropUnneededOpaqueNodes 的三种结局（剔除 / 阻塞 / 无事发生）+ prepare 步
 *     `opaque-nodes` 在 two-pass-detect 之后 + submitPrompt 最后一道闸（永远不发缺 class_type 的节点）。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	autoBind,
	checkBindings,
	createWorkflowStore,
	detectRewriteChain,
	extractPlaceholders,
	findCandidates,
	forcedEditSizeBindingOk,
	isApiGraph,
	isDeliverySinkNode,
	isOpaqueNode,
	materializeRewriteBypass,
	opaqueNodesOf,
	requiredEditSizeBindings,
	rewriteSavePaths,
} from "../lib/workflows.js";
import { deriveSlots, slotNames } from "../lib/slots.js";
import { storeRow } from "../lib/routes/workflows.js";
import { inspectWorkflows } from "../lib/inspect.js";
import { dropUnneededOpaqueNodes, RUN_PREPARE_STEPS, submitPrompt } from "../lib/runtime.js";
import { workflowsCatalogSection } from "../index.js";

let checks = 0;
let failed = 0;
const ok = (cond, what) => {
	checks += 1;
	if (cond !== true) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
/** 源码切片：起点锚 + 终点锚之间（比正则稳，转义不会咬人）。 */
const sliceInner = (src, start, end, what) => {
	const a = src.indexOf(start);
	if (a === -1) throw new Error(`切片失败：${what} 找不到起点锚 ${JSON.stringify(start)}`);
	const b = src.indexOf(end, a + start.length);
	if (b === -1) throw new Error(`切片失败：${what} 找不到终点锚 ${JSON.stringify(end)}`);
	return src.slice(a + start.length, b);
};
const countOf = (src, re, what) => {
	const hits = src.match(re);
	const n = hits === null ? 0 : hits.length;
	ok(true, `${what}（计数 ${n}）`);
	return n;
};
const scratch = [];
const freshDir = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratch.push(dir);
	return dir;
};
const quietLog = { warn() {}, log() {} };
const ROOT = join(import.meta.dirname, "..");
const FIXTURE_REL = join("tests", "fixtures", "unknown-node-minimax-edit.json");
const FIXTURE_RAW = readFileSync(join(ROOT, FIXTURE_REL), "utf8");
const FIXTURE = JSON.parse(FIXTURE_RAW);
const WF_SRC = readFileSync(join(ROOT, "lib", "workflows.js"), "utf8");
const RT_SRC = readFileSync(join(ROOT, "lib", "runtime.js"), "utf8");
const ROUTE_SRC = readFileSync(join(ROOT, "lib", "routes", "workflows.js"), "utf8");
const INDEX_SRC = readFileSync(join(ROOT, "index.js"), "utf8");
const clone = (value) => structuredClone(value);
const node = (classType, inputs) => (classType === null ? { inputs } : { class_type: classType, inputs });
const OPAQUE_FIXTURE = ["160", "239", "241", "272"];

/* ---------- §1 夹具自证 ---------- */
eq(Object.keys(FIXTURE).length, 33, "夹具 33 个节点（用户导出图逐字复制，没被测试改写结构）");
eqJson(opaqueNodesOf(FIXTURE), OPAQUE_FIXTURE, "夹具里缺 class_type 的节点恰好是 160/239/241/272（按 compareNodeIds 排序）");
ok(String(FIXTURE["160"].inputs.UNKNOWN).includes("图1中间穿黑色皮衣的人物替换成图2的人物"), "#160 的 UNKNOWN 输入原样保留（用户的编辑指令也是 UNKNOWN 形状，不能被「整理」掉）");
eq(Object.hasOwn(FIXTURE["239"], "class_type"), false, "#239 在夹具文件里真的没有 class_type（不是测试伪造）");
eq(FIXTURE["239"].inputs.UNKNOWN, "Qwen3-VL-8B-Instruct", "#239 的 UNKNOWN 系列输入完整保留（模型名/seed/开关都是 UNKNOWN*）");
ok(Number.isInteger(FIXTURE["239"].inputs.UNKNOWN_6), "#239 的 UNKNOWN_6 是个真 seed 数字（opaque 节点里的数字类型不被改写）");
eq(FIXTURE["178"].inputs.prompt[0], "239", "#178.prompt 由 opaque 的 #239 供值 —— 夹具正是 acceptance ④ 的报错分支");
eq(FIXTURE["40"].inputs.image, "example-ref.png", "#40 LoadImage 已换成 example-ref.png（测试不依赖用户机器上的路径）");
eq(FIXTURE["41"].inputs.image, "example-ref2.png", "#41 LoadImage 已换成 example-ref2.png");
ok(!FIXTURE_RAW.includes("Administrator") && !FIXTURE_RAW.includes("Desktop"), "夹具与套件都不含桌面绝对路径（换台机器也能跑）");
ok(!FIXTURE_RAW.includes("{{"), "夹具本身不带 ph（opaque 容忍与 ph 发现是两件事，别在这里混着验）");

/* ---------- §2 isApiGraph 放宽口径 ---------- */
eq(isApiGraph(FIXTURE), true, "缺 class_type 的导出图现在是合法 API 图（0.6.1 在这里直接判死，导入都进不来）");
eq(isApiGraph({ "1": { inputs: {} } }), true, "只有 inputs 的节点即合法（class_type 可选）");
eq(isApiGraph({}), false, "空图 {} 仍不算工作流（0.6.1 的 vacuous pass 被收紧：没有任何节点的图不是工作流）");
eq(isApiGraph({ "1": null }), false, "节点是 null 仍拒绝");
eq(isApiGraph({ "1": [] }), false, "节点是数组仍拒绝");
eq(isApiGraph({ "1": { class_type: "SaveImage" } }), false, "节点缺 inputs 仍拒绝（有 class_type 也不行）");
eq(isApiGraph({ "1": { class_type: "SaveImage", inputs: [] } }), false, "inputs 是数组仍拒绝");
eq(isApiGraph("not a graph"), false, "非对象输入不炸、判 false");
eq(isApiGraph([1, 2]), false, "数组输入判 false");
/* 文案：三处（save + 两个 route 守卫）都说清「可以缺 class_type，但插件不跑它」。 */
eq(countOf(WF_SRC, /A node may omit class_type: that is how ComfyUI exports a custom node this install does not have/g, "lib/workflows.js 的新文案"), 1, "save() 的报错点名缺 class_type 的来历");
eq(countOf(ROUTE_SRC, /A node may omit class_type: that is how ComfyUI exports a custom node this install does not have/g, "lib/routes/workflows.js 的新文案"), 2, "analyze 与 save 两个守卫用同一段话（面板里看到的解释一致）");
ok(WF_SRC.includes("An empty graph ({}) is not a workflow."), "save() 的文案也说明空图不算工作流（放宽不是无限放宽）");

/* ---------- §3 opaqueNodesOf / isOpaqueNode 边界 ---------- */
eq(isOpaqueNode({ inputs: {} }), true, "缺 class_type ⇒ opaque");
eq(isOpaqueNode({ class_type: "", inputs: {} }), true, "class_type 是空串同样算 opaque");
eq(isOpaqueNode({ class_type: 42, inputs: {} }), true, "class_type 非字符串算 opaque（不拿来当类名用）");
eq(isOpaqueNode({ class_type: "SaveImage", inputs: {} }), false, "有类名就不是 opaque");
eq(isOpaqueNode(null), true, "null 节点算 opaque（它同样跑不了）");
eqJson(opaqueNodesOf({ "9": { inputs: {} }, "10": { inputs: {} }, "8": { class_type: "X", inputs: {} } }), ["9", "10"], "opaque id 按数字序而不是字典序（10 排在 9 后面）");
eqJson(opaqueNodesOf({ "1": { class_type: "X", inputs: {} } }), [], "全 class-typed 的图返回空数组（不是 undefined）");
eqJson(opaqueNodesOf(null), [], "非图输入（null）返回 []，不抛");
eqJson(opaqueNodesOf("string"), [], "非图输入（字符串）返回 []");
eqJson(opaqueNodesOf({ note: "hello", "1": { class_type: "X", inputs: {} } }), ["note"], "成员根本不是节点对象（裸字符串）时也算 opaque：它同样跑不了，扫描器一律跳过");

/* ---------- §4 扫描器不吃 opaque ---------- */
const fixCandidates = findCandidates(clone(FIXTURE), "edit");
ok(fixCandidates.length > 0, "夹具仍然扫得出候选（放宽是为了能编辑，不是把候选清空）");
eq(fixCandidates.filter((row) => row.class === "").length, 0, "扫不出 class 为空的候选（0.6.1 里这些 UNKNOWN 输入会被列成一堆没有类名的行）");
eq(fixCandidates.filter((row) => OPAQUE_FIXTURE.includes(row.node)).length, 0, "候选里没有一条落在 opaque 节点上（选它当参数就是选一个跑不了的节点）");
const fixBindings = autoBind(clone(FIXTURE), "edit");
eq(fixBindings.filter((b) => OPAQUE_FIXTURE.includes(b.node)).length, 0, "autoBind 不往 opaque 节点写 ph");
eq(fixBindings.filter((b) => /^UNKNOWN/.test(b.input)).length, 0, "autoBind 不认 UNKNOWN* 这类输入名");
/* t30 之后这条更严了：超屌那四个未安装节点本身就是接在 prompt 上的改写链，改写旁路把 prompt 接到插件自己的文本节点上——
   但绝不允许落到未安装节点上。R18 那条精神（不许穿过跑不了的源去绑它背后的字符串）没变。 */
eqJson(fixBindings.filter((b) => b.ph === "prompt").map((b) => `${b.node}.${b.input}`), ["dsh_prompt.value"], "夹具的 prompt 归改写旁路注入的插件自有节点，不是任何未安装节点");
eq(fixBindings.filter((b) => b.ph === "prompt" && OPAQUE_FIXTURE.includes(b.node)).length, 0, "prompt 绝不绑在缺 class_type 的节点上（那等于给用户一个跑不了的开关）");
const shippedEdit = JSON.parse(readFileSync(join(ROOT, "workflows", "minimax-h3-edit.json"), "utf8"));
const shippedBindings = autoBind(clone(shippedEdit), "edit");
ok(shippedBindings.some((b) => b.node === "279" && b.input === "value" && b.ph === "prompt"), "随包 minimax-h3-edit 的 279.value → prompt 回溯绑定还在（放宽与 opaque 跳过没吃掉 0.6.0 的 R18）");
eqJson(checkBindings(shippedEdit, shippedBindings, "edit"), [], "随包示例的自动绑定逐条通过 checkBindings（0.9.8 需求①：autoBind 现在给 edit 注入 178.width/height 强制绑定，edit 口径下这条强制绑定合法、其余守卫一条没松——不传 kind 时那两行仍会被判违规，见 verify-edit-size-bindings §3）");
eq(isDeliverySinkNode(node("SaveImage", { images: ["1", 0] })), true, "SaveImage 是交付出口");
eq(isDeliverySinkNode({ inputs: { images: ["1", 0], filename_prefix: "ComfyUI" } }), true, "缺 class_type 但带 filename_prefix 也算交付出口（没装的保存节点更要拦）");
eq(isDeliverySinkNode(node("VHS_VideoCombine", { filename_prefix: "video/ComfyUI" })), true, "第三方出口靠 filename_prefix 认（类名不含 Save）");
eq(isDeliverySinkNode(node("PreviewImage", { images: ["1", 0] })), false, "PreviewImage 不是交付出口（0.6.0 t4 就把预览当不上交付物）");
eq(isDeliverySinkNode(node("KSampler", { seed: 1 })), false, "普通计算节点不是出口");
eq(isDeliverySinkNode(null), false, "null 不是出口");

/* ---------- §5 ph 发现口径 ---------- */
const PH_GRAPH = {
	"1": node("LoadImage", { image: "{{image_name}}" }),
	"2": node("SaveImage", { images: ["1", 0], filename_prefix: "ComfyUI" }),
	"3": { inputs: { UNKNOWN: "{{ghost}}" } },
};
const phFound = extractPlaceholders(clone(PH_GRAPH));
ok(phFound.includes("image_name"), "class-typed 节点里的 {{image_name}} 仍是槽位");
ok(!phFound.includes("ghost"), "写在 opaque 节点里的 {{ghost}} 不算槽位（那节点跑不了，槽位填了也只是静默丢弃）");
eqJson(slotNames(deriveSlots(clone(PH_GRAPH), [])), ["image_name"], "deriveSlots 走同一个咽喉：面板/目录段/comfy_inspect 看到的槽位里也没有 ghost");
const phString = extractPlaceholders(JSON.stringify(PH_GRAPH));
ok(phString.includes("image_name") && phString.includes("ghost"), "传进来的是 JSON 字符串时仍整档扫描（面板导入路径不能凭结构猜，两档口径有意不同）");
const phMixed = extractPlaceholders({ note: "{{note_ph}}", "1": node("X", { a: "{{a_ph}}" }) });
ok(phMixed.includes("note_ph") && phMixed.includes("a_ph"), "不是 API 图形状（成员里有裸字符串）时退回旧扫描，不假装懂结构");
eq(extractPlaceholders(null).length, 0, "非对象输入返回空数组");

/* ---------- §6 判定与改写 ---------- */
/* 0.9.8 需求①：这一节原来钉的是 mainImageSizeOf / mainImageSizeEntryFields 对 opaque 的保守判定。识别整条
   撤掉了（edit 条目改成强行注入 width/height 绑定），但「opaque 节点不参与」这条性质搬到了强制绑定上钉：
   注入必须绕开 opaque 节点（往跑不了的节点上写宽高参数＝造一个假旋钮），也绕开只产出尺寸的那一方。 */
eqJson(requiredEditSizeBindings(clone(FIXTURE), "edit", []).map((row) => `${row.node}.${row.input}->${row.ph}`), ["178.width->width", "178.height->height"], "夹具的 178.width/height ← 191 ← 146 ← 40 全 class-typed ⇒ 强制绑定落在 #178（旧识别认的那条链，现在是被截断的那条线）");
const opaqueTarget = clone(FIXTURE);
delete opaqueTarget["178"].class_type;
eq(requiredEditSizeBindings(opaqueTarget, "edit", []).length, 0, "宽高所在的节点自己 opaque ⇒ 一行都不注入（不认它当绑定目标，保守方向和旧判定一致）");
const opaqueUpstream = clone(FIXTURE);
delete opaqueUpstream["146"].class_type;
eqJson(requiredEditSizeBindings(opaqueUpstream, "edit", []).map((row) => `${row.node}.${row.input}->${row.ph}`), ["178.width->width", "178.height->height"], "更上游的 #146 变 opaque 不影响注入 —— 绑定根本不穿过它（旧判定要穿链，新规则不需要）");
eq(forcedEditSizeBindingOk(clone(FIXTURE), { node: "191", input: "image", ph: "width" }, "edit"), false, "只产出尺寸的 #191（easy imageSize）不接受宽高绑定 —— 它自己不消费宽高");
const behindOpaque = {
	"1": node("SomeSizeConsumer", { width: ["9", 0], height: ["9", 1] }),
	"9": { inputs: { image: ["10", 0] } },
	"10": node("ImageSize", { image: ["11", 0] }),
	"11": node("LoadImage", { image: "x.png" }),
};
eqJson(requiredEditSizeBindings(behindOpaque, "edit", []).map((row) => `${row.node}.${row.input}->${row.ph}`), ["1.width->width", "1.height->height"], "唯一的尺寸来源挂在 opaque 节点另一侧也照样注入到消费方 #1 —— 旧判定在这张图上判 false（BFS 停在 opaque），0.9.8 不再需要穿链：截断之后 #9/#10 只是惰性节点，留在图里不再驱动任何东西");
eq(forcedEditSizeBindingOk({ "1": { inputs: { width: ["2", 0], height: ["2", 1] } }, "2": { inputs: { image: ["3", 0] } }, "3": node("LoadImage", { image: "x.png" }) }, { node: "1", input: "width", ph: "width" }, "edit"), false, "整条链都 opaque 时一格都不接受（保守方向没变：宁可少注入也不误注入）");
const fixRewrite = rewriteSavePaths(clone(FIXTURE), "dsh-comfyui/tmp");
eqJson(fixRewrite.rewrites.map((r) => r.node).sort((a, b) => Number(a) - Number(b)), ["228", "229", "230"], "三个真 SaveImage 都被改写（放宽之后它们照旧进得来）");
eq(FIXTURE["228"].inputs.filename_prefix, "ComfyUI", "原夹具没被就地改写（rewriteSavePaths 改的是克隆）");
const opaqueSaveGraph = {
	"1": node("LoadImage", { image: "example-ref.png" }),
	"2": node("SaveImage", { images: ["1", 0], filename_prefix: "ComfyUI" }),
	"5": { inputs: { images: ["1", 0], filename_prefix: "KeepMe" } },
};
const opaqueRewrite = rewriteSavePaths(opaqueSaveGraph, "dsh-comfyui/tmp");
eqJson(opaqueRewrite.rewrites.map((r) => r.node), ["2"], "opaque 节点不被认领为保存节点（改写一个永远出不了产物的节点＝谎报重写）");
eq(opaqueSaveGraph["5"].inputs.filename_prefix, "KeepMe", "opaque 节点上的 filename_prefix 原样留着（插件不改写跑不了的东西）");
eq(countOf(WF_SRC, /\/\^SaveImage\|SaveVideo\|SaveAudio\/i\.test\(/g, "交付出口正则的代码处数"), 1, "「什么算交付出口」在 lib 里只有一份实现（钉 .test( 形态：文档注释里引用同一段正则不算第二份）");
eq(countOf(RT_SRC, /\/\^SaveImage\|SaveVideo\|SaveAudio\/i/g, "runtime 里再写一份出口判定正则的次数"), 0, "运行时的 opaque 剔除不自己写出口判定正则，只调 isDeliverySinkNode（runtime.js 里 SaveVideo 只出现在交付通道的注释里，钉正则形状而不是词，才不会把注释当第二份实现）");
ok(WF_SRC.includes("if (!isDeliverySinkNode(entry)) continue;"), "rewriteSavePaths 自己改用 isDeliverySinkNode");
ok(RT_SRC.includes("isDeliverySinkNode(node)"), "运行时的 opaque 剔除也从同一个判定出发");

/* ---------- §7 store / 面板：存得下、打得开、列得出 ---------- */
{
	const dir = freshDir("dsh-unknown-node-store-");
	const store = createWorkflowStore(dir, { log: quietLog });
	const saved = store.save({ name: "unknown-node-sample", kind: "edit", graph: clone(FIXTURE) });
	ok(saved && saved.name === "unknown-node-sample", "含 opaque 节点的图能存进 store（0.6.1 在这里抛 isApiGraph 错）");
	const back = store.graphOf("unknown-node-sample");
	eq(JSON.stringify(back), JSON.stringify(clone(FIXTURE)), "graphOf 回读与原 JSON 逐字节等价（store 不「修好」缺的 class_type）");
	eq(Object.hasOwn(back["160"], "class_type"), false, "回读出来的 160 依然没有 class_type（等价不是字符串巧合，结构也保持）");
	const onDisk = readFileSync(join(dir, "workflows", "edit", "unknown-node-sample.json"), "utf8");
	ok(onDisk.includes('"UNKNOWN_6": 900303802387974'), "落盘副本里 opaque 节点的 UNKNOWN 输入与数字类型原样在（没有丢输入）");
	const meta = store.get("unknown-node-sample");
	const row = storeRow(store, meta, {});
	eq(row.name, "unknown-node-sample", "storeRow 对含 opaque 的条目不崩（面板列表能出来）");
	eq("mainImageSized" in row, false, "storeRow 行里没有 mainImageSized 字段（0.9.8 需求①：识别撤销，面板那条说明随之失去数据来源）");
	eq("mainImageSizeNote" in row, false, "storeRow 行里也没有 mainImageSizeNote 字段（两处说明一起撤）");
	ok(Array.isArray(row.slots) && Array.isArray(row.placeholders), "storeRow 的 slots/placeholders 都是数组（不因为 opaque 变成 undefined）");
	eq(row.settingsRaw, null, "settingsRaw 仍是 null（本次改动没顺手给条目塞设置）");
	ok(row.settingsEffective !== undefined && typeof row.settingsEffective === "object", "settingsEffective 仍有值（0.6.1 的每条目读数不被 opaque 打断）");
	const insp = inspectWorkflows(store, {}, { kind: "edit" });
	eq(insp.entries.length, 1, "inspectWorkflows（comfy_inspect 的行）不崩且看得到这条目");
	eq(Object.hasOwn(insp.entries[0], "mainImageSized"), false, "inspect 行与 storeRow 同判——两处都不再产出该字段（0.9.8 需求①，模型侧也读不到「这条按主图尺寸出图」了）");
	const cat = workflowsCatalogSection(store, {});
	ok(cat.includes("unknown-node-sample"), "目录段里这条目出现（名字不被 opaque 处理吃掉）");
	ok(!cat.includes("基于主图尺寸"), "目录段里不出现「基于主图尺寸」标记（含 opaque 节点的条目也一样：标记整条撤销，不是按 opaque 打折）");
	eq(cat.split(" slots: ").length - 1, 1, "目录段仍只列一次 slots（槽位来自 bindings+ph 两个咽喉，opaque 节点不新增槽位）");
	ok(!cat.includes("UNKNOWN"), "目录段里不出现 opaque 节点的输入名（槽位不来自跑不了的节点）");
}

/* ---------- §8 运行时：剔除 / 阻塞 / 无事发生 ---------- */
const fixRun = dropUnneededOpaqueNodes(clone(FIXTURE));
eqJson(fixRun.dropped, [], "夹具里四个 opaque 都在交付链上 ⇒ 一个都不能剔（剔了就等于偷偷改图）");
const sitesOf = (list) => list.map((b) => `${b.opaque}>${b.node}.${b.input}`).sort();
eqJson(sitesOf(fixRun.blockers), ["160>272.replace1", "239>178.prompt", "239>226.source", "241>272.text", "272>239.custom_prompt"], "五处依赖点逐个点名（保留节点仍读 opaque 的产出＝必须报错；#226 PreviewAny 也吃 #239 的产出，少算一处就会把图判成只缺四处）");
const orphan = {
	"1": node("LoadImage", { image: "example-ref.png" }),
	"2": node("SaveImage", { images: ["1", 0] }),
	"9": { inputs: { UNKNOWN: "{{seed}}" } },
};
const orphanRun = dropUnneededOpaqueNodes(orphan);
eqJson(orphanRun.dropped, ["9"], "没人依赖的 opaque 节点在物化时被剔除（一个未安装的旁支节点不该挡住整条图）");
eqJson(orphanRun.blockers, [], "剔除之后没有悬空连线 ⇒ 不报错");
eq(Object.hasOwn(orphan, "9"), false, "剔除是真的从图里删掉了（不会带着它去 /prompt）");
const previewOnly = {
	"1": node("LoadImage", { image: "example-ref.png" }),
	"2": node("SaveImage", { images: ["1", 0] }),
	"7": { inputs: { image: ["1", 0] } },
	"8": node("PreviewImage", { images: ["7", 0] }),
};
const previewRun = dropUnneededOpaqueNodes(previewOnly);
eqJson(previewRun.dropped, ["7"], "只喂给预览（非交付出口）的 opaque 节点也被剔除");
eqJson(previewRun.blockers, [], "预览节点的连线一并删掉后不算阻塞（契约：未参与交付的 opaque 剔除；要交付的才报错）");
eq(Object.hasOwn(previewOnly["8"].inputs, "images"), false, "指向被剔节点的连线一起删除（同 dropEmptyReferenceMedia 的做法，不留悬空 link）");
eq(previewOnly["8"].class_type, "PreviewImage", "预览节点自己留着（它有 class_type，只是少了这条连线）");
const twice = dropUnneededOpaqueNodes(previewOnly);
eqJson(twice.dropped, [], "再跑一次不再剔任何东西（幂等：prepare 步不会被两次调用互相污染）");
const cleanGraph = { "1": node("LoadImage", { image: "x.png" }), "2": node("SaveImage", { images: ["1", 0] }) };
const cleanSnapshot = JSON.stringify(cleanGraph);
const cleanRun = dropUnneededOpaqueNodes(cleanGraph);
eqJson([cleanRun.dropped, cleanRun.blockers], [[], []], "全 class-typed 的图：无事可剔也无阻塞");
eq(JSON.stringify(cleanGraph), cleanSnapshot, "干净图逐字节不被碰（opaque 容忍不给老图带来任何改动）");
const sinkOpaque = {
	"1": node("LoadImage", { image: "example-ref.png" }),
	"5": { inputs: { images: ["1", 0], filename_prefix: "ComfyUI" } },
};
const sinkRun = dropUnneededOpaqueNodes(sinkOpaque);
eqJson(sinkRun.dropped, [], "opaque 的保存节点是交付出口 ⇒ 不剔（剔了就等于承诺交付却什么都没存）");
eqJson(sinkRun.blockers, [], "没有消费它的节点 ⇒ 阻塞列表为空（这一路由 prepare 步用 leftover 兜住）");
const cycle = { "1": { inputs: { a: ["2", 0] } }, "2": { inputs: { a: ["1", 0] } }, "3": node("SaveImage", { images: ["4", 0] }), "4": node("LoadImage", { image: "x.png" }) };
const cycleRun = dropUnneededOpaqueNodes(cycle);
eqJson(cycleRun.dropped.sort(), ["1", "2"], "opaque 互环不在交付链上 ⇒ 剔除且不死循环（闭包带 visited）");
eqJson(cycleRun.blockers, [], "互环剔除后没有别的节点引用它们");
const noSink = { "1": node("LoadImage", { image: "x.png" }), "9": { inputs: { image: ["1", 0] } } };
const noSinkRun = dropUnneededOpaqueNodes(noSink);
eqJson(noSinkRun.dropped, ["9"], "整张图没有任何交付出口 ⇒ opaque 全剔，运行走到 0.6.0 的「零交付」说明而不是未知节点错误");
eqJson(dropUnneededOpaqueNodes(null).dropped, [], "非图输入不炸");
const opaquePh = { "1": node("LoadImage", { image: "x.png" }), "2": node("SaveImage", { images: ["1", 0] }), "9": { inputs: { seed: "{{seed}}" } } };
eqJson(dropUnneededOpaqueNodes(opaquePh).dropped, ["9"], "opaque 节点里的 {{seed}} 随节点一起剔掉（槽位本来就没被列出来）");
const stepIds = RUN_PREPARE_STEPS.map((s) => s.id);
const opaqueStep = RUN_PREPARE_STEPS.find((s) => s.id === "opaque-nodes");
ok(opaqueStep !== undefined, 'RUN_PREPARE_STEPS 里有 id="opaque-nodes"');
ok(stepIds.indexOf("opaque-nodes") > stepIds.indexOf("two-pass-detect"), "它排在 two-pass-detect 之后（一采剪枝可能已经把节点剪掉，剪完再判）");
ok(stepIds.indexOf("opaque-nodes") < stepIds.indexOf("merge-params"), "它在 merge-params 与任何面向 ComfyUI 的步骤之前（决定要发什么之前先把跑不了的节点处理掉）");
{
	const state = { graph: clone(FIXTURE) };
	let message = "";
	try {
		await opaqueStep.run(state);
	} catch (err) {
		message = err instanceof Error ? err.message : String(err);
	}
	ok(message !== "", "夹具跑 prepare 步必须抛（缺 class_type 的节点正在交付链上）");
	for (const needle of ["4 个节点缺 class_type", "#239 → #178.prompt", "#272 → #239.custom_prompt", "不会把缺 class_type 的节点发给 ComfyUI", "装好对应的自定义节点", "删掉这些节点"]) {
		ok(message.includes(needle), `prepare 步的报错里有「${needle}」（要说清是哪个节点挡了哪条线、以及用户能做什么）`);
	}
	eq((message.match(/ → #/g) ?? []).length, 4, "报错里最多点名四处（五处依赖点省略一处，消息不至于撑爆；结尾那句用「：」不用「 → 」，所以这个计数量的就是点名数）");
	ok(/另有 1 处未列出/.test(message), "被省略的那一处仍然计数（用户知道还有多少处要处理）");
	eq(Object.hasOwn(state, "opaqueDropped"), false, "什么都没剔时不写 state.opaqueDropped（回执不该多带一个空字段）");
}
{
	const state = {
		graph: {
			"1": node("LoadImage", { image: "example-ref.png" }),
			"2": node("SaveImage", { images: ["1", 0] }),
			"7": { inputs: { image: ["1", 0] } },
			"8": node("PreviewImage", { images: ["7", 0] }),
		},
	};
	await opaqueStep.run(state);
	eqJson(state.opaqueDropped, ["7"], "剔掉的东西记在 state.opaqueDropped（将来要回执时有出处）");
	eq(opaqueNodesOf(state.graph).length, 0, "跑完这一步后图里没有 opaque 节点了（提交给 ComfyUI 的副本是干净的）");
	eq(Object.hasOwn(state.graph["8"].inputs, "images"), false, "prepare 步同样删掉指向被剔节点的连线（不是只把节点摘掉）");
}
{
	const state = { graph: { "1": node("LoadImage", { image: "x.png" }), "2": node("SaveImage", { images: ["1", 0] }) } };
	await opaqueStep.run(state);
	eq(Object.hasOwn(state, "opaqueDropped"), false, "干净图跑这一步既不抛也不留字段");
}
{
	const state = { graph: clone(sinkOpaque) };
	let message = "";
	try {
		await opaqueStep.run(state);
	} catch (err) {
		message = err instanceof Error ? err.message : String(err);
	}
	ok(message.includes("仍有 1 个节点缺 class_type") && message.includes("#5"), "opaque 的保存节点走 leftover 分支报错（没有消费点也要拦：留着它就不会有产物）");
	ok(!message.includes("交付结果依赖它们的输出"), "leftover 分支不假装知道依赖关系（它没有消费点，说不出「谁依赖谁」）");
}
{
	/* submitPrompt 是 /prompt 的唯一出口：闸在 fetch 之前，所以这里连不上也不会发请求。 */
	let message = "";
	try {
		await submitPrompt("http://127.0.0.1:9", clone(FIXTURE), "client-id");
	} catch (err) {
		message = err instanceof Error ? err.message : String(err);
	}
	ok(message.includes("缺 class_type"), "submitPrompt 自己也会拦（两采 stage2 与重试路径复用图，不能指望 prepare 步再跑一遍）");
	ok(!message.includes("cannot reach ComfyUI"), "拦在 fetch 之前（根本没尝试连 ComfyUI，才谈得上「绝不发过去」）");
	eq(countOf(RT_SRC, /const opaqueLeft = opaqueNodesOf\(graph \?\? \{\}\);/g, "submitPrompt 的闸"), 1, "闸只有一道实现，写在 /prompt 的咽喉上");
	ok(RT_SRC.indexOf("const opaqueLeft = opaqueNodesOf(graph ?? {});") < RT_SRC.indexOf("/prompt`", RT_SRC.indexOf("export async function submitPrompt(")), "源码顺序自证：闸在 submitPrompt 里、排在它拼 /prompt 请求（fetch 的模板串）之前 —— 注意不能用裸 \"/prompt\" 找，闸自己的注释里就写着 /prompt");
}

/* ---------- §9 route 侧的 additive 字段与守卫文案 ---------- */
eq(countOf(ROUTE_SRC, /const opaqueNodes = opaqueNodesOf\(graph\);/g, "analyze 里取 opaque 名单的那行"), 1, "/workflows/analyze 多带 opaqueNodes（面板要说「这几个节点没装」时有数据，只加不减既有字段）");
/* t30 在 opaqueNodes 之后又加了一个 additive 字段（rewriteBypass），所以这里钉的是「原字段的相对顺序不变」，
   不是钉死它与 options 相邻——面板读的是字段名，顺序只要不乱就行（同 t12 挪 callers 的处置）。 */
const ANALYZE_SEND = (ROUTE_SRC.match(/candidates: findCandidates\(graph, kind\)[^\n]*/) ?? [""])[0];
ok(ANALYZE_SEND.length > 40, `钉到的是 analyze 真正 sendJson 那一行（长度 ${ANALYZE_SEND.length}）`);
for (const field of ["candidates: findCandidates(graph, kind)", "bindings: autoBind(graph, kind)", "rewrites,", "opaqueNodes,"]) {
	ok(ANALYZE_SEND.includes(field), `analyze 响应里 ${field.replace(/[:,]$/, "")} 还在（t30 只加不减）`);
}
eq(ANALYZE_SEND.indexOf("opaqueNodes,") > ANALYZE_SEND.indexOf("rewrites,"), true, "opaqueNodes 仍排在 rewrites 之后（t29 的位置没被后来者挤走）");
ok(/rewrites,\s*opaqueNodes,\s*rewriteBypass:\s*bypassInfo\.detected \? bypassInfo : null,\s*options: PARAM_OPTIONS/.test(ANALYZE_SEND), "t30 的新字段夹在 opaqueNodes 与 options 之间：原字段一个不动，只是多一个");
eq(countOf(ROUTE_SRC, /if \(!isApiGraph\(graph\)\)/g, "analyze 守卫"), 1, "analyze 仍用同一个 isApiGraph 守卫（放宽一处，两处守卫同步）");
ok(ROUTE_SRC.includes("deriveSlots(graph, "), "route 仍从 lib/slots.js 的 deriveSlots 拿槽位（t29 不改这条路径，槽位仍只有一个咽喉）");
eq(countOf(INDEX_SRC, /opaqueNodesOf/g, "index.js 里 opaque 处理的引用"), 0, "index.js 一行没改也自动干净：目录段的槽位同样来自 extractPlaceholders 这一个咽喉，不需要第二份 opaque 处理");

/* ---------- §10 真 store：只派生期望，条目名一个都不钉（t52 重写） ---------- */
/* 原来这一段钉死两件事：「真 store 每一条都没有 opaque 节点」，以及一个具体的用户条目名。
   store 是用户面板的实时数据 —— 2026-11-25 09:29 用户在面板里把那条 Minimax 编辑图改名重存，
   同一条图里作者接的改写链照原样留着（四个节点在本机没装 ⇒ 四行 opaque），于是三条断言全红，
   而产品一处都没坏：按运行期真实顺序（t30 的 rewrite-bypass 排在 opaque-nodes 之前）跑，
   那条图的 dropped 与 blockers 都是空。0.6.2 起立的口径就是「实时 store 只断言自洽等式」
   （tests/verify-slots.mjs §5b 同一处置）。要把某张图的 opaque 形状钉死，那是 §1–§7 的
   tests/fixtures/unknown-node-minimax-edit.json 的活：33 个节点、四个 opaque id、五处依赖点逐个钉着。
   这一段只负责「对用户此刻的 store 也成立」，所以期望一律从当前条目现算。 */
const realStore = createWorkflowStore(join(ROOT, "store"), { log: quietLog });
const realMetas = realStore.list();
ok(realMetas.length >= 1, `真 store 读得出 ${realMetas.length} 个条目（用户增删改名只让这里的期望跟着动，不会让它红）`);
const realCatalog = workflowsCatalogSection(realStore, {});
for (const meta of realMetas) {
	const graph = realStore.graphOf(meta.name);
	eq(isApiGraph(graph), true, `真 store 条目 ${meta.name} 仍是合法 API 图（放宽的守卫不被后来的改动收紧）`);
	/* opaque 名单的定义就是「缺 class_type（或节点畸形）」，按定义现算一遍再比，一个不多一个不少。 */
	const byDefinition = Object.keys(graph).filter((id) => isOpaqueNode(graph[id])).sort();
	eqJson(opaqueNodesOf(graph).slice().sort(), byDefinition, `条目 ${meta.name} 的 opaque 名单等于「缺 class_type 的节点」这个定义本身（${byDefinition.length === 0 ? "空" : byDefinition.join(",")}）`);
	const rawRun = dropUnneededOpaqueNodes(clone(graph));
	ok((rawRun.dropped ?? []).every((id) => byDefinition.includes(id)), `条目 ${meta.name} 只可能剔掉 opaque 名单里的节点（不会误删本机已装好的节点）`);
	ok(Object.keys(graph).filter((id) => isDeliverySinkNode(graph[id])).every((id) => Object.hasOwn(rawRun.graph, id)), `条目 ${meta.name} 的交付出口一个都没被删（删出口＝承诺交付却没有产物）`);
	ok((rawRun.blockers ?? []).every((row) => byDefinition.includes(String(row.opaque))), `条目 ${meta.name} 报出的每个阻塞点都指向 opaque 名单里的产出（不冤枉已装节点）`);
	/* 运行期真实顺序：先旁路作者的改写链，再判 opaque —— 「原图有 opaque」不等于「这条跑不了」。 */
	const ordered = clone(graph);
	const chain = detectRewriteChain(ordered);
	if (chain.detected) materializeRewriteBypass(ordered);
	const orderedRun = dropUnneededOpaqueNodes(ordered);
	ok((orderedRun.blockers ?? []).length <= (rawRun.blockers ?? []).length, `条目 ${meta.name} 按真实顺序跑阻塞点不会变多（旁路正是为了让没装的改写节点不再挡路）`);
	if (byDefinition.length > 0 && (rawRun.blockers ?? []).length > 0 && chain.detected) {
		ok((orderedRun.blockers ?? []).length < (rawRun.blockers ?? []).length, `条目 ${meta.name} 有 opaque 且有改写链 ⇒ 旁路之后依赖点至少少一处（这就是 09:29 那条图在 0.6.5 仍能跑的原因）`);
		for (const target of chain.targets) {
			const wire = ordered[target.node]?.inputs?.[target.input];
			ok(!Array.isArray(wire) || !byDefinition.includes(String(wire[0])), `条目 ${meta.name} 的 #${target.node}.${target.input} 旁路后不再由 opaque 节点供值（prompt 决不许落在跑不了的节点上）`);
		}
		ok(chain.chain.every((id) => Object.hasOwn(graph, id)), `条目 ${meta.name} 的旁路链只引用图里存在的节点（不凭空造剪枝目标）`);
		ok(orderedRun.dropped.every((id) => opaqueNodesOf(ordered).includes(id)), `条目 ${meta.name} 旁路之后再判 opaque，剔掉的仍全是 opaque（两步不会互相伪造）`);
	}
	if (byDefinition.length === 0) {
		eqJson([rawRun.dropped, rawRun.blockers], [[], []], `条目 ${meta.name} 没有 opaque 节点 ⇒ 不剔不拦（0.6.1 能跑的图在 0.6.5 一模一样能跑）`);
		eq(JSON.stringify(rawRun.graph), JSON.stringify(graph), `条目 ${meta.name} 干净图逐字节不被碰（opaque 容忍不给已装条目带来任何改动）`);
	}
	/* 0.9.8 需求①：这里原来钉的是「判定 / store 记录 / 面板行 / comfy_inspect 行四处同判」。判定没了，改钉三处
	   都不带那个字段、目录段一处标记都不出；外加强制宽高绑定在这张真图上的可注入性（只落 edit、不落 opaque）。 */
	eq("mainImageSized" in storeRow(realStore, meta, {}), false, `条目 ${meta.name} 的面板行不带 mainImageSized 字段（识别撤销后契约行不再给）`);
	eq("mainImageSizeNote" in storeRow(realStore, meta, {}), false, `条目 ${meta.name} 的面板行不带 mainImageSizeNote 字段`);
	eq("mainImageSized" in inspectWorkflows(realStore, {}, { kind: meta.kind }).entries.find((row) => row.name === meta.name), false, `条目 ${meta.name} 的 comfy_inspect 行同样不带该字段（模型不会再读到它）`);
	const forced = requiredEditSizeBindings(graph, meta.kind, meta.bindings ?? []);
	ok(meta.kind === "edit" || forced.length === 0, `条目 ${meta.name} 非 edit 分类一律不注入强制宽高绑定（这张图给了 ${forced.length} 行）`);
	for (const row of forced) {
		ok(isOpaqueNode(graph[row.node]) === false, `条目 ${meta.name} 的注入行 #${row.node} 不是 opaque 节点（往跑不了的节点上写宽高＝假旋钮）`);
		ok(String(row.ph) === String(row.input).split(/[._]/).pop(), `条目 ${meta.name} 的注入行 ${row.node}.${row.input} 的 ph 与输入名尾段一致（${row.ph}）`);
	}
	ok(realCatalog.includes(meta.name), `目录段列得出条目 ${meta.name}（名字永不截断：t12 的预算只吃 slots）`);
}
eq(realCatalog.split(" [基于主图尺寸]").length - 1, 0, "目录段对真 store 全表零尺寸标记（旧套件钉的是标记数 == 判真条目数；识别撤掉之后这个数只能是 0）");
eq(realStore.list().length, realMetas.length, "list() 幂等：这一段全程只读，没有往用户的 store 里写任何东西");
/* 自钉：上次误报的根源是把用户条目名钉进断言，这一段以后也不许钉回来。 */
const SELF_SRC = readFileSync(join(import.meta.dirname, "verify-unknown-node-tolerance.mjs"), "utf8");
eq(countOf(SELF_SRC, /realStore\.graphOf\(/g, "真 store 只在循环里按 meta.name 读一次图"), 1, "全文只有一次真 store 读图，拿的是循环变量而不是写死的条目名");
const SELF_TAIL = sliceInner(SELF_SRC, "/* ---------- §10 真 store", "for (const dir of scratch)", "本节自己的源码");
ok(!SELF_TAIL.includes('graphOf("'), "本节里没有任何 graphOf( 带字面条目名（§7 那种临时 store 上的具名读图是自己的夹具，不算）");
/* 拼起来而不是写死：这条自钉自己不许成为那个名字的第二次出现。 */
ok(!SELF_SRC.includes("H3" + "--API"), "全文不再出现那个已被改名的用户条目名（钉名字＝把一次面板改名变成测试红）");

for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
if (failed > 0) {
	console.error(`verify-unknown-node-tolerance: ${failed}/${checks} 条断言失败`);
	process.exit(1);
}
console.log(`verify-unknown-node-tolerance: ${checks} checks passed`);
