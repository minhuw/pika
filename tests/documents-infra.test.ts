import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const tfDir = path.join(repoRoot, "deploy", "terraform");
const read = (...parts: string[]) => readFileSync(path.join(repoRoot, ...parts), "utf8");

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function makeTempDir(): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pika-documents-infra-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

type Vars = Record<string, string | number | boolean | null>;

/** The part of Terraform's template language that `deploy/terraform/templates` uses. */
function render(name: string, vars: Vars): string {
	const value = (key: string) => {
		if (!Object.hasOwn(vars, key)) throw new Error(`missing template variable ${key}`);
		return vars[key];
	};
	const evalBoolExpr = (expr: string) =>
		expr.split(" && ").every((rawTerm) => {
			const term = rawTerm.trim();
			return term.startsWith("!") ? !value(term.slice(1)) : Boolean(value(term));
		});
	return readFileSync(path.join(tfDir, "templates", name), "utf8")
		.replace(/%\{ if (\w+)( != null| != "")? \}([\s\S]*?)%\{ endif \}/g, (_all, key: string, _test, body: string) => (value(key) ? body : ""))
		.replace(/\$\{([^}]+)\}/g, (_all, expression: string) => {
			const ternary = /^jsonencode\((!?\w+(?: && !?\w+)*) \? "true" : "false"\)$/.exec(expression);
			if (ternary) return JSON.stringify(String(evalBoolExpr(ternary[1]!)));
			const encoded = /^jsonencode\((\w+)\)$/.exec(expression);
			if (encoded) return JSON.stringify(value(encoded[1]!));
			const plain = /^(\w+)$/.exec(expression);
			if (plain) return String(value(plain[1]!));
			throw new Error(`unsupported template expression ${expression}`);
		});
}

const edgeVars: Vars = {
	worker_name: "pika",
	compatibility_date: "2025-09-06",
	workers_dev: false,
	r2_bucket_name: "pika-objects",
	r2_preview_bucket_name: null,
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
	cloud_queue_name: "pika-cloud-jobs",
	cloud_dlq_name: "pika-cloud-jobs-dlq",
	pika_cloud_emergency_drain: false,
	pika_cloud_conv_insecure: false,
	enable_documents: false,
	docs_worker_name: "pika-docs",
};
const convVars: Vars = {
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
};
const docsVars: Vars = { docs_worker_name: "pika-docs", docs_compatibility_date: "2026-10-01", documents_bucket_name: "pika-documents", worker_name: "pika", pika_base_path: "/" };
const binding = '[[services]]\nbinding = "PIKA_DOCS"\nservice = "pika-docs"\n';
const settings = (toml: string) => toml.split("\n").filter((line) => line && !line.startsWith("#"));

