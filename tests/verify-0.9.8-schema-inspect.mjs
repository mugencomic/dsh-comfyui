/* verify-0.9.8-schema-inspect.mjs —— 0.9.8 需求①②③④ 在 index.js / client/index.js 侧的契约套件。
 *
 * 这里只读【源码文本】做存在性 / 次数 / 分段计数断言，不 import index.js：真装配（apply() 真注册工具、
 * 工具可见性门、目录门）由 tests/verify-tool-visibility.mjs 与 tests/verify-inspect-gate.mjs 覆盖，
 * 「启动不再自动迁移」的【行为】由 tests/verify-yaml-migration.mjs §4 真跑 apply() 钉；这一套钉的是
 * schema 文案与展示符号本身，跑起来便宜、改文案时红得准。
 *
 * 钉的四件事：
 *  ① 宽高强制绑定：comfy_edit 的 size 换成 EDIT_SIZE_PARAM（要模型传分辨率；只有「将这张图xxxx」
 *     「在此图基础上xxxx」这类措辞才允许留空，留空以图1 像素尺寸为入参基准 —— 运行时那半在
 *     lib/runtime.js / lib/pixels.js，由 vet-core 落）；「[基于主图尺寸]」这套识别在 index.js 目录行、
 *     comfy_inspect 渲染行、WORKFLOW_PARAM 文案、client 卡片 chip 里全部撤掉。
 *  ② comfy_inspect 的 description 里写明：用户上传参考图 + 「生成一张xxx图」= 图像编辑 → kind="edit"
 *     + comfy_edit，不查 kind="image"、不先枚举文生图条目（非思考模式那一发同样成立）。
 *  ③ 选型正典从 comfy_edit 描述搬进 comfy_inspect 描述；comfy_edit 只留功能/参数 + 一句建议提醒
 *     （必填建议句一字不差，插件长期要求）。
 *  ④ apply() 启动路径上不再有 migrateYamlWorkflows( 调用；config.workflows 保留字段、只被忽略。
 *  ⑦（0.9.11 t9 追加，质量词门控）八个 comfy_* 工具的描述/参数段里【没有】任何 flux 质量词句：
 *     generate / edit / inpaint 三块换成一枚「按条目看 promptQualityNote」的指针，
 *     inspect / tts_form / outpaint / video / upscale 五块连指针都不出现（用户点名排除视频/TTS/高清放大，
 *     扩图另有「蒙版那块该出现什么」的口径）。质量词本体只剩 lib/inspect.js 一份、按条目下发，
 *     门与渲染的行为面钉在 tests/verify-0.9.11-quality-scope.mjs。
 * 运行: node tests/verify-0.9.8-schema-inspect.mjs → 末行 ALL PASS
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const IDX = readFileSync(join(ROOT, "index.js"), "utf8");
const CLIENT = readFileSync(join(ROOT, "client", "index.js"), "utf8");

let assertions = 0;
let failed = 0;
const ok = (cond, what, note = "") => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${what}${note ? ` —— ${note}` : ""}`);
	}
};
const eq = (what, actual, expected) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)},实得 ${JSON.stringify(actual)}`);
const countOf = (text, needle) => text.split(needle).length - 1;
const has = (what, text, needle) => ok(text.includes(needle), `${what} 应含 ${JSON.stringify(needle)}`);
const lacks = (what, text, needle) => ok(!text.includes(needle), `${what} 不该再含 ${JSON.stringify(needle)}`);

/* 局部重绘那句必填建议（m00896 问题② 的原文，插件长期要求，任何改写都算红）。 */
const SUGGEST = "如果你想更精准地重绘/编辑指定区域，我也可以给你一个编辑区，你（用户）来画出区域后我来执行局部重绘";
const AUTO = "按「这条条目 + 这张原图」从插件蒙版库自动取回";
const NOSELF = "绝不自己拼蒙版文件名";

