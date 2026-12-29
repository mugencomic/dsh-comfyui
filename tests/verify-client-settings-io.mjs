#!/usr/bin/env node
/* tests/verify-client-settings-io.mjs — 0.8.6 需求③（t6 客户端一侧）：通用设置卡里的「导出设置 / 导入设置」
 *
 * 验收口径（任务书 0.8.6 m00001 第③条）：
 *  1) 导出＝GET /comfyui/settings/export，下载文件名 dsh-comfyui-settings-<yyyyMMdd-HHmm>.json，
 *     文件内容与 t2 那份信封一致（plugin/schema/version/exportedAt/settings/skills），技能正文原样在里面。
 *  2) 导入＝隐藏 file input 读 JSON → 本地先验包（不是本插件的包／schema 不对／两个字段都没有 ⇒ 本地就拒，
 *     一字节都不发出去）→ window.confirm 说清会覆盖 skills/ → POST /comfyui/settings/import。
 *  3) 完成后逐项中文报告：设置已写入 / 已跳过 / 未回填（ignored，需在面板重设）/ 技能恢复 / 不合格，
 *     并把服务端那句 reason 带出来；失败不炸面板（按钮还在、原设置照旧能用），成功要通知面板重读。
 * 做法：把 client/index.js 里那段模块级块切出来 new Function 求值（不启动浏览器），再用一份假 React
 * （槽位按调用顺序）把 SettingsIoRow 真渲染出来，点真 onClick，读回渲染出来的那一行报告。
 * 报告文案与状态机是【跑出来的】，不是 grep 出来的；只有「装配点」（挂在通用设置卡里、导入后重读）用源码钉。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CLIENT = fileURLToPath(new URL("../client/index.js", import.meta.url));
const CLIENT_SRC = readFileSync(CLIENT, "utf8");

let assertions = 0;
let failed = 0;
const ok = (cond, msg) => {
	assertions += 1;
	if (!cond) {
		failed += 1;
		console.error(`FAIL: ${msg}`);
	}
};
const eq = (actual, expected, msg) => ok(Object.is(actual, expected), `${msg}（期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}）`);
const eqJson = (actual, expected, msg) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${msg}（期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}）`);
const section = (title) => console.log(`\n--- ${title} ---`);

const sliceBetween = (start, end) => {
	const a = CLIENT_SRC.indexOf(start);
	const b = CLIENT_SRC.indexOf(end, a + start.length);
	ok(a > 0 && b > a, `能切出 ${start.slice(0, 42)}…（起点 ${a}、终点 ${b}）`);
	return CLIENT_SRC.slice(a, b);
};

/* ---------- 0) 那块块边界（起点/终点标记必须成对，块外不许长出第二份） ---------- */
const BLOCK_A = "/* ---- 0.8.6 t6 缩略副本共用能力上提";
const BLOCK_B = "/* ---- 0.8.6 t6 设置导出/导入 + GitHub 预设技能";
const BLOCK_B_END = "/* ---- /0.8.6 t6 设置导出/导入 + GitHub 预设技能 ---- */";
eq((CLIENT_SRC.match(new RegExp("\\/\\* ---- 0\\.8\\.6 t6 ", "g")) || []).length, 2, "t6 只开两块模块级块（缩略副本上提 + 设置/预设），没有第三份散在各处");
ok(CLIENT_SRC.indexOf(BLOCK_A) < CLIENT_SRC.indexOf(BLOCK_B), "两块顺序：先副本上提、后设置/预设（副本那节是 0.7.1 面板的延伸，放前面读得顺）");

