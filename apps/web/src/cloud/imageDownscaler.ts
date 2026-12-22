import type { CloudImageAttachment } from "../lib/cloud";

/** RFC-010 §4.4.1 Stage 4 client-sized image limits (zero server-side Wasm image decoding). */
export const CLOUD_MAX_IMAGES = 2;
export const CLOUD_MAX_IMAGE_BASE64_BYTES = 512 * 1024;
export const CLOUD_IDLE_WIRE_BUDGET_BYTES = Math.floor(1.5 * 1024 * 1024) - 512;
export const CLOUD_QUEUED_WIRE_BUDGET_BYTES = 512 * 1024;

export type CloudAllowedImageMime = CloudImageAttachment["mimeType"];

const ALLOWED_MIMES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp"]);
const MAX_EDGES = [2048, 1600, 1280, 1024, 768, 512, 384] as const;
const QUALITIES = [0.88, 0.78, 0.65, 0.52, 0.4] as const;

export interface DownscaledCloudImage extends CloudImageAttachment {
	name: string;
	originalBytes: number;
	encodedBase64Bytes: number;
	downscaled: boolean;
	width?: number;
	height?: number;
}

export interface CloudWireBudgetEstimate {
	wireBytes: number;
	limitBytes: number;
	queued: boolean;
	exceeds: boolean;
}

function utf8ByteLength(text: string): number {
	return new TextEncoder().encode(text).byteLength;
}

/** Estimates canonical projected line wire size for pre-send feedback in the Cloud composer. */
export function estimateCloudMessageWireBytes(
	message: string,
	images: readonly Pick<CloudImageAttachment, "data" | "mimeType">[],
	queued: boolean,
): CloudWireBudgetEstimate {
	const content: Array<Record<string, unknown>> = [{ type: "text", text: message }];
	for (const img of images) {
		content.push({ type: "image", mimeType: img.mimeType, data: img.data });
	}
	const envelope = {
		type: "message",
		id: "e_999999999999",
		parentId: "e_999999999998",
		timestamp: "2026-12-22T00:00:00.000Z",
		message: { role: "user", content, timestamp: 1_798_000_000_000 },
	};
	const wireBytes = utf8ByteLength(JSON.stringify(envelope)) + 1;
	const limitBytes = queued ? CLOUD_QUEUED_WIRE_BUDGET_BYTES : CLOUD_IDLE_WIRE_BUDGET_BYTES;
	return { wireBytes, limitBytes, queued, exceeds: wireBytes > limitBytes };
}

export function formatCloudKiB(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => {
			if (typeof reader.result === "string") resolve(reader.result);
			else reject(new Error("Could not read image file."));
		};
		reader.onerror = () => reject(reader.error ?? new Error("Could not read image file."));
		reader.readAsDataURL(blob);
	});
}

function stripDataUrlPrefix(dataUrl: string): { mime: string; base64: string } {
	const match = /^data:([^;,]+);base64,(.*)$/i.exec(dataUrl);
	if (!match) throw new Error("Invalid image encoding.");
	return { mime: match[1]!.toLowerCase(), base64: match[2]! };
}

async function decodeImageElement(blob: Blob): Promise<{ width: number; height: number; source: CanvasImageSource; cleanup: () => void }> {
	if (typeof createImageBitmap === "function") {
		const bitmap = await createImageBitmap(blob);
		return { width: bitmap.width, height: bitmap.height, source: bitmap, cleanup: () => bitmap.close() };
	}
	const url = URL.createObjectURL(blob);
	try {
		const img = await new Promise<HTMLImageElement>((resolve, reject) => {
			const el = new Image();
			el.onload = () => resolve(el);
			el.onerror = () => reject(new Error("Browser could not decode this image."));
			el.src = url;
		});
		return {
			width: img.naturalWidth || img.width,
			height: img.naturalHeight || img.height,
			source: img,
			cleanup: () => URL.revokeObjectURL(url),
		};
	} catch (err) {
		URL.revokeObjectURL(url);
		throw err;
	}
}

function renderCanvasDataUrl(
	source: CanvasImageSource,
	targetWidth: number,
	targetHeight: number,
	mimeType: CloudAllowedImageMime,
	quality: number,
): string {
	const canvas = document.createElement("canvas");
	canvas.width = targetWidth;
	canvas.height = targetHeight;
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("Canvas 2D context is unavailable for image downscaling.");
	ctx.drawImage(source, 0, 0, targetWidth, targetHeight);
	return canvas.toDataURL(mimeType, quality);
}

export interface DownscaleImageDeps {
	decode?: typeof decodeImageElement;
	render?: typeof renderCanvasDataUrl;
}

/**
 * Downscales & recompresses a user-selected image file client-side to fit RFC-010 §4.4.1 (`<= 512 KiB` base64,
 * PNG/JPEG/WebP only). Fast-paths already-compliant PNG/JPEG/WebP files without lossy recompression.
 */
export async function downscaleCloudImage(file: File, deps?: DownscaleImageDeps): Promise<DownscaledCloudImage> {
	if (!file.type || !file.type.startsWith("image/")) {
		throw new Error(`Unsupported file type "${file.type || "unknown"}". Choose a PNG, JPEG, or WebP image.`);
	}
	const dataUrl = await readBlobAsDataUrl(file);
	const parsed = stripDataUrlPrefix(dataUrl);
	if (ALLOWED_MIMES.has(parsed.mime) && parsed.base64.length <= CLOUD_MAX_IMAGE_BASE64_BYTES) {
		return {
			type: "image",
			name: file.name || "image",
			data: parsed.base64,
			mimeType: parsed.mime as CloudAllowedImageMime,
			originalBytes: file.size,
			encodedBase64Bytes: parsed.base64.length,
			downscaled: false,
		};
	}

	const decode = deps?.decode ?? decodeImageElement;
	const render = deps?.render ?? renderCanvasDataUrl;
	const decoded = await decode(file);
	try {
		const targetMimes: CloudAllowedImageMime[] = parsed.mime === "image/jpeg" ? ["image/jpeg", "image/webp"] : ["image/webp", "image/jpeg"];
		for (const maxEdge of MAX_EDGES) {
			const scale = Math.min(1, maxEdge / Math.max(1, decoded.width, decoded.height));
			const width = Math.max(1, Math.round(decoded.width * scale));
			const height = Math.max(1, Math.round(decoded.height * scale));
			for (const targetMime of targetMimes) {
				for (const quality of QUALITIES) {
					const encodedUrl = render(decoded.source, width, height, targetMime, quality);
					const out = stripDataUrlPrefix(encodedUrl);
					if (!ALLOWED_MIMES.has(out.mime)) continue;
					if (out.base64.length <= CLOUD_MAX_IMAGE_BASE64_BYTES) {
						return {
							type: "image",
							name: file.name || "image",
							data: out.base64,
							mimeType: out.mime as CloudAllowedImageMime,
							originalBytes: file.size,
							encodedBase64Bytes: out.base64.length,
							downscaled: true,
							width,
							height,
						};
					}
				}
			}
		}
	} finally {
		decoded.cleanup();
	}
	throw new Error(`Image "${file.name}" could not be compressed under 512 KiB base64.`);
}
