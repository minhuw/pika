/**
 * Status tracking for a terminal's paint backend (`@gkoreli/ghostty-vt-js` with `renderer: "auto"`).
 *
 * `@gkoreli/ghostty-vt-js` prefers WebGL2, automatically suspends the context while the host has no area or the page
 * is hidden (`watchHostSurface`), and falls back synchronously to its Canvas 2D renderer if WebGL2 is unavailable or
 * the browser reclaims the context under Chromium's per-page context limit. This tracker translates the live backend
 * and visibility state into the `Renderer` union consumed by `SlotRegistry` and the workspace status bar.
 */

export type RendererBackend = "webgl2" | "webgpu" | "canvas" | undefined;

/** `webgl`, or why the fallback renderer draws instead. `hidden`: suspended while hidden. */
export type Renderer = "webgl" | "hidden" | "no-webgl" | "webgl-failed" | "context-lost";

export class RendererTracker {
	readonly #available: boolean;
	readonly #onState: (state: Renderer) => void;
	#state: Renderer;
	#visible = false;
	#hadWebgl = false;
	#contextLost = false;

	/** `available`: the page can create a WebGL2 context at all. Starts hidden until shown with an active backend. */
	constructor(onState: (state: Renderer) => void, available: boolean) {
		this.#available = available;
		this.#onState = onState;
		this.#state = available ? "hidden" : "no-webgl";
		onState(this.#state);
	}

	get state(): Renderer {
		return this.#state;
	}

	/** Reports the terminal's current visibility and live `term.renderer?.backend`. */
	sync(visible: boolean, backend: RendererBackend): void {
		this.#visible = visible;
		if (!this.#available) {
			this.#set("no-webgl");
			return;
		}
		if (!visible) {
			this.#set("hidden");
			return;
		}
		if (backend === "webgl2" || backend === "webgpu") {
			this.#hadWebgl = true;
			this.#contextLost = false;
			this.#set("webgl");
			return;
		}
		if (backend === "canvas") {
			if (this.#hadWebgl || this.#contextLost) {
				this.#contextLost = true;
				this.#set("context-lost");
			} else {
				this.#set("webgl-failed");
			}
			return;
		}
		// Renderer is suspended (0×0 host box or hidden document).
		this.#set("hidden");
	}

	/** Called if `term.onRendererFailure` fires (e.g. context-loss timeout). */
	failContext(): void {
		if (!this.#available) return;
		this.#contextLost = true;
		if (this.#visible) this.#set("context-lost");
	}

	#set(state: Renderer): void {
		if (this.#state === state) return;
		this.#state = state;
		this.#onState(state);
	}
}
