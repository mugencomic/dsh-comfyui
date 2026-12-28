import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { ASSET_BODY_BYTES, ASSET_KIND_BY_EXT, ASSET_LIST_MAX, ASSET_MIME_BY_EXT, SESSIONS_ROOT, THUMB_EXT, TMP_ROOT, assetRow, insideRoot, isManaged, isThumbPath, parseByteRange, pluginLandingFile, thumbForOrigin, thumbMetaPayload, thumbPathFor, thumbSidecarFor, validSessionId, walkPluginAssets } from "../assets.js";
/* 1.0.0 长期目标 M3/M4（docs/1.0.0-longterm-design.md §3.5）：托盘收图（ingest）、原图存在性（resolve）、
   非本插件文件可见性（strays）。单独一条 import —— 上面那行是既有套件的字面钉对象，一个字没动。
   注意 RESIDUAL-2 的扫盘只能走 walkStrayAssetFiles（lib/assets.js）：0.9.7 把这条文件里的裸扫盘计数
   钉成 0（要列东西必须过落点闸），所以路由层永远不许直接吃那个底层遍历。 */
import { ASSET_STRAYS_MAX, INGEST_BODY_BYTES, INGEST_MAX_FILE_BYTES, assetFingerprint, assetSidecarPayloadOf, findAssetByFingerprint, inputLandingPathFor, readAssetMetaSidecar, sniffImageExt, walkStrayAssetFiles, writeAssetMetaSidecar } from "../assets.js";
/* 1.0.0 T24 需求3（列表要能看见搬家前留在包内的旧根）：又单独一行 —— 上面两条 import 都是既有套件的字面钉对象。
   这两枚只是【旧根的名字】（lib/assets.js 从同一份 ASSET_ROOTS.legacy 取，路由不自己拼路径）：
   列表扫它们，写门不认它们 ⇒ 旧行只读。 */
import { LEGACY_SESSIONS_ROOT, LEGACY_TMP_ROOT, assetUploadLandingOf } from "../assets.js";
import { ROUTE_BASE, guardRoute, readJsonBody, sendError, sendJson, sendStreamFailure, streamFileResponse } from "../http.js";
import { videoSidecarPath, artifactSidecarPath } from "../runtime.js";

/* Asset routes (SPEC-assets.md §5): GET /comfyui/assets, POST /comfyui/assets/save,
   POST /comfyui/assets/delete, GET /comfyui/assets/raw, POST /comfyui/assets/reveal.
   The webServer arrives as a parameter, so an in-process driver can register these
   against a fake server. */

/** POST /comfyui/assets/reveal — reveal one managed file in the OS file manager (0.7.0 需求③). */
export const ASSET_REVEAL_ROUTE_PATH = `${ROUTE_BASE}/assets/reveal`;

/* 1.0.0 三条新路由的路径名（套件按名字钉，不按行号）：
     ingest  = 用户经托盘把【输入原图】交给插件（写 sessionsRoot/<sid>/input/ + sidecar）；
     resolve = 只读的存在性/身份查询（托盘显示「原图还在不在」、M4 回执点名引用去向）；
     strays  = 只读的「根内非本插件文件」列表（0.9.7 RESIDUAL-2：收口之后不许隐形）。 */
export const ASSET_INGEST_ROUTE_PATH = `${ROUTE_BASE}/assets/ingest`;
export const ASSET_RESOLVE_ROUTE_PATH = `${ROUTE_BASE}/assets/resolve`;
export const ASSET_STRAYS_ROUTE_PATH = `${ROUTE_BASE}/assets/strays`;

/**
 * The exact child-process spawn a reveal needs on `platform`, or null when the platform has
 * no file-manager reveal to call. Split out as a pure function because "which command line"
 * is the part worth pinning in a test — spawning explorer.exe in a test suite would pop a
 * window on the developer's machine, and a fake spawn proves nothing about the arguments.
 *
 * `explorer.exe /select,<path>` is quoted here as two arguments because that is what the
 * contract spells and what node-arg-unwrapping avoids: passing the whole path as one
 * argument (the single-argument form Windows' own parser expects) is the fallback if a real
 * machine ever opens the folder without selecting the file — one line, plus this comment.
 */
export function revealSpawnPlan(platform, abs) {
	if (platform !== "win32") return null;
	return { program: "explorer.exe", args: ["/select,", abs], options: { detached: true, stdio: "ignore" } };
}

/* ---- 0.8.0 需求①：大图的可拖显示副本（thumb/）-------------------------------------------
   证据链见 docs/0.8.0-thumb-design.md §1：Chromium 原生拖动送进 DataTransfer 的正是 <img> src
   指向的那份字节（0.7.2 那次「一次拖动进来两份文件」是直接实证：我们 add 的副本 + <img> 未写
   draggable 时浏览器自带的 src 字节 = 21 MB 原图，被宿主按 maxImageBytes 拒收），宿主 composer
   再按 maxImageBytes / maxImagePixels / maxImageDimension 三道闸门收图。所以托盘 / 画廊 / 灯箱的
   src 必须换成【同时】过三闸门的副本，原图一字节不动（files / Saved: / artifacts / 二采 sidecar
   全按原图走）。副本住在原图旁边的 thumb/ 子目录（lib/assets.js 的 thumbDirFor），walkAssetFiles
   已经剪掉那个目录 ⇒ 副本自己永远不会成为一行；这一层只负责把「哪一份是显示件」讲清楚并服务它。 */

/**
 * GET /comfyui/assets/thumb-src —— 故意注册成【prefix】路由：URL 里保留一个真正的文件名段
 * （`/comfyui/assets/thumb-src/<name>.png?path=<原图绝对路径>`），因为原生拖动时浏览器给落点的
 * 文件名是从这个段推出来的（宿主 webServer 的 match() 先 exact 再最长 prefix 命中，实测见
 * tests/verify-asset-thumbnails.mjs 的注册断言）。这个段只是【表现】，解析一律看 `path` 查询参数，
 * 所以手写或过期的段永远换不掉真正被服务的那份文件。文件名另有一份 Content-Disposition 兜底，
 * 真机验证是 0.8.0 验证计划的 V5（唯一没法用代码证明的一环）。
 */
export const ASSET_THUMB_SRC_ROUTE_PATH = `${ROUTE_BASE}/assets/thumb-src`;

/** POST /comfyui/assets/thumb-build —— 托盘里「已超限但没有副本」那一行的懒生成入口（绝不在 GET 里生成）。 */
export const ASSET_THUMB_BUILD_ROUTE_PATH = `${ROUTE_BASE}/assets/thumb-build`;

