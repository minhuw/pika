import { scriptHelp } from "@pika/docs-script/reference";
/** The HTTP side: checks the signature, finds the object, and turns errors into answers. */
import {
	type AgentOp,
	type AgentRef,
	ANY_FILE_TYPE,
	type DocumentCommand,
	DocumentError,
	type DocumentOutputReport,
	fromBase64,
	type JsonObject,
	DOCUMENT_LIMITS as LIMITS,
	sha256Hex,
	toWireError,
} from "@pika/documents";
import { type DocsIdentity, HEADER_AUTH, HEADER_SCOPE, mergeAttribution, parseScope, resolveDocsIdentity, type Scope, verify } from "./auth.ts";
import { csvRoute } from "./csv.ts";
import type { BotMutationPolicy, DocumentObject } from "./document-do.ts";
import type { Env } from "./env.ts";
import { binary, empty, JSON_BYTES, json, optionalText, readBody, readJson, readOptionalJson, text } from "./http.ts";
import type { LibraryObject } from "./library-do.ts";
import { documentName, isAssetId, isDocumentId, libraryName } from "./names.ts";
import { type ExpectedAgentWrites, type MaxEffect, parseExpectedAgentWrites } from "./outbound.ts";
import { PICTURE_PNG_BYTES, type Picture, takePicture } from "./pictures.ts";
import { assertBotMutationPolicy, type QuickSendCommand } from "./quick-send.ts";
import { unwrap } from "./result.ts";
import type { ServedTypes } from "./served.ts";

/** JSON can need more bytes than the content it carries. */
const CONTENT_JSON_BYTES = 12 * 1024 * 1024;

const STATUS: Record<string, number> = {
	conflict: 409,
	batch_conflict: 409,
	revision_conflict: 409,
	mode_mismatch: 409,
	address_not_found: 422,
	ambiguous: 422,
	expected_required: 422,
	invalid_operation: 422,
	invalid_request: 400,
	unsupported_type: 422,
	too_large: 413,
	not_found: 404,
	deleted: 410,
	forbidden: 403,
	unauthorized: 401,
	history_expired: 409,
	unavailable: 503,
};

/** Who the agent is comes from its node or conversation; which node or conversation comes from the signature. */
function agentOf(body: Record<string, unknown>, scope: Exclude<Scope, { kind: "owner" }>): AgentRef {
	const claimed = (body.agent ?? {}) as Record<string, unknown>;
	const name = text(claimed, "name").slice(0, 120);
	if (scope.kind === "conversation") return { sessionId: scope.conversationId, conversationId: scope.conversationId, name };
	const agentId = optionalText(claimed, "agentId");
	return { sessionId: text(claimed, "sessionId"), name, nodeId: scope.nodeId, ...(agentId && { agentId }) };
}

/** The same request of the same agent gets the same id, whatever its tool call ids look like. */
async function idFrom(prefix: string, agent: AgentRef, requestId: string): Promise<string> {
	return `${prefix}_${(await sha256Hex(new TextEncoder().encode(`${agent.sessionId}\n${requestId}`))).slice(0, 32)}`;
}

export async function handleRequest(request: Request, env: Env, served: ServedTypes): Promise<Response> {
	const url = new URL(request.url);
	const match = /^\/u\/([^/]+)\/(documents|connections)(?:\/(.+))?$/.exec(url.pathname);
	if (!match) return json({ error: "not_found", message: "Unknown route" }, 404);
	try {
		const uid = decodeURIComponent(match[1]!);
		const scopeText = request.headers.get(HEADER_SCOPE) ?? "";
		const scope = parseScope(scopeText);
		const signed = { uid, scope: scopeText, method: request.method, target: url.pathname + url.search };
		if (!scope || !(await verify(env, request.headers.get(HEADER_AUTH), signed, Date.now()))) {
			throw new DocumentError("unauthorized", "Invalid signature");
		}
		const identity = resolveDocsIdentity(request, scope);
		if (match[2] === "connections") {
			// Only for the edge itself, after somebody was signed out; no public route leads here.
			if (request.method !== "DELETE" || match[3] !== undefined || scope.kind !== "owner") throw new DocumentError("not_found", "Unknown route");
			await (await libraryOf(env, uid)).disconnectAll(uid);
			return empty();
		}
		return await route({ request, env, served, uid, scope, identity, url, path: match[3]?.split("/") ?? [] });
	} catch (error) {
		if (error instanceof DocumentError) return json(toWireError(error), STATUS[error.code] ?? 400);
		console.error(
			JSON.stringify({
				event: "documents.request_failed",
				method: request.method,
				error: String(error),
				stack: error instanceof Error ? error.stack : undefined,
			}),
		);
		return json({ error: "internal_error", message: "The document service failed" }, 500);
	}
}