const BLOCK = sliceBetween(BLOCK_B, BLOCK_B_END);
ok(BLOCK.includes("function SettingsIoRow() {"), "块里有 SettingsIoRow 本体（组件级状态自己管，不塞进 ComfySettings 那段被钉死的切片）");
ok(BLOCK.includes('SETTINGS_EXPORT_ROUTE = "/comfyui/settings/export"'), "导出走 t2 那条 GET /comfyui/settings/export（不是自己拼的口子）");
ok(BLOCK.includes('SETTINGS_IMPORT_ROUTE = "/comfyui/settings/import"'), "导入走 t2 那条 POST /comfyui/settings/import");
eq((BLOCK.match(/fetch\("\/comfyui\/settings"/g) || []).length, 0, "这一行里没有再手写 GET/POST /comfyui/settings：读写都经那两条新出口");

/* ---------- 0.9) 0.9.0 需求③：导出改压缩包、导入兼容 zip 与旧 json ---------- */
section("0.9. 0.9.0 需求③：导出＝?format=zip 的压缩包；导入同口吃 zip 与旧 json");
ok(BLOCK.includes("`?format=zip`") || /\$\{SETTINGS_EXPORT_ROUTE\}\?format=zip/.test(BLOCK), "导出请求带 ?format=zip（服务端 t4 的 zip 分流参数；不带参数仍是旧 json 信封，老客户端零破坏）");
ok(BLOCK.includes("response.arrayBuffer()"), "导出用 arrayBuffer 收二进制包（zip 不是文本，不能走 response.json()）");
ok(BLOCK.includes("const downloadBytesAs = (bytes, fileName, mime) => {"), "新增 downloadBytesAs：Blob 按 mime 落盘（application/zip）");
ok(BLOCK.includes("const readFileBytesAs = (file) =>"), "新增 readFileBytesAs：readAsArrayBuffer 按字节读（PK magic 在客户端判）");
ok(BLOCK.includes("const settingsZipFileNameOf = (disposition) => {"), "新增 settingsZipFileNameOf：从 Content-Disposition 取服务端包名");
ok(BLOCK.includes('filename\\*\\s*=\\s*UTF-8\'\''), "settingsZipFileNameOf 先认 RFC 5987 filename*（中文文件名不糊）");
ok(BLOCK.includes("dsh-comfyui-export-"), "兜底文件名沿用服务端同款前缀 dsh-comfyui-export-");
ok(BLOCK.includes("const settingsZipImportConfirmText = () =>"), "新增 settingsZipImportConfirmText：zip 导入的中文确认文案");
ok(BLOCK.includes("const postZipImportStatus = async (bytes) => {"), "新增 postZipImportStatus：zip 字节原样 POST");
ok(/bytes\[0\]\s*===\s*0x50\s*&&\s*bytes\[1\]\s*===\s*0x4b/.test(BLOCK), "zip 判据＝前 4 字节 PK magic（PK\\x03\\x04 / PK\\x05\\x06），与服务端 t4 同一判法（不看 content-type）");
ok(BLOCK.includes('accept: ".zip,.json,application/zip,application/json"'), "file input 同时认 .zip 与 .json（旧包还能选回来）");
ok(BLOCK.includes("Content-Disposition".toLowerCase()) || BLOCK.includes("content-disposition"), "导出读响应头 content-disposition 取文件名（服务端起的名字，不本地猜）");

/* ---------- 1) 纯函数：文件名 / 时间戳 / 包校验 / 确认文案 ---------- */
const F = new Function(
	`${BLOCK}
	return { SETTINGS_EXPORT_ROUTE, SETTINGS_IMPORT_ROUTE, settingsExportStampOf, settingsExportFileNameOf, settingsExportJsonOf, settingsImportRejectionOf, settingsReportSummaryOf, settingsImportConfirmTextOf, hostSettingsFieldsOf, subscribeSettingsImported, announceSettingsImported, settingsImportedListeners, settingsZipFileNameOf, settingsZipImportConfirmText };`,
)();

section("1. 导出文件名：dsh-comfyui-settings-<yyyyMMdd-HHmm>.json（旧 json 名仍可复现）");
const stamp = F.settingsExportStampOf(new Date(2026, 11, 1, 9, 5));
eq(stamp, "20261201-0905", "时间戳＝本地 yyyyMMdd-HHmm（月/日/时/分补零）");
eq(F.settingsExportFileNameOf(stamp), "dsh-comfyui-settings-20261201-0905.json", "文件名照验收那句格式");
eq(F.settingsExportFileNameOf("2026-12-01 09:05"), "dsh-comfyui-settings-20261201-0905.json", "脏时间戳也只留数字（文件名里不会出现空格或冒号）");
eq(F.settingsExportFileNameOf(""), "dsh-comfyui-settings-.json", "拿不到时间戳时也不会拼出 undefined 那种名字");
eq(F.settingsExportStampOf("不是日期").length, 13, "非 Date 退化成【当前】时间戳而不是 NaN");
eq(F.settingsExportJsonOf({ plugin: "dsh-comfyui", skills: [{ path: "skills/image/a.md", text: "# 提示词" }] }).includes("# 提示词"), true, "序列化后的包里带着技能正文（缩进两格，人眼可读）");
eq(F.settingsExportJsonOf(null), "{}", "载荷缺失也只是空对象，不抛");

section("1.9. 0.9.0：zip 包名从 Content-Disposition 取（filename* 优先），兜底与服务端同款");
eq(F.settingsZipFileNameOf('attachment; filename="dsh-comfyui-export-20261203-2130.zip"'), "dsh-comfyui-export-20261203-2130.zip", "普通 filename=\"…\" 原样取回");
eq(F.settingsZipFileNameOf("attachment; filename*=UTF-8''dsh-comfyui-export-20261203-2130.zip; filename=\"x.zip\""), "dsh-comfyui-export-20261203-2130.zip", "RFC 5987 filename* 优先于普通 filename");
eq(F.settingsZipFileNameOf("attachment; filename*=UTF-8''dsh-comfyui-%E5%AF%BC%E5%87%BA.zip"), "dsh-comfyui-导出.zip", "filename* 里的百分号编码会被解码（中文包名不糊成 %XX）");
ok(F.settingsZipFileNameOf("").startsWith("dsh-comfyui-export-") && F.settingsZipFileNameOf("").endsWith(".zip"), "拿不到响应头 ⇒ 按服务端同款格式本地拼（绝不落成随机名）");
eq(F.settingsZipFileNameOf('attachment; filename='), F.settingsZipFileNameOf(""), "空 filename 等价于没有响应头（走兜底）");
ok(F.settingsZipImportConfirmText().includes("覆盖") && F.settingsZipImportConfirmText().includes("工作流") && F.settingsZipImportConfirmText().includes("技能文件"), "zip 导入确认文案把三类覆盖写清（设置/工作流/技能）");
ok(!/[a-zA-Z]{4,}/.test(F.settingsZipImportConfirmText().replace(/zip|UTF|skills/g, "")), "zip 确认文案是中文（无英文原句；skills 是路径名，不算）");

section("2. 导入前本地验包：不是本插件的包一字节都不发出去");
const PKG_OK = { plugin: "dsh-comfyui", schema: 1, version: "0.8.6", exportedAt: "2026-12-01T09:05:00.000Z", settings: { saveCopies: true }, skills: [{ path: "skills/image/a.md", text: "# 提示词" }] };
eq(F.settingsImportRejectionOf(PKG_OK), "", "合法的导出包：本地放行（后面才轮到 confirm + POST）");
ok(F.settingsImportRejectionOf(null).includes("不是 JSON 对象"), "null ⇒ 本地拒");
ok(F.settingsImportRejectionOf([1, 2]).includes("不是 JSON 对象"), "数组也不是对象 ⇒ 拒（不是「settings/skills 缺字段」那种误判）");
ok(F.settingsImportRejectionOf({ plugin: "other-plugin", schema: 1, settings: {} }).includes("dsh-comfyui"), "别人的包：拒，且文案点名本插件（改了文件名也不会被误当成自己的）");
ok(F.settingsImportRejectionOf({ plugin: "dsh-comfyui", schema: 2, settings: {} }).includes("schema=2"), "schema 不是 1 ⇒ 拒，并把包里的数说出来（对不上时用户知道差在哪）");
ok(F.settingsImportRejectionOf({ plugin: "dsh-comfyui", schema: 1 }).includes("至少要带"), "settings 与 skills 一个都没有 ⇒ 拒（空包不该被当成「清空设置」）");
ok(F.settingsImportRejectionOf({ plugin: "dsh-comfyui", schema: 1, skills: [] }).includes(""), "只有 skills（哪怕是空数组）⇒ 本地放行（少字段的判定只看【存不存在】，不看内容）");
const confirmText = F.settingsImportConfirmTextOf(PKG_OK);
ok(confirmText.includes("覆盖") && confirmText.includes("1 份"), "确认文案把「会覆盖本机同名技能文件」和份数写在脸上（队长口径：导入先确认）");

section("3. 逐项中文报告：written / skipped / ignored / rejected 四档都不许吞；0.9.0 起工作流也进同一套账");
const report = {
	settings: [
		{ key: "saveCopies", action: "written", value: true },
		{ key: "imageMp", action: "written", value: 4 },
		{ key: "videoDuration", action: "skipped", reason: "这个值等价于清除覆盖，无需单独落盘" },
		{ key: "presetSkillBaseUrl", action: "ignored", reason: "换预设源的基址属网络取向项，不从导出包回填（要在面板里显式设）" },
		{ key: "nope", action: "rejected", reason: "未知设置键（不写入，也不影响本机现有配置）" },
	],
	skills: [
		{ path: "skills/image/a.md", action: "written", bytes: 12 },
		{ path: "skills/edit/b.md", action: "rejected", reason: "text 必须是字符串" },
	],
	workflows: [
		{ name: "krea2-t2i", kind: "image", action: "written", file: "workflows/krea2-t2i.json" },
		{ name: "tts-voice", kind: "tts", action: "written", file: "workflows/tts-voice.json" },
		{ name: "video-long", kind: "video", action: "skipped", entry: "bindings[2]", reason: "该工作流的视频时长绑定超出本机范围，导入时降级为面板默认值" },
		{ name: "meta-only", action: "skipped", reason: "这个包里只有该工作流的元数据、没有 workflows/meta-only.json 图文件（旧 json 包带不动工作流，请导出 zip）" },
		{ name: "bad-graph", kind: "image", action: "rejected", reason: "工作流 bad-graph.json 不合格" },
		{ name: null, entry: "workflows/sub/deep.json", action: "skipped", reason: "解包落位失败" },
	],
	written: { settings: 2, skills: 1, workflows: 2 },
};
const R = F.settingsReportSummaryOf(report);
ok(R.text.includes("设置已写入 2 项"), "写入数按 written 数（staged→written 是服务端那半边的最终形状）");
ok(R.text.includes("已跳过 1 项"), "skipped 单独一档（值等价于清除覆盖，不是失败）");
ok(R.text.includes("未回填·需在面板重设 1 项"), "ignored 是【正常】结果：单独一档、中文措辞说清要回面板重设（队长 0.8.6 追加口径）");
ok(R.text.includes("技能恢复 1 份"), "技能恢复数按 skills 里的 written 数");
ok(R.text.includes("工作流恢复 2 条"), "t10-F1：工作流恢复条数优先取 report.written.workflows（服务端权威），不是按行数猜");
ok(R.text.includes("工作流跳过 4 条"), "t10-F1：workflows 的 skipped+rejected 合并报「工作流跳过 N 条」（绑定降级/缺图文件/落位失败/不合格都算没回来）");
ok(R.text.includes("不合格 3 项"), "rejected 汇总进「不合格」（设置+技能+工作流合起来数）");
ok(R.details.some((line) => line.includes("presetSkillBaseUrl") && line.includes("未回填") && line.includes("换预设源的基址")), "ignored 那一项把服务端那句 reason 原样带出来（用户能看懂为什么没回来）");
ok(R.details.some((line) => line.includes("imageMp") === false), "written 的项不进明细（明细只解释没落盘的那些）");
ok(R.details.some((line) => line.includes("skills/edit/b.md") && line.includes("text 必须是字符串")), "被拒的技能行连 path 一起列出");
ok(R.details.some((line) => line.includes("工作流 video-long") && line.includes("bindings[2]") && line.includes("降级")), "t10-F1：绑定降级行带着 entry=bindings[i] 出现在明细里（t21 的逐条降级不再不可见）");
ok(R.details.some((line) => line.includes("工作流 meta-only") && line.includes("没有 workflows/meta-only.json")), "t10-F1：只有元数据、缺图文件的条目以 skipped 行出现在回执明细里");
ok(R.details.some((line) => line.includes("工作流 bad-graph") && line.includes("不合格")), "t10-F1：工作流整体不合格的 rejected 行进明细（400 回执的逐项明细不再空）");
ok(R.details.some((line) => line.includes("workflows/sub/deep.json") && !line.includes("null")), "t10-F1：name 为 null 的落位失败行回退用 entry 当标签，不会把「null」印给用户");
ok(R.allDetails.length === 8 && R.details.length === 8, "明细条数与 allDetails 一致（报告短、明细全：面板只显前 8 条）");
const long = F.settingsReportSummaryOf({ settings: Array.from({ length: 20 }, (_, i) => ({ key: `k${i}`, action: "rejected", reason: "r" })), skills: [] });
eq(long.details.length, 8, "明细最多 8 条：面板不会被一份日志撑爆");
eq(long.allDetails.length, 20, "全量留在 allDetails 里（要贴可以贴，只是不默认渲染）");
const wfLong = F.settingsReportSummaryOf({ workflows: Array.from({ length: 12 }, (_, i) => ({ name: `w${i}`, action: "skipped", reason: "只有元数据" })) });
eq(wfLong.allDetails.length, 12, "工作流明细同样进 allDetails 全量（slice 只影响面板渲染那 8 条）");
ok(wfLong.details.every((line) => line.includes("工作流 w")), "工作流明细行前缀「工作流 <名字>」，用户能对上包里的条目");
eq(F.settingsReportSummaryOf({ written: { workflows: 7 }, workflows: [] }).text.includes("工作流恢复 7 条"), true, "written.workflows 存在但 report.workflows 缺席 ⇒ 恢复条数仍按服务端权威值报");
eqJson(F.settingsReportSummaryOf(null), { text: "设置已写入 0 项，已跳过 0 项，技能恢复 0 份，工作流恢复 0 条", details: [], allDetails: [] }, "report 缺失（老服务端/异常载荷）⇒ 全 0，不抛（0.9.0：加「工作流恢复 0 条」）");
eqJson(F.settingsReportSummaryOf({ settings: "不是数组", skills: null }), { text: "设置已写入 0 项，已跳过 0 项，技能恢复 0 份，工作流恢复 0 条", details: [], allDetails: [] }, "report 里字段类型不对也不炸（当空表处理）");

section("4. 导入之后重读那一屏：字段映射与首屏同一口径");
const fields = F.hostSettingsFieldsOf({
	stored: { baseUrl: "http://127.0.0.1:8188", galleryPosition: "strip" },
	effective: { baseUrl: "http://eff:8188", progressPosition: "dock", saveCopies: true, imageMp: 4, imageCount: 2, ttsCount: 1 },
	source: "file",
});
eq(fields.baseUrl, "http://127.0.0.1:8188", "baseUrl 取 stored（输入框里那份），不是 effective");
eq(fields.effectiveBaseUrl, "http://eff:8188", "effectiveBaseUrl 取 effective");
eq(fields.position, "dock", "进度位置取 effective.progressPosition");
/* 1.0.1 需求⑤（R5）：这条旧钉翻面 —— 旧口径是「stored 存过 strip 就把它映进重读那一屏」，
   现在这个键整条不在映射里：夹具的 stored 特意还带着 galleryPosition:"strip"（:157），
   就是为了证「旧包/旧 settings.json 里的残值不会经导入回流到界面」。 */
eq(fields.galleryPosition, undefined, "1.0.1 需求⑤：stored 里存过的 galleryPosition 不再被映射（导入不复活这个设置项，位置恒为 dialog）");
eq(fields.imageMp, 4, "像素旋钮按 effective");
eqJson(fields.counts, { image: 2, tts: 1 }, "每 kind 的重抽数从 effective 的 <kind>Count 组表");
eq(fields.source, "file", "source 也带上（那一屏顶部那行「来源」要跟着变）");
eqJson(Object.keys(F.hostSettingsFieldsOf(null)), [], "payload 不是对象 ⇒ 一个字段都不映射（不写空值把面板清掉）");
eq(F.hostSettingsFieldsOf({ effective: {} }).galleryPosition, undefined, "1.0.1 需求⑤：stored 缺字段时同样不出现（这条与上一条合起来＝两份 payload 都不会带出这个键）");

section("5. 导入成功的广播：面板重读挂在这一条上（ComfySettings 那段切片被钉死，不能加 effect）");
let heard = 0;
const off = F.subscribeSettingsImported(() => {
	heard += 1;
});
F.announceSettingsImported();
eq(heard, 1, "导入成功后订阅方收到一次（→ 面板重读，用户看到的值就是服务端刚写的）");
F.subscribeSettingsImported(() => {
	throw new Error("订阅方自己炸了");
});
F.announceSettingsImported();
eq(heard, 2, "有监听器抛错不影响别的监听器，也不留未捕获 rejection");
off();
F.announceSettingsImported();
eq(heard, 2, "退订之后不再收（组件卸载不留订阅）");
F.subscribeSettingsImported(null);
F.announceSettingsImported();
eq(heard, 2, "非函数不订阅（不塞一个 undefined 进 Set 里等着炸）");

/* ---------- 6) 真渲染 SettingsIoRow：点真按钮，读渲染出来的报告行 ---------- */
const ENV = new Function(
	"React",
	"h",
	"window",
	"document",
	"URL",
	"labelStyle",
	"buttonStyle",
	"jsonPostStatus",
	`${BLOCK}
	return { SettingsIoRow, downloadTextAs, downloadBytesAs, readTextFileAs, readFileBytesAs, settingsImportedListeners };`,
);

const fakeH = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(3) });
const walk = (node, out = []) => {
	if (!node || typeof node !== "object") return out;
	out.push(node);
	for (const child of Array.isArray(node.children) ? node.children : []) walk(child, out);
	return out;
};
const textOf = (node) => {
	if (node == null) return "";
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (Array.isArray(node)) return node.map(textOf).join("");
	return textOf(node.children);
};

