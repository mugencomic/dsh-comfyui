import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SESSION_ID_UNSAFE, sessionIdOf } from "./assets.js";

/* 插件回执 (t22): the replayable record behind the 重抽 button.
 *
 * Why a store at all: a run the model fired by calling a tool never enters the
 * conversation as a tool card the user can act on (the user's own decision —
 * "重抽这一版" — is not a tool call the model made), so the client cannot offer a
 * re-run from the transcript. The plugin therefore snapshots every comfy_* tool
 * call the moment it starts, and the retry route replays that snapshot. The
 * receipts the replay leaves behind are what the client gallery renders — and since
 * t24 (F-38) they are the ONLY way a replay reports itself: nothing is ever pushed
 * into the conversation, because the host shows such a push as a real user message.
 * The file IS the audit trail (the host's
 * Session.append has no way to mark a plugin event `ignorable`, which is what an
 * external event must carry so log readers skip it instead of refusing the
 * session, so nothing is written to the session log from here).
 *
 * Location: <bundle>/store/retry/<sessionId>.json. Deliberately NOT tmp/ (apply /
 * a plugin reload rmSyncs the whole tmp root, and the point of a receipt is that
 * it survives) and NOT sessions/ (the asset scan walks that root and would show
 * receipts as gallery rows). One file per session: `last` = the snapshot the 重抽
 * button replays, `receipts` = what those replays produced, newest first. */

/** Directory name under the workflow store root; kept out of the asset scan. */
export const RETRY_DIR_NAME = "retry";

/** How many receipts one session keeps (newest win). */
export const RECEIPT_KEEP = 50;

/** Prompt/long-string bound in the receipt's params summary — a receipt card shows it, it must not swallow the file. */
export const PARAM_SUMMARY_MAX = 200;


/**
 * Same folding as `sessionIdOf` (lib/assets.js), because the key of a snapshot must be
 * the key the tool path wrote: any path-ish character becomes `_`, a bare-dot id becomes
 * `_`. That also makes traversal impossible by construction — the value that reaches
 * `join` can never contain a separator.
 */
export function retryKeyFor(value) {
	if (typeof value !== "string" || value === "") return null;
	const clean = value.replace(SESSION_ID_UNSAFE, "_").replace(/^\.+$/, "_");
	return clean === "" ? null : clean;
}

/** JSON round-trip: functions, undefined and circular references cannot be replayed, so they never enter the file. */
export function jsonSafe(value) {
	if (value === undefined) return undefined;
	try {
		return JSON.parse(JSON.stringify(value));
	} catch {
		return undefined;
	}
}

/**
 * What the receipt quotes as the call's shape: scalars kept, long strings cut at
 * PARAM_SUMMARY_MAX (the prompt is the one a card shows), objects/arrays reduced to a
 * compact one-liner of the same bound. Never throws, never returns undefined.
 */
export function summarizeParams(args) {
	const out = {};
	if (args === null || typeof args !== "object" || Array.isArray(args)) return out;
	for (const [key, value] of Object.entries(args)) {
		if (value === null || typeof value === "boolean" || typeof value === "number") {
			out[key] = value;
			continue;
		}
		if (typeof value === "string") {
			out[key] = value.length > PARAM_SUMMARY_MAX ? `${value.slice(0, PARAM_SUMMARY_MAX)}…` : value;
			continue;
		}
		const packed = jsonSafe(value);
		const text = packed === undefined ? String(value) : JSON.stringify(packed);
		out[key] = text.length > PARAM_SUMMARY_MAX ? `${text.slice(0, PARAM_SUMMARY_MAX)}…` : text;
	}
	return out;
}

/*
 * 0.4.0 t24 (F-38): this file used to own two fixed conversation sentences (a success
 * line and a failure line) plus the marker they started with, and the retry route put
 * one of them into the conversation when a replay settled. That was wrong: the host
 * renders any plugin push to the session driver as a real role user line (session log
 * f3f07704: seq 34 agent/inbox/spliced, seq 40 user/message), so the GUI showed a
 * user bubble the user never typed, and the model then obeyed that sentence and
 * stopped starting the next run. Nothing is pushed to the conversation any more, and
 * the elapsed-seconds formatter these sentences needed is gone with them: a settled
 * replay produces a receipt and nothing else. If a future change feels like putting a
 * sentence back, the answer is the 回执 card plus GET /comfyui/receipts instead.
 */

/**
 * One store per plugin activation. Every method is fail-soft: a plugin must never
 * break a tool call because its own bookkeeping directory is unwritable, so an I/O
 * or JSON problem degrades to a warning and a null, never a throw.
 */
