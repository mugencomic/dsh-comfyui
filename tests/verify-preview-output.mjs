#!/usr/bin/env node
/* verify-preview-output — 0.6.0 T2「自动丢弃预览产物」离线验收
   （任务卡 t4 §1 要求的离线断言：伪造 historyEntry，node 230 SaveImage → images:[{filename:"out.png"}]，
   node 197 PreviewImage → images:[{filename:"preview.png"}]，graph 含两节点，断言 collectOutputs 只留
   out.png；再钉「3 次重抽各带 PreviewImage+SaveImage → 累计 3 个文件、total 口径 3」「全预览图节点
   工作流返回空结构不抛」「按 class_type 判定、不按节点号」）。

   这套件全程离线：不发 HTTP、不连 ComfyUI、不读 store/。所有 graph 都是临时 JSON 对象（加一个真实
   样例工作流 workflows/minimax-h3-edit.json 只读锚点，钉「节点保留、产物丢弃」）。落盘模拟写到
   os.tmpdir() 的 mkdtemp 目录，只证明「三个文件」的口径，不写插件 tmp/、store/。

   为什么必须落在收集层：预览文件对插件毫无价值（只给 ComfyUI 自己的画布看，走 temp/ 路由），一旦被
   收集就会一路跟到资产托盘（ComfyClient.publish "artifacts"，F-28/F-33 之后每个落盘文件都进卡片画廊
   并计入 total）与实时队列。真机 3 次重抽变 4/3 就是这么来的：3 个 SaveImage 产物 + 3 个 PreviewImage
   产物里，只有 3 个是真交付。见 lib/runtime.js 里 PREVIEW_CLASS_RE 上方那段注释。 */
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";

let checks = 0;
const ok = (cond, msg) => { checks += 1; assert.ok(cond, msg); };
const eq = (a, b, msg) => { checks += 1; assert.equal(a, b, msg); };
const deepEq = (a, b, msg) => { checks += 1; assert.deepEqual(a, b, msg); };
const match = (value, re, msg) => { checks += 1; assert.match(String(value), re, msg); };
/* 源码切片一律用「字面包含」而不是正则：正则里的 \/ \$ \( 转义在本仓库已三次咬人（见 verify-slots 的
   教训），字面包含把源码原文钉死，改一个字符就红。 */
const includes = (haystack, needle, msg) => { checks += 1; assert.ok(haystack.includes(needle), msg); };

const runtimeSrc = readFileSync(new URL("../lib/runtime.js", import.meta.url), "utf8");
const twopassSrc = readFileSync(new URL("../lib/twopass.js", import.meta.url), "utf8");

/* 被测导出（契约 §1：「若 collectOutputs 签名改为异步/需 graph，测试按真实导出签名调用」——
   0.6.0 的实现把 graph 作为可选 opts 追加，同步签名不变，所以这里按同步签名调用）。
   t14 的贯通断言再加三件：聚合求和 + 唯一措辞 + 顺手计数（T2-A/T2-B），以及 index.js 的回执与片段
   （drawSummary / 目录段 / comfy_inspect 渲染行都 import 真实现，不手抄字符串）。 */
const { collectOutputs, countOutputs, countRawOutputs, previewNodeIdsFromGraph, previewDropNote, aggregatePreviewDrops, rawOutputsCountOf } = await import("../lib/runtime.js");
/* 0.9.7 真机反馈 ⑥：出口名单 + 两类丢弃的计数把手（同一份实现，测试不另造判定）。 */
const { deliverySinkNodeIdsFromGraph, previewDropsOf, nonSinkDropsOf } = await import("../lib/runtime.js");
const { drawSummary, outpaintFactNote, workflowsCatalogSection, entrySettingsMarkFragment } = await import("../index.js");
const { inspectWorkflows } = await import("../lib/inspect.js");
const { createWorkflowStore } = await import("../lib/workflows.js");
checks += 1;
assert.ok(typeof collectOutputs === "function" && typeof countOutputs === "function"
	&& typeof countRawOutputs === "function" && typeof previewNodeIdsFromGraph === "function", "四个导出都是函数");
checks += 1;
assert.ok(typeof previewDropNote === "function" && typeof aggregatePreviewDrops === "function" && typeof rawOutputsCountOf === "function", "t14 的三个新导出都是函数（措辞/求和/顺手计数各一处）");
checks += 1;
assert.ok(typeof drawSummary === "function" && typeof workflowsCatalogSection === "function" && typeof entrySettingsMarkFragment === "function", "index.js 的片段生成器是导出的：测试与两个界面用的是同一个函数");
checks += 1;
assert.ok(!runtimeSrc.includes("async function collectOutputs"), "collectOutputs 保持同步签名（旧调用方与旧测试不受影响）");

const indexSrc = readFileSync(new URL("../index.js", import.meta.url), "utf8");
/* 聚合层的取证窗口就是 runComfyUIInner 函数体：契约 §① 「聚合结果带 note」在这里钉挂载点，
   §②「note 不进 Saved: 行、不改交付计数」在下面用真 drawSummary 的行为钉。 */
const innerStart = runtimeSrc.indexOf("async function runComfyUIInner(");
const innerEnd = runtimeSrc.indexOf("\n}\n", innerStart);
const runComfyUIInnerSlice = runtimeSrc.slice(innerStart, innerEnd);
checks += 1;
assert.ok(innerStart > 0 && innerEnd > innerStart, "runComfyUIInner 的源码切片取到了（聚合层的断言不是空跑）");

/* 目录段里条目是用 " · " 串在同一行的，所以按名字切出一片来断言，不按行切。 */
const entryFragment = (catalog, name) => {
	const at = catalog.indexOf(`"${name}"`);
	if (at < 0) return "";
	const rest = catalog.slice(at);
	const cut = rest.search(/ · |\n/);
	return cut < 0 ? rest : rest.slice(0, cut);
};
const node = (classType, inputs, title) => ({ class_type: classType, inputs, ...(title === undefined ? {} : { _meta: { title } }) });
const quietLog = { warn() {}, error() {}, info() {}, debug() {}, log() {} };

/* 伪造 history：trackPrompt 返回的就是 ComfyUI 的 history entry 本体（lib/runtime.js:355 判定
   `entry?.outputs !== undefined` 后直接 return entry），所以 outputs 挂在顶层，按节点 id 挂输出。
   每个节点输出里 images / gifs / audio / latents 是 ComfyUI 的字段名，want 用的是
   images / videos / audios / latents 四个逻辑键（映射见 OUTPUT_FIELD_BY_KEY）。 */
const history = (perNode) => ({ outputs: Object.fromEntries(Object.entries(perNode)) });
const img = (filename, extra = {}) => ({ filename, subfolder: "", type: "output", ...extra });
const names = (found, key = "images") => found[key].map((item) => item.filename);

ok(runtimeSrc.includes("successSeen && entry?.outputs !== undefined)) return entry;"), "钉住夹具形状：trackPrompt 把 history entry 本体交给 collectOutputs，outputs 在顶层（不是 entry.history.outputs）");

/* ── 1. 契约 §1 的主夹具：230 SaveImage 留、197 PreviewImage 弃 ────────────────── */
{
	const graph = {
		"230": { class_type: "SaveImage", _meta: { title: "保存图像" }, inputs: { image: ["191", 0], filename_prefix: "ComfyUI" } },
		"197": { class_type: "PreviewImage", _meta: { title: "预览图像" }, inputs: { images: ["191", 0] } },
		"191": { class_type: "VAEDecode", _meta: { title: "VAE 解码" }, inputs: { samples: ["178", 0], vae: ["179", 0] } },
	};
	const entry = history({
		"230": { images: [img("out.png")] },
		"197": { images: [img("preview.png")] },
	});
	const found = collectOutputs(entry, { graph });
	deepEq(names(found), ["out.png"], "混合图夹具：只有 out.png 进结果，preview.png 被丢（契约 §1 主断言）");
	eq(found.images.length, 1, "混合图夹具：images 恰好一条");
	eq(found.images[0].nodeId, "230", "留下的产物记的是 SaveImage 的节点号");
	ok(!found.images.some((item) => item.nodeId === "197"), "结果里不存在来自 PreviewImage 节点的产物（artifact 记录不会带上预览节点）");
	eq(countOutputs(found), 1, "countOutputs 与过滤后的 files 口径一致（画廊 total 就是这个数）");
	eq(countRawOutputs(entry, ["images", "audios"]), 2, "同一 history 未过滤口径是 2（4/3 症状里的第二个产物）");
	/* 按 class_type 判定，不按节点号：把两个类别挂到别的 id 上，结论必须跟着类别走。 */
	const swapped = collectOutputs(history({
		"5": { images: [img("preview-ish.png")] },
		"99": { images: [img("keep.png")] },
	}), { graph: { "5": { class_type: "PreviewImage", inputs: {} }, "99": { class_type: "SaveImage", inputs: {} } } });
	deepEq(names(swapped), ["keep.png"], "同一类别换节点号，过滤结论跟着类别走（不按节点号黑名单）");
}

