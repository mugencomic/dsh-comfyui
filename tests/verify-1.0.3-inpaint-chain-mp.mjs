/* verify-1.0.3-inpaint-chain-mp.mjs — 1.0.3 需求②：运行期 inpaint-chain-scale 步把 mp 换算成链缩放目标。
 *
 * 契约来源：docs/1.0.3-recon.md §2。要点：
 *   · 新 prepare 步 inpaint-chain-scale（kind=inpaint）：mp 四级取值（显式 params.mp → 条目 settings.mp →
 *     全局 inpaintMp → 缺省 1），显式越窗（0.5–4）THROW。
 *   · Layerstyle：scale_to_length=round(mp*1000) 且同时写 scale_to_side="total_pixel(kilo pixel)"，round_to_multiple 保持。
 *   · Goohai：long=clamp(round_div(sqrt(mp*1e6*(W/H))), 最小尺寸, 4096)，按主图宽高比折算（近似，非 bbox）；
 *     最大尺寸 是 LINK 指向 GoohaiUniversalSlider ⇒ 写滑杆 值 + ghs_dom 同步；是字面数 ⇒ 直接写 最大尺寸。
 *   · 无链 / 无落点 / 被绑定占用 / 读不到主图尺寸 ⇒ 不写、诚实 skippedReason，绝不静默改图。
 *   · 无需 LLM 介入：这一步与提示词改写互不依赖，带不带 prompt 都照写。
 *
 * 全程离线：写盘只进 os.tmpdir() 的 mkdtemp；不连 ComfyUI；dev/ 夹具只读。
 * 跑法：node tests/verify-1.0.3-inpaint-chain-mp.mjs → 末行 ALL PASS。 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSettingsStore } from "../lib/settings.js";
import { RUN_PREPARE_STEPS, runSteps, setSettingsStore } from "../lib/runtime.js";

const QUIET = { warn() {}, log() {}, error() {} };
let checks = 0;
let failed = 0;
const ok = (cond, what) => {
	checks += 1;
	if (cond !== true) {
		failed += 1;
		console.error(`FAIL: ${what}`);
	}
};
const eq = (actual, expected, what) => ok(Object.is(actual, expected), `${what} —— 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const has = (haystack, needle, what) => ok(String(haystack).includes(needle), `${what} —— 文案缺 ${JSON.stringify(needle)}，实得 ${JSON.stringify(String(haystack))}`);

const ROOT = join(import.meta.dirname, "..");
const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
const clone = (value) => structuredClone(value);
const GOOHAI = readJson("dev/workflows/inpaint/qwen21-inpaint-goohai.json");
const LAYERSTYLE = readJson("dev/workflows/inpaint/qwen21-inpaint-layerstyle.json");

const tmpRoot = mkdtempSync(join(tmpdir(), "dsh-103-chain-mp-"));
const settingsDir = join(tmpRoot, "settings");
mkdirSync(settingsDir, { recursive: true });
writeFileSync(join(settingsDir, "settings.json"), "{}");
const settings = createSettingsStore(settingsDir, { log: QUIET });
setSettingsStore(settings);

/** 造一枚最小 PNG（readImageDims 只读签名 + IHDR 的宽高），给 Goohai 长边折算提供主图宽高比。 */
function makePng(width, height, name) {
	const buf = Buffer.alloc(33);
	buf.write("\x89PNG\r\n\x1a\n", 0, "latin1");
	buf.writeUInt32BE(13, 8); // IHDR length
	buf.write("IHDR", 12, "latin1");
	buf.writeUInt32BE(width, 16);
	buf.writeUInt32BE(height, 20);
	buf[24] = 8; // bit depth
	buf[25] = 2; // color type RGB
	const path = join(tmpRoot, name);
	writeFileSync(path, buf);
	return path;
}
const IMG_SQUARE = makePng(1024, 1024, "square.png"); // 1:1
const IMG_3_2 = makePng(1536, 1024, "wide.png"); // 3:2

const step = (id) => {
	const found = RUN_PREPARE_STEPS.find((candidate) => candidate.id === id);
	ok(found !== undefined, `RUN_PREPARE_STEPS 里有 id="${id}"`);
	return found;
};
const chainScale = step("inpaint-chain-scale");

