#!/usr/bin/env node
/* verify-pick-no-tag —— 0.8.1 需求 2.3（t3）：提示词文本绝不许改变工作流选型。
   真机事故（勘探日志 session-e12b670e）：用户说「画面中不要带有UI」，pick.js 的 tag 分支把这句
   跟 qwen2.1 的 tags:["UI","透明通道"] 按 token 匹配上了，于是选了这张不吃 aspectRatio 的条目，
   下一步（日志第 31 行）就报 aspectRatio 不适用；模型自己在第 34 行的 reasoning 也承认是被
   token matcher 命中了 UI 标签。用户口径（m00149 转述原话）：「这套命中机制早就该舍弃，不稳定也无法判语义」。
   所以本套件钉的是【行为】：
     1) 真机那句事故提示词，今天必须仍选 ★（image kind 的 order 最小条目），且 pickVia="default"；
     2) 判别式必须活着 —— 同一句提示词喂给 tagsHit 仍然算命中（函数没废），但选型不看它；
     3) 合成夹具把 order 差拉到 899，tag 分支一旦被接回必红（真机 order 差太小，不够狠）；
     4) pickVia 只剩 requested / name / default 三档，结果里没有 pickTag 键；显式点名与名字档照旧可用；
     5) 对四个 kind 做提示词不变性扫描：换任何 tag 文本，name/order 一字不差。
   跑法：node tests/verify-pick-no-tag.mjs（离线；只读真机 store，写盘只进 os.tmpdir() 的 mkdtemp）。 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createWorkflowStore } from "../lib/workflows.js";
import { candidatesFor, pickWorkflow, tagsHit } from "../lib/pick.js";
/* 0.9.5 t21：§1/§2 拿「随包那批条目」当选型现场，原来读的是【工作区活 store/】——用户在 ComfyUI 面板
   重命名一次条目（qwen2.1 → *_home 那一族改名），这里就从「选中的不是 ★」变成「条目根本不在」，
   红的不是选型逻辑而是运行副本。改成读 tests/fixtures/0.9.5-bundled-data 的冻结出厂夹具。 */
import { FIXTURE_STORE_DIR, fixtureLiveDriftNote, fixtureSelfCheck } from "./fixtures/0.9.5-bundled-data/bundled-fixture.mjs";

const BUNDLE_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const QUIET = () => {};
let pass = 0;
let fail = 0;
const eq = (got, want, label) => { if (got === want) { pass += 1; return true } fail += 1; console.log(`FAIL ${label}\n  期望: ${JSON.stringify(want)}\n  实得: ${JSON.stringify(got)}`); return false };
const ok = (cond, label) => eq(!!cond, true, label);
const eqJson = (got, want, label) => { const a = JSON.stringify(got), b = JSON.stringify(want); if (a === b) { pass += 1; return true } fail += 1; console.log(`FAIL ${label}\n  期望: ${b}\n  实得: ${a}`); return false };
const throwsWith = (fn, needle, label) => {
	try { const got = fn(); fail += 1; console.log(`FAIL ${label}（没抛错，返回 ${JSON.stringify(got)}）`); return false } catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		if (msg.includes(needle)) { pass += 1; return true }
		fail += 1; console.log(`FAIL ${label}\n  报错里该含「${needle}」，实得「${msg}」`);
		return false;
	}
};

/* 名字档（nameStems）是合法通道，所以造 tag 诱饵提示词时必须避开任何条目名的词元，
   否则「选中的不是 ★」可能是名字档命中，而不是 tag 接回来了 —— 那这条断言就失去意义。
   这里按 lib/pick.js 的口径（MIN_NAME_STEM=3、按分隔切词、词元的字母前缀）在测试侧独立算一遍词元，
   只用来自证提示词干净，不参与选型。 */
function stemsOfEntryName(name) {
	const stems = new Set();
	for (const token of String(name).toLowerCase().split(/[^a-z0-9.]+/)) {
		if (token.length >= 3) stems.add(token);
		const alpha = /^[a-z]+/.exec(token)?.[0] ?? "";
		if (alpha.length >= 3) stems.add(alpha);
	}
	return [...stems];
}
const stemFree = (prompt, rows) => stemsOfAll(rows).every((stem) => !String(prompt).toLowerCase().includes(stem));
const stemsOfAll = (rows) => [...new Set(rows.flatMap((row) => stemsOfEntryName(row.name)))];

/* 夹具自检：这一节的判定完全建立在「出厂那批条目」上，先把夹具钉住（缺文件/字节变了都要点名）。 */
const fxCheck = fixtureSelfCheck();
ok(fxCheck.ok, `夹具自检：tests/fixtures/0.9.5-bundled-data 的 ${fxCheck.files} 枚逐字节对得上清单（${fxCheck.problems.slice(0, 3).join("；") || "无异常"}）`);
/* 工作区那份 store/ 是运行副本，被面板改过就提示一句（纯信息，不参与判定，也不许拿它当事实）。 */
for (const driftNote of fixtureLiveDriftNote(BUNDLE_DIR)) console.log(`NOTE: ${driftNote}`);
const realStore = createWorkflowStore(FIXTURE_STORE_DIR, { log: QUIET });
const realRows = realStore.list();
const tinyGraph = { "1": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } } };

