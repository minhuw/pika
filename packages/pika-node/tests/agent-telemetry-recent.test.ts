/**
 * Bounded zero-RPC telemetry for the Hover Card and live rings: `recent` steps, `compactions`,
 * `models`, strict secret hygiene, merge rules, live clearing and persistence round-trips.
 */
import { describe, expect, it } from "vitest";
import { utf8Length, type AgentTelemetrySnapshot } from "@pika/protocol/protocol";
import {
	AgentTelemetryTracker,
	MAX_RECENT_BYTES,
	MAX_RECENT_MODELS,
	MAX_RECENT_STEPS,
	recentToolDescriptor,
	safeRecentBasename,
	safeRecentCommand,
} from "../src/agent-telemetry.ts";

function makeTracker(start = 1_000) {
	let now = start;
	const tracker = new AgentTelemetryTracker({ now: () => now });
	return {
		tracker,
		advance(ms: number) {
			now += ms;
		},
		now: () => now,
	};
}

describe("recent step privacy and descriptors", () => {
	it("keeps only safe basenames and drops dotfiles or credential-like names", () => {
		expect(safeRecentBasename("/Users/me/project/src/AgentRail.tsx")).toBe("AgentRail.tsx");
		expect(safeRecentBasename("C:\\work\\repo\\src\\inbox.ts")).toBe("inbox.ts");
		for (const unsafe of [".env", "/repo/.env", "auth.json", "my-secret.txt", "api_key.ts", "token.json", ".ssh/config", "/repo/.git/config", ""]) {
			expect(safeRecentBasename(unsafe)).toBeUndefined();
		}
		expect(recentToolDescriptor("edit", { path: "/repo/src/AgentRail.tsx" })).toEqual({ kind: "edit", what: "AgentRail.tsx" });
		expect(recentToolDescriptor("write", { path: "/repo/.env" })).toEqual({ kind: "edit" });
		expect(recentToolDescriptor("read", { path: "/repo/src/inbox.ts" })).toEqual({ kind: "read", what: "inbox.ts" });
		expect(recentToolDescriptor("grep", { pattern: "SECRET_PATTERN", path: "/repo" })).toEqual({ kind: "read" });
		expect(recentToolDescriptor("ffgrep", { query: "foo" })).toEqual({ kind: "read" });
		expect(recentToolDescriptor("web_search", { query: "private question" })).toEqual({ kind: "web" });
		expect(recentToolDescriptor("agent_browser", { url: "https://private.example/x?token=1" })).toEqual({ kind: "web" });
		expect(recentToolDescriptor("Agent", { prompt: "secret prompt" })).toEqual({ kind: "agent" });
		expect(recentToolDescriptor("worker", { action: "spawn", prompt: "secret prompt" })).toEqual({ kind: "agent" });
		expect(recentToolDescriptor("document_edit", { path: "/repo/doc.md", text: "secret" })).toEqual({ kind: "tool", what: "document_edit" });
	});

	it("redacts secrets first, skips wrappers, and names only a safe program/subcommand or script", () => {
		expect(safeRecentCommand("pnpm lint --fix")).toBe("pnpm lint");
		expect(safeRecentCommand("cargo test --all")).toBe("cargo test");
		expect(safeRecentCommand("git rebase -i HEAD~3")).toBe("git rebase");
		expect(safeRecentCommand("npm test")).toBe("npm test");
		expect(safeRecentCommand("pytest -q")).toBe("pytest");
		expect(safeRecentCommand("cd /repo && pnpm lint")).toBe("pnpm lint");
		expect(safeRecentCommand("FOO=bar sudo timeout 30 git rebase -i HEAD~3")).toBe("git rebase");
		expect(safeRecentCommand("node scripts/build.mjs --watch")).toBe("build.mjs");
		expect(safeRecentCommand("python scripts/deploy.py")).toBe("deploy.py");
		expect(safeRecentCommand("bash scripts/run.sh")).toBe("run.sh");
		expect(safeRecentCommand("node /repo/.env")).toBeUndefined();
		expect(safeRecentCommand("cd /repo")).toBeUndefined();
		expect(safeRecentCommand("sk-ant-1234567890abcdef")).toBeUndefined();
		expect(safeRecentCommand("curl https://user:pass@example.com/?token=abc")).toBe("curl");
		expect(safeRecentCommand("echo sk-ant-abcdefghijklmnopqrstuvwxyz")).toBe("echo");
		expect(safeRecentCommand("bash -c 'echo secret'")).toBe("shell");
		expect(safeRecentCommand("bash -c 'echo hello'")).toBe("shell");
		expect(safeRecentCommand("bash -lc \"cat .env\"")).toBe("shell");
		expect(safeRecentCommand("sh -c \"curl -H 'Authorization: Bearer secret' https://x\"")).toBe("shell");
		expect(safeRecentCommand("zsh -lc \"echo $API_KEY\"")).toBe("shell");
		expect(safeRecentCommand("cmd /c \"type .env\"")).toBe("shell");
		expect(safeRecentCommand("pwsh -Command \"Get-ChildItem\"")).toBe("shell");
		for (const inline of [
			safeRecentCommand("bash -lc \"cat .env\""),
			safeRecentCommand("sh -c \"curl -H 'Authorization: Bearer secret' https://x\""),
			safeRecentCommand("zsh -lc \"echo $API_KEY\""),
		]) {
			expect(inline).toBe("shell");
			expect(inline).not.toMatch(/\.env|secret|API_KEY|cat|curl/i);
		}
		expect(safeRecentCommand("python -c 'print(1)'")).toBe("python");
		expect(safeRecentCommand("node -e 'console.log(1)'")).toBe("node");
		expect(safeRecentCommand("ruby -e 'puts 1'")).toBe("ruby");
		expect(safeRecentCommand("node -e 'process.env.API_KEY'")).toBe("node");
		// Stdin / positional args / quoted env assignments must never expose a script or search term.
		expect(safeRecentCommand("python - orchid47")).toBe("python");
		expect(safeRecentCommand("python - orchid47")).not.toContain("orchid47");
		const stdinShell = safeRecentCommand("bash -s -- orchid47 <<'EOF'\necho ok\nEOF");
		expect(stdinShell).toBe("shell");
		expect(stdinShell).not.toContain("orchid47");
		const quotedEnv = safeRecentCommand('PATTERN="error|warning|fatal" sh -c "echo hi"');
		expect(quotedEnv).toBe("shell");
		expect(quotedEnv).not.toMatch(/error|warning|fatal/);
		expect(safeRecentCommand("bash -- orchid47")).toBe("shell");
		expect(safeRecentCommand("python -m orchid47")).toBe("python");
		const attachedPython = safeRecentCommand('python -c"print(42)" orchid47');
		expect(attachedPython).toBe("python");
		expect(attachedPython).not.toContain("orchid47");
		const attachedNode = safeRecentCommand('node -e"console.log(1)" secretarg');
		expect(attachedNode).toBe("node");
		expect(attachedNode).not.toContain("secretarg");
		expect(safeRecentCommand("python scripts/train.py")).toBe("train.py");
		expect(safeRecentCommand("node orchid47")).toBeUndefined();
		expect(safeRecentCommand("bash -lc\"echo hi\" scripts/run.sh")).toBe("shell");
		expect(safeRecentCommand("")).toBeUndefined();
	});
});

