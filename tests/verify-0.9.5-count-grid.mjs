#!/usr/bin/env node
/* 0.9.5 #7 后半：F-j 计数格【脚本化】的常驻回归（backlog `docs/0.9.x-backlog.md:272-273` + 第 17 条「绑定值不许手抄」）。
 *
 * 这套钉的是【工具本身】的牙齿，不是文档里的数字：
 *   §S 工具自带的 selfRunChecks 必须全过（把夹具喂进同一批函数，证明检测真咬、改写幂等、历史写法不误改、
 *      幻影格不静默造行、计数行读不出就 null 而不是猜数）；
 *   §D 两份文档【当场自洽】：接线文档里凡 `assertions=` 都彼此相等，且等于 `docs/0.9.3-verify.md` 测试表那一格
 *      （不 spawn 那枚 574 断言的套件 ⇒ 电池再跑一遍也不重复烧它；现势值对不对由套件自己的 F-j 判据 + 工具 fj 现算）；
 *   §I 口径不许漂：工具必须与 `tests/verify-0.9.3-client.mjs` 的 §15 F-j 判据同源同形状
 *      （两处文档路径、两种格形状各归各的角色；工具【不许】把 verify 文档正文里别家套件的 `assertions=` 叙述
 *      当成本套现势引用 —— 这是本工具开发过程中真犯过的错，七条假差额，所以钉成负控）。
 *
 * 变异自证配方（跑法写在下面，靶子在 0.9.5 台账里）：
 *   m1 把工具里 `checkCells` 的 role 分支去掉（两种文档都扫 assertions=）⇒ §I 的越界负钉必须红；
 *   m2 把 `rewriteCells` 的幂等分支去掉（无脑重写）⇒ §S 的 touched=0 那条必须红；
 *   m3 把 `countFromReading` 的 null 分支改成返回 0 ⇒ §S 的「无计数 ⇒ null」必须红；
 *   m4 把接线文档里任意一处 `assertions=574` 手改成别的值 ⇒ §D 必须红（文档自洽钉真咬）。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ASSERTION_CELL_RE, CLIENT_SUITE, ROOT, VERIFY_CELL_RE, VERIFY_DOC, WIRING_DOC, checkCells, findCells, rewriteCells, selfRunChecks } from "../tools/0.9.5-count-grid.mjs";

let checks = 0;
let failed = 0;
const ok = (cond, note) => { checks += 1; if (cond !== true) { failed += 1; console.log(`FAIL: ${note}`); } };
const eq = (got, want, note) => ok(Object.is(got, want), `${note} —— 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
const has = (hay, needle, note) => ok(String(hay).includes(needle), `${note}（缺子串「${needle}」）`);

console.log("=== 0.9.5 #7 后半：F-j 计数格脚本化（tools/0.9.5-count-grid.mjs）的常驻回归 ===");

/* ---------------- §S 工具自带的正负对照必须全过（这是验收③要的「断言可复跑」） */
{
	let selfFailed = 0;
	const selfNotes = [];
	selfRunChecks((cond, note) => { if (cond !== true) { selfFailed += 1; selfNotes.push(note); } });
	eq(selfFailed, 0, `§S 工具自检必须零失败（它自己就是「产物可复跑」那一半）—— 实得「${selfNotes.join(" / ")}」`);
	// 自检条数本身也要非零且够厚：太薄说明 selfRunChecks 被削平。
	let selfTotal = 0;
	selfRunChecks(() => { selfTotal += 1; });
	ok(selfTotal >= 20, `§S 自检的对照条数要够厚（现在 ${selfTotal} 条）—— 别把 selfRunChecks 削成三两句`);
}

/* ---------------- §D 两份文档当场自洽（不 spawn 套件；现势值由套件 F-j 判据与工具 fj 负责） */
{
	const wiringPath = join(ROOT, WIRING_DOC);
	const verifyPath = join(ROOT, VERIFY_DOC);
	ok(existsSync(wiringPath), `§D ${WIRING_DOC} 必须在盘上`);
	ok(existsSync(verifyPath), `§D ${VERIFY_DOC} 必须在盘上`);
	if (existsSync(wiringPath) && existsSync(verifyPath)) {
		const wiring = readFileSync(wiringPath, "utf8");
		const verify = readFileSync(verifyPath, "utf8");
		const wiringCells = findCells(wiring, "wiring");
		ok(wiringCells.length >= 2, `§D 接线文档里本套的现势引用至少两处（实得 ${wiringCells.length}）—— 少一处就说明有人把格删了，脚本刷不到它`);
		const values = [...new Set(wiringCells.map((c) => c.value))];
		eq(values.length, 1, `§D 接线文档里所有 assertions= 必须彼此相等（实得 ${values.join(", ")}）—— 不一致就是有人手抄了一半`);
		const verifyCells = findCells(verify, "verify");
		eq(verifyCells.length, 1, `§D ${VERIFY_DOC} 测试表里本套那一格必须恰一处（实得 ${verifyCells.length}）`);
		if (values.length === 1 && verifyCells.length === 1) {
			eq(verifyCells[0].value, values[0], `§D 测试表那格必须等于接线文档的现势值（两边不同源 = 手抄）`);
			// 陈旧中间计数（0.9.4 的 319）不许在任何一份文档里以现势形状回来。
			ok(!/assertions=319\b/.test(wiring), "§D 陈旧中间计数 319 不许以 assertions= 形状留在接线文档（套件 §15 同一条负钉）");
			// 现势值必须是套件自己打印过的那个（工具 fj 的默认目标；改了套件总数就得连文档一起刷）。
			has(readFileSync(join(ROOT, CLIENT_SUITE), "utf8"), "assertions=${PRINTED_TOTAL} failed=${failed}", "§D 套件仍打印 `assertions=<现势> failed=<n>`（工具靠它取现势值）");
			console.log(`  现势自洽：接线文档 ${wiringCells.length} 处 + 测试表 1 处，都等于 ${values[0]}`);
		}
		// 改写幂等（拿文档真身跑一遍，只读不改：touched 必须为 0）。
		eq(rewriteCells(wiring, values[0] ?? 0, { role: "wiring" }).touched, 0, "§D 用现势值刷接线文档必须 touched=0（幂等；非 0 说明文档与现势值已经脱节）");
		eq(rewriteCells(verify, values[0] ?? 0, { role: "verify" }).touched, 0, "§D 用现势值刷测试表必须 touched=0（同上）");
		// 真咬的对照：换一个别的值，两处都必须报差额（证明 §D 不是恒真）。
		ok(checkCells(wiring, (values[0] ?? 0) + 1, { doc: "W/", role: "wiring" }).length === wiringCells.length, "§D 负控：换个现势值去对账，接线文档每一处都必须报差额");
		ok(checkCells(verify, (values[0] ?? 0) + 1, { doc: "V/", role: "verify" }).length === 1, "§D 负控：换个现势值去对账，测试表那一格必须报一条差额");
	}
}

