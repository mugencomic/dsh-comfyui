// 0.7.7 需求⑦ 第六次返工：客户端自报（boot 版本 + 拖动那份 File 的 name/type/size）
//
// 这条套件钉两半：
//   · 服务端 —— /comfyui/client-report 的环形表语义（上限、裁剪、字段清洗、默认 kind）与路由接线；
//   · 客户端 —— CLIENT_DIAG_VERSION 与 package.json 同源、reportClient 的落点、boot 与 drag 两处
//     上报都在（drag 那处必须晚于 `items.add`，也就是报的是真正送出去的那份 File）。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	CLIENT_REPORT_LIMIT,
	readClientReports,
	recordClientReport,
	resetClientReports,
} from "../lib/routes/status.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const clientSource = await readFile(join(root, "client/index.js"), "utf8");
const routeSource = await readFile(join(root, "lib/routes/status.js"), "utf8");
const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));

let checks = 0;
const ok = (condition, label) => {
	checks += 1;
	assert.ok(condition, label);
};

/* ---------- 服务端：环形表 ---------- */

resetClientReports();
ok(readClientReports().length === 0, "重置后环形表为空");
ok(CLIENT_REPORT_LIMIT === 32, `环形表上限是 32（实际 ${CLIENT_REPORT_LIMIT}）`);

const first = recordClientReport({ kind: "boot", version: "0.7.7", note: "ua" });
ok(readClientReports().length === 1, "记一行后长度是 1");
ok(typeof first.at === "number" && first.at > 0, "每行带时间戳");
ok(first.kind === "boot" && first.version === "0.7.7", "kind/version 原样保留");
ok(first.name === null && first.type === null && first.size === null, "没给的字段落成 null 而不是 undefined");

recordClientReport({ kind: "drag", name: "a_-preview.jpg", type: "image/jpeg", size: 123456 });
const dragRow = readClientReports()[1];
ok(dragRow.kind === "drag" && dragRow.type === "image/jpeg" && dragRow.size === 123456, "拖动行原样保留 type/size");
ok(readClientReports().length === 2, "两行都留着");

/* 脏输入不炸、被清洗 */
recordClientReport(null);
recordClientReport("nope");
const dirty = recordClientReport({ kind: 42, version: {}, name: 7, type: [], size: "abc", note: false });
ok(dirty.kind === "unknown", "非字符串 kind 落成 unknown");
ok(dirty.version === null && dirty.name === null && dirty.type === null && dirty.note === null, "非字符串字段落成 null");
ok(dirty.size === null, "非数字 size 落成 null");

const clipped = recordClientReport({
	kind: "k".repeat(80),
	name: "n".repeat(500),
	type: "t".repeat(200),
	note: "x".repeat(900),
	version: "v".repeat(80),
});
ok(clipped.kind.length === 24, `kind 截到 24 字符（实际 ${clipped.kind.length}）`);
ok(clipped.name.length === 200, `name 截到 200 字符（实际 ${clipped.name.length}）`);
ok(clipped.type.length === 80, "type 截到 80 字符");
ok(clipped.note.length === 300, "note 截到 300 字符");
ok(clipped.version.length === 40, "version 截到 40 字符");

/* 超过上限就丢最旧的 */
resetClientReports();
for (let index = 0; index < CLIENT_REPORT_LIMIT + 5; index += 1) recordClientReport({ kind: "drag", name: `n${index}` });
const ring = readClientReports();
ok(ring.length === CLIENT_REPORT_LIMIT, `环形表停在 ${CLIENT_REPORT_LIMIT} 行（实际 ${ring.length}）`);
ok(ring[0].name === "n5", "丢的是最旧五行");
ok(ring[ring.length - 1].name === `n${CLIENT_REPORT_LIMIT + 4}`, "最新一行在末尾");
ok(readClientReports() !== readClientReports(), "每次读回都是副本（外部改数组不影响环形表）");
const snapshot = readClientReports();
snapshot.length = 0;
ok(readClientReports().length === CLIENT_REPORT_LIMIT, "清空副本不影响内部状态");
resetClientReports();

/* ---------- 服务端：路由接线 ---------- */

ok(routeSource.includes("`${ROUTE_BASE}/client-report`"), "路由路径拼在 ROUTE_BASE 上");
ok(routeSource.includes("GET+POST /comfyui/client-report"), "路由带标签（guardRoute 的第二参）");
ok(routeSource.includes("await readJsonBody(req, res)"), "POST 用 readJsonBody 读体");
ok(routeSource.includes("recordClientReport(body)"), "POST 记进环形表");
ok(routeSource.includes("sendError(res, 405"), "非 GET/POST 回 405");
ok(routeSource.includes("sendJson(res, 200, { reports: readClientReports(), limit: CLIENT_REPORT_LIMIT })"), "GET 回 reports + limit");

/* ---------- 客户端：版本同源 ---------- */

const versionLine = clientSource.match(/const CLIENT_DIAG_VERSION = "([^"]+)";/);
ok(versionLine !== null, "客户端有 CLIENT_DIAG_VERSION 常量");
ok(versionLine[1] === pkg.version, `CLIENT_DIAG_VERSION 与 package.json 同源（${versionLine[1]} vs ${pkg.version}）`);
ok(
	clientSource.includes("version: CLIENT_DIAG_VERSION"),
	"__dshComfyDiag 的 version 用同一常量，不再各写一份字面量",
);
ok(
	!/__dshComfyDiag[\s\S]{0,400}?version: "0\.7\./.test(clientSource),
	"__dshComfyDiag 里没有残留的版本字面量",
);

/* ---------- 客户端：上报落点 ---------- */

ok(
	clientSource.includes('fetch("/comfyui/client-report", {'),
	"reportClient POST 到 /comfyui/client-report",
);
ok(clientSource.includes("keepalive: true"), "上报带 keepalive（拖动后立刻 unload 也不丢）");
ok(clientSource.includes('.catch(() => {})'), "上报失败静默");

const bootAt = clientSource.indexOf('kind: "boot"');
const diagAt = clientSource.indexOf("window.__dshComfyDiag");
ok(bootAt > 0, "客户端挂载时报 boot");
ok(diagAt > bootAt, "boot 上报在 __dshComfyDiag 之前（挂载即报，不依赖用户先敲诊断）");
ok(clientSource.includes('version: CLIENT_DIAG_VERSION,\n\t\t\t\t\t\tnote: typeof navigator'), "boot 行带 navigator UA 前缀");

const addAt = clientSource.indexOf("event.dataTransfer.items.add(file)");
const dragAt = clientSource.indexOf('kind: "drag"');
ok(addAt > 0 && dragAt > addAt, "drag 上报晚于 items.add —— 报的是真正塞进 DataTransfer 的那份 File");
ok(clientSource.includes("name: file.name,"), "drag 行带 file.name");
ok(clientSource.includes("type: file.type,"), "drag 行带 file.type（宿主分桶唯一依据）");
ok(clientSource.includes("size: file.size,"), "drag 行带 file.size");
ok(
	clientSource.includes('`item=${item.kind} shrunk=${shrunk ? "yes" : "no"} path=${item.name}`'),
	"drag 行 note 带 item.kind / shrunk / 资产名",
);

console.log(`verify-client-report: ${checks} checks passed（0.7.7 客户端自报：环形表语义 + boot/drag 两处上报 + 版本同源）`);
