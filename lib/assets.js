import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readImageDims, readImageDimsHead } from "./pixels.js";
import { legacyAssetRootDirs, resolveAssetRoots } from "./asset-roots.js";

/* The plugin's own asset store: on-disk layout (tmp root + sessions root), path
   containment, session id sanitising and listing helpers (SPEC-assets.md §1 / §5). */

/* the plugin bundle root: index.js sits one level above lib/.
   Exported because routes outside lib/ need the same anchor — e.g.
   lib/routes/card-art.js serves <bundle>/cards/<family>.webp, and a second
   hand-rolled dirname(import.meta.url) chain would drift the moment the
   bundle layout moves. */
export const BUNDLE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

/* ---- 1.0.0 长期目标 M1：三根的家从包里搬到数据目录（docs/1.0.0-longterm-design.md §3.1）----
   0.9.11 之前这三枚常量是 join(BUNDLE_DIR, "tmp"|"sessions"|"preview")：插件升级会整目录替换包，
   收进托盘的原图、保存过的副本、可拖显示副本因此随升级蒸发 ⇒ 「原图交给模型」的前置条件（原件还在盘上）
   根本不成立。现在它们取自 lib/asset-roots.js 的同一份解析（数据目录下的 assets/v1/），
   同名导出一个字不动 ⇒ index.js:39/:115 与七个路由文件不需要搬家，语义只是换了爹。
   解析在 import 期完成（拿不到 ctx ⇒ 走 lib/data-dir.js 的 env→DSH_HOME→~/.dsh 三档，
   与 0.9.5 #19 那次「先手锁死」同一条口径：apply() 里发现与宿主 shellEnv.dshHome 不一致只点名、不换根，
   半路换根等于造出第二套生命周期）。资产根落在包内时 roots.fallback === true，状态出口与告警要点名。 */
export const ASSET_ROOTS = resolveAssetRoots({ bundleDir: BUNDLE_DIR });

/** 当前资产三根（tmp/sessions/preview + legacy 三根）的唯一读出口；写路径都该从这里取。 */
export function assetRoots() {
	return ASSET_ROOTS;
}

export const TMP_ROOT = ASSET_ROOTS.tmpRoot;

export const SESSIONS_ROOT = ASSET_ROOTS.sessionsRoot;

/* ---- 1.0.0 T24 需求3：旧根（包内）里那两根要【看得见】------------------------------------
   上面 M1 那次搬家只把【持久根】sessions 搬进数据目录，旧 scratch 根只做原地清扫 ⇒
   「升级前生成、没被搬走、也没被清扫」的那些从此在托盘里隐形（0.9.7 #8/#9 那一轮的同一课：
   隐形不是收口，用户既看不见也删不掉）。这两枚导出只是把旧根【指出来给列表用】：
     · 只读：会改盘的两条（save / delete）仍只认上面两根（routes/assets.js 的 landingRootOf 一字未动），
       旧的这一行在面板里没有「保存到会话 / 删除」，只有「定位 / 送出引用」；
     · 只读也够用：raw / reveal / resolve 走 isManaged（lib/assets.js 的 MANAGED_ROOT_DIRS 早就含旧根，
       见上面那枚常量），所以旧行能取图、能在文件系统里打开、能被 M4 认成 landing=legacy；
     · 尺子仍只有一份：这里不自己拼路径，取自同一份 ASSET_ROOTS.legacy（lib/asset-roots.js）。 */
export const LEGACY_TMP_ROOT = typeof ASSET_ROOTS.legacy?.tmpRoot === "string" ? ASSET_ROOTS.legacy.tmpRoot : null;

export const LEGACY_SESSIONS_ROOT = typeof ASSET_ROOTS.legacy?.sessionsRoot === "string" ? ASSET_ROOTS.legacy.sessionsRoot : null;

/* 0.7.1 需求⑤（design §3.3(a) / §3.4）：超过宿主 read_image 字节上限的图像产物，
   由插件用 ComfyUI 自己缩一张「只读预览」放这里，让模型还能 read_image 看清内容。
   它必须是 tmp/sessions 的【兄弟】目录而不是里面的子目录：托盘行（GET /comfyui/assets
   只走 TMP_ROOT/SESSIONS_ROOT 两根）与资产根判据 isManaged 都只认那两根，所以预览件
   既不进托盘、也不进会话，只是给工具结果里的一个路径用。载入时和 tmp 同族清空。 */