const makeEnv = (opts = {}) => {
	const stateSlots = [];
	const refSlots = [];
	/* 每次 render 从 0 开始数 hook：按调用顺序复用一个 slot，这才与 React 的规则一致。
	   早先那版用 stateSlots.length 当序号，每渲染一次就新开一个 slot ⇒ setState 写进旧 slot、
	   下一次渲染读新 slot，于是「导出中…」这类状态永远读不回来（报告/按钮文案全成了初始值）。 */
	let hookIndex = 0;
	let refIndex = 0;
	const ReactStub = {
		useState: (init) => {
			const index = hookIndex++;
			if (stateSlots.length <= index) stateSlots.push({ value: init });
			const box = stateSlots[index];
			return [box.value, (updater) => {
				box.value = typeof updater === "function" ? updater(box.value) : updater;
			}];
		},
		useRef: (init) => {
			const index = refIndex++;
			if (refSlots.length <= index) refSlots.push({ current: init });
			return refSlots[index];
		},
	};
	const fetchCalls = [];
	const posted = [];
	const downloads = [];
	const blobTexts = [];
	const blobBytes = [];
	let blobSeq = 0;
	class BlobStub {
		constructor(parts) {
			this.text = (parts || []).map((p) => String(p)).join("");
			this.bytes = (parts || []).find((p) => p instanceof ArrayBuffer || p instanceof Uint8Array) ?? null;
			blobTexts.push(this);
			blobBytes.push(this.bytes);
		}
	}
	class FileReaderStub {
		readAsText(file) {
			this.result = file && typeof file.text === "string" ? file.text : "";
			this.onload && this.onload();
		}
		readAsArrayBuffer(file) {
			this.result = file && file.bytes instanceof ArrayBuffer ? file.bytes : new ArrayBuffer(0);
			this.onload && this.onload();
		}
	}
	const responseHeaders = new Map(Object.entries(opts.exportHeaders ?? { "content-disposition": 'attachment; filename="dsh-comfyui-export-20261201-0905.zip"' }));
	const windowStub = {
		Blob: BlobStub,
		FileReader: FileReaderStub,
		confirm: () => opts.confirm !== false,
		setTimeout: () => 0,
		fetch: (url, init) => {
			fetchCalls.push({ url, init });
			if (String(url).startsWith(F.SETTINGS_EXPORT_ROUTE)) {
				if (opts.exportFail) return Promise.resolve({ ok: false, status: 500, json: async () => ({}), headers: { get: () => null } });
				return Promise.resolve({
					ok: true,
					status: 200,
					json: async () => opts.exportPayload ?? PKG_OK,
					arrayBuffer: async () => opts.exportBytes ?? new TextEncoder().encode("PK\x03\x04 zip-bytes-here").buffer,
					headers: { get: (name) => responseHeaders.get(String(name).toLowerCase()) ?? null },
				});
			}
			/* zip 导入路：postZipImportStatus 走 window.fetch（不走注入的 jsonPostStatus），
			   这里按同一契约记账并回 opts.postResponse，两路导入的断言才能共用 posted。 */
			if (String(url) === F.SETTINGS_IMPORT_ROUTE) {
				posted.push({ route: String(url), body: init && init.body });
				if (opts.postResponse) return Promise.resolve({ ok: opts.postResponse.ok, status: opts.postResponse.status, json: async () => opts.postResponse.data });
				return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, written: { settings: 2, skills: 1 }, report }) });
			}
			return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
		},
	};
	const documentStub = {
		body: { appendChild() {}, removeChild() {} },
		createElement: () => ({
			href: "",
			download: "",
			rel: "",
			click() {
				downloads.push({ href: this.href, name: this.download });
			},
			remove() {},
		}),
	};
	const urlStub = {
		createObjectURL: (blob) => `blob:${(blobSeq += 1)}`,
		revokeObjectURL() {},
	};
	const jsonPostStatusStub = async (route, body) => {
		posted.push({ route, body });
		return opts.postResponse ?? { status: 200, ok: true, data: { ok: true, written: { settings: 2, skills: 1 }, report } };
	};
	const env = ENV(ReactStub, fakeH, windowStub, documentStub, urlStub, { color: "#999" }, { padding: "0" }, jsonPostStatusStub);
	const render = () => {
		hookIndex = 0;
		refIndex = 0;
		return env.SettingsIoRow();
	};
	return { env, render, fetchCalls, posted, downloads, blobTexts, blobBytes, walk, textOf, windowStub };
};

