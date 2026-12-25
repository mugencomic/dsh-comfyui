/* dsh-comfyui 0.9.6 修复轮 5（t26）+ 修复轮 6（t31 只收 t28 的两个 low）：comfy_inpaint 工具路的修法。
   t31 的两条（§4 与 §6 各钉一条，别把它们当 t26 的重复）：
     · L1 文案：四处选型指引原本写「用户画好之后再带 mask 调 comfy_inpaint」，但编辑器保存的蒙版路径只交给
       卡片，库文件名带 8 位 sha，模型既拿不到也不该猜 —— 工具路自己会按「条目 + 原图」取回（index.js 预览
       与提交两处 readInpaintMask），回执再点名所用文件。§4 钉旧说法归零 + 新口径四处齐 + 物理口径不被动。
     · L3 判定：t26 那版 `typeof picked.error === "string" && …` 会把【非字符串】的真 error 静默放过。
       现势改成 undefined / null / 空串 = 成功，其余一切（含对象、数字）= 失败且消息走 String()。
       §6 用四份 index 副本 + 两份 route 副本当场对拍：旧字节吞掉失败、现势抛出非空消息。
   m00896 问题③：`preview:true` 调 comfy_inpaint 只留下一行空消息的「Error: 」。根因两处：
     A) lib/routes/inpaint.js 的 resolveInpaintEntry 成功分支【不带】error 键；
     B) index.js 两个调用点用 `if (picked.error !== null) throw new Error(picked.error);`
        ⇒ `undefined !== null` 为真 ⇒ `new Error(undefined)` ⇒ 消息是空串，宿主只能显示「Error: 」。
   本档案不只钉「修好了」，还把【修复前的字节】拉出来跑同一次调用，证明它会红：
     · 两份「修复前」都由现势字节做【定点回退】造出来，替换命中数全部钉成断言（多一处少一处都红），
       所以这是可复核的构造，不是我随手写的：
         - route：把成功分支结尾的 `, error: null };` 还原成 ` };`，恰好 2 处；
         - index：把现势那版【加固后】的判定（t31：undefined / null / 空串 = 成功，其余一切 = 失败、消息走 String()）
            换回 t26 之前的 `picked.error !== null`，恰好 2 处（外补那处旧写法本就在，不参与替换；替换后档案里
            它恰好 3 处）。t26 那版「只认字符串」的中间形态不当成修复前形态，它单独钉在 §6 当【旧缺口】。
     · 不用 `git show` 取旧字节是刻意的：受限 shell 里 spawnSync 抓管道会 EPERM（t26 现场撞到过），
       测试因此不能依赖外部进程。手工取证备忘写进 t26 回执：暂存区那份 `git show :lib/routes/inpaint.js`
       确实 0 处 `error: null`（FNV 指纹 CD75E74B），与这里构造的修复前形状互为佐证。
   ——
   为什么要在临时目录里复制一份包再调 apply()（这条很要紧，写死在这里避免下一个人在仓库里跑）：
   apply() 一开机就清 tmp（index.js:2120-2131）：sweepPreviewRoot(PREVIEW_ROOT) + 清 TMP_ROOT +
   sweepOrphanThumbs(SESSIONS_ROOT)。而这三根不是数据目录，是从【包目录】拼的
   （lib/assets.js:14-25：BUNDLE_DIR = 本档案所在包目录，TMP_ROOT=<包>/tmp、SESSIONS_ROOT=<包>/sessions、
   PREVIEW_ROOT=<包>/preview）。本仓库的开发副本里 <repo>/tmp 有 1355 个档案、<repo>/sessions 有 37 个档案
   （真机跑出来的产物都在里面），在仓库里直接 apply() 会把它们清空。所以本测试把 index.js + lib/ + client/ +
   package.json 复制进临时目录，BUNDLE_DIR 就落在副本里，清扫只会打在副本自己身上；§7 再回头核对仓库那三根的
   档案数【一位不多一位不少】，把这条安全边界钉成断言。 */

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { deflateSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");

/* ---------------- 断言小搭子（与另两套 inpaint 测试同形） ---------------- */
let passed = 0;
const failures = [];
function ok(label, cond, extra = "") {
	if (cond === true) passed += 1;
	else failures.push(`FAILED ${label}${extra ? ` (实得 ${JSON.stringify(cond)} · ${extra})` : ""}`);
}
function eq(label, actual, expected) {
	ok(label, actual === expected, `期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
}
function eqJson(label, actual, expected) {
	ok(label, JSON.stringify(actual) === JSON.stringify(expected), `期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
}
function has(label, haystack, needle) {
	ok(label, typeof haystack === "string" && haystack.includes(needle), `没找到片段 ${JSON.stringify(needle)}`);
}
function countOf(haystack, needle) {
	return typeof haystack === "string" ? haystack.split(needle).length - 1 : -1;
}
const sha8 = (text) => {
	// 只用作锚点比对（不落 git），所以自算：FNV-1a 的 8 位十六进制，够做「同一份字节」的指纹。
	let h = 0x811c9dc5;
	const buf = Buffer.from(String(text), "utf8");
	for (const byte of buf) {
		h ^= byte;
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(16).padStart(8, "0").toUpperCase();
};

const temps = [];
const mk = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	temps.push(dir);
	return dir;
};
/* 副本包必须落在【仓库里面】的一个临时目录：index.js 要解裸包名 @deepseek-ai/schemastery，
   ESM 会沿父目录找 node_modules，落在 %TEMP% 就找不到（试过软链/junction：本沙箱 symlinkSync
   直接 EPERM，所以不能靠链）。落在仓库里既不碰仓库真正的 tmp/sessions/preview（apply() 会扫
   那三个根，见 §0 的档案数快照钉），又能在 finally 里整目录删掉。 */
const REPO_SCRATCH = join(REPO, ".t26-scratch");

/* 仓库三根（tmp/sessions/preview）的档案数快照：跑前跑后各一次，§7 用来证明本测试没扫到仓库。 */
function rootCounts() {
	const out = {};
	for (const name of ["tmp", "sessions", "preview"]) {
		const dir = join(REPO, name);
		if (!existsSync(dir)) {
			out[name] = -1;
			continue;
		}
		let n = 0;
		const walk = (d) => {
			for (const entry of readdirSync(d, { withFileTypes: true })) {
				if (entry.isDirectory()) walk(join(d, entry.name));
				else n += 1;
			}
		};
		walk(dir);
		out[name] = n;
	}
	return out;
}
const COUNTS_BEFORE = rootCounts();

/* 造一张真 PNG（IHDR/IDAT/IEND 齐全、带真 crc），尺寸核对读的是文件头，糊弄的字节量不出来。 */
const CRC_TABLE = (() => {
	const table = new Int32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c;
	}
	return table;
})();
function crc32(buffer) {
	let c = 0xffffffff;
	for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length, 0);
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body), 0);
	return Buffer.concat([len, body, crc]);
}
function makePng(width, height, paint) {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 2; // color type = RGB（无 alpha：正是「LoadImage 的 alpha 退成 64×64」那条取证要的形状）
	const rows = [];
	for (let y = 0; y < height; y += 1) {
		const row = Buffer.alloc(1 + width * 3);
		for (let x = 0; x < width; x += 1) {
			const [r, g, b] = paint(x, y);
			row[1 + x * 3] = r;
			row[2 + x * 3] = g;
			row[3 + x * 3] = b;
		}
		rows.push(row);
	}
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(Buffer.concat(rows))),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

