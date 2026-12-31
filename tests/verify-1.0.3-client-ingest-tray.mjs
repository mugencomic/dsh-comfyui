#!/usr/bin/env node
/* tests/verify-1.0.3-client-ingest-tray.mjs — 1.0.3 需求7（客户端）：资产托盘上传非图片时不再出现红字。
 *
 * 需求原文（用户）：取消图片以外的资产上传到资产托盘时出现的红字；不要误导成「上传失败」。
 * 契约（docs/1.0.3-recon.md §7）：非图片那一项记成 skipped（reason 仍为既有钉死的 "unsupported-type"，以 skipped:true 区分），
 *   report.ok 只数【真失败】（ok!==true 且非 skipped）；总结句中性（「M 项不是图片，没有入库」）；渲染行 skipped 用普通文字色、
 *   容器不描红边；对话框附件托盘（attachTrayIntakeOf）既有行为一字不动。
 * 既有钉必须继续成立：tests/verify-1.0.0-assets-followup.mjs:212-227（reason 序列 ["unsupported-type","too-large"]、
 *   note 含「没有上传」「音视频请用宿主自己的文件附件」、跳过项 fetch 0 次）。
 * 手法：源码钉 + 复用既有切片（assetPathReferenceOf → t8 输入托盘注释）真求值 assetIngestFilesOf / assetIngestReportNoteOf / assetIngestNoticeTextOf。
 * 运行: node tests/verify-1.0.3-client-ingest-tray.mjs → 末行 ALL PASS
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLIENT = readFileSync(join(HERE, "..", "client", "index.js"), "utf8");

let assertions = 0;
const failures = [];
const ok = (what, cond, extra = "") => {
	assertions += 1;
	if (cond !== true) {
		const where = [...String(new Error().stack || "").matchAll(/verify-1\.0\.3-client-ingest-tray\.mjs:(\d+)/g)][1];
		failures.push(`FAIL${where ? ` (line ${where[1]})` : ""}: ${what}${extra === "" ? "" : ` —— ${extra}`}`);
		console.error(failures[failures.length - 1]);
	}
};
const eq = (what, actual, expected) => ok(what, Object.is(actual, expected), `期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const eqJson = (what, actual, expected) => ok(what, JSON.stringify(actual) === JSON.stringify(expected), `期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const has = (what, haystack, needle) => ok(what, typeof haystack === "string" && haystack.includes(needle), `缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(haystack)).slice(0, 300)}`);
const hasNot = (what, haystack, needle) => ok(what, typeof haystack === "string" && !haystack.includes(needle), `不该有 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(haystack)).slice(0, 300)}`);
const section = (title) => console.log(`\n== ${title}`);

const SLICE_START = "const assetPathReferenceOf = (path) => {";
const SLICE_END = "/* ---- /1.0.0 t8 输入托盘引用注入";
const a = CLIENT.indexOf(SLICE_START);
const b = CLIENT.indexOf(SLICE_END);
ok("切片锚点在（与 tests/verify-1.0.0-assets-followup.mjs 同一段）", a > 0 && b > a);
const H = new Function(
	"console",
	`${CLIENT.slice(a, b)}\nreturn { assetIngestFilesOf, assetIngestReportNoteOf, assetIngestSkippedNoteOf, assetIngestNoticeTextOf, ASSET_INGEST_SKIPPED_NOTE, ASSET_INGEST_ACCEPT };`,
)(console);

const mkFile = (name, type, size) => ({ name, type, size: size ?? 1024, arrayBuffer: async () => new Uint8Array(size ?? 1024).buffer });
const pngFetch = (calls) => async () => {
	calls.push(1);
	return { ok: true, status: 200, json: async () => ({ ok: true, path: "assets/v1/input/a.png" }) };
};

/* ---------- §1 源码钉：跳过项的记法 / 总结句 / 渲染 ---------- */
section("§1 源码钉：非图片记成 skipped（reason 仍 unsupported-type）、ok 只数真失败、渲染中性");
const gateAt = CLIENT.indexOf("note: assetIngestSkippedNoteOf(file)");
ok("非图片那一项的 note 来自中性说明函数", gateAt > 0);
const GATE = CLIENT.slice(gateAt - 220, gateAt + 60);
has("…带 skipped:true", GATE, "skipped: true");
has("…reason 仍是 unsupported-type（既有钉）", GATE, 'reason: "unsupported-type"');
has("…ok:false 仍保留（它确实没收下）", GATE, "ok: false");
has("总结句只把非 skipped 的算失败", CLIENT, 'const failed = outcomes.filter((o) => o.ok !== true && o.skipped !== true);');
has("…report.ok 只看真失败", CLIENT, "ok: outcomes.length > 0 && failed.length === 0");
has("…带 skippedCount", CLIENT, "skippedCount: skipped.length");
has("…带 failedCount", CLIENT, "failedCount: failed.length");
has("中性说明常量", CLIENT, 'ASSET_INGEST_SKIPPED_NOTE = "不是图片，没有上传、没有入库（音视频请用宿主自己的文件附件）"');
has("渲染行按 ok/skipped/failed 分档", CLIENT, '"data-asset-ingest-row": one.ok ? "ok" : one.skipped === true ? "skipped" : "failed"');
has("跳过行有诊断键", CLIENT, '"data-asset-ingest-skipped": one.skipped === true ? "1" : "0"');
has("跳过行用普通文字色，不描红", CLIENT, 'color: one.ok || one.skipped === true ? "var(--dsw-alias-label-secondary)" : "var(--dsw-alias-state-error-primary)"');
has("容器只在 report.ok===false 时描红（只有跳过项 ⇒ ok:true ⇒ 不描红）", CLIENT, 'ingestReport.ok === false ? "var(--dsw-alias-state-error-primary)" : "var(--dsw-alias-border-l1)"');
has("「插入到输入框」按钮仍只跟 ok&&path 走", CLIENT, '"data-asset-ingest-insert": "1"');

