/**
 * The one alarm of an object, for everything that wants to be woken: it comes at the earliest time anybody asked for. One request at a
 * time, because two that both read "no alarm" would both set theirs, and the later time could win.
 */
export class EarliestAlarm {
	readonly #storage: DurableObjectStorage;
	readonly #isWanted: () => boolean;
	#last: Promise<void> = Promise.resolve();

	/** `isWanted` is asked right before the alarm is set. */
	constructor(storage: DurableObjectStorage, isWanted: () => boolean = () => true) {
		this.#storage = storage;
		this.#isWanted = isWanted;
	}

	/** Resolves when an alarm is set for `at` or earlier. */
	wakeAt(at: number): Promise<void> {
		const done = this.#last.then(async () => {
			const next = await this.#storage.getAlarm();
			if ((next === null || next > at) && this.#isWanted()) await this.#storage.setAlarm(at);
		});
		// The caller hears of a failure. The next request tries on its own.
		this.#last = done.catch(() => {});
		return done;
	}
}
