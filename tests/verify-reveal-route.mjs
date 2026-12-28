/*
 * 0.7.0 需求③ 服务端半边：POST /comfyui/assets/reveal。
 *
 * 这个端点会在用户的桌面上开一个资源管理器窗口 —— 所以它的门禁（只认插件自己 store 里的
 * 文件）、它在非 Windows 平台上的诚实失败、以及它拉起子进程的方式，都得钉死在这里。
 * 真机上的 explorer.exe 只在人家用插件时跑，测试里一次也不真的启动：平台用注入的假值，
 * 子进程用注入的假 spawn（registerAssetRoutes 的第三个参数就是这两根的桩位）。
 *
 * 契约（客户端 C1 按同一形状实现按钮）：body {path} → 成功 {ok:true}；
 * 400（不是文件 / store 外）、404（不存在）、501 {ok:false,error:"unsupported platform"}、
 * 500 {ok:false,error:"cannot open the file manager: …"}。
 *
 * 离线、零网络。只在 tmp/<verify 会话> 下造几个文件，跑完删掉。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { SESSIONS_ROOT, TMP_ROOT, isManaged } from "../lib/assets.js";
import { ROUTE_BASE } from "../lib/http.js";
import { ASSET_REVEAL_ROUTE_PATH, registerAssetRoutes, revealSpawnPlan } from "../lib/routes/assets.js";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");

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

const readSrc = (...parts) => readFileSync(join(ROOT, ...parts), "utf8");

/* 读真源码用来自证注册形状（跑路由之前先把「有几条路由」钉住）。 */
const ASSETS_SRC = readSrc("lib", "routes", "assets.js");

