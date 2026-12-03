import { join } from "node:path";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { MAX_GRAPH_BODY_BYTES, ROUTE_BASE, guardedRegister, readJsonBody, sendError, sendJson } from "../http.js";
import {
	MAX_SKILL_BODY_BYTES,
	MAX_SKILL_FILE_BYTES,
	NAME_RE,
	ORDER_STEP,
	PARAM_OPTIONS,
	UPSCALE_MAX,
	UPSCALE_MIN,
	WORKFLOW_KINDS,
	WorkflowValidationError,
	autoBind,
	checkBindings,
	detectRewriteChain,
	extractPlaceholders,
	findCandidates,
	isApiGraph,
	isUtf8PlainText,
	mainImageSizeEntryFields,
	multiImageEntryFields,
	normalizeSkillText,
	opaqueNodesOf,
	orderEntries,
	rewriteBypassEntryFields,
	rewriteSavePaths,
} from "../workflows.js";
import { detectTwoPass, twoPassBadges } from "../twopass.js";
import { detectFamily } from "../families.js";
import { deriveSlots } from "../slots.js";
/* SPEC per-workflow megapixel / 重抽数 (0.6.0 需求⑦): the validator and the resolver both come
   from lib/settings.js — the panel row, comfy_inspect, the catalogue and the run time therefore
   answer a settings question with ONE rule set. SettingsValidationError is a route-level 400, just
   like WorkflowValidationError (an out-of-range number is refused, never quietly clamped). */
import { DEFAULT_PRESET_BASE, PRESET_BASE_ENV, SettingsValidationError, effectiveEntrySettings, sanitizePresetBase } from "../settings.js";

/* Workflow-tab routes: GET /comfyui/workflows, /analyze, /save, /delete, /graph,
   plus the tags/order/rename/skill routes of SPEC-workflow-tags.md (§2, §2a, §4). */

/**
 * SPEC-video-twopass.md §6: the panel badges an entry from its own graph — the same rule the
 * runtime applies (`detectTwoPass`), so a badge and the actual run can never disagree. Badges
 * come from t16's `twoPassBadges` (["二采"] / ["二采","latent保存"]). Defensive: an entry whose
 * graph cannot be read just reports the negative pair instead of breaking the list.
 */
export function twoPassEntryFields(graph) {
	try {
		const info = detectTwoPass(graph);
		return { twoPass: info.twoPass === true, latentReserve: info.latentReserve === true, badges: twoPassBadges(info) };
	} catch {
		return { twoPass: false, latentReserve: false, badges: [] };
	}
}

/**
 * F-04 (t10 repair): /workflows/save used to store `defaults` verbatim, so an out-of-range
 * `defaults.upscale` (the panel's own number input used to accept a hand-typed 99 or 0) landed in
 * the store and only blew up at run time — lib/workflows.js:618 throws
 * `upscale must be a number 1–4 (got …)` AFTER a generation was already wasted. Reject it at the
 * door with the same yardstick the run time uses (UPSCALE_MIN / UPSCALE_MAX from lib/workflows.js:88-89,
 * the same pair PARAM_OPTIONS.upscale publishes), naming the key and the range in the 400 body.
 * Number() coercion mirrors lib/workflows.js:617 so the door and the run time can never disagree
 * about what counts as a number.
 * Other defaults keys (steps / cfg / duration …) are deliberately NOT policed here: their legal
 * domain belongs to the specific node, and the plugin's opt-in step limits are a separate
 * tool-boundary concern (tests/verify-rebuilt-a-limits.mjs §10 pins that they do not touch defaults).
 */
const DEFAULTS_RANGE_KEYS = { upscale: [UPSCALE_MIN, UPSCALE_MAX] };

export function assertStorableDefaults(defaults) {
	if (defaults === undefined || defaults === null) return;
	if (typeof defaults !== "object" || Array.isArray(defaults)) throw new WorkflowValidationError('defaults must be a JSON object like {"steps": 25}');
	for (const [key, [min, max]] of Object.entries(DEFAULTS_RANGE_KEYS)) {
		const value = defaults[key];
		if (value === undefined) continue;
		const number = Number(value);
		if (!Number.isFinite(number) || number < min || number > max) {
			throw new WorkflowValidationError(`defaults.${key} must be a number ${min}–${max} (got ${JSON.stringify(value)})`);
		}
	}
}

/** The public row shape carries only the two persisted multi-image keys. `multiImageGeneric` is an
 * inspect-internal hint (it only chooses the wording of the note) and must never leak into a JSON
 * response: callers branch on documented fields, not on a transient implementation detail. */
function multiImagePublicFields(graph, kind) {
	const fields = multiImageEntryFields(graph, kind);
	return fields.multiImageInput === true ? { multiImageInput: true, imageSlotMax: fields.imageSlotMax } : {};
}

