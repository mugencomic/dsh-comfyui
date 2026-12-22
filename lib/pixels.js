/**
 * dsh-comfyui — megapixel size defaults (SPEC-megapixel-defaults.md §2).
 *
 * Pure helpers, no third-party dependencies: the only import is `node:fs`,
 * used solely to read the first 64 KiB of a base image when
 * `resolveSizeDefaults` needs its aspect ratio. Every function is
 * synchronous and side-effect free apart from that head read.
 *
 * Ranges are exported here so `lib/settings.js` (parsePatch validation) and
 * `index.js` (Config schema defaults) share one source of truth.
 *
 * @module dsh-comfyui/lib/pixels
 */

import { closeSync, openSync, readSync } from "node:fs";

/** Lower bound for imageMp / editMp (millions of pixels). */
export const MP_MIN = 0.5;
/**
 * Upper bound for the GLOBAL keys imageMp / editMp / videoMp (millions of pixels).
 * 0.7.1 需求④ raised it from 2.5 to 4. It deliberately stays BELOW the node
 * ceiling below: the global keys feed the automatic size of every kind, and a
 * runaway default there silently costs GPU on every call. A single workflow may
 * still be given more — the per-entry window is [MP_MIN, NODE_MP_MAX], see
 * lib/settings.js `normalizeEntrySettings`.
 */
export const MP_MAX = 4;
/** Lower bound for imageMultiple / editMultiple. */
export const MULT_MIN = 1;
/** Upper bound for imageMultiple / editMultiple. */
export const MULT_MAX = 256;
/**
 * ResolutionSelector node bounds (SPEC-megapixel-defaults.md §6). The live node's
 * `megapixels` FLOAT accepts 0.1–16 and its `multiple` INT 8–128, so a value handed to
 * such a node is clamped into the node's own range. The two windows relate to the
 * plugin's config ranges differently and both directions are real: the megapixel one is
 * WIDER than the global key window (0.5–4) — 0.7.1 需求④ lets a single workflow be set up
 * to the node's own hard ceiling, which is why `normalizeEntrySettings` uses NODE_MP_MAX
 * rather than MP_MAX — while the `multiple` one is NARROWER (a config `multiple` may
 * legitimately reach 256).
 */
export const NODE_MP_MIN = 0.1;
/** Upper bound for an injected ResolutionSelector `megapixels` value (also the per-entry ceiling). */
export const NODE_MP_MAX = 16;
/** Lower bound for an injected ResolutionSelector `multiple` value. */
export const NODE_MULT_MIN = 8;
/** Upper bound for an injected ResolutionSelector `multiple` value. */
export const NODE_MULT_MAX = 128;
/* ---------------------------------------------------------------------------
 * 0.9.9 需求② — comfy_upscale 的目标分辨率档（kind=upscale）。
 *
 * 这三档【不是】imageMp/editMp/videoMp 那一族：那条带（MP_MIN..MP_MAX = 0.5–4）量的是
 * 「一次文生图想要多大一张」，而 upscale 的 mp 量的是【放大完成后的目标像素面积】——
 * 用户口径就是「默认出 4K 图、最小 2K」。复用那条带会把 4K（8.2944 MP）夹回 4 MP，
 * 所以这里单开一对常量，settings.js 的 UPSCALE_KEYS 与 index.js 的 Config 都从这里取。
 *
 * 档位以 1e6 像素/MP 计（插件口径），不是节点那个 1024² 口径：
 *   2K QHD  2560×1440 = 3,686,400 px = 3.6864  ← 最小
 *   4K UHD  3840×2160 = 8,294,400 px = 8.2944  ← 默认
 *   上限    4096×4096 = 16,777,216 px = 16.777 ← ResizeImageMaskNode 的 megapixels 档
 *           自己写的是 0.01–16.0，但它的单位是 1024²=1,048,576（nodes_post_processing.py:356
 *           `int(megapixels * 1024 * 1024)`），换成插件口径是 16.777。B 那条 custom node
 *           没有公开的面积上限，两边共用这一条最靠得住的硬顶。
 * ------------------------------------------------------------------------- */
