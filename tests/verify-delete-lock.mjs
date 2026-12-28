/*
 * 0.7.0 需求⑦ A2 的服务端半边（t12）：POST /comfyui/assets/delete 在文件被占用时短退避重试，
 * 三次仍删不掉就回可识别的 503 `file-in-use`，而不是含糊的 500 文本。
 *
 * 现场（docs/0.7.0-crash-evidence.md §6，用户 m00347）：资产托盘点确认 → 灯箱还在、文件还在。
 * 根因不是 confirm，而是 `rmSync(abs)` 抛 EPERM —— Windows 上灯箱/卡片里的 `<video>`/`<audio>`
 * 还占着那个文件（11-25 那次同一原因直接把宿主进程打崩）。客户端（t10）会先释放句柄再发请求，
 * 但释放是异步的，所以服务端必须自己重试几次；重试完还删不掉，客户端要能认出「是被占用」，
 * 好显示「文件被占用，请关闭预览后重试」。
 *
 * 这套件不真的去锁文件（跨平台不稳、还会挂），而是用 lib/routes/assets.js 的 `removeFile` 桩位
 * 注入带 code 的错误来驱动重试。文件本身是真的（在插件自己的 tmp/<verify 会话>/ 下造），跑完删掉。
 *
 * 契约钉三处：
 *  1) 重试判定看 error.code ∈ {EPERM, EBUSY, EACCES}；最多 3 次尝试，间隔 60ms、150ms；
 *     非锁错误（含 ENOENT）当场返回，不重试。
 *  2) 状态语义：成功 200 {deleted:true}；三次都被占 → 503 {ok:false, reason:"file-in-use", error}；
 *     ENOENT → 404；非普通文件 / store 外 / 缺 path → 400；GET → 405。原有语义不变。
 *  3) 连带清理（视频 `<stem>.json` + `<stem>.latent`、镜像/音频 `<stem>.json` 留档）只在主文件
 *     删除成功后执行一次；删除失败不得留下半清理状态。
 * 另有客户端对齐钉：client/index.js 里认的就是 status 503 + reason "file-in-use"（字段名冻结）。
 *
 * 运行: node tests/verify-delete-lock.mjs → 末行 ALL PASS。离线、零网络，只写插件自己的 tmp。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { SESSIONS_ROOT, TMP_ROOT } from "../lib/assets.js";
import { ROUTE_BASE } from "../lib/http.js";
import { artifactSidecarPath, videoSidecarPath } from "../lib/runtime.js";
import { DELETE_LOCK_ATTEMPTS, DELETE_LOCK_BACKOFF_MS, registerAssetRoutes } from "../lib/routes/assets.js";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const readSrc = (...parts) => readFileSync(join(ROOT, ...parts), "utf8");
const ASSETS_SRC = readSrc("lib", "routes", "assets.js");
const CLI_SRC = readSrc("client", "index.js");

let assertions = 0;
let failed = 0;
const ok = (cond, what) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL ${assertions}: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected), `${what}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`);
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`);
const includes = (haystack, needle, what) => ok(String(haystack).includes(needle), `${what}（缺 ${JSON.stringify(needle)}）`);
const countOf = (haystack, needle) => String(haystack).split(needle).length - 1;

const DELETE_ROUTE_PATH = `${ROUTE_BASE}/assets/delete`;

/* ---------- 1. 源码头：桩位、退避表、锁定错误码、禁掉的歪路 ---------- */
{
	ok(/const removeFile = typeof options\.removeFile === "function" \? options\.removeFile : rmSync;/.test(ASSETS_SRC), "桩位就在 registerAssetRoutes 头上：options.removeFile，默认 rmSync");
	eq(DELETE_LOCK_ATTEMPTS, 3, "最多 3 次尝试（契约里写死的次数，套件按它跑）");
	eqJson(DELETE_LOCK_BACKOFF_MS, [60, 150], "退避间隔约 60ms、150ms（两次间隔，配 3 次尝试）");
	includes(ASSETS_SRC, 'new Set(["EPERM", "EBUSY", "EACCES"])', "重试判定按 error.code，锁定三码齐全");
	/* 之前一版误以为该用 rmSync 的 force。force 只吞 ENOENT/ENOTDIR：那会把「文件本来就不在」
	   伪装成删除成功，客户端就会把没删掉的文件显示成已删。这条钉保证没人再走回那条路。 */
	eq(countOf(ASSETS_SRC, "rmSync(abs, { force"), 0, "不用 rmSync 的 force（force 只吞 ENOENT/ENOTDIR，会把「不存在」冒充「已删」）");
	eq(countOf(ASSETS_SRC, "rmSync(abs)"), 0, "路由里不再有裸的 rmSync(abs)：删除统一走带重试的 helper");
	eq(countOf(ASSETS_SRC, "process.on("), 0, "没有新增任何全局 process 错误处理器（崩溃边界只按请求画）");
	eq(countOf(ASSETS_SRC, 'path: `${ROUTE_BASE}/assets/delete`'), 1, "delete 路由只注册一次");
	eq(countOf(ASSETS_SRC, '"POST /comfyui/assets/delete"'), 1, "delete handler 有 guardRoute 的 label（rejection 兜底到 JSON，而不是打崩宿主）");
	includes(ASSETS_SRC, 'sendJson(res, 503, { ok: false, reason: "file-in-use", error: message });', "三次都被占用 → 503 的可识别形态（reason 是契约字段）");
	eq(countOf(ASSETS_SRC, 'reason: "file-in-use"'), 1, "reason 字面量只出现一次，形状不会漂");
	includes(ASSETS_SRC, "sendError(res, 404, `no such file: ${abs}`);", "ENOENT 走 404 的原有文案");
	/* 连带清理必须在「删成功」之后：if (!removed.ok) 的 return 早于两处清理调用。 */
	const guardAt = ASSETS_SRC.indexOf("if (!removed.ok) {");
	const videoAt = ASSETS_SRC.indexOf("removeVideoCompanions(abs);");
	const seedAt = ASSETS_SRC.indexOf("removeSeedSidecar(abs);");
	ok(guardAt > 0 && videoAt > guardAt && seedAt > guardAt, "连带清理排在删除结果判定之后：失败分支先 return，不会留下半清理状态");
	includes(ASSETS_SRC, "try {\n\t\t\t\t\t\tremoveVideoCompanions(abs);", "视频连带清理自己包 try（它失败不能把已成功的删除翻成 500）");
	includes(ASSETS_SRC, "try {\n\t\t\t\t\t\tremoveSeedSidecar(abs);", "seed 留档清理自己包 try（同上）");
	eq(countOf(ASSETS_SRC, "catch (error) {\n\t\t\t\t\t\tconsole.warn(`dsh-comfyui:"), 2, "两处清理各自的 catch 只 warn，不改 HTTP 结果");
}

