#!/usr/bin/env node
/* 1.0.3 需求③ —— 节点可用性检测路由 POST /comfyui/workflows/node-check。
 * 契约来源：docs/1.0.3-recon.md §3。要点：
 *   · 复用 inpaintChainProbe（一发 GET /object_info）；可达 ⇒ 200 ok:true definitive:true，按 NODE_KIT_PROJECTS
 *     算三项目 missing/installed + coreMissing（comfy-core 自带类缺失提示升级 ComfyUI）。
 *   · 不可达 ⇒ 502 ok:false definitive:false，note 用 probeUnreachableSentence 口径（绝不判缺：missing 一律空）。
 *   · instructionText 服务端拼好：含当前 baseUrl 原样 + 三仓库逐行 + 「装在 ComfyUI 那台机器上」；
 *     非 127.0.0.1/localhost/::1 ⇒ 附「服务不在本地，请到部署设备安装」。
 * 假 ComfyUI 只听 127.0.0.1:0；仓库 dev/ 夹具只读。跑法：node tests/verify-1.0.3-node-check.mjs → 末行 ALL PASS。 */

import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ROUTE_BASE } from "../lib/http.js";
import { registerWorkflowRoutes } from "../lib/routes/workflows.js";
import {
	INPAINT_CHAIN_KIT_CLASSES,
	NODE_KIT_CORE_CLASSES,
	NODE_KIT_PROJECTS,
	isLocalComfyHost,
	nodeCheckInstructionText,
	nodeKitProjectReport,
} from "../lib/inpaint-chain.js";
import { createWorkflowStore } from "../lib/workflows.js";

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const has = (haystack, needle, what) => ok(String(haystack).includes(needle), `${what} —— 文案缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(haystack))}`);

const scratch = [];
const mkTemp = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratch.push(dir);
	return dir;
};
const log = { warn: () => {}, info: () => {}, error: () => {} };

/* ---------- 假 ComfyUI：一发 GET /object_info 回答全部类（kit + core） -------------- */

const ALL_CLASSES = [...new Set([...INPAINT_CHAIN_KIT_CLASSES.goohai, ...INPAINT_CHAIN_KIT_CLASSES.layerstyle, ...NODE_KIT_CORE_CLASSES])];
const fake = { missing: new Set(), down: false, hits: 0 };
const fakeComfy = createServer((req, res) => {
	fake.hits += 1;
	if (fake.down) {
		res.writeHead(503, { "content-type": "text/plain" });
		res.end("service down");
		return;
	}
	const dict = {};
	for (const cls of ALL_CLASSES) {
		if (fake.missing.has(cls)) continue;
		dict[cls] = { input: { required: {} } };
	}
	res.writeHead(200, { "content-type": "application/json" });
	res.end(JSON.stringify(dict));
});
await new Promise((resolve) => fakeComfy.listen(0, "127.0.0.1", resolve));
const COMFY = `http://127.0.0.1:${fakeComfy.address().port}`;
const resetFake = () => {
	fake.missing = new Set();
	fake.down = false;
	fake.hits = 0;
};

function mount(wfStore, config = { baseUrl: COMFY, rewriteSavePath: false }) {
	const routes = new Map();
	registerWorkflowRoutes({ effect: (fn) => { fn(); } }, { register: (r) => routes.set(r.path, r) }, config, wfStore, null);
	const resFor = () => ({
		statusCode: 0,
		text: "",
		writeHead(status) { this.statusCode = status; },
		end(data) { this.text = data === undefined ? "" : String(data); },
	});
	const reqFor = (method, body) => ({
		method,
		[Symbol.asyncIterator]() {
			const it = [Buffer.from(JSON.stringify(body))][Symbol.iterator]();
			return { next: () => it.next() };
		},
	});
	return async (path, body = {}, method = "POST") => {
		const rec = routes.get(`${ROUTE_BASE}${path}`);
		if (rec === undefined) throw new Error(`路由没注册：${path}`);
		const res = resFor();
		await rec.handler(reqFor(method, body), res);
		return { status: res.statusCode, body: res.text === "" ? null : JSON.parse(res.text) };
	};
}
const NODECHECK = "/workflows/node-check";
const projectOf = (body, key) => body.projects.find((p) => p.key === key);

/* ---------- 1. 纯函数：项目归类表 / 本机判定 / 安装指令 ----------------------------- */