/** GET-row shape for a stored entry (also the save / meta reply). */
export function storeRow(wfStore, meta, config, settingsStore = null) {
	// `config` feeds settingsEffective below (the global half of the answer); the yaml tier is gone.
	const graph = wfStore.graphOf(meta.name);
	// t1 (requirement 12 root cause): the panel used to guess what an entry can
	// take from `placeholders` alone, which is empty for every store graph that
	// binds widgets directly (krea2-t2i, minimax-h3-video, qwen21-edit4slot) —
	// so the aspectRatio control stayed enabled and the value vanished. `slots`
	// is the union of both surfaces in authoring order and `family` picks the
	// glass card; both are computed here so no consumer re-derives them.
	const slots = deriveSlots(graph, meta.bindings);
	/* SPEC 0.6.2 (t30) 改写链旁路: `rewriteBypass` is the metadata the editor needs (null = this entry
	   has no rewrite chain, i.e. 0.6.1 behaviour byte-for-byte). The row answers from the GRAPH — the
	   same input the run time decides from — so the panel can never be shown a chain the run will not
	   cut: an entry stored before 0.6.2 carries no stamped record, and its row would otherwise keep
	   offering a dead knob until the user re-saved it. The bindings are filtered here because a prompt
	   binding written under the 0.6.1 rules points at the chain's ROOT string (R18's back-trace
	   binding): that node is deleted when the run submits, so leaving the knob lit would promise the
	   user a control that silently stops existing at run time. The run time re-hangs `prompt` on the
	   plugin's own injected node, whose id is not in the stored graph. */
	const bypass = rewriteBypassEntryFields(graph).rewriteBypass;
	const bypassCut = new Set(bypass?.chain ?? []);
	return {
		name: meta.name,
		kind: meta.kind,
		source: "store",
		family: detectFamily({ name: meta.name, kind: meta.kind, graph }),
		slots,
		defaults: meta.defaults,
		bindings: bypassCut.size === 0 ? meta.bindings : meta.bindings.filter((binding) => !bypassCut.has(String(binding?.node ?? ""))),
		rewriteBypass: bypass,
		placeholders: graph === null ? [] : extractPlaceholders(graph),
		updatedAt: meta.updatedAt,
		// SPEC-workflow-tags.md §1: the panel edits these three in place
		tags: meta.tags,
		order: meta.order,
		skill: meta.skill,
		/* SPEC per-workflow megapixel / 重抽数 (0.6.0 需求⑦) — the two answers C3 renders side by side:
		   `settingsRaw` is verbatimly what the entry stores (null = the key is absent = follow the
		   global settings, which is how every 0.5.0 entry behaves), and `settingsEffective` is the
		   resolved {mp, count, source} for THIS entry's kind — the very precedence the run time applies
		   (tool arg > entry > global, video count pinned at 1), so the panel can never show a number
		   the generation will not use. `defaults` keeps its 0.5.0 meaning (per-entry NODE defaults);
		   these two are a different thing and the names say so. `settingsStore` is optional so the
		   existing three-argument callers and tests keep working and simply get the global half from
		   the raw config values.
		   R2 C3-B (t16): a kind with no megapixel figure answers `mp: null` (lib/settings.js
		   kindTakesEntryMp — outpaint sizes off the base image, tts has no pixels), and it does so even
		   when that entry stores an mp: `settingsRaw` stays a faithful read-back of the stored key while
		   `settingsEffective.mp` says "not applicable". That null IS the field the edit page hides its mp
		   control behind; the panel must not re-derive applicability from the kind on its own. */
		settingsRaw: meta.settings ?? null,
		settingsEffective: effectiveEntrySettings(settingsStore, config ?? {}, meta),
		...twoPassEntryFields(graph),
		/* T3 (0.6.0): 「基于主图尺寸」 rides the same graph read — the panel row, comfy_inspect and the
		   model catalogue all answer from mainImageSizeOf, so a size-controllable entry can never be
		   marked in one surface and not another. `mainImageSized` is always present (a consumer branches
		   on a boolean, never on prose); the Chinese note only when true. */
		...mainImageSizeEntryFields(graph),
		/* 0.8.6 R6 (t16 需求6): derived from the graph on every read, exactly like mainImageSized,
		   so an entry imported before the marker existed still advertises its extra image slots
		   without a migration. The public row only carries the two documented keys
		   (multiImageInput/imageSlotMax); inspect re-derives its transient generic hint from the
		   graph, so `multiImageGeneric` never reaches a panel/list/meta response or index.json. */
		...multiImagePublicFields(graph, meta.kind),
	};
}


/* ---- 0.8.6 需求④: the preset skill file, keyed by kind + model family ----------------------
 * A card without its own prompt-skill asks the public mirror (github-export/, published as
 * mugencomic/dsh-comfyui) for one written for its MODEL FAMILY. The file name is a fixed
 * convention — presets/skills/<kind>/<family>.md — so a preset needs no registry, no index and no
 * plugin release: dropping a file in github-export/presets/skills/ makes it appear on the matching
 * card. The base is overridable (settings.presetSkillBaseUrl, or DSH_COMFYUI_PRESET_BASE) because
 * an offline suite has to point this at a local fake server, and never at the network.
 */
const PRESET_TIMEOUT_MS_MAX = 15_000;
const PRESET_TIMEOUT_ENV = "DSH_COMFYUI_PRESET_TIMEOUT_MS";

/* ---- R3 安全收口 (0.8.6, t13): the OUTBOUND side of a preset fetch ---------------------------
 * A preset fetch is the one place this plugin opens a socket because a FILE told it to. Three of
 * the t12 review findings say the same thing in different words: the fetch trusted its base. The
 * rules below are the answer, and they re-run on EVERY hop:
 *   F1  the base can no longer come from an import package (NON_IMPORTABLE_SETTING_KEYS in
 *       lib/settings.js), and even an explicit base must name a host this plugin is allowed to
 *       reach: http(s) only, no userinfo, never an address that is loopback / RFC1918 / link-local
 *       (the cloud metadata endpoint 169.254.169.254 lives in that range) / ULA / CGNAT. A host
 *       NAME is resolved with dns.lookup first and judged by the addresses it answers with, so a
 *       name that points at 127.0.0.1 is refused; a name that resolves to NOTHING is refused too —
 *       a resolver failure is not evidence of a public host, so the gate fails closed.
 *   F3  a redirect is re-judged, never blindly followed: cross-host 301/302/307/308 stops right
 *       there, same-host hops are allowed at most 3, and every hop goes through the gate again
 *       (the address a name resolves to can change between hops — that IS DNS rebinding).
 *   F2  the response body is streamed against a BYTE ceiling, so an oversized answer costs the
 *       ceiling and not the machine's memory.
 * One escape hatch exists: DSH_COMFYUI_PRESET_ALLOW_HOSTS, a host-NAME list allowed to sit on a
 * private address (an offline suite's fake upstream, a LAN mirror). It is the same trusted tier as
 * DSH_COMFYUI_PRESET_BASE — an environment variable an import package cannot set — and it is empty
 * by default, which is what makes the production gate fully closed. */