/* ---------- §2 行为：一批里只有非图片 ---------- */
section("§2 行为：只传非图片 ⇒ ok:true、0 次上传、总结句中性");
{
	const fetchCalls = [];
	const report = await H.assetIngestFilesOf([mkFile("clip.mp4", "video/mp4"), mkFile("ring.mp3", "audio/mpeg")], { sessionId: "s", fetchImpl: pngFetch(fetchCalls), readBytes: async (f) => f.arrayBuffer() });
	eq("整批 ok（没有任何东西出错，只是没东西可收）", report.ok, true);
	eq("…非图片一个字节都没发", fetchCalls.length, 0);
	eq("…两页都记成 skipped", report.outcomes.filter((o) => o.skipped === true).length, 2);
	eqJson("…reason 序列（既有钉）", report.outcomes.map((o) => o.reason), ["unsupported-type", "unsupported-type"]);
	eq("…failedCount 0", report.failedCount, 0);
	eq("…skippedCount 2", report.skippedCount, 2);
	eq("…总结句", report.note, "没有收到图片：2 项不是图片，没有入库。");
	for (const one of report.outcomes) {
		has(`${one.name}：说明含「没有上传」`, one.note, "没有上传");
		has(`${one.name}：说明含「音视频请用宿主自己的文件附件」`, one.note, "音视频请用宿主自己的文件附件");
		hasNot(`${one.name}：不出现「失败」`, one.note, "失败");
		hasNot(`${one.name}：不出现「没收下」`, one.note, "没收下");
		hasNot(`${one.name}：不解释机制（不提「插件收的类型」）`, one.note, "插件收的类型");
		hasNot(`${one.name}：不印 MIME 术语`, one.note, "video/mp4");
	}
	has("assetIngestNoticeTextOf（卡片标题那一句）也不说「没成」", H.assetIngestNoticeTextOf(report), "不是图片");
	hasNot("…标题句不含「没成」", H.assetIngestNoticeTextOf(report), "没成");
}

/* ---------- §3 行为：图片 + 非图片混传 ---------- */
section("§3 行为：图片 + 非图片混传 ⇒ 图片照常入库，非图片只占一句");
{
	const fetchCalls = [];
	const report = await H.assetIngestFilesOf([mkFile("a.png", "image/png"), mkFile("clip.mp4", "video/mp4"), mkFile("b.png", "image/png")], { sessionId: "s", fetchImpl: pngFetch(fetchCalls), readBytes: async (f) => f.arrayBuffer() });
	eq("整批 ok", report.ok, true);
	eq("…只上传了两张图片", fetchCalls.length, 2);
	eq("…收下 2 张", report.outcomes.filter((o) => o.ok === true).length, 2);
	eq("…跳过 1 项", report.skippedCount, 1);
	eq("…真失败 0", report.failedCount, 0);
	eq("…总结句", report.note, "已收下 2 张（字节未改）；1 项不是图片，没有入库。");
	const png = report.outcomes.find((o) => o.name === "a.png");
	eq("…图片那一项不带 skipped", png.skipped, undefined);
	has("…图片行能「插入到输入框」（有 path）", png.path, "assets/v1/input/a.png");
}

