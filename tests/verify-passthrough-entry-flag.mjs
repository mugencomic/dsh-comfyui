/* verify-passthrough-entry-flag.mjs — 0.8.1 需求 2.2：中文透传改为「条目表权威」（t1）
 *
 * 真机症状：面板里 image_minimax_h3_image_t2i 与 image_minimax_h3_image_edit 那两格【从没勾过】
 * （passthroughZh 只有 krea2-t2i / qwen2.1 / qwen2.1-edit / qwen21-edit4slot 四行 true），但模型端
 * 收到 6 行 PASSTHROUGH，于是用户的中文被原样透传进 minimax 那两条链（它们自带改写管线，用户本意是
 * 让管线改写）。根因：lib/settings.js 的 entryPassthroughFlag 在条目没有行时回退 legacy 的
 * <kind>PassthroughZh 布尔 —— 真机 settings.json 里 imagePassthroughZh:true / editPassthroughZh:true
 * 把这两条没勾的条目抬成 on。面板（client/index.js 读 effective.passthroughZh 整表，没有行＝未勾选）
 * 与后端口径不一致就是这个 bug。修完的口径：整表存在（且形状可信）时【没有行就是关】；
 * 只有整表缺失/形状不可信时才回退 kind 布尔（兼容没有表的老文件 —— lib/workflow-migrate.js 的
 * seedZhMapFromLegacy 会在整表为空时把老布尔换算成条目行，所以真机那份文件永远不会被这次改动波及）。
 *
 * 全程离线：写盘只进 os.tmpdir() 的 mkdtemp；对随包 settings.json 只做读取，前后 sha256 必须一致。
 *
 * 盯的五件事：
 *  §1 纯函数 entryPassthroughFlag 的完整真值表：有表缺行=false（kind legacy=true 也不抬）、
 *     行 true=true（kind legacy=false 也压）、行 false=false、无表回退 legacy、空表 {} 也算有表、
 *     形状不可信（非对象 / 数组 / 值不是布尔 / 空条目名）⇒ 回退 legacy、kind 之间不串台、幽灵条目=false。
 *  §2 settings store 层（临时 settings.json）同一口径：resolvePassthroughEntryFlag 三档 +
 *     resolvePassthroughZhMap 原样回读 + view().effective.passthroughZh 与后端判定逐条目一致（面板/后端同源）。
 *  §3 真机 settings.json 只读证明：期望从被读文件本身推导（这份 tracked 文件会被用户面板实时改写，
 *     不写死「四行 true」这类快照）—— 表可信时全条目扫描 flag === 表行（没勾不被 legacy 布尔抬、
 *     勾过的不被收紧误伤、没在表里的 ⇒ off）；整份文件 sha256 前后一致（本套件没写用户配置）。
 *  §4 模型可见面（index.js 只调用、不改动）：勾选状态同样从真机文件推导 —— 勾过的条目回执带 =on、
 *     段落宣布；没勾的回执空串、段落不宣布；PASSTHROUGH 行数 === 勾过的条目数；再用临时夹具钉
 *     「表里有 true 行就宣布」的正向开关语义。
 *  §5 兼容：没有整表的老文件走 kind 布尔（行为逐字节不变）；seedZhMapFromLegacy 在整表为空时把老布尔
 *     换算成条目行（换算后条目档结果与原 legacy 结果一致）；整表非空时它原样返回 null 且不动表。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ZH_MAP_KEY, createSettingsStore, entryPassthroughFlag, sanitizeZhMap } from "../lib/settings.js";
import { seedZhMapFromLegacy } from "../lib/workflow-migrate.js";
import { createWorkflowStore } from "../lib/workflows.js";
import { passthroughZhNote, passthroughZhSection } from "../index.js";
/* 0.9.5 t21：§3/§4/§5 原本读的是【工作区活 settings.json + 活 store/】。那两份都是运行副本——用户在
   ComfyUI 面板里勾一次透传格、或重命名一次条目，文件当场被改写（t10 全量回归里本套件那条红正是这样来的：
   用户把 krea2-t2i 的勾取消了）。判定口径本身一字未改：期望值仍从「被读的那份文件」推导，只是那份盘换成
   tests/fixtures/0.9.5-bundled-data 里冻住的出厂件，套件不再跟着用户面板漂。 */
import { FIXTURE_SETTINGS_DIR, FIXTURE_STORE_DIR, fixtureLiveDriftNote, fixtureSelfCheck } from "./fixtures/0.9.5-bundled-data/bundled-fixture.mjs";