/** The calls of a document object. Spelled out, because the generated type of its stub is too deep for recursive JSON types. */
export type DocumentCalls = Pick<
	DocumentObject,
	| "init"
	| "fetch"
	| "summary"
	| "execute"
	| "listVersions"
	| "versionState"
	| "exportAs"
	| "putAsset"
	| "getAsset"
	| "csvReceive"
	| "csvCommit"
	| "csvCancel"
	| "csvExport"
	| "agentRead"
	| "agentScript"
	| "agentEdit"
	| "agentComments"
	| "agentReply"
	| "setOutputReport"
	| "putOutput"
	| "getOutput"
	| "agentOutput"
>;
type LibraryCalls = Pick<LibraryObject, "reserve" | "update" | "list" | "listTrash" | "trash" | "restore" | "delete" | "disconnectAll" | "setFolder" | "listFolders" | "renameFolder" | "resolve" | "links" | "graph">;
async function libraryOf(env: Env, uid: string): Promise<LibraryCalls> {
	const stub: unknown = env.LIBRARY_DO.getByName(await libraryName(uid));
	return stub as LibraryCalls;
}
async function documentOf(env: Env, uid: string, id: string): Promise<DocumentCalls> {
	const stub: unknown = env.DOCUMENT_DO.getByName(await documentName(uid, id));
	return stub as DocumentCalls;
}

/** Everything an agent may do to an existing document, besides GET `picture` and GET `links`. */
const AGENT_ACTIONS = new Set(["read", "script", "edit", "comments", "reply", "assets", "output"]);

interface Call {
	request: Request;
	env: Env;
	served: ServedTypes;
	uid: string;
	scope: Scope;
	identity: DocsIdentity;
	url: URL;
	path: string[];
}

function bodyClaimsBotAccess(body: Record<string, unknown>): boolean {
	if (typeof body.maxPermittedEffect === "string" || typeof body.expectedAgentWrites === "string") return true;
	if (typeof body.actor === "string" && body.actor.startsWith("bot:")) return true;
	const agent = body.agent;
	return Boolean(agent && typeof agent === "object" && typeof (agent as Record<string, unknown>).botId === "string");
}

function botMutationPolicy(identity: DocsIdentity, body: Record<string, unknown>): BotMutationPolicy | undefined {
	if (identity.actor?.kind !== "bot") return undefined;
	let maxEffect: MaxEffect | undefined = identity.maxEffect;
	if (!maxEffect && typeof body.maxPermittedEffect === "string") {
		if (body.maxPermittedEffect !== "propose" && body.maxPermittedEffect !== "edit") {
			throw new DocumentError("invalid_request", "`maxPermittedEffect` must be \"propose\" or \"edit\"");
		}
		maxEffect = body.maxPermittedEffect;
	}
	let expectedAgentWrites: ExpectedAgentWrites | undefined = identity.expectedAgentWrites;
	if (!expectedAgentWrites && body.expectedAgentWrites !== undefined) {
		const parsed = parseExpectedAgentWrites(typeof body.expectedAgentWrites === "string" ? body.expectedAgentWrites : null);
		if (parsed === null || parsed === undefined) throw new DocumentError("invalid_request", "`expectedAgentWrites` must be \"direct\" or \"review\"");
		expectedAgentWrites = parsed;
	}
	return { ...(maxEffect && { maxEffect }), ...(expectedAgentWrites && { expectedAgentWrites }) };
}

function parseBoolQuery(raw: string | null, name: string): boolean {
	if (raw === null || raw === "" || raw === "0" || raw === "false") return false;
	if (raw === "1" || raw === "true") return true;
	throw new DocumentError("invalid_request", `\`${name}\` must be a boolean`);
}

/** How far around a document to look; undefined when nobody asked. */
function linkDepth(raw: string | null): 1 | 2 | undefined {
	if (raw === null || raw === "") return undefined;
	const depth = Number(raw);
	if (depth !== 1 && depth !== 2) throw new DocumentError("invalid_request", "`depth` must be 1 or 2");
	return depth;
}

/** Versions in one page of history: 50 when `limit` is absent or not a whole number, clamped to 1..200. */
function versionLimit(raw: string | null): number {
	if (raw === null || raw.trim() === "") return 50;
	const value = Number(raw);
	if (!Number.isFinite(value) || !Number.isInteger(value)) return 50;
	return Math.min(Math.max(value, 1), 200);
}