/** Content-Disposition 的文件名：单段、去掉引号/控制字符/路径分隔、限长。空 ⇒ 兜底名。 */
export function thumbDispositionName(name) {
	const cleaned = String(name ?? "").replace(/[\\/"\r\n\t]/g, "_").slice(0, 140);
	return cleaned === "" ? `thumb${THUMB_EXT}` : cleaned;
}

/**
 * 一行资产的「显示 + 拖动」事实（契约④）。只有 image 行带这些键：
 *   originPath    — 这一行讲的那份原图（绝不是副本），
 *   displayPath   — 托盘/画廊/灯箱该 <img src> 并拖走的副本；null ⇒ 没有副本，显示与拖动都走 originPath
 *                   （未超限才是常态，所以 null 是多数行），
 *   scaled        — 有副本才 true，
 *   originBytes   — 原图字节（= row.size；0.7.x 的「同字节合成一行」与 savedSessionSibling 仍读 size，
 *                   所以去重逻辑一个字没改，见 §5 R7），
 *   displayBytes / displayWidth / displayHeight — 显示件到底是什么，客户端据此按三闸门判断，
 *                   不必再发一次请求。
 * 认副本只走 thumbForOrigin，也就是必须【sidecar 的 originPath 指回这一行的 path】才算它的地盘：
 * 一份过期或陌生的 `.origin.json` 摆在 thumb/ 里，绝不能把别的行打扮成已缩放（契约③「副本名不可
 * 反推原图」的另一半）。
 */
export function attachThumbFacts(row) {
	if (row === null || typeof row !== "object" || row.kind !== "image") return row;
	row.originPath = row.path;
	row.originBytes = row.size;
	const thumb = thumbForOrigin(row.path);
	if (thumb === null) {
		row.scaled = false;
		row.displayPath = null;
		row.displayBytes = row.size;
		if (Number.isFinite(row.width)) row.displayWidth = row.width;
		if (Number.isFinite(row.height)) row.displayHeight = row.height;
		return row;
	}
	row.scaled = true;
	row.displayPath = thumb.path;
	row.displayBytes = thumb.bytes;
	if (Number.isFinite(thumb.meta?.width)) row.displayWidth = thumb.meta.width;
	if (Number.isFinite(thumb.meta?.height)) row.displayHeight = thumb.meta.height;
	return row;
}

/**
 * 保存 = 复制原图，副本【跟着复制一份】到会话侧的 thumb/（契约⑦），并把 sidecar 重写指向会话里
 * 的新的原图路径 —— 不然下次载入 tmp 被清扫之后，会话里的副本就成了孤儿（sweepOrphanThumbs 会把它
 * 删掉）。副本名按【最终 dest 的 basename】推（§5 R7：`-<i>` 撞名之后必须跟着改名）。
 * 这一步失败绝不让保存失败：原图已经复制成功，副本只是加速器 ⇒ warn + 回 null，列表退回原图显示。
 */
function copyThumbForSave(sourcePath, destPath) {
	try {
		const thumb = thumbForOrigin(sourcePath);
		if (thumb === null) return null;
		const dest = thumbPathFor(destPath);
		const temp = `${dest}.tmp`;
		mkdirSync(dirname(dest), { recursive: true });
		copyFileSync(thumb.path, temp);
		writeFileSync(thumbSidecarFor(dest), `${JSON.stringify(thumbMetaPayload({
			filePath: destPath,
			thumbPath: dest,
			bytes: statSync(temp).size,
			width: thumb.meta?.width,
			height: thumb.meta?.height,
			side: thumb.meta?.side,
		}), null, 2)}\n`);
		renameSync(temp, dest);
		return dest;
	} catch (error) {
		console.warn(`dsh-comfyui: 可拖副本随保存复制失败 ${sourcePath}: ${error instanceof Error ? error.message : error}`);
		return null;
	}
}

/** 删原图时连带删它的副本与 sidecar（契约⑧）。best-effort：主文件已经删成功，这里绝不把成功报成失败。 */
function removeThumbCompanion(originPath) {
	const thumb = thumbForOrigin(originPath);
	if (thumb === null) return 0;
	let removed = 0;
	for (const p of [thumb.path, thumbSidecarFor(thumb.path)]) {
		try {
			rmSync(p, { force: true });
			removed += 1;
		} catch (error) {
			console.warn(`dsh-comfyui: 可拖副本连带删除失败 ${p}: ${error instanceof Error ? error.message : error}`);
		}
	}
	return removed;
}

/** A movie the plugin wrote (mp4/webm/…), i.e. the kind of asset that carries a sidecar. */
function isVideoPath(filePath) {
	return /\.(mp4|webm|mov|mkv|gif)$/i.test(String(filePath ?? ""));
}

/** Parse the `<stem>.json` archive that belongs to an artifact, or null (missing / corrupt). */
function readArtifactSidecar(artifactPath) {
	try {
		const sidecarPath = artifactSidecarPath(artifactPath);
		if (!sidecarPath || !existsSync(sidecarPath)) return null;
		return JSON.parse(readFileSync(sidecarPath, "utf8"));
	} catch {
		return null; // a corrupt or unreadable sidecar degrades to "no metadata", never a failed list
	}
}

/**
 * seed 留档 (t1): the archive subset a list item shows — exactly the keys the client relay needs to
 * name the shot and re-run it. Values stay null when unknown so the card renders a dash rather than
 * inventing one. Both spellings are accepted: the image/audio archive t1 writes uses `size` +
 * `createdAt`, the SPEC §3 video sidecar uses `width`/`height` + `writtenAt`.
 */
export function artifactSidecarMeta(sidecar) {
	if (sidecar === null || typeof sidecar !== "object" || Array.isArray(sidecar)) return null;
	const width = Number(sidecar.size?.width ?? sidecar.width);
	const height = Number(sidecar.size?.height ?? sidecar.height);
	const stamp = typeof sidecar.createdAt === "string" ? sidecar.createdAt : typeof sidecar.writtenAt === "string" ? sidecar.writtenAt : null;
	return {
		kind: typeof sidecar.kind === "string" ? sidecar.kind : null,
		workflow: typeof sidecar.workflow === "string" ? sidecar.workflow : null,
		seed: Number.isFinite(Number(sidecar.seed)) ? Number(sidecar.seed) : null,
		prompt: typeof sidecar.prompt === "string" ? sidecar.prompt : null,
		size: Number.isFinite(width) && Number.isFinite(height) ? { width, height } : null,
		createdAt: stamp,
	};
}

/**
 * seed 留档 (t1): merge a found sidecar into the asset row as the additive `meta` key. Nothing here
 * touches the existing row keys the gallery already consumes (path/name/kind/size/mtime/sessionId/
 * saved, plus the video extras), and the sidecar file itself never reaches the list at all —
 * `ASSET_KIND_BY_EXT` (lib/assets.js) has no `.json` entry, so `assetRow` returns undefined for it,
 * which is the same hiding that §3 relies on for video sidecars.
 */
export function mergeArtifactMeta(row) {
	const meta = artifactSidecarMeta(readArtifactSidecar(row.path));
	if (meta !== null) row.meta = meta;
	return row;
}

/**
 * seed 留档 (t1): delete the `<stem>.json` archive of a removed image / audio artifact, mirroring the
 * video companion rule — best effort, so a locked sidecar can never fail the delete of the artifact
 * the user actually asked for. A `.json` / `.latent` path deleted on its own is skipped: its stem
 * resolves to itself, and removing an archive that way would strip metadata off a file still there.
 */
export function removeSeedSidecar(artifactPath) {
	if (/\.(json|latent)$/i.test(String(artifactPath ?? ""))) return false;
	const sidecarPath = artifactSidecarPath(artifactPath);
	if (!sidecarPath || sidecarPath === artifactPath || !existsSync(sidecarPath)) return false;
	try {
		rmSync(sidecarPath);
		return true;
	} catch {
		return false; /* a locked sidecar must not fail the delete of the artifact itself */
	}
}

/**
 * 0.8.1 需求①（t10）：一份归档【声明】的伴生潜空间文件。字段名与数量只认 lib/runtime.js 的
 * finalizeVideoRun 写下的真字段 —— `latentFile`（画半 / plain 那一路）与 `latentAudioFile`（av 的
 * 音半），这一层绝不自己拼名字（验收⑦点名的「不许手搓字段名」）。av 还是 plain 由归档自己说：
 * runtime 只在 av 模式才写第二路，所以「声明了几路」就是「有几路」，这里不再二次猜。
 */
export const LATENT_SIDECAR_FIELDS = Object.freeze(["latentFile", "latentAudioFile"]);

/** 归档声明出来的 latent：非空字符串才算，按 latentFile → latentAudioFile 顺序，重复名字去掉。 */
export function latentSidecarEntries(sidecar) {
	const out = [];
	if (sidecar === null || typeof sidecar !== "object" || Array.isArray(sidecar)) return out;
	for (const field of LATENT_SIDECAR_FIELDS) {
		const value = sidecar[field];
		if (typeof value !== "string") continue;
		const name = basename(value.trim());
		if (name === "" || out.some((entry) => entry.name.toLowerCase() === name.toLowerCase())) continue;
		out.push({ field, name });
	}
	return out;
}

/**
 * 声明的 latent 名字 → 归档旁边那一份的绝对路径。解析规则与 enrichVideoAssetRow、以及
 * lib/runtime.js 的 injectStage2Latent 完全同一个：`dirname(产物) + basename(声明值)`
 * （归档里存的一直是 basename，所以会话副本与 tmp 原件各自按自己那侧解析，绝不跨目录指）。
 */
export function latentSidecarPaths(sidecar, ownerPath) {
	const dir = dirname(String(ownerPath ?? ""));
	return latentSidecarEntries(sidecar).map((entry) => ({ ...entry, path: join(dir, entry.name) }));
}

/**
 * 保存时把归档里的 latent 指针改写成会话里的新名字：只改【声明过】的那几个字段，其余一字不动；
 * 0.2.1 起那份 `latentFiles` 清单键按同样的字段顺序重建（它只是「全部 latent 文件」的列表，
 * 删除与画廊隐藏都跟着它）。纯函数，套件直接喂假归档就能钉字段形状。
 */
export function rewriteLatentPointers(sidecar, namesByField) {
	const next = { ...sidecar };
	for (const { field } of latentSidecarEntries(sidecar)) {
		const renamed = namesByField?.[field];
		if (typeof renamed === "string" && renamed !== "") next[field] = renamed;
	}
	if (Array.isArray(sidecar.latentFiles)) {
		const rebuilt = latentSidecarEntries(next).map((entry) => next[entry.field]);
		if (rebuilt.length > 0) next.latentFiles = rebuilt;
	}
	return next;
}

/**
 * 0.8.1 需求①（t10）保存一采视频时的潜空间伴生搬运：把归档声明的每一路 latent 复制成
 * 【与会话副本同一个 stem】（plain → `<stem>.latent`；av 的第二路 → `<stem>.audio.latent`；
 * 视频撞到 `-<i>` 时 latent 跟着新 stem 走，不会两份抢同一个名字），再把改写后的归档写到会话目录
 * 的 `<stem>.json`，最后把 tmp 那边的 latent 原件与旧归档删掉（各自一个 try，best effort）。
 * 没归档 / 归档没声明 latent → 一个文件都不许多动，返回 skipped 点名原因（验收⑥：无 latent 的
 * 普通视频，保存行为与 0.8.0 逐字一致）。
 * @returns {{copied:string[], missing:string[], sidecarPath:string, skipped:string|null}}
 */
export function copyLatentCompanions(sourceVideo, destVideo, options = {}) {
	const log = options.log ?? console;
	const skipped = (why) => ({ copied: [], missing: [], sidecarPath: "", skipped: why });
	const sidecar = readArtifactSidecar(sourceVideo);
	if (sidecar === null) return skipped("这支视频旁边没有归档（<stem>.json），没有可搬运的潜空间产物");
	const entries = latentSidecarEntries(sidecar);
	if (entries.length === 0) return skipped("归档没写 latentFile / latentAudioFile：这次一采没留潜空间，没有伴生件可搬");
	const destExt = extname(destVideo);
	const destStem = basename(destVideo, destExt);
	const destDir = dirname(destVideo);
	// 第二路（音频半）单独占一个 `<stem>.audio.latent`，与 runtime 在 tmp 侧的命名规矩一致。
	const nameFor = (index) => (index === 0 ? `${destStem}.latent` : `${destStem}.audio.latent`);
	const declared = latentSidecarPaths(sidecar, sourceVideo);
	const copied = [];
	const missing = [];
	const namesByField = {};
	for (let i = 0; i < entries.length; i += 1) {
		const entry = entries[i];
		const source = declared[i]?.path;
		const destName = nameFor(i);
		namesByField[entry.field] = destName;
		if (typeof source !== "string" || !existsSync(source)) {
			missing.push(entry.name);
			continue;
		}
		try {
			copyFileSync(source, join(destDir, destName));
			copied.push(destName);
		} catch (error) {
			// 复制不出去 = 这份会话副本的 latent 指针会指向一个不存在的文件：二采路由按裁定 A 回 422，
			// 不会假装能跳过一采。所以这里只 warn，不把整次保存翻成失败（视频本身已经复制成功）。
			log.warn?.(`dsh-comfyui: 潜空间伴生件复制失败 ${source}: ${error instanceof Error ? error.message : error}`);
			missing.push(entry.name);
		}
	}
	const destSidecarPath = artifactSidecarPath(destVideo);
	let sidecarWritten = false;
	try {
		writeFileSync(destSidecarPath, `${JSON.stringify(rewriteLatentPointers(sidecar, namesByField), null, 2)}\n`, "utf8");
		sidecarWritten = true;
	} catch (error) {
		log.warn?.(`dsh-comfyui: 会话侧归档写入失败 ${destSidecarPath}: ${error instanceof Error ? error.message : error}`);
	}
	if (!sidecarWritten) {
		/* 会话侧归档写不出去 ⇒ 这一路的 latent 副本【一个都不留】：没有指向它们的归档，留在会话目录里
		   就是永久的孤儿（下次清扫 tmp 之后没人知道这些 latent 属于谁，删除也找不到它们）。tmp 侧
		   原件与旧归档原样不动，所以重试一次保存就能补全，不会留下半份状态。 */
		for (const name of copied) {
			try {
				rmSync(join(destDir, name));
			} catch (error) {
				log.warn?.(`dsh-comfyui: 会话侧归档写入失败后的回滚也没删掉 ${join(destDir, name)}: ${error instanceof Error ? error.message : error}`);
			}
		}
		return { copied: [], missing, sidecarPath: "", skipped: "会话侧归档写不出去，tmp 原件一个都没动（不造半份副本）" };
	}
	// tmp 原件（latent + 旧归档）到此才是可清理的：删干净之后列表那一行只能从会话副本读事实，
	// 不会出现「归档在 tmp、latent 在会话」这种两半状态。
	for (const entry of entries) {
		const source = declared.find((item) => item.field === entry.field)?.path;
		const destName = namesByField[entry.field];
		if (!source || (destName && source === join(destDir, destName)) || !existsSync(source)) continue;
		try {
			rmSync(source);
		} catch (error) {
			log.warn?.(`dsh-comfyui: tmp 侧潜空间原件清理失败 ${source}: ${error instanceof Error ? error.message : error}`);
		}
	}
	const sourceSidecarPath = artifactSidecarPath(sourceVideo);
	if (sourceSidecarPath && sourceSidecarPath !== destSidecarPath && existsSync(sourceSidecarPath)) {
		try {
			rmSync(sourceSidecarPath);
		} catch (error) {
			log.warn?.(`dsh-comfyui: tmp 侧归档清理失败 ${sourceSidecarPath}: ${error instanceof Error ? error.message : error}`);
		}
	}
	return { copied, missing, sidecarPath: destSidecarPath, skipped: null };
}

/**
 * 删一支视频时连带清掉的东西：归档自己（`<stem>.json`）、归档【声明】的 latent（av 就是两份），
 * 以及按 stem 的两个兜底名（`<stem>.latent` / `<stem>.audio.latent` —— 0.8.0 及更早的归档没写
 * latentFile 字段，那一路只能按 stem 找）。顺序是【先读归档、再删文件】：反过来就没有「声明了
 * 哪几路」这个信息了。每一份自己包一个 try：一份被播放器占住，既不能把已经删掉的东西翻成 500，
 * 也不能挡住后面那一路（验收⑤：伴生删不掉只 warn）。
 */
function removeVideoCompanions(videoPath, log = console) {
	const sidecar = readArtifactSidecar(videoPath);
	const dir = dirname(videoPath);
	const names = [];
	const push = (name) => {
		if (typeof name !== "string" || name === "") return;
		// 一律收成 basename：归档里存的是名字，stem 兜底拼出来的是全路径，而下面统一按
		// 「产物所在目录 + 名字」解析（join(dir, name)）。不收口就会拼出 <dir>\<全路径> 这种
		// 根本不存在的路径，兜底那一路等于白写（verify-delete-lock 钉的就是它要真删掉）。
		const flat = basename(name);
		if (flat === "" || flat === ".." || flat.includes("..")) return;
		if (names.some((existing) => existing.toLowerCase() === flat.toLowerCase())) return;
		names.push(flat);
	};
	for (const entry of latentSidecarEntries(sidecar)) push(entry.name);
	const stem = videoPath.slice(0, videoPath.length - (extname(videoPath).length || 0));
	push(`${stem}.latent`);
	push(`${stem}.audio.latent`);
	for (const name of names) {
		const target = join(dir, name);
		if (!existsSync(target)) continue;
		try {
			rmSync(target);
		} catch (error) {
			/* 一份 latent 被播放器占住，不能把已经删掉的视频翻成 500；但它必须留下一行 warn，
			   否则「视频没了、潜空间还在盘上」这种半清理状态永远没人知道（验收⑤）。 */
			log.warn?.(`dsh-comfyui: 视频伴生件没删掉（${target}）：${error instanceof Error ? error.message : String(error)}`);
		}
	}
	const sidecarPath = videoSidecarPath(videoPath);
	if (sidecarPath && existsSync(sidecarPath)) {
		try {
			rmSync(sidecarPath);
		} catch (error) {
			log.warn?.(`dsh-comfyui: 视频归档没删掉（${sidecarPath}）：${error instanceof Error ? error.message : String(error)}`);
		}
	}
}

/**
 * SPEC-video-twopass.md §5: a video card carries what the run recorded beside it — the duration it
 * was asked for (the sidecar wins: ComfyUI's own frame count is a rounding of it), which pass
 * produced it, and whether the latent-reserve artifact is on disk (i.e. whether 推进二采 has a
 * latent channel or only the same-noise replay of §4 path B). A sidecar-less video still gets
 * `stage: 1` + `latentAvailable: false`, so the panel never has to branch on a missing key.
 */
export function enrichVideoAssetRow(row) {
	const stem = row.path.slice(0, row.path.length - (extname(row.path).length || 0));
	let sidecar = null;
	try {
		const sidecarPath = videoSidecarPath(row.path);
		if (sidecarPath && existsSync(sidecarPath)) sidecar = JSON.parse(readFileSync(sidecarPath, "utf8"));
	} catch {
		sidecar = null; // a corrupt or unreadable sidecar degrades to the no-metadata shape
	}
	/* 0.8.1 需求②（队长裁定 B）：runtime 写进归档的 stage 是【字符串】"1"/"2"（0.8.0 就这格式，不改
	   runtime），而这一行的 stage 出去是【数字】1/2（客户端与 0.8.0 的契约）。判据统一成
	   `String(stage).trim() === "2"`：数字 2、字符串 "2"、带空白的 " 2 " 都算已二采，跟
	   lib/routes/video.js 的 stage2SidecarIssue 同一把尺 —— 不许出现「路由拦了、按钮还在」。 */
	row.stage = String(sidecar?.stage ?? "").trim() === "2" ? 2 : 1;
	if (sidecar && Number.isFinite(Number(sidecar.duration))) row.duration = Number(sidecar.duration);
	// 0.2.1: the video lightbox shows the resolution; the frame's intrinsic size is only
	// available after metadata loads, so the sidecar is the immediate source. The client
	// prefers these sidecar dimensions and falls back to the measured video size.
	if (sidecar && Number.isFinite(Number(sidecar.width)) && Number.isFinite(Number(sidecar.height))) {
		row.width = Number(sidecar.width);
		row.height = Number(sidecar.height);
	}
	// Always a boolean: the panel renders a badge off this key, and "no sidecar" is not a state it
	// should have to model. A swept sidecar therefore reads as a plain (stage-1) video — same
	// honest default as `stage: 1` above.
	row.twoPass = sidecar ? sidecar.twoPass === true : false;
	if (typeof sidecar?.latentFile === "string" && sidecar.latentFile !== "") {
		row.latentFile = sidecar.latentFile;
		row.latentAvailable = existsSync(join(dirname(row.path), basename(sidecar.latentFile)));
	} else {
		row.latentAvailable = existsSync(`${stem}.latent`);
	}
	return row;
}

/**
 * 0.7.0 需求⑦ A2（docs/0.7.0-crash-evidence.md §6）：Windows 上灯箱和卡片里的
 * `<video preload="metadata">` 正占着同一个文件，删除就落在 EPERM/EBUSY/EACCES 上。客户端（t10）会先
 * 释放句柄再发删除请求，但释放是异步的，所以服务端必须自己短退避重试几次；三次还删不掉就回一个可识别的
 * 503 `file-in-use`，让客户端提示「文件被占用，请关闭预览后重试」而不是含糊的 500 文本。
 *
 * 这是同一次请求内的重试：没有全局异常处理器，也不用 `rmSync` 的 `force` —— force 只吞 ENOENT/ENOTDIR，
 * 会把「文件本来就不在」伪装成删除成功，而 404 与 200 在客户端是两个世界。
 */
const DELETE_LOCK_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
export const DELETE_LOCK_ATTEMPTS = 3;
export const DELETE_LOCK_BACKOFF_MS = [60, 150];

/**
 * 同步睡一小会儿。删除是同步调用，重试不能排到 microtask 后面去；写法与 index.js 的 sweepScratchDir
 * 同源（Atomics.wait 落在 SharedArrayBuffer 上，不依赖定时器，也不会被事件循环饿掉）。
 */
function sleepSync(ms) {
	if (!(ms > 0)) return;
	try {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.round(ms));
	} catch {
		/* 宿主禁用了 Atomics.wait（例如 worker 线程里）：这一跳直接跳过，重试次数与判定不变。 */
	}
}

/**
 * 删一个文件，撞上文件锁就短退避重试。永不抛：返回 `{ok, attempts, fatal, error}`，由调用方决定 HTTP
 * 状态。非锁错误（典型：statSync 与删除之间文件蒸发了 → ENOENT）当场返回，重试对它没用。
 * `removeFile` 是测试桩位（生产就是 rmSync），这样套件能用假错误验证重试次数而不真的去锁文件。
 */
function deleteFileWithLockRetry(abs, removeFile, attempts = DELETE_LOCK_ATTEMPTS, backoffMs = DELETE_LOCK_BACKOFF_MS) {
	let lastError = null;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		if (attempt > 1) sleepSync(backoffMs[Math.min(attempt - 2, backoffMs.length - 1)] ?? 0);
		try {
			removeFile(abs);
			return { ok: true, attempts: attempt, fatal: false, error: null };
		} catch (error) {
			lastError = error;
			if (!DELETE_LOCK_CODES.has(error?.code)) return { ok: false, attempts: attempt, fatal: true, error };
		}
	}
	return { ok: false, attempts, fatal: false, error: lastError };
}

