import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { HOST_CONFIG_KEY } from "../config.ts";
import { CREDENTIALS, type CredentialsRegistry } from "../credentials.ts";
import pikaExtension from "../index.ts";
import { TOKEN } from "./support/ingest-server.ts";
import { startSession, Workspace } from "./support/runtime.ts";
import { ScriptedUI } from "./support/ui.ts";

let workspace: Workspace;
const TEST_URL = "https://pika.example.test/pika";
const OTHER_URL = "https://other.example.test/pika";

beforeEach(async () => {
	delete (globalThis as Record<PropertyKey, unknown>)[CREDENTIALS];
	delete (globalThis as Record<PropertyKey, unknown>)[HOST_CONFIG_KEY];
	workspace = await Workspace.create();
});
afterEach(async () => {
	delete (globalThis as Record<PropertyKey, unknown>)[HOST_CONFIG_KEY];
	delete process.env.PIKA_DISABLED;
	await workspace.cleanup();
});

function observe(): { registry: CredentialsRegistry; changes: (string | undefined)[] } {
	const registry = ((globalThis as Record<symbol, CredentialsRegistry | undefined>)[CREDENTIALS] ??= { current: undefined, listeners: new Set() });
	const changes: (string | undefined)[] = [];
	registry.listeners.add(() => { changes.push(registry.current?.url); });
	return { registry, changes };
}

async function run(ui: ScriptedUI, commands: string[]): Promise<void> {
	const h = await startSession({ workspace, extensions: [pikaExtension], ui: ui.context() });
	try {
		for (const text of commands) await h.session.prompt(text);
		expect(h.errors).toEqual([]);
	} finally { await h.shutdown(); }
}

it("publishes url, token, and exclude patterns from host-config and notifies only on change", async () => {
	const { registry, changes } = observe();
	const secret = join(workspace.root, "secret");
	(globalThis as Record<PropertyKey, unknown>)[HOST_CONFIG_KEY] = { url: TEST_URL, token: TOKEN, exclude: [secret] };
	await run(new ScriptedUI(), []);
	expect(registry.current).toMatchObject({ url: TEST_URL, token: TOKEN });
	expect(registry.current!.isExcluded(join(secret, "deep"))).toBe(true);
	expect(registry.current!.isExcluded(workspace.cwd)).toBe(false);
	expect(changes).toEqual([TEST_URL]);

	const before = registry.current;
	await run(new ScriptedUI(), []);
	expect(registry.current).toBe(before);
	expect(changes).toEqual([TEST_URL]);

	(globalThis as Record<PropertyKey, unknown>)[HOST_CONFIG_KEY] = { url: OTHER_URL, token: TOKEN };
	await run(new ScriptedUI(), []);
	expect(registry.current?.url).toBe(OTHER_URL);
	expect(changes).toEqual([TEST_URL, OTHER_URL]);
});

it("leaves the registry empty when unconfigured and clears it when disabled", async () => {
	const { registry, changes } = observe();
	await run(new ScriptedUI(), []);
	expect(registry.current).toBeUndefined();
	expect(changes).toEqual([]);

	(globalThis as Record<PropertyKey, unknown>)[HOST_CONFIG_KEY] = { url: TEST_URL, token: TOKEN };
	await run(new ScriptedUI(), []);
	expect(registry.current?.url).toBe(TEST_URL);

	(globalThis as Record<PropertyKey, unknown>)[HOST_CONFIG_KEY] = { url: TEST_URL, token: TOKEN, disabled: true };
	await run(new ScriptedUI(), []);
	expect(registry.current).toBeUndefined();
	expect(changes).toEqual([TEST_URL, undefined]);
});

it("handles /pika logout headlessly and clears credentials", async () => {
	const { registry } = observe();
	(globalThis as Record<PropertyKey, unknown>)[HOST_CONFIG_KEY] = { url: TEST_URL, token: TOKEN };
	const ui = new ScriptedUI();
	await run(ui, ["/pika logout"]);
	expect(ui.messages.some((message) => message.includes("Stopped pika uploads"))).toBe(true);
	expect(registry.current).toBeUndefined();
});

it("lets the registry be created by either side first", async () => {
	(globalThis as Record<PropertyKey, unknown>)[HOST_CONFIG_KEY] = { url: TEST_URL, token: TOKEN };
	await run(new ScriptedUI(), []);
	const registry = (globalThis as Record<symbol, CredentialsRegistry | undefined>)[CREDENTIALS];
	expect(registry?.current?.url).toBe(TEST_URL);
	expect(registry?.listeners).toBeInstanceOf(Set);
});
