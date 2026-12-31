import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	classifyFileIcon,
	createWorkspaceFileResolver,
	FileTypeIcon,
	formatFileLinkTitle,
	parseFileLinkHref,
	parseInlineFileRef,
} from "../src/components/FileTypeIcon";
import { ApiContext, PikaApi } from "../src/lib/api";
import { Markdown, MarkdownFileOpenerContext, MarkdownFileResolverContext, type MarkdownFileTarget } from "../src/components/Markdown";
import { StreamingMarkdown } from "../src/components/StreamingMarkdown";

afterEach(() => cleanup());

describe("FileTypeIcon & file:// link parser", () => {
	it("parses valid local file:// URLs with line ranges and rejects unsafe or remote URLs", () => {
		expect(parseFileLinkHref("file:///Users/me/pika/crates/pika-core/src/schema.rs#L10-L22")).toEqual({
			href: "file:///Users/me/pika/crates/pika-core/src/schema.rs#L10-L22",
			path: "/Users/me/pika/crates/pika-core/src/schema.rs",
			basename: "schema.rs",
			isDir: false,
			line: 10,
			endLine: 22,
		});
		expect(parseFileLinkHref("file://localhost/tmp/my%20file.ts#L42")).toMatchObject({
			path: "/tmp/my file.ts",
			basename: "my file.ts",
			line: 42,
			isDir: false,
		});
		expect(parseFileLinkHref("file:///C:/repo/app.tsx#L7")).toMatchObject({
			path: "C:/repo/app.tsx",
			basename: "app.tsx",
			line: 7,
		});
		expect(parseFileLinkHref("file:///Users/me/pika/src/")).toMatchObject({
			path: "/Users/me/pika/src",
			basename: "src/",
			isDir: true,
		});
		expect(formatFileLinkTitle({ path: "/repo/schema.rs", line: 10, endLine: 22 })).toBe("/repo/schema.rs:10-22");
		expect(formatFileLinkTitle({ path: "/repo/schema.rs", line: 10 })).toBe("/repo/schema.rs:10");

		expect(parseFileLinkHref("file://evil.example/etc/passwd")).toBeNull();
		expect(parseFileLinkHref("https://example.com/schema.rs")).toBeNull();
		expect(parseFileLinkHref("javascript:alert(1)")).toBeNull();
		expect(parseFileLinkHref("file:///")).toBeNull();
	});

	it("classifies file types accurately across common languages, configs, and folders", () => {
		expect(classifyFileIcon("/repo/schema.rs")).toBe("rust");
		expect(classifyFileIcon("/repo/Cargo.toml")).toBe("rust");
		expect(classifyFileIcon("/repo/index.ts")).toBe("typescript");
		expect(classifyFileIcon("/repo/tsconfig.node.json")).toBe("typescript");
		expect(classifyFileIcon("/repo/AgentRail.tsx")).toBe("react");
		expect(classifyFileIcon("/repo/script.mjs")).toBe("javascript");
		expect(classifyFileIcon("/repo/train.py")).toBe("python");
		expect(classifyFileIcon("/repo/main.go")).toBe("go");
		expect(classifyFileIcon("/repo/package.json")).toBe("json");
		expect(classifyFileIcon("/repo/README.md")).toBe("markdown");
		expect(classifyFileIcon("/repo/styles.css")).toBe("css");
		expect(classifyFileIcon("/repo/index.html")).toBe("html");
		expect(classifyFileIcon("/repo/deploy-edge.sh")).toBe("shell");
		expect(classifyFileIcon("/repo/wrangler.toml")).toBe("config");
		expect(classifyFileIcon("/repo/schema.sql")).toBe("sql");
		expect(classifyFileIcon("/repo/Dockerfile")).toBe("docker");
		expect(classifyFileIcon("/repo/.gitignore")).toBe("git");
		expect(classifyFileIcon("/repo/icon.png")).toBe("image");
		expect(classifyFileIcon("/repo/src/", false)).toBe("folder");
		expect(classifyFileIcon("/repo/src", true)).toBe("folder");
		expect(classifyFileIcon("/repo/notes.txt")).toBe("file");

		const { container } = render(<FileTypeIcon path="/repo/schema.rs" />);
		expect(container.querySelector("[data-file-icon='rust']")).not.toBeNull();
	});

	it("parses inline code file references accurately while rejecting non-file code tokens", () => {
		expect(parseInlineFileRef("global.css:273")).toEqual({
			path: "global.css",
			basename: "global.css",
			kind: "css",
			line: 273,
		});
		expect(parseInlineFileRef("src/styles/global.css:273:10")).toEqual({
			path: "src/styles/global.css",
			basename: "global.css",
			kind: "css",
			line: 273,
		});
		expect(parseInlineFileRef("apps/web/src/AgentThreadView.tsx:42-60")).toEqual({
			path: "apps/web/src/AgentThreadView.tsx",
			basename: "AgentThreadView.tsx",
			kind: "react",
			line: 42,
			endLine: 60,
		});
		expect(parseInlineFileRef("schema.rs#L10-L22")).toEqual({
			path: "schema.rs",
			basename: "schema.rs",
			kind: "rust",
			line: 10,
			endLine: 22,
		});
		expect(parseInlineFileRef("Cargo.toml")).toMatchObject({ path: "Cargo.toml", kind: "rust" });
		expect(parseInlineFileRef("Dockerfile")).toMatchObject({ path: "Dockerfile", kind: "docker" });
		expect(parseInlineFileRef(".gitignore")).toMatchObject({ path: ".gitignore", kind: "git" });
		expect(parseInlineFileRef(".env.local")).toMatchObject({ path: ".env.local", kind: "config" });
		expect(parseInlineFileRef("node.sqlite")).toMatchObject({ path: "node.sqlite", kind: "sql" });
		expect(parseInlineFileRef("src/pages/index.astro")).toMatchObject({ path: "src/pages/index.astro", kind: "html" });
		expect(parseInlineFileRef("src/main.c")).toMatchObject({ path: "src/main.c", kind: "code" });
		expect(parseInlineFileRef("main.c:42")).toMatchObject({ path: "main.c", kind: "code", line: 42 });

		for (const nonFile of [
			"PRAGMA user_version = 1;",
			"wrangler tail",
			"v0.3.0",
			"settings.schema_version",
			"pika-dev.minhuw.dev",
			"/analytics",
			"workers/pika-edge/src/",
			".pi/scratch/visual-audit/",
			"process.env",
			"import.meta.env",
			"this.db",
			"ctx.db",
			"mutex.lock",
			"rect.h",
			"a.c",
			"e.ts",
			"a.b.c.ts",
			"node:sqlite",
			"https://example.com/app.js",
			"--config.json",
			"console.log",
			"B4",
		]) {
			expect(parseInlineFileRef(nonFile), `expected "${nonFile}" not to match`).toBeNull();
		}
	});

	it("resolves workspace inline file paths by exact path, unique basename, suffix, and recent disambiguation", () => {
		const resolve = createWorkspaceFileResolver(
			"/repo",
			["src/styles/global.css", "apps/a/index.ts", "apps/b/index.ts", "crates/pika-core/src/schema.rs"],
			["/repo/apps/b/index.ts"],
		)!;

		expect(resolve("global.css")).toBe("/repo/src/styles/global.css");
		expect(resolve("src/styles/global.css")).toBe("/repo/src/styles/global.css");
		expect(resolve("./src/styles/global.css")).toBe("/repo/src/styles/global.css");
		expect(resolve("styles/global.css")).toBe("/repo/src/styles/global.css");
		expect(resolve("/tmp/other.rs")).toBe("/tmp/other.rs");
		// Ambiguous across `apps/a/index.ts` and `apps/b/index.ts`, disambiguated by recent change.
		expect(resolve("index.ts")).toBe("/repo/apps/b/index.ts");
		expect(resolve("missing.css")).toBeUndefined();

		const resolveAmbiguous = createWorkspaceFileResolver("/repo", ["apps/a/index.ts", "apps/b/index.ts"])!;
		expect(resolveAmbiguous("index.ts")).toBeUndefined();
	});
});

