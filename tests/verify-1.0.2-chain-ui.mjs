#!/usr/bin/env node
/*
 * verify-1.0.2-chain-ui.mjs —— 1.0.2 R2（T5）：局部重绘卡片抽屉里那颗「换链」的【客户端】契约网
 *
 * 为什么要这张网（设计文档 docs/1.0.2-chain-replacement-design.md §5.3 的六条验收）：
 *   服务端（t3）已经能把一条局部重绘条目在两套 Qwen 蒙版处理链之间成对换（放大链＋回补链），但入口只有
 *   一发 HTTP。用户看不见、也点不到，就等于没有这条出路：链缺节点类时他会看到「这条工作流缺节点」，
 *   不知道点一下就能换到另一套。R2 要的是【带链标签的 inpaint 卡片抽屉里那颗按钮】＋【三态回执说实话】。
 *
 * 这张网钉的是：判定表（谁该有按钮、谁不该有）、目标链文案、POST 体形状（不带 target／action）、
 * 回执读成结构（成功／本来就是那一套／失败三态各自的真话，失败必须原样带出服务端中文）、busy 防重入、
 * 成功才刷新列表、按钮宽度与无障碍名、以及【真挂载】那一节（0.9.6 t33 那两条真机崩溃的形状：
 * hook 挂在条件出口之后 ⇒「Rendered fewer hooks」；常量搬到抽屉调用之后 ⇒ TDZ ReferenceError。
 * 切片求值不按声明顺序跑，那种事故会从切片里漏出去 ⇒ §9 把整个工厂体在桩环境里真求值）。
 *
 * 服务端契约（t3 现势）：POST /comfyui/workflows/inpaint-chain，体 {name} ⇒ 服务端在两套之间切；
 * 成功 200 {switched:true,from,to,chain,tags,notes,bindings,overridden,graphFile}；幂等 200 {switched:false,
 * alreadyChained:true,…}；拒绝 400/404/500/502 ＋ body {error:"中文"}。两串链标签必须与
 * lib/workflows.js:1605 的 INPAINT_CHAIN_TAGS 逐字一致 ⇒ §1 把两边同串钉住（漂了就红，别靠人记住）。
 *
 * 用法：node tests/verify-1.0.2-chain-ui.mjs            # 必须 exit 0
 *       node tests/verify-1.0.2-chain-ui.mjs --src=副本  # 反向自变异时跑改动副本（§10 会说明该红哪几条）
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ROUTE_BASE_MODULE = await import(pathToFileURL(join(import.meta.dirname, "..", "lib", "http.js")).href);
const LIB_WORKFLOWS_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "workflows.js"), "utf8");
const LIB_ROUTES_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "routes", "workflows.js"), "utf8");

const SRC_FLAG = "--src=";
const srcArg = process.argv.find((item) => item.startsWith(SRC_FLAG));
const CLIENT_PATH = srcArg ? srcArg.slice(SRC_FLAG.length) : join(import.meta.dirname, "..", "client", "index.js");
const CLIENT_SRC = readFileSync(CLIENT_PATH, "utf8");
console.log(`client source: ${CLIENT_PATH} (${CLIENT_SRC.length} chars)`);

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (got, want, what) => ok(Object.is(got, want), `${what}（期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}）`);
const section = (title) => console.log(`\n--- ${title} ---`);
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
const plain = stripComments(CLIENT_SRC);
/* 换链那一发绝不能留下未处理的 rejection（用户看不见，但 DevTools 里一堆红＝契约没写完）。 */
let unhandled = 0;
process.on("unhandledRejection", (reason) => {
	unhandled += 1;
	console.error(`UNHANDLED REJECTION: ${reason && reason.message ? reason.message : String(reason)}`);
});

/* ---------- §0 源码切片：锚点是现成代码，不是行号 ---------- */
section("0. 两段实现都切得出来，而且【段位】对（我的段必须在 0.9.6 那段之前，否则那份的桩求值读到我的 useState）");
const cut = (from, to, what) => {
	const start = CLIENT_SRC.indexOf(from);
	if (start < 0) {
		ok(false, `切片起点找不到：${from}（${what}）`);
		return "";
	}
	const end = CLIENT_SRC.indexOf(to, start + from.length);
	if (end < 0) {
		ok(false, `切片终点找不到：${to}（${what}）`);
		return "";
	}
	return CLIENT_SRC.slice(start, end);
};
const MODULE_SRC = cut("const INPAINT_CHAIN_ROUTE =", "const OUTPAINT_FORM_COUNT_MIN = 1;", "模块级换链词汇与纯函数");
const PANEL_SRC = cut('const [chainSwitchBusyName, setChainSwitchBusyName] = useState("");', 'const [chainBusyName, setChainBusyName] = useState("");', "面板级换链段（三枚 hook ＋ 提交器 ＋ 两枚渲染器）");
for (const needle of ["const chainTagOf = ", "const inpaintChainSwitchAvailable = ", "const inpaintChainSwitchBodyOf = ", "const inpaintChainSwitchOutcomeOf = ", "const inpaintChainSwitchNoteOf = "]) {
	ok(MODULE_SRC.includes(needle), `0.${needle.trim()} 住在模块级那段里（抽屉与提交器都靠它，纯函数不在面板里 ⇒ 这张网能单独钉判定表）`);
}
for (const needle of ["const switchInpaintChain = async (entry) => {", "const renderInpaintChainAction = (entry) =>", "const renderInpaintChainNote = (entry) => {", 'chainSwitchBusyRef.current !== ""']) {
	ok(PANEL_SRC.includes(needle), `0.${needle.trim().slice(0, 30)} 住在面板级那段里`);
}
{
	const mine = CLIENT_SRC.indexOf('const [chainSwitchBusyName, setChainSwitchBusyName] = useState("");');
	const theirs = CLIENT_SRC.indexOf('const [chainBusyName, setChainBusyName] = useState("");');
	ok(mine > 0 && theirs > 0 && mine < theirs, `0.段位：R2 那段（@${mine}）在 0.9.6「增链」那段（@${theirs}）【之前】——那份的切片终点锚停在那段之后，把它夹在中间它的桩就会读到我的 useState（本任务实测过一次：ReferenceError: useState is not defined）`);
}

/* ---------- §1 词表同源：两串链标签与那条路由，客户端与服务端必须是同一串 ---------- */
section('1. 标签词表与路由：客户端写死的两串必须与 lib 里那两串逐字一致（漂了就红，不靠人记住）');
const api = new Function(`${MODULE_SRC}\nreturn { INPAINT_CHAIN_ROUTE, INPAINT_CHAIN_TAG_GOOHAI, INPAINT_CHAIN_TAG_LAYERSTYLE, INPAINT_CHAIN_TAGS, INPAINT_CHAIN_VARIANTS, INPAINT_CHAIN_VARIANT_LABELS, INPAINT_CHAIN_SWITCH_LABEL, INPAINT_CHAIN_DEV_NOTE };`)();
eq(api.INPAINT_CHAIN_TAG_GOOHAI, "Goohai蒙版处理", "1.1) Goohai 那串标签的现势写法");
eq(api.INPAINT_CHAIN_TAG_LAYERSTYLE, "Layerstyle蒙版处理", "1.2) Layerstyle 那串标签的现势写法");
{
	const libTagBlock = /export const INPAINT_CHAIN_TAGS = Object\.freeze\(\{([\s\S]*?)\}\);/.exec(LIB_WORKFLOWS_SRC);
	ok(libTagBlock !== null, "1.3) 服务端 lib/workflows.js 里那块 INPAINT_CHAIN_TAGS 锚得到（不在测试里抄字段清单，抄的那份会跟内核漂）");
	const libGoohai = /goohai:\s*"([^"]+)"/.exec(libTagBlock ? libTagBlock[1] : "");
	const libLayerstyle = /layerstyle:\s*"([^"]+)"/.exec(libTagBlock ? libTagBlock[1] : "");
	eq(libGoohai ? libGoohai[1] : null, api.INPAINT_CHAIN_TAG_GOOHAI, "1.4) 服务端 goohai 标签 ＝ 客户端那串（一字不差，含没有空格的写法）");
	eq(libLayerstyle ? libLayerstyle[1] : null, api.INPAINT_CHAIN_TAG_LAYERSTYLE, "1.5) 服务端 layerstyle 标签 ＝ 客户端那串");
}
{
	const wantRoute = `${ROUTE_BASE_MODULE.ROUTE_BASE}/workflows/inpaint-chain`;
	eq(api.INPAINT_CHAIN_ROUTE, wantRoute, `1.6) 客户端打的路径 ＝ 服务端注册的那条（ROUTE_BASE 取自 lib/http.js，不写死 /comfyui）`);
	ok(LIB_ROUTES_SRC.includes("/workflows/inpaint-chain"), "1.7) 服务端路由表里也写着这条路径（改名两边都会红；拼出来的那条已由 1.6 钉成一模一样）");
}
eq(Object.keys(api.INPAINT_CHAIN_TAGS).sort().join(","), "goohai,layerstyle", "1.8) 词表只有两套（第三套链要改代码，不能靠前端猜）");
eq(api.INPAINT_CHAIN_VARIANTS.join(","), "goohai,layerstyle", "1.9) 词表顺序就是 chainTagOf 认不出 stamp 时的先后");
eq(api.INPAINT_CHAIN_SWITCH_LABEL, "换链", "1.10) 按钮字面文案（§5.2：两个字，24px 的格子塞得下）");
ok(api.INPAINT_CHAIN_DEV_NOTE.includes("开发通道条目") && api.INPAINT_CHAIN_DEV_NOTE.includes("覆盖记录"), "1.11) dev 条目那句覆盖记录说明在，且写在常量里（不是散在 JSX 里的裸串）");

