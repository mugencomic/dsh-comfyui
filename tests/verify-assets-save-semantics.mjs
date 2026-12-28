/*
 * 0.7.1 需求⑥：点「保存图片」之后，会话里的画廊格子变裂图（提示「文件已不可读」）。
 *
 * 根因（docs/0.7.1-design.md §4）：保存路由原本是 `renameSync(abs, dest)` —— 把产物从 tmp
 * 【搬】到 sessions。可会话画廊（内联画廊 / 回合尾画廊 / 灯箱 / 二采按钮）用的锚点是【写进
 * 会话历史文本回执里的 tmp 路径】，那些 `/comfyui/assets/raw?path=<tmp>` 一 rename 就 404，
 * 刷新或重启后回执重解析也一样找不到。裁决＝方案 A：保存 = 【复制】，tmp 原件留在原地；
 * 代价（同一产物在 tmp 与 sessions 各一份）由【列表去重】收掉：tmp 行若在会话里有同名
 * （含 `-<i>` 撞名）兄弟，那一行改写成会话路径 + saved:true + additive 的 savedFrom。
 *
 * 这个套件钉的就是这四件事：
 *   1. save 真的是复制：200 之后【两个路径都在】、字节一致，响应里的 path 在会话 store 内；
 *   2. 门禁一字未改：保存入口仍然只认 tmp store 内的路径，对会话副本再点保存 → 400
 *      「path must be inside the plugin's tmp store」（含「用测试桩把 root 换到 os.tmpdir()
 *      之后，真 sessions store 里的文件照样 400」这一条，证明桩没有放宽门禁）；
 *   3. 列表去重两种撞名形状都覆盖：同名兄弟 → 改写成同名会话路径；已有别的同名文件 ⇒
 *      本次保存落到 `-<i>` → 改写成 `-<i>` 那条，而那个先前就在会话里的同名文件仍是独立一行；
 *   4. 客户端 saveResultToSession 用服务端返回的 dest 记按钮态（旧 tmp 键同时保留），
 *      且渲染侧不改写路径（仍然用回执里的 tmp 路径 —— 原件还在，所以照样出图）。
 *
 * 离线、零网络、不起 GUI。只在 os.tmpdir() 下造文件（用 registerAssetRoutes 的
 * options.tmpRoot / options.sessionsRoot 测试桩，delete / raw / reveal 三条仍走真 store 的
 * isManaged 门禁，所以这个桩不放宽任何东西），跑完删掉。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { SESSIONS_ROOT, TMP_ROOT } from "../lib/assets.js";
import { ROUTE_BASE } from "../lib/http.js";
import { SAVED_SIBLING_SCAN_MAX, registerAssetRoutes, savedSessionSibling } from "../lib/routes/assets.js";
import { artifactSidecarPath } from "../lib/runtime.js";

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
const readSrc = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

const ROUTES_SRC = readSrc("lib/routes/assets.js");
const CLIENT_SRC = readSrc("client/index.js");

/* ---------- 0. 假的 webServer / req / res（手法同 verify-reveal-route.mjs） ---------- */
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
	on() {},
	get json() { return this.body; },
});

const postReq = (body) => ({
	method: "POST",
	url: `${ROUTE_BASE}/assets/save`,
	headers: { "content-type": "application/json" },
	[Symbol.asyncIterator]: async function* () {
		yield Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
	},
});

const getReq = (query) => ({
	method: "GET",
	url: `${ROUTE_BASE}/assets?${query}`,
	headers: {},
	[Symbol.asyncIterator]: async function* () {},
});

