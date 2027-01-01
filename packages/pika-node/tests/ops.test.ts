/**
 * Unit and integration tests for RFC-004/006 operational modules:
 * `join`, `service`, `upgrade`, and `diagnostics`.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash, createPublicKey, sign as ed25519Sign, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { generateIdentity } from "@pika/protocol/crypto";
import { fromBase64Url, toBase64Url } from "@pika/protocol/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { AgentManager } from "../src/agent.ts";
import { activateJoinedNode, readStdin } from "../src/cli.ts";
import {
	collectDiagnostics,
	MAX_DIAGNOSTICS_LOG_BYTES,
	MAX_DIAGNOSTICS_LOG_LINES,
	redactSecrets,
	tailAndCapLog,
} from "../src/diagnostics.ts";
import { confirmDaemonIdle } from "../src/drain-probe.ts";
import { NodeError } from "../src/errors.ts";
import { buildJoinSigningPayload, joinNode, parseJoinTicket, postJoinRequest } from "../src/join.ts";
import {
	buildServiceSpec,
	checkLinuxLinger,
	detectServicePlatform,
	installService,
	parseLaunchctlServicePid,
	renderLaunchdPlist,
	renderSystemdUnit,
	renderWindowsSchtasksArgs,
} from "../src/service.ts";
import { openNodeDb } from "../src/node-db.ts";
import {
	addPending,
	type Config,
	loadConfig,
	readClients,
	readClientsFile,
	readPending,
	saveConfig,
	upsertClient,
	upsertClientFile,
} from "../src/store.ts";
import {
	assertIndependentReleaseOrigin,
	commitPendingUpgradeOnBoot,
	DEFAULT_RELEASE_REPO,
	DEFAULT_RELEASE_URL,
	EMBEDDED_PUBLISHER_PUBLIC_KEY_PEM,
	performUpgrade,
	readPendingUpgrade,
	type ReleaseManifest,
	resolveRunnableReleaseEntry,
	verifyManifestSignature,
} from "../src/upgrade.ts";
import { probeDaemonSocketWelcome, runSupervisedActivation } from "../src/upgrade-supervisor.mjs";
import { MOCK_AGENT_WORKER, readSessionIndexRows, readSessionRows, ROOT, seedSessionRows, tempHome, tempWorkspace } from "./support.ts";

const VALID_CREDENTIAL = `pkn_${"A".repeat(43)}`;
const VALID_SECRET = `pkt_${"B".repeat(43)}`;

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length > 0) {
		cleanups.pop()?.();
	}
});

function makeTempHome() {
	const home = tempHome();
	cleanups.push(home.cleanup);
	return home;
}

function makeTempDir() {
	const ws = tempWorkspace();
	cleanups.push(ws.cleanup);
	return ws.dir;
}

const writeJson600 = (file: string, data: unknown) => writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });

describe("join (RFC-004 §3.1.2)", () => {
	it("parses valid join tickets and normalizes hex pin to lowercase", () => {
		const upperHash = "ABCDEF0123456789".repeat(4);
		const parsed = parseJoinTicket(`  ${VALID_SECRET}.${upperHash}\n`);
		expect(parsed).toEqual({
			secret: VALID_SECRET,
			expectedAdminHash: upperHash.toLowerCase(),
		});
	});

	it("rejects malformed join tickets", () => {
		for (const bad of [
			"",
			VALID_SECRET,
			`pkn_${"A".repeat(43)}.${"a".repeat(64)}`,
			`pkt_short.${"a".repeat(64)}`,
			`${VALID_SECRET}.${"g".repeat(64)}`,
			`${VALID_SECRET}.${"a".repeat(63)}`,
		]) {
			expect(() => parseJoinTicket(bad)).toThrow(NodeError);
		}
	});

	it("computes SHA-256('pika-node/1 join' || pktSecret || nodeSpkiBytes)", () => {
		const spki = new Uint8Array([1, 2, 3, 4, 5, 6]);
		const actual = buildJoinSigningPayload(VALID_SECRET, spki);
		const expected = createHash("sha256").update("pika-node/1 join", "utf8").update(VALID_SECRET, "utf8").update(spki).digest();
		expect(Buffer.from(actual).equals(expected)).toBe(true);
	});

	it("enrolls node and writes admin client + server config after verifying adminSpki hash", async () => {
		const home = makeTempHome();
		const adminIdentity = await generateIdentity();
		const adminPublicKeyB64 = toBase64Url(adminIdentity.spki);
		const adminHash = createHash("sha256").update(adminIdentity.spki).digest("hex");
		const ticket = `${VALID_SECRET}.${adminHash}`;

		let capturedRequest: Record<string, unknown> | undefined;
		const fetchFn: typeof fetch = async (input, init) => {
			expect(String(input)).toBe("https://pika.example.com/api/node/join");
			expect(init?.method).toBe("POST");
			capturedRequest = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return new Response(
				JSON.stringify({
					nodeId: "node-123",
					name: "workstation",
					credential: VALID_CREDENTIAL,
					adminClient: {
						publicKey: adminPublicKeyB64,
						label: "Desktop Admin",
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		};

		const result = await joinNode({
			paths: home,
			serverUrl: "https://pika.example.com/",
			ticket,
			nodeName: "workstation",
			fetchFn,
		});

		expect(result.nodeId).toBe("node-123");
		expect(result.nodeName).toBe("workstation");
		expect(result.credential).toBe(VALID_CREDENTIAL);
		expect(result.adminClient?.role).toBe("admin");
		expect(result.adminClient?.fingerprint).toBe(adminHash);

		// Verify the ECDSA P-256 signature sent by joinNode.
		expect(capturedRequest?.ticket).toBe(VALID_SECRET);
		const nodeSpki = fromBase64Url(String(capturedRequest?.nodePublicKey));
		const sigBytes = fromBase64Url(String(capturedRequest?.signature));
		expect(nodeSpki).toBeDefined();
		expect(sigBytes).toBeDefined();
		const pubKey = await globalThis.crypto.subtle.importKey("spki", nodeSpki!, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
		const payload = buildJoinSigningPayload(VALID_SECRET, nodeSpki!);
		const validSig = await globalThis.crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pubKey, sigBytes!, new Uint8Array(payload));
		expect(validSig).toBe(true);

		// Verify persisted config.json and clients.json.
		const savedConfig = loadConfig(home);
		expect(savedConfig.server).toEqual({
			url: "https://pika.example.com",
			credential: VALID_CREDENTIAL,
		});
		const savedClients = readClients(home);
		expect(savedClients.clients).toHaveLength(1);
		expect(savedClients.clients[0]?.fingerprint).toBe(adminHash);
		expect(savedClients.clients[0]?.role).toBe("admin");
		expect(savedClients.clients[0]?.label).toBe("Desktop Admin");
	});

	it("aborts when tampered adminClient.publicKey mismatches expectedAdminHash, leaving node.sqlite clients and config.json untouched", async () => {
		const home = makeTempHome();
		const expectedAdmin = await generateIdentity();
		const attackerAdmin = await generateIdentity();
		const expectedHash = createHash("sha256").update(expectedAdmin.spki).digest("hex");
		const ticket = `${VALID_SECRET}.${expectedHash}`;

		// Pre-populate clients table and config.json to prove they remain completely untouched.
		const existingClient = {
			fingerprint: "0".repeat(64),
			publicKey: toBase64Url(expectedAdmin.spki),
			label: "PreExisting",
			addedAt: 1_000,
			role: "member" as const,
		};
		upsertClient(home, existingClient);
		const existingConfig: Config = { version: 1, roots: ["/tmp"] };
		saveConfig(home, existingConfig);
		const clientsBefore = readClients(home);
		const configBefore = readFileSync(home.config, "utf8");

		const fetchFn: typeof fetch = async () =>
			new Response(
				JSON.stringify({
					nodeId: "node-tampered",
					name: "tampered",
					credential: VALID_CREDENTIAL,
					adminClient: {
						publicKey: toBase64Url(attackerAdmin.spki),
						label: "Attacker",
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);

		await expect(
			joinNode({
				paths: home,
				serverUrl: "https://pika.example.com",
				ticket,
				fetchFn,
			}),
		).rejects.toMatchObject({ code: "permission_denied" });

		expect(readClients(home)).toEqual(clientsBefore);
		expect(readFileSync(home.config, "utf8")).toBe(configBefore);
	});

	it("aborts when adminClient is missing from response without creating node.sqlite or config.json", async () => {
		const home = makeTempHome();
		const expectedAdmin = await generateIdentity();
		const expectedHash = createHash("sha256").update(expectedAdmin.spki).digest("hex");
		const ticket = `${VALID_SECRET}.${expectedHash}`;

		const fetchFn: typeof fetch = async () =>
			new Response(
				JSON.stringify({
					nodeId: "node-missing-admin",
					name: "no-admin",
					credential: VALID_CREDENTIAL,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);

		await expect(
			joinNode({
				paths: home,
				serverUrl: "https://pika.example.com",
				ticket,
				fetchFn,
			}),
		).rejects.toMatchObject({ code: "permission_denied" });

		expect(existsSync(home.db)).toBe(false);
		expect(existsSync(home.config)).toBe(false);
	});

	it("retries idempotently on transient network drops and 503 responses", async () => {
		const home = makeTempHome();
		const adminIdentity = await generateIdentity();
		const adminHash = createHash("sha256").update(adminIdentity.spki).digest("hex");
		const ticket = `${VALID_SECRET}.${adminHash}`;

		const seenBodies: string[] = [];
		let attempts = 0;
		const fetchFn: typeof fetch = async (_input, init) => {
			attempts++;
			seenBodies.push(String(init?.body));
			if (attempts === 1) {
				throw new TypeError("network socket hang up");
			}
			if (attempts === 2) {
				return new Response(JSON.stringify({ error: "temporarily unavailable" }), { status: 503 });
			}
			return new Response(
				JSON.stringify({
					nodeId: "node-retried",
					name: "retry-host",
					credential: VALID_CREDENTIAL,
					adminClient: {
						publicKey: toBase64Url(adminIdentity.spki),
						label: "Admin",
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		};

		const result = await joinNode({
			paths: home,
			serverUrl: "https://pika.example.com",
			ticket,
			fetchFn,
			retryDelayMs: 5,
			maxRetries: 3,
		});

		expect(attempts).toBe(3);
		expect(seenBodies[0]).toBe(seenBodies[1]);
		expect(seenBodies[1]).toBe(seenBodies[2]);
		expect(result.nodeId).toBe("node-retried");
		expect(loadConfig(home).server?.credential).toBe(VALID_CREDENTIAL);
	});

	it("aborts stalled join requests via per-attempt timeout, notifies onRetry, and includes underlying cause", async () => {
		const retryNotices: Array<{ attempt: number; maxAttempts: number; error: string; delayMs: number }> = [];
		let attempts = 0;

		const stalledFetch: typeof fetch = async (_input, init) => {
			attempts++;
			return await new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener(
					"abort",
					() => reject(init.signal?.reason ?? new DOMException("aborted", "AbortError")),
					{ once: true },
				);
			});
		};

		await expect(
			postJoinRequest({
				endpoint: "https://pika.example.com/api/node/join",
				body: "{}",
				fetchFn: stalledFetch,
				requestTimeoutMs: 25,
				retryDelayMs: 5,
				maxRetries: 2,
				retryWindowMs: 5_000,
				onRetry: (info) => retryNotices.push(info),
			}),
		).rejects.toMatchObject({
			code: "io",
			message: expect.stringContaining("timed out after 25ms"),
		});

		expect(attempts).toBe(3);
		expect(retryNotices).toHaveLength(2);
		expect(retryNotices[0]).toMatchObject({ attempt: 1, maxAttempts: 3, delayMs: 5 });
		expect(retryNotices[1]).toMatchObject({ attempt: 2, maxAttempts: 3, delayMs: 5 });

		// Verify undici-style TypeError("fetch failed", { cause }) surfaces the errno code + cause message.
		const connRefused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" });
		const causeFetch: typeof fetch = async () => {
			throw new TypeError("fetch failed", { cause: connRefused });
		};
		await expect(
			postJoinRequest({
				endpoint: "https://pika.example.com/api/node/join",
				body: "{}",
				fetchFn: causeFetch,
				maxRetries: 0,
			}),
		).rejects.toMatchObject({
			code: "io",
			message: expect.stringContaining("ECONNREFUSED"),
		});
	});

	it("aborts joinNode when response body stalls after headers", async () => {
		const home = makeTempHome();
		const adminIdentity = await generateIdentity();
		const adminHash = createHash("sha256").update(adminIdentity.spki).digest("hex");
		const ticket = `${VALID_SECRET}.${adminHash}`;

		const hangingBodyFetch: typeof fetch = async () =>
			new Response(
				new ReadableStream({
					start() {
						// Intentionally never enqueue or close.
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);

		await expect(
			joinNode({
				paths: home,
				serverUrl: "https://pika.example.com",
				ticket,
				fetchFn: hangingBodyFetch,
				requestTimeoutMs: 30,
				maxRetries: 0,
			}),
		).rejects.toMatchObject({
			code: "io",
			message: expect.stringContaining("response body timed out"),
		});
	});

	it("readStdin resolves immediately on Enter in TTY mode without waiting for EOF and supports piped inputs", async () => {
		// 1. Interactive TTY: resolves on Enter without closing stream, writes prompt, and unrefs stdin.
		const ttyInput = Object.assign(new PassThrough(), {
			isTTY: true,
			unrefCalled: false,
			unref() {
				this.unrefCalled = true;
			},
		});
		const ttyOutput = new PassThrough();
		let promptWritten = "";
		ttyOutput.on("data", (chunk) => {
			promptWritten += String(chunk);
		});

		const pendingTty = readStdin("join ticket: ", { input: ttyInput, output: ttyOutput });
		ttyInput.write("  pkt_chunk1");
		ttyInput.write("_chunk2.deadbeef\r\n");
		// Intentionally do NOT call ttyInput.end() — must resolve without Ctrl+D!
		await expect(pendingTty).resolves.toBe("pkt_chunk1_chunk2.deadbeef");
		expect(promptWritten).toBe("join ticket: ");
		expect(ttyInput.unrefCalled).toBe(true);

		// 2. Interactive TTY: pressing Enter on an empty line returns "" immediately.
		const emptyTty = Object.assign(new PassThrough(), { isTTY: true });
		const pendingEmpty = readStdin("join ticket: ", { input: emptyTty, output: new PassThrough() });
		emptyTty.write("\n");
		await expect(pendingEmpty).resolves.toBe("");

		// 3. Non-TTY pipe without trailing newline (e.g. `printf '%s' "$TICKET" | pika-node join <url>`).
		const noNewlinePipe = new PassThrough();
		let pipedPrompt = "";
		const pipedOut = new PassThrough();
		pipedOut.on("data", (chunk) => {
			pipedPrompt += String(chunk);
		});
		const pendingNoNl = readStdin("join ticket: ", { input: noNewlinePipe, output: pipedOut });
		noNewlinePipe.end("pkt_no_newline.abcd");
		await expect(pendingNoNl).resolves.toBe("pkt_no_newline.abcd");
		expect(pipedPrompt).toBe("");

		// 4. Non-TTY pipe with leading blank lines and trailing newline (without closing).
		const blankPipe = new PassThrough();
		const pendingBlank = readStdin("join ticket: ", { input: blankPipe, output: new PassThrough() });
		blankPipe.write("\n  \npkt_after_blanks.1234\n");
		await expect(pendingBlank).resolves.toBe("pkt_after_blanks.1234");
	});
});

describe("service (RFC-004 §3.1.3)", () => {
	it("renders macOS launchd plist with RunAtLoad, KeepAlive, daemon.log, and PIKA_NODE_HOME", () => {
		const home = makeTempHome();
		const plist = renderLaunchdPlist({
			paths: home,
			binPath: "/usr/local/bin/pika-node",
			nodePath: "/usr/local/bin/node",
			homeDir: "/Users/alice",
		});

		expect(plist).toContain("<string>com.pika.node</string>");
		expect(plist).toContain("<key>RunAtLoad</key>");
		expect(plist).toContain("<key>KeepAlive</key>");
		expect(plist).toContain(`<string>${home.daemonLog}</string>`);
		expect(plist).toContain("<key>PIKA_NODE_HOME</key>");
		expect(plist).toContain(`<string>${home.home}</string>`);
		expect(plist).toContain("<key>HOME</key>");
		expect(plist).toContain("<string>/Users/alice</string>");
		expect(plist).toContain("<key>PATH</key>");
		expect(plist).toContain("/usr/local/bin");
		expect(plist).toContain("<string>/usr/local/bin/node</string>");
		expect(plist).toContain("<string>/usr/local/bin/pika-node</string>");
		expect(plist).toContain("<string>run</string>");

		expect(parseLaunchctlServicePid('{\n\t"Label" = "com.pika.node";\n\t"PID" = 42424;\n};')).toBe(42424);
		expect(parseLaunchctlServicePid("state = running\n\tpid = 88999\n")).toBe(88999);
		expect(parseLaunchctlServicePid('{\n\t"Label" = "com.pika.node";\n\t"LastExitStatus" = 32512;\n};')).toBeUndefined();

		const spec = buildServiceSpec({
			paths: home,
			binPath: "/usr/local/bin/pika-node",
			homeDir: "/Users/alice",
			platform: "darwin",
			env: {},
		});
		expect(spec.platform).toBe("darwin");
		expect(spec.targetPath).toBe("/Users/alice/Library/LaunchAgents/com.pika.node.plist");
		expect(spec.content).toContain("<key>HOME</key>");
		expect(spec.content).toContain("<key>PATH</key>");
		expect(spec.lingerStatus).toBe("not_applicable");
	});

	it("renders Linux systemd user unit with PATH and checks loginctl linger status", () => {
		const home = makeTempHome();
		const unit = renderSystemdUnit({
			paths: home,
			binPath: "/usr/local/bin/pika-node",
			nodePath: "/home/alice/.pika-node/runtime/node/bin/node",
			homeDir: "/home/alice",
		});

		expect(unit).toContain("Restart=always");
		expect(unit).toContain("RestartSec=2");
		expect(unit).toContain(`Environment=PIKA_NODE_HOME=${home.home}`);
		expect(unit).toContain('Environment="PATH=');
		expect(unit).toContain("/home/alice/.pika-node/runtime/node/bin");
		expect(unit).toContain("/home/alice/.local/bin");
		expect(unit).toContain("ExecStart=/home/alice/.pika-node/runtime/node/bin/node /usr/local/bin/pika-node run");

		const bareUnit = renderSystemdUnit({
			paths: home,
			binPath: "/usr/local/bin/pika-node",
		});
		expect(bareUnit).toContain("ExecStart=/usr/local/bin/pika-node run");

		expect(checkLinuxLinger("alice", () => "Linger=yes\n")).toEqual({ status: "enabled" });
		expect(checkLinuxLinger("alice", () => "Linger=no\n")).toEqual({
			status: "disabled",
			guidance: "Run: loginctl enable-linger alice",
		});
		expect(checkLinuxLinger("alice", () => undefined)).toEqual({ status: "unknown" });

		const specDisabled = buildServiceSpec({
			paths: home,
			binPath: "/usr/local/bin/pika-node",
			platform: "linux",
			env: {},
			user: "alice",
			execFn: () => "Linger=no\n",
		});
		expect(specDisabled.platform).toBe("linux");
		expect(specDisabled.lingerStatus).toBe("disabled");
		expect(specDisabled.lingerGuidance).toBe("Run: loginctl enable-linger alice");

		const specEnabled = buildServiceSpec({
			paths: home,
			binPath: "/usr/local/bin/pika-node",
			platform: "linux",
			env: {},
			user: "alice",
			execFn: () => "Linger=yes\n",
		});
		expect(specEnabled.lingerStatus).toBe("enabled");
		expect(specEnabled.lingerGuidance).toBeUndefined();
	});

	it("renders Windows schtasks arguments", () => {
		const home = makeTempHome();
		const args = renderWindowsSchtasksArgs({
			paths: home,
			binPath: "C:\\pika\\pika-node.cmd",
		});
		expect(args).toEqual(["/CREATE", "/F", "/SC", "ONLOGON", "/TN", "PikaNode", "/TR", '"C:\\pika\\pika-node.cmd" run']);

		const spec = buildServiceSpec({
			paths: home,
			binPath: "C:\\pika\\pika-node.cmd",
			platform: "win32",
			env: {},
		});
		expect(spec.platform).toBe("win32");
		expect(spec.targetPath).toBeUndefined();
		expect(spec.commands[0]).toContain("schtasks /CREATE /F /SC ONLOGON /TN PikaNode /TR");
	});

	it("falls back to container mode when container environment is detected", async () => {
		const home = makeTempHome();
		expect(detectServicePlatform("linux", { container: "docker" })).toBe("container");

		const executed: string[] = [];
		const spec = await installService({
			paths: home,
			binPath: "/usr/local/bin/pika-node",
			platform: "linux",
			env: { container: "docker" },
			dryRun: true,
			execFn: (cmd) => {
				executed.push(cmd);
				return "";
			},
		});
		expect(spec.platform).toBe("container");
		expect(spec.targetPath).toBeUndefined();
		expect(spec.lingerStatus).toBe("not_applicable");
		expect(spec.commands[0]).toContain("pika-node run");
		expect(executed).toHaveLength(0);
	});

	it("installService activates Linux systemd unit via daemon-reload/enable/restart and surfaces failures explicitly", async () => {
		const home = makeTempHome();
		const fakeHome = makeTempDir();
		const calls: Array<[string, string[]]> = [];

		const okSpec = await installService({
			paths: home,
			binPath: "/usr/local/bin/pika-node",
			nodePath: "/usr/local/bin/node",
			homeDir: fakeHome,
			platform: "linux",
			user: "alice",
			env: {},
			execFn: (cmd, args) => {
				calls.push([cmd, args]);
				if (cmd === "loginctl") return "Linger=no\n";
				return "";
			},
		});

		expect(okSpec.activated).toBe(true);
		expect(okSpec.activationError).toBeUndefined();
		expect(okSpec.targetPath).toBe(join(fakeHome, ".config", "systemd", "user", "pika-node.service"));
		expect(existsSync(okSpec.targetPath!)).toBe(true);
		expect(calls).toContainEqual(["systemctl", ["--user", "daemon-reload"]]);
		expect(calls).toContainEqual(["systemctl", ["--user", "enable", "pika-node.service"]]);
		expect(calls).toContainEqual(["systemctl", ["--user", "restart", "pika-node.service"]]);

		const failedSpec = await installService({
			paths: home,
			binPath: "/usr/local/bin/pika-node",
			homeDir: fakeHome,
			platform: "linux",
			user: "alice",
			env: {},
			execFn: (cmd) => {
				if (cmd === "loginctl") return "Linger=yes\n";
				return undefined;
			},
		});
		expect(failedSpec.activated).toBe(false);
		expect(failedSpec.activationError).toContain("systemctl --user daemon-reload failed");
	});

	it("activateJoinedNode installs service, restarts stale daemon, and falls back to direct start when service manager is unavailable", async () => {
		const home = makeTempHome();

		// 1. Happy path: existing daemon stopped, service activated, daemon answers on socket, link online.
		const events: string[] = [];
		let outText = "";
		let errText = "";
		const happy = await activateJoinedNode(home, "https://pika.example", {
			aliveFn: async () => true,
			stopFn: async () => {
				events.push("stop");
			},
			installServiceFn: async () => {
				events.push("installService");
				return {
					platform: "linux",
					targetPath: "/home/alice/.config/systemd/user/pika-node.service",
					content: "",
					commands: [],
					lingerStatus: "disabled",
					lingerGuidance: "Run: loginctl enable-linger alice",
					activated: true,
				};
			},
			waitForSocketFn: async () => {
				events.push("waitForSocket");
				return true;
			},
			startFn: async () => {
				events.push("start");
				return 1234;
			},
			waitForLinkFn: async () => ({ state: "online", url: "https://pika.example", node: "n1", nodeName: "homelab" }),
			stdout: { write: (s: string) => ((outText += s), true) },
			stderr: { write: (s: string) => ((errText += s), true) },
		});

		expect(events).toEqual(["stop", "installService", "waitForSocket"]);
		expect(happy.startedDirectly).toBe(false);
		expect(happy.daemonRunning).toBe(true);
		expect(happy.linkState?.state).toBe("online");
		expect(outText).toContain("service (linux): /home/alice/.config/systemd/user/pika-node.service");
		expect(outText).toContain("loginctl enable-linger alice");
		expect(outText).toContain("daemon: online (https://pika.example)");
		expect(errText).toBe("");

		// 2. Fallback path: systemd --user unavailable -> warns and starts daemon directly.
		let fallbackOut = "";
		let fallbackErr = "";
		let running = false;
		const fallback = await activateJoinedNode(home, "https://pika.example", {
			aliveFn: async () => running,
			installServiceFn: async () => ({
				platform: "linux",
				targetPath: "/home/alice/.config/systemd/user/pika-node.service",
				content: "",
				commands: [],
				lingerStatus: "unknown",
				activated: false,
				activationError: "systemctl --user daemon-reload failed: Failed to connect to bus",
			}),
			startFn: async () => {
				running = true;
				return 5678;
			},
			waitForLinkFn: async () => ({ state: "online", url: "https://pika.example" }),
			stdout: { write: (s: string) => ((fallbackOut += s), true) },
			stderr: { write: (s: string) => ((fallbackErr += s), true) },
		});

		expect(fallback.startedDirectly).toBe(true);
		expect(fallback.daemonRunning).toBe(true);
		expect(fallbackErr).toContain("could not activate linux background service");
		expect(fallbackErr).toContain("starting daemon directly");
		expect(fallbackOut).toContain("daemon: online (https://pika.example)");
	});
});

describe("upgrade (RFC-004 §3.1.3)", () => {
	function buildTestReleaseTarball(version: string, buildNumber: number, marker = "ok"): Buffer {
		const stageParent = mkdtempSync(join(tmpdir(), "pika-upgrade-fx-"));
		const rootFolder = `pika-node-${version}-${process.platform}-${process.arch}`;
		const rootDir = join(stageParent, rootFolder);
		const srcDir = join(rootDir, "packages", "pika-node", "src");
		mkdirSync(srcDir, { recursive: true });
		writeFileSync(srcDir + "/paths.ts", `export const VERSION = ${JSON.stringify(version)};\nexport const BUILD_NUMBER = ${buildNumber};\n`);
		writeFileSync(srcDir + "/cli.ts", `// marker:${marker}\nexport const MARKER = ${JSON.stringify(marker)};\n`);
		writeFileSync(join(rootDir, "release-metadata.json"), `${JSON.stringify({ version, buildNumber }, null, 2)}\n`);
		const tarballPath = join(stageParent, `${rootFolder}.tar.gz`);
		try {
			execFileSync("tar", ["-czf", tarballPath, "-C", stageParent, rootFolder], {
				env: { ...process.env, COPYFILE_DISABLE: "1" },
			});
			return readFileSync(tarballPath);
		} finally {
			rmSync(stageParent, { recursive: true, force: true });
		}
	}

	function makeTestReleaseFixture(
		options: {
			version?: string;
			buildNumber?: number;
			artifactUrl?: string;
			artifactContent?: string;
			rawNonTarball?: boolean;
			tamperSha?: boolean;
		} = {},
	) {
		const { publicKey, privateKey } = generateKeyPairSync("ed25519");
		const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
		const publicKeyDer = publicKey.export({ type: "spki", format: "der" });
		const version = options.version ?? "0.2.0";
		const buildNumber = options.buildNumber ?? 5;
		const artifactBytes = options.rawNonTarball
			? Buffer.from(options.artifactContent ?? "not-a-tarball", "utf8")
			: buildTestReleaseTarball(version, buildNumber, options.artifactContent ?? `v${version}-b${buildNumber}`);
		const sha256 = options.tamperSha ? "0".repeat(64) : createHash("sha256").update(artifactBytes).digest("hex");
		const platformKey = `${process.platform}-${process.arch}`;
		const artifactUrl = options.artifactUrl ?? `https://releases.example.com/artifacts/pika-node-${version}-${platformKey}.tar.gz`;
		const manifest: ReleaseManifest = {
			version,
			buildNumber,
			publishedAt: "2026-12-02T00:00:00Z",
			artifacts: {
				[platformKey]: {
					url: artifactUrl,
					sha256,
					size: artifactBytes.length,
				},
			},
		};
		const manifestJson = JSON.stringify(manifest);
		const sigBytes = ed25519Sign(null, Buffer.from(manifestJson, "utf8"), privateKey);
		const signature = toBase64Url(new Uint8Array(sigBytes));
		const envelope = { manifestJson, signature };

		return {
			publicKeyPem,
			publicKeyB64Url: toBase64Url(new Uint8Array(publicKeyDer)),
			manifest,
			manifestJson,
			signature,
			envelope,
			artifactBytes,
			artifactUrl,
			platformKey,
		};
	}

	const makeFixtureFetch =
		(fx: ReturnType<typeof makeTestReleaseFixture>, manifestSuffix = "manifest.json"): typeof fetch =>
		async (url) =>
			String(url).endsWith(manifestSuffix)
				? new Response(JSON.stringify(fx.envelope), { status: 200 })
				: new Response(new Uint8Array(fx.artifactBytes), { status: 200 });

	const makeTestAgentManager = (
		home: ReturnType<typeof makeTempHome>,
		wsDir: string,
		opts: { config?: () => Config; log?: (line: string) => void } = {},
	) =>
		new AgentManager({
			paths: home,
			userHome: wsDir,
			config: opts.config ?? (() => ({ version: 1 })),
			place: () => undefined,
			broadcast: () => {},
			log: opts.log ?? (() => {}),
			workerPath: MOCK_AGENT_WORKER,
		});

	it("ships a valid Ed25519 embedded publisher public key PEM", () => {
		const keyObj = createPublicKey(EMBEDDED_PUBLISHER_PUBLIC_KEY_PEM);
		expect(keyObj.asymmetricKeyType).toBe("ed25519");
	});

	it("rejects releaseUrl sharing origin with PIKA_URL and non-loopback http URLs", () => {
		expect(() => assertIndependentReleaseOrigin("https://pika.example.com/releases/manifest.json", "https://pika.example.com")).toThrow(
			expect.objectContaining({ code: "forbidden" }),
		);
		expect(() => assertIndependentReleaseOrigin("http://releases.example.com/manifest.json")).toThrow(
			expect.objectContaining({ code: "invalid" }),
		);
		expect(assertIndependentReleaseOrigin("http://127.0.0.1:9999/manifest.json", "https://pika.example.com").origin).toBe(
			"http://127.0.0.1:9999",
		);
		expect(assertIndependentReleaseOrigin("https://releases.example.com/manifest.json", "https://pika.example.com").origin).toBe(
			"https://releases.example.com",
		);
	});

	it("verifies valid Ed25519 signatures (PEM and base64url SPKI) and rejects tampered payloads", () => {
		const fx = makeTestReleaseFixture();
		expect(verifyManifestSignature(fx.manifestJson, fx.signature, fx.publicKeyPem)).toBe(true);
		expect(verifyManifestSignature(fx.manifestJson, fx.signature, fx.publicKeyB64Url)).toBe(true);
		expect(verifyManifestSignature(`${fx.manifestJson} `, fx.signature, fx.publicKeyPem)).toBe(false);
		expect(verifyManifestSignature(fx.manifestJson, fx.signature, EMBEDDED_PUBLISHER_PUBLIC_KEY_PEM)).toBe(false);
	});

	it("rejects upgrade when releaseUrl or artifact URL shares origin with config.server.url", async () => {
		const home = makeTempHome();
		const fx = makeTestReleaseFixture({
			artifactUrl: "https://pika.example.com/download/bin",
		});
		const config: Config = {
			version: 1,
			server: { url: "https://pika.example.com", credential: VALID_CREDENTIAL },
			buildNumber: 1,
		};

		// Same-origin manifest URL rejected before fetch.
		await expect(
			performUpgrade({
				paths: home,
				config,
				currentBuildNumber: 1,
				releaseUrl: "https://pika.example.com/manifest.json",
				publisherPublicKey: fx.publicKeyPem,
				fetchFn: async () => {
					throw new Error("should not fetch same-origin release");
				},
			}),
		).rejects.toMatchObject({ code: "forbidden" });

		// Independent manifest URL pointing to a same-origin artifact URL is also rejected.
		await expect(
			performUpgrade({
				paths: home,
				config,
				currentBuildNumber: 1,
				releaseUrl: "https://releases.example.com/manifest.json",
				publisherPublicKey: fx.publicKeyPem,
				fetchFn: async (url) => {
					if (String(url) === "https://releases.example.com/manifest.json") {
						return new Response(JSON.stringify(fx.envelope), { status: 200 });
					}
					throw new Error("should not download artifact from PIKA_URL origin");
				},
			}),
		).rejects.toMatchObject({ code: "forbidden" });
	});

	it("rejects invalid Ed25519 signature, downgrade, and SHA-256 mismatch", async () => {
		const home = makeTempHome();
		const config: Config = {
			version: 1,
			server: { url: "https://pika.example.com", credential: VALID_CREDENTIAL },
			buildNumber: 10,
		};

		// 1. Invalid Ed25519 signature.
		const badSigFx = makeTestReleaseFixture({ buildNumber: 11 });
		await expect(
			performUpgrade({
				paths: home,
				config,
				currentBuildNumber: 10,
				releaseUrl: "https://releases.example.com/manifest.json",
				publisherPublicKey: EMBEDDED_PUBLISHER_PUBLIC_KEY_PEM,
				fetchFn: async () => new Response(JSON.stringify(badSigFx.envelope), { status: 200 }),
			}),
		).rejects.toMatchObject({ code: "permission_denied" });

		// 2. Downgrade (buildNumber < current).
		const downgradeFx = makeTestReleaseFixture({ buildNumber: 9, version: "0.0.9" });
		await expect(
			performUpgrade({
				paths: home,
				config,
				currentBuildNumber: 10,
				releaseUrl: "https://releases.example.com/manifest.json",
				publisherPublicKey: downgradeFx.publicKeyPem,
				fetchFn: async () => new Response(JSON.stringify(downgradeFx.envelope), { status: 200 }),
			}),
		).rejects.toMatchObject({ code: "conflict" });

		// 3. Same buildNumber -> up_to_date without touching symlink.
		const sameFx = makeTestReleaseFixture({ buildNumber: 10, version: "0.1.0" });
		const sameResult = await performUpgrade({
			paths: home,
			config,
			currentBuildNumber: 10,
			releaseUrl: "https://releases.example.com/manifest.json",
			publisherPublicKey: sameFx.publicKeyPem,
			fetchFn: async () => new Response(JSON.stringify(sameFx.envelope), { status: 200 }),
		});
		expect(sameResult.status).toBe("up_to_date");
		expect(existsSync(home.runtimeLink)).toBe(false);

		// 4. SHA-256 mismatch.
		const badShaFx = makeTestReleaseFixture({ buildNumber: 11, tamperSha: true });
		await expect(
			performUpgrade({
				paths: home,
				config,
				currentBuildNumber: 10,
				releaseUrl: "https://releases.example.com/manifest.json",
				publisherPublicKey: badShaFx.publicKeyPem,
				fetchFn: makeFixtureFetch(badShaFx),
			}),
		).rejects.toMatchObject({ code: "conflict" });
		// 5. Legacy `{ manifest, signature }` envelope without `manifestJson` is rejected.
		const legacyFx = makeTestReleaseFixture({ buildNumber: 11 });
		await expect(
			performUpgrade({
				paths: home,
				config,
				currentBuildNumber: 10,
				releaseUrl: "https://releases.example.com/manifest.json",
				publisherPublicKey: legacyFx.publicKeyPem,
				fetchFn: async () => new Response(JSON.stringify({ manifest: legacyFx.manifest, signature: legacyFx.signature }), { status: 200 }),
			}),
		).rejects.toMatchObject({ code: "invalid" });
	});

	it("aborts without flipping symlink when active runs exceed drainTimeoutSec unless force: true", async () => {
		const home = makeTempHome();
		const oldTarget = join(home.home, "runtime", "releases", "b1-0.1.0");
		mkdirSync(oldTarget, { recursive: true });
		symlinkSync(oldTarget, home.runtimeLink);

		const fx = makeTestReleaseFixture({ buildNumber: 2, version: "0.2.0" });
		const config: Config = {
			version: 1,
			server: { url: "https://pika.example.com", credential: VALID_CREDENTIAL },
			buildNumber: 1,
		};

		const fetchFn = makeFixtureFetch(fx);

		const aborted = await performUpgrade({
			paths: home,
			config,
			currentBuildNumber: 1,
			releaseUrl: "https://releases.example.com/manifest.json",
			publisherPublicKey: fx.publicKeyPem,
			drainTimeoutSec: 0.01,
			activeRunsCount: () => 2,
			fetchFn,
		});

		expect(aborted.status).toBe("aborted");
		expect(aborted.activeRuns).toBe(2);
		expect(readlinkSync(home.runtimeLink)).toBe(oldTarget);

		// With force: true, proceeds and atomically flips symlink.
		const forced = await performUpgrade({
			paths: home,
			config,
			currentBuildNumber: 1,
			releaseUrl: "https://releases.example.com/manifest.json",
			publisherPublicKey: fx.publicKeyPem,
			drainTimeoutSec: 0,
			force: true,
			activeRunsCount: () => 2,
			waitForDrain: async () => false,
			fetchFn,
		});
		expect(forced.status).toBe("upgrading");
		expect(readlinkSync(home.runtimeLink)).toContain("b2-0.2.0");
	});

	it("unpacks a runnable runtime, defers config.buildNumber until boot commit, and rolls back on failed activation", async () => {
		const home = makeTempHome();
		const oldTarget = join(home.home, "runtime", "releases", "b2-0.2.0");
		mkdirSync(oldTarget, { recursive: true });
		symlinkSync(oldTarget, home.runtimeLink);

		const fx = makeTestReleaseFixture({
			buildNumber: 7,
			version: "0.7.0",
			artifactContent: "verified-release-v0.7.0",
		});
		const config: Config = {
			version: 1,
			server: { url: "https://pika.example.com", credential: VALID_CREDENTIAL },
			buildNumber: 2,
		};
		saveConfig(home, config);

		const fetchFn = makeFixtureFetch(fx, "pika-node-manifest.json");

		// 1. Staging without activateTarget unpacks runnable cli.ts + records pending-upgrade.json,
		//    and MUST NOT commit config.buildNumber before the target daemon boots.
		const staged = await performUpgrade({
			paths: home,
			config: loadConfig(home),
			saveConfig: (updated) => saveConfig(home, updated),
			currentVersion: "0.2.0",
			currentBuildNumber: 2,
			stageOnly: true,
			releaseUrl: "https://releases.example.com/pika-node-manifest.json",
			publisherPublicKey: fx.publicKeyB64Url,
			fetchFn,
		});

		expect(staged).toMatchObject({
			status: "upgrading",
			currentVersion: "0.2.0",
			targetVersion: "0.7.0",
			buildNumber: 7,
		});
		const linkTarget = readlinkSync(home.runtimeLink);
		expect(linkTarget).toBe(join(home.home, "runtime", "releases", "b7-0.7.0"));
		expect(resolveRunnableReleaseEntry(linkTarget)?.entry).toBe(join(linkTarget, "packages", "pika-node", "src", "cli.ts"));
		expect(readFileSync(join(linkTarget, "packages", "pika-node", "src", "cli.ts"), "utf8")).toContain("verified-release-v0.7.0");
		expect(readPendingUpgrade(home)?.targetBuildNumber).toBe(7);
		expect(loadConfig(home).buildNumber).toBe(2);

		// 2. A second upgrade call BEFORE the target daemon boots must NOT falsely return `up_to_date`.
		const secondBeforeBoot = await performUpgrade({
			paths: home,
			config: loadConfig(home),
			saveConfig: (updated) => saveConfig(home, updated),
			currentVersion: "0.2.0",
			currentBuildNumber: 2,
			stageOnly: true,
			releaseUrl: "https://releases.example.com/pika-node-manifest.json",
			publisherPublicKey: fx.publicKeyB64Url,
			fetchFn,
		});
		expect(secondBeforeBoot.status).toBe("upgrading");
		expect(loadConfig(home).buildNumber).toBe(2);

		// 3. Target daemon boots with wrong version or higher buildNumber -> MUST NOT commit (exact match required).
		expect(commitPendingUpgradeOnBoot(home, "0.7.1", 7, loadConfig, saveConfig)).toEqual({
			committed: false,
			targetBuildNumber: 7,
		});
		expect(commitPendingUpgradeOnBoot(home, "0.7.0", 8, loadConfig, saveConfig)).toEqual({
			committed: false,
			targetBuildNumber: 7,
		});
		expect(loadConfig(home).buildNumber).toBe(2);
		expect(readPendingUpgrade(home)?.targetBuildNumber).toBe(7);

		// Target daemon boots and reports exact v0.7.0 build 7 -> commits config.buildNumber and clears pending marker.
		const committed = commitPendingUpgradeOnBoot(home, "0.7.0", 7, loadConfig, saveConfig);
		expect(committed).toEqual({ committed: true, targetBuildNumber: 7 });
		expect(loadConfig(home).buildNumber).toBe(7);
		expect(readPendingUpgrade(home)).toBeUndefined();

		const afterBoot = await performUpgrade({
			paths: home,
			config: loadConfig(home),
			currentVersion: "0.7.0",
			currentBuildNumber: 7,
			releaseUrl: "https://releases.example.com/pika-node-manifest.json",
			publisherPublicKey: fx.publicKeyB64Url,
			fetchFn,
		});
		expect(afterBoot.status).toBe("up_to_date");

		// 4. Failed activation rolls runtime/current back to b7-0.7.0 without advancing config.buildNumber.
		const fx8 = makeTestReleaseFixture({ buildNumber: 8, version: "0.8.0" });
		await expect(
			performUpgrade({
				paths: home,
				config: loadConfig(home),
				saveConfig: (updated) => saveConfig(home, updated),
				currentVersion: "0.7.0",
				currentBuildNumber: 7,
				releaseUrl: "https://releases.example.com/pika-node-manifest.json",
				publisherPublicKey: fx8.publicKeyPem,
				activateTarget: async () => ({ version: "0.7.0", buildNumber: 7 }),
				fetchFn: makeFixtureFetch(fx8, "pika-node-manifest.json"),
			}),
		).rejects.toMatchObject({ code: "conflict" });
		expect(readlinkSync(home.runtimeLink)).toBe(linkTarget);
		expect(loadConfig(home).buildNumber).toBe(7);
		expect(readPendingUpgrade(home)).toBeUndefined();
	});

	it("uses a component-scoped node-stable channel URL matching DEFAULT_RELEASE_REPO", () => {
		expect(DEFAULT_RELEASE_REPO).toBe("minhuw/pika");
		expect(DEFAULT_RELEASE_URL).toBe("https://github.com/minhuw/pika/releases/download/node-stable/pika-node-manifest.json");
		expect(DEFAULT_RELEASE_URL).not.toContain("/releases/latest/");
	});

	it("reconciles managed launchd plist to runtime/current during upgrade and restores both symlink and plist on rollback", async () => {
		const home = makeTempHome();
		saveConfig(home, { version: 1, buildNumber: 1 });
		const relBase = join(home.home, "runtime", "releases");
		const prevDir = join(relBase, "b1-0.1.0");
		const badDir = join(relBase, "b2-0.2.0");
		mkdirSync(join(prevDir, "packages", "pika-node", "src"), { recursive: true });
		mkdirSync(join(badDir, "packages", "pika-node", "src"), { recursive: true });
		writeFileSync(join(prevDir, "packages", "pika-node", "src", "cli.ts"), "// prev\n");
		writeFileSync(join(badDir, "packages", "pika-node", "src", "cli.ts"), "// bad\n");
		symlinkSync(prevDir, home.runtimeLink);

		const fakeHomeDir = makeTempDir();
		const plistPath = join(fakeHomeDir, "Library", "LaunchAgents", "com.pika.node.plist");
		mkdirSync(join(fakeHomeDir, "Library", "LaunchAgents"), { recursive: true });
		const originalPlist = [
			'<?xml version="1.0" encoding="UTF-8"?>',
			'<plist version="1.0"><dict>',
			"\t<key>Label</key><string>com.pika.node</string>",
			"\t<key>ProgramArguments</key><array>",
			"\t\t<string>/opt/homebrew/bin/node</string>",
			"\t\t<string>/Applications/pika.app/Contents/Resources/pika-node/packages/pika-node/src/cli.ts</string>",
			"\t\t<string>run</string>",
			"\t</array>",
			"\t<key>EnvironmentVariables</key><dict>",
			"\t\t<key>PIKA_NODE_HOME</key>",
			`\t\t<string>${home.home}</string>`,
			"\t</dict>",
			"</dict></plist>",
		].join("\n");
		writeFileSync(plistPath, originalPlist, "utf8");

		const launchctlCalls: string[][] = [];
		let sawRuntimeCurrentPlist = false;
		let sawRuntimeCurrentLinkAtReload = false;

		await expect(
			runSupervisedActivation({
				home: home.home,
				targetDir: badDir,
				targetVersion: "0.2.0",
				targetBuildNumber: 2,
				platform: "darwin",
				homeDir: fakeHomeDir,
				uid: 501,
				readyTimeoutMs: 400,
				restoreTimeoutMs: 200,
				execFn: (cmd, args) => {
					if (cmd === "launchctl") {
						launchctlCalls.push(args);
						if (args[0] === "bootstrap" && !sawRuntimeCurrentPlist) {
							sawRuntimeCurrentPlist = readFileSync(plistPath, "utf8").includes(
								join(home.runtimeLink, "packages", "pika-node", "src", "cli.ts"),
							);
							sawRuntimeCurrentLinkAtReload = readlinkSync(home.runtimeLink) === badDir;
							// Simulate a premature buildNumber write before candidate dies: rollback MUST restore it.
							saveConfig(home, { version: 1, buildNumber: 2 });
						}
						return "state = running\n";
					}
					return "";
				},
			}),
		).rejects.toThrow(/did not answer/);

		expect(sawRuntimeCurrentPlist).toBe(true);
		expect(sawRuntimeCurrentLinkAtReload).toBe(true);
		expect(readlinkSync(home.runtimeLink)).toBe(prevDir);
		expect(readFileSync(plistPath, "utf8")).toBe(originalPlist);
		expect(loadConfig(home).buildNumber).toBe(1);
		expect(readPendingUpgrade(home)).toBeUndefined();
		expect(launchctlCalls.filter((a) => a[0] === "bootout").length).toBe(2);
		expect(launchctlCalls.filter((a) => a[0] === "bootstrap").length).toBe(2);
	});

	it("accepts real scripts/release-node.mjs self-contained tarball end-to-end and boots candidate daemon on socket", async () => {
		const home = makeTempHome();
		const outDir = makeTempDir();

		const { privateKey, publicKey } = generateKeyPairSync("ed25519");
		const keyFile = join(outDir, "test-ed25519.pem");
		writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }).toString(), { mode: 0o600 });
		const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

		const repoRoot = resolve(ROOT, "..", "..");
		const scriptPath = join(repoRoot, "scripts", "release-node.mjs");
		const platformKey = `${process.platform}-${process.arch}`;
		execFileSync(
			process.execPath,
			[
				scriptPath,
				"--version",
				"0.9.9",
				"--build-number",
				"99",
				"--sync-staged-build-number",
				"--platform",
				platformKey,
				"--signing-key-file",
				keyFile,
				"--out-dir",
				outDir,
			],
			{ cwd: repoRoot },
		);

		const envelopePath = join(outDir, "pika-node-manifest.json");
		expect(existsSync(envelopePath)).toBe(true);
		const envelopeText = readFileSync(envelopePath, "utf8");
		const parsedManifest = JSON.parse(JSON.parse(envelopeText).manifestJson) as {
			artifacts: Record<string, { artifact: string }>;
		};
		const tarballBytes = readFileSync(join(outDir, parsedManifest.artifacts[platformKey]!.artifact));

		saveConfig(home, { version: 1, buildNumber: 1 });
		const result = await performUpgrade({
			paths: home,
			config: loadConfig(home),
			saveConfig: (updated) => saveConfig(home, updated),
			currentVersion: "0.1.0",
			currentBuildNumber: 1,
			releaseUrl: "https://releases.example.com/pika-node-manifest.json",
			publisherPublicKey: pubPem,
			platformKey,
			deferRuntimeSwitch: true,
			activateTarget: async (ctx) =>
				runSupervisedActivation({
					home: home.home,
					targetDir: ctx.releaseDir,
					targetVersion: ctx.targetVersion,
					targetBuildNumber: ctx.targetBuildNumber,
					stopIfPreviouslyStopped: true,
				}),
			fetchFn: async (url) =>
				String(url).endsWith("/pika-node-manifest.json")
					? new Response(envelopeText, { status: 200 })
					: new Response(new Uint8Array(tarballBytes), { status: 200 }),
		});

		expect(result.status).toBe("upgrading");
		expect(result.targetVersion).toBe("0.9.9");
		expect(result.buildNumber).toBe(99);
		expect(loadConfig(home).buildNumber).toBe(99);
		expect(readPendingUpgrade(home)).toBeUndefined();
		const targetDir = readlinkSync(home.runtimeLink);
		expect(resolveRunnableReleaseEntry(targetDir)?.entry).toBe(join(targetDir, "packages", "pika-node", "src", "cli.ts"));

		// Verify every package in the unpacked release matches pnpm-lock.yaml, and every single loss fails.
		const stageLockedUrl = new URL("../../../scripts/stage-locked-node.mjs", import.meta.url).href;
		const { verifyStagedNodeModulesAgainstLockfile } = (await import(stageLockedUrl)) as {
			verifyStagedNodeModulesAgainstLockfile: (
				stageDir: string,
				root: string,
				opts?: { platform?: string },
			) => { checkedCount: number; packages: { relPath: string; dirPath: string; name: string; version: string }[] };
		};
		const verified = verifyStagedNodeModulesAgainstLockfile(targetDir, repoRoot, { platform: platformKey });
		expect(verified.checkedCount).toBeGreaterThan(100);

		// Remove each real packaged node_modules entry once (including nested copies and shims) and assert every loss fails.
		for (const pkg of verified.packages) {
			const pkgJsonPath = join(pkg.dirPath, "package.json");
			const orig = readFileSync(pkgJsonPath, "utf8");
			unlinkSync(pkgJsonPath);
			try {
				expect(() => verifyStagedNodeModulesAgainstLockfile(targetDir, repoRoot, { platform: platformKey })).toThrow();
			} finally {
				writeFileSync(pkgJsonPath, orig, "utf8");
			}
		}

		// Tampering a version stops verification and names the package.
		const piAiPkgPath = join(targetDir, "node_modules", "@earendil-works", "pi-ai", "package.json");
		expect(existsSync(piAiPkgPath)).toBe(true);
		const origPiAi = readFileSync(piAiPkgPath, "utf8");
		const piAiPkg = JSON.parse(origPiAi) as { version: string };
		writeFileSync(piAiPkgPath, JSON.stringify({ name: "@earendil-works/pi-ai", version: "99.0.0" }));
		try {
			expect(() => verifyStagedNodeModulesAgainstLockfile(targetDir, repoRoot, { platform: platformKey })).toThrow(
				new RegExp(`@earendil-works/pi-ai.*99\\.0\\.0.*${piAiPkg.version.replaceAll(".", "\\.")}`),
			);
		} finally {
			writeFileSync(piAiPkgPath, origPiAi, "utf8");
		}
	}, 120_000);

	it("catches every single package loss (top-level, transitive, optional, nested, shims) and foreign-platform additions across darwin-arm64, linux-x64, linux-arm64, and win32-x64", async () => {
		const repoRoot = resolve(ROOT, "..", "..");
		const stageLockedUrl = new URL("../../../scripts/stage-locked-node.mjs", import.meta.url).href;
		const { collectLockedNodeDependencies, scanInstalledNodeModules, verifyStagedNodeModulesAgainstLockfile } = (await import(stageLockedUrl)) as {
			collectLockedNodeDependencies: (
				root: string,
				opts?: { platform?: string; libc?: string },
			) => {
				workspacePackages: Map<string, { relDir: string; version: string }>;
				expectedVersions: Map<string, Set<string>>;
				importerEdges: Map<string, { name: string; version: string }>;
				snapshotsByNameVersion: Map<string, { snapKey: string; edges: Map<string, { name: string; version: string }> }[]>;
			};
			scanInstalledNodeModules: (dir: string) => { relPath: string; dirPath: string; name: string; version: string }[];
			verifyStagedNodeModulesAgainstLockfile: (
				stageDir: string,
				root: string,
				opts?: { platform?: string; libc?: string },
			) => { checkedCount: number; packages: { relPath: string; dirPath: string; name: string; version: string }[] };
		};

		const buildValidHoistedTree = (stageDir: string, platform: string) => {
			const { workspacePackages, expectedVersions, importerEdges, snapshotsByNameVersion } = collectLockedNodeDependencies(repoRoot, { platform });
			const writePkg = (dir: string, name: string, version: string) => {
				mkdirSync(dir, { recursive: true });
				writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version }), "utf8");
			};
			for (const [name, info] of workspacePackages) {
				if (info.relDir === "packages/pika-node") continue;
				writePkg(join(stageDir, "node_modules", ...name.split("/")), name, info.version);
			}
			const topVersion = new Map<string, string>();
			for (const [name, versions] of expectedVersions) {
				const direct = importerEdges.get(name)?.version;
				const chosen = direct && versions.has(direct) ? direct : [...versions].sort()[0]!;
				topVersion.set(name, chosen);
				writePkg(join(stageDir, "node_modules", ...name.split("/")), name, chosen);
			}
			for (const [nvKey, snaps] of snapshotsByNameVersion) {
				const at = nvKey.lastIndexOf("@");
				const parentName = nvKey.slice(0, at);
				const parentVer = nvKey.slice(at + 1);
				if (topVersion.get(parentName) !== parentVer) continue;
				const parentDir = join(stageDir, "node_modules", ...parentName.split("/"));
				const snap = snaps.find((s) => [...s.edges.entries()].some(([cn, cv]) => topVersion.get(cn) !== cv.version)) ?? snaps[0]!;
				for (const [childDep, childInfo] of snap.edges) {
					if (topVersion.get(childDep) !== childInfo.version) {
						writePkg(join(parentDir, "node_modules", ...childDep.split("/")), childInfo.name, childInfo.version);
					}
				}
			}
			for (const pkg of scanInstalledNodeModules(join(stageDir, "node_modules"))) {
				if (!pkg.relPath.includes("/node_modules/")) continue;
				const snaps = snapshotsByNameVersion.get(`${pkg.name}@${pkg.version}`) ?? [];
				if (!snaps.length) continue;
				for (const [childDep, childInfo] of snaps[0]!.edges) {
					if (topVersion.get(childDep) !== childInfo.version) {
						writePkg(join(pkg.dirPath, "node_modules", ...childDep.split("/")), childInfo.name, childInfo.version);
					}
				}
			}
		};

		const targets = [
			{ platform: "darwin-arm64", foreign: { name: "@ff-labs/fff-bin-linux-x64-gnu", version: "0.11.0" } },
			{ platform: "linux-x64", foreign: { name: "@ff-labs/fff-bin-darwin-arm64", version: "0.11.0" } },
			{ platform: "linux-arm64", foreign: { name: "@ff-labs/fff-bin-darwin-arm64", version: "0.11.0" } },
			{ platform: "win32-x64", foreign: { name: "@ff-labs/fff-bin-linux-x64-gnu", version: "0.11.0" } },
		];

		for (const { platform, foreign } of targets) {
			const stageDir = makeTempDir();
			buildValidHoistedTree(stageDir, platform);
			const baseline = verifyStagedNodeModulesAgainstLockfile(stageDir, repoRoot, { platform });
			expect(baseline.checkedCount).toBeGreaterThan(130);

			let caught = 0;
			const missed: string[] = [];
			for (const pkg of baseline.packages) {
				const pkgJson = join(pkg.dirPath, "package.json");
				const saved = readFileSync(pkgJson, "utf8");
				unlinkSync(pkgJson);
				try {
					verifyStagedNodeModulesAgainstLockfile(stageDir, repoRoot, { platform });
					missed.push(`${pkg.relPath} (${pkg.name}@${pkg.version})`);
				} catch {
					caught++;
				} finally {
					writeFileSync(pkgJson, saved, "utf8");
				}
			}
			expect(missed).toEqual([]);
			expect(caught).toBe(baseline.packages.length);

			// Foreign-platform package addition must fail loudly and name the package.
			const foreignDir = join(stageDir, "node_modules", ...foreign.name.split("/"));
			mkdirSync(foreignDir, { recursive: true });
			writeFileSync(join(foreignDir, "package.json"), JSON.stringify(foreign), "utf8");
			expect(() => verifyStagedNodeModulesAgainstLockfile(stageDir, repoRoot, { platform })).toThrow(
				new RegExp(foreign.name.replaceAll("/", "\\/")),
			);
			rmSync(foreignDir, { recursive: true, force: true });

			// Unexpected non-node package from outside the locked prod graph must fail loudly.
			const extraDir = join(stageDir, "node_modules", "monaco-editor");
			mkdirSync(extraDir, { recursive: true });
			writeFileSync(join(extraDir, "package.json"), JSON.stringify({ name: "monaco-editor", version: "0.50.0" }), "utf8");
			expect(() => verifyStagedNodeModulesAgainstLockfile(stageDir, repoRoot, { platform })).toThrow(/monaco-editor@0\.50\.0/);
		}
	});

	it("retries --prefer-offline when --offline omits a target-platform optional package and refuses foreign --platform", async () => {
		const repoRoot = resolve(ROOT, "..", "..");
		const stageLockedUrl = new URL("../../../scripts/stage-locked-node.mjs", import.meta.url).href;
		const { stageLockedNodeRuntime } = (await import(stageLockedUrl)) as {
			stageLockedNodeRuntime: (opts: {
				repoRoot: string;
				stageDir: string;
				platform?: string;
				hostPlatform?: string;
				execFile?: (bin: string, args: string[], opts: { cwd: string }) => unknown;
			}) => { checkedCount: number };
		};

		// 1. Minimal synthetic repo with a target-platform optional package: --offline exits 0 without it -> must retry --prefer-offline!
		const miniRepo = makeTempDir();
		mkdirSync(join(miniRepo, "packages", "pika-node", "src"), { recursive: true });
		mkdirSync(join(miniRepo, "packages", "protocol", "src"), { recursive: true });
		mkdirSync(join(miniRepo, "packages", "agent-modules"), { recursive: true });
		mkdirSync(join(miniRepo, "packages", "docs-text", "src"), { recursive: true });
		for (const f of ["merge.ts", "diff.ts", "local-images.ts"]) {
			writeFileSync(join(miniRepo, "packages", "docs-text", "src", f), "export {};\n");
		}
		writeFileSync(join(miniRepo, "package.json"), JSON.stringify({ name: "mini-root", private: true }));
		writeFileSync(join(miniRepo, "pnpm-workspace.yaml"), 'packages:\n  - "packages/*"\n');
		writeFileSync(
			join(miniRepo, "packages", "pika-node", "package.json"),
			JSON.stringify({
				name: "@pika/node",
				version: "0.9.1",
				dependencies: { "@pika/protocol": "workspace:*", "@pika/agent-modules": "workspace:*", fff: "1.0.0" },
			}),
		);
		writeFileSync(join(miniRepo, "packages", "pika-node", "src", "cli.ts"), "export {};\n");
		writeFileSync(join(miniRepo, "packages", "protocol", "package.json"), JSON.stringify({ name: "@pika/protocol", version: "0.9.1", exports: { ".": "./src/index.ts" } }));
		writeFileSync(join(miniRepo, "packages", "protocol", "src", "index.ts"), "export {};\n");
		writeFileSync(join(miniRepo, "packages", "agent-modules", "package.json"), JSON.stringify({ name: "@pika/agent-modules", version: "0.9.1", exports: { "./manifest": "./manifest.ts" } }));
		writeFileSync(join(miniRepo, "packages", "agent-modules", "manifest.ts"), "export {};\n");
		writeFileSync(
			join(miniRepo, "pnpm-lock.yaml"),
			[
				"lockfileVersion: '9.0'",
				"",
				"importers:",
				"  .: {}",
				"  packages/pika-node:",
				"    dependencies:",
				"      '@pika/protocol':",
				"        specifier: workspace:*",
				"        version: link:../protocol",
				"      '@pika/agent-modules':",
				"        specifier: workspace:*",
				"        version: link:../agent-modules",
				"      fff:",
				"        specifier: 1.0.0",
				"        version: 1.0.0",
				"  packages/protocol: {}",
				"  packages/agent-modules: {}",
				"",
				"packages:",
				"  fff@1.0.0:",
				"    resolution: {integrity: sha512-aaa}",
				"  fff-darwin-arm64@1.0.0:",
				"    resolution: {integrity: sha512-bbb}",
				"    cpu: [arm64]",
				"    os: [darwin]",
				"  fff-linux-x64@1.0.0:",
				"    resolution: {integrity: sha512-ccc}",
				"    cpu: [x64]",
				"    os: [linux]",
				"",
				"snapshots:",
				"  fff@1.0.0:",
				"    optionalDependencies:",
				"      fff-darwin-arm64: 1.0.0",
				"      fff-linux-x64: 1.0.0",
				"  fff-darwin-arm64@1.0.0:",
				"    optional: true",
				"  fff-linux-x64@1.0.0:",
				"    optional: true",
				"",
			].join("\n"),
		);

		const seenArgs: string[][] = [];
		const stageOut = makeTempDir();
		const res = stageLockedNodeRuntime({
			repoRoot: miniRepo,
			stageDir: stageOut,
			platform: "darwin-arm64",
			hostPlatform: "darwin-arm64",
			execFile: (_bin, args, opts) => {
				seenArgs.push([...args]);
				// Always write fff; only write fff-darwin-arm64 on --prefer-offline (simulating incomplete offline store).
				mkdirSync(join(opts.cwd, "node_modules", "fff"), { recursive: true });
				writeFileSync(join(opts.cwd, "node_modules", "fff", "package.json"), JSON.stringify({ name: "fff", version: "1.0.0" }));
				if (args.includes("--prefer-offline")) {
					mkdirSync(join(opts.cwd, "node_modules", "fff-darwin-arm64"), { recursive: true });
					writeFileSync(join(opts.cwd, "node_modules", "fff-darwin-arm64", "package.json"), JSON.stringify({ name: "fff-darwin-arm64", version: "1.0.0" }));
				}
			},
		});
		expect(res.checkedCount).toBe(4); // fff, fff-darwin-arm64, @pika/protocol, @pika/agent-modules
		expect(seenArgs).toHaveLength(2);
		expect(seenArgs[0]).toEqual(expect.arrayContaining(["--frozen-lockfile", "--offline"]));
		expect(seenArgs[1]).toEqual(expect.arrayContaining(["--frozen-lockfile", "--prefer-offline"]));

		// If even --prefer-offline omits the platform optional package, packing stops and names it.
		expect(() =>
			stageLockedNodeRuntime({
				repoRoot: miniRepo,
				stageDir: makeTempDir(),
				platform: "darwin-arm64",
				hostPlatform: "darwin-arm64",
				execFile: (_bin, _args, opts) => {
					mkdirSync(join(opts.cwd, "node_modules", "fff"), { recursive: true });
					writeFileSync(join(opts.cwd, "node_modules", "fff", "package.json"), JSON.stringify({ name: "fff", version: "1.0.0" }));
				},
			}),
		).toThrow(/fff-darwin-arm64@1\.0\.0/);

		// 2. Foreign --platform is refused with a clear sentence.
		expect(() =>
			stageLockedNodeRuntime({
				repoRoot: miniRepo,
				stageDir: makeTempDir(),
				platform: "linux-x64",
				hostPlatform: "darwin-arm64",
			}),
		).toThrow(/Cannot pack pika-node for linux-x64 on host darwin-arm64/);

		const foreignPlatform = process.platform === "darwin" ? "linux-x64" : "darwin-arm64";
		const scriptPath = join(repoRoot, "scripts", "release-node.mjs");
		let cliErr = "";
		try {
			execFileSync(
				process.execPath,
				[
					scriptPath,
					"--version",
					"0.9.9",
					"--build-number",
					"99",
					"--sync-staged-build-number",
					"--platform",
					foreignPlatform,
					"--allow-unsigned",
					"--out-dir",
					makeTempDir(),
				],
				{ cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] },
			);
		} catch (e) {
			const err = e as { stderr?: Buffer | string };
			cliErr = String(err.stderr ?? "");
		}
		expect(cliErr).toContain(`Cannot pack pika-node for ${foreignPlatform}`);
	}, 60_000);

	it("independently rolls back runtime/current and restarts previous daemon when candidate crashes or reports wrong build", async () => {
		const home = makeTempHome();
		saveConfig(home, { version: 1, buildNumber: 1 });

		const makeMockDaemonScript = (version: string, buildNumber: number, mode: "serve" | "crash") => {
			if (mode === "crash") {
				return 'import "nonexistent-missing-package-for-rollback-test";\n';
			}
			return `
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
const home = process.env.PIKA_NODE_HOME;
const runDir = join(home, "run");
mkdirSync(runDir, { recursive: true, mode: 0o700 });
const sockPath = join(runDir, "daemon.sock");
const pidPath = join(runDir, "daemon.pid");
rmSync(sockPath, { force: true });
const srv = createServer((s) => {
  s.setEncoding("utf8");
  let buf = "";
  s.on("data", (chunk) => {
    buf += chunk;
    if (buf.includes("\\n")) {
      s.write(JSON.stringify({ type: "welcome", version: ${JSON.stringify(version)}, buildNumber: ${buildNumber}, activeRuns: 0 }) + "\\n");
    }
  });
});
srv.listen(sockPath, () => {
  writeFileSync(pidPath, String(process.pid) + "\\n");
});
const stop = () => {
  srv.close(() => {
    rmSync(sockPath, { force: true });
    rmSync(pidPath, { force: true });
    process.exit(0);
  });
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`;
		};

		const relBase = join(home.home, "runtime", "releases");
		const prevDir = join(relBase, "b1-0.1.0");
		const crashDir = join(relBase, "b2-0.2.0");
		const wrongBuildDir = join(relBase, "b3-0.3.0");
		for (const d of [prevDir, crashDir, wrongBuildDir]) {
			mkdirSync(join(d, "packages", "pika-node", "src"), { recursive: true });
		}
		const prevCli = join(prevDir, "packages", "pika-node", "src", "cli.ts");
		writeFileSync(prevCli, makeMockDaemonScript("0.1.0", 1, "serve"), "utf8");
		writeFileSync(join(crashDir, "packages", "pika-node", "src", "cli.ts"), makeMockDaemonScript("0.2.0", 2, "crash"), "utf8");
		writeFileSync(join(wrongBuildDir, "packages", "pika-node", "src", "cli.ts"), makeMockDaemonScript("0.3.0", 99, "serve"), "utf8");

		mkdirSync(join(home.home, "runtime"), { recursive: true });
		symlinkSync(prevDir, home.runtimeLink);

		// Boot the previous daemon first so rollback has a real live daemon to restore.
		const prevProc = spawn(process.execPath, [prevCli, "run"], {
			env: { ...process.env, PIKA_NODE_HOME: home.home },
			stdio: "ignore",
		});
		cleanups.push(() => {
			try {
				const pid = Number(readFileSync(home.pid, "utf8").trim());
				if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid, "SIGTERM");
			} catch {
				// Already stopped.
			}
			try {
				prevProc.kill("SIGTERM");
			} catch {
				// Already stopped.
			}
		});
		for (let i = 0; i < 50; i += 1) {
			const w = await probeDaemonSocketWelcome(home.socket, 200);
			if (w.reachable) break;
			await new Promise((r) => setTimeout(r, 50));
		}
		expect(await probeDaemonSocketWelcome(home.socket)).toMatchObject({ reachable: true, version: "0.1.0", buildNumber: 1 });

		// 1. Candidate crashes immediately on missing import -> rolls back symlink AND restarts old daemon!
		await expect(
			runSupervisedActivation({
				home: home.home,
				targetDir: crashDir,
				targetVersion: "0.2.0",
				targetBuildNumber: 2,
				readyTimeoutMs: 5_000,
			}),
		).rejects.toThrow(/exited before socket readiness/i);
		expect(readlinkSync(home.runtimeLink)).toBe(prevDir);
		expect(loadConfig(home).buildNumber).toBe(1);
		expect(readPendingUpgrade(home)).toBeUndefined();
		expect(await probeDaemonSocketWelcome(home.socket)).toMatchObject({ reachable: true, version: "0.1.0", buildNumber: 1 });

		// 2. Candidate boots but reports mismatched buildNumber (99 != 3) -> kills candidate, rolls back symlink, restarts old daemon!
		await expect(
			runSupervisedActivation({
				home: home.home,
				targetDir: wrongBuildDir,
				targetVersion: "0.3.0",
				targetBuildNumber: 3,
				readyTimeoutMs: 5_000,
			}),
		).rejects.toThrow(/expected exact v0\.3\.0 build 3/i);
		expect(readlinkSync(home.runtimeLink)).toBe(prevDir);
		expect(loadConfig(home).buildNumber).toBe(1);
		expect(readPendingUpgrade(home)).toBeUndefined();
		expect(await probeDaemonSocketWelcome(home.socket)).toMatchObject({ reachable: true, version: "0.1.0", buildNumber: 1 });
	}, 20_000);

	it("preserves unknown optional fields in config.json & clients and persists unified state cleanly in node.sqlite", async () => {
		const home = makeTempHome();
		const wsDir = makeTempDir();

		// Seed v1 config.json (including nested server unknown field) and node.sqlite clients & sessions.
		writeJson600(home.config, {
			version: 1,
			desktop: "off",
			server: { url: "https://hub.example.com", credential: `pkn_${"a".repeat(43)}`, futureServerRegion: "us-west" },
			futureConfigChannel: { canary: true },
		});
		upsertClient(home, {
			fingerprint: "a".repeat(64),
			publicKey: "pubA",
			label: "Old",
			addedAt: 1000,
			role: "member",
			futureClientTag: "keep-entry",
		} as Parameters<typeof upsertClient>[1]);
		seedSessionRows(home, [
			{
				agentId: "a_keep_1",
				sessionId: "sess_keep_1",
				rootSessionId: "sess_keep_1",
				kind: "agent",
				cwd: wsDir,
				realCwd: wsDir,
				name: "Before Rename",
				runState: "hibernated",
			},
			{
				agentId: "c_keep_1",
				sessionId: "sess_conv_1",
				rootSessionId: "sess_conv_1",
				kind: "conversation",
				cwd: wsDir,
				realCwd: wsDir,
				name: "Conv Before",
				runState: "hibernated",
			},
		]);

		// 1. Modify a known field in config.json and save -> top-level & nested server unknown fields must survive.
		const cfg = loadConfig(home);
		cfg.desktop = "view";
		saveConfig(home, cfg);
		const savedCfg = JSON.parse(readFileSync(home.config, "utf8")) as Record<string, unknown> & {
			server?: Record<string, unknown>;
		};
		expect(savedCfg.desktop).toBe("view");
		expect(savedCfg.futureConfigChannel).toEqual({ canary: true });
		expect(savedCfg.server?.futureServerRegion).toBe("us-west");

		// 1b. Pending clients persist in node.sqlite pending_clients table.
		addPending(home, { fingerprint: "c".repeat(64), publicKey: "pubC", label: "Pending", at: Date.now() });
		expect(readPending(home).some((p) => p.fingerprint === "c".repeat(64))).toBe(true);

		// 2. Modify clients table via upsertClient -> existing client's unknown extra field survives.
		upsertClient(home, { fingerprint: "b".repeat(64), publicKey: "pubB", label: "New", addedAt: 2000, role: "admin" });
		const savedClients = readClients(home).clients as unknown as Array<Record<string, unknown>>;
		expect(savedClients.find((c) => c.fingerprint === "a".repeat(64))?.futureClientTag).toBe("keep-entry");
		expect(savedClients.find((c) => c.fingerprint === "b".repeat(64))?.role).toBe("admin");

		// 3. Load unified sessions table with AgentManager: coding agents mutate/persist cleanly while legacy conversation rows are tolerated and untouched on disk.
		const manager = makeTestAgentManager(home, wsDir, { config: () => loadConfig(home) });
		try {
			expect(manager.list({ includeArchived: true }).agents.map((a) => a.agentId)).toEqual(["a_keep_1"]);
			await manager.archive({ agentId: "a_keep_1", archived: true, pinned: true });

			const rows = readSessionRows(home);
			const savedAgent = rows.find((r) => r.agent_id === "a_keep_1");
			expect(savedAgent?.kind).toBe("agent");
			expect(savedAgent?.archived).toBe(1);
			expect(savedAgent?.pinned).toBe(1);

			const savedConv = rows.find((r) => r.agent_id === "c_keep_1");
			expect(savedConv?.kind).toBe("conversation");

			const savedIdx = readSessionIndexRows(home);
			expect(savedIdx.sess_keep_1?.agentId).toBe("a_keep_1");
			expect(savedIdx.sess_conv_1?.agentId).toBe("c_keep_1");
		} finally {
			await manager.shutdown();
		}
	}, 15_000);

	it("confirmDaemonIdle queries welcome.activeRuns and fails closed when activeRuns cannot be confirmed", async () => {
		const home = makeTempHome();
		mkdirSync(home.run, { recursive: true });

		// 1. Live state.json lacking `activeRuns` and no socket -> fail closed (`unconfirmed_idle`).
		writeFileSync(home.state, JSON.stringify({ version: "0.2.0", pid: 77777 }));
		const noSocketFailClosed = await confirmDaemonIdle(home, { isPidAlive: (pid) => pid === 77777 });
		expect(noSocketFailClosed).toMatchObject({ running: true, confirmedIdle: false, reason: "unconfirmed_idle" });

		// 2. Socket `welcome` drives exact idle/busy confirmation (and fails closed if `activeRuns` is missing).
		let mockActiveRuns: number | undefined;
		const srv = createServer((socket) => {
			socket.setEncoding("utf8");
			let buf = "";
			socket.on("data", (chunk) => {
				buf += chunk;
				for (;;) {
					const nl = buf.indexOf("\n");
					if (nl < 0) break;
					const msg = JSON.parse(buf.slice(0, nl)) as { type?: string };
					buf = buf.slice(nl + 1);
					if (msg.type === "hello") {
						socket.write(
							`${JSON.stringify({
								type: "welcome",
								version: "0.2.0",
								buildNumber: 2,
								...(mockActiveRuns !== undefined ? { activeRuns: mockActiveRuns } : {}),
								protocolVersion: 1,
							})}\n`,
						);
					}
				}
			});
		});
		await new Promise<void>((resolveListen) => srv.listen(home.socket, resolveListen));
		cleanups.push(() => srv.close());

		const unconfirmed = await confirmDaemonIdle(home, { isPidAlive: (pid) => pid === 77777 });
		expect(unconfirmed).toMatchObject({
			running: true,
			confirmedIdle: false,
			reason: "unconfirmed_idle",
		});

		mockActiveRuns = 2;
		const busy = await confirmDaemonIdle(home, { isPidAlive: (pid) => pid === 77777 });
		expect(busy).toMatchObject({
			running: true,
			confirmedIdle: false,
			activeRuns: 2,
			reason: "active_runs",
		});

		mockActiveRuns = 0;
		const idle = await confirmDaemonIdle(home, { isPidAlive: (pid) => pid === 77777 });
		expect(idle).toMatchObject({
			running: true,
			confirmedIdle: true,
			activeRuns: 0,
			reason: "confirmed_idle",
		});
	});

	it("confirmDaemonIdle evaluates welcome.activeRuns, state.json fallback, and unconfirmed_idle via injected probeSocket", async () => {
		const home = makeTempHome();
		mkdirSync(home.run, { recursive: true });
		writeFileSync(home.state, JSON.stringify({ version: "0.2.0", buildNumber: 2, pid: 77777 }));

		const unconfirmed = await confirmDaemonIdle(home, {
			isPidAlive: (pid) => pid === 77777,
			probeSocket: async () => ({ reachable: true, version: "0.2.0", buildNumber: 2 }),
		});
		expect(unconfirmed).toMatchObject({ running: true, confirmedIdle: false, reason: "unconfirmed_idle" });

		const busy = await confirmDaemonIdle(home, {
			isPidAlive: (pid) => pid === 77777,
			probeSocket: async () => ({ reachable: true, version: "0.2.0", buildNumber: 2, activeRuns: 2 }),
		});
		expect(busy).toMatchObject({ running: true, confirmedIdle: false, activeRuns: 2, reason: "active_runs" });

		const idle = await confirmDaemonIdle(home, {
			isPidAlive: (pid) => pid === 77777,
			probeSocket: async () => ({ reachable: true, version: "0.2.0", buildNumber: 2, activeRuns: 0 }),
		});
		expect(idle).toMatchObject({ running: true, confirmedIdle: true, activeRuns: 0, reason: "confirmed_idle" });

		writeFileSync(home.state, JSON.stringify({ version: "0.2.0", buildNumber: 2, pid: 77777, activeRuns: 0 }));
		const stateIdle = await confirmDaemonIdle(home, {
			isPidAlive: (pid) => pid === 77777,
			probeSocket: async () => ({ reachable: false, error: "socket_not_found" }),
		});
		expect(stateIdle).toMatchObject({ running: true, confirmedIdle: true, activeRuns: 0, reason: "confirmed_idle" });
	});

	it("refuses to overwrite future-version node.sqlite (PRAGMA user_version = 3) on rollback write-back", async () => {
		const home = makeTempHome();
		const wsDir = makeTempDir();

		// Create a valid node.sqlite, seed a marker row, then bump user_version to 3 to simulate a future schema.
		{
			const db = openNodeDb(home.db);
			try {
				db.prepare("INSERT INTO sync_state (key, value) VALUES ('future_marker', 'keep-v3')").run();
				db.exec("PRAGMA user_version = 3");
			} finally {
				db.close();
			}
		}

		// Opening via openNodeDb fails closed on user_version > 2.
		expect(() => openNodeDb(home.db)).toThrow(/unsupported node\.sqlite schema version 3/i);

		const logs: string[] = [];
		const manager = makeTestAgentManager(home, wsDir, { log: (line) => logs.push(line) });
		try {
			// Trigger an actual `#saveCatalog()` write-back by spawning a session while v2 node.sqlite exists on disk.
			await manager.spawn(undefined, { profile: { kind: "coding", cwd: wsDir }, name: "Rollback Guard Test" });
			expect(logs.some((l) => l.includes("refusing to load or overwrite"))).toBe(true);
			expect(logs.some((l) => l.includes("skipped persisting"))).toBe(true);
		} finally {
			await manager.shutdown();
		}

		// Verify raw SQLite DB still has user_version = 3, untouched marker row, and zero overwritten sessions.
		const rawDb = new DatabaseSync(home.db);
		try {
			expect((rawDb.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(3);
			expect(
				(rawDb.prepare("SELECT value FROM sync_state WHERE key = 'future_marker'").get() as { value: string } | undefined)
					?.value,
			).toBe("keep-v3");
			expect((rawDb.prepare("SELECT COUNT(*) AS cnt FROM sessions").get() as { cnt: number }).cnt).toBe(0);
		} finally {
			rawDb.close();
		}
	}, 15_000);
});

describe("diagnostics (RFC-006 §3.3)", () => {
	it("reports statfs disk usage and runtime telemetry for member without logs", async () => {
		const home = makeTempHome();
		const checkoutDir = join(home.home, "repo");
		mkdirSync(checkoutDir, { recursive: true });

		const result = await collectDiagnostics(
			{
				paths: home,
				startedAt: Date.now() - 5_000,
				checkoutPaths: () => [checkoutDir, checkoutDir],
				workers: () => [
					{
						agentId: "a1",
						rootSessionId: "s1",
						pid: 4242,
						rssBytes: 64 * 1024 * 1024,
						heapUsedBytes: 24 * 1024 * 1024,
						runState: "idle",
						uptimeMs: 4_000,
					},
				],
				activeProcessesCount: () => 1,
				rttMs: () => 14,
				rtcStats: () => ({ candidateType: "host", p2pBytes: 1024, turnBytes: 0 }),
				coalescingStats: () => ({ rawSdkDeltas: 120, coalescedWsFrames: 18 }),
				lingerStatus: () => "enabled",
			},
			{ role: "member", includeLogs: false },
		);

		expect(result.os).toBe(process.platform);
		expect(result.arch).toBe(process.arch);
		expect(result.nodeVersion).toBe(process.version);
		expect(result.uptimeMs).toBeGreaterThanOrEqual(4_000);
		expect(result.daemonRssBytes).toBeGreaterThan(0);
		expect(result.hostTotalMemBytes).toBeGreaterThan(0);
		expect(result.hostFreeMemBytes).toBeGreaterThanOrEqual(0);
		expect(result.cpuCount).toBeGreaterThan(0);
		expect(result.hostUptimeSec).toBeGreaterThanOrEqual(0);
		if (process.platform !== "win32") {
			expect(result.loadAvg).toHaveLength(3);
		}
		expect(result.disks).toHaveLength(2);
		for (const disk of result.disks) {
			expect(disk.totalBytes).toBeGreaterThan(0);
			expect(disk.freeBytes).toBeGreaterThanOrEqual(0);
			expect(disk.freePercent).toBeGreaterThanOrEqual(0);
			expect(disk.freePercent).toBeLessThanOrEqual(100);
			expect(disk.lowSpace).toBe(disk.freePercent < 10);
		}
		expect(result.workers).toHaveLength(1);
		expect(result.activeProcessesCount).toBe(1);
		expect(result.rttMs).toBe(14);
		expect(result.iceCandidateType).toBe("host");
		expect(result.rtcP2pBytes).toBe(1024);
		expect(result.rtcTurnBytes).toBe(0);
		expect(result.rawSdkDeltas).toBe(120);
		expect(result.coalescedWsFrames).toBe(18);
		expect(result.lingerStatus).toBe("enabled");
		expect(result.logs).toBeUndefined();
	});

	it("returns redacted logs when includeLogs: true for any authenticated client", async () => {
		const home = makeTempHome();
		const res = await collectDiagnostics(
			{
				paths: home,
				startedAt: Date.now(),
				checkoutPaths: () => [],
				workers: () => [],
				activeProcessesCount: () => 0,
			},
			{ role: "member", includeLogs: true },
		);
		expect(res.logs).toBeDefined();
		expect(res.logs!.byteLength).toBeLessThanOrEqual(64 * 1024);
	});

	it("scrubs secrets and strictly caps admin logs at <= 64 KiB and <= 100 lines", async () => {
		const home = makeTempHome();
		const sampleSecrets = [
			`node token ${VALID_CREDENTIAL}`,
			`owner token pko_${"C".repeat(43)}`,
			`phone token pkp_${"E".repeat(43)}`,
			`join ticket ${VALID_SECRET}.${"a".repeat(64)}`,
			"Authorization: Bearer superSecretJwt.Token_Value-123",
			"openai sk-proj1234567890abcdef",
			"anthropic sk-ant-api03-1234567890abcdef",
			"google AIzaSyDummyKey1234567890abcd",
			`github ghp_${"z".repeat(28)}`,
			"slack xoxb-1234567890-abcdef",
			'{"api_key": "mySuperSecretKey999", "password": "topSecretPassword1"}',
		];

		const scrubbed = redactSecrets(sampleSecrets.join("\n"));
		expect(scrubbed).not.toContain(VALID_CREDENTIAL);
		expect(scrubbed).not.toContain("pko_");
		expect(scrubbed).not.toContain("pkp_");
		expect(scrubbed).not.toContain("pkt_");
		expect(scrubbed).not.toContain("superSecretJwt");
		expect(scrubbed).not.toContain("sk-proj1234567890abcdef");
		expect(scrubbed).not.toContain("sk-ant-api03-1234567890abcdef");
		expect(scrubbed).not.toContain("AIzaSyDummyKey1234567890abcd");
		expect(scrubbed).not.toContain("ghp_");
		expect(scrubbed).not.toContain("xoxb-");
		expect(scrubbed).not.toContain("mySuperSecretKey999");
		expect(scrubbed).not.toContain("topSecretPassword1");
		expect(scrubbed).toContain("[REDACTED]");

		// Write an oversized daemon.log (> 150 lines and > 80 KiB) containing secrets in the tail.
		const daemonLines: string[] = [];
		for (let i = 0; i < 150; i++) {
			daemonLines.push(`line-${i} ${"x".repeat(700)} token=${VALID_CREDENTIAL} bearer=Bearer secretTok${i} sk-secretkey1234567890`);
		}
		writeFileSync(home.daemonLog, `${daemonLines.join("\n")}\n`, "utf8");

		const workerLines: string[] = [];
		for (let i = 0; i < 130; i++) {
			workerLines.push(`worker-${i} ${"y".repeat(600)} pko_${"D".repeat(43)} ${VALID_SECRET}.${"f".repeat(64)}`);
		}

		const result = await collectDiagnostics(
			{
				paths: home,
				startedAt: Date.now() - 1_000,
				checkoutPaths: () => [],
				workers: () => [],
				activeProcessesCount: () => 0,
				workerStderrTails: () => ({
					"session-1": `${workerLines.join("\n")}\n`,
				}),
			},
			{ role: "admin", includeLogs: true },
		);

		expect(result.logs).toBeDefined();
		const logs = result.logs!;
		expect(logs.truncated).toBe(true);
		expect(logs.byteLength).toBeLessThanOrEqual(MAX_DIAGNOSTICS_LOG_BYTES);

		const daemonText = logs.daemonLog ?? "";
		const workerText = logs.workerStderr?.["session-1"] ?? "";
		const actualCombinedBytes = Buffer.byteLength(daemonText, "utf8") + Buffer.byteLength(workerText, "utf8");
		expect(logs.byteLength).toBe(actualCombinedBytes);
		expect(actualCombinedBytes).toBeLessThanOrEqual(MAX_DIAGNOSTICS_LOG_BYTES);

		const daemonLineCount = daemonText.trimEnd().split("\n").length;
		const workerLineCount = workerText.trimEnd().split("\n").length;
		expect(daemonLineCount).toBeLessThanOrEqual(MAX_DIAGNOSTICS_LOG_LINES);
		expect(workerLineCount).toBeLessThanOrEqual(MAX_DIAGNOSTICS_LOG_LINES);

		for (const combined of [daemonText, workerText]) {
			expect(combined).toContain("[REDACTED]");
			expect(combined).not.toContain("pkn_");
			expect(combined).not.toContain("pko_");
			expect(combined).not.toContain("pkp_");
			expect(combined).not.toContain("pkt_");
			expect(combined).not.toContain("sk-secretkey");
			expect(combined).not.toContain("secretTok");
		}
	});

	it("preserves valid UTF-8 boundaries when tailAndCapLog truncates multi-byte text", () => {
		const multiByte = "🚀".repeat(200); // 800 bytes (4 bytes each)
		const capped = tailAndCapLog(multiByte, 100, 10);
		expect(capped.truncated).toBe(true);
		expect(capped.byteLength).toBeLessThanOrEqual(10);
		expect(capped.text).toBe("🚀🚀");
		expect(capped.byteLength).toBe(8);
	});
});

describe("@pika/node/setup zero-native-dependency export boundary", () => {
	it("never transitively imports native addons or heavy daemon dependencies", () => {
		const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { exports?: Record<string, string> };
		expect(pkg.exports?.["./setup"]).toBe("./src/setup.ts");

		const forbidden = ["node-pty", "@gkoreli/ghostty-vt-js", "ghostty.ts", "@earendil-works/", "@pika/agent-modules", "ws", "daemon.ts", "terminal.ts", "agent.ts", "agent-host.ts"];
		const visited = new Set<string>();
		const queue = [resolve(ROOT, "src/setup.ts")];
		const importRe = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g;

		while (queue.length > 0) {
			const file = queue.pop()!;
			if (visited.has(file)) continue;
			visited.add(file);
			const source = readFileSync(file, "utf8");
			for (const match of source.matchAll(importRe)) {
				const spec = match[1]!;
				for (const bad of forbidden) {
					expect(spec.includes(bad), `${file} must not import ${spec}`).toBe(false);
				}
				if (spec.startsWith(".")) {
					queue.push(resolve(file, "..", spec));
				}
			}
		}
		expect(visited.size).toBeGreaterThanOrEqual(6);
	});

	it("preserves unknown per-client fields in node.sqlite extras_json on upsertClientFile round-trip", () => {
		const home = makeTempHome();
		upsertClientFile(home.db, {
			fingerprint: "a".repeat(64),
			publicKey: "pubA",
			label: "Old",
			addedAt: 1000,
			role: "member",
			futurePerClient: { tier: 2 },
		} as Parameters<typeof upsertClientFile>[1]);
		upsertClientFile(home.db, { fingerprint: "a".repeat(64), publicKey: "pubA", label: "New", addedAt: 2000, role: "admin" });
		const persisted = readClientsFile(home.db).clients as unknown as Array<Record<string, unknown>>;
		expect(persisted[0]?.label).toBe("New");
		expect(persisted[0]?.role).toBe("admin");
		expect(persisted[0]?.futurePerClient).toEqual({ tier: 2 });
	});
});
