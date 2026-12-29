#!/usr/bin/env node
/* tests/verify-gallery-position.mjs — 画廊位置这把键：v1.0.1 需求⑤ 起【答案固定 = dialog（放进会话流）】
 *
 * 历史（读这段的人需要知道，否则会把下面几条当成"回归"）：
 *  · 0.3.0 需求11 加了这把键：strip = 画廊放输入框上方（进度条窗格），dialog = 画廊放进会话流。
 *  · 0.5.0 t16 把【客户端】缺省从 strip 翻成 dialog，并故意没动服务端（当时 lib 在那一刀范围外），
 *    于是出现两层缺省：lib 的 effective 缺省仍是 strip、客户端按 stored 读、没存过用 dialog。
 *    旧版本的 1–5 节钉的就是那套两层语义 —— 那些"缺省 strip"的期望【已被 v1.0.1 需求⑤ 取代】，
 *    本文件按 captain 指令整片改成固定语义（客户端那侧 vet-client 已落地，第 6 节钉它，且他不会改这个文件）。
 *  · v1.0.1 需求⑤：位置不再是可设置项。服务端 resolveGalleryPosition() 与 view().effective 恒回
 *    GALLERY_POSITION_FIXED（"dialog"）；键【仍然照原样读、照原样存、照原样导出导入、parsePatch 照旧校验】——
 *    删掉用户存过的值或让旧 bundle 的 POST 回 400，都是把「改一个显示位置」做成「弄坏别人的设置」。
 *
 * 覆盖：导出常量与文件头自证；固定答案（无存值 / 存过 strip / 存过 dialog / 脏值 / 坏 JSON）；stored 保留用户数据；
 * source 不再因这条死值判成 storage（面板不许对着一个不生效的键显示「已覆盖」）；parsePatch 的收值 / 清值 / 400 文案
 * 逐字未动；GET|POST /comfyui/settings 与 GET /comfyui/client-config 的兼容出口；0.9.5 打包数据（真 fixture）加载；
 * 客户端 store 恒 dialog（第 6 节，源码级）。
 * 真 createSettingsStore + 真路由，零子进程；写盘只在 mkdtemp，绝不碰用户 settings.json。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createSettingsStore, GALLERY_POSITIONS, GALLERY_POSITION_FIXED, POSITIONS, SettingsValidationError } from "../lib/settings.js";
import { registerSettingsRoutes } from "../lib/routes/settings.js";
import { registerStatusRoutes } from "../lib/routes/status.js";
import { ROUTE_BASE } from "../lib/http.js";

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
const eqJson = (actual, expected, what) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const scratchDirs = [];
const freshDir = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
};
const quietLog = { warn() {}, log() {} };
const SET_SRC = readFileSync(join(import.meta.dirname, "..", "lib", "settings.js"), "utf8");

/* ---------- 0. 常量与文档自证 ----------
   GALLERY_POSITIONS 留着不是为了"还能选"，而是 parsePatch 的认值表 + 400 的文案来源（旧 bundle 照旧 200）。
   GALLERY_POSITION_FIXED 是 1.0.1 起唯一的答案，resolver 与 effective 共用它，两处不可能各说一套。 */
eqJson(GALLERY_POSITIONS, ["strip", "dialog"], "GALLERY_POSITIONS 仍是 strip | dialog 两枚（认值与文案用，不是可选项清单）");
eq(GALLERY_POSITION_FIXED, "dialog", "GALLERY_POSITION_FIXED 就是 dialog（放进会话流）");
eqJson(POSITIONS, ["below", "above", "sidebar"], "进度条位置 POSITIONS 原样未动（那是另一把键，本次没碰）");
ok(SET_SRC.slice(0, 2400).includes('"galleryPosition": "strip" | "dialog"'), "文件头 effective 键清单仍列着 galleryPosition（键没从契约里消失）");
ok(SET_SRC.includes("export function resolveGalleryPosition") || SET_SRC.includes("function resolveGalleryPosition"), "resolver 存在（消费方只读 resolver，不各自兜底）");
ok(/return GALLERY_POSITION_FIXED;/.test(SET_SRC), "resolver 的函数体就是那枚固定值（不再 readStored 三元判定）");
eq((SET_SRC.match(/GALLERY_POSITION_FIXED/g) || []).length >= 4, true, "固定值只有一处定义、其余各处引用它（effective / resolver / 文档）");