/** Lower bound for the upscale target area (2K QHD 2560×1440). */
export const UPSCALE_MIN_MP = 3.6864;
/** Default upscale target area (4K UHD 3840×2160). */
export const UPSCALE_DEFAULT_MP = 8.2944;
/** Upper bound for the upscale target area (16.0 node-MP at 1024² = 4096×4096). */
export const UPSCALE_MAX_MP = 16.777;
/**
 * ResizeImageMaskNode's `scale by multiplier` FLOAT window (nodes_post_processing.py:268 一带:
 * min 0.01 / max 8.0 / step 0.01). The multiplier is PER EDGE (scale_by:
 * `width = round(input.shape[-1] * multiplier)`), so it is the SQUARE ROOT of the area ratio —
 * and the 8.0 ceiling is what forces the base image to be at least ~129,600 px (a 360×360)
 * before a 4K target is reachable.
 */
export const UPSCALE_MULT_MIN = 0.01;
export const UPSCALE_MULT_MAX = 8;
/**
 * Aspect ratio the short-edge fallback assumes when the base picture's own size cannot be
 * read (only an uploaded `image_name` is known): 16:9, so the 4K default answers 2160 —
 * the same number the shipped SeedVR2VideoUpscaler example carries.
 */
export const UPSCALE_FALLBACK_RATIO = 16 / 9;
/** How many leading bytes of a base image are read to sniff its dimensions. */
export const IMAGE_HEAD_BYTES = 64 * 1024;

/** JPEG start-of-frame markers that carry the frame dimensions. */
function isJpegSof(marker) {
	return (
		(marker >= 0xc0 && marker <= 0xc3) ||
		(marker >= 0xc5 && marker <= 0xc7) ||
		(marker >= 0xc9 && marker <= 0xcb) ||
		(marker >= 0xcd && marker <= 0xcf)
	);
}

/**
 * EXIF Orientation values whose transform SWAPS width and height (EXIF 2.3 §5.1:
 * 5 = rotate 90° CW + mirror, 6 = rotate 90° CW, 7 = rotate 90° CCW + mirror,
 * 8 = rotate 90° CCW). 1–4 keep the axes. This is exactly the set that
 * `PIL.ImageOps.exif_transpose` (which ComfyUI's `LoadImage` calls,
 * ComfyUI/nodes.py:1782) rotates or mirrors — every one of 5–8 exchanges the two
 * edges, and none of 1–4 does, so a set-membership test on those four values is
 * all the geometry decision needs.
 *
 * 0.9.7 ⑨ (recon §10.3, real device): the plugin measured a phone photo by its
 * JPEG header (say 4000×3000) while ComfyUI transposed the same file to
 * 3000×4000. `maskSizeAudit` then happily reported `sizeMatch:true` for a mask
 * the editor built at 4000×3000 — the two tensors were 90° apart and the repaint
 * landed somewhere else. Reading the orientation here is what makes "the mask is
 * the size of the source" mean the size ComfyUI actually sees.
 *
 * @param {number} orientation EXIF Orientation tag value
 * @returns {boolean} true when the stored pixels must be reported rotated
 */
export function exifOrientationSwaps(orientation) {
	return orientation === 5 || orientation === 6 || orientation === 7 || orientation === 8;
}

/**
 * Read the EXIF `Orientation` tag (0x0112) out of a JPEG's APP1/Exif block.
 * Returns the value, or `null` for "no orientation to honour": not a JPEG, no
 * Exif block, a malformed TIFF header, or a tag that is not a single SHORT.
 * `null` is deliberately the same answer as "orientation 1" for the caller —
 * neither swaps the edges — but it is NOT a guess: a file whose header cannot be
 * parsed is treated as un-rotated, exactly like ComfyUI's `exif_transpose`,
 * which only transposes when it can read an orientation it knows.
 *
 * The APP1 segment is FOUND BY WALKING the marker chain, not assumed to be the
 * first segment: JFIF writers put APP0 in front, and some put a non-Exif APP1
 * (XMP) there, so "orientation 6 but written after APP0" is a real file you get
 * off a phone. Assuming offset 2 would ignore exactly those files — the ⑨ bug
 * this function exists to fix. The walk stops at the first SOS/EOI, and the TIFF
 * scan is clamped to the segment, so a truncated 64 KiB head read cannot wander
 * into entropy-coded data. Both IFD0 and the Exif sub-IFD (tag 0x8769) are
 * walked, because some firmware exposes Orientation only through the sub-IFD.
 *
 * @param {Buffer} buf leading bytes of a JPEG (up to and including the APP1)
 * @returns {number | null}
 */
