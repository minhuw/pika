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
const r2S3CasScript = path.join(repoRoot, "scripts", "lib", "r2-s3-cas.mjs");

const MOCK_R2_ACCESS_KEY_ID = "mock-r2-access-key-id";
const MOCK_R2_SECRET_ACCESS_KEY = "mock-r2-secret-access-key";

// Strip ambient GITHUB_ACTIONS so offline --local-only unit tests behave identically on GitHub Actions
// runners, while explicit GITHUB_ACTIONS: "true" assertions still exercise the CI guard.
const cleanProcessEnv: NodeJS.ProcessEnv = { ...process.env };
delete cleanProcessEnv.GITHUB_ACTIONS;

function mockR2S3Env(endpoint: string, creds: { accessKeyId?: string; secretAccessKey?: string } = {}): Record<string, string> {
	return {
		PIKA_CLOUD_DEPLOY_R2_S3_ENDPOINT: endpoint,
		R2_S3_ENDPOINT: "",
		PIKA_CLOUD_DEPLOY_R2_ACCESS_KEY_ID: "",
		PIKA_CLOUD_DEPLOY_R2_SECRET_ACCESS_KEY: "",
		R2_ACCESS_KEY_ID: "",
		R2_SECRET_ACCESS_KEY: "",
		AWS_ACCESS_KEY_ID: creds.accessKeyId ?? MOCK_R2_ACCESS_KEY_ID,
		AWS_SECRET_ACCESS_KEY: creds.secretAccessKey ?? MOCK_R2_SECRET_ACCESS_KEY,
	};
}

function hmacSha256Buf(key: string | Buffer, data: string): Buffer {
	return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

function signTestAwsV4S3Request(opts: {
	method: string;
	url: string;
	body?: string;
	extraHeaders?: Record<string, string>;
	accessKeyId?: string;
	secretAccessKey?: string;
}): Record<string, string> {
	const parsed = new URL(opts.url);
	const payload = Buffer.from(opts.body ?? "", "utf8");
	const payloadHash = crypto.createHash("sha256").update(payload).digest("hex");
	const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
	const dateStamp = amzDate.slice(0, 8);
	const ak = opts.accessKeyId ?? MOCK_R2_ACCESS_KEY_ID;
	const sk = opts.secretAccessKey ?? MOCK_R2_SECRET_ACCESS_KEY;

	const headerMap = new Map<string, string>();
	headerMap.set("host", parsed.host);
	headerMap.set("x-amz-content-sha256", payloadHash);
	headerMap.set("x-amz-date", amzDate);
	for (const [k, v] of Object.entries(opts.extraHeaders ?? {})) {
		if (v) headerMap.set(k.toLowerCase(), v.trim().replace(/\s+/g, " "));
	}
	const sortedNames = [...headerMap.keys()].sort();
	const canonicalHeaders = sortedNames.map((n) => `${n}:${headerMap.get(n)}\n`).join("");
	const signedHeaders = sortedNames.join(";");
	const canonicalReq = [opts.method.toUpperCase(), parsed.pathname, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
	const scope = `${dateStamp}/auto/s3/aws4_request`;
	const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, crypto.createHash("sha256").update(canonicalReq, "utf8").digest("hex")].join(
		"\n",
	);
	const kSigning = hmacSha256Buf(hmacSha256Buf(hmacSha256Buf(hmacSha256Buf(`AWS4${sk}`, dateStamp), "auto"), "s3"), "aws4_request");
	const sig = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

	const out: Record<string, string> = {};
	for (const [k, v] of headerMap.entries()) {
		if (k !== "host") out[k] = v;
	}
	out.authorization = `AWS4-HMAC-SHA256 Credential=${ak}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`;
	return out;
}

function verifyAwsV4S3Signature(
	req: http.IncomingMessage,
	pathname: string,
	body: string,
	expectedAccessKeyId: string,
	expectedSecretAccessKey: string,
): { ok: boolean; reason?: string } {
	const auth = typeof req.headers.authorization === "string" ? req.headers.authorization.trim() : "";
	const match =
		/^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request,\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-f]{64})$/.exec(
			auth,
		);
	if (!match) return { ok: false, reason: "missing or malformed AWS4-HMAC-SHA256 Authorization header" };
	const [, accessKeyId, dateStamp, region, service, signedHeadersRaw, providedSig] = match;
	if (accessKeyId !== expectedAccessKeyId) return { ok: false, reason: `unexpected accessKeyId '${accessKeyId}'` };
	if (region !== "auto" || service !== "s3") return { ok: false, reason: `unexpected scope ${region}/${service}` };

	const amzDate = typeof req.headers["x-amz-date"] === "string" ? req.headers["x-amz-date"].trim() : "";
	if (!amzDate.startsWith(dateStamp!)) return { ok: false, reason: "x-amz-date mismatch with credential dateStamp" };

	const actualPayloadHash = crypto.createHash("sha256").update(Buffer.from(body, "utf8")).digest("hex");
	const providedPayloadHash = typeof req.headers["x-amz-content-sha256"] === "string" ? req.headers["x-amz-content-sha256"].trim() : "";
	if (providedPayloadHash !== actualPayloadHash) return { ok: false, reason: "x-amz-content-sha256 payload digest mismatch" };

	const signedNames = signedHeadersRaw!.split(";");
	for (const required of ["host", "x-amz-content-sha256", "x-amz-date"]) {
		if (!signedNames.includes(required)) return { ok: false, reason: `missing required signed header '${required}'` };
	}

	const canonicalHeaders = signedNames
		.map((name) => {
			const raw = req.headers[name];
			const val = Array.isArray(raw) ? raw.join(",") : String(raw ?? "");
			return `${name}:${val.trim().replace(/\s+/g, " ")}\n`;
		})
		.join("");

	const method = (req.method ?? "GET").toUpperCase();
	const canonicalReq = [method, pathname, "", canonicalHeaders, signedHeadersRaw!, actualPayloadHash].join("\n");
	const scope = `${dateStamp}/${region}/${service}/aws4_request`;
	const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, crypto.createHash("sha256").update(canonicalReq, "utf8").digest("hex")].join(
		"\n",
	);
	const kSigning = hmacSha256Buf(
		hmacSha256Buf(hmacSha256Buf(hmacSha256Buf(`AWS4${expectedSecretAccessKey}`, dateStamp!), region!), service!),
		"aws4_request",
	);
	const expectedSig = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

	const a = Buffer.from(providedSig!, "hex");
	const b = Buffer.from(expectedSig, "hex");
	if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
		return { ok: false, reason: "SigV4 HMAC signature mismatch" };
	}
	return { ok: true };
}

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

function sha256Fp(secret: string): string {
	return crypto.createHash("sha256").update(secret, "utf8").digest("hex").slice(0, 12);
}

function computeCloudConvInternalHmac(
	secret: string,
	keyId: string,
	timestampMs: string,
	relPath: string,
	dir = "c2e",
	method = "GET",
): string {
	const normPath = relPath.replace(/\/+$/, "") || "/";
	const msg = ["pika-cloud-conv/v1", dir, keyId, timestampMs, "0:", "0:", method.toUpperCase(), normPath, "0:"].join("\n");
	return crypto.createHmac("sha256", Buffer.from(secret, "utf8")).update(msg, "utf8").digest("hex");
}

function computeAuthStatusHmac(secret: string, keyId: string, timestampMs: string, dir = "c2e"): string {
	return computeCloudConvInternalHmac(secret, keyId, timestampMs, "/__internal/cloud-conv/auth-status", dir, "GET");
}

const currentGitShortSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
const expectedDefaultConvVersion = `0.4.1-${currentGitShortSha}`;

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
		conv_version: "",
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

function createDeployFixture(
	tfOutputs: Record<string, string | null>,
	opts: { piDurableVersion?: string; failDeployWorker?: string } = {},
): DeployFixture {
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
  } else if (cfgPath.includes(".wrangler.nowrite.")) {
    configKind = "nowrite";
    fs.copyFileSync(cfgPath, ${JSON.stringify(nowriteCopyPath)});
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
if (${JSON.stringify(opts.failDeployWorker ?? null)} && args[0] === "deploy" && worker === ${JSON.stringify(opts.failDeployWorker ?? null)}) {
  process.stderr.write(\`Simulated crash during wrangler deploy for \${worker}\\n\`);
  process.exit(1);
}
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

interface MockR2RequestRecord {
	method: string;
	key: string;
	ifNoneMatch?: string;
	ifMatch?: string;
}

const r2EtagVersions = new WeakMap<Map<string, string>, Map<string, string>>();
let r2EtagCounter = 0;

function computeMockR2RawEtag(body: string): string {
	r2EtagCounter += 1;
	const hash = crypto.createHash("sha256").update(body, "utf8").digest("hex").slice(0, 12);
	return `${hash}${String(r2EtagCounter).padStart(8, "0")}`;
}

function quoteMockR2Etag(rawEtag: string): string {
	return `"${rawEtag}"`;
}

function getOrInitR2EtagMap(store: Map<string, string>): Map<string, string> {
	let map = r2EtagVersions.get(store);
	if (!map) {
		map = new Map<string, string>();
		r2EtagVersions.set(store, map);
	}
	for (const [k, v] of store.entries()) {
		if (!map.has(k)) {
			map.set(k, computeMockR2RawEtag(v));
		}
	}
	for (const k of [...map.keys()]) {
		if (!store.has(k)) {
			map.delete(k);
		}
	}
	return map;
}

function setMockR2Object(store: Map<string, string>, key: string, body: string): string {
	store.set(key, body);
	const etagMap = getOrInitR2EtagMap(store);
	const rawEtag = computeMockR2RawEtag(body);
	etagMap.set(key, rawEtag);
	return quoteMockR2Etag(rawEtag);
}

function handleMockR2Request(
	req: http.IncomingMessage,
	res: http.ServerResponse,
	body: string,
	store: Map<string, string>,
	opts: {
		bucket?: string;
		accessKeyId?: string;
		secretAccessKey?: string;
		weakGetEtag?: boolean;
		failMode?: (method: string, key: string, headers: http.IncomingHttpHeaders) => { status: number; body: unknown } | null;
		requests?: MockR2RequestRecord[];
	} = {},
): boolean {
	const bucket = opts.bucket ?? "pika-objects";
	const prefix = `/${bucket}/`;
	const rawUrl = req.url ?? "";
	const pathname = rawUrl.split("?")[0] ?? "";
	if (!pathname.startsWith(prefix)) return false;

	const authCheck = verifyAwsV4S3Signature(
		req,
		pathname,
		body,
		opts.accessKeyId ?? MOCK_R2_ACCESS_KEY_ID,
		opts.secretAccessKey ?? MOCK_R2_SECRET_ACCESS_KEY,
	);
	if (!authCheck.ok) {
		res.writeHead(403, { "content-type": "application/xml" });
		res.end(
			`<?xml version="1.0" encoding="UTF-8"?><Error><Code>SignatureDoesNotMatch</Code><Message>${authCheck.reason ?? "Signature verification failed"}</Message></Error>`,
		);
		return true;
	}

	const key = pathname
		.slice(prefix.length)
		.split("/")
		.map((seg) => decodeURIComponent(seg))
		.join("/");
	const method = (req.method ?? "GET").toUpperCase();
	const ifNoneMatch = typeof req.headers["if-none-match"] === "string" ? req.headers["if-none-match"].trim() : undefined;
	const ifMatch = typeof req.headers["if-match"] === "string" ? req.headers["if-match"].trim() : undefined;
	opts.requests?.push({ method, key, ifNoneMatch, ifMatch });

	const injected = opts.failMode?.(method, key, req.headers) ?? null;
	if (injected) {
		const serialized = typeof injected.body === "string" ? injected.body : JSON.stringify(injected.body);
		res.writeHead(injected.status, {
			"content-type": serialized.trimStart().startsWith("<") ? "application/xml" : "application/json",
		});
		res.end(serialized);
		return true;
	}

	const etagMap = getOrInitR2EtagMap(store);

	if (method === "GET") {
		if (!store.has(key)) {
			res.writeHead(404, { "content-type": "application/xml" });
			res.end(
				'<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>',
			);
			return true;
		}
		const rawEtag = etagMap.get(key) ?? computeMockR2RawEtag(store.get(key)!);
		etagMap.set(key, rawEtag);
		// Cloudflare R2 S3-compatible GET returns double-quoted HTTP ETag header (or W/"..." when gzip-compressed by edge).
		const getEtag = opts.weakGetEtag ? `W/${quoteMockR2Etag(rawEtag)}` : quoteMockR2Etag(rawEtag);
		res.writeHead(200, { "content-type": "application/json", etag: getEtag });
		res.end(store.get(key));
		return true;
	}

	if (method === "PUT") {
		if (ifNoneMatch === "*" && store.has(key)) {
			res.writeHead(412, { "content-type": "application/xml" });
			res.end(
				'<?xml version="1.0" encoding="UTF-8"?><Error><Code>PreconditionFailed</Code><Message>At least one of the pre-conditions you specified did not hold (If-None-Match)</Message></Error>',
			);
			return true;
		}
		if (ifMatch !== undefined) {
			const currentRawEtag = etagMap.get(key);
			const currentQuotedEtag = currentRawEtag ? quoteMockR2Etag(currentRawEtag) : undefined;
			if (!store.has(key) || !currentQuotedEtag || currentQuotedEtag !== ifMatch) {
				res.writeHead(412, { "content-type": "application/xml" });
				res.end(
					`<?xml version="1.0" encoding="UTF-8"?><Error><Code>PreconditionFailed</Code><Message>Precondition Failed (If-Match expected=${ifMatch} actual=${currentQuotedEtag ?? "missing"})</Message></Error>`,
				);
				return true;
			}
		}
		setMockR2Object(store, key, body);
		const newRawEtag = etagMap.get(key)!;
		// Cloudflare R2 S3-compatible PutObject returns canonical double-quoted ETag HTTP header and empty body.
		res.writeHead(200, { etag: quoteMockR2Etag(newRawEtag) });
		res.end();
		return true;
	}

	if (method === "DELETE") {
		// Verifier P1 #1: Cloudflare R2 does NOT support conditional DELETE (If-Match / If-None-Match)!
		if (ifMatch !== undefined || ifNoneMatch !== undefined) {
			res.writeHead(400, { "content-type": "application/xml" });
			res.end(
				'<?xml version="1.0" encoding="UTF-8"?><Error><Code>InvalidRequest</Code><Message>Cloudflare R2 does not support conditional DELETE (If-Match/If-None-Match)</Message></Error>',
			);
			return true;
		}
		store.delete(key);
		etagMap.delete(key);
		res.writeHead(204).end();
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
			'variable "conv_version"',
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

		// Astra P2-05: cross-variable validations & preconditions rejecting invalid Cloud Conversations flag combinations.
		expect(variablesTf).toContain("!var.pika_cloud_conv_accept_new || (var.enable_cloud_conv && var.pika_cloud_conv_enabled");
		expect(variablesTf).toContain(
			"!var.pika_cloud_conv_pause_exec || (var.enable_cloud_conv && (var.pika_cloud_conv_enabled || var.pika_cloud_conv_drain_mode))",
		);
		expect(mainTf).toContain("var.enable_cloud_conv || !(var.pika_cloud_conv_enabled || var.pika_cloud_conv_accept_new");
		expect(mainTf).toContain(
			"!var.pika_cloud_conv_accept_new || (var.pika_cloud_conv_enabled && !var.pika_cloud_conv_drain_mode && !var.pika_cloud_conv_pause_exec)",
		);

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

		// If terraform or tofu is installed on the host, enforce fmt -check cleanly.
		const tfFmtBin = spawnSync("terraform", ["version"], { encoding: "utf8" }).error == null ? "terraform" : "tofu";
		const tfCheck = spawnSync(tfFmtBin, ["fmt", "-check", "-recursive", tfDir], { encoding: "utf8" });
		if (tfCheck.error == null) {
			expect(tfCheck.status, tfCheck.stdout + tfCheck.stderr).toBe(0);
		}
	});

	it("Astra P2-05: Terraform validation rejects invalid Cloud Conversations flag combinations and accepts valid operational modes", () => {
		const variablesTf = readFileSync(path.join(tfDir, "variables.tf"), "utf8");
		// Verify real tofu/terraform variable validation against an isolated provider-free copy of variables.tf.
		const cliBin =
			spawnSync("terraform", ["version"], { encoding: "utf8" }).error == null
				? "terraform"
				: spawnSync("tofu", ["version"], { encoding: "utf8" }).error == null
					? "tofu"
					: null;
		if (!cliBin) return;

		const workDir = makeTempDir("pika-tf-flag-validation-");
		writeFileSync(path.join(workDir, "variables.tf"), variablesTf, "utf8");
		writeFileSync(
			path.join(workDir, "main.tf"),
			`resource "terraform_data" "flag_guard" {
  lifecycle {
    precondition {
      condition     = var.enable_cloud_conv || !(var.pika_cloud_conv_enabled || var.pika_cloud_conv_accept_new || var.pika_cloud_conv_pause_exec || var.pika_cloud_conv_drain_mode || var.pika_cloud_conv_insecure)
      error_message = "Any pika_cloud_conv_* runtime flag requires enable_cloud_conv = true."
    }
    precondition {
      condition     = !var.pika_cloud_conv_accept_new || (var.pika_cloud_conv_enabled && !var.pika_cloud_conv_drain_mode && !var.pika_cloud_conv_pause_exec)
      error_message = "pika_cloud_conv_accept_new requires enabled=true, drain=false, pause=false."
    }
  }
}
`,
			"utf8",
		);
		const initRes = spawnSync(cliBin, [`-chdir=${workDir}`, "init", "-backend=false", "-input=false"], { encoding: "utf8" });
		expect(initRes.status, initRes.stdout + initRes.stderr).toBe(0);

		const runPlan = (vars: Record<string, string>) => {
			const args = [`-chdir=${workDir}`, "plan", "-input=false", "-var=account_id=0123456789abcdef0123456789abcdef"];
			for (const [k, v] of Object.entries(vars)) {
				args.push(`-var=${k}=${v}`);
			}
			return spawnSync(cliBin, args, { encoding: "utf8" });
		};

		// Valid combinations:
		expect(runPlan({ enable_cloud_conv: "false" }).status).toBe(0);
		expect(runPlan({ enable_cloud_conv: "true", pika_cloud_conv_enabled: "true", pika_cloud_conv_accept_new: "true" }).status).toBe(0);
		expect(runPlan({ enable_cloud_conv: "true", pika_cloud_conv_enabled: "true", pika_cloud_conv_pause_exec: "true" }).status).toBe(0);
		expect(runPlan({ enable_cloud_conv: "true", pika_cloud_conv_drain_mode: "true", pika_cloud_conv_pause_exec: "true" }).status).toBe(0);

		// Invalid combinations MUST be rejected:
		const acceptWithoutEnabled = runPlan({
			enable_cloud_conv: "true",
			pika_cloud_conv_enabled: "false",
			pika_cloud_conv_accept_new: "true",
		});
		expect(acceptWithoutEnabled.status).not.toBe(0);
		expect(acceptWithoutEnabled.stderr).toContain("pika_cloud_conv_accept_new = true requires");

		const acceptWithDrain = runPlan({
			enable_cloud_conv: "true",
			pika_cloud_conv_enabled: "true",
			pika_cloud_conv_accept_new: "true",
			pika_cloud_conv_drain_mode: "true",
		});
		expect(acceptWithDrain.status).not.toBe(0);
		expect(acceptWithDrain.stderr).toContain("pika_cloud_conv_drain_mode = false");

		const acceptWithPause = runPlan({
			enable_cloud_conv: "true",
			pika_cloud_conv_enabled: "true",
			pika_cloud_conv_accept_new: "true",
			pika_cloud_conv_pause_exec: "true",
		});
		expect(acceptWithPause.status).not.toBe(0);
		expect(acceptWithPause.stderr).toContain("pika_cloud_conv_pause_exec = false");

		const pauseOnly = runPlan({ enable_cloud_conv: "true", pika_cloud_conv_pause_exec: "true" });
		expect(pauseOnly.status).not.toBe(0);
		expect(pauseOnly.stderr).toContain("pika_cloud_conv_pause_exec = true requires");

		const enabledWithoutInfra = runPlan({ enable_cloud_conv: "false", pika_cloud_conv_enabled: "true" });
		expect(enabledWithoutInfra.status).not.toBe(0);
		expect(enabledWithoutInfra.stderr).toContain("enable_cloud_conv = true");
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
		expect(rendered).not.toContain("PIKA_CONV_VERSION");

		const withVersion = renderTerraformTemplate(tpl, defaultConvTemplateVars({ conv_version: "0.4.1-abc1234" }));
		expect(withVersion).toContain('PIKA_CONV_VERSION = "0.4.1-abc1234"');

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

	it("wires PIKA_CLOUD_CONV_* flags -> TF_VAR_* in scripts/tf-edge.sh without clobbering explicit overrides", () => {
		const dir = makeTempDir("pika-tf-edge-");
		const mockTf = path.join(dir, "mock-tf");
		writeFileSync(
			mockTf,
			`#!/usr/bin/env bash
printf 'enable=%s enabled=%s accept=%s pause=%s drain=%s insecure=%s\\n' \\
  "\${TF_VAR_enable_cloud_conv-<unset>}" \\
  "\${TF_VAR_pika_cloud_conv_enabled-<unset>}" \\
  "\${TF_VAR_pika_cloud_conv_accept_new-<unset>}" \\
  "\${TF_VAR_pika_cloud_conv_pause_exec-<unset>}" \\
  "\${TF_VAR_pika_cloud_conv_drain_mode-<unset>}" \\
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

		expect(run({ PIKA_CLOUD_CONV_ENABLED: "true" })).toBe(
			"enable=true enabled=true accept=<unset> pause=<unset> drain=<unset> insecure=<unset>",
		);
		expect(run({ PIKA_CLOUD_CONV_ENABLED: "false" })).toBe(
			"enable=false enabled=false accept=<unset> pause=<unset> drain=<unset> insecure=<unset>",
		);
		expect(run({ PIKA_CLOUD_CONV_ENABLED: "true", TF_VAR_enable_cloud_conv: "false" })).toBe(
			"enable=false enabled=true accept=<unset> pause=<unset> drain=<unset> insecure=<unset>",
		);
		expect(run({ PIKA_CLOUD_CONV_INFRA_ENABLED: "true" })).toBe(
			"enable=true enabled=<unset> accept=<unset> pause=<unset> drain=<unset> insecure=<unset>",
		);
		expect(
			run({
				PIKA_CLOUD_CONV_DRAIN_MODE: "true",
				PIKA_CLOUD_CONV_PAUSE_EXEC: "true",
				PIKA_CLOUD_CONV_ACCEPT_NEW: "false",
			}),
		).toBe("enable=true enabled=<unset> accept=false pause=true drain=true insecure=<unset>");
	});
});

