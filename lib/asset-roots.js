/* 1.0.0 长期目标 M1（docs/1.0.0-longterm-design.md §3.1）：资产三根从插件包目录搬到数据目录。
   ------------------------------------------------------------------
   为什么要搬（用户 m00344 的长期目标，归因见 docs/1.0.0-input-chain-recon.md）：
   「原图交给模型」这件事的前置条件是【原件还在盘上】。0.9.11 之前三根都住在插件包里
   （lib/assets.js 的 TMP_ROOT/SESSIONS_ROOT/PREVIEW_ROOT = <BUNDLE_DIR>/tmp|sessions|preview），
   而插件升级会整目录替换包 ⇒ 收进托盘的原图、保存过的副本、可拖显示副本会随升级蒸发。
   0.9.5 的 #19 把 settings/store 搬到了 <dshHome>/plugin-data/@mugencomic/dsh-comfyui（lib/data-dir.js），
   这一轮把资产三根跟着搬到同一数据目录下的 assets/v1/，并把「升级即蒸发」这条从根上断掉。

   三条硬口径（T12 复审按这三条核）：
   ① 只搬不改名、旧根不清空也不删除【持久资产】—— sessions 那一根是要保的用户资产，逐条 rename，
      撞名跳过并保留旧份，绝不覆盖用户已有的文件；
   ② tmp / preview 是 scratch（契约就是每次载入清空），旧根里那两棵只做原地清扫，
      不参与「搬」——把一次性字节搬到新根再清一遍是白折腾磁盘；
   ③ 任何一步失败只告警、不抛，插件照常起（宁可资产还在旧根、也不要激活失败）。 */

import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BUNDLE_DATA_DIR_NAME, DATA_DIR_ENV, resolveDataDir } from "./data-dir.js";

/** 数据目录下的资产根子路径（与 lib/data-dir.js 的 settings.json/store 同级）。 */
export const ASSET_ROOTS_SUBPATH = join("assets", "v1");

/** 三根在 assets/v1 下的目录名（与搬之前包里的名字一一对应，迁移就是同名换爹）。 */
export const ASSET_TMP_DIR_NAME = "tmp";
export const ASSET_SESSIONS_DIR_NAME = "sessions";
export const ASSET_PREVIEW_DIR_NAME = "preview";

/** 包目录下的旧根名（迁移来源 + 旧路径的只读回退都靠这三枚）。 */
export const LEGACY_ASSET_DIR_NAMES = Object.freeze([ASSET_TMP_DIR_NAME, ASSET_SESSIONS_DIR_NAME, ASSET_PREVIEW_DIR_NAME]);

/** 三根里【跨载入要活的持久资产】住在哪一根（保存过的副本 + 1.0.0 收下的输入原件）⇒ 迁移只搬它。
    另两根是 scratch：index.js 每次载入都清空它们，搬过去等于把一次性字节复制一遍再清。 */
export const DURABLE_ASSET_ROOT_DIR = ASSET_SESSIONS_DIR_NAME;

/** 一次性迁移的完成标记（写在数据目录根，与 0.9.5 那份 .dsh-comfyui-data-migration.json 同族但独立，
    两者断言的东西不是一回事：那份说的是 settings/store，这一份说的是资产三根）。 */
export const ASSET_ROOTS_MARKER_FILE = ".dsh-comfyui-asset-roots.json";
/** 标记的格式版本，字段以后再长。 */
export const ASSET_ROOTS_SCHEMA = 1;

/** 迁移时逐条搬目录项的递归深度帽：资产布局最深就三段（<sid>/<kind>/<file>），超过就是异常结构。 */
export const LEGACY_MOVE_MAX_DEPTH = 6;
/** 标记里愿意列出来的条目数上限（只为可读，不参与判定）。 */
export const MIGRATION_REPORT_LIMIT = 40;

/** 空白串按「没设」处理（与 lib/data-dir.js 的 cleanPath 同口径）。 */
function clean(value) {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed === "" ? null : trimmed;
}

