import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { NodeView } from "../src/nodes/client";
import type { AgentInfo } from "../src/nodes/contract";
import { KeysHelpContent } from "../src/nodes/KeysHelp";
import {
	ACTIONS,
	buildKeymap,
	chordId,
	focusOf,
	formatChord,
	KEYS_EXAMPLE,
	KEYS_KEY,
	type KeyEventLike,
	type KeyFocus,
	keymapFrom,
	matchChord,
	parseChord,
	RESERVED,
	resolveKey,
	saveKeySettings,
	terminalSafe,
} from "../src/nodes/keys";
import { railAgents } from "../src/nodes/workspace/AgentRail";
import { flatLayout, InboxTracker, layoutInbox, nextNeeding, stepKey } from "../src/nodes/workspace/inbox";
import { makeAgent, makeNodeView } from "./support/workspace";

const k = (value: string, mods: Partial<KeyEventLike> = {}): KeyEventLike => ({
	key: value,
	metaKey: false,
	ctrlKey: false,
	shiftKey: false,
	altKey: false,
	...mods,
});
const foc = (over: Partial<KeyFocus> = {}): KeyFocus => ({ terminal: false, text: false, diff: false, rail: false, ...over });
const M = { metaKey: true },
	C = { ctrlKey: true },
	S = { shiftKey: true },
	A = { altKey: true },
	MC = { ...M, ...C },
	CS = { ...C, ...S };
const nowhere = foc(),
	terminal = foc({ terminal: true }),
	text = foc({ text: true }),
	diff = foc({ text: true, diff: true });

afterEach(() => saveKeySettings(null));

describe("chords", () => {
	it("parse modifiers in any order and case, named keys, and refuse anything else", () => {
		expect([parseChord("cmd+ALT+down"), parseChord("Ctrl+Shift+P")]).toEqual([
			{ meta: true, ctrl: false, alt: true, shift: false, key: "ArrowDown" },
			{ meta: false, ctrl: true, alt: false, shift: true, key: "p" },
		]);
		for (const [raw, match] of [
			["?", { key: "?", shift: false }],
			["Shift+F7", { key: "F7", shift: true }],
			["Ctrl++", { ctrl: true, key: "+" }],
		] as const)
			expect(parseChord(raw)).toMatchObject(match);
		for (const bad of ["", "Cmd+", "Hyper+K", "Cmd+Cmd+K", "Cmd+Foo", "Shift+?"]) expect(parseChord(bad), bad).toBeUndefined();
	});

	it("write themselves the platform's way", () => {
		for (const [raw, mac, want] of [
			["Cmd+Alt+ArrowDown", true, "⌥⌘↓"],
			["Ctrl+Shift+ArrowDown", false, "Ctrl+Shift+Down"],
			["Cmd+\\", true, "⌘\\"],
		] as const)
			expect(formatChord(parseChord(raw)!, mac)).toBe(want);
		expect(chordId(parseChord("shift+ctrl+p")!)).toBe(chordId(parseChord("Ctrl+Shift+P")!));
	});

	it("match by character or by physical key, as Alt and Shift change the character", () => {
		for (const [chord, event, want] of [
			["Cmd+Alt+T", k("†", { ...M, ...A, code: "KeyT" }), true],
			["Ctrl+Shift+1", k("!", { ...CS, code: "Digit1" }), true],
			["Ctrl+Shift+\\", k("|", { ...CS, code: "Backslash" }), true],
			["?", k("?", S), true],
			["Cmd+P", k("p", { ...M, ...S }), false],
			["Cmd+P", k("p", C), false],
		] as const)
			expect(matchChord(parseChord(chord)!, event)).toBe(want);
	});
});

