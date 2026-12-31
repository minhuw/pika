import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { DocumentVersion } from "@pika/documents";
import { ada, call, create, edit, newTenant, objectOf, open, ownerOf } from "./people.ts";

interface VersionPage {
	items: DocumentVersion[];
	next?: string;
}

async function versions(uid: string, id: string, query = ""): Promise<VersionPage> {
	const response = await call(uid, "owner", `/documents/${id}/versions${query}`);
	expect(response.status).toBe(200);
	return (await response.json()) as VersionPage;
}

describe("list versions over HTTP", () => {
	it("pages with limit, clamps it, and keeps the cursor exact across limits", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "start");
		const object = await objectOf(uid, id);
		await runInDurableObject(object, async (instance) => {
			for (let i = 0; i < 200; i++) {
				const result = await instance.execute({ type: "version.create", versionId: `ver_named_${String(i).padStart(3, "0")}`, name: `Named ${i}` });
				if (!result.ok) throw new Error(JSON.stringify(result));
			}
		});
		const all = await versions(uid, id, "?limit=200");
		expect(all.items).toHaveLength(200);
		expect(all.next).toBe(all.items.at(-1)!.id);
		expect(all.items[0]!.id).toBe("ver_named_199");
		expect(all.items[199]!.id).toBe("ver_named_000");
		const rest = await versions(uid, id, `?cursor=${encodeURIComponent(all.next!)}&limit=200`);
		expect(rest.items.map((version) => version.id)).toEqual(["ver_initial"]);
		expect(rest.next).toBeUndefined();
		const full = [...all.items, ...rest.items];

		// Default page is 50, and the cursor walks the same list without gaps or repeats.
		const first = await versions(uid, id);
		expect(first.items).toHaveLength(50);
		expect(first.next).toBe(first.items.at(-1)!.id);
		const walked = [...first.items];
		let cursor = first.next;
		while (cursor) {
			const page = await versions(uid, id, `?cursor=${encodeURIComponent(cursor)}`);
			walked.push(...page.items);
			cursor = page.next;
		}
		expect(walked).toEqual(full);

		// One at a time follows the same order.
		const one = await versions(uid, id, "?limit=1");
		expect(one.items).toHaveLength(1);
		expect(one.items[0]).toEqual(full[0]);
		const second = await versions(uid, id, `?cursor=${encodeURIComponent(one.next!)}&limit=1`);
		expect(second.items).toEqual([full[1]]);

		// Over the maximum clamps to 200; zero and negative clamp to 1; invalid values use the default 50.
		for (const limit of ["201", "9999"]) {
			const page = await versions(uid, id, `?limit=${limit}`);
			expect(page.items, limit).toHaveLength(200);
			expect(page.next, limit).toBe(all.next);
		}
		for (const limit of ["0", "-5"]) {
			const page = await versions(uid, id, `?limit=${limit}`);
			expect(page.items, limit).toHaveLength(1);
			expect(page.items[0], limit).toEqual(full[0]);
			expect(page.next, limit).toBe(full[0]!.id);
		}
		for (const limit of ["NaN", "abc", "2.5", ""]) {
			const page = await versions(uid, id, `?limit=${limit}`);
			expect(page.items, limit).toHaveLength(50);
			expect(page.next, limit).toBe(first.next);
		}
	}, 60_000);

	it("round-trips a version summary and leaves it out for versions without one", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "one two");
		const session = await open(client, id);
		expect((await edit(uid, ada, id, { op: "replace", expected: "one", content: "1" })).status).toBe(200);
		const named = await session.createVersion("Draft");
		expect(named.summary).toBe("replace");
		const { items } = await versions(uid, id);
		expect(items.find((version) => version.id === named.id)).toMatchObject({ id: named.id, name: "Draft", kind: "named", summary: "replace" });
		expect(items.find((version) => version.id === "ver_initial")).not.toHaveProperty("summary");
		const viaClient = await session.listVersions();
		expect(viaClient.items.find((version) => version.id === named.id)?.summary).toBe("replace");
	});
});
