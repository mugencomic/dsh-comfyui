/* lib/data-dir.js — 插件的【持久数据目录】(0.9.5 #19)
 *
 * 为什么需要这个模块：settings.json 与工作流存储过去直接写在【包目录】里（index.js 里那三枚 store 的
 * 创建点以包目录为根参数；旧写法原文在这里不复述，因为 tests/verify-0.9.5-datadir.mjs §I 要 grep「产品码里
 * grep 不到旧写法」，注释里复述一遍就会把自家判据弄红），而宿主更新插件走的是 profile 的 pnpm 装卸 —— 日志里 `+ @mugencomic/dsh-comfyui x.y.z` / `- 旧版本` 成对出现（真机
 * C:\Users\Administrator\.dsh\profiles\desktop\.plugin-manager\logs\operation-*\pnpm.log），
 * node_modules 下那一格被整目录替换。写在包目录里的用户数据因此随每次升级蒸发（backlog §0.9.5 第 19 条）。
 * 数据必须住在包外面，且【首次升级那一次】要把包里的旧数据搬出来。
 *
 * 解析序（队长裁定 m00425 写死，逐级退回，任何一级都可跑）：
 *   ① 环境变量 DSH_COMFYUI_DATA_DIR —— 绝对路径，最高优先（测试临时目录与手工安置都走这一档）；
 *   ② 宿主权威主目录：服务 shellEnv 的 .dshHome（宿主 @deepseek-ai/dsh-shell-env 把它的 Config.dshHome
 *      经同一个 resolveDshHome 算好后挂在服务上）；
 *   ③ 环境变量 DSH_HOME；
 *   ④ homedir()/.dsh。
 *   ⇒ ②–④ 取到的主目录再拼 plugin-data/@mugencomic/dsh-comfyui。这一条就是「按用户数据目录存」的形状
 *   （XDG 口径的 user data dir + 包名那一段）：宿主自己也在 ~/.dsh 下按 feature 存持久数据（盘上先例
 *   ~/.dsh/storages/{cost-meter,session_projcache,schedule.json,workspace.json}），插件跟着同一条根走，
 *   比另起一个 XDG_DATA_HOME 档更一致。队长裁定（m00425）把解析链写死成
 *   DSH_COMFYUI_DATA_DIR > shellEnv.dshHome > 自实现 resolveDshHome()，所以这里【不】把 XDG_DATA_HOME
 *   做成独立一档；要挪位置请用 DSH_COMFYUI_DATA_DIR，那一级就是给「我想放别处」留的正门。
 *   逃生口 DSH_COMFYUI_BUNDLE_DIR：把数据目录【指回包目录】，只为测试与「想复现旧行为」保留，
 *   真机不要设（设了就等于放弃本卡的修复）。它不参与①–④的排序，是①的一个特例别名。
 *   最后一级退路（resolveUsableDataPlan）：上面任何一档解析得出来但【建不起来】（HOME 不可用 / 只读 /
 *   权限坏）⇒ 退到包目录下的 data/ 并大声告警。这不是常规路径（数据仍会随升级被替换），
 *   换到的是「插件还能激活」——合同里写明的正是这条退路。
 *
 * 为什么不依赖宿主的 @deepseek-ai/dsh-home-paths：那个包确实存在（asar 内 version 0.2.1-rc.3，
 * exports["."] = lib/index.js，README 明写「请把它作为库依赖直接使用」），但加依赖要改 package.json，
 * 而 package.json 不在本卡 inScope。⇒ 这里自实现等价解析（同一条优先级：configured > $DSH_HOME >
 * ~/.dsh，空白值按未设处理），并在 hostDshHomeOf 里把宿主服务的那一档接上。
 *
 * 一个必须写清的前提：插件模块的 import 期没有 ctx，所以【宿主服务这一档只能在 apply() 里取】。
 * index.js 因此在 apply() 里才创建三枚 store（过去是 import 期就建）。
 *
 * 迁移纪律（一次性的，盘上留标记）：只【复制】，永不删除包内旧文件；目标已存在的同名【文件】保持不动；
 * 目标已存在的同名【目录】走合并式补拷（t6 F1：上一轮要是崩在复制中途，就会留下半个 store/；下一轮看见
 * store/ 存在就把整棵子树记成 kept-existing 跳过，余下内容等于永久落下 —— 那正是本卡要消灭的失败模式）：
 * 按源遍历，只拷目标缺的文件，已存在的一律不覆盖，这一项记 action=merged。补完才算做完：
 * 任何一项拷不下去 ⇒ 不写完成标记、下次载入重试。标记文件写的是来源/时间/版本。
 * 另一条【不看标记】的路（t6 F2）：adoptFallbackWrites 把退路目录 <包>/data 里的写入收编回真正的数据目录。
 * 退路可以在任何一轮载入再发生，一次性标记会把它锁死；同名文件按 mtime 认新不认旧（退路里的是用户现值，
 * 不能被 #19 前的包内旧副本盖掉）。index.js 里两趟的先后钉死成「先收编、后迁移」——换序就等于让旧副本
 * 先占住 <data>/settings.json，不覆盖语义下用户的现值永远进不来（那正是 F2 说的「用户设置回退」）。
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";

/** 包名（数据目录的最后一段，与 market 上的名字一致）。 */
export const PACKAGE_NAME = "@mugencomic/dsh-comfyui";
/** 数据目录环境变量（最高优先）。 */
export const DATA_DIR_ENV = "DSH_COMFYUI_DATA_DIR";
/** 逃生口：指回包目录（测试/复现旧行为专用）。 */
export const LEGACY_BUNDLE_DIR_ENV = "DSH_COMFYUI_BUNDLE_DIR";
/** 宿主主目录环境变量（宿主 shell-env 的内置键，插件进程里通常读不到，只作第三档兜底）。 */
export const DSH_HOME_ENV = "DSH_HOME";
/** 宿主主目录的默认目录名（与宿主 dsh-home-paths 的 DSH_HOME_DIR_NAME 同值）。 */
export const DSH_HOME_DIR_NAME = ".dsh";
/** 主目录下的插件数据子路径。 */
export const PLUGIN_DATA_SUBPATH = join("plugin-data", PACKAGE_NAME);
/** 迁移完成标记的文件名（写在数据目录根）。 */
export const MIGRATION_MARKER_FILE = ".dsh-comfyui-data-migration.json";
/** 标记的格式版本，字段以后再长。 */
export const MIGRATION_SCHEMA = 1;

