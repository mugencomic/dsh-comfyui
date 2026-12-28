#!/usr/bin/env node
/* verify-0.9.10-tts-leftovers.mjs — 0.9.10 t9：TTS 语种/匹配口径的防回退闸（backlog F-R3-4 / OBS-1 / OBS-2）
 *
 * 为什么要这么一套（本轮实测结论，写给下一位读的人）：
 *   docs/0.9.x-backlog.md:19-22 那条「F-R3-4 位于 lib/routes/tts.js:241/:251，本版不修」是从 0.9.0 冻结版
 *   抄下来的**陈旧**记录 —— 同一份 backlog 自己的 0.9.1 表（:143 / :145 / :192）已把 F-R3-4 / OBS-1 / OBS-2
 *   标成「已修」。现树里 filter.matched 写的是 `matched: matches.length`（真命中数），零命中另有
 *   filter.fallback="zero-hit" + payload.warn 说破，认不出的语种整张 filter 置 null。
 *   本卡（t9）因此以**测试增强**为主：把「已修」钉成可回归的闸，并补上以前没人覆盖的两层——
 *     ① 路由层：GET /comfyui/tts/voices 的真实 handler 从未被任何套件按语种/性别跑通过
 *        （verify-tts-form.mjs 只调 ttsFormPayloadOf；卡片渲染 verify-0.6.3-form-render.mjs 不在本目录）；
 *     ② 出口层：matched 这个数字到底能不能到达模型/用户——index.js 拒绝回执文本里有没有 matched、
 *        client/index.js 的 `languageRefused` 闸门是否排在徽标之前。
 *   本轮唯一的产品代码改动（lib/routes/tts.js，languageUnsupported 支）：voices 被清空之后，
 *   filter.fallback="zero-hit" 这个标记本身成了假话（它说「已退回全量音色表」），删掉它，
 *   matched/total 是真数、留着。认不出语种那一侧不用删——整个 filter 已经是 null。
 *
 * 变异代价（谁把这些改回去，就会红在这里）：
 *   - 把 matched 改回 narrowed.length → §B 零命中支（日 / 中+女 / 韩 / 法）全红；
 *   - 删掉 filter.fallback 的赋值 → §B/§D/§E-B 的零命中说明红；
 *   - 删掉本轮的 `delete filter.fallback` → §B-韩、§E-F、§F-拒绝支「不再谎称回退」红；
 *   - 删掉 payload.warn 那句 zeroHitNote → §D 全红、§G「warn 到得了模型」红；
 *   - 给 errorKind 添第二种取值 → §F 的 errorKind 取值集合红（客户端只认一个值）；
 *   - 把 client/index.js 的 filter 徽标挪到 `languageRefused` 的 return null 之前 → §G 顺序闸红；
 *   - 把 comfy_tts_form 描述里「零命中回退全量」那两句删掉 → §H 红。
 *   - （0.9.10 t19 / 审查 T16 R-T16-1）删掉拒绝句里「filter.matched 只是音色表里匹配到几行」那串补钉
 *     → §B-泰/韩、§C 源码钉、§E-D/F 红；把它粘到「拼写认不出」那一支 → §B 的负向钉红；
 *   - （0.9.10 t19 / 审查 T16 R-T16-2）注释里再写回「（:326）」这种会漂的硬行号 → §C 负向钉红。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { clearLanguageCache, clearVoiceCache, normalizeGenderToken, normalizeLanguageToken, normalizeVoiceRows, parseVoiceOptions, VOICE_NONE_OPTION } from "../lib/voices.js";
import { autoBind, createWorkflowStore } from "../lib/workflows.js";
import { createSettingsStore } from "../lib/settings.js";
import { registerTtsRoutes, resolveTtsEntryForLanguage, TTS_ROUTES_BUILD, TTS_VOICES_ROUTE_PATH, ttsFormPayloadOf } from "../lib/routes/tts.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const IDX_SRC = readFileSync(join(ROOT, "index.js"), "utf8");
const CLIENT_SRC = readFileSync(join(ROOT, "client", "index.js"), "utf8");
const TTS_SRC = readFileSync(join(ROOT, "lib", "routes", "tts.js"), "utf8");

/* ────────────────────────── 断言小工具（计数式，红了一次看完所有条）────────────────────────── */
const fails = [];
let checks = 0;
const ok = (cond, label) => {
	checks++;
	if (cond !== true) fails.push(label);
};
const eq = (actual, expected, label) => ok(actual === expected, `${label} | 实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`);
const deepEq = (actual, expected, label) => ok(JSON.stringify(actual) === JSON.stringify(expected), `${label} | 实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`);
const match = (text, re, label) => ok(re.test(String(text ?? "")), `${label} | 没匹配到 ${re}`);
const has = (text, sub, label) => ok(String(text ?? "").includes(sub), `${label} | 缺片段「${sub}」`);
const notHas = (text, sub, label) => ok(!String(text ?? "").includes(sub), `${label} | 不该出现「${sub}」`);
const countOf = (text, sub) => String(text ?? "").split(sub).length - 1;
const eqCount = (text, sub, n, label) => ok(countOf(text, sub) === n, `${label} | 「${sub}」实际 ${countOf(text, sub)} 次，期望 ${n} 次`);