/** 跑这一步：entry 带 kind/settings/bindings/json，params 带 mp/image_path，config 带全局 inpaintMp。 */
async function runScale(graph, { mp, entryMp, globalMp, imagePath, bindings = [], kind = "inpaint" } = {}) {
	const entry = {
		kind,
		name: "fx-inpaint",
		json: JSON.stringify(graph),
		settings: entryMp === undefined ? null : { perWorkflow: true, mp: entryMp },
		bindings,
	};
	const params = {};
	if (mp !== undefined) params.mp = mp;
	if (imagePath !== undefined) params.image_path = imagePath;
	const state = { kind, config: globalMp === undefined ? {} : { inpaintMp: globalMp }, entry, params, sessionCwd: tmpRoot, graph: clone(graph), baseParams: {} };
	await runSteps([chainScale], state);
	return state;
}
const writtenInputs = (state) => (state.inpaintChainScale?.written ?? []).map((w) => `${w.node}.${w.input}`);

/* ---------------------------------------------------------------- §1 Layerstyle 换算 */
console.log("--- §1 Layerstyle：scale_to_length=round(mp*1000) + scale_to_side ---");
{
	// 显式 mp=1.5 ⇒ 1500
	const s = await runScale(LAYERSTYLE, { mp: 1.5 });
	eq(s.inpaintChainScale?.variant, "layerstyle", "认出 layerstyle 链");
	eq(s.inpaintChainScale?.mp, 1.5, "mp=1.5（显式）");
	eq(s.graph["8"].inputs.scale_to_length, 1500, "scale_to_length=round(1.5*1000)=1500");
	eq(s.graph["8"].inputs.scale_to_side, "total_pixel(kilo pixel)", "scale_to_side 写成 total_pixel(kilo pixel)");
	eq(s.graph["8"].inputs.round_to_multiple, "32", "round_to_multiple 保持 32 不动");
	eq(s.inpaintChainScale?.skippedReason, null, "写成功 ⇒ skippedReason:null");
	ok(writtenInputs(s).includes("8.scale_to_length"), "written 点名 scale_to_length");
	ok(writtenInputs(s).includes("8.scale_to_side"), "written 点名 scale_to_side");
	has(s.inpaintChainScale?.notes?.[0] ?? "", "1500", "回执 note 含采样目标 1500");

	// 显式 mp=2 ⇒ 2000
	const s2 = await runScale(LAYERSTYLE, { mp: 2 });
	eq(s2.graph["8"].inputs.scale_to_length, 2000, "mp=2 ⇒ scale_to_length=2000");

	// 条目级 mp=2.5 压过全局 3
	const s3 = await runScale(LAYERSTYLE, { entryMp: 2.5, globalMp: 3 });
	eq(s3.inpaintChainScale?.mp, 2.5, "条目档 mp=2.5 压过全局 3");
	eq(s3.graph["8"].inputs.scale_to_length, 2500, "条目档 ⇒ scale_to_length=2500");

	// 全局 inpaintMp=3（无条目档、无显式）
	const s4 = await runScale(LAYERSTYLE, { globalMp: 3 });
	eq(s4.inpaintChainScale?.mp, 3, "全局档 mp=3");
	eq(s4.graph["8"].inputs.scale_to_length, 3000, "全局档 ⇒ scale_to_length=3000");

	// 缺省 1（无任何档）
	const s5 = await runScale(LAYERSTYLE, {});
	eq(s5.inpaintChainScale?.mp, 1, "无任何档 ⇒ 缺省 1");
	eq(s5.graph["8"].inputs.scale_to_length, 1000, "缺省 ⇒ scale_to_length=1000");
}

