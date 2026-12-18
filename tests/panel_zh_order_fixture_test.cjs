/* tests/panel_zh_order_fixture_test.cjs — 工作流面板（玻璃卡片列表）的离线回归网。
 *
 * 重建说明 (t4): 原 tmp/panel_zh_order_fixture_test.cjs（t1 那轮写的）被插件启动的
 * rmSync(TMP_ROOT) 洗掉 (index.js apply() → rmSync(TMP_ROOT))，按「测试一律放 tests/」重建。
 * 0.4.0 (t2) 改锚点：↑/↓ 按钮被拖拽排序取代、中文透传勾选从条目行搬进卡片抽屉，
 * 所以 B/C 两段的锚点跟着换（断言语义一条没删：勾选框仍是一枚、checked/onChange 写法不变、
 * POST /order 体仍是 {kind,names} 整表序、失败仍是 flash 且不 reload、整表替换语义照旧）。
 * 0.4.0 (t3) 改锚点：编辑态删掉「工作流 JSON」textarea、defaults JSON textarea、.json file input、
 * 「解析节点图 → 自动绑定」与底部「保存」按钮，改成 280ms debounce 的即改即存；B 段两条断言跟着改写
 * （「面板里没有 ↑/↓」改成「只剩悬浮栏那一枚 ↑、↓ 彻底没有」；「面板内没有 position:fixed」改成
 * 「只有一处 fixed＝窄容器悬浮栏，弹窗遮罩仍绝迹」——语义没降级，排序按钮与弹窗照样必须没有），
 * 并补 E 段钉住编辑态的新形状。
 * 0.4.0 (t10) 改锚点：t7 复核的修复让 persistEditor 接 options、pendingRef 换成 Map（一个 debounce 窗口
 * 攒下多处改动）、窄档悬浮栏从 position:fixed 改成面板内 sticky、卡图 URL 多带一份卡片资产版本号。E 段那条
 * 「只有一处 fixed」跟着收到 0（遮罩禁令一字未松）；D 段假环境补 uiTimers／flash，pending 记录折成 Map；
 * 新增断言钉住 F-02 合并与整窗回滚、F-03 补存失败不退出、F-04 倍率收口、F-05 键盘可达、F-06 sticky 栏、
 * F-07/F-08 卸载补存与定时器登记、F-11 卡图 URL 带版本。没有一条断言被删掉或降级。
 * 0.4.0 (t12) 改锚点：clampUpscaleValue 现在接第二个参数（手输按服务端下发的 step 吸附、preset 只夹区间），
 * 所以 clamp 那段的锚点从 `= (value) => {` 换成 `= (value, step) => {`；patchDefault 的接线断言从
 * `clampUpscaleValue(value) : value` 改写成 `clampUpscaleValue(value,`（语义仍是「只对 upscale 这一键收口」，
 * 并把「步长显式传入」这条新的钉上）。runAutosave 的求值环境补 UPSCALE_MIN／UPSCALE_MAX（persistEditor 的
 * 失败文案要引用它们），jsonPost 的 fail 允许传字符串以便驱动服务端真实 400 文案。新增断言钉住 F-13（七个
 * preset 走真 patchDefault 做 round-trip、手输按 step 吸附、缺取值域才退 0.5）、F-14（装载即收敛越界值、
 * openEditor 文案点名「二采倍率」、越界条目经收敛后改一处能存上）、F-08b（面板里 window.setTimeout 三处、
 * 其中登记两处、debounce 一处 —— 谁再加裸 setTimeout 立刻红）。断言只增不减：285 → 337。
 * 0.4.0 (t14) 改锚点：二采倍率数字框从「每键 parse 的受控框」换成本地文本 + onBlur/回车提交（本文件
 * multiple／count 两处既有范式），删键改成「清除」按钮这一处明确动作，所以新增两条 ban：onChange 里不许
 * 再出现 `patchDefault("upscale", event.target.value`，受控写法 `value: editor.defaults && …` 绝迹，且
 * `patchDefault("upscale", undefined)` 全编辑区只许出现一次。新增 F-17 段：把判定抽成纯函数
 * upscaleTextOf／resolveUpscaleText 后切真源码求值，覆盖「2.」中间态不提交不删键、「2.5」→2.5、空框与
 * badInput 直接 return、「9」夹到 4、「abc」不动当前值、跟已存值相同不排无用保存，另钉住本地文本 state、
 * 随已存值同步的 effect（依赖取原始值而非 editor）、Esc 取消、以及「清除」的禁用态。t12 的 F-13 断言
 * （preset round-trip 七档、step 读取值域）一条没动，照常全绿。断言只增不减：337 → 368。
 * 0.4.0 (t16) 补 F-17 的 DOM 层：t14 只改了交互与判定，元素仍是 type="number" —— number 的 value getter
 * 在「2.」这种非法中间态回报空串，受控 value 一渲染就把用户刚敲的字吞掉（想输 2.5 → 落库 4 的老路径正是从
 * 这儿来），判定层再对也接不到「2.」。本段新增 11 条：先钉「切到的确实是倍率那个 input」（空切片会让整组
 * 假绿），再钉该元素 type 不是 number／是 text／inputMode=decimal／pattern="[0-9]*[.,]?[0-9]*"，并确认换
 * type 没拆散 value＋onChange＋onBlur 这套范式、badInput 接线留着当防御；编辑区内 type:number 计数钉成 0，
 * 同时钉住全文件仍有 ≥2 处 number（GeneralPanel／CountRow 的输入框没被顺手换掉）。逗号按小数点处理，故补
 * 「2,」＝中间态、「2,5」→2.5 两条。旧的那条「number 框的 min／max／步进取服务端取值域」改成只钉 min／max／
 * step 三样（type 改由本段单独钉），不是删断言。浏览器对 number 中间态 value="" 的行为不在 node 里模拟
 * （F-20 记的边界），所以这一步转成对元素属性的接线断言。断言只增不减：368 → 379。
 *
 * 手法同 retry_fixture_test.cjs / live_strip_fixture_test.cjs：从 client/index.js 切**真源码**
 * （锚点行 + 大括号配对），剥注释后 new Function 求值——钉住的是组件现势，不是抄一份逻辑。
 * 段落：
 *   A) 旧的五枚 kind 级开关必须绝迹（含 legacy 大写 P 键名 0 引用）；
 *   B) 卡片/抽屉/网格的挂载形状（字符串级）：卡面图走 /comfyui/card-art?family=、2:1、圆角 16、
 *      右侧留白不给文字、悬停抬起 120ms、插入指示、抽屉是锚在被点卡片底下的单行浮层（0.6.1 C4：
 *      position:absolute ＋ top:100% ＋ left/right 0 ⇒ 与卡片同宽同左边缘，旧的 gridColumn／列号机制
 *      与「在网格占一格」的做法一起删掉，细节钉在 tests/verify-drawer-align.mjs）、
 *      抽屉里只有编辑/标签/删除三枚图案按钮（动作名走 aria-label＋title）
 *      ＋中文透传紧凑 chip、面板内弹窗绝迹、「上传新工作流」与改名绝迹；
 *   C) 纯函数：familyOf（客户端兜底家族判定）、cleanWorkflowName/uniqueWorkflowName（文件名清洗）、
 *      applyLocalOrder（乐观显示序）；rowEndSlotAfter／drawerColumnOf 已随 0.6.1 C4 删除，
 *      这里改钉它们的负向（不许复活）；
 *   C2) 拖拽落子 commitOrder：整列表提交，POST 体形状 { kind, names } 一字不差；失败 flash ＋
 *      显示序回滚（setLocalOrder(null)）且不 reload；
 *   C3) 无输入框上传 onUploadFile：analyze → 名字取文件名清洗（重名 -2 递增）→ save 体
 *      {name,kind,graph,bindings,defaults}，成功后 reload＋高亮；失败只 flash 不发 save；
 *   E) 编辑态（需求 3/4/5/6/7）：编辑态里没有 textarea / file input /「保存」按钮，graphText、
 *      saveEntry、解析按钮、客户端 aspect_ratio 静态枚举全部绝迹；已绑定变量块（chip＝{{ph}}＋node.input
 *      灰字＋× 解绑）与二采放大倍率（number 1–4 步进 0.5 ＋ preset 按钮）置顶；玻璃面板（blur/1px 边框/
 *      圆角 16/阴影全 token 派生）、sticky 返回胶囊、悬浮栏两枚 aria-label 按钮与窄容器浮动；再把
 *      scheduleSave / persistEditor / rollbackPending 的真代码跑起来：debounce 落在 250–300ms、连改两次
 *      只留最后一个定时器、save 体形状 {name,kind,graph,bindings,defaults}、失败只回滚这次改动的那一处、
 *      非法占位符名与缺 graph 都不发 POST；
 *   D) ComfySettings 的 zh 状态机：GET 信封 → zhMap；勾选＝取当前整表改一行 → POST 整表替换；
 *      取消勾选写显式 false；失败回滚。假 fetch 故意实现成 lib/settings.js applyPatch 的语义
 *      （整表替换、false 行保留），这样客户端一旦退回「单键 patch」或「删行」就会红。
 * 假 React 是迷你 hook 运行时（按调用顺序存槽位），所以能「重渲染」读到最新 state。
 * 不 spawn 子进程（DSH 沙箱里被捕获的管道 stdio 会 EPERM）。
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

let passed = 0;
const failures = [];
const ok = (cond, label) => {
	if (cond) {
		passed += 1;
		return true;
	}
	failures.push(label);
	return false;
};
const eq = (actual, expected, label) => ok(Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected), `${label} — got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);

const source = fs.readFileSync(path.join(__dirname, "..", "client", "index.js"), "utf8");
const lines = source.split(/\r?\n/);

function lineWith(needle) {
	const index = lines.findIndex((line) => line.includes(needle));
	if (index < 0) throw new Error(`anchor not found: ${needle}`);
	return index;
}
function braceBalance(needle, label = needle) {
	const start = lineWith(needle);
	let depth = 0;
	let opened = false;
	const collected = [];
	for (let index = start; index < lines.length; index += 1) {
		const line = lines[index];
		collected.push(line);
		for (const ch of line) {
			if (ch === "{") {
				depth += 1;
				opened = true;
			} else if (ch === "}") depth -= 1;
		}
		if (opened && depth === 0) return collected.join("\n");
	}
	throw new Error(`unbalanced braces for ${label}`);
}
function sliceBetween(startNeedle, endNeedle) {
	const start = lineWith(startNeedle);
	const end = lines.findIndex((line, index) => index > start && line.includes(endNeedle));
	if (end < 0) throw new Error(`end anchor not found: ${endNeedle}`);
	return lines.slice(start, end).join("\n");
}
const stripComments = (code) => code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/* ---- A) 旧五开关必须绝迹 -------------------------------------------------------- */
ok(!source.includes("PassthroughZhRow"), "旧组件 PassthroughZhRow 已从 client/index.js 消失（五枚 kind 级开关整体移除）");
eq(source.match(/[A-Za-z]PassthroughZh/g)?.length ?? 0, 0, "全文 0 处 legacy kind 级键（每个 kind 一枚布尔那种大写 P 写法）");
ok(source.includes("passthroughZh"), "新的小写 passthroughZh 整表键在源码里");
ok(!source.includes("-passthrough-zh"), "旧 kind 级挂载 key（`${tab}-passthrough-zh`）不残留");

/* ---- B) 卡片 / 抽屉 / 网格的挂载形状（字符串级） -------------------------------- */
const panelCode = stripComments(braceBalance("function WorkflowPanel({ kind, zhMap, zhStatus, saveZh }) {", "WorkflowPanel"));
// 抽屉切片：从 renderDrawer 到「算被点卡片下标」那行为止（抽屉本体的全部 JSX）
const drawerCode = sliceBetween("const renderDrawer = (entry) => {", "const pickedIndex = openName === null");
const cardCode = sliceBetween("const renderCard = (entry, index) => {", "const addCard = h(");

/* 需求 5：中文透传勾选从条目行搬进抽屉，语义一条不变 */
eq((drawerCode.match(/type: "checkbox"/g) ?? []).length, 1, "抽屉里正好一枚勾选框（不是整排开关）");
ok(/checked:\s*\(zhMap \|\| \{\}\)\[entry\.name\] === true/.test(drawerCode), "勾选态来自该条目在整表里的行（没有这一行＝关）");
ok(/onChange:\s*\(event\) => saveZh && saveZh\(entry\.name, event\.target\.checked\)/.test(drawerCode), "勾选框 onChange 把（条目名, 布尔）交给 saveZh");
ok(drawerCode.includes("逐条目设置"), "勾选框 tooltip 说明这是逐条目设置（不是 kind 级开关）");
ok(/title: [^\n]*中文透传/.test(drawerCode) && drawerCode.includes('"中文"'), "中文透传收成紧凑 chip：可见文案「中文」，整句解释留在 title（语义一条没改）");
ok(drawerCode.includes("zhMap") && !/[A-Za-z]PassthroughZh/.test(drawerCode), "抽屉只读 zhMap，不碰 legacy 键");

