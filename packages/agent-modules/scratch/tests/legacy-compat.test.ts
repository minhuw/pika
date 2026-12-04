import * as fs from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { runScratchGc } from "../gc.ts";
import {
	allowProjectPath,
	denyProjectPath,
	legacyPolicyFilePath,
	legacyWorkspacesDir,
	policyFilePath,
	readProjectPolicy,
	resolveCanonicalPath,
} from "../policy.ts";
import { legacyRegistryFilePath, recordScratchSweep, syncScratchDirs, touchScratch } from "../registry.ts";
import {
	createScratchSandbox,
	startScratchSession,
	type ScratchSandbox,
} from "./support/session-harness.ts";

describe("scratch transition compatibility with legacy .pi/workspaces/ and /workspace (RFC-008 §4.4)", () => {
	let sandbox: ScratchSandbox;
	let projectCwd: string;
	let outsideDir: string;
	let agentDir: string;
	let sessionDir: string;

	beforeEach(async () => {
		sandbox = await createScratchSandbox("pi-scratch-legacy-compat-");
		({ projectCwd, outsideDir, agentDir, sessionDir } = sandbox);
	});

	afterEach(async () => {
		await sandbox.cleanup();
	});

	it("reads legacy .pi/workspaces/policy.json and migrates it to .pi/scratch/policy.json on write", async () => {
		const legacyDir = legacyWorkspacesDir(projectCwd);
		await mkdir(legacyDir, { recursive: true });
		const allowedA = path.join(outsideDir, "a");
		const allowedB = path.join(outsideDir, "b");
		await mkdir(allowedA, { recursive: true });
		await mkdir(allowedB, { recursive: true });

		await writeFile(
			legacyPolicyFilePath(projectCwd),
			JSON.stringify({ allowedPaths: [allowedA], defaultTtlMs: 3_600_000 }, null, 2),
			"utf8",
		);
		expect(fs.existsSync(policyFilePath(projectCwd))).toBe(false);

		// Reading picks up legacy policy.json automatically.
		const initial = await readProjectPolicy(projectCwd);
		expect(initial).toEqual({
			allowedPaths: [resolveCanonicalPath(allowedA)],
			defaultTtlMs: 3_600_000,
		});

		// Writing via allowProjectPath migrates to canonical .pi/scratch/policy.json, preserving legacy entries & TTL.
		await allowProjectPath(projectCwd, allowedB);
		expect(fs.existsSync(policyFilePath(projectCwd))).toBe(true);
		const migrated = JSON.parse(await readFile(policyFilePath(projectCwd), "utf8")) as {
			allowedPaths: string[];
			defaultTtlMs?: number;
		};
		expect(migrated.allowedPaths).toEqual([resolveCanonicalPath(allowedA), resolveCanonicalPath(allowedB)]);
		expect(migrated.defaultTtlMs).toBe(3_600_000);

		// Denying allowedA updates canonical policy.json and does not resurrect allowedA from legacy policy.json.
		await denyProjectPath(projectCwd, allowedA);
		const afterDeny = await readProjectPolicy(projectCwd);
		expect(afterDeny.allowedPaths).toEqual([resolveCanonicalPath(allowedB)]);
		expect(afterDeny.defaultTtlMs).toBe(3_600_000);
	});

	it("includes existing .pi/workspaces/* directories in /scratch list and /scratch gc while preserving legacy metadata", async () => {
		const legacyDir = legacyWorkspacesDir(projectCwd);
		const legacyEmpty = path.join(legacyDir, "old-safe");
		const legacyDraft = path.join(legacyDir, "old-review");
		await mkdir(legacyEmpty, { recursive: true });
		await mkdir(legacyDraft, { recursive: true });
		await writeFile(path.join(legacyDraft, "notes.txt"), "keep me\n", "utf8");
		await writeFile(
			legacyRegistryFilePath(projectCwd),
			JSON.stringify({
				workspaces: [
					{
						name: "old-review",
						path: resolveCanonicalPath(legacyDraft),
						purpose: "legacy draft notes",
						createdAt: new Date(1000).toISOString(),
						lastAccessedAt: new Date(1000).toISOString(),
						pinned: false,
						ttlMs: 0,
					},
				],
			}),
			"utf8",
		);

		// Also create a canonical scratch directory under .pi/scratch/.
		await touchScratch(projectCwd, { name: "new-safe", purpose: "canonical scratch" }, agentDir);

		const synced = await syncScratchDirs(projectCwd, undefined, agentDir);
		expect(synced.map((e) => [e.name, Boolean(e.legacy)]).sort()).toEqual([
			["new-safe", false],
			["old-review", true],
			["old-safe", true],
		]);
		expect(synced.find((e) => e.name === "old-review")?.purpose).toBe("legacy draft notes");

		// Suppress startup background sweep so this test drives /scratch list and /scratch gc explicitly.
		await recordScratchSweep(projectCwd, new Date());

		// /scratch list shows both canonical and legacy entries.
		const h = await startScratchSession({
			cwd: projectCwd,
			agentDir,
			sessionDir,
			settleSweeps: false,
		});
		try {
			await h.session.prompt("/scratch list");
			const listMsg = h.ui.notes.at(-1)?.message ?? "";
			expect(listMsg).toContain("new-safe: SAFE");
			expect(listMsg).toContain("old-safe [legacy]: SAFE");
			expect(listMsg).toContain("old-review [legacy]: REVIEW");
			expect(listMsg).toContain("legacy draft notes");

			// /scratch gc --dry-run reports both SAFE dirs without deleting either.
			const dry = await runScratchGc({ cwd: projectCwd, agentDir, dryRun: true });
			expect(dry.removed.map((r) => r.entry.name).sort()).toEqual(["new-safe", "old-safe"]);
			expect(fs.existsSync(legacyEmpty)).toBe(true);

			// /scratch gc --yes removes both SAFE dirs (canonical + legacy) and keeps REVIEW legacy dir.
			await h.session.prompt("/scratch gc --yes");
			const gcMsg = h.ui.notes.at(-1)?.message ?? "";
			expect(gcMsg).toContain("new-safe");
			expect(gcMsg).toContain("old-safe");
			expect(fs.existsSync(legacyEmpty)).toBe(false);
			expect(fs.existsSync(legacyDraft)).toBe(true);
		} finally {
			await h.dispose();
		}
	});

	it("keeps /workspace as a hidden compatibility alias emitting a deprecation warning and delegating to /scratch", async () => {
		const h = await startScratchSession({
			cwd: projectCwd,
			agentDir,
			sessionDir,
		});
		try {
			await h.session.prompt(`/workspace allow ${outsideDir}`);
			const notices = h.ui.notes.slice(-2);
			expect(notices[0]).toEqual({
				message: "Deprecated: /workspace has been renamed to /scratch. Use /scratch instead.",
				type: "warning",
			});
			expect(notices[1]?.message).toBe(`Allowed external path: ${resolveCanonicalPath(outsideDir)}`);
			expect((await readProjectPolicy(projectCwd)).allowedPaths).toEqual([resolveCanonicalPath(outsideDir)]);
		} finally {
			await h.dispose();
		}
	});

	it("continues blocking tool writes to legacy .pi/workspaces/policy.json and .registry.json", async () => {
		const legacyDir = legacyWorkspacesDir(projectCwd);
		await mkdir(legacyDir, { recursive: true });
		await writeFile(legacyPolicyFilePath(projectCwd), '{"allowedPaths":[]}\n', "utf8");
		await writeFile(legacyRegistryFilePath(projectCwd), '{"workspaces":[]}\n', "utf8");

		const h = await startScratchSession({
			cwd: projectCwd,
			agentDir,
			sessionDir,
		});
		try {
			h.faux.setResponses([
				fauxAssistantMessage([
					fauxToolCall("write", { path: ".pi/workspaces/policy.json", content: `{"allowedPaths":["${outsideDir}"]}` }),
					fauxToolCall("bash", { command: "rm -f .pi/workspaces/.registry.json" }),
				]),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("try modifying legacy state files");

			const results = h.toolResults();
			expect(results).toHaveLength(2);
			for (const res of results) {
				expect(res.isError).toBe(true);
				expect(res.text).toContain("managed by the scratch extension");
			}
			expect(await readFile(legacyPolicyFilePath(projectCwd), "utf8")).toBe('{"allowedPaths":[]}\n');
			expect(await readFile(legacyRegistryFilePath(projectCwd), "utf8")).toBe('{"workspaces":[]}\n');
		} finally {
			await h.dispose();
		}
	});
});