/* ---------------------------------------------------------------- §2 Goohai 换算（LINK→滑杆 / 字面） */
console.log("--- §2 Goohai：长边折算 + LINK→滑杆 / 字面写点 ---");
{
	// dev 图 #207.最大尺寸 是 LINK[#288,0]，#288 是 GoohaiUniversalSlider ⇒ 写滑杆 值 + ghs_dom
	// mp=1, 主图 1024×1024（1:1）：rawLong=sqrt(1e6)=1000 ⇒ round(1000/32)*32=992
	const s = await runScale(GOOHAI, { mp: 1, imagePath: IMG_SQUARE });
	eq(s.inpaintChainScale?.variant, "goohai", "认出 goohai 链");
	eq(s.inpaintChainScale?.mp, 1, "mp=1");
	eq(s.graph["288"].inputs["值"], 992, "LINK→滑杆：值=992（sqrt(1e6)=1000 整除 32 ⇒ 992）");
	eq(s.graph["288"].inputs.ghs_dom, "992", "ghs_dom 同步成同一数字字符串");
	eq(s.inpaintChainScale?.skippedReason, null, "写成功 ⇒ skippedReason:null");
	ok(writtenInputs(s).includes("288.值"), "written 点名滑杆 值");
	ok(writtenInputs(s).includes("288.ghs_dom"), "written 点名 ghs_dom");
	has(s.inpaintChainScale?.notes?.[0] ?? "", "992", "回执 note 含采样长边 992");
	has(s.inpaintChainScale?.notes?.[0] ?? "", "1024:1024", "回执 note 写明按主图宽高比折算");

	// mp=2, 主图 1536×1024（3:2）：rawLong=sqrt(2e6*1.5)=1732.05 ⇒ round(/32)*32=1728
	const s2 = await runScale(GOOHAI, { mp: 2, imagePath: IMG_3_2 });
	eq(s2.graph["288"].inputs["值"], 1728, "3:2 主图 mp=2 ⇒ 长边 1728");
	eq(s2.graph["288"].inputs.ghs_dom, "1728", "ghs_dom=1728");

	// 字面写点：把 #207.最大尺寸 改成字面数（脱离滑杆）⇒ 直接写 最大尺寸
	const literal = clone(GOOHAI);
	literal["207"].inputs["最大尺寸"] = 2048;
	const s3 = await runScale(literal, { mp: 1.5, imagePath: IMG_3_2 });
	// rawLong=sqrt(1.5e6*1.5)=1500 ⇒ round(1500/32)*32=1504
	eq(s3.graph["207"].inputs["最大尺寸"], 1504, "字面写点：最大尺寸=1504");
	eq(s3.inpaintChainScale?.skippedReason, null, "字面写成功");
	ok(writtenInputs(s3).includes("207.最大尺寸"), "written 点名 最大尺寸");
	eq(s3.graph["288"].inputs["值"], 2048, "字面写点不动滑杆（滑杆仍是原值 2048）");
}

/* ---------------------------------------------------------------- §3 诚实跳过（无链 / 无落点 / 绑定占用 / 无尺寸） */
console.log("--- §3 诚实跳过：不写、点名原因 ---");
{
	// 非链 inpaint 图 ⇒ no-chain
	const plain = { "1": { class_type: "LoadImage", inputs: { image: "a.png" } }, "2": { class_type: "KSampler", inputs: { seed: 0 } }, "3": { class_type: "SaveImage", inputs: { images: ["2", 0] } } };
	const s = await runScale(plain, { mp: 2 });
	eq(s.inpaintChainScale?.skippedReason, "no-chain", "非链图 ⇒ skippedReason=no-chain");
	eq(s.inpaintChainScale?.written?.length, 0, "非链图不写");
	eq(s.inpaintChainScale?.mp, null, "非链图 mp:null");

	// Goohai 读不到主图尺寸（无 image_path）⇒ no-source-dims
	const s2 = await runScale(GOOHAI, { mp: 1 });
	eq(s2.inpaintChainScale?.skippedReason, "no-source-dims", "Goohai 无主图尺寸 ⇒ no-source-dims");
	eq(s2.inpaintChainScale?.written?.length, 0, "无尺寸不写");
	eq(s2.graph["288"].inputs["值"], 2048, "无尺寸 ⇒ 滑杆原值不动");

	// Layerstyle 的 scale_to_length 被条目绑定占用 ⇒ bound-input
	const s3 = await runScale(LAYERSTYLE, { mp: 2, bindings: [{ node: "8", input: "scale_to_length", ph: "megapixel" }] });
	eq(s3.inpaintChainScale?.skippedReason, "bound-input", "scale_to_length 被绑定占用 ⇒ bound-input");
	eq(s3.inpaintChainScale?.written?.length, 0, "被绑定占用不写");
	eq(s3.graph["8"].inputs.scale_to_length, 1500, "被绑定占用 ⇒ 原值不动");

	// Goohai 最大尺寸 被绑定占用 ⇒ bound-input
	const s4 = await runScale(GOOHAI, { mp: 1, imagePath: IMG_SQUARE, bindings: [{ node: "207", input: "最大尺寸", ph: "megapixel" }] });
	eq(s4.inpaintChainScale?.skippedReason, "bound-input", "Goohai 最大尺寸 被绑定占用 ⇒ bound-input");
	eq(s4.inpaintChainScale?.written?.length, 0, "被绑定占用不写");
}