/* ---------- 1. 固定答案：存什么、存不存、脏值，答案都是 dialog ---------- */
const dirA = freshDir("comfyui-gallery-a-");
const storeA = createSettingsStore(dirA, { log: quietLog });
eq(storeA.view({}).effective.galleryPosition, "dialog", "新装无存值 → effective 是 dialog（1.0.1 起不再有 strip 缺省）");
eq(storeA.resolveGalleryPosition(), "dialog", "resolver 同样回 dialog");
eq(storeA.view({}).stored.galleryPosition, undefined, "没有存值时 stored 不带该键");
eq(storeA.view({}).source, "config", "什么都没有时 provenance 是 config");

const dirB = freshDir("comfyui-gallery-b-");
writeFileSync(join(dirB, "settings.json"), JSON.stringify({ galleryPosition: "strip" }), "utf8");
const storeB = createSettingsStore(dirB, { log: quietLog });
eq(storeB.view({}).effective.galleryPosition, "dialog", "★ 老 settings.json 里存过 strip → 仍然 dialog（旧值不再生效，这是本卡的核心回归钉）");
eq(storeB.resolveGalleryPosition(), "dialog", "★ resolver 也不跟存值走");
eq(storeB.view({}).stored.galleryPosition, "strip", "★ 但用户存过的那个值【照原样留在 stored】：插件不删、不改写用户数据");
eq(storeB.readStored().galleryPosition, "strip", "readStored 也照原样回显（面板/导出包要读「存过什么」仍读得到）");
eq(storeB.view({ galleryPosition: "strip" }).effective.galleryPosition, "dialog", "profile Config 那一侧的形状同样撼不动它（galleryPosition 从来就没有 Config 层）");

const dirC = freshDir("comfyui-gallery-c-");
writeFileSync(join(dirC, "settings.json"), JSON.stringify({ galleryPosition: "dialog" }), "utf8");
const storeC = createSettingsStore(dirC, { log: quietLog });
eq(storeC.view({}).effective.galleryPosition, "dialog", "存过 dialog → 还是 dialog（固定语义下两种存值不可区分地落回同一答案）");
eq(storeC.resolveGalleryPosition(), "dialog", "resolver 跟着固定，而不是跟着存值");

const dirD = freshDir("comfyui-gallery-d-");
writeFileSync(join(dirD, "settings.json"), JSON.stringify({ galleryPosition: "sideways" }), "utf8");
const storeD = createSettingsStore(dirD, { log: quietLog });
eq(storeD.view({}).effective.galleryPosition, "dialog", "脏值不透传：effective 仍是固定的 dialog");
eq(storeD.view({}).stored.galleryPosition, undefined, "脏值不进 stored（非法值照旧被剔掉，这条没变）");
eq(storeD.view({}).source, "config", "脏值不构成 source=storage 的理由");

const dirE = freshDir("comfyui-gallery-e-");
writeFileSync(join(dirE, "settings.json"), "{ this is not json", "utf8");
const storeE = createSettingsStore(dirE, { log: quietLog });
eq(storeE.view({}).effective.galleryPosition, "dialog", "坏 JSON 也不崩、答案仍是 dialog（老数据不能因为固定语义就掀桌）");
eq(storeE.resolveGalleryPosition(), "dialog", "坏 JSON 下 resolver 照常可用");