/* 0.6.1 C4（需求④再改版）翻转：抽屉【不再进网格】——它是被点卡片 wrapper 里的浮层
   （position:absolute ＋ top:100% ⇒ 宽度天然＝卡片宽、左边缘天然与卡片对齐），0.6.0 那套
   「插到下一行同一列」的 gridColumn／列号机制整体绝迹。落位模型与「不推动其它卡片」的
   正负向细节都在 tests/verify-drawer-align.mjs 里钉，这里只钉面板这一层的形状。 */
{
	const drawerStyleCode = stripComments(drawerCode);
	ok(!/gridColumn:/.test(drawerStyleCode), "抽屉里 gridColumn 绝迹（旧通栏 1/-1 与 0.6.0 的列号声明一起删掉）");
	ok(drawerStyleCode.includes('position: "absolute"') && /top: "100%"/.test(drawerStyleCode), "抽屉锚在被点卡片底下：position:absolute ＋ top:100%");
	ok(/left: 0,\s*right: 0/.test(drawerStyleCode), "抽屉 left:0 ＋ right:0 ⇒ 宽度＝卡片宽、左边缘与卡片对齐（不写死像素）");
	ok(!drawerStyleCode.includes('justifySelf: "stretch"'), "不再需要 justifySelf:stretch（宽度由 absolute 的 left/right 决定，不靠列轨道）");
}
/* 0.6.1 C4：三枚动作改成图案按钮（笔／标签／垃圾桶），文字标签绝迹；动作名走 aria-label ＋ title，
   读屏与鼠标 hover 都读得到中文。API 名字与「N 个绑定／占位符…」两行也不再渲染（只占一行）。 */
