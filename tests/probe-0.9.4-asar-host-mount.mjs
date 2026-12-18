/* probe-0.9.4-asar-host-mount.mjs — T1 勘探探针（#21 宿主挂载路径取证，只读）
   目的：把「会话底部那组『再次重抽 / 改变提示词重抽』到底是谁挂的」这条真机争议
   变成可离线断言的判据。做法：
     1) 解析 DSH 安装包的 asar 头（JSON 目录 + 每个文件的 offset/size），
        得到宿主自己的 bundle 清单；
     2) 在整块 asar 字节里按 UTF-8 搜若干 needle，把每个命中归到**它所属的文件**，
        于是能回答：「再次重抽」这串字面量存在于宿主代码里，还是只存在于插件里；
     3) 顺带列出宿主侧 turnTail 槽位的渲染处与它自己的通用重试/重新生成文案，
        用来划清「插件能控制什么 / 不能控制什么」。
   只读：不写产品文件、不改 asar；日志走 stdout（可重定向到 tmp/）。
   用法：node tests/probe-0.9.4-asar-host-mount.mjs [asar 路径]
*/
import fs from "node:fs";

const ASAR = process.argv[2] ?? "D:\\DeepSeek Harness\\resources\\app.asar";

const NEEDLES = [
	"再次重抽",
	"改变提示词重抽",
	"turnTail",
	"conversation.chat.turnTail",
	"getTurn",
	"retryable",
	"重新生成",
	"重试",
	"Regenerate",
	"regenerate",
	"comfy_generate",
	"comfy_outpaint",
	"ComfyRetryActions",
	"comfyui.retry",
];

const buf = fs.readFileSync(ASAR);
console.log(`asar: ${ASAR} bytes=${buf.length}`);

/* ---- 1. 解析 asar 头 ---- */
const u32 = (o) => buf.readUInt32LE(o);
let header = null;
let headerSize = 0;
let jsonString = "";
for (const [sizeAt, offAt] of [[4, 8], [4, 12], [8, 12], [8, 16], [4, 16]]) {
	const len = u32(sizeAt);
	for (const take of [len, u32(sizeAt + 4), u32(sizeAt + 8)]) {
		if (!Number.isInteger(take) || take <= 0 || take > buf.length) continue;
		try {
			const s = buf.slice(offAt, offAt + take).toString("utf8");
			const parsed = JSON.parse(s);
			if (parsed && typeof parsed === "object" && (parsed.files || parsed.offset)) {
				header = parsed;
				jsonString = s;
				headerSize = offAt + take;
				break;
			}
		} catch { /* 继续试下一种布局 */ }
	}
	if (header) break;
}
if (!header) {
	console.log("!! asar 头解析失败（换布局尝试均失败），只做全字节 needle 扫描");
} else {
	console.log(`header ok: jsonBytes=${jsonString.length} regionEnd=${headerSize} align4=${headerSize % 4 === 0}`);
}

/** 摊平目录树 → 文件清单（offset 是字符串，转成数字） */
const files = [];
const walk = (node, prefix) => {
	if (!node || typeof node !== "object") return;
	if (node.files) {
		for (const [name, child] of Object.entries(node.files)) walk(child, `${prefix}/${name}`);
		return;
	}
	if (typeof node.offset !== "undefined" || typeof node.size !== "undefined") {
		files.push({ path: prefix, offset: Number(node.offset) || 0, size: Number(node.size) || 0 });
	}
};
if (header) walk(header, "");
files.sort((a, b) => a.offset - b.offset);
console.log(`files in asar: ${files.length}`);
const big = [...files].sort((a, b) => b.size - a.size).slice(0, 12);
for (const f of big) console.log(`  BIG ${f.size} B  ${f.path}`);
const comfyPaths = files.filter((f) => /comfy/i.test(f.path)).slice(0, 20);
console.log(`paths matching /comfy/i: ${files.filter((f) => /comfy/i.test(f.path)).length}`);
for (const f of comfyPaths) console.log(`  COMFY-PATH ${f.size} B  ${f.path}`);

/* ---- 2. 全字节 needle 扫描 + 归属定位 ---- */
// 数据区起点：头区按 4 字节对齐之后（若头解析失败，退化成整文件扫）
const base = header ? headerSize : 0;
const ownerOf = (abs) => {
	if (!files.length) return "(no header)";
	const rel = abs - base;
	if (rel < 0) return "(in header region)";
	// 线性/二分：files 按 offset 升序
	let lo = 0, hi = files.length - 1, cand = null;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (files[mid].offset <= rel) { cand = files[mid]; lo = mid + 1; } else hi = mid - 1;
	}
	if (!cand) return "(before first file)";
	if (rel >= cand.offset + cand.size) return "(gap after " + cand.path + ")";
	return cand.path;
};
const clean = (s) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ");

for (const needle of NEEDLES) {
	const pat = Buffer.from(needle, "utf8");
	let idx = -1, count = 0;
	const owners = new Map();
	const shown = [];
	while ((idx = buf.indexOf(pat, idx + 1)) !== -1) {
		count += 1;
		const owner = ownerOf(idx);
		owners.set(owner, (owners.get(owner) || 0) + 1);
		if (shown.length < 4) {
			const from = Math.max(0, idx - 160);
			shown.push({ at: idx, ctx: clean(buf.slice(from, idx + 260).toString("utf8")) });
		}
	}
	console.log(`\n### needle ${JSON.stringify(needle)} hits=${count}`);
	for (const [owner, n] of [...owners.entries()].slice(0, 8)) console.log(`   owner ${owner} ×${n}`);
	for (const s of shown) console.log(`   @${s.at}: ${s.ctx}`);
}