export function jpegExifOrientation(buf) {
	if (buf === null || buf === undefined) return null;
	if (buf.length < 14) return null;
	if (buf[0] !== 0xff || buf[1] !== 0xd8) return null; // SOI
	for (let pos = 2; pos + 4 <= buf.length; pos += 1) {
		if (buf[pos] !== 0xff) continue;
		const marker = buf[pos + 1];
		if (marker === 0xff) continue; // 0xFF fill byte
		// standalone markers (no length field): TEM, RSTn, SOI
		if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) continue;
		// past the metadata block: no EXIF will show up again
		if (marker === 0xda || marker === 0xd9) return null;
		const length = buf.readUInt16BE(pos + 2);
		if (length < 2) return null;
		if (marker === 0xe1) {
			/* The length field counts itself, so the payload ("Exif\0\0" + TIFF) starts
			   two bytes in and the segment ends at pos + 2 + length. */
			const found = exifOrientationInSegment(buf, pos + 4, Math.min(buf.length, pos + 2 + length));
			if (found !== null) return found;
		}
		// skip the whole segment in one hop; the outer +1 then re-syncs on the next 0xFF
		pos += 1 + length;
	}
	return null;
}

/**
 * Parse one candidate Exif payload: `prefixAt` is where the 6-byte "Exif\0\0"
 * marker should sit and `segEnd` is the hard end of that segment. Returns the
 * Orientation value, or null when this segment is not an Exif block / carries no
 * conforming Orientation tag — the caller then keeps walking.
 */
function exifOrientationInSegment(buf, prefixAt, segEnd) {
	if (prefixAt + 8 > segEnd || prefixAt + 6 > buf.length) return null;
	if (buf.toString("latin1", prefixAt, prefixAt + 6) !== "Exif\0\0") return null;
	const tiff = prefixAt + 6;
	const motorola = buf[tiff] === 0x4d && buf[tiff + 1] === 0x4d; // "MM" = big endian
	const intel = buf[tiff] === 0x49 && buf[tiff + 1] === 0x49; // "II" = little endian
	if (!motorola && !intel) return null;
	/* A malformed APP1 (truncated right after the TIFF magic, a garbage IFD pointer)
	   makes the offsets themselves NaN — comparing with NaN is false, so an
	   `at < tiff` guard alone would hand NaN to readUInt*BE and throw RangeError.
	   0.9.7 ⑨ 补强（t3 审查）：这类残档必须是 null，不是异常。 */
	const inWindow = (at, span) =>
		Number.isFinite(at) && at >= tiff && at + span - 1 < segEnd && at + span - 1 < buf.length;
	const u16 = (at) => (inWindow(at, 2) ? (motorola ? buf.readUInt16BE(at) : buf.readUInt16LE(at)) : NaN);
	const u32 = (at) => (inWindow(at, 4) ? (motorola ? buf.readUInt32BE(at) : buf.readUInt32LE(at)) : NaN);
	if (u16(tiff + 2) !== 0x002a) return null;
	const ifd0 = tiff + u32(tiff + 4);
	if (!Number.isFinite(ifd0)) return null; // 残档：IFD 指针本身读不出来
	const scan = (ifd) => {
		const count = u16(ifd);
		if (!Number.isFinite(count) || count > 1024) return null;
		let subIfd = -1;
		for (let i = 0; i < count; i += 1) {
			const entry = ifd + 2 + i * 12;
			if (entry + 12 > segEnd) break;
			const tag = u16(entry);
			if (tag === 0x0112) {
				/* SHORT (type 3), count 1, value inline in the first two bytes of the
				   value field — the only shape a conforming Orientation tag has. */
				if (u16(entry + 2) !== 3 || u32(entry + 4) !== 1) return null;
				const value = u16(entry + 8);
				return Number.isFinite(value) ? value : null;
			}
			if (tag === 0x8769 && subIfd < 0) {
				const off = u32(entry + 8);
				if (Number.isFinite(off)) subIfd = tiff + off;
			}
		}
		if (subIfd < 0) return null;
		const subCount = u16(subIfd);
		if (!Number.isFinite(subCount) || subCount > 1024) return null;
		for (let i = 0; i < subCount; i += 1) {
			const entry = subIfd + 2 + i * 12;
			if (entry + 12 > segEnd) break;
			if (u16(entry) !== 0x0112) continue;
			if (u16(entry + 2) !== 3 || u32(entry + 4) !== 1) return null;
			const value = u16(entry + 8);
			return Number.isFinite(value) ? value : null;
		}
		return null;
	};
	return scan(ifd0);
}

