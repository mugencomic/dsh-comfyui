import { createReadStream, statSync } from "node:fs";
import { MAX_BODY_BYTES } from "./settings.js";
import { MAX_GRAPH_BODY_BYTES } from "./workflows.js";


/* HTTP plumbing shared by every /comfyui route (SPEC-t5 layout §4).
   The two body caps stay with their semantic owners — MAX_BODY_BYTES belongs to the
   settings-store contract, MAX_GRAPH_BODY_BYTES to the workflow-graph contract — and are
   re-exported here so a route module can take its cap from one place. */

export const ROUTE_BASE = "/comfyui";

/** JSON reply helper shared by the workflow routes. */
export function sendJson(res, status, payload) {
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(payload));
}


/** `{"error": message}` reply helper — every route error uses this shape. */
export function sendError(res, status, message) {
	sendJson(res, status, { error: message });
}


/**
 * Read + parse a JSON request body. Returns the parsed value, or null after already
 * answering 400 (body too large / not valid JSON — the settings route's wording).
 *
 * R3-F6 (0.8.6, t13): the cap has ALWAYS been spelled in bytes (`max … bytes` in the 400 text),
 * but the counter used to sum a JS string and compare ITS LENGTH — UTF-16 code units. A CJK
 * payload costs 3 bytes per character and about 1 code unit, so a 9,000,071-byte body passed a
 * 6 MiB gate (≈2× over the advertised limit), and an emoji is 2 units for 4 bytes. Wire chunks
 * are Buffers, so accumulate Buffers and let the running total BE the byte count: the gate now
 * measures the same unit its own error message names.
 */
export async function readJsonBody(req, res, maxBytes = MAX_BODY_BYTES) {
	const chunks = [];
	let totalBytes = 0;
	let oversized = false;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		totalBytes += buf.length;
		if (totalBytes > maxBytes) {
			oversized = true;
			break;
		}
		chunks.push(buf);
	}
	if (oversized) {
		sendError(res, 400, `body too large (max ${maxBytes} bytes)`);
		return null;
	}
	const body = Buffer.concat(chunks).toString("utf8");
	try {
		return JSON.parse(body);
	} catch (error) {
		sendError(res, 400, `body is not valid JSON: ${error instanceof Error ? error.message : error}`);
		return null;
	}
}


/* ------------------------------------------------------------------ *
 * 11-25 crash boundary (t2)
 *
 * On 2026-11-25 16:06 the host process died and exited 1. Its log ends with:
 *   dsh: fatal uncaught exception: [Error: EPERM: operation not permitted,
 *   open '…\tmp\session-82095c4e-…\video\minimax-h3-video_00001-audio.mp4']
 * Nothing in the plugin went "wrong" in the sense of a bad answer: a browser was
 * streaming a landed movie whose file Windows had locked (a player holding it, an
 * antivirus scan, the run still writing it), and the route handed it over with
 * `createReadStream(abs).pipe(res)`. `pipe()` forwards backpressure; it NEVER
 * handles a source error. An fs stream whose 'error' event has no listener raises
 * an uncaught exception — in this process, that is the whole harness. The mirror
 * image of the same gap sits on the socket: a client that closes the tab
 * mid-body makes `res` emit ECONNRESET / EPIPE, and `res` had no 'error'
 * listener either.
 *
 * The rule the helpers below encode, in one sentence: a disk or socket failure is
 * an HTTP answer, never an exception. Every byte this plugin streams goes through
 * them, and tests/verify-stream-safety.mjs sweeps every .js under lib/ to keep it that way.
 * ------------------------------------------------------------------ */

/** Destroy a stream/socket without ever throwing from a handle that is already gone. */
function safeDestroy(target) {
	if (target === null || target === undefined) return;
	if (typeof target.destroy === "function") {
		if (target.destroyed === true) return;
		try {
			target.destroy();
		} catch { /* already closed under us */ }
		return;
	}
	try {
		target.end();
	} catch { /* already closed under us */ }
}


/** The two fields every hard-failure JSON carries: a human `reason` and the fs `code`. */
function failureDetail(error) {
	return {
		reason: error instanceof Error ? error.message : String(error),
		code: typeof error?.code === "string" ? error.code : null,
	};
}


/**
 * A response must always have an 'error' listener before we write to or pipe into
 * it: a client that hangs up mid-download emits ECONNRESET / EPIPE on `res`, and
 * an unlistened 'error' is exactly the uncaught exception that killed the host on
 * 11-25. The event carries nothing actionable, so it is swallowed and the socket
 * dropped. Tolerant of a bare fake response (an in-process test double without
 * event methods) so a route test can stay a one-liner.
 */
export function guardResponse(res) {
	if (typeof res?.on === "function") res.on("error", () => safeDestroy(res));
	return res;
}


/**
 * Answer a read/stream failure instead of throwing it. Headers still unwritten →
 * a JSON 503 the client can show and retry (a locked file is a temporary state);
 * headers already sent → the body is half-written and no status can be attached
 * anymore, so the connection is dropped. Never throws, including when even the
 * error reply cannot be written.
 */