/* ---------- 2. 假 webServer / 假 res / 假 req ---------- */
const register = (options = {}) => {
	const routes = new Map();
	registerAssetRoutes({ effect: (fn) => { fn(); } }, { register: (r) => routes.set(`${r.kind} ${r.path}`, r) }, options);
	return routes;
};

const fakeRes = () => ({
	statusCode: 0,
	headers: null,
	body: null,
	text: "",
	headersSent: false,
	writableEnded: false,
	destroyed: false,
	listeners: new Map(),
	writeHead(status, headers) {
		this.statusCode = status;
		this.headers = headers ?? {};
		this.headersSent = true;
	},
	end(chunk) {
		this.text = typeof chunk === "string" ? chunk : "";
		this.writableEnded = true;
		try {
			this.body = JSON.parse(this.text);
		} catch {
			this.body = null;
		}
	},
	write() { return true; },
	destroy() { this.destroyed = true; },
	on(event, fn) {
		const list = this.listeners.get(event) ?? [];
		list.push(fn);
		this.listeners.set(event, list);
	},
	get json() { return this.body; },
});

const postReq = (body, path = DELETE_ROUTE_PATH) => ({
	method: "POST",
	url: path,
	headers: { "content-type": "application/json" },
	[Symbol.asyncIterator]: async function* () {
		yield Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
	},
});

