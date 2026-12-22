import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readImageDimsHead } from "./pixels.js";

/* The plugin's own asset store: on-disk layout (tmp root + sessions root), path
   containment, session id sanitising and listing helpers (SPEC-assets.md §1 / §5). */

/* the plugin bundle root: index.js sits one level above lib/.
   Exported because routes outside lib/ need the same anchor — e.g.
   lib/routes/card-art.js serves <bundle>/cards/<family>.webp, and a second
   hand-rolled dirname(import.meta.url) chain would drift the moment the
   bundle layout moves. */
export const BUNDLE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

export const TMP_ROOT = join(BUNDLE_DIR, "tmp");

export const SESSIONS_ROOT = join(BUNDLE_DIR, "sessions");

/* 0.7.1 需求⑤（design §3.3(a) / §3.4）：超过宿主 read_image 字节上限的图像产物，
   由插件用 ComfyUI 自己缩一张「只读预览」放这里，让模型还能 read_image 看清内容。
   它必须是 tmp/sessions 的【兄弟】目录而不是里面的子目录：托盘行（GET /comfyui/assets
   只走 TMP_ROOT/SESSIONS_ROOT 两根）与资产根判据 isManaged 都只认那两根，所以预览件
   既不进托盘、也不进会话，只是给工具结果里的一个路径用。载入时和 tmp 同族清空。 */
export const PREVIEW_ROOT = join(BUNDLE_DIR, "preview");

/** ComfyUI 自己 output/ 下给预览图用的子目录名（SaveImage 没有 subfolder 入参，
    靠 filename_prefix 里的斜杠落地；探针结论见 docs/0.7.1-design.md §3.3 与任务 t6 output）。 */
export const PREVIEW_SUBDIR = "dsh-comfyui-preview";

/** 载入时清空预览目录的重试档（比 tmp 少一次：预览件丢了只是少一张只读图，不影响产物）。 */
export const PREVIEW_SWEEP_ATTEMPTS = 2;
export const PREVIEW_SWEEP_BACKOFF_MS = [120];


/** Asset kind by extension (SPEC-assets.md §5): the panel groups image / audio / video. */
export const ASSET_KIND_BY_EXT = new Map([
	[".png", "image"],
	[".jpg", "image"],
	[".jpeg", "image"],
	[".webp", "image"],
	[".gif", "image"],
	[".bmp", "image"],
	[".mp3", "audio"],
	[".wav", "audio"],
	[".flac", "audio"],
	[".ogg", "audio"],
	[".m4a", "audio"],
	[".mp4", "video"],
	[".webm", "video"],
	[".mov", "video"],
	[".mkv", "video"],
]);


/** Content types for GET /comfyui/assets/raw (wider than mimeForExtension, which only serves uploads). */
export const ASSET_MIME_BY_EXT = new Map([
	[".png", "image/png"],
	[".jpg", "image/jpeg"],
	[".jpeg", "image/jpeg"],
	[".webp", "image/webp"],
	[".gif", "image/gif"],
	[".bmp", "image/bmp"],
	[".mp3", "audio/mpeg"],
	[".wav", "audio/wav"],
	[".flac", "audio/flac"],
	[".ogg", "audio/ogg"],
	[".m4a", "audio/mp4"],
	[".mp4", "video/mp4"],
	[".webm", "video/webm"],
	[".mov", "video/quicktime"],
	[".mkv", "video/x-matroska"],
]);


/** A session id becomes one path segment, so anything path-ish is folded into `_`. */
export const SESSION_ID_UNSAFE = /[^A-Za-z0-9._-]/g;


export function sessionIdOf(exec) {
	const raw = exec?.agent?.session?.id;
	if (typeof raw !== "string" || raw === "") return "unknown";
	const clean = raw.replace(SESSION_ID_UNSAFE, "_").replace(/^\.+$/, "_");
	return clean === "" ? "unknown" : clean;
}


/** Strictly inside `root`? A resolved `..` walk out of the root fails here. */
export function insideRoot(root, abs) {
	const rel = relative(root, abs);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}


/** True when `abs` belongs to the plugin's own asset store (tmp or sessions root). */
export function isManaged(abs) {
	const target = resolve(abs);
	return insideRoot(TMP_ROOT, target) || insideRoot(SESSIONS_ROOT, target);
}


