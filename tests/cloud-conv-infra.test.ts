import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const tfDir = path.join(repoRoot, "deploy", "terraform");
const tfEdgeScript = path.join(repoRoot, "scripts", "tf-edge.sh");
const deployEdgeScript = path.join(repoRoot, "scripts", "deploy-edge.sh");
const rotateScript = path.join(repoRoot, "scripts", "rotate-cloud-conv-secret.sh");

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function spawnAsync(
	cmd: string,
	args: string[],
	options: { env: NodeJS.ProcessEnv },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, { env: options.env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.on("error", reject);
		child.on("close", (code) => {
			resolve({ status: code, stdout, stderr });
		});
	});
}

async function startMockServer(
	handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
): Promise<{ server: http.Server; baseUrl: string }> {
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			handler(req, res, Buffer.concat(chunks).toString("utf8"));
		});
	});
	activeServers.push(server);
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const addr = server.address() as AddressInfo;
	return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

afterEach(async () => {
	while (activeServers.length > 0) {
		const server = activeServers.pop()!;
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

function sha256Fp(secret: string): string {
	return crypto.createHash("sha256").update(secret, "utf8").digest("hex").slice(0, 12);
}

function computeAuthStatusHmac(secret: string, keyId: string, timestampMs: string, dir = "c2e"): string {
	const msg = ["pika-cloud-conv/v1", dir, keyId, timestampMs, "0:", "0:", "GET", "/__internal/cloud-conv/auth-status", "0:"].join("\n");
	return crypto.createHmac("sha256", Buffer.from(secret, "utf8")).update(msg, "utf8").digest("hex");
}

/**
 * Deterministic renderer for the Terraform templatefile() subset used in deploy/terraform/templates/*.tftpl:
 * - %{ if <expr> }...%{ endif } (supports identifier, identifier != null, identifier != "")
 * - ${jsonencode(identifier | identifier ? "true" : "false")}
 * - ${identifier}
 */
function renderTerraformTemplate(template: string, vars: Record<string, string | number | boolean | null>): string {
	const evalCond = (cond: string): boolean => {
		const trimmed = cond.trim();
		const neNull = /^([a-zA-Z0-9_]+)\s*!=\s*null$/.exec(trimmed);
		if (neNull) return vars[neNull[1]!] !== null && vars[neNull[1]!] !== undefined;
		const neEmpty = /^([a-zA-Z0-9_]+)\s*!=\s*""$/.exec(trimmed);
		if (neEmpty) return vars[neEmpty[1]!] !== "" && vars[neEmpty[1]!] !== null && vars[neEmpty[1]!] !== undefined;
		if (Object.hasOwn(vars, trimmed)) return Boolean(vars[trimmed]);
		throw new Error(`Unsupported template condition: ${cond}`);
	};

	let rendered = template.replace(/%\{\s*if\s+([^}]+?)\s*\}([\s\S]*?)%\{\s*endif\s*\}/g, (_m, cond: string, body: string) =>
		evalCond(cond) ? body : "",
	);

	rendered = rendered.replace(/\$\{([^}]+)\}/g, (_m, expr: string) => {
		const trimmed = expr.trim();
		const jsonTernary = /^jsonencode\(\s*([a-zA-Z0-9_]+)\s*\?\s*"([^"]*)"\s*:\s*"([^"]*)"\s*\)$/.exec(trimmed);
		if (jsonTernary) {
			const val = vars[jsonTernary[1]!] ? jsonTernary[2]! : jsonTernary[3]!;
			return JSON.stringify(val);
		}
		const jsonIdent = /^jsonencode\(\s*([a-zA-Z0-9_]+)\s*\)$/.exec(trimmed);
		if (jsonIdent) {
			if (!Object.hasOwn(vars, jsonIdent[1]!)) throw new Error(`Missing template var: ${jsonIdent[1]}`);
			return JSON.stringify(vars[jsonIdent[1]!]);
		}
		if (Object.hasOwn(vars, trimmed)) {
			return String(vars[trimmed]);
		}
		throw new Error(`Unsupported template expression: ${expr}`);
	});

	return rendered;
}

function defaultEdgeTemplateVars(overrides: Record<string, string | number | boolean | null> = {}) {
	return {
		worker_name: "pika",
		compatibility_date: "2025-09-06",
		workers_dev: true,
		r2_bucket_name: "pika-objects",
		r2_preview_bucket_name: "pika-objects-preview",
		queue_name: "pika-jobs",
		dlq_name: "pika-jobs-dlq",
		queue_max_batch_size: 1,
		queue_max_retries: 3,
		worker_cpu_ms: 300000,
		pika_base_path: "/",
		pika_single_user: "default",
		pika_auth_mode: "password",
		pika_cookie_secure: "auto",
		pika_nodes_enabled: true,
		pika_nodes_insecure: false,
		pika_relay_enabled: true,
		pika_agent_enabled: true,
		pika_public_enabled: true,
		cloudflare_turn_key_id: "",
		enable_tail_worker: false,
		tail_worker_name: "pika-tail",
		enable_cloud_conv: false,
		conv_worker_name: "pika-conv",
		cloud_queue_name: null,
		cloud_dlq_name: null,
		pika_cloud_conv_enabled: false,
		pika_cloud_conv_accept_new: false,
		pika_cloud_conv_pause_exec: false,
		pika_cloud_conv_drain_mode: false,
		pika_cloud_conv_insecure: false,
		...overrides,
	};
}

function defaultConvTemplateVars(overrides: Record<string, string | number | boolean | null> = {}) {
	return {
		conv_worker_name: "pika-conv",
		worker_name: "pika",
		conv_compatibility_date: "2026-10-01",
		pika_base_path: "/",
		conv_max_db_bytes: 805306368,
		enable_tail_worker: false,
		tail_worker_name: "pika-tail",
		...overrides,
	};
}

interface DeployFixture {
	root: string;
	tfDir: string;
	edgeDir: string;
	tailDir: string;
	convDir: string;
	webDistDir: string;
	stateDir: string;
	binDir: string;
	mockTfBin: string;
	mockWranglerBin: string;
	wranglerLog: string;
	bootstrapCopyPath: string;
	nowriteCopyPath: string;
}

interface WranglerCallRecord {
	worker: string;
	cwd: string;
	args: string[];
	hasStdin: boolean;
	configKind?: "bootstrap" | "nowrite" | "full";
	configContent?: string;
}

function createDeployFixture(tfOutputs: Record<string, string | null>, opts: { piDurableVersion?: string } = {}): DeployFixture {
	const root = makeTempDir("pika-deploy-fixture-");
	const fixtureTfDir = path.join(root, "terraform");
	const edgeDir = path.join(root, "workers", "pika-edge");
	const tailDir = path.join(root, "workers", "pika-tail");
	const convDir = path.join(root, "workers", "pika-conv");
	const webDistDir = path.join(root, "apps", "web", "dist");
	const stateDir = path.join(root, "state");
	const binDir = path.join(root, "bin");
	for (const d of [fixtureTfDir, edgeDir, tailDir, convDir, webDistDir, stateDir, binDir]) {
		mkdirSync(d, { recursive: true });
	}
	writeFileSync(path.join(webDistDir, "index.html"), "<!doctype html><html></html>\n", "utf8");
	writeFileSync(
		path.join(convDir, "package.json"),
		JSON.stringify({
			name: "@pika/conv",
			version: "0.4.1",
			dependencies: {
				"@earendil-works/pi-durable": opts.piDurableVersion ?? "1.10.0",
			},
		}),
		"utf8",
	);

	const outputsFile = path.join(root, "tf-outputs.json");
	writeFileSync(outputsFile, JSON.stringify(tfOutputs), "utf8");

	const mockTfBin = path.join(binDir, "mock-terraform");
	writeFileSync(
		mockTfBin,
		`#!/usr/bin/env node
const fs = require("node:fs");
const outputs = JSON.parse(fs.readFileSync(${JSON.stringify(outputsFile)}, "utf8"));
const args = process.argv.slice(2);
const outIdx = args.indexOf("output");
if (outIdx === -1) process.exit(0);
const key = args[args.length - 1];
if (!Object.prototype.hasOwnProperty.call(outputs, key) || outputs[key] === null) {
  process.stderr.write(\`Error: Output "\${key}" not found\\n\`);
  process.exit(1);
}
process.stdout.write(String(outputs[key]));
`,
		"utf8",
	);
	chmodSync(mockTfBin, 0o755);

	const wranglerLog = path.join(root, "wrangler-calls.jsonl");
	const bootstrapCopyPath = path.join(root, "captured-bootstrap.toml");
	const nowriteCopyPath = path.join(root, "captured-nowrite.toml");
	const mockWranglerBin = path.join(binDir, "mock-wrangler");
	writeFileSync(
		mockWranglerBin,
		`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const cwd = process.cwd();
let stdinData = "";
if (!process.stdin.isTTY) {
  try { stdinData = fs.readFileSync(0, "utf8"); } catch {}
}
let configKind = "full";
let configContent;
const cIdx = args.indexOf("-c");
if (cIdx !== -1 && args[cIdx + 1] && fs.existsSync(args[cIdx + 1])) {
  const cfgPath = args[cIdx + 1];
  configContent = fs.readFileSync(cfgPath, "utf8");
  if (cfgPath.includes(".wrangler.bootstrap.")) {
    configKind = "bootstrap";
    fs.copyFileSync(cfgPath, ${JSON.stringify(bootstrapCopyPath)});
  } else if (cfgPath.includes(".wrangler.nowrite.")) {
    configKind = "nowrite";
    fs.copyFileSync(cfgPath, ${JSON.stringify(nowriteCopyPath)});
  }
} else if (args[0] === "deploy" && fs.existsSync(path.join(cwd, "wrangler.toml"))) {
  configContent = fs.readFileSync(path.join(cwd, "wrangler.toml"), "utf8");
}
const entry = {
  worker: path.basename(cwd),
  cwd,
  args,
  hasStdin: stdinData.length > 0,
  configKind,
  configContent,
};
fs.appendFileSync(${JSON.stringify(wranglerLog)}, JSON.stringify(entry) + "\\n");
process.exit(0);
`,
		"utf8",
	);
	chmodSync(mockWranglerBin, 0o755);

	// Minimal worker-build shim in binDir so deploy-edge.sh PATH check passes offline.
	const mockWorkerBuild = path.join(binDir, "worker-build");
	writeFileSync(mockWorkerBuild, "#!/usr/bin/env bash\nexit 0\n", "utf8");
	chmodSync(mockWorkerBuild, 0o755);

	return {
		root,
		tfDir: fixtureTfDir,
		edgeDir,
		tailDir,
		convDir,
		webDistDir,
		stateDir,
		binDir,
		mockTfBin,
		mockWranglerBin,
		wranglerLog,
		bootstrapCopyPath,
		nowriteCopyPath,
	};
}

function readWranglerCalls(logFile: string): WranglerCallRecord[] {
	if (!existsSync(logFile)) return [];
	return readFileSync(logFile, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as WranglerCallRecord);
}

function handleMockR2Request(
	req: http.IncomingMessage,
	res: http.ServerResponse,
	body: string,
	store: Map<string, string>,
	opts: {
		accountId?: string;
		bucket?: string;
		failMode?: (method: string, key: string) => { status: number; body: unknown } | null;
		requests?: Array<{ method: string; key: string }>;
	} = {},
): boolean {
	const accountId = opts.accountId ?? "0123456789abcdef0123456789abcdef";
	const bucket = opts.bucket ?? "pika-objects";
	const prefix = `/accounts/${accountId}/r2/buckets/${bucket}/objects/`;
	const url = req.url ?? "";
	if (!url.startsWith(prefix)) return false;

	const key = url.slice(prefix.length);
	const method = (req.method ?? "GET").toUpperCase();
	opts.requests?.push({ method, key });

	const injected = opts.failMode?.(method, key) ?? null;
	if (injected) {
		res.writeHead(injected.status, { "content-type": "application/json" });
		res.end(typeof injected.body === "string" ? injected.body : JSON.stringify(injected.body));
		return true;
	}

	if (method === "GET") {
		if (!store.has(key)) {
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ success: false, errors: [{ code: 10007, message: "The specified key does not exist." }] }));
			return true;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(store.get(key));
		return true;
	}

	if (method === "PUT") {
		store.set(key, body);
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ success: true, result: { key, size: Buffer.byteLength(body, "utf8") } }));
		return true;
	}

	if (method === "DELETE") {
		if (!store.has(key)) {
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ success: false, errors: [{ code: 10007, message: "The specified key does not exist." }] }));
			return true;
		}
		store.delete(key);
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ success: true }));
		return true;
	}

	res.writeHead(405).end();
	return true;
}

