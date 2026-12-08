import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { credentialsRegistry } from "../credentials.ts";
import pikaExtension, { CHILD_SESSION_HOOKS, type ChildSessionHook } from "../index.ts";
import {
	decideRepository, inspectRepository, listRemotes, normalizeRemoteUrl, parseProjectConfig, PROJECT_CONFIG, projectFromCommonDir, type RepositoryFacts,
	resolveRepository, validProjectName,
} from "../repository.ts";
import { git, ingestSuite, withEnv } from "./support/runtime.ts";

describe("normalizeRemoteUrl", () => {
	it.each([
		["git@github.com:minhuw/pi-extensions.git", "https://github.com/minhuw/pi-extensions"], ["github.com:minhuw/pi-extensions", "https://github.com/minhuw/pi-extensions"],
		["git@github.com:/minhuw/pi-extensions.git/", "https://github.com/minhuw/pi-extensions"], ["git@GitHub.COM:Team/Repo.git", "https://github.com/Team/Repo"],
		["ssh://git@gitlab.example.com:2222/team/proj.git", "https://gitlab.example.com/team/proj"], ["ssh://gitlab.example.com/team/proj", "https://gitlab.example.com/team/proj"],
		["git+ssh://git@host.example/a/b.git", "https://host.example/a/b"], ["ssh+git://git@host.example/a/b.git", "https://host.example/a/b"],
		["git://git.kernel.org:9418/pub/scm/git/git.git", "https://git.kernel.org/pub/scm/git/git"], ["https://x-token:s3cret@github.com/a/b.git", "https://github.com/a/b"],
		["https://ghp_abcdef@github.com/a/b", "https://github.com/a/b"], ["HTTPS://github.com/a/b.git", "https://github.com/a/b"],
		["https://git.example.com:8443/group/sub/proj.git?ref=x#frag", "https://git.example.com:8443/group/sub/proj"], ["http://10.0.0.5/a/b/", "http://10.0.0.5/a/b"],
		["http://user@intranet:8080/repo.git/", "http://intranet:8080/repo"], ["https://github.com/a/b.git.git", "https://github.com/a/b.git"],
	])("%s -> %s", (raw, expected) => { expect(normalizeRemoteUrl(raw)).toBe(expected); });

	it.each([
		["", "empty"], ["/srv/git/foo.git", "local path"], ["./foo", "relative path"], ["../a:b/c", "relative path with a colon"],
		["C:\\repos\\foo", "Windows path"], ["C:/repos/foo", "Windows path with slashes"], ["file:///srv/git/foo.git", "file URL"], ["ftp://host/a/b", "other scheme"],
		["https://github.com", "no path"], ["https://github.com/", "empty path"], ["https://github.com/.git", "only .git"], ["git@github.com:", "scp-like without path"],
		["https://[::1]/a/b", "IPv6 host"], ["ssh://git@[2001:db8::1]:22/a/b", "IPv6 host with port"], ["git@[::1]:a/b", "scp-like IPv6 host"],
		["https://exa_mple.com/a", "underscore in host"], ["https://-bad.com/a", "host starting with a hyphen"], ["https://bad..com/a", "empty label"],
		["https://host:99999/a", "port out of range"], ["https://host:ab/a", "non-numeric port"], ["https://github.com/a b", "space"], [" https://github.com/a/b", "leading space"],
		["https://github.com/a/b\n", "trailing newline"], ["https://github.com/a/\tb", "tab"], ["https://github.com/a/\u0000b", "NUL"], ["https://github.com/a/\u0085b", "C1 control"],
		["https://github.com/a/\u00a0b", "non-breaking space"], ["https://user:pa/ss@github.com/a/b", "credentials containing a slash"],
		["user:secret@host:a/b", "scp-like with a password"], [`https://github.com/${"a".repeat(2048)}`, "longer than 2048 bytes"],
	])("rejects %j (%s)", (raw) => { expect(normalizeRemoteUrl(raw)).toBeUndefined(); });

	it("accepts a URL just under the length cap", () => {
		const url = `https://h.io/${"a".repeat(2048 - "https://h.io/".length)}`;
		expect(normalizeRemoteUrl(url)).toBe(url);
	});
});

const loadSpec = <T>(name: string) => JSON.parse(readFileSync(new URL(`../../../../docs/specs/${name}`, import.meta.url), "utf8")) as { cases: T[] };