/** 桩 rm：按脚本依次抛带 code 的错误，或真的删掉；记录每次拿到的路径。 */
const rmStub = (script) => {
	const calls = [];
	const fn = (abs) => {
		const step = script[calls.length] ?? script[script.length - 1];
		calls.push(abs);
		if (step === "ok") {
			try {
				rmSync(abs, { force: true });
			} catch {
				/* 桩自己删不掉不算测试失败：主文件是否真删由后面的断言看 */
			}
			return;
		}
		const error = new Error(`stub ${step} on ${abs}`);
		error.code = step;
		throw error;
	};
	fn.calls = calls;
	return fn;
};

/* 真文件放在插件自己的 tmp 下一个专用 verify 会话里（跟真会话同构，isManaged 走同一判据）。 */
const session = "verify-delete-lock";
const scratch = join(TMP_ROOT, session);
const imageDir = join(scratch, "image");
const videoDir = join(scratch, "video");
mkdirSync(imageDir, { recursive: true });
mkdirSync(videoDir, { recursive: true });

const png = join(imageDir, "shot.png");
const pngSidecar = artifactSidecarPath(png);
const mp4 = join(videoDir, "clip.mp4");
const mp4Sidecar = videoSidecarPath(mp4);
const mp4Latent = `${mp4.slice(0, mp4.length - ".mp4".length)}.latent`;

const seedFile = (p, text) => writeFileSync(p, text ?? "BYTES");
const resetScene = () => {
	rmSync(scratch, { recursive: true, force: true });
	mkdirSync(imageDir, { recursive: true });
	mkdirSync(videoDir, { recursive: true });
	seedFile(png, "PNG-BYTES");
	seedFile(pngSidecar, JSON.stringify({ kind: "image", seed: 7 }));
	seedFile(mp4, "MP4-BYTES");
	seedFile(mp4Sidecar, JSON.stringify({ kind: "video", stage: 1 }));
	seedFile(mp4Latent, "LATENT-BYTES");
};

const call = async (routes, body, path) => {
	const res = fakeRes();
	await routes.get(`exact ${DELETE_ROUTE_PATH}`).handler(postReq(body, path), res);
	return res;
};

