import { mkdir } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { expect, it } from "vitest";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { credentialsRegistry } from "../../credentials.ts";
import { RELAY_VERSION, timing, wsUrl } from "../../relay/protocol.ts";
import { shared } from "../../relay/shared.ts";
import { FakeRelay, TOKEN } from "./support/relay-server.ts";
import { Notes, RELAY_TOOLS, relaySuite, setCredentials, sleep, waitFor, waitOffline, waitOnline, type Harness } from "./support/runtime.ts";

const s = relaySuite({ base: "/pika", credentials: false, afterCleanup: () => { shared().unsupportedNotified = false; delete credentialsRegistry().repository; } });

it("maps the pika URL to ws or wss and keeps its base path", () => {
	for (const [base, expected] of [["http://host:8080/pika", "ws://host:8080/pika/api/relay/v1/connect"], ["https://example.org/a/b", "wss://example.org/a/b/api/relay/v1/connect"], ["https://example.org", "wss://example.org/api/relay/v1/connect"]] as const) expect(wsUrl(base, "/api/relay/v1/connect")).toBe(expected);
});

it("connects after session_start with the bearer token and sends a complete hello", async () => {
	setCredentials(s.relay.url);
	const h = await s.online();
	expect([s.relay.upgrades, s.relay.hellos()]).toEqual([
		[expect.objectContaining({ authorization: `Bearer ${TOKEN}`, path: "/pika/api/relay/v1/connect" })],
		[{ id: h.id, cwd: s.workspace.cwd, project: basename(s.workspace.cwd), host: hostname(), model: "relay-test/test", state: "idle", piVersion: VERSION, relayVersion: RELAY_VERSION }],
	]);
});

it("registers the repository name pika's registry resolves for the cwd", async () => {
	const asked: string[] = [];
	credentialsRegistry().repository = async (cwd) => (asked.push(cwd), { project: "my-repo", repository: "https://example.com/team/my-repo" });
	setCredentials(s.relay.url);
	const h = await s.online();
	expect([s.relay.hellos(), asked]).toEqual([[expect.objectContaining({ id: h.id, cwd: s.workspace.cwd, project: "my-repo" })], [s.workspace.cwd]]);
});

it.each([
	{ label: "no resolver", resolver: undefined }, { label: "no repository", resolver: async () => ({}) },
	{ label: "a rejecting resolver", resolver: async () => { throw new Error("git exploded"); } },
	{ label: "a resolver that never settles", resolver: () => new Promise<never>(() => {}) },
])("falls back to the basename of the cwd with $label", async ({ resolver }) => {
	if (resolver) credentialsRegistry().repository = resolver; else delete credentialsRegistry().repository;
	timing.projectTimeoutMs = 200;
	setCredentials(s.relay.url);
	const h = await s.online();
	expect(s.relay.hellos()).toEqual([expect.objectContaining({ id: h.id, project: basename(s.workspace.cwd) })]);
});

it("stays offline and without tools outside the TUI and RPC modes, and connects with tools in both", async () => {
	setCredentials(s.relay.url);
	const [json, print, tui, rpc] = [await s.open({ mode: "json" }), await s.open({ mode: "print" }), await s.online({ mode: "tui" }), await s.online({ mode: "rpc" })];
	await sleep(300);
	expect(s.relay.hellos().map((h) => h.id).sort()).toEqual([tui.id, rpc.id].sort());
	const statuses = [...shared().members.values()].map((m) => [m.sessionId, m.member.status()]);
	for (const entry of [[json.id, "relay connects only in the TUI and RPC modes, and this session runs in json mode"], [print.id, "relay connects only in the TUI and RPC modes, and this session runs in print mode"], [tui.id, "online"]]) expect(statuses).toContainEqual(entry);
	const relayTools = (h: Harness) => h.session.getAllTools().map((t) => t.name).filter((n) => n.startsWith("relay_"));
	expect([relayTools(json), relayTools(print)]).toEqual([[], []]);
	for (const h of [tui, rpc]) expect(h.session.getActiveToolNames()).toEqual(expect.arrayContaining(RELAY_TOOLS));
});

it("stays offline with PI_RELAY_DISABLED=1, in an excluded cwd, and without credentials, and /relay says why", async () => {
	process.env.PI_RELAY_DISABLED = "1";
	setCredentials(s.relay.url);
	expect((await (await s.noted({ waitOnline: false })).note()).message).toMatch(/^Relay is offline: PI_RELAY_DISABLED=1 is set\./);
	delete process.env.PI_RELAY_DISABLED;
	const secret = join(s.workspace.root, "secret");
	await mkdir(secret, { recursive: true });
	setCredentials(s.relay.url, { excluded: (cwd) => cwd.startsWith(secret) });
	const excluded = await s.noted({ cwd: secret, waitOnline: false });
	await sleep(300);
	expect((await excluded.note()).message).toMatch(new RegExp(`^Relay is offline: ${secret.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")} is excluded by pika's exclude list\\.`));
	setCredentials(undefined);
	const unconfigured = await s.noted({ waitOnline: false });
	await sleep(300);
	const text = (await unconfigured.note()).message;
	expect([text, text, text, s.relay.upgrades]).toEqual([expect.stringMatching(/^Relay is offline: pika is not logged in or is disabled; run \/pika login\./), expect.stringContaining("Server: none (pika is not logged in)"), expect.stringContaining(`This session: ${unconfigured.id}`), []]);
});

it("stays offline with an unsupported server and notifies once per process", async () => {
	s.relay.features = undefined;
	setCredentials(s.relay.url);
	const notes = new Notes();
	await s.open(notes);
	await waitFor(() => notes.notes.length === 1, 5_000, "notice");
	expect(notes.last).toEqual({ type: "warning", message: `relay: the pika server at ${s.relay.url} has no relay; relay needs pika 0.3.0 or newer. Sessions stay offline from relay; pika uploads are not affected.` });
	await s.open(notes);
	s.relay.features = [];
	const third = await s.open(notes);
	await sleep(500);
	const notices = notes.notes.length;
	await third.ask("/relay");
	expect([notices, s.relay.upgrades, notes.last!.message]).toEqual([1, [], expect.stringMatching(/^Relay is offline: relay is turned off on the pika server at .* \(PIKA_RELAY=off\); \/relay on retries\./)]);
});

it("connects when credentials appear late, moves to a new server, and disconnects on logout", async () => {
	const other = await new FakeRelay().start();
	try {
		const h = await s.open();
		await sleep(300);
		expect(s.relay.upgrades).toEqual([]);
		setCredentials(s.relay.url);
		await waitOnline(s.relay, h.id);
		other.tokens.add("other-token");
		setCredentials(other.url, { token: "other-token" });
		await waitOnline(other, h.id);
		await waitOffline(s.relay, h.id);
		expect(other.upgrades.map((u) => u.authorization)).toEqual(["Bearer other-token"]);
		setCredentials(undefined);
		await waitOffline(other, h.id);
		await sleep(300);
		expect([s.relay.upgrades.length, other.upgrades.length]).toEqual([1, 1]);
	} finally { await other.stop(); }
});