/* 注册顺序实测：comfyui:assets → comfyui:parameters → comfy_inspect → comfy_tts_form → comfy_generate
   → comfy_edit → comfy_outpaint → comfy_inpaint → comfy_video。切片必须从起始锚点【之后】找结束锚点。 */
const section = (startLiteral, endLiteral, span = 40000) => {
	const s = IDX.indexOf(startLiteral);
	if (s < 0) return "";
	const e = IDX.indexOf(endLiteral, s + startLiteral.length);
	return e < 0 ? IDX.slice(s, s + span) : IDX.slice(s, e);
};
/* 一个 section 里的【工具描述】字面量：description: 之后第一个双引号串（源码里它是单行），按转义扫收尾。
   返回 raw（含 \\" 这种转义）与 un（把 \\" 还原成 " 以便按人话断言）。 */
const descOf = (sec) => {
	const d = sec.indexOf("description:");
	if (d < 0) return { raw: "", un: "" };
	const open = sec.indexOf('"', d);
	if (open < 0) return { raw: "", un: "" };
	let j = open + 1;
	while (j < sec.length) {
		if (sec[j] === "\\") {
			j += 2;
			continue;
		}
		if (sec[j] === '"') break;
		j += 1;
	}
	const raw = sec.slice(open + 1, j);
	return { raw, un: raw.replace(/\\"/g, '"').replace(/\\'/g, "'") };
};
/* 顶层 `const NAME = { ... };` 那一整行（这几枚 schema 常量都是单行字面量）。用于钉常量自己的文案；
   整行取，不去找 `};`：SIZE_PARAM 与 EDIT_SIZE_PARAM 相邻，跨行扫会把下一枚一起吃进来（实测会把
   编辑的空参规则算到 SIZE_PARAM 头上）。行尾不是 `};` 就说明有人把它拆成多行 —— 那条断言会红，
   改的人回来把这里一起改。 */
const constBlock = (name) => {
	const s = IDX.indexOf(`const ${name} = {`);
	if (s < 0) return "";
	const lineStart = IDX.lastIndexOf("\n", s) + 1;
	let lineEnd = IDX.indexOf("\n", s);
	if (lineEnd < 0) lineEnd = IDX.length;
	return IDX.slice(lineStart, lineEnd);
};
/* 某符号在源码里的每一次出现是否都落在「撤掉说明」附近：撤掉展示后，注释里留一份「为什么撤掉」是允许的，
   但代码里不能再有引用。做法：每次出现前后各取一段窗口，窗口里必须出现 0.9.8 需求① 那条说明的标记。
   （不用「行首是不是注释符」那种判法：块注释的续行不带 `*`，那样会误红。） */
const allHitsAreRemovalNotes = (src, needle, marker = "0.9.8 需求①") => {
	const hits = [];
	for (let i = src.indexOf(needle); i >= 0; i = src.indexOf(needle, i + needle.length)) hits.push(i);
	if (hits.length === 0) return { hits: 0, bad: 0 };
	const bad = hits.filter((i) => {
		const from = Math.max(0, i - 400);
		return !src.slice(from, i + 200).includes(marker);
	}).length;
	return { hits: hits.length, bad };
};

const inspectSec = section('name: "comfy_inspect",', 'name: "comfy_tts_form",');
const editSec = section('name: "comfy_edit",', 'name: "comfy_outpaint",');
const inpaintSec = section('name: "comfy_inpaint"', "async execute(args, exec)");
const discipline = section('name: "comfyui:parameters"', 'name: "comfy_inspect",');
const inspectDesc = descOf(inspectSec);
const editDesc = descOf(editSec);
const inpaintDesc = descOf(inpaintSec);

/* ================= §0 锚点自己先绿（空串 = 上面那种假红） ================= */
ok([inspectSec, editSec, inpaintSec, discipline].every((s) => s.length > 2000), "四段锚点都切到实质内容", [inspectSec, editSec, inpaintSec, discipline].map((s) => s.length).join("/"));
ok(inspectDesc.raw.length > 3000 && editDesc.raw.length > 800 && inpaintDesc.raw.length > 800, "三段 description 字面量都取到了", [inspectDesc.raw.length, editDesc.raw.length, inpaintDesc.raw.length].join("/"));