export function createRetryStore(dir, options = {}) {
	const log = options.log ?? console;

	/**
	 * Create-on-first-write; a pre-existing directory costs nothing. The mkdir is caught
	 * here rather than left to the callers: an EPERM/ENOENT from a bookkeeping directory
	 * must never reach a caller that forgot to wrap (the 11-25 post-mortem lesson), and a
	 * failed mkdir makes the writeFileSync right after it fail into the same warn path.
	 */
	function ensureDir() {
		try {
			mkdirSync(dir, { recursive: true });
			return true;
		} catch (error) {
			log.warn?.(`dsh-comfyui: 重抽快照目录不可用（${dir}）: ${error instanceof Error ? error.message : error}`);
			return false;
		}
	}

	function fileFor(key) {
		return join(dir, `${key}.json`);
	}

	/** Read one session's record; null = no record, corrupt file, or unreadable file. */
	function read(key) {
		if (key === null) return null;
		try {
			const raw = JSON.parse(readFileSync(fileFor(key), "utf8"));
			if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
			return raw;
		} catch (error) {
			if (error?.code !== "ENOENT") {
				log.warn?.(`dsh-comfyui: 重抽快照读取失败（${fileFor(key)}）: ${error instanceof Error ? error.message : error}`);
			}
			return null;
		}
	}

	/** Read the newest-first receipt list of a session (empty when there is no record). */
	function listReceipts(sessionId) {
		const record = read(retryKeyFor(sessionId));
		return Array.isArray(record?.receipts) ? record.receipts : [];
	}

	/** The snapshot the 重抽 button replays: { sessionId, tool, args, cwd, at } or null. */
	function lastCall(sessionId) {
		const record = read(retryKeyFor(sessionId));
		const last = record?.last;
		if (last === null || typeof last !== "object" || Array.isArray(last)) return null;
		if (typeof last.tool !== "string" || last.args === null || typeof last.args !== "object" || Array.isArray(last.args)) return null;
		return last;
	}

	/**
	 * Snapshot a tool call the moment it starts. The key comes from `exec` through the
	 * very same `sessionIdOf` the run uses to name tmp/<sessionId>, so a snapshot and
	 * the artifacts of that call always share one id. Returns the key, or null when
	 * there is nothing replayable to store (non-JSON args).
	 */
	function noteLastCall(exec, tool, args, cwd) {
		const safeArgs = jsonSafe(args);
		if (safeArgs === undefined || safeArgs === null || typeof safeArgs !== "object" || Array.isArray(safeArgs)) {
			log.warn?.(`dsh-comfyui: 重抽快照跳过（${tool} 的参数不是 JSON 可序列化）`);
			return null;
		}
		const key = sessionIdOf(exec);
		try {
			ensureDir();
			const record = read(key) ?? {};
			record.sessionId = record.sessionId ?? exec?.agent?.session?.id ?? key;
			record.last = {
				sessionId: typeof exec?.agent?.session?.id === "string" ? exec.agent.session.id : key,
				tool: String(tool),
				args: safeArgs,
				cwd: typeof cwd === "string" ? cwd : null,
				at: new Date().toISOString(),
			};
			if (!Array.isArray(record.receipts)) record.receipts = [];
			writeFileSync(fileFor(key), JSON.stringify(record, null, "\t"), "utf8");
			return key;
		} catch (error) {
			log.warn?.(`dsh-comfyui: 重抽快照写入失败: ${error instanceof Error ? error.message : error}`);
			return null;
		}
	}

	/**
	 * Append one receipt (newest first) and keep the newest RECEIPT_KEEP. Returns the
	 * kept length, or null when the write failed — the caller already has the receipt
	 * in memory and reports it to the conversation either way.
	 */
	function appendReceipt(sessionId, receipt) {
		const key = retryKeyFor(sessionId);
		if (key === null || receipt === null || typeof receipt !== "object" || Array.isArray(receipt)) return null;
		try {
			ensureDir();
			const record = read(key) ?? {};
			record.sessionId = record.sessionId ?? receipt.sessionId ?? key;
			const receipts = Array.isArray(record.receipts) ? record.receipts : [];
			receipts.unshift(receipt);
			if (receipts.length > RECEIPT_KEEP) receipts.length = RECEIPT_KEEP;
			record.receipts = receipts;
			writeFileSync(fileFor(key), JSON.stringify(record, null, "\t"), "utf8");
			return receipts.length;
		} catch (error) {
			log.warn?.(`dsh-comfyui: 回执写入失败: ${error instanceof Error ? error.message : error}`);
			return null;
		}
	}

	return { dir, fileFor, read, listReceipts, lastCall, noteLastCall, appendReceipt };
}
