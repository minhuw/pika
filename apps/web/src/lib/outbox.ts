/**
 * Shared `@pika/outbox` factory for all non-document addresses (messages, answers, repository files, bots).
 * Uses real IndexedDB (`createOutbox`, DB `pika-outbox:<scope>`) in browsers and FakeBrowser; falls back to a
 * `localStorage`-backed `Device` only when `indexedDB` is unavailable (e.g. jsdom tests).
 *
 * RULE FOR NEW FIELDS:
 * All user-typed text (documents, fields, titles, comments, messages, answers, bot identity files, and unsaved
 * repository file buffers) MUST share `@pika/outbox` via `useField` / `OpenField` / `outboxForScope`.
 * Never create a separate IndexedDB database or ad-hoc `localStorage` draft store for user text.
 */
import {
	casAllows,
	createOutbox,
	type Device,
	type HolderRow,
	holderRowId,
	isHolderRow,
	isRemovedRow,
	isValidEntry,
	type LockHandle,
	Outbox,
	type OutboxOptions,
	PageEndMirror,
	type RawRow,
	type RemovedRow,
	takeDeadHolder,
} from "@pika/outbox";

const ROW_PREFIX = "pika-outbox-row:";

function storageOf(): Storage | undefined {
	try {
		return typeof window !== "undefined" ? window.localStorage : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Fallback `Device` when `indexedDB` is absent (jsdom unit tests). Stores rows directly in
 * `localStorage` under `pika-outbox-row:<scope>:[address,id]` with full CAS, claim, and `storage` sync.
 */
function createLocalStorageDevice(scope: string): Device {
	const prefix = `${ROW_PREFIX}${scope}:`;
	const mirror = new PageEndMirror(scope);
	const heldLocks = new Map<string, { address: string; holderId: string }>();
	const followers = new Set<(addresses: readonly string[]) => void>();
	const wipeFollowers = new Set<(addresses: readonly string[], token?: string) => void>();

	const rowKey = (address: string, id: string) => `${prefix}${JSON.stringify([address, id])}`;
	const parseRowKey = (key: string): { address: string; id: string } | undefined => {
		if (!key.startsWith(prefix)) return undefined;
		try {
			const parsed = JSON.parse(key.slice(prefix.length)) as unknown;
			if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
				return { address: parsed[0], id: parsed[1] };
			}
		} catch {
			return undefined;
		}
		return undefined;
	};
	const readRows = (address?: string): { rows: RawRow[]; corrupt: [] } => {
		const storage = storageOf();
		const rows: RawRow[] = [];
		if (!storage) return { rows, corrupt: [] };
		for (let i = 0; i < storage.length; i++) {
			const k = storage.key(i);
			if (!k) continue;
			const meta = parseRowKey(k);
			if (!meta || (address !== undefined && meta.address !== address)) continue;
			try {
				const raw = storage.getItem(k);
				if (raw !== null) rows.push(JSON.parse(raw) as RawRow);
			} catch {
				// Ignore unreadable test keys.
			}
		}
		return { rows, corrupt: [] };
	};
	const getRow = (address: string, id: string): RawRow | undefined => {
		const storage = storageOf();
		if (!storage) return undefined;
		try {
			const raw = storage.getItem(rowKey(address, id));
			return raw === null ? undefined : (JSON.parse(raw) as RawRow);
		} catch {
			return undefined;
		}
	};
	const putRow = (address: string, id: string, row: RawRow): void => {
		const storage = storageOf();
		if (!storage) throw new DOMException("No storage", "QuotaExceededError");
		storage.setItem(rowKey(address, id), JSON.stringify(row));
	};
	const delRow = (address: string, id: string): void => {
		const storage = storageOf();
		if (!storage) return;
		storage.removeItem(rowKey(address, id));
	};
	const notify = (address: string) => {
		for (const fn of [...followers]) fn([address]);
	};
	const onStorage = (event: StorageEvent) => {
		if (event.key === null) return;
		const row = parseRowKey(event.key);
		if (row) return notify(row.address);
		const copy = mirror.parseKey(event.key);
		if (copy) notify(copy.address);
	};
	if (typeof window !== "undefined") window.addEventListener("storage", onStorage);

	return {
		scope,
		acquireLock: async (address, holderId) => {
			const key = `${address}\0${holderId}`;
			const slot = { address, holderId };
			heldLocks.set(key, slot);
			let released = false;
			return {
				release: () => {
					if (released) return;
					released = true;
					if (heldLocks.get(key) === slot) heldLocks.delete(key);
				},
				isHeld: async () => !released && heldLocks.get(key) === slot,
			} satisfies LockHandle;
		},
		heldHolders: async (address) => {
			const held = new Set<string>();
			for (const slot of heldLocks.values()) if (slot.address === address) held.add(slot.holderId);
			return held;
		},
		openHolder: async (address, holderId, openOptions = {}) => {
			if (openOptions.checkPlace && !mirror.isAlive(address, holderId)) {
				return { rows: [], corrupt: [], copies: [], holderGone: true };
			}
			const rowId = holderRowId(holderId);
			putRow(address, rowId, {
				v: 1,
				address,
				id: rowId,
				kind: "holder",
				holderId,
				at: Date.now(),
			} satisfies HolderRow as unknown as RawRow);
			const { rows } = readRows(address);
			const copies = mirror.readAddress(address);
			const canPrune = openOptions.canPruneRemoved ? openOptions.canPruneRemoved() : true;
			const hasOther = rows.some((r) => isHolderRow(r) && r.holderId !== holderId) || copies.some((c) => c.holderId !== holderId);
			if (canPrune && !hasOther) {
				for (const r of rows) {
					if (isRemovedRow(r)) delRow(address, r.id);
				}
			}
			const after = readRows(address);
			return { rows: after.rows, corrupt: [], copies, overHolders: mirror.overHolders(address) };
		},
		closeHolder: async (address, holderId) => {
			const { rows } = readRows(address);
			if (!rows.some((r) => isValidEntry(r) && r.holder === holderId)) {
				delRow(address, holderRowId(holderId));
				const copy = mirror.readOne(address, holderId);
				if (!copy || copy.ops.length === 0) mirror.deleteKey(address, holderId);
			}
		},
		readAddress: async (address) => {
			const { rows, corrupt } = readRows(address);
			return { rows, corrupt, copies: mirror.readAddress(address), overHolders: mirror.overHolders(address) };
		},
		listAll: async () => {
			const { rows, corrupt } = readRows();
			return { rows, corrupt, copies: mirror.readAll() };
		},
		casWrite: async (address, holderId, ops, writeOptions = {}) => {
			if ((writeOptions.checkPlace && !mirror.isAlive(address, holderId)) || writeOptions.isEnded?.()) {
				return { ok: false, holderGone: true };
			}
			if (!writeOptions.ensureRow && !isHolderRow(getRow(address, holderRowId(holderId)))) {
				return { ok: false, holderGone: true };
			}
			const toApply: (typeof ops)[number][] = [];
			for (const op of ops) {
				const cur = getRow(address, op.id);
				const verdict = op.checkCas
					? casAllows(cur, op)
					: cur === undefined
						? "apply"
						: (isValidEntry(cur) || isRemovedRow(cur)) && cur.lastBy === holderId
							? cur.rev === op.rev
								? "already_stored"
								: op.rev > cur.rev
									? "apply"
									: "stale_own"
							: casAllows(cur, op);
				if (verdict === "conflict") return { ok: false, entryConflict: true, conflictedId: op.id };
				if (verdict === "apply") toApply.push(op);
			}
			const now = Date.now();
			writeOptions.onTxStarted?.();
			if (writeOptions.ensureRow) {
				putRow(address, holderRowId(holderId), {
					v: 1,
					address,
					id: holderRowId(holderId),
					kind: "holder",
					holderId,
					at: now,
				} satisfies HolderRow as unknown as RawRow);
			}
			for (const op of toApply) {
				if (op.entry) {
					putRow(address, op.id, op.entry as unknown as RawRow);
				} else {
					putRow(address, op.id, {
						v: 1,
						address,
						id: op.id,
						rev: op.rev,
						lastBy: holderId,
						removed: true,
						at: now,
					} satisfies RemovedRow as unknown as RawRow);
				}
			}
			for (const oldId of writeOptions.deleteHolderRows ?? []) delRow(address, holderRowId(oldId));
			writeOptions.onCommitted?.();
			notify(address);
			return { ok: true };
		},
		claimDeadHolder: async (address, newHolderId, oldHolderId, clock, claimOptions = {}) => {
			if (claimOptions.checkPlace && !mirror.isAlive(address, newHolderId)) {
				return { ok: false, holderGone: true };
			}
			if (heldLocks.has(`${address}\0${oldHolderId}`)) return { ok: false };
			mirror.markOver(address, oldHolderId);
			const copy = mirror.readOne(address, oldHolderId);
			const { rows } = readRows(address);
			const taken = takeDeadHolder({ address, rows, ...(copy && { copy }), oldHolderId, newHolderId, clock, now: Date.now() });
			for (const row of taken.puts) {
				if (typeof row.id === "string") putRow(address, row.id, row);
			}
			if (taken.deletedHolderRowId) delRow(address, taken.deletedHolderRowId);
			if (claimOptions.ensureRow && taken.puts.length > 0) {
				putRow(address, holderRowId(newHolderId), {
					v: 1,
					address,
					id: holderRowId(newHolderId),
					kind: "holder",
					holderId: newHolderId,
					at: Date.now(),
				} satisfies HolderRow as unknown as RawRow);
			}
			mirror.cleanUpClaimed(address, oldHolderId);
			notify(address);
			return {
				ok: true,
				claimed: taken.claimed,
				rows: taken.rows,
				...(claimOptions.ensureRow && taken.puts.length > 0 && { rowWritten: true }),
			};
		},
		removeAllAddress: async (address, removerId, clock) => {
			const targetHolders = new Set(mirror.holderIdsFor(address));
			for (const hid of targetHolders) mirror.markOver(address, hid);
			const { rows } = readRows(address);
			for (const row of rows) {
				if (isHolderRow(row)) {
					targetHolders.add(row.holderId);
					delRow(address, row.id);
				} else if (isValidEntry(row)) {
					putRow(address, row.id, {
						v: 1,
						address,
						id: row.id,
						rev: clock.next(),
						lastBy: removerId,
						removed: true,
						at: Date.now(),
					} satisfies RemovedRow as unknown as RawRow);
				}
			}
			mirror.deleteAllAddress(address, targetHolders);
			mirror.markWiped(address, removerId);
			for (const fn of [...wipeFollowers]) fn([address], removerId);
			notify(address);
		},
		initCopyKey: (address, holderId) => mirror.initKey(address, holderId),
		hasCopyKey: (address, holderId) => mirror.isAlive(address, holderId),
		isMarkedOver: (address, holderId) => mirror.isMarkedOver(address, holderId),
		saveCopy: (address, holderId, ops, opts) => mirror.save(address, holderId, ops, opts),
		clearCopy: (address, holderId) => mirror.clear(address, holderId),
		deleteCopyKey: (address, holderId) => mirror.deleteKey(address, holderId),
		finishClaimCopy: (address, oldHolderId) => mirror.cleanUpClaimed(address, oldHolderId),
		follow: (fn) => {
			followers.add(fn);
			return () => void followers.delete(fn);
		},
		followWiped: (fn) => {
			wipeFollowers.add(fn);
			return () => void wipeFollowers.delete(fn);
		},
		wipeToken: (address) => mirror.wipeToken(address),
		announce: (address) => notify(address),
		dispose: () => {
			if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
			followers.clear();
			wipeFollowers.clear();
		},
	};
}

const byScope = new Map<string, Outbox>();

/** Shared `Outbox` for a server/account scope (IndexedDB in browsers/FakeBrowser, localStorage fallback in jsdom). */
export function outboxForScope(scope: string, options: OutboxOptions = {}): Outbox {
	if (typeof indexedDB !== "undefined") {
		let box = byScope.get(scope);
		if (!box) {
			box = createOutbox(scope, options);
			byScope.set(scope, box);
		}
		return box;
	}
	return new Outbox(createLocalStorageDevice(scope), { openThrottleMs: 0, ...options });
}
