#!/usr/bin/env node
/* tests/verify-moss-family.mjs — 0.6.2 M1：MOSS 图像家族（moss）的识别真值表
 *
 * 零网络 / 零子进程 / 零写盘：判定表直接从 lib/families.js 与 client/index.js 的源码里
 * 切出真表求值（不手抄副本），图用内联最小 JSON 构造，卡面文件只读不写。
 * 钉住四件事：
 *   ① moss 在 FAMILIES / NAME_RULES 里都排在 qwen 之前，且**其余各族的相对顺序逐字不变**
 *      （0.9.9 加了 seedvr ⇒ 下面三处「其余」过滤同时排除 moss 与 seedvr，
 *      保住的是 0.6.0 那八族 + blank 的原顺序，语义没有放宽）
 *      （平手由 FAMILIES 顺序裁决，顺序没变＝行为没变）；
 *   ② 类名路径：签名类名 TextEncodeMOSSImage* 出现即定性（不参与投票），所以 qwen 系节点
 *      更多时 MOSS 的图仍判 moss；纯 qwen 图（没有 MOSS 类名）仍判 qwen；
 *   ③ 名字/类名优先于票数，且名字命中的既有优先级（名字先于图）没被动过；
 *   ④ cards/moss.webp 存在、640×320、体积与既有卡同量级。
 */
import { readFileSync, statSync, readdirSync } from "node:fs";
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
// §1 三张表的形状：moss 在 qwen 之前，其余九族相对顺序逐字不变
// ---------------------------------------------------------------------------
const NAME_RULES = literal(FAM_SRC, "const NAME_RULES = [", "];", "NAME_RULES");
const CLASS_PREFIXES = literal(FAM_SRC, "const CLASS_PREFIXES = [", "];", "CLASS_PREFIXES");
const DECISIVE = literal(FAM_SRC, "const DECISIVE_CLASS_PREFIXES = [", "];", "DECISIVE_CLASS_PREFIXES");

eq(FAMILIES.length, 11, "FAMILIES 十一枚（0.6.2 M1 加了 moss，0.9.9 加了 seedvr）");
ok(FAMILIES.includes("moss"), "FAMILIES 含 moss");
ok(FAMILIES.indexOf("moss") < FAMILIES.indexOf("qwen"), "moss 排在 qwen 之前：含 moss 的平手判给 moss");
// 0.9.9：seedvr 追加在 blank 之前，因此「去掉 moss 与 seedvr」后的顺序必须与 0.6.0 逐字相同。
eqJSON(FAMILIES.filter((f) => f !== "moss" && f !== "seedvr"), ["qwen", "flux", "krea2", "zimage", "anima", "minimax-h3", "ltx2-3", "index-tts", "blank"], "去掉 moss 与 seedvr 后其余九项顺序与 0.6.0 逐字相同 ⇒ 不含这两族的平手裁决不变");
ok(FAMILIES.indexOf("seedvr") < FAMILIES.indexOf("blank"), "0.9.9：seedvr 追加在 blank 之前（blank 仍是末位兜底）");

const ruleFamily = (rule) => rule.family;
eqJSON(NAME_RULES.map(ruleFamily).filter((f) => f !== "moss" && f !== "seedvr"), ["index-tts", "minimax-h3", "zimage", "krea2", "ltx2-3", "qwen", "flux", "anima"], "NAME_RULES 里其余八条规则的相对顺序与 0.6.0 逐字相同（名字先命中者赢，顺序没变＝判定没变）");
const mossRule = NAME_RULES.find((rule) => rule.family === "moss");
ok(mossRule, "NAME_RULES 里有 moss 规则");
eqJSON(mossRule.tokens, ["moss"], "moss 的 tokens 是 [\"moss\"]（整段命中，词边界）");
eqJSON(mossRule.joinedPrefixes, ["moss", "mossimage"], "moss 的 joinedPrefixes 是 [\"moss\",\"mossimage\"]（批准过的写法；moss 段只在名字开头时吸入 glued 拼写）");
ok(NAME_RULES.indexOf(mossRule) < NAME_RULES.findIndex((rule) => rule.family === "qwen"), "moss 规则排在 qwen 规则之前（复合名 moss-image-qwen 归 moss）");