function dims(width, height) {
	if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
	if (width <= 0 || height <= 0 || width > 0x7fffffff || height > 0x7fffffff) return null;
	return { width, height };
}

/**
 * Report JPEG dims the way a viewer that honours EXIF (PIL / ComfyUI) sees them:
 * orientations 5–8 exchange the two edges. Never guesses — a null orientation or
 * null dims passes through untouched.
 *
 * @param {{ width: number, height: number } | null} raw stored-pixel dims
 * @param {Buffer} buf the JPEG head the dims were parsed from
 * @returns {{ width: number, height: number } | null}
 */
function orientedJpegDims(raw, buf) {
	if (raw === null) return null;
	if (!exifOrientationSwaps(jpegExifOrientation(buf))) return raw;
	return { width: raw.height, height: raw.width };
}

/**
 * Parse `{ width, height }` out of the leading bytes of an image, or null when
 * the header is unknown / truncated. Supports PNG (IHDR), JPEG (SOF scan),
 * WEBP (VP8 / VP8L / VP8X), GIF and BMP. Callers only ever need the first
 * 64 KiB (`IMAGE_HEAD_BYTES`).
 *
 * @param {Buffer | Uint8Array | ArrayBuffer | number[]} bytes
 * @returns {{ width: number, height: number } | null}
 */
export function readImageDims(bytes) {
	if (bytes === null || bytes === undefined) return null;
	const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
	if (buf.length < 4) return null;

	// PNG: signature + IHDR chunk header at 12, width/height at 16/20
	if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
		if (buf.toString("latin1", 12, 16) !== "IHDR") return null;
		return dims(buf.readUInt32BE(16), buf.readUInt32BE(20));
	}

	// GIF: "GIF8"a/b then LE16 logical screen descriptor at 6/8
	if (buf.length >= 10 && buf.toString("latin1", 0, 4) === "GIF8") {
		return dims(buf.readUInt16LE(6), buf.readUInt16LE(8));
	}

	// BMP: "BM" then DIB header; width at 18, height at 22 (signed, negative = top-down)
	if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
		return dims(buf.readInt32LE(18), Math.abs(buf.readInt32LE(22)));
	}

	// WEBP: RIFF....WEBP + chunks; walk fourCC chunks looking for VP8/VP8L/VP8X
	if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") {
		let pos = 12;
		while (pos + 8 <= buf.length) {
			const fourCC = buf.toString("latin1", pos, pos + 4);
			const size = buf.readUInt32LE(pos + 4);
			const payload = pos + 8;
			if (fourCC === "VP8X" && payload + 10 <= buf.length) {
				const width = (buf[payload + 4] | (buf[payload + 5] << 8) | (buf[payload + 6] << 16)) + 1;
				const height = (buf[payload + 7] | (buf[payload + 8] << 8) | (buf[payload + 9] << 16)) + 1;
				return dims(width, height);
			}
			if (fourCC === "VP8L" && payload + 9 <= buf.length && buf[payload] === 0x21) {
				const bits = buf.readUInt32LE(payload + 1);
				return dims((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
			}
			if (fourCC === "VP8 " && payload + 10 <= buf.length && buf[payload + 3] === 0x9d && buf[payload + 4] === 0x01 && buf[payload + 5] === 0x2a) {
				return dims((buf[payload + 6] | (buf[payload + 7] << 8)) & 0x3fff, (buf[payload + 8] | (buf[payload + 9] << 8)) & 0x3fff);
			}
			if (!Number.isFinite(size)) return null;
			pos = payload + size + (size & 1);
		}
		return null;
	}

	// JPEG: scan segment markers for a start-of-frame; stop at SOS / EOI
	if (buf[0] === 0xff && buf[1] === 0xd8) {
		let pos = 2;
		while (pos + 9 < buf.length) {
			if (buf[pos] !== 0xff) {
				pos += 1;
				continue;
			}
			let marker = buf[pos + 1];
			// skip 0xFF fill bytes
			while (marker === 0xff && pos + 10 < buf.length) {
				pos += 1;
				marker = buf[pos + 1];
			}
			if (marker === 0xda || marker === 0xd9) return null;
			// standalone markers (no length field): TEM and RSTn / SOI / EOI
			if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
				pos += 2;
				continue;
			}
			const length = buf.readUInt16BE(pos + 2);
			if (length < 2) return null;
			if (isJpegSof(marker)) {
				/* 0.9.7 ⑨: the SOF frame is the STORED size; what a viewer (and ComfyUI's
				   exif_transpose) presents is that size with orientation 5–8 exchanged.
				   Every caller of readImageDims — inpaint's size audit included — must see
				   the presented pair, otherwise a rotated phone photo passes the size check
				   and the repaint still lands 90° off. */
				return orientedJpegDims(dims(buf.readUInt16BE(pos + 7), buf.readUInt16BE(pos + 5)), buf);
			}
			pos += 2 + length;
		}
		return null;
	}

	return null;
}

