import { describe, expect, it, vi } from "vitest";
import { ApiError, authModeOf, PikaApi } from "../src/lib/api";
import { normalizeBase, readBasePath, withBase } from "../src/lib/base";
import { deviceLabel, deviceOptions, formatCountdown, isValidDeviceName, normalizePairingCode, shortUserAgent } from "../src/lib/devices";
import { jsonResponse } from "./support/workspace";

const okFetch = (body: unknown = { items: [] }) => vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse(body));

describe("base path", () => {
	it("normalizes values to a leading slash without a trailing one", () => {
		expect([undefined, "", "/", "/pika/", "pika", "/a/b//"].map(normalizeBase)).toEqual(["/", "/", "/", "/pika", "/pika", "/a/b"]);
	});
	it("reads the injected meta tag and defaults to /", () => {
		expect(readBasePath(document)).toBe("/");
		const meta = Object.assign(document.createElement("meta"), { name: "pika-base", content: "/pika/" });
		document.head.append(meta);
		try { expect(readBasePath(document)).toBe("/pika"); } finally { meta.remove(); }
	});
	it("joins paths under the base", () => {
		expect([withBase("/", "api/v1/facets"), withBase("/pika", "/api/v1/facets")]).toEqual(["/api/v1/facets", "/pika/api/v1/facets"]);
	});
});

describe("PikaApi", () => {
	it("prefixes every read route with the base path", async () => {
		const fetchImpl = okFetch();
		const api = new PikaApi("/pika", fetchImpl as unknown as typeof fetch);
		const reads: [() => Promise<unknown>, string][] = [
			[() => api.facets(), "facets"], [() => api.sessions({ device: "mini", root: true }, "c2", 50), "sessions?device=mini&root=true&cursor=c2&limit=50"],
			[() => api.session("abc/def"), "sessions/abc%2Fdef"], [() => api.turns("abc", undefined, 100), "sessions/abc/turns?limit=100"],
			[() => api.entries("abc", { from: 3, to: 9, limit: 200 }), "sessions/abc/entries?from=3&to=9&limit=200"],
			[() => api.modelRequest("r1"), "requests/r1"], [() => api.herderRuns(), "herder/runs"],
			[() => api.searchSessions({ q: "hello world" }), "search?q=hello+world&group=session&prefix=true"],
		];
		for (const [fn] of reads) await fn();
		expect(fetchImpl.mock.calls.map(([input]) => String(input))).toEqual(reads.map(([, p]) => `/pika/api/v1/${p}`));
		expect([api.exportUrl("abc"), api.rawEntryUrl("abc", 4)]).toEqual(["/pika/api/v1/sessions/abc/export", "/pika/api/v1/sessions/abc/entries/4/raw"]);
	});
	it("uses /api/v1 at the root base and omits root=false", async () => {
		const fetchImpl = okFetch();
		await new PikaApi("/", fetchImpl as unknown as typeof fetch).sessions({ root: false });
		expect(String(fetchImpl.mock.calls[0][0])).toBe("/api/v1/sessions");
	});
	it("sends the login password as JSON and keeps cookies same-origin", async () => {
		const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
		await new PikaApi("/pika", fetchImpl as unknown as typeof fetch).login("secret");
		const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
		expect([url, init.method, init.credentials, JSON.parse(String(init.body))]).toEqual(["/pika/api/v1/login", "POST", "same-origin", { password: "secret" }]);
	});
	it("sends state-changing device, pairing, and session calls as JSON POSTs, PATCHes, or DELETEs", async () => {
		const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 204 }));
		const api = new PikaApi("/pika", fetchImpl as unknown as typeof fetch);
		const cases: [() => Promise<unknown>, string, string?, unknown?][] = [
			[() => api.me(), "me"], [() => api.devices(), "devices"], [() => api.pairings(), "pairings"], [() => api.browserSessions(), "auth/sessions"],
			[() => api.approvePairing("K7QM-3XRP", { name: "studio", continues: null }), "pairings/K7QM-3XRP/approve", "POST", { name: "studio", continues: null }],
			[() => api.approvePairing("K7QM-3XRP", { name: "Studio Mac", continues: "my.mac" }), "pairings/K7QM-3XRP/approve", "POST", { name: "Studio Mac", continues: "my.mac" }],
			[() => api.denyPairing("K7QM-3XRP"), "pairings/K7QM-3XRP/deny", "POST", {}],
			[() => api.revokeDevice("my.mac"), "devices/my.mac", "DELETE"], [() => api.revokeDevice("a/b c?"), "devices/a%2Fb%20c%3F", "DELETE"],
			[() => api.renameDevice("4f1c2b9e-0d7a-4c3e-9b8f-2a6d5e1c0b7a", "Studio Mac"), "devices/4f1c2b9e-0d7a-4c3e-9b8f-2a6d5e1c0b7a", "PATCH", { name: "Studio Mac" }],
			[() => api.deleteBrowserSession("0123456789ab"), "auth/sessions/0123456789ab", "DELETE"],
			[() => api.revokeAllBrowserSessions(), "auth/sessions/revoke-all", "POST", {}], [() => api.logout(), "logout", "POST", {}],
		];
		for (const [fn] of cases) await fn();
		expect(fetchImpl.mock.calls.map(([input, init]) => [
			String(input), init?.method ?? "GET", init?.body === undefined ? undefined : JSON.parse(String(init.body)), (init?.headers as Record<string, string> | undefined)?.["Content-Type"],
		])).toEqual(cases.map(([, path, method = "GET", body]) => [`/pika/api/v1/${path}`, method, body, body === undefined ? undefined : "application/json"]));
	});
	it("reads a 429's wait from the body, or from Retry-After", async () => {
		const limited = (body: unknown, headers: Record<string, string> = {}) => new PikaApi("/", (async () => new Response(JSON.stringify(body), { status: 429, headers })) as typeof fetch);
		const fromBody = await limited({ error: "too_many_attempts", retryAfter: 120 }).login("x").catch((e: unknown) => e);
		const fromHeader = await limited({ error: "too_many_attempts" }, { "Retry-After": "30" }).login("x").catch((e: unknown) => e);
		expect(fromBody).toBeInstanceOf(ApiError);
		expect([fromBody, (fromHeader as ApiError).retryAfter]).toEqual([expect.objectContaining({ message: "too_many_attempts", retryAfter: 120 }), 30]);
	});
	it("derives the auth mode for servers that predate it", () => {
		expect([
			authModeOf({ authenticated: true, passwordRequired: false, authMode: "proxy" }), authModeOf({ authenticated: false, passwordRequired: true }),
			authModeOf({ authenticated: true, passwordRequired: false }), authModeOf(undefined),
		]).toEqual(["proxy", "password", "none", undefined]);
	});
	it("throws ApiError with the status and server error", async () => {
		const error = await new PikaApi("/", (async () => jsonResponse({ error: "not found" }, 404)) as typeof fetch).session("missing").catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ApiError);
		expect(error).toMatchObject({ status: 404, message: "not found" });
	});
});

