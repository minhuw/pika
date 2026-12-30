/**
 * Connects a canvas or strip to the browser's `copy`, `cut`, and `paste` events.
 *
 * When a non-editable element has the focus and there is no DOM text selection,
 * Firefox dispatches clipboard events to `document.body` instead of the focused
 * element, so React listeners on the element never fire. Listening on the owner
 * document handles both the direct target (Chromium, and editable fields inside
 * the canvas) and the `body` target (Firefox) in one place without stealing
 * focus, disturbing input methods, or asking for clipboard permission.
 */
import { type RefObject, useEffect, useRef } from "react";

export interface CanvasClipboardHandlers {
	/** Returns true when something was written to `data` and the default action should be prevented. */
	copy: (data: DataTransfer, cut: boolean) => boolean;
	/** Returns true when the paste was handled and the default action should be prevented. */
	paste: (data: DataTransfer) => boolean;
	/** Elements inside the host that own their own clipboard (for example a floating toolbar). */
	ignore?: (element: Element) => boolean;
}

const isForeignEditable = (element: Element): boolean =>
	!element.hasAttribute("data-slide-text-field") &&
	(element.matches("input, textarea, select") || (element instanceof HTMLElement && element.isContentEditable));

function ownsEvent(host: HTMLElement, event: ClipboardEvent, ignore?: (element: Element) => boolean): boolean {
	if (event.defaultPrevented) return false;
	const doc = host.ownerDocument;
	const target = event.target;
	const active = doc.activeElement;
	const activeIsElsewhere = active instanceof Element && active !== doc.body && active !== doc.documentElement && !host.contains(active);
	if (target instanceof Node && host.contains(target)) {
		if (activeIsElsewhere) return false;
		const element = target instanceof Element ? target : target.parentElement;
		return element === null || (!isForeignEditable(element) && !ignore?.(element));
	}
	const targetEl = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
	if (targetEl && isForeignEditable(targetEl)) return false;
	if (!(active instanceof Element) || !host.contains(active)) return false;
	if (isForeignEditable(active) || ignore?.(active)) return false;
	if (event.type !== "paste") {
		const selection = doc.getSelection();
		if (selection && !selection.isCollapsed && selection.anchorNode && !host.contains(selection.anchorNode)) return false;
	}
	return true;
}

export function useCanvasClipboard(hostRef: RefObject<HTMLElement | null>, handlers: CanvasClipboardHandlers): void {
	const latest = useRef(handlers);
	latest.current = handlers;
	useEffect(() => {
		const doc = hostRef.current?.ownerDocument ?? document;
		const onCopy = (event: ClipboardEvent) => {
			const host = hostRef.current;
			if (!host || !event.clipboardData || !ownsEvent(host, event, latest.current.ignore)) return;
			if (latest.current.copy(event.clipboardData, false)) event.preventDefault();
		};
		const onCut = (event: ClipboardEvent) => {
			const host = hostRef.current;
			if (!host || !event.clipboardData || !ownsEvent(host, event, latest.current.ignore)) return;
			if (latest.current.copy(event.clipboardData, true)) event.preventDefault();
		};
		const onPaste = (event: ClipboardEvent) => {
			const host = hostRef.current;
			if (!host || !event.clipboardData || !ownsEvent(host, event, latest.current.ignore)) return;
			if (latest.current.paste(event.clipboardData)) event.preventDefault();
		};
		doc.addEventListener("copy", onCopy);
		doc.addEventListener("cut", onCut);
		doc.addEventListener("paste", onPaste);
		return () => {
			doc.removeEventListener("copy", onCopy);
			doc.removeEventListener("cut", onCut);
			doc.removeEventListener("paste", onPaste);
		};
	}, [hostRef]);
}
