// Programmable mock `pika-edge` Service Binding worker for `workers/pika-conv` tests.

/** @type {Array<{ method: string; url: string; headers: Record<string, string>; body: string }>} */
let requests = [];

/** @type {Record<string, unknown>} */
let state = {
	configResponse: null,
	configResponses: [],
	metaResponse: null,
	metaResponses: [],
	ingestBatchResponses: [],
	ingestBatchDefault: null,
	stageLineResponses: [],
	stageLineDefault: null,
	memoryReadResponse: null,
	memorySaveResponse: null,
	latchResponse: null,
	latchResponses: [],
	latchedModes: {},
	policyDecisionResponse: null,
	policyDecisionResponses: [],
	approvalProjectionResponse: null,
	approvalProjectionResponses: [],
	attentionSeq: 0,
	pauseCutoffAckResponse: null,
	pauseCutoffAckResponses: [],
	waitResponse: null,
	waitResponses: [],
	cloudAgentResponse: null,
	cloudAgentResponses: [],
	cloudConvToolResponse: null,
	cloudConvToolResponses: [],
	botBudgetCheckResponse: null,
	botBudgetCheckResponses: [],
	botBudgetRecordResponse: null,
	botBudgetRecordResponses: [],
};

function resetState() {
	requests = [];
	state = {
		configResponse: null,
		configResponses: [],
		metaResponse: null,
		metaResponses: [],
		ingestBatchResponses: [],
		ingestBatchDefault: null,
		stageLineResponses: [],
		stageLineDefault: null,
		memoryReadResponse: null,
		memorySaveResponse: null,
		latchResponse: null,
		latchResponses: [],
		latchedModes: {},
		policyDecisionResponse: null,
		policyDecisionResponses: [],
		approvalProjectionResponse: null,
		approvalProjectionResponses: [],
		attentionSeq: 0,
		pauseCutoffAckResponse: null,
		pauseCutoffAckResponses: [],
		waitResponse: null,
		waitResponses: [],
		cloudAgentResponse: null,
		cloudAgentResponses: [],
		cloudConvToolResponse: null,
		cloudConvToolResponses: [],
		botBudgetCheckResponse: null,
		botBudgetCheckResponses: [],
		botBudgetRecordResponse: null,
		botBudgetRecordResponses: [],
	};
}

function makeResponse(spec, fallbackStatus = 200, fallbackBody = { ok: true }) {
	if (!spec) {
		return new Response(JSON.stringify(fallbackBody), {
			status: fallbackStatus,
			headers: { "content-type": "application/json", "cache-control": "no-store" },
		});
	}
	const status = typeof spec.status === "number" ? spec.status : fallbackStatus;
	const headers = {
		"content-type": "application/json",
		"cache-control": "no-store",
		...(spec.headers ?? {}),
	};
	const body = typeof spec.body === "string" ? spec.body : JSON.stringify(spec.body ?? fallbackBody);
	return new Response(body, { status, headers });
}

