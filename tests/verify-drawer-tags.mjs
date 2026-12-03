#!/usr/bin/env node
/* verify-drawer-tags.mjs —— 0.8.6 t4（用户 0.8.6 需求①）：标签编辑器＝【视口级 fixed 浮层】
	用户原话：「当前工作流卡片处于第二行时，编辑 tag 会被边缘遮挡」。

	被钉的模型：
	  · 旧形态＝抽屉操作区正下方那条 absolute 覆盖层（top:DRAWER_ROW_H ＋ left/right:0）。它挂在卡片 wrapper 里，
		卡片 wrapper 有 transform ⇒ 定位后代被 transform 接管，一律出不去网格那层 overflow:hidden；卡片排在第二行
		（网格最底那一行）时编辑行从卡片下沿继续往下长，越过网格底边就被裁掉。所以这次跟 0.6.5 T15 的技能面板一样：
		编辑器整块搬出抽屉，挂在网格【之外】（renderSkillPanel() 之后），样式来自模块级 tagEditorStyleOf
		⇒ position:fixed ＋ 视口坐标 ⇒ 与卡片 transform、网格 overflow 彻底无关，第二行卡片也能完整显示。
	  · 落位算术是纯函数 tagEditorRectOf(anchorRect, viewport, panelSize) → { left, top, width, height, flipped }：
		left 跟锚点按钮对齐（按 window.innerWidth 收进，左右各留 8px）；默认挂在按钮下沿 + 6px；
		底部装不下就整块上翻到按钮上方（仍留那条 6px 缝 ⇒ 不覆盖锚点），两向都够时优先向下；
		视口矮到连「锚点＋浮层」都塞不下的退化态：高度先夹进可用高、按哪侧余量大定侧、再把 top 夹进
		[pad, vh-pad-height] ⇒ 先保底部不越界（退化态允许与锚点轻微重叠，可保证不重叠的条件是
		anchorH + 2h + 2gap + 2pad ≤ vh；本套件在 vh ≥ 160 的可行带里逐格钉不重叠）。
	  · 数据契约一字未改：chips 每改一枚仍立刻 POST /comfyui/workflows/meta（body 只有 name/tags），
		上限仍 TAG_MAX=8 枚（addTag 里挡），失败仍回滚到改动前那组 tags 并 flash「标签保存失败：…」；
		busy／回滚都不重算落位（rect 一路带过去），浮层不会在保存那一瞬跳走。
	  · 关闭沿用 0.6.5 那四条（Escape／点浮层与按钮之外／scroll(capture)／resize），四个 add 与四个 remove 一一对应；
		effect 依赖用条目名 tagEditKey 而不是整个 tagEdit ⇒ 输入框逐键 setTagEdit 不会把订阅拆建（无泄漏）。
	  · 0.8.7 BUG②（真机 m00104/m00105）：搬出网格之后落位高仍是 tagEditorRectOf 的缺省期望高 TAG_PANEL_H=44，
		而这一格真实内容（chips 一行＋上下 8px padding＋200px 宽输入框＋「上限」/「保存中…」提示）自然高约
		76–84px ⇒ maxHeight=44 ＋ overflowY:auto 在浮层内部长出一条滚动条、把输入框切掉半截。现在的形态：
		WorkflowPanel 里一条【无条件顶层】useLayoutEffect 在挂载/内容变化时（paint 前 ⇒ 不闪）现量
		tagPanelRef 的 scrollHeight，补回边框（scrollHeight 不含 border，而面板是 border-box）后作为
		panelSize.height 喂回【同一个】tagEditorRectOf 重算 rect ⇒ 首行下挂／末行上翻／8px 边距／矮视口夹到
		vh-2*pad 这套语义与 overflowY:auto 兜底一字不变，maxHeight 随之等于真实内容高 ⇒ 正常视口里不再有滚动条。
		为此 tagEdit 一路携带 anchor：openTags 存标签按钮的 getBoundingClientRect()，writeTags 三个分支原样带过。
		§6 钉这套算术＋样式，§7 钉源码形状与 anchor 通道（含 effect 收敛模型：两轮停住，不会自激成无限循环）。

	证据级别：离线源码切片 ＋ 把纯函数与标签读写函数喂进 new Function 真跑（首行／末行／矮视口／退化态 ＋
	147 格 containment 扫描 ＋ 上限 8 与失败回滚的调用序列 ＋ 0.8.7 的内容高换算与 effect 收敛模型）＋ DOM 形状与挂载点钉。
	不读 store/、不起子进程、不写盘、不联网、不开浏览器。
*/
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = fs.readFileSync(path.join(ROOT, "client", "index.js"), "utf8");
const LINES = SRC.split(/\r?\n/);

let passed = 0;
const fails = [];
const ok = (cond, msg) => {
	if (cond) passed += 1;
	else fails.push(msg);
};
const eq = (got, want, msg) => ok(got === want, `${msg}（得到 ${JSON.stringify(got)}，想要 ${JSON.stringify(want)}）`);
const eqJ = (got, want, msg) => ok(JSON.stringify(got) === JSON.stringify(want), `${msg}（得到 ${JSON.stringify(got)}，想要 ${JSON.stringify(want)}）`);
const lineWith = (needle) => {
	const i = LINES.findIndex((l) => l.includes(needle));
	if (i < 0) throw new Error(`锚点在 client/index.js 里找不到：${JSON.stringify(needle)}`);
	return i;
};
const sliceBetween = (startNeedle, endNeedle) => {
	const a = lineWith(startNeedle);
	const b = LINES.findIndex((l, i) => i > a && l.includes(endNeedle));
	if (b < 0) throw new Error(`收尾锚点找不到：${JSON.stringify(endNeedle)}`);
	return LINES.slice(a, b).join("\n");
};
/* 从锚点行往下走到【与锚点同缩进】的那行 "};"（含该行）。两个坑：braceBalance 在第一个平衡的对象字面量就早退；
   「任何一行 trim 等于 };」会停在函数体内层那个对象闭合上。本仓库一律 tab 缩进 ⇒ 闭合行前缀等于锚点缩进就是分界。 */
const sliceFn = (startNeedle) => {
	const a = lineWith(startNeedle);
	const indent = LINES[a].slice(0, LINES[a].length - LINES[a].trimStart().length);
	const closer = `${indent}};`;
	for (let i = a + 1; i < LINES.length; i += 1) {
		if (LINES[i].replace(/\s+$/, "") === closer) return LINES.slice(a, i + 1).join("\n");
	}
	throw new Error(`同缩进闭合行 "${closer}" 找不到（锚点 ${JSON.stringify(startNeedle)}）`);
};
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