const mossPairs = CLASS_PREFIXES.filter(([, family]) => family === "moss");
eqJSON(mossPairs.map(([token]) => token), ["textencodemossimage", "moss"], "CLASS_PREFIXES 增加 textencodemossimage 与 moss 两条（最具体在前）");
eqJSON(CLASS_PREFIXES.filter(([, family]) => family !== "moss" && family !== "seedvr").map(([token, family]) => [token, family]), [["qwenimage", "qwen"], ["indextts", "index-tts"], ["minimax", "minimax-h3"], ["zimage", "zimage"], ["krea", "krea2"], ["ltxv", "ltx2-3"], ["flux", "flux"], ["anima", "anima"]], "CLASS_PREFIXES 里其余八条条目与相对顺序逐字不变（0.9.9 的 seedvr 追加在末尾）");
ok(CLASS_PREFIXES.findIndex(([token]) => token === "textencodemossimage") < CLASS_PREFIXES.findIndex(([token]) => token === "qwenimage"), "textencodemossimage 排在 qwenimage 之前：同一枚节点的类名里两者都出现时先归 MOSS");

eqJSON(DECISIVE, [["textencodemossimage", "moss"]], "签名类名名单只有 MOSS 一条（0.9.9 的 seedvr 故意不进这张表）⇒ 其余各族走原投票路径，判定不可能变");
for (const [token, family] of DECISIVE) {
	ok(FAMILIES.includes(family), `签名类名 ${token} 的家族 ${family} 在 FAMILIES 白名单里`);
	ok(CLASS_PREFIXES.some(([t, f]) => t === token && f === family), `签名类名 ${token} 也在 CLASS_PREFIXES 里有同家族条目（两张表不漂移）`);
}

// ---------------------------------------------------------------------------
// §2 名字真值表（无图）
// ---------------------------------------------------------------------------
const NAME_CASES = [
	["moss", "moss", "裸名 moss"],
	["moss_image", "moss", "moss_image（契约点名的写法）"],
	["mossimage", "moss", "mossimage（分隔符全去掉）"],
	["MOSS 图像编辑", "moss", "中文名切出 moss 段（大小写与中文分隔不敏感）"],
	["Moss_Image-XL", "moss", "大小写混排 + 多分隔符"],
	["mosslora-xl", "moss", "glued 拼写走 joinedPrefix（有意吸入，代价见注释）"],
	["moss-image-qwen", "moss", "复合名：moss 规则在 qwen 之前，先命中者赢"],
	["qwen-image", "qwen", "反例：纯 qwen 名仍判 qwen"],
	["qwen2.1-max", "qwen", "反例：qwen + 数字尾巴仍判 qwen（segmentHit 规则没动）"],
	["minimax-h3-edit", "minimax-h3", "反例：minimax 不被 moss 抢走"],
	["almanac-mossy", "blank", "反例：moss 不在开头且不是整段 ⇒ 不吸入（词边界）"],
	["most-love", "blank", "反例：moss/most 不同形 ⇒ 不吸入"],
	["animation-helper", "blank", "既有盲区不变：anima 的 joinedPrefixes 为空"],
	["seedvr2-postprocess", "seedvr", "0.9.9：seedvr2 命中 token「seedvr」的数字尾巴 ⇒ SeedVR 族"],
	["", "blank", "空名字 ⇒ blank"],
];
for (const [name, want, why] of NAME_CASES) eq(detectFamily({ name }), want, `名字 ${JSON.stringify(name)} ⇒ ${want}（${why}）`);
for (const [name, want] of NAME_CASES) ok(FAMILIES.includes(detectFamily({ name })), `名字 ${JSON.stringify(name)} 的返回必在 FAMILIES 里`);

