import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { isExcluded, loadConfig } from "../config.ts";
import { statusText } from "../index.ts";

let dir: string;
let file: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "pi-pika-config-")); file = join(dir, "pika.json"); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
const write = (v: unknown) => writeFile(file, typeof v === "string" ? v : JSON.stringify(v));
const load = (env: Record<string, string> = {}) => loadConfig(dir, env);
const parseErr = () => ({ enabled: false, reason: `cannot parse ${file} as JSON; fix or remove it`, file, unreadable: true });

it("reads pika.json, lets PIKA_URL and PIKA_TOKEN override it, and always honors PIKA_DISABLED=1", async () => {
	expect(load()).toMatchObject({ enabled: false, reason: expect.stringMatching(/no server url and token/) });
	await write({ url: "http://files/pika/", token: "file-token", exclude: ["/secret", 3] });
	expect([load(), load({ PIKA_URL: "https://env/pika", PIKA_TOKEN: "env-token" }), load({ PIKA_DISABLED: "1" })]).toEqual([
		{ enabled: true, file, config: { url: "http://files/pika", token: "file-token", exclude: ["/secret"] } },
		expect.objectContaining({ enabled: true, config: { url: "https://env/pika", token: "env-token", exclude: ["/secret"] } }),
		expect.objectContaining({ enabled: false, reason: "PIKA_DISABLED=1 is set" }),
	]);
	await write({ url: "http://files/pika", token: "t", enabled: false });
	expect(load({ PIKA_URL: "http://env", PIKA_TOKEN: "t" })).toMatchObject({ enabled: false, reason: expect.stringMatching(/"enabled" is false/) });
	await write({ url: "ftp://files", token: "t" }); expect(load()).toMatchObject({ enabled: false, reason: expect.stringMatching(/invalid server url/) });
	await write("{"); expect(load()).toEqual(parseErr());
});

it("rejects a server url with credentials, a query, or a fragment, without repeating it", async () => {
	await write({ url: "https://alice:hunter2@pika.example.com", token: "t" });
	const [fromFile, fromEnv] = [load(), load({ PIKA_URL: "http://bob:s3cret@127.0.0.1:17171" })];
	expect([fromFile, fromEnv, load({ PIKA_URL: "https://pika.example.com/?x=1" }), load({ PIKA_URL: "https://Pika.Example.com:443/pika//" })]).toEqual([
		{ enabled: false, reason: `invalid server url in ${file}: the server URL must not contain credentials`, file },
		{ enabled: false, reason: "invalid server url in PIKA_URL: the server URL must not contain credentials", file },
		expect.objectContaining({ enabled: false, reason: "invalid server url in PIKA_URL: the server URL must not have a query or fragment" }),
		expect.objectContaining({ enabled: true, config: expect.objectContaining({ url: "https://Pika.Example.com:443/pika" }) }),
	]);
	for (const r of [fromFile, fromEnv]) expect(JSON.stringify(r)).not.toMatch(/hunter2|s3cret|alice|bob/);
	await write(`{ "token": "pika_secret" `);
	expect(load()).toEqual(parseErr());
});