/** The three asset POST bodies are small JSON; 64 KB per SPEC-assets.md §5. */
export const ASSET_BODY_BYTES = 64 * 1024;

/** How many rows `GET /comfyui/assets` may return (mtime-desc, newest kept). */
export const ASSET_LIST_MAX = 500;

/** A session id is whatever `sessionIdOf` produced, so the reverse check is that same alphabet. */
export const ASSET_SESSION_RE = /^[A-Za-z0-9._-]{1,80}$/;


/** True for a session id usable as exactly one path segment (no separators, no bare dots). */
export function validSessionId(value) {
	return typeof value === "string" && ASSET_SESSION_RE.test(value) && !/^\.{1,2}$/.test(value);
}


/* ---- 0.7.1 需求⑤：只读预览件的家（docs/0.7.1-design.md §3.4）---- */

/** ComfyUI 的 SaveImage 只写 PNG，所以预览件的扩展名是钉死的。 */
export const PREVIEW_EXT = ".png";

/** True when `abs` 是插件自己的只读预览件。present 闸门要认它：预览不是交付物。
    注意它【不是】isManaged 的一部分 —— 托盘行与资产判据都只认 tmp/sessions 两根，
    预览件因此不进托盘、不进会话（这是需求⑤「缩图产物别落进右侧托盘」的正解）。 */
export function isPreviewPath(abs) {
	return insideRoot(PREVIEW_ROOT, resolve(abs));
}

/**
 * 预览件落盘路径：`<previewRoot>/<sessionId>/<原图名去扩展>-preview.png`。
 * 同名直接覆盖（幂等）：同一产物在一次会话里只该留一张预览，重复调用不堆 -1/-2。
 * sessionId 走 sessionIdOf 那套清洗，名字里带路径分隔符也出不了这个根。
 */
export function previewPathFor(sessionId, originalName, root = PREVIEW_ROOT) {
	const rawSid = typeof sessionId === "string" && sessionId !== "" ? sessionId : "unknown";
	/* 先折叠分隔符（SESSION_ID_UNSAFE），再把开头的点折掉：insideRoot 的判据是 rel 不以 ".." 开头，
	   一个名叫 ".._x" 的目录会被它当成根外——预览件必须稳稳落在根内，所以这里比 validSessionId 更严。 */
	const clean = rawSid.replace(SESSION_ID_UNSAFE, "_").replace(/^\.+$/, "_").replace(/^\.+/, "_");
	const base = basename(String(originalName ?? ""));
	const stem = base.slice(0, base.length - extname(base).length).replace(SESSION_ID_UNSAFE, "_").replace(/^\.+/, "_");
	return join(root, clean === "" ? "unknown" : clean, `${stem === "" ? "preview" : stem}-preview${PREVIEW_EXT}`);
}

/**
 * 载入时清空预览目录：写法与 index.js 的 sweepScratchDir 同族（同步、绝不抛、只回答值），
 * 但住在 lib/ 里，好让只测 lib 的套件不必把整个插件外壳拉起来。fs 全部可注入。
 * 返回 { cleared, attempts, error }；失败只变成一行 console.warn，产物不受影响。
 */
export function sweepPreviewRoot(dir = PREVIEW_ROOT, options = {}) {
	const { rm = rmSync, mkdir = mkdirSync, attempts = PREVIEW_SWEEP_ATTEMPTS, backoffMs = PREVIEW_SWEEP_BACKOFF_MS, sleep = () => {} } = options;
	let lastError = null;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		if (attempt > 1) sleep(backoffMs[Math.min(attempt - 2, backoffMs.length - 1)] ?? 0);
		try {
			rm(dir, { recursive: true, force: true });
			mkdir(dir, { recursive: true });
			return { cleared: true, attempts: attempt, error: null };
		} catch (error) {
			lastError = error;
		}
	}
	return { cleared: false, attempts, error: lastError };
}