/* ================= §1 需求②：参考图生图在 comfy_inspect 里先当编辑 ================= */
const ruleAt = inspectDesc.un.indexOf("参考图生图先当编辑（0.9.8 需求②");
ok(ruleAt > 0 && ruleAt < 400, "comfy_inspect 描述开头（选 kind 之前）就写这条规则", `offset=${ruleAt}`);
has("comfy_inspect 需求② 规则", inspectDesc.un, '请查 kind="edit"，并用 comfy_edit 执行');
has("comfy_inspect 需求② 规则：参考图原样传 image", inspectDesc.un, "把那张参考图原样传成 `image`");
has("comfy_inspect 需求② 规则：禁止查文生图", inspectDesc.un, '**不要**查 kind="image"');
has("comfy_inspect 需求② 规则：不许先枚举 image 条目", inspectDesc.un, "更不要先枚举、列举 kind=image 的文生图条目");
has("comfy_inspect 需求② 规则：唯一例外是无参考图的文生图", inspectDesc.un, "只有用户明确表示不用那张参考图");
has("comfy_inspect 需求② 规则：非思考模式同样成立", inspectDesc.un, "没有思考过程的那一发也一样");
has("comfy_inspect 需求② 规则点名「生成一张xxx图」这类措辞", inspectDesc.un, "「生成一张xxx图」");
eq("需求② 这条规则全档案只写一处（不复制成两份）", countOf(IDX, "参考图生图先当编辑（0.9.8 需求②"), 1);

/* ================= §2 需求③：选型正典搬到 comfy_inspect，comfy_edit 只留建议提醒 ================= */
has("comfy_inspect 选型段自称正典", inspectDesc.un, "选型正典");
has("comfy_inspect 正典给出「改一下这张图」默认走 edit", inspectDesc.un, "「改一下这张图」");
has("comfy_inspect 正典：重绘图片中的xxx → comfy_edit 全图编辑", inspectDesc.un, "全图编辑是默认路径");
has("comfy_inspect 正典：扩边归 comfy_outpaint", inspectDesc.un, "扩一点边 / 补一点背景");
has("comfy_inspect 正典：inpaint 不是「重绘」的默认入口", inspectDesc.un, "kind=inpaint 的条目**不是**「重绘」的默认入口");
has("comfy_inspect 正典仍带蒙版入口标记口径", inspectDesc.un, "[蒙版入口: #2.masks]");
has("comfy_inspect 正典仍带无蒙版落点那条", inspectDesc.un, "[无蒙版入口]");
has("comfy_inspect 正典也写自动取回蒙版", inspectDesc.un, AUTO);
has("comfy_inspect 正典也写绝不自拼文件名", inspectDesc.un, NOSELF);
has("comfy_inspect 正典也带必填建议句", inspectDesc.un, SUGGEST);
eq("comfy_edit 描述里不再有旧的「全图编辑 vs 局部重绘」选型大标题", countOf(editDesc.un, "全图编辑 vs 局部重绘"), 0);
// 全档案只剩一处：常驻参数纪律段里那句【指针】（「…怎么选，正典在 comfy_inspect 的 description 里」），
// 不是搬回去的选型块 —— 所以只准出现一次，而且必须跟 0.9.8 那条指针词连着出现。
eq("「全图编辑 vs 局部重绘」全档案只剩常驻段那一处指针", countOf(IDX, "全图编辑 vs 局部重绘"), 1);
has("那一处指针紧跟「选型判点搬到哪了」这条 0.9.8 说明", IDX, "选型判点搬到哪了（0.9.8 需求③）：「全图编辑 vs 局部重绘」怎么选");
ok([discipline, inspectDesc.un, inpaintDesc.un].map((s) => countOf(s, "全图编辑 vs 局部重绘")).join(",") === "1,0,0", "旧标题只剩常驻段指针一处（inspect / inpaint 都没被污染）", [discipline, inspectDesc.un, inpaintDesc.un].map((s) => countOf(s, "全图编辑 vs 局部重绘")).join(","));
lacks("comfy_edit 描述不再自己讲选型细则（不写 inpaint 的蒙版库口径）", editDesc.un, AUTO);
lacks("comfy_edit 描述不含 inpaint 工具自己的开场门", editDesc.un, "什么时候才该用这个工具");
has("comfy_edit 只留一句选型提醒并指向 comfy_inspect", editDesc.un, "选型提醒（0.9.8 需求③");
has("comfy_edit 的提醒指向 comfy_inspect", editDesc.un, "comfy_inspect");
has("comfy_edit 仍保留必填建议句（一字不差）", editDesc.un, SUGGEST);
has("comfy_edit 仍禁止追问位置", editDesc.un, "**不要**为此追问 xxx 在画面哪里");
has("comfy_edit 仍保留「重绘图片中的xxx」默认走全图编辑", editDesc.un, "「重绘图片中的xxx」");
has("comfy_edit 仍保留「明确提局部重绘才走 comfy_inpaint」这条安全边界", editDesc.un, "才走 comfy_inpaint");
// 局部重绘在 comfy_edit 里只剩三处：选型指针那一句、明确触发词那一句、必填建议句的收尾（不再成段）。
ok(countOf(editDesc.un, "局部重绘") <= 3 && countOf(editDesc.un, "comfy_inpaint") === 1, "comfy_edit 里选型只剩这一句（局部重绘 ≤3 次、comfy_inpaint 恰好 1 次）", `局部重绘=${countOf(editDesc.un, "局部重绘")},comfy_inpaint=${countOf(editDesc.un, "comfy_inpaint")}`);
ok(editDesc.raw.length > 1200 && editDesc.raw.length < 2400, "comfy_edit 描述没有再膨胀回去（0.9.6 口径 2162 字符，选型段搬走后加的是宽高规则）", `实得=${editDesc.raw.length}`);
eq("inpaint 描述里「什么时候才该用这个工具」只剩它自己一处", countOf(IDX, "什么时候才该用这个工具"), 1);

