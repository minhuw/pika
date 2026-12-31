import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import type { NoteStack } from "./noteStacks";

interface Hold {
	node: HTMLElement;
	host: HTMLElement | undefined;
	wide: boolean;
	groups: NoteStack[];
	heights: Map<string, number>;
}

/**
 * Focusing a decision folds the previous thread's reply before the click
 * fires. Keep its space, and defer regrouping, until the pointer leaves.
 * The data stays live: a decision that became stale can still be refused.
 * The hold ends when a card is `selected` that came since: it has to be seen.
 */
export function useHeldNotes(
	list: RefObject<HTMLUListElement | null>,
	host: HTMLElement | undefined,
	wide: boolean,
	next: NoteStack[],
	selected: string | undefined,
) {
	const [held, setHeld] = useState<Hold>();
	const down = useRef<"pointer" | " " | "Enter" | null>(null);
	const frame = useRef(0);
	const release = useCallback(() => {
		cancelAnimationFrame(frame.current);
		frame.current = requestAnimationFrame(() => {
			if (down.current) return;
			setHeld((was) => (was && (was.node.matches(":hover") || was.node.querySelector(":focus-visible")) ? was : undefined));
		});
	}, []);
	useEffect(() => {
		const up = () => {
			if (!down.current) return;
			down.current = null;
			// Drawn again also when the hold goes on: a card that was selected during the press is shown now.
			setHeld((was) => was && { ...was });
			release();
		};
		const pointerUp = () => {
			if (down.current === "pointer") up();
		};
		const keyUp = (event: KeyboardEvent) => {
			if (down.current === event.key) up();
		};
		document.addEventListener("keyup", keyUp, true);
		document.addEventListener("pointerup", pointerUp, true);
		document.addEventListener("pointercancel", pointerUp, true);
		window.addEventListener("blur", up);
		return () => {
			cancelAnimationFrame(frame.current);
			document.removeEventListener("keyup", keyUp, true);
			document.removeEventListener("pointerup", pointerUp, true);
			document.removeEventListener("pointercancel", pointerUp, true);
			window.removeEventListener("blur", up);
		};
	}, [release]);
	const has = (groups: NoteStack[]) => selected !== undefined && groups.some((group) => group.ids.includes(selected));
	const isNew = held !== undefined && has(next) && !has(held.groups);
	const lock = held && (!isNew || down.current) && held.host === host && held.wide === wide && held.node.isConnected ? held : undefined;
	const groups = lock?.groups ?? next;
	const unlock = useCallback(() => {
		if (!down.current) setHeld(undefined);
	}, []);
	// A decision can remove the node without a leave or blur event.
	useEffect(() => {
		if (held && (!held.node.isConnected || !lock)) {
			down.current = null;
			setHeld(undefined);
		} else if (held && !down.current && !held.node.matches(":hover") && !held.node.contains(document.activeElement)) release();
	});
	const hold = (node: HTMLElement) => {
		if (down.current || !list.current) return;
		// A blur in the previous thread can still have a release scheduled.
		// Focus moved by script need not match :focus-visible before Space.
		cancelAnimationFrame(frame.current);
		if (lock?.node === node) return;
		const heights = new Map<string, number>();
		for (const el of list.current.querySelectorAll<HTMLElement>(":scope > [data-note]")) {
			if (el.dataset.note === node.dataset.noteCard) break;
			heights.set(el.dataset.note!, el.getBoundingClientRect().height);
		}
		setHeld({ node, host, wide, groups, heights });
	};
	return {
		unlock,
		groups,
		lock,
		hold,
		press(node: HTMLElement, trigger: "pointer" | " " | "Enter" = "pointer") {
			if (down.current) return;
			hold(node);
			down.current = trigger;
		},
		release,
	};
}
