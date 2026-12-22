/* verify-yaml-migration.mjs —— yaml→store 一次性迁移 + legacy 中文透传开关换算的离线套件。
 *
 * 重建说明 (t4): 原 tmp/verify-yaml-migration.mjs(6 断言) 被插件启动的 rmSync(TMP_ROOT) 洗掉
 * (index.js apply() → rmSync(TMP_ROOT))，按「测试一律放 tests/」的规矩重建，覆盖面不降。
 *
 * 语义背景（2026-11-18 用户决定）：cordis.patch.yml 里的 workflows: 列表是 dev 时代的逃生口，
 * store/index.json 从此是唯一注册表；启动时把列表里 store 还没有的条目一次性迁进 store，迁移条目
 * 继承 kind 内首位优先级 (kind内position+1)*ORDER_STEP，并拿到面板「分析」同款 autoBind 绑定。
 * 0.9.8 需求④ 改的是【谁去调它】：apply() 启动路径上那段调用整段删掉（用户删掉的 qwen2.1 / qwen2.1-edit
 * 每次启动都被重新灌回来），migrateYamlWorkflows 本身照旧导出、下面这些用例照旧【直接】单测它；
 * 新增的 §4 用真 apply() 钉「带 config.workflows 不再触发 store 写入」，并跑一份定点回退副本证明该断言不空。
 * 这套件用**真捆绑图**（workflows/*.json）跑假 yaml 列表，写盘全部落在 mkdtemp 的隔离副本上，
 * 绝不碰仓库 store/ 与用户的 settings.json。
 * 运行: node tests/verify-yaml-migration.mjs → 末行 ALL PASS
 */

import { copyFileSync, cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { DEFAULT_ORDER_BASE, ORDER_STEP, autoBind, createWorkflowStore } from "../lib/workflows.js";
import { migrateYamlWorkflows, seedZhMapFromLegacy } from "../lib/workflow-migrate.js";
import { pickWorkflow } from "../lib/pick.js";
import { ZH_MAP_KEY, createSettingsStore } from "../lib/settings.js";

const ROOT = join(import.meta.dirname, "..");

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
const silentLog = { warn: () => {}, info: () => {}, error: () => {} };

const tempDirs = [];
const mkTemp = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};
const storeDir = mkTemp("dsh-yaml-migrate-store-");
const settingsDir = mkTemp("dsh-yaml-migrate-settings-");

