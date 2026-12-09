/**
 * Character widths: NODE.md "One version". Programs in the PTY (pi-tui's `visibleWidth`) measure emoji as two
 * cells, VS16 and ZWJ sequences as one emoji; xterm 6's default Unicode 6 table gives most emoji one. The grapheme
 * provider of @xterm/addon-unicode-graphemes 0.4.0 ("15-graphemes") agrees with pi on emoji, keycaps, skin tones,
 * ZWJ sequences, flags, CJK, and Private Use Area icons. The web UI loads the same addon and version
 * (`apps/web/src/nodes/widths.ts`): snapshots and replies follow the headless screen's widths.
 */
import { createRequire } from "node:module";
import type { Terminal } from "@xterm/headless";

const require = createRequire(import.meta.url);

/**
 * Work around an upstream bug in `@xterm/addon-unicode-graphemes@0.4.0`: its module initializer decodes its ~3 KiB
 * base64 UnicodeTrie via `Buffer.from(b64, "base64")` and passes it to `new DataView(buf.buffer)` without
 * `buf.byteOffset`. In Node.js, small `Buffer.from` calls slice from Node's shared slab pool, so `buf.byteOffset` can
 * be non-zero whenever earlier code allocated a small pooled Buffer — causing `tiny-inflate` to throw `Error: Data error`.
 * Returning an unpooled `Buffer` (`byteOffset === 0`) during the synchronous CJS `require` makes module init deterministic.
 */
function loadUnicodeGraphemesAddon(): typeof import("@xterm/addon-unicode-graphemes") {
	const origFrom = Buffer.from;
	const callOrigFrom = origFrom as (...args: unknown[]) => Buffer;
	Buffer.from = ((...args: unknown[]) => {
		const buf = callOrigFrom.apply(Buffer, args);
		if (buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength) return buf;
		return origFrom(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
	}) as typeof Buffer.from;
	try {
		return require("@xterm/addon-unicode-graphemes") as typeof import("@xterm/addon-unicode-graphemes");
	} finally {
		Buffer.from = origFrom;
	}
}

const { UnicodeGraphemesAddon } = loadUnicodeGraphemesAddon();

export const UNICODE_VERSION = "15-graphemes";

/** Switches a terminal (with `allowProposedApi`) to pi's widths, before anything is written to it. */
export function applyWidths(terminal: Terminal): void {
	terminal.loadAddon(new UnicodeGraphemesAddon());
	terminal.unicode.activeVersion = UNICODE_VERSION;
}