/* ---------- 1. 纯函数：命令行形状 ---------- */
{
	const abs = resolve(TMP_ROOT, "session-00000000-0000-4000-8000-000000000000", "video", "minimax-h3-video_00001.mp4");
	const plan = revealSpawnPlan("win32", abs);
	eq(plan.program, "explorer.exe", "Windows 上走 explorer.exe");
	eq(plan.args.length, 2, "两个参数：开关带逗号 + 路径本身（路径不拼进开关里，免得空格/逗号把参数切开）");
	eq(plan.args[0], "/select,", "开关就是 /select,（带尾逗号）");
	eq(plan.args[1], abs, "第二个参数是绝对路径原样");
	eq(plan.options, { detached: true, stdio: "ignore" }, "detached + stdio ignore：explorer 立刻退出、不给宿主留管道");
	for (const platform of ["darwin", "linux", "freebsd", "win32-but-string", ""]) {
		eq(revealSpawnPlan(platform, abs), null, `${JSON.stringify(platform)} 没有 reveal 命令 → null（路由据此回 501）`);
	}
	/* 形状钉在源码里：注入的桩替换的是「怎么起进程」，不是「起什么」。 */
	ok(/function revealSpawnPlan\(platform, abs\) \{/.test(ASSETS_SRC) && ASSETS_SRC.includes('return { program: "explorer.exe", args: ["/select,", abs], options: { detached: true, stdio: "ignore" } };'), "切片自证:命令行形状就写在 revealSpawnPlan 里（测试里换掉的只是「怎么起进程」那一步）");
	ok(ASSETS_SRC.includes('if (platform !== "win32") return null;'), "切片自证:非 win32 在纯函数里就返回 null");
}

/* ---------- 2. 路由：假 webServer + 假 spawn，跑真 handler ---------- */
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

/** POST body：假 req，只喂一段 JSON。 */
const postReq = (body) => ({
	method: "POST",
	url: ASSET_REVEAL_ROUTE_PATH,
	headers: { "content-type": "application/json" },
	[Symbol.asyncIterator]: async function* () {
		yield Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
	},
});

/** 子进程桩：记下调用形状，返回一个可编程的孩子。 */
const spawnStub = () => {
	const calls = [];
	const fn = (program, args, options) => {
		const child = {
			killed: false,
			unrefCalls: 0,
			handlers: new Map(),
			on(event, listener) {
				const list = this.handlers.get(event) ?? [];
				list.push(listener);
				this.handlers.set(event, list);
				return this;
			},
			unref() { this.unrefCalls += 1; },
			emit(event, ...rest) { for (const fn2 of this.handlers.get(event) ?? []) fn2(...rest); },
		};
		calls.push({ program, args, options, child });
		return child;
	};
	fn.calls = calls;
	return fn;
};

/* tmp 下的验证会话（跟真会话同构：session-<uuid>，所以 isManaged 走的是同一判据）。 */
const session = "verify-reveal";
const managedDir = join(TMP_ROOT, session);
mkdirSync(managedDir, { recursive: true });
const managedFile = join(managedDir, "minimax-h3-video_00001-audio.mp4");
writeFileSync(managedFile, "AUDIO-BYTES");
const managedSessionsFile = join(SESSIONS_ROOT, session, "image", "kept.png");
mkdirSync(join(managedSessionsFile, ".."), { recursive: true });
writeFileSync(managedSessionsFile, "PNG-BYTES");

{
	const stub = spawnStub();
	const routes = register({ platform: "win32", spawnReveal: stub });
	// 1.0.0 长期目标 M3 添了三条（ingest / resolve / strays）⇒ 7 变 10；这条钉的原意仍是
	// 「别顺手增删」，添的那三条由 tests/verify-1.0.0-longterm.mjs §D 逐条钉住（同 0.8.0 那两条的先例）。
	eq(routes.size, 10, "assets 路由现势十条（列表 / save / delete / raw / reveal + 0.8.0 的 thumb-src(prefix) / thumb-build + 1.0.0 的 ingest / resolve / strays）—— 除点名的那几批外没顺手增删");
	ok(routes.has(`exact ${ASSET_REVEAL_ROUTE_PATH}`), "reveal 以 kind:exact 注册");
	eq(ASSET_REVEAL_ROUTE_PATH, `${ROUTE_BASE}/assets/reveal`, "路由路径就是契约里那个 /comfyui/assets/reveal");

	const res = fakeRes();
	await routes.get(`exact ${ASSET_REVEAL_ROUTE_PATH}`).handler(postReq({ path: managedFile }), res);
	eq(res.statusCode, 200, "store 里的真文件 + win32 → 200");
	eq(res.json, { ok: true }, "成功体就是契约里的 {ok:true}");
	eq(stub.calls.length, 1, "只起一个进程（不重复弹窗口）");
	eq(stub.calls[0].program, "explorer.exe", "真 handler 用的程序名");
	eq(stub.calls[0].args, ["/select,", resolve(managedFile)], "真 handler 的参数形状（第二根是绝对路径）");
	eq(stub.calls[0].options, { detached: true, stdio: "ignore" }, "真 handler 的 options 形状");
	eq(stub.calls[0].child.unrefCalls, 1, "unref()：插件退出时不被子进程吊住");
	eq((stub.calls[0].child.handlers.get("error") ?? []).length, 1, "给孩子挂了 'error' 监听（explorer 起不来时那是未捕获异常，就是 11-25 那类崩溃）");
	/* 挂上的监听必须是吞掉的，不是抛的。 */
	let threw = null;
	try {
		stub.calls[0].child.emit("error", Object.assign(new Error("spawn EPERM"), { code: "EPERM" }));
	} catch (error) {
		threw = error;
	}
	ok(threw === null, "孩子的 error 事件被吞（不冒到进程）");
	ok(existsSync(managedFile), "reveal 只读不删：文件还在原地");
	ok(isManaged(resolve(managedFile)), "切片自证:验证用的路径确实算 managed（否则下面 400 的断言就白跑了）");
	ok(!ASSETS_SRC.includes('process.on("uncaughtException"') && !ASSETS_SRC.includes('process.on("unhandledRejection"') && !ASSETS_SRC.includes("process.on("), "切片自证:assets.js 里没有进程级错误兜底（失败只在请求里回）");

	/* 会话产物（sessions/ 里那份留档）同样可 reveal —— 灯箱里的卡片可能就是它。 */
	const resS = fakeRes();
	await routes.get(`exact ${ASSET_REVEAL_ROUTE_PATH}`).handler(postReq({ path: managedSessionsFile }), resS);
	eq(resS.statusCode, 200, "sessions/ 里的留档同样能 reveal");
	eq(stub.calls.length, 2, "确实又起了一次（不是上一次的缓存）");
	eq(stub.calls[1].args, ["/select,", resolve(managedSessionsFile)], "reveal 的是那一个文件，不是它所在的目录");
}

/* ---------- 3. 门禁：store 外 / 不存在 / 不是文件 / 缺参 ---------- */
{
	const stub = spawnStub();
	const routes = register({ platform: "win32", spawnReveal: stub });
	const handler = routes.get(`exact ${ASSET_REVEAL_ROUTE_PATH}`).handler;

	for (const [body, status, needle, what] of [
		[{}, 400, "path is required", "缺 path → 400"],
		[{ path: "" }, 400, "path is required", "空串 path → 400（空串会 resolve 成 cwd，不能放行）"],
		[{ path: 42 }, 400, "path is required", "path 不是字符串 → 400"],
		[{ path: resolve(ROOT, "package.json") }, 400, "inside the plugin", "store 外的真文件 → 400（这条会开窗口，白名单必须硬）"],
		[{}, 400, "", "（占位）"],
	]) {
		if (!needle && status === 400) continue;
		const res = fakeRes();
		await handler(postReq(body), res);
		eq(res.statusCode, status, what);
		if (needle) ok(String(res.json?.error ?? "").includes(needle), `${what} 的错误体带得出门（客户端能提示）：含「${needle}」`);
	}

	/* 相对/穿越写法经 resolve 之后仍在 store 外 → 同样 400。 */
	const resUp = fakeRes();
	await handler(postReq({ path: join(TMP_ROOT, "..", "..", "package.json") }), resUp);
	eq(resUp.statusCode, 400, "tmp/../.. 穿越经 resolve 后仍拒（门禁看的是绝对路径，不是字符串前缀）");

	/* 根目录本身不是「一个文件」，即便它算 managed。 */
	for (const rootPath of [TMP_ROOT, SESSIONS_ROOT]) {
		const resRoot = fakeRes();
		await handler(postReq({ path: rootPath }), resRoot);
		eq(resRoot.statusCode, 400, `${rootPath.includes("sessions") ? "sessions 根" : "tmp 根"}本身不放行（reveal 一个根目录等于把整个 store 摊开）`);
	}

	const resMissing = fakeRes();
	await handler(postReq({ path: join(managedDir, "never-existed.mp4") }), resMissing);
	eq(resMissing.statusCode, 404, "store 内但不存在 → 404（不是 400：路径合法，只是没了）");
	ok(String(resMissing.json?.error ?? "").includes("no such file:"), "404 文案带 no such file:（面板据此提示「文件已被删掉」）");

	const resDir = fakeRes();
	await handler(postReq({ path: managedDir }), resDir);
	eq(resDir.statusCode, 400, "store 内的目录 → 400 path must be a file");
	ok(String(resDir.json?.error ?? "").includes("must be a file"), "目录的 400 文案带 must be a file");

	const resGet = fakeRes();
	await handler({ method: "GET", url: ASSET_REVEAL_ROUTE_PATH, headers: {} }, resGet);
	eq(resGet.statusCode, 405, "GET → 405（reveal 有副作用，只认 POST）");

	const resBad = fakeRes();
	await handler(postReq("{ not json"), resBad);
	eq(resBad.statusCode, 400, "body 不是 JSON → 400（readJsonBody 已经答过，handler 不再重复答）");

	eq(stub.calls.length, 0, "上面所有被拒的请求一个进程都没起（先门禁、后起进程）");

	/* stat 被占用（EPERM）不能说成「不存在」：走 503 JSON，不抛。 */
	ok(/sendStreamFailure\(res, abs, error\)/.test(ASSETS_SRC), "切片自证:reveal 的 stat 失败分 ENOENT→404 / 其他→503（tmp 里被占用的文件不说成不存在）");
}

/* ---------- 4. 非 Windows：诚实 501，且不起进程 ---------- */
{
	const stub = spawnStub();
	for (const platform of ["darwin", "linux"]) {
		const routes = register({ platform, spawnReveal: stub });
		const res = fakeRes();
		await routes.get(`exact ${ASSET_REVEAL_ROUTE_PATH}`).handler(postReq({ path: managedFile }), res);
		eq(res.statusCode, 501, `${platform} → 501（没有 reveal 命令就明说，不假成功）`);
		eq(res.json, { ok: false, error: "unsupported platform" }, `${platform} 的 501 体按契约`);
	}
	eq(stub.calls.length, 0, "非 Windows 下 spawnReveal 一次也没被调用");
	/* 校验顺序：先确认文件在，再说平台不支持（不然 404 会被 501 掩盖）。 */
	const stub2 = spawnStub();
	const routes = register({ platform: "darwin", spawnReveal: stub2 });
	const resGone = fakeRes();
	await routes.get(`exact ${ASSET_REVEAL_ROUTE_PATH}`).handler(postReq({ path: join(managedDir, "gone.mp4") }), resGone);
	eq(resGone.statusCode, 404, "非 Windows + 不存在的文件 → 仍然 404（存在性检查在平台检查之前）");
}

/* ---------- 5. 起进程失败：500 JSON，不外抛 ---------- */
{
	const routes = register({
		platform: "win32",
		spawnReveal: () => {
			throw Object.assign(new Error("spawn EPERM"), { code: "EPERM" });
		},
	});
	const res = fakeRes();
	let threw = null;
	try {
		await routes.get(`exact ${ASSET_REVEAL_ROUTE_PATH}`).handler(postReq({ path: managedFile }), res);
	} catch (error) {
		threw = error;
	}
	ok(threw === null, "spawn 同步抛错也不冒到调用方（handler 在 guardRoute 里）");
	eq(res.statusCode, 500, "起不来资源管理器 → 500");
	eq(res.json?.ok, false, "500 体带 ok:false");
	ok(String(res.json?.error ?? "").includes("cannot open the file manager"), "500 文案带 cannot open the file manager");
	ok(String(res.json?.error ?? "").includes("EPERM"), "错误里带着真实原因（面板能把原因说给人看）");

	/* 孩子的 error 事件：真 explorer 常见「起得来但立刻非零退出」，监听必须是吞的。 */
	let swallowed = true;
	const routesSilent = register({
		platform: "win32",
		spawnReveal: () => ({
			on: (event, fn) => {
				if (event !== "error") return;
				try {
					fn(Object.assign(new Error("child died"), { code: "ENOENT" }));
				} catch {
					swallowed = false;
				}
			},
			unref: () => {},
		}),
	});
	const resSilent = fakeRes();
	await routesSilent.get(`exact ${ASSET_REVEAL_ROUTE_PATH}`).handler(postReq({ path: managedFile }), resSilent);
	eq(swallowed, true, "挂上的 error 监听吞掉孩子的失败（子进程错误没有监听就是未捕获异常）");
	eq(resSilent.statusCode, 200, "孩子随后报错不影响本轮应答（窗口已经开了）");
}

/* ---------- 6. 收尾 ---------- */
rmSync(managedDir, { recursive: true, force: true });
rmSync(join(SESSIONS_ROOT, session), { recursive: true, force: true });
eq(existsSync(managedFile), false, "收尾:验证用的临时文件已删净（tmp 里不留测试残留）");

console.log(`${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
console.log("ALL PASS");
