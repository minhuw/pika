/**
 * Undo and redo for what stands beside the text of a file: its keys, and the menu of the app, act on the file as long as
 * the focus is in here. A panel takes the focus itself when the button that had it is gone.
 */
import type { DocumentSession } from "@pika/documents";
import { type ReactNode, useEffect, useRef } from "react";
import { IS_MAC } from "../../nodes/keys";
import { undoStep } from "../modes/text/state";

export function UndoKeys({
	session,
	disabled,
	children,
}: {
	session: DocumentSession & { undoStep?: (which: "undo" | "redo") => void };
	disabled: boolean;
	children: ReactNode;
}) {
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const element = ref.current;
		if (!element || disabled) return;
		const isField = (target: EventTarget | null) => target instanceof Element && target.matches("input, textarea");
		const step = (event: Event, which: "undo" | "redo") => {
			event.preventDefault();
			if (session.undoStep) session.undoStep(which);
			else undoStep(session, which);
		};
		const onKey = (event: KeyboardEvent) => {
			if (
				event.defaultPrevented ||
				event.isComposing ||
				event.keyCode === 229 ||
				event.altKey ||
				!(IS_MAC ? event.metaKey : event.ctrlKey) ||
				isField(event.target)
			)
				return;
			const key = event.key.toLowerCase();
			if (key === "z") step(event, event.shiftKey ? "redo" : "undo");
			else if (key === "y" && !IS_MAC) step(event, "redo");
		};
		// From the menu, without a key. The browser sends it to the text that was typed in last, wherever the focus is, and
		// would take back letters there.
		const onInput = (event: InputEvent) => {
			const { activeElement } = document;
			if (!element.contains(activeElement) || isField(activeElement)) return;
			if (event.inputType === "historyUndo") step(event, "undo");
			else if (event.inputType === "historyRedo") step(event, "redo");
		};
		element.addEventListener("keydown", onKey);
		document.addEventListener("beforeinput", onInput, true);
		return () => {
			element.removeEventListener("keydown", onKey);
			document.removeEventListener("beforeinput", onInput, true);
		};
	}, [session, disabled]);
	return (
		<div ref={ref} className="contents">
			{children}
		</div>
	);
}
