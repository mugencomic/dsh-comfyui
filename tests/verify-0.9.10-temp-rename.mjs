#!/usr/bin/env node
/* verify-0.9.10-temp-rename.mjs — 0.9.10 需求7：「不保留副本」时产物也要按条目改名。
 *
 * 缺陷本体（用户报的现象：从 ComfyUI temp 拉回本地的资产，重命名机制似乎不生效）：
 *   保留副本模式下 rewriteSavePaths 把 filename_prefix 写成 `dsh-comfyui/<kind>/<条目 stem>`，
 *   ComfyUI 自己就把名字写成 `<stem>_00001_.png`（ComfyUI nodes.py:1719 拼的是
 *   `f"{filename}_{counter:05}_.png"`，folder_paths.get_save_image_path 交出的 filename 就是 prefix 的
 *   basename）⇒ 名字里本来就带着条目名。不保留副本时 rewriteSinksForTempDelivery 把出口整包换成核心
 *   PreviewImage / PreviewAudio —— 那两类【没有 filename_prefix 输入】（ComfyUI 的
 *   `class PreviewImage(SaveImage)` 把 output_dir 钉成 get_temp_directory()，并给 prefix 追加
 *   `_temp_<5 个随机字母>`）⇒ 交回的名字是 `ComfyUI_temp_oimpn_00001_.png`，而落盘那一步
 *   （lib/runtime.js 四条产物循环里的 saveUnique(outDir, item.filename, bytes)）一直原样用它
 *   ⇒ 前缀机制被整体绕过。仓库里看得见证据：tmp/session-&lt;sid&gt;/inpaint/ComfyUI_temp_oimpn_00001_.png
 *   与同名的 seed sidecar（同一个 bug 的两半）。
 *
 * 本套件钉五条：
 *   §1 命名口径：stem 清洗与 rewriteSavePaths 写进图里的那一段同源（同一个 saveStemOf）；
 *   §2 判定矩阵：标记才是开关（没标记的 SaveImage / VHS / latent / 作者自画的 PreviewImage 一律不改），
 *      counter 数字、分隔形状与扩展名照搬（图像有尾下划线、音频没有 —— 两种模式因此同形）；
 *   §3 端到端：假 ComfyUI + 真 submitAndTrack，temp 出口落的就是 `<stem>_<counter>_.png`，
 *      两抽撞名仍走 saveUnique 的 -dshN，保留副本 / VHS / latent / 音频各自的名字如预期；
 *   §4 下游跟着最终名走：seed sidecar、可拖缩略图候选名、托盘落点闸；
 *   §5 源码面：四条循环各接一次且顺序是 取图 → 改名 → 写字节；debug 探针那一步不许接；
 *      判定里不出现「按名字猜」；verify-preview-pipeline.mjs §4 钉住的三条字面量仍在原位。
 *
 * 变异代价（给复核者）：删掉标记判定 → §2/§3 的保留副本与 VHS 三条当场红；把改名挪到 saveUnique 之后
 *   → §3 全红且 §5 的顺序钉红；把 counter 正则放宽到 /_\d+$/ → §2 的日期尾巴（photo_2026_01_02.png）红；
 *   把改名写成给文件名加后缀（而不是换 stem 段）→ §2 的口径等式红。
 *
 * 跑法：node tests/verify-0.9.10-temp-rename.mjs      （DSH_TEST_VERBOSE=1 出声；不连真 ComfyUI，假服务起在本机随机端口）
 */
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const log = process.env.DSH_TEST_VERBOSE === "1";
const say = (...a) => log && console.log("·", ...a);