/* ── 2. /^Preview/i 整个家族 + 大小写 ────────────────────────────────────────── */
{
	const previewClasses = ["PreviewImage", "PreviewAudio", "PreviewAnimatedWebP", "PreviewVideo", "PreviewAny", "Preview3D", "previewimage"];
	for (const classType of previewClasses) {
		const found = collectOutputs(history({
			"1": { images: [img("a.png")], gifs: [img("a.mp4")], audio: [img("a.flac")], latents: [img("a.latent")] },
			"2": { images: [img("p.png")], gifs: [img("p.mp4")], audio: [img("p.flac")], latents: [img("p.latent")] },
		}), { graph: { "1": { class_type: "SaveImage", inputs: {} }, "2": { class_type: classType, inputs: {} } }, want: ["images", "videos", "audios", "latents"] });
		eq(countOutputs(found), 4, `${classType} 节点的四个通道输出全被丢（一条 skip 干掉所有 want 通道）`);
		ok(!names(found).some((n) => n.startsWith("p.")), `${classType} 的 images 产物没漏`);
		ok(!names(found, "videos").some((n) => n.startsWith("p.")), `${classType} 的 gifs 产物没漏`);
		ok(!names(found, "audios").some((n) => n.startsWith("p.")), `${classType} 的 audio 产物没漏`);
		ok(!names(found, "latents").some((n) => n.startsWith("p.")), `${classType} 的 latents 产物没漏`);
	}
	const neighbours = collectOutputs(history({
		"1": { images: [img("keep1.png")] },
		"2": { images: [img("keep2.png")] },
		"3": { images: [img("keep3.png")] },
		"4": { images: [img("keep4.png")] },
	}), { graph: {
		"1": { class_type: "PreprocessImage", inputs: {} },
		"2": { class_type: "ImagePreprocessor", inputs: {} },
		"3": { class_type: "Preview", inputs: {} },
		"4": { class_type: "SaveImage", inputs: {} },
	} });
	/* 0.9.7 真机反馈 ⑥ 翻转了这一条：0.9.6 只挡 Preview*，于是「名字里含 Preview 但不以 Preview 开头」的
	   那两枚中间节点也算产物 —— 真机上就是 rgthree 的 Image Comparer 把【原图】当产物送回资产托盘。
	   现在只认交付出口 ⇒ 四枚里只剩带保存类的 keep4.png。类名前缀那条规则本身没动（下面分账钉）。 */
	deepEq(names(neighbours), ["keep4.png"], "名字里含 Preview 但不以 Preview 开头的类别不被预览规则误伤（类名前缀就是规则，Preview 裸名也挡）；但它们也不是交付出口 ⇒ 0.9.7 ⑥ 起不再当产物");
}

/* ── 2b. 0.9.7 真机反馈 ⑥：两类丢弃分账 + 两道护栏（只认交付出口之后不能误杀）────── */
{
		const g = {
			"1": { class_type: "PreprocessImage", inputs: {} },
			"2": { class_type: "ImagePreprocessor", inputs: {} },
			"3": { class_type: "Preview", inputs: {} },
			"4": { class_type: "SaveImage", inputs: {} },
		};
		const found = collectOutputs(history({
			"1": { images: [img("keep1.png")] },
			"2": { images: [img("keep2.png")] },
			"3": { images: [img("keep3.png")] },
			"4": { images: [img("keep4.png")] },
		}), { graph: g });
		eq(previewDropsOf(found), 1, "⑥ 类名以 Preview 开头的那枚按预览丢（previewDrops 只算它）");
		eq(nonSinkDropsOf(found), 2, "⑥ 两枚中间节点按「不是交付出口」丢（nonSinkDrops 与 previewDrops 分家）");
		eq(rawOutputsCountOf(found), 4, "⑥ rawCount 照旧是未过滤口径（两类丢弃都不改这个数，零产出判定与 note 里的数字不漂）");
		const noExit = collectOutputs(history({
			"1": { images: [img("keep1.png")] },
			"3": { images: [img("keep3.png")] },
		}), { graph: { "1": { class_type: "PreprocessImage", inputs: {} }, "3": { class_type: "Preview", inputs: {} } } });
		deepEq(names(noExit), ["keep1.png"], "⑥ 护栏：图里认不出任何交付出口 ⇒ 不设闸，退回 0.6.0 的只挡 Preview*（不认识的第三方保存节点绝不能让用户白跑一趟）");
		eq(nonSinkDropsOf(noExit), 0, "⑥ 护栏那条不记 nonSinkDrops（没设闸就没有「按出口丢」这回事）");
		const ghost = collectOutputs(history({ "999": { images: [img("unknown_node.png")], a_images: [img("weird.png")] } }),
			{ graph: { "1": { class_type: "PreprocessImage", inputs: {} }, "4": { class_type: "SaveImage", inputs: {} } } });
		deepEq(names(ghost), ["unknown_node.png"], "⑥ 护栏：history 里的节点号在提交图上不存在 ⇒ 不丢（认不出类别 ≠ 判定为野产物）");
		eq(nonSinkDropsOf(ghost), 0, "⑥ 图上不存在的节点号不记 nonSinkDrops（同上）");
	}

/* ── 3. 判定只看 class_type，绝不看 title（队长钉的口径）────────────────────── */
{
	const entry = history({
		"10": { images: [img("titled-preview-but-saved.png")] },
		"11": { images: [img("titled-save-but-preview.png")] },
	});
	const found = collectOutputs(entry, { graph: {
		"10": { class_type: "SaveImage", _meta: { title: "预览图像" }, inputs: {} },
		"11": { class_type: "PreviewImage", _meta: { title: "保存图像（用户改名）" }, inputs: {} },
	} });
	deepEq(names(found), ["titled-preview-but-saved.png"], "标题写「预览图像」的 SaveImage 保留、标题写「保存图像」的 PreviewImage 丢弃（title 不作依据）");
	/* 收集层里没有 title/_meta 参与判定（源码切片钉死，防止将来有人改用标题猜）。 */
	const collectStart = runtimeSrc.indexOf("export function collectOutputs");
	ok(collectStart > 0, "能定位 collectOutputs 源码");
	const collectBody = runtimeSrc.slice(collectStart, runtimeSrc.indexOf("\nexport ", collectStart + 10));
	checks += 1;
	assert.ok(!/_meta|\.title/.test(collectBody), "collectOutputs 源码里不出现 _meta/title —— 判定只看 class_type");
	const idsStart = runtimeSrc.indexOf("export function previewNodeIdsFromGraph");
	const idsBody = runtimeSrc.slice(idsStart, runtimeSrc.indexOf("\nexport ", idsStart + 10));
	checks += 1;
	assert.ok(/class_type/.test(idsBody) && !/_meta|\.title/.test(idsBody), "previewNodeIdsFromGraph 同样只看 class_type");
}

/* ── 4. want 通道语义不变（视频/图片两种口径）+ metadata 透传 ───────────────── */
{
	const entry = history({
		"30": { images: [img("pic.png")], audio: [img("voice.flac")], gifs: [img("movie.mp4", { metadata: { format: "mp4" }, video_args: { fps: 24 } })], latents: [img("keep.latent")] },
		"31": { images: [img("pic-preview.png")], audio: [img("voice-preview.flac")], gifs: [img("movie-preview.mp4")], latents: [img("drop.latent")] },
	});
	const graph = {
		"30": { class_type: "VHS_VideoCombine", _meta: { title: "视频合成" }, inputs: {} },
		"31": { class_type: "PreviewVideo", inputs: {} },
		"32": { class_type: "SaveLatent", inputs: {} },
	};
	const picture = collectOutputs(entry, { graph });
	deepEq(names(picture), ["pic.png"], "默认 want（images+audios）口径不变：只收 images/audios");
	eq(picture.videos, undefined, "默认 want 下不带 gifs 通道（0.4.x 起的行为，过滤不改变口径）");
	const video = collectOutputs(entry, { graph, want: ["images", "videos", "audios", "latents"] });
	deepEq(names(video), ["pic.png"], "video 口径下 images 仍留");
	deepEq(names(video, "videos"), ["movie.mp4"], "video 口径下 VHS_VideoCombine 的 gifs 保留");
	deepEq(names(video, "audios"), ["voice.flac"], "video 口径下 audios 保留");
	deepEq(names(video, "latents"), ["keep.latent"], "SaveLatent 的 latent 保留（二采续跑要它，见 SPEC-video-twopass）");
	eq(countOutputs(video), 4, "video 口径过滤后总数 4（预览产物 4 个已丢）");
	eq(countRawOutputs(entry, ["images", "videos", "audios", "latents"]), 8, "同一 history 未过滤口径 8");
	const moved = video.videos.find((item) => item.filename === "movie.mp4");
	deepEq(moved.metadata, { format: "mp4" }, "过滤只删条目，不改写留下条目的 metadata（VHS 的真 width/height/duration/fps 一路到 sidecar，F-10/F-14）");
	deepEq(Object.keys(moved).sort(), ["filename", "metadata", "nodeId", "subfolder", "type"], "留下条目的字段集合逐字不变：过滤不新增、不删减、不重排字段");
	ok(!("video_args" in moved), "collectOutputs 本就不搬 video_args（0.5.x 起就不是，过滤没有改变这个口径）");
	eq(moved.nodeId, "30", "nodeId 记账保留（二采按节点写 sidecar）");
}

