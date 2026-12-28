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
import { createHash } from "node:crypto";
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
/** 标记里【断言的是什么】（1.0.0 t7 收 0.9.6 #13 / T17）。
 *  真机上那份标记写的是 pluginVersion 0.9.4，而 0.9.4 之后迁移语义改过两次（#4 空目录不搬、t6 F1/F2
 *  合并式补拷与退路收编）⇒【插件版本号不能当「这份标记是在哪一版语义下写的」的证据】。
 *  这一枚字符串就是为了让状态出口能说清：这份标记断言的只是「那一轮收尾时没有失败项」，
 *  不是「从此不会再动数据目录」；缺这一枚的旧标记按 legacy 对待。
 *  【不抬 MIGRATION_SCHEMA】—— 抬了会让真机那份 schema=1 被判「没迁移过」，于是整台机器重跑一遍迁移，
 *  那是行为变化，不在清理轮里做。 */
export const MIGRATION_COMPLETION_SEMANTICS = "no-errors-at-write-time";
/** 收编覆盖【之前】把被覆盖的那一份存到这里（数据目录下的子目录，随数据目录一起备份就走）。
 *  1.0.0 t7 收 0.9.6 §0.9.6 #5 / T16-F1：原先覆盖是裸 copyFileSync，用户现值一旦被退路旧货（mtime 被回拨、
 *  或文件系统把 mtime 取整到秒导致「严格更新」判反）盖掉就不可恢复。 */
export const ADOPT_BACKUP_SUBDIR = ".dsh-adopt-backups";
/** 算内容指纹时跳过的上限：数据目录里理论上只该有设置与条目 json，超这个数就不是该被收编的东西。 */
export const ADOPT_HASH_LIMIT_BYTES = 32 * 1024 * 1024;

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
	/* 1.0.0 t7（收 0.9.6 §0.9.6 #6 / T16-F2）：这一格原先只看 existsSync —— 目标那里若是【目录 / 符号链接 / 设备】
	   （用户在数据目录里手建了同名目录，或上一轮迁移半路打断留下半个形状），源那一枚【普通文件】既拷不进去、
	   也不报错：整棵树看起来「迁移完成」，下一轮写入却在那个形状上炸，而且永远没人点名。
	   现在按 lstat 比形状：形状不对不拷、也不算拷过，记进 counter.shapeMismatchPaths 由 migrateFromBundle 点名。
	   【不删】目标那一格——那是用户现值，删它等于替用户做决定（要清理由人来做，见状态路由的告警文案）。 */
	const here = statOrNull(dst);
	if (here !== null) {
		if (!here.isFile()) {
			counter.shapeMismatch = (counter.shapeMismatch ?? 0) + 1;
			if (Array.isArray(counter.shapeMismatchPaths) && counter.shapeMismatchPaths.length < 40) {
				counter.shapeMismatchPaths.push(`${relative(resolve(counter.shapeMismatchRoot ?? dst), dst).replace(/\\/g, "/")}（目标是${here.isDirectory() ? "目录" : "非普通文件"}，源是普通文件）`);
			}
			return { copied: 0, kept: 0 };
		}
		return { copied: 0, kept: 1 }; // 目标已有同一份普通文件 ⇒ 不覆盖（数据目录里的是用户现值）
	}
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

/** 内容指纹（sha256 前 12 位；收编前对照两侧、以及备份台账要用它点名）。
 *  不是普通文件 / 超过上限 / 任何一次读失败 ⇒ null，一律不抛（指纹只是辅助信息，不该把收编炸掉）。 */
function sha256Head(path, limitBytes = ADOPT_HASH_LIMIT_BYTES) {
	try {
		const st = lstatSync(path);
		if (!st.isFile() || st.size > limitBytes) return null;
		return createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 12);
	} catch {
		return null;
	}
}

/** 备份目录那一层的时间戳：ISO，但把 `:` 与 `.` 换成 `-`（Windows 不允许冒号进文件名）。 */
function backupStamp(now = new Date()) {
	return now.toISOString().replace(/[:.]/g, "-");
}

