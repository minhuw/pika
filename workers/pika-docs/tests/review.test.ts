import type { ProposalRef } from "@pika/documents";
import { expect, it } from "vitest";
import { verifyDocsToEdgeHeaders } from "../src/outbound.ts";
import { ada, agent, bindings, bob, body, call, create, evict, newTenant, open, ownerOf, type, until } from "./people.ts";

it("only the owner can change the switch or decide, across both signed agent routes, live sync and eviction", async () => {
	const uid = newTenant(),
		client = ownerOf(uid);
	const { id } = await create(client, "My words.");
	const session = await open(client, id);
	await session.review!.setMode("review");
	const path = "/documents/" + id;
	for (const scope of ["node:node_1", "conversation:cloud"]) {
		for (const [method, route] of [
			["POST", "/commands"],
			["GET", "/live"],
			["GET", "/versions"],
			["POST", "/versions"],
			["PATCH", ""],
			["DELETE", ""],
			["POST", "/csv"],
			["POST", "/assets/copy"],
			["PUT", "/assets/output"],
			["PUT", "/assets/output-report"],
		] as const) {
			const res = await call(uid, scope, path + route, {
				method,
				...(method !== "GET" && { body: JSON.stringify({ type: "agent.writes", mode: "direct" }) }),
			});
			expect(res.status, method + " " + route).toBe(404);
			await res.text();
		}
		// POST /output is the read-only agent route. It cannot change the
		// switch or upload a compilation result, even with owner fields.
		const output = await agent(uid, ada, path + "/output", { type: "agent.writes", mode: "direct" }, scope);
		expect(output.body).toMatchObject({ error: "unsupported_type" });
		const request = {
			requestId: scope,
			turnId: "t1",
			agentWrites: "direct",
			accept: true,
			ops: [{ op: "replace", expected: "words", content: scope }],
		};
		const response = await agent<{ proposed: true; proposals: ProposalRef[] }>(uid, ada, path + "/edit", request, scope);
		expect(response.status).toBe(200);
		expect(response.body.proposed).toBe(true);
		const { proposals } = response.body;
		expect((await agent(uid, ada, path + "/commands", { type: "proposal.accept", items: proposals }, scope)).status).toBe(404);
		expect((await agent(uid, ada, path + "/script", { script: "return 1", turnId: "turn", requestId: scope }, scope)).status).toBe(403);
		const asset = await agent(uid, ada, path + "/assets", { mimeType: "image/png", base64: btoa("png") }, scope);
		expect(asset.status).toBe(200);
		expect((await agent(uid, ada, path + "/read", {}, scope)).body.content).toContain("My " + scope + ".");
		expect((await agent(uid, bob, path + "/read", {})).body.content).not.toContain("My " + scope + ".");
		expect((await agent(uid, bob, path + "/read", { proposal: proposals[0]!.id })).body.content).toContain("My " + scope + ".");
		expect(body(session).toString()).toBe("My words.");
	}
	await until(() => session.review!.entries.get().length === 2);
	expect(session.changes.get()).toHaveLength(0);
	await evict(uid, id);
	const other = await open(ownerOf(uid), id);
	await until(() => other.review!.entries.get().length === 2);
	expect(other.summary.get()?.agentWrites).toBe("review");
	type(other, 0, "Owner: ");
	const result = await other.review!.decide(
		"accept",
		other.review!.entries.get().map(({ edit: { id, revision } }) => ({ id, revision })),
	);
	expect(result.left).toHaveLength(1);
	expect(result.decided).toHaveLength(1);
	await until(() => body(other).toString() === "Owner: My node:node_1.");
	expect(other.changes.get()[0]).toMatchObject({ accepted: true, status: "kept" });
});

it("keeps an in-flight Proposed answer separate after a switch to Direct, including a network retry", async () => {
	const uid = newTenant(),
		client = ownerOf(uid);
	const { id } = await create(client, "Before.");
	const session = await open(client, id);
	await session.review!.setMode("review");
	const path = "/documents/" + id + "/edit";
	const request = { requestId: "in-flight", turnId: "t", ops: [{ op: "replace", expected: "Before", content: "After" }] };
	// Hold delivery of the response, not the write. Seeing the proposal on
	// the other socket is the barrier between submission and the mode change.
	const received = Promise.withResolvers<void>();
	const edit = agent(uid, ada, path, request).then(async (response) => {
		await received.promise;
		return response;
	});
	try {
		await until(() => session.review!.entries.get().length === 1);
		await session.review!.setMode("direct");
	} finally {
		received.resolve();
	}
	const answer = await edit;
	expect(answer.body.proposed).toBe(true);
	expect((await agent(uid, ada, path, request)).body).toMatchObject({ proposed: true, proposals: answer.body.proposals });
	expect(body(session).toString()).toBe("Before.");
	expect(session.changes.get()).toHaveLength(0);
	expect(session.review!.entries.get()).toHaveLength(1);
});

