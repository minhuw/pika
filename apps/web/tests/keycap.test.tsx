import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { parseShortcutChord, ShortcutKeys } from "../src/components/Keycap";

afterEach(() => cleanup());

describe("Keycap & ShortcutKeys", () => {
	it("parses macOS glyph chords, PC + chords, pointer combos, and key pairs cleanly", () => {
		expect(parseShortcutChord("⌥⌘N")).toEqual(["opt", "cmd", "N"]);
		expect(parseShortcutChord("⌘⇧M")).toEqual(["cmd", "shift", "M"]);
		expect(parseShortcutChord("⌃⌘\\")).toEqual(["ctrl", "cmd", "\\"]);
		expect(parseShortcutChord("⌥⇧⌘1")).toEqual(["opt", "shift", "cmd", "1"]);
		expect(parseShortcutChord("⌘↵")).toEqual(["cmd", "enter"]);
		expect(parseShortcutChord("Ctrl+Shift+Down")).toEqual(["ctrl", "shift", "down"]);
		expect(parseShortcutChord("Ctrl++")).toEqual(["ctrl", "+"]);
		expect(parseShortcutChord("⌘-click")).toEqual(["cmd", "click"]);
		expect(parseShortcutChord("⌘/Ctrl + scroll")).toEqual(["cmd", "scroll"]);
		expect(parseShortcutChord("↑ ↓")).toEqual(["up", "down"]);
		expect(parseShortcutChord("[ ]")).toEqual(["[", "]"]);
		expect(parseShortcutChord("Esc")).toEqual(["Esc"]);
		expect(parseShortcutChord("/")).toEqual(["/"]);
	});

	it("renders vector SVG glyphs for macOS chords and preserves accessible semantic text", () => {
		const { container } = render(<ShortcutKeys chord="⌥⌘N" tone="ghost" size="xs" decorative={false} />);
		expect(container.querySelectorAll("[data-keycap]").length).toBe(3);
		expect(container.querySelector("[data-keycap='opt'] svg")).not.toBeNull();
		expect(container.querySelector("[data-keycap='cmd'] svg")).not.toBeNull();
		expect(container.textContent).toBe("⌥⌘N");

		const pc = render(<ShortcutKeys chord="Ctrl+Shift+M" tone="subtle" decorative={false} />);
		expect(pc.container.querySelectorAll("[data-keycap]").length).toBe(3);
		expect(pc.container.textContent).toBe("CtrlShiftM");
	});
});