/** 空白与非字符串一律按「没设」处理（与宿主 resolveDshHome 同一口径）。 */
function cleanPath(value) {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed === "" ? null : trimmed;
}

/** home 允许传函数（默认 homedir）或直接传一个目录串（测试夹具要用后者）。 */
function homeGetter(home) {
	if (typeof home === "function") return home;
	if (typeof home === "string" && home.trim() !== "") return () => home.trim();
	return homedir;
}

/**
 * 主目录解析（②–④ 三档）。`configured` 传宿主服务算好的那个值；没传就退到 $DSH_HOME，再退到 ~/.dsh。
 * 返回 { dshHome, source }，source 只给人看（状态路由与日志要说清是哪一档命中的）。
 */
export function resolveDshHome(options = {}) {
	const { configured, env = process.env, home = homedir } = options;
	const fromHost = cleanPath(configured);
	if (fromHost !== null) return { dshHome: fromHost, source: "host-shellEnv" };
	const fromEnv = cleanPath(env[DSH_HOME_ENV]);
	if (fromEnv !== null) return { dshHome: fromEnv, source: `env:${DSH_HOME_ENV}` };
	return { dshHome: join(homeGetter(home)(), DSH_HOME_DIR_NAME), source: "homedir" };
}

/**
 * 数据目录解析。返回 { dir, source, dshHome, bundleDir }：dir 是绝对路径，source 说明是哪一档命中的，
 * dshHome 只对 ②–④ 档存在（①/逃生口没有主目录概念，留 null），bundleDir 是解析时给的包目录绝对路径
 * （收编退路写入与状态摘要要靠它反推 <包>/data；没给就 null）。
 * 这一函数【不碰盘】：只算路径，不建目录（建目录是 ensureDataDir 的事）。
 */
