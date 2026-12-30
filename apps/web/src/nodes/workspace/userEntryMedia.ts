import { parseEpochMs } from "../../lib/epoch";
import { asRecord, contentText } from "../../session/timeline";
import { type AgentAttachEntry, type OversizedSessionEntryStub, type SessionEntryRecord, sanitize } from "../contract";

/** Cap automatic on-demand `agent.entry_read` fetches for user image previews so huge entries never stream unprompted. */
export const AUTO_LOAD_USER_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

export interface UserPromptImage {
	key: string;
	name: string;
	mimeType?: string;
	byteLength?: number;
	data?: string;
	omitted?: boolean;
}

export interface ParsedUserEntry {
	id: string;
	text: string;
	images: UserPromptImage[];
	timestamp?: number;
	needsLoad: boolean;
}

export const isOversizedSessionEntry = (entry: AgentAttachEntry): entry is OversizedSessionEntryStub =>
	"oversized" in entry && entry.oversized === true;

const isOversizedStub = isOversizedSessionEntry;

const USER_ROLE_RE = /"role"\s*:\s*"user"/;
const IMAGE_BLOCK_RE = /"type"\s*:\s*"image"/;

function decodedBase64Bytes(base64: string): number {
	const trimmed = base64.trim();
	if (trimmed.length === 0) return 0;
	const pad = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0;
	return Math.max(0, Math.floor((trimmed.length * 3) / 4) - pad);
}

export function formatUserImageName(mimeType?: string, explicitName?: string): string {
	const cleaned = typeof explicitName === "string" ? sanitize(explicitName).trim() : "";
	if (cleaned) return cleaned;
	const normalized = typeof mimeType === "string" ? mimeType.split(";")[0]?.trim().toLowerCase() : "";
	switch (normalized) {
		case "image/png":
			return "PNG image";
		case "image/jpeg":
		case "image/jpg":
			return "JPEG image";
		case "image/webp":
			return "WebP image";
		case "image/gif":
			return "GIF image";
		case "image/avif":
			return "AVIF image";
		case "image/bmp":
			return "BMP image";
		default:
			return "Image";
	}
}

/** Reads a JSON string literal starting just after its opening `"`, tolerating truncated previews. */
function readJsonStringLiteral(source: string, startIndex: number): { value: string; closed: boolean; endIndex: number } {
	let out = "";
	let i = startIndex;
	while (i < source.length) {
		const ch = source[i]!;
		if (ch === '"') {
			return { value: out, closed: true, endIndex: i + 1 };
		}
		if (ch === "\\") {
			if (i + 1 >= source.length) break;
			const next = source[i + 1]!;
			switch (next) {
				case '"':
				case "\\":
				case "/":
					out += next;
					i += 2;
					break;
				case "b":
					out += "\b";
					i += 2;
					break;
				case "f":
					out += "\f";
					i += 2;
					break;
				case "n":
					out += "\n";
					i += 2;
					break;
				case "r":
					out += "\r";
					i += 2;
					break;
				case "t":
					out += "\t";
					i += 2;
					break;
				case "u": {
					const hex = source.slice(i + 2, i + 6);
					if (hex.length === 4 && /^[0-9a-fA-F]{4}$/.test(hex)) {
						out += String.fromCharCode(Number.parseInt(hex, 16));
						i += 6;
					} else {
						return { value: out, closed: false, endIndex: source.length };
					}
					break;
				}
				default:
					out += next;
					i += 2;
					break;
			}
			continue;
		}
		out += ch;
		i += 1;
	}
	// Strip a trailing preview ellipsis appended when `previewText()` sliced mid-string.
	if (out.endsWith("…")) out = out.slice(0, -1);
	return { value: out, closed: false, endIndex: source.length };
}

function readJsonFieldString(source: string, pattern: RegExp): { value: string; closed: boolean } | undefined {
	const match = pattern.exec(source);
	if (!match) return undefined;
	const start = match.index + match[0].length;
	const lit = readJsonStringLiteral(source, start);
	return { value: lit.value, closed: lit.closed };
}