let pass = 0;
const fails = [];
const ok = (cond, label) => { if (cond) { pass += 1; say(label); } else fails.push(label); };
const eq = (label, got, want) => ok(Object.is(got, want) || JSON.stringify(got) === JSON.stringify(want), `${label} → 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
const has = (label, hay, needle) => ok(String(hay).includes(needle), `${label} → 里找不到 ${JSON.stringify(needle)}`);

const rt = await import("../lib/runtime.js");
const wf = await import("../lib/workflows.js");
const assets = await import("../lib/assets.js");
const RUNTIME_SRC = readFileSync(join(ROOT, "lib", "runtime.js"), "utf8");

/* ══════════════════ §1 命名口径的算法面 ══════════════════ */
const STEM = (name) => rt.saveStemOf(name);
ok(typeof rt.saveStemOf === "function", "lib/runtime.js 导出 saveStemOf（prefix 与落盘改名共用一把尺子）");
ok(typeof rt.tempSinkLandedName === "function", "lib/runtime.js 导出 tempSinkLandedName（判定只有一处实现）");
eq("stem 清洗：空格与括号换成 _，点与连字符留着", STEM("krea2-t2i (v2)"), "krea2-t2i__v2_");
eq("stem 清洗：中文名塌成一串 _（这是 rewriteSavePaths 一直以来的口径，两种模式一起塌，不是这次改出来的）", STEM("探针 高清放大 01"), "________01");
eq("stem 清洗：空名兜底 upload", [STEM(""), STEM(null), STEM(undefined)], ["upload", "upload", "upload"]);
eq("stem 清洗：全非法字符也不会变成空串", STEM("@@@"), "___");
eq("prefix 的根没动（0.9.5 需求7 的 dsh-comfyui/<kind>/ 口径）", wf.ASSET_SAVE_PREFIX, "dsh-comfyui/tmp");
/* savePrefixOf（私有）与改名读的是同一个函数：源码级交叉验证，两份正则迟早漂开 */
const prefixBody = RUNTIME_SRC.slice(RUNTIME_SRC.indexOf("function savePrefixOf(state)"), RUNTIME_SRC.indexOf("function savePrefixOf(state)") + 220);
has("savePrefixOf 把 stem 交给 saveStemOf", prefixBody, "${saveStemOf(state?.entry?.name)}");
ok(!prefixBody.includes("replace(/[^A-Za-z0-9._-]"), "savePrefixOf 自己不再写清洗正则（避免两处各改一半）");
/* rewriteSavePaths 写进图里的那一段，就是改名要复刻的那一段 */
const g0 = { "9": { class_type: "SaveImage", inputs: { images: ["3", 0], filename_prefix: "用户自己写的前缀" } } };
wf.rewriteSavePaths(g0, `dsh-comfyui/image/${STEM("probe-upscale-01")}`);
eq("rewriteSavePaths 写出的 prefix 末段 === 改名用的 stem", basename(g0["9"].inputs.filename_prefix), STEM("probe-upscale-01"));

/* ══════════════════ §2 判定矩阵 ══════════════════ */
const ENTRY = "probe-upscale-01";
const E = STEM(ENTRY);
const marked = { "9": { class_type: "PreviewImage", inputs: { images: ["3", 0] }, properties: { dshTempSink: true } } };
const name = (filename, opts = {}) => rt.tempSinkLandedName({
	graph: "graph" in opts ? opts.graph : marked,
	nodeId: "nodeId" in opts ? opts.nodeId : "9",
	filename,
	entryName: "entryName" in opts ? opts.entryName : ENTRY,
});

eq("图像 temp 名 → 换 stem 段、留 counter 与尾下划线", name("ComfyUI_temp_oimpn_00001_.png"), `${E}_00001_.png`);
eq("counter 长到六位也照搬（get_save_image_path 的 counter 会自己长位）", name("ComfyUI_temp_xabcd_123456_.png"), `${E}_123456_.png`);
eq("音频 temp 名 → ComfyUI 的音频口径没有尾下划线，照搬形状（_ui.py:288）", name("ComfyUI_00007.flac"), `${E}_00007.flac`);
eq("中文条目名塌成的那串 _ 也照样能用（与 prefix 同一条清洗）", name("ComfyUI_temp_q_00001_.png", { entryName: "图像 高清放大 v2" }), `${STEM("图像 高清放大 v2")}_00001_.png`);
eq("节点号给数字也认（history 的键有时是数字键，标记查的是同一个节点）", name("ComfyUI_temp_q_00001_.png", { nodeId: 9 }), `${E}_00001_.png`);
eq("条目名缺省 → 与 prefix 同一个兜底词", name("ComfyUI_temp_q_00003_.png", { entryName: null }), "upload_00003_.png");
/* 没有标记的一律不改：保留副本模式的 SaveImage、VHS（保 class，prefix 本来就生效）、作者自画的 PreviewImage */
eq("保留副本模式的 SaveImage 不改名", name(`${E}_00002_.png`, { graph: { "9": { class_type: "SaveImage", inputs: { filename_prefix: "dsh-comfyui/image/probe" } } } }), null);
eq("VHS_VideoCombine 不改名（它自己有 prefix，temp 时也生效）", name("tmp_00001-audio.mp4", { graph: { "9": { class_type: "VHS_VideoCombine", inputs: { file_display: ["3", 0] } } } }), null);
eq("作者本来就画好的 PreviewImage 不改名（没有标记就不是插件换出来的出口）", name("ComfyUI_temp_q_00001_.png", { graph: { "9": { class_type: "PreviewImage", inputs: {} } } }), null);
/* 形状不合预期就不动：不造一个谁也认不出的名字 */
eq("没有扩展名 → 不动", name("whatever_00001_"), null);
eq("counter 形状不合（VHS 那种 tmp_00001-audio.mp4）→ 不动", name("tmp_00001-audio.mp4"), null);
eq("日期尾巴不是 counter（photo_2026_01_02.png）→ 不动（位数下限挡住误判）", name("photo_2026_01_02.png"), null);
eq("改过一次就不再套第二层（同一 item 走两遍是幂等的）", name(name("ComfyUI_temp_oimpn_00001_.png")), E + "_00001_.png");
eq("入参残缺不炸：graph 为 null", name("a_00001_.png", { graph: null }), null);
eq("入参残缺不炸：nodeId 为 null", name("a_00001_.png", { nodeId: null }), null);
eq("入参残缺不炸：filename 为 null", name(null), null);
/* 命名口径等式：temp 模式改出来的名 == 保留副本模式 ComfyUI 自己会写出的那个 basename */
const counter = "00042";
eq("口径等式：temp 改名 == 保留副本模式 ComfyUI 写出的 basename（同 stem、同 counter、同扩展名）",
	name(`ComfyUI_temp_zzzzz_${counter}_.png`), `${E}_${counter}_.png`);

/* ══════════════════ §2b F-R7-2（1.0.0 t6）：认不出计数器尾段时的兜底 ══════════════════
   登记：docs/0.9.x-backlog.md（F-R7-2，出处 docs/0.9.10-review-r8-followup.md §F-R7-2）。
   病根：TEMP_LANDED_COUNTER_RE 认不出 4–10 位计数器时，以前【原样留着】——`ComfyUI_temp_<5 随机>…` 那串噪声
   直接落进产物与 debug 步骤图；debug 那一路里同一步同抽数的两颗探针还会撞成同一个名字，只能靠 saveUnique 的
   -dshN 区分。兜底只对【带 ComfyUI_temp_ 前缀】的名字生效：§2 :94-96 那三条形状钉（无扩展名 / VHS / 日期尾巴）
   正是这条边界，动到边界就会红在这里。 */
const fbName = name("ComfyUI_temp_x.png");
ok(typeof fbName === "string" && new RegExp(`^${E}_[0-9a-z]{6}\\.png$`).test(fbName),
	`§2b 畸形 temp 名不再原样漏出：换成「条目 stem + 原名短哈希」（实得 ${JSON.stringify(fbName)}）`);
eq("§2b 短哈希稳定可复现：同一个原名两次调用得到同一个名字", name("ComfyUI_temp_x.png"), fbName);
ok(fbName !== name("ComfyUI_temp_y.png"), "§2b 不同原名的兜底名互不相同（两抽/两节点的探针不会全靠 -dshN 区分）");
eq("§2b 幂等：兜底改过一次之后第二次不再套第二层（新名不带噪声前缀 ⇒ 判定回 null）", name(fbName), null);
eq("§2b 边界：不带 ComfyUI_temp_ 前缀的名字即使认不出计数器也照旧原样", name("weird_export_name.png"), null);
eq("§2b 边界：VHS 那种带短数字尾巴的名字仍不动（前缀闸先挡掉）", name("tmp_00001-audio.mp4"), null);
/* debug 探针那一路：同一个兜底口径，且不再有「把噪声原样带出去」的分支 */
ok(typeof rt.debugProbeStem === "function", "§2b debugProbeStem 可测（导出只为离线套件，调用点仍只有一处）");
const probeA = rt.debugProbeStem({ filename: "ComfyUI_temp_x.png", entryName: ENTRY });
const probeB = rt.debugProbeStem({ filename: "ComfyUI_temp_zz.png", entryName: ENTRY });
ok(new RegExp(`^${E}_[0-9a-z]{6}$`).test(probeA), `§2b 畸形 temp 的探针 stem 换成条目 stem + 短哈希（实得 ${JSON.stringify(probeA)}）`);
ok(probeA !== probeB, "§2b 同一步两颗探针的畸形 temp 名兜底后不同名（原来只能靠 saveUnique 的 -dshN）");
eq("§2b 条目名取不到时兜底词仍是 probe（不冒充 upload）", /^probe_[0-9a-z]{6}$/.test(rt.debugProbeStem({ filename: "ComfyUI_temp_x.png", entryName: null })), true);
eq("§2b 正常形状（带计数器）一字未改：counter 与尾下划线原样保留",
	rt.debugProbeStem({ filename: "ComfyUI_temp_qwerty_00007_.png", entryName: ENTRY }), `${E}_00007_`);
eq("§2b 不是 temp 形状的探针名仍原样（out_00001.png ⇒ out_00001；0.9.1 那条功能钉的口径）",
	rt.debugProbeStem({ filename: "out_00001.png", entryName: ENTRY }), "out_00001");
/* 源码面：兜底只在两处使用点各一次，且交付出口那处仍先过前缀闸（不放宽成「任何名字」） */
eq("§2b tempLandedFallbackTail 的定义 + 两处使用点，共三处", (RUNTIME_SRC.match(/tempLandedFallbackTail\(/g) ?? []).length, 3);
const sinkBody = RUNTIME_SRC.slice(RUNTIME_SRC.indexOf("export function tempSinkLandedName("), RUNTIME_SRC.indexOf("function applyTempSinkLandedName"));
has("§2b 交付出口的兜底前先过前缀闸（不带噪声前缀一律 null = 原样）", sinkBody, `if (!base.startsWith(TEMP_LANDED_NOISE_PREFIX)) return null;`);
ok(!/if \(tail === null\) return null;/.test(sinkBody), "§2b 「认不出就整个不动」那条单边分支已换成前缀闸 + 兜底");
const probeBody = RUNTIME_SRC.slice(RUNTIME_SRC.indexOf("export function debugProbeStem("), RUNTIME_SRC.indexOf("export function debugProbeStem(") + 900);
has("§2b 探针那处也走同一兜底", probeBody, "return `${entryStem}${tempLandedFallbackTail(stem)}`;");
ok(!probeBody.includes("if (tail === null) return stem;"), "§2b 探针不再把畸形 temp 噪声原样带出去");

/* ══════════════════ §3 端到端：假 ComfyUI + 真 submitAndTrack ══════════════════ */
const PNG = (fill) => {
	const rows = [];
	for (let y = 0; y < 4; y += 1) {
		const row = Buffer.alloc(1 + 6 * 3);
		for (let x = 0; x < 6; x += 1) {
			row[1 + x * 3] = fill;
			row[2 + x * 3] = 255 - fill;
			row[3 + x * 3] = (x * 17 + y * 29 + fill) % 256;
		}
		rows.push(row);
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(6, 0);
	ihdr.writeUInt32BE(4, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	const chunk = (type, data) => {
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.length);
		const t = Buffer.from(type, "ascii");
		let crc = ~0;
		for (const byte of Buffer.concat([t, data])) {
			crc ^= byte;
			for (let k = 0; k < 8; k += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
		}
		const tail = Buffer.alloc(4);
		tail.writeUInt32BE(~crc >>> 0);
		return Buffer.concat([len, t, data, tail]);
	};
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(Buffer.concat(rows))),
		chunk("IEND", Buffer.alloc(0)),
	]);
};

/** 只回 /prompt + /history + /view 的假 ComfyUI（产物由调用方给死；/view 每次发下一份字节）。 */
async function fakeComfyUI(historyOutputs, bytesList) {
	let viewSeq = 0;
	const server = createServer((req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		if (req.method === "POST" && url.pathname === "/prompt") {
			req.on("data", () => {});
			req.on("end", () => {
				res.statusCode = 200;
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ prompt_id: "pid-0910" }));
			});
			return;
		}
		if (url.pathname.startsWith("/history/")) {
			res.statusCode = 200;
			res.setHeader("content-type", "application/json");
			const pid = decodeURIComponent(url.pathname.slice("/history/".length));
			res.end(JSON.stringify({ [pid]: { status: { status_str: "success", completed: true }, outputs: historyOutputs } }));
			return;
		}
		if (url.pathname === "/view") {
			res.statusCode = 200;
			res.setHeader("content-type", "application/octet-stream");
			res.end(Buffer.from(bytesList[Math.min(viewSeq, bytesList.length - 1)]));
			viewSeq += 1;
			return;
		}
		res.statusCode = 404;
		res.end("{}");
	});
	await new Promise((listen) => server.listen(0, "127.0.0.1", listen));
	return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((done) => server.close(done)) };
}

async function runOnce({ graph, kind, entryName, outDir, historyOutputs, bytesList, toolName = "comfy_generate" }) {
	const server = await fakeComfyUI(historyOutputs, bytesList);
	const busJob = {
		id: `job-${kind}-${basename(outDir)}-${historyOutputs ? Object.keys(historyOutputs).join("_") : "x"}`,
		promptId: "", workflow: entryName, kind, label: `${kind} 一发`, value: 0, max: 100,
		...rt.busJobAttribution({ name: toolName, agent: { session: { id: "session-0910" } } }),
	};
	const bus = { start: () => {}, update: () => {}, finish: () => {} };
	try {
		return await rt.submitAndTrack(
			{ get: () => undefined }, // 没有 attachments 服务 ⇒ 预览 / 可拖副本 / 内联三条链路不触发，本段只钉落盘名
			{ timeoutMs: 8000 },
			{ name: entryName },
			graph,
			kind,
			server.base,
			"client-0910",
			busJob,
			{ signal: undefined, name: toolName, agent: { session: { id: "session-0910" } } },
			bus,
			outDir,
			false,
		);
	} finally {
		await server.close();
	}
}

/** 真链路里 temp 模式的图是怎么到 submitAndTrack 手里的：先写 prefix，再换出口（顺序不能反）。
    落点目录刻意做成 tmp/<sessionId>/<kind>/ 的形状 —— 托盘的落点闸（assets.pluginLandingFile）认这个形状。 */
function tempDir(caseTag, kind) {
	const sidRoot = join(scratch, `sid-${caseTag}`);
	const outDir = join(sidRoot, kind);
	mkdirSync(outDir, { recursive: true });
	return { sidRoot, outDir };
}
function tempSinkGraph(entryName, sink) {
	const graph = { "3": { class_type: "LoadImage", inputs: { image: "src.png" } }, "9": sink ?? { class_type: "SaveImage", inputs: { images: ["3", 0], filename_prefix: "用户自己写的前缀" } } };
	wf.rewriteSavePaths(graph, `dsh-comfyui/image/${STEM(entryName)}`);
	wf.rewriteSinksForTempDelivery(graph);
	return graph;
}
const scratch = mkdtempSync(join(tmpdir(), "dsh-0910-rename-"));

/* ---- §3.1 temp 模式图像 ---- */
{
	const entryName = "probe-upscale-01";
	const stem = STEM(entryName);
	const { sidRoot, outDir } = tempDir("image-temp", "image");
	const graph = tempSinkGraph(entryName);
	eq("夹具形状：出口已换成核心 PreviewImage（这就是不保留副本）", graph["9"].class_type, "PreviewImage");
	eq("夹具形状：换出来的出口带 dshTempSink 标记", graph["9"].properties?.dshTempSink, true);
	eq("夹具形状：PreviewImage 没有 filename_prefix 输入 ⇒ 前缀机制必然落空（这就是 bug 本体）", "filename_prefix" in graph["9"].inputs, false);
	ok(wf.isDeliverySinkNode(graph["9"]) === true, "夹具形状：换出来的出口仍算交付出口（否则产物根本收不回来）");

	const bytes = [PNG(10), PNG(11)];
	const outcome = await runOnce({
		graph, kind: "image", entryName, outDir,
		historyOutputs: { "9": { images: [{ filename: "ComfyUI_temp_oimpn_00001_.png", subfolder: "", type: "temp" }] } },
		bytesList: bytes,
	});
	const wantName = `${stem}_00001_.png`;
	eq("§3.1 落盘名 = <条目 stem>_<ComfyUI counter>_.png（不再是 ComfyUI_temp_oimpn_00001_.png）", outcome.files.map((p) => basename(p)), [wantName]);
	ok(existsSync(join(outDir, wantName)), "§3.1 改过名的文件在盘上");
	eq("§3.1 盘上不留下 ComfyUI 的 temp 名（改名发生在写字节之前，不落两份）", existsSync(join(outDir, "ComfyUI_temp_oimpn_00001_.png")), false);
	eq("§3.1 改名只动名字，不动字节", readFileSync(join(outDir, wantName)).equals(Buffer.from(bytes[0])), true);
	eq("§3.1 artifacts 里的 path 跟着改名 ⇒ seed sidecar / 回合尾画廊 / 实时带看见同一个名字", outcome.artifacts.map((row) => [basename(row.path), row.kind]), [[wantName, "image"]]);
	eq("§3.1 seed sidecar 的配对名跟着最终名（<产物名>.json 同目录）", basename(rt.artifactSidecarPath(outcome.files[0])), `${stem}_00001_.json`);
	eq("§3.1 可拖缩略图的候选名跟着最终名", basename(assets.thumbPathFor(outcome.files[0])), `${stem}_00001_.png`);
	/* 托盘：落点闸与扫盘都按最终名看得见（写一份 sidecar 进去，证配对不断）。
	   1.0.0 起这两个助手都按【根】判形状：扫的地方可以是 <根>/<会话>，判的是相对根的那三段
	   <会话>/<kind>/<文件>（正是上面 tempDir 造的那个形状）——所以这里把根显式传进去，
	   别让助手拿会话目录当根、把三段判成两段。RESIDUAL-1（tmp/<kind>/<文件> 那种两段的越界落点）
	   就是被这条收紧拦掉的，判据钉在 tests/verify-1.0.0-longterm.mjs §B。 */
	writeFileSync(rt.artifactSidecarPath(outcome.files[0]), "{}");
	const seen = [...assets.walkPluginAssets(sidRoot, scratch)].map((p) => basename(p)).sort();
	eq("§3.4 托盘看得见改名后的产物与它的 sidecar（tmp/<sid>/<kind>/ 的目录形状没变）", seen, [`${stem}_00001_.json`, wantName].sort());
	ok(assets.pluginLandingFile(scratch, outcome.files[0]) === true, "§3.4 落点闸认这个名字（改名没把文件掉出插件的落点约定）");

	/* ---- §3.2 两抽撞名 ---- */
	const clash = tempDir("image-clash", "image");
	const clashGraph = tempSinkGraph(entryName);
	const clashHistory = { "9": { images: [{ filename: "ComfyUI_temp_bzfrq_00001_.png", subfolder: "", type: "temp" }] } };
	const first = await runOnce({ graph: clashGraph, kind: "image", entryName, outDir: clash.outDir, historyOutputs: clashHistory, bytesList: [PNG(31)] });
	const second = await runOnce({ graph: clashGraph, kind: "image", entryName, outDir: clash.outDir, historyOutputs: clashHistory, bytesList: [PNG(32)] });
	eq("§3.2 第一抽的名字", first.files.map((p) => basename(p)), [`${stem}_00001_.png`]);
	eq("§3.2 第二抽走 saveUnique 的碰撞后缀，不覆盖第一抽", second.files.map((p) => basename(p)), [`${stem}_00001_-dsh1.png`]);
	ok(existsSync(first.files[0]) && existsSync(second.files[0]), "§3.2 两张都在盘上");
	eq("§3.2 第二抽落的是自己的字节（改名不影响 /view：取图仍按 ComfyUI 交回的名字）", readFileSync(second.files[0]).equals(Buffer.from(PNG(32))), true);
	eq("§3.2 两抽的名字都带着条目 stem（改名对每一抽都生效，不是只第一抽）", second.files.map((p) => basename(p).startsWith(`${stem}_`)), [true]);
}

/* ---- §3.3 保留副本模式一字未改 ---- */
{
	const entryName = "probe-keep-02";
	const stem = STEM(entryName);
	const { outDir } = tempDir("image-keep", "image");
	const graph = { "3": { class_type: "LoadImage", inputs: { image: "src.png" } }, "9": { class_type: "SaveImage", inputs: { images: ["3", 0], filename_prefix: "用户自己写的前缀" } } };
	wf.rewriteSavePaths(graph, `dsh-comfyui/image/${stem}`); // 保留副本：只写 prefix，不换出口
	eq("§3.3 夹具形状：出口仍是作者写的 SaveImage（没有标记）", graph["9"].class_type, "SaveImage");
	const outcome = await runOnce({
		graph, kind: "image", entryName, outDir,
		historyOutputs: { "9": { images: [{ filename: `${stem}_00002_.png`, subfolder: "dsh-comfyui/image", type: "output" }] } },
		bytesList: [PNG(44)],
	});
	eq("§3.3 保留副本那条路的落盘名一字未改（本来就已经带条目名）", outcome.files.map((p) => basename(p)), [`${stem}_00002_.png`]);
}

/* ---- §3.4 视频：VHS 与 latent 出口不碰 ---- */
{
	const entryName = "probe-video-03";
	const { outDir } = tempDir("video-vhs", "video");
	const graph = {
		"3": { class_type: "LoadImage", inputs: { image: "src.png" } },
		"9": { class_type: "VHS_VideoCombine", inputs: { file_display: ["3", 0], format: "video/h264-mp4", frame_rate: "24", filename_prefix: "dsh-comfyui/video/probe-video-03", ping_on_completion: false } },
		"11": { class_type: "SaveLatent", inputs: { samples: ["3", 0], filename_prefix: "dsh-comfyui/video/probe-video-03/latent" } },
	};
	wf.rewriteSinksForTempDelivery(graph);
	eq("§3.4 VHS 保 class（它自己有 prefix，temp 时也照样生效）", graph["9"].class_type, "VHS_VideoCombine");
	eq("§3.4 VHS 不带 temp 出口标记", graph["9"].properties?.dshTempSink, undefined);
	eq("§3.4 作者自写的 SaveLatent 也不带标记（rewriteSinksForTempDelivery 不碰 latent 出口）", graph["11"].properties?.dshTempSink, undefined);
	const outcome = await runOnce({
		graph, kind: "video", entryName, outDir, toolName: "comfy_video",
		historyOutputs: {
			"9": { gifs: [{ filename: "tmp_00001-audio.mp4", subfolder: "dsh-comfyui/video/probe-video-03", type: "temp" }] },
			"11": { latents: [{ filename: "latent_00001_.latent", subfolder: "", type: "temp" }] },
		},
		bytesList: [Buffer.from("fake-mp4-bytes"), Buffer.from("fake-latent-bytes")],
	});
	eq("§3.4 视频与 latent 的名字原样（判定只认标记，这两类都不在射程内）", outcome.files.map((p) => basename(p)).sort(), ["latent_00001_.latent", "tmp_00001-audio.mp4"]);
}

/* ---- §3.5 音频：PreviewAudio 同样改名 ---- */
{
	const entryName = "probe-voice-04";
	const stem = STEM(entryName);
	const { outDir } = tempDir("tts-audio", "tts");
	const graph = tempSinkGraph(entryName, { class_type: "SaveAudio", inputs: { audio: ["3", 0], filename_prefix: "audio/用户前缀" } });
	eq("§3.5 夹具形状：SaveAudio 出口换成核心 PreviewAudio（同样没有 filename_prefix）", graph["9"].class_type, "PreviewAudio");
	eq("§3.5 换出来的音频出口带标记", graph["9"].properties?.dshTempSink, true);
	const outcome = await runOnce({
		graph, kind: "tts", entryName, toolName: "comfy_tts_form", outDir,
		historyOutputs: { "9": { audio: [{ filename: "ComfyUI_00007.flac", subfolder: "", type: "temp" }] } },
		bytesList: [Buffer.from("fake-flac-bytes")],
	});
	eq("§3.5 音频出口也改名（counter 数字与扩展名照搬，ComfyUI 的音频口径没有尾下划线）", outcome.files.map((p) => basename(p)), [`${stem}_00007.flac`]);
	eq("§3.5 TTS 的 seed sidecar 与音频同名配对（友好改名那一步对 stem 不敏感，两条改名不打架）", basename(rt.artifactSidecarPath(outcome.files[0])), `${stem}_00007.json`);
}

/* ---- §3.6 outpaint debug 步骤探针：temp 噪声段换掉，步骤前缀与 counter 照搬 ----
   0.9.10 需求⑦ 在 0.9.9 是靠 filename_prefix 从源头消掉 ComfyUI 的 temp 名的；步骤探针走的是
   PreviewImage / MaskToImage，这两类【没有】 filename_prefix 这条通道，无论哪种输出模式都写进 temp 目录
   ⇒ 交回的名字永远是 ComfyUI_temp_xxxxx_NNNNN_.png（t12 复核 F-R7-1：面板每一行步骤图都挂着这串噪声）。
   这一支不走 applyTempSinkLandedName（探针不是交付出口，没有 dshTempSink 标记），走 debugProbeStem：
   只把 counter 之前那一截换成与最终资产同一个口径的 stem。 */
{
	const entryName = "probe-dbg-05";
	const stem = STEM(entryName);
	const { sidRoot, outDir } = tempDir("dbg-probe", "outpaint");
	const graph = tempSinkGraph(entryName);
	graph.dsh_dbg_crop = { class_type: "PreviewImage", inputs: { images: ["3", 0] }, properties: { dshDebugStep: "crop" } };
	graph.dsh_dbg_restored = { class_type: "PreviewImage", inputs: { images: ["3", 0] }, properties: { dshDebugStep: "restored" } };
	const outcome = await runOnce({
		graph, kind: "outpaint", entryName, outDir,
		historyOutputs: {
			"9": { images: [{ filename: "ComfyUI_temp_oimpn_00001_.png", subfolder: "", type: "temp" }] },
			dsh_dbg_crop: { images: [{ filename: "ComfyUI_temp_eghyh_00002_.png", subfolder: "", type: "temp" }] },
			dsh_dbg_restored: { images: [{ filename: "ComfyUI_temp_eghyh_00003_.png", subfolder: "", type: "temp" }] },
		},
		bytesList: [PNG(50), PNG(51), PNG(52)],
	});
	const wantDbg = [`dshdbg-crop-${stem}_00002_.png`, `dshdbg-restored-${stem}_00003_.png`].sort();
	eq("§3.6 交付名单：产物 + 两张步骤图，名字都换成了条目 stem（不再挂 ComfyUI_temp）", outcome.files.map((p) => basename(p)).sort(), [`${stem}_00001_.png`, `dshdbg-crop-${stem}_00002_.png`, `dshdbg-restored-${stem}_00003_.png`].sort());
	const debugDir = join(sidRoot, "outpaint-debug");
	ok(existsSync(debugDir), "§3.6 步骤图仍落在 <sid>/outpaint-debug/（落点目录一字未改，与产物目录同级、仍在管理根内）");
	const onDisk = readdirSync(debugDir).sort();
	eq("§3.6 outpaint-debug/ 里的文件名就是交付名单里那两张（改名发生在写字节之前，不落两份）", onDisk, wantDbg);
	ok(onDisk.every((n) => !n.includes("ComfyUI_temp")), "§3.6 步骤图里看不到 ComfyUI 的 temp 噪声段（需求⑦ 要消掉的就是它）");
	ok(onDisk.every((n) => n.startsWith("dshdbg-")), "§3.6 步骤前缀仍在最前面（步骤名是排查坐标，这轮一个字没动）");
	ok(onDisk.every((n) => n.includes("_0000") && n.endsWith("_.png")), "§3.6 ComfyUI 的 counter 段与尾下划线原样保留（同一抽的产物与步骤图编号对得上）");
	ok(onDisk.every((n) => n.includes(`${stem}_`)), "§3.6 步骤图与那一抽的正式产物同 stem（面板里排在一起、一眼对得上）");
	ok(outcome.files.filter((p) => basename(p).startsWith("dshdbg-")).every((p) => existsSync(p)), "§3.6 files 里的名字就是盘上的名字（改名没把步骤图掉出交付链路）");

	/* 不是 temp 形状的名字原样不动：作者自己接的 PreviewImage、以及 tests/verify-outpaint-params.mjs §P3 喂的
	   out_00001.png —— 猜不出名字就不改名字（同一把形状闸，不猜就不错改）。 */
	const srv = await fakeComfyUI({}, [PNG(60), PNG(61)]);
	try {
		const keepRows = await rt.landOutpaintDebugProbes({
			images: [{ nodeId: "dsh_dbg_crop", filename: "out_00001.png", subfolder: "", type: "output" }],
			baseUrl: srv.base, outDir, graph: { dsh_dbg_crop: { class_type: "PreviewImage", inputs: {}, properties: { dshDebugStep: "crop" } } },
			busJob: {}, entryName,
		});
		eq("§3.6 名字不是 temp 形状 ⇒ 原样保留（0.9.1 那条功能钉的 out_00001.png 仍是 dshdbg-crop-out_00001.png）", basename(String(keepRows[0]?.path)), "dshdbg-crop-out_00001.png");
		const fallbackRows = await rt.landOutpaintDebugProbes({
			images: [{ nodeId: "dsh_dbg_board", filename: "ComfyUI_temp_abcde_00009_.png", subfolder: "", type: "temp" }],
			baseUrl: srv.base, outDir, graph: { dsh_dbg_board: { class_type: "PreviewImage", inputs: {}, properties: { dshDebugStep: "board" } } },
			busJob: {},
		});
		eq("§3.6 条目名取不到 ⇒ 兜底词 probe（不套 saveStemOf 的 upload：那会把步骤图冒充成用户上传）", basename(String(fallbackRows[0]?.path)), "dshdbg-board-probe_00009_.png");
	} finally {
		await srv.close();
	}
}

/* ══════════════════ §5 源码面 ══════════════════ */
{
	const calls = RUNTIME_SRC.match(/applyTempSinkLandedName\(graph, entry\?\.name, item\);/g) ?? [];
	eq("§5 四条产物循环各接一次改名（口径只有一处实现，四条循环不许各写一份）", calls.length, 4);
	for (const marker of ["for (const item of found.images) {", "for (const item of found.videos ?? []) {", "for (const item of found.audios) {", "for (const item of found.latents ?? []) {"]) {
		const start = RUNTIME_SRC.indexOf(marker);
		ok(start > 0, `§5 能定位 ${marker}`);
		const loop = RUNTIME_SRC.slice(start, RUNTIME_SRC.indexOf("\n\t}\n", start));
		const iGet = loop.indexOf("await downloadView(baseUrl, item, exec.signal)");
		const iRename = loop.indexOf("applyTempSinkLandedName(");
		const iWrite = loop.indexOf("await saveUnique(outDir, item.filename, bytes)");
		ok(iGet >= 0 && iRename > iGet, `§5 ${marker} 里改名在取图之后（/view 仍按 ComfyUI 交回的名字取图）`);
		ok(iWrite > iRename, `§5 ${marker} 里改名在落盘之前（落盘用的就是最终名，files / artifacts / sidecar 自动跟着走）`);
	}
	const debugAt = RUNTIME_SRC.indexOf("async function landOutpaintDebugProbes(");
	ok(debugAt > 0, "§5 能定位 landOutpaintDebugProbes");
	const dbgWindow = RUNTIME_SRC.slice(debugAt, debugAt + 4000);
	/* 0.9.10 t23（t12 复核 F-R7-1）改的就是这一支的 stem，原来那条「落盘名不改」的钉子按新口径重写：
	   步骤前缀 + counter 仍旧一字不动，动的只是 counter 之前那一截，而且仍【不】走产物出口那套标记闸门。 */
	ok(!dbgWindow.includes("applyTempSinkLandedName"), "§5 debug 步骤探针不走交付出口那套改名（探针没有 dshTempSink 标记，也不是抽数）");
	has("§5 debug 探针的 stem 走 debugProbeStem（temp 噪声换掉、步骤前缀与 counter 保留）", dbgWindow, "const stem = debugProbeStem({ filename: item.filename, entryName });");
	has("§5 被钉的那行拼名一字未改（步骤名 + 抽数标记仍是排查坐标，verify-outpaint-debug.mjs 按整行钉着它）", dbgWindow, "dshdbg-${stepKey}${attemptTag}-${stem}${ext}");
	eq("§5 两处调用都把条目名递进去（正常路径与「零真产物」那条都要能换 stem）", (RUNTIME_SRC.match(/entryName: entry\?\.name \?\? null/g) ?? []).length, 2);
	const dbgHelperAt = RUNTIME_SRC.indexOf("function debugProbeStem(");
	ok(dbgHelperAt > 0, "§5 能定位 debugProbeStem");
	const dbgBody = RUNTIME_SRC.slice(dbgHelperAt, RUNTIME_SRC.indexOf("\n}", dbgHelperAt) + 2);
	has("§5 debug 探针只认 ComfyUI 的 temp 噪声前缀（不是标记闸门：探针没有那个标记）", dbgBody, "TEMP_LANDED_NOISE_PREFIX");
	has("§5 debug 探针与产物出口共用同一把 counter 正则（形状口径只有一份）", dbgBody, "TEMP_LANDED_COUNTER_RE");
	has("§5 debug 探针的 stem 与最终资产同一口径（同一个 saveStemOf）", dbgBody, "saveStemOf(entryName)");
	has("§5 不是 temp 形状就原样返回（不猜名字就不改名字）", dbgBody, "return stem;");
	eq("§5 ComfyUI 的 temp 噪声字面量在 lib/runtime.js 里只写一份", (RUNTIME_SRC.match(/"ComfyUI_temp_"/g) ?? []).length, 1);
	const helperAt = RUNTIME_SRC.indexOf("export function tempSinkLandedName(");
	const helperBody = RUNTIME_SRC.slice(helperAt, RUNTIME_SRC.indexOf("\n}", helperAt) + 2);
	ok(helperBody.length > 120 && helperBody.includes("return"), "§5 能切出 tempSinkLandedName 的函数体");
	has("§5 改名与收集层共用同一把标记判定（不许各写一份）", helperBody, "isPluginTempSinkNode(");
	eq("§5 dshTempSink 标记在 lib/runtime.js 里仍只有一处判定（改名没添第二份；与 verify-outpaint-debug.mjs:331 同一把尺子）",
		(RUNTIME_SRC.match(/properties\?\.dshTempSink/g) ?? []).length, 1);
	ok(typeof rt.isPluginTempSinkNode === "function" && rt.isPluginTempSinkNode(marked["9"]) === true && rt.isPluginTempSinkNode({ class_type: "PreviewImage", inputs: {} }) === false,
		"§5 那把判定导出可复用（作者预览 false、插件换出来的出口 true）");
	eq("§5 判定里不出现 ComfyUI 的名字串（不猜名字，只认标记 + counter 形状）", helperBody.includes("ComfyUI"), false);
	has("§5 counter 形状有位数下限（日期尾巴不会被误判成 counter）", helperBody, "TEMP_LANDED_COUNTER_RE");
	has("§5 counter 段与分隔形状原样拼回（只换它之前那一截）", helperBody, "${tail[0]}");
	/* verify-preview-pipeline.mjs §4 与 probe-0.9.3-recon.mjs 钉住的三条字面量仍在原位：改名只能落在 item 上 */
	const imagesLoop = RUNTIME_SRC.slice(RUNTIME_SRC.indexOf("for (const item of found.images) {"));
	const imagesSlice = imagesLoop.slice(0, imagesLoop.indexOf("\n\t}\n"));
	has("§5 被钉的字面量仍在：saveUnique(outDir, item.filename, bytes)", imagesSlice, "const savedPath = await saveUnique(outDir, item.filename, bytes);");
	has("§5 被钉的字面量仍在：files.push(savedPath)", imagesSlice, "files.push(savedPath);");
	has("§5 被钉的字面量仍在：trySaveImageAttachment 的原行", imagesSlice, "const ref = await trySaveImageAttachment(ctx, exec, bytes, item.filename, inlineCapable);");
	ok(/saveUnique\(outDir, item\.filename, bytes\);\s*\n\s*files\.push\(savedPath\);/.test(RUNTIME_SRC), "§5 saveUnique 与 files.push 仍紧挨着（probe-0.9.3-recon F-A2 ⑦ 的字面量钉子没断）");
	eq("§5 改名不落第二份文件：四条循环里 saveUnique(outDir, …) 仍各只有一次", (RUNTIME_SRC.match(/await saveUnique\(outDir, item\.filename, bytes\);/g) ?? []).length, 4);
}

/* ══════════════════ 收尾 ══════════════════ */
for (const dir of readdirSync(scratch)) {
	// 清理由系统临时目录兜底，这里只留一句：不删是为了失败时能进目录看现场。
	void dir;
}
if (fails.length > 0) {
	for (const label of fails) console.log("✗", label);
	console.log(`verify-0.9.10-temp-rename: FAILED=${fails.length} PASSED=${pass}（现场目录 ${scratch}）`);
	process.exitCode = 1;
} else {
	console.log(`verify-0.9.10-temp-rename: ${pass} 条断言全过`);
}
