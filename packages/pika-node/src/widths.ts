/**
 * Character widths: NODE.md "One version". Programs in the PTY (pi-tui's `visibleWidth`) measure emoji as two
 * cells, VS16 and ZWJ sequences as one emoji, and East Asian Wide characters as two cells. `libghostty-vt` mode
 * 2027 (`GHOSTTY_MODE_GRAPHEME_CLUSTER`, `"unicode"`) agrees with pi on emoji, keycaps, skin tones, ZWJ sequences,
 * flags, CJK, and Private Use Area icons. The web UI configures the same `"unicode"` grapheme width method
 * (`apps/web/src/nodes/widths.ts`): snapshots and replies follow the headless screen's widths.
 */
import { VtModes } from "@gkoreli/ghostty-vt-js";
import type { GhosttyHeadless, GraphemeWidthMethod } from "./ghostty.ts";

export const UNICODE_VERSION = "unicode";
export const GRAPHEME_WIDTH_METHOD: GraphemeWidthMethod = "unicode";

/** Enables Ghostty mode 2027 (`"unicode"` grapheme clustering) as both current mode and reset default. */
export function applyWidths(screen: GhosttyHeadless): void {
	screen.setModeDefault(VtModes.GRAPHEME_CLUSTER, true);
}
