import type { ITerminalOptions } from "@gkoreli/ghostty-vt-js";

/**
 * NODE.md, "One version": both the daemon's headless screen (`packages/pika-node/src/widths.ts`) and the browser
 * terminal run the same pinned `@gkoreli/ghostty-vt-js` (`libghostty-vt`) engine with Ghostty's `"unicode"`
 * grapheme-cluster width method (DEC mode 2027), matching pi-tui on emoji, VS16, skin tones, ZWJ sequences, flags,
 * CJK, and Private Use Area icons.
 */
export const GRAPHEME_WIDTH_METHOD = "unicode" satisfies NonNullable<ITerminalOptions["graphemeWidthMethod"]>;

export const UNICODE_VERSION = GRAPHEME_WIDTH_METHOD;
