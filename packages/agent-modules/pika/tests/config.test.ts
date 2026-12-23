import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { type AgentHostConfig, createAgentHostContext, type DaemonIpcBridge } from "../../host-context.ts";
import { isExcluded, loadConfig } from "../config.ts";
import { statusText } from "../index.ts";

const FAKE_DAEMON: DaemonIpcBridge = {
	agentHttp: async () => ({ ok: false, status: 404 }),
};

const hostWith = (config: AgentHostConfig = {}, withDaemon = true) =>
	createAgentHostContext({ config, ...(withDaemon ? { daemon: FAKE_DAEMON } : {}) });

it("loads strictly from AgentHostContext (zero tokens) and always honors PIKA_DISABLED=1", () => {
	expect(loadConfig(undefined, {})).toEqual({ enabled: false, reason: "no daemon IPC bridge provided by pika-node", unconfigured: true });
	expect(loadConfig(undefined, { PIKA_URL: "https://env/pika", PIKA_TOKEN: "env-token" })).toEqual({
		enabled: false, reason: "no daemon IPC bridge provided by pika-node", unconfigured: true,
	});
	expect(loadConfig(undefined, { PIKA_DISABLED: "1" })).toEqual({ enabled: false, reason: "PIKA_DISABLED=1 is set" });

	const host = hostWith({ serverUrl: "http://files/pika/", exclude: ["/secret", 3 as unknown as string] });
	expect([loadConfig(host, {}), loadConfig(host, { PIKA_DISABLED: "1" })]).toEqual([
		{ enabled: true, config: { serverUrl: "http://files/pika", exclude: ["/secret"] } },
		{ enabled: false, reason: "PIKA_DISABLED=1 is set", serverUrl: "http://files/pika" },
	]);

	expect(loadConfig(hostWith({ serverUrl: "http://files/pika", disabled: true }), {})).toEqual({
		enabled: false, reason: "disabled by host-config", serverUrl: "http://files/pika",
	});

	expect(loadConfig(hostWith({ serverUrl: "ftp://files" }), {})).toMatchObject({
		enabled: false, reason: expect.stringMatching(/invalid server url in host-config/),
	});
});

it("rejects a server url with credentials, a query, or a fragment, without repeating it", () => {
	const withCreds = loadConfig(hostWith({ serverUrl: "https://alice:hunter2@pika.example.com" }), {});
	const withQuery = loadConfig(hostWith({ serverUrl: "https://pika.example.com/?x=1" }), {});
	const normalized = loadConfig(hostWith({ serverUrl: "https://Pika.Example.com:443/pika//" }), {});
	expect([withCreds, withQuery, normalized]).toEqual([
		{ enabled: false, reason: "invalid server url in host-config: the server URL must not contain credentials" },
		{ enabled: false, reason: "invalid server url in host-config: the server URL must not have a query or fragment" },
		{ enabled: true, config: { serverUrl: "https://pika.example.com/pika", exclude: [] } },
	]);
	expect(JSON.stringify(withCreds)).not.toMatch(/hunter2|alice/);
});

