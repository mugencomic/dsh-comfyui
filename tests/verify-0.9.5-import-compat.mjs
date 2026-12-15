/*
 * 0.9.5 #19 兼容复核（t12）：设置文件迁出安装包之后，「导出 / 导入」这条用户功能在
 * 【迁移后的真实数据目录布局】上仍然端到端可用。
 *
 * 为什么单开这一套：既有的三套（verify-settings-export-import.mjs / verify-export-package.mjs /
 * verify-client-settings-io.mjs）全都把 store 直接建在临时「包目录」上，跑的是 #19 之前的形状；
 * 数据目录上线后，链路是「bundle → migrateFromBundle → dataDir → createSettingsStore(dataDir)
 * + storeDirFor(dataDir) → routes」，这条链没有任何一条断言走过。这里补的就是这条链，
 * 全程离线、零网络、只写 os.tmpdir()，不碰仓库里的 settings.json 与 store/。
 *
 * 覆盖点（与任务契约的六条一一对应，台账里给「覆盖点 → 断言」对照表）：
 *   §M 迁移后的真实布局：migrateFromBundle 把 bundle 里的 settings.json + store/** 搬到 dataDir，
 *      createSettingsStore(dataDir).filePath 落在 dataDir，路由侧从 settings.filePath 反推的 store
 *      目录 = dataDir/store。
 *   §P 路由读的到底是哪一份 store（两面反证）：只在 dataDir/store 里多一个技能/工作流 ⇒ 导出包里必须见得到；
 *      只在 bundle/store 里多一个 ⇒ 导出包里必须见不到。这一条才是「迁出去以后不再读包内」的硬证。
 *   §R 导出→导入端到端往返：A（已迁移的数据目录）导 zip ⇒ 导进 B（另一份空数据目录）⇒ 设置（含
 *      imageTimeoutMin/videoTimeoutMin 两枚新键）、工作流图、技能正文都落在 B 的 dataDir 里。
 *   §L 旧包兼容：0.8.6 那种只带 settings + skills 的 json 包，在新的数据目录上仍然 200，
 *      未知键 skipped 并点名、技能落 dataDir/store/skills；含 LEGACY timeoutMs 的包按显式覆盖写入、不崩。
 *   §N 新键往返与非法值：两枚新键进包、导入后 readStored 回值；imageTimeoutMin:0 / videoTimeoutMin:601
 *      ⇒ 整包 400 且【什么都没落盘】。
 *   §G 不重迁：数据目录里已有迁移标记时，再调 migrateFromBundle 不重拷（迁移后用户在数据目录里改过的东西
 *      不会被包内旧副本盖掉）。
 *
 * 运行: node tests/verify-0.9.5-import-compat.mjs → 末行 ALL PASS。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { ROUTE_BASE } from "../lib/http.js";
import { createSettingsStore } from "../lib/settings.js";
import { createWorkflowStore } from "../lib/workflows.js";
import { registerSettingsRoutes } from "../lib/routes/settings.js";
import { PACKAGE_MANIFEST_NAME, classifyPackageEntry, zipRead, zipWrite } from "../lib/export-package.js";
import {
	MIGRATABLE_ITEMS,
	MIGRATION_MARKER_FILE,
	dataDirOfSettings,
	ensureDataDir,
	migrateFromBundle,
	readMigrationRecord,
	settingsFileFor,
	storeDirFor,
} from "../lib/data-dir.js";

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL ${assertions}: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(
	Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected),
	`${what}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`,
);
const includes = (haystack, needle, what) => ok(
	String(haystack).includes(needle),
	`${what}（缺 ${JSON.stringify(needle)}，实际 ${JSON.stringify(String(haystack)).slice(0, 260)}）`,
);
const has = (list, needle, what) => ok(Array.isArray(list) && list.includes(needle), `${what}（实际 ${JSON.stringify(list)}）`);

const quietLog = { warn() {}, log() {}, error() {}, info() {} };
const SCRATCH = [];
const scratch = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), `verify-095-compat-${prefix}-`));
	SCRATCH.push(dir);
	return dir;
};
const readText = (file) => (existsSync(file) ? readFileSync(file, "utf8") : null);
const readJson = (file) => {
	const raw = readText(file);
	if (raw === null) return null;
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
};
const treeOf = (dir) => {
	const out = [];
	const walk = (at, rel) => {
		for (const row of readdirSync(at, { withFileTypes: true })) {
			const next = join(at, row.name);
			const nextRel = rel === "" ? row.name : `${rel}/${row.name}`;
			if (row.isDirectory()) walk(next, nextRel);
			else out.push(nextRel);
		}
	};
	if (!existsSync(dir)) return out;
	walk(dir, "");
	return out.sort();
};

/* ---------- 假 webServer / req / res（照既有两套的形状，Buffer 响应体要留着） ---------- */
const routesOf = (settings, config = {}) => {
	const routes = new Map();
	registerSettingsRoutes(
		{ effect: (fn) => { fn(); } },
		{ register: (r) => routes.set(`${r.kind} ${r.path}`, r) },
		config,
		settings,
	);
	return routes;
};
const fakeRes = () => {
	const res = {
		statusCode: 0,
		headers: {},
		text: "",
		bytes: null,
		body: null,
		headersSent: false,
		writableEnded: false,
		writeHead(status, headers = {}) {
			res.statusCode = status;
			res.headers = headers;
			res.headersSent = true;
			return res;
		},
		end(chunk) {
			if (typeof chunk === "string") {
				res.text = chunk;
				res.bytes = Buffer.from(chunk, "utf8");
			} else if (Buffer.isBuffer(chunk)) {
				res.bytes = Buffer.from(chunk);
				res.text = "";
			}
			try {
				res.body = JSON.parse(res.text === "" ? (res.bytes ?? Buffer.alloc(0)).toString("utf8") : res.text);
			} catch {
				res.body = null;
			}
			res.writableEnded = true;
			return res;
		},
		destroy() { return res; },
		on() { return res; },
		once() { return res; },
	};
	return res;
};
const reqOf = (method, path, body, headers = { "content-type": "application/json" }) => {
	const payload = body === undefined
		? Buffer.alloc(0)
		: Buffer.isBuffer(body)
			? body
			: Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8");
	return {
		method,
		url: path,
		headers,
		[Symbol.asyncIterator]: async function* iterator() {
			if (payload.length > 0) yield payload;
		},
	};
};
const call = async (routes, method, path, body, headers) => {
	const at = path.indexOf("?");
	const routePath = at < 0 ? path : path.slice(0, at);
	const route = routes.get(`exact ${routePath}`);
	if (route === undefined) {
		ok(false, `路由 ${path} 未注册`);
		return { statusCode: 0, body: null, headers: {}, bytes: null };
	}
	const res = fakeRes();
	await route.handler(reqOf(method, path, body, headers), res);
	return res;
};
const statusEq = (res, code, what) => ok(
	res.statusCode === code,
	`${what}（期望 ${code}，实际 ${res.statusCode}${res.statusCode === code ? "" : `，body=${String(res.text || (res.bytes ?? Buffer.alloc(0)).toString("utf8")).slice(0, 420)}`}`,
);