describe("repository names & project.json", () => {
	it.each(loadSpec<{ commonDir: string; expected: string | null; case: string }>("project-names.json").cases)(
		"$commonDir -> $expected ($case)", ({ commonDir, expected }) => { expect(projectFromCommonDir(commonDir)).toBe(expected ?? undefined); },
	);
	it.each(loadSpec<{ text: string; project: string | null; case: string }>("project-config.json").cases)(
		"project.json: $case", ({ text, project }) => { expect(parseProjectConfig(text)?.project).toBe(project ?? undefined); },
	);
	it("validates names, remote config, and insteadOf rewriting", () => {
		for (const name of ["", " ", "\u3000", ".", "..", "a/b", "a\\b", "a\u0001b", "a\u007fb", "a\u0085b", "é".repeat(128)]) expect(validProjectName(name)).toBeUndefined();
		expect(validProjectName("é".repeat(127))).toBe("é".repeat(127));
		const rec = (k: string, v: string) => `${k}\n${v}\0`;
		const out = rec("remote.zeta.url", "gh:me/zeta") + rec("remote.fork.with.dots.url", "git@github.com:me/f.git")
			+ rec("remote.zeta.url", "https://example.com/second") + rec("remote.local.url", "/srv/git/x.git")
			+ rec("url.https://github.com/.insteadof", "gh:") + rec("url.https://gitlab.com/.insteadof", "gh:me/z") + rec("url.ignored.insteadof", "");
		expect([listRemotes(out), listRemotes("")]).toEqual([[{ name: "zeta", url: "https://gitlab.com/eta" }, { name: "fork.with.dots", url: "https://github.com/me/f" }, { name: "local" }], []]);
		expect([parseProjectConfig('{"remote":"fork"}'), parseProjectConfig('{"remote":null}'), parseProjectConfig("[]")]).toEqual([{ remote: "fork" }, { remote: null }, undefined]);
		for (const r of ['""', "5", '"a b"', "false"]) expect(parseProjectConfig(`{"remote":${r}}`)).toEqual({});
	});
});

describe("decideRepository", () => {
	const facts = (...remotes: [string, string?][]): RepositoryFacts => ({ folder: "app", checkout: "/code/app", remotes: remotes.map(([name, url]) => url ? { name, url } : { name }) });
	const [A, B] = ["https://github.com/me/a", "https://github.com/me/b"];
	type Row = [string, RepositoryFacts, Parameters<typeof decideRepository>[1], Record<string, string>, string?];

	it.each<Row>([
		["origin", facts(["upstream", A], ["origin", B]), undefined, { project: "app", repository: B }],
		["the only remote", facts(["fork", A]), undefined, { project: "app", repository: A }],
		["several remotes, none origin", facts(["a", A], ["b", B]), undefined, { project: "app" }, "ambiguous"],
		["an origin without a web URL beside one with", facts(["origin"], ["b", B]), undefined, { project: "app" }, "ambiguous"],
		["no remote", facts(), undefined, { project: "app" }, "unnamed"],
		["only a local remote", facts(["origin"]), undefined, { project: "app" }, "unnamed"],
		["a saved remote", facts(["a", A], ["b", B]), { remote: "b" }, { project: "app", repository: B }],
		["a saved remote over origin", facts(["origin", A], ["b", B]), { remote: "b" }, { project: "app", repository: B }],
		["a saved name pinned to no remote", facts(["origin", A]), { remote: null, project: "tool" }, { project: "tool" }],
		["a saved name with the rule's remote", facts(["origin", A]), { project: "tool" }, { project: "tool", repository: A }],
		["a saved name without remotes", facts(), { project: "tool" }, { project: "tool" }],
		["a saved name, remote undecided", facts(["a", A], ["b", B]), { project: "tool" }, { project: "tool" }, "ambiguous"],
		["a saved remote that is gone", facts(["origin", A]), { remote: "b" }, { project: "app", repository: A }, "stale"],
		["a saved remote without a web URL", facts(["b"]), { remote: "b" }, { project: "app" }, "stale"],
		["an empty project.json", facts(), {}, { project: "app" }, "unnamed"],
	])("%s", (_name, f, config, info, question) => { const d = decideRepository(f, config); expect([d.info, d.question]).toEqual([info, question]); });

	it("never asks without a main checkout, and names nothing outside git", () => {
		expect([decideRepository({ folder: "lib", remotes: [{ name: "a", url: A }, { name: "b", url: B }] }, undefined), decideRepository({ remotes: [] }, { project: "x" })])
			.toEqual([{ info: { project: "lib" } }, { info: {} }]);
	});
});

