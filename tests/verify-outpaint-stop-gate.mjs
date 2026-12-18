/**
 * 0.9.3 · t9 服务端/工具层离线闸门（⑪ preview 后确定性止步 + ⑫ comfy_outpaint schema 瘦身）
 *
 * 覆盖两件事：
 *  §A ⑪ 的执行三态：exec 有 concludeTurn ⇒ 调一次；没有（老宿主/桩）⇒ 不调也不抛；
 *     抛错的 concludeTurn ⇒ 原样向上抛（宿主那条路会产 error 结果，而 error 结果结构性地不带
 *     concludesTurn 标记，见 node_modules/@deepseek-ai/dsh-tools/lib/types/index.d.ts:432）。
 *  §B–§D ⑪ 的**位置**：调用点只在 preview 早退分支里、在三个 throw 之后、在载荷 return 之前；
 *     run 路径（execute 里 preview 缺省/false 那一大段）与 lib/ + client/ 里一次都不许出现。
 *  §C 预览载荷形状与 0.9.2 一致（键集合逐字钉，多一个少一个都红）。
 *  §D ⑫ 的文案契约：描述里有「本回合结束、不要同回合再调」这句话；preview/debug 字段各 ≤2 句；
 *     debug 的词表不复制（只在 preview 一处插值）；八步明细确实搬到了 docs/0.9.3-t9-tool-schema.md。
 *  §E ⑫ 的体积闸：三条说明的源码原文长度（含转义）不再回涨到 0.9.2 基线，且合计 ≤ 基线的 55%。
 *  §F 宿主那份 concludeTurn 能力还在（升级把名字改掉时这条红，而不是静默退化）。
 *
 * 负控（t5/t7 可照着复验，本卡两条都已实测为红）：
 *   NC-① 把 index.js 预览分支里 `concludePreviewTurn(exec);` 那一行删掉或注释 ⇒ §A 的导出还在但
 *        §B「调用点恰 1 次 / 在预览分支内」必红（实测红 3 条）。
 *   NC-② 把主描述换回 0.9.2 的长句（tmp/index.093-t9.bak 里那份）⇒ §E 体积闸必红（实测红 3 条）。
 *   NC-③ 给预览的 return 对象多加一个键 ⇒ §C 键集合闸必红。
 */
import { readFileSync } from "node:fs";
import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { concludePreviewTurn } from "../index.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let passed = 0;
let failed = 0;
const notes = [];
const ok = (cond, what) => {
	if (cond === true) passed += 1;
	else { failed += 1; console.log(`FAIL: ${what}`); }
};
const eq = (got, want, what) => ok(Object.is(got, want), `${what} —— 期望 ${want}，实得 ${JSON.stringify(got) ?? got}`);
const has = (hay, needle, what) => ok(typeof hay === "string" && hay.includes(needle), `${what} —— 缺片段「${needle}」`);
const countOf = (hay, needle) => (hay.split(needle).length - 1);
const section = (t) => console.log(`\n── ${t}`);

const idx = readFileSync(join(ROOT, "index.js"), "utf8");

