import { execFileSync, spawn, spawnSync } from "node:child_process";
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

const cleanProcessEnv: NodeJS.ProcessEnv = { ...process.env };
delete cleanProcessEnv.GITHUB_ACTIONS;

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
		server.closeAllConnections?.();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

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

	const evalBoolExpr = (expr: string): boolean =>
		expr.split("&&").every((rawTerm) => {
			const term = rawTerm.trim();
			const negated = term.startsWith("!");
			const key = negated ? term.slice(1).trim() : term;
			if (!Object.hasOwn(vars, key)) throw new Error(`Missing template var: ${key}`);
			return negated ? !vars[key] : Boolean(vars[key]);
		});

	rendered = rendered.replace(/\$\{([^}]+)\}/g, (_m, expr: string) => {
		const trimmed = expr.trim();
		const jsonTernary = /^jsonencode\(\s*(!?[a-zA-Z0-9_]+(?:\s*&&\s*!?[a-zA-Z0-9_]+)*)\s*\?\s*"([^"]*)"\s*:\s*"([^"]*)"\s*\)$/.exec(trimmed);
		if (jsonTernary) {
			const val = evalBoolExpr(jsonTernary[1]!) ? jsonTernary[2]! : jsonTernary[3]!;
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
		pika_cloud_emergency_drain: false,
		pika_cloud_conv_insecure: false,
		enable_documents: false,
		docs_worker_name: "pika-docs",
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
		r2_bucket_name: "pika-objects",
		enable_tail_worker: false,
		tail_worker_name: "pika-tail",
		enable_documents: false,
		docs_worker_name: "pika-docs",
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
	binDir: string;
	mockTfBin: string;
	mockWranglerBin: string;
	wranglerLog: string;
	bootstrapCopyPath: string;
}

interface WranglerCallRecord {
	worker: string;
	cwd: string;
	args: string[];
	hasStdin: boolean;
	configKind?: "bootstrap" | "full";
	configContent?: string;
}

function createDeployFixture(tfOutputs: Record<string, string | null>, opts: { piDurableVersion?: string } = {}): DeployFixture {
	const root = makeTempDir("pika-deploy-fixture-");
	const fixtureTfDir = path.join(root, "terraform");
	const edgeDir = path.join(root, "workers", "pika-edge");
	const tailDir = path.join(root, "workers", "pika-tail");
	const convDir = path.join(root, "workers", "pika-conv");
	const webDistDir = path.join(root, "apps", "web", "dist");
	const binDir = path.join(root, "bin");
	for (const d of [fixtureTfDir, edgeDir, tailDir, convDir, webDistDir, binDir]) {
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
	const mockWranglerBin = path.join(binDir, "mock-wrangler");
	writeFileSync(
		mockWranglerBin,
		`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const cwd = process.cwd();
const worker = path.basename(cwd);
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
  }
} else if (args[0] === "deploy" && fs.existsSync(path.join(cwd, "wrangler.toml"))) {
  configContent = fs.readFileSync(path.join(cwd, "wrangler.toml"), "utf8");
}
const entry = {
  worker,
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
		binDir,
		mockTfBin,
		mockWranglerBin,
		wranglerLog,
		bootstrapCopyPath,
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
			'variable "pika_cloud_emergency_drain"',
			'variable "pika_cloud_conv_drain_mode"',
			'variable "pika_cloud_conv_pause_exec"',
			'variable "pika_cloud_conv_insecure"',
		]) {
			expect(variablesTf).toContain(expectedVar);
		}
		for (const removedVar of [
			'variable "pika_cloud_conv_enabled"',
			'variable "pika_cloud_conv_accept_new"',
		]) {
			expect(variablesTf).not.toContain(removedVar);
		}

		expect(variablesTf).toContain("!var.pika_cloud_emergency_drain || var.enable_cloud_conv");
		expect(variablesTf).toContain("!var.pika_cloud_conv_drain_mode || var.enable_cloud_conv");
		expect(variablesTf).toContain("!var.pika_cloud_conv_pause_exec || var.enable_cloud_conv");
		expect(variablesTf).toContain("!var.pika_cloud_conv_insecure || var.enable_cloud_conv");
		expect(mainTf).toContain(
			"effective_cloud_emergency_drain = var.pika_cloud_emergency_drain || var.pika_cloud_conv_drain_mode || var.pika_cloud_conv_pause_exec",
		);
		expect(mainTf).toContain(
			"var.enable_cloud_conv || !(local.effective_cloud_emergency_drain || var.pika_cloud_conv_insecure)",
		);
		expect(outputsTf).toContain("pika_cloud_emergency_drain = local.effective_cloud_emergency_drain");

		expect(variablesTf).toMatch(/variable "enable_cloud_conv"[\s\S]*?default\s*=\s*false/);
		expect(variablesTf).toMatch(/variable "conv_worker_name"[\s\S]*?default\s*=\s*"pika-conv"/);
		expect(variablesTf).toMatch(/variable "conv_compatibility_date"[\s\S]*?default\s*=\s*"2026-10-01"/);
		expect(variablesTf).toMatch(/variable "conv_max_db_bytes"[\s\S]*?default\s*=\s*805306368/);
		expect(variablesTf).toMatch(/variable "cloud_queue_name"[\s\S]*?default\s*=\s*"pika-cloud-jobs"/);
		expect(variablesTf).toMatch(/variable "cloud_dlq_name"[\s\S]*?default\s*=\s*"pika-cloud-jobs-dlq"/);

		for (const flagVar of [
			"pika_cloud_emergency_drain",
			"pika_cloud_conv_drain_mode",
			"pika_cloud_conv_pause_exec",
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

		const tfFmtBin = spawnSync("terraform", ["version"], { encoding: "utf8" }).error == null ? "terraform" : "tofu";
		const tfCheck = spawnSync(tfFmtBin, ["fmt", "-check", "-recursive", tfDir], { encoding: "utf8" });
		if (tfCheck.error == null) {
			expect(tfCheck.status, tfCheck.stdout + tfCheck.stderr).toBe(0);
		}
	});

	it("Astra P2-05: Terraform validation rejects invalid Cloud Conversations flag combinations and accepts valid operational modes", () => {
		const variablesTf = readFileSync(path.join(tfDir, "variables.tf"), "utf8");
		const cliBin =
			spawnSync("terraform", ["version"], { encoding: "utf8" }).error == null
				? "terraform"
				: spawnSync("tofu", ["version"], { encoding: "utf8" }).error == null
					? "tofu"
					: null;
		if (!cliBin) return;

		const verOut = spawnSync(cliBin, ["version"], { encoding: "utf8" }).stdout;
		const verMatch = /(?:Terraform|OpenTofu) v(\d+)\.(\d+)/.exec(verOut);
		const supportsCrossVarValidation =
			verMatch !== null && (Number(verMatch[1]) > 1 || (Number(verMatch[1]) === 1 && Number(verMatch[2]) >= 9));

		const workDir = makeTempDir("pika-tf-flag-validation-");
		const varsSource = supportsCrossVarValidation
			? variablesTf
			: variablesTf.replace(
					/(variable "pika_cloud_(?:emergency_drain|conv_drain_mode|conv_pause_exec|conv_insecure)" \{[\s\S]*?)\n\s*validation \{[\s\S]*?\n {2}\}\n\}/g,
					"$1\n}",
				);
		writeFileSync(path.join(workDir, "variables.tf"), varsSource, "utf8");
		writeFileSync(
			path.join(workDir, "main.tf"),
			`locals {
  effective_cloud_emergency_drain = var.pika_cloud_emergency_drain || var.pika_cloud_conv_drain_mode || var.pika_cloud_conv_pause_exec
}

resource "terraform_data" "flag_guard" {
  lifecycle {
    precondition {
      condition     = var.enable_cloud_conv || !(local.effective_cloud_emergency_drain || var.pika_cloud_conv_insecure)
      error_message = "pika_cloud_emergency_drain (or legacy pika_cloud_conv_drain_mode / pika_cloud_conv_pause_exec) or pika_cloud_conv_insecure set to true requires enable_cloud_conv = true."
    }
  }
}
`,
			"utf8",
		);
		const initRes = spawnSync(cliBin, [`-chdir=${workDir}`, "init", "-backend=false", "-input=false"], { encoding: "utf8" });
		expect(initRes.status, initRes.stdout + initRes.stderr).toBe(0);

		const runPlan = (vars: Record<string, string>) => {
			const args = [`-chdir=${workDir}`, "plan", "-input=false", "-no-color", "-var=account_id=0123456789abcdef0123456789abcdef"];
			for (const [k, v] of Object.entries(vars)) {
				args.push(`-var=${k}=${v}`);
			}
			const res = spawnSync(cliBin, args, { encoding: "utf8" });
			return { ...res, stderr: res.stderr.replace(/[│\s]+/g, " ") };
		};

		expect(runPlan({ enable_cloud_conv: "false" }).status).toBe(0);
		expect(runPlan({ enable_cloud_conv: "true" }).status).toBe(0);
		expect(runPlan({ enable_cloud_conv: "true", pika_cloud_emergency_drain: "true" }).status).toBe(0);
		expect(runPlan({ enable_cloud_conv: "true", pika_cloud_conv_insecure: "true" }).status).toBe(0);
		expect(runPlan({ enable_cloud_conv: "true", pika_cloud_emergency_drain: "true", pika_cloud_conv_insecure: "true" }).status).toBe(0);

		const drainWithoutInfra = runPlan({ enable_cloud_conv: "false", pika_cloud_emergency_drain: "true" });
		expect(drainWithoutInfra.status).not.toBe(0);
		expect(drainWithoutInfra.stderr).toContain("enable_cloud_conv = true");

		const insecureWithoutInfra = runPlan({ enable_cloud_conv: "false", pika_cloud_conv_insecure: "true" });
		expect(insecureWithoutInfra.status).not.toBe(0);
		expect(insecureWithoutInfra.stderr).toContain("enable_cloud_conv = true");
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
		expect(rendered).toContain('[[r2_buckets]]\nbinding = "PIKA_HISTORY"\nbucket_name = "pika-objects"');
		expect(rendered).toContain("[limits]\ncpu_ms = 300000\nsubrequests = 100000");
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
		expect(disabled).not.toContain("PIKA_CLOUD_CONV_ENABLED");
		expect(disabled).not.toContain("PIKA_CLOUD_CONV_ACCEPT_NEW");
		expect(disabled).not.toContain("PIKA_CLOUD_CONV_PAUSE_EXEC");
		expect(disabled).not.toContain("PIKA_CLOUD_CONV_DRAIN_MODE");
		expect(disabled).toContain('PIKA_CLOUD_EMERGENCY_DRAIN = "false"');
		expect(disabled).toContain('PIKA_CLOUD_CONV_INSECURE = "false"');

		const enabled = renderTerraformTemplate(
			tpl,
			defaultEdgeTemplateVars({
				enable_cloud_conv: true,
				cloud_queue_name: "pika-cloud-jobs",
				cloud_dlq_name: "pika-cloud-jobs-dlq",
			}),
		);
		expect(enabled).toContain('[[queues.producers]]\nbinding = "PIKA_CLOUD_JOBS"\nqueue = "pika-cloud-jobs"');
		expect(enabled).toContain(
			'[[queues.consumers]]\nqueue = "pika-cloud-jobs"\nmax_batch_size = 1\nmax_retries = 3\ndead_letter_queue = "pika-cloud-jobs-dlq"',
		);
		expect(enabled).toContain('[[services]]\nbinding = "PIKA_CONV"\nservice = "pika-conv"');
		expect(enabled).toContain('[triggers]\ncrons = ["*/15 * * * *"]');
		expect(enabled).toContain('PIKA_CLOUD_EMERGENCY_DRAIN = "false"');
		expect(enabled).toContain('PIKA_CLOUD_CONV_INSECURE = "false"');
		expect(enabled).not.toContain("\n\n\n");

		const drained = renderTerraformTemplate(
			tpl,
			defaultEdgeTemplateVars({
				enable_cloud_conv: true,
				cloud_queue_name: "pika-cloud-jobs",
				cloud_dlq_name: "pika-cloud-jobs-dlq",
				pika_cloud_emergency_drain: true,
			}),
		);
		expect(drained).toContain('[[services]]\nbinding = "PIKA_CONV"\nservice = "pika-conv"');
		expect(drained).toContain('PIKA_CLOUD_EMERGENCY_DRAIN = "true"');
		expect(drained).not.toContain("\n\n\n");
	});
});

describe("Shell script syntax and tf-edge.sh env mapping", () => {
	it("passes bash -n and executable checks for tf-edge.sh and deploy-edge.sh", () => {
		for (const script of [tfEdgeScript, deployEdgeScript]) {
			execFileSync("bash", ["-n", script], { stdio: "pipe" });
			expect(statSync(script).mode & 0o111).toBeGreaterThan(0);
		}
	});

	it("wires PIKA_CLOUD_* flags -> TF_VAR_* in scripts/tf-edge.sh without clobbering explicit overrides", () => {
		const dir = makeTempDir("pika-tf-edge-");
		const mockTf = path.join(dir, "mock-tf");
		writeFileSync(
			mockTf,
			`#!/usr/bin/env bash
printf 'enable=%s emergency_drain=%s insecure=%s\\n' \\
  "\${TF_VAR_enable_cloud_conv-<unset>}" \\
  "\${TF_VAR_pika_cloud_emergency_drain-<unset>}" \\
  "\${TF_VAR_pika_cloud_conv_insecure-<unset>}"
`,
			"utf8",
		);
		chmodSync(mockTf, 0o755);

		const run = (extraEnv: Record<string, string>) =>
			execFileSync(tfEdgeScript, ["--no-op", "--tf-bin", mockTf, "--tf-dir", tfDir, "plan"], {
				env: { ...cleanProcessEnv, CI: "1", ...extraEnv },
				encoding: "utf8",
			}).trim();

		expect(run({ PIKA_CLOUD_CONV_INFRA_ENABLED: "true" })).toBe("enable=true emergency_drain=<unset> insecure=<unset>");
		expect(run({ PIKA_CLOUD_CONV_INFRA_ENABLED: "false" })).toBe("enable=false emergency_drain=<unset> insecure=<unset>");
		expect(run({ PIKA_CLOUD_CONV_INFRA_ENABLED: "true", TF_VAR_enable_cloud_conv: "false" })).toBe(
			"enable=false emergency_drain=<unset> insecure=<unset>",
		);
		expect(run({ PIKA_CLOUD_EMERGENCY_DRAIN: "true" })).toBe("enable=true emergency_drain=true insecure=<unset>");
		expect(run({ PIKA_CLOUD_EMERGENCY_DRAIN: "false", PIKA_CLOUD_CONV_INSECURE: "true" })).toBe(
			"enable=<unset> emergency_drain=false insecure=true",
		);
		// Astra 6.3 P1-5: legacy pause/drain env vars fail closed into TF_VAR_pika_cloud_emergency_drain=true & TF_VAR_enable_cloud_conv=true.
		expect(run({ PIKA_CLOUD_CONV_PAUSE_EXEC: "true" })).toBe("enable=true emergency_drain=true insecure=<unset>");
		expect(run({ PIKA_CLOUD_CONV_DRAIN_MODE: "true" })).toBe("enable=true emergency_drain=true insecure=<unset>");
		expect(run({ PIKA_CLOUD_EMERGENCY_DRAIN: "false", PIKA_CLOUD_CONV_PAUSE_EXEC: "true" })).toBe(
			"enable=true emergency_drain=true insecure=<unset>",
		);
		expect(run({ PIKA_CLOUD_EMERGENCY_DRAIN: "false", PIKA_CLOUD_CONV_DRAIN_MODE: "true" })).toBe(
			"enable=true emergency_drain=true insecure=<unset>",
		);
		expect(run({ PIKA_CLOUD_CONV_INFRA_ENABLED: "false", PIKA_CLOUD_CONV_PAUSE_EXEC: "true" })).toBe(
			"enable=true emergency_drain=true insecure=<unset>",
		);
		expect(run({ PIKA_CLOUD_CONV_ENABLED: "true" })).toBe("enable=true emergency_drain=<unset> insecure=<unset>");
		expect(run({ PIKA_CLOUD_CONV_DRAIN_MODE: "true", TF_VAR_pika_cloud_emergency_drain: "false" })).toBe(
			"enable=true emergency_drain=false insecure=<unset>",
		);
	});
});

describe("scripts/deploy-edge.sh Cloudflare REST API probe, DAG, --edge-only, and version guards", { timeout: 60_000 }, () => {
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
			r2_bucket_name: "pika-objects",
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
					...cleanProcessEnv,
					CI: "1",
					PATH: `${fixture.binDir}:${process.env.PATH ?? ""}`,
					WRANGLER_BIN: fixture.mockWranglerBin,
					CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
					CLOUDFLARE_API_TOKEN: "cf-test-token",
					PIKA_VERIFY_ATTEMPTS: "2",
					PIKA_VERIFY_INTERVAL_SEC: "0",
					...extraEnv,
				},
			},
		);
	}

	const CONV_SETTINGS = "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika-conv/settings";
	/** The API's answer for the settings of a deployed pika-conv, with or without the variable. */
	const convSettings = (piDurable?: string) =>
		JSON.stringify({
			success: true,
			errors: [],
			result: {
				bindings: [
					{ type: "plain_text", name: "PIKA_BASE_PATH", text: "/" },
					{ type: "secret_text", name: "PIKA_CLOUD_CONV_SECRET" },
					...(piDurable ? [{ type: "plain_text", name: "PIKA_PI_DURABLE_VERSION", text: piDurable }] : []),
				],
			},
		});

	it.each([10007, 10090])(
		"triggers no-write E0 bootstrap -> pika-tail -> pika-conv -> pika-edge on Cloudflare REST API 404 code %i",
		async (cfErrorCode) => {
			const probeRequests: string[] = [];
			const { baseUrl } = await startMockServer((req, res) => {
				const url = req.url ?? "";
				if (url === "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika") {
					probeRequests.push(url);
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ success: false, errors: [{ code: cfErrorCode, message: "script not found" }] }));
					return;
				}
				if (url === CONV_SETTINGS) {
					res.writeHead(404).end(JSON.stringify({ success: false, errors: [{ code: cfErrorCode }] }));
					return;
				}
				if (url === "/api/health") {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ ok: true, version: "0.9.1" }));
					return;
				}
				res.writeHead(404).end();
			});

			const fixture = createDeployFixture(
				renderedOutputs({
					enable_cloud_conv: true,
					enable_tail_worker: true,
				}),
			);
			const res = await runDeploy(fixture, ["--sync-cloud-conv-secret", "--verify-url", baseUrl, "--expected-health-version", "0.9.1"], {
				CLOUDFLARE_API_BASE_URL: baseUrl,
				PIKA_CLOUD_CONV_SECRET: "shared",
			});

			expect(res.status, res.stdout + res.stderr).toBe(0);
			expect(probeRequests).toEqual(["/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika"]);

			const calls = readWranglerCalls(fixture.wranglerLog);
			expect(calls.map((c) => `${c.worker}:${c.args[0]}:${c.configKind}`)).toEqual([
				"pika-edge:deploy:bootstrap",
				"pika-tail:deploy:full",
				"pika-conv:deploy:full",
				"pika-conv:secret:full",
				"pika-edge:secret:full",
				"pika-edge:deploy:full",
			]);

			const bootstrapToml = readFileSync(fixture.bootstrapCopyPath, "utf8");
			expect(bootstrapToml).toContain('PIKA_E0_BOOTSTRAP = "true"');
			expect(bootstrapToml).not.toContain("tail_consumers");
			expect(bootstrapToml).not.toContain('binding = "PIKA_CONV"');
			expect(bootstrapToml).toContain('PIKA_CLOUD_EMERGENCY_DRAIN = "false"');
			expect(bootstrapToml).toContain('PIKA_CLOUD_CONV_INSECURE = "false"');
		},
	);

	it("skips E0 bootstrap when Cloudflare REST API returns HTTP 200 and deploys conv -> edge", async () => {
		const { baseUrl } = await startMockServer((req, res) => {
			if (req.url === "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika") {
				res.writeHead(200, { "content-type": "application/javascript" });
				res.end("// existing worker script\n");
				return;
			}
			if (req.url === CONV_SETTINGS) {
				res.writeHead(200).end(convSettings());
				return;
			}
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.9.1" }));
				return;
			}
			res.writeHead(404).end();
		});

		const fixture = createDeployFixture(renderedOutputs({ enable_cloud_conv: true }));
		const res = await runDeploy(fixture, ["--verify-url", baseUrl], { CLOUDFLARE_API_BASE_URL: baseUrl });
		expect(res.status, res.stdout + res.stderr).toBe(0);

		const calls = readWranglerCalls(fixture.wranglerLog);
		expect(calls.map((c) => `${c.worker}:${c.args.join(" ")}`)).toEqual([
			"pika-conv:deploy --var PIKA_PI_DURABLE_VERSION:1.10.0",
			"pika-edge:deploy",
		]);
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
		const res = await runDeploy(fixture, ["--skip-verify"], { CLOUDFLARE_API_BASE_URL: "http://127.0.0.1:1" });
		expect(res.status).not.toBe(0);
		expect(res.stderr).toContain("network failure");
		expect(readWranglerCalls(fixture.wranglerLog)).toEqual([]);
	});

	it("fails loudly if Terraform outputs are missing or env flags drift from rendered wrangler.toml", async () => {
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
		const res2 = await runDeploy(missingStateFlag, ["--skip-verify"], { PIKA_CLOUD_CONV_INFRA_ENABLED: "true" });
		expect(res2.status).not.toBe(0);
		expect(res2.stderr).toContain("enable_cloud_conv");

		const fEnv = createDeployFixture(renderedOutputs({ enable_cloud_conv: true }));
		const envPairs: Record<string, string>[] = [
			{ PIKA_CLOUD_EMERGENCY_DRAIN: "true" },
			{ PIKA_CLOUD_CONV_INSECURE: "true" },
			{ PIKA_CLOUD_CONV_PAUSE_EXEC: "true" },
			{ PIKA_CLOUD_CONV_DRAIN_MODE: "true" },
			{ PIKA_CLOUD_EMERGENCY_DRAIN: "false", PIKA_CLOUD_CONV_PAUSE_EXEC: "true" },
			{ PIKA_CLOUD_EMERGENCY_DRAIN: "false", PIKA_CLOUD_CONV_DRAIN_MODE: "true" },
		];
		for (const envPair of envPairs) {
			const mismatch = await runDeploy(fEnv, ["--dry-run"], envPair);
			expect(mismatch.status, JSON.stringify(envPair)).not.toBe(0);
			expect(mismatch.stderr, JSON.stringify(envPair)).toContain("config mismatch");

			const edgeOnlyMismatch = await runDeploy(fEnv, ["--edge-only", "--dry-run"], envPair);
			expect(edgeOnlyMismatch.status, `--edge-only ${JSON.stringify(envPair)}`).not.toBe(0);
			expect(edgeOnlyMismatch.stderr, `--edge-only ${JSON.stringify(envPair)}`).toContain("config mismatch");
		}

		// Legacy pause/drain env vars also fail closed if enable_cloud_conv is false in Terraform state.
		const fDisabled = createDeployFixture(renderedOutputs({ enable_cloud_conv: false }));
		const disabledLegacyEnvs: Record<string, string>[] = [
			{ PIKA_CLOUD_CONV_PAUSE_EXEC: "true" },
			{ PIKA_CLOUD_CONV_DRAIN_MODE: "true" },
		];
		for (const legacyEnv of disabledLegacyEnvs) {
			const res = await runDeploy(fDisabled, ["--dry-run"], legacyEnv);
			expect(res.status, JSON.stringify(legacyEnv)).not.toBe(0);
			expect(res.stderr, JSON.stringify(legacyEnv)).toContain("enable_cloud_conv");
		}

		// Legacy pause/drain env vars succeed when rendered wrangler.toml matches with PIKA_CLOUD_EMERGENCY_DRAIN = "true".
		const fDrained = createDeployFixture(renderedOutputs({ enable_cloud_conv: true, pika_cloud_emergency_drain: true }));
		const drainedLegacyEnvs: Record<string, string>[] = [
			{ PIKA_CLOUD_CONV_PAUSE_EXEC: "true" },
			{ PIKA_CLOUD_CONV_DRAIN_MODE: "true" },
			{ PIKA_CLOUD_EMERGENCY_DRAIN: "false", PIKA_CLOUD_CONV_PAUSE_EXEC: "true" },
		];
		for (const legacyEnv of drainedLegacyEnvs) {
			const ok = await runDeploy(fDrained, ["--edge-only", "--dry-run"], legacyEnv);
			expect(ok.status, ok.stdout + ok.stderr).toBe(0);
		}
	});

	it("supports --edge-only leaving workers/pika-conv untouched and derives web dist from --edge-dir", async () => {
		const fixture = createDeployFixture(renderedOutputs({ enable_cloud_conv: true, enable_tail_worker: true }));
		const convSentinel = '# untouched conv wrangler.toml\nname = "pika-conv"\n';
		writeFileSync(path.join(fixture.convDir, "wrangler.toml"), convSentinel, "utf8");

		const res = await runDeploy(fixture, ["--edge-only", "--skip-verify"], {});
		expect(res.status, res.stdout + res.stderr).toBe(0);

		const calls = readWranglerCalls(fixture.wranglerLog);
		expect(calls.map((c) => `${c.worker}:${c.args[0]}:${c.configKind}`)).toEqual(["pika-edge:deploy:full"]);
		expect(readFileSync(path.join(fixture.convDir, "wrangler.toml"), "utf8")).toBe(convSentinel);
		expect(readFileSync(path.join(fixture.edgeDir, "wrangler.toml"), "utf8")).toContain('name = "pika"');

		// --edge-dir without --web-dist-dir derives <checkout>/apps/web/dist.
		const otherCheckout = makeTempDir("pika-other-checkout-");
		const otherEdgeDir = path.join(otherCheckout, "workers", "pika-edge");
		mkdirSync(otherEdgeDir, { recursive: true });
		const missingWeb = await spawnAsync(
			deployEdgeScript,
			[
				"--no-op",
				"--edge-only",
				"--skip-web-build",
				"--skip-verify",
				"--tf-bin",
				fixture.mockTfBin,
				"--tf-dir",
				fixture.tfDir,
				"--edge-dir",
				otherEdgeDir,
			],
			{ env: { ...cleanProcessEnv, CI: "1", PATH: `${fixture.binDir}:${process.env.PATH ?? ""}`, WRANGLER_BIN: fixture.mockWranglerBin } },
		);
		expect(missingWeb.status).not.toBe(0);
		expect(missingWeb.stderr).toContain(path.join(otherCheckout, "apps", "web", "dist"));
	});

	/** Deploys pi-durable 1.10.0 over a pika-conv whose settings request gets this answer. */
	async function deployOver(settings: string, args: string[] = [], status = 200) {
		const { baseUrl } = await startMockServer((req, res) => {
			if (req.url === CONV_SETTINGS) res.writeHead(status).end(settings);
			else res.writeHead(200).end("// ok\n");
		});
		const fixture = createDeployFixture(renderedOutputs({ enable_cloud_conv: true }), { piDurableVersion: "1.10.0" });
		const res = await runDeploy(fixture, ["--skip-verify", ...args], { CLOUDFLARE_API_BASE_URL: baseUrl });
		return { ...res, workers: readWranglerCalls(fixture.wranglerLog).map((c) => c.worker) };
	}

	it("refuses a lower @earendil-works/pi-durable than the deployed one unless --allow-conv-downgrade is passed", async () => {
		const blocked = await deployOver(convSettings("1.11.0"));
		expect(blocked.status).not.toBe(0);
		expect(blocked.stderr).toContain("refusing @earendil-works/pi-durable downgrade (1.11.0 -> 1.10.0)");
		expect(blocked.workers).toEqual([]);

		const allowed = await deployOver(convSettings("1.11.0"), ["--allow-conv-downgrade"]);
		expect(allowed.status, allowed.stdout + allowed.stderr).toBe(0);
		expect(allowed.stderr).toContain("WARNING: --allow-conv-downgrade enabled");
		expect(allowed.workers).toEqual(["pika-conv", "pika-edge"]);
	});

	it.each([
		["equal", "1.10.0"],
		["higher, also where text would sort it lower", "1.9.0"],
		["over a Worker without the variable", undefined],
	])("deploys @earendil-works/pi-durable: %s", async (_label, live) => {
		const run = await deployOver(convSettings(live));
		expect(run.status, run.stdout + run.stderr).toBe(0);
		expect(run.workers).toEqual(["pika-conv", "pika-edge"]);
	});

	it.each([
		["an API error", JSON.stringify({ success: false, errors: [{ code: 10000 }] }), 403],
		["an answer without bindings", "{}", 200],
	])("stops before any deployment when the settings request gives %s", async (_label, settings, status) => {
		const run = await deployOver(settings, [], status);
		expect(run.status).not.toBe(0);
		expect(run.stderr).toContain("Cloudflare Workers REST API probe failed for 'pika-conv'");
		expect(run.workers).toEqual([]);
	});

	it("refuses a first deployment of pika-conv without its secret before it deploys anything", async () => {
		const run = await deployOver(JSON.stringify({ success: false, errors: [{ code: 10007 }] }), [], 404);
		expect(run.status).not.toBe(0);
		expect(run.stderr).toContain("--sync-cloud-conv-secret");
		expect(run.workers).toEqual([]);
	});

	it("refuses when the installed @earendil-works/pi-durable is not the declared one", async () => {
		const fMismatch = createDeployFixture(renderedOutputs({ enable_cloud_conv: true }), { piDurableVersion: "1.11.0" });
		const installedPiDir = path.join(fMismatch.convDir, "node_modules", "@earendil-works", "pi-durable");
		mkdirSync(installedPiDir, { recursive: true });
		writeFileSync(
			path.join(installedPiDir, "package.json"),
			JSON.stringify({ name: "@earendil-works/pi-durable", version: "1.10.0" }),
			"utf8",
		);
		const mismatch = await runDeploy(fMismatch, ["--dry-run"], {});
		expect(mismatch.status).not.toBe(0);
		expect(mismatch.stderr).toContain("@earendil-works/pi-durable version mismatch");
		expect(readWranglerCalls(fMismatch.wranglerLog)).toEqual([]);
	});

	it("fails /api/health verification when expected health version does not match", async () => {
		const { baseUrl } = await startMockServer((req, res) => {
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.9.0" }));
				return;
			}
			res.writeHead(404).end();
		});

		const fixture = createDeployFixture(renderedOutputs({ enable_cloud_conv: true }));
		const res = await runDeploy(fixture, ["--edge-only", "--verify-url", baseUrl, "--expected-health-version", "0.9.1"], {});
		expect(res.status).not.toBe(0);
		expect(res.stderr).toContain("version=0.9.0 expected=0.9.1");
	});

	it("stages prebuilt bundle via --build-only and deploys multi-worker stack via --prebuilt-dir without worker-build", async () => {
		const { baseUrl } = await startMockServer((req, res) => {
			if (req.url === CONV_SETTINGS) {
				res.writeHead(200, { "content-type": "application/json" }).end(convSettings("1.10.0"));
				return;
			}
			res.writeHead(200).end("// existing edge worker\n");
		});
		const fixture = createDeployFixture(renderedOutputs({ enable_cloud_conv: true, enable_tail_worker: true }));
		// Replace mock worker-build with one that writes the expected wasm32 build layout.
		writeFileSync(
			path.join(fixture.binDir, "worker-build"),
			`#!/usr/bin/env bash
set -euo pipefail
mkdir -p build/worker
printf 'export * from "../index.js";\n' > build/worker/shim.mjs
printf 'export default {};\n' > build/index.js
printf 'wasm-bytes' > build/index_bg.wasm
printf '{"type":"module"}\n' > build/package.json
`,
			"utf8",
		);
		chmodSync(path.join(fixture.binDir, "worker-build"), 0o755);
		writeFileSync(path.join(fixture.edgeDir, "Cargo.toml"), '[package]\nname = "pika-edge"\nversion = "0.11.0"\n', "utf8");
		mkdirSync(path.join(fixture.root, "crates", "pika-backend"), { recursive: true });
		writeFileSync(
			path.join(fixture.root, "crates", "pika-backend", "Cargo.toml"),
			'[package]\nname = "pika-backend"\nversion = "0.11.0"\n',
			"utf8",
		);

		const prebuiltOut = path.join(fixture.root, "prebuilt-out");
		const buildRes = await spawnAsync(
			deployEdgeScript,
			[
				"--no-op",
				"--build-only",
				"--skip-web-build",
				"--edge-dir",
				fixture.edgeDir,
				"--web-dist-dir",
				fixture.webDistDir,
				"--prebuilt-out",
				prebuiltOut,
			],
			{
				env: {
					...cleanProcessEnv,
					CI: "1",
					PIKA_REVISION: "1111111222222233333334444444555555566666",
					PATH: `${fixture.binDir}:${process.env.PATH ?? ""}`,
				},
			},
		);
		expect(buildRes.status, buildRes.stdout + buildRes.stderr).toBe(0);
		expect(existsSync(path.join(prebuiltOut, "edge-build", "worker", "shim.mjs"))).toBe(true);
		expect(existsSync(path.join(prebuiltOut, "edge-build", "index_bg.wasm"))).toBe(true);
		expect(existsSync(path.join(prebuiltOut, "edge-build", "package.json"))).toBe(true);
		expect(existsSync(path.join(prebuiltOut, "web-dist", "index.html"))).toBe(true);
		const manifest = JSON.parse(readFileSync(path.join(prebuiltOut, "manifest.json"), "utf8"));
		expect(manifest.formatVersion).toBe(1);
		expect(manifest.revision).toBe("1111111222222233333334444444555555566666");
		expect(manifest.edgeVersion).toBe("0.11.0");
		expect(manifest.backendVersion).toBe("0.11.0");

		// Deploy full multi-worker stack (pika-tail -> pika-conv -> pika-edge) from --prebuilt-dir
		// without worker-build on PATH and with empty edge build/web dist.
		rmSync(path.join(fixture.binDir, "worker-build"));
		rmSync(path.join(fixture.edgeDir, "build"), { recursive: true, force: true });
		rmSync(fixture.webDistDir, { recursive: true, force: true });

		const deployRes = await runDeploy(
			fixture,
			["--skip-verify", "--prebuilt-dir", prebuiltOut, "--expected-health-version", "0.11.0"],
			{
				CLOUDFLARE_API_BASE_URL: baseUrl,
				PIKA_REVISION: "1111111222222233333334444444555555566666",
			},
		);
		expect(deployRes.status, deployRes.stdout + deployRes.stderr).toBe(0);

		const calls = readWranglerCalls(fixture.wranglerLog);
		expect(calls.map((c) => `${c.worker}:${c.args[0]}`)).toEqual([
			"pika-tail:deploy",
			"pika-conv:deploy",
			"pika-edge:deploy",
		]);
		const edgeCall = calls[2]!;
		expect(edgeCall.args).toContain("-c");
		expect(edgeCall.configContent).not.toContain("[build]");
		expect(edgeCall.configContent).not.toContain("worker-build");
		expect(edgeCall.configContent).toContain("[assets]");
		expect(existsSync(path.join(fixture.edgeDir, "build", "index_bg.wasm"))).toBe(true);
		expect(existsSync(path.join(fixture.webDistDir, "index.html"))).toBe(true);
	});

	it("fails closed on invalid --build-only / --prebuilt-dir flag combos, missing files, empty rev, or manifest mismatch", async () => {
		const fixture = createDeployFixture(renderedOutputs({ enable_cloud_conv: false }));
		writeFileSync(path.join(fixture.edgeDir, "Cargo.toml"), '[package]\nname = "pika-edge"\nversion = "0.10.0"\n', "utf8");

		// --build-only without --prebuilt-out
		const noOut = await spawnAsync(deployEdgeScript, ["--no-op", "--build-only"], {
			env: { ...cleanProcessEnv, CI: "1" },
		});
		expect(noOut.status).not.toBe(0);
		expect(noOut.stderr).toContain("--build-only requires --prebuilt-out");

		// --build-only with custom --edge-dir missing crates/pika-backend/Cargo.toml fails closed
		writeFileSync(
			path.join(fixture.binDir, "worker-build"),
			`#!/usr/bin/env bash
set -euo pipefail
mkdir -p build/worker
printf 'export * from "../index.js";\n' > build/worker/shim.mjs
printf 'export default {};\n' > build/index.js
printf 'wasm-bytes' > build/index_bg.wasm
printf '{"type":"module"}\n' > build/package.json
`,
			"utf8",
		);
		chmodSync(path.join(fixture.binDir, "worker-build"), 0o755);
		const missingBackendCargo = await spawnAsync(
			deployEdgeScript,
			[
				"--no-op",
				"--build-only",
				"--skip-web-build",
				"--edge-dir",
				fixture.edgeDir,
				"--web-dist-dir",
				fixture.webDistDir,
				"--prebuilt-out",
				path.join(fixture.root, "out-missing-backend"),
			],
			{
				env: {
					...cleanProcessEnv,
					CI: "1",
					PIKA_REVISION: "abc",
					PATH: `${fixture.binDir}:${process.env.PATH ?? ""}`,
				},
			},
		);
		expect(missingBackendCargo.status).not.toBe(0);
		expect(missingBackendCargo.stderr).toContain("missing crates/pika-backend/Cargo.toml");

		// --prebuilt-dir missing required files
		const incomplete = makeTempDir("pika-incomplete-prebuilt-");
		writeFileSync(
			path.join(incomplete, "manifest.json"),
			JSON.stringify({ formatVersion: 1, revision: "abc", edgeVersion: "0.10.0", backendVersion: "0.10.0" }),
			"utf8",
		);
		const missingFiles = await runDeploy(fixture, ["--edge-only", "--skip-verify", "--prebuilt-dir", incomplete], {
			PIKA_REVISION: "abc",
		});
		expect(missingFiles.status).not.toBe(0);
		expect(missingFiles.stderr).toContain("missing required artifact");

		// Populate required files, then test empty current_rev, revision mismatch, edgeVersion mismatch, and backendVersion mismatch.
		mkdirSync(path.join(incomplete, "edge-build", "worker"), { recursive: true });
		mkdirSync(path.join(incomplete, "web-dist"), { recursive: true });
		writeFileSync(path.join(incomplete, "edge-build", "worker", "shim.mjs"), "export default {};\n", "utf8");
		writeFileSync(path.join(incomplete, "edge-build", "index.js"), "export default {};\n", "utf8");
		writeFileSync(path.join(incomplete, "edge-build", "index_bg.wasm"), "wasm", "utf8");
		writeFileSync(path.join(incomplete, "edge-build", "package.json"), '{"type":"module"}\n', "utf8");
		writeFileSync(path.join(incomplete, "web-dist", "index.html"), "<html></html>\n", "utf8");

		// Empty current_rev (non-git temp edgeDir with unset PIKA_REVISION & GITHUB_SHA) must fail closed.
		const emptyRev = await runDeploy(fixture, ["--edge-only", "--skip-verify", "--prebuilt-dir", incomplete], {
			PIKA_REVISION: "",
			GITHUB_SHA: "",
		});
		expect(emptyRev.status).not.toBe(0);
		expect(emptyRev.stderr).toContain("cannot validate --prebuilt-dir revision");

		const revMismatch = await runDeploy(fixture, ["--edge-only", "--skip-verify", "--prebuilt-dir", incomplete], {
			PIKA_REVISION: "def",
		});
		expect(revMismatch.status).not.toBe(0);
		expect(revMismatch.stderr).toContain("revision mismatch");

		const verMismatch = await runDeploy(
			fixture,
			["--edge-only", "--skip-verify", "--prebuilt-dir", incomplete, "--expected-health-version", "0.11.0"],
			{ PIKA_REVISION: "abc" },
		);
		expect(verMismatch.status).not.toBe(0);
		expect(verMismatch.stderr).toContain("backendVersion mismatch");

		// edgeVersion mismatch against workers/pika-edge/Cargo.toml must fail closed.
		writeFileSync(
			path.join(incomplete, "manifest.json"),
			JSON.stringify({ formatVersion: 1, revision: "abc", edgeVersion: "0.9.9", backendVersion: "0.10.0" }),
			"utf8",
		);
		const edgeVerMismatch = await runDeploy(
			fixture,
			["--edge-only", "--skip-verify", "--prebuilt-dir", incomplete, "--expected-health-version", "0.10.0"],
			{ PIKA_REVISION: "abc" },
		);
		expect(edgeVerMismatch.status).not.toBe(0);
		expect(edgeVerMismatch.stderr).toContain("edgeVersion mismatch");

		expect(readWranglerCalls(fixture.wranglerLog)).toEqual([]);
	});
});

describe("Old conversation history R2 binding and subrequest limit", () => {
	it("binds PIKA_HISTORY to the objects bucket and allows 100,000 subrequests in workers/pika-conv/wrangler.toml", () => {
		const convToml = readFileSync(path.join(repoRoot, "workers", "pika-conv", "wrangler.toml"), "utf8");
		expect(convToml).toContain('[[r2_buckets]]\nbinding = "PIKA_HISTORY"\nbucket_name = "pika-objects"');
		expect(convToml).toMatch(/\[limits\][^[]*cpu_ms = 300000[^[]*subrequests = 100000/);
	});

	it("declares PIKA_HISTORY as an optional R2 bucket in the ConversationDO Env", () => {
		const types = readFileSync(path.join(repoRoot, "workers", "pika-conv", "src", "types.ts"), "utf8");
		expect(types).toMatch(/interface Env \{[\s\S]*?PIKA_HISTORY\?: R2Bucket;/);
	});

	it("passes the objects bucket name into the pika-conv Terraform template", () => {
		const outputsTf = readFileSync(path.join(tfDir, "outputs.tf"), "utf8");
		const convBlock = outputsTf.slice(outputsTf.indexOf('output "conv_wrangler_toml"'), outputsTf.indexOf('output "docs_wrangler_toml"'));
		expect(convBlock).toContain("r2_bucket_name          = cloudflare_r2_bucket.objects.name");
		expect(convBlock).toContain('templatefile("${path.module}/templates/conv-wrangler.toml.tftpl"');
	});

	it("renders the PIKA_HISTORY binding and 100,000 subrequest limit in conv-wrangler.toml.tftpl", () => {
		const tpl = readFileSync(path.join(tfDir, "templates", "conv-wrangler.toml.tftpl"), "utf8");
		const rendered = renderTerraformTemplate(tpl, defaultConvTemplateVars());
		expect(rendered).toContain('[[r2_buckets]]\nbinding = "PIKA_HISTORY"\nbucket_name = "pika-objects"');
		expect(rendered).toContain("[limits]\ncpu_ms = 300000\nsubrequests = 100000");
	});

	it("renders a custom objects bucket name for PIKA_HISTORY", () => {
		const tpl = readFileSync(path.join(tfDir, "templates", "conv-wrangler.toml.tftpl"), "utf8");
		const rendered = renderTerraformTemplate(tpl, defaultConvTemplateVars({ r2_bucket_name: "custom-chat-objects" }));
		expect(rendered).toContain('binding = "PIKA_HISTORY"\nbucket_name = "custom-chat-objects"');
		expect(rendered).not.toContain('binding = "PIKA_HISTORY"\nbucket_name = "pika-objects"');
	});

	it("keeps the binding in the documents-enabled rendering without extra blank lines", () => {
		const tpl = readFileSync(path.join(tfDir, "templates", "conv-wrangler.toml.tftpl"), "utf8");
		const rendered = renderTerraformTemplate(tpl, defaultConvTemplateVars({ enable_documents: true }));
		expect(rendered).toContain('[[services]]\nbinding = "PIKA_DOCS"\nservice = "pika-docs"');
		expect(rendered).toContain('[[r2_buckets]]\nbinding = "PIKA_HISTORY"\nbucket_name = "pika-objects"');
		expect(rendered).toContain("subrequests = 100000");
		expect(rendered).not.toContain("\n\n\n");
	});

	it("deploy-edge.sh requires PIKA_HISTORY in the Terraform-rendered conv wrangler.toml", () => {
		const script = readFileSync(deployEdgeScript, "utf8");
		expect(script).toContain("grep -q 'PIKA_HISTORY'");
		expect(script).toContain("ConversationDO/PIKA_EDGE/PIKA_HISTORY bindings");
		expect(script).toContain("run 'terraform apply' first: the PIKA_HISTORY binding comes from a Terraform output");
	});

	it("stops a deployment whose rendered conv wrangler.toml lacks the PIKA_HISTORY binding", async () => {
		const edgeTpl = readFileSync(path.join(tfDir, "templates", "wrangler.toml.tftpl"), "utf8");
		const convTpl = readFileSync(path.join(tfDir, "templates", "conv-wrangler.toml.tftpl"), "utf8");
		const renderedConv = renderTerraformTemplate(convTpl, defaultConvTemplateVars()).replace(
			'[[r2_buckets]]\nbinding = "PIKA_HISTORY"\nbucket_name = "pika-objects"\n',
			"",
		);
		expect(renderedConv).not.toContain("PIKA_HISTORY");
		const fixture = createDeployFixture({
			wrangler_toml: renderTerraformTemplate(
				edgeTpl,
				defaultEdgeTemplateVars({
					enable_cloud_conv: true,
					cloud_queue_name: "pika-cloud-jobs",
					cloud_dlq_name: "pika-cloud-jobs-dlq",
				}),
			),
			conv_wrangler_toml: renderedConv,
			enable_cloud_conv: "true",
			worker_name: "pika",
			conv_worker_name: "pika-conv",
			cloud_queue_name: "pika-cloud-jobs",
			cloud_dlq_name: "pika-cloud-jobs-dlq",
			r2_bucket_name: "pika-objects",
			custom_domain_hostname: null,
			workers_dev: "true",
		});
		const res = await spawnAsync(
			deployEdgeScript,
			[
				"--no-op",
				"--dry-run",
				"--skip-web-build",
				"--skip-verify",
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
			],
			{
				env: {
					...cleanProcessEnv,
					CI: "1",
					PATH: `${fixture.binDir}:${process.env.PATH ?? ""}`,
					WRANGLER_BIN: fixture.mockWranglerBin,
					CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
					CLOUDFLARE_API_TOKEN: "cf-test-token",
				},
			},
		);
		expect(res.status, res.stdout + res.stderr).not.toBe(0);
		expect(res.stderr).toContain("PIKA_HISTORY");
		expect(res.stderr).toContain("terraform apply");
		expect(readWranglerCalls(fixture.wranglerLog)).toEqual([]);
	}, 30_000);

	it("deploys a conv wrangler.toml that carries both the PIKA_HISTORY binding and the subrequest limit", async () => {
		const edgeTpl = readFileSync(path.join(tfDir, "templates", "wrangler.toml.tftpl"), "utf8");
		const convTpl = readFileSync(path.join(tfDir, "templates", "conv-wrangler.toml.tftpl"), "utf8");
		const { baseUrl } = await startMockServer((req, res) => {
			if (req.url?.endsWith("/settings")) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						success: true,
						errors: [],
						result: { bindings: [{ type: "plain_text", name: "PIKA_BASE_PATH", text: "/" }] },
					}),
				);
				return;
			}
			if (req.url?.includes("/workers/scripts/")) {
				res.writeHead(200, { "content-type": "application/javascript" });
				res.end("// existing worker script\n");
				return;
			}
			res.writeHead(404).end();
		});
		const fixture = createDeployFixture({
			wrangler_toml: renderTerraformTemplate(
				edgeTpl,
				defaultEdgeTemplateVars({
					enable_cloud_conv: true,
					cloud_queue_name: "pika-cloud-jobs",
					cloud_dlq_name: "pika-cloud-jobs-dlq",
				}),
			),
			conv_wrangler_toml: renderTerraformTemplate(convTpl, defaultConvTemplateVars()),
			enable_cloud_conv: "true",
			worker_name: "pika",
			conv_worker_name: "pika-conv",
			cloud_queue_name: "pika-cloud-jobs",
			cloud_dlq_name: "pika-cloud-jobs-dlq",
			r2_bucket_name: "pika-objects",
			custom_domain_hostname: null,
			workers_dev: "true",
		});
		const res = await spawnAsync(
			deployEdgeScript,
			[
				"--no-op",
				"--skip-web-build",
				"--skip-verify",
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
			],
			{
				env: {
					...cleanProcessEnv,
					CI: "1",
					PATH: `${fixture.binDir}:${process.env.PATH ?? ""}`,
					WRANGLER_BIN: fixture.mockWranglerBin,
					CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
					CLOUDFLARE_API_TOKEN: "cf-test-token",
					CLOUDFLARE_API_BASE_URL: baseUrl,
				},
			},
		);
		expect(res.status, res.stdout + res.stderr).toBe(0);
		const convDeploy = readWranglerCalls(fixture.wranglerLog).find((c) => c.worker === "pika-conv" && c.args[0] === "deploy");
		expect(convDeploy?.configContent).toContain('[[r2_buckets]]\nbinding = "PIKA_HISTORY"\nbucket_name = "pika-objects"');
		expect(convDeploy?.configContent).toContain("subrequests = 100000");
	}, 30_000);

	it("leaves the PIKA_HISTORY binding out of the edge wrangler.toml", () => {
		const edgeTpl = readFileSync(path.join(tfDir, "templates", "wrangler.toml.tftpl"), "utf8");
		const rendered = renderTerraformTemplate(
			edgeTpl,
			defaultEdgeTemplateVars({
				enable_cloud_conv: true,
				cloud_queue_name: "pika-cloud-jobs",
				cloud_dlq_name: "pika-cloud-jobs-dlq",
			}),
		);
		expect(rendered).toContain('binding = "PIKA_OBJECTS"');
		expect(rendered).not.toContain("PIKA_HISTORY");
	});
});

describe("CI/CD workflows and COMPATIBILITY.md RFC-010 contract", () => {
	it("pins wrangler@4.176.2 and enforces pika-conv bundle, script, and Terraform checks in CI & deploy workflows", () => {
		const ciYml = readFileSync(path.join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
		const deployYml = readFileSync(path.join(repoRoot, ".github", "workflows", "deploy-cloudflare.yml"), "utf8");
		const releaseYml = readFileSync(path.join(repoRoot, ".github", "workflows", "release.yml"), "utf8");
		const tfReadme = readFileSync(path.join(tfDir, "README.md"), "utf8");

		expect(ciYml).toContain('WRANGLER_VERSION: "4.176.2"');
		expect(ciYml).toContain("pika-conv:");
		expect(ciYml).toContain("pnpm --dir workers/pika-conv install --ignore-workspace --frozen-lockfile");
		expect(ciYml).toContain("wrangler deploy --dry-run --outdir");
		expect(ciYml).toContain("64 * 1024 * 1024");
		expect(ciYml).toContain("@silvia-odwyer/photon");
		expect(ciYml).toContain("@earendil-works/pi-images");
		expect(ciYml).toContain("scripts/deploy-edge.sh");
		expect(ciYml).toContain("terraform -chdir=deploy/terraform validate");

		const drainExpr =
			"${{ vars.PIKA_CLOUD_EMERGENCY_DRAIN == 'true' || vars.PIKA_CLOUD_CONV_DRAIN_MODE == 'true' || vars.PIKA_CLOUD_CONV_PAUSE_EXEC == 'true' }}";
		const enableExpr =
			"${{ vars.PIKA_CLOUD_CONV_INFRA_ENABLED == 'true' || vars.PIKA_CLOUD_CONV_ENABLED == 'true' || vars.PIKA_CLOUD_EMERGENCY_DRAIN == 'true' || vars.PIKA_CLOUD_CONV_DRAIN_MODE == 'true' || vars.PIKA_CLOUD_CONV_PAUSE_EXEC == 'true' }}";

		expect(deployYml).toContain('WRANGLER_VERSION: "4.176.2"');
		expect(deployYml).toContain(`TF_VAR_enable_cloud_conv: ${enableExpr}`);
		expect(deployYml).toContain(`TF_VAR_pika_cloud_emergency_drain: ${drainExpr}`);
		expect(deployYml).toContain(`TARGET_ENABLE_CLOUD_CONV: ${enableExpr}`);
		expect(deployYml).toContain(`TARGET_PIKA_CLOUD_EMERGENCY_DRAIN: ${drainExpr}`);
		expect(deployYml).toContain("TF_VAR_pika_cloud_conv_insecure: ${{ vars.PIKA_CLOUD_CONV_INSECURE == 'true' }}");
		expect(deployYml).toContain("confirm_disable_cloud_conv:");
		expect(deployYml).toContain("Refusing to disable already-enabled live Cloud Conversations flag(s)");
		expect(deployYml).toContain('"PIKA_CLOUD_EMERGENCY_DRAIN:TARGET_PIKA_CLOUD_EMERGENCY_DRAIN"');
		expect(deployYml).toContain('"PIKA_CLOUD_CONV_DRAIN_MODE:TARGET_PIKA_CLOUD_EMERGENCY_DRAIN"');
		expect(deployYml).toContain('"PIKA_CLOUD_CONV_PAUSE_EXEC:TARGET_PIKA_CLOUD_EMERGENCY_DRAIN"');
		expect(deployYml).toContain("sync_cloud_conv_secret:");
		expect(deployYml).toContain("--sync-cloud-conv-secret");
		expect(deployYml).toContain(`PIKA_CLOUD_CONV_INFRA_ENABLED: ${enableExpr}`);
		expect(deployYml).toContain(`PIKA_CLOUD_EMERGENCY_DRAIN: ${drainExpr}`);
		expect(deployYml).toContain("pnpm --dir workers/pika-conv install --ignore-workspace --frozen-lockfile");
		expect(deployYml).toContain("- workers/pika-conv/**");
		expect(deployYml).toContain("--expected-health-version");

		expect(
			deployYml.match(
				/TF_VAR_enable_cloud_conv: \$\{\{ vars\.PIKA_CLOUD_CONV_INFRA_ENABLED == 'true' \|\| vars\.PIKA_CLOUD_CONV_ENABLED == 'true' \|\| vars\.PIKA_CLOUD_EMERGENCY_DRAIN == 'true' \|\| vars\.PIKA_CLOUD_CONV_DRAIN_MODE == 'true' \|\| vars\.PIKA_CLOUD_CONV_PAUSE_EXEC == 'true' \}\}/g,
			)?.length,
		).toBe(3);
		expect(
			deployYml.match(
				/TF_VAR_pika_cloud_emergency_drain: \$\{\{ vars\.PIKA_CLOUD_EMERGENCY_DRAIN == 'true' \|\| vars\.PIKA_CLOUD_CONV_DRAIN_MODE == 'true' \|\| vars\.PIKA_CLOUD_CONV_PAUSE_EXEC == 'true' \}\}/g,
			)?.length,
		).toBe(3);
		expect(deployYml.match(/TF_VAR_pika_cloud_conv_insecure:/g)?.length).toBe(3);
		expect(deployYml).not.toContain("TF_VAR_pika_cloud_conv_enabled");
		expect(deployYml).not.toContain("TF_VAR_pika_cloud_conv_accept_new");
		expect(deployYml).not.toContain("TF_VAR_pika_cloud_conv_pause_exec");
		expect(deployYml).not.toContain("TF_VAR_pika_cloud_conv_drain_mode");

		expect(tfReadme).toContain("order=id&includeSealed=true");
		expect(tfReadme).toContain("wrangler secret put PIKA_CLOUD_CONV_SECRET");

		expect(releaseYml).toContain('"workers/pika-conv/package.json"');
	});

	it("Astra 6.3 P1-5: deploy-cloudflare.yml guard refuses lifting live legacy PIKA_CLOUD_CONV_DRAIN_MODE or PIKA_CLOUD_CONV_PAUSE_EXEC from Terraform state", () => {
		const deployYml = readFileSync(path.join(repoRoot, ".github", "workflows", "deploy-cloudflare.yml"), "utf8");
		const guardStepMatch =
			/- name: Guard against accidental Cloud Conversations disablement[\s\S]*?run: \|\n([\s\S]*?)\n\s+- name: Terraform plan and apply/.exec(
				deployYml,
			);
		expect(guardStepMatch).not.toBeNull();
		const guardScript = guardStepMatch![1]!
			.split("\n")
			.map((line) => line.replace(/^ {10}/, ""))
			.join("\n");

		const runGuard = (liveToml: string, env: Record<string, string>) => {
			const dir = makeTempDir("pika-ci-guard-");
			const binDir = path.join(dir, "bin");
			mkdirSync(binDir, { recursive: true });
			const outputsPath = path.join(dir, "outputs.json");
			writeFileSync(
				outputsPath,
				JSON.stringify({
					enable_cloud_conv: "true",
					enable_documents: "false",
					wrangler_toml: liveToml,
				}),
				"utf8",
			);
			const mockTf = path.join(binDir, "terraform");
			writeFileSync(
				mockTf,
				`#!/usr/bin/env node
const fs = require("node:fs");
const outs = JSON.parse(fs.readFileSync(${JSON.stringify(outputsPath)}, "utf8"));
const key = process.argv[process.argv.length - 1];
if (!Object.prototype.hasOwnProperty.call(outs, key)) process.exit(1);
process.stdout.write(String(outs[key]));
`,
				"utf8",
			);
			chmodSync(mockTf, 0o755);
			const scriptPath = path.join(dir, "guard.sh");
			writeFileSync(scriptPath, `#!/usr/bin/env bash\nset -euo pipefail\n${guardScript}\n`, "utf8");
			return spawnSync("bash", [scriptPath], {
				env: {
					...cleanProcessEnv,
					PATH: `${binDir}:${process.env.PATH ?? ""}`,
					TF_DIR: dir,
					CONFIRM_DISABLE_CLOUD_CONV: "false",
					TARGET_ENABLE_CLOUD_CONV: "true",
					TARGET_PIKA_CLOUD_EMERGENCY_DRAIN: "false",
					TARGET_PIKA_CLOUD_CONV_INSECURE: "false",
					TARGET_ENABLE_DOCUMENTS: "false",
					...env,
				},
				encoding: "utf8",
			});
		};

		for (const legacyKey of ["PIKA_CLOUD_CONV_DRAIN_MODE", "PIKA_CLOUD_CONV_PAUSE_EXEC", "PIKA_CLOUD_EMERGENCY_DRAIN"]) {
			const liveToml = `[vars]\n${legacyKey} = "true"\n`;
			const blocked = runGuard(liveToml, { TARGET_PIKA_CLOUD_EMERGENCY_DRAIN: "false" });
			expect(blocked.status, `${legacyKey} must be blocked when target drain is false`).not.toBe(0);
			expect(blocked.stdout + blocked.stderr).toContain(legacyKey);

			const preserved = runGuard(liveToml, { TARGET_PIKA_CLOUD_EMERGENCY_DRAIN: "true" });
			expect(preserved.status, `${legacyKey} must pass when target emergency drain is true: ${preserved.stderr}`).toBe(0);

			const confirmed = runGuard(liveToml, {
				TARGET_PIKA_CLOUD_EMERGENCY_DRAIN: "false",
				CONFIRM_DISABLE_CLOUD_CONV: "true",
			});
			expect(confirmed.status, `${legacyKey} must pass with confirm_disable_cloud_conv=true: ${confirmed.stderr}`).toBe(0);
		}
	}, 30_000);

	it("Astra 6.3 P1-5: local v0.10.0 terraform.tfvars with pika_cloud_conv_pause_exec or pika_cloud_conv_drain_mode keeps PIKA_CLOUD_EMERGENCY_DRAIN = true", () => {
		const terraform = ["terraform", "tofu"].find((bin) => spawnSync(bin, ["version"]).error === undefined);
		if (!terraform) return;

		const verOut = spawnSync(terraform, ["version"], { encoding: "utf8" }).stdout;
		const verMatch = /(?:Terraform|OpenTofu) v(\d+)\.(\d+)/.exec(verOut);
		const supportsCrossVarValidation =
			verMatch !== null && (Number(verMatch[1]) > 1 || (Number(verMatch[1]) === 1 && Number(verMatch[2]) >= 9));

		const dir = makeTempDir("pika-tf-legacy-tfvars-");
		const variablesTf = readFileSync(path.join(tfDir, "variables.tf"), "utf8");
		const mainTf = readFileSync(path.join(tfDir, "main.tf"), "utf8");
		const outputsTf = readFileSync(path.join(tfDir, "outputs.tf"), "utf8");
		const localsBlock = /^locals \{[\s\S]*?\n\}\n/m.exec(mainTf)?.[0] ?? "";
		const objectsBlock = /resource "cloudflare_r2_bucket" "objects" \{[\s\S]*?\n\}\n/.exec(mainTf)?.[0] ?? "";
		const wranglerOutputBlock = /output "wrangler_toml" \{[\s\S]*?\n\}\n/.exec(outputsTf)?.[0] ?? "";
		expect(localsBlock).not.toBe("");
		expect(objectsBlock).not.toBe("");
		expect(wranglerOutputBlock).not.toBe("");

		const varsSource = supportsCrossVarValidation
			? variablesTf
			: variablesTf.replace(
					/(variable "pika_cloud_(?:emergency_drain|conv_drain_mode|conv_pause_exec|conv_insecure)" \{[\s\S]*?)\n\s*validation \{[\s\S]*?\n {2}\}\n\}/g,
					"$1\n}",
				);
		writeFileSync(path.join(dir, "variables.tf"), varsSource);
		writeFileSync(
			path.join(dir, "main.tf"),
			`${localsBlock}\n${objectsBlock
				.replace('"cloudflare_r2_bucket"', '"terraform_data"')
				.replace(/^ {2}(account_id|name|location) .*\n/gm, "")
				.replace(/^ {4}ignore_changes.*\n/m, "")}`,
		);
		writeFileSync(
			path.join(dir, "outputs.tf"),
			wranglerOutputBlock
				.replace(/\$\{path\.module\}\/templates\/wrangler\.toml\.tftpl/, path.join(tfDir, "templates", "wrangler.toml.tftpl"))
				.replace("cloudflare_r2_bucket.objects.name", "var.r2_bucket_name")
				.replace("cloudflare_r2_bucket.objects_preview[0].name", "var.r2_preview_bucket_name")
				.replace("cloudflare_queue.jobs.queue_name", "var.queue_name")
				.replace("cloudflare_queue.jobs_dlq.queue_name", "var.dlq_name")
				.replace("cloudflare_queue.cloud_jobs[0].queue_name", "var.cloud_queue_name")
				.replace("cloudflare_queue.cloud_jobs_dlq[0].queue_name", "var.cloud_dlq_name"),
		);

		execFileSync(terraform, [`-chdir=${dir}`, "init", "-backend=false", "-input=false"], { stdio: "pipe" });

		const applyTfvars = (tfvarsContent: string, extraVars: string[] = []) => {
			writeFileSync(path.join(dir, "terraform.tfvars"), `account_id = "${"0".repeat(32)}"\n${tfvarsContent}\n`, "utf8");
			const apply = spawnSync(
				terraform,
				[`-chdir=${dir}`, "apply", "-auto-approve", "-input=false", "-no-color", ...extraVars],
				{ encoding: "utf8" },
			);
			return {
				status: apply.status,
				stderr: apply.stderr,
				wranglerToml:
					apply.status === 0
						? execFileSync(terraform, [`-chdir=${dir}`, "output", "-raw", "wrangler_toml"], { encoding: "utf8" })
						: "",
			};
		};

		// Legacy v0.10.0 terraform.tfvars with pika_cloud_conv_pause_exec = true keeps emergency drain active
		// even when pika_cloud_emergency_drain is omitted or explicitly false.
		for (const legacyFlag of ["pika_cloud_conv_pause_exec", "pika_cloud_conv_drain_mode"]) {
			const res = applyTfvars(`enable_cloud_conv = true\n${legacyFlag} = true`);
			expect(res.status, res.stderr).toBe(0);
			expect(res.wranglerToml).toContain('binding = "PIKA_CONV"');
			expect(res.wranglerToml).toContain('PIKA_CLOUD_EMERGENCY_DRAIN = "true"');
			expect(res.wranglerToml).not.toContain("PIKA_CLOUD_CONV_PAUSE_EXEC");
			expect(res.wranglerToml).not.toContain("PIKA_CLOUD_CONV_DRAIN_MODE");

			const resWithFalseEnv = applyTfvars(`enable_cloud_conv = true\n${legacyFlag} = true`, [
				"-var=pika_cloud_emergency_drain=false",
			]);
			expect(resWithFalseEnv.status, resWithFalseEnv.stderr).toBe(0);
			expect(resWithFalseEnv.wranglerToml).toContain('PIKA_CLOUD_EMERGENCY_DRAIN = "true"');

			// Fail closed when enable_cloud_conv = false.
			const invalid = applyTfvars(`enable_cloud_conv = false\n${legacyFlag} = true`);
			expect(invalid.status).not.toBe(0);
		}
	}, 120_000);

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