/* ---------- 3. 路由行为：用桩位驱动真 handler ---------- */
{
	resetScene();
	/* 3a. 前两次 EPERM、第三次成功 → 200，而且三次都拿同一个 abs。 */
	const stub = rmStub(["EPERM", "EPERM", "ok"]);
	const routes = register({ removeFile: stub });
	// 1.0.0 M3 添了 ingest / resolve / strays 三条 ⇒ 7 变 10（添的那三条由 verify-1.0.0-longterm.mjs §D 钉住）。
	eq(routes.size, 10, "assets 路由现势十条（列表 / save / delete / raw / reveal + 0.8.0 两条 thumb + 1.0.0 三条 input）—— 除点名的那几批外没再增删");
	ok(routes.has(`exact ${DELETE_ROUTE_PATH}`), "delete 以 kind:exact 注册");
	const res = await call(routes, { path: png });
	eq(res.statusCode, 200, "锁了两次后删成功 → 200（重试把窗口期内占用吸收掉了）");
	eqJson(res.json, { deleted: true }, "成功体不变：{deleted:true}（客户端读的就是 deleted）");
	eq(stub.calls.length, 3, "共三次尝试：第一次 60ms、第二次 150ms 后再试");
	ok(stub.calls.every((p) => p === resolve(png)), "重试沿用同一个 abs（不重新解析、不越界）");
	ok(!existsSync(png), "主文件真的被删掉了（桩走的是真删）");
	ok(!existsSync(pngSidecar), "镜像的 seed 留档连带删掉（只在主文件删成功后清）");

	/* 3b. 三次都被占用 → 503 file-in-use，且不留半清理状态。 */
	resetScene();
	const stuck = rmStub(["EPERM"]);
	const routes2 = register({ removeFile: stuck });
	const started = Date.now();
	const res2 = await call(routes2, { path: png });
	const waited = Date.now() - started;
	eq(res2.statusCode, 503, "三次都删不掉 → 503（不再回含糊的 500）");
	eq(res2.json?.ok, false, "503 体带 ok:false");
	eq(res2.json?.reason, "file-in-use", "reason 就是客户端认的那个字段值");
	ok(typeof res2.json?.error === "string" && res2.json.error.includes("EPERM"), "503 体把底层错误原文带上，便于人读与排查");
	eq(Object.keys(res2.json ?? {}).sort().join(","), "error,ok,reason", "503 体只有契约里的三个键");
	eq(stuck.calls.length, DELETE_LOCK_ATTEMPTS, "桩被叫的次数 = 导出的 DELETE_LOCK_ATTEMPTS");
	ok(waited >= 180, `退避是真等了（两次间隔合计 ≥180ms，实测 ${waited}ms）`);
	ok(waited < 2000, `退避有上界（实测 ${waited}ms，不会把请求挂成长尾）`);
	ok(existsSync(png), "删不掉时主文件还在（没谎报删除）");
	ok(existsSync(pngSidecar), "删不掉时 seed 留档也还在 —— 没有半清理状态");

	/* 3c. 桩抛 ENOENT：statSync 与 rm 之间文件蒸发 → 404，且不重试。 */
	resetScene();
	const vanished = rmStub(["ENOENT"]);
	const routes3 = register({ removeFile: vanished });
	const res3 = await call(routes3, { path: png });
	eq(res3.statusCode, 404, "ENOENT 仍走 404（语义不变）");
	includes(res3.text, "no such file:", "404 文案沿用原来的 `no such file: <abs>`");
	eq(vanished.calls.length, 1, "ENOENT 不重试（重试对它没用，白等 210ms）");
	ok(existsSync(pngSidecar), "ENOENT 分支也不做连带清理");

	/* 3d. EBUSY / EACCES 同样是锁：各 retry 到成功。 */
	for (const code of ["EBUSY", "EACCES"]) {
		resetScene();
		const stub2 = rmStub([code, "ok"]);
		const r = register({ removeFile: stub2 });
		const out = await call(r, { path: mp4 });
		eq(out.statusCode, 200, `${code} 也算文件占用，重试后删除成功`);
		eq(stub2.calls.length, 2, `${code} 触发了一次重试（不是只试一次就放弃）`);
	}

	/* 3e. 非锁、非 ENOENT 的错误：当场 500，绝不进重试循环。 */
	resetScene();
	const weird = rmStub(["ENOTDIR"]);
	const routes4 = register({ removeFile: weird });
	const res4 = await call(routes4, { path: png });
	eq(res4.statusCode, 500, "非锁定错误仍按 500 报（不伪装成占用）");
	eq(weird.calls.length, 1, "非锁定错误不重试（一次就返回，不烧退避时间）");
	ok(existsSync(png) && existsSync(pngSidecar), "非锁定错误同样不留下半清理状态");

	/* 3f. 视频：主文件删成功后，sidecar 与 latent 一起走；失败时一个都不动。 */
	resetScene();
	const okStub = rmStub(["ok"]);
	const routes5 = register({ removeFile: okStub });
	const res5 = await call(routes5, { path: mp4 });
	eq(res5.statusCode, 200, "视频删除成功");
	ok(!existsSync(mp4) && !existsSync(mp4Sidecar) && !existsSync(mp4Latent), "视频连带清理：<stem>.json 与 <stem>.latent 都没留下");
	resetScene();
	const lockedStub = rmStub(["EBUSY"]);
	const routes6 = register({ removeFile: lockedStub });
	const res6 = await call(routes6, { path: mp4 });
	eq(res6.statusCode, 503, "视频被占用 → 同一个 503 形态");
	ok(existsSync(mp4) && existsSync(mp4Sidecar) && existsSync(mp4Latent), "被占用的视频：三件俱全（清理一次都没跑）");
	eq(lockedStub.calls.length, 3, "清理不影响重试次数：桩只被叫 3 次");

	/* 3g. 连带清理删不动时（sidecar 变成一个非空目录 → 内部 rmSync 抛错并被吞）仍算 200。 */
	resetScene();
	rmSync(pngSidecar, { force: true });
	mkdirSync(pngSidecar, { recursive: true });
	seedFile(join(pngSidecar, "inside.txt"), "keep");
	const stubborn = rmStub(["ok"]);
	const routes7 = register({ removeFile: stubborn });
	const res7 = await call(routes7, { path: png });
	eq(res7.statusCode, 200, "主文件已删、旁文件删不动 → 仍 200（不能让客户端把成功显示成失败）");
	eqJson(res7.json, { deleted: true }, "这种情况的成功体也是 {deleted:true}");
	ok(existsSync(pngSidecar), "删不动的 sidecar 留在原地（清理是 best-effort，不强求）");
	rmSync(pngSidecar, { recursive: true, force: true });

	/* 3h. 原有闸门语义不变，而且闸门一律在桩之前 —— 越界路径连一次 rm 都不该发起。 */
	resetScene();
	const gated = rmStub(["ok"]);
	const routes8 = register({ removeFile: gated });
	eq((await call(routes8, { path: join(ROOT, "package.json") })).statusCode, 400, "store 外的路径 → 400");
	eq((await call(routes8, { path: TMP_ROOT })).statusCode, 400, "store 根目录本身 → 400（不整目录删）");
	eq((await call(routes8, { path: SESSIONS_ROOT })).statusCode, 400, "sessions 根目录本身 → 400");
	eq((await call(routes8, { path: imageDir })).statusCode, 400, "托管目录（不是文件）→ 400");
	eq((await call(routes8, { path: join(scratch, "image", "nope.png") })).statusCode, 404, "托管但不存在的文件 → 404（不泄露 store 外的存在性）");
	eq((await call(routes8, { path: "" })).statusCode, 400, "空 path → 400");
	eq((await call(routes8, { notPath: png })).statusCode, 400, "缺 path 字段 → 400");
	eq(gated.calls.length, 0, "以上闸门全在 rm 之前：一次删除都没发起");
	{
		const res = fakeRes();
		await routes8.get(`exact ${DELETE_ROUTE_PATH}`).handler({ method: "GET", url: DELETE_ROUTE_PATH, headers: {}, [Symbol.asyncIterator]: async function* () {} }, res);
		eq(res.statusCode, 405, "GET 仍然 405");
	}
	eq(gated.calls.length, 0, "GET 也不发起删除");
}