function extractImagesFromContent(content: unknown, entryId: string): UserPromptImage[] {
	if (!Array.isArray(content)) return [];
	const out: UserPromptImage[] = [];
	let imgIdx = 0;
	for (const block of content) {
		const b = asRecord(block);
		if (!b || b.type !== "image") continue;
		const mimeType = typeof b.mimeType === "string" && b.mimeType.trim() ? b.mimeType.trim() : undefined;
		const explicitName =
			typeof b.name === "string"
				? b.name
				: typeof b.fileName === "string"
					? b.fileName
					: typeof b.filename === "string"
						? b.filename
						: undefined;
		const data = typeof b.data === "string" && b.data.trim().length > 0 ? b.data : undefined;
		const omitted = b.omitted === true || !data;
		const rawByteLength =
			typeof b.byteLength === "number" && Number.isFinite(b.byteLength) && b.byteLength >= 0
				? Math.round(b.byteLength)
				: data
					? decodedBase64Bytes(data)
					: undefined;
		out.push({
			key: `${entryId}:img:${imgIdx}`,
			name: formatUserImageName(mimeType, explicitName),
			...(mimeType ? { mimeType } : {}),
			...(rawByteLength !== undefined ? { byteLength: rawByteLength } : {}),
			...(data ? { data } : {}),
			...(omitted ? { omitted: true } : {}),
		});
		imgIdx += 1;
	}
	return out;
}

export function isLegacyOversizedUserStub(stub: OversizedSessionEntryStub): boolean {
	return stub.type === "message" && USER_ROLE_RE.test(stub.preview);
}

/**
 * Extracts best-effort words, image fallback metadata, and timestamp from an N-1 `pika-node`
 * `OversizedSessionEntryStub` representing a `role: "user"` message.
 */