/* ---------- 1. 纯函数 savedSessionSibling：会话里到底有没有这一份的副本 ---------- */
{
	const scratch = mkdtempSync(join(tmpdir(), "dsh-t5-sibling-"));
	const sessionsRoot = join(scratch, "sessions");
	const tmpRoot = join(scratch, "tmp");
	const sid = "sess-1";
	mkdirSync(join(sessionsRoot, sid, "image"), { recursive: true });
	mkdirSync(join(tmpRoot, sid, "image"), { recursive: true });

	const tmpPng = join(tmpRoot, sid, "image", "a.png");
	writeFileSync(tmpPng, "PNG-A");

	eq(savedSessionSibling(tmpPng, sid, sessionsRoot), null, "会话里什么都没有 → null（列表那一行保持 tmp 原样，按钮仍是「保存到会话」）");
	const exact = join(sessionsRoot, sid, "image", "a.png");
	writeFileSync(exact, "PNG-A");
	eq(savedSessionSibling(tmpPng, sid, sessionsRoot), exact, "同名兄弟 → 就是它（同名 = 同一次保存的产物，命名规则是本路由自己定的）");

	const tmpB = join(tmpRoot, sid, "image", "b.png");
	writeFileSync(tmpB, "PNG-B");
	writeFileSync(join(sessionsRoot, sid, "image", "b-1.png"), "PNG-B");
	eq(savedSessionSibling(tmpB, sid, sessionsRoot), join(sessionsRoot, sid, "image", "b-1.png"), "本次保存撞名落到了 `-1` → 按 `-<i>` 顺序回找得到（这就是「格子被挤出去」那类撞名形状）");
	writeFileSync(join(sessionsRoot, sid, "image", "b-3.png"), "PNG-B");
	eq(savedSessionSibling(tmpB, sid, sessionsRoot), join(sessionsRoot, sid, "image", "b-1.png"), "多个 `-<i>` 时取最小的那个（回找按 i 递增，先找到的就是最早那次保存）");

	/* 同名但字节大小不同 = 会话里另一份不相干的留档，不能冒充这一行。 */
	const tmpD = join(tmpRoot, sid, "image", "d.png");
	writeFileSync(tmpD, "PNG-D");
	writeFileSync(join(sessionsRoot, sid, "image", "d.png"), "PNG-D-DIFFERENT-SIZE");
	eq(savedSessionSibling(tmpD, sid, sessionsRoot), null, "同名但大小不同 → null（按「文件名 + 字节大小」配对，不是只看名字）");
	writeFileSync(join(sessionsRoot, sid, "image", "d-2.png"), "PNG-D");
	eq(savedSessionSibling(tmpD, sid, sessionsRoot), join(sessionsRoot, sid, "image", "d-2.png"), "同名兄弟被大小排除之后，继续按 `-<i>` 找大小相符的那一份");
	eq(savedSessionSibling(join(tmpRoot, sid, "image", "vanished.png"), sid, sessionsRoot), null, "tmp 原件不存在 → null（stat 失败只当没有兄弟，列表不许因此失败）");

	const tmpC = join(tmpRoot, sid, "image", "c.png");
	writeFileSync(tmpC, "PNG-C");
	writeFileSync(join(sessionsRoot, sid, "image", `c-${SAVED_SIBLING_SCAN_MAX + 5}.png`), "PNG-C");
	eq(savedSessionSibling(tmpC, sid, sessionsRoot), null, `只有 c-${SAVED_SIBLING_SCAN_MAX + 5}.png（超出扫描上限）→ 宁可当没有，也不猜文件`);
	ok(Number.isInteger(SAVED_SIBLING_SCAN_MAX) && SAVED_SIBLING_SCAN_MAX >= 20, `扫描上限 SAVED_SIBLING_SCAN_MAX = ${SAVED_SIBLING_SCAN_MAX}（有界扫描，不是无界 glob）`);

	/* kind 决定子目录：音頻的副本在 audio/ 下，不在 image/ 下。 */
	const tmpWav = join(tmpRoot, sid, "x.wav");
	writeFileSync(tmpWav, "WAV");
	mkdirSync(join(sessionsRoot, sid, "audio"), { recursive: true });
	writeFileSync(join(sessionsRoot, sid, "audio", "x.wav"), "WAV");
	eq(savedSessionSibling(tmpWav, sid, sessionsRoot), join(sessionsRoot, sid, "audio", "x.wav"), "音频按 kind 去 audio/ 找（跟 save 的 destDir 同一套 kind 规则）");
	eq(savedSessionSibling(join(tmpRoot, sid, "unheard-of.flac"), sid, sessionsRoot), null, "kind 目录不存在 → null（readdir 都不必跑）");

	for (const bad of ["", "a/b", "..", ".", "sess/../evil", null, 42, "a".repeat(81)]) {
		eq(savedSessionSibling(tmpPng, bad, sessionsRoot), null, `sessionId ${JSON.stringify(bad)} 不是一个合法段 → null（不拼路径，不越界）`);
	}
	eq(savedSessionSibling("", sid, sessionsRoot), null, "空 tmp 路径 → null");
	eq(savedSessionSibling(tmpPng, sid, ""), null, "sessionsRoot 空串 → null（不往 cwd 拼）");

	rmSync(scratch, { recursive: true, force: true });
}

