import { expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { COALESCE_MS, createNotifier, type Notifier } from "../../processes/src/notify.ts";
import { resetDefaultProcessesState, sharedState, withUserStop } from "../../processes/src/state.ts";
import { info } from "../../processes/tests/facade/fakes.ts";
import { createGoalTestEnv, nextSettled, type GoalTestEnv } from "./support/session.ts";

/** A real Pi session with Goal and the real Processes notifier, whose processes the test ends itself. */
async function start(env: GoalTestEnv, api: string) {
 let notifier!: Notifier;
 const { faux, session, errors } = await env.createSession({ api, extraExtensions: [pi => {
  pi.on("session_start", (_event, ctx) => { notifier = createNotifier(pi, ctx, ctx.sessionManager.getSessionId()); });
  pi.on("session_shutdown", () => notifier.dispose());
 }] });
 const owner = session.sessionManager.getSessionId();
 const goalState = () => { const entry = session.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === "goal-state"); return entry?.type === "custom" ? entry.data : undefined; };
 const run = async (responses: FauxResponseStep[], trigger: () => unknown) => { faux.setResponses(responses); const settled = nextSettled(session); await trigger(); await settled; };
 /** What a stop or restart chosen in /ps reports: the requested exit of the process's current run. */
 const stop = (id: string, startedAt = 1_000) => withUserStop(id, async () => {
  notifier.handle({ type: "exit", requested: true, tail: [], process: info({ id, owner, status: "stopped", signal: "SIGTERM", startedAt, endedAt: startedAt + 1_000 }) });
 });
 const reports = () => session.sessionManager.getBranch().filter(e => e.type === "custom_message" && e.customType === "process-event").length;
 return { faux, session, errors, notifier, owner, goalState, run, stop, reports };
}
const wait = (reason: string) => [fauxAssistantMessage([fauxToolCall("goal_update", { state: "waiting", reason, processIds: ["p_1"] })]), fauxAssistantMessage("Waiting.")];
const complete = (reason: string) => [fauxAssistantMessage([fauxToolCall("goal_update", { state: "completed", reason })]), fauxAssistantMessage("Done.")];
/** Until the notifier has sent what it was given and a turn that follows from it would have started. */
const delivered = () => new Promise(resolve => setTimeout(resolve, COALESCE_MS + 50));

it("wakes a real Pi run on the exits the Processes notifier reports, including a user stop and a restarted run", async () => {
 resetDefaultProcessesState();
 const env = await createGoalTestEnv("pi-goal-processes-");
 try {
  const { errors, notifier, owner, goalState, run, session } = await start(env, "goal-processes");

  await run(wait("first exit"), () => session.prompt("/goal ship the build"));
  await run([fauxAssistantMessage("Noted.")], () => notifier.handle({ type: "ready", via: "port", process: info({ owner, status: "ready", readyAt: 1_500 }) }));
  expect(goalState()).toMatchObject({ state: "waiting", reason: "first exit" });

  // The user's stop starts no turn by itself; the wait it ends, reported in the same batch, does.
  const stopped = info({ owner, status: "stopped", signal: "SIGTERM", endedAt: 2_000 });
  sharedState().waits.set("w_1", owner);
  await run(wait("second exit"), () => withUserStop("p_1", async () => {
   notifier.handle({ type: "exit", requested: true, tail: [], process: stopped });
   notifier.handle({ type: "wait_done", waitId: "w_1", until: "exit", outcome: "satisfied", tail: [], process: stopped });
  }));
  expect(goalState()).toMatchObject({ state: "waiting", reason: "second exit" });

  await run(complete("Build finished"),
   () => notifier.handle({ type: "exit", requested: false, tail: ["built"], process: info({ owner, status: "exited", exitCode: 0, startedAt: 3_000, endedAt: 4_000, restarts: 1 }) }));
  expect(goalState()).toMatchObject({ state: "completed", reason: "Build finished" });
  expect(errors).toEqual([]);
 } finally {
  resetDefaultProcessesState();
  await env.dispose();
 }
}, 10000);

it("wakes a waiting goal once per /ps stop or restart of the awaited process only", async () => {
 resetDefaultProcessesState();
 const env = await createGoalTestEnv("pi-goal-ps-stop-");
 try {
  const { faux, session, errors, goalState, run, stop, reports } = await start(env, "goal-ps-stop");
  // Pi gives each session its own bus: a goal waiting for the same ID elsewhere must not see these exits.
  const other = await start(env, "goal-ps-stop-other");
  await other.run(wait("other session"), () => other.session.prompt("/goal watch the build"));
  await run(wait("first exit"), () => session.prompt("/goal ship the build"));

  await stop("p_2"); await delivered();
  expect(reports()).toBe(1);
  expect(faux.state.callCount).toBe(2);
  expect(goalState()).toMatchObject({ state: "waiting", reason: "first exit" });

  let context = "";
  const [again, waiting] = wait("restarted exit");
  await run([request => { context = JSON.stringify(request.messages); return again; }, waiting], () => stop("p_1"));
  expect(context).toContain("stopped by the user");
  expect(goalState()).toMatchObject({ state: "waiting", reason: "restarted exit" });

  // The same exit again is no news; the exit of the restarted run is.
  await stop("p_1"); await delivered();
  expect(faux.state.callCount).toBe(4);
  expect(goalState()).toMatchObject({ state: "waiting", reason: "restarted exit" });
  await run(complete("Build finished"), () => stop("p_1", 3_000));
  expect(faux.state.callCount).toBe(6);
  expect(goalState()).toMatchObject({ state: "completed", reason: "Build finished" });
  expect(other.goalState()).toMatchObject({ state: "waiting", reason: "other session" });
  expect([...errors, ...other.errors]).toEqual([]);
 } finally {
  resetDefaultProcessesState();
  await env.dispose();
 }
}, 10000);

it("remembers a /ps stop delivered during a run, before and after the goal waits for it", async () => {
 resetDefaultProcessesState();
 const env = await createGoalTestEnv("pi-goal-ps-early-");
 try {
  const { faux, session, errors, goalState, run, stop } = await start(env, "goal-ps-early");
  const [update, waiting] = wait("early exit");
  let result = "";
  await run([
   async () => { await stop("p_1"); await delivered(); return update; },
   request => { result = JSON.stringify(request.messages); return wait("late exit")[0]; },
   async () => { await stop("p_1", 3_000); await delivered(); return waiting; },
   ...complete("Build finished"),
  ], () => session.prompt("/goal ship the build"));
  expect(result).toContain("already arrived");
  // The stop during the last reply wakes the goal once that run has settled.
  await nextSettled(session);
  expect(faux.state.callCount).toBe(5);
  expect(goalState()).toMatchObject({ state: "completed", reason: "Build finished" });
  expect(errors).toEqual([]);
 } finally {
  resetDefaultProcessesState();
  await env.dispose();
 }
}, 10000);

it("starts no turn for a /ps stop without a goal", async () => {
 resetDefaultProcessesState();
 const env = await createGoalTestEnv("pi-goal-ps-none-");
 try {
  const { faux, session, errors, stop, reports } = await start(env, "goal-ps-none");
  await stop("p_1"); await delivered();
  expect(reports()).toBe(1);
  expect(faux.state.callCount).toBe(0);
  expect(session.isIdle).toBe(true);
  expect(errors).toEqual([]);
 } finally {
  resetDefaultProcessesState();
  await env.dispose();
 }
}, 10000);