describe("Markdown & StreamingMarkdown file links and inline code chips", () => {
	it("renders file:// links with file-type icons, opens in Workspace editor with line jump, and keeps inline backticks icon-free", () => {
		const opened: MarkdownFileTarget[] = [];
		const md = [
			"Updated [schema.rs](file:///repo/crates/pika-core/src/catalog/schema.rs#L15-L25) and [AgentRail.tsx](file:///repo/apps/web/src/AgentRail.tsx#L42).",
			"Inline code stays plain: `PRAGMA user_version = 1;` and `wrangler tail`.",
			"External link stays normal: [docs](https://example.com/docs).",
			"Remote file URL is rejected: [bad](file://evil.example/etc/passwd).",
		].join("\n\n");

		const { container } = render(
			<MarkdownFileOpenerContext.Provider value={(target) => opened.push(target)}>
				<StreamingMarkdown text={md} streaming={false} reducedMotion />
			</MarkdownFileOpenerContext.Provider>,
		);

		const rustLink = container.querySelector<HTMLAnchorElement>("[data-file-link='/repo/crates/pika-core/src/catalog/schema.rs']")!;
		expect(rustLink).not.toBeNull();
		expect(rustLink.querySelector("[data-file-icon='rust']")).not.toBeNull();
		expect(rustLink.textContent).toBe("schema.rs");
		expect(rustLink.title).toContain("/repo/crates/pika-core/src/catalog/schema.rs:15-25");

		fireEvent.click(rustLink);
		expect(opened).toEqual([{ path: "/repo/crates/pika-core/src/catalog/schema.rs", isDir: false, line: 15, endLine: 25 }]);

		const tsxLink = container.querySelector<HTMLAnchorElement>("[data-file-link='/repo/apps/web/src/AgentRail.tsx']")!;
		expect(tsxLink.querySelector("[data-file-icon='react']")).not.toBeNull();
		fireEvent.click(tsxLink);
		expect(opened[1]).toEqual({ path: "/repo/apps/web/src/AgentRail.tsx", isDir: false, line: 42 });

		const chips = [...container.querySelectorAll("code.code-chip")];
		expect(chips.map((c) => c.textContent)).toEqual(["PRAGMA user_version = 1;", "wrangler tail"]);
		for (const chip of chips) expect(chip.querySelector("[data-file-icon]")).toBeNull();

		const external = container.querySelector<HTMLAnchorElement>("a[href='https://example.com/docs']")!;
		expect(external.classList.contains("file-ref-link")).toBe(false);
		expect(external.getAttribute("target")).toBe("_blank");

		expect(container.querySelector("[data-file-link*='evil.example']")).toBeNull();
	});

	it("copies file path cleanly when rendered outside Workspace without a file opener", () => {
		const writeText = vi.fn(async () => {});
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
		const { container } = render(<Markdown text="See [mod.rs](file:///repo/src/mod.rs#L8)." />);
		const link = container.querySelector<HTMLAnchorElement>("[data-file-link='/repo/src/mod.rs']")!;
		expect(link.querySelector("[data-file-icon='rust']")).not.toBeNull();
		fireEvent.click(link);
		expect(writeText).toHaveBeenCalledWith("/repo/src/mod.rs:8");
	});

	it("renders file icons on inline file chips like `global.css:273`, opens resolved workspace files on click, and avoids duplicate/nested controls", () => {
		const opened: MarkdownFileTarget[] = [];
		const resolver = createWorkspaceFileResolver("/repo", ["src/styles/global.css", "crates/core/schema.rs"])!;
		const md = [
			"The CSS comment at `global.css:273` and `unresolved.ts` plus `PRAGMA user_version = 1;` and `/analytics`.",
			"Backticked file link [`global.css:273`](file:///repo/src/styles/global.css#L273) must only render one icon.",
			"External code link [`global.css`](https://example.com/global.css) must not nest a button inside anchor.",
		].join("\n\n");

		const { container } = render(
			<MarkdownFileOpenerContext.Provider value={(target) => opened.push(target)}>
				<MarkdownFileResolverContext.Provider value={resolver}>
					<StreamingMarkdown text={md} streaming={false} reducedMotion />
				</MarkdownFileResolverContext.Provider>
			</MarkdownFileOpenerContext.Provider>,
		);

		const openableChip = container.querySelector<HTMLButtonElement>("button[data-file-chip='global.css']")!;
		expect(openableChip).not.toBeNull();
		expect(openableChip.querySelector("[data-file-icon='css']")).not.toBeNull();
		expect(openableChip.textContent).toBe("global.css:273");
		expect(openableChip.title).toBe("Open /repo/src/styles/global.css:273");
		fireEvent.click(openableChip);
		expect(opened).toEqual([{ path: "/repo/src/styles/global.css", isDir: false, line: 273 }]);

		const unresolvedChip = container.querySelector<HTMLElement>("code[data-file-chip='unresolved.ts']")!;
		expect(unresolvedChip).not.toBeNull();
		expect(unresolvedChip.querySelector("[data-file-icon='typescript']")).not.toBeNull();

		const fileLink = container.querySelector<HTMLAnchorElement>("[data-file-link='/repo/src/styles/global.css']")!;
		expect(fileLink.querySelectorAll("[data-file-icon]").length).toBe(1);
		expect(fileLink.querySelector("button")).toBeNull();

		const externalLink = container.querySelector<HTMLAnchorElement>("a[href='https://example.com/global.css']")!;
		expect(externalLink.querySelector("button")).toBeNull();
		expect(externalLink.querySelector("[data-file-icon='css']")).not.toBeNull();

		const nonFileChips = [...container.querySelectorAll("code.code-chip:not(.code-chip-file)")].map((c) => c.textContent);
		expect(nonFileChips).toContain("PRAGMA user_version = 1;");
		expect(nonFileChips).toContain("/analytics");
	});
});

describe("links of prose", () => {
	it("marks a link into this Pika, and no other one", () => {
		const show = (base: string, href: string, origin = "") => {
			const view = render(
				<ApiContext.Provider value={new PikaApi(base, fetch, false, origin)}>
					<Markdown text={`[there](${href})`} />
				</ApiContext.Provider>,
			);
			const marked = view.container.querySelector("a")!.hasAttribute("data-app-link");
			view.unmount();
			return marked;
		};
		expect(show("/", "/workspace/documents/d1")).toBe(true);
		expect(show("/", `${window.location.origin}/workspace/documents/d1`)).toBe(true);
		expect(show("/", "https://example.com/workspace/documents/d1")).toBe(false);
		// The desktop app shows a server of another origin.
		expect(show("/", "https://pika.example.com/workspace/documents/d1", "https://pika.example.com")).toBe(true);
		// Another tenant of the same server is not this Pika.
		expect(show("/u/7", `${window.location.origin}/u/7/s/t1`)).toBe(true);
		expect(show("/u/7", `${window.location.origin}/u/70/s/t1`)).toBe(false);
	});
});
