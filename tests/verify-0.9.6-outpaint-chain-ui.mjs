#!/usr/bin/env node
/*
 * verify-0.9.6-outpaint-chain-ui.mjs —— 0.9.6 t27 ＋ t33：「增链为扩图」这条出路的【客户端】契约网
 *
 * 为什么要这张网（t27 要修的两条 T8 finding，原始抱怨在 docs/0.9.6-recon.md §2.3 与本任务契约里）：
 *   一条 kind=outpaint 的旧条目（保存时没增上链，或压根没有插件元数据），打开扩图预览表只看到
 *   「外补链：未命中 …（请换一条带外补画板的工作流）」—— 条目已经存下了，用户换不了，也没有别的地方能补链。
 *   上传一张图存成 outpaint 时，保存回执把 outpaintChainResult 整个扔掉，「上传成功」听起来像「能用」。
 * 现势的出路有两条：① 扩图预览表缺链时卡上那颗「增链为扩图」（行为断言在
 *   tests/verify-outpaint-card-render.mjs §14，本文件不重复渲染那张卡）；② 设置页 outpaint 页签里
 *   那张卡片抽屉里同一颗图案；外加 ③ 上传回执按 outpaintChainResult 三态分开讲。
 *
 * t33 补的第四节（§8）钉的是另一发真机事故：那一整段（三个 hook ＋ 三枚常量）被写在面板末尾 ⇒
 *   点卡片时 chainActionAvailable 还在 TDZ（ReferenceError）、进编辑器时少 3 枚 hook
 *   （React 报「Rendered fewer hooks…」），两种都让整块内嵌设置区被错误边界吞掉，页面只剩 README。
 *   §4–§7 是「切片 + new Function」，它们不按声明顺序求值 ⇒ 那种事故从它们中间漏了出去。
 *   §8 因此不切片：把 client/index.js 的【整个工厂体】在桩环境里真求值，抓出真 WorkflowPanel，
 *   用极简 React（桩 window / fetch / document，不起真定时器）现势渲染并按手势点一遍，
 *   外加一组只认先后顺序、不认行号的位置钉（8.23–8.27）。
 *   反向自变异两条，都验过会红：旧字节（client/index.js 修复前的工作树副本）→ 8.7 报出真那句
 *   ReferenceError；只把三个 hook 挪到条件出口之后 → 8.25 + 帧间 hook 数（51 → 48）红。
 *
 * 本文件钉的是：这三处的【现势源码 + 真求值行为】。做法与前一份一致 —— 按代码锚点切片、new Function
 * 现势求值（不是在测试里抄一份逻辑），网络全部桩掉，不连 ComfyUI、不写盘。
 * 服务端那份回执形状按【只读】方式从 lib/ 取（先例：verify-outpaint-card-render.mjs:38 直接 import lib/outpaint.js），
 * 不在测试里抄一份字段清单 —— 抄的那份会跟内核漂，那就等于没钉。
 *
 * 用法：node tests/verify-0.9.6-outpaint-chain-ui.mjs            # 必须 exit 0
 *       node tests/verify-0.9.6-outpaint-chain-ui.mjs --src=副本  # 反向自变异时跑改动副本
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ROUTE_BASE_MODULE = await import(pathToFileURL(join(import.meta.dirname, "..", "lib", "http.js")).href);
const LIB_ROUTES_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "routes", "workflows.js"), "utf8");
const LIB_WORKFLOWS_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "workflows.js"), "utf8");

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

/* ---------- §0 切片：锚点是源码里现成的代码，不是行号 ---------- */
section("0. 三处出路的源码切片都切得出来（切不出来＝实现搬家了，这张网得跟着搬家）");
const cut = (from, to, what, fromOffset = 0) => {
	const start = CLIENT_SRC.indexOf(from, fromOffset);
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
const CHAIN_HELPERS_SRC = cut("const OUTPAINT_FORM_CHAIN_ROUTE =", "const OUTPAINT_FORM_COUNT_MIN =", "卡侧四枚纯 helper");
const KIT_LABEL_SRC = (CLIENT_SRC.match(/const OUTPAINT_FORM_KIT_LEVEL_LABELS = \{[^\n]*\};/) || [""])[0];
const MODULE_CHAIN_SRC = cut("const DRAWER_CHAIN_ICON_PATHS =", "/* 条目级中文透传", "上传回执 + 抽屉图案表");
const PANEL_AVAILABLE_SRC = cut("const chainActionAvailable = (entry) => {", "const renderChainAction = (entry) =>", "面板里的判定与提交");
/* 终点锚（0.9.6 t33 之后）：这一整段搬到了 reload 之后、`void reload();` 那条 useEffect 之前 ——
   留在面板末尾会撞 TDZ／hook 顺序（真机崩溃，见 §8）。第一个锚就是【位置钉】：
   旧字节里这一段住在面板末尾，只有备用锚够得着 ⇒ 0.12／0.13 会红（反向自变异验的就是这一发），
   同时备用锚保证 §4–§6 还能求值、§8 能把真机那句 ReferenceError 原样报出来。 */
const PANEL_PRIMARY = "\n\t\t\tuseEffect(() => {\n\t\t\t\tvoid reload();";
const PANEL_FALLBACK = "\n\t\t\treturn h(";
const anchorUsed = {};
const cutAny = (from, ends, what) => {
	const start = CLIENT_SRC.indexOf(from);
	if (start < 0) {
		ok(false, `切片起点找不到：${from}（${what}）`);
		anchorUsed[what] = -1;
		return "";
	}
	for (let i = 0; i < ends.length; i += 1) {
		const end = CLIENT_SRC.indexOf(ends[i], start + from.length);
		if (end >= 0) {
			anchorUsed[what] = i;
			return CLIENT_SRC.slice(start, end);
		}
	}
	ok(false, `切片终点找不到：${ends.join(" 或 ")}（${what}）`);
	anchorUsed[what] = -1;
	return "";
};
const PANEL_ACTION_SRC = cutAny("const renderChainAction = (entry) =>", [PANEL_PRIMARY, PANEL_FALLBACK], "面板抽屉按钮本体");
const PANEL_BLOCK_SRC = cutAny("/* ---- 0.9.6 t15 需求① · t27：", [PANEL_PRIMARY, PANEL_FALLBACK], "面板里那一整段（两条注释＋三个 hook＋三枚常量）");
ok(CHAIN_HELPERS_SRC.includes("outpaintChainOutcomeOf"), "0.1) 卡侧 helper 段里确实有 outpaintChainOutcomeOf（回执读成结构的那一枚）");
ok(MODULE_CHAIN_SRC.includes("uploadChainReceiptOf"), "0.2) 上传回执 helper 在模块级那一段里（不在组件里，测试能单独求值）");
ok(PANEL_AVAILABLE_SRC.includes("addChainToEntry"), "0.3) 设置页那一发的提交器在 WorkflowPanel 里（能拿到 reload／flash）");
ok(PANEL_ACTION_SRC.includes("renderChainAction"), "0.4) 抽屉按钮本体在 WorkflowPanel 里（抽屉那行只放一次函数调用 ⇒ 计数钉不动）");
ok(KIT_LABEL_SRC.startsWith("const OUTPAINT_FORM_KIT_LEVEL_LABELS"), "0.5) 画板档位表切得出来（回执里那句人话取自它）");
ok(PANEL_BLOCK_SRC.includes("const [chainBusyName") && PANEL_BLOCK_SRC.includes("const chainBusyRef = useRef"), `0.9) 三个 hook 与三枚常量是一整段（切出来 ${PANEL_BLOCK_SRC.length} 字符；拆成两段就会有一段落在条件出口之后）`);
ok(PANEL_BLOCK_SRC.includes("const renderChainAction = (entry) =>"), "0.10) 判定、提交、按钮本体同属一段（三段分开就有一段会被写到后面）");
eq(anchorUsed["面板抽屉按钮本体"], 0, "0.11) renderChainAction 之后紧跟着就是 reload 那条 useEffect ⇒ 这段住在条件出口之前（旧字节它在面板末尾，只有备用锚够得着 ⇒ 这一条红）");
eq(anchorUsed["面板里那一整段（两条注释＋三个 hook＋三枚常量）"], 0, "0.12) 整段的右边界也停在 reload 那条 useEffect 上（同上，位置钉）");

/* ---------- 求值：把现势源码跑起来，不是抄一份 ---------- */
const hStub = (type, props, ...children) => ({ __el: true, type, props: props || {}, children: children.flat(Infinity) });
const chainApi = new Function(
	/* 档位表【不能】当参数传进来：切片里自带那份 const 声明会和同名参数撞车（同名两次声明）。
	   所以让切片自己在函数作用域里声明，helper 闭包读的就是这份现势措辞。 */
	`${CHAIN_HELPERS_SRC}\n${KIT_LABEL_SRC}\nreturn { OUTPAINT_FORM_CHAIN_ROUTE, outpaintChainAddBodyOf, outpaintChainStringsOf, outpaintChainOutcomeOf, outpaintChainNoteOf, outpaintChainDetailOf };`,
)();
/* 档位表按源码原样切出来求值（先例：verify-outpaint-card-render.mjs:211 那种单行切法），
   这样 §2 里那句「画板 孤海外补画板」用的是现势那份措辞，不是测试里的手抄副本。 */
const realLabels = new Function(`${KIT_LABEL_SRC}\nreturn OUTPAINT_FORM_KIT_LEVEL_LABELS;`)();
const api = { ...chainApi, OUTPAINT_FORM_KIT_LEVEL_LABELS: realLabels };
const moduleApi = new Function(
	"outpaintChainStringsOf",
	"OUTPAINT_FORM_KIT_LEVEL_LABELS",
	`${MODULE_CHAIN_SRC}\nreturn { uploadChainReceiptOf, DRAWER_CHAIN_ICON_PATHS, DRAWER_CHAIN_ICON_BTN_W };`,
)(api.outpaintChainStringsOf, realLabels);

/* ---------- §1 请求体：客户端只会发 {name, action:"add"} ---------- */
section("1. 增链请求体：只有 {name, action:\"add\"}（撤销走 remove，那条不在本任务里，客户端不替用户发）");
{
	const body = api.outpaintChainAddBodyOf("legacy-outpaint");
	eq(JSON.stringify(body), JSON.stringify({ name: "legacy-outpaint", action: "add" }), "1.1) 体就是这两个键，一个不多一个不少");
	eq(api.outpaintChainAddBodyOf(null).name, "", "1.2) 名字拿不到时给空串（服务端会以中文 400 顶回来，客户端不自己编名字）");
	eq(typeof api.outpaintChainAddBodyOf(42).name, "string", "1.3) 名字不是字符串也归一成字符串（不把 number 塞进 JSON 让服务端猜）");
	/* 服务端那两条 action 的取值（只读源码对账）：客户端只能发 add。 */
	ok(
		/path: `\$\{ROUTE_BASE\}\/workflows\/outpaint-chain`/.test(LIB_ROUTES_SRC)
			&& /action !== "add" && action !== "remove"/.test(LIB_ROUTES_SRC)
			&& /if \(action === "remove"\)/.test(LIB_ROUTES_SRC),
		"1.4) 服务端那条路由存在、add／remove 两条路都在（lib/routes/workflows.js 现势 ⇒ 客户端只发 add 是有对家的）",
	);
	ok(!/outpaint-chain[\s\S]{0,400}action\s*[:=]\s*"remove"/.test(plain), "1.5) 客户端这段里没有任何 action:「remove」—— 撤销按钮不在这次范围里，别顺手多发一发写盘");
}

/* ---------- §2 回执读成结构：成功／本来就有／没成 三态 ---------- */
section("2. outpaintChainOutcomeOf + outpaintChainNoteOf：三种回执各自讲各自的真话");
{
	const stamped = api.outpaintChainOutcomeOf({ ok: true, status: 200, data: { alreadyChained: false, outpaintChain: { addedAt: "2026-12-17T02:00:00.000Z", mask: null }, board: { kind: "goohai-board", class: "OutpaintBoard", node: "12" }, notes: ["已把 #7 的 four corners 改接到 #12 的 four corners"], problems: [] } });
	eq(stamped.ok, true, "2.1) 带回增链元数据 ⇒ 成功");
	eq(stamped.already, false, "2.2) alreadyChained:false ⇒ 这次是真写上的（回执要能说「已增链」）");
	eq(stamped.chained, true, "2.3) chained:true ⇒ 上层可以据此刷新列表");
	const stampedNote = api.outpaintChainNoteOf(stamped);
	ok(stampedNote.includes("已完成补链"), `2.4) 成功回执说的是 backlog 375-378 点名的那句「已完成补链」：${stampedNote}`);
	/* 0.9.7 ②（队长裁定）：画板档位与服务端 notes 从可见回执退到 outpaintChainDetailOf ——
	   卡片那一格的 title 与诊断读得到，服务端那几句本身一字未改。两条语义（走现势档位表、
	   notes 原样带出）照旧，只是钉改读 detail；可见那一格收敛到「已完成补链」。 */
	ok(api.outpaintChainDetailOf(stamped).includes("孤海外补画板"), "2.5) 档位仍取自现势档位表并写进 detail（不是测试里手抄）");
	ok(api.outpaintChainDetailOf(stamped).includes("已把 #7 的 four corners 改接到 #12 的 four corners"), "2.6) 服务端 notes 原样带出（改了哪条边用户能核对，客户端不替它圆场）—— 现在在 detail 里");
	ok(!stampedNote.includes("孤海外补画板") && !stampedNote.includes("已把 #7"), "2.6b) 可见回执里不再念档位与服务端长说明（② 要的就是这条收敛）");

	const already = api.outpaintChainOutcomeOf({ ok: true, status: 200, data: { alreadyChained: true, outpaintChain: null, notes: ["这条图自带外补画板"], problems: [] } });
	eq(already.ok, true, "2.7) alreadyChained:true ⇒ 也是成功（幂等不是错误）");
	eq(already.chained, false, "2.8) 但 chained:false ⇒ 没改图，UI 不能声称「已增链」");
	const alreadyNote = api.outpaintChainNoteOf(already);
	ok(alreadyNote.includes("本来就有") && !alreadyNote.includes("已增链为扩图"), `2.9) 幂等回执只说「本来就有」不说「已增链」：${alreadyNote}`);

	const bad = api.outpaintChainOutcomeOf({ ok: false, status: 400, data: { error: "这条 API 图里认不出可以换成外补画板的落点" } });
	eq(bad.ok, false, "2.10) 400 ⇒ 失败");
	ok(bad.problem.includes("认不出"), "2.11) data.error 那句中文原样进 problem（sendError 的体就是这一份）");
	ok(api.outpaintChainNoteOf(bad).startsWith("增链失败："), "2.12) 失败回执开头是「增链失败：」（上层据此走 error 配色）");

	const problems = api.outpaintChainOutcomeOf({ ok: false, status: 400, data: { problems: ["落点认不出", "画板节点类不在这台机器上"] } });
	ok(problems.problem === "落点认不出；画板节点类不在这台机器上", `2.13) 没有 data.error 时按 problems 拼（实得「${problems.problem}」）`);

	const html = api.outpaintChainOutcomeOf({ ok: false, status: 502, data: null });
	ok(html.problem === "HTTP 502", `2.14) 非 JSON／空体退 HTTP 码（代理层 502 那种体不是 JSON，别显示 undefined：${html.problem}）`);

	const emptyish = api.outpaintChainOutcomeOf({ ok: true, status: 200, data: { alreadyChained: false, outpaintChain: null, notes: ["没改动任何东西"] } });
	eq(emptyish.ok, false, "2.15) 2xx 但既没写上也非本来就有 ⇒ 按【没成】处理（不假称成功，这是 acceptance ① 的反面）");
	ok(emptyish.problem.includes("HTTP 200"), `2.16) 这种「200 但没成功」也要有个可显示的原因：${emptyish.problem}`);
	eq(api.outpaintChainNoteOf(null), "", "2.17) 没有 outcome 就回空串（上层不渲一行「undefined」）");
}

/* ---------- §3 上传回执：outpaintChainResult 三态分开讲 ---------- */
section("3. uploadChainReceiptOf：已上传／已增链／本来就有／【没链上要讲清楚】");
{
	const plainReceipt = moduleApi.uploadChainReceiptOf("new-kit", null);
	ok(plainReceipt.text.includes('模型现在可以用 workflow="new-kit"'), `3.1) 没有这条键（kind 不是 outpaint）⇒ 旧文案一字不动：${plainReceipt.text}`);
	eq(plainReceipt.level, "ok", "3.2) 与增链无关的那条不打 error 色（不无端吓用户）");

	const applied = moduleApi.uploadChainReceiptOf("new-kit", { applied: true, alreadyChained: false, board: { kind: "core-pad" }, notes: ["已写外补链"], problems: [] });
	ok(applied.text.includes("已上传") && applied.text.includes("已完成补链"), `3.3) 真增上了才说「已完成补链」：${applied.text}`);
	ok(applied.text.includes('模型现在可以用 workflow="new-kit"'), "3.4) 只有这种情形才告诉用户可以直接用（模型可用那句只在链上成功时出现）");
	ok(applied.detail.includes("核心补边节点"), "3.5) 画板档位取自现势档位表（0.9.7 ②：退到 detail，不是从回执里删掉）");

	const alreadyUpload = moduleApi.uploadChainReceiptOf("new-kit", { applied: false, alreadyChained: true, board: null, notes: [], problems: [] });
	ok(alreadyUpload.text.includes("本来就有") && alreadyUpload.text.includes('模型现在可以用 workflow="new-kit"'), `3.6) 自带画板：说清「没改图」但可以用：${alreadyUpload.text}`);
	eq(alreadyUpload.level, "ok", "3.7) 这一档不是错误");
	ok(!alreadyUpload.text.includes("已完成补链"), "3.7b) 幂等那支不许冒领「已完成补链」（0.9.6 的 2.9 同一条护栏，换了措辞照样钉）");

	const missed = moduleApi.uploadChainReceiptOf("new-kit", { applied: false, alreadyChained: false, board: null, notes: [], problems: ["这条 API 图里认不出可以换成外补画板的落点"] });
	eq(missed.level, "error", "3.8) 没链上 ⇒ error 色（0.9.5 之前这里是一句「已上传」，用户直到打开表单才发现跑不了）");
	eq(missed.chained, false, "3.9) 没链上 ⇒ chained:false：不把失败混进成功（语义护栏没因为文案变短而松）");
	ok(!missed.text.includes("已完成补链"), "3.9b) 同一件事从文案侧再钉一次：没链上就不说「已完成补链」");
	ok(missed.detail.includes("认不出可以换成外补画板的落点"), "3.10) 服务端那句原因原样带出（0.9.7 ②：在 detail → console 诊断里，一个字没丢）");
	ok(missed.detail.includes("422"), "3.11) 讲清后果：这条目现在提交会被 422 拒（不然用户不知道严重性）");
	ok(missed.text.includes("【增链】"), "3.12) 回执给出路：在哪点能把链补上（按钮可见文字也收成「增链」，这里钉的是带括号的「【增链】」）");

	const noWhy = moduleApi.uploadChainReceiptOf("new-kit", { applied: false, alreadyChained: false });
	ok(noWhy.detail.includes("服务端没有给出原因"), `3.13) 服务端连 notes／problems 都没给 ⇒ 说实话而不是留空：${noWhy.detail}`);
	/* notes 也能当原因用（problems 空时）：服务端 add 失败路走 problems，save 路把 chainResult.problems 直接带上。 */
	const whyNotes = moduleApi.uploadChainReceiptOf("new-kit", { applied: false, alreadyChained: false, notes: ["内嵌默认条目不可写"] });
	ok(whyNotes.detail.includes("内嵌默认条目不可写"), "3.14) problems 空时退到 notes 里的原因（同样在 detail 里）");

	/* 反向自变异：把「没链」那一档伪装成成功，这张网必须红（跑在内存里，不动仓库文件）。 */
	/* 0.9.7 ② 之后换的针：文案收成短句、细节进 detail ⇒ 变异点跟着改到「level 翻 ok + 把没链上那句主句
	   伪装成已完成补链」。这一发自变异仍然是真的改到了源码（3.15 钉着），3.16 才不是空跑。 */
	const mutatedSrc = MODULE_CHAIN_SRC.replace("return {\n\t\t\t\tlevel: \"error\",", "return {\n\t\t\t\tlevel: \"ok\",").replace("当前工作流无外补蒙版节点组", "已完成补链");
	ok(mutatedSrc !== MODULE_CHAIN_SRC, "3.15) 自变异确实改到了源码（没改到＝下面那条断言是空跑的）");
	const mutatedApi = new Function("outpaintChainStringsOf", "OUTPAINT_FORM_KIT_LEVEL_LABELS", `${mutatedSrc}\nreturn { uploadChainReceiptOf };`)(api.outpaintChainStringsOf, realLabels);
	const mutatedMissed = mutatedApi.uploadChainReceiptOf("new-kit", { applied: false, alreadyChained: false, problems: ["落点认不出"] });
	ok(mutatedMissed.level === "ok" && !mutatedMissed.text.includes("当前工作流无外补蒙版节点组"), "3.16) 变异版把失败混成成功（上面 3.8／3.9／3.9b 三条钉就是为这一发存在的）");
}

/* ---------- §4 抽屉那颗图案：判定表（需求④：已增链／自带链的条目不误导） ---------- */
section("4. chainActionAvailable：只有「这一页 + 盘上条目 + 没有增链元数据」才出现按钮");
{
	const panel = new Function(
		"kind",
		"chainHidden",
		"setChainHidden",
		"chainBusyName",
		"setChainBusyName",
		/* 防重入那颗 ref 由测试递一份真对象（切片里的 addChainToEntry 读 chainBusyRef.current）。
		   实现要是退回「只判断 chainBusyName 状态」，这份参数就没人读 ⇒ 5.10 会数出发错的 POST，照样红。 */
		"chainBusyRef",
		"jsonPostStatus",
		"OUTPAINT_FORM_CHAIN_ROUTE",
		"outpaintChainAddBodyOf",
		"outpaintChainOutcomeOf",
		"outpaintChainNoteOf",
		"flash",
		"reload",
		"h",
		"drawerIcon",
		"drawerIconButtonStyle",
		"DRAWER_CHAIN_ICON_PATHS",
		"DRAWER_CHAIN_ICON_BTN_W",
		`${PANEL_AVAILABLE_SRC}\n${PANEL_ACTION_SRC}\nreturn { chainActionAvailable, addChainToEntry, renderChainAction };`,
	)(
		"outpaint",
		{},
		() => {},
		"",
		() => {},
		{ current: "" },
		async () => ({ ok: true, status: 200, data: {} }),
		api.OUTPAINT_FORM_CHAIN_ROUTE,
		api.outpaintChainAddBodyOf,
		api.outpaintChainOutcomeOf,
		api.outpaintChainNoteOf,
		() => {},
		async () => {},
		hStub,
		(paths) => ({ __icon: paths }),
		{ width: "30px", height: "30px" },
		moduleApi.DRAWER_CHAIN_ICON_PATHS,
		moduleApi.DRAWER_CHAIN_ICON_BTN_W,
	);
	eq(panel.chainActionAvailable({ name: "a", source: "store" }), true, "4.1) 盘上条目 + 没有 outpaintChain ⇒ 出现（t27 要救的就是这一类）");
	eq(panel.chainActionAvailable({ name: "a", source: "store", outpaintChain: { addedAt: "2026-12-17T02:00:00.000Z" } }), false, "4.2) 已经增过链 ⇒ 不出现（需求④：不误导）");
	eq(panel.chainActionAvailable({ name: "a", source: "builtin" }), false, "4.3) 内嵌默认条目 ⇒ 不出现（盘上那张图不该被这条按钮改，服务端也会以中文 400 顶回来）");
	eq(panel.chainActionAvailable(null), false, "4.4) 空条目 ⇒ 不出现（不拿 undefined.name 去发请求）");
	eq(panel.chainActionAvailable({ name: "a", source: "store", outpaintChain: null }), true, "4.5) outpaintChain:null（列表里「没有这条键」的现势形状）⇒ 仍然出现：旧条目没链就是这一类");
	/* kind 是面板参数（当前页签）：换到别的页签就不该看到这颗。再求一份 kind="edit" 的实例。 */
	const editPanel = new Function(
		"kind",
		"chainHidden",
		`${PANEL_AVAILABLE_SRC}\nreturn { chainActionAvailable };`,
	)("edit", {});
	eq(editPanel.chainActionAvailable({ name: "a", source: "store" }), false, "4.6) 不在扩图页签 ⇒ 不出现（生图／编辑那一页掺不上这事）");
	const hiddenPanel = new Function("kind", "chainHidden", `${PANEL_AVAILABLE_SRC}\nreturn { chainActionAvailable };`)("outpaint", { a: true });
	eq(hiddenPanel.chainActionAvailable({ name: "a", source: "store" }), false, "4.7) 服务端刚说「本来就有」⇒ 本地把它收掉，不再摆一颗点了也是幂等的按钮");
}

/* ---------- §5 抽屉那一发：POST 形状、防重入、成功才刷新 ---------- */
section("5. addChainToEntry：一发 POST／连点只发一发／成功才 reload／失败与幂等各自落 flash");
{
	const mountPanel = (opts) => {
		const posts = [];
		const flashes = [];
		let reloads = 0;
		let hidden = {};
		let busy = "";
		const instance = new Function(
			"kind",
			"chainHidden",
			"setChainHidden",
			"chainBusyName",
			"setChainBusyName",
			/* 防重入那颗 ref 由测试递一份真对象（切片里的 addChainToEntry 读 chainBusyRef.current）。
			   实现要是退回「只判断 chainBusyName 状态」，这份参数就没人读 ⇒ 5.10 会数出发错的 POST，照样红。 */
			"chainBusyRef",
			"jsonPostStatus",
			"OUTPAINT_FORM_CHAIN_ROUTE",
			"outpaintChainAddBodyOf",
			"outpaintChainOutcomeOf",
			"outpaintChainNoteOf",
			"flash",
			"reload",
			`${PANEL_AVAILABLE_SRC}\nreturn { chainActionAvailable, addChainToEntry };`,
		)(
			"outpaint",
			{},
			(updater) => {
				hidden = typeof updater === "function" ? updater(hidden) : updater;
			},
			busy,
			(value) => {
				busy = typeof value === "function" ? value(busy) : value;
			},
			{ current: "" },
			async (route, body) => {
				posts.push({ route, body });
				if (opts.postThrows) throw new Error(opts.postThrows);
				return opts.post;
			},
			api.OUTPAINT_FORM_CHAIN_ROUTE,
			api.outpaintChainAddBodyOf,
			api.outpaintChainOutcomeOf,
			api.outpaintChainNoteOf,
			(text, level) => flashes.push({ text, level }),
			async () => {
				reloads += 1;
			},
		);
		return { instance, posts, flashes, hidden: () => hidden, reloads: () => reloads, busy: () => busy };
	};
	/* ① 成功：一发、体对、flash 说「已增链」、reload 一次 */
	const done = mountPanel({ post: { ok: true, status: 200, data: { alreadyChained: false, outpaintChain: { addedAt: "x" }, board: { kind: "goohai-board" }, notes: [] } } });
	await done.instance.addChainToEntry({ name: "legacy-outpaint", source: "store" });
	eq(done.posts.length, 1, "5.1) 一次点击＝一发请求");
	eq(done.posts[0].route, api.OUTPAINT_FORM_CHAIN_ROUTE, "5.2) 打的就是那条增链路由");
	eq(JSON.stringify(done.posts[0].body), JSON.stringify({ name: "legacy-outpaint", action: "add" }), `5.3) 体是 {name, action:"add"}：${JSON.stringify(done.posts[0].body)}`);
	eq(done.flashes.length, 1, "5.4) 回执只落一条 flash（不刷屏）");
	ok(done.flashes[0].text.includes("已完成补链"), `5.5) flash 里说「已完成补链」（0.9.7 ② 收敛后的措辞）：${done.flashes[0].text}`);
	eq(done.flashes[0].level, "ok", "5.6) 成功走 ok 色");
	eq(done.reloads(), 1, "5.7) 成功之后重拉列表（元数据回来了 ⇒ 按钮随之消失，不会摆着一颗点了没变化的按钮）");
	eq(done.hidden()["legacy-outpaint"], undefined, "5.8) 真写上链的那条【不】进 chainHidden（它靠列表里的元数据消失，不需要本地记一笔）");
	eq(done.busy(), "", "5.9) 落定后 busy 复位");

	/* ② 防重入：busy 期间再点一次，不发第二发（连点两下＝两次写盘） */
	const double = mountPanel({ post: { ok: true, status: 200, data: { alreadyChained: false, outpaintChain: { addedAt: "x" } } } });
	const firstCall = double.instance.addChainToEntry({ name: "legacy-outpaint", source: "store" });
	double.instance.addChainToEntry({ name: "legacy-outpaint", source: "store" });
	await firstCall;
	await new Promise((resolve) => setTimeout(resolve, 0));
	eq(double.posts.length, 1, `5.10) 同一发没落定前连点两次只写一次盘（实得 ${double.posts.length} 发）`);

	/* ③ 失败：flash error + 服务端原因，不 reload */
	const fail = mountPanel({ post: { ok: false, status: 400, data: { error: "这条 API 图里认不出可以换成外补画板的落点" } } });
	await fail.instance.addChainToEntry({ name: "legacy-outpaint", source: "store" });
	eq(fail.flashes.length, 1, "5.11) 失败也落一条 flash（静默失败是最坏的一种）");
	eq(fail.flashes[0].level, "error", "5.12) 失败走 error 色");
	ok(fail.flashes[0].text.includes("认不出"), "5.13) 服务端那句中文原因原样到达");
	eq(fail.reloads(), 0, "5.14) 没改成就刷列表 ⇒ 刷新只会让人以为已经补上（成功才刷新）");

	/* ④ 幂等：说「本来就有」，并把它本地收掉 */
	const already = mountPanel({ post: { ok: true, status: 200, data: { alreadyChained: true, outpaintChain: null, notes: ["这条图自带外补画板"] } } });
	await already.instance.addChainToEntry({ name: "author-kit", source: "store" });
	ok(already.flashes[0].text.includes("本来就有"), `5.15) 幂等分支说真话：${already.flashes[0].text}`);
	eq(already.reloads(), 1, "5.16) 幂等也算成功 ⇒ 刷新一次（列表里也许真带出探测结果）");
	eq(already.hidden()["author-kit"], true, "5.17) 随后本地收掉这颗按钮（列表行没有元数据时也不会反复摆一颗）");
	eq(already.instance.chainActionAvailable({ name: "author-kit", source: "store" }), true, "5.18) 注：这里喂的是新建的 chainHidden={} 实例，所以仍为 true —— 上面 4.7 钉的才是真生效的那一步");

	/* ⑤ 抛错（网络断／代理炸）：也落 error 回执，不 reload */
	const boom = mountPanel({ postThrows: "Failed to fetch" });
	await boom.instance.addChainToEntry({ name: "legacy-outpaint", source: "store" });
	eq(boom.flashes.length, 1, "5.19) 抛错路径也有回执");
	ok(boom.flashes[0].text.includes("Failed to fetch") && boom.flashes[0].level === "error", `5.20) 抛错原样报出来：${boom.flashes[0].text}`);
	eq(boom.reloads(), 0, "5.21) 抛错不刷列表");
	eq(boom.busy(), "", "5.22) finally 把 busy 复位（不然按钮永远灰着）");
}

/* ---------- §6 抽屉按钮本体：图标、宽度、无障碍名字、无引导文字 ---------- */
section("6. renderChainAction：图标＋中文无障碍名；宽度不撑破最窄列；没点过时不是进行态");
{
	const drawn = [];
	const panel = new Function(
		"chainBusyName",
		"chainHidden",
		"kind",
		"h",
		"drawerIcon",
		"drawerIconButtonStyle",
		"DRAWER_CHAIN_ICON_PATHS",
		"DRAWER_CHAIN_ICON_BTN_W",
		// title 里那句「POST /comfyui/workflows/outpaint-chain」是现势常量，测试不替它编。
		"OUTPAINT_FORM_CHAIN_ROUTE",
		`${PANEL_ACTION_SRC}\nreturn { renderChainAction };`,
	)("", {}, "outpaint", hStub, (paths) => ({ __icon: paths }), { width: "30px", height: "30px" }, moduleApi.DRAWER_CHAIN_ICON_PATHS, moduleApi.DRAWER_CHAIN_ICON_BTN_W, api.OUTPAINT_FORM_CHAIN_ROUTE);
	const node = panel.renderChainAction({ name: "legacy-outpaint", source: "store" });
	drawn.push(node);
	eq(node.type, "button", "6.1) 是真 button（不是 div 装出来的假按钮）");
	eq(node.props.type, "button", "6.2) type=\"button\"（在表单里不 submit）");
	eq(node.props["data-comfyui-add-chain"], "legacy-outpaint", "6.3) 带条目名的 data 属性（测试与真机都要能点名这一枚）");
	ok(String(node.props["aria-label"]).includes("增链为扩图") && String(node.props["aria-label"]).includes("legacy-outpaint"), `6.4) 读屏有名字且点名条目：${node.props["aria-label"]}`);
	ok(String(node.props.title).includes("outpaint-chain"), "6.5) title 里写清这条 POST 的落点（用户能核对要发生什么）");
	eq(node.props.disabled, false, "6.6) 空闲态不 disabled");
	ok(node.props.style.width === `${moduleApi.DRAWER_CHAIN_ICON_BTN_W}px`, `6.7) 这枚宽 ${moduleApi.DRAWER_CHAIN_ICON_BTN_W}px（比四枚图案窄 6px 的账见 6.10）`);
	eq(node.__el ? node.children.length : node.children.length, 1, "6.8) 只有一枚图标 child ⇒ 按钮上不印文字（抽屉那行放不下第五段文字，文字走 title/aria-label）");
	ok(node.children[0].__icon === moduleApi.DRAWER_CHAIN_ICON_PATHS, "6.9) 图标取自这张新路径表，没有塞进 DRAWER_ICON_PATHS（那张表被 verify-drawer-align.mjs:138 钉成四键不多不少）");
	/* 宽度账（同一套算术，verify-drawer-align.mjs:126-135 那条 240px 最窄列）：
	   四枚 30px ＋ 本枚 24px ＋ 六段 gap 6px ＋ 中文 chip ≈40px ＋ 左右内边距 16px。 */
	const rowGap = Number((CLIENT_SRC.match(/gap:\s*"(\d+)px"/g) || []).map((text) => Number(text.match(/\d+/)[0])).sort((a, b) => a - b)[0]);
	const total = 4 * 30 + moduleApi.DRAWER_CHAIN_ICON_BTN_W + 6 * 6 + 40 + 16;
	ok(total <= 240, `6.10) 五枚图案挤进最窄列：${total}px ≤ 240px（gap 读自源码最小值 ${rowGap}px；超了就会换行或被 overflow:hidden 裁掉）`);
	eq(Object.keys(new Function(`${(CLIENT_SRC.match(/const DRAWER_ICON_PATHS = \{[\s\S]*?\};/) || [""])[0]}\nreturn DRAWER_ICON_PATHS;`)()).sort().join(","), "pencil,skill,tags,trash", "6.11) DRAWER_ICON_PATHS 仍是那四键（本任务没往那张表加东西）");
	const busyPanel = new Function("chainBusyName", "chainHidden", "kind", "h", "drawerIcon", "drawerIconButtonStyle", "DRAWER_CHAIN_ICON_PATHS", "DRAWER_CHAIN_ICON_BTN_W", "OUTPAINT_FORM_CHAIN_ROUTE", `${PANEL_ACTION_SRC}\nreturn { renderChainAction };`)("legacy-outpaint", {}, "outpaint", hStub, (paths) => ({ __icon: paths }), { width: "30px" }, moduleApi.DRAWER_CHAIN_ICON_PATHS, moduleApi.DRAWER_CHAIN_ICON_BTN_W, api.OUTPAINT_FORM_CHAIN_ROUTE);
	const busyNode = busyPanel.renderChainAction({ name: "legacy-outpaint", source: "store" });
	eq(busyNode.props.disabled, true, "6.12) 在途 disabled（整页一次只发一发）");
	eq(busyNode.children[0], "…", "6.13) 在途换成进行态标记（不是把按钮整枚抹掉，用户要知道点了有用）");
	/* 点一下：stopPropagation 必须挡住（否则冒泡成「点空白收起抽屉」，用户点了没反应）。 */
	let stopped = 0;
	const clickPanel = new Function("chainBusyName", "chainHidden", "kind", "h", "drawerIcon", "drawerIconButtonStyle", "DRAWER_CHAIN_ICON_PATHS", "DRAWER_CHAIN_ICON_BTN_W", "OUTPAINT_FORM_CHAIN_ROUTE", "addChainToEntry", `${PANEL_ACTION_SRC}\nreturn { renderChainAction };`)("", {}, "outpaint", hStub, (paths) => ({ __icon: paths }), { width: "30px" }, moduleApi.DRAWER_CHAIN_ICON_PATHS, moduleApi.DRAWER_CHAIN_ICON_BTN_W, api.OUTPAINT_FORM_CHAIN_ROUTE, async () => {});
	clickPanel.renderChainAction({ name: "legacy-outpaint", source: "store" }).props.onClick({ stopPropagation: () => { stopped += 1; } });
	eq(stopped, 1, "6.14) onClick 里挡冒泡（不然这一发会被当成「点空白收起抽屉」，抽屉关了用户看不到回执）");
}

/* ---------- §7 不自动写盘：链只在被点的那一发里写 ---------- */
section("7. 没有任何自动路径会写盘：useEffect 里没有增链请求，抽屉那行只放一次调用");
{
	/* 每一条 useEffect( 都做括号配对，断言里面不含那条路由 ⇒ 「一打开表单就自动补链」这种写法进不来。 */
	const effectBlocks = [];
	for (let i = plain.indexOf("useEffect("); i >= 0; i = plain.indexOf("useEffect(", i + 1)) {
		let depth = 0;
		let end = i;
		for (let j = i + "useEffect".length; j < plain.length; j += 1) {
			if (plain[j] === "(") depth += 1;
			else if (plain[j] === ")") {
				depth -= 1;
				if (depth === 0) {
					end = j;
					break;
				}
			}
		}
		effectBlocks.push(plain.slice(i, end + 1));
	}
	ok(effectBlocks.length > 20, `7.1) 括号配对抓到 ${(effectBlocks.length)} 段 useEffect（少于 20 段＝切片器不可信，下面的断言就是空跑）`);
	ok(!effectBlocks.some((block) => block.includes("OUTPAINT_FORM_CHAIN_ROUTE")), `7.2) ${effectBlocks.length} 段 useEffect 里没有任何一段打增链路由（需求④：不自动打开表单即写盘）`);
	eq((plain.match(/jsonPostStatus\(\s*OUTPAINT_FORM_CHAIN_ROUTE/g) || []).length, 2, "7.3) 这条路由全文件只有两处真调用：预览表卡上那一发 + 设置页那一发（第三处＝有人偷偷自动发）");
	eq((plain.match(/chainActionAvailable\(entry\) \? renderChainAction\(entry\) : null/g) || []).length, 1, "7.4) 抽屉那行只放一次调用（按钮本体住在面板末尾 ⇒ 抽屉里的 drawerIcon／aria-label 计数钉都不动）");
	ok(/outpaintChainResult/.test(LIB_ROUTES_SRC), "7.5) 服务端保存回执确实带 outpaintChainResult 这条键（上传回执不是客户端凭空造的字段）");
	ok(!/bindings:[^\n]*filter|bindings:[^\n]*slice/.test(plain.slice(plain.indexOf("onUploadFile"), plain.indexOf("onUploadFile") + 4000)), "7.6) 上传那一路没有裁剪 bindings（T8 的 F1 由服务端 autoBind 修，客户端不绕 —— 契约里点名这条）");
}

/* ---------- §8 t33 真机崩溃回归：真挂载一次，按用户手势点一遍 ---------- */
section("8. t33 真机崩溃回归：挂真工厂体 → 点卡片开抽屉 → 点增链图案 → 点铅笔进编辑器（旧字节这一节必须红）");
{
	/* 为什么还要挂载：§4–§6 全靠「切片 + new Function」，它们【不】按面板里的声明顺序求值 ⇒
	   0.9.6 t33 那两条真机崩溃（点卡片撞 TDZ；进编辑器「Rendered fewer hooks」，用户看到的是
	   「内嵌设置页点卡片后整个设置模块消失，只剩 README 文档」）正是从这张网里漏出去的。
	   这一节不切片：把 client/index.js 的【整个工厂体】在桩环境里真求值，抓出真 WorkflowPanel，
	   用极简 React 现势渲染，再按用户手势点一遍：卡片 → 抽屉里那颗增链图案 → 铅笔。 */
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
	const chainBtnsOf = (root) => nodesWhere(root, (node) => node.props && Object.prototype.hasOwnProperty.call(node.props, "data-comfyui-add-chain"));
	const clickFake = { stopPropagation() {}, preventDefault() {} };

	/* 桩：两条真机那样的 outpaint 条目 —— 一条没链（真机 12/15 那两条的替身），一条已增链。 */
	const rows = [
		{ name: "legacy-outpaint", kind: "outpaint", source: "store", tags: [], bindings: [], defaults: {}, enabled: true, order: 1 },
		{ name: "chained-outpaint", kind: "outpaint", source: "store", tags: [], bindings: [], defaults: {}, enabled: true, order: 2, outpaintChain: { addedAt: "2026-12-17T02:00:00.000Z" } },
	];
	const requests = [];
	const reply = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
	const win = {
		fetch: async (route, init) => {
			const bodyText = init && typeof init.body === "string" ? init.body : "";
			requests.push({ route, body: bodyText });
			if (route === "/comfyui/workflows") return reply({ entries: rows.map((row) => ({ ...row })) });
			if (route === "/comfyui/workflows/graph") return reply({ name: "any-entry", family: "minimax-h3", graph: { 12: { class_type: "EmptyLabbIsay" } }, slots: {} });
			if (route === "/comfyui/workflows/analyze") return reply({ candidates: [], options: null, bindings: {}, opaqueNodes: [], rewriteBypass: null });
			if (route === api.OUTPAINT_FORM_CHAIN_ROUTE) {
				/* 服务端真会把元数据写回条目 ⇒ 下一发列表带着它回来 ⇒ 按钮该随之消失。 */
				rows[0].outpaintChain = { addedAt: "2026-12-17T05:00:00.000Z" };
				return reply({ alreadyChained: false, outpaintChain: rows[0].outpaintChain, board: { kind: "goohai-board" }, notes: ["已把四边字面边距控件换成外补画板"], problems: [] });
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
	ok(bodyStart > 0 && bodyEnd > bodyStart, "8.1) 工厂体两头锚点都在（切不出来＝client/index.js 外壳变了，这一节得跟着搬）");
	let Panel = null;
	let evalErr = "";
	try {
		/* 工厂体自己以 `return {…插件定义…}` 收尾 ⇒ 捕获必须写在体首：函数声明在作用域入口就已初始化。 */
		const runFactory = new Function("require", "window", "document", "navigator", "localStorage", "fetch", `globalThis.__dshChainProbeT33 = { WorkflowPanel };\n${CLIENT_SRC.slice(bodyStart + FACTORY_HEAD.length, bodyEnd)}`);
		runFactory(
			(name) => {
				if (name === "react" || name === "React") return stubReact;
				throw new Error(`桩里没这个 require：${name}`);
			},
			win,
			doc,
			{ userAgent: "verify-0.9.6" },
			win.localStorage,
			win.fetch,
		);
		Panel = (globalThis.__dshChainProbeT33 || {}).WorkflowPanel || null;
		delete globalThis.__dshChainProbeT33;
	} catch (error) {
		evalErr = `${error && error.name}: ${error && error.message}`;
	}
	ok(evalErr === "", `8.2) 整个工厂体在桩环境里求值不抛（不真求值就谈不上 TDZ 与 hook 顺序）${evalErr ? `：${evalErr}` : ""}`);
	ok(typeof Panel === "function", "8.3) 抓到的是真 WorkflowPanel（不是测试里抄的替身）");

	let tree = null;
	let hookCount = null;
	let boom = "";
	/* 一发抛错就把后面停下：崩溃现场就是用户看到的那一句，别让它变成一串空跑的断言。 */
	const fell = (label) => {
		if (boom === "") return true;
		ok(false, `8.x) ${label} 没能进行（前一步已经抛错）：${boom}`);
		return false;
	};
	const render = (label) => {
		hookAt = 0;
		tree = walkV(stubReact.createElement(Panel, { kind: "outpaint", zhMap: {}, zhStatus: "", saveZh: async () => {} }));
		if (hookCount !== null) {
			eq(hookAt, hookCount, `8.x) ${label}这一帧的 hook 数与上一帧【完全一致】（${hookCount} → ${hookAt}）：少三枚就是「Rendered fewer hooks」，真机整块设置区消失`);
		}
		hookCount = hookAt;
	};
	const flush = async () => {
		for (let i = 0; i < 12; i++) await Promise.resolve();
	};
	if (typeof Panel === "function") {
		try {
			render("首帧");
			await flush();
			render("列表到手");
		} catch (error) {
			boom = `${error && error.name}: ${error && error.message}`;
			ok(false, `8.4) 挂载 WorkflowPanel 不抛（抛了就等于真机那块设置区没了）：${boom}`);
		}
		if (boom === "" && fell("卡片帧")) {
			const cards = nodesWhere(tree, isCard);
			eq(cards.length, 2, `8.5) 桩里两条 outpaint 条目都画成卡片（实得 ${cards.length}）：一条没链、一条已增链`);
			eq(chainBtnsOf(tree).length, 0, "8.6) 抽屉没展开时抽屉整段不渲染 ⇒ 增链图案也不在（不常驻、不占位）");
			try {
				cards[0].props.onClick({ ...clickFake });
				render("点开 legacy-outpaint 卡片");
			} catch (error) {
				boom = `${error && error.name}: ${error && error.message}`;
				ok(false, `8.7) 点卡片开抽屉不抛 —— t33 真机就是这一发：整块设置模块消失、只剩 README（旧字节这里是 ReferenceError: Cannot access 'chainActionAvailable' before initialization）：${boom}`);
			}
		}
		if (boom === "" && fell("抽屉帧")) {
			eq(nodesWhere(tree, (node) => labelOf(node) === "legacy-outpaint 的操作").length, 1, "8.8) 抽屉真打开了（那张 group 的无障碍名点名条目）");
			const btns = chainBtnsOf(tree);
			eq(btns.length, 1, `8.9) 没链那条的抽屉里确实摆着一颗增链图案（实得 ${btns.length}）`);
			eq(btns.length ? btns[0].props["data-comfyui-add-chain"] : null, "legacy-outpaint", "8.10) 图案点名的是这条条目（点了才知道改谁）");
			try {
				if (btns.length) btns[0].props.onClick({ ...clickFake });
				await flush();
				render("增链回执落回页面");
			} catch (error) {
				boom = `${error && error.name}: ${error && error.message}`;
				ok(false, `8.11) 点完增链图案再渲染不抛：${boom}`);
			}
		}
		if (boom === "" && fell("增链那一发")) {
			const chainPosts = requests.filter((item) => item.route === api.OUTPAINT_FORM_CHAIN_ROUTE);
			eq(chainPosts.length, 1, `8.12) 一次点击＝一发 POST（实得 ${chainPosts.length} 发）`);
			eq(chainPosts.length ? chainPosts[0].body : "", JSON.stringify({ name: "legacy-outpaint", action: "add" }), `8.13) 打的就是那条增链路由，体是 {name, action:"add"}：${chainPosts.length ? chainPosts[0].body : "（没发）"}`);
			ok(textBlob(tree).includes("已完成补链"), `8.14) 回执写在设置区里（不是只进 console；0.9.7 ② 之后进 console 的是 detail，主句仍在界面上）：…${textBlob(tree).slice(-90)}`);
			eq(chainBtnsOf(tree).length, 0, "8.15) 列表带回 outpaintChain 之后按钮消失（已增链不再误导，需求④）");
			const chainedCard = nodesWhere(tree, isCard).find((node) => labelOf(node).startsWith("chained-outpaint"));
			try {
				if (chainedCard) chainedCard.props.onClick({ ...clickFake });
				render("点开 chained-outpaint 卡片");
			} catch (error) {
				boom = `${error && error.name}: ${error && error.message}`;
				ok(false, `8.16) 点已增链那条的卡片开抽屉也不抛：${boom}`);
			}
		}
		if (boom === "" && fell("已增链那条的抽屉")) {
			eq(nodesWhere(tree, (node) => labelOf(node) === "chained-outpaint 的操作").length, 1, "8.17) 已增链那条也能正常开抽屉（这条路径同样不能崩）");
			eq(chainBtnsOf(tree).length, 0, "8.18) 已增链那条的抽屉里没有增链图案（真渲染路径，不是 §4 那张切片表）");
			const pencils = nodesWhere(tree, (node) => /^编辑 /.test(labelOf(node)));
			eq(pencils.length, 1, "8.19) 抽屉里那枚铅笔在（进编辑器的唯一入口）");
			try {
				if (pencils.length) pencils[0].props.onClick({ ...clickFake });
				await flush();
				render("铅笔进编辑器");
			} catch (error) {
				boom = `${error && error.name}: ${error && error.message}`;
				ok(false, `8.20) 点铅笔进编辑器不抛（旧字节在这一发上「Rendered fewer hooks than expected」）：${boom}`);
			}
		}
		if (boom === "" && fell("编辑器帧")) {
			eq(nodesWhere(tree, isCard).length, 0, "8.21) 编辑器帧里卡片整段没了（列表页整段被替换，不是叠在下面）");
			ok(nodesWhere(tree, (node) => labelOf(node) === "返回列表").length >= 1 || textBlob(tree).includes("返回列表"), "8.22) 编辑器帧真到了（有「返回列表」那枚出口）");
		}
	}

	/* 源码位置钉：崩溃的两条根因都钉在【先后顺序】上，不钉行号。锚点一律带前导换行＋三个 tab，
	   因为搬过去那段注释里就写着「if (editor) return renderEditor();」，不锚定就会命中注释。 */
	const panelStart = CLIENT_SRC.indexOf("function WorkflowPanel({ kind");
	const panelPlain = stripComments(CLIENT_SRC.slice(panelStart, CLIENT_SRC.indexOf("\n\t\tconst TABS = [", panelStart)));
	const at = (needle) => panelPlain.indexOf(needle);
	const gate = at("\n\t\t\tif (editor) return renderEditor();");
	const gridLoop = at("\n\t\t\tvisible.forEach((entry, index) => {");
	const drawerCall = at("chainActionAvailable(entry) ? renderChainAction(entry) : null");
	ok(panelStart > 0 && gate > 0, "8.23) 面板本体与那一枚条件出口都锚得到（带前导换行＋三 tab，注释里那句同名文字不算）");
	ok(gridLoop > 0 && drawerCall > 0, "8.24) 卡片循环与抽屉里那次调用都锚得到（这两处就是首次引用点）");
	for (const decl of ["\n\t\t\tconst [chainBusyName", "\n\t\t\tconst [chainHidden", '\n\t\t\tconst chainBusyRef = useRef("");', "\n\t\t\tconst chainActionAvailable = ", "\n\t\t\tconst addChainToEntry = ", "\n\t\t\tconst renderChainAction = "]) {
		const where = at(decl);
		ok(where > 0 && where < gate, `8.25) 「${decl.trim().slice(0, 34)}」住在条件出口【之前】（${where} < ${gate}）：hook 少三枚、常量撞 TDZ，起点都是它被放到条件出口之后`);
	}
	for (const decl of ["\n\t\t\tconst chainActionAvailable = ", "\n\t\t\tconst renderChainAction = ", "\n\t\t\tconst addChainToEntry = "]) {
		const where = at(decl);
		ok(where > 0 && where < gridLoop && where < drawerCall, `8.26) 「${decl.trim().slice(0, 34)}」早于卡片循环（@${gridLoop}）与抽屉里那次调用（@${drawerCall}）—— 晚于它们就是 ReferenceError`);
	}
	const lateHooks = panelPlain
		.slice(Math.max(gate, 0))
		.split("\n")
		.filter((line) => /^\t\t\tuse(State|Ref|Effect|LayoutEffect|Callback|Memo)\(/.test(line));
	eq(lateHooks.length, 0, `8.27) 条件出口之后没有任何面板级 hook 调用（实得 ${lateHooks.length}：${lateHooks.map((line) => line.trim().slice(0, 34)).join(" / ")}）`);
}

section("9. 收尾：断言计数");
console.log(`\n${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