describe("documents in Terraform", () => {
	it("is off by default, and then nothing in the Edge and Conv files mentions it", () => {
		expect(read("deploy", "terraform", "variables.tf")).toMatch(/variable "enable_documents" \{[^}]*default\s+= false/);
		expect(render("wrangler.toml.tftpl", edgeVars)).not.toMatch(/docs/i);
		expect(render("wrangler.toml.tftpl", { ...edgeVars, enable_cloud_conv: true })).not.toMatch(/docs/i);
		expect(render("conv-wrangler.toml.tftpl", convVars)).not.toMatch(/docs/i);
	});

	it("binds Edge and Conv to the documents Worker when on", () => {
		for (const enable_cloud_conv of [false, true]) {
			const edge = render("wrangler.toml.tftpl", { ...edgeVars, enable_cloud_conv, enable_documents: true });
			expect(edge).toContain(`\n\n${binding}\n[limits]`);
			expect(edge.slice(edge.indexOf("[vars]"))).toContain('\nPIKA_DOCS_ENABLED = "true"\n');
			expect(edge).toContain("# - PIKA_DOCS_SECRET ");
			expect(edge).not.toContain("\n\n\n");
		}
		const conv = render("conv-wrangler.toml.tftpl", { ...convVars, enable_documents: true });
		expect(conv).toContain(`\n\n${binding}\n# Old chat history`);
		expect(conv).not.toContain("\n\n\n");
		expect(conv).toContain("# - PIKA_DOCS_SECRET ");
	});

	it("renders the same documents Worker as its wrangler.toml.example", () => {
		expect(settings(render("docs-wrangler.toml.tftpl", docsVars))).toEqual(settings(read("workers", "pika-docs", "wrangler.toml.example")));
	});

	it("keeps the manual configuration files off", () => {
		expect(settings(read("workers", "pika-edge", "wrangler.toml.example")).filter((line) => line.includes("DOCS"))).toEqual(['PIKA_DOCS_ENABLED = "false"']);
		const conv = read("workers", "pika-conv", "wrangler.toml");
		expect(settings(conv).join("\n")).not.toContain("DOCS");
		expect(conv).toContain('# binding = "PIKA_DOCS"');
		expect(conv).toContain("# - PIKA_DOCS_SECRET ");
	});

	it("binds the documents Worker to the raster Worker under the name that one has", () => {
		const [, name] = /^name = (".+")$/m.exec(read("workers", "pika-raster", "wrangler.toml.example"))!;
		expect(render("docs-wrangler.toml.tftpl", docsVars)).toContain(`[[services]]\nbinding = "PIKA_RASTER"\nservice = ${name}\n`);
	});

	it("gives the documents Worker the PIKA_EDGE return Service Binding and PIKA_BASE_PATH", () => {
		expect(render("docs-wrangler.toml.tftpl", docsVars)).toContain('[[services]]\nbinding = "PIKA_EDGE"\nservice = "pika"\n');
		expect(read("workers", "pika-docs", "wrangler.toml.example")).toContain('[[services]]\nbinding = "PIKA_EDGE"\nservice = "pika"\n');
		expect(render("docs-wrangler.toml.tftpl", docsVars)).toContain('[vars]\nPIKA_BASE_PATH = "/"\n');
		expect(render("docs-wrangler.toml.tftpl", { ...docsVars, pika_base_path: "/pika" })).toContain('[vars]\nPIKA_BASE_PATH = "/pika"\n');
		expect(read("deploy", "terraform", "outputs.tf")).toContain("pika_base_path          = var.pika_base_path");
	});

	it("creates the bucket only when on and refuses names that collide", () => {
		const main = read("deploy", "terraform", "main.tf");
		const bucket = /resource "cloudflare_r2_bucket" "documents" \{[\s\S]*?\n\}\n/.exec(main)?.[0] ?? "";
		expect(bucket).toMatch(/count = var\.enable_documents \? 1 : 0/);

		const terraform = ["terraform", "tofu"].find((bin) => spawnSync(bin, ["version"]).error === undefined);
		if (!terraform) return;
		// The real preconditions and validations of the variables they use, without the Cloudflare provider.
		const dir = makeTempDir();
		const used = new Set([...bucket.matchAll(/var\.(\w+)/g)].map((match) => match[1]!));
		const variables = read("deploy", "terraform", "variables.tf").match(/variable "\w+" \{[\s\S]*?\n\}\n/g) ?? [];
		writeFileSync(path.join(dir, "variables.tf"), variables.filter((block) => used.has(/"(\w+)"/.exec(block)![1]!)).join("\n"));
		writeFileSync(
			path.join(dir, "main.tf"),
			bucket
				.replace('"cloudflare_r2_bucket"', '"terraform_data"')
				.replace(/^ {2}(account_id|name|location) .*\n/gm, "")
				.replace(/^ {4}ignore_changes.*\n/m, ""),
		);
		execFileSync(terraform, [`-chdir=${dir}`, "init", "-backend=false", "-input=false"], { stdio: "pipe" });
		const plan = (vars: Record<string, string>) => {
			const args = Object.entries({ account_id: "0".repeat(32), ...vars }).map(([key, value]) => `-var=${key}=${value}`);
			const { status, stderr } = spawnSync(terraform, [`-chdir=${dir}`, "plan", "-input=false", "-no-color", ...args], { encoding: "utf8" });
			return { status, stderr: stderr.replace(/[│\s]+/g, " ") };
		};
		expect(plan({})).toEqual({ status: 0, stderr: "" });
		expect(plan({ enable_documents: "true", enable_cloud_conv: "true", enable_tail_worker: "true" })).toEqual({ status: 0, stderr: "" });
		for (const vars of [
			{ docs_worker_name: "pika" },
			{ docs_worker_name: "pika-conv", enable_cloud_conv: "true" },
			{ docs_worker_name: "pika-tail", enable_tail_worker: "true" },
		] as Array<Record<string, string>>) {
			expect(plan({ enable_documents: "true", ...vars }).stderr).toContain("docs_worker_name must differ from");
		}
		for (const documents_bucket_name of ["pika-objects", "pika-objects-preview"]) {
			expect(plan({ enable_documents: "true", documents_bucket_name }).stderr).toContain("documents_bucket_name must differ from");
		}
		expect(plan({ docs_worker_name: "Pika_Docs" }).stderr).toContain("docs_worker_name must be 1-63");
	}, 120_000);

	it("derives Cloud Conversations availability from PIKA_CONV binding and consolidated emergency drain flag", () => {
		const unbound = render("wrangler.toml.tftpl", edgeVars);
		expect(unbound).not.toContain('binding = "PIKA_CONV"');
		expect(unbound).not.toContain("PIKA_CLOUD_CONV_ENABLED");
		expect(unbound).not.toContain("PIKA_CLOUD_CONV_ACCEPT_NEW");
		expect(unbound).not.toContain("PIKA_CLOUD_CONV_PAUSE_EXEC");
		expect(unbound).not.toContain("PIKA_CLOUD_CONV_DRAIN_MODE");
		expect(unbound).toContain('PIKA_CLOUD_EMERGENCY_DRAIN = "false"');
		expect(unbound).toContain('PIKA_CLOUD_CONV_INSECURE = "false"');

		// Setting enable_cloud_conv = true attaches PIKA_CONV with emergency drain false.
		const boundDefault = render("wrangler.toml.tftpl", {
			...edgeVars,
			enable_cloud_conv: true,
		});
		expect(boundDefault).toContain('binding = "PIKA_CONV"');
		expect(boundDefault).toContain('PIKA_CLOUD_EMERGENCY_DRAIN = "false"');
		expect(boundDefault).toContain('PIKA_CLOUD_CONV_INSECURE = "false"');

		// Consolidated emergency drain keeps PIKA_CONV bound and sets PIKA_CLOUD_EMERGENCY_DRAIN = "true".
		const boundDrain = render("wrangler.toml.tftpl", {
			...edgeVars,
			enable_cloud_conv: true,
			pika_cloud_emergency_drain: true,
		});
		expect(boundDrain).toContain('binding = "PIKA_CONV"');
		expect(boundDrain).toContain('PIKA_CLOUD_EMERGENCY_DRAIN = "true"');

		const boundInsecure = render("wrangler.toml.tftpl", {
			...edgeVars,
			enable_cloud_conv: true,
			pika_cloud_conv_insecure: true,
		});
		expect(boundInsecure).toContain('PIKA_CLOUD_EMERGENCY_DRAIN = "false"');
		expect(boundInsecure).toContain('PIKA_CLOUD_CONV_INSECURE = "true"');

		const variablesTf = read("deploy", "terraform", "variables.tf");
		expect(variablesTf).toContain("!var.pika_cloud_emergency_drain || var.enable_cloud_conv");
		expect(variablesTf).toContain("!var.pika_cloud_conv_drain_mode || var.enable_cloud_conv");
		expect(variablesTf).toContain("!var.pika_cloud_conv_pause_exec || var.enable_cloud_conv");
		expect(variablesTf).toContain("!var.pika_cloud_conv_insecure || var.enable_cloud_conv");
		expect(variablesTf).not.toContain('variable "pika_cloud_conv_enabled"');
		expect(variablesTf).not.toContain('variable "pika_cloud_conv_accept_new"');

		const terraform = ["terraform", "tofu"].find((bin) => spawnSync(bin, ["version"]).error === undefined);
		if (!terraform) return;

		const verOut = spawnSync(terraform, ["version"], { encoding: "utf8" }).stdout;
		const verMatch = /(?:Terraform|OpenTofu) v(\d+)\.(\d+)/.exec(verOut);
		const supportsCrossVarValidation =
			verMatch !== null && (Number(verMatch[1]) > 1 || (Number(verMatch[1]) === 1 && Number(verMatch[2]) >= 9));

		const dir = makeTempDir();
		const mainTf = read("deploy", "terraform", "main.tf");
		const outputsTf = read("deploy", "terraform", "outputs.tf");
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
		const tfArgs = (vars: Record<string, string>) =>
			Object.entries({ account_id: "0".repeat(32), ...vars }).map(([key, value]) => `-var=${key}=${value}`);
		const plan = (vars: Record<string, string>) => {
			const { status, stderr } = spawnSync(terraform, [`-chdir=${dir}`, "plan", "-input=false", "-no-color", ...tfArgs(vars)], {
				encoding: "utf8",
			});
			return { status, stderr: stderr.replace(/[│\s]+/g, " ") };
		};
		const renderWithTerraform = (vars: Record<string, string>) => {
			const apply = spawnSync(
				terraform,
				[`-chdir=${dir}`, "apply", "-auto-approve", "-input=false", "-no-color", ...tfArgs(vars)],
				{ encoding: "utf8" },
			);
			expect(apply.status, apply.stderr).toBe(0);
			return execFileSync(terraform, [`-chdir=${dir}`, "output", "-raw", "wrangler_toml"], { encoding: "utf8" });
		};

		expect(plan({})).toEqual({ status: 0, stderr: "" });
		expect(plan({ enable_cloud_conv: "true" })).toEqual({ status: 0, stderr: "" });
		expect(plan({ enable_cloud_conv: "true", enable_documents: "true", enable_tail_worker: "true" })).toEqual({ status: 0, stderr: "" });
		expect(plan({ enable_cloud_conv: "true", pika_cloud_emergency_drain: "true" })).toEqual({ status: 0, stderr: "" });
		expect(plan({ enable_cloud_conv: "true", pika_cloud_conv_insecure: "true" })).toEqual({ status: 0, stderr: "" });

		// Invalid combinations must still fail closed.
		expect(plan({ enable_cloud_conv: "false", pika_cloud_emergency_drain: "true" }).status).not.toBe(0);
		expect(plan({ enable_cloud_conv: "false", pika_cloud_conv_insecure: "true" }).status).not.toBe(0);

		// Verify real Terraform `templatefile()` output matches consolidated semantics.
		const tfDefault = renderWithTerraform({});
		expect(tfDefault).not.toContain('binding = "PIKA_CONV"');
		expect(tfDefault).toContain('PIKA_CLOUD_EMERGENCY_DRAIN = "false"');
		expect(tfDefault).toContain('PIKA_CLOUD_CONV_INSECURE = "false"');

		const tfEnabled = renderWithTerraform({ enable_cloud_conv: "true" });
		expect(tfEnabled).toContain('binding = "PIKA_CONV"');
		expect(tfEnabled).toContain('PIKA_CLOUD_EMERGENCY_DRAIN = "false"');
		expect(tfEnabled).toContain('PIKA_CLOUD_CONV_INSECURE = "false"');

		const tfDrained = renderWithTerraform({ enable_cloud_conv: "true", pika_cloud_emergency_drain: "true" });
		expect(tfDrained).toContain('binding = "PIKA_CONV"');
		expect(tfDrained).toContain('PIKA_CLOUD_EMERGENCY_DRAIN = "true"');

		// Deprecated v0.10.0 tfvars compatibility flags fold fail-closed into PIKA_CLOUD_EMERGENCY_DRAIN = "true".
		const tfLegacyDrain = renderWithTerraform({ enable_cloud_conv: "true", pika_cloud_conv_drain_mode: "true" });
		expect(tfLegacyDrain).toContain('PIKA_CLOUD_EMERGENCY_DRAIN = "true"');
		expect(tfLegacyDrain).not.toContain("PIKA_CLOUD_CONV_DRAIN_MODE");

		const tfLegacyPause = renderWithTerraform({ enable_cloud_conv: "true", pika_cloud_conv_pause_exec: "true" });
		expect(tfLegacyPause).toContain('PIKA_CLOUD_EMERGENCY_DRAIN = "true"');
		expect(tfLegacyPause).not.toContain("PIKA_CLOUD_CONV_PAUSE_EXEC");
	}, 120_000);
});

