import { statSync } from "node:fs";
import { join } from "node:path";
import { BUNDLE_DIR } from "../assets.js";
import { FAMILIES } from "../families.js";
import { ROUTE_BASE, guardRoute, sendError, streamFileResponse } from "../http.js";

/* GET /comfyui/card-art?family=<key> — the glass-card artwork the workflow panel
   puts on every entry card (t1). One route, nine static files, no client-side
   bundling: the panel just sets <img src="/comfyui/card-art?family=qwen">.

   Why an allowlist instead of a path parameter: the family key comes from
   detectFamily(), which can already only return one of FAMILIES, so this route
   never needs to accept a path at all. That removes traversal as a class rather
   than filtering it — there is no `..` to reject, because a value outside the
   nine keys never reaches the filesystem. (The panel is same-origin and
   unauthenticated, so an open file route here would be a plain bundle dump.)

   A 404 on an unknown key is deliberate and NOT a redirect to "blank": the
   client falls back to its own placeholder, and a silent blank would hide the
   two real failure modes — a family key nobody taught the server about, and a
   bundle built without the cards/ directory (package.json `files` must list
   "cards", or this route 404s for every key on the user's machine). */

/** Cache header for these files: they only change when the bundle is reinstalled. */
export const CARD_ART_CACHE_CONTROL = "public, max-age=86400";

/**
 * @param ctx            plugin context (ctx.effect owns the route disposer)
 * @param webServer      host webServer (kept a parameter so an in-process test
 *                       can register against a fake server, per lib/routes/assets.js)
 * @param options.cardsDir override the artwork directory (tests point it at a
 *                       fixture directory; production uses <bundle>/cards)
 * @param options.openStream stream factory seam (t2): an in-process test injects a
 *                       stream that fails on purpose to prove the 503 boundary
 */
export function registerCardArtRoutes(ctx, webServer, options = {}) {
	const cardsDir = typeof options.cardsDir === "string" ? options.cardsDir : join(BUNDLE_DIR, "cards");
	const openStream = typeof options.openStream === "function" ? options.openStream : undefined;

	ctx.effect(
		() => webServer.register({
			kind: "exact",
			path: `${ROUTE_BASE}/card-art`,
			handler: guardRoute((req, res) => {
				if (req.method !== "GET") {
					sendError(res, 405, "method not allowed");
					return;
				}
				const family = new URL(req.url, "http://dsh.local").searchParams.get("family") ?? "";
				if (!FAMILIES.includes(family)) {
					sendError(res, 404, "unknown card family");
					return;
				}
				const file = join(cardsDir, `${family}.webp`);
				let stat;
				try {
					stat = statSync(file);
				} catch {
					sendError(res, 404, `card art missing for '${family}' (expected ${file})`);
					return;
				}
				if (!stat.isFile()) {
					sendError(res, 404, `card art missing for '${family}' (expected ${file})`);
					return;
				}
				/* t2 (11-25 crash): these files are static and shipped, but they live under the
				   harness install directory where an antivirus scan holds them open mid-read —
				   the same EPERM the asset route died on. streamFileResponse puts the 'error'
				   listeners on the stream and the response before the first byte moves. */
				streamFileResponse(res, file, {
					status: 200,
					headers: {
						"content-type": "image/webp",
						"content-length": String(stat.size),
						"cache-control": CARD_ART_CACHE_CONTROL,
					},
					stat,
					openStream,
				});
			}, "GET /comfyui/card-art"),
		}),
	);
}