/* ---------------- §1 真机那句事故提示词：今天必须仍选 ★ ---------------- */
const ACCIDENT = "画面中不要带有UI";
const imageStar = candidatesFor(realStore, "image")[0];
ok(imageStar?.name === "image_minimax_h3_image_t2i", `§1 真机 image kind 的 ★（order 最小）就是 ${imageStar?.name}（这条是本段断言的地基，面板顺序变了要一并更新）`);
ok(stemFree(ACCIDENT, realRows.filter((row) => row.kind === "image")), "§1 自证：事故提示词里不含任何 image 条目名的词元（所以选中的不是名字档）");
const accident = pickWorkflow({}, "image", undefined, ACCIDENT, realStore);
eq(accident.name, imageStar.name, `§1 真机回归（session-e12b670e seq24→31）：「${ACCIDENT}」不再改选，仍走 ★ ${imageStar.name}`);
eq(accident.pickVia, "default", "§1 未点名的选型标 default（0.8.1 起这是唯一的兜底档）");
eq(accident.order, imageStar.order, "§1 选中的确实是 order 最小那条");
/* 判别式必须活着：同一句话 tagsHit 仍然算命中 —— 函数本体没废（真值表在 verify-rebuilt-taskc-index.mjs §6a），
   废的是「拿它去选型」。如果哪天 tagsHit 也不再命中，上面那条正例就失去证明力。 */
eqJson(tagsHit(imageStar.tags.length ? imageStar.tags : ["UI", "透明通道"], ACCIDENT), ["ui"], "§1 判别式活着：tagsHit 对这句仍按「UI」计分（选型不看它，不是它不算了）");
const qwen = realStore.get("qwen2.1");
eqJson(qwen?.tags, ["UI", "透明通道"], "§1 真机 qwen2.1 仍带 tags 元数据（只是不参与选型，inspect 里照旧透出）");

/* ---------------- §2 真机每个 tag 各扫一遍：命中语料绝不改选 ★ ---------------- */
for (const row of realRows) {
	if (!Array.isArray(row.tags) || row.tags.length === 0) continue;
	const star = candidatesFor(realStore, row.kind)[0];
	for (const tag of row.tags) {
		const prompt = `请只按「${tag}」这个说法出图`;
		if (!stemFree(prompt, realRows.filter((r) => r.kind === row.kind))) {
			ok(true, `§2 跳过诱饵「${tag}」：它含条目名词元，换语料再测（不算失败，只是这条无证明力）`);
			continue;
		}
		const hits = tagsHit(row.tags, prompt);
		ok(hits.length > 0, `§2 判别式活着：${row.name} 的 tag「${tag}」在这句提示词里仍被 tagsHit 记为命中`);
		const picked = pickWorkflow({}, row.kind, undefined, prompt, realStore);
		eq(picked.name, star.name, `§2 提示词命中 ${row.name} 的 tag「${tag}」→ 仍选 ${row.kind} 的 ★ ${star.name}（绝不因为 tag 改选）`);
		eq(picked.pickVia, "default", `§2 「${tag}」这条路的 pickVia 是 default（不是 name，更不是已废弃的 tag）`);
		if (row.name !== star.name) eq(picked.name !== row.name, true, `§2 被 tag 命中的 ${row.name} 这次没有被选中`);
	}
}

