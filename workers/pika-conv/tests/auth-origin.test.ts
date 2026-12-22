import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
	buildAuthStatus,
	buildEdgeInternalUrl,
	buildHmacSigningInput,
	HEADER_KEY_ID,
	HEADER_PROTO,
	HEADER_TIMESTAMP,
	HEADER_TOKEN,
	normalizeBasePath,
	secretFingerprint,
	signCloudConvHeaders,
	verifyCloudConvRequest,
} from "../src/auth.ts";
import { createControlledFetch, validateCloudHttpsOrigin } from "../src/origin.ts";
import type { Env } from "../src/types.ts";

const typedEnv = env as unknown as Env;

describe("Auth, HMAC, BasePath, Origin Validation, and Worker Entrypoint", () => {
	it("normalizes base paths identically to Rust ui::normalize_base and builds Edge internal URLs", () => {
		expect(normalizeBasePath(undefined)).toBe("");
		expect(normalizeBasePath("")).toBe("");
		expect(normalizeBasePath("/")).toBe("");
		expect(normalizeBasePath("///")).toBe("");
		expect(normalizeBasePath("/pika/")).toBe("/pika");
		expect(normalizeBasePath("pika/")).toBe("/pika");
		expect(normalizeBasePath("/nested/pika///")).toBe("/nested/pika");

		expect(buildEdgeInternalUrl("", "alice", "/__internal/cloud-conv/config")).toBe(
			"https://pika-edge.internal/u/alice/__internal/cloud-conv/config",
		);
		expect(buildEdgeInternalUrl("/pika/", "user-1", "/__internal/cloud-conv/config", "conversationId=cc_1234")).toBe(
			"https://pika-edge.internal/pika/u/user-1/__internal/cloud-conv/config?conversationId=cc_1234",
		);
		// Rejects '%' UIDs cleanly
		expect(() => buildEdgeInternalUrl("", "bad%20uid", "/__internal/cloud-conv/config")).toThrow();
	});

	it("computes exact UTF-8-byte-length-prefixed HMAC and verifies dual-secret rotation + skew + scope", async () => {
		const uid = "用户-α"; // multi-byte UTF-8: 10 bytes, 4 code units
		const convId = "cc_test_conv_0001";
		const scopeExtra = "nonce-é"; // 8 UTF-8 bytes, 7 code units
		const signing = buildHmacSigningInput({
			dir: "e2c",
			keyId: "primary",
			timestampMs: 1_700_000_000_000,
			uid,
			convId,
			method: "post",
			relPath: "/__internal/init/",
			scopeExtra,
		});
		expect(signing).toBe(
			[
				"pika-cloud-conv/v1",
				"e2c",
				"primary",
				"1700000000000",
				"9:用户-α",
				`17:${convId}`,
				"POST",
				"/__internal/init",
				"8:nonce-é",
			].join("\n"),
		);

		const dualEnv: Env = {
			...typedEnv,
			PIKA_CLOUD_CONV_SECRET: "primary-secret-value",
			PIKA_CLOUD_CONV_SECRET_NEXT: "next-secret-value",
			PIKA_CLOUD_CONV_SEND_KEY: "next",
		};
		const nowMs = 1_700_000_100_000;
		const headers = await signCloudConvHeaders(dualEnv, {
			dir: "e2c",
			uid,
			convId,
			method: "POST",
			relPath: "/__internal/init",
			scopeExtra,
			nowMs,
		});
		expect(headers[HEADER_KEY_ID]).toBe("next");
		expect(headers[HEADER_PROTO]).toBe("1");

		const req = new Request("https://pika-conv.internal/test", { method: "POST", headers });
		const ok = await verifyCloudConvRequest(req, dualEnv, {
			dir: "e2c",
			uid,
			convId,
			relPath: "/__internal/init",
			requireScopeExtra: true,
			nowMs: nowMs + 299_000,
		});
		expect(ok.ok).toBe(true);

		// Out of ±300s skew window -> 401
		const expired = await verifyCloudConvRequest(req, dualEnv, {
			dir: "e2c",
			uid,
			convId,
			relPath: "/__internal/init",
			nowMs: nowMs + 301_000,
		});
		expect(expired).toMatchObject({ ok: false, status: 401, code: "unauthorized" });

		// Wrong protocol version -> 400
		const badProtoHeaders = new Headers(headers);
		badProtoHeaders.set(HEADER_PROTO, "2");
		const badProto = await verifyCloudConvRequest(
			new Request("https://pika-conv.internal/test", { method: "POST", headers: badProtoHeaders }),
			dualEnv,
			{ dir: "e2c", uid, convId, relPath: "/__internal/init", nowMs },
		);
		expect(badProto).toMatchObject({ ok: false, status: 400, code: "unsupported_protocol_version" });

		// Live fingerprints
		const status = await buildAuthStatus(dualEnv);
		expect(status.primaryFp).toBe(await secretFingerprint("primary-secret-value"));
		expect(status.nextFp).toBe(await secretFingerprint("next-secret-value"));
		expect(status.primaryFp).toHaveLength(12);
		expect(status.nextFp).toHaveLength(12);
		expect(status.sendKey).toBe("next");
		expect(status.proto).toBe("1");
	});

	it("strictly validates outbound HTTPS origins and rejects redirects", async () => {
		expect(validateCloudHttpsOrigin("https://api.magpie.example.com/v1").ok).toBe(true);
		expect(validateCloudHttpsOrigin("https://api.openai.com:443/v1").ok).toBe(true);

		const badUrls = [
			"",
			"http://api.example.com/v1",
			"https://localhost/v1",
			"https://sub.localhost/v1",
			"https://service.local/v1",
			"https://pika-edge.internal/v1",
			"https://intranet/v1",
			"https://127.0.0.1/v1",
			"https://169.254.169.254/latest",
			"https://10.0.0.1/v1",
			"https://2130706433/v1",
			"https://0x7f000001/v1",
			"https://[::1]/v1",
			"https://[fe80::1]/v1",
			"https://user:pass@api.example.com/v1",
			"https://api.example.com:8443/v1",
			"https://api.example.com:80/v1",
			"https://api.example.com./v1",
			"https://api.example.com/v1\n",
		];
		for (const u of badUrls) {
			expect(validateCloudHttpsOrigin(u).ok, `expected rejection for ${u}`).toBe(false);
		}

		// Controlled fetch enforces redirect: "error" AND rejects 3xx status even if mock returns 302
		let capturedInit: RequestInit | undefined;
		const mockFetch: typeof fetch = async (_input, init) => {
			capturedInit = init;
			return new Response(null, { status: 302, headers: { location: "https://evil.example.com" } });
		};
		const controlled = createControlledFetch(mockFetch);
		await expect(controlled("https://api.example.com/v1/models")).rejects.toThrow("upstream_redirect_rejected");
		expect(capturedInit?.redirect).toBe("error");
		await expect(controlled("http://api.example.com/v1/models")).rejects.toThrow("Blocked outbound URL");
	});

	it("enforces GET /__internal/auth-status HMAC, Content-Encoding 415, and 3 MiB streaming cap on Worker fetch", async () => {
		// Unauthenticated -> 400 (missing proto) or 401 (bad token)
		const unauth = await SELF.fetch("https://pika-conv.internal/__internal/auth-status");
		expect(unauth.status).toBe(400);

		const authHeaders = await signCloudConvHeaders(typedEnv, {
			dir: "e2c",
			uid: "",
			convId: "",
			method: "GET",
			relPath: "/__internal/auth-status",
		});
		const okResp = await SELF.fetch("https://pika-conv.internal/__internal/auth-status", {
			method: "GET",
			headers: authHeaders,
		});
		expect(okResp.status).toBe(200);
		const authJson = (await okResp.json()) as { primaryFp: string; sendKey: string; proto: string };
		expect(authJson.proto).toBe("1");
		expect(authJson.sendKey).toBe("primary");
		expect(authJson.primaryFp).toHaveLength(12);

		// Wrong token -> 401
		const badTokenHeaders = { ...authHeaders, [HEADER_TOKEN]: "0".repeat(64) };
		const denied = await SELF.fetch("https://pika-conv.internal/__internal/auth-status", {
			headers: badTokenHeaders,
		});
		expect(denied.status).toBe(401);

		// Content-Encoding -> 415
		const msgPath = "/messages";
		const msgHeaders = await signCloudConvHeaders(typedEnv, {
			dir: "e2c",
			uid: "default",
			convId: "cc_worker_test_01",
			method: "POST",
			relPath: msgPath,
		});
		const encodedResp = await SELF.fetch(
			"https://pika-conv.internal/u/default/conversations/cc_worker_test_01/messages",
			{
				method: "POST",
				headers: { ...msgHeaders, "content-encoding": "gzip", "content-type": "application/json" },
				body: "{}",
			},
		);
		expect(encodedResp.status).toBe(415);

		// Streaming > 3 MiB body (without Content-Length) rejected with 413 BEFORE JSON.parse
		const bigStream = new ReadableStream<Uint8Array>({
			start(controller) {
				const chunk = new Uint8Array(512 * 1024).fill(97); // 'a'
				for (let i = 0; i < 7; i++) controller.enqueue(chunk); // 3.5 MiB
				controller.close();
			},
		});
		const oversizedResp = await SELF.fetch(
			"https://pika-conv.internal/u/default/conversations/cc_worker_test_01/messages",
			{
				method: "POST",
				headers: { ...msgHeaders, "content-type": "application/json" },
				body: bigStream,
			},
		);
		expect(oversizedResp.status).toBe(413);

		// Invalid timestamp -> 401
		const badTsHeaders = { ...msgHeaders, [HEADER_TIMESTAMP]: "not-a-number" };
		const badTsResp = await SELF.fetch(
			"https://pika-conv.internal/u/default/conversations/cc_worker_test_01/messages",
			{
				method: "POST",
				headers: badTsHeaders,
				body: "{}",
			},
		);
		expect(badTsResp.status).toBe(401);
	});
});
