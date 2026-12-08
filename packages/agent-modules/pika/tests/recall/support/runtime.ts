import { afterEach, beforeEach } from "vitest";
import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { credentialsRegistry } from "../../../credentials.ts";
import { timing } from "../../../recall/client.ts";
import recallExtension from "../../../recall/index.ts";
import { FakePika } from "../../support/pika-server.ts";
import { callTool, setCredentials, startSession as startBaseSession, waitFor, withEnv, Workspace as BaseWorkspace, type Harness, type ToolResult } from "../../support/runtime.ts";

export { callTool, setCredentials, waitFor, withEnv, type Harness };
const DEFAULT_TIMING = { ...timing };

export class Workspace extends BaseWorkspace {
	static override async create(): Promise<Workspace> {
		const workspace = await BaseWorkspace.create({
			prefix: "pi-recall-", project: "my-project",
			onCleanup: () => { setCredentials(undefined); delete credentialsRegistry().repository; },
		});
		Object.assign(timing, DEFAULT_TIMING);
		return workspace;
	}
}

export const startSession = (options: { workspace: Workspace; cwd?: string; mode?: ExtensionContext["mode"]; extensions?: ExtensionFactory[] }): Promise<Harness> =>
	startBaseSession({ ...options, provider: "recall-test", extensions: [recallExtension, ...(options.extensions ?? [])] });

export interface RecallSuite {
	workspace: Workspace; pika: FakePika; h: Harness;
	session(options?: Partial<Parameters<typeof startSession>[0]>): Promise<Harness>;
	call(name: string, args: Parameters<typeof callTool>[2], h?: Harness): Promise<ToolResult>;
}

export function recallSuite(options: { base?: string; autoStart?: boolean } = {}): RecallSuite {
	const harnesses: Harness[] = [];
	const env: RecallSuite = {
		workspace: undefined as unknown as Workspace, pika: undefined as unknown as FakePika, h: undefined as unknown as Harness,
		async session(opts = {}) { const h = await startSession({ workspace: env.workspace, ...opts }); harnesses.push(h); return h; },
		call: (name, args, h = env.h) => callTool(h, name, args),
	};
	beforeEach(async () => {
		env.workspace = await Workspace.create();
		env.pika = await new FakePika().start(options.base);
		setCredentials(env.pika.url);
		if (options.autoStart !== false) env.h = await env.session();
	});
	afterEach(async () => {
		for (const h of harnesses.splice(0)) await h.shutdown();
		await env.pika.stop();
		await env.workspace.cleanup();
	});
	return env;
}