/* ---------- 2. save 路由：复制，不是搬家（写盘全在 os.tmpdir() 下） ---------- */
const scratch = mkdtempSync(join(tmpdir(), "dsh-t5-save-"));
const TMP_STUB = join(scratch, "tmp");
const SESSIONS_STUB = join(scratch, "sessions");
const SID = "sess-1";
const routes = register({ tmpRoot: TMP_STUB, sessionsRoot: SESSIONS_STUB });
const LIST = `${ROUTE_BASE}/assets`;
const SAVE = `${ROUTE_BASE}/assets/save`;
eq(routes.size, 10, "路由现势十条（列表 / save / delete / raw / reveal + 0.8.0 的 thumb-src(prefix) / thumb-build + 1.0.0 的 ingest / resolve / strays）—— 除点名的那几批外没增删");
// 上一行改于 1.0.0 M3：添了 ingest / resolve / strays ⇒ 现势 10（同 0.8.0 那批的先例，添的由 verify-1.0.0-longterm.mjs §D 钉）。
ok(routes.has(`exact ${LIST}`) && routes.has(`exact ${SAVE}`), "列表与 save 都以 kind:exact 注册（测试桩替换的是 root，不是注册形状）");

const tmpImage = join(TMP_STUB, SID, "image", "shot.png");
mkdirSync(join(TMP_STUB, SID, "image"), { recursive: true });
writeFileSync(tmpImage, "PNG-BYTES-0704");
/* 给原件一个干净的老时间戳：列表那行必须还用它（保存不该把卡片顶到 mtime-desc 最前）。 */
const OLD_MTIME_MS = Date.UTC(2020, 0, 2, 3, 4, 5, 0);
utimesSync(tmpImage, new Date(OLD_MTIME_MS), new Date(OLD_MTIME_MS));
/* 留档 sidecar 只存在于 tmp 原件旁边：改写之后 meta 必须还在（改写发生在 merge 之后）。 */
const sidecar = artifactSidecarPath(tmpImage);
ok(typeof sidecar === "string" && sidecar !== "", "artifactSidecarPath 给出旁边那份 <stem>.json 的位置（t1 的 seed 留档）");
if (typeof sidecar === "string" && sidecar !== "") {
	mkdirSync(join(sidecar, ".."), { recursive: true });
	writeFileSync(sidecar, JSON.stringify({ kind: "image", workflow: "qwen2.1", seed: 12345, prompt: "一只猫", size: { width: 1024, height: 768 }, createdAt: "2026-07-04T00:00:00.000Z" }));
}

{
	const res = fakeRes();
	await routes.get(`exact ${SAVE}`).handler(postReq({ path: tmpImage, sessionId: SID }), res);
	eq(res.statusCode, 200, "保存 tmp 里的产物 → 200");
	const dest = res.json?.path;
	eq(typeof dest === "string" && dest !== "", true, "响应体仍是契约里的 {path: …}（一字未改）");
	eq(dest, join(SESSIONS_STUB, SID, "image", "shot.png"), "dest 落在 <sessions>/<会话>/<kind>/<原名>（kind 由扩展名定）");
	ok(existsSync(tmpImage), "【复制不是搬家】：tmp 原件还在原路径（回执里的 tmp 锚点因此不会裂）");
	ok(existsSync(dest), "会话里的副本存在");
	eq(readFileSync(dest).equals(readFileSync(tmpImage)), true, "两份字节完全一致（copyFileSync，不是新建空文件）");
	eq(statSync(dest).size, statSync(tmpImage).size, "两份大小一致");
	eq(statSync(join(TMP_STUB, SID, "image", "shot.json")).size > 0, true, "tmp 原件旁边的 seed 留档没被动走（save 只管产物本身）");
}

