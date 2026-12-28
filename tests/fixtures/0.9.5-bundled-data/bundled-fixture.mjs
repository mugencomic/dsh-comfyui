/**
 * 0.9.5 #t21：随包默认数据面的【冻结夹具】。
 *
 * 为什么存在：这批老套件直接把「工作区活 store/ + 根 settings.json + github-export/presets」当事实读，
 * 而那三样是【运行副本 / 导出镜像】——用户在 ComfyUI 面板里改一次条目名，套件就红，红的却不是插件行为
 * （0.9.5 全量回归里那 7 枚环境红的根因，见 tmp/0.9.5-regression/NOTES.md §3）。夹具把「出厂应该长这样」
 * 冻结在 tests/ 下，套件从此只读夹具：不读工作区 store/、不读根 settings.json、不读 github-export/，
 * 不依赖 git、网络、也不碰宿主 ~/.dsh 与 bundle 数据面。
 *
 * 夹具内容 = 提交 1692ce2 里的 store/（15 枚）+ 仓库根 settings.json + github-export/presets/skills（8 枚：
 * 1692ce2 的 7 枚 + 后补的 inpaint/minimax-h3.md 预设），
 * 逐字复制，未加工。下面 FIXTURE_MANIFEST 是它的字节清单（bytes + sha256 前 12 位）：夹具本体被钉住，
 * 谁改了夹具，所有用它的套件都会点名哪一枚变了。真要跟着出厂条目走时，请【刷新夹具 + 更新这份清单】，
 * 而不是把断言削平。
 *
 * 只读约定：本模块不写任何盘。要在夹具上试写动的场景（导入/回写），请先 copyFixtureStore() 到 mkdtemp，
 * 别拿夹具目录当工作区。
 */
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";

/** 夹具根（本文件所在目录）。 */
export const FIXTURE_DIR = import.meta.dirname;
/** 随包 store/ 的夹具副本（index.json + skills/ + workflows/）。 */
export const FIXTURE_STORE_DIR = join(FIXTURE_DIR, "store");
/** 随包 settings.json 所在目录（createSettingsStore 收的就是这一层）。 */
export const FIXTURE_SETTINGS_DIR = FIXTURE_DIR;
/** 预设根：让 join(这里, "presets", "skills", …) 直接成立，与镜像布局同形。 */
export const FIXTURE_PRESET_ROOT = FIXTURE_DIR;

/** 冻结清单：rel → 字节数 + sha256 前 12 位（大写）。 */
export const FIXTURE_MANIFEST = {
	"presets/skills/edit/minimax-h3.md": { bytes: 2890, sha12: "FAD39884F6FF" },
	"presets/skills/edit/qwen.md": { bytes: 2913, sha12: "56436BED8A71" },
	"presets/skills/image/krea2.md": { bytes: 2979, sha12: "DDCDED1DF70A" },
	"presets/skills/image/minimax-h3.md": { bytes: 2975, sha12: "F4560687BE4B" },
	"presets/skills/image/qwen.md": { bytes: 11285, sha12: "C3D7B1DDA9E1" },
	"presets/skills/inpaint/minimax-h3.md": { bytes: 2570, sha12: "0DE089C8AC0A" },
	"presets/skills/tts/index-tts.md": { bytes: 3665, sha12: "C763815D2032" },
	"presets/skills/video/minimax-h3.md": { bytes: 3068, sha12: "7164EAAEEA9B" },
	"settings.json": { bytes: 340, sha12: "33855FA916A1" },
	"store/index.json": { bytes: 14133, sha12: "B4FFCA3A1CE2" },
	"store/skills/edit/image_minimax_h3_image_edit.md": { bytes: 17420, sha12: "A56E93BBC7DD" },
	"store/skills/image/image_minimax_h3_image_t2i.md": { bytes: 15646, sha12: "A87642A5D669" },
	"store/skills/image/qwen2.1.md": { bytes: 11474, sha12: "99ABE9D2E6E5" },
	"store/skills/tts/index2.5-TTS.md": { bytes: 7593, sha12: "FF0A4B0D7C43" },
	"store/skills/video/minimax-h3-video.md": { bytes: 42512, sha12: "0AD40F32FA2F" },
	"store/workflows/edit/image_minimax_h3_image_edit.json": { bytes: 45197, sha12: "D959FA6DBD33" },
	"store/workflows/edit/qwen2.1-edit.json": { bytes: 15872, sha12: "5B040EE94ED7" },
	"store/workflows/edit/qwen21-edit4slot.json": { bytes: 4264, sha12: "2D7BAD15ED7C" },
	"store/workflows/image/image_minimax_h3_image_t2i.json": { bytes: 24469, sha12: "A4BE83916DEA" },
	"store/workflows/image/krea2-t2i.json": { bytes: 2539, sha12: "ACD4C7565992" },
	"store/workflows/image/qwen2.1.json": { bytes: 15924, sha12: "4D104CA66658" },
	"store/workflows/outpaint/Qwen-2.1.json": { bytes: 9885, sha12: "B49C00D0EF6E" },
	"store/workflows/tts/index2.5-TTS.json": { bytes: 2376, sha12: "E1664B051B4F" },
	"store/workflows/video/minimax-h3-video.json": { bytes: 15273, sha12: "6A6B4B8F1752" },
};

