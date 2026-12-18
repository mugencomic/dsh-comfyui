/* EPHEMERAL probe for t3 (I-b) F-5 / F-6 / F-3 / F-4 — 队长裁定：保留为 probe（不升格 verify 套件），
   随 I-b 交付搬进 tests/ 并纳入 V1 命令表；它只打印 acceptance 要求的运行时证据，不是回归套件。 */
import { outpaintSourceReasonText, outpaintSourceTicket, outpaintSourceGuard, outpaintSourceSign, outpaintSourceRoots } from "../lib/routes/outpaint.js";
import { readFileSync, writeFileSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let fails = 0;
const ok = (cond, label) => {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}`);
	if (!cond) fails += 1;
};

// ---------- F-5: reason text can name the received extension ----------
const extPlain = outpaintSourceReasonText("ext");
const extTiff = outpaintSourceReasonText("ext", ".tiff");
const extHeic = outpaintSourceReasonText("ext", ".heic");
console.log("ext(单参) =", JSON.stringify(extPlain));
console.log("ext+detail =", JSON.stringify(extTiff));
ok(extPlain === outpaintSourceReasonText("ext", null) && extPlain === outpaintSourceReasonText("ext", undefined), "单参形态一字未变（verify-0.9.3-server §T 三条钉都打在单参上）");
ok(extTiff.includes(".tiff"), "ext + detail 把收到的扩展名写进文案");
ok(extHeic.includes(".heic") && extHeic.includes("只放行 png/jpg"), "detail 是附加：白名单那句还在（:209/:210 的 cjk + 「放行」仍在位）");
ok(outpaintSourceReasonText("not-file", ".png") === outpaintSourceReasonText("not-file"), "非 ext 码位忽略 detail（其它码位文案一字不变）");
ok(outpaintSourceReasonText("no-such-code") === "原图取不出（未归类的原因）", "未知码位仍走通用兜底（verify-0.9.3-server:225 逐字钉）");

// ---------- F-5: mint side carries detail + reachable code set on the board path ----------
const dir = mkdtempSync(join(tmpdir(), "t3-f56-"));
const pngBytes = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000100055dbe4f0000000049454e44ae426082", "hex");
const paths = {
	tiff: join(dir, "sample.tiff"),
	fakePng: join(dir, "fake.png"),
	noExtJunk: join(dir, "noext-junk"),
	noExtPng: join(dir, "noext-png"),
	realPng: join(dir, "real.png"),
	aDir: dir,
	gone: join(dir, "gone.png"),
};
writeFileSync(paths.tiff, "II*\0junk");
writeFileSync(paths.fakePng, "GIF89a-not-a-png-at-all");
writeFileSync(paths.noExtJunk, "definitely-not-a-bitmap-head");
writeFileSync(paths.noExtPng, pngBytes);
writeFileSync(paths.realPng, pngBytes);

for (const key of ["tiff", "fakePng", "noExtJunk", "noExtPng", "realPng", "aDir", "gone"]) {
	const t = outpaintSourceTicket({ image: paths[key], base: dir });
	console.log(`ticket(${key}) =`, JSON.stringify({ code: t.code, detail: t.detail ?? null, hasUrl: typeof t.url === "string" }));
}
const tTiff = outpaintSourceTicket({ image: paths.tiff, base: dir });
const tRel = outpaintSourceTicket({ image: "relative-name.png", base: dir });
ok(tTiff.code === "ext" && tTiff.detail === ".tiff", "铸造侧把 .tiff 交出来（code=ext + detail），board 载荷中文因此能点名扩展名");
ok(outpaintSourceReasonText(tTiff.code, tTiff.detail).includes(".tiff"), "透传链闭合：reasonText(code, detail) 输出含 .tiff");
ok(tRel.code === "not-absolute" && tRel.detail === null && typeof tRel.note === "string", "not-absolute 仍带 note、detail=null（这条闸的行为未动）");

// ---------- F-6: expired ticket vs no ticket ----------
const goodSig = outpaintSourceSign(paths.realPng, statSync(paths.realPng));
const gGood = outpaintSourceGuard({ image: paths.realPng, sig: goodSig, sessionId: "probe-s", cwd: process.cwd() });
const gStale = outpaintSourceGuard({ image: paths.realPng, sig: "deadbeefdeadbeef", sessionId: "probe-s", cwd: process.cwd() });
const gNoSig = outpaintSourceGuard({ image: paths.realPng, sig: "", sessionId: "probe-s", cwd: process.cwd() });
console.log("roots(默认) =", JSON.stringify(outpaintSourceRoots({ sessionId: "probe-s", cwd: process.cwd(), signed: false })));
console.log("guard(合法票) =", JSON.stringify({ code: gGood.code ?? null, signed: gGood.signed, hasErr: gGood.error !== undefined }));
console.log("guard(过期票).code/errorCode =", gStale.code, gStale.errorCode);
console.log("guard(过期票).error =", gStale.error);
console.log("guard(无票).error 前 40 字 =", JSON.stringify(String(gNoSig.error).slice(0, 40)));
ok(gGood.signed === true && gGood.code === "ok" && !gGood.error, "合法票照常放行（成功返回的 error 是 null，闸门未动）");
ok(gStale.code === "out-of-roots" && gStale.errorCode === 400, "过期票码位与状态码不变（out-of-roots + 400）");
ok(String(gStale.error).includes("已经作废") && String(gStale.error).includes("重试"), "过期票有独立中文，并指到扩图卡上的「重试」按钮（client/index.js:13134）");
ok(String(gStale.error).includes("原图不在允许的范围里") && String(gStale.error).includes("宿主附件目录")
	&& String(gStale.error).includes("插件不承认请求方自己填的 cwd"), "过期那一档原样附带旧根判定句（§D4a/§D4b、§L、§N 那三个片段都在位）");
ok(!String(gNoSig.error).includes("已经作废") && String(gNoSig.error).startsWith("原图不在允许的范围里"), "没带票（§N 摘签名那条腿）走一字未变的旧文案");
ok(gNoSig.code === "out-of-roots" && gNoSig.errorCode === 400, "无票那档码位/状态码不变");

// ---------- F-3: static mirror of the pinned negatives + the new dead-branch shape ----------
const src = readFileSync("./lib/routes/outpaint.js", "utf8");
ok(!/push\(process\.cwd\(\)\)/.test(src), "全文件（含注释）不含 push(process.cwd())（params 套件那条「含注释都不许出现」的负控）");
ok(!/: process\.cwd\(\);/.test(src.split("export function outpaintRunParams")[0]), "board/铸票/读回那几段里不再有 `… : process.cwd()` 兜底");
ok(/const boardCwd = isAbsolute\(boardCwdArg\) \? resolve\(boardCwdArg\) : "";/.test(src), "boardCwd 只剩「校验过的绝对会话目录」与「空串」两种形态");
ok(/const sourceAbs = imagePath === "" \? "" : resolve\(boardCwd, imagePath\);/.test(src), "被 params 套件逐字钉住的那行（喂的是剥注释后的代码区）原样在位");
ok((src.match(/: process\.cwd\(\);/g) ?? []).length === 1, "全文件只剩一处 `: process.cwd()` 兜底 = run 路产物落点那条");
ok(/const cwd = typeof body\.cwd === "string" && body\.cwd\.trim\(\) !== "" \? resolve\(body\.cwd\.trim\(\)\) : process\.cwd\(\);/.test(src), "run 路那条 body.cwd 兜底一字未动");

// ---------- F-4 + lib:1700/:1720 cite hygiene ----------
ok(src.includes("if (!isAbsolute(raw))") && src.includes("outpaintSourceTicket 开头的"), "F-4：注释改引到活着的 outpaintSourceTicket 那条绝对路径闸");
ok(/「:224[^\n]*」[^\n]*已不存在/.test(src), "F-4：旧 :224 只作为【已不存在】的历史引用出现");
const op = readFileSync("./lib/outpaint.js", "utf8");
ok(!op.includes("recon 0.9.1 §4") && !op.includes("recon 0.9.1 R6"), ":1700/:1720 的回执文本里内部文档号已清");
ok(op.includes("docs/0.9.1-outpaint-recon.md"), "出处留在注释里，改动者可追");
ok(op.includes("留在 1.0 的系数会把裁剪框缩成只剩那条补边带") && op.includes("作者留在裁剪节点上的旧系数只对应它自己那次画布"), "两条 note 的结论保留、原因改成自解释");

console.log(`\nprobe-0.9.4-outpaint-source: fails=${fails}`);
process.exit(fails === 0 ? 0 : 1);
