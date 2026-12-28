/* 0.5.0 TTS 表单流水线 (t2) — the read-only roster route and the 直跑 matrix route.

   Why a route at all: the 勾选卡 is a UI surface, and a run it starts must not go through the model.
   `POST /comfyui/tts/run` therefore fires the same `comfy_tts_form` run path the tool fires (index.js injects
   the single-row runner, so no execution logic is duplicated here), once per matrix row, and the audio
   lands in the same per-session tmp store the 资产 panel already lists — same source, so the client
   shows it without any extra plumbing.

   The roster and the defaults come from ONE builder (`ttsFormPayloadOf`) shared with the
   `comfy_tts_form` tool, so the card the model renders and the card the panel fetches cannot drift. */

/* 1.0.0 t6 F-T6-6（backlog §0.9.10 P3「TTS 载荷里仍写着 0.5.0 代的 build 戳」）：这枚戳以前写着
   `0.5.0-r49`，在 0.9.10 的发版说明与真机诊断里都会被读成「这插件还是 0.5.0 那一代」，而它其实只是
   TTS 表单路由的【契约代次】（响应体 build 键，纯诊断用：插件与客户端都不读它做判断，
   tests/verify-0.9.10-tts-leftovers.mjs 那枚钉就是查它别处不被引用）。现在抬到当前线，并在这里写清它
   不是发版号 —— 发版号只有 package.json 的版本与 CHANGELOG / 关于页那一处。 */
export const TTS_ROUTES_BUILD = "0.9.10-r1";

import { randomInt, randomUUID } from "node:crypto";

import { dirname, extname, join } from "node:path";

import { existsSync, readdirSync, statSync } from "node:fs";
import { rename } from "node:fs/promises";

import { Readable } from "node:stream";

import { ROUTE_BASE, guardRoute, pipeToResponse, readJsonBody, sendError, sendJson, sendStreamFailure, streamFileResponse } from "../http.js";

import { shiftSeed, validateTtsParams } from "../runtime.js";

import { parseVoicePath, fetchTtsVoices, suggestVoices, normalizeLanguageToken, normalizeGenderToken, validateTtsRunBody, languagesOfEntry, TTS_FORM_COUNT_MAX, TTS_FORM_COUNT_MIN, TTS_RUN_BODY_BYTES } from "../voices.js";

import { candidatesFor } from "../pick.js";

export const TTS_VOICES_ROUTE_PATH = `${ROUTE_BASE}/tts/voices`;
export const TTS_RUN_ROUTE_PATH = `${ROUTE_BASE}/tts/run`;
export const TTS_SAMPLE_ROUTE_PATH = `${ROUTE_BASE}/tts/sample`;

const VOICE_MIME = { ".wav": "audio/wav", ".flac": "audio/flac", ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".m4a": "audio/mp4" };

/* 试听源文件不在 ComfyUI 的 input 目录：IndexTTS 的 voices_examples 放在
   custom_nodes/tts_audio_suite/voices_examples 下，/view 永远 404（真机 2026-11-20 复核）。
   所以先在本机找文件（可配 config.ttsVoiceRoot，或 COMFYUI_VOICE_ROOT 环境变量），
   找不到再退回 /view 代理（老版本把样本拷进 input 的情况仍然兼容）。 */
let voiceRootsCache = null;
let voiceRootsAt = 0;
function detectVoiceRoots(config) {
	const now = Date.now();
	if (voiceRootsCache !== null && now - voiceRootsAt < 60_000) return voiceRootsCache;
	const roots = [];
	const push = (value) => {
		if (typeof value === "string" && value !== "" && !roots.includes(value)) roots.push(value);
	};
	push(config?.ttsVoiceRoot);
	push(process.env.COMFYUI_VOICE_ROOT);
	for (const base of ["D:\\ComfyUI_windows_portable", "C:\\ComfyUI", "D:\\ComfyUI", "E:\\ComfyUI", "D:\\ComfyUI_windows_portable\\ComfyUI"]) {
		push(join(base, "custom_nodes", "tts_audio_suite", "voices_examples"));
		push(base);
	}
	voiceRootsCache = roots;
	voiceRootsAt = now;
	return roots;
}

