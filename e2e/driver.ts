// pika end to end: real Pi runtime (Subagents, Herder, pika) uploading to the real pika binary across an outage
// and restart, Step 0a inline_timing_v1 + deduplicated context snapshots, Chrome viewer + trajectory + ContextDrawer,
// two-node Relay v2, RFC-002/004/006 owner auth + encrypted pika-node agent.* RPC, and join-tickets/nodes/sessions/rate-limit.
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { IngestService } from "../packages/pika-node/src/ingest.ts";
import { allEntries, ReadApi, type Entry, type RunDetail, type SessionDetail, type Turn } from "./api.ts";
import { checkBrowserSessions, checkLoginRateLimit, checkNodeJoinFlow, checkNodes, checkRename, type NewMachine } from "./auth.ts";
import { checkViewer, openBrowser, type Ui } from "./browser.ts";
import { edgeSessions, ingestSession, largeSession } from "./large.ts";
import { checkNodeAndOwnerAuth } from "./node_owner.ts";
import { checkRelay } from "./relay.ts";
import {
	AGENT_CALL_ID,
	contextSnapshots,
	createProject,
	LOCAL_PROVIDER,
	NOTICE_AFTER_CALL_ID,
	NOTICE_TYPE,
	PROMPTS,
	readSessionEntries,
	responder,
	SEARCH_WORD,
	spooledRequestFiles,
	startPi,
	timingEntries,
	type Pi,
} from "./scenario.ts";
import { PikaServer } from "./server.ts";
import { MockProvider } from "./support/provider-server.ts";
import { ScriptedUI } from "./support/ui.ts";
import { checkEdgeTraces, checkTrace, type Trace, type TraceLlm } from "./trajectory.ts";
import { check, checkEqual, env, envOptional, log, sha256Hex, sleep, waitFor } from "./util.ts";
import { SessionWatcher } from "./watch.ts";

/** Each entry is retrievable from the read API within this long of being written. */
const UPLOAD_MS = 5_000;
/** How long the uploader may take to deliver what it queued while the server was down, given its backoff. */
const RECOVERY_MS = 120_000;
const OUTAGE_MS = 4_000;

/** Free text: spaces, an apostrophe, and a character outside ASCII. */
const PAIRED_DEVICE = "Minhu's MacBook Pro ✓";
/** What the Devices page renames it to. */
const RENAMED_DEVICE = "Minhu's travel Mac";

const read = (path: string) => readFileSync(path, "utf8");
const lines = (path: string) => read(path).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
const linkOf = (path: string) => lines(path).find((entry) => entry.type === "custom" && entry.customType === "pi-extensions.session-link")?.data as Record<string, unknown> | undefined;

function saveEnv(keys: readonly string[]): () => void {
	const saved = new Map<string, string | undefined>();
	for (const key of keys) saved.set(key, process.env[key]);
	return () => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
}