// ---------------------------------------------------------------------------
// §3 类名真值表（无名字，只看图）
// ---------------------------------------------------------------------------
const node = (classType, type) => ({ class_type: classType, ...(type ? { _meta: { type } } : {}) });
const GRAPH_CASES = [
	[{ "1": node("TextEncodeMOSSImageEdit") }, "moss", "签名类名单独出现"],
	[{ "1": node("TextEncodeMOSSImageEdit"), "2": node("CLIPLoader"), "3": node("KSampler") }, "moss", "官方模板形状：MOSS 编码器 + 通用 CLIP + 采样器"],
	[{ "1": node("TextEncodeMOSSImageEdit"), "2": node("QwenImageClipLoader") }, "moss", "1:1 平手 ⇒ 由 FAMILIES 顺序判给 moss（moss 必须在前）"],
	[{ "1": node("TextEncodeMOSSImageEdit"), "2": node("QwenImageClipLoader"), "3": node("QwenImageModelLoader") }, "moss", "qwen 票数更多也判 moss：签名类名参与投票之前就定性"],
	[{ "1": node("TextEncodeMOSSImageEdit"), "2": node("QwenImageClipLoader"), "3": node("QwenImageModelLoader"), "4": node("EmptyLatentImage") }, "moss", "同上，加无关节点"],
	[{ "1": node("QwenImageEncode"), "2": node("QwenImageClipLoader") }, "qwen", "纯 qwen 图（没有 MOSS 类名）仍判 qwen：签名规则没把 qwen 的常见情形带走"],
	[{ "1": node("QwenImageEncode") }, "qwen", "单节点 qwen"],
	[{ "1": node("MiniMaxH3VideoGen"), "2": node("CLIPTextEncode") }, "minimax-h3", "minimax 图不误判成 moss"],
	[{ "1": node("FluxGuidance"), "2": node("Krea2PipelineLoader") }, "flux", "既有平手不变：flux 在 krea2 之前（0.6.0 就是这个顺序）"],
	[{ "1": node("ZImagePipeline") }, "zimage", "zimage 不变"],
	[{ "1": node("LTXVConditioning") }, "ltx2-3", "ltxv 前缀不变"],
	[{ "1": node("IndexTTSNode") }, "index-tts", "indextts 前缀不变"],
	[{ "1": node("AnimaPipeline") }, "anima", "anima 不变"],
	[{ "1": node("KSampler"), "2": node("CLIPTextEncode") }, "blank", "没有家族类名 ⇒ blank"],
	[{ "1": node("CLIPLoader", "moss_image") }, "blank", "只有 node 的 type 写着 moss_image、类名不是签名 ⇒ blank（本轮不扫 type/模型名）"],
];
for (const [graph, want, why] of GRAPH_CASES) eq(detectFamily({ name: "", graph }), want, `图 ${why} ⇒ ${want}`);

// 图形状兜底：非对象 / 数组 / 空图都不能抛，也不参与签名判定
eq(detectFamily({ name: "", graph: null }), "blank", "graph null ⇒ blank");
eq(detectFamily({ name: "", graph: [] }), "blank", "graph 数组 ⇒ blank（既有兜底不变）");
eq(detectFamily({ name: "", graph: {} }), "blank", "空图 ⇒ blank");
eq(detectFamily({ name: "", graph: { "1": null, "2": 7, "3": { class_type: "TextEncodeMOSSImageEdit" } } }), "moss", "脏图里也认签名类名（脏节点跳过，不抛）");

// 优先级：名字先于图（既有优先级没被 M1 改动）
eq(detectFamily({ name: "qwen-image-edit", graph: { "1": node("TextEncodeMOSSImageEdit") } }), "qwen", "名字命中就赢过图：既有优先级不变（名字里写 qwen 的条目按名字配卡面）");
eq(detectFamily({ name: "moss", graph: { "1": node("QwenImageEncode"), "2": node("QwenImageClipLoader") } }), "moss", "名字命中 moss ⇒ 不看 qwen 票数");
eq(detectFamily({ name: "  ", kind: "tts", graph: { "1": node("TextEncodeMOSSImageEdit") } }), "moss", "kind 仍被忽略（家族与 kind 无关）");