console.log("--- 1. 纯函数（NODE_KIT_PROJECTS / isLocalComfyHost / nodeCheckInstructionText）---");
eq(NODE_KIT_PROJECTS.length, 3, "三套第三方仓库");
eq(NODE_KIT_PROJECTS.map((p) => p.key).join(","), "goohai,layerstyle,kjnodes", "三项目 key 顺序");
has(NODE_KIT_PROJECTS[0].repoUrl, "github.com/goohai/Goohaitools-comfyui", "goohai 仓库地址");
has(NODE_KIT_PROJECTS[1].repoUrl, "github.com/chflame163/ComfyUI_LayerStyle", "layerstyle 仓库地址");
has(NODE_KIT_PROJECTS[2].repoUrl, "github.com/kijai/ComfyUI-KJNodes", "kjnodes 仓库地址");
ok(NODE_KIT_PROJECTS[2].requiredClasses.includes("ResizeImageMaskNode"), "kjnodes 提供 ResizeImageMaskNode");
ok(NODE_KIT_CORE_CLASSES.includes("ComfySwitchNode"), "ComfySwitchNode 归 comfy-core");
ok(NODE_KIT_CORE_CLASSES.includes("VAEDecode"), "VAEDecode 归 comfy-core");

eq(isLocalComfyHost("http://127.0.0.1:8188"), true, "127.0.0.1 是本机");
eq(isLocalComfyHost("http://localhost:8188"), true, "localhost 是本机");
eq(isLocalComfyHost("http://[::1]:8188"), true, "::1 是本机");
eq(isLocalComfyHost("http://192.168.50.10:8188"), false, "内网 IP 不是本机");
eq(isLocalComfyHost("not a url"), false, "坏 URL 不算本机");

const localInstr = nodeCheckInstructionText("http://127.0.0.1:8188");
has(localInstr, "http://127.0.0.1:8188", "本机指令含当前地址原样");
has(localInstr, "github.com/goohai/Goohaitools-comfyui", "指令含 goohai 仓库");
has(localInstr, "github.com/chflame163/ComfyUI_LayerStyle", "指令含 layerstyle 仓库");
has(localInstr, "github.com/kijai/ComfyUI-KJNodes", "指令含 kjnodes 仓库");
has(localInstr, "装在 ComfyUI 那台机器上", "指令说明装在 ComfyUI 那台机器");
ok(!localInstr.includes("服务不在本地"), "本机指令不带远程提示");
const remoteInstr = nodeCheckInstructionText("http://192.168.50.10:8188");
has(remoteInstr, "http://192.168.50.10:8188", "远程指令含当前地址原样");
has(remoteInstr, "服务不在本地", "远程指令附服务不在本地提示");
has(remoteInstr, "请到运行该 ComfyUI 的设备上装", "远程指令说明到部署设备安装");

// nodeKitProjectReport：null ⇒ 不判缺
const nullReport = nodeKitProjectReport(null);
eq(nullReport.definitive, false, "objectInfo=null ⇒ definitive:false");
eq(nullReport.coreMissing.length, 0, "null ⇒ coreMissing 空（不判缺）");
ok(nullReport.projects.every((p) => p.missing.length === 0), "null ⇒ 各项目 missing 空（不判缺）");
// 全齐
const fullDict = Object.fromEntries(ALL_CLASSES.map((c) => [c, {}]));
const fullReport = nodeKitProjectReport(fullDict);
eq(fullReport.definitive, true, "全齐 ⇒ definitive:true");
ok(fullReport.projects.every((p) => p.installed === true && p.missing.length === 0), "全齐 ⇒ 三项目 installed:true");
eq(fullReport.coreMissing.length, 0, "全齐 ⇒ coreMissing 空");
// 缺一枚 goohai
const missReport = nodeKitProjectReport(Object.fromEntries(ALL_CLASSES.filter((c) => c !== "GH_MaskCropV2").map((c) => [c, {}])));
const missGoohai = missReport.projects.find((p) => p.key === "goohai");
eq(missGoohai.installed, false, "缺 GH_MaskCropV2 ⇒ goohai installed:false");
ok(missGoohai.missing.includes("GH_MaskCropV2"), "goohai missing 点名 GH_MaskCropV2");

/* ---------- 2. 路由：全齐 ⇒ 200 --------------------------------------------------- */

console.log("--- 2. 路由全齐 ⇒ 200 ok:true definitive:true ---");
{
	resetFake();
	const wf = createWorkflowStore(mkTemp("dsh-103-nc-full-"), { log });
	const call = mount(wf);
	const res = await call(NODECHECK, {});
	eq(res.status, 200, "全齐返回 200");
	eq(res.body.ok, true, "ok:true");
	eq(res.body.definitive, true, "definitive:true");
	eq(res.body.baseUrl, COMFY, "回执带当前 baseUrl");
	eq(projectOf(res.body, "goohai").installed, true, "goohai installed:true");
	eq(projectOf(res.body, "layerstyle").installed, true, "layerstyle installed:true");
	eq(projectOf(res.body, "kjnodes").installed, true, "kjnodes installed:true");
	eq(res.body.coreMissing.length, 0, "coreMissing 空");
	has(res.body.instructionText, COMFY, "instructionText 含当前地址");
	has(res.body.instructionText, "github.com/kijai/ComfyUI-KJNodes", "instructionText 含三仓库");
	ok(!res.body.instructionText.includes("服务不在本地"), "本机地址不带远程提示");
	ok(fake.hits >= 1, "确实探了一发 /object_info");
}