/* ---- 1) 落位算术：常量 ＋ 首行／末行／矮视口三态 ---------------------------------- */
const PURE_HEAD = stripComments(sliceBetween("const TAG_VIEWPORT_PAD = 8;", "const tagEditorStyleOf = (rect) => {"));
const PURE_STYLE = stripComments(sliceFn("const tagEditorStyleOf = (rect) => {"));
const T = new Function(`${PURE_HEAD}\n${PURE_STYLE}\n; return { TAG_VIEWPORT_PAD, TAG_PANEL_GAP, TAG_PANEL_MIN_W, TAG_PANEL_MIN_H, TAG_PANEL_H, tagNum, tagPanelBoxHOf, tagEditorRectOf, tagEditorStyleOf };`)();
{
	eq(T.TAG_VIEWPORT_PAD, 8, "视口安全边距 8px（与技能浮层 skillPanelRectOf 同一口径）");
	eq(T.TAG_PANEL_GAP, 6, "浮层与锚点按钮之间留 6px 缝 ⇒「不覆盖锚点」靠它");
	eq(T.TAG_PANEL_MIN_W, 240, "浮层最小宽度＝网格最窄轨道 240px（几枚 chips ＋ 输入框一行放得下）");
	ok(T.TAG_PANEL_H >= 40 && T.TAG_PANEL_H <= 48, `期望高度落在 40–48px（实测 ${T.TAG_PANEL_H}，与 DRAWER_ROW_H=44 同量级）`);
	// 脏输入退常量，不抛异常
	eq(T.tagNum(Number.NaN, 7), 7, "tagNum：NaN 退到 fallback");
	eq(T.tagNum(undefined, 7), 7, "tagNum：undefined 退到 fallback");
	eq(T.tagNum("8", 7), 7, "tagNum：字符串不当数用，退到 fallback");
	eq(T.tagNum(3.5, 7), 3.5, "tagNum：有限数照采");
}
{
	/* ① 首行卡片：底下空间充足 ⇒ 挂在按钮下沿 + 6px，不翻。 */
	const a1 = { left: 320, top: 96, bottom: 140, width: 30, height: 44 };
	const r1 = T.tagEditorRectOf(a1, { width: 1440, height: 900 });
	eqJ(r1, { left: 320, top: 146, width: 240, height: 44, flipped: false }, "首行：left 与标签按钮对齐、top＝按钮下沿+6、宽 240、不翻");
	ok(r1.top >= a1.bottom + T.TAG_PANEL_GAP, "首行：浮层上沿在锚点下沿之下 ⇒ 不覆盖锚点按钮");
	ok(r1.left >= 8 && r1.left + r1.width <= 1440 - 8 && r1.top >= 8 && r1.top + r1.height <= 900 - 8, "首行：rect 四边都在视口内（留 8px）");
	/* ② 末行卡片＝用户那条 BUG 的形状：卡片下沿已贴近视口底 ⇒ 整块上翻，仍不覆盖锚点。 */
	const a2 = { left: 320, top: 700, bottom: 744, width: 30, height: 44 };
	const r2 = T.tagEditorRectOf(a2, { width: 1440, height: 800 });
	eqJ(r2, { left: 320, top: 650, width: 240, height: 44, flipped: true }, "末行（第二行卡片）：翻到按钮上方，top＝按钮上沿-6-44＝650");
	eq(r2.top + r2.height + T.TAG_PANEL_GAP, a2.top, "上翻后底边＋那条 6px 缝正好等于锚点上沿 ⇒ 完整可见且不压住按钮");
	ok(r2.top >= 8 && r2.top + r2.height <= 800 - 8, "末行：rect 完全在视口内（旧形态在这里会被网格底边裁掉半截）");
	// 旧形态对照：absolute top:DRAWER_ROW_H 挂在抽屉里 ⇒ 从卡片下沿往下长 44+44，越过 800 的视口/网格底边
	const oldBottom = a2.bottom + 44 + 44;
	ok(oldBottom > 800, `旧形态会画到 y=${oldBottom} 越过视口底 800 ⇒ 这正是被裁的根因（现在 ${r2.top + r2.height} 在界内）`);
	/* ②b 用户字面那一格：面板里两行卡片（auto-fill 240px 轨道 ⇒ 第二行就是最底一行），卡片下沿已接近面板底边。 */
	const a2b = { left: 320, top: 336, bottom: 380, width: 30, height: 44 };
	const r2b = T.tagEditorRectOf(a2b, { width: 1440, height: 460 });
	eqJ([r2b.top, r2b.flipped], [386, false], "两行面板的第二行卡片：底下还容得下 44＋8 ⇒ 仍挂在按钮下方（能挂下就不翻，不为了翻而翻）");
	ok(r2b.top >= 8 && r2b.top + r2b.height <= 460 - 8, `第二行卡片：上下边界都在面板/视口以内（top=${r2b.top}，底边=${r2b.top + r2b.height} ≤ 452）⇒ 不再被裁`);
	ok(460 - a2b.bottom < 44 + 44, `旧形态要在按钮所在行之下再长一枚抽屉行高＋一枚编辑行高＝88px，而这一格按钮下沿到面板底只剩 ${460 - a2b.bottom}px ⇒ 必被裁；新落位只吃 ${r2b.height + T.TAG_VIEWPORT_PAD}px（浮层高＋8 边距）就在界内`);
	/* ③ 视口很矮：浮层高度先夹进可用高，底部绝不越界。 */
	const a3 = { left: 100, top: 100, bottom: 144, width: 30, height: 44 };
	const r3 = T.tagEditorRectOf(a3, { width: 900, height: 300 }, { height: 400 });
	eq(r3.height, 284, "矮视口：期望高 400 被夹进 vh-2*pad＝284（浮层自己缩，不硬撑）");
	ok(r3.top >= 8 && r3.top + r3.height <= 300 - 8, `矮视口：rect 仍在视口内（top=${r3.top}，底边=${r3.top + r3.height} ≤ 292）`);
	eq(r3.top + r3.height, 300 - T.TAG_VIEWPORT_PAD, "矮视口退化态：先保底部不越界 ⇒ 底边正好落在 vh-pad");
	ok(r3.flipped === false, "矮视口退化态：下方余量大 ⇒ 定在下侧（按余量定侧，不是固定往上翻）");
	/* ④ 连「锚点＋浮层」都塞不下的退化态：两向都不够 ⇒ 选余量大的一侧，再夹进安全边距。 */
	const a4 = { left: 40, top: 40, bottom: 84, width: 30, height: 44 };
	const r4 = T.tagEditorRectOf(a4, { width: 700, height: 120 });
	eqJ([r4.left, r4.top, r4.width, r4.height, r4.flipped], [40, 8, 240, 44, true], "极矮视口（120px）：上翻并把 top 夹到 8px 边距，四边不出界");
	ok(r4.top >= 8 && r4.top + r4.height <= 120 - 8, "极矮视口：containment 仍成立（退化态至少保证这一点）");
	eqJ(T.tagEditorRectOf(a4, { width: 700, height: 120 }), r4, "退化态是确定的：同输入两次跑出同一个 rect（无随机、不读 DOM）");
	/* ⑤ 窄视口：宽度按 innerWidth 收进，左右都不出界。 */
	const r5 = T.tagEditorRectOf({ left: 220, top: 10, bottom: 54, width: 30, height: 44 }, { width: 240, height: 700 });
	eq([r5.left, r5.width].join(","), "8,224", "视口只有 240px 宽时：宽度收到 240-16＝224 并贴左边 8px");
	ok(r5.left >= 8 && r5.left + r5.width <= 240 - 8, "窄视口：右边界也不出界");
	/* ⑥ 拿不到锚点（ref 未就绪）：退到边距处一条最小面板，不抛异常、不写死卡片像素。 */
	const r6 = T.tagEditorRectOf(null, { width: 1440, height: 900 });
	eqJ(r6, { left: 8, top: 54, width: 240, height: 44, flipped: false }, "无锚点：退到左上边距（top＝pad＋最小行高＋gap），不用任何写死的卡片坐标");
	/* ⑦ 脏视口：退到默认视口，坐标仍取整。 */
	const r7 = T.tagEditorRectOf({ left: 300.6, top: 100.2, bottom: 143.8, width: 30, height: 44 }, { width: Number.NaN, height: undefined });
	ok([r7.left, r7.top, r7.width, r7.height].every((n) => Number.isInteger(n)), `视口脏输入时坐标仍全是整数（${JSON.stringify(r7)}）`);
	eq(r7.flipped, false, "视口脏输入退到默认高度（44*6）后照常按下方落位，不抛异常");
}
{
	/* containment 扫描：视口 × 行位（首行／中间／末行）共 7×7×3＝147 格。
	   vh ≥ 160 是「必有不重叠解」的可行带（anchorH 44 + 2h 88 + 2gap 12 + 2pad 16 = 160）⇒ 顺带钉不覆盖锚点。 */
	let contained = 0;
	let clear = 0;
	let stable = 0;
	let total = 0;
	for (const vw of [240, 320, 480, 768, 1024, 1440, 1920]) {
		for (const vh of [160, 240, 320, 500, 720, 900, 1080]) {
			for (const row of ["首行", "中间", "末行"]) {
				const top = row === "首行" ? 96 : row === "末行" ? Math.max(60, vh - 160) : Math.round(vh / 2);
				const anchor = { left: row === "首行" ? 16 : row === "中间" ? Math.round(vw / 2) : vw - 96, top, bottom: top + 44, width: 30, height: 44 };
				const r = T.tagEditorRectOf(anchor, { width: vw, height: vh });
				const r2 = T.tagEditorRectOf(anchor, { width: vw, height: vh });
				total += 1;
				if (r.left >= 8 && r.left + r.width <= vw - 8 && r.top >= 8 && r.top + r.height <= vh - 8) contained += 1;
				if (r.top >= anchor.bottom + T.TAG_PANEL_GAP || r.top + r.height <= anchor.top - T.TAG_PANEL_GAP) clear += 1;
				if (JSON.stringify(r) === JSON.stringify(r2)) stable += 1;
			}
		}
	}
	eq(total, 147, `扫描格数＝7 视口宽 × 7 视口高 × 3 行位（末行＝卡片下沿贴视口底，就是用户看到被裁的那一格）`);
	eq(contained, total, `containment：${total} 格里 rect 四边全在视口 8px 边距内（无一格出界 ⇒ 不会被任何父级 overflow 裁）`);
	eq(clear, total, `可行带内不覆盖锚点：${total} 格都满足「上沿在按钮下沿＋6 之下」或「底边在按钮上沿-6 之上」`);
	eq(stable, total, `确定性：${total} 格两次现算结果逐键相同（纯函数，不读 DOM、不含随机）`);
}