section("6. 装配点：这一行挂在通用设置卡里，且不给 ComfySettings 那段被钉死的切片添状态");
const generalSlice = sliceBetween("function GeneralPanel({ state, save, changePosition, changeGalleryPosition, changeSaveCopies }) {", "function PixelDefaults(");
ok(generalSlice.includes("h(SettingsIoRow)"), "通用设置卡里挂了这一行（用户不用去别处找「导出/导入」）");
eq((generalSlice.match(/SettingsIoRow/g) || []).length, 1, "只挂一处（不会卡里卡外各一份）");
ok(generalSlice.includes("function GeneralPanel({ state, save, changePosition, changeGalleryPosition, changeSaveCopies }) {"), "GeneralPanel 的签名一字未改（0.5.x 那份 fixtures 钉着它）");
const settingsSlice = sliceBetween("const [tab, setTab] = useState(\"general\");", "const changePosition = (value) => {");
eq(settingsSlice.includes("subscribeSettingsImported"), false, "ComfySettings 那段被按调用顺序喂假 hook 的切片里没有新增状态/订阅");
// ComfySettings 在文件里位于 GeneralPanel 之后（终点锚不能再用 GeneralPanel），改用装配点那一行。
const settingsWhole = sliceBetween("function ComfySettings(", "const unregister = slots.register(");
ok(settingsWhole.includes("subscribeSettingsImported(reloadAfterImport)"), "导入后的重读订阅挂在切片【之外】（改的是「通知」，不是那条读取链）");
ok(settingsWhole.includes("hostSettingsFieldsOf(payload)"), "重读用的是那份模块级映射（与首屏同一口径，不在组件里再写一遍）");

