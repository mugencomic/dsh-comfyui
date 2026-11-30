	/* verify-editor-bypass-ui.mjs —— 0.6.2 C6（t32）：编辑页的旁路/未安装节点提示与候选过滤。
	*
	* 契约（客户端 C6）：
	*  1) 提示区渲染条件：rewriteBypass 非空 → 「已旁路改写链」＋「运行时用注入的字符串节点替换」；
	*     opaqueNodes 非空 → 「含未安装节点，运行时会被剔除」；两者可同区两行；无 bypass/无 opaque
	*     的旧条目整区不渲染（不是「两行空文案」）。判定必须是服务端字段驱动，客户端不自己认改写链。
	*  2) 被剪链节点（rewriteBypass.targets[].chain / 顶层 chain）与 opaqueNodes 里的节点一律
	*     不出候选行、不出节点卡、不出现空 class 的卡头；注入节点只活在运行时那份图里。
	*  3) 旧条目（两份字段都缺省/为空）行为逐字节不变：候选原样（连数组引用都不换）、分组结果相同、
	*     提示区不渲染、存盘 body 不加新键。
	*
	* 全部离线：不联网、不起子进程、不写盘。纯函数从 client/index.js 切片后真跑（new Function），
	* 其余用源码文本钉；tests/fixtures/ 里那五份桌面样例是服务端（t30）的证据，不在这里重复。
	* 写法照 tests/verify-drawer-align.mjs。 */
	import { readFileSync } from "node:fs";