ok(!/, "(编辑|标签|删除)"\)/.test(drawerCode), "抽屉里不再有「编辑／标签／删除」文字按钮（0.6.1 换成图案）");
eq([...drawerCode.matchAll(/"aria-label"/g)].length, 5, "共 5 枚 aria-label：抽屉本体一枚（读屏知道这是谁的操作条）＋ 编辑／标签／删除／提示词技能四枚图案");
ok(/"aria-label": `编辑 \$\{entry\.name\}`/.test(drawerCode) && /title: "编辑（打开参数绑定与默认值）"/.test(drawerCode), "编辑＝笔图案，aria-label 与 title 仍是中文「编辑」");
ok(/"aria-label": `标签 \$\{entry\.name\}`/.test(drawerCode) && /"aria-label": `删除 \$\{entry\.name\}`/.test(drawerCode), "标签／删除＝标签／垃圾桶图案，中文动作名留在 aria-label 里");
ok(!drawerCode.includes('fontWeight: 600') && !drawerCode.includes("个绑定") && !drawerCode.includes("占位符: "), "抽屉不再渲染 API 名字与「N 个绑定」「占位符: …」那两行（单行操作区）");
ok(/"aria-label": skill \? `收起 \$\{entry\.name\} 的提示词技能`/.test(drawerCode) && drawerCode.includes("openSkillArea(entry)"), "提示词技能也收成图案 chip，点开是那块单行技能浮层（0.6.5 T15 改版，见下一行）");
ok(panelCode.includes('accept: ".md,.txt,text/markdown,text/plain"') && !drawerCode.includes('accept: ".md'), "0.6.5 T15（需求②）：.md 选择器还在（它住在网格之外那块技能浮层里），但已不在抽屉代码里——抽屉只剩触发按钮");
eq([...source.matchAll(/accept: "\.md/g)].length, 1, "全文件只有这一处 .md 选择器（技能浮层那一颗；.md 不进编辑区也不进上传流程）");
ok(/setOpenName\(opened \? null : entry\.name\)/.test(cardCode), "点卡片切换抽屉：再点同一张卡＝收起");
ok(/onClick: \(\) => \{\s*if \(openName !== null\) setOpenName\(null\);\s*\}/.test(panelCode), "点空白（根节点）收起抽屉");
ok(panelCode.includes('prefers-reduced-motion: reduce'), "抽屉展开动画尊重 prefers-reduced-motion");
ok(!panelCode.includes('position: "fixed", inset:') && !panelCode.includes("zIndex: 9999"), "面板里没有遮罩式弹窗的遮罩层（改名/标签/技能弹窗全删）");
ok(!drawerCode.includes('position: "fixed"'), "抽屉不是 fixed 遮罩：它锚在卡片那一格里（absolute ＋ top:100%），脱离网格流但不飘到视口");
/* t10 F-06：这条从「只允许一处（窄档悬浮栏）」收到 0——那枚栏改成 sticky 锚在编辑外壳内，
	面板折窄时不会浮到 composer 一带，也随编辑区一起卸载。上面两条遮罩禁令一字未松。 */
eq([...panelCode.matchAll(/position: "fixed"/g)].length, 0, "全面板 position:fixed 绝迹：弹窗遮罩本来就不许有，窄档悬浮栏也改成面板内 sticky（t10 F-06）");

/* 需求 1/2/3/8：卡面图、2:1、圆角、右侧留白、悬停抬起、网格 */
ok(cardCode.includes("src: cardArtSrc(family)"), "卡面图走 cardArtSrc(family)（= /comfyui/card-art?family=）");
ok(source.includes('const CARD_ART_ROUTE = "/comfyui/card-art";'), "card-art 路由前缀是 /comfyui/card-art");
ok(cardCode.includes('onError:'), "卡面图加载失败（服务端路由还没到位）就把 img 藏掉，不露碎图标");
ok(cardCode.includes('aspectRatio: "2 / 1"'), "卡片是 2:1");
ok(cardCode.includes('borderRadius: "16px"'), "卡片圆角 16");
ok(cardCode.includes('overflow: "hidden"'), "卡片 overflow hidden");
ok(cardCode.includes('padding: "12px 38% 12px 12px"'), "卡面文字左侧 padding 12、右侧留 38% 给品牌 mark（文字不压 mark）");
ok(/transform: `translateY\(\$\{lift\(entry\.name\) \? -2 : 0\}px\)/.test(cardCode), "悬停整卡 translateY(-2px)");
ok(cardCode.includes('transition: "transform 120ms ease, box-shadow 120ms ease"'), "过渡 120ms");
ok(cardCode.includes('entry.badges') && cardCode.includes("entry.twoPass") && cardCode.includes("entry.latentReserve"), "徽标优先用服务端 badges，缺就按 twoPass/latentReserve 兜底");
ok(cardCode.includes('"二采"') && cardCode.includes('"latent保存"'), "沿用现有「二采」「latent保存」徽标文案");
ok(cardCode.includes("KIND_LABELS[entry.kind]"), "卡面右上区带 kind 标签");
ok(cardCode.includes("tags.slice(0, 3)") && cardCode.includes("`+${tags.length - 3}`"), "标签 chips 最多 3 枚 ＋ \"+n\"");
/* 0.9.0 需求①：卡面名称字号 13→26（恰好×2），badges（二采/latent保存）与 kind chip 从名字
   同一行挪到名字下一行（独立一行 div）；2:1 卡面与右侧 38% 留白不破版（上面 padding 原文未动）。 */
ok(/fontSize: "26px"/.test(cardCode) && !cardCode.includes('fontSize: "13px"'), "0.9.0 需求①：卡面名称字号 13→26（恰好×2），13px 在卡面绝迹");
ok(/key: "name", style: \{ color: CARD_INK, fontWeight: 600, fontSize: "26px"/.test(cardCode), "0.9.0 需求①：26px 落在 name span（颜色/字重/省略等其余不变）");
ok(cardCode.includes('lineHeight: "30px"'), "0.9.0 需求①：26px 名字带 30px 行高（2:1 卡内不破版）");
{
	// 名字那一行内只剩 name span：stripComments 后，名字行与其后 badges 行分属两个兄弟 div
	const flat = cardCode.replace(/\s+/g, " ");
	ok(/entry\.name\), \), h\( "div", \{ style: \{ display: "flex", alignItems: "center", gap: "4px", minWidth: 0, overflow: "hidden" \} \}, \.\.\.badges\.map/.test(flat), "0.9.0 需求①：badges/kind chip 在名字【下一行】的独立 div 里（名字行内只剩 name）");
}
ok(source.includes('gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: "12px"'), "网格 repeat(auto-fill, minmax(240px, 1fr)) ＋ gap 12");

/* 需求 4：拖拽排序的挂载形状；↑/↓ 与 moveEntry 必须绝迹
（moveEntry 要按标识符边界认，否则 removeEntry 会误伤） */
ok(cardCode.includes('draggable: "true"'), "卡片 draggable");
eq([...cardCode.matchAll(/onDrag(Start|Over|Leave|End):/g)].length, 4, "dragstart/dragover/dragleave/dragend 都挂上（drop 另算）");
ok(cardCode.includes("onDrop:"), "卡片挂 onDrop");
ok(cardCode.includes("inset 2px 0 0 0") && cardCode.includes("inset -2px 0 0 0"), "落点指示：目标卡左/右半各一枚 2px 内描边");
ok(!/(^|[^A-Za-z0-9_$])moveEntry\b/.test(panelCode), "moveEntry 已从面板绝迹（拖拽取代排序）");
ok(!panelCode.includes("↓"), "旧的 ↓ 排序按钮彻底没了");
eq([...panelCode.matchAll(/↑/g)].length, 1, "面板里只剩一处 ↑＝悬浮栏那枚「回到顶部」（需求 4），旧的排序 ↑ 没了");
eq([...panelCode.matchAll(/scoped\.length > 1/g)].length, 0, "旧的 scoped.length>1 门（两枚排序按钮）不再存在");

/* 需求 6：无输入框上传 */
ok(!source.includes("上传新工作流"), "旧的「上传新工作流」大按钮字符串在 client/index.js 里绝迹");
ok(source.includes('accept: ".json,application/json"'), "上传只吃 .json（hidden file input 的 accept）");
ok(panelCode.includes("ref: uploadInput") && panelCode.includes('display: "none"'), "file input 常驻隐藏，点虚线卡才弹它");
ok(panelCode.includes("clickUpload()"), "点首格虚线卡＝clickUpload()");
ok(panelCode.includes('"添加工作流"'), "首格虚线卡文案是「添加工作流」");

/* 需求 7：改名入口整体删除（服务端 /rename 路由保留，客户端不再调用） */
ok(!source.includes("改名"), "「改名」字样在 client/index.js 里绝迹（弹窗与按钮都删）");
ok(!source.includes("/comfyui/workflows/rename"), "客户端不再调用 /workflows/rename（服务端路由保留但不挂入口）");

/* 帮助文案：列表顺序＝自动选型优先级，第 1 位是默认条目；改序手段换成拖拽 */
const helpLine = lines[lineWith("自动选型的优先级")];
ok(helpLine.includes("第 1 位就是默认条目"), "帮助文案写明「第 1 位就是默认条目」");
ok(!helpLine.includes("用 ↑/↓ 调整"), "帮助文案不再教「用 ↑/↓ 调整」（按钮已删）");
ok(helpLine.includes("拖动卡片"), "帮助文案改说怎么拖");
ok(helpLine.includes("模型不点名 workflow"), "帮助文案说明这条顺序只在模型不点名 workflow 时生效");

/* ---- C) 纯函数：家族判定 / 名字清洗 / 乐观序 / 抽屉落位 ------------------------- */
const rulesCode = sliceBetween("const FAMILY_RULES = [", "const familyOfName = (text) => {");
const pureFns = new Function(
	`
	${rulesCode}
	${lines[lineWith("const CARD_ART_ROUTE =")]}
	${lines[lineWith("const CARD_ART_ASSET_REV =")]}
	${braceBalance("const familyOfName = (text) => {", "familyOfName")}
	${braceBalance("const familyOf = (entry) => {", "familyOf")}
	${lines[lineWith("const cardArtSrc = (family) =>")]}
	${braceBalance("const cleanWorkflowName = (raw) => {", "cleanWorkflowName")}
	${braceBalance("const uniqueWorkflowName = (base, taken) => {", "uniqueWorkflowName")}
	${braceBalance("const applyLocalOrder = (list, names) => {", "applyLocalOrder")}
	return { familyOf, familyOfName, cardArtSrc, cleanWorkflowName, uniqueWorkflowName, applyLocalOrder, FAMILY_RULE_KEYS: FAMILY_RULES.map((rule) => rule.family) };
	`,
)();
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/; // 服务端 lib/workflows.js 的 NAME_RE
eq(pureFns.familyOf({ name: "qwen-image-edit-2509" }), "qwen", "名字 token 判定：qwen-image-edit-2509 → qwen");
eq(pureFns.familyOf({ name: "z-image-turbo" }), "zimage", "z-image-turbo → zimage（拼法不同也认）");
eq(pureFns.familyOf({ name: "Krea2-turbo" }), "krea2", "Krea2 → krea2（大小写无关，krea/krea2 同一族）");
eq(pureFns.familyOf({ name: "index-tts-baseline" }), "index-tts", "index-tts 优先于其它规则（先列出的家族先赢）");
eq(pureFns.familyOf({ name: "ltx-video-12b" }), "ltx2-3", "ltx-video-12b → ltx2-3（prefix＋数字尾巴也算命中）");
eq(pureFns.familyOf({ name: "minimax-h3-x" }), "minimax-h3", "minimax → minimax-h3");
eq(pureFns.familyOf({ name: "my-cool-thing" }), "blank", "名字里没有家族 token → blank（永远有中性玻璃图）");
eq(pureFns.familyOf({ name: "whatever", family: "flux" }), "flux", "服务端 entry.family 优先于名字");
eq(pureFns.familyOf({ name: "qwen-thing", family: "blank" }), "blank", "服务端明说 blank 就别再拿名字猜一遍");
/* 家族判定的两处契约：规则要跟 lib/families.js 对齐，且每个 key 都必须有现成卡片图 */
const libFamilies = fs.readFileSync(path.join(__dirname, "..", "lib", "families.js"), "utf8");
const famAnchor = libFamilies.indexOf("export const FAMILIES = [");
const FAMILIES = JSON.parse(libFamilies.slice(libFamilies.indexOf("[", famAnchor), libFamilies.indexOf("]", famAnchor) + 1));
const FAMILY_RULE_KEYS = pureFns.FAMILY_RULE_KEYS;
for (const fam of ["qwen", "flux", "krea2", "zimage", "anima", "minimax-h3", "ltx2-3", "index-tts", "blank"]) {
	ok(FAMILIES.includes(fam), `lib/families.js 的 FAMILIES 含 ${fam}`);
	ok(fs.existsSync(path.join(__dirname, "..", "cards", `${fam}.webp`)), `cards/${fam}.webp 在仓库里（卡片图按 family key 寻址，不许 404）`);
	ok(FAMILY_RULE_KEYS.includes(fam) || fam === "blank", `FAMILY_RULES/判定结果不会吐出 FAMILIES 之外的 key：${fam}`);
}
ok(rulesCode.includes('{ family: "index-tts", tokens: [], joinedPrefixes: ["indextts"] }') && libFamilies.includes('{ family: "index-tts", tokens: [], joinedPrefixes: ["indextts"] }'), "客户端 FAMILY_RULES 与 lib/families.js 的 index-tts 规则一字对齐（裸 index 不算 tts）");
eq(pureFns.familyOf({ name: "index-helper" }), "blank", "裸 index 不许认领 index-tts 卡（跟 lib 同一个约定）");
eq(pureFns.familyOf({ name: "animation-helper" }), "blank", "anima 只认整段或「＋纯数字尾巴」，animation 不算");
eq(pureFns.familyOf({ name: "flux-krea-distill" }), "krea2", "复合名里先列出的家族先赢（krea2 排在 flux 前面）");
eq(pureFns.familyOf({ name: "qwen2.1-edit" }), "qwen", "token＋纯数字尾巴命中（qwen2 → qwen）");
eq(pureFns.familyOf({ name: "z image turbo" }), "zimage", "去掉分隔符后的整名做前缀（z image 也归 zimage）");
/* F-11（t10）：路由发 Cache-Control: public, max-age=86400（tests/verify-card-art.mjs 把这头当契约锁死），
	换图后旧缓存最长黏 24h。客户端 URL 因此带一份卡片资产版本号，值就是插件版本。 */
const CARD_ART_ASSET_REV = lines[lineWith("const CARD_ART_ASSET_REV =")].match(/=\s*"([^"]*)"/)[1];
eq(pureFns.cardArtSrc("krea2"), `/comfyui/card-art?family=krea2&v=${encodeURIComponent(CARD_ART_ASSET_REV)}`, "卡面图 URL 形状 /comfyui/card-art?family=<key>&v=<卡片资产版本>（路由只读 family，多个键透明）");
eq(JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).version, CARD_ART_ASSET_REV, "卡片资产版本＝插件版本：发版即换图，不必手工改两处");
eq(pureFns.cleanWorkflowName("my flow (v2).json"), "my-flow-v2", "文件名清洗：连续非法字符换一枚 -，并去掉 .json");
eq(pureFns.cleanWorkflowName("赛博人像.json"), "workflow", "纯中文文件名被剥光后给兜底名（绝不留空名去 POST）");
eq(pureFns.cleanWorkflowName("v3 赛博人像 2.json"), "v3-2", "中文段折成一枚 -、数字段保留（首尾非字母数字掐掉）");
ok(NAME_RE.test(pureFns.cleanWorkflowName("赛博人像.json")), "清洗结果一定过服务端 NAME_RE");
eq(pureFns.cleanWorkflowName("...leading...trailing..."), "leading...trailing", "首尾非字母数字被掐掉（服务端也会剥，但不能剥光）");
eq(pureFns.cleanWorkflowName("!!!"), "workflow", "清洗空了给 workflow（不留空名）");
eq(pureFns.cleanWorkflowName(`x${"y".repeat(200)}.json`).length, 64, "清洗截断到 64 字符");
ok(NAME_RE.test(pureFns.cleanWorkflowName(`x${"y".repeat(200)}.json`)), "截断后仍过 NAME_RE");
eq(pureFns.uniqueWorkflowName("alpha", ["alpha", "alpha-2"]), "alpha-3", "重名按 -2、-3… 递增");
eq(pureFns.uniqueWorkflowName("alpha", []), "alpha", "不重名就不加后缀");
const longBase = "z".repeat(64);
eq(pureFns.uniqueWorkflowName(longBase, [longBase]).length, 64, "递增后缀也留在 64 字符以内（不然服务端会拒）");
ok(NAME_RE.test(pureFns.uniqueWorkflowName(longBase, [longBase])), "加了后缀的长名字仍过 NAME_RE");
eq(pureFns.applyLocalOrder([{ name: "beta" }, { name: "alpha" }, { name: "gamma" }], ["gamma"]).map((entry) => entry.name), ["gamma", "beta", "alpha"], "乐观显示序：点名提到的在前，其它保持服务端原序");
eq(pureFns.applyLocalOrder([{ name: "beta" }], null), [{ name: "beta" }], "localOrder 为空＝原样用服务端序");
/* 0.6.1 C4（需求④再改版）：抽屉不再进网格 ⇒ 0.6.0 那两条「算格子」的纯函数（rowEndSlotAfter 插到行尾格、
   drawerColumnOf 按列数取模落列）连同 drawerGridCol／drawerSlot／drawerPlaced 一起从源码里删掉。
   这里钉「旧机制不许复活」；新的对齐模型（wrapper ＋ absolute ＋ top:100% ＋ 卡片上浮）在
   tests/verify-drawer-align.mjs 里钉。 */
ok(!/const rowEndSlotAfter\s*=/.test(source), "rowEndSlotAfter（把抽屉插到行尾格）已绝迹：抽屉不再占网格格子");
ok(!/const drawerColumnOf\s*=/.test(source), "drawerColumnOf（按列数取模算列号）已绝迹：抽屉不再按列落位");
ok(!/drawerGridCol|drawerSlot|drawerPlaced/.test(source), "drawerGridCol／drawerSlot／drawerPlaced 全部绝迹（旧落格机制的整组负向钉）");

const commitOrderCode = braceBalance("const commitOrder = async (fromName, targetName, side) => {", "commitOrder");
ok(!/entry\.source/.test(commitOrderCode), "commitOrder 不按 entry.source 分流（store-only：列表顺序就是选型顺序）");
ok(commitOrderCode.includes("visible.map((entry) => entry.name)"), "commitOrder 提交当前 kind 页的完整名字序列");
ok(commitOrderCode.includes('jsonPost("/comfyui/workflows/order", { kind, names })'), "POST 体保持 { kind, names }（服务端按 index 落 order）");
ok(commitOrderCode.includes("setLocalOrder(names)") && commitOrderCode.includes("setLocalOrder(null)"), "落子先乐观显示新序（成功/失败后清空，失败即回滚）");

const uploadCode = braceBalance("const onUploadFile = async (file) => {", "onUploadFile");
const readTextCode = braceBalance("const readTextAs = (file) =>", "readTextAs");
/* t27（0.9.6）：onUploadFile 现在读保存回执里的 outpaintChainResult，并把上传高亮那枚定时器交给
   registerUiTimeout 登记（F-08b）。两样都按现势锚点切出【真身】求值 —— 测试里不抄第二份逻辑，
   抄的那份会跟实现漂（t8 审过的那种自证）。uploadChainReceiptOf 住在模块级、registerUiTimeout 住在
   面板里，切片要各自够到自己的依赖：档位表＋字符串过滤器是前者的依赖，uiTimers 那枚 ref 是后者的。 */
const kitLabelsCode = (source.match(/const OUTPAINT_FORM_KIT_LEVEL_LABELS = \{[^\n]*\};/) || [""])[0];
const chainStringsCode = sliceBetween("const outpaintChainStringsOf = (list) =>", "const outpaintChainOutcomeOf = (result) => {");
const chainReceiptCode = braceBalance("const uploadChainReceiptOf = (name, chainResult) => {", "uploadChainReceiptOf");
/* 0.9.7 ②：回执的长技术说明（画板档位／服务端 notes／problems／422 后果）从 toast 主句退到
   receipt.detail，调用处把它写进 console.warn 诊断。detail 由这把纯 helper 拼，切片要够得到它，
   否则求值时会「uploadChainDetailOf is not defined」（上一轮那 6 条红就是这一发）。 */
const chainDetailCode = braceBalance("const uploadChainDetailOf = (boardLabel, notes, problems, verdict) => {", "uploadChainDetailOf");
const uiTimeoutCode = braceBalance("const registerUiTimeout = (timer) => {", "registerUiTimeout");
ok(kitLabelsCode.startsWith("const OUTPAINT_FORM_KIT_LEVEL_LABELS"), "0.9.6 档位表锚点在（回执里那句画板人话取自它）");
ok(chainStringsCode.includes("const outpaintChainStringsOf"), "0.9.6 outpaintChainStringsOf 锚点在（回执拼 problems/notes 要用）");
ok(chainReceiptCode.includes("const uploadChainReceiptOf"), "0.9.6 uploadChainReceiptOf 锚点在（上传回执的判定住在这里）");
ok(chainDetailCode.includes("const uploadChainDetailOf"), "0.9.7 ② 锚点在：回执细节（档位/notes/422）由 uploadChainDetailOf 拼进 detail");
ok(uiTimeoutCode.includes("uiTimers.current.push(timer)"), "F-08b registerUiTimeout 锚点在（面板自起定时器都走它）");
const chainReceiptFns = new Function(`${kitLabelsCode}\n${chainStringsCode}\n${chainDetailCode}\n${chainReceiptCode}\nreturn uploadChainReceiptOf;`)();
const makeRegisterUiTimeout = () => {
	const uiTimers = { current: [] };
	const register = new Function("uiTimers", `${uiTimeoutCode}\nreturn registerUiTimeout;`)(uiTimers);
	return { register, timers: uiTimers.current };
};
ok(uploadCode.includes('jsonPost("/comfyui/workflows/analyze", { kind, graph })'), "上传先 POST /workflows/analyze { kind, graph }");
ok(uploadCode.includes('bindings: (analysed && analysed.bindings) || []'), "save 的 bindings 用 analyze 的自动绑定结果");
ok(uploadCode.includes("defaults: {}"), "上传时 defaults 先留空（不在上传流程里填参数）");

async function runDrop({ entries, from, to, side = "before", fail = false }) {
	const posts = [];
	const flashes = [];
	const orderWrites = [];
	let reloads = 0;
	const jsonPost = async (route, body) => {
		if (fail) throw new Error("boom");
		posts.push({ route, body });
		return { ok: true };
	};
	const commit = new Function("visible", "kind", "jsonPost", "reload", "flash", "setLocalOrder", `${commitOrderCode}
		return commitOrder;`)(entries, "image", jsonPost, () => {
		reloads += 1;
	}, (message, level) => flashes.push(`${level}:${message}`), (next) => orderWrites.push(next === null ? null : next));
	await commit(from, to, side);
	return { posts, flashes, reloads, orderWrites };
}

async function runUpload({ fileName, graph, existing = [], analysed = { bindings: [{ node: "3", input: "prompt", ph: "prompt" }] }, saveReceipt = { ok: true }, failAt = "" }) {
	const posts = [];
	const flashes = [];
	const highlights = [];
	let reloads = 0;
	let busy = null;
	class FakeFileReader {
		readAsText(file) {
			this.result = file.text;
			this.onload();
		}
	}
	const jsonPost = async (route, body) => {
		if (failAt === route) throw new Error("boom");
		posts.push({ route, body });
		// t27：kind=outpaint 时服务端 save 回执会带 outpaintChainResult —— 这里让它可注入，回执文案才有三态可测。
		return route === "/comfyui/workflows/analyze" ? analysed : saveReceipt;
	};
	const fakeWindow = { FileReader: FakeFileReader, setTimeout: () => 0 };
	const readTextAs = new Function("window", `${readTextCode}
		return readTextAs;`)(fakeWindow);
	const ui = makeRegisterUiTimeout();
	const onUpload = new Function("visible", "kind", "jsonPost", "reload", "flash", "setUploading", "setOpenName", "setHighlight", "window", "readTextAs", "cleanWorkflowName", "uniqueWorkflowName", "uploadChainReceiptOf", "registerUiTimeout", `${uploadCode}
		return onUploadFile;`)(existing, "image", jsonPost, () => {
		reloads += 1;
	}, (message, level) => flashes.push(`${level}:${message}`), (next) => {
		busy = next;
	}, () => {}, (next) => highlights.push(next), fakeWindow, readTextAs, pureFns.cleanWorkflowName, pureFns.uniqueWorkflowName, chainReceiptFns, ui.register);
	await onUpload({ name: fileName, text: JSON.stringify(graph) });
	return { posts, flashes, highlights, reloads, busy, timers: ui.timers };
}

const list = () => [
	{ name: "beta", kind: "image", source: "store", order: 1000 },
	{ name: "alpha", kind: "image", source: "store", order: 1010 },
	{ name: "gamma", kind: "image", source: "store", order: 1020 },
];

(async () => {
	/* ---- C2) 拖拽落子（真代码 + 假路由） --------------------------------------- */
	const ontoNext = await runDrop({ entries: list(), from: "beta", to: "gamma", side: "before" });
	eq(ontoNext.posts.length, 1, "落一次只发一次 POST");
	eq(ontoNext.posts[0]?.route, "/comfyui/workflows/order", "拖拽打的是 POST /comfyui/workflows/order");
	eq(Object.keys(ontoNext.posts[0]?.body ?? {}), ["kind", "names"], "POST 体形状恰好 { kind, names }（服务端契约，一字不差）");
	eq(ontoNext.posts[0]?.body?.kind, "image", "kind 就是当前页签的 kind");
	eq(ontoNext.posts[0]?.body?.names, ["alpha", "beta", "gamma"], "beta 落到 gamma 左半边＝整表新序（不是只提交被动的条目）");
	eq(ontoNext.reloads, 1, "成功后 reload 一次，列表按新 order 重排");
	eq(ontoNext.orderWrites, [["alpha", "beta", "gamma"], null], "先乐观显示新序，reload 后交回服务端序");

	const ontoPrev = await runDrop({ entries: list(), from: "gamma", to: "beta", side: "after" });
	eq(ontoPrev.posts[0]?.body?.names, ["beta", "gamma", "alpha"], "gamma 落到 beta 右半边＝紧跟 beta，序列与面板视觉序一致");

	eq((await runDrop({ entries: list(), from: "beta", to: "beta" })).posts.length, 0, "落到自己身上不发请求（拖回原位/no-op）");
	eq((await runDrop({ entries: list(), from: "beta", to: "nope" })).posts.length, 0, "落点不在当前列表里不发请求");
	eq((await runDrop({ entries: list(), from: "", to: "beta" })).posts.length, 0, "没有 drag 源时不发请求");

	const broken = await runDrop({ entries: list(), from: "beta", to: "gamma", fail: true });
	eq(broken.flashes, ["error:排序失败：boom"], "排序失败沿用现有 flash 样式（error 级 + 「排序失败：」前缀）");
	eq(broken.reloads, 0, "失败时不 reload（不会把旧序当成新序显示）");
	eq(broken.orderWrites, [["alpha", "beta", "gamma"], null], "失败后清空显示序＝回滚到服务端序");

	/* ---- C3) 无输入框上传（真代码 + 假路由） ----------------------------------- */
	const graph = { "3": { class_type: "KSampler" } };
	const fresh = await runUpload({ fileName: "my flow.json", graph });
	eq(fresh.posts.map((post) => post.route), ["/comfyui/workflows/analyze", "/comfyui/workflows/save"], "先 analyze 再 save（自动绑定结果喂给 save）");
	eq(Object.keys(fresh.posts[0]?.body ?? {}), ["kind", "graph"], "analyze 体形状 { kind, graph }");
	eq(fresh.posts[0]?.body?.graph, graph, "analyze 带的是解析过的图对象");
	eq(Object.keys(fresh.posts[1]?.body ?? {}), ["name", "kind", "graph", "bindings", "defaults"], "save 体形状恰好 { name, kind, graph, bindings, defaults }");
	eq(fresh.posts[1]?.body?.name, "my-flow", "名字取自文件名 stem 清洗（无输入框）");
	eq(fresh.posts[1]?.body?.bindings, analysedBindings(), "bindings＝analyze 返回的自动绑定结果");
	eq(fresh.posts[1]?.body?.defaults, {}, "defaults 先空着");
	eq(fresh.reloads, 1, "上传成功 reload 一次");
	eq(fresh.highlights, ["my-flow"], "新卡被点名高亮");
	eq(fresh.busy, false, "上传结束清掉 uploading（虚线卡恢复可点）");

	const dupe = await runUpload({ fileName: "my-flow.json", graph, existing: [{ name: "my-flow", kind: "image" }, { name: "my-flow-2", kind: "image" }] });
	eq(dupe.posts[1]?.body?.name, "my-flow-3", "重名自动 -2 递增，不覆盖已有条目");

	const bad = await runUpload({ fileName: "broken.json", graph, failAt: "/comfyui/workflows/analyze" });
	eq(bad.posts.length, 0, "analyze 失败时不发 save（绝不动已存在的条目）");
	eq(bad.flashes, ["error:上传失败：boom"], "上传失败走 flash（error 级 + 「上传失败：」前缀）");

	/* ---- C3b) t27：上传回执把「有没有顺手增链」讲清楚（kind=outpaint 时服务端才带 outpaintChainResult） ----
	   三态要是听起来一样，用户就得等到打开扩图表单才发现这条根本跑不了 —— 这正是 0.9.6 需求① 的源头。 */
	eq(fresh.timers.length, 1, "F-08b：上传高亮那枚定时器进了登记（切页签／关面板时会被 clearTimeout，不再打在已消失的组件上）");
	ok(!String(fresh.flashes[0]).includes("增链"), "回执里没有 outpaintChainResult（kind=image／edit 就是这种）⇒ 旧文案一字不动，不打扰用户");

	const chained = await runUpload({ fileName: "old-outpaint.json", graph, saveReceipt: { ok: true, outpaintChainResult: { applied: true, board: { kind: "goohai-board" }, notes: ["已把 #7 的 four corners 改接到 #12 的 four corners"] } } });
	eq(chained.flashes.length, 1, "增链成功的上传也只落一条 flash（换措辞不等于多加一行）");
	ok(String(chained.flashes[0]).startsWith("ok:"), `增链成功走 ok 级：${chained.flashes[0]}`);
	/* 0.9.7 ②（backlog 375-378）：toast 主句收成用户点名的那句「已完成补链」；画板档位没被删掉，
	   它搬进 receipt.detail（调用处进 console.warn 诊断）⇒ 这一对钉一条钉可见短句、一条钉 detail 里那条人话。 */
	ok(String(chained.flashes[0]).includes("已完成补链"), `回执说清链刚写上（② 收敛后的短句）：${chained.flashes[0]}`);
	ok(!String(chained.flashes[0]).includes("孤海外补画板"), "档位这种长技术说明不再出现在 toast 主句里（② 的收敛本身）");
	ok(chainReceiptFns("old-outpaint", { applied: true, board: { kind: "goohai-board" }, notes: ["已把 #7 的 four corners 改接到 #12 的 four corners"] }).detail.includes("孤海外补画板"), "画板档位仍换成现势人话，只是退到 detail（诊断读得到，不是被删）");
	ok(uploadCode.includes("console.warn"), "调用处确实把 detail 落进诊断日志（不是只在 helper 里拼好就扔掉）");
	ok(String(chained.flashes[0]).includes('workflow="old-outpaint"'), "回执仍然把可用的名字给出来（这是上传回执的本分）");

	const authorKit = await runUpload({ fileName: "author-kit.json", graph, saveReceipt: { ok: true, outpaintChainResult: { applied: false, alreadyChained: true, notes: ["这条图自带外补画板"] } } });
	ok(String(authorKit.flashes[0]).startsWith("ok:") && String(authorKit.flashes[0]).includes("本来就有"), `幂等（自带画板）也是成功，但绝不说「已增链」：${authorKit.flashes[0]}`);
	ok(!String(authorKit.flashes[0]).includes("已自动增链"), "自带画板那条不声称是插件写上的（服务端一个字节都没改）");

	const unchained = await runUpload({ fileName: "legacy-outpaint.json", graph, saveReceipt: { ok: true, outpaintChainResult: { applied: false, problems: ["这条 API 图里认不出可以换成外补画板的落点"] } } });
	eq(unchained.flashes.length, 1, "没增链也只落一条 flash（不刷屏）");
	ok(String(unchained.flashes[0]).startsWith("error:"), `已上传但没链 ⇒ error 级（不是 ok：这条现在提交会被 422 顶回来）：${unchained.flashes[0]}`);
	/* ② 之后：主句只留「无外补蒙版节点组 + 点【增链】」这条能行动的信息；服务端原因与 422 后果在 detail。
	   level 仍是 error（上面那条钉着），所以「已上传」和「没链」仍旧是分开的两件事。 */
	ok(String(unchained.flashes[0]).includes("当前工作流无外补蒙版节点组") && String(unchained.flashes[0]).includes("【增链】"), "回执把「已上传」和「没链」分开讲，主句给出路（点【增链】）");
	ok(chainReceiptFns("legacy-outpaint", { applied: false, problems: ["这条 API 图里认不出可以换成外补画板的落点"] }).detail.includes("认不出"), "服务端那句原因原样带出：现在在 detail（诊断）里，一个字没少");
	ok(chainReceiptFns("legacy-outpaint", { applied: false, problems: ["落点认不出"] }).detail.includes("422"), "后果（提交会被 422 拒）也在 detail 里 —— 严重性没有因为文案变短而丢掉");
	ok(!String(unchained.flashes[0]).includes("已完成补链"), "没链上那条绝不写成「已完成补链」（语义护栏换措辞后照样钉）");
	eq(unchained.reloads, 1, "没链也照样 reload（条目本身上传成功了，别把成功吞掉）");

	function analysedBindings() {
		return [{ node: "3", input: "prompt", ph: "prompt" }];
	}

	/* ---- E) 编辑态重构（需求 3/4/5/6/7）：去 JSON、去保存按钮、置顶块、玻璃＋悬浮栏 ---- */
	const editorCode = stripComments(braceBalance("const renderEditor = () => {", "renderEditor"));
	ok(editorCode.length > 800, "编辑态整块搬进 renderEditor（锚点找得到才算结构在）");
	/* 需求 6：编辑态零 JSON 编辑——graph 只能来自 /workflows/graph，保存时原样回传。 */
	ok(!editorCode.includes("textarea"), "编辑态里没有 textarea（「工作流 JSON」与 defaults JSON 都删了）");
	ok(!editorCode.includes('type: "file"'), "编辑态里没有 .json file input");
	ok(!source.includes("graphText") && !source.includes("defaultsText"), "graphText / defaultsText 两个 JSON 文本态在全文件绝迹");
	ok(!source.includes("解析节点图") && !source.includes("analyzeNow"), "「解析节点图 → 自动绑定」按钮与 handler 删除（进编辑态自动 analyze）");
	ok(!source.includes("onPickFile") && !source.includes("parseDefaultsText"), "onPickFile / parseDefaultsText 一并删除");
	ok(!source.includes("ASPECT_RATIOS"), "客户端那份 aspect_ratio 静态枚举删掉（typed preset 没了；服务端 PARAM_OPTIONS 自带列表）");
	ok(!editorCode.includes("aspect_ratio") && !editorCode.includes("stage1_steps"), "aspect_ratio / stage1_steps 的 typed preset 区块在编辑态彻底没了（需求 5）");
	/* 需求 7：没有「保存」按钮，也没有那句提示。 */
	ok(!source.includes("saveEntry") && !source.includes("保存即写入存储"), "saveEntry 与「保存即写入存储；同名条目会被覆盖」绝迹（不再有统一的保存动作）");
	ok(!/, "保存"\)/.test(editorCode), "编辑态里没有「保存」按钮");
	/* 需求 3：已绑定变量置顶。 */
	ok(editorCode.includes("已绑定变量"), "编辑区最上方是「已绑定变量」玻璃块");
	ok(editorCode.includes("...boundChips.map"), "每个已绑定 ph 一枚 chip");
	ok(editorCode.includes("`{{${chip.ph}}}`"), "chip 上写 {{ph}}");
	ok(editorCode.includes("`#${chip.node} . ${chip.input}`"), "chip 旁边那行灰字＝node.input 坐标");
	ok(editorCode.includes("onClick: () => unbindVariable(chip.key)"), "chip 上的 ×＝解绑即存（走的还是 setBinding(key, \"\") 那条路）");
	ok(editorCode.includes("...rows,"), "下面的候选列表照旧列出全部候选（含已绑定的，不过滤）");
	/* 需求 5：二采放大倍率紧跟已绑定区。 */
	ok(editorCode.includes("二采放大倍率 upscale"), "「二采放大倍率」块在编辑区里");
	ok(editorCode.includes("hasUpscale"), "只有图里出现 upscale（绑定/槽位/defaults/候选任一）才给这块");
	ok(editorCode.includes("min: String(upscaleMin)") && editorCode.includes("max: String(upscaleMax)") && editorCode.includes("step: String(upscaleStep)"), "倍率框上 min／max／步进三样都取服务端取值域（t12 F-13：步进不再硬编码 0.5）—— t16 把 type 从 number 换成 text 后这三样仍留在元素上；type 该是什么由下面 t16 那组单独钉");
	ok(editorCode.includes("const upscaleStep = upscaleStepOf(editor.options);"), "F-13：数字框步进取服务端下发的 upscaleDomain.step，拿不到才退回 UPSCALE_STEP");
	ok(editorCode.includes("...upscalePresets.map"), "服务端给的 preset 按钮照旧用（1.25／1.5／1.75／2 这些细档）");
	ok(editorCode.includes('patchDefault("upscale"'), "改倍率写 defaults 并即存");
	ok(/patchDefault\("upscale", preset, \{ noSnap: true \}\)/.test(editorCode), "F-13：preset 按钮走 noSnap —— 按钮印 1.25，存进去就得是 1.25（旧写法被 0.5 吸成 1.5）");
	ok(!editorCode.includes('patchDefault("upscale", preset)'), "F-13：旧的「preset 也吃吸附」写法绝迹");
	/* 需求 4：玻璃面板 + 钉右上的返回胶囊 + 右侧悬浮栏。 */
	ok(editorCode.includes('borderRadius: "16px"'), "编辑区容器圆角 16");
	ok(/backdropFilter: "blur\(/.test(editorCode) && editorCode.includes("WebkitBackdropFilter"), "玻璃感＝backdrop-filter blur（带 -webkit- 前缀）");
	ok(editorCode.includes('border: "1px solid var(--dsw-alias-border-l1)"'), "1px 边框用 token");
	ok(editorCode.includes('glassMix("bg-layer-1"'), "半透明底也是从 token 派生（编辑区一个色值都不写死）");
	ok(editorCode.includes("boxShadow:"), "面板带轻阴影");
	ok(editorCode.includes('position: "sticky"') && editorCode.includes('top: "12px"'), "返回那一行 sticky／top 12px（钉在编辑区右上）");
	ok(editorCode.includes('"← 返回列表"'), "返回按钮文案「← 返回列表」");
	ok(editorCode.includes('height: "32px"') && editorCode.includes('borderRadius: "999px"'), "32px 高的胶囊");
	ok(editorCode.includes("onClick: backToList"), "返回走 backToList（清空编辑态＋重拉条目）");
	ok(editorCode.includes('"aria-label": "回到顶部"') && editorCode.includes('"aria-label": "返回列表"'), "悬浮栏两枚按钮各有 aria-label");
	ok(editorCode.includes('"↑"') && editorCode.includes('"▦"'), "悬浮栏两枚圆形按钮的图标（↑／▦）");
	ok(editorCode.includes('top: "40vh"'), "宽容器里悬浮栏 sticky 在约 40vh");
	ok(editorCode.includes("railNarrow") && editorCode.includes('bottom: "12px"'), "窄容器（<640px）缩成右下角浮动，不压内容");
	ok(!editorCode.includes("value: editor.name"), "名字不可编辑（需求 1：编辑区标题只读）");
	ok(editorCode.includes("editorFamily"), "编辑区标题带家族徽标");

	/* 需求 7 ＋ t10 F-02/F-03/F-07/F-08：即改即存跑真代码——debounce 到点才发一次、body 形状、
	失败回滚【本窗口改过的每一处】、退出前补存失败就不退出。 */
	const scheduleCode = braceBalance("const scheduleSave = () => {", "scheduleSave");
	const persistCode = braceBalance("const persistEditor = async (options) => {", "persistEditor");
	const rollbackCode = braceBalance("const rollbackPending = () => {", "rollbackPending");
	const rememberCode = braceBalance("const rememberPending = (record) => {", "rememberPending");
	const registerCode = braceBalance("const registerUiTimeout = (timer) => {", "registerUiTimeout");
	const flushCode = braceBalance("const flushPendingSave = async (options) => {", "flushPendingSave");
	const backCode = braceBalance("const backToList = async () => {", "backToList");
	const AUTOSAVE_DEBOUNCE = Number(lines[lineWith("const AUTOSAVE_DEBOUNCE_MS =")].match(/(\d+)/)?.[1] ?? 0);
	ok(AUTOSAVE_DEBOUNCE >= 250 && AUTOSAVE_DEBOUNCE <= 300, `debounce ${AUTOSAVE_DEBOUNCE}ms 落在需求要的 250–300ms 区间`);
	/* 二采那三个常量按源码里的真值注入求值环境（F-13／F-14 要跑带步长参数的 clamp）。 */
	const upscaleConstLine = (needle) => lines[lineWith(needle)];
	const numFromConst = (needle) => Number(upscaleConstLine(needle).match(/=\s*([\d.]+)/)?.[1] ?? 0);
	const UPSCALE_MIN_V = numFromConst("const UPSCALE_MIN =");
	const UPSCALE_MAX_V = numFromConst("const UPSCALE_MAX =");
	const UPSCALE_STEP_V = numFromConst("const UPSCALE_STEP =");

	/* 待写表现在是 Map（F-02：一个窗口能攒下好几处改动）。调用方仍按老写法传一条或几条记录，
	这里折成 Map，别把旧断言的形状改掉。 */
	function pendingMap(records) {
		const map = new Map();
		for (const record of Array.isArray(records) ? records : records ? [records] : []) map.set(`${record.type}:${record.key}`, record);
		return map.size ? map : null;
	}

	function runAutosave({ editor, fail = false, pending = null } = {}) {
		const posts = [];
		const attempts = [];
		const saveStates = [];
		const timers = [];
		const cleared = [];
		const flashes = [];
		let reloads = 0;
		const editorRef = { current: editor };
		const pendingRef = { current: pendingMap(pending) };
		const uiTimers = { current: [] };
		const fakeWindow = {
			setTimeout: (run, ms) => {
				timers.push(ms);
				return timers.length;
			},
			clearTimeout: (id) => cleared.push(id),
		};
		const jsonPost = async (route, body) => {
			attempts.push({ route, body }); // 失败时 POST 不会进 posts，但发过几次得记下来
			if (fail) throw new Error(typeof fail === "string" ? fail : "boom");
			posts.push({ route, body });
			return { ok: true };
		};
		const setEditor = (updater) => {
			editorRef.current = typeof updater === "function" ? updater(editorRef.current) : updater;
		};
		const api = new Function(
			"editorRef",
			"saveTimer",
			"pendingRef",
			"uiTimers",
			"PH_RE",
			"UPSCALE_MIN",
			"UPSCALE_MAX",
			"AUTOSAVE_DEBOUNCE_MS",
			"kind",
			"jsonPost",
			"reload",
			"setEditor",
			"setSaveState",
			"flash",
			"window",
			`${registerCode}
			${rememberCode}
			${rollbackCode}
			${persistCode}
			${scheduleCode}
			${flushCode}
			${backCode}
			return { persistEditor, scheduleSave, rememberPending, flushPendingSave, backToList };`,
		)(editorRef, { current: null }, pendingRef, uiTimers, /^[A-Za-z_][A-Za-z0-9_]*$/, UPSCALE_MIN_V, UPSCALE_MAX_V, AUTOSAVE_DEBOUNCE, "image", jsonPost, () => {
			reloads += 1;
		}, setEditor, (next) => saveStates.push(next), (message, tone) => flashes.push({ message, tone }), fakeWindow);
		return {
			posts,
			attempts,
			saveStates,
			timers,
			cleared,
			flashes,
			editorRef,
			pendingRef,
			uiTimers,
			schedule: api.scheduleSave,
			persist: (options) => api.persistEditor(options),
			remember: (record) => api.rememberPending(record),
			flush: (options) => api.flushPendingSave(options),
			back: () => api.backToList(),
			reloadCount: () => reloads,
		};
	}

	const baseEditor = () => ({
		name: "alpha",
		family: "flux",
		graph: { "3": { class_type: "KSampler", inputs: { prompt: "{{prompt}}" } } },
		slots: [{ ph: "upscale", node: null, input: null }],
		defaults: { upscale: 1.5 },
		candidates: [],
		bindings: { "3|prompt": "prompt", "5|negative": "", "7|seed": "__custom" },
		customMode: {},
		options: null,
		busy: false,
	});

	const saved = runAutosave({ editor: baseEditor(), pending: { type: "default", key: "upscale", value: 1.25 } });
	await saved.persist();
	eq(saved.posts.map((post) => post.route), ["/comfyui/workflows/save"], "改一处就发一次 POST /comfyui/workflows/save（没有保存按钮也存得下去）");
	eq(Object.keys(saved.posts[0]?.body ?? {}), ["name", "kind", "graph", "bindings", "defaults"], "save 体形状恰好 { name, kind, graph, bindings, defaults }（需求 7 的契约）");
	eq(saved.posts[0]?.body?.kind, "image", "kind 就是当前页签的 kind");
	eq(saved.posts[0]?.body?.graph, baseEditor().graph, "graph 原样回传：编辑态一个字都没改它（需求 6）");
	eq(saved.posts[0]?.body?.bindings, [{ node: "3", input: "prompt", ph: "prompt" }], "bindings 形状 { node, input, ph }；空绑定与 __custom 占位不提交");
	eq(saved.posts[0]?.body?.defaults, { upscale: 1.5 }, "defaults 是真对象（JSON 文本框已经没了，也没有「不是合法 JSON」这回事）");
	eq(saved.saveStates.map((state) => state.status), ["saving", "saved"], "先「保存中」再「已保存」，状态写在顶部 chip 上");
	eq(saved.saveStates[1]?.message, "已保存", "成功就在 chip 上闪「已保存」");
	eq(saved.timers, [1500], "「已保存」1.5s 自己退，不会挂在界面上");
	eq(saved.reloadCount(), 1, "存完 reload 一次（卡片上的绑定数／二采徽标跟着这次写入变）");

	const failed = runAutosave({ editor: baseEditor(), pending: { type: "binding", key: "3|prompt", ph: "old_ph", custom: false }, fail: true });
	await failed.persist();
	eq(failed.saveStates.map((state) => state.status), ["saving", "error"], "失败也写在 chip 上（不静默）");
	ok(String(failed.saveStates[1]?.message).startsWith("保存失败："), "失败原因写在 chip 上");
	eq(failed.editorRef.current.bindings["3|prompt"], "old_ph", "失败回滚【本窗口改过的每一处】：这一处退回改前，而窗口之前已落盘的字段一律不动（t10 F-02 把「只退最后一处」修掉，不是改成整份回滚）");
	eq(failed.reloadCount(), 0, "失败不 reload（不会把旧数据当新数据显示）");

	const clearedDefault = runAutosave({ editor: { ...baseEditor(), defaults: { upscale: 2 } }, pending: { type: "default", key: "upscale", value: undefined }, fail: true });
	await clearedDefault.persist();
	ok(!("upscale" in clearedDefault.editorRef.current.defaults), "清空倍率失败 → 回到原状（原先没这个键＝删回去，而不是留个空串）");

	const illegal = runAutosave({ editor: { ...baseEditor(), bindings: { "3|prompt": "9bad!" } }, pending: { type: "binding", key: "3|prompt", ph: "prompt" } });
	await illegal.persist();
	eq(illegal.posts.length, 0, "占位符名不合法时不发 POST（服务端也会挡，别白跑一趟）");
	ok(String(illegal.saveStates.at(-1)?.message).includes("占位符名不合法"), "非法占位符名写在 chip 上");
	eq(illegal.editorRef.current.bindings["3|prompt"], "prompt", "非法那次同样回滚，不让非法值挂在界面上");

	const noGraph = runAutosave({ editor: { ...baseEditor(), graph: null }, pending: { type: "default", key: "upscale", value: 1 } });
	await noGraph.persist();
	eq(noGraph.posts.length, 0, "graph 没读到就不发 save（配置类条目不能在这编辑，当场说清楚而不是让服务端猜）");
	ok(String(noGraph.saveStates.at(-1)?.message).includes("图没读到"), "graph 缺失的原因写在 chip 上");

	const debounced = runAutosave({ editor: baseEditor() });
	debounced.schedule();
	debounced.schedule();
	eq(debounced.timers, [AUTOSAVE_DEBOUNCE, AUTOSAVE_DEBOUNCE], "连改两次只留最后一个定时器（debounce，不是每改一键各发一次）");
	eq(debounced.cleared.length, 1, "前一个定时器被清掉");
	eq(debounced.posts.length, 0, "到点之前不发请求");

	/* ---- t10 F-02：待写表按字段攒起来，失败时整窗回滚 --------------------------- */
	const mergeRun = runAutosave({ editor: baseEditor() });
	mergeRun.remember({ type: "default", key: "upscale", value: 1.5 });
	mergeRun.remember({ type: "binding", key: "5|negative", ph: "", custom: false });
	mergeRun.remember({ type: "default", key: "upscale", value: 2 }); // 同一字段第二次：基线还是第一次那个
	eq([...mergeRun.pendingRef.current.keys()], ["default:upscale", "binding:5|negative"], "F-02：一个 debounce 窗口能攒下多处改动（旧代码后一处覆盖前一处）");
	eq(mergeRun.pendingRef.current.get("default:upscale").value, 1.5, "F-02：同一字段只留【改动前】那份基线，第二次改不覆盖基线");

	const twoField = runAutosave({
		editor: { ...baseEditor(), bindings: { ...baseEditor().bindings, "3|prompt": "new_ph", "5|negative": "new_neg" }, defaults: { upscale: 2.5 } },
		pending: [
			{ type: "binding", key: "3|prompt", ph: "old_ph", custom: false },
			{ type: "binding", key: "5|negative", ph: "", custom: false }, // 改前这处是空的
			{ type: "default", key: "upscale", value: 1.5 },
		],
		fail: true,
	});
	await twoField.persist();
	eq(twoField.attempts.length, 1, "F-02：一个窗口只发一次 POST（攒改动不等于每处各发一次）");
	eq(twoField.editorRef.current.bindings["3|prompt"], "old_ph", "F-02：绑定那处退回改前（旧代码只退最后一处，这处会留在新值上）");
	ok(!("5|negative" in twoField.editorRef.current.bindings) || twoField.editorRef.current.bindings["5|negative"] === "", "F-02：改前是空绑定的那处退回空（删键＝未绑定，跟 t3 原有语义一致）");
	eq(twoField.editorRef.current.defaults.upscale, 1.5, "F-02：defaults 那处也退回改前——本窗口的改动一起回滚，界面不再跟服务端悄悄分叉");
	eq(twoField.pendingRef.current, null, "F-02：回滚完待写表清空，不给下一次留残余基线");

	const okClear = runAutosave({ editor: baseEditor(), pending: { type: "default", key: "upscale", value: 1.25 } });
	await okClear.persist();
	eq(okClear.pendingRef.current, null, "F-02：写成功后待写表也清空（旧代码留着它，下一次失败会多退一步）");
	ok(persistCode.includes("pendingRef.current = null"), "F-02：成功路径显式把回滚基线往前推");

	/* ---- t10 F-03：退出前补存，写失败就不退出 ---------------------------------- */
	const backFail = runAutosave({ editor: baseEditor(), pending: { type: "default", key: "upscale", value: 1.25 }, fail: true });
	await backFail.back();
	ok(backFail.editorRef.current !== null, "F-03：补存失败不退出编辑区（旧代码先 setEditor(null) 再 fire-and-forget，失败连个响都没有）");
	eq(backFail.flashes.map((entry) => entry.tone), ["error"], "F-03：失败在顶部 flash 留一条可见提示");
	ok(String(backFail.flashes[0]?.message).includes("改动没存上"), "F-03：提示写清「改动没存上」");
	ok(String(backFail.saveStates.at(-1)?.message).includes("改动仍留在编辑区"), "F-03：chip 说明改动还在，接着改任何一处会重试");
	ok(backFail.pendingRef.current && backFail.pendingRef.current.size === 1, "F-03：待写表不清空＝下一次改动连带这次一起重试（自愈）");
	eq(backFail.reloadCount(), 0, "F-03：失败不重拉列表（不会把旧数据当新数据画）");

	const backOk = runAutosave({ editor: baseEditor(), pending: { type: "default", key: "upscale", value: 1.25 } });
	await backOk.back();
	eq(backOk.editorRef.current, null, "F-03：写成功才退出编辑区");
	eq(backOk.posts.map((post) => post.route), ["/comfyui/workflows/save"], "F-03：退出前先把挂起改动 POST 落盘");
	eq(backOk.reloadCount(), 1, "F-03＋F-09：重拉只在 await 之后一次（旧代码 fire-and-forget ＋两次 reload，会先画一帧改动前的列表）");
	eq(backOk.pendingRef.current, null, "F-03：退出时待写表清空");

	/* ---- t10 F-07／F-08：卸载也补存 ＋ 界面定时器都登记 ------------------------- */
	ok(panelCode.includes("void persistEditor({ keepDraftOnFailure: true, reload: false, quiet: true })"), "F-07：卸载路径也补一次存（切 kind 页签／关面板不再静默丢 280ms 内的改动）");
	ok(panelCode.includes("for (const timer of uiTimers.current) window.clearTimeout(timer);"), "F-08：界面定时器统一登记、卸载时逐个清（旧代码两处 setTimeout 没人管）");
	ok(persistCode.includes("registerUiTimeout(window.setTimeout("), "F-08：「已保存」那枚 chip 的复位定时器走登记入口");
	ok(persistCode.includes("if (!opts.quiet) setSaveState(state)"), "F-07：quiet 路径不 setState——组件已经不在了");
	ok(persistCode.includes("if (!opts.quiet) setEditor("), "F-07：quiet 路径也不动 busy 态");
	eq([...panelCode.matchAll(/window\.setTimeout\(/g)].length, 3, "面板里一共三处 window.setTimeout：debounce 一处由 saveTimer 自己管，另两处界面定时器必须登记（t12 F-08b 上计数守，谁再加裸 setTimeout 立刻红）");
	eq([...panelCode.matchAll(/registerUiTimeout\(window\.setTimeout\(/g)].length, 2, "F-08b：两处界面定时器（「已保存」chip 1.5s、上传新卡高亮 1.6s）都走登记入口，卸载时逐个 clearTimeout");
	eq([...panelCode.matchAll(/saveTimer\.current = window\.setTimeout\(/g)].length, 1, "剩下那一处是 debounce 自己（它有专门的清理路径），不算漏登记");
	eq([...uploadCode.matchAll(/window\.setTimeout\(/g)].length, 1, "F-08b：上传路径里那一处新卡高亮定时器");
	eq([...uploadCode.matchAll(/registerUiTimeout\(window\.setTimeout\(/g)].length, 1, "F-08b：它也登记了 —— t10 只收了 chip 那枚，切 kind 页签时这处还会打在已卸载的组件上");

	/* ---- t10 F-04：进门就挡越界倍率（旧代码只摆 min/max，手输 99 照落库） ------- */
	const upscaleConsts = ["const UPSCALE_MIN =", "const UPSCALE_STEP =", "const UPSCALE_MAX ="].map((needle) => lines[lineWith(needle)]).join("\n");
	const clampCode = braceBalance("const clampUpscaleValue = (value, step) => {", "clampUpscaleValue");
	const clampUpscale = new Function(`${upscaleConsts}
	${clampCode}
	return clampUpscaleValue;`)();
	eq(clampUpscale(99), 4, "F-04：手输 99 → 收到上限 4（这值本来要等跑图才在 lib/workflows.js 炸开）");
	eq(clampUpscale(0), 1, "F-04：0 → 下限 1");
	eq(clampUpscale(-5), 1, "F-04：负数也收到下限");
	eq(clampUpscale(2.29), 2.5, "F-04：按步进 0.5 吸附到网格");
	eq(clampUpscale(1.24), 1, "F-04：吸附不会把值压到下限以下");
	eq(clampUpscale("3"), 3, "F-04：数字字符串照收（跟服务端 Number() 口径一致，别两头判得不一样）");
	eq(clampUpscale(""), null, "F-04：清空＝null，调用方删键＝回到图内原值");
	eq(clampUpscale("abc"), null, "F-04：非数字＝null，绝不把 NaN 发给服务端");
	eq(clampUpscale(2.5), 2.5, "F-04：区间内的正常值一个字都不改");
	ok(panelCode.includes('key === "upscale" ? clampUpscaleValue(value,'), "F-04／F-13：patchDefault 只对 upscale 这一键收口，并把步长显式交给 clamp（不再吃硬编码 0.5）");

	/* ---- t12 F-13：只有手输按步长吸附，preset 是定值 ---------------------------- */
	/* 旧行为：clampUpscaleValue 一律按硬编码 UPSCALE_STEP=0.5 吸附，连服务端下发的细档预设也被吸 ——
	   按钮印 1.25，存进去变 1.5；印 1.75 存进去变 2（四个按钮里两个存进去的数跟印的不一样）。
	   修法：手输按取值域下发的 step 吸附，preset 路径只夹 [min,max]。 */
	const stepCode = braceBalance("const upscaleStepOf = (options) => {", "upscaleStepOf");
	const normCode = braceBalance("const normalizeStoredDefaults = (defaults) => {", "normalizeStoredDefaults");
	const clampTwo = new Function(`${upscaleConsts}
	${clampCode}
	return clampUpscaleValue;`)();
	eq(clampTwo(1.25, null), 1.25, "F-13：step 传 null＝只夹区间不吸附 —— 服务端 preset 1.25 原样通过（旧代码吸成 1.5）");
	eq(clampTwo(1.75, null), 1.75, "F-13：1.75 也不再被吸成 2");
	eq(clampTwo(9, null), 4, "F-13／F-14：只夹不吸附时越界照样收到上限（F-14 装载收敛走的正是这条）");
	eq(clampTwo(0.3, null), 1, "F-14：存量 0.3 装载即收敛到下限 1");
	eq(clampTwo(1.3, 0.05), 1.3, "F-13：手输按服务端 step=0.05 吸附 —— 1.3 本就在网格上，不该被挪走");
	eq(clampTwo(1.32, 0.05), 1.3, "F-13：不在网格上的 1.32 → 最近的 0.05 网格 1.3");
	eq(clampTwo(1.3, 0.5), 1.5, "F-13：取值域没下发 step 时退回 UPSCALE_STEP=0.5，1.3 → 1.5");
	const upscaleStepOf = new Function(`${upscaleConsts}
	${stepCode}
	return upscaleStepOf;`)();
	eq(upscaleStepOf(null), 0.5, "F-13：服务端还没下发取值域 → 退回 UPSCALE_STEP");
	eq(upscaleStepOf({}), 0.5, "F-13：options 里没 upscale 这一项 → 退回 UPSCALE_STEP");
	eq(upscaleStepOf({ upscale: { step: 0.05 } }), 0.05, "F-13：服务端下发 step=0.05 原样采纳（与 lib/workflows.js 的 PARAM_OPTIONS 同一口径）");
	eq(upscaleStepOf({ upscale: { step: 0 } }), 0.5, "F-13：step 为 0 退回兜底 —— 0 会让除法炸出 Infinity");
	eq(upscaleStepOf({ upscale: { step: "0.1" } }), 0.5, "F-13：字符串 step 不认，宁可退回兜底也别两头口径不一致");
	const patchCode = braceBalance("const patchDefault = (key, value, options) => {", "patchDefault");
	const mkPatch = (editor) => {
		let state = editor;
		const remembered = [];
		const patch = new Function("rememberPending", "setEditor", "scheduleSave", "editor", `${upscaleConsts}
	${clampCode}
	${stepCode}
	${patchCode}
	return patchDefault;`)(
			(record) => remembered.push(record),
			(updater) => { state = typeof updater === "function" ? updater(state) : updater; },
			() => {},
			state,
		);
		return { patch, get: () => state, remembered };
	};
	for (const preset of [1, 1.25, 1.5, 1.75, 2, 3, 4]) {
		const run = mkPatch({ ...baseEditor(), options: { upscale: { min: 1, max: 4, step: 0.05, presets: [1.25, 1.5, 1.75, 2] } } });
		run.patch("upscale", preset, { noSnap: true });
		eq(run.get().defaults.upscale, preset, `F-13：preset 按钮 round-trip —— 按钮印 ${preset}，写进 defaults 的也是 ${preset}（旧代码把 1.25／1.75 吸成 1.5／2）`);
	}
	const manualFine = mkPatch({ ...baseEditor(), options: { upscale: { step: 0.05 } } });
	manualFine.patch("upscale", 1.3);
	eq(manualFine.get().defaults.upscale, 1.3, "F-13：手输 1.3 在 step=0.05 下原样留下（旧代码按硬编码 0.5 吸成 1.5，把用户要的微调吃掉了）");
	eq(manualFine.remembered.length, 1, "F-02：patchDefault 仍把改动记进 pending 表（F-13 没绕过即改即存这条链）");
	const manualFallback = mkPatch({ ...baseEditor(), options: null });
	manualFallback.patch("upscale", 1.3);
	eq(manualFallback.get().defaults.upscale, 1.5, "F-13：取值域缺失时手输仍按兜底 step 0.5 吸附 ⇒ 1.3 → 1.5");
	const manualOver = mkPatch({ ...baseEditor(), options: { upscale: { step: 0.05 } } });
	manualOver.patch("upscale", 99);
	eq(manualOver.get().defaults.upscale, 4, "F-04：F-13 放开的是吸附，不是上下限 —— 手输 99 仍夹到 4");

	/* ---- t12 F-14：存量越界值装载即自愈，别让人永久卡在编辑区 ------------------- */
	/* 整份草稿回送 ＋ t10 的服务端门 ⇒ 条目里若已存着越界 upscale（t3–t9 期间存的，或 cordis.patch.yml
	   迁来的 defaults 从不校验这个键），之后改任何一处都 400，而 F-03 又拒绝退出编辑区 —— 死循环。 */
	const normalizeStored = new Function(`${upscaleConsts}
	${clampCode}
	${normCode}
	return normalizeStoredDefaults;`)();
	eq(normalizeStored({ upscale: 9 }).upscale, 4, "F-14：存量 9 进编辑区就收敛到 4");
	eq(normalizeStored({ upscale: 0.3 }).upscale, 1, "F-14：存量 0.3 收敛到 1");
	eq(normalizeStored({ upscale: 1.25 }).upscale, 1.25, "F-14：合法预设值原样保留 —— 收敛只夹区间不吸附（与 F-13 同一口径）");
	eq(normalizeStored({ upscale: 4 }).upscale, 4, "F-14：正好在上限的值不动");
	eq(normalizeStored({ upscale: 1 }).upscale, 1, "F-14：正好在下限的值不动");
	eq("upscale" in normalizeStored({ upscale: "读不出" }), false, "F-14：读不出数的 upscale 直接删键＝回到图内原值（留着它每次 POST 都被 400 挡死）");
	eq(normalizeStored({ steps: 25, upscale: 9 }), { steps: 25, upscale: 4 }, "F-14：别的 defaults 键一个不动（steps 的合法域由节点定，不归这里管）");
	eq(normalizeStored(null), {}, "F-14：没有 defaults 就是空对象");
	eq(normalizeStored([1, 2]), {}, "F-14：数组不是合法 defaults ⇒ 空对象（服务端那把门对同样的形状也给 400）");
	const sharedDefaults = { upscale: 9 };
	normalizeStored(sharedDefaults);
	eq(sharedDefaults.upscale, 9, "F-14：不改调用方传进来的那份对象 —— entry.defaults 是列表里的共享数据，就地改会把旧值从列表里抹掉");
	/* 锚点只钉到 defaults 这半截（不带 `}) => {`）：0.6.0 C3（需求⑦）给 openEditor 的入参加了
	settingsRaw／settingsEffective／source 三个字段，签名以后还可能再长。这里验的是「装载路径就收敛」
	这条行为，钉签名尾巴毫无信息量，钉前缀就够——以后加字段不用再搬这一行（vet-server 在 t12 建议）。 */
	const openEditorCode = braceBalance("const openEditor = async ({ name, family, graph, slots, bindings, defaults", "openEditor");
	ok(openEditorCode.includes("const storedDefaults = normalizeStoredDefaults(defaults);"), "F-14：装载路径就收敛，不是等 POST 前才补 —— 界面上看到的就该是要存的");
	ok(openEditorCode.includes("defaults: storedDefaults,"), "F-14：编辑态里的 defaults 已经是收敛过的");
	ok(openEditorCode.includes("二采倍率原来是"), "F-14：收敛不是静默的 —— flash 点名「二采倍率」，把原值和收敛后的值都写出来");
	ok(openEditorCode.includes("接着改任何一处就会存上"), "F-14：文案给出下一步：下一次写入就自愈");
	ok(persistCode.includes("二采倍率（defaults.upscale）"), "F-14：真被服务端挡时 chip 点名「二采倍率」，不是糊一句英文原文给用户");
	ok(persistCode.includes(String.raw`/defaults\.upscale/`), "F-14：chip 靠服务端错误里的 defaults.upscale 认键（与 lib/routes/workflows.js 的文案模板同源）");
	ok(persistCode.includes("${failText(error)}（改动仍留在编辑区"), "F-03＋F-14：退出补存失败时，点名键的文案后面仍带「改动仍留在编辑区」");
	const healed = runAutosave({ editor: { ...baseEditor(), defaults: normalizeStored({ upscale: 9 }) }, pending: { type: "default", key: "upscale", value: 4 } });
	await healed.persist();
	eq(healed.posts[0]?.body?.defaults?.upscale, 4, "F-14：越界条目经装载收敛后改一处就能存上 —— POST 体里 upscale=4，服务端那把门不会挡");
	eq(healed.saveStates.at(-1)?.status, "saved", "F-14：这次写入真的成功，人不再永久卡在编辑区");
	const stuck = runAutosave({ editor: { ...baseEditor(), defaults: { upscale: 9 } }, pending: { type: "default", key: "steps", value: 30 }, fail: "defaults.upscale must be a number 1–4 (got 9)" });
	await stuck.back();
	ok(stuck.flashes[0]?.message.includes("改动没存上"), "F-03：万一还有别的越界来源，backToList 照样不静默退出编辑区");
	ok(String(stuck.saveStates.at(-1)?.message).includes("二采倍率"), "F-14：chip 上写明是「二采倍率」这一键，用户知道去哪儿改");

	/* ---- t14 F-17：手输小数的判定抽成纯函数，打字期间一个字符都不吃 -------------- */
	/* 旧实现（对着它跑下面这些会全红）：受控 number 框每键 parse —— 按下「.」那一下 DOM 回报
	   value="" ⇒ patchDefault("upscale", undefined) 当场删键还排一次保存；再敲「5」就是 5 ⇒ 夹到 4。
	   用户想输 2.5，落库 4。现在打字期间只更新本地文本，失焦／回车才交 resolveUpscaleText 判定。 */
	const upscaleTextCode = lines[lineWith("const upscaleTextOf =")].trim();
	const resolveCode = braceBalance("const resolveUpscaleText = (text, current, step, badInput) => {", "resolveUpscaleText");
	const resolveUpscale = new Function(`${upscaleConsts}
	${clampCode}
	${upscaleTextCode}
	${resolveCode}
	return { resolveUpscaleText, upscaleTextOf };`)();
	eq(resolveUpscale.resolveUpscaleText("2.", 2.5, 0.05, false).commit, false, "F-17：「2.」是还没输完的中间态 ⇒ 不提交（旧代码这一下就把 defaults.upscale 删了）");
	eq(resolveUpscale.resolveUpscaleText("2.", 2.5, 0.05, false).reason, "partial", "F-17：中间态标 partial，跟乱码分开（回填方式不同）");
	eq(resolveUpscale.resolveUpscaleText("2.5", 1.5, 0.05, false).commit, true, "F-17：输完的「2.5」提交 —— 这个数旧实现死活输不进去");
	eq(resolveUpscale.resolveUpscaleText("2.5", 1.5, 0.05, false).value, 2.5, "F-17：落库就是 2.5，不会被吃成 4");
	eq(resolveUpscale.resolveUpscaleText("", 2.5, 0.05, false).commit, false, "F-17：空框 ⇒ 直接 return，不删键、不排保存（需求给的最低限之一）");
	eq(resolveUpscale.resolveUpscaleText("", 2.5, 0.05, false).reason, "empty", "F-17：空态与中间态也分得开");
	eq(resolveUpscale.resolveUpscaleText("7", 2.5, 0.05, true).commit, false, "F-17：validity.badInput ⇒ 同样 return（最低限之二）");
	eq(resolveUpscale.resolveUpscaleText("7", 2.5, 0.05, true).reason, "badInput", "F-17：badInput 优先级最高 —— type=number 里塞了乱码时 DOM 的 value 是空串，只有这个位能分辨");
	eq(resolveUpscale.resolveUpscaleText("9", 2, 0.05, false).value, 4, "F-17／F-04：越界照样夹到 4，这道门不因改交互而松");
	eq(resolveUpscale.resolveUpscaleText("abc", 2.5, 0.05, false).commit, false, "F-17：乱码不动当前值");
	eq(resolveUpscale.resolveUpscaleText("abc", 2.5, 0.05, false).text, "2.5", "F-17：乱码时框里回填成已存值，不是留个空框骗人");
	eq(resolveUpscale.resolveUpscaleText("1.75", 1.5, null, false).value, 1.75, "F-17／F-13：step 传 null＝只夹区间不吸附 —— t12 的 noSnap 口径没被写回硬编码");
	eq(resolveUpscale.resolveUpscaleText("1.6", 1.5, 0.5, false).reason, "unchanged", "F-17：吸附后与已存值相等 ⇒ 不排一次没用的保存");
	eq(resolveUpscale.resolveUpscaleText("3", undefined, 0.05, false).commit, true, "F-17：原本没有这个键时，第一次输值照样提交");
	eq(resolveUpscale.upscaleTextOf(undefined), "", "F-17：没有这个键 ⇒ 框里是空串，不是 \"undefined\"");
	eq(resolveUpscale.upscaleTextOf(null), "", "F-17：null 也按空处理");
	eq(resolveUpscale.upscaleTextOf(2.5), "2.5", "F-17：已存值原样进框");
	ok(editorCode.includes("value: upscaleText,"), "F-17：数字框显示本地文本，不再每键回读 defaults");
	ok(!editorCode.includes("value: editor.defaults && editor.defaults.upscale"), "F-17：旧的受控数字框写法已从源码消失");
	ok(editorCode.includes("onChange: (event) => setUpscaleText(event.target.value)"), "F-17：打字期间只动本地文本 —— 与本文件 multiple(:2194)/count(:2237) 同一范式");
	ok(!editorCode.includes('patchDefault("upscale", event.target.value'), "F-17：onChange 里不再 parse、不再每键写 defaults");
	ok(editorCode.includes("onBlur: (event) => commitUpscale(event.target.value, upscaleBadInput(event.target))"), "F-17：失焦才提交，并把 badInput 一起交出去");
	ok(editorCode.includes('event.key === "Enter"') && editorCode.includes("commitUpscale(event.target.value"), "F-17：回车即提交，纯键盘不用先 Tab 出框才生效");
	ok(editorCode.includes('event.key === "Escape"') && editorCode.includes("setUpscaleText(upscaleTextOf(upscaleStored))"), "F-17：Esc 丢掉正在打的字、回到已存值（跟本文件既有输入框的取消语义一致）");
	ok(panelCode.includes('const [upscaleText, setUpscaleText] = useState("");'), "F-17：本地文本是组件 state（与 CountRow 的 local 同构）");
	ok(panelCode.includes("setUpscaleText(upscaleTextOf(upscaleStored));") && panelCode.includes("}, [upscaleStored]);"), "F-17：本地文本随已存值同步；依赖取原始值而不是 editor 对象 —— 否则打字中途换个对象就把用户正在输的字符重置了");
	ok(panelCode.includes("if (!result.commit) return;"), "F-17：提交闸门只有一处：判定说不提交就什么都不动");
	ok(editorCode.includes('patchDefault("upscale", result.value)'), "F-17：提交仍走 patchDefault ⇒ 即改即存 + pending 回滚表那条链没被绕开");
	eq([...editorCode.matchAll(/patchDefault\("upscale", undefined\)/g)].length, 1, "F-17：删键只剩一处明确动作（「清除」按钮）；旧代码是每键顺带删，现在空框不再删");
	ok(editorCode.includes("disabled: upscaleStored === undefined"), "F-17：本来就没有倍率时「清除」禁用，不摆无效动作");
	ok(/onBlur: commitMult,/.test(source) && /onBlur: commit,/.test(source), "F-17：本文件既有的「本地文本 + onBlur 提交」两处范式还在 —— 新框是照它抄的，不是自造一套");
	/* t16：判定层修好了不等于手输能输 —— t14 只改了交互与判定，元素仍是 type="number"，
	   而 number 的 value getter 对「2.」这种非法中间态回报空串：受控 value 一渲染就把用户刚敲的
	   字吞掉，接着敲 5 得到 "5" → 提交夹成 4。所以这组钉的是【元素本身】，对着 t14 的实现必红。
	   浏览器对 number 中间态的 value="" 行为不在 node 里模拟（同 F-20 的边界），把「文本框留住文本」
	   这一步转成对 type／inputMode／pattern 与 onChange 的接线断言。 */
	const sliceInputElement = (haystack, at) => {
		const start = haystack.lastIndexOf('h("input", {', at);
		if (start < 0) return "";
		const marker = 'h("input", ';
		let depth = 0;
		for (let i = start + marker.length; i < haystack.length; i += 1) {
			if (haystack[i] === "{") depth += 1;
			else if (haystack[i] === "}") {
				depth -= 1;
				if (depth === 0) return haystack.slice(start, i + 1);
			}
		}
		return "";
	};
	const upscaleInputCode = sliceInputElement(editorCode, editorCode.indexOf("value: upscaleText,"));
	ok(upscaleInputCode.length > 40, "t16：切到的确实是倍率那个 input —— 空切片会让下面整组假绿，所以先钉非空");
	ok(!upscaleInputCode.includes('type: "number"'), "t16：倍率框不再是 number —— number 在「2.」中间态回报空串，字在进判定前就被 DOM 吞了（这条对着 t14 的实现必红）");
	ok(upscaleInputCode.includes('type: "text"'), "t16：改成文本框，「2.」是合法文本、本地文本不被清空");
	ok(upscaleInputCode.includes('inputMode: "decimal"'), "t16：inputMode=decimal —— 换成文本框后移动端仍出小数键盘");
	ok(upscaleInputCode.includes('pattern: "[0-9]*[.,]?[0-9]*"'), "t16：pattern 放行中间态与逗号（表单校验不会反过来把合法输入判死）");
	ok(upscaleInputCode.includes("value: upscaleText,") && upscaleInputCode.includes("onChange: (event) => setUpscaleText(event.target.value)") && upscaleInputCode.includes("onBlur:"), "t16：受控值、只写本地文本的 onChange、失焦提交，三样在同一个元素上 —— 换 type 没把 t14 的范式拆散");
	ok(upscaleInputCode.includes("upscaleBadInput(event.target)"), "t16：type=text 下 badInput 不触发，这条接线留着是防御（哪天换回 number 仍在）");
	eq([...editorCode.matchAll(/type:\s*"number"/g)].length, 0, "t16：编辑区里 type:number 绝迹（原本只有倍率框这一处）");
	ok([...source.matchAll(/type: "number"/g)].length >= 2, "t16：只改倍率框 —— GeneralPanel 与 CountRow 的 number 输入框照旧，没被顺手换掉");
	eq(resolveUpscale.resolveUpscaleText("2,", 2.5, 0.05, false).reason, "partial", "t16：逗号当小数点 ⇒「2,」跟「2.」一样是中间态，不会被判乱码而回填文本（否则同一个洞从点号搬到逗号）");
	eq(resolveUpscale.resolveUpscaleText("2,5", 1.5, 0.05, false).value, 2.5, "t16：逗号提交 2.5 —— 明写的选择（接受或明确拒绝，二选一），pattern 与判定口径一致");

	/* ---- t10 F-05：卡片与抽屉键盘可达（同文件资产卡早就有，卡片不该反而不如它） -- */
	ok(cardCode.includes('role: "button"') && cardCode.includes("tabIndex: 0"), "F-05：卡片带 role=button ＋ tabIndex:0，Tab 能停在卡上（旧代码是裸 div）");
	ok(cardCode.includes('"aria-expanded"'), "F-05：卡面带 aria-expanded，读屏报得出展开／折叠");
	ok(cardCode.includes('event.key === "Enter"') && cardCode.includes('event.key === " "') && cardCode.includes("toggleDrawer(entry)"), "F-05：Enter／Space 展开或收起抽屉");
	ok(cardCode.includes("cardRefs.current.set(entry.name, node)"), "F-05：卡片 ref 登记进 cardRefs，收起时焦点送回这张卡");
	ok(cardCode.includes("onDragStart:") && cardCode.includes("onKeyDown:"), "F-05：加了键盘没拆拖拽，两条路都在");
	ok(panelCode.includes("const toggleDrawer = (entry) =>") && panelCode.includes("const closeDrawer = (entry) =>"), "F-05：开／收只走这一对函数，焦点去向只有一处定义");
	ok(drawerCode.includes('role: "group"') && drawerCode.includes('"aria-label"'), "F-05：抽屉是一段可命名区域");
	ok(drawerCode.includes('event.key === "Escape"') && drawerCode.includes("closeDrawer(entry)"), "F-05：Escape 关抽屉并把焦点送回来源卡片");
	ok(panelCode.includes("drawerActionRef.current"), "F-05：抽屉展开后焦点进第一个动作（编辑），不用从列表头再 Tab 一遍");
	/* t18（需求 2 回归）：t10 F-05 为键盘补的「前移／后移」两枚按钮撤掉了 —— 需求 2 写明重排只有
	   拖拽一条路，任何排序按钮都不许出现。原来 :838-:840 那三条是【存在性】断言，现在按需求翻成
	   【绝迹】断言（按钮 + 只为它们服务的 pos 与 visible[pos±1]）；键盘展开／收起（上面那五条）不动，
	   拖拽落子的 POST 体由 §C2（commitOrder 切片 + 求值用例）继续钉住。代价如实写在这里：本轮之后
	   没有键盘重排路径，补键盘拖拽（或别的等价物）要单开一轮，不在本轮 scope 里。 */
	ok(!drawerCode.includes("const pos = visible.findIndex"), "t18：抽屉里的 pos（只为排序按钮服务）绝迹");
	ok(!drawerCode.includes('"前移"') && !drawerCode.includes('"后移"'), "t18：抽屉里没有任何排序按钮 —— 需求 2 只许拖拽重排");
	ok(!/visible\[pos (?:-|\+) 1\]\.name/.test(drawerCode), "t18：抽屉里不再有 visible[pos±1] 这种排序调用");
	ok(!/commitOrder\(entry\.name,/.test(drawerCode) && commitOrderCode.includes("visible.map((entry) => entry.name)"), "t18：commitOrder 只剩拖拽一个调用方（抽屉不再调它），落库那条路本身照旧");
	/* 0.4.x t6：卡面图（cards/*.webp）自带一圈玻璃边缘 ⇒ 容器静息态什么都不加（不加 border / ring /
	   1px 内描边，也不叠静息阴影），否则用户看到的就是内外两道框。只有展开 / 高亮才画 inset 品牌环。
	   t18 那对「静息 1px 分隔线 + if/else 互斥」的钉子按 t6 改写。
	   0.5.0 t3（需求③真机反馈「鼠标悬停到工作流卡片上多出一圈外框」）：t6 当年放行的「只有 lift（拖起）
	   那一态才给投影」正是那圈外框的来源 —— `0 6px 18px rgba(0,0,0,0.28)` 在深色托盘底上渲染成一圈外扩的
	   灰边。现在悬停只位移 + 提亮，一圈都不画；原来钉这条的两半按 t3 改写（静息与悬停外轮廓必须一致）。 */
	ok(!cardCode.includes('border: "1px solid var(--dsw-alias-border-l1)"'), "t18：卡片容器 border 撤掉（border-box + 图片 inset:0 会压出内外两道边）");
	ok(!cardCode.includes("inset 0 0 0 1px"), "t6：静息态不含 inset 0 0 0 1px —— 卡面图自带玻璃边缘，容器不得再加任何 1px 内描边");
	ok(cardCode.includes('inset 0 0 0 2px var(--dsw-alias-brand-primary)'), "t6：展开 / 高亮仍画 2px 品牌环（画在内侧，不是外圈）");
	ok(!/shadows\.push\("0 0 0 2px/.test(cardCode), "t18：外侧 ring 绝迹（它会在卡面图之外再套一圈，外轮廓就成了两道）");
	ok(!/else[\s\S]{0,90}inset 0 0 0 1px/.test(cardCode) && /if \(opened \|\| highlight === entry\.name\)\s*shadows\.push\("inset 0 0 0 2px/.test(cardCode), "t6：品牌环只在 opened/高亮这一支加，没有 else 补 1px 分隔线（静息态一圈都不画）");
	ok(!cardCode.includes("0 1px 3px rgba(0,0,0,0.14)") && !cardCode.includes("0 6px 18px rgba(0,0,0,0.28)"), "t6+t3：静息态与悬停态都不叠落影 —— 阴影里既没有静息那层，也没有当年那圈 hover 落影");
	ok(!/lift\(entry\.name\)\)\s*shadows\.push/.test(cardCode), "t3：shadows 里没有任何由 lift（悬停／拖起）触发的条目（状态环只认 opened／高亮／拖放落点）");
	ok(/filter: lift\(entry\.name\) \? "brightness\(1\./.test(cardCode) && cardCode.includes('background: lift(entry.name) ? "var(--dsw-alias-bg-layer-2)"'), "t3：悬停反馈改提亮（容器底色 + 卡面图 filter），一圈都不画");
	ok(/transform: `translateY\(\$\{lift\(entry\.name\) \? -2 : 0\}px\)/.test(cardCode), "t3：悬停仍有位移反馈 translateY(-2px)（去掉那圈之后不能连反馈都没了）");
	ok(cardCode.includes('inset: 0, borderRadius: "inherit"'), "t18：卡面图圆角继承容器，边缘对齐不留缝（图片仍 position:absolute + inset:0）");

	/* ---- t10 F-06：窄档浮动栏锚在面板里，不是锚在视口上 ------------------------ */
	ok(editorCode.includes('position: "sticky", bottom: "12px"'), "F-06：窄档那枚栏改成 sticky ＋ bottom 12px，锚在编辑外壳内");
	ok(editorCode.includes('flexWrap: railNarrow ? "wrap" : "nowrap"'), "F-06：窄档下外壳换行，栏落在自己那一行，不压内容");
	ok(editorCode.includes('flex: railNarrow ? "1 1 100%" : "1 1 auto"'), "F-06：窄档下主列占整行，栏不跟它抢宽度");
	ok(!editorCode.includes('position: "fixed"'), "F-06：编辑区没有 fixed：面板折窄时栏不会浮到 composer 一带，也随编辑区一起卸载");
	ok(editorCode.includes('position: "relative"'), "F-06：编辑外壳是定位上下文（栏以后就算改成 absolute 也出不去）");

	/* ---- D) ComfySettings 的 zh 状态机（整表替换语义） ------------------------- */
	const settingsCode = sliceBetween("const [tab, setTab] = useState(\"general\");", "const changePosition = (value) => {");
	ok(/const \[zhMap, setZhMap\] = useState\(\{\}\);/.test(settingsCode), "ComfySettings 用 zhMap 状态承载条目级勾选态");
	ok(/const zhMapRef = useRef\(\{\}\);/.test(settingsCode), "另有 zhMapRef：连点两次都基于当前整表，不会互相冲掉");
	ok(/const \[zhStatus, setZhStatus\] = useState\(""\);/.test(settingsCode), "zhStatus 独立于全局 status（保存反馈只影响勾选行）");
	const envelopeCode = stripComments(braceBalance("const applyZhEnvelope = (effective) => {", "applyZhEnvelope"));
	ok(envelopeCode.includes("effective.passthroughZh") && !/[A-Za-z]PassthroughZh/.test(envelopeCode), "applyZhEnvelope 只认 effective.passthroughZh，不读 legacy 键");
	ok(envelopeCode.includes('Array.isArray(raw)'), "信封里的非法形状（数组/标量）被挡掉，不污染勾选态");
	ok(envelopeCode.includes('typeof raw[name] === "boolean"'), "只接受布尔行（脏值不进 state）");
	const saveZhCode = stripComments(braceBalance("const saveZhEntry = (name, next) => {", "saveZhEntry"));
	ok(saveZhCode.includes("zhMapRef.current") && saveZhCode.includes("..."), "saveZhEntry 以当前整表为基底（不是单键 patch）");
	ok(saveZhCode.includes("next === true"), "取消勾选写显式 false 行（删行会退回服务端 legacy kind 层＝又变开）");
	ok(saveZhCode.includes('save({ passthroughZh: map })'), "POST 载荷就是 { passthroughZh: 完整 map }");

	function makeHooks() {
		const slots = [];
		let cursor = 0;
		const effects = [];
		return {
			effects,
			React: {
				useState: (initial) => {
					const index = cursor;
					cursor += 1;
					if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
					return [slots[index], (next) => {
						slots[index] = typeof next === "function" ? next(slots[index]) : next;
					}];
				},
				useRef: (initial) => {
					const index = cursor;
					cursor += 1;
					if (!(index in slots)) slots[index] = { current: initial };
					return slots[index];
				},
				useEffect: (run) => effects.push(run),
			},
			render: () => {
				cursor = 0;
			},
			slots,
		};
	}

	function runSettings({ initialZh = {}, postHandler }) {
		const posts = [];
		const fakeFetch = async (url, init) => {
			const method = (init && init.method) || "GET";
			if (url === "/comfyui/settings" && method === "GET") {
				return { ok: true, status: 200, json: async () => ({ effective: initialZh === undefined ? {} : { passthroughZh: { ...initialZh } }, source: "storage" }) };
			}
			if (url === "/comfyui/settings" && method === "POST") {
				const body = JSON.parse(init.body);
				posts.push(body);
				// 照 lib/settings.js applyPatch：整表替换，false 行保留
				return postHandler
					? postHandler(body)
					: { ok: true, status: 200, json: async () => ({ effective: { passthroughZh: body.passthroughZh }, source: "storage" }) };
			}
			return { ok: false, status: 404, json: async () => ({}) };
		};
		const env = makeHooks();
		const windowObj = { fetch: fakeFetch, localStorage: { getItem: () => null, setItem: () => {} } };
		const render = () => {
			env.render();
			const factory = new Function(
				"React",
				"window",
				"document",
				"h",
				"sectionStyle",
				"labelStyle",
				"buttonStyle",
				`const { useEffect, useRef, useState } = React;
				${settingsCode}
				return { get zhMap() { return zhMap; }, get zhStatus() { return zhStatus; }, saveZhEntry, zhMapRef };`,
			);
			return factory(
				env.React,
				windowObj,
				{ addEventListener: () => {}, removeEventListener: () => {} },
				(tag, props, ...children) => ({ tag, props, children }),
				{},
				{},
				{},
			);
		};
		return { render, effects: env.effects, posts };
	}

	const settle = async () => {
		for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setImmediate(resolve));
	};

	{
		const { render, effects, posts } = runSettings({ initialZh: { alpha: true, beta: false } });
		let view = render();
		effects.forEach((run) => run());
		await settle();
		view = render();
		eq(view.zhMap, { alpha: true, beta: false }, "GET 信封的 effective.passthroughZh 整表填进 zhMap（已有 false 行照实显示）");

		view.saveZhEntry("gamma", true);
		await settle();
		view = render();
		eq(Object.keys(posts[0] ?? {}), ["passthroughZh"], "勾选只发 { passthroughZh }（走既有 settings POST 通道）");
		eq(posts[0]?.passthroughZh, { alpha: true, beta: false, gamma: true }, "POST 是整表替换：其它条目行原样保留，只加这一行");
		eq(view.zhMap, { alpha: true, beta: false, gamma: true }, "勾选后 zhMap 里有 gamma=true（勾选框停在勾上）");
		eq(view.zhStatus, "saved", "保存成功 → zhStatus=saved（面板显示「已保存 ✓」）");

		view = render();
		view.saveZhEntry("alpha", false);
		await settle();
		view = render();
		eq(posts[1]?.passthroughZh, { alpha: false, beta: false, gamma: true }, "取消勾选写显式 false 行（不是把行删掉）");
		eq(view.zhMap.gamma, true, "改一个条目不影响其它条目的勾选态");
	}

	{
		/* 连点两个条目：两次 POST 都发，第二次基于第一次的乐观结果 */
		const { render, effects, posts } = runSettings({ initialZh: {} });
		let view = render();
		effects.forEach((run) => run());
		await settle();
		view = render();
		view.saveZhEntry("a", true);
		view.saveZhEntry("b", true);
		await settle();
		view = render();
		eq(posts.length, 2, "连点两个条目 → 两次 POST（第二次的改动不会被吞）");
		eq(posts[1]?.passthroughZh, { a: true, b: true }, "第二次 POST 带着前两行（zhMapRef 乐观写，不互相覆盖）");
		eq(view.zhMap, { a: true, b: true }, "连点后本地勾选态两行都在");
	}

	{
		/* POST 失败 → 回滚 + 失败提示 */
		const { render, effects } = runSettings({
			initialZh: { alpha: true },
			postHandler: () => ({ ok: false, status: 500, json: async () => ({}) }),
		});
		let view = render();
		effects.forEach((run) => run());
		await settle();
		view = render();
		view.saveZhEntry("alpha", false);
		await settle();
		view = render();
		eq(view.zhMap, { alpha: true }, "POST 失败 → 本地 zhMap 回滚，勾选框不停在错误状态");
		eq(view.zhStatus, "error", "POST 失败 → zhStatus=error（「保存失败，稍后重试」）");
	}

	{
		/* 老服务端没有 passthroughZh → 全关而不是崩 */
		const { render, effects } = runSettings({ initialZh: undefined });
		let view = render();
		effects.forEach((run) => run());
		await settle();
		view = render();
		eq(view.zhMap, {}, "信封里没有 effective.passthroughZh → zhMap 保持 {}（全关，不报错）");
	}

	console.log(`panel_zh_order_fixture: ${passed} passed, ${failures.length} failed`);
	for (const failure of failures) console.error(`FAIL: ${failure}`);
	if (failures.length > 0) process.exit(1);
	console.log(`ALL PASS — ${passed} checks, client/index.js 玻璃卡片列表（卡图/拖拽排序/抽屉/无输入框上传）＋编辑区重构（置顶已绑定/二采、去 JSON、即改即存、固定返回＋悬浮栏）＋条目级中文透传`);
})();
