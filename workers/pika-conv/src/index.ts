import {
	deriveDoName,
	HEADER_CONV_ID,
	HEADER_SCOPE,
	normalizeRelPath,
	validateCloudUid,
	validateConversationId,
	verifyCloudConvRequest,
} from "./auth.ts";
import { ConversationDO } from "./conversation-do.ts";
import { errorResponse, readBodyBounded } from "./limits.ts";
import { type Env, MAX_COMMAND_BODY_BYTES, MAX_REQUEST_BODY_BYTES } from "./types.ts";

export { ConversationDO };

interface MatchedConvRoute {
	uid: string;
	convId: string;
	actionPath: string;
	allowedMethods: readonly string[];
	requireScopeExtra: boolean;
	maxBodyBytes: number;
}

const CONVERSATION_ACTION_TABLE: Readonly<
	Record<string, { methods: readonly string[]; requireScopeExtra?: boolean; maxBodyBytes?: number }>
> = {
	"/__internal/init": { methods: ["POST"], requireScopeExtra: true, maxBodyBytes: MAX_COMMAND_BODY_BYTES },
	"/init": { methods: ["POST"], requireScopeExtra: true, maxBodyBytes: MAX_COMMAND_BODY_BYTES },
	"/__internal/purge": { methods: ["POST"], maxBodyBytes: MAX_COMMAND_BODY_BYTES },
	"/purge": { methods: ["POST"], maxBodyBytes: MAX_COMMAND_BODY_BYTES },
	"/__internal/config-sync": { methods: ["POST"], maxBodyBytes: MAX_COMMAND_BODY_BYTES },
	"/config-sync": { methods: ["POST"], maxBodyBytes: MAX_COMMAND_BODY_BYTES },
	"/__internal/patch-preflight": { methods: ["POST"], maxBodyBytes: MAX_COMMAND_BODY_BYTES },
	"/patch-preflight": { methods: ["POST"], maxBodyBytes: MAX_COMMAND_BODY_BYTES },
	"/__internal/archive-repair": { methods: ["POST"], requireScopeExtra: true, maxBodyBytes: MAX_COMMAND_BODY_BYTES },
	"/archive-repair": { methods: ["POST"], requireScopeExtra: true, maxBodyBytes: MAX_COMMAND_BODY_BYTES },
	"/__internal/seal": { methods: ["POST"], maxBodyBytes: MAX_COMMAND_BODY_BYTES },
	"/seal": { methods: ["POST"], maxBodyBytes: MAX_COMMAND_BODY_BYTES },
	"/__internal/admit": { methods: ["POST"], maxBodyBytes: MAX_REQUEST_BODY_BYTES },
	"/__internal/approval-call": { methods: ["POST"], maxBodyBytes: MAX_COMMAND_BODY_BYTES },
	"/admit": { methods: ["POST"], maxBodyBytes: MAX_REQUEST_BODY_BYTES },
	"/__internal/pause-cutoff": { methods: ["POST"], maxBodyBytes: MAX_COMMAND_BODY_BYTES },
	"/pause-cutoff": { methods: ["POST"], maxBodyBytes: MAX_COMMAND_BODY_BYTES },
	"/__internal/release": { methods: ["POST"], maxBodyBytes: MAX_COMMAND_BODY_BYTES },
	"/release": { methods: ["POST"], maxBodyBytes: MAX_COMMAND_BODY_BYTES },
	"/status": { methods: ["GET", "HEAD"] },
	"/messages": { methods: ["GET", "HEAD", "POST"], maxBodyBytes: MAX_REQUEST_BODY_BYTES },
	"/commands": { methods: ["POST"], maxBodyBytes: MAX_COMMAND_BODY_BYTES },
	"/export": { methods: ["GET"] },
	"/events": { methods: ["GET"] },
};

const CANONICAL_ACTION_MAP: Readonly<Record<string, string>> = {
	"/init": "/__internal/init",
	"/purge": "/__internal/purge",
	"/config-sync": "/__internal/config-sync",
	"/patch-preflight": "/__internal/patch-preflight",
	"/archive-repair": "/__internal/archive-repair",
	"/seal": "/__internal/seal",
	"/admit": "/__internal/admit",
	"/pause-cutoff": "/__internal/pause-cutoff",
	"/release": "/__internal/release",
};

function strictDecodeSegment(raw: string): string | null {
	let decoded: string;
	try {
		decoded = decodeURIComponent(raw);
	} catch {
		return null;
	}
	if (decoded.includes("%")) return null;
	return decoded;
}