it("projects best-effort signed doc_proposal attention items on open, accept (resolved), and reject (dismissed)", async () => {
	await bindings.PIKA_EDGE!.fetch("https://pika-edge.internal/__test/attention-projections", { method: "DELETE" });

	const uid = newTenant();
	const client = ownerOf(uid);
	const { id } = await create(client, "Alpha Beta.");
	const session = await open(client, id);
	await session.review!.setMode("review");

	const getProjections = async () => {
		const res = await bindings.PIKA_EDGE!.fetch("https://pika-edge.internal/__test/attention-projections");
		const data = (await res.json()) as {
			projections: Array<{
				method: string;
				pathname: string;
				headers: Record<string, string>;
				rawBody: string;
				body: {
					itemId: string;
					kind: string;
					source: string;
					docId: string;
					state: string;
					projRev: number;
					title?: string;
				};
			}>;
		};
		return data.projections.filter((p) => p.body.docId === id);
	};

	// Proposal 1 -> open -> accept (resolved)
	const p1Resp = await agent<{ proposed: true; proposals: ProposalRef[] }>(
		uid,
		ada,
		`/documents/${id}/edit`,
		{ requestId: "prop-open-1", turnId: "t1", ops: [{ op: "replace", expected: "Alpha", content: "Gamma" }] },
		"conversation:cc_doc_1",
	);
	expect(p1Resp.status).toBe(200);
	expect(p1Resp.body.proposed).toBe(true);
	const prop1 = p1Resp.body.proposals[0]!;
	const expectedItemId1 = `doc_prop:${id}:${prop1.id}`;

	await until(async () => (await getProjections()).some((p) => p.body.itemId === expectedItemId1 && p.body.state === "open"), "open projection 1");
	const openProj1 = (await getProjections()).find((p) => p.body.itemId === expectedItemId1 && p.body.state === "open")!;
	expect(openProj1.pathname).toBe(`/pika/u/${encodeURIComponent(uid)}/__internal/attention-projection`);
	expect(openProj1.body).toMatchObject({
		itemId: expectedItemId1,
		kind: "doc_proposal",
		source: "docs",
		docId: id,
		state: "open",
		projRev: 1,
	});
	// Verify pinned Docs -> Edge HMAC signature (`docs_to_edge:<sha256>`)
	expect(
		await verifyDocsToEdgeHeaders(bindings, new Headers(openProj1.headers), {
			uid,
			method: "POST",
			relPath: "/__internal/attention-projection",
			body: openProj1.rawBody,
		}),
	).toBe(true);

	await until(() => session.review!.entries.get().some((entry) => entry.edit.id === prop1.id), "proposal 1 visible");
	const accepted = await session.review!.decide("accept", [{ id: prop1.id, revision: prop1.revision }]);
	expect(accepted.decided).toContain(prop1.id);

	await until(
		async () => (await getProjections()).some((p) => p.body.itemId === expectedItemId1 && p.body.state === "resolved"),
		"resolved projection 1",
	);
	const resolvedProj1 = (await getProjections()).find((p) => p.body.itemId === expectedItemId1 && p.body.state === "resolved")!;
	expect(resolvedProj1.body.projRev).toBeGreaterThan(openProj1.body.projRev);

	// Proposal 2 -> open -> reject (dismissed)
	const p2Resp = await agent<{ proposed: true; proposals: ProposalRef[] }>(
		uid,
		bob,
		`/documents/${id}/edit`,
		{ requestId: "prop-open-2", turnId: "t2", ops: [{ op: "replace", expected: "Beta", content: "Delta" }] },
		"node:node_1",
	);
	expect(p2Resp.status).toBe(200);
	const prop2 = p2Resp.body.proposals[0]!;
	const expectedItemId2 = `doc_prop:${id}:${prop2.id}`;

	await until(() => session.review!.entries.get().some((entry) => entry.edit.id === prop2.id), "proposal 2 visible");
	const rejected = await session.review!.decide("reject", [{ id: prop2.id, revision: prop2.revision }]);
	expect(rejected.decided).toContain(prop2.id);

	await until(
		async () => (await getProjections()).some((p) => p.body.itemId === expectedItemId2 && p.body.state === "dismissed"),
		"dismissed projection 2",
	);
	const dismissedProj2 = (await getProjections()).find((p) => p.body.itemId === expectedItemId2 && p.body.state === "dismissed")!;
	expect(dismissedProj2.body.projRev).toBeGreaterThan(prop2.revision);
});