describe("RFC-010 Terraform configuration & Wrangler templates", () => {
	it("declares all RFC-010 Terraform variables, dedicated PIKA_CLOUD_JOBS queues, and outputs", () => {
		const variablesTf = readFileSync(path.join(tfDir, "variables.tf"), "utf8");
		const mainTf = readFileSync(path.join(tfDir, "main.tf"), "utf8");
		const outputsTf = readFileSync(path.join(tfDir, "outputs.tf"), "utf8");

		for (const expectedVar of [
			'variable "enable_cloud_conv"',
			'variable "conv_worker_name"',
			'variable "conv_compatibility_date"',
			'variable "conv_max_db_bytes"',
			'variable "cloud_queue_name"',
			'variable "cloud_dlq_name"',
			'variable "pika_cloud_conv_enabled"',
			'variable "pika_cloud_conv_accept_new"',
			'variable "pika_cloud_conv_pause_exec"',
			'variable "pika_cloud_conv_drain_mode"',
			'variable "pika_cloud_conv_insecure"',
		]) {
			expect(variablesTf).toContain(expectedVar);
		}

		expect(variablesTf).toMatch(/variable "enable_cloud_conv"[\s\S]*?default\s*=\s*false/);
		expect(variablesTf).toMatch(/variable "conv_worker_name"[\s\S]*?default\s*=\s*"pika-conv"/);
		expect(variablesTf).toMatch(/variable "conv_compatibility_date"[\s\S]*?default\s*=\s*"2026-10-01"/);
		expect(variablesTf).toMatch(/variable "conv_max_db_bytes"[\s\S]*?default\s*=\s*805306368/);
		expect(variablesTf).toMatch(/variable "cloud_queue_name"[\s\S]*?default\s*=\s*"pika-cloud-jobs"/);
		expect(variablesTf).toMatch(/variable "cloud_dlq_name"[\s\S]*?default\s*=\s*"pika-cloud-jobs-dlq"/);

		for (const flagVar of [
			"pika_cloud_conv_enabled",
			"pika_cloud_conv_accept_new",
			"pika_cloud_conv_pause_exec",
			"pika_cloud_conv_drain_mode",
			"pika_cloud_conv_insecure",
		]) {
			const re = new RegExp(`variable "${flagVar}"[\\s\\S]*?type\\s*=\\s*bool[\\s\\S]*?default\\s*=\\s*false`);
			expect(variablesTf).toMatch(re);
		}

		expect(mainTf).toContain('resource "cloudflare_queue" "cloud_jobs"');
		expect(mainTf).toContain('resource "cloudflare_queue" "cloud_jobs_dlq"');
		expect(mainTf).toMatch(/resource "cloudflare_queue" "cloud_jobs"[\s\S]*?count\s*=\s*var\.enable_cloud_conv \? 1 : 0/);
		expect(mainTf).toMatch(/resource "cloudflare_queue" "cloud_jobs_dlq"[\s\S]*?count\s*=\s*var\.enable_cloud_conv \? 1 : 0/);

		for (const expectedOutput of [
			'output "conv_wrangler_toml"',
			'output "enable_cloud_conv"',
			'output "conv_worker_name"',
			'output "cloud_queue_id"',
			'output "cloud_queue_name"',
			'output "cloud_dlq_id"',
			'output "cloud_dlq_name"',
		]) {
			expect(outputsTf).toContain(expectedOutput);
		}

		// Basic HCL brace balance check across all .tf files.
		for (const file of ["variables.tf", "main.tf", "outputs.tf", "versions.tf"]) {
			const content = readFileSync(path.join(tfDir, file), "utf8");
			let depth = 0;
			for (const ch of content) {
				if (ch === "{") depth++;
				if (ch === "}") depth--;
				expect(depth).toBeGreaterThanOrEqual(0);
			}
			expect(depth).toBe(0);
		}

		// If terraform is installed on the host, enforce terraform fmt -check cleanly.
		const tfCheck = spawnSync("terraform", ["fmt", "-check", "-recursive", tfDir], { encoding: "utf8" });
		if (tfCheck.error == null) {
			expect(tfCheck.status, tfCheck.stdout + tfCheck.stderr).toBe(0);
		}
	});

	it("renders conv-wrangler.toml.tftpl matching RFC-010 §4.2.1 verbatim", () => {
		const tpl = readFileSync(path.join(tfDir, "templates", "conv-wrangler.toml.tftpl"), "utf8");
		const rendered = renderTerraformTemplate(tpl, defaultConvTemplateVars());

		expect(rendered).toContain('name = "pika-conv"');
		expect(rendered).toContain('main = "src/index.ts"');
		expect(rendered).toContain('compatibility_date = "2026-10-01"');
		expect(rendered).toContain('"nodejs_compat"');
		expect(rendered).toContain('"global_fetch_strictly_public"');
		expect(rendered).toContain('"fetch_redirect_error"');
		expect(rendered).toContain('"enable_request_signal"');
		expect(rendered).toContain("workers_dev = false");
		expect(rendered).toContain("preview_urls = false");
		expect(rendered).not.toContain("tail_consumers");
		expect(rendered).toContain("[observability]\nenabled = true\nhead_sampling_rate = 1");
		expect(rendered).toContain("[observability.traces]\nenabled = true\nhead_sampling_rate = 1");
		expect(rendered).toContain('[[durable_objects.bindings]]\nname = "CONVERSATION_DO"\nclass_name = "ConversationDO"');
		expect(rendered).toContain('[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["ConversationDO"]');
		expect(rendered).toContain('[[services]]\nbinding = "PIKA_EDGE"\nservice = "pika"');
		expect(rendered).toContain("[limits]\ncpu_ms = 300000");
		expect(rendered).toContain('PIKA_BASE_PATH = "/"');
		expect(rendered).toContain("PIKA_CONV_MAX_DB_BYTES = 805306368");

		const withTail = renderTerraformTemplate(tpl, defaultConvTemplateVars({ enable_tail_worker: true }));
		expect(withTail).toContain('tail_consumers = [{ service = "pika-tail" }]');
	});

	it("keeps wrangler.toml.tftpl clean when enable_cloud_conv=false and wires bindings when true", () => {
		const tpl = readFileSync(path.join(tfDir, "templates", "wrangler.toml.tftpl"), "utf8");

		const disabled = renderTerraformTemplate(tpl, defaultEdgeTemplateVars({ enable_cloud_conv: false }));
		expect(disabled).toContain('compatibility_date = "2025-09-06"');
		expect(disabled).toContain('compatibility_flags = ["enable_request_signal"]');
		expect(disabled).not.toContain("PIKA_CLOUD_JOBS");
		expect(disabled).not.toContain("PIKA_CONV");
		expect(disabled).not.toContain("[triggers]");
		expect(disabled).not.toContain("\n\n\n");
		expect(disabled).toContain('PIKA_CLOUD_CONV_ENABLED = "false"');
		expect(disabled).toContain('PIKA_CLOUD_CONV_ACCEPT_NEW = "false"');
		expect(disabled).toContain('PIKA_CLOUD_CONV_PAUSE_EXEC = "false"');
		expect(disabled).toContain('PIKA_CLOUD_CONV_DRAIN_MODE = "false"');
		expect(disabled).toContain('PIKA_CLOUD_CONV_INSECURE = "false"');

		const enabled = renderTerraformTemplate(
			tpl,
			defaultEdgeTemplateVars({
				enable_cloud_conv: true,
				cloud_queue_name: "pika-cloud-jobs",
				cloud_dlq_name: "pika-cloud-jobs-dlq",
				pika_cloud_conv_enabled: true,
				pika_cloud_conv_drain_mode: true,
			}),
		);
		expect(enabled).toContain('[[queues.producers]]\nbinding = "PIKA_CLOUD_JOBS"\nqueue = "pika-cloud-jobs"');
		expect(enabled).toContain(
			'[[queues.consumers]]\nqueue = "pika-cloud-jobs"\nmax_batch_size = 1\nmax_retries = 3\ndead_letter_queue = "pika-cloud-jobs-dlq"',
		);
		expect(enabled).toContain('[[services]]\nbinding = "PIKA_CONV"\nservice = "pika-conv"');
		expect(enabled).toContain('[triggers]\ncrons = ["*/15 * * * *"]');
		expect(enabled).toContain('PIKA_CLOUD_CONV_ENABLED = "true"');
		expect(enabled).toContain('PIKA_CLOUD_CONV_ACCEPT_NEW = "false"');
		expect(enabled).toContain('PIKA_CLOUD_CONV_DRAIN_MODE = "true"');
		expect(enabled).not.toContain("\n\n\n");
	});
});

