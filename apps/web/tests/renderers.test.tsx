import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ToolCall, ToolResultMessage } from "../src/lib/types";
import { ToolView } from "../src/session/TimelineItemView";
import { findToolRenderer, parseToolName, registerToolRenderer } from "../src/session/tools/registry";
import { extractLinks } from "../src/session/tools/web";
import { summary, toolCall, toolResultMessage } from "./support/fixtures";
import { renderInSession } from "./support/render";

const call = (id: string, name: string, args: Record<string, unknown>) => toolCall(id, name, args) as ToolCall;
const result = (...args: Parameters<typeof toolResultMessage>) => toolResultMessage(...args).message as ToolResultMessage;
const CustomComponent = () => <div>custom</div>;
const hasTexts = (el: HTMLElement, ...matchers: (string | RegExp)[]) => matchers.forEach((m) => expect(within(el).getByText(m)).toBeTruthy());

function renderTool(toolId: string, name: string, args: Record<string, unknown>, output?: string, opts?: Parameters<typeof toolResultMessage>[3], ctx?: Parameters<typeof renderInSession>[1]) {
	const { container } = renderInSession(<ToolView call={call("c", name, args)} result={output !== undefined ? result("c", name, output, opts) : undefined} />, ctx);
	const node = container.querySelector<HTMLElement>(`[data-tool="${toolId}"]`);
	if (!node) throw new Error(`no ${toolId} tool rendered`);
	return { container, node };
}

describe("tool renderer registry", () => {
	it("matches built-in, MCP, and unknown tool names", () => {
		expect(parseToolName("mcp__exa__web_search_exa")).toEqual({ full: "mcp__exa__web_search_exa", base: "web_search_exa", server: "exa" });
		for (const [id, names] of [
			["bash", ["bash"]], ["read", ["read", "mcp__tools__read"]], ["edit", ["edit"]], ["write", ["write"]], ["codemode", ["codemode"]], ["agent", ["Agent"]],
			["web", ["web_search", "web_fetch", "fetch_content", "mcp__exa__web_search_exa", "mcp__brave-search__brave_web_search", "mcp__fetch__fetch"]],
			["generic", ["mcp__github__create_issue", "grep"]],
		] as const) for (const name of names) expect(findToolRenderer(name).id).toBe(id);
	});
	it("lets later views register renderers that take precedence", () => {
		const unregister = registerToolRenderer({ id: "custom-agent", icon: "agent", match: (n) => n.base === "Agent", Component: CustomComponent });
		expect(findToolRenderer("Agent").id).toBe("custom-agent");
		unregister();
		expect(findToolRenderer("Agent").id).toBe("agent");
	});
});