async function main(): Promise<void> {
	const work = env("PIKA_E2E_WORK");
	const password = env("PIKA_PASSWORD");
	const basePath = env("PIKA_E2E_BASE_PATH");
	const server = new PikaServer({
		bin: env("PIKA_E2E_BIN"),
		dataDir: env("PIKA_E2E_DATA"),
		port: Number(env("PIKA_E2E_PORT")),
		basePath,
		pidFile: env("PIKA_E2E_PIDFILE"),
		logFile: env("PIKA_E2E_SERVER_LOG"),
	});

	const root = join(work, "pi");
	/** The machine that joins by pairing keeps its pi state outside `root`, which the session watcher scans. */
	const machineRoot = join(work, "machine");
	const agentDir = join(root, "agent");
	const sessionDir = join(root, "sessions");
	const cwd = join(root, "demo");
	for (const dir of [agentDir, sessionDir, cwd]) mkdirSync(dir, { recursive: true });

	const restoreEnv = saveEnv(["PI_CODING_AGENT_DIR", "HOME", "PIKA_DISABLED"]);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env.PIKA_DISABLED;
	const laptopToken = env("PIKA_E2E_TOKEN_LAPTOP");
	const ingest = new IngestService({
		dir: join(agentDir, "pika"),
		getServer: () => ({ url: server.url, credential: laptopToken }),
	});

	createProject(cwd);
	const provider = await new MockProvider().start();
	provider.respond = (body) => responder(body);
	const local = fauxProvider({ api: "pika-e2e-faux", provider: LOCAL_PROVIDER, models: [{ id: "local" }] });
	const api = new ReadApi(server.url, password);
	await api.login();
	const health = await api.health();
	check(
		Array.isArray(health.body.features) && health.body.features.includes("inline_timing_v1"),
		`server /api/health does not advertise inline_timing_v1: ${JSON.stringify(health.body.features)}`,
	);

	const watcher = new SessionWatcher([root], api);
	watcher.start();
	let pi: Pi | undefined;
	try {
		pi = await startPi({ cwd, agentDir, sessionDir, provider, local, ingest, serverUrl: server.url });
		const mainId = pi.session.sessionId;
		log(`main session ${mainId} (inline_timing_v1=true)`);
		for (const prompt of [PROMPTS.inspect, PROMPTS.delegate, PROMPTS.herder]) {
			await pi.prompt(prompt);
			log(`prompted: ${prompt}`);
		}
		checkEqual(pi.approvals.length, 1, "Herder asks the user to approve the goal once");
		const mainFile = pi.session.sessionFile!;

		const sessions = () => {
			watcher.scan();
			return watcher.sessions();
		};
		const child = await waitFor(() => sessions().find(({ path }) => linkOf(path)?.kind === "subagent"), 10_000, "the subagent's session file");
		const step = await waitFor(() => sessions().find(({ path }) => linkOf(path)?.kind === "herder-step"), 10_000, "the Herder step's session file");
		log(`subagent session ${child.sessionId}, Herder step session ${step.sessionId}`);
		await allServed(watcher, 15_000, "the first prompts");

		// Server outage: pi keeps working, pika queues session entries on disk, and a restarted pi resumes the session.
		const stopAt = Date.now();
		await server.stop();
		log("server stopped");
		await pi.prompt(PROMPTS.offline);
		checkEqual(spooledRequestFiles(agentDir), [], "inline_timing_v1 writes zero .prq/.json request files during outage");
		await pi.shutdown();
		pi = await startPi({ cwd, agentDir, sessionDir, provider, local, ingest, serverUrl: server.url, sessionFile: mainFile });
		checkEqual(pi.session.sessionId, mainId, "the restarted pi resumes the main session");
		await pi.prompt(PROMPTS.resumed);
		log("pi restarted and prompted while the server is down");
		checkEqual(spooledRequestFiles(agentDir), [], "inline_timing_v1 writes zero .prq/.json request files after restart during outage");
		// Long enough for the uploader to fail and back off a few times.
		await sleep(OUTAGE_MS);
		await server.start();
		const restartAt = Date.now();
		log("server restarted");
		await allServed(watcher, RECOVERY_MS, "the entries queued during the outage");
		const recoveredAt = Date.now();
		log(`delivered the queued entries ${recoveredAt - restartAt} ms after the restart`);
		await pi.prompt(PROMPTS.online);
		// A provider that exposes no payload: pika records a context-snapshot without writing .prq files.
		await pi.session.setModel(local.getModel("local")!);
		local.setResponses([fauxAssistantMessage("The local model answers without a provider payload.")]);
		await pi.prompt(PROMPTS.local);
		const localContext = pi.contexts.at(-1)!;
		await allServed(watcher, 15_000, "the entries after recovery");
		checkEqual(spooledRequestFiles(agentDir), [], "inline_timing_v1 leaves zero .prq/.json files in pika/spool/requests");
		const herderRun = herderRunId(cwd);
		await pi.shutdown();
		pi = undefined;
		await allServed(watcher, 15_000, "the entries written at shutdown");
		watcher.stop();

		checkLatency(watcher, { from: stopAt, to: recoveredAt });
		await checkExports(api, watcher);
		await checkInlineTimingAndContext(api, provider, watcher, localContext, mainId, mainFile);
		await checkLinks(api, cwd, { mainId, childId: child.sessionId, stepId: step.sessionId, runId: herderRun });
		await checkTurns(api, mainId, mainFile);

		const large = largeSession();
		await ingestSession(server.url, env("PIKA_E2E_TOKEN_DESKTOP"), large);
		check(await api.text(`sessions/${large.id}/export`) === large.text, "the 5,000-entry session does not export byte for byte");
		log(`loaded the 5,000-entry session ${large.id}`);
		const trace = await checkTrace(api, { mainId, childId: child.sessionId, stepId: step.sessionId, largeId: large.id });
		// Awkward shapes for the trajectory: long names and summaries, a failure, a compaction, no timings, no tools.
		const edges = edgeSessions();
		for (const session of [edges.edge, edges.chat]) await ingestSession(server.url, env("PIKA_E2E_TOKEN_LAPTOP"), session);
		await checkEdgeTraces(api, { edgeId: edges.edge.id, chatId: edges.chat.id });

		const browser = await openBrowser({ url: server.url, chrome: env("PIKA_E2E_CHROME"), artifacts: env("PIKA_E2E_ARTIFACTS"), profile: join(work, "chrome-profile") });
		try {
			await checkViewer(browser, {
				password,
				mainId,
				childId: child.sessionId,
				stepId: step.sessionId,
				runId: herderRun,
				largeId: large.id,
				desktopId: env("PIKA_E2E_ID_DESKTOP"),
				searchWord: SEARCH_WORD,
				prompts: [PROMPTS.inspect, PROMPTS.delegate, PROMPTS.herder, PROMPTS.offline, PROMPTS.resumed, PROMPTS.online, PROMPTS.local],
				herderPrompt: PROMPTS.herder,
				trace,
				edgeId: edges.edge.id,
				chatId: edges.chat.id,
			});
			await browser.go(`/s/${encodeURIComponent(mainId)}?view=transcript`);
			await browser.visible("[data-session-page='transcript'] [data-turn='0']");
			await browser.click("[data-work-strip='0']");
			await browser.visible("[data-turn-list] [data-context-button]");
			await browser.click("[data-turn-list] [data-context-button]");
			await browser.visible("[data-context-drawer]");
			await browser.visible("[data-context-drawer] [data-system-sections]");
			await browser.visible("[data-context-drawer] [data-context-message]");
			const drawerText = await browser.textOf("[data-context-drawer]");
			check(drawerText.toLowerCase().includes("context"), `ContextDrawer lacks "context" fidelity indicator: ${drawerText.slice(0, 200)}`);
			await browser.page.keyboard.press("Escape");
			await browser.page.waitForSelector("[data-context-drawer]", { hidden: true });
			browser.noProblems("while checking ContextDrawer context fidelity");
			log("browser: ContextDrawer context fidelity verified under inline_timing_v1");

			await checkRelay(browser, {
				url: server.url,
				api,
				root: join(work, "relay"),
				pidFile: env("PIKA_E2E_PI_PIDS"),
				ttlSeconds: Number(env("PIKA_RELAY_TTL_SECS")),
				machines: {
					a: { deviceId: env("PIKA_E2E_ID_WORKSTATION"), device: "workstation", token: env("PIKA_E2E_TOKEN_WORKSTATION"), name: "planner", project: "alpha" },
					b: { deviceId: env("PIKA_E2E_ID_NOTEBOOK"), device: "Bo's notebook", token: env("PIKA_E2E_TOKEN_NOTEBOOK"), name: "reviewer", project: "beta" },
				},
			});
			await checkNodeAndOwnerAuth({
				url: server.url,
				api,
				cwd,
				nodeId: env("PIKA_E2E_NODE_ID"),
				nodeCredential: env("PIKA_E2E_NODE_CREDENTIAL"),
				nodeBin: envOptional("PIKA_E2E_NODE_BIN"),
			});
			await checkAuth(browser, { serverUrl: server.url, password, cwd, agentDir, machineRoot, api, provider, local });
			log(`browser: ${browser.shots.length} screenshots`);
		} finally {
			await browser.close();
		}
		log("passed");
	} finally {
		watcher.stop();
		await pi?.shutdown();
		await ingest.drain(5_000).catch(() => {});
		await ingest.stop().catch(() => {});
		await provider.stop();
		restoreEnv();
	}
}