/**
 * 算出资产三根（纯路径运算，除了一次 mkdirSync 探可写之外不改内容）。
 * options：
 *   dataDir    显式数据目录（测试夹具与 index.js 拿到宿主档之后要用它）；没给就按 lib/data-dir.js 的档位解析。
 *   bundleDir  包目录（必填：旧根要从它算，退路也在它下面）。
 *   hostDshHome / env / home  透传给 resolveDataDir，让测试能钉死解析档位。
 * 返回 { dataDir, dataDirSource, root, tmpRoot, sessionsRoot, previewRoot, legacy:{tmpRoot,sessionsRoot,previewRoot},
 *        fallback, primaryDir, primaryError }
 * fallback:true 意味着资产根【落在包内】—— 那一格会随插件升级被替换，回执与状态出口要点名（C-6）。
 */
export function resolveAssetRoots(options = {}) {
	const { dataDir: explicitDataDir = null, bundleDir, hostDshHome = null, env = process.env, home } = options;
	const bundle = clean(bundleDir) === null ? null : resolve(bundleDir);
	const fromExplicit = clean(explicitDataDir);
	let dataDir = null;
	let dataDirSource = "";
	if (fromExplicit !== null) {
		dataDir = resolve(fromExplicit);
		dataDirSource = "explicit";
	} else {
		const plan = resolveDataDir({ bundleDir: bundle, hostDshHome, env, ...(home === undefined ? {} : { home }) });
		dataDir = plan.dir;
		dataDirSource = plan.source;
	}
	if (dataDir === null) {
		// 解析不出数据目录（调用方连 bundleDir 都没给）：只能落在包内的 data/ 退路，后面 apply 会大声点名。
		dataDir = bundle === null ? resolve(ASSET_ROOTS_SUBPATH, "..") : join(bundle, BUNDLE_DATA_DIR_NAME);
		dataDirSource = "pending-bundle-dir";
	}
	const primary = build(dataDir, bundle);
	if (ensureDirWritable(primary.root)) return { ...primary, dataDir, dataDirSource, fallback: false, primaryDir: primary.root, primaryError: null };
	// 数据目录那一档建不出来（权限、只读盘、 roaming 挡路）：退到 <包>/data/assets/v1，语义同 lib/data-dir.js 的退路。
	const fallbackDir = bundle === null ? dataDir : join(bundle, BUNDLE_DATA_DIR_NAME);
	const fallbackRoots = build(fallbackDir, bundle);
	if (ensureDirWritable(fallbackRoots.root)) {
		return { ...fallbackRoots, dataDir: fallbackDir, dataDirSource: "fallback-bundle-data", fallback: true, primaryDir: primary.root, primaryError: `资产根 ${primary.root} 不可用` };
	}
	// 连退路都建不出来：仍然返回主路径，让后面的告警去点名，插件不该因此起不来。
	return { ...primary, dataDir, dataDirSource, fallback: false, primaryDir: primary.root, primaryError: `资产根 ${primary.root} 与退路 ${fallbackRoots.root} 都不可用` };
}

function build(dataDir, bundle) {
	const root = join(dataDir, ASSET_ROOTS_SUBPATH);
	return {
		root,
		tmpRoot: join(root, ASSET_TMP_DIR_NAME),
		sessionsRoot: join(root, ASSET_SESSIONS_DIR_NAME),
		previewRoot: join(root, ASSET_PREVIEW_DIR_NAME),
		legacy: bundle === null ? { tmpRoot: null, sessionsRoot: null, previewRoot: null } : {
			tmpRoot: join(bundle, ASSET_TMP_DIR_NAME),
			sessionsRoot: join(bundle, ASSET_SESSIONS_DIR_NAME),
			previewRoot: join(bundle, ASSET_PREVIEW_DIR_NAME),
		},
	};
}

/** 建目录并探一次可写（幂等；只回 true/false，异常一律吞掉由调用方告警）。 */
function ensureDirWritable(dir) {
	try {
		mkdirSync(dir, { recursive: true });
		return existsSync(dir);
	} catch {
		return false;
	}
}

/** 把三根各自建出来（apply 里在清扫之前调，语义同 index.js 对旧根做的那一发）。 */
export function ensureAssetRoots(roots, log = console) {
	const failed = [];
	for (const dir of [roots.tmpRoot, roots.sessionsRoot, roots.previewRoot]) {
		if (!ensureDirWritable(dir)) failed.push(dir);
	}
	if (failed.length > 0 && log?.warn) log.warn(`dsh-comfyui: 资产根建不出来：${failed.join(", ")}`);
	return { ok: failed.length === 0, failed };
}