/**
 * 0.7.1 需求⑥（docs/0.7.1-design.md §4，裁决＝方案 A）：保存不再是「把文件搬出 tmp」，
 * 而是「复制到会话」——tmp 原件留在原地。会话画廊 / 灯箱 / 二采那些【指着 tmp 路径】的
 * 锚点因此不会在保存后变裂图（旧行为 renameSync 把原件搬走，回执里的 tmp 路径当场失效）。
 *
 * 代价是同一张产物会在 tmp 与 sessions 各存一份，所以列表必须把这两行合成一行。这个纯函数
 * 就是那句问题：「tmp 里的这个产物，会话里有没有它的副本？」先按同名找
 * `<sessionsRoot>/<sessionId>/<kind>/<basename>`，找不到再按 save 路由撞名时用的
 * `<stem>-<i><ext>` 顺序回找，最多 SAVED_SIBLING_SCAN_MAX 次。
 *
 * 两点诚实的边界：
 *   · 这是【按文件名 + 字节大小】的判定，不是按内容哈希 —— 命名规则本来就是本路由自己定的
 *     （save 用 basename，撞名加 `-<i>`），复制出的副本字节必然一致，所以「同名且同大小」
 *     才算这一份的副本；同名但大小不同 = 会话里另一份不相干的留档，不能冒充成这一行
 *     （见 sameSizedPair：列表对每个产物都要跑一次，读全文件做哈希太贵）；
 *   · 超过扫描上限就当没有（宁可托盘多显示一行 tmp 卡片，也不要猜错一个文件的路径）。
 */
export const SAVED_SIBLING_SCAN_MAX = 20;

/**
 * 「这两个路径是不是同一份字节」的最小判据：大小必须相同。复制出的副本字节必然一致，
 * 所以同名但【大小不同】就是另一个文件 —— 这是按文件名配对唯一能付出的代价，不做哈希
 * （一次列表要对每个产物跑一次这个判定，读全文件代价太大，而 size 不同已经排除了绝大多数撞名）。
 * 任何一次 stat 失败都算「不是同一份」：列表不许因为一个半删掉的文件整个失败。
 */
function sameSizedPair(leftPath, rightPath) {
	try {
		return statSync(leftPath).size === statSync(rightPath).size;
	} catch {
		return false;
	}
}