export function resolveDataDir(options = {}) {
	const { bundleDir, hostDshHome, env = process.env, home = homedir } = options;
	const bundle = cleanPath(bundleDir) === null ? null : resolve(bundleDir);
	const fromEnv = cleanPath(env[DATA_DIR_ENV]);
	if (fromEnv !== null) return { dir: resolve(fromEnv), source: `env:${DATA_DIR_ENV}`, dshHome: null, bundleDir: bundle };
	const fromLegacy = cleanPath(env[LEGACY_BUNDLE_DIR_ENV]);
	if (fromLegacy !== null) return { dir: resolve(fromLegacy), source: `env:${LEGACY_BUNDLE_DIR_ENV}`, dshHome: null, bundleDir: bundle };
	if (bundle === null) {
		// 调用方没给包目录：只能按主目录档走（测试里常见，不必为此报错）。
		return { dir: null, source: "pending-bundle-dir", dshHome: null, bundleDir: null };
	}
	const homeInfo = resolveDshHome({ configured: hostDshHome, env, home });
	return { dir: join(homeInfo.dshHome, PLUGIN_DATA_SUBPATH), source: homeInfo.source, dshHome: homeInfo.dshHome, bundleDir: bundle };
}

/** 宿主权威主目录的服务面：@deepseek-ai/dsh-shell-env 注册的服务名就是 shellEnv，其 .dshHome 已是解析结果。 */
export function hostDshHomeOf(ctx) {
	try {
		const service = typeof ctx?.get === "function" ? ctx.get("shellEnv") : null;
		return cleanPath(service?.dshHome);
	} catch {
		// 宿主没装那个服务（或 profile 没启用）：退回自解析那一档，不值得为此炸插件。
		return null;
	}
}

/** 数据目录下的三处落点：设置文件、工作流存储、重抽快照（后两者由各自 store 模块自己建目录）。 */
export function settingsFileFor(dataDir) {
	return join(dataDir, "settings.json");
}
export function storeDirFor(dataDir) {
	return join(dataDir, "store");
}
/** 从 settings 存储反推数据目录（lib/settings.js 的 store 暴露 filePath，路由那侧只认这个）。 */
export function dataDirOfSettings(settingsStore) {
	if (typeof settingsStore?.filePath !== "string" || settingsStore.filePath.trim() === "") return null;
	return resolve(settingsStore.filePath, "..");
}

/** 建数据目录（幂等）。失败不炸插件：返回 { ok, error }，由调用方决定怎么告警。 */
export function ensureDataDir(dataDir, log = console) {
	try {
		mkdirSync(dataDir, { recursive: true });
		return { ok: true };
	} catch (error) {
		if (log?.warn) log.warn(`dsh-comfyui: 数据目录建不出来 ${dataDir}: ${error instanceof Error ? error.message : String(error)}`);
		return { ok: false, error };
	}
}

/** 主目录那一档建不起来时的退路根名：包目录下的 data/。 */
export const BUNDLE_DATA_DIR_NAME = "data";
export function bundleFallbackDir(bundleDir) {
	return join(resolve(bundleDir), BUNDLE_DATA_DIR_NAME);
}

/**
 * 解析 + 落盘一体的「可用数据目录」：先按 ①–④ 档解析并尝试建目录；建不起来就退到
 * bundleFallbackDir（包目录下的 data/）并大声告警——合同要的就是这条退路（dataDir 不可用时
 * 回退 BUNDLE_DIR/data 且打警告），因为「激活直接炸」比「数据仍会随升级被替换」更糟。
 * 退路是【最后一级】，不是常规路径：source 会变成 fallback-bundle-data，告警里点名
 * DSH_COMFYUI_DATA_DIR 这个把手，用户照着修就能回到包外数据目录。
 * 返回 { dir, source, dshHome, ok, error?, primaryDir?, primaryError? }。
 */
