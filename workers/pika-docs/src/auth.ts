/**
 * Requests come only from pika-edge and pika-conv through service bindings, after those checked who is asking.
 * The signature binds that answer (tenant and scope) to the request. Same bytes as crates/pika-backend/src/docs_auth.rs.
 */
import { DocumentError } from "@pika/documents";
import type { Env } from "./env.ts";
import {
	type Attribution,
	attributionFromHeaders,
	type DocsActor,
	type ExpectedAgentWrites,
	HEADER_ACTOR,
	HEADER_EXPECTED_AGENT_WRITES,
	HEADER_MAX_EFFECT,
	type MaxEffect,
	parseActorHeader,
	parseExpectedAgentWrites,
	parseMaxEffectHeader,
} from "./outbound.ts";

export {
	HEADER_ACTOR,
	HEADER_AUTH,
	HEADER_EXPECTED_AGENT_WRITES,
	HEADER_MAX_EFFECT,
	HEADER_SCOPE,
	mergeAttribution,
	type Attribution,
	type DocsActor,
	type ExpectedAgentWrites,
	type MaxEffect,
} from "./outbound.ts";
const MAX_SKEW_MS = 300_000;

/** `owner`, `node:<nodeId>` for the agents of one node, or `conversation:<conversationId>`. */
export type Scope = { kind: "owner" } | { kind: "node"; nodeId: string } | { kind: "conversation"; conversationId: string };

export interface SignedRequest {
	uid: string;
	scope: string;
	method: string;
	/** Path and query, as sent. */
	target: string;
	timestampMs: number;
}

const encoder = new TextEncoder();
const sized = (text: string) => `${encoder.encode(text).byteLength}:${text}`;

export function signingInput(r: SignedRequest): string {
	return ["pika-docs/v1", String(r.timestampMs), sized(r.uid), sized(r.scope), r.method.toUpperCase(), sized(r.target)].join("\n");
}

const keyOf = (secret: string) => crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

export async function sign(secret: string, request: SignedRequest): Promise<string> {
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await keyOf(secret), encoder.encode(signingInput(request))));
	return `v1.${request.timestampMs}.${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export async function verify(env: Env, header: string | null, request: Omit<SignedRequest, "timestampMs">, now: number): Promise<boolean> {
	const match = /^v1\.(\d{1,16})\.([0-9a-f]{64})$/.exec(header ?? "");
	if (!match) return false;
	const timestampMs = Number(match[1]);
	if (Math.abs(now - timestampMs) > MAX_SKEW_MS) return false;
	const mac = Uint8Array.from(match[2]!.match(/../g)!, (hex) => Number.parseInt(hex, 16));
	const input = encoder.encode(signingInput({ ...request, timestampMs }));
	for (const secret of [env.PIKA_DOCS_SECRET, env.PIKA_DOCS_SECRET_NEXT]) {
		if (secret?.trim() && (await crypto.subtle.verify("HMAC", await keyOf(secret.trim()), mac, input))) return true;
	}
	return false;
}

export function parseScope(text: string): Scope | undefined {
	if (text === "owner") return { kind: "owner" };
	const match = /^(node|conversation):([A-Za-z0-9_.:-]{1,128})$/.exec(text);
	if (!match) return undefined;
	return match[1] === "node" ? { kind: "node", nodeId: match[2]! } : { kind: "conversation", conversationId: match[2]! };
}

/**
 * What the private Service Binding headers say about the caller. `legacy` is true only for the
 * `Docs -> Conv -> Edge` mixed-version rollout: `owner`, `node:<id>`, and `conversation:<id>` scope-only
 * requests without `X-Pika-Docs-Actor` / `X-Pika-Docs-Max-Effect` stay accepted for `0.10.0` Edge's
 * local Agents and Cloud Conversations, but they NEVER grant Bot access or Bot mutation capabilities.
 */
export interface DocsIdentity {
	legacy: boolean;
	actor?: DocsActor;
	maxEffect?: MaxEffect;
	expectedAgentWrites?: ExpectedAgentWrites;
	attribution: Attribution;
}

export function resolveDocsIdentity(request: Request, scope: Scope): DocsIdentity {
	const actor = parseActorHeader(request.headers.get(HEADER_ACTOR));
	if (actor === null) throw new DocumentError("unauthorized", "Invalid X-Pika-Docs-Actor");
	const maxEffect = parseMaxEffectHeader(request.headers.get(HEADER_MAX_EFFECT));
	if (maxEffect === null) throw new DocumentError("unauthorized", "Invalid X-Pika-Docs-Max-Effect");
	const expectedAgentWrites = parseExpectedAgentWrites(request.headers.get(HEADER_EXPECTED_AGENT_WRITES));
	if (expectedAgentWrites === null) throw new DocumentError("unauthorized", "Invalid X-Pika-Docs-Expected-Agent-Writes");
	const attribution = attributionFromHeaders(request.headers);
	if (!actor) {
		// A partial or forged reconstructed header set is never accepted as legacy scope-only traffic.
		if (maxEffect || expectedAgentWrites) {
			throw new DocumentError("unauthorized", "X-Pika-Docs-Actor is required with reconstructed identity headers");
		}
		return { legacy: true, attribution };
	}
	// A Bot that may only read has no effect to name. Agents read with GET, and no GET of an agent changes anything.
	const isRead = request.method === "GET" && scope.kind !== "owner";
	if (actor.kind === "bot" && !maxEffect && !isRead) {
		throw new DocumentError("forbidden", "Bot access requires X-Pika-Docs-Max-Effect");
	}
	return {
		legacy: false,
		actor,
		...(maxEffect && { maxEffect }),
		...(expectedAgentWrites && { expectedAgentWrites }),
		attribution,
	};
}
