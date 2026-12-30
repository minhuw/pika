import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceProjectRow } from "../src/lib/api";
import { IndexedDbKeyStore, type PinnedNode } from "../src/nodes/identity";
import { WorkspaceProjects } from "../src/nodes/workspace-projects";
import { createDeferred as deferred } from "./support/workspace";

interface FakeOpenRequest {
	result: FakeDb | undefined;
	error: Error | null;
	onupgradeneeded: (() => void) | null;
	onsuccess: (() => void) | null;
	onerror: (() => void) | null;
	onblocked: (() => void) | null;
}

interface FakeDb {
	objectStoreNames: { contains: (name: string) => boolean };
	createObjectStore: ReturnType<typeof vi.fn>;
	close: ReturnType<typeof vi.fn>;
	onclose: (() => void) | null;
	onversionchange: (() => void) | null;
	transaction: (
		name: string,
		mode: IDBTransactionMode,
	) => { objectStore: (storeName: string) => { getAll: () => IDBRequest<PinnedNode[]> } };
}

const makeFakeDb = (pins: PinnedNode[]): FakeDb => ({
	objectStoreNames: { contains: () => true },
	createObjectStore: vi.fn(),
	close: vi.fn(),
	onclose: null,
	onversionchange: null,
	transaction: () => ({
		objectStore: () => ({
			getAll: () => {
				const req = { result: pins, error: null, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
				queueMicrotask(() => req.onsuccess?.());
				return req as unknown as IDBRequest<PinnedNode[]>;
			},
		}),
	}),
});

const makeOpenRequest = (): FakeOpenRequest => ({
	result: undefined,
	error: null,
	onupgradeneeded: null,
	onsuccess: null,
	onerror: null,
	onblocked: null,
});
const stubIdb = (open: () => FakeOpenRequest) => Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: { open } });

describe("IndexedDbKeyStore.#open retry cache", () => {
	const originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
	afterEach(() => {
		if (originalIndexedDB) Object.defineProperty(globalThis, "indexedDB", originalIndexedDB);
		else Reflect.deleteProperty(globalThis, "indexedDB");
	});

	it("clears the cached promise when open fails via onerror so a subsequent call retries and succeeds", async () => {
		const pin: PinnedNode = { node: "node-1", fingerprint: "fp-1", publicKey: "pk-1", name: "Node 1", pinnedAt: 1 };
		const db = makeFakeDb([pin]);
		let opens = 0;
		stubIdb(() => {
			opens++;
			const req = makeOpenRequest();
			if (opens === 1) {
				req.error = new Error("transient open failure");
				queueMicrotask(() => req.onerror?.());
			} else {
				req.result = db;
				queueMicrotask(() => req.onsuccess?.());
			}
			return req;
		});
		const store = new IndexedDbKeyStore();
		await expect(store.pins()).rejects.toThrow("transient open failure");
		expect(opens).toBe(1);
		await expect(store.pins()).resolves.toEqual([pin]);
		expect(opens).toBe(2);
		await expect(store.pins()).resolves.toEqual([pin]);
		expect(opens).toBe(2);
	});

	it("clears the cached promise on onblocked and closes any late-arriving orphaned connection", async () => {
		const [orphanedDb, freshDb] = [makeFakeDb([]), makeFakeDb([])];
		let firstReq: FakeOpenRequest | undefined;
		let opens = 0;
		stubIdb(() => {
			opens++;
			const req = makeOpenRequest();
			if (opens === 1) {
				firstReq = req;
				queueMicrotask(() => req.onblocked?.());
			} else {
				req.result = freshDb;
				queueMicrotask(() => req.onsuccess?.());
			}
			return req;
		});
		const store = new IndexedDbKeyStore();
		await expect(store.pins()).rejects.toThrow(/blocked/);
		firstReq!.result = orphanedDb;
		firstReq!.onsuccess?.();
		expect(orphanedDb.close).toHaveBeenCalledTimes(1);
		await expect(store.pins()).resolves.toEqual([]);
		expect(opens).toBe(2);
	});

	it("clears the cached promise when indexedDB.open throws synchronously", async () => {
		const db = makeFakeDb([]);
		let opens = 0;
		stubIdb(() => {
			if (++opens === 1) throw new Error("storage temporarily unavailable");
			const req = makeOpenRequest();
			req.result = db;
			queueMicrotask(() => req.onsuccess?.());
			return req;
		});
		const store = new IndexedDbKeyStore();
		await expect(store.pins()).rejects.toThrow("storage temporarily unavailable");
		await expect(store.pins()).resolves.toEqual([]);
		expect(opens).toBe(2);
	});

	it("clears the cached promise on db.onclose and db.onversionchange so later calls reopen", async () => {
		const dbs = [makeFakeDb([]), makeFakeDb([]), makeFakeDb([])];
		let opens = 0;
		stubIdb(() => {
			const req = makeOpenRequest();
			req.result = dbs[opens++]!;
			queueMicrotask(() => req.onsuccess?.());
			return req;
		});
		const store = new IndexedDbKeyStore();
		await store.pins();
		expect(opens).toBe(1);
		dbs[0]!.onclose?.();
		await store.pins();
		expect(opens).toBe(2);
		dbs[1]!.onversionchange?.();
		expect(dbs[1]!.close).toHaveBeenCalledTimes(1);
		await store.pins();
		expect(opens).toBe(3);
	});
});