describe("Shell script syntax and tf-edge.sh env mapping", () => {
	it("passes bash -n and executable checks for tf-edge.sh, deploy-edge.sh, and rotate-cloud-conv-secret.sh", () => {
		for (const script of [tfEdgeScript, deployEdgeScript, rotateScript]) {
			execFileSync("bash", ["-n", script], { stdio: "pipe" });
			expect(statSync(script).mode & 0o111).toBeGreaterThan(0);
		}
	});

	it("wires PIKA_CLOUD_CONV_ENABLED -> TF_VAR_enable_cloud_conv in scripts/tf-edge.sh without clobbering explicit overrides", () => {
		const dir = makeTempDir("pika-tf-edge-");
		const mockTf = path.join(dir, "mock-tf");
		writeFileSync(
			mockTf,
			`#!/usr/bin/env bash
printf 'TF_VAR_enable_cloud_conv=%s\\n' "\${TF_VAR_enable_cloud_conv-<unset>}"
`,
			"utf8",
		);
		chmodSync(mockTf, 0o755);

		const run = (extraEnv: Record<string, string>) =>
			execFileSync(tfEdgeScript, ["--no-op", "--tf-bin", mockTf, "--tf-dir", tfDir, "plan"], {
				env: { ...process.env, CI: "1", ...extraEnv },
				encoding: "utf8",
			}).trim();

		expect(run({ PIKA_CLOUD_CONV_ENABLED: "true" })).toBe("TF_VAR_enable_cloud_conv=true");
		expect(run({ PIKA_CLOUD_CONV_ENABLED: "false" })).toBe("TF_VAR_enable_cloud_conv=false");
		expect(run({ PIKA_CLOUD_CONV_ENABLED: "true", TF_VAR_enable_cloud_conv: "false" })).toBe("TF_VAR_enable_cloud_conv=false");
	});
});