/* ---------- §2 判定表：谁该有那颗按钮 ---------- */
section("2. chainTagOf ＋ inpaintChainSwitchAvailable：只有「局部重绘 ＋ 盘上条目 ＋ 带链标签」才出现按钮");
const judge = new Function(`${MODULE_SRC}\nreturn { chainTagOf, inpaintChainVariantOfTag, inpaintChainTargetVariantOf, inpaintChainTagMissingOf, inpaintChainSwitchAvailable };`)();
const E = (over) => ({ name: "entry", kind: "inpaint", source: "store", tags: [], ...over });
{
	const rows = [
		["2.1 inpaint ＋ Goohai 标签 ＋ store 条目", E({ tags: [api.INPAINT_CHAIN_TAG_GOOHAI] }), true],
		["2.2 inpaint ＋ Layerstyle 标签 ＋ store 条目", E({ tags: [api.INPAINT_CHAIN_TAG_LAYERSTYLE] }), true],
		["2.3 dev 通道条目（只读徽标不影响换链：服务端写用户区覆盖）", E({ source: "dev", tags: [api.INPAINT_CHAIN_TAG_GOOHAI] }), true],
		["2.4 没有链标签的 inpaint 条目（自带链但没打标签的第三方图也一样）", E({ tags: ["别的"] }), false],
		["2.5 只有插件链元数据、tags 里没有标签 ⇒ 按钮出现，服务端换链时补标签", E({ tags: [], inpaintChain: { variant: api.INPAINT_CHAIN_TAG_LAYERSTYLE && "layerstyle" } }), true],
		["2.6 图片编辑那一类不带这颗按钮（R2 只做局部重绘抽屉）", E({ kind: "edit", tags: [api.INPAINT_CHAIN_TAG_GOOHAI] }), false],
		["2.7 扩图那一类也不带（那条自己的「增链」图案是 0.9.6 的事）", E({ kind: "outpaint", tags: [api.INPAINT_CHAIN_TAG_GOOHAI] }), false],
		["2.8 生图／TTS／高清放大同理不带", E({ kind: "image", tags: [api.INPAINT_CHAIN_TAG_LAYERSTYLE] }), false],
		["2.9 内嵌默认条目（builtin）没有这张图可改 ⇒ 不放按钮", E({ source: "builtin", tags: [api.INPAINT_CHAIN_TAG_GOOHAI] }), false],
		["2.10 配置文件来源的条目（settings.json 里的 workflow）也一样不放", E({ source: "config", tags: [api.INPAINT_CHAIN_TAG_GOOHAI] }), false],
		["2.11 source 缺失（旧列表行、或不是 store 的行）⇒ 不放，别赌", E({ source: undefined, tags: [api.INPAINT_CHAIN_TAG_GOOHAI] }), false],
		["2.12 标签满 8 枚也照样给按钮：能不能加标签由服务端判（400 会原样讲出来），前端不预判", E({ tags: [api.INPAINT_CHAIN_TAG_GOOHAI, "t2", "t3", "t4", "t5", "t6", "t7", "t8"] }), true],
		["2.13 空条目／null 不炸", null, false],
	];
	for (const [label, entry, want] of rows) eq(judge.inpaintChainSwitchAvailable(entry), want, label);
}
{
	eq(judge.chainTagOf(E({ tags: [api.INPAINT_CHAIN_TAG_LAYERSTYLE] })), api.INPAINT_CHAIN_TAG_LAYERSTYLE, "2.14) chainTagOf 读 tags 里的链标签");
	eq(judge.chainTagOf(E({ tags: ["别的"], inpaintChain: { variant: "goohai" } })), api.INPAINT_CHAIN_TAG_GOOHAI, "2.15) tags 里没有时 stamp 补位");
	eq(judge.chainTagOf(E({ tags: [api.INPAINT_CHAIN_TAG_LAYERSTYLE, api.INPAINT_CHAIN_TAG_GOOHAI], inpaintChain: { variant: "layerstyle" } })), api.INPAINT_CHAIN_TAG_LAYERSTYLE, "2.16) 两套标签都在：stamp 说了算（元数据与图核对过，比标签可信）");
	eq(judge.chainTagOf(E({ tags: [api.INPAINT_CHAIN_TAG_LAYERSTYLE, api.INPAINT_CHAIN_TAG_GOOHAI] })), api.INPAINT_CHAIN_TAG_GOOHAI, "2.17) 两套标签都在、又没有 stamp：按词表顺序取（与用户排 tags 的先后无关——这是对文档「数组里第一个」的有意收紧）");
	eq(judge.chainTagOf(E({ tags: ["别的"] })), null, "2.18) 认不出就是 null，绝不猜");
	eq(judge.chainTagOf(E({ tags: [], inpaintChain: { variant: "nope" } })), null, "2.19) stamp 里 variant 不在词表里也不算链（服务端 sanitize 同样会剥掉它）");
	eq(judge.inpaintChainVariantOfTag(api.INPAINT_CHAIN_TAG_GOOHAI), "goohai", "2.20) 标签 → 键");
	eq(judge.inpaintChainVariantOfTag("#Goohai蒙版处理"), null, "2.21) 卡面上那枚 chip 带前缀 #，比对的是 tags 原串，不是渲染后的文本");
	eq(judge.inpaintChainTargetVariantOf(E({ tags: [api.INPAINT_CHAIN_TAG_GOOHAI] })), "layerstyle", "2.22) Goohai 的目标是 Layerstyle");
	eq(judge.inpaintChainTargetVariantOf(E({ tags: [api.INPAINT_CHAIN_TAG_LAYERSTYLE] })), "goohai", "2.23) Layerstyle 的目标是 Goohai");
	eq(judge.inpaintChainTargetVariantOf(E({ tags: [] })), null, "2.24) 认不出链就没有目标");
	eq(judge.inpaintChainTagMissingOf(E({ tags: [], inpaintChain: { variant: "goohai" } })), true, "2.25) 有 stamp 没标签 ⇒ title 要提示补标签");
	eq(judge.inpaintChainTagMissingOf(E({ tags: [api.INPAINT_CHAIN_TAG_GOOHAI] })), false, "2.26) 标签在就不提示");
}

/* ---------- §3 请求体：只带 name，不带 target／action ---------- */
section("3. 请求体只有 {name}：切换由服务端在当前套与另一套之间做（少一处会漂的判点）");
const bodyOf = new Function(`${MODULE_SRC}\nreturn { inpaintChainSwitchBodyOf };`)().inpaintChainSwitchBodyOf;
eq(JSON.stringify(bodyOf("qwen21-inpaint-goohai")), JSON.stringify({ name: "qwen21-inpaint-goohai" }), "3.1) 体就是 {name}：不带 target（服务端自己切）、不带 action（reset 不在卡片上，N-4/O-4）");
eq(Object.keys(bodyOf("x")).length, 1, "3.2) 只有一个键（多带一个键就可能被服务端 400）");
eq(JSON.stringify(bodyOf(null)), JSON.stringify({ name: "" }), "3.3) name 缺了也只会发空串 ⇒ 服务端一句中文拒绝，不发 undefined");