export function resolveUsableDataPlan(options = {}) {
	const { bundleDir, hostDshHome = null, log = console, env = process.env, home = homedir } = options;
	const plan = resolveDataDir({ bundleDir, hostDshHome, env, home });
	if (plan.dir === null) return { ...plan, ok: false, error: "还没有解析出数据目录（调用方没给 bundleDir）" };
	const ensured = ensureDataDir(plan.dir, log);
	if (ensured.ok) return { ...plan, ok: true };
	if (cleanPath(bundleDir) === null) return { ...plan, ok: false, error: ensured.error ?? "数据目录不可用" };
	const fallback = bundleFallbackDir(bundleDir);
	if (log?.warn) {
		log.warn(`dsh-comfyui: 数据目录 ${plan.dir} 不可用（${ensured.error instanceof Error ? ensured.error.message : String(ensured.error)}）：暂时退回 ${fallback} —— 这一格会随插件升级被替换，请尽快修主目录权限或设 ${DATA_DIR_ENV}`);
	}
	const fbEnsured = ensureDataDir(fallback, log);
	return {
		dir: fallback,
		source: "fallback-bundle-data",
		dshHome: plan.dshHome,
		bundleDir: resolve(bundleDir),
		ok: fbEnsured.ok,
		error: fbEnsured.error ?? null,
		primaryDir: plan.dir,
		primaryError: ensured.error,
	};
}

/** 迁移标记的路径与读法（读不到/坏 JSON 都算「没迁移过」，让下一次重试）。 */
export function migrationMarkerPath(dataDir) {
	return join(dataDir, MIGRATION_MARKER_FILE);
}
export function readMigrationRecord(dataDir) {
	try {
		const parsed = JSON.parse(readFileSync(migrationMarkerPath(dataDir), "utf8"));
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		if (parsed.schema !== MIGRATION_SCHEMA) return null;
		return parsed;
	} catch {
		return null;
	}
}

/** 递归复制一棵树（只复制，不动源）。返回复制的文件数。
 *  每个危险同步 fs 调用都在 try 里（tests/verify-stream-safety.mjs §4 的静态口径：lib 里不许有 try 外的裸同步调用），
 *  但【不吞错】—— 失败带上下文往上抛，由 migrateFromBundle 记成 errors[]，这一步就不算做完（下次重试）。 */
