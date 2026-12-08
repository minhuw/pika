import { execSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { detectEnv } from "../src/env.js";
import { createTempEnv } from "./helpers/suite-a-fixtures.js";

const mockPi = (): ExtensionAPI =>
	({
		exec: async (command: string, args: string[], options?: { cwd?: string; timeout?: number }) => {
			try {
				const stdout = execSync(`${command} ${args.join(" ")}`, {
					cwd: options?.cwd,
					encoding: "utf-8",
					stdio: ["pipe", "pipe", "pipe"],
					timeout: options?.timeout,
				});
				return { stdout, stderr: "", code: 0, killed: false };
			} catch (err: any) {
				return { stdout: "", stderr: err.stderr ?? "", code: err.status ?? 1, killed: false };
			}
		},
	}) as unknown as ExtensionAPI;

describe("detectEnv", () => {
	it("detects git repo, branch name, and non-git directories", async () => {
		expect(await detectEnv(mockPi(), process.cwd())).toMatchObject({ isGitRepo: true, platform: process.platform });

		const repo = createTempEnv("pi-env-branch-");
		try {
			execSync(
				"git init && git config user.email test@test.com && git config user.name Test && git checkout -b test-branch && git commit --allow-empty -m init",
				{
					cwd: repo.dir,
					stdio: "pipe",
				},
			);
			expect(await detectEnv(mockPi(), repo.dir)).toMatchObject({ isGitRepo: true, branch: "test-branch" });
		} finally {
			repo.restore();
		}

		const plain = createTempEnv("pi-env-test-");
		try {
			expect(await detectEnv(mockPi(), plain.dir)).toMatchObject({ isGitRepo: false, branch: "", platform: process.platform });
		} finally {
			plain.restore();
		}
	});
});