/* ---------------- §3 合成判别式：order 差 899，tag 分支接回必红 ---------------- */
const tmpRoot = mkdtempSync(join(tmpdir(), "t3-no-tag-"));
try {
	const fxDir = join(tmpRoot, "store");
	mkdirSync(fxDir, { recursive: true });
	const fx = createWorkflowStore(fxDir, { log: QUIET });
	fx.save({ name: "fx-star", kind: "image", graph: tinyGraph, bindings: [], defaults: {}, tags: ["UI", "透明通道", "图标"], order: 1 });
	fx.save({ name: "fx-mid", kind: "image", graph: tinyGraph, bindings: [], defaults: {}, tags: ["图标"], order: 500 });
	fx.save({ name: "fx-tagged", kind: "image", graph: tinyGraph, bindings: [], defaults: {}, tags: ["UI", "透明通道", "图标"], order: 900 });
	const baits = ["UI", "透明通道", "图标", "画一组透明通道的图标，不要UI", "flat icon, UI, 透明通道"];
	for (const bait of baits) {
		ok(stemFree(bait, fx.list()), `§3 自证：诱饵「${bait}」不含夹具条目名的词元`);
		const picked = pickWorkflow({}, "image", undefined, bait, fx);
		eq(picked.name, "fx-star", `§3 命中最多 tag 的提示词「${bait}」仍选 order 最小的 fx-star（tag 计分不参与）`);
		eq(picked.pickVia, "default", `§3 「${bait}」→ pickVia=default`);
		ok(tagsHit(["UI", "透明通道", "图标"], bait).length > 0, `§3 判别式活着：「${bait}」在 tagsHit 里确实计分`);
	}
	/* 反向：提示词里出现条目名的词元 —— 名字档【仍然】合法命中，说明删的只有 tag 档，没有顺手砍掉名字档。 */
	const byName = pickWorkflow({}, "image", undefined, "用 fx-tagged 出图", fx);
	eq(byName.name, "fx-tagged", "§3 名字档仍然可用：提示词里写出条目名 → 选它（0.8.1 没砍名字档）");
	eq(byName.pickVia, "name", "§3 名字档标 name");

	/* ---------------- §4 三档形状：pickVia 只剩 requested / name / default ---------------- */
	const keys = pickWorkflow({}, "image", "fx-star", "", fx);
	eq(keys.pickVia, "requested", "§4 显式点名走 requested");
	eqJson(Object.keys(keys).sort(), ["bindings", "defaults", "json", "kind", "name", "order", "pickVia", "settings", "source", "tags"], "§4 pick 结果里没有 pickTag 键（tag 档连标记一起删除；settings 是 t1/2.4 带出的条目档）");
	ok(!Object.keys(keys).includes("pickTag"), "§4 pickTag 这个键在任何分支下都不再产生");
	eq(pickWorkflow({}, "image", undefined, "", fx).pickVia, "default", "§4 空提示词走 default");
	throwsWith(() => pickWorkflow({}, "image", "fx-does-not-exist", "UI", fx), "fx-does-not-exist", "§4 点名不存在的条目仍抛错并把可用名字列出来（不因废弃 tag 而放松校验）");
	throwsWith(() => pickWorkflow({}, "edit", "fx-star", "", fx), "fx-star", "§4 点名 kind 不符仍抛错（错误里点名条目）");
	eq(pickWorkflow.length, 3, "§4 签名保持：promptText 参数仍在（只是不参与选型），前三个必填参数没挪位置");

	/* ---------------- §5 提示词不变性扫描（真机四个 kind） ---------------- */
	const SWEEP = ["", "UI", "透明通道", "超高分辨率", "画面中不要带有UI", "带 UI 的图标", "highres 透明通道 UI"];
	for (const kind of ["image", "edit", "video", "tts"]) {
		const star = candidatesFor(realStore, kind)[0];
		if (!star) continue;
		for (const prompt of SWEEP) {
			const picked = pickWorkflow({}, kind, undefined, prompt, realStore);
			eq(picked.name, star.name, `§5 ${kind}：提示词「${prompt}」下的选择与空提示词一致（${star.name}）`);
			eq(picked.pickVia, "default", `§5 ${kind}：「${prompt}」标 default`);
		}
	}

	/* ---------------- §6 源码侧：mark 只剩三档，pick 体内不碰 tagsHit ---------------- */
	const PICK_SRC = (await import("node:fs")).readFileSync(join(BUNDLE_DIR, "lib", "pick.js"), "utf8");
	const bodyStart = PICK_SRC.indexOf("export function pickWorkflow(");
	const bodyEnd = PICK_SRC.indexOf("\n}\n", bodyStart);
	const BODY = PICK_SRC.slice(bodyStart, bodyEnd);
	ok(bodyStart >= 0 && bodyEnd > bodyStart, "§6 pickWorkflow 的函数体切得出来（切片锚点还在）");
	ok(!BODY.includes("tagsHit("), "§6 pickWorkflow 体内不再调用 tagsHit（接回去就是把真机事故装回来）");
	ok(!BODY.includes("tokensOf("), "§6 pickWorkflow 体内也不自己切提示词词元");
	ok(!/", tag"\)/.test(BODY), "§6 体内不存在 mark(..., \"tag\") 这一档");
	eqJson([...BODY.matchAll(/mark\((?:[^()]|\([^)]*\))*?, "([a-z]+)"\)/g)].map((m) => m[1]).sort(), ["default", "name", "requested"], "§6 体内的选型标记恰好三档（default/name/requested；含 mark(storedEntry(stored), ...) 这种带嵌套括号的一档）");
	ok(PICK_SRC.includes("export function tagsHit(") && PICK_SRC.includes("export function tokensOf("), "§6 两个纯函数本体仍导出（废的是行为，不是把真值表测试饿死）");
	ok(/pickVia: "requested" \| "name" \| "default"/.test(PICK_SRC), "§6 JSDoc 里的 pickVia 取值已是三档（文档与实现同步）");

	console.log(`\nverify-pick-no-tag: ${pass} +, ${fail} -`);
	process.exit(fail === 0 ? 0 : 1);
} finally {
	rmSync(tmpRoot, { recursive: true, force: true });
}