/* ══ §A ⑪ 三态（行为）══════════════════════════════════════════════════════ */
section("§A concludePreviewTurn 三态");
eq(typeof concludePreviewTurn, "function", "index.js 导出了 concludePreviewTurn（接线段没法离线驱动，沿用仓内「账本本体是纯函数，tests 直接驱动」的分工）");
{
	const calls = [];
	const exec = { concludeTurn: () => calls.push(1) };
	eq(concludePreviewTurn(exec), true, "§A 有 concludeTurn ⇒ 返回 true");
	eq(calls.length, 1, "§A preview 路上恰好调用一次（调两次等于让宿主多关一次回合）");
	eq(concludePreviewTurn(exec), true, "§A 第二次调用仍然可用（幂等性由宿主那侧的 WeakSet 记账，不该由插件自己上闩）");
	eq(calls.length, 2, "§A helper 不做去重：一次调用点 = 一次登记");
}
{
	/* 老宿主 / 桩 exec：没有这个能力 ⇒ 不抛、返回 false，行为逐字退化回 0.9.2。 */
	eq(concludePreviewTurn({}), false, "§A exec 没有 concludeTurn ⇒ false（不抛）");
	eq(concludePreviewTurn({ concludeTurn: "true" }), false, "§A 同名但不是函数 ⇒ 不调用（宿主换成属性形态也不该撞出去）");
	eq(concludePreviewTurn(null), false, "§A exec 为 null ⇒ false");
	eq(concludePreviewTurn(undefined), false, "§A exec 缺省 ⇒ false");
	eq(concludePreviewTurn(Object.create(null)), false, "§A 无原型对象也判得出来（typeof 走的是 undefined，不靠 hasOwnProperty）");
}
{
	/* this 绑定：SDK 的实现是方法（this 就是 execution），改成 exec.concludeTurn.call(null) 会让它登记到错的实例。 */
	const exec = { marker: "exec-this", seen: null, concludeTurn() { this.seen = this.marker; } };
	concludePreviewTurn(exec);
	eq(exec.seen, "exec-this", "§A 以方法形态调用（this 绑回 exec，SDK 的 concludingExecutions 记账才落在同一个 execution 上）");
}
{
	let threw = null;
	try {
		concludePreviewTurn({ concludeTurn() { throw new Error("host blew up"); } });
	} catch (e) { threw = e?.message ?? String(e); }
	eq(threw, "host blew up", "§A 宿主自己抛 ⇒ 原样向上抛（错误结果不带 concludesTurn：types/index.d.ts:432 `concludesTurn?: never`，所以这一路绝不会误关回合）");
}

/* ══ §B ⑪ 调用点的位置（源码结构）══════════════════════════════════════════ */
section("§B 调用点只存在于 preview 早退分支");
/* 0.9.6 需求② 加了第二条 preview 早退路（comfy_inpaint 的 inpaintPreviewCall）—— 这条闸的本意是
   「只有 preview 早退分支该关回合，别处一处都不许多」，不是「全插件只许出现一次」。
   所以条数从 1 改成 2（两条 preview helper 各一次），并且下面两段切片把【两条 run 路径】都钉成零次：
   真提交跑图永远不关回合。 */
