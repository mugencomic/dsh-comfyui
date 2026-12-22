#!/usr/bin/env node
/* tests/verify-seedvr-family.mjs — 0.9.9：SeedVR 高清放大家族（seedvr）的识别真值表 + 卡面
 *
 * 为什么单独一套：0.9.9 的 comfy_upscale 适配 SeedVR2 工作流，用户要求
 * 「识别到 SeedVR 工作流时卡面用这张图」。verify-moss-family 那套只保证「moss 之外
 * 其余各族顺序不变」，它管不到新族本身，所以新族的三张表位置、名字/类名命中、
 * 客户端镜像、卡面文件（存在 / 640×320 / 体积与既有卡同量级）都在本套里钉。
 *
 * 零网络 / 零子进程 / 零写盘：表从 lib/families.js 与 client/index.js 源码里切出来求值
 * （不手抄副本），图用内联最小 JSON 构造，另加开发通道里那份原生模板范例 JSON 的真实 class_type；
 * 卡面文件只读不写。
 */
import { existsSync, readFileSync, statSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { FAMILIES, detectFamily } from "../lib/families.js";

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const eqJSON = (actual, expected, what) => eq(JSON.stringify(actual), JSON.stringify(expected), what);

const ROOT = join(import.meta.dirname, "..");
const FAM_SRC = readFileSync(join(ROOT, "lib", "families.js"), "utf8");
const CLIENT_SRC = readFileSync(join(ROOT, "client", "index.js"), "utf8");

/** 从 startAnchor 之后取到第一个 endAnchor（含）为止的字面量，交给 new Function 求值。 */
const literal = (src, startAnchor, endAnchor, what) => {
	const a = src.indexOf(startAnchor);
	if (a === -1) throw new Error(`切片失败：${what} 找不到起点锚 ${JSON.stringify(startAnchor)}`);
	const b = src.indexOf(endAnchor, a + startAnchor.length);
	if (b === -1) throw new Error(`切片失败：${what} 找不到终点锚 ${JSON.stringify(endAnchor)}`);
	return new Function(`return ${src.slice(a + startAnchor.length - 1, b + endAnchor.length)};`)();
};
/** 平衡花括号地切出一个箭头函数源码（house 的 braceBalance 不能切三元，这里自己数）。 */
const fnSlice = (src, anchor, what) => {
	const a = src.indexOf(anchor);
	if (a === -1) throw new Error(`切片失败：${what} 找不到锚 ${JSON.stringify(anchor)}`);
	let depth = 0;
	for (let i = src.indexOf("{", a); i < src.length; i += 1) {
		if (src[i] === "{") depth += 1;
		else if (src[i] === "}" && (depth -= 1) === 0) return src.slice(a, i + 1);
	}
	throw new Error(`切片失败：${what} 花括号不平衡`);
};

// ---------------------------------------------------------------------------
// §1 三张表的位置：seedvr 是追加进去的一族，动不到别人
// ---------------------------------------------------------------------------
const NAME_RULES = literal(FAM_SRC, "const NAME_RULES = [", "];", "NAME_RULES");
const CLASS_PREFIXES = literal(FAM_SRC, "const CLASS_PREFIXES = [", "];", "CLASS_PREFIXES");
const DECISIVE = literal(FAM_SRC, "const DECISIVE_CLASS_PREFIXES = [", "];", "DECISIVE_CLASS_PREFIXES");

ok(FAMILIES.includes("seedvr"), "FAMILIES 含 seedvr（家族 key 就是卡面文件名 cards/seedvr.webp）");
eq(FAMILIES[FAMILIES.length - 1], "blank", "blank 仍是 FAMILIES 末位（seedvr 追加在它之前，不是替换它）");
eq(FAMILIES.indexOf("seedvr"), FAMILIES.length - 2, "seedvr 紧挨在 blank 之前（0.9.9 的追加位置）");
eqJSON(FAMILIES.filter((f) => f !== "seedvr"), ["moss", "qwen", "flux", "krea2", "zimage", "anima", "minimax-h3", "ltx2-3", "index-tts", "blank"], "去掉 seedvr 后 FAMILIES 与 0.9.8 逐字相同 ⇒ 不含 seedvr 的平手裁决不变");

const seedvrRule = NAME_RULES.find((rule) => rule.family === "seedvr");
ok(seedvrRule, "NAME_RULES 里有 seedvr 规则");
eqJSON(seedvrRule.tokens, ["seedvr"], "seedvr 的 tokens 是 [\"seedvr\"]（整段命中，或整段＋纯数字尾巴 ⇒ seedvr2 也算）");
eqJSON(seedvrRule.joinedPrefixes, ["seedvr"], "seedvr 的 joinedPrefixes 是 [\"seedvr\"]（连写名 seedvr2video 也配得上卡面）");
eq(NAME_RULES[NAME_RULES.length - 1], seedvrRule, "seedvr 规则追加在 NAME_RULES 末尾（0.9.8 那九条的相对顺序与判定逐字不变）");
eq(NAME_RULES.filter((rule) => rule.family === "seedvr").length, 1, "seedvr 规则只有一条（两张表不漂移的同类问题）");

const seedvrPairs = CLASS_PREFIXES.filter(([, family]) => family === "seedvr");
eqJSON(seedvrPairs.map(([token]) => token), ["seedvr"], "CLASS_PREFIXES 增加 [\"seedvr\",\"seedvr\"] 一条（命中 SeedVR2Preprocess / SeedVR2VideoUpscaler 等）");
eq(CLASS_PREFIXES[CLASS_PREFIXES.length - 1][0], "seedvr", "seedvr 前缀排在 CLASS_PREFIXES 末尾：它不与任何既有前缀重叠 ⇒ 既有图的类名判定逐字不变");
ok(!DECISIVE.some(([, family]) => family === "seedvr"), "seedvr 不进 DECISIVE_CLASS_PREFIXES（SeedVR 图里没有「骨干撞别的族」的问题，不需要签名类名抢判）");
eqJSON(DECISIVE, [["textencodemossimage", "moss"]], "DECISIVE 名单一字未动（只有 MOSS 一条）");

// ---------------------------------------------------------------------------
// §2 名字真值表（无图）
// ---------------------------------------------------------------------------
const NAME_CASES = [
	// SeedVR 条目名（含开发通道里的原生模板范例；另一条是自定义节点版的命名形状）
	["utility_seedvr2_7b_int8_upscale_image_home", "seedvr", "范例 A：ComfyUI 模板 SeedVR2 7B int8 放大图"],
	["seedvr2_videoupscaler_4k_home", "seedvr", "范例 B：SeedVR2VideoUpscaler 4K"],
	["seedvr", "seedvr", "裸名 seedvr（整段相等）"],
	["seedvr2", "seedvr", "seedvr2 ＝ token＋纯数字尾巴（品牌写法就是带 2）"],
	["seedVR2", "seedvr", "大小写混排（切段前统一小写）"],
	["seedvr2-postprocess", "seedvr", "seedvr2-… 这种带后缀的名字"],
	["SeedVR2 Video Upscale 4K", "seedvr", "空格与中文以外的分隔符都算切段"],
	["seedvr2video", "seedvr", "连写名走 joinedPrefixes（segmentHit 的数字尾巴规则在这条上不成立）"],
	["my-seedvr-entry", "seedvr", "名字中间带 seedvr 段（词边界，不要求开头）"],
	// 反例：新前缀不许把别人的名字抢走
	["seed", "blank", "反例：seed ≠ seedvr（词边界，短一段不算）"],
	["seeding-helper", "blank", "反例：seeding 不吸入 seedvr"],
	["seed-anything", "blank", "反例：seed 段与 anything 段都不命中 ⇒ blank"],
	["upscale-4k", "blank", "反例：只有「放大」语义、名字里没写 seedvr ⇒ blank（家族按名字与类名判，不按 kind 语义）"],
	["video-upscaler-x", "blank", "反例：upscaler 不是家族 token"],
	["animation-helper", "blank", "既有盲区不变：anima 的 joinedPrefixes 为空"],
	["flux-krea-distill", "krea2", "既有优先级不变：复合名取 NAME_RULES 里先命中的族"],
	["", "blank", "空名字 ⇒ blank"],
];
for (const [name, want, why] of NAME_CASES) eq(detectFamily({ name }), want, `名字 ${JSON.stringify(name)} ⇒ ${want}（${why}）`);
for (const [name] of NAME_CASES) ok(FAMILIES.includes(detectFamily({ name })), `名字 ${JSON.stringify(name)} 的返回必在 FAMILIES 里`);
// kind 一律不参与判定（0.9.9 新增 upscale kind，也不因此换个家族）
for (const kind of ["upscale", "image", "video", "edit", "outpaint", "inpaint", "tts"]) {
	eq(detectFamily({ name: "seedvr2_videoupscaler_4k_home", kind, graph: null }), "seedvr", `kind=${kind} 仍判 seedvr（detectFamily 忽略 kind）`);
}

// ---------------------------------------------------------------------------
// §3 类名真值表（无名字，只看图）+ 开发通道里的真图
// ---------------------------------------------------------------------------
const node = (classType) => ({ class_type: classType });
const GRAPH_CASES = [
	[{ "1": node("SeedVR2VideoUpscaler") }, "seedvr", "B 流那一枚节点单独出现"],
	[{ "1": node("SeedVR2Preprocess"), "2": node("VAEEncodeTiled"), "3": node("KSampler"), "4": node("VAEDecodeTiled"), "5": node("SeedVR2PostProcessing") }, "seedvr", "A 流形状：两枚 SeedVR2 节点 + 通用采样链"],
	[{ "1": node("SeedVR2ImageCommonLoader"), "2": node("SeedVR2VRAMFix"), "3": node("CLIPLoader") }, "seedvr", "SeedVR2 全家桶其它类名（前缀都以 seedvr 起）"],
	[{ "1": node("SeedAnything"), "2": node("KSampler") }, "blank", "反例：Seed… 不等于 seedvr 前缀（少一个 v）⇒ 不抢"],
	[{ "1": node("SeedRngNode"), "2": node("SeedRngNode2") }, "blank", "反例：两枚 Seed 节点也不投给 seedvr"],
	[{ "1": node("QwenImageEncode"), "2": node("QwenImageClipLoader") }, "qwen", "反例：qwen 图不被 seedvr 抢"],
	[{ "1": node("IndexTTSNode") }, "index-tts", "反例：index-tts 不变"],
	[{ "1": node("KSampler"), "2": node("VAEDecode"), "3": node("EmptyLatentImage") }, "blank", "没有家族类名 ⇒ blank"],
];
for (const [graph, want, why] of GRAPH_CASES) eq(detectFamily({ name: "", graph }), want, `图 ${why} ⇒ ${want}`);

// 开发通道范例：真 JSON 的 class_type 也必须判到 seedvr（哪怕名字为空），并确认名字与图两条路同族
const SAMPLES = [
	["dev/workflows/upscale/utility_seedvr2_7b_int8_upscale_image_home.json", "utility_seedvr2_7b_int8_upscale_image_home"],
];
for (const [rel, name] of SAMPLES) {
	const graph = JSON.parse(readFileSync(join(ROOT, ...rel.split("/")), "utf8"));
	ok(typeof graph === "object" && graph !== null && !Array.isArray(graph), `${rel} 是 API 格式的对象图`);
	ok(Object.values(graph).some((n) => /^SeedVR2/i.test(String(n?.class_type ?? ""))), `${rel} 图里确实带 SeedVR2* 类名`);
	eq(detectFamily({ name: "", graph }), "seedvr", `${rel} 只看图 ⇒ seedvr（名字什么也没写时靠类名兜住）`);
	eq(detectFamily({ name, graph }), "seedvr", `${rel} 名字与图两条路同族`);
}
ok(!existsSync(join(ROOT, "workflows", "utility_seedvr2_7b_int8_upscale_image_home.json")), "原生模板范例已移入 dev/，不再随包留在根 workflows/");
ok(!existsSync(join(ROOT, "workflows", "seedvr2_videoupscaler_4k_home.json")), "自定义节点版范例已从仓库移除（不随仓保留）");

// ---------------------------------------------------------------------------
// §4 客户端镜像表：与 lib/families.js 的 NAME_RULES 逐条相等，同名判同族
// ---------------------------------------------------------------------------
const CLIENT_RULES = literal(CLIENT_SRC, "const FAMILY_RULES = [", "];", "FAMILY_RULES");
eqJSON(CLIENT_RULES, NAME_RULES, "client/index.js 的 FAMILY_RULES 与服务端 NAME_RULES 逐条相等（含 seedvr 的位置与写法）");
const clientFnSrc = fnSlice(CLIENT_SRC, "const familyOfName = (text) => {", "familyOfName");
const clientFamilyOfName = new Function("FAMILY_RULES", `${clientFnSrc};\nreturn familyOfName;`)(CLIENT_RULES);
for (const [name, want] of NAME_CASES) {
	if (name === "") continue;
	eq(clientFamilyOfName(name) || "blank", want, `客户端名字判定 ${JSON.stringify(name)} 与服务端同一个家族`);
}
for (const name of ["seedvr2", "seedvr2-postprocess", "seedvr2video", "seedvr2_videoupscaler_4k_home", "utility_seedvr2_7b_int8_upscale_image_home"]) {
	ok(clientFamilyOfName(name) === "seedvr", `客户端 ${JSON.stringify(name)} 配 seedvr 卡面（面板卡面与服务端 family 同源，不必等服务端回话）`);
}

// ---------------------------------------------------------------------------
// §5 卡面文件：存在、WebP、640×320、体积与既有卡同量级；FAMILIES ⇄ cards/ 双向对齐
// ---------------------------------------------------------------------------
const cardsDir = join(ROOT, "cards");
const onDisk = readdirSync(cardsDir).filter((f) => f.endsWith(".webp")).map((f) => f.slice(0, -5));
for (const key of FAMILIES) ok(onDisk.includes(key), `FAMILIES 的 ${key} 在 cards/ 里有同名 .webp（卡面路由才不会 404）`);
for (const key of onDisk) ok(FAMILIES.includes(key), `cards/${key}.webp 有对应 family（打包的图都能被取到）`);

const cardPath = join(cardsDir, "seedvr.webp");
ok(statSync(cardPath).isFile(), "cards/seedvr.webp 存在（一次落盘，不派生）");
const cardBytes = readFileSync(cardPath);
const dims = (() => {
	if (cardBytes.length < 12 || cardBytes.toString("latin1", 0, 4) !== "RIFF" || cardBytes.toString("latin1", 8, 12) !== "WEBP") return null;
	for (let p = 12; p + 8 <= cardBytes.length; ) {
		const fourcc = cardBytes.toString("latin1", p, p + 4);
		const size = cardBytes.readUInt32LE(p + 4);
		const body = p + 8;
		if (fourcc === "VP8 " && body + 10 <= cardBytes.length && cardBytes[body + 3] === 0x9d && cardBytes[body + 4] === 0x02 && cardBytes[body + 5] === 0x02) {
			return { w: cardBytes.readUInt16LE(body + 6) & 0x3fff, h: cardBytes.readUInt16LE(body + 8) & 0x3fff, chunk: "VP8 " };
		}
		if (fourcc === "VP8L" && body + 5 <= cardBytes.length && cardBytes[body] === 0x2f) {
			const bits = cardBytes.readUInt32LE(body + 1);
			return { w: (bits & 0x3fff) + 1, h: ((bits >>> 14) & 0x3fff) + 1, chunk: "VP8L" };
		}
		if (fourcc === "VP8X" && body + 10 <= cardBytes.length) {
			return { w: cardBytes.readUIntLE(body + 4, 3) + 1, h: cardBytes.readUIntLE(body + 7, 3) + 1, chunk: "VP8X" };
		}
		p = body + size + (size % 2);
	}
	return null;
})();
ok(dims !== null, `cards/seedvr.webp 能解析出 VP8/VP8L/VP8X 尺寸块（实得 ${JSON.stringify(dims)}）`);
if (dims) {
	eq(dims.w, 640, "cards/seedvr.webp 宽 640");
	eq(dims.h, 320, "cards/seedvr.webp 高 320（2:1，与其它卡同尺寸）");
}
const cardSize = cardBytes.length;
ok(cardSize > 5_000 && cardSize <= 60_000, `cards/seedvr.webp 体积 ${cardSize} B 落在 5KB..60KB`);
const siblingSizes = onDisk.filter((key) => key !== "seedvr").map((key) => statSync(join(cardsDir, `${key}.webp`)).size).sort((a, b) => a - b);
const median = siblingSizes[Math.floor(siblingSizes.length / 2)];
ok(cardSize >= median / 3 && cardSize <= median * 3, `cards/seedvr.webp ${cardSize} B 与既有卡同量级（既有卡中位数 ${median} B）`);

// ---------------------------------------------------------------------------
// §6 文档：家族清单里能看到这一族
// ---------------------------------------------------------------------------
const DEV_README = readFileSync(join(ROOT, "docs", "DEV-README.md"), "utf8");
ok(/SeedVR/.test(DEV_README) && /seedvr/.test(DEV_README), "docs/DEV-README.md 的卡片家族清单里能看到 SeedVR / seedvr");
const README = readFileSync(join(ROOT, "README.md"), "utf8");
ok(/SeedVR/.test(README), "README.md 的模型家族清单里能看到 SeedVR（用户侧也能知道有这一族）");

console.log(`\nverify-seedvr-family: ${assertions - failed}/${assertions} 条断言通过${failed ? `，${failed} 条失败` : ""}`);
process.exitCode = failed ? 1 : 0;