describe("scripts/deploy-edge.sh Cloudflare REST API probe, DAG, rollback, and safety guards", { timeout: 30_000 }, () => {
	const edgeTpl = readFileSync(path.join(tfDir, "templates", "wrangler.toml.tftpl"), "utf8");
	const convTpl = readFileSync(path.join(tfDir, "templates", "conv-wrangler.toml.tftpl"), "utf8");
	const tailTpl = readFileSync(path.join(tfDir, "templates", "tail-wrangler.toml.tftpl"), "utf8");

	function renderedOutputs(overrides: Record<string, string | number | boolean | null> = {}): Record<string, string | null> {
		const enableCloud = Boolean(overrides.enable_cloud_conv ?? true);
		const enableTail = Boolean(overrides.enable_tail_worker ?? false);
		return {
			wrangler_toml: renderTerraformTemplate(
				edgeTpl,
				defaultEdgeTemplateVars({
					enable_cloud_conv: enableCloud,
					enable_tail_worker: enableTail,
					cloud_queue_name: enableCloud ? "pika-cloud-jobs" : null,
					cloud_dlq_name: enableCloud ? "pika-cloud-jobs-dlq" : null,
					...overrides,
				}),
			),
			conv_wrangler_toml: enableCloud ? renderTerraformTemplate(convTpl, defaultConvTemplateVars({ enable_tail_worker: enableTail })) : "",
			tail_wrangler_toml: enableTail
				? renderTerraformTemplate(tailTpl, {
						tail_worker_name: "pika-tail",
						worker_name: "pika",
						compatibility_date: "2025-09-06",
						pika_single_user: "default",
					})
				: "",
			enable_tail_worker: enableTail ? "true" : "false",
			enable_cloud_conv: enableCloud ? "true" : "false",
			worker_name: "pika",
			conv_worker_name: "pika-conv",
			cloud_queue_name: enableCloud ? "pika-cloud-jobs" : null,
			cloud_dlq_name: enableCloud ? "pika-cloud-jobs-dlq" : null,
			custom_domain_hostname: null,
			workers_dev: "true",
		};
	}

	function runDeploy(fixture: DeployFixture, extraArgs: string[], extraEnv: Record<string, string>) {
		return spawnAsync(
			deployEdgeScript,
			[
				"--no-op",
				"--skip-web-build",
				"--tf-bin",
				fixture.mockTfBin,
				"--tf-dir",
				fixture.tfDir,
				"--edge-dir",
				fixture.edgeDir,
				"--tail-dir",
				fixture.tailDir,
				"--conv-dir",
				fixture.convDir,
				"--web-dist-dir",
				fixture.webDistDir,
				...extraArgs,
			],
			{
				env: {
					...process.env,
					CI: "1",
					PATH: `${fixture.binDir}:${process.env.PATH ?? ""}`,
					WRANGLER_BIN: fixture.mockWranglerBin,
					PIKA_CLOUD_CONV_STATE_DIR: fixture.stateDir,
					CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
					CLOUDFLARE_API_TOKEN: "cf-test-token",
					PIKA_VERIFY_ATTEMPTS: "2",
					PIKA_VERIFY_INTERVAL_SEC: "0",
					...extraEnv,
				},
			},
		);
	}

	it.each([10007, 10090])(
		"triggers no-write E0 bootstrap -> pika-tail -> pika-conv -> Step A no-write edge -> verify -> Step C ACCEPT_NEW=true edge on Cloudflare REST API 404 code %i",
		async (cfErrorCode) => {
			const primarySecret = "super-secret-primary-key-0123456789";
			const fp = sha256Fp(primarySecret);
			const probeRequests: string[] = [];

			const { baseUrl } = await startMockServer((req, res) => {
				const url = req.url ?? "";
				if (url === "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika") {
					probeRequests.push(url);
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ success: false, errors: [{ code: cfErrorCode, message: "script not found" }] }));
					return;
				}
				if (url === "/api/health") {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ ok: true, version: "0.4.1", features: ["nodes", "cloud_conversations"] }));
					return;
				}
				if (url === "/__internal/cloud-conv/auth-status") {
					const proto = req.headers["x-pika-cloud-conv-proto"];
					const keyId = String(req.headers["x-pika-cloud-conv-key-id"] ?? "");
					const ts = String(req.headers["x-pika-cloud-conv-timestamp"] ?? "");
					const tok = String(req.headers["x-pika-cloud-conv-token"] ?? "");
					const expected = computeAuthStatusHmac(primarySecret, keyId, ts);
					if (proto !== "1" || tok !== expected) {
						res.writeHead(401, { "content-type": "application/json" });
						res.end(JSON.stringify({ error: "unauthorized" }));
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							edge: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: 1, stage1Capable: true, pikaDoSchemaVersion: 1 },
							conv: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: 1 },
						}),
					);
					return;
				}
				res.writeHead(404).end();
			});

			const fixture = createDeployFixture(
				renderedOutputs({
					enable_cloud_conv: true,
					enable_tail_worker: true,
					pika_cloud_conv_enabled: true,
					pika_cloud_conv_accept_new: true,
				}),
			);
			const res = await runDeploy(fixture, ["--verify-url", baseUrl], {
				CLOUDFLARE_API_BASE_URL: baseUrl,
				PIKA_CLOUD_CONV_SECRET: primarySecret,
			});

			expect(res.status, res.stdout + res.stderr).toBe(0);
			expect(probeRequests).toEqual(["/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika"]);

			const calls = readWranglerCalls(fixture.wranglerLog);
			expect(calls.map((c) => `${c.worker}:${c.args[0]}:${c.configKind}`)).toEqual([
				"pika-edge:deploy:bootstrap",
				"pika-tail:deploy:full",
				"pika-conv:deploy:full",
				"pika-edge:deploy:nowrite",
				"pika-edge:deploy:full",
			]);

			// Verify E0 bootstrap TOML stripped tail_consumers and PIKA_CONV, and forced all 5 PIKA_CLOUD_CONV_* to "false".
			const bootstrapToml = readFileSync(fixture.bootstrapCopyPath, "utf8");
			expect(bootstrapToml).not.toContain("tail_consumers");
			expect(bootstrapToml).not.toContain('binding = "PIKA_CONV"');
			expect(bootstrapToml).toContain('PIKA_CLOUD_CONV_ENABLED = "false"');
			expect(bootstrapToml).toContain('PIKA_CLOUD_CONV_ACCEPT_NEW = "false"');
			expect(bootstrapToml).toContain('PIKA_CLOUD_CONV_PAUSE_EXEC = "false"');
			expect(bootstrapToml).toContain('PIKA_CLOUD_CONV_DRAIN_MODE = "false"');
			expect(bootstrapToml).toContain('PIKA_CLOUD_CONV_INSECURE = "false"');

			// Verify Step A no-write TOML kept PIKA_CONV & tail_consumers while forcing PIKA_CLOUD_CONV_ACCEPT_NEW = "false".
			const nowriteToml = readFileSync(fixture.nowriteCopyPath, "utf8");
			expect(nowriteToml).toContain('binding = "PIKA_CONV"');
			expect(nowriteToml).toContain('PIKA_CLOUD_CONV_ENABLED = "true"');
			expect(nowriteToml).toContain('PIKA_CLOUD_CONV_ACCEPT_NEW = "false"');
			expect(nowriteToml).not.toContain('PIKA_CLOUD_CONV_ACCEPT_NEW = "true"');
		},
	);

	it("skips E0 bootstrap when Cloudflare REST API returns HTTP 200 and deploys conv -> edge", async () => {
		const { baseUrl } = await startMockServer((req, res) => {
			if (req.url === "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika") {
				res.writeHead(200, { "content-type": "application/javascript" });
				res.end("// existing worker script\n");
				return;
			}
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.4.1" }));
				return;
			}
			res.writeHead(404).end();
		});

		const fixture = createDeployFixture(renderedOutputs({ enable_cloud_conv: true }));
		const res = await runDeploy(fixture, ["--verify-url", baseUrl], { CLOUDFLARE_API_BASE_URL: baseUrl });
		expect(res.status, res.stdout + res.stderr).toBe(0);

		const calls = readWranglerCalls(fixture.wranglerLog);
		expect(calls.map((c) => `${c.worker}:${c.args.join(" ")}`)).toEqual(["pika-conv:deploy", "pika-edge:deploy"]);
	});

	it.each([
		{ label: "HTTP 401 auth error", status: 401, body: { success: false, errors: [{ code: 10000, message: "auth error" }] } },
		{ label: "HTTP 500 server error", status: 500, body: { success: false, errors: [{ code: 10001, message: "internal" }] } },
		{ label: "HTTP 404 unexpected code 7003", status: 404, body: { success: false, errors: [{ code: 7003, message: "bad route" }] } },
	])("aborts immediately without deploying on Cloudflare REST API $label", async ({ status, body }) => {
		const { baseUrl } = await startMockServer((req, res) => {
			if (req.url?.includes("/workers/scripts/")) {
				res.writeHead(status, { "content-type": "application/json" });
				res.end(JSON.stringify(body));
				return;
			}
			res.writeHead(404).end();
		});

		const fixture = createDeployFixture(renderedOutputs({ enable_cloud_conv: true }));
		const res = await runDeploy(fixture, ["--skip-verify"], { CLOUDFLARE_API_BASE_URL: baseUrl });
		expect(res.status).not.toBe(0);
		expect(res.stderr).toContain("Cloudflare Workers REST API probe failed");
		expect(readWranglerCalls(fixture.wranglerLog)).toEqual([]);
	});

	it("aborts immediately on network failure during Cloudflare REST API probe", async () => {
		const fixture = createDeployFixture(renderedOutputs({ enable_cloud_conv: true }));
		// Port 1 on loopback refuses connections immediately without hitting external networks.
		const res = await runDeploy(fixture, ["--skip-verify"], { CLOUDFLARE_API_BASE_URL: "http://127.0.0.1:1" });
		expect(res.status).not.toBe(0);
		expect(res.stderr).toContain("network failure");
		expect(readWranglerCalls(fixture.wranglerLog)).toEqual([]);
	});

	it("refuses deployment if an active secret rotation lock exists", async () => {
		const fixture = createDeployFixture(renderedOutputs({ enable_cloud_conv: true }));
		writeFileSync(path.join(fixture.stateDir, "rotation.lock"), JSON.stringify({ phase: "phase3a", pid: 99999 }), "utf8");

		const res = await runDeploy(fixture, ["--skip-verify"], {});
		expect(res.status).not.toBe(0);
		expect(res.stderr).toContain("active cloud-conv secret rotation lock");
		expect(readWranglerCalls(fixture.wranglerLog)).toEqual([]);
	});

	it("fails loudly if Terraform outputs are missing when enable_cloud_conv=true or PIKA_CLOUD_CONV_ENABLED=true", async () => {
		const missingConvToml = createDeployFixture({
			...renderedOutputs({ enable_cloud_conv: true }),
			conv_wrangler_toml: null,
		});
		const res1 = await runDeploy(missingConvToml, ["--skip-verify"], {});
		expect(res1.status).not.toBe(0);
		expect(res1.stderr).toContain("conv_wrangler_toml");

		const missingStateFlag = createDeployFixture({
			...renderedOutputs({ enable_cloud_conv: false }),
			enable_cloud_conv: null,
		});
		const res2 = await runDeploy(missingStateFlag, ["--skip-verify"], { PIKA_CLOUD_CONV_ENABLED: "true" });
		expect(res2.status).not.toBe(0);
		expect(res2.stderr).toContain("enable_cloud_conv");
	});

	it("fails loudly when Edge-aggregated auth-status reports mismatched fingerprints across {edge, conv}", async () => {
		const primarySecret = "edge-secret-for-mismatch-test-1234";
		const { baseUrl } = await startMockServer((req, res) => {
			if (req.url?.includes("/workers/scripts/")) {
				res.writeHead(200).end("// ok\n");
				return;
			}
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.4.1" }));
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: { primaryFp: sha256Fp(primarySecret), nextFp: null, sendKey: "primary" },
						conv: { primaryFp: "deadbeefcafe", nextFp: null, sendKey: "primary" },
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});

		const fixture = createDeployFixture(renderedOutputs({ enable_cloud_conv: true }));
		const res = await runDeploy(fixture, ["--verify-url", baseUrl], {
			CLOUDFLARE_API_BASE_URL: baseUrl,
			PIKA_CLOUD_CONV_SECRET: primarySecret,
		});
		expect(res.status).not.toBe(0);
		expect(res.stderr).toContain("primaryFp mismatch");
	});

	it("supports --edge-only rollback mode leaving workers/pika-conv completely untouched", async () => {
		const fixture = createDeployFixture(renderedOutputs({ enable_cloud_conv: true, enable_tail_worker: true }));
		const convSentinel = '# untouched conv wrangler.toml\nname = "pika-conv"\n';
		writeFileSync(path.join(fixture.convDir, "wrangler.toml"), convSentinel, "utf8");

		const res = await runDeploy(fixture, ["--edge-only", "--skip-verify"], {});
		expect(res.status, res.stdout + res.stderr).toBe(0);

		const calls = readWranglerCalls(fixture.wranglerLog);
		expect(calls.map((c) => `${c.worker}:${c.args.join(" ")}`)).toEqual(["pika-edge:deploy"]);
		expect(readFileSync(path.join(fixture.convDir, "wrangler.toml"), "utf8")).toBe(convSentinel);
		expect(readFileSync(path.join(fixture.edgeDir, "wrangler.toml"), "utf8")).toContain('name = "pika"');
	});

	it("blocks @earendil-works/pi-durable downgrade unless --allow-conv-downgrade is explicitly passed", async () => {
		const { baseUrl } = await startMockServer((req, res) => {
			if (req.url?.includes("/workers/scripts/")) {
				res.writeHead(200).end("// ok\n");
				return;
			}
			res.writeHead(404).end();
		});

		const fixture = createDeployFixture(renderedOutputs({ enable_cloud_conv: true }), { piDurableVersion: "1.10.0" });
		const blocked = await runDeploy(fixture, ["--skip-verify"], {
			CLOUDFLARE_API_BASE_URL: baseUrl,
			PIKA_CONV_LIVE_PI_DURABLE_VERSION: "1.11.0",
		});
		expect(blocked.status).not.toBe(0);
		expect(blocked.stderr).toContain("refusing @earendil-works/pi-durable downgrade");
		expect(readWranglerCalls(fixture.wranglerLog)).toEqual([]);

		const allowed = await runDeploy(fixture, ["--allow-conv-downgrade", "--skip-verify"], {
			CLOUDFLARE_API_BASE_URL: baseUrl,
			PIKA_CONV_LIVE_PI_DURABLE_VERSION: "1.11.0",
		});
		expect(allowed.status, allowed.stdout + allowed.stderr).toBe(0);
		expect(allowed.stderr).toContain("WARNING: --allow-conv-downgrade enabled");
		expect(readWranglerCalls(fixture.wranglerLog).map((c) => c.worker)).toEqual(["pika-conv", "pika-edge"]);
	});

	it("P0-05: refuses ACCEPT_NEW=true without a resolvable live verification URL, with --skip-verify, or without auth secret", async () => {
		const primarySecret = "p005-url-required-secret-123456";
		const outputsNoUrl = {
			...renderedOutputs({
				enable_cloud_conv: true,
				pika_cloud_conv_enabled: true,
				pika_cloud_conv_accept_new: true,
			}),
			custom_domain_hostname: null,
			workers_dev: "false",
		};

		// 1. No resolvable live verification URL
		const f1 = createDeployFixture(outputsNoUrl);
		const r1 = await runDeploy(f1, [], {
			PIKA_CLOUD_CONV_SECRET: primarySecret,
			PIKA_EDGE_URL: "",
			PIKA_CUSTOM_DOMAIN: "",
		});
		expect(r1.status).not.toBe(0);
		expect(r1.stderr).toContain("without a resolvable live verification URL");
		expect(readWranglerCalls(f1.wranglerLog)).toEqual([]);

		// 2. --skip-verify refused when ACCEPT_NEW=true
		const f2 = createDeployFixture(outputsNoUrl);
		const r2 = await runDeploy(f2, ["--verify-url", "http://127.0.0.1:1", "--skip-verify"], {
			PIKA_CLOUD_CONV_SECRET: primarySecret,
		});
		expect(r2.status).not.toBe(0);
		expect(r2.stderr).toContain("refusing --skip-verify when PIKA_CLOUD_CONV_ACCEPT_NEW=true");
		expect(readWranglerCalls(f2.wranglerLog)).toEqual([]);

		// 3. Missing PIKA_CLOUD_CONV_SECRET / _NEXT refused when ACCEPT_NEW=true
		const f3 = createDeployFixture(outputsNoUrl);
		const r3 = await runDeploy(f3, ["--verify-url", "http://127.0.0.1:1"], {
			PIKA_CLOUD_CONV_SECRET: "",
			PIKA_CLOUD_CONV_SECRET_NEXT: "",
		});
		expect(r3.status).not.toBe(0);
		expect(r3.stderr).toContain("without PIKA_CLOUD_CONV_SECRET");
		expect(readWranglerCalls(f3.wranglerLog)).toEqual([]);
	});

	it.each([
		{ label: "edge.stage1Capable === false", edgeExtra: { stage1Capable: false }, expectedErr: "edge.stage1Capable is false" },
		{ label: "edge.stage1Capable omitted", edgeExtra: {}, expectedErr: "edge.stage1Capable is undefined" },
	])(
		"P0-05: refuses enabling ACCEPT_NEW=true when $label (leaves no-write edge live and NEVER runs final ACCEPT_NEW=true deploy)",
		async ({ edgeExtra, expectedErr }) => {
			const primarySecret = "p005-stage1-gate-secret-123456";
			const fp = sha256Fp(primarySecret);

			const { baseUrl } = await startMockServer((req, res) => {
				if (req.url === "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika") {
					res.writeHead(200).end("// existing v0.4.1 worker\n");
					return;
				}
				if (req.url === "/api/health") {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ ok: true, version: "0.4.1" }));
					return;
				}
				if (req.url === "/__internal/cloud-conv/auth-status") {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							edge: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: 1, ...edgeExtra },
							conv: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: 1 },
						}),
					);
					return;
				}
				res.writeHead(404).end();
			});

			const fixture = createDeployFixture(
				renderedOutputs({
					enable_cloud_conv: true,
					pika_cloud_conv_enabled: true,
					pika_cloud_conv_accept_new: true,
				}),
			);
			const res = await runDeploy(fixture, ["--verify-url", baseUrl], {
				CLOUDFLARE_API_BASE_URL: baseUrl,
				PIKA_CLOUD_CONV_SECRET: primarySecret,
			});

			expect(res.status).not.toBe(0);
			expect(res.stderr).toContain(expectedErr);

			const calls = readWranglerCalls(fixture.wranglerLog);
			// Step A deployed conv + no-write edge; Step C final ACCEPT_NEW=true deploy MUST NEVER execute!
			expect(calls.map((c) => `${c.worker}:${c.args[0]}:${c.configKind}`)).toEqual(["pika-conv:deploy:full", "pika-edge:deploy:nowrite"]);
			expect(calls.filter((c) => c.worker === "pika-edge" && c.configKind === "full")).toEqual([]);
			const nowriteToml = readFileSync(fixture.nowriteCopyPath, "utf8");
			expect(nowriteToml).toContain('PIKA_CLOUD_CONV_ACCEPT_NEW = "false"');
		},
	);

	it("P0-05: refuses enabling ACCEPT_NEW=true when Step B auth-status fingerprints mismatch (NEVER runs final ACCEPT_NEW=true deploy)", async () => {
		const primarySecret = "p005-mismatch-secret-12345678";
		const fp = sha256Fp(primarySecret);

		const { baseUrl } = await startMockServer((req, res) => {
			if (req.url === "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika") {
				res.writeHead(200).end("// existing edge\n");
				return;
			}
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.4.1" }));
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: 1, stage1Capable: true },
						conv: { primaryFp: "0000deadbeef", nextFp: null, sendKey: "primary", proto: 1 },
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});

		const fixture = createDeployFixture(
			renderedOutputs({
				enable_cloud_conv: true,
				pika_cloud_conv_enabled: true,
				pika_cloud_conv_accept_new: true,
			}),
		);
		const res = await runDeploy(fixture, ["--verify-url", baseUrl], {
			CLOUDFLARE_API_BASE_URL: baseUrl,
			PIKA_CLOUD_CONV_SECRET: primarySecret,
		});

		expect(res.status).not.toBe(0);
		expect(res.stderr).toContain("primaryFp mismatch");

		const calls = readWranglerCalls(fixture.wranglerLog);
		expect(calls.map((c) => `${c.worker}:${c.args[0]}:${c.configKind}`)).toEqual(["pika-conv:deploy:full", "pika-edge:deploy:nowrite"]);
		expect(calls.filter((c) => c.worker === "pika-edge" && c.configKind === "full")).toEqual([]);
	});

	it("P0-05: executes full two-phase no-write -> sync secrets -> verify -> ACCEPT_NEW=true when upgrading over v0.4.1", async () => {
		const primarySecret = "p005-twophase-upgrade-secret-999";
		const fp = sha256Fp(primarySecret);
		const fixture = createDeployFixture(
			renderedOutputs({
				enable_cloud_conv: true,
				pika_cloud_conv_enabled: true,
				pika_cloud_conv_accept_new: true,
			}),
		);

		const { baseUrl } = await startMockServer((req, res) => {
			const calls = readWranglerCalls(fixture.wranglerLog);
			const nowriteDeployed = calls.some((c) => c.worker === "pika-edge" && c.args[0] === "deploy" && c.configKind === "nowrite");
			const convSecretSynced = calls.some(
				(c) => c.worker === "pika-conv" && c.args[0] === "secret" && c.args[2] === "PIKA_CLOUD_CONV_SECRET",
			);
			const fullEdgeDeployed = calls.some((c) => c.worker === "pika-edge" && c.args[0] === "deploy" && c.configKind === "full");

			if (req.url === "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika") {
				res.writeHead(200).end("// existing v0.4.1 worker\n");
				return;
			}
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						ok: true,
						version: "0.4.1",
						features: fullEdgeDeployed ? ["nodes", "cloud_conversations"] : ["nodes"],
					}),
				);
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				// Before Step A no-write deploy, v0.4.1 lacks /__internal/cloud-conv/auth-status -> 404.
				if (!nowriteDeployed) {
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "not_found" }));
					return;
				}
				// Secrets must be synced BEFORE Step B auth-status succeeds!
				if (!convSecretSynced) {
					res.writeHead(401, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "unauthorized" }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: 1, stage1Capable: true, pikaDoSchemaVersion: 1 },
						conv: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: 1 },
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});

		const res = await runDeploy(fixture, ["--verify-url", baseUrl, "--sync-cloud-conv-secret"], {
			CLOUDFLARE_API_BASE_URL: baseUrl,
			PIKA_CLOUD_CONV_SECRET: primarySecret,
		});

		expect(res.status, res.stdout + res.stderr).toBe(0);
		expect(res.stdout).toContain("[P0-05 Step A]");
		expect(res.stdout).toContain("[P0-05 Step B]");
		expect(res.stdout).toContain("[P0-05 Step C]");

		const calls = readWranglerCalls(fixture.wranglerLog);
		expect(calls.map((c) => `${c.worker}:${c.args[0]}:${c.args[0] === "secret" ? c.args[2] : c.configKind}`)).toEqual([
			"pika-conv:deploy:full",
			"pika-edge:deploy:nowrite",
			"pika-edge:secret:PIKA_CLOUD_CONV_SECRET",
			"pika-edge:secret:PIKA_CLOUD_CONV_SEND_KEY",
			"pika-conv:secret:PIKA_CLOUD_CONV_SECRET",
			"pika-conv:secret:PIKA_CLOUD_CONV_SEND_KEY",
			"pika-edge:deploy:full",
		]);

		const nowriteCall = calls.find((c) => c.worker === "pika-edge" && c.args[0] === "deploy" && c.configKind === "nowrite");
		const finalEdgeCall = calls.find((c) => c.worker === "pika-edge" && c.args[0] === "deploy" && c.configKind === "full");
		expect(nowriteCall?.configContent).toContain('PIKA_CLOUD_CONV_ACCEPT_NEW = "false"');
		expect(finalEdgeCall?.configContent).toContain('PIKA_CLOUD_CONV_ACCEPT_NEW = "true"');
	});

	it("P0-05: uses single-phase deploy when live pre-deploy probe already verifies edge.stage1Capable === true and matching fingerprints", async () => {
		const primarySecret = "p005-already-stage1-secret-8888";
		const fp = sha256Fp(primarySecret);

		const { baseUrl } = await startMockServer((req, res) => {
			if (req.url === "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika") {
				res.writeHead(200).end("// existing stage1-capable worker\n");
				return;
			}
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.4.1", features: ["nodes", "cloud_conversations"] }));
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: 1, stage1Capable: true, pikaDoSchemaVersion: 1 },
						conv: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: 1 },
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});

		const fixture = createDeployFixture(
			renderedOutputs({
				enable_cloud_conv: true,
				pika_cloud_conv_enabled: true,
				pika_cloud_conv_accept_new: true,
			}),
		);
		const res = await runDeploy(fixture, ["--verify-url", baseUrl], {
			CLOUDFLARE_API_BASE_URL: baseUrl,
			PIKA_CLOUD_CONV_SECRET: primarySecret,
		});

		expect(res.status, res.stdout + res.stderr).toBe(0);
		expect(res.stdout).toContain("live pre-write Stage 1 & auth-status probe passed");
		const calls = readWranglerCalls(fixture.wranglerLog);
		expect(calls.map((c) => `${c.worker}:${c.args[0]}:${c.configKind}`)).toEqual(["pika-conv:deploy:full", "pika-edge:deploy:full"]);
	});

	it("P1-13: fresh CI runner with zero local files reads remote R2 pi-durable high-water mark, blocks downgrade, and advances monotonically", async () => {
		const r2Store = new Map<string, string>();
		const highwaterKey = "_pika-ops/cloud-conv/pi-durable-highwater.json";
		r2Store.set(
			highwaterKey,
			JSON.stringify({
				version: 1,
				piDurableVersion: "1.11.0",
				workerName: "pika-conv",
				updatedAt: "2026-12-22T00:00:00.000Z",
				updatedBy: "operator-mac",
			}),
		);

		const { baseUrl } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, r2Store)) return;
			if (req.url?.includes("/workers/scripts/")) {
				res.writeHead(200).end("// ok\n");
				return;
			}
			res.writeHead(404).end();
		});

		const outputsWithBucket = { ...renderedOutputs({ enable_cloud_conv: true }), r2_bucket_name: "pika-objects" };

		// 1. Fresh CI runner (empty stateDir, no PIKA_CONV_LIVE_PI_DURABLE_VERSION) trying to deploy 1.10.0 is BLOCKED!
		const blockedFixture = createDeployFixture(outputsWithBucket, { piDurableVersion: "1.10.0" });
		const blocked = await runDeploy(blockedFixture, ["--skip-verify"], {
			CLOUDFLARE_API_BASE_URL: baseUrl,
			PIKA_CONV_LIVE_PI_DURABLE_VERSION: "",
		});
		expect(blocked.status).not.toBe(0);
		expect(blocked.stderr).toContain("refusing @earendil-works/pi-durable downgrade");
		expect(blocked.stderr).toContain("remote-r2:pika-objects/_pika-ops/cloud-conv/pi-durable-highwater.json");
		expect(readWranglerCalls(blockedFixture.wranglerLog)).toEqual([]);

		// 2. Explicit --allow-conv-downgrade succeeds WITHOUT lowering the monotonic remote high-water mark!
		const overrideFixture = createDeployFixture(outputsWithBucket, { piDurableVersion: "1.10.0" });
		const overridden = await runDeploy(overrideFixture, ["--allow-conv-downgrade", "--skip-verify"], {
			CLOUDFLARE_API_BASE_URL: baseUrl,
		});
		expect(overridden.status, overridden.stdout + overridden.stderr).toBe(0);
		expect(JSON.parse(r2Store.get(highwaterKey)!).piDurableVersion).toBe("1.11.0");

		// 3. Deploying 1.12.0 advances the remote R2 high-water mark monotonically to 1.12.0!
		const upgradeFixture = createDeployFixture(outputsWithBucket, { piDurableVersion: "1.12.0" });
		const upgraded = await runDeploy(upgradeFixture, ["--skip-verify"], {
			CLOUDFLARE_API_BASE_URL: baseUrl,
		});
		expect(upgraded.status, upgraded.stdout + upgraded.stderr).toBe(0);
		expect(JSON.parse(r2Store.get(highwaterKey)!).piDurableVersion).toBe("1.12.0");
	});

	it("P1-13: fresh CI runner sees remote R2 rotation lock and refuses deploy with zero wrangler calls", async () => {
		const r2Store = new Map<string, string>();
		r2Store.set(
			"_pika-ops/cloud-conv/rotation-lock.json",
			JSON.stringify({
				version: 1,
				host: "operator-laptop",
				pid: 4242,
				phase: "phase2",
				newFp: "abcdef012345",
				updatedAt: "2026-12-22T01:00:00.000Z",
			}),
		);

		const { baseUrl } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, r2Store)) return;
			if (req.url?.includes("/workers/scripts/")) {
				res.writeHead(200).end("// ok\n");
				return;
			}
			res.writeHead(404).end();
		});

		const fixture = createDeployFixture({ ...renderedOutputs({ enable_cloud_conv: true }), r2_bucket_name: "pika-objects" });
		const res = await runDeploy(fixture, ["--skip-verify"], { CLOUDFLARE_API_BASE_URL: baseUrl });
		expect(res.status).not.toBe(0);
		expect(res.stderr).toContain("active remote cloud-conv secret rotation lock");
		expect(readWranglerCalls(fixture.wranglerLog)).toEqual([]);
	});

	it.each([
		{ label: "HTTP 500 R2 outage", status: 500, body: { success: false, errors: [{ code: 10001, message: "internal" }] } },
		{ label: "HTTP 403 permission denied", status: 403, body: { success: false, errors: [{ code: 10000, message: "forbidden" }] } },
		{ label: "HTTP 404 NoSuchBucket 10006", status: 404, body: { success: false, errors: [{ code: 10006, message: "bucket not found" }] } },
	])(
		"P1-13: unreadable remote R2 state ($label) fails closed on conv deploy while --edge-only rollback still succeeds",
		async ({ status, body }) => {
			const r2Store = new Map<string, string>();
			const { baseUrl } = await startMockServer((req, res, reqBody) => {
				if (handleMockR2Request(req, res, reqBody, r2Store, { failMode: () => ({ status, body }) })) return;
				if (req.url?.includes("/workers/scripts/")) {
					res.writeHead(200).end("// ok\n");
					return;
				}
				res.writeHead(404).end();
			});

			const outputs = { ...renderedOutputs({ enable_cloud_conv: true }), r2_bucket_name: "pika-objects" };

			// 1. Normal conv deploy MUST fail closed with ZERO wrangler calls.
			const convFixture = createDeployFixture(outputs);
			const convRes = await runDeploy(convFixture, ["--skip-verify"], { CLOUDFLARE_API_BASE_URL: baseUrl });
			expect(convRes.status).not.toBe(0);
			expect(convRes.stderr).toContain("failed to read remote");
			expect(readWranglerCalls(convFixture.wranglerLog)).toEqual([]);

			// 2. --edge-only emergency rollback MUST STILL SUCCEED without touching workers/pika-conv!
			const rollbackFixture = createDeployFixture(outputs);
			const convSentinel = '# untouched during r2 outage\nname = "pika-conv"\n';
			writeFileSync(path.join(rollbackFixture.convDir, "wrangler.toml"), convSentinel, "utf8");
			const rollbackRes = await runDeploy(rollbackFixture, ["--edge-only", "--skip-verify"], { CLOUDFLARE_API_BASE_URL: baseUrl });
			expect(rollbackRes.status, rollbackRes.stdout + rollbackRes.stderr).toBe(0);
			expect(readWranglerCalls(rollbackFixture.wranglerLog).map((c) => `${c.worker}:${c.args.join(" ")}`)).toEqual(["pika-edge:deploy"]);
			expect(readFileSync(path.join(rollbackFixture.convDir, "wrangler.toml"), "utf8")).toBe(convSentinel);
		},
	);

	it("P1-10: --check-decommission and --freeze-cloud verify freeze state and full cursor pagination under ?order=id&includeSealed=true", async () => {
		let freezeGen = 0;
		let remainingConversations = [
			{ id: "conv_001", lifecycleState: "sealed" },
			{ id: "conv_002", lifecycleState: "sealed" },
			{ id: "conv_003", lifecycleState: "active" },
		];
		let pendingPurges = 1;
		const seenQueries: string[] = [];
		const seenOrigins: string[] = [];

		const { baseUrl } = await startMockServer((req, res) => {
			const urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
			const auth = req.headers.authorization;
			if (auth !== "Bearer pko_test_owner_token") {
				res.writeHead(401, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "unauthorized" }));
				return;
			}
			if (urlObj.pathname === "/api/v1/cloud/freeze" && req.method === "POST") {
				seenOrigins.push(String(req.headers.origin ?? ""));
				freezeGen += 1;
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						freezeGen,
						totalConversations: remainingConversations.length,
						initializingCount: 0,
						activeCount: remainingConversations.filter((c) => c.lifecycleState === "active").length,
						sealedCount: remainingConversations.filter((c) => c.lifecycleState === "sealed").length,
						deletingCount: 0,
						pendingPurgesCount: pendingPurges,
					}),
				);
				return;
			}
			if (urlObj.pathname === "/api/v1/cloud/freeze" && req.method === "GET") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						freezeGen,
						totalConversations: remainingConversations.length,
						initializingCount: 0,
						activeCount: remainingConversations.filter((c) => c.lifecycleState === "active").length,
						sealedCount: remainingConversations.filter((c) => c.lifecycleState === "sealed").length,
						deletingCount: 0,
						pendingPurgesCount: pendingPurges,
					}),
				);
				return;
			}
			if (urlObj.pathname === "/api/v1/cloud/conversations" && req.method === "GET") {
				seenQueries.push(urlObj.search);
				expect(urlObj.searchParams.get("order")).toBe("id");
				expect(urlObj.searchParams.get("includeSealed")).toBe("true");
				const cursor = urlObj.searchParams.get("cursor");
				if (remainingConversations.length === 0) {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ items: [], nextCursor: null }));
					return;
				}
				// Paginate 2 items on page 1, 1 item on page 2 to verify full cursor consumption!
				if (!cursor) {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ items: remainingConversations.slice(0, 2), nextCursor: "page2_cursor" }));
					return;
				}
				if (cursor === "page2_cursor") {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ items: remainingConversations.slice(2), nextCursor: null }));
					return;
				}
			}
			res.writeHead(404).end();
		});

		// 1. Unfrozen + remaining sealed/active/pending-purge rows -> MUST fail and enumerate ALL pages!
		const blocked = await spawnAsync(deployEdgeScript, ["--no-op", "--check-decommission", "--verify-url", baseUrl], {
			env: { ...process.env, CI: "1", PIKA_OWNER_TOKEN: "pko_test_owner_token" },
		});
		expect(blocked.status).not.toBe(0);
		expect(blocked.stdout).toContain("conv_001,conv_002,conv_003");
		expect(blocked.stderr).toContain("freezeGen=0");
		expect(blocked.stderr).toContain("sealedCount=2");
		expect(blocked.stderr).toContain("pendingPurgesCount=1");
		expect(seenQueries.some((q) => q.includes("cursor=page2_cursor"))).toBe(true);

		// 2. Freeze via --freeze-cloud while draining finishes -> still blocks until 0 conversations & 0 pending purges.
		const frozenStillDraining = await spawnAsync(deployEdgeScript, ["--no-op", "--freeze-cloud", "--verify-url", baseUrl], {
			env: { ...process.env, CI: "1", PIKA_OWNER_TOKEN: "pko_test_owner_token" },
		});
		expect(frozenStillDraining.status).not.toBe(0);
		expect(freezeGen).toBe(1);
		expect(seenOrigins).toEqual([new URL(baseUrl).origin]);

		// 3. Once all conversations are conditionally deleted and pending purges drain to 0 -> PASSES!
		remainingConversations = [];
		pendingPurges = 0;
		const passed = await spawnAsync(deployEdgeScript, ["--no-op", "--check-decommission", "--verify-url", baseUrl], {
			env: { ...process.env, CI: "1", PIKA_OWNER_TOKEN: "pko_test_owner_token" },
		});
		expect(passed.status, passed.stdout + passed.stderr).toBe(0);
		expect(passed.stdout).toContain("decommissioning audit PASSED");
	});
});

