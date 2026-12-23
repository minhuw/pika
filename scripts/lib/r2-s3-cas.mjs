#!/usr/bin/env node
/**
 * Zero-dependency Cloudflare R2 S3-compatible conditional-write (CAS) client using AWS Signature V4.
 *
 * Why S3-compatible endpoint instead of Cloudflare v4 Admin REST API:
 *   Cloudflare's v4 REST API (`PUT /accounts/{id}/r2/buckets/{bucket}/objects/{key}`) silently ignores
 *   `If-None-Match` and `If-Match` headers and overwrites existing objects with HTTP 200.
 *   Cloudflare R2's S3-compatible endpoint (`https://<ACCOUNT_ID>.r2.cloudflarestorage.com`) evaluates
 *   `If-None-Match: *` and `If-Match: "<etag>"` atomically at commit time and returns HTTP 412
 *   (`PreconditionFailed`) on contention.
 *
 * Credentials (resolved in precedence order; never passed on argv):
 *   - Access Key ID:     PIKA_CLOUD_DEPLOY_R2_ACCESS_KEY_ID -> R2_ACCESS_KEY_ID -> AWS_ACCESS_KEY_ID
 *   - Secret Access Key: PIKA_CLOUD_DEPLOY_R2_SECRET_ACCESS_KEY -> R2_SECRET_ACCESS_KEY -> AWS_SECRET_ACCESS_KEY
 *   - Endpoint URL:      PIKA_CLOUD_DEPLOY_R2_S3_ENDPOINT -> R2_S3_ENDPOINT -> https://${CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com
 */

import crypto from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const DEFAULT_REGION = "auto";
const DEFAULT_SERVICE = "s3";
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Normalizes an HTTP ETag into canonical strong double-quoted HTTP `If-Match` syntax (`"<etag>"`).
 * Strips weak ETag prefixes (`W/"..."` / `w/"..."`) that Cloudflare R2's edge adds when serving
 * gzip-compressed S3 GET responses, because S3/HTTP `If-Match` requires strong comparison (`"<etag>"`).
 */