describe("documents in the scripts", { timeout: 90_000 }, () => {
	it("maps PIKA_DOCS_ENABLED in tf-edge.sh without overriding an explicit variable", () => {
		const tf = path.join(makeTempDir(), "terraform");
		writeFileSync(tf, '#!/usr/bin/env bash\nprintf %s "${TF_VAR_enable_documents-unset}"\n', { mode: 0o755 });
		const run = (extra: Record<string, string>) => {
			const env: NodeJS.ProcessEnv = { ...process.env, CI: "1", ...extra };
			return execFileSync(path.join(repoRoot, "scripts", "tf-edge.sh"), ["--no-op", "--tf-bin", tf, "--tf-dir", tfDir, "plan"], { env, encoding: "utf8" });
		};
		expect(run({})).toBe("unset");
		expect(run({ PIKA_DOCS_ENABLED: "true" })).toBe("true");
		expect(run({ PIKA_DOCS_ENABLED: "false" })).toBe("false");
		expect(run({ PIKA_DOCS_ENABLED: "true", TF_VAR_enable_documents: "false" })).toBe("false");
	});

	interface Setup {
		documents?: boolean | "absent";
		conv?: boolean;
		existing?: string[];
		args?: string[];
		env?: Record<string, string>;
		edgeVersion?: string;
		floorVersion?: string;
		docsToml?: string;
		convToml?: string;
		settingsBindings?: Array<{ type: string; name: string; text: string }>;
		failReadiness?: boolean;
		healthVersion?: string;
	}

	/** Runs deploy-edge.sh with stand-ins for Terraform, Wrangler, and the Cloudflare API. */
	async function deploy({
		documents = true,
		conv = false,
		existing = ["pika", "pika-docs", "pika-conv"],
		args = [],
		env = {},
		edgeVersion,
		floorVersion,
		docsToml,
		convToml,
		settingsBindings = [],
		failReadiness = false,
		healthVersion,
	}: Setup) {
		const root = makeTempDir();
		const dir = (...parts: string[]) => {
			const full = path.join(root, ...parts);
			mkdirSync(full, { recursive: true });
			return full;
		};
		const [edgeDir, tailDir, convDir, docsDir, rasterDir] = ["pika-edge", "pika-tail", "pika-conv", "pika-docs", "pika-raster"].map((name) => dir("workers", name)) as [string, string, string, string, string];
		if (edgeVersion !== undefined) writeFileSync(path.join(edgeDir, "Cargo.toml"), `[package]\nname = "pika-edge"\nversion = "${edgeVersion}"\n`);
		const floorFile = path.join(edgeDir, ".wrangler", "edge-migrated-floor");
		if (floorVersion !== undefined) {
			mkdirSync(path.dirname(floorFile), { recursive: true });
			writeFileSync(floorFile, `${floorVersion}\n`);
		}
		writeFileSync(path.join(rasterDir, "wrangler.toml.example"), read("workers", "pika-raster", "wrangler.toml.example"));
		const dist = dir("dist");
		const bin = dir("bin");
		const log = path.join(root, "wrangler.log");
		const rawLog = path.join(root, "wrangler.raw.log");
		const bootstrapToml = path.join(root, "bootstrap.toml");
		writeFileSync(path.join(dist, "index.html"), "<!doctype html>\n");
		writeFileSync(path.join(convDir, "package.json"), JSON.stringify({ version: "0.4.1", dependencies: { "@earendil-works/pi-durable": "1.10.0" } }));

		const enable_documents = documents === true;
		const outputs: Record<string, string> = {
			wrangler_toml: render("wrangler.toml.tftpl", { ...edgeVars, enable_cloud_conv: conv, enable_documents }),
			conv_wrangler_toml: conv ? (convToml ?? render("conv-wrangler.toml.tftpl", { ...convVars, enable_documents })) : "",
			enable_cloud_conv: String(conv),
			enable_tail_worker: "false",
			worker_name: "pika",
			conv_worker_name: "pika-conv",
			cloud_queue_name: "pika-cloud-jobs",
			cloud_dlq_name: "pika-cloud-jobs-dlq",
			r2_bucket_name: "pika-objects",
			workers_dev: "false",
			...(documents !== "absent" && {
				enable_documents: String(enable_documents),
				docs_wrangler_toml: enable_documents ? (docsToml ?? render("docs-wrangler.toml.tftpl", docsVars)) : "",
			}),
		};
		const outputsDir = dir("outputs");
		for (const [name, value] of Object.entries(outputs)) writeFileSync(path.join(outputsDir, name), value);
		const executable = (name: string, script: string) => {
			writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${script}\n`, { mode: 0o755 });
			return path.join(bin, name);
		};
		const terraform = executable("terraform", `cat "${outputsDir}/\${!#}"`);
		const wrangler = executable(
			"wrangler",
			`input=""; [[ "$1" == secret ]] && input="=$(cat)"
config=""; [[ "$*" == *.wrangler.bootstrap.* ]] && config=" bootstrap"
if [[ "$*" == *.wrangler.bootstrap.* ]]; then
  for arg in "$@"; do
    case "$arg" in
      *.wrangler.bootstrap.*.toml) cp "$arg" "${bootstrapToml}" ;;
    esac
  done
fi
echo "$(basename "$PWD") $*" >> "${rawLog}"
echo "$(basename "$PWD") $1\${3:+ \${3#$PWD/}}$input$config" | sed -E 's/ [^ ]*\\.toml| PIKA_PI_DURABLE_VERSION:.*| PIKA_EDGE_VERSION:.*//' >> "${log}"`,
		);
		executable("worker-build", "exit 0");

		const server = http.createServer((request, response) => {
			if (request.url === "/api/health") {
				if (healthVersion !== undefined) {
					response.writeHead(200, { "content-type": "application/json" });
					response.end(JSON.stringify({ version: healthVersion }));
					return;
				}
				response.writeHead(503, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: "unavailable" }));
				return;
			}
			const [name = "", settings] = request.url?.split("/workers/scripts/")[1]?.split("/") ?? [];
			response.writeHead(existing.includes(name) ? 200 : 404);
			response.end(
				existing.includes(name)
					? settings
						? JSON.stringify({ success: true, result: { bindings: settingsBindings } })
						: "// script"
					: JSON.stringify({ success: false, errors: [{ code: 10007 }] }),
			);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		cleanups.push(() => server.close());

		const serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const skipVerifyArgs = failReadiness ? [] : ["--skip-verify"];
		const child = spawn(
			path.join(repoRoot, "scripts", "deploy-edge.sh"),
			["--no-op", "--skip-web-build", ...skipVerifyArgs, "--tf-bin", terraform, "--tf-dir", root, "--edge-dir", edgeDir, "--tail-dir", tailDir]
				.concat(["--conv-dir", convDir, "--docs-dir", docsDir, "--raster-dir", rasterDir, "--web-dist-dir", dist], args),
			{
				env: {
					PATH: `${bin}:${process.env.PATH}`,
					HOME: root,
					CI: "1",
					WRANGLER_BIN: wrangler,
					CLOUDFLARE_ACCOUNT_ID: "0".repeat(32),
					CLOUDFLARE_API_TOKEN: "test",
					CLOUDFLARE_API_BASE_URL: serverUrl,
					...((failReadiness || healthVersion !== undefined) && { PIKA_EDGE_URL: serverUrl, PIKA_VERIFY_ATTEMPTS: "1", PIKA_VERIFY_INTERVAL_SEC: "0" }),
					...env,
				},
			},
		);
		let output = "";
		child.stdout.on("data", (chunk) => (output += chunk));
		child.stderr.on("data", (chunk) => (output += chunk));
		const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
		const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
		const rawCalls = existsSync(rawLog) ? readFileSync(rawLog, "utf8").trim().split("\n") : [];
		return { status, output, calls, rawCalls, docsToml: path.join(docsDir, "wrangler.toml"), rasterToml: path.join(rasterDir, "wrangler.toml"), floorFile, bootstrapToml };
	}

	it("does nothing new when documents are off or the Terraform state is older", async () => {
		for (const documents of [false, "absent"] as const) {
			const run = await deploy({ documents, existing: ["pika"] });
			expect(run.status, run.output).toBe(0);
			expect(run.calls).toEqual(["pika-edge deploy"]);
			expect(run.output).not.toMatch(/docs|raster/i);
			expect(existsSync(run.docsToml)).toBe(false);
			expect(existsSync(run.rasterToml)).toBe(false);
		}
	});

	it("deploys raster, then docs, then conv, then edge", async () => {
		const run = await deploy({ conv: true });
		expect(run.status, run.output).toBe(0);
		expect(run.calls).toEqual(["pika-raster deploy", "pika-docs deploy", "pika-conv deploy", "pika-edge deploy"]);
		expect(readFileSync(run.rasterToml, "utf8")).toBe(read("workers", "pika-raster", "wrangler.toml.example"));
		expect(readFileSync(run.docsToml, "utf8")).toBe(render("docs-wrangler.toml.tftpl", docsVars));
	});

	it("refuses a first deployment without the secret before it deploys anything", async () => {
		const missing = await deploy({ conv: true, existing: ["pika", "pika-conv"] });
		expect(missing.status).not.toBe(0);
		expect(missing.output).toContain("--sync-docs-secret");
		expect(missing.calls).toEqual([]);

		const empty = await deploy({ existing: ["pika"], args: ["--sync-docs-secret"] });
		expect(empty.status).not.toBe(0);
		expect(empty.output).toContain("requires PIKA_DOCS_SECRET");
		expect(empty.calls).toEqual([]);
	});

	it("deploys the E0 bootstrap first, then raster, docs, conv, secrets, and finally full Edge", async () => {
		const run = await deploy({ conv: true, existing: [], args: ["--sync-docs-secret", "--sync-cloud-conv-secret"], env: { PIKA_DOCS_SECRET: "shared", PIKA_CLOUD_CONV_SECRET: "chats" } });
		expect(run.status, run.output).toBe(0);
		expect(run.calls).toEqual([
			"pika-edge deploy bootstrap",
			"pika-raster deploy",
			"pika-docs deploy",
			"pika-conv deploy",
			"pika-docs secret PIKA_CLOUD_CONV_SECRET=chats",
			"pika-conv secret PIKA_CLOUD_CONV_SECRET=chats",
			"pika-edge secret PIKA_CLOUD_CONV_SECRET=chats",
			"pika-docs secret PIKA_DOCS_SECRET=shared",
			"pika-conv secret PIKA_DOCS_SECRET=shared",
			"pika-edge secret PIKA_DOCS_SECRET=shared",
			"pika-edge deploy",
		]);
		expect(run.output).not.toContain("shared\n");
		const bootstrap = readFileSync(run.bootstrapToml, "utf8");
		for (const forbidden of [
			"[[queues.consumers]]",
			"[[queues.producers]]",
			"[triggers]",
			"tail_consumers",
			'binding = "PIKA_CONV"',
			'binding = "PIKA_DOCS"',
		]) {
			expect(bootstrap, forbidden).not.toContain(forbidden);
		}
		expect(bootstrap).toContain('PIKA_E0_BOOTSTRAP = "true"');
		for (const flag of ["NODES", "RELAY", "AGENT", "PUBLIC", "DOCS"]) {
			expect(bootstrap).toContain(`PIKA_${flag}_ENABLED = "false"`);
		}
		expect(bootstrap).toContain('PIKA_CLOUD_EMERGENCY_DRAIN = "false"');
		expect(bootstrap).toContain('PIKA_CLOUD_CONV_INSECURE = "false"');
	});

	it("leaves the documents Worker alone with --edge-only and deploys nothing with --sync-only", async () => {
		const edgeOnly = await deploy({ conv: true, existing: ["pika"], args: ["--edge-only"] });
		expect(edgeOnly.status, edgeOnly.output).toBe(0);
		expect(edgeOnly.calls).toEqual(["pika-edge deploy"]);
		expect(existsSync(edgeOnly.docsToml)).toBe(false);

		const syncOnly = await deploy({ existing: [], args: ["--sync-only"] });
		expect(syncOnly.status, syncOnly.output).toBe(0);
		expect(syncOnly.calls).toEqual([]);
		expect(existsSync(syncOnly.docsToml)).toBe(true);
	});

	it("fails when the environment expects documents but Terraform has not applied them", async () => {
		const run = await deploy({ documents: "absent", env: { PIKA_DOCS_ENABLED: "true" } });
		expect(run.status).not.toBe(0);
		expect(run.output).toContain("run 'terraform apply' first");
		expect(run.calls).toEqual([]);
	});

	it("bootstraps Edge first for a first docs-only deployment too", async () => {
		const run = await deploy({ documents: true, conv: false, existing: [], args: ["--sync-docs-secret"], env: { PIKA_DOCS_SECRET: "docs-secret" } });
		expect(run.status, run.output).toBe(0);
		expect(run.calls).toEqual([
			"pika-edge deploy bootstrap",
			"pika-raster deploy",
			"pika-docs deploy",
			"pika-docs secret PIKA_DOCS_SECRET=docs-secret",
			"pika-edge secret PIKA_DOCS_SECRET=docs-secret",
			"pika-edge deploy",
		]);
	});

	it("refuses forward-only 0.11.0 Edge downgrades, including --edge-only rollback", async () => {
		for (const args of [[], ["--edge-only"]]) {
			const run = await deploy({ edgeVersion: "0.10.0", floorVersion: "0.11.0", args });
			expect(run.status, args.join(" ")).not.toBe(0);
			expect(run.output).toContain("refusing forward-only downgrade of workers/pika-edge from 0.11.0 to 0.10.0");
			expect(run.output).toContain("--edge-only cannot roll back below 0.11.0");
			expect(run.calls).toEqual([]);
		}
		const live = await deploy({ edgeVersion: "0.10.0", env: { PIKA_LIVE_EDGE_VERSION: "0.11.0" } });
		expect(live.status).not.toBe(0);
		expect(live.output).toContain("refusing forward-only downgrade of workers/pika-edge from 0.11.0 to 0.10.0");
		expect(live.calls).toEqual([]);
		const envFloor = await deploy({ edgeVersion: "0.10.0", env: { PIKA_EDGE_MIGRATED_FLOOR: "0.11.0" } });
		expect(envFloor.status).not.toBe(0);
		expect(envFloor.output).toContain("refusing forward-only downgrade");
		expect(envFloor.calls).toEqual([]);
	});

	it("records the 0.11.0 floor after deploying 0.11.0 and allows 0.11.0 over an older floor", async () => {
		const run = await deploy({ edgeVersion: "0.11.0", floorVersion: "0.10.0", existing: ["pika", "pika-docs"], args: ["--edge-only"] });
		expect(run.status, run.output).toBe(0);
		expect(run.calls).toEqual(["pika-edge deploy"]);
		expect(readFileSync(run.floorFile, "utf8").trim()).toBe("0.11.0");
		expect(run.rawCalls.join("\n")).toContain("PIKA_EDGE_VERSION:0.11.0");
	});

	it("fails closed on a clean runner with unavailable health and an existing deployment of unknown floor", async () => {
		const unknown = await deploy({ documents: false, conv: false, existing: ["pika"], edgeVersion: "0.10.0", env: { PIKA_EDGE_URL: "http://127.0.0.1:1" } });
		expect(unknown.status).not.toBe(0);
		expect(unknown.output).toContain("existing deployment has unknown forward-only floor");
		expect(unknown.calls).toEqual([]);

		const remoteFloor = await deploy({
			documents: false,
			conv: false,
			existing: ["pika"],
			edgeVersion: "0.10.0",
			env: { PIKA_EDGE_URL: "http://127.0.0.1:1" },
			settingsBindings: [{ type: "plain_text", name: "PIKA_EDGE_VERSION", text: "0.11.0" }],
		});
		expect(remoteFloor.status).not.toBe(0);
		expect(remoteFloor.output).toContain("refusing forward-only downgrade of workers/pika-edge from 0.11.0 to 0.10.0");
		expect(remoteFloor.calls).toEqual([]);
	});

	it("does not activate the full Edge Worker when E0 bootstrap readiness fails", async () => {
		const run = await deploy({
			conv: true,
			existing: [],
			args: ["--sync-docs-secret", "--sync-cloud-conv-secret"],
			env: { PIKA_DOCS_SECRET: "shared", PIKA_CLOUD_CONV_SECRET: "chats" },
			failReadiness: true,
		});
		expect(run.status).not.toBe(0);
		expect(run.output).toContain("live /api/health verification failed");
		expect(run.calls).toContain("pika-edge deploy bootstrap");
		expect(run.calls.filter((call) => call === "pika-edge deploy")).toEqual([]);
	});

	it("never lets PIKA_LIVE_EDGE_VERSION lower or skip a >= 0.11.0 remote floor", async () => {
		// Remote floor wins over a lower env override: 0.10.0 target must still be refused.
		const clamped = await deploy({
			documents: false,
			conv: false,
			existing: ["pika"],
			edgeVersion: "0.10.0",
			env: { PIKA_LIVE_EDGE_VERSION: "0.10.0", PIKA_EDGE_URL: "http://127.0.0.1:1" },
			settingsBindings: [{ type: "plain_text", name: "PIKA_EDGE_VERSION", text: "0.11.0" }],
		});
		expect(clamped.status).not.toBe(0);
		expect(clamped.output).toContain("refusing forward-only downgrade of workers/pika-edge from 0.11.0 to 0.10.0");
		expect(clamped.calls).toEqual([]);

		// Override may only RAISE: a higher override over an older remote floor is honored.
		const raised = await deploy({ edgeVersion: "0.11.0", env: { PIKA_LIVE_EDGE_VERSION: "0.12.0" }, args: ["--edge-only"] });
		expect(raised.status, raised.output).not.toBe(0);
		expect(raised.output).toContain("refusing forward-only downgrade of workers/pika-edge from 0.12.0 to 0.11.0");
	});

	it("provisions the Docs HMAC secret on existing installs and warns loudly without it", async () => {
		// Secret present in env (generic CI sync left off): auto-provision to Docs/Edge on upgrade.
		const provisioned = await deploy({
			existing: ["pika", "pika-docs"],
			env: { PIKA_CLOUD_CONV_SECRET: "chats-upgrade" },
		});
		expect(provisioned.status, provisioned.output).toBe(0);
		expect(provisioned.calls).toContain("pika-docs secret PIKA_CLOUD_CONV_SECRET=chats-upgrade");
		expect(provisioned.calls).toContain("pika-edge secret PIKA_CLOUD_CONV_SECRET=chats-upgrade");

		// No secret anywhere, Docs Worker already exists: deploy proceeds with a loud warning and
		// bound-but-unconfigured cloud deliveries stay pending/retryable (quick-send suite proves it).
		const warned = await deploy({ existing: ["pika", "pika-docs"] });
		expect(warned.status, warned.output).toBe(0);
		expect(warned.output).toContain("its Docs -> Edge cloud deliveries will stay pending/retryable");
		expect(warned.output).not.toContain("PIKA_CLOUD_CONV_SECRET=chats-upgrade");
	});

	it("resumes a marked E0 bootstrap through secrets and mandatory readiness before full activation", async () => {
		const e0Binding = { type: "plain_text", name: "PIKA_E0_BOOTSTRAP", text: "true" };
		const floorBinding = { type: "plain_text", name: "PIKA_EDGE_VERSION", text: "0.11.0" };
		const resumed = await deploy({
			conv: true,
			existing: ["pika", "pika-docs", "pika-conv"],
			args: ["--sync-docs-secret"],
			env: { PIKA_DOCS_SECRET: "shared", PIKA_CLOUD_CONV_SECRET: "chats" },
			settingsBindings: [floorBinding, e0Binding],
			healthVersion: "0.11.0",
		});
		expect(resumed.status, resumed.output).toBe(0);
		expect(resumed.output).toContain("marked PIKA_E0_BOOTSTRAP");
		expect(resumed.output).toContain("resuming E0 activation");
		expect(resumed.output).toContain("resumed E0 bootstrap passed secret sync and readiness");
		expect(resumed.calls).not.toContain("pika-edge deploy bootstrap");
		expect(resumed.calls).toContain("pika-docs secret PIKA_CLOUD_CONV_SECRET=chats");
		expect(resumed.calls.at(-1)).toBe("pika-edge deploy");

		const blocked = await deploy({
			conv: true,
			existing: ["pika", "pika-docs", "pika-conv"],
			args: ["--sync-docs-secret"],
			env: { PIKA_DOCS_SECRET: "shared", PIKA_CLOUD_CONV_SECRET: "chats" },
			settingsBindings: [floorBinding, e0Binding],
			failReadiness: true,
		});
		expect(blocked.status).not.toBe(0);
		expect(blocked.output).toContain("live /api/health verification failed");
		expect(blocked.calls.filter((call) => call === "pika-edge deploy")).toEqual([]);
	});

	it("fails closed on public routes or a missing PIKA_EDGE return binding for private Workers", async () => {
		const docsPublic = render("docs-wrangler.toml.tftpl", docsVars).replace("workers_dev = false", "workers_dev = true");
		const run = await deploy({ docsToml: docsPublic });
		expect(run.status).not.toBe(0);
		expect(run.output).toContain("public-route gate: workers/pika-docs must set workers_dev = false");
		expect(run.calls).toEqual([]);

		const convBase = render("conv-wrangler.toml.tftpl", { ...convVars, enable_documents: true });
		expect(convBase).toContain("preview_urls = false");
		const convPreview = convBase.replace("preview_urls = false", "preview_urls = true");
		const convRun = await deploy({ conv: true, convToml: convPreview });
		expect(convRun.status).not.toBe(0);
		expect(convRun.output).toContain("public-route gate: workers/pika-conv must set preview_urls = false");
		expect(convRun.calls).toEqual([]);

		const missingEdge = render("docs-wrangler.toml.tftpl", docsVars).replace(/\[\[services\]\]\nbinding = "PIKA_EDGE"[\s\S]*?\n\n/, "");
		const edgeRun = await deploy({ docsToml: missingEdge });
		expect(edgeRun.status).not.toBe(0);
		expect(edgeRun.output).toContain("PIKA_EDGE return Service Binding");
		expect(edgeRun.calls).toEqual([]);
	});
});

describe("documents in the workflows", () => {
	it("passes the switch to every Terraform step and watches what the Workers import", () => {
		const workflow = read(".github", "workflows", "deploy-cloudflare.yml");
		expect(workflow.match(/TF_VAR_enable_documents: \$\{\{ vars\.PIKA_DOCS_ENABLED == 'true' \}\}/g)).toHaveLength(3);
		for (const watched of ["workers/pika-docs/**", "workers/pika-raster/**", "packages/documents/**", "packages/docs-*/**", "packages/agent-modules/shared/document-tools.ts"]) {
			expect(workflow).toContain(`      - ${watched}\n`);
		}
	});
});

describe("private internal route gate", () => {
	it("never exposes /__internal/* routes on a public Worker route", () => {
		const docs = read("workers", "pika-docs", "src", "router.ts");
		expect(docs).toContain("const match = /^\\/u\\/([^/]+)\\/(documents|connections)");
		expect(docs).not.toContain("__internal");
		const docsToml = read("workers", "pika-docs", "wrangler.toml.example");
		expect(docsToml).toContain("workers_dev = false");
		expect(docsToml).toContain("preview_urls = false");
		expect(render("docs-wrangler.toml.tftpl", docsVars)).toContain("workers_dev = false");
		expect(render("docs-wrangler.toml.tftpl", docsVars)).toContain("preview_urls = false");
		const conv = read("workers", "pika-conv", "wrangler.toml");
		expect(conv).toContain("workers_dev = false");
		expect(conv).toContain("preview_urls = false");
		const convTemplate = render("conv-wrangler.toml.tftpl", { ...convVars, enable_documents: true });
		expect(convTemplate).toContain("workers_dev = false");
		expect(convTemplate).toContain("preview_urls = false");
		const convIndex = read("workers", "pika-conv", "src", "index.ts");
		// Conv's /__internal/* actions are only reachable under /u/<uid>/conversations/<convId> after e2c HMAC verification.
		expect(convIndex).toContain("parseConversationRoute");
		expect(convIndex).toContain("/^\\/u\\/");
		expect(convIndex).toContain("verifyCloudConvRequest");
		const deployScript = read("scripts", "deploy-edge.sh");
		expect(deployScript).toContain("assert_private_worker_public_routes");
		expect(deployScript).toContain("internal /__internal/* routes may never be exposed on a public Worker route");
	});
});