/**
 * Read the leading `IMAGE_HEAD_BYTES` of a local file and sniff its dims.
 * Returns null for a missing / unreadable file, so a caller can treat
 * "no base image" and "unknown format" identically.
 *
 * @param {string} path absolute or relative path of the base image
 * @param {number} [maxBytes] read window (defaults to IMAGE_HEAD_BYTES)
 * @returns {{ width: number, height: number } | null}
 */
export function readImageDimsHead(path, maxBytes = IMAGE_HEAD_BYTES) {
	if (typeof path !== "string" || path === "") return null;
	let fd;
	try {
		fd = openSync(path, "r");
	} catch {
		return null;
	}
	try {
		const head = Buffer.allocUnsafe(maxBytes);
		const bytesRead = readSync(fd, head, 0, maxBytes, null);
		return readImageDims(head.subarray(0, bytesRead));
	} catch {
		return null;
	} finally {
		try {
			closeSync(fd);
		} catch {
			/* already closed */
		}
	}
}

/**
 * Snap a raw size to a multiple: the nearest multiple, never below one multiple.
 * `multiple <= 1` passes the value through untouched (no snapping, no rounding).
 *
 * @param {number} value raw pixel value
 * @param {number} multiple alignment step
 * @returns {number}
 */
export function snapMultiple(value, multiple) {
	if (!Number.isFinite(multiple) || multiple <= 1) return value;
	return Math.max(multiple, Math.round(value / multiple) * multiple);
}

/**
 * How far a suggested size's RATIO may sit from the asked ratio and still be sold as
 * "that ratio" (0.02 = 2%). lib/runtime.js re-exports this as
 * `ASPECT_RATIO_SIZE_TOLERANCE`, so the fold that judges a user's size and the
 * arithmetic that recommends a size are literally the same number — which is the whole
 * point of F-14a below.
 */
export const RATIO_FIT_TOLERANCE = 0.02;

/** How far the AREA may drift from the megapixel budget while still honouring it:
    0.35 = ±35%. The alignment step has to land somewhere, and when ratio and area
    fight, the ratio is what the caller asked for while MP is a soft budget. */
export const AREA_FIT_BAND = 0.35;

/** The three alignments around an ideal value (floor / round / ceil, deduped, never
    below one step). Three per edge = the ±1-step neighbourhood the F-14a search needs. */
