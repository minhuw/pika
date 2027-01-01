/**
 * Local fixture backend for the Real-App 11-View Pika Lookbook harness.
 *
 * Serves the same HTTP API and node WebSocket protocol that `@pika/web` talks to in production, backed by an
 * in-memory fake server + real protocol-speaking `FakeNode` instances. Loaded only by `capture.mjs`; never bundled
 * into `@pika/web`.
 */
import { createFakeServer } from "../../apps/web/tests/support/server";
import { FakeNode } from "../../apps/web/tests/support/fakeNode";
import { wireFakeNodeRpc } from "../../apps/web/tests/support/workspace";
import { toBase64Url } from "../../apps/web/src/nodes/contract";
import { SEED_MODEL_CATALOG } from "../../apps/web/src/nodes/workspace/hud/modelCatalogClient";
import { needRecordOf } from "../../apps/web/src/dev/designBotsFixtures";
import type { CloudConversationDetail, CloudConversationTools } from "../../apps/web/src/lib/cloud";
import { buildShowcaseData, type ShowcaseData, type ShowcaseNodeSpec } from "./fixtures";
import { buildLatexPreviewPdf } from "./latex-preview";
import { RELEASE_NOTES, RELEASE_NOTES_ID } from "./release-documents";

interface PinSeed {
	node: string;
	fingerprint: string;
	publicKey: string;
	name: string;
	pinnedAt: number;
}

interface RouteLike {
	send(body: unknown): void;
	close(code: string, reason?: string): void;
	onFrame: (body: unknown) => void;
	onClose: (code: string, reason?: string) => void;
}

interface NodeConnection {
	spec: ShowcaseNodeSpec;
	fake: FakeNode;
	attachedOnce: Set<string>;
}