const sha12 = (buf) => createHash("sha256").update(buf).digest("hex").slice(0, 12).toUpperCase();

/** 夹具目录里的全部文件（POSIX 风格相对路径）。 */
export function fixtureFiles() {
	const walk = (dir) => readdirSync(dir).flatMap((name) => {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) return walk(p);
		return [relative(FIXTURE_DIR, p).split("\\").join("/")];
	});
	return walk(FIXTURE_DIR).filter((rel) => rel !== "bundled-fixture.mjs").sort();
}

/**
 * 夹具自检：清单里每一枚都要在盘上、字节数与 sha12 逐一对上；盘上多出来的文件也要点名。
 * 返回 { ok, problems, files, bytes }。调用方把它变成一枚断言，别只 console。
 */
export function fixtureSelfCheck() {
	const problems = [];
	const onDisk = fixtureFiles();
	const pinned = Object.keys(FIXTURE_MANIFEST).sort();
	for (const rel of pinned) {
		if (!onDisk.includes(rel)) {
			problems.push(`夹具缺文件：${rel}`);
			continue;
		}
		const buf = readFileSync(join(FIXTURE_DIR, rel));
		const want = FIXTURE_MANIFEST[rel];
		if (buf.length !== want.bytes) problems.push(`夹具字节变了：${rel} 现 ${buf.length}，清单 ${want.bytes}`);
		const got = sha12(buf);
		if (got !== want.sha12) problems.push(`夹具内容变了：${rel} sha256-12 现 ${got}，清单 ${want.sha12}`);
	}
	for (const rel of onDisk) {
		if (!pinned.includes(rel)) problems.push(`夹具多出未登记文件：${rel}`);
	}
	return {
		ok: problems.length === 0,
		problems,
		files: onDisk.length,
		bytes: onDisk.reduce((sum, rel) => sum + statSync(join(FIXTURE_DIR, rel)).size, 0),
	};
}

/**
 * 漂移提示（纯信息，不算断言也不算红）：把工作区那份【活】store/index.json + 根 settings.json 与夹具比一下，
 * 不一致就回一句话，提醒「你看到的是运行副本被改过，不是出厂面变了」。不写盘、不改任何东西。
 */
export function fixtureLiveDriftNote(repoRoot) {
	const notes = [];
	for (const rel of ["store/index.json", "settings.json"]) {
		const livePath = join(repoRoot, rel);
		let live;
		try {
			live = readFileSync(livePath);
		} catch {
			notes.push(`${rel}：工作区这份读不到（夹具不受影响）`);
			continue;
		}
		const want = FIXTURE_MANIFEST[rel];
		if (want && sha12(live) !== want.sha12) {
			notes.push(`${rel}：工作区那份与出厂夹具不同（运行副本被改过，套件按夹具判定）`);
		}
	}
	return notes;
}

/** 把夹具 store/ 整棵复制到目标目录（要试写的场景用它，之后随 mkdtemp 一起丢）。 */
export function copyFixtureStore(destStoreDir) {
	const copyInto = (srcDir, destDir) => {
		mkdirSync(destDir, { recursive: true });
		for (const name of readdirSync(srcDir)) {
			const src = join(srcDir, name);
			const dest = join(destDir, name);
			if (statSync(src).isDirectory()) copyInto(src, dest);
			else copyFileSync(src, dest);
		}
	};
	copyInto(FIXTURE_STORE_DIR, destStoreDir);
	return destStoreDir;
}

/** 把夹具 settings.json 复制到某个目录（createSettingsStore 需要它那一层）。 */
export function copyFixtureSettings(destDir) {
	mkdirSync(destDir, { recursive: true });
	copyFileSync(join(FIXTURE_DIR, "settings.json"), join(destDir, "settings.json"));
	return join(destDir, "settings.json");
}
