import { access, readdir, readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { createServer } from "vite";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { loadDocsData, repositoryRoot, sourcePaths } from "../docs/content";
import { DOCS_MODULE_ID, docsContent } from "../docs/plugin";
import { DOC_SOURCES } from "../docs/sources";
import { resolveDocHref, resolveDocImage, sourceHref } from "../src/docs/links";
import { extractDocHeadings, remarkDocHeadings } from "../src/docs/markdown";
import type { DocPage, DocsData } from "../src/docs/types";

const GH = "https://github.com/minhuw/pi-extensions";
const destinations: DocPage[] = DOC_SOURCES.map((source) => ({ ...source, markdown: "", searchText: "", headings: [] }));
const parse = (md: string) => {
	const p = unified().use(remarkParse).use(remarkGfm).use(remarkDocHeadings);
	return p.runSync(p.parse(md));
};
const moduleDirs = async () =>
	(await readdir(resolve(repositoryRoot, "packages/agent-modules"), { withFileTypes: true }))
		.filter((e) => e.isDirectory())
		.map((e) => e.name);

describe("shared Markdown heading anchors", () => {
	it("counts h1 and all heading depths for stable duplicate IDs, retaining only h2/h3 in the index", () => {
		const markdown = "# Repeat\n\n## Repeat\n\n### Repeat\n\n#### Repeat\n\n## Repeat\n\n```md\n## Not a heading\n```\n";
		const headings = extractDocHeadings(parse(markdown));
		const html = renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkDocHeadings] }, markdown));
		expect([
			headings,
			headings[0].id,
			html.includes('<h1 id="repeat">Repeat</h1>'),
			headings.every((h) => html.includes(`id="${h.id}"`)),
			html.includes('id="not-a-heading"'),
		]).toEqual([
			[
				{ id: "repeat-1", title: "Repeat", depth: 2 },
				{ id: "repeat-2", title: "Repeat", depth: 3 },
				{ id: "repeat-4", title: "Repeat", depth: 2 },
			],
			"repeat-1",
			true,
			true,
			false,
		]);
	});
	it("uses visible Unicode, inline code, links, emphasis, and escaped punctuation", () => {
		const md = "## Café `CLI` & *中文* [link](https://example.com)\n\n## Use \\*stars\\*\n\nSetext `code`\n--------------\n";
		expect(extractDocHeadings(parse(md))).toEqual([
			{ id: "café-cli--中文-link", title: "Café CLI & 中文 link", depth: 2 },
			{ id: "use-stars", title: "Use *stars*", depth: 2 },
			{ id: "setext-code", title: "Setext code", depth: 2 },
		]);
	});
});

describe("documentation links", () => {
	const source = "packages/agent-modules/pika/README.md";
	it.each([
		["../../../crates/pika-server/README.md?view=full#configuration", "/docs/pika?view=full#configuration"],
		["../../../README.md#install", "/docs/overview#install"],
		["../orchestration/README.md#architecture", "/docs/extensions/orchestration#architecture"],
		["../orchestration/", "/docs/extensions/orchestration"],
		["../orchestration", "/docs/extensions/orchestration"],
		["/docs/guides/code-review.md", "/docs/guides/code-review"],
		["../../../docs/%69nstallation.md#install", "/docs/installation#install"],
		["#log-in", "#log-in"],
		["?view=full#log-in", "/docs/extensions/pika?view=full#log-in"],
		["https://example.com/README.md?q=1#x", "https://example.com/README.md?q=1#x"],
		["http://example.com", "http://example.com"],
		["mailto:hello@example.com", "mailto:hello@example.com"],
		["../../../docs/specs/SPEC.md#api", `${GH}/blob/master/docs/specs/SPEC.md#api`],
		["../../../tests/", `${GH}/tree/master/tests`],
		["./a%20file.md", `${GH}/blob/master/packages/agent-modules/pika/a%20file.md`],
	])("resolves %s", (href, expected) => {
		expect(resolveDocHref(href, source, destinations)).toBe(expected);
	});
	it.each([
		"javascript:alert(1)",
		"data:text/html,hello",
		"file:///etc/passwd",
		"custom:open",
		"//evil.example/path",
		"java\nscript:alert(1)",
		"..\\secret",
		"../../../../secret",
		"../../../%2e%2e/secret",
		"%ZZ",
	])("rejects unsafe or escaping targets: %s", (href) => {
		expect([resolveDocHref(href, source, destinations), resolveDocImage(href, source)]).toEqual(["", ""]);
	});
	it("leaves basename application to React Router", async () => {
		const { MemoryRouter, Link } = await import("react-router");
		const destination = resolveDocHref("../orchestration/README.md", source, destinations);
		const html = renderToStaticMarkup(
			createElement(
				MemoryRouter,
				{ basename: "/research/pika", initialEntries: ["/research/pika/docs"] },
				createElement(Link, { to: destination }, "Orchestration"),
			),
		);
		expect([destination, html.includes('href="/research/pika/docs/extensions/orchestration"')]).toEqual([
			"/docs/extensions/orchestration",
			true,
		]);
	});
	it("links sources and relative images to the public repository", () => {
		expect([
			sourceHref(source),
			resolveDocImage("../../../assets/pika-icon.png?raw=1#x", source),
			resolveDocImage("https://example.com/pi.png", source),
			resolveDocImage("mailto:hello@example.com", source),
		]).toEqual([
			`${GH}/blob/master/packages/agent-modules/pika/README.md`,
			"https://raw.githubusercontent.com/minhuw/pi-extensions/master/assets/pika-icon.png?raw=1#x",
			"https://example.com/pi.png",
			"",
		]);
	});
});