const PRESET_RESPONSE_BYTES_NOMINAL = 512 * 1024;
/** Hard ceiling: a preset bigger than the skill-file cap can never be stored, so reading past that
 *  cap is pure cost. The 512 KiB nominal default therefore clamps down to MAX_SKILL_FILE_BYTES.
 *  Both constants are exported for the suite — a cap nobody can test is a cap nobody keeps — and
 *  PRESET_ALLOW_HOSTS_ENV is exported as a NAME so the test can pin that the hatch lives ONLY here,
 *  never as a settings key an import package can carry. */
export const PRESET_MAX_RESPONSE_BYTES = Math.min(PRESET_RESPONSE_BYTES_NOMINAL, MAX_SKILL_FILE_BYTES);
export const PRESET_MAX_SAME_HOST_REDIRECTS = 3;
export const PRESET_ALLOW_HOSTS_ENV = "DSH_COMFYUI_PRESET_ALLOW_HOSTS";

/** The fetch budget, capped at the contract's 15 s. The env tier only ever LOWERS it: a suite that
 *  wants to watch a timeout fire needs a 300 ms cliff, and no caller should ever wait longer here. */
function presetTimeoutMs() {
	const raw = Number(process.env[PRESET_TIMEOUT_ENV]);
	if (!Number.isFinite(raw) || raw <= 0) return PRESET_TIMEOUT_MS_MAX;
	return Math.min(Math.round(raw), PRESET_TIMEOUT_MS_MAX);
}

/** Base for every preset URL: settings store → environment → the public mirror. The settings tier is
 *  what the user edits (it exports and imports with the rest of the settings); the env tier is what
 *  makes an offline run possible. A settings store that is missing entirely (tests wire the workflow
 *  routes without one) still gets a working base. */
function presetBaseOf(settings) {
	if (settings !== null && typeof settings.resolvePresetBaseUrl === "function") {
		try {
			const resolved = settings.resolvePresetBaseUrl();
			if (typeof resolved === "string" && resolved !== "") return resolved;
		} catch {
			// a settings file that cannot be read must not cost the user their preset probe
		}
	}
	return sanitizePresetBase(process.env[PRESET_BASE_ENV] ?? "") ?? DEFAULT_PRESET_BASE;
}

/** Which preset file this card maps to: its own kind lower-cased for the path, and the family
 *  detectFamily reports for THAT entry's graph — the same call the panel badge and inspect make, so
 *  a probe and the badge the user can see can never disagree. */
function presetTargetOf(wfStore, settings, meta) {
	const kind = String(meta.kind).toLowerCase();
	let graph = null;
	try {
		graph = wfStore.graphOf(meta.name);
	} catch {
		graph = null;
	}
	const family = detectFamily({ name: meta.name, kind: meta.kind, graph });
	return { kind, family, sourceUrl: `${presetBaseOf(settings)}presets/skills/${kind}/${family}.md` };
}

/** FAMILIES entries the mirror deliberately publishes NOTHING for (F4). `blank` is not a model
 *  family at all — it is what detectFamily answers when it cannot name the model — so a probe for it
 *  would fire a request whose answer is known in advance. Declared here (not in families.js) because
 *  it is a property of the MIRROR, not of the detection rules. */
const PRESET_UNPUBLISHED_FAMILIES = Object.freeze(new Set(["blank"]));

/** Non-null when this family will never have a preset: the reason the drawer shows, already worded
 *  for the user. Both preset routes check it BEFORE any network work. */
function presetFamilyShortCircuit(family) {
	if (PRESET_UNPUBLISHED_FAMILIES.has(String(family)) !== true) return null;
	return `模型家族未识别（family=${family}）：预设镜像不发布这一族的文件，联网之前就已判定不可用`;
}

/** Host identity for the cross-host redirect rule: the URL hostname, lower-cased, IPv6 brackets
 *  stripped. Deliberately a string comparison — a redirect to a CNAME of the same host is still a
 *  different NAME, and the gate re-judges it, which is the safe reading of a hop. */
function hostKeyOf(url) {
	return String(url?.hostname ?? "").toLowerCase().replace(/[\[\]]/gu, "");
}

/** Operator-set list of host NAMES allowed to sit on a private address (see the block note above).
 *  Read per call, never cached: the list is a deployment switch, and a cached copy would outlive the
 *  operator's decision to tighten it. */
function presetAllowedHosts() {
	const out = new Set();
	for (const token of String(process.env[PRESET_ALLOW_HOSTS_ENV] ?? "").split(/[\s,;]+/u)) {
		const host = token.trim().toLowerCase();
		if (host !== "") out.add(host);
	}
	return out;
}

/**
 * True for every address this plugin must never open a socket to. Judged on the literal address,
 * after an IPv4-mapped IPv6 form is unwrapped (::ffff:127.0.0.1 is the classic filter bypass). An
 * address the parser does not understand answers TRUE as well: an unknown shape is not proof that a
 * host is public, and a gate that fails open is a gate nobody passes through.
 */
function isPrivateAddress(address) {
	const raw = String(address ?? "").trim();
	const version = isIP(raw);
	if (version === 4) {
		const parts = raw.split(".").map((part) => Number(part));
		const [a, b] = parts;
		if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return true;
		if (a === 0) return true;                          // 0.0.0.0/8 = "this host"
		if (a === 127) return true;                        // loopback
		if (a === 10) return true;                         // RFC1918
		if (a === 172 && b >= 16 && b <= 31) return true;  // RFC1918
		if (a === 192 && b === 168) return true;           // RFC1918
		if (a === 169 && b === 254) return true;           // link-local, incl. the 169.254.169.254 metadata endpoint
		if (a === 100 && b >= 64 && b <= 127) return true; // RFC6598 CGNAT, which carrier NAT shares with a home box
		return false;
	}
	if (version === 6) {
		const lower = raw.toLowerCase();
		const mapped = /^::ffff:((?:\d{1,3}\.){3}\d{1,3})$/u.exec(lower);
		if (mapped !== null) return isPrivateAddress(mapped[1]);
		if (lower === "::" || lower === "::1") return true;                       // unspecified + loopback
		const first = Number.parseInt(lower.split(":")[0] ?? "", 16);
		if (!Number.isFinite(first)) return true;
		if ((first & 0xfe00) === 0xfc00) return true;      // fc00::/7 unique-local
		if ((first & 0xffc0) === 0xfe80) return true;      // fe80::/10 link-local
		if (lower.startsWith("2001:0")) return true;       // Teredo (2001::/32) + documentation (2001:db8::/32)
		return false;
	}
	return true;
}