/* ================= §3 需求①：comfy_edit 的 size 换成 EDIT_SIZE_PARAM（提示传分辨率 + 空参条件） ================= */
eq("comfy_edit 用的是 EDIT_SIZE_PARAM", countOf(IDX, "size: EDIT_SIZE_PARAM,"), 1);
eq("comfy_generate 仍是 SIZE_PARAM（文生图口径没被顺手改）", countOf(IDX, "size: SIZE_PARAM,"), 1);
ok(editSec.includes("size: EDIT_SIZE_PARAM,"), "EDIT_SIZE_PARAM 挂在 comfy_edit 的 parameters 上");
const editSize = constBlock("EDIT_SIZE_PARAM");
const sizeParam = constBlock("SIZE_PARAM");
ok(editSize.length > 400 && sizeParam.length > 400, "两枚 size schema 常量都取到了整块", `${editSize.length}/${sizeParam.length}`);
has("EDIT_SIZE_PARAM 要求把用户说过的宽高传上", editSize, "PASS IT whenever the user stated an output width/height or a ratio");
has("EDIT_SIZE_PARAM 明说插件不替模型选尺寸", editSize, "the plugin will not pick a size for you");
has("EDIT_SIZE_PARAM 给出空参的唯一条件", editSize, "Leave `size` empty ONLY when");
has("EDIT_SIZE_PARAM 空参条件带「将这张图xxxx」", editSize, "「将这张图xxxx」");
has("EDIT_SIZE_PARAM 空参条件带「在此图基础上xxxx」", editSize, "「在此图基础上xxxx」");
has("EDIT_SIZE_PARAM 空参条件带「尺寸不变」这一类", editSize, "在原图上改成xxx，尺寸不变");
has("EDIT_SIZE_PARAM 写明空参以图1 像素尺寸为基准", editSize, "the plugin takes the pixel size of image 1 (the main `image`) as the base");
has("SIZE_PARAM 说明自己是文生图口径", sizeParam, "text-to-image");
has("SIZE_PARAM 把编辑口径指给 EDIT_SIZE_PARAM", sizeParam, "comfy_edit has its own size text (EDIT_SIZE_PARAM)");
lacks("SIZE_PARAM 不再混进编辑的空参规则", sizeParam, "在此图基础上");
has("comfy_edit 描述也写了同一套宽高规则（中文侧）", editDesc.un, "尺寸与宽高（0.9.8 需求①");
has("comfy_edit 描述：留空以图1 尺寸为入参基准", editDesc.un, "留空时插件以图1（`image`，主图）自己的像素尺寸作为入参基准");