/* 门禁：对会话副本再点保存 → 400（错误体一字未改），测试桩没有放宽任何东西。 */
{
	const handler = routes.get(`exact ${SAVE}`).handler;
	for (const [body, status, needle, what] of [
		[{ path: join(SESSIONS_STUB, SID, "image", "shot.png"), sessionId: SID }, 400, "path must be inside the plugin's tmp store", "会话副本再点保存 → 400（保存入口仍然只认 tmp store）"],
		[{ path: join(SESSIONS_ROOT, "some-session", "image", "x.png"), sessionId: SID }, 400, "inside the plugin's tmp store", "root 换成测试桩之后，真 sessions store 里的文件照样 400（桩不放宽门禁）"],
		[{ path: resolve(process.cwd(), "package.json"), sessionId: SID }, 400, "inside the plugin's tmp store", "工作区文件 → 400（不能从这里往会话里搬任何东西）"],
		[{ path: join(TMP_STUB, SID, "image"), sessionId: SID }, 400, "path must be a file", "tmp 里的目录 → 400"],
		[{ path: join(TMP_STUB, SID, "image", "gone.png"), sessionId: SID }, 404, "no such file:", "不存在的路径 → 404（不是 500）"],
		[{ sessionId: SID }, 400, "path is required", "缺 path → 400"],
		[{ path: tmpImage, sessionId: "bad/../session" }, 400, "sessionId must be a single path segment", "sessionId 带分隔符 → 400"],
		[{ path: tmpImage }, 400, "sessionId must be a single path segment", "缺 sessionId → 400"],
	]) {
		const res = fakeRes();
		await handler(postReq(body), res);
		eq(res.statusCode, status, what);
		ok(String(res.json?.error ?? "").includes(needle), `${what} 的错误体带得出门（客户端能提示）：含「${needle}」`);
	}
	ok(existsSync(tmpImage), "上面这一轮 400/404 都没把 tmp 原件弄掉（拒绝路径上零副作用）");
}

/* 再点一次同一个 tmp 路径：`-<i>` 撞名规则不变（客户端靠 savedFiles 挡住重复点，服务端不猜）。 */
{
	const res = fakeRes();
	await routes.get(`exact ${SAVE}`).handler(postReq({ path: tmpImage, sessionId: SID }), res);
	eq(res.statusCode, 200, "同一 tmp 路径再保存一次 → 200（服务端不猜「这是不是重复」，重复由客户端按钮态挡）");
	eq(res.json?.path, join(SESSIONS_STUB, SID, "image", "shot-1.png"), "第二次落到 shot-1.png：`-<i>` 撞名规则一字未改");
}

/* ---------- 3. 列表去重：一行、指向会话、saved:true、带 savedFrom ---------- */
const listItems = async (query) => {
	const res = fakeRes();
	await routes.get(`exact ${LIST}`).handler(getReq(query), res);
	eq(res.statusCode, 200, "GET /comfyui/assets → 200");
	return Array.isArray(res.json?.items) ? res.json.items : [];
};

{
	const items = await listItems(`scope=session&sessionId=${SID}`);
	const shot = items.filter((row) => row.name === "shot.png");
	eq(shot.length, 1, "同一份保存过的产物在托盘只剩【一行】（tmp 行与会话行合成）");
	eq(shot[0]?.path, join(SESSIONS_STUB, SID, "image", "shot.png"), "那一行指向【会话内】的 durable 副本（tmp 下次载入会被清，指向 tmp 的行过那次载入就是裂图）");
	eq(shot[0]?.saved, true, "那一行 saved:true（卡片收起「保存到会话」按钮、chip 写「已保存」）");
	eq(shot[0]?.savedFrom, tmpImage, "additive 的 savedFrom 记下 tmp 原件（排查「这一行从哪份合成来的」用，客户端不读也能渲染）");
	eq(shot[0]?.mtime, OLD_MTIME_MS, "size/mtime 仍取 tmp 原件的（mtime 是生成时刻，保存不把卡片顶到列表最前）");
	eq(shot[0]?.meta?.seed, 12345, "改写发生在 mergeArtifactMeta 之后 ⇒ seed 留档没丢（sidecar 只在 tmp 原件旁边）");
	eq(shot[0]?.sessionId, SID, "会话归属照旧");
	const extra = items.filter((row) => row.name === "shot-1.png");
	eq(extra.length, 1, "第二次的 shot-1.png 是独立一行（它没有对应的 tmp 原件，不能被合成掉）");
	eq(extra[0]?.saved, true, "会话 store 走出来的行本来就 saved:true");
	eq(extra[0]?.savedFrom, undefined, "那一行不带 savedFrom（它不是合成来的）");
	const paths = items.map((row) => row.path);
	eq(new Set(paths).size, paths.length, "整个列表没有重复路径（去重在 sort/slice 之前跑完）");
}