describe("the default keymap", () => {
	for (const mac of [true, false]) {
		const keymap = buildKeymap(undefined, mac),
			platform = mac ? "macOS" : "elsewhere";
		it(`has no conflicts and takes none of the browser's keys (${platform})`, () => {
			expect(keymap.problems).toEqual([]);
			const reserved = new Set((mac ? RESERVED.mac : RESERVED.other).map((c) => chordId(parseChord(c)!)));
			for (const spec of ACTIONS) {
				expect(keymap.bindings.get(spec.id)!.length, spec.id).toBeGreaterThan(0);
				for (const chord of keymap.bindings.get(spec.id)!) expect(reserved.has(chordId(chord)), `${spec.id} ${chordId(chord)}`).toBe(false);
			}
		});
		it(`binds every action that works in the terminal to a chord the terminal gives up (${platform})`, () => {
			for (const spec of ACTIONS.filter((item) => item.terminal)) {
				for (const chord of keymap.bindings.get(spec.id)!)
					expect(terminalSafe(chord, mac) || chordId(chord) === (mac ? "Cmd+K" : "Ctrl+K"), `${spec.id} ${chordId(chord)}`).toBe(true);
			}
		});
	}

	it("keeps readline's keys in the terminal, and only takes Cmd or Ctrl+Shift chords there", () => {
		const mac = buildKeymap(undefined, true),
			linux = buildKeymap(undefined, false);
		for (const [km, ev, want] of [
			[mac, k("k", { ...M, code: "KeyK" }), "commandPalette"],
			[mac, k("p", { ...M, code: "KeyP" }), "quickOpen"],
			[mac, k("f", { ...M, code: "KeyF" }), "find"],
			[linux, k("k", { ...C, code: "KeyK" }), "commandPalette"],
			[linux, k("P", { ...CS, code: "KeyP" }), "quickOpen"],
			[linux, k("p", { ...C, code: "KeyP" }), undefined],
			[linux, k("f", { ...C, code: "KeyF" }), undefined],
			[mac, k("/", { ...M, code: "Slash" }), undefined],
			[mac, k("w", { ...C, code: "KeyW" }), undefined],
			[linux, k("w", { ...A, code: "KeyW" }), undefined],
			[mac, k("w", { ...MC, code: "KeyW" }), "tab.close"],
			[linux, k("W", { ...CS, ...A, code: "KeyW" }), "tab.close"],
			[mac, k("ArrowRight", MC), "tab.next"],
			[mac, k("3", { ...MC, code: "Digit3" }), "tab.3"],
			[mac, k("T", { ...MC, ...S, code: "KeyT" }), "tab.reopen"],
		] as const)
			expect(resolveKey(km, ev, terminal)).toBe(want);
	});

	it("never takes a typed character in a text field, and keeps diff keys to diffs and find to the terminal", () => {
		const mac = buildKeymap(undefined, true);
		for (const [ev, focus, want] of [
			[k("?", S), nowhere, "help"],
			[k("?", S), text, undefined],
			[k("/", M), text, undefined],
			[k("w", C), text, undefined],
			[k("w", MC), text, "tab.close"],
			[k("F7"), diff, "diff.next"],
			[k("F7", S), diff, "diff.previous"],
			[k("F7"), text, undefined],
			[k("ArrowDown", A), text, undefined],
			[k("f", M), text, undefined],
			[k("ArrowDown", MC), text, "pane.next"],
			[k("ArrowDown", { ...M, ...A }), text, undefined],
		] as const)
			expect(resolveKey(mac, ev, focus)).toBe(want);
	});
});