describe("loadHighlighter retry cache", () => {
	afterEach(() => {
		vi.doUnmock("../src/lib/highlight-languages");
		vi.resetModules();
	});

	it("clears the cached loader when the first import rejects so a subsequent call retries and succeeds", async () => {
		vi.resetModules();
		let attempts = 0;
		const highlightFn = vi.fn((code: string) => `<span class="tok">${code}</span>`);
		vi.doMock("../src/lib/highlight-languages", () => {
			if (++attempts === 1) throw new Error("chunk load failed");
			return {
				default: {
					getLanguage: (lang: string) => (lang === "typescript" ? {} : undefined),
					highlight: (code: string) => ({ value: highlightFn(code) }),
				},
			};
		});
		const { loadHighlighter } = await import("../src/lib/highlight");
		const firstError = await loadHighlighter().catch((error: unknown) => error);
		expect(firstError).toBeInstanceOf(Error);
		// What the owner is told, then what the import said, which vitest wraps once more.
		expect(firstError).toMatchObject({ name: "LateError", cause: { cause: { message: "chunk load failed" } } });
		expect(attempts).toBe(1);

		const secondPromise = loadHighlighter();
		const highlighter = await secondPromise;
		expect(attempts).toBe(2);
		expect(highlighter("const x = 1", "typescript")).toBe('<span class="tok">const x = 1</span>');
		expect(highlighter("const x = 1", "unknown-lang")).toBeNull();
		expect(loadHighlighter()).toBe(secondPromise);
		expect(attempts).toBe(2);
	});
});

