import { describe, expect, it } from "vitest";
import { ACTIONS, buildKeymap, chordId, parseChord, RESERVED, terminalSafe } from "../src/nodes/keys";
import { PANE_ACTIONS } from "../src/nodes/panes/keys";

const idOf = (text: string) => chordId(parseChord(text)!);

describe.each([
	["macOS", true],
	["elsewhere", false],
] as const)("pane chords %s", (_, mac) => {
	const chordsOf = (spec: { mac: readonly string[]; other: readonly string[] }) => (mac ? spec.mac : spec.other);
	const pairs = () => PANE_ACTIONS.flatMap((s) => chordsOf(s).map((t) => [s.id, t] as const));

	it("parse, and are ones the terminal lets the page have", () => {
		for (const [id, text] of pairs()) {
			const chord = parseChord(text);
			expect([chord !== undefined, chord && terminalSafe(chord, mac)], `${id}: ${text}`).toEqual([true, true]);
		}
	});
	it("are in the page's registry, bound as given", () => {
		const keymap = buildKeymap(undefined, mac);
		for (const spec of PANE_ACTIONS) {
			expect(
				ACTIONS.some((a) => a.id === spec.id),
				spec.id,
			).toBe(true);
			expect(keymap.bindings.get(spec.id)!.map(chordId), spec.id).toEqual(chordsOf(spec).map(idOf));
		}
	});
	it("are not the browser's, and clash with no page action or each other", () => {
		const reserved = new Set((mac ? RESERVED.mac : RESERVED.other).map(idOf));
		const keymap = buildKeymap(undefined, mac);
		const paneIds = new Set<string>(PANE_ACTIONS.map((s) => s.id));
		const taken = new Set([...keymap.bindings].filter(([id]) => !paneIds.has(id)).flatMap(([, cs]) => cs.map(chordId)));
		expect(ACTIONS.length).toBeGreaterThan(0);
		const seen = new Set<string>();
		for (const [specId, text] of pairs()) {
			const id = idOf(text);
			expect([reserved.has(id), taken.has(id), seen.has(id)], `${specId}: ${text}`).toEqual([false, false, false]);
			seen.add(id);
		}
	});
});