/* ---------- 2. provenance：这条死值不再让面板声称「已覆盖」 ----------
   键还在 stored 里，但它不参与任何答案 ⇒ 只有它时 provenance 判 config。
   留着旧版「只存 galleryPosition 就判 storage」的期望，等于让面板对着一个不生效的键显示「已覆盖」。 */
const dirF = freshDir("comfyui-gallery-f-");
writeFileSync(join(dirF, "settings.json"), JSON.stringify({ galleryPosition: "strip" }), "utf8");
const storeF = createSettingsStore(dirF, { log: quietLog });
eq(storeF.view({}).source, "config", "只存了 galleryPosition ⇒ provenance 不再判 storage（那条覆盖什么也没改变）");
storeF.applyPatch({ progressPosition: "sidebar" });
eq(storeF.view({}).source, "storage", "存了一把真生效的键之后 provenance 才判 storage");
eq(storeF.view({}).effective.galleryPosition, "dialog", "同一份存值里 galleryPosition 依然是 dialog");
ok(!/^\s*stored\.galleryPosition !== undefined \|\|$/m.test(SET_SRC), "切片自证：provenance 式里已经没有 galleryPosition 那一行");

/* ---------- 3. parsePatch：收值 / 清值 / 拒绝文案逐字未动 ----------
   这一节刻意与旧版几乎一致 —— 兼容不是顺手为之，是刻意的：旧 web bundle 还会 POST 这把键，
   parsePatch 一次校验全部键，在这里回 400 会把别人那一整次保存（其它设置）一起弄坏。 */
const dirG = freshDir("comfyui-gallery-g-");
const storeG = createSettingsStore(dirG, { log: quietLog });
storeG.applyPatch({ galleryPosition: "strip" });
eq(storeG.view({}).effective.galleryPosition, "dialog", "applyPatch 写 strip 之后 effective 仍是 dialog");
eqJson(storeG.readStored().galleryPosition, "strip", "applyPatch 照旧落盘（写入这条键本身没有被拒绝）");
eq(storeG.resolveGalleryPosition(), "dialog", "落盘的值不进 resolver 的答案");
storeG.applyPatch({ galleryPosition: null });
eq(storeG.view({}).stored.galleryPosition, undefined, "传 null 仍然清除存值（清值语义没变）");
eq(storeG.view({}).effective.galleryPosition, "dialog", "清值之后答案不变：dialog 是固定值，不是缺省值");
let patchError = null;
try {
	// 校验在 parsePatch（路由就是先 parsePatch 再 applyPatch）；applyPatch 本身不校验，别拿它测文案
	storeG.parsePatch({ galleryPosition: "sideways" });
} catch (error) {
	patchError = error;
}
ok(patchError instanceof SettingsValidationError, "非法 galleryPosition 仍走 SettingsValidationError（路由据此回 400）");
eq(patchError?.message, `galleryPosition must be one of ${GALLERY_POSITIONS.join(" | ")}`, "拒绝文案逐字未动（旧客户端按这句话显示）");
eqJson(storeG.parsePatch({ galleryPosition: "strip" }), { galleryPosition: "strip" }, "parsePatch 照旧收 strip（收值=兼容，不代表生效）");
eqJson(storeG.parsePatch({ galleryPosition: null }), { galleryPosition: null }, "parsePatch 把 null 原样交给 applyPatch 去清除");
eq(storeG.parsePatch({}).galleryPosition, undefined, "未出现的键不进 patch（合并语义，不会被顺手清掉）");
ok(SET_SRC.includes("`galleryPosition must be one of ${GALLERY_POSITIONS.join(\" | \")}`"), "切片自证：拒绝文案仍由 GALLERY_POSITIONS 拼出");
// 合并语义：这条键既不冲掉别的键，也不被别的键冲掉
storeG.applyPatch({ galleryPosition: "strip", comfyMaxSteps: 20 });
eq(storeG.view({}).effective.comfyMaxSteps, 20, "同一次 patch 里其它键照常生效（兼容通道没有把别的键带坏）");
storeG.applyPatch({ comfyMaxSteps: 30 });
eq(storeG.readStored().galleryPosition, "strip", "改无关键不会把已存的 galleryPosition 冲掉（applyPatch 是合并语义）");
storeG.applyPatch({ progressPosition: "sidebar" });
eq(storeG.view({}).effective.progressPosition, "sidebar", "两把位置键互不干扰：progressPosition 仍可独立设置");
eq(storeG.view({}).effective.galleryPosition, "dialog", "反向亦然：改 progressPosition 之后 galleryPosition 的答案还是 dialog");