/* ---- 0.8.0 需求①：超大图像产物的「可拖显示副本」（docs/0.8.0-thumb-design.md §4.1–§4.4）----
   宿主收图有三道闸门（maxImageBytes / maxImagePixels / maxImageDimension），而 Chromium 原生拖动
   带进 DataTransfer 的正是 <img> 的 src 指向的那份字节（docs/0.7.8-todo-synthetic-file-drop.md 的
   证据链）。所以托盘与画廊的 src 必须换成一份同时过三道闸门的副本，原图本身一个字节都不动。
   副本的家 = 原图【所在目录的兄弟】thumb/：`<tmp>/<sid>/image/a.png` → `<tmp>/<sid>/thumb/a.png`，
   `<sessions>/<sid>/image/a.png` → `<sessions>/<sid>/thumb/a.png`。这样 tmp 那半跟着 sweepScratchDir
   整根清掉，sessions 那半跟着会话走；托盘列表靠 walkAssetFiles 的目录剪枝看不见它。 */

/** 副本目录名，钉死：walkAssetFiles 的剪枝与 isThumbPath 都读它。 */
export const THUMB_DIR_NAME = "thumb";

/** SaveImage 只写 PNG ⇒ 副本扩展名钉死；raw/thumb-src 的 Content-Type 也跟着按它给，
    绝不「保留原扩展名」——名字撒谎（内容 png、名字 jpg）正是 0.7.6 只剩文件名芯片的成因之一。 */
export const THUMB_EXT = ".png";

/** 副本旁边那份「我是哪张原图生出来的」小 JSON。副本名是从原图名去扩展推的，
    `a.jpg` 与 `a.png` 会撞成同一个 `a.png` ⇒ 名字【不能】反推原图（契约③），归属只读这里的 originPath。 */
export const THUMB_SIDECAR_SUFFIX = ".origin.json";

/** 孤儿副本回收的扫描深度（与 walkAssetFiles 同档：会话树实际只到 <sid>/<kind>）。 */
export const THUMB_SWEEP_DEPTH = 4;

/** 这张原图的副本目录：原图所在目录的兄弟 `thumb/`（见上面那段注释的两个例子）。 */
export function thumbDirFor(filePath) {
	const abs = resolve(String(filePath ?? ""));
	return join(dirname(dirname(abs)), THUMB_DIR_NAME);
}

/**
 * 副本候选名，按优先级：先 `<原文件名去扩展>.png`，撞了再 `<原文件名>.png`（`a.jpg` → `a.jpg.png`）。
 * 二级名里带着原扩展名，因此只有「同名的另一张原图」才可能再撞一次 —— 那种情况（真存在一张
 * 名叫 `a.jpg.png` 的资产）属于病态命名，谁后写谁覆盖，这里不额外兜圈。
 */
export function thumbCandidatesFor(filePath) {
	const abs = resolve(String(filePath ?? ""));
	const name = basename(abs);
	const ext = extname(name);
	const stem = name.slice(0, name.length - ext.length);
	const dir = thumbDirFor(abs);
	const out = [];
	if (stem !== "") out.push(join(dir, `${stem}${THUMB_EXT}`));
	const fallback = join(dir, `${name}${THUMB_EXT}`);
	if (!out.includes(fallback)) out.push(fallback);
	return out;
}

/** 副本的归属记录路径：与副本同目录同stem，后缀 `.origin.json`。 */
export function thumbSidecarFor(thumbPath) {
	const p = resolve(String(thumbPath ?? ""));
	return join(dirname(p), `${basename(p, THUMB_EXT)}${THUMB_SIDECAR_SUFFIX}`);
}

/** 读一份副本的归属记录：读不到、坏 JSON、形状不对一律 null（调用点按「这不是这张原图的副本」处理）。 */
export function readThumbMeta(thumbPath) {
	try {
		const raw = JSON.parse(readFileSync(thumbSidecarFor(thumbPath), "utf8"));
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
		if (typeof raw.originPath !== "string" || raw.originPath === "") return null;
		return raw;
	} catch {
		return null;
	}
}

/**
 * 要写在哪：默认第一个候选；第一个已被【别的原图】占住就退到第二个（契约③的撞名回退）。
 * 第一个候选的 sidecar 指回这张原图 ⇒ 幂等覆盖，重复生成不堆 `-1`/`-2`。
 */
export function thumbPathFor(filePath, options = {}) {
	const exists = options.exists ?? existsSync;
	const origin = resolve(String(filePath ?? ""));
	const candidates = thumbCandidatesFor(origin);
	const first = candidates[0];
	if (first !== undefined && !exists(first)) return first;
	if (first !== undefined) {
		const meta = readThumbMeta(first);
		if (meta !== null && resolve(meta.originPath) === origin) return first;
	}
	return candidates[1] ?? first ?? join(thumbDirFor(origin), `thumb${THUMB_EXT}`);
}