/* ── 5. 真实样例图锚点：节点保留、产物丢弃（验收 5）──────────────────────── */
{
	const minimaxGraph = JSON.parse(readFileSync(new URL("../workflows/minimax-h3-edit.json", import.meta.url), "utf8"));
	const previewIds = previewNodeIdsFromGraph(minimaxGraph);
	deepEq([...previewIds].sort(), ["197"], "minimax-h3-edit 图里 Preview* 节点集合恰好 {\"197\"}");
	ok(!previewIds.has("230"), "SaveImage #230 不在预览集合里");
	checks += 1;
	assert.equal(minimaxGraph["197"].class_type, "PreviewImage", "导入工作流的 PreviewImage 节点保留在图本体里（只丢产物，不删节点）");
	ok(Object.values(minimaxGraph).some((node) => node.class_type === "LoadImage"), "minmax 示例保留 LoadImage");
	ok(Object.values(minimaxGraph).some((node) => node.class_type === "SaveImage"), "minmax 示例保留 SaveImage");
	const realRun = history({
		"230": { images: [img("ComfyUI_00001_.png")] },
		"197": { images: [img("seehi_00001_.png")] },
	});
	const kept = collectOutputs(realRun, { graph: minimaxGraph });
	deepEq(names(kept), ["ComfyUI_00001_.png"], "真机口径：这张图跑完只交付 SaveImage 产物，seehi 预览不进托盘");
	/* 预计算集合与 graph 两条路径必须逐字等价（调用点只算一次，重抽循环复用同一集合）。 */
	const viaSet = collectOutputs(realRun, { previewNodeIds: previewIds });
	deepEq(viaSet, kept, "opts.previewNodeIds 预计算路径与 opts.graph 路径结果完全一致");
}

/* ── 6. 三次重抽：交付 3 个、total 口径 3（契约 §1 补断言）───────────────── */
{
	const graph = {
		"230": { class_type: "SaveImage", inputs: {} },
		"197": { class_type: "PreviewImage", inputs: {} },
	};
	const scratch = mkdtempSync(join(tmpdir(), "dsh-preview-"));
	try {
		let delivered = 0;
		let raw = 0;
		const landed = [];
		for (let draw = 0; draw < 3; draw += 1) {
			const entry = history({
				"230": { images: [img(`out-${draw + 1}.png`)] },
				"197": { images: [img(`preview-${draw + 1}.png`)] },
			});
			const found = collectOutputs(entry, { graph });
			eq(found.images.length, 1, `第 ${draw + 1} 次重抽过滤后只剩 1 个产物`);
			delivered += countOutputs(found);
			raw += countRawOutputs(entry, ["images", "audios"]);
			/* 模拟 submitAndTrack 的落盘循环：found.images → files.push(savedPath)。
			   收集层丢掉的东西不会进这个循环，所以磁盘上不可能出现预览文件。 */
			for (const item of found.images) {
				const path = join(scratch, item.filename);
				writeFileSync(path, "x");
				landed.push(path);
			}
		}
		eq(delivered, 3, "3 次重抽累计交付 3 个文件（不是 6）");
		eq(landed.length, 3, "落盘文件数 = 交付数 = 3（files 与 artifact.total 同口径，画廊显示 3/3）");
		eq(raw, 6, "未过滤口径是 6 —— 4/3 症状的根源就是这多出来的 3 个预览产物");
		ok(landed.every((path) => !/preview/.test(basename(path))), "磁盘上没有任何名字带 preview 的文件");
	} finally { rmSync(scratch, { recursive: true, force: true }); }
}

/* ── 7. 纯预览图工作流：空结构、不抛；零交付分支由数据决定（验收 4）─────── */
{
	const entry = history({
		"7": { images: [img("p1.png"), img("p2.png")] },
		"8": { audio: [img("p3.flac")] },
	});
	const graph = { "7": { class_type: "PreviewImage", inputs: {} }, "8": { class_type: "PreviewAudio", inputs: {} } };
	const found = collectOutputs(entry, { graph });
	deepEq(Object.keys(found).sort(), ["audios", "images"], "默认 want 下返回完整空结构（四个键里 images/audios 都在，只是空）");
	eq(found.images.length, 0, "images 为空数组而不是 undefined —— 调用方 .length 不会炸");
	eq(found.audios.length, 0, "audios 为空数组");
	eq(countOutputs(found), 0, "countOutputs 0 ⇒ 走到零交付分支");
	eq(countRawOutputs(entry, ["images", "audios"]), 3, "countRawOutputs 3 ⇒ 这是「全是预览产物」的合法完成，不是没输出，所以不抛错");
	const videoFound = collectOutputs(entry, { graph, want: ["images", "videos", "audios", "latents"] });
	eq(countOutputs(videoFound), 0, "视频口径下同样是空结构");
}

/* ── 8. 真·无输出：仍然抛 0.4.x 那句（不误伤配错的工作流）──────────────── */
{
	const entry = { outputs: { "12": { widgets_values: ["x"] } } };
	const graph = { "12": { class_type: "KSampler", inputs: {} } };
	const found = collectOutputs(entry, { graph });
	eq(countOutputs(found), 0, "无输出工作流：过滤后 0");
	eq(countRawOutputs(entry, ["images", "audios"]), 0, "countRawOutputs 也是 0 ⇒ 分支选择抛错而不是零交付");
	match(runtimeSrc, /throw new Error\(`ComfyUI finished prompt \$\{promptId\} with no image or audio outputs \(check the workflow's save node\)`\)/, "0.4.x 那句错误原文逐字保留（真机排错经验不受影响）");
	const dropBranch = runtimeSrc.indexOf("rawOutputsCountOf(found) ?? countRawOutputs(historyEntry, wanted)");
	const throwAt = runtimeSrc.indexOf("with no image or audio outputs");
	ok(dropBranch > 0 && throwAt > dropBranch, "零交付分支排在抛错之前：先判丢弃、再判真无输出");
	ok(runtimeSrc.indexOf("if (countOutputs(found) === 0) {") > 0, "空结果判定用 countOutputs 汇总，不再逐通道手写");
	ok(runtimeSrc.slice(0, dropBranch).includes("const found = collectOutputs(historyEntry, { want: wanted, graph, debugNodeIds: outpaintDebugNodeIdsFromGraph(graph) });"), "调用点把 graph 传进收集层（过滤发生在落盘/发布之前）；0.9.1 t2 起同一行还传 debug 探针 id 集 —— 步骤图走单独通道，不进 images");
}

/* ── 9. 不传 graph 的旧调用方：行为逐字不变（向后兼容）────────────────────── */
{
	const entry = history({
		"230": { images: [img("out.png")] },
		"197": { images: [img("preview.png")] },
	});
	const legacy = collectOutputs(entry, { want: ["images", "audios"] });
	/* history 的节点键是整数字符串，JS 按数值序遍历（"197" 在 "230" 前），所以这里比较排序后的文件名，
	   不把遍历顺序当契约（真机上顺序也不是契约，落盘名才是）。 */
	deepEq([...names(legacy)].sort(), ["out.png", "preview.png"], "不传 graph/previewNodeIds 的调用不过滤（0.5.x 行为，旧测试与旧调用方不受影响）");
	const nullGraph = collectOutputs(entry, { want: ["images", "audios"], graph: null });
	deepEq([...names(nullGraph)].sort(), ["out.png", "preview.png"], "graph 为 null 同样不过滤，且不抛");
	const bare = collectOutputs(entry);
	deepEq([...names(bare)].sort(), ["out.png", "preview.png"], "完全不带 opts 也能跑");
	deepEq(collectOutputs(entry, { want: ["images", "audios"] }), legacy, "同一入参两次调用结果完全一致（纯函数、不缓存、不吞条目）");
}

/* ── 10. 脏输入不崩 ─────────────────────────────────────────────────────── */
{
	const dirtyGraph = { "1": null, "2": undefined, "3": {}, "4": { class_type: 999, inputs: {} }, "5": { class_type: "PreviewImage", inputs: {} }, "6": { class_type: "PreviewImage" } };
	const ids = previewNodeIdsFromGraph(dirtyGraph);
	deepEq([...ids].sort(), ["5", "6"], "脏 graph：null 节点、缺 class_type、class_type 非字符串都不崩，只认出真正的预览节点");
	eq(previewNodeIdsFromGraph({}).size, 0, "空 graph ⇒ 空集合");
	eq(previewNodeIdsFromGraph(null).size, 0, "null graph ⇒ 空集合");
	eq(previewNodeIdsFromGraph(undefined).size, 0, "undefined graph ⇒ 空集合");
	const entry = history({ "5": { images: [img("x.png")] }, "7": { images: [img("y.png")] } });
	deepEq(names(collectOutputs(entry, { graph: dirtyGraph })), ["y.png"], "脏 graph 仍正确过滤 #5");
	eq(countOutputs(collectOutputs({}, { graph: dirtyGraph })), 0, "history 没有 outputs 键 ⇒ 空结构，不抛");
	eq(countOutputs(collectOutputs(null, { graph: dirtyGraph })), 0, "history 为 null ⇒ 空结构，不抛");
	eq(countOutputs(collectOutputs({ outputs: { "5": {} } }, { graph: dirtyGraph })), 0, "节点输出里没有 images 数组 ⇒ 该通道空，不抛");
	/* 数字键的预计算集合匹配不上（history 的键永远是字符串）——钉住 String() 归一口径。 */
	eq(countOutputs(collectOutputs(entry, { previewNodeIds: new Set([5]) })), 2, "预计算集合里放数字不生效：判定统一用字符串节点号");
}