eq(countOf(idx, "concludePreviewTurn(exec);"), 2, "§B 全 index.js 里调用点恰 2 次 = 扩图 preview helper + 局部重绘 preview helper（多一处 = 某条不该关回合的路也去关）");
eq(countOf(idx, "concludePreviewTurn"), 3, "§B 全文出现恰 3 次 = 1 处定义 + 2 处 preview 调用（注释里不许再提，防「写了注释当成实现了」）");
{
	const defAt = idx.indexOf("const outpaintPreviewCall = (");
	ok(defAt >= 0, "§B 找到 preview helper 的定义（改名就要同步改这条闸）");
	const blockAt = idx.indexOf("registerComfyTool(", defAt);
	ok(blockAt > defAt, "§B helper 之后就是工具注册段");
	const branch = idx.slice(defAt, blockAt);
	eq(countOf(branch, "concludePreviewTurn(exec);"), 1, "§B 调用点在 helper 体内");
	const callAt = branch.indexOf("concludePreviewTurn(exec);");
	/* 三个 throw 必须在调用点之前：标记只能挂在成功载荷上（SDK 只在成功结果里读登记）。 */
	for (const [anchor, what] of [
		["if (picked.error !== null) throw new Error(picked.error);", "条目名解析失败"],
		["throw new Error(`扩图预览没跑起来", "读不出 API 图"],
		["throw kitMissingError(entryName,", "strict 认不出外补画板"],
	]) {
		const throwAt = branch.indexOf(anchor);
		ok(throwAt >= 0, `§B helper 里还在「${what}」那条 throw`);
		ok(throwAt < callAt, `§B 调用点在「${what}」的 throw **之后**（早退后抛错就不该留下关回合的登记）`);
	}
	const retAt = branch.indexOf("return {\n\t\t\tpreviewOnly: true");
	ok(retAt >= 0, "§B helper 里那个载荷 return 还在原形");
	ok(callAt < retAt, "§B 调用点在载荷 return 之前（登记发生在结果构造之前，SDK createSuccessResult 才读得到）");
	eq(countOf(branch, "runComfyUI("), 0, "§B helper 里不跑图（预览早退根本不提交，那条路没有产物）");
}
{
	/* run 路径 = execute 里从早退那行之后到 `return result;` 的整段；它一次都不许出现 concludePreviewTurn。 */
	const preAt = idx.indexOf('if (previewFlag.value === true) return outpaintPreviewCall(args, exec, previewFlag);');
	ok(preAt >= 0, "§B execute 里那条早退语句还在原形（恰 1 次）");
	eq(countOf(idx, "if (previewFlag.value === true) return outpaintPreviewCall(args, exec, previewFlag);"), 1, "§B 早退语句恰 1 次");
	const retResAt = idx.indexOf("return result;\n\t\t\t},", preAt);
	ok(retResAt > preAt, "§B 找到 execute 的收尾 `return result;`");
	const runPath = idx.slice(preAt, retResAt);
	has(runPath, "runComfyUI(ctx, config,", "§B 这段切片确实是 run 路径（含真提交）");
	has(runPath, "outpaintDebug: debugFlag.value === true,", "§B 切片覆盖到 run 路径末尾（不是截半段的假绿）");
	eq(countOf(runPath, "concludePreviewTurn"), 0, "§B run 路径（preview 缺省/false）里零次 ⇒ 提交跑图绝不会把回合关掉，用户还能在同一回合看回执");
}
{
	/* 0.9.6 需求②：局部重绘那条也得同样钉一遍 —— 新增 preview 路不是放松这条闸的理由。 */
	const inpaintPre = 'if (previewFlag.value === true) return inpaintPreviewCall(args, exec, previewFlag);';
	eq(countOf(idx, inpaintPre), 1, "§B 局部重绘 execute 里那条早退语句也在原形（恰 1 次）");
	const inpaintHelperAt = idx.indexOf("const inpaintPreviewCall = async (");
	const inpaintToolAt = idx.indexOf('name: "comfy_inpaint",', inpaintHelperAt);
	ok(inpaintToolAt > inpaintHelperAt, "§B 找得到局部重绘的 preview helper（改名就要同步改这条闸）");
	const inpaintBlock = idx.slice(inpaintHelperAt, inpaintToolAt);
	eq(countOf(inpaintBlock, "concludePreviewTurn(exec);"), 1, "§B 局部重绘的调用点在它自己的 preview helper 体内（不是散在别处）");
	ok(inpaintBlock.indexOf("concludePreviewTurn(exec);") < inpaintBlock.indexOf("previewOnly: true"), "§B 局部重绘也在载荷 return 之前登记");
	eq(countOf(inpaintBlock, "runComfyUI("), 0, "§B 局部重绘的 preview helper 里不跑图");
	const inpaintRunStart = idx.indexOf(inpaintPre);
	/* 注册顺序是 comfy_outpaint → comfy_inpaint → comfy_video（我是锚在 comfy_video 那行前插进去的），
	   所以局部重绘 execute 的段尾要往【下一个】注册体找，不能回头找 comfy_outpaint。 */
	const inpaintRunEnd = idx.indexOf('name: "comfy_video",', inpaintRunStart);
	ok(inpaintRunEnd > inpaintRunStart, "§B 找得到局部重绘 execute 的段尾");
	const inpaintRun = idx.slice(inpaintRunStart, inpaintRunEnd);
	has(inpaintRun, "runComfyUI(ctx, config,", "§B 这段切片确实是局部重绘的 run 路径（含真提交）");
	eq(countOf(inpaintRun, "concludePreviewTurn"), 0, "§B 局部重绘的 run 路径里零次 ⇒ 提交跑图不会把回合关掉");
}
{
	/* lib/ 与 client/ 一次都不许出现 concludeTurn：回合生命周期只有工具层该碰。 */
	const scanned = [];
	const walk = (dir) => {
		for (const ent of readdirSync(dir, { withFileTypes: true })) {
			const p = join(dir, ent.name);
			if (ent.isDirectory()) walk(p);
			else if (/\.(m?js)$/.test(ent.name)) scanned.push(p);
		}
	};
	walk(join(ROOT, "lib"));
	scanned.push(join(ROOT, "client", "index.js"));
	let hits = 0;
	for (const p of scanned) if (countOf(readFileSync(p, "utf8"), "concludeTurn") > 0) { hits += 1; console.log(`  越界出现在 ${p}`); }
	eq(hits, 0, `§B lib/ 与 client/index.js 里没有 concludeTurn（扫了 ${scanned.length} 个文件）`);
}

