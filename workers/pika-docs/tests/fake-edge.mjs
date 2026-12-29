/** Stands in for workers/pika-edge behind the PIKA_EDGE service binding. */
const attempts = new Map();
const attentionProjections = [];
let attentionSeq = 0;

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
		// Prove non-root PIKA_BASE_PATH routing: only the exact mounted internal route is admitted.
		if (!url.pathname.startsWith("/pika/u/") || !url.pathname.endsWith("/__internal/doc-batch-admit")) {
			return Response.json({ error: "not_found", message: `unexpected path ${url.pathname}` }, { status: 404 });
		}
		let body = {};
		try {
			body = await request.json();
		} catch {}
		const batchId = String(body.batchId ?? "unknown");
		if (batchId.startsWith("retry_once_")) {
			const count = (attempts.get(batchId) ?? 0) + 1;
			attempts.set(batchId, count);
			if (count === 1) return Response.json({ error: "unavailable" }, { status: 503 });
		}
		return Response.json({ admitted: true, submissionId: `sub_${batchId}` });
	},
};
