import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	ACTIONS,
	type ActionId,
	buildKeymap,
	chordId,
	formatChord,
	type KeyEventLike,
	type KeyFocus,
	parseChord,
	RESERVED,
	resolveKey,
	terminalSafe,
} from "../src/nodes/keys";
import {
	LAYOUT_BOUNDS,
	LAYOUT_DEFAULTS,
	LAYOUT_KEY,
	loadLayout,
	MAJOR_MODE_VALUES,
	type MajorMode,
	type NodesLayout,
	SHELL_DOMAIN_VALUES,
	type ShellDomain,
	saveLayout,
} from "../src/nodes/layout";

function memoryStorage() {
	const store = new Map<string, string>();
	return {
		store,
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => void store.set(key, value),
	};
}

const key = (value: string, mods: Partial<KeyEventLike> = {}): KeyEventLike => ({
	key: value,
	metaKey: false,
	ctrlKey: false,
	shiftKey: false,
	altKey: false,
	...mods,
});

const nowhere: KeyFocus = { terminal: false, text: false, diff: false, rail: false };
const textFocus: KeyFocus = { terminal: false, text: true, diff: false, rail: false };
const terminalFocus: KeyFocus = { terminal: true, text: false, diff: false, rail: false };

describe("Workspace v2 layout persistence & migration", () => {
	it("exposes v2 default values while keeping v1 defaults and pane bounds intact", () => {
		expect(LAYOUT_DEFAULTS).toEqual({
			rail: 280,
			railOpen: true,
			files: 300,
			filesOpen: true,
			hidden: false,
			sidebar: "files",
			diffInline: false,
			highlightsOpen: false,
			companionOpen: true,
			majorMode: "agent",
			domain: "agents",
		});
		expect(LAYOUT_BOUNDS).toEqual({
			rail: [220, 500],
			files: [200, 720],
		});
	});

	it("migrates legacy v1 persisted blobs without losing any v1 preferences", () => {
		const storage = memoryStorage();
		const legacyV1 = {
			rail: 340,
			railOpen: false,
			files: 420,
			filesOpen: false,
			hidden: true,
			sidebar: "changes" as const,
			diffInline: true,
		};
		storage.store.set(LAYOUT_KEY, JSON.stringify(legacyV1));

		expect(loadLayout(storage)).toEqual({
			...legacyV1,
			highlightsOpen: false,
			companionOpen: true,
			majorMode: "agent",
			domain: "agents",
		});

		// Legacy `"workspaces"` domain migrates transparently to `"agents"`.
		storage.store.set(LAYOUT_KEY, JSON.stringify({ domain: "workspaces" }));
		expect(loadLayout(storage).domain).toBe("agents");
	});

	it("accepts v1-shaped inputs in saveLayout and fills v2 defaults on load", () => {
		const storage = memoryStorage();
		saveLayout(
			{
				rail: 260,
				railOpen: true,
				files: 310,
				filesOpen: false,
				hidden: true,
				sidebar: "changes",
				diffInline: false,
			},
			storage,
		);

		expect(loadLayout(storage)).toEqual({
			rail: 260,
			railOpen: true,
			files: 310,
			filesOpen: false,
			hidden: true,
			sidebar: "changes",
			diffInline: false,
			highlightsOpen: false,
			companionOpen: true,
			majorMode: "agent",
			domain: "agents",
		});
	});

	it("round-trips every valid v2 majorMode, domain, and boolean toggle", () => {
		const storage = memoryStorage();
		for (const majorMode of MAJOR_MODE_VALUES) {
			for (const domain of SHELL_DOMAIN_VALUES) {
				const layout: NodesLayout = {
					...LAYOUT_DEFAULTS,
					highlightsOpen: majorMode !== "agent",
					companionOpen: domain === "agents",
					majorMode,
					domain,
				};
				saveLayout(layout, storage);
				expect(loadLayout(storage)).toEqual(layout);
			}
		}
	});

	it("falls back to safe defaults for invalid or wrong-typed v2 field values", () => {
		const storage = memoryStorage();
		storage.store.set(
			LAYOUT_KEY,
			JSON.stringify({
				rail: 300,
				railOpen: false,
				highlightsOpen: "yes",
				companionOpen: 0,
				majorMode: "vim",
				domain: "dashboard",
			}),
		);

		expect(loadLayout(storage)).toEqual({
			...LAYOUT_DEFAULTS,
			rail: 300,
			railOpen: false,
			highlightsOpen: false,
			companionOpen: true,
			majorMode: "agent",
			domain: "agents",
		});

		// Case-sensitive enum checks and null/object payloads must also fall back.
		storage.store.set(
			LAYOUT_KEY,
			JSON.stringify({
				highlightsOpen: null,
				companionOpen: {},
				majorMode: "CODE",
				domain: "PIKA",
			}),
		);
		expect(loadLayout(storage)).toEqual(LAYOUT_DEFAULTS);
	});

	it("handles non-object JSON blobs, corrupt JSON, and throwing storage gracefully", () => {
		const storage = memoryStorage();
		for (const raw of ["[]", "null", "42", '"agent"', "{broken"]) {
			storage.store.set(LAYOUT_KEY, raw);
			expect(loadLayout(storage), raw).toEqual(LAYOUT_DEFAULTS);
		}

		const throwingStorage = {
			getItem: () => {
				throw new Error("blocked");
			},
			setItem: () => {
				throw new Error("quota");
			},
		};
		expect(loadLayout(throwingStorage)).toEqual(LAYOUT_DEFAULTS);
		expect(() => saveLayout(LAYOUT_DEFAULTS, throwingStorage)).not.toThrow();
	});

	it("keeps exported union lists aligned with MajorMode and ShellDomain", () => {
		const modes: readonly MajorMode[] = MAJOR_MODE_VALUES;
		const domains: readonly ShellDomain[] = SHELL_DOMAIN_VALUES;
		expect(modes).toEqual(["agent", "code", "writing", "browser", "desktop"]);
		expect(domains).toEqual(["agents", "conversations", "chatrooms", "pika"]);
	});
});

