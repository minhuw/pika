import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { HOST_CONFIG_KEY } from "../config.ts";
import { CREDENTIALS, type CredentialsRegistry } from "../credentials.ts";
import pikaExtension from "../index.ts";
import { TOKEN } from "./support/ingest-server.ts";
import { startSession, Workspace } from "./support/runtime.ts";
import { ScriptedUI } from "./support/ui.ts";

const [TEST_URL, OTHER_URL] = ["https://pika.example.test/pika", "https://other.example.test/pika"];
const globals = globalThis as Record<PropertyKey, unknown>;
const setHost = (cfg: unknown) => { globals[HOST_CONFIG_KEY] = cfg; };
let workspace: Workspace;
beforeEach(async () => { delete globals[CREDENTIALS]; delete globals[HOST_CONFIG_KEY]; workspace = await Workspace.create(); });
afterEach(async () => { delete globals[HOST_CONFIG_KEY]; delete process.env.PIKA_DISABLED; await workspace.cleanup(); });

function observe() {
	const registry = ((globalThis as Record<symbol, CredentialsRegistry | undefined>)[CREDENTIALS] ??= { current: undefined, listeners: new Set() });
	const changes: (string | undefined)[] = [];
	registry.listeners.add(() => { changes.push(registry.current?.url); });
	return { registry, changes };
}
async function run(ui = new ScriptedUI(), commands: string[] = []): Promise<void> {
	const h = await startSession({ workspace, extensions: [pikaExtension], ui: ui.context() });
	try { for (const text of commands) await h.session.prompt(text); expect(h.errors).toEqual([]); } finally { await h.shutdown(); }
}

it("publishes url, token, and exclude patterns from host-config and notifies only on change", async () => {
	const { registry, changes } = observe();
	const secret = join(workspace.root, "secret");
	setHost({ url: TEST_URL, token: TOKEN, exclude: [secret] }); await run();
	expect([registry.current, registry.current!.isExcluded(join(secret, "deep")), registry.current!.isExcluded(workspace.cwd), changes])
		.toEqual([expect.objectContaining({ url: TEST_URL, token: TOKEN }), true, false, [TEST_URL]]);
	const before = registry.current; await run();
	expect([registry.current === before, changes]).toEqual([true, [TEST_URL]]);
	setHost({ url: OTHER_URL, token: TOKEN }); await run();
	expect([registry.current?.url, changes]).toEqual([OTHER_URL, [TEST_URL, OTHER_URL]]);
});

it("leaves the registry empty when unconfigured, clears on disabled or /pika logout, and creates registry from either side", async () => {
	const { registry, changes } = observe();
	await run(); expect([registry.current, changes]).toEqual([undefined, []]);
	setHost({ url: TEST_URL, token: TOKEN }); await run();
	expect(registry.current?.url).toBe(TEST_URL);
	setHost({ url: TEST_URL, token: TOKEN, disabled: true }); await run();
	expect([registry.current, changes]).toEqual([undefined, [TEST_URL, undefined]]);
	setHost({ url: TEST_URL, token: TOKEN });
	const ui = new ScriptedUI(); await run(ui, ["/pika logout"]);
	expect([ui.messages.some((m) => m.includes("Stopped pika uploads")), registry.current]).toEqual([true, undefined]);
	delete globals[CREDENTIALS];
	setHost({ url: TEST_URL, token: TOKEN }); await run();
	const created = (globalThis as Record<symbol, CredentialsRegistry | undefined>)[CREDENTIALS];
	expect([created?.current?.url, created?.listeners instanceof Set]).toEqual([TEST_URL, true]);
});
