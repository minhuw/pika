/** Reading requests and writing answers. */
import { DocumentError } from "@pika/documents";

export const JSON_BYTES = 256 * 1024;

export const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "no-store" } });
export const empty = () => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });

export async function readBody(request: Request, limit: number): Promise<Uint8Array> {
	const tooLarge = () => new DocumentError("too_large", `The request is larger than ${limit} bytes`, { limit });
	if (Number(request.headers.get("content-length") ?? 0) > limit) throw tooLarge();
	const parts: Uint8Array[] = [];
	let size = 0;
	const reader = request.body?.getReader();
	for (let next = await reader?.read(); next && !next.done; next = await reader?.read()) {
		size += next.value.byteLength;
		if (size > limit) {
			await reader?.cancel();
			throw tooLarge();
		}
		parts.push(next.value);
	}
	const out = new Uint8Array(size);
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.byteLength;
	}
	return out;
}
function parseJsonObject(bytes: Uint8Array): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch (error) {
		if (error instanceof DocumentError) throw error;
		throw new DocumentError("invalid_request", "The body is not valid JSON");
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new DocumentError("invalid_request", "The body must be a JSON object");
	return value as Record<string, unknown>;
}
export async function readJson(request: Request, limit = JSON_BYTES): Promise<Record<string, unknown>> {
	return parseJsonObject(await readBody(request, limit));
}
/** For backwards-compatible mutations whose JSON body is optional: an empty body is `{}`. */
export async function readOptionalJson(request: Request, limit = JSON_BYTES): Promise<Record<string, unknown>> {
	const bytes = await readBody(request, limit);
	return bytes.byteLength === 0 ? {} : parseJsonObject(bytes);
}

export function text(body: Record<string, unknown>, field: string): string {
	const value = body[field];
	if (typeof value !== "string" || value === "") throw new DocumentError("invalid_request", `\`${field}\` must be a non-empty string`);
	return value;
}
export function optionalText(body: Record<string, unknown>, field: string): string | undefined {
	return body[field] === undefined || body[field] === null ? undefined : text(body, field);
}

/** Files come from the owner or an agent and may be hostile: a browser must neither guess their type nor run them. */
export function binary(body: Uint8Array | ReadableStream<Uint8Array>, mimeType: string, cache = "no-store"): Response {
	return new Response(body as BodyInit, {
		headers: {
			"content-type": mimeType,
			"cache-control": cache,
			"content-disposition": "attachment",
			"content-security-policy": "default-src 'none'; sandbox",
			"x-content-type-options": "nosniff",
		},
	});
}