describe("scripts/deploy-edge.sh Cloudflare REST API probe, DAG, rollback, and safety guards", { timeout: 90_000 }, () => {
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
					PIKA_CLOUD_CONV_STATE_DIR: fixture.stateDir,
					CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
					CLOUDFLARE_API_TOKEN: "cf-test-token",
					...mockR2S3Env(extraEnv.CLOUDFLARE_API_BASE_URL ?? "http://127.0.0.1:1"),
					PIKA_VERIFY_ATTEMPTS: "2",
					PIKA_VERIFY_INTERVAL_SEC: "0",
					...extraEnv,
				},
			},
		);
	}

	it.each([10007, 10090])(
		"triggers no-write E0 bootstrap -> pika-tail -> pika-conv (--var PIKA_CONV_VERSION) -> Stage 1 no-write edge and STOPS before ACCEPT_NEW=true on Cloudflare REST API 404 code %i",
		async (cfErrorCode) => {
			const primarySecret = "super-secret-primary-key-0123456789";
			const fp = sha256Fp(primarySecret);
			const probeRequests: string[] = [];
			const r2Store = new Map<string, string>();

			const { baseUrl } = await startMockServer((req, res, body) => {
				if (handleMockR2Request(req, res, body, r2Store)) return;
				const url = req.url ?? "";
				if (url === "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika") {
					probeRequests.push(url);
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ success: false, errors: [{ code: cfErrorCode, message: "script not found" }] }));
					return;
				}
				if (url === "/api/health") {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							ok: true,
							version: "0.4.1",
							features: ["nodes", "cloud_conversations"],
							cloudMode: { enabled: true, acceptNew: false, drainMode: false, pauseExec: false },
						}),
					);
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
							edge: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: "1", stage1Capable: true, pikaDoSchemaVersion: 1 },
							conv: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: "1", workerVersion: expectedDefaultConvVersion },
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

			// Astra P0-01 + Opus P1-6: Fresh E0 bootstrap MUST deploy Stage 1 no-write baseline ONLY and STOP (exit non-zero)!
			expect(res.status).not.toBe(0);
			expect(res.stderr).toContain("Refusing to self-satisfy Stage 1");
			expect(probeRequests).toEqual(["/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika"]);

			const calls = readWranglerCalls(fixture.wranglerLog);
			expect(calls.map((c) => `${c.worker}:${c.args[0]}:${c.configKind}`)).toEqual([
				"pika-edge:deploy:bootstrap",
				"pika-tail:deploy:full",
				"pika-conv:deploy:full",
				"pika-edge:deploy:nowrite",
			]);
			// Final ACCEPT_NEW=true edge deploy MUST NEVER execute in the same run!
			expect(calls.filter((c) => c.worker === "pika-edge" && c.args[0] === "deploy" && c.configKind === "full")).toEqual([]);
			const convCall = calls.find((c) => c.worker === "pika-conv" && c.args[0] === "deploy");
			expect(convCall?.args).toEqual(["deploy", "--var", `PIKA_CONV_VERSION:${expectedDefaultConvVersion}`]);

			// Verify E0 bootstrap TOML stripped tail_consumers and PIKA_CONV, and forced all 5 PIKA_CLOUD_CONV_* to "false".
			const bootstrapToml = readFileSync(fixture.bootstrapCopyPath, "utf8");
			expect(bootstrapToml).not.toContain("tail_consumers");
			expect(bootstrapToml).not.toContain('binding = "PIKA_CONV"');
			expect(bootstrapToml).toContain('PIKA_CLOUD_CONV_ENABLED = "false"');
			expect(bootstrapToml).toContain('PIKA_CLOUD_CONV_ACCEPT_NEW = "false"');
			expect(bootstrapToml).toContain('PIKA_CLOUD_CONV_PAUSE_EXEC = "false"');
			expect(bootstrapToml).toContain('PIKA_CLOUD_CONV_DRAIN_MODE = "false"');
			expect(bootstrapToml).toContain('PIKA_CLOUD_CONV_INSECURE = "false"');

			// Verify Stage 1 no-write TOML kept PIKA_CONV & tail_consumers while forcing PIKA_CLOUD_CONV_ACCEPT_NEW = "false".
			const nowriteToml = readFileSync(fixture.nowriteCopyPath, "utf8");
			expect(nowriteToml).toContain('binding = "PIKA_CONV"');
			expect(nowriteToml).toContain('PIKA_CLOUD_CONV_ENABLED = "true"');
			expect(nowriteToml).toContain('PIKA_CLOUD_CONV_ACCEPT_NEW = "false"');
			expect(nowriteToml).not.toContain('PIKA_CLOUD_CONV_ACCEPT_NEW = "true"');
		},
	);

	it("skips E0 bootstrap when Cloudflare REST API returns HTTP 200 and deploys conv (--var PIKA_CONV_VERSION) -> edge", async () => {
		const r2Store = new Map<string, string>();
		const { baseUrl } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, r2Store)) return;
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
		expect(calls.map((c) => `${c.worker}:${c.args.join(" ")}`)).toEqual([
			`pika-conv:deploy --var PIKA_CONV_VERSION:${expectedDefaultConvVersion}`,
			"pika-edge:deploy",
		]);
		const finalLock = JSON.parse(r2Store.get("_pika-ops/cloud-conv/cloud-conv-ops-lock.json")!) as { state: string; op: string };
		expect(finalLock.state).toBe("released");
		expect(finalLock.op).toBe("deploy");
	});

	it.each([
		{ label: "HTTP 401 auth error", status: 401, body: { success: false, errors: [{ code: 10000, message: "auth error" }] } },
		{ label: "HTTP 500 server error", status: 500, body: { success: false, errors: [{ code: 10001, message: "internal" }] } },
		{ label: "HTTP 404 unexpected code 7003", status: 404, body: { success: false, errors: [{ code: 7003, message: "bad route" }] } },
	])("aborts immediately without deploying on Cloudflare REST API $label", async ({ status, body }) => {
		const r2Store = new Map<string, string>();
		const { baseUrl } = await startMockServer((req, res, reqBody) => {
			if (handleMockR2Request(req, res, reqBody, r2Store)) return;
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
		const r2Store = new Map<string, string>();
		const { baseUrl } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, r2Store)) return;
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
		expect(calls.map((c) => `${c.worker}:${c.args[0]}:${c.configKind}`)).toEqual(["pika-edge:deploy:nowrite"]);
		expect(calls[0]?.configContent).toContain('PIKA_CLOUD_CONV_ACCEPT_NEW = "false"');
		expect(readFileSync(path.join(fixture.convDir, "wrangler.toml"), "utf8")).toBe(convSentinel);
		expect(readFileSync(path.join(fixture.edgeDir, "wrangler.toml"), "utf8")).toContain('name = "pika"');
	});

	it("blocks @earendil-works/pi-durable downgrade unless --allow-conv-downgrade is explicitly passed", async () => {
		const r2Store = new Map<string, string>();
		const { baseUrl } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, r2Store)) return;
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
		const r2Store = new Map<string, string>();
		const { baseUrl } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, r2Store)) return;
			res.writeHead(404).end();
		});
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
			CLOUDFLARE_API_BASE_URL: baseUrl,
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
			CLOUDFLARE_API_BASE_URL: baseUrl,
			PIKA_CLOUD_CONV_SECRET: primarySecret,
		});
		expect(r2.status).not.toBe(0);
		expect(r2.stderr).toContain("refusing --skip-verify when PIKA_CLOUD_CONV_ACCEPT_NEW=true");
		expect(readWranglerCalls(f2.wranglerLog)).toEqual([]);

		// 3. Missing PIKA_CLOUD_CONV_SECRET / _NEXT refused when ACCEPT_NEW=true
		const f3 = createDeployFixture(outputsNoUrl);
		const r3 = await runDeploy(f3, ["--verify-url", "http://127.0.0.1:1"], {
			CLOUDFLARE_API_BASE_URL: baseUrl,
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
			const r2Store = new Map<string, string>();

			const { baseUrl } = await startMockServer((req, res, body) => {
				if (handleMockR2Request(req, res, body, r2Store)) return;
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
							features: ["nodes", "cloud_conversations"],
							cloudMode: { enabled: true, acceptNew: false, drainMode: false, pauseExec: false },
						}),
					);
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
			expect(calls.filter((c) => c.worker === "pika-edge" && c.args[0] === "deploy" && c.configKind === "full")).toEqual([]);
			const nowriteToml = readFileSync(fixture.nowriteCopyPath, "utf8");
			expect(nowriteToml).toContain('PIKA_CLOUD_CONV_ACCEPT_NEW = "false"');
		},
	);

	it("P0-05: refuses enabling ACCEPT_NEW=true when Step B auth-status fingerprints mismatch (NEVER runs final ACCEPT_NEW=true deploy)", async () => {
		const primarySecret = "p005-mismatch-secret-12345678";
		const fp = sha256Fp(primarySecret);
		const r2Store = new Map<string, string>();
		const fixture = createDeployFixture(
			renderedOutputs({
				enable_cloud_conv: true,
				pika_cloud_conv_enabled: true,
				pika_cloud_conv_accept_new: true,
			}),
		);

		const { baseUrl } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, r2Store)) return;
			const calls = readWranglerCalls(fixture.wranglerLog);
			const convDeployed = calls.some((c) => c.worker === "pika-conv" && c.args[0] === "deploy");
			const nowriteDeployed = calls.some((c) => c.worker === "pika-edge" && c.args[0] === "deploy" && c.configKind === "nowrite");
			if (req.url === "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika") {
				res.writeHead(200).end("// existing edge\n");
				return;
			}
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						ok: true,
						version: "0.4.1",
						features: ["nodes", "cloud_conversations"],
						cloudMode: { enabled: true, acceptNew: !nowriteDeployed, drainMode: false, pauseExec: false },
					}),
				);
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: 1, stage1Capable: true },
						// Pre-deploy matches; after candidate conv deploy, conv reports mismatched secret fingerprint!
						conv: {
							primaryFp: convDeployed ? "0000deadbeef" : fp,
							nextFp: null,
							sendKey: "primary",
							proto: 1,
							workerVersion: expectedDefaultConvVersion,
						},
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});

		const res = await runDeploy(fixture, ["--verify-url", baseUrl], {
			CLOUDFLARE_API_BASE_URL: baseUrl,
			PIKA_CLOUD_CONV_SECRET: primarySecret,
		});

		expect(res.status).not.toBe(0);
		expect(res.stderr).toContain("primaryFp mismatch");

		const calls = readWranglerCalls(fixture.wranglerLog);
		// Safe upgrade order: no-write Edge deployed FIRST, then candidate conv, then Step B mismatch aborts BEFORE final ACCEPT_NEW=true!
		expect(calls.map((c) => `${c.worker}:${c.args[0]}:${c.configKind}`)).toEqual(["pika-edge:deploy:nowrite", "pika-conv:deploy:full"]);
		expect(calls.filter((c) => c.worker === "pika-edge" && c.args[0] === "deploy" && c.configKind === "full")).toEqual([]);
	});

	it("Astra P0-01 + Opus P1-6: upgrading from v0.4.1 with ACCEPT_NEW=true deploys ONLY no-write Stage 1 baseline, verifies, and STOPS (never flips ACCEPT_NEW=true in same run)", async () => {
		const primarySecret = "p005-twophase-upgrade-secret-999";
		const fp = sha256Fp(primarySecret);
		const r2Store = new Map<string, string>();
		const fixture = createDeployFixture(
			renderedOutputs({
				enable_cloud_conv: true,
				pika_cloud_conv_enabled: true,
				pika_cloud_conv_accept_new: true,
			}),
		);

		const { baseUrl } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, r2Store)) return;
			const calls = readWranglerCalls(fixture.wranglerLog);
			const nowriteDeployed = calls.some((c) => c.worker === "pika-edge" && c.args[0] === "deploy" && c.configKind === "nowrite");
			const convSecretSynced = calls.some(
				(c) => c.worker === "pika-conv" && c.args[0] === "secret" && c.args[2] === "PIKA_CLOUD_CONV_SECRET",
			);

			if (req.url === "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika") {
				res.writeHead(200).end("// existing v0.4.1 worker\n");
				return;
			}
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify(
						nowriteDeployed
							? {
									ok: true,
									version: "0.4.1",
									features: ["nodes", "cloud_conversations"],
									cloudMode: { enabled: true, acceptNew: false, drainMode: false, pauseExec: false },
								}
							: {
									ok: true,
									version: "0.4.1",
									features: ["nodes"],
								},
					),
				);
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				// Before Stage 1 baseline deploy, live v0.4.1 lacks /__internal/cloud-conv/auth-status -> 404.
				if (!nowriteDeployed) {
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "not_found" }));
					return;
				}
				// Secrets must be synced BEFORE Stage 1 auth-status verification succeeds.
				if (!convSecretSynced) {
					res.writeHead(401, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "unauthorized" }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: "1", stage1Capable: true, pikaDoSchemaVersion: 1 },
						conv: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: "1", workerVersion: expectedDefaultConvVersion },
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

		// MUST exit non-zero and NEVER enable ACCEPT_NEW=true in the same run!
		expect(res.status).not.toBe(0);
		expect(res.stdout).toContain("[Stage 1 Baseline]");
		expect(res.stderr).toContain("Refusing to self-satisfy Stage 1");
		expect(res.stderr).toContain("re-run deploy-edge.sh");

		const calls = readWranglerCalls(fixture.wranglerLog);
		expect(calls.map((c) => `${c.worker}:${c.args[0]}:${c.args[0] === "secret" ? c.args[2] : c.configKind}`)).toEqual([
			"pika-conv:deploy:full",
			"pika-edge:deploy:nowrite",
			"pika-edge:secret:PIKA_CLOUD_CONV_SECRET",
			"pika-edge:secret:PIKA_CLOUD_CONV_SEND_KEY",
			"pika-conv:secret:PIKA_CLOUD_CONV_SECRET",
			"pika-conv:secret:PIKA_CLOUD_CONV_SEND_KEY",
		]);
		expect(calls.filter((c) => c.worker === "pika-edge" && c.args[0] === "deploy" && c.configKind === "full")).toEqual([]);
		const nowriteCall = calls.find((c) => c.worker === "pika-edge" && c.args[0] === "deploy" && c.configKind === "nowrite");
		expect(nowriteCall?.configContent).toContain('PIKA_CLOUD_CONV_ACCEPT_NEW = "false"');
	});

	it("Astra P0-01 + P1-08: when Stage 1 WAS already live, deploys no-write Edge FIRST before candidate pika-conv, rejects stale conv.workerVersion, and enables ACCEPT_NEW=true ONLY after candidate re-verification passes", async () => {
		const primarySecret = "p005-already-stage1-secret-8888";
		const fp = sha256Fp(primarySecret);

		// 1. Stale/reused old Conv probe (reports old workerVersion "0.4.1-old0000" after candidate deploy) -> MUST FAIL CLOSED!
		const staleR2Store = new Map<string, string>();
		const staleFixture = createDeployFixture(
			renderedOutputs({
				enable_cloud_conv: true,
				pika_cloud_conv_enabled: true,
				pika_cloud_conv_accept_new: true,
			}),
		);
		const staleServer = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, staleR2Store)) return;
			const calls = readWranglerCalls(staleFixture.wranglerLog);
			const nowriteDeployed = calls.some((c) => c.worker === "pika-edge" && c.args[0] === "deploy" && c.configKind === "nowrite");
			if (req.url === "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika") {
				res.writeHead(200).end("// existing stage1-capable worker\n");
				return;
			}
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						ok: true,
						version: "0.4.1",
						features: ["nodes", "cloud_conversations"],
						cloudMode: { enabled: true, acceptNew: !nowriteDeployed, drainMode: false, pauseExec: false },
					}),
				);
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: "1", stage1Capable: true, pikaDoSchemaVersion: 1 },
						conv: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: "1", workerVersion: "0.4.1-old0000" },
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});

		const staleRes = await runDeploy(staleFixture, ["--verify-url", staleServer.baseUrl], {
			CLOUDFLARE_API_BASE_URL: staleServer.baseUrl,
			PIKA_CLOUD_CONV_SECRET: primarySecret,
		});
		expect(staleRes.status).not.toBe(0);
		expect(staleRes.stderr).toContain("conv.workerVersion mismatch");
		expect(staleRes.stderr).toContain("0.4.1-old0000");
		const staleCalls = readWranglerCalls(staleFixture.wranglerLog);
		// Safe upgrade order: temporary no-write Edge deployed FIRST, then candidate conv; final ACCEPT_NEW=true edge MUST NEVER run!
		expect(staleCalls.map((c) => `${c.worker}:${c.args[0]}:${c.configKind}`)).toEqual([
			"pika-edge:deploy:nowrite",
			"pika-conv:deploy:full",
		]);
		expect(staleCalls.filter((c) => c.worker === "pika-edge" && c.configKind === "full")).toEqual([]);

		// 2. When candidate Conv updates to expectedDefaultConvVersion, deploys no-write edge FIRST -> conv -> re-verifies -> ACCEPT_NEW=true edge!
		const okR2Store = new Map<string, string>();
		const okFixture = createDeployFixture(
			renderedOutputs({
				enable_cloud_conv: true,
				pika_cloud_conv_enabled: true,
				pika_cloud_conv_accept_new: true,
			}),
		);
		const okServer = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, okR2Store)) return;
			const calls = readWranglerCalls(okFixture.wranglerLog);
			const nowriteDeployed = calls.some((c) => c.worker === "pika-edge" && c.args[0] === "deploy" && c.configKind === "nowrite");
			const convDeployed = calls.some((c) => c.worker === "pika-conv" && c.args[0] === "deploy");
			const fullEdgeDeployed = calls.some((c) => c.worker === "pika-edge" && c.args[0] === "deploy" && c.configKind === "full");
			if (req.url === "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika") {
				res.writeHead(200).end("// existing stage1-capable worker\n");
				return;
			}
			if (req.url === "/api/health") {
				const liveAcceptNew = fullEdgeDeployed ? true : !nowriteDeployed;
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						ok: true,
						version: "0.4.1",
						features: ["nodes", "cloud_conversations"],
						cloudMode: { enabled: true, acceptNew: liveAcceptNew, drainMode: false, pauseExec: false },
					}),
				);
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: "1", stage1Capable: true, pikaDoSchemaVersion: 1 },
						conv: {
							primaryFp: fp,
							nextFp: null,
							sendKey: "primary",
							proto: "1",
							// Pre-deploy returns old version; post-deploy returns newly injected candidate version!
							workerVersion: convDeployed ? expectedDefaultConvVersion : "0.4.1-old0000",
						},
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});

		const okRes = await runDeploy(okFixture, ["--verify-url", okServer.baseUrl], {
			CLOUDFLARE_API_BASE_URL: okServer.baseUrl,
			PIKA_CLOUD_CONV_SECRET: primarySecret,
		});
		expect(okRes.status, okRes.stdout + okRes.stderr).toBe(0);
		expect(okRes.stdout).toContain("[Candidate Step A]");
		expect(okRes.stdout).toContain("[Candidate Step B]");
		expect(okRes.stdout).toContain("[Candidate Step C]");
		const okCalls = readWranglerCalls(okFixture.wranglerLog);
		expect(okCalls.map((c) => `${c.worker}:${c.args[0]}:${c.configKind}`)).toEqual([
			"pika-edge:deploy:nowrite",
			"pika-conv:deploy:full",
			"pika-edge:deploy:full",
		]);
		expect(okCalls[1]?.args).toEqual(["deploy", "--var", `PIKA_CONV_VERSION:${expectedDefaultConvVersion}`]);
	});

	it("waits past the old 5-attempt propagation limit on Step A, sends Cache-Control: no-cache, and alerts loudly if aborted after Step A", async () => {
		const primarySecret = "delayed-prop-primary-secret-0123456789abcdef";
		const fp = sha256Fp(primarySecret);
		const r2Store = new Map<string, string>();
		const fixture = createDeployFixture(
			renderedOutputs({
				enable_cloud_conv: true,
				pika_cloud_conv_enabled: true,
				pika_cloud_conv_accept_new: true,
			}),
		);
		let stepAHealthPolls = 0;
		const seenCacheControl: Record<string, string[]> = { health: [], auth: [] };
		const server = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, r2Store)) return;
			const calls = readWranglerCalls(fixture.wranglerLog);
			const nowriteDeployed = calls.some((c) => c.worker === "pika-edge" && c.args[0] === "deploy" && c.configKind === "nowrite");
			const convDeployed = calls.some((c) => c.worker === "pika-conv" && c.args[0] === "deploy");
			const fullEdgeDeployed = calls.some((c) => c.worker === "pika-edge" && c.args[0] === "deploy" && c.configKind === "full");
			if (req.url === "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika") {
				res.writeHead(200).end("// existing stage1-capable worker\n");
				return;
			}
			if (req.url === "/api/health") {
				seenCacheControl.health.push(String(req.headers["cache-control"] ?? ""));
				if (nowriteDeployed && !convDeployed && !fullEdgeDeployed) {
					stepAHealthPolls += 1;
				}
				// Simulate Cloudflare edge propagation lag: first 6 Step A probes still hit old 0.7.0 / acceptNew=true.
				const propagatedStepA = nowriteDeployed && stepAHealthPolls >= 7;
				const liveVersion = fullEdgeDeployed || propagatedStepA ? "0.8.0" : "0.7.0";
				const liveAcceptNew = fullEdgeDeployed ? true : !propagatedStepA;
				res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
				res.end(
					JSON.stringify({
						ok: true,
						version: liveVersion,
						features: ["nodes", "cloud_conversations"],
						cloudMode: { enabled: true, acceptNew: liveAcceptNew, drainMode: false, pauseExec: false },
					}),
				);
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				seenCacheControl.auth.push(String(req.headers["cache-control"] ?? ""));
				res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
				res.end(
					JSON.stringify({
						edge: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: "1", stage1Capable: true, pikaDoSchemaVersion: 1 },
						conv: {
							primaryFp: fp,
							nextFp: null,
							sendKey: "primary",
							proto: "1",
							workerVersion: convDeployed ? expectedDefaultConvVersion : "0.7.0-old0000",
						},
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});

		const res = await runDeploy(fixture, ["--verify-url", server.baseUrl, "--expected-health-version", "0.8.0"], {
			CLOUDFLARE_API_BASE_URL: server.baseUrl,
			PIKA_CLOUD_CONV_SECRET: primarySecret,
			// Empty string exercises the script's built-in default (30 attempts) while keeping interval 0s for fast tests.
			PIKA_VERIFY_ATTEMPTS: "",
		});
		expect(res.status, res.stdout + res.stderr).toBe(0);
		expect(stepAHealthPolls).toBe(7);
		expect(seenCacheControl.health.length).toBeGreaterThan(0);
		expect(seenCacheControl.health.every((v) => v === "no-cache")).toBe(true);
		expect(seenCacheControl.auth.length).toBeGreaterThan(0);
		expect(seenCacheControl.auth.every((v) => v === "no-cache")).toBe(true);
		expect(res.stderr).not.toContain("CRITICAL: aborted after Candidate Step A");

		// Now verify that aborting after Step A deployed temporary ACCEPT_NEW="false" prints a loud CRITICAL warning + GH Actions annotation.
		const failR2Store = new Map<string, string>();
		const failFixture = createDeployFixture(
			renderedOutputs({
				enable_cloud_conv: true,
				pika_cloud_conv_enabled: true,
				pika_cloud_conv_accept_new: true,
			}),
		);
		const failServer = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, failR2Store)) return;
			const calls = readWranglerCalls(failFixture.wranglerLog);
			const nowriteDeployed = calls.some((c) => c.worker === "pika-edge" && c.args[0] === "deploy" && c.configKind === "nowrite");
			if (req.url === "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika") {
				res.writeHead(200).end("// existing stage1-capable worker\n");
				return;
			}
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						ok: true,
						version: nowriteDeployed ? "0.8.0" : "0.7.0",
						features: ["nodes", "cloud_conversations"],
						cloudMode: { enabled: true, acceptNew: !nowriteDeployed, drainMode: false, pauseExec: false },
					}),
				);
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: "1", stage1Capable: true, pikaDoSchemaVersion: 1 },
						conv: {
							primaryFp: fp,
							nextFp: null,
							sendKey: "primary",
							proto: "1",
							// Stuck on old conv version so Step B fails verification after Step A deployed temporary no-write Edge.
							workerVersion: "0.7.0-stuck00",
						},
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});

		const failRes = await runDeploy(failFixture, ["--verify-url", failServer.baseUrl], {
			CLOUDFLARE_API_BASE_URL: failServer.baseUrl,
			PIKA_CLOUD_CONV_SECRET: primarySecret,
			GITHUB_ACTIONS: "true",
		});
		expect(failRes.status).not.toBe(0);
		expect(failRes.stderr).toContain("CRITICAL: aborted after Candidate Step A deployed temporary PIKA_CLOUD_CONV_ACCEPT_NEW=\"false\"");
		expect(failRes.stdout).toContain("::error::deploy-edge: CRITICAL: aborted after Candidate Step A");
	});

	it("P1-13 + Astra P0-02: two-phase intent-first R2 high-water mark, shared atomic ops lock (If-None-Match / If-Match 412), and crash-mid-deploy pendingVersion downgrade block", async () => {
		const r2Store = new Map<string, string>();
		const r2Requests: MockR2RequestRecord[] = [];
		const highwaterKey = "_pika-ops/cloud-conv/pi-durable-highwater.json";
		const opsLockKey = "_pika-ops/cloud-conv/cloud-conv-ops-lock.json";
		setMockR2Object(
			r2Store,
			highwaterKey,
			JSON.stringify({
				version: 1,
				piDurableVersion: "1.11.0",
				workerName: "pika-conv",
				updatedAt: "2026-12-22T00:00:00.000Z",
				updatedBy: "operator-mac",
			}),
		);

		let injectHighwater412 = false;
		let injectOpsLockAcquire412 = false;
		const { baseUrl } = await startMockServer((req, res, body) => {
			if (
				handleMockR2Request(req, res, body, r2Store, {
					requests: r2Requests,
					failMode: (method, key) => {
						if (injectHighwater412 && method === "PUT" && key === highwaterKey) {
							return { status: 412, body: { success: false, errors: [{ code: 10040, message: "Precondition Failed (injected)" }] } };
						}
						if (injectOpsLockAcquire412 && method === "PUT" && key === opsLockKey) {
							return { status: 412, body: { success: false, errors: [{ code: 10040, message: "Precondition Failed (race on lock)" }] } };
						}
						return null;
					},
				})
			) {
				return;
			}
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

		// 2a. Active cloud-conv-ops-lock.json blocks concurrent deploy with ZERO wrangler calls!
		setMockR2Object(
			r2Store,
			opsLockKey,
			JSON.stringify({ version: 1, state: "active", op: "deploy", leaseId: "other-runner-lease", host: "runner-a" }),
		);
		const contendedFixture = createDeployFixture(outputsWithBucket, { piDurableVersion: "1.12.0" });
		const contended = await runDeploy(contendedFixture, ["--skip-verify"], { CLOUDFLARE_API_BASE_URL: baseUrl });
		expect(contended.status).not.toBe(0);
		expect(contended.stderr).toContain("active remote R2 ops lock already held");
		expect(readWranglerCalls(contendedFixture.wranglerLog)).toEqual([]);
		r2Store.delete(opsLockKey);

		// 2b. Concurrent race on initial If-None-Match: * lock acquire (HTTP 412) fails closed with ZERO wrangler calls!
		injectOpsLockAcquire412 = true;
		const raceCreateFixture = createDeployFixture(outputsWithBucket, { piDurableVersion: "1.12.0" });
		const raceCreate = await runDeploy(raceCreateFixture, ["--skip-verify"], { CLOUDFLARE_API_BASE_URL: baseUrl });
		expect(raceCreate.status).not.toBe(0);
		expect(raceCreate.stderr).toContain("412 Precondition Failed");
		expect(readWranglerCalls(raceCreateFixture.wranglerLog)).toEqual([]);
		injectOpsLockAcquire412 = false;

		// 3. Concurrent high-water CAS contention (If-Match -> 412) fails closed BEFORE calling wrangler deploy and writes released tombstone!
		injectHighwater412 = true;
		const casFailFixture = createDeployFixture(outputsWithBucket, { piDurableVersion: "1.12.0" });
		const casFail = await runDeploy(casFailFixture, ["--skip-verify"], { CLOUDFLARE_API_BASE_URL: baseUrl });
		expect(casFail.status).not.toBe(0);
		expect(casFail.stderr).toContain("412 Precondition Failed");
		expect(readWranglerCalls(casFailFixture.wranglerLog)).toEqual([]);
		const casFailLock = JSON.parse(r2Store.get(opsLockKey)!) as { state: string; op: string; leaseId: string; releasedAt: number };
		expect(casFailLock.state).toBe("released");
		expect(casFailLock.op).toBe("deploy");
		expect(typeof casFailLock.releasedAt).toBe("number");
		injectHighwater412 = false;

		// 3b. Concurrent race on released -> active re-acquisition (PUT If-Match -> 412) fails closed with ZERO wrangler calls!
		injectOpsLockAcquire412 = true;
		const raceReacquireFixture = createDeployFixture(outputsWithBucket, { piDurableVersion: "1.12.0" });
		const raceReacquire = await runDeploy(raceReacquireFixture, ["--skip-verify"], { CLOUDFLARE_API_BASE_URL: baseUrl });
		expect(raceReacquire.status).not.toBe(0);
		expect(raceReacquire.stderr).toContain("412 Precondition Failed");
		expect(readWranglerCalls(raceReacquireFixture.wranglerLog)).toEqual([]);
		injectOpsLockAcquire412 = false;

		// 4. Explicit --allow-conv-downgrade re-acquires released tombstone via PUT If-Match and preserves monotonic high-water!
		r2Requests.length = 0;
		const overrideFixture = createDeployFixture(outputsWithBucket, { piDurableVersion: "1.10.0" });
		const overridden = await runDeploy(overrideFixture, ["--allow-conv-downgrade", "--skip-verify"], {
			CLOUDFLARE_API_BASE_URL: baseUrl,
		});
		expect(overridden.status, overridden.stdout + overridden.stderr).toBe(0);
		const afterOverride = JSON.parse(r2Store.get(highwaterKey)!) as { piDurableVersion: string; pendingVersion: string | null };
		expect(afterOverride.piDurableVersion).toBe("1.11.0");
		expect(afterOverride.pendingVersion).toBeNull();
		const afterOverrideLock = JSON.parse(r2Store.get(opsLockKey)!) as { state: string; leaseId: string; releasedAt: number };
		expect(afterOverrideLock.state).toBe("released");
		expect(typeof afterOverrideLock.releasedAt).toBe("number");
		// Re-acquisition from released tombstone AND release both used conditional PUT If-Match (ZERO DELETE)!
		const overrideLockPuts = r2Requests.filter((r) => r.method === "PUT" && r.key === opsLockKey);
		expect(overrideLockPuts.length).toBe(2);
		expect(overrideLockPuts.every((r) => Boolean(r.ifMatch))).toBe(true);
		expect(r2Requests.filter((r) => r.method === "DELETE")).toEqual([]);

		// 5. Astra P0-02 crash-mid-deploy: deploying 1.12.0 crashes inside wrangler deploy AFTER recording pendingVersion=1.12.0!
		const crashFixture = createDeployFixture(outputsWithBucket, { piDurableVersion: "1.12.0", failDeployWorker: "pika-conv" });
		const crashed = await runDeploy(crashFixture, ["--skip-verify"], { CLOUDFLARE_API_BASE_URL: baseUrl });
		expect(crashed.status).not.toBe(0);
		const afterCrash = JSON.parse(r2Store.get(highwaterKey)!) as { piDurableVersion: string; pendingVersion: string | null };
		expect(afterCrash.piDurableVersion).toBe("1.11.0");
		expect(afterCrash.pendingVersion).toBe("1.12.0");

		// 6. Fresh runner attempting to deploy 1.11.0 after mid-deploy crash is BLOCKED because max(1.11.0, pending 1.12.0) == 1.12.0!
		const postCrashDowngradeFixture = createDeployFixture(outputsWithBucket, { piDurableVersion: "1.11.0" });
		const postCrashBlocked = await runDeploy(postCrashDowngradeFixture, ["--skip-verify"], { CLOUDFLARE_API_BASE_URL: baseUrl });
		expect(postCrashBlocked.status).not.toBe(0);
		expect(postCrashBlocked.stderr).toContain("refusing @earendil-works/pi-durable downgrade (1.12.0");
		expect(postCrashBlocked.stderr).toContain("pendingVersion");
		expect(readWranglerCalls(postCrashDowngradeFixture.wranglerLog)).toEqual([]);

		// 7. Subsequent 1.12.0 deploy (starting from missing ops-lock -> If-None-Match: *) reconciles leftover pendingVersion=1.12.0,
		//    confirms piDurableVersion=1.12.0 + clears pendingVersion, and releases ops-lock via PUT If-Match tombstone!
		r2Store.delete(opsLockKey);
		r2Requests.length = 0;
		const reconcileFixture = createDeployFixture(outputsWithBucket, { piDurableVersion: "1.12.0" });
		const reconciled = await runDeploy(reconcileFixture, ["--skip-verify"], { CLOUDFLARE_API_BASE_URL: baseUrl });
		expect(reconciled.status, reconciled.stdout + reconciled.stderr).toBe(0);
		expect(reconciled.stdout).toContain("reconciling leftover remote pendingVersion=1.12.0");
		const finalHw = JSON.parse(r2Store.get(highwaterKey)!) as { piDurableVersion: string; pendingVersion: string | null };
		expect(finalHw.piDurableVersion).toBe("1.12.0");
		expect(finalHw.pendingVersion).toBeNull();
		const finalLock = JSON.parse(r2Store.get(opsLockKey)!) as { state: string; leaseId: string; releasedAt: number };
		expect(finalLock.state).toBe("released");
		expect(typeof finalLock.releasedAt).toBe("number");

		// Verify conditional R2 headers: initial acquire used If-None-Match: *, release & highwater updates used PUT If-Match, ZERO DELETE!
		expect(r2Requests.some((r) => r.method === "PUT" && r.key === opsLockKey && r.ifNoneMatch === "*")).toBe(true);
		expect(r2Requests.some((r) => r.method === "PUT" && r.key === opsLockKey && Boolean(r.ifMatch))).toBe(true);
		expect(r2Requests.filter((r) => r.method === "DELETE")).toEqual([]);
		const hwPuts = r2Requests.filter((r) => r.method === "PUT" && r.key === highwaterKey);
		expect(hwPuts.length).toBe(2);
		expect(hwPuts.every((r) => Boolean(r.ifMatch))).toBe(true);

		// Verify mock R2 S3 server strictly rejects conditional DELETE (If-Match) with HTTP 400 (Cloudflare R2 does not support it).
		const delUrl = `${baseUrl}/pika-objects/${opsLockKey}`;
		const delRes = await fetch(delUrl, {
			method: "DELETE",
			headers: signTestAwsV4S3Request({
				method: "DELETE",
				url: delUrl,
				extraHeaders: { "if-match": '"any-etag"' },
			}),
		});
		expect(delRes.status).toBe(400);
		expect(await delRes.text()).toContain("does not support conditional DELETE");
	}, 90_000);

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
		{
			label: "HTTP 500 R2 outage",
			status: 500,
			body: '<?xml version="1.0" encoding="UTF-8"?><Error><Code>InternalError</Code><Message>internal</Message></Error>',
		},
		{
			label: "HTTP 403 permission denied",
			status: 403,
			body: '<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code><Message>forbidden</Message></Error>',
		},
		{
			label: "HTTP 404 NoSuchBucket",
			status: 404,
			body: '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchBucket</Code><Message>The specified bucket does not exist.</Message></Error>',
		},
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
			expect(convRes.stderr).toContain("failed to read");
			expect(readWranglerCalls(convFixture.wranglerLog)).toEqual([]);

			// 2. --edge-only emergency rollback MUST STILL SUCCEED without touching workers/pika-conv!
			const rollbackFixture = createDeployFixture(outputs);
			const convSentinel = '# untouched during r2 outage\nname = "pika-conv"\n';
			writeFileSync(path.join(rollbackFixture.convDir, "wrangler.toml"), convSentinel, "utf8");
			const rollbackRes = await runDeploy(rollbackFixture, ["--edge-only", "--skip-verify"], { CLOUDFLARE_API_BASE_URL: baseUrl });
			expect(rollbackRes.status, rollbackRes.stdout + rollbackRes.stderr).toBe(0);
			const rbCalls = readWranglerCalls(rollbackFixture.wranglerLog);
			expect(rbCalls.map((c) => `${c.worker}:${c.args[0]}:${c.configKind}`)).toEqual(["pika-edge:deploy:nowrite"]);
			expect(rbCalls[0]?.configContent).toContain('PIKA_CLOUD_CONV_ACCEPT_NEW = "false"');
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
			env: { ...cleanProcessEnv, CI: "1", PIKA_OWNER_TOKEN: "pko_test_owner_token" },
		});
		expect(blocked.status).not.toBe(0);
		expect(blocked.stdout).toContain("conv_001,conv_002,conv_003");
		expect(blocked.stderr).toContain("freezeGen=0");
		expect(blocked.stderr).toContain("sealedCount=2");
		expect(blocked.stderr).toContain("pendingPurgesCount=1");
		expect(seenQueries.some((q) => q.includes("cursor=page2_cursor"))).toBe(true);

		// 2. Freeze via --freeze-cloud while draining finishes -> still blocks until 0 conversations & 0 pending purges.
		const frozenStillDraining = await spawnAsync(deployEdgeScript, ["--no-op", "--freeze-cloud", "--verify-url", baseUrl], {
			env: { ...cleanProcessEnv, CI: "1", PIKA_OWNER_TOKEN: "pko_test_owner_token" },
		});
		expect(frozenStillDraining.status).not.toBe(0);
		expect(freezeGen).toBe(1);
		expect(seenOrigins).toEqual([new URL(baseUrl).origin]);

		// 3. Once all conversations are conditionally deleted and pending purges drain to 0 -> PASSES!
		remainingConversations = [];
		pendingPurges = 0;
		const passed = await spawnAsync(deployEdgeScript, ["--no-op", "--check-decommission", "--verify-url", baseUrl], {
			env: { ...cleanProcessEnv, CI: "1", PIKA_OWNER_TOKEN: "pko_test_owner_token" },
		});
		expect(passed.status, passed.stdout + passed.stderr).toBe(0);
		expect(passed.stdout).toContain("decommissioning audit PASSED");
	});

	it("Astra P0-03: --check-decommission --global fetches ALL historical & active tenants via signed GET /__internal/cloud-conv/tenants (paginated) and fails closed on any unreachable or non-empty tenant", async () => {
		const convSecret = "global-decomm-hmac-secret-123456";
		const tenantState: Record<
			string,
			{ reachable: boolean; freezeGen: number; conversations: Array<{ id: string }>; pendingPurges: number }
		> = {
			alice: { reachable: true, freezeGen: 1, conversations: [], pendingPurges: 0 },
			bob: { reachable: false, freezeGen: 1, conversations: [], pendingPurges: 0 },
			carol: { reachable: true, freezeGen: 1, conversations: [{ id: "cc_carol_sealed" }], pendingPurges: 0 },
		};
		const tenantsRequests: string[] = [];

		const { baseUrl } = await startMockServer((req, res) => {
			const urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
			if (urlObj.pathname === "/__internal/cloud-conv/tenants" && req.method === "GET") {
				const proto = req.headers["x-pika-cloud-conv-proto"];
				const keyId = String(req.headers["x-pika-cloud-conv-key-id"] ?? "");
				const ts = String(req.headers["x-pika-cloud-conv-timestamp"] ?? "");
				const token = String(req.headers["x-pika-cloud-conv-token"] ?? "");
				const expected = computeCloudConvInternalHmac(convSecret, keyId, ts, "/__internal/cloud-conv/tenants", "c2e", "GET");
				if (proto !== "1" || keyId !== "primary" || token !== expected) {
					res.writeHead(401, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "unauthorized" }));
					return;
				}
				const cursor = urlObj.searchParams.get("cursor");
				tenantsRequests.push(cursor ?? "<page1>");
				res.writeHead(200, { "content-type": "application/json" });
				if (!cursor) {
					res.end(
						JSON.stringify({
							historicalTenants: [
								{ uid: "alice", key: "cloud-historical-tenants/alice.json" },
								{ uid: "bob", key: "cloud-historical-tenants/bob.json" },
							],
							activeTenants: [{ uid: "alice", key: "cloud-active-tenants/alice.json" }],
							nextCursor: "tenants_page_2",
						}),
					);
				} else if (cursor === "tenants_page_2") {
					res.end(
						JSON.stringify({
							historicalTenants: [{ uid: "carol", key: "cloud-historical-tenants/carol.json" }],
							activeTenants: [],
							nextCursor: null,
						}),
					);
				} else {
					res.end(JSON.stringify({ historicalTenants: [], activeTenants: [], nextCursor: null }));
				}
				return;
			}

			const m = /^\/u\/([^/]+)(\/api\/v1\/cloud\/(?:freeze|conversations))$/.exec(urlObj.pathname);
			if (m) {
				const uid = decodeURIComponent(m[1]!);
				const subPath = m[2]!;
				const st = tenantState[uid];
				if (!st || !st.reachable) {
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "tenant_not_found" }));
					return;
				}
				if (req.headers.authorization !== "Bearer pko_global_owner") {
					res.writeHead(401, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "unauthorized" }));
					return;
				}
				if (subPath === "/api/v1/cloud/freeze") {
					if (req.method === "POST") st.freezeGen += 1;
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							freezeGen: st.freezeGen,
							totalConversations: st.conversations.length,
							initializingCount: 0,
							activeCount: 0,
							sealedCount: st.conversations.length,
							deletingCount: 0,
							pendingPurgesCount: st.pendingPurges,
						}),
					);
					return;
				}
				if (subPath === "/api/v1/cloud/conversations") {
					expect(urlObj.searchParams.get("order")).toBe("id");
					expect(urlObj.searchParams.get("includeSealed")).toBe("true");
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ items: st.conversations, nextCursor: null }));
					return;
				}
			}
			res.writeHead(404).end();
		});

		const runGlobal = (extraArgs: string[] = []) =>
			spawnAsync(deployEdgeScript, ["--no-op", "--check-decommission", "--global", "--verify-url", baseUrl, ...extraArgs], {
				env: {
					...cleanProcessEnv,
					CI: "1",
					PIKA_OWNER_TOKEN: "pko_global_owner",
					PIKA_CLOUD_CONV_SECRET: convSecret,
				},
			});

		// 1. Historical tenant bob is unreachable (404) AND carol still has a sealed conversation -> MUST FAIL CLOSED!
		const failBoth = await runGlobal();
		expect(failBoth.status).not.toBe(0);
		expect(failBoth.stderr).toContain("GLOBAL decommissioning audit FAILED for 2/3 tenant(s)");
		expect(failBoth.stderr).toContain("bob");
		expect(failBoth.stderr).toContain("HTTP 404");
		expect(failBoth.stderr).toContain("carol");
		expect(failBoth.stderr).toContain("totalConversations=1");
		expect(failBoth.stdout).toContain("cc_carol_sealed");
		expect(tenantsRequests).toEqual(["<page1>", "tenants_page_2"]);

		// 2. Make bob reachable, but leave carol non-empty -> STILL FAILS CLOSED!
		tenantState.bob!.reachable = true;
		const failCarol = await runGlobal();
		expect(failCarol.status).not.toBe(0);
		expect(failCarol.stderr).toContain("GLOBAL decommissioning audit FAILED for 1/3 tenant(s)");
		expect(failCarol.stderr).toContain("carol");

		// 3. Drain carol to 0 conversations & 0 pending purges -> ALL 3 tenants PASS!
		tenantState.carol!.conversations = [];
		const passAll = await runGlobal();
		expect(passAll.status, passAll.stdout + passAll.stderr).toBe(0);
		expect(passAll.stdout).toContain("GLOBAL decommissioning audit PASSED across 3 tenant(s) (alice bob carol");
	});
});

