import type { HeadlessTerminal } from "@gkoreli/ghostty-vt-js/headless";
import { LIMITS, producerJsonBudgetForFrame, type TerminalInfo } from "@pika/protocol/protocol";

export const SNAPSHOT_HISTORY = 1_000;
/** A valid VT replay can still be too large after JSON escaping. */
const JSON_FALLBACK_DEPTHS = [500, 200, 50, 0];
/** Default room for the enclosing reply + `TerminalInfo` metadata (`title`, `cwd`, `worktreePath`, `argv`). */
export const DEFAULT_SNAPSHOT_ENVELOPE_BYTES = 32 * 1024;

export interface SnapshotLimitOptions {
	/** Maximum serialized inner JSON bytes for the enclosing message (defaults to `producerJsonBudgetForFrame()`, `<= 700 KiB`). */
	maxJsonBytes?: number;
	/** Serialized byte overhead for reply framing and full `TerminalInfo` metadata including `argv` bytes. */
	envelopeBytes?: number;
	/** Optional terminal metadata whose full serialized byte size (including `argv`) is reserved alongside reply framing. */
	terminalInfo?: Partial<TerminalInfo> & { argv: readonly string[] };
}

export function fitsSnapshotLimits(data: string, options: SnapshotLimitOptions = {}): boolean {
	const maxJsonBytes = options.maxJsonBytes ?? producerJsonBudgetForFrame();
	const envelopeBytes =
		options.envelopeBytes ??
		(options.terminalInfo ? Buffer.byteLength(JSON.stringify(options.terminalInfo)) + 1_024 : DEFAULT_SNAPSHOT_ENVELOPE_BYTES);
	// One UTF-16 unit costs at most three UTF-8 bytes, or six in JSON (plus the two quotes).
	if (data.length * 3 <= LIMITS.maxSnapshotBytes && data.length * 6 + 2 + envelopeBytes <= maxJsonBytes) return true;
	return (
		data.length <= LIMITS.maxSnapshotBytes &&
		Buffer.byteLength(data) <= LIMITS.maxSnapshotBytes &&
		Buffer.byteLength(JSON.stringify(data)) + envelopeBytes <= maxJsonBytes
	);
}

/** The wire format is VT text. Only Pika knows the size of its JSON envelope and terminal metadata. */
export function serializeScreen(screen: Pick<HeadlessTerminal, "replay">, options?: SnapshotLimitOptions): string {
	const data = screen.replay({ scrollback: SNAPSHOT_HISTORY, maxBytes: LIMITS.maxSnapshotBytes });
	if (fitsSnapshotLimits(data, options)) return data;
	// VT.js always preserves the visible screen. If it alone exceeds the raw limit, no retry can fit.
	if (Buffer.byteLength(data) <= LIMITS.maxSnapshotBytes) {
		for (const scrollback of JSON_FALLBACK_DEPTHS) {
			const smaller = screen.replay({ scrollback });
			if (fitsSnapshotLimits(smaller, options)) return smaller;
		}
	}
	throw new Error("the visible screen alone is over the snapshot limit");
}