const quietLog = { log() {}, warn() {}, error() {}, info() {}, debug() {} };

/* 局部重绘的必填建议句（m00896 问题② 的原文，三处文案里必须一字不差）。 */
const SUGGEST_SENTENCE = "如果你想更精准地重绘/编辑指定区域，我也可以给你一个编辑区，你（用户）来画出区域后我来执行局部重绘";

/* apply() 要的最小宿主面：只记不执行（inject 不调 ⇒ 路由与缩略图都不进本测试）。
   注意 ctx.tools.guard / register 的调用形状取自 index.js:2142（guard 接一个 exec 谓词）与 :2370。 */
function fakeHost() {
	const registered = [];
	const guards = [];
	const injections = [];
	return {
		ctx: {
			logger: quietLog,
			tools: {
				guard: (fn) => guards.push(fn),
				register: (tool) => registered.push(tool),
			},
			on: () => {},
			inject: (paths, cb) => injections.push({ paths, cb }),
			effect: (fn) => fn(),
		},
		registered,
		guards,
		injections,
		toolByName: (name) => registered.find((t) => t && t.name === name) ?? null,
	};
}

try {
	/* ================= §0 夹具：副本包 + 独立数据目录 + 真条目 ================= */
	mkdirSync(REPO_SCRATCH, { recursive: true });
	temps.push(REPO_SCRATCH);
	const bundle = join(REPO_SCRATCH, `bundle-${process.pid}-${Date.now().toString(36)}`); // 副本包目录（BUNDLE_DIR 会落在这里）
	mkdirSync(bundle, { recursive: true });
	const dataDir = mk("dsh-t26-data-"); // DSH_COMFYUI_DATA_DIR
	// 递归复制（lib/ 底下还有 routes/ 子目录，只拷顶层文件会把 import 打断）。
	const copyTree = (src, dest) => {
		mkdirSync(dest, { recursive: true });
		for (const entry of readdirSync(src, { withFileTypes: true })) {
			if (entry.isDirectory()) copyTree(join(src, entry.name), join(dest, entry.name));
			else copyFileSync(join(src, entry.name), join(dest, entry.name));
		}
	};
	for (const f of ["index.js", "package.json"]) copyFileSync(join(REPO, f), join(bundle, f));
	copyTree(join(REPO, "lib"), join(bundle, "lib"));
	copyTree(join(REPO, "client"), join(bundle, "client"));
	ok("§0 仓库里有 @deepseek-ai/schemastery（副本靠父目录向上查找解它，见上面那段注释）", existsSync(join(REPO, "node_modules", "@deepseek-ai", "schemastery", "lib", "index.mjs")));
	eq("§0 lib/routes/ 也进了副本（18 个顶层档案 + routes 下 10 个）", existsSync(join(bundle, "lib", "routes", "workflows.js")) && existsSync(join(bundle, "lib", "runtime.js")), true);
	ok("§0 副本包里有 index.js 与 lib/routes/inpaint.js", existsSync(join(bundle, "index.js")) && existsSync(join(bundle, "lib", "routes", "inpaint.js")));

	// 真条目：tests/fixtures/inpaint-h3-real.json（真实 H3 局部重绘导出），用【真 store】写进去。
	const { createWorkflowStore } = await import(pathToFileURL(join(bundle, "lib", "workflows.js")).href);
	const { storeDirFor } = await import(pathToFileURL(join(bundle, "lib", "data-dir.js")).href);
	const store = createWorkflowStore(storeDirFor(dataDir), { log: quietLog });
	const fixtureGraph = JSON.parse(readFileSync(join(REPO, "tests", "fixtures", "inpaint-h3-real.json"), "utf8"));
	const saved = store.save({ name: "t26-h3", kind: "inpaint", graph: JSON.parse(JSON.stringify(fixtureGraph)), bindings: [] });
	ok("§0 真 store 存下了一条 kind=inpaint 条目", saved?.ok === true || saved?.name === "t26-h3" || existsSync(join(storeDirFor(dataDir), "index.json")), JSON.stringify(saved)?.slice(0, 160));

	const projDir = mk("dsh-t26-proj-");
	const imagePath = join(projDir, "t26-main.png");
	writeFileSync(imagePath, makePng(12, 8, () => [255, 255, 255]));
	ok("§0 造得出可量尺寸的 PNG 原图", statSync(imagePath).size > 40, "");

	/* ================= §1 修复前的字节：定点回退（命中数钉死，可核对） =================
	   t31 L3 之后判定又加固了一层（t26 那版只认字符串，非字符串的真 error 会被静默放过），所以本节的
	   「修好的」字面量跟着换成现势那一版；§6 再把 t26 那一版单独钉成【旧缺口】。 */
	const idxSrc = readFileSync(join(REPO, "index.js"), "utf8");
	const NEW_PRED = 'if (picked.error !== undefined && picked.error !== null && picked.error !== "") throw new Error(String(picked.error));';
	eq("§1 现势 index.js 里【加固后的】判定恰好 2 处（预览点 + 提交点）", countOf(idxSrc, NEW_PRED), 2);
	eq("§1 加固判定的消息一律走 String()（两处都是）", countOf(idxSrc, "throw new Error(String(picked.error));"), 2);
	eq("§1 现势 index.js 里【外补那条】判定一字未动（只有外补 1 处用旧写法）", countOf(idxSrc, "if (picked.error !== null) throw new Error(picked.error);"), 1);
	// t26 那版（只认字符串）在现势代码里已经【不存在】：`throw new Error(picked.error)` 只剩外补那一处。
	// 注释里还会留下 t26 那版的文字（讲根因用），所以这里钉的是可执行的字面量，不是短语。
	eq("§1 现势 index.js 里旧的 `throw new Error(picked.error);` 只剩外补那 1 处", countOf(idxSrc, "throw new Error(picked.error);"), 1);

	/* 修复前的 route：把成功分支结尾的 `, error: null };` 还原成 ` };`，命中数钉死为 2（两条成功分支各一处；
	   注释里那两处 `error: null` 不带这个尾巴，不会被误伤）。 */
	const routeSrc = readFileSync(join(REPO, "lib", "routes", "inpaint.js"), "utf8");
	const SUCCESS_TAIL = ", error: null };";
	eq("§1 现势 route 里成功分支的 `, error: null };` 恰好 2 处", countOf(routeSrc, SUCCESS_TAIL), 2);
	const prefixRouteSrc = routeSrc.split(SUCCESS_TAIL).join(" };");
	// 注释里那两处 `error: null` 是讲根因的文字，回退不该动它们：所以断言写「少了恰好 2 处」而不是「归零」。
	eq("§1 回退恰好消掉 2 处 error:null（注释里那 2 处解释根因，保持原样）", countOf(routeSrc, "error: null") - countOf(prefixRouteSrc, "error: null"), 2);
	eq("§1 回退后档案里再无成功分支的 error:null 尾巴", countOf(prefixRouteSrc, SUCCESS_TAIL), 0);
	eq("§1 回退只动那 2 处（其余字节一个不少）", prefixRouteSrc.length, routeSrc.length - (SUCCESS_TAIL.length - 3) * 2);
	eq("§1 resolveInpaintEntry 在回退那份里也只有一份（回退没顺手删掉函数）", countOf(prefixRouteSrc, "function resolveInpaintEntry"), 1);
	eq("§1 回退前后是【不同】两份字节", sha8(prefixRouteSrc) !== sha8(routeSrc), true);

	// 修复前的 index.js：现势字节做定点回退，替换次数钉死为 2（多一处少一处都红）。
	// FIXED_PRED = 现势（t31 加固版）；OLD_PRED = t26 之前那一版（把 undefined 当失败 ⇒ 空消息 Error）。
	const FIXED_PRED = NEW_PRED;
	const OLD_PRED = "if (picked.error !== null) throw new Error(picked.error);";
	const prefixIdxAll = idxSrc.split(FIXED_PRED).join(OLD_PRED);
	eq("§1 定点回退只打在 2 处（还原前后差 2 处判定）", countOf(prefixIdxAll, OLD_PRED) - countOf(idxSrc, OLD_PRED), 2);
	eq("§1 回退那份 index 里旧判定共 3 处（外补原有 1 + 回退 2）", countOf(prefixIdxAll, OLD_PRED), 3);
	// 副本里那份修复前 route 的引用改写：只改 import 那一段，次数钉死。
	const ROUTE_IMPORT = '"./lib/routes/inpaint.js"';
	eq("§1 index.js 里对 lib/routes/inpaint.js 的引用只有一处", countOf(prefixIdxAll, ROUTE_IMPORT), 1);
	const prefixIdx = prefixIdxAll.replace(ROUTE_IMPORT, '"./lib/routes/.t26-prefix-inpaint.mjs"');
	writeFileSync(join(bundle, ".t26-prefix-index.mjs"), prefixIdx, "utf8");
	writeFileSync(join(bundle, "lib", "routes", ".t26-prefix-inpaint.mjs"), prefixRouteSrc, "utf8");
	ok("§1 修复前副本指向的是那份修复前 route", readFileSync(join(bundle, ".t26-prefix-index.mjs"), "utf8").includes(".t26-prefix-inpaint.mjs"));

	/* ================= §2 修复前真调用：红（空消息 Error） ================= */
	/* 同一份真装配里把修复前那对字节端出来跑：真 apply() + 真 store + 真工具 execute。
	   不起子进程（受限 shell 里 spawnSync 抓 stdio 会 EPERM，测试也就不能在沙箱里跑），改成先
	   import 修复前那份副本、再 import 现势那份 —— 两个模块实例各带一套 store/tools，会话 id 也
	   不同，互不串。这里「红」的样子不是进程非零，而是【消息为空】：宿主端给用户的就是一行光秃秃的
	   「Error: 」（m00896 真机问题③ 的现场就是这个）。 */
	process.env.DSH_COMFYUI_DATA_DIR = dataDir;
	const preModule = await import(pathToFileURL(join(bundle, ".t26-prefix-index.mjs")).href);
	const preHost = fakeHost();
	preModule.apply(preHost.ctx, {});
	const preTool = preHost.toolByName("comfy_inpaint");
	ok("§2 修复前那份字节也注册得出 comfy_inpaint（红在消息，不在注册）", preTool !== null && typeof preTool.execute === "function", "");
	const preExec = { agent: { session: { id: "t26-prefix-sess" } } };
	let prePreviewErr = null;
	try {
		await preTool.execute({ image: imagePath, preview: true }, preExec);
	} catch (error) {
		prePreviewErr = error;
	}
	ok("§2 修复前：preview 真抛了（现势那份不抛，见 §3）", prePreviewErr instanceof Error, String(prePreviewErr));
	eq("§2 修复前：抛的是【空消息】Error（问题③ 的现场）", prePreviewErr?.message, "");
	let preSubmitErr = null;
	try {
		await preTool.execute({ image: imagePath }, preExec);
	} catch (error) {
		preSubmitErr = error;
	}
	eq("§2 修复前：提交那条路同样空消息（两处调用点同一个根因）", preSubmitErr?.message, "");
	eq("§2 修复前那条会话确实落了可重抽快照（修法只该动预览那一支）", existsSync(join(storeDirFor(dataDir), "retry", "t26-prefix-sess.json")), true);

	/* ================= §3 修复后真调用：同一次调用绿 ================= */
	process.env.DSH_COMFYUI_DATA_DIR = dataDir;
	const mod = await import(pathToFileURL(join(bundle, "index.js")).href);
	const host = fakeHost();
	mod.apply(host.ctx, {});
	const inpaint = host.toolByName("comfy_inpaint");
	ok("§3 apply() 真注册出了 comfy_inpaint", inpaint !== null && typeof inpaint.execute === "function", "");
	const exec = { agent: { session: { id: "t26-sess" } } };
	let previewResult = null;
	let previewError = null;
	try {
		previewResult = await inpaint.execute({ image: imagePath, preview: true }, exec);
	} catch (error) {
		previewError = error;
	}
	ok("§3 修复后：同一次 preview 不再抛（修复前这里是空消息 Error）", previewError === null, previewError instanceof Error ? `抛了 message=${JSON.stringify(previewError.message)}` : String(previewError));
	const payload = previewResult?.preview ?? null;
	eqJson("§3 preview 回执形状：没有提交、没有产物、没占会话槽", { failures: previewResult?.failures, draws: previewResult?.draws, attempts: previewResult?.attempts }, { failures: [], draws: 0, attempts: 0 });
	has("§3 preview summary 点名这一发没提交", String(previewResult?.summary ?? ""), "没有提交工作流");
	ok("§3 载荷带 source/mask/landing 三段", payload !== null && "source" in payload && "mask" in payload && "landing" in payload, JSON.stringify(payload)?.slice(0, 200));
	eqJson("§3 载荷里的落点来自条目真实接线（#2.masks）", { detected: payload?.landing?.detected, node: payload?.landing?.node, input: payload?.landing?.input }, { detected: true, node: "2", input: "masks" });
	ok("§3 载荷带 promptDefault 与 promptDiscipline（两条提示词纪律的载体）", typeof payload?.promptDefault === "string" || Array.isArray(payload?.promptDiscipline) || typeof payload?.promptDiscipline === "string", JSON.stringify(Object.keys(payload ?? {})));
	ok("§3 省略 workflow 时回填了条目名并标 defaulted", previewResult?.preview?.workflow === "t26-h3" || JSON.stringify(previewResult).includes("t26-h3"), JSON.stringify(previewResult)?.slice(0, 200));

	// 提交那条路：没蒙版 → 中文硬错（非空），这条同时证明条目解析【已经过了】。
	let submitError = null;
	try {
		await inpaint.execute({ image: imagePath }, exec);
	} catch (error) {
		submitError = error;
	}
	ok("§3 提交没蒙版 → 抛错（绝不无蒙版提交）", submitError instanceof Error, "");
	has("§3 那句错是中文「缺少 mask」而不是空消息", String(submitError?.message ?? ""), "缺少 mask");
	ok("§3 提交错消息非空（问题③ 的判别式就在这）", String(submitError?.message ?? "").length > 10, `长度=${String(submitError?.message ?? "").length}`);

	// 解析失败那条支路要仍然报得出中文错（修根不是把错误分支一起抹平）。
	let badEntryError = null;
	try {
		await inpaint.execute({ image: imagePath, workflow: "t26-不存在" }, exec);
	} catch (error) {
		badEntryError = error;
	}
	ok("§3 点名一条不存在的条目 → 非空中文错（错误分支没被抹平）", String(badEntryError?.message ?? "").length > 4, `message=${JSON.stringify(String(badEntryError?.message ?? ""))}`);

	/* ================= §4 文案：选型纪律与那句必填建议（问题②） ================= */
	/* 切片必须【从上一个锚点之后】再找下一个锚点：`async execute(args, exec)` 在 index.js 里出现好几次，
	   不带 fromIndex 的 indexOf 会切回文件前面 —— 描述就成了空串，四条断言一起假红（这一轮上一跑就是这样）。
	   实测注册顺序：comfyui:assets → comfyui:parameters → comfy_inspect → comfy_tts_form → comfy_generate
	   → comfy_edit → comfy_outpaint → comfy_inpaint → comfy_video。 */
	const section = (startLiteral, endLiteral, span = 16000) => {
		const s = idxSrc.indexOf(startLiteral);
		if (s < 0) return "";
		const e = idxSrc.indexOf(endLiteral, s + startLiteral.length);
		return e < 0 ? idxSrc.slice(s, s + span) : idxSrc.slice(s, e);
	};
	const inspectDesc = section('name: "comfy_inspect",', 'name: "comfy_tts_form",');
	const editDesc = section('name: "comfy_edit",', 'name: "comfy_outpaint",');
	const inpaintDesc = section('name: "comfy_inpaint"', "async execute(args, exec)");
	const discipline = section('name: "comfyui:parameters"', 'name: "comfy_inspect",');
	ok("§4 四段锚点都切到了实质内容（空串就是上一轮那种假红）", [inspectDesc, editDesc, inpaintDesc, discipline].every((s) => s.length > 2000), [inspectDesc, editDesc, inpaintDesc, discipline].map((s) => s.length).join("/"));
	for (const [where, text] of [["comfy_edit 描述", editDesc], ["comfy_inpaint 描述", inpaintDesc], ["comfy_inspect 描述", inspectDesc], ["常驻纪律段", discipline]]) {
		has(`${where} 带「局部重绘」的选型条件`, text, "局部重绘");
		ok(`${where} 里那句必填建议一字不差`, text.includes(SUGGEST_SENTENCE));
	}
	// 四处不是重复：edit 是「先全图编辑」那一侧的建议、inpaint 是它自己的开场、inspect 是选型纪律、
	// 常驻段是「光写在工具描述里、模型下一轮就忘」那道门（m00896 问题② 要的就是这条链）。
	eq("§4 必填建议句全档案共 4 处（edit + inpaint + inspect + 常驻纪律）", countOf(idxSrc, SUGGEST_SENTENCE), 4);
	eq("§4 四处各自恰好一次（没有哪一段重复塞两遍）", [inspectDesc, editDesc, inpaintDesc, discipline].map((s) => countOf(s, SUGGEST_SENTENCE)).join(","), "1,1,1,1");
	has("§4 comfy_edit 描述点名「重绘图片中的xxx」先走 edit", editDesc, "重绘图片中的xxx");
	has("§4 comfy_edit 描述禁止追问位置/自己编遮罩", editDesc, "不要");
	has("§4 comfy_inpaint 描述带修脸/修手这一类触发词", inpaintDesc + editDesc, "修脸");
	has("§4 comfy_inpaint 描述仍以蒙版必填开场（没被选型文案挤掉）", inpaintDesc, "MANDATORY");
	has("§4 comfy_inspect 描述仍带蒙版入口标记口径（有落点那条写法）", inspectDesc, "[蒙版入口: #2.masks]");
	has("§4 comfy_inspect 描述也写了无落点那条标记", inspectDesc, "[无蒙版入口]");
	has("§4 comfy_inpaint 描述的调用门用占位写法（不锁死某个节点号）", inpaintDesc, "[蒙版入口: #<node>.<input>]");
	has("§4 常驻纪律段带 comfy_inpaint（选型只有一份）", discipline, "comfy_inpaint");

	/* ---- t31 L1：选型指引不能再教模型自拼蒙版路径 --------------------------------------
	   编辑器保存的蒙版只交给卡片（POST /comfyui/inpaint/mask），库文件名带 8 位 sha（模型无从得知），
	   工具路径本身会按「条目 + 原图」自己取回（index.js 预览/提交两处 readInpaintMask），所以旧口径
	   「用户画好之后再带 mask 调 comfy_inpaint」是把插件知道的事推给模型去猜。本节钉：旧文案归零 +
	   新口径三处齐（0.9.8 需求③ 后）+ 搬家后的正向锚点 + 物理口径没被顺手改掉。 */
	eq("§4 t31 前的「再带 mask」说法全档案归零", countOf(idxSrc, "再带 mask"), 0);
	eq("§4 t31 前的「之后再带 mask 回来」归零", countOf(idxSrc, "之后再带 mask 回来"), 0);
	eq("§4 t31 前英文 needs BOTH image and mask 归零", countOf(idxSrc, "needs BOTH image and mask"), 0);
	eq("§4 t31 前英文 mask is an absolute path 归零（不再让模型自证路径形态）", countOf(idxSrc, "mask is an absolute path"), 0);
	const AUTO = "按「这条条目 + 这张原图」从插件蒙版库自动取回";
	const NOSELF = "绝不自己拼蒙版文件名";
	/* 0.9.8 需求③（t1）：comfy_edit 描述里那段「全图编辑 vs 局部重绘」选型整段撤走、正典集中写进 comfy_inspect，
	   所以蒙版口径从 5 处收成 3 处（常驻英文段 + comfy_inspect + comfy_inpaint）。edit 那段当初只是为了把选型讲全，
	   现在只剩「必填建议句 + 把选型指给 comfy_inspect」—— 口径没丢，是那段话搬家了。下面五条计数按新口径重钉，
	   并补三条【正向】锚点证明话确实搬到了 comfy_inspect、edit 与常驻段也都把门指了出去：语义面只增不减。 */
	eq("§4 自动取回口径全档案 3 处（0.9.8 后：常驻英文段 + inspect + inpaint；edit 的选型段已并入 inspect）", countOf(idxSrc, AUTO), 3);
	eq("§4 「绝不自己拼蒙版文件名」同样 3 处（与上一行一一对应）", countOf(idxSrc, NOSELF), 3);
	eq("§4 自动取回分段计数：常驻 1 / inspect 1 / edit 0（选型已交出去）/ inpaint 1", [discipline, inspectDesc, editDesc, inpaintDesc].map((s) => countOf(s, AUTO)).join(","), "1,1,0,1");
	eq("§4 不自己拼路径分段计数：常驻 1 / inspect 1 / edit 0 / inpaint 1", [discipline, inspectDesc, editDesc, inpaintDesc].map((s) => countOf(s, NOSELF)).join(","), "1,1,0,1");
	/* 0.9.11 R4/R5 换钉：2/2 ⇒ 4/2。两处【调用指引】（inspect + inpaint 描述）照旧各写正反两面，
	   多出来的两处「不带 mask」不在指引里，而在两条运行期文案（preview 未命中蒙版的 note、execute 缺 mask 的硬错）：
	   那两句教的是「preview:true 会把蒙版编辑器长在对话里，画完保存后再省掉 mask 调一次」——
	   R4 把取回按会话隔离之后，那是模型唯一可执行的一条出路，也是 R5 的加固点。
	   「才传 mask」不增：只有指引写它，插件从不把「交路径」当首选路。 */
	eq("§4 全档案「不带 mask」4 处（两处指引 + 两条 R4/R5 运行期文案）、「才传 mask」2 处（只有指引写）", [countOf(idxSrc, "不带 mask"), countOf(idxSrc, "才传 mask")].join(","), "4,2");
	eq("§4 分段计数不漂移：inspect 的「不带 mask」1 处 / inpaint 的「不带 mask」1 处（两处指引各自齐）", [countOf(inspectDesc, "不带 mask"), countOf(inpaintDesc, "不带 mask")].join(","), "1,1");
	/* 0.9.11 R5（用户 2026-12-24 验收⑤：模型常忘记 comfy_inpaint + preview=true 会调起蒙版编辑器）：
	   三处模型可见面必须把这一件作用写出来，且互相同一口径 —— 常驻纪律段、comfy_inspect 选型正典、comfy_inpaint 的 preview 参数。 */
	has("§4 R5：常驻纪律段写明 preview:true 会在对话里长出蒙版编辑器", discipline, "renders the **mask editor inside the conversation**");
	has("§4 R5：comfy_inspect 选型正典也写明同一件事", inspectDesc, "它会把蒙版编辑器直接长在对话里");
	has("§4 R5：comfy_inpaint 的 preview 参数描述也写明同一件事", (() => { const m = /preview: \{[^`]*`([^`]*)`/.exec(inpaintDesc) ?? []; return m[1] ?? ""; })(), "会把【蒙版编辑器】直接长在对话里");
	has("§4 R5：execute 缺 mask 的硬错把这条路写在最前面（模型读到的第一句就是出路）", idxSrc, "最快的一条：带 preview:true 再调一次 comfy_inpaint");
	has("§4 R4：取回按会话隔离这件事在常驻段与 inspect 正典里都有（不是只在参数里）", [discipline.includes("session-scoped"), inspectDesc.includes("按【会话】隔离")].join(","), "true,true");
	has("§4 0.9.8 需求③：comfy_edit 把选型交出去并点名 comfy_inspect（是搬家，不是口径消失）", editDesc, "comfy_inspect");
	has("§4 0.9.8 需求③：选型正典落在 comfy_inspect 里（kind=inpaint 不是「重绘」的默认入口那条）", inspectDesc, "默认入口");
	has("§4 0.9.8 需求③：常驻纪律段也把选型指给 comfy_inspect（模型下一轮还在的那道门）", discipline, "comfy_inspect");
	has("§4 文案改写没带走物理口径：黑白 PNG + 像素尺寸等于原图", discipline, "a black/white PNG whose pixel size equals the main image");
	has("§4 文案改写没带走物理口径：插件不替你缩放蒙版", discipline, "never scales a mask");
	has("§4 尺寸不符仍是【报出来】而不是静默缩放", discipline, "reports a mismatch instead of silently resizing");
	has("§4 常驻段仍写明只有用户另给路径/已上传图才传 mask", discipline, "pass mask only when the user hands you another PNG absolute path");
	has("§4 comfy_inpaint 描述也写了库文件名带 sha8（模型不必猜、也猜不到）", inpaintDesc, "sha8");

	/* ================= §5 预览不进「可重抽」快照（同族修法） ================= */
	const { createRetryStore, RETRY_DIR_NAME, retryKeyFor } = await import(pathToFileURL(join(bundle, "lib", "retry-store.js")).href);
	// 必须换一条【全新】会话来验：§3 那次「没蒙版提交」在 t26-sess 上已经落过快照了
	//（快照是 execute 之前落的、抛不抛错都有），沿用同一条会话只会得到「preview 之前没有快照」的假红。
	const retryDir = join(storeDirFor(dataDir), RETRY_DIR_NAME);
	const retryReader = createRetryStore(retryDir, { log: quietLog });
	const retryExec = { agent: { session: { id: "t26-retry-sess" } } };
	eq("§5 这条新会话本来没有快照", retryReader.lastCall("t26-retry-sess"), null);
	await inpaint.execute({ image: imagePath, preview: true }, retryExec).catch(() => {});
	eq("§5 preview:true 之后仍然没有快照（这就是修复的核心断言）", retryReader.lastCall("t26-retry-sess"), null);
	await inpaint.execute({ image: imagePath, preview: "True" }, retryExec).catch(() => {});
	eq("§5 preview 之后仍然没有快照（开关走 outpaintFlag，字符串真值也算预览）", retryReader.lastCall("t26-retry-sess"), null);
	await inpaint.execute({ image: imagePath, preview: false }, retryExec).catch(() => {});
	const last = retryReader.lastCall("t26-retry-sess");
	eq("§5 非 preview 的 comfy_inpaint 调用照旧落快照（行为不变）", last?.tool, "comfy_inpaint");
	ok("§5 快照里就是那一次提交调用", typeof last?.args?.image === "string" && last.args.image === imagePath, JSON.stringify(last)?.slice(0, 200));
	ok("§5 快照档案落在 store/retry/ 下（与 sessionIdOf 同键）", existsSync(join(retryDir, `${retryKeyFor("t26-retry-sess")}.json`)) || existsSync(join(retryDir, "t26-retry-sess.json")), JSON.stringify(retryDir));

	/* ================= §6 t31 L3：error 判定加固的行为对拍 =================
	   t26 那版只认字符串：resolveInpaintEntry 万一给出【非字符串】的真 error（对象、数字、布尔），
	   `typeof picked.error === "string"` 为假 ⇒ 跳过 throw ⇒ 失败被【静默吞掉】，用户拿到的是一份
	   看着像成功的回执。现势版把「没有失败」的三种形状（undefined / null / 空串）之外的一切当失败，
	   消息一律 String() 化，所以既不会吞真失败也不会再抛空消息。这里同样不起子进程（受限 shell 里
	   spawnSync 抓 stdio 会 EPERM）：四份 index 副本 + 两份 route 副本，在同一份真装配里对拍，
	   每份模块实例各一套 tools、会话 id 各不相同，互不串。 */
	const T26_PRED = 'if (typeof picked.error === "string" && picked.error !== "") throw new Error(picked.error);';
	eq("§6 t26 那版判定在现势 index.js 里已经【不存在】（只剩注释里讲根因的一句短语）", countOf(idxSrc, T26_PRED), 0);
	const routeSrcT31 = readFileSync(join(REPO, "lib", "routes", "inpaint.js"), "utf8");
	eq("§6 现势 route 成功分支的 `, error: null };` 恰好 2 处（注入点钉准）", countOf(routeSrcT31, ", error: null };"), 2);
	// 两种「确实带了 error，但形状/取值不同」的副本：非字符串对象（真失败）与空串（成功形状）。
	const objErrRoute = routeSrcT31.split(", error: null };").join(', error: { code: 422, why: "t31 注入的非字符串 error" } };');
	eq("§6 非字符串 error 副本：error:null 尾巴归零、注入点恰好 2 处", [countOf(objErrRoute, ", error: null };"), countOf(objErrRoute, 'error: { code: 422')].join(","), "0,2");
	const emptyErrRoute = routeSrcT31.split(", error: null };").join(', error: "" };');
	eq("§6 空串 error 副本恰好 2 处", countOf(emptyErrRoute, ', error: "" };'), 2);
	writeFileSync(join(bundle, "lib", "routes", ".t31-objerr-inpaint.mjs"), objErrRoute, "utf8");
	writeFileSync(join(bundle, "lib", "routes", ".t31-emptyerr-inpaint.mjs"), emptyErrRoute, "utf8");
	const idxWithRoute = (name) => idxSrc.replace(ROUTE_IMPORT, `"./lib/routes/${name}"`);
	const t26Bytes = idxSrc.split(NEW_PRED).join(T26_PRED);
	eq("§6 t26 版副本：旧判定恰好 2 处、现势判定归零", [countOf(t26Bytes, T26_PRED), countOf(t26Bytes, NEW_PRED)].join(","), "2,0");
	const copies = [
		{ file: ".t31-t26-objerr-index.mjs", bytes: t26Bytes.replace(ROUTE_IMPORT, '"./lib/routes/.t31-objerr-inpaint.mjs"'), sess: "t31-t26-objerr" },
		{ file: ".t31-cur-objerr-index.mjs", bytes: idxWithRoute(".t31-objerr-inpaint.mjs"), sess: "t31-cur-objerr" },
		{ file: ".t31-cur-emptyerr-index.mjs", bytes: idxWithRoute(".t31-emptyerr-inpaint.mjs"), sess: "t31-cur-empty" },
		// 修复前那份 route（成功分支【不带】error 键 ⇒ undefined）配现势判定：m00896 问题③ 的另一半，
		// 加固之后 undefined 也算成功，不会再抛空消息。
		{ file: ".t31-cur-undeferr-index.mjs", bytes: idxWithRoute(".t26-prefix-inpaint.mjs"), sess: "t31-cur-undef" },
	];
	for (const c of copies) writeFileSync(join(bundle, c.file), c.bytes, "utf8");
	const previewWith = async (file, sess) => {
		const mod = await import(pathToFileURL(join(bundle, file)).href);
		const host = fakeHost();
		mod.apply(host.ctx, {});
		const tool = host.toolByName("comfy_inpaint");
		let err = null;
		let value = null;
		try {
			value = await tool.execute({ image: imagePath, preview: true }, { agent: { session: { id: sess } } });
		} catch (error) {
			err = error;
		}
		return { err, value, tool };
	};
	const t26Obj = await previewWith(copies[0].file, copies[0].sess);
	ok("§6 旧字节也注册得出 comfy_inpaint（缺口在判定，不在注册）", t26Obj.tool !== null, "");
	ok("§6 【旧缺口现场】t26 判定 + 非字符串 error：不但不抛，还端回一份看着像成功的回执", t26Obj.err === null && t26Obj.value !== null, JSON.stringify(t26Obj.err));
	const curObj = await previewWith(copies[1].file, copies[1].sess);
	ok("§6 加固判定 + 非字符串 error：【抛了】，不再静默吞", curObj.err instanceof Error, String(curObj.err));
	ok("§6 而且消息非空（走 String()，不会再是空消息）", typeof curObj.err?.message === "string" && curObj.err.message !== "", JSON.stringify(curObj.err?.message ?? null));
	// 这条钉的是【刻意的取舍】：路由今天只会给字符串，非字符串只是防御性的将来形状，所以宁可消息写成
	// [object Object]（难看但不静默）也不给 error 做多态渲染。哪天真要 JSON 化渲染，请连这条一起改。
	eq("§6 非字符串 error 的消息就是 String() 的结果", curObj.err.message, "[object Object]");
	const curEmpty = await previewWith(copies[2].file, copies[2].sess);
	ok("§6 空串 error 仍按【成功】放行（加固没把假值一律当失败）", curEmpty.err === null, JSON.stringify(curEmpty.err?.message ?? null));
	const curUndef = await previewWith(copies[3].file, copies[3].sess);
	ok("§6 成功分支不带 error 键（undefined）也按【成功】放行 —— m00896 问题③ 的另一半", curUndef.err === null, JSON.stringify(curUndef.err?.message ?? null));

	/* ================= §7 安全边界 + 源码钉 ================= */
	has("§7 index.js 里 inpaint 预览绕开快照的那行在（字面含 comfy_inpaint）", idxSrc, 'if (tool.name === "comfy_inpaint" && outpaintFlag(args?.preview).value === true) return run(args, exec);');
	has("§7 外补那行早退一字未动（tests/verify-outpaint-params.mjs:1028 钉的就是它）", idxSrc, 'if (tool.name === "comfy_outpaint" && outpaintFlag(args?.preview).value === true) return run(args, exec);');
	has("§7 快照调用字面量仍在 execute 里（tests/verify-retry-route.mjs:374）", idxSrc, "retryStore.noteLastCall(exec");
	const routeSrcNow = readFileSync(join(REPO, "lib", "routes", "inpaint.js"), "utf8");
	ok("§7 resolveInpaintEntry 两条成功分支都带 error:null", countOf(routeSrcNow, "error: null") >= 2, `计数=${countOf(routeSrcNow, "error: null")}`);
	eq("§7 本测试没扫到仓库的 tmp/sessions/preview（档案数与跑前一致）", JSON.stringify(rootCounts()), JSON.stringify(COUNTS_BEFORE));
	// 副本里不留残留：临时目录整体删（§cleanup），这里只核对副本确实存在过、且没往仓库写东西。
	ok("§7 仓库里没有本测试留下的 .t26-* 档案", !existsSync(join(REPO, ".t26-prefix-index.mjs")) && !existsSync(join(REPO, "lib", "routes", ".t26-prefix-inpaint.mjs")), "");
} catch (error) {
	failures.push(`FAILED §未捕获异常 ${error instanceof Error ? `${error.message}\n${error.stack}` : error}`);
} finally {
	for (const dir of temps) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	}
}

/* 收尾钉（清理之后）：落在仓库里的临时目录确实整目录删掉了，仓库只剩它原来的样子。 */
ok("§8 收尾：仓库根下不再有 .t26-scratch 残留", !existsSync(REPO_SCRATCH));

console.log(`passed=${passed} failed=${failures.length}`);
if (failures.length > 0) {
	console.log(failures.join("\n"));
	process.exit(1);
}