export function savedSessionSibling(tmpAbs, sessionId, sessionsRoot = SESSIONS_ROOT) {
	if (typeof tmpAbs !== "string" || tmpAbs === "" || typeof sessionsRoot !== "string" || sessionsRoot === "") return null;
	if (!validSessionId(sessionId)) return null;
	const ext = extname(tmpAbs);
	const kind = ASSET_KIND_BY_EXT.get(ext.toLowerCase()) ?? "image";
	const dir = join(sessionsRoot, sessionId, kind);
	const exact = join(dir, basename(tmpAbs));
	if (existsSync(exact) && sameSizedPair(tmpAbs, exact)) return exact;
	const stem = basename(tmpAbs, ext);
	for (let i = 1; i <= SAVED_SIBLING_SCAN_MAX; i += 1) {
		const candidate = join(dir, `${stem}-${i}${ext}`);
		if (existsSync(candidate) && sameSizedPair(tmpAbs, candidate)) return candidate;
	}
	return null;
}

/**
 * 1.0.0 T24 需求3：【旧根（搬家前留在包内那三代里的 tmp/sessions）要不要进托盘列表】的开关（纯函数，套件按它钉）。
 *
 * 默认只在【生产那一代】开：上面 `options.tmpRoot / options.sessionsRoot` 这两枚是 LIST+SAVE 的测试缝，
 * 调用方一覆盖就等于钉住了「一整代根」——这时旧根默认关掉，否则每次跑套件都会去扫真实的
 * `<BUNDLE>/tmp|sessions`（那是用户数据），既读别人的字节，又把不确定的行数灌进断言里（0.9.7 那几套
 * 按行数断言，会偶发红）。要在钉住的新根之外单看旧根，用 `legacyTmpRoot / legacySessionsRoot` 显式给，
 * 这两枚给 "" 就是明确关掉。
 */
export function legacyScanEnabledOf(options = {}) {
	const pinnedGeneration = (typeof options.tmpRoot === "string" && options.tmpRoot !== "")
		|| (typeof options.sessionsRoot === "string" && options.sessionsRoot !== "");
	return pinnedGeneration === false;
}



/**
 * Register the five asset routes in the same webServer injection. Both roots belong to the
 * plugin, so every client-supplied path is checked against them (`isManaged` /
 * `insideRoot`) before anything is read or moved.
 *
 * @param options.platform / options.spawnReveal / options.openStream / options.removeFile
 *        in-process test seams: choose the platform branch, record the reveal spawn instead of
 *        running explorer.exe, inject a file stream that fails on purpose (t2), and drive the
 *        delete route's lock retries with a fake rm (t12). Production callers pass nothing and
 *        get the real thing.
 * @param options.tmpRoot / options.sessionsRoot
 *        in-process test seam for the LIST + SAVE routes only (0.7.1 需求⑥ 的套件要在
 *        os.tmpdir() 下造文件，不碰插件自己那两个 store)。缺省就是 TMP_ROOT / SESSIONS_ROOT，
 *        语义不变；delete / raw / reveal / thumb-src 四條仍走 `isManaged`（那两个真 store 的判定），
 *        所以这个桩不放宽任何门禁。
 * @param options.legacyTmpRoot / options.legacySessionsRoot
 *        1.0.0 T24 需求3 的旧根覆盖口（搬家前留在包内那两代）：列表会把它们一起列出来，
 *         additive 打上 `legacy: true`。缺省 = 生产取 lib/assets.js 的同源常量（LEGACY_TMP_ROOT /
 *        LEGACY_SESSIONS_ROOT）、上面两枚被覆盖时关掉（判据 legacyScanEnabledOf）；显式给 "" = 关掉。
 *        【只列不写】：写门 landingRootOf 仍只认上面两根 ⇒ 旧行没有「保存到会话 / 删除」，
 *        只读的 raw / reveal / resolve 走 isManaged（早已含旧根）⇒ 旧行能取图、能被 M4 认成 landing=legacy。
 * @param options.buildThumb
 *        0.8.0 需求① 的懒生成 seam：`(originAbs) => Promise<{ok, displayPath?, ...}>`。生产由
 *        index.js 用 lib/runtime.js 的 createThumbBuilder 接（那里才有 ComfyUI 的连接与宿主上限），
 *        这一层只管门禁、串行与响应形状；缺省没有 ⇒ thumb-build 回 503（客户端退回原图显示，
 *        不炸托盘）。测试注入一个假 builder 就能验串行、幂等、队列不炸。
 */
