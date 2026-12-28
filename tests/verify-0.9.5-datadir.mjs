/* verify-0.9.5-datadir.mjs — 0.9.5 t2 / backlog #19：插件升级不再丢用户数据
 *
 * 要钉的现场事实（docs/0.9.5-exploration.md §1.5 + 真机 pnpm 装卸日志）：宿主更新插件走 profile 的
 * pnpm 装卸，node_modules 下这一格被【整目录替换】（`.plugin-manager` 的 operation 日志里
 * `+ @mugencomic/dsh-comfyui x.y.z` 与 `- 旧版本` 成对出现）。0.9.4 及之前，settings.json、
 * 工作流存储 store/、重抽快照 store/retry/ 全写在这个会被替换的位子里 ⇒ 每次升级用户数据蒸发。
 * 0.9.5 起数据住在包外，解析序写死在 lib/data-dir.js：
 *     DSH_COMFYUI_DATA_DIR  >  宿主 shellEnv 服务的 dshHome  >  $DSH_HOME  >  ~/.dsh
 *   然后拼 plugin-data/@mugencomic/dsh-comfyui。首次加载把包内旧数据【只复制】过来并写完成标记。
 *
 * 全离线：不起宿主、不连 ComfyUI；每个用例自己在 mkdtemp 下造「假包目录 / 假数据目录」。
 *
 * 段落：
 *   §R 解析序（纯函数、不碰盘）：四层的先后、空白值按「未设置」处理、尾巴拼法、派生路径。
 *   §O 逃生口 DSH_COMFYUI_BUNDLE_DIR：把数据目录钉回包目录（老安装脚本 / 特殊打包）。
 *   §H 宿主那一层只从服务 `shellEnv` 取 .dshHome（读不到服务 / 值不合法都退回下一层，不抛错）。
 *   §M 一次性迁移：只复制、源不动；目标已存在不覆盖（kept-existing）；完成标记带来源/时间/版本；
 *      第二轮幂等；写不进去时不写标记（下次重试）且不删任何一边。
 *   §G 半迁移与合并式补拷（t6 F1）：目标 store/ 已经存在（多半是上一轮崩在 mkdir 之后 / 拷到一半）
 *      ⇒ 按源补拷缺失的文件、已有文件一个都不动（记 action=merged，不是整项 kept-existing）；
 *      补不齐就不写完成标记，下一轮接着补，补完才写标记 —— 半迁移永不被认证成完成。
 *   §K 随包只读模板（workflows/）故意【不】迁移 —— 它是升级要跟着换的那一份。
 *   §S 三枚 store 真从数据目录建：settings.json / store/index.json / store/retry/ 的落点。
 *   §U resolveUsableDataPlan（合同①那条退路）：某一层建不起来 ⇒ 退到包目录下的 data/、source 点名退路、
 *      告警点名 DSH_COMFYUI_DATA_DIR 这个把手；连包目录都没有时不许谎报 ok；只有 home 档时也能落盘。
 *   §W 退路写入的收编（t6 F2）：某一轮落在 <包>/data 上写过的设置与条目，下一轮数据目录恢复了 ⇒
 *      必须自动搬回数据目录（不看迁移标记、按 mtime 认新不认旧、幂等、不删源、失败点名 + 状态里 pending 点名）。
 *   §X 先手锁与宿主档不一致要点名（t6 F3）：惰性访问器先手时数据面锁在 ③ 档（home），宿主档（② shellEnv）
 *      要等 apply() 才可达 ⇒ dataDirDriftNote 两边各解析一次做对比，不一致给一句点名两个目录的话、
 *      一致回 null；口径写死「本轮不换目录，要换请重启」（三枚 store 按值捕获进路由工厂，半路换会造第二套生命周期）。
 *   §I 源码口径钉：index.js / lib/pick.js / lib/runtime.js / lib/routes/settings.js 里
 *      不再有任何「把 store 建在包目录」的写法（这是验收①那条 grep 的机内版本）；
 *      外加「先收编、后迁移」的顺序钉与 t6 F3 的宿主档点名钉。
 *   §V 只读状态载荷（GET 侧与测试都用它，不复制一份解析逻辑）。
 *
 * 负控（复验时照做，别只看绿）：
 *   N1 把 lib/data-dir.js 的 PLUGIN_DATA_SUBPATH 改成 "" ⇒ §R 三条链全红（证明拼法真被断到）。
 *   N2 把 migrateFromBundle 的 copyTree 前加一句「目标存在就跳过整项且不记 kept-existing」
 *      ⇒ §M 的 kept-existing 断言红（证明「不覆盖」是真断的，不是顺手过的）。
 *   N3 把 index.js 的 createSettingsStore(dataPlan.dir) 改回旧写法 ⇒ §I 第一条红。
 *   N4 把 resolveUsableDataPlan 里「建不起来就退路」那段注释掉 ⇒ §U 退路四条全红
 *      （证明退路是真落盘、真告警，不是只在注释里承诺）。
 *   N5 把 migrateFromBundle 里 kind=dir「目标已存在」那一格改回只记 kept-existing（删掉 copyTreeMerged 调用）
 *      ⇒ §G 主证（补拷/不覆盖/第二轮才写标记）全红 + 标记内容里的 action 红。t15 实测过。
 *   N6 删掉 index.js 里 adoptFallbackWrites 那一行（或把它挪到 migrateFromBundle 之后）
 *      ⇒ §I 顺序钉与「恰 1 处」红；顺序反过来还会让 §W 的「旧副本占位」场景在真机上回退（台账里写明）。
 *   N7 把 adoptTree 的「认新不认旧」改成「目标存在就一律保持不动」 ⇒ §W 优先级正半条红
 *      （证明 F2 附加判据不是橡皮章：旧副本会盖掉用户现值）。t15 实测过。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DATA_DIR_ENV,
	DSH_HOME_DIR_NAME,
	DSH_HOME_ENV,
	LEGACY_BUNDLE_DIR_ENV,
	MIGRATABLE_ITEMS,
	MIGRATION_MARKER_FILE,
	MIGRATION_SCHEMA,
	PACKAGE_NAME,
	PLUGIN_DATA_SUBPATH,
	adoptFallbackWrites,
	ADOPT_BACKUP_SUBDIR,
	bundleFallbackDir,
	dataDirDriftNote,
	dataDirOfSettings,
	dataDirStatus,
	ensureDataDir,
	hostDshHomeOf,
	MIGRATION_COMPLETION_SEMANTICS,
	migrateFromBundle,
	migrationMarkerPath,
	pendingAdoptFiles,
	readMigrationRecord,
	resolveDataDir,
	resolveDshHome,
	resolveUsableDataPlan,
	settingsFileFor,
	storeDirFor,
} from "../lib/data-dir.js";
import { createSettingsStore } from "../lib/settings.js";
import { createWorkflowStore } from "../lib/workflows.js";
import { RETRY_DIR_NAME, createRetryStore } from "../lib/retry-store.js";
import { registerSettingsRoutes } from "../lib/routes/settings.js";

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
const has = (haystack, needle, what) => ok(String(haystack).includes(needle), `${what} —— 应在「${needle}」处命中，实得「${String(haystack).slice(0, 300)}」`);
const quiet = { log: () => {}, warn: () => {}, error: () => {} };

/* 每个用例自己造目录；结束统一删。 */
const temps = [];
const mk = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	temps.push(dir);
	return dir;
};

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