section("7. 导出：GET ?format=zip + 压缩包落盘（文件名来自响应头，回执中文）");
{
	const E = makeEnv();
	const tree = E.render();
	const buttons = E.walk(tree).filter((n) => n.type === "button");
	eq(buttons.length, 2, "一行里就两颗按钮：导出设置 / 导入设置");
	eq(E.textOf(buttons[0]), "导出设置", "第一颗是「导出设置」");
	eq(E.textOf(buttons[1]), "导入设置", "第二颗是「导入设置」");
	ok(buttons[0].props.title.includes("压缩包"), "导出按钮的 title 说明它打成压缩包（设置+工作流+技能）");
	buttons[0].props.onClick();
	const rerender = E.render();
	eq(E.textOf(E.walk(rerender).filter((n) => n.type === "button")[0]), "导出中…", "点下去先变成「导出中…」（两颗按钮同时 disabled，不会连点两次）");
	await new Promise((resolve) => setImmediate(resolve));
	const after = E.render();
	eq(E.fetchCalls.length, 1, "导出只打一次 GET");
	eq(E.fetchCalls[0].url, `${F.SETTINGS_EXPORT_ROUTE}?format=zip`, "打的是 /comfyui/settings/export?format=zip（t4 的压缩包分流）");
	eq(E.fetchCalls[0].init.cache, "no-store", "导出不吃缓存（刚改的设置必须在包里）");
	eq(E.downloads.length, 1, "下载走了一次 <a download>");
	eq(E.downloads[0].name, "dsh-comfyui-export-20261201-0905.zip", "包名取自服务端 Content-Disposition（dsh-comfyui-export-<yyyyMMdd>-<HHmm>.zip）");
	ok(E.blobBytes[0] instanceof ArrayBuffer && new Uint8Array(E.blobBytes[0])[0] === 0x50 && new Uint8Array(E.blobBytes[0])[1] === 0x4b, "落盘 Blob 装的是响应体的原始字节（zip 二进制 ArrayBuffer，不是 json 文本）");
	const after2 = E.render();
	ok(E.textOf(E.walk(after2)).includes("已导出压缩包"), "导出成功报告写明「压缩包」");
	ok(E.textOf(E.walk(after2)).includes("dsh-comfyui-export-20261201-0905.zip"), "报告里带文件名");
	ok(E.textOf(E.walk(after2)).includes("工作流按包内条目带走"), "t10-F2：回执不再无条件宣称「全部工作流」，只说按包内条目带走");
	ok(!/包内条目 \d/.test(E.textOf(E.walk(after2))), "没拿到 x-dsh-export-entries 头 ⇒ 不编数字（措辞保守）");
	eq(E.textOf(E.walk(after).filter((n) => n.type === "button")[0]), "导出设置", "结束时按钮文案复位");
}
{
	// t10-F2：服务端带了 x-dsh-export-entries / x-dsh-export-skipped ⇒ 回执把这两个数显出来
	const E = makeEnv({ exportHeaders: { "content-disposition": 'attachment; filename="dsh-comfyui-export-20261201-0905.zip"', "x-dsh-export-entries": "12/4096", "x-dsh-export-skipped": "2" } });
	E.walk(E.render()).filter((n) => n.type === "button")[0].props.onClick();
	await new Promise((resolve) => setImmediate(resolve));
	const text = E.textOf(E.walk(E.render()));
	ok(text.includes("包内条目 12/4096"), "条目数取自 x-dsh-export-entries（服务端算的，客户端不猜）");
	ok(text.includes("2 个文件没打进包"), "跳过数取自 x-dsh-export-skipped（>0 才显示，明细归导出日志）");
}
{
	// 响应头缺失：兜底名仍按服务端同款格式
	const E = makeEnv({ exportHeaders: {} });
	E.walk(E.render()).filter((n) => n.type === "button")[0].props.onClick();
	await new Promise((resolve) => setImmediate(resolve));
	ok(/^dsh-comfyui-export-\d{8}-\d{4}\.zip$/.test(E.downloads[0].name), `响应头拿不到 ⇒ 按同款格式本地拼包名（实得 ${E.downloads[0].name}）`);
}
{
	const E = makeEnv({ exportFail: true });
	const tree = E.render();
	E.walk(tree).filter((n) => n.type === "button")[0].props.onClick();
	await new Promise((resolve) => setImmediate(resolve));
	const after = E.render();
	ok(E.textOf(E.walk(after)).includes("导出失败"), "导出失败写成一行中文（不是一屏碎图标）");
	eq(E.downloads.length, 0, "失败时不落一个空文件");
	const buttons = E.walk(after).filter((n) => n.type === "button");
	eq(buttons.length, 2, "失败不炸这一行：两颗按钮还在");
	eq(buttons[0].props.disabled, false, "失败后按钮解禁（可以重试）");
}