/* ══ §C 预览载荷形状与 0.9.2 一致 ═════════════════════════════════════════ */
section("§C preview 载荷键集合（不新增不删）");
{
	const litStart = idx.indexOf("return {\n\t\t\tpreviewOnly: true");
	const litEnd = idx.indexOf("\n\t\t};", litStart);
	ok(litStart >= 0 && litEnd > litStart, "§C 取到预览载荷那个对象字面量");
	const lit = idx.slice(litStart, litEnd);
	/* 键 = 「name:」 或 「name,」两种写法（notes 是简写键，没有冒号 —— 只认冒号会把它漏掉，键数就少 1）。 */
	const keys = [...lit.matchAll(/^\t{3}(?:([A-Za-z][A-Za-z0-9_]*):|([A-Za-z][A-Za-z0-9_]*),\s*$)/gm)].map((m) => m[1] ?? m[2]);
	const want = ["previewOnly", "kind", "workflow", "workflowDefaulted", "files", "attachments", "failures", "draws", "attempts", "summary", "notes", "preview"];
	eq(keys.length, want.length, `§C 载荷键数 = ${want.length}`);
	eq(keys.join(","), want.join(","), `§C 载荷键集合与顺序逐字等于 0.9.2 那份（实得 ${keys.join(",")}）`);
	for (const frag of ["previewOnly: true", "kind: \"outpaint\"", "files: []", "attachments: []", "failures: []", "draws: 0", "attempts: 0", "notes,", "preview: payload,"]) {
		has(lit, frag, "§C 载荷字段原形");
	}
	ok(!/runId\s*:/.test(lit), "§C 预览载荷仍然没有 runId **键**（summary 那句中文里提到 runId 是允许的：它正是在告诉模型这次没有 runId）");
	ok(!lit.includes("concludesTurn"), "§C 载荷里不自己塞 concludesTurn：那个标记归宿主的结果对象，不归插件的载荷");
}