/* ---------- 4. 客户端对齐：字段名冻结（两边改一个就会红） ---------- */
{
	/* client/index.js 把 status 归一成 code 再判；这两句是需求⑧ A2 钦定的文案与判定，
	   服务端这边的 reason 改名就会让前端退回「删除失败（HTTP 503）」这种没用的提示。 */
	includes(CLI_SRC, 'if (code === 503 && reason === "file-in-use") return "文件被占用，请关闭预览后重试";', "客户端按 503 + reason 判占用，文案就是 A2 钦定那句");
	includes(CLI_SRC, 'reason === "file-in-use"', "客户端读的 reason 字段名就是服务端写的那个");
	eq(countOf(CLI_SRC, 'assetDeleteFailureNote(response.status, await assetReadReason(response))'), 2, "删除的首发与自动重试两条路径都吃到同一个提示函数");
	includes(ASSETS_SRC, "三次都还被占着：这是客户端能看懂的形态（reason 是契约字段，别改名）", "服务端注释里点名了字段名冻结这件事");
}

/* ---------- 5. 收尾：清掉自己造的文件 ---------- */
rmSync(scratch, { recursive: true, force: true });
ok(!existsSync(scratch), "verify 会话目录跑完删掉（不给插件 tmp 留垃圾）");

console.log(`verify-delete-lock: ${assertions - failed}/${assertions} assertions passed, ${failed} failed`);
console.log(failed === 0 ? "ALL PASS" : `FAILED ${failed}`);
process.exitCode = failed === 0 ? 0 : 1;