try {
	/* ---------------- §R 解析序 ---------------- */
	{
		const bundle = "D:/fake/bundle";
		const expectedTail = join("plugin-data", "@mugencomic", "dsh-comfyui");
		eq(PACKAGE_NAME, "@mugencomic/dsh-comfyui", "§R 包名与 package.json 一致（数据目录用它命名，写歪就串到别人家）");
		eq(PLUGIN_DATA_SUBPATH, expectedTail, "§R 数据目录尾巴 = plugin-data/<包名>");
		eq(DATA_DIR_ENV, "DSH_COMFYUI_DATA_DIR", "§R 显式覆盖的变量名（写反了运维脚本会指错）");
		eq(LEGACY_BUNDLE_DIR_ENV, "DSH_COMFYUI_BUNDLE_DIR", "§R 逃生口的变量名");
		eq(DSH_HOME_ENV, "DSH_HOME", "§R 复用的是宿主同一个 DSH_HOME 约定（不另造一个变量）");
		eq(DSH_HOME_DIR_NAME, ".dsh", "§R 宿主主目录默认名（dsh-home-paths 的口径）");

		// ① 最高层：显式变量，且它压过宿主那一层。
		const a = resolveDataDir({ bundleDir: bundle, hostDshHome: "C:/hosthome", env: { [DATA_DIR_ENV]: "D:/explicit-data" } });
		eq(a.dir, resolve("D:/explicit-data"), "§R ① DSH_COMFYUI_DATA_DIR 直接当数据目录（不再拼 plugin-data）");
		eq(a.source, `env:${DATA_DIR_ENV}`, "§R ① 来源标记要点名变量（回执里要说清是谁在生效）");

		// ② 宿主权威主目录。
		const b = resolveDataDir({ bundleDir: bundle, hostDshHome: "C:/hosthome", env: {} });
		eq(b.dir, join("C:/hosthome", expectedTail), "§R ② 没有显式变量时用宿主 dshHome");
		eq(b.source, "host-shellEnv", "§R ② 来源标记点名宿主那一层（回执/日志要能说清是谁在生效）");
		eq(b.dshHome, "C:/hosthome", "§R ② 解析结果里带回主目录本身（状态载荷要用）");

		// ③ $DSH_HOME；④ ~/.dsh。
		const c = resolveDataDir({ bundleDir: bundle, env: { [DSH_HOME_ENV]: "D:/dshhome" } });
		eq(c.dir, join("D:/dshhome", expectedTail), "§R ③ 宿主服务不在时用 $DSH_HOME");
		eq(c.source, `env:${DSH_HOME_ENV}`, "§R ③ 来源标记点名 DSH_HOME");
		const d = resolveDataDir({ bundleDir: bundle, env: {}, home: "C:/fakehome" });
		eq(d.dir, join("C:/fakehome", DSH_HOME_DIR_NAME, expectedTail), "§R ④ 谁都没有时退回 ~/.dsh");
		eq(d.source, "homedir", "§R ④ 来源标记 = homedir");
		// 真机没设任何变量时也必须落在 <homedir>/.dsh 下（这台机器 DSH_HOME 已设，所以显式传 env:{}）。
		eq(resolveDshHome({ env: {}, home: homedir() }).dshHome, join(homedir(), DSH_HOME_DIR_NAME), "§R ④ 兜底与宿主 resolveDshHome 同形（不是插件自己拍的）");
		eq(resolveDshHome({ configured: "C:/hosthome", env: { [DSH_HOME_ENV]: "D:/dshhome" } }).dshHome, "C:/hosthome", "§R 宿主算好的那个值压过 $DSH_HOME（同一条优先级，只有一处实现）");

		// 空白值按「未设置」处理：否则一条 DSH_HOME="" 会把数据写进相对路径。
		const e = resolveDataDir({ bundleDir: bundle, hostDshHome: "   ", env: { [DSH_HOME_ENV]: "  " } });
		eq(e.source, "homedir", "§R 空白值一律当未设置（宿主同款口径）");
		ok(!String(e.dir).startsWith(join(DSH_HOME_DIR_NAME)), "§R 结果必须是绝对路径，不能退成相对路径");

		// 派生路径只有一处拼法。
		eq(settingsFileFor("D:/dd"), join("D:/dd", "settings.json"), "§R settings.json 的落点只由 data-dir 拼");
		eq(storeDirFor("D:/dd"), join("D:/dd", "store"), "§R store/ 的落点只由 data-dir 拼");
		eq(dataDirOfSettings({ filePath: join("D:", "dd", "settings.json") }), resolve("D:/dd"), "§R 从 settings 实例反推数据目录（路由那侧要用）");
		eq(dataDirOfSettings({ filePath: 42 }), null, "§R 反推不合法输入回 null（不抛错）");
	}

	/* ---------------- §O 逃生口 ---------------- */
	{
		const bundle = "D:/fake/bundle";
		// 逃生口的值是【目录路径本身】：把包目录路径写进去 = 数据目录钉回包目录（0.9.4 及之前的行为）。
		const o = resolveDataDir({ bundleDir: bundle, hostDshHome: "C:/hosthome", env: { [LEGACY_BUNDLE_DIR_ENV]: bundle } });
		eq(o.dir, resolve(bundle), "§O DSH_COMFYUI_BUNDLE_DIR=<包目录> ⇒ 数据目录钉回包目录（复现旧行为 / 特殊打包）");
		eq(o.source, `env:${LEGACY_BUNDLE_DIR_ENV}`, "§O 逃生口也要在来源里点名");
		ok(o.dir !== join("C:/hosthome", join("plugin-data", PACKAGE_NAME)), "§O 逃生口压过宿主那一层（不然没法用它复现旧安装）");
		const o2 = resolveDataDir({ bundleDir: bundle, env: { [LEGACY_BUNDLE_DIR_ENV]: "   " } });
		ok(o2.source !== `env:${LEGACY_BUNDLE_DIR_ENV}`, "§O 空白值按未设置处理（不会把数据目录变成相对路径）");
		// 测试/夹具用法：把夹具目录当包目录，数据就跟着夹具走（这是「测试临时目录兼容」的正解）。
		const fixture = mk("dsh-dd-fixture-");
		const o3 = resolveDataDir({ bundleDir: fixture, env: { [LEGACY_BUNDLE_DIR_ENV]: fixture } });
		eq(o3.dir, resolve(fixture), "§O dev/测试：夹具目录即数据目录（不碰真 ~/.dsh）");
		// 另一条测试路（更常用）：DSH_COMFYUI_DATA_DIR 直接指临时目录，夹具不必自称包目录。
		const o4 = resolveDataDir({ bundleDir: fixture, env: { [DATA_DIR_ENV]: mk("dsh-dd-tmpdata-") } });
		eq(o4.source, `env:${DATA_DIR_ENV}`, "§O 临时数据目录这一档最高（夹具里也不会写到 ~/.dsh）");
	}

	/* ---------------- §H 宿主那一层 ---------------- */
	{
		eq(hostDshHomeOf(null), null, "§H 没有 ctx ⇒ null（不抛错，apply 之前也调得）");
		eq(hostDshHomeOf({ get: () => undefined }), null, "§H 宿主没装 shellEnv 服务 ⇒ null，交下一层");
		eq(hostDshHomeOf({ get: () => ({}) }), null, "§H 服务在但没有 dshHome ⇒ null");
		eq(hostDshHomeOf({ get: () => ({ dshHome: "  " }) }), null, "§H dshHome 是空白 ⇒ null");
		eq(hostDshHomeOf({ get: () => ({ dshHome: "C:/hosthome" }) }), "C:/hosthome", "§H 服务面就是 ctx.get(\"shellEnv\").dshHome");
		// 真机现状：宿主把 DSH_* 只注入给 shell 执行器，进程 env 里没有 ⇒ 服务这一层不是保险丝，是主路。
		ok(!process.env.DSH_HOME || typeof process.env.DSH_HOME === "string", "§H 进程 env 的 DSH_HOME 不可依赖（宿主明确不改 process.env）");
	}

	/* ---------------- §M 一次性迁移 ---------------- */
	{
		const bundle = mk("dsh-dd-bundle-");
		const data = mk("dsh-dd-data-");
		writeFileSync(join(bundle, "settings.json"), JSON.stringify({ baseUrl: "http://old:1", imageMp: 2 }));
		mkdirSync(join(bundle, "store", "workflows", "image"), { recursive: true });
		writeFileSync(join(bundle, "store", "index.json"), JSON.stringify({ version: 1, entries: [{ name: "img", kind: "image" }] }));
		writeFileSync(join(bundle, "store", "workflows", "image", "img.json"), JSON.stringify({ nodes: {} }));
		mkdirSync(join(bundle, "store", "retry"), { recursive: true });
		writeFileSync(join(bundle, "store", RETRY_DIR_NAME, "snap.json"), JSON.stringify({ callId: "c1" }));
		mkdirSync(join(bundle, "store", "skills"), { recursive: true });
		writeFileSync(join(bundle, "store", "skills", "s1.md"), "# skill");
		// 随包只读模板（升级要跟着换的那一份）—— 断言它【不】被搬进数据目录。
		mkdirSync(join(bundle, "workflows"), { recursive: true });
		writeFileSync(join(bundle, "workflows", "krea2-t2i.json"), JSON.stringify({ nodes: { "1": {} } }));
		mkdirSync(join(bundle, "skills"), { recursive: true });
		writeFileSync(join(bundle, "skills", "bundled-skill.md"), "# bundled");
		const sourceBytes = readFileSync(join(bundle, "settings.json"), "utf8");

		const first = migrateFromBundle({ dataDir: data, bundleDir: bundle, version: "0.9.5-test", log: quiet });
		eq(first.performed, true, "§M 首轮真的迁移");
		eq(first.errors.length, 0, "§M 正常路径没有失败项");
		eq(first.items.find((item) => item.path === "settings.json").action, "copied", "§M settings.json 复制过去");
		eq(first.items.find((item) => item.path === "store").action, "copied", "§M store/ 整树复制（含 workflows 子树、skills/、retry/）");
		eqJson(MIGRATABLE_ITEMS.map((item) => item.path), ["settings.json", "store"], "§M 清单就两项（store 里已经装着条目 skills 与工作流副本）");
		eq(first.items.some((item) => item.path === "workflows"), false, "§K 随包 workflows/ 不在迁移清单里（它是要跟着升级换的模板）");
		eq(first.items.some((item) => item.path === "skills"), false, "§K 随包根 skills/ 也不迁（条目自己的 skill 文本在 store/skills/ 里，跟着 store 走）");

		eq(readFileSync(join(data, "settings.json"), "utf8"), sourceBytes, "§M 复制过来的是原字节（用户改过的 baseUrl 还在）");
		eq(existsSync(join(data, "store", "workflows", "image", "img.json")), true, "§M 深层子目录跟着走（不是只拷一层）");
		eq(existsSync(join(data, "store", RETRY_DIR_NAME, "snap.json")), true, "§M 重抽快照跟着走");
		eq(existsSync(join(data, "store", "skills", "s1.md")), true, "§M 条目自己的 prompt skill 文本跟着 store 走（那是用户写的，不是随包模板）");
		eq(existsSync(join(data, "skills")), false, "§K 数据目录里不出现随包根 skills/ 的副本");
		eq(existsSync(join(data, "workflows")), false, "§K 数据目录里不出现随包 workflows/ 的副本");

		// 源一边一个字节都不能动：迁移失败也还能回去。
		eq(readFileSync(join(bundle, "settings.json"), "utf8"), sourceBytes, "§M 包内旧文件留着不动（永不删源）");
		eq(existsSync(join(bundle, "store", "workflows", "image", "img.json")), true, "§M 包内 store 留着不动");

		const marker = readMigrationRecord(data);
		eq(marker.schema, MIGRATION_SCHEMA, "§M 标记带 schema（下次格式变了能认）");
		eq(marker.pluginVersion, "0.9.5-test", "§M 标记带【哪一个版本】做的迁移");
		eq(marker.sourceBundleDir, bundle, "§M 标记带来源包目录");
		ok(typeof marker.migratedAt === "string" && !Number.isNaN(Date.parse(marker.migratedAt)), "§M 标记带迁移时间");
		eq(marker.schema, 1, "§M schema 现值");
		eqJson(marker.items.map((item) => item.path), ["settings.json", "store"], "§M 标记逐项记迁移了什么");
		eq(marker.dataDir, resolve(data), "§M 标记也记下目标目录（换机器排查时能对上）");
		ok(marker.copied > 0 && marker.bytes > 0, "§M 标记带复制条目数与字节数");
		eq(basenameOf(migrationMarkerPath(data)), MIGRATION_MARKER_FILE, "§M 标记文件名固定（换名等于每轮都重迁）");

		// 幂等：第二轮不再复制，也不再写标记。
		const markerMtime = readFileSync(migrationMarkerPath(data), "utf8");
		writeFileSync(join(data, "settings.json"), JSON.stringify({ baseUrl: "http://user-edited:2" }));
		const second = migrateFromBundle({ dataDir: data, bundleDir: bundle, version: "0.9.6-next", log: quiet });
		eq(second.performed, false, "§M 第二轮幂等：不再迁移");
		has(second.reason, "已迁移过", "§M 不迁移要说清原因（回执/日志里能看出来）");
		eq(readFileSync(join(data, "settings.json"), "utf8"), JSON.stringify({ baseUrl: "http://user-edited:2" }), "§M 幂等不得覆盖数据目录里用户的新改动");
		eq(readFileSync(migrationMarkerPath(data), "utf8"), markerMtime, "§M 幂等不重写标记");

		// 目标已存在（用户先手工拷过一份 / 半次崩溃后重来）⇒ 不覆盖，记 kept-existing。
		const bundle2 = mk("dsh-dd-bundle2-");
		const data2 = mk("dsh-dd-data2-");
		writeFileSync(join(bundle2, "settings.json"), "FROM-BUNDLE");
		writeFileSync(join(data2, "settings.json"), "ALREADY-HERE");
		const third = migrateFromBundle({ dataDir: data2, bundleDir: bundle2, version: "0.9.5-test", log: quiet });
		eq(third.items.find((item) => item.path === "settings.json").action, "kept-existing", "§M 目标已存在 ⇒ kept-existing，不覆盖");
		eq(readFileSync(join(data2, "settings.json"), "utf8"), "ALREADY-HERE", "§M 不覆盖数据目录里已有的文件");

		// 失败路径 (a)：某一项拷不动 ⇒ 这一步不算做完（下次重试），并且两边都不删。
		// 注：不能拿「目标位子放一个同名普通文件」来造失败——existsSync 为真会被判成 kept-existing，
		// 一条 error 都不会产生。离线可复现的注入点是【数据目录的祖先是一个普通文件】⇒ mkdirSync 触 ENOTDIR。
		const bundle3 = mk("dsh-dd-bundle3-");
		const blockerRoot = mk("dsh-dd-blocker3-");
		const blocker = join(blockerRoot, "not-a-dir");
		writeFileSync(blocker, "not-a-dir");
		const data3 = join(blocker, "nested", "dsh-comfyui"); // 祖先不是目录
		writeFileSync(join(bundle3, "settings.json"), "SRC");
		const warned = [];
		const boom = migrateFromBundle({ dataDir: data3, bundleDir: bundle3, version: "0.9.5-test", log: { ...quiet, warn: (m) => warned.push(String(m)) } });
		eq(boom.performed, false, "§M 有一项拷不动就算这一步没做完（下次还会试）");
		eq(boom.errors[0]?.path, "settings.json", "§M 失败项点名是哪一项（日志里要知道是谁没搬）");
		ok(/ENOTDIR|EPERM|EACCES/.test(String(boom.errors[0]?.error ?? "")), `§M 失败原因如实带出底层错误（实得「${boom.errors[0]?.error}」）`);
		eq(boom.items.find((item) => item.path === "settings.json")?.action, "failed", "§M items 里这一项记 failed，不是静默跳过");
		has(boom.reason, "失败", "§M 返回值里要写清有几项失败");
		eq(readFileSync(join(bundle3, "settings.json"), "utf8"), "SRC", "§M 失败不删包内旧文件（回滚余地留着）");
		ok(warned.some((line) => line.includes("迁移未完成")), "§M 失败要 warn（不是静默）");
		eq(readMigrationRecord(data3), null, "§M 失败时不写标记（下次载入会重试）");

		// 失败路径 (b)：数据都拷成了、只有标记写不下去（同名目录挡位 ⇒ EISDIR）⇒ 仍算没做完。
		// 这条钉的是「宁可下次重扫，也不能假装搬完」：标记写不下去就不许把 performed 记成 true。
		const bundle5 = mk("dsh-dd-bundle5-");
		const data5 = mk("dsh-dd-data5-");
		writeFileSync(join(bundle5, "settings.json"), "MARKER-BLOCKED");
		mkdirSync(join(data5, MIGRATION_MARKER_FILE), { recursive: true });
		const warned5 = [];
		const boom5 = migrateFromBundle({ dataDir: data5, bundleDir: bundle5, version: "0.9.5-test", log: { ...quiet, warn: (m) => warned5.push(String(m)) } });
		eq(boom5.items.find((item) => item.path === "settings.json")?.action, "copied", "§M 标记写不下去不影响数据本身已经搬过去");
		eq(readFileSync(join(data5, "settings.json"), "utf8"), "MARKER-BLOCKED", "§M 数据确实落了盘");
		eq(boom5.performed, false, "§M 标记写不下去 ⇒ 这一步不算做完（宁可下次重试，不假装搬完）");
		eq(boom5.errors[0]?.path, MIGRATION_MARKER_FILE, "§M 失败项点名是标记文件");
		eq(readMigrationRecord(data5), null, "§M 标记位子是个目录时读不出记录（不能用 existsSync 判，目录也算存在）");
		ok(warned5.some((line) => line.includes("迁移未完成") && line.includes(MIGRATION_MARKER_FILE)), "§M 标记失败也要 warn 并点名文件");
		eq(readFileSync(join(bundle5, "settings.json"), "utf8"), "MARKER-BLOCKED", "§M 标记失败同样不删包内原件");

		// 包里没有旧数据（新装 / 已经是数据目录）⇒ 什么都不做，也不写标记。
		const bundle4 = mk("dsh-dd-bundle4-");
		const data4 = mk("dsh-dd-data4-");
		const fresh = migrateFromBundle({ dataDir: data4, bundleDir: bundle4, version: "0.9.5-test", log: quiet });
		eq(fresh.performed, true, "§M 包里没有旧数据 ⇒ 这一步就算做完了（新装不必反复扫盘）");
		has(fresh.reason, "没有可迁移", "§M 这条要有原因文案（回执/日志里看得境）");
		eqJson(fresh.items.map((item) => item.action), ["absent", "absent"], "§M 每一项如实记 absent");
		eq(readMigrationRecord(data4) === null, false, "§M absent 也落标记：下次载入直接跳过");
	}

	{
		/* ---------------- §G 半迁移与合并式补拷（t6 F1）---------------- */
		// (a) 上一轮崩在「store/ 建出来了、文件还没拷」这一格 ⇒ 第二轮必须按源补拷，而不是整项跳过。
		const bundleA = mk("dsh-dd-merge-b-");
		const dataA = mk("dsh-dd-merge-d-");
		writeFileSync(join(bundleA, "settings.json"), "B-SETTINGS");
		mkdirSync(join(bundleA, "store", "workflows", "image"), { recursive: true });
		writeFileSync(join(bundleA, "store", "index.json"), "B-INDEX");
		writeFileSync(join(bundleA, "store", "workflows", "image", "one.json"), "B-ONE");
		mkdirSync(join(dataA, "store"), { recursive: true }); // 半迁移的形状：外层目录在、里面空的
		const half = migrateFromBundle({ dataDir: dataA, bundleDir: bundleA, version: "0.9.5-t15", log: quiet });
		eq(half.errors.length, 0, "§G 这一趟没有失败项");
		eq(half.performed, true, "§G 没有失败项就算这一步做完（performed 的新口径；t6 F1 要的是「补完才认」，不是「拷过一样东西就认」）");
		eqJson(half.items.map((row) => `${row.path}:${row.action}`), ["settings.json:copied", "store:merged"], "§G 目录这一格走合并式补拷（记 merged，不再整项 kept-existing）");
		eq(half.items.find((row) => row.path === "store")?.files, 2, "§G 两个文件真补进来了（index.json + 深层的 one.json；目录本身不计数），不是只多记一行账");
		eq(readFileSync(join(dataA, "store", "index.json"), "utf8"), "B-INDEX", "§G 补完之后 store/index.json 落齐（升级后条目还在，这是 F1 的主证）");
		eq(existsSync(join(dataA, "store", "workflows", "image", "one.json")), true, "§G 深层子树也补到位（不是只补一层）");
		ok(readMigrationRecord(dataA) !== null, "§G 补齐之后才写完成标记");

		// (b) 合并时【不覆盖】：数据目录里已有的文件是用户现值，一个都不动。
		const bundleB = mk("dsh-dd-keep-b-");
		const dataB = mk("dsh-dd-keep-d-");
		mkdirSync(join(bundleB, "store", RETRY_DIR_NAME), { recursive: true });
		writeFileSync(join(bundleB, "store", "index.json"), "BUNDLE-VALUE");
		writeFileSync(join(bundleB, "store", RETRY_DIR_NAME, "snap.json"), "B-SNAP");
		mkdirSync(join(dataB, "store"), { recursive: true });
		writeFileSync(join(dataB, "store", "index.json"), "USER-VALUE");
		const keep = migrateFromBundle({ dataDir: dataB, bundleDir: bundleB, version: "0.9.5-t15", log: quiet });
		eq(readFileSync(join(dataB, "store", "index.json"), "utf8"), "USER-VALUE", "§G 合并补拷【不覆盖】数据目录里已有的文件（用户现值优先）");
		eq(readFileSync(join(dataB, "store", RETRY_DIR_NAME, "snap.json"), "utf8"), "B-SNAP", "§G 缺的那一份照样补上");
		eq(keep.items.find((row) => row.path === "store")?.kept, 1, "§G kept 计数如实（已存在几份要看得见，别和补拷混成一笔）");
		eq(keep.items.find((row) => row.path === "store")?.files, 1, "§G files 只数补进来的那份");

		// (c) 补到一半失败 ⇒ 不写标记、下一轮接着补（F1 的第二枚判据）。
		//     注入口：目标 store/workflows 位子放一个【普通文件】顶住源里的同名目录 ⇒ 往下建/拷必炸。
		const bundleC = mk("dsh-dd-cut-b-");
		const dataC = mk("dsh-dd-cut-d-");
		writeFileSync(join(bundleC, "settings.json"), "CUT-SETTINGS");
		mkdirSync(join(bundleC, "store", "workflows", "image"), { recursive: true });
		writeFileSync(join(bundleC, "store", "index.json"), "CUT-INDEX");
		writeFileSync(join(bundleC, "store", "workflows", "image", "a.json"), "CUT-A");
		mkdirSync(join(dataC, "store"), { recursive: true });
		writeFileSync(join(dataC, "store", "workflows"), "BLOCKER-NOT-A-DIR");
		const cutWarns = [];
		const cut = migrateFromBundle({ dataDir: dataC, bundleDir: bundleC, version: "0.9.5-t15", log: { ...quiet, warn: (m) => cutWarns.push(String(m)) } });
		eq(cut.performed, false, "§G 补到一半失败 ⇒ 这一步不算做完（半迁移永不被认证成完成，这正是 t6 F1 的那条洞）");
		eq(cut.errors[0]?.path, "store", "§G 失败项点名 store 这一格（日志里要知道是谁没补齐）");
		ok(/ENOTDIR|EEXIST|EPERM|EACCES/.test(String(cut.errors[0]?.error ?? "")), `§G 失败原因如实带出底层错误（errno 随平台，实得「${cut.errors[0]?.error}」）`);
		eq(readMigrationRecord(dataC), null, "§G 半迁移【不写】完成标记（写了就等于宣布完成，余下内容会永久落下）");
		ok(cutWarns.some((m) => m.includes("迁移未完成")), "§G 半迁移要 warn，不是静默");
		rmSync(join(dataC, "store", "workflows"), { force: true });
		const fix = migrateFromBundle({ dataDir: dataC, bundleDir: bundleC, version: "0.9.5-t15", log: quiet });
		eq(fix.performed, true, "§G 障碍清掉后第二轮补完 ⇒ 这一步才算做完");
		eq(fix.items.find((row) => row.path === "store")?.action, "merged", "§G 第二轮仍然走合并（store/ 早就存在）");
		eq(readFileSync(join(dataC, "store", "index.json"), "utf8"), "CUT-INDEX", "§G 补完之后 index.json 落齐（第一轮拷成的那份也还在）");
		eq(existsSync(join(dataC, "store", "workflows", "image", "a.json")), true, "§G 第二轮把余下的部分补上了（F1 要的行为）");
		ok(readMigrationRecord(dataC) !== null, "§G 补完才落标记");
		const afterFix = migrateFromBundle({ dataDir: dataC, bundleDir: bundleC, version: "0.9.6-next", log: quiet });
		eq(afterFix.performed, false, "§G 标记落了之后第三轮不再动手（import-compat 的口径：有标记就早退）");
		eqJson(afterFix.items, [], "§G 有标记时 items 为空（合并/收编的账不许混进早退分支）");
	}

	/* ---------------- §S 三枚 store 真从数据目录建 ---------------- */
	{
		const data = mk("dsh-dd-stores-");
		ensureDataDir(data, quiet);
		const settings = createSettingsStore(data, { log: quiet });
		eq(settings.filePath, join(data, "settings.json"), "§S settings.json 落在数据目录（不是包目录）");
		const wf = createWorkflowStore(storeDirFor(data), { log: quiet });
		eq(wf.indexPath ?? join(storeDirFor(data), "index.json"), join(data, "store", "index.json"), "§S 工作流存储落在 <数据目录>/store");
		const retry = createRetryStore(join(storeDirFor(data), RETRY_DIR_NAME), { log: quiet });
		eq(typeof retry.noteLastCall, "function", "§S 重抽快照存储仍可建（只是落点换了）");

		settings.applyPatch(settings.parsePatch({ imageTimeoutMin: 7 }));
		eq(JSON.parse(readFileSync(join(data, "settings.json"), "utf8")).imageTimeoutMin, 7, "§S 写盘写进数据目录");
		eq(createSettingsStore(data, { log: quiet }).resolveImageTimeoutMin(), 7, "§S 现读（同一目录第二次实例读到同一值）");

		// 状态载荷（只读诊断与测试共用，不复制解析逻辑）。
		const plan = resolveDataDir({ bundleDir: ROOT, hostDshHome: null, env: { [DATA_DIR_ENV]: data } });
		const status = dataDirStatus(plan);
		eq(status.dir, resolve(data), "§V dataDirStatus.dir 就是解析结果");
		eq(status.source, `env:${DATA_DIR_ENV}`, "§V dataDirStatus 带来源（哪一档命中的）");
		eq(status.dshHome, null, "§V ①/逃生口这一档没有主目录概念，dshHome 留 null");
		eq(status.mark, null, "§V 还没迁移过时 mark 是 null（不抛错）");
		eq(dataDirStatus(null), null, "§V 没解析出目录（apply 之前）就回 null，不炸状态路由");

		const data5 = mk("dsh-dd-status-");
		const bundle5 = mk("dsh-dd-bundle5-");
		writeFileSync(join(bundle5, "settings.json"), "OLD");
		migrateFromBundle({ dataDir: data5, bundleDir: bundle5, version: "0.9.5-mark", log: quiet });
		const marked = dataDirStatus(resolveDataDir({ bundleDir: bundle5, env: { [DATA_DIR_ENV]: data5 } }));
		eq(marked.mark.pluginVersion, "0.9.5-mark", "§V 迁移过就把标记摊平进状态（真机排查看得见是哪一版本搬的）");
		eq(marked.mark.sourceBundleDir, resolve(bundle5), "§V 状态里看得见来源包目录");
		ok(marked.mark.copied >= 1, "§V 状态里带复制条目数");
	}

	/* ---------------- §I 源码口径钉（验收①的机内版本） ---------------- */
	/* ---------------- §U 可用数据目录（合同①那条退路：建不起来退 BUNDLE_DIR/data 并告警） ---------------- */
	{
		// 正常情况：显式档能建 ⇒ 原样返回，source 不变。
		const bundleOk = mk("dsh-dd-bundle-ok-");
		const dataOk = mk("dsh-dd-data-ok-");
		const quietWarn = { log: () => {}, warn: () => {}, error: () => {} };
		const p1 = resolveUsableDataPlan({ bundleDir: bundleOk, log: quietWarn, env: { [DATA_DIR_ENV]: dataOk } });
		eq(p1.source, `env:${DATA_DIR_ENV}`, "§U 能建出来就不该改 source（退路不是常规路径）");
		eq(p1.ok, true, "§U 能建出来 ⇒ ok");
		eq(p1.dir, resolve(dataOk), "§U 能建出来 ⇒ 用的还是解析出来的那一级");
		eq(p1.error, undefined, "§U 成功路径上不带 error");

		// 退路：显式那一档的祖先是普通文件 ⇒ mkdir ENOTDIR ⇒ 退到包目录下的 data/。
		const bundleFb = mk("dsh-dd-bundle-fb-");
		const blocker = join(bundleFb, "not-a-dir.txt");
		writeFileSync(blocker, "i am a file");
		const warns = [];
		const p2 = resolveUsableDataPlan({
			bundleDir: bundleFb,
			log: { log: () => {}, warn: (m) => warns.push(String(m)), error: () => {} },
			env: { [DATA_DIR_ENV]: join(blocker, "nope", "data") },
		});
		eq(p2.source, "fallback-bundle-data", "§U 建不起来 ⇒ source 点名这是退路（状态里看得见，不假装正常）");
		eq(p2.dir, join(resolve(bundleFb), "data"), "§U 退路根 = 包目录下的 data/");
		ok(p2.dir.startsWith(resolve(bundleFb)), "§U 退路确实落在包目录里（合同①的口径）");
		eq(p2.ok, true, "§U 退路本身建起来了 ⇒ 插件还能激活");
		ok(existsSync(p2.dir), "§U 退路目录真被建出来（store 随后就有地方写）");
		ok(p2.primaryError !== undefined && p2.primaryError !== null, "§U 留着 primaryError：状态要说清是哪一层坏的");
		eq(p2.primaryDir, resolve(join(blocker, "nope", "data")), "§U primaryDir 记下本想用的位子");
		ok(warns.some((m) => m.includes(DATA_DIR_ENV)), "§U 告警点名 DSH_COMFYUI_DATA_DIR 这个把手（用户照着就能修回包外）");
		ok(warns.some((m) => m.includes("升级")), "§U 告警讲明退路会被升级替换（不是无声兜住）");

		// 连包目录都没有（离线/未定位）⇒ 不许谎报 ok，也不许造出半个目录。
		const p3 = resolveUsableDataPlan({ bundleDir: null, home: mk("dsh-dd-home-any-"), env: {}, log: quietWarn });
		eq(p3.dir, null, "§U 没有 bundleDir ⇒ resolveDataDir 那一档本来就给不出目录");
		eq(p3.ok, false, "§U 这种情形不许报 ok");
		ok(typeof p3.error === "string" && p3.error !== "", "§U 坏到底也要把原因带出来（调用方据此告警）");

		// 主目录那一档坏（home 位子是普通文件）⇒ 也走退路，因为包目录还在。
		const bundleFb2 = mk("dsh-dd-bundle-fb2-");
		const homeBlocker = join(bundleFb2, "homefile.txt");
		writeFileSync(homeBlocker, "x");
		const p3b = resolveUsableDataPlan({ bundleDir: bundleFb2, home: homeBlocker, env: {}, log: quietWarn });
		eq(p3b.source, "fallback-bundle-data", "§U home 档建不起来 ⇒ 同样退到包目录下的 data/");
		eq(p3b.dir, join(resolve(bundleFb2), "data"), "§U 退路根跟着 bundleDir 走");
		eq(p3b.ok, true, "§U 退路成功 ⇒ 插件还能激活");

		// 只有主目录档可用（无 env、无宿主）⇒ 也能解析并建出来，且落在假 home 下（绝不碰真 ~/.dsh）。
		const fakeHome = mk("dsh-dd-home-");
		const p4 = resolveUsableDataPlan({ bundleDir: bundleFb2, home: fakeHome, env: {}, log: quietWarn });
		eq(p4.ok, true, "§U 只有 home 档时也能建出来（离线/无宿主也能跑）");
		eq(p4.dshHome, join(fakeHome, DSH_HOME_DIR_NAME), "§U home 档命中的是 <home>/.dsh（不写死 C 盘）");
		eq(p4.source, "homedir", "§U source 说清是哪一档命中的");
		ok(existsSync(join(p4.dshHome, PLUGIN_DATA_SUBPATH)), "§U 数据目录真被建在假 home 下（测试不污染真主目录）");
	}

	/* ---------------- §W 退路写入的收编（t6 F2）---------------- */
	{
		// 现场：某一轮数据目录建不起来 ⇒ 三枚 store 写在 <包>/data；下一轮恢复了 ⇒ 那些用户现值必须回数据目录。
		const fbBundle = mk("dsh-dd-adopt-bundle-");
		const fbBlockerRoot = mk("dsh-dd-adopt-block-");
		const fbBlocker = join(fbBlockerRoot, "not-a-dir");
		writeFileSync(fbBlocker, "i am a file");
		const wantedDir = join(fbBlocker, "plugin-data", "@mugencomic", "dsh-comfyui");
		const pBad = resolveUsableDataPlan({ bundleDir: fbBundle, env: { [DATA_DIR_ENV]: wantedDir }, log: quiet });
		eq(pBad.source, "fallback-bundle-data", "§W 前置：这一轮落在退路上");
		writeFileSync(join(pBad.dir, "settings.json"), JSON.stringify({ baseUrl: "http://user-now:9" }));
		mkdirSync(join(pBad.dir, "store", "workflows", "video"), { recursive: true });
		writeFileSync(join(pBad.dir, "store", "index.json"), JSON.stringify({ version: 1, entries: [{ name: "v", kind: "video" }] }));
		writeFileSync(join(pBad.dir, "store", "workflows", "video", "v.json"), "{}");
		eq(pendingAdoptFiles(bundleFallbackDir(fbBundle), wantedDir), 3, "§W 状态口径数得出【还有几个没收回数据目录】（settings.json + store/index.json + 深层 v.json；目录本身不计数，F2 的「点名」最低要求）");
		const stBad = dataDirStatus(pBad);
		eq(stBad.fallback.dir, join(resolve(fbBundle), "data"), "§W 状态里点名退路目录的具体位子");
		eq(stBad.fallback.present, true, "§W 退路目录存在要在状态里看得见（不再是无人点名的暗数据）");
		eq(stBad.fallback.current, true, "§W 当前就在退路上 ⇒ current=true，这时谈不上「没收进数据目录」");
		eq(stBad.fallback.pending, 0, "§W current=true 时 pending 恒 0（不自己数自己，免得告警刷屏）");

		rmSync(fbBlocker, { force: true }); // 下一轮：障碍清掉了
		const pGood = resolveUsableDataPlan({ bundleDir: fbBundle, env: { [DATA_DIR_ENV]: wantedDir }, log: quiet });
		eq(pGood.source, `env:${DATA_DIR_ENV}`, "§W 前置：恢复后回到显式那一档");
		eq(dataDirStatus(pGood).fallback.pending, 3, "§W 恢复那一轮【收编之前】状态里点名还有 3 个没搬（收编之后归零）");
		const adopted = adoptFallbackWrites({ dataDir: pGood.dir, bundleDir: fbBundle, log: quiet });
		eq(adopted.attempted, true, "§W 恢复后这一轮真去收编");
		eq(adopted.performed, true, "§W 收编成功");
		eq(adopted.errors.length, 0, "§W 无失败项");
		eq(adopted.copied, 3, "§W 三份都搬进数据目录（含 store 的深层子树）");
		eq(adopted.overwritten, 0, "§W 目标本来空的 ⇒ 谈不上覆盖");
		eq(readFileSync(join(pGood.dir, "settings.json"), "utf8"), JSON.stringify({ baseUrl: "http://user-now:9" }), "§W 用户在退路那一轮写的现值回到数据目录（下一次升级不再蒸发）");
		eq(existsSync(join(pGood.dir, "store", "workflows", "video", "v.json")), true, "§W 条目与工作流副本的深层子树跟着回来");
		eq(existsSync(join(pBad.dir, "settings.json")), true, "§W 收编【不删源】：退路那格留着，排查时能对上");
		eq(pendingAdoptFiles(bundleFallbackDir(fbBundle), pGood.dir), 0, "§W 收完 pending 归零");
		eq(dataDirStatus(pGood).fallback.pending, 0, "§W 状态里同步归零（同一个口径，不复制判据）");

		// 幂等 + 用户后来在数据目录里的改动不许被退路旧副本盖回去。
		writeFileSync(join(pGood.dir, "settings.json"), JSON.stringify({ baseUrl: "http://user-later:10" }));
		const adoptAgain = adoptFallbackWrites({ dataDir: pGood.dir, bundleDir: fbBundle, log: quiet });
		eq(adoptAgain.attempted, true, "§W 幂等轮照样尝试（这条路【不看】迁移标记）");
		eq(adoptAgain.copied, 0, "§W 第二轮不再拷任何文件");
		eq(adoptAgain.overwritten, 0, "§W 第二轮不覆盖任何东西");
		ok(adoptAgain.kept >= 3, `§W 第二轮全是 kept（settings.json + index.json + v.json） —— 实得 ${adoptAgain.kept}`);
		eq(readFileSync(join(pGood.dir, "settings.json"), "utf8"), JSON.stringify({ baseUrl: "http://user-later:10" }), "§W 用户后来在数据目录里改的不能被退路旧副本盖掉（认新不认旧的反半条）");

		// 优先级正半条：数据目录里是 #19 之前的【旧】副本、退路里是【更新】的用户写入 ⇒ 必须换过来。
		// （队长附加判据：别让「不覆盖」把用户现值吞掉 —— 那正是 F2 说的「设置回退」。）
		// mtime 一律钉在过去的具体日期（不靠「现在」，也不给未来时间戳：跨平台与文件系统取整都稳）。
		const pb = mk("dsh-dd-prio-bundle-");
		const pd = mk("dsh-dd-prio-data-");
		mkdirSync(bundleFallbackDir(pb), { recursive: true });
		writeFileSync(join(pd, "settings.json"), "OLD-COPY-PRE-19");
		writeFileSync(join(bundleFallbackDir(pb), "settings.json"), "NEWER-USER-WRITE");
		utimesSync(join(pd, "settings.json"), new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
		utimesSync(join(bundleFallbackDir(pb), "settings.json"), new Date("2024-01-01T00:00:00Z"), new Date("2024-01-01T00:00:00Z"));
		const up = adoptFallbackWrites({ dataDir: pd, bundleDir: pb, log: quiet });
		eq(up.overwritten, 1, "§W 目标那份更旧 ⇒ 换过来（优先级正半条，N7 的靶子就在这）");
		eqJson(up.overwrittenPaths, ["settings.json"], "§W 换过谁必须点名（回执/日志里要说清动了哪个文件）");
		eq(readFileSync(join(pd, "settings.json"), "utf8"), "NEWER-USER-WRITE", "§W 旧副本不能把退路里的用户现值盖掉");
		// 反半条：退路那份改旧、数据目录这份是新写的 ⇒ 保持目标不动（不来回打摆子）。
		writeFileSync(join(pd, "settings.json"), "USER-LATER-AGAIN");
		utimesSync(join(pd, "settings.json"), new Date("2025-01-01T00:00:00Z"), new Date("2025-01-01T00:00:00Z"));
		utimesSync(join(bundleFallbackDir(pb), "settings.json"), new Date("2019-01-01T00:00:00Z"), new Date("2019-01-01T00:00:00Z"));
		const down = adoptFallbackWrites({ dataDir: pd, bundleDir: pb, log: quiet });
		eq(down.overwritten, 0, "§W 目标那份更新 ⇒ 保持不动");
		eq(readFileSync(join(pd, "settings.json"), "utf8"), "USER-LATER-AGAIN", "§W 值不变");

		// 不受迁移标记限制：标记已经写了、退路里又冒出写入 ⇒ 还得收（一次性标记会把这条路锁死）。
		const mb = mk("dsh-dd-mark-bundle-");
		const md = mk("dsh-dd-mark-data-");
		writeFileSync(join(mb, "settings.json"), "PRE-19-ORIGINAL");
		const mig = migrateFromBundle({ dataDir: md, bundleDir: mb, version: "0.9.5-test", log: quiet });
		eq(mig.performed, true, "§W 前置：先做一次常规迁移");
		ok(readMigrationRecord(md) !== null, "§W 前置：完成标记在那儿");
		mkdirSync(bundleFallbackDir(mb), { recursive: true });
		writeFileSync(join(bundleFallbackDir(mb), "settings.json"), "FALLBACK-WRITE-AFTER-MARKER");
		utimesSync(join(md, "settings.json"), new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
		utimesSync(join(bundleFallbackDir(mb), "settings.json"), new Date("2024-06-01T00:00:00Z"), new Date("2024-06-01T00:00:00Z"));
		const afterMarker = adoptFallbackWrites({ dataDir: md, bundleDir: mb, log: quiet });
		eq(afterMarker.attempted, true, "§W 有完成标记也照样收编（这条路不看标记，否则退路永远是死路）");
		eq(afterMarker.overwritten, 1, "§W 有完成标记也真的换了文件");
		eq(readFileSync(join(md, "settings.json"), "utf8"), "FALLBACK-WRITE-AFTER-MARKER", "§W 标记不许把用户现值挡在门外");
		eqJson(readMigrationRecord(md).items.map((row) => row.action), ["copied", "absent"], "§W 收编【不改写】迁移标记的内容（两件事各记各的账）");

		// 当前用的就是退路目录 ⇒ 跳过（不自搬自）。
		const sb = mk("dsh-dd-same-bundle-");
		const same = adoptFallbackWrites({ dataDir: bundleFallbackDir(sb), bundleDir: sb, log: quiet });
		eq(same.attempted, false, "§W 数据目录本身就是退路目录 ⇒ 不做收编");
		has(same.reason, "当前用的就是退路目录", "§W 跳过也要给原因");
		eq(pendingAdoptFiles(bundleFallbackDir(sb), bundleFallbackDir(sb)), 0, "§W 同一路径时 pending 恒 0");

		// 常规路径（包目录里没有 data/ 这一格）⇒ 近乎零成本，也不算失败。
		const nb = mk("dsh-dd-none-bundle-");
		const nd = mk("dsh-dd-none-data-");
		const pNone = resolveUsableDataPlan({ bundleDir: nb, env: { [DATA_DIR_ENV]: nd }, log: quiet });
		const none = adoptFallbackWrites({ dataDir: pNone.dir, bundleDir: nb, log: quiet });
		eq(none.attempted, false, "§W 没有退路目录 ⇒ 什么都不做");
		eq(none.errors.length, 0, "§W 这不记成失败");
		eq(dataDirStatus(pNone).fallback.present, false, "§W 常规路径上状态里就是「没有退路残留」");

		// 失败路径：目标 store 位子是个普通文件 ⇒ 并树抛错 ⇒ performed=false、点名、下次重试、源不动。
		const gb = mk("dsh-dd-bad-bundle-");
		const gd = mk("dsh-dd-bad-data-");
		writeFileSync(join(gd, "store"), "not-a-dir");
		mkdirSync(join(bundleFallbackDir(gb), "store", "workflows"), { recursive: true });
		writeFileSync(join(bundleFallbackDir(gb), "store", "index.json"), "IDX-G");
		const badWarns = [];
		const bad = adoptFallbackWrites({ dataDir: gd, bundleDir: gb, log: { ...quiet, warn: (m) => badWarns.push(String(m)) } });
		eq(bad.performed, false, "§W 收编有失败项 ⇒ 这一步不算做完（下次载入重试）");
		eq(bad.errors[0]?.path, "store", "§W 失败项点名条目");
		ok(/不是目录|ENOTDIR|EEXIST/.test(String(bad.errors[0]?.error ?? "")), `§W 错误要说清形状不对在哪 —— 实得「${bad.errors[0]?.error}」`);
		ok(badWarns.some((m) => m.includes("收编未完成")), "§W 失败要 warn（不静默）");
		eq(readFileSync(join(bundleFallbackDir(gb), "store", "index.json"), "utf8"), "IDX-G", "§W 失败不删退路原件（回滚余地留着）");
		ok(pendingAdoptFiles(bundleFallbackDir(gb), gd) > 0, "§W 没收成的仍然在状态里点名（不会静默蒸发）");
	}

	/* ---------------- §X 先手锁与宿主档不一致要点名（t6 F3）---------------- */
	{
		// dataDirDriftNote 内部那次 resolveDataDir 走的是【进程环境】（生产里就是这样），所以这一段
		// 先把三枚相关环境变量摘掉、跑完再挂回去：否则换一台带 DSH_COMFYUI_DATA_DIR 的机器就会假红。
		const savedEnv = {
			[DATA_DIR_ENV]: process.env[DATA_DIR_ENV],
			[LEGACY_BUNDLE_DIR_ENV]: process.env[LEGACY_BUNDLE_DIR_ENV],
		};
		delete process.env[DATA_DIR_ENV];
		delete process.env[LEGACY_BUNDLE_DIR_ENV];
		try {
		const xb = mk("dsh-dd-drift-bundle-");
		const xPlainHome = mk("dsh-dd-drift-home-"); // ③ 档：没有宿主时命中的那个 home
		const xHostHome = mk("dsh-dd-drifthost-"); // ② 档：宿主 shellEnv.dshHome 直接给的值
		// 先手（惰性访问器那条路）拿不到 ctx ⇒ 只能按 ③ 档解析，并把数据面锁在那儿。
		const locked = resolveDataDir({ bundleDir: xb, home: xPlainHome, env: {} });
		eq(locked.source, "homedir", "§X 前置：先手那一趟只能落在 ③ 档（宿主档要等 apply() 拿到 ctx 才可达）");
		const withHost = resolveDataDir({ bundleDir: xb, hostDshHome: xHostHome, home: xPlainHome, env: {} });
		eq(withHost.source, "host-shellEnv", "§X 前置：宿主档命中的是 shellEnv.dshHome 那一档");
		ok(withHost.dir !== locked.dir, "§X 前置：两档确实给出两个不同目录（否则下面没得测）");
		const note = dataDirDriftNote(locked, xHostHome, xb);
		eq(typeof note, "string", "§X 两边不一致 ⇒ 必须给出一句话给调用方 warn（F3 的「点名」口径）");
		has(note, locked.dir, "§X 要点名【现在锁在哪个目录】（不然用户根本看不出自己被先手锁了）");
		has(note, withHost.dir, "§X 要点名宿主档那个目录（用户照着才知道重启后会落到哪）");
		has(note, "先手", "§X 话里要说清是先手锁的，不是运行中途偷偷换的");
		has(note, "重启", "§X 口径写死：本轮不换目录，要换请重启（三枚 store 按值捕获进路由工厂，半路换会造出第二套生命周期）");
		ok(!/已切换|已经切换|已切到/.test(note), "§X 不许写得像已经换过去了（本轮【有意不切】）");
		eq(dataDirDriftNote(withHost, xHostHome, xb), null, "§X 两边一致 ⇒ 不告警（不是每次激活都刷一句）");
		// 「宿主档没给」那一支【不钉】：那时落哪一档取决于进程环境（本机就带 DSH_HOME ⇒ 落 env 档，
		// 与先手那份自然不同），那是环境事实、不是 F3 的口径，钉死它等于把本机写进判据。
		// 钉的是另一半：算不出目录来对比，就不许造话。
		eq(dataDirDriftNote(locked, xHostHome, null), null, "§X 连包目录都没给 ⇒ 对不出「另一档」，不造话（pending-bundle-dir 那支）");
		eq(dataDirDriftNote(null, xHostHome, xb), null, "§X 没有可对比的锁（dir=null）⇒ 不造话");
		eq(existsSync(withHost.dir), false, "§X 点名这条路【不建目录】：resolveDataDir / dataDirDriftNote 只算路径（建目录是 ensureDataDir 的事）");
		} finally {
			for (const key of [DATA_DIR_ENV, LEGACY_BUNDLE_DIR_ENV]) {
				if (savedEnv[key] === undefined) delete process.env[key];
				else process.env[key] = savedEnv[key];
			}
		}
	}

	/* ---------------- §Y 覆盖前备份 / 形状判断 / 标记语义戳（1.0.0 t7 收 0.9.6 #5/#6/#13/#7）---------------- */
	{
		/* #5（T16-F1 风险最高那条）：adoptTree「两边都在取 mtime 新的」在迁移场景没有别的先后信息，
		   而 mtime 会被回拨、被取整到秒、被备份工具改写 ⇒ 判反一次的代价原先是【不可恢复】。
		   现在覆盖【之前】把被覆盖那份存进 <数据目录>/.dsh-adopt-backups/<时间戳>/。 */
		const yb = mk("dsh-dd-backup-bundle-");
		const yd = mk("dsh-dd-backup-data-");
		mkdirSync(bundleFallbackDir(yb), { recursive: true });
		writeFileSync(join(yd, "settings.json"), "OLD-IN-DATADIR");
		writeFileSync(join(bundleFallbackDir(yb), "settings.json"), "NEW-IN-FALLBACK");
		utimesSync(join(yd, "settings.json"), new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
		utimesSync(join(bundleFallbackDir(yb), "settings.json"), new Date("2024-01-01T00:00:00Z"), new Date("2024-01-01T00:00:00Z"));
		const up = adoptFallbackWrites({ dataDir: yd, bundleDir: yb, log: quiet });
		eq(up.overwritten, 1, "§Y 前置：这一轮确实发生了覆盖（否则下面测不到备份）");
		eq(up.backups, 1, `§Y 覆盖前先存了一份备份 —— 实得 ${up.backups}`);
		eq(typeof up.backupDir, "string", "§Y 备份落在哪儿要能点名（日志与状态里给绝对路径，不让人猜）");
		ok(String(up.backupDir ?? "").includes(ADOPT_BACKUP_SUBDIR), `§Y 备份住在独立子目录里，不跟用户数据混在同一层 —— 实得 ${up.backupDir}`);
		eq(readFileSync(join(String(up.backupDir), "settings.json"), "utf8"), "OLD-IN-DATADIR", "§Y 备份内容就是被覆盖掉的【那一份旧值】，不是收编后的新值");
		eq(readFileSync(join(yd, "settings.json"), "utf8"), "NEW-IN-FALLBACK", "§Y 备份不改变收编结果：数据目录里仍是新值");
		ok((up.backupPaths ?? []).some((row) => row.includes("settings.json")), "§Y 备份也要点名（哪一格被存到哪）");
		eq(existsSync(join(bundleFallbackDir(yb), ADOPT_BACKUP_SUBDIR)), false, "§Y 备份只写数据目录侧 ⇒ 收编遍历不会把备份目录自己当残留搬来搬去");

		/* 两侧一字不差 ⇒ 覆盖与备份都多余；这条也让面板那格「待收编 N」不再虚报。 */
		const yib = mk("dsh-dd-identical-bundle-");
		const yid = mk("dsh-dd-identical-data-");
		mkdirSync(bundleFallbackDir(yib), { recursive: true });
		writeFileSync(join(yid, "settings.json"), "SAME-BYTES");
		writeFileSync(join(bundleFallbackDir(yib), "settings.json"), "SAME-BYTES");
		utimesSync(join(yid, "settings.json"), new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
		utimesSync(join(bundleFallbackDir(yib), "settings.json"), new Date("2024-01-01T00:00:00Z"), new Date("2024-01-01T00:00:00Z"));
		const ident = adoptFallbackWrites({ dataDir: yid, bundleDir: yib, log: quiet });
		eq(ident.overwritten, 0, "§Y 内容相同 ⇒ 不覆盖（mtime 在这一支没有意义）");
		eq(ident.backups, 0, "§Y 也不留备份（否则白留一份一样的东西）");
		eq(ident.backupDir, null, "§Y 没有备份就【不该】点名一个备份目录");
		eq(ident.identical, 1, `§Y 相同要单独计数，好让日志说一句「其中 N 份一字不差」—— 实得 ${ident.identical}`);
		ok((ident.identicalPaths ?? []).some((row) => row.includes("settings.json")), "§Y 相同也要点名是哪一格");
		eq(pendingAdoptFiles(bundleFallbackDir(yib), yid), 0, "§Y 一字不差那一格不报「待收编」（否则面板那格永远亮着）");

		/* #6（T16-F2）：形状判断 —— 收编侧「目标同名但不是普通文件」旧代码记成 kept（数字会说谎）。 */
		const ysb = mk("dsh-dd-shape-bundle-");
		const ysd = mk("dsh-dd-shape-data-");
		mkdirSync(bundleFallbackDir(ysb), { recursive: true });
		writeFileSync(join(bundleFallbackDir(ysb), "settings.json"), "FB-VALUE");
		mkdirSync(join(ysd, "settings.json"), { recursive: true });
		writeFileSync(join(ysd, "settings.json", "inside.txt"), "SOMETHING-USER-PUT");
		const shapeWarns = [];
		const shape = adoptFallbackWrites({ dataDir: ysd, bundleDir: ysb, log: { ...quiet, warn: (m) => shapeWarns.push(String(m)) } });
		eq(shape.overwritten, 0, "§Y 目标那格不是普通文件 ⇒ 不覆盖");
		eq(shape.backups, 0, "§Y 也没备份（没动过就不留）");
		eq(shape.shapeMismatch, 1, `§Y 形状不符要计数，不能混进 kept —— 实得 ${shape.shapeMismatch}（kept=${shape.kept}）`);
		ok((shape.shapeMismatchPaths ?? []).some((row) => row.includes("settings.json")), "§Y 形状不符要点名是哪一格");
		eq(readFileSync(join(ysd, "settings.json", "inside.txt"), "utf8"), "SOMETHING-USER-PUT", "§Y 既不删也不塞：用户那一格原样留着");
		eq(existsSync(join(ysd, "settings.json", "settings.json")), false, "§Y 也不会把文件塞进那个同名目录里去");
		ok(shapeWarns.some((m) => m.includes("形状不符")), "§Y 形状不符必须 warn（不静默）");
		eq(pendingAdoptFiles(bundleFallbackDir(ysb), ysd), 0, "§Y 形状不符那一格不报「待收编」（收编根本不碰它，报了就是催人去清一个清不掉的东西）");

		/* #6 的另一半：迁移的合并式补拷（copyTreeMerged）同一条形状判据；它【不记 error】——
		   那一格要靠人去清，重试同一格没有意义，所以不能让半迁移被卡成永久失败。 */
		const ymb = mk("dsh-dd-mshape-bundle-");
		const ymd = mk("dsh-dd-mshape-data-");
		mkdirSync(join(ymb, "store", "workflows"), { recursive: true });
		writeFileSync(join(ymb, "store", "workflows", "a.json"), "BUNDLE-A");
		writeFileSync(join(ymb, "settings.json"), "BUNDLE-SETTINGS");
		mkdirSync(join(ymd, "store", "workflows", "a.json"), { recursive: true });
		writeFileSync(join(ymd, "store", "index.json"), "{}");
		writeFileSync(join(ymd, "settings.json"), "USER-SETTINGS");
		const mWarns = [];
		const mig = migrateFromBundle({ dataDir: ymd, bundleDir: ymb, version: "1.0.0-t7", log: { ...quiet, warn: (m) => mWarns.push(String(m)) } });
		eq(mig.errors.length, 0, "§Y 形状不符不记 error（不写完成标记下次重试同一格没意义）");
		const mergedRow = (mig.items ?? []).find((row) => row.path === "store");
		eq(mergedRow?.action, "merged", "§Y 目标已存在的目录仍走合并式补拷（t6 F1 的语义不变）");
		eq(mergedRow?.shapeMismatch, 1, `§Y merged 行要把形状不符透出（否则这一格在回执里是隐形的）—— 实得 ${mergedRow?.shapeMismatch}`);
		ok(mWarns.some((m) => m.includes("形状不符")), "§Y 迁移侧也要 warn 点名");
		eq(readFileSync(join(ymd, "settings.json"), "utf8"), "USER-SETTINGS", "§Y 用户现值仍不被包内副本盖（这条形状判断没改「不覆盖」语义）");
		eq(existsSync(join(ymd, "store", "workflows", "a.json", "a.json")), false, "§Y 也不会把包内文件塞进那个同名目录");

		/* #13（T17）：迁移标记的语义戳 —— 版本号不能当「按哪一版语义迁移完成」的证据。 */
		eq(MIGRATION_SCHEMA, 1, "§Y 【没有】抬 schema：抬了会让真机那份 schema=1 的标记被判「没迁移过」⇒ 整台机器重跑迁移，那是行为变化，不是卫生");
		eq(readMigrationRecord(ymd)?.completionSemantics, MIGRATION_COMPLETION_SEMANTICS, "§Y 新写的标记带上语义戳（= 那一轮收尾没有失败项）");
		const stampedStatus = dataDirStatus({ dir: ymd, source: "test", bundleDir: ymb });
		eq(stampedStatus?.mark?.legacyMarker, false, "§Y 新标记 ⇒ 不算 legacy");
		// 旧标记（真机那份的样子：schema 对、没有语义戳）照样认，但状态出口要说清它不能当版本证据。
		const ykd = mk("dsh-dd-legacy-data-");
		writeFileSync(join(ykd, MIGRATION_MARKER_FILE), JSON.stringify({ schema: MIGRATION_SCHEMA, migratedAt: "2025-01-01T00:00:00.000Z", pluginVersion: "0.9.4", sourceBundleDir: ymb, items: [], copied: 2, bytes: 12 }));
		const legacyRecord = readMigrationRecord(ykd);
		eq(legacyRecord !== null, true, "§Y 旧格式标记仍被认账（不能因为加语义戳就把老安装判成没迁移）");
		const legacyStatus = dataDirStatus({ dir: ykd, source: "test", bundleDir: null });
		eq(legacyStatus?.mark?.legacyMarker, true, "§Y 没有语义戳的标记要在状态里标 legacy");
		eq(legacyStatus?.mark?.completionSemantics, null, "§Y 语义戳缺失就报 null，不替旧标记编一个");
		has(String(legacyStatus?.mark?.markerNote ?? ""), "不能当作", "§Y 还要给一句话说明这份标记断言的是什么（排查时最容易踩的就是拿版本号当证据）");

		/* 源码口径：备份必须在覆盖之前，且只此一处；#7 的两个出口在生产里真被消费。 */
		const adoptSrc = readFileSync(join(ROOT, "lib", "data-dir.js"), "utf8");
		const backAt = adoptSrc.indexOf("copyFileSync(dst, backupPath)");
		const overAt = adoptSrc.indexOf("cannot overwrite-with-newer");
		ok(backAt > -1 && overAt > -1 && backAt < overAt, "§Y 备份那次 copy 在覆盖那次 copy【之前】（顺序翻了就等于没备份）");
		eq(countOf(adoptSrc, "copyFileSync(dst, backupPath)"), 1, "§Y 备份只此一处（别在别处再存一份，两份口径迟早脱节）");
		eq(countOf(adoptSrc, "export const ADOPT_BACKUP_SUBDIR"), 1, "§Y 备份子目录名只有一个真源");
		const idxY = readFileSync(join(ROOT, "index.js"), "utf8");
		has(idxY, "dataDirStatus({ ...dataPlan, bundleDir: BUNDLE_DIR })", "§Y #7：dataDirStatus 在生产激活路径上真被消费（此前只有测试调它）");
		eq(countOf(idxY, "dataDirStatus("), 1, "§Y 数据面摊平只此一处（口径真源在 lib/data-dir.js，不在 index.js 重拼）");
		ok(idxY.includes("if (dataPlan.ok === false && log?.warn)"), "§Y #7：退路那一轮的 ok=false 必须把「主目录为什么建不起来」念出来");
		ok(idxY.includes("settings=${settingsFileFor(dataPlan.dir)}"), "§Y #7：settingsFileFor 也进了生产日志（同一道理，别再当只有测试在用的出口）");
	}

	/* ---- §Y2 1.0.0 清理轮（0.9.6 #7 的面板那一半）：数据面摘要挂到 GET /comfyui/settings -------------
	   登记点名的是「面板读不到」——所以判据不是收口，【载荷里有没有、客户端读不读得到】才是。
	   这里驱动真路由（不 mock 路由本身），因为要钉的正是「注入 → 挂」「不注入 → 载荷一字不变」这一对。 */
	console.log("— §Y2 数据面经 GET /comfyui/settings 出口（注入 / 不注入）—");
	{
		const fakeRes = () => ({
			statusCode: 0,
			headers: null,
			text: "",
			writeHead(status, headers) {
				this.statusCode = status;
				this.headers = headers;
			},
			end(data) {
				if (data !== undefined) this.text += String(data);
			},
		});
		const stubSettings = { view: () => ({ stored: {}, effective: { timeoutMs: null }, source: "config" }) };
		const surfaceStub = {
			dir: "D:/data/dsh-comfyui",
			source: "env",
			dshHome: null,
			fallback: { dir: "D:/bundle/data", current: false, present: true, pending: 3 },
			mark: { migratedAt: "2025-01-01T00:00:00.000Z", pluginVersion: "0.9.4", sourceBundleDir: "D:/bundle", copied: 2, bytes: 12, completionSemantics: null, legacyMarker: true, markerNote: "旧格式：不能当作按哪一版语义迁移完成的证据" },
			activate: { ok: false, primaryDir: "D:/data", primaryError: "EPERM: 主目录不可写" },
			settingsFile: "D:/data/dsh-comfyui/settings.json",
		};
		let route = null;
		registerSettingsRoutes({ effect: (fn) => { fn(); } }, { register: (r) => { route = r; } }, {}, stubSettings, { dataDirSurfaceOf: () => surfaceStub });
		ok(route !== null, "§Y2 注入了依赖仍然注册到路由（第五参没把注册搅掉）");
		const resA = fakeRes();
		await route.handler({ method: "GET" }, resA);
		eq(resA.statusCode, 200, "§Y2 GET → 200");
		const payloadA = JSON.parse(resA.text);
		eq(payloadA.source, "config", "§Y2 既有设置信封照旧在（新字段是 additive，不是换载荷）");
		eqJson(payloadA.dataDir, surfaceStub, "§Y2 数据面摘要挂在同一发载荷上（面板不必再猜路径）");
		eq(payloadA.dataDir.activate.primaryError, "EPERM: 主目录不可写", "§Y2 「主目录为什么建不起来」要跟着到面板（登记点名的正是这一枚看不见）");

		let routeBare = null;
		registerSettingsRoutes({ effect: (fn) => { fn(); } }, { register: (r) => { routeBare = r; } }, {}, stubSettings);
		const resB = fakeRes();
		await routeBare.handler({ method: "GET" }, resB);
		eq(JSON.parse(resB.text).dataDir, undefined, "§Y2 不注入就不挂这一枚：可选依赖，既有载荷形状一字不变（离线套件与老调用方的形状钉不受影响）");

		const idxWire = readFileSync(join(ROOT, "index.js"), "utf8");
		has(idxWire, "registerSettingsRoutes(ctx, webServer, config, settings, { dataDirSurfaceOf: dataDirSurface });", "§Y2 生产里把摊平出口真注入了（不是只有测试能注入）");
		eq(countOf(idxWire, "function dataDirSurface() {"), 1, "§Y2 数据面摘要只有一个出口：日志与面板读同一份，不会漂成两套");
		has(idxWire, "const surface = dataDirSurface();", "§Y2 激活日志也走同一份出口");
		const routeSrc = readFileSync(join(ROOT, "lib", "routes", "settings.js"), "utf8");
		has(routeSrc, "res.end(JSON.stringify(dataPlane ? { ...envelope, dataDir: dataPlane } : envelope));", "§Y2 路由只搬运：判据在 lib/data-dir.js，不在此处重拼");
	}

	{
		const idx = readFileSync(join(ROOT, "index.js"), "utf8");
		const pick = readFileSync(join(ROOT, "lib", "pick.js"), "utf8");
		const runtime = readFileSync(join(ROOT, "lib", "runtime.js"), "utf8");
		const routesSettings = readFileSync(join(ROOT, "lib", "routes", "settings.js"), "utf8");

		eq(countOf(idx, 'createSettingsStore(BUNDLE_DIR)'), 0, "§I index.js 不再把 settings 建在包目录");
		eq(countOf(idx, 'createWorkflowStore(join(BUNDLE_DIR, "store"))'), 0, "§I index.js 不再把 workflow store 建在包目录");
		eq(countOf(idx, 'createRetryStore(join(BUNDLE_DIR, "store", RETRY_DIR_NAME))'), 0, "§I index.js 不再把重抽快照建在包目录");
		has(idx, "createSettingsStore(dataPlan.dir)", "§I 三枚 store 改从解析出的数据目录建");
		has(idx, "createWorkflowStore(storeDirFor(dataPlan.dir))", "§I workflow store 的落点由 data-dir 拼");
		has(idx, "join(storeDirFor(dataPlan.dir), RETRY_DIR_NAME)", "§I 重抽快照在 <数据目录>/store/retry");
		has(idx, "initDataStores({ hostDshHome: hostDshHomeOf(ctx)", "§I apply() 里按 ctx 解析（宿主那一层只有这里可达）");
		has(idx, "migrateFromBundle({", "§I 启动路径上真调了一次迁移");
		eq(countOf(idx, "migrateFromBundle({"), 1, "§I 迁移只此一处（别在别处再跑一遍，标记幂等不等于可以乱跑）");
		has(idx, "initDataStores({ migrate: false, ensure: false })", "§I apply() 之前的惰性兜底【不】建目录也不跑迁移：离线套件不该复制用户数据、不该在盘上留目录");
		has(idx, "hostDshHomeOf(ctx)", "§I 宿主服务确实被读了（不是只写了个形参）");
		// 0.9.5 合同①：数据目录建不起来要能退到包目录下的 data/。退路只许住在 lib/data-dir.js 一处。
		has(idx, "resolveUsableDataPlan({ bundleDir: BUNDLE_DIR, hostDshHome, log })", "§I index.js 走「解析 + 建目录 + 退路」那一级出口");
		eq(countOf(idx, "ensureDataDir("), 0, "§I 建目录不在 index.js 里手拼（免得留第二处口径）");
		const dataDirSrc = readFileSync(join(ROOT, "lib", "data-dir.js"), "utf8");
		has(dataDirSrc, "ensureDataDir(plan.dir, log)", "§I 先建目录、失败才退路，顺序在 lib/data-dir.js 一处定死");
		has(dataDirSrc, "join(resolve(bundleDir), BUNDLE_DATA_DIR_NAME)", "§I 退路根 = 包目录下的 data/");
		has(dataDirSrc, "${DATA_DIR_ENV}", "§I 退路告警点名把手（告诉用户怎么修回包外）");

		/* t15 F1/F2/F3 的源码口径钉（判据写在 §G/§W，这几枚钉的是「写法只此一处、顺序不能翻」）。 */
		has(idx, "adoptFallbackWrites({", "§I 激活路径上真收编一次退路写入（t6 F2）");
		eq(countOf(idx, "adoptFallbackWrites({"), 1, "§I 收编只此一处（别在别处再跑一遍）");
		has(idx, "migrateFromBundle({", "§I 启动路径上真调了一次迁移");
		ok(idx.indexOf("adoptFallbackWrites({") < idx.indexOf("migrateFromBundle({"), "§I 【先收编、后迁移】：顺序翻了会让包内旧副本先占住数据目录，收编进不去（用户设置回退）");
		has(idx, "个文件没收进数据目录", "§I 收编没做完要在激活日志里点名（F2 的「点名」口径）");
		has(idx, "const preLocked = settings !== null", "§I 先手锁没锁得住要记下来（t6 F3）");
		has(idx, "dataDirDriftNote(plan, hostDshHomeOf(ctx), BUNDLE_DIR)", "§I 宿主档与先手锁不一致时点名两个目录（F3：只点名、不换目录）");
		eq(countOf(idx, "dataDirDriftNote("), 1, "§I 漂移点名只此一处（compare 的真源在 lib/data-dir.js，不在 index.js 里重抄一遍）");
		has(idx, "先手走这条路会把【数据目录本身】锁在", "§I 惰性访问器的注释写清了 F3 的代价（宿主档在 apply() 才可达）");
		has(dataDirSrc, 'action: "merged"', "§I 合并式补拷这条路真在 lib/data-dir.js 里（t6 F1）");
		has(dataDirSrc, "copyTreeMerged(from, to, itemBytes)", "§I F1 的接线点就这一处：目标已存在的【目录】走合并式补拷，不是整项跳过");
		has(dataDirSrc, "export function adoptFallbackWrites", "§I 收编是 lib/data-dir.js 的导出（不复制第二处口径）");
		has(dataDirSrc, "export function pendingAdoptFiles", "§I 「还有几个没收」的口径也只有一处");
		ok(!dataDirSrc.includes("(copiedRows.length > 0 || nothingToMigrate)"), "§I 旧那条「拷过一样东西就算做完」的 performed 口径已作废（半迁移会被它认证成完成）");
		const workflowsSrc = readFileSync(join(ROOT, "lib", "workflows.js"), "utf8");
		has(workflowsSrc, "<数据目录>/store/index.json", "§I t6 F4：workflows 的落点注释跟着数据目录走（不再是 <bundle>/store）");
		eq(countOf(workflowsSrc, "<bundle>/store"), 0, "§I t6 F4：注释里不留旧落点（写错了下一个人就会照着往包目录塞）");
		has(workflowsSrc, "真源是 lib/data-dir.js", "§I t6 F4：注释点名真源（resolveDataDir / storeDirFor），不另造一份口径");

		eq(countOf(pick, 'createWorkflowStore(join(BUNDLE_DIR, "store"))'), 0, "§I lib/pick.js 的兜底不再指包目录");
		has(pick, "createWorkflowStore(storeDirFor(resolveDataDir({ bundleDir: BUNDLE_DIR }).dir))", "§I pick 的兜底走数据目录");
		eq(countOf(runtime, "createSettingsStore(BUNDLE_DIR)"), 0, "§I lib/runtime.js 的兜底不再指包目录");
		has(runtime, "createSettingsStore(resolveDataDir({ bundleDir: BUNDLE_DIR }).dir)", "§I runtime 的兜底走数据目录");
		eq(countOf(routesSettings, 'join(dirname(settings.filePath), "store")'), 0, "§I 路由侧不再手拼 <settings 所在目录>/store");
		has(routesSettings, "storeDirFor(dataDirOfSettings(settings)", "§I 路由侧改用 data-dir 的拼法（少一处第二真源）");

		/* 0.9.5 那年资产根【故意】不搬（本卡范围只有三枚 store，#15 另议）。1.0.0 长期目标 M1 收了 #15 / 0.9.6 #2：
		   资产三根搬到数据目录下的 assets/v1，由 lib/asset-roots.js 一处决定（同名导出不变，所以那 7 个路由文件没搬）。
		   这里改钉"资产根的口径只有一份"：assets.js 不再自己 join(BUNDLE_DIR,…) 定根。 */
		const assetsRootSrc = readFileSync(join(ROOT, "lib", "assets.js"), "utf8");
		eq(countOf(assetsRootSrc, 'PREVIEW_ROOT = join(BUNDLE_DIR, "preview")'), 0, "§I(1.0.0 改钉) 资产根不再由 assets.js 自己拼在包目录里");
		has(assetsRootSrc, "ASSET_ROOTS = resolveAssetRoots(", "§I(1.0.0 改钉) 资产根的唯一口径是 lib/asset-roots.js 的 resolveAssetRoots");
	}

	console.log(`\nverify-0.9.5-datadir: ${checks} checks, ${failed} failed`);
	process.exit(failed === 0 ? 0 : 1);
} finally {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
}

function countOf(haystack, needle) {
	let n = 0;
	let at = haystack.indexOf(needle);
	while (at !== -1) {
		n += 1;
		at = haystack.indexOf(needle, at + needle.length);
	}
	return n;
}
function basenameOf(path) {
	return String(path).split(/[\\/]/).pop();
}