/** 归属记录的内容（写 sidecar 用；字段只描述事实，不含路径猜测）。 */
export function thumbMetaPayload({ filePath, thumbPath, bytes, width, height, side } = {}) {
	/* null / undefined / 非数 一律写 null：Number(null) === 0 会让「不知道」看起来像「0 字节」，
	   而 0 是个能过一切闸门的事实 —— 列表与懒生成都会据此判断错。 */
	const num = (value) => (value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Number(value));
	return {
		originPath: resolve(String(filePath ?? "")),
		thumbName: basename(String(thumbPath ?? "")),
		createdMs: Math.round(Date.now()),
		bytes: num(bytes),
		width: num(width),
		height: num(height),
		side: num(side),
	};
}

/**
 * 这张原图当前可用的副本：候选名里第一个「文件在 + sidecar 的 originPath 指回这张原图」的。
 * 认不出就回 null（= 未缩放），绝不靠「名字看起来像」认副本。fs 可注入，测试能造坏 sidecar。
 */
export function thumbForOrigin(filePath, options = {}) {
	const exists = options.exists ?? existsSync;
	const stat = options.stat ?? statSync;
	const origin = resolve(String(filePath ?? ""));
	for (const candidate of thumbCandidatesFor(origin)) {
		if (!exists(candidate)) continue;
		const meta = readThumbMeta(candidate);
		if (meta === null) continue;
		if (resolve(meta.originPath) !== origin) continue;
		let bytes = null;
		try {
			const s = stat(candidate);
			bytes = Number.isFinite(s?.size) ? s.size : null;
		} catch {
			bytes = null;
		}
		return { path: candidate, meta, bytes };
	}
	return null;
}

/** True when `abs` 是插件自己生成的缩略副本（或它的归属记录/临时名）。present 闸门要认它：副本不是交付物。 */
export function isThumbPath(abs) {
	const target = resolve(abs);
	if (!isManaged(target)) return false;
	if (basename(target) === THUMB_DIR_NAME) return true;
	/* thumb/ 里的东西【一律】不算交付物：副本、sidecar、没 rename 完的 .tmp 都算，
	   按目录名判而不是按扩展名判，才不会给半截文件留一条 present 的后门。 */
	return basename(dirname(target)) === THUMB_DIR_NAME;
}

/**
 * 孤儿副本回收（契约⑧「邻居原图不存在就删」）：扫 `root` 下所有名叫 thumb 的目录，
 * 副本的 sidecar 读不到、或它记的 originPath 已经不在了、或那个 origin 自己也在某个 thumb/ 里
 * ⇒ 删副本 + 它的 sidecar。刻意不做 hash：归属只认 sidecar，读不到就是孤儿。
 * 同步、fs 全部可注入、绝不抛（跟 sweepPreviewRoot 同一族规矩），失败只回 {error}。
 */