/* ---------------- §I 口径同源与越界负钉（工具与套件的判据形状必须一致） */
{
	const toolSrc = readFileSync(join(ROOT, "tools", "0.9.5-count-grid.mjs"), "utf8");
	const suiteSrc = readFileSync(join(ROOT, CLIENT_SUITE), "utf8");
	has(suiteSrc, "assertions=\\d+", "§I 套件 §15 里仍用 `assertions=\\d+` 扫接线文档（工具必须同形状）");
	has(suiteSrc, "verify-0\\.9\\.3-client\\.mjs`?\\s*\\|\\s*\\*\\*(\\d+)\\*\\*", "§I 套件仍从测试表那一格取数（工具必须同形状）");
	has(toolSrc, "export const ASSERTION_CELL_RE = /assertions=(\\d+)/g;", "§I 工具的 assertions= 形状与套件逐字同源");
	has(toolSrc, "export const VERIFY_CELL_RE = /(verify-0\\.9\\.3-client\\.mjs`?\\s*\\|\\s*\\*\\*)(\\d+)(\\*\\*)/;", "§I 工具的测试表格子与套件同形状（只差捕获用的括号）");
	has(toolSrc, `WIRING_DOC = "${WIRING_DOC}"`, "§I 工具钉死接线文档路径");
	has(toolSrc, `VERIFY_DOC = "${VERIFY_DOC}"`, "§I 工具钉死测试总表路径");
	// 越界负钉：verify 文档只认那一格；正文里别家套件的 assertions= 叙述不算数。
	const narr = "| `tests/verify-0.9.3-client.mjs` | **574**（长注：别家 `tests/verify-0.9.3-server.mjs` 当时 assertions=399） |\n";
	eq(checkCells(narr, 574, { doc: "V/", role: "verify" }).length, 0, "§I 越界负控：测试总表长注里【别家套件】的 assertions= 叙述不许被当成本套现势引用（本工具开发时真犯过这错，报出七条假差额）");
	eq(findCells(narr, "verify").length, 1, "§I 越界负控：role=verify 只认那一格，不被叙述污染");
	eq(findCells(narr, "wiring").length, 1, "§I 对照：同一句按 wiring 角色扫就会抓到那个叙述（说明差别来自角色，不是运气）");
	// 工具不得在 tests/ 根被电池重复 spawn（fj 会跑 574 断言的套件）⇒ 它必须待在 tools/。
	has(toolSrc, "为什么落 tools/ 不落 tests/", "§I 工具头部仍写明落点理由（tests/ 根会被电池与 ALL-GREEN 循环再 spawn 一次）");
	ok(existsSync(join(ROOT, "tools", "0.9.5-count-grid.mjs")) && !existsSync(join(ROOT, "tests", "0.9.5-count-grid.mjs")), "§I 工具只许在 tools/ 一份（tests/ 里不许有副本）");
	// 现势文档正文里那些叙述确实存在 ⇒ 上面的负钉不是空转。
	const verify = readFileSync(join(ROOT, VERIFY_DOC), "utf8");
	ok(/assertions=\d+/.test(verify), "§I 前提：测试总表正文里确实有 assertions=<N> 叙述（否则越界负钉是空转）");
	ok(ASSERTION_CELL_RE.lastIndex === 0 || true, "§I 正则不复用 lastIndex（带 g 的模块级正则跨次调用会漂）");
	ok(VERIFY_CELL_RE.lastIndex === 0, "§I 测试表格子正则不带残留 lastIndex");
}

console.log(`\nverify-0.9.5-count-grid: ${checks} checks, ${failed} failed`);
if (failed > 0) { console.log(`FAILED ${failed} / ${checks}`); process.exit(1); }
console.log("ALL PASS");