describe("scripts/rotate-cloud-conv-secret.sh 3-phase rotation & Phase 3a crash recovery", { timeout: 30_000 }, () => {
	interface MockWorkerKeyState {
		primary: string;
		next: string | null;
		sendKey: "primary" | "next";
	}

	interface MockClusterState {
		edge: MockWorkerKeyState;
		conv: MockWorkerKeyState;
		failOn?: { worker: string; action: string; secretName: string } | null;
		calls: Array<{ worker: string; action: string; secretName: string }>;
	}

	function createRotationHarness(initialSecret: string) {
		const root = makeTempDir("pika-rotate-");
		const edgeDir = path.join(root, "pika-edge");
		const convDir = path.join(root, "pika-conv");
		const stateDir = path.join(root, "state");
		mkdirSync(edgeDir, { recursive: true });
		mkdirSync(convDir, { recursive: true });
		mkdirSync(stateDir, { recursive: true });

		const clusterFile = path.join(root, "cluster.json");
		const initial: MockClusterState = {
			edge: { primary: initialSecret, next: null, sendKey: "primary" },
			conv: { primary: initialSecret, next: null, sendKey: "primary" },
			failOn: null,
			calls: [],
		};
		writeFileSync(clusterFile, JSON.stringify(initial), "utf8");

		const mockWrangler = path.join(root, "mock-wrangler");
		writeFileSync(
			mockWrangler,
			`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const clusterPath = ${JSON.stringify(clusterFile)};
const args = process.argv.slice(2);
const worker = path.basename(process.cwd()) === "pika-conv" ? "conv" : "edge";
if (args[0] !== "secret") process.exit(2);
const action = args[1];
const secretName = args[2];
const cluster = JSON.parse(fs.readFileSync(clusterPath, "utf8"));

if (cluster.failOn && cluster.failOn.worker === worker && cluster.failOn.action === action && cluster.failOn.secretName === secretName) {
  process.stderr.write(\`Injected crash on \${worker} \${action} \${secretName}\\n\`);
  process.exit(1);
}

cluster.calls.push({ worker, action, secretName });
if (action === "put") {
  const value = fs.readFileSync(0, "utf8");
  if (secretName === "PIKA_CLOUD_CONV_SECRET") cluster[worker].primary = value;
  else if (secretName === "PIKA_CLOUD_CONV_SECRET_NEXT") cluster[worker].next = value;
  else if (secretName === "PIKA_CLOUD_CONV_SEND_KEY") cluster[worker].sendKey = value;
} else if (action === "delete") {
  if (secretName === "PIKA_CLOUD_CONV_SECRET_NEXT") cluster[worker].next = null;
}
fs.writeFileSync(clusterPath, JSON.stringify(cluster, null, 2));
`,
			"utf8",
		);
		chmodSync(mockWrangler, 0o755);

		const readCluster = () => JSON.parse(readFileSync(clusterFile, "utf8")) as MockClusterState;
		const writeCluster = (state: MockClusterState) => writeFileSync(clusterFile, JSON.stringify(state, null, 2), "utf8");

		return { root, edgeDir, convDir, stateDir, mockWrangler, readCluster, writeCluster };
	}

	async function startAuthStatusMockServer(readCluster: () => MockClusterState) {
		const seenKeyIds: string[] = [];
		const { baseUrl } = await startMockServer((req, res) => {
			if (req.url !== "/__internal/cloud-conv/auth-status") {
				res.writeHead(404).end();
				return;
			}
			const cluster = readCluster();
			const proto = req.headers["x-pika-cloud-conv-proto"];
			const keyId = String(req.headers["x-pika-cloud-conv-key-id"] ?? "");
			const ts = String(req.headers["x-pika-cloud-conv-timestamp"] ?? "");
			const token = String(req.headers["x-pika-cloud-conv-token"] ?? "");
			const edgeKey = keyId === "primary" ? cluster.edge.primary : keyId === "next" ? cluster.edge.next : null;

			if (proto !== "1" || !edgeKey || computeAuthStatusHmac(edgeKey, keyId, ts) !== token) {
				res.writeHead(401, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "unauthorized" }));
				return;
			}

			// Simulate Edge -> Conv Service Binding call using Edge's active SEND_KEY!
			const edgeSendKeyId = cluster.edge.sendKey;
			const edgeOutboundSecret = edgeSendKeyId === "next" ? cluster.edge.next : cluster.edge.primary;
			const convVerifySecret = edgeSendKeyId === "next" ? cluster.conv.next : cluster.conv.primary;
			if (!edgeOutboundSecret || edgeOutboundSecret !== convVerifySecret) {
				res.writeHead(502, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "conv_auth_mismatch" }));
				return;
			}

			seenKeyIds.push(keyId);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					edge: {
						primaryFp: sha256Fp(cluster.edge.primary),
						nextFp: cluster.edge.next ? sha256Fp(cluster.edge.next) : null,
						sendKey: cluster.edge.sendKey,
						proto: 1,
					},
					conv: {
						primaryFp: sha256Fp(cluster.conv.primary),
						nextFp: cluster.conv.next ? sha256Fp(cluster.conv.next) : null,
						sendKey: cluster.conv.sendKey,
						proto: 1,
					},
				}),
			);
		});
		return { baseUrl, seenKeyIds };
	}

	it("enforces DWELL_SEC >= 360 unless --unsafe-test-dwell is explicitly provided", () => {
		const res = spawnSync(rotateScript, ["--no-op", "--edge-url", "http://127.0.0.1:1", "--dwell-sec", "10"], {
			env: {
				...process.env,
				CI: "1",
				PIKA_CLOUD_CONV_SECRET_OLD: "old-secret-value-123456",
				PIKA_CLOUD_CONV_SECRET_NEW: "new-secret-value-abcdef",
			},
			encoding: "utf8",
		});
		expect(res.status).not.toBe(0);
		expect(res.stderr).toContain("refusing DWELL_SEC=10 (< 360s)");
	});

	it("completes full 3-phase rotation cleanly and removes checkpoint and lock", async () => {
		const oldSecret = "old-primary-secret-000000000001";
		const newSecret = "new-target-secret-999999999999";
		const harness = createRotationHarness(oldSecret);
		const { baseUrl, seenKeyIds } = await startAuthStatusMockServer(harness.readCluster);

		const res = await spawnAsync(
			rotateScript,
			[
				"--no-op",
				"--edge-url",
				baseUrl,
				"--edge-dir",
				harness.edgeDir,
				"--conv-dir",
				harness.convDir,
				"--wrangler-bin",
				harness.mockWrangler,
				"--state-dir",
				harness.stateDir,
				"--dwell-sec",
				"0",
				"--unsafe-test-dwell",
			],
			{
				env: {
					...process.env,
					CI: "1",
					PIKA_CLOUD_CONV_SECRET_OLD: oldSecret,
					PIKA_CLOUD_CONV_SECRET_NEW: newSecret,
					PIKA_ROTATE_POLL_INTERVAL_SEC: "0",
				},
			},
		);

		expect(res.status, res.stdout + res.stderr).toBe(0);
		const finalState = harness.readCluster();
		expect(finalState.edge).toEqual({ primary: newSecret, next: null, sendKey: "primary" });
		expect(finalState.conv).toEqual({ primary: newSecret, next: null, sendKey: "primary" });

		// Verify exact 10 wrangler mutations in exact phase order.
		expect(finalState.calls).toEqual([
			{ worker: "edge", action: "put", secretName: "PIKA_CLOUD_CONV_SECRET_NEXT" },
			{ worker: "conv", action: "put", secretName: "PIKA_CLOUD_CONV_SECRET_NEXT" },
			{ worker: "edge", action: "put", secretName: "PIKA_CLOUD_CONV_SEND_KEY" },
			{ worker: "conv", action: "put", secretName: "PIKA_CLOUD_CONV_SEND_KEY" },
			{ worker: "edge", action: "put", secretName: "PIKA_CLOUD_CONV_SECRET" },
			{ worker: "conv", action: "put", secretName: "PIKA_CLOUD_CONV_SECRET" },
			{ worker: "edge", action: "put", secretName: "PIKA_CLOUD_CONV_SEND_KEY" },
			{ worker: "conv", action: "put", secretName: "PIKA_CLOUD_CONV_SEND_KEY" },
			{ worker: "edge", action: "delete", secretName: "PIKA_CLOUD_CONV_SECRET_NEXT" },
			{ worker: "conv", action: "delete", secretName: "PIKA_CLOUD_CONV_SECRET_NEXT" },
		]);
		expect(seenKeyIds).toContain("next");
		expect(seenKeyIds).toContain("primary");
		expect(existsSync(path.join(harness.stateDir, "rotation.lock"))).toBe(false);
		expect(existsSync(path.join(harness.stateDir, "rotation-checkpoint.json"))).toBe(false);
	}, 30_000);

	it("recovers deterministically after crashing mid-Phase 3a (Edge PRIMARY=N, Conv PRIMARY=O) using NEXT auth without leaking secrets", async () => {
		const oldSecret = "crash-old-primary-secret-111111";
		const newSecret = "crash-new-target-secret-222222";
		const harness = createRotationHarness(oldSecret);
		const { baseUrl } = await startAuthStatusMockServer(harness.readCluster);

		// Inject crash right on Phase 3a conv PRIMARY put (after Edge PRIMARY is already promoted to N!).
		const stateWithCrash = harness.readCluster();
		stateWithCrash.failOn = { worker: "conv", action: "put", secretName: "PIKA_CLOUD_CONV_SECRET" };
		harness.writeCluster(stateWithCrash);

		const runRotate = (extraArgs: string[] = []) =>
			spawnAsync(
				rotateScript,
				[
					"--no-op",
					"--edge-url",
					baseUrl,
					"--edge-dir",
					harness.edgeDir,
					"--conv-dir",
					harness.convDir,
					"--wrangler-bin",
					harness.mockWrangler,
					"--state-dir",
					harness.stateDir,
					"--dwell-sec",
					"0",
					"--unsafe-test-dwell",
					...extraArgs,
				],
				{
					env: {
						...process.env,
						CI: "1",
						PIKA_CLOUD_CONV_SECRET_OLD: oldSecret,
						PIKA_CLOUD_CONV_SECRET_NEW: newSecret,
						PIKA_ROTATE_POLL_INTERVAL_SEC: "0",
					},
				},
			);

		// Run 1: crashes mid-Phase 3a.
		const crashed = await runRotate();
		expect(crashed.status).not.toBe(0);

		const midState = harness.readCluster();
		expect(midState.edge).toEqual({ primary: newSecret, next: newSecret, sendKey: "next" });
		expect(midState.conv).toEqual({ primary: oldSecret, next: newSecret, sendKey: "next" });

		// Lock and checkpoint MUST remain on disk (preventing concurrent deploys) and contain ZERO raw secrets.
		const lockPath = path.join(harness.stateDir, "rotation.lock");
		const ckptPath = path.join(harness.stateDir, "rotation-checkpoint.json");
		expect(existsSync(lockPath)).toBe(true);
		expect(existsSync(ckptPath)).toBe(true);

		// Confirm deploy-edge.sh refuses concurrent deployment while the crashed rotation lock is held!
		const blockedDeploy = await spawnAsync(deployEdgeScript, ["--no-op", "--skip-web-build", "--rotation-lock-file", lockPath], {
			env: { ...process.env, CI: "1" },
		});
		expect(blockedDeploy.status).not.toBe(0);
		expect(blockedDeploy.stderr).toContain("active cloud-conv secret rotation lock");

		const lockText = readFileSync(lockPath, "utf8");
		const ckptText = readFileSync(ckptPath, "utf8");
		expect(lockText).not.toContain(oldSecret);
		expect(lockText).not.toContain(newSecret);
		expect(ckptText).not.toContain(oldSecret);
		expect(ckptText).not.toContain(newSecret);

		const ckpt = JSON.parse(ckptText) as { phase: string; steps: Record<string, boolean> };
		expect(ckpt.phase).toBe("phase3a");
		expect(ckpt.steps.phase3a_edge_primary_put).toBe(true);
		expect(ckpt.steps.phase3a_conv_primary_put).toBe(false);

		const callsBeforeResume = midState.calls.length;
		expect(callsBeforeResume).toBe(5);

		// Clear crash trigger and resume with --resume.
		midState.failOn = null;
		harness.writeCluster(midState);

		const resumed = await runRotate(["--resume"]);
		expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);
		expect(resumed.stdout).toContain("resumed live probe succeeded via key_id=next");

		const finalState = harness.readCluster();
		expect(finalState.edge).toEqual({ primary: newSecret, next: null, sendKey: "primary" });
		expect(finalState.conv).toEqual({ primary: newSecret, next: null, sendKey: "primary" });

		// Resumed run must NOT re-execute Phase 1, Phase 2, or Edge's Phase 3a put — only the remaining 5 calls!
		expect(finalState.calls.slice(callsBeforeResume)).toEqual([
			{ worker: "conv", action: "put", secretName: "PIKA_CLOUD_CONV_SECRET" },
			{ worker: "edge", action: "put", secretName: "PIKA_CLOUD_CONV_SEND_KEY" },
			{ worker: "conv", action: "put", secretName: "PIKA_CLOUD_CONV_SEND_KEY" },
			{ worker: "edge", action: "delete", secretName: "PIKA_CLOUD_CONV_SECRET_NEXT" },
			{ worker: "conv", action: "delete", secretName: "PIKA_CLOUD_CONV_SECRET_NEXT" },
		]);

		expect(existsSync(lockPath)).toBe(false);
		expect(existsSync(ckptPath)).toBe(false);
	}, 30_000);

	it("P1-13: cross-machine Phase 3a crash recovery hydrates from remote R2 checkpoint, blocks fresh CI deploys while locked, and releases R2 lock on completion", async () => {
		const oldSecret = "cross-machine-old-secret-aaaaaa";
		const newSecret = "cross-machine-new-secret-bbbbbb";
		const harness = createRotationHarness(oldSecret);
		const r2Store = new Map<string, string>();
		const lockKey = "_pika-ops/cloud-conv/rotation-lock.json";
		const ckptKey = "_pika-ops/cloud-conv/rotation-checkpoint.json";

		// Single mock HTTP server serving auth-status, Cloudflare Worker probe, AND R2 REST API!
		const { baseUrl } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, r2Store)) return;
			if (req.url === "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika") {
				res.writeHead(200).end("// ok\n");
				return;
			}
			if (req.url !== "/__internal/cloud-conv/auth-status") {
				res.writeHead(404).end();
				return;
			}
			const cluster = harness.readCluster();
			const proto = req.headers["x-pika-cloud-conv-proto"];
			const keyId = String(req.headers["x-pika-cloud-conv-key-id"] ?? "");
			const ts = String(req.headers["x-pika-cloud-conv-timestamp"] ?? "");
			const token = String(req.headers["x-pika-cloud-conv-token"] ?? "");
			const edgeKey = keyId === "primary" ? cluster.edge.primary : keyId === "next" ? cluster.edge.next : null;

			if (proto !== "1" || !edgeKey || computeAuthStatusHmac(edgeKey, keyId, ts) !== token) {
				res.writeHead(401, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "unauthorized" }));
				return;
			}

			const edgeSendKeyId = cluster.edge.sendKey;
			const edgeOutboundSecret = edgeSendKeyId === "next" ? cluster.edge.next : cluster.edge.primary;
			const convVerifySecret = edgeSendKeyId === "next" ? cluster.conv.next : cluster.conv.primary;
			if (!edgeOutboundSecret || edgeOutboundSecret !== convVerifySecret) {
				res.writeHead(502, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "conv_auth_mismatch" }));
				return;
			}

			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					edge: {
						primaryFp: sha256Fp(cluster.edge.primary),
						nextFp: cluster.edge.next ? sha256Fp(cluster.edge.next) : null,
						sendKey: cluster.edge.sendKey,
						proto: 1,
						stage1Capable: true,
					},
					conv: {
						primaryFp: sha256Fp(cluster.conv.primary),
						nextFp: cluster.conv.next ? sha256Fp(cluster.conv.next) : null,
						sendKey: cluster.conv.sendKey,
						proto: 1,
					},
				}),
			);
		});

		// Inject crash on Machine A mid-Phase 3a (after Edge PRIMARY=N, before Conv PRIMARY=N).
		const stateWithCrash = harness.readCluster();
		stateWithCrash.failOn = { worker: "conv", action: "put", secretName: "PIKA_CLOUD_CONV_SECRET" };
		harness.writeCluster(stateWithCrash);

		const runRotateOnHost = (stateDirPath: string, extraArgs: string[] = []) =>
			spawnAsync(
				rotateScript,
				[
					"--no-op",
					"--edge-url",
					baseUrl,
					"--edge-dir",
					harness.edgeDir,
					"--conv-dir",
					harness.convDir,
					"--wrangler-bin",
					harness.mockWrangler,
					"--state-dir",
					stateDirPath,
					"--state-bucket",
					"pika-objects",
					"--dwell-sec",
					"0",
					"--unsafe-test-dwell",
					...extraArgs,
				],
				{
					env: {
						...process.env,
						CI: "1",
						CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
						CLOUDFLARE_API_TOKEN: "cf-test-token",
						CLOUDFLARE_API_BASE_URL: baseUrl,
						PIKA_CLOUD_CONV_SECRET_OLD: oldSecret,
						PIKA_CLOUD_CONV_SECRET_NEW: newSecret,
						PIKA_ROTATE_POLL_INTERVAL_SEC: "0",
					},
				},
			);

		// 1. Machine A starts rotation and crashes mid-Phase 3a.
		const machineAState = makeTempDir("pika-rotate-machine-a-");
		const crashed = await runRotateOnHost(machineAState);
		expect(crashed.status).not.toBe(0);

		// Verify remote R2 holds BOTH lock & checkpoint, and contains ZERO raw secrets!
		expect(r2Store.has(lockKey)).toBe(true);
		expect(r2Store.has(ckptKey)).toBe(true);
		const remoteLockRaw = r2Store.get(lockKey)!;
		const remoteCkptRaw = r2Store.get(ckptKey)!;
		expect(remoteLockRaw).not.toContain(oldSecret);
		expect(remoteLockRaw).not.toContain(newSecret);
		expect(remoteCkptRaw).not.toContain(oldSecret);
		expect(remoteCkptRaw).not.toContain(newSecret);
		const remoteCkpt = JSON.parse(remoteCkptRaw) as { phase: string; steps: Record<string, boolean> };
		expect(remoteCkpt.phase).toBe("phase3a");
		expect(remoteCkpt.steps.phase3a_edge_primary_put).toBe(true);
		expect(remoteCkpt.steps.phase3a_conv_primary_put).toBe(false);

		// 2. Fresh CI runner C (brand-new empty stateDir, ZERO local files!) MUST be blocked by remote R2 rotation lock!
		const edgeTpl = readFileSync(path.join(tfDir, "templates", "wrangler.toml.tftpl"), "utf8");
		const convTpl = readFileSync(path.join(tfDir, "templates", "conv-wrangler.toml.tftpl"), "utf8");
		const ciOutputs: Record<string, string | null> = {
			wrangler_toml: renderTerraformTemplate(
				edgeTpl,
				defaultEdgeTemplateVars({
					enable_cloud_conv: true,
					cloud_queue_name: "pika-cloud-jobs",
					cloud_dlq_name: "pika-cloud-jobs-dlq",
				}),
			),
			conv_wrangler_toml: renderTerraformTemplate(convTpl, defaultConvTemplateVars()),
			tail_wrangler_toml: "",
			enable_tail_worker: "false",
			enable_cloud_conv: "true",
			worker_name: "pika",
			conv_worker_name: "pika-conv",
			cloud_queue_name: "pika-cloud-jobs",
			cloud_dlq_name: "pika-cloud-jobs-dlq",
			r2_bucket_name: "pika-objects",
			custom_domain_hostname: null,
			workers_dev: "true",
		};
		const ciFixtureBlocked = createDeployFixture(ciOutputs);
		const ciBlockedRes = await spawnAsync(
			deployEdgeScript,
			[
				"--no-op",
				"--skip-web-build",
				"--skip-verify",
				"--tf-bin",
				ciFixtureBlocked.mockTfBin,
				"--tf-dir",
				ciFixtureBlocked.tfDir,
				"--edge-dir",
				ciFixtureBlocked.edgeDir,
				"--tail-dir",
				ciFixtureBlocked.tailDir,
				"--conv-dir",
				ciFixtureBlocked.convDir,
				"--web-dist-dir",
				ciFixtureBlocked.webDistDir,
			],
			{
				env: {
					...process.env,
					CI: "1",
					PATH: `${ciFixtureBlocked.binDir}:${process.env.PATH ?? ""}`,
					WRANGLER_BIN: ciFixtureBlocked.mockWranglerBin,
					PIKA_CLOUD_CONV_STATE_DIR: ciFixtureBlocked.stateDir,
					CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
					CLOUDFLARE_API_TOKEN: "cf-test-token",
					CLOUDFLARE_API_BASE_URL: baseUrl,
				},
			},
		);
		expect(ciBlockedRes.status).not.toBe(0);
		expect(ciBlockedRes.stderr).toContain("active remote cloud-conv secret rotation lock");
		expect(readWranglerCalls(ciFixtureBlocked.wranglerLog)).toEqual([]);

		// 3. Clear crash trigger and resume on a BRAND-NEW Machine B (empty stateDir, ZERO local files!).
		const midState = harness.readCluster();
		const callsBeforeResume = midState.calls.length;
		expect(callsBeforeResume).toBe(5);
		midState.failOn = null;
		harness.writeCluster(midState);

		const machineBState = makeTempDir("pika-rotate-machine-b-");
		const resumedOnB = await runRotateOnHost(machineBState, ["--resume"]);
		expect(resumedOnB.status, resumedOnB.stdout + resumedOnB.stderr).toBe(0);
		expect(resumedOnB.stdout).toContain("hydrated rotation checkpoint from shared remote R2 bucket");
		expect(resumedOnB.stdout).toContain("resumed live probe succeeded via key_id=next");

		const finalState = harness.readCluster();
		expect(finalState.edge).toEqual({ primary: newSecret, next: null, sendKey: "primary" });
		expect(finalState.conv).toEqual({ primary: newSecret, next: null, sendKey: "primary" });
		// Machine B executed ONLY the remaining 5 mutations (never re-running Phase 1/2 or Edge 3a!).
		expect(finalState.calls.slice(callsBeforeResume)).toEqual([
			{ worker: "conv", action: "put", secretName: "PIKA_CLOUD_CONV_SECRET" },
			{ worker: "edge", action: "put", secretName: "PIKA_CLOUD_CONV_SEND_KEY" },
			{ worker: "conv", action: "put", secretName: "PIKA_CLOUD_CONV_SEND_KEY" },
			{ worker: "edge", action: "delete", secretName: "PIKA_CLOUD_CONV_SECRET_NEXT" },
			{ worker: "conv", action: "delete", secretName: "PIKA_CLOUD_CONV_SECRET_NEXT" },
		]);

		// Remote R2 lock & checkpoint are cleanly deleted after Phase 3c!
		expect(r2Store.has(lockKey)).toBe(false);
		expect(r2Store.has(ckptKey)).toBe(false);

		// 4. Fresh CI runner C can now deploy cleanly!
		const ciFixtureUnblocked = createDeployFixture(ciOutputs);
		const ciUnblockedRes = await spawnAsync(
			deployEdgeScript,
			[
				"--no-op",
				"--skip-web-build",
				"--skip-verify",
				"--tf-bin",
				ciFixtureUnblocked.mockTfBin,
				"--tf-dir",
				ciFixtureUnblocked.tfDir,
				"--edge-dir",
				ciFixtureUnblocked.edgeDir,
				"--tail-dir",
				ciFixtureUnblocked.tailDir,
				"--conv-dir",
				ciFixtureUnblocked.convDir,
				"--web-dist-dir",
				ciFixtureUnblocked.webDistDir,
			],
			{
				env: {
					...process.env,
					CI: "1",
					PATH: `${ciFixtureUnblocked.binDir}:${process.env.PATH ?? ""}`,
					WRANGLER_BIN: ciFixtureUnblocked.mockWranglerBin,
					PIKA_CLOUD_CONV_STATE_DIR: ciFixtureUnblocked.stateDir,
					CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
					CLOUDFLARE_API_TOKEN: "cf-test-token",
					CLOUDFLARE_API_BASE_URL: baseUrl,
				},
			},
		);
		expect(ciUnblockedRes.status, ciUnblockedRes.stdout + ciUnblockedRes.stderr).toBe(0);
		expect(readWranglerCalls(ciFixtureUnblocked.wranglerLog).map((c) => c.worker)).toEqual(["pika-conv", "pika-edge"]);
	}, 30_000);
});