export function sweepOrphanThumbs(root = SESSIONS_ROOT, options = {}) {
	const {
		readdir = readdirSync,
		exists = existsSync,
		rm = rmSync,
		read = readThumbMeta,
		maxDepth = THUMB_SWEEP_DEPTH,
	} = options;
	const out = { scannedRoots: 0, checked: 0, removed: 0, kept: 0, error: null };
	const queue = [[resolve(root), 0]];
	try {
		while (queue.length > 0) {
			const [dir, depth] = queue.shift();
			if (depth > maxDepth) continue;
			let entries;
			try {
				entries = readdir(dir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of entries) {
				const abs = join(dir, entry.name);
				if (!entry.isDirectory()) continue;
				if (entry.name === THUMB_DIR_NAME) {
					out.scannedRoots += 1;
					let files = [];
					try {
						files = readdir(abs, { withFileTypes: true });
					} catch {
						files = [];
					}
					for (const file of files) {
						if (!file.isFile()) continue;
						const thumbPath = join(abs, file.name);
						/* 写一半被清扫打断留下的临时名（落盘顺序是 temp → sidecar → rename）：只有删的份 */
						if (file.name.endsWith(".tmp")) {
							out.checked += 1;
							out.removed += 1;
							try {
								rm(thumbPath, { force: true });
							} catch {
								/* 正被占用：下次载入再删 */
							}
							continue;
						}
						if (!file.name.endsWith(THUMB_EXT)) continue;
						const sidecar = thumbSidecarFor(thumbPath);
						out.checked += 1;
						const meta = read(thumbPath);
						const origin = meta === null ? "" : resolve(meta.originPath);
						const originAlive = origin !== "" && exists(origin) && basename(dirname(origin)) !== THUMB_DIR_NAME;
						if (originAlive) {
							out.kept += 1;
							continue;
						}
						out.removed += 1;
						try {
							rm(thumbPath, { force: true });
						} catch {
							/* 正被占用：下次载入再删，绝不把一次载入搞失败 */
						}
						try {
							rm(sidecar, { force: true });
						} catch {
							/* 同上 */
						}
					}
					continue;
				}
				queue.push([abs, depth + 1]);
			}
		}
	} catch (error) {
		out.error = error instanceof Error ? error.message : String(error);
	}
	return out;
}

/** Depth-first file walk; a missing or unreadable directory simply yields nothing. */
export function* walkAssetFiles(dir, depth = 0) {
	if (depth > 4) return;
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const abs = join(dir, entry.name);
		/* 0.8.0 契约②：thumb/ 是显示副本的家，不是资产 —— 托盘列表一行都不许出现它
		   （不剪就会连带它的 sidecar 一起进列表，行数和采集帽全部翻倍）。 */
		if (entry.isDirectory()) {
			if (entry.name !== THUMB_DIR_NAME) yield* walkAssetFiles(abs, depth + 1);
			continue;
		}
		if (entry.isFile()) yield abs;
	}
}

/* ---- 0.9.7 反馈轮 ⑥ F1：托盘只列「插件自己写过的东西」-----------------------------
   F1 的实物证据（docs/0.9.7-feedback-verify.md §6 F1）：tmp/ 下如今躺着一个插件从没写过的
   目录 —— tmp/feedback-2026-12-18/media/sha256_ae8da82411cf3a7166948a3954ca3af1f28288179f36cc5e8ce9bcbc416de39a.jpg
   （1125×2436、339124B，就是用户贴进会话的那张【原图】）加同目录的 session.v4.jsonl。
   旧实现判的是「两根之内 + 扩展名认识 = 一行资产」，于是那张原图就这样出现在 ComfyUI 资产托盘里：
   这是 ⑥「有的原图返回到了资产托盘」目前唯一被实测证实的托盘侧通道（产物链那条候选见
   docs/0.9.7-feedback-recon.md §6，0.9.7 t3 已用交付出口白名单收口）。
   插件自己往这两根里写文件时，落点只有一种形状（SPEC-assets.md §1「新生成（未保存）落盘：
     <BUNDLE_DIR>/tmp/<sessionId>/<kind>/<basename>」）：<root>/<sessionId>/<落点目录>/<文件>，
     落点目录只有这几类：
       · 七个 kind 目录 image / edit / inpaint / outpaint / tts / video / upscale —— lib/runtime.js 的
          `const outDir = join(TMP_ROOT, sessionIdOf(exec), kind);`（kind 就是 lib/workflows.js 里
          KIND_TOOL_NAME 的七个键。0.9.9 需求② 新增 upscale：高清放大的成片落 tmp/<sid>/upscale/，
          不在这个白名单里它就会从「ComfyUI 资产」托盘与回合尾画廊上悄悄消失 —— 0.9.7 反馈⑥ F1 那关）。
        · 保存副本的落点目录按【扩展名】算，不是按 kind：lib/routes/assets.js 的
          `const kind = ASSET_KIND_BY_EXT.get(extname(abs).toLowerCase()) ?? "image";` +
          `const destDir = join(sessionsRoot, sessionId, kind);` ⇒ 会话那一侧多的是
          image / audio / video 三个目录（tts 的 mp3 保存后就落在 sessions/<sid>/audio/ 里）。
          三个扩展名 kind 也必须在白名单里，否则「保存过的音频/视频」会从托盘上消失。
       · outpaint-debug —— 0.9.1 需求② 的出图步骤探针（lib/runtime.js 的 OUTPAINT_DEBUG_SUBDIR），
         它按契约就该出现在侧边栏与回合尾画廊（docs/0.9.3-t9-tool-schema.md 的 debug 明细），所以必须留在白名单里。
       · thumb —— 0.8.0 契约② 的显示副本目录：walkAssetFiles 已经整枝剪掉它，列在这里只让判据自洽。
     别人的文件认不出这种形状 ⇒ 既不成行，也不进「保存 / 删除」那张列表（面板只对列表里的行开按钮）。 */
