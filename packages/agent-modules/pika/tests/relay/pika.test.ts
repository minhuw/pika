import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createModule as createPikaModule } from "../../index.ts";
import { FakeRelay } from "./support/relay-server.ts";
import { git, relaySuite, waitFor, waitOffline, waitOnline } from "./support/runtime.ts";

let other: FakeRelay;
const s = relaySuite({
	connect: false,
	beforeEach: async () => { other = await new FakeRelay().start("/pika"); },
	afterCleanup: async () => { await other?.stop(); },
});

it("follows the daemon relay IPC configured on AgentHostContext across reloads and disablement", async () => {
	s.workspace.enable({ serverUrl: s.relay.url, relay: s.relay.createBridge() });
	const h = await s.noted({
		waitOnline: false,
		noRelay: true,
		extensions: [createPikaModule(s.host)],
		sessionManager: SessionManager.inMemory(s.workspace.cwd),
	});
	await waitOnline(s.relay, h.id);

	s.workspace.enable({ serverUrl: other.url, relay: other.createBridge() });
	await h.session.reload();
	await waitFor(() => other.online(h.id) !== undefined && s.relay.online(h.id) === undefined, 5_000, "second server");
	expect(other.upgrades.map((u) => u.path)).toEqual(["/pika/api/node/ws"]);

	s.workspace.enable({ serverUrl: other.url, relay: other.createBridge(), config: { disabled: true } });
	await h.session.reload();
	await waitOffline(other, h.id);
	expect((await h.note()).message.split("\n")[0]).toBe("Relay is offline: pika is not configured or is disabled.");
}, 20_000);

it("registers the git repository's name resolved from a subdirectory of the checkout", async () => {
	const [repo, cwd] = [join(s.workspace.root, "my-repo"), join(s.workspace.root, "my-repo", "src")];
	await mkdir(cwd, { recursive: true });
	git(repo, "init", "-q");
	s.workspace.enable({ serverUrl: s.relay.url, relay: s.relay.createBridge() });
	const h = await s.open({ cwd, noRelay: true, extensions: [createPikaModule(s.host)], sessionManager: SessionManager.inMemory(cwd) });
	await waitOnline(s.relay, h.id);
	expect(s.relay.hellos()).toEqual([expect.objectContaining({ cwd, project: "my-repo" })]);
}, 20_000);
