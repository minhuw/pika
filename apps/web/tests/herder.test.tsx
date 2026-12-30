import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { buildRunView } from "../src/herder/run";
import type { RunDetail, RunEvent } from "../src/lib/types";
import { iso } from "./support/fixtures";
import { firstRender, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";

const RUN = "20261020-090000-ab12";
const COMMIT_1 = "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b";
const COMMIT_2 = "2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c";
const HEAD = "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432";

const at = (m: number) => iso(m * 60_000);
const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel)!;
const expectTexts = (root: HTMLElement, texts: string[]) => {
	for (const t of texts) expect(within(root).getByText(t)).toBeTruthy();
};
const sessionHref = (root: HTMLElement) =>
	within(root)
		.getByRole("link", { name: /Session/ })
		.getAttribute("href");
const renderRuns = (runs: RunDetail[], path = "/runs") => renderApp(path, createFakeServer({ runs }).fetch);
const check = (id: string, commit: string, passed: boolean, tail: string) => ({
	id,
	commit,
	exitCode: passed ? 0 : 1,
	timedOut: false,
	durationMs: 42_000,
	tail,
	logRef: `outputs/${id}.txt`,
	passed,
});
const runStarted = (runId: string, title: string, extra: Record<string, unknown> = {}) => ({
	t: "run.started",
	runId,
	title,
	base: "abc",
	runtime: "herder 1",
	repo: "pi-extensions",
	...extra,
});
const launched = (launch: number, extra: Record<string, unknown> = {}) => ({
	t: "script.launched",
	launch,
	scriptSha256: "s1",
	args: {},
	head: "abc",
	...extra,
});
const settled = (launch: number, status: string, reused: number, changed: number, added: number, extra: Record<string, unknown> = {}) => ({
	t: "script.settled",
	launch,
	status,
	reused,
	changed,
	new: added,
	...extra,
});
const started = (key: string, id: string, task: string | undefined, launch: number, extra: Record<string, unknown> = {}) => ({
	t: "step.started",
	key,
	id,
	occurrence: 1,
	fingerprint: "f1",
	attempt: 1,
	role: "worker",
	write: true,
	base: "abc",
	...(task ? { task } : {}),
	launch,
	...extra,
});
const completed = (key: string, status: string, extra: Record<string, unknown> = {}) => ({
	t: "step.completed",
	key,
	fingerprint: "f1",
	status,
	...extra,
});
const failed = (
	key: string,
	attempt: number,
	errorClass: string,
	message: string,
	final: boolean,
	sessionId: string,
	fingerprint = "f1",
) => ({
	t: "step.failed",
	key,
	fingerprint,
	attempt,
	errorClass,
	message,
	final,
	sessionId,
});
const step = (key: string, id: string, status: string, extra: Partial<RunDetail["steps"][number]> = {}): RunDetail["steps"][number] => ({
	key,
	id,
	role: "worker",
	status,
	attempts: 1,
	...extra,
});
const toEvents = (lines: Record<string, unknown>[]): RunEvent[] =>
	lines.map((line, i) => ({ seq: i, t: String(line.t), at: at(i), data: { v: 1, at: at(i), ...line } }));
const makeRun = (
	runId: string,
	title: string,
	events: Record<string, unknown>[],
	steps: RunDetail["steps"],
	runExtra: Partial<RunDetail["run"]> = {},
	detailExtra: Partial<RunDetail> = {},
): RunDetail => ({
	run: {
		runId,
		device: "mini",
		repo: "pi-extensions",
		title,
		status: "running",
		startedAt: at(0),
		lastAt: at(events.length - 1),
		stepCount: steps.length,
		...runExtra,
	},
	events: toEvents(events),
	steps,
	...detailExtra,
});

