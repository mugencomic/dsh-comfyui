#!/usr/bin/env node
/* verify-0.9.11-quality-scope — 质量词按条目门控（0.9.11 复测轮 t9；用户在 0.9.10 验收后复测里确认的方案）
   病灶（用户原话大意）：comfy_generate / comfy_edit / comfy_inpaint 三处 prompt 描述里写着
   「flux 家族要带常见质量词，如 masterpiece、high quality」，而本机 store 里那些条目（minimax-h3 / qwen /
   krea2）都不是 flux —— 于是模型被要求往不吃这一套的模型提示词里塞质量词。
   修法：质量词那句话只活在 comfy_inspect 的目录里，按【条目】下发（promptQualityNote），
   门 = family === "flux"（复用 storeRow 那枚与面板/选型同源的 family）× kind ∈ image/edit/inpaint；
   三个 prompt 描述换成一句「按条目看 promptQualityNote」的指针；扩图/视频/TTS/高清放大四块不带这句。
   这一枚套件钉四件事：
     A 门函数的家族矩阵 + kind 边界 + 大小写 / 缺值口径（不放行一律 null，不猜）；
     B 真 store + 真 inspectWorkflows：flux 的 image/edit/inpaint 带字段、flux 的其它 kind 不带、
       非 flux 一律不带、复合名 flux-krea-distill 归 krea2 ⇒ 不带（门跟 family 走，不跟名字里的字样走）；
     C 模型【实际看到的目录文本】：flux 条目那一行下面多一行 ↳ 质量词句，非 flux 条目一个字符都不多，
       条目行本体逐字节不变（★ / kind / family / tags / slots / skill= / defaults 都在原位）；
     D 不自动改写用户 prompt：applyBindings 把用户原文一字不改写进图，质量词不渗进任何参数；
       index.js 里 0 次引用那句质量词句（它只在 lib/inspect.js 一份）。
   与 tests/verify-description-regression-pins.mjs 的分工：那枚钉「静态描述里不再有质量词 + 指针句位置」
   （⑫⑬），这一枚钉「门 + 渲染文本 + 不改写 prompt」的行为面；夹具名字有意不同名，免得两套互相耦合。 */
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const INSPECT = await import("../lib/inspect.js");
const { inspectWorkflows, promptQualityNoteOf, PROMPT_QUALITY_NOTE, PROMPT_QUALITY_FAMILIES, PROMPT_QUALITY_KINDS } = INSPECT;
const { inspectEntryRenderLine, inspectEntryRenderText } = await import("../index.js");
const { createWorkflowStore } = await import("../lib/workflows.js");
const { applyBindings } = await import("../lib/workflows.js");
const IDX_SRC = readFileSync(join(ROOT, "index.js"), "utf8");
const INSPECT_SRC = readFileSync(join(ROOT, "lib", "inspect.js"), "utf8");

