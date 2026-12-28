/* verify-no-bare-style-props.mjs — 0.7.0 t10（C1b 资产托盘）附带的一条回归钉：h("tag", { … }) 的样式必须装在 style 里。
   现场根因（队长 m01180 裁成真阻断）：托盘根节点那一度写成
	   `{ display: "flex", flexDirection: "column", gap: "10px", padding: "10px", minHeight: 0, flex: "1 1 auto" }`
   —— `style:` 包装键被删了。client/index.js:28 是 `const h = React.createElement`，只有 style 这个 prop 会进 CSS，
   落在 props 第一层的 display/flex/minHeight 只是无效的 DOM 属性：根节点变成普通块级 div，不做高度分配，
   里面那层 overflowY:auto 就没有可绑的高度，滚动条永远不出来 —— 于是「卡片被裁切且没有滚动条」的现场问题看着修了、其实没修。
   文本断言（includes('flex: "1 1 auto"')）对这种失效完全无感，所以这里做全文件的结构扫描：
   任何 h( 调用的 props 第一层出现 CSS 键却没有 style 包装，就判红。
   自证：套件自己内置「坏形态」样例，扫描器必须抓到它（负控），否则扫描器本身是瞎的。
   离线：零网络、零落盘（只读 client/index.js 与本目录）。 */
import fs from "node:fs";
import path from "node:path";
import url from "node:url";

const here = path.dirname(url.fileURLToPath(import.meta.url));
const ROOT = path.join(here, "..");

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected), `${what}（期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}）`);

/* ---------- 扫描器：注释/字符串屏蔽 + h("tag", { props }) 的 props 第一层键 ---------- */
const maskComments = (s) => {
	/* 只屏蔽注释（长度守恒，行号与切片索引都不漂移）；字符串保留 —— props 里的键都是普通标识符，
	   字符串里出现的 "display" 之类不会被当成第一层键（我们把整段字符串从键扫描里剔掉）。 */
	const out = s.split("");
	let i = 0;
	while (i < s.length) {
		const c = s[i];
		if (c === "/" && s[i + 1] === "/") {
			while (i < s.length && s[i] !== "\n") out[i++] = " ";
			continue;
		}
		if (c === "/" && s[i + 1] === "*") {
			while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) out[i++] = " ";
			out[i++] = " ";
			out[i++] = " ";
			continue;
		}
		i += 1;
	}
	return out.join("");
};
const maskStrings = (s) => {
	/* 把 "…"、'…'、`…`（含 ${} 里的代码保留为原样）之外的内容清成空格，长度守恒。 */
	const out = s.split("");
	const blank = (from, to) => {
		for (let k = from; k < to && k < out.length; k += 1) if (out[k] !== "\n") out[k] = " ";
	};
	let i = 0;
	while (i < s.length) {
		const c = s[i];
		if (c === '"' || c === "'") {
			let j = i + 1;
			while (j < s.length && s[j] !== c) {
				if (s[j] === "\\") j += 1;
				j += 1;
			}
			blank(i, Math.min(j + 1, s.length));
			i = j + 1;
			continue;
		}
		if (c === "`") {
			/* 模板字面量：整段清掉，但 ${…} 里的代码留着（里面可能又开了一个 h(...)）。 */
			let j = i + 1;
			out[i] = " ";
			while (j < s.length) {
				if (s[j] === "\\") {
					out[j] = " ";
					if (j + 1 < s.length) out[j + 1] = " ";
					j += 2;
					continue;
				}
				if (s[j] === "`") {
					out[j] = " ";
					j += 1;
					break;
				}
				if (s[j] === "$" && s[j + 1] === "{") {
					out[j] = " ";
					j += 1;
					out[j] = " ";
					j += 1;
					let depth = 1;
					while (j < s.length && depth > 0) {
						if (s[j] === "{") depth += 1;
						else if (s[j] === "}") {
							depth -= 1;
							if (depth === 0) {
								out[j] = " ";
								j += 1;
								break;
							}
						}
						j += 1;
					}
					continue;
				}
				out[j] = " ";
				j += 1;
			}
			i = j;
			continue;
		}
		i += 1;
	}
	return out.join("");
};
const matchPair = (s, openIdx) => {
	/* 从 ( { [ 走到配对闭符。调用方给的是「注释已屏蔽、字符串保留」的文本，
	   所以这里必须自己跳过引号字符串 —— 字符串里可能有不配对的括号（中文全角括号没事，半角就出事）。 */
	const open = s[openIdx];
	const close = { "(": ")", "{": "}", "[": "]" }[open];
	if (!close) return -1;
	let depth = 0;
	for (let i = openIdx; i < s.length; i += 1) {
		const c = s[i];
		if (c === '"' || c === "'" || c === "`") {
			i += 1;
			while (i < s.length && s[i] !== c) {
				if (s[i] === "\\") i += 1;
				i += 1;
			}
			continue;
		}
		if (c === open) depth += 1;
		else if (c === close) {
			depth -= 1;
			if (depth === 0) return i;
		}
	}
	return -1;
};
const topKeys = (body) => {
	/* body = 对象字面量去掉外层花括号的内容（已 mask）；只取第一层的 `key:`。 */
	const keys = [];
	let depth = 0;
	for (let i = 0; i < body.length; i += 1) {
		const c = body[i];
		if (c === "{" || c === "(" || c === "[") depth += 1;
		else if (c === "}" || c === ")" || c === "]") depth -= 1;
		else if (depth === 0 && /[A-Za-z_$]/.test(c)) {
			const m = /^[A-Za-z_$][\w$]*/.exec(body.slice(i));
			if (!m) continue;
			const after = body.slice(i + m[0].length).match(/^\s*:/);
			if (after) keys.push(m[0]);
			i += m[0].length - 1;
		}
	}
	return keys;
};
/* 一份足够覆盖本项目用到的 CSS 属性名清单（camelCase）。判红只看「第一层出现这些键且没有 style」。
   注意故意不含 width / height / opacity / transform / filter / clipPath —— 这几个在 <img>/<svg> 上是合法的
   DOM/SVG 属性（React 直接当 attribute 透传），把它们收进来会误报一片，反而把这条钉变成噪音。 */