try {
	const store = createWorkflowStore(storeDir, { log: silentLog });
	// autoBind R3 only knows TextEncode*+inputs.prompt (lib/workflows.js:349-356) — a CLIPTextEncode/text
	// shape deliberately gets 0 bindings, so the inline fixture uses the shape the rule fires on.
	const inlineGraph = { 10: { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "inline.safetensors" } }, 11: { class_type: "TextEncodeZH", inputs: { prompt: "{{prompt}}" } } };
	const yamlEntries = [
		{ name: "qwen2.1", kind: "image", file: "workflows/qwen2.1-t2i.json" },
		{ name: "qwen2.1-edit", kind: "edit", file: "workflows/qwen-image-edit-multi.json", defaults: { steps: 25 } },
		{ name: "ghost", kind: "image", file: "workflows/definitely-missing-entry.json" },
		{ kind: "image", file: "workflows/qwen2.1-t2i.json" },
		{ name: "inline-one", kind: "image", json: JSON.stringify(inlineGraph) },
	];

	const results = migrateYamlWorkflows(store, yamlEntries, ROOT);
	const byName = new Map(results.map((row) => [row.name, row]));

	eqJson(results.map((row) => row.status), ["migrated", "migrated", "failed", "skipped", "migrated"], "五个假条目的结果形状：迁移 / 迁移 / 缺文件失败 / 无名跳过 / 内联迁移");

	const imageRow = byName.get("qwen2.1");
	eq(imageRow.order, 1 * ORDER_STEP, "迁移条目的 order=(kind内position+1)*ORDER_STEP（image 内第 1 位）");
	ok(imageRow.order < DEFAULT_ORDER_BASE, "迁移条目排在面板顶部（低于未迁移条目的 DEFAULT_ORDER_BASE 段位）");
	eq(imageRow.bindings >= 1, true, "真捆绑图 autoBind 出了至少一个绑定槽（迁移后模型能喂 prompt）");
	ok(store.get("qwen2.1").file.includes("image"), "迁移条目按 kind 落在对应目录（store 是唯一注册表）");

	const editRow = byName.get("qwen2.1-edit");
	eq(editRow.order, 1 * ORDER_STEP, "edit 的 position 是 kind 内计数（不与 image 抢位）");
	eq(store.get("qwen2.1-edit").defaults.steps, 25, "yaml 条目的 defaults 随迁（steps 预设不丢）");
	const editBindings = store.get("qwen2.1-edit").bindings;
	ok(editBindings.some((binding) => binding.input === "image" || String(binding.input).startsWith("image_name")), "edit 绑定里含 LoadImage 槽（input===\"image\" 或 image_name*）");
	eqJson(editBindings.map((binding) => binding.ph).includes("prompt"), true, "edit 也绑到 prompt 占位符");

	const ghostRow = byName.get("ghost");
	ok(ghostRow.reason.includes("ENOENT") || ghostRow.reason.includes("definitely-missing-entry.json"), "缺文件的条目 → failed 并带上原因（不是静默忽略）");
	ok(store.get("ghost") === null, "failed 的条目不会留下半条记录");

	const nameless = results.find((row) => row.name === "");
	eq(nameless.status, "skipped", "无名条目 → skipped");
	eq(nameless.reason, "nameless workflows[] entry", "无名条目的 reason 逐字（日志能看懂）");

	eq(byName.get("inline-one").status, "migrated", "内联 json 字符串条目也能迁（不必有文件）");
	eq(store.get("inline-one").bindings.some((binding) => binding.ph === "prompt"), true, "内联图的 {{prompt}} 被 autoBind 认出来");

	/* 幂等：第二次启动什么都不再写，order 也不重排 */
	const second = migrateYamlWorkflows(store, yamlEntries, ROOT);
	eqJson(second.map((row) => row.status), ["exists", "exists", "failed", "skipped", "exists"], "再跑一次：已迁条目全 exists；缺文件的仍然 failed（不会半路当自己存在）");
	eq(store.get("qwen2.1").order, 1 * ORDER_STEP, "二次启动不重排 order（用户手排的优先级不被迁移覆盖）");
	eq(store.list().length, 3, "store 里正好三条迁移条目（failed/skipped 不留垃圾）");

	eqJson(migrateYamlWorkflows(store, undefined, ROOT), [], "workflows 缺失（undefined）→ 空结果");
	eqJson(migrateYamlWorkflows(store, [], ROOT), [], "workflows 为空数组 → 空结果");
	eqJson(migrateYamlWorkflows(store, "nope", ROOT), [], "workflows 不是数组 → 空结果（不炸启动）");

	const oddStore = createWorkflowStore(mkTemp("dsh-yaml-migrate-odd-"), { log: silentLog });
	const oddRow = migrateYamlWorkflows(oddStore, [{ name: "weird-kind", kind: "not-a-kind", json: JSON.stringify(inlineGraph) }], ROOT)[0];
	eq(oddRow.kind, "image", "未知 kind 归到 image（不让脏配置炸掉迁移）");
	eq(oddRow.status, "migrated", "脏 kind 的条目照样迁进去（只是按 image 处理）");

	/* 迁移完条目真的可用：未点名也能选中（graph 可读、bindings 齐全） */
	const picked = pickWorkflow({}, "edit", "", "把这张图改成水彩风", store);
	eq(picked.name, "qwen2.1-edit", "迁移后的 edit 条目能被自动选中（迁移不是只写注册表，还得能跑）");
	ok(typeof picked.json === "string" && JSON.parse(picked.json) !== null, "pick 把 graph 内联带回（loadWorkflow 的 json-first 路径）");
	eq(picked.source, "store", "迁移条目在 pick 眼里就是 store 条目（yaml 层已不存在）");

	/* 同款 autoBind：面板「分析」用的规则与迁移一致 */
	const graphFromDisk = JSON.parse(readFileSync(join(ROOT, "workflows", "qwen-image-edit-multi.json"), "utf8"));
	eqJson(store.get("qwen2.1-edit").bindings.length, autoBind(graphFromDisk, "edit").length, "迁移用的 autoBind 与面板分析同款（同一函数，结果一致）");

	/* ---------------- seedZhMapFromLegacy：旧 kind 级开关换算成条目行 ------------- */
	const legacySettings = createSettingsStore(settingsDir, { log: silentLog });
	legacySettings.applyPatch(legacySettings.parsePatch({ imagePassthroughZh: true, videoPassthroughZh: true, editPassthroughZh: false }));
	const storeEntries = [{ name: "qwen2.1", kind: "image" }, { name: "qwen2.1-edit", kind: "edit" }, { name: "minimax-h3-video", kind: "video" }];
	const seeded = seedZhMapFromLegacy(legacySettings, storeEntries, { warn: () => {} });
	eqJson(seeded, { "qwen2.1": true, "minimax-h3-video": true }, "legacy image+video 开 → 只给这两个 kind 的条目写 true 行（edit 关着不写）");
	eqJson(legacySettings.resolvePassthroughZhMap(), { "qwen2.1": true, "minimax-h3-video": true }, "换算结果确实落盘（面板看到的是条目级整表）");
	eq(seedZhMapFromLegacy(legacySettings, storeEntries, { warn: () => {} }), null, "整表已非空 → 再跑返回 null（不覆盖用户后来的勾选）");
	eq(legacySettings.readStored()[ZH_MAP_KEY]["qwen2.1"], true, "换算写的是条目行，不是 legacy 键");

	const offSettings = createSettingsStore(mkTemp("dsh-zh-seed-off-"), { log: silentLog });
	eq(seedZhMapFromLegacy(offSettings, storeEntries, { warn: () => {} }), null, "legacy 全关 → 不写任何行（返回 null）");
	const mismatchSettings = createSettingsStore(mkTemp("dsh-zh-seed-mismatch-"), { log: silentLog });
	mismatchSettings.applyPatch(mismatchSettings.parsePatch({ ttsPassthroughZh: true }));
	eq(seedZhMapFromLegacy(mismatchSettings, storeEntries, { warn: () => {} }), null, "legacy 开着但那个 kind 没有条目 → 不写空表（返回 null）");
	let warned = "";
	const brokenSeed = seedZhMapFromLegacy({ resolvePassthroughZhMap: () => { throw new Error("storage unreadable"); }, resolvePassthroughZh: () => ({}) }, storeEntries, { warn: (message) => { warned = message; } });
	eq(brokenSeed, null, "换算过程抛错 → 只 warn，不炸启动（返回 null）");
	ok(warned.includes("中文透传旧开关换算失败"), "抛错时的 warn 文案给出可操作提示（面板里逐条目勾选即可）");

	/* ---------------- 0.9.8 需求④：apply() 启动时不再把 profile workflows 灌进 store ---------
	 * 根因（m00896 之后的实测）：apply() 里那段 `for (const row of migrateYamlWorkflows(wfStore,
	 * config.workflows ?? []))` 每次启动都把 cordis.patch.yml 里剩下的 qwen2.1 / qwen2.1-edit 重新
	 * 写回 store —— 用户在面板删掉，下次启动又复活（实测 store/image/qwen2.1.json 09:21 又出现）。
	 * 上面那些用例继续【直接】单测 migrateYamlWorkflows 本身（函数保留、导出不删），这一节钉的是
	 * 【启动路径不再调它】。做法同 tests/verify-0.9.6-inpaint-tool.mjs §0/§3：把 index.js + package.json
	 * + lib/ + client/ 复制进仓库内的副本包（副本必须在仓库里，ESM 才能沿父目录解到
	 * node_modules/@deepseek-ai/schemastery），把 DSH_COMFYUI_DATA_DIR 指到 mkdtemp 的隔离数据目录，
	 * 然后真跑 mod.apply(ctx, { workflows: [...] })。副本包落在 .t098-scratch/，用后即删，绝不碰仓库 store/。 */
	const scratch = join(ROOT, ".t098-scratch");
	mkdirSync(scratch, { recursive: true });
	const bundle = join(scratch, `bundle-${process.pid}-${Date.now().toString(36)}`);
	mkdirSync(bundle, { recursive: true });
	try {
		copyFileSync(join(ROOT, "index.js"), join(bundle, "index.js"));
		copyFileSync(join(ROOT, "package.json"), join(bundle, "package.json"));
		cpSync(join(ROOT, "lib"), join(bundle, "lib"), { recursive: true });
		cpSync(join(ROOT, "client"), join(bundle, "client"), { recursive: true });
		ok("§4 副本包解得到 @deepseek-ai/schemastery（副本在仓库内，沿父目录向上找）", existsSync(join(ROOT, "node_modules", "@deepseek-ai", "schemastery", "lib", "index.mjs")));
		ok("§4 副本包带齐 lib/ 与 lib/routes/（apply() 会 import 它们）", existsSync(join(bundle, "lib", "routes", "workflows.js")) && existsSync(join(bundle, "lib", "runtime.js")));

		/* 静态：启动路径上不再有调用点（注释里提到函数名可以，调用语法不行）。 */
		const indexSrc = readFileSync(join(ROOT, "index.js"), "utf8");
		eq(indexSrc.split("migrateYamlWorkflows(").length - 1, 0, "index.js 里没有任何 migrateYamlWorkflows( 调用（0.9.8 需求④）");
		ok(!/for \(const row of migrateYamlWorkflows/.test(indexSrc), "apply() 里那段启动迁移循环已删除");

		const quiet = { log: () => {}, warn: () => {}, info: () => {}, error: () => {}, debug: () => {} };
		const fakeHost = () => {
			const registered = [];
			return {
				ctx: { logger: quiet, tools: { guard: (fn) => registered.push(fn), register: (tool) => registered.push(tool) }, on: () => {}, inject: () => {}, effect: (fn) => fn() },
				registered,
			};
		};
		const dataDir = mkTemp("dsh-098-apply-data-");
		process.env.DSH_COMFYUI_DATA_DIR = dataDir;
		const { storeDirFor } = await import(pathToFileURL(join(bundle, "lib", "data-dir.js")).href);
		const storeRoot = storeDirFor(dataDir);
		const profileEntries = [{ name: "qwen2.1", kind: "image", json: JSON.stringify(inlineGraph) }, { name: "qwen2.1-edit", kind: "edit", json: JSON.stringify(inlineGraph) }];

		const mod = await import(pathToFileURL(join(bundle, "index.js")).href);
		const host = fakeHost();
		mod.apply(host.ctx, { workflows: profileEntries });
		const afterStore = createWorkflowStore(storeRoot, { log: silentLog });
		eq(afterStore.list().filter((row) => row && (row.name === "qwen2.1" || row.name === "qwen2.1-edit")).length, 0, "apply(ctx, {workflows:[qwen2.1, qwen2.1-edit]}) 之后 store 里【没有】这两条（启动不再自动迁移）");
		eq(existsSync(join(storeRoot, "image", "qwen2.1.json")) || existsSync(join(storeRoot, "edit", "qwen2.1-edit.json")), false, "对应条目文件也没被写出来（不是只藏进 index.json）");
		ok(host.registered.some((t) => t && t.name === "comfy_edit"), "同一次 apply() 照常注册出工具（迁移停掉不影响装配）");

		/* 定点回退：把删掉的那段塞回副本（两处替换，命中数钉死），同一次 apply() 就必须【会】写出条目
		 * —— 证明上面那两条断言不是空跑（副本包里的 index.js 被改，仓库那份一个字没动）。 */
		const patchedSrc = readFileSync(join(bundle, "index.js"), "utf8")
			.replace('import { seedZhMapFromLegacy } from "./lib/workflow-migrate.js";', 'import { migrateYamlWorkflows, seedZhMapFromLegacy } from "./lib/workflow-migrate.js";')
			.replace("setWorkflowStore(wfStore);", "setWorkflowStore(wfStore);\n\t\tfor (const row of migrateYamlWorkflows(wfStore, config.workflows ?? [])) ctx.logger?.info?.(`migrated yaml workflow ${row.name} (${row.status})`);");
		ok(patchedSrc.includes('import { migrateYamlWorkflows, seedZhMapFromLegacy } from "./lib/workflow-migrate.js";'), "定点回退第一处命中：启动迁移的 import 又接回来了");
		ok(patchedSrc.includes("for (const row of migrateYamlWorkflows(wfStore, config.workflows ?? []))"), "定点回退第二处命中：apply() 里那段循环回来了（锚点 setWorkflowStore(wfStore); 还在）");
		writeFileSync(join(bundle, "index-legacy-startup.mjs"), patchedSrc);
		const legacyDataDir = mkTemp("dsh-098-legacy-data-");
		process.env.DSH_COMFYUI_DATA_DIR = legacyDataDir;
		const legacyMod = await import(pathToFileURL(join(bundle, "index-legacy-startup.mjs")).href);
		legacyMod.apply(fakeHost().ctx, { workflows: profileEntries });
		const legacyStore = createWorkflowStore(storeDirFor(legacyDataDir), { log: silentLog });
		eq(legacyStore.list().filter((row) => row && row.name === "qwen2.1").length, 1, "回退副本同样跑 apply()：qwen2.1【被写进】store（旧行为可复现 ⇒ 上面那两条断言有效）");

		console.log(`verify-yaml-migration: ${assertions} assertions, ${failed} failed`);
		if (failed > 0) process.exit(1);
		console.log("ALL PASS — yaml→store 一次性迁移 + legacy 中文透传换算 + 0.9.8 需求④（启动不再自动迁移）");
	} finally {
		delete process.env.DSH_COMFYUI_DATA_DIR;
		rmSync(bundle, { recursive: true, force: true });
		rmSync(scratch, { recursive: true, force: true });
	}

} finally {
	// every mkTemp() dir goes, not just the two named ones
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
}
