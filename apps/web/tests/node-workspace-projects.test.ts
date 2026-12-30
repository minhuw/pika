import { describe, expect, it } from "vitest";
import { PikaApi, type WorkspaceKeyItem, type WorkspaceProjectRow } from "../src/lib/api";
import { KEYS_BATCH, KEYS_RETRY_MS, keyItemOf, ProjectKeys, validProjectName, WorkspaceProjects } from "../src/nodes/workspace-projects";
import { fakeKey, folderCheckout, gitCheckout } from "./support/checkouts";
import { jsonResponse } from "./support/workspace";

const flush = async (n = 2) => {
	for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};
const want = async (keys: ProjectKeys, items: WorkspaceKeyItem[], n = 2) => {
	keys.want(items);
	await flush(n);
};

describe("project keys", () => {
	it("are asked from a checkout's repository and project name, on its node", () => {
		expect([keyItemOf("mac", gitCheckout("a", "/home/me/repo")), keyItemOf("mac", folderCheckout("b", "/home/me/notes"))]).toEqual([
			{ repository: "https://github.com/me/repo", project: "repo", node: "mac" },
			{ project: "notes", node: "mac" },
		]);
	});
	it("are asked in one batch for every want before the next task, and kept", async () => {
		const asked: WorkspaceKeyItem[][] = [],
			versions: number[] = [];
		const keys = new ProjectKeys(async (items) => (asked.push(items), items.map(fakeKey)));
		keys.subscribe(() => versions.push(keys.getVersion()));
		const a = { repository: "https://github.com/me/a", project: "a", node: "mac" },
			b = { project: "b", node: "mac" };
		keys.want([a]);
		keys.want([b, a]);
		expect(keys.keyOf(a)).toBeUndefined();
		await flush();
		expect([asked, keys.keyOf(a), keys.keyOf(b), versions]).toEqual([[[a, b]], "repo:https://github.com/me/a", "local:b@node:mac", [1]]);
		await want(keys, [a, b, { ...b, node: "node01" }]);
		expect(asked).toEqual([[a, b], [{ project: "b", node: "node01" }]]);
	});
	it("split a batch at 1,024 items, and keep null as an answer", async () => {
		const asked: number[] = [],
			items = Array.from({ length: KEYS_BATCH + 1 }, (_, i) => ({ project: `p${i}`, node: "mac" }));
		const keys = new ProjectKeys(async (batch) => (asked.push(batch.length), batch.map(() => null)));
		await want(keys, items);
		expect([asked, keys.keyOf(items[KEYS_BATCH]!)]).toEqual([[KEYS_BATCH, 1], null]);
		await want(keys, items, 1);
		expect(asked).toHaveLength(2);
	});
	it("report a failed batch and ask again after a while", async () => {
		let now = 1_000,
			fail = true;
		const asked: number[] = [],
			item = { project: "a", node: "mac" };
		const keys = new ProjectKeys(
			async (items) => {
				asked.push(items.length);
				if (fail) throw new Error("404 nodes_disabled");
				return items.map(fakeKey);
			},
			{ now: () => now },
		);
		await want(keys, [item]);
		expect([keys.error, keys.keyOf(item)]).toEqual(["404 nodes_disabled", undefined]);
		await want(keys, [item], 1);
		expect(asked).toEqual([1]);
		now += KEYS_RETRY_MS;
		fail = false;
		await want(keys, [item]);
		expect([asked, keys.keyOf(item), keys.error]).toEqual([[1, 1], "local:a@node:mac", undefined]);
	});
	it("fail loudly when the server answers the wrong number of keys", async () => {
		const keys = new ProjectKeys(async () => ["only one"]);
		await want(keys, [
			{ project: "a", node: "mac" },
			{ project: "b", node: "mac" },
		]);
		expect(keys.error).toMatch(/answered 1 keys for 2 items/);
	});
});

describe("project names", () => {
	it("are valid project names: no slashes, control characters, . or ..", () => {
		expect(validProjectName("Atlas web")).toBe(true);
		for (const bad of ["", ".", "..", "a/b", "a\\b", "a\u0007", "x".repeat(1_025)]) expect(validProjectName(bad), bad).toBe(false);
	});
});