/* ---------- 4. 两条 GET 出口 + POST 兼容（真路由，不 mock 校验层） ---------- */
const routes = [];
const fakeCtx = { effect: (fn) => { fn(); } };
const fakeServer = { register: (r) => { routes.push(r); } };
registerSettingsRoutes(fakeCtx, fakeServer, {}, storeG);
registerStatusRoutes(fakeCtx, fakeServer, {}, { snapshot: () => [], subscribe: () => () => {}, publish() {} }, storeG);
const byPath = new Map(routes.map((r) => [r.path, r]));
const call = async (path, method, body) => {
	const res = { statusCode: null, headers: null, text: "", writeHead(status, headers) { res.statusCode = status; res.headers = headers ?? {}; }, end(data) { res.text = data === undefined ? "" : String(data); } };
	const req = { method, url: path };
	if (body !== undefined) {
		req[Symbol.asyncIterator] = () => {
			let sent = false;
			return { next: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: Buffer.from(JSON.stringify(body)) })) };
		};
	}
	await byPath.get(path).handler(req, res);
	return { status: res.statusCode, json: JSON.parse(res.text) };
};
ok(byPath.has(`${ROUTE_BASE}/settings`), "GET|POST /comfyui/settings 已注册");
ok(byPath.has(`${ROUTE_BASE}/client-config`), "GET /comfyui/client-config 已注册");
const got = await call(`${ROUTE_BASE}/settings`, "GET");
eq(got.status, 200, "GET /comfyui/settings → 200");
eq(got.json.effective.galleryPosition, "dialog", "GET 的 effective 带 galleryPosition，且是固定值");
eq(got.json.stored.galleryPosition, "strip", "同一份信封的 stored 仍回显用户存过的旧值（信封没被洗平）");
/* 老 web bundle（1.0.0 及更早的设置页）仍然发这条键：必须 200、必须落盘、必须不 500/不 400。 */
const legacy = await call(`${ROUTE_BASE}/settings`, "POST", { galleryPosition: "strip" });
eq(legacy.status, 200, "★ 旧 bundle POST {galleryPosition:\"strip\"} → 200（不是 400：那次保存不能整批失败）");
eq(legacy.json.effective.galleryPosition, "dialog", "★ 成功响应回显的是固定答案（面板拿到的位置=放进会话流，不会显示成 strip）");
eq(legacy.json.stored.galleryPosition, "strip", "★ 响应里 stored 照原样带回落盘值（不丢用户数据）");
eq(storeG.resolveGalleryPosition(), "dialog", "★ 这条 POST 之后 resolver 仍是 dialog（旧客户端下次拉配置也拿不到 strip）");
const mixed = await call(`${ROUTE_BASE}/settings`, "POST", { galleryPosition: "dialog", comfyMaxSteps: 40 });
eq(mixed.status, 200, "旧 bundle 把 galleryPosition 和别的键一起 POST → 200");
eq(mixed.json.effective.comfyMaxSteps, 40, "同一请求里的其它键照常写入生效（兼容通道不吞键）");
eq(mixed.json.effective.galleryPosition, "dialog", "回显仍是固定值");
eq(storeG.readStored().galleryPosition, "dialog", "存的值照旧落盘（1.0.1 客户端不写这条键，写它的是旧 bundle）");
const bad = await call(`${ROUTE_BASE}/settings`, "POST", { galleryPosition: "sideways" });
eq(bad.status, 400, "POST 非法值 → 400（这条校验保留）");
eq(bad.json.error, `galleryPosition must be one of ${GALLERY_POSITIONS.join(" | ")}`, "400 的 error 文案就是那条拒绝句");
eq(storeG.readStored().galleryPosition, "dialog", "非法 POST 完全不落盘：stored 里仍是上一次合法值（既没写入也没清键）");
const cfg = await call(`${ROUTE_BASE}/client-config`, "GET");
eq(cfg.status, 200, "GET /comfyui/client-config → 200");
eq(cfg.json.galleryPosition, "dialog", "client-config 也输出固定值（老宿主只读这一条时同样拿不到 strip）");
eq(typeof cfg.json.progressPosition, "string", "client-config 的 progressPosition 仍在（固定一把键不是删出口）");
storeG.applyPatch({ galleryPosition: "strip" });
eq((await call(`${ROUTE_BASE}/client-config`, "GET")).json.galleryPosition, "dialog", "存值再怎么改，client-config 的答案都不跟着动");