it("omits unvalidated urls on disabled results and keeps only validated normalized urls", () => {
	const leak = /dummy-pass-1|dummy-query-1|dummy-frag-1|dummy-mistyped-secret-1|testuser/;
	const uncfg = "no daemon IPC bridge provided by pika-node";
	for (const badUrl of [
		"https://testuser:dummy-pass-1@pika.example.com/pika", "https://pika.example.com/pika?token=dummy-query-1",
		"https://pika.example.com/pika#dummy-frag-1", "ftp://pika.example.com/pika", "dummy-mistyped-secret-1",
	]) {
		for (const [cfg, withDaemon, env, expected] of [
			[{ serverUrl: badUrl }, true, { PIKA_DISABLED: "1" }, { enabled: false, reason: "PIKA_DISABLED=1 is set" }],
			[{ serverUrl: badUrl, disabled: true }, true, {}, { enabled: false, reason: "disabled by host-config" }],
			[{ serverUrl: badUrl }, false, {}, { enabled: false, reason: expect.stringMatching(/invalid server url/) }],
		] as [AgentHostConfig, boolean, Record<string, string>, Record<string, unknown>][]) {
			const res = loadConfig(hostWith(cfg, withDaemon), env);
			expect([res, "serverUrl" in res]).toEqual([expected, false]);
			expect(JSON.stringify(res)).not.toMatch(leak);
			expect(statusText(res, false, undefined, undefined)).not.toMatch(leak);
		}
	}
	const disabledHost = hostWith({ serverUrl: "https://pika.example.com/pika///", disabled: true });
	expect([loadConfig(disabledHost, {}), loadConfig(disabledHost, { PIKA_DISABLED: "1" })]).toEqual([
		{ enabled: false, reason: "disabled by host-config", serverUrl: "https://pika.example.com/pika" },
		{ enabled: false, reason: "PIKA_DISABLED=1 is set", serverUrl: "https://pika.example.com/pika" },
	]);
	expect(loadConfig(hostWith({ serverUrl: "https://pika.example.com/pika/" }, false), {})).toEqual({
		enabled: false, reason: uncfg, serverUrl: "https://pika.example.com/pika", unconfigured: true,
	});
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
		statusText({ enabled: true, config: { serverUrl: "http://h/pika", exclude: [] } }, true, "abc", "/w is excluded"),
	]).toEqual(["pika is disabled: PIKA_DISABLED=1 is set.", expect.stringContaining("This session: not captured, /w is excluded")]);
});

it("matches exclude entries and the cwd through symbolic links", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-pika-exclude-")));
	const work = join(root, "disk", "work");
	const link = join(root, "link");
	try {
		for (const name of ["client/app", "client2", "odd*name/app", "oddXname/app"]) await mkdir(join(work, name), { recursive: true });
		await symlink(work, link);
		await symlink(join(work, "odd*name"), join(root, "odd"));
		await symlink(join(root, "gone"), join(root, "dangling"));

		// A link in the pattern, as the entry's last directory or above it.
		expect(isExcluded(join(work, "client", "app"), [link])).toBe(true);
		expect(isExcluded(join(work, "client"), [join(link, "client")])).toBe(true);
		expect(isExcluded(join(work, "client", "app"), [join(link, "client")])).toBe(true);
		expect(isExcluded(join(work, "client2"), [join(link, "client")])).toBe(false);
		expect(isExcluded(join(root, "disk"), [link])).toBe(false);

		// A link in the cwd.
		expect(isExcluded(join(link, "client", "app"), [join(work, "client")])).toBe(true);
		expect(isExcluded(join(link, "client", "app"), [join(link, "client")])).toBe(true);
		expect(isExcluded(join(link, "client2"), [join(work, "client")])).toBe(false);
		expect(isExcluded(join(link, "client"), ["**/disk/work"])).toBe(true);

		// A glob below a linked directory, whose real name is matched literally.
		expect(isExcluded(join(work, "client", "app"), [join(link, "cl*t")])).toBe(true);
		expect(isExcluded(join(work, "client2"), [join(link, "cl*t")])).toBe(false);
		expect(isExcluded(work, [join(link, "*")])).toBe(false);
		expect(isExcluded(join(work, "odd*name", "app"), [join(root, "odd", "*")])).toBe(true);
		expect(isExcluded(join(work, "oddXname", "app"), [join(root, "odd", "*")])).toBe(false);

		// Missing paths resolve as far as they exist.
		expect(isExcluded(join(work, "new", "app"), [join(link, "new")])).toBe(true);
		expect(isExcluded(join(work, "new", "app"), [join(link, "new", "*")])).toBe(true);
		expect(isExcluded(join(work, "new"), [join(root, "missing", "new"), join(root, "missing", "*"), join(root, "dangling")])).toBe(false);
		expect(isExcluded(join(root, "dangling", "app"), [join(root, "dangling")])).toBe(true);
	} finally { await rm(root, { recursive: true, force: true }); }
});
