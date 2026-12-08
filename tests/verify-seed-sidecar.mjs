/* verify-seed-sidecar.mjs —— seed 留档（`<stem>.json` sidecar）离线套件。
 *
 * 重建说明 (t4): 原 tmp/verify-seed-sidecar.mjs(24 断言) 被插件启动的 rmSync(TMP_ROOT) 洗掉，
 * 按「测试一律放 tests/」的规矩重建，覆盖面不降（本文件 40+ 断言）。
 *
 * 契约（SPEC §3 + t1 seed 留档 + 交付纪律）：
 *  - 每个 image / audio 产物旁写一个 `<stem>.json`，十键固定模式（kind/workflow/seed/prompt/size/
 *    steps/cfg/attempt/createdAt/tool）；video 走 SPEC §3 自己的 finalizeVideoRun sidecar（多带 prompt）。
 *  - sidecar 写失败只 warn，绝不吃掉用户已经拿到的产物。
 *  - 结果里的 fileSeeds 与 files 1:1，回执第 0 行是 `…finished. Saved: …`、第 1 行 `Seeds: …`、
 *    第 2 行起是散文（交付纪律 + zh note）。
 *  - GET /comfyui/assets 的列表项合并可选 meta，`.json` 本体永远不作为列表项露出；DELETE 产物连带删
 *    sidecar，单删 sidecar 不毁产物。
 *  - 视频二采从一采 sidecar 复现噪波 seed。
 * 运行: node tests/verify-seed-sidecar.mjs → 末行 ALL PASS。写盘全在 mkdtemp 隔离副本，不碰仓库
 * store/、tmp/、sessions/，也不碰用户 settings.json。
 */

import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	artifactSidecarPath,
	buildArtifactSidecar,
	finalizeVideoRun,
	locateVideoSidecar,
	planStageTwoRun,
	videoSidecarPath,
	writeArtifactSidecars,
} from "../lib/runtime.js";
import { artifactSidecarMeta, mergeArtifactMeta, removeSeedSidecar } from "../lib/routes/assets.js";
import { assetRow } from "../lib/assets.js";
import { createWorkflowStore } from "../lib/workflows.js";
import { drawSummary, receiptText, seedsReceiptLine } from "../index.js";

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
const throwsWith = async (fn, needle, what) => {
	assertions += 1;
	try {
		await fn();
		failed += 1;
		console.error(`FAIL: ${what} —— 本该抛错却没有`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (!message.includes(needle)) {
			failed += 1;
			console.error(`FAIL: ${what} —— 期望文案含 ${JSON.stringify(needle)}，实得 ${JSON.stringify(message)}`);
		}
	}
};

const tempDirs = [];
const mkTemp = (prefix) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};

const silentLog = { warn: () => {}, info: () => {}, error: () => {} };
const exec = { agent: { session: { id: "verify-t4-sidecar" } } };