export const PREVIEW_ROOT = ASSET_ROOTS.previewRoot;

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


/* 1.0.0 M1：isManaged 认【新两根 ∪ 旧两根】。旧根留着是有意的只读回退 —— 老会话收据、老回执里的
   绝对路径（0.9.11 之前落盘的 <包>/tmp/<sid>/… 与 <包>/sessions/…）仍要能被 raw / reveal / resolve 读到；
   会改盘的两扇门（save / delete）不吃这一份，它们按 landingRootOf 只认新根 + 落点闸 ⇒ 写旧根一律 NOT_LANDING。
   preview 仍旧不在这里（0.7.1 需求⑤ 的裁定：预览不是资产，present 守卫要靠 isPreviewPath 单独判）。 */
const MANAGED_ROOT_DIRS = [TMP_ROOT, SESSIONS_ROOT, ...legacyAssetRootDirs(ASSET_ROOTS)].filter((dir) => typeof dir === "string" && dir !== "");

export function isManaged(abs) {
	const target = resolve(abs);
	for (const dir of MANAGED_ROOT_DIRS) {
		if (insideRoot(dir, target)) return true;
	}
	return false;
}

/** abs 落在【新根】里吗（会改盘的写门只认这一份；旧根只读回退不算可写落点）。 */
export function isWritableManaged(abs) {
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
        · input —— 1.0.0 长期目标 M3 的「收下」落点：用户经托盘（拖 / 选 / 粘贴）交给插件的【输入】原图，
           原字节写进 sessions/<sessionId>/input/<name>，旁边一份 <name>.meta.json 记 sha / 尺寸 / 来源。
           它不是产物，所以另起一个目录；但它是原图 ⇒ 必须待在【持久根】里，升级与清扫都不能动它。
      别人的文件认不出这种形状 ⇒ 既不成行，也不进「保存 / 删除」那张列表（面板只对列表里的行开按钮）。 */
/* 1.0.0 t24 需求4：落点约定（下面 ASSET_LANDING_SUBDIRS 上方那段）里只有 `input` 这一格是「人交进来的东西」——
   七枚 kind 是产物、audio 是保存副本、outpaint-debug 是探针、thumb 是显示副本。
   「我上传的」这个筛选判据必须有【单一来源】，所以这里给出常量与判据（assetUploadLandingOf 在 walkPluginAssets
   之后），客户端只消费路由打的 upload 标记，绝不自己再判一遍落点形状。
   声明必须在 ASSET_LANDING_SUBDIRS【之前】：那边要引用它，ESM 的 const 有 TDZ，放后面模块初始化就炸。 */
export const ASSET_UPLOAD_SUBDIR = "input";

export const ASSET_LANDING_SUBDIRS = Object.freeze([
	"image", "edit", "inpaint", "outpaint", "tts", "video",
	"upscale", // 0.9.9 需求②：comfy_upscale 的落点目录（见上方 kind 目录那条）
	"audio",
	"outpaint-debug", THUMB_DIR_NAME,
	ASSET_UPLOAD_SUBDIR, // 1.0.0 M3：托盘「收下」的输入原图，落点名 = "input"（docs/1.0.0-longterm-design.md §3.3）
]);

const ASSET_LANDING_SET = new Set(ASSET_LANDING_SUBDIRS);

/** abs 是不是插件在 rootDir 里按自己的落点约定写下的文件（形状见 ASSET_LANDING_SUBDIRS 上方注释）。
    根下的裸文件（<tmp>/x.png：0.9.6 之前 outDir 时代的遗留、或谁随手丢的一张图）同样不算 ——
    插件的落点最浅也是 <sessionId>/<kind>/<file> 三段。
    1.0.0（0.9.7 未决项 #8 = RESIDUAL-1 的落点形状那一半）：把「至少两段」收成【恰好三段】。
    旧写法只认「倒数第二段在落点集里」，于是【根下直接一个落点名】也能过闸 —— 本机实测的漏网样本
    <tmp>/inpaint/x.png（两段：rel = inpaint/x.png，segments[0]="inpaint" ∈ 落点集）当时被判成合法落点，
    它还顺带满足 0.9.7 的「save/delete 各一道闸」。插件真正的落点永远是 <sessionId>/<kind>/<file> 三段，
    所以收成三段既不杀任何真产物（0.9.7 套件 §2/§3 的桩样本全是三段），又把这条捷径堵死。
    仍【不】按 sessionId 形状过滤：0.9.7 特意用 sid / sidA / sidB 这种假名，判据是形状而不是名字（lib/assets.js:74-76 那条注释）。 */
export function pluginLandingFile(rootDir, abs) {
	const rel = relative(rootDir, abs);
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;
	const segments = rel.split(/[\\/]+/).filter((segment) => segment !== "" && segment !== ".");
	if (segments.length !== 3) return false;
	return ASSET_LANDING_SET.has(segments[segments.length - 2].toLowerCase());
}

/** 托盘列表唯一该用的遍历：在 walkAssetFiles 的扫盘结果上再过一道落点闸（0.9.7 ⑥ F1）。
    walkAssetFiles 本体一个字没动 —— 孤儿副本回收（sweepOrphanThumbs）、取证探针和既有测试仍吃它，
    「两根之内」的 isManaged 也仍是【只读】那两扇门（raw / reveal）的门；会改盘的两条（save / delete）
    已经上同一把落点尺子（只读的要不要一起收口，留给下一轮明改，见任务报告）。
    第二个参数 rootDir 是【落点尺子的原点】，默认等于遍历起点。为什么必须能分开给：
    scope=session 那条路把遍历起点下移到 `<root>/<sessionId>`（只为少扫别的会话），
    这时相对路径只剩 `<kind>/<file>` 两段 —— 1.0.0 把尺子收成「恰好三段」之后，
    若仍拿遍历起点当原点，session 作用域的列表会整片空掉（0.9.7 套件 §2 实测到的正是这条）。
    所以：扫哪儿是哪儿，判形状永远按根。 */
export function* walkPluginAssets(dir, rootDir = dir) {
	for (const abs of walkAssetFiles(dir)) {
		if (pluginLandingFile(rootDir, abs)) yield abs;
	}
}

/* 1.0.0 t24 需求4：托盘要能筛「我上传的」，判据必须有【单一来源】，客户端不许自己再判一遍。
   常量与声明位置见上面 ASSET_LANDING_SUBDIRS 之前（ESM 的 const 有 TDZ，那边要引用它）。
   「上传」= 落在 <会话>/input/<文件> 上，别的一律不算。 */
/** abs 在 rootDir 这一代资产根里是不是【用户上传】的那一份（托盘「上传资产」那条路）。
    尺子与 pluginLandingFile 同一把：恰好三段 + 倒数第二段是 ASSET_UPLOAD_SUBDIR。
    两段（根下直接一个 `input/<文件>`）不是合法落点 ⇒ 也不算上传（0.9.7 ⑧ 堵掉的那条捷径）。
    @param {string} rootDir 落点尺子的原点（资产根，不是遍历起点——scope=session 时起点会下移，别拿它当根）
    @param {string} abs 文件绝对路径
    @returns {boolean} */
export function assetUploadLandingOf(rootDir, abs) {
	const rel = relative(rootDir, abs);
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;
	const segments = rel.split(/[\\/]+/).filter((segment) => segment !== "" && segment !== ".");
	if (segments.length !== 3) return false;
	return segments[segments.length - 2].toLowerCase() === ASSET_UPLOAD_SUBDIR;
}

/* ---- 1.0.0（0.9.7 未决项 #9 = RESIDUAL-2 的收口）：托盘之外的「外来文件可见性」------------
   0.9.7 F1 把托盘列表收成「只列插件自己写过的东西」，代价是【别人塞进两根里的文件变成隐形】：
   本机实测的那批（tmp/feedback-2026-12-18/media/sha256_ae8da824….jpg + session.v4.jsonl）从此
   既不在托盘、也没有任何地方告诉用户「插件的根里有你不是自己写下的东西」。隐形不是收口：
   用户无法判断磁盘占用、也删不掉它（delete 的落点闸同样拦它）。
   这条只读遍历就是那只眼睛：根内【长得图像但落点形状不对】的文件（扩展名在 ASSET_KIND_BY_EXT 里、
   却没落在 <sid>/<kind>/ 下）逐个列出来，配一条只读路由 GET /comfyui/assets/strays，
   面板把它放在托盘下方的「非本插件文件」区，只给路径 + 字节 + 「在文件系统里打开」，
   绝不给「保存进会话 / 删除 / 送进模型」——那三件事仍只认落点闸。
   扫盘本体仍不复制一份（复用 walkAssetFiles：深度帽与 thumb 整枝剪枝一字未动），
   路由侧也不直连裸扫盘（0.9.7 套件钉住 routes/assets.js 里 walkAssetFiles( 计数为 0）。 */
export const ASSET_STRAYS_MAX = 200;

/** 只读：rootDir 内「扩展名认识但落点形状不对」的文件（相对 rootDir 的绝对路径）。
    落点正确的、扩展名不认识的（.jsonl / .latent / sidecar .meta.json / 日志）都不列 ——
    前者是托盘自己的行，后者本来就不是资产，列出来只是噪音。 */
export function* walkStrayAssetFiles(dir) {
	for (const abs of walkAssetFiles(dir)) {
		if (pluginLandingFile(dir, abs)) continue;
		if (ASSET_KIND_BY_EXT.has(extname(abs).toLowerCase()) === false) continue;
		yield abs;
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

/* ---- 1.0.0 长期目标 M3/M4：收下（ingest）与解析（resolve）共用的服务端原语 ----------------
   docs/1.0.0-longterm-design.md §3.2 / §3.4 / §3.5。这一节只放【纯逻辑 + 落盘小件】：
   HTTP 形状在 lib/routes/assets.js，客户端只在托盘里点它。三条纪律贯穿下面全部代码：
     · 原图原字节：写进去的字节 = 用户交给插件的字节，永不过宿主 normalizationPolicy（4,194,304 px /
       8192 长边 / 4 MiB，dsh-attachment-local/src/index.ts:56/:58/:60），插件也不自己缩；
     · 失败不猜：认不出的名字、落不下的路径、找不到的引用 ⇒ 一律返回带 reason 的失败，让回执点名，
       绝不替用户猜一个「大概是那张」的路径（0.9.11 的 never-guess 口径）；
     · sidecar 只增不改盘：`.meta.json` 不在 ASSET_KIND_BY_EXT ⇒ 它不成托盘行（assetRow 的
       undefined 分支），也不是第二份索引（§3.2：不引入数据库、不引入第二份索引文件）。 */

/** sidecar 的名字就定死这一种：`<原文件名>.meta.json`（同目录）。 */
export const ASSET_META_SIDECAR_SUFFIX = ".meta.json";
export const ASSET_META_VERSION = 1;
/* 收下（ingest）的字节帽分两档，且只有【一个真源】：
     · INGEST_MAX_FILE_BYTES：原图字节的帽 —— 32 MiB。为什么比出图那条 ASSET_BODY_BYTES（64 KB，那是 JSON 请求体）
       大得多、也比宿主的 normalizedImageMaxBytes（4 MiB）宽：托盘收的是【用户主动交出来的输入原件】，
       4K PNG 就 8-20 MiB，按宿主那档会把 4K 直接挡在门外 —— 那正是长期目标要消灭的事。
     · INGEST_BODY_BYTES：HTTP 请求体的帽（base64 会膨胀 4/3，再加 JSON 与 data: 前缀的余量），
       只从上面那档推出来，不另写一个裸数字（两档各写一份 = 迟早对不上）。 */
export const INGEST_MAX_FILE_BYTES = 32 * 1024 * 1024;
export const INGEST_BODY_BYTES = Math.ceil((INGEST_MAX_FILE_BYTES * 4) / 3) + 8192;
export const INGEST_NAME_MAX_CHARS = 120;
export const INGEST_COLLISION_SCAN_MAX = 50;
/** 「收下」只收图像族：非图像的输入文件走宿主自己的文件通道（0.9.11 起插件不冒充那条）。 */
export const INGEST_ALLOWED_KINDS = Object.freeze(["image"]);

/** 内容身份：整份字节的 sha256（小写 hex）。ingest 时字节已在内存，不必再读盘。 */
export function assetFingerprint(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

/** 从字节认图像格式（返回 ASSET_KIND_BY_EXT 里的扩展名，认不出 ⇒ null）。
    为什么需要它：托盘传上来的 name 是用户文件的名字，`.jpg` 里装着 PNG 字节是截图工具的家常便饭 ——
    落盘文件名与字节不符，ComfyUI 的 LoadImage 与插件的 mime 都会读错。所以 ingest 先认字节，
    名字与字节不符时按【字节】改扩展名，并在回执里点名（改的是外壳，不改一个像素）。
    这几条签名与 lib/pixels.js:readImageDims 用的是同一族判据（那边算宽高，这边认格式）。 */
export function sniffImageExt(bytes) {
	if (bytes === null || bytes === undefined) return null;
	const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
	if (buf.length < 12) return null;
	if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return ".png";
	if (buf.toString("latin1", 0, 4) === "GIF8") return ".gif";
	if (buf[0] === 0x42 && buf[1] === 0x4d) return ".bmp";
	if (buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return ".webp";
	if (buf[0] === 0xff && buf[1] === 0xd8) return ".jpg";
	return null;
}

export function assetMetaSidecarPathFor(abs) {
	return join(dirname(abs), `${basename(abs)}${ASSET_META_SIDECAR_SUFFIX}`);
}

/** 读一份 sidecar；读不到 / 不是对象 ⇒ null（调用方据此显示「无元数据」而不是猜）。 */
export function readAssetMetaSidecar(abs) {
	let parsed;
	try {
		parsed = JSON.parse(readFileSync(assetMetaSidecarPathFor(abs), "utf8"));
	} catch {
		return null;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	return parsed;
}

/** 写一份 sidecar；全程不抛（写失败只让回执少一份身份，绝不把已经落盘的原图判死）。 */
export function writeAssetMetaSidecar(abs, meta) {
	const sidecar = assetMetaSidecarPathFor(abs);
	try {
		mkdirSync(dirname(sidecar), { recursive: true });
		writeFileSync(sidecar, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
		return { ok: true, path: sidecar };
	} catch (error) {
		return { ok: false, path: sidecar, error: error instanceof Error ? error.message : String(error) };
	}
}

/** sidecar 载荷（§3.2 那张表）。frames 取不到就 null —— GIF 有几帧不在本机解析器能力内，不猜。 */
export function assetSidecarPayloadOf(bytes, options = {}) {
	const sessionId = typeof options.sessionId === "string" ? options.sessionId : null;
	let dims = null;
	try {
		dims = readImageDims(bytes);
	} catch {
		dims = null;
	}
	return {
		v: ASSET_META_VERSION,
		sha256: assetFingerprint(bytes),
		bytes: bytes.length,
		mime: ASSET_MIME_BY_EXT.get(extname(options.name ?? "").toLowerCase()) ?? null,
		width: dims && Number.isFinite(dims.width) ? dims.width : null,
		height: dims && Number.isFinite(dims.height) ? dims.height : null,
		frames: null,
		origin: typeof options.origin === "string" ? options.origin : "tray-ingest",
		sessionId,
		ingestAt: new Date().toISOString(),
		sourceName: typeof options.sourceName === "string" && options.sourceName !== "" ? options.sourceName : null,
		note: "插件收下的原图：字节与磁盘上的这份完全一致；聊天附件走宿主归一化（显示副本），两者互不影响。",
	};
}

/* 名字消毒：只保留 basename，路径分隔符 / 控制字符 / shell 里的怪字符换成 "_"，限长，
   扩展名必须在白名单里且属于图像族。理由同 0.9.6 #2 的 sessionId 收口：托盘会把这个名字
   拼进落点路径，也会当成引用文本交给模型 —— 一条 `../../x.png` 或 `a.png; rm` 都不该活下来。 */
const INGEST_NAME_UNSAFE = /[^A-Za-z0-9._\u0080-\uFFFF -]/g;

export function sanitizeIngestAssetName(name) {
	if (typeof name !== "string") return { ok: false, reason: "empty" };
	// 先剥掉一切路径前缀（Windows/POSIX 都认最后一段），再消毒。
	const tail = name.replace(/\\/g, "/").split("/").pop() ?? "";
	const cleaned = tail.replace(/[\u0000-\u001f\u007f]/g, "_").replace(INGEST_NAME_UNSAFE, "_").replace(/^\.+/, "").trim();
	if (cleaned === "") return { ok: false, reason: "empty" };
	const ext = extname(cleaned).toLowerCase();
	if (ext === "" || ASSET_KIND_BY_EXT.has(ext) === false) return { ok: false, reason: "ext-unknown", name: cleaned };
	const kind = ASSET_KIND_BY_EXT.get(ext);
	if (INGEST_ALLOWED_KINDS.includes(kind) === false) return { ok: false, reason: "kind", kind, name: cleaned };
	const stem = cleaned.slice(0, cleaned.length - ext.length);
	if (stem === "") return { ok: false, reason: "empty", name: cleaned };
	const clipped = stem.length > INGEST_NAME_MAX_CHARS ? `${stem.slice(0, INGEST_NAME_MAX_CHARS)}${ext}` : cleaned;
	return { ok: true, name: clipped, ext, kind };
}

/** 收下（ingest）的落点：sessionsRoot/<sid>/input/<name>（持久根，清扫不碰）。
    撞名就按 house 惯例加 -1/-2…（与保存副本 savedSessionSibling 的扫描同一族），扫不完就失败。 */
export function inputLandingPathFor(sessionsRoot, sessionId, name, options = {}) {
	if (typeof sessionsRoot !== "string" || sessionsRoot === "") return { ok: false, reason: "root" };
	if (validSessionId(sessionId) === false) return { ok: false, reason: "sessionId" };
	const sane = sanitizeIngestAssetName(name);
	if (sane.ok === false) return sane;
	const dir = join(sessionsRoot, sessionId, "input");
	const ext = extname(sane.name);
	const stem = basename(sane.name, ext);
	const scanMax = Number.isFinite(options.scanMax) ? options.scanMax : INGEST_COLLISION_SCAN_MAX;
	const exists = typeof options.exists === "function" ? options.exists : (target) => existsSync(target);
	const exact = join(dir, sane.name);
	if (exists(exact) === false) return { ok: true, path: exact, dir, name: sane.name, ext, kind: sane.kind, collided: false };
	for (let i = 1; i <= scanMax; i += 1) {
		const candidate = join(dir, `${stem}-${i}${ext}`);
		if (exists(candidate) === false) return { ok: true, path: candidate, dir, name: `${stem}-${i}${ext}`, ext, kind: sane.kind, collided: true };
	}
	return { ok: false, reason: "collision", dir, name: sane.name };
}

/** M4-lite 的 `asset:<sha256>` 懒索引：在 sessionsRoot/<sid>/input/ 里按 sidecar 找身份（有界扫描，
    不建第二份索引）。sessionId 给了就只扫那一会话，扫不到再扫全根（有界 ASSET_LIST_MAX 行）。 */
export function findAssetByFingerprint(sessionsRoot, sha, options = {}) {
	if (typeof sessionsRoot !== "string" || sessionsRoot === "") return null;
	if (typeof sha !== "string" || /^[0-9a-f]{16,64}$/i.test(sha) === false) return null;
	const wanted = sha.toLowerCase();
	const sessionId = typeof options.sessionId === "string" && validSessionId(options.sessionId) ? options.sessionId : null;
	const limit = Number.isFinite(options.limit) ? options.limit : ASSET_LIST_MAX;
	const dirs = sessionId !== null ? [join(sessionsRoot, sessionId, "input")] : [];
	if (sessionId === null) {
		try {
			for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
				if (entry.isDirectory() && validSessionId(entry.name)) dirs.push(join(sessionsRoot, entry.name, "input"));
				if (dirs.length >= limit) break;
			}
		} catch {
			return null;
		}
	}
	for (const dir of dirs) {
		let names;
		try {
			names = readdirSync(dir);
		} catch {
			continue;
		}
		for (const name of names) {
			if (name.endsWith(ASSET_META_SIDECAR_SUFFIX) === false) continue;
			const abs = join(dir, name.slice(0, -ASSET_META_SIDECAR_SUFFIX.length));
			const meta = readAssetMetaSidecar(abs);
			if (meta === null || typeof meta.sha256 !== "string") continue;
			if (meta.sha256.toLowerCase() === wanted || meta.sha256.toLowerCase().startsWith(wanted)) return abs;
		}
	}
	return null;
}
