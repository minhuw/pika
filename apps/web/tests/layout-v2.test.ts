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

const memoryStorage = () => {
	const store = new Map<string, string>();
	return { store, getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
};
const loadStored = (raw: unknown) => {
	const s = memoryStorage();
	s.store.set(LAYOUT_KEY, typeof raw === "string" ? raw : JSON.stringify(raw));
	return loadLayout(s);
};
const key = (value: string, mods: Partial<KeyEventLike> = {}): KeyEventLike => ({
	key: value,
	metaKey: false,
	ctrlKey: false,
	shiftKey: false,
	altKey: false,
	...mods,
});
const focuses: KeyFocus[] = [
	{ terminal: false, text: false, diff: false, rail: false },
	{ terminal: false, text: true, diff: false, rail: false },
	{ terminal: true, text: false, diff: false, rail: false },
];

describe("Workspace v2 layout persistence", () => {
	it("exposes default values and pane bounds", () => {
		expect(LAYOUT_DEFAULTS).toEqual({
			rail: null,
			railOpen: true,
			files: 300,
			filesOpen: true,
			hidden: false,
			sidebar: "files",
			diffInline: false,
			highlightsOpen: false,
			usageStripOpen: true,
			companionOpen: true,
			majorMode: "agent",
			domain: "agents",
			botHomeOpen: true,
			expandedBots: [],
		});
		expect(LAYOUT_BOUNDS).toEqual({ rail: [184, 500], files: [200, 720] });
	});

	it("fills defaults for omitted fields when loading partial stored blobs", () => {
		const partial = {
			rail: 340,
			railOpen: false,
			files: 420,
			filesOpen: false,
			hidden: true,
			sidebar: "changes" as const,
			diffInline: true,
		};
		expect(loadStored(partial)).toEqual({
			...partial,
			highlightsOpen: false,
			usageStripOpen: true,
			companionOpen: true,
			majorMode: "agent",
			domain: "agents",
			botHomeOpen: true,
			expandedBots: [],
		});
	});

	it("saves and reloads a full NodesLayout", () => {
		const storage = memoryStorage();
		const layout: NodesLayout = {
			...LAYOUT_DEFAULTS,
			rail: 260,
			railOpen: true,
			files: 310,
			filesOpen: false,
			hidden: true,
			sidebar: "changes",
			diffInline: false,
		};
		saveLayout(layout, storage);
		expect(loadLayout(storage)).toEqual(layout);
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
		expect(
			loadStored({
				rail: 300,
				railOpen: false,
				highlightsOpen: "yes",
				usageStripOpen: "no",
				companionOpen: 0,
				majorMode: "vim",
				domain: "dashboard",
			}),
		).toEqual({
			...LAYOUT_DEFAULTS,
			rail: 300,
			railOpen: false,
			highlightsOpen: false,
			companionOpen: true,
			majorMode: "agent",
			domain: "agents",
		});
		expect(loadStored({ highlightsOpen: null, companionOpen: {}, majorMode: "CODE", domain: "PIKA" })).toEqual(LAYOUT_DEFAULTS);
	});

	it("defaults the usage strip to shown for stored layouts written before it and persists a collapse", () => {
		expect(loadStored({ rail: 300, highlightsOpen: true }).usageStripOpen).toBe(true);
		expect(loadStored({ usageStripOpen: false }).usageStripOpen).toBe(false);
		const storage = memoryStorage();
		saveLayout({ ...LAYOUT_DEFAULTS, usageStripOpen: false }, storage);
		expect(loadLayout(storage).usageStripOpen).toBe(false);
		saveLayout({ ...LAYOUT_DEFAULTS, usageStripOpen: true }, storage);
		expect(loadLayout(storage).usageStripOpen).toBe(true);
	});

	it("handles non-object JSON blobs, corrupt JSON, and throwing storage gracefully", () => {
		for (const raw of ["[]", "null", "42", '"agent"', "{broken"]) expect(loadStored(raw), raw).toEqual(LAYOUT_DEFAULTS);
		const throwing = {
			getItem: () => {
				throw new Error("blocked");
			},
			setItem: () => {
				throw new Error("quota");
			},
		};
		expect(loadLayout(throwing)).toEqual(LAYOUT_DEFAULTS);
		expect(() => saveLayout(LAYOUT_DEFAULTS, throwing)).not.toThrow();
	});

	it("keeps exported union lists aligned with MajorMode and ShellDomain", () => {
		const modes: readonly MajorMode[] = MAJOR_MODE_VALUES,
			domains: readonly ShellDomain[] = SHELL_DOMAIN_VALUES;
		expect([modes, domains]).toEqual([
			["agent", "code", "writing", "browser", "desktop"],
			["agents", "conversations", "bots", "chatrooms", "pika", "fleet"],
		]);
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
		"usage.toggle",
	];
	const modeIds: readonly ActionId[] = ["mode.agent", "mode.code", "mode.writing", "mode.browser", "mode.desktop"];
	const optShiftCmd = { metaKey: true, altKey: true, shiftKey: true },
		ctrlCmd = { metaKey: true, ctrlKey: true },
		ctrlShift = { ctrlKey: true, shiftKey: true };

	it("registers the v2 actions with unique IDs and zero collisions on macOS and non-macOS", () => {
		expect(new Set(ACTIONS.map((s) => s.id)).size).toBe(ACTIONS.length);
		for (const id of V2_ACTIONS) {
			const spec = ACTIONS.find((item) => item.id === id);
			expect(spec, id).toBeDefined();
			expect(spec!.label.length, id).toBeGreaterThan(0);
		}
		for (const mac of [true, false]) {
			const keymap = buildKeymap(undefined, mac),
				platform = mac ? "macOS" : "elsewhere";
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
					for (const other of existing)
						expect(
							other.only !== undefined && spec.only !== undefined && other.only !== spec.only,
							`${platform}: collision on ${cid} between ${other.id} and ${spec.id}`,
						).toBe(true);
					owners.set(cid, [...existing, spec]);
				}
			}
			for (const id of V2_ACTIONS)
				for (const chord of keymap.bindings.get(id) ?? [])
					expect(terminalSafe(chord, mac), `${platform}:${id}:${chordId(chord)} should be terminal-safe`).toBe(true);
		}
	});

	it.each<{ label: string; mac: boolean; formatted: readonly [ActionId, string][]; events: readonly [ActionId, KeyEventLike][] }>([
		{
			label: "macOS",
			mac: true,
			formatted: [
				["mode.agent", "⌥⇧⌘1"],
				["mode.desktop", "⌥⇧⌘5"],
				["companion.toggle", "⌃⌘\\"],
				["highlights.toggle", "⌃⌘H"],
				["usage.toggle", "⌘J"],
			],
			events: [
				["mode.switcher", key("m", { ...ctrlCmd, code: "KeyM" })],
				...modeIds.map((id, i): [ActionId, KeyEventLike] => [
					id,
					key(["⁄", "€", "‹", "›", "ﬁ"][i]!, { ...optShiftCmd, code: `Digit${i + 1}` }),
				]),
				["companion.toggle", key("\\", { ...ctrlCmd, code: "Backslash" })],
				["highlights.toggle", key("h", { ...ctrlCmd, code: "KeyH" })],
				["usage.toggle", key("j", { metaKey: true, code: "KeyJ" })],
			],
		},
		{
			label: "non-macOS",
			mac: false,
			formatted: [
				["mode.agent", "Ctrl+Shift+F1"],
				["mode.desktop", "Ctrl+Shift+F5"],
				["companion.toggle", "Ctrl+Shift+L"],
				["highlights.toggle", "Ctrl+Alt+Shift+H"],
				["usage.toggle", "Ctrl+Alt+Shift+J"],
			],
			events: [
				["mode.switcher", key("M", { ...ctrlShift, altKey: true, code: "KeyM" })],
				...modeIds.map((id, i): [ActionId, KeyEventLike] => [id, key(`F${i + 1}`, ctrlShift)]),
				["companion.toggle", key("L", { ...ctrlShift, code: "KeyL" })],
				["highlights.toggle", key("H", { ...ctrlShift, altKey: true, code: "KeyH" })],
				["usage.toggle", key("J", { ...ctrlShift, altKey: true, code: "KeyJ" })],
			],
		},
	])("resolves Major Mode and Minor Mode shortcuts across normal, text, and terminal focus on $label", ({ mac, formatted, events }) => {
		const keymap = buildKeymap(undefined, mac);
		for (const [id, text] of formatted) expect(formatChord(keymap.bindings.get(id)![0]!, mac)).toBe(text);
		for (const focus of focuses) for (const [expected, event] of events) expect(resolveKey(keymap, event, focus), expected).toBe(expected);
	});

	it("allows rebinding v2 actions and still blocks browser-reserved chords", () => {
		const rebound = buildKeymap({ bindings: { "mode.agent": "Cmd+Ctrl+A", "mode.code": "Cmd+2" } }, true);
		expect([
			rebound.bindings.get("mode.agent")!.map(chordId),
			rebound.bindings.get("mode.code")!.map(chordId),
			rebound.problems.length,
		]).toEqual([["Cmd+Ctrl+A"], ["Cmd+Alt+Shift+2"], 1]);
		expect(rebound.problems[0]!.message).toMatch(/⌘2 belongs to the browser/);
	});
});

describe("Workspace chrome CSS rules", () => {
	it("wires desktop chrome utilities onto styles.css single-source tokens without redundant --ws-* aliases or .ui-button overrides", () => {
		const css = readFileSync(resolve(process.cwd(), "src/nodes/chrome/workspace.css"), "utf8");
		expect(css).not.toMatch(/--ws-[a-z0-9-]+\s*:/);
		expect(css).not.toContain(".ui-button");
		for (const rule of [
			".ws-shell",
			".ws-inset-sheet",
			".ws-float-card",
			".ws-nav-row",
			".ws-transition",
			".ws-working-ring",
			".ws-row",
			"prefers-reduced-motion: reduce",
		]) {
			expect(css, rule).toContain(rule);
		}
	});
});