/* ────────────────────────── fixtures（与 verify-tts-form.mjs 同族，独立一份不共享状态）────────────────────────── */
const VOICE_PATHS = [
	VOICE_NONE_OPTION,
	"voices_examples/中-男性-嘎子哥-东北/high.wav",
	"voices_examples/英-女性-终末地-伊冯/13.wav",
	"voices_examples/泰-男性-口播/1.wav",
	"female/female_01.wav",
	"male/male_01.wav",
];
/* 这张表里【没有】一行日文音色 —— 而条目（IndexTTS）声明支持 ja，
   于是 language=日 恰好是「零命中回退」那一支（0.9.0 就是在这里报的「日 35/35」）。 */
const MERGED_INFO = {
	UnifiedTTSTextNode: {
		input: {
			required: {
				TTS_engine: [["INDEXTTSENGINE"]],
				text: ["STRING", { multiline: true, default: "" }],
				narrator_voice: ["COMBO", { options: VOICE_PATHS, tooltip: "参考音频" }],
				seed: ["INT", { default: 1 }],
			},
		},
	},
	IndexTTSEngineNode: {
		input: {
			required: { model_path: [["IndexTTS-2.5"], {}] },
			optional: { language: [["English", "Chinese", "Japanese", "Spanish", "Arabic"], { default: "English" }] },
		},
	},
};
const GRAPH = () => ({
	1: { class_type: "IndexTTSEngineNode", _meta: { title: "Engine" }, inputs: { model_path: "IndexTTS-2.5", language: "Chinese", device: "cuda" } },
	3: { class_type: "UnifiedTTSTextNode", _meta: { title: "TTS Text" }, inputs: { text: "大家好", narrator_voice: "voices_examples/中-男性-嘎子哥-东北/high.wav", seed: 7, TTS_engine: ["1", 0] } },
	13: { class_type: "SaveAudioAdvanced", inputs: { filename_prefix: "audio/ComfyUI", format: "flac", audio: ["3", 0] } },
});
/* 没有 language 输入的条目（老条目）：语种能力未知，条目选择必须降级不拒绝。 */
const GRAPH_NO_LANG = () => {
	const g = GRAPH();
	delete g["1"].inputs.language;
	return g;
};

const scratch = mkdtempSync(join(tmpdir(), "dsh-0910-tts-leftovers-"));
const baseUrl = "http://127.0.0.1:8188";
const quietLog = { warn: () => {}, log: () => {} };
const fetchImpl = async () => ({ ok: true, status: 200, async text() { return JSON.stringify(MERGED_INFO); } });