/* ================= §4 需求①：「[基于主图尺寸]」这套识别在 index.js / client 全部撤掉 ================= */
eq("index.js 里 mainImageSized 归零（目录行 / 渲染行 / facts 都不再带）", countOf(IDX, "mainImageSized"), 0);
eq("index.js 里 catalogMainImageMark 归零（整枚函数已删）", countOf(IDX, "catalogMainImageMark"), 0);
eq("index.js 里 mainImageSizeOf( 调用归零", countOf(IDX, "mainImageSizeOf("), 0);
ok(!/import\s*\{[^}]*MAIN_IMAGE_SIZE_MARK[^}]*\}\s*from/.test(IDX), "workflows.js 的 import 里不再带 MAIN_IMAGE_SIZE_MARK");
for (const [needle, want] of [["MAIN_IMAGE_SIZE_MARK", 1], ["[基于主图尺寸]", 1], ["mainImageSizeOf", 1], ["基于主图尺寸", 4]]) {
	const r = allHitsAreRemovalNotes(IDX, needle);
	ok(r.bad === 0 && r.hits === want, `index.js 里 ${JSON.stringify(needle)} 的每次出现都落在 0.9.8 需求① 的撤掉说明里（代码引用归零）`, `hits=${r.hits}(期望 ${want}),窗口没命中=${r.bad}`);
}
lacks("WORKFLOW_PARAM 文案不再教模型看「基于主图尺寸」标记", constBlock("WORKFLOW_PARAM"), "基于主图尺寸");
has("WORKFLOW_PARAM 仍保留改写链旁路口径（没被顺手删）", constBlock("WORKFLOW_PARAM"), "含改写链，运行时旁路");
lacks("常驻参数纪律段的标记列表里不再有 [基于主图尺寸]", discipline, "([基于主图尺寸]");
has("常驻参数纪律段的标记列表仍带 mp/count 与改写链", discipline, "([mp=… count=…] / [含改写链，运行时旁路])");
lacks("常驻参数纪律段不再有「基于主图尺寸」那条纪律", discipline, "基于主图尺寸");
eq("client/index.js 不再定义 mainImageSizeChipOf", countOf(CLIENT, "const mainImageSizeChipOf"), 0);
eq("client/index.js 不再定义 MAIN_IMAGE_SIZE_FALLBACK_NOTE", countOf(CLIENT, "const MAIN_IMAGE_SIZE_FALLBACK_NOTE"), 0);
eq("client/index.js 卡片第二行不再推 main-size chip", countOf(CLIENT, 'key: "main-size"'), 0);
for (const [needle, want] of [["mainImageSized", 1], ["主图定尺寸", 3]]) {
	const r = allHitsAreRemovalNotes(CLIENT, needle);
	ok(r.bad === 0 && r.hits === want, `client/index.js 里 ${JSON.stringify(needle)} 的每次出现都落在撤掉说明里（chip 与判定函数归零）`, `hits=${r.hits}(期望 ${want}),窗口没命中=${r.bad}`);
}