/* ---------- 3. 路由：缺一枚第三方类 ⇒ 200 + missing ------------------------------- */

console.log("--- 3. 路由缺 GH_MaskCropV2 ⇒ 200 + goohai missing ---");
{
	resetFake();
	fake.missing = new Set(["GH_MaskCropV2"]);
	const wf = createWorkflowStore(mkTemp("dsh-103-nc-miss-"), { log });
	const call = mount(wf);
	const res = await call(NODECHECK, {});
	eq(res.status, 200, "可达仍 200（缺节点不是 HTTP 错）");
	eq(res.body.ok, true, "ok:true");
	eq(res.body.definitive, true, "definitive:true");
	const g = projectOf(res.body, "goohai");
	eq(g.installed, false, "goohai installed:false");
	ok(g.missing.includes("GH_MaskCropV2"), "goohai missing 含 GH_MaskCropV2");
	eq(projectOf(res.body, "layerstyle").installed, true, "layerstyle 仍齐");
	eq(projectOf(res.body, "kjnodes").installed, true, "kjnodes 仍齐");
}

/* ---------- 4. 路由：缺 comfy-core 类 ⇒ coreMissing + 升级提示 --------------------- */

console.log("--- 4. 路由缺 VAEDecode ⇒ coreMissing + 升级 ComfyUI 提示 ---");
{
	resetFake();
	fake.missing = new Set(["VAEDecode"]);
	const wf = createWorkflowStore(mkTemp("dsh-103-nc-core-"), { log });
	const call = mount(wf);
	const res = await call(NODECHECK, {});
	eq(res.status, 200, "可达 200");
	ok(res.body.coreMissing.includes("VAEDecode"), "coreMissing 含 VAEDecode");
	has(res.body.note, "升级 ComfyUI", "note 提示升级 ComfyUI");
	has(res.body.note, "ComfyUI 自带节点", "note 说明是自带节点");
	// 第三方项目不因 core 缺而误判
	eq(projectOf(res.body, "goohai").installed, true, "goohai 第三方类仍齐");
}

/* ---------- 5. 路由：不可达 ⇒ 502 definitive:false（绝不判缺）--------------------- */

console.log("--- 5. 路由不可达 ⇒ 502 ok:false definitive:false ---");
{
	resetFake();
	fake.down = true;
	const wf = createWorkflowStore(mkTemp("dsh-103-nc-down-"), { log });
	const call = mount(wf);
	const res = await call(NODECHECK, {});
	eq(res.status, 502, "不可达返回 502");
	eq(res.body.ok, false, "ok:false");
	eq(res.body.definitive, false, "definitive:false");
	has(res.body.note, "读不到", "note 用 probeUnreachableSentence 口径");
	eq(res.body.coreMissing.length, 0, "不可达 ⇒ coreMissing 空（不判缺）");
	ok(res.body.projects.every((p) => p.missing.length === 0), "不可达 ⇒ 各项目 missing 空（不判缺）");
	has(res.body.instructionText, COMFY, "不可达也给出含当前地址的安装指令");
}

/* ---------- 6. 路由：非本机地址 ⇒ 安装指令附远程提示 ------------------------------- */

console.log("--- 6. 路由非本机地址 ⇒ instructionText 附服务不在本地 ---");
{
	resetFake();
	// .invalid 顶级域永不解析 ⇒ probe 快速失败（502），但 instructionText 仍按 baseUrl 拼好
	const remoteBase = "http://nonexistent.invalid:8188";
	const wf = createWorkflowStore(mkTemp("dsh-103-nc-remote-"), { log });
	const call = mount(wf, { baseUrl: remoteBase, rewriteSavePath: false });
	const res = await call(NODECHECK, {});
	eq(res.status, 502, "非本机不可达 ⇒ 502");
	eq(res.body.baseUrl, remoteBase, "回执带非本机 baseUrl");
	has(res.body.instructionText, remoteBase, "指令含非本机地址原样");
	has(res.body.instructionText, "服务不在本地", "非本机指令附服务不在本地提示");
}

/* ---------- 7. 路由：非 POST ⇒ 405 ------------------------------------------------ */

console.log("--- 7. 非 POST ⇒ 405 ---");
{
	resetFake();
	const wf = createWorkflowStore(mkTemp("dsh-103-nc-method-"), { log });
	const call = mount(wf);
	const res = await call(NODECHECK, {}, "GET");
	eq(res.status, 405, "GET 返回 405");
}

fakeComfy.close();
for (const dir of scratch) {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		/* best effort */
	}
}

if (failed > 0) {
	console.error(`\n${failed} / ${assertions} assertions FAILED`);
	process.exit(1);
}
console.log(`\nALL PASS (${assertions} assertions)`);