export function registerAssetRoutes(ctx, webServer, options = {}) {
	const platform = typeof options.platform === "string" ? options.platform : process.platform;
	const spawnReveal = typeof options.spawnReveal === "function" ? options.spawnReveal : spawn;
	const openStream = typeof options.openStream === "function" ? options.openStream : undefined;
	const removeFile = typeof options.removeFile === "function" ? options.removeFile : rmSync;
	const tmpRoot = typeof options.tmpRoot === "string" && options.tmpRoot !== "" ? options.tmpRoot : TMP_ROOT;
	const sessionsRoot = typeof options.sessionsRoot === "string" && options.sessionsRoot !== "" ? options.sessionsRoot : SESSIONS_ROOT;
	/* 1.0.0 T24 需求3：搬家前留在包内的旧根也要在托盘里看得见（看不见 = 用户既不知道占了多少盘、也删不掉，
	   0.9.7 #8/#9 那一轮的同一课）。这里只决定【扫哪儿给列表看】：下面的写门 landingRootOf 一个字没动 ⇒
	   旧根那一行天然没有「保存到会话 / 删除」；raw / reveal / resolve 走 isManaged（其 MANAGED_ROOT_DIRS 早已含旧根）
	   ⇒ 旧行能取图、能在文件系统里打开、能被 M4 认成 landing=legacy。配对根见下面 pairRoot 那条注释。 */
	const legacyScanOn = legacyScanEnabledOf(options);
	const legacyTmpRoot = typeof options.legacyTmpRoot === "string" ? options.legacyTmpRoot : (legacyScanOn ? (LEGACY_TMP_ROOT ?? "") : "");
	const legacySessionsRoot = typeof options.legacySessionsRoot === "string" ? options.legacySessionsRoot : (legacyScanOn ? (LEGACY_SESSIONS_ROOT ?? "") : "");

	const buildThumb = typeof options.buildThumb === "function" ? options.buildThumb : undefined;
	/* 1.0.0 T20 #5：托盘收图的字节帽做成【可注入】——默认仍取 lib/assets.js 那份常量（一份尺子），
	   但套件（以及将来真要按机器调的人）能从 register 的 deps 里指一个别的值，不必为了打 413 那一发
	   去造 33 MiB 的图。base64 的请求体帽跟着这把尺子走（×4/3 + 8192 的余量口径同 lib/assets.js），
	   不另造第二份换算。 */
	const ingestMaxBytes = Number.isFinite(options.ingestMaxBytes) && options.ingestMaxBytes > 0
		? Math.floor(options.ingestMaxBytes)
		: INGEST_MAX_FILE_BYTES;
	const ingestBodyBytes = Math.ceil(ingestMaxBytes * (4 / 3)) + 8192;
	/* 0.8.0 需求①：懒生成一次 ≈3.75 s（0.7.1 探针实测），所以【串行】排队 —— 托盘一次点五张超限图
	   也只跑一条 mini-run，不会把 ComfyUI 队列塞满、也不会五条并发写同一个 thumb/ 目录互相踩。
	   同一路径并发请求共用同一个 promise（幂等）。链尾吞掉错误，队列永远不会卡死。 */
	const thumbQueue = { chain: Promise.resolve(), inflight: new Map() };

	/* 0.9.7 反馈轮 ⑥ F1：同一把落点尺子（lib/assets.js 的 ASSET_LANDING_SUBDIRS / pluginLandingFile）
	   也钉在这两条【会改盘】的路由上——列表那条已经在用（下面走 walkPluginAssets）。别人塞进两根里的
	   文件（本机实测：tmp/feedback-2026-12-18/media/sha256_ae8da824…de39a.jpg，用户贴进会话的那张原图）
	   从此既列不出来、也保存不进会话、删不掉：面板本来就只对列得出来的行开按钮，这一道是把【手构请求】
	   那条缝也堵上。只读的 raw / reveal / thumb-meta 本轮不动——它们不改盘，收口它们要连着改缩略图与
	   reveal 的语义（证据行号与收口建议写在任务报告里）。 */
	const landingRootOf = (abs) => (insideRoot(tmpRoot, abs) ? tmpRoot : insideRoot(sessionsRoot, abs) ? sessionsRoot : "");
	const NOT_LANDING = "path must be one of the plugin's own artifact slots (tmp/<sessionId>/<kind>/… or sessions/<sessionId>/<kind>/…)";

	ctx.effect(
		() => webServer.register({
			kind: "exact",
			path: `${ROUTE_BASE}/assets`,
			handler: guardRoute(async (req, res) => {
				if (req.method !== "GET") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const query = new URL(req.url, "http://dsh.local").searchParams;
				const scope = query.get("scope") ?? "session";
				if (scope !== "session" && scope !== "all") {
					sendError(res, 400, "scope must be 'session' or 'all'");
					return;
				}
				const sessionId = query.get("sessionId") ?? "";
				const roots = [];
				if (scope === "session") {
					if (!validSessionId(sessionId)) {
						sendError(res, 400, "sessionId is required for scope=session (letters, digits, dot, dash, underscore)");
						return;
					}
					/* dir 是【扫哪儿】，root 是【落点尺子的原点】：1.0.0 把 pluginLandingFile 收成恰好三段
					   （<sessionId>/<kind>/<file>）之后，这里若还按遍历起点判形状，session 作用域下 rel 只剩
					   <kind>/<file> 两段 ⇒ 整片列表空掉。扫到会话目录只是为了少扫别的会话，形状永远按根判。 */
					roots.push({ dir: join(tmpRoot, sessionId), root: tmpRoot, saved: false, owner: sessionId }, { dir: join(sessionsRoot, sessionId), root: sessionsRoot, saved: true, owner: sessionId });
					/* 1.0.0 T24 需求3：搬家前留在包内的旧根排在新根【后面】—— 顺序就是采集帽的优先级
					   （ASSET_LIST_MAX*10 这份预算先给新根，旧根挤不掉新生成的东西），也是去重时的取舍次序。
					   多出来的 pairRoot = 【同一代】的 sessions 根：旧 tmp 行只能在旧 sessions 里找它的会话副本。
					   这条不配对就会撒谎：拿新根的 sessions 去配旧根的 tmp，同名同字节那份是【另一次保存】的产物，
					   于是旧行被报成「已保存」、卡片还指向新根那份 —— 需求3 里最容易做错的一处就在这。 */
					if (legacyTmpRoot !== "" || legacySessionsRoot !== "") {
						roots.push(
							...(legacyTmpRoot === "" ? [] : [{ dir: join(legacyTmpRoot, sessionId), root: legacyTmpRoot, saved: false, owner: sessionId, legacy: true, pairRoot: legacySessionsRoot }]),
							...(legacySessionsRoot === "" ? [] : [{ dir: join(legacySessionsRoot, sessionId), root: legacySessionsRoot, saved: true, owner: sessionId, legacy: true }]),
						);
					}
				} else {
					roots.push({ dir: tmpRoot, saved: false }, { dir: sessionsRoot, saved: true });
					/* 同上：all 作用域里遍历起点就是根本身（root 缺省 = dir，落点尺子按根判形状）。 */
					if (legacyTmpRoot !== "") roots.push({ dir: legacyTmpRoot, saved: false, legacy: true, pairRoot: legacySessionsRoot });
					if (legacySessionsRoot !== "") roots.push({ dir: legacySessionsRoot, saved: true, legacy: true });
				}
				const collected = [];
				for (const root of roots) {
					/* 0.9.7 反馈轮 ⑥ F1：托盘只列插件自己写过的东西。旧的那道闸只是「两根之内 + 扩展名
					   认识」，于是别人塞进 tmp/ 的文件也成行 —— 本机实测到的是 tmp/feedback-2026-12-18/media/
					   sha256_ae8da824…de39a.jpg（用户贴进会话的那张【原图】）就是一行 kind=image 的资产卡。
					   现在走 lib/assets.js 的落点闸（ASSET_LANDING_SUBDIRS / pluginLandingFile）：只有
					   <root>/<sessionId>/<kind 或 outpaint-debug>/… 这种插件自己写下的形状才进列表。 */
					for (const abs of walkPluginAssets(root.dir, root.root ?? root.dir)) {
						if (collected.length >= ASSET_LIST_MAX * 10) break;
						const owner = root.owner ?? relative(root.dir, abs).split(/[\\/]/)[0];
						const row = assetRow(abs, root.saved, owner);
						if (row === undefined) continue;
						/* 1.0.0 T24 需求3（只加不减的一行标记）：这一行来自搬家前的旧根。面板据此收起
						   「保存到会话 / 删除」——写门本来就不认旧根，点了只会拿回一句 NOT_LANDING；
						   同时给一行「旧位置（升级前的那代根）」的说明，让用户知道为什么这行不能存也不能删。 */
						if (root.legacy === true) row.legacy = true;
						/* 1.0.0 T24 需求4（只加不减的第二枚标记）：这一行是不是【用户上传】的那一份。
						   判据在这里、不在客户端 —— 落点约定里只有 `input` 那一格是「人交进来的」，
						   所以「上传」= <会话>/input/<文件>（lib/assets.js 的 assetUploadLandingOf，
						   与上面那道落点闸同一把尺子：按【根】判形状，不按遍历起点，scope=session 时
						   起点会下移成两段）。只在 true 时加键 ⇒ 产物行的形状一字不变。
						   注意它与 strays 是两回事：上传原图是【合法落点】，永远不进 GET /comfyui/assets/strays。 */
						if (assetUploadLandingOf(root.root ?? root.dir, abs)) row.upload = true;
						if (row.kind === "video") enrichVideoAssetRow(row);
						/* seed 留档 (t1): every artifact with a readable `<stem>.json` beside it carries that
						   archive as the additive `meta` key (images and audio now, videos too — their §3
						   sidecar spells the same facts). The archive itself is not a list item. */
						mergeArtifactMeta(row);
						/* 0.7.1 需求⑥（方案 A 的后半，docs/0.7.1-design.md §4.3）：保存＝复制之后，
						   tmp 根和 sessions 根会各有一份同一时刻的产物，托盘必须只留【一行】，而且那一行
						   要指向会话里的 durable 副本 —— tmp 里的原件在下次载入时被 sweepScratchDir 清掉，
						   指向 tmp 的卡片过了那次载入就是裂图（需求⑥的另一半现象）。
						   所以 tmp 根的行若在 `<sessionsRoot>/<owner>/<kind>` 有同名（含 `-<i>` 撞名）兄弟，
						   就把这一行改写成会话行；响应契约因此新增一个 additive 键（只加不减）：
						     · path / name → 会话副本（客户端拿它做 raw 取图、reveal、删除）；
						     · saved: true  → 卡片收起「保存到会话」按钮、chip 写「已保存」；
						     · savedFrom    → tmp 原件路径，留给人排查「这一行是从哪一份合成来的」，
						                      客户端不读它也能渲染。
						   size / mtime / 宽高 仍取 tmp 原件的：字节相同，而 mtime 表达的是「这张图什么时候
						   生成的」——保存不该把卡片顶到 mtime-desc 列表的最前面。seed 的 meta 已经按 tmp
						   路径合过，改写不会丢（sidecar 只存在于原件旁边）。没有兄弟的行完全保持原样。 */
						if (!root.saved) {
							/* 1.0.0 T24 需求3：配对找的是【同一代】的 sessions 根（root.pairRoot）。
							   新根的行没带 pairRoot ⇒ 缺省仍是 sessionsRoot，0.7.1 需求⑥ 那条语义一字未动；
							   旧根的行走 legacySessionsRoot，免得拿新根里另一次保存的产物冒充这一行的副本。 */
							const sibling = savedSessionSibling(abs, owner, root.pairRoot ?? sessionsRoot);
							if (sibling !== null) {
								row.path = sibling;
								row.name = basename(sibling);
								row.saved = true;
								row.savedFrom = abs;
								/* 0.8.1 需求①（t10）：0.8.1 起保存会把归档【搬进会话】（save 里的
								   copyLatentCompanions 会写会话那份 `<stem>.json` 并重写 latentFile /
								   latentAudioFile 指针，再删掉 tmp 那侧的归档与 latent 原件）。上面那次
								   enrichVideoAssetRow 是按【tmp 原件】读的，改写 path 之后 stage / twoPass /
								   latentAvailable / latentFile 与 meta 必须按【会话侧那份归档】重算一遍，
								   否则会出现「卡片说潜空间可用、二采路由按这一行却找不到产物」的错位——
								   0.8.1 起这是保存后必然出现的状态。size / mtime / 宽高【不动】：0.7.1 需求⑥
								   那套「保存不该把卡片顶到 mtime-desc 最前」的语义照旧，字节也相同。
								   会话侧没有归档（0.8.1 之前的旧会话副本）→ 不重算，保持 0.7.x 行为，只把
								   latentAvailable 按这一行【自己的路径】诚实收口：旁边没有 `<stem>.latent`
								   就是 false，别让 tmp 那侧的事实冒充这一行能跳过一采。 */
								if (row.kind === "video") {
									if (existsSync(videoSidecarPath(row.path))) {
										enrichVideoAssetRow(row);
										mergeArtifactMeta(row);
									} else {
										const sessionStem = row.path.slice(0, row.path.length - (extname(row.path).length || 0));
										row.latentAvailable = existsSync(`${sessionStem}.latent`);
									}
								}
							}
						}
						/* 0.8.0 需求①：这一行的「显示 + 原生拖动」事实（originPath / displayPath / scaled /
   originBytes / displayBytes / displayWidth / displayHeight，契约④，只加不减）。放在 savedSessionSibling
   改写【之后】是按【最终 path】找副本的：tmp 行被改写成会话行时，找的是会话那份原图的副本 ——
   save 会把副本一起复制过去并重写 sidecar（copyThumbForSave），所以 tmp 原件随清扫消失之后，
   这一行照样有可拖的显示件。thumb/ 目录根本不进这次扫描（walkAssetFiles 剪枝），所以 size 相同
   的合成一行与采集帽 ASSET_LIST_MAX*10 都没被副本污染（§5 R6/R7）。 */
						attachThumbFacts(row);
						collected.push(row);
					}
				}
				/* 同一份文件的两个来源（改写过的 tmp 行 + sessions 根自己那一行）合成一行。roots 里 tmp
				   永远排在 sessions 前面 ⇒ 留下的是带 savedFrom / meta 的改写行，顺序确定。 */
				const deduped = [];
				const seenPaths = new Set();
				for (const row of collected) {
					if (seenPaths.has(row.path)) continue;
					seenPaths.add(row.path);
					deduped.push(row);
				}
				deduped.sort((a, b) => b.mtime - a.mtime || (String(a.path) < String(b.path) ? -1 : String(a.path) > String(b.path) ? 1 : 0)); /* 1.0.0 t15：mtime 相等 ⇒ 按 path 升序，不再随 readdir 的名字漂（列表次序跨平台稳定） */
				sendJson(res, 200, { items: deduped.slice(0, ASSET_LIST_MAX) });
			}, "GET /comfyui/assets"),
		}),
	);

	ctx.effect(
		() => webServer.register({
			kind: "exact",
			path: `${ROUTE_BASE}/assets/save`,
			handler: guardRoute(async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res, ASSET_BODY_BYTES);
				if (parsed === null) return;
				const rawPath = parsed?.path;
				const sessionId = parsed?.sessionId;
				if (typeof rawPath !== "string" || rawPath === "") {
					sendError(res, 400, "path is required");
					return;
				}
				if (!validSessionId(sessionId)) {
					sendError(res, 400, "sessionId must be a single path segment (letters, digits, dot, dash, underscore)");
					return;
				}
				const abs = resolve(rawPath);
				// 保存的入口仍然只认 tmp 里的产物：会话副本、工作区文件、别的 store 都不能再
				// 从这里「另存」一次（0.7.1 需求⑥ 把「搬走」改成「复制」，这条门禁一个字没改）。
				if (!insideRoot(tmpRoot, abs)) {
					sendError(res, 400, "path must be inside the plugin's tmp store");
					return;
				}
				let stat;
				try {
					stat = statSync(abs);
				} catch (error) {
					// EPERM (a locked / half-deleted file) is not "no such file", and telling the
					// user to look for a file that is there would send them chasing the wrong thing.
					if (error?.code === "ENOENT") sendError(res, 404, `no such file: ${abs}`);
					else sendStreamFailure(res, abs, error);
					return;
				}
				if (!stat.isFile()) {
					sendError(res, 400, "path must be a file");
					return;
				}
				/* 0.9.7 ⑥ F1：两根之内 + 确实是文件还不够 —— 必须是插件自己写过的落点形状才许复制进会话。
				   放在 statSync 之后是【故意的】：不存在 → 404、是个目录 → 400，这两条旧错误语义一个字不动。 */
				if (!pluginLandingFile(tmpRoot, abs)) {
					sendError(res, 400, NOT_LANDING);
					return;
				}
				const kind = ASSET_KIND_BY_EXT.get(extname(abs).toLowerCase()) ?? "image";
				const destDir = join(sessionsRoot, sessionId, kind);
				try {
					mkdirSync(destDir, { recursive: true });
					const ext = extname(abs);
					const stem = basename(abs, ext);
					let dest = join(destDir, basename(abs));
					for (let i = 1; existsSync(dest); i += 1) dest = join(destDir, `${stem}-${i}${ext}`);
					/* 0.7.1 需求⑥（方案 A，docs/0.7.1-design.md §4.3）：保存 = 【复制】到会话，
					   不搬走 tmp 原件。旧写法是 renameSync(abs, dest)：原件一挪走，回执 / 内联画廊 /
					   回合尾画廊里那些 `/comfyui/assets/raw?path=<tmp>` 的锚点当场失效（裂图，提示
					   「文件已不可读」），刷新或重启后回执重解析也一样找不到 —— 因为那些锚点是写进
					   会话历史【文本回执】里的 tmp 路径，客户端改不动它。改成复制之后：原件随 tmp
					   在下次载入时被清掉（那是既有的 scratch 生命周期，不是数据丢失——会话里已经有
					   一份 durable 的副本），列表再把那一份合成回同一行（见 GET /comfyui/assets 的
					   savedSessionSibling 段）。响应体与 `-<i>` 撞名规则一字未改。 */
					copyFileSync(abs, dest);
					/* 0.8.0 需求⑦（契约⑦）：保存是【两份】—— 原图进 `<sessionsRoot>/<sid>/<kind>/`，
					   它的可拖副本进 `<sessionsRoot>/<sid>/thumb/`（thumbDirFor 就是「原图旁边的兄弟
					   目录」，所以这两个位置是同一个函数的两个结果，不用另写路径）。sidecar 重写指向
					   会话里的新路径，下次载入 tmp 被清扫时会话副本才不会成孤儿。响应体因此多一个
					   additive 键 displayPath（没有副本就没有这个键，老客户端一个字都没读错）。 */
					const savedThumb = copyThumbForSave(abs, dest);
					/* 0.8.1 需求①（t10）：一采视频旁边那份归档【声明】的潜空间产物跟着视频一起走。
					   归档里存的 latentFile/latentAudioFile 一直是 basename，二采路由与 runtime 都按
					   「归档所在目录 + 那个名字」解析 ⇒ 会话副本要能跳过一采，就必须有会话自己那份
					   归档（同 stem）和同目录的 latent。所以这一步做三件事：复制每一路 latent 成
					   `<stem>.latent` / `<stem>.audio.latent`（撞名 `-<i>` 跟着视频落点走）、把改写
					   过指针的归档写到会话侧、删掉 tmp 侧的 latent 原件与旧归档。
					   没声明 latent（普通视频 / 图片 / 音频）→ 一个文件都不许多动，响应体一字不加
					   （验收⑥：与 0.8.0 逐字一致）。payload 因此只在【真搬了 latent】时多一个 additive
					   键 latents，老客户端读不到它也不会读错。 */
					const latent = copyLatentCompanions(abs, dest, { log: console });
					sendJson(res, 200, {
						path: dest,
						...(savedThumb === null ? {} : { displayPath: savedThumb }),
						...(latent.copied.length === 0 ? {} : { latents: latent.copied.map((name) => join(destDir, name)) }),
					});
				} catch (error) {
					sendError(res, 500, error instanceof Error ? error.message : String(error));
				}
			}, "POST /comfyui/assets/save"),
		}),
	);

	ctx.effect(
		() => webServer.register({
			kind: "exact",
			path: `${ROUTE_BASE}/assets/delete`,
			handler: guardRoute(async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res, ASSET_BODY_BYTES);
				if (parsed === null) return;
				const rawPath = parsed?.path;
				if (typeof rawPath !== "string" || rawPath === "") {
					sendError(res, 400, "path is required");
					return;
				}
				const abs = resolve(rawPath);
				if (!isManaged(abs) || abs === TMP_ROOT || abs === SESSIONS_ROOT) {
					sendError(res, 400, "path must be inside the plugin's tmp or sessions store");
					return;
				}
				/* 0.9.7 ⑥ F1：删除同理 —— 别人塞进两根里的东西不该由插件来删（那既不是它的资产，
				   也不该由它负责清；要清理请走系统自带的办法）。 */
				if (!pluginLandingFile(landingRootOf(abs), abs)) {
					sendError(res, 400, NOT_LANDING);
					return;
				}
				/* 0.8.0 §5 R8：副本不是独立资产，它只是原图的显示加速器。托盘里根本列不出它
   （walkAssetFiles 剪掉 thumb/），能走到这一支的只有手构请求：删掉它等于让原图从此没有可拖显示件，
   而界面上一丝痕迹都没有。直接拒，文案点名「删原图」，不静默吃掉。 */
				if (isThumbPath(abs)) {
					sendError(res, 400, "缩略副本不能单独删除：它是原图的显示副本，删原图会连带清掉它（托盘里删原图那一行即可）");
					return;
				}
				let stat;
				try {
					stat = statSync(abs);
				} catch (error) {
					if (error?.code === "ENOENT") sendError(res, 404, `no such file: ${abs}`);
					else sendStreamFailure(res, abs, error);
					return;
				}
				if (!stat.isFile()) {
					sendError(res, 400, "path must be a file");
					return;
				}
				const removed = deleteFileWithLockRetry(abs, removeFile);
				if (!removed.ok) {
					const message = removed.error instanceof Error ? removed.error.message : String(removed.error);
					if (removed.error?.code === "ENOENT") sendError(res, 404, `no such file: ${abs}`);
					else if (removed.fatal) sendError(res, 500, message);
					/* 三次都还被占着：这是客户端能看懂的形态（reason 是契约字段，别改名），
					   前端据此显示「文件被占用，请关闭预览后重试」并自己再重试一次。 */
					else sendJson(res, 503, { ok: false, reason: "file-in-use", error: message });
					return;
				}
				/* 主文件删掉了才轮到连带清理：视频旁有 `<stem>.json` 与可能的 `<stem>.latent`，
				   镜像/音频旁有同一个 `<stem>.json` 留档 (t1)。两者各自一个 try：它们内部本来就只
				   best-effort，这一层再兜一次 —— 主文件已经删成功，绝不能因为旁文件删不干净回 500，
				   那会让客户端把「已经删掉」显示成「删除失败」。 */
				if (isVideoPath(abs)) {
					try {
						removeVideoCompanions(abs);
					} catch (error) {
						console.warn(`dsh-comfyui: 视频连带清理失败 ${abs}: ${error instanceof Error ? error.message : error}`);
					}
				} else {
					try {
						removeSeedSidecar(abs);
					} catch (error) {
						console.warn(`dsh-comfyui: seed 留档清理失败 ${abs}: ${error instanceof Error ? error.message : error}`);
					}
				}
				/* 0.8.0 需求⑧（契约⑧）：删原图就连带删它的可拖副本 + 归属记录，不然 thumb/ 里会攒出一堆
   指着一个已经不存在的路径的孤儿（下次载入 sweepOrphanThumbs 也会扫掉，但那是兜底不是主路径）。
   同样一个独立的 try：主文件已经删成功，这里绝不回 500 把成功报成失败。 */
				try {
					removeThumbCompanion(abs);
				} catch (error) {
					console.warn(`dsh-comfyui: 可拖副本连带清理失败 ${abs}: ${error instanceof Error ? error.message : error}`);
				}
				sendJson(res, 200, { deleted: true });
			}, "POST /comfyui/assets/delete"),
		}),
	);

	ctx.effect(
		() => webServer.register({
			kind: "exact",
			path: `${ROUTE_BASE}/assets/raw`,
			handler: guardRoute(async (req, res) => {
				if (req.method !== "GET") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const rawPath = new URL(req.url, "http://dsh.local").searchParams.get("path") ?? "";
				if (rawPath === "") {
					sendError(res, 400, "path query parameter is required");
					return;
				}
				const abs = resolve(rawPath);
				if (!isManaged(abs)) {
					sendError(res, 400, "path must be inside the plugin's tmp or sessions store");
					return;
				}
				let stat;
				try {
					stat = statSync(abs);
				} catch (error) {
					// ENOENT is a real 404; EPERM/EBUSY (Windows lock, antivirus, a run still
					// writing the file) is a temporary state and must not claim the file is gone.
					if (error?.code === "ENOENT") sendError(res, 404, `no such file: ${abs}`);
					else sendStreamFailure(res, abs, error);
					return;
				}
				if (!stat.isFile()) {
					sendError(res, 400, "path must be a file");
					return;
				}
				const contentType = ASSET_MIME_BY_EXT.get(extname(abs).toLowerCase()) ?? "application/octet-stream";
				const range = parseByteRange(req.headers.range, stat.size);
				if (range === "unsatisfiable") {
					res.writeHead(416, { "content-range": `bytes */${stat.size}`, "content-type": contentType, "cache-control": "no-store" });
					res.end();
					return;
				}
				/* t2 (11-25 crash): this used to be `createReadStream(abs).pipe(res)`, and that is
				   the line the host died on. streamFileResponse writes the status line only after
				   the stream opened, so an open failure still fits the JSON answer, and it puts an
				   'error' listener on the stream plus the response before any byte moves. */
				if (range === undefined) {
					streamFileResponse(res, abs, {
						status: 200,
						headers: {
							"content-type": contentType,
							"content-length": String(stat.size),
							"accept-ranges": "bytes",
							"cache-control": "no-store",
						},
						stat,
						openStream,
					});
					return;
				}
				streamFileResponse(res, abs, {
					status: 206,
					start: range.start,
					end: range.end,
					headers: {
						"content-type": contentType,
						"content-length": String(range.end - range.start + 1),
						"content-range": `bytes ${range.start}-${range.end}/${stat.size}`,
						"accept-ranges": "bytes",
						"cache-control": "no-store",
					},
					stat,
					openStream,
				});
			}, "GET /comfyui/assets/raw"),
		}),
	);

	/* 0.8.0 需求①（契约⑤）：显示件的取图路由 —— 注册成【prefix】，URL 里带一个真文件名段：
	   GET /comfyui/assets/thumb-src/<显示件文件名>.png?path=<原图绝对路径>
	   为什么要这个形状：原生拖动落到宿主时，文件名是浏览器从 img 的 URL 段推出来的，`?path=` 这种
	   query 形态在宿主侧只剩一个 `raw` 段可用（文件名很难看且带不上扩展名）。host webServer 的
	   match() 先 exact 再最长 prefix 命中（当前安装实测），prefix 路由因此能保住这个段；文件名另配
	   一份 Content-Disposition: inline 兜底。这一段是【表现】，不是权限：真正发哪份文件永远只由
	   `path` 查询参数决定，且必须过 raw 同一道 isManaged 门禁（预览根不在 isManaged 里，
	   所以预览件天然进不来）。有副本发副本、没副本【自动降级发原图】—— 客户端四处 src 一律指向
	   这条路由，未超限的资产因此一字节都不用多生成，显示也不受影响。Range 与 streamFileResponse
	   的用法跟 /assets/raw 一字不差（那条路由上的 t2 崩溃注释就是这里要防的同一个坑）。 */
	ctx.effect(
		() => webServer.register({
			kind: "prefix",
			path: ASSET_THUMB_SRC_ROUTE_PATH,
			handler: guardRoute(async (req, res) => {
				if (req.method !== "GET") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const url = new URL(req.url, "http://dsh.local");
				const rawPath = url.searchParams.get("path") ?? "";
				if (rawPath === "") {
					sendError(res, 400, "path query parameter is required");
					return;
				}
				const abs = resolve(rawPath);
				if (!isManaged(abs)) {
					sendError(res, 400, "path must be inside the plugin's tmp or sessions store");
					return;
				}
				/* 传进来的是副本自己（手构 / 客户端拿错字段）⇒ 拒。这条路由的契约是「按原图找显示件」，
				   接受副本会让「副本的副本」这种环有路可走，也会让降级逻辑失去意义。 */
				if (isThumbPath(abs)) {
					sendError(res, 400, "thumb-src 的 path 必须是原图路径：有副本就发副本，没有就发原图");
					return;
				}
				const copy = thumbForOrigin(abs);
				const served = copy?.path ?? abs;
				let stat;
				try {
					stat = statSync(served);
				} catch (error) {
					if (error?.code === "ENOENT") sendError(res, 404, `no such file: ${served}`);
					else sendStreamFailure(res, served, error);
					return;
				}
				if (!stat.isFile()) {
					sendError(res, 400, "path must be a file");
					return;
				}
				const contentType = ASSET_MIME_BY_EXT.get(extname(served).toLowerCase()) ?? "application/octet-stream";
				/* 文件名段的取法：发副本时用客户端写进 URL 的那个段（契约⑤的 filename="<文件名>.png"），
				   降级发原图时用原图自己的名字 —— 否则 filename 写着 .png、Content-Type 却是 image/jpeg，
				   宿主按 imageLimits.mediaTypes.includes(file.type) 分桶时更容易出错（0.7.4/0.7.5 的
				   教训）。段里带非法字符或解码炸了就退回实际文件名。 */
				let segment = "";
				try {
					segment = decodeURIComponent(url.pathname.slice(ASSET_THUMB_SRC_ROUTE_PATH.length).replace(/^\/+/, ""));
				} catch {
					segment = "";
				}
				const servedName = copy !== null && segment !== "" ? segment : basename(served);
				const disposition = `inline; filename="${thumbDispositionName(servedName)}"`;
				const range = parseByteRange(req.headers.range, stat.size);
				if (range === "unsatisfiable") {
					res.writeHead(416, {
						"content-range": `bytes */${stat.size}`,
						"content-type": contentType,
						"content-disposition": disposition,
						"cache-control": "no-store",
					});
					res.end();
					return;
				}
				if (range === undefined) {
					streamFileResponse(res, served, {
						status: 200,
						headers: {
							"content-type": contentType,
							"content-length": String(stat.size),
							"content-disposition": disposition,
							"accept-ranges": "bytes",
							"cache-control": "no-store",
						},
						stat,
						openStream,
					});
					return;
				}
				streamFileResponse(res, served, {
					status: 206,
					start: range.start,
					end: range.end,
					headers: {
						"content-type": contentType,
						"content-length": String(range.end - range.start + 1),
						"content-range": `bytes ${range.start}-${range.end}/${stat.size}`,
						"content-disposition": disposition,
						"accept-ranges": "bytes",
						"cache-control": "no-store",
					},
					stat,
					openStream,
				});
			}, "GET /comfyui/assets/thumb-src"),
		}),
	);

	/* 0.8.0 §4.11：懒生成入口。GET thumb-src 里【绝不】同步生成（一次 mini-run ≈3.75 s，会把托盘
	   渲染卡死），所以「已超限但没有副本」那一行只能显式按一次 POST。串行队列 + 同路径共用同一个
	   promise ⇒ 点五张也只排队跑五条 mini-run，不会并发写同一个 thumb/ 目录。
	   响应形状：200 {ok:true, displayPath, reused?}（已有副本直接 reused:true，幂等）；
	   200 {ok:false, reason:"within-limits"}（未超限：不需要副本，不是错误）；
	   502 {ok:false, reason}（真去生成而 ComfyUI 失败/超时，客户端退回原图显示）；
	   400 越界/非图片/是副本自己，404 原图不存在，503 没接 builder。 */
	ctx.effect(
		() => webServer.register({
			kind: "exact",
			path: ASSET_THUMB_BUILD_ROUTE_PATH,
			handler: guardRoute(async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res, ASSET_BODY_BYTES);
				if (parsed === null) return;
				const rawPath = parsed?.path;
				if (typeof rawPath !== "string" || rawPath === "") {
					sendError(res, 400, "path is required");
					return;
				}
				const abs = resolve(rawPath);
				if (!isManaged(abs)) {
					sendError(res, 400, "path must be inside the plugin's tmp or sessions store");
					return;
				}
				if (isThumbPath(abs)) {
					sendError(res, 400, "thumb-build 的 path 必须是原图路径：副本自己没有副本");
					return;
				}
				if (ASSET_KIND_BY_EXT.get(extname(abs).toLowerCase()) !== "image") {
					sendError(res, 400, "path must be an image file the plugin can scale");
					return;
				}
				if (!existsSync(abs)) {
					sendError(res, 404, `no such file: ${abs}`);
					return;
				}
				if (buildThumb === undefined) {
					sendJson(res, 503, { ok: false, reason: "thumb-builder-unavailable" });
					return;
				}
				const existing = thumbForOrigin(abs);
				if (existing !== null) {
					sendJson(res, 200, { ok: true, displayPath: existing.path, reused: true, bytes: existing.bytes });
					return;
				}
				const running = thumbQueue.inflight.get(abs);
				if (running !== undefined) {
					sendJson(res, 200, await running);
					return;
				}
				const run = () => buildThumb(abs);
				const task = thumbQueue.chain.then(run, run);
				// 队列尾吞掉错误：任何一次失败都不能把后面的请求全带走。
				thumbQueue.chain = task.then(() => undefined, () => undefined);
				thumbQueue.inflight.set(abs, task);
				let outcome;
				try {
					const built = await task;
					outcome = built && typeof built === "object"
						? { ok: built.ok === true, ...(built.displayPath !== undefined ? { displayPath: built.displayPath } : {}), ...(built.reused === true ? { reused: true } : {}), ...(Number.isFinite(built.displayBytes) ? { bytes: built.displayBytes } : {}), ...(built.overRetryLine === true ? { overRetryLine: true } : {}), ...(typeof built.reason === "string" ? { reason: built.reason } : {}) }
						: { ok: false, reason: "builder returned no verdict" };
				} catch (error) {
					outcome = { ok: false, reason: error instanceof Error ? error.message : String(error) };
				} finally {
					thumbQueue.inflight.delete(abs);
				}
				sendJson(res, outcome.ok === true ? 200 : outcome.reason === "within-limits" ? 200 : 502, outcome);
			}, "POST /comfyui/assets/thumb-build"),
		}),
	);

	/* 0.7.0 需求③: the 灯箱 / 资源管理器 button asks the plugin to reveal one of its own files in
	   the OS file manager. Same allowlist as /assets/raw — this call opens a window on the user's
	   desktop, so the set of paths it accepts is exactly the plugin's store and nothing else.
	   No new global error handler: the spawn failure is answered here, per request. */
	ctx.effect(
		() => webServer.register({
			kind: "exact",
			path: ASSET_REVEAL_ROUTE_PATH,
			handler: guardRoute(async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res, ASSET_BODY_BYTES);
				if (parsed === null) return; // readJsonBody already answered 400
				const rawPath = parsed?.path;
				if (typeof rawPath !== "string" || rawPath === "") {
					sendError(res, 400, "path is required");
					return;
				}
				const abs = resolve(rawPath);
				if (!isManaged(abs) || abs === TMP_ROOT || abs === SESSIONS_ROOT) {
					sendError(res, 400, "path must be inside the plugin's tmp or sessions store");
					return;
				}
				let stat;
				try {
					stat = statSync(abs);
				} catch (error) {
					if (error?.code === "ENOENT") sendError(res, 404, `no such file: ${abs}`);
					else sendStreamFailure(res, abs, error);
					return;
				}
				if (!stat.isFile()) {
					sendError(res, 400, "path must be a file");
					return;
				}
				const plan = revealSpawnPlan(platform, abs);
				if (plan === null) {
					// no reveal command for this platform: say so instead of faking a success
					sendJson(res, 501, { ok: false, error: "unsupported platform" });
					return;
				}
				try {
					const child = spawnReveal(plan.program, plan.args, plan.options);
					/* explorer.exe exits non-zero on a benign reveal and can fail to start at all on
					   a broken install; a child 'error' with no listener is an uncaught exception,
					   i.e. the same crash class this whole change is about, so it is swallowed here. */
					if (child && typeof child.on === "function") child.on("error", () => {});
					if (child && typeof child.unref === "function") child.unref();
					sendJson(res, 200, { ok: true });
				} catch (error) {
					sendJson(res, 500, {
						ok: false,
						error: `cannot open the file manager: ${error instanceof Error ? error.message : String(error)}`,
					});
				}
			}, "POST /comfyui/assets/reveal"),
		}),
	);

	/* ---- 1.0.0 长期目标 M3：托盘把【输入原图】交给插件 --------------------------------------
	   判点（docs/1.0.0-longterm-design.md §2）：宿主的粘贴/拖拽入口在插件侧【抢不过来】——
	   composer 由编辑器自持、附件轨是 single 席位（无 hoc 包裹位）、composer-bar 注入面没有
	   「送一张图但别归一化」的通道；宿主收图必过 normalizationPolicy（2048²/8192/4 MiB），
	   且附件 id = 归一化字节的 sha256 ⇒ 聊天路径根本不保留原件。所以这一条是【并行入口 +
	   原图引用】：用户经托盘把原件交给插件，插件落盘 + 写 sidecar，交给模型/工具的只有路径引用。
	   字节一字不动（不 resize、不重编码、不剥元数据）—— 这是这条路的立身之本，套件按 sha256 钉。 */
	ctx.effect(
		() => webServer.register({
			kind: "exact",
			path: ASSET_INGEST_ROUTE_PATH,
			handler: guardRoute(async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res, ingestBodyBytes);
				if (parsed === null) return; // readJsonBody 已经答过 400（含 body too large）
				const sessionId = typeof parsed?.sessionId === "string" ? parsed.sessionId : "";
				if (!validSessionId(sessionId)) {
					sendError(res, 400, "sessionId is required and must be the current session id");
					return;
				}
				const raw = typeof parsed?.data === "string" ? parsed.data : "";
				if (raw === "") {
					sendError(res, 400, "data (base64 image bytes) is required");
					return;
				}
				// 客户端可能交 data: URL，也可能交裸 base64：两种都接，接完只留 base64。
				const base64 = raw.replace(/^data:[^;,]*;base64,/i, "");
				const bytes = Buffer.from(base64, "base64");
				if (bytes.length === 0) {
					sendError(res, 400, "data is not valid base64 image bytes");
					return;
				}
				if (bytes.length > ingestMaxBytes) {
					sendJson(res, 413, {
						ok: false,
						reason: "too-large",
						bytes: bytes.length,
						maxBytes: ingestMaxBytes,
						// 帽是从哪把尺子来的也要点名：默认常量 vs 注入值，用户/排查的人不必猜这一发谁定的。
						capSource: options.ingestMaxBytes !== undefined ? "injected" : "default",
						error: `原图 ${bytes.length} 字节，超过托盘单次收下的上限 ${ingestMaxBytes} 字节（base64 请求体帽 ${ingestBodyBytes}）`,
					});
					return;
				}
				// 字节说了算：认不出格式的一律拒 —— 不许落一个 ComfyUI 读不了、托盘也说不清是什么的文件。
				const sniffed = sniffImageExt(bytes);
				if (sniffed === null) {
					sendError(res, 400, "data is not a readable PNG/JPEG/WEBP/GIF/BMP image");
					return;
				}
				/* 名字与字节不符时按【字节】改扩展名（截图工具把 PNG 存成 .jpg 是家常便饭）：
				   改的是外壳，像素一字未动，回执用 extAdjusted 点名，不静默。 */
				const givenName = typeof parsed?.name === "string" && parsed.name !== "" ? parsed.name : "input.png";
				const givenExt = extname(givenName).toLowerCase();
				let name = givenName;
				let extAdjusted = false;
				if (givenExt !== sniffed) {
					name = `${basename(givenName, givenExt) || "input"}${sniffed}`;
					extAdjusted = true;
				}
				const landing = inputLandingPathFor(sessionsRoot, sessionId, name, { exists: existsSync });
				if (landing.ok !== true) {
					sendError(res, 400, `cannot place the input image: ${landing.reason ?? "unknown"}`);
					return;
				}
				const sha256 = assetFingerprint(bytes);
				/* 去重只在 input/ 里按 sidecar 记录的 sha256 找（不做全根内容 hash 扫盘：那是另一套成本，
				   而且把「同一张图」判定成资产身份之外的东西 —— 显示副本、旧会话产物都不该被并掉）。 */
				const dupe = findAssetByFingerprint(sessionsRoot, sha256, { sessionId });
				if (dupe !== null) {
					const dupeMeta = readAssetMetaSidecar(dupe);
					sendJson(res, 200, {
						ok: true,
						deduped: true,
						path: dupe,
						sha256,
						bytes: bytes.length,
						extAdjusted,
						...(dupeMeta?.width === undefined ? {} : { width: dupeMeta.width, height: dupeMeta.height }),
					});
					return;
				}
				try {
					mkdirSync(landing.dir, { recursive: true });
					writeFileSync(landing.path, bytes);
				} catch (error) {
					sendError(res, 500, `cannot write the input image: ${error instanceof Error ? error.message : String(error)}`);
					return;
				}
				/* sidecar 写失败 ⇒ 整个请求报失败（并把刚写的原件撤掉，除非撤不掉就如实说）。
				   理由：去重与身份全靠 sidecar 里的 sha256，静默吞下失败等于往后同一张图一次次落新副本、
				   托盘还说不清它是谁 —— 与「原图不能悄悄变坏」是同一条纪律。 */
				const meta = assetSidecarPayloadOf(bytes, {
					sessionId,
					sourceName: typeof parsed?.name === "string" ? parsed.name : null,
					origin: typeof parsed?.origin === "string" ? parsed.origin : "tray",
				});
				const sidecar = writeAssetMetaSidecar(landing.path, meta);
				if (sidecar.ok !== true) {
					let removed = true;
					try {
						rmSync(landing.path);
					} catch {
						removed = false;
					}
					sendJson(res, 500, {
						ok: false,
						reason: "sidecar-write-failed",
						error: sidecar.error ?? "cannot write the asset metadata",
						originalKept: !removed,
					});
					return;
				}
				sendJson(res, 200, {
					ok: true,
					deduped: false,
					path: landing.path,
					sha256: meta.sha256,
					bytes: meta.bytes,
					width: meta.width,
					height: meta.height,
					...(meta.frames === null ? {} : { frames: meta.frames }),
					extAdjusted,
					...(landing.collided === true ? { collided: true } : {}),
					sidecar: sidecar.path,
				});
			}, "POST /comfyui/assets/ingest"),
		}),
	);

	/* GET /comfyui/assets/resolve?path=… —— 只读的存在性/身份查询（托盘显示「原图还在不在」，
	   M4 的失败文案也引用它）。存在与否是【数据】不是错误：200 + exists:false，别把失效引用做成 404，
	   客户端就没法把它显示成一行失效标记。只答插件自己根内的路径（新两根 + 旧根，只读），
	   根外一律 403 —— 这条路由不是通用文件探针。 */
	ctx.effect(
		() => webServer.register({
			kind: "exact",
			path: ASSET_RESOLVE_ROUTE_PATH,
			handler: guardRoute(async (req, res) => {
				if (req.method !== "GET") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const requestUrl = new URL(req.url ?? "", "http://127.0.0.1");
				const rawPath = requestUrl.searchParams.get("path") ?? "";
				if (rawPath === "") {
					sendError(res, 400, "path is required");
					return;
				}
				const abs = resolve(rawPath);
				/* 闸门按【这一发注入的根】判：tmpRoot/sessionsRoot 是可覆盖的接缝（套件用桩根，载入路径给真根）。
				   只看模块级的 isManaged，接缝一旦不同（或在桩根下）这条路由就会把自家资产当外人 403。
				   旧根（升级前的 <包>/{tmp,sessions,preview}）仍由 isManaged 的只读回退兜住 ——
				   历史回执里的绝对路径才还点得开（docs/1.0.0-longterm-design.md §4 C-2）。 */
				if (insideRoot(sessionsRoot, abs) !== true && insideRoot(tmpRoot, abs) !== true && isManaged(abs) !== true) {
					sendError(res, 403, "path must be inside the plugin's asset store");
					return;
				}
				const meta = readAssetMetaSidecar(abs);
				let stat = null;
				try {
					stat = statSync(abs);
				} catch {
					stat = null;
				}
				if (stat === null || !stat.isFile()) {
					sendJson(res, 200, {
						ok: true,
						exists: false,
						managed: true,
						path: abs,
						...(meta === null ? {} : { sha256: meta.sha256, ingestedAt: meta.ingestAt, origin: meta.origin }),
					});
					return;
				}
				sendJson(res, 200, {
					ok: true,
					exists: true,
					managed: true,
					path: abs,
					bytes: stat.size,
					mtimeMs: stat.mtimeMs,
					kind: ASSET_KIND_BY_EXT.get(extname(abs).toLowerCase()) ?? null,
					// 是不是 M3 收下的输入原件（托盘据此分组，M4 的失败文案也按这个目录说话）。
					inputLanding: /(^|[\\/])input[\\/][^\\/]+$/.test(relative(sessionsRoot, abs)) === true,
					...(meta === null ? {} : {
						sha256: meta.sha256,
						width: meta.width,
						height: meta.height,
						origin: meta.origin,
						ingestedAt: meta.ingestAt,
						sourceName: meta.sourceName,
					}),
				});
			}, "GET /comfyui/assets/resolve"),
		}),
	);

	/* GET /comfyui/assets/strays —— 只读列出「两根之内、但不是本插件写出的」文件（0.9.7 RESIDUAL-2 收口）。
	   0.9.7 把 save/delete 收进落点形状闸之后，别人塞进两根里的文件就【彻底看不见】了：既进不了列表，
	   也删不掉，只能靠用户自己去目录里找。这一条把那部分重新照亮：只列、只给 reveal，
	   不 save / 不 delete / 不进托盘资产行 / 永远不交给模型 —— 可见性是解释成本，不是接管许可。
	   扫盘走 lib/assets.js 的 walkStrayAssetFiles：本文件里不许出现裸 walkAssetFiles（0.9.7 套件钉着计数）。 */
	ctx.effect(
		() => webServer.register({
			kind: "exact",
			path: ASSET_STRAYS_ROUTE_PATH,
			handler: guardRoute(async (req, res) => {
				if (req.method !== "GET") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const rows = [];
				const notes = [];
				for (const root of [{ dir: tmpRoot, label: "tmp" }, { dir: sessionsRoot, label: "sessions" }]) {
					let rootStat = null;
					try {
						rootStat = statSync(root.dir);
					} catch {
						continue; // 根还没建出来：没什么可列的，也不算错
					}
					if (!rootStat.isDirectory()) continue;
					let candidates = 0;
					for (const abs of walkStrayAssetFiles(root.dir)) {
						candidates += 1;
						if (rows.length >= ASSET_STRAYS_MAX) {
							notes.push(`${root.label}：只列前 ${ASSET_STRAYS_MAX} 条，其余未列`);
							break;
						}
						let bytes = null;
						let mtimeMs = null;
						try {
							const fileStat = statSync(abs);
							bytes = fileStat.size;
							mtimeMs = fileStat.mtimeMs;
						} catch {
							// 列到一半被删掉：这一条给不到尺寸也要把路径交出去，别把可见性又弄丢。
						}
						rows.push({
							root: root.label,
							path: abs,
							rel: relative(root.dir, abs).replace(/\\/g, "/"),
							...(bytes === null ? {} : { bytes }),
							...(mtimeMs === null ? {} : { mtimeMs }),
						});
					}
					if (candidates >= ASSET_STRAYS_MAX * 4) notes.push(`${root.label}：扫到第 ${candidates} 个候选就停了（形状不合规的文件太多）`);
				}
				sendJson(res, 200, {
					ok: true,
					count: rows.length,
					strays: rows,
					// 这条路由故意【不】提供 save/delete：要处置请用户自己在系统文件管理器里动手（reveal 按钮）。
					/* 1.0.0 T24 需求4：措辞改准（用户 m04797 把「列出越界文件」读成了「列出我上传的」）。
					   这一份列的确实是【未登记】的那批：扩展名像资产、但不在插件的落点约定里。
					   上传的原图落在 sessions/<会话>/input/<名字>，那是合法落点 ⇒ 走普通资产行，永远不进这里。
					   末句点名「仅显示上传」那枚开关，是把用户真正想问的事指到正确的入口上。
					   tests/verify-1.0.0-longterm.mjs:468-469 钉的是「不保存、不删除」与「模型」两个子串 ⇒ 都保留。 */
					handling: "这些文件不是本插件写出或收下的资产（可能是你手动放进资产根的，或旧版留下的残留）：托盘只提供定位（reveal），不保存、不删除，也不会把它们交给模型。要找你自己上传的原图，请用筛选栏里的「仅显示上传」。",
					...(notes.length === 0 ? {} : { notes }),
				});
			}, "GET /comfyui/assets/strays"),
		}),
	);
}
