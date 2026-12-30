/**
 * Makes a picture small enough to be sent. A step is a size and a quality; the first step that fits is taken. The order keeps small
 * text legible: size matters more than quality, down to `TEXT_EDGE`. The numbers were chosen by looking at Retina screenshots.
 */

/** Long edge in px up to which quality gives way last. The providers scale larger pictures down to about this. */
const TEXT_EDGE = 1568;
const GOOD = 0.85;
/** At the full size, or at `TEXT_EDGE`. Small Chinese text can still be read at the last one. */
const LOWER = [0.7, 0.55, 0.4] as const;
const LARGE_EDGES = [2560, 2240, 2048, 1792, TEXT_EDGE] as const;
const SMALL_STEPS = [
	[1280, 0.5],
	[1152, 0.5],
	[1024, 0.5],
	[1024, 0.35],
	[768, 0.4],
	[512, 0.4],
	[384, 0.4],
] as const;

/** The format has no larger pictures. */
const WEBP_EDGE = 16_383;

export type SentImageMime = "image/png" | "image/jpeg" | "image/webp";

export interface ImageStep {
	width: number;
	height: number;
	quality: number;
}
export interface DecodedImage {
	width: number;
	height: number;
	source: CanvasImageSource;
	cleanup: () => void;
}
export interface EncodedImage {
	mimeType: SentImageMime;
	/** Base64. */
	data: string;
}

/** What a browser does; tests bring their own. */
export interface ShrinkDeps {
	/** Upright, as the EXIF of a photo says, and only the first frame. Rejects when the browser cannot read the picture. */
	decode?: (blob: Blob) => Promise<DecodedImage>;
	/** A data URL. Its type is another one when the browser cannot write `mimeType`. Rejects when the canvas would be too large. */
	render?: (source: CanvasImageSource, width: number, height: number, mimeType: SentImageMime, quality: number) => string | Promise<string>;
}

/** The steps for a picture of this size, best first. Never larger than the picture. `largest` and `smallest` are long edges. */
export function imageSteps(
	width: number,
	height: number,
	{ largest = Number.POSITIVE_INFINITY, smallest }: { largest?: number; smallest: number },
): ImageStep[] {
	const long = Math.max(1, width, height);
	const step = (edge: number, quality: number): ImageStep => {
		const scale = Math.min(1, edge / long);
		return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality };
	};
	const top = Math.min(long, largest);
	return [
		step(top, GOOD),
		...LARGE_EDGES.filter((edge) => edge < top).map((edge) => step(edge, GOOD)),
		...LOWER.map((quality) => step(Math.min(top, TEXT_EDGE), quality)),
		...SMALL_STEPS.filter(([edge]) => edge < top && edge >= smallest).map(([edge, quality]) => step(edge, quality)),
	];
}

/**
 * Finds the first of `count` steps that fits, when each one gives fewer bytes than the one before. `fits` is undefined for a step that
 * nobody tried: then the answer is the step to try next. Undefined when none fits.
 */
export function findStep(
	count: number,
	first: number,
	fits: (step: number) => boolean | undefined,
): { step: number } | { ask: number } | undefined {
	let low = 0;
	let high = count;
	let next = Math.min(first, count - 1);
	while (low < high) {
		const fit = fits(next);
		if (fit === undefined) return { ask: next };
		if (fit) high = next;
		else low = next + 1;
		next = (low + high) >> 1;
	}
	return low < count ? { step: low } : undefined;
}

export function readAsDataUrl(blob: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => (typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("Could not read image file.")));
		reader.onerror = () => reject(reader.error ?? new Error("Could not read image file."));
		reader.readAsDataURL(blob);
	});
}

export function splitDataUrl(dataUrl: string): { mimeType: string; data: string } {
	const comma = dataUrl.indexOf(",");
	const match = /^data:([^;,]+).*;base64$/i.exec(dataUrl.slice(0, Math.max(0, comma)));
	if (!match) throw new Error("Invalid image encoding.");
	return { mimeType: match[1]!.toLowerCase(), data: dataUrl.slice(comma + 1) };
}