/**
 * Where may this URL land? Answers {ok:true, host} or {ok:false, reason} — a reason STRING, never a
 * throw, because a refused source is a drawer state the user reads, not a plugin fault. The order is
 * the order of cheapness: shape, then the operator's allow-list, then a literal IP, and only a NAME
 * that survived all of those costs a lookup. Every hop of a fetch calls this again, so a name that
 * answers differently the second time (DNS rebinding) is caught by the same code.
 */
async function assertPresetHostAllowed(rawUrl) {
	let url;
	try {
		url = new URL(String(rawUrl));
	} catch {
		return { ok: false, reason: `源地址不是合法 URL：${String(rawUrl).slice(0, 120)}` };
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return { ok: false, reason: `只允许 http/https，这里的协议是 ${url.protocol}` };
	}
	if (url.username !== "" || url.password !== "") {
		return { ok: false, reason: "源地址不能带用户名/密码（userinfo 常被用来伪装主机名）" };
	}
	const host = hostKeyOf(url);
	const hostLabel = url.hostname;
	if (host === "") return { ok: false, reason: "源地址没有主机名" };
	if (presetAllowedHosts().has(host) === true) return { ok: true, host };
	if (isIP(host) !== 0) {
		if (isPrivateAddress(host) === true) {
			return { ok: false, reason: `主机 ${hostLabel} 是回环/私网/链路本地地址（${host}）：预设源不能是本机或内网` };
		}
		return { ok: true, host };
	}
	let rows;
	try {
		rows = await dnsLookup(host, { all: true, verbatim: true });
	} catch (error) {
		const detail = error?.code ?? (error instanceof Error ? error.message : String(error));
		return { ok: false, reason: `主机 ${hostLabel} 解析失败（${detail}）：解析不出地址就不去联网` };
	}
	if (Array.isArray(rows) !== true || rows.length === 0) {
		return { ok: false, reason: `主机 ${hostLabel} 没有解析到任何地址：解析不出地址就不去联网` };
	}
	for (const row of rows) {
		const address = typeof row?.address === "string" ? row.address : "";
		if (isPrivateAddress(address) === true) {
			return { ok: false, reason: `主机 ${hostLabel} 解析到内网地址 ${address || "(空)"}：拒绝` };
		}
	}
	return { ok: true, host, address: rows[0]?.address ?? null };
}

/** Release a body we are not going to read (a redirect's stub page) without ever throwing from a
 *  stream the upstream already closed. */
async function drainBody(response) {
	try {
		if (typeof response?.body?.cancel === "function") await response.body.cancel();
	} catch { /* the upstream closed under us: nothing to release */ }
}

/** Cancel a reader without ever throwing from a stream that is already gone. */
async function cancelReader(reader) {
	try {
		await reader.cancel();
	} catch { /* the upstream closed under us */ }
}

/**
 * F2: pull a response body under a BYTE ceiling. The old code handed the whole answer to the
 * platform's body reader and only then compared, so the ceiling bounded the DECISION and not the
 * COST — a 24 MiB body was fully resident in memory before anything refused it. Here the stream is
 * read chunk by chunk and cancelled the instant the running total passes the ceiling, so an
 * oversized upstream costs the ceiling and a few milliseconds, not the machine's memory.
 */
async function readCappedBody(response, capBytes) {
	const stream = response?.body;
	if (stream === null || stream === undefined) return { ok: true, buffer: Buffer.alloc(0) };
	if (typeof stream.getReader !== "function") {
		return { ok: false, reason: "上游响应体形状不认识（不是可读流）" };
	}
	const reader = stream.getReader();
	const chunks = [];
	let total = 0;
	for (;;) {
		let item;
		try {
			item = await reader.read();
		} catch (error) {
			await cancelReader(reader);
			return { ok: false, reason: `读取响应失败：${error instanceof Error ? error.message : String(error)}` };
		}
		if (item?.done === true) break;
		const piece = Buffer.isBuffer(item?.value) ? item.value : Buffer.from(item?.value ?? new Uint8Array());
		total += piece.length;
		if (total > capBytes) {
			await cancelReader(reader);
			return {
				ok: false,
				oversize: true,
				bytesRead: total,
				reason: `预设文件超过 ${capBytes} bytes（技能文件上限），已在第 ${total} 字节处中止读取`,
			};
		}
		chunks.push(piece);
	}
	return { ok: true, buffer: Buffer.concat(chunks) };
}

/**
 * Fetch one preset file. Every failure — a base this plugin refuses to reach, an HTTP 404, an
 * unreachable host, a timeout, an oversize body, a non-UTF-8 body, an EMPTY body — comes back as
 * {ok:false, reason, routeStatus} and never throws, because the caller renders a failed probe as
 * available:false (a drawer state, not a plugin fault) and a failed import as a named 4xx/502
 * (契约③: 404 / 网络失败 / 超时都返回 available:false，不是 500). routeStatus is the status the import
 * route should answer with: 404 for an upstream miss, 400 for a body that is not a preset at all,
 * 502 for everything network-shaped. The encoding check is a FATAL TextDecoder rather than
 * Buffer.toString("utf8"), which silently turns a GBK file into U+FFFD: a skill full of replacement
 * characters is exactly what must not reach the model.
 */
