/**
 * Capability-gated Magpie custom avatar pack generator.
 *
 * Calls the Stage A node `images.*` RPCs (`images.listModels`, `images.generate`, `images.read`,
 * `images.release`) with bounded concurrency and unconditional job release, composites 25
 * circular-cropped 128×128 tiles onto a 640×640 5×5 sheet, and supports per-tile redraw.
 */
import type { NodeView } from "../client";
import {
	type ImagesGenerateResult,
	type ImagesListModelsResult,
	type ImagesReadResult,
	type MagpieImageModel,
	MAGPIE_IMAGES_CAPABILITY,
	type Requests,
	fromBase64Url,
} from "../contract";

export const TILE_SIZE = 128;
export const SHEET_GRID = 5;
export const TILE_COUNT = SHEET_GRID * SHEET_GRID;
export const SHEET_SIZE = TILE_SIZE * SHEET_GRID;
export const MAX_TILE_CONCURRENCY = 3;
export const DEFAULT_IMAGE_MODEL = "grok/grok-imagine-image";
export const MAX_TILE_BYTES = 20 * 1024 * 1024;
export const AVATAR_SHEET_MIME = "image/jpeg";
export const AVATAR_SHEET_QUALITY = 0.86;
export const AVATAR_SHEET_BACKGROUND = "#f5f3ee";
/** Stage A advertises `magpie-images`; accept `image-gen` as a forward-compatible alias. */
export const IMAGE_GEN_CAPABILITIES: readonly string[] = [MAGPIE_IMAGES_CAPABILITY, "image-gen"];
export const IMAGE_GEN_CAPABILITY = MAGPIE_IMAGES_CAPABILITY;

export type ImageGenRpcType = "images.listModels" | "images.generate" | "images.read" | "images.release";

export interface ImageGenTransport {
	request(type: ImageGenRpcType, params: Record<string, unknown>): Promise<unknown>;
	requestCancelable?(type: ImageGenRpcType, params: Record<string, unknown>, signal?: AbortSignal): { promise: Promise<unknown> };
}

interface ChannelLike {
	request: (type: never, params: never) => Promise<unknown>;
	requestCancelable?: (type: never, params: never, signal?: AbortSignal) => { promise: Promise<unknown> };
}

/** Adapts a `NodeChannel` (or any test double with `request`) to the image RPC transport. */
export function imageGenTransportFromChannel(channel: ChannelLike): ImageGenTransport {
	return {
		request: (type, params) => channel.request(type as never, params as never),
		...(typeof channel.requestCancelable === "function"
			? {
					requestCancelable: (type: string, params: Record<string, unknown>, signal?: AbortSignal) => ({
						promise: channel.requestCancelable!(type as never, params as never, signal).promise,
					}),
				}
			: {}),
	};
}

interface ChannelClientLike {
	channel?: (node: string) => unknown;
}

/** Returns an image RPC transport for the connected node channel, or `null` when it is not ready. */
export function imageGenTransportForNode(client: ChannelClientLike | null | undefined, nodeId: string): ImageGenTransport | null {
	if (!client || typeof client.channel !== "function") return null;
	let channel: unknown;
	try {
		channel = client.channel(nodeId);
	} catch {
		return null;
	}
	if (!channel || typeof channel !== "object") return null;
	if (typeof (channel as { request?: unknown }).request !== "function") return null;
	return imageGenTransportFromChannel(channel as ChannelLike);
}

export function hasImageGenCapability(capabilities: Iterable<string> | ReadonlySet<string> | undefined | null): boolean {
	if (!capabilities) return false;
	for (const capability of capabilities) {
		if (IMAGE_GEN_CAPABILITIES.includes(capability)) return true;
	}
	return false;
}

interface NodeCapabilityView {
	info?: { id?: string; name?: string };
	capabilities?: ReadonlySet<string>;
	link?: { kind: string; welcome?: { capabilities?: readonly string[] } };
}

interface CapabilityClientLike {
	hasCapability?: (node: string, capability: string) => boolean;
}