// ---------------------------------------------------------------------------
// §4 客户端镜像表：与 lib/families.js 的 NAME_RULES 逐条相等（F-10 之外的双证）
// ---------------------------------------------------------------------------
const CLIENT_RULES = literal(CLIENT_SRC, "const FAMILY_RULES = [", "];", "FAMILY_RULES");
eqJSON(CLIENT_RULES, NAME_RULES, "client/index.js 的 FAMILY_RULES 与服务端 NAME_RULES 逐条相等（含 moss 的位置与写法）");
const clientFnSrc = fnSlice(CLIENT_SRC, "const familyOfName = (text) => {", "familyOfName");
const clientFamilyOfName = new Function("FAMILY_RULES", `${clientFnSrc};\nreturn familyOfName;`)(CLIENT_RULES);
for (const [name, want] of NAME_CASES) {
	if (name === "") continue;
	eq(clientFamilyOfName(name) || "blank", want, `客户端名字判定 ${JSON.stringify(name)} 与服务端同一个家族`);
}
for (const name of ["moss", "moss_image", "mossimage", "MOSS 图像编辑", "moss-image-qwen", "mosslora-xl"]) {
	ok(clientFamilyOfName(name) === "moss", `客户端 ${JSON.stringify(name)} 配 moss 卡面（面板卡面与服务端 family 同源）`);
}

// ---------------------------------------------------------------------------
// §5 卡面文件：存在、WebP、640×320、体积与既有卡同量级
// ---------------------------------------------------------------------------
const cardsDir = join(ROOT, "cards");
const onDisk = readdirSync(cardsDir).filter((f) => f.endsWith(".webp")).map((f) => f.slice(0, -5));
for (const key of FAMILIES) ok(onDisk.includes(key), `FAMILIES 的 ${key} 在 cards/ 里有同名 .webp`);
for (const key of onDisk) ok(FAMILIES.includes(key), `cards/${key}.webp 有对应 family`);

const cardPath = join(cardsDir, "moss.webp");
ok(statSync(cardPath).isFile(), "cards/moss.webp 存在（一次落盘，不派生）");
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
ok(dims !== null, `cards/moss.webp 能解析出 VP8/VP8L/VP8X 尺寸块（实得 ${JSON.stringify(dims)}）`);
if (dims) {
	eq(dims.w, 640, "cards/moss.webp 宽 640");
	eq(dims.h, 320, "cards/moss.webp 高 320（2:1，与其它卡同尺寸）");
}
const cardSize = cardBytes.length;
ok(cardSize > 5_000 && cardSize <= 60_000, `cards/moss.webp 体积 ${cardSize} B 落在 5KB..60KB`);
const siblingSizes = onDisk.filter((key) => key !== "moss").map((key) => statSync(join(cardsDir, `${key}.webp`)).size).sort((a, b) => a - b);
const median = siblingSizes[Math.floor(siblingSizes.length / 2)];
ok(cardSize >= median / 3 && cardSize <= median * 3, `cards/moss.webp ${cardSize} B 与既有卡同量级（既有卡中位数 ${median} B）`);
ok(/moss/.test(FAM_SRC) && /MOSS 图像/.test(FAM_SRC), "lib/families.js 注释里带家族中文标签「MOSS 图像」");
ok(/MOSS/.test(readFileSync(join(ROOT, "docs/DEV-README.md"), "utf8")), "开发文档（docs/DEV-README.md）的家族清单里能看到 MOSS");

console.log(`\nverify-moss-family: ${assertions - failed}/${assertions} 条断言通过${failed ? `，${failed} 条失败` : ""}`);
process.exitCode = failed ? 1 : 0;