describe("recent tracking in AgentTelemetryTracker", () => {
	it("tracks tool lifecycle, clears live on end/finalize/error, and merges consecutive reads and identical calls", () => {
		const { tracker, advance } = makeTracker();
		tracker.onEvent({ type: "tool_execution_start", toolCallId: "tc1", toolName: "edit", args: { path: "/repo/src/a.ts" } });
		expect(tracker.snapshot()!.recent).toEqual([{ kind: "edit", what: "a.ts", at: 1_000, live: true }]);
		advance(500);
		tracker.onEvent({ type: "tool_execution_end", toolCallId: "tc1", toolName: "edit", isError: false });
		expect(tracker.snapshot()!.recent).toEqual([{ kind: "edit", what: "a.ts", at: 1_500 }]);

		tracker.onEvent({ type: "tool_execution_start", toolCallId: "tc2", toolName: "read", args: { path: "/repo/src/a.ts" } });
		advance(10);
		tracker.onEvent({ type: "tool_execution_end", toolCallId: "tc2", toolName: "read" });
		tracker.onEvent({ type: "tool_execution_start", toolCallId: "tc3", toolName: "read", args: { path: "/repo/src/b.ts" } });
		tracker.onEvent({ type: "tool_execution_end", toolCallId: "tc3", toolName: "read" });
		tracker.onEvent({ type: "tool_execution_start", toolCallId: "tc4", toolName: "grep", args: { pattern: "x" } });
		tracker.onEvent({ type: "tool_execution_end", toolCallId: "tc4", toolName: "grep", isError: true });
		const merged = tracker.snapshot()!.recent!;
		expect(merged.at(-1)).toMatchObject({ kind: "read", what: "b.ts", n: 3, bad: true });
		expect(merged.at(-1)?.live).toBeUndefined();

		// A live tool is cleared when the turn finalizes.
		tracker.onEvent({ type: "tool_execution_start", toolCallId: "tc5", toolName: "bash", args: { command: "pnpm lint" } });
		expect(tracker.snapshot()!.recent!.at(-1)).toMatchObject({ kind: "run", what: "pnpm lint", live: true });
		tracker.onEvent({ type: "turn_end" });
		expect(tracker.snapshot()!.recent!.at(-1)?.live).toBeUndefined();

		// An error message_end clears live too.
		tracker.onEvent({ type: "tool_execution_start", toolCallId: "tc6", toolName: "read", args: { path: "/repo/src/c.ts" } });
		expect(tracker.snapshot()!.recent!.at(-1)?.live).toBe(true);
		tracker.onEvent({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "boom" } });
		expect(tracker.snapshot()!.recent!.every((step) => step.live === undefined)).toBe(true);
	});

	it("tracks retries, compactions, replies, and completed compaction counts", () => {
		const { tracker, advance } = makeTracker();
		tracker.onEvent({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 100, errorMessage: "429 rate limit" });
		expect(tracker.snapshot()!.recent).toEqual([{ kind: "retry", what: "quota", at: 1_000, live: true }]);
		advance(100);
		tracker.onEvent({ type: "auto_retry_start", attempt: 2, maxAttempts: 3, delayMs: 200, errorMessage: "429 rate limit" });
		expect(tracker.snapshot()!.recent).toEqual([{ kind: "retry", what: "quota", at: 1_100, live: true, n: 2 }]);
		advance(200);
		tracker.onEvent({ type: "auto_retry_end", success: true, attempt: 2 });
		expect(tracker.snapshot()!.recent).toEqual([{ kind: "retry", what: "quota", at: 1_300, n: 2 }]);

		tracker.onEvent({ type: "compaction_start", reason: "threshold" });
		expect(tracker.snapshot()!.recent!.at(-1)).toMatchObject({ kind: "compact", live: true });
		expect(tracker.snapshot()!.compactions).toBeUndefined();
		advance(400);
		tracker.onEvent({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false });
		expect(tracker.snapshot()!.compactions).toBe(1);
		expect(tracker.snapshot()!.recent!.at(-1)).toMatchObject({ kind: "compact", at: 1_700 });
		expect(tracker.snapshot()!.recent!.at(-1)?.live).toBeUndefined();

		// An aborted/failed compaction does not increment the completed count.
		tracker.onEvent({ type: "compaction_start", reason: "manual" });
		tracker.onEvent({ type: "compaction_end", reason: "manual", aborted: true, willRetry: false });
		expect(tracker.snapshot()!.compactions).toBe(1);
		tracker.onEvent({ type: "compaction_start", reason: "manual" });
		tracker.onEvent({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false, errorMessage: "failed" });
		expect(tracker.snapshot()!.compactions).toBe(1);

		// A clean final assistant response records `reply`; an intermediate toolUse message does not.
		tracker.onEvent({
			type: "message_end",
			message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "calling tool" }] },
		});
		expect(tracker.snapshot()!.recent!.at(-1)?.kind).toBe("compact");
		tracker.onEvent({
			type: "message_end",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All done." }] },
		});
		expect(tracker.snapshot()!.recent!.at(-1)).toMatchObject({ kind: "reply" });
		expect(tracker.snapshot()!.recent!.at(-1)?.what).toBeUndefined();
	});

	it("bounds recent to 4 entries and <= 450 UTF-8 bytes while keeping the live entry", () => {
		const { tracker } = makeTracker();
		for (let i = 0; i < 6; i++) {
			tracker.onEvent({ type: "tool_execution_start", toolCallId: `t${i}`, toolName: "edit", args: { path: `/repo/${"n".repeat(35)}${i}.ts` } });
			tracker.onEvent({ type: "tool_execution_end", toolCallId: `t${i}`, toolName: "edit" });
		}
		tracker.onEvent({ type: "tool_execution_start", toolCallId: "live", toolName: "bash", args: { command: "pnpm lint" } });
		const recent = tracker.snapshot()!.recent!;
		expect(recent.length).toBeLessThanOrEqual(MAX_RECENT_STEPS);
		expect(utf8Length(JSON.stringify({ recent }))).toBeLessThanOrEqual(MAX_RECENT_BYTES);
		expect(recent.at(-1)).toMatchObject({ kind: "run", what: "pnpm lint", live: true });
	});

	it("keeps a long-running live tool even when four later tools complete", () => {
		const { tracker } = makeTracker();
		tracker.onEvent({ type: "tool_execution_start", toolCallId: "long", toolName: "bash", args: { command: "pnpm test" } });
		for (let i = 0; i < 4; i++) {
			tracker.onEvent({ type: "tool_execution_start", toolCallId: `t${i}`, toolName: "edit", args: { path: `/repo/file${i}.ts` } });
			tracker.onEvent({ type: "tool_execution_end", toolCallId: `t${i}`, toolName: "edit" });
		}
		const recent = tracker.snapshot()!.recent!;
		expect(recent.length).toBeLessThanOrEqual(MAX_RECENT_STEPS);
		expect(recent.find((step) => step.kind === "run" && step.what === "pnpm test")).toMatchObject({ live: true });
		expect(recent.some((step) => step.what === "file0.ts")).toBe(false);
		expect(recent.filter((step) => step.live === true)).toHaveLength(1);
		expect(recent.at(-1)?.what).toBe("file3.ts");
	});

	it("tracks distinct models active-first (up to 5 emitted) and restores them with recent/compactions", () => {
		let active = "model-a";
		let now = 1_000;
		const tracker = new AgentTelemetryTracker({ now: () => now, modelProvider: () => active });
		expect(tracker.snapshot()?.models).toEqual(["model-a"]);
		active = "model-b";
		expect(tracker.snapshot()?.models).toEqual(["model-b", "model-a"]);
		active = "model-a";
		expect(tracker.snapshot()?.models).toEqual(["model-a", "model-b"]);
		for (const id of ["m3", "m4", "m5", "m6", "m7"]) {
			active = id;
			tracker.snapshot();
		}
		expect(tracker.snapshot()!.models).toHaveLength(MAX_RECENT_MODELS);
		expect(tracker.snapshot()!.models).toEqual(["m7", "m6", "m5", "m4", "m3"]);

		tracker.onEvent({ type: "tool_execution_start", toolCallId: "tc1", toolName: "read", args: { path: "/repo/src/a.ts" } });
		now += 50;
		tracker.onEvent({ type: "tool_execution_end", toolCallId: "tc1", toolName: "read" });
		tracker.onEvent({ type: "compaction_start", reason: "manual" });
		tracker.onEvent({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false });
		const snap = tracker.snapshot()!;
		expect(snap.compactions).toBe(1);
		expect(snap.recent).toMatchObject([{ kind: "read", what: "a.ts", at: 1_050 }, { kind: "compact", at: 1_050 }]);

		const restored = new AgentTelemetryTracker({ now: () => now });
		restored.restoreSnapshot({
			...snap,
			recent: [{ kind: "read", what: "a.ts", at: 900, live: true }, { kind: "edit", what: "b.ts", at: 950 }],
			compactions: 2,
			models: ["x", "y"],
		} as AgentTelemetrySnapshot);
		const back = restored.snapshot()!;
		expect(back.compactions).toBe(2);
		expect(back.models).toEqual(["x", "y"]);
		expect(back.recent).toEqual([{ kind: "read", what: "a.ts", at: 900 }, { kind: "edit", what: "b.ts", at: 950 }]);
		expect(back.recent?.some((step) => step.live === true)).toBe(false);
	});
});
