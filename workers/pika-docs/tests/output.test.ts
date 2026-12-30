/** The result of a compilation, beside the content of a LaTeX document: written by the owner's window, read by agents. */
import { latexMain, latexModule } from "@pika/docs-source";
import type { DocumentOutputReport } from "@pika/documents";
import { expect, it } from "vitest";
import { assetPrefix } from "../src/names.ts";
import { ada, agent, bindings, call, edit, evict, newTenant, open, ownerOf, until } from "./people.ts";

type Answer = Record<string, any>;
const reportOf = (revision: string): DocumentOutputReport => ({ revision, ok: false, at: 1, engine: "Tectonic", problems: [{ severity: "error", message: "Undefined control sequence", hints: [], address: "main.tex:7" }] });
const NONE = { state: "none", open: false };

it("tells an agent the last result, and that it is outdated after an edit, and goes with the document", async () => {
	const uid = newTenant();
	const client = ownerOf(uid);
	const { id } = await client.create({ type: "latex", title: "Paper", idempotencyKey: "k" });
	const output = async () => (await agent<Answer>(uid, ada, `/documents/${id}/output`, {})).body;
	expect(await output()).toEqual(NONE);

	const session = await open(client, id);
	expect(await session.output!.load()).toBeUndefined();
	await session.output!.report(reportOf(latexModule.outputRevision!(session.doc)));
	await session.output!.save(new TextEncoder().encode("pdf"));
	expect(await output()).toMatchObject({ state: "current", open: true, report: { ok: false, problems: [{ address: "main.tex:7" }] } });

	const text = latexMain(session.doc)!.text!.toString();
	const line = text.split("\n").find((part) => part.startsWith("\\title"))!;
	expect((await edit(uid, ada, id, { op: "replace", address: "main.tex", expected: line, content: "\\title{New}" })).status).toBe(200);
	expect((await output()).state).toBe("outdated");
	await evict(uid, id);
	expect((await output()).state).toBe("outdated");
	expect(new TextDecoder().decode(await session.output!.load())).toBe("pdf");

	const prefix = await assetPrefix(uid, id);
	expect((await bindings.DOCUMENT_ASSETS.list({ prefix })).objects).toHaveLength(1);
	// Soft delete keeps compiled output in Trash while blocking agent output reads with 410.
	await client.delete(id);
	expect((await agent<Answer>(uid, ada, `/documents/${id}/output`, {})).status).toBe(410);
	expect((await bindings.DOCUMENT_ASSETS.list({ prefix })).objects).toHaveLength(1);
	// Permanent purge removes compiled output from R2 as well.
	expect((await call(uid, "owner", `/documents/${id}?permanent=1`, { method: "DELETE" })).status).toBe(204);
	expect((await bindings.DOCUMENT_ASSETS.list({ prefix })).objects).toEqual([]);
});

it("keeps the LaTeX output current while a proposal waits, and ties it to the accepted source through revert", async () => {
	const uid = newTenant();
	const client = ownerOf(uid);
	const { id } = await client.create({ type: "latex", title: "Paper", idempotencyKey: "review" });
	const session = await open(client, id);
	const output = async () => (await agent<Answer>(uid, ada, "/documents/" + id + "/output", {})).body;
	const source = () => latexMain(session.doc)!.text!.toString();
	const before = source();
	await session.output!.report(reportOf(latexModule.outputRevision!(session.doc)));
	await session.review!.setMode("review");

	const result = await edit(uid, ada, id, { op: "replace", address: "main.tex", expected: "Paper", content: "Survey" });
	expect(result.body).toMatchObject({ proposed: true });
	await until(() => session.review!.entries.get().length === 1);
	expect(source()).toBe(before);
	expect((await output()).state).toBe("current");
	const { id: proposal, revision } = session.review!.entries.get()[0]!.edit;
	const decision = await session.review!.decide("accept", [{ id: proposal, revision }]);
	expect(decision).toMatchObject({ decided: [proposal], left: [] });
	await until(() => session.changes.get()[0]?.accepted === true && source() === before.replace("Paper", "Survey"));
	expect((await output()).state).toBe("outdated");

	expect(await session.revertChange(session.changes.get()[0]!.id)).toEqual({ ok: true });
	await until(() => source() === before);
	expect((await output()).state).toBe("current");
});

it.each(["table", "slides", "text"])("is refused for a document of the type %s, which nothing compiles", async (type) => {
	const uid = newTenant();
	const client = ownerOf(uid);
	const { id } = await client.create({ type, title: "T", idempotencyKey: "k" });
	const refused = await agent<Answer>(uid, ada, `/documents/${id}/output`, {});
	expect(refused.body).toMatchObject({ error: "unsupported_type", message: expect.stringContaining("not compiled") });
	const session = await open(client, id);
	await expect(session.output!.report(reportOf("r"))).rejects.toMatchObject({ code: "unsupported_type" });
	await expect(session.output!.save(new Uint8Array([1]))).rejects.toMatchObject({ code: "unsupported_type" });
	expect((await bindings.DOCUMENT_ASSETS.list({ prefix: await assetPrefix(uid, id) })).objects).toEqual([]);
});