const REMOTE = "https://x-token:s3cret-token@git.example.com/team/my-repo.git";
const NORMALIZED = "https://git.example.com/team/my-repo";
async function initGit(dir: string, remotes: [string, string][] = [], bare = false): Promise<string> {
	await mkdir(dir, { recursive: true }); git(dir, "init", "-q", ...(bare ? ["--bare"] : []));
	for (const [name, url] of remotes) git(dir, "remote", "add", name, url);
	return dir;
}
async function makeRepo(root: string) {
	const [repo, worktree] = [join(root, "my-repo"), join(root, "my-repo-feature")];
	const subdir = join(repo, "src", "deep");
	await initGit(repo, [["origin", REMOTE], ["upstream", "git@github.com:other/upstream.git"]]);
	await mkdir(subdir, { recursive: true }); await writeFile(join(subdir, "file.txt"), "x\n");
	git(repo, "add", "."); git(repo, "commit", "-q", "-m", "init"); git(repo, "worktree", "add", "-q", "-b", "feature", worktree);
	return { repo, subdir, worktree };
}

describe("resolveRepository", () => {
	let root: string;
	beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), "pika-repo-"))); });
	afterEach(async () => { await rm(root, { recursive: true, force: true }); });

	it("names the main checkout from a subdirectory and a linked worktree, ignoring an ambient GIT_DIR", async () => {
		const [{ repo, subdir, worktree }, other] = [await makeRepo(root), await initGit(join(root, "other"))];
		const ticket = join(repo, ".git", "superagent", "worktrees", "2-fix-fig-2-1-colours-to-current-fig-1-2");
		git(repo, "worktree", "add", "-q", "-b", "ticket", ticket);
		await withEnv({ GIT_DIR: join(other, ".git"), GIT_WORK_TREE: other }, async () => {
			for (const cwd of [subdir, join(worktree, "src"), join(ticket, "src")]) expect(await resolveRepository(cwd)).toEqual({ project: "my-repo", repository: NORMALIZED });
			const plain = join(root, "plain"); await mkdir(plain);
			expect([await resolveRepository(plain), await resolveRepository(join(root, "missing")), credentialsRegistry().repository]).toEqual([{}, {}, resolveRepository]);
			await withEnv({ PATH: "" }, async () => { expect(await resolveRepository(subdir)).toEqual({ project: "my-repo", repository: NORMALIZED }); });
		});
	});

	it("names a bare repository without .git and gives no URL for an ambiguous or local remote", async () => {
		const bare = await initGit(join(root, "server.git"), [["a", "git@github.com:a/a.git"], ["b", "git@github.com:b/b.git"]], true);
		const local = await initGit(join(root, "local"), [["origin", bare]]);
		expect([await resolveRepository(bare), await resolveRepository(local)]).toEqual([{ project: "server" }, { project: "local" }]);
	});

	it("reads the main checkout's project.json on every call, also from a linked worktree, and applies insteadOf", async () => {
		const { repo, subdir, worktree } = await makeRepo(root);
		git(repo, "remote", "remove", "origin"); git(repo, "remote", "add", "fork", "gh:me/fork.git"); git(repo, "config", "url.https://github.com/.insteadOf", "gh:");
		expect(await inspectRepository(subdir)).toMatchObject({
			folder: "my-repo", checkout: repo, info: { project: "my-repo" }, question: "ambiguous",
			remotes: [{ name: "upstream", url: "https://github.com/other/upstream" }, { name: "fork", url: "https://github.com/me/fork" }],
		});
		await mkdir(join(repo, ".pi", "pika"), { recursive: true });
		await writeFile(join(repo, PROJECT_CONFIG), JSON.stringify({ remote: "fork" }));
		for (const cwd of [subdir, worktree]) expect(await resolveRepository(cwd)).toEqual({ project: "my-repo", repository: "https://github.com/me/fork" });
		await writeFile(join(repo, PROJECT_CONFIG), JSON.stringify({ remote: null, project: "renamed" }));
		expect([await resolveRepository(worktree), (await inspectRepository(worktree)).question]).toEqual([{ project: "renamed" }, undefined]);
	});

	it.skipIf(process.platform === "win32")("falls back to a relative --git-common-dir with git older than 2.31", async () => {
		const [{ repo, subdir, worktree }, bare] = [await makeRepo(root), await initGit(join(root, "server.git"), [], true)];
		const [real, bin, log] = [execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), join(root, "bin"), join(root, "rejected.log")];
		await mkdir(bin);
		await writeFile(join(bin, "git"), `#!/bin/sh\nfor arg in "$@"; do case "$arg" in --path-format=*) echo rejected >> '${log}'; echo 'error: unknown option path-format=absolute' >&2; exit 129;; esac; done\nexec '${real}' "$@"\n`);
		await chmod(join(bin, "git"), 0o755);
		await withEnv({ PATH: `${bin}:${process.env.PATH ?? ""}` }, async () => {
			for (const cwd of [repo, subdir, worktree]) expect(await resolveRepository(cwd)).toEqual({ project: "my-repo", repository: NORMALIZED });
			expect([await resolveRepository(bare), (await readFile(log, "utf8")).trim().split("\n").length]).toEqual([{ project: "server" }, 4]);
		});
	});
});