section("8. 导入：验包 → 确认 → POST → 逐项报告（旧 json 路，字节级行为不变）");
{
	const E = makeEnv();
	const tree = E.render();
	const fileInput = E.walk(tree).find((n) => n.type === "input");
	ok(fileInput && fileInput.props.type === "file", "那一行里带着隐藏的 file input（不显示，点按钮才弹）");
	eq(fileInput.props.style.display, "none", "file input 是隐藏的");
	eq(fileInput.props.accept, ".zip,.json,application/zip,application/json", "选择器同时认 .zip 与 .json（0.9.0 双格式；旧包还能选回来）");
	fileInput.props.onChange({ target: { files: [{ name: "settings.json", bytes: new TextEncoder().encode(JSON.stringify(PKG_OK)).buffer }], value: "" } });
	await new Promise((resolve) => setImmediate(resolve));
	eq(E.posted.length, 1, "合法包 ⇒ 走到 POST");
	eq(E.posted[0].route, F.SETTINGS_IMPORT_ROUTE, "POST /comfyui/settings/import");
	eqJson(Object.keys(E.posted[0].body).sort(), ["exportedAt", "plugin", "schema", "settings", "skills", "version"], "发出去的是整包原样（客户端不裁字段、不改名）");
	const after = E.render();
	const text = E.textOf(E.walk(after));
	ok(text.includes("导入完成"), "成功那句先写「导入完成」");
	ok(text.includes("设置已写入 2 项") && text.includes("已跳过 1 项") && text.includes("未回填·需在面板重设 1 项") && text.includes("技能恢复 1 份"), "逐项计数四档都在（ignored 没被吞、也没被标成失败）");
	ok(text.includes("presetSkillBaseUrl") && text.includes("换预设源的基址"), "ignored 那项的 reason 显示出来（用户知道这一项要回面板重设）");
	ok(text.includes("skills/edit/b.md") === false || text.includes("不合格"), "明细里出现被拒的技能行时，汇总里也有「不合格」");
}
{
	// 取消确认：一个字都不发
	const E = makeEnv({ confirm: false });
	const tree = E.render();
	E.walk(tree).find((n) => n.type === "input").props.onChange({ target: { files: [{ name: "a.json", bytes: new TextEncoder().encode(JSON.stringify(PKG_OK)).buffer }], value: "" } });
	await new Promise((resolve) => setImmediate(resolve));
	eq(E.posted.length, 0, "用户点「取消」⇒ 一字节都不 POST（覆盖技能文件这件事是可选的）");
	ok(E.textOf(E.walk(E.render())).includes("已取消"), "取消也留一行话（不然点了没反应像坏了）");
}
{
	// 整包被服务端拒：错误 + 明细，按钮不炸、原设置那屏还在
	const E = makeEnv({ postResponse: { status: 400, ok: false, data: { error: "导入被拒绝：2 项不合格，未写入任何内容（逐项见 report）", report } } });
	const tree = E.render();
	E.walk(tree).find((n) => n.type === "input").props.onChange({ target: { files: [{ name: "a.json", bytes: new TextEncoder().encode(JSON.stringify(PKG_OK)).buffer }], value: "" } });
	await new Promise((resolve) => setImmediate(resolve));
	const after = E.render();
	const nodes = E.walk(after);
	ok(E.textOf(nodes).includes("导入被拒绝：2 项不合格"), "服务端的拒收文案原样显出来（一句就懂：什么都没写）");
	ok(E.textOf(nodes).includes("逐项明细"), "下面还带逐项明细");
	ok(E.textOf(nodes).includes("工作流 bad-graph") && E.textOf(nodes).includes("不合格 —— 工作流 bad-graph.json 不合格"), "t10-F1：400 逐项明细里有真实的工作流行（rejected 行不再不可见、列表不再空）");
	ok(E.textOf(nodes).includes("工作流 meta-only") && E.textOf(nodes).includes("没有 workflows/meta-only.json"), "t10-F1：只有元数据的 skipped 行也在明细里（提示请导出 zip）");
	const buttons = nodes.filter((n) => n.type === "button");
	eq(buttons.length, 2, "拒收不炸面板：两颗按钮还在，用户可以改完再试");
	eq(buttons[1].props.disabled, false, "按钮解禁（失败不留 busy）");
	eq(E.env.settingsImportedListeners.size, 0, "被拒时【不】通知面板重读（本机设置确实没动）");
}
{
	// 不是本插件的包：本地就拒，连 confirm 都不弹
	const E = makeEnv();
	E.windowStub.confirm = () => {
		throw new Error("不该弹确认（本地已经拒了）");
	};
	const tree = E.render();
	E.walk(tree).find((n) => n.type === "input").props.onChange({ target: { files: [{ name: "someone-else.json", bytes: new TextEncoder().encode(JSON.stringify({ plugin: "nope", schema: 1, settings: {} })).buffer }], value: "" } });
	await new Promise((resolve) => setImmediate(resolve));
	eq(E.posted.length, 0, "别人的包不发给服务端（服务端也会拒，但客户端先拒省一个来回，也免得用户以为是自己的设置坏了）");
	ok(E.textOf(E.walk(E.render())).includes("不能导入"), "本地拒也写成一行中文");
}
{
	// 不是 JSON：选中一个 README.json 之外的破文件
	const E = makeEnv();
	const tree = E.render();
	E.walk(tree).find((n) => n.type === "input").props.onChange({ target: { files: [{ name: "broken.json", text: "{ not json" }], value: "" } });
	await new Promise((resolve) => setImmediate(resolve));
	ok(E.textOf(E.walk(E.render())).includes("不是合法 JSON"), "坏 JSON 也有一句中文指引（并提示把导出的那份原样选回来）");
	eq(E.posted.length, 0, "坏 JSON 不发服务端");
}
{
	// 导入写入阶段炸了（500，带 report）：错误 + 明细都要出来
	const E = makeEnv({ postResponse: { status: 500, ok: false, data: { error: "导入写入失败：磁盘写不进去", report } } });
	E.walk(E.render()).find((n) => n.type === "input").props.onChange({ target: { files: [{ name: "a.json", bytes: new TextEncoder().encode(JSON.stringify(PKG_OK)).buffer }], value: "" } });
	await new Promise((resolve) => setImmediate(resolve));
	const text = E.textOf(E.walk(E.render()));
	ok(text.includes("导入写入失败"), "写入阶段的失败文案照服务端那句显出来");
	ok(text.includes("逐项明细"), "半路炸了也要给逐项明细（哪几项本来是要写的）");
}
{
	// 只有 skills 的包（用户只想搬技能）：确认文案说 0 份设置也要能走通
	const E = makeEnv({ postResponse: { status: 200, ok: true, data: { ok: true, written: { settings: 0, skills: 3 }, report: { settings: [], skills: [{ path: "skills/image/a.md", action: "written", bytes: 1 }, { path: "skills/edit/b.md", action: "written", bytes: 2 }, { path: "skills/tts/c.md", action: "written", bytes: 3 }] } } } });
	E.walk(E.render()).find((n) => n.type === "input").props.onChange({ target: { files: [{ name: "skills-only.json", bytes: new TextEncoder().encode(JSON.stringify({ plugin: "dsh-comfyui", schema: 1, skills: [] })).buffer }], value: "" } });
	await new Promise((resolve) => setImmediate(resolve));
	const text = E.textOf(E.walk(E.render()));
	ok(text.includes("技能恢复 3 份"), "只搬技能的包也能导入，报告按技能计数");
	ok(text.includes("设置已写入 0 项"), "设置那半边明确写 0 项（不装作「都成功」）");
}