/* ══ §D ⑫ 文案契约（句子数 / 词表不复制 / 明细搬去 docs）═════════════════ */
section("§D ⑫ 文案与落点");
function rawStringAt(needle, from = 0) {
	const at = idx.indexOf(needle, from);
	if (at < 0) return null;
	let open = -1;
	for (let i = at - 1; i >= 0 && i >= at - 60; i -= 1) {
		const c = idx[i];
		if (c === '"' || c === "`") { open = i; break; }
	}
	if (open < 0) return null;
	const q = idx[open];
	let i = at;
	while (i < idx.length) {
		const c = idx[i];
		if (c === "\\") { i += 2; continue; }
		if (c === q) return { text: idx.slice(open + 1, i), quote: q };
		i += 1;
	}
	return null;
}
const MAIN_AT = "Outpaint (extend) a local image";
const main = rawStringAt(MAIN_AT);
const prev = rawStringAt("true = 只出预览表、不跑图");
const dbg = rawStringAt("true = 在这条**已经改完**的扩图链");
for (const [name, r] of [["主描述", main], ["preview 字段", prev], ["debug 字段", dbg]]) {
	ok(r !== null, `§D 还找得到 ${name} 的那条字符串（换了锚点=绕开体积闸）`);
}
if (main && prev && dbg) {
	has(main.text, "ends this turn in the harness", "§D 主描述写明 preview 会结束本回合");
	has(main.text, "do NOT call comfy_outpaint again in the same turn without preview", "§D 主描述写明不要在同一回合里不带 preview 再调一次");
	has(prev.text, "并在返回后结束本回合 —— 不要在同一回合里不带 preview 再调一次", "§D preview 字段说明里同一句话是中文（模型两种语言都能读到）");
	has(prev.text, "${OUTPAINT_FLAG_WORDS_HINT}", "§D 布尔词表只在 preview 那一处插值（唯一真源）");
	ok(!dbg.text.includes("OUTPAINT_FLAG_WORDS_HINT"), "§D debug 字段不复制那份词表（只指回 preview）");
	has(dbg.text, "写法与 preview 那个开关完全相同", "§D debug 字段指回 preview 那一份（tests/verify-outpaint-params.mjs §M 钉三处同源；按 §节定位，那个文件行数会漂）");
	has(dbg.text, "观测", "§D debug 仍是「观测开关」的说法");
	/* 句子数只算**这条字段自己写的**那部分：preview 末尾那份 ${OUTPAINT_FLAG_WORDS_HINT} 是
	   lib/outpaint.js 里唯一真源的词表（tests/verify-outpaint-params.mjs §M 钉它必须插值进来、
	   不许在字段里再抄一份），它自带句末句号，算进来就变成「preview 有三句」的假红。
	   契约要的「≤2 句」指的是这条说明自己新写的散文，词表是共享件，不计。 */
	for (const [name, text] of [["preview", prev.text.split("${OUTPAINT_FLAG_WORDS_HINT}")[0]], ["debug", dbg.text]]) {
		const sentences = text.split("。").filter((s) => s.trim() !== "").length;
		ok(sentences <= 2, `§D ${name} 字段说明 ≤2 句（契约要求；实得 ${sentences}）`);
	}
	ok(!idx.includes("① 原图输入"), "§D 八步枚举不在 index.js 里了（搬到 docs，schema 不再为它每回合付费）");
	ok(!dbg.text.includes("①"), "§D debug 字段说明里不残留步骤编号");
}
{
	const docPath = join(ROOT, "docs", "0.9.3-t9-tool-schema.md");
	ok(existsSync(docPath), "§D docs/0.9.3-t9-tool-schema.md 存在（debug 明细与长文的落点）");
	const doc = existsSync(docPath) ? readFileSync(docPath, "utf8") : "";
	for (const frag of ["dsh_dbg_src", "dsh_dbg_board", "dsh_dbg_mask_board", "dsh_dbg_crop", "dsh_dbg_mask_crop", "dsh_dbg_ref", "dsh_dbg_dec", "dsh_dbg_out", "boardMask", "cropMask", "modelRef", "decoded", "restored", "不计入抽数", "outpaint-debug"]) {
		has(doc, frag, "§D docs 里带着从 schema 搬走的那条明细");
	}
	has(doc, "concludeTurn(): void", "§D docs 里写着宿主证据（⑪ 的行号与推理留给下一位读者）");
	has(doc, "concludingExecutions", "§D docs 里写着 SDK 侧的登记机制（说明这是结果标记而不是散文）");
}

