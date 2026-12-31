import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SegmentedControl, SegmentedControlItem } from "../src/components/ui/segmented-control";
import { ViewSwitch } from "../src/documents/modes/source/ViewSwitch";

afterEach(cleanup);
const parts = () => [...document.querySelectorAll<HTMLButtonElement>("button")];

describe("The segmented switch of Documents", () => {
	it("tells which part was chosen, and leaves the chosen one chosen when it is pressed", () => {
		const onChoose = vi.fn();
		render(
			<SegmentedControl label="Version" value="proposed" onChange={onChoose} size="sm" variant="quiet" data-version-switch="">
				<SegmentedControlItem value="current">Current</SegmentedControlItem>
				<SegmentedControlItem value="proposed">Proposed</SegmentedControlItem>
			</SegmentedControl>,
		);
		expect(document.querySelector("[data-version-switch]")!.getAttribute("aria-label")).toBe("Version");
		expect(parts().map((part) => part.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
		fireEvent.click(parts()[1]!);
		expect(onChoose).not.toHaveBeenCalled();
		expect(parts()[1]!.getAttribute("aria-pressed")).toBe("true");
		fireEvent.click(parts()[0]!);
		expect(onChoose.mock.calls).toEqual([["current"]]);
	});

	it("gives a part that is pointed at no ground, in every switch alike", () => {
		render(
			<>
				<SegmentedControl label="Version" value="current" onChange={() => {}} size="sm" variant="quiet">
					<SegmentedControlItem value="current">Current</SegmentedControlItem>
				</SegmentedControl>
				<ViewSwitch view="split" onChange={() => {}} />
			</>,
		);
		expect(
			new Set(
				parts().map((part) =>
					part.className
						.split(" ")
						.filter((name) => name.startsWith("hover:"))
						.sort()
						.join(" "),
				),
			).size,
		).toBe(1);
		const hover = parts()[0]!
			.className.split(" ")
			.filter((name) => name.startsWith("hover:"));
		expect(hover.sort()).toEqual(["hover:bg-transparent", "hover:text-ink"]);
	});
});