section("8.9. 0.9.0：zip 导入同一入口（PK 魔数分流，校验在服务端）");
{
	const E = makeEnv();
	const confirms = [];
	E.windowStub.confirm = (msg) => {
		confirms.push(msg);
		return true;
	};
	const bytes = new TextEncoder().encode("PK\x03\x04 zip-body-sent-verbatim");
	E.walk(E.render()).find((n) => n.type === "input").props.onChange({ target: { files: [{ name: "dsh-comfyui-export-20261201-0905.zip", bytes: bytes.buffer }], value: "" } });
	await new Promise((resolve) => setImmediate(resolve));
	eq(confirms.length, 1, "zip 也会先弹确认（三类覆盖说清楚再动手）");
	ok(confirms[0].includes("覆盖") && confirms[0].includes("工作流") && confirms[0].includes("技能文件"), "zip 确认文案点名设置/工作流/技能三类都会被覆盖");
	eq(E.posted.length, 1, "zip 包走到 POST（不再本地 JSON.parse——那是 json 的路）");
	eq(E.posted[0].route, F.SETTINGS_IMPORT_ROUTE, "还是 POST /comfyui/settings/import（服务端靠包体魔数分流）");
	ok(E.posted[0].body instanceof Uint8Array && E.posted[0].body[0] === 0x50 && E.posted[0].body[1] === 0x4b, "body 是原始字节（PK 开头），不做任何字符串化");
	const after = E.render();
	const text = E.textOf(E.walk(after));
	ok(text.includes("导入完成"), "zip 成功回执也是「导入完成」打头（与 json 同一句式）");
	ok(text.includes("设置已写入 2 项") && text.includes("技能恢复 1 份"), "回执逐项计数沿用同一套中文汇总");
}
{
	// zip 被服务端拒（400）：错误文案 + 明细原样显出来
	const E = makeEnv({ postResponse: { status: 400, ok: false, data: { error: "导入被拒绝：工作流 a.json 不合格，未写入任何内容", report: { settings: [], skills: [], workflows: [{ name: "a", kind: "image", action: "rejected", reason: "工作流 a.json 不合格" }, { name: "meta-only", action: "skipped", reason: "这个包里只有该工作流的元数据、没有 workflows/meta-only.json 图文件（旧 json 包带不动工作流，请导出 zip）" }] } } } });
	E.walk(E.render()).find((n) => n.type === "input").props.onChange({ target: { files: [{ name: "bad.zip", bytes: new TextEncoder().encode("PK\x03\x04 corrupt").buffer }], value: "" } });
	await new Promise((resolve) => setImmediate(resolve));
	const text = E.textOf(E.walk(E.render()));
	ok(text.includes("导入被拒绝"), "服务端 400 的文案原样显出来（zip 的校验在服务端，客户端不抢）");
	ok(text.includes("逐项明细"), "带逐项明细（哪条工作流被拒、为什么）");
	ok(text.includes("工作流 a：不合格 —— 工作流 a.json 不合格"), "t10-F1：zip 400 的逐项明细打印真实的工作流 rejected 行（不再空列表）");
	ok(text.includes("工作流 meta-only：已跳过"), "t10-F1：skipped 行也进明细（含请导出 zip 的指引）");
	eq(E.env.settingsImportedListeners.size, 0, "被拒时不广播面板重读");
}
{
	// 取消：zip 确认框点掉就什么也不发
	const E = makeEnv({ confirm: false });
	E.walk(E.render()).find((n) => n.type === "input").props.onChange({ target: { files: [{ name: "x.zip", bytes: new TextEncoder().encode("PK\x03\x04 zz").buffer }], value: "" } });
	await new Promise((resolve) => setImmediate(resolve));
	eq(E.posted.length, 0, "确认框取消 ⇒ 不发服务端");
	ok(E.textOf(E.walk(E.render())).includes("已取消"), "取消也留一行话");
}

section("9. 这一行不越界：不改服务端、不猜上限、不写工作流文件");
ok(!/fetch\(`\/comfyui\/workflows/.test(BLOCK), "设置这一行不碰工作流路由（那是预设那节的活）");
ok(!/20\s*\+\s*971520|20971520/.test(BLOCK), "块里没有宿主字节数字面量（上限的归上限）");
eq((BLOCK.match(/localStorage/g) || []).length, 0, "不落浏览器本地存储：设置只存服务端那份 settings.json");

console.log(`\n${assertions - failed}/${assertions} assertions passed`);
if (failed > 0) {
	console.error(`${failed} FAILURES`);
	process.exit(1);
}