describe("rebinding", () => {
	it("applies valid bindings, and reports refused ones while keeping their defaults", () => {
		const keymap = buildKeymap(
			{
				bindings: {
					"pane.next": "Cmd+Alt+N",
					"diff.next": ["F8", "Alt+N"],
					"tab.close": [],
					"pane.previous": "Cmd+W",
					"files.toggle": "Cmd+Banana",
					"no.such": "F9",
					find: 3,
				},
				colour: "red",
			},
			true,
		);
		expect([
			(["pane.next", "diff.next", "tab.close", "pane.previous", "files.toggle"] as const).map((id) =>
				keymap.bindings.get(id)!.map(chordId),
			),
			[...keymap.custom].sort(),
			resolveKey(keymap, k("˜", { ...M, ...A, code: "KeyN" }), nowhere),
			resolveKey(keymap, k("ArrowDown", MC), nowhere),
		]).toEqual([
			[["Cmd+Alt+N"], ["F8", "Alt+N"], [], ["Cmd+Ctrl+ArrowUp"], ["Cmd+\\"]],
			["diff.next", "pane.next", "tab.close"],
			"pane.next",
			undefined,
		]);
		const messages = keymap.problems.map((p) => p.message).join("\n");
		for (const pat of [
			/Unknown setting "colour"/,
			/⌘W belongs to the browser/,
			/"Cmd\+Banana" is not a chord/,
			/Unknown action "no.such"/,
			/Find in the terminal: give a chord/,
		])
			expect(messages).toMatch(pat);
	});

	it("gives a contested chord to the rebound action, and reports the one that lost it", () => {
		const keymap = buildKeymap({ bindings: { "terminal.new": "Cmd+Ctrl+ArrowDown" } }, true);
		expect([
			keymap.bindings.get("terminal.new")!.map(chordId),
			keymap.bindings.get("pane.next"),
			buildKeymap({ bindings: { "diff.next": "Cmd+F" } }, true).problems,
		]).toEqual([["Cmd+Ctrl+ArrowDown"], [], []]);
		expect(keymap.problems).toEqual([
			{
				action: "pane.next",
				message:
					'⌃⌘↓ is bound to both "New terminal in this worktree" and "Next agent in the list"; "New terminal in this worktree" keeps it.',
			},
		]);
	});

	it("falls back to the defaults on unreadable JSON, and stores what it is given", () => {
		const broken = keymapFrom("{nope", true);
		expect(broken.problems[0]!.message).toMatch(/not JSON/);
		expect([broken.bindings.get("pane.next")!.map(chordId), keymapFrom(KEYS_EXAMPLE, true).problems]).toEqual([["Cmd+Ctrl+ArrowDown"], []]);
		saveKeySettings('{"bindings":{"help":"F1"}}');
		const saved = localStorage.getItem(KEYS_KEY);
		saveKeySettings(null);
		expect([saved, localStorage.getItem(KEYS_KEY)]).toEqual(['{"bindings":{"help":"F1"}}', null]);
	});
});

describe("where focus is", () => {
	it("tells the terminal, text, the editor, and a diff apart", () => {
		document.body.innerHTML = `<div id="term-host" data-terminal-host=""><textarea id="term"></textarea></div><input id="field" /><div data-diff-view=""><div class="monaco-editor"><div id="code"></div></div><button id="next"></button></div><button id="plain"></button><aside data-agent-list=""><button id="row" data-sidebar-row="r"></button><input id="filter" /></aside>`;
		for (const [id, want] of [
			["term", terminal],
			["term-host", terminal],
			["field", text],
			["code", diff],
			["next", foc({ diff: true })],
			["row", foc({ rail: true })],
			["filter", foc({ text: true, rail: true })],
			["plain", nowhere],
			[null, nowhere],
		] as const)
			expect(focusOf(id ? document.getElementById(id) : null)).toEqual(want);
		document.body.innerHTML = "";
	});
});

