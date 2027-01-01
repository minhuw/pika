import type { GraphemeWidthMethod } from "@gkoreli/ghostty-vt-js/headless";

/** Match apps/web/src/nodes/widths.ts and pi-tui. VT.js sets mode 2027 and its reset default. */
export const GRAPHEME_WIDTH_METHOD = "unicode" satisfies GraphemeWidthMethod;
export const UNICODE_VERSION = GRAPHEME_WIDTH_METHOD;