describe("tool renderers", () => {
	it("bash: command, output, exit status, and truncation note", () => {
		const { node } = renderTool("bash", "bash", { command: "npm test -- --run", timeout: 120 }, "✓ 42 tests passed\n\n[Showing lines 1-2000 of 4000]", {
			details: { truncation: { truncated: true, totalLines: 4000, outputLines: 2000 }, fullOutputPath: "/tmp/pi-bash-1.log" },
		});
		expect(within(node).getByText("npm test -- --run", { selector: "code" })).toBeTruthy();
		hasTexts(node, /42 tests passed/, "exit 0", /showing 2k of 4k lines; full output in \/tmp\/pi-bash-1.log/, "timeout 120s");
	});
	it("bash: a failing command shows its exit code in an error callout", () => {
		const { node } = renderTool("bash", "bash", { command: "cargo build" }, "error[E0425]: cannot find value `x`\n\nCommand exited with code 101", { isError: true });
		const callout = within(node).getByRole("alert");
		hasTexts(callout, "Exited with code 101", /cannot find value/);
		expect(within(callout).queryByText(/Command exited with code/)).toBeNull();
	});
	it("read: path, line range, and highlighted content", async () => {
		const { node } = renderTool("read", "read", { path: "src/lib/api.ts", offset: 10, limit: 20 }, 'export const answer = 42;\nconst name = "pika";');
		expect(within(node).getAllByText("src/lib/api.ts").length).toBeGreaterThan(0);
		expect(within(node).getByText("lines 10–29")).toBeTruthy();
		await waitFor(() => expect(node.querySelector(".hljs-keyword")).not.toBeNull());
		expect(node.querySelector("pre")?.getAttribute("data-language")).toBe("typescript");
	});
	it("edit: a unified diff of each oldText → newText edit", () => {
		const { node } = renderTool("edit", "edit", {
			path: "src/app.ts",
			edits: [{ oldText: "const a = 1;\nconst b = 2;\nconst c = 3;", newText: "const a = 1;\nconst b = 20;\nconst c = 3;" }, { oldText: "log(a);", newText: "log(a);\nlog(b);" }],
		}, "Successfully replaced 2 block(s) in src/app.ts.");
		expect(node.querySelectorAll("[data-diff]")).toHaveLength(2);
		expect([...node.querySelectorAll('[data-diff-line="del"]')].map((l) => l.textContent)).toEqual(["-const b = 2;"]);
		expect([...node.querySelectorAll('[data-diff-line="add"]')].map((l) => l.textContent)).toEqual(["+const b = 20;", "+log(b);"]);
		expect(within(node).getByText("2 edits · +2 −1")).toBeTruthy();
	});
	it("write: path, then collapsed content", () => {
		const { node } = renderTool("write", "write", { path: "notes/todo.md", content: "# Todo\n\n- ship pika\n" }, "Successfully wrote 22 bytes to notes/todo.md");
		expect(within(node).getAllByText("notes/todo.md").length).toBeGreaterThan(0);
		expect(within(node).queryByText(/ship pika/)).toBeNull();
		fireEvent.click(within(node).getByRole("button", { name: /Content · 3 lines/ }));
		expect(within(node).getByText(/ship pika/)).toBeTruthy();
	});
	it("codemode: JavaScript source, then its output", () => {
		const code = 'const r = await tools.bash({ command: "ls" });\ntext(r.output);';
		const { node } = renderTool("codemode", "codemode", { code }, "Script completed in 0.4s\nREADME.md\npackage.json");
		expect(node.querySelector('pre[data-language="javascript"]')?.textContent).toBe(code);
		expect(within(node).getByText(/Script completed in 0.4s/)).toBeTruthy();
	});
	it("web_search: link cards from the result", () => {
		const { node } = renderTool("web", "web_search", { query: "vite virtual list" }, "1. Vite documentation\nhttps://vite.dev/guide/\n\nSee also [TanStack Virtual](https://tanstack.com/virtual/latest) and https://example.com/a.");
		expect(within(node).getByText("vite virtual list", { selector: "span.font-medium" })).toBeTruthy();
		const cards = [...node.querySelectorAll<HTMLAnchorElement>("[data-link-card]")];
		expect(cards.map((c) => c.getAttribute("href"))).toEqual(["https://tanstack.com/virtual/latest", "https://vite.dev/guide/", "https://example.com/a"]);
		hasTexts(node, "Vite documentation", "TanStack Virtual");
		expect(cards[0].getAttribute("rel")).toContain("noopener");
	});
	it("fetch_content and MCP web tools: the fetched URL as a card", () => {
		const { container } = renderInSession(
			<>
				<ToolView call={call("c8", "fetch_content", { url: "https://docs.rs/rusqlite" })} result={result("c8", "fetch_content", "# rusqlite\nErgonomic bindings")} />
				<ToolView call={call("c9", "mcp__exa__web_search_exa", { query: "zstd rust" })} result={result("c9", "mcp__exa__web_search_exa", "Title: zstd crate\nURL: https://crates.io/crates/zstd")} />
			</>,
		);
		expect([...container.querySelectorAll<HTMLAnchorElement>("[data-link-card]")].map((c) => c.getAttribute("href"))).toEqual(["https://docs.rs/rusqlite", "https://crates.io/crates/zstd"]);
		expect(screen.getByText("zstd crate")).toBeTruthy();
	});
	it("Agent: card with type, description, model, status, tokens, duration, and child link", () => {
		const child = { ...summary("child-1", { parentSessionId: "s1" }), parentToolCallId: "c" };
		const { container } = renderTool(
			"agent", "Agent", { subagent_type: "recon", description: "Map the ingest code", prompt: "Find where batches are applied." }, "Batches are applied in `ingest.rs`.",
			{ details: { displayName: "Recon", description: "Map the ingest code", subagentType: "recon", toolUses: 12, tokens: "48.2k token", durationMs: 95_000, status: "completed", modelName: "anthropic/claude-haiku-4-5" } },
			{ childrenByToolCall: new Map([["c", child]]) },
		);
		const card = container.querySelector<HTMLElement>("[data-agent-card]")!;
		hasTexts(card, "recon", "Map the ingest code", "claude-haiku-4-5", "completed", "48.2k tokens", "1m 35s", "12 tool uses");
		expect(within(card).queryByText("anthropic/claude-haiku-4-5")).toBeNull();
		expect(within(card).getByRole("link", { name: /Open session/ }).getAttribute("href")).toBe("/s/child-1");
	});
	it("unknown tools: pretty JSON arguments and the text result", () => {
		const { node } = renderTool("generic", "grep", { pattern: "TODO", path: "src" }, "src/a.ts:3: // TODO");
		expect(node.querySelector('pre[data-language="json"]')?.textContent).toBe('{\n  "pattern": "TODO",\n  "path": "src"\n}');
		expect(within(node).getByText("src/a.ts:3: // TODO")).toBeTruthy();
	});
	it("tool errors are callouts", () => {
		const { node } = renderTool("read", "read", { path: "missing.txt" }, "ENOENT: no such file", { isError: true });
		expect(within(within(node).getByRole("alert")).getByText("ENOENT: no such file")).toBeTruthy();
	});
	it("shows a missing result and collapses from the header", () => {
		const { node } = renderTool("bash", "bash", { command: "sleep 1" });
		expect(within(node).getByText("No result recorded")).toBeTruthy();
		fireEvent.click(within(node).getAllByRole("button")[0]);
		expect(within(node).queryByText("No result recorded")).toBeNull();
	});
});

describe("extractLinks", () => {
	it("dedupes and strips trailing punctuation", () => {
		expect(extractLinks({ urls: ["https://a.dev/x"] }, "see https://a.dev/x. and https://b.dev,")).toEqual([
			{ url: "https://a.dev/x", title: undefined }, { url: "https://b.dev", title: undefined },
		]);
	});
});
