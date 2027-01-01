/**
 * What a document that a message names says about itself: type, title, last edit, and the start of its content. All of it
 * comes from the document each time, so nothing of it outlives the document: once the server says that it is gone, the
 * title and the content are dropped everywhere at once.
 */
import type { DocumentsClient, DocumentSummary } from "@pika/documents";
import { keepPreviousData, type QueryClient, queryOptions, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, type PikaApi, useApi } from "./api";
import { plainDocuments } from "./documentRefs";
import { useFailure } from "./hooks";
import { late } from "./late";

/** The client brings the document engine, so it loads with the first document that is named. */
const engine = late(() =>
	Promise.all([import("../documents/client"), import("../documents/trash")]).then(([{ documentsClientFor }, { trashOf }]) => ({
		documentsClientFor,
		trashOf,
	})),
);
export const loadDocuments = async (api: PikaApi): Promise<DocumentsClient> => (await engine()).documentsClientFor(api);

/** `openProposals` is not in every server's answer. */
export type SummaryFacts = DocumentSummary & { openProposals?: number };
type Gone = { state: "trash"; canShow: boolean } | { state: "missing" };
type Answer = { state: "ready"; summary: SummaryFacts; fromDevice?: true } | Gone;
export type DocumentFacts = { state: "loading" } | Answer | { state: "unreachable"; retry: () => void; retrying: boolean };

/** Under the key of the list of documents, so that a change known there is asked for here, too. */
const KEY = "documents";
const factsKey = (api: PikaApi, id: string) => [KEY, "facts", api.url(""), id] as const;
const bodyKey = (api: PikaApi, id: string) => [KEY, "body", api.url(""), id] as const;
const FRESH_MS = 15_000;
const ASK_AGAIN_MS = 60_000;

/** The wire code, also of an error whose class is not loaded here. */
const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

async function trashed(api: PikaApi): Promise<Gone> {
	const { documentsClientFor, trashOf } = await engine();
	return { state: "trash", canShow: (await trashOf(documentsClientFor(api))?.probeTrash()) === "supported" };
}

async function ask(api: PikaApi, queries: QueryClient, id: string): Promise<Answer> {
	const gone = (answer: Gone): Gone => {
		queries.removeQueries({ queryKey: bodyKey(api, id) });
		return answer;
	};
	const client = await loadDocuments(api);
	try {
		return { state: "ready", summary: await client.get(id) };
	} catch (error) {
		const code = codeOf(error);
		if (code === "deleted") return gone(await trashed(api));
		if (code === "not_found" || code === "forbidden") return gone({ state: "missing" });
		// No answer. What the server said last holds; that a document is gone is not undone by a copy on this device.
		const last = queries.getQueryData<Answer>(factsKey(api, id));
		if (last && last.state !== "ready") return last;
		const local = await client.listLocal().then(
			(items) => items.find((item) => item.id === id),
			() => undefined,
		);
		if (local?.deleted) return gone({ state: "missing" });
		if (local?.summary && local.summary.updatedAt > (last?.summary.updatedAt ?? 0)) {
			return { state: "ready", summary: local.summary, fromDevice: true };
		}
		if (last) return last;
		throw error;
	}
}

const factsOf = (api: PikaApi, queries: QueryClient, id: string) =>
	queryOptions({
		queryKey: factsKey(api, id),
		queryFn: () => ask(api, queries, id),
		staleTime: FRESH_MS,
		refetchInterval: ASK_AGAIN_MS,
		// Without a network the copy of this device is shown, instead of waiting for the connection.
		networkMode: "always",
		refetchOnReconnect: "always",
		retry: false,
	});

export function useDocumentFacts(id: string): DocumentFacts {
	const api = useApi();
	const query = useQuery(factsOf(api, useQueryClient(), id));
	const failure = useFailure(query);
	if (query.data) return query.data;
	return failure ? { state: "unreachable", retry: () => void query.refetch(), retrying: query.isFetching } : { state: "loading" };
}

/** Undefined while the document has not answered. */
export function useDocumentAnswers(ids: readonly string[]): { id: string; answer: Answer | undefined }[] {
	const api = useApi();
	const queries = useQueryClient();
	const found = useQueries({ queries: ids.map((id) => factsOf(api, queries, id)) });
	return ids.map((id, i) => ({ id, answer: found[i]?.data }));
}

/** For whoever changed the document, or had it open: what is shown of it is asked for again. */
export const refreshDocumentFacts = (queries: QueryClient, api: PikaApi, id: string): Promise<void> =>
	queries.invalidateQueries({ queryKey: factsKey(api, id) });

// --- The start of the content --------------------------------------------------------------------------------------