/* ================= §5 需求③：常驻 system prompt 只留安全边界，选型指向 comfy_inspect ================= */
has("常驻段仍带英文 Inpaint gating（蒙版安全边界没降级）", discipline, "Inpaint gating (0.9.6 需求②)");
has("常驻段仍写蒙版与主图同像素、白=重绘", discipline, "white = repaint");
has("常驻段仍写自动取回 / 不自拼文件名（中英两处各一次）", discipline, AUTO);
has("常驻段仍带必填建议句", discipline, SUGGEST);
has("常驻段把选型判点指向 comfy_inspect", discipline, "选型判点搬到哪了（0.9.8 需求③");
has("常驻段的指针写明正典在 comfy_inspect 描述里", discipline, "comfy_inspect");
lacks("常驻段不再重复整段 0.9.6 局部重绘选型纪律", discipline, "局部重绘的选型纪律（0.9.6 真机 m00896 问题②，这段常驻");
eq("必填建议句全档案仍 4 处（inspect / edit / inpaint / 常驻）", countOf(IDX, SUGGEST), 4);
eq("四处各恰好一次", [inspectDesc.un, editDesc.un, inpaintDesc.un, discipline].map((s) => countOf(s, SUGGEST)).join(","), "1,1,1,1");
eq("自动取回口径 0.9.8 起三处（常驻 + inspect + inpaint）", countOf(IDX, AUTO), 3);
eq("不自拼文件名口径同样三处", countOf(IDX, NOSELF), 3);
// 0.9.11 R4/R5 换钉（与 tests/verify-0.9.6-inpaint-tool.mjs §4 那条同一个口径，两处都钉 = 已知重复）：
// 「不带 mask」2 ⇒ 4：两处调用指引（inspect + inpaint）照旧各写正反两面，多出的两处在运行期文案
// （preview 未命中蒙版的 note、execute 缺 mask 的硬错），它们把「preview:true 会调起蒙版编辑器」写成出路。
eq("「不带 mask」四处（两处指引 + 两条 R4/R5 运行期文案）与「才传 mask」两处（只有指引写）", [countOf(IDX, "不带 mask"), countOf(IDX, "才传 mask")].join(","), "4,2");

/* ================= §7 0.9.11 t9：质量词从八块静态文案里撤干净，只留「按条目下发」的指针 =================
   病灶：comfy_generate / comfy_edit / comfy_inpaint 的 prompt 参数描述里挂着「flux 家族要带常见质量词，
   如 masterpiece、high quality」，而本机 store 里的条目（minimax-h3 / qwen / krea2）没有一条是 flux ——
   模型就照着静态描述往不吃质量词的模型上塞。0.9.11 把它从静态文案撤走，改由 comfy_inspect 逐条带
   promptQualityNote（门：family==="flux" × kind ∈ image/edit/inpaint，在 lib/inspect.js）。
   这一段钉的是【schema 面】：八块里 0 句质量词、三块各 1 句指针、五块 0 句指针。
   （门与渲染文本的行为面不在这里，见 tests/verify-0.9.11-quality-scope.mjs。） */