/* 撞名形状：会话里先有 b.png（别处留档），本次保存落 b-1.png ⇒ 那一行必须合成到 b-1.png。 */
{
	const tmpB = join(TMP_STUB, SID, "image", "b.png");
	writeFileSync(tmpB, "PNG-B-TMP");
	writeFileSync(join(SESSIONS_STUB, SID, "image", "b.png"), "PNG-B-FOREIGN");
	const res = fakeRes();
	await routes.get(`exact ${SAVE}`).handler(postReq({ path: tmpB, sessionId: SID }), res);
	eq(res.statusCode, 200, "撞名的保存 → 200");
	eq(res.json?.path, join(SESSIONS_STUB, SID, "image", "b-1.png"), "落点按 `-<i>` 规则变成 b-1.png");

	const items = await listItems(`scope=session&sessionId=${SID}`);
	const b1 = items.filter((row) => row.name === "b-1.png");
	eq(b1.length, 1, "b-1.png 只有一行");
	eq(b1[0]?.savedFrom, tmpB, "这一行是从 tmp 的 b.png 合成来的（savedFrom 记下原件）");
	eq(b1[0]?.saved, true, "合成行 saved:true");
	const b0 = items.filter((row) => row.name === "b.png");
	eq(b0.length, 1, "会话里先前就存在的 b.png 仍是独立一行（同名兄弟不合并不同来源的文件）");
	eq(b0[0]?.savedFrom, undefined, "那一行不带 savedFrom");
	eq(readFileSync(join(SESSIONS_STUB, SID, "image", "b.png"), "utf8"), "PNG-B-FOREIGN", "会话里那一份先前就存在的同名文件没被覆盖（`-<i>` 规则的意义就在这）");
	ok(existsSync(tmpB), "撞名这次同样是复制：tmp 的 b.png 还在（回执锚点不裂）");
}

/* 没有兄弟的 tmp 行必须完全保持原样（0.7.1 之前什么行为都不改）。 */
{
	const tmpSolo = join(TMP_STUB, SID, "image", "solo.png");
	writeFileSync(tmpSolo, "PNG-SOLO");
	const items = await listItems(`scope=session&sessionId=${SID}`);
	const solo = items.filter((row) => row.path === tmpSolo);
	eq(solo.length, 1, "没保存过的产物：那一行的 path 就是 tmp 原件（没被改写）");
	eq(solo[0]?.saved, false, "没保存过的产物 saved:false（「保存到会话」按钮还在）");
	eq(solo[0]?.savedFrom, undefined, "没兄弟就没有 savedFrom（响应契约只加不减）");
}

/* scope=all：owner 从首段路径推出来，去重同样成立。 */
{
	const items = await listItems("scope=all");
	const shot = items.filter((row) => row.name === "shot.png");
	eq(shot.length, 1, "scope=all 也合成一行（别的会话的根同样走这条逻辑）");
	eq(shot[0]?.sessionId, SID, "scope=all 的 owner 仍从首段路径推出（合成行保住归属）");
	eq(shot[0]?.saved, true, "scope=all 的那一行同样 saved:true");
	const paths = items.map((row) => row.path);
	eq(new Set(paths).size, paths.length, "scope=all 没有重复路径");
	/* 非法 scope 的 400 照旧（本次只动 collected 那段）。 */
	const badRes = fakeRes();
	await routes.get(`exact ${LIST}`).handler(getReq("scope=oops"), badRes);
	eq(badRes.statusCode, 400, "scope 只认 session/all（错误分支未动）");
	const noSid = fakeRes();
	await routes.get(`exact ${LIST}`).handler(getReq("scope=session"), noSid);
	eq(noSid.statusCode, 400, "scope=session 缺 sessionId → 400（校验分支未动）");
}