it("omits unvalidated urls on disabled results and keeps only validated normalized urls", async () => {
	const [leak, uncfg] = [/dummy-pass-1|dummy-query-1|dummy-frag-1|dummy-mistyped-secret-1|testuser/, `no server url and token configured (${file}, PIKA_URL, PIKA_TOKEN)`];
	for (const badUrl of [
		"https://testuser:dummy-pass-1@pika.example.com/pika", "https://pika.example.com/pika?token=dummy-query-1",
		"https://pika.example.com/pika#dummy-frag-1", "ftp://pika.example.com/pika", "dummy-mistyped-secret-1",
	]) {
		for (const [cfg, env, expected] of [
			[{ url: badUrl, token: "t" }, { PIKA_DISABLED: "1" }, { enabled: false, reason: "PIKA_DISABLED=1 is set", file }],
			[{ url: badUrl, token: "t" }, { PIKA_DISABLED: "1", PIKA_URL: badUrl }, { enabled: false, reason: "PIKA_DISABLED=1 is set", file }],
			[{ url: badUrl, token: "t", enabled: false }, {}, { enabled: false, reason: `"enabled" is false in ${file}`, file }],
			[{ url: badUrl, token: "t", enabled: false }, { PIKA_URL: badUrl }, { enabled: false, reason: `"enabled" is false in ${file}`, file }],
			[{ url: badUrl }, {}, { enabled: false, reason: uncfg, file, unconfigured: true }],
			[undefined, { PIKA_URL: badUrl }, { enabled: false, reason: uncfg, file, unconfigured: true }],
		] as [unknown, Record<string, string>, Record<string, unknown>][]) {
			if (cfg === undefined) await rm(file, { force: true }); else await write(cfg);
			const res = load(env);
			expect([res, "url" in res]).toEqual([expected, false]);
			expect(JSON.stringify(res)).not.toMatch(leak);
			expect(statusText(res, false, undefined, undefined)).not.toMatch(leak);
		}
	}
	await write({ url: "https://pika.example.com/pika///", enabled: false });
	expect([load(), load({ PIKA_DISABLED: "1" })]).toEqual([
		{ enabled: false, reason: `"enabled" is false in ${file}`, file, url: "https://pika.example.com/pika" },
		{ enabled: false, reason: "PIKA_DISABLED=1 is set", file, url: "https://pika.example.com/pika" },
	]);
	await write({ url: "https://pika.example.com/pika/" });
	expect(load()).toEqual({ enabled: false, reason: uncfg, file, url: "https://pika.example.com/pika", unconfigured: true });
});

it("returns a fixed parse-failure reason for malformed pika.json without leaking parser excerpts or secrets", async () => {
	const dummy = "unquoted_dummy_secret_value";
	for (const malformed of [`{"token": ${dummy}}`, `{"url": "https://pika.example.com", "token": "${dummy}" `, dummy]) {
		await write(malformed); const res = load();
		expect(res).toEqual(parseErr());
		expect(res.enabled ? "" : res.reason).not.toContain(dummy); expect(JSON.stringify(res)).not.toContain(dummy);
	}
	await rm(file); await mkdir(file);
	expect(load()).toEqual({ enabled: false, reason: `cannot read ${file} (EISDIR)`, file, unreadable: true });
});

it("excludes cwd prefixes, globs, relative paths, ~ paths, and **/ at any depth, and explains /pika status", () => {
	const start = process.cwd();
	for (const [cwd, patterns, expected] of [
		["/work/secret", ["/work/secret"], true], ["/work/secret/app", ["/work/secret/"], true], ["/work/secrets", ["/work/secret"], false],
		[join(homedir(), "private", "x"), ["~/private"], true], ["/work/client-a/app", ["/work/client-*"], true], ["/work/client-a/app", ["/work/*/app"], true],
		["/work/other/app", ["/work/client-*"], false], ["/a/b/c/d", ["/a/**/d"], true], ["/work/app", [], false],
		[join(start, "scratch", "a"), ["scratch"], true], [join(start, "scratch", "a", "b"), ["scratch/*"], true],
		[join(start, "scratch"), ["scratch/*"], false], [join(start, "other", "scratch", "a"), ["scratch/*"], false],
		[join(start, "tmp-1"), ["./tmp-*"], true], [join(homedir(), "x", "a", "b"), ["~/x/*"], true], [join(homedir(), "y", "a"), ["~/x/*"], false],
		["/srv/deep/down/secret", ["**/secret"], true], ["/srv/deep/secret/app", ["**/secret"], true], ["/srv/deep/secretive", ["**/secret"], false],
		["/srv/client-a/app", ["/srv/client-*/app"], true], ["/srv/client-a/web", ["/srv/client-*/app"], false],
	] as [string, string[], boolean][]) expect(isExcluded(cwd, patterns)).toBe(expected);
	expect([
		statusText({ enabled: false, reason: "PIKA_DISABLED=1 is set", file: "/x/pika.json" }, false, undefined, undefined),
		statusText({ enabled: true, file: "/x/pika.json", config: { url: "http://h/pika", token: "t", exclude: [] } }, true, "abc", "/w is excluded"),
	]).toEqual(["pika is disabled: PIKA_DISABLED=1 is set.", expect.stringContaining("This session: not captured, /w is excluded")]);
});