/**
 * A second machine, with its own agent dir and no host-config, joins via a cookie-minted `pkt_` ticket
 * from the Nodes page's Add Node modal; the browser renames it, toggles read access, revokes it, and signs out;
 * the login rate limit comes last, since every client here is 127.0.0.1.
 */
async function checkAuth(
	browser: Ui,
	options: {
		serverUrl: string;
		password: string;
		cwd: string;
		agentDir: string;
		machineRoot: string;
		api: ReadApi;
		provider: MockProvider;
		local: ReturnType<typeof fauxProvider>;
	},
): Promise<void> {
	const agent = join(options.machineRoot, "agent");
	const sessions = join(options.machineRoot, "sessions");
	for (const dir of [agent, sessions]) mkdirSync(dir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agent;
	let machineServer: { url: string; credential: string } | undefined;
	const machineIngest = new IngestService({
		dir: join(agent, "pika"),
		getServer: () => machineServer,
	});
	const ui = new ScriptedUI();
	const { notify, input, select } = ui.context();
	const openPi = () =>
		startPi({
			cwd: options.cwd,
			agentDir: agent,
			sessionDir: sessions,
			provider: options.provider,
			local: options.local,
			ingest: machineIngest,
			...(machineServer ? { serverUrl: machineServer.url } : {}),
			dialogs: { notify, input, select },
		});
	const machine: NewMachine = {
		agentDir: agent,
		ui,
		secrets: [env("PIKA_E2E_TOKEN_LAPTOP"), env("PIKA_E2E_TOKEN_DESKTOP")],
		pi: await openPi(),
		setServer(serverCfg) {
			machineServer = serverCfg;
			machineIngest.poke(0);
		},
		async restart() {
			await machine.pi.shutdown();
			machine.pi = await openPi();
		},
	};
	const t = { url: options.serverUrl, password: options.password, api: options.api, device: PAIRED_DEVICE, renamed: RENAMED_DEVICE };
	try {
		await browser.setTheme("light");
		const joined = await checkNodeJoinFlow(browser, machine, t);
		await checkRename(browser, t, joined);
		await checkNodes(browser, machine, t, joined);
		checkEqual(machine.pi.errors, [], "extension errors on the joined machine");
	} finally {
		await machine.pi.shutdown();
		await machineIngest.stop().catch(() => {});
		process.env.PI_CODING_AGENT_DIR = options.agentDir;
	}
	await checkBrowserSessions(browser, t);
	await checkLoginRateLimit(browser, t);
}

function herderRunId(cwd: string): string {
	const runs = readdirSync(join(cwd, ".git", "herder", "runs"));
	checkEqual(runs.length, 1, "the project has one Herder run");
	return runs[0]!;
}

/** Waits until the read API has returned every complete line of every session file. */
async function allServed(watcher: SessionWatcher, timeoutMs: number, label: string): Promise<void> {
	await waitFor(() => {
		watcher.scan();
		return [...watcher.files.values()].every((file) => !file.sessionId || [...file.written.keys()].every((offset) => file.served.has(offset)));
	}, timeoutMs, `the read API to return ${label}`, 100);
}

/** Every line written outside the outage reached the read API within `UPLOAD_MS`. */
function checkLatency(watcher: SessionWatcher, outage: { from: number; to: number }): void {
	let measured = 0;
	let worst = 0;
	const late: string[] = [];
	for (const file of watcher.files.values()) {
		if (!file.sessionId) continue;
		for (const [offset, written] of file.written) {
			const served = file.served.get(offset);
			check(served !== undefined, `${file.sessionId} byte ${offset} never reached the read API`);
			if (written >= outage.from && written <= outage.to) continue;
			measured++;
			worst = Math.max(worst, served - written);
			if (served - written > UPLOAD_MS) late.push(`${file.sessionId}@${offset}: ${served - written} ms`);
		}
	}
	check(late.length === 0, `entries reached the read API later than ${UPLOAD_MS} ms after they were written:\n  ${late.join("\n  ")}`);
	log(`upload latency: ${measured} entries, worst ${worst} ms`);
}

/** Every session file exports byte for byte. */
async function checkExports(api: ReadApi, watcher: SessionWatcher): Promise<void> {
	for (const { sessionId, path } of watcher.sessions()) {
		const exported = await api.text(`sessions/${sessionId}/export`);
		check(exported === read(path), `the export of ${sessionId} differs from ${path}`);
	}
	log(`${watcher.sessions().length} sessions export byte for byte`);
}

/**
 * Step 0a (`inline_timing_v1`): `GET /api/v1/requests/:id` returns 404; assistant calls carry `pi-extensions.timing`
 * custom entries and `GET sessions/:id/trace` inline timing fields (no `requestId`); context snapshots are
 * hash-deduplicated and match the model's system prompt.
 */
async function checkInlineTimingAndContext(
	api: ReadApi,
	provider: MockProvider,
	watcher: SessionWatcher,
	localContext: unknown[],
	mainId: string,
	mainFile: string,
): Promise<void> {
	const retired = await api.raw("requests/retired-e2e-check");
	checkEqual(retired.status, 404, "GET /api/v1/requests/:id returns 404 under inline_timing_v1");

	const byResponse = new Map<string, { sessionId: string; entry: Entry }>();
	const locals: { sessionId: string; entry: Entry }[] = [];
	const apiTimingByTarget = new Map<string, { sentAt?: number; responseAt?: number; firstTokenAt?: number; firstToken?: string }>();
	let totalLocalTimings = 0;
	let totalApiTimings = 0;

	for (const { sessionId, path } of watcher.sessions()) {
		const localTimings = timingEntries(path);
		totalLocalTimings += localTimings.length;
		const entries = (await allEntries(api, sessionId)) ?? [];
		const apiTimings = entries.filter((e) => e.type === "custom" && e.raw.customType === "pi-extensions.timing");
		totalApiTimings += apiTimings.length;
		checkEqual(apiTimings.length, localTimings.length, `uploaded pi-extensions.timing count for ${sessionId}`);

		for (const entry of apiTimings) {
			const data = entry.raw.data as { targetEntryId?: unknown; sentAt?: unknown; responseAt?: unknown; firstTokenAt?: unknown; firstToken?: unknown } | undefined;
			check(data && typeof data.targetEntryId === "string" && data.targetEntryId.length > 0, `pi-extensions.timing missing targetEntryId in ${sessionId}#${entry.seq}`);
			apiTimingByTarget.set(`${sessionId}:${data.targetEntryId}`, {
				sentAt: typeof data.sentAt === "number" ? data.sentAt : undefined,
				responseAt: typeof data.responseAt === "number" ? data.responseAt : undefined,
				firstTokenAt: typeof data.firstTokenAt === "number" ? data.firstTokenAt : undefined,
				firstToken: typeof data.firstToken === "string" ? data.firstToken : undefined,
			});
		}

		for (const entry of entries) {
			const message = entry.raw.message as { role?: string; responseId?: string; provider?: string } | undefined;
			if (entry.type !== "message" || message?.role !== "assistant") continue;
			check(entry.requestId === undefined, `assistant entry ${sessionId}#${entry.seq} must not carry requestId under inline_timing_v1`);
			if (message.provider === LOCAL_PROVIDER) locals.push({ sessionId, entry });
			else if (message.responseId) byResponse.set(message.responseId, { sessionId, entry });
		}
	}

	checkEqual(byResponse.size, provider.bodies.length, "one assistant entry per provider call");
	checkEqual(locals.length, 1, "one assistant entry from the local model");
	check(totalLocalTimings >= provider.bodies.length + 1, `expected >= ${provider.bodies.length + 1} pi-extensions.timing entries, got ${totalLocalTimings}`);
	checkEqual(totalApiTimings, totalLocalTimings, "total uploaded pi-extensions.timing entries match local JSONL");

	for (const responseId of provider.responseIds) {
		const found = byResponse.get(responseId);
		check(found, `no assistant entry carries the response ${responseId}`);
		const timing = found.entry.id ? apiTimingByTarget.get(`${found.sessionId}:${found.entry.id}`) : undefined;
		check(timing, `assistant entry ${found.sessionId}#${found.entry.seq} (${responseId}) lacks pi-extensions.timing`);
		check(
			typeof timing.sentAt === "number" && typeof timing.responseAt === "number" && typeof timing.firstTokenAt === "number",
			`pi-extensions.timing for ${responseId} lacks sentAt/responseAt/firstTokenAt: ${JSON.stringify(timing)}`,
		);
	}
	const localFound = locals[0]!;
	const localTiming = localFound.entry.id ? apiTimingByTarget.get(`${localFound.sessionId}:${localFound.entry.id}`) : undefined;
	check(localTiming && typeof localTiming.firstTokenAt === "number", `local model assistant entry lacks pi-extensions.timing firstTokenAt: ${JSON.stringify(localTiming)}`);

	// Hash-deduplicated context-snapshot verification on main session.
	const localSnaps = contextSnapshots(mainFile);
	const mainEntries = (await allEntries(api, mainId)) ?? [];
	const apiSnaps = mainEntries
		.filter((e) => e.type === "custom" && e.raw.customType === "pi-extensions.context-snapshot")
		.map((e) => e.raw.data as { hash: string; sections: Record<string, unknown>; tools: unknown[] });
	checkEqual(apiSnaps.length, localSnaps.length, "uploaded pi-extensions.context-snapshot count matches local JSONL");
	check(localSnaps.length >= 1, "main session recorded at least one pi-extensions.context-snapshot");
	const mainAssistants = readSessionEntries(mainFile).filter((e) => e.type === "message" && (e.message as { role?: string } | undefined)?.role === "assistant").length;
	check(localSnaps.length < mainAssistants, `context-snapshot entries (${localSnaps.length}) should be hash-deduplicated below assistant calls (${mainAssistants})`);
	for (let i = 0; i < localSnaps.length; i++) {
		const snap = localSnaps[i]!;
		check(/^[0-9a-f]{64}$/.test(snap.hash), `context-snapshot ${i} hash is not sha256 hex: ${snap.hash}`);
		checkEqual(snap.hash, sha256Hex(JSON.stringify({ sections: snap.sections, tools: snap.tools })), `context-snapshot ${i} hash matches sections+tools`);
		if (i > 0) check(snap.hash !== localSnaps[i - 1]!.hash, `consecutive context-snapshot ${i} repeated identical hash`);
	}
	check((localContext[0] as { role?: string } | undefined)?.role === "system", "the recorded localContext has no system message");
	const lastSnap = localSnaps.at(-1)!;
	check(lastSnap.sections && typeof lastSnap.sections === "object" && Object.keys(lastSnap.sections as Record<string, unknown>).length > 0, "last context-snapshot has non-empty sections");

	// Trace inline timing fields check on main session.
	const mainTrace = await api.get<Trace>(`sessions/${encodeURIComponent(mainId)}/trace`);
	check(mainTrace, "main session trace exists");
	const llmRecords = mainTrace.records.filter((r): r is TraceLlm => r.kind === "llm");
	check(llmRecords.length >= 1, "main trace has llm records");
	for (const rec of llmRecords) {
		check(!("requestId" in rec) || rec.requestId === undefined, `main trace llm seq ${rec.seq} must omit requestId under inline_timing_v1`);
		check(typeof rec.firstTokenAt === "number", `main trace llm seq ${rec.seq} missing inline firstTokenAt`);
	}
	check(llmRecords.some((r) => typeof r.sentAt === "number" && typeof r.responseAt === "number" && typeof r.firstTokenAt === "number"), "main trace llm records include sentAt/responseAt/firstTokenAt");

	log(`${provider.bodies.length} provider calls and 1 local call verified with inline timing (${totalApiTimings} timing entries), ${localSnaps.length} deduplicated context snapshots, and GET requests/:id -> 404`);
}

async function checkLinks(api: ReadApi, cwd: string, ids: { mainId: string; childId: string; stepId: string; runId: string }): Promise<void> {
	const { mainId, childId, stepId, runId } = ids;
	const main = await api.get<SessionDetail>(`sessions/${mainId}`);
	check(main, "the main session is missing");
	const child = main.children.find((item) => item.id === childId);
	check(child, `the main session does not list the subagent ${childId} as a child`);
	checkEqual(child.parentToolCallId, AGENT_CALL_ID, "the subagent links to the parent's Agent tool call");
	const childDetail = await api.get<SessionDetail>(`sessions/${childId}`);
	checkEqual({ parent: childDetail?.parentSessionId, kind: childDetail?.link?.kind, agentType: childDetail?.link?.agentType }, { parent: mainId, kind: "subagent", agentType: "worker" }, "the subagent's link");

	const stepDetail = await api.get<SessionDetail>(`sessions/${stepId}`);
	checkEqual({ parent: stepDetail?.parentSessionId, kind: stepDetail?.link?.kind, run: stepDetail?.herderRunId }, { parent: mainId, kind: "herder-step", run: runId }, "the Herder step session's link");
	const runDir = join(cwd, ".git", "herder", "runs", runId);
	const journal = read(join(runDir, "journal.jsonl")).split("\n").filter(Boolean);
	const run = await waitFor(async () => {
		const first = await api.get<RunDetail>(`herder/runs/${runId}`);
		if (!first) return undefined;
		const events = [...first.events];
		let cur = first;
		while (cur.truncated && cur.nextFrom !== undefined) {
			const next = await api.get<RunDetail>(`herder/runs/${runId}?from=${cur.nextFrom}`);
			if (!next || next.events.length === 0) break;
			events.push(...next.events);
			if (next.nextFrom === cur.nextFrom) break;
			cur = next;
		}
		const value: RunDetail = { ...first, events };
		return value.events.length === journal.length && value.goal !== undefined && value.plan !== undefined ? value : undefined;
	}, 10_000, "the Herder run's journal, goal, and plan");
	checkEqual(run.goal, read(join(runDir, "goal.md")), "the Herder run's goal");
	checkEqual(run.plan, read(join(runDir, "plan.md")), "the Herder run's plan");
	const step = run.steps.find((item) => item.sessionId === stepId);
	check(step, `the Herder run view lists no step with session ${stepId}: ${JSON.stringify(run.steps)}`);
	checkEqual({ role: step.role, status: step.status }, { role: "explorer", status: "ok" }, "the Herder step");
	log(`links: subagent → Agent call ${AGENT_CALL_ID}, step ${step.key} → session ${stepId} in run ${runId}`);
}

/**
 * The main session has one turn per user prompt plus one for the `/herder` prompt, and the subagent notice steered
 * between a tool result and the next model call stays inside the turn it interrupts.
 */
async function checkTurns(api: ReadApi, mainId: string, mainFile: string): Promise<void> {
	const entries = lines(mainFile);
	const role = (entry: Record<string, unknown> | undefined) => (entry?.message as { role?: string } | undefined)?.role;
	const users = entries.filter((entry) => entry.type === "message" && role(entry) === "user").length;
	const turns: Turn[] = [];
	let turnsCursor: string | null | undefined;
	do {
		const qs = turnsCursor
			? `sessions/${mainId}/turns?limit=1000&cursor=${encodeURIComponent(turnsCursor)}`
			: `sessions/${mainId}/turns?limit=1000`;
		const page = await api.get<{ items: Turn[]; nextCursor?: string | null }>(qs);
		if (!page) break;
		turns.push(...page.items);
		turnsCursor = page.nextCursor;
	} while (turnsCursor);
	checkEqual(turns.length, users + 1, "the main session's turns: one per user prompt plus one for the /herder prompt");
	const prompts = [PROMPTS.inspect, PROMPTS.delegate, PROMPTS.herder, PROMPTS.offline, PROMPTS.resumed, PROMPTS.online, PROMPTS.local];
	checkEqual(turns.length, prompts.length, "the main session's turn count");
	for (const [index, prompt] of prompts.entries()) {
		const userText = turns[index]!.userText;
		check(prompt === PROMPTS.herder ? userText.startsWith("/herder: run ") : userText.includes(prompt), `turn ${index} starts at ${JSON.stringify(userText.slice(0, 60))}, not the prompt ${JSON.stringify(prompt)}`);
	}

	const seq = entries.findIndex((entry) => entry.type === "custom_message" && entry.customType === NOTICE_TYPE && entry.display === true);
	check(seq > 0, "the main session has no displayed subagent notice");
	checkEqual(entries.filter((entry) => entry.customType === NOTICE_TYPE).length, 1, "subagent notices in the main session");
	const isPikaMeta = (entry: Record<string, unknown> | undefined) =>
		entry?.type === "custom" && (entry.customType === "pi-extensions.timing" || entry.customType === "pi-extensions.context-snapshot");
	let prevIdx = seq - 1;
	while (prevIdx >= 0 && isPikaMeta(entries[prevIdx])) prevIdx--;
	let nextIdx = seq + 1;
	while (nextIdx < entries.length && isPikaMeta(entries[nextIdx])) nextIdx++;
	const before = entries[prevIdx]?.message as { role?: string; toolCallId?: string } | undefined;
	checkEqual({ before: before?.role, call: before?.toolCallId, after: role(entries[nextIdx]) }, { before: "toolResult", call: NOTICE_AFTER_CALL_ID, after: "assistant" }, "the subagent notice's neighbours: it was delivered between a tool result and the next model call");
	const turn = turns.find((item) => item.startSeq <= seq && seq <= item.endSeq);
	check(turn, `no turn covers the notice at seq ${seq}`);
	checkEqual({ index: turn.index, modelCalls: turn.modelCalls, toolCalls: turn.toolCalls, finalText: turn.finalText }, { index: 0, modelCalls: 4, toolCalls: 3, finalText: "The data lists the crystals, and I fixed the typo in notes.md." }, "the turn the subagent notice interrupts");
	log(`turns: ${turns.length} for ${users} user prompts and /herder; the notice at seq ${seq} stays in turn 0`);
}

try {
	await main();
} catch (error) {
	process.stderr.write(`e2e: FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
	process.exitCode = 1;
}