/* ---------- 一份「旧形状」的包目录：settings.json 在根、store/** 在旁边 ---------- */
const GRAPH_A = { "5": { class_type: "FluxPipeline", inputs: { prompt: "{{prompt}}" } } };
const GRAPH_B = { "3": { class_type: "ImageEdit", inputs: { image: "{{image_name}}" } } };

/** 造 bundle（旧的包内布局）：包内 settings.json + store/{index.json,workflows/**,skills/**} */
function makeLegacyBundle(tag) {
	const bundleDir = scratch(`bundle-${tag}`);
	const settings = createSettingsStore(bundleDir, { log: quietLog });
	settings.applyPatch(settings.parsePatch({
		baseUrl: "https://comfy.example:47646",
		imageMp: 1.5,
		editCount: 2,
		saveCopies: false,
		imagePassthroughZh: true,
	}));
	const store = createWorkflowStore(join(bundleDir, "store"), { log: quietLog });
	store.save({
		name: "compat-image",
		kind: "image",
		graph: GRAPH_A,
		tags: ["兼容"],
		order: 1,
		settings: { perWorkflow: true, mp: 2 },
		bindings: [{ node: "5", input: "prompt", ph: "prompt" }],
		defaults: { steps: 25 },
	});
	store.save({
		name: "compat-edit",
		kind: "edit",
		graph: GRAPH_B,
		order: 2,
		bindings: [{ node: "3", input: "image", ph: "image_name" }],
		defaults: { denoise: 0.5 },
	});
	store.putSkillFile("skills/image/compat-image.md", "# 兼容技能\n这是包内那份技能正文。\n");
	store.putSkillFile("skills/edit/compat-edit.md", "# compat skill\nsecond skill body.\n");
	store.updateMeta("compat-image", { skill: "skills/image/compat-image.md" });
	return { bundleDir, settings, store };
}

/** 把 bundle 迁到 dataDir（走 lib/data-dir.js 的真接口，不自己 copy） */
function migrate(bundleDir, dataDir, version = "0.9.4") {
	const ensured = ensureDataDir(dataDir, quietLog);
	eq(ensured.ok, true, `数据目录 ${dataDir} 建得出来`);
	const moved = migrateFromBundle({ dataDir, bundleDir, version, log: quietLog });
	eq(moved.errors.length, 0, `迁移没有失败项（实际 ${JSON.stringify(moved.errors.map((e) => `${e.path}:${e.message}`))}）`);
	eq(moved.performed, true, `迁移真跑了（reason=${JSON.stringify(moved.reason)}）`);
	return moved;
}