export function nodeHasImageGenCapability(node: NodeCapabilityView | NodeView, client?: CapabilityClientLike | null): boolean {
	const id = node.info?.id;
	if (id && typeof client?.hasCapability === "function") {
		for (const capability of IMAGE_GEN_CAPABILITIES) {
			try {
				if (client.hasCapability(id, capability)) return true;
			} catch {
				// Ignore capability lookup failures from an older client.
			}
		}
	}
	if (node.capabilities && hasImageGenCapability(node.capabilities)) return true;
	if (node.link?.kind === "ready" && hasImageGenCapability(node.link.welcome?.capabilities ?? [])) return true;
	return false;
}

/** Finds the first connected node advertising image generation. */
export function findImageGenNode(
	nodes: readonly (NodeView | NodeCapabilityView)[] | undefined | null,
	client?: CapabilityClientLike | null,
): NodeView | undefined {
	if (!nodes) return undefined;
	for (const node of nodes) {
		if (node.link && node.link.kind !== "ready") continue;
		if (nodeHasImageGenCapability(node, client)) return node as NodeView;
	}
	return undefined;
}

function makeAbortError(reason?: unknown): Error {
	const message =
		typeof reason === "string" ? reason : reason instanceof Error && reason.message ? reason.message : "Avatar pack generation cancelled.";
	if (typeof DOMException === "function") {
		try {
			return new DOMException(message, "AbortError");
		} catch {
			// Fall through to a plain Error.
		}
	}
	const error = new Error(message);
	error.name = "AbortError";
	return error;
}

function isAbortError(error: unknown): boolean {
	return Boolean(error && typeof error === "object" && (error as { name?: string }).name === "AbortError");
}

function errorMessage(error: unknown): string {
	if (error instanceof Error && error.message) return error.message;
	return typeof error === "string" && error.length > 0 ? error : "Image generation failed.";
}