/* ── 11. 源码切片：只有一处调用点、发布收到的是过滤后 files、二采链未动 ──── */
{
	const callSites = (runtimeSrc.match(/collectOutputs\(/g) ?? []).length;
	/* 0.7.1 需求⑤：预览图那条链也读了一次 history（makeImagePreview 里的迷你图），所以总数从 3 变 4。
	   0.8.0 需求①：大图的可拖副本（makeImageThumb）也读一次 history ⇒ 4 变 5。
	   原意没松动：【正式跑图】仍然只有一处调用点——下面单独把 submitAndTrack 那段切出来数。 */
	eq(callSites, 5, "collectOutputs( 在 lib/runtime.js 里出现 5 次：定义 + countRawOutputs + 正式跑图唯一调用点 + 超大产物的预览图迷你图 + 0.8.0 大图的可拖副本迷你图");
	const runPipeline = runtimeSrc.slice(runtimeSrc.indexOf("async function submitAndTrack("), runtimeSrc.indexOf("async function saveUnique("));
	eq((runPipeline.match(/collectOutputs\(/g) ?? []).length, 1, "正式跑图的 collectOutputs 调用点仍然只有一处（预览图那次不算进这条链，也不会把 files 变多）");
	const publishes = (runtimeSrc.match(/publishLandedFiles\(bus, busJob\.id, files\)/g) ?? []).length;
	/* 0.9.1 t2（验收③）：扩图 debug 的步骤图走的是**同一份** files / artifacts，所以它进画廊、进回执 Saved:、
	   进 seed sidecar，但刻意不在自己的落地循环里再发一次 publishLandedFiles：F-33 的实时发布是给慢产图用的，
	   四类产图各发一次就是那条纪律（tests/verify-retry-route.mjs:460 钉住调用点数），步骤图来自 history
	   （提示词跑完后一次性到达），上面四条循环已经发过本抽产物，紧接着的 bus.finish 再带完整 files，中途再发没有增量。 */
	eq(publishes, 4, "四处 publishLandedFiles 全部收到过滤后的 files（实时队列/画廊 total 不会虚高；0.9.1 的 debug 步骤图搭 files + bus.finish 那次发布，不新增第五处）");
	includes(runtimeSrc, "if (!/^(VHS_VideoCombine|SaveAnimatedWEBP|SaveImage|PreviewImage)$/.test(classType)) continue;", "pruneStageOneOutputs 的 SAVE-vs-Preview 判定原样保留（一采清理是另一回事，二采保护链不动）");
	ok(twopassSrc.includes('const PROTECTED_CLASSES = new Set(["SaveLatent", "LoadLatent", "SaveImage", "SaveAnimatedWEBP", "PreviewImage", "SaveAudio", "VHS_VideoCombine", "VAEDecode", "VAEDecodeAudio", "ShowText", "easy saveImage", "easy saveText"]);'), "lib/twopass.js 的 PROTECTED_CLASSES 原样（PreviewImage 仍在保护集合里，二采不删预览）");
	ok(twopassSrc.includes("/^(VAEDecode|VAEDecodeAudio|SaveImage|PreviewImage)/"), "lib/twopass.js 的输出节点判定正则原样");
	/* 0.9.1 t2：debug 步骤探针的回收（outpaintDebugNodeIdsFromGraph）**不引用**这条族正则——
	   它按注入器那枚精确类名判，口径比 /^Preview/i 更紧（作者图里任意 Preview* 带上 property 也不算步骤图）。
	   0.6.0 那条「全文件只出现两次」的钉因此不回退。 */
	eq((runtimeSrc.match(/PREVIEW_CLASS_RE/g) ?? []).length, 2, "PREVIEW_CLASS_RE 全文件只出现 2 次（声明 + previewNodeIdsFromGraph）：唯一的族正则，0.9.1 的 debug 通道没有添第二套判定");
	ok(runtimeSrc.includes("const PREVIEW_CLASS_RE = /^Preview/i;"), "家族判定就是 /^Preview/i：未来出现 PreviewAudio/PreviewVideo 自动挡");
	ok(runtimeSrc.includes("previewDropped,"), "零交付结果带 previewDropped 字段（只在丢弃路径出现，正常出片的 receipt 逐字不变）");
}

/* ── 12. T2-A 聚合层：多抽求和 + 唯一措辞（t14 贯通断言 ①③）───────────── */
{
	/* 契约 §①：「3 抽 × 每次 1 个预览产物 ⇒ 聚合 3（不是 0，也不是 12）」。求和是纯函数，不需要真机：
	   outcomes 就是 submitAndTrack 每次抽卡返回的结果本体，字段名一致（previewDropped）。 */
	const three = aggregatePreviewDrops([{ previewDropped: 1 }, { previewDropped: 1 }, { previewDropped: 1 }]);
	eq(three.previewDropped, 3, "三次抽卡各丢 1 个 ⇒ 求和 3（不是只读最后一次得到的 1，也不会把 6 个原始产物 × 通道数算成 12）");
	includes(three.previewNote, "已丢弃 3 个预览产物", "说明里的数字与求和一致（用户看到几个就是几个）");
	includes(three.previewNote, "（本次 3 次抽卡累计）", "多抽时说明点明是整轮累计，不是单次");
	eq(three.previewNote, previewDropNote(3, 3), "聚合层与单抽分支共用同一措辞（两处不会各写一句中文）");
	const mixed = aggregatePreviewDrops([{ previewDropped: 1 }, {}, { previewDropped: 2 }]);
	eq(mixed.previewDropped, 3, "混合轮（正常出片 + 全预览）也按实际丢弃数求和");
	for (const none of [[], null, undefined, [{}], [{ previewDropped: 0 }], [{ x: 1 }]]) {
		eq(aggregatePreviewDrops(none), null, "没有丢弃 ⇒ null（结果对象不带 previewDropped/previewNote 两个字段，0.5.x 回执逐字不变）");
	}
	for (const dirty of [["3"], [1.5], [-2], [NaN], [null], [{ previewDropped: "3" }]]) {
		eq(aggregatePreviewDrops(dirty), null, `脏值 ${JSON.stringify(dirty)} 不参与求和，也不会伪造出一条说明`);
	}
	eq(aggregatePreviewDrops([{ previewDropped: 2 }, { previewDropped: 1.5 }]).previewDropped, 2, "脏的一跳被忽略，干净的那跳照常计入");
	const note = previewDropNote(1);
	includes(note, "已丢弃 1 个预览产物", "单抽说明点名丢弃数量");
	includes(note, "SaveImage", "说明给出可执行修法：加保存节点（提到 SaveImage）");
	includes(note, "SaveAudio", "音频类工作流也给对口的修法（提到 SaveAudio）");
	eq(note.includes("（本次"), false, "单抽（attempts 省略）不写累计括号");
	includes(previewDropNote(2, 1), "已丢弃 2 个预览产物", "attempts=1 时即便一次里丢了 2 个也不写累计");
	/* 说明绝不能把自己写成一条交付：它只解释「为什么没有」。 */
	eq(note.includes("Saved:"), false, "措辞里不含 Saved: 字样（不会被 parseSavedPaths 之类的锚点误读成路径）");
	includes(note, "没有可交付文件", "措辞直说本次没有可交付文件");
	includes(previewDropNote(1, 2), "导入的工作流不必改结构", "告诉用户不必改导入的工作流（契约：节点保留，只丢产物）");
}

/* ── 13. T2-B（R1 low）：raw 计数在同一次遍历里顺手算完，不为求和再走一遍 ── */
{
	const graph = {
		"230": { class_type: "SaveImage", inputs: {} },
		"197": { class_type: "PreviewImage", inputs: {} },
		"198": { class_type: "PreviewImage", inputs: {} },
	};
	const entry = history({
		"230": { images: [img("out.png")] },
		"197": { images: [img("p1.png")] },
		"198": { images: [img("p2.png")] },
	});
	const found = collectOutputs(entry, { want: ["images", "audios"], graph });
	eq(countOutputs(found), 1, "过滤后 1 个交付（SaveImage 那份）");
	eq(rawOutputsCountOf(found), 3, "同一次遍历顺手记下的原始计数是 3 ⇒ 分支判定不必再收集一次 history");
	eq(countRawOutputs(entry, ["images", "audios"]), rawOutputsCountOf(found), "两条尺子口径一致（fallback 与顺手计数不会给出两个数）");
	const allPreview = collectOutputs(history({ "197": { images: [img("p.png")] } }), { want: ["images", "audios"], graph: { "197": { class_type: "PreviewImage", inputs: {} } } });
	eq(countOutputs(allPreview), 0, "全预览 ⇒ 过滤后 0");
	eq(rawOutputsCountOf(allPreview), 1, "全预览 ⇒ raw 仍是 1 ⇒ 走零交付分支而不是抛错");
	const nothing = collectOutputs(history({ "12": { widgets_values: ["x"] } }), { want: ["images", "audios"], graph: { "12": { class_type: "KSampler", inputs: {} } } });
	eq(rawOutputsCountOf(nothing), 0, "真无输出 ⇒ raw 是 0（不是 null），所以 ?? 不会退回二次收集，直接抛 0.4.x 那句");
	eq(rawOutputsCountOf({ images: [] }), null, "手工构造的对象没有顺手计数 ⇒ null，调用方据此退回 fallback");
	eq(rawOutputsCountOf(null), null, "null ⇒ null（不抛）");
	/* 顺手计数必须是「隐形」的：任何按通道消费 found 的代码都不能看见它。 */
	deepEq(Object.keys(found), ["images", "audios"], "Object.keys 里没有顺手计数的键（images/audios 之外不多东西）");
	eq(JSON.stringify(found).includes("rawCount"), false, "JSON 序列化不带它（不会被写进任何 sidecar 或回执）");
	eq(Object.values(found).every((list) => Array.isArray(list)), true, "Object.values 仍只有通道数组 ⇒ countOutputs 的口径不受影响");
	deepEq(found, { images: found.images, audios: [] }, "与手工夹具 deepEqual 仍然成立（深比较忽略非枚举符号属性，旧断言不会因此红）");
	const spread = { ...found };
	deepEq(Object.keys(spread), ["images", "audios"], "展开 found 也不会带出顺手计数（消费方拷贝的是通道）");
	includes(runtimeSrc, "const previewDropped = rawOutputsCountOf(found) ?? countRawOutputs(historyEntry, wanted);", "调用点优先用顺手计数，只有拿不到时才退回 fallback（不再默认二次遍历 history）");
	eq((runtimeSrc.match(/rawOutputsCountOf\(found\)/g) ?? []).length, 2, "rawOutputsCountOf(found) 在 lib/runtime.js 只出现 2 次：定义 + 零交付分支的调用点（没有第二个消费者）");
	eq((runtimeSrc.match(/countRawOutputs\(historyEntry, wanted\)/g) ?? []).length, 2, "countRawOutputs(historyEntry, wanted) 只出现 2 次：定义 + ?? 右侧的 fallback（不再是默认路径）");
	eq((runtimeSrc.match(/rawCount \+= 1;/g) ?? []).length, 1, "raw 计数在 collectOutputs 里只加一次 ⇒ 一次遍历同时得到 filtered 与 raw");
	includes(runtimeSrc, "Object.defineProperty(found, RAW_OUTPUT_COUNT, { value: rawCount, enumerable: false });", "顺手计数挂成非枚举 Symbol 属性（不是多一个通道键）");
	includes(runtimeSrc, 'const RAW_OUTPUT_COUNT = Symbol("rawOutputCount");', "用 Symbol 而非字符串键：任何 Object.keys/entries/values 消费方都不会把它当第五个通道");
	/* t2 起 collectOutputs 先把节点号转成一次 `const id = String(nodeId);`（debug 分支与预览分支共用同一个键），
	   所以这里钉的是等价形状：预览判定仍只有一处、仍按字符串节点号，且计数在跳过之前（raw 口径不受跳过影响）。 */
	/* 0.9.7 反馈⑥ 之后丢弃判定拆成两半（预览 / 非交付出口），但「一处、按字符串节点号」这条纪律不变：
	   两个 .has(id) 各只许出现一次，且都吃同一个 `const id = String(nodeId)`。 */
	eq((runtimeSrc.match(/const droppedPreview = previewNodeIds\.has\(id\);/g) ?? []).length, 1, "预览判定仍是唯一一处、按字符串节点号（t2 起 id = String(nodeId) 与 debug 分支共用）");
	eq((runtimeSrc.match(/const droppedNonSink = !droppedPreview && sinkGate && !sinkNodeIds\.has\(id\) && graphHas\(id\);/g) ?? []).length, 1, "⑥ 出口判定也只有一处：预览之外再看交付出口，且带上「图上看不见就不丢」那道护栏");
	eq((runtimeSrc.match(/previewNodeIds\.has\(id\)/g) ?? []).length, 1, "⑥ 没有第二处预览判定（拆两半不等于复制一份）");
	eq((runtimeSrc.match(/const id = String\(nodeId\);/g) ?? []).length, 1, "节点号只转一次字符串，两条通道共用同一个键（不出现第二套 id 口径）");
	ok((runtimeSrc.match(/rawCount \+= 1;[\s\S]{0,200}?if \(droppedNode\) continue;/) ?? []).length === 1, "先计数再跳过：跳过与否不改变 raw 口径（这条纪律在 t2 的改动后仍然成立）");
	ok(!/for \(const key of wanted\)[\s\S]{0,400}?\brawCount \+= 1;[\s\S]{0,200}?collectOutputs\(/.test(runtimeSrc.slice(0, runtimeSrc.indexOf("export async function downloadView"))), "计数路径里没有再调一次 collectOutputs（不为求和重复走一遍）");
}

/* ── 14. T2-A 贯通：聚合层挂载点 + 回执落位（断言 ①②③）────────────────── */
{
	const inner = runComfyUIInnerSlice;
	includes(inner, "const previewDrop = aggregatePreviewDrops(outcomes);", "聚合层调用求和函数（不是内联手写求和）");
	includes(inner, "result.previewDropped = previewDrop.previewDropped;", "结果对象带聚合后的 previewDropped（index.js 的 drawSummary 据此出说明）");
	includes(inner, "result.previewNote = previewDrop.previewNote;", "结果对象带说明文本");
	const dropAt = inner.indexOf("const previewDrop = aggregatePreviewDrops(outcomes);");
	const returnAt = inner.indexOf("return result;");
	ok(dropAt > 0 && returnAt > dropAt, "说明挂在 return result 之前（真机上结果一定带得到）");
	/* 交付计数器不能被说明污染：produced / artifacts / files 的累加段落里不许出现 previewDropped。 */
	const counters = inner.slice(0, dropAt);
	eq(counters.includes("previewDropped"), false, "求和挂在交付计数器之后，且不参与 files/artifacts/produced 的累加（3/3 仍是 3/3）");
	eq((inner.slice(dropAt, returnAt).match(/artifacts\.push|produced \+=|files\.push/g) ?? []).length, 0, "求和段落不推文件、不加 produced（不会把预览产物重新算成交付）");
	/* 0.9.7 反馈⑥：这一支现在多带第三个参数（这一发丢了几个「不是交付出口」的产物），
	   措辞仍然只有 previewDropNote 一个生成处 —— 钉的是「同一个函数 + 同一处调用」，不是钉旧签名。 */
	includes(runtimeSrc, "note: previewDropNote(previewDropped, 1, nonSinkDropped),", "⑥ 单抽分支也用同一个措辞函数，并把非出口丢弃一起报（作业视图与回执不会漂）");
	includes(runtimeSrc, "const nonSinkDropped = nonSinkDropsOf(found) ?? 0;", "⑥ 这一发的两类丢弃在同一处取数（不在 note 里现算）");
	includes(runtimeSrc, "...(nonSinkDropped > 0 ? { nonSinkDropped } : {}),", "⑥ F-36 纪律同一条：只有真丢过才多这一把键（正常那几轮的回执字节一个不变）");
	eq((runtimeSrc.match(/previewDropNote\(/g) ?? []).length, 3, "previewDropNote( 在 lib/runtime.js 只出现 3 次：定义 + aggregatePreviewDrops 内 + 单抽分支（文本只此一处生成，两处消费）");
	eq((runtimeSrc.match(/aggregatePreviewDrops\(/g) ?? []).length, 2, "aggregatePreviewDrops( 只出现 2 次：定义 + 聚合层调用（求和逻辑不分叉）");
	/* 措辞本身：nonSinkDropped=0 时【原句一字不动】（0.9.6 的断言与所有正常轮次回执都靠这点）；
	   >0 时换成把两类分开点名的那句 —— 「输出节点全是 Preview*」在只丢比对/中间节点时是假陈述。 */
	{
		const oldSentence = previewDropNote(2, 1);
		includes(oldSentence, "此工作流的输出节点全是 Preview*", "⑥ 没有非出口丢弃时仍走 0.9.6 那句（旧文案一字未改）");
		eq(previewDropNote(2, 1, 0), oldSentence, "⑥ 第三参显式给 0 与省略第三参完全同句（旧调用方零风险）");
		const mixed = previewDropNote(4, 1, 3);
		ok(!mixed.includes("全是 Preview*"), "⑥ 丢过非出口节点 ⇒ 不再说「输出节点全是 Preview*」（那句是假陈述）");
		includes(mixed, "其中 3 个来自图上【不是交付出口】的节点", "⑥ 那句把两类丢弃分开点名（用户能看出该去加保存节点）");
		includes(mixed, "Image Comparer", "⑥ 真机那个罪魁（rgthree 的比图节点）在文案里点名，用户对着自己的图能对号");
		eq((previewDropNote(4, 3, 3).match(/本次 3 次抽卡累计/g) ?? []).length, 1, "⑥ 抽卡次数那份括号沿用 0.6.0 的写法（新句不多一套口径）");
		// 聚合层：多抽里每抽各丢 1 个非出口产物 ⇒ 累计 3，措辞跟着走（求和不分叉）
		const agg = aggregatePreviewDrops([{ previewDropped: 2, nonSinkDropped: 1 }, { previewDropped: 2, nonSinkDropped: 2 }]);
		eq(agg.previewDropped, 4, "⑥ 聚合仍是「各抽相加」的旧口径（新键不改老账）");
		eq(agg.nonSinkDropped, 3, "⑥ 非出口丢弃也累计（否则三抽里那句『其中 2 个』到回执就丢了）");
		includes(agg.previewNote, "其中 3 个来自图上【不是交付出口】的节点", "⑥ 聚合出来的那句用同一个措辞函数（不多一份文案）");
		const aggPreviewOnly = aggregatePreviewDrops([{ previewDropped: 1 }, { previewDropped: 1 }]);
		eq(aggPreviewOnly.nonSinkDropped, 0, "⑥ 没有非出口丢弃 ⇒ 聚合里这把计数是 0（result 上不多那把键，见聚合层那道 >0 的闸）");
		includes(aggPreviewOnly.previewNote, "全是 Preview*", "⑥ 那种情形仍走 0.9.6 那句");
		eq(aggregatePreviewDrops([{ previewDropped: 0 }]), null, "⑥ 什么都没丢仍返回 null（正常轮次的 result 形状一字不变）");
	}

	/* 回执落位：drawSummary 是真实现，值手工搭（全仓库套件都不联网，见文件头说明）。 */
	const note = previewDropNote(3, 3);
	const bare = { workflow: "preview-only", kind: "image", files: [], fileSeeds: [], attempts: 3, draws: 3, failures: [], attachments: [] };
	const withNote = drawSummary({ ...bare, previewDropped: 3, previewNote: note });
	const lines = withNote.split("\n");
	includes(lines[0], "finished. Saved: ", "第 1 行仍是 Saved: 回执（parseSavedPaths 的锚点不动）");
	eq(lines[0].endsWith("Saved: "), true, "零交付时 Saved: 后面是空的，且该行到此结束（说明没有混进这一行）");
	eq(lines[0].includes("已丢弃"), false, "Saved: 行不含中文说明（客户端按这一行取路径，绝不能污染）");
	ok(lines.length > 1 && lines[1].includes("已丢弃 3 个预览产物"), "说明落在 Saved: 之后的散文行（与 aspectRatioNote/pickNote 同一位置纪律）");
	ok(lines[1].includes("（本次 3 次抽卡累计）"), "散文里带上「本次 3 次抽卡累计」，用户知道这是整轮而不是单次");
	eq(lines[1].includes("产物已由插件自动交付进对话"), true, "交付纪律行仍在（说明插在散文段里，不会挤掉交付纪律或 zh note）");
	/* 有交付的正常轮：加了说明也不改变交付文件列表与计数口径。 */
	const two = { workflow: "mixed", kind: "image", files: ["tmp/s/image/a.png", "tmp/s/image/b.png"], fileSeeds: [7, 8], attempts: 3, draws: 3, failures: [], attachments: [], previewDropped: 3, previewNote: note };
	const twoText = drawSummary(two);
	includes(twoText.split("\n")[0], "Saved: tmp/s/image/a.png, tmp/s/image/b.png", "两文件轮的 Saved: 行照旧列出两个文件（说明不影响交付清单）");
	eq((twoText.match(/tmp\/s\/image\//g) ?? []).length, 2, "回执里出现的产物路径数量 = 交付数 2（说明里没有假路径 ⇒ 画廊/统计不会虚高）");
	eq(twoText.split("\n")[0].includes("已丢弃"), false, "有交付时说明同样不进 Saved: 行");
	for (const dirty of [undefined, null, "", 42, {}, ["x"]]) {
		eq(drawSummary({ ...bare, previewNote: dirty }), drawSummary(bare), `previewNote 是 ${JSON.stringify(dirty)} 时回执逐字节不变（脏值不打印、不占段）`);
	}
	includes(indexSrc, 'const previewNote = typeof value.previewNote === "string" ? value.previewNote : "";', "drawSummary 只接受字符串 previewNote（自证：脏值不进回执）");
	includes(indexSrc, "const extras = [pickNote, aspectNote, drawn, failed, previewNote,", "说明排在 tally/失败段之后（段序钉的前半，与 verify-rebuilt-gallery-contract:323 的前缀钉不冲突）");
	/* 0.6.1 T22（T9）在同一条 extras 里、previewNote 与 note 之间插了 editNote（comfy_edit 的
	   「不要同轮重试」声明）；0.9.0 C1 又在它后面插了 outpaintFactNote（根因 C1 的回执可见性）。
	   0.9.9 需求② 再在它后面插了 upscaleFactNote（高清放大的目标面积与换算事实，只在 kind=upscale 时非空）；
	   0.9.10 需求①（R1.e，T17）在最后又插了 resizeFactNote（这一发经手的缩放节点 + 这次真会写值的绑定 +
	   没被绑走的 resize 值；result 里没有 resize* 字段时恒为空串 ⇒ 与缩放无关的一发回执逐字节不变）。
	   段序钉随代码合法搬家而搬家——搬家后仍然完整盯住「说明在 tally 之后、交付纪律与 zh note 之前」
	   这条不变量，并要求 previewNote 与 note 之间只允许这四个固定槽位（不许再塞第五个）。 */
	includes(indexSrc, "previewNote, editNote, outpaintFactNote(value), upscaleFactNote(value), resizeFactNote(value), note, delivery, passthroughZhNote(", "说明落在 tally 之后、交付纪律与 zh note 之前；previewNote 与 note 之间只有 editNote + outpaintFactNote + upscaleFactNote + resizeFactNote 四个固定槽位（无第二份散文）");
	eq((indexSrc.match(/previewNote, editNote, outpaintFactNote\(value\), upscaleFactNote\(value\), resizeFactNote\(value\), note, delivery,/g) ?? []).length, 1, "previewNote→note 之间的槽位固定为 editNote + outpaintFactNote + upscaleFactNote + resizeFactNote 四个有序段（日后再加散文段必须同时更新这里，不能静默插队）");
	eq((indexSrc.match(/value\.previewNote/g) ?? []).length, 2, "index.js 只在 typeof 判定 + 读取里碰 value.previewNote 两次（同一行），别处不再读第二次（不会既进 Saved: 又进散文）");
	eq((indexSrc.match(/previewNote, /g) ?? []).length, 1, "extras 段里 previewNote 只占一个槽位（只有一处落位）");
	includes(indexSrc, "const receipt = `ComfyUI workflow \"${value.workflow}\" (${value.kind}) finished. Saved: ${value.files.join(\", \")}`;", "Saved: 行模板原样（未追加任何后缀）");
	includes(indexSrc, "return extras.length === 0 ? head : `${head}\\n${extras.join(\" \")}`;", "散文段一律另起一行（head 之后拼接），说明不会与 Saved:/Seeds: 粘在同一行");
}

/* ── 14b. 0.9.0 C1（根因 C1）：outpaint 真跑回执要让模型看见画板等级 / 注入 / 灰句三态 / notes ──
   真源是 lib/runtime.js:2193-2229 铸的 result.outpaintKit.level / outpaintPromptInjected /
   outpaintGrayClause{added,alreadyPresent,skippedReason} / outpaintNotes —— 这里用真 drawSummary 钉住
   「它们进模型可见文本」，同时钉住三条硬约束：不进 Saved: 行、散文里不含路径分隔符（客户端
   parseSavedPaths 会把带分隔符的散文读成伪产物）、非 outpaint 的 kind 回执逐字节不变。 */
{
	const base = {
		workflow: "op-no-skill",
		kind: "outpaint",
		files: ["C:/out/o.png"],
		fileSeeds: [11],
		attempts: 1,
		draws: 1,
		failures: [],
		attachments: [],
	};
	const withFacts = {
		...base,
		outpaintKit: { detected: true, level: "goohai-board" },
		outpaintPromptInjected: true,
		outpaintGrayClause: { added: true, alreadyPresent: false, skippedReason: null, clause: "…" },
		outpaintNotes: ["画板链 3 个节点已识别", "绝对路径 C:\\refs\\a.png 不进散文"],
	};
	const text = drawSummary(withFacts);
	includes(text, "外补链事实：", "outpaint 回执里出现 C1 事实段");
	includes(text, "画板等级 goohai-board", "…画板等级来自 result.outpaintKit.level（模型能看见走了哪条板）");
	includes(text, "插件提示词已注入", "…插件提示词注入与否来自 result.outpaintPromptInjected");
	includes(text, "减灰句已追加", "…灰句三态之「已追加」来自 result.outpaintGrayClause.added");
	includes(text, "外补说明", "…result.outpaintNotes 原文进了回执");
	includes(text, "画板链 3 个节点已识别", "…notes 原文逐字出现（不是转述）");
	const opLines = text.split("\n");
	includes(opLines[0], "finished. Saved: C:/out/o.png", "Saved: 行仍原样，C1 事实只在散文行");
	eq(opLines[0].includes("外补链事实"), false, "C1 事实绝不进 Saved: 行（客户端按这行取产物路径）");
	eq(/[\\/]/.test(outpaintFactNote(withFacts)), false, "C1 散文段里没有 / 或 \\（否则 parseSavedPaths 会读成伪产物）");
	includes(outpaintFactNote(withFacts), "C: refs a.png", "…notes 里的绝对路径被折成空格后仍可读");

	/* F-A4（1.0.0 t6）：alpha 取证的【结论句】进模型可见回执。字段由 lib/runtime.js 挂成
	   result.outpaintMaskAlpha、文案由 lib/outpaint.js 的 outpaintMaskAlphaDecisionOf 生成 ⇒ 这一层只钉
	   「搬到了没有、折平没有、不在场时会不会多印一行」。文案真值表在 tests/verify-0.9.10-outpaint-inner.mjs §7e。 */
	const alphaDecision = "那颗原图（input/带 通道.png，取证走的是ComfyUI /view）有 12 个全透明像素（≥ 10）⇒ LoadImage 的 MASK 确有白区，空带那一支按放行（重绘区由那张遮罩决定）";
	const withAlpha = { ...withFacts, outpaintMaskAlpha: { pixels: 12, filename: "input/带 通道.png", source: "ComfyUI /view", reason: null, alphaProbe: "loadimage-mask", refused: false, whiteFloor: 10, decision: alphaDecision } };
	includes(outpaintFactNote(withAlpha), "原图 alpha 取证", "…F-A4：那一行进「外补链事实」段（以前模型只能在长 note 里自己找结论）");
	includes(outpaintFactNote(withAlpha), "有 12 个全透明像素（≥ 10）", "…结论原文逐字进回执，不是转述");
	eq(/[\\/]/.test(outpaintFactNote(withAlpha)), false, "…decision 里的文件名也被折平（parseSavedPaths 不会把它读成伪产物）");
	eq(outpaintFactNote(withFacts).includes("原图 alpha 取证"), false, "字段不在场 ⇒ 那一行不出现（0.9.10 的回执逐字不变，其它 kind 字节不变）");
	eq(outpaintFactNote({ kind: "outpaint", outpaintMaskAlpha: { pixels: null, decision: "" } }).includes("原图 alpha 取证"), false, "decision 是空串 ⇒ 也不出现（不印空行）");

	/* 灰句三态的另一两支：已存在未重复 / 未追加（认不出画板）。 */
	includes(
		outpaintFactNote({ kind: "outpaint", outpaintGrayClause: { added: false, alreadyPresent: true, skippedReason: null } }),
		"减灰句已存在未重复",
		"alreadyPresent=true ⇒ 「已存在未重复」",
	);
	includes(
		outpaintFactNote({ kind: "outpaint", outpaintGrayClause: { added: false, alreadyPresent: false, skippedReason: "no-board-kit" } }),
		"减灰句未追加（no-board-kit）",
		"skippedReason=no-board-kit ⇒ 如实报「未追加」并点出原因",
	);
	includes(
		outpaintFactNote({ kind: "outpaint", outpaintPromptInjected: false }),
		"插件提示词未注入",
		"promptInjected=false ⇒ 「未注入」",
	);

	/* 字段缺失 / 脏值：回执逐字节回到改造前的形态（不凭空造事实）。 */
	eq(outpaintFactNote(base), "", "outpaint 但一个事实字段都没有 ⇒ 空串（回执与 0.8.5 逐字节一致）");
	eq(drawSummary(base).includes("外补链事实"), false, "无事实字段时散文里不出现 C1 事实段（回执与 0.8.5 逐字节一致，只剩 Saved: 行 + 既有交付纪律）");
	for (const dirty of [undefined, null, 42, "x", [], { level: 3 }]) {
		eq(drawSummary({ ...base, outpaintKit: dirty }), drawSummary(base), `outpaintKit 是 ${JSON.stringify(dirty)} 时回执逐字节不变（脏值不打印、不占段）`);
	}

	/* 非 outpaint 的五个工具：即使结果对象上被塞了 outpaint 字段，回执也逐字节不变。 */
	for (const kind of ["image", "edit", "video", "tts"]) {
		const plain = { ...base, kind, workflow: `plain-${kind}` };
		const polluted = {
			...plain,
			outpaintKit: { detected: true, level: "goohai-board" },
			outpaintPromptInjected: true,
			outpaintGrayClause: { added: true, alreadyPresent: false, skippedReason: null },
			outpaintNotes: ["不该出现在这里的 note"],
		};
		eq(outpaintFactNote(polluted), "", `${kind}：outpaintFactNote 恒空串（kind 门在函数里）`);
		eq(drawSummary(polluted), drawSummary(plain), `${kind} 回执逐字节不变（C1 只对 outpaint 生效）`);
	}
}

/* ── 14b. P3-d（backlog OBS-4）：preview 分支的散文折叠必须覆盖 notes，不只是 guide ──
   0.9.0 的 previewOnly 分支里 guide 折过路径分隔符，`...previewNotes` 却是原样进散文的。
   当时 notes 里恰好一个分隔符都没有，所以没出事（这就是 OBS-4 说的「latent」）；但这条分支的
   notes 来源很杂（★ 缺省说明、preview/strict 旗标说明、抽数阶梯报错原文、ComfyUI 报错原文），
   只要混进一个 C:\… 或者 a/b/c，client 的 parseSavedPaths 就会把它读成伪产物条目。修法是把
   guide 那条折叠链抽成一个函数，notes 共用同一口径 —— 不新造第二套措辞规则。 */
{
	const prevBase = {
		previewOnly: true,
		kind: "outpaint",
		workflow: "Qwen+2.1+无痕扩图",
		files: [],
		attachments: [],
		failures: [],
		draws: 0,
		attempts: 0,
		summary: "comfy_outpaint preview（条目「Qwen+2.1+无痕扩图」）：本次没有提交工作流。",
		notes: [],
		preview: {},
	};
	/* 没有分隔符的 note：逐字节不变（这是「不改与根因无关的默认语义」那条硬约束的行为钉）。 */
	const clean = drawSummary({ ...prevBase, notes: ["按 ★ 缺省挑的条目", "四边边距都是 0：这是一张占位表，不是你选的参数"] });
	eq(clean.split("\n")[1], "按 ★ 缺省挑的条目", "P3-d：不带分隔符的 note 逐字节原样出现在自己的行上");
	eq(clean.split("\n")[2], "四边边距都是 0：这是一张占位表，不是你选的参数", "P3-d：多条 note 各占一行（既有排版不变）");
	/* 带分隔符的 note：折完不留 / 与 \，中文并列折成顿号，note 内部换行折成空格。 */
	const dirty = drawSummary({
		...prevBase,
		notes: ["遮罩取自 C:\\Users\\me\\board.png", "模式 pixels / ratio / resolution 任选", "第一行\n第二行仍在同一行"],
	});
	eq(/[\\/]/.test(dirty), false, "P3-d：preview 散文里一个 / 或 \\ 都不留（否则 parseSavedPaths 读成伪产物）");
	eq(dirty.includes("C: Users me board.png"), true, "P3-d：反斜杠折成空格后句子仍可读（不是删掉内容）");
	eq(dirty.includes("模式 pixels、ratio、resolution 任选"), true, "P3-d：「 a / b 」这种并列折成顿号（与 guide 原口径一致）");
	eq(dirty.split("\n").length, 4, "P3-d：note 内部的换行折成空格 ⇒ 行数仍是 summary + 3 条 note，不多开一行");
	eq(dirty.includes("第一行 第二行仍在同一行"), true, "P3-d：换行折成空格而不是删除（词与词之间留分隔）");
	/* guide 的行为必须没被这次抽函数改掉（回归钉）。 */
	const withGuide = drawSummary({
		...prevBase,
		preview: { guide: "把这份表原样交给用户，让他定数字。本次调用没有提交工作流、没有生成文件、没有 runId。模式 a / b 都行。" },
	});
	eq(withGuide.includes("模式 a、b 都行"), true, "P3-d：guide 的折叠行为与 0.9.0 相同（并列折顿号）");
	eq(withGuide.includes("本次调用没有提交工作流、没有生成文件、没有 runId。"), false, "P3-d：guide 末句的重复句照旧丢掉（0.9.0 B2 的行为没退步）");
	eq(/[\\/]/.test(withGuide), false, "P3-d：guide 那行也不留分隔符");
	/* 源码钉：notes 与 guide 共用同一个函数，不是又抄一条 replace 链（口径只能有一份）。 */
	includes(indexSrc, "...previewNotes.map(foldPreviewProse)", "P3-d：notes 走的是与 guide 同一个折叠函数");
	eq((indexSrc.match(/replace\(\/\[\\\\\/\]\/g, " "\)/g) ?? []).length, 2, "P3-d：index.js 里「把 / 与 \\ 折成空格」这条链只有两处（preview 分支一份 + 跑图路 flat 一份），不再散第三份");
}

/* ── 15. OBS-C：comfy_inspect 渲染行与目录段共用同一个 [mp=… count=…] 片段 ── */
{
	const dir = mkdtempSync(join(tmpdir(), "dsh-preview-inspect-mark-"));
	try {
		const store = createWorkflowStore(join(dir, "store"), { log: quietLog });
		const graph = { "1": node("TestNode", { in1: "x" }), "2": node("TestNode2", { in2: "y" }) };
		const bindings = [{ node: "1", input: "in1", ph: "prompt" }];
		store.save({ name: "img-marked", kind: "image", graph, bindings, defaults: {}, tags: [], order: 1, settings: { perWorkflow: true, mp: 2, count: 3 } });
		store.save({ name: "vid-marked", kind: "video", graph, bindings, defaults: {}, tags: [], order: 2, settings: { perWorkflow: true, mp: 1.5, count: 3 } });
		store.save({ name: "plain-marked", kind: "image", graph, bindings, defaults: {}, tags: [], order: 3 });
		/* 再叠一条「曾经命中 t6 主图尺寸链 + t7 条目设置」的条目：0.9.8 需求① 撤掉了尺寸段标记（edit 条目
		   改成强行注入 width/height 绑定），这条现在钉的是「前半段标记没了、t7 片段一字不动」。 */
		const sizedGraph = {
			"178": node("KSampler", { seed: 42, width: ["191", 0], height: ["191", 1] }),
			"191": node("easy imageSize", { image: ["146", 0] }),
			"146": node("ImageScaleToTotalPixels", { image: ["40", 0] }),
			"40": node("LoadImage", { image: "example-ref.png" }),
		};
		store.save({ name: "both-marked", kind: "edit", graph: sizedGraph, bindings: [{ node: "178", input: "seed", ph: "seed" }], defaults: {}, tags: [], order: 4, settings: { perWorkflow: true, mp: 1.2 } });
		const catalog = workflowsCatalogSection(store, {});
		includes(catalog, " [mp=2 count=3]", "目录段：勾选了每工作流设置的 image 条目带 [mp=2 count=3]");
		includes(catalog, " [mp=1.5]", "目录段：video 条目带 mp 片段");
		eq(catalog.includes(" [mp=1.5 count=3]"), false, "目录段：video 条目不带 count（那个 kind 恒 1 抽，广告出去就是空头承诺）");
		eq(entryFragment(catalog, "plain-marked").includes(" [mp="), false, "没勾选的条目不带片段（跟随全局值，不是这个条目的属性）");
		/* inspect 的渲染行用的就是同一个函数、同一份 settingsRaw：片段必然逐字一致。 */
		const payload = inspectWorkflows(store, {}, { settingsStore: null });
		const rowImg = payload.entries.find((row) => row.name === "img-marked");
		const rowVid = payload.entries.find((row) => row.name === "vid-marked");
		eq(entrySettingsMarkFragment(rowImg.settingsRaw ?? null, rowImg), " [mp=2 count=3]", "comfy_inspect 渲染片段与目录段逐字一致（同一 helper，两份措辞不会漂）");
		eq(entrySettingsMarkFragment(rowVid.settingsRaw ?? null, rowVid), " [mp=1.5]", "video 的 inspect 片段也不带 count（同一判定，一处改两处生效）");
		ok(entryFragment(catalog, "img-marked").includes(entrySettingsMarkFragment(rowImg.settingsRaw ?? null, rowImg)), "两处片段可以直接互相断言相等（不需要各写一遍期望字符串）");
		includes(entryFragment(catalog, "img-marked"), " [stored] [mp=2 count=3]", "片段紧贴 [stored] 之后（0.9.8 撤掉尺寸段后，两段相邻就是目录段的实际形状）");
		includes(indexSrc, 'candidate.entry ? catalogRewriteMark(store, candidate.entry) : ""}${candidate.entry ? catalogEntrySettingsMark(store, candidate.entry) : ""}', "目录段拼装顺序钉死：[stored]/[skill] → [含改写链，运行时旁路]（t30）→ [mp=… count=…]（t7）→ 再往后才是 slots（0.9.8 需求① 撤掉了最前那段 [基于主图尺寸]，其余段顺序一字未动）");
		eq(entryFragment(catalog, "both-marked").includes("基于主图尺寸"), false, "宽高由 GetImageSize / easy imageSize 连线喂的 edit 条目不再带 [基于主图尺寸]（识别整条撤销）");
		includes(entryFragment(catalog, "both-marked"), " [mp=1.2]", "同一条目的 t7 [mp=…] 片段照旧（撤掉尺寸标记不影响条目设置片段）");
		eq(entrySettingsMarkFragment(payload.entries.find((row) => row.name === "both-marked").settingsRaw ?? null, payload.entries.find((row) => row.name === "both-marked")), " [mp=1.2]", "只钉 mp 的条目在 inspect 渲染里也只出 mp（count 缺失不出现在片段里）");
		/* 片段自身的真值表：任何一处放宽都会在回执里冒出来。 */
		eq(entrySettingsMarkFragment(null, { kind: "image" }), "", "settingsRaw 为 null ⇒ 空串");
		eq(entrySettingsMarkFragment(undefined, { kind: "image" }), "", "undefined ⇒ 空串");
		eq(entrySettingsMarkFragment({ perWorkflow: false, mp: 2 }, { kind: "image" }), "", "没勾选 perWorkflow ⇒ 空串（即便存了 mp）");
		eq(entrySettingsMarkFragment({ perWorkflow: true }, { kind: "image" }), "", "勾选但没钉任何值 ⇒ 空串（跟随全局）");
		eq(entrySettingsMarkFragment({ perWorkflow: true, mp: 2 }, { kind: "image" }), " [mp=2]", "只钉 mp ⇒ 只出 mp");
		eq(entrySettingsMarkFragment({ perWorkflow: true, count: 4 }, { kind: "edit" }), " [count=4]", "只钉 count ⇒ 只出 count");
		/* tts 那一格在 t16 之后连 mp 都不出：lib/settings.js kindTakesEntryMp 把 tts 与 outpaint 一起判为
		   「该 kind 没有百万像素口径」，片段随之降级为空串（比 t14 时期更严：那时有 mp 就喊 mp）。这一路本来
		   不可达 —— store 层根本不收 tts 的 settings —— 留作第二道防线，只许更保守、不许更松。 */
		eq(entrySettingsMarkFragment({ perWorkflow: true, mp: 2, count: 4 }, { kind: "tts" }), "", "tts kind 既不出 count 也不出 mp（t16 的 kindTakesEntryMp；第二道防线收紧了，不是放松）");
		eq(entrySettingsMarkFragment({ perWorkflow: true, mp: 2 }, { kind: "tts" }), "", "tts 只钉 mp：整段不出（该 kind 没有像素尺寸这回事）");
		eq(entrySettingsMarkFragment({ perWorkflow: true, mp: 2, count: 4 }, { kind: "video" }), " [mp=2]", "video kind 不显示 count（同上）");
		/* 只有一个生成处：目录段与 comfy_inspect 都调它，别处再拼一份字符串就是漂移。 */
		eq((indexSrc.match(/entrySettingsMarkFragment\(/g) ?? []).length, 3, "entrySettingsMarkFragment( 在 index.js 只出现 3 次：定义 + 目录段包装 + comfy_inspect 渲染行（没有第二处拼装）");
		eq(indexSrc.split(' [${parts.join(" ")}]').length - 1, 1, "片段字符串只拼一次（字面包含，自证不存在第二处生成）");
		includes(indexSrc, '${row.rewriteBypass ? REWRITE_BYPASS_MARK : ""}${entrySettingsMarkFragment(row.settingsRaw ?? null, row)}', "comfy_inspect 的条目行在 [two-pass] 之后、[含改写链，运行时旁路]（t30）与 [mp=…]（t7）、tags= 之前插片段（0.9.8 之后 [基于主图尺寸] 段整段不在，其余顺序与目录段一致）");
		includes(indexSrc, "return entrySettingsMarkFragment(catalogFacts(store, meta).settingsRaw, meta);", "目录段也走同一个生成器，且读的是缓存里的 settingsRaw（预算阶梯命中缓存时不多读图）");
		eq((indexSrc.match(/kindTakesEntryCount\(meta\.kind\)/g) ?? []).length, 1, "kind 门也只有一处（t7 的钉仍然成立）");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

console.log(`verify-preview-output: ${checks} checks passed`);