/* =======================================================================
 * §M 迁移后的真实布局：settings 落在 dataDir、store 落在 dataDir/store
 * ======================================================================= */
const bundleA = makeLegacyBundle("a");
const dataDirA = join(scratch("home-a"), ".dsh", "plugin-data", "@mugencomic", "dsh-comfyui");
const movedA = migrate(bundleA.bundleDir, dataDirA);

{
	eq(dataDirOfSettings(createSettingsStore(dataDirA, { log: quietLog })), dataDirA, "dataDirOfSettings 从 settings.filePath 反推出的就是数据目录");
	eq(settingsFileFor(dataDirA), join(dataDirA, "settings.json"), "settings 文件就在数据目录根下（不叫包名子目录）");
	eq(storeDirFor(dataDirA), join(dataDirA, "store"), "工作流/技能 store 是数据目录下的 store/");

	const settings = createSettingsStore(dataDirA, { log: quietLog });
	eq(settings.filePath, join(dataDirA, "settings.json"), "createSettingsStore(dataDir).filePath 落在数据目录");
	const stored = settings.readStored();
	eq(stored.baseUrl, "https://comfy.example:47646", "迁移后读到的 baseUrl 就是包内那份（内容搬到了数据目录）");
	eq(stored.imageMp, 1.5, "数值键也搬到了数据目录");
	eq(stored.editCount, 2, "计数键搬到了数据目录");
	eq(stored.saveCopies, false, "saveCopies 的 false 是真值，迁移后仍是 false（不是「没存」）");

	const store = createWorkflowStore(storeDirFor(dataDirA), { log: quietLog });
	eq(store.list().map((row) => row.name).sort(), ["compat-edit", "compat-image"], "工作流条目随 store/ 一起搬到数据目录");
	eq(JSON.stringify(store.graphOf("compat-image")), JSON.stringify(GRAPH_A), "工作流图文件在数据目录里读得出来（graphOf 走的就是 storeDirFor）");
	eq(store.readSkillFile("skills/image/compat-image.md")?.text, "# 兼容技能\n这是包内那份技能正文。\n", "技能正文在数据目录里读得出来");
	eq(store.get("compat-image")?.skill, "skills/image/compat-image.md", "条目级的技能绑定（index.json 里的 skill 字段）也一起搬过来了");

	/* 迁移面只搬两枚 MIGRATABLE_ITEMS：settings.json + store/。随包只读的 workflows/、根 skills/ 不搬。 */
	eq(MIGRATABLE_ITEMS.map((item) => item.path), ["settings.json", "store"], "迁移清单就是 settings.json + store/（随包模板不在里面）");
	has(movedA.items.map((item) => `${item.path}:${item.action}`), "settings.json:copied", "settings.json 记 copied");
	has(movedA.items.map((item) => `${item.path}:${item.action}`), "store:copied", "store/ 记 copied");
	ok(existsSync(join(dataDirA, "settings.json")), "数据目录里真出现 settings.json");
	ok(existsSync(join(dataDirA, "store", "index.json")), "数据目录里真出现 store/index.json");
	ok(existsSync(join(dataDirA, "store", "workflows", "image", "compat-image.json")), "工作流图文件按 kind 子目录落在数据目录里");
	ok(existsSync(join(dataDirA, "store", "skills", "image", "compat-image.md")), "技能文件按 kind 子目录落在数据目录里");
}

/* 反证：迁移只复制，包目录一字未动（升级会整包替换的正是这个目录，所以它绝不能成为唯一副本；
   反过来它也必须是完好的，用户回滚版本时还能用旧的）。 */
{
	const again = createSettingsStore(bundleA.bundleDir, { log: quietLog });
	eq(again.filePath, join(bundleA.bundleDir, "settings.json"), "包内那份 settings.json 还在原地");
	eq(again.readStored().baseUrl, "https://comfy.example:47646", "包内设置副本内容未被迁移过程改动");
	const bundleStore = createWorkflowStore(join(bundleA.bundleDir, "store"), { log: quietLog });
	eq(bundleStore.list().map((row) => row.name).sort(), ["compat-edit", "compat-image"], "包内 store 的条目也还在（迁移不删源）");
	eq(existsSync(join(bundleA.bundleDir, MIGRATION_MARKER_FILE)), false, "迁移标记写在数据目录，不写在包目录（包目录会被升级替换）");
	ok(existsSync(join(dataDirA, MIGRATION_MARKER_FILE)), "迁移标记落在数据目录里");
}