function alignCandidates(value, multiple) {
	const raw = value / multiple;
	const out = [];
	for (const steps of [Math.floor(raw), Math.round(raw), Math.ceil(raw)]) {
		const px = Math.max(1, steps) * multiple;
		if (!out.includes(px)) out.push(px);
	}
	return out;
}

/**
 * Area + aspect ratio -> width/height, aligned to `multiple`, honouring the ratio.
 *
 * F-14a (t14 review, real device): the old rule snapped BOTH edges independently
 * (`snapMultiple(sqrt(area*a))` / `snapMultiple(sqrt(area/a))`), and at low megapixel
 * figures the two roundings drift in OPPOSITE directions, so the error lands on the
 * RATIO instead of on the area. Measured with the panel's own defaults (mp 1, multiple 32):
 *   16:9 → 1344x736 = 1.826 (2.72% off)   21:9 → 1536x640 (2.86% off)
 *   9:16 → 736x1344 (2.65% off)           2:3  → 832x1216 (2.60% off)
 * Every one of those is wider than the plugin's 2% ratio tolerance, so the conflict
 * message in `foldRedundantAspectRatio` was handing the user a size that its OWN fold
 * would refuse — the second call suggested the size it had just rejected, and the user
 * who copied the advice down was still stuck. A suggestion is only useful when the
 * plugin would accept it.
 *
 * The fix: never snap both edges off the same ideal. Take the ≤3x3 grid of alignments
 * around the ideal width and ideal height (that IS "snap one edge, derive the other,
 * then step ±1 格": the ratio-derived pairs are in it — 1504x640 for 21:9 comes from
 * floor/floor, 1344x768 for 16:9 from ceil/ceil), and rank them by
 *   1. area inside AREA_FIT_BAND, then smallest area error (the panel sets MP, so the
 *      budget stays recognisable: image 1:1 @1.0MP/32 is still 992x992, edit 4:3 is
 *      still 1152x864 — SPEC-megapixel-defaults.md §4's real-generation anchors),
 *   2. ratio error as the tie-break.
 * Only when NO candidate reaches the tolerance (an alignment step too coarse for the
 * budget, e.g. multiple 256 at 0.5 MP) does it fall back to the closest ratio — and
 * `lib/runtime.js` then says so in the message instead of recommending it.
 *
 * @param {number} area total pixel budget
 * @param {number} aspect width / height (non-positive or non-finite -> 1)
 * @param {number} multiple alignment step
 * @param {number} [tolerance] ratio-error budget; defaults to RATIO_FIT_TOLERANCE
 * @returns {{ width: number, height: number, ratioError: number, areaError: number }}
 */
export function defaultWH(area, aspect, multiple, tolerance = RATIO_FIT_TOLERANCE) {
	const a = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
	const areaSafe = Number.isFinite(area) && area > 0 ? area : 1e6;
	if (!Number.isFinite(multiple) || multiple <= 1) {
		/* No alignment step: nothing to snap, so the ideal pair IS the answer (SPEC §2's
		   `multiple<=1 透传` case — behaviour deliberately unchanged, no grid needed). */
		return {
			width: snapMultiple(Math.sqrt(areaSafe * a), multiple),
			height: snapMultiple(Math.sqrt(areaSafe / a), multiple),
			ratioError: 0,
			areaError: Math.abs(Math.sqrt(areaSafe * a) * Math.sqrt(areaSafe / a) - areaSafe) / areaSafe,
		};
	}
	const m = Math.max(1, Math.round(multiple));
	const tol = Number.isFinite(tolerance) && tolerance > 0 ? tolerance : RATIO_FIT_TOLERANCE;
	const idealW = Math.sqrt(areaSafe * a);
	const idealH = Math.sqrt(areaSafe / a);
	let fit = null; // ratio inside tolerance
	let closest = null; // nothing fits the ratio: the least-wrong pair
	for (const width of alignCandidates(idealW, m)) {
		for (const height of alignCandidates(idealH, m)) {
			const cand = {
				width,
				height,
				ratioError: Math.abs(width / height - a) / a,
				areaError: Math.abs(width * height - areaSafe) / areaSafe,
			};
			if (cand.ratioError <= tol) {
				const inBand = (x) => (x.areaError <= AREA_FIT_BAND ? 0 : 1);
				if (
					fit === null
					|| inBand(cand) < inBand(fit)
					|| (inBand(cand) === inBand(fit) && cand.areaError < fit.areaError)
					|| (inBand(cand) === inBand(fit) && Math.abs(cand.areaError - fit.areaError) < 1e-9 && cand.ratioError < fit.ratioError)
				) fit = cand;
			}
			if (
				closest === null
				|| cand.ratioError < closest.ratioError
				|| (Math.abs(cand.ratioError - closest.ratioError) < 1e-9 && cand.areaError < closest.areaError)
			) closest = cand;
		}
	}
	return fit ?? closest;
}

