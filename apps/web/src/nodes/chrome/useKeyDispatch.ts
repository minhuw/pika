import { type MutableRefObject, useEffect } from "react";
import { currentKeymap, focusOf, type PageCommands, resolveKey } from "../keys";

/**
 * The page's shortcuts (`nodes/keys.ts`): one listener on the window, ahead of the terminal and Monaco, that runs the
 * action a key resolves to with focus where it is. Nothing runs while a dialog is open (except `mode.switcher`, which
 * toggles its own Arc Fan overlay closed cleanly).
 */
export function useKeyDispatch(commands: MutableRefObject<PageCommands>) {
	useEffect(() => {
		const run = (event: KeyboardEvent) => {
			// 229: Safari ends a composition before its last keydown, which then reports `isComposing: false`.
			if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
			const action = resolveKey(currentKeymap(), event, focusOf(event.target));
			if (document.querySelector("[aria-modal='true']")) {
				if (action !== "mode.switcher" || !document.querySelector("[data-mode-arc-overlay]")) return;
			}
			if (document.querySelector("[data-client-settings]")) {
				if (document.querySelector("[data-keys-recording]")) return;
				// Settings covers the workspace, but the Command Palette must still open from it:
				// its destination jumps close Settings (see `CommandPalette` items in Workspace.tsx).
				if (action !== "settings" && action !== "commandPalette") return;
			}
			if (action === "usage.toggle" && event.repeat) {
				event.preventDefault();
				event.stopPropagation();
				return;
			}
			const command = action && commands.current[action];
			if (!command || command() === false) return;
			event.preventDefault();
			event.stopPropagation();
		};
		// A document's canvas sees its keys first (Cmd+K makes a link there); the app's shortcuts take what it leaves.
		const inDocument = (event: KeyboardEvent) => event.target instanceof Element && event.target.closest("[data-document-canvas]") !== null;
		const onCapture = (event: KeyboardEvent) => {
			if (!inDocument(event)) run(event);
		};
		const onBubble = (event: KeyboardEvent) => {
			if (inDocument(event)) run(event);
		};
		window.addEventListener("keydown", onCapture, true);
		window.addEventListener("keydown", onBubble);
		return () => {
			window.removeEventListener("keydown", onCapture, true);
			window.removeEventListener("keydown", onBubble);
		};
	}, [commands]);
}