/* §M2 store/ 里的「其它子目录」也整体搬：retry/ 是重抽账本的落点
   （createRetryStore(join(storeDirFor(dataDir), RETRY_DIR_NAME))，lib/retry-store.js 的 RETRY_DIR_NAME="retry"）。
   它不是 settings 也不是工作流条目，靠的是 store 这一枚 item 整目录复制 ⇒ 单独钉一次，
   免得将来有人把迁移清单改成「只搬 index.json + workflows/」而把账本落下。 */
{
	const bundleR = scratch("bundle-retry");
	const storeR = createWorkflowStore(join(bundleR, "store"), { log: quietLog });
	storeR.save({
		name: "retry-host",
		kind: "image",
		graph: GRAPH_A,
		bindings: [{ node: "5", input: "prompt", ph: "prompt" }],
	});
	mkdirSync(join(bundleR, "store", "retry"), { recursive: true });
	writeFileSync(join(bundleR, "store", "retry", "note-1.json"), JSON.stringify({ tool: "comfy_generate", at: "2026-12-01T00:00:00.000Z" }), "utf8");
	const dataDirR = join(scratch("home-r"), ".dsh", "plugin-data", "@mugencomic", "dsh-comfyui");
	migrate(bundleR, dataDirR, "0.9.4");
	ok(existsSync(join(dataDirR, "store", "retry", "note-1.json")), "重抽账本 store/retry/ 跟着 store 一起搬到数据目录");
	eq(readJson(join(dataDirR, "store", "retry", "note-1.json"))?.tool, "comfy_generate", "搬过来的账本内容读得出（不是空壳）");
	eq(treeOf(join(dataDirR, "store")).filter((p) => p.startsWith("retry/")), ["retry/note-1.json"], "store/retry 的相对形状保持不变");
	ok(existsSync(join(bundleR, "store", "retry", "note-1.json")), "包内那份账本还在（迁移只复制、不删源）");
}

/* =======================================================================
 * §P 路由读的到底是哪一份 store（两面反证）
 *   只往 dataDir/store 加 ⇒ 导出见得到；只往 bundle/store 加 ⇒ 导出见不到。
 *   这一节是 #19 之后「导出/导入不再读包内」的硬证：光看导出内容对不对是分不出来的，
 *   因为两边内容一样。
 * ======================================================================= */
{
	const settings = createSettingsStore(dataDirA, { log: quietLog });
	const inData = createWorkflowStore(storeDirFor(dataDirA), { log: quietLog });
	const inBundle = createWorkflowStore(join(bundleA.bundleDir, "store"), { log: quietLog });
	inData.putSkillFile("skills/image/only-in-data.md", "# 只在数据目录\n这份必须被导出。\n");
	inBundle.putSkillFile("skills/image/only-in-bundle.md", "# 只在包目录\n这份绝不能被导出（包内副本只是历史包袱）。\n");

	const got = await call(routesOf(settings), "GET", `${ROUTE_BASE}/settings/export`);
	statusEq(got, 200, "数据目录上的 json 导出 200");
	const paths = (got.body?.skills ?? []).map((row) => row.path);
	has(paths, "skills/image/only-in-data.md", "导出读的是 dataDir/store 里的技能");
	ok(!paths.includes("skills/image/only-in-bundle.md"), "包目录里新加的技能没有进导出包 ⇒ 路由没有回读包内 store");
	eq(got.body?.settings?.baseUrl, "https://comfy.example:47646", "导出的 settings 就是数据目录那份");
	eq(got.body?.plugin, "dsh-comfyui", "json 信封的 plugin 字段不变（迁目录不改协议）");

	/* 同一个 settings 换到别的 store 目录 ⇒ skillStoreOf 的 memo 必须跟着目录走，不能端着上一份。 */
	const otherSettings = createSettingsStore(bundleA.bundleDir, { log: quietLog });
	const got2 = await call(routesOf(otherSettings), "GET", `${ROUTE_BASE}/settings/export`);
	statusEq(got2, 200, "包目录上的 json 导出也 200（逃生口 DSH_COMFYUI_BUNDLE_DIR 那种场景）");
	const paths2 = (got2.body?.skills ?? []).map((row) => row.path);
	has(paths2, "skills/image/only-in-bundle.md", "settings.filePath 指回包目录时，读的就是包内 store（缓存跟着目录走）");
	ok(!paths2.includes("skills/image/only-in-data.md"), "反过来数据目录里的技能不会串进包目录那份导出");
}

/* =======================================================================
 * §R 导出 zip → 导入到另一份【空数据目录】：端到端往返
 * ======================================================================= */