/** 旧根的绝对路径列表（迁移来源、以及 isManaged 的只读回退都吃这一份）。 */
export function legacyAssetRootDirs(rootsOrBundle) {
	if (typeof rootsOrBundle === "string") {
		const bundle = clean(rootsOrBundle);
		if (bundle === null) return [];
		return LEGACY_ASSET_DIR_NAMES.map((name) => join(resolve(bundle), name));
	}
	const legacy = rootsOrBundle?.legacy;
	if (!legacy) return [];
	return LEGACY_ASSET_DIR_NAMES.map((name) => clean(legacy[name === ASSET_TMP_DIR_NAME ? "tmpRoot" : name === ASSET_SESSIONS_DIR_NAME ? "sessionsRoot" : "previewRoot"])).filter((dir) => dir !== null);
}

/** 标记文件在哪（数据目录根）。 */
export function assetRootsMarkerFile(dataDir) {
	return join(resolve(dataDir), ASSET_ROOTS_MARKER_FILE);
}

/** 读迁移标记（读不到/解析失败一律 null，按「没搬过」处理——宁可多搬一次，不要少搬）。 */
export function readAssetRootsMarker(dataDir) {
	try {
		const file = assetRootsMarkerFile(dataDir);
		if (!existsSync(file)) return null;
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		if (!parsed || typeof parsed !== "object" || Number(parsed.schema) !== ASSET_ROOTS_SCHEMA) return null;
		return parsed;
	} catch {
		return null;
	}
}

/** 写迁移标记。只在【没有失败项】时由调用方写（口径同 0.9.5 那份：失败就不写标记，下次载入重试）。 */
export function writeAssetRootsMarker(dataDir, payload = {}, log = console) {
	try {
		mkdirSync(resolve(dataDir), { recursive: true });
		const body = {
			schema: ASSET_ROOTS_SCHEMA,
			at: new Date().toISOString(),
			targetRoot: clean(payload.targetRoot) ?? null,
			durableMoved: Number(payload.durableMoved) || 0,
			durableSkipped: Number(payload.durableSkipped) || 0,
			scratchSwept: payload.scratchSwept === true,
			moved: (Array.isArray(payload.moved) ? payload.moved : []).slice(0, MIGRATION_REPORT_LIMIT),
			skipped: (Array.isArray(payload.skipped) ? payload.skipped : []).slice(0, MIGRATION_REPORT_LIMIT),
			errors: (Array.isArray(payload.errors) ? payload.errors : []).slice(0, MIGRATION_REPORT_LIMIT),
		};
		writeFileSync(assetRootsMarkerFile(dataDir), `${JSON.stringify(body, null, 2)}\n`, "utf8");
		return { ok: true, file: assetRootsMarkerFile(dataDir) };
	} catch (error) {
		if (log?.warn) log.warn(`dsh-comfyui: 资产根迁移标记写不下 ${assetRootsMarkerFile(dataDir)}: ${error instanceof Error ? error.message : String(error)}`);
		return { ok: false, error };
	}
}

/**
 * 一次性迁移：把包里的旧根搬到数据目录下的 assets/v1。
 * 口径（design §3.1 决策 1/2/3，T8 不再选）：
 *   · 持久根（sessions）逐条搬：目标整根不存在 ⇒ 整根 rename；存在 ⇒ 逐目录项搬，撞名【跳过并保留旧份】，
 *     绝不覆盖用户已有文件；rename 撞 EXDEV/EPERM（跨盘、被占用）⇒ 退【只复制、不删源】（copyThenKeepLegacy）。
 *     这里刻意不 copy-then-rm：搬一半就丢原件的代价，比旧根多留一份重复字节大得多 —— 插件从不 rm 用户的字节。
 *     旧根那份怎么处置：托盘那枚「列出未登记文件」按钮（连同旧根自身的只读行）能把它定位出来 —— 只读、只指路，界面没有独立节标题；
 *     要清理由人在文件管理器里删（T20 #4 定案，理由与代价写在 docs/1.0.0-longterm-design.md §7.1 差别表）。
 *   · scratch 根（tmp/preview）不搬，只做原地清扫（它们本来就是每次载入清空的临时字节）。
 *   · 全程不抛：任何异常收进 errors，由调用方决定告警与是否写标记。
 * options：{ markerAlreadyDone, sweepScratch, log }
 */