describe("WorkspaceProjects.#change optimistic rollback race", () => {
	const key = "repo:https://example.invalid/org/app";
	const initial: WorkspaceProjectRow = { key, name: "Initial", collapsed: false, updatedAt: "2026-11-12T00:00:00Z" };
	const committedB: WorkspaceProjectRow = { key, name: "Second", collapsed: false, updatedAt: "2026-11-12T02:00:00Z" };
	const loadStore = async (
		patch: () => Promise<WorkspaceProjectRow>,
		remove: () => Promise<{ deleted: boolean }> = async () => ({ deleted: true }),
	) => {
		const store = new WorkspaceProjects({ list: async () => ({ projects: [initial] }), patch, remove });
		await store.load();
		return store;
	};

	it("does not roll back over a newer in-flight optimistic change when an earlier request fails", async () => {
		const [reqA, reqB] = [deferred<WorkspaceProjectRow>(), deferred<WorkspaceProjectRow>()];
		let patchCount = 0;
		const store = await loadStore(() => (++patchCount === 1 ? reqA.promise : reqB.promise));
		const listener = vi.fn();
		store.subscribe(listener);

		const callA = store.rename(key, "First");
		expect(store.row(key)?.name).toBe("First");
		const callB = store.rename(key, "Second");
		expect(store.row(key)?.name).toBe("Second");
		const beforeFail = listener.mock.calls.length;

		reqA.reject(new Error("request A failed"));
		await expect(callA).rejects.toThrow("request A failed");
		expect(store.row(key)?.name).toBe("Second");
		expect(listener).toHaveBeenCalledTimes(beforeFail);

		reqB.resolve(committedB);
		await callB;
		expect(store.row(key)).toEqual(committedB);
	});

	it("does not roll back over a newer already-committed change when an earlier request fails", async () => {
		const [reqA, reqB] = [deferred<WorkspaceProjectRow>(), deferred<WorkspaceProjectRow>()];
		let patchCount = 0;
		const store = await loadStore(() => (++patchCount === 1 ? reqA.promise : reqB.promise));
		const callA = store.rename(key, "First");
		const callB = store.rename(key, "Second");
		reqB.resolve(committedB);
		await callB;
		expect(store.row(key)).toEqual(committedB);

		const listener = vi.fn();
		store.subscribe(listener);
		reqA.reject(new Error("stale A failed"));
		await expect(callA).rejects.toThrow("stale A failed");
		expect(store.row(key)).toEqual(committedB);
		expect(listener).not.toHaveBeenCalled();
	});

	it("rolls back a standalone failed patch to the previous row (or deletes if none existed) and notifies listeners", async () => {
		const store = await loadStore(async () => {
			throw new Error("server rejected");
		});
		const listener = vi.fn();
		store.subscribe(listener);

		await expect(store.rename(key, "Broken")).rejects.toThrow("server rejected");
		expect(store.row(key)).toEqual(initial);
		expect(listener).toHaveBeenCalledTimes(2);

		listener.mockClear();
		const newKey = "local:fresh@node:mac";
		await expect(store.setCollapsed(newKey, true)).rejects.toThrow("server rejected");
		expect(store.row(newKey)).toBeUndefined();
		expect(listener).toHaveBeenCalledTimes(2);
	});

	it("rolls back a standalone failed remove, but does not overwrite a newer change or newer remove", async () => {
		const [remA, patchB, remC] = [deferred<{ deleted: boolean }>(), deferred<WorkspaceProjectRow>(), deferred<{ deleted: boolean }>()];
		let removes = 0;
		const store = await loadStore(
			() => patchB.promise,
			() => (++removes === 1 ? remA.promise : remC.promise),
		);

		const failingOnly = await loadStore(
			async () => initial,
			async () => {
				throw new Error("remove failed");
			},
		);
		const standaloneListener = vi.fn();
		failingOnly.subscribe(standaloneListener);
		await expect(failingOnly.rename(key, null)).rejects.toThrow("remove failed");
		expect(failingOnly.row(key)).toEqual(initial);
		expect(standaloneListener).toHaveBeenCalledTimes(2);

		const callA = store.rename(key, null);
		expect(store.row(key)).toBeUndefined();
		const callB = store.rename(key, "Reborn");
		expect(store.row(key)?.name).toBe("Reborn");
		const callC = store.rename(key, null);
		expect(store.row(key)).toBeUndefined();

		const listener = vi.fn();
		store.subscribe(listener);
		remA.reject(new Error("stale remove A failed"));
		await expect(callA).rejects.toThrow("stale remove A failed");
		expect(store.row(key)).toBeUndefined();
		expect(listener).not.toHaveBeenCalled();

		patchB.resolve({ key, name: "Reborn", collapsed: false, updatedAt: "2026-11-12T03:00:00Z" });
		await callB;
		expect(store.row(key)).toBeUndefined();
		remC.resolve({ deleted: true });
		await callC;
		expect(store.row(key)).toBeUndefined();
	});
});