export default {
	async fetch(request) {
		const url = new URL(request.url);
		if (url.pathname === "/__test/reset") {
			resetState();
			return new Response(JSON.stringify({ ok: true }), {
				headers: { "content-type": "application/json" },
			});
		}
		if (url.pathname === "/__test/configure") {
			const patch = await request.json();
			Object.assign(state, patch);
			return new Response(JSON.stringify({ ok: true }), {
				headers: { "content-type": "application/json" },
			});
		}
		if (url.pathname === "/__test/requests") {
			return new Response(JSON.stringify({ requests }), {
				headers: { "content-type": "application/json" },
			});
		}

		const headers = {};
		request.headers.forEach((v, k) => {
			headers[k] = v;
		});
		const body = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
		requests.push({ method: request.method, url: request.url, headers, body });

		if (url.pathname.endsWith("/__internal/cloud-conv/config")) {
			const next = state.configResponses.length > 0 ? state.configResponses.shift() : state.configResponse;
			return makeResponse(next, 200, { ok: true });
		}
		if (url.pathname.includes("/__internal/cloud-conv/meta/")) {
			const next = state.metaResponses.length > 0 ? state.metaResponses.shift() : state.metaResponse;
			return makeResponse(next, 200, { ok: true, ignored: false });
		}
		if (url.pathname.endsWith("/__internal/cloud-conv/ingest/stage-line")) {
			const next = state.stageLineResponses.length > 0 ? state.stageLineResponses.shift() : state.stageLineDefault;
			if (next) return makeResponse(next, 200);
			const bytes = new TextEncoder().encode(body.endsWith("\n") ? body : `${body}\n`);
			const digest = await crypto.subtle.digest("SHA-256", bytes);
			const sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
			return makeResponse(
				{
					status: 200,
					body: {
						stagedKey: `u/default/staging/${crypto.randomUUID()}`,
						rawBytes: bytes.byteLength,
						wireBytes: bytes.byteLength,
						sha256,
					},
				},
				200,
			);
		}
		if (url.pathname.endsWith("/__internal/cloud-conv/ingest/batch")) {
			const next =
				state.ingestBatchResponses.length > 0 ? state.ingestBatchResponses.shift() : state.ingestBatchDefault;
			if (next) {
				if (typeof next.delayMs === "number") await new Promise((r) => setTimeout(r, next.delayMs));
				return makeResponse(next, 200);
			}
			const parsed = JSON.parse(body || "{}");
			const streams = {};
			for (const s of parsed.streams ?? []) {
				let add = 0;
				for (const line of s.lines ?? []) {
					add += new TextEncoder().encode(line).byteLength + 1;
				}
				for (const st of s.stagedLines ?? []) {
					add += st.rawBytes ?? 0;
				}
				streams[s.key] = { length: (s.offset ?? 0) + add };
			}
			return makeResponse({ status: 200, body: { streams, missingBlobs: [] } }, 200);
		}
		if (url.pathname.endsWith("/__internal/cloud-conv/memory")) {
			if (request.method === "GET") {
				return makeResponse(state.memoryReadResponse, 200, { notes: [] });
			}
			return makeResponse(state.memorySaveResponse, 200, { noteId: "mem_1", created: true });
		}
		if (url.pathname.endsWith("/__internal/cloud-conv/latch")) {
			const next = state.latchResponses.length > 0 ? state.latchResponses.shift() : state.latchResponse;
			if (next) return makeResponse(next, 200);
			const parsed = JSON.parse(body || "{}");
			const convId = parsed.conversationId || "_default";
			const targetMode = parsed.targetMode;
			const current = state.latchedModes[convId];
			if (!current) {
				state.latchedModes[convId] = targetMode;
				return makeResponse({ status: 200, body: { ok: true, dataAccessMode: targetMode } }, 200);
			}
			if (current === targetMode) {
				return makeResponse({ status: 200, body: { ok: true, dataAccessMode: current } }, 200);
			}
			return makeResponse(
				{ status: 409, body: { error: "data_access_tainted", dataAccessMode: current } },
				409,
			);
		}
		if (url.pathname.endsWith("/__internal/cloud-conv/policy-decision")) {
			const next =
				state.policyDecisionResponses.length > 0 ? state.policyDecisionResponses.shift() : state.policyDecisionResponse;
			return makeResponse(next, 200, { effect: "allow" });
		}
		if (url.pathname.endsWith("/__internal/cloud-conv/approval-projection")) {
			const next =
				state.approvalProjectionResponses.length > 0
					? state.approvalProjectionResponses.shift()
					: state.approvalProjectionResponse;
			if (next) return makeResponse(next, 200, { ok: true });
			let parsed = {};
			try {
				parsed = JSON.parse(body || "{}");
			} catch {}
			state.attentionSeq = Number(state.attentionSeq || 0) + 1;
			return makeResponse(null, 200, {
				ok: true,
				outcome: "inserted",
				attentionSeq: state.attentionSeq,
				itemId: parsed.itemId ?? parsed.approvalId ?? "unknown",
			});
		}
		if (url.pathname.endsWith("/__internal/cloud-conv/pause-cutoff-ack")) {
			const next =
				state.pauseCutoffAckResponses.length > 0
					? state.pauseCutoffAckResponses.shift()
					: state.pauseCutoffAckResponse;
			return makeResponse(next, 200, { ok: true });
		}
		if (url.pathname.endsWith("/__internal/cloud-conv/waits")) {
			const next = state.waitResponses.length > 0 ? state.waitResponses.shift() : state.waitResponse;
			return makeResponse(next, 200, { ok: true, waitId: "wait_mock_1", status: "active" });
		}
		if (url.pathname.endsWith("/__internal/cloud-conv/tools")) {
			const next =
				state.cloudConvToolResponses.length > 0
					? state.cloudConvToolResponses.shift()
					: state.cloudConvToolResponse;
			return makeResponse(next, 200, { ok: true });
		}
		if (url.pathname.endsWith("/__internal/cloud-conv-bot-budget-check")) {
			const next =
				state.botBudgetCheckResponses.length > 0 ? state.botBudgetCheckResponses.shift() : state.botBudgetCheckResponse;
			// Edge unwraps the PikaDO `CloudDoRpcResult` and returns the inner data directly.
			return makeResponse(next, 200, {
				allowed: true,
				reason: null,
				spentUsdMicros: 0,
				capUsdMicros: null,
				spentTokens: 0,
				capTokens: null,
				unpricedTurns: 0,
			});
		}
		if (url.pathname.endsWith("/__internal/cloud-conv-bot-budget-record")) {
			const next =
				state.botBudgetRecordResponses.length > 0 ? state.botBudgetRecordResponses.shift() : state.botBudgetRecordResponse;
			if (next) return makeResponse(next, 200, { ok: true });
			let parsed = {};
			try {
				parsed = JSON.parse(body || "{}");
			} catch {}
			return makeResponse(null, 200, {
				recorded: true,
				botId: parsed.botId ?? "",
				periodKey: "2026-12",
			});
		}
		if (url.pathname.endsWith("/__internal/cloud-agent")) {
			const next = state.cloudAgentResponses.length > 0 ? state.cloudAgentResponses.shift() : state.cloudAgentResponse;
			return makeResponse(next, 200, { ok: true, nodes: [], checkouts: [], truncated: false });
		}
		return new Response(JSON.stringify({ error: "not_found", path: url.pathname }), {
			status: 404,
			headers: { "content-type": "application/json" },
		});
	},
};