describe("Workspace v2 Major Mode & Minor Mode keybindings", () => {
	const V2_ACTIONS: readonly ActionId[] = [
		"mode.switcher",
		"mode.agent",
		"mode.code",
		"mode.writing",
		"mode.browser",
		"mode.desktop",
		"companion.toggle",
		"highlights.toggle",
	];

	it("registers all 7 v2 actions with unique IDs and zero collisions on macOS and non-macOS", () => {
		const ids = ACTIONS.map((spec) => spec.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const id of V2_ACTIONS) {
			const spec = ACTIONS.find((item) => item.id === id);
			expect(spec, id).toBeDefined();
			expect(spec!.label.length, id).toBeGreaterThan(0);
		}

		for (const mac of [true, false]) {
			const keymap = buildKeymap(undefined, mac);
			const platform = mac ? "macOS" : "elsewhere";
			expect(keymap.problems, platform).toEqual([]);

			const reserved = new Set((mac ? RESERVED.mac : RESERVED.other).map((text) => chordId(parseChord(text)!)));
			const owners = new Map<string, (typeof ACTIONS)[number][]>();

			for (const spec of ACTIONS) {
				const chords = keymap.bindings.get(spec.id) ?? [];
				expect(chords.length, `${platform}:${spec.id}`).toBeGreaterThan(0);
				for (const chord of chords) {
					const cid = chordId(chord);
					expect(reserved.has(cid), `${platform}:${spec.id}:${cid} is reserved`).toBe(false);
					const existing = owners.get(cid) ?? [];
					for (const other of existing) {
						const mutuallyExclusive = other.only !== undefined && spec.only !== undefined && other.only !== spec.only;
						expect(mutuallyExclusive, `${platform}: collision on ${cid} between ${other.id} and ${spec.id}`).toBe(true);
					}
					owners.set(cid, [...existing, spec]);
				}
			}

			for (const id of V2_ACTIONS) {
				for (const chord of keymap.bindings.get(id) ?? []) {
					expect(terminalSafe(chord, mac), `${platform}:${id}:${chordId(chord)} should be terminal-safe`).toBe(true);
				}
			}
		}
	});

	it("resolves Major Mode and Minor Mode shortcuts across normal, text, and terminal focus on macOS", () => {
		const mac = buildKeymap(undefined, true);
		expect(formatChord(mac.bindings.get("mode.agent")![0]!, true)).toBe("⌥⇧⌘1");
		expect(formatChord(mac.bindings.get("mode.desktop")![0]!, true)).toBe("⌥⇧⌘5");
		expect(formatChord(mac.bindings.get("companion.toggle")![0]!, true)).toBe("⌃⌘\\");
		expect(formatChord(mac.bindings.get("highlights.toggle")![0]!, true)).toBe("⌃⌘H");

		// Option+Shift+Cmd+digit produces a transformed character on macOS, so physical Digit code must match.
		const modeEvents: readonly [ActionId, KeyEventLike][] = [
			["mode.switcher", key("m", { metaKey: true, ctrlKey: true, code: "KeyM" })],
			["mode.agent", key("⁄", { metaKey: true, altKey: true, shiftKey: true, code: "Digit1" })],
			["mode.code", key("€", { metaKey: true, altKey: true, shiftKey: true, code: "Digit2" })],
			["mode.writing", key("‹", { metaKey: true, altKey: true, shiftKey: true, code: "Digit3" })],
			["mode.browser", key("›", { metaKey: true, altKey: true, shiftKey: true, code: "Digit4" })],
			["mode.desktop", key("ﬁ", { metaKey: true, altKey: true, shiftKey: true, code: "Digit5" })],
			["companion.toggle", key("\\", { metaKey: true, ctrlKey: true, code: "Backslash" })],
			["highlights.toggle", key("h", { metaKey: true, ctrlKey: true, code: "KeyH" })],
		];

		for (const focus of [nowhere, textFocus, terminalFocus]) {
			for (const [expected, event] of modeEvents) {
				expect(resolveKey(mac, event, focus), expected).toBe(expected);
			}
		}
	});

	it("resolves Major Mode and Minor Mode shortcuts across normal, text, and terminal focus on non-macOS", () => {
		const other = buildKeymap(undefined, false);
		expect(formatChord(other.bindings.get("mode.agent")![0]!, false)).toBe("Ctrl+Shift+F1");
		expect(formatChord(other.bindings.get("mode.desktop")![0]!, false)).toBe("Ctrl+Shift+F5");
		expect(formatChord(other.bindings.get("companion.toggle")![0]!, false)).toBe("Ctrl+Shift+L");
		expect(formatChord(other.bindings.get("highlights.toggle")![0]!, false)).toBe("Ctrl+Alt+Shift+H");

		const modeEvents: readonly [ActionId, KeyEventLike][] = [
			["mode.switcher", key("M", { ctrlKey: true, shiftKey: true, altKey: true, code: "KeyM" })],
			["mode.agent", key("F1", { ctrlKey: true, shiftKey: true })],
			["mode.code", key("F2", { ctrlKey: true, shiftKey: true })],
			["mode.writing", key("F3", { ctrlKey: true, shiftKey: true })],
			["mode.browser", key("F4", { ctrlKey: true, shiftKey: true })],
			["mode.desktop", key("F5", { ctrlKey: true, shiftKey: true })],
			["companion.toggle", key("L", { ctrlKey: true, shiftKey: true, code: "KeyL" })],
			["highlights.toggle", key("H", { ctrlKey: true, shiftKey: true, altKey: true, code: "KeyH" })],
		];

		for (const focus of [nowhere, textFocus, terminalFocus]) {
			for (const [expected, event] of modeEvents) {
				expect(resolveKey(other, event, focus), expected).toBe(expected);
			}
		}
	});

	it("allows rebinding v2 actions and still blocks browser-reserved chords", () => {
		const rebound = buildKeymap({ bindings: { "mode.agent": "Cmd+Ctrl+A", "mode.code": "Cmd+2" } }, true);
		expect(rebound.bindings.get("mode.agent")!.map(chordId)).toEqual(["Cmd+Ctrl+A"]);
		expect(rebound.bindings.get("mode.code")!.map(chordId)).toEqual(["Cmd+Alt+Shift+2"]);
		expect(rebound.problems).toHaveLength(1);
		expect(rebound.problems[0]!.message).toMatch(/⌘2 belongs to the browser/);
	});
});

describe("Workspace v2 chrome CSS tokens", () => {
	it("defines light and dark v2 recessed-shell tokens while preserving existing workspace rules", () => {
		const css = readFileSync(resolve(process.cwd(), "src/nodes/chrome/workspace.css"), "utf8");
		for (const token of [
			"--ws-shell",
			"--ws-inset",
			"--ws-inset-shadow",
			"--ws-subtle",
			"--ws-hover",
			"--ws-active",
			"--ws-float-shadow",
		]) {
			const matches = css.match(new RegExp(`${token}:`, "g")) ?? [];
			expect(matches.length, `${token} should be defined in both light and dark scopes`).toBe(2);
		}
		for (const utility of [".ws-shell", ".ws-inset-sheet", ".ws-float-card", ".ws-ghost", ".ws-nav-row", ".ws-transition"]) {
			expect(css, utility).toContain(utility);
		}
		for (const preserved of [".ws-working-ring", ".ws-row", "prefers-reduced-motion: reduce", "[data-workspace] .ui-button"]) {
			expect(css, preserved).toContain(preserved);
		}
	});
});
