/** Stands in for workers/pika-edge behind the PIKA_EDGE service binding. */
const attempts = new Map();
const attentionProjections = [];
let attentionSeq = 0;
const docBatchCalls = [];
const conversations = new Map();
const occurrences = new Map();
const recipientAttempts = new Map();
let conversationSeq = 0;

function json(body, status = 200) {
	return Response.json(body, { status });
}

function clearDocBatch() {
	docBatchCalls.length = 0;
	conversations.clear();
	occurrences.clear();
	recipientAttempts.clear();
	attempts.clear();
	conversationSeq = 0;
}

export default {
	async fetch(request) {
		const url = new URL(request.url);
		if (url.pathname === "/__test/attention-projections") {
			if (request.method === "DELETE") {
				attentionProjections.length = 0;
				attentionSeq = 0;
				return Response.json({ ok: true });
			}
			return Response.json({ projections: attentionProjections });
		}
		if (url.pathname === "/__test/doc-batch-calls") {
			if (request.method === "DELETE") docBatchCalls.length = 0;
			return json({ calls: docBatchCalls });
		}
		if (url.pathname === "/__test/doc-batch") {
			if (request.method === "DELETE") {
				clearDocBatch();
				return json({ ok: true });
			}
			return json({
				calls: docBatchCalls,
				conversations: [...conversations.entries()].map(([id, conv]) => ({ id, ...conv })),
				occurrences: [...occurrences.entries()],
			});
		}
		if (url.pathname.startsWith("/pika/u/") && url.pathname.endsWith("/__internal/attention-projection")) {
			const rawBody = await request.text();
			const headers = {};
			request.headers.forEach((value, key) => {
				headers[key] = value;
			});
			let parsed = {};
			try {
				parsed = JSON.parse(rawBody || "{}");
			} catch {}
			attentionSeq += 1;
			attentionProjections.push({ method: request.method, pathname: url.pathname, headers, rawBody, body: parsed });
			return Response.json({ ok: true, outcome: "inserted", attentionSeq, itemId: parsed.itemId ?? "unknown" });
		}
		// Prove non-root PIKA_BASE_PATH routing: only the exact mounted internal routes are admitted.
		if (!url.pathname.startsWith("/pika/u/")) {
			return json({ error: "not_found", message: `unexpected path ${url.pathname}` }, 404);
		}
		const isRecipient = url.pathname.endsWith("/__internal/doc-batch-recipient");
		const isAdmit = url.pathname.endsWith("/__internal/doc-batch-admit");
		if (!isRecipient && !isAdmit) {
			return json({ error: "not_found", message: `unexpected path ${url.pathname}` }, 404);
		}
		let body = {};
		try {
			body = await request.json();
		} catch {}
		docBatchCalls.push({ pathname: url.pathname, body });
		const batchId = String(body.batchId ?? "unknown");
		const uid = decodeURIComponent(url.pathname.split("/")[3] ?? "");
		const to = body.to && typeof body.to === "object" ? body.to : {};
		const explicit = typeof to.conversationId === "string" && to.conversationId.trim() !== "" ? to.conversationId.trim() : undefined;
		const botId =
			typeof to.botId === "string" && to.botId.trim() !== ""
				? to.botId.trim()
				: typeof to.sessionId === "string" && to.sessionId.startsWith("bot:")
					? to.sessionId.slice(4)
					: "bot_unknown";
		if (isRecipient) {
			if (batchId.startsWith("old_edge_")) return json({ error: "not_found" }, 404);
			if (batchId.startsWith("legacy_") && body.existingBeforeMs === undefined) {
				const count = (recipientAttempts.get(batchId) ?? 0) + 1;
				recipientAttempts.set(batchId, count);
				if (count === 1) return json({ error: "unavailable" }, 503);
			}
			if (body.existingBeforeMs !== undefined) {
				if (batchId.startsWith("legacy_none_")) {
					return json({ error: "doc_batch_recipient_not_found", message: "no existing conversation older than the batch" }, 404);
				}
				if (batchId.startsWith("legacy_ambiguous_")) {
					return json({ error: "doc_batch_recipient_ambiguous", message: "more than one existing conversation older than the batch" }, 409);
				}
				if (batchId.startsWith("legacy_one_")) return json({ conversationId: "cc_legacy_old" });
				return json({ error: "doc_batch_recipient_not_found", message: "no existing conversation older than the batch" }, 404);
			}
			if (explicit) {
				if (!conversations.has(explicit)) {
					conversations.set(explicit, { key: `${uid}|${body.docId}|${botId}`, uid, docId: body.docId, botId, archived: false, deleted: false });
				}
				return json({ conversationId: explicit });
			}
			const key = `${uid}|${body.docId}|${botId}`;
			let existing;
			for (const [id, conv] of conversations) {
				if (conv.key === key && !conv.archived && !conv.deleted) {
					existing = id;
					break;
				}
			}
			if (!existing) {
				existing = `cc_A_${++conversationSeq}`;
				conversations.set(existing, { key, uid, docId: body.docId, botId, archived: false, deleted: false });
			}
			return json({ conversationId: existing });
		}
		const convId = explicit ?? "";
		if (!convId) return json({ error: "bad_request", message: "doc-batch-admit requires to.conversationId" }, 400);
		if (!conversations.has(convId)) {
			conversations.set(convId, { key: `${uid}|${body.docId}|${botId}`, uid, docId: body.docId, botId, archived: false, deleted: false });
		}
		const conv = conversations.get(convId);
		if (conv.deleted) return json({ error: "conversation_deleted", message: "Conversation has been deleted" }, 410);
		if (batchId.startsWith("digest_mismatch_")) {
			return json({ error: "digest_mismatch", message: "Internal admission key was already recorded with a different contentDigest" }, 409);
		}
		if (batchId.startsWith("stale_epoch_")) {
			return json({ error: "stale_bot_epoch", message: "doc batch admission discarded due to stale bot epoch" }, 409);
		}
		if (batchId.startsWith("discarded_200_")) {
			return json({ ok: true, admitted: false, deduplicated: false, submissionId: null, discardedStaleEpoch: true }, 200);
		}
		if (batchId.startsWith("retry_once_")) {
			const count = (attempts.get(batchId) ?? 0) + 1;
			attempts.set(batchId, count);
			if (count === 1) return json({ error: "unavailable" }, 503);
		}
		const occKey = `${convId}|${body.occurrenceId ?? ""}`;
		const lostReply = batchId.startsWith("lost_reply_archive_") || batchId.startsWith("lost_reply_delete_");
		if (lostReply && !occurrences.has(occKey)) {
			occurrences.set(occKey, `sub_${batchId}`);
			if (batchId.startsWith("lost_reply_archive_")) conv.archived = true;
			else conv.deleted = true;
			return json({ error: "unavailable" }, 503);
		}
		if (!occurrences.has(occKey)) occurrences.set(occKey, `sub_${batchId}`);
		return json({ admitted: true, submissionId: occurrences.get(occKey), deduplicated: false });
	},
};
