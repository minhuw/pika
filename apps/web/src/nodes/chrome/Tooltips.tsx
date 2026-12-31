/**
 * Workspace's tooltips, in place of the browser's `title`: a control carries `data-tip` (and its shortcut in
 * `data-tip-keys`, from `tip`), and one listener on the page shows it the way a desktop app does. The first after a
 * pause of 600 ms; moving to another control while one shows (or just after) shows the next at once; a press, a key,
 * a scroll, or leaving hides it. Touch never shows one. The tip repeats the control's name, which its `aria-label` or
 * text already gives assistive technology, so the bubble itself is `aria-hidden`.
 *
 * The bubble is shadcn/ui's tooltip on Base UI (`components/ui-shadcn/tooltip.tsx`), anchored to the control the
 * pointer rests on, which places it below (above at the window's bottom) and inside the window. One tooltip serves
 * every control, so the ~40 controls that carry a tip need no wrapper each. Inside `data-tip-side="right"` (the rows of a
 * sidebar) it stands to the right instead, so that it does not cover the rows below. Each line of a tip is a line of its
 * own, the first one the name.
 */

import { useEffect, useState } from "react";
import { ShortcutKeys } from "../../components/Keycap";
import { Tooltip, TooltipContent } from "../../components/ui/tooltip";
import { type ActionId, actionShortcut } from "../keys";

/** A control's tooltip, with the shortcut of the action it runs. */
export function tip(label: string | undefined, action?: ActionId): { "data-tip"?: string; "data-tip-keys"?: string } {
	if (!label) return {};
	const keys = action && actionShortcut(action);
	return keys ? { "data-tip": label, "data-tip-keys": keys } : { "data-tip": label };
}

const DELAY_MS = 600;
/** After a tip hides, the next one within this long shows at once. */
const WARM_MS = 500;

interface Shown {
	text: string;
	keys?: string;
	element: HTMLElement;
}

export function WorkspaceTooltips({ root }: { root: HTMLElement | null }) {
	const [shown, setShown] = useState<Shown>();
	useEffect(() => {
		if (!root) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let observer: MutationObserver | undefined;
		let current: HTMLElement | undefined;
		let showing = false;
		let warmUntil = 0;
		const stopObserving = () => {
			observer?.disconnect();
			observer = undefined;
		};
		const hide = () => {
			clearTimeout(timer);
			stopObserving();
			if (showing) warmUntil = Date.now() + WARM_MS;
			showing = false;
			current = undefined;
			setShown(undefined);
		};
		const sync = (element: HTMLElement) => {
			const text = element.dataset.tip;
			if (!element.isConnected || !text) {
				hide();
				return;
			}
			const keys = element.dataset.tipKeys || undefined;
			setShown((prev) => {
				if (prev && prev.element === element && prev.text === text && prev.keys === keys) return prev;
				return { text, ...(keys ? { keys } : {}), element };
			});
		};
		const show = (element: HTMLElement) => {
			if (!element.isConnected || !element.dataset.tip) {
				current = undefined;
				return;
			}
			showing = true;
			sync(element);
			stopObserving();
			if (typeof MutationObserver !== "undefined") {
				observer = new MutationObserver(() => sync(element));
				observer.observe(element, { attributes: true, attributeFilter: ["data-tip", "data-tip-keys"] });
				observer.observe(root, { childList: true, subtree: true });
			}
		};
		const over = (event: PointerEvent) => {
			if (event.pointerType === "touch" || event.buttons !== 0) return;
			const target = event.target instanceof Element ? event.target : null;
			// The K2 hover card owns everything inside an agent row or header face: never stack a tooltip bubble on it.
			if (target?.closest("[data-agent-card]")) return hide();
			const element = target ? target.closest<HTMLElement>("[data-tip]") : null;
			if (element === current) return;
			const warm = showing || Date.now() < warmUntil;
			if (!element) return hide();
			clearTimeout(timer);
			current = element;
			if (warm) show(element);
			else {
				if (showing) setShown(undefined);
				showing = false;
				timer = setTimeout(() => show(element), DELAY_MS);
			}
		};
		const out = (event: PointerEvent) => {
			if (!event.relatedTarget || !root.contains(event.relatedTarget as Node)) hide();
		};
		root.addEventListener("pointerover", over);
		root.addEventListener("pointerout", out);
		root.addEventListener("pointerdown", hide, true);
		window.addEventListener("keydown", hide, true);
		window.addEventListener("wheel", hide, { capture: true, passive: true });
		window.addEventListener("blur", hide);
		return () => {
			clearTimeout(timer);
			stopObserving();
			root.removeEventListener("pointerover", over);
			root.removeEventListener("pointerout", out);
			root.removeEventListener("pointerdown", hide, true);
			window.removeEventListener("keydown", hide, true);
			window.removeEventListener("wheel", hide, true);
			window.removeEventListener("blur", hide);
		};
	}, [root]);
	if (!shown) return null;
	const beside = shown.element.closest<HTMLElement>("[data-tip-side='right']") !== null;
	const [name, ...facts] = shown.text.split("\n");
	return (
		<Tooltip open>
			<TooltipContent
				anchor={shown.element}
				{...(beside ? { side: "right" as const, sideOffset: 14, className: "max-w-[260px]" } : {})}
				aria-hidden="true"
				data-tooltip={shown.text}
			>
				<span className="min-w-0">
					{name}
					{facts.map((fact) => (
						<span key={fact} className="block text-meta opacity-80">
							{fact}
						</span>
					))}
				</span>
				{shown.keys && <ShortcutKeys chord={shown.keys} tone="inverted" size="xs" />}
			</TooltipContent>
		</Tooltip>
	);
}