import path from "node:path";
	const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\//, ""));
	const CLIENT = path.resolve(HERE, "../client/index.js");
	const SRC = readFileSync(CLIENT, "utf8");

	let assertions = 0;
	let failed = 0;
	const fail = (message) => {
		assertions += 1;
		failed += 1;
		console.error(`FAIL: ${message}`);
	};
	const ok = (condition, message) => {
		assertions += 1;
		if (condition) console.log(`ok - ${message}`);
		else fail(message);
	};
	const eq = (actual, expected, message) => ok(actual === expected, `${message}（实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}）`);
	const eqJSON = (actual, expected, message) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${message}（实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}）`);

	/* 剥注释（不剥字符串：这些切片里的字符串没有 // 与 /* 的混淆），文本钉都跑在剥过的源码上。 */
	function stripComments(text) {
		/* 与 tests/panel_zh_order_fixture_test.cjs 同一间写法：正则剥块注释与整行 // 注释。
		   自己手写扫描器会被 client/index.js 里的嵌套模板字面量（… ${x ? `…` : ""} …）带偏，
		   剥掉真代码后文本钉就扫不到了——纯函数切片因此一律走未剥注释的 SRC。 */
		return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
	}
	function braceSlice(text, startAnchor, what) {
		const start = text.indexOf(startAnchor);
		if (start < 0) throw new Error(`锚点在 client/index.js 里：${what || startAnchor}`);
		let i = text.indexOf("{", start);
		let depth = 0;
		for (; i < text.length; i += 1) {
			if (text[i] === "{") depth += 1;
			else if (text[i] === "}") {
				depth -= 1;
				if (depth === 0) return text.slice(start, i + 1);
			}
		}
		throw new Error(`大括号配不平：${what || startAnchor}`);
	}
	const CODE = stripComments(SRC);

	/* ---------- 1. 纯函数：切片后真跑 ---------- */
	const PURE_BLOCK_START = "const rewriteBypassOf = (source) => {";
	const PURE_TAIL_ANCHOR = "const bypassNoticesOf = (source) =>";
	ok(CODE.indexOf(PURE_BLOCK_START) >= 0 && CODE.indexOf(PURE_TAIL_ANCHOR) > CODE.indexOf(PURE_BLOCK_START), "C6 那批纯函数是一块连续的顶层定义（切片依赖这个前提）");
	/* 切片一律走未剥注释的原文：注释里混过中文引号/撇号会把「字符串态」的扫描带偏，
	* 剥完注释再切反而会把 const 定义吃掉（上一版就是这么红的）。文本钉才用 CODE。 */
	const blockStart = SRC.indexOf("const rewriteBypassOf = (source) => {");
	const tailStart = SRC.indexOf("const bypassNoticesOf = (source) =>");
	const PURE = SRC.slice(blockStart, SRC.indexOf(";", tailStart) + 1);
	ok(PURE.includes("const rewriteBypassOf") && PURE.includes("const bypassNoticesOf"), "C6 纯函数切片首尾齐全（七个定义连着切，不逐个配对，免得注释里的括号干扰配对）");
	ok(PURE.length < 6000 && !PURE.includes("perEntryControlsOf"), "切片只含这七个定义，没把下一块（0.6.0 C3 那批）卷进来");
	const api = new Function(`return (function () {\n${PURE}\nreturn { rewriteBypassOf, opaqueNodeIdsOf, hiddenNodeIdsOf, visibleAnalyzeCandidatesOf, rewriteBypassNoticeOf, opaqueNoticeOf, bypassNoticesOf };\n})();`)();
	for (const name of ["rewriteBypassOf", "opaqueNodeIdsOf", "hiddenNodeIdsOf", "visibleAnalyzeCandidatesOf", "rewriteBypassNoticeOf", "opaqueNoticeOf", "bypassNoticesOf"]) ok(typeof api[name] === "function", `纯函数 ${name} 可求值`);

	const MINIMAX_BYPASS = { detected: true, reason: "rewrite-chain", targets: [{ node: "178", input: "prompt", reason: "rewrite-chain", injected: "dsh_prompt", chain: ["165", "166", "167", "168", "172", "173", "174", "175", "176", "177"] }], chain: ["165", "166", "167", "168", "172", "173", "174", "175", "176", "177"], injected: ["dsh_prompt"] };
	const SELF_ENCODE_BYPASS = { detected: true, reason: "self-encode", targets: [{ node: "39", input: "prompt", reason: "self-encode", injected: "dsh_prompt", chain: [] }], chain: [], injected: ["dsh_prompt"] };
	const OPAQUE = ["512", "513"];

	/* 1a. rewriteBypassOf：只认服务端那份 canonical 形状，脏数据一律退回 null（客户端不自己认改写链） */
	eq(api.rewriteBypassOf({}), null, "缺 rewriteBypass（0.6.1 的旧条目）→ null");
	eq(api.rewriteBypassOf({ rewriteBypass: null }), null, "rewriteBypass: null → null");
	eq(api.rewriteBypassOf({ rewriteBypass: { detected: false, reason: "", targets: [], chain: [], injected: [] } }), null, "detected:false → null（服务端的「没检出」答案）");
	eq(api.rewriteBypassOf({ rewriteBypass: { detected: true, targets: [] } }), null, "detected:true 但没有 target → null（与 sanitizeBypassMeta 同口径）");
	eq(api.rewriteBypassOf({ rewriteBypass: { detected: true, targets: [{ node: "", input: "prompt" }] } }), null, "target.node 空 → null");
	eq(api.rewriteBypassOf({ rewriteBypass: "yes" }), null, "rewriteBypass 是字符串 → null（不给脏数据开门）");
	eq(api.rewriteBypassOf({ rewriteBypass: [MINIMAX_BYPASS] }), null, "rewriteBypass 是数组 → null");
	const strict = api.rewriteBypassOf({ rewriteBypass: { detected: true, reason: "self-encode", targets: [{ node: 178, input: "prompt", injected: "dsh_prompt", chain: ["40"] }], chain: ["40"], injected: ["dsh_prompt"] } });
	eq(strict, null, "target.node 是数字 → 整份不认（照服务端 sanitizeBypassMeta 的口径：形状不合规就不认，客户端不自己补数据）");
	const normalized = api.rewriteBypassOf({ rewriteBypass: { detected: true, reason: "self-encode", targets: [{ node: "39", input: "prompt", injected: "dsh_prompt", chain: [165, 166] }], chain: [165, 166], injected: ["dsh_prompt"] } });
	ok(normalized && normalized.reason === "self-encode", "reason 原样保留（self-encode 与 rewrite-chain 文案不同）");
	eq(normalized.targets[0].node, "39", "target.node 保持字符串");
	eqJSON(normalized.chain, ["165", "166"], "顶层 chain 里的数字 id 统一成字符串（图里 candidate.node 与字段 id 的类型可能不同）");
	eq(normalized.targets[0].injected, "dsh_prompt", "injected id 带出来（提示说明提示词写进哪个注入节点）");

	/* 1b. opaque / hidden 集合 */
	eqJSON(api.opaqueNodeIdsOf({}), [], "缺 opaqueNodes → 空数组");
	eqJSON(api.opaqueNodeIdsOf({ opaqueNodes: "512" }), [], "opaqueNodes 不是数组 → 空数组");
	eqJSON(api.opaqueNodeIdsOf({ opaqueNodes: [512, "513"] }), ["512", "513"], "opaqueNodes 数字 id 也统一成字符串");
	eqJSON([...api.hiddenNodeIdsOf({ rewriteBypass: MINIMAX_BYPASS, opaqueNodes: OPAQUE })], ["165", "166", "167", "168", "172", "173", "174", "175", "176", "177", "512", "513"], "隐藏集合＝被剪的改写节点 ∪ 未安装节点（注入节点不在其中）");
	ok(![...api.hiddenNodeIdsOf({ rewriteBypass: MINIMAX_BYPASS, opaqueNodes: OPAQUE })].includes("dsh_prompt"), "注入节点 dsh_prompt 不被隐藏（它只存在于运行时那份图，面板里本来就没有）");
	eqJSON([...api.hiddenNodeIdsOf({ rewriteBypass: SELF_ENCODE_BYPASS })], [], "self-encode（只注入不剪）→ 隐藏集合为空，候选一个都不少");
	eqJSON([...api.hiddenNodeIdsOf({ rewriteBypass: { detected: true, targets: [{ node: "39", input: "prompt", chain: ["40", "41"] }], chain: [] } })], ["40", "41"], "只有 targets[].chain 时也算被剪（顶层 chain 缺字段不碍事）");

	/* 1c. 候选过滤：旧条目原样返回（引用都不换），有 bypass/opaque 才过滤 */
	const CANDS = [{ node: "178", input: "prompt", ph: "prompt", class: "PromptNode", title: "生成器" }, { node: "166", input: "prompt", ph: null, class: "TextGenerate", title: "改写管线" }, { node: "512", input: "image", ph: null, class: "", title: "" }, { node: "12", input: "width", ph: null, class: "int", title: "宽" }];
	const bypassSource = { candidates: CANDS, rewriteBypass: MINIMAX_BYPASS, opaqueNodes: OPAQUE };
	const oldSource = { candidates: CANDS };
	eq(api.visibleAnalyzeCandidatesOf(oldSource), CANDS, "旧条目：候选是同一个数组引用（分组与计数因此逐字节不变）");
	const kept = api.visibleAnalyzeCandidatesOf(bypassSource);
	eqJSON(kept.map((c) => `${c.node}.${c.input}`), ["178.prompt", "12.width"], "被剪的改写节点与未安装节点的候选行都没了，其它候选一个不动、顺序不变");
	ok(!kept.some((c) => c.node === "512"), "opaque 节点不出候选行");
	eqJSON(api.visibleAnalyzeCandidatesOf({ candidates: CANDS, rewriteBypass: SELF_ENCODE_BYPASS }), CANDS, "self-encode：一条候选都不过滤");
	const NUM_CANDS = [{ node: 178, input: "prompt", ph: "prompt" }, { node: 166, input: "prompt", ph: null }, { node: 512, input: "image", ph: null }, { node: 12, input: "width", ph: null }];
	eqJSON(api.visibleAnalyzeCandidatesOf({ candidates: NUM_CANDS, rewriteBypass: MINIMAX_BYPASS, opaqueNodes: OPAQUE }).map((c) => c.node), [178, 12], "候选侧 node 是数字、字段里是字符串时也照样对上（两侧都按字符串比）");
	eqJSON(api.visibleAnalyzeCandidatesOf({ candidates: null, rewriteBypass: MINIMAX_BYPASS }), [], "candidates 缺失 → 空数组（不抛）");

	/* 1d. 分组后不出空 class 卡头：把切片出来的 groupCandidatesByNode 与过滤器串起来真跑 */
	const groupFn = new Function(`${braceSlice(SRC, "const groupCandidatesByNode = (candidates) => {", "groupCandidatesByNode")}; return groupCandidatesByNode;`)();
	const groupedOld = groupFn(api.visibleAnalyzeCandidatesOf(oldSource));
	const groupedNew = groupFn(api.visibleAnalyzeCandidatesOf(bypassSource));
	eqJSON(groupedOld.map((g) => g.node), ["178", "166", "512", "12"], "旧条目：分组结果与不过滤时完全一致（含 512 那种空 class 的节点也在，和 0.6.1 一样）");
	eqJSON(groupedNew.map((g) => g.node), ["178", "12"], "有 bypass/opaque：被剪与未安装节点连卡都不生成（不是生成一张空卡再藏行）");
	ok(groupedNew.every((g) => (g.classType || "") !== "" || g.items.length > 0), "剩下的节点卡没有「空 class ＋ 空 body」的卡头");
	eq(groupedNew.reduce((sum, g) => sum + g.items.length, 0), 2, "参数绑定标题里的候选计数跟着过滤走（N 个候选不夸大）");

	/* 1e. 提示文案：渲染条件与措辞 */
	eq(api.rewriteBypassNoticeOf(oldSource), "", "无 rewriteBypass → 不产出旁路文案");
	eq(api.opaqueNoticeOf(oldSource), "", "无 opaqueNodes → 不产出 opaque 文案");
	eqJSON(api.bypassNoticesOf(oldSource), [], "旧条目：提示数组为空 → 整区不渲染（契约的「不是两行空文案」）");
	const bypassLine = api.rewriteBypassNoticeOf({ rewriteBypass: MINIMAX_BYPASS });
	ok(bypassLine.includes("已旁路") && bypassLine.includes("改写链"), `旁路文案含「已旁路…改写链」：${bypassLine}`);
	ok(bypassLine.includes("运行时") && bypassLine.includes("注入"), `旁路文案说明运行时用注入的字符串节点替换：${bypassLine}`);
	ok(bypassLine.includes("#178.prompt"), "旁路文案点名提示词写进哪个节点输入");
	ok(bypassLine.includes("10"), "旁路文案给出被剪掉的节点数（桌面 minimax-edit 样例是 10 个）");
	const selfLine = api.rewriteBypassNoticeOf({ rewriteBypass: SELF_ENCODE_BYPASS });
	ok(selfLine.includes("只注入"), `self-encode 说明只注入不剪：${selfLine}`);
	ok(!/剪掉 0 个/.test(selfLine), "self-encode 不写成「剪掉 0 个节点」");
	const opaqueLine = api.opaqueNoticeOf({ opaqueNodes: OPAQUE });
	ok(opaqueLine.includes("含未安装节点，运行时会被剔除"), `opaque 文案原样包含契约要求的句子：${opaqueLine}`);
	ok(opaqueLine.includes("#512") && opaqueLine.includes("#513"), "opaque 文案点名未安装节点 id");
	const manyLine = api.opaqueNoticeOf({ opaqueNodes: ["1", "2", "3", "4", "5", "6", "7"] });
	ok(manyLine.includes("#1") && manyLine.includes("#4") && !manyLine.includes("#5、") && manyLine.includes("7 处"), `未安装节点多于 4 个时只列前 4 个并给总数：${manyLine}`);
	eqJSON(api.bypassNoticesOf({ rewriteBypass: MINIMAX_BYPASS }), [bypassLine], "只有改写链 → 一行");
	eqJSON(api.bypassNoticesOf({ opaqueNodes: OPAQUE }), [opaqueLine], "只有未安装节点 → 一行");
	eqJSON(api.bypassNoticesOf({ rewriteBypass: MINIMAX_BYPASS, opaqueNodes: OPAQUE }), [bypassLine, opaqueLine], "两份都有 → 同区两行，改写链在前");

	/* ---------- 2. 源码结构：判定只在纯函数里，JSX 只引结果 ---------- */
	/* renderEditor 的切片用花括号平衡（同 tests/verify-binding-node-cards.mjs）：
	   它后面是别的组件、前面是 editEntry，用「下一个 const」当尾锚会切出空串。 */
	const RENDER = braceSlice(CODE, "const renderEditor = () => {", "renderEditor");
	ok(RENDER.length > 800, "renderEditor 切片两端锚点在（用于扫 JSX 里的判定）");
	ok(/const bypassNoticeLines = bypassNoticesOf\(editor\);/.test(RENDER), "提示区数据只有一个来源：bypassNoticesOf(editor)");
	ok(/const visibleCandidates = visibleAnalyzeCandidatesOf\(editor\);/.test(RENDER), "候选过滤只有一个来源：visibleAnalyzeCandidatesOf(editor)");
	ok(/bypassNoticeLines\.length\s*\?\s*h\(/.test(RENDER), "提示区渲染条件是 bypassNoticeLines.length（不是 length>=2，也不是一行空文案）");
	ok(!RENDER.includes("bypassNoticeLines.length >= 2"), "提示区不用 length>=2 当闸（只有一份时也必须显示）");
	ok(!/editor\.rewriteBypass|editor\.opaqueNodes|editor\.candidates\)?\s*\.some|\.rewriteBypass\b/.test(RENDER), "JSX 里没有直接读这两份服务端字段、也没有自己判图");
	eq((CODE.match(/已旁路提示词改写链，运行时用注入的字符串节点替换原链/g) || []).length, 1, "「已旁路提示词改写链，运行时用注入的字符串节点替换原链」全文件只有一份（不在别处再拼一遍）");
	eq((CODE.match(/含未安装节点，运行时会被剔除/g) || []).length, 1, "「含未安装节点，运行时会被剔除」全文件只有一份");
	ok(CODE.includes('opacity: 0.85'), "提示是一行小字（低不透明度的 labelStyle，而不是又一个按钮/徽标）");

	/* 2b. 候选过滤接到了节点卡与 upscale 判定上 */
	ok(CODE.includes("groupCandidatesByNode(visibleCandidates)"), "节点卡分组吃的是过滤后的候选");
	ok(!CODE.includes("groupCandidatesByNode(editor.candidates || [])"), "旧的「不过滤」写法已不在（C6 明确要求过滤）");
	ok(CODE.includes("visibleCandidates.some((candidate) => candidate.ph === \"upscale\")"), "upscale 块不再把被剪节点上的 upscale 当真候选");

	/* 2c. 状态接线：/graph 与 /analyze 各给一半，存盘 body 不加新键 */
	const openStart = CODE.indexOf("const openEditor = async (");
	const openEnd = CODE.indexOf("const editEntry = async (entry) => {");
	const OPEN = CODE.slice(openStart, openEnd);
	ok(openStart >= 0 && openEnd > openStart, "openEditor 切片锚点在");
	ok(/rewriteBypass,/.test(OPEN.split("\n")[0]), "openEditor 的入参里带上了 rewriteBypass");
	ok(OPEN.includes("rewriteBypass: rewriteBypass ?? null, opaqueNodes: [] }"), "进编辑态就把两份字段立起来（opaqueNodes 先空数组，等 /analyze 填）");
	ok(OPEN.includes("opaqueNodes: result.opaqueNodes, rewriteBypass: result.rewriteBypass ?? previous.rewriteBypass ?? null"), "autoBindFor 回来后补 opaqueNodes，并用 ?? 兜住 /graph 已给的 rewriteBypass");
	ok(CODE.includes("opaqueNodes: Array.isArray(result.opaqueNodes) ? result.opaqueNodes : [], rewriteBypass: result.rewriteBypass ?? null"), "autoBindFor 把 /analyze 的两份 additive 字段带出来（不自己算）");
	ok(CODE.includes("rewriteBypass: result.rewriteBypass ?? null,"), "editEntry 把 /graph 给的 rewriteBypass 交给 openEditor");
	const persistSlice = braceSlice(SRC, "const persistEditor = async (options) => {", "persistEditor");
	ok(persistSlice.includes('const saveBody = { name: draft.name, kind, graph: draft.graph, bindings, defaults: draft.defaults || {} };'), "存盘 body 还是 0.6.1 那五个键（一字未加）");
	ok(persistSlice.includes("if (settingsPatch) saveBody.settings = settingsPatch;"), "0.6.0 C3 的 settings 只在有待写补丁时捎上，形状不变");
	ok(!/rewriteBypass|opaqueNodes/.test(persistSlice), "persistEditor 完全不碰 rewriteBypass/opaqueNodes（两份判定只读、不回写）");

	/* ---------- 3. 防回退 ---------- */
	ok(CODE.includes("const groupCandidatesByNode = (candidates) => {"), "groupCandidatesByNode 的锚点没动（t5/C2 的套件靠它切片）");
	ok(CODE.includes("const renderNodeCard = (group, groupIndex) => {"), "renderNodeCard 的锚点没动");
	ok(CODE.includes("这张图里没有可绑定的输入"), "没有候选时的空状态还在");
	const PKG_VERSION = JSON.parse(readFileSync(path.resolve(HERE, "../package.json"), "utf8")).version;
	ok(CODE.includes(`const CARD_ART_ASSET_REV = "${PKG_VERSION}"`), "卡面缓存版本串与 package.json 同源（D3 发版时三处一起 bump；这里不再钉死字面量，免得每轮都要翻一次）");
	for (const gone of ["drawerGridCol", "drawerSlot", "drawerPlaced", "1 / -1"]) ok(!SRC.includes(gone), `C4 删掉的旧机制没在注释里复活：${gone}（panel_zh_order 的负向钉扫未剥注释的源码）`);
	ok(!/const rowEndSlotAfter\s*=/.test(SRC) && !/const drawerColumnOf\s*=/.test(SRC), "C4 删掉的两条算列号纯函数没有被重新定义（那两条注释仍然点名它们，是历史说明，与 panel_zh_order 的钉法一致）");
	ok(CODE.includes("visibleAnalyzeCandidatesOf") && CODE.includes("bypassNoticesOf"), "过滤与提示都接在 renderEditor 上（不是死代码）");

	console.log(failed === 0 ? `\nALL PASS — ${assertions} checks：0.6.2 C6 编辑页＝旁路/未安装节点两份服务端判定只驱动一行小字提示 + 候选与节点卡过滤；旧条目（两份都空）候选引用不变、分组不变、提示区不渲染、存盘 body 不加键` : `\n${failed} FAILED / ${assertions} checks`);
	process.exit(failed === 0 ? 0 : 1);