let checks = 0;
let failed = 0;
function ok(cond, label) {
	checks++;
	if (cond) return;
	failed++;
	console.error(`FAIL: ${label}`);
}
function eq(actual, expected, label) {
	checks++;
	if (JSON.stringify(actual) === JSON.stringify(expected)) return;
	failed++;
	console.error(`FAIL: ${label} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
}
function countOf(haystack, needle) {
	return haystack.split(needle).length - 1;
}

/* ---------------------------------------------------------------- A 门函数 */
{
	eq([...PROMPT_QUALITY_FAMILIES], ["flux"], "A 门只放行 flux 一族（要扩家族得显式改这张表，不是到处加 if）");
	eq([...PROMPT_QUALITY_KINDS], ["image", "edit", "inpaint"], "A kind 边界就是 image/edit/inpaint（扩图/视频/语音/高清放大不进表）");
	// 家族矩阵：flux 放行，其余一律 null。名单取本机 store 里真实出现过的家族名 + 几个常见名。
	/* 表里只有 "flux" 一枚：flux2 / kontext 这些【别名】是 lib/families.js 归族时吃的，门自己不再认第二套
	   名字 —— 否则「谁吃质量词」就有两处口径，面板上的 family 与门的判断会分叉。 */
	for (const family of ["flux", "flux2", "kontext", "flux.1", "flux-dev", "FLUX krea"]) {
		const want = family === "flux";
		eq(promptQualityNoteOf(family, "image") !== null, want, `A family=${JSON.stringify(family)} × image ⇒ ${want ? "放行" : "不放行"}`);
	}
	for (const family of ["minimax-h3", "qwen", "krea2", "ideogram", "sdxl", "sd3", "sdxl-refiner", "join", "join-gguf", "censor-repair", "multi-image", "any", "unknown", "", "   ", " Flux ", "FLUX"]) {
		const want = family.trim().toLowerCase() === "flux";
		for (const kind of ["image", "edit", "inpaint"]) {
			eq(promptQualityNoteOf(family, kind) !== null, want, `A family=${JSON.stringify(family)} × ${kind} ⇒ ${want ? "放行" : "不放行"}`);
		}
	}
	// 同一条 flux 放行时，形 kind 边界与 kind 缺失口径。
	for (const kind of [...PROMPT_QUALITY_KINDS, "IMAGE", " Inpaint "]) {
		eq(promptQualityNoteOf("flux", kind) !== null, true, `A flux × ${JSON.stringify(kind)} 放行（kind 也做 trim + 大小写不敏感）`);
	}
	for (const kind of ["outpaint", "video", "tts", "upscale", "", undefined, null, 0, {}]) {
		eq(promptQualityNoteOf("flux", kind), null, `A flux × ${JSON.stringify(kind) ?? String(kind)} 不放行（扩图按「外扩那块该出现什么」写、视频/TTS/高清放大用户点名排除）`);
	}
	for (const family of [undefined, null, 0, {}, [], "fluxx", "flux.1", "flux dev", "krea2-flux"]) {
		eq(promptQualityNoteOf(family, "image"), null, `A family=${JSON.stringify(family) ?? String(family)} 不放行（缺值 / 近似名都不猜）`);
	}
	// 文案本体：只有一份、说清「按条目」、并明确禁止对别的家族自己加。
	ok(typeof PROMPT_QUALITY_NOTE === "string" && PROMPT_QUALITY_NOTE.includes("masterpiece、high quality"), "A 质量词句就是 masterpiece、high quality 那一套");
	ok(PROMPT_QUALITY_NOTE.includes("只对【本条目】生效"), "A 那句话自己写明只对【本条目】生效（不是全局规则）");
	ok(PROMPT_QUALITY_NOTE.includes("minimax-h3") && PROMPT_QUALITY_NOTE.includes("qwen") && PROMPT_QUALITY_NOTE.includes("krea2"), "A 那句话点名本机真实存在的非 flux 家族，模型不会把它们当「别的某家族」");
	eq(promptQualityNoteOf("flux", "image"), promptQualityNoteOf("flux", "edit"), "A 放行的条目拿到的是同一句（出处单一，不是各处各写一份）");
	ok(countOf(INSPECT_SRC, "masterpiece、high quality") === 1, `A 整份 lib/inspect.js 里质量词句只出现 1 次 —— 实得 ${countOf(INSPECT_SRC, "masterpiece、high quality")}`);
	ok(countOf(IDX_SRC, "masterpiece") === 0 && countOf(IDX_SRC, "high quality") === 0, "A index.js 里 0 处质量词（静态描述不要求、也不自动注入）");
	ok(countOf(IDX_SRC, "PROMPT_QUALITY_NOTE") === 0, "A index.js 连那句常量都不引用 ⇒ 生成路径没有任何地方能把质量词塞进 prompt");
}

/* ---------------------------------------------------------------- B 条目正负例 */
{
	const dir = mkdtempSync(join(tmpdir(), "dsh-0911-quality-entry-"));
	const store = createWorkflowStore(dir, { log: { warn() {}, log() {} } });
	const fluxGraph = { "11": { class_type: "BasicSDXSLoraLoader", inputs: { lora_name: "flux.safetensors", strength: 1 } }, "12": { class_type: "FluxPipeline", inputs: { prompt: "{{prompt}}" } } };
	const fluxBindings = [{ node: "12", input: "prompt", ph: "prompt" }];
	const entries = [
		["flux-t2i-main", "image", true, "flux 文生图：应当带质量词句"],
		["flux-edit-kontext", "edit", true, "flux 编辑：应当带质量词句"],
		["flux-inpaint-local", "inpaint", true, "flux 局部重绘：应当带质量词句"],
		["flux-hd-upscale", "upscale", false, "flux 高清放大：用户点名排除"],
		["flux-clip-video", "video", false, "flux 生视频：用户点名排除"],
		["flux-voice-tts", "tts", false, "flux 语音：用户点名排除"],
		["flux-wide-outpaint", "outpaint", false, "flux 扩图：扩图另有自己的「画面内容」口径，不叠质量词"],
		["flux-krea-distill-mix", "image", false, "名字里有 flux 但归族是 krea2 ⇒ 门跟 family 走"],
		["qwen-image-edit-home", "edit", false, "本机复测现场：qwen 编辑条目曾被要求塞质量词"],
		["minimax-h3-image-home", "edit", false, "本机复测现场：minimax-h3 编辑条目"],
		["krea2-nvfp4-home", "image", false, "krea2 出图条目"],
	];
	const ttsGraph = { "21": { class_type: "TTSDisableChatML", inputs: { text: "{{prompt}}" } } };
	const ttsBindings = [{ node: "21", input: "text", ph: "prompt" }];
	const videoGraph = { "31": { class_type: "WanVideoTextEncode", inputs: { text: "{{prompt}}" } } };
	const videoBindings = [{ node: "31", input: "text", ph: "prompt" }];
	for (const [name, kind] of entries) {
		const shape = kind === "tts" ? [ttsGraph, ttsBindings] : (kind === "video" ? [videoGraph, videoBindings] : [fluxGraph, fluxBindings]);
		store.save({
			name,
			kind,
			graph: shape[0],
			bindings: shape[1],
			defaults: {},
			tags: [],
			order: 500,
		});
	}
	const rows = inspectWorkflows(store, {}, {}).entries;
	eq(rows.length, entries.length, "B 夹具条目全部被 comfy_inspect 看见");
	const rowOf = (name) => rows.find((row) => row.name === name) ?? null;
	eq(rowOf("flux-krea-distill-mix").family, "krea2", "B 复合名 flux-krea-distill-mix 归 krea2（lib/families.js 的规则；名字里的字样不算数）");
	eq(rowOf("flux-t2i-main").family, "flux", "B 真 flux 条目归族 flux（门读的就是这枚与面板/选型同源的 family）");
	for (const [name, kind, want, why] of entries) {
		const row = rowOf(name);
		const has = Object.prototype.hasOwnProperty.call(row, "promptQualityNote");
		eq(has, want, `B ${name}（kind=${kind}, family=${row.family}）${want ? "带" : "不带"} promptQualityNote —— ${why}`);
		if (want) eq(row.promptQualityNote, PROMPT_QUALITY_NOTE, `B ${name} 的质量词句就是 lib/inspect.js 那一份`);
		else eq("promptQualityNote" in row, false, `B ${name} 连【键】都不出现（条件展开，不写成 promptQualityNote: null 让模型多猜一层）`);
	}
	// 条目其它字段不受影响（门只加一枚字段，不动 family/kind/defaults 的既有口径）。
	const fluxRow = rowOf("flux-t2i-main");
	eq([fluxRow.name, fluxRow.kind, fluxRow.family, fluxRow.order], ["flux-t2i-main", "image", "flux", 500], "B 加了质量词字段没动条目自己的 name/kind/family/order");
	eq(fluxRow.slots, "prompt", "B flux 条目的 slots 照旧是 prompt（占位符照常可见，质量词不占位、不改 slots/slotNames）");
	eq(fluxRow.slotNames, ["prompt"], "B slotNames 也不受门影响");
	// 不带门的那一条：载荷里的键【顺序】都不该多出 promptQualityNote（无该字段的条目与 0.9.10 逐字节一致）。
	eq(Object.keys(rowOf("qwen-image-edit-home")).includes("promptQualityNote"), false, "B 非 flux 条目连键都不出现 ⇒ 载荷形状不变（既有 needle 钉不受影响）");
	// 目录 doc 把这条条件字段讲清楚，模型读到列表时不会把「有时有」当噪声。
	const docLine = countOf(INSPECT_SRC, 'promptQualityNoteOf: only a family "flux" entry of kind image/edit/inpaint carries it');
	ok(docLine >= 1, `B lib/inspect.js 的 doc 列表点名「promptQualityNoteOf: only a family "flux" entry of kind image/edit/inpaint carries it」—— 实得 ${docLine} 处`);
}

/* ---------------------------------------------------------------- C 模型实际看到的目录文本 */
{
	// 形状照实测的 inspect 载荷：slots 是逗号串（不是数组），slotNames 才是数组。
	const fluxRow = { name: "flux-t2i-main", kind: "image", family: "flux", order: 10, tags: [], slots: "prompt", slotNames: ["prompt"], defaults: { seed: 42 }, settingsEffective: { mp: 1, count: 1, source: "global" } };
	const qwenRow = { name: "image_qwen_image_2_1_turbo_t2i_home", kind: "image", family: "qwen", order: 30, tags: ["zh"], slots: "prompt", slotNames: ["prompt"], defaults: { prompt: "a cat", seed: 7 } };
	for (const row of [fluxRow, qwenRow]) {
		const line = inspectEntryRenderLine(row);
		ok(line.startsWith(`  "${row.name}"`), `C 未加星的条目行仍以「两空格 + 引号名」开头，格式与 0.9.10 一致（${row.name}）`);
		ok(line.includes(`(kind=${row.kind}, family=${row.family}, order=${row.order})`), `C 条目行里 kind/family/order 原位不动（${row.name}）`);
		ok(line.includes(`slots=${row.slots}`), `C 条目行末尾的 slots 原位不动（${row.name}）`);
		ok(!line.includes("masterpiece"), `C 条目【行本体】里没有质量词（${row.name}）`);
		ok(!line.includes("↳"), `C 条目【行本体】里没有 ↳ 续行标记（${row.name}）`);
	}
	const fluxText = inspectEntryRenderText({ ...fluxRow, promptQualityNote: PROMPT_QUALITY_NOTE });
	const qwenText = inspectEntryRenderText(qwenRow);
	eq(fluxText, `${inspectEntryRenderLine(fluxRow)}\n   ↳ ${PROMPT_QUALITY_NOTE}`, "C flux 条目 = 条目行 + 缩进续行带那一句（模型读目录时看到的形态）");
	eq(qwenText, inspectEntryRenderLine(qwenRow), "C 非 flux 条目 = 条目行，一个字符都不多");
	eq(countOf(fluxText, "masterpiece、high quality"), 1, "C flux 条目的渲染文本里质量词恰好一次（不重复）");
	eq(countOf(qwenText, "masterpiece"), 0, "C qwen 条目的渲染文本里 0 处质量词");
	// 门没放行的条目即便被人手工塞了字段，渲染也不给第二处（字段是唯一入口，门在上一道）
	eq(countOf(inspectEntryRenderText(qwenRow), "\n"), 0, "C 不带字段 ⇒ 渲染文本没有续行换行");
	ok(countOf(IDX_SRC, "inspectEntryRenderText(row, stars)") === 1, "C index.js 的 comfy_inspect render 走的就是这枚助手（恰好 1 处接线）");
	ok(countOf(IDX_SRC, "export function inspectEntryRenderLine") === 1, "C 条目行助手只有一处定义（渲染接线不复制那 1020 字符的模板行）");
	ok(countOf(IDX_SRC, "inspectEntryRenderLine(row, stars)") === 1, `C 助手本体只被 renderText 调一次（别处不再手写条目行；定义行带默认参数不计）—— 实得 ${countOf(IDX_SRC, "inspectEntryRenderLine(row, stars)")}`);
	ok(IDX_SRC.includes(String.raw`\n   ↳ `), "C 续行标记在 index.js 里可读（换行 + 三空格缩进 + ↳，一眼能看出挂在条目行下面）");
	// 0.9.7 的 skill 子串钉（tests/verify-skill-link.mjs:63）搬动条目行后仍在原位。
	ok(IDX_SRC.includes("` skill=${row.skillPath}`"), "C 搬动条目行没丢掉 0.9.7 的 skill= 子串（verify-skill-link 钉的就是这一枚）");
	eq(countOf(IDX_SRC, "   ↳"), 1, `C index.js 里 ↳ 续行只有一处（质量词句一处，别处没有第二处）—— 实得 ${countOf(IDX_SRC, "   ↳")}`);
	/* 位置钉（本轮实测踩过）：tests/verify-rebuilt-taskc-index.mjs:118 用**位置性**锚点对
	   `? "★" : "` → `" }${index` 从 index.js 切「常驻目录段」的行首标记形态。comfy_inspect 的条目行里
	   也有同一枚 `? "★" : "`，一旦它排在 renderCatalogSection 之前，那枚锚点就会先命中 comfy_inspect 的行，
	   那条套件立刻以「非首位条目占位空格 / 第 2 位按 order 是 alpha」这种【看起来无关】的方式红。
	   ⇒ 这里把「目录段那一处必须在前」钉死，并把「全档案恰好两处」钉住（别再有第三处蹭锚点）。 */
	const STAR_ANCHOR = '? "★" : "';
	eq(countOf(IDX_SRC, STAR_ANCHOR), 4, "C index.js 里 ★ 三元共 4 处：目录段 1 + comfy_inspect 条目行 1 + 助手 doc 注释里【引用】它 2 处 —— 注释也数，所以关键不是总数，是第一枚落在谁身上（下一条钉）");
	const CAT_BODY_START = IDX_SRC.indexOf("function renderCatalogSection(");
	const CAT_BODY_END = IDX_SRC.indexOf("function catalogBlockKey(");
	const firstStar = IDX_SRC.indexOf(STAR_ANCHOR);
	ok(CAT_BODY_START > 0 && CAT_BODY_END > CAT_BODY_START, "C 切片自证：renderCatalogSection 与 catalogBlockKey 都在，目录体切得出");
	ok(firstStar > CAT_BODY_START && firstStar < CAT_BODY_END, "C 第一枚 ★ 三元落在 renderCatalogSection 体内 —— taskc 那条位置性锚点（:118）因此仍命中目录行，不会被 comfy_inspect 的行或注释抢走");
	ok(firstStar < IDX_SRC.indexOf("export function inspectEntryRenderLine"), "C 目录段那处 ★ 排在 comfy_inspect 条目行助手【之前】（搬动这两枚助手时不要搬到 renderCatalogSection 前面）");
	ok(IDX_SRC.indexOf("export function renderCatalogSection(") < IDX_SRC.indexOf("export function inspectEntryRenderLine"), "C comfy_inspect 的条目行助手定义在 renderCatalogSection 之后（上面那条顺序钉的可读版本）");
}

/* ---------------------------------------------------------------- D 不自动改写用户 prompt */
{
	// 真注入路径：flux 条目 + 用户原文 → 提交图里的 prompt 必须一字不改。
	const graph = { "12": { class_type: "FluxPipeline", inputs: { prompt: "{{prompt}}" } } };
	const bindings = [{ node: "12", input: "prompt", ph: "prompt" }];
	for (const userPrompt of ["a watercolour fox reading a book", "masterpiece, best quality, a fox", "一只水彩狐狸", "   ", "no quality words here, please don't add any"]) {
		applyBindings(graph, bindings, { prompt: userPrompt });
		eq(graph["12"].inputs.prompt, userPrompt, `D 用户提示词原样进图（长度 ${userPrompt.length}）：插件不追加质量词、不做改写`);
	}
	// 目录里那句质量词不会渗进任何参数或图（inspect 载荷之外没有它）。
	const dir = mkdtempSync(join(tmpdir(), "dsh-0911-quality-nolink-"));
	const store = createWorkflowStore(dir, { log: { warn() {}, log() {} } });
	store.save({ name: "flux-t2i-main", kind: "image", graph: { "12": { class_type: "FluxPipeline", inputs: { prompt: "{{prompt}}" } } }, bindings: [{ node: "12", input: "prompt", ph: "prompt" }], defaults: { seed: 3 }, tags: [], order: 10 });
	const payload = inspectWorkflows(store, {}, {});
	const injected = {};
	applyBindings({ "12": { class_type: "FluxPipeline", inputs: { prompt: "{{prompt}}" } } }, [{ node: "12", input: "prompt", ph: "prompt" }], { prompt: "a fox" });
	injected.graph = { "12": { class_type: "FluxPipeline", inputs: { prompt: "{{prompt}}" } } };
	applyBindings(injected.graph, [{ node: "12", input: "prompt", ph: "prompt" }], { prompt: "a fox" });
	ok(JSON.stringify(payload).includes("masterpiece"), "D 目录载荷【里】有那句（它是给模型看的建议）");
	ok(!JSON.stringify(injected).includes("masterpiece"), "D 提交图里没有质量词：目录里的建议不自动变成注入");
	eq(injected.graph["12"].inputs.prompt, "a fox", "D 提交体 = 用户原文（这是「别自动改写 prompt」那条裁定的行为钉）");
	// 三个 prompt 描述只剩指针句，且指针句在 description 里（不是散在代码里）。
	const POINTER = "质量词这类按模型家族才不同的东西不在这里写死";
	const pointerLines = IDX_SRC.split("\n").filter((line) => line.includes(POINTER));
	eq(pointerLines.length, 3, "D 指针句恰好 3 处（generate/edit/inpaint）");
	for (const [i, line] of pointerLines.entries()) {
		ok(line.includes("description:") && line.includes("promptQualityNote"), `D 第 ${i + 1} 句指针在某个工具的 description 字符串里、且点名 promptQualityNote`);
	}
	ok(countOf(IDX_SRC, "【0.9.11 质量词门控】") === 3, `D 三处指针各带一枚本轮标记 —— 实得 ${countOf(IDX_SRC, "【0.9.11 质量词门控】")}`);
	for (const tool of ["comfy_generate", "comfy_edit", "comfy_inpaint"]) {
		ok(countOf(IDX_SRC, `name: "${tool}",`) === 1, `D index.js 里 ${tool} 注册点唯一`);
	}
}

console.log(`verify-0.9.11-quality-scope: ${checks} 项检查，失败 ${failed} 项`);
process.exit(failed > 0 ? 1 : 0);
