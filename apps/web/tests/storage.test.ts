import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inGuestView, setGuestView } from "../src/lib/guestView";
import { indexedDbName, readStorageBase, storageKey, storagePrefix } from "../src/lib/storage";
import { initialTheme } from "../src/lib/theme";
import { IndexedDbKeyStore } from "../src/nodes/identity";
import { keySettings, saveKeySettings } from "../src/nodes/keys";
import { LAYOUT_DEFAULTS, loadLayout, saveLayout } from "../src/nodes/layout";
import { NodeWorkspaces } from "../src/nodes/workspace/store";

function setMeta(name: string, content: string | null) {
	document.querySelectorAll(`meta[name="${name}"]`).forEach((node) => node.remove());
	if (content !== null) document.head.appendChild(Object.assign(document.createElement("meta"), { name, content }));
}
afterEach(() => {
	setMeta("pika-storage-base", null);
	setMeta("pika-base", null);
	localStorage.clear();
	sessionStorage.clear();
	document.documentElement.dataset.theme = "";
	document.documentElement.className = "";
});

describe("basePath multi-user browser storage", () => {
	it("resolves pika-storage-base ahead of pika-base and keeps root keys unprefixed", () => {
		expect([readStorageBase(), storagePrefix("/"), storageKey("pika-theme", "/"), indexedDbName("/")]).toEqual([
			"/",
			"",
			"pika-theme",
			"pika-nodes",
		]);
		setMeta("pika-base", "/pika/");
		expect([readStorageBase(), storageKey("pika-theme"), indexedDbName()]).toEqual(["/pika", "/pika:pika-theme", "pika-nodes:/pika"]);
		setMeta("pika-storage-base", "/u/alice/");
		expect([readStorageBase(), storagePrefix(), storageKey("pika-theme"), indexedDbName()]).toEqual([
			"/u/alice",
			"/u/alice:",
			"/u/alice:pika-theme",
			"pika-nodes:/u/alice",
		]);
	});
	it("isolates persisted preferences, node workspaces, keymaps, and IndexedDB names between /u/alice and /u/bob", () => {
		const seed = (
			base: string,
			theme: string,
			guest: boolean,
			layout: Parameters<typeof saveLayout>[0],
			binding: string,
			active: string,
		) => {
			setMeta("pika-storage-base", base);
			localStorage.setItem(storageKey("pika-theme"), theme);
			setGuestView(guest);
			saveLayout(layout);
			saveKeySettings(JSON.stringify({ bindings: { quickOpen: [binding] } }));
			new NodeWorkspaces("n1").setActive(active);
		};
		const snapshot = () => [
			initialTheme(),
			inGuestView(),
			loadLayout().rail,
			keySettings().keymap.bindings.get("quickOpen")?.[0]?.key,
			new IndexedDbKeyStore().dbName,
		];
		seed(
			"/u/alice",
			"dark",
			true,
			{ ...LAYOUT_DEFAULTS, railOpen: false, filesOpen: true, rail: 310, files: 360, sidebar: "changes", hidden: true, diffInline: true },
			"Cmd+O",
			"other",
		);
		seed(
			"/u/bob",
			"light",
			false,
			{ ...LAYOUT_DEFAULTS, railOpen: true, filesOpen: false, rail: 250, files: 280, sidebar: "files", hidden: false, diffInline: false },
			"Cmd+P",
			"place:repo",
		);
		expect([
			localStorage.getItem("/u/alice:pika-theme"),
			localStorage.getItem("/u/bob:pika-theme"),
			localStorage.getItem("pika-theme"),
		]).toEqual(["dark", "light", null]);
		expect(snapshot()).toEqual(["light", false, 250, "p", "pika-nodes:/u/bob"]);
		setMeta("pika-storage-base", "/u/alice");
		expect(snapshot()).toEqual(["dark", true, 310, "o", "pika-nodes:/u/alice"]);
	});
	it("executes public/boot.js with identical storage scope rules before React mounts", () => {
		const bootScript = readFileSync(resolve(process.cwd(), "public/boot.js"), "utf8");
		localStorage.setItem("pika-theme", "light");
		localStorage.setItem("/u/alice:pika-theme", "dark");
		setMeta("pika-base", "/ignored-when-storage-base-set");
		setMeta("pika-storage-base", "/u/alice/");
		new Function(bootScript)();
		expect(document.documentElement.dataset.theme).toBe("dark");
		setMeta("pika-storage-base", null);
		setMeta("pika-base", "/");
		new Function(bootScript)();
		expect(document.documentElement.dataset.theme).toBe("light");
	});
});
