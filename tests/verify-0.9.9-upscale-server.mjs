#!/usr/bin/env node
/* verify-0.9.9-upscale-server.mjs — 0.9.9 需求②（comfy_upscale）的服务端契约。
   只跑离线口径：kind 注册、autoBind 的两条新规则、R6/R7 的 kind 守卫、开发通道范例与内联自定义节点夹具的形状、
   换算内核（每边倍率 / 目标短边 / 16:9 兜底 / 节点窗口）、settings 三把门与独立 mp 窗、
   runtime 的 upscale-target 准备步（真跑，喂假 PNG 与临时 settings.json）、无抽数、回执事实行。
   刻意不连 ComfyUI：真机两条 SeedVR2 链已由用户验证跑通，这一套只钉「插件那侧算得对、写得对、说得清」。 */
import { closeSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TMP = mkdtempSync(join(tmpdir(), "dsh-upscale-"));
const log = process.env.DSH_TEST_VERBOSE === "1";
const say = (...a) => log && console.log("·", ...a);

let pass = 0;
const fails = [];
const ok = (cond, label) => { if (cond) { pass++; say(label); } else fails.push(label); };
const eq = (label, got, want) => ok(Object.is(got, want) || JSON.stringify(got) === JSON.stringify(want), `${label} → 期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`);
const near = (label, got, want, tol = 1e-4) => ok(typeof got === "number" && Math.abs(got - want) <= tol, `${label} → 期望 ≈${want}，实得 ${got}`);
const has = (label, hay, needle) => ok(String(hay).includes(needle), `${label} → 里找不到 ${JSON.stringify(needle)}（实得 ${JSON.stringify(String(hay)).slice(0, 260)}）`);
const lacks = (label, hay, needle) => ok(!String(hay).includes(needle), `${label} → 不该有 ${JSON.stringify(needle)}`);
const throwsWith = async (label, fn, ...subs) => {
	try { await fn(); fails.push(`${label} → 应当抛错并点名 ${subs.join(" / ")}，实际没有抛错`); }
	catch (error) {
		const msg = String(error && error.message ? error.message : error);
		const missing = subs.filter((s) => !msg.includes(s));
		if (missing.length === 0) { pass++; say(`${label} → 抛对了`); }
		else fails.push(`${label} → 抛了但缺 ${missing.map((s) => JSON.stringify(s)).join(" / ")}（实得 ${JSON.stringify(msg).slice(0, 300)}）`);
	}
};
const countOf = (hay, needle) => String(hay).split(needle).length - 1;

const wf = await import("../lib/workflows.js");
const px = await import("../lib/pixels.js");
const st = await import("../lib/settings.js");
const rt = await import("../lib/runtime.js");
const { ASSET_LANDING_SUBDIRS } = await import("../lib/assets.js");
const idx = await import("../index.js");
const IDX_SRC = readFileSync(join(ROOT, "index.js"), "utf8");

/* ---------- T1 注册面：kind、工具名、可见性、落点、占位符词表 ---------- */
eq("WORKFLOW_KINDS 末位是 upscale", wf.WORKFLOW_KINDS[wf.WORKFLOW_KINDS.length - 1], "upscale");
eq("kind 白名单共七类", wf.WORKFLOW_KINDS.length, 7);
eq("KIND_TOOL_NAME.upscale", wf.KIND_TOOL_NAME.upscale, "comfy_upscale");
ok(idx.COMFY_GENERATION_TOOLS.includes("comfy_upscale"), "comfy_upscale 在生成类工具清单里（受同一把可见性遮罩管）");
eq("生成类工具清单共六件", idx.COMFY_GENERATION_TOOLS.length, 6);
has("TOOL_VISIBILITY_DENY_REASON 点名 comfy_upscale", idx.TOOL_VISIBILITY_DENY_REASON, "comfy_upscale");
eq("index.js 里 comfy_upscale 的注册体只有一处", countOf(IDX_SRC, 'name: "comfy_upscale",'), 1);
eq("registerComfyTool 调用共八处（七件生成工具 + comfy_tts_form）", countOf(IDX_SRC, "registerComfyTool("), 8);
ok(ASSET_LANDING_SUBDIRS.includes("upscale"), "tmp/<sid>/upscale/ 在资产落点白名单里（否则成片不进托盘与画廊）");
for (const ph of ["target_mp", "target_mult", "target_short"]) {
	ok(wf.PH_VOCAB.includes(ph), `PH_VOCAB 收 ${ph}`);
	ok(wf.PARAM_OPTIONS[ph] !== undefined, `PARAM_OPTIONS 收 ${ph}`);
	ok(typeof rt.PLACEHOLDER_HINTS[ph] === "string" && rt.PLACEHOLDER_HINTS[ph] !== "", `${ph} 有 leftover hint（残留占位符时报错要说清是谁填的）`);
}
/* 常驻纪律串：新工具名与新旋钮都在，且把「upscale 那个旋钮不是这一档的」写死 */
const discipline = IDX_SRC.match(/comfy_upscale \(0\.9\.9[^"]{0,900}/)?.[0] ?? "";
has("纪律串：这一档没有 steps/cfg/count/size/aspectRatio", discipline, "NO steps / cfg / count / duration / upscale / size / aspectRatio");
has("纪律串：targetMp 是目标面积（MP）", discipline, "TARGET AREA in megapixels");
has("纪律串：2K 下限与 4K 缺省", discipline, "3.6864 = 2K");
has("纪律串：生视频的 upscale 旋钮不属于这一档", discipline, "never to comfy_upscale");
/* 准备步的位置：必须在传参占位符与 apply-bindings 之前、在上传原图之后 */
const ids = rt.RUN_PREPARE_STEPS.map((s) => s.id);
const iTarget = ids.indexOf("upscale-target");
ok(iTarget > 0, "RUN_PREPARE_STEPS 里有 upscale-target");
ok(ids.indexOf("upload-image-path") < iTarget, "upscale-target 排在上传原图之后（要先拿到落盘路径才能读尺寸）");
/* 换算写进 baseParams（每发共用）必须发生在占位符注入与绑定写入之前 —— 那两个步在 RUN_ATTEMPT_STEPS
   （每发一次），按 runSteps 的调用顺序整体晚于 RUN_PREPARE_STEPS，所以分两半断言。 */
const attemptIds = rt.RUN_ATTEMPT_STEPS.map((s) => s.id);
ok(attemptIds.includes("apply-bindings") && attemptIds.includes("leftover-check") && attemptIds.includes("inject-placeholders"), "占位符注入 / 绑定写入 / leftover 检查都在 RUN_ATTEMPT_STEPS（整体晚于准备阶段）");
ok(iTarget < ids.indexOf("draw-count-and-landing"), "upscale-target 排在张数与落点那一步之前");
const step = rt.RUN_PREPARE_STEPS.find((s) => s.id === "upscale-target");
const kindsFor = (kind) => step.applies({ kind, entry: { name: "x", bindings: [] }, params: {}, baseParams: {}, config: {}, sessionCwd: TMP });
eq("upscale-target 只对 kind=upscale 生效", ["image", "edit", "inpaint", "outpaint", "tts", "video", "upscale"].map(kindsFor), [false, false, false, false, false, false, true]);

/* ---------- T2 换算内核：单位口径与边界 ---------- */
eq("2K 档（2560×1440）", px.UPSCALE_MIN_MP, 3.6864);
eq("4K 缺省（3840×2160）", px.UPSCALE_DEFAULT_MP, 8.2944);
eq("上限 = 节点 16.0 口径（4096²）", px.UPSCALE_MAX_MP, 16.777);
eq("节点倍率窗下界", px.UPSCALE_MULT_MIN, 0.01);
eq("节点倍率窗上界", px.UPSCALE_MULT_MAX, 8);
near("每边倍率 = sqrt(目标面积 ÷ 原图面积)（1000×600 → 4K）", px.upscaleMultiplier(8.2944, 1000, 600), Math.sqrt(8.2944e6 / 600000));
near("倍率反算回来的面积就是目标面积（横图）", (px.upscaleMultiplier(8.2944, 1000, 600) ** 2) * 600000 / 1e6, 8.2944, 1e-9);
eq("竖图与横图的目标短边同一个数（比例只影响长边）", [px.upscaleShortEdge(8.2944, 1000, 600), px.upscaleShortEdge(8.2944, 600, 1000)], [2231, 2231]);
eq("2K 方图的目标短边", px.upscaleShortEdge(3.6864, 800, 800), 1920);
eq("读不到原图时按 16:9 兜底：4K → 2160", px.upscaleFallbackShortEdge(8.2944), 2160);
eq("读不到原图时按 16:9 兜底：2K → 1440", px.upscaleFallbackShortEdge(3.6864), 1440);
eq("换算函数缺参数就回 null（不许瞎猜倍率）", [px.upscaleMultiplier(8.2944, 0, 600), px.upscaleMultiplier(8.2944, 1000, null), px.upscaleShortEdge(8.2944, NaN, 600)], [null, null, null]);
eq("clampUpscaleMp 只兜读路径：非法 → 缺省", px.clampUpscaleMp("abc"), px.UPSCALE_DEFAULT_MP);
eq("clampUpscaleMp 越界夹紧（读路径）", [px.clampUpscaleMp(1), px.clampUpscaleMp(999)], [px.UPSCALE_MIN_MP, px.UPSCALE_MAX_MP]);
/* ResizeImageMaskNode 的 megapixels 读的是 1024² 单位：插件口径 8.2944 传进去出 8.2944e6 px，节点口径要 7.9102 */
near("节点口径换算（4K：插件 8.2944 → 节点 7.9102）", (8.2944 * 1e6) / (1024 * 1024), 7.91015625, 1e-6);

/* ---------- T3 范例的形状与自动绑定 ---------- */
/* A = 开发通道里的原生模板范例；B 的仓库样例已按用户要求删除，这里用最小自定义节点图做行为夹具（不是随包工作流）。 */
const graphA = JSON.parse(readFileSync(join(ROOT, "dev", "workflows", "upscale", "utility_seedvr2_7b_int8_upscale_image_home.json"), "utf8"));
const graphB = {
	"2": { class_type: "SeedVR2LoadDiTModel", inputs: { model: "seedvr2_ema_7b_fp8_e4m3fn_mixed_block35_fp16.safetensors", device: "cuda:0", blocks_to_swap: 28, offload_device: "cpu" } },
	"3": {
		class_type: "SeedVR2VideoUpscaler",
		inputs: { seed: 2559741451, resolution: 2160, max_resolution: 0, batch_size: 1, offload_device: "cpu", image: ["8", 0], dit: ["2", 0], vae: ["5", 0] },
	},
	"4": { class_type: "SaveImage", inputs: { filename_prefix: "dsh-comfyui/tmp", images: ["3", 0] } },
	"5": { class_type: "SeedVR2LoadVAEModel", inputs: { model: "ema_vae_fp16.safetensors", device: "cuda:0", offload_device: "cpu" } },
	"8": { class_type: "LoadImage", inputs: { image: "qwen_edit_blended_2026_08_21_00018_.png" } },
};
ok(!JSON.stringify(graphA).includes("ImageCompare"), "范例 A 里 ImageCompare 已删（纯 UI 对比节点，不在交付闭包里）");
eq("范例 A 保留 resize_type（队长裁定：不偷改作者的 scale by multiplier）", graphA["66:57"].inputs["resize_type"], "scale by multiplier");
eq("范例 A 的 multiplier 示例值原样保留", graphA["66:57"].inputs["resize_type.multiplier"], 4);
eq("范例 B 的 resolution 示例值 = 4K 短边", graphB["3"].inputs.resolution, 2160);
eq("范例 B 的 max_resolution 保持 0（不限长边，别与目标打架）", graphB["3"].inputs.max_resolution, 0);
eq("范例 B 的 batch_size = 1（上游要求 4n+1，单图取 1）", graphB["3"].inputs.batch_size, 1);
for (const [tag, graph] of [["A", graphA], ["B", graphB]]) {
	const nodes = Object.values(graph);
	ok(nodes.every((n) => typeof n.class_type === "string" && n.class_type !== ""), `范例 ${tag} 没有缺 class_type 的节点（缺了就是 custom node 没装，会被 opaque pass 拦）`);
	const sinks = nodes.filter((n) => typeof n.inputs?.filename_prefix === "string");
	eq(`范例 ${tag} 恰有一个 SaveImage`, sinks.length, 1);
	ok(sinks.every((n) => Object.keys(n.inputs).sort().join(",") !== "filename_prefix"), `范例 ${tag} 的保存节点只带 filename_prefix（不写 author/date 那类导出残留键）`);
	const b = wf.autoBind(graph, "upscale");
	const phs = b.map((x) => x.ph).sort();
	eq(`autoBind(${tag}, "upscale") 绑三个槽：原图 + 种子 + 目标`, phs, ["image_name", phs.includes("target_mult") ? "target_mult" : "target_short", "seed"].sort());
	ok(b.some((x) => x.ph === "image_name" && x.input === "image"), `范例 ${tag} 的 LoadImage.image 绑成 {{image_name}}（comfy_upscale 的 image 参数才有落点）`);
	eq(`范例 ${tag} 不给第二张图铺多图梯（单图档）`, b.filter((x) => /^image_name\d$/.test(x.ph)).length, 0);
	lacks(`autoBind(${tag}, "upscale") 不绑 steps`, JSON.stringify(b), '"ph":"steps"');
	lacks(`autoBind(${tag}, "upscale") 不绑 cfg`, JSON.stringify(b), '"ph":"cfg"');
	lacks(`autoBind(${tag}, "upscale") 不绑 denoise/宽高/selector`, JSON.stringify(b), '"ph":"denoise"');
	eq(`checkBindings(${tag}) 无报错（绑定落点都存在，含 dotted 输入名）`, wf.checkBindings(graph, b), []);
	if (tag === "A") {
		ok(b.some((x) => x.node === "66:57" && x.input === "resize_type.multiplier" && x.ph === "target_mult"), "范例 A：ResizeImageMaskNode.resize_type.multiplier ⇒ {{target_mult}}");
		/* 守卫是 kind 局部的：同一张图按 image 档自动绑定时会绑上 steps/cfg ⇒ 证明 upscale 那两处是刻意关掉的 */
		const asImage = wf.autoBind(graph, "image").map((x) => x.ph);
		ok(asImage.includes("steps") && asImage.includes("cfg"), "同一份图按 kind=image 自动绑定会绑 steps/cfg ⇒ upscale 的守卫是 kind 局部，不是全局缺失");
	} else {
		ok(b.some((x) => x.node === "3" && x.input === "resolution" && x.ph === "target_short"), "范例 B：SeedVR2VideoUpscaler.resolution ⇒ {{target_short}}");
		lacks("范例 B 不绑 max_resolution（保持 0，避免与目标冲突）", JSON.stringify(b), "max_resolution");
		lacks("范例 B 不碰模型节点的 device/blocks_to_swap", JSON.stringify(b), "blocks_to_swap");
	}
}

/* ---------- T4 绑定写入：dotted 输入名、数值不加引号、不碰别的旋钮 ---------- */
const bindA = wf.autoBind(graphA, "upscale");
const copyA = structuredClone(graphA);
wf.applyBindings(copyA, bindA, { target_mult: 3.14159, seed: 7 });
eq("A：dotted 输入名 resize_type.multiplier 写进去了", copyA["66:57"].inputs["resize_type.multiplier"], 3.14159);
eq("A：写进去的是 number（不是字符串）", typeof copyA["66:57"].inputs["resize_type.multiplier"], "number");
eq("A：resize_type 这个 DynamicCombo 主键没被动", copyA["66:57"].inputs.resize_type, "scale by multiplier");
eq("A：KSampler 的 steps/cfg 保持工作流原值（这一档不调它们）", [copyA["66:54"].inputs.steps, copyA["66:54"].inputs.cfg], [1, 1]);
eq("A：seed 写进去了", copyA["66:54"].inputs.seed, 7);
eq("A：填全了绑定就不留占位符", rt.leftoverPlaceholders(copyA), []);
const bindB = wf.autoBind(graphB, "upscale");
const copyB = structuredClone(graphB);
wf.applyBindings(copyB, bindB, { target_short: 2160, seed: 9 });
eq("B：resolution 写成整数 number", [copyB["3"].inputs.resolution, typeof copyB["3"].inputs.resolution], [2160, "number"]);
eq("B：max_resolution 与 batch_size 一个字没动", [copyB["3"].inputs.max_resolution, copyB["3"].inputs.batch_size], [0, 1]);
eq("B：填全了绑定就不留占位符", rt.leftoverPlaceholders(copyB), []);
const partialB = structuredClone(graphB);
wf.applyBindings(partialB, bindB, { seed: 9 });
eq("B：params 缺 target_short 时保留工作流原值（不留 {{}}）", partialB["3"].inputs.resolution, 2160);
eq("B：缺值的绑定也不留占位符", rt.leftoverPlaceholders(partialB), []);

/* ---------- T5 settings：三把门 + 独立 mp 窗 + 无抽数 ---------- */
eq("upscale 走条目级设置（只放 mp 半侧）", st.kindAcceptsEntrySettings("upscale"), true);
eq("upscale 不吃条目级抽数", st.kindTakesEntryCount("upscale"), false);
eq("upscale 吃条目级 mp", st.kindTakesEntryMp("upscale"), true);
eq("全局抽数键表里没有 upscale 这一项（这一类根本没有抽数键）", st.COUNT_KEYS.filter((spec) => /upscale/i.test(spec.key)).length, 0);
eq("UPSCALE_KEYS 的窗与 pixels 同源（不会漂两份数）", [st.UPSCALE_KEYS[0].min, st.UPSCALE_KEYS[0].max, st.UPSCALE_KEYS[0].fallback], [px.UPSCALE_MIN_MP, px.UPSCALE_MAX_MP, px.UPSCALE_DEFAULT_MP]);
eq("upscale 的全局键叫 upscaleMp", st.UPSCALE_KEYS[0].key, "upscaleMp");
eq("条目档：只带 mp 时原样收下", st.normalizeEntrySettings({ perWorkflow: true, mp: 8.2944 }, "upscale"), { perWorkflow: true, mp: 8.2944 });
await throwsWith("条目档：upscale 带 count 直接拒（这一类没有抽数）", () => st.normalizeEntrySettings({ perWorkflow: true, mp: 8.2944, count: 2 }, "upscale"), "不设抽数", "count");
await throwsWith("条目档：低于 2K 下限拒", () => st.normalizeEntrySettings({ perWorkflow: true, mp: 2 }, "upscale"), "3.6864");
await throwsWith("条目档：高于 4096² 上限拒", () => st.normalizeEntrySettings({ perWorkflow: true, mp: 20 }, "upscale"), "16.777");

/* ---------- T6 upscale-target 准备步（真跑）：换算、边界、兜底、回执事实 ---------- */
const pngPath = (name, w, h) => {
	const crcTable = [];
	for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0; }
	const crc = (buf) => { let c = 0xffffffff; for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
	const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const t = Buffer.from(type, "ascii"); const crcBuf = Buffer.alloc(4); crcBuf.writeUInt32BE(crc(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, crcBuf]); };
	const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
	const row = Buffer.alloc(1 + w * 4);
	const idat = deflateSync(Buffer.concat(Array.from({ length: h }, () => row)));
	const p = join(TMP, name);
	writeFileSync(p, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]));
	return p;
};
const big = pngPath("src-1000x600.png", 1000, 600);
const small = pngPath("src-300x200.png", 300, 200);
eq("假 PNG 能被插件读出尺寸（读的是文件头）", [px.readImageDimsHead(big), px.readImageDimsHead(small)], [{ width: 1000, height: 600 }, { width: 300, height: 200 }]);

const storeDir = join(TMP, "settings");
mkdirSync(storeDir);
const store = st.createSettingsStore(storeDir, { log: () => {} });
rt.setSettingsStore(store);
const mkState = ({ entry, params = {}, config = {} }) => ({ kind: "upscale", entry, params, baseParams: {}, config, sessionCwd: TMP, notes: [] });
const entryA = { name: "utility_seedvr2_7b_int8_upscale_image_home", kind: "upscale", bindings: bindA };
const entryB = { name: "seedvr2_videoupscaler_4k_home", kind: "upscale", bindings: bindB };

try {
	/* 缺省 4K + 显式目标：A 类链路算每边倍率 */
	const s1 = mkState({ entry: entryA, params: { image_path: big, targetMp: 8.2944 } });
	await step.run(s1);
	near("A：写进图里的每边倍率 = sqrt(目标面积÷原图面积)", s1.baseParams.target_mult, Math.sqrt(8.2944e6 / 600000));
	eq("A：目标面积按插件口径（1 MP=1e6）写", s1.baseParams.target_mp, 8.2944);
	eq("A：目标短边一起算好（三个 ph 都传，绑哪个都能落值）", s1.baseParams.target_short, 2231);
	eq("A：state.upscale 带上原图尺寸与倍率", [s1.upscale.sourceWidth, s1.upscale.sourceHeight, s1.upscale.shortEdgeFallback], [1000, 600, false]);
	eq("A：这条链路只绑了 target_mult（回执要说清写进哪个槽）", s1.upscale.boundPhs, ["target_mult"]);
	ok(s1.upscale.notes.every((n) => typeof n === "string" && n !== "" && !/[\r\n]/.test(n)), "A：换算说明是单行中文（回执拼一行）");
	has("A：换算说明点名每边倍率与预计出图尺寸", s1.upscale.notes.join("；"), "每边倍率");

	/* 缺省（不带 targetMp）走面板档；面板改 2K 就跟着变 */
	const s2 = mkState({ entry: entryB, params: { image_path: big } });
	await step.run(s2);
	eq("不带 targetMp 时用缺省 4K", s2.upscale.targetMp, px.UPSCALE_DEFAULT_MP);
	eq("B：resolution 收到的是目标短边（4K → 2231，不是 2160 写死）", s2.baseParams.target_short, 2231);
	const patched = st.createSettingsStore(join(TMP, "settings-2k"), { log: () => {} });
	const view = patched.view({ upscaleMp: 3.6864 });
	eq("面板档位读得到（view.effective.upscaleMp）", view.effective.upscaleMp, 3.6864);
	const s3 = mkState({ entry: entryB, params: { image_path: big }, config: { upscaleMp: 3.6864 } });
	await step.run(s3);
	eq("面板改成 2K 档：目标面积跟着走", s3.upscale.targetMp, 3.6864);
	/* 短边跟着原图比例走：1000×600（5:3）在 2K 面积下是 1487×2478，不是 16:9 的 1920×1080。
	   只有【读不到原图尺寸】时才按 16:9 兜底口径报短边（见上面 s5 那一条）。 */
	eq("面板改成 2K 档：B 的目标短边按原图比例算（1000×600 → 1487）", s3.baseParams.target_short, 1487);

	/* 条目级 mp 覆盖优先于全局档 */
	const s4 = mkState({ entry: { ...entryB, settings: { perWorkflow: true, mp: 12 } }, params: { image_path: big }, config: { upscaleMp: 3.6864 } });
	await step.run(s4);
	eq("条目级 mp 盖过全局档（优先级唯一真源）", s4.upscale.targetMp, 12);

	/* 读不到原图：B 类按 16:9 兜底并声明；A 类（要倍率）直接拒 */
	const s5 = mkState({ entry: entryB, params: {} });
	await step.run(s5);
	eq("B：没带原图也能跑：短边按 16:9 兜底 = 2160", [s5.baseParams.target_short, s5.upscale.shortEdgeFallback], [2160, true]);
	has("B：兜底口径在回执里声明（不许假装读到了尺寸）", s5.upscale.notes.join("；"), "16:9");
	await throwsWith("A：读不到原图就换算不出倍率 ⇒ 提交前拒并给出口", () => step.run(mkState({ entry: entryA, params: {} })), "换算不出每边倍率", "resize_type.megapixels");

	/* 节点窗口：0.01–8。300×200 → 4K 要每边 ×11.78，超限 ⇒ 点名 4K 的面积门槛 */
	await throwsWith("A：倍率超节点窗（8×）拒，并点名原图面积门槛", () => step.run(mkState({ entry: entryA, params: { image_path: small, targetMp: 8.2944 } })), "超出节点窗口", "0.01", "129600");

	/* 同一句门槛要按【这次的目标】现算（t9 F3）：2K（3.6864 MP）在 8× 上限下要求原图面积 ≥57600 px。
	   200×200 = 40000 px ⇒ 每边要 ×9.6 才够 2K，超窗；文案若还印 4K 那一路的 129600 就是假门槛数。
	   窗口判定依旧只有 runtime 里那一处，这里只钉文案跟着本次 targetMp 走。 */
	const tiny = pngPath("src-200x200.png", 200, 200);
	let overMsg = "";
	try {
		await step.run(mkState({ entry: entryA, params: { image_path: tiny, targetMp: 3.6864 } }));
		fails.push("超窗文案按本次 targetMp 现算门槛（2K → 57600 px）→ 应当抛错，实际没有抛错");
	} catch (error) {
		overMsg = String(error && error.message ? error.message : error);
	}
	has("超窗文案点名本次目标与现算门槛（3.6864 MP → ≥57600 px）", overMsg, "3.6864 MP 目标要求原图面积 ≥ 57600 px");
	has("超窗文案给可比的边长提示（√57600 = 240）", overMsg, "约 240×240 以上");
	lacks("超窗文案不许印 4K 那一路的固定门槛 129600", overMsg, "129600");
	lacks("超窗文案不许把门槛写成 4K（本次目标是 2K）", overMsg, "4K");

	/* 显式 targetMp 越界：拒绝，不夹（夹了等于偷改用户要的目标） */
	await throwsWith("显式 targetMp 低于 2K 下限 ⇒ 拒", () => step.run(mkState({ entry: entryB, params: { image_path: big, targetMp: 2 } })), "3.6864", "16.777");
	await throwsWith("显式 targetMp 高于上限 ⇒ 拒", () => step.run(mkState({ entry: entryB, params: { image_path: big, targetMp: 99 } })), "16.777", "4096");

	/* 条目没把目标槽绑上：目标不生效，必须在回执里明说 */
	const entryLoose = { name: "loose", kind: "upscale", bindings: [{ node: "8", input: "image", ph: "image_name" }] };
	const s6 = mkState({ entry: entryLoose, params: { image_path: big, targetMp: 8.2944 } });
	await step.run(s6);
	eq("未绑目标槽：三个 ph 的值照样算好（日后绑上就生效，不留占位符）", [s6.baseParams.target_mp, s6.baseParams.target_short], [8.2944, 2231]);
	eq("未绑目标槽：boundPhs 为空（回执要承认这次说的目标没写进图）", s6.upscale.boundPhs, []);
	has("未绑目标槽：回执点名要绑哪个输入", s6.upscale.notes.join("；"), "resize_type.multiplier");

	/* 无抽数：常量单一出处，连条目级 count 都不吃 */
	eq("UPSCALE_DRAW_COUNT = 1", rt.UPSCALE_DRAW_COUNT, 1);
	eq("upscale 连显式抽数都不吃（一次调用恒一张）", rt.resolveDrawCount({ upscaleCount: 4 }, "upscale", 6, { settings: { perWorkflow: true, count: 8 } }), 1);
	eq("对照：别的 kind 的抽数逻辑没被顺手改坏", rt.resolveDrawCount({ imageCount: 3 }, "image", undefined, null), 3);

	/* 回执事实行：只有 kind=upscale 才有，且不带路径分隔符（客户端会把斜杠散文读成伪产物） */
	const fact = idx.upscaleFactNote({ kind: "upscale", upscaleTarget: s1.upscale && { targetMp: s1.upscale.targetMp, sourceWidth: s1.upscale.sourceWidth, sourceHeight: s1.upscale.sourceHeight, multiplier: s1.upscale.multiplier, shortEdge: s1.upscale.shortEdge, shortEdgeFallback: s1.upscale.shortEdgeFallback, boundPhs: s1.upscale.boundPhs }, upscaleNotes: s1.upscale.notes });
	has("回执事实行：标题", fact, "高清放大事实：");
	has("回执事实行：目标面积与倍率都在", fact, "目标面积 8.2944 MP");
	lacks("回执事实行：不含 / 或 \\（伪产物守卫）", fact, "/");
	lacks("回执事实行：不含反斜杠", fact, "\\");
	eq("回执事实行：别的 kind 恒空串（其余六件回执逐字不变）", [idx.upscaleFactNote({ kind: "image", upscaleTarget: { targetMp: 1 } }), idx.upscaleFactNote(null)], ["", ""]);
	const factB = idx.upscaleFactNote({ kind: "upscale", upscaleTarget: { targetMp: 8.2944, shortEdge: 2160, shortEdgeFallback: true, boundPhs: [] } });
	has("回执事实行：兜底与「目标没生效」都要说出来", factB, "按 16:9 兜底口径");
	has("回执事实行：没绑槽时不许含糊", factB, "目标写死在工作流里");

	/* 目录行片段：mp 钉上、count 永远不出现 */
	const mark = idx.entrySettingsMarkFragment({ perWorkflow: true, mp: 8.2944, count: 4 }, { kind: "upscale" });
	eq("目录行：upscale 钉 mp、不钉 count", mark, " [mp=8.2944]");
	eq("对照：image 那档仍钉两件（没被顺手改掉）", idx.entrySettingsMarkFragment({ perWorkflow: true, mp: 1, count: 2 }, { kind: "image" }), " [mp=1 count=2]");
} finally {
	rt.setSettingsStore(null);
}

console.log(`${fails.length === 0 ? "PASS" : "FAIL"} verify-0.9.9-upscale-server: ${pass} 条断言${fails.length ? `，${fails.length} 条失败` : ""}`);
for (const f of fails) console.log("  ✗ " + f);
rmSync(TMP, { recursive: true, force: true });
process.exitCode = fails.length === 0 ? 0 : 1;