export function locateVoiceFile(voicePath, config) {
	const rel = String(voicePath).replace(/^voices_examples\//, "");
	const candidates = [];
	for (const root of detectVoiceRoots(config)) {
		candidates.push(join(root, voicePath));
		candidates.push(join(root, "ComfyUI", voicePath));
		candidates.push(join(root, "custom_nodes", "tts_audio_suite", "voices_examples", rel));
		try {
			for (const name of readdirSync(join(root, "custom_nodes"))) candidates.push(join(root, "custom_nodes", name, "voices_examples", rel));
		} catch {
			// 这个 root 下没有 custom_nodes
		}
		try {
			for (const name of readdirSync(join(root, "ComfyUI", "custom_nodes"))) candidates.push(join(root, "ComfyUI", "custom_nodes", name, "voices_examples", rel));
		} catch {
			// 不是 portable 根目录
		}
	}
	for (const file of candidates) {
		try {
			if (existsSync(file) && statSync(file).isFile()) return file;
		} catch {
			// 继续找下一个候选
		}
	}
	return null;
}
/* 0.5.0 真机第 49 轮：交付音频要能一眼对上「哪段来自哪个克隆源 + 第几抽」。
   落盘目录仍是 tmp/<sessionId>/tts（资产面板照旧），只把文件名从 ComfyUI 的随机名换成
   可读的 <语种-性别-角色-样本分支>-r<轮>-<seed>.<ext>。 */
export function friendlyAudioFile(voicePath, round, seed, filePath, index = 0) {
	const ext = extname(filePath) || ".wav";
	const segments = String(voicePath)
		.replace(/^voices_examples\//, "")
		.split("/")
		.filter((segment) => segment !== "");
	const stem = segments
		.map((segment) => segment.replace(/\.[^.]+$/, ""))
		.join("-")
		.replace(/[\\/:*?"<>|\s]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "");
	return `${stem === "" ? "voice" : stem}-r${round}-${seed}${index > 0 ? `-${index}` : ""}${ext}`;
}

/** Rename landed audio to the friendly name AND keep its `<stem>.json` sidecar next to it (OBS-1:
 *  the asset panel pairs metadata by stem, so a renamed file with an un-renamed sidecar loses its
 *  seed/workflow row). A row with more than one file gets `-<n>` per file (OBS-2: two SaveAudio nodes
 *  in one workflow would otherwise both target the same name). */
async function renameAudioForVoice(voicePath, round, seed, files) {
	const list = Array.isArray(files) ? files : [];
	const renamed = [];
	for (let index = 0; index < list.length; index += 1) {
		const file = list[index];
		try {
			const next = join(dirname(file), friendlyAudioFile(voicePath, round, seed, file, list.length > 1 ? index + 1 : 0));
			await rename(file, next);
			const fromSidecar = `${file.slice(0, file.length - (extname(file).length || 0))}.json`;
			const toSidecar = `${next.slice(0, next.length - (extname(next).length || 0))}.json`;
			if (fromSidecar !== toSidecar && existsSync(fromSidecar)) {
				try {
					await rename(fromSidecar, toSidecar);
				} catch {
					// 侧车没搬走只会让资产栏少一行 meta，音频本身仍在
				}
			}
			renamed.push(next);
		} catch {
			renamed.push(file);
		}
	}
	return renamed;
}

/** Ordered kind=tts candidates — the panel's order, name as tie-break (same rule pick.js uses). */
function orderedTtsCandidates(wfStore) {
	return [...candidatesFor(wfStore, "tts")].sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : 1));
}

/**
 * 0.5.0 真机 m02125: pick the tts entry that can actually speak `language`.
 *  - the engine node's `language` COMBO is the truth (IndexTTS: English/Chinese/Japanese/Spanish/Arabic);
 *  - no entry supports it → `{ supported:false, entry:null, all:["中文","英文",…] }` so the caller can
 *    refuse the form and say which languages DO exist instead of rendering an empty table;
 *  - an entry whose graph exposes no `language` input is treated as unknown, not unsupported: it still
 *    runs (the legacy IndexTTS-2 ignores the control, and refusing there would be a regression).
 */
export async function resolveTtsEntryForLanguage(wfStore, baseUrl, language, opts = {}) {
	const wanted = normalizeLanguageToken(language);
	const candidates = orderedTtsCandidates(wfStore);
	if (candidates.length === 0) return { entry: null, languages: [], supported: false, all: [], error: "没有 kind=tts 的工作流条目" };
	if (wanted === null) {
		const entry = pickTtsWorkflowEntry(wfStore, opts.text ?? "", opts.workflowName ?? "");
		const info = entry === null ? { languages: [] } : await languagesOfEntry(wfStore, entry, baseUrl, opts);
		/* 0.9.1 P1-3（backlog OBS-2）：这一支是 0.5.0 的降级路径 —— 「没给语种」与「给了一个别名表认不出的
		   拼写」（Klingonesian 之类）都走这里，supported 保持 true（tests/verify-f5-tts.mjs:249-253 钉死了
		   未知语种不拒绝，让面板顺序决定条目），所以**不改 supported**，只新增一个键把两种情形分开：
		   调用方（comfy_tts_form 与 GET /comfyui/tts/voices）据此拒绝表单，而不是把全量音色表说成命中。 */
		return {
			entry,
			languages: info.languages ?? [],
			supported: true,
			all: (info.languages ?? []).map((row) => row.label),
			unknown: info.ok === false,
			languageUnrecognized: typeof language === "string" && language.trim() !== "",
		};
	}
	const all = [];
	let unknownEntry = null;
	for (const candidate of candidates) {
		const info = await languagesOfEntry(wfStore, candidate.entry, baseUrl, opts);
		const languages = info.languages ?? [];
		for (const row of languages) if (!all.includes(row.label)) all.push(row.label);
		if (languages.some((row) => row.code === wanted.code)) {
			return { entry: candidate.entry, languages, supported: true, all, wanted };
		}
		if (info.ok === false && unknownEntry === null) unknownEntry = candidate.entry;
	}
	if (unknownEntry !== null) return { entry: unknownEntry, languages: [], supported: true, all, wanted, unknown: true };
	return { entry: null, languages: [], supported: false, all, wanted };
}

/** The tts entry a run would take when nothing names one: the top of the panel's list for kind=tts.
 *  When the spoken text happens to contain an entry's name stem, that entry is what the run picks, so
 *  the card is told which one `text` would select (and the tool says so out loud). */
export function pickTtsWorkflowEntry(wfStore, text = "", requestedName = "") {
	const candidates = candidatesFor(wfStore, "tts");
	if (candidates.length === 0) return null;
	if (typeof requestedName === "string" && requestedName !== "") {
		const named = candidates.find((candidate) => candidate.name === requestedName);
		if (named !== undefined) return named.entry;
	}
	const haystack = String(text ?? "").toLowerCase();
	const named = [...candidates]
		.filter((candidate) => haystack.includes(String(candidate.name).toLowerCase()))
		.sort((a, b) => a.order - b.order);
	const chosen = named.length > 0 ? named[0] : [...candidates].sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : 1))[0];
	return chosen.entry;
}