const GEN_SEC = section('name: "comfy_generate",', 'name: "comfy_edit",');
const VIDEO_SEC = section('name: "comfy_video",', 'name: "comfy_upscale",');
/* comfy_upscale 是最后一个注册的工具，没有后继锚点 ⇒ 走 section 的 span 兜底（找不到结束锚点就取 40000 字符）。 */
const UPSCALE_SEC = section('name: "comfy_upscale",', "§§没有这枚结束锚点§§");
const SECS8 = [["comfy_inspect", inspectSec], ["comfy_tts_form", section('name: "comfy_tts_form",', 'name: "comfy_generate",')], ["comfy_generate", GEN_SEC], ["comfy_edit", editSec], ["comfy_outpaint", section('name: "comfy_outpaint",', 'name: "comfy_inpaint"')], ["comfy_inpaint", inpaintSec], ["comfy_video", VIDEO_SEC], ["comfy_upscale", UPSCALE_SEC]];
ok(SECS8.every(([, sec]) => sec.length > 800), "§7 八块都切到实质内容（空切片会让下面的 0 命中变成假绿）", SECS8.map(([toolOfSec, secOfSec]) => `${toolOfSec}=${secOfSec.length}`).join(" "));
for (const [toolOfSec, secOfSec] of SECS8) {
	for (const needle of ["masterpiece", "high quality", "flux 家族", "质量词，如"]) {
		eq(`§7 ${toolOfSec} 段内 0 处「${needle}」（静态描述不向任何家族要求质量词）`, countOf(secOfSec, needle), 0);
	}
}
eq("§7 index.js 全文 masterpiece 归零", countOf(IDX, "masterpiece"), 0);
eq("§7 index.js 全文 high quality 归零", countOf(IDX, "high quality"), 0);
const POINTER9 = "质量词这类按模型家族才不同的东西不在这里写死";
const POINTER_WANT = { comfy_generate: 1, comfy_edit: 1, comfy_inpaint: 1, comfy_inspect: 0, comfy_tts_form: 0, comfy_outpaint: 0, comfy_video: 0, comfy_upscale: 0 };
for (const [toolOfSec, secOfSec] of SECS8) {
	eq(`§7 ${toolOfSec} 段内指针句次数（只有会带该字段的三块写）`, countOf(secOfSec, POINTER9), POINTER_WANT[toolOfSec]);
}
eq("§7 指针句全档案恰好 3 处", countOf(IDX, POINTER9), 3);
// 指针挂在 prompt 参数的 description 上（不是散在代码或注释里），且同一段里英文优先句照旧留着。
for (const toolOfSec of ["comfy_generate", "comfy_edit", "comfy_inpaint"]) {
	const secOfSec = SECS8.find(([toolName]) => toolName === toolOfSec)[1];
	const promptLine = secOfSec.split("\n").filter((line) => line.includes("prompt: {") && line.includes(POINTER9));
	eq(`§7 ${toolOfSec} 的指针在 prompt 参数的 description 里（单行字面量，改文案不会改到别处）`, promptLine.length, 1);
	has(`§7 ${toolOfSec} 的英文优先句没被顺手删（0.9.10 需求2 仍在）`, secOfSec, "优先用英文书写");
}
// 本轮的标记只挂本轮改的三块，别的工具描述没被动过（改动面可核对）。
eq("§7 本轮标记只出现在三块里", [countOf(GEN_SEC, "【0.9.11 质量词门控】"), countOf(editSec, "【0.9.11 质量词门控】"), countOf(inpaintSec, "【0.9.11 质量词门控】")].join(","), "1,1,1");
for (const [toolOfSec, secOfSec] of SECS8.filter(([toolName]) => !["comfy_generate", "comfy_edit", "comfy_inpaint"].includes(toolName))) {
	eq(`§7 ${toolOfSec} 段内不带本轮标记（描述未被触碰）`, countOf(secOfSec, "0.9.11 质量词门控"), 0);
}
eq("§7 comfy_inspect 的 render 走按条目助手（模型看到的目录文本可按条断言）", countOf(IDX, "inspectEntryRenderText(row, stars)"), 1);

/* ================= §6 需求④：启动不再自动迁移（静态面；行为面见 verify-yaml-migration §4） ================= */
eq("index.js 里没有任何 migrateYamlWorkflows( 调用", countOf(IDX, "migrateYamlWorkflows("), 0);
ok(!/for \(const row of migrateYamlWorkflows/.test(IDX), "apply() 里那段启动迁移循环已删除");
has("workflow-migrate 的 import 仍保留 seedZhMapFromLegacy（只摘掉迁移那一枚）", IDX, 'import { seedZhMapFromLegacy } from "./lib/workflow-migrate.js";');
has("config.workflows 字段保留但写明被忽略", IDX, "DEPRECATED (0.9.8 需求④)");
has("config.workflows 文案点名 qwen2.1 复活这件事", IDX, "re-add qwen2.1 / qwen2.1-edit on every boot");

console.log(`verify-0.9.8-schema-inspect: ${assertions} assertions, ${failed} failed`);
if (failed > 0) process.exit(1);
console.log("ALL PASS — 0.9.8 需求①②③④（schema / 提示 / 展示符号 / 启动迁移）");