export function migrateLegacyAssetRoots(roots, options = {}) {
	const { markerAlreadyDone = false, sweepScratch = true, log = console } = options;
	const report = { attempted: false, durableMoved: 0, durableSkipped: 0, scratchSwept: false, moved: [], skipped: [], errors: [] };
	if (markerAlreadyDone) return report;
	const legacyRoots = legacyAssetRootDirs(roots);
	if (legacyRoots.length === 0) return report;
	report.attempted = true;
	/* 旧根里若有一根【就是】新根（有人把 DSH_COMFYUI_DATA_DIR 指回包目录），跳过，别自己搬自己。 */
	const newDirs = [roots.tmpRoot, roots.sessionsRoot, roots.previewRoot].map((dir) => resolve(dir));
	for (const name of LEGACY_ASSET_DIR_NAMES) {
		const legacyDir = name === ASSET_TMP_DIR_NAME ? roots.legacy?.tmpRoot : name === ASSET_SESSIONS_DIR_NAME ? roots.legacy?.sessionsRoot : roots.legacy?.previewRoot;
		if (clean(legacyDir) === null) continue;
		const legacyAbs = resolve(legacyDir);
		if (newDirs.includes(legacyAbs)) continue;
		let present = false;
		try {
			present = existsSync(legacyAbs) && lstatSync(legacyAbs).isDirectory();
		} catch {
			present = false;
		}
		if (!present) continue;
		if (name === DURABLE_ASSET_ROOT_DIR) {
			// 持久资产那一根：逐条搬、撞名保留旧份（口径见上面 migrateLegacyAssetRoots 的注释）。
			moveLegacyTree(legacyAbs, resolve(roots.sessionsRoot), report, "", 0);
			continue;
		}
		// scratch：tmp / preview —— 只做原地清扫（内容删掉、目录本身留着，语义与 index.js 的 sweepScratchDir 一致）。
		if (sweepScratch) {
			const swept = sweepLegacyScratchRoot(legacyAbs);
			report.scratchSwept = report.scratchSwept || swept.ok;
			if (!swept.ok) report.errors.push(`清扫旧 scratch 根 ${legacyAbs} 失败：${swept.error}`);
		}
	}
	if (report.durableMoved > 0 || report.durableSkipped > 0 || report.scratchSwept) {
		if (log?.log) log.log(`dsh-comfyui: 资产根迁移 ${roots.sessionsRoot} —— 搬 ${report.durableMoved} 项、跳过 ${report.durableSkipped} 项、旧 scratch ${report.scratchSwept ? "已清" : "未清"}`);
	}
	return report;
}