let zipBuffer = null;
{
	const settings = createSettingsStore(dataDirA, { log: quietLog });
	/* 两枚新键在「导出数据目录」上先写进去：它们必须随包走（t2 把它们放进了 FLAT_STORE_KEYS，
	   这里验的是它们在导出包与导入落盘两端都真的存在）。 */
	settings.applyPatch(settings.parsePatch({ imageTimeoutMin: 20, videoTimeoutMin: 30 }));
	const got = await call(routesOf(settings), "GET", `${ROUTE_BASE}/settings/export?format=zip`);
	statusEq(got, 200, "数据目录上的 zip 导出 200");
	eq(got.headers["content-type"], "application/zip", "zip 导出的 content-type 不变");
	ok(Buffer.isBuffer(got.bytes) && got.bytes.length > 0, "响应体是 zip 字节");
	zipBuffer = got.bytes;
	const read = zipRead(zipBuffer);
	const names = read.entries.map((entry) => entry.name);
	eq(names.filter((name) => name === PACKAGE_MANIFEST_NAME).length, 1, "包里恰好一份主清单");
	has(names, "workflows/compat-image.json", "迁移后的工作流图进了 zip 包");
	has(names, "workflows/compat-edit.json", "第二个工作流图也进包");
	has(names, "skills/image/compat-image.md", "迁移后的技能正文进包");
	has(names, "skills/image/only-in-data.md", "数据目录里后加的技能也进包");
	const manifest = JSON.parse(read.entries.find((entry) => entry.name === PACKAGE_MANIFEST_NAME).data.toString("utf8"));
	eq(manifest.settings?.imageTimeoutMin, 20, "主清单带 imageTimeoutMin（新键在导出侧自动可见，没有手抄键名表）");
	eq(manifest.settings?.videoTimeoutMin, 30, "主清单带 videoTimeoutMin");
	eq(manifest.workflows?.map((row) => row.name).sort(), ["compat-edit", "compat-image"], "主清单的 workflows 索引行也在");
	eq(manifest.skills?.length, 3, "主清单的技能行 = 数据目录里的三份");
}

const dataDirB = join(scratch("home-b"), ".dsh", "plugin-data", "@mugencomic", "dsh-comfyui");
{
	/* B 是一份「只建了目录、没有数据」的数据目录：它的 bundle 是另一枚空包目录，
	   用来反证导入写进的是数据目录、不是包目录。 */
	const bundleB = scratch("bundle-b-empty");
	mkdirSync(join(bundleB, "store"), { recursive: true });
	ensureDataDir(dataDirB, quietLog);
	const settingsB = createSettingsStore(dataDirB, { log: quietLog });
	const res = await call(routesOf(settingsB), "POST", `${ROUTE_BASE}/settings/import`, zipBuffer);
	statusEq(res, 200, "把 A 的 zip 导进 B 的数据目录：200");
	const written = res.body?.written ?? {};
	eq(written.settings >= 5, true, `设置写入了 ${written.settings} 键（含两枚时间窗键）`);
	eq(written.workflows, 2, "两个工作流都落到 B");
	eq(written.skills, 3, "三份技能正文都落到 B");
	for (const row of (res.body?.report?.settings ?? [])) {
		if (row.action === "rejected") ok(false, `导入报告里不该有 rejected 的 setting：${JSON.stringify(row)}`);
	}
	has((res.body?.report?.settings ?? []).filter((row) => row.action === "written").map((row) => row.key), "imageTimeoutMin", "报告点名 imageTimeoutMin=written");
	has((res.body?.report?.settings ?? []).filter((row) => row.action === "written").map((row) => row.key), "videoTimeoutMin", "报告点名 videoTimeoutMin=written");

	/* 落盘位置：B 的 dataDir 里必须看得到，B 的包目录里必须看不到。 */
	ok(existsSync(join(dataDirB, "settings.json")), "导入后 B 的数据目录里出现 settings.json");
	const storedB = createSettingsStore(dataDirB, { log: quietLog }).readStored();
	eq(storedB.baseUrl, "https://comfy.example:47646", "B 的数据目录里读到导入的 baseUrl");
	eq(storedB.imageTimeoutMin, 20, "B 的数据目录里 imageTimeoutMin=20");
	eq(storedB.videoTimeoutMin, 30, "B 的数据目录里 videoTimeoutMin=30");
	eq(storedB.imageMp, 1.5, "老键也照原样落进 B 的数据目录");
	ok(existsSync(join(dataDirB, "store", "workflows", "image", "compat-image.json")), "工作流图落在 B 的 dataDir/store/workflows/image/");
	ok(existsSync(join(dataDirB, "store", "skills", "image", "only-in-data.md")), "技能落在 B 的 dataDir/store/skills/image/");
	eq(createWorkflowStore(storeDirFor(dataDirB), { log: quietLog }).graphOf("compat-image") === null, false, "B 的数据目录里那份图读得出来");
	eq(createWorkflowStore(storeDirFor(dataDirB), { log: quietLog }).get("compat-image")?.tags, ["兼容"], "条目的 tags 随包走（不是只搬图）");
	eq(createWorkflowStore(storeDirFor(dataDirB), { log: quietLog }).get("compat-image")?.settings?.mp, 2, "条目级 mp 也随包走");
	eq(createWorkflowStore(storeDirFor(dataDirB), { log: quietLog }).readSkillFile("skills/image/compat-image.md")?.text,
		"# 兼容技能\n这是包内那份技能正文。\n", "技能正文逐字落在 B 的数据目录里");
	ok(!existsSync(join(bundleB, "settings.json")), "导入没有往 B 的【包目录】写 settings.json（写回包内 = 下次升级就被替换掉）");
	ok(!existsSync(join(bundleB, "store", "skills", "image", "only-in-data.md")), "导入没有往 B 的包目录 store/ 写技能");
	/* treeOf 只数文件，所以「一个文件都没有」在这里就是 [] —— 那个 store 空目录是夹具自己先建的。 */
	eq(treeOf(bundleB), [], "B 的包目录在整轮导入后一个文件都没有（写回包内 = 下次升级就被替换掉）");
	ok(existsSync(join(bundleB, "store")), "B 的包目录里当初建的空 store/ 还在（导入既没往里写、也没删它）");
	/* 导入之后再看一次路由反推：B 的 settings 现在指向自己的数据目录，store 跟着走。 */
	eq(dataDirOfSettings(createSettingsStore(dataDirB, { log: quietLog })), dataDirB, "导入后 B 的路由侧 store 目录 = B 的数据目录");
}

