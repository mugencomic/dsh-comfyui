import { ROUTE_BASE, guardedRegister, readJsonBody, sendError, sendJson } from "../http.js";
import { SettingsValidationError } from "../settings.js";

/* Settings routes: GET /comfyui/settings, POST /comfyui/settings. */

export function registerSettingsRoutes(ctx, webServer, config, settings) {
	ctx.effect(
		() => guardedRegister(webServer, {
			kind: "exact",
			path: `${ROUTE_BASE}/settings`,
			handler: async (req, res) => {
				const method = req.method;
				if (method === "GET") {
					res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
					res.end(JSON.stringify(settings.view(config)));
					return;
				}
				if (method !== "POST") {
					res.writeHead(405, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "method not allowed" }));
					return;
				}
				const parsed = await readJsonBody(req, res);
				if (parsed === null) return;
				try {
					settings.applyPatch(settings.parsePatch(parsed));
				} catch (error) {
					if (error instanceof SettingsValidationError) sendError(res, 400, error.message);
					else sendError(res, 500, error instanceof Error ? error.message : String(error));
					return;
				}
				sendJson(res, 200, settings.view(config));
			},
		}),
	);
}