/**
 * 文字脚本与目标语种对不上时给模型/卡片的一句提醒（不是拒绝）。
 * 真机 m02851③：无思考的模型会把中文原文直接配上 language:"英文" —— 插件不负责翻译（翻译要模型
 * 自己做），但必须让模型看见「这段文本不是英文」，否则它会以为表单已经处理好了。
 * 判据故意做得粗：只在两种文字成分都足够多、且主导成分与目标语种不符时才说话；短文本（数字、
 * 标点、一两句问候）一律不判，避免「OK」这种被当成英文正文。
 */
const SCRIPT_TESTS = [
	{ script: "han", name: "中文/汉字", re: /[\u3400-\u4dbf\u4e00-\u9fff]/g, langs: ["zh", "ja"] },
	{ script: "kana", name: "日文假名", re: /[\u3040-\u30ff]/g, langs: ["ja"] },
	{ script: "hangul", name: "韩文", re: /[\uac00-\ud7af]/g, langs: ["ko"] },
	{ script: "arabic", name: "阿拉伯文", re: /[\u0600-\u06ff]/g, langs: ["ar"] },
	{ script: "thai", name: "泰文", re: /[\u0e00-\u0e7f]/g, langs: ["th"] },
	{ script: "cyrillic", name: "俄文", re: /[\u0400-\u04ff]/g, langs: ["ru"] },
	{ script: "latin", name: "拉丁字母", re: /[A-Za-z]/g, langs: ["en", "es", "fr", "de", "it", "pt", "id", "vi"] },
];
export function scriptMismatchNote(text, languageCode) {
	const body = String(text ?? "");
	const code = typeof languageCode === "string" ? languageCode.toLowerCase() : "";
	if (body.trim() === "" || code === "") return "";
	const counted = SCRIPT_TESTS.map((row) => ({ ...row, count: (body.match(row.re) ?? []).length }));
	const total = counted.reduce((sum, row) => sum + row.count, 0);
	if (total < 4) return "";
	const dominant = counted.reduce((best, row) => (row.count > best.count ? row : best));
	/* 一个语种可能合法使用多种脚本（日文＝汉字＋假名，中文只认汉字），所以判「主导脚本在不在
	   该语种的允许集合里」，而不是只比一个首选脚本。 */
	const allowed = counted.filter((row) => row.langs.includes(code)).map((row) => row.script);
	if (allowed.length === 0 || dominant.count === 0) return "";
	if (allowed.includes(dominant.script)) return "";
	return `文本看起来是${dominant.name}，与 language=${code} 不一致：先把 text 翻译成目标语种的文本再调用（插件不会替你翻译，IndexTTS 只会按原文念）。`;
}

/**
 * The one payload shape both surfaces hand the 勾选卡:
 *   { voices:[{path,label,lang,gender}], suggested:[paths], defaults:{count,text}, workflow, note, error? }
 * `count` is the settings default clamped into the card's 1–4 range; `suggested` pre-ticks the speakers
 * that match an asked 语种/性别 or the text's own script; `error` is present only when the roster could
 * not be read, and it is the sentence the card shows in place of an empty table.
 */
