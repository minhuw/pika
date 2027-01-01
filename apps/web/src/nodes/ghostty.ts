import { init, setGhosttyWasmUrl } from "@gkoreli/ghostty-vt-js/init";
import ghosttyWasmUrl from "@gkoreli/ghostty-vt-js/wasm?url";

/** Start the same-origin WASM request independently of the renderer. Concurrent panes share init() and can retry a failed load. */
export function ensureGhostty(): Promise<void> {
	setGhosttyWasmUrl(ghosttyWasmUrl);
	return init();
}