const runDetail = (overrides: Partial<RunDetail["run"]> = {}): RunDetail =>
	makeRun(
		RUN,
		"Add pika search",
		[
			runStarted(RUN, "Add pika search", { sessionId: "orch-1" }),
			{
				t: "goal.approved",
				sha256: "g1",
				checks: [{ id: "web-tests", command: "npm test", timeoutMs: 600000, integrate: true }],
				approvedBy: "user",
			},
			{ t: "plan.updated", sha256: "p1" },
			launched(1),
			started("impl-T1#1", "impl-T1", "T1", 1, { label: "Build the index", sessionId: "step-s1", sessionFile: "/runs/sessions/s1.jsonl" }),
			{
				t: "check.completed",
				checkId: "web-tests",
				commit: COMMIT_1,
				exitCode: 0,
				timedOut: false,
				durationMs: 42_000,
				logRef: "outputs/a.txt",
				tail: "Tests 40 passed",
				purpose: "gate",
				key: "impl-T1#1",
			},
			completed("impl-T1#1", "ok", {
				commit: COMMIT_1,
				checks: [check("web-tests", COMMIT_1, true, "Tests 40 passed")],
				sessionId: "step-s1",
			}),
			started("impl-T2#1", "impl-T2", "T2", 1, { fingerprint: "f2", sessionId: "step-s2a" }),
			failed("impl-T2#1", 1, "transient", "rate limited", false, "step-s2a", "f2"),
			started("impl-T2#1", "impl-T2", "T2", 1, { fingerprint: "f2", attempt: 2, sessionId: "step-s2" }),
			{
				t: "check.completed",
				checkId: "web-tests",
				commit: COMMIT_2,
				exitCode: 1,
				timedOut: false,
				durationMs: 40_000,
				logRef: "outputs/b.txt",
				tail: "1 failed: search.test.tsx",
				purpose: "gate",
				key: "impl-T2#1",
			},
			completed("impl-T2#1", "gate_failed", {
				fingerprint: "f2",
				commit: COMMIT_2,
				checks: [check("web-tests", COMMIT_2, false, "1 failed: search.test.tsx")],
				sessionId: "step-s2",
			}),
			{
				t: "integrate.completed",
				key: "integrate:impl-T1#1",
				from: "abc",
				source: COMMIT_1,
				head: HEAD,
				tree: "t",
				message: "feat(pika): build the index",
				task: "T1",
				checks: [check("web-tests", HEAD, true, "ok")],
			},
			{
				t: "integrate.failed",
				key: "integrate:impl-T2#1",
				from: HEAD,
				source: COMMIT_2,
				reason: "conflict",
				conflicts: ["src/search.ts"],
				task: "T2",
			},
			settled(1, "completed", 0, 0, 2),
			launched(2, { scriptSha256: "s2", head: HEAD, resumes: 1 }),
			started("review#1", "review", undefined, 2, {
				fingerprint: "f3",
				role: "reviewer",
				write: false,
				base: HEAD,
				phase: "Review",
				sessionId: "step-s3",
			}),
			completed("review#1", "ok", { fingerprint: "f3", text: "Looks good", sessionId: "step-s3" }),
			settled(2, "completed", 2, 0, 1),
			{
				t: "verify.completed",
				head: HEAD,
				checks: [check("web-tests", HEAD, true, "Tests 52 passed")],
				verdict: "met",
				criteria: [
					{ id: "AC-1", status: "met", evidence: "search.test.tsx covers snippets" },
					{ id: "AC-2", status: "cant_tell", evidence: "needs a browser" },
				],
				verifierRan: true,
			},
			{ t: "decision.recorded", question: "Deliver as a series?", answer: "Yes, one commit per task." },
			{ t: "delivery.started", mode: "series", target: "main", tip: HEAD, onto: "abc", commits: [COMMIT_1, HEAD] },
			{ t: "delivery.completed", mode: "series", target: "main", tip: HEAD, commits: [COMMIT_1, HEAD] },
			{ t: "run.finished", status: "delivered", reason: "delivered to main" },
		],
		[
			step("impl-T1#1", "impl-T1", "ok", {
				task: "T1",
				label: "Build the index",
				sessionId: "step-s1",
				commit: COMMIT_1,
				startedAt: at(4),
				endedAt: at(6),
			}),
			step("impl-T2#1", "impl-T2", "gate_failed", {
				task: "T2",
				attempts: 2,
				sessionId: "step-s2",
				commit: COMMIT_2,
				startedAt: at(7),
				endedAt: at(11),
			}),
			step("review#1", "review", "ok", { role: "reviewer", phase: "Review", sessionId: "step-s3", startedAt: at(16), endedAt: at(17) }),
		],
		{ status: "delivered", verdict: "met", lastAt: at(95), ...overrides },
		{ goal: "## Intent\nShip **search**.", plan: "# Plan\n- [ ] T1 build the index" },
	);

