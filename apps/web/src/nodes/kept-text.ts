/**
 * Text of files that is not on their node yet, kept on this device: a reload, a closed tab, or a page left while the
 * node is away must not lose it. Every open tab has a record of its own, under an id of its own, so that two windows on
 * one file never touch each other's. A record goes only when its text was written, or when the owner gave it up.
 *
 * Shares the `@pika/outbox` IndexedDB store (`pika-outbox:<scope>`), synchronous page-end mirror, and Web Locks
 * (`decisions.md` #13), while keeping the file-buffer lifecycle separate.
 */
import { type Device, type Entry, isValidEntry, type MirrorOp, type Outbox, RevisionClock } from "@pika/outbox";
import { outboxForScope } from "../lib/outbox";

export interface KeptText {
	id: string;
	node: string;
	/** For the owner, also when the node is not listed any more. */
	nodeName?: string;
	path: string;
	/** The file behind a symbolic link; the path itself without one. */
	realPath: string;
	/** What the owner has, and what the file had when they began. Both without the byte order mark. */
	text: string;
	base: string;
	hasLeadingBom: boolean;
	baseHasLeadingBom: boolean;
	/** Of the file as `base` was read from it. */
	hash?: string;
	baseStat?: { mtimeMs: number; ctimeMs?: number };
	/** What was sent to the node, with no answer yet: the file may have had it. Stored before it is sent. */
	sent?: { text: string; hasLeadingBom: boolean };
	branch?: string | null;
	at: number;
}

/** Where records are. `now` is for the moment in which the page goes and nothing that waits can finish. */
export interface KeptStorage {
	all(): Promise<KeptText[]>;
	put(record: KeptText): Promise<void>;
	remove(id: string): Promise<void>;
	/** False when it could not be stored. `null` says that the record is not needed any more. */
	now(id: string, record: KeptText | null): boolean;
}

/** Tells which records have an open tab, in this window or another. */
export interface KeptLocks {
	/** Undefined when somebody else has it. */
	take(id: string): Promise<(() => void) | undefined>;
	taken(): Promise<ReadonlySet<string>>;
}

/** Two writes of one record are at least this far apart. The first is made at once. */
const GAP_MS = 200;
const AGAIN_MS = 5_000;
/** A storage that does not answer must not hold up the write to the file. */
const FLUSH_MS = 1_000;
/** While another window has text of its own, this looks whether the window is still there. */
const LOOK_MS = 4_000;

interface Live {
	/** What has to be stored: a record, or null when there is nothing to keep. */
	wanted: KeptText | null;
	/** What is stored, as far as this window knows. */
	stored: KeptText | null;
	/** The write of the record that runs now. */
	running?: Promise<void>;
	timer?: ReturnType<typeof setTimeout>;
	lock: Promise<(() => void) | undefined>;
	/** The tab is closed: the record is for whoever opens the file next. */
	left: boolean;
	tell: (error: string | undefined) => void;
}

export interface KeptSnapshot {
	/** Records that no open tab has, oldest first. */
	left: readonly KeptText[];
	/** Records of tabs of this window. */
	open: readonly KeptText[];
	/** The first look at the storage is done. */
	ready: boolean;
	/** Why the storage cannot be read. */
	error?: string;
}

const messageOf = (error: unknown): string =>
	error instanceof Error
		? error.name === "QuotaExceededError"
			? "the browser's storage is full"
			: error.message || error.name
		: String(error);

export class KeptTexts {
	readonly #storage: KeptStorage;
	readonly #locks: KeptLocks;
	readonly #live = new Map<string, Live>();
	#snapshot: KeptSnapshot = { left: [], open: [], ready: false };
	readonly #listeners = new Set<() => void>();
	/** The page goes: whatever is written now has to be stored before the function returns. */
	#leaving = false;
	#look: ReturnType<typeof setTimeout> | undefined;
	#looking: Promise<void> | undefined;
	#lookAgain = false;
	#disposed = false;