/* ---------- 5. 真·老数据：0.9.5 打包 data 目录原样喂给服务端 ----------
   这份 fixture 是当年打进插件包的真实 settings.json（里面就有 galleryPosition）。
   需求说「旧 settings.json 里残留的 strip 不再生效但不得崩溃/丢数据」，这条就是拿真数据钉它。 */
const bundled = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "0.9.5-bundled-data", "settings.json"), "utf8"));
ok(bundled.galleryPosition !== undefined, "fixture 里确实带着 galleryPosition（这条 counter-pin 不会空转）");
const dirH = freshDir("comfyui-gallery-h-");
writeFileSync(join(dirH, "settings.json"), JSON.stringify(bundled), "utf8");
const storeH = createSettingsStore(dirH, { log: quietLog });
const viewH = storeH.view({});
eq(viewH.effective.galleryPosition, "dialog", "老打包数据加载后 galleryPosition 是固定 dialog");
eq(viewH.stored.galleryPosition, bundled.galleryPosition, "老数据里那一枚原样留在 stored（导入导出与「存过什么」都不受影响）");
eq(Object.keys(bundled).every((key) => key in viewH.stored || key in viewH.effective || key === "galleryPosition"), true, "老数据里其它键一个没丢（固定一把键不是一场数据迁移）");

/* ---------- 6. 客户端（vet-client 已落地 1.0.1 需求⑤）：store 恒 dialog，setter 是空操作 ----------
   契约把 client/index.js 划给 vet-client，他不会改这个文件 ⇒ 服务端侧的固定语义在这里钉住客户端那一半。
   钉的是「位置不可被外部值改变」这件事，不是某个具体写法：常量、store 初值、空 setter、
   面板不再有那一栏、导入映射不再采纳这把键。 */
const CLIENT_SRC = readFileSync(join(import.meta.dirname, "..", "client", "index.js"), "utf8");
/* 客户端那份 1.0.1 的注释里【逐字记着被删掉的旧 UI】（legend + 两枚 radio + 那两条文案 + 那条 name），
   这是刻意留的现场记录。所以下面的形状钉一律跑在抠掉注释的代码文本上：注释提到旧 UI 不算把它装回来，
   真出现在代码里才算。（措辞类钉仍跑全文，那类文案在注释里也不该留。） */