/* 往返的可重复性：同一枚 zip 再导进第三份数据目录，结果一致（不是一次性的巧合）。 */
{
	const dataDirC = join(scratch("home-c"), ".dsh", "plugin-data", "@mugencomic", "dsh-comfyui");
	ensureDataDir(dataDirC, quietLog);
	const settingsC = createSettingsStore(dataDirC, { log: quietLog });
	const res = await call(routesOf(settingsC), "POST", `${ROUTE_BASE}/settings/import`, zipBuffer);
	statusEq(res, 200, "同一枚 zip 导进第三份数据目录仍 200（可重复）");
	const storeC = createWorkflowStore(storeDirFor(dataDirC), { log: quietLog });
	eq(storeC.list().map((row) => row.name).sort(), ["compat-edit", "compat-image"], "第三份数据目录也拿到同样的两个条目");
	eq(createSettingsStore(dataDirC, { log: quietLog }).readStored().videoTimeoutMin, 30, "第三份也读到 videoTimeoutMin=30");
}

/* =======================================================================
 * §L 旧包兼容：0.8.6 那种 json 包（只有 settings + skills，没有 workflows）
 * ======================================================================= */
{
	const dataDirL = join(scratch("home-l"), ".dsh", "plugin-data", "@mugencomic", "dsh-comfyui");
	ensureDataDir(dataDirL, quietLog);
	const settingsL = createSettingsStore(dataDirL, { log: quietLog });
	const pkg086 = {
		plugin: "dsh-comfyui",
		schema: 1,
		version: "0.8.6",
		exportedAt: "2026-06-01T00:00:00.000Z",
		settings: { baseUrl: "http://127.0.0.1:8188", imageMp: 2, someFutureKey: 7, presetSkillBaseUrl: "https://elsewhere.example" },
		skills: [{ path: "skills/tts/legacy.md", text: "# 旧包里的技能\n没有 workflows 字段。\n" }],
	};
	const res = await call(routesOf(settingsL), "POST", `${ROUTE_BASE}/settings/import`, pkg086);
	statusEq(res, 200, "0.8.6 的 json 包在新的数据目录布局上仍 200");
	const rows = res.body?.report?.settings ?? [];
	eq(rows.find((row) => row.key === "someFutureKey")?.action, "skipped", "未知键 skipped（不写入、也不否决整包）");
	includes(rows.find((row) => row.key === "someFutureKey")?.reason, "未知设置键", "未知键的 reason 点名原因");
	eq(rows.find((row) => row.key === "presetSkillBaseUrl")?.action, "ignored", "不可导入键 ignored（本机自己设，包不许把它带来）");
	eq(rows.find((row) => row.key === "imageMp")?.action, "written", "旧包的 imageMp 写入了");
	eq(res.body?.written?.skills, 1, "旧包的一份技能正文落盘");
	eq(res.body?.written?.workflows, 0, "旧 json 包带不动工作流 ⇒ workflows 计数 0（不是报错）");
	eq(createSettingsStore(dataDirL, { log: quietLog }).readStored().imageMp, 2, "旧包的设置落在【数据目录】的 settings.json 上");
	ok(existsSync(join(dataDirL, "store", "skills", "tts", "legacy.md")), "旧包的技能落在 dataDir/store/skills/tts/");
	eq(createWorkflowStore(storeDirFor(dataDirL), { log: quietLog }).readSkillFile("skills/tts/legacy.md")?.text,
		"# 旧包里的技能\n没有 workflows 字段。\n", "旧包技能正文逐字可读（路由读的就是数据目录那份 store）");
	ok(!existsSync(join(dataDirL, "store", "workflows")), "旧包没有工作流 ⇒ 不凭空建 store/workflows/（也没写半个文件）");
}