describe("Herder runs", () => {
	it("lists runs with status, verdict, repo, device, and step count", async () => {
		renderRuns([runDetail(), runDetail({ runId: "r-2", title: "Fix the footer", status: "failed", verdict: undefined, stepCount: 1 })]);
		const row = (await screen.findByText("Add pika search", {}, firstRender)).closest<HTMLElement>("[data-run-row]")!;
		expect(row.getAttribute("href")).toBe(`/runs/${RUN}`);
		expectTexts(row, ["delivered", "met", "pi-extensions", "mini", "3 steps"]);
		expectTexts(screen.getByText("Fix the footer").closest<HTMLElement>("[data-run-row]")!, ["failed", "1 step"]);
	});

	it("shows the device's name, else its id", async () => {
		const named = runDetail({ device: "4f1c2b9e-0d7a-4c3e-9b8f-2a6d5e1c0b7a", deviceName: "Studio Mac" });
		const first = renderRuns([named, runDetail({ runId: "r-2", title: "Old server run", device: "mini", deviceName: undefined })]);
		const row = (await screen.findByText("Add pika search", {}, firstRender)).closest<HTMLElement>("[data-run-row]")!;
		expect([Boolean(within(row).getByText("Studio Mac")), within(row).queryByText("4f1c2b9e-0d7a-4c3e-9b8f-2a6d5e1c0b7a")]).toEqual([
			true,
			null,
		]);
		expect(within(screen.getByText("Old server run").closest<HTMLElement>("[data-run-row]")!).getByText("mini")).toBeTruthy();
		first.unmount();

		renderRuns([named], `/runs/${RUN}`);
		await screen.findByRole("heading", { name: "Add pika search" }, firstRender);
		expect(screen.getByText("Device", { selector: "dt span" }).closest("dt")!.nextElementSibling?.textContent).toBe("Studio Mac");
	});

	it("shows a run's properties, goal, plan, timeline, checks, integrations, verification, decisions, and delivery", async () => {
		renderRuns([runDetail()], `/runs/${RUN}`);
		expect(await screen.findByRole("heading", { name: "Add pika search" }, firstRender)).toBeTruthy();
		for (const label of ["Status", "Verdict", "Repo", "Device", "Started", "Duration"])
			expect(screen.getByText(label, { selector: "dt span" })).toBeTruthy();
		expect([Boolean(screen.getByText("1h 35m")), screen.getByRole("link", { name: "Orchestrating session" }).getAttribute("href")]).toEqual(
			[true, "/s/orch-1"],
		);

		expect(screen.queryByText("search", { selector: "strong" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Goal" }));
		expect(screen.getByText("search", { selector: "strong" })).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Plan" }));
		expect(screen.getByRole("heading", { name: "Plan" })).toBeTruthy();

		const [launch1, launch2] = [$("[data-launch='1']"), $("[data-launch='2']")];
		expect([
			[...launch1.querySelectorAll("[data-step]")].map((n) => n.getAttribute("data-step")),
			[...launch2.querySelectorAll("[data-step]")].map((n) => n.getAttribute("data-step")),
		]).toEqual([["impl-T1#1", "impl-T2#1"], ["review#1"]]);
		expect(within(launch1).getByText("2 new · 0 reused · 0 changed")).toBeTruthy();
		const [t1, t2] = [$("[data-step='impl-T1#1']", launch1), $("[data-step='impl-T2#1']", launch1)];
		expectTexts(t1, ["worker", "Build the index", "ok", "1 attempt", "2m"]);
		expect([within(t1).getByTitle(COMMIT_1).textContent, sessionHref(t1)]).toEqual([COMMIT_1.slice(0, 8), "/s/step-s1"]);
		expectTexts(t2, ["gate failed", "2 attempts"]);
		expect([
			sessionHref(t2),
			$("[data-check='web-tests']", t2).getAttribute("data-passed"),
			Boolean(within(launch2).getByText("Review")),
		]).toEqual(["/s/step-s2", "false", true]);

		const checks = $("[data-section='checks']");
		expect([
			[...checks.querySelectorAll("[data-check]")].map((n) => n.getAttribute("data-passed")),
			within(checks).queryByText("1 failed: search.test.tsx"),
		]).toEqual([["true", "false"], null]);
		fireEvent.click(within(checks).getAllByRole("button", { name: "Tail" })[1]);
		expect(within(checks).getByText("1 failed: search.test.tsx")).toBeTruthy();

		expectTexts($("[data-section='integrations']"), ["feat(pika): build the index", "integrated", "conflict", "Conflicts: src/search.ts"]);
		const verification = $("[data-section='verification']");
		expect(within(verification).getByText("met", { selector: "[data-section='verification'] > div > span" })).toBeTruthy();
		expect(within($("[data-criterion='AC-1']", verification)).getByText("search.test.tsx covers snippets")).toBeTruthy();
		expect(within($("[data-criterion='AC-2']", verification)).getByText("cant tell")).toBeTruthy();
		expect(within($("[data-section='decisions']")).getByText("Deliver as a series?")).toBeTruthy();
		expectTexts($("[data-section='delivery']"), ["delivered", "series", "main", "2 commits", HEAD.slice(0, 8)]);
	});

	it("derives the run view from journal events", () => {
		const view = buildRunView(runDetail());
		expect([view.sessionId, view.delivery?.done, view.finished?.status]).toEqual(["orch-1", true, "delivered"]);
		expect(view.launches.map((g) => [g.launch, g.status, g.steps.length])).toEqual([
			[1, "completed", 2],
			[2, "completed", 1],
		]);
		expect(view.checkRuns.map((c) => [c.id, c.passed])).toEqual([
			["web-tests", true],
			["web-tests", false],
		]);
		expect([view.integrations.map((i) => i.ok), view.verification?.criteria.map((c) => c.status)]).toEqual([
			[true, false],
			["met", "cant_tell"],
		]);
	});

	it("lists a step retried in a resumed launch under both launches", async () => {
		const detail = makeRun(
			"r-3",
			"Retry a step",
			[
				runStarted("r-3", "Retry a step"),
				launched(1),
				started("impl-T1-1", "impl-T1", "T1", 1),
				failed("impl-T1-1", 1, "transient", "rate limited", false, "s-a"),
				started("impl-T1-1", "impl-T1", "T1", 1, { attempt: 2 }),
				failed("impl-T1-1", 2, "fatal", "worker crashed", true, "s-b"),
				started("impl-T2-1", "impl-T2", "T2", 1, { fingerprint: "f2" }),
				completed("impl-T2-1", "ok", { fingerprint: "f2", commit: COMMIT_2, sessionId: "s-c" }),
				settled(1, "failed", 0, 0, 2, { error: "impl-T1 failed" }),
				launched(2, { resumes: 1 }),
				started("impl-T1-1", "impl-T1", "T1", 2),
				completed("impl-T1-1", "ok", { commit: COMMIT_1, sessionId: "s-d" }),
				settled(2, "completed", 1, 1, 0),
			],
			[
				step("impl-T1-1", "impl-T1", "ok", {
					task: "T1",
					attempts: 2,
					sessionId: "s-d",
					commit: COMMIT_1,
					startedAt: at(2),
					endedAt: at(11),
				}),
				step("impl-T2-1", "impl-T2", "ok", { task: "T2", sessionId: "s-c", commit: COMMIT_2, startedAt: at(6), endedAt: at(7) }),
			],
		);
		const view = buildRunView(detail);
		expect(view.launches.map((g) => [g.launch, g.steps.map((s) => [s.key, s.status, s.attempts, s.sessionId, s.commit, s.error])])).toEqual(
			[
				[
					1,
					[
						["impl-T1-1", "failed", 2, "s-b", undefined, "worker crashed"],
						["impl-T2-1", "ok", 1, "s-c", COMMIT_2, undefined],
					],
				],
				[2, [["impl-T1-1", "ok", 1, "s-d", COMMIT_1, undefined]]],
			],
		);
		expect(view.launches[0].steps[0].durationMs).toBe(3 * 60_000);

		renderRuns([detail], "/runs/r-3");
		expect(await screen.findByRole("heading", { name: "Retry a step" }, firstRender)).toBeTruthy();
		const failedEl = $("[data-launch='1'] [data-step='impl-T1-1']");
		expectTexts(failedEl, ["failed", "2 attempts", "worker crashed"]);
		expect(sessionHref(failedEl)).toBe("/s/s-b");
		const launch2 = $("[data-launch='2']");
		const retried = $("[data-step='impl-T1-1']", launch2);
		expectTexts(retried, ["ok", "1 attempt"]);
		expect([Boolean(within(retried).getByTitle(COMMIT_1)), sessionHref(retried), within(launch2).queryByText("No steps")]).toEqual([
			true,
			"/s/s-d",
			null,
		]);
	});

	it("keeps the server's step session id when the journal names none", async () => {
		const detail = makeRun(
			"r-4",
			"Live run",
			[
				runStarted("r-4", "Live run"),
				launched(1),
				started("impl-T1-1", "impl-T1", "T1", 1),
				completed("impl-T1-1", "ok", { commit: COMMIT_1 }),
				started("impl-T2-1", "impl-T2", "T2", 1, { fingerprint: "f2" }),
			],
			[
				step("impl-T1-1", "impl-T1", "ok", { task: "T1", sessionId: "s-old", commit: COMMIT_1, startedAt: at(2), endedAt: at(3) }),
				step("impl-T2-1", "impl-T2", "running", { task: "T2", sessionId: "s-live", startedAt: at(4) }),
			],
		);
		expect(buildRunView(detail).launches.map((g) => g.steps.map((s) => [s.key, s.status, s.sessionId]))).toEqual([
			[
				["impl-T1-1", "ok", "s-old"],
				["impl-T2-1", "running", "s-live"],
			],
		]);
		renderRuns([detail], "/runs/r-4");
		expect(await screen.findByRole("heading", { name: "Live run" }, firstRender)).toBeTruthy();
		expect(sessionHref($("[data-launch='1'] [data-step='impl-T2-1']"))).toBe("/s/s-live");
	});

	it("merges multi-page truncated Herder run events via Load more without dropping page-1 metadata", async () => {
		const detail = runDetail();
		const server = createFakeServer({ runs: [detail], herderEventLimit: 15 });
		renderApp(`/runs/${RUN}`, server.fetch);

		expect(await screen.findByRole("heading", { name: "Add pika search" }, firstRender)).toBeTruthy();
		// Page 1 has run.started (Orchestrating session), Launch 1, and truncation banner with Load more events.
		expect(screen.getByRole("link", { name: "Orchestrating session" }).getAttribute("href")).toBe("/s/orch-1");
		expect($("[data-launch='1']")).toBeTruthy();
		expect(document.querySelector("[data-launch='2']")).toBeNull();
		const banner = $("[data-herder-truncated]");
		expect(banner.textContent).toContain("Showing 15 of 24 journal events");

		// Clicking Load more fetches ?from=15 and merges page 2 while preserving page 1 metadata & events.
		fireEvent.click($("[data-herder-load-more]"));
		await screen.findByText("Deliver as a series?");
		expect(server.calls).toContain(`/api/v1/herder/runs/${RUN}?from=15`);
		expect(screen.getByRole("link", { name: "Orchestrating session" }).getAttribute("href")).toBe("/s/orch-1");
		expect($("[data-launch='1']")).toBeTruthy();
		expect($("[data-launch='2']")).toBeTruthy();
		expect($("[data-section='delivery']")).toBeTruthy();
		expect(document.querySelector("[data-herder-truncated]")).toBeNull();
	});
});