/* ---------- §4 回执读成结构：成功／本来就是那一套／没成 三态 ---------- */
section("4. inpaintChainSwitchOutcomeOf ＋ NoteOf ＋ DetailOf：三态各自讲各自的真话，失败原样带服务端中文");
const receipt = new Function(`${MODULE_SRC}\nreturn { inpaintChainSwitchOutcomeOf, inpaintChainSwitchNoteOf, inpaintChainSwitchDetailOf, inpaintChainSwitchStringsOf };`)();
const SUCCESS = { status: 200, ok: true, data: { name: "e", kind: "inpaint", switched: true, from: "goohai", to: "layerstyle", chain: { variant: "layerstyle" }, tags: [api.INPAINT_CHAIN_TAG_LAYERSTYLE], notes: ["已按 Layerstyle 模板重建蒙版处理链"], bindings: [], overridden: false, graphFile: "store\\workflows\\e.json" } };
const ALREADY = { status: 200, ok: true, data: { name: "e", kind: "inpaint", switched: false, alreadyChained: true, from: "goohai", to: "goohai", chain: {}, tags: [api.INPAINT_CHAIN_TAG_GOOHAI], notes: ["这条图已经是 Goohai蒙版处理链，没有改动。"], overridden: false } };
const DEV_OK = { status: 200, ok: true, data: { ...ALREADY.data, switched: true, alreadyChained: false, to: "goohai", overridden: true, graphFile: "store\\dev-overrides\\e.json" } };
const MISSING_NODES = { status: 400, ok: false, data: { error: "这台 ComfyUI 上没有 Layerstyle蒙版处理链需要的节点类：SetLatentNoiseMask、ResizeImageMaskNode。换一条能连上的 ComfyUI，或先装缺失的自定义节点。" } };
const NOT_FOUND = { status: 404, ok: false, data: { error: "找不到工作流条目「e」。" } };
const TAG_FULL = { status: 400, ok: false, data: { error: "这条工作流的标签已经占满 8 个位置，加不下链标签：请先删掉一两枚标签，再点换链。" } };
const UNREACHABLE = { status: 502, ok: false, data: { error: "连不上那台 ComfyUI（http://127.0.0.1:8188）：换链之前要先确认另一套链的节点类在不在。" } };
const NON_JSON_500 = { status: 500, ok: false, data: null };
const FAKE_2XX = { status: 200, ok: true, data: { name: "e" } };
{
	const o = receipt.inpaintChainSwitchOutcomeOf(SUCCESS);
	eq(o.ok, true, "4.1) switched:true ⇒ 成功");
	eq(o.to, "layerstyle", "4.2) 服务端点名的目标套要读出来（回执念的就是它）");
	eq(o.switched, true, "4.3) 真换了套");
	eq(receipt.inpaintChainSwitchNoteOf(o, null), "已换成 Layerstyle 蒙版处理链。", "4.4) 成功那句：念给人听的那一列（带空格）写在词表里，不是 tags 原串");
	ok(receipt.inpaintChainSwitchDetailOf(o).includes("已按 Layerstyle 模板重建蒙版处理链"), `4.5) 服务端的 notes 进 detail（0.9.7 ② 口径：主句短、细节在 title／console）：${receipt.inpaintChainSwitchDetailOf(o)}`);
}
{
	const o = receipt.inpaintChainSwitchOutcomeOf(ALREADY);
	eq(o.ok, true, "4.6) alreadyChained:true 也是成功的一发（只是没改动）");
	eq(o.already, true, "4.7) 幂等标记读得出来");
	eq(receipt.inpaintChainSwitchNoteOf(o, null), "这条已经是 Goohai 蒙版处理链，没有改动。", "4.8) 幂等那句：不说「已换成」，免得用户以为图被改过");
}
{
	const o = receipt.inpaintChainSwitchOutcomeOf(DEV_OK);
	eq(o.overridden, true, "4.9) dev 条目的 overridden:true 读得出来");
	const note = receipt.inpaintChainSwitchNoteOf(o, null);
	ok(note.startsWith("已换成 Goohai 蒙版处理链。") && note.includes("开发通道条目") && note.includes("覆盖记录"), `4.10) dev 条目多缀那句「改动记在覆盖记录里」（§5.2 点名那句）：${note}`);
	ok(receipt.inpaintChainSwitchDetailOf(o).includes("dev/ 那份夹具没动"), `4.11) 细节里也讲清楚 dev/ 夹具没动：${receipt.inpaintChainSwitchDetailOf(o)}`);
}
for (const [label, result, wantProblem] of [
	["缺节点类（400）", MISSING_NODES, MISSING_NODES.data.error],
	["条目不见了（404）", NOT_FOUND, NOT_FOUND.data.error],
	["标签满（400）", TAG_FULL, TAG_FULL.data.error],
	["探测不可达（502）", UNREACHABLE, UNREACHABLE.data.error],
]) {
	const o = receipt.inpaintChainSwitchOutcomeOf(result);
	eq(o.ok, false, `4.12) ${label} ⇒ 没成`);
	eq(o.problem, wantProblem, `4.13) ${label}：失败原因就是服务端那句中文原话（绝不自造替代文案）`);
	const note = receipt.inpaintChainSwitchNoteOf(o, "layerstyle");
	ok(note.startsWith("换链失败：") && note.includes(wantProblem), `4.14) ${label} 的短回执把原话整句带出来：${note}`);
	ok(receipt.inpaintChainSwitchDetailOf(o).includes(wantProblem), `4.15) ${label} 的 detail 里也有原话（title／console 那次出现）`);
}
eq(receipt.inpaintChainSwitchOutcomeOf(NON_JSON_500).problem, "HTTP 500", "4.16) 非 JSON 的 500：只能报状态码，不编造原因");
{
	const o = receipt.inpaintChainSwitchOutcomeOf(FAKE_2XX);
	eq(o.ok, false, "4.17) 2xx 但既没 switched 也没 alreadyChained ⇒ 按没成处理（别假称改过图）");
	eq(o.problem, "HTTP 200", "4.18) 这种情况老实报状态码");
}
{
	const o = receipt.inpaintChainSwitchOutcomeOf({ status: 400, ok: false, data: { notes: ["这一条混着两套链的节点", "已放弃"] } });
	eq(o.problem, "这一条混着两套链的节点；已放弃", "4.19) 没有 error 只有 notes 时拼 notes（服务端混链回执就是这种形状）");
}
eq(receipt.inpaintChainSwitchOutcomeOf(null).ok, false, "4.20) 桩给 null 也不炸");
eq(receipt.inpaintChainSwitchNoteOf(null, null), "", "4.21) 没有回执就没有文案");
eq(receipt.inpaintChainSwitchNoteOf({ ok: false, problem: "", notes: [] }, null), "换链失败：服务端没有给出原因", "4.22) 连原因都没有时那句诚实的兜底（不是假装的「稍后再试」）");
eq(receipt.inpaintChainSwitchNoteOf({ ok: true, already: true, to: null }, "layerstyle"), "这条已经是 Layerstyle 蒙版处理链，没有改动。", "4.23) 服务端没点名 to（旧回执）时退回客户端算的目标，仍不假称改动");
eq(receipt.inpaintChainSwitchStringsOf([" 已换 ", "", "  ", null, 7]).join("|"), "已换", "4.24) notes 里空串与非串丢掉（回执不出现「；；」）");

/* ---------- §5 文案：按钮与悬停解释必须点名目标链 ---------- */
section("5. 按钮文案与 title：明确写着要换去哪一套，dev／缺标签还各自多一句");
const words = new Function(`${MODULE_SRC}\nreturn { inpaintChainSwitchAriaOf, inpaintChainSwitchTitleOf };`)();
{
	const entry = E({ name: "qwen21-inpaint-goohai", tags: [api.INPAINT_CHAIN_TAG_GOOHAI] });
	eq(words.inpaintChainSwitchAriaOf(entry), `换链为 ${api.INPAINT_CHAIN_TAG_LAYERSTYLE} qwen21-inpaint-goohai`, "5.1) 读屏动作名点名条目并写明目标链标签");
	const title = words.inpaintChainSwitchTitleOf(entry);
	ok(title.includes(api.INPAINT_CHAIN_VARIANT_LABELS.layerstyle) && title.includes(api.INPAINT_CHAIN_TAG_GOOHAI), `5.2) title 写明从哪套换到哪套：${title.slice(0, 60)}…`);
	ok(title.includes(api.INPAINT_CHAIN_ROUTE), "5.3) title 里带着那条路由（排查时不用开 DevTools 猜打哪儿）");
	ok(title.includes("缺就一句中文拒绝"), "5.4) title 讲清楚「探测不到另一套就一句中文拒绝、条目不改」，不承诺必成");
	ok(title.includes("成对换"), "5.5) title 讲清楚放大链与回补链成对换（kit-atomic：不会出现半套）");
	ok(!title.includes("撤销"), "5.6) 卡片上没有「撤销换链」这颗按钮（N-4／O-4：reset 只在接口层），title 不能暗示界面上有");
}
{
	const devEntry = E({ name: "goohai-dev", source: "dev", tags: [api.INPAINT_CHAIN_TAG_GOOHAI] });
	ok(words.inpaintChainSwitchTitleOf(devEntry).includes("dev/ 里那份夹具不动"), `5.7) dev 条目的 title 多一句覆盖记录说明：${words.inpaintChainSwitchTitleOf(devEntry).slice(-90)}`);
	const stampOnly = E({ name: "stamp-only", tags: [], inpaintChain: { variant: "layerstyle" } });
	ok(words.inpaintChainSwitchTitleOf(stampOnly).includes("注意"), "5.8) 只有元数据没标签时 title 提示「换链时服务端会把标签补上」");
	ok(words.inpaintChainSwitchAriaOf(E({ name: "no-chain", tags: [] })) === "换链为 另一套蒙版处理链 no-chain", "5.9) 认不出目标时读屏名不留空、也不瞎指一套（这条本来就进不来，兜底要有）");
}