	constructor(storage: KeptStorage, locks: KeptLocks) {
		this.#storage = storage;
		this.#locks = locks;
		if (typeof window !== "undefined") {
			// Before the editors' own listeners, which write a composition in this moment.
			window.addEventListener("pagehide", this.#onLeave, true);
			window.addEventListener("pageshow", this.#onReturn);
			document.addEventListener("visibilitychange", this.#onVisible);
		}
		void this.look();
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => void this.#listeners.delete(listener);
	};
	getSnapshot = (): KeptSnapshot => this.#snapshot;

	/** A record for a new tab. `tell` hears why its text cannot be kept, and undefined when it is. */
	begin(tell: Live["tell"]): string {
		const id = crypto.randomUUID();
		this.#live.set(id, { wanted: null, stored: null, left: false, lock: this.#locks.take(id), tell });
		return id;
	}

	/** Takes over a record that nobody has, for a tab on its file. Undefined when another window was faster. */
	async claim(node: string, path: string, realPath: string, tell: Live["tell"]): Promise<KeptText | undefined> {
		for (const { id } of this.leftOn(node, path, realPath)) {
			const lock = await this.#locks.take(id);
			if (!lock) continue;
			// What this window saw may be old: another one can have saved or dropped it since.
			const all = await this.#storage.all().catch((error) => {
				lock();
				throw error;
			});
			const record = this.#disposed ? undefined : all.find((each) => each.id === id);
			if (!record || this.#live.has(id)) {
				lock();
				continue;
			}
			this.#live.set(id, { wanted: record, stored: record, left: false, lock: Promise.resolve(lock), tell });
			this.#publish(this.getSnapshot().left.filter((each) => each.id !== id));
			return record;
		}
		return undefined;
	}

	hasLeft(node: string, path: string, realPath: string): boolean {
		return this.leftOn(node, path, realPath).length > 0;
	}

	/** The text of an open tab as it is now; null when all of it is in the file. False when the tab is closed already. */
	update(id: string, record: KeptText | null): boolean {
		const live = this.#live.get(id);
		if (!live || live.left) {
			// Its last words were written after all.
			if (record === null) void this.#drop(id, live);
			return false;
		}
		const listed = (live.wanted === null) !== (record === null);
		live.wanted = record;
		if (this.#leaving) this.#storeNow(id, live);
		if (record === null) {
			// Written text must not come back, so this does not wait for the gap between two writes.
			clearTimeout(live.timer);
			live.timer = undefined;
		}
		void this.#store(id, live);
		if (listed) this.#publish();
		return true;
	}

	/** Waits until the record is stored as it is now, but not for a storage that fails or does not answer. */
	async flush(id: string): Promise<void> {
		const live = this.#live.get(id);
		// While the page goes, `update` has stored it already.
		if (!live || this.#leaving) return;
		const store = async () => {
			await live.running;
			if (live.wanted === live.stored) return;
			clearTimeout(live.timer);
			live.timer = undefined;
			await this.#store(id, live);
		};
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			store(),
			new Promise<void>(
				(resolve) =>
					(timer = setTimeout(() => {
						live.tell("the browser's storage does not answer");
						resolve();
					}, FLUSH_MS)),
			),
		]);
		clearTimeout(timer);
	}

	async #drop(id: string, live: Live | undefined): Promise<void> {
		if (live) {
			live.wanted = null;
			return this.#store(id, live);
		}
		// Unless another window has taken it over: that one asks the disk itself.
		const lock = await this.#locks.take(id);
		if (!lock) return;
		try {
			await this.#storage.remove(id);
		} catch (error) {
			console.warn("pika: text that is saved could not be removed from this browser", error);
		} finally {
			lock();
		}
		if (!this.#disposed) void this.look();
	}

	/** The tab is closed. Text that is still wanted stays for the next one that opens the file. */
	leave(id: string): void {
		const live = this.#live.get(id);
		if (!live || live.left) return;
		live.left = true;
		clearTimeout(live.timer);
		live.timer = undefined;
		void this.#store(id, live);
	}

	/** The owner gives a record up that no tab has. */
	async discard(id: string): Promise<void> {
		const lock = await this.#locks.take(id);
		if (!lock) return void this.look();
		try {
			await this.#storage.remove(id);
			this.#publish(this.getSnapshot().left.filter((each) => each.id !== id));
		} finally {
			lock();
		}
	}

	/** Finds the records that nobody has. */
	look(): Promise<void> {
		if (this.#looking) {
			this.#lookAgain = true;
			return this.#looking;
		}
		this.#looking = this.#find().finally(() => {
			this.#looking = undefined;
			if (this.#lookAgain && !this.#disposed) {
				this.#lookAgain = false;
				void this.look();
			}
		});
		return this.#looking;
	}

	dispose(): void {
		this.#onLeave();
		this.#disposed = true;
		clearTimeout(this.#look);
		if (typeof window !== "undefined") {
			window.removeEventListener("pagehide", this.#onLeave, true);
			window.removeEventListener("pageshow", this.#onReturn);
			document.removeEventListener("visibilitychange", this.#onVisible);
		}
		for (const id of [...this.#live.keys()]) this.leave(id);
	}

	/** Records of a file that no open tab has. */
	leftOn(node: string, path: string, realPath: string): KeptText[] {
		return this.getSnapshot().left.filter((each) => each.node === node && (each.path === path || each.realPath === realPath));
	}

	async #find(): Promise<void> {
		clearTimeout(this.#look);
		try {
			// First the locks: a tab that opens in between is not taken for one that is gone.
			const taken = await this.#locks.taken();
			const all = await this.#storage.all();
			if (this.#disposed) return;
			this.#publish(
				all.filter(({ id }) => !taken.has(id) && !this.#live.has(id)).sort((a, b) => a.at - b.at),
				true,
			);
			if (all.some(({ id }) => taken.has(id) && !this.#live.has(id))) this.#look = setTimeout(() => void this.look(), LOOK_MS);
		} catch (error) {
			if (!this.#disposed) this.#set({ ...this.getSnapshot(), ready: true, error: messageOf(error) });
		}
	}

	#publish(left = this.getSnapshot().left, ready = this.getSnapshot().ready): void {
		const open = [...this.#live.values()].flatMap(({ wanted, left: gone }) => (wanted && !gone ? [wanted] : []));
		this.#set({ left, open, ready });
	}

	#set(snapshot: KeptSnapshot): void {
		this.#snapshot = snapshot;
		for (const listener of [...this.#listeners]) listener();
	}

	/** One write after another for each record, always of the newest text. */
	#store(id: string, live: Live): Promise<void> {
		if (live.running) return live.running;
		if (live.timer !== undefined) return Promise.resolve();
		live.running = this.#write(id, live);
		return live.running;
	}

	async #write(id: string, live: Live): Promise<void> {
		let failed = false;
		try {
			// Before the record is there, so that no other window takes it for one that was left behind.
			await live.lock;
			while (live.wanted !== live.stored) {
				const { wanted } = live;
				if (wanted) await this.#storage.put(wanted);
				else await this.#storage.remove(id);
				live.stored = wanted;
				// The timer goes on with what was typed meanwhile.
				if (!live.left && live.wanted !== null && live.wanted !== wanted) break;
			}
			live.tell(undefined);
		} catch (error) {
			failed = true;
			console.warn("pika: unsaved text could not be kept in this browser", error);
			live.tell(messageOf(error));
		}
		live.running = undefined;
		if (live.left && !failed) {
			(await live.lock)?.();
			// It may have been written, and given up, while the lock was awaited.
			if (live.wanted !== live.stored) return this.#store(id, live);
			if (this.#live.get(id) === live) this.#live.delete(id);
			if (!this.#disposed) void this.look();
			return;
		}
		if (live.wanted === live.stored) return;
		live.timer = setTimeout(
			() => {
				live.timer = undefined;
				void this.#store(id, live);
			},
			failed ? AGAIN_MS : GAP_MS,
		);
	}

	#storeNow(id: string, live: Live): void {
		if (live.wanted !== live.stored) this.#storage.now(id, live.wanted);
	}

	#onLeave = (): void => {
		this.#leaving = true;
		for (const [id, live] of this.#live) this.#storeNow(id, live);
	};
	#onReturn = (): void => {
		this.#leaving = false;
	};
	#onVisible = (): void => {
		if (document.visibilityState === "visible") void this.look();
	};
}

// --- Storage -------------------------------------------------------------------------------------------------------

export function createMemoryKeptStorage(): KeptStorage & { records: Map<string, KeptText> } {
	const records = new Map<string, KeptText>();
	return {
		records,
		all: async () => [...records.values()],
		put: async (record) => void records.set(record.id, record),
		remove: async (id) => void records.delete(id),
		now(id, record) {
			if (record) records.set(id, record);
			else records.delete(id);
			return true;
		},
	};
}

const KEPT_PREFIX = "kept-file:";
const keptAddress = (id: string): string => `${KEPT_PREFIX}${id}`;

function isKeptRecord(value: unknown): value is KeptText {
	if (!value || typeof value !== "object") return false;
	const rec = value as Partial<KeptText>;
	return typeof rec.id === "string" && typeof rec.node === "string" && typeof rec.path === "string" && typeof rec.text === "string";
}

function makeKeptEntry(record: KeptText, rev: number): Entry<KeptText> {
	return {
		v: 1,
		id: record.id,
		address: keptAddress(record.id),
		kind: "kept-file",
		state: "open",
		holder: record.id,
		lastBy: record.id,
		rev,
		seq: 1,
		words: record.text,
		data: record,
		at: record.at,
	};
}

/**
 * Stores unsaved repository file buffers inside the shared `@pika/outbox` IndexedDB store (`pika-outbox:<scope>`)
 * and its synchronous `PageEndMirror` (`decisions.md` #13).
 */
export function createBrowserKeptStorage(scopeOrOutbox: string | Outbox): KeptStorage {
	const outbox = typeof scopeOrOutbox === "string" ? outboxForScope(scopeOrOutbox) : scopeOrOutbox;
	const device: Device | undefined = outbox.device;
	const clock = new RevisionClock();
	const maxRevById = new Map<string, number>();

	const nextRev = (id: string): number => {
		const min = (maxRevById.get(id) ?? 0) + 1;
		let rev = clock.next();
		if (rev < min) {
			clock.observe(min - 1);
			rev = clock.next();
		}
		maxRevById.set(id, rev);
		return rev;
	};

	const trackRev = (id: string, rev: number) => {
		if (rev > (maxRevById.get(id) ?? 0)) maxRevById.set(id, rev);
		clock.observe(rev);
	};

	return {
		async all() {
			if (!device) return [];
			const listed = await device.listAll();
			const byId = new Map<string, { rev: number; record: KeptText | null }>();

			for (const row of listed.rows) {
				if (typeof row.address !== "string" || !row.address.startsWith(KEPT_PREFIX)) continue;
				if (isValidEntry(row) && row.kind === "kept-file" && isKeptRecord(row.data)) {
					trackRev(row.id, row.rev);
					const prev = byId.get(row.id);
					if (!prev || row.rev > prev.rev) byId.set(row.id, { rev: row.rev, record: row.data });
				}
			}

			for (const copy of listed.copies) {
				if (!copy.address.startsWith(KEPT_PREFIX)) continue;
				for (const op of copy.ops) {
					if (op.op === "put") {
						if (op.entry.kind !== "kept-file" || !isKeptRecord(op.entry.data)) continue;
						trackRev(op.entry.id, op.entry.rev);
						const prev = byId.get(op.entry.id);
						if (!prev || op.entry.rev > prev.rev) byId.set(op.entry.id, { rev: op.entry.rev, record: op.entry.data });
					} else if (op.op === "remove") {
						trackRev(op.id, op.rev);
						const prev = byId.get(op.id);
						if (!prev || op.rev >= prev.rev) byId.set(op.id, { rev: op.rev, record: null });
					}
				}
			}

			const records: KeptText[] = [];
			for (const { record } of byId.values()) {
				if (record) records.push(record);
			}
			return records;
		},
		async put(record) {
			if (!device) return;
			const address = keptAddress(record.id);
			const rev = nextRev(record.id);
			const entry = makeKeptEntry(record, rev);
			const result = await device.casWrite(address, record.id, [{ id: record.id, expected: null, rev, lastBy: record.id, entry }], {
				ensureRow: true,
			});
			if (!result.ok) {
				// Another revision already existed with a different holder; force-advance via read + rewrite once.
				const current = await device.readAddress(address);
				for (const row of current.rows) {
					if (typeof row.rev === "number") trackRev(record.id, row.rev);
				}
				const retryRev = nextRev(record.id);
				await device.casWrite(
					address,
					record.id,
					[{ id: record.id, expected: null, rev: retryRev, lastBy: record.id, entry: makeKeptEntry(record, retryRev) }],
					{ ensureRow: true },
				);
			}
			device.clearCopy(address, record.id);
		},
		async remove(id) {
			if (!device) return;
			const address = keptAddress(id);
			nextRev(id);
			await device.removeAllAddress(address, id, clock);
		},
		now(id, record) {
			if (!device) return false;
			const address = keptAddress(id);
			const rev = nextRev(id);
			device.initCopyKey(address, id);
			const op: MirrorOp = record
				? { op: "put", entry: makeKeptEntry(record, rev), expected: null }
				: { op: "remove", id, rev, lastBy: id, expected: null };
			return device.saveCopy(address, id, [op]);
		},
	};
}

/** Shares the `@pika/outbox` Web Lock namespace (`pika-outbox:<scope>:holder:kept-file:...`). */
export function createWebLocks(scope: string, locks: LockManager | undefined = globalThis.navigator?.locks): KeptLocks {
	const prefix = `pika-outbox:${scope}:holder:${KEPT_PREFIX}`;
	const lockName = (id: string) => `${prefix}${id}:${id}`;
	const idFromLock = (name: string | undefined): string | undefined => {
		if (!name || !name.startsWith(prefix)) return undefined;
		const rest = name.slice(prefix.length);
		const sep = rest.indexOf(":");
		return sep > 0 ? rest.slice(0, sep) : rest;
	};
	const mine = new Set<string>();
	return {
		async take(id) {
			if (mine.has(id)) return undefined;
			mine.add(id);
			const free = () => void mine.delete(id);
			// Without them (an old browser) only this window is known. Two windows may then bring back one text, which merges.
			if (!locks) return free;
			return new Promise((resolve, reject) => {
				locks
					.request(lockName(id), { ifAvailable: true }, (lock) => {
						if (!lock) {
							free();
							return resolve(undefined);
						}
						return new Promise<void>((done) =>
							resolve(() => {
								free();
								done();
							}),
						);
					})
					.catch((error) => {
						free();
						reject(error);
					});
			});
		},
		async taken() {
			const held = locks ? ((await locks.query()).held ?? []) : [];
			return new Set([
				...mine,
				...held.flatMap(({ name }) => {
					const id = idFromLock(name);
					return id ? [id] : [];
				}),
			]);
		},
	};
}
