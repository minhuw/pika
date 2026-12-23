/** Longest delay Node's timers hold; setTimeout fires anything longer after 1 ms. */
const MAX_TIMER_MS = 2_147_483_647;

/** Throws a message that names the field when `seconds` does not fit Node's timer. */
export function assertTimerLimit(seconds: number, field: string): void {
	if (seconds * 1000 > MAX_TIMER_MS) throw new Error(`${field} is in seconds and must be at most ${MAX_TIMER_MS / 1000}, got ${seconds}.`);
}