/**
 * Matches `/u/<uid>/conversations/<convId><actionPath>`.
 */
function parseConversationRoute(pathname: string):
	| { kind: "conv"; route: MatchedConvRoute }
	| { kind: "error"; status: 400 | 404; code: string; message: string } {
	const norm = normalizeRelPath(pathname);

	const match = /^\/u\/([^/]+)\/conversations\/([^/]+)(\/.*)$/.exec(norm);
	if (!match) {
		return { kind: "error", status: 404, code: "not_found", message: "Route not found" };
	}

	const uid = strictDecodeSegment(match[1]!);
	if (!uid || !validateCloudUid(uid)) {
		return { kind: "error", status: 400, code: "invalid_uid", message: "Invalid cloud UID" };
	}
	const convId = strictDecodeSegment(match[2]!);
	if (!convId || !validateConversationId(convId)) {
		return { kind: "error", status: 400, code: "invalid_conversation_id", message: "Invalid conversation ID" };
	}

	const rawAction = normalizeRelPath(match[3]!);
	const spec = CONVERSATION_ACTION_TABLE[rawAction];
	if (!spec) {
		return { kind: "error", status: 404, code: "not_found", message: "Unknown conversation action" };
	}

	return {
		kind: "conv",
		route: {
			uid,
			convId,
			actionPath: rawAction,
			allowedMethods: spec.methods,
			requireScopeExtra: Boolean(spec.requireScopeExtra),
			maxBodyBytes: spec.maxBodyBytes ?? MAX_COMMAND_BODY_BYTES,
		},
	};
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const method = request.method.toUpperCase();

		// 1. Structural match
		const parsed = parseConversationRoute(url.pathname);
		if (parsed.kind === "error") {
			return errorResponse(parsed.status, parsed.code, parsed.message);
		}

		// 2. Reject Content-Encoding (415) on all incoming requests before reading body
		const contentEncoding = request.headers.get("content-encoding")?.trim();
		if (contentEncoding && contentEncoding.length > 0) {
			return errorResponse(415, "unsupported_media_type", "Content-Encoding is not accepted");
		}

		// 3. Per-conversation Edge -> Conv routes
		const { route } = parsed;
		if (!route.allowedMethods.includes(method)) {
			return errorResponse(405, "method_not_allowed", `Method ${method} not allowed`, undefined, {
				Allow: route.allowedMethods.join(", "),
			});
		}

		// Verify e2c HMAC BEFORE reading body or touching any Durable Object!
		const verified = await verifyCloudConvRequest(request, env, {
			dir: "e2c",
			uid: route.uid,
			convId: route.convId,
			relPath: route.actionPath,
			requireScopeExtra: route.requireScopeExtra,
		});
		if (!verified.ok) {
			return errorResponse(verified.status, verified.code, verified.message);
		}

		// Streaming body cap enforcement BEFORE forwarding/parsing (<= 3 MiB on POST /messages, <= 64 KiB on commands/control)
		let forwardedBody: Uint8Array | undefined;
		if (method === "POST" || method === "PUT" || method === "PATCH") {
			const bounded = await readBodyBounded(request, route.maxBodyBytes);
			if (!bounded.ok) {
				return errorResponse(bounded.status, bounded.code, bounded.message);
			}
			forwardedBody = bounded.bytes;
		}

		const doName = await deriveDoName(route.uid, route.convId);
		const stub = env.CONVERSATION_DO.getByName(doName);
		const doPath = CANONICAL_ACTION_MAP[route.actionPath] ?? route.actionPath;
		const forwardUrl = new URL(`https://conversation-do.internal${doPath}${url.search}`);

		const forwardHeaders = new Headers();
		for (const name of [
			"content-type",
			"accept",
			"last-event-id",
			"if-none-match",
			"idempotency-key",
			"x-pika-req-id",
		]) {
			const val = request.headers.get(name);
			if (val) forwardHeaders.set(name, val);
		}
		forwardHeaders.set("X-Pika-Uid", route.uid);
		forwardHeaders.set(HEADER_CONV_ID, route.convId);
		if (verified.scopeExtra) {
			forwardHeaders.set(HEADER_SCOPE, verified.scopeExtra);
		}

		return stub.fetch(
			new Request(forwardUrl.toString(), {
				method,
				headers: forwardHeaders,
				body: forwardedBody,
				signal: request.signal,
			}),
		);
	},
};