export function normalizeEtag(raw) {
	if (typeof raw !== "string") return "";
	let trimmed = raw.replace(/[\r\n]/g, "").trim();
	if (!trimmed) return "";
	if (trimmed.startsWith("W/") || trimmed.startsWith("w/")) {
		trimmed = trimmed.slice(2).trim();
	}
	if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
		return trimmed;
	}
	const cleaned = trimmed.replace(/["\\]/g, "");
	return cleaned ? `"${cleaned}"` : "";
}

/**
 * RFC 3986 percent-encoding for a single S3 path segment (preserves unreserved `[A-Za-z0-9\-_.~]`).
 */
export function encodeS3PathSegment(segment) {
	return encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Builds path-style S3 canonical URI `/<bucket>/<key>` with every segment RFC 3986 encoded.
 */
export function buildS3ObjectPath(bucket, key) {
	const cleanKey = String(key).replace(/^\/+/, "");
	const keyParts = cleanKey.split("/").map(encodeS3PathSegment).join("/");
	return `/${encodeS3PathSegment(bucket)}/${keyParts}`;
}

export function sha256Hex(data) {
	return crypto.createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key, data) {
	return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

export function formatAmzDate(date = new Date()) {
	const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
	return {
		amzDate: iso, // YYYYMMDDTHHMMSSZ
		dateStamp: iso.slice(0, 8), // YYYYMMDD
	};
}

/**
 * Resolves R2 S3 endpoint & credentials from environment variables.
 */
export function resolveR2S3Config(env = process.env) {
	const accessKeyId = (env.PIKA_CLOUD_DEPLOY_R2_ACCESS_KEY_ID || env.R2_ACCESS_KEY_ID || env.AWS_ACCESS_KEY_ID || "").trim();
	const secretAccessKey = (
		env.PIKA_CLOUD_DEPLOY_R2_SECRET_ACCESS_KEY ||
		env.R2_SECRET_ACCESS_KEY ||
		env.AWS_SECRET_ACCESS_KEY ||
		""
	).trim();
	const accountId = (env.CLOUDFLARE_ACCOUNT_ID || "").trim();
	const explicitEndpoint = (env.PIKA_CLOUD_DEPLOY_R2_S3_ENDPOINT || env.R2_S3_ENDPOINT || "").trim();
	const endpoint = (explicitEndpoint || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : "")).replace(/\/+$/, "");

	if (!endpoint) {
		throw new Error("missing R2 S3 endpoint: set CLOUDFLARE_ACCOUNT_ID or PIKA_CLOUD_DEPLOY_R2_S3_ENDPOINT / R2_S3_ENDPOINT");
	}
	if (!accessKeyId || !secretAccessKey) {
		throw new Error(
			"missing R2 S3 API credentials: set PIKA_CLOUD_DEPLOY_R2_ACCESS_KEY_ID/PIKA_CLOUD_DEPLOY_R2_SECRET_ACCESS_KEY, R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY, or AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY",
		);
	}
	return { endpoint, accessKeyId, secretAccessKey, region: DEFAULT_REGION };
}

/**
 * Signs an S3 path-style HTTP request using AWS Signature Version 4 (`AWS4-HMAC-SHA256`).
 */
export function signAwsV4S3Request({
	method,
	endpoint,
	bucket,
	key,
	bodyBytes,
	extraHeaders = {},
	accessKeyId,
	secretAccessKey,
	region = DEFAULT_REGION,
	now = new Date(),
}) {
	const upperMethod = method.toUpperCase();
	const baseUrl = new URL(endpoint);
	const basePrefix = baseUrl.pathname.replace(/\/+$/, "");
	const canonicalUri = `${basePrefix}${buildS3ObjectPath(bucket, key)}`;
	const requestUrl = `${baseUrl.origin}${canonicalUri}`;

	const payloadHash = bodyBytes && bodyBytes.length > 0 ? sha256Hex(bodyBytes) : EMPTY_SHA256;
	const { amzDate, dateStamp } = formatAmzDate(now);

	const headerMap = new Map();
	headerMap.set("host", baseUrl.host);
	headerMap.set("x-amz-content-sha256", payloadHash);
	headerMap.set("x-amz-date", amzDate);
	for (const [rawName, rawVal] of Object.entries(extraHeaders)) {
		if (rawVal === undefined || rawVal === null || rawVal === "") continue;
		const lower = rawName.toLowerCase();
		const cleaned = String(rawVal).trim().replace(/\s+/g, " ");
		headerMap.set(lower, cleaned);
	}

	const sortedNames = [...headerMap.keys()].sort();
	const canonicalHeaders = sortedNames.map((name) => `${name}:${headerMap.get(name)}\n`).join("");
	const signedHeaders = sortedNames.join(";");
	const canonicalRequest = [
		upperMethod,
		canonicalUri,
		"", // canonical query string (none for object GET/PUT/DELETE)
		canonicalHeaders,
		signedHeaders,
		payloadHash,
	].join("\n");

	const credentialScope = `${dateStamp}/${region}/${DEFAULT_SERVICE}/aws4_request`;
	const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, sha256Hex(canonicalRequest)].join("\n");

	const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
	const kRegion = hmacSha256(kDate, region);
	const kService = hmacSha256(kRegion, DEFAULT_SERVICE);
	const kSigning = hmacSha256(kService, "aws4_request");
	const signature = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

	const headers = {};
	for (const [k, v] of headerMap.entries()) {
		if (k === "host") continue; // fetch sets Host from requestUrl
		headers[k] = v;
	}
	headers.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

	return { url: requestUrl, headers, payloadHash, amzDate, signedHeaders, signature, canonicalRequest };
}

/**
 * Extracts `<Code>...</Code>` from an S3 XML error body.
 */
export function extractS3XmlErrorCode(bodyText) {
	const match = /<Code>\s*([^<\s]+)\s*<\/Code>/i.exec(String(bodyText || ""));
	return match?.[1] ?? "";
}

function validateBucketAndKey(bucket, key) {
	if (!bucket || !/^[a-zA-Z0-9._-]+$/.test(bucket) || bucket.includes("..")) {
		throw new Error(`invalid R2 bucket name: '${bucket}'`);
	}
	if (!key || String(key).includes("..")) {
		throw new Error(`invalid R2 object key: '${key}'`);
	}
}

/**
 * Reads an object from R2 via the S3-compatible endpoint.
 * Returns `{ status: "found" | "missing" | "error", etag, body, error }`.
 */
export async function r2S3Get({ bucket, key, config, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS }) {
	validateBucketAndKey(bucket, key);
	const signed = signAwsV4S3Request({
		method: "GET",
		endpoint: config.endpoint,
		bucket,
		key,
		accessKeyId: config.accessKeyId,
		secretAccessKey: config.secretAccessKey,
		region: config.region,
	});
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(new Error(`R2 S3 GET timed out after ${timeoutMs}ms`)), timeoutMs);
	try {
		const resp = await fetchImpl(signed.url, {
			method: "GET",
			headers: { ...signed.headers, "accept-encoding": "identity" },
			signal: ac.signal,
		});
		const body = await resp.text();
		if (resp.status === 200) {
			return {
				status: "found",
				etag: normalizeEtag(resp.headers.get("etag") ?? ""),
				body,
				error: "",
			};
		}
		if (resp.status === 404) {
			const xmlCode = extractS3XmlErrorCode(body);
			if (xmlCode === "NoSuchKey") {
				return { status: "missing", etag: "", body: "", error: "" };
			}
			return {
				status: "error",
				etag: "",
				body: "",
				error: `HTTP 404 without S3 NoSuchKey (code=${xmlCode || "<none>"}, body=${body.trim().slice(0, 200)})`,
			};
		}
		const xmlCode = extractS3XmlErrorCode(body);
		return {
			status: "error",
			etag: "",
			body: "",
			error: `HTTP ${resp.status}${xmlCode ? ` ${xmlCode}` : ""} (body=${body.trim().slice(0, 200)})`,
		};
	} catch (err) {
		return {
			status: "error",
			etag: "",
			body: "",
			error: `network failure reading R2 S3 object '${bucket}/${key}': ${err instanceof Error ? err.message : String(err)}`,
		};
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Conditionally writes an object to R2 via the S3-compatible endpoint (`PutObject` with
 * `If-None-Match: *` for `mode === "create"` or `If-Match: "<etag>"` for `mode === "match"`).
 * Returns `{ status: "ok" | "precondition_failed" | "error", etag, error }`.
 */
export async function r2S3PutConditional({
	bucket,
	key,
	bodyBytes,
	mode,
	etag = "",
	contentType = "application/json",
	config,
	fetchImpl = fetch,
	timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
	validateBucketAndKey(bucket, key);
	const extraHeaders = { "content-type": contentType };
	if (mode === "create") {
		extraHeaders["if-none-match"] = "*";
	} else if (mode === "match") {
		const norm = normalizeEtag(etag);
		if (!norm) {
			return {
				status: "error",
				etag: "",
				error: `missing ETag for conditional If-Match PUT on '${bucket}/${key}'`,
			};
		}
		extraHeaders["if-match"] = norm;
	} else {
		return { status: "error", etag: "", error: `invalid conditional mode '${mode}'` };
	}

	const payload = Buffer.isBuffer(bodyBytes) ? bodyBytes : Buffer.from(bodyBytes, "utf8");
	const signed = signAwsV4S3Request({
		method: "PUT",
		endpoint: config.endpoint,
		bucket,
		key,
		bodyBytes: payload,
		extraHeaders,
		accessKeyId: config.accessKeyId,
		secretAccessKey: config.secretAccessKey,
		region: config.region,
	});
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(new Error(`R2 S3 PUT timed out after ${timeoutMs}ms`)), timeoutMs);
	try {
		const resp = await fetchImpl(signed.url, {
			method: "PUT",
			headers: signed.headers,
			body: payload,
			signal: ac.signal,
		});
		const respBody = await resp.text();
		if (resp.status === 412) {
			const xmlCode = extractS3XmlErrorCode(respBody);
			return {
				status: "precondition_failed",
				etag: "",
				error: `HTTP 412 Precondition Failed (${xmlCode || "PreconditionFailed"}: ${respBody.trim().slice(0, 200)})`,
			};
		}
		if (resp.status === 200 || resp.status === 201 || resp.status === 204) {
			const respEtag = normalizeEtag(resp.headers.get("etag") ?? "");
			return { status: "ok", etag: respEtag, error: "" };
		}
		const xmlCode = extractS3XmlErrorCode(respBody);
		return {
			status: "error",
			etag: "",
			error: `HTTP ${resp.status}${xmlCode ? ` ${xmlCode}` : ""} (${respBody.trim().slice(0, 200)})`,
		};
	} catch (err) {
		return {
			status: "error",
			etag: "",
			error: `network failure writing R2 S3 object '${bucket}/${key}': ${err instanceof Error ? err.message : String(err)}`,
		};
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Unconditional S3 `DeleteObject` (used strictly for cleaning up temporary preflight probe keys;
 * lock/checkpoint release uses owner-fenced conditional `PUT If-Match` tombstones!).
 */
export async function r2S3Delete({ bucket, key, config, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS }) {
	validateBucketAndKey(bucket, key);
	const signed = signAwsV4S3Request({
		method: "DELETE",
		endpoint: config.endpoint,
		bucket,
		key,
		accessKeyId: config.accessKeyId,
		secretAccessKey: config.secretAccessKey,
		region: config.region,
	});
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(new Error(`R2 S3 DELETE timed out after ${timeoutMs}ms`)), timeoutMs);
	try {
		const resp = await fetchImpl(signed.url, {
			method: "DELETE",
			headers: signed.headers,
			signal: ac.signal,
		});
		const respBody = await resp.text();
		if (resp.status === 200 || resp.status === 204 || resp.status === 404) {
			return { status: "ok", error: "" };
		}
		return { status: "error", error: `HTTP ${resp.status} (${respBody.trim().slice(0, 200)})` };
	} catch (err) {
		return {
			status: "error",
			error: `network failure deleting R2 S3 object '${bucket}/${key}': ${err instanceof Error ? err.message : String(err)}`,
		};
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Live R2 S3 conditional-PUT preflight self-test:
 * Proves that the configured S3 endpoint atomically enforces BOTH `If-None-Match: *` (412 on duplicate)
 * and `If-Match: "<etag>"` (412 on stale ETag, 200 on matching ETag) and cleans up its temporary probe key.
 */
export async function runR2S3Preflight({ bucket, config, fetchImpl = fetch }) {
	const key = `_preflight/rfc010-r2-s3-cas-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.json`;
	const report = { ok: false, bucket, key, endpoint: config.endpoint, steps: {} };
	try {
		// 1. Create with If-None-Match: * using a >1 KiB JSON payload (above Cloudflare gzip threshold) -> expect ok + quoted ETag
		const pad = "x".repeat(1200);
		const s1 = await r2S3PutConditional({
			bucket,
			key,
			bodyBytes: JSON.stringify({ step: 1, pad }),
			mode: "create",
			config,
			fetchImpl,
		});
		report.steps.createIfNoneMatch = s1;
		if (s1.status !== "ok" || !s1.etag) {
			throw new Error(`step 1 (If-None-Match: * create) failed: ${JSON.stringify(s1)}`);
		}

		// 1b. GET immediately after PUT -> verifies GET ETag equals PUT ETag even for compressible JSON (>1 KiB)
		const s1Get = await r2S3Get({ bucket, key, config, fetchImpl });
		report.steps.getAfterCreate = { status: s1Get.status, etag: s1Get.etag };
		if (s1Get.status !== "found" || s1Get.etag !== s1.etag) {
			throw new Error(`step 1b (GET ETag parity) failed: put=${s1.etag} get=${JSON.stringify(s1Get)}`);
		}

		// 2. Duplicate create with If-None-Match: * -> MUST return precondition_failed (HTTP 412)!
		const s2 = await r2S3PutConditional({
			bucket,
			key,
			bodyBytes: JSON.stringify({ step: 2 }),
			mode: "create",
			config,
			fetchImpl,
		});
		report.steps.duplicateIfNoneMatch = s2;
		if (s2.status !== "precondition_failed") {
			throw new Error(`step 2 (duplicate If-None-Match: *) MUST return 412 precondition_failed, got: ${JSON.stringify(s2)}`);
		}

		// 3. Stale If-Match -> MUST return precondition_failed (HTTP 412)!
		const s3 = await r2S3PutConditional({
			bucket,
			key,
			bodyBytes: JSON.stringify({ step: 3 }),
			mode: "match",
			etag: '"00000000000000000000000000000000"',
			config,
			fetchImpl,
		});
		report.steps.staleIfMatch = s3;
		if (s3.status !== "precondition_failed") {
			throw new Error(`step 3 (stale If-Match) MUST return 412 precondition_failed, got: ${JSON.stringify(s3)}`);
		}

		// 4. Matching If-Match -> expect ok + updated ETag
		const s4 = await r2S3PutConditional({
			bucket,
			key,
			bodyBytes: JSON.stringify({ step: 4 }),
			mode: "match",
			etag: s1.etag,
			config,
			fetchImpl,
		});
		report.steps.matchingIfMatch = s4;
		if (s4.status !== "ok" || !s4.etag) {
			throw new Error(`step 4 (matching If-Match) failed: ${JSON.stringify(s4)}`);
		}

		// 5. GET verifies step 4 content & matching ETag
		const s5 = await r2S3Get({ bucket, key, config, fetchImpl });
		report.steps.getAfterMatch = { status: s5.status, etag: s5.etag, body: s5.body };
		if (s5.status !== "found" || s5.etag !== s4.etag || JSON.parse(s5.body).step !== 4) {
			throw new Error(`step 5 (GET verification) failed: ${JSON.stringify(s5)}`);
		}

		report.ok = true;
		return report;
	} finally {
		report.steps.cleanupDelete = await r2S3Delete({ bucket, key, config, fetchImpl });
	}
}

function parseCliArgs(argv) {
	const [cmd, ...rest] = argv;
	const opts = {};
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i];
		if (!arg.startsWith("--")) {
			throw new Error(`unexpected positional argument: ${arg}`);
		}
		const name = arg.slice(2);
		const val = rest[i + 1];
		if (val === undefined) throw new Error(`missing value for --${name}`);
		opts[name] = val;
		i += 1;
	}
	return { cmd, opts };
}

async function main() {
	const { cmd, opts } = parseCliArgs(process.argv.slice(2));
	const config = resolveR2S3Config(process.env);

	if (cmd === "get") {
		const res = await r2S3Get({ bucket: opts.bucket, key: opts.key, config });
		if (res.status === "found" && opts.out) {
			fs.writeFileSync(opts.out, res.body, { encoding: "utf8", mode: 0o600 });
		}
		if (opts.format === "lines") {
			const cleanErr = String(res.error || "").replace(/[\r\n]+/g, " ");
			const cleanEtag = String(res.etag || "").replace(/[\r\n]+/g, "");
			process.stdout.write(`${res.status}\n${cleanEtag}\n${cleanErr}\n`);
			return;
		}
		process.stdout.write(
			`${JSON.stringify({
				status: res.status,
				etag: res.etag,
				error: res.error,
				...(opts.out ? {} : { body: res.body }),
			})}\n`,
		);
		return;
	}

	if (cmd === "put-conditional") {
		if (!opts.in) throw new Error("put-conditional requires --in <file>");
		const bodyBytes = fs.readFileSync(opts.in);
		const res = await r2S3PutConditional({
			bucket: opts.bucket,
			key: opts.key,
			bodyBytes,
			mode: opts.mode,
			etag: opts.etag || "",
			config,
		});
		if (opts.format === "lines") {
			const cleanErr = String(res.error || "").replace(/[\r\n]+/g, " ");
			const cleanEtag = String(res.etag || "").replace(/[\r\n]+/g, "");
			process.stdout.write(`${res.status}\n${cleanEtag}\n${cleanErr}\n`);
			return;
		}
		process.stdout.write(`${JSON.stringify(res)}\n`);
		return;
	}

	if (cmd === "preflight") {
		const report = await runR2S3Preflight({ bucket: opts.bucket, config });
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		return;
	}

	throw new Error(`unknown subcommand '${cmd ?? ""}' (expected: get | put-conditional | preflight)`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
	main().catch((err) => {
		process.stderr.write(`r2-s3-cas: ${err instanceof Error ? err.message : String(err)}\n`);
		process.exit(1);
	});
}