describe("Workspace's project presentation", () => {
	const AT = "2026-11-12T00:00:00Z",
		REPO_A = "repo:https://github.com/me/a",
		B = "local:b@node:mac",
		C = "local:c@node:mac";
	function fakeApi(rows: WorkspaceProjectRow[] = []) {
		const calls: string[] = [];
		let refuse: Error | undefined;
		const api = {
			list: async () => ({ projects: rows }),
			patch: async (key: string, body: { name?: string | null; collapsed?: boolean }) => {
				calls.push(`PATCH ${key} ${JSON.stringify(body)}`);
				if (refuse) {
					const e = refuse;
					refuse = undefined;
					throw e;
				}
				return { key, name: null, collapsed: false, ...rows.find((r) => r.key === key), ...body, updatedAt: "2026-11-12T01:00:00Z" };
			},
			remove: async (key: string) => (calls.push(`DELETE ${key}`), { deleted: true }),
		};
		return { calls, refuseNext: (e: Error) => void (refuse = e), api, store: new WorkspaceProjects(api) };
	}
	it("loads the rows, names and folds with PATCH, shows a change at once, and goes back when refused", async () => {
		const { calls, refuseNext, store } = fakeApi([{ key: REPO_A, name: "Atlas", collapsed: false, updatedAt: AT }]);
		expect(store.getSnapshot().loaded).toBe(false);
		await store.load();
		expect([store.getSnapshot().loaded, store.row(REPO_A)?.name]).toEqual([true, "Atlas"]);
		const folding = store.setCollapsed(REPO_A, true);
		expect(store.row(REPO_A)?.collapsed).toBe(true);
		await folding;
		expect(store.row(REPO_A)?.updatedAt).toBe("2026-11-12T01:00:00Z");
		refuseNext(new Error("invalid"));
		const renaming = store.rename(B, " Beta ");
		expect(store.row(B)?.name).toBe("Beta");
		await expect(renaming).rejects.toThrow("invalid");
		expect([store.row(B), calls]).toEqual([undefined, [`PATCH ${REPO_A} {"collapsed":true}`, `PATCH ${B} {"name":"Beta"}`]]);
	});
	it("refuses a name that is no valid project name without asking, and deletes a row back at the defaults", async () => {
		const { calls, store } = fakeApi([{ key: B, name: "Beta", collapsed: false, updatedAt: AT }]);
		await store.load();
		await expect(store.rename(B, "a/b")).rejects.toThrow(/cannot name a project/);
		await store.rename(B, "  ");
		expect(store.row(B)).toBeUndefined();
		await store.setCollapsed(C, true);
		await store.setCollapsed(C, false);
		expect(calls).toEqual([`DELETE ${B}`, `PATCH ${C} {"collapsed":true}`, `DELETE ${C}`]);
	});
	it("keeps no rows from a server without the routes, and says why", async () => {
		const store = new WorkspaceProjects({ ...fakeApi().api, list: async () => Promise.reject(new Error("404 nodes_disabled")) });
		await store.load();
		expect([store.getSnapshot().loaded, store.getSnapshot().error, store.getSnapshot().rows.size]).toEqual([true, "404 nodes_disabled", 0]);
	});
	it("goes to {base}/api/v1/workspace/…, the key one percent-encoded path segment, writes as JSON", async () => {
		const requests: { url: string; method: string; body?: string }[] = [];
		const api = new PikaApi("/pika", async (url, init) => {
			const u = String(url);
			requests.push({ url: u, method: init?.method ?? "GET", ...(init?.body ? { body: String(init.body) } : {}) });
			return jsonResponse(
				u.endsWith("project-keys")
					? { keys: [null] }
					: u.endsWith("workspace/projects")
						? { projects: [] }
						: { key: "k", name: null, collapsed: true, updatedAt: AT },
			);
		});
		expect(await api.workspaceProjectKeys([{ project: "a", node: "mac" }])).toEqual({ keys: [null] });
		await Promise.all([
			api.workspaceProjects(),
			api.patchWorkspaceProject(REPO_A, { collapsed: true }),
			api.deleteWorkspaceProject("local:a@node:mac"),
		]);
		expect(requests).toEqual([
			{ url: "/pika/api/v1/workspace/project-keys", method: "POST", body: '{"items":[{"project":"a","node":"mac"}]}' },
			{ url: "/pika/api/v1/workspace/projects", method: "GET" },
			{ url: "/pika/api/v1/workspace/projects/repo%3Ahttps%3A%2F%2Fgithub.com%2Fme%2Fa", method: "PATCH", body: '{"collapsed":true}' },
			{ url: "/pika/api/v1/workspace/projects/local%3Aa%40node%3Amac", method: "DELETE" },
		]);
	});
});
