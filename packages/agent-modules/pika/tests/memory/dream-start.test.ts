import { expect, it, vi } from "vitest";
import { emitInput, expectHas, until, useDreamEnv } from "./support/dream.ts";

const gate = vi.hoisted(() => ({ wait: undefined as Promise<void> | undefined, entered: 0 }));
vi.mock("../../repository.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../repository.ts")>();
	return { ...actual, resolveRepository: async (cwd: string) => { gate.entered++; await gate.wait; return actual.resolveRepository(cwd); } };
});
const env = useDreamEnv({ session: true, spawner: true, beforeTeardown: () => { gate.wait = undefined; } });

it("input while the repository is resolved sends no lease request", async () => {
	let open!: () => void;
	gate.wait = new Promise<void>((r) => { open = r; });
	const entered = gate.entered;
	const cmd = env.cmd("dream");
	await until(() => gate.entered > entered, "the repository's resolution");
	await emitInput(env.h);
	open();
	await cmd;
	expect([env.lastMsg, env.leases(), env.spawner.children]).toEqual(["pika memory: no dream: the user sent a message.", [], []]);
});

it("/memory status and /memory dream catch URL-embedded credentials in pre-flight", async () => {
	env.workspace.enable({ pika: env.pika, serverUrl: env.pika.url.replace("http://", "http://alice:secret@") });
	const entered = gate.entered;
	const expected = "pika is disabled: invalid server url in host-config: the server URL must not contain credentials";
	await env.cmd("status");
	expectHas(env.lastMsg, [`This session cannot dream: ${expected}.`], [/alice|secret/]);
	await env.cmd("dream");
	expect([env.lastNote, gate.entered, env.leases(), env.spawner.children]).toEqual([{ message: `pika memory: no dream: ${expected}.`, type: "warning" }, entered, [], []]);
});
