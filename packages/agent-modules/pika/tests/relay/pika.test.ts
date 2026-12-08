import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { HOST_CONFIG_KEY } from "../../config.ts";
import { credentialsRegistry } from "../../credentials.ts";
import { FakeRelay, TOKEN } from "./support/relay-server.ts";
import { git, relaySuite, waitFor, waitOffline, waitOnline } from "./support/runtime.ts";

const pikaPath = fileURLToPath(new URL("../../index.ts", import.meta.url));
const g = globalThis as Record<PropertyKey, unknown>;
let other: FakeRelay;
const s = relaySuite({
	credentials: false,
	beforeEach: async () => { delete g[HOST_CONFIG_KEY]; other = await new FakeRelay().start("/pika"); },
	afterCleanup: async () => { delete g[HOST_CONFIG_KEY]; await other?.stop(); },
});

it("follows the credentials the pika extension publishes: at its session start, after host-config refresh, and after /pika logout", async () => {
	g[HOST_CONFIG_KEY] = { url: s.relay.url, token: TOKEN };
	other.tokens.add("other-token");
	const h = await s.noted({ waitOnline: false, noRelay: true, extensionPaths: [pikaPath], sessionManager: SessionManager.inMemory(s.workspace.cwd) });
	await waitOnline(s.relay, h.id);
	expect(credentialsRegistry().current?.url).toBe(s.relay.url);

	g[HOST_CONFIG_KEY] = { url: other.url, token: "other-token" };
	await h.ask("/pika login");
	expect(h.notes.messages.some((m) => m.includes(other.url))).toBe(true);
	await waitFor(() => other.online(h.id) !== undefined && s.relay.online(h.id) === undefined, 5_000, "second server");
	expect(other.upgrades.map((u) => [u.path, u.authorization])).toEqual([["/pika/api/relay/v1/connect", "Bearer other-token"]]);

	await h.ask("/pika logout");
	await waitOffline(other, h.id);
	expect([credentialsRegistry().current, (await h.note()).message.split("\n")[0]]).toEqual([undefined, "Relay is offline: pika is not logged in or is disabled; run /pika login."]);
}, 20_000);

it("registers the git repository's name pika resolves, from a subdirectory of the checkout", async () => {
	const [repo, cwd] = [join(s.workspace.root, "my-repo"), join(s.workspace.root, "my-repo", "src")];
	await mkdir(cwd, { recursive: true });
	git(repo, "init", "-q");
	await s.workspace.configure({ url: s.relay.url, token: TOKEN });
	const h = await s.open({ cwd, noRelay: true, extensionPaths: [pikaPath], sessionManager: SessionManager.inMemory(cwd) });
	await waitOnline(s.relay, h.id);
	expect(s.relay.hellos()).toEqual([expect.objectContaining({ cwd, project: "my-repo" })]);
}, 20_000);