export type DocumentBody = { kind: "none" } | { kind: "text"; excerpt: string } | { kind: "picture"; svg: Blob };
const NO_BODY: DocumentBody = { kind: "none" };
/** Enough for two lines, also after a table of contents. */
const EXCERPT_BYTES = 8 * 1024;
const EXCERPT_CHARS = 400;
const PICTURE_BYTES = 1024 * 1024;

/** The first bytes of an answer; the rest is not loaded. `more`: there was a rest. */
async function readStart(response: Response, limit: number): Promise<{ bytes: Uint8Array<ArrayBuffer>; more: boolean }> {
	const reader = response.body?.getReader();
	const pieces: Uint8Array[] = [];
	let size = 0;
	while (reader && size <= limit) {
		const { done, value } = await reader.read();
		if (done) break;
		pieces.push(value);
		size += value.byteLength;
	}
	if (size > limit) void reader?.cancel().catch(() => {});
	const bytes = new Uint8Array(size);
	let at = 0;
	for (const piece of pieces) {
		bytes.set(piece, at);
		at += piece.byteLength;
	}
	return { bytes: bytes.subarray(0, limit), more: size > limit };
}

/** The first sentences of a Markdown text as plain words. Its title and headings are left out. */
export function excerptOf(source: string): string {
	const words = plainDocuments(
		source
			.replace(/^\uFEFF/, "")
			.replace(/\r\n?/g, "\n")
			.replace(/^---\n[\s\S]*?\n---(?:\n|$)/, ""),
	)
		.replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
		.replace(/^.+\n {0,3}(?:=+|-+)[ \t]*$/gm, "")
		.replace(/^ {0,3}#{1,6}(?:[ \t].*)?$/gm, "")
		.replace(/^\s*(?:`{3,}|~{3,}).*$/gm, "")
		.replace(/^[\s|:-]+$/gm, "")
		.replace(/^(?:\s*(?:>|(?:[-*+]|\d{1,9}[.)])(?=\s)))+\s*(?:\[[ xX]\]\s)?/gm, "")
		.replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/<\/?[A-Za-z][^<>]*>/g, " ")
		.replace(/(?<!\\)(?:\*+|~~|`+)|(?<![\p{L}\p{N}\\])_+|(?<!\\)_+(?![\p{L}\p{N}])/gu, "")
		.replace(/\|/g, " ")
		.replace(/\\([!-/:-@[-`{-~])/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
	return words.length > EXCERPT_CHARS ? `${words.slice(0, EXCERPT_CHARS).trimEnd()}…` : words;
}

const hasBody = (type: string): boolean => type === "text" || type === "diagram";

async function readBody(api: PikaApi, queries: QueryClient, { id, type }: SummaryFacts, signal: AbortSignal): Promise<DocumentBody> {
	const picture = type === "diagram";
	try {
		const response = await api.fetchRaw(`documents/${id}/export`, { format: picture ? "svg" : "md" }, { signal }, "*/*");
		if (picture && Number(response.headers.get("content-length")) > PICTURE_BYTES) {
			void response.body?.cancel().catch(() => {});
			return NO_BODY;
		}
		const { bytes, more } = await readStart(response, picture ? PICTURE_BYTES : EXCERPT_BYTES);
		if (picture) return more || bytes.length === 0 ? NO_BODY : { kind: "picture", svg: new Blob([bytes], { type: "image/svg+xml" }) };
		const excerpt = excerptOf(new TextDecoder().decode(bytes, { stream: more }));
		return excerpt ? { kind: "text", excerpt } : NO_BODY;
	} catch (error) {
		const status = error instanceof ApiError ? error.status : undefined;
		if (status !== 404 && status !== 403 && status !== 410) throw error;
		// The document went away after it had told its title.
		const answer: Gone = status === 410 ? await trashed(api) : { state: "missing" };
		await queries.cancelQueries({ queryKey: factsKey(api, id) });
		queries.setQueryData<Answer>(factsKey(api, id), answer);
		queries.removeQueries({ queryKey: bodyKey(api, id) });
		return NO_BODY;
	}
}

/** Undefined until it is known what the card will hold. Only the server's copy is shown, and a failure is a card without a body. */
export function useDocumentBody(summary: SummaryFacts, fromDevice: boolean): DocumentBody | undefined {
	const api = useApi();
	const queries = useQueryClient();
	const wanted = hasBody(summary.type) && !fromDevice;
	const { data, isError } = useQuery({
		queryKey: [...bodyKey(api, summary.id), summary.updatedAt],
		queryFn: ({ signal }) => readBody(api, queries, summary, signal),
		enabled: wanted,
		staleTime: Number.POSITIVE_INFINITY,
		networkMode: "always",
		retry: false,
		// While the next version loads, the card keeps its height.
		placeholderData: keepPreviousData,
	});
	return data ?? (wanted && !isError ? undefined : NO_BODY);
}