async function fetchPresetFile(sourceUrl) {
	const timeoutMs = presetTimeoutMs();
	// F2, the second half: a BYTE cap that only exists in our accounting is a promise we cannot keep
	// against a slow-drip upstream. The controller is ours, so when the running total passes the cap
	// we abort the REQUEST, not just our read loop — the upstream then sees the connection close.
	const controller = new AbortController();
	// ONE budget for the whole walk, not one per hop: a redirect chain must not buy itself 3 × 15 s.
	// AbortSignal.any keeps the timeout tier (the contract's 15 s cliff the suites pin) and adds ours.
	const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
	let current = String(sourceUrl);
	let hops = 0;
	for (;;) {
		const gate = await assertPresetHostAllowed(current);
		if (gate.ok !== true) {
			return { ok: false, routeStatus: 502, reason: `预设源被拒：${gate.reason}` };
		}
		let response;
		try {
			response = await fetch(current, {
				method: "GET",
				// F3: manual, so WE decide whether a hop is followable. "follow" handed that decision to
				// whatever the first answer said, including a hop to a different host and to a private IP.
				redirect: "manual",
				signal,
				headers: { accept: "text/markdown, text/plain;q=0.9, */*;q=0.5" },
			});
		} catch (error) {
			return { ok: false, routeStatus: 502, reason: `拉取失败（${timeoutMs}ms 超时上限，已走 ${hops} 跳）：${error instanceof Error ? error.message : String(error)}` };
		}
		if (response.status >= 300 && response.status < 400) {
			const location = response.headers.get("location");
			await drainBody(response);
			const from = hostKeyOf(new URL(current));
			if (typeof location !== "string" || location === "") {
				return { ok: false, routeStatus: 502, reason: `上游回 HTTP ${response.status} 但没有 Location 头，无法跟随` };
			}
			let next;
			try {
				next = new URL(location, current);
			} catch {
				return { ok: false, routeStatus: 502, reason: `Location 头不是可用 URL：${String(location).slice(0, 120)}` };
			}
			if (next.protocol !== "http:" && next.protocol !== "https:") {
				return { ok: false, routeStatus: 502, reason: `重定向指向 ${next.protocol}：只走 http/https，不跟随` };
			}
			const to = hostKeyOf(next);
			if (to !== from) {
				return { ok: false, routeStatus: 502, reason: `跨主机重定向不跟随（${from} → ${to}，HTTP ${response.status}）` };
			}
			hops += 1;
			if (hops > PRESET_MAX_SAME_HOST_REDIRECTS) {
				return { ok: false, routeStatus: 502, reason: `同主机重定向超过 ${PRESET_MAX_SAME_HOST_REDIRECTS} 跳（重定向环？），已停手` };
			}
			current = next.toString();
			continue;
		}
		if (response.status === 404) return { ok: false, httpStatus: 404, routeStatus: 404, reason: "上游没有这个家族级预设（HTTP 404）" };
		if (response.ok !== true) return { ok: false, httpStatus: response.status, routeStatus: 502, reason: `上游返回 HTTP ${response.status}` };
		// F2, the cheap half: a declared Content-Length over the ceiling refuses an unbounded response
		// before a single byte of it is read (a chunked answer declares nothing, so the byte cap below
		// is the one that catches those — both halves are needed, neither one alone is the gate).
		const declared = Number(response.headers.get("content-length"));
		if (Number.isFinite(declared) === true && declared > PRESET_MAX_RESPONSE_BYTES) {
			await drainBody(response);
			controller.abort();
			return {
				ok: false,
				routeStatus: 502,
				oversize: true,
				reason: `上游声明的正文有 ${declared} bytes，超过 ${PRESET_MAX_RESPONSE_BYTES} bytes（技能文件上限），未读取即中止`,
			};
		}
		const read = await readCappedBody(response, PRESET_MAX_RESPONSE_BYTES);
		if (read.ok !== true) {
			if (read.oversize === true) controller.abort();
			return { ok: false, routeStatus: 502, reason: read.reason, oversize: read.oversize === true };
		}
		let decoded;
		try {
			decoded = new TextDecoder("utf-8", { fatal: true }).decode(read.buffer);
		} catch {
			return { ok: false, routeStatus: 502, reason: "预设文件不是合法 UTF-8 文本" };
		}
		const text = normalizeSkillText(decoded);
		if (!isUtf8PlainText(text)) return { ok: false, routeStatus: 502, reason: "预设正文含 NUL 字节或落单的代理对" };
		/* F5: an empty (or whitespace-only) answer is not a preset. Storing it would leave the card
		   looking "configured" with a 0-byte file that reads as nothing at all to the model — a silent
		   downgrade the user cannot see from the drawer. 400 names the upstream's fault; nothing is
		   written. (This is the one failure whose status is NOT 502: an empty file is a shape error in
		   the payload, not a network fault, and the client should not retry it.) */
		if (text.trim() === "") {
			return { ok: false, empty: true, routeStatus: 400, reason: "上游回的是空正文（或只有空白字符），不落成一份空技能文件" };
		}
		return { ok: true, bytes: Buffer.byteLength(text, "utf8"), text };
	}
}


/**
 * Register the five /comfyui/workflows* routes. Each register() call is wrapped in a
 * thunk inside ctx.effect — register() returns a disposer, so handing it over bare
 * would revoke the route immediately (see the note in the progress-routes block).
 *
 * `settings` (0.6.0 需求⑦) is the settings store, so every row this API answers can carry the
 * entry's effective megapixel / 重抽数 next to its raw override. It is optional only so a bare
 * store (tests, partial wiring) still serves rows — the global half then comes from `config`.
 */
