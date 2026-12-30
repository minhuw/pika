import { describe, expect, it } from "vitest";
import { bandCrowded } from "../src/components/Layout";

function box(left: number, right: number, children: HTMLElement[] = [], end = false): HTMLElement {
	const el = document.createElement("div");
	if (end) el.setAttribute("data-band-end", "");
	el.append(...children);
	el.getBoundingClientRect = () => ({
		left,
		right,
		width: right - left,
		top: 0,
		bottom: 48,
		height: 48,
		x: left,
		y: 0,
		toJSON: () => ({}),
	});
	el.getClientRects = () => [el.getBoundingClientRect()] as unknown as DOMRectList;
	return el;
}

function nav(tabsRight: number, searchLeft: number, overflow = false): HTMLElement {
	const el = box(0, 1000, [box(0, 120), box(120, tabsRight), box(tabsRight, 1000, [box(searchLeft, 960), box(960, 1000)], true)]);
	Object.defineProperties(el, { clientWidth: { value: 1000 }, scrollWidth: { value: overflow ? 1200 : 1000 } });
	return el;
}

describe("the band's fit", () => {
	it("is crowded when the controls on the right spill over the last tab, or the tabs overflow", () => {
		expect([bandCrowded(nav(600, 620)), bandCrowded(nav(700, 650)), bandCrowded(nav(600, 620, true))]).toEqual([false, true, true]);
	});
});