describe("published documentation content", () => {
	let data: DocsData;
	beforeAll(async () => {
		data = await loadDocsData();
	});
	it("includes exactly the 20 agent module READMEs and eight other approved sources", () => {
		const mods =
			"commit recap continue-session agents-md quality writer agent-browser agent-desktop orchestration goal molt language spokesman session-name exec-floor scratch processes fff pika magpie-provider".split(
				" ",
			);
		const others =
			"README.md crates/pika-server/README.md docs/installation.md docs/configuration.md docs/development.md docs/guides/performance.md docs/guides/delegation.md docs/guides/code-review.md".split(
				" ",
			);
		expect(data.pages.map((p) => p.source).sort()).toEqual([...others, ...mods.map((n) => `packages/agent-modules/${n}/README.md`)].sort());
		expect([
			data.pages.find((p) => p.source === "packages/agent-modules/goal/README.md")?.slug,
			new Set(data.pages.map((p) => p.slug)).size,
			data.pages.find((p) => p.source === "packages/agent-modules/exec-floor/README.md")?.slug,
		]).toEqual(["extensions/goal", 28, "extensions/exec-floor"]);
		for (const page of data.pages) {
			expect(Boolean(page.slug && page.title && page.description && page.searchText.includes(page.title))).toBe(true);
		}
	});
	it("includes every packages/agent-modules/*/README.md present in the repository", async () => {
		const repoReadmes = (
			await Promise.all(
				(
					await moduleDirs()
				).map((n) => {
					const rel = `packages/agent-modules/${n}/README.md`;
					return access(resolve(repositoryRoot, rel)).then(
						() => rel,
						() => null,
					);
				}),
			)
		).filter((rel): rel is string => rel !== null);
		expect(
			DOC_SOURCES.map((s) => s.source)
				.filter((s) => /^packages\/agent-modules\/[^/]+\/README\.md$/.test(s))
				.sort(),
		).toEqual(repoReadmes.sort());
	});
	it("retains canonical source bytes and derives headings from the same parser as the UI", async () => {
		for (const [i, page] of data.pages.entries()) {
			expect([page.markdown, page.headings, new Set(page.headings.map((h) => h.id)).size]).toEqual([
				await readFile(sourcePaths[i], "utf8"),
				extractDocHeadings(parse(page.markdown)),
				page.headings.length,
			]);
		}
	});
	it("links every navigation item and real command to a published destination", async () => {
		const registered = new Map<string, string>();
		for (const name of await moduleDirs()) {
			for (const f of await readdir(resolve(repositoryRoot, "packages/agent-modules", name, "prompts")).catch(() => [] as string[])) {
				if (f.endsWith(".md")) registered.set(`/${basename(f, ".md")}`, `packages/agent-modules/${name}/prompts/${f}`);
			}
		}
		const cmds = data.commands.map((c) => c.command);
		const expectedCmds =
			"/commit /review /herder /goal /handoff /memory /fast /magpie-auto-continue /agent-browser /agent-desktop /council /swarm /spokesman /scratch /sandbox /ps /fff-health /fff-rescan /fff-mode".split(
				" ",
			);
		expect(cmds).toEqual(expect.arrayContaining([...registered.keys(), ...expectedCmds]));
		expect([
			new Set(cmds).size,
			data.groups.map((g) => g.title),
			data.groups.find((g) => g.title === "Reference")?.items.length,
			data.groups.find((g) => g.title === "Guides")?.items.length,
			data.groups.flatMap((g) => g.items.map((i) => i.slug)).sort(),
		]).toEqual([
			data.commands.length,
			["Getting started", "Reference", "Guides", "pika", "Development"],
			20,
			3,
			data.pages.map((p) => p.slug).sort(),
		]);
		for (const command of data.commands) {
			const [slug, hash] = command.slug.split("#");
			const page = data.pages.find((p) => p.slug === slug);
			expect(page, command.command).toBeDefined();
			const promptPath = registered.get(command.command);
			if (promptPath) {
				expect(promptPath).toContain(`packages/agent-modules/${command.extension}/prompts/`);
				expect(await readFile(resolve(repositoryRoot, promptPath), "utf8")).toContain("description:");
			} else expect(page!.markdown, command.command).toContain(command.command);
			expect(slug).toBe(`extensions/${command.extension}`);
			if (hash) expect(page!.headings.some((h) => h.id === hash)).toBe(true);
		}
	});
	it("serves only serialized data and reloads for changes to explicit sources", async () => {
		const server = await createServer({ configFile: false, plugins: [docsContent()], server: { middlewareMode: true, watch: null } });
		try {
			const code = (await server.transformRequest(DOCS_MODULE_ID))?.code ?? "";
			expect([code.includes('"slug":"overview"'), code.includes('from "node:fs')]).toEqual([true, false]);
			const send = vi.spyOn(server.ws, "send");
			for (const event of ["change", "add", "unlink"]) server.watcher.emit("all", event, sourcePaths[0]);
			expect(send).toHaveBeenCalledTimes(3);
			expect(send).toHaveBeenLastCalledWith({ type: "full-reload", path: "*" });
			server.watcher.emit("all", "change", sourcePaths[0].replace("README.md", ".env"));
			expect(send).toHaveBeenCalledTimes(3);
		} finally {
			await server.close();
		}
	});
});