/** 逐目录项搬一棵旧根到新根（目标不存在 ⇒ 整根 rename；存在 ⇒ 逐项搬，撞名保留旧份）。 */
function moveLegacyTree(legacyDir, targetDir, report, rel, depth) {
	if (depth > LEGACY_MOVE_MAX_DEPTH) {
		report.skipped.push(`${rel === "" ? legacyDir : rel}（深度超过 ${LEGACY_MOVE_MAX_DEPTH}，不当资产搬）`);
		return;
	}
	if (depth === 0 && !existsSync(targetDir)) {
		try {
			// 只造目标的【父】目录：整根 rename 的落点必须是【不存在】的名字，
			// 先 mkdir(targetDir) 再 rename 到它上面，Windows 会 EPERM/already-exists，快路就废了。
			mkdirSync(resolve(targetDir, ".."), { recursive: true });
			renameSync(legacyDir, targetDir);
			report.moved.push(`${rel === "" ? legacyDir : rel} → ${targetDir}`);
			report.durableMoved += 1;
			return;
		} catch (error) {
			// 整根 rename 失败（多半是跨盘 EXDEV，或目标已被 ensureAssetRoots 建出来了）：退到逐项搬。
			report.errors.push(`整根搬 ${legacyDir} → ${targetDir} 未成（${error instanceof Error ? error.message : String(error)}），改逐项搬`);
		}
	}
	let names = [];
	try {
		names = readdirSync(legacyDir);
	} catch (error) {
		report.errors.push(`读旧根 ${legacyDir} 失败：${error instanceof Error ? error.message : String(error)}`);
		return;
	}
	for (const name of names) {
		const from = join(legacyDir, name);
		const to = join(targetDir, name);
		const nextRel = rel === "" ? name : `${rel}/${name}`;
		if (existsSync(to)) {
			// 目标已有同名（新根里那份是这一轮刚写的、或上一轮搬剩下的）：不覆盖，保留旧份，让用户能自己处置。
			report.skipped.push(nextRel);
			report.durableSkipped += 1;
			continue;
		}
		try {
			renameSync(from, to);
			report.moved.push(nextRel);
			report.durableMoved += 1;
		} catch (error) {
			const code = error?.code;
			if (code === "EXDEV" || code === "EPERM") {
				const copied = copyThenKeepLegacy(from, to, depth);
				if (copied.ok) {
					report.moved.push(`${nextRel}（copy，跨盘/占用，旧根那份保留）`);
					report.durableMoved += 1;
				} else {
					report.errors.push(`搬 ${nextRel} 失败：${copied.error}`);
				}
			} else {
				report.errors.push(`搬 ${nextRel} 失败：${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}
}

/** 跨盘/被占用时的退路：复制内容、旧根那份【保留】（绝不 rm —— 宁可留旧字节也不要搬一半）。 */
function copyThenKeepLegacy(from, to, depth) {
	const errors = [];
	try {
		mkdirSync(to, { recursive: true });
		const names = readdirSync(from);
		for (const name of names) {
			const failure = copyEntry(join(from, name), join(to, name), depth + 1);
			if (failure !== null) errors.push(failure);
		}
	} catch (error) {
		errors.push(error instanceof Error ? error.message : String(error));
	}
	return errors.length === 0 ? { ok: true } : { ok: false, error: errors.join("; ") };
}

/* 搬一条目录项。这条【不抛】，返回 null 或一条「哪儿出了什么」的字符串：
   verify-stream-safety §4 要求 lib 里每个危险同步 fs 调用都在 try 之内，而递归往下的每一层
   都在调用方那个 try 之外 —— 一个 EPERM 冒上去会把整次根迁移变成异常（迁移只许记账，不许抛）。 */
function copyEntry(from, to, depth) {
	if (depth > LEGACY_MOVE_MAX_DEPTH) return null;
	try {
		const st = lstatSync(from);
		if (st.isDirectory()) {
			mkdirSync(to, { recursive: true });
			for (const name of readdirSync(from)) {
				const failure = copyEntry(join(from, name), join(to, name), depth + 1);
				if (failure !== null) return failure;
			}
			return null;
		}
		if (st.isFile()) {
			copyFileSync(from, to);
			return null;
		}
		// 设备/套接字/符号链接：不是资产，跳过（资产布局里不该出现，出现也不是我该搬的东西）。
		return null;
	} catch (error) {
		return `${from}: ${error instanceof Error ? error.message : String(error)}`;
	}
}

/** 原地清一棵旧 scratch 根的内容（保留根目录本身），失败只回错不抛。 */
function sweepLegacyScratchRoot(dir) {
	try {
		for (const name of readdirSync(dir)) {
			rmSync(join(dir, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 60 });
		}
		return { ok: true };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/** 状态出口用的一行摘要（L4 能力回执要说清资产根在哪、是不是落在包内）。 */
export function assetRootsStatus(roots, report = null) {
	return {
		assetsRoot: roots.root,
		tmpRoot: roots.tmpRoot,
		sessionsRoot: roots.sessionsRoot,
		previewRoot: roots.previewRoot,
		inPackage: roots.fallback === true,
		dataDirSource: roots.dataDirSource ?? null,
		legacyRoots: legacyAssetRootDirs(roots),
		migration: report === null ? null : { moved: report.durableMoved, skipped: report.durableSkipped, scratchSwept: report.scratchSwept, errors: report.errors.length },
	};
}

/** 环境变量把手（回执与告警里要点名，用户照着修就能把资产根指到别处）。 */
export const ASSET_ROOTS_ENV_HANDLE = DATA_DIR_ENV;