/* ---------- §6 面板级实现：提交器、busy、成功才刷新 ---------- */
section("6. switchInpaintChain：一发 POST／连点只发一发／成功才 reload／失败与幂等各自落回执，异常不吞");
const hookStore = { slots: [], next: 0 };
const evalPanel = ({ busySeed = "", notesSeed = {}, busyRef = "" } = {}) => {
	hookStore.next = 0;
	hookStore.slots = []; // 每次求值换一套 hook 槽位：留着上一发的槽，busy 状态与短回执会漏到下一发里（6.7／6.18 那几条先前就是这么假红的）
	const useState = (init) => {
		const i = hookStore.next++;
		if (hookStore.slots.length <= i) hookStore.slots[i] = { value: i === 0 ? busySeed : i === 1 ? notesSeed : (typeof init === "function" ? init() : init) };
		return [
			hookStore.slots[i].value,
			(next) => {
				hookStore.slots[i].value = typeof next === "function" ? next(hookStore.slots[i].value) : next;
			},
		];
	};
	const useRef = (init) => {
		const i = hookStore.next++;
		if (hookStore.slots.length <= i) hookStore.slots[i] = { current: i === 2 ? busyRef : init };
		return hookStore.slots[i];
	};
	const hStub = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity).filter((item) => item !== null && item !== undefined && item !== false) });
	const made = new Function(
		"useState",
		"useRef",
		"h",
		"jsonPostStatus",
		"flash",
		"reload",
		"drawerIconButtonStyle",
		"DRAWER_CHAIN_ICON_BTN_W",
		"chainTagOf",
		"inpaintChainTagMissingOf",
		"inpaintChainTargetVariantOf",
		"inpaintChainSwitchBodyOf",
		"inpaintChainSwitchOutcomeOf",
		"inpaintChainSwitchNoteOf",
		"inpaintChainSwitchDetailOf",
		"inpaintChainSwitchAriaOf",
		"inpaintChainSwitchTitleOf",
		"INPAINT_CHAIN_ROUTE",
		"INPAINT_CHAIN_SWITCH_LABEL",
		"PANEL_SRC",
		`${PANEL_SRC}
		return { switchInpaintChain, renderInpaintChainAction, renderInpaintChainNote, busyRef: chainSwitchBusyRef, busyName: chainSwitchBusyName, notes: chainSwitchNotes };`,
	)(
		useState,
		useRef,
		hStub,
		evalPanel.post,
		evalPanel.flash,
		evalPanel.reload,
		{ width: "30px", height: "30px", padding: "0px", display: "inline-flex", flex: "0 0 auto" },
		24,
		judge.chainTagOf,
		judge.inpaintChainTagMissingOf,
		judge.inpaintChainTargetVariantOf,
		bodyOf,
		receipt.inpaintChainSwitchOutcomeOf,
		receipt.inpaintChainSwitchNoteOf,
		receipt.inpaintChainSwitchDetailOf,
		words.inpaintChainSwitchAriaOf,
		words.inpaintChainSwitchTitleOf,
		api.INPAINT_CHAIN_ROUTE,
		api.INPAINT_CHAIN_SWITCH_LABEL,
	);
	return made;
};
evalPanel.posts = [];
evalPanel.flashes = [];
evalPanel.reloads = { count: 0 };
evalPanel.post = async (route, body) => {
	evalPanel.posts.push({ route, body });
	return evalPanel.reply;
};
evalPanel.flash = (message, level) => evalPanel.flashes.push({ message, level });
evalPanel.reload = async () => {
	evalPanel.reloads.count += 1;
};
{
	const entry = E({ name: "goohai-entry", tags: [api.INPAINT_CHAIN_TAG_GOOHAI] });
	evalPanel.posts = [];
	evalPanel.flashes = [];
	evalPanel.reloads.count = 0;
	evalPanel.reply = SUCCESS;
	const panel = evalPanel();
	await panel.switchInpaintChain(entry);
	await panel.switchInpaintChain(entry); // busyRef 已复位 ⇒ 这一发会真发出去，下面 6.3 用「同一发在飞时」的桩重演防重入
	eq(evalPanel.posts.length, 2, "6.1) 两次【先后】点击＝两发（第二发时第一发已结束，这是正常的：换链可反复点）");
	eq(evalPanel.posts[0].route, api.INPAINT_CHAIN_ROUTE, "6.2) 打的就是那条换链路由");
	eq(JSON.stringify(evalPanel.posts[0].body), JSON.stringify({ name: "goohai-entry" }), "6.3) POST 体只有 {name}");
	eq(evalPanel.reloads.count, 2, "6.4) 成功 ⇒ 每次都刷新列表（新标签、绑定变化要看得见）");
	eq(panel.busyRef.current, "", "6.5) finally 复位了防重入的 ref（卡住的 ref 会让后面再也点不动）");
	ok(evalPanel.flashes.some((item) => item.level === "ok" && item.message.includes("已换成 Layerstyle 蒙版处理链。")), `6.6) 成功落一条 ok 级提示：${JSON.stringify(evalPanel.flashes)}`);
}
{
	// 防重入：busyRef 里还挂着名字 ⇒ 第二发直接返回，不发第二发 POST。
	const entry = E({ name: "goohai-entry", tags: [api.INPAINT_CHAIN_TAG_GOOHAI] });
	evalPanel.posts = [];
	evalPanel.flashes = [];
	evalPanel.reloads.count = 0;
	evalPanel.reply = SUCCESS;
	const panel = evalPanel({ busyRef: "goohai-entry" });
	await panel.switchInpaintChain(entry);
	await panel.switchInpaintChain(entry);
	eq(evalPanel.posts.length, 0, "6.7) ref 里还挂着名字（那一发正在飞）⇒ 再点一次直接返回，连发都发不出去（真挂载那节 9.17 钉的是用户手势版「连点两下一发」）");
	eq(panel.busyRef.current, "goohai-entry", "6.8) 防重入命中时不动别人的 ref（否则会把那一发的 finally 踩掉）");
}
{
	const entry = E({ name: "goohai-entry", tags: [api.INPAINT_CHAIN_TAG_GOOHAI] });
	evalPanel.posts = [];
	evalPanel.flashes = [];
	evalPanel.reloads.count = 0;
	evalPanel.reply = MISSING_NODES;
	const panel = evalPanel();
	await panel.switchInpaintChain(entry);
	eq(evalPanel.reloads.count, 0, "6.9) 失败不刷新列表（条目一个字节没改，不假装刷新过）");
	eq(panel.busyRef.current, "", "6.10) 失败也复位 ref（不然这颗按钮再也点不动）");
	const flash = evalPanel.flashes.find((item) => item.level === "error");
	ok(flash && flash.message.includes(MISSING_NODES.data.error), `6.11) 失败提示里是服务端中文原话：${flash ? flash.message : "（没有 error 级 flash）"}`);
	ok(flash && flash.message.includes("「goohai-entry」"), "6.12) 失败提示点名条目（列表里几十条，不说名字用户不知道哪条失败）");
}
{
	// fetch 直接抛（离线、宿主掐连接）：走同一条失败回执，不吞异常、不留未处理 rejection。
	const entry = E({ name: "goohai-entry", tags: [api.INPAINT_CHAIN_TAG_GOOHAI] });
	evalPanel.posts = [];
	evalPanel.flashes = [];
	evalPanel.reloads.count = 0;
	const goodPost = evalPanel.post; // 切片求值在 evalPanel() 那一刻就把 post 绑进 jsonPostStatus 了 ⇒ 换桩必须在它之前、交还在它之后
	evalPanel.post = async () => {
		throw new Error("离线：宿主没连上");
	};
	const panel = evalPanel();
	await panel.switchInpaintChain(entry);
	evalPanel.post = goodPost;
	eq(evalPanel.reloads.count, 0, "6.13) fetch 抛异常不刷新");
	const flash = evalPanel.flashes.find((item) => item.level === "error");
	ok(flash && flash.message.includes("换链失败：离线：宿主没连上"), `6.14) 异常也落同一句模板（不是 console.error 了事）：${flash ? flash.message : "（没有 error 级 flash）"}`);
	eq(panel.busyRef.current, "", "6.15) 异常路径也复位 ref");
	evalPanel.reply = SUCCESS;
}
{
	// 短回执元素本体：三态都落在抽屉那一行的空档之前（成功／幂等／失败）。
	const entry = E({ name: "goohai-entry", tags: [api.INPAINT_CHAIN_TAG_GOOHAI] });
	for (const [label, text, level, want] of [
		["成功", "已换成 Layerstyle 蒙版处理链。", "ok", "已换成 Layerstyle 蒙版处理链。"],
		["幂等", "这条已经是 Goohai 蒙版处理链，没有改动。", "ok", "没有改动"],
		["失败", `换链失败：${TAG_FULL.data.error}`, "error", "标签已经占满 8 个位置"],
	]) {
		const panel = evalPanel({ notesSeed: { "goohai-entry": { text, detail: `${text}｜细节`, level } } });
		const node = panel.renderInpaintChainNote(entry);
		ok(node !== null, `6.17) ${label}态抽屉那一行里有短回执元素`);
		ok(node && String(node.props["data-inpaint-chain-note"]).includes(want), `6.18) ${label}：短回执带 data 属性，落的就是这一态那句（测试与样式都靠这个钩子）`);
		ok(node && String(node.props.title).includes("细节"), `6.19) ${label}：title 带着细节（服务端原话在那儿第二次出现）`);
	}
	const empty = evalPanel({ notesSeed: {} }).renderInpaintChainNote(entry);
	eq(empty, null, "6.20) 没点过换链就没有短回执（不常驻、不占位）");
	const blank = evalPanel({ notesSeed: { "goohai-entry": { text: "", detail: "", level: "ok" } } }).renderInpaintChainNote(entry);
	eq(blank, null, "6.21) 空文案不渲染空壳");
}