export function registerWorkflowRoutes(ctx, webServer, config, wfStore, settings = null) {
	const kindOrError = (value) => (WORKFLOW_KINDS.includes(value) ? value : null);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows`,
			handler: async (req, res) => {
				if (req.method !== "GET") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const entries = [];
				for (const meta of wfStore.list()) {
					entries.push(storeRow(wfStore, meta, config, settings));
				}
				sendJson(res, 200, { entries: orderEntries(entries) });
			},
		}),
	);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/analyze`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res, MAX_GRAPH_BODY_BYTES);
				if (parsed === null) return;
				const kind = kindOrError(parsed?.kind);
				if (kind === null) {
					sendError(res, 400, `kind must be one of ${WORKFLOW_KINDS.join(" | ")}`);
					return;
				}
				let graph = parsed.graph;
				if (typeof graph === "string") {
					try {
						graph = JSON.parse(graph);
					} catch (error) {
						sendError(res, 400, `graph is not valid JSON: ${error instanceof Error ? error.message : error}`);
						return;
					}
				}
				if (!isApiGraph(graph)) {
					sendError(res, 400, "graph must be a ComfyUI API-format object — export it with ComfyUI's \"Save (API format)\", and give every node an inputs object. A node may omit class_type: that is how ComfyUI exports a custom node this install does not have, and the plugin keeps it and refuses to run it. An empty graph ({}) is not a workflow.");
					return;
				}
				// §3 (SPEC-assets.md): report what loading this graph through the plugin would
				// rewrite, so the panel can show it before the user commits to storing it.
				const rewrites = config.rewriteSavePath === false ? [] : rewriteSavePaths(structuredClone(graph)).rewrites;
				// t29: the ids of the nodes ComfyUI exported without class_type (custom nodes this
				// install is missing). Importing is allowed on purpose — the user can open the entry and
				// delete or fix them — but the answer says out loud which nodes will never run, so a
				// future panel pass can flag them instead of leaving it to devtools.
				const opaqueNodes = opaqueNodesOf(graph);
				// SPEC 0.6.2 (t30): the analysis route also answers the bypass question for a graph that
				// is still being edited (not yet stored), so the panel can say 「这条改写链会在运行时被
				// 旁路」 before the user commits. findCandidates / autoBind above already act on the same
				// detection, so the candidate list and this field can never disagree about who owns
				// `prompt`. null = no chain, i.e. 0.6.1 behaviour byte-for-byte.
				const bypassInfo = detectRewriteChain(graph);
				// 0.2.1: the panel's preset controls (aspect ratio select, multiplier/step
				// number inputs) need the node's own value ranges — ship them with the analysis.
				sendJson(res, 200, { candidates: findCandidates(graph, kind), bindings: autoBind(graph, kind), rewrites, opaqueNodes, rewriteBypass: bypassInfo.detected ? bypassInfo : null, options: PARAM_OPTIONS, ...multiImagePublicFields(graph, kind) });
			},
		}),
	);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/save`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res, MAX_GRAPH_BODY_BYTES);
				if (parsed === null) return;
				try {
					if (!isApiGraph(parsed.graph)) {
						throw new WorkflowValidationError("graph must be a ComfyUI API-format object — export it with ComfyUI's \"Save (API format)\", and give every node an inputs object. A node may omit class_type: that is how ComfyUI exports a custom node this install does not have, and the plugin keeps it and refuses to run it. An empty graph ({}) is not a workflow.");
					}
					// §3 (SPEC-assets.md): store the graph the plugin will actually run, i.e. with
					// its save prefix already redirected into the asset store (opt-out: profile
					// rewriteSavePath=false). The client's copy is left untouched.
					const graph = config.rewriteSavePath === false ? parsed.graph : rewriteSavePaths(structuredClone(parsed.graph)).graph;
					const violations = checkBindings(graph, parsed.bindings);
					if (violations.length > 0) throw new WorkflowValidationError(`bindings are not applicable to this graph: ${violations.join("; ")}`);
					assertStorableDefaults(parsed.defaults);
					// SPEC per-workflow megapixel / 重抽数 (0.6.0 需求⑦): an OMITTED `settings` keeps
					// whatever the entry already stores — re-saving a graph (the panel's save button)
					// must not silently reset an override the user set in the workflow editor. A
					// supplied value is validated by lib/settings.js and an invalid one answers 400
					// rather than being clamped; the store runs that check before it touches any file,
					// so a rejected save leaves the entry exactly as it was.
					const saved = wfStore.save({ name: parsed.name, kind: parsed.kind, graph, bindings: parsed.bindings ?? [], defaults: parsed.defaults ?? {}, settings: parsed.settings });
					sendJson(res, 200, storeRow(wfStore, saved, config, settings));
				} catch (error) {
					// both validators are client-correctable: a bad binding, a bad defaults range or an
					// out-of-window megapixel / 重抽数 all answer 400 with the offending value named.
					if (error instanceof WorkflowValidationError || error instanceof SettingsValidationError) sendError(res, 400, error.message);
					else sendError(res, 500, error instanceof Error ? error.message : String(error));
				}
			},
		}),
	);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/delete`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res);
				if (parsed === null) return;
				const name = parsed?.name;
				if (typeof name !== "string" || name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				if (!wfStore.remove(name)) {
					sendError(res, 404, `no stored workflow '${name}'`);
					return;
				}
				sendJson(res, 200, { deleted: name });
			},
		}),
	);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/graph`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res);
				if (parsed === null) return;
				const name = parsed?.name;
				if (typeof name !== "string" || name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				const stored = wfStore.get(name);
				if (stored !== null) {
					const graph = wfStore.graphOf(name);
					if (graph === null) {
						sendError(res, 404, `stored workflow '${name}' has no readable graph file (expected ${join(wfStore.dir, stored.file)})`);
						return;
					}
					// The panel opens this route when it edits one entry, so it gets the
					// same family/slots the list route publishes — one derivation, no
					// second place that can disagree about what an entry can take.
					sendJson(res, 200, {
						name: stored.name,
						kind: stored.kind,
						source: "store",
						family: detectFamily({ name: stored.name, kind: stored.kind, graph }),
						slots: deriveSlots(graph, stored.bindings),
						// SPEC per-workflow megapixel / 重抽数 (0.6.0 需求⑦): the editor opens THIS route
						// for one entry, so it gets the same two settings answers the list route publishes
						// (raw override + effective {mp,count,source}) instead of re-deriving them — the
						// checkbox can then show the stored state and the current number in one fetch.
						settingsRaw: stored.settings ?? null,
						settingsEffective: effectiveEntrySettings(settings, config ?? {}, stored),
						// SPEC 0.6.2 (t30): the editor route carries the same bypass answer the list route
						// publishes — derived from this graph, so the panel can grey out the chain's knobs
						// while the user is looking at this one entry (null = no rewrite chain).
						rewriteBypass: rewriteBypassEntryFields(graph).rewriteBypass,
						graph,
					});
					return;
				}
				sendError(res, 404, `no stored workflow named '${name}'`);
			},
		}),
	);

	/* ---- SPEC-workflow-tags.md §2: drag/reorder writes order = (index + 1) * 10 ---------- */
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/order`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res);
				if (parsed === null) return;
				const kind = kindOrError(parsed?.kind);
				if (kind === null) {
					sendError(res, 400, `kind must be one of ${WORKFLOW_KINDS.join(" | ")}`);
					return;
				}
				if (!Array.isArray(parsed?.names)) {
					sendError(res, 400, "names must be an array of workflow names");
					return;
				}
				const updated = [];
				const ignored = [];
				parsed.names.forEach((name, index) => {
					const meta = typeof name === "string" ? wfStore.get(name) : null;
					if (meta !== null && meta.kind === kind) {
						const next = wfStore.updateMeta(name, { order: (index + 1) * ORDER_STEP });
						if (next === null) ignored.push(name);
						else updated.push({ name, order: next.order });
						return;
					}
					if (typeof name !== "string" || meta === null || meta.kind !== kind) {
						// unknown name, or a stored entry of ANOTHER kind — never drag it into this kind page
						ignored.push(typeof name === "string" ? name : String(name));
						return;
					}
				});
				sendJson(res, 200, { kind, updated, ignored });
			},
		}),
	);

	/* ---- SPEC-workflow-tags.md §2a: rename (graph + skill follow) ----------------------- */
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/rename`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res); // §2a: the payload is tiny → MAX_BODY_BYTES
				if (parsed === null) return;
				const from = parsed?.from;
				const to = parsed?.to;
				if (typeof from !== "string" || from === "" || typeof to !== "string" || to === "") {
					sendError(res, 400, "from and to are required");
					return;
				}
				if (!NAME_RE.test(to)) {
					sendError(res, 400, `to must match ${NAME_RE} (letters/digits start, then letters/digits/._-, max 64)`);
					return;
				}
				try {
					const renamed = wfStore.renameEntry(from, to);
					if (renamed === null) {
						if (wfStore.get(to) !== null) sendError(res, 409, `workflow '${to}' already exists`);
						else sendError(res, 404, `no stored workflow '${from}'`);
						return;
					}
					sendJson(res, 200, renamed);
				} catch (error) {
					sendError(res, 500, error instanceof Error ? error.message : String(error));
				}
			},
		}),
	);

	/* ---- SPEC-workflow-tags.md §2a: tags / order without touching the graph ------------- */
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/meta`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res);
				if (parsed === null) return;
				const name = parsed?.name;
				if (typeof name !== "string" || name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				try {
					// SPEC per-workflow megapixel / 重抽数 (0.6.0 需求⑦): `settings` is the third
					// partial-patch field of this route — the body may carry tags / order / settings and
					// any field it omits keeps its stored value. `settings: null` clears the override
					// (the entry goes back to following the global settings); an out-of-window or
					// malformed one is refused by lib/settings.js and answers 400 naming the value, and
					// a `tts` entry can never acquire an override here at all.
					const meta = wfStore.updateMeta(name, { tags: parsed?.tags, order: parsed?.order, settings: parsed?.settings });
					if (meta === null) {
						sendError(res, 404, `no stored workflow '${name}'`);
						return;
					}
					sendJson(res, 200, storeRow(wfStore, meta, config, settings));
				} catch (error) {
					if (error instanceof WorkflowValidationError || error instanceof SettingsValidationError) sendError(res, 400, error.message);
					else sendError(res, 500, error instanceof Error ? error.message : String(error));
				}
			},
		}),
	);

	/* ---- SPEC-workflow-tags.md §4: prompt-skill file (GET / POST / POST delete) --------- */
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/skill`,
			handler: async (req, res) => {
				if (req.method === "GET") {
					const query = new URL(req.url ?? "", "http://localhost");
					const name = query.searchParams.get("name") ?? "";
					if (name === "") {
						sendError(res, 400, "name is required");
						return;
					}
					const skill = wfStore.getSkill(name);
					if (skill === null) {
						sendError(res, 404, `no skill for workflow '${name}'`);
						return;
					}
					// `content` is the assignment's field name, `text` the SPEC's — answer both
					sendJson(res, 200, { name: skill.name, kind: skill.kind, path: skill.path, text: skill.text, content: skill.text });
					return;
				}
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				// §4: a skill body can outgrow the graph cap, so it gets its own one
				const parsed = await readJsonBody(req, res, MAX_SKILL_BODY_BYTES);
				if (parsed === null) return;
				const name = parsed?.name;
				if (typeof name !== "string" || name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				const kind = parsed?.kind === undefined ? null : kindOrError(parsed.kind);
				if (parsed?.kind !== undefined && kind === null) {
					sendError(res, 400, `kind must be one of ${WORKFLOW_KINDS.join(" | ")}`);
					return;
				}
				const text = parsed?.text ?? parsed?.content;
				if (typeof text !== "string") {
					sendError(res, 400, "text must be a string");
					return;
				}
				try {
					const meta = wfStore.get(name);
					if (meta === null) {
						sendError(res, 404, `no stored workflow '${name}'`);
						return;
					}
					if (kind !== null && kind !== meta.kind) {
						sendError(res, 400, `工作流 "${name}" 是 kind=${meta.kind}，请求要 kind=${kind}`);
						return;
					}
					const written = wfStore.putSkill(name, text);
					if (written === null) {
						sendError(res, 404, `no stored workflow '${name}'`);
						return;
					}
					sendJson(res, 200, { name: written.name, kind: written.kind, path: written.path, bytes: written.bytes });
				} catch (error) {
					if (error instanceof WorkflowValidationError) sendError(res, 400, error.message);
					else sendError(res, 500, error instanceof Error ? error.message : String(error));
				}
			},
		}),
	);

	/* ---- 0.8.6 需求④: preset skill file probe (GET) and import (POST) --------------------
	 * A card with no skill of its own asks the public mirror for one written for its MODEL FAMILY
	 * (kind + family, the family field the panel already shows), so the user gets the guidance
	 * without hand-uploading a file. Naming convention (fixed):
	 *     <base>presets/skills/<kind>/<family>.md
	 * The base comes from settings (presetSkillBaseUrl) or DSH_COMFYUI_PRESET_BASE and defaults to
	 * the public mirror — overridable because the offline test suite injects a local fake server
	 * and must never reach the network.
	 * Failure policy is deliberate: a 404, an unreachable host and a timeout are all the SAME kind
	 * of answer ("no preset for this card"), never a 500. A probe that errors is a normal state of
	 * the drawer, not a plugin fault.
	 * t13 (R3) adds refusals BEFORE any socket opens: a family the mirror publishes nothing for
	 * (blank) short-circuits, and a base pointing at loopback / private / link-local / a userinfo URL
	 * / a non-http scheme is refused with a reason. Nothing here changed the shape of a SUCCESS: the
	 * success reply still carries {available:true, kind, family, sourceUrl, bytes}. */
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/skill/preset`,
			handler: async (req, res) => {
				if (req.method !== "GET" && req.method !== "HEAD") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const query = new URL(req.url ?? "", "http://localhost");
				const name = query.searchParams.get("name") ?? "";
				if (name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				const meta = wfStore.get(name);
				if (meta === null) {
					sendError(res, 404, `no stored workflow '${name}'`);
					return;
				}
				const target = presetTargetOf(wfStore, settings, meta);
				/* F4: an unidentified family never reaches the network. The mirror publishes nothing for
				   `blank`, so the honest answer is available:false — decided before a DNS lookup and
				   before a socket, and in the SAME reply shape as any other "no preset" so the client
				   still renders one template. */
				const unpublished = presetFamilyShortCircuit(target.family);
				if (unpublished !== null) {
					sendJson(res, 200, {
						available: false,
						kind: target.kind,
						family: target.family,
						sourceUrl: target.sourceUrl,
						bytes: 0,
						reason: unpublished,
					});
					return;
				}
				const fetched = await fetchPresetFile(target.sourceUrl);
				if (fetched.ok !== true) {
					// `bytes: 0` keeps the reply shape identical on both branches (the client renders one template)
					sendJson(res, 200, {
						available: false,
						kind: target.kind,
						family: target.family,
						sourceUrl: target.sourceUrl,
						bytes: 0,
						reason: fetched.reason,
					});
					return;
				}
				sendJson(res, 200, {
					available: true,
					kind: target.kind,
					family: target.family,
					sourceUrl: target.sourceUrl,
					bytes: fetched.bytes,
				});
			},
		}),
	);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/skill/import-preset`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res, MAX_SKILL_BODY_BYTES);
				if (parsed === null) return;
				const name = parsed?.name;
				if (typeof name !== "string" || name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				const overwrite = parsed?.overwrite === true;
				const meta = wfStore.get(name);
				if (meta === null) {
					sendError(res, 404, `no stored workflow '${name}'`);
					return;
				}
				/* 409 BEFORE the network: an entry that already has a skill is a decision the user has
				   to make, and refusing early also means a refused call never spends a round-trip. */
				if (meta.skill !== null && overwrite !== true) {
					sendJson(res, 409, {
						error: `工作流 "${name}" 已有技能文件 ${meta.skill}（要覆盖请传 overwrite:true）`,
						path: meta.skill,
						kind: meta.kind,
					});
					return;
				}
				const target = presetTargetOf(wfStore, settings, meta);
				const unpublished = presetFamilyShortCircuit(target.family);
				if (unpublished !== null) {
					/* F4, import side: same rule as the probe, answered with the status this route already
					   uses for "there is no preset for this family" (404), so the client keeps rendering
					   one failure template instead of learning a new one. */
					sendJson(res, 404, {
						error: `预设技能导入失败：${unpublished}`,
						available: false,
						kind: target.kind,
						family: target.family,
						sourceUrl: target.sourceUrl,
						reason: unpublished,
					});
					return;
				}
				const fetched = await fetchPresetFile(target.sourceUrl);
				if (fetched.ok !== true) {
					/* The failure carries its own status now: upstream 404 ⇒ 404, a body that is not a
					   preset at all (F5: empty / whitespace-only) ⇒ 400, and everything network-shaped —
					   unreachable, timed out, a source the host gate refused, an oversize answer ⇒ 502.
					   The old code answered 502 for everything but a 404; the 400 branch is NEW and only
					   fires on the new refusal, so no existing caller's status changes. */
					sendJson(res, fetched.routeStatus ?? 502, {
						error: `预设技能导入失败：${fetched.reason}`,
						available: false,
						kind: target.kind,
						family: target.family,
						sourceUrl: target.sourceUrl,
						reason: fetched.reason,
					});
					return;
				}
				try {
					/* setSkill is the ONLY write path here: it re-runs the UTF-8 and size refusals, applies
					   the store's own normalization, creates skills/<kind>/<name>.md when the entry has no
					   skill yet, and points the entry's `skill` field at it (index.json update). */
					const written = wfStore.putSkill(name, fetched.text);
					if (written === null) {
						sendError(res, 404, `no stored workflow '${name}'`);
						return;
					}
					sendJson(res, 200, {
						ok: true,
						name: written.name,
						kind: written.kind,
						path: written.path,
						bytes: written.bytes,
						family: target.family,
						sourceUrl: target.sourceUrl,
						overwritten: overwrite && meta.skill !== null,
					});
				} catch (error) {
					if (error instanceof WorkflowValidationError) sendError(res, 400, error.message);
					else sendError(res, 500, error instanceof Error ? error.message : String(error));
				}
			},
		}),
	);

	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/workflows/skill/delete`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const parsed = await readJsonBody(req, res);
				if (parsed === null) return;
				const name = parsed?.name;
				if (typeof name !== "string" || name === "") {
					sendError(res, 400, "name is required");
					return;
				}
				const { found, deleted } = wfStore.delSkill(name);
				if (!found) {
					sendError(res, 404, `no skill for workflow '${name}'`);
					return;
				}
				// §4 + the t6 contract: deleting twice is not an error, it just reports nothing left
				sendJson(res, 200, { deleted: name, removed: deleted });
			},
		}),
	);
}

/* ------------------------------------------------------------------ */
/* asset store routes (SPEC-assets.md §5)                              */
/* ------------------------------------------------------------------ */