function copyTree(src, dst, counter) {
	let stat;
	try {
		stat = lstatSync(src);
	} catch (error) {
		throw new Error(`cannot stat ${src}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (stat.isDirectory()) {
		try {
			mkdirSync(dst, { recursive: true });
		} catch (error) {
			throw new Error(`cannot create ${dst}: ${error instanceof Error ? error.message : String(error)}`);
		}
		let entries;
		try {
			entries = readdirSync(src, { withFileTypes: true });
		} catch (error) {
			throw new Error(`cannot read ${src}: ${error instanceof Error ? error.message : String(error)}`);
		}
		let copied = 0;
		for (const entry of entries) {
			copied += copyTree(join(src, entry.name), join(dst, entry.name), counter);
		}
		return copied;
	}
	if (!stat.isFile()) return 0; // 设备/管道一类不搬
	try {
		mkdirSync(resolve(dst, ".."), { recursive: true });
		copyFileSync(src, dst);
	} catch (error) {
		throw new Error(`cannot copy ${src} → ${dst}: ${error instanceof Error ? error.message : String(error)}`);
	}
	counter.bytes += stat.size;
	return 1;
}

/** 合并式补拷（t6 F1）：目标这一格【已经存在】时走这条路，而不是把整棵子树记成 kept-existing 跳过。
 *  按源遍历：目标缺哪个文件就补哪个，已有的文件一个都不动（数据目录里的同名文件是用户现值）。
 *  返回 { copied, kept }；bytes 累加进外面的 counter。任何一次 fs 调用失败都带上下文往上抛，
 *  由调用方记成 errors ⇒ 这一趟不算做完、不写完成标记、下次载入再补。 */
function copyTreeMerged(src, dst, counter) {
	let stat;
	try {
		stat = lstatSync(src);
	} catch (error) {
		throw new Error(`cannot stat ${src}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (stat.isDirectory()) {
		try {
			mkdirSync(dst, { recursive: true });
		} catch (error) {
			throw new Error(`cannot create ${dst}: ${error instanceof Error ? error.message : String(error)}`);
		}
		let entries;
		try {
			entries = readdirSync(src, { withFileTypes: true });
		} catch (error) {
			throw new Error(`cannot read ${src}: ${error instanceof Error ? error.message : String(error)}`);
		}
		let copied = 0;
		let kept = 0;
		for (const entry of entries) {
			const one = copyTreeMerged(join(src, entry.name), join(dst, entry.name), counter);
			copied += one.copied;
			kept += one.kept;
		}
		return { copied, kept };
	}
	if (!stat.isFile()) return { copied: 0, kept: 0 }; // 设备/管道一类不搬
	if (existsSync(dst)) return { copied: 0, kept: 1 }; // 目标已有这一份 ⇒ 不覆盖
	try {
		mkdirSync(resolve(dst, ".."), { recursive: true });
		copyFileSync(src, dst);
	} catch (error) {
		throw new Error(`cannot copy ${src} → ${dst}: ${error instanceof Error ? error.message : String(error)}`);
	}
	counter.bytes += stat.size;
	return { copied: 1, kept: 0 };
}

/** lstat 的软读法（读不到回 null，不抛）。fs 调用留在 try 里是 tests/verify-stream-safety.mjs §4 的口径。 */
function statOrNull(path) {
	try {
		return lstatSync(path);
	} catch {
		return null;
	}
}

/**
 * 退路收编用的遍历（t6 F2）：目标缺文件就拷；目标已有同名文件时【认新不认旧】——
 * 源 mtime 严格新于目标才覆盖（退路里那份是用户在「数据目录建不起来」那一轮写的现值，
 * 而数据目录/包里的同名副本可能是 #19 之前留下的旧货）。等 mtime 或目标更新 ⇒ 保持目标不动，
 * 这一条保护的是「收编之后用户又在数据目录里改了东西」的场景（第二轮收编必须全是 kept）。
 * 永不删源。失败带上下文往上抛，由 adoptFallbackWrites 记成 errors。
 */
function adoptTree(src, dst, tally, srcRoot) {
	let stat;
	try {
		stat = lstatSync(src);
	} catch (error) {
		throw new Error(`cannot stat ${src}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (stat.isDirectory()) {
		try {
			mkdirSync(dst, { recursive: true });
		} catch (error) {
			throw new Error(`cannot create ${dst}: ${error instanceof Error ? error.message : String(error)}`);
		}
		let entries;
		try {
			entries = readdirSync(src, { withFileTypes: true });
		} catch (error) {
			throw new Error(`cannot read ${src}: ${error instanceof Error ? error.message : String(error)}`);
		}
		for (const entry of entries) {
			adoptTree(join(src, entry.name), join(dst, entry.name), tally, srcRoot);
		}
		return;
	}
	if (!stat.isFile()) return; // 设备/管道一类不搬
	const here = statOrNull(dst);
	if (here !== null) {
		if (!(here.isFile() && here.mtimeMs < stat.mtimeMs)) {
			tally.kept += 1;
			return; // 目标这份更新（或一样新）⇒ 用户现值在目标那边，不能被退路旧副本盖掉
		}
		try {
			copyFileSync(src, dst);
		} catch (error) {
			throw new Error(`cannot overwrite-with-newer ${src} → ${dst}: ${error instanceof Error ? error.message : String(error)}`);
		}
		tally.overwritten += 1;
		tally.bytes += stat.size;
		if (tally.overwrittenPaths.length < 40) tally.overwrittenPaths.push(relative(srcRoot, src).replace(/\\/g, "/"));
		return;
	}
	try {
		mkdirSync(resolve(dst, ".."), { recursive: true });
		copyFileSync(src, dst);
	} catch (error) {
		throw new Error(`cannot copy ${src} → ${dst}: ${error instanceof Error ? error.message : String(error)}`);
	}
	tally.copied += 1;
	tally.bytes += stat.size;
}

/** 数一数退路目录里还有多少个文件【没】被收编（状态摘要用；口径跟 adoptTree 完全一致）。 */
function countPendingAdopt(src, dst) {
	const stat = statOrNull(src);
	if (stat === null) return 0;
	if (stat.isDirectory()) {
		let entries;
		try {
			entries = readdirSync(src, { withFileTypes: true });
		} catch {
			return 0;
		}
		let n = 0;
		for (const entry of entries) n += countPendingAdopt(join(src, entry.name), join(dst, entry.name));
		return n;
	}
	if (!stat.isFile()) return 0;
	const here = statOrNull(dst);
	if (here === null) return 1;
	return here.isFile() && here.mtimeMs < stat.mtimeMs ? 1 : 0;
}

/** 退路目录里未收编的文件数（0 = 收编干净；状态路由与告警用它点名，不复制一份判据）。 */
export function pendingAdoptFiles(fallbackDir, dataDir) {
	if (cleanPath(fallbackDir) === null || cleanPath(dataDir) === null) return 0;
	const srcRoot = resolve(fallbackDir);
	const dstRoot = resolve(dataDir);
	if (srcRoot === dstRoot) return 0;
	let pending = 0;
	for (const item of MIGRATABLE_ITEMS) {
		const from = join(srcRoot, item.path);
		if (!existsSync(from)) continue;
		pending += countPendingAdopt(from, join(dstRoot, item.path));
	}
	return pending;
}

/**
 * 包目录里【值得搬走】的东西：settings.json 与整个 store/（store/index.json、store/workflows/
 * 的工作流图副本、store/skills/ 的技能文本、store/retry/ 的重抽快照全在里面）。
 * 根目录的 workflows/ 与 skills/ 是【随包分发的只读缺省模板】（package.json files[] 里带着），
 * 故意不搬：它们跟着包升级才是正确语义，搬进数据目录只会造出第二份没人维护的副本。
 */
export const MIGRATABLE_ITEMS = Object.freeze([
	{ path: "settings.json", kind: "file" },
	{ path: "store", kind: "dir" },
]);

/**
 * 首次载入的一次性迁移：包目录里的旧数据复制进数据目录。
 * 幂等：数据目录里有完成标记就直接返回；标记只在【没有失败项】时写。
 * 纪律：不删包内旧文件、目标已存在不覆盖（用户可能已经在新目录里改过）、失败只告警。
 * 返回 { performed, reason, items, errors, markerPath }。
 */
export function migrateFromBundle(options = {}) {
	const { dataDir, bundleDir, version = "unknown", log = console, env = process.env } = options;
	const empty = { performed: false, reason: "", items: [], errors: [], markerPath: migrationMarkerPath(dataDir) };
	if (cleanPath(dataDir) === null || cleanPath(bundleDir) === null) return { ...empty, reason: "路径没给全，跳过迁移" };
	const src = resolve(bundleDir);
	const dst = resolve(dataDir);
	if (src === dst) return { ...empty, reason: "数据目录就是包目录（逃生口模式），无需迁移" };
	const existing = readMigrationRecord(dst);
	if (existing !== null) return { ...empty, reason: `已迁移过（${existing.migratedAt || "?"} · v${existing.pluginVersion || "?"}），本轮不再重复` };
	if (env[LEGACY_BUNDLE_DIR_ENV] !== undefined && cleanPath(env[LEGACY_BUNDLE_DIR_ENV]) === null) {
		return { ...empty, reason: `${LEGACY_BUNDLE_DIR_ENV} 被设成空值，跳过迁移` };
	}

	const items = [];
	const errors = [];
	const counter = { bytes: 0 };
	for (const item of MIGRATABLE_ITEMS) {
		const from = join(src, item.path);
		const to = join(dst, item.path);
		const itemBytes = { bytes: 0 };
		try {
			if (!existsSync(from)) {
				items.push({ path: item.path, action: "absent" });
				continue;
			}
			if (existsSync(to)) {
				if (item.kind !== "dir") {
					items.push({ path: item.path, action: "kept-existing" });
					continue;
				}
				/* t6 F1：目标这一格已经存在，多半就是「上一轮崩在复制中途」留下的半个 store/。
				   把整棵子树记成 kept-existing 跳过 = 余下内容永久落下（升级还会把包目录整个换掉），
				   所以这条路是按源补拷缺失的文件；补不齐就有 error，标记照旧不写。 */
				const merged = copyTreeMerged(from, to, itemBytes);
				counter.bytes += itemBytes.bytes;
				items.push({ path: item.path, action: "merged", files: merged.copied, kept: merged.kept, bytes: itemBytes.bytes });
				continue;
			}
			const files = copyTree(from, to, itemBytes);
			counter.bytes += itemBytes.bytes;
			items.push({ path: item.path, action: "copied", files, bytes: itemBytes.bytes });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			errors.push({ path: item.path, error: message });
			items.push({ path: item.path, action: "failed", error: message });
		}
	}

	const doneRows = items.filter((row) => row.action === "copied" || row.action === "merged");
	const nothingToMigrate = items.every((row) => row.action === "absent");
	if (errors.length === 0) {
		const record = {
			schema: MIGRATION_SCHEMA,
			migratedAt: new Date().toISOString(),
			pluginVersion: version,
			sourceBundleDir: src,
			dataDir: dst,
			copied: doneRows.reduce((total, row) => total + (row.files || 0), 0),
			bytes: counter.bytes,
			items,
		};
		try {
			mkdirSync(dst, { recursive: true });
			writeFileSync(migrationMarkerPath(dst), `${JSON.stringify(record, null, 2)}\n`, "utf8");
		} catch (error) {
			errors.push({ path: MIGRATION_MARKER_FILE, error: error instanceof Error ? error.message : String(error) });
		}
	}
	if (doneRows.length > 0) {
		if (log?.warn) log.warn(`dsh-comfyui: 已把包内旧数据搬进数据目录 (${doneRows.map((row) => `${row.path}×${row.files}${row.action === "merged" ? "(补拷)" : ""}`).join(", ")} · ${counter.bytes} B) → ${dst}；包目录里的原件保持不动，升级不再丢数据`);
	}
	for (const failure of errors) {
		if (log?.warn) log.warn(`dsh-comfyui: 数据迁移未完成 ${failure.path}: ${failure.error}（包内原件仍在，下次载入会重试）`);
	}
	return {
		/* performed 说的是【这一步做完了】。合并式补拷之后这条口径变得很干脆：没有失败项就是做完
		   （要么拷了/补了东西，要么包里本来就没有可搬的东西 —— 后者也写标记，免得每次载入都重扫盘）。
		   有任何失败项就是没做完 ⇒ 不写标记、下次载入接着补（t6 F1 要的正是这一点：半迁移不许被认证成完成）。 */
		performed: errors.length === 0,
		reason: errors.length > 0 ? `${errors.length} 项失败（下次载入会重试）` : nothingToMigrate ? "包里没有可迁移的旧数据" : "",
		items,
		errors,
		markerPath: migrationMarkerPath(dst),
	};
}

/**
 * 收编退路期的写入（t6 F2）。场景：某一轮载入时数据目录建不起来 ⇒ resolveUsableDataPlan 退到
 * <包>/data（source=fallback-bundle-data），此后用户改设置、存条目都写在那一格里面。等下一轮
 * 数据目录恢复可写，这些写入必须回到真正的数据目录 —— 否则它们既不会被搬回、也无人点名，
 * 会被【更早的】#19 前的包内旧副本盖掉（用户设置回退），并在下一次升级里照样蒸发。
 * 与 migrateFromBundle 的两点关键不同：
 *   ① 【不看迁移标记】—— 退路可以在任何一轮载入再发生，一次性标记会把这条路锁死；
 *   ② 同名文件【按 mtime 认新不认旧】（见 adoptTree）—— 退路里那份是用户现值，旧副本不能让位。
 * 幂等：第二轮全是 kept，一个文件都不重写。永不删源（退路那格留着，排查时能对上）。
 * 返回 { attempted, performed, reason, copied, overwritten, kept, bytes, overwrittenPaths, errors, fallbackDir, dataDir }。
 */
export function adoptFallbackWrites(options = {}) {
	const { dataDir, bundleDir, log = console } = options;
	const out = { attempted: false, performed: false, reason: "", copied: 0, overwritten: 0, kept: 0, bytes: 0, overwrittenPaths: [], errors: [], fallbackDir: null, dataDir: null };
	if (cleanPath(dataDir) === null || cleanPath(bundleDir) === null) {
		out.reason = "路径没给全，跳过退路收编";
		return out;
	}
	const fb = bundleFallbackDir(bundleDir);
	const dst = resolve(dataDir);
	out.fallbackDir = fb;
	out.dataDir = dst;
	if (resolve(fb) === dst) {
		out.reason = "当前用的就是退路目录，无需收编";
		return out;
	}
	if (!existsSync(fb)) {
		out.reason = "没有退路目录，无需收编";
		return out; // 常规路径（包外数据目录）上这就是个 existsSync，成本可忽略
	}
	out.attempted = true;
	const tally = { copied: 0, overwritten: 0, kept: 0, bytes: 0, overwrittenPaths: [] };
	for (const item of MIGRATABLE_ITEMS) {
		const from = join(fb, item.path);
		if (!existsSync(from)) continue;
		try {
			adoptTree(from, join(dst, item.path), tally, fb);
		} catch (error) {
			out.errors.push({ path: item.path, error: error instanceof Error ? error.message : String(error) });
		}
	}
	out.copied = tally.copied;
	out.overwritten = tally.overwritten;
	out.kept = tally.kept;
	out.bytes = tally.bytes;
	out.overwrittenPaths = tally.overwrittenPaths;
	out.performed = out.errors.length === 0;
	out.reason = out.errors.length > 0 ? `${out.errors.length} 项失败（下次载入会重试）` : tally.copied + tally.overwritten === 0 ? "退路里没有更新的写入" : "";
	if (tally.copied + tally.overwritten > 0) {
		if (log?.warn) log.warn(`dsh-comfyui: 已把退路目录 ${fb} 里的写入收编进数据目录 ${dst}（新增 ${tally.copied} · 换旧 ${tally.overwritten}${tally.overwrittenPaths.length > 0 ? `：${tally.overwrittenPaths.join(", ")}` : ""} · 保持不动 ${tally.kept}）；退路里的原件保持不动`);
	}
	for (const failure of out.errors) {
		if (log?.warn) log.warn(`dsh-comfyui: 退路收编未完成 ${failure.path}: ${failure.error}（退路原件仍在，下次载入会重试）`);
	}
	return out;
}

/**
 * t6 F3 的口径把手：插件被【惰性访问器】先手初始化时，数据面会先按「没有宿主主目录那一档」解析
 * （resolveDataDir 的 ③/④ 档）并锁死；ctx 的 shellEnv.dshHome（② 档）要等 apply() 才可达。
 * 这里把两边各解析一次做对比：不一致就 return 一句点名两个目录的话（调用方拿去 warn），一致 return null。
 * 【有意不切目录】—— 三枚 store 在 apply() 里按值捕获进路由工厂，中途换目录会造出第二套生命周期；
 * 真要修得在先手阶段就能拿到宿主档（那是宿主侧的事），所以本轮只做「点名 + 重启生效」。
 */
export function dataDirDriftNote(lockedPlan, hostDshHome, bundleDir) {
	const lockedDir = lockedPlan && typeof lockedPlan.dir === "string" ? lockedPlan.dir : null;
	if (lockedDir === null) return null;
	const again = resolveDataDir({ bundleDir, hostDshHome });
	if (again.dir === null || resolve(again.dir) === resolve(lockedDir)) return null;
	return `数据目录换了（先手已把数据面锁在 ${lockedDir}（来源 ${lockedPlan.source}），宿主主目录那档此刻解析出 ${again.dir}（来源 ${again.source}））—— 本轮仍按先手那份走，要换过去请重启宿主`;
}

/** 给状态路由的一行摘要（不改盘，只把解析结果摊平）。 */
export function dataDirStatus(dataDirPlan) {
	if (!dataDirPlan) return null;
	return {
		dir: dataDirPlan.dir,
		source: dataDirPlan.source,
		dshHome: dataDirPlan.dshHome,
		/* 退路残留的点名口径（t6 F2 最低要求那一条）：这一格在不在、还有多少文件【没】被收编。
		   pending>0 ⇒ index.js 在激活时会 warn 点名两个目录；present=false 就是常规路径（数据目录在包外）。
		   bundleDir 没给（老调用方 / 只解析主目录那档）就整个回 null，不猜。 */
		fallback: (() => {
			if (dataDirPlan.dir === null || dataDirPlan.bundleDir == null) return null;
			const fb = bundleFallbackDir(dataDirPlan.bundleDir);
			const current = resolve(fb) === resolve(dataDirPlan.dir);
			return { dir: fb, current, present: existsSync(fb), pending: current ? 0 : pendingAdoptFiles(fb, dataDirPlan.dir) };
		})(),
		mark: (() => {
			const record = dataDirPlan.dir === null ? null : readMigrationRecord(dataDirPlan.dir);
			return record === null ? null : { migratedAt: record.migratedAt, pluginVersion: record.pluginVersion, sourceBundleDir: record.sourceBundleDir, copied: record.copied, bytes: record.bytes };
		})(),
	};
}
