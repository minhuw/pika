import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clampThinkingToSupported, cycleThinkingLevel, ThinkingEffortPicker } from "../src/nodes/workspace/ThinkingEffortPicker";

afterEach(() => cleanup());

describe("ThinkingEffortPicker supported thinking levels", () => {
	it("clamps unsupported Medium to High to match pi-ai, and never offers unsupported levels", () => {
		expect(clampThinkingToSupported("medium", ["off", "high"])).toBe("high");
		expect(clampThinkingToSupported("medium", ["high"])).toBe("high");
		expect(clampThinkingToSupported("medium", ["off", "low", "medium", "high"])).toBe("medium");
		expect(cycleThinkingLevel("high", ["off", "high"])).toBe("off");
		expect(cycleThinkingLevel("off", ["off", "high"])).toBe("high");

		const onChange = vi.fn();
		const { container } = render(
			<ThinkingEffortPicker value="medium" onChange={onChange} reasoningSupported supportedLevels={["off", "high"]} />,
		);
		const trigger = container.querySelector<HTMLButtonElement>("[data-thinking-picker]")!;
		expect(trigger.textContent).toContain("High");
		expect(trigger.getAttribute("data-thinking-level")).toBe("high");

		fireEvent.click(trigger);
		const options = [...document.querySelectorAll("[data-thinking-option]")].map((el) => el.getAttribute("data-thinking-option"));
		expect(options).toEqual(["off", "high"]);
		expect(document.querySelector("[data-thinking-option='medium']")).toBeNull();

		fireEvent.click(document.querySelector("[data-thinking-option='off']")!);
		expect(onChange).toHaveBeenCalledWith("off");
	});

	it("keeps Medium selected and offered when the model supports Medium", () => {
		const onChange = vi.fn();
		const { container } = render(
			<ThinkingEffortPicker value="medium" onChange={onChange} reasoningSupported supportedLevels={["off", "low", "medium", "high"]} />,
		);
		const trigger = container.querySelector<HTMLButtonElement>("[data-thinking-picker]")!;
		expect(trigger.textContent).toContain("Medium");
		expect(trigger.getAttribute("data-thinking-level")).toBe("medium");

		fireEvent.click(trigger);
		const options = [...document.querySelectorAll("[data-thinking-option]")].map((el) => el.getAttribute("data-thinking-option"));
		expect(options).toEqual(["off", "low", "medium", "high"]);
	});

	it("previews on arrow keys, Home and End without sending, stops at both ends, and commits only on Enter, Space or click", () => {
		const onChange = vi.fn();
		const { container } = render(<ThinkingEffortPicker value="medium" onChange={onChange} reasoningSupported />);
		const trigger = container.querySelector<HTMLButtonElement>("[data-thinking-picker]")!;

		fireEvent.click(trigger);
		const group = document.querySelector<HTMLElement>("[role='radiogroup']")!;
		const medium = document.querySelector<HTMLElement>("[data-thinking-option='medium']")!;
		const high = document.querySelector<HTMLElement>("[data-thinking-option='high']")!;
		const low = document.querySelector<HTMLElement>("[data-thinking-option='low']")!;
		const off = document.querySelector<HTMLElement>("[data-thinking-option='off']")!;
		const xhigh = document.querySelector<HTMLElement>("[data-thinking-option='xhigh']")!;

		// Right and Up raise; Left and Down lower; none of them commit.
		medium.focus();
		fireEvent.keyDown(group, { key: "ArrowRight" });
		expect(document.activeElement).toBe(high);
		expect(document.querySelector("[data-thinking-readout-label]")?.textContent).toBe("High");

		fireEvent.keyDown(group, { key: "ArrowDown" });
		expect(document.activeElement).toBe(medium);
		expect(document.querySelector("[data-thinking-readout-label]")?.textContent).toBe("Medium");

		fireEvent.keyDown(group, { key: "ArrowUp" });
		expect(document.activeElement).toBe(high);
		expect(document.querySelector("[data-thinking-readout-label]")?.textContent).toBe("High");

		fireEvent.keyDown(group, { key: "ArrowLeft" });
		expect(document.activeElement).toBe(medium);
		fireEvent.keyDown(group, { key: "ArrowDown" });
		expect(document.activeElement).toBe(low);
		expect(document.querySelector("[data-thinking-readout-label]")?.textContent).toBe("Low");

		// Both ends stop without wrapping.
		fireEvent.keyDown(group, { key: "Home" });
		expect(document.activeElement).toBe(off);
		fireEvent.keyDown(group, { key: "ArrowLeft" });
		expect(document.activeElement).toBe(off);
		fireEvent.keyDown(group, { key: "ArrowDown" });
		expect(document.activeElement).toBe(off);

		fireEvent.keyDown(group, { key: "End" });
		expect(document.activeElement).toBe(xhigh);
		fireEvent.keyDown(group, { key: "ArrowRight" });
		expect(document.activeElement).toBe(xhigh);
		fireEvent.keyDown(group, { key: "ArrowUp" });
		expect(document.activeElement).toBe(xhigh);
		expect(onChange).not.toHaveBeenCalled();

		// Enter chooses the focused level and closes the popover.
		fireEvent.keyDown(xhigh, { key: "Enter" });
		expect(onChange).toHaveBeenCalledTimes(1);
		expect(onChange).toHaveBeenCalledWith("xhigh");
		expect(document.querySelector("[data-thinking-menu]")).toBeNull();

		// Space chooses the focused level and closes the popover.
		fireEvent.click(trigger);
		const lowAgain = document.querySelector<HTMLElement>("[data-thinking-option='low']")!;
		lowAgain.focus();
		fireEvent.keyDown(lowAgain, { key: " " });
		fireEvent.keyUp(lowAgain, { key: " " });
		expect(onChange).toHaveBeenCalledTimes(2);
		expect(onChange).toHaveBeenLastCalledWith("low");
		expect(document.querySelector("[data-thinking-menu]")).toBeNull();
	});
});