/**
 * 退路收编用的遍历（t6 F2）：目标缺文件就拷；目标已有同名文件时【认新不认旧】——
 * 源 mtime 严格新于目标才覆盖（退路里那份是用户在「数据目录建不起来」那一轮写的现值，
 * 而数据目录/包里的同名副本可能是 #19 之前留下的旧货）。等 mtime 或目标更新 ⇒ 保持目标不动，
 * 这一条保护的是「收编之后用户又在数据目录里改了东西」的场景（第二轮收编必须全是 kept）。
 * 永不删源。失败带上下文往上抛，由 adoptFallbackWrites 记成 errors。
 * 1.0.0 t7（收 0.9.6 #5 / T16-F1、#6 / T16-F2）在「要覆盖」这一支上加了三件事：
 *   · 目标那一格不是普通文件 ⇒ 记 shapeMismatch，不覆盖也不删（旧代码把它记成 kept，数字会说谎）；
 *   · 两侧 sha256 前 12 位一致 ⇒ 只记 identical，既不覆盖也不留备份（mtime 在这里已经没有意义）；
 *   · 真要覆盖 ⇒ 先把被覆盖那一份拷进 backupDir（<数据目录>/.dsh-adopt-backups/<这一轮时间戳>/），
 *     备份写不进去就抛错【不覆盖】——「取 mtime 新的」这条判据没有别的先后信息可用，而 mtime 会被回拨、
 *     会被取整到秒、也会被备份工具改写，判反过一次的代价原先是不可恢复。
 */