/**
 * Decide the width/height a run should use when the caller passed no size.
 *
 * - `sizeProvided` (the tool parsed a size) or `entryHasWH` (the workflow entry
 *   pins width/height in its defaults) -> null: explicit values are never
 *   snapped and never overwritten.
 * - kind=image -> 1:1 at `mp` megapixels.
 * - kind=edit -> 0.9.8 需求①: the BASE IMAGE's own size. An edit call that never named a size
 *   means "give me back the picture I handed you", so picture 1 (`basePath`, which lib/runtime.js
 *   resolves from params.image_path — image2..image8 never drive it) is sniffed from the first
 *   64 KiB and its own width/height become the answer, snapped to `multiple` (snapMultiple: nearest
 *   step, never below one step). No megapixel budget is applied on purpose: the picture's size IS
 *   the promise, and because an edit entry now carries a forced width/height binding
 *   (requiredEditSizeBindings in lib/workflows.js), those two numbers are literally what the graph
 *   runs with — the resize chain the preset shipped goes inert.
 * - kind=edit with an unreadable picture -> the old behaviour: 1:1 at `mp` megapixels.
 * - kind=outpaint / tts -> null (no size defaults for those kinds).
 *
 * @param {{ kind: string, mp?: number, multiple?: number, sizeProvided?: boolean, entryHasWH?: boolean, basePath?: string }} options
 * @returns {{ width: number, height: number } | null}
 */
export function resolveSizeDefaults(options) {
	const { kind, mp, multiple, sizeProvided = false, entryHasWH = false, basePath = "" } = options ?? {};
	if (sizeProvided || entryHasWH) return null;
	if (kind !== "image" && kind !== "edit") return null;

	/* The automatic size a call gets when nobody named one is still bounded by the GLOBAL
	   window (MP_MAX = 4), never by the node ceiling: NODE_MP_MAX is what one workflow may
	   be pinned to on purpose (per-entry mp), not what every unnamed call defaults to.
	   0.9.8 需求①: a readable picture 1 on the edit path answers with its OWN dims instead, so
	   this window only drives kind=image and the unreadable-picture edit fallback. */
	const mpSafe = Number.isFinite(mp) ? Math.min(MP_MAX, Math.max(MP_MIN, mp)) : 1;
	const multSafe = Number.isInteger(multiple) && multiple >= MULT_MIN && multiple <= MULT_MAX ? multiple : 32;

	if (kind === "edit") {
		const base = readImageDimsHead(basePath);
		if (base !== null && base.width > 0 && base.height > 0) {
			return { width: snapMultiple(base.width, multSafe), height: snapMultiple(base.height, multSafe) };
		}
	}
	return defaultWH(mpSafe * 1e6, 1, multSafe);
}

/**
 * Clamp a megapixel figure into the ResolutionSelector node range (SPEC §6).
 * Non-numeric input falls back to 1.0, matching `resolveSizeDefaults`.
 *
 * @param {number} value raw megapixels figure
 * @returns {number} within [NODE_MP_MIN, NODE_MP_MAX]
 */
export function clampNodeMp(value) {
	if (!Number.isFinite(value)) return 1;
	return Math.min(NODE_MP_MAX, Math.max(NODE_MP_MIN, value));
}