try {
	/* ---------------- 1. sidecar 命名规则（每种产物同一个规则） ---------------- */
	eq(artifactSidecarPath("tmp/sess/image/a.png"), "tmp/sess/image/a.json", "图像产物 → 同目录 <stem>.json");
	eq(artifactSidecarPath("/x/y/z.mp3"), "/x/y/z.json", "音频产物也用同一条命名规则");
	eq(artifactSidecarPath("/x/y/movie"), "/x/y/movie.json", "无扩展名 → extname 为空，直接在末尾加 .json");
	eq(artifactSidecarPath("   "), "", "空/空白路径 → 空串（不写出 .json 这种名字）");
	eq(videoSidecarPath("/x/y/clip.mp4"), "/x/y/clip.json", "videoSidecarPath 就是同一条规则（不存在第二套命名）");

	/* ---------------- 2. 十键固定模式（客户端 relay 只认这个 schema） ---------------- */
	const stateImage = {
		kind: "image",
		entry: { name: "qwen2.1" },
		graph: { 30: { class_type: "ResolutionSelector", inputs: { aspect_ratio: "16:9 (Widescreen)", megapixels: 1, multiple: 8 } } },
		params: { steps: 30, cfg: 3.5, prompt: "一只穿西装的猫" },
		ctx: { logger: { warn: () => {}, info: () => {}, error: () => {} } },
	};
	const built = buildArtifactSidecar(stateImage, { seed: 777 }, 2, { steps: 30, cfg: 3.5, prompt: "一只穿西装的猫", seed: 111 });
	eqJson(Object.keys(built), ["kind", "workflow", "seed", "prompt", "size", "steps", "cfg", "attempt", "createdAt", "tool"], "十键齐全且顺序固定（写盘与 relay 解析都按这个模式）");
	eq(built.kind, "image", "kind 就是本次 kind");
	eq(built.workflow, "qwen2.1", "workflow 记条目名（归档里能认出是哪条工作流）");
	eq(built.seed, 777, "seed 取本次 attempt 真正跑的值（不是调用方传的那个）");
	eq(built.prompt, "一只穿西装的猫", "prompt 原样留档（找回旧结果全靠它）");
	ok(built.size !== null && Number.isFinite(built.size.width) && Number.isFinite(built.size.height), "params 没给尺寸时按图里 ResolutionSelector 推算出尺寸");
	eq(built.size.width % 8, 0, "推算尺寸对齐 multiple=8");
	eq(built.size.height % 8, 0, "推算尺寸高度也对齐 8");
	ok(Math.abs(built.size.width / built.size.height - 16 / 9) < 0.02, `推算尺寸保住 16:9（实得 ${built.size.width}x${built.size.height}）`);
	ok(Math.abs(built.size.width * built.size.height - 1e6) < 6e4, `推算面积贴着 megapixels=1（实得 ${built.size.width * built.size.height}）`);
	eq(built.steps, 30, "steps 留档");
	eq(built.cfg, 3.5, "cfg 留档");
	eq(built.attempt, 2, "attempt 是 1 基（第 2 抽就是 2）");
	ok(typeof built.createdAt === "string" && !Number.isNaN(Date.parse(built.createdAt)), "createdAt 是 ISO 时间戳");
	eq(built.tool, "comfy_generate", "tool 记哪个工具产出的（恢复归档时能认出调用面）");
	eq(buildArtifactSidecar(stateImage, {}, 1, { seed: "42", steps: "x" }).seed, 42, "outcome 没带 seed 时退回调用方 seed（字符串也转成数）");
	eq(buildArtifactSidecar(stateImage, {}, 1, { seed: "abc" }).seed, null, "seed 不可解析 → null（不写出 NaN）");
	eq(buildArtifactSidecar({ kind: "tts", entry: { name: "voice" }, graph: {}, params: {} }, {}, 1, { text: "晚上好" }).prompt, "晚上好", "tts 的 prompt 键取 text（TTS 归档没有说的那句话就没用）");
	eq(buildArtifactSidecar({ kind: "tts", entry: { name: "voice" }, graph: {}, params: {} }, {}, 1, { text: "晚上好" }).tool, "comfy_tts", "tool 按 kind 映射到 comfy_tts");
	eq(buildArtifactSidecar({ kind: "edit", entry: { name: "e" }, graph: {}, params: {} }, {}, 1, {}).size, null, "图里也没有 ResolutionSelector → size=null（键仍在，值可空）");
	eq(buildArtifactSidecar({ kind: "image", entry: { name: "i" }, graph: {}, params: {} }, {}, 1, { width: 640, height: 480, prompt: "  " }).prompt, null, "只有空白 prompt → null（不写空串占位）");

	/* 0.9.1 t5（backlog P3「lib/runtime.js 第二张 kind→工具表」）：这张表以前是手抄的第二份 vocabulary，
	   KIND_TOOL_NAME 改名它不跟着改（0.9.0 就漂成了 tts:"comfy_tts" vs workflows 的 comfy_tts_form）。
	   现在改成从 KIND_TOOL_NAME 派生 + LEGACY_SIDECAR_TOOL 覆盖表 ⇒ 钉两件事：① 除 tts 外，落盘口径必须
	   逐格等于 KIND_TOOL_NAME 的现名（以后 workflows 改名，这里立刻红，不会再静默漂）；② 落盘字段集仍是
	   那十键 —— 本轮试过加 toolCanonical，被上面那条十键针打回（字段集是客户端 relay 的契约），所以
	   兼容只能走读侧映射，不许用扩字段的方式绕过。 */
	const { KIND_TOOL_NAME } = await import("../lib/workflows.js");
	for (const kind of ["image", "edit", "outpaint", "video"]) {
		eq(buildArtifactSidecar({ kind, entry: { name: "x" }, graph: {}, params: {} }, {}, 1, {}).tool, KIND_TOOL_NAME[kind], `sidecar.tool 的 ${kind} 口径跟 KIND_TOOL_NAME 同一份（不手抄）`);
	}
	eq(buildArtifactSidecar({ kind: "tts", entry: { name: "x" }, graph: {}, params: {} }, {}, 1, {}).tool, "comfy_tts", "tts 这一格是**故意**保留的历史拼写（旧归档 + 客户端标签表都认它）");
	ok(readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8").includes("const LEGACY_SIDECAR_TOOL = { tts: \"comfy_tts\" };"), "runtime 里那张 legacy 覆盖表在位（唯一的例外口径，写在明面而不是散在表里）");

	/* ---------------- 3. 写盘：只写 image/audio，失败只 warn ---------------- */
	const runDir = mkTemp("dsh-sidecar-run-");
	const imageA = join(runDir, "image", "a.png");
	const imageB = join(runDir, "image", "b.png");
	const audioC = join(runDir, "audio", "c.mp3");
	mkdirSync(join(runDir, "image"), { recursive: true });
	mkdirSync(join(runDir, "audio"), { recursive: true });
	for (const p of [imageA, imageB, audioC]) writeFileSync(p, "fake-bytes");
	const stateWrite = { ...stateImage, params: { ...stateImage.params, width: 1024, height: 1024 } };
	const written = await writeArtifactSidecars(stateWrite, { seed: 900, artifacts: [
		{ kind: "image", path: imageA },
		{ kind: "image", path: imageB },
		{ kind: "audio", path: audioC },
		{ kind: "video", path: join(runDir, "image", "skipme.mp4") }, // 不是这一层的产物（video 走 SPEC §3）
		{ kind: "image", path: "  " },
		{ kind: "image", path: join(runDir, "image", "selfname.json") }, // 与自身 sidecar 同名 → 跳过
	] }, 1, { width: 1024, height: 1024, steps: 30, cfg: 3.5, prompt: "一只穿西装的猫", seed: 900 });
	eqJson(written, [`${imageA.slice(0, -4)}.json`, `${imageB.slice(0, -4)}.json`, `${audioC.slice(0, -4)}.json`], "每个 image/audio 产物一个 sidecar；video/空白路径/自名 .json 都跳过");
	const sidecarOnDisk = JSON.parse(readFileSync(`${imageA.slice(0, -4)}.json`, "utf8"));
	eqJson(sidecarOnDisk.size, { width: 1024, height: 1024 }, "params 给了尺寸就用 params（不再按图推算）");
	eq(sidecarOnDisk.seed, 900, "落盘 seed 与本次 attempt 一致");
	eq(readFileSync(`${imageA.slice(0, -4)}.json`, "utf8").endsWith("\n"), true, "落盘是两格缩进 + 尾换行（可读、可 diff）");

	const videoKindState = { ...stateWrite, kind: "video" };
	eqJson(await writeArtifactSidecars(videoKindState, { seed: 1, artifacts: [{ kind: "video", path: join(runDir, "video", "v.mp4") }] }, 1, {}), [], "video 不由这里写 sidecar（SPEC §3 的 finalizeVideoRun 才写，避免两个写者打架）");
	eqJson(await writeArtifactSidecars(stateWrite, { seed: 1, artifacts: [] }, 1, {}), [], "没有产物就不写（也不会误写）");

	const blocker = join(runDir, "blocker");
	writeFileSync(blocker, "i-am-a-file");
	const warns = [];
	const failingState = { ...stateWrite, ctx: { logger: { warn: (message) => { warns.push(message); } } } };
	const writtenAfterFailure = await writeArtifactSidecars(failingState, { seed: 5, artifacts: [
		{ kind: "image", path: join(blocker, "sub", "a.png") }, // mkdir 必失败（blocker 是文件）
		{ kind: "image", path: imageB },
	] }, 1, { prompt: "x" });
	eq(writtenAfterFailure.length, 1, "sidecar 写失败不吃掉别的 sidecar，也不吃掉产物（只 warn）");
	ok(warns.length === 1 && warns[0].includes("seed 留档写入失败"), "写失败只 warn，文案点名是留档写入失败");

	/* ---------------- 4. fileSeeds 与 files 1:1 + 回执三行结构 ---------------- */
	const value1to1 = { workflow: "late", kind: "image", files: ["a.png", "b.png"], fileSeeds: [7, 7], attempts: 1, draws: 1, failures: [] };
	eq(seedsReceiptLine(value1to1), "Seeds: 7, 7", "fileSeeds 与 files 等长 → 一格一产物（多产物也复用它那一个 seed）");
	eq(seedsReceiptLine({ files: ["a.png", "b.png"], fileSeeds: [7] }), "Seeds: ?, ?", "fileSeeds 长度不配 → 退回按 files 补 ?（列不能塌，塌了就对不上 Saved:）");
	eq(seedsReceiptLine({ files: ["a.png", "b.png"], seeds: [12] }), "Seeds: 12", "旧版 seeds 字段仍是兜底（手搭的结果对象也能出列）");
	eq(seedsReceiptLine({ files: [], seed: 3 }), "Seeds: 3", "没有产物但有 seed → 单格");
	eq(seedsReceiptLine({ files: [] }), "", "没有产物也没有 seed → 整行不出（没东西可配）");
	const receipt = drawSummary({ ...value1to1, fileSeeds: [7, 7] }, createWorkflowStore(mkTemp("dsh-sidecar-store-"), { log: silentLog }), { resolvePassthroughEntryFlag: () => false });
	const lines = receipt.split("\n");
	eq(lines[0], "ComfyUI workflow \"late\" (image) finished. Saved: a.png, b.png", "回执第 0 行保持客户端 parseSavedPaths 的逐字锚（Seeds: 绝不粘到同一行）");
	eq(lines[1], "Seeds: 7, 7", "回执第 1 行是 Seeds:（seed 留档的行）");
	ok(lines[2].includes("产物已由插件自动交付进对话（实时产物带＋回合尾画廊）。你只需在最终回复里简短点评并提出建议——不要 present，不要自行贴图或重复交付。"), "第 2 行起是散文，含交付纪律（产物自动进对话）");
	ok(!lines[2].includes("zh-passthrough"), "该 kind 没开透传 → 散文里没有 zh note");
	const receiptOn = drawSummary({ workflow: "late", kind: "image", files: ["a.png"], fileSeeds: [1], attempts: 1, draws: 1, failures: [] }, createWorkflowStore(mkTemp("dsh-sidecar-store2-"), { log: silentLog }), { resolvePassthroughEntryFlag: () => true });
	ok(receiptOn.split("\n")[2].includes("zh-passthrough: entry \"late\"=on"), "条目开着透传 → 散文里带上这条 note（回执即真相）");
	eq(receiptText({ workflow: "late", kind: "image", files: ["a.png"], fileSeeds: [1], attempts: 1, draws: 1, failures: [] }, { resolvePassthroughEntryFlag: () => false }, "", "1 image(s) attached below.").split("\n").length, 4, "receiptText：空段被丢掉，Saved / Seeds / 散文 / 附句各占一行");
	eq(receiptText({ workflow: "late", kind: "image", files: ["a.png"], fileSeeds: [1], attempts: 1, draws: 1, failures: [] }, { resolvePassthroughEntryFlag: () => false }, "", "1 image(s) attached below.").split("\n")[3], "1 image(s) attached below.", "附句自己一行，不会续在 Saved: 那行后面（客户端按行尾 Saved: 锚解析）");

	/* ---------------- 5. GET /comfyui/assets 的 meta 合并与 .json 不露出 ---------------- */
	const assetDir = mkTemp("dsh-sidecar-assets-");
	const pngPath = join(assetDir, "pic.png");
	writeFileSync(pngPath, "png-bytes");
	const goodSidecar = `${pngPath.slice(0, -4)}.json`;
	writeFileSync(goodSidecar, JSON.stringify({ kind: "image", workflow: "qwen2.1", seed: 42, prompt: "猫", size: { width: 8, height: 6 }, createdAt: "2026-11-18T10:00:00.000Z" }));
	eqJson(artifactSidecarMeta(JSON.parse(readFileSync(goodSidecar, "utf8"))), { kind: "image", workflow: "qwen2.1", seed: 42, prompt: "猫", size: { width: 8, height: 6 }, createdAt: "2026-11-18T10:00:00.000Z" }, "meta 是面板要的那几项（t1 的 size 写法）");
	eqJson(artifactSidecarMeta({ kind: "video", workflow: "minimax-h3-video", prompt: "跑动的狗", width: 1280, height: 720, writtenAt: "2026-11-18T09:00:00.000Z" }), { kind: "video", workflow: "minimax-h3-video", seed: null, prompt: "跑动的狗", size: { width: 1280, height: 720 }, createdAt: "2026-11-18T09:00:00.000Z" }, "SPEC §3 的老写法（width/height + writtenAt）也认，缺 seed → null");
	eq(artifactSidecarMeta(null), null, "没有 sidecar → null（列表项就不带 meta）");
	eq(artifactSidecarMeta(["nope"]), null, "sidecar 不是对象 → null（脏文件不能让面板崩）");
	eq(artifactSidecarMeta({ seed: "12" }).seed, 12, "seed 是数字串也归一成数（面板拿到的一定是 number|null）");
	eq(artifactSidecarMeta({ seed: "nope" }).seed, null, "seed 不是数 → null（卡片显示破折号，不编造）");
	const row = assetRow(pngPath, false, "verify-t4");
	ok(row !== undefined && row.kind === "image", "assetRow 认图像产物");
	const merged = mergeArtifactMeta(row);
	ok(merged.meta !== undefined && merged.meta.seed === 42, "列表项合并了 sidecar 的可选 meta（面板卡片能显示 seed/提示词）");
	eq(assetRow(goodSidecar, false, "verify-t4"), undefined, ".json 本体永远不作为列表项露出（sidecar 只配着产物看）");
	const brokenPng = join(assetDir, "broken.png");
	writeFileSync(brokenPng, "png-bytes");
	writeFileSync(join(assetDir, "broken.json"), "{not json");
	const corruptRow = assetRow(brokenPng, false, "verify-t4");
	ok(corruptRow !== undefined, "损坏 sidecar 不影响产物本身进列表");
	eq(mergeArtifactMeta(corruptRow).meta, undefined, "损坏 sidecar → 该列表项不带 meta（只当没元数据，不让整个列表失败）");

	/* ---------------- 6. DELETE 连带删 sidecar；单删 sidecar 不毁产物 ---------------- */
	eq(removeSeedSidecar(pngPath), true, "删产物时连带删掉它的 <stem>.json");
	eq(existsSync(goodSidecar), false, "sidecar 确实没了（不留孤儿元数据）");
	const soloPng = join(assetDir, "solo.png");
	writeFileSync(soloPng, "png");
	const soloSidecar = join(assetDir, "solo.json");
	writeFileSync(soloSidecar, "{}");
	eq(removeSeedSidecar(soloSidecar), false, "直接删 .json 这条路不走连带删除（面板删的是产物）");
	eq(existsSync(soloPng), true, "单删 sidecar 不毁主产物（用户删元数据不该丢图）");
	eq(removeSeedSidecar(join(assetDir, "nothing.png")), false, "产物没有 sidecar → false（没有连带可删）");

	/* ---------------- 7. 视频一采归档 → 二采复现同一 seed ---------------- */
	const vidDir = mkTemp("dsh-sidecar-video-");
	const videoPath = join(vidDir, "clip.mp4");
	const latentPath = join(vidDir, "ComfyUI_video_00001_.latent");
	writeFileSync(videoPath, "mp4-bytes");
	writeFileSync(latentPath, "latent-bytes");
	const videoState = {
		kind: "video",
		entry: { name: "minimax-h3-video" },
		graph: { 9: { class_type: "SaveVideo", inputs: { video: ["8", 0] } }, 8: { class_type: "CreateVideo", inputs: { images: ["7", 0] } }, 7: { class_type: "VAEDecode", inputs: { samples: ["6", 0] } }, 6: { class_type: "EmptyLatentImage", inputs: { width: 1280, height: 720 } } },
		twoPassInfo: { twoPass: true, latentReserve: false, hasSaveLatent: true, hasLoadLatent: false },
		params: { seed: 4242, duration: 6, prompt: "一只跑动的狗" },
		baseParams: { prompt: "一只跑动的狗" },
		ctx: { logger: { warn: () => {}, info: () => {}, error: () => {} } },
	};
	const videoOutcome = { promptId: "p-1", seed: 4242, artifacts: [
		{ kind: "video", path: videoPath, nodeId: "9", meta: { duration: 6.2, width: 1280, height: 720 } },
		{ kind: "latent", path: latentPath, nodeId: "6" },
	] };
	const finalized = await finalizeVideoRun(videoState, videoOutcome, exec, false);
	eqJson(finalized.sidecars, [join(vidDir, "clip.json")], "视频归档写在同一个 stem 旁（推进二采靠它）");
	const stage1 = JSON.parse(readFileSync(join(vidDir, "clip.json"), "utf8"));
	eq(stage1.prompt, "一只跑动的狗", "视频 sidecar 也补 prompt 键（seed 留档对视频同样有用）");
	eq(stage1.seed, 4242, "视频 sidecar 记本次 seed");
	eq(stage1.stage, "1", "一采标 stage=\"1\"");
	eq(stage1.twoPass, true, "twoPass 恒真（这是二采通道的档案）");
	eq(stage1.videoFile, "clip.mp4", "videoFile 存 stem 相对名（tmp → sessions 晋升后仍能找到）");
	eq(stage1.latentFile, "clip.latent", "latent 被改名成同一个 stem（§3/§4 的命名规矩）");
	eqJson([stage1.duration, stage1.width, stage1.height], [6.2, 1280, 720], "存盘节点报的真实时长/尺寸优先于请求参数");
	eqJson(stage1.params, { seed: 4242, duration: 6, prompt: "一只跑动的狗" }, "params 只留标量（上传槽是图注入，不是元数据）");
	eq(stage1.latentReserve, false, "这张合成图没有可改接的潜空间切点 → 归档不承诺 latent 通道（0.8.1：latentReserve 记的是这次真交付了什么，不是图里有没有 SaveLatent）");
	eq(stage1.latentMode, "plain", "单路 latent 归档记 latentMode（t4 删伴生 .latent 按它认那一路）");
	/* 0.8.1 changed what this warning means: it no longer reports whether the AUTHORED graph shipped a
	   Save/Load pair (the plugin files the pass-1 latent itself now), it names why THIS run could not hand
	   pass 2 a latent to resume from. This synthetic graph has no two-pass chain at all, so the reason is
	   「没有二采结构」 — the old wording ("SaveLatent 但没有 LoadLatent") described a condition that no
	   longer governs the channel, so the expectation moved with the semantics instead of the suite shrinking. */
	eq(finalized.latentWarn.startsWith("这次一采没有预留潜空间：该图没有二采结构"), true, "没能预留潜空间 → 警告点名原因，并说明二采会按同一噪波重跑一采");

	const stage2State = { kind: "video", entry: { name: "minimax-h3-video" }, graph: videoState.graph, params: { duration: 8 } };
	const plan = await planStageTwoRun(stage2State, videoPath, exec);
	eq(plan.seed, 4242, "二采复现一采的 seed（同噪波才能推进）");
	eq(plan.sidecar.stage, "1", "读到的是一采归档");
	eq(plan.latentReserve, false, "一采没开潜空间预留 → 二采走同噪波整图");
	eq(plan.sourceVideoPath, join(vidDir, "clip.mp4"), "把 stem 相对名换回能直接交回 fromVideo 的路径");
	eq(stage2State.params.seed, 4242, "合并后的参数里 seed 是一采那个（调用方给的会被覆盖）");
	eq(stage2State.params.duration, 8, "调用方其余参数保留（只换 seed）");

	const wrongStore2 = { kind: "video", entry: { name: "other-video" }, graph: videoState.graph, params: {} };
	await throwsWith(() => planStageTwoRun(wrongStore2, videoPath, exec), "与当前选用的「other-video」不同", "一采归档属于别的工作流 → 拒绝推进（不能跨工作流复现噪波）");
	const stage2File = join(vidDir, "twice.mp4");
	writeFileSync(join(vidDir, "twice.json"), JSON.stringify({ stage: "2", seed: 1, workflow: "minimax-h3-video" }));
	await throwsWith(() => planStageTwoRun(wrongStore2, stage2File, exec), "该视频已是二采结果", "已是二采结果 → 不能再推进");
	await throwsWith(() => planStageTwoRun(wrongStore2, join(vidDir, "nope.mp4"), exec), "找不到一采元数据（nope.json）", "没有归档 → 缺元数据文案（并把 .mp4 换成 .json 来说话）");
	const noLatent = join(vidDir, "reserve.mp4");
	writeFileSync(join(vidDir, "reserve.json"), JSON.stringify({ stage: "1", seed: 9, workflow: "minimax-h3-video", latentReserve: true, videoFile: "reserve.mp4" }));
	/* 0.8.1 回溯口径: an archive that promises a channel but names no latent file (data from before the
	   latent channel, or a pass-1 run whose save never landed) is NOT an error — pass 2 replays on the
	   archived seed and the receipt says why. The hard error is reserved for the opposite case below: a
	   latent that IS on disk and WAS promised, in a graph the plugin cannot splice (acceptance 1b). */
	const fellBack = await planStageTwoRun({ kind: "video", entry: { name: "minimax-h3-video" }, graph: videoState.graph, params: {}, twoPassInfo: { twoPass: true, hasLoadLatent: false } }, noLatent, exec);
	eq(fellBack.latentReserve, false, "归档没有 latentFile → 二采不假装走 latent 通道（走同噪波复现）");
	eq(fellBack.seed, 9, "退回 path B 时照样复现一采 seed");
	eq(String(fellBack.latentFallback).includes("latentFile 为空"), true, "退回的原因写进回执，不靠用户猜");
	const promisedGone = join(vidDir, "splice.mp4");
	writeFileSync(join(vidDir, "splice.json"), JSON.stringify({ stage: "1", seed: 11, workflow: "minimax-h3-video", latentReserve: true, latentFile: "clip.latent", videoFile: "splice.mp4" }));
	await throwsWith(() => planStageTwoRun({ kind: "video", entry: { name: "minimax-h3-video" }, graph: videoState.graph, params: {}, twoPassInfo: { twoPass: true, hasLoadLatent: false } }, promisedGone, exec), "无法从潜空间推进二采", "latent 在盘上、归档也承诺过通道，但这张图没有可改接的切点 → 明确报错，不静默重跑一采");
	await throwsWith(() => planStageTwoRun(wrongStore2, "", exec), "里还没有一采元数据", "fromVideo 空 → 点名会话的提示（比 .json 空括号有用）");
	eq(await locateVideoSidecar(noLatent, exec), join(vidDir, "reserve.json"), "绝对路径的 fromVideo → 就地找同 stem 的归档");
	const stray = join(vidDir, "stray.mp4");
	writeFileSync(join(vidDir, "stray.json"), "{not-json");
	eq(await locateVideoSidecar(stray, exec), "", "旁边有个不可解析的 .json → 不算 sidecar（继续找，不误认）");
	eq(await locateVideoSidecar("  ", exec), "", "空 fromVideo → 空串（由调用方给 SPEC 的文案）");

	console.log(`verify-seed-sidecar: ${assertions} assertions, ${failed} failed`);
	if (failed > 0) process.exit(1);
	console.log("ALL PASS — seed 留档 sidecar / 回执 / 资产 meta / 视频二采复现");
} finally {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
}