export function ttsFormPayloadOf({ roster, wfStore, text = "", language, gender, voice, count, entry: entryOverride, supportedLanguages, languageUnsupported, languageUnrecognized, noEntryReason }) {
	const voices = roster !== null && typeof roster === "object" && Array.isArray(roster.voices) ? roster.voices : [];
	// 0.5.0 真机第 49 轮：表格按模型给的语种/性别筛过再交给卡片。之前只把 suggestVoices 的
	// 结果放进 suggested（默认勾选），voices 仍是全量 —— 用户看到「列表里所有语种性别都在」。
	// 归一化用 voices.js 的同一张别名表（中/中文/chinese/zh 都认，男/男性/male 都认）。
	const wantedLang = normalizeLanguageToken(language);
	const wantedGender = normalizeGenderToken(gender);
	const matches = voices.filter((row) => {
		if (wantedLang !== null && row.lang !== wantedLang.token) return false;
		if (wantedGender !== null && row.gender !== wantedGender.token) return false;
		return true;
	});
	const narrowed = (wantedLang !== null || wantedGender !== null) && matches.length > 0 ? matches : voices;
	const wanted = typeof voice === "string" && voice.trim() !== "" ? [voice.trim()] : suggestVoices(voices, { language, gender, text });
	const entry = entryOverride !== undefined ? entryOverride : wfStore === undefined ? null : pickTtsWorkflowEntry(wfStore, text);
	const safeCount = Number.isInteger(count) && count >= TTS_FORM_COUNT_MIN && count <= TTS_FORM_COUNT_MAX ? count : TTS_FORM_COUNT_MIN;
	const filter =
		wantedLang === null && wantedGender === null
			? null
			: {
					language: wantedLang === null ? null : { token: wantedLang.token, label: wantedLang.label, code: wantedLang.code },
					gender: wantedGender === null ? null : { token: wantedGender.token, label: wantedGender.label, code: wantedGender.code },
					/* 0.9.1 P1-1（backlog F-R3-4 / OBS-1）：matched 是**真实命中数**。0.9.0 这里写的是
					   narrowed.length，而 narrowed 在零命中时已经回退成全量 ⇒ 回执自己骗自己
					   （「日 35/35」而 35 行里一行日语都没有）。回退这件事单独用 filter.fallback 说明。 */
					matched: matches.length,
					total: voices.length,
				};
	if (filter !== null && matches.length === 0 && voices.length > 0) filter.fallback = "zero-hit";
	const payload = {
		// 诊断用：真机复测时先看这个标记，确认服务端已经重载到本轮代码（r49+）。
		build: TTS_ROUTES_BUILD,
		voices: narrowed,
		filter,
		suggested: wanted,
		defaults: { count: safeCount, text },
		workflow: entry === null || entry === undefined ? null : { name: entry.name, kind: entry.kind, tags: entry.tags ?? [] },
		note: `勾选音色后插件按「音色 × 重抽 ${TTS_FORM_COUNT_MIN}–${TTS_FORM_COUNT_MAX}」矩阵直接提交 comfy_tts_form 的直跑路径，每次重抽换一个 seed，模型不再参与。`,
	};
	/* 宿主对工具输出的校验是「lossless JSON」：对象里带 undefined 值的键在序列化后会消失，
	   回来就对不上 ⇒ ToolOutputError: INVALID_TOOL_OUTPUT（真机 m02644② 就是这么砸的：
	   模型只看到 INVALID_TOOL_OUTPUT，根本读不到「这个语种没有工作流」）。所以可选键一律
	   按需赋值，绝不先写 undefined 再指望 JSON.stringify 丢掉。 */
	if (narrowed.length !== voices.length) payload.allVoices = voices;
	if (roster !== null && roster.ok === false) payload.error = roster.error;
	else if (roster !== null && roster.stale === true) payload.stale = true;
	if (Array.isArray(supportedLanguages) && supportedLanguages.length > 0) payload.supportedLanguages = supportedLanguages;
	/* 真机 m02851③：无思考时模型把中文原文直接配 language:"英文" 丢进表单，插件照单全收 ——
	   IndexTTS 于是拿中文文本跑英文音色。模型负责翻译（插件不做翻译），但至少要当场点出来，
	   否则用户只能听到一段语种错位的音频。 */
	const scriptNote = scriptMismatchNote(text, wantedLang?.code);
	/* 0.9.1 P1-1（OBS-1）：零命中回退全量必须当场说破，否则模型会把退回的全量当成命中报给用户。 */
	const askedBits = [];
	if (wantedLang !== null) askedBits.push(`语言=${wantedLang.label}`);
	if (wantedGender !== null) askedBits.push(`性别=${wantedGender.label}`);
	const zeroHitNote =
		filter !== null && filter.fallback === "zero-hit"
			? `没有音色满足 ${askedBits.join(" 与 ")}（filter.matched=0 / total=${voices.length}）：voices 已退回全量音色表，这不是命中——请从这张表里挑一个，或换一种语种/性别写法。`
			: "";
	const warnBits = [zeroHitNote, scriptNote].filter((bit) => bit !== "");
	if (warnBits.length > 0) payload.warn = warnBits.join(" ");
	/* 0.9.1 P1-3（backlog OBS-2）：别名表认不出的语言串（Klingonesian 之类）以前按「没筛选」放行，
	filter=null、matched=全量、回执一句都不说，模型于是把一张全量音色表当成「这个语种可用」。
	条目选择的降级路径照旧（见 resolveTtsEntryForLanguage 那段），但表单这一侧必须拒绝并给清单。
	errorKind 复用 "language-unsupported"：客户端只认这一个值 —— 就是 client/index.js 里 `languageRefused`
	那一支（现势 :11969 判定、:11973-11979 `return null` 整卡不渲染；**按符号名找，行号只是本轮实测**）。
	新增第二种取值就不会被那一支拦住：卡片会照常渲染一张空音色表，拒绝原因只能借「读不到音色清单：…」
	那行显示（那是客户端改动，不在本条最小修法里）；模型侧靠 languageUnrecognized 这个新键 + 各自的 error 句子区分两种情形。 */
	if (languageUnrecognized === true) {
		payload.voices = [];
		delete payload.allVoices;
		payload.suggested = [];
		payload.supported = false;
		payload.languageUnrecognized = true;
		payload.errorKind = "language-unsupported";
		payload.language = String(language ?? "").trim();
		/* 0.9.1 t21（审查 t9 的 B-1）：语种认不出时 filter 必须一起清掉。0.9.0/0.9.1 初版只清了
		voices，带一个合法性别（gender:"女"）进来时 wantedGender 仍归一化成功 ⇒ filter 还活着，
		于是同一份载荷里并存 supported:false / voices:[] 与 filter.matched=2。受害面的口径按 0.9.1 t22 复审 C-1 说准：
		这条分支上客户端**整卡不渲染**（client/index.js 的 `languageRefused` 支 `return null`）；「已按 性别 女 筛选：
		匹配 2 / 35 个音色」那枚徽标排在 return null 之后 ⇒ 拒绝路径上根本走不到，它只在**未被拒绝**的零命中 /
		带性别路径上渲染，那儿的 matched 是真话。真正受害的是**模型侧**：这份载荷直穿给模型，模型会照 filter.matched
		报「有 2 个女声可用」，而表里一行音色都没有。
		清掉而不是改写：filter 这个形状在别处始终描述「这次真实筛过什么、命中几行」，而这一次语种那半根本没筛过
		（拼写不认），保留任何 matched 数都是假数。filter=null 是既有合法形状（无筛选的普通表单就是这个值，
		见上面的三元；客户端读 payload.filter 那一行也已按可空处理）。 */
		payload.filter = null;
		/* 同族：zero-hit 那句的前提（「voices 已退回全量音色表，请从这张表里挑一个」）在这条分支不成立
		   —— voices 已被清空，留着就是叫模型去一张不存在的表里挑。语种脚本不符那句（scriptNote）仍然成立。 */
		if (filter !== null && filter.fallback === "zero-hit") {
			if (scriptNote !== "") payload.warn = scriptNote;
			else delete payload.warn;
		}
		payload.error = `「${payload.language}」不在插件认得的语言别名表里：这次没有按语种筛选（filter 已置空，别按任何 matched 数说话），也不能把它当成「这个语种可用」（supported=false）。可写的语种见 supportedLanguages，请改用其中之一，或直接问用户要哪个音色；不要再用同一个拼写重试。`;
	}
	/* 1.0.0 t6 F-T6-6（backlog §0.9.10 P3：「TTS 空表回执仍说『未声明』，真原因留在无人消费的死键里」）：
	   `resolveTtsEntryForLanguage` 在「一张 kind=tts 条目都没有」时给出 error=「没有 kind=tts 的工作流条目」，
	   修前两侧都不消费 —— 模型侧于是只看到「支持：未声明」，分不清到底是【没上传过 TTS 条目】还是
	   【条目有、但图上没有 language 输入可问】。这两种情形的修法完全不同（前者去面板上传 API JSON，
	   后者去工作流编辑器把 language 绑上），所以这一支现在把真原因原样端出来：调用方把 resolve 的 error
	   经 `noEntryReason` 递进来。不新增字面量 —— 那一句只由 resolve 那一处产出（tests/verify-0.9.10-tts-leftovers.mjs
	   里那枚「没有 kind=tts 的工作流条目」计数钉会盯住新增副本）。
	   载荷上另加一枚 additive 键 `noEntryReason`，只在有值时出现（那枚 JSON 无损往返钉只查 undefined 键）。 */
	const noEntryNote = typeof noEntryReason === "string" && noEntryReason.trim() !== "" ? noEntryReason.trim() : "";
	if (noEntryNote !== "") payload.noEntryReason = noEntryNote;
	if (languageUnsupported === true) {
		// 0.5.0 真机 m02125: 没有工作流能读这个语种 —— 不渲染勾选表，只把「支持哪些」说清楚。
		payload.voices = [];
		delete payload.allVoices;
		payload.suggested = [];
		payload.errorKind = "language-unsupported";
		payload.language = wantedLang?.label ?? String(language ?? "");
		/* 0.9.1 t21（与 B-1 同族，故意不同的一处）：这里的 filter 保留 —— 语种是认得出的，
		   filter.matched=0 / total=N 是真话（它解释「为什么没有候选」），清掉反而丢信息；
		   但 zero-hit 那句「voices 已退回全量音色表…请从这张表里挑一个」在这条分支同样是假话
		   （voices 刚被清空），所以只把那一句拿掉，脚本不符那句保留。两条路的差别因此是
		   「filter 描述没做到的筛选」vs「filter 描述做到了但结果为空的筛选」。 */
		if (filter !== null && filter.fallback === "zero-hit") {
			if (scriptNote !== "") payload.warn = scriptNote;
			else delete payload.warn;
			/* 0.9.10 t9（backlog F-R3-4 同族的最后一处假话）：上面只删了「voices 已退回全量音色表」
			   那句 warn，可 filter.fallback="zero-hit" 这个标记还挂在 JSON 里说同一件假事 —— 而
			   voices 刚被清空，根本没退回过任何表（matched/total 是真数，留着解释「为什么没候选」）。
			   认不出语种那一侧不需要这一刀：它整个 filter 都置 null（languageUnrecognized 分支里的
			   payload.filter = null 那条赋值），标记跟着消失。
			   （0.9.10 t19 / 审查 T16 R-T16-2：这一句原先钉的是一个具体行号，下一轮改动就漂了 ——
			   本文件「按符号名找、行号只作本轮实测」的既有约定写在上面几行，照它改成符号指代。） */
			delete filter.fallback;
		}
		payload.error = `当前 ComfyUI 没有支持「${payload.language}」的 TTS 工作流（支持：${(supportedLanguages ?? []).join(" / ") || (noEntryNote !== "" ? noEntryNote : "未声明")}）——不要再用同一语种重试 comfy_tts_form，直接告诉用户这个语种不可用。这条分支上 voices 已被清空（表单载荷在这一支【不带】supported 键 —— 那条判定在语种解析层：resolveTtsEntryForLanguage 返回 supported:false；载荷里保留的 filter.matched 只是音色表里匹配到几行，不代表 ComfyUI 里有能读这个语种的工作流，别据此对用户说「有 N 个该语种声音」）。`;
	}
	if ((entry === null || entry === undefined) && languageUnsupported !== true && languageUnrecognized !== true) {
		payload.workflowError = "还没有 kind=tts 的工作流条目：先在 ComfyUI 面板的工作流页签上传 IndexTTS 的 API JSON（例如 index2.5-TTS.json）。";
	}
	return payload;
}

