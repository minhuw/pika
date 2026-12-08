import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createTempDirs } from "../helpers/suite-b-fixtures.js";

interface ModelRuntimeLike {
	registerProvider(id: string, config: Record<string, unknown>): void;
}

// Dynamic import so this file loads on pre-0.80.8 Pi where ModelRuntime is absent.
const pi = (await import("@earendil-works/pi-coding-agent")) as Record<string, unknown>;
const ModelRuntime = pi.ModelRuntime as { create(opts?: Record<string, unknown>): Promise<ModelRuntimeLike> } | undefined;
const MIGRATED = typeof ModelRuntime?.create === "function";

const tmp = createTempDirs("iso-prov-");
afterAll(() => tmp.cleanup());

describe.skipIf(!MIGRATED)("PR #152 reach: real ModelRegistry exposes .runtime (Pi >= 0.80.8)", () => {
	it("ctx.modelRegistry.runtime is reachable and IS the runtime it wraps", async () => {
		const dir = tmp.dir();
		const runtime = await ModelRuntime!.create({
			authPath: join(dir, "auth.json"),
			modelsPath: join(dir, "models.json"),
			allowModelNetwork: false,
		});

		const mrUrl = import.meta.resolve("@earendil-works/pi-coding-agent").replace(/index\.js$/, "core/model-registry.js");
		const { ModelRegistry } = (await import(mrUrl)) as { ModelRegistry: new (rt: ModelRuntimeLike) => { runtime?: unknown } };
		const facade = new ModelRegistry(runtime);
		expect(facade.runtime).toBe(runtime);
	});
});