async function route(call: Call): Promise<Response> {
	const { request, env, served, uid, scope, identity, url, path } = call;
	const { method } = request;
	const library = await libraryOf(env, uid);
	const [id, action, item, detail, ...rest] = path;
	if (id === undefined) {
		if (method === "GET") {
			const trashed = parseBoolQuery(url.searchParams.get("trashed"), "trashed");
			const query = url.searchParams.get("query") ?? undefined;
			const cursor = url.searchParams.get("cursor") ?? undefined;
			const limit = Number(url.searchParams.get("limit") ?? 50);
			if (trashed) {
				if (scope.kind !== "owner") throw new DocumentError("forbidden", "Only the owner can view Trash");
				return json(unwrap(await library.listTrash({ limit, ...(query && { query }), ...(cursor && { cursor }) })));
			}
			const folder = url.searchParams.get("folder");
			const tag = url.searchParams.get("tag");
			const wanted = { limit, ...(query && { query }), ...(cursor && { cursor }), ...(folder !== null && { folder }), ...(tag && { tag }) };
			return json({ ...unwrap(await library.list(wanted)), types: served.types() });
		}
		if (method === "POST") return create(call, library);
		throw new DocumentError("not_found", "Unknown route");
	}
	if (id === "trash" && action === undefined && method === "GET" && scope.kind === "owner") {
		const query = url.searchParams.get("query") ?? undefined;
		const cursor = url.searchParams.get("cursor") ?? undefined;
		const limit = Number(url.searchParams.get("limit") ?? 50);
		return json(unwrap(await library.listTrash({ limit, ...(query && { query }), ...(cursor && { cursor }) })));
	}
	if (!isDocumentId(id) && scope.kind === "owner") {
		switch (`${method} ${path.join("/")}`) {
			case "GET graph":
				return json(await library.graph());
			case "GET folders":
				return json({ folders: await library.listFolders() });
			case "POST folders/rename": {
				const { from, to } = await readJson(request);
				return json(unwrap(await library.renameFolder(from, to)));
			}
			case "GET resolve": {
				const title = url.searchParams.get("title") ?? "";
				if (title.trim() === "") throw new DocumentError("invalid_request", "`title` must be a non-empty string");
				return json({ matches: await library.resolve(title) });
			}
		}
	}
	if (isDocumentId(id) && action === "csv" && scope.kind === "owner") return csvRoute(request, url, path.slice(2), await documentOf(env, uid, id));
	if (!isDocumentId(id) || rest.length > 0) throw new DocumentError("not_found", "The document does not exist");
	const document = await documentOf(env, uid, id);

	if (scope.kind !== "owner") {
		if (method === "GET" && action === "picture" && item === undefined) {
			const [address, width] = [url.searchParams.get("address"), url.searchParams.get("width")];
			return json({ picture: await takePicture(env, { uid, documentId: id, ...(address && { address }), ...(width && { width: Number(width) }) }) });
		}
		if (method === "GET" && action === "links" && item === undefined) {
			return json(unwrap(await library.links(id, linkDepth(url.searchParams.get("depth")) ?? 1)));
		}
		if (method !== "POST" || item !== undefined || !AGENT_ACTIONS.has(action ?? "")) throw new DocumentError("not_found", "Unknown route");
		const body = await readJson(request, action === "edit" || action === "script" || action === "assets" ? CONTENT_JSON_BYTES : JSON_BYTES);
		if (identity.legacy && bodyClaimsBotAccess(body)) {
			// Never grant Bot access when reconstructed X-Pika-Docs-Actor / X-Pika-Docs-Max-Effect headers are absent.
			throw new DocumentError("forbidden", "Bot document access requires reconstructed X-Pika-Docs-Actor and X-Pika-Docs-Max-Effect headers");
		}
		const attribution = mergeAttribution(mergeAttribution(identity.attribution, body.attribution), body);
		const policy = botMutationPolicy(identity, body);
		if (policy && ["edit", "script", "assets"].includes(action ?? "")) {
			const summary = unwrap(await document.summary());
			assertBotMutationPolicy(summary.agentWrites ?? "direct", policy);
		}
		const agent = agentOf(body, scope);
		switch (action) {
			case "read": {
				const [address, cursor] = [optionalText(body, "address"), optionalText(body, "cursor")];
				const proposal = optionalText(body, "proposal");
				const options = body.options as JsonObject | undefined;
				const maxBytes = typeof body.maxBytes === "number" ? body.maxBytes : 32 * 1024;
				return json(
					unwrap(
						await document.agentRead(
							agent,
							{
								maxBytes: Math.max(1_024, maxBytes),
								...(address && { address }),
								...(cursor && { cursor }),
								...(options && { options }),
								...(proposal !== undefined && { proposal }),
							},
							body.scripts === true,
						),
					),
				);
			}
			case "script": {
				const script = text(body, "script");
				const data = body.data as JsonObject | undefined;
				const seen = body.seen as number | undefined;
				const timeZone = optionalText(body, "timeZone");
				const hostZone = optionalText(body, "hostZone");
				const summary = optionalText(body, "summary");
				const changeId = await idFrom("script", agent, JSON.stringify([id, agent.nodeId, agent.conversationId, script, data, seen]));
				const answer = unwrap(
					await document.agentScript({
						agent,
						changeId,
						script,
						data,
						seen,
						summary,
						timeZone,
						hostZone,
						turnId: text(body, "turnId").slice(0, 200),
						dryRun: body.dryRun as boolean | undefined,
						...(identity.actor && { actor: identity.actor }),
						attribution,
						...(policy && { policy }),
					}),
				);
				const shown = answer.result.show;
				const pictures: Picture[] = [];
				const skipped: string[] = [];
				if (Array.isArray(shown) && shown.length) {
					if (answer.status === "proposed")
						skipped.push("The proposal is separate from the current document. Inspect it with document_read and its proposal id.");
					else if (answer.status === "preview") skipped.push("Unsaved previews cannot be rendered.");
					else
						for (const address of shown.slice(0, 4)) {
							try {
								const picture = await takePicture(env, {
									uid,
									documentId: id,
									address,
									maxBytes: Math.floor(PICTURE_PNG_BYTES / shown.length),
								});
								pictures.push(picture);
							} catch (error) {
								skipped.push(String(address) + ": " + (error instanceof DocumentError ? error.message : "The picture could not be drawn."));
							}
						}
				}
				if (skipped.length) answer.result.pictureNotices = skipped;
				return json({ ...answer, pictures });
			}
			case "edit": {
				const proposal = optionalText(body, "proposal");
				return json(
					unwrap(
						await document.agentEdit({
							agent,
							turnId: text(body, "turnId").slice(0, 200),
							changeId: await idFrom("chg", agent, text(body, "requestId")),
							ops: body.ops as AgentOp[],
							...(proposal !== undefined && { proposal }),
							...(identity.actor && { actor: identity.actor }),
							attribution,
							...(policy && { policy }),
						}),
					),
				);
			}
			case "comments": {
				const batchId = optionalText(body, "batchId");
				const status = optionalText(body, "status") as "open" | "resolved" | "all" | undefined;
				return json(unwrap(await document.agentComments({ agent, ...(batchId && { batchId }), ...(status && { status }) })));
			}
			case "reply": {
				const messageId = await idFrom("msg", agent, text(body, "requestId"));
				return json(unwrap(await document.agentReply({ agent, threadId: text(body, "threadId"), text: text(body, "text"), messageId, attribution })));
			}
			case "output":
				return json(unwrap(await document.agentOutput(agent)));
			case "assets": {
				let bytes: Uint8Array;
				try {
					bytes = fromBase64(text(body, "base64"));
				} catch (error) {
					throw error instanceof DocumentError ? error : new DocumentError("invalid_request", "`base64` is malformed");
				}
				if (bytes.byteLength > LIMITS.agentAssetBytes) throw new DocumentError("too_large", `An agent adds files of at most ${LIMITS.agentAssetBytes} bytes`, { limit: LIMITS.agentAssetBytes });
				return json(unwrap(await document.putAsset(undefined, bytes, text(body, "mimeType"))));
			}
			default:
				throw new DocumentError("not_found", "Unknown route");
		}
	}

	switch (`${method} ${action ?? ""}`) {
		case "GET ":
			return json(unwrap(await document.summary()));
		case "PATCH ": {
			const { title, expectedTitle } = await readJson(request);
			return json(
				unwrap(
					await document.execute({
						type: "rename",
						title: title as string,
						...(typeof expectedTitle === "string" && { expectedTitle }),
					}),
				),
			);
		}
		case "DELETE ": {
			const permanent = parseBoolQuery(url.searchParams.get("permanent"), "permanent");
			unwrap(permanent ? await library.delete(uid, id) : await library.trash(uid, id));
			return empty();
		}
		case "POST restore": {
			if (item !== undefined) break;
			return json(unwrap(await library.restore(uid, id)));
		}
		case "POST purge": {
			if (item !== undefined) break;
			const body = await readOptionalJson(request);
			const expectedTrashedAt = body.expectedTrashedAt;
			if (expectedTrashedAt !== undefined && (typeof expectedTrashedAt !== "number" || !Number.isSafeInteger(expectedTrashedAt) || expectedTrashedAt < 0)) {
				throw new DocumentError("invalid_request", "`expectedTrashedAt` must be a non-negative integer");
			}
			unwrap(await library.delete(uid, id, { requireTrashed: true, ...(expectedTrashedAt !== undefined && { expectedTrashedAt }) }));
			return empty();
		}
		case "GET links":
			if (item !== undefined) break;
			return json(unwrap(await library.links(id, linkDepth(url.searchParams.get("depth")))));
		case "PATCH folder":
			if (item !== undefined) break;
			return json(unwrap(await library.setFolder(id, (await readJson(request)).folder)));
		case "GET live":
			return document.fetch(request);
		case "POST commands":
			return json({ result: unwrap(await document.execute((await readJson(request)) as unknown as DocumentCommand)) });
		case "POST quick-send": {
			const body = await readJson(request);
			const batch = unwrap(await document.execute({ ...body, type: "batch.quickSend" } as unknown as QuickSendCommand));
			return json(batch);
		}
		case "GET versions": {
			if (item === undefined) {
				const cursor = url.searchParams.get("cursor") ?? undefined;
				return json(unwrap(await document.listVersions(cursor, versionLimit(url.searchParams.get("limit")))));
			}
			if (detail !== "state") break;
			return binary(unwrap(await document.versionState(item)), "application/octet-stream");
		}
		case "GET export": {
			const { bytes, mimeType } = unwrap(await document.exportAs(url.searchParams.get("format") ?? ""));
			return binary(bytes, mimeType);
		}
		case "PUT assets": {
			if (item === "output-report" && !detail) {
				unwrap(await document.setOutputReport((await readJson(request)) as unknown as DocumentOutputReport));
				return empty();
			}
			if (item === "output" && !detail) {
				unwrap(await document.putOutput(await readBody(request, LIMITS.outputBytes)));
				return empty();
			}
			if (!item || !isAssetId(item) || detail) break;
			const mimeType = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
			return json(unwrap(await document.putAsset(item, await readBody(request, LIMITS.assetBytes), mimeType)));
		}
		case "GET assets": {
			if (item === "output" && !detail) {
				const bytes = unwrap(await document.getOutput());
				return bytes ? binary(bytes, "application/octet-stream") : empty();
			}
			if (!item || !isAssetId(item) || detail) break;
			const { bytes, mimeType } = unwrap(await document.getAsset(item));
			// The type of a file that is not known yet can become known: its answer must not stay in a cache for good.
			return binary(bytes, mimeType, mimeType === ANY_FILE_TYPE ? "no-store" : "private, max-age=31536000, immutable");
		}
		case "POST assets": {
			if (item !== "copy" || detail) break;
			const body = await readJson(request);
			const from = text(body, "from");
			const { ids } = body;
			if (!isDocumentId(from) || !Array.isArray(ids) || ids.length > 100 || !ids.every((x) => typeof x === "string" && isAssetId(x))) {
				throw new DocumentError("invalid_request", "Expected `from` and up to 100 `ids`");
			}
			const source = await documentOf(env, uid, from);
			for (const assetId of ids as string[]) {
				const { bytes, mimeType } = unwrap(await source.getAsset(assetId));
				unwrap(await document.putAsset(assetId, bytes, mimeType));
			}
			return empty();
		}
	}
	throw new DocumentError("not_found", "Unknown route");
}

async function create({ request, env, served, uid, scope }: Call, library: LibraryCalls): Promise<Response> {
	const body = await readJson(request, CONTENT_JSON_BYTES);
	const type = text(body, "type");
	const title = text(body, "title");
	const source = typeof body.source === "string" ? body.source : undefined;
	// Before an id is reserved for it.
	const kind = served.forNew(type, source);
	const agent = scope.kind === "owner" ? undefined : agentOf(body, scope);
	const key = text(body, "idempotencyKey");
	const requestKey = await idFrom(agent ? "agent" : "owner", agent ?? { sessionId: "", name: "" }, key);
	const id = unwrap(await library.reserve(uid, requestKey));
	const document = await documentOf(env, uid, id);
	const made = await document.init({ uid, id, type, title, ...(source !== undefined && { source }), ...(agent && { author: { kind: "agent" as const, agent } }) });
	const summary = unwrap(made);
	await library.update(summary, made.references);
	const guide = agent && body.scripts === true && scriptHelp(type);
	return json(agent ? { summary, help: guide || kind.help, ...(guide && { seen: kind.firstRevision }) } : summary, 201);
}