describe("session meta", () => {
	const env = ingestSuite();
	const registered = () => [...((globalThis as Record<symbol, Set<ChildSessionHook> | undefined>)[CHILD_SESSION_HOOKS] ?? [])];
	const items = (key: string) => env.ingest.bodies.flatMap((b) => b.streams ?? []).filter((s) => s.key === key);
	async function promptAndUpload(opts: Parameters<typeof env.open>[0], reply: string, prompt: string, shutdownFirst = false) {
		const h = await env.open(opts); h.faux.appendResponses([fauxAssistantMessage(reply)]);
		await h.session.prompt(prompt); if (shutdownFirst) await h.shutdown();
		return { h, key: await env.waitUploaded(h) };
	}

	it("uploads the repository name and credential-free URL from a subdirectory and, for a child, a linked worktree", async () => {
		const { subdir, worktree } = await makeRepo(await env.tempDir("pika-repo-"));
		await env.workspace.enable(env.ingest.url);
		const { h: main, key } = await promptAndUpload({ cwd: subdir, extensions: [pikaExtension] }, "main", "hello");
		const expected = { sessionId: main.session.sessionId, cwd: subdir, project: "my-repo", repository: NORMALIZED };
		expect([items(key)[0], env.ingest.streams.get(key)!.meta, JSON.stringify(env.ingest.bodies).includes("s3cret-token")])
			.toEqual([expect.objectContaining({ offset: 0, meta: expected }), expected, false]);
		for (const item of items(key)) expect(item.meta).toEqual(expected);
		const manager = SessionManager.create(worktree, env.workspace.sessionDir, { parentSession: main.session.sessionFile });
		const { h: child, key: childKey } = await promptAndUpload({ cwd: worktree, sessionManager: manager, faux: main.faux, extensions: registered().map((h) => h.extensionFactory) }, "child", "child prompt");
		expect([items(childKey)[0], child.errors, main.errors]).toEqual([
			expect.objectContaining({ offset: 0, meta: { sessionId: child.session.sessionId, cwd: worktree, parentSession: main.session.sessionFile, project: "my-repo", repository: NORMALIZED } }), [], [],
		]);
	});

	it("uploads neither field outside git, and still uploads repository when shutting down right after its only prompt", async () => {
		await env.workspace.enable(env.ingest.url);
		const { h: plain, key: plainKey } = await promptAndUpload({ extensions: [pikaExtension] }, "answer", "hello");
		for (const item of items(plainKey)) expect(item.meta).toEqual({ sessionId: plain.session.sessionId, cwd: env.workspace.cwd });
		const { repo } = await makeRepo(await env.tempDir("pika-repo-"));
		const { key: quickKey } = await promptAndUpload({ cwd: join(repo, "src"), extensions: [pikaExtension] }, "answer", "hello", true);
		expect(items(quickKey)[0]!.meta).toMatchObject({ project: "my-repo", repository: NORMALIZED });
	});
});
