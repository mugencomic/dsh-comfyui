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

	证据级别：离线源码切片 ＋ 把纯函数与标签读写函数喂进 new Function 真跑（首行／末行／矮视口／退化态 ＋
	147 格 containment 扫描 ＋ 上限 8 与失败回滚的调用序列）＋ DOM 形状与挂载点钉。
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
const T = new Function(`${PURE_HEAD}\n${PURE_STYLE}\n; return { TAG_VIEWPORT_PAD, TAG_PANEL_GAP, TAG_PANEL_MIN_W, TAG_PANEL_MIN_H, TAG_PANEL_H, tagNum, tagEditorRectOf, tagEditorStyleOf };`)();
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

if (fails.length) {
	console.log(`FAIL — ${fails.length} 条不过（共 ${passed + fails.length} 条）`);
	fails.forEach((f) => console.log(`  · ${f}`));
	process.exitCode = 1;
} else {
	console.log(`verify-drawer-tags: ${passed} 条断言全过（0.8.6 t4 标签编辑器＝网格外视口级 fixed ＋ 落位纯函数（首行/末行/矮视口/退化态＋147 格 containment）＋ 上限 8 与 meta 失败回滚真跑）`);
}