/* ---------- 4. raw 那条锚点在保存后仍然出图（需求⑥ 的用户可见结果） ---------- */
{
	/* 会话画廊用的就是 `/comfyui/assets/raw?path=<回执里的 tmp 路径>`：改成复制之后原件还在原地，
	   所以这条 GET 不再 404。raw 走的是真 store 的 isManaged 门禁（测试桩碰不到它），
	   因此这里钉的是【文件仍在 tmp 原地】这一事实 + 客户端锚点形状，不真跑 handler。 */
	ok(existsSync(tmpImage), "保存过后回执里的 tmp 路径依然存在 ⇒ raw 不会再 404（这就是不裂图的根因）");
	const rawAt = CLIENT_SRC.indexOf("/comfyui/assets/raw?path=${encodeURIComponent(");
	ok(rawAt > -1, "切片自证:客户端仍然按 path 参数取图（锚点是模板字面量 /comfyui/assets/raw?path=${encodeURIComponent(…)}，形状没改）");
	/* 0.8.0：四处图 src 改走 assetDisplaySrcOf（有显示副本＝thumb-src，没有＝回退 assetRawSrcOf），
	   所以「同一根锚点」这条自证换钉法：raw 那条模板字面量在渲染链路里只剩【一处定义】（helper 自己），
	   剩下两处是 audio 元素与 tts 的地址；调用点仍全走 helper，没有一处把保存后的 dest 拼进渲染地址。 */
	eq([
		(CLIENT_SRC.match(/const assetRawSrcOf = /g) ?? []).length,
		(CLIENT_SRC.match(/comfyui\/assets\/raw\?path=\$\{encodeURIComponent/g) ?? []).length,
		(CLIENT_SRC.match(/assetRawSrcOf\(/g) ?? []).length >= 10,
		(CLIENT_SRC.match(/assetDisplaySrcOf\(/g) ?? []).length >= 5,
	], [1, 3, true, true], "切片自证:内联画廊 / 回合尾 / 灯箱 / 音频 / 托盘全都回落到同一根 raw 锚点（0.8.0 起 helper 是唯一工厂，渲染链路没被改成 dest）");
	/* 0.8.7 t9（真机 m00306）：旧钉「CLIENT_SRC 里 savedFrom 出现 0 次」随修法必然失效 —— 客户端现在要拿
	   savedFrom 当【查找别名】：保存到会话后服务端把 tmp 行改写成会话行（path 换、savedFrom 记原件），而回执 /
	   实时组 / 内联清单里的锚点还是 tmp 那串，只按 path 查就查不到行 ⇒ 「重抽结果」整块连标题一起消失。
	   「方案 C 没混进来」的真正反证因此改钉成两半（上面 312-317 那组 raw / assetDisplaySrcOf 计数钉一条不动）：
	   ① 那两个查表函数各自的切片里确实出现 savedFrom；② 全文件出现次数 = 两切片之内出现次数之和
	   ⇒ 切片之外一次都没有，渲染地址、删除/reveal 的键、保存请求体都没拿 savedFrom 改写。 */
	const indexOfSliceAt = CLIENT_SRC.indexOf("const assetRowIndexOf = (rows) => {");
	const indexOfSliceEnd = CLIENT_SRC.indexOf("const onlyAssetItems = ", indexOfSliceAt);
	ok(indexOfSliceAt > 0 && indexOfSliceEnd > indexOfSliceAt, "切片自证:assetRowIndexOf 与它下面那行 onlyAssetItems 都能定位（别名钉的切片边界自证）");
	const indexOfSlice = CLIENT_SRC.slice(indexOfSliceAt, indexOfSliceEnd);
	const matchSliceAt = CLIENT_SRC.indexOf("const matchAssetRows = (paths, items) => {");
	const matchSliceEnd = CLIENT_SRC.indexOf("/** Fallback: rows whose mtime", matchSliceAt);
	ok(matchSliceAt > 0 && matchSliceEnd > matchSliceAt, "切片自证:matchAssetRows 与它下面那段 windowAssetRows 注释都能定位（别名钉的切片边界自证）");
	const matchSlice = CLIENT_SRC.slice(matchSliceAt, matchSliceEnd);
	ok(indexOfSlice.includes("savedFrom"), "切片自证:assetRowIndexOf 认 savedFrom 别名（保存后回执里的 tmp 锚点仍能命中会话副本行）");
	ok(matchSlice.includes("savedFrom"), "切片自证:matchAssetRows 认 savedFrom 别名（保存后交付行不会跟着消失）");
	ok(indexOfSlice.indexOf("index.set(row.savedFrom, row)") > indexOfSlice.indexOf("index.set(row.path, row)"), "切片自证:别名键是在主键之后补的，且只在 !index.has 时写（同键先出现的行不被覆盖）");
	ok(matchSlice.indexOf("item.savedFrom === anchorPath") < matchSlice.indexOf("paths.includes(item.path)"), "切片自证:savedFrom 精确匹配排在既有精确/后缀两轮【之前】（不改变后两轮的顺序与结果）");
	const savedFromTotal = (CLIENT_SRC.match(/savedFrom/g) ?? []).length;
	const savedFromInSlices = (indexOfSlice.match(/savedFrom/g) ?? []).length + (matchSlice.match(/savedFrom/g) ?? []).length;
	eq(savedFromTotal - savedFromInSlices, 0, `切片自证:savedFrom 只出现在这两处查表别名里（全文件 ${savedFromTotal} 次 = 两切片 ${savedFromInSlices} 次），一次都没混进渲染地址或删除/保存的键`);
	eq((CLIENT_SRC.match(/\.savedFrom\s*=[^=]/g) ?? []).length, 0, "切片自证:客户端只【读】savedFrom，从不写它（行改写只在服务端做）");
	eq((CLIENT_SRC.match(/row\.path\s*=[^=]/g) ?? []).length, 0, "切片自证:客户端不给资产行改 path —— t9 的别名只往 Map 里加一个键，行对象一个字节没动");
}

/* ---------- 4.5 客户端按钮态：真跑一遍 saveResultToSession，dest 才是主键 ---------- */
{
	const fnStart = CLIENT_SRC.indexOf("\t\t\tconst saveResultToSession = async (file) => {");
	const fnEnd = CLIENT_SRC.indexOf("\n\t\t\t};", fnStart);
	ok(fnStart > 0 && fnEnd > fnStart, "切片自证:saveResultToSession 的函数体能单独切出来跑（手法同 verify-tts-form）");
	const makeSave = new Function("window", "sessionId", "savedFiles", "setSavedFiles", "setSaveNote", `${CLIENT_SRC.slice(fnStart, fnEnd + "\n\t\t\t};".length)}\nreturn saveResultToSession;`);
	const tmpPath = "C:/out/shot.png";
	const destPath = join(SESSIONS_STUB, SID, "image", "shot.png");
	let savedSet = new Set();
	const notes = [];
	const calls = [];
	const fakeWindow = {
		fetch: (url, init) => {
			calls.push({ url, body: typeof init?.body === "string" ? init.body : "" });
			return Promise.resolve({ ok: true, status: 200, json: async () => ({ path: destPath }) });
		},
	};
	const save = makeSave(fakeWindow, SID, { has: (f) => savedSet.has(f) }, (update) => { savedSet = update(savedSet); }, (note) => notes.push(note));
	await save(tmpPath);
	eq(calls.length, 1, "第一次点「保存到会话」发且只发一次请求");
	eq(savedSet.has(destPath), true, "按钮态记的是【服务端返回的 dest】（需求点名的「不再只记旧 tmp 路径」）");
	eq(savedSet.has(tmpPath), true, "旧 tmp 键同时保留：按钮递进来的仍是回执里的 tmp 路径，只记 dest 会让它在列表刷新前再点一次、多复制一份 `-<i>`");
	eq(savedSet.size, 2, "两套键并存，没有第三个键混进来（不猜、不多记）");
	await save(tmpPath);
	eq(calls.length, 1, "再点一次不发请求（旧 tmp 键还在 ⇒ 挡板仍然有效）");
	ok(notes.some((note) => note.includes("已保存到会话：shot.png")), "提示文案一字未改（仍是回执里那个文件名，用户认得出自己存的是哪张）");

	let failSet = new Set();
	const failCalls = [];
	const failWindow = { fetch: () => { failCalls.push(1); return Promise.resolve({ ok: false, status: 500 }); } };
	const saveFail = makeSave(failWindow, SID, { has: (f) => failSet.has(f) }, (update) => { failSet = update(failSet); }, () => {});
	await saveFail(tmpPath);
	await saveFail(tmpPath);
	eq(failCalls.length, 2, "失败不进账：再点真的又发一次（0.7.0 需求② 的可重试行为不许退）");
	eq(failSet.size, 0, "失败路径零记账（500 没有可用的响应体 path，dest 也不猜）");

	let brokenSet = new Set();
	const brokenWindow = { fetch: () => Promise.resolve({ ok: true, status: 200, json: async () => { throw new Error("body already consumed"); } }) };
	const saveBroken = makeSave(brokenWindow, SID, { has: (f) => brokenSet.has(f) }, (update) => { brokenSet = update(brokenSet); }, () => {});
	await saveBroken(tmpPath);
	eq(brokenSet.has(tmpPath), true, "响应体读不动时仍记旧 tmp 键：保存真的成功了，不能假装失败");
	eq(brokenSet.size, 1, "读不出 dest 就不猜第二个键");
}

/* ---------- 5. 切片自证：语义改动就这么多，别的多没动 ---------- */
{
	eq((ROUTES_SRC.match(/copyFileSync\(abs, dest\);/g) ?? []).length, 1, "lib/routes/assets.js 里 copyFileSync(abs, dest) 恰 1 处（保存的唯一出口）");
	eq((ROUTES_SRC.match(/renameSync\(abs, dest\);/g) ?? []).length, 0, "旧的 renameSync(abs, dest); 调用不在（那正是需求⑥ 的根因；注释里提到它是解释，不是代码）");
	ok(/^import \{ copyFileSync,/m.test(ROUTES_SRC), "切片自证:node:fs 的 import 里有 copyFileSync（保存原图那条路仍是复制）");
	const renameCallLines = ROUTES_SRC.split("\n").map((line) => line.trim()).filter((line) => /^renameSync\(/.test(line));
	eq(renameCallLines.length, 1, "0.8.0 起 lib/routes/assets.js 里真正的 renameSync 调用只有一行（可拖副本落盘的临时名换名，注释里提到旧原语不算）");
	eq(renameCallLines[0] ?? "", "renameSync(temp, dest);", "切片自证:那唯一一行就是 renameSync(temp, dest)——副本先写 <dest>.tmp 再换名；0.7.1 需求⑥ 的禁令（rename 搬原图）照旧成立");
	ok(ROUTES_SRC.includes("insideRoot(tmpRoot, abs)"), "保存入口的门禁换成 root 变量但判定不变（insideRoot 本体没动）");
	eq((ROUTES_SRC.match(/isManaged\(/g) ?? []).length >= 3, true, "切片自证:delete / raw / reveal 三条仍走 isManaged（本次不放宽任何门禁）");
	ok(ROUTES_SRC.includes("savedSessionSibling(abs, owner, root.pairRoot ?? sessionsRoot)"), "切片自证:去重就是拿 savedSessionSibling 判定（不是靠 mtime 或 size 猜）；1.0.0 T24 需求3 起配对根按【同一代】取（旧根那一行配旧 sessions 根，新根的行缺省仍是 sessionsRoot ⇒ 0.7.1 需求⑥ 那条语义一字未动）");
	ok(/const seenPaths = new Set\(\);/.test(ROUTES_SRC), "切片自证:去重按 path 集合跑（不是按 name，避免不同会话同名被错并）");
	ok(ROUTES_SRC.includes("row.name = basename(sibling);"), "切片自证:改写行连 name 一起换（卡片显示的名字与它真正指向的文件一致）");
	eq(CLIENT_SRC.includes("next.add(dest)"), true, "客户端把服务端返回的 dest 记进按钮态（需求点名的「不再只记旧 tmp 路径」）");
	ok(/if \(savedFiles\.has\(file\)\) return;/.test(CLIENT_SRC), "切片自证:重复点的挡板还在（旧 tmp 键继续有效，所以不会多复制一份）");
	eq(CLIENT_SRC.includes('body: JSON.stringify({ path: file, sessionId })'), true, "切片自证:保存请求仍是「路径 + 会话」的旧形状");
	eq(CLIENT_SRC.includes("showSaveFilePicker"), true, "切片自证:另存为链路还在（本次不受影响）");
}

rmSync(scratch, { recursive: true, force: true });
eq(existsSync(scratch), false, "跑完把 os.tmpdir() 下那个暂存目录删干净（测试不在插件自己的 store 里留东西）");

console.log(`verify-assets-save-semantics: ${assertions} checks${failed ? `, ${failed} FAILED` : ""}`);
process.exit(failed ? 1 : 0);
