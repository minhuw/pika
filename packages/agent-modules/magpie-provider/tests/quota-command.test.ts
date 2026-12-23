import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore, type Provider } from "@earendil-works/pi-ai";
import {
	createEventBus,
	type ExtensionAPI,
	type ExtensionCommandContext,
	ModelRegistry,
	ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import magpie, { parseModels } from "../index.ts";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
let directory: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "magpie-quota-command-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", directory);
	vi.stubEnv("PI_OFFLINE", "1");
	vi.stubEnv("MAGPIE_BASE_URL", "https://ambient.example");
	vi.stubEnv("MAGPIE_API_KEY", "ambient-key");
	vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

async function setup() {
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("magpie", async () => ({
		type: "api_key",
		key: "saved-key",
		env: { MAGPIE_BASE_URL: "https://saved.example" },
	}));
	const runtime = await ModelRuntime.create({
		credentials,
		modelsPath: null,
		modelsStorePath: join(directory, "models-cache.json"),
		refreshOnCreate: false,
	});
	const refresh = vi.spyOn(runtime, "refresh");
	const commands = new Map<string, Command>();
	const appendEntry = vi.fn();
	await magpie({
		registerProvider: (provider: Provider) => runtime.registerNativeProvider(provider),
		registerTool: vi.fn(),
		registerCommand: (name: string, command: Command) => {
			commands.set(name, command);
		},
		appendEntry,
		registerMcpServer: vi.fn(),
		unregisterMcpServer: vi.fn(),
		on: vi.fn(),
		getSettings: () => ({}),
		events: createEventBus(),
	} as unknown as ExtensionAPI);
	// Finish Pi's offline registration before enabling the intercepted quota request.
	await refresh.mock.results[0]!.value;
	expect(fetch).not.toHaveBeenCalled();
	vi.stubEnv("PI_OFFLINE", undefined);
	const command = commands.get("quota")!;
	expect(command).toBeDefined();
	const registry = new ModelRegistry(runtime);
	const auth = vi.spyOn(registry, "getApiKeyAndHeaders");
	const getAll = vi.spyOn(registry, "getAll").mockReturnValue(
		parseModels(
			{
				data: [
					{ id: "codex/small", owned_by: "codex" },
					{ id: "west/condor", owned_by: "west" },
				],
			},
			"https://saved.example",
		),
	);
	const notify = vi.fn();
	const ctx = {
		mode: "rpc",
		hasUI: true,
		ui: { notify },
		modelRegistry: registry,
		model: { provider: "other", id: "main" },
	} as unknown as ExtensionCommandContext;
	return { ctx, auth, getAll, notify, appendEntry, run: (args = "") => command.handler(args, ctx) };
}

it.each(["rpc", "tui", "print", "json"] as const)(
	"runs /quota headlessly in %s mode without ui.custom, filters locally, and strips secrets",
	async (mode) => {
		const { ctx, auth, getAll, notify, appendEntry, run } = await setup();
		ctx.mode = mode;
		const pin = "codex/hidden-account";
		vi.mocked(fetch)
			.mockResolvedValueOnce(
				Response.json({
					object: "list",
					data: [
						{ provider: "codex", pin, kind: "subscription", user: "owner@example.com", windows: [{ remaining: 73, used: 27 }] },
						{ provider: "west", kind: "plan", windows: [{ remaining: 19, used: 81 }] },
					],
				}),
			)
			.mockResolvedValueOnce(
				Response.json({
					object: "list",
					data: [{ on: true, provider: "codex", kind: "account", pin, models: ["small"] }],
				}),
			);
		await run("  small  ");
		expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("73% remaining"), "info");
		const rendered = String(notify.mock.calls[0]![0]);
		expect(rendered).toContain("Magpie quota");
		expect(rendered).toContain("codex");
		expect(rendered).toContain("small");
		expect(rendered).not.toMatch(/condor|19%|hidden-account|owner@|saved-key|ambient-key/);
		expect(getAll).toHaveBeenCalled();
		expect(auth).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider: "magpie" }));
		const options = expect.objectContaining({
			method: "GET",
			headers: expect.objectContaining({ Authorization: "Bearer saved-key" }),
			redirect: "error",
		});
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(fetch).toHaveBeenNthCalledWith(1, "https://saved.example/v1/magpie/quotas", options);
		expect(fetch).toHaveBeenNthCalledWith(2, "https://saved.example/v1/magpie/accounts?models=1", options);
		expect(appendEntry).toHaveBeenCalledExactlyOnceWith("pi-extensions.command", {
			command: "quota",
			kind: "extension",
			extension: "magpie-provider",
		});
	},
);

it("cancels a pending quota request when ctx.signal aborts and warns without leaking details", async () => {
	const { ctx, notify, run } = await setup();
	const controller = new AbortController();
	ctx.signal = controller.signal;
	vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>(() => {}));
	const pending = run();
	await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
	const signal = vi.mocked(fetch).mock.calls[0]![1]?.signal;
	expect(signal?.aborted).toBe(false);
	controller.abort("SECRET reason");
	await pending;
	expect(signal?.aborted).toBe(true);
	expect(notify).toHaveBeenCalledExactlyOnceWith("Magpie quota lookup cancelled.", "warning");
});

it("warns without resolving auth when PI_OFFLINE is set and sanitizes lookup failures", async () => {
	const { notify, auth, getAll, run } = await setup();
	vi.stubEnv("PI_OFFLINE", "yEs");
	await run();
	expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/offline/), "warning");
	expect(auth).not.toHaveBeenCalled();
	expect(getAll).not.toHaveBeenCalled();
	expect(fetch).not.toHaveBeenCalled();

	vi.stubEnv("PI_OFFLINE", undefined);
	notify.mockClear();
	vi.mocked(fetch).mockResolvedValueOnce(new Response("SECRET body", { status: 403 }));
	await run();
	expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/HTTP 403/), "error");
	expect(String(notify.mock.calls[0]![0])).not.toContain("SECRET");
});