describe("CI/CD workflows and COMPATIBILITY.md RFC-010 contract", () => {
	it("pins wrangler@4.176.2 and enforces pika-conv bundle, script, shared R2 state, and Terraform checks in CI & deploy workflows", () => {
		const ciYml = readFileSync(path.join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
		const deployYml = readFileSync(path.join(repoRoot, ".github", "workflows", "deploy-cloudflare.yml"), "utf8");
		const releaseYml = readFileSync(path.join(repoRoot, ".github", "workflows", "release.yml"), "utf8");
		const tfReadme = readFileSync(path.join(tfDir, "README.md"), "utf8");

		// ci.yml checks
		expect(ciYml).toContain('WRANGLER_VERSION: "4.176.2"');
		expect(ciYml).toContain("pika-conv:");
		expect(ciYml).toContain("pnpm --dir workers/pika-conv install --ignore-workspace --frozen-lockfile");
		expect(ciYml).toContain("wrangler deploy --dry-run --outdir");
		expect(ciYml).toContain("64 * 1024 * 1024");
		expect(ciYml).toContain("@silvia-odwyer/photon");
		expect(ciYml).toContain("@earendil-works/pi-images");
		expect(ciYml).toContain("scripts/deploy-edge.sh");
		expect(ciYml).toContain("scripts/rotate-cloud-conv-secret.sh");
		expect(ciYml).toContain("terraform -chdir=deploy/terraform validate");

		// deploy-cloudflare.yml checks (incl. P1-13 shared R2 state bucket wiring)
		expect(deployYml).toContain('WRANGLER_VERSION: "4.176.2"');
		expect(deployYml).toContain("TF_VAR_enable_cloud_conv: ${{ vars.PIKA_CLOUD_CONV_ENABLED == 'true' }}");
		expect(deployYml).toContain("PIKA_CLOUD_DEPLOY_STATE_BUCKET");
		expect(deployYml).toContain("output -raw r2_bucket_name");
		expect(deployYml).toContain("pnpm --dir workers/pika-conv install --ignore-workspace --frozen-lockfile");
		expect(deployYml).toContain("- workers/pika-conv/**");
		expect(deployYml).toContain("- scripts/rotate-cloud-conv-secret.sh");

		// deploy/terraform/README.md checks (P0-05, P1-10, P1-13 runbooks)
		expect(tfReadme).toContain("edge.stage1Capable === true");
		expect(tfReadme).toContain("PIKA_CLOUD_DEPLOY_STATE_BUCKET");
		expect(tfReadme).toContain("POST /api/v1/cloud/freeze");
		expect(tfReadme).toContain("order=id&includeSealed=true");
		expect(tfReadme).toContain("--check-decommission");

		// release.yml checks
		expect(releaseYml).toContain('"workers/pika-conv/package.json"');
	});

	it("documents workers/pika-tail, workers/pika-conv, and @earendil-works/pi-durable forward-only rollback in COMPATIBILITY.md", () => {
		const compat = readFileSync(path.join(repoRoot, "COMPATIBILITY.md"), "utf8");
		expect(compat).toContain("`workers/pika-tail/package.json`");
		expect(compat).toContain("`workers/pika-conv/package.json`");
		expect(compat).toContain("@earendil-works/pi-durable");
		expect(compat).toContain("forward-only");
		expect(compat).toContain("--edge-only");
		expect(compat).toContain("--allow-conv-downgrade");
	});
});