/**
 * Clamp an alignment step into the ResolutionSelector node range (SPEC §6). The plugin
 * allows `multiple` up to 256 while the node tops out at 128, so this clamp carries
 * real weight; non-integers fall back to 32 exactly like `resolveSizeDefaults`.
 *
 * @param {number} value raw alignment step
 * @returns {number} an integer within [NODE_MULT_MIN, NODE_MULT_MAX]
 */
export function clampNodeMultiple(value) {
	if (!Number.isInteger(value)) return 32;
	return Math.min(NODE_MULT_MAX, Math.max(NODE_MULT_MIN, value));
}

/* ---------------------------------------------------------------------------
 * 0.9.9 需求② — the two upscale conversions. Pure, no fs, so a test can drive
 * both node families' math offline. Both take the target area in PLUGIN MP
 * (1e6 px) and answer what the node wants.
 * ------------------------------------------------------------------------- */

/**
 * A) ResizeImageMaskNode `scale by multiplier`: the multiplier is per edge, so the
 * area ratio is squared — `multiplier = sqrt(targetArea / baseArea)`.
 *
 * @param {number} targetMp target area in plugin MP (1e6 px)
 * @param {number} baseWidth base image width (px)
 * @param {number} baseHeight base image height (px)
 * @returns {number | null} the per-edge multiplier, or null when any input is unusable
 */
export function upscaleMultiplier(targetMp, baseWidth, baseHeight) {
	if (!Number.isFinite(targetMp) || targetMp <= 0) return null;
	if (!Number.isFinite(baseWidth) || !Number.isFinite(baseHeight)) return null;
	if (baseWidth <= 0 || baseHeight <= 0) return null;
	return Math.sqrt((targetMp * 1e6) / (baseWidth * baseHeight));
}

/**
 * B) SeedVR2VideoUpscaler `resolution`: that widget is the TARGET SHORT EDGE, aspect
 * preserved. Solving short·(long) = targetArea with long/short = max(r,1/r) gives
 * `short = round(sqrt(targetArea · min(r, 1/r)))`, r = W/H.
 *
 * @param {number} targetMp target area in plugin MP (1e6 px)
 * @param {number} baseWidth base image width (px)
 * @param {number} baseHeight base image height (px)
 * @returns {number | null} integer target short edge, or null when any input is unusable
 */
export function upscaleShortEdge(targetMp, baseWidth, baseHeight) {
	if (!Number.isFinite(targetMp) || targetMp <= 0) return null;
	if (!Number.isFinite(baseWidth) || !Number.isFinite(baseHeight)) return null;
	if (baseWidth <= 0 || baseHeight <= 0) return null;
	const r = baseWidth / baseHeight;
	return Math.round(Math.sqrt(targetMp * 1e6 * Math.min(r, 1 / r)));
}

/**
 * The same short-edge answer when the base picture cannot be measured: assume
 * UPSCALE_FALLBACK_RATIO (16:9) so the 4K default lands on 2160 and 2K on 1440 —
 * the numbers a SeedVR2 user expects. A caller that uses this MUST say in the receipt
 * that the fallback basis was used.
 *
 * @param {number} targetMp target area in plugin MP (1e6 px)
 * @returns {number | null} integer target short edge, or null for a unusable target
 */
export function upscaleFallbackShortEdge(targetMp) {
	if (!Number.isFinite(targetMp) || targetMp <= 0) return null;
	return Math.round(Math.sqrt(targetMp * 1e6 * Math.min(UPSCALE_FALLBACK_RATIO, 1 / UPSCALE_FALLBACK_RATIO)));
}

/**
 * Clamp a user-supplied upscale target into the upscale window. Out-of-window values are
 * REJECTED at the tool/panel boundary (Chinese error), never silently clamped — a silent
 * clamp would hand the user a 2K finish when they asked for 8K. This helper only exists
 * for the read path (settings.json may hold junk) and for a test that wants the window.
 *
 * @param {number} value raw target MP
 * @returns {number} within [UPSCALE_MIN_MP, UPSCALE_MAX_MP]
 */
export function clampUpscaleMp(value) {
	if (!Number.isFinite(value)) return UPSCALE_DEFAULT_MP;
	return Math.min(UPSCALE_MAX_MP, Math.max(UPSCALE_MIN_MP, value));
}
