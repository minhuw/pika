import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory, ExtensionUIContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { timing } from "../../../memory/client.ts";
import type { Note } from "../../../memory/format.ts";
import memoryExtension from "../../../memory/index.ts";
import type { Relay } from "../../../relay/index.ts";
import { FakePika, type Route } from "../../support/pika-server.ts";
import { callTool, recordSystem, startSession as startBaseSession, Workspace as BaseWorkspace, type Harness as BaseHarness, type ToolResult, type WorkspaceOptions } from "../../support/runtime.ts";

export { callTool };
const DEFAULT_TIMING = { ...timing };
export const REMOTE = "git@github.com:me/widgets.git";
export const REPOSITORY = "https://github.com/me/widgets";
export const PROJECT = "my-project";
export const USER_SCOPE = { key: "user", kind: "user" as const, label: "user" };
export const PROJECT_SCOPE = { key: `repo:${REPOSITORY}`, kind: "project" as const, label: PROJECT };

export class Workspace extends BaseWorkspace {
	static override async create(options: WorkspaceOptions & { git?: boolean } = {}): Promise<Workspace> {
		const ws = await BaseWorkspace.create({ prefix: "pi-memory-", project: PROJECT, ...options });
		if (options.git !== false) { execFileSync("git", ["init", "-q", ws.cwd]); execFileSync("git", ["-C", ws.cwd, "remote", "add", "origin", REMOTE]); }
		Object.assign(timing, DEFAULT_TIMING);
		return ws;
	}
}
export interface Harness extends BaseHarness { systems: string[]; run(prompt: string): Promise<string>; pins(): unknown[] }
export interface MemorySessionOptions { cwd?: string; mode?: ExtensionContext["mode"]; sessionManager?: SessionManager; extensions?: ExtensionFactory[]; bindAsChild?: boolean; memory?: boolean; relay?: Relay; ui?: ExtensionUIContext; models?: string[] }

export async function startSession(options: MemorySessionOptions & { workspace: Workspace }): Promise<Harness> {
	const base = await startBaseSession({
		...options,
		provider: "memory-test",
		extensions: [
			...(options.memory === false ? [] : [(pi: ExtensionAPI) => memoryExtension(pi, options.workspace.host, options.relay)]),
			...(options.extensions ?? []),
		],
	});
	const systems: string[] = [];
	return {
		runtime: base.runtime, faux: base.faux, errors: base.errors, systems, get session() { return base.runtime.session; },
		async run(prompt) {
			const before = systems.length;
			base.faux.appendResponses([recordSystem(systems, () => fauxAssistantMessage("ok"))]);
			await base.runtime.session.prompt(prompt);
			expect(systems.length).toBe(before + 1);
			return systems.at(-1)!;
		},
		pins: () => base.runtime.session.sessionManager.getBranch().flatMap((e) => e.type === "custom" && e.customType === "pika-memory" ? [e.data] : []),
		shutdown: () => base.shutdown(),
	};
}
export const memorySection = (system: string): string | undefined => /<memory>\n([\s\S]*?)\n<\/memory>/.exec(system)?.[1];

let counter = 0;
export function note(fields: Partial<Note> = {}): Note {
	counter++;
	return {
		id: `abcdef${String(counter).padStart(6, "0")}`, scope: PROJECT_SCOPE, category: "project", title: `Title ${counter}`, hook: `Hook ${counter}`, body: `Body ${counter}`,
		provenance: "agent", revision: 1, createdAt: "2026-11-01T10:00:00Z", updatedAt: "2026-11-01T10:00:00Z", deletedAt: null, deviceId: "laptop", sessionId: "s-old", ...fields,
	};
}
export function expectHas(text: string | undefined, includes: readonly (string | RegExp)[], excludes: readonly (string | RegExp)[] = [], label?: string): void {
	for (const p of includes) typeof p === "string" ? expect(text, label).toContain(p) : expect(text, label).toMatch(p);
	for (const p of excludes) typeof p === "string" ? expect(text, label).not.toContain(p) : expect(text, label).not.toMatch(p);
}
export async function expectErr<T extends { text: string; isError: boolean }>(p: Promise<T>, text: string | RegExp): Promise<T> {
	const r = await p;
	expect(r.isError).toBe(true);
	if (typeof text === "string") expect(r.text).toBe(text); else expect(r.text).toMatch(text);
	return r;
}

export interface MemorySuite {
	workspace: Workspace; pika: FakePika; h: Harness;
	start(options?: MemorySessionOptions & { workspace?: Workspace }): Promise<Harness>;
	call(name: string, args: Parameters<typeof callTool>[2], h?: Harness): Promise<ToolResult>;
}
export function memorySuite(options: { session?: boolean | MemorySessionOptions; memory?: Route; beforeEach?: (env: MemorySuite) => void | Promise<void> } = {}): MemorySuite {
	const open: Harness[] = [];
	const env: MemorySuite = {
		workspace: undefined as unknown as Workspace, pika: undefined as unknown as FakePika, h: undefined as unknown as Harness,
		async start(opts = {}) { const h = await startSession({ workspace: env.workspace, ...opts }); open.push(h); return h; },
		call: (name, args, h = env.h) => callTool(h, name, args),
	};
	beforeEach(async () => {
		env.workspace = await Workspace.create();
		env.pika = await new FakePika().start();
		if (options.memory !== undefined) env.pika.routes.set("GET memory", options.memory);
		env.workspace.enable({ pika: env.pika });
		await options.beforeEach?.(env);
		env.h = options.session ? await env.start(options.session === true ? {} : options.session) : undefined as unknown as Harness;
	});
	afterEach(async () => { for (const h of open.splice(0)) await h.shutdown(); await env.pika.stop(); await env.workspace.cleanup(); });
	return env;
}