try {
	const settings = createSettingsStore(scratch);
	const filled = createWorkflowStore(join(scratch, "store-filled"), { log: quietLog });
	filled.save({ name: "index2.5-TTS", kind: "tts", graph: GRAPH(), bindings: autoBind(GRAPH(), "tts"), defaults: {}, tags: [], order: 10 });
	const noLang = createWorkflowStore(join(scratch, "store-nolang"), { log: quietLog });
	noLang.save({ name: "legacy-TTS", kind: "tts", graph: GRAPH_NO_LANG(), bindings: autoBind(GRAPH_NO_LANG(), "tts"), defaults: {}, tags: [], order: 11 });
	const empty = createWorkflowStore(join(scratch, "store-empty"), { log: quietLog });

	const ROSTER_ROWS = normalizeVoiceRows(parseVoiceOptions(MERGED_INFO));
	eq(ROSTER_ROWS.length, 5, "音色表解析出 5 行（none 被滤掉）：日语音色一行都没有，正是零命中的舞台");
	eq(countOf(JSON.stringify(ROSTER_ROWS), "日"), 0, "fixture 自证：这张表里没有任何「日」字段的音色");

	/* 独立复算口径：不看实现，直接从行自身的 lang/gender token 数命中数。
	   任何把 matched 换成「回退后的表长」的改动，都会在零命中支上跟这个数对不上。 */
	function expectedMatches(language, gender) {
		const L = normalizeLanguageToken(language);
		const G = normalizeGenderToken(gender);
		return ROSTER_ROWS.filter((row) => (L === null || row.lang === L.token) && (G === null || row.gender === G.token)).length;
	}

	/* 载荷层：照 index.js 里 comfy_tts_form 的 execute（先 resolveTtsEntryForLanguage 再 ttsFormPayloadOf）
	   与 lib/routes/tts.js 的 GET /comfyui/tts/voices 支一模一样地先问条目、再建载荷，
	   两条出口共用 ttsFormPayloadOf 这个事实本身就是被 verify-tts-form.mjs 钉过的，这里只复用形状。 */
	async function form(store, { language, gender, text = "hello there", voice } = {}) {
		clearVoiceCache();
		clearLanguageCache();
		const resolved = language === undefined || language === ""
			? { supported: true, entry: undefined, all: [] }
			: await resolveTtsEntryForLanguage(store, baseUrl, language, { fetchImpl, ttlMs: 0, text });
		return {
			resolved,
			payload: ttsFormPayloadOf({
				roster: { voices: ROSTER_ROWS, ok: true },
				wfStore: store,
				text,
				language,
				gender,
				voice,
				count: 2,
				entry: resolved.supported ? resolved.entry : null,
				supportedLanguages: resolved.all,
				languageUnsupported: resolved.supported === false,
				languageUnrecognized: resolved.languageUnrecognized === true,
				/* 1.0.0 t6 F-T6-6：与两条出口同一形状 —— 这个 helper 漏掉这一键，§I 的行为级就测不到真原因。 */
				noEntryReason: resolved.error,
			}),
		};
	}

	/* 路由层：真 handler，只喂 /object_info 这一条假响应。 */
	async function get(store, query) {
		clearVoiceCache();
		clearLanguageCache();
		let handler = null;
		registerTtsRoutes({ effect: (fn) => fn() }, { register: (r) => { if (r.path === TTS_VOICES_ROUTE_PATH) handler = r.handler; } }, {
			config: { baseUrl },
			settings,
			wfStore: store,
			log: quietLog,
			fetchImpl,
			voiceTtlMs: 0,
			runRow: async () => ({ promptId: "", files: [] }),
		});
		const res = { statusCode: 0, text: "", writeHead(code) { res.statusCode = code; }, end(b) { res.text = typeof b === "string" ? b : String(b ?? ""); } };
		await handler({ method: "GET", url: `${TTS_VOICES_ROUTE_PATH}${query}`, headers: {} }, res);
		return { status: res.statusCode, body: JSON.parse(res.text), raw: res.text };
	}
	const q = (params) => `?${Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;

	/* ══════════════ §A resolve 层：语种能力先问工作流（OBS-2 的上半边）══════════════ */
	{
		clearLanguageCache();
		const ja = await resolveTtsEntryForLanguage(filled, baseUrl, "日", { fetchImpl, ttlMs: 0 });
		eq(ja.supported, true, "条目支持 ja ⇒ supported:true");
		eq(ja.entry?.name, "index2.5-TTS", "选中的就是那条 TTS 条目");
		eq(ja.wanted?.code, "ja", "wanted.code 是 COMBO 码");
		eq(ja.languageUnrecognized, undefined, "认得出的拼写不带 languageUnrecognized 标记");

		clearLanguageCache();
		const th = await resolveTtsEntryForLanguage(filled, baseUrl, "泰语", { fetchImpl, ttlMs: 0 });
		eq(th.supported, false, "没有条目会说泰语 ⇒ supported:false（OBS-2 的既有语义，本轮不许改）");
		eq(th.entry, null, "unsupported 时不给出条目");
		ok(Array.isArray(th.all) && th.all.includes("日文"), "all 里列出真正支持的语种，供回执转述");
		eq(th.languageUnrecognized, undefined, "认得出但没人支持 ⇒ 不打 languageUnrecognized（两种情形据此区分）");

		clearLanguageCache();
		const kling = await resolveTtsEntryForLanguage(filled, baseUrl, "Klingonesian", { fetchImpl, ttlMs: 0 });
		eq(kling.supported, true, "认不出的拼写在 resolve 层仍是 supported:true（0.5.0 的降级路径，verify-f5-tts.mjs:249-253 钉死，不许改成拒绝）");
		ok(kling.entry !== null && kling.entry !== undefined, "条目选择照旧给出");
		ok(!("wanted" in kling), "认不出就没有 wanted（没有可比的码）");
		eq(kling.languageUnrecognized, true, "但这一层要打上 languageUnrecognized，表单侧才拒绝得起来");

		clearLanguageCache();
		const legacy = await resolveTtsEntryForLanguage(noLang, baseUrl, "日", { fetchImpl, ttlMs: 0 });
		eq(legacy.supported, true, "老条目（没声明语种）仍然放行");
		eq(legacy.unknown, true, "unknown:true 标出「这份能力清单未知」");
		deepEq(legacy.languages, [], "未知条目的 languages 是空数组");

		clearLanguageCache();
		const none = await resolveTtsEntryForLanguage(empty, baseUrl, "法语", { fetchImpl, ttlMs: 0 });
		eq(none.supported, false, "一张 TTS 条目都没有 ⇒ supported:false");
		has(none.error, "没有 kind=tts 的工作流条目", "resolve 在空表时给出真原因（1.0.0 t6 起两侧都消费它，见 §I 第 1 项）");
	}

	/* ══════════════ §B 载荷层 matched 真值矩阵（F-R3-4 的核心闸）══════════════ */
	{
		const cases = [
			{ tag: "无筛选", language: undefined, gender: undefined, wantNullFilter: true },
			{ tag: "日（条目会说，表里没行）", language: "日", gender: undefined },
			{ tag: "中+女（都没筛中）", language: "中", gender: "女" },
			{ tag: "英+女（命中一行）", language: "英", gender: "女" },
			{ tag: "只筛性别 女", language: undefined, gender: "女" },
			{ tag: "泰（表里有行，没人会说这门语言）", language: "泰", gender: undefined, refused: true },
			{ tag: "韩（表里没行，也没人会说）", language: "韩", gender: undefined, refused: true },
			{ tag: "Klingonesian + 女", language: "Klingonesian", gender: "女", unrecognized: true },
		];
		for (const c of cases) {
			const { payload } = await form(filled, { language: c.language, gender: c.gender });
			const want = expectedMatches(c.language, c.gender);
			const label = `[${c.tag}]`;
			// 宿主对工具输出是 lossless JSON：任何 undefined 键都会在往返时消失 ⇒ ToolOutputError。
			deepEq(JSON.parse(JSON.stringify(payload)), payload, `${label} 载荷能无损 JSON 往返（没有 undefined 键）`);
			if (c.wantNullFilter) {
				eq(payload.filter, null, `${label} 没筛选就没有 filter`);
				eq(payload.voices.length, ROSTER_ROWS.length, `${label} 无筛选 ⇒ voices 是全表`);
				eq(payload.allVoices, undefined, `${label} 无筛选不带 allVoices`);
				eq(payload.warn, undefined, `${label} 无筛选不带 warn`);
				continue;
			}
			if (c.unrecognized) {
				eq(payload.filter, null, `${label} 语种认不出 ⇒ filter 整体置 null（0.9.1 t21 B-1：不能留一份 matched=N 的假筛表跟 voices:[] 并存）`);
				eq(payload.voices.length, 0, `${label} 拒绝路径不渲染音色表`);
				eq(payload.supported, false, `${label} languageUnrecognized ⇒ supported:false`);
				eq(payload.errorKind, "language-unsupported", `${label} errorKind 复用同一个值`);
				eq(payload.language, c.language, `${label} 原样回显用户写的拼写`);
				has(payload.error, "不在插件认得的语言别名表里", `${label} 句子说清是「拼写认不出」`);
				has(payload.error, "filter 已置空，别按任何 matched 数说话", `${label} 句子明说不要按 matched 说话`);
				// 0.9.10 t19（审查 T16 R-T16-1）负向钉：那条「音色表命中数」的补句只属于 languageUnsupported 支。
				// 这一支 filter 整枚是 null，把补句粘过来就等于凭空指一个不存在的命中数。
				notHas(payload.error, "只是音色表里匹配到几行", `${label} 补句没被粘到这一支（这一支根本没有命中数可解释）`);
				has(payload.error, "不要再用同一个拼写重试", `${label} 这一支照旧用它自己的下一步（两支的处方不同，不许合并）`);
				continue;
			}
			ok(payload.filter !== null && payload.filter !== undefined, `${label} 有筛选就该有 filter`);
			eq(payload.filter.matched, want, `${label} matched = 独立复算的真命中数（0.9.0 写的是回退后的表长，就是 F-R3-4）`);
			eq(payload.filter.total, ROSTER_ROWS.length, `${label} total = 全表行数`);
			if (c.refused) {
				eq(payload.errorKind, "language-unsupported", `${label} 没人会说这门语言 ⇒ 拒绝`);
				eq(payload.voices.length, 0, `${label} 拒绝路径 voices 清空`);
				eq(payload.suggested.length, 0, `${label} 拒绝路径不预勾任何音色`);
				eq(payload.filter.fallback, undefined, `${label} voices 已清空 ⇒ 不许再挂着「已退回全量音色表」的 fallback 标记（本轮 0.9.10 t9 补的一刀）`);
				eq(payload.workflowError, undefined, `${label} 拒绝支不再叠一条「还没有 kind=tts 条目」的噪音`);
				// 0.9.10 t19（审查 T16 R-T16-1）：这支保留 filter，那个 matched 数只属于音色表 —— 句子得自己把口径说清。
				has(payload.error, "filter.matched 只是音色表里匹配到几行", `${label} 补句①：matched 说的是音色表，不是可用工作流`);
				has(payload.error, "不代表 ComfyUI 里有能读这个语种的工作流", `${label} 补句②：这个数不代表有能读该语种的工作流`);
				has(payload.error, "别据此对用户说「有 N 个该语种声音」", `${label} 补句③：把误读的那句话写出来，模型才不会照着报`);
				has(payload.error, "voices 已被清空（表单载荷在这一支【不带】supported 键", `${label} 补句④：同一支的 voices / supported 状态写在句内，不靠读者推断（1.0.0 t6：修前这句写「supported=false」，而这一支的载荷里根本没有这个键 ⇒ 现势以 §F 那枚「载荷不带 supported」为准）`);
				eq(payload.filter.matched, want, `${label} 口径钉：补句不是清数，matched 仍是上面独立复算的那个音色表数`);
				ok(payload.voices.length === 0, `${label} 同一份载荷里 voices 已是空的 ⇒ 两个数在读者眼前并存，句子必须说清它们各指什么`);
				if (c.tag.startsWith("泰")) {
					eq(payload.filter.matched, 1, `${label} 非零的音色表数与空的 voices 并存 —— 这正是补句要拦的那次误读（§I 登记的是同一格）`);
				} else {
					eq(payload.filter.matched, 0, `${label} 表里没行 ⇒ matched 归零，补句照旧在场（它不依赖这个数是否非零）`);
				}
				notHas(payload.error, "已退回全量音色表", `${label} 补句不许把删掉的假话「已退回全量音色表」写回来`);
				continue;
			}
			if (want === 0) {
				eq(payload.voices.length, ROSTER_ROWS.length, `${label} 零命中回退全表（行为不变，只是必须说破）`);
				eq(payload.allVoices, undefined, `${label} 回退时 voices 就是全表 ⇒ 不带 allVoices`);
				eq(payload.filter.fallback, "zero-hit", `${label} 零命中要挂 fallback 标记`);
				has(payload.warn, "没有音色满足", `${label} warn 当场说破零命中`);
				has(payload.warn, `filter.matched=0 / total=${ROSTER_ROWS.length}`, `${label} warn 里的数字与 filter 一致`);
				has(payload.warn, "这不是命中", `${label} warn 明说这不是命中`);
			} else {
				eq(payload.voices.length, want, `${label} 命中就只留命中行`);
				eq(payload.allVoices?.length, ROSTER_ROWS.length, `${label} 真筛过 ⇒ 全表挪到 allVoices`);
				eq(payload.filter.fallback, undefined, `${label} 有命中就不许挂 fallback`);
			}
			eq(payload.errorKind, undefined, `${label} 未被拒绝 ⇒ 不带 errorKind`);
			eq(payload.supported, undefined, `${label} 未被拒绝 ⇒ 载荷不带 supported（supported:false 只在认不出语种那一支出现）`);
		}
		// suggested 的零命中形状（本轮只作观察记录，不改行为）：表里没人满足所问语种时它按「表头截断」给建议。
		const zero = (await form(filled, { language: "日" })).payload;
		eq(zero.suggested.length, ROSTER_ROWS.length, "零命中时 suggested 也退化成全表（≤8）：卡片默认全勾，靠 warn + 徽标语义提示用户（观察，不改行为）");
		// 0.9.0 缺陷的两支对照（同一张表，只改「有没有日语音色」）
		eq(zero.filter.matched, 0, "缺陷复现支：表里没有日语音色 ⇒ matched 必须是 0");
		const hit = (await form(filled, { language: "中" })).payload;
		eq(hit.filter.matched, 1, "对照支：表里有一行中文音色 ⇒ matched 是 1（说明 0 不是「永远返回 0」糊过去的）");
	}

	/* ══════════════ §C 源码面：matched 的算式与本轮那两刀 ══════════════ */
	{
		eqCount(TTS_SRC, "matched: matches.length,", 1, "filter.matched 取的是真命中数 matches.length（恰一处赋值）");
		eqCount(TTS_SRC, "matched: narrowed.length", 0, "负向钉：0.9.0 那个算式（narrowed.length）不许回到赋值位上（解释性注释里也没有这个字面）");
		eqCount(TTS_SRC, 'filter.fallback = "zero-hit";', 1, "零命中标记只此一处赋值");
		eqCount(TTS_SRC, "delete filter.fallback;", 1, "本轮（0.9.10 t9）在 languageUnsupported 支删标记的那一刀还在");
		eqCount(TTS_SRC, "payload.filter = null;", 1, "认不出语种那一侧整枚 filter 置 null，仍只有一处");
		eqCount(TTS_SRC, "languageUnsupported === true", 1, "「没人会说」拒绝支只有一处");
		eqCount(TTS_SRC, "if (languageUnrecognized === true) {", 1, "「拼写认不出」拒绝支只有一处（另一处 languageUnrecognized === true 是路由向 builder 转发旗标，见下）");
		eqCount(TTS_SRC, "languageUnrecognized: resolved.languageUnrecognized === true", 1, "路由层把 resolve 的旗标原样转给共用的 payload builder");
		eq(countOf(TTS_SRC, 'payload.errorKind = "language-unsupported";'), 2, "两支各自打同一个 errorKind（两支都在，少一支就红）");
		/* 0.9.10 t19（审查 T16 R-T16-1 / R-T16-2）：拒绝句的 matched 口径 + 注释不许钉硬行号。 */
		eqCount(TTS_SRC, "filter.matched 只是音色表里匹配到几行", 1, "R-T16-1 补钉只此一处（两支各写一份就会漂，同 §F errorKind 单一取值的道理）");
		eqCount(TTS_SRC, "别据此对用户说「有 N 个该语种声音」", 1, "禁令只此一处");
		eqCount(TTS_SRC, "（:326）", 0, "R-T16-2 负向钉：注释里不许再钉这种下一轮就漂的硬行号");
		// 光钉旧写法不够——换一个写法（「见 :304」）照样会漂。把整段注释扫一遍：本轮注释里不许出现「冒号+行号」。
		const t9CommentStart = TTS_SRC.indexOf("/* 0.9.10 t9（backlog F-R3-4");
		const t9Comment = TTS_SRC.slice(t9CommentStart, TTS_SRC.indexOf("*/", t9CommentStart));
		ok(t9CommentStart > 0 && t9Comment.length > 100, "取到本轮那段注释（锚点漂了这条先红，免得下面那条空转）");
		ok(!/[:：]\s*\d{3,4}(?![\d.])/.test(t9Comment), "R-T16-2：这段注释里没有任何「冒号+行号」——按符号名/分支名找，行号只作本轮实测");
		eqCount(TTS_SRC, "languageUnrecognized 分支里的", 1, "改用分支名 + 符号（payload.filter = null;）作指代，按本文件既有约定");
		notHas(IDX_SRC.slice(IDX_SRC.indexOf('if (value?.errorKind === "language-unsupported") {'), IDX_SRC.indexOf("const rows = value?.voices ?? []")), "matched", "工具回执文本仍不印 matched ⇒ 补钉只能经 JSON 载荷到模型（本轮没动 index.js，这道旧闸照旧）");
	}

	/* ══════════════ §D OBS-1：零命中那句怎么说（措辞与拼字）══════════════ */
	{
		const langOnly = (await form(filled, { language: "日", text: "hello" })).payload;
		has(langOnly.warn, "语言=日文", "只问语种 ⇒ 句子点名 语言=<label>");
		notHas(langOnly.warn, "性别=", "只问语种 ⇒ 句子里不该凭空长出性别");

		const both = (await form(filled, { language: "中", gender: "女", text: "hello" })).payload;
		has(both.warn, "语言=中文 与 性别=女性", "两个都问 ⇒ 用「 与 」拼在一起");
		eq(both.filter.fallback, "zero-hit", "两支都写零命中");

		const script = (await form(filled, { language: "英", text: "你好呀，今天天气不错" })).payload;
		ok(typeof script.warn === "string" && script.warn !== "", "中文文本配 language=英文 ⇒ warn 仍在（脚本不符那句，0.5.0 m02851③）");
		notHas(script.warn, "没有音色满足", "这一支有命中 ⇒ 不该带零命中那句");
		// 日文的允许脚本含汉字 ⇒ 中文文本配 ja 不会触发脚本那句；换 language=英文 + 性别=男性，
		// 才是「零命中 + 脚本不符」两句并存的那一支（英文音色有一行，加上男性就归零）。
		const scriptZero = (await form(filled, { language: "英", gender: "男", text: "你好呀，今天天气不错" })).payload;
		eq(countOf(scriptZero.warn, "没有音色满足"), 1, "零命中 + 脚本不符 ⇒ 两句并存");
		eq(countOf(scriptZero.warn, "filter.matched=0"), 1, "并存时零命中那句只出现一次");
		ok(scriptZero.warn.indexOf("没有音色满足") < scriptZero.warn.indexOf("不一致：先把 text 翻译成"), "零命中那句排在脚本不符那句之前（warnBits 顺序稳定，两句都在）");
		has(scriptZero.warn, "与 language=en 不一致", "脚本不符那句点名 language 码（主导脚本那句）");
	}

	/* ══════════════ §E 路由层：GET /comfyui/tts/voices 的真 handler（此前无人跑过）══════════════ */
	{
		const A = await get(filled, q({ text: "你好" }));
		eq(A.status, 200, "A 无筛选项 ⇒ 200");
		eq(A.body.filter, null, "A filter 为 null");
		eq(A.body.voices.length, 5, "A voices 是全表 5 行");
		eq(A.body.errorKind, undefined, "A 不带 errorKind");

		const B = await get(filled, q({ language: "日", text: "x" }));
		eq(B.status, 200, "B 零命中 ⇒ 200（不是拒绝）");
		eq(B.body.filter.matched, 0, "B 路由层 matched 也是真数 0");
		eq(B.body.filter.fallback, "zero-hit", "B 路由层带 fallback 标记");
		eq(B.body.allVoices, undefined, "B 回退时不带 allVoices");
		has(B.body.warn, "这不是命中", "B warn 到得了 HTTP 响应体");
		eq(B.body.errorKind, undefined, "B 条目会说 ja ⇒ 不是拒绝");

		const C = await get(filled, q({ gender: "女", text: "x" }));
		eq(C.body.voices.length, 2, "C 只筛性别 ⇒ 真筛过，只留 2 行");
		eq(C.body.allVoices.length, 5, "C 全表挪到 allVoices（客户端「显示全部」按钮的判据）");
		eq(C.body.filter.matched, 2, "C matched 与行数一致");
		eq(C.body.warn, undefined, "C 有命中 ⇒ 无 warn");

		const D = await get(filled, q({ language: "泰语", text: "x" }));
		eq(D.status, 200, "D 没人会说泰语 ⇒ 仍是 200 + 载荷内拒绝（不是 HTTP 错误码）");
		eq(D.body.errorKind, "language-unsupported", "D errorKind");
		eq(D.body.voices.length, 0, "D voices 清空");
		has(D.body.error, "没有支持「泰文」", "D 句子点名语种");
		// 0.9.10 t19（审查 T16 R-T16-1）：路由出口 = 卡片读的那份 JSON，补句必须在这条出口也在场。
		has(D.body.error, "filter.matched 只是音色表里匹配到几行", "D 带着 matched 口径补钉（卡片侧读的正是这份 JSON）");
		eq(D.body.filter.matched, 1, "D 的 filter 语义未变：泰语音色行仍数出 1（补句不是清数）");
		match(D.body.error, /日文/, "D 句子列出真正支持的语种");
		ok(D.body.filter !== null && D.body.filter.matched === 1, "D 保留 filter：语种认得出、筛过、命中 1 行（口径见 §I 的残留说明）");
		eq(D.body.filter.fallback, undefined, "D 保留 filter 但不挂 fallback（命中数不为 0，本来也不该挂）");

		const E = await get(filled, q({ language: "Klingonesian", gender: "女", text: "你好" }));
		eq(E.body.errorKind, "language-unsupported", "E 拼写认不出 ⇒ 同一个 errorKind");
		eq(E.body.supported, false, "E supported:false（OBS-2 语义，本轮不改）");
		eq(E.body.languageUnrecognized, true, "E 转发 languageUnrecognized");
		eq(E.body.filter, null, "E filter 置空：这一侧根本没按语种筛过，任何 matched 都是假数");
		eq(E.body.language, "Klingonesian", "E 原样回显拼写");

		const F = await get(empty, q({ language: "法语", text: "x" }));
		eq(F.status, 200, "F 空条目表 + 语种 ⇒ 200 + 拒绝");
		eq(F.body.errorKind, "language-unsupported", "F errorKind");
		eq(F.body.voices.length, 0, "F voices 清空");
		eq(F.body.filter.matched, 0, "F matched 0（0 是真话，但不是「表里没有」那个原因）");
		eq(F.body.filter.fallback, undefined, "F 路由层同样不许挂着 fallback（本轮那一刀在两条出口都生效）");
		has(F.body.error, "（支持：没有 kind=tts 的工作流条目）", "F 空条目表时句子端出真原因（1.0.0 t6 F-T6-6：修前这里写「未声明」，把「没上传过条目」与「条目没接 language」混成一团）");
		has(F.body.noEntryReason, "kind=tts", "F 路由层同样带 additive 键 noEntryReason（卡片读它，模型侧走回执文本，两侧同一来源）");
		eq(F.body.workflowError, undefined, "F 拒绝支压掉了 workflowError（同一个错误不叠两条）");

		const G = await get(empty, q({ text: "x" }));
		eq(G.body.workflowError !== undefined, true, "G 没问语种时 workflowError 正常给出（可操作的上传指引）");
		eq(G.body.errorKind, undefined, "G 不是语种拒绝");
		eq(G.body.voices.length, 5, "G 音色表照样给出");

		for (const [tag, r] of [["A", A], ["B", B], ["C", C], ["D", D], ["E", E], ["F", F], ["G", G]]) {
			eq(JSON.parse(JSON.stringify(r.body)) ? true : false, true, `${tag} 响应体能 JSON 往返`);
		}
		eq(A.body.build, TTS_ROUTES_BUILD, "响应体带 build 戳（诊断用）");
	}

	/* ══════════════ §F OBS-2：supported / errorKind 的语义防回退 ══════════════ */
	{
		eq(countOf(TTS_SRC, "payload.supported = false;"), 1, "载荷层的 supported:false 只出现在「拼写认不出」那一支");
		const recognizedRefused = (await form(filled, { language: "泰" })).payload;
		eq(recognizedRefused.supported, undefined, "认得出但没人支持 ⇒ 载荷不带 supported（真值在 resolve 层：supported:false）");
		eq(recognizedRefused.errorKind, "language-unsupported", "这一支靠 errorKind 表态");
		const kinds = new Set();
		for (const src of [TTS_SRC, IDX_SRC, CLIENT_SRC]) {
			for (const m of String(src).matchAll(/errorKind\s*[:=]\s*"([^"]*)"/g)) kinds.add(m[1]);
		}
		deepEq([...kinds].sort(), ["language-unsupported"], "三份文件里 errorKind 只有这一种取值（客户端只认这一个值，第二种取值会漏过 languageRefused 闸）");
		eq(countOf(CLIENT_SRC, 'payload.errorKind === "language-unsupported"'), 1, "客户端的判定只有一处（唯一消费点）");
		eq(countOf(IDX_SRC, 'value?.errorKind === "language-unsupported"'), 1, "工具回执的拒绝分支判定只有一处");
	}

	/* ══════════════ §G 出口层：matched 这个数到底到不到模型/用户 ══════════════ */
	{
		const refusalStart = IDX_SRC.indexOf('if (value?.errorKind === "language-unsupported") {');
		ok(refusalStart > 0, "index.js 里 comfy_tts_form 的拒绝回执分支在");
		const refusalBlock = IDX_SRC.slice(refusalStart, IDX_SRC.indexOf("const rows = value?.voices ?? [];", refusalStart));
		notHas(refusalBlock, "matched", "拒绝回执文本里没有任何 matched 数字（模型读渲染文本，看不到 filter）");
		notHas(refusalBlock, "filter", "拒绝回执文本里不提 filter");
		has(refusalBlock, "不要再调用 comfy_tts_form", "拒绝回执给模型的是「别重试」的行动指引");
		eqCount(IDX_SRC, "⚠ ${value.warn}", 1, "非拒绝回执把 payload.warn 交给模型（零命中真相的模型侧通道）");
		eqCount(IDX_SRC, "languageUnrecognized: resolved.languageUnrecognized === true", 1, "工具路径转发 languageUnrecognized（与路由路径同一形状）");
		eqCount(IDX_SRC, "entry: resolved.supported ? resolved.entry : null", 1, "工具路径把不支持的条目压成 null 再进载荷（两条出口共用一个 builder）");

		const gate = CLIENT_SRC.indexOf("const languageRefused = payload && payload.errorKind === \"language-unsupported\";");
		ok(gate > 0, "client/index.js 的 languageRefused 判定在");
		const gateReturn = CLIENT_SRC.indexOf("return null;", gate);
		ok(gateReturn > gate && gateReturn - gate < 600, "拒绝支紧跟判定并 return null（整卡不渲染）");
		const badge = CLIENT_SRC.indexOf("匹配 ${filter.matched}");
		ok(badge > 0, "客户端的 matched 徽标模板在");
		ok(badge > gateReturn, "徽标排在 return null 之后 ⇒ 拒绝路径上永远渲染不出（matched 到不了用户）");
		eqCount(CLIENT_SRC, "if (filter && canShowAll) {", 1, "徽标另需 canShowAll（真筛过才显示）");
		eqCount(CLIENT_SRC, "const canShowAll = allVoices.length > matchedVoices.length;", 1, "canShowAll 的判据：全表比显示的长");
		eqCount(CLIENT_SRC, "⚠ ${payload.warn}", 1, "卡片把 payload.warn 印出来（零命中真相的用户侧通道）");
		ok(CLIENT_SRC.indexOf("⚠ ${payload.warn}") < gate, "warn 行排在拒绝闸门之前（未被拒绝的表才谈 warn，措辞不重复）");
	}

	/* ══════════════ §H 描述面：零命中回退全量在工具描述里说破（防被瘦身删掉）══════════════ */
	{
		eqCount(IDX_SRC, "keeps the real hit count 0", 1, "comfy_tts_form 描述写明零命中时 matched 仍是真数 0");
		eqCount(IDX_SRC, "the fallback roster is NOT a match", 1, "描述明说退回的全量不算命中");
		eqCount(IDX_SRC, "matched N/N", 1, "描述里那句 never report it as \"matched N/N\" 仍在原位");
		eqCount(IDX_SRC, "zero hits falls back to the FULL roster", 1, "描述写明「零命中回退全量」这件事本身");
	}

	/* ══════════════ §I 已知残留 → 1.0.0 t6 逐项处置（死键与陈旧戳已修，其余仍是残留）══════════════ */
	{
		// 1) 1.0.0 t6 F-T6-6：空条目表时那句真原因，修前是死键（两侧都不读），现在两条出口都消费。
		eqCount(TTS_SRC, "noEntryReason: resolved.error", 1, "卡片侧把 resolve 层的 error 递进载荷（修前 TTS_SRC 里 resolved.error 零消费）");
		eqCount(IDX_SRC, "noEntryReason: resolved.error", 1, "工具侧也递进去（两条出口共用一个 builder，缺口不能只补一半）");
		has(IDX_SRC, 'value?.noEntryReason ?? "（没有工作流声明语种）"', "工具回执在语种清单为空时端出真原因，不再只说「没有工作流声明语种」");
		// 计数按【引号形态】来，不按行首过滤：注释里引用这句话用的是「」角引号，代码里产出它必须是 ASCII 双引号。
		// （行首过滤挡不住块注释的【续行】—— 那些行行首是正文不是 *，第一版就是这样误报成 4。）
		eqCount(TTS_SRC, '"没有 kind=tts 的工作流条目"', 1, "resolve 层那句仍是全文件唯一一处【代码】产出（消费侧只传变量，不复制字面量）");
		eqCount(TTS_SRC, '"还没有 kind=tts 的工作流条目', 1, "另一处代码产出是 workflowError 那一句（它带自己的前缀，与 resolve 层不同句）");
		eq(countOf(TTS_SRC, "没有 kind=tts 的工作流条目") - countOf(TTS_SRC, "「没有 kind=tts 的工作流条目」"), 2, "整句话族在源码里总共两处代码 + 若干处「」角引号的注释引用 ⇒ 注释怎么写都不涨这个数");
		const emptyRefused = (await form(empty, { language: "法语" })).payload;
		has(emptyRefused.error, "（支持：没有 kind=tts 的工作流条目）", "行为级：空条目表 + 问语种 ⇒ 载荷那句真的把原因端出来（用户/模型看得见的就是这一句）");
		eq(emptyRefused.noEntryReason, "没有 kind=tts 的工作流条目", "行为级：additive 键与 resolve 层【同一句】，不另造措辞（裂成两份就会漂）");
		const filledRefused = (await form(filled, { language: "泰" })).payload;
		eq(filledRefused.noEntryReason, undefined, "有条目时不带 noEntryReason ⇒ additive 键只在真缺条目时出现（既有载荷形状一字未动）");
		// 2) 诊断戳陈旧：抬到当前线，并写清它是路由契约代次、不是发版号。
		eq(TTS_ROUTES_BUILD, "0.9.10-r1", "TTS_ROUTES_BUILD 已抬到当前线（修前是 0.5.0-r49，在发版说明与真机诊断里都会被读成「这插件还停在 0.5.0 那一代」）");
		eqCount(TTS_SRC, '"0.5.0-r49"', 0, "旧戳不再出现在源码里");
		eq(countOf(IDX_SRC, "0.9.10-r1") + countOf(CLIENT_SRC, "0.9.10-r1"), 0, "全仓仍只有 lib/routes/tts.js 自己认识这个戳（无消费点，纯诊断）");
		// 3) tts.js 的注释里钉着客户端行号，已经漂了（backlog P2「注释里硬编码行号」的同族）。
		has(TTS_SRC, "现势 :11969 判定", "注释仍写 client 的旧行号 :11969");
		eq(CLIENT_SRC.indexOf('payload.errorKind === "language-unsupported"') > 0, true, "实际判定在别处（按符号名 languageRefused 才找得到）——注释的行号已漂，改符号名不改行号");
		// 4) 认得出语种但没人会说：filter.matched 与 voices:[] 并存（口径见 :342-346 的注释）。
		const th = (await form(filled, { language: "泰" })).payload;
		eq(th.filter.matched, 1, "残留钉：泰语这一支 filter.matched=1 与 voices:[] 并存（matched 说的是音色表，不是可用工作流）");
		eq(th.voices.length, 0, "残留钉：同一支的 voices 是空");
		notHas(IDX_SRC.slice(IDX_SRC.indexOf('if (value?.errorKind === "language-unsupported") {')), "matched", "残留钉：这个数在工具回执文本里不出场（§G 已闸，这里再钉一次形状）");
		// 5) 本轮那一刀的边界：认不出语种那一支不删标记（整个 filter 已 null），删标记只发生在「没人会说」这一支。
		const klingFilter = (await form(filled, { language: "Klingonesian", gender: "女" })).payload.filter;
		eq(klingFilter, null, "残留钉：认不出语种时 filter 整体为 null（不需要 delete）");
	}

	if (fails.length > 0) {
		for (const f of fails) console.error(`FAILED: ${f}`);
		console.error(`verify-0.9.10-tts-leftovers: ${fails.length}/${checks} 条断言失败`);
		process.exitCode = 1;
	} else {
		console.log(`verify-0.9.10-tts-leftovers: ${checks} 条断言全过（F-R3-4 matched 真值矩阵 + 零命中说破 + 路由层真 handler + errorKind/supported 语义 + 出口闸 + 残留钉）`);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
