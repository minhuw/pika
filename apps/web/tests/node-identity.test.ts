import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { exportIdentity, generateIdentity, type Identity } from "../src/nodes/contract";
import { clientIdentity, IndexedDbKeyStore } from "../src/nodes/identity";
import { nodeCrypto } from "./support/fakeNode";

interface FakeIdbOptions {
	/** Simulate WebKit refusing structured-clone of `CryptoKey` objects in IndexedDB. */
	rejectCryptoKeyClone?: boolean;
	/** Optional initial raw record under `"client"` in the `"identity"` object store. */
	initialRecord?: unknown;
	/** Optional hook called on `add` to simulate another tab winning a concurrent write. */
	onAdd?: (value: unknown, key: unknown, records: Map<unknown, unknown>) => Error | undefined;
}

function containsCryptoKey(value: unknown): boolean {
	if (!value || typeof value !== "object") return false;
	if ("algorithm" in value && "extractable" in value && "type" in value && "usages" in value) return true;
	if (Array.isArray(value)) return value.some(containsCryptoKey);
	return Object.values(value).some(containsCryptoKey);
}

function makeFakeIndexedDb(options: FakeIdbOptions = {}) {
	const records = new Map<unknown, unknown>();
	if (options.initialRecord !== undefined) records.set("client", options.initialRecord);

	const makeReq = <T>(run: () => T) => {
		const req: Record<string, unknown> = { result: undefined, error: null, onsuccess: null, onerror: null };
		queueMicrotask(() => {
			try {
				req.result = run();
				(req.onsuccess as (() => void) | null)?.();
			} catch (error) {
				req.error = error;
				(req.onerror as (() => void) | null)?.();
			}
		});
		return req;
	};

	const db = {
		objectStoreNames: { contains: () => true },
		createObjectStore: vi.fn(),
		close: vi.fn(),
		onclose: null as (() => void) | null,
		onversionchange: null as (() => void) | null,
		transaction: () => ({
			objectStore: () => ({
				get: (key: unknown) => makeReq(() => records.get(key)),
				add: (value: unknown, key: unknown) => {
					if (options.rejectCryptoKeyClone && containsCryptoKey(value)) {
						throw new DOMException("The object can not be cloned.", "DataCloneError");
					}
					return makeReq(() => {
						const hookError = options.onAdd?.(value, key, records);
						if (hookError) throw hookError;
						if (records.has(key)) throw new DOMException("Key already exists", "ConstraintError");
						records.set(key, value);
						return key;
					});
				},
			}),
		}),
	};

	const open = vi.fn(() => {
		const req: Record<string, unknown> = {
			result: db,
			error: null,
			onupgradeneeded: null,
			onsuccess: null,
			onerror: null,
			onblocked: null,
		};
		queueMicrotask(() => {
			(req.onsuccess as (() => void) | null)?.();
		});
		return req;
	});

	return { indexedDB: { open }, records };
}

describe("clientIdentity IndexedDB WebKit fallback", () => {
	const originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");

	beforeAll(() => {
		vi.stubGlobal("crypto", nodeCrypto);
	});

	afterEach(() => {
		if (originalIndexedDB) Object.defineProperty(globalThis, "indexedDB", originalIndexedDB);
		else Reflect.deleteProperty(globalThis, "indexedDB");
	});

	it("falls back to portable JWK storage on DataCloneError, keeps privateKey non-extractable, and reloads the same identity", async () => {
		const fake = makeFakeIndexedDb({ rejectCryptoKeyClone: true });
		Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: fake.indexedDB });

		const firstStore = new IndexedDbKeyStore("pika-webkit-test");
		const first = await clientIdentity(firstStore);
		expect(first.privateKey.extractable).toBe(false);
		expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/);
		expect(fake.records.get("client")).toMatchObject({ version: 1, publicKey: expect.any(String), privateKey: expect.any(Object) });

		const secondStore = new IndexedDbKeyStore("pika-webkit-test");
		const reloaded = await clientIdentity(secondStore);
		expect(reloaded.privateKey.extractable).toBe(false);
		expect(reloaded.fingerprint).toBe(first.fingerprint);
		expect(reloaded.spki).toEqual(first.spki);
	});

	it("preserves native non-extractable CryptoKey storage when structured clone succeeds (Chromium/Firefox/Safari)", async () => {
		const fake = makeFakeIndexedDb({ rejectCryptoKeyClone: false });
		Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: fake.indexedDB });

		const store = new IndexedDbKeyStore("pika-native-test");
		const first = await clientIdentity(store);
		expect(first.privateKey.extractable).toBe(false);
		const stored = fake.records.get("client") as Identity;
		expect(stored.privateKey).toBe(first.privateKey);
		expect(stored.publicKey).toBe(first.publicKey);

		const reloaded = await clientIdentity(new IndexedDbKeyStore("pika-native-test"));
		expect(reloaded.fingerprint).toBe(first.fingerprint);
		expect(reloaded.privateKey.extractable).toBe(false);
	});

	it("adopts the winning tab's portable key when two WebKit tabs race to save", async () => {
		const winner = await generateIdentity({ extractable: true });
		const winnerStored = await exportIdentity(winner);
		const fake = makeFakeIndexedDb({
			rejectCryptoKeyClone: true,
			onAdd: (_value, key, records) => {
				records.set(key, winnerStored);
				return new DOMException("Key already exists", "ConstraintError");
			},
		});
		Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: fake.indexedDB });

		const resolved = await clientIdentity(new IndexedDbKeyStore("pika-webkit-race"));
		expect(resolved.fingerprint).toBe(winner.fingerprint);
		expect(resolved.privateKey.extractable).toBe(false);
	});

	it("does not fall back to portable storage on non-DataCloneError failures", async () => {
		const fake = makeFakeIndexedDb({
			rejectCryptoKeyClone: false,
			onAdd: () => new DOMException("Quota exceeded", "QuotaExceededError"),
		});
		Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: fake.indexedDB });

		await expect(clientIdentity(new IndexedDbKeyStore("pika-quota-test"))).rejects.toThrow(/Quota exceeded/);
	});
});