/* ⑫ 的瘦身不许把「四个生成类工具共用同一句参考图纪律」拆成四份措辞：
   本卡的文案压缩真踩过这一刀（把 outpaint 那句改写成本工具的短版本 ⇒ 同句只剩 3 处，
   tests/verify-prompt-sections.mjs:275 当场红）。这里把它钉在本卡自己的套件里，
   这样即便只跑本卡也能发现四工具同句被拆散。原文与 needle 同源：verify-prompt-sections.mjs:153-154。 */
const REF_EN_SENTENCE =
	"Reference images are inputs, not workspace chores: pass the absolute path exactly as the user gave it (a tray file or a chat attachment counts) straight into this tool — the plugin uploads that file itself; never copy, move, rename or re-encode it into the session workspace or a temp directory first.";
eq(countOf(idx, REF_EN_SENTENCE), 4, "§D 参考图纪律在 generate/edit/outpaint/video 四条 description 里逐字同句（恰 4 处）——瘦身只能删重复，不能改写这一句");

/* ══ §E ⑫ 体积闸（源码原文长度，含转义）══════════════════════════════════ */
section("§E schema 体积（防回涨）");
if (main && prev && dbg) {
	const BASE = { main: 9179, prev: 533, dbg: 561 };
	const TOTAL_BASE = BASE.main + BASE.prev + BASE.dbg; // 10273
	const total = main.text.length + prev.text.length + dbg.text.length;
	eq(main.text.length <= 5000, true, `§E 主描述原文 ≤5000（实得 ${main.text.length}；基线 ${BASE.main}）`);
	eq(total <= Math.floor(TOTAL_BASE * 0.55), true, `§E 三项合计 ≤ 基线 55%（实得 ${total} / 基线 ${TOTAL_BASE} = ${((total / TOTAL_BASE) * 100).toFixed(1)}%）`);
	eq(main.text.length < BASE.main, true, "§E 主描述不得回涨到基线");
	eq(prev.text.length < BASE.prev, true, "§E preview 说明不得回涨到基线");
	eq(dbg.text.length < BASE.dbg, true, "§E debug 说明不得回涨到基线");
	console.log(`  实测：main=${main.text.length} preview=${prev.text.length} debug=${dbg.text.length} 合计=${total}`);
} else {
	notes.push("§E 因锚点缺失跳过（那本身就是 §D 的红）");
}

/* ══ §F 宿主那份能力还在（升级护栏）══════════════════════════════════════ */
section("§F 宿主 concludeTurn 能力护栏");
{
	const dts = join(ROOT, "node_modules", "@deepseek-ai", "dsh-tools", "lib", "types", "index.d.ts");
	if (!existsSync(dts)) {
		notes.push("§F 跳过：本机没有 node_modules/@deepseek-ai/dsh-tools（护栏需要装好的宿主 SDK）");
	} else {
		const t = readFileSync(dts, "utf8");
		has(t, "concludeTurn(): void", "§F 宿主类型里 ToolRunContext 仍有 concludeTurn()");
		has(t, "concludesTurn?: true", "§F 成功结果仍带 concludesTurn?: true");
		has(t, "concludesTurn?: never", "§F 错误结果仍是 concludesTurn?: never（早退后抛错不会误关回合）");
		const sdk = join(ROOT, "node_modules", "@deepseek-ai", "dsh-tools", "lib", "index.js");
		if (existsSync(sdk)) {
			has(readFileSync(sdk, "utf8"), "concludingExecutions", "§F SDK 仍是「登记 → 成功结果里读登记」的实现（不是靠返回值传标记）");
		} else {
			notes.push("§F SDK lib/index.js 不在，跳过那条实现钉");
		}
	}
}

console.log(`\nPASS/FAIL verify-outpaint-stop-gate: passed=${passed} failed=${failed}${notes.length ? ` notes=${notes.join(" | ")}` : ""}`);
if (failed > 0) process.exitCode = 1;