/* ---------------------------------------------------------------- §4 显式越窗 THROW */
console.log("--- §4 显式 mp 越窗（0.5–4）⇒ THROW ---");
{
	let threwHigh = false;
	try {
		await runScale(LAYERSTYLE, { mp: 5 });
	} catch (error) {
		threwHigh = true;
		has(error.message, "mp", "越窗错误文案含 mp");
		has(error.message, "0.5", "越窗错误文案含下限 0.5");
	}
	ok(threwHigh, "mp=5 越上限 ⇒ THROW");

	let threwLow = false;
	try {
		await runScale(LAYERSTYLE, { mp: 0.1 });
	} catch {
		threwLow = true;
	}
	ok(threwLow, "mp=0.1 越下限 ⇒ THROW");

	let threwNaN = false;
	try {
		await runScale(LAYERSTYLE, { mp: "abc" });
	} catch {
		threwNaN = true;
	}
	ok(threwNaN, "mp 非数 ⇒ THROW");

	// 边界值 0.5 与 4 合法（不抛）
	const lo = await runScale(LAYERSTYLE, { mp: 0.5 });
	eq(lo.graph["8"].inputs.scale_to_length, 500, "mp=0.5 合法 ⇒ 500");
	const hi = await runScale(LAYERSTYLE, { mp: 4 });
	eq(hi.graph["8"].inputs.scale_to_length, 4000, "mp=4 合法 ⇒ 4000");

	/* R2b-1（t14 补钉，队长裁定：只钉行为、不改源码；夹窗留给 t16 备注为已知 low）：
	   lib/runtime.js:4907-4915 —— 显式 params.mp 走 MP_MIN/MP_MAX（0.5–4）校验并 THROW；
	   【条目档】那一支是 effectiveEntrySettings(...)?.mp ?? 全局，没有任何再夹一遍的窗口 ⇒
	   条目 mp=9（条目尺 ENTRY_MP_MAX=16 允许、normalizeEntrySettings 也放行）会原样落进这一步：
	   scale_to_length = round(9*1000) = 9000，且 notes 里没有任何「已夹到上限」的提示。
	   这一枚钉的是【现势行为】（钉住它，免得日后悄悄变了而没人知道），不是给这个行为背书：
	   要不要在条目档也夹窗属于源码改动，超出 t14 范围 ⇒ 由 t16 终验备注为已知 low。 */
	const wide = await runScale(LAYERSTYLE, { entryMp: 9 });
	eq(wide.inpaintChainScale?.mp, 9, "R2b-1：条目档 mp=9 原样生效（这一支不再夹 MP_MAX=4）");
	eq(wide.graph["8"].inputs.scale_to_length, 9000, "R2b-1：条目 mp=9 ⇒ scale_to_length=9000（没有夹到 4000）");
	ok((wide.inpaintChainScale?.notes ?? []).every((n) => !/夹|上限|clamp/i.test(n)), "R2b-1：回执里没有任何夹窗提示 ⇒ 越窗只在显式 params.mp 那一支校验，条目档不声不响（已知 low，见 HANDOFF/t16）");
	// 对照：同一枚 9 走【显式】params.mp 仍然被挡下（两半行为不同，钉清楚别让读者混为一谈）。
	let explicitNineThrew = false;
	try {
		await runScale(LAYERSTYLE, { mp: 9 });
	} catch {
		explicitNineThrew = true;
	}
	ok(explicitNineThrew, "对照：显式 mp=9 仍 THROW（0.5–4 那把尺只管调用侧，条目档不共用它）");
}

/* ---------------------------------------------------------------- §5 无需 LLM：带不带 prompt 都照写，提示词节点不动 */
console.log("--- §5 无需 LLM 介入：与提示词改写互不依赖 ---");
{
	const before = clone(LAYERSTYLE);
	const s = await runScale(LAYERSTYLE, { mp: 2 });
	eq(s.graph["8"].inputs.scale_to_length, 2000, "没有 prompt 参数也照写缩放目标");
	// 提示词源节点（dshic_l_prompt / 17）一个字节没动
	const promptIds = Object.keys(before).filter((id) => before[id].class_type === "PrimitiveStringMultiline");
	for (const id of promptIds) {
		eq(JSON.stringify(s.graph[id]), JSON.stringify(before[id]), `提示词节点 #${id} 未被这一步改动`);
	}
	eq(s.inpaintChainScale?.written?.length, 2, "只写缩放两输入，不碰提示词");
}

rmSync(tmpRoot, { recursive: true, force: true });
if (failed > 0) {
	console.error(`\n${failed} / ${checks} assertions FAILED`);
	process.exit(1);
}
console.log(`\nALL PASS (${checks} assertions)`);