/* LEGACY timeoutMs 作为导出包里的一个键：不崩、按显式覆盖写入并在报告里点名。 */
{
	const dataDirG = join(scratch("home-g"), ".dsh", "plugin-data", "@mugencomic", "dsh-comfyui");
	ensureDataDir(dataDirG, quietLog);
	const settingsG = createSettingsStore(dataDirG, { log: quietLog });
	const res = await call(routesOf(settingsG), "POST", `${ROUTE_BASE}/settings/import`, {
		plugin: "dsh-comfyui",
		schema: 1,
		settings: { timeoutMs: 45000, imageTimeoutMin: 12 },
		skills: [],
	});
	statusEq(res, 200, "含 LEGACY timeoutMs 的包导入 200（不崩）");
	eq((res.body?.report?.settings ?? []).find((row) => row.key === "timeoutMs")?.action, "written", "timeoutMs 在报告里是 written（LEGACY 覆盖也能搬）");
	const storedG = createSettingsStore(dataDirG, { log: quietLog }).readStored();
	eq(storedG.timeoutMs, 45000, "timeoutMs 按毫秒原样落进数据目录的 settings.json");
	eq(storedG.imageTimeoutMin, 12, "同包里的分钟档也写入（两档与老参数可以并存）");
	eq(createSettingsStore(dataDirG, { log: quietLog }).resolveTimeoutMsOverride({}), 45000, "导入后的老参数真的成为覆盖（比较链只有一处，读的就是这份存储）");
}

/* =======================================================================
 * §N 非法的新键：整包 400，且什么都没落盘
 * ======================================================================= */
{
	const dataDirN = join(scratch("home-n"), ".dsh", "plugin-data", "@mugencomic", "dsh-comfyui");
	ensureDataDir(dataDirN, quietLog);
	const settingsN = createSettingsStore(dataDirN, { log: quietLog });
	const before = treeOf(dataDirN);
	const res = await call(routesOf(settingsN), "POST", `${ROUTE_BASE}/settings/import`, {
		plugin: "dsh-comfyui",
		schema: 1,
		settings: { imageTimeoutMin: 0, videoTimeoutMin: 601, baseUrl: "http://should-not-land.example" },
		skills: [{ path: "skills/image/should-not-land.md", text: "不该落盘\n" }],
	});
	statusEq(res, 400, "两枚新键越界 ⇒ 整包 400");
	const rows = res.body?.report?.settings ?? [];
	eq(rows.find((row) => row.key === "imageTimeoutMin")?.action, "rejected", "imageTimeoutMin=0 逐键点名为 rejected");
	eq(rows.find((row) => row.key === "videoTimeoutMin")?.action, "rejected", "videoTimeoutMin=601 逐键点名为 rejected");
	includes(rows.find((row) => row.key === "videoTimeoutMin")?.reason, "分钟", "拒绝理由说明单位是分钟（不是让人猜毫秒）");
	eq(treeOf(dataDirN), before, "400 之后数据目录里一个文件都没多（含标记以外的任何写入都没有）");
	eq(existsSync(join(dataDirN, "settings.json")), false, "被拒的包没有落下 settings.json");
	eq(existsSync(join(dataDirN, "store", "skills", "image", "should-not-land.md")), false, "被拒的包没有落下技能文件");
	eq(res.body?.report?.skills?.[0]?.action, "staged", "技能在校验阶段是 staged，但整包被拒 ⇒ 没有变 written");
}