async function requestImageRpc(
	transport: ImageGenTransport,
	type: ImageGenRpcType,
	params: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<unknown> {
	if (signal?.aborted) throw makeAbortError(signal.reason);
	if (signal && typeof transport.requestCancelable === "function") {
		return await transport.requestCancelable(type, params, signal).promise;
	}
	const pending = transport.request(type, params);
	if (!signal) return await pending;
	return await new Promise<unknown>((resolve, reject) => {
		let settled = false;
		const onAbort = () => {
			if (settled) return;
			settled = true;
			reject(makeAbortError(signal.reason));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		pending.then(
			(value) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

function cleanModel(raw: unknown): MagpieImageModel | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const rec = raw as Record<string, unknown>;
	if (typeof rec.id !== "string") return undefined;
	const id = rec.id.trim();
	if (!id) return undefined;
	const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : undefined;
	const ownedBy = typeof rec.ownedBy === "string" && rec.ownedBy.trim() ? rec.ownedBy.trim() : undefined;
	const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : undefined;
	return {
		id,
		...(name ? { name } : {}),
		...(ownedBy ? { ownedBy } : {}),
		...(label ? { label } : {}),
	};
}

/** Loads the node's available image models via `images.listModels`. */
export async function listImageModels(transport: ImageGenTransport, signal?: AbortSignal): Promise<MagpieImageModel[]> {
	const raw = (await requestImageRpc(transport, "images.listModels", {}, signal)) as ImagesListModelsResult | undefined;
	const models = Array.isArray(raw?.models) ? raw.models : [];
	const seen = new Set<string>();
	const cleaned: MagpieImageModel[] = [];
	for (const item of models.slice(0, 512)) {
		const model = cleanModel(item);
		if (!model || seen.has(model.id)) continue;
		seen.add(model.id);
		cleaned.push(model);
	}
	return cleaned;
}

/** Defaults to `grok/grok-imagine-image` when present, else the first listed model, else Magpie's default. */
export function chooseDefaultImageModel(models: readonly MagpieImageModel[]): string {
	if (models.some((model) => model.id === DEFAULT_IMAGE_MODEL)) return DEFAULT_IMAGE_MODEL;
	return models[0]?.id ?? "";
}

const AUTO_SUBJECT_DESCRIPTORS = [
	"Cheerful",
	"Calm",
	"Focused",
	"Curious",
	"Sleepy",
	"Confident",
	"Thoughtful",
	"Playful",
	"Serious",
	"Friendly",
	"Quiet",
	"Bold",
	"Gentle",
	"Bright",
	"Steady",
	"Keen",
	"Warm",
	"Cool",
	"Swift",
	"Patient",
	"Lively",
	"Measured",
	"Inventive",
	"Sturdy",
	"Sunny",
] as const;

function cleanSubject(raw: string): string {
	return raw
		.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 80);
}

export function autoTileSubjects(packName: string, count = TILE_COUNT): string[] {
	const base = cleanSubject(packName) || "Avatar";
	const total = Math.max(0, Math.min(count, TILE_COUNT));
	return Array.from({ length: total }, (_, index) => `${AUTO_SUBJECT_DESCRIPTORS[index % AUTO_SUBJECT_DESCRIPTORS.length]} ${base}`);
}

export function parseTileSubjects(input: string | readonly string[] | undefined): string[] {
	if (!input) return [];
	const parts = typeof input === "string" ? input.split(/[\n,]+/) : [...input];
	return parts.map((part) => cleanSubject(String(part))).filter((part) => part.length > 0);
}

/** Resolves exactly 25 subject labels, auto-filling any blank entries with clean variations. */
export function resolveTileSubjects(input: string | readonly string[] | undefined, packName: string): string[] {
	const auto = autoTileSubjects(packName, TILE_COUNT);
	const parsed = parseTileSubjects(input);
	return Array.from({ length: TILE_COUNT }, (_, index) => {
		const label = parsed[index];
		return label && label.length > 0 ? label : auto[index]!;
	});
}

export function buildTilePrompt(stylePrompt: string, subject: string): string {
	const style = stylePrompt.replace(/\s+/g, " ").trim() || "Clean avatar illustration";
	const label = cleanSubject(subject) || "Avatar";
	const prompt = `${style}. Subject: ${label}. Centered avatar portrait for a circular crop, clean simple background, no text, no watermark.`;
	return prompt.length <= 16_000 ? prompt : prompt.slice(0, 16_000);
}

export function createTileJobId(tileIndex: number, attempt = 0): string {
	let random = "";
	try {
		if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
			const bytes = crypto.getRandomValues(new Uint8Array(4));
			random = Array.from(bytes)
				.map((byte) => byte.toString(36).padStart(2, "0"))
				.join("")
				.slice(0, 8);
		}
	} catch {
		// Fall through to Math.random.
	}
	if (!random) random = Math.random().toString(36).slice(2, 10);
	const id = `tile_${tileIndex}_${attempt}_${Date.now().toString(36)}_${random}`;
	return id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
}

function concatBytes(chunks: readonly Uint8Array[], total: number): Uint8Array {
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.length;
	}
	return out;
}

function bytesToBase64(bytes: Uint8Array): string {
	const binaryParts: string[] = [];
	const chunkSize = 0x8000;
	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		const slice = bytes.subarray(offset, offset + chunkSize);
		let binary = "";
		for (let index = 0; index < slice.length; index += 1) binary += String.fromCharCode(slice[index]!);
		binaryParts.push(binary);
	}
	const binary = binaryParts.join("");
	if (typeof btoa === "function") return btoa(binary);
	const BufferCtor = (globalThis as { Buffer?: { from(input: Uint8Array): { toString(encoding: string): string } } }).Buffer;
	if (BufferCtor) return BufferCtor.from(bytes).toString("base64");
	throw new Error("Base64 encoding is unavailable.");
}

export function bytesToDataUrl(bytes: Uint8Array, mimeType = "image/png"): string {
	return `data:${mimeType || "image/png"};base64,${bytesToBase64(bytes)}`;
}

export interface GenerateAvatarTileOptions {
	jobId?: string;
	prompt: string;
	model?: string;
	size?: string;
	signal?: AbortSignal;
}

export interface GeneratedAvatarTile {
	jobId: string;
	mimeType: string;
	bytes: Uint8Array;
}

/**
 * Generates one tile: `images.generate` → ranged `images.read` until EOF → unconditional
 * `images.release` in `finally` (also triggered immediately on abort so queued/running node jobs free their slot).
 */
export async function generateAvatarTile(transport: ImageGenTransport, options: GenerateAvatarTileOptions): Promise<GeneratedAvatarTile> {
	const jobId = options.jobId ?? createTileJobId(0, 0);
	const signal = options.signal;
	let releasePromise: Promise<void> | undefined;
	const release = (): Promise<void> => {
		if (!releasePromise) {
			releasePromise = (async () => {
				try {
					await transport.request("images.release", { jobId });
				} catch {
					// Best-effort release: the node also expires jobs on its own.
				}
			})();
		}
		return releasePromise;
	};
	const onAbort = () => {
		void release();
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		if (signal?.aborted) throw makeAbortError(signal.reason);
		const params: Requests["images.generate"] = {
			jobId,
			prompt: options.prompt,
			...(options.model ? { model: options.model } : {}),
			...(options.size ? { size: options.size } : {}),
		};
		const generated = (await requestImageRpc(transport, "images.generate", params, signal)) as ImagesGenerateResult | undefined;
		if (signal?.aborted) throw makeAbortError(signal.reason);
		if (!generated || typeof generated !== "object") throw new Error("Image generation returned no result.");
		if (generated.status === "error") throw new Error(generated.error || "Image generation failed.");
		if (generated.status && generated.status !== "done" && generated.status !== "running") {
			throw new Error(`Unexpected image generation status: ${generated.status}`);
		}
		const mimeType = generated.mimeType || "image/png";
		const chunks: Uint8Array[] = [];
		let total = 0;
		let offset = 0;
		let expectedTotal = typeof generated.totalBytes === "number" ? generated.totalBytes : undefined;
		for (let guard = 0; guard < 2048; guard += 1) {
			if (signal?.aborted) throw makeAbortError(signal.reason);
			const read = (await requestImageRpc(transport, "images.read", { jobId, offset }, signal)) as ImagesReadResult | undefined;
			if (!read || typeof read !== "object") throw new Error("Image read returned no data.");
			const decoded = typeof read.data === "string" && read.data.length > 0 ? fromBase64Url(read.data) : new Uint8Array(0);
			if (decoded === undefined) throw new Error("Image data was not valid base64url.");
			if (decoded.length > 0) {
				chunks.push(decoded);
				total += decoded.length;
			}
			if (total > MAX_TILE_BYTES) throw new Error("Image generation returned an image that is too large.");
			const baseOffset = typeof read.offset === "number" && read.offset >= 0 ? read.offset : offset;
			const nextOffset = baseOffset + decoded.length;
			if (typeof read.totalBytes === "number" && Number.isFinite(read.totalBytes)) expectedTotal = read.totalBytes;
			if (read.eof || decoded.length === 0 || nextOffset <= offset) break;
			offset = nextOffset;
			if (expectedTotal !== undefined && offset >= expectedTotal) break;
		}
		if (total === 0) throw new Error("Image generation returned no image data.");
		return { jobId, mimeType, bytes: concatBytes(chunks, total) };
	} finally {
		signal?.removeEventListener("abort", onAbort);
		await release();
	}
}

export interface AvatarTileState {
	index: number;
	subject: string;
	status: "queued" | "generating" | "done" | "error" | "cancelled";
	jobId?: string;
	dataUrl?: string;
	mimeType?: string;
	error?: string;
}

export interface AvatarPackProgress {
	total: number;
	completed: number;
	failed: number;
	active: number;
	tiles: readonly AvatarTileState[];
}

export interface GenerateAvatarTilesOptions {
	transport: ImageGenTransport;
	name: string;
	prompt: string;
	model?: string;
	size?: string;
	subjects?: string | readonly string[];
	concurrency?: number;
	signal?: AbortSignal;
	createJobId?: (tileIndex: number, attempt: number) => string;
	onProgress?: (progress: AvatarPackProgress) => void;
}

export interface GeneratedAvatarTiles {
	tiles: AvatarTileState[];
	subjects: string[];
	jobIds: string[];
	cancelled: boolean;
}

/**
 * Generates all 25 tiles with bounded concurrency (capped at 3) and unique job ids per attempt.
 * Per-tile failures stay on their tile; cancellation aborts the loop and releases queued + in-flight jobs.
 */
export async function generateAvatarTiles(options: GenerateAvatarTilesOptions): Promise<GeneratedAvatarTiles> {
	const subjects = resolveTileSubjects(options.subjects, options.name);
	const concurrency = Math.max(1, Math.min(MAX_TILE_CONCURRENCY, Math.floor(options.concurrency ?? MAX_TILE_CONCURRENCY) || 1));
	const signal = options.signal;
	const tiles: AvatarTileState[] = subjects.map((subject, index) => ({
		index,
		subject,
		status: "queued",
		jobId: options.createJobId ? options.createJobId(index, 0) : createTileJobId(index, 0),
	}));
	const jobIds = tiles.map((tile) => tile.jobId!);
	const released = new Set<string>();
	const releaseOnce = async (jobId: string | undefined): Promise<void> => {
		if (!jobId || released.has(jobId)) return;
		released.add(jobId);
		try {
			await options.transport.request("images.release", { jobId });
		} catch {
			// Best-effort cleanup for a job that may never have reached the node.
		}
	};
	let active = 0;
	let completed = 0;
	let failed = 0;
	let cancelled = false;
	const emit = () => {
		options.onProgress?.({
			total: tiles.length,
			completed,
			failed,
			active,
			tiles: tiles.map((tile) => ({ ...tile })),
		});
	};
	emit();
	let nextIndex = 0;
	const worker = async (): Promise<void> => {
		while (true) {
			if (signal?.aborted) {
				cancelled = true;
				return;
			}
			const index = nextIndex;
			nextIndex += 1;
			if (index >= tiles.length) return;
			const tile = tiles[index]!;
			if (signal?.aborted) {
				tile.status = "cancelled";
				await releaseOnce(tile.jobId);
				cancelled = true;
				emit();
				return;
			}
			tile.status = "generating";
			active += 1;
			emit();
			try {
				const result = await generateAvatarTile(options.transport, {
					jobId: tile.jobId!,
					prompt: buildTilePrompt(options.prompt, tile.subject),
					...(options.model ? { model: options.model } : {}),
					...(options.size ? { size: options.size } : {}),
					...(signal ? { signal } : {}),
				});
				if (signal?.aborted) {
					tile.status = "cancelled";
					cancelled = true;
				} else {
					tile.status = "done";
					tile.mimeType = result.mimeType;
					tile.dataUrl = bytesToDataUrl(result.bytes, result.mimeType);
					delete tile.error;
					completed += 1;
				}
			} catch (error) {
				if (signal?.aborted || isAbortError(error)) {
					tile.status = "cancelled";
					tile.error = "Generation cancelled.";
					cancelled = true;
				} else {
					tile.status = "error";
					tile.error = errorMessage(error);
					failed += 1;
				}
			} finally {
				active -= 1;
				if (tile.jobId) released.add(tile.jobId);
				emit();
			}
		}
	};
	const workerCount = Math.min(concurrency, tiles.length);
	await Promise.all(Array.from({ length: workerCount }, () => worker()));
	if (signal?.aborted) cancelled = true;
	if (cancelled) {
		await Promise.all(
			tiles.map(async (tile) => {
				if (tile.status === "queued") {
					tile.status = "cancelled";
					tile.error = "Generation cancelled.";
					await releaseOnce(tile.jobId);
				}
			}),
		);
		emit();
	}
	return {
		tiles: tiles.map((tile) => ({ ...tile })),
		subjects,
		jobIds,
		cancelled,
	};
}

export interface AvatarSheetExportOptions {
	mimeType?: "image/jpeg" | "image/webp";
	quality?: number;
	background?: string;
	loadImage?: (src: string) => Promise<CanvasImageSource>;
	createCanvas?: (width: number, height: number) => HTMLCanvasElement;
}

function defaultCreateCanvas(width: number, height: number): HTMLCanvasElement {
	if (typeof document === "undefined") throw new Error("Canvas is unavailable.");
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	return canvas;
}

function defaultLoadImage(src: string): Promise<CanvasImageSource> {
	if (typeof Image === "undefined") return Promise.reject(new Error("Image loading is unavailable."));
	return new Promise<CanvasImageSource>((resolve, reject) => {
		const img = new Image();
		img.onload = () => resolve(img);
		img.onerror = () => reject(new Error("Could not load the generated image."));
		img.src = src;
		if (typeof img.decode === "function") {
			img.decode().then(
				() => resolve(img),
				() => {
					if (img.complete && img.naturalWidth > 0) resolve(img);
				},
			);
		}
	});
}

function sourceDimensions(source: CanvasImageSource): { width: number; height: number } {
	const candidate = source as {
		naturalWidth?: number;
		naturalHeight?: number;
		width?: number;
		height?: number;
		videoWidth?: number;
		videoHeight?: number;
	};
	const width = candidate.naturalWidth || candidate.videoWidth || candidate.width || TILE_SIZE;
	const height = candidate.naturalHeight || candidate.videoHeight || candidate.height || TILE_SIZE;
	return { width: width > 0 ? width : TILE_SIZE, height: height > 0 ? height : TILE_SIZE };
}

/** Draws an image cover-fitted into a 128×128 circular-clipped cell at `(x, y)`. */
export function drawCircularTile(ctx: CanvasRenderingContext2D, source: CanvasImageSource, x: number, y: number): void {
	const { width, height } = sourceDimensions(source);
	const scale = Math.max(TILE_SIZE / width, TILE_SIZE / height);
	const drawWidth = width * scale;
	const drawHeight = height * scale;
	const dx = x + (TILE_SIZE - drawWidth) / 2;
	const dy = y + (TILE_SIZE - drawHeight) / 2;
	ctx.save();
	ctx.beginPath();
	ctx.arc(x + TILE_SIZE / 2, y + TILE_SIZE / 2, TILE_SIZE / 2, 0, Math.PI * 2);
	ctx.closePath();
	ctx.clip();
	ctx.drawImage(source, dx, dy, drawWidth, drawHeight);
	ctx.restore();
}

function cellOrigin(tileIndex: number): { x: number; y: number } {
	const col = tileIndex % SHEET_GRID;
	const row = Math.floor(tileIndex / SHEET_GRID);
	return { x: col * TILE_SIZE, y: row * TILE_SIZE };
}

function exportCanvas(canvas: HTMLCanvasElement, options?: AvatarSheetExportOptions): string {
	const mimeType = options?.mimeType ?? AVATAR_SHEET_MIME;
	const quality = options?.quality ?? AVATAR_SHEET_QUALITY;
	const dataUrl = canvas.toDataURL(mimeType, quality);
	if (!dataUrl || !dataUrl.startsWith("data:image/")) throw new Error("Could not encode the avatar sheet.");
	return dataUrl;
}

/** Composites 25 tile data URLs (or image sources) onto one 640×640 5×5 sheet and exports a JPEG data URL. */
export async function compositeAvatarSheet(
	tileSources: readonly (string | CanvasImageSource | null | undefined)[],
	options?: AvatarSheetExportOptions,
): Promise<string> {
	const createCanvas = options?.createCanvas ?? defaultCreateCanvas;
	const loadImage = options?.loadImage ?? defaultLoadImage;
	const canvas = createCanvas(SHEET_SIZE, SHEET_SIZE);
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("Canvas 2D is unavailable.");
	ctx.fillStyle = options?.background ?? AVATAR_SHEET_BACKGROUND;
	ctx.fillRect(0, 0, SHEET_SIZE, SHEET_SIZE);
	if (typeof ctx.imageSmoothingEnabled === "boolean") ctx.imageSmoothingEnabled = true;
	for (let index = 0; index < TILE_COUNT; index += 1) {
		const source = tileSources[index];
		if (!source) continue;
		const image = typeof source === "string" ? await loadImage(source) : source;
		const { x, y } = cellOrigin(index);
		drawCircularTile(ctx, image, x, y);
	}
	return exportCanvas(canvas, options);
}

/** Redraws a single 128×128 cell onto an existing 640×640 sheet, preserving the other 24 tiles. */
export async function redrawAvatarSheetTile(
	sheetDataUrl: string | null | undefined,
	tileIndex: number,
	tileDataUrl: string | CanvasImageSource,
	options?: AvatarSheetExportOptions,
): Promise<string> {
	if (!Number.isInteger(tileIndex) || tileIndex < 0 || tileIndex >= TILE_COUNT) {
		throw new Error(`Tile index out of range: ${tileIndex}`);
	}
	const createCanvas = options?.createCanvas ?? defaultCreateCanvas;
	const loadImage = options?.loadImage ?? defaultLoadImage;
	const canvas = createCanvas(SHEET_SIZE, SHEET_SIZE);
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("Canvas 2D is unavailable.");
	const background = options?.background ?? AVATAR_SHEET_BACKGROUND;
	ctx.fillStyle = background;
	ctx.fillRect(0, 0, SHEET_SIZE, SHEET_SIZE);
	if (sheetDataUrl) {
		const sheet = await loadImage(sheetDataUrl);
		ctx.drawImage(sheet, 0, 0, SHEET_SIZE, SHEET_SIZE);
	}
	const { x, y } = cellOrigin(tileIndex);
	ctx.save();
	ctx.beginPath();
	ctx.rect(x, y, TILE_SIZE, TILE_SIZE);
	ctx.clip();
	ctx.fillStyle = background;
	ctx.fillRect(x, y, TILE_SIZE, TILE_SIZE);
	ctx.restore();
	const tile = typeof tileDataUrl === "string" ? await loadImage(tileDataUrl) : tileDataUrl;
	drawCircularTile(ctx, tile, x, y);
	return exportCanvas(canvas, options);
}

export interface GenerateAvatarPackOptions extends GenerateAvatarTilesOptions {
	export?: AvatarSheetExportOptions;
}

export interface GeneratedAvatarPack extends GeneratedAvatarTiles {
	sheetDataUrl: string | null;
}

/** Generates all 25 tiles and composites the sheet when every tile succeeded. */
export async function generateAvatarPack(options: GenerateAvatarPackOptions): Promise<GeneratedAvatarPack> {
	const result = await generateAvatarTiles(options);
	const complete =
		!result.cancelled &&
		result.tiles.length === TILE_COUNT &&
		result.tiles.every((tile) => tile.status === "done" && Boolean(tile.dataUrl));
	const sheetDataUrl = complete
		? await compositeAvatarSheet(
				result.tiles.map((tile) => tile.dataUrl!),
				options.export,
			)
		: null;
	return { ...result, sheetDataUrl };
}

export interface RedrawAvatarTileOptions {
	transport: ImageGenTransport;
	prompt: string;
	subject: string;
	model?: string;
	size?: string;
	signal?: AbortSignal;
	/** Existing 640×640 sheet to update in place; omitted for a fresh/partial draft. */
	sheetDataUrl?: string | null;
	tileIndex: number;
	attempt?: number;
	createJobId?: (tileIndex: number, attempt: number) => string;
	export?: AvatarSheetExportOptions;
}

export interface RedrawnAvatarTile {
	jobId: string;
	tileIndex: number;
	subject: string;
	dataUrl: string;
	mimeType: string;
	sheetDataUrl: string | null;
}

/** Generates a brand-new job id for one tile, releases it, and redraws only that cell on the sheet. */
export async function redrawAvatarTile(options: RedrawAvatarTileOptions): Promise<RedrawnAvatarTile> {
	const attempt = options.attempt ?? 1;
	const jobId = options.createJobId ? options.createJobId(options.tileIndex, attempt) : createTileJobId(options.tileIndex, attempt);
	const result = await generateAvatarTile(options.transport, {
		jobId,
		prompt: buildTilePrompt(options.prompt, options.subject),
		...(options.model ? { model: options.model } : {}),
		...(options.size ? { size: options.size } : {}),
		...(options.signal ? { signal: options.signal } : {}),
	});
	const dataUrl = bytesToDataUrl(result.bytes, result.mimeType);
	if (options.signal?.aborted) throw makeAbortError(options.signal.reason);
	let sheetDataUrl: string | null = null;
	if (options.sheetDataUrl) {
		sheetDataUrl = await redrawAvatarSheetTile(options.sheetDataUrl, options.tileIndex, dataUrl, options.export);
	}
	return {
		jobId,
		tileIndex: options.tileIndex,
		subject: options.subject,
		dataUrl,
		mimeType: result.mimeType,
		sheetDataUrl,
	};
}