export interface ShowcaseBackend {
	pins(): PinSeed[];
	fetch(request: Request): Promise<Response>;
	attachWebSocket(socket: { send: (data: string) => void; close: () => void; onMessage: (cb: (data: string) => void) => void; onClose: (cb: () => void) => void }): void;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
	new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const FAILURE_STATUS: Record<string, number> = {};
void FAILURE_STATUS;

const CATALOG = [
	{
		providerId: "anthropic",
		name: "Anthropic",
		configured: true,
		models: [
			{ id: "claude-fable-5-2", name: "Claude Fable 5.2", reasoning: true, contextWindow: 1_000_000 },
			{ id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: true, contextWindow: 1_000_000 },
			{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true, contextWindow: 1_000_000 },
		],
	},
	{
		providerId: "openai",
		name: "OpenAI",
		configured: true,
		models: [
			{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra", reasoning: true, contextWindow: 1_050_000 },
			{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol", reasoning: true, contextWindow: 1_050_000 },
		],
	},
	{
		providerId: "magpie",
		name: "Magpie Cloud",
		configured: true,
		models: [
			{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true, contextWindow: 1_000_000 },
			{ id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, contextWindow: 1_000_000 },
		],
	},
];

const FEATURES = ["inline_timing_v1", "model_catalog", "bots", "cloud_bots", "cloud_conversations", "documents", "nodes", "relay"];

/** Realistic HEAD / index / working-tree contents for the active agent's worktree changes (clicking Changes hydrates real diff hunks). */
const SHOWCASE_FILES: Record<string, { head: string; index: string; working: string }> = {
	"apps/web/src/nodes/workspace/AgentRail.tsx": {
		head: `export function AgentRail(props: AgentRailProps) {
  return (
    <aside>
      <SidebarHeader heading="Agents" />
      <GroupByMenu />
      <NeedsSection collapsed />
      <ProjectList />
      <QuietSection />
    </aside>
  );
}
`,
		index: `export function AgentRail(props: AgentRailProps) {
  return (
    <aside>
      <SidebarHeader heading="Agents" />
      <GroupByMenu />
      <NeedsSection collapsed />
      <ProjectList />
      <QuietSection />
    </aside>
  );
}
`,
		working: `export function AgentRail(props: AgentRailProps) {
  return (
    <aside>
      <SidebarHeader heading="Agents" quiet />
      <SidebarSearch placeholder="Filter agents, projects, machines…" />
      <GroupByMenu />
      <SidebarToolbar>
        <NeedsBellToggle open={needsOpen} onClick={toggleNeeds} />
        <ManageProjectsButton />
        <NewAgentButton />
      </SidebarToolbar>
      {needsOpen && <PinnedNeedsYou {...viewProps} />}
      <ProjectList />
      <QuietSection />
    </aside>
  );
}
`,
	},
	"apps/web/src/nodes/workspace/WorkspaceCanvas.tsx": {
		head: `<div className="relative flex min-h-0 flex-1">
  <WorkspaceView highlightsOpen={false} />
  {floating && <FloatingHighlightsCard className="absolute top-4 right-4 w-[320px]" />}
</div>
`,
		index: `<div className="relative flex min-h-0 flex-1">
  <WorkspaceView highlightsOpen={false} />
  {floating && <FloatingHighlightsCard className="absolute top-4 right-4 w-[320px]" />}
</div>
`,
		working: `<div className="flex min-h-0 flex-1">
  <WorkspaceView highlightsOpen={highlightsOpen} />
  {highlightsOpen && <FloatingHighlightsCard className="h-full shrink-0" />}
</div>
`,
	},
	"apps/web/src/styles.css": {
		head: `:root {
  --shadow-composer: 0 0 0 1px rgb(0 0 0 / 0.1);
  --shadow-popover: 0 2px 6px rgb(0 0 0 / 0.08);
  --surface-inspector: 288px;
}
`,
		index: `:root {
  --shadow-composer: 0 0 0 1px rgb(0 0 0 / 0.1);
  --shadow-popover: 0 2px 6px rgb(0 0 0 / 0.08);
  --surface-inspector: 288px;
}
`,
		working: `:root {
  --shadow-composer: 0 4px 16px -4px rgb(28 27 25 / 0.06);
  --shadow-popover: 0 8px 28px -8px rgb(28 27 25 / 0.14);
  --surface-inspector: 288px;
  --surface-status: 24px;
  --collaboration-edge: 2px;
}
`,
	},
	"apps/web/src/nodes/workspace/ComposerDock.tsx": {
		head: `<div className="flex flex-wrap items-center gap-1.5 border-t border-line px-2 py-1.5">
  <ServiceTierMenu />
  <ThinkingEffortPicker />
  <LanguagePicker />
  <ToolsMenu />
</div>
`,
		index: `<div className="flex h-8 items-center gap-1 border-t border-line px-2">
  <ServiceTierMenu />
  <ThinkingEffortPicker className="shrink" />
  <LanguagePicker compact />
  <ToolsMenu />
</div>
`,
		working: `<div className="flex h-8 items-center gap-1 border-t border-line px-2">
  <ServiceTierMenu />
  <ThinkingEffortPicker className="shrink" />
  <LanguagePicker compact />
  <ToolsMenu />
</div>
`,
	},
	"scripts/ui-showcase/capture.mjs": {
		head: "",
		index: "",
		working: `#!/usr/bin/env node
/** Real-App 11-View Pika Lookbook harness. */
const VIEWS = [
  "01-agent-workspace",
  "02-new-thread",
  "03-cloud-conversation",
  "04-documents-latex-history",
  "05-documents-text-suggest",
  "06-bots-workspace",
  "07-fleet-machine",
  "08-attention-cmdk",
  "09-settings-workspace",
  "10-rooms-collab",
  "11-documents-latex-editor",
];
for (const view of VIEWS) {
  await capture(view, { width: 1920, height: 1080, scale: 2 });
}
`,
	},
};

/** `capture.mjs` sets it on the page of View 06. Only that page sees the machine with the agents of a Bot. */
const BOTS_VIEW_COOKIE = "pika-showcase-view=bots";
const isBotsView = (request: Request): boolean =>
	(request.headers.get("cookie") ?? "").split(";").some((part) => part.trim() === BOTS_VIEW_COOKIE);

function showcaseFileOf(path: string): { head: string; index: string; working: string } | undefined {
	for (const [relative, file] of Object.entries(SHOWCASE_FILES)) {
		if (path === relative || path.endsWith(`/${relative}`)) return file;
	}
	return undefined;
}

export async function createShowcaseBackend(): Promise<ShowcaseBackend> {
	const data: ShowcaseData = buildShowcaseData();
	const hiddenByParent = new Map<string, ShowcaseNodeSpec>();

	const fakeServer = createFakeServer({
		base: "/",
		features: FEATURES,
		revision: "46f1b6ee5",
		sessions: [],
		online: data.online,
		relayRooms: data.relayRooms,
		relayEvents: data.relayEvents,
		nodes: data.nodes.map((spec) => ({
			id: spec.id,
			name: spec.name,
			online: spec.online,
			readAccess: true,
			documentAccess: true,
			lastSeenAt: new Date(Date.now() - (spec.online ? 5_000 : 6 * 3_600_000)).toISOString(),
			lastHost: spec.host,
			host: spec.host,
			connectedAt: spec.online ? Date.now() - 3 * 3_600_000 : null,
		})),
		handles: Object.fromEntries(data.online.flatMap((session) => (session.handle ? [[session.id, session.handle]] : []))),
	});

	const connections = new Map<string, NodeConnection>();
	const pins: PinSeed[] = [];
	const botsViewNodes = new Set(data.nodes.filter((spec) => spec.botsViewOnly).map((spec) => spec.id));
	/** Every page asks for the pins before it opens its socket, and the socket's own request does not reach this file. */
	let botsViewLoaded = false;

	for (const spec of data.nodes) {
		const fake = await FakeNode.create(spec.id);
		// The fake node trusts every client that knows its key (this is a local showcase harness).
		(fake.allowed as unknown as { has: (value: string) => boolean }).has = () => true;
		const wired = wireFakeNodeRpc(fake, { home: spec.home, checkouts: spec.checkouts, terminals: spec.terminals, agents: spec.agents, catalog: CATALOG });
		void wired;
		const baseWelcome = fake.welcome.bind(fake);
		fake.welcome = () => ({
			...baseWelcome(),
			node: spec.id,
			name: spec.name,
			host: spec.host,
			home: spec.home,
			version: "0.12.0",
			role: spec.role,
			capabilities: [
				"terminal",
				"files",
				"agent",
				"safe-write",
				"file-review",
				"review-folder",
				"fs-read-bytes",
				"web-page-read",
				"cloud_agent_v1",
				"node-gc",
				"process-control",
				"documents",
				...(spec.id === "macbook" ? ["latex"] : []),
			],
		});

		const conn: NodeConnection = { spec, fake, attachedOnce: new Set() };
		connections.set(spec.id, conn);
		const prior = fake.onMessage;
		fake.onMessage = (message, node) => {
			if (handleNodeRpc(conn, message, node, data)) return;
			prior(message, node);
		};

		pins.push({
			node: spec.id,
			fingerprint: fake.identity.fingerprint,
			publicKey: toBase64Url(fake.identity.spki),
			name: spec.name,
			pinnedAt: Date.now(),
		});
	}

	let latexOutput: Promise<{ bytes: Uint8Array; hash: string }> | undefined;
	const getLatexOutput = () =>
		(latexOutput ??= (async () => {
			const bytes = buildLatexPreviewPdf();
			const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
			const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
			return { bytes, hash };
		})());

	const sockets = new Set<{ send: (data: string) => void; close: () => void }>();

	function broadcast(frame: unknown): void {
		const text = JSON.stringify(frame);
		for (const socket of sockets) {
			try {
				socket.send(text);
			} catch {
				// ignore closed sockets
			}
		}
	}

	function handleNodeRpc(
		conn: NodeConnection,
		message: Record<string, unknown> & { id?: string; type?: string },
		node: FakeNode,
		fixture: ShowcaseData,
	): boolean {
		const spec = conn.spec;
		const id = message.id;
		if (!id) return false;
		const reply = (result: unknown) => void node.send({ type: "reply", id, result } as never);
		switch (message.type) {
			case "agent.attach": {
				const agentId = String(message.agentId);
				const agent = spec.agents.find((item) => item.agentId === agentId);
				if (!agent) return false;
				const thread = spec.threads[agentId];
				reply({
					generation: agent.generation,
					sessionId: agent.sessionId,
					leafId: agent.leafId ?? null,
					entries: thread?.entries ?? [],
					hasMoreBefore: false,
					resync: false,
					runState: agent.runState,
					pendingRequests: agent.pendingRequests,
					agent,
				});
				if (thread?.orchestrationState) {
					void node.send({
						type: "agent.event",
						agentId,
						generation: agent.generation,
						seq: 900_010,
						event: { type: "orchestration_state", agentId, snapshot: thread.orchestrationState },
					} as never);
				}
				if (thread?.processes) {
					void node.send({
						type: "agent.event",
						agentId,
						generation: agent.generation,
						seq: 900_020,
						event: { type: "processes_state", agentId, processes: thread.processes },
					} as never);
				}
				if (agent.runState === "running" && !conn.attachedOnce.has(agentId)) {
					conn.attachedOnce.add(agentId);
					setTimeout(() => {
						void node.send({
							type: "agent.event",
							agentId,
							generation: agent.generation,
							seq: 900_001,
							event: {
								type: "message_update",
								agentId,
								messageId: `stream-${agentId}`,
								contentIndex: 0,
								kind: "thinking_delta",
								delta: "Checking the final diff and contrast tokens before capturing all 22 portraits…",
							},
						} as never);
					}, 500);
				}
				return true;
			}
			case "agent.entries":
				reply({ generation: 1, sessionId: `sess-${String(message.agentId)}`, entries: [], hasMoreBefore: false });
				return true;
			case "agent.detach":
				reply({});
				return true;
			case "agent.command":
				reply({ response: { command: "prompt" } });
				return true;
			case "agent.process": {
				const agentId = String((message as { agentId?: unknown }).agentId ?? "");
				const processId = String((message as { processId?: unknown }).processId ?? "");
				const action = String((message as { action?: unknown }).action ?? "logs");
				const agent = spec.agents.find((item) => item.agentId === agentId);
				const thread = spec.threads[agentId];
				const processes = thread?.processes ?? [];
				const proc = processes.find((item) => String(item.id ?? "") === processId);
				if (!agent || !proc) {
					void node.send({ type: "reply", id, error: { code: "not_found", message: "Unknown process" } } as never);
					return true;
				}
				if (action === "stop") {
					proc.status = "stopped";
					proc.endedAt = Date.now();
					proc.exitCode = null;
					proc.signal = null;
					reply({ ok: true, process: proc });
				} else if (action === "restart") {
					proc.status = "running";
					proc.startedAt = Date.now();
					proc.pid = Number(proc.pid ?? 0) + 1;
					proc.restarts = Number(proc.restarts ?? 0) + 1;
					delete proc.endedAt;
					delete proc.exitCode;
					delete proc.signal;
					reply({ ok: true, process: proc });
				} else {
					const logs = thread?.processLogs?.[processId] ?? "";
					reply({ ok: true, process: proc, logs, truncated: false, nextCursor: 0 });
				}
				void node.send({
					type: "agent.event",
					agentId,
					generation: agent.generation,
					seq: 900_030,
					event: { type: "processes_state", agentId, processes },
				} as never);
				return true;
			}
			case "agent.stop":
				reply({});
				return true;
			case "agent.archive":
				reply({ agent: spec.agents.find((a) => a.agentId === message.agentId) ?? spec.agents[0] });
				return true;
			case "agent.models":
				reply({ providers: CATALOG });
				return true;
			case "node.diagnostics": {
				const diagnostics = { ...spec.diagnostics };
				if (message.includeLogs) {
					diagnostics.logs = {
						daemonLog: [
							"2026-01-14T09:02:11Z server link: online (rtt 8 ms)",
							"2026-01-14T09:02:12Z agent.host: started worker pid 48210",
							"2026-01-14T09:04:03Z sandbox: deny write /etc/hosts",
							"2026-01-14T09:05:47Z checkouts: refreshed 3 repositories",
						].join("\n"),
						workerStderr: {},
						truncated: false,
						byteLength: 282,
					};
				}
				reply(diagnostics);
				return true;
			}
			case "fs.readDir":
			case "fs.list":
				reply({ entries: [], paths: [], truncated: false, source: "git" });
				return true;
			case "git.status": {
				const root = typeof (message as { root?: unknown }).root === "string" ? String((message as { root?: unknown }).root) : spec.checkouts[0]?.path ?? spec.home;
				const checkout = spec.checkouts.find((item) => root === item.path || root.startsWith(`${item.path}/`) || item.worktrees?.some((w) => root === w.path || root.startsWith(`${w.path}/`)));
				const worktree = checkout?.worktrees?.find((w) => root === w.path || root.startsWith(`${w.path}/`));
				const branch = worktree?.branch ?? checkout?.worktrees?.find((w) => w.isMain)?.branch ?? "main";
				const entries =
					spec.id === "macbook" && checkout?.name === "pika"
						? [
								{ path: "apps/web/src/nodes/workspace/AgentRail.tsx", x: ".", y: "M" },
								{ path: "apps/web/src/nodes/workspace/WorkspaceCanvas.tsx", x: ".", y: "M" },
								{ path: "apps/web/src/styles.css", x: ".", y: "M" },
								{ path: "apps/web/src/nodes/workspace/ComposerDock.tsx", x: "M", y: "." },
								{ path: "scripts/ui-showcase/capture.mjs", x: "?", y: "?" },
							]
						: [];
				reply({ top: root, branch, entries, truncated: false });
				return true;
			}
			case "node.gc_scan": {
				const now = Date.now();
				const day = 86_400_000;
				const items = [
					{
						candidateId: "gc-clean-worktree",
						kind: "worktree",
						purpose: "user",
						path: "/Users/minhu/Code/pika/.worktrees/cloud/old-rebase",
						state: "clean_stale",
						bytes: 412_000_000,
						lastActivityMs: now - 11 * day,
						ageMs: 11 * day,
						git: { head: "a91b3c2", branch: "chore/old-rebase", dirty: false, untracked: false, ignored: false, unpushed: false },
					},
					{
						candidateId: "gc-clean-tectonic",
						kind: "tectonic_cache",
						path: "/Users/minhu/.pika-node/cache/tectonic/2025-11",
						state: "clean_stale",
						bytes: 268_000_000,
						lastActivityMs: now - 34 * day,
						ageMs: 34 * day,
					},
					{
						candidateId: "gc-clean-scratch",
						kind: "agent_scratch",
						purpose: "cloud",
						path: "/Users/minhu/.pika-node/scratch/ag-wifi",
						state: "clean_stale",
						bytes: 94_000_000,
						lastActivityMs: now - 8 * day,
						ageMs: 8 * day,
					},
					{
						candidateId: "gc-dirty-worktree",
						kind: "worktree",
						purpose: "user",
						path: "/Users/minhu/Code/pika/.worktrees/user/icml-figures",
						state: "dirty_stale",
						bytes: 186_000_000,
						lastActivityMs: now - 7 * day,
						ageMs: 7 * day,
						git: { head: "def5678", branch: "figures/icml-table3", dirty: true, untracked: true, ignored: false, unpushed: true },
					},
					{
						candidateId: "gc-dirty-upload",
						kind: "upload",
						path: "/Users/minhu/.pika-node/uploads/staged.zip",
						state: "dirty_stale",
						bytes: 58_000_000,
						lastActivityMs: now - 6 * day,
						ageMs: 6 * day,
					},
					{
						candidateId: "gc-protected-session",
						kind: "worktree",
						purpose: "user",
						path: "/Users/minhu/Code/pika-worktrees/v012-ui",
						state: "active_protected",
						reason: "session",
						bytes: 312_000_000,
						lastActivityMs: now - 45_000,
						ageMs: 45_000,
						git: { head: "46f1b6ee5", branch: "minhuw/v012-ui-10views-harness", dirty: true, untracked: true, ignored: false, unpushed: true },
						owner: { agentId: "ag-ui", sessionId: "sess-ag-ui" },
					},
					{
						candidateId: "gc-protected-process",
						kind: "agent_tmp",
						path: "/Users/minhu/.pika-node/tmp/ag-clippy",
						state: "active_protected",
						reason: "process",
						bytes: 41_000_000,
						lastActivityMs: now - 120_000,
						ageMs: 120_000,
						owner: { agentId: "ag-clippy" },
					},
					{
						candidateId: "gc-protected-controller",
						kind: "worktree",
						purpose: "cloud",
						path: "/Users/minhu/Code/pika/.worktrees/cloud/bot-release",
						state: "active_protected",
						reason: "controller",
						bytes: 154_000_000,
						lastActivityMs: now - 600_000,
						ageMs: 600_000,
						owner: { botId: "bot_release_train" },
					},
				];
				const sum = (state: string) => items.filter((item) => item.state === state).reduce((total, item) => total + (item.bytes ?? 0), 0);
				reply({
					asOfMs: now - 4_000,
					summary: {
						totalBytes: items.reduce((total, item) => total + (item.bytes ?? 0), 0),
						cleanBytes: sum("clean_stale"),
						dirtyBytes: sum("dirty_stale"),
						protectedBytes: sum("active_protected"),
					},
					items,
					expiresAtMs: now + 300_000,
				});
				return true;
			}
			case "node.gc_run": {
				const ids = Array.isArray((message as { candidateIds?: unknown }).candidateIds) ? (message as { candidateIds: string[] }).candidateIds : [];
				reply({ results: ids.map((candidateId) => ({ candidateId, status: "removed", reclaimedBytes: 1_000_000 })) });
				return true;
			}
			case "fs.read": {
				const filePath = String((message as { path?: unknown }).path ?? "");
				const file = showcaseFileOf(filePath);
				const data = file?.working ?? "";
				reply({ encoding: "utf8", data, stat: { size: data.length, mtimeMs: Date.now(), ctimeMs: Date.now(), mode: 0o644, isDir: false, isFile: true } });
				return true;
			}
			case "fs.gitShow": {
				const params = message as { path?: unknown; ref?: unknown };
				const file = showcaseFileOf(String(params.path ?? ""));
				if (!file) {
					void node.send({ type: "reply", id, error: { code: "not_found", message: "not found" } } as never);
					return true;
				}
				const data = params.ref === "HEAD" ? file.head : file.index;
				reply({ encoding: "utf8", data });
				return true;
			}
			case "latex.status":
				reply({ state: "ready", engine: "Tectonic 0.15.0 (pinned)" });
				return true;
			case "latex.put": {
				const size = Number((message as { size?: unknown }).size ?? 0);
				reply({ received: Number.isFinite(size) ? size : 0 });
				return true;
			}
			case "latex.compile": {
				void getLatexOutput().then(({ bytes, hash }) => {
					reply({
						state: "done",
						ok: true,
						milliseconds: 1_840,
						diagnostics: [
							{
								severity: "warning",
								message: "Overfull \\hbox (1.6pt too wide) in paragraph at lines 2--2",
								hints: ["Wrap the long method sentence or adjust \\emergencystretch."],
								file: "sections/method.tex",
								line: 2,
							},
						],
						log:
							"This is Tectonic 0.15.0\nwarning: overfull \\hbox in sections/method.tex at line 2\nOutput written on icml-2026-pika-gc.pdf (4 pages, 43128 bytes).",
						pdf: { hash, size: bytes.length },
					});
				});
				return true;
			}
			case "latex.read": {
				const params = message as { offset?: unknown };
				void getLatexOutput().then(({ bytes }) => {
					const offset = Math.max(0, Number.isFinite(Number(params.offset)) ? Number(params.offset) : 0);
					const chunk = bytes.subarray(offset, offset + 384 * 1024);
					reply({ data: toBase64Url(chunk), eof: offset + chunk.length >= bytes.length });
				});
				return true;
			}
			case "fs.search":
				reply({ matches: [], truncated: false });
				return true;
			case "fs.watch":
				reply({ watch: "w1" });
				return true;
			case "fs.unwatch":
				reply({});
				return true;
			case "fs.write":
				reply({ stat: { size: 0, mtimeMs: Date.now(), ctimeMs: Date.now(), mode: 0o644, isDir: false, isFile: true } });
				return true;
			case "fs.changed":
				reply({});
				return true;
			default:
				return false;
		}
	}

	// --- Dynamic HTTP routes ---------------------------------------------------------------------------
	const attentionState = new Map(data.attention.map((item) => [item.itemId, { ...item }]));
	let attentionSeq = Math.max(...data.attention.map((item) => item.attentionSeq));
	const conversationByIdempotencyKey = new Map<string, string>();
	/** The feed, `GET /bots` and `GET /bots/:id` all count these rows, so they cannot disagree. */
	const attentionOf = (botId: string) => [...attentionState.values()].filter((item) => item.botId === botId);
	const botView = (detail: ShowcaseData["bots"][number]) => ({
		...detail.bot,
		projectIds: detail.projectIds ?? [],
		openNeedsCount: attentionOf(detail.bot.id).filter((item) => item.state === "open").length,
		automationsCount: detail.automations.length,
		webhooksCount: detail.webhooks.length,
	});
	const providerState = data.settingsProviders as {
		vaultConfigured: boolean;
		revision: number;
		snapshotRev: number;
		updatedAt: number;
		providers: Array<Record<string, unknown>>;
		nodes: Array<Record<string, unknown>>;
	};

	const handleApi = async (request: Request, url: URL): Promise<Response | undefined> => {
		const path = url.pathname;
		const method = request.method.toUpperCase();
		const parts = path.replace(/^\/api\/v1\//, "").split("/").filter(Boolean).map(decodeURIComponent);
		const body = async (): Promise<Record<string, unknown>> => {
			try {
				return (await request.json()) as Record<string, unknown>;
			} catch {
				return {};
			}
		};

		if (path === "/api/health") {
			return json({
				ok: true,
				version: "0.12.0",
				basePath: "/",
				revision: "46f1b6ee5",
				features: FEATURES,
				cloudCapabilities: ["messages", "memory", "web", "images"],
				cloudMode: { enabled: true, acceptNew: true, drainMode: false, pauseExec: false },
			});
		}

		if (!path.startsWith("/api/v1/")) return undefined;

		// The documents live in the browser (`documents.ts`); a card in a message reads its excerpt from the server.
		if (path === `/api/v1/documents/${RELEASE_NOTES_ID}/export` && method === "GET" && url.searchParams.get("format") === "md") {
			return new Response(RELEASE_NOTES, { status: 200, headers: { "Content-Type": "text/markdown; charset=utf-8" } });
		}

		if (parts[0] === "attention") {
			if (parts.length === 1 && method === "GET") {
				const query = url.searchParams;
				const since = Number(query.get("sinceSeq") ?? 0);
				const items = [...attentionState.values()].filter(
					(item) =>
						item.attentionSeq > since &&
						(!query.has("state") || item.state === query.get("state")) &&
						(!query.has("botId") || item.botId === query.get("botId")) &&
						(!query.has("kind") || item.kind === query.get("kind")),
				);
				return json({ attentionSeq, items, closed: [], hasMore: false });
			}
			if (parts.length === 3 && parts[2] === "resolve" && method === "POST") {
				const item = attentionState.get(parts[1]);
				if (!item) return json({ error: "not_found" }, 404);
				const req = await body();
				const action = String(req.action ?? "resolve");
				attentionSeq += 1;
				item.state = action === "dismiss" ? "dismissed" : action === "deny" ? "denied" : action === "approve" ? "completed" : "resolved";
				item.status = item.state;
				item.attentionSeq = attentionSeq;
				item.updatedAt = Date.now();
				item.resolvedAt = item.updatedAt;
				return json({ ok: true, attentionSeq, item, alreadyResolved: false });
			}
			if (parts.length === 2 && parts[1] === "ack" && method === "POST") {
				const req = await body();
				const ackedSeq = Number(req.attentionSeq ?? attentionSeq);
				return json({ ok: true, ackedSeq });
			}
		}

		if (parts[0] === "nodes" && parts.length === 1 && method === "GET" && !isBotsView(request)) {
			const all = (await (await fakeServer.fetch(url.href)).json()) as { items: { id: string }[] };
			return json({ items: all.items.filter((item) => !botsViewNodes.has(item.id)) });
		}

		if (parts[0] === "workspace" && parts[1] === "projects" && parts.length === 2 && method === "GET") {
			return json({ projects: data.workspaceProjects });
		}
		if (parts[0] === "workspace" && parts[1] === "project-keys" && parts.length === 2 && method === "POST") {
			const req = await body();
			const items = Array.isArray(req.items) ? (req.items as Array<{ repository?: string; project?: string; node: string }>) : [];
			return json({ keys: items.map((item) => data.workspaceKeys({ ...item, node: item.node })) });
		}
		if (parts[0] === "workspaces" && parts.length === 1 && method === "GET") {
			return json({ items: data.workspaces });
		}
		if (parts[0] === "agents" && parts.length === 1 && method === "GET") {
			return json({ items: [] });
		}
		if (parts[0] === "projects") {
			if (parts.length === 1 && method === "GET") return json({ projects: data.logicalProjects });
			if (parts.length === 2 && method === "GET") {
				const project = data.logicalProjects.find((item) => item.id === parts[1]);
				return project ? json({ project }) : json({ error: "not_found" }, 404);
			}
			if (parts.length === 3 && parts[2] === "repos" && method === "GET") {
				const project = data.logicalProjects.find((item) => item.id === parts[1]);
				return project ? json({ projectId: project.id, repos: project.repos }) : json({ error: "not_found" }, 404);
			}
		}

		if (parts[0] === "bots") {
			if (parts.length === 1 && method === "GET") {
				return json({ bots: data.bots.map(botView) });
			}
			const detail = data.bots.find((item) => item.bot.id === parts[1]);
			if (detail) {
				if (parts.length === 2 && method === "GET") {
					// Like the server: every run of a Bot is a conversation, so both names hold the same rows.
					const conversations = data.cloud.conversations.filter((item) => item.botId === detail.bot.id);
					return json({
						bot: botView(detail),
						projectIds: detail.projectIds ?? [],
						slugs: detail.slugs ?? [],
						automations: detail.automations,
						webhooks: detail.webhooks,
						conversations,
						runs: conversations,
						needs: attentionOf(detail.bot.id).map(needRecordOf),
						pauseStatus: detail.pauseStatus ?? null,
					});
				}
				if (parts.length === 3 && parts[2] === "runs" && method === "GET") {
					return json({ runs: data.cloud.conversations.filter((item) => item.botId === detail.bot.id) });
				}
				if (parts.length === 3 && parts[2] === "needs" && method === "GET") {
					return json({ needs: attentionOf(detail.bot.id).map(needRecordOf) });
				}
				if (parts.length === 3 && parts[2] === "pause-status" && method === "GET") {
					if (detail.pauseStatus) return json(detail.pauseStatus);
					return json({
						status: "running",
						botId: detail.bot.id,
						paused: false,
						botEpoch: detail.bot.botEpoch ?? 1,
						pauseCommitted: false,
						cascadeDrained: false,
						cloudDrained: true,
						pendingCloudAborts: [],
						connectedControlNodesAcked: true,
						pendingConnectedNodes: [],
						ackedNodeIds: [],
						knownNodeIds: [],
						offlineNodes: [],
					});
				}
				if (parts.length === 5 && parts[2] === "webhooks" && parts[4] === "deliveries" && method === "GET") {
					return json({ deliveries: data.botDeliveries[parts[3]!] ?? [] });
				}
			}
			return json({ error: "not_found" }, 404);
		}

		if (parts[0] === "cloud") {
			if (parts[1] === "models" && parts.length === 2) {
				return json({
					providers: [
						{
							providerId: "magpie",
							name: "Magpie Cloud",
							configured: true,
							models: [
								{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true, contextWindow: 1_000_000, cost: { input: 3, output: 15, cacheRead: 0.3 } },
								{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra", reasoning: true, contextWindow: 1_050_000, cost: { input: 2.5, output: 10, cacheRead: 0.25 } },
								{ id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, contextWindow: 1_000_000, cost: { input: 1.25, output: 5, cacheRead: 0.12 } },
							],
						},
					],
				});
			}
			if (parts[1] === "quota") {
				return json({
					reportedAt: Date.now(),
					groups: [
						{ name: "Claude Sonnet 5.5", cards: [{ kind: "five_hour", usedPercent: 34, resetsAt: Date.now() + 2 * 3_600_000 }, { kind: "week", usedPercent: 18, resetsAt: Date.now() + 4 * 86_400_000 }] },
					],
				});
			}
			if (parts[1] === "conversations") {
				if (parts.length === 2 && method === "GET") {
					const query = url.searchParams;
					const bots = query.get("owner") === "bot";
					const archived = query.get("archived");
					const items = data.cloud.conversations
						.filter(
							(item) =>
								(item.lifecycleState === "active" || item.lifecycleState === "sealed") &&
								(item.ownerKind ?? "human").startsWith("bot_") === bots &&
								(archived === null || item.archived === (archived === "true")),
						)
						.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
					return json({ items, nextCursor: null });
				}
				if (parts.length === 2 && method === "POST") {
					const { tools, name, ...config } = (await body()) as Partial<Omit<CloudConversationDetail, "tools">> & {
						tools?: Partial<CloudConversationTools>;
					};
					const key = request.headers.get("idempotency-key") ?? "";
					const known = data.cloud.conversations.find((item) => item.id === conversationByIdempotencyKey.get(key));
					if (known) return json(known);
					const now = Date.now();
					const id = `cc_new_${data.cloud.conversations.length + 1}`;
					const created: CloudConversationDetail = {
						dataAccessMode: "unrestricted",
						provider: "magpie",
						model: "claude-sonnet-5-5",
						ownerKind: "human",
						trustClass: "owner_trusted",
						...config,
						id,
						lifecycleState: "active",
						name: name ?? null,
						nameSource: name ? "owner" : "auto",
						tools: { memory: true, web: false, mcp: false, ...tools },
						sessionId: `sess_${id}`,
						pinned: false,
						archived: false,
						status: "idle",
						lastError: null,
						archiveState: "ok",
						createdAt: now,
						updatedAt: now,
						lastTurnAt: null,
					};
					data.cloud.conversations.push(created);
					if (key) conversationByIdempotencyKey.set(key, id);
					return json(created, 201);
				}
				const conv = data.cloud.conversations.find((item) => item.id === parts[2]);
				if (conv) {
					if (parts.length === 3 && method === "GET") return json(conv);
					if (parts.length === 3 && method === "PATCH") {
						const { tools, ...patch } = (await body()) as Partial<Omit<CloudConversationDetail, "tools">> & {
							tools?: Partial<CloudConversationTools>;
						};
						Object.assign(conv, patch, { tools: { ...conv.tools, ...tools }, updatedAt: Date.now() });
						return json(conv);
					}
					if (parts.length === 4 && parts[3] === "messages" && method === "GET") {
						const afterEntry = url.searchParams.has("afterEntry") ? Number(url.searchParams.get("afterEntry")) : undefined;
						const items = data.cloud.messages[conv.id] ?? [];
						return json({
							items: afterEntry !== undefined ? items.filter((item) => item.id > afterEntry) : items,
							hasMoreBefore: false,
							hasMoreAfter: false,
							order: "ascending",
						});
					}
					if (parts.length === 4 && parts[3] === "events") {
						// SSE is intentionally not advertised; answer with a quiet idle-close for clients that probe it.
						return new Response("event: idle_close\ndata: {}\n\n", {
							status: 200,
							headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
						});
					}
					if (parts.length === 4 && parts[3] === "messages" && method === "POST") {
						const req = await body();
						return json({ accepted: true, ok: true, requestId: req.requestId, status: "running" });
					}
					if (parts.length === 4 && parts[3] === "commands" && method === "POST") {
						return json({ ok: true });
					}
				}
			}
			return json({ error: "not_found" }, 404);
		}

		if (parts[0] === "settings" && parts[1] === "providers") {
			if (parts.length === 2 && method === "GET") {
				return json(providerState);
			}
			if (parts.length === 2 && method === "PUT") {
				const req = await body();
				const nextProviders = Array.isArray(req.providers) ? (req.providers as Array<Record<string, unknown>>) : [];
				providerState.providers = nextProviders.map((p, index) => ({
					id: String(p.id ?? `provider-${index}`),
					name: String(p.name ?? p.id ?? "Provider"),
					kind: p.kind === "magpie" ? "magpie" : "direct",
					api: String(p.api ?? "openai-completions"),
					baseUrl: typeof p.baseUrl === "string" ? p.baseUrl : null,
					hasApiKey: Boolean(p.apiKey) || Boolean(p.hasApiKey),
					keyHint: p.apiKey ? `••••${String(p.apiKey).slice(-4)}` : (p.keyHint ?? null),
					enabled: p.enabled !== false,
					cloudReady: p.kind === "magpie" || String(p.baseUrl ?? "").startsWith("https://"),
					cloudIssue: null,
					headers: p.headers ?? {},
					models: Array.isArray(p.models) ? p.models : [],
					updatedAt: Date.now(),
				}));
				providerState.revision += 1;
				providerState.snapshotRev = providerState.revision;
				providerState.updatedAt = Date.now();
				for (const nodeRow of providerState.nodes) {
					if (nodeRow.online && !nodeRow.error) {
						nodeRow.syncedRevision = providerState.revision;
						nodeRow.snapshotRev = providerState.revision;
						nodeRow.syncedAt = Date.now();
					}
				}
				return json(providerState);
			}
			if (parts.length === 2 && method === "DELETE") {
				providerState.providers = [];
				providerState.revision += 1;
				providerState.snapshotRev = providerState.revision;
				providerState.updatedAt = Date.now();
				return json(providerState);
			}
		}

		if (parts[0] === "settings" && parts[1] === "magpie" && parts.length === 2) {
			return json({
				vaultConfigured: true,
				configured: true,
				cloudReady: true,
				revision: 1,
				baseUrl: "https://magpie.example.com",
				hasApiKey: true,
				keyHint: "••••9001",
				updatedAt: Date.now() - 3_600_000,
				nodes: providerState.nodes.map((n) => ({
					nodeId: n.nodeId,
					name: n.name,
					online: n.online,
					syncedRevision: n.syncedRevision ?? null,
					syncedAt: n.syncedAt ?? null,
					modelCount: n.modelCount ?? null,
					effectiveBaseUrl: "https://magpie.example.com",
					error: n.error ?? null,
				})),
			});
		}

		if (parts[0] === "settings" && parts[1] === "publishing" && method === "GET") {
			return json({ projects: [] });
		}
		if (parts[0] === "settings" && parts[1] === "publishing" && method === "PATCH") {
			return json({ projects: [] });
		}
		if (parts[0] === "auth" && parts[1] === "sessions" && method === "GET") {
			return json({ items: [] });
		}
		if (parts[0] === "telemetry" && method === "GET") {
			return json({ days: 7, daily: [], models: [], tools: [], projects: [] });
		}
		if (parts[0] === "models" && parts[1] === "catalog") {
			return json({ providers: CATALOG });
		}
		if (parts.length === 1 && parts[0] === "model-catalog" && method === "GET") {
			return json(SEED_MODEL_CATALOG);
		}
		if (parts[0] === "settings" && parts[1] === "cloud-mcp") {
			return json({ servers: [] });
		}
		return undefined;
	};

	const fetchImpl = async (request: Request): Promise<Response> => {
		const url = new URL(request.url);
		if (url.pathname === "/__showcase/pins") {
			botsViewLoaded = isBotsView(request);
			return json(pins.filter((pin) => botsViewLoaded || !botsViewNodes.has(pin.node)));
		}
		const custom = await handleApi(request, url);
		if (custom) return custom;
		const method = request.method.toUpperCase();
		const init: RequestInit = { method, headers: request.headers };
		if (method !== "GET" && method !== "HEAD") init.body = await request.text();
		return fakeServer.fetch(url.href, init);
	};

	function attachWebSocket(socket: {
		send: (data: string) => void;
		close: () => void;
		onMessage: (cb: (data: string) => void) => void;
		onClose: (cb: () => void) => void;
	}): void {
		const routes = new Map<string, RouteLike>();
		const opened = new Set<string>();
		let channelSeq = 0;
		sockets.add(socket);

		const send = (frame: unknown) => {
			try {
				socket.send(JSON.stringify(frame));
			} catch {
				// ignore
			}
		};

		send({
			type: "welcome",
			serverVersion: "0.12.0",
			transportVersion: 2,
			limits: { heartbeatSeconds: 20, maxFrameBytes: 2 << 20, maxChannels: 32 },
			attentionSeq,
		});
		send({
			type: "nodes",
			items: data.nodes
				.filter((spec) => botsViewLoaded || !spec.botsViewOnly)
				.map((spec) => ({
					id: spec.id,
					name: spec.name,
					host: spec.host,
					online: spec.online,
					version: "0.12.0",
					publicKey: pins.find((pin) => pin.node === spec.id)?.publicKey,
					connectedAt: spec.online ? Date.now() - 3 * 3_600_000 : undefined,
					documentAccess: true,
				})),
		});

		socket.onMessage((raw) => {
			let frame: { type?: string; ref?: string; node?: string; channel?: string; body?: unknown; code?: string };
			try {
				frame = JSON.parse(raw);
			} catch {
				return;
			}
			if (frame.type === "ping") {
				send({ type: "pong" });
				return;
			}
			if (frame.type === "open" && frame.ref && frame.node) {
				const conn = connections.get(frame.node);
				if (!conn || !conn.spec.online) {
					send({ type: "refused", ref: frame.ref, code: conn ? "node_offline" : "unknown_node" });
					return;
				}
				const channel = `ch-${++channelSeq}`;
				const route = conn.fake.route(channel);
				route.onFrame = (body) => send({ type: "frame", channel, body });
				route.onClose = (code, reason) => send({ type: "close", channel, code, ...(reason ? { reason } : {}) });
				routes.set(channel, route as unknown as RouteLike);
				opened.add(channel);
				send({ type: "opened", ref: frame.ref, channel, node: frame.node });
				return;
			}
			if (frame.type === "frame" && frame.channel) {
				routes.get(frame.channel)?.send(frame.body);
				return;
			}
			if (frame.type === "close" && frame.channel) {
				const route = routes.get(frame.channel);
				routes.delete(frame.channel);
				route?.close(frame.code ?? "closed");
			}
		});
		socket.onClose(() => {
			sockets.delete(socket);
			for (const route of routes.values()) route.close("disconnected");
			routes.clear();
		});
		void hiddenByParent;
	}

	return {
		pins: () => pins,
		fetch: fetchImpl,
		attachWebSocket,
	};
}