const BUNDLE_DIR = resolve(join(dirname(fileURLToPath(import.meta.url)), ".."));
const QUIET = { warn() {}, log() {}, error() {} };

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
const sha256Of = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

const tmpRoot = mkdtempSync(join(tmpdir(), "t1-passthrough-"));
try {
	/* ---------------------------------------------------------------- §1 纯函数真值表 */
	{
		// 有表、条目没行、legacy 布尔为 true —— 这一条就是真机那两个 minimax 条目的形状，修之前它返回 true
		const stored = { [ZH_MAP_KEY]: { "krea2-t2i": true }, imagePassthroughZh: true, editPassthroughZh: true };
		eq(entryPassthroughFlag(stored, "image_minimax_h3_image_t2i", "image"), false, "§1 有表缺行 ⇒ false，kind legacy=true 也不抬（2.2 的核心断言）");
		eq(entryPassthroughFlag(stored, "image_minimax_h3_image_edit", "edit"), false, "§1 同一张表下的 edit 条目同理，editPassthroughZh=true 也不抬");
		eq(entryPassthroughFlag(stored, "krea2-t2i", "image"), true, "§1 有表且行 true ⇒ on");
		eq(entryPassthroughFlag({ [ZH_MAP_KEY]: { a: false }, imagePassthroughZh: true }, "a", "image"), false, "§1 行 false ⇒ off，kind legacy=true 也压得住（勾选表说了算）");
		eq(entryPassthroughFlag({ [ZH_MAP_KEY]: { a: true }, imagePassthroughZh: false }, "a", "image"), true, "§1 行 true ⇒ on，kind legacy=false 也抬得动");
		// 整表缺失 ⇒ 回退 legacy（老文件兼容层，逐字节行为不变）
		eq(entryPassthroughFlag({ imagePassthroughZh: true }, "whatever", "image"), true, "§1 没有整表时仍回退 legacy imagePassthroughZh=true（老文件兼容）");
		eq(entryPassthroughFlag({ imagePassthroughZh: false }, "whatever", "image"), false, "§1 没有整表且 legacy false ⇒ off");
		eq(entryPassthroughFlag({}, "whatever", "image"), false, "§1 什么键都没有 ⇒ off（缺省就是关）");
		eq(entryPassthroughFlag({ [ZH_MAP_KEY]: undefined, editPassthroughZh: true }, "x", "edit"), true, "§1 表键存在但值是 undefined ⇒ 等同没有表，仍走 legacy");
		// 空表也算有表：面板清空后的形状，此时所有条目必须未勾选，后端不许再靠 legacy 抬
		eq(entryPassthroughFlag({ [ZH_MAP_KEY]: {}, imagePassthroughZh: true }, "a", "image"), false, "§1 空表 {} 也算有表 ⇒ 全 off（面板清空后两侧都得关）");
		// 形状不可信 ⇒ sanitizeZhMap 判 null ⇒ 回退 legacy（脏表不能让整条链哑火）
		eq(entryPassthroughFlag({ [ZH_MAP_KEY]: { a: "yes" }, imagePassthroughZh: true }, "a", "image"), true, "§1 表里出现非布尔值 ⇒ 整表视为不可信，回退 legacy（不是把该条目当 false）");
		eq(entryPassthroughFlag({ [ZH_MAP_KEY]: ["a"], imagePassthroughZh: true }, "a", "image"), true, "§1 表是数组 ⇒ 不可信，回退 legacy");
		eq(entryPassthroughFlag({ [ZH_MAP_KEY]: null, imagePassthroughZh: true }, "a", "image"), true, "§1 表是 null ⇒ 等同没有表，回退 legacy");
		eq(entryPassthroughFlag({ [ZH_MAP_KEY]: { "": true }, imagePassthroughZh: true }, "", "image"), true, "§1 空条目名的表 ⇒ 不可信，回退 legacy");
		// kind 不串台：image 的 legacy true 不抬 edit 条目；表里的行也只按条目名匹配，与 kind 无关
		eq(entryPassthroughFlag({ imagePassthroughZh: true }, "some-edit", "edit"), false, "§1 回退层按自己的 kind 取布尔：imagePassthroughZh 不抬 edit 条目");
		eq(entryPassthroughFlag({ [ZH_MAP_KEY]: { "some-edit": true } }, "some-other", "edit"), false, "§1 表按条目名匹配，别的条目的行不串到自己身上");
		eq(entryPassthroughFlag({ [ZH_MAP_KEY]: { a: true } }, "ghost", "image"), false, "§1 store 里不存在的幽灵条目名 ⇒ false（表里没有就是没勾）");
		eqJson(sanitizeZhMap({ a: true, b: false }), { a: true, b: false }, "§1 sanitizeZhMap 对照：合法表原样");
		eq(sanitizeZhMap({ a: "true" }), null, "§1 sanitizeZhMap 对照：非布尔值 ⇒ null（这就是 §1 上面回退 legacy 的判据）");
		eq(sanitizeZhMap(undefined), null, "§1 sanitizeZhMap 对照：没有表 ⇒ null（回退层的开关）");
	}

	/* ---------------------------------------------------------------- §2 store 层同口径 */
	{
		const dir = join(tmpRoot, "settings-store");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({ imagePassthroughZh: true, editPassthroughZh: true, [ZH_MAP_KEY]: { "fx-on": true, "fx-off": false } }),
		);
		const store = createSettingsStore(dir, { log: QUIET });
		eq(store.resolvePassthroughEntryFlag("fx-on", "image"), true, "§2 行 true ⇒ on");
		eq(store.resolvePassthroughEntryFlag("fx-off", "image"), false, "§2 行 false ⇒ off");
		eq(store.resolvePassthroughEntryFlag("fx-none", "image"), false, "§2 有表缺行 ⇒ false（store 层与纯函数同一个判据）");
		eq(store.resolvePassthroughEntryFlag("fx-none", "edit"), false, "§2 同上，edit kind 也不被 editPassthroughZh:true 抬");
		eqJson(store.resolvePassthroughZhMap(), { "fx-on": true, "fx-off": false }, "§2 resolvePassthroughZhMap 原样回读（面板拿的就是这张表）");
		const view = store.view({});
		eqJson(view.effective[ZH_MAP_KEY], { "fx-on": true, "fx-off": false }, "§2 view().effective.passthroughZh 与存储一致（面板据此渲染勾选框）");
		for (const name of ["fx-on", "fx-off", "fx-none"]) {
			const panelSays = view.effective[ZH_MAP_KEY][name] === true;
			eq(store.resolvePassthroughEntryFlag(name, "image"), panelSays, `§2 面板与后端对条目 "${name}" 的判定必须一致（2.2 的口径统一）`);
		}
		// 面板当场勾上一个条目（PATCH 写行）⇒ 后端立刻跟着变，不需要重载
		store.applyPatch({ [ZH_MAP_KEY]: { "fx-on": true, "fx-off": false, "fx-none": true } });
		eq(store.resolvePassthroughEntryFlag("fx-none", "image"), true, "§2 面板勾上后（写进行里）后端立即变 on（动态读，无缓存）");
		store.applyPatch({ [ZH_MAP_KEY]: {} });
		eq(store.resolvePassthroughEntryFlag("fx-on", "image"), false, "§2 面板清空整表 ⇒ 全关（空表也算有表，legacy 不再抬）");
	}

	/* ---------------------------------------------------------------- §3 随包 settings.json（只读，期望从文件本身推导） */
	{
		/* 夹具自检：这一节的每一条都靠这份文件，先把夹具钉住（缺文件/字节变了都要点名）。 */
		const fxCheck = fixtureSelfCheck();
		ok(fxCheck.ok, `前置：随包出厂夹具 ${fxCheck.files} 枚逐字节对得上清单（${fxCheck.problems.slice(0, 3).join("；") || "无异常"}）`);
		for (const driftNote of fixtureLiveDriftNote(BUNDLE_DIR)) console.log(`NOTE: ${driftNote}`);
		const realPath = join(FIXTURE_SETTINGS_DIR, "settings.json");
		ok(existsSync(realPath), "§3 随包 settings.json 存在（真机那份）");
		const hashBefore = sha256Of(realPath);
		const stored = JSON.parse(readFileSync(realPath, "utf8"));
		/* 期望值从被读文件本身推导，不写死「四行 true」这样的真机快照 —— 这份 tracked 文件会被用户面板
		   实时改写（用户就把 krea2-t2i 取消勾了）。口径不变：表可信时条目档是唯一权威，flag 必须等于表行
		   （没勾就是 off，legacy 布尔抬不动；勾了就是 on）——这正是 0.8.1 2.2 修的 bug 的反向钉。 */
		const realZhMap = sanitizeZhMap(stored[ZH_MAP_KEY]);
		const trusted = realZhMap !== null;
		ok(trusted, "§3 真机条目表形状可信（sanitize 非 null ⇒ 走条目档；不可信才回退 legacy，那条行为 §1 已钉）");
		// 对照前提从文件推导：legacy 布尔是多少就按多少对照 —— 表可信时它们不影响任何 flag（这正是 2.2 的口径）。
		const legacySaysOn = stored.imagePassthroughZh === true || stored.editPassthroughZh === true;
		const expectOn = (name, kind) => (trusted ? realZhMap[name] === true : stored[`${kind}PassthroughZh`] === true);
		const realStore = createSettingsStore(FIXTURE_SETTINGS_DIR, { log: QUIET });
		// 真机症状回归钉（数据推导）：image_minimax_h3_image_t2i / image_minimax_h3_image_edit ——
		// 修之前就是这两条没勾却被 legacy imagePassthroughZh/editPassthroughZh 抬成了 on。
		for (const [name, kind] of [["image_minimax_h3_image_t2i", "image"], ["image_minimax_h3_image_edit", "edit"]]) {
			eq(realStore.resolvePassthroughEntryFlag(name, kind), expectOn(name, kind), `§3 真机：条目 "${name}" 的 flag 必须等于表行（legacy=${legacySaysOn ? "true 也不抬" : "false"}；没勾 ⇒ off，勾了 ⇒ on）`);
		}
		// 全条目扫描：store 里每一条的 flag 都等于它在表里的行（勾过的不被收紧误伤，没勾的不被抬，没在表里的 ⇒ off）。
		const realEntries = createWorkflowStore(FIXTURE_STORE_DIR, { log: QUIET }).list();
		ok(realEntries.length >= 8, `§3 真机 workflow store 非空（拿到 ${realEntries.length} 条）`);
		for (const entry of realEntries) {
			eq(realStore.resolvePassthroughEntryFlag(entry.name, entry.kind), expectOn(entry.name, entry.kind), `§3 真机全扫描：条目 "${entry.name}"（${entry.kind}）flag === 表行`);
		}
		eq(entryPassthroughFlag(realStore.readStored(), "minimax-h3-video", "video"), expectOn("minimax-h3-video", "video"), "§3 纯函数跑真机 stored 同结果（routes/回执/面板三处同源）");
		eq(sha256Of(realPath), hashBefore, "§3 本套件对真机 settings.json 前后 sha256 一致（只读，没写用户配置）");
	}

	/* ---------------------------------------------------------------- §4 模型可见面（index.js 只调用） */
	{
		const realSettings = createSettingsStore(FIXTURE_SETTINGS_DIR, { log: QUIET });
		const realWfStore = createWorkflowStore(FIXTURE_STORE_DIR, { log: QUIET });
		const entriesFor = (kind) => realWfStore.list().filter((entry) => entry.kind === kind);
		/* 勾选状态从真机文件本身推导，不写死「krea2-t2i 勾着」这类快照（这份文件会被用户面板实时改写）。
		   正/负两条语义保持真验：勾过的条目回执带 =on、段落宣布；没勾的回执空串、段落不宣布；
		   PASSTHROUGH 行数 === 勾过的条目数（多宣布、漏宣布都红）。 */
		const storedLive = JSON.parse(readFileSync(join(FIXTURE_SETTINGS_DIR, "settings.json"), "utf8"));
		const liveZhMap = sanitizeZhMap(storedLive[ZH_MAP_KEY]) ?? {};
		const allEntries = realWfStore.list();
		const onEntries = allEntries.filter((entry) => liveZhMap[entry.name] === true);
		ok(onEntries.length >= 1, `§4 真机表里有勾过的条目（${onEntries.length} 个）—— 正向断言才有意义（全空表时正向语义由本节末尾的 mock 夹具钉）`);
		for (const entry of onEntries) {
			ok(passthroughZhNote(realSettings, entry.name, entry.kind).includes("=on"), `§4 勾过的条目 "${entry.name}" 回执仍带 =on（正向没被削掉）`);
		}
		const section = passthroughZhSection(realSettings, entriesFor);
		const lineCount = section.split("\n").filter((line) => line.startsWith("PASSTHROUGH(")).length;
		eq(lineCount, onEntries.length, "§4 模型端 PASSTHROUGH 行数 === 真机表里勾过的条目数（条目档是唯一开关）");
		for (const entry of onEntries) {
			ok(section.includes(`PASSTHROUGH(entry "${entry.name}"`), `§4 段落里仍宣布勾过的 "${entry.name}"`);
		}
		// 负向：没勾的条目（无行/行 false）回执必须是空串、段落不得宣布 —— 真机症状（minimax 两条没勾却被宣布）就钉在这里。
		for (const entry of allEntries) {
			if (liveZhMap[entry.name] === true) continue;
			eq(passthroughZhNote(realSettings, entry.name, entry.kind), "", `§4 未勾选条目 "${entry.name}" 回执空串（回执里不再出现 =on）`);
			ok(!section.includes(`PASSTHROUGH(entry "${entry.name}"`), `§4 段落里不再宣布未勾选的 "${entry.name}"`);
		}
		// 面板当场勾上 minimax 那条 ⇒ 段落必须长出这一行（条目档是唯一开关，收紧没把它焊死）
		const dir = join(tmpRoot, "settings-mock");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ imagePassthroughZh: true, [ZH_MAP_KEY]: { "krea2-t2i": true, "image_minimax_h3_image_t2i": true } }));
		const mock = createSettingsStore(dir, { log: QUIET });
		const mockSection = passthroughZhSection(mock, entriesFor);
		ok(mockSection.includes('PASSTHROUGH(entry "image_minimax_h3_image_t2i"'), "§4 表里有 true 行就宣布：条目档是开关，本卡只是不再凭空抬");
		ok(!mockSection.includes('PASSTHROUGH(entry "qwen2.1"'), "§4 这张 mock 表刻意不带 qwen2.1 ⇒ 它不被宣布：宣布与否只看表里的行，与 legacy 布尔无关");
	}

	/* ---------------------------------------------------------------- §5 老文件兼容与一次性换算 */
	{
		const dir = join(tmpRoot, "settings-legacy");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ imagePassthroughZh: true, editPassthroughZh: false }));
		const legacyStore = createSettingsStore(dir, { log: QUIET });
		eqJson(legacyStore.resolvePassthroughZhMap(), {}, "§5 老文件（没有整表）读出来是空表");
		eq(legacyStore.resolvePassthroughEntryFlag("anything-image", "image"), true, "§5 没有整表 ⇒ 仍按 legacy imagePassthroughZh=true（0.7.2 老文件行为不变）");
		eq(legacyStore.resolvePassthroughEntryFlag("anything-edit", "edit"), false, "§5 同上，edit 的 legacy 是 false");
		const seeded = seedZhMapFromLegacy(legacyStore, [{ name: "anything-image", kind: "image" }, { name: "anything-edit", kind: "edit" }], { warn() {}, log() {}, error() {} });
		eqJson(seeded, { "anything-image": true }, "§5 seedZhMapFromLegacy 把 legacy 布尔换算成条目行（只给 true 的 kind 播种）");
		eq(legacyStore.resolvePassthroughEntryFlag("anything-image", "image"), true, "§5 换算之后条目档结果与原 legacy 结果一致（老用户不受影响）");
		eq(legacyStore.resolvePassthroughEntryFlag("anything-edit", "edit"), false, "§5 换算没有凭空多出 on");
		eq(legacyStore.resolvePassthroughEntryFlag("brand-new-image", "image"), false, "§5 换算之后表就是权威：新加的条目默认未勾选（这正是 2.2 要的口径）");
		// 真机那种「表里已有行」的文件：换算原样跳过，不写、不改（所以这次口径收紧不会改动用户配置）
		const realPath = join(FIXTURE_SETTINGS_DIR, "settings.json");
		const hashBefore = sha256Of(realPath);
		const realStore = createSettingsStore(FIXTURE_SETTINGS_DIR, { log: QUIET });
		const realEntries = createWorkflowStore(FIXTURE_STORE_DIR, { log: QUIET }).list().map((entry) => ({ name: entry.name, kind: entry.kind }));
		ok(realEntries.length >= 8, `§5 真机 store 条目清单非空（拿到 ${realEntries.length} 条）`);
		eq(seedZhMapFromLegacy(realStore, realEntries, { warn() {}, log() {}, error() {} }), null, "§5 真机：整表已有行 ⇒ seedZhMapFromLegacy 返回 null（不写用户文件）");
		eq(sha256Of(realPath), hashBefore, "§5 真机 settings.json 在这一步之后仍然一字未改");
	}
} finally {
	rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
}

console.log(`verify-passthrough-entry-flag: ${checks} checks, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
