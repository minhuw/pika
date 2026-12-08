import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const run = promisify(execFile);

it("loads the installed extension with Pi's actual bundled modules and no checkout dependencies", async () => {
	const root = mkdtempSync(join(tmpdir(), "magpie-bundled-"));
	try {
		cpSync(fileURLToPath(new URL("..", import.meta.url)), join(root, "extensions/magpie-provider"), { recursive: true });
		const piDist = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
		const script = `import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const [root, piDist] = process.argv.slice(1);
assert.equal(existsSync(join(root, "node_modules")), false);
assert.equal(existsSync(join(root, "extensions/magpie-provider/node_modules")), false);
const chunks = join(piDist, "bundle/chunks");
const vf = readdirSync(chunks).find(n => n.startsWith("virtual-modules-") && n.endsWith(".js"));
assert.ok(vf, "Installed Pi must expose its bundled virtual-module table for this compatibility check");
const { VIRTUAL_MODULES } = await import(pathToFileURL(join(chunks, vf)).href);
const { createJiti } = createRequire(join(piDist, "index.js"))("jiti");
const filename = join(root, "extensions/magpie-provider/index.ts");
const { createMagpieProvider, parseModels } = await createJiti(filename, { moduleCache: false, tryNative: false, virtualModules: VIRTUAL_MODULES }).import(filename);
const provider = createMagpieProvider({ MAGPIE_BASE_URL: "https://gateway.example", MAGPIE_API_KEY: "magpie-fixture" });
const context = VIRTUAL_MODULES["@earendil-works/pi-ai"].normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 0 }] });
let calls = [], discoveryData = [];
globalThis.fetch = async (url, init) => {
 if (String(url) === "https://models.dev/api.json") return new Response(null, { status: 503 });
 if (new URL(String(url)).pathname === "/v1/models") return Response.json({ data: discoveryData });
 calls.push({ url: new URL(String(url)), headers: new Headers(init.headers), body: JSON.parse(init.body) });
 return Response.json({ error: { message: "bundled fixture rejection" } }, { status: 400 });
};
for (const endpoint of ["/v1/chat/completions", "/v1/responses", "/v1/messages"]) {
 const cat = parseModels({ data: [{ id: "gateway/fixture-model", owned_by: "gateway", native_endpoints: [endpoint] }, { id: "fixture-model", owned_by: "gateway", native_endpoints: [endpoint] }] }, "https://gateway.example");
 const avail = provider.filterModels(cat, undefined);
 assert.deepEqual([cat.length, avail.length], [2, 1]);
 assert.deepEqual(provider.filterAllModels(cat, undefined), avail);
 const [model] = avail;
 assert.deepEqual([model.id, model.name], ["fixture-model", "fixture-model"]);
 for (const method of ["stream", "streamSimple"]) {
  calls = [];
  const res = await provider[method](model, context, { apiKey: "magpie-fixture" }).result();
  assert.deepEqual([res.stopReason, res.usage.cost.magpiePricing], ["error", "unavailable"]);
  assert.match(res.errorMessage, /bundled fixture rejection/);
  const anthropic = endpoint === "/v1/messages";
  assert.deepEqual([calls.length, calls[0].url.origin, calls[0].url.pathname, calls[0].body.model, calls[0].headers.get(anthropic ? "x-api-key" : "authorization")], [1, "https://gateway.example", endpoint, "fixture-model", anthropic ? "magpie-fixture" : "Bearer magpie-fixture"]);
 }
 discoveryData = [{ id: "gateway/claude-fixture", owned_by: "gateway", native_endpoints: [endpoint] }];
 await provider.refreshModels({ allowNetwork: true, signal: new AbortController().signal, publish: async ({ update }) => (update?.(), true) });
 const [alias] = provider.filterModels(provider.getModels(), undefined);
 assert.deepEqual([alias.id, alias.magpieAliasTarget], ["claude-fixture", "gateway/claude-fixture"]);
 for (const method of ["stream", "streamSimple"]) {
  calls = [];
  const res = await provider[method](alias, context, { apiKey: "magpie-fixture" }).result();
  assert.deepEqual([res.stopReason, res.model, res.magpiePhysicalModel, calls.length, calls[0].url.pathname, calls[0].body.model], ["error", "claude-fixture", "gateway/claude-fixture", 1, endpoint, "gateway/claude-fixture"]);
 }
}
console.log("All six bundled streaming routes and six local-alias routes passed");`;
		const opts = { cwd: root, timeout: 30_000, maxBuffer: 1024 * 1024 };
		const { stdout } = await run(process.execPath, ["--input-type=module", "-e", script, root, piDist], opts);
		expect(stdout).toContain("All six bundled streaming routes and six local-alias routes passed");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 40_000);
