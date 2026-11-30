import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inGuestView, setGuestView } from "../src/lib/guestView";
import { indexedDbName, readStorageBase, storageKey, storagePrefix } from "../src/lib/storage";
import { initialTheme } from "../src/lib/theme";
import { IndexedDbKeyStore } from "../src/nodes/identity";
import { keySettings, saveKeySettings } from "../src/nodes/keys";
import { loadLayout, saveLayout } from "../src/nodes/layout";
import { NodeWorkspaces } from "../src/nodes/workspace/store";

function setMeta(name: string, content: string | null) {
	document.querySelectorAll(`meta[name="${name}"]`).forEach((node) => node.remove());
	if (content === null) return;
	const meta = document.createElement("meta");
	meta.name = name;
	meta.content = content;
	document.head.appendChild(meta);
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
		expect(readStorageBase()).toBe("/");
		expect(storagePrefix("/")).toBe("");
		expect(storageKey("pika-theme", "/")).toBe("pika-theme");
		expect(indexedDbName("/")).toBe("pika-nodes");

		setMeta("pika-base", "/pika/");
		expect(readStorageBase()).toBe("/pika");
		expect(storageKey("pika-theme")).toBe("/pika:pika-theme");
		expect(indexedDbName()).toBe("pika-nodes:/pika");

		// Desktop / multi-user storage scope takes precedence over router base.
		setMeta("pika-storage-base", "/u/alice/");
		expect(readStorageBase()).toBe("/u/alice");
		expect(storagePrefix()).toBe("/u/alice:");
		expect(storageKey("pika-theme")).toBe("/u/alice:pika-theme");
		expect(indexedDbName()).toBe("pika-nodes:/u/alice");
	});

	it("isolates persisted preferences, node workspaces, keymaps, and IndexedDB names between /u/alice and /u/bob", () => {
		setMeta("pika-storage-base", "/u/alice");
		localStorage.setItem(storageKey("pika-theme"), "dark");
		setGuestView(true);
		saveLayout({ railOpen: false, filesOpen: true, rail: 310, files: 360, sidebar: "changes", hidden: true, diffInline: true });
		saveKeySettings(JSON.stringify({ bindings: { quickOpen: ["Cmd+O"] } }));
		const aliceWs = new NodeWorkspaces("n1");
		aliceWs.setActive("other");

		setMeta("pika-storage-base", "/u/bob");
		localStorage.setItem(storageKey("pika-theme"), "light");
		setGuestView(false);
		saveLayout({ railOpen: true, filesOpen: false, rail: 250, files: 280, sidebar: "files", hidden: false, diffInline: false });
		saveKeySettings(JSON.stringify({ bindings: { quickOpen: ["Cmd+P"] } }));
		const bobWs = new NodeWorkspaces("n1");
		bobWs.setActive("place:repo");

		expect(localStorage.getItem("/u/alice:pika-theme")).toBe("dark");
		expect(localStorage.getItem("/u/bob:pika-theme")).toBe("light");
		expect(localStorage.getItem("pika-theme")).toBeNull();

		expect(initialTheme()).toBe("light");
		expect(inGuestView()).toBe(false);
		expect(loadLayout().rail).toBe(250);
		expect(keySettings().keymap.bindings.get("quickOpen")?.[0]?.key).toBe("p");
		expect(new IndexedDbKeyStore().dbName).toBe("pika-nodes:/u/bob");

		setMeta("pika-storage-base", "/u/alice");
		expect(initialTheme()).toBe("dark");
		expect(inGuestView()).toBe(true);
		expect(loadLayout().rail).toBe(310);
		expect(keySettings().keymap.bindings.get("quickOpen")?.[0]?.key).toBe("o");
		expect(new IndexedDbKeyStore().dbName).toBe("pika-nodes:/u/alice");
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