describe("moving between panes", () => {
	const agent = (id: string, runState: AgentInfo["runState"] = "idle") => makeAgent(id, { cwd: "/", runState });
	const view = (id: string, ready: boolean, agents: AgentInfo[]) => makeNodeView(id, agents, { ready });
	const nodes = [
		view("a", true, [agent("a1"), agent("a2", "waiting_approval")]),
		view("off", false, [agent("x")]),
		view("b", true, [agent("b1", "running"), agent("b2", "waiting_approval")]),
	];
	const layoutOf = (list: NodeView[]) => {
		const entries = railAgents(list, () => "/");
		return layoutInbox(entries, new InboxTracker().observe(entries, 10).placements);
	};

	it("follows the rail: agents needing the user first across nodes, then the rest, offline nodes' last known agents too", () => {
		expect(flatLayout(layoutOf(nodes))).toEqual(["a\nagent:a2", "b\nagent:b2", "b\nagent:b1", "a\nagent:a1", "off\nagent:x"]);
	});

	it("steps forward and back with wrapping, and from nothing to the ends", () => {
		const order = flatLayout(layoutOf(nodes));
		for (const [list, cur, delta, want] of [
			[order, "a\nagent:a1", 1, "off\nagent:x"],
			[order, "off\nagent:x", 1, "a\nagent:a2"],
			[order, "a\nagent:a2", -1, "off\nagent:x"],
			[order, undefined, 1, "a\nagent:a2"],
			[order, undefined, -1, "off\nagent:x"],
			[[], "a\nagent:a1", 1, undefined],
		] as const)
			expect(stepKey(list, cur, delta)).toBe(want);
	});

	it("jumps to the next agent needing the user after the one on screen, never to itself", () => {
		const layout = layoutOf(nodes);
		for (const [cur, want] of [
			["a\nagent:a2", "b\nagent:b2"],
			["b\nagent:b2", "a\nagent:a2"],
			[undefined, "a\nagent:a2"],
		] as const)
			expect(nextNeeding(layout, cur)).toBe(want);
		expect(nextNeeding(layoutOf([view("a", true, [agent("a1"), agent("a2", "waiting_approval")])]), "a\nagent:a2")).toBeUndefined();
	});
});

describe("the shortcuts overlay", () => {
	const q = <T extends Element = HTMLElement>(sel: string) => document.body.querySelector<T>(sel);
	const click = (sel: string) => fireEvent.click(q(sel)!);
	const change = (sel: string, value: string) => fireEvent.change(q(sel)!, { target: { value } });

	it("lists every action, and shows and saves rebindings with their problems", () => {
		render(<KeysHelpContent />);
		for (const spec of ACTIONS) expect(q(`[data-key-action='${spec.id}']`), spec.id).not.toBeNull();
		expect(q("[data-keys-problems]")).toBeNull();

		click("[data-keys-edit]");
		const payload = '{"bindings":{"pane.next":"F2","pane.previous":"F2"}}';
		change("[data-keys-editor]", payload);
		expect(q("[data-keys-problems]")!.textContent).toMatch(/F2 is bound to both/);
		click("[data-keys-save]");
		expect([localStorage.getItem(KEYS_KEY), Boolean(screen.getByText(/Some key settings were not applied/))]).toEqual([payload, true]);
		expect([q("[data-key-custom='pane.next']"), q("[data-reset-key='pane.next']")]).not.toContain(null);

		click("[data-keys-edit]");
		click("[data-keys-reset]");
		expect([localStorage.getItem(KEYS_KEY), q("[data-keys-problems]")]).toEqual([null, null]);
	});

	it("supports inline click-to-record capture, Escape cancellation, single-row reset, and live filtering", () => {
		render(<KeysHelpContent />);
		click("[data-record-key='pane.next']");
		expect(q("[data-keys-recording='pane.next']")).not.toBeNull();
		fireEvent.keyDown(window, { key: "Escape" });
		expect([q("[data-keys-recording]"), localStorage.getItem(KEYS_KEY)]).toEqual([null, null]);

		click("[data-record-key='pane.next']");
		fireEvent.keyDown(window, { key: "F3" });
		expect([
			q("[data-keys-recording]"),
			JSON.parse(localStorage.getItem(KEYS_KEY) ?? "{}"),
			q("[data-key-custom='pane.next']") !== null,
		]).toEqual([null, { bindings: { "pane.next": "F3" } }, true]);

		click("[data-reset-key='pane.next']");
		expect([localStorage.getItem(KEYS_KEY), q("[data-key-custom='pane.next']")]).toEqual([null, null]);

		change("[data-keys-filter]", "settings");
		expect([q("[data-key-action='settings']") !== null, q("[data-key-action='pane.next']")]).toEqual([true, null]);
	});
});