describe("scripts/rotate-cloud-conv-secret.sh 3-phase rotation & Phase 3a crash recovery", { timeout: 90_000 }, () => {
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

// Opus P1-4: strictly emulate wrangler@4.176.2 yargs strict() mode rejecting --force or any unknown flag on secret delete!
if (action === "delete") {
  const extraFlags = args.slice(3);
  if (extraFlags.length > 0 || !secretName || secretName.startsWith("-")) {
    process.stderr.write(\`Unknown argument(s) for wrangler secret delete: \${extraFlags.join(" ")}\\n\`);
    process.exit(2);
  }
  if (process.stdin.isTTY) {
    process.stderr.write("wrangler secret delete requires non-interactive stdin (</dev/null)\\n");
    process.exit(2);
  }
} else if (action === "put") {
  if (args.length !== 3 || !secretName || secretName.startsWith("-")) {
    process.stderr.write(\`Unknown argument(s) for wrangler secret put: \${args.slice(3).join(" ")}\\n\`);
    process.exit(2);
  }
} else {
  process.exit(2);
}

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

	async function startAuthStatusMockServer(
		readCluster: () => MockClusterState,
		opts: { telemetryOverride?: () => Record<string, unknown> | null } = {},
	) {
		const seenKeyIds: string[] = [];
		const { baseUrl } = await startMockServer((req, res) => {
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.4.1" }));
				return;
			}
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
			const extra = opts.telemetryOverride?.() ?? {};
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					edge: {
						primaryFp: sha256Fp(cluster.edge.primary),
						nextFp: cluster.edge.next ? sha256Fp(cluster.edge.next) : null,
						sendKey: cluster.edge.sendKey,
						proto: "1",
					},
					conv: {
						primaryFp: sha256Fp(cluster.conv.primary),
						nextFp: cluster.conv.next ? sha256Fp(cluster.conv.next) : null,
						sendKey: cluster.conv.sendKey,
						proto: "1",
					},
					...extra,
				}),
			);
		});
		return { baseUrl, seenKeyIds };
	}

	it("enforces DWELL_SEC >= 360 unless --unsafe-test-dwell is explicitly provided", () => {
		const res = spawnSync(rotateScript, ["--no-op", "--edge-url", "http://127.0.0.1:1", "--dwell-sec", "10"], {
			env: {
				...cleanProcessEnv,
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
				"--local-only",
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
				"--telemetry-check-cmd",
				'printf \'{"primaryKeyRequests":0,"bidirectionalNextOk":true}\\n\'',
			],
			{
				env: {
					...cleanProcessEnv,
					CI: "1",
					PIKA_CLOUD_CONV_SECRET_OLD: oldSecret,
					PIKA_CLOUD_CONV_SECRET_NEW: newSecret,
					PIKA_ROTATE_POLL_INTERVAL_SEC: "0",
				},
			},
		);

		expect(res.status, res.stdout + res.stderr).toBe(0);
		expect(res.stdout).toContain("update GitHub Actions secret PIKA_CLOUD_CONV_SECRET");
		const finalState = harness.readCluster();
		expect(finalState.edge).toEqual({ primary: newSecret, next: null, sendKey: "primary" });
		expect(finalState.conv).toEqual({ primary: newSecret, next: null, sendKey: "primary" });

		// Verify strict mock wrangler itself rejects --force on `secret delete` (Opus P1-4).
		const rejectForce = spawnSync(harness.mockWrangler, ["secret", "delete", "PIKA_CLOUD_CONV_SECRET_NEXT", "--force"], {
			cwd: harness.edgeDir,
			encoding: "utf8",
		});
		expect(rejectForce.status).not.toBe(0);
		expect(rejectForce.stderr).toContain("--force");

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
					"--local-only",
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
					"--telemetry-check-cmd",
					'printf \'{"primaryKeyRequests":0,"bidirectionalNextOk":true}\\n\'',
					...extraArgs,
				],
				{
					env: {
						...cleanProcessEnv,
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
			env: { ...cleanProcessEnv, CI: "1" },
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
		const lockKey = "_pika-ops/cloud-conv/cloud-conv-ops-lock.json";
		const ckptKey = "_pika-ops/cloud-conv/rotation-checkpoint.json";

		// Single mock HTTP server serving auth-status, Cloudflare Worker probe, AND R2 REST API!
		const { baseUrl } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, r2Store)) return;
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.4.1" }));
				return;
			}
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
					"--telemetry-check-cmd",
					'printf \'{"primaryKeyRequests":0,"bidirectionalNextOk":true}\\n\'',
					...extraArgs,
				],
				{
					env: {
						...cleanProcessEnv,
						CI: "1",
						CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
						CLOUDFLARE_API_TOKEN: "cf-test-token",
						CLOUDFLARE_API_BASE_URL: baseUrl,
						...mockR2S3Env(baseUrl),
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
					...cleanProcessEnv,
					CI: "1",
					PATH: `${ciFixtureBlocked.binDir}:${process.env.PATH ?? ""}`,
					WRANGLER_BIN: ciFixtureBlocked.mockWranglerBin,
					PIKA_CLOUD_CONV_STATE_DIR: ciFixtureBlocked.stateDir,
					CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
					CLOUDFLARE_API_TOKEN: "cf-test-token",
					CLOUDFLARE_API_BASE_URL: baseUrl,
					...mockR2S3Env(baseUrl),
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

		// Remote R2 lock & checkpoint are cleanly released as conditional PUT tombstones after Phase 3c!
		const releasedLock = JSON.parse(r2Store.get(lockKey)!) as { state: string; leaseId: string; releasedAt: number };
		const releasedCkpt = JSON.parse(r2Store.get(ckptKey)!) as { state: string; leaseId: string; releasedAt: number };
		expect(releasedLock.state).toBe("released");
		expect(typeof releasedLock.leaseId).toBe("string");
		expect(typeof releasedLock.releasedAt).toBe("number");
		expect(releasedCkpt.state).toBe("released");
		expect(releasedCkpt.leaseId).toBe(releasedLock.leaseId);
		expect(typeof releasedCkpt.releasedAt).toBe("number");

		// 4. Fresh CI runner C sees released rotation tombstone and can now deploy cleanly!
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
					...cleanProcessEnv,
					CI: "1",
					PATH: `${ciFixtureUnblocked.binDir}:${process.env.PATH ?? ""}`,
					WRANGLER_BIN: ciFixtureUnblocked.mockWranglerBin,
					PIKA_CLOUD_CONV_STATE_DIR: ciFixtureUnblocked.stateDir,
					CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
					CLOUDFLARE_API_TOKEN: "cf-test-token",
					CLOUDFLARE_API_BASE_URL: baseUrl,
					...mockR2S3Env(baseUrl),
				},
			},
		);
		expect(ciUnblockedRes.status, ciUnblockedRes.stdout + ciUnblockedRes.stderr).toBe(0);
		expect(readWranglerCalls(ciFixtureUnblocked.wranglerLog).map((c) => c.worker)).toEqual(["pika-conv", "pika-edge"]);
	}, 90_000);

	it("Opus P2-13 + Astra P1-12: defaults STATE_BUCKET from Terraform r2_bucket_name, enforces conditional R2 If-None-Match/If-Match 412 & leaseId fencing, and enforces Phase 2 telemetry gate", async () => {
		const oldSecret = "p213-old-primary-secret-111111";
		const newSecret = "p213-new-target-secret-222222";
		const harness = createRotationHarness(oldSecret);
		const r2Store = new Map<string, string>();
		const r2Requests: MockR2RequestRecord[] = [];
		const lockKey = "_pika-ops/cloud-conv/cloud-conv-ops-lock.json";
		const ckptKey = "_pika-ops/cloud-conv/rotation-checkpoint.json";

		// Mock Terraform returning r2_bucket_name="pika-objects" so rotate script defaults STATE_BUCKET automatically!
		const mockTfDir = makeTempDir("pika-rotate-tf-");
		const mockTfBin = path.join(mockTfDir, "mock-tf");
		writeFileSync(
			mockTfBin,
			`#!/usr/bin/env bash
if [[ "$*" == *"output -raw r2_bucket_name"* ]]; then
  printf 'pika-objects'
  exit 0
fi
exit 1
`,
			"utf8",
		);
		chmodSync(mockTfBin, 0o755);

		let injectLockAcquire412 = false;
		let primaryKeyTelemetryCount = 0;

		const { baseUrl } = await startMockServer((req, res, body) => {
			if (
				handleMockR2Request(req, res, body, r2Store, {
					requests: r2Requests,
					failMode: (method, key) => {
						if (injectLockAcquire412 && method === "PUT" && key === lockKey) {
							return { status: 412, body: { success: false, errors: [{ code: 10040, message: "Precondition Failed" }] } };
						}
						return null;
					},
				})
			) {
				return;
			}
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.4.1" }));
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				const cluster = harness.readCluster();
				const keyId = String(req.headers["x-pika-cloud-conv-key-id"] ?? "");
				const ts = String(req.headers["x-pika-cloud-conv-timestamp"] ?? "");
				const token = String(req.headers["x-pika-cloud-conv-token"] ?? "");
				const edgeKey = keyId === "primary" ? cluster.edge.primary : keyId === "next" ? cluster.edge.next : null;
				if (!edgeKey || computeAuthStatusHmac(edgeKey, keyId, ts) !== token) {
					res.writeHead(401).end();
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: {
							primaryFp: sha256Fp(cluster.edge.primary),
							nextFp: cluster.edge.next ? sha256Fp(cluster.edge.next) : null,
							sendKey: cluster.edge.sendKey,
							proto: "1",
						},
						conv: {
							primaryFp: sha256Fp(cluster.conv.primary),
							nextFp: cluster.conv.next ? sha256Fp(cluster.conv.next) : null,
							sendKey: cluster.conv.sendKey,
							proto: "1",
						},
						telemetry: { primaryKeyRequests: primaryKeyTelemetryCount },
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});

		const runDefaultBucketRotate = (extraArgs: string[] = []) =>
			spawnAsync(
				rotateScript,
				[
					"--no-op",
					"--edge-url",
					baseUrl,
					"--tf-bin",
					mockTfBin,
					"--tf-dir",
					mockTfDir,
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
						...cleanProcessEnv,
						CI: "1",
						CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
						CLOUDFLARE_API_TOKEN: "cf-test-token",
						CLOUDFLARE_API_BASE_URL: baseUrl,
						...mockR2S3Env(baseUrl),
						PIKA_CLOUD_DEPLOY_STATE_BUCKET: "",
						PIKA_CLOUD_CONV_SECRET_OLD: oldSecret,
						PIKA_CLOUD_CONV_SECRET_NEW: newSecret,
						PIKA_ROTATE_POLL_ATTEMPTS: "2",
						PIKA_ROTATE_POLL_INTERVAL_SEC: "0",
					},
				},
			);

		// 1. Concurrent lock acquire contention (If-None-Match: * -> HTTP 412) fails closed with ZERO secret mutations!
		injectLockAcquire412 = true;
		const contended = await runDefaultBucketRotate();
		expect(contended.status).not.toBe(0);
		expect(contended.stdout).toContain("defaulted shared R2 state bucket from Terraform output r2_bucket_name='pika-objects'");
		expect(contended.stderr).toContain("412 Precondition Failed");
		expect(harness.readCluster().calls).toEqual([]);
		injectLockAcquire412 = false;

		// 2. Phase 2 telemetry gate: non-zero primaryKeyRequests blocks advancing to Phase 3a!
		primaryKeyTelemetryCount = 3;
		const blockedTelemetry = await runDefaultBucketRotate();
		expect(blockedTelemetry.status).not.toBe(0);
		expect(blockedTelemetry.stderr).toContain("non-zero primaryKeyRequests");
		// Phase 3a PRIMARY put MUST NOT have executed!
		expect(harness.readCluster().calls.some((c) => c.secretName === "PIKA_CLOUD_CONV_SECRET")).toBe(false);

		// 3. Clear telemetry primary count, but fail explicit --telemetry-check-cmd -> still blocks Phase 3a!
		primaryKeyTelemetryCount = 0;
		const blockedCmd = await runDefaultBucketRotate(["--resume", "--telemetry-check-cmd", "exit 1"]);
		expect(blockedCmd.status).not.toBe(0);
		expect(blockedCmd.stderr).toContain("telemetry gate command failed");
		expect(harness.readCluster().calls.some((c) => c.secretName === "PIKA_CLOUD_CONV_SECRET")).toBe(false);

		// 4. Resume with passing --telemetry-check-cmd outputting verified JSON -> completes full rotation cleanly using PUT If-Match tombstones (ZERO DELETE)!
		r2Requests.length = 0;
		const finished = await runDefaultBucketRotate([
			"--resume",
			"--telemetry-check-cmd",
			'printf \'{"primaryKeyRequests":0,"bidirectionalNextOk":true}\\n\'',
		]);
		expect(finished.status, finished.stdout + finished.stderr).toBe(0);
		expect(finished.stdout).toContain("telemetry gate passed");
		expect(finished.stdout).toContain("update GitHub Actions secret PIKA_CLOUD_CONV_SECRET");
		const releasedLock = JSON.parse(r2Store.get(lockKey)!) as { state: string; leaseId: string; releasedAt: number };
		const releasedCkpt = JSON.parse(r2Store.get(ckptKey)!) as { state: string; leaseId: string; releasedAt: number };
		expect(releasedLock.state).toBe("released");
		expect(typeof releasedLock.releasedAt).toBe("number");
		expect(releasedCkpt.state).toBe("released");
		expect(typeof releasedCkpt.releasedAt).toBe("number");

		// Verify ALL lock/checkpoint updates & tombstone releases sent conditional PUT If-Match headers and ZERO DELETE!
		const lockPuts = r2Requests.filter((r) => r.method === "PUT" && r.key === lockKey);
		const ckptPuts = r2Requests.filter((r) => r.method === "PUT" && r.key === ckptKey);
		expect(lockPuts.length).toBeGreaterThan(0);
		expect(lockPuts.every((r) => Boolean(r.ifMatch))).toBe(true);
		expect(ckptPuts.length).toBeGreaterThan(0);
		expect(ckptPuts.every((r) => Boolean(r.ifMatch))).toBe(true);
		expect(r2Requests.filter((r) => r.method === "DELETE")).toEqual([]);
	}, 90_000);

	it("Astra P1-12: released -> active rotation lock re-acquisition uses PUT If-Match (rejects 412 race), ignores released deploy-lock tombstone, blocks active deploy-lock, and detects mid-rotation leaseId hijack", async () => {
		const oldSecret = "hijack-old-primary-secret-11111";
		const newSecret = "hijack-new-target-secret-22222";
		const harness = createRotationHarness(oldSecret);
		const r2Store = new Map<string, string>();
		const r2Requests: MockR2RequestRecord[] = [];
		const lockKey = "_pika-ops/cloud-conv/cloud-conv-ops-lock.json";
		const ckptKey = "_pika-ops/cloud-conv/rotation-checkpoint.json";
		const deployLockKey = "_pika-ops/cloud-conv/deploy-lock.json";
		let injectLockRace412 = false;
		let hijackAfterFirstPut = false;
		let hijacked = false;

		const { baseUrl } = await startMockServer((req, res, body) => {
			if (
				handleMockR2Request(req, res, body, r2Store, {
					requests: r2Requests,
					failMode: (method, key) => {
						if (injectLockRace412 && method === "PUT" && key === lockKey) {
							return {
								status: 412,
								body: { success: false, errors: [{ code: 10040, message: "Precondition Failed (race on released tombstone)" }] },
							};
						}
						return null;
					},
				})
			) {
				// Simulate another machine hijacking cloud-conv-ops-lock.json right after the initial checkpoint is created!
				if (
					hijackAfterFirstPut &&
					!hijacked &&
					req.method === "PUT" &&
					req.url?.endsWith("/_pika-ops/cloud-conv/rotation-checkpoint.json")
				) {
					hijacked = true;
					setMockR2Object(
						r2Store,
						lockKey,
						JSON.stringify({
							version: 1,
							state: "active",
							op: "rotate",
							host: "rogue-host",
							pid: 12345,
							leaseId: "hijacked-lease-9999",
							phase: "phase1",
							newFp: sha256Fp(newSecret),
							updatedAt: new Date().toISOString(),
						}),
					);
				}
				return;
			}
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.4.1" }));
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				const cluster = harness.readCluster();
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: {
							primaryFp: sha256Fp(cluster.edge.primary),
							nextFp: cluster.edge.next ? sha256Fp(cluster.edge.next) : null,
							sendKey: cluster.edge.sendKey,
							proto: "1",
						},
						conv: {
							primaryFp: sha256Fp(cluster.conv.primary),
							nextFp: cluster.conv.next ? sha256Fp(cluster.conv.next) : null,
							sendKey: cluster.conv.sendKey,
							proto: "1",
						},
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});

		const runRotate = (stateDirPath = harness.stateDir) =>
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
				],
				{
					env: {
						...cleanProcessEnv,
						CI: "1",
						CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
						CLOUDFLARE_API_TOKEN: "cf-test-token",
						CLOUDFLARE_API_BASE_URL: baseUrl,
						...mockR2S3Env(baseUrl),
						PIKA_CLOUD_CONV_SECRET_OLD: oldSecret,
						PIKA_CLOUD_CONV_SECRET_NEW: newSecret,
						PIKA_ROTATE_POLL_ATTEMPTS: "2",
						PIKA_ROTATE_POLL_INTERVAL_SEC: "0",
					},
				},
			);

		// 1. Active legacy deploy-lock.json in R2 MUST block starting secret rotation!
		setMockR2Object(r2Store, deployLockKey, JSON.stringify({ version: 1, state: "active", leaseId: "active-deploy-lease" }));
		const blockedByDeploy = await runRotate();
		expect(blockedByDeploy.status).not.toBe(0);
		expect(blockedByDeploy.stderr).toContain("active legacy remote deploy lock");
		expect(harness.readCluster().calls).toEqual([]);

		// 2. Released deploy-lock tombstone + released rotation lock/checkpoint tombstones:
		//    - Concurrent 412 race on released -> active re-acquisition MUST fail closed!
		setMockR2Object(
			r2Store,
			deployLockKey,
			JSON.stringify({ version: 1, state: "released", leaseId: "prev-deploy", releasedAt: Date.now() }),
		);
		const releasedLockEtag = setMockR2Object(
			r2Store,
			lockKey,
			JSON.stringify({ version: 1, state: "released", leaseId: "prev-rot", releasedAt: Date.now() }),
		);
		const releasedCkptEtag = setMockR2Object(
			r2Store,
			ckptKey,
			JSON.stringify({ version: 1, state: "released", leaseId: "prev-rot", releasedAt: Date.now() }),
		);
		injectLockRace412 = true;
		r2Requests.length = 0;
		const racedReacquire = await runRotate(makeTempDir("pika-rot-race-"));
		expect(racedReacquire.status).not.toBe(0);
		expect(racedReacquire.stderr).toContain("412 Precondition Failed");
		expect(r2Requests.some((r) => r.method === "PUT" && r.key === lockKey && r.ifMatch === releasedLockEtag)).toBe(true);
		expect(harness.readCluster().calls).toEqual([]);
		injectLockRace412 = false;

		// 3. Re-acquire released -> active via PUT If-Match on BOTH lock & checkpoint, then external leaseId hijack MUST fail closed!
		hijackAfterFirstPut = true;
		r2Requests.length = 0;
		const hijackedRes = await runRotate(makeTempDir("pika-rot-hijack-"));
		expect(hijackedRes.status).not.toBe(0);
		expect(hijackedRes.stderr).toContain("leaseId mismatch");
		expect(r2Requests.some((r) => r.method === "PUT" && r.key === lockKey && r.ifMatch === releasedLockEtag)).toBe(true);
		expect(r2Requests.some((r) => r.method === "PUT" && r.key === ckptKey && r.ifMatch === releasedCkptEtag)).toBe(true);
		expect(r2Requests.filter((r) => r.method === "DELETE")).toEqual([]);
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

		// deploy-cloudflare.yml checks (Opus P1-5: 5 switches + safe disable guard + sync_cloud_conv_secret + shared R2 state)
		expect(deployYml).toContain('WRANGLER_VERSION: "4.176.2"');
		expect(deployYml).toContain("TF_VAR_enable_cloud_conv:");
		expect(deployYml).toContain("TF_VAR_pika_cloud_conv_enabled: ${{ vars.PIKA_CLOUD_CONV_ENABLED == 'true' }}");
		expect(deployYml).toContain("TF_VAR_pika_cloud_conv_accept_new: ${{ vars.PIKA_CLOUD_CONV_ACCEPT_NEW == 'true' }}");
		expect(deployYml).toContain("TF_VAR_pika_cloud_conv_pause_exec: ${{ vars.PIKA_CLOUD_CONV_PAUSE_EXEC == 'true' }}");
		expect(deployYml).toContain("TF_VAR_pika_cloud_conv_drain_mode: ${{ vars.PIKA_CLOUD_CONV_DRAIN_MODE == 'true' }}");
		expect(deployYml).toContain("TF_VAR_pika_cloud_conv_insecure: ${{ vars.PIKA_CLOUD_CONV_INSECURE == 'true' }}");
		expect(deployYml).toContain("confirm_disable_cloud_conv:");
		expect(deployYml).toContain("Refusing to disable already-enabled live Cloud Conversations flag(s)");
		expect(deployYml).toContain("sync_cloud_conv_secret:");
		expect(deployYml).toContain("--sync-cloud-conv-secret");
		expect(deployYml).toContain("PIKA_CLOUD_DEPLOY_STATE_BUCKET");
		expect(deployYml).toContain("output -raw r2_bucket_name");
		expect(deployYml).toContain("PIKA_CLOUD_CONV_ACCEPT_NEW: ${{ vars.PIKA_CLOUD_CONV_ACCEPT_NEW == 'true' }}");
		expect(deployYml).toContain("PIKA_CLOUD_CONV_DRAIN_MODE: ${{ vars.PIKA_CLOUD_CONV_DRAIN_MODE == 'true' }}");
		expect(deployYml).toContain("PIKA_CLOUD_CONV_PAUSE_EXEC: ${{ vars.PIKA_CLOUD_CONV_PAUSE_EXEC == 'true' }}");
		expect(deployYml).toContain("pnpm --dir workers/pika-conv install --ignore-workspace --frozen-lockfile");
		expect(deployYml).toContain("- workers/pika-conv/**");
		expect(deployYml).toContain("- scripts/rotate-cloud-conv-secret.sh");
		expect(deployYml).toContain("- scripts/lib/r2-s3-cas.mjs");
		expect(deployYml).toContain("PIKA_CLOUD_DEPLOY_R2_S3_ENDPOINT:");
		expect(deployYml).toContain("PIKA_CLOUD_DEPLOY_R2_ACCESS_KEY_ID:");
		expect(deployYml).toContain("PIKA_CLOUD_DEPLOY_R2_SECRET_ACCESS_KEY:");
		expect(deployYml).toContain("--expected-health-version");

		// Ensure all 3 Terraform steps wire all 5 TF_VAR_pika_cloud_conv_* variables.
		expect(deployYml.match(/TF_VAR_pika_cloud_conv_enabled:/g)?.length).toBe(3);
		expect(deployYml.match(/TF_VAR_pika_cloud_conv_accept_new:/g)?.length).toBe(3);
		expect(deployYml.match(/TF_VAR_pika_cloud_conv_pause_exec:/g)?.length).toBe(3);
		expect(deployYml.match(/TF_VAR_pika_cloud_conv_drain_mode:/g)?.length).toBe(3);
		expect(deployYml.match(/TF_VAR_pika_cloud_conv_insecure:/g)?.length).toBe(3);

		// deploy/terraform/README.md checks (P0-01, P0-02, P0-03, P1-10, P1-13, R3 ops lock/recovery/telemetry runbooks)
		expect(tfReadme).toContain("edge.stage1Capable === true");
		expect(tfReadme).toContain("PIKA_CLOUD_DEPLOY_STATE_BUCKET");
		expect(tfReadme).toContain("POST /api/v1/cloud/freeze");
		expect(tfReadme).toContain("order=id&includeSealed=true");
		expect(tfReadme).toContain("--check-decommission");
		expect(tfReadme).toContain("/__internal/cloud-conv/tenants");
		expect(tfReadme).toContain("cloud-conv-ops-lock.json");
		expect(tfReadme).toContain("--force-release-ops-lock");
		expect(tfReadme).toContain("--stage1-manifest");
		expect(tfReadme).toContain("--skip-telemetry-gate");
		expect(tfReadme).toContain("deploy-lock.json");
		expect(tfReadme).toContain("--preflight-r2-cas");
		expect(tfReadme).toContain("scripts/lib/r2-s3-cas.mjs");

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

describe("RFC-010 R3 infra review regression suite (Items 1-8)", { timeout: 120_000 }, () => {
	const edgeTpl = readFileSync(path.join(tfDir, "templates", "wrangler.toml.tftpl"), "utf8");
	const convTpl = readFileSync(path.join(tfDir, "templates", "conv-wrangler.toml.tftpl"), "utf8");
	const opsLockKey = "_pika-ops/cloud-conv/cloud-conv-ops-lock.json";
	const ckptKey = "_pika-ops/cloud-conv/rotation-checkpoint.json";

	function makeOutputs(overrides: Record<string, string | number | boolean | null> = {}): Record<string, string | null> {
		const enableCloud = Boolean(overrides.enable_cloud_conv ?? true);
		const out: Record<string, string | null> = {
			wrangler_toml: renderTerraformTemplate(
				edgeTpl,
				defaultEdgeTemplateVars({
					enable_cloud_conv: enableCloud,
					cloud_queue_name: enableCloud ? "pika-cloud-jobs" : null,
					cloud_dlq_name: enableCloud ? "pika-cloud-jobs-dlq" : null,
					...overrides,
				}),
			),
			conv_wrangler_toml: enableCloud ? renderTerraformTemplate(convTpl, defaultConvTemplateVars()) : "",
			tail_wrangler_toml: "",
			enable_tail_worker: "false",
			enable_cloud_conv: enableCloud ? "true" : "false",
			worker_name: "pika",
			conv_worker_name: "pika-conv",
			cloud_queue_name: enableCloud ? "pika-cloud-jobs" : null,
			cloud_dlq_name: enableCloud ? "pika-cloud-jobs-dlq" : null,
			r2_bucket_name: "pika-objects",
			custom_domain_hostname: null,
			workers_dev: "true",
		};
		return out;
	}

	function runDeployR3(fixture: DeployFixture, extraArgs: string[], extraEnv: Record<string, string> = {}) {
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
					PIKA_CLOUD_CONV_STATE_DIR: fixture.stateDir,
					CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
					CLOUDFLARE_API_TOKEN: "cf-test-token",
					...mockR2S3Env(extraEnv.CLOUDFLARE_API_BASE_URL ?? "http://127.0.0.1:1"),
					PIKA_VERIFY_ATTEMPTS: "2",
					PIKA_VERIFY_INTERVAL_SEC: "0",
					...extraEnv,
				},
			},
		);
	}

	function createR3RotationHarness(initialSecret: string, opts: { deleteErrorOnMissing?: "10056" | "10000" | null } = {}) {
		const root = makeTempDir("pika-r3-rotate-");
		const edgeDir = path.join(root, "pika-edge");
		const convDir = path.join(root, "pika-conv");
		const stateDir = path.join(root, "state");
		mkdirSync(edgeDir, { recursive: true });
		mkdirSync(convDir, { recursive: true });
		mkdirSync(stateDir, { recursive: true });

		const clusterFile = path.join(root, "cluster.json");
		const initial = {
			edge: { primary: initialSecret, next: null as string | null, sendKey: "primary" as "primary" | "next" },
			conv: { primary: initialSecret, next: null as string | null, sendKey: "primary" as "primary" | "next" },
			failOn: null as { worker: string; action: string; secretName: string } | null,
			calls: [] as Array<{ worker: string; action: string; secretName: string }>,
		};
		writeFileSync(clusterFile, JSON.stringify(initial), "utf8");

		const mockWrangler = path.join(root, "mock-wrangler");
		writeFileSync(
			mockWrangler,
			`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const clusterPath = ${JSON.stringify(clusterFile)};
const delErrMode = ${JSON.stringify(opts.deleteErrorOnMissing ?? null)};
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
if (action === "delete" && secretName === "PIKA_CLOUD_CONV_SECRET_NEXT" && cluster[worker].next === null && delErrMode) {
  cluster.calls.push({ worker, action, secretName });
  fs.writeFileSync(clusterPath, JSON.stringify(cluster, null, 2));
  if (delErrMode === "10056") {
    process.stderr.write("✘ [ERROR] A request to the Cloudflare API failed.\\n\\n  Binding not found [code: 10056]\\n");
  } else {
    process.stderr.write("✘ [ERROR] Authentication error [code: 10000]\\n");
  }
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

		const readCluster = () => JSON.parse(readFileSync(clusterFile, "utf8")) as typeof initial;
		const writeCluster = (st: typeof initial) => writeFileSync(clusterFile, JSON.stringify(st, null, 2), "utf8");
		return { root, edgeDir, convDir, stateDir, mockWrangler, readCluster, writeCluster };
	}

	it("Item 1 (Opus P0-1 + live S3 CAS): uses AWS SigV4 R2 S3-compatible endpoint with canonical quoted ETag headers & atomic 412 CAS in both deploy and rotate", async () => {
		const r2Store = new Map<string, string>();
		const r2Requests: MockR2RequestRecord[] = [];
		const oldSecret = "etag-old-secret-00000001";
		const newSecret = "etag-new-secret-00000002";
		const rotHarness = createR3RotationHarness(oldSecret);

		const { baseUrl } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, r2Store, { requests: r2Requests })) return;
			if (req.url === "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/pika") {
				res.writeHead(200).end("// ok\n");
				return;
			}
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.4.1" }));
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				const cl = rotHarness.readCluster();
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: {
							primaryFp: sha256Fp(cl.edge.primary),
							nextFp: cl.edge.next ? sha256Fp(cl.edge.next) : null,
							sendKey: cl.edge.sendKey,
							proto: "1",
						},
						conv: {
							primaryFp: sha256Fp(cl.conv.primary),
							nextFp: cl.conv.next ? sha256Fp(cl.conv.next) : null,
							sendKey: cl.conv.sendKey,
							proto: "1",
						},
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});

		// Verify mock R2 S3 server rejects unsigned requests (403 SignatureDoesNotMatch) and enforces S3 PutObject quoted ETag + 412 CAS!
		const probeUrl = `${baseUrl}/pika-objects/_probe.json`;
		const unsignedPut = await fetch(probeUrl, { method: "PUT", body: '{"probe":0}' });
		expect(unsignedPut.status).toBe(403);
		expect(await unsignedPut.text()).toContain("SignatureDoesNotMatch");

		const probeBody = '{"probe":1}';
		const probePut = await fetch(probeUrl, {
			method: "PUT",
			headers: signTestAwsV4S3Request({
				method: "PUT",
				url: probeUrl,
				body: probeBody,
				extraHeaders: { "content-type": "application/json", "if-none-match": "*" },
			}),
			body: probeBody,
		});
		expect(probePut.status).toBe(200);
		const putEtag = probePut.headers.get("etag");
		expect(putEtag).toMatch(/^"[0-9a-f]+"$/);
		const probeGet = await fetch(probeUrl, {
			method: "GET",
			headers: signTestAwsV4S3Request({ method: "GET", url: probeUrl }),
		});
		expect(probeGet.status).toBe(200);
		expect(probeGet.headers.get("etag")).toBe(putEtag);
		r2Store.delete("_probe.json");
		r2Requests.length = 0;

		// 1. Deploy completes and releases ops lock with zero ETag drift!
		const fixture = createDeployFixture(makeOutputs({ enable_cloud_conv: true }));
		const depRes = await runDeployR3(fixture, ["--skip-verify"], { CLOUDFLARE_API_BASE_URL: baseUrl });
		expect(depRes.status, depRes.stdout + depRes.stderr).toBe(0);
		expect(depRes.stderr).not.toContain("ETag drift");
		expect((JSON.parse(r2Store.get(opsLockKey)!) as { state: string }).state).toBe("released");

		// 2. Rotation completes all 3 phases across multiple mark_step_done CAS updates with zero ETag drift!
		const rotRes = await spawnAsync(
			rotateScript,
			[
				"--no-op",
				"--edge-url",
				baseUrl,
				"--edge-dir",
				rotHarness.edgeDir,
				"--conv-dir",
				rotHarness.convDir,
				"--wrangler-bin",
				rotHarness.mockWrangler,
				"--state-dir",
				rotHarness.stateDir,
				"--state-bucket",
				"pika-objects",
				"--dwell-sec",
				"0",
				"--unsafe-test-dwell",
				"--telemetry-check-cmd",
				'printf \'{"primaryKeyRequests":0,"bidirectionalNextOk":true}\\n\'',
			],
			{
				env: {
					...cleanProcessEnv,
					CI: "1",
					CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
					CLOUDFLARE_API_TOKEN: "cf-test-token",
					CLOUDFLARE_API_BASE_URL: baseUrl,
					...mockR2S3Env(baseUrl),
					PIKA_CLOUD_CONV_SECRET_OLD: oldSecret,
					PIKA_CLOUD_CONV_SECRET_NEW: newSecret,
					PIKA_ROTATE_POLL_INTERVAL_SEC: "0",
				},
			},
		);
		expect(rotRes.status, rotRes.stdout + rotRes.stderr).toBe(0);
		expect(rotRes.stderr).not.toContain("ETag drift");
		expect((JSON.parse(r2Store.get(opsLockKey)!) as { state: string }).state).toBe("released");

		// Every If-Match header sent across both scripts MUST be canonical double-quoted!
		const ifMatches = r2Requests.map((r) => r.ifMatch).filter((v): v is string => Boolean(v));
		expect(ifMatches.length).toBeGreaterThan(5);
		for (const h of ifMatches) {
			expect(h).toMatch(/^"[0-9a-f]+"$/);
		}
	});

	it("Item 2 (Astra P1-06 & Opus P2-12): fails closed when remote R2 state bucket is missing or Terraform lookup fails, allowing local-only strictly via --local-only (forbidden in GITHUB_ACTIONS)", async () => {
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
			res.writeHead(404).end();
		});

		// 1. deploy-edge.sh with missing Terraform r2_bucket_name & no PIKA_CLOUD_DEPLOY_STATE_BUCKET -> FAILS CLOSED!
		const missingBucketFixture = createDeployFixture({ ...makeOutputs({ enable_cloud_conv: true }), r2_bucket_name: null });
		const depFail = await runDeployR3(missingBucketFixture, ["--skip-verify"], {
			CLOUDFLARE_API_BASE_URL: baseUrl,
			PIKA_CLOUD_DEPLOY_STATE_BUCKET: "",
		});
		expect(depFail.status).not.toBe(0);
		expect(depFail.stderr).toContain("without shared remote R2 state bucket");
		expect(readWranglerCalls(missingBucketFixture.wranglerLog)).toEqual([]);

		// 2. deploy-edge.sh with --local-only refused under GITHUB_ACTIONS=true!
		const depCiLocal = await runDeployR3(missingBucketFixture, ["--local-only", "--skip-verify"], {
			CLOUDFLARE_API_BASE_URL: baseUrl,
			GITHUB_ACTIONS: "true",
		});
		expect(depCiLocal.status).not.toBe(0);
		expect(depCiLocal.stderr).toContain("--local-only is forbidden in GitHub Actions CI");
		expect(readWranglerCalls(missingBucketFixture.wranglerLog)).toEqual([]);

		// 3. deploy-edge.sh with explicit --local-only succeeds offline with loud warning!
		const depLocal = await runDeployR3(missingBucketFixture, ["--local-only", "--skip-verify"], {
			CLOUDFLARE_API_BASE_URL: baseUrl,
		});
		expect(depLocal.status, depLocal.stdout + depLocal.stderr).toBe(0);
		expect(depLocal.stderr).toContain("WARNING: --local-only enabled");

		// 4. rotate-cloud-conv-secret.sh when Terraform r2_bucket_name lookup fails & --state-bucket unset -> FAILS CLOSED!
		const rotHarness = createR3RotationHarness("old-secret-missing-bucket-1");
		const failingTfDir = makeTempDir("pika-fail-tf-");
		const failingTfBin = path.join(failingTfDir, "mock-tf-fail");
		writeFileSync(failingTfBin, "#!/usr/bin/env bash\necho 'tf backend unreachable' >&2\nexit 1\n", "utf8");
		chmodSync(failingTfBin, 0o755);

		const rotFail = await spawnAsync(
			rotateScript,
			[
				"--no-op",
				"--edge-url",
				baseUrl,
				"--tf-bin",
				failingTfBin,
				"--tf-dir",
				failingTfDir,
				"--edge-dir",
				rotHarness.edgeDir,
				"--conv-dir",
				rotHarness.convDir,
				"--wrangler-bin",
				rotHarness.mockWrangler,
				"--state-dir",
				rotHarness.stateDir,
				"--dwell-sec",
				"0",
				"--unsafe-test-dwell",
			],
			{
				env: {
					...cleanProcessEnv,
					CI: "1",
					PIKA_CLOUD_DEPLOY_STATE_BUCKET: "",
					PIKA_CLOUD_CONV_SECRET_OLD: "old-secret-missing-bucket-1",
					PIKA_CLOUD_CONV_SECRET_NEW: "new-secret-missing-bucket-2",
				},
			},
		);
		expect(rotFail.status).not.toBe(0);
		expect(rotFail.stderr).toContain("refusing secret rotation without shared remote R2 state bucket");
		expect(rotFail.stderr).toContain("tf backend unreachable");
		expect(rotHarness.readCluster().calls).toEqual([]);

		// 5. rotate-cloud-conv-secret.sh --local-only refused under GITHUB_ACTIONS=true!
		const rotCiLocal = await spawnAsync(
			rotateScript,
			["--no-op", "--local-only", "--edge-url", baseUrl, "--dwell-sec", "0", "--unsafe-test-dwell"],
			{
				env: {
					...cleanProcessEnv,
					CI: "1",
					GITHUB_ACTIONS: "true",
					PIKA_CLOUD_CONV_SECRET_OLD: "old-secret-missing-bucket-1",
					PIKA_CLOUD_CONV_SECRET_NEW: "new-secret-missing-bucket-2",
				},
			},
		);
		expect(rotCiLocal.status).not.toBe(0);
		expect(rotCiLocal.stderr).toContain("--local-only is forbidden in GitHub Actions CI");
	});

	it("Item 3 (Astra P1-07 & Opus P2-12): concurrent deploy and rotate race on shared cloud-conv-ops-lock.json and strictly ONE enters mutation phase; --sync-only --sync-cloud-conv-secret is lock-gated", async () => {
		const oldSecret = "race-old-secret-11111111";
		const newSecret = "race-new-secret-22222222";

		for (const scenario of ["create", "released"] as const) {
			const r2Store = new Map<string, string>();
			if (scenario === "released") {
				setMockR2Object(
					r2Store,
					opsLockKey,
					JSON.stringify({ version: 1, state: "released", op: "deploy", leaseId: "prior-lease", releasedAt: Date.now() }),
				);
			}
			const rotHarness = createR3RotationHarness(oldSecret);
			const fixture = createDeployFixture(makeOutputs({ enable_cloud_conv: true }));

			// Synchronization barrier: hold BOTH deploy's and rotate's first PUT on cloud-conv-ops-lock.json
			// until BOTH processes have already read the unlocked state and sent their conditional PUT!
			const pendingLockPuts: Array<() => void> = [];
			let barrierReleased = false;
			let barrierTimer: ReturnType<typeof setTimeout> | null = null;

			const { baseUrl } = await startMockServer((req, res, body) => {
				const url = req.url ?? "";
				const isOpsLockPut = (req.method ?? "").toUpperCase() === "PUT" && url.endsWith(`/${opsLockKey}`);
				if (isOpsLockPut && !barrierReleased) {
					const releaseOne = () => {
						handleMockR2Request(req, res, body, r2Store);
					};
					pendingLockPuts.push(releaseOne);
					if (pendingLockPuts.length === 2) {
						barrierReleased = true;
						if (barrierTimer) clearTimeout(barrierTimer);
						for (const fn of pendingLockPuts.splice(0)) fn();
					} else if (!barrierTimer) {
						barrierTimer = setTimeout(() => {
							barrierReleased = true;
							for (const fn of pendingLockPuts.splice(0)) fn();
						}, 8000);
					}
					return;
				}
				if (handleMockR2Request(req, res, body, r2Store)) return;
				if (url.includes("/workers/scripts/")) {
					res.writeHead(200).end("// ok\n");
					return;
				}
				if (url === "/api/health") {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ ok: true, version: "0.4.1" }));
					return;
				}
				if (url === "/__internal/cloud-conv/auth-status") {
					const cl = rotHarness.readCluster();
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							edge: {
								primaryFp: sha256Fp(cl.edge.primary),
								nextFp: cl.edge.next ? sha256Fp(cl.edge.next) : null,
								sendKey: cl.edge.sendKey,
								proto: "1",
							},
							conv: {
								primaryFp: sha256Fp(cl.conv.primary),
								nextFp: cl.conv.next ? sha256Fp(cl.conv.next) : null,
								sendKey: cl.conv.sendKey,
								proto: "1",
							},
						}),
					);
					return;
				}
				res.writeHead(404).end();
			});

			const [depRes, rotRes] = await Promise.all([
				runDeployR3(fixture, ["--skip-verify"], { CLOUDFLARE_API_BASE_URL: baseUrl }),
				spawnAsync(
					rotateScript,
					[
						"--no-op",
						"--edge-url",
						baseUrl,
						"--edge-dir",
						rotHarness.edgeDir,
						"--conv-dir",
						rotHarness.convDir,
						"--wrangler-bin",
						rotHarness.mockWrangler,
						"--state-dir",
						rotHarness.stateDir,
						"--state-bucket",
						"pika-objects",
						"--dwell-sec",
						"0",
						"--unsafe-test-dwell",
						"--telemetry-check-cmd",
						'printf \'{"primaryKeyRequests":0,"bidirectionalNextOk":true}\\n\'',
					],
					{
						env: {
							...cleanProcessEnv,
							CI: "1",
							CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
							CLOUDFLARE_API_TOKEN: "cf-test-token",
							CLOUDFLARE_API_BASE_URL: baseUrl,
							...mockR2S3Env(baseUrl),
							PIKA_CLOUD_CONV_SECRET_OLD: oldSecret,
							PIKA_CLOUD_CONV_SECRET_NEW: newSecret,
							PIKA_ROTATE_POLL_INTERVAL_SEC: "0",
						},
					},
				),
			]);
			if (barrierTimer) clearTimeout(barrierTimer);

			const depEnteredMutation = readWranglerCalls(fixture.wranglerLog).length > 0;
			const rotEnteredMutation = rotHarness.readCluster().calls.length > 0;

			// Strictly ONE of deploy or rotate may succeed and enter the mutation phase!
			expect(Number(depRes.status === 0) + Number(rotRes.status === 0)).toBe(1);
			expect(Number(depEnteredMutation) + Number(rotEnteredMutation)).toBe(1);
			const loser = depRes.status === 0 ? rotRes : depRes;
			expect(loser.stderr).toMatch(/412 Precondition Failed|active remote/);
		}

		// Also verify --sync-only --sync-cloud-conv-secret is gated behind the shared ops mutex lock!
		const syncR2Store = new Map<string, string>();
		const syncR2Reqs: MockR2RequestRecord[] = [];
		setMockR2Object(
			syncR2Store,
			opsLockKey,
			JSON.stringify({
				version: 1,
				state: "active",
				op: "rotate",
				leaseId: "active-rot-lease",
				host: "rotator",
				newFp: sha256Fp(newSecret),
			}),
		);
		const { baseUrl: syncBaseUrl } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, syncR2Store, { requests: syncR2Reqs })) return;
			res.writeHead(404).end();
		});
		const syncFixture = createDeployFixture(makeOutputs({ enable_cloud_conv: true }));
		const blockedSync = await runDeployR3(syncFixture, ["--sync-only", "--sync-cloud-conv-secret"], {
			CLOUDFLARE_API_BASE_URL: syncBaseUrl,
			PIKA_CLOUD_CONV_SECRET: oldSecret,
		});
		expect(blockedSync.status).not.toBe(0);
		expect(blockedSync.stderr).toContain("active remote cloud-conv secret rotation lock");
		expect(readWranglerCalls(syncFixture.wranglerLog)).toEqual([]);

		// Once released, --sync-only --sync-cloud-conv-secret acquires and releases cloud-conv-ops-lock.json around secret puts!
		setMockR2Object(
			syncR2Store,
			opsLockKey,
			JSON.stringify({ version: 1, state: "released", op: "rotate", leaseId: "active-rot-lease", releasedAt: Date.now() }),
		);
		syncR2Reqs.length = 0;
		const okSync = await runDeployR3(syncFixture, ["--sync-only", "--sync-cloud-conv-secret"], {
			CLOUDFLARE_API_BASE_URL: syncBaseUrl,
			PIKA_CLOUD_CONV_SECRET: oldSecret,
		});
		expect(okSync.status, okSync.stdout + okSync.stderr).toBe(0);
		expect(readWranglerCalls(syncFixture.wranglerLog).length).toBe(4);
		const syncLockPuts = syncR2Reqs.filter((r) => r.method === "PUT" && r.key === opsLockKey);
		expect(syncLockPuts.length).toBe(2);
		expect((JSON.parse(syncR2Store.get(opsLockKey)!) as { state: string }).state).toBe("released");
	});

	it("Item 4 (Opus P1-7): ops lock TTL expiry takeover, --force-release-ops-lock / --force-release-deploy-lock, lock-without-checkpoint crash recovery, and idempotent secret delete (skip null + 10056)", async () => {
		const r2Store = new Map<string, string>();
		const { baseUrl } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, r2Store)) return;
			if (req.url?.includes("/workers/scripts/")) {
				res.writeHead(200).end("// ok\n");
				return;
			}
			res.writeHead(404).end();
		});

		// 1a. Unexpired active deploy lock blocks; expired active deploy lock is taken over via If-Match!
		const futureIso = new Date(Date.now() + 600_000).toISOString();
		setMockR2Object(
			r2Store,
			opsLockKey,
			JSON.stringify({
				version: 1,
				state: "active",
				op: "deploy",
				leaseId: "live-deploy-lease",
				host: "runner-live",
				acquiredAt: new Date().toISOString(),
				expiresAt: futureIso,
				expiresAtMs: Date.now() + 600_000,
			}),
		);
		const f1 = createDeployFixture(makeOutputs({ enable_cloud_conv: true }));
		const rBlocked = await runDeployR3(f1, ["--skip-verify"], { CLOUDFLARE_API_BASE_URL: baseUrl });
		expect(rBlocked.status).not.toBe(0);
		expect(rBlocked.stderr).toContain("live-deploy-lease");
		expect(rBlocked.stderr).toContain("--force-release-ops-lock");

		// 1b. --force-release-ops-lock with wrong leaseId fails closed; with matching leaseId (via alias too) releases!
		const wrongRelease = await spawnAsync(
			deployEdgeScript,
			["--no-op", "--force-release-ops-lock", "wrong-lease-id", "--state-bucket", "pika-objects"],
			{
				env: {
					...cleanProcessEnv,
					CI: "1",
					CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
					CLOUDFLARE_API_TOKEN: "cf-test-token",
					CLOUDFLARE_API_BASE_URL: baseUrl,
					...mockR2S3Env(baseUrl),
				},
			},
		);
		expect(wrongRelease.status).not.toBe(0);
		expect(wrongRelease.stderr).toContain("leaseId mismatch");

		const goodRelease = await spawnAsync(
			deployEdgeScript,
			["--no-op", "--force-release-deploy-lock", "live-deploy-lease", "--state-bucket", "pika-objects"],
			{
				env: {
					...cleanProcessEnv,
					CI: "1",
					CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
					CLOUDFLARE_API_TOKEN: "cf-test-token",
					CLOUDFLARE_API_BASE_URL: baseUrl,
					...mockR2S3Env(baseUrl),
				},
			},
		);
		expect(goodRelease.status, goodRelease.stdout + goodRelease.stderr).toBe(0);
		const forcedTomb = JSON.parse(r2Store.get(opsLockKey)!) as { state: string; forcedRelease: boolean; leaseId: string };
		expect(forcedTomb.state).toBe("released");
		expect(forcedTomb.forcedRelease).toBe(true);
		expect(forcedTomb.leaseId).toBe("live-deploy-lease");

		// 1c. Astra R4 P0-03: Expired deploy lock MUST fail closed (NO automatic TTL stealing!) and
		//     instruct the operator to confirm the old process exited and run --force-release-ops-lock;
		//     after explicit force-release, deploy succeeds cleanly!
		const pastMs = Date.now() - 60_000;
		setMockR2Object(
			r2Store,
			opsLockKey,
			JSON.stringify({
				version: 1,
				state: "active",
				op: "deploy",
				leaseId: "expired-deploy-lease",
				host: "dead-runner",
				acquiredAt: new Date(pastMs - 2_700_000).toISOString(),
				expiresAt: new Date(pastMs).toISOString(),
				expiresAtMs: pastMs,
			}),
		);
		const fBlockedExpired = createDeployFixture(makeOutputs({ enable_cloud_conv: true }));
		const rBlockedExpired = await runDeployR3(fBlockedExpired, ["--skip-verify"], {
			CLOUDFLARE_API_BASE_URL: baseUrl,
			PIKA_CLOUD_OPS_LOCK_TTL_SEC: "60",
		});
		expect(rBlockedExpired.status).not.toBe(0);
		expect(rBlockedExpired.stderr).toContain("Automatic TTL takeover is disabled");
		expect(rBlockedExpired.stderr).toContain("--force-release-ops-lock expired-deploy-lease");

		const releaseExpired = await spawnAsync(
			deployEdgeScript,
			["--no-op", "--force-release-ops-lock", "expired-deploy-lease", "--state-bucket", "pika-objects"],
			{
				env: {
					...cleanProcessEnv,
					CI: "1",
					CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
					CLOUDFLARE_API_TOKEN: "cf-test-token",
					CLOUDFLARE_API_BASE_URL: baseUrl,
					...mockR2S3Env(baseUrl),
				},
			},
		);
		expect(releaseExpired.status, releaseExpired.stdout + releaseExpired.stderr).toBe(0);

		const fAfterRelease = createDeployFixture(makeOutputs({ enable_cloud_conv: true }));
		const rAfterRelease = await runDeployR3(fAfterRelease, ["--skip-verify"], {
			CLOUDFLARE_API_BASE_URL: baseUrl,
			PIKA_CLOUD_OPS_LOCK_TTL_SEC: "60",
		});
		expect(rAfterRelease.status, rAfterRelease.stdout + rAfterRelease.stderr).toBe(0);

		// 1d. Expired active ROTATE lock MUST NOT be auto-stolen by deploy!
		setMockR2Object(
			r2Store,
			opsLockKey,
			JSON.stringify({
				version: 1,
				state: "active",
				op: "rotate",
				leaseId: "expired-rot-lease",
				host: "rot-host",
				phase: "phase2",
				expiresAt: new Date(pastMs).toISOString(),
				expiresAtMs: pastMs,
			}),
		);
		const fRotGuard = createDeployFixture(makeOutputs({ enable_cloud_conv: true }));
		const rRotGuard = await runDeployR3(fRotGuard, ["--skip-verify"], { CLOUDFLARE_API_BASE_URL: baseUrl });
		expect(rRotGuard.status).not.toBe(0);
		expect(rRotGuard.stderr).toContain("active remote cloud-conv secret rotation lock");
		expect(readWranglerCalls(fRotGuard.wranglerLog)).toEqual([]);

		// 2. Lock-without-checkpoint crash window in rotate-cloud-conv-secret.sh:
		const oldSec = "lock-no-ckpt-old-00001";
		const newSec = "lock-no-ckpt-new-00002";
		const crashR2 = new Map<string, string>();
		let failCkptPut = true;
		const rotH1 = createR3RotationHarness(oldSec);
		const { baseUrl: rotBase1 } = await startMockServer((req, res, body) => {
			if (
				handleMockR2Request(req, res, body, crashR2, {
					failMode: (method, key) => {
						if (failCkptPut && method === "PUT" && key === ckptKey) {
							return { status: 500, body: { success: false, errors: [{ code: 10001, message: "simulated crash on ckpt PUT" }] } };
						}
						return null;
					},
				})
			) {
				return;
			}
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.4.1" }));
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				const cl = rotH1.readCluster();
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: {
							primaryFp: sha256Fp(cl.edge.primary),
							nextFp: cl.edge.next ? sha256Fp(cl.edge.next) : null,
							sendKey: cl.edge.sendKey,
							proto: "1",
						},
						conv: {
							primaryFp: sha256Fp(cl.conv.primary),
							nextFp: cl.conv.next ? sha256Fp(cl.conv.next) : null,
							sendKey: cl.conv.sendKey,
							proto: "1",
						},
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});

		const runRotCrash = (stateDirPath: string, extraArgs: string[] = []) =>
			spawnAsync(
				rotateScript,
				[
					"--no-op",
					"--edge-url",
					rotBase1,
					"--edge-dir",
					rotH1.edgeDir,
					"--conv-dir",
					rotH1.convDir,
					"--wrangler-bin",
					rotH1.mockWrangler,
					"--state-dir",
					stateDirPath,
					"--state-bucket",
					"pika-objects",
					"--dwell-sec",
					"0",
					"--unsafe-test-dwell",
					"--telemetry-check-cmd",
					'printf \'{"primaryKeyRequests":0,"bidirectionalNextOk":true}\\n\'',
					...extraArgs,
				],
				{
					env: {
						...cleanProcessEnv,
						CI: "1",
						CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
						CLOUDFLARE_API_TOKEN: "cf-test-token",
						CLOUDFLARE_API_BASE_URL: rotBase1,
						...mockR2S3Env(rotBase1),
						PIKA_CLOUD_CONV_SECRET_OLD: oldSec,
						PIKA_CLOUD_CONV_SECRET_NEW: newSec,
						PIKA_ROTATE_POLL_INTERVAL_SEC: "0",
					},
				},
			);

		// Lock PUT succeeds, checkpoint PUT fails (500)!
		const crashedNoCkpt = await runRotCrash(rotH1.stateDir);
		expect(crashedNoCkpt.status).not.toBe(0);
		expect(crashR2.has(opsLockKey)).toBe(true);
		expect(crashR2.has(ckptKey)).toBe(false);
		expect(rotH1.readCluster().calls).toEqual([]);

		// Clear checkpoint PUT fault; --resume on a fresh machine recovers safely from lock-without-checkpoint!
		failCkptPut = false;
		const recoveredNoCkpt = await runRotCrash(makeTempDir("pika-r3-recover-"), ["--resume"]);
		expect(recoveredNoCkpt.status, recoveredNoCkpt.stdout + recoveredNoCkpt.stderr).toBe(0);
		expect(recoveredNoCkpt.stdout).toContain("recovering from lock-without-checkpoint crash window");
		expect(rotH1.readCluster().edge).toEqual({ primary: newSec, next: null, sendKey: "primary" });
		expect(rotH1.readCluster().conv).toEqual({ primary: newSec, next: null, sendKey: "primary" });

		// 3. Repeated secret delete idempotency:
		// 3a. Delete succeeds on Edge, then R2 mark_step_done fails -> on resume, live edge.nextFp===null skips duplicate delete!
		const delR2 = new Map<string, string>();
		const rotHDel = createR3RotationHarness("del-old-secret-11111", { deleteErrorOnMissing: "10056" });
		let failCkptAfterEdgeDelete = true;
		let forceStaleNonNullEdgeUntilSecondDelete = false;
		const { baseUrl: delBase } = await startMockServer((req, res, body) => {
			if (
				handleMockR2Request(req, res, body, delR2, {
					failMode: (method, key) => {
						if (failCkptAfterEdgeDelete && method === "PUT" && key === ckptKey && body.includes('"phase3c_edge_next_delete": true')) {
							failCkptAfterEdgeDelete = false;
							return { status: 500, body: { success: false, errors: [{ code: 10001, message: "crash after edge delete" }] } };
						}
						return null;
					},
				})
			) {
				return;
			}
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.4.1" }));
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				const cl = rotHDel.readCluster();
				const edgeDelCount = cl.calls.filter((c) => c.worker === "edge" && c.action === "delete").length;
				let edgeNextFp = cl.edge.next ? sha256Fp(cl.edge.next) : null;
				if (forceStaleNonNullEdgeUntilSecondDelete && edgeNextFp === null && edgeDelCount < 2) {
					edgeNextFp = sha256Fp("del-new-secret-22222");
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: { primaryFp: sha256Fp(cl.edge.primary), nextFp: edgeNextFp, sendKey: cl.edge.sendKey, proto: "1" },
						conv: {
							primaryFp: sha256Fp(cl.conv.primary),
							nextFp: cl.conv.next ? sha256Fp(cl.conv.next) : null,
							sendKey: cl.conv.sendKey,
							proto: "1",
						},
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});

		const runDelRot = (extraArgs: string[] = []) =>
			spawnAsync(
				rotateScript,
				[
					"--no-op",
					"--edge-url",
					delBase,
					"--edge-dir",
					rotHDel.edgeDir,
					"--conv-dir",
					rotHDel.convDir,
					"--wrangler-bin",
					rotHDel.mockWrangler,
					"--state-dir",
					rotHDel.stateDir,
					"--state-bucket",
					"pika-objects",
					"--dwell-sec",
					"0",
					"--unsafe-test-dwell",
					"--telemetry-check-cmd",
					'printf \'{"primaryKeyRequests":0,"bidirectionalNextOk":true}\\n\'',
					...extraArgs,
				],
				{
					env: {
						...cleanProcessEnv,
						CI: "1",
						CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
						CLOUDFLARE_API_TOKEN: "cf-test-token",
						CLOUDFLARE_API_BASE_URL: delBase,
						...mockR2S3Env(delBase),
						PIKA_CLOUD_CONV_SECRET_OLD: "del-old-secret-11111",
						PIKA_CLOUD_CONV_SECRET_NEW: "del-new-secret-22222",
						PIKA_ROTATE_POLL_INTERVAL_SEC: "0",
					},
				},
			);

		const crashAfterDel = await runDelRot();
		expect(crashAfterDel.status).not.toBe(0);
		expect(rotHDel.readCluster().edge.next).toBeNull();
		const delCallsBeforeResume = rotHDel.readCluster().calls.filter((c) => c.worker === "edge" && c.action === "delete").length;
		expect(delCallsBeforeResume).toBe(1);

		// 3b. Simulate stale propagation lag (auth-status briefly reports non-null nextFp until retry delete hits 10056),
		//     so wrangler secret delete IS called and mock wrangler returns Cloudflare error 10056 -> MUST tolerate 10056 cleanly!
		forceStaleNonNullEdgeUntilSecondDelete = true;
		const resumed10056 = await runDelRot(["--resume"]);
		expect(resumed10056.status, resumed10056.stdout + resumed10056.stderr).toBe(0);
		expect(resumed10056.stdout).toContain("10056 (Binding not found)");
		expect(rotHDel.readCluster().edge.next).toBeNull();
		expect(rotHDel.readCluster().conv.next).toBeNull();

		// 3c. Verify skipping duplicate delete when live nextFp IS already null:
		const skipR2 = new Map<string, string>();
		const rotHSkip = createR3RotationHarness("skip-old-secret-1111", { deleteErrorOnMissing: "10000" });
		let failCkptOnce = true;
		const { baseUrl: skipBase } = await startMockServer((req, res, body) => {
			if (
				handleMockR2Request(req, res, body, skipR2, {
					failMode: (method, key) => {
						if (failCkptOnce && method === "PUT" && key === ckptKey && body.includes('"phase3c_edge_next_delete": true')) {
							failCkptOnce = false;
							return { status: 500, body: { success: false, errors: [{ code: 10001, message: "crash after edge delete" }] } };
						}
						return null;
					},
				})
			) {
				return;
			}
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.4.1" }));
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				const cl = rotHSkip.readCluster();
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: {
							primaryFp: sha256Fp(cl.edge.primary),
							nextFp: cl.edge.next ? sha256Fp(cl.edge.next) : null,
							sendKey: cl.edge.sendKey,
							proto: "1",
						},
						conv: {
							primaryFp: sha256Fp(cl.conv.primary),
							nextFp: cl.conv.next ? sha256Fp(cl.conv.next) : null,
							sendKey: cl.conv.sendKey,
							proto: "1",
						},
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});
		const runSkipRot = (extraArgs: string[] = []) =>
			spawnAsync(
				rotateScript,
				[
					"--no-op",
					"--edge-url",
					skipBase,
					"--edge-dir",
					rotHSkip.edgeDir,
					"--conv-dir",
					rotHSkip.convDir,
					"--wrangler-bin",
					rotHSkip.mockWrangler,
					"--state-dir",
					rotHSkip.stateDir,
					"--state-bucket",
					"pika-objects",
					"--dwell-sec",
					"0",
					"--unsafe-test-dwell",
					"--telemetry-check-cmd",
					'printf \'{"primaryKeyRequests":0,"bidirectionalNextOk":true}\\n\'',
					...extraArgs,
				],
				{
					env: {
						...cleanProcessEnv,
						CI: "1",
						CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
						CLOUDFLARE_API_TOKEN: "cf-test-token",
						CLOUDFLARE_API_BASE_URL: skipBase,
						...mockR2S3Env(skipBase),
						PIKA_CLOUD_CONV_SECRET_OLD: "skip-old-secret-1111",
						PIKA_CLOUD_CONV_SECRET_NEW: "skip-new-secret-2222",
						PIKA_ROTATE_POLL_INTERVAL_SEC: "0",
					},
				},
			);
		const skipCrash = await runSkipRot();
		expect(skipCrash.status).not.toBe(0);
		// Even though mock wrangler would fail with 10000 if called again, live nextFp===null SKIPS the duplicate delete!
		const skipResume = await runSkipRot(["--resume"]);
		expect(skipResume.status, skipResume.stdout + skipResume.stderr).toBe(0);
		expect(skipResume.stdout).toContain("live edge.nextFp is already null; skipping redundant wrangler secret delete");
		expect(rotHSkip.readCluster().calls.filter((c) => c.worker === "edge" && c.action === "delete").length).toBe(1);
	});

	it("Item 5 (Opus P1-6): multi-machine A -> B -> A stale local checkpoint cleans up and exits 0 without replaying SEND_KEY=next, and refuses loudly if live state mismatches", async () => {
		const oldSec = "aba-old-secret-111111";
		const newSec = "aba-new-secret-222222";
		const harness = createR3RotationHarness(oldSec);
		const r2Store = new Map<string, string>();
		const r2Reqs: MockR2RequestRecord[] = [];

		const { baseUrl } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, r2Store, { requests: r2Reqs })) return;
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.4.1" }));
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				const cl = harness.readCluster();
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: {
							primaryFp: sha256Fp(cl.edge.primary),
							nextFp: cl.edge.next ? sha256Fp(cl.edge.next) : null,
							sendKey: cl.edge.sendKey,
							proto: "1",
						},
						conv: {
							primaryFp: sha256Fp(cl.conv.primary),
							nextFp: cl.conv.next ? sha256Fp(cl.conv.next) : null,
							sendKey: cl.conv.sendKey,
							proto: "1",
						},
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});

		const runOn = (stateDirPath: string, extraArgs: string[] = []) =>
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
					"--telemetry-check-cmd",
					'printf \'{"primaryKeyRequests":0,"bidirectionalNextOk":true}\\n\'',
					...extraArgs,
				],
				{
					env: {
						...cleanProcessEnv,
						CI: "1",
						CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
						CLOUDFLARE_API_TOKEN: "cf-test-token",
						CLOUDFLARE_API_BASE_URL: baseUrl,
						...mockR2S3Env(baseUrl),
						PIKA_CLOUD_CONV_SECRET_OLD: oldSec,
						PIKA_CLOUD_CONV_SECRET_NEW: newSec,
						PIKA_ROTATE_POLL_INTERVAL_SEC: "0",
					},
				},
			);

		// 1. Machine A crashes in Phase 2 (on conv SEND_KEY=next).
		const st = harness.readCluster();
		st.failOn = { worker: "conv", action: "put", secretName: "PIKA_CLOUD_CONV_SEND_KEY" };
		harness.writeCluster(st);
		const machineA = makeTempDir("pika-aba-machine-a-");
		const aCrash = await runOn(machineA);
		expect(aCrash.status).not.toBe(0);
		expect(existsSync(path.join(machineA, "rotation-checkpoint.json"))).toBe(true);
		expect(existsSync(path.join(machineA, "rotation.lock"))).toBe(true);

		// 2. Machine B resumes and completes the full rotation (deletes NEXT, sets remote lock & checkpoint to released).
		const st2 = harness.readCluster();
		st2.failOn = null;
		harness.writeCluster(st2);
		const machineB = makeTempDir("pika-aba-machine-b-");
		const bDone = await runOn(machineB, ["--resume"]);
		expect(bDone.status, bDone.stdout + bDone.stderr).toBe(0);
		expect(harness.readCluster().edge).toEqual({ primary: newSec, next: null, sendKey: "primary" });
		expect(harness.readCluster().conv).toEqual({ primary: newSec, next: null, sendKey: "primary" });

		// Save a copy of Machine A's stale local state for the negative mismatch test too.
		const machineACopy = makeTempDir("pika-aba-machine-a-copy-");
		writeFileSync(path.join(machineACopy, "rotation-checkpoint.json"), readFileSync(path.join(machineA, "rotation-checkpoint.json")));
		writeFileSync(path.join(machineACopy, "rotation.lock"), readFileSync(path.join(machineA, "rotation.lock")));

		// 3. Operator reruns on Machine A -> MUST exit 0, ZERO wrangler calls, ZERO R2 PUTs, and clean up stale local files!
		const callsAfterB = harness.readCluster().calls.length;
		r2Reqs.length = 0;
		const aRerun = await runOn(machineA);
		expect(aRerun.status, aRerun.stdout + aRerun.stderr).toBe(0);
		expect(aRerun.stdout).toContain("cleaned up stale local checkpoint and lock without replaying");
		expect(harness.readCluster().calls.length).toBe(callsAfterB);
		expect(harness.readCluster().edge).toEqual({ primary: newSec, next: null, sendKey: "primary" });
		expect(r2Reqs.filter((r) => r.method === "PUT")).toEqual([]);
		expect((JSON.parse(r2Store.get(opsLockKey)!) as { state: string }).state).toBe("released");
		expect((JSON.parse(r2Store.get(ckptKey)!) as { state: string }).state).toBe("released");
		expect(existsSync(path.join(machineA, "rotation-checkpoint.json"))).toBe(false);
		expect(existsSync(path.join(machineA, "rotation.lock"))).toBe(false);

		// 4. Negative check: if live cluster does NOT match completed local.newFp (e.g. rotated again to a 3rd key),
		//    stale local checkpoint MUST REFUSE loudly with ZERO wrangler calls and ZERO R2 PUTs!
		const st3 = harness.readCluster();
		st3.edge.primary = "third-secret-already-live";
		st3.conv.primary = "third-secret-already-live";
		harness.writeCluster(st3);
		r2Reqs.length = 0;
		const aMismatch = await runOn(machineACopy, ["--resume"]);
		expect(aMismatch.status).not.toBe(0);
		expect(aMismatch.stderr).toContain("refusing to replay stale local checkpoint");
		expect(harness.readCluster().calls.length).toBe(callsAfterB);
		expect(r2Reqs.filter((r) => r.method === "PUT")).toEqual([]);
	});

	it("Item 6 (Astra P1-08 + Opus P1-4 + Opus P2-13/14): safe Stage 1 probe classification, strict cloudMode checks, and CI variable enforcement", async () => {
		const secret = "item6-probe-secret-12345678";
		const fp = sha256Fp(secret);

		// 1. Transient 502, non-cloud_conv_disabled 503, and 401 (without --sync-cloud-conv-secret) against a healthy live writer
		//    MUST retry and ABORT BEFORE mutating live Edge (ZERO wrangler calls)!
		for (const fault of [
			{ label: "502", status: 502, body: { error: "bad_gateway" } },
			{ label: "503 transient", status: 503, body: { error: "service_unavailable" } },
			{ label: "503 pika_do_capability_probe_failed", status: 503, body: { error: "pika_do_capability_probe_failed" } },
			{
				label: "200 stage1Capable=false while live acceptNew=true",
				status: 200,
				body: {
					edge: { stage1Capable: false, proto: "1", primaryFp: fp, sendKey: "primary" },
					conv: { proto: "1", primaryFp: fp, sendKey: "primary" },
				},
			},
			{ label: "401 stale CI secret", status: 401, body: { error: "unauthorized" } },
		]) {
			const r2Store = new Map<string, string>();
			let authHits = 0;
			const { baseUrl } = await startMockServer((req, res, body) => {
				if (handleMockR2Request(req, res, body, r2Store)) return;
				if (req.url?.includes("/workers/scripts/")) {
					res.writeHead(200).end("// existing healthy live writer\n");
					return;
				}
				if (req.url === "/api/health") {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							ok: true,
							version: "0.4.1",
							features: ["nodes", "cloud_conversations"],
							cloudMode: { enabled: true, acceptNew: true, drainMode: false, pauseExec: false },
						}),
					);
					return;
				}
				if (req.url === "/__internal/cloud-conv/auth-status") {
					authHits += 1;
					res.writeHead(fault.status, { "content-type": "application/json" });
					res.end(JSON.stringify(fault.body));
					return;
				}
				res.writeHead(404).end();
			});

			const f = createDeployFixture(
				makeOutputs({ enable_cloud_conv: true, pika_cloud_conv_enabled: true, pika_cloud_conv_accept_new: true }),
			);
			const res = await runDeployR3(f, ["--verify-url", baseUrl], {
				CLOUDFLARE_API_BASE_URL: baseUrl,
				PIKA_CLOUD_CONV_SECRET: secret,
				PIKA_VERIFY_ATTEMPTS: "2",
			});
			expect(res.status, fault.label).not.toBe(0);
			expect(res.stderr, fault.label).toContain("aborting BEFORE mutating live Edge");
			expect(authHits, fault.label).toBe(2);
			expect(readWranglerCalls(f.wranglerLog), fault.label).toEqual([]);
			expect((JSON.parse(r2Store.get(opsLockKey)!) as { state: string }).state).toBe("released");
		}

		// 2. HTTP 503 cloud_conv_disabled IS classified as "not Stage 1" -> deploys Stage 1 no-write baseline and stops!
		const r2Disabled = new Map<string, string>();
		const fDisabled = createDeployFixture(
			makeOutputs({ enable_cloud_conv: true, pika_cloud_conv_enabled: true, pika_cloud_conv_accept_new: true }),
		);
		const { baseUrl: disabledBase } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, r2Disabled)) return;
			const calls = readWranglerCalls(fDisabled.wranglerLog);
			const nowriteDone = calls.some((c) => c.worker === "pika-edge" && c.configKind === "nowrite");
			if (req.url?.includes("/workers/scripts/")) {
				res.writeHead(200).end("// ok\n");
				return;
			}
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify(
						nowriteDone
							? {
									ok: true,
									version: "0.4.1",
									features: ["nodes", "cloud_conversations"],
									cloudMode: { enabled: true, acceptNew: false, drainMode: false, pauseExec: false },
								}
							: { ok: true, version: "0.4.1", features: ["nodes"] },
					),
				);
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				if (!nowriteDone) {
					res.writeHead(503, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "cloud_conv_disabled" }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: "1", stage1Capable: true },
						conv: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: "1", workerVersion: expectedDefaultConvVersion },
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});
		const resDisabled = await runDeployR3(fDisabled, ["--verify-url", disabledBase], {
			CLOUDFLARE_API_BASE_URL: disabledBase,
			PIKA_CLOUD_CONV_SECRET: secret,
		});
		expect(resDisabled.status).not.toBe(0);
		expect(resDisabled.stderr).toContain("Refusing to self-satisfy Stage 1");
		expect(readWranglerCalls(fDisabled.wranglerLog).map((c) => `${c.worker}:${c.configKind}`)).toEqual([
			"pika-conv:full",
			"pika-edge:nowrite",
		]);

		// 3. Strict cloudMode verification: reject opposite acceptNew=true on no-write Edge BEFORE deploying conv!
		const r2BadMode = new Map<string, string>();
		const fBadMode = createDeployFixture(
			makeOutputs({ enable_cloud_conv: true, pika_cloud_conv_enabled: true, pika_cloud_conv_accept_new: true }),
		);
		const { baseUrl: badModeBase } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, r2BadMode)) return;
			if (req.url?.includes("/workers/scripts/")) {
				res.writeHead(200).end("// ok\n");
				return;
			}
			if (req.url === "/api/health") {
				// Lies and keeps reporting acceptNew: true even after no-write deploy!
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						ok: true,
						version: "0.4.1",
						features: ["nodes", "cloud_conversations"],
						cloudMode: { enabled: true, acceptNew: true, drainMode: false, pauseExec: false },
					}),
				);
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: "1", stage1Capable: true },
						conv: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: "1", workerVersion: expectedDefaultConvVersion },
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});
		const resBadMode = await runDeployR3(fBadMode, ["--verify-url", badModeBase], {
			CLOUDFLARE_API_BASE_URL: badModeBase,
			PIKA_CLOUD_CONV_SECRET: secret,
		});
		expect(resBadMode.status).not.toBe(0);
		expect(resBadMode.stderr).toContain("cloudMode.acceptNew=true (expected false)");
		// Conv MUST NOT have been deployed because no-write Edge never converged to acceptNew=false!
		expect(readWranglerCalls(fBadMode.wranglerLog).map((c) => `${c.worker}:${c.configKind}`)).toEqual(["pika-edge:nowrite"]);

		// 4. Strict cloudMode verification: reject final Edge reporting acceptNew: false when ACCEPT_NEW=true expected!
		const r2FinalMode = new Map<string, string>();
		const fFinalMode = createDeployFixture(
			makeOutputs({ enable_cloud_conv: true, pika_cloud_conv_enabled: true, pika_cloud_conv_accept_new: true }),
		);
		const { baseUrl: finalModeBase } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, r2FinalMode)) return;
			const calls = readWranglerCalls(fFinalMode.wranglerLog);
			const nowriteDone = calls.some((c) => c.worker === "pika-edge" && c.configKind === "nowrite");
			if (req.url?.includes("/workers/scripts/")) {
				res.writeHead(200).end("// ok\n");
				return;
			}
			if (req.url === "/api/health") {
				// After nowrite, stays acceptNew=false even after final full deploy!
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						ok: true,
						version: "0.4.1",
						features: ["nodes", "cloud_conversations"],
						cloudMode: { enabled: true, acceptNew: !nowriteDone, drainMode: false, pauseExec: false },
					}),
				);
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: "1", stage1Capable: true },
						conv: { primaryFp: fp, nextFp: null, sendKey: "primary", proto: "1", workerVersion: expectedDefaultConvVersion },
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});
		const resFinalMode = await runDeployR3(fFinalMode, ["--verify-url", finalModeBase], {
			CLOUDFLARE_API_BASE_URL: finalModeBase,
			PIKA_CLOUD_CONV_SECRET: secret,
		});
		expect(resFinalMode.status).not.toBe(0);
		expect(resFinalMode.stderr).toContain("cloudMode.acceptNew=false (expected true)");

		// 5. CI env flag enforcement (Opus P2-14): mismatch on ACCEPT_NEW, DRAIN_MODE, or PAUSE_EXEC fails closed!
		const fEnv = createDeployFixture(
			makeOutputs({ enable_cloud_conv: true, pika_cloud_conv_enabled: true, pika_cloud_conv_accept_new: true }),
		);
		const mismatchEnvs: Array<Record<string, string>> = [
			{ PIKA_CLOUD_CONV_ACCEPT_NEW: "false" },
			{ PIKA_CLOUD_CONV_DRAIN_MODE: "true" },
			{ PIKA_CLOUD_CONV_PAUSE_EXEC: "true" },
		];
		for (const envPair of mismatchEnvs) {
			const mismatch = await runDeployR3(fEnv, ["--dry-run"], envPair);
			expect(mismatch.status).not.toBe(0);
			expect(mismatch.stderr).toContain("config mismatch");
		}
	});

	it("Item 7 (Astra P1-09 + Opus P1-5 + Opus P2-15): --edge-only forces no-write & verifies cloudMode.acceptNew===false, --edge-dir derives web dist path, --stage1-manifest verifies pinned artifacts, and installed pi-durable mismatch aborts", async () => {
		// 1. --edge-only forces PIKA_CLOUD_CONV_ACCEPT_NEW="false" even when Terraform renders ACCEPT_NEW="true",
		//    and strictly verifies live cloudMode.acceptNew === false!
		let liveAcceptNew = false;
		let liveHealthVer = "0.4.1";
		const { baseUrl } = await startMockServer((req, res) => {
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						ok: true,
						version: liveHealthVer,
						features: ["nodes", "cloud_conversations"],
						cloudMode: { enabled: true, acceptNew: liveAcceptNew, drainMode: false, pauseExec: false },
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});

		const fEdgeOnly = createDeployFixture(
			makeOutputs({ enable_cloud_conv: true, pika_cloud_conv_enabled: true, pika_cloud_conv_accept_new: true }),
		);
		const rEdgeOk = await runDeployR3(fEdgeOnly, ["--edge-only", "--verify-url", baseUrl], {});
		expect(rEdgeOk.status, rEdgeOk.stdout + rEdgeOk.stderr).toBe(0);
		const eoCalls = readWranglerCalls(fEdgeOnly.wranglerLog);
		expect(eoCalls.map((c) => `${c.worker}:${c.configKind}`)).toEqual(["pika-edge:nowrite"]);
		expect(eoCalls[0]?.configContent).toContain('PIKA_CLOUD_CONV_ACCEPT_NEW = "false"');

		// If live Edge still reports acceptNew: true on --edge-only rollback, health verification MUST fail!
		liveAcceptNew = true;
		const rEdgeBadLive = await runDeployR3(fEdgeOnly, ["--edge-only", "--verify-url", baseUrl], {});
		expect(rEdgeBadLive.status).not.toBe(0);
		expect(rEdgeBadLive.stderr).toContain("cloudMode.acceptNew=true (expected false)");
		liveAcceptNew = false;

		// 2. --edge-dir derives web dist path from <edge-dir> (NOT current repo's apps/web/dist!) AND --stage1-manifest verifies pinned artifacts!
		const stage1Bundle = makeTempDir("pika-stage1-bundle-");
		const stage1EdgeDir = path.join(stage1Bundle, "workers", "pika-edge");
		const stage1WebDist = path.join(stage1Bundle, "apps", "web", "dist");
		mkdirSync(stage1EdgeDir, { recursive: true });
		const shimContent = "// pinned stage1 edge artifact\n";
		mkdirSync(path.join(stage1EdgeDir, "build", "worker"), { recursive: true });
		writeFileSync(path.join(stage1EdgeDir, "build", "worker", "shim.mjs"), shimContent, "utf8");
		writeFileSync(path.join(stage1Bundle, ".stage1-commit"), "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2\n", "utf8");

		// Notice we intentionally omit --web-dist-dir and do NOT create stage1WebDist yet -> MUST fail looking in stage1Bundle/apps/web/dist!
		const missingStage1Web = await spawnAsync(
			deployEdgeScript,
			[
				"--no-op",
				"--edge-only",
				"--skip-web-build",
				"--skip-verify",
				"--tf-bin",
				fEdgeOnly.mockTfBin,
				"--tf-dir",
				fEdgeOnly.tfDir,
				"--edge-dir",
				stage1EdgeDir,
			],
			{
				env: {
					...cleanProcessEnv,
					CI: "1",
					PATH: `${fEdgeOnly.binDir}:${process.env.PATH ?? ""}`,
					WRANGLER_BIN: fEdgeOnly.mockWranglerBin,
					PIKA_CLOUD_CONV_STATE_DIR: fEdgeOnly.stateDir,
				},
			},
		);
		expect(missingStage1Web.status).not.toBe(0);
		expect(missingStage1Web.stderr).toContain(stage1WebDist);

		// Create stage1WebDist/index.html and pinned Stage 1 manifest!
		const webHtml = "<!doctype html><html><body>stage1-v0.4.1</body></html>\n";
		mkdirSync(stage1WebDist, { recursive: true });
		writeFileSync(path.join(stage1WebDist, "index.html"), webHtml, "utf8");

		const manifestPath = path.join(stage1Bundle, "stage1-manifest.json");
		const edgeSha = crypto.createHash("sha256").update(shimContent, "utf8").digest("hex");
		const webSha = crypto.createHash("sha256").update(webHtml, "utf8").digest("hex");
		writeFileSync(
			manifestPath,
			JSON.stringify({
				version: 1,
				commitSha: "a1b2c3d4e5f6",
				expectedHealthVersion: "0.4.1",
				edgeArtifactPath: "build/worker/shim.mjs",
				edgeArtifactSha256: edgeSha,
				webIndexSha256: webSha,
			}),
			"utf8",
		);

		const runStage1Manifest = () =>
			spawnAsync(
				deployEdgeScript,
				[
					"--no-op",
					"--edge-only",
					"--skip-web-build",
					"--tf-bin",
					fEdgeOnly.mockTfBin,
					"--tf-dir",
					fEdgeOnly.tfDir,
					"--edge-dir",
					stage1EdgeDir,
					"--stage1-manifest",
					manifestPath,
					"--verify-url",
					baseUrl,
				],
				{
					env: {
						...cleanProcessEnv,
						CI: "1",
						PATH: `${fEdgeOnly.binDir}:${process.env.PATH ?? ""}`,
						WRANGLER_BIN: fEdgeOnly.mockWranglerBin,
						PIKA_CLOUD_CONV_STATE_DIR: fEdgeOnly.stateDir,
						PIKA_VERIFY_ATTEMPTS: "1",
						PIKA_VERIFY_INTERVAL_SEC: "0",
					},
				},
			);

		const manifestOk = await runStage1Manifest();
		expect(manifestOk.status, manifestOk.stdout + manifestOk.stderr).toBe(0);
		expect(manifestOk.stdout).toContain("verified Stage 1 artifact manifest");

		// Tamper with Web dist -> manifest check MUST fail before deploying!
		writeFileSync(path.join(stage1WebDist, "index.html"), "<!doctype html><html><body>TAMPERED</body></html>\n", "utf8");
		const manifestBadWeb = await runStage1Manifest();
		expect(manifestBadWeb.status).not.toBe(0);
		expect(manifestBadWeb.stderr).toContain("web artifact SHA-256 mismatch");
		writeFileSync(path.join(stage1WebDist, "index.html"), webHtml, "utf8");

		// Live /api/health version mismatch against manifest expectedHealthVersion -> MUST fail!
		liveHealthVer = "0.4.99";
		const manifestBadHealth = await runStage1Manifest();
		expect(manifestBadHealth.status).not.toBe(0);
		expect(manifestBadHealth.stderr).toContain("version=0.4.99 expected=0.4.1");
		liveHealthVer = "0.4.1";

		// 3. Installed node_modules/@earendil-works/pi-durable/package.json mismatch aborts deploy (Opus P2-15)!
		const r2Pi = new Map<string, string>();
		const { baseUrl: piBase } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, r2Pi)) return;
			if (req.url?.includes("/workers/scripts/")) {
				res.writeHead(200).end("// ok\n");
				return;
			}
			res.writeHead(404).end();
		});
		const fPi = createDeployFixture(makeOutputs({ enable_cloud_conv: true }), { piDurableVersion: "1.11.0" });
		const installedPiDir = path.join(fPi.convDir, "node_modules", "@earendil-works", "pi-durable");
		mkdirSync(installedPiDir, { recursive: true });
		writeFileSync(
			path.join(installedPiDir, "package.json"),
			JSON.stringify({ name: "@earendil-works/pi-durable", version: "1.10.0" }),
			"utf8",
		);

		const piMismatch = await runDeployR3(fPi, ["--skip-verify"], { CLOUDFLARE_API_BASE_URL: piBase });
		expect(piMismatch.status).not.toBe(0);
		expect(piMismatch.stderr).toContain("@earendil-works/pi-durable version mismatch");
		expect(readWranglerCalls(fPi.wranglerLog)).toEqual([]);

		// Fix installed version to 1.11.0 -> succeeds!
		writeFileSync(
			path.join(installedPiDir, "package.json"),
			JSON.stringify({ name: "@earendil-works/pi-durable", version: "1.11.0" }),
			"utf8",
		);
		const piOk = await runDeployR3(fPi, ["--skip-verify"], { CLOUDFLARE_API_BASE_URL: piBase });
		expect(piOk.status, piOk.stdout + piOk.stderr).toBe(0);
	});

	it("Item 8 (Opus P2-11): honest Phase 2 telemetry gate fails closed when metrics are absent, validates --telemetry-check-cmd JSON strictly, accepts valid live telemetry, and warns loudly with --skip-telemetry-gate", async () => {
		const oldSec = "telem-old-secret-111111";
		const newSec = "telem-new-secret-222222";
		const harness = createR3RotationHarness(oldSec);
		let liveTelemetryBody: Record<string, unknown> = {};

		const { baseUrl } = await startMockServer((req, res) => {
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.4.1" }));
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				const cl = harness.readCluster();
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: {
							primaryFp: sha256Fp(cl.edge.primary),
							nextFp: cl.edge.next ? sha256Fp(cl.edge.next) : null,
							sendKey: cl.edge.sendKey,
							proto: "1",
						},
						conv: {
							primaryFp: sha256Fp(cl.conv.primary),
							nextFp: cl.conv.next ? sha256Fp(cl.conv.next) : null,
							sendKey: cl.conv.sendKey,
							proto: "1",
						},
						...liveTelemetryBody,
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});

		const runTelemRot = (extraArgs: string[] = []) =>
			spawnAsync(
				rotateScript,
				[
					"--no-op",
					"--local-only",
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
						...cleanProcessEnv,
						CI: "1",
						PIKA_CLOUD_CONV_SECRET_OLD: oldSec,
						PIKA_CLOUD_CONV_SECRET_NEW: newSec,
						PIKA_ROTATE_POLL_INTERVAL_SEC: "0",
					},
				},
			);

		// 1. Neither live telemetry nor --telemetry-check-cmd nor --skip-telemetry-gate -> MUST FAIL CLOSED before Phase 3a!
		const noTelem = await runTelemRot();
		expect(noTelem.status).not.toBe(0);
		expect(noTelem.stdout).not.toContain("telemetry gate passed");
		expect(noTelem.stderr).toContain("refusing to advance to Phase 3a");
		expect(harness.readCluster().calls.some((c) => c.secretName === "PIKA_CLOUD_CONV_SECRET")).toBe(false);

		// 2. --telemetry-check-cmd "exit 0" (empty stdout) -> MUST FAIL CLOSED!
		const emptyCmd = await runTelemRot(["--resume", "--telemetry-check-cmd", "exit 0"]);
		expect(emptyCmd.status).not.toBe(0);
		expect(emptyCmd.stderr).toContain("produced empty stdout");
		expect(emptyCmd.stdout).not.toContain("telemetry gate passed");

		// 3. --telemetry-check-cmd returning non-zero primaryKeyRequests or missing bidirectional proof -> MUST FAIL CLOSED!
		const nonZeroCmd = await runTelemRot([
			"--resume",
			"--telemetry-check-cmd",
			'printf \'{"primaryKeyRequests":2,"bidirectionalNextOk":true}\\n\'',
		]);
		expect(nonZeroCmd.status).not.toBe(0);
		expect(nonZeroCmd.stderr).toContain("non-zero primaryKeyRequests=2");

		const noBidirCmd = await runTelemRot([
			"--resume",
			"--telemetry-check-cmd",
			'printf \'{"primaryKeyRequests":0,"bidirectionalNextOk":false}\\n\'',
		]);
		expect(noBidirCmd.status).not.toBe(0);
		expect(noBidirCmd.stderr).toContain("missing verified bidirectional next-key proof");

		// 4. Explicit --skip-telemetry-gate completes with LOUD WARNING and NEVER prints "telemetry gate passed"!
		const skipped = await runTelemRot(["--resume", "--skip-telemetry-gate"]);
		expect(skipped.status, skipped.stdout + skipped.stderr).toBe(0);
		expect(skipped.stderr).toContain("WARNING: --skip-telemetry-gate enabled");
		expect(skipped.stdout).not.toContain("telemetry gate passed");

		// 5. Valid live telemetry fields (primaryKeyRequests: 0 + bidirectional.c2eOk: true) pass honestly without --telemetry-check-cmd!
		const harness2 = createR3RotationHarness(newSec);
		const thirdSec = "telem-third-secret-333333";
		liveTelemetryBody = { telemetry: { primaryKeyRequests: 0 }, bidirectional: { c2eOk: true } };
		const { baseUrl: base2 } = await startMockServer((req, res) => {
			if (req.url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.4.1" }));
				return;
			}
			if (req.url === "/__internal/cloud-conv/auth-status") {
				const cl = harness2.readCluster();
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						edge: {
							primaryFp: sha256Fp(cl.edge.primary),
							nextFp: cl.edge.next ? sha256Fp(cl.edge.next) : null,
							sendKey: cl.edge.sendKey,
							proto: "1",
						},
						conv: {
							primaryFp: sha256Fp(cl.conv.primary),
							nextFp: cl.conv.next ? sha256Fp(cl.conv.next) : null,
							sendKey: cl.conv.sendKey,
							proto: "1",
						},
						...liveTelemetryBody,
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});
		const livePass = await spawnAsync(
			rotateScript,
			[
				"--no-op",
				"--local-only",
				"--edge-url",
				base2,
				"--edge-dir",
				harness2.edgeDir,
				"--conv-dir",
				harness2.convDir,
				"--wrangler-bin",
				harness2.mockWrangler,
				"--state-dir",
				harness2.stateDir,
				"--dwell-sec",
				"0",
				"--unsafe-test-dwell",
			],
			{
				env: {
					...cleanProcessEnv,
					CI: "1",
					PIKA_CLOUD_CONV_SECRET_OLD: newSec,
					PIKA_CLOUD_CONV_SECRET_NEW: thirdSec,
					PIKA_ROTATE_POLL_INTERVAL_SEC: "0",
				},
			},
		);
		expect(livePass.status, livePass.stdout + livePass.stderr).toBe(0);
		expect(livePass.stdout).toContain("telemetry gate passed (verified via live auth-status telemetry");
	});

	it("R2 S3-compatible CAS preflight (--preflight-r2-cas), credential precedence/fail-closed, and rotate expired-deploy-lock fail-closed", async () => {
		const r2Store = new Map<string, string>();
		const r2Reqs: MockR2RequestRecord[] = [];
		const { baseUrl } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, r2Store, { requests: r2Reqs })) return;
			res.writeHead(404).end();
		});

		// 1. --preflight-r2-cas passes end-to-end against authentic SigV4 S3 endpoint and cleans up its probe key.
		const preflightOk = await spawnAsync(deployEdgeScript, ["--no-op", "--preflight-r2-cas", "--state-bucket", "pika-objects"], {
			env: {
				...cleanProcessEnv,
				CI: "1",
				CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
				...mockR2S3Env(baseUrl),
			},
		});
		expect(preflightOk.status, preflightOk.stdout + preflightOk.stderr).toBe(0);
		expect(preflightOk.stdout).toContain('"ok": true');
		expect(preflightOk.stdout).toContain('"status": "precondition_failed"');
		expect(r2Store.size).toBe(0);
		expect(r2Reqs.some((r) => r.method === "PUT" && r.ifNoneMatch === "*")).toBe(true);
		expect(r2Reqs.some((r) => r.method === "PUT" && Boolean(r.ifMatch))).toBe(true);
		expect(r2Reqs.some((r) => r.method === "DELETE")).toBe(true);

		// 2. --preflight-r2-cas FAILS LOUDLY against a broken server that ignores If-None-Match: * (like Cloudflare v4 Admin REST API) and still deletes probe key.
		const brokenStore = new Map<string, string>();
		const { baseUrl: brokenBase } = await startMockServer((req, res, body) => {
			const pathname = (req.url ?? "").split("?")[0] ?? "";
			if (!pathname.startsWith("/pika-objects/")) {
				res.writeHead(404).end();
				return;
			}
			const key = pathname.slice("/pika-objects/".length);
			if (req.method === "GET") {
				const val = brokenStore.get(key);
				const etag = getOrInitR2EtagMap(brokenStore).get(key);
				if (val === undefined || !etag) {
					res.writeHead(404).end();
					return;
				}
				res.writeHead(200, { "content-type": "application/json", etag: quoteMockR2Etag(etag) });
				res.end(val);
				return;
			}
			if (req.method === "PUT") {
				const etag = setMockR2Object(brokenStore, key, body);
				res.writeHead(200, { etag });
				res.end();
				return;
			}
			if (req.method === "DELETE") {
				brokenStore.delete(key);
				res.writeHead(204).end();
				return;
			}
			res.writeHead(404).end();
		});
		const preflightBroken = await spawnAsync(deployEdgeScript, ["--no-op", "--preflight-r2-cas", "--state-bucket", "pika-objects"], {
			env: {
				...cleanProcessEnv,
				CI: "1",
				CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
				...mockR2S3Env(brokenBase),
			},
		});
		expect(preflightBroken.status).not.toBe(0);
		expect(preflightBroken.stderr).toContain("MUST return 412 precondition_failed");
		expect(brokenStore.size).toBe(0);

		// 3. Missing R2 S3 credentials fails closed even if CLOUDFLARE_API_TOKEN is set.
		const missingCreds = await spawnAsync(deployEdgeScript, ["--no-op", "--preflight-r2-cas", "--state-bucket", "pika-objects"], {
			env: {
				...cleanProcessEnv,
				CI: "1",
				CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
				CLOUDFLARE_API_TOKEN: "cf-test-token",
				PIKA_CLOUD_DEPLOY_R2_S3_ENDPOINT: baseUrl,
				PIKA_CLOUD_DEPLOY_R2_ACCESS_KEY_ID: "",
				PIKA_CLOUD_DEPLOY_R2_SECRET_ACCESS_KEY: "",
				R2_ACCESS_KEY_ID: "",
				R2_SECRET_ACCESS_KEY: "",
				AWS_ACCESS_KEY_ID: "",
				AWS_SECRET_ACCESS_KEY: "",
			},
		});
		expect(missingCreds.status).not.toBe(0);
		expect(missingCreds.stderr).toContain("R2 S3 API credentials are required");

		// 4. Dedicated PIKA_CLOUD_DEPLOY_R2_* credentials take precedence over R2_* and AWS_*.
		const dedicatedStore = new Map<string, string>();
		const { baseUrl: dedicatedBase } = await startMockServer((req, res, body) => {
			if (
				handleMockR2Request(req, res, body, dedicatedStore, {
					accessKeyId: "dedicated-ak",
					secretAccessKey: "dedicated-sk",
				})
			) {
				return;
			}
			res.writeHead(404).end();
		});
		const precRes = await spawnAsync(process.execPath, [r2S3CasScript, "preflight", "--bucket", "pika-objects"], {
			env: {
				...cleanProcessEnv,
				PIKA_CLOUD_DEPLOY_R2_S3_ENDPOINT: dedicatedBase,
				PIKA_CLOUD_DEPLOY_R2_ACCESS_KEY_ID: "dedicated-ak",
				PIKA_CLOUD_DEPLOY_R2_SECRET_ACCESS_KEY: "dedicated-sk",
				R2_ACCESS_KEY_ID: "wrong-r2-ak",
				R2_SECRET_ACCESS_KEY: "wrong-r2-sk",
				AWS_ACCESS_KEY_ID: "wrong-aws-ak",
				AWS_SECRET_ACCESS_KEY: "wrong-aws-sk",
			},
		});
		expect(precRes.status, precRes.stdout + precRes.stderr).toBe(0);
		expect(JSON.parse(precRes.stdout).ok).toBe(true);

		// 5. rotate-cloud-conv-secret.sh also fails closed on expired deploy lock (no automatic TTL stealing).
		const pastMs = Date.now() - 120_000;
		setMockR2Object(
			r2Store,
			opsLockKey,
			JSON.stringify({
				version: 1,
				state: "active",
				op: "deploy",
				leaseId: "expired-deploy-for-rot",
				host: "dead-runner",
				acquiredAt: new Date(pastMs - 2_700_000).toISOString(),
				expiresAt: new Date(pastMs).toISOString(),
				expiresAtMs: pastMs,
			}),
		);
		const rotH = createR3RotationHarness("rot-exp-old-111111");
		const rotBlocked = await spawnAsync(
			rotateScript,
			[
				"--no-op",
				"--edge-url",
				baseUrl,
				"--edge-dir",
				rotH.edgeDir,
				"--conv-dir",
				rotH.convDir,
				"--wrangler-bin",
				rotH.mockWrangler,
				"--state-dir",
				rotH.stateDir,
				"--state-bucket",
				"pika-objects",
				"--dwell-sec",
				"0",
				"--unsafe-test-dwell",
			],
			{
				env: {
					...cleanProcessEnv,
					CI: "1",
					CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
					...mockR2S3Env(baseUrl),
					PIKA_CLOUD_CONV_SECRET_OLD: "rot-exp-old-111111",
					PIKA_CLOUD_CONV_SECRET_NEW: "rot-exp-new-222222",
					PIKA_ROTATE_POLL_INTERVAL_SEC: "0",
				},
			},
		);
		expect(rotBlocked.status).not.toBe(0);
		expect(rotBlocked.stderr).toContain("Automatic TTL takeover is disabled");
		expect(rotBlocked.stderr).toContain("--force-release-ops-lock expired-deploy-for-rot");
		expect(rotH.readCluster().calls).toEqual([]);

		// 6. Weak ETag W/"<hex>" returned on gzipped S3 GET normalizes to strong "<hex>" (zero drift against PUT ETag & If-Match).
		const weakStore = new Map<string, string>();
		const { baseUrl: weakBase } = await startMockServer((req, res, body) => {
			if (handleMockR2Request(req, res, body, weakStore, { weakGetEtag: true })) return;
			res.writeHead(404).end();
		});
		const weakPreflight = await spawnAsync(deployEdgeScript, ["--no-op", "--preflight-r2-cas", "--state-bucket", "pika-objects"], {
			env: {
				...cleanProcessEnv,
				CI: "1",
				CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
				...mockR2S3Env(weakBase),
			},
		});
		expect(weakPreflight.status, weakPreflight.stdout + weakPreflight.stderr).toBe(0);
		expect(weakPreflight.stdout).toContain('"ok": true');
		expect(weakStore.size).toBe(0);
	});
});