function adoptTree(src, dst, tally, srcRoot, backupDir) {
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
			adoptTree(join(src, entry.name), join(dst, entry.name), tally, srcRoot, backupDir);
		}
		return;
	}
	if (!stat.isFile()) return; // 设备/管道一类不搬
	const here = statOrNull(dst);
	if (here !== null) {
		if (!here.isFile()) {
			/* 1.0.0 t7（同 #6 的形状口径）：数据目录那一格不是普通文件（同名目录 / 链接 / 设备）⇒ 既不能盖、
			   也不能记成「已收编」；记一条异常，由 adoptFallbackWrites 点名，绝不顺手删掉用户那一格。 */
			tally.shapeMismatch += 1;
			if (tally.shapeMismatchPaths.length < 40) {
				tally.shapeMismatchPaths.push(`${relative(srcRoot, src).replace(/\\/g, "/")}（数据目录里那一格是${here.isDirectory() ? "目录" : "非普通文件"}，收编没碰它）`);
			}
			return;
		}
		if (!(here.mtimeMs < stat.mtimeMs)) {
			tally.kept += 1;
			return; // 目标这份更新（或一样新）⇒ 用户现值在目标那边，不能被退路旧副本盖掉
		}
		const rel = relative(srcRoot, src).replace(/\\/g, "/");
		const dstSha = sha256Head(dst);
		const srcSha = sha256Head(src);
		if (dstSha !== null && srcSha !== null && dstSha === srcSha) {
			/* 两侧内容一字不差 ⇒ 覆盖与备份都是多余的（mtime 谁新谁旧在这里没有意义）。
			   登记里那句「内容相同跳过 + warn 带 sha12」指的就是这一支。 */
			tally.kept += 1;
			tally.identical += 1;
			if (tally.identicalPaths.length < 40) tally.identicalPaths.push(`${rel}（两侧 sha256 前 12 位同为 ${dstSha}）`);
			return;
		}
		/* 覆盖【之前】把被覆盖的那一份存进 backupDir（1.0.0 t7 收 0.9.6 #5 / T16-F1）：
		   「两边都在取 mtime 新的」这条判据在迁移场景没有别的先后信息可用，而 mtime 会被回拨、会被取整到秒、
		   也会被备份工具改写 ⇒ 判反过一次的代价原先是【不可恢复】。备份按时间戳分一层、相对路径原样保留，
		   要逐个比对还是整目录删掉都由人决定。备份写不进去 ⇒ 这一格【不覆盖】，把异常抛出去。 */
		const backupPath = join(backupDir, rel);
		try {
			mkdirSync(resolve(backupPath, ".."), { recursive: true });
			copyFileSync(dst, backupPath);
		} catch (error) {
			throw new Error(`cannot back up ${dst} before overwriting it: ${error instanceof Error ? error.message : String(error)}`);
		}
		try {
			copyFileSync(src, dst);
		} catch (error) {
			throw new Error(`cannot overwrite-with-newer ${src} → ${dst}: ${error instanceof Error ? error.message : String(error)}`);
		}
		tally.overwritten += 1;
		tally.backups += 1;
		tally.bytes += stat.size;
		if (tally.backupPaths.length < 40) tally.backupPaths.push(`${rel}（旧 ${dstSha ?? "指纹未取"} → ${backupPath}；进来那份 ${srcSha ?? "指纹未取"}）`);
		if (tally.overwrittenPaths.length < 40) tally.overwrittenPaths.push(rel);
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
	if (!here.isFile()) return 0; // 形状不符 ⇒ 收编根本不碰它，也不该报成「待收编」（1.0.0 t7 #6）
	if (!(here.mtimeMs < stat.mtimeMs)) return 0;
	/* 两侧内容一字不差 ⇒ 没有要换的东西（adoptTree 那一支只记 identical，不覆盖也不备份）。
	   这里要算一次指纹，所以口径与那边一致；退路里值得搬的都是设置与条目 json（几 KB 量级），
	   超过 ADOPT_HASH_LIMIT_BYTES 的一律不指纹，那种东西本来也不该出现在数据目录里。 */
	const dstSha = sha256Head(dst);
	const srcSha = sha256Head(src);
	if (dstSha !== null && srcSha !== null && dstSha === srcSha) return 0;
	return 1;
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
		const itemBytes = { bytes: 0, shapeMismatch: 0, shapeMismatchPaths: [], shapeMismatchRoot: to };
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
				const shapeRows = itemBytes.shapeMismatchPaths ?? [];
				items.push({ path: item.path, action: "merged", files: merged.copied, kept: merged.kept, bytes: itemBytes.bytes, ...(shapeRows.length > 0 ? { shapeMismatch: shapeRows.length, shapeMismatchPaths: shapeRows } : {}) });
				if (shapeRows.length > 0 && log?.warn) {
					/* 不是 error：写完成标记、下次别再重试同一格（那一格要靠人去清，重试一万次也不会变成普通文件）；
					   但必须点名，否则「补拷了几个文件」这个数字会悄悄少，用户以为升级把内容换全了。 */
					log.warn(`dsh-comfyui: 数据目录里有 ${shapeRows.length} 处与包内文件【形状不符】（同名但不是普通文件），本次没有覆盖也没有删：${shapeRows.join("；")}`);
				}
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
			/* 1.0.0 t7（收 0.9.6 #13 / T17）：真机上那份标记写的是 pluginVersion 0.9.4，而 0.9.4 之后迁移语义
			   改过两次（#4 空目录、t6 F1/F2 合并式补拷与收编）⇒【版本号不能当「这份标记是哪一版语义下写的」
			   的证据】。加一枚语义戳说明这份标记断言的是什么：它只在 errors.length === 0 时写，所以它断言的是
			   「这一轮没有失败项」，不是「从此不会再动」。旧标记（没有这一枚）一律按 legacy 对待：
			   只认「当时写过标记」，不认它等于哪一版的完成语义。
			   【不抬 MIGRATION_SCHEMA】—— 抬成 2 会让真机那份 schema=1 被判「没迁移过」，
			   于是整台机器重跑一遍迁移，那是行为变化，不在清理轮里做。 */
			completionSemantics: MIGRATION_COMPLETION_SEMANTICS,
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
	const tally = { copied: 0, overwritten: 0, kept: 0, bytes: 0, overwrittenPaths: [], identical: 0, identicalPaths: [], backups: 0, backupPaths: [], shapeMismatch: 0, shapeMismatchPaths: [] };
	/* 备份根 = <数据目录>/.dsh-adopt-backups/<这一轮收编的时间戳>/，相对路径原样保留：一轮收编一层，
	   事后要逐个比对还是整层删掉，都由人决定（1.0.0 t7 收 0.9.6 #5 / T16-F1）。
	   备份只写在【数据目录那一侧】，不写退路 ⇒ 收编遍历不会看见自己刚写的东西（不会自反馈）。 */
	const backupRoot = join(dst, ADOPT_BACKUP_SUBDIR, backupStamp());
	for (const item of MIGRATABLE_ITEMS) {
		const from = join(fb, item.path);
		if (!existsSync(from)) continue;
		try {
			adoptTree(from, join(dst, item.path), tally, fb, backupRoot);
		} catch (error) {
			out.errors.push({ path: item.path, error: error instanceof Error ? error.message : String(error) });
		}
	}
	out.copied = tally.copied;
	out.overwritten = tally.overwritten;
	out.kept = tally.kept;
	out.bytes = tally.bytes;
	out.overwrittenPaths = tally.overwrittenPaths;
	/* additive（老消费方只读前面那几枚，形状不变）：让「换旧」这一项自己说清代价与可撤销性。 */
	out.identical = tally.identical;
	out.identicalPaths = tally.identicalPaths;
	out.backups = tally.backups;
	out.backupPaths = tally.backupPaths;
	out.backupDir = tally.backups > 0 ? backupRoot : null;
	out.shapeMismatch = tally.shapeMismatch;
	out.shapeMismatchPaths = tally.shapeMismatchPaths;
	out.performed = out.errors.length === 0;
	out.reason = out.errors.length > 0 ? `${out.errors.length} 项失败（下次载入会重试）` : tally.copied + tally.overwritten === 0 ? "退路里没有更新的写入" : "";
	if (tally.copied + tally.overwritten > 0) {
		if (log?.warn) log.warn(`dsh-comfyui: 已把退路目录 ${fb} 里的写入收编进数据目录 ${dst}（新增 ${tally.copied} · 换旧 ${tally.overwritten}${tally.overwrittenPaths.length > 0 ? `：${tally.overwrittenPaths.join(", ")}` : ""} · 保持不动 ${tally.kept}${tally.identical > 0 ? ` · 其中 ${tally.identical} 份两侧内容一字不差，没有覆盖也没有备份` : ""}${tally.backups > 0 ? ` · 覆盖前已备份 ${tally.backups} 份到 ${backupRoot}` : ""}）；退路里的原件保持不动`);
	}
	if (tally.shapeMismatch > 0 && log?.warn) {
		/* 不记成 error：那一格要靠人去清（同名目录 / 链接），重试一万次也不会变成普通文件；
		   但必须点名，否则「换旧 / 新增」这两个数字会少说，用户以为退路里的东西全回来了。 */
		log.warn(`dsh-comfyui: 退路收编里有 ${tally.shapeMismatch} 处数据目录那一格【形状不符】（同名但不是普通文件），本次没有覆盖也没有删：${tally.shapeMismatchPaths.join("；")}`);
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
			if (record === null) return null;
			/* additive（1.0.0 t7 #13）：把「这份标记断言的是什么」摊到状态出口上。
			   旧标记没有 completionSemantics 这一枚 ⇒ 明确标 legacy：它只证明当时写过标记，
			   不证明它是按哪一版迁移语义写的（真机那份写着 pluginVersion 0.9.4，而 0.9.4 之后语义改过两次）。 */
			const stamped = record.completionSemantics === MIGRATION_COMPLETION_SEMANTICS;
			return {
				migratedAt: record.migratedAt,
				pluginVersion: record.pluginVersion,
				sourceBundleDir: record.sourceBundleDir,
				copied: record.copied,
				bytes: record.bytes,
				completionSemantics: stamped ? MIGRATION_COMPLETION_SEMANTICS : null,
				legacyMarker: !stamped,
				...(stamped ? {} : { markerNote: "这份迁移标记是旧版写的，没有语义戳：它只说明当时写过一个标记，不能当作「按哪一版语义迁移完成」的证据（当前语义戳＝那一轮收尾没有失败项）" }),
			};
		})(),
	};
}
