// verify-bundled-skill.mjs — 0.6.6 D6（T18）：随包两份 TTS 文稿技能的完整性与挂载契约
// 零网络、零子进程、零写盘：只读 skills/、package.json、README.md。
// 钉死的事实：
//   1. 两份技能都在盘上（0.6.6 起随包：package.json 的 files 含 skills ⇒ tgz 里有）；
//   2. 首行注释点名官方来源 URL 与抓取日期（技能内容只写文档里有的东西，出处必须可查）；
//   3. 行数各在 60–160（NEWLINE 口径）——技能要在模型 read 之前付一次读取成本，太短没信息量、太长挤爆上下文；
//   4. index-tts 那份含自检清单（8 条）与 ≥3 个「原稿/改写」示例；
//   5. tts-audio-suite 那份含「标签速查」表与 ≥3 个示例；
//   6. 各 < 262144 B（宿主读文件的 256 KiB 上限，超了模型读不全）；
//   7. package.json 的 files 含 skills；README 的 0.6.6 段提到两个技能路径与挂载用法。
// 本套件不读 store/，也不改任何字节。
import { readFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const SKILL_TTS = "skills/index-tts-script-rewrite.md";
const SKILL_TAGS = "skills/tts-audio-suite-inline-tags.md";

let checks = 0;
let failed = 0;
const ok = (cond, msg) => {
	checks++;
	if (cond !== true) {
		failed++;
		console.error(`FAIL: ${msg}`);
	}
};
const eq = (a, b, msg) => ok(Object.is(a, b) || (Number.isNaN(a) && Number.isNaN(b)), `${msg} —— 期望 ${JSON.stringify(b)}，实得 ${JSON.stringify(a)}`);

const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
// 行数口径与 HANDOFF/README 里历轮一致：NEWLINE 个数（文末不换行也不补一行）。
const newlines = (text) => (text.match(/\n/g) ?? []).length;

// ---------- §1 存在性 + 体积上限 ----------
for (const rel of [SKILL_TTS, SKILL_TAGS]) {
	ok(existsSync(join(ROOT, rel)), `${rel} 必须在盘上（0.6.6 随包技能）`);
	const bytes = statSync(join(ROOT, rel)).size;
	ok(bytes > 1024, `${rel} 至少 1 KiB，实得 ${bytes} B`);
	ok(bytes < 262144, `${rel} 必须小于 262144 B（宿主读文件 256 KiB 上限，超了模型读不全），实得 ${bytes} B`);
}

// ---------- §2 出处可查：首行注释 ----------
const ttsRaw = read(SKILL_TTS);
const tagsRaw = read(SKILL_TAGS);
const firstLine = (text) => text.split("\n")[0];

ok(firstLine(ttsRaw).startsWith("<!--"), `${SKILL_TTS} 首行必须是出处注释，实得 ${firstLine(ttsRaw).slice(0, 40)}`);
ok(firstLine(ttsRaw).includes("https://github.com/index-tts/index-tts"), `${SKILL_TTS} 首行要点名 IndexTTS 官方仓库 URL`);
ok(firstLine(ttsRaw).includes("抓取日期 2026-11-25"), `${SKILL_TTS} 首行要点名抓取日期`);
ok(firstLine(tagsRaw).startsWith("<!--"), `${SKILL_TAGS} 首行必须是出处注释`);
ok(firstLine(tagsRaw).includes("https://github.com/diodiogod/TTS-Audio-Suite"), `${SKILL_TAGS} 首行要点名 TTS-Audio-Suite 官方仓库 URL`);
ok(firstLine(tagsRaw).includes("抓取日期 2026-11-25"), `${SKILL_TAGS} 首行要点名抓取日期`);
// 随包文件里不许出现本机盘符路径（那是把用户机器写进发布物）。
ok(!ttsRaw.includes("D:\\") && !tagsRaw.includes("D:\\"), "两份技能里都不该出现本机绝对盘符路径");

// ---------- §3 行数区间（NEWLINE 口径） ----------
const ttsLines = newlines(ttsRaw);
const tagsLines = newlines(tagsRaw);
ok(ttsLines >= 60 && ttsLines <= 160, `${SKILL_TTS} 行数应在 60–160（NEWLINE 口径），实得 ${ttsLines}`);
ok(tagsLines >= 60 && tagsLines <= 160, `${SKILL_TAGS} 行数应在 60–160（NEWLINE 口径），实得 ${tagsLines}`);
// 钉住实测规模（改动要看得见，但留区间而不是死钉，避免小改就得改测试）。
ok(ttsLines >= 115 && ttsLines <= 125, `${SKILL_TTS} 当前规模应在 115–125 行附近，实得 ${ttsLines}`);
ok(tagsLines >= 113 && tagsLines <= 123, `${SKILL_TAGS} 当前规模应在 113–123 行附近，实得 ${tagsLines}`);

// ---------- §4 index-tts 那份：结构与可执行性 ----------
for (const heading of [
	"# IndexTTS 专用文稿改写技能",
	"## 适用场景",
	"## 改写规则",
	"### 一、语种",
	"### 二、标点与断句",
	"### 三、数字、日期、单位",
	"### 四、缩写与专名",
	"### 五、中英混排与繁简",
	"### 六、多音字与发音标注",
	"### 七、长度与停顿",
	"## 情感与语气",
	"## 输出格式",
	"## 禁用项",
	"## 自检清单",
	"## 示例",
]) {
	ok(ttsRaw.includes(heading), `${SKILL_TTS} 应含章节「${heading}」`);
}
eq((ttsRaw.match(/^- \[ \] /gm) ?? []).length, 8, `${SKILL_TTS} 的自检清单应是 8 条`);
eq((ttsRaw.match(/^\*\*示例 /gm) ?? []).length, 3, `${SKILL_TTS} 应有 3 个示例`);
eq((ttsRaw.match(/^原稿：/gm) ?? []).length, 3, `${SKILL_TTS} 每个示例都要有「原稿：」`);
eq((ttsRaw.match(/^改写：/gm) ?? []).length, 3, `${SKILL_TTS} 每个示例都要有「改写：」`);
// 内容纪律的可钉要点：只写文档里有的东西，保守处标注「文档未说明」。
for (const phrase of ["文档未说明", "繁体中文一律先转简体", "，。！？、；：", "emo_alpha", "duration_factor", "<行|XING2>"]) {
	ok(ttsRaw.includes(phrase), `${SKILL_TTS} 应含关键说法「${phrase}」（保守标注 / 只写文档里有的东西）`);
}

// ---------- §5 TTS-Audio-Suite 那份：速查表与示例 ----------
for (const heading of [
	"# TTS-Audio-Suite 内联编辑标签技能",
	"## 何时使用",
	"## 标签速查",
	"### 1. 非语言声音（位置决定插入点）",
	"### 2. 情绪（整段生效，位置随意）",
	"### 3. 风格（整段生效，位置随意）",
	"### 4. 语速（整段生效，位置随意）",
	"### 5. 音色还原（整段生效，位置随意，永远最后执行）",
	"## 插入规则",
	"## 与正文的关系",
	"## 禁用与兜底",
	"## 输出格式",
	"## 自检清单",
	"## 示例",
]) {
	ok(tagsRaw.includes(heading), `${SKILL_TAGS} 应含章节「${heading}」`);
}
ok(tagsRaw.includes("| 标签 | 作用 |"), `${SKILL_TAGS} 的「标签速查」要有一张表`);
ok(tagsRaw.includes("`<Laughter>`"), `${SKILL_TAGS} 速查表要列出 <Laughter> 这类非语言声音标签`);
ok(tagsRaw.includes("`<emotion:"), `${SKILL_TAGS} 要给出情绪标签与它的取值枚举`);
ok(tagsRaw.includes("`<speed:"), `${SKILL_TAGS} 要给出语速标签与其四个取值`);
ok(tagsRaw.includes("`<restore:"), `${SKILL_TAGS} 要给出音色还原标签`);
eq((tagsRaw.match(/^- \[ \] /gm) ?? []).length, 8, `${SKILL_TAGS} 的自检清单应是 8 条`);
eq((tagsRaw.match(/^\*\*示例 /gm) ?? []).length, 3, `${SKILL_TAGS} 应有 3 个示例`);
for (const phrase of ["文档没有停顿标签", "0.5–30 秒", "法语、德语、西班牙语等不受支持", "不要嵌套标签"]) {
	ok(tagsRaw.includes(phrase), `${SKILL_TAGS} 应含关键限制「${phrase}」（不要发明标签、说清适用范围）`);
}

// ---------- §6 package.json 的 files 收 skills（tgz 里要有） ----------
const pkgRaw = read("package.json");
const pkg = JSON.parse(pkgRaw);
ok(Array.isArray(pkg.files), "package.json 的 files 必须是数组");
ok((pkg.files ?? []).includes("skills"), `package.json 的 files 必须含 "skills"（否则 tgz 里没有随包技能），实得 ${JSON.stringify(pkg.files)}`);
eq(pkg.version, "0.9.1", "package.json 的版本应是 0.9.1（0.9.1：外补扩图不再「像生成后拼上去」——单边外扩时喂给模型的参考图从灰带换成整块画布 / comfy_outpaint 新增 debug 步骤预览（8 步中间图进资产侧栏 + 回执按「步骤名→节点→文件」列出）/ 扩图预览表九项 UX 重构（深灰网格画布、平移缩放复位、真原图、隐藏交互覆盖层、像素吸附、四档全可用、按钮三态、抽数一行、方向标识）/ 预览表下方内联画廊实时进图 / 0.9.x 待办 P1–P4 清零（TTS 零命中不再报假命中、语言认不出的口径、描述与时机措辞等）/ comfy_inspect 之后生成工具不出现的那次可见性回归热修；这一处是每轮发版要跟着动的字面钉）");
eq(pkg.name, "@mugencomic/dsh-comfyui", "package.json 的包名应是 scoped 的 @mugencomic/dsh-comfyui（npm 上裸名 dsh-comfyui 已被他人占用；改名连带下面三条同源钉）");

// ---------- §7 README 的当前版本段：两个路径 + 挂载用法 ----------
// 0.8.4 起包内 README 是**用户手册**，逐版历史段与技能适用面这类开发向内容移到 docs/DEV-README.md。
// 面向用户的事实（包名、两份技能路径）仍钉 README；逐版段与文本侧建议钉开发文档。
const readme = read("README.md");
const devReadme = read("docs/DEV-README.md");
// 包名可能是 scoped：npm pack 会去掉 `@` 并把 `/` 换成 `-` ⇒ 安装文件名从 pkg.name 推导，不写死裸名。
const packFile = pkg.name.replace(/^@/, "").replace("/", "-") + `-${pkg.version}.tgz`;
ok(readme.includes(packFile), `README 的安装包名应是 ${packFile}（由 package.json 的 name+version 推导 ⇒ 改名/发版不必再翻这条）`);
// 身份同源三钉：宿主把 bundle 设置卡按 **npm 包名** keyed（实测见 app.asar 的 slot-contract：
// 「plugins.bundle.config … keyed by the bundle's package name」，插件详情页传的是 `entryKey: pkg.name`），
// bundle patch 的 row `name:` 按官方模板也等于包名。⇒ 改包名时这两处必须一起改，否则设置卡不显示 / profile 层覆盖脱钩。
const clientSrc = read("client/index.js");
ok(clientSrc.includes(`key: "${pkg.name}"`), `client/index.js 里 plugins.bundle.config 的注册 key 应等于包名 ${pkg.name}（改包名漏改这里 ⇒ 插件详情页的设置面板不出现）`);
const patchSrc = read("cordis.patch.yml");
ok(patchSrc.includes(`name: '${pkg.name}'`), `cordis.patch.yml 里 row 的 name 应等于包名 ${pkg.name}（官方模板是 name: '@scope/pkg' ⇒ 改包名要同步，profile 层同名 row 的覆盖才会跟着走）`);
// 第四同源钉：客户端 bundle 自报的模块 id。dsh-client-modules 的 boot graph 行按**包名** keyed
// （Node 半 `graphRow(packageName, rev…)` / `table.set(packageName…)`），浏览器半 `register()` 却按
// `stripClientSuffix(registration.id)` keyed ⇒ 这一行不等于包名时，行永远判成 "loaded without
// registering"，回退单资源 URL 二次执行，最后炸 `duplicate factory registration` +
// `web boot: N entry did not activate`（2026-12-01 本机 scoped 改名的现场）。
const moduleIdLine = (clientSrc.match(/^\t*id: "([^"]+)",\n\t+factory\(/m) ?? [])[1];
eq(moduleIdLine, pkg.name, "client/index.js 里 window.__ModuleLoader__.load({ id }) 必须等于包名（浏览器半按这条 id 注册 factory；改包名漏这里 ⇒ 客户端 web boot 起不来）");
for (const path of [SKILL_TTS, SKILL_TAGS]) {
	ok(readme.includes(path), `README 必须点名随包技能路径 ${path}`);
	ok(devReadme.includes(path), `docs/DEV-README.md 必须点名随包技能路径 ${path}`);
}
ok(devReadme.includes("0.6.6"), "docs/DEV-README.md 要有 0.6.6 段");
const segStart = devReadme.indexOf("- **0.6.6（");
ok(segStart > 0, "docs/DEV-README.md 的状态段里要有 0.6.6 bullet");
const seg = segStart > 0 ? devReadme.slice(segStart, devReadme.indexOf("\n- **0.6.5", segStart) > 0 ? devReadme.indexOf("\n- **0.6.5", segStart) : segStart + 6000) : "";
ok(seg.includes("抽屉") && seg.includes("技能"), "docs/DEV-README.md 的 0.6.6 段要写清挂载用法（卡片抽屉 → 提示词技能图标 → 选 .md）");
ok(seg.includes("直注") || seg.includes("直接写进"), "docs/DEV-README.md 的 0.6.6 段要写清参数直注语义");
ok(seg.includes("只影响这批语音") || seg.includes("只影响这批"), "docs/DEV-README.md 的 0.6.6 段要写清直注不改默认设置、只影响这批语音");
ok(seg.includes("IndexTTS") && seg.includes("TTS-Audio-Suite"), "docs/DEV-README.md 的 0.6.6 段要分别说明两份技能各自的适用面");

// ---------- §8 随包技能与工具描述互相指认（模型侧能找到） ----------
// 工具描述里 comfy_tts_form 的 params 段（index.js）提到「13 个参数各自的作用」；
// 随包技能讲的是文本侧改写，两件事互补，开发文档里那行必须同时提到 params 与标点建议。
const idx = read("index.js");
ok(idx.includes("13 个参数各自的作用"), "index.js 的 comfy_tts_form 描述要有 13 键作用段（与随包技能互补）");
ok(devReadme.includes("comfy_tts_form") && devReadme.includes("繁體中文"), "docs/DEV-README.md 的 comfy_tts_form 行要提到参数与文本侧建议");
ok(readme.includes("comfy_tts_form"), "用户手册的工具体表要提到 comfy_tts_form");

console.log(`verify-bundled-skill: ${checks} checks passed（随包两份 TTS 技能的出处、规模、结构、上限与挂载契约）`);
if (failed > 0) {
	console.error(`${failed}/${checks} 条断言失败`);
	process.exitCode = 1;
}
