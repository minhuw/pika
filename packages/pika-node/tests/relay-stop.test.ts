/**
 * `agent.stop` SIGTERM kills an agent worker that still holds relay handles. The relay bridge must
 * publish a `session.upsert` with `busy: false` right after the worker exits (instead of leaving
 * the server showing the session as busy until some later catalog sync).
 */
import { afterEach, describe, expect, it } from "vitest";
import type { AgentInfo } from "@pika/protocol/protocol";
import { RelayV2Client } from "../src/relay.ts";
import { createDaemonTestEnv, REAL_AGENT_WORKER, until } from "./support.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
});

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

function upsertEntry(frame: Record<string, unknown>, sessionId: string): Record<string, unknown> | undefined {
	if (frame.type !== "session.upsert" || !Array.isArray(frame.sessions)) return undefined;
	return (frame.sessions as Record<string, unknown>[]).find((entry) => entry.sessionId === sessionId);
}

describe("agent.stop releases relay busy state", () => {
	it("sends a busy:false catalog upsert after SIGTERM kills the worker", async () => {
		const env = createDaemonTestEnv({
			agentOptions: { workerPath: REAL_AGENT_WORKER, injectFauxProvider: true, skipAgentModules: false },
		});
		cleanups.push(() => env.cleanup());
		const sent: Record<string, unknown>[] = [];
		const relay = new RelayV2Client({
			paths: env.home,
			getServer: () => ({ url: "https://pika.example", credential: `pkn_${"a".repeat(43)}` }),
			getCatalog: () => env.daemon.agents.catalogRecords(),
			deliverMessage: async () => {},
			fetchFn: (async () =>
				new Response(JSON.stringify({ items: [] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				})) as typeof fetch,
			sendRaw: (frame) => {
				sent.push(frame);
				return true;
			},
		});
		cleanups.push(() => relay.stop());
		const bridge = relay.createWorkerBridge();
		env.daemon.agents.setRelayBridge({
			...bridge,
			// The real relay extension starts idle; declare the connected handle busy so the exit sync
			// can only report busy:false by dropping the handle snapshot.
			onConnect: (agentId, sessionId, handleId, hello, sendFrame, sendClose, sendState, sendUnsupported) =>
				bridge.onConnect(agentId, sessionId, handleId, { ...hello, state: "busy" }, sendFrame, sendClose, sendState, sendUnsupported),
		});
		relay.onTransportOpen();
		const c = env.connect("admin");
		const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Relay Stop",
		});
		expect(agent.pid).toBeTypeOf("number");
		await until(
			() => sent.some((frame) => upsertEntry(frame, agent.sessionId)?.busy === true),
			15_000,
			"busy relay handle connected",
		);
		expect(alive(agent.pid!)).toBe(true);

		const mark = sent.length;
		await c.request("agent.stop", { agentId: agent.agentId, signal: "SIGTERM" });
		await until(() => !alive(agent.pid!), 5_000, "worker exited after SIGTERM");
		await until(
			() =>
				sent
					.slice(mark)
					.some((frame) => frame.type === "session.upsert" && upsertEntry(frame, agent.sessionId)?.busy === false),
			5_000,
			"session.upsert busy:false after worker exit",
		);
		// No archive/delete fallback: the session is still listed and unarchived.
		const { agents } = await c.request<{ agents: AgentInfo[] }>("agent.list", { includeArchived: true });
		const stopped = agents.find((candidate) => candidate.agentId === agent.agentId);
		expect(stopped?.archived).toBe(false);
		expect(stopped?.pid).toBeUndefined();
	}, 60_000);
});