const CSS_KEYS = new Set([
	"alignItems", "animation", "appearance", "aspectRatio", "backdropFilter", "background", "backgroundColor", "backgroundImage", "border", "borderBottom", "borderColor", "borderLeft", "borderRadius", "borderRight", "borderTop", "borderWidth", "bottom", "boxSizing", "caretColor", "clear", "color", "columnGap", "columns", "cursor", "direction", "display", "flex", "flexBasis", "flexDirection", "flexFlow", "flexGrow", "flexShrink", "flexWrap", "float", "font", "fontFamily", "fontSize", "fontStyle", "fontWeight", "gap", "gridArea", "gridColumn", "gridTemplate", "gridTemplateAreas", "gridTemplateColumns", "gridTemplateRows", "justifyContent", "left", "letterSpacing", "lineHeight", "listStyle", "margin", "marginBottom", "marginLeft", "marginRight", "marginTop", "maxHeight", "maxWidth", "minHeight", "minWidth", "objectFit", "order", "outline", "overflow", "overflowX", "overflowY", "padding", "paddingBottom", "paddingLeft", "paddingRight", "paddingTop", "pointerEvents", "position", "resize", "rowGap", "scrollBehavior", "textAlign", "textDecoration", "textOverflow", "textTransform", "top", "touchAction", "transformOrigin", "transition", "transitionDelay", "transitionDuration", "userSelect", "verticalAlign", "visibility", "whiteSpace", "wordBreak", "zIndex",
]);
const scanBareStyleProps = (raw) => {
	/* 头（`h("div", {`）要在「屏蔽注释、保留字符串」的文本上扫 —— 字符串一起屏蔽会把标签名抹成空格，
	   正则就永远匹配不到（第一版就是这么瞎的）。只有取 props 第一层键时才把字符串清掉，
	   免得字符串值里出现的 display/flex 之类被误当成键。 */
	const code = maskComments(raw);
	const hits = [];
	const head = /\bh\(\s*(?:"([A-Za-z][\w-]*)"|'([A-Za-z][\w-]*)'|`([A-Za-z][\w-]*)`)\s*,\s*\{/g;
	let m;
	while ((m = head.exec(code))) {
		const braceOpen = head.lastIndex - 1;
		const braceClose = matchPair(code, braceOpen);
		if (braceClose < 0) continue;
		const keys = topKeys(maskStrings(code.slice(braceOpen + 1, braceClose)));
		const bare = keys.filter((k) => CSS_KEYS.has(k));
		if (bare.length && !keys.includes("style")) hits.push({ tag: m[1] ?? m[2] ?? m[3], bare, line: raw.slice(0, braceOpen).split("\n").length });
	}
	return hits;
};

/* ---------- 0) 扫描器自证：坏形态必须抓到（负控） ---------- */
const BAD = '{ display: "flex", flexDirection: "column", gap: "10px", padding: "10px", minHeight: 0, flex: "1 1 auto" }';
const BAD_SRC = `const h = React.createElement;\nconst panel = h(\n\t"div",\n\t${BAD}, // 根只负责高度分配\n\th("span", { ref: panelRef, style: { overflowY: "auto" } }, "x"),\n);\n`;
const goodHits = scanBareStyleProps(BAD_SRC);
eq(goodHits.length, 1, "自证：内置坏形态必须被扫到 1 处（否则扫描器是瞎的，后面所有绿都不作数）");
ok(goodHits[0]?.line === 4, "自证：坏形态报的行号对（第 4 行 = props 字面量那一行，不是 h( 那一行）");
eq(goodHits[0]?.tag, "div", "自证：坏形态报的是根 div");
ok(goodHits[0]?.bare.includes("flex") && goodHits[0]?.bare.includes("minHeight"), "自证：坏形态报出裸键 flex / minHeight");
/* 同一份文本补回 style: 包装键，就必须 0 处 —— 说明判红的是包装键本身，不是样式内容。 */
const FIXED_SRC = BAD_SRC.replace(BAD, '{ style: { display: "flex", flexDirection: "column", gap: "10px", padding: "10px", minHeight: 0, flex: "1 1 auto" } }');
eq(scanBareStyleProps(FIXED_SRC).length, 0, "自证：把 style: 键补回来就 0 处（红→绿的差别只在那个包装键）");
/* 命名样式常量（第一层是普通 JS 对象的合法写法）不得误报。 */
const NAMED = 'const mediaCardStyle = { position: "relative", display: "block", minHeight: 0 };\nconst card = h("div", { style: mediaCardStyle }, h("img", { src: assetRawSrcOf(p), onError }));\n';
eq(scanBareStyleProps(NAMED).length, 0, "自证：命名样式常量与 h(...) 正常 props 不误报（这条曾经用「行邻近」启发式时误报一片）");

/* ---------- 1) 真文件扫描：client/index.js 必须 0 处 ---------- */
const clientSrc = fs.readFileSync(path.join(ROOT, "client", "index.js"), "utf8");
const clientHits = scanBareStyleProps(clientSrc);
for (const hit of clientHits) console.error(`  client/index.js:${hit.line} <${hit.tag}> 裸键: ${hit.bare.join(", ")}`);
eq(clientHits.length, 0, "client/index.js 里没有第二处掉了 style: 包装键的 h(...)（0.7.0 现场那一处已修，这里防回归）");
ok(clientSrc.includes('const ASSET_TRAY_BASE_STYLE = { display: "flex", flexDirection: "column", gap: "10px", padding: "10px", minHeight: 0, flex: "1 1 auto" };') && clientSrc.includes("style: trayRootStyleOf(trayDropHot)"), "A1 根节点那条样式确实装在 style 里（1.0.0 t24 起六条样式在 ASSET_TRAY_BASE_STYLE 里、根的 props 读的是 trayRootStyleOf(trayDropHot) ⇒ 列向 flex + flex:1 1 auto + minHeight:0 一格没少）");
ok(clientSrc.includes("{ ref: panelRef, style: { overflowY: \"auto\""), "A1 滚动层的 overflowY:auto 也在 style 里（panelRef 挂在这一层）");
/* 结构求值那一层由 verify-assets-panel-ux.mjs §4 负责（它断 props 对象的形状）；这里只兜全文件的同类回归。 */

/* ---------- 结果 ---------- */
console.log(`\nverify-no-bare-style-props: ${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
console.log("ALL PASS");