/* ---------- §4 行为：真失败照旧醒目（没被「跳过」吃掉） ---------- */
section("§4 行为：真失败（超大 / 服务端拒收）照旧算失败，与跳过分开记");
{
	const fetchCalls = [];
	const tooLarge = mkFile("huge.png", "image/png", 60 * 1024 * 1024);
	const report = await H.assetIngestFilesOf([mkFile("a.png", "image/png"), tooLarge, mkFile("clip.mp4", "video/mp4")], { sessionId: "s", fetchImpl: pngFetch(fetchCalls), readBytes: async (f) => f.arrayBuffer() });
	eq("有真失败 ⇒ 整批 ok:false", report.ok, false);
	eq("…真失败 1（超大那张）", report.failedCount, 1);
	eq("…跳过 1（视频）", report.skippedCount, 1);
	has("…总结句仍写「1 张没成」", report.note, "1 张没成");
	has("…总结句点名是哪一张", report.note, "huge.png");
	has("…跳过那句另起一段", report.note, "1 项不是图片，没有入库。");
	const huge = report.outcomes.find((o) => o.name === "huge.png");
	eq("…超大那张不是 skipped", huge.skipped, undefined);
	eq("…reason 仍是 too-large（既有钉）", huge.reason, "too-large");
	has("…说明含上限字节数（既有钉）", huge.note, "字节");
}
{
	const fetchCalls = [];
	const rejectFetch = async () => {
		fetchCalls.push(1);
		return { ok: false, status: 413, json: async () => ({ error: "too large" }) };
	};
	const report = await H.assetIngestFilesOf([mkFile("a.png", "image/png"), mkFile("clip.mp4", "video/mp4")], { sessionId: "s", fetchImpl: rejectFetch, readBytes: async (f) => f.arrayBuffer() });
	eq("服务端拒收 ⇒ ok:false", report.ok, false);
	eq("…真失败 1", report.failedCount, 1);
	eq("…跳过 1", report.skippedCount, 1);
}

/* ---------- §5 边界 ---------- */
section("§5 边界：只传图片 / 空批 / 总结句纯函数");
{
	const fetchCalls = [];
	const report = await H.assetIngestFilesOf([mkFile("a.png", "image/png")], { sessionId: "s", fetchImpl: pngFetch(fetchCalls), readBytes: async (f) => f.arrayBuffer() });
	eq("只传图片 ⇒ ok:true", report.ok, true);
	eq("…skippedCount 0", report.skippedCount, 0);
	eq("…总结句与 1.0.2 一字不差", report.note, "已收下 1 张（字节未改）");
	hasNot("…不提「不是图片」", report.note, "不是图片");
}
{
	const report = await H.assetIngestFilesOf([], { sessionId: "s", fetchImpl: pngFetch([]), readBytes: async (f) => f.arrayBuffer() });
	eq("空批 ⇒ ok:false", report.ok, false);
	eq("…总结句", report.note, "没收到任何文件");
}
{
	eq("纯函数：没有传入 failed/skipped 时自己按 outcomes 分", H.assetIngestReportNoteOf([{ name: "x.png", ok: true }, { name: "c.mp4", ok: false, skipped: true }]), "已收下 1 张（字节未改）；1 项不是图片，没有入库。");
	eq("纯函数：只传非数组 ⇒ 空批", H.assetIngestReportNoteOf(null), "没收到任何文件");
	eq("纯函数：跳过说明常量", H.assetIngestSkippedNoteOf({ type: "video/mp4" }), "不是图片，没有上传、没有入库（音视频请用宿主自己的文件附件）");
	eq("…accept 仍是 image/*（收下只存图片）", H.ASSET_INGEST_ACCEPT, "image/*");
}

/* ---------- §6 对话框附件托盘：一字不动 ---------- */
section("§6 对话框附件托盘（attachTrayIntakeOf）既有行为不受影响");
const trayStart = CLIENT.indexOf("const attachTrayIntakeOf = ");
ok("attachTrayIntakeOf 还在", trayStart > 0);
const TRAY = CLIENT.slice(trayStart, CLIENT.indexOf("\n\t\t/* 卡片缩略的图源", trayStart));
has("音视频仍只写「已放进对话框（这一项没有入库）。」", TRAY, 'note = "已放进对话框（这一项没有入库）。";');
has("其它类型仍只写「已放进对话框的 @ 引用。」", TRAY, 'note = "已放进对话框的 @ 引用。";');
has("入库仍只对 image 那一支调用（非图片不进 assetIngestFilesOf）", TRAY, 'kind === "image"');
hasNot("托盘话术里没有新加「不是图片」那句（两处文案各管各的）", TRAY, "ASSET_INGEST_SKIPPED_NOTE");
has("托盘总结句照旧", TRAY, "图片入库 ${ingested} 项，写进对话框 ${inserted} 条引用（都不自动发）");

console.log(`\n${failures.length === 0 ? "ALL PASS" : "FAILED"} (${assertions} assertions, ${failures.length} failures)`);
process.exit(failures.length === 0 ? 0 : 1);