/**
 * deps: { config, settings, wfStore, runRow, log?, fetchImpl?, voiceTtlMs?, voiceTimeoutMs? }
 *   runRow({ sessionId, cwd, text, voice, seed, label, workflowName, round, totalRounds }) → the
 *   comfy_tts_form's run result object for ONE draw (promptId / files / …). index.js owns the stand-in `exec`,
 *   because only the plugin entry knows what a session-scoped exec has to look like; this route never
 *   builds one, exactly like the 重抽 route.
 *   fetchImpl / voiceTtlMs / voiceTimeoutMs are the unit-test seam (no network in tests).
 */
export function registerTtsRoutes(ctx, webServer, deps = {}) {
	const log = deps.log ?? console;
	const settings = deps.settings;
	const wfStore = deps.wfStore;
	const config = deps.config ?? {};
	const runRow = deps.runRow;
	const republishFiles = deps.republishFiles;
	if (settings === undefined || wfStore === undefined || typeof runRow !== "function") {
		log.warn?.("dsh-comfyui: TTS 表单路由未注册（缺 settings / wfStore / runRow）");
		return;
	}
	const voiceOpts = {};
	if (typeof deps.fetchImpl === "function") voiceOpts.fetchImpl = deps.fetchImpl;
	if (Number.isFinite(deps.voiceTtlMs)) voiceOpts.ttlMs = deps.voiceTtlMs;
	if (Number.isFinite(deps.voiceTimeoutMs)) voiceOpts.timeoutMs = deps.voiceTimeoutMs;
	const rosterOf = () => fetchTtsVoices(settings.resolveBaseUrl(config.baseUrl), voiceOpts);

	/* One matrix per session at a time. Without it a double-clicked 确认 queues two dozen prompts in
	   front of an in-flight image job; the 重抽 route already taught the panel to expect a 409 here. */
	const inFlight = /* @__PURE__ */ new Map();

	ctx.effect(() =>
		webServer.register({
			kind: "exact",
			path: TTS_VOICES_ROUTE_PATH,
			handler: guardRoute(async (req, res) => {
				if (req.method !== "GET") return sendError(res, 405, "method not allowed");
				const query = new URL(req.url, "http://dsh.local").searchParams;
				const text = query.get("text") ?? "";
				const roster = await rosterOf();
				const settingsCount = settings.resolveTtsCount(config.ttsCount);
				const askedLanguage = query.get("language") ?? undefined;
				/* 卡片自己也走同一条语种解析 —— 否则工具结果拒绝了这个语种，卡片却按默认词条
				   重拉一份「全量音色」的表，两边说法不一致（真机 m02125 的复测点）。 */
				const resolved = askedLanguage === undefined || askedLanguage.trim() === ""
					? { supported: true, entry: undefined, all: [] }
					: await resolveTtsEntryForLanguage(wfStore, settings.resolveBaseUrl(config.baseUrl), askedLanguage, { text, ...voiceOpts });
				sendJson(res, roster.ok === false ? 502 : 200, ttsFormPayloadOf({
					roster,
					wfStore,
					text,
					language: askedLanguage,
					gender: query.get("gender") ?? undefined,
					count: settingsCount,
					entry: resolved.supported ? resolved.entry : null,
					supportedLanguages: resolved.all,
					languageUnsupported: resolved.supported === false,
					languageUnrecognized: resolved.languageUnrecognized === true,
					/* 1.0.0 t6 F-T6-6：语种解析层那句「没有 kind=tts 的工作流条目」以前是死键（两侧都不读）⇒
					   原样递进载荷，让「没上传过条目」与「条目没接 language」在回执里分得开。 */
					noEntryReason: resolved.error,
				}));
			}, "GET /comfyui/tts/voices"),
		}),
	);

	ctx.effect(() =>
		webServer.register({
			kind: "exact",
			path: TTS_SAMPLE_ROUTE_PATH,
			handler: guardRoute(async (req, res) => {
				if (req.method !== "GET") return sendError(res, 405, "method not allowed");
				const voice = new URL(req.url, "http://dsh.local").searchParams.get("voice") ?? "";
				if (voice === "") return sendError(res, 400, "缺少 voice 参数");
				const roster = await rosterOf();
				if (roster.ok === false) return sendError(res, 502, roster.error ?? "读不到 ComfyUI 的音色清单");
				/* The roster is the whitelist: this route proxies ComfyUI's input directory, and a path
				   that is not one of the listed samples must not become a read-anything URL. */
				if (!roster.voices.some((row) => row.path === voice)) return sendError(res, 404, "音色不在清单里");
				/* 试听：IndexTTS 的 voices_examples 不在 ComfyUI 的 input 目录下（/view 恒 404），
				   所以先在本机音色目录里直接找文件，找不到再用 /view 代理老布局。 */
				const local = locateVoiceFile(voice, config);
				if (local !== null) {
					/* t2 (11-25 crash): the roster comes from ComfyUI, so a local hit can still be
					   gone or locked by the time we open it — statSync here used to throw straight
					   out of the handler (the same uncaught class as the pipe below). */
					let stat;
					try {
						stat = statSync(local);
					} catch (error) {
						if (error?.code === "ENOENT") return sendError(res, 404, `本地样本文件已不存在：${local}`);
						sendStreamFailure(res, local, error);
						return;
					}
					if (!stat.isFile()) return sendError(res, 404, `本地样本路径不是文件：${local}`);
					const ext = extname(local).toLowerCase();
					streamFileResponse(res, local, {
						status: 200,
						headers: {
							"content-type": VOICE_MIME[ext] ?? "audio/wav",
							"content-length": String(stat.size),
							"cache-control": "private, max-age=3600",
						},
						stat,
					});
					return;
				}
				const parts = voice.split("/").filter((part) => part !== "");
				const filename = parts.pop() ?? "";
				if (filename === "") return sendError(res, 400, "voice 路径不完整");
				const subfolder = parts.join("/");
				const base = settings.resolveBaseUrl(config.baseUrl).replace(/\/+$/, "");
				const target = `${base}/view?filename=${encodeURIComponent(filename)}&subfolder=${encodeURIComponent(subfolder)}&type=input`;
				let upstream;
				try {
					upstream = await fetch(target, { signal: AbortSignal.timeout(20000) });
				} catch (error) {
					return sendError(res, 502, `读不到样本音频：${error instanceof Error ? error.message : String(error)}`);
				}
				if (!upstream.ok || upstream.body === null) return sendError(res, 502, `ComfyUI /view 返回 ${upstream.status}；样本文件也不在本机已知的音色目录（可在插件设置里配 ttsVoiceRoot）`);
				res.writeHead(200, {
					"content-type": upstream.headers.get("content-type") ?? "audio/wav",
					"cache-control": "private, max-age=3600",
				});
				/* t2 (11-25 crash): the upstream body can die mid-body (ComfyUI restarts, the proxy
				   drops it). pipeToResponse keeps the 'error' listener that `pipe()` does not add
				   for its source, and stops the read when the panel hangs up. */
				pipeToResponse(res, Readable.fromWeb(upstream.body), { label: "ComfyUI /view 样本音频" });
			}, "GET /comfyui/tts/sample"),
		}),
	);

	ctx.effect(() =>
		webServer.register({
			kind: "exact",
			path: TTS_RUN_ROUTE_PATH,
			handler: guardRoute(async (req, res) => {
				if (req.method !== "POST") return sendError(res, 405, "method not allowed");
				const body = await readJsonBody(req, res, TTS_RUN_BODY_BYTES);
				if (body === null) return; // readJsonBody already answered 400
				const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
				/* The roster is the whitelist: a stale 勾选 (the voice files changed since the form opened)
				   would otherwise be rejected by ComfyUI one prompt at a time, which is slow and says
				   nothing the user can act on. */
				const roster = await rosterOf();
				if (roster.ok === false) return sendError(res, 502, roster.error ?? "读不到 ComfyUI 的音色清单");
				const voicePaths = new Set(roster.voices.map((row) => row.path));
				const checked = validateTtsRunBody(body, voicePaths);
				if (checked.ok === false) return sendError(res, checked.status, checked.error);
				/* 0.6.3 T13 (t38): the form may also carry the voice knobs the panel can now bind
				   (max_chars_per_chunk / max_text_tokens_per_segment / temperature / top_p / top_k / the
				   eight IndexTTS emotion weights). One whitelist, one range table — lib/runtime.js owns
				   it, this route only gates and forwards, so the gate the tool path gets and the gate the
				   card path gets cannot drift. An off-list key or an out-of-range value is a 400 naming
				   that key (never silently dropped: the caller must learn they mistyped it), and it is
				   checked BEFORE the in-flight slot is taken so a malformed body cannot block a session. */
				const paramCheck = validateTtsParams(body.params);
				if (paramCheck.ok === false) return sendError(res, 400, paramCheck.error);
				if (inFlight.has(sessionId)) return sendError(res, 409, `本会话已有一批 TTS 矩阵在跑（${inFlight.get(sessionId)} 次），等它结束再确认`);
				const cwd = typeof body.cwd === "string" ? body.cwd : "";
				const workflowName = typeof body.workflow === "string" ? body.workflow : "";
				const runId = randomUUID();
				const labels = new Map(roster.voices.map((row) => [row.path, row.label]));
				const totalRounds = checked.count;
				/* One base seed for the whole batch, then row.seedOffset steps off it (the same ladder the
				   attempt loop uses inside one run, lib/runtime.js shiftSeed). Naming the seed per row is
				   what makes the matrix reproducible from the receipt — the runtime would otherwise draw a
				   fresh one per row and the card could not say "第 2 次是 seed 12345". */
				const baseSeed = randomInt(0, 2 ** 31 - 1_000);
				inFlight.set(sessionId, checked.rows.length);
				const rows = [];
				try {
					for (const row of checked.rows) {
						const label = `${labels.get(row.voice) ?? parseVoicePath(row.voice).label} · 第 ${row.round}/${totalRounds} 次`;
						const rowSeed = shiftSeed(baseSeed, row.seedOffset);
						/* One row = one draw of one voice, with its own seed. `count: 1` is deliberate: the
						   matrix IS the multi-draw, so the runtime's own draw loop (and its settings
						   default) must not multiply this row again. */
						try {
							const result = await runRow({
								sessionId,
								cwd,
								text: checked.text,
								voice: row.voice,
								seed: rowSeed,
								label,
								workflowName,
								round: row.round,
								totalRounds,
								// 0.6.3 T13 (t38): the validated voice-knob params, forwarded per row. The
								// runner puts them UNDER its own row parameters, so text/voice/seed of this
								// row always win; an entry that binds none of these names ignores them.
								ttsParams: paramCheck.params,
							});
							rows.push({
								voice: row.voice,
								label,
								round: row.round,
								seed: rowSeed,
								promptId: result?.promptId ?? "",
								// OBS-3：运行期若把失效的 voice 绑定换成了可用音色，这行结果要把这件事说出来。
								voiceNote: typeof result?.ttsVoiceNote === "string" ? result.ttsVoiceNote : "",
								files: await (async () => {
									const renamed = await renameAudioForVoice(row.voice, row.round, rowSeed, result?.files);
									// OBS-1：改名发生在 runtime 发布 bus files 之后，补一次 republish，进度窗/回合尾就不再引用已消失的旧路径。
									if (typeof republishFiles === "function" && result && typeof result.jobId === "string" && renamed.length > 0) republishFiles(result.jobId, renamed);
									return renamed;
								})(),
								failures: Array.isArray(result?.failures) ? result.failures : [],
							});
						} catch (error) {
							const message = error instanceof Error ? error.message : String(error);
							rows.push({ voice: row.voice, label, round: row.round, seed: rowSeed, promptId: "", files: [], error: message });
							log.warn?.(`dsh-comfyui: TTS 矩阵行失败（${row.voice} 第 ${row.round} 次）: ${message}`);
						}
					}
				} finally {
					inFlight.delete(sessionId);
				}
				const landed = rows.filter((row) => row.files.length > 0);
				const promptIds = rows.map((row) => row.promptId).filter((id) => id !== "");
				if (landed.length === 0) {
					const first = rows.find((row) => typeof row.error === "string" && row.error !== "") ?? rows[0];
					return sendJson(res, 502, {
						ok: false,
						runId,
						sessionId,
						count: checked.count,
						voices: checked.voices,
						promptIds,
						rows,
						error: first?.error ?? "没有任何音色产出音频",
					});
				}
				sendJson(res, 200, {
					ok: true,
					runId,
					sessionId,
					/* the app-side correlation key: the card that pressed 确认 matches its own rows off
					   `rows[]` (voice/round/promptId/files), and tmp/<sessionId>/tts is where the same files
					   show up in the 资产 panel. */
					matrix: { voices: checked.voices.length, count: checked.count, rows: checked.rows.length },
					voices: checked.voices,
					count: checked.count,
					promptIds,
					files: landed.flatMap((row) => row.files),
					rows,
				});
			}, "POST /comfyui/tts/run"),
		}),
	);
}