export async function decodeImage(blob: Blob): Promise<DecodedImage> {
	if (typeof createImageBitmap === "function") {
		try {
			const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
			return { width: bitmap.width, height: bitmap.height, source: bitmap, cleanup: () => bitmap.close() };
		} catch {
			// Not for SVG, and in some browsers not for every type that an <img> shows.
		}
	}
	const url = URL.createObjectURL(blob);
	const cleanup = () => URL.revokeObjectURL(url);
	try {
		const image = new Image();
		await new Promise<void>((resolve, reject) => {
			image.onload = () => resolve();
			image.onerror = () => reject(new Error("Browser could not decode this image."));
			image.src = url;
		});
		if (!image.naturalWidth || !image.naturalHeight) throw new Error("This image has no size.");
		return { width: image.naturalWidth, height: image.naturalHeight, source: image, cleanup };
	} catch (error) {
		cleanup();
		throw error;
	}
}

/** Transparent parts get the ground of the page, or JPEG would make them black. */
const pageGround = (): string => getComputedStyle(document.documentElement).getPropertyValue("--color-page").trim() || "#ffffff";

/** `toBlob` encodes beside the page, several pictures at once. A worker of our own was slower and held up the page as long. */
async function renderImage(
	source: CanvasImageSource,
	width: number,
	height: number,
	mimeType: SentImageMime,
	quality: number,
): Promise<string> {
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	const context = canvas.getContext("2d");
	if (!context) throw new Error("Canvas 2D context is unavailable for image downscaling.");
	context.fillStyle = pageGround();
	context.fillRect(0, 0, width, height);
	context.imageSmoothingQuality = "high";
	context.drawImage(source, 0, 0, width, height);
	const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mimeType, quality));
	// Safari gives the memory of a canvas back late.
	canvas.width = 0;
	if (!blob) throw new Error("The image is too large for this browser.");
	return readAsDataUrl(blob);
}

export class ImageEncoder {
	readonly decode: (blob: Blob) => Promise<DecodedImage>;
	readonly #render: NonNullable<ShrinkDeps["render"]>;
	/** Safari cannot write WebP and answers with a PNG. */
	#webp = true;

	constructor({ decode = decodeImage, render = renderImage }: ShrinkDeps = {}) {
		this.decode = decode;
		this.#render = render;
	}

	/** Undefined when the browser cannot draw a picture of this size. */
	async encode({ source }: DecodedImage, { width, height, quality }: ImageStep, only?: "image/jpeg"): Promise<EncodedImage | undefined> {
		const write = async (mimeType: "image/webp" | "image/jpeg"): Promise<EncodedImage | "other type" | undefined> => {
			try {
				const made = splitDataUrl(await this.#render(source, width, height, mimeType, quality));
				return made.mimeType === mimeType ? { mimeType, data: made.data } : "other type";
			} catch (error) {
				console.warn("pika: a picture could not be encoded as", mimeType, width, height, error);
				return undefined;
			}
		};
		if (this.#webp && !only && Math.max(width, height) <= WEBP_EDGE) {
			const made = await write("image/webp");
			if (made === "other type") this.#webp = false;
			else if (made) return made;
		}
		const made = await write("image/jpeg");
		return made === "other type" ? undefined : made;
	}
}

/** The best encoding of the picture with at most `limit` characters of base64. Undefined when no step fits. */
export async function shrinkImage(
	blob: Blob,
	{ limit, ...edges }: { limit: number; largest?: number; smallest: number },
	deps?: ShrinkDeps,
): Promise<(EncodedImage & { width: number; height: number }) | undefined> {
	const encoder = new ImageEncoder(deps);
	const decoded = await encoder.decode(blob);
	try {
		const steps = imageSteps(decoded.width, decoded.height, edges);
		const made = new Map<number, EncodedImage | undefined>();
		for (;;) {
			const found = findStep(steps.length, 0, (step) =>
				made.has(step) ? (made.get(step)?.data.length ?? Number.POSITIVE_INFINITY) <= limit : undefined,
			);
			if (found && "ask" in found) {
				made.set(found.ask, await encoder.encode(decoded, steps[found.ask]!));
				continue;
			}
			const last = steps.at(-1)!;
			const [step, result] = found ? [steps[found.step]!, made.get(found.step)] : [last, await encoder.encode(decoded, last, "image/jpeg")];
			return result && result.data.length <= limit ? { ...result, width: step.width, height: step.height } : undefined;
		}
	} finally {
		decoded.cleanup();
	}
}
