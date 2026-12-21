import type { ITerminalOptions } from "@gkoreli/ghostty-vt-js";

/**
 * NODE.md, "Terminal queries": exactly one emulator answers a PTY's queries, the daemon's headless one. A browser
 * terminal that answered too would put a duplicate reply into pi's input.
 *
 * `@gkoreli/ghostty-vt-js` gates every VT query reply through a single `WRITE_PTY` effect callback: with
 * `deferQueries: true` (and `titleReport: false`), every DA1/DA2/DA3, DSR, DECRQM, XTWINOPS, DECRQSS, XTVERSION,
 * XTGETTCAP, Kitty keyboard query, and OSC 4/10/11/12 colour query is silenced while state-setting sequences (modes,
 * title stack, OSC colour sets) still apply and user typing/paste/mouse/focus events still flow through `onData`.
 *
 * The guard test (`tests/node-queries.test.ts`) feeds every query into a real `@gkoreli/ghostty-vt-js` Terminal with
 * `deferQueries: false` (control) and `DEFERRED_QUERY_OPTIONS`.
 */
export const DEFERRED_QUERY_OPTIONS = {
	deferQueries: true,
	titleReport: false,
} as const satisfies Pick<ITerminalOptions, "deferQueries" | "titleReport">;

/** Merges the query-silencing options into `options` so only the daemon answers PTY queries. */
export function withDeferredQueries<T extends ITerminalOptions>(options: T): T & typeof DEFERRED_QUERY_OPTIONS {
	return { ...options, ...DEFERRED_QUERY_OPTIONS };
}