describe("device helpers", () => {
	it("matches pairing codes case-insensitively, with or without the hyphen", () => {
		for (const code of ["k7qm-3xrp", "K7QM3XRP", " k7qm 3xrp "]) expect(normalizePairingCode(code)).toBe("K7QM3XRP");
	});
	it("checks device names like the server", () => {
		for (const ok of ["mini.lan_2-a", "Minhu's MacBook Pro", "工作站 ☕", "  padded  ", "x".repeat(64), ` ${"x".repeat(64)} `, "😀".repeat(64)]) expect(isValidDeviceName(ok), JSON.stringify(ok)).toBe(true);
		for (const bad of ["", "   ", "x".repeat(65), "😀".repeat(65), "a\tb", "a\nb", "a\u0000b", "a\u007fb", "a\u0085b", "a\u2028b", "a\u2029b", "a\ud800b"]) expect(isValidDeviceName(bad), JSON.stringify(bad)).toBe(false);
	});
	it("labels devices by name, else by id", () => {
		expect([deviceLabel({ device: "4f1c2b9e-0d7a", deviceName: "Studio" }), deviceLabel({ device: "mini" }), deviceLabel({ device: "mini", deviceName: "" })]).toEqual(["Studio", "mini", "mini"]);
	});
	it("disambiguates devices that share a name with the start of their ids", () => {
		expect(deviceOptions([
			{ id: "4f1c2b9e-0d7a-4c3e-9b8f-2a6d5e1c0b7a", name: "MacBook" }, { id: "mini", name: "mini" }, { id: "9a8b7c6d-1111-4222-8333-444455556666", name: "MacBook" },
		])).toEqual([
			{ value: "4f1c2b9e-0d7a-4c3e-9b8f-2a6d5e1c0b7a", label: "MacBook (4f1c2b9e)" }, { value: "mini", label: "mini" }, { value: "9a8b7c6d-1111-4222-8333-444455556666", label: "MacBook (9a8b7c6d)" },
		]);
	});
	it("formats countdowns as m:ss", () => {
		expect([formatCountdown(600_000), formatCountdown(61_500), formatCountdown(-5)]).toEqual(["10:00", "1:02", "0:00"]);
	});
	it("shortens user agents", () => {
		for (const [ua, expected] of [
			["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36", "Chrome 141 on macOS"],
			["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0", "Edge 141 on Windows"],
			["Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1", "Safari 18 on iOS"],
			["Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Mobile Safari/537.36", "Chrome 141 on Android"],
			["curl/8.7.1", "curl 8"], [undefined, "Unknown browser"],
		] as const) expect(shortUserAgent(ua)).toBe(expected);
		expect(shortUserAgent("x".repeat(80))).toHaveLength(48);
	});
});