export function extractOversizedUserStubPreview(stub: OversizedSessionEntryStub):
	| {
			text: string;
			images: UserPromptImage[];
			timestamp?: number;
	  }
	| undefined {
	if (!isLegacyOversizedUserStub(stub)) return undefined;
	const preview = stub.preview;
	const timestampField = readJsonFieldString(preview, /"timestamp"\s*:\s*"/);
	const timestamp = timestampField?.closed ? parseEpochMs(timestampField.value) : undefined;

	const textParts: string[] = [];
	const textBlockRe = /"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*"/g;
	let sawClosedTextBlock = false;
	for (let m = textBlockRe.exec(preview); m !== null; m = textBlockRe.exec(preview)) {
		const lit = readJsonStringLiteral(preview, m.index + m[0].length);
		textParts.push(lit.value);
		if (lit.closed) sawClosedTextBlock = true;
		textBlockRe.lastIndex = lit.endIndex;
	}
	if (textParts.length === 0) {
		const textFirstRe = /"text"\s*:\s*"/g;
		for (let m = textFirstRe.exec(preview); m !== null; m = textFirstRe.exec(preview)) {
			const lit = readJsonStringLiteral(preview, m.index + m[0].length);
			textParts.push(lit.value);
			if (lit.closed) sawClosedTextBlock = true;
			textFirstRe.lastIndex = lit.endIndex;
		}
	}
	if (textParts.length === 0) {
		const plainContent = readJsonFieldString(preview, /"content"\s*:\s*"/);
		if (plainContent) textParts.push(plainContent.value);
	}
	const text = textParts.join("");

	const images: UserPromptImage[] = [];
	const hasImageMarker = IMAGE_BLOCK_RE.test(preview);
	const hasArrayContent = /"content"\s*:\s*\[/.test(preview);
	if (hasImageMarker || (hasArrayContent && (text.length === 0 || sawClosedTextBlock))) {
		const mimeField = readJsonFieldString(preview, /"mimeType"\s*:\s*"/);
		const nameField =
			readJsonFieldString(preview, /"name"\s*:\s*"/) ??
			readJsonFieldString(preview, /"fileName"\s*:\s*"/) ??
			readJsonFieldString(preview, /"filename"\s*:\s*"/);
		const mimeType = mimeField?.closed ? mimeField.value : undefined;
		const explicitName = nameField?.closed ? nameField.value : undefined;
		images.push({
			key: `${stub.id}:stub:0`,
			name: formatUserImageName(mimeType, explicitName),
			...(mimeType ? { mimeType } : {}),
			byteLength: Math.max(1, Math.round((stub.byteLength * 3) / 4)),
			omitted: true,
		});
	}

	return {
		text,
		images,
		...(timestamp !== undefined ? { timestamp } : {}),
	};
}

/** Returns extracted user words for optimistic-prompt reconciliation when `entry` is a legacy oversized user stub. */
export function extractOversizedUserStubText(stub: OversizedSessionEntryStub): string | undefined {
	return extractOversizedUserStubPreview(stub)?.text;
}

export function isUserAttachEntry(entry: AgentAttachEntry): boolean {
	if (isOversizedStub(entry)) return isLegacyOversizedUserStub(entry);
	const rec = entry as SessionEntryRecord;
	return asRecord(rec.message)?.role === "user";
}

function parseLoadedUserJson(
	loadedContent: string | undefined,
	entryId: string,
):
	| {
			text: string;
			images: UserPromptImage[];
			timestamp?: number;
	  }
	| undefined {
	if (!loadedContent) return undefined;
	try {
		const parsed = asRecord(JSON.parse(loadedContent));
		if (!parsed || parsed.type !== "message") return undefined;
		const msg = asRecord(parsed.message);
		if (msg?.role !== "user") return undefined;
		const timestamp = parseEpochMs(parsed.timestamp) ?? parseEpochMs(msg.timestamp);
		return {
			text: contentText(msg.content, ""),
			images: extractImagesFromContent(msg.content, entryId),
			...(timestamp !== undefined ? { timestamp } : {}),
		};
	} catch {
		return undefined;
	}
}

/**
 * Parses a transcript entry into renderable user words and image previews/fallbacks.
 * Handles normal user entries, compacted user entries (`omitted: true`), and legacy N-1
 * `OversizedSessionEntryStub` user messages, merging any lazily-loaded full entry content.
 */
export function parseUserEntryMedia(entry: AgentAttachEntry, loadedContent?: string): ParsedUserEntry | undefined {
	if (isOversizedStub(entry)) {
		const loaded = parseLoadedUserJson(loadedContent, entry.id);
		if (loaded) {
			return {
				id: entry.id,
				text: loaded.text,
				images: loaded.images,
				...(loaded.timestamp !== undefined ? { timestamp: loaded.timestamp } : {}),
				needsLoad: false,
			};
		}
		const preview = extractOversizedUserStubPreview(entry);
		if (!preview) return undefined;
		return {
			id: entry.id,
			text: preview.text,
			images: preview.images,
			...(preview.timestamp !== undefined ? { timestamp: preview.timestamp } : {}),
			needsLoad: !loadedContent && entry.byteLength <= AUTO_LOAD_USER_IMAGE_MAX_BYTES,
		};
	}

	const rec = entry as SessionEntryRecord;
	const msg = asRecord(rec.message);
	if (msg?.role !== "user") return undefined;
	const text = contentText(msg.content, "");
	const images = extractImagesFromContent(msg.content, rec.id);
	const timestamp = parseEpochMs(rec.timestamp) ?? parseEpochMs(msg.timestamp);

	let mergedImages = images;
	if (loadedContent && images.some((img) => img.omitted && !img.data)) {
		const loaded = parseLoadedUserJson(loadedContent, rec.id);
		if (loaded && loaded.images.length > 0) {
			mergedImages = images.map((img, idx) => {
				if (img.data || !img.omitted) return img;
				const match = loaded.images[idx];
				if (!match?.data) return img;
				const nextMime = img.mimeType ?? match.mimeType;
				const nextBytes = img.byteLength ?? match.byteLength;
				return {
					key: img.key,
					name: img.name === "Image" && match.name !== "Image" ? match.name : img.name,
					...(nextMime ? { mimeType: nextMime } : {}),
					...(nextBytes !== undefined ? { byteLength: nextBytes } : {}),
					data: match.data,
				};
			});
		}
	}

	const omittedImages = mergedImages.filter((img) => img.omitted && !img.data);
	const totalOmittedBytes = omittedImages.reduce((sum, img) => sum + (img.byteLength ?? 0), 0);
	const needsLoad = omittedImages.length > 0 && !loadedContent && totalOmittedBytes <= AUTO_LOAD_USER_IMAGE_MAX_BYTES;

	return {
		id: rec.id,
		text,
		images: mergedImages,
		...(timestamp !== undefined ? { timestamp } : {}),
		needsLoad,
	};
}