const CLIENT_CODE = CLIENT_SRC.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^[ \t]*\/\/.*$/gm, "");
ok(/const GALLERY_POSITION_DEFAULT = "dialog";/.test(CLIENT_CODE), "客户端那枚常量是 dialog（两端同一枚值）");
ok(/let galleryPosition = GALLERY_POSITION_DEFAULT;/.test(CLIENT_CODE), "模块 store 的初值就是那枚常量");
ok(/const getGalleryPosition = \(\) => galleryPosition;/.test(CLIENT_CODE), "读取口形状未动（消费方照旧订阅，恒得 dialog）");
ok(/const setGalleryPosition = \(\) => \{\};/.test(CLIENT_CODE), "★ setter 退成空操作：外部交来的值（旧 stored、旧 client-config、老 bundle 的直接调用）一律落不了地");
eq(CLIENT_CODE.match(/(^|[^A-Za-z])galleryPosition\s*=[^=]/g)?.length, 1, "★ 代码里给 galleryPosition 赋值的只有 store 初值那一处（没有任何路径能把它改成 strip）");
/* 设置页那一栏：客户端是 hyperscript（h("input", { name: "..." })），不是 JSX 的 name="..."；
   旧版那条 name 属性在 1.0.1 被整个删掉，只剩注释里记着它 —— 所以两种写法都要在代码文本里绝迹。 */
ok(!/name:\s*"comfyui-gallery-position"/.test(CLIENT_CODE) && !/name="comfyui-gallery-position"/.test(CLIENT_CODE), "★ 设置页那一栏（两条 radio）已从客户端代码里消失：不再给用户第二档位置");
ok(!/changeGalleryPosition\s*[=(]/.test(CLIENT_CODE), "「先广播 store 再 POST {galleryPosition}」那条通道已撤（客户端不再往 settings.json 写这把键）");
/* 导入后重读那一屏的字段映射（client 的 hostSettingsFieldsOf）里不能再有这把键：
   旧 settings.zip / 旧 settings.json 带着 "strip" 导进来，客户端也不采纳它。切片找不到就判失败 ——
   这枚钉不许因为函数改名或整段被删就空转。 */
const IMPORT_MAP = CLIENT_CODE.match(/const hostSettingsFieldsOf = \(payload\) => \{[\s\S]*?\n\t\t\};/);
ok(IMPORT_MAP !== null, "切片自证：能在客户端代码里切出 hostSettingsFieldsOf（导入后重读的字段映射）");
ok(IMPORT_MAP !== null && !IMPORT_MAP[0].includes("galleryPosition"), "★ 导入映射里没有 galleryPosition（旧包里那枚值不会被采纳回界面）");
ok(!/payload\.effective\.galleryPosition/.test(CLIENT_CODE), "客户端不读服务端 effective 的 galleryPosition 缺省（0.5.0 t16 那条限制，固定语义下更不会复活）");
ok(!CLIENT_SRC.includes("回合末尾画廊"), "旧措辞「回合末尾画廊」在客户端绝迹（0.5.0 的画廊长在回合开头）");
/* 旧版这里有三枚钉：要求「两条位置文案都在」（旧 :154）、「各只出现一次」（旧 :156）、「dialog 排在 strip 之前」（旧 :157）。
   1.0.1 需求⑤ 把那一栏整个删了 ⇒ 三枚按 captain 指令一起翻面：那两条 radio 选项标签在代码里【一处都不许再出现】，
   出现即说明有人把位置选择器又装了回来。真源是 vet-client 改完后的 client/index.js，不要求它恢复旧 UI。 */
eqJson([CLIENT_CODE.split('["dialog", "放进会话流').length - 1, CLIENT_CODE.split('["strip", "放进输入框上方').length - 1], [0, 0], "★ 旧三枚翻面：两条位置 radio 文案在客户端代码里彻底绝迹（设置页没有第二档了）");
ok(!/\[\s*"dialog"\s*,\s*"放进会话流/.test(CLIENT_CODE) && !/\[\s*"strip"\s*,\s*"放进输入框上方/.test(CLIENT_CODE), "★ 换行/缩进变体也一样绝迹（选项表没被挪个位置偷偷留着）");
ok(!/[{,]\s*galleryPosition\s*:/.test(CLIENT_CODE), "★ 客户端代码里任何对象字面量/请求体都不再带 galleryPosition 这个键（不写它、也不把它塞进导入映射）");

for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
console.log(`${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}
console.log("ALL PASS");