export const ASSET_LANDING_SUBDIRS = Object.freeze([
	"image", "edit", "inpaint", "outpaint", "tts", "video",
	"upscale", // 0.9.9 需求②：comfy_upscale 的落点目录（见上方 kind 目录那条）
	"audio",
	"outpaint-debug", THUMB_DIR_NAME,
]);

const ASSET_LANDING_SET = new Set(ASSET_LANDING_SUBDIRS);

/** abs 是不是插件在 rootDir 里按自己的落点约定写下的文件（形状见 ASSET_LANDING_SUBDIRS 上方注释）。
    根下的裸文件（<tmp>/x.png：0.9.6 之前 outDir 时代的遗留、或谁随手丢的一张图）同样不算 ——
    插件的落点最浅也是 <sessionId>/<kind>/<file> 两段。 */
export function pluginLandingFile(rootDir, abs) {
	const rel = relative(rootDir, abs);
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;
	const segments = rel.split(/[\\/]+/).filter((segment) => segment !== "" && segment !== ".");
	if (segments.length < 2) return false;
	return ASSET_LANDING_SET.has(segments[segments.length - 2].toLowerCase());
}

/** 托盘列表唯一该用的遍历：在 walkAssetFiles 的扫盘结果上再过一道落点闸（0.9.7 ⑥ F1）。
    walkAssetFiles 本体一个字没动 —— 孤儿副本回收（sweepOrphanThumbs）、取证探针和既有测试仍吃它，
    「两根之内」的 isManaged 也仍是【只读】那两扇门（raw / reveal）的门；会改盘的两条（save / delete）
    已经上同一把落点尺子（只读的要不要一起收口，留给下一轮明改，见任务报告）。 */
export function* walkPluginAssets(dir) {
	for (const abs of walkAssetFiles(dir)) {
		if (pluginLandingFile(dir, abs)) yield abs;
	}
}


/**
 * One row of `GET /comfyui/assets`: kind comes from the extension (anything else is
 * skipped, per SPEC), `saved` says whether it already lives under sessions/, and the
 * width/height probe is best-effort (an unreadable header just omits them).
 */
export function assetRow(abs, saved, sessionId) {
	const kind = ASSET_KIND_BY_EXT.get(extname(abs).toLowerCase());
	if (kind === undefined) return undefined;
	let stat;
	try {
		stat = statSync(abs);
	} catch {
		return undefined;
	}
	const row = {
		path: abs,
		name: basename(abs),
		kind,
		size: stat.size,
		mtime: Math.round(stat.mtimeMs),
		sessionId,
		saved,
	};
	if (kind === "image") {
		try {
			const dims = readImageDimsHead(abs);
			if (dims !== null && dims !== undefined) {
				row.width = dims.width;
				row.height = dims.height;
			}
		} catch {
			/* no readable header → the panel renders the card without a ratio */
		}
	}
	return row;
}


/**
 * `Range: bytes=a-b | a- | -N`, one interval only (SPEC-assets.md §11.3): clipped to the
 * file, `"unsatisfiable"` for what cannot be served (the caller answers 416), and
 * `undefined` when no usable Range arrived (plain 200).
 */
export function parseByteRange(header, size) {
	if (typeof header !== "string" || header.trim() === "") return undefined;
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (match === null || (match[1] === "" && match[2] === "")) return undefined;
	if (match[1] === "") {
		const tail = Number(match[2]);
		if (!Number.isFinite(tail) || tail <= 0 || size === 0) return "unsatisfiable";
		return { start: Math.max(0, size - tail), end: size - 1 };
	}
	const start = Number(match[1]);
	if (!Number.isFinite(start) || start >= size) return "unsatisfiable";
	const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
	return start > end ? "unsatisfiable" : { start, end };
}
