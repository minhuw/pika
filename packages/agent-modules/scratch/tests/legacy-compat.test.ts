import * as fs from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	allowProjectPath,
	denyProjectPath,
	legacyPolicyFilePath,
	legacyWorkspacesDir,
	policyFilePath,
	readProjectPolicy,
	resolveCanonicalPath,
} from "../policy.ts";
import { legacyRegistryFilePath, recordScratchSweep, syncScratchDirs } from "../registry.ts";
import { createScratchSandbox, expectContains, type ScratchSandbox, sh, w } from "./support/session-harness.ts";

describe("scratch transition compatibility with legacy .pi/workspaces/ and /workspace (RFC-008 §4.4)", () => {
	let sb: ScratchSandbox;
	beforeEach(async () => {
		sb = await createScratchSandbox("pi-scratch-legacy-compat-");
	});
	afterEach(async () => sb.cleanup());

	it("reads legacy .pi/workspaces/policy.json and migrates it to .pi/scratch/policy.json on write", async () => {
		const [a, b] = [path.join(sb.outsideDir, "a"), path.join(sb.outsideDir, "b")];
		await Promise.all([legacyWorkspacesDir(sb.projectCwd), a, b].map((d) => mkdir(d, { recursive: true })));
		await writeFile(legacyPolicyFilePath(sb.projectCwd), JSON.stringify({ allowedPaths: [a], defaultTtlMs: 3_600_000 }, null, 2), "utf8");
		expect([fs.existsSync(policyFilePath(sb.projectCwd)), await readProjectPolicy(sb.projectCwd)]).toEqual([
			false,
			{ allowedPaths: [resolveCanonicalPath(a)], defaultTtlMs: 3_600_000 },
		]);

		await allowProjectPath(sb.projectCwd, b);
		expect([fs.existsSync(policyFilePath(sb.projectCwd)), JSON.parse(await readFile(policyFilePath(sb.projectCwd), "utf8"))]).toEqual([
			true,
			{ allowedPaths: [resolveCanonicalPath(a), resolveCanonicalPath(b)], defaultTtlMs: 3_600_000 },
		]);

		await denyProjectPath(sb.projectCwd, a);
		expect(await readProjectPolicy(sb.projectCwd)).toEqual({ allowedPaths: [resolveCanonicalPath(b)], defaultTtlMs: 3_600_000 });
	});

	it("includes existing .pi/workspaces/* directories in /scratch list and /scratch gc while preserving legacy metadata", async () => {
		const legacyDir = legacyWorkspacesDir(sb.projectCwd);
		const [legacyEmpty, legacyDraft] = [path.join(legacyDir, "old-safe"), path.join(legacyDir, "old-review")];
		await Promise.all([mkdir(legacyEmpty, { recursive: true }), mkdir(legacyDraft, { recursive: true })]);
		await writeFile(path.join(legacyDraft, "notes.txt"), "keep me\n", "utf8");
		const epoch = new Date(1000).toISOString();
		await writeFile(
			legacyRegistryFilePath(sb.projectCwd),
			JSON.stringify({
				workspaces: [
					{
						name: "old-review",
						path: resolveCanonicalPath(legacyDraft),
						purpose: "legacy draft notes",
						createdAt: epoch,
						lastAccessedAt: epoch,
						pinned: false,
						ttlMs: 0,
					},
				],
			}),
			"utf8",
		);
		await sb.touch({ name: "new-safe", purpose: "canonical scratch" });

		const synced = await syncScratchDirs(sb.projectCwd, undefined, sb.agentDir);
		expect([synced.map((e) => [e.name, Boolean(e.legacy)]).sort(), synced.find((e) => e.name === "old-review")?.purpose]).toEqual([
			[
				["new-safe", false],
				["old-review", true],
				["old-safe", true],
			],
			"legacy draft notes",
		]);

		await recordScratchSweep(sb.projectCwd, new Date());
		await sb.withSession({ settleSweeps: false }, async (h) => {
			await h.session.prompt("/scratch list");
			expectContains(h.notes.at(-1), ["new-safe: SAFE", "old-safe [legacy]: SAFE", "old-review [legacy]: REVIEW", "legacy draft notes"]);

			const dry = await sb.gc({ dryRun: true });
			expect([dry.removed.map((r) => r.entry.name).sort(), fs.existsSync(legacyEmpty)]).toEqual([["new-safe", "old-safe"], true]);

			await h.session.prompt("/scratch gc --yes");
			expectContains(h.notes.at(-1), ["new-safe", "old-safe"]);
			expect([fs.existsSync(legacyEmpty), fs.existsSync(legacyDraft)]).toEqual([false, true]);
		});
	});

	it("keeps /workspace as a hidden compatibility alias emitting a deprecation warning and delegating to /scratch", async () => {
		await sb.withSession(async (h) => {
			await h.session.prompt(`/workspace allow ${sb.outsideDir}`);
			expect([h.ui.notes.slice(-2), (await readProjectPolicy(sb.projectCwd)).allowedPaths]).toEqual([
				[
					{ message: "Deprecated: /workspace has been renamed to /scratch. Use /scratch instead.", type: "warning" },
					{ message: `Allowed external path: ${resolveCanonicalPath(sb.outsideDir)}`, type: "info" },
				],
				[resolveCanonicalPath(sb.outsideDir)],
			]);
		});
	});

	it("continues blocking tool writes to legacy .pi/workspaces/policy.json and .registry.json", async () => {
		await mkdir(legacyWorkspacesDir(sb.projectCwd), { recursive: true });
		await Promise.all([
			writeFile(legacyPolicyFilePath(sb.projectCwd), '{"allowedPaths":[]}\n', "utf8"),
			writeFile(legacyRegistryFilePath(sb.projectCwd), '{"workspaces":[]}\n', "utf8"),
		]);

		await sb.withSession(async (h) => {
			await h.runTurns([
				[w(".pi/workspaces/policy.json", `{"allowedPaths":["${sb.outsideDir}"]}`), sh("rm -f .pi/workspaces/.registry.json")],
			]);
			const results = h.toolResults();
			expect(results).toHaveLength(2);
			for (const r of results) expect([r.isError, r.text.includes("managed by the scratch extension")]).toEqual([true, true]);
			expect([
				await readFile(legacyPolicyFilePath(sb.projectCwd), "utf8"),
				await readFile(legacyRegistryFilePath(sb.projectCwd), "utf8"),
			]).toEqual(['{"allowedPaths":[]}\n', '{"workspaces":[]}\n']);
		});
	});
});