/* ---------- §7 按钮本体：宽度、无障碍名、busy 态、点击不关抽屉 ---------- */
section("7. renderInpaintChainAction：两个字「换链」、24px 宽不撑破最窄列、请求进行中是进行态、点了不关抽屉");
{
	const entry = E({ name: "goohai-entry", tags: [api.INPAINT_CHAIN_TAG_GOOHAI] });
	const panel = evalPanel();
	const btn = panel.renderInpaintChainAction(entry);
	eq(btn.type, "button", "7.1) 是 <button>（不是 div 假装可点）");
	eq(btn.props.type, "button", "7.2) type=button ⇒ 在表单里不会顺手提交");
	eq(btn.props["data-comfyui-inpaint-chain"], "goohai-entry", "7.3) data 钩子点名条目（测试与外部样式都靠它）");
	eq(btn.children[0], "换链", "7.4) 没在请求中就是两个字「换链」");
	eq(btn.props.disabled, false, "7.5) 空闲态可点");
	ok(String(btn.props["aria-label"]).includes(api.INPAINT_CHAIN_TAG_LAYERSTYLE), "7.6) 读屏名写明目标链（验收点：文案明确目标链）");
	eq(btn.props.style.width, "24px", "7.7) 宽度取 DRAWER_CHAIN_ICON_BTN_W＝24px（不是文字宽度，也不是 30px 那档）");
	let stopped = 0;
	let clicked = 0;
	evalPanel.post = async () => {
		clicked += 1;
		return { status: 200, ok: true, data: { switched: false, alreadyChained: true, to: "goohai", notes: [] } };
	};
	const btn2 = evalPanel().renderInpaintChainAction(entry);
	btn2.props.onClick({ stopPropagation: () => (stopped += 1), preventDefault: () => {} });
	eq(stopped, 1, "7.8) 点击不冒泡到「点空白收起抽屉」那一发（§5.3 验收 3：点完还在抽屉里）");
	eq(clicked, 1, "7.9) 点击真把这一发交出去了");
	evalPanel.post = (route, body) => {
		evalPanel.posts.push({ route, body });
		return evalPanel.reply;
	};
}
{
	const entry = E({ name: "goohai-entry", tags: [api.INPAINT_CHAIN_TAG_GOOHAI] });
	const busy = evalPanel({ busySeed: "goohai-entry" });
	const btn = busy.renderInpaintChainAction(entry);
	eq(btn.children[0], "…", "7.10) 请求进行中只画「…」：24px 的格子塞不下「换链中…」四个汉字（宽度账在下一条）");
	eq(btn.props.disabled, true, "7.11) 请求进行中禁用（视觉上也要看得出不能再点）");
	ok(String(btn.props["aria-label"]).includes("换链中…"), "7.12) 「换链中…」这句进了读屏名：文案不丢，只是换个地方念");
	const other = evalPanel({ busySeed: "other-entry" });
	const btnOther = other.renderInpaintChainAction(entry);
	eq(btnOther.props.disabled, true, "7.13) 另一条在换链时这一条也禁用（同一时刻只该有一发写盘）");
	eq(btnOther.children[0], "换链", "7.14) 但进行态只画在真正在飞那一颗上（别把满屏都变灰）");
}
{
	// 宽度账：最窄卡片列 240px，抽屉那一行最坏情况是 store 条目（四枚 30px 图案）＋中文 chip＋技能，
	// 我这枚只多占 24px ＋ 一段 gap：换宽就挤掉旁边那几枚图案（0.9.6 那颗也是同一条算式）。
	const icons = 4 * 30;
	const gaps = 6 * 6;
	const zhChip = 40;
	const padding = 16;
	eq(icons + 24 + gaps + zhChip + padding, 236, "7.15) 抽屉那一行最坏情况＝236px");
	ok(icons + 24 + gaps + zhChip + padding <= 240, "7.16) 236 ≤ 240 ⇒ 最窄列里不挤掉技能图案（换成 30px 就是 242，会破布局）");
	const iconPathsBlock = /const DRAWER_ICON_PATHS = \{([\s\S]*?)\n\t\t\};/.exec(plain);
	ok(iconPathsBlock !== null, "7.17) DRAWER_ICON_PATHS 那张表锚得到");
	const iconKeys = iconPathsBlock ? [...iconPathsBlock[1].matchAll(/([a-zA-Z]+):\s*\[/g)].map((m) => m[1]) : [];
	eq(iconKeys.join(","), "pencil,tags,trash,skill", "7.18) 图案表仍只有那四枚（我没往里塞第五枚：换链那颗是两字文字按钮，24px 宽，不靠 SVG）");
}

/* ---------- §8 不自动写盘：链只在被点的那一发里写 ---------- */
section("8. 没有任何自动路径会换链：useEffect 里不发换链请求，抽屉那行只放一次调用");
{
	let effects = 0;
	const scanFrom = plain.indexOf("function WorkflowPanel({ kind");
	const scanTo = plain.indexOf("\n\t\tconst TABS = [", scanFrom);
	const body = plain.slice(scanFrom, scanTo > scanFrom ? scanTo : plain.length);
	let i = -1;
	while ((i = body.indexOf("useEffect(", i + 1)) >= 0) {
		effects += 1;
		let depth = 0;
		let j = body.indexOf("(", i);
		for (; j < body.length; j++) {
			if (body[j] === "(") depth += 1;
			else if (body[j] === ")") {
				depth -= 1;
				if (depth === 0) break;
			}
		}
		const seg = body.slice(i, j + 1);
		ok(!seg.includes("INPAINT_CHAIN_ROUTE"), "8.1) 没有哪枚 useEffect 会自发动换链请求（换链是用户点出来的，不是载入时写盘）");
	}
	ok(effects > 10, `8.2) 面板里 useEffect 至少十几枚（扫到 ${effects} 枚；只扫到 0 枚说明这段扫空了，断言等于没跑）`);
	eq((plain.match(/jsonPostStatus\(\s*INPAINT_CHAIN_ROUTE/g) || []).length, 1, "8.3) 全文件只有一处向换链路由发请求＝那个提交器本体");
	eq((plain.match(/inpaintChainSwitchAvailable\(entry\) \? renderInpaintChainAction\(entry\) : null/g) || []).length, 1, "8.4) 抽屉动作行里那颗按钮只渲染一次（不重复摆）");
	eq((plain.match(/renderInpaintChainNote\(entry\)/g) || []).length, 1, "8.5) 短回执在抽屉那一行也只渲染一次");
	eq((plain.match(/data-comfyui-inpaint-chain/g) || []).length, 1, "8.6) data 钩子只出现一次＝只在按钮本体上（样式与测试的落点不会漂）");
}
{
	/* 抽屉那一行里只许写函数调用、不许多写一枚内联图案：verify-drawer-align.mjs:102/:103 钉着那行里的
	   读屏动作名与悬停解释计数（各 5）。这里用同一条口径自证一遍，将来谁内联多写一枚，本文件也红。 */
	const start = plain.indexOf("const renderDrawer = (entry) => {");
	const end = plain.indexOf("const pickedIndex = openName === null", start);
	ok(start > 0 && end > start, "8.7) 抽屉那段锚得到（切不出来＝实现搬家了，这两枚计数钉得跟着搬）");
	const DRAW = plain.slice(start, end);
	eq([...DRAW.matchAll(/"aria-label"/g)].length, 5, "8.8) 抽屉那一行里的读屏动作名仍恰 5 枚（铅笔／标签／删除／技能＋中文 chip 之外的四枚图案与抽屉本体）——换链那颗的读屏名住在 renderInpaintChainAction 里");
	eq([...DRAW.matchAll(/title: /g)].length, 5, "8.9) 抽屉那一行里的 title 仍恰 5 枚（同上）");
	ok(DRAW.includes("inpaintChainSwitchAvailable(entry) ? renderInpaintChainAction(entry) : null"), "8.10) 换链那颗确实挂在这一行里（不是藏在别处）");
	ok(DRAW.includes("renderInpaintChainNote(entry)"), "8.11) 短回执也挂在这一行里（失败那句要看得见）");
	ok(!DRAW.includes("换链"), "8.12) 抽屉那一行里没有写死的「换链」文案：文案只有一份，住在 INPAINT_CHAIN_SWITCH_LABEL");
}
{
	// 不引入裸 style 字符串：本仓 client 的样式一律走 style 对象（宿主按对象拼），换链这两枚也一样。
	// 只认【键名就叫 style】那种写法：`layerstyle: "…"` 里也含一串 style:，不锚定就会假红（本文件实测过一次）。
	const badStyle = /(^|[,{\s])style:\s*"/.test(PANEL_SRC) || /(^|[,{\s])style:\s*"/.test(MODULE_SRC);
	eq(badStyle, false, "8.13) 新代码里没有 style: \"…\" 这种裸样式字符串（与全文件同一条写法）");
	eq(/style:\s*\{/.test(PANEL_SRC), true, "8.14) 新样式是对象写法（照 drawerIconButtonStyle 铺开，不是字符串）");
}

/* ---------- §9 真挂载：不切片，把整个工厂体求值，按用户手势点一遍 ---------- */
section("9. 真挂载回归：挂整个工厂体 → 点卡片开抽屉 → 点换链（旧字节／把段搬到条件出口之后，这一节必须红）");
{
	const sameDep = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
	const tidy = (list) => list.flat(Infinity).filter((item) => item !== null && item !== undefined && item !== false && item !== true);
	const fakeBox = () => ({
		contains: () => false,
		focus() {},
		blur() {},
		scrollIntoView() {},
		style: {},
		setAttribute() {},
		addEventListener() {},
		removeEventListener() {},
		querySelector: () => null,
		getBoundingClientRect: () => ({ top: 0, left: 0, right: 240, bottom: 44, width: 240, height: 44 }),
	});
	let hookAt = 0;
	const hookSlots = [];
	const runEffect = (fn, deps) => {
		const i = hookAt++;
		if (hookSlots[i] && sameDep(hookSlots[i].deps, deps)) return undefined;
		if (hookSlots[i] && typeof hookSlots[i].cleanup === "function") {
			try {
				hookSlots[i].cleanup();
			} catch {}
		}
		hookSlots[i] = { deps, cleanup: undefined };
		const done = fn();
		if (typeof done === "function") hookSlots[i].cleanup = done;
		return undefined;
	};
	const stubReact = {
		createElement: (type, props, ...children) => {
			const own = props ? { ...props } : {};
			let kids = tidy(children);
			if (own.children !== undefined) {
				kids = tidy(Array.isArray(own.children) ? own.children : [own.children]);
				delete own.children;
			}
			if (typeof own.ref === "function") {
				try {
					own.ref(fakeBox());
				} catch {}
			}
			return { __vnode: true, type, props: own, children: kids };
		},
		Component: class {
			constructor(props) {
				this.props = props;
				this.state = null;
			}
		},
		useRef: (init) => {
			const i = hookAt++;
			if (hookSlots.length <= i) hookSlots[i] = { current: init };
			return hookSlots[i];
		},
		useState: (init) => {
			const i = hookAt++;
			if (hookSlots.length <= i) hookSlots[i] = { value: typeof init === "function" ? init() : init };
			return [
				hookSlots[i].value,
				(next) => {
					hookSlots[i].value = typeof next === "function" ? next(hookSlots[i].value) : next;
				},
			];
		},
		useMemo: (fn, deps) => {
			const i = hookAt++;
			if (!(hookSlots[i] && sameDep(hookSlots[i].deps, deps))) hookSlots[i] = { value: fn(), deps };
			return hookSlots[i].value;
		},
		// useCallback 存的是【函数本身】：存成 fn() 会把 reload 变成 Promise，面板后面就炸在 reload is not a function。
		useCallback: (fn, deps) => {
			const i = hookAt++;
			if (!(hookSlots[i] && sameDep(hookSlots[i].deps, deps))) hookSlots[i] = { value: fn, deps };
			return hookSlots[i].value;
		},
		useEffect: runEffect,
		useLayoutEffect: runEffect,
	};
	const walkV = (node) => {
		if (node === null || node === undefined || node === false || node === true) return null;
		if (typeof node === "string" || typeof node === "number") return { __text: String(node) };
		if (Array.isArray(node)) return node.map(walkV).filter(Boolean);
		if (!node.__vnode) return null;
		if (typeof node.type === "string") return { tag: node.type, props: node.props, children: node.children.map(walkV).filter(Boolean) };
		if (typeof node.type === "function") return walkV(node.type({ ...node.props, children: node.children }));
		return null;
	};
	const scanV = (node, sink) => {
		if (node === null || node === undefined || node === false || node === true) return;
		if (Array.isArray(node)) {
			for (const item of node) scanV(item, sink);
			return;
		}
		if (node.__text) {
			sink(null, node.__text);
			return;
		}
		sink(node, null);
		for (const kid of node.children || []) scanV(kid, sink);
	};
	const nodesWhere = (root, pred) => {
		const found = [];
		scanV(root, (node) => {
			if (node && pred(node)) found.push(node);
		});
		return found;
	};
	const textBlob = (root) => {
		let out = "";
		scanV(root, (_node, text) => {
			out += text;
		});
		return out;
	};
	const labelOf = (node) => String((node.props && node.props["aria-label"]) || "");
	const isCard = (node) => node.tag === "div" && /，(?:已)?展开操作$/.test(labelOf(node));
	/* 真渲染路径里文字子节点被 walkV 折成 {__text} ⇒ 取按钮文案要跟这一层走（§7 那张桩 h 是裸数组，两边写法不同）。 */
	const txtOf = (node) => {
		if (node === null || node === undefined) return "";
		if (typeof node === "string" || typeof node === "number") return String(node);
		if (node.__text !== undefined) return node.__text;
		return (node.children || []).map(txtOf).join("");
	};
	const chainBtnsOf = (root) => nodesWhere(root, (node) => node.props && Object.prototype.hasOwnProperty.call(node.props, "data-comfyui-inpaint-chain"));
	const noteOf = (root) => nodesWhere(root, (node) => node.props && Object.prototype.hasOwnProperty.call(node.props, "data-inpaint-chain-note"));
	const clickFake = { stopPropagation() {}, preventDefault() {} };

	/* 桩：四条局部重绘条目 —— 两套链各一条（store／dev 各一条）、一条没链标签；外加一条带链标签的【图片编辑】条目做负例。 */
	const rows = [
		{ name: "qwen21-inpaint-goohai", kind: "inpaint", source: "store", tags: [api.INPAINT_CHAIN_TAG_GOOHAI], inpaintChain: { variant: "goohai", pluginMade: true }, bindings: [], defaults: {}, order: 1 },
		{ name: "qwen21-inpaint-layerstyle", kind: "inpaint", source: "dev", tags: [api.INPAINT_CHAIN_TAG_LAYERSTYLE], inpaintChain: { variant: "layerstyle", pluginMade: true }, bindings: [], defaults: {}, order: 2 },
		{ name: "third-party-inpaint", kind: "inpaint", source: "store", tags: ["自带蒙版处理"], bindings: [], defaults: {}, order: 3 },
		{ name: "some-edit", kind: "edit", source: "store", tags: [api.INPAINT_CHAIN_TAG_GOOHAI], bindings: [], defaults: {}, order: 4 },
	];
	const requests = [];
	const reply = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
	/* 换链那一发用手动放行的桩：这样才能在「请求在飞」那一帧里真看 busy 态与禁用态。 */
	let releaseChain = null;
	const chainScript = [
		{ status: 200, data: { name: "qwen21-inpaint-goohai", kind: "inpaint", switched: true, from: "goohai", to: "layerstyle", chain: { variant: "layerstyle" }, tags: [api.INPAINT_CHAIN_TAG_LAYERSTYLE], notes: ["已按 Layerstyle 模板重建蒙版处理链（放大链＋回补链成对换）"], bindings: [], overridden: false, graphFile: "store\\workflows\\qwen21-inpaint-goohai.json" } },
		{ status: 400, data: { error: "这台 ComfyUI 上没有 Goohai蒙版处理链需要的节点类：GH_MaskCropV2、GH_CropRestore。换一条能连上的 ComfyUI，或先装缺失的自定义节点。" } },
		{ status: 200, data: { name: "third-party-inpaint", kind: "inpaint", switched: false, alreadyChained: true, from: "layerstyle", to: "layerstyle", chain: {}, tags: [], notes: ["这条图已经是 Layerstyle蒙版处理链，没有改动。"], overridden: false } },
	];
	let chainCall = 0;
	const win = {
		fetch: async (route, init) => {
			const bodyText = init && typeof init.body === "string" ? init.body : "";
			requests.push({ route, body: bodyText });
			/* 列表那一发在 json() 那一刻才快照 rows：成功回执后实现去 reload，拿到的就是服务端改过的行
			   （服务端本来也是这么答的：它读的是盘上那条目，跟谁先请求无关）。 */
			if (route === "/comfyui/workflows") return { ok: true, status: 200, json: async () => ({ entries: rows.map((row) => ({ ...row, tags: [...(row.tags || [])] })) }) };
			if (route === "/comfyui/workflows/graph") return reply({ name: "any-entry", family: "qwen-image-2.1", graph: { 12: { class_type: "EmptyLabbIsay" } }, slots: {} });
			if (route === api.INPAINT_CHAIN_ROUTE) {
				const shot = chainScript[Math.min(chainCall, chainScript.length - 1)];
				chainCall += 1;
				return new Promise((resolve) => {
					releaseChain = () => resolve(reply(shot.data, shot.status));
				});
			}
			return reply({ error: "测试桩没这条路由" }, 404);
		},
		matchMedia: () => ({ matches: true, addEventListener() {}, addListener() {} }),
		requestAnimationFrame: (fn) => {
			try {
				fn(0);
			} catch {}
			return 1;
		},
		cancelAnimationFrame() {},
		addEventListener() {},
		removeEventListener() {},
		setTimeout: () => 1,
		clearTimeout() {},
		setInterval: () => 1,
		clearInterval() {},
		confirm: () => true,
		localStorage: { getItem: () => null, setItem() {}, removeItem() {}, key: () => null, length: 0 },
		innerWidth: 1200,
		innerHeight: 900,
	};
	const doc = {
		activeElement: null,
		body: { appendChild() {}, removeChild() {}, style: {} },
		documentElement: { style: {} },
		createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, addEventListener() {} }),
		addEventListener() {},
		removeEventListener() {},
		querySelector: () => null,
	};

	const FACTORY_HEAD = "factory(require) {";
	const FACTORY_TAIL = "\n\t},\n});";
	const bodyStart = CLIENT_SRC.indexOf(FACTORY_HEAD);
	const bodyEnd = CLIENT_SRC.lastIndexOf(FACTORY_TAIL);
	ok(bodyStart > 0 && bodyEnd > bodyStart, "9.1) 工厂体两头锚点都在（切不出来＝client/index.js 外壳变了，这一节得跟着搬）");
	let Panel = null;
	let evalErr = "";
	try {
		const runFactory = new Function("require", "window", "document", "navigator", "localStorage", "fetch", `globalThis.__dshChainProbeR2 = { WorkflowPanel };\n${CLIENT_SRC.slice(bodyStart + FACTORY_HEAD.length, bodyEnd)}`);
		runFactory(
			(name) => {
				if (name === "react" || name === "React") return stubReact;
				throw new Error(`桩里没这个 require：${name}`);
			},
			win,
			doc,
			{ userAgent: "verify-1.0.2" },
			win.localStorage,
			win.fetch,
		);
		Panel = (globalThis.__dshChainProbeR2 || {}).WorkflowPanel || null;
		delete globalThis.__dshChainProbeR2;
	} catch (error) {
		evalErr = `${error && error.name}: ${error && error.message}`;
	}
	ok(evalErr === "", `9.2) 整个工厂体在桩环境里求值不抛（不真求值就谈不上 TDZ 与 hook 顺序）${evalErr ? `：${evalErr}` : ""}`);
	ok(typeof Panel === "function", "9.3) 抓到的是真 WorkflowPanel（不是测试里抄的替身）");

	let tree = null;
	let hookCount = null;
	let boom = "";
	const fell = (label) => {
		if (boom === "") return true;
		ok(false, `9.x) ${label} 没能进行（前一步已经抛错）：${boom}`);
		return false;
	};
	const render = (label) => {
		hookAt = 0;
		tree = walkV(stubReact.createElement(Panel, { kind: "inpaint", zhMap: {}, zhStatus: "", saveZh: async () => {} }));
		if (hookCount !== null) {
			eq(hookAt, hookCount, `9.x) ${label}这一帧的 hook 数与上一帧【完全一致】（${hookCount} → ${hookAt}）：少几枚就是「Rendered fewer hooks」，真机整块设置区消失`);
		}
		hookCount = hookAt;
	};
	const flush = async () => {
		for (let i = 0; i < 12; i++) await Promise.resolve();
	};
	const listGets = () => requests.filter((item) => item.route === "/comfyui/workflows").length;

	if (typeof Panel === "function") {
		try {
			render("首帧");
			await flush();
			render("列表到手");
		} catch (error) {
			boom = `${error && error.name}: ${error && error.message}`;
			ok(false, `9.4) 挂载 WorkflowPanel 不抛（抛了就等于真机那块设置区没了）：${boom}`);
		}
		if (boom === "" && fell("卡片帧")) {
			const cards = nodesWhere(tree, isCard);
			eq(cards.length, 3, `9.5) 局部重绘那一页只画三条 inpaint 卡片（实得 ${cards.length}）：带链标签两条＋没标签一条；kind=edit 那条被页签过滤掉了`);
			const goohaiCard = cards.find((node) => labelOf(node).startsWith("qwen21-inpaint-goohai"));
			ok(goohaiCard && textBlob(goohaiCard).includes(`#${api.INPAINT_CHAIN_TAG_GOOHAI}`), "9.6) 卡片面上看得到那枚链标签 chip（验收点：卡片上对应标签可见；标签就是 tags 里多出的一条串，没有第二套标签机制）");
			const devCard = cards.find((node) => labelOf(node).startsWith("qwen21-inpaint-layerstyle"));
			ok(devCard && textBlob(devCard).includes("开发通道"), "9.7) dev 条目卡片带着「开发通道」只读徽标（它照样能换链，见 9.12）");
			eq(chainBtnsOf(tree).length, 0, "9.8) 抽屉没展开时抽屉整段不渲染 ⇒ 换链那颗也不在（不常驻、不占位）");
			try {
				goohaiCard.props.onClick({ ...clickFake });
				render("点开 qwen21-inpaint-goohai 卡片");
			} catch (error) {
				boom = `${error && error.name}: ${error && error.message}`;
				ok(false, `9.9) 点卡片开抽屉不抛 —— 0.9.6 t33 真机就是这一发撞的 TDZ（把新常量搬到抽屉调用之后就红在这儿）：${boom}`);
			}
		}
		if (boom === "" && fell("带链标签那条的抽屉")) {
			eq(nodesWhere(tree, (node) => labelOf(node) === "qwen21-inpaint-goohai 的操作").length, 1, "9.10) 抽屉真打开了（那张 group 的无障碍名点名条目）");
			const btns = chainBtnsOf(tree);
			eq(btns.length, 1, `9.11) 带链标签那条的抽屉里真摆着一颗换链按钮（实得 ${btns.length}）`);
			eq(btns.length ? btns[0].props["data-comfyui-inpaint-chain"] : null, "qwen21-inpaint-goohai", "9.12) 按钮点名的是这条条目（点了才知道改谁）");
			eq(btns.length ? txtOf(btns[0]) : "", "换链", "9.13) 按钮文案是「换链」（真渲染路径，不是 §7 那张切片表）");
			ok(btns.length && String(btns[0].props["aria-label"]).includes(api.INPAINT_CHAIN_TAG_LAYERSTYLE), `9.14) 读屏名写明目标链＝Layerstyle蒙版处理：${btns.length ? btns[0].props["aria-label"] : "（没按钮）"}`);
			eq(btns.length ? btns[0].props.disabled : null, false, "9.15) 空闲态可点（没有一发在飞）");
			try {
				btns[0].props.onClick({ ...clickFake });
				btns[0].props.onClick({ ...clickFake }); // 连点两下：第二发必须被 busyRef 挡掉
				render("请求在飞那一帧");
			} catch (error) {
				boom = `${error && error.name}: ${error && error.message}`;
				ok(false, `9.16) 点按钮不抛：${boom}`);
			}
		}
		if (boom === "" && fell("进行中的那一帧")) {
			const posts = requests.filter((item) => item.route === api.INPAINT_CHAIN_ROUTE);
			eq(posts.length, 1, `9.17) 连点两下＝一发 POST（实得 ${posts.length} 发）：§5.3 验收 2`);
			eq(posts.length ? posts[0].body : "", JSON.stringify({ name: "qwen21-inpaint-goohai" }), `9.18) 打的就是换链路由，体只有 {name}（不带 target／action）：${posts.length ? posts[0].body : "（没发）"}`);
			const btns = chainBtnsOf(tree);
			eq(btns.length ? txtOf(btns[0]) : "", "…", "9.19) 在飞那一帧按钮是进行态「…」");
			eq(btns.length ? btns[0].props.disabled : null, true, "9.20) 在飞那一帧按钮禁用（重复点既看不见也发不出去）");
			ok(releaseChain !== null, "9.21) 桩确实卡在「服务端还没回」那一格（下面手动放行）");
			try {
				releaseChain();
				/* 服务端答换链那一发的【同时】就把盘上那条改过来：reload 在那一发的续体里发出去，
				   拿到的必须已经是换向后的行（先 flush 再改 rows 就是让桩替服务端赖账，9.25/9.30 会假红）。 */
				for (const row of rows) {
					if (row.name !== "qwen21-inpaint-goohai") continue;
					row.tags = [api.INPAINT_CHAIN_TAG_LAYERSTYLE];
					row.inpaintChain = { variant: "layerstyle", pluginMade: true, fromVariant: "goohai" };
				}
				await flush();
				render("换链成功、列表刷回来");
			} catch (error) {
				boom = `${error && error.name}: ${error && error.message}`;
				ok(false, `9.22) 回执落回页面再渲染不抛：${boom}`);
			}
		}
		if (boom === "" && fell("成功回执")) {
			ok(listGets() >= 2, `9.23) 成功之后真刷了列表（列表 GET 计数 ${listGets()}，挂载时只有一发）：新标签、绑定变化要看得见`);
			const btns = chainBtnsOf(tree);
			eq(btns.length, 1, "9.24) 换成功之后那颗按钮【不消失】：换向后的它指向另一套，用户还得能换回来（0.9.6「增链」那颗会消失，这条是刻意的差别）");
			ok(btns.length && String(btns[0].props["aria-label"]).includes(api.INPAINT_CHAIN_TAG_GOOHAI), `9.25) 刷新之后读屏名跟着换向＝目标变回 Goohai蒙版处理：${btns.length ? btns[0].props["aria-label"] : "（没按钮）"}`);
			eq(btns.length ? txtOf(btns[0]) : "", "换链", "9.26) 请求结束后文案回到「换链」（§5.3 验收 4）");
			ok(textBlob(tree).includes("已换成 Layerstyle 蒙版处理链。"), `9.27) 成功那句写在设置区里（不是只进 console）：…${textBlob(tree).slice(-80)}`);
			const notes = noteOf(tree);
			eq(notes.length, 1, `9.28) 抽屉那一行里有一条短回执（实得 ${notes.length}）`);
			eq(notes.length ? notes[0].props["data-inpaint-chain-note"] : null, "已换成 Layerstyle 蒙版处理链。", "9.29) 短回执落的是成功那句（data 属性就是它）");
			const goohaiCard = nodesWhere(tree, isCard).find((node) => labelOf(node).startsWith("qwen21-inpaint-goohai"));
			ok(goohaiCard && textBlob(goohaiCard).includes(`#${api.INPAINT_CHAIN_TAG_LAYERSTYLE}`), "9.30) 刷新后卡面上的标签换向了（列表刷新可见，验收点 2）");
			// 没链标签那条：同样的真渲染路径，DOM 里不能有那颗按钮（§5.3 验收 1）
			const plainCard = nodesWhere(tree, isCard).find((node) => labelOf(node).startsWith("third-party-inpaint"));
			try {
				plainCard.props.onClick({ ...clickFake });
				render("点开没链标签那条的抽屉");
			} catch (error) {
				boom = `${error && error.name}: ${error && error.message}`;
				ok(false, `9.31) 点没链标签那条开抽屉不抛：${boom}`);
			}
		}
		if (boom === "" && fell("没链标签那条的抽屉")) {
			eq(nodesWhere(tree, (node) => labelOf(node) === "third-party-inpaint 的操作").length, 1, "9.32) 抽屉真打开了（这条路径也要走得通）");
			eq(chainBtnsOf(tree).length, 0, "9.33) 没链标签那条的抽屉里没有换链按钮（真渲染路径的负例，不是判定表）");
			eq(noteOf(tree).length, 0, "9.34) 这条没有换链短回执（回执按条目名存，不串到别的卡片上）");
			// dev 条目：只读徽标不禁用换链；这一发桩故意回 400 缺节点类，验失败路径。
			const devCard = nodesWhere(tree, isCard).find((node) => labelOf(node).startsWith("qwen21-inpaint-layerstyle"));
			try {
				devCard.props.onClick({ ...clickFake });
				render("点开 dev 条目抽屉");
			} catch (error) {
				boom = `${error && error.name}: ${error && error.message}`;
				ok(false, `9.35) 点 dev 条目开抽屉不抛：${boom}`);
			}
		}
		if (boom === "" && fell("dev 条目的抽屉与那一发失败")) {
			const btns = chainBtnsOf(tree);
			eq(btns.length, 1, "9.36) dev 通道条目（只读徽标）抽屉里也有换链按钮：服务端写用户区覆盖，前端不因为只读就禁用（验收点 2）");
			ok(btns.length && String(btns[0].props["title"]).includes("dev/ 里那份夹具不动"), "9.37) dev 那颗的 title 讲清楚改动落在覆盖记录里");
			const pencils = nodesWhere(tree, (node) => /^编辑 /.test(labelOf(node)));
			eq(pencils.length, 0, "9.38) 这一行里铅笔／标签／删除／技能四枚都没有（dev 条目本来就没有）⇒ 那颗按钮不是靠它们才排开的");
			try {
				btns[0].props.onClick({ ...clickFake });
				await flush();
				releaseChain();
				await flush();
				render("dev 条目换链失败（缺节点类）");
			} catch (error) {
				boom = `${error && error.name}: ${error && error.message}`;
				ok(false, `9.39) 失败那一发也不抛：${boom}`);
			}
		}
		if (boom === "" && fell("失败回执")) {
			const posts = requests.filter((item) => item.route === api.INPAINT_CHAIN_ROUTE);
			eq(posts.length, 2, `9.40) 到目前为止换链路由共两发（实得 ${posts.length}）：失败那一发也是一发，没有重试放大`);
			const want = chainScript[1].data.error;
			const notes = noteOf(tree);
			ok(notes.length >= 1 && String(notes[notes.length - 1].props["data-inpaint-chain-note"]).includes(want), `9.41) 失败原因写在可见的短回执里，且是服务端中文原话（§5.3 验收 5）：${notes.length ? notes[notes.length - 1].props["data-inpaint-chain-note"] : "（没有短回执）"}`);
			ok(textBlob(tree).includes(want), `9.42) 同一句原话也在设置区那条横幅里：…${textBlob(tree).slice(-110)}`);
			ok(textBlob(tree).includes("换链失败"), "9.43) 那句以「换链失败」开头，不含糊");
			const devCard = nodesWhere(tree, isCard).find((node) => labelOf(node).startsWith("qwen21-inpaint-layerstyle"));
			ok(devCard && textBlob(devCard).includes(`#${api.INPAINT_CHAIN_TAG_LAYERSTYLE}`), "9.44) 失败之后条目没变：卡面上还是原来那枚标签（服务端一个字节没写，前端也不假装改过）");
			const btns = chainBtnsOf(tree);
			eq(btns.length ? btns[0].props.disabled : null, false, "9.45) 失败之后按钮恢复可点（不是卡死在进行态）");
			eq(chainBtnsOf(tree).filter((node) => txtOf(node) === "…").length, 0, "9.46) 没有哪颗卡在进行态（finally 复位了 busy 状态）");
			// 铅笔进编辑器再出来：0.9.6 t33 那条「Rendered fewer hooks」就是这一发撞的。
			const storeCard = nodesWhere(tree, isCard).find((node) => labelOf(node).startsWith("qwen21-inpaint-goohai"));
			try {
				storeCard.props.onClick({ ...clickFake });
				render("点开 store 条目抽屉");
				const pencils = nodesWhere(tree, (node) => /^编辑 /.test(labelOf(node)));
				eq(pencils.length, 1, "9.47) store 条目抽屉里那枚铅笔在（进编辑器的唯一入口）");
				pencils[0].props.onClick({ ...clickFake });
				await flush();
				render("铅笔进编辑器");
			} catch (error) {
				boom = `${error && error.name}: ${error && error.message}`;
				ok(false, `9.48) 点铅笔进编辑器不抛（把新 hook 段放到条件出口之后就红在这儿）：${boom}`);
			}
		}
		if (boom === "" && fell("编辑器帧")) {
			eq(nodesWhere(tree, isCard).length, 0, "9.49) 编辑器帧里卡片整段没了（列表页整段被替换，不是叠在下面）");
			ok(nodesWhere(tree, (node) => labelOf(node) === "返回列表").length >= 1 || textBlob(tree).includes("返回列表"), "9.50) 编辑器帧真到了（有「返回列表」那枚出口）");
			eq(chainBtnsOf(tree).length, 0, "9.51) 编辑器帧里没有卡片抽屉那颗按钮（别在编辑器里再摆一颗换链）");
		}
		eq(unhandled, 0, `9.52) 全程没有未处理的 Promise rejection（换链的每一发都有 catch／finally 收尾）`);
	}

	/* 源码位置钉：崩溃的两条根因都钉在【先后顺序】上，不钉行号。锚点带前导换行＋三个 tab，
	   因为搬过去那段注释里就写着同名文字，不锚定就会命中注释。 */
	const panelStart = CLIENT_SRC.indexOf("function WorkflowPanel({ kind");
	const panelPlain = stripComments(CLIENT_SRC.slice(panelStart, CLIENT_SRC.indexOf("\n\t\tconst TABS = [", panelStart)));
	const at = (needle) => panelPlain.indexOf(needle);
	const gate = at("\n\t\t\tif (editor) return renderEditor();");
	const gridLoop = at("\n\t\t\tvisible.forEach((entry, index) => {");
	const drawerCall = at("inpaintChainSwitchAvailable(entry) ? renderInpaintChainAction(entry) : null");
	ok(panelStart > 0 && gate > 0, "9.53) 面板本体与那一枚条件出口都锚得到（带前导换行＋三 tab，注释里那句同名文字不算）");
	ok(gridLoop > 0 && drawerCall > 0, "9.54) 卡片循环与抽屉里那次调用都锚得到（这两处就是首次引用点）");
	for (const decl of ["\n\t\t\tconst [chainSwitchBusyName", "\n\t\t\tconst [chainSwitchNotes", '\n\t\t\tconst chainSwitchBusyRef = useRef("");', "\n\t\t\tconst switchInpaintChain = ", "\n\t\t\tconst renderInpaintChainAction = ", "\n\t\t\tconst renderInpaintChainNote = "]) {
		const where = at(decl);
		ok(where > 0 && where < gate, `9.55) 「${decl.trim().slice(0, 36)}」住在条件出口【之前】（${where} < ${gate}）：hook 少几枚、常量撞 TDZ，起点都是它被放到条件出口之后`);
	}
	for (const decl of ["\n\t\t\tconst renderInpaintChainAction = ", "\n\t\t\tconst renderInpaintChainNote = ", "\n\t\t\tconst switchInpaintChain = "]) {
		const where = at(decl);
		ok(where > 0 && where < gridLoop && where < drawerCall, `9.56) 「${decl.trim().slice(0, 36)}」早于卡片循环（@${gridLoop}）与抽屉里那次调用（@${drawerCall}）—— 晚于它们就是 ReferenceError`);
	}
	const lateHooks = panelPlain
		.slice(Math.max(gate, 0))
		.split("\n")
		.filter((line) => /^\t\t\tuse(State|Ref|Effect|LayoutEffect|Callback|Memo)\(/.test(line));
	eq(lateHooks.length, 0, `9.57) 条件出口之后没有任何面板级 hook 调用（实得 ${lateHooks.length}：${lateHooks.map((line) => line.trim().slice(0, 34)).join(" / ")}）`);
}

/* ---------- §10 反向自变异：证明这张网真的会红 ---------- */
section("10. 反向自变异：把实现改坏三处，本文件相应几条必须红（跑法：node … --src=临时副本）");
{
	const mutations = [
		["把 kind 判据摘掉（局部重绘之外也放按钮）", 'if (entry.kind !== "inpaint") return false;', ""],
		["把 stamp 补位那一条摘掉（只有 tags 才算链）", "return stampVariant === null ? null : INPAINT_CHAIN_TAGS[stampVariant];", "return null;"],
		["把防重入摘掉（连点两下＝两发写盘）", 'if (chainSwitchBusyRef.current !== "") return;', ""],
	];
	for (const [label, from, to] of mutations) {
		if (!CLIENT_SRC.includes(from)) {
			ok(false, `10.x) 自变异锚点找不到（实现搬家了，这条自变异得跟着搬）：${from.slice(0, 40)}`);
			continue;
		}
		const mutated = CLIENT_SRC.replace(from, to);
		ok(mutated !== CLIENT_SRC, `10.${label}：改动真落到副本字节上了`);
	}
	ok(CLIENT_SRC.includes('if (entry.kind !== "inpaint") return false;') && CLIENT_SRC.includes('if (chainSwitchBusyRef.current !== "") return;'), "10.4) 现势里那三处判据都在（自变异才有对象可改）");
}

section("11. 收尾：断言计数");
console.log(`\n${assertions - failed}/${assertions} assertions passed`);
if (failed > 0 || unhandled > 0) {
	console.error(`${failed} FAILURES${unhandled ? ` / ${unhandled} unhandled rejections` : ""}`);
	process.exit(1);
}