/* =======================================================================
 * §G 不重迁：已有标记时再调 migrateFromBundle 不重拷
 *   这一条保护的是「迁移后用户在数据目录里改过的东西」不被包内旧副本盖回来。
 * ======================================================================= */
{
	const bundleH = makeLegacyBundle("h");
	const dataDirH = join(scratch("home-h"), ".dsh", "plugin-data", "@mugencomic", "dsh-comfyui");
	const first = migrate(bundleH.bundleDir, dataDirH, "0.9.4");
	const record = readMigrationRecord(dataDirH);
	eq(record !== null && record.schema, 1, "第一次迁移写了标记（含 schema）");
	eq(record?.pluginVersion, "0.9.4", "标记里记了迁移时的插件版本");
	ok(typeof record?.migratedAt === "string" && !Number.isNaN(Date.parse(record.migratedAt)), "标记里记了迁移时间");
	eq(record?.sourceBundleDir, bundleH.bundleDir, "标记里记了来源包目录（可回溯）");
	eq(record?.copied >= 2, true, `标记里记了 copied=${record?.copied}（至少 settings.json + store/）`);

	/* 迁移后用户在数据目录里改过设置、加过技能；再「升级」一次（新一轮 activate 会再调 migrateFromBundle）。 */
	createSettingsStore(dataDirH, { log: quietLog }).applyPatch(
		createSettingsStore(dataDirH, { log: quietLog }).parsePatch({ imageTimeoutMin: 7, imageMp: 4 }),
	);
	const storeH = createWorkflowStore(storeDirFor(dataDirH), { log: quietLog });
	storeH.putSkillFile("skills/image/user-edit.md", "# 用户后加\n不能被包内旧副本盖掉。\n");
	const settingsFile = join(dataDirH, "settings.json");
	const beforeBytes = readFileSync(settingsFile);
	const second = migrateFromBundle({ dataDir: dataDirH, bundleDir: bundleH.bundleDir, version: "0.9.5", log: quietLog });
	eq(second.performed, false, "第二轮不再执行拷贝（已有标记）");
	includes(second.reason, "已迁移", `第二轮的 reason 说明为什么不动（实际 ${JSON.stringify(second.reason)}）`);
	eq(second.items.length, 0, "第二轮没有任何 item（一个文件都没碰）");
	eq(readFileSync(settingsFile), beforeBytes, "第二轮没有重写数据目录里的 settings.json");
	eq(createSettingsStore(dataDirH, { log: quietLog }).readStored().imageTimeoutMin, 7, "迁移后用户改的 imageTimeoutMin 还在（没被包内旧副本盖掉）");
	eq(createSettingsStore(dataDirH, { log: quietLog }).readStored().imageMp, 4, "迁移后用户改的 imageMp 也还在");
	eq(storeH.readSkillFile("skills/image/user-edit.md")?.text, "# 用户后加\n不能被包内旧副本盖掉。\n", "迁移后用户加的技能还在");
	eq(readMigrationRecord(dataDirH)?.pluginVersion, "0.9.4", "标记没有被第二轮改写（版本仍是首次迁移那次的）");

	/* 标记在、但数据目录里缺一份（用户手删了 store/）⇒ 也不重拷：这是接口的既有语义，
	   记在这里是为了让「标记 = 一次性」这条规则不被将来的修复悄悄改掉。 */
	rmSync(join(dataDirH, "store"), { recursive: true, force: true });
	const third = migrateFromBundle({ dataDir: dataDirH, bundleDir: bundleH.bundleDir, version: "0.9.5", log: quietLog });
	eq(third.performed, false, "store/ 被手删后也不会自动重拷（标记说了算；要恢复走导入/导出，不是靠重新迁移）");
	eq(existsSync(join(dataDirH, "store", "index.json")), false, "确认它真的没有偷偷补回 store/");
	/* 反过来：换一枚新的空数据目录 + 同一枚 bundle ⇒ 会迁（证明「不重拷」是标记的作用，不是接口的惰性）。 */
	const dataDirH2 = join(scratch("home-h2"), ".dsh", "plugin-data", "@mugencomic", "dsh-comfyui");
	const fresh = migrate(bundleH.bundleDir, dataDirH2, "0.9.5");
	eq(fresh.performed, true, "换一份空数据目录就会迁（不重拷只由标记决定）");
}

/* =======================================================================
 * §S 静态面：路由侧的 store 目录是【从 settings.filePath 反推】的，不是硬编码包目录
 *   产品码只改了一行（storeDirFor(dataDirOfSettings(settings) ?? dirname(settings.filePath))），
 *   这里钉住它，防止将来有人图省事把 join(BUNDLE_DIR,"store") 写回来。
 * ======================================================================= */
{
	const src = readFileSync(join(import.meta.dirname, "..", "lib", "routes", "settings.js"), "utf8");
	includes(src, "storeDirFor(dataDirOfSettings(settings) ?? dirname(settings.filePath))", "路由侧 store 目录走 data-dir.js（不硬编码包目录）");
	eq(src.split('join(BUNDLE_DIR, "store")').length - 1, 0, "lib/routes/settings.js 里没有 join(BUNDLE_DIR,\"store\")");
	const dd = readFileSync(join(import.meta.dirname, "..", "lib", "data-dir.js"), "utf8");
	includes(dd, "export function storeDirFor", "storeDirFor 是 data-dir.js 的导出（路由与 index.js 共用同一个推导）");
	includes(dd, "export function dataDirOfSettings", "dataDirOfSettings 也是导出（settings → 数据目录反推）");
	eq(dd.split('join(BUNDLE_DIR, "store")').length - 1, 0, "lib/data-dir.js 里也不留 join(BUNDLE_DIR,\"store\") 这种旧写法");
}

/* ---------- 收尾：清临时目录，打结论 ---------- */
for (const dir of SCRATCH) {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// 临时目录清不掉不影响结论（os.tmpdir() 下，交给系统回收）
	}
}
console.log(`断言 ${assertions}，失败 ${failed}`);
if (failed > 0) {
	console.log("SOME FAILED");
	process.exitCode = 1;
} else {
	console.log("ALL PASS");
}
