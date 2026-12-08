import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type RuntimeHostConfig, setHostConfig } from "../../runtime-registry.ts";
import { isExcluded, loadConfig } from "../config.ts";
import { statusText } from "../index.ts";

beforeEach(() => { setHostConfig(undefined); });
afterEach(() => { setHostConfig(undefined); });

const load = (env: Record<string, string> = {}) => loadConfig(env);

it("loads strictly from host-config and always honors PIKA_DISABLED=1", () => {
	expect(load()).toEqual({ enabled: false, reason: "no host-config provided by pika-node", unconfigured: true });
	expect(load({ PIKA_URL: "https://env/pika", PIKA_TOKEN: "env-token" })).toEqual({
		enabled: false, reason: "no host-config provided by pika-node", unconfigured: true,
	});
	expect(load({ PIKA_DISABLED: "1" })).toEqual({ enabled: false, reason: "PIKA_DISABLED=1 is set" });

	setHostConfig({ url: "http://files/pika/", token: "host-token", exclude: ["/secret", 3 as unknown as string] });
	expect([load(), load({ PIKA_DISABLED: "1" })]).toEqual([
		{ enabled: true, config: { url: "http://files/pika", token: "host-token", exclude: ["/secret"] } },
		{ enabled: false, reason: "PIKA_DISABLED=1 is set", url: "http://files/pika" },
	]);

	setHostConfig({ url: "http://files/pika", token: "t", disabled: true });
	expect(load()).toEqual({ enabled: false, reason: "disabled by host-config", url: "http://files/pika" });

	setHostConfig({ url: "ftp://files", token: "t" });
	expect(load()).toMatchObject({ enabled: false, reason: expect.stringMatching(/invalid server url in host-config/) });
});

it("rejects a server url with credentials, a query, or a fragment, without repeating it", () => {
	setHostConfig({ url: "https://alice:hunter2@pika.example.com", token: "t" });
	const withCreds = load();
	setHostConfig({ url: "https://pika.example.com/?x=1", token: "t" });
	const withQuery = load();
	setHostConfig({ url: "https://Pika.Example.com:443/pika//", token: "t" });
	const normalized = load();
	expect([withCreds, withQuery, normalized]).toEqual([
		{ enabled: false, reason: "invalid server url in host-config: the server URL must not contain credentials" },
		{ enabled: false, reason: "invalid server url in host-config: the server URL must not have a query or fragment" },
		{ enabled: true, config: { url: "https://pika.example.com/pika", token: "t", exclude: [] } },
	]);
	expect(JSON.stringify(withCreds)).not.toMatch(/hunter2|alice/);
});

it("omits unvalidated urls on disabled results and keeps only validated normalized urls", () => {
	const [leak, uncfg] = [/dummy-pass-1|dummy-query-1|dummy-frag-1|dummy-mistyped-secret-1|testuser/, "no server url and token configured in host-config"];
	for (const badUrl of [
		"https://testuser:dummy-pass-1@pika.example.com/pika", "https://pika.example.com/pika?token=dummy-query-1",
		"https://pika.example.com/pika#dummy-frag-1", "ftp://pika.example.com/pika", "dummy-mistyped-secret-1",
	]) {
		for (const [cfg, env, expected] of [
			[{ url: badUrl, token: "t" }, { PIKA_DISABLED: "1" }, { enabled: false, reason: "PIKA_DISABLED=1 is set" }],
			[{ url: badUrl, token: "t", disabled: true }, {}, { enabled: false, reason: "disabled by host-config" }],
			[{ url: badUrl }, {}, { enabled: false, reason: uncfg, unconfigured: true }],
		] as [RuntimeHostConfig, Record<string, string>, Record<string, unknown>][]) {
			setHostConfig(cfg);
			const res = load(env);
			expect([res, "url" in res]).toEqual([expected, false]);
			expect(JSON.stringify(res)).not.toMatch(leak);
			expect(statusText(res, false, undefined, undefined)).not.toMatch(leak);
		}
	}
	setHostConfig({ url: "https://pika.example.com/pika///", disabled: true });
	expect([load(), load({ PIKA_DISABLED: "1" })]).toEqual([
		{ enabled: false, reason: "disabled by host-config", url: "https://pika.example.com/pika" },
		{ enabled: false, reason: "PIKA_DISABLED=1 is set", url: "https://pika.example.com/pika" },
	]);
	setHostConfig({ url: "https://pika.example.com/pika/" });
	expect(load()).toEqual({ enabled: false, reason: uncfg, url: "https://pika.example.com/pika", unconfigured: true });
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
		statusText({ enabled: false, reason: "PIKA_DISABLED=1 is set" }, false, undefined, undefined),
		statusText({ enabled: true, config: { url: "http://h/pika", token: "t", exclude: [] } }, true, "abc", "/w is excluded"),
	]).toEqual(["pika is disabled: PIKA_DISABLED=1 is set.", expect.stringContaining("This session: not captured, /w is excluded")]);
});