/* ---- 2) 样式：视口级 fixed，压过网格与卡片 ---------------------------------------- */
{
	const style = T.tagEditorStyleOf({ left: 320, top: 650, width: 240, height: 44, flipped: true });
	eq(style.position, "fixed", "编辑器样式是 position:fixed（视口级 ⇒ 不受卡片 transform／网格 overflow:hidden 摆布）");
	eq([style.left, style.top, style.width].join(","), "320,650,240", "坐标逐键照抄落位结果（没有再加 margin/padding 改位置）");
	eq(style.maxHeight, 44, "maxHeight＝落位高度 ⇒ chips 再多也只在这层内部滚，不撑出视口");
	eq(style.overflowY, "auto", "内容超出 maxHeight 时走内部滚动（不是把浮层长回视口外）");
	ok(style.zIndex === 41, `zIndex 41：压过卡片(6)／抽屉(4)／旧覆盖层(5)／技能浮层(40)（实测 ${style.zIndex}）`);
	eq(style.boxSizing, "border-box", "box-sizing:border-box ⇒ 内边距与边框不改变宽度");
	eq(style.flexWrap, "wrap", "chips 放不下时在这层内部换行，不换到视口外");
	ok(style.minHeight <= style.maxHeight, `minHeight ${style.minHeight} ≤ maxHeight ${style.maxHeight} ⇒ 几枚超长标签换行时高度在两值之间自适应，上限由落位夹住（不溢出视口）`);
	ok(!/#[0-9a-fA-F]{3,8}/.test(PURE_STYLE.replace(/rgba?\([^)]*\)/g, "")), "颜色一律走主题令牌，浮层里没有写死的十六进制色（rgba 阴影除外）");
	const fallback = T.tagEditorStyleOf(null);
	eq([fallback.position, fallback.left, fallback.top, fallback.width].join(","), "fixed,8,8,240", "没有 rect 时也给出可用的 fixed 落位，不抛异常");
	ok(!PURE_STYLE.includes('position: "absolute"'), "样式函数里没有 absolute（旧覆盖层形态彻底退役，不是两种并存）");
	eq([...(PURE_HEAD + PURE_STYLE).matchAll(/position: "fixed"/g)].length, 1, "落位区里只有这一处 position:\"fixed\"");
}

/* ---- 3) 数据契约真跑：上限 8 枚 ＋ meta 失败回滚 ＋ 落位随草稿带过去 ---------------- */
const TAGFN = stripComments(sliceBetween("const TAG_MAX = 8;", "const openSkillArea = (entry) => {"));
const buildTagFns = (initialTagEdit, opts = {}) => {
	const seen = { states: [], posts: [], flashes: [], reloads: 0 };
	const factory = new Function("seen", "opts", "tagEditorRectOf", "initialTagEdit", `
		let tagEdit = initialTagEdit;
		const setTagEdit = (value) => { tagEdit = value; seen.states.push(value); };
		const jsonPost = async (url, body) => { seen.posts.push({ url, body }); if (opts.fail) throw new Error("服务端 500：meta 写入失败"); return { ok: true }; };
		const reload = async () => { seen.reloads += 1; };
		const flash = (message, level) => { seen.flashes.push({ message, level }); };
		const tagAnchorRef = { current: { getBoundingClientRect: () => ({ left: 320, top: 700, bottom: 744, width: 30, height: 44 }) } };
		const window = { innerWidth: 1440, innerHeight: 800 };
		${TAGFN}
		return { TAG_MAX, tagDraft, openTags, closeTags, writeTags, addTag, removeTag, current: () => tagEdit };
	`);
	return { seen, f: factory(seen, opts, T.tagEditorRectOf, initialTagEdit) };
};
const settle = async () => {
	for (let i = 0; i < 4; i += 1) await Promise.resolve();
	await new Promise((resolve) => setImmediate(resolve));
};
{
	const { f } = buildTagFns(null);
	eq(f.TAG_MAX, 8, "标签上限仍是 8 枚（与服务端校验同源，搬形态没碰这个数字）");
	eq(stripComments(LINES[lineWith("const TAG_MAX =")]).replace(/[^0-9]/g, ""), "8", "源码里 TAG_MAX 的字面值仍是 8（没被顺手改成别的）");
	// 打开末行卡片的标签编辑：现量锚点 ＋ 视口 ⇒ 落位与纯函数那一版末行结果一致（端到端）
	f.openTags({ name: "krea2-t2i", tags: ["a"] });
	const opened = f.current();
	eqJ([opened.tags, opened.value, opened.busy], [["a"], "", false], "openTags：草稿＝该条目现有 tags 的副本，value/busy 复位");
	eqJ([opened.rect.left, opened.rect.top, opened.rect.width, opened.rect.height, opened.rect.flipped], [320, 650, 240, 44, true], "openTags 现量锚点(700..744)＋视口(1440×800) ⇒ 末行卡片也完整落在视口内、翻到按钮上方（旧形态在这一格被网格底边裁掉）");
	ok(opened.rect.top + opened.rect.height <= 800 - 8, "openTags 之后 rect 底边不出视口（这就是需求①要修的可见缺陷）");
	// 逗号／空格分隔 ＋ 去重（另起一份草稿，别和上面 openTags 的状态混在一起）
	const addOne = buildTagFns({ name: "krea2-t2i", tags: ["x", "y", "z"], value: "a, b c x", busy: false, rect: opened.rect });
	addOne.f.addTag({ name: "krea2-t2i", tags: ["x", "y", "z"] }, undefined);
	await settle();
	eqJ(addOne.seen.posts.map((p) => p.url), ["/comfyui/workflows/meta"], "addTag 打到 POST /comfyui/workflows/meta（URL 一字未改）");
	eqJ(Object.keys(addOne.seen.posts[0].body), ["name", "tags"], "请求体只有 name／tags 两个键（服务端只认这两个）");
	eqJ(addOne.seen.posts[0].body.tags, ["x", "y", "z", "a", "b", "c"], "逗号／空格都能分隔，重复的那枚不再加一遍");
}
{
	// 上限：已有 7 枚时再输入三枚，只补到 8 枚，多出来的直接丢掉
	const seven = Array.from({ length: 7 }, (_, i) => `t${i + 1}`);
	const cap = buildTagFns({ name: "cap", tags: seven.slice(), value: "n1 n2 n3", busy: false, rect: null });
	cap.f.addTag({ name: "cap", tags: seven.slice() }, undefined);
	await settle();
	eqJ(cap.seen.posts.map((p) => p.body.tags.length), [8], "7 枚＋输入 3 枚 ⇒ 只提交 8 枚（TAG_MAX 上限仍生效）");
	ok(cap.seen.posts[0].body.tags.includes("n1") && !cap.seen.posts[0].body.tags.includes("n2"), "补满到 8 为止，溢出的那几枚不进请求体");
	const full = Array.from({ length: 8 }, (_, i) => `f${i + 1}`);
	const capFull = buildTagFns({ name: "capfull", tags: full.slice(), value: "extra", busy: false, rect: null });
	capFull.f.addTag({ name: "capfull", tags: full.slice() }, undefined);
	await settle();
	eqJ(capFull.seen.posts.map((p) => p.body.tags), [full], "已满 8 枚时输入被丢掉：提交的 tags 与原来逐字相同（不会写出 9 枚）");
}
{
	// 失败回滚：POST 抛错 ⇒ tags 回到改动前那一组、busy 落回 false、flash 报错、浮层落位不变
	const before = ["keep", "drop"];
	const rect = { left: 320, top: 650, width: 240, height: 44, flipped: true };
	const bad = buildTagFns({ name: "rb", tags: before.slice(), value: "", busy: false, rect }, { fail: true });
	bad.f.removeTag({ name: "rb", tags: before.slice() }, "drop");
	await settle();
	eqJ(bad.seen.posts.map((p) => p.body), [{ name: "rb", tags: ["keep"] }], "removeTag 提交的 tags 是删掉那一枚之后的结果（请求形状没变）");
	eq(bad.seen.states.length, 2, "失败时状态序列＝[busy:true, 回滚]：两步 setTagEdit（与搬走前同一形状）");
	eq(bad.seen.states[0].busy, true, "第 1 步 busy:true（浮层显示「保存中…」）");
	eqJ(bad.seen.states[1].tags, before, "第 2 步 tags 回滚到改动前那一组（不是服务端返回值、也不是半途状态）");
	eq(bad.seen.states[1].busy, false, "回滚后 busy 落回 false（按钮不是卡死态）");
	eq(bad.seen.flashes.length, 1, "失败给一次提示（不静默）");
	ok(/^标签保存失败：/.test(bad.seen.flashes[0].message), `提示文案仍以「标签保存失败：」开头（实测 ${JSON.stringify(bad.seen.flashes[0].message)}）`);
	eq(bad.seen.flashes[0].level, "error", "提示级别是 error");
	eq(bad.seen.reloads, 0, "失败不 reload（列表不会被半截状态刷花）");
	ok(bad.seen.states.every((s) => JSON.stringify(s.rect) === JSON.stringify(rect)), "busy／回滚两步都带原 rect ⇒ 浮层不会在保存那一瞬跳位（落位只在 openTags 现算一次）");
	const good = buildTagFns({ name: "ok", tags: ["a"], value: "", busy: false, rect }, {});
	good.f.removeTag({ name: "ok", tags: ["a"] }, "a");
	await settle();
	eq(good.seen.reloads, 1, "成功路径仍 reload 一次（与搬走前一致）");
	eqJ(good.seen.states.map((s) => s.busy), [true, false], "成功路径的 busy 序列＝[true,false]");
	eqJ(good.seen.states[1].tags, [], "成功后草稿 tags 与服务端一致（空数组）");
	eq(good.seen.flashes.length, 0, "成功不弹错误提示");
	// 切换条目时草稿不串（tagDraft 只认同名条目）
	const sw = buildTagFns({ name: "A", tags: ["only-a"], value: "v", busy: false, rect }, {});
	eqJ(sw.f.tagDraft({ name: "B", tags: ["plain"] }).tags, ["plain"], "tagDraft：不是当前编辑中的条目 ⇒ 用条目自己的 tags（草稿不串）");
	eqJ(sw.f.tagDraft({ name: "A", tags: ["stale"] }).tags, ["only-a"], "tagDraft：当前条目用草稿里的 tags");
	sw.f.closeTags();
	eq(sw.f.current(), null, "closeTags：草稿清成 null（浮层随之不渲染）");
	sw.f.openTags({ name: "A", tags: ["fresh"], value: "leftover" });
	eqJ([sw.f.current().value, sw.f.current().tags, sw.f.current().busy], ["", ["fresh"], false], "关闭后再开：草稿 value 清空、tags 取条目当前值（不残留上一次输入）");
}

/* ---- 4) 渲染与挂载：编辑器在网格外，抽屉里没有它 ---------------------------------- */
{
	const TAGPANEL = stripComments(sliceFn("const renderTagEditor = () => {"));
	ok(TAGPANEL.length > 400, `能切出标签编辑浮层的渲染函数（${TAGPANEL.length} 字符）`);
	ok(TAGPANEL.includes("tagEditorStyleOf(tagEdit.rect)"), "样式来自纯函数结果（组件里没有写死 left/top）");
	ok(TAGPANEL.includes('key: `tag-editor-${String(target.name)}`'), "浮层带自己的 key（切换条目时 React 复用而不是重建）");
	ok(TAGPANEL.includes("ref: tagPanelRef") && TAGPANEL.includes("onClick: (event) => event.stopPropagation()"), "浮层交出自身 ref 供「点外面」判定，并自带 stopPropagation");
	ok(TAGPANEL.includes('role: "group"') && TAGPANEL.includes('"aria-expanded": "true"') && TAGPANEL.includes('"aria-label": `${target.name} 的标签`'), "浮层是一段可命名区域（读屏知道这块展开了）");
	ok(TAGPANEL.includes("if (!tagEdit || openName !== tagEdit.name) return null;"), "只跟当前打开的条目配对：切卡片／收起抽屉就不渲染，不留一块飘在旧坐标上的面板");
	ok(TAGPANEL.includes("visible.find("), "渲染前先在可见条目里找目标（条目消失时不画空面板）");
	ok(TAGPANEL.includes("addTag(target, undefined)") && TAGPANEL.includes("removeTag(target, tag)"), "回车加／× 删仍调同一对函数（行为随形态搬走）");
	ok(TAGPANEL.includes("linkStyle") && TAGPANEL.includes('color: "var(--dsw-alias-state-error-primary)"'), "chip 的 × 仍走 linkStyle ＋ 错误色（删除标签的观感不变）");
	ok(TAGPANEL.includes("（还没有标签）") && TAGPANEL.includes("保存中…"), "空态与 busy 态文案原样保留");
	ok(TAGPANEL.includes("draft.tags.length >= TAG_MAX"), "到 8 枚时有可见提示（旧形态只会静默丢掉输入）");
	ok(TAGPANEL.includes('style: { ...inputStyle, width: "200px" }'), "标签输入框仍走 inputStyle（不是裸 style 字符串）");
	ok(TAGPANEL.includes("escape") === false, "渲染函数里没有手写 escape（沿用原来的直插文本）");
	const gridAt = lineWith("...gridChildren,");
	const skillMount = lineWith("renderSkillPanel(),");
	const tagMount = lineWith("renderTagEditor(),");
	ok(tagMount > gridAt, "标签浮层挂在网格 div 之后 ⇒ 不是网格的孩子，不受那层 overflow:hidden 裁切");
	ok(tagMount > skillMount, "挂在技能浮层之后（两块网格外浮层同一挂载纪律）");
	eq(LINES.filter((l) => l.includes("renderTagEditor(),")).length, 1, "只挂一处（不会网格内外各画一份）");
	const DRAW = stripComments(sliceBetween("const renderDrawer = (entry) => {", "const pickedIndex = openName === null"));
	ok(!DRAW.includes("tagDraft(") && !DRAW.includes("top: DRAWER_ROW_H") && !DRAW.includes('position: "absolute", top: DRAWER_ROW_H'), "抽屉本体里再无标签编辑行（旧 absolute 覆盖层没有偷偷留在抽屉里）");
	ok(DRAW.includes("tagAnchorRef.current = node"), "标签按钮交出锚点 ref（落位靠它现量）");
	ok(DRAW.includes("tagsOpen ? closeTags() : openTags(entry)"), "按钮仍是 toggle：点开现量落位、再点收起");
	/* 契约验收④的两条门槛：只有 store 条目才有标签按钮；编辑器不占网格 ⇒ 展开/关闭不改变网格布局与滚动位置。 */
	const tagBtnLine = stripComments(LINES[lineWith('"aria-label": `标签 ')]).trim();
	ok(tagBtnLine.includes('entry.source === "store"'), "标签按钮仍只对 entry.source===\"store\" 的条目渲染（搬形态没放开可见性门槛）");
	ok(tagBtnLine.includes("tagAnchorRef.current = node"), "锚点 ref 就挂在这枚受门槛保护的按钮上：门槛内外都不会指错人");
	eq(LINES.filter((l) => l.includes("gridChildren.push(") && l.includes("renderTagEditor")).length, 0, "标签浮层不进 gridChildren ⇒ 不占网格轨道、不参与那层 overflow：展开不会把邻居卡片挤开");
	ok(!LINES[lineWith("...gridChildren,")].includes("renderTagEditor"), "挂载顺序：网格 div 的 children 收尾之后才是浮层（不是把浮层塞进 children）");
	eq(stripComments(LINES[lineWith("const DRAWER_ROW_H =")]).replace(/[^0-9]/g, ""), "44", "DRAWER_ROW_H 仍是 44：卡片上浮量＝抽屉行高，点开标签不改变卡片高度（网格布局与滚动位置都不跳）");
}

/* ---- 5) 关闭订阅不泄漏 ＋ 防回退 --------------------------------------------------- */
{
	const EFF = stripComments(sliceBetween("if (!tagEditKey) return undefined;", "}, [tagEditKey]);"));
	ok(EFF.length > 200, `能切出标签浮层的关闭 effect（${EFF.length} 字符）`);
	ok(EFF.includes('event.key === "Escape"'), "Escape 收起浮层（与技能浮层同一条）");
	for (const ev of ["keydown", "pointerdown", "scroll", "resize"]) {
		ok(EFF.includes(`window.addEventListener("${ev}"`), `订阅了 ${ev}`);
		ok(EFF.includes(`window.removeEventListener("${ev}"`), `卸载时摘掉 ${ev} 的监听（不泄漏）`);
	}
	eq([...EFF.matchAll(/window\.addEventListener\(/g)].length, 4, "四个 add：没多出第五条全局监听（不新增泄漏面）");
	eq([...EFF.matchAll(/window\.removeEventListener\(/g)].length, 4, "四个 remove：与 add 一一对应");
	ok(/addEventListener\("scroll",\s*dismiss,\s*true\)/.test(EFF), "scroll 用 capture：面板被任何可滚容器带着走也不会漏关闭");
	ok(EFF.includes("tagPanelRef.current") && EFF.includes("tagAnchorRef.current"), "「点外面」判定同时看浮层与标签按钮（按钮自己负责 toggle）");
	ok(EFF.includes("return () => {"), "effect 返回清理函数");
	ok(EFF.includes("if (!tagEditKey) return undefined;"), "浮层没开时一个监听都不挂");
	eq(LINES.filter((l) => l.includes("if (!tagEditKey) return undefined;")).length, 1, "这条关闭订阅只有一份（没复制出第二份监听）");
	eq(LINES.filter((l) => l.trim() === "}, [tagEdit]);").length, 0, "没有依赖整个 tagEdit 的那份 effect ⇒ 输入框逐键不会把四个订阅拆建");
	ok(stripComments(sliceBetween("const tagEditKey =", "useEffect(() => {")).includes("String(tagEdit.name)"), "依赖键是条目名（String 归一），不是逐键变动的草稿对象");
	const gridLine = LINES[lineWith('gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))"')];
	ok(gridLine.includes('overflow: "hidden"'), "网格的 overflow:hidden 故意留着（0.6.1 上浮边界）—— 缺陷是靠搬出网格修的，不是把裁切关掉");
	ok(gridLine.includes('gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: "12px"'), "网格轨道原文不变（没靠改网格修裁切）");
	eq(LINES.filter((l) => l.includes("top: DRAWER_ROW_H")).length, 0, "全文件 absolute top:DRAWER_ROW_H 计数 0（两块展开块都已是网格外 fixed）");
	ok(SRC.includes("const renderTagEditor = () => {"), "编辑器渲染函数在 WorkflowPanel 里（组件级），样式与落位仍是模块级纯函数");
	const CLOSE = stripComments(sliceBetween("const closeDrawer = (entry) => {", "const renderCard = (entry, index) => {"));
	ok(CLOSE.includes("setTagEdit(null)"), "closeDrawer 仍把标签草稿一起收掉（收起卡片不会留一块孤儿浮层）");
}

/* ---- 6) 0.8.7 BUG②：真实内容高 ＋ 边框 → rect.height → maxHeight（那条滚动条的账） ----- */
{
	/* 现量到的 scrollHeight 换算成该喂给 tagEditorRectOf 的 panelSize.height。scrollHeight 是 padding box 那侧
	   的量法：含面板自己上下那 8px padding，但【不含】边框；而面板走 box-sizing:border-box，maxHeight 说的却是
	   border box 的高 ⇒ 边框 1px×2 必须补上，否则内容永远比 maxHeight 多出那 2px，真机上滚动条只是从「切掉半截
	   输入框」变成「切掉 2px」——缺陷没走。量不到（未挂载／隐藏／脏值）就退 0，调用方据此保持原 rect 不动。 */
	eq(T.tagPanelBoxHOf(84, 1, 1), 86, "scrollHeight 84 ＋ 上下边框各 1px ⇒ 该传 86（border-box 里这才是内容真正占的高）");
	eq(T.tagPanelBoxHOf(84, null, undefined), 84, "边框读不出来（没有 getComputedStyle／脏值）⇒ 退成只按 scrollHeight，不抛异常");
	eq(T.tagPanelBoxHOf(84, -1, -1), 84, "边框是负数脏值 ⇒ 按 0 处理，不会把内容高缩掉一截");
	eq(T.tagPanelBoxHOf(0, 1, 1), 0, "面板未挂载／被隐藏（scrollHeight 0）⇒ 返回 0：调用方保持原 rect，绝不塌成 0 高浮层");
	eq(T.tagPanelBoxHOf(Number.NaN, 1, 1), 0, "脏 scrollHeight（NaN）⇒ 0，同上（绝不把 NaN 写进 rect.height）");
	eq(T.tagPanelBoxHOf(Number.POSITIVE_INFINITY, 1, 1), 0, "Infinity 这类脏值同样退 0：写出去的高必须有限");
	eq(T.tagPanelBoxHOf("84", 1, 1), 0, "字符串不当数用 ⇒ 退 0（tagNum 那套脏输入纪律一路传到这里）");
	eq(T.tagPanelBoxHOf(83.4, 1, 1), 86, "小数 scrollHeight 先进位（83.4→84）再加边框 2 ⇒ 86：写出去的坐标不带半像素");
	ok(T.tagPanelBoxHOf(84, 1, 1) > T.TAG_PANEL_H, `换算结果（86）超过那条缺省期望高（${T.TAG_PANEL_H}）⇒ 这就是真机上被切掉的那一截从哪来`);
}
{
	/* 把真实内容高喂回【同一个】tagEditorRectOf：首行下挂／底部上翻／8px 边距／矮视口夹取这套语义一字不变，
	   变的只是高度不再是缺省的 44。三条都对着 §1 里同样那三个锚点，方便逐格对比旧新两版。 */
	const v900 = { width: 1440, height: 900 };
	const v800 = { width: 1440, height: 800 };
	/* ① 首行卡片：底下空间足 ⇒ 仍挂在按钮下沿 +6，不翻，height＝内容高。 */
	const a1m = { left: 320, top: 96, bottom: 140, width: 30, height: 44 };
	const m1 = T.tagEditorRectOf(a1m, v900, { height: 84 });
	eqJ(m1, { left: 320, top: 146, width: 240, height: 84, flipped: false }, "内容高 84 ＋ 首行锚点：height=84（不再是 44）、left/top 仍与 §1 同一格（146＝按钮下沿+6）、不翻");
	ok(m1.height > T.TAG_PANEL_H, `这一格现在给到 ${m1.height}px（缺省版只有 ${T.TAG_PANEL_H}）⇒ 输入框那一行不再被 maxHeight 切掉`);
	ok(m1.top >= 8 && m1.left >= 8 && m1.left + m1.width <= 1440 - 8 && m1.top + m1.height <= 900 - 8, `内容高 84 时四边仍在 8px 安全边距内（底边 ${m1.top + m1.height} ≤ 892）`);
	/* ② 末行卡片（用户截图那一格）：底下放不下 84 ⇒ 整块上翻，仍留那条 6px 缝。 */
	const a2m = { left: 320, top: 700, bottom: 744, width: 30, height: 44 };
	const m2 = T.tagEditorRectOf(a2m, v800, { height: 84 });
	eqJ(m2, { left: 320, top: 610, width: 240, height: 84, flipped: true }, "末行锚点 ＋ 内容高 84：上翻，top＝700-6-84＝610（缺省 44 那一版是 650）");
	eq(m2.top + m2.height + T.TAG_PANEL_GAP, a2m.top, "上翻后仍是「底边＋6px 缝＝锚点上沿」⇒ 长高了也不覆盖标签按钮");
	ok(m2.top >= 8 && m2.top + m2.height <= 800 - 8, `上翻后 containment 成立（${m2.top}..${m2.top + m2.height} ⊂ [8,792]）⇒ 整块浮层在视口里，靠的是不越界而不是内部滚动`);
	eq(m2.top, T.tagEditorRectOf(a2m, v800).top - (84 - T.TAG_PANEL_H), "上沿正好跟着内容高走：高了 40px（44→84）就把上沿抬高 40px ⇒ 翻转点是同一套算术现算的，组件没有自己算 top");
	/* ③ 极矮视口：内容高超过 vh-2*pad 就被夹小 ⇒ overflowY:auto 那条退化态兜底仍在（不改它）。 */
	const a4m = { left: 40, top: 40, bottom: 84, width: 30, height: 44 };
	const m3 = T.tagEditorRectOf(a4m, { width: 700, height: 100 }, { height: 96 });
	eq(m3.height, 100 - 2 * T.TAG_VIEWPORT_PAD, `视口只有 100px 高：内容高 96 被夹进 vh-2*pad＝${m3.height}（先保不越界，再让内部滚动管这一格）`);
	ok(m3.top >= T.TAG_VIEWPORT_PAD && m3.top + m3.height <= 100 - T.TAG_VIEWPORT_PAD, `夹小之后 containment 仍成立（${m3.top}..${m3.top + m3.height} ⊂ [8,92]）`);
	eq(T.tagEditorRectOf(a4m, { width: 700, height: 100 }, { height: 84 }).height, 84, "同样 100px 高的视口，内容高 84 正好等于 vh-2*pad ⇒ 原样 84、不多夹一刀（夹取只在真装不下时发生）");
	/* ④ 缺省期望高仍是测量前的兜底：不传 panelSize 时还是 TAG_PANEL_H，那个常量本身没被动过。 */
	eq(T.tagEditorRectOf(null, v900).height, T.TAG_PANEL_H, "还没量到时（panelSize 缺省／ref 未就绪）仍退回 TAG_PANEL_H 这条兜底期望高，不抛异常");
	ok(T.tagEditorRectOf(a1m, v900, { height: 84 }).width === T.tagEditorRectOf(a1m, v900).width, "只喂高度不会牵动宽度（宽度那套按 innerWidth 收进的算术原样）");
}
{
	/* 样式侧：maxHeight 就是那个内容高，并且没有任何写死的 height 把面板钉回 44。 */
	const s1 = T.tagEditorStyleOf({ left: 0, top: 0, width: 240, height: 84 });
	eq(s1.maxHeight, 84, "tagEditorStyleOf({ ...,height:84 }).maxHeight === 84 ⇒ 顶到底是测量值，不再是 44");
	eq(s1.overflowY, "auto", "overflowY 仍是 auto：矮视口被夹小那一格仍需内部滚动兜底（这条兜底故意留着）");
	ok(!("height" in s1), "样式对象里没有写死的 height 属性 ⇒ 高度只由 minHeight/maxHeight 两道界夹出来，面板随内容长");
	ok(!/[^\w]height:/.test(PURE_STYLE), "tagEditorStyleOf 源码里没出现过裸 height: 键（minHeight/maxHeight 不算；写死高度这条路是回不去的）");
	/* 端到端：现量 scrollHeight 84 ＋ 边框 1px×2 → panelSize.height 86 → rect.height 86 → maxHeight 86；
	   border-box 下 clientHeight = 86-2 = 84 ≥ 量到的 scrollHeight 84 ⇒ 不产生内部滚动条。 */
	const borderPx = 1; // tagEditorStyleOf 里那条 border:1px solid（改边框宽度就得同步这一格）
	ok(/border: "1px solid/.test(PURE_STYLE), `边框宽度仍是 1px（实测 border 声明：${(PURE_STYLE.match(/border: "[^"]*/) || ["无"])[0]}）⇒ 上面的 ×2 补偿成立`);
	const e2eAnchor = { left: 320, top: 700, bottom: 744, width: 30, height: 44 };
	const e2e = T.tagEditorStyleOf(T.tagEditorRectOf(e2eAnchor, { width: 1440, height: 800 }, { height: T.tagPanelBoxHOf(84, borderPx, borderPx) }));
	eq(e2e.maxHeight, 86, "端到端一格：scrollHeight 84 ＋ 边框 2 ⇒ maxHeight 86（边框不占内容那一格，所以补在 max 上）");
	ok(e2e.maxHeight - 2 * borderPx >= 84, `clientHeight（maxHeight-2*border＝${e2e.maxHeight - 2 * borderPx}）≥ 现量 scrollHeight 84 ⇒ 内部没有滚动条，输入框与「上限」/「保存中…」提示完整可见`);
	eq(e2e.top, 608, "同一格的上沿也跟着内容高走（610 那一版含边框后是 608）⇒ 位置仍是 tagEditorRectOf 给的");
	ok(e2e.height === undefined, "端到端那份样式里同样没有 height 键（只有 minHeight/maxHeight）");
}

/* ---- 7) 0.8.7 BUG② 源码钉：无条件顶层测量 effect ＋ anchor 一路带过去 ------------------- */
{
	/* 测量 effect 的形状：一次性的常量选择（不是条件调用）⇒ hooks 顺序每帧一致；四值比较 ⇒ 不自激。 */
	const DECL = "const layoutEffect = React.useLayoutEffect || useEffect;";
	ok(SRC.includes(DECL), "布局 effect 走 `React.useLayoutEffect || useEffect` 的一次性常量选择（不是条件调用，hooks 顺序每帧一致）");
	const declLine = LINES.findIndex((l) => l.includes(DECL));
	const LAYOUT = stripComments(sliceBetween(DECL, "}, [tagEdit, openName]);"));
	ok(LAYOUT.length > 300, `能切出这条测量 effect（${LAYOUT.length} 字符）`);
	ok(LAYOUT.includes("if (!tagEdit || openName !== tagEdit.name) return undefined;"), "只在浮层真的渲染出来那一格量（面板不在 DOM 里就不量，切卡片／收起抽屉都不触发）");
	ok(LAYOUT.includes("const panel = tagPanelRef.current;") && LAYOUT.includes("if (!panel) return undefined;"), "测量读的就是标签浮层自己那个 ref（renderTagEditor 里 ref: tagPanelRef），拿不到就整段跳过");
	ok(LAYOUT.includes("Math.ceil(panel.scrollHeight)"), "内容高＝Math.ceil(panel.scrollHeight)：含 padding 的真实内容高，不是写死的 44");
	ok(LAYOUT.includes("if (!Number.isFinite(content) || content <= 0) return undefined;"), "量不到／脏值就一次 setState 都不发：绝不把浮层高度写坏");
	ok(LAYOUT.includes("tagPanelBoxHOf(content,"), "边框补偿走模块级纯函数 tagPanelBoxHOf（§6 里真跑过那 9 条）");
	ok(/tagEditorRectOf\(\s*tagEdit\.anchor\s*\|\|\s*null,\s*\{\s*width:\s*window\.innerWidth,\s*height:\s*window\.innerHeight\s*\},\s*\{\s*height:\s*wanted\s*\}\)/.test(LAYOUT), "重算复用【同一个】tagEditorRectOf：把 { height: wanted } 喂回去 ⇒ 翻转/夹取/边距语义原样，组件侧没有自己算 top");
	ok(LAYOUT.includes("next.left === prev.left && next.top === prev.top && next.width === prev.width && next.height === prev.height"), "四值全同就 return：这条 effect 不会把自己依赖的 tagEdit 重新点着 ⇒ 无自激无限循环");
	ok(LAYOUT.includes("setTagEdit((current) => (current && current.name === tagEdit.name ? { ...current, rect: next } : current));"), "写回走函数式 updater 且只认同名条目的草稿（切卡片那一帧不会把 rect 写进别人的草稿）");
	eq(LINES.filter((l) => l.trim() === "}, [tagEdit, openName]);").length, 1, "这张依赖表全文件只有一份（测量 effect 没被复制出第二份），且只依赖 [tagEdit, openName]");
	eq(LINES.filter((l) => /^\t\t\tlayoutEffect\(\(\) => \{$/.test(l)).length, 1, "layoutEffect 的调用行行首恰好三个 tab ⇒ 它在组件顶层无条件调用（在任何 if／循环里都会多一层缩进）");
	eq(LINES[declLine + 1].trim(), "layoutEffect(() => {", "调用紧跟在常量选择那一行之后（中间没有 if／三元，条件调用这条回不去）");
	ok(!LAYOUT.includes("TAG_PANEL_H"), "effect 里不再引那条缺省期望高：高度完全由现量结果决定");
	ok(!/\btop:/.test(LAYOUT), "effect 里没有自己写 top（上沿全交给 tagEditorRectOf）");
	const WF = sliceBetween("function WorkflowPanel({ kind, zhMap, zhStatus, saveZh }) {", "const renderTagEditor = () => {");
	ok(WF.includes("layoutEffect("), "测量 effect 写在 WorkflowPanel 组件内（tagEdit／openName／tagPanelRef 都在同一作用域，样式与落位仍是模块级纯函数）");
	ok(declLine > lineWith("const tagPanelRef = useRef(null);"), "声明紧跟在 tagPanelRef 之后 ⇒ 它依赖的三样东西（tagEdit／openName／tagPanelRef）都已就位");
	ok(declLine < lineWith("const renderTagEditor = () => {"), "位置在渲染函数与组件 return 之前 ⇒ hooks 顺序稳定，不会这帧有下帧没");
}
{
	/* anchor 通道：openTags 存 → writeTags 三个分支带过 → 输入框逐键靠 spread 保留。
	   保存那一帧内容高会变（多一枚 chips／多出「已到 8 枚上限」提示），测量 effect 要按内容高重算，
	   锚点一丢就会被重算到边距处那条最小面板上 —— 浮层瞬跳位。rect 那侧的老纪律不变（保存不重算落位）。 */
	const OPEN = stripComments(sliceFn("const openTags = (entry) => {"));
	ok(OPEN.includes("anchor: box"), "openTags 把标签按钮的 getBoundingClientRect() 原样存进 anchor（ref 未就绪就是 null，tagEditorRectOf 认 null）");
	ok(OPEN.includes("rect: tagEditorRectOf(box,"), "打开那一帧的落位仍由同一个纯函数现算（anchor 只是给之后的重算留着锚点）");
	const WRITE = stripComments(sliceFn("const writeTags = async (entryName, previousTags, tags) => {"));
	ok(WRITE.includes("const anchor = tagEdit && tagEdit.name === entryName ? tagEdit.anchor : undefined;"), "writeTags 先按【同名条目】取回 anchor（不认名目不带来历不明的锚点）");
	eq([...WRITE.matchAll(/setTagEdit\(\{[^\n]*\banchor\b[^\n]*\}\)/g)].length, 3, "busy=true／成功后／失败回滚三个 setTagEdit 都带上 anchor（保存那一瞬不会丢锚点跳位）");
	ok(WRITE.includes("const rect = tagEdit && tagEdit.name === entryName ? tagEdit.rect : undefined;"), "rect 的老纪律没被动：保存路径仍不重算落位（只有高度随内容走）");
	const onChangeLine = LINES[lineWith("{ ...draft, value: event.target.value")];
	ok(onChangeLine.includes("setTagEdit({ ...draft, value:"), "输入框 onChange 仍整体 spread 草稿 ⇒ rect 与 anchor 逐键自然留着（没有手挑键位重建草稿）");
	const spread = new Function("draft", "return { ...draft, value: \"typing\" };")({ name: "A", tags: ["x"], value: "", busy: false, rect: { left: 320, top: 608, width: 240, height: 86, flipped: true }, anchor: { left: 320, top: 700 } });
	eqJ([spread.rect.height, spread.anchor.top], [86, 700], "模型钉：{ ...draft, value } 之后 rect（含测得高度）与 anchor 逐键不丢");
	const draftLine = stripComments(LINES[lineWith("const tagDraft = (entry) =>")]);
	ok(draftLine.includes("value: \"\"") && !draftLine.includes("anchor:"), "tagDraft 的兜底草稿不含 anchor：没打开过就没有锚点，测量那侧退缺省高，不发明锚点");
}
{
	/* 端到端（§3 那套 harness 真跑）：openTags 存的 anchor 一路活到 busy／成功／回滚三步。 */
	const anc = buildTagFns(null);
	anc.f.openTags({ name: "krea2-t2i", tags: ["a"] });
	const o = anc.f.current();
	eqJ([o.anchor.left, o.anchor.top, o.anchor.bottom, o.anchor.height], [320, 700, 744, 44], "openTags 之后草稿带 anchor＝标签按钮那一格现量矩形（0.8.7 重算 rect 就靠它）");
	eq(o.rect.height, T.TAG_PANEL_H, "打开那一帧还没量 ⇒ 先按缺省期望高落位（44），真实内容高由测量 effect 在 paint 前那一拍补上");
	anc.f.removeTag({ name: "krea2-t2i", tags: ["a"] }, "a");
	await settle();
	const written = anc.seen.states.slice(1);
	eq(anc.seen.states.length, 3, "这一串状态＝openTags 一次 ＋ 保存两步（busy→结果）：保存路径仍是两步 setTagEdit，没多一步");
	eqJ(written.map((s) => s.busy), [true, false], "保存两步的 busy 序列＝[true,false]（成功路径与 0.8.6 同形）");
	ok(written.every((s) => s.anchor && s.anchor.top === 700 && s.anchor.left === 320), "busy 与成功后两步都带同一个 anchor ⇒ 内容高变了也能重算回原来那一格");
	ok(written.every((s) => JSON.stringify(s.rect) === JSON.stringify(o.rect)), "两步都带同一个 rect ⇒ 保存期间浮层不跳位（高度由测量那侧改，不由保存改）");
	const noAnchor = buildTagFns({ name: "cap", tags: [], value: "", busy: false, rect: null });
	noAnchor.f.addTag({ name: "cap", tags: [] }, "n1");
	await settle();
	eq(noAnchor.seen.states.length, 2, "无 anchor 的草稿走的是同一条写路径（两条状态）");
	ok(noAnchor.seen.states.every((s) => s.anchor === undefined), "草稿本来就没 anchor ⇒ 不发明锚点：带过去的仍是 undefined（tagEditorRectOf 认 null ⇒ 退边距处那条最小面板）");
}
{
	/* 收敛模型：把这条 effect 的骨架（量一次 → 比较四值 → 不同才 set）照抄着跑一遍。
	   rect 从缺省 44 起步，必须在有限步内停住 —— 否则真机上 React 会因依赖里的 tagEdit 反复唤起它。 */
	const a2c = { left: 320, top: 700, bottom: 744, width: 30, height: 44 };
	let draft = { name: "A", tags: ["x"], anchor: a2c, rect: T.tagEditorRectOf(a2c, { width: 1440, height: 800 }) };
	const panel = { scrollHeight: 84, borderTopWidth: "1px", borderBottomWidth: "1px" };
	let runs = 0;
	for (let i = 0; i < 10; i += 1) {
		runs += 1;
		const wanted = T.tagPanelBoxHOf(panel.scrollHeight, Number.parseFloat(panel.borderTopWidth), Number.parseFloat(panel.borderBottomWidth));
		const next = T.tagEditorRectOf(draft.anchor || null, { width: 1440, height: 800 }, { height: wanted });
		const prev = draft.rect || {};
		if (next.left === prev.left && next.top === prev.top && next.width === prev.width && next.height === prev.height) break;
		draft = { ...draft, rect: next };
	}
	eq(runs, 2, "两轮就停住：第 1 轮把 44 改成真实内容高 86，第 2 轮四值全同 ⇒ 不再 setState（不自激成无限循环）");
	eq(draft.rect.height, 86, "收敛后的 rect.height 就是内容高 86（scrollHeight 84 ＋ 边框 2）");
	eq(draft.rect.top, 608, "收敛后的上沿 608＝700-6-86 ⇒ 长高之后仍按同一套算术上翻，不覆盖标签按钮");
	ok(T.tagEditorStyleOf(draft.rect).maxHeight >= panel.scrollHeight + 2, `收敛后的 maxHeight（${T.tagEditorStyleOf(draft.rect).maxHeight}）≥ scrollHeight＋边框 ⇒ 面板里那条滚动条消失（用户截图里那条白条）`);
}

if (fails.length) {
	console.log(`FAIL — ${fails.length} 条不过（共 ${passed + fails.length} 条）`);
	fails.forEach((f) => console.log(`  · ${f}`));
	process.exitCode = 1;
} else {
	console.log(`verify-drawer-tags: ${passed} 条断言全过（0.8.6 t4 标签编辑器＝网格外视口级 fixed ＋ 落位纯函数（首行/末行/矮视口/退化态＋147 格 containment）＋ 上限 8 与 meta 失败回滚真跑 ＋ 0.8.7 BUG② 按真实内容高自适应：scrollHeight＋边框换算、{height:内容高} 三态、maxHeight 无写死 height、anchor 通道端到端、effect 收敛两轮停住）`);
}