export function sendStreamFailure(res, label, error) {
	const { reason, code } = failureDetail(error);
	if (res?.headersSent === true || res?.writableEnded === true || res?.destroyed === true) {
		safeDestroy(res);
		return;
	}
	try {
		sendJson(res, 503, { ok: false, error: `cannot read ${label || "file"}: ${reason}`, reason, code });
	} catch {
		safeDestroy(res);
	}
}


/**
 * The one place a readable ever gets piped into a response (fs file or upstream
 * web body). The source gets an 'error' listener — the listener `pipe()` does not
 * install for its own source — and when the client disconnects, `res` 'close'
 * destroys the source so the file handle is released instead of leaking.
 */
export function pipeToResponse(res, source, { label = "" } = {}) {
	guardResponse(res);
	const fail = (error) => {
		safeDestroy(source);
		sendStreamFailure(res, label, error);
	};
	if (typeof source?.on !== "function" || typeof source?.pipe !== "function") {
		sendStreamFailure(res, label, new Error("the file could not be opened for reading"));
		return null;
	}
	source.on("error", fail);
	if (typeof res?.on === "function") res.on("close", () => safeDestroy(source));
	try {
		source.pipe(res);
	} catch (error) {
		fail(error);
	}
	return source;
}


/**
 * Stream the file at `abs` into `res`: the ONLY place this plugin opens a disk
 * file for a response body, which is what makes the crash chain auditable.
 *
 * Every failure answers, at the point where an answer is still possible:
 *  - the stat step (skipped when the caller already took one): ENOENT → 404,
 *    anything else — EPERM on a locked path, a deleted-while-open file — → 503 JSON;
 *  - the open step: 503 JSON, because the status line is written only after the
 *    stream is created. That ordering is not cosmetic: it is what keeps the
 *    headers-not-sent branch reachable in production instead of decorative;
 *  - a later read error (the file locked or deleted mid-body, the client gone):
 *    `res.headersSent` is true by then, so the response is destroyed.
 *
 * @param options.start / options.end byte slice for a 206 (pass both or neither)
 * @param options.status / options.headers the status line + headers to write
 * @param options.stat reuse a stat the caller already took (no second open)
 * @param options.openStream stream factory, default createReadStream — an
 *        in-process test injects a stub that emits 'error' to prove the 503
 */
export function streamFileResponse(res, abs, options = {}) {
	const { start, end, status, headers = {}, stat, openStream = createReadStream } = options;
	let info = stat;
	if (info === undefined) {
		try {
			info = statSync(abs);
		} catch (error) {
			if (error?.code === "ENOENT") sendError(res, 404, `no such file: ${abs}`);
			else sendStreamFailure(res, abs, error);
			return null;
		}
		if (!info.isFile()) {
			sendError(res, 400, `path must be a file: ${abs}`);
			return null;
		}
	}
	const ranged = Number.isFinite(start) && Number.isFinite(end);
	let source;
	try {
		source = openStream(abs, ranged ? { start, end } : undefined);
	} catch (error) {
		sendStreamFailure(res, abs, error);
		return null;
	}
	if (typeof source?.on !== "function" || typeof source?.pipe !== "function") {
		sendStreamFailure(res, abs, new Error("the file could not be opened for reading"));
		return null;
	}
	try {
		res.writeHead(status ?? (ranged ? 206 : 200), headers);
	} catch (error) {
		safeDestroy(source);
		sendStreamFailure(res, abs, error);
		return null;
	}
	return pipeToResponse(res, source, { label: abs });
}


/** Answer an unexpected handler failure: 500 JSON, or drop a half-written response. */
export function sendRouteFailure(res, label, error) {
	const { reason, code } = failureDetail(error);
	if (res?.headersSent === true || res?.writableEnded === true || res?.destroyed === true) {
		safeDestroy(res);
		return;
	}
	try {
		sendJson(res, 500, { ok: false, error: `${label || "route"} failed: ${reason}`, reason, code });
	} catch {
		safeDestroy(res);
	}
}


/**
 * Route-handler boundary. The host's dispatch lives inside app.asar and cannot be
 * read from this plugin, so nothing a handler does may be assumed to be wrapped in
 * a try: an unexpected throw or an unawaited promise rejection is the same event
 * that took the harness down on 11-25. A guarded handler answers 500 and resolves;
 * it never lets an error reach the process default. (Deliberately NOT a global
 * process 'uncaughtException' handler: that would hide real bugs in every other
 * part of the plugin — the fix belongs at each boundary that can fail.)
 */
export function guardRoute(handler, label = "route") {
	return async (req, res) => {
		try {
			return await handler(req, res);
		} catch (error) {
			sendRouteFailure(res, label, error);
		}
	};
}


/**
 * Registration boundary for routes whose own handler is not written with an explicit
 * guardRoute: the handler is wrapped here, with the route's own path as the label. Same
 * reason as guardRoute — an async handler that rejects has nowhere to land, because the
 * host dispatch is outside this plugin — but a file with ten routes should not have to
 * repeat the ceremony ten times. The wrapped handler keeps its return value (the host
 * treats a disposer-ish return as its own), and the route object is otherwise untouched.
 */
export function guardedRegister(webServer, route) {
	const label = `${route?.method ?? ""} ${route?.path ?? "route"}`.trim();
	return webServer.register({ ...route, handler: guardRoute(route.handler, label) });
}


export { MAX_BODY_BYTES, MAX_GRAPH_BODY_BYTES };
