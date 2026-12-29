/*
 * 0.8.6 需求③（T2 服务端）：通用设置的导出/导入，导出包必须把 store/skills/** 的技能正文一起带走。
 *
 * 契约钉这几处（逐条对应任务契约的 acceptance 1/2/7）：
 *  1) GET /comfyui/settings/export 返回 {plugin, schema:1, version, exportedAt, settings, skills:[{path,text}]}；
 *     settings 走 settings.readStored() 的既有白名单（不手抄键名），skills 覆盖 store/skills/ 下全部
 *     .md，path 是 store 相对 POSIX 路径，text 与 lib/workflows.js 的 getSkill 完全一致（BOM 去掉、CRLF→LF）。
 *  2) POST /comfyui/settings/import 接受同一信封：settings 逐键走 lib/settings.js 既有校验（未知键跳过、
 *     非法值拒绝，都不写入、不破坏现有配置）；skills[].path 必须过 sanitizeSkillPath（traversal / 绝对路径 /
 *     不符合 skills/<kind>/<name>.md 一律拒），超 MAX_SKILL_FILE_BYTES 或非 UTF-8 逐条拒绝并在 report 点名。
 *  3) 原子性：先全量校验再落盘 —— 任一致命错误 ⇒ 整包不写半个字节（用磁盘前后字节序列自证）。
 *  4) 不回潮：/comfyui/settings 仍是 registerSettingsRoutes 里最后注册的那一条（既有测试按单槽捕获它），
 *     三条注册都走 guardedRegister。
 *
 * 运行: node tests/verify-settings-export-import.mjs → 末行 ALL PASS。离线、零网络，只写 os.tmpdir()。
 */
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ROUTE_BASE } from "../lib/http.js";
import { MAX_SKILL_FILE_BYTES, createWorkflowStore } from "../lib/workflows.js";
import { GALLERY_POSITION_FIXED, createSettingsStore } from "../lib/settings.js";
import { MAX_IMPORT_BODY_BYTES, registerSettingsRoutes } from "../lib/routes/settings.js";

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL ${assertions}: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected), `${what}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`);
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`);
const includes = (haystack, needle, what) => ok(String(haystack).includes(needle), `${what}（缺 ${JSON.stringify(needle)}，实际 ${JSON.stringify(String(haystack)).slice(0, 240)}）`);
const countOf = (haystack, needle) => String(haystack).split(needle).length - 1;

const ROOT = join(import.meta.dirname, "..");
const ROUTE_SRC = readFileSync(join(ROOT, "lib", "routes", "settings.js"), "utf8");
const PKG_VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;

/* ---------- 0. 源码头：注册形状 + 「不许手抄键名」的钉子 ---------- */
{
	eq(countOf(ROUTE_SRC, "guardedRegister(webServer, {"), 3, "settings 路由族共 3 条注册（/settings、/settings/export、/settings/import）");
	eq(countOf(ROUTE_SRC, "webServer.register("), 0, "没有一处直连 webServer.register（都走 guardedRegister 的崩溃边界）");
	ok(
		ROUTE_SRC.indexOf("path: `${ROUTE_BASE}/settings/export`") < ROUTE_SRC.indexOf("path: `${ROUTE_BASE}/settings`,"),
		"/settings 仍是最后注册的一条（verify-rebuilt-taskc-settings.mjs 按单槽捕获它，注册顺序变了它就驱动错 handler）",
	);
	ok(ROUTE_SRC.indexOf("path: `${ROUTE_BASE}/settings/import`") < ROUTE_SRC.indexOf("path: `${ROUTE_BASE}/settings`,"), "/settings/import 也排在 /settings 之前");
	/* 需求①「信封要能覆盖以后新增的设置键」：导出侧不抄键名表 ⇒ 这个文件里不该出现任何具体设置键名。
	   一旦有人图省事写死 imageMp/saveCopies…，这条就红，逼他回去走 readStored/parsePatch。 */
	for (const key of ["imageMp", "editMp", "imageCount", "ttsCount", "saveCopies", "progressPosition", "galleryPosition", "comfyMaxSteps", "videoDuration", "passthroughZhImage"]) {
		eq(countOf(ROUTE_SRC, key), 0, `导出/导入里没有手抄的设置键名 ${key}（走 readStored + parsePatch 的既有白名单）`);
	}
	includes(ROUTE_SRC, "knownStoredSettingKeys()", "未知键判定复用 settings.js 导出的同一张表（不是本地再抄一份）");
	includes(ROUTE_SRC, "sanitizeSkillPath(", "技能 path 复用 lib/workflows.js 的同一个判据");
	includes(ROUTE_SRC, "isUtf8PlainText(", "技能 text 复用 lib/workflows.js 的同一个 UTF-8 判据");
	includes(ROUTE_SRC, "normalizeSkillText(", "技能正文按 getSkill 同一套归一化（BOM/CRLF）");
}

/* ---------- 1. 假 webServer / res / req ---------- */
const quietLog = { warn() {}, log() {} };
const registerAll = (settings, config = {}) => {
	const routes = new Map();
	registerSettingsRoutes({ effect: (fn) => { fn(); } }, { register: (r) => routes.set(`${r.kind} ${r.path}`, r) }, config, settings);
	return routes;
};
const fakeRes = () => ({
	statusCode: 0,
	headers: null,
	body: null,
	text: "",
	headersSent: false,
	writableEnded: false,
	destroyed: false,
	listeners: new Map(),
	writeHead(status, headers) {
		this.statusCode = status;
		this.headers = headers ?? {};
		this.headersSent = true;
	},
	end(chunk) {
		this.text = typeof chunk === "string" ? chunk : "";
		this.writableEnded = true;
		try {
			this.body = JSON.parse(this.text);
		} catch {
			this.body = null;
		}
	},
	write() { return true; },
	destroy() { this.destroyed = true; },
	on(event, fn) {
		const list = this.listeners.get(event) ?? [];
		list.push(fn);
		this.listeners.set(event, list);
	},
	get json() { return this.body; },
});
/* 状态码不对时把响应体一起打出来：400 的 reason 才是排查要点，别只报一个数字。 */
const statusEq = (got, code, what) => {
	ok(got.status === code, `${what}（期望 ${code}，实际 ${got.status}${got.status === code ? "" : `，body=${String(got.text).slice(0, 420)}`}`);
};
const reqOf = (method, path, body) => ({
	method,
	url: path,
	headers: { "content-type": "application/json" },
	[Symbol.asyncIterator]: async function* () {
		yield Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
	},
});
const call = async (routes, method, path, body) => {
	const route = routes.get(`exact ${path}`);
	if (route === undefined) {
		ok(false, `路由 ${path} 未注册`);
		return { status: 0, json: null };
	}
	const res = fakeRes();
	await route.handler(reqOf(method, path, body), res);
	return { status: res.statusCode, json: res.json, text: res.text };
};
/* 分块送 body：R3-F6 的第二层（跨 chunk 的多字节字符）只有在这里才测得出来——一次整块送过去的
   话，旧实现也能蒙对。切片故意切在【多字节字符中间】，看实现会不会逐块解码打出 U+FFFD。 */
const callChunks = async (routes, method, path, chunks) => {
	const route = routes.get(`exact ${path}`);
	if (route === undefined) {
		ok(false, `路由 ${path} 未注册`);
		return { status: 0, json: null };
	}
	const res = fakeRes();
	await route.handler({
		method,
		url: path,
		headers: { "content-type": "application/json" },
		[Symbol.asyncIterator]: async function* () {
			for (const chunk of chunks) yield chunk;
		},
	}, res);
	return { status: res.statusCode, json: res.json, text: res.text };
};
const splitBytesAt = (text, size) => {
	const buf = Buffer.from(text, "utf8");
	const out = [];
	for (let i = 0; i < buf.length; i += size) out.push(buf.subarray(i, Math.min(i + size, buf.length)));
	return out;
};

/* ---------- 2. 夹具：一个假 bundle 目录（settings.json 与 store/ 同址，跟 index.js 的布局同构） ---------- */
const bundle = mkdtempSync(join(tmpdir(), "verify-settings-export-import-"));
const storeDir = join(bundle, "store");
const settings = createSettingsStore(bundle, { log: quietLog });
eq(settings.filePath, join(bundle, "settings.json"), "settings.json 就在 bundle 根（导出路由据此推出 store 目录）");
const wf = createWorkflowStore(storeDir, { log: quietLog });

const graph = { "5": { class_type: "FluxPipeline", inputs: { prompt: "{{prompt}}" } } };
const SKILL_SEED = [
	["qwen2.1", "image", "# Qwen 技能\n\n开场约 20 词点明媒介·风格·主体·背景·配色。\n负面词：低多边形、塑料感。\n"],
	["image_minimax_h3_image_t2i", "image", "# h3 文生图\n\n描述「成图」而不是要求。\n"],
	["image_minimax_h3_image_edit", "edit", "# h3 图生图\n\n先定义被引用内容，再写每张源图的关系。\n"],
	["minimax-h3-video", "video", "# h3 视频\n\n按镜头写构图/主体/环境/动作/运镜/声音。\n"],
	["index2.5-TTS", "tts", "# IndexTTS-2\n\n方括号标签只在片段开头：[sad:0.6|calm:0.2]\n"],
];
for (const [name, kind, text] of SKILL_SEED) {
	wf.save({ name, kind, graph, bindings: [], defaults: {}, tags: [], order: 1000 });
	wf.putSkill(name, text);
}
/* 一个「条目已经不再指向它」的孤儿文件也在磁盘上：导出必须按文件树枚举把它带上，
   否则「导出=现状」这个前提就是假的（index.json 里没有它）。 */
const orphanPath = join(storeDir, "skills", "image", "orphan-entry.md");
writeFileSync(orphanPath, "\uFEFF# 孤儿技能\r\n第二行\r\n", "utf8");

const routes = registerAll(settings);

/* ---------- 3. 先把 settings 喂满，导出才有东西可带 ---------- */
{
	const seeded = await call(routes, "POST", `${ROUTE_BASE}/settings`, {
		imageMp: 2.5,
		imageMultiple: 16,
		imageSizeMode: "auto",
		imageCount: 3,
		editCount: 2,
		videoDuration: 8,
		comfyMaxSteps: 40,
		comfyMaxCfg: 8.5,
		saveCopies: true,
		progressPosition: "above",
		galleryPosition: "strip",
		passthroughZhImage: true,
		passthroughZh: { "qwen2.1": true, "minimax-h3-video": false },
		baseUrl: "http://127.0.0.1:8188",
	});
	statusEq(seeded, 200, "POST /settings 写入一批覆盖键（导出夹具就绪）");
}

/* ---------- 4. GET /settings/export ---------- */
let pkg = null;
{
	const got = await call(routes, "GET", `${ROUTE_BASE}/settings/export`);
	eq(got.status, 200, "GET /settings/export → 200");
	pkg = got.json;
	eq(pkg.plugin, "dsh-comfyui", "信封 plugin 字段");
	eq(pkg.schema, 1, "信封 schema 恒为 1");
	eq(pkg.version, PKG_VERSION, "version 取自 package.json（运行期读，不新增第二处版本常量）");
	ok(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(String(pkg.exportedAt)), "exportedAt 是 ISO8601 UTC");
	eqJson(pkg.settings, settings.readStored(), "settings 段 = readStored() 的存活键（不是手抄表）");
	eq(countOf(JSON.stringify(pkg.settings), ":"), countOf(JSON.stringify(settings.readStored()), ":"), "settings 段键数与 store 一致");
	ok(Array.isArray(pkg.skills), "skills 是数组");
	const paths = pkg.skills.map((row) => row.path);
	eqJson(paths, [...paths].sort(), "skills 按 path 排序（导出稳定，可 diff）");
	eq(paths.length, 6, "skills 覆盖 store/skills/ 下全部 .md（5 个条目级 + 1 个孤儿）");
	for (const p of paths) ok(/^skills\/[a-z]+\/[A-Za-z0-9._-]+\.md$/.test(p), `path 是 store 相对 POSIX 路径：${p}`);
	ok(!paths.some((p) => p.includes("\\")), "path 里没有反斜杠（跨平台一致）");
	/* text 与 getSkill 完全一致：逐条对读。 */
	for (const [name, kind] of SKILL_SEED) {
		const skill = wf.getSkill(name);
		const row = pkg.skills.find((item) => item.path === `skills/${kind}/${name}.md`);
		ok(row !== undefined, `导出里有 ${kind}/${name}.md`);
		if (row !== undefined) eq(row.text, skill.text, `${name} 的 text 与 getSkill 逐字节一致`);
	}
	const orphan = pkg.skills.find((row) => row.path === "skills/image/orphan-entry.md");
	ok(orphan !== undefined, "孤儿技能文件（index.json 不指向它）也在包里（导出按文件树枚举）");
	if (orphan !== undefined) {
		eq(orphan.text, "# 孤儿技能\n第二行\n", "孤儿文件按 getSkill 口径归一化：BOM 去掉、CRLF→LF");
		ok(!orphan.text.includes("\r"), "text 里没有 \\r");
		ok(!orphan.text.startsWith("\uFEFF"), "text 开头没有 BOM");
	}
	eq(Object.prototype.hasOwnProperty.call(pkg.skills[0], "absPath"), false, "包里不含 absPath（导出包不得泄露本机绝对路径）");
}

/* ---------- 5. 导入 = 回滚一致：改设置 → 导入 → effective 与改前逐键相同 ---------- */
let before = null;
{
	before = (await call(routes, "GET", `${ROUTE_BASE}/settings`)).json;
	const changed = await call(routes, "POST", `${ROUTE_BASE}/settings`, { imageCount: 7, imageMp: 3.5, saveCopies: false, comfyMaxSteps: 100, galleryPosition: "dialog", passthroughZh: { "qwen2.1": false } });
	statusEq(changed, 200, "改动一批设置（准备回滚）");
	eq(changed.json?.effective?.imageCount, 7, "改动确实生效（否则后面的回滚断言没有意义）");
	eq(changed.json?.effective?.galleryPosition, "dialog", "galleryPosition 也改了");
	/* v1.0.1 需求⑤：这一枚自 1.0.1 起【单独看会白过】—— effective 恒 dialog，POST 什么都不改也照样绿。
	   所以补两枚硬的：旧字段仍被收下并原样落盘（用户数据不丢），而答案固定在 dialog（旧值不再参与）。
	   完整语义钉在 tests/verify-gallery-position.mjs，这里只钉「导入/导出这条链没因为固定而坏掉」。 */
	eq(changed.json?.stored?.galleryPosition, "dialog", "POST 的 galleryPosition 仍照原样进 stored（收值与存盘这条链没被砍，旧 bundle 不 400）");
	eq(changed.json?.effective?.galleryPosition, GALLERY_POSITION_FIXED, "effective 走的是那枚固定值（导出的 effective 段因此也恒 dialog）");

	/* 顺带把一条技能文件删掉：导入要把它按包里的原样写回来。 */
	const doomed = wf.getSkill("index2.5-TTS");
	rmSync(doomed.absPath, { force: true });
	ok(!statSyncExists(doomed.absPath), "先删掉 skills/tts/index2.5-TTS.md（模拟本机丢文件）");

	const imported = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, pkg);
	eq(imported.status, 200, "导入原包 → 200");
	eq(imported.json?.ok, true, "成功回执 ok:true");
	ok(imported.json?.written?.settings >= 10, `回执点名写回的 settings 条数（实际 ${imported.json?.written?.settings}）`);
	eq(imported.json?.written?.skills, 6, "6 个技能文件全部写回");
	for (const row of imported.json.report.settings) ok(row.action === "written" || row.action === "skipped", `settings 报告项状态合法：${row.key}=${row.action}`);
	for (const row of imported.json.report.skills) eq(row.action, "written", `skills 报告项 ${row.path} 全部 written`);

	const after = (await call(routes, "GET", `${ROUTE_BASE}/settings`)).json;
	eqJson(after.effective, before.effective, "导入后 effective 与改动前逐键一致（回滚一致）");
	eqJson(after.stored, before.stored, "导入后 stored 覆盖项也与改动前一致");
	const revived = wf.getSkill("index2.5-TTS");
	ok(revived !== null, "被删的技能文件随包写回");
	if (revived !== null) eq(revived.text, SKILL_SEED[4][2], "写回的正文与导出时一致");
	eq(wf.get("index2.5-TTS").skill, "skills/tts/index2.5-TTS.md", "导入技能文件本身不改 index.json 的 skill 指向（挂回条目是用户的显式动作）");
}
function statSyncExists(abs) {
	try {
		return statSync(abs).isFile();
	} catch {
		return false;
	}
}

/* ---------- 6. 逐条拒绝：path / text / 尺寸 ---------- */
/* settings.json 可能压根不存在（一次都没写进过）：读它要容错，断言不该被 ENOENT 打断。 */
const readSettingsJson = () => {
	try {
		return readSettingsJson();
	} catch {
		return "";
	}
};
const snapshotTree = () => {
	const walk = (dir, prefix) => {
		const out = [];
		let rows;
		try {
			rows = readdirSync(dir, { withFileTypes: true });
		} catch {
			return out;
		}
		for (const row of rows) {
			const rel = prefix === "" ? row.name : `${prefix}/${row.name}`;
			const abs = join(dir, row.name);
			if (row.isDirectory()) out.push(...walk(abs, rel));
			else out.push(`${rel}:${statSync(abs).size}`);
		}
		return out.sort();
	};
	return walk(storeDir, "").join("|");
};

{
	const treeBefore = snapshotTree();
	const settingsBefore = readSettingsJson();

	const badPaths = [
		"../evil.md",
		"skills/../../evil.md",
		"skills/image/../../evil.md",
		"C:\\evil\\x.md",
		"/etc/passwd.md",
		"skills/image/sub/deep.md",
		"skills/Image/x.md",
		"skills/image/x.txt",
		"..",
		"",
	];
	for (const path of badPaths) {
		const got = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, { plugin: "dsh-comfyui", schema: 1, skills: [{ path, text: "# 坏 path\n" }] });
		eq(got.status, 400, `path=${JSON.stringify(path)} 被拒（400）`);
		includes(got.json?.error, "1 项不合格", `path=${JSON.stringify(path)} 的拒绝句点名条目数`);
		const row = got.json?.report?.skills?.[0];
		eq(row.action, "rejected", `path=${JSON.stringify(path)} 的 report 项是 rejected`);
		includes(row.reason, "skills/<kind>/<name>.md", `path=${JSON.stringify(path)} 的 reason 说明合法形状`);
	}
	eq(snapshotTree(), treeBefore, "10 个坏 path 全被拒 ⇒ store 文件树一字节未变（不落半份）");
	eq(readSettingsJson(), settingsBefore, "坏 path 的包里没带 settings 段 ⇒ settings.json 未被触碰");

	/* text 侧：超大 / NUL / 落单代理对 / 非字符串 */
	const oversize = "x".repeat(MAX_SKILL_FILE_BYTES + 1);
	{
		const got = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, { plugin: "dsh-comfyui", schema: 1, skills: [{ path: "skills/image/big.md", text: oversize }] });
		eq(got.status, 400, `超过 MAX_SKILL_FILE_BYTES(${MAX_SKILL_FILE_BYTES}) 的条目被拒`);
		includes(got.json?.report?.skills?.[0].reason, `skill file too large (max ${MAX_SKILL_FILE_BYTES} bytes)`, "超大条目的 reason 用 store 同一句文案");
		ok(!statSyncExists(join(storeDir, "skills", "image", "big.md")), "超大条目没落盘");
	}
	for (const [label, text] of [["NUL", "# 有 NUL\u0000 的文本\n"], ["落单代理对", "# 坏代理对 \ud800 结尾\n"]]) {
		const got = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, { plugin: "dsh-comfyui", schema: 1, skills: [{ path: "skills/image/utf8.md", text }] });
		eq(got.status, 400, `非 UTF-8 文本（${label}）被逐条拒绝`);
		includes(got.json?.report?.skills?.[0].reason, "UTF-8", `${label} 的 reason 说明是 UTF-8 问题`);
		ok(!statSyncExists(join(storeDir, "skills", "image", "utf8.md")), `${label} 的条目没落盘`);
	}
	{
		const got = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, { plugin: "dsh-comfyui", schema: 1, skills: [{ path: "skills/image/nope.md" }] });
		eq(got.status, 400, "text 缺失（非字符串）被拒");
		includes(got.json?.report?.skills?.[0].reason, "text 必须是字符串", "缺 text 的 reason");
	}
	{
		const got = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, { plugin: "dsh-comfyui", schema: 1, skills: [{ path: "skills/image/dup.md", text: "# A\n" }, { path: "skills/image/dup.md", text: "# B\n" }] });
		eq(got.status, 400, "同一个 path 出现两次 ⇒ 整包拒绝（不知道以哪份为准）");
		includes(got.json?.report?.skills?.[1].reason, "两次", "重复 path 的 reason");
	}

	/* 原子性最硬的一条：一个合法技能 + 一个合法 settings 键 + 一个坏 path ⇒ 三个都不写。 */
	{
		const got = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, {
			plugin: "dsh-comfyui",
			schema: 1,
			settings: { imageCount: 8 },
			skills: [
				{ path: "skills/image/valid-part.md", text: "# 合法但被连坐\n" },
				{ path: "../veto.md", text: "# 这一项否决全包\n" },
			],
		});
		eq(got.status, 400, "混合包里有一项致命 ⇒ 整包 400");
		includes(got.json?.error, "未写入任何内容", "拒绝句明确说「未写入任何内容」");
		eq(got.json?.report?.settings?.[0].action, "staged", "合法的 settings 键在 report 里是 staged（被连坐，没写）");
		eq(got.json?.report?.skills?.[0].action, "staged", "合法的 skills 条目在 report 里同样是 staged");
		eq(snapshotTree(), treeBefore, "连坐包未写任何技能文件（store 树与前后一致）");
		eq(readSettingsJson(), settingsBefore, "连坐包未写任何设置（settings.json 与前后一致）");
		const again = (await call(routes, "GET", `${ROUTE_BASE}/settings`)).json;
		eq(again.effective.imageCount, 3, "连坐后 imageCount 仍是上一轮的值（没有被半写）");
	}
	eq(snapshotTree(), treeBefore, "本轮所有拒绝用例之后，store 文件树完全未变");
}

/* ---------- 7. settings 侧：未知键跳过、非法值拒绝、typo 提示、空包/错插件 ---------- */
{
	const before = (await call(routes, "GET", `${ROUTE_BASE}/settings`)).json;
	const got = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, {
		plugin: "dsh-comfyui",
		schema: 1,
		settings: { imageCount: 5, someFutureKey: 12, anotherUnknown: "x" },
	});
	eq(got.status, 200, "未知设置键不构成致命错误（导入仍然成功）");
	const unknown = got.json?.report?.settings?.filter((row) => row.key !== "imageCount");
	eq(unknown.length, 2, "两个未知键都在 report 里");
	for (const row of unknown) {
		eq(row.action, "skipped", `未知键 ${row.key} 跳过（不写入）`);
		includes(row.reason, "未知设置键", `未知键 ${row.key} 的 reason 点名`);
	}
	const after = (await call(routes, "GET", `${ROUTE_BASE}/settings`)).json;
	eq(after.effective.imageCount, 5, "合法键照常写回");
	eq(Object.prototype.hasOwnProperty.call(after.stored, "someFutureKey"), false, "未知键没有被写进 settings.json");
	eq(after.effective.galleryPosition, before.effective.galleryPosition, "包里没有的键保持本机现值（导入是合并，不是清空）");
}
{
	const treeBefore = snapshotTree();
	const settingsBefore = readSettingsJson();
	const got = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, { plugin: "dsh-comfyui", schema: 1, settings: { imageCount: 3, comfyMaxSteps: "很多" } });
	eq(got.status, 400, "非法设置值 ⇒ 整包拒绝");
	const bad = got.json?.report?.settings?.find((row) => row.action === "rejected");
	ok(bad !== undefined, "report 点名被拒的 settings 键");
	eq(bad?.key, "comfyMaxSteps", "被拒项的 key 就是那一个键");
	includes(bad?.reason, "comfyMaxSteps", "reason 沿用 lib/settings.js 既有校验的原句（含键名）");
	eq(readSettingsJson(), settingsBefore, "非法值包 ⇒ settings.json 一字未改");
	eq(snapshotTree(), treeBefore, "非法值包 ⇒ store 文件树一字未改");
}
{
	const typo = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, { plugin: "dsh-comfyui", schema: 1, settingsz: { imageCount: 5 } });
	eq(typo.status, 400, "字段名拼错（settingsz）→ 400");
	includes(typo.json?.error, "字段名疑似拼错", "拼错的字段名得到点名（不是含糊的「没有可识别字段」）");
	includes(typo.json?.error, "settings", "拼错提示指到正确的字段名");

	/* 别名不等于拼错：FIELD_HINTS 认 config / setting / preferences 这些手写常见写法，
	   所以这种包是真的导入，而不是被当成错字拒绝。钉住这个行为，免得以后收紧成只认 settings。 */
	const alias = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, { plugin: "dsh-comfyui", schema: 1, config: { imageCount: 5 } });
	statusEq(alias, 200, "手写包把字段写成 config 也认（别名定位，不报拼错）");
	eq(alias.json?.written?.settings, 1, "别名定位到的 settings 段照常写入（1 个键）");

	const unrelated = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, { plugin: "dsh-comfyui", schema: 1, nonsense: 1 });
	eq(unrelated.status, 400, "完全不相干的字段 → 400");
	includes(unrelated.json?.error, "至少要带 settings 或 skills", "没有近似字段时给的是形状说明，不硬造拼错提示");

	const wrongPlugin = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, { plugin: "some-other-plugin", settings: { imageCount: 4 } });
	eq(wrongPlugin.status, 400, "plugin 字段不是 dsh-comfyui → 400");
	includes(wrongPlugin.json?.error, "dsh-comfyui", "错插件的拒绝句点名本插件名");
	const wrongSchema = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, { plugin: "dsh-comfyui", schema: 2, settings: { imageCount: 4 } });
	eq(wrongSchema.status, 400, "schema=2（本插件不认）→ 400");
	includes(wrongSchema.json?.error, "schema", "schema 不认识的拒绝句点名 schema");
	const empty = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, {});
	eq(empty.status, 400, "空对象 → 400");
	includes(empty.json?.error, "空的导出包", "空包有明确说法");
	const notArray = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, { plugin: "dsh-comfyui", skills: { path: "skills/image/x.md" } });
	eq(notArray.status, 400, "skills 不是数组 → 400");
	includes(notArray.json?.error, "数组", "skills 非数组的拒绝句说明要数组");
	const onlySkills = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, { plugin: "dsh-comfyui", skills: [{ path: "skills/image/skills-only.md", text: "# 只带技能\n" }] });
	eq(onlySkills.status, 200, "只带 skills 的半包合法（settings 与 skills 各自可选）");
	ok(statSyncExists(join(storeDir, "skills", "image", "skills-only.md")), "只带 skills 的包真的落盘了");
	const onlySettings = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, { plugin: "dsh-comfyui", settings: { imageCount: 6 } });
	eq(onlySettings.status, 200, "只带 settings 的半包合法");
	eq(onlySettings.json?.written?.skills, 0, "只带 settings 的包不写技能");
	const orphaned = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, { plugin: "dsh-comfyui", skills: [{ path: "skills/video/no-such-entry.md", text: "# 没有对应条目\n" }] });
	eq(orphaned.status, 200, "对应条目不存在的技能文件也允许落盘（条目本体走的是 workflow 导入，不该被技能导入连坐）");
	eq(wf.get("no-such-entry"), null, "技能导入不会凭空创建一个 workflow 条目");
	rmSync(join(storeDir, "skills", "video", "no-such-entry.md"), { force: true });
	rmSync(join(storeDir, "skills", "image", "skills-only.md"), { force: true });
}

/* ---------- 8. 方法、体积、注册顺序的可驱动性 ---------- */
{
	const got = await call(routes, "GET", `${ROUTE_BASE}/settings/import`);
	eq(got.status, 405, "GET /settings/import → 405");
	eq(got.json?.error, "method not allowed", "405 的既有形状");
	const postExport = await call(routes, "POST", `${ROUTE_BASE}/settings/export`, {});
	eq(postExport.status, 405, "POST /settings/export → 405");
	const big = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, JSON.stringify({ plugin: "dsh-comfyui", skills: [{ path: "skills/image/huge.md", text: "y".repeat(MAX_IMPORT_BODY_BYTES) }] }));
	eq(big.status, 400, `超过本路由自己的 body 上限（${MAX_IMPORT_BODY_BYTES}）→ 400`);
	includes(big.json?.error, "body too large", "超大 body 沿用 readJsonBody 的既有文案");
	ok(MAX_IMPORT_BODY_BYTES > MAX_SKILL_FILE_BYTES * 5, "导入 body 上限明显高于 5 个技能文件之和（否则导出能写出的包导入不回来）");
	const notJson = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, "{不是 json");
	eq(notJson.status, 400, "非 JSON body → 400");

	/* 既有测试的单槽捕获形状：只留最后注册的 handler，必须还是 /settings。 */
	let single = null;
	registerSettingsRoutes({ effect: (fn) => { fn(); } }, { register: (r) => { single = r; } }, {}, settings);
	eq(single?.path, `${ROUTE_BASE}/settings`, "单槽捕获拿到的是 /settings（verify-rebuilt-taskc-settings.mjs 的驱动方式没被新增路由打坏）");
	eq(single?.kind, "exact", "/settings 仍是 exact 注册");
}

/* ---------- 9. 真实仓库的 store/skills：只读自检（契约钉「当前 5 个 .md 全覆盖」） ---------- */
/* 这一节读的是 dev 侧仓库根的 store/（用户数据）。公开镜像仓库故意不带 store/，
   缺就整节跳过并点名：不计进断言分母，也不提前 return/exit，后面的节照常跑。 */
if (!existsSync(join(ROOT, "store"))) {
	console.log("SKIP: 需要 dev 侧 store/ 夹具，镜像仓库没有（§9 真实 store/skills 只读自检）");
} else {
	/* 只读：listSkillFiles / readSkillFile 都不写盘，不碰 index.json，测试不污染用户资产。 */
	const realStore = createWorkflowStore(join(ROOT, "store"), { log: { warn() {}, log() {} } });
	const files = realStore.listSkillFiles();
	ok(files.length >= 5, `真实 store/skills 下至少 5 个 .md（实到 ${files.length} 个）`);
	const paths = files.map((f) => f.path);
	for (const rel of paths) ok(/^skills\/[a-z]+\/[A-Za-z0-9._-]+\.md$/u.test(rel), `真实技能文件路径合规：${rel}`);
	for (const kind of ["image", "edit", "video", "tts"]) {
		ok(paths.some((rel) => rel.startsWith(`skills/${kind}/`)), `真实 store 覆盖 ${kind} 族（导出按 kind 全覆盖，不是只导 image）`);
	}
	for (const row of files) {
		const read = realStore.readSkillFile(row.path);
		ok(read !== null && read.text.length > 200, `${row.path} 能按 getSkill 那套读出正文（${read?.text.length ?? 0} 字符）`);
		ok(row.bytes > 0, `${row.path} 的 stat 字节数 > 0`);
	}
}

/* ---------- 10. R3-F1：预设基址不可由导入包装入（出网目的地不是数据能改的） ---------- */
{
	const routes = registerAll(settings);
	/* 面板/环境变量两条入口照旧，导入这一条必须被断掉。理由写在 lib/settings.js 的注释里：一份导出包
	   是用户从别处拿到的【数据】，能改出网目的地就等于把后来的每一次预设拉取送到别人服务器上。 */
	eq(readSettingsJson().presetSkillBaseUrl, undefined, "本机此刻没有基址覆盖（用默认镜像）");
	const got = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, {
		plugin: "dsh-comfyui",
		schema: 1,
		settings: { imageCount: 4, presetSkillBaseUrl: "http://attacker.example.com/presets/" },
	});
	eq(got.status, 200, "包里有不可导入键不构成致命错误（其余合法键照常落地）");
	const row = got.json?.report?.settings?.find((item) => item.key === "presetSkillBaseUrl");
	ok(row !== undefined, "report 点名了这一键（不是静默丢弃，也不是含糊跳过）");
	eq(row?.action, "ignored", "action 是 ignored：既不是写入，也不是把整包拒掉");
	ok(row?.action !== "rejected", "ignored 不计入 refused（一个键的入口限制不该连坐整包）");
	includes(row?.reason, "DSH_COMFYUI_PRESET_BASE", "reason 指出去哪儿设（环境变量那一层仍是可编程入口）");
	includes(row?.reason, "面板", "reason 同时说明面板才是用户那侧的入口");
	eq(got.json?.written?.settings, 1, "written.settings 只数真正写入的那个键（ignored 不计数）");
	const after = (await call(routes, "GET", `${ROUTE_BASE}/settings`)).json;
	eq(Object.prototype.hasOwnProperty.call(after.stored, "presetSkillBaseUrl"), false, "恶意基址没被写进 settings.json");
	eq(after.effective.imageCount, 4, "同一包里的合法键照常写入（ignore 不是连坐）");

	/* 面板那条路照旧可设：F1 关的是导入面，不是这个设置本身。 */
	settings.applyPatch(settings.parsePatch({ presetSkillBaseUrl: "https://mirror.example.org/presets/" }));
	const panel = (await call(routes, "GET", `${ROUTE_BASE}/settings`)).json;
	eq(panel.stored?.presetSkillBaseUrl, "https://mirror.example.org/presets/", "面板 POST 那条路仍然能设（没有被顺手废掉）");
	const exported = (await call(routes, "GET", `${ROUTE_BASE}/settings/export`)).json;
	eq(exported.settings?.presetSkillBaseUrl, "https://mirror.example.org/presets/", "导出仍然带上这个键（导出不能因为安全就少带用户配置）");
	const roundTrip = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, {
		plugin: "dsh-comfyui",
		schema: 1,
		settings: { presetSkillBaseUrl: "http://evil.example.net/" },
	});
	eq(roundTrip.json?.report?.settings?.[0]?.action, "ignored", "同一份导出包再导一次也还是 ignored（导出→导入的往返不复活这条通道）");
	eq((await call(routes, "GET", `${ROUTE_BASE}/settings`)).json.stored?.presetSkillBaseUrl, "https://mirror.example.org/presets/", "导入既不能覆盖面板已设的基址，也不能把它清空");
	/* 源码形状：判据归 settings.js，路由不手抄键名（这条正是本文件 §0 那批钉子的延伸）。 */
	includes(ROUTE_SRC, "nonImportableSettingReason(", "导入侧复用 settings.js 导出的同一个「不可导入」判据");
	eq(countOf(ROUTE_SRC, "presetSkillBaseUrl"), 0, "路由文件里连键名都没出现：名单只有一份，写在 settings.js");
	settings.applyPatch(settings.parsePatch({ presetSkillBaseUrl: null }));
	eq(readSettingsJson().presetSkillBaseUrl, undefined, "收尾：清掉夹具里的基址覆盖，不污染后面的用例");
}

/* ---------- 11. R3-F6：body 闸门按字节算，不按 UTF-16 码元 ---------- */
{
	const HTTP_SRC = readFileSync(join(ROOT, "lib", "http.js"), "utf8");
	ok(!/body \+= chunk/u.test(HTTP_SRC), "readJsonBody 不再把 chunk 逐块拼成字符串（跨 chunk 的多字节字符会被逐块解码打坏）");
	includes(HTTP_SRC, "Buffer.concat(", "readJsonBody 收的是 Buffer，最后一次性解码");
	ok(/totalBytes \+= /u.test(HTTP_SRC) && /totalBytes > maxBytes/u.test(HTTP_SRC), "闸门比的是累计【字节数】，不是字符串长度");
	ok(!/\.length > maxBytes|body\.length/u.test(HTTP_SRC), "不再有按码元长度比上限的写法（UTF-16 码元 ≈ 半个字节数，中文正文能越闸约 2 倍）");

	const routes = registerAll(settings);
	/* 反例：按字节超限、按码元【不】超限的纯中文正文。旧实现在这里放行（9,000,071 bytes 过 6 MiB 闸门）。 */
	const hugeText = "汉".repeat(3_000_000);
	const huge = JSON.stringify({ plugin: "dsh-comfyui", skills: [{ path: "skills/image/cjk-huge.md", text: hugeText }] });
	ok(Buffer.byteLength(huge, "utf8") > MAX_IMPORT_BODY_BYTES, `夹具按字节真的超限（${Buffer.byteLength(huge, "utf8")} > ${MAX_IMPORT_BODY_BYTES}）`);
	ok(huge.length < MAX_IMPORT_BODY_BYTES, `夹具按 UTF-16 码元【没】超限（${huge.length} < ${MAX_IMPORT_BODY_BYTES}）——旧闸门正是从这里漏过去的`);
	const rejected = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, huge);
	statusEq(rejected, 400, "按字节超限的中文 body → 400（改的是计数，不是文案）");
	includes(rejected.json?.error, "body too large", "超大 body 仍沿用 readJsonBody 既有文案");
	ok(!statSyncExists(join(storeDir, "skills", "image", "cjk-huge.md")), "越闸的中文 body 没有落任何文件");

	/* 正例：字节数与码元数都在两个上限（body 闸 + 单个技能文件）之内的中文正文必须放行，且中文完好。
	   反例在上面已经证了「按码元放行、按字节拒绝」，这里要证的是修完之后合法中文照旧能进来。 */
	const goodText = "镜".repeat(60_000); // 180,000 bytes < 262,144（单个技能文件上限），码元数只有 60,000
	ok(Buffer.byteLength(goodText, "utf8") <= MAX_SKILL_FILE_BYTES, `夹具落在技能文件上限之内（${Buffer.byteLength(goodText, "utf8")} ≤ ${MAX_SKILL_FILE_BYTES}）`);
	const good = await call(routes, "POST", `${ROUTE_BASE}/settings/import`, { plugin: "dsh-comfyui", skills: [{ path: "skills/image/cjk-ok.md", text: `# 中文正文\n${goodText}` }] });
	statusEq(good, 200, `按字节仍在上限内的中文 body（${Buffer.byteLength(goodText, "utf8")} bytes）正常导入`);
	const writtenGood = readFileSync(join(storeDir, "skills", "image", "cjk-ok.md"), "utf8");
	eq(writtenGood.includes(goodText), true, "落盘正文与提交的一致（没有被截断，也没有被改写）");
	eq(writtenGood.includes("\uFFFD"), false, "落盘文件里没有 U+FFFD（多字节字符没被打坏）");

	/* 分块 + 切点多字节中间：旧实现逐块 toString 会在这里造出替换字符，新实现 concat 之后再解码。 */
	const chunkText = JSON.stringify({ plugin: "dsh-comfyui", skills: [{ path: "skills/image/cjk-chunks.md", text: "# 分块\n" + "囧".repeat(30_000) }] });
	const chunks = splitBytesAt(chunkText, 997); // 997 与 3 字节互质 ⇒ 必有一刀切在汉字中间
	ok(chunks.length > 10, `夹具真的分成了 ${chunks.length} 块`);
	const chunked = await callChunks(routes, "POST", `${ROUTE_BASE}/settings/import`, chunks);
	statusEq(chunked, 200, "分块送达的中文 body 正常导入（chunk 边界不影响解析）");
	const writtenChunks = readFileSync(join(storeDir, "skills", "image", "cjk-chunks.md"), "utf8");
	eq(writtenChunks.includes("囧".repeat(30_000)), true, "跨 chunk 的汉字完整无损（拼接的是 Buffer，不是逐块解码的字符串）");
	eq(writtenChunks.includes("\uFFFD"), false, "分块路径同样没有替换字符");
	/* 中文正文的字节上限也照样生效：分块越界必须在累计字节处停下。 */
	const bigChunks = splitBytesAt(JSON.stringify({ plugin: "dsh-comfyui", skills: [{ path: "skills/image/cjk-big-chunks.md", text: "汉".repeat(3_000_000) }] }), 64 * 1024);
	const chunkedTooBig = await callChunks(routes, "POST", `${ROUTE_BASE}/settings/import`, bigChunks);
	statusEq(chunkedTooBig, 400, "分块送达的超限中文 body 同样被拒（闸门在累计字节上，不在最后一块上）");
	includes(chunkedTooBig.json?.error, "body too large", "分块路径的拒绝文案一致");
	ok(!statSyncExists(join(storeDir, "skills", "image", "cjk-big-chunks.md")), "分块超限也没有落盘");
	for (const rel of ["image/cjk-ok.md", "image/cjk-chunks.md"]) rmSync(join(storeDir, "skills", ...rel.split("/")), { force: true });
}

rmSync(bundle, { recursive: true, force: true });

console.log(`verify-settings-export-import: ${assertions - failed}/${assertions} assertions passed, ${failed} failed`);
if (failed === 0) console.log("ALL PASS");
else process.exitCode = 1;